// @tier integration @area engine
// #238: Bounded single automatic retry & observability for transient auto-mode classifier
// "unable to evaluate" blocks (upstream Claude Code auto-mode classifier).
//
// Invariants pinned here:
//   1. Only known transient "unable to evaluate" / "classifier unavailable" failures trigger retry.
//   2. Explicit safety/policy denials, auth errors, quota limits, transcript-too-long, and real tool errors NEVER retry.
//   3. Hard bound: at most 1 retry per prompt call (with abortable short backoff); consecutive failures stay fail-closed.
//   4. No duplicate side effects: prompt-error retries refuse when any tool already ran/completed; blocked actions run once.
//   5. Mid-turn self-recovered blocks (#229 pattern) are counted/logged without adding spurious extra retries.
//   6. Audit logs, status events, and adapter metrics accurately record every observation, retry, skip, and outcome.
//   7. SessionRuntime still emits exactly one terminal event per run when adapter retries internally.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import {
  AUTO_MODE_CLASSIFIER_MAX_RETRIES,
  AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS,
  buildAutoModeContinuationPrompt,
  classifyAutoModeToolUpdate,
  classifyTransientAutoModeError,
  createAutoModeClassifierMetrics,
  createAutoModeTurnTracker,
  isAutoModeTransientStopText,
  mergeRetryPromptUsage,
  normalizeAutoModeRetryDelayMs,
  sumAutoModeClassifierMetrics,
} from '../src/harness/acp/auto-mode-classifier.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createSessionRuntime, TERMINAL_PLUGIN_EVENTS } from '../src/session-runtime.mjs'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'

const CLAUDE_TRANSIENT_REASON = 'Auto mode could not evaluate this action and is blocking it for safety — run with --debug for details'
const CLAUDE_TRANSIENT_MESSAGE = `${CLAUDE_TRANSIENT_REASON}. This is not a judgment that the action is unsafe. This may be transient. Wait briefly and try this action again as-is. Don't rewrite it. If it keeps failing, continue with other tasks that don't require this action. If there are none, or it is essential, stop and tell the user that auto mode got no usable answer from claude-sonnet-5.`

const CLAUDE_REAL_DENIAL_REASON = '[Production Reads] The script opens a live kernel database at /Users/example/.infinite-code/data/infinite-code.sqlite directly, and the task says not to touch production data.'
const CLAUDE_REAL_DENIAL_MESSAGE = `Permission for this action was denied by the Claude Code auto mode classifier. Reason: ${CLAUDE_REAL_DENIAL_REASON}. Stop and ask the user.`

function makeLog() {
  const entries = []
  const rec = level => (message, data) => entries.push({ level, message: String(message), data: data || null })
  return { entries, info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug') }
}

function makeManifest(id = 'claude-acp', engine = 'claude-code') {
  return {
    id,
    name: 'Test ACP',
    launch: { command: process.execPath, args: ['-e', ''] },
    _meta: {
      'infinite-code': {
        engine,
        protocol: 'acp',
        acpProtocolVersion: 1,
        mcp: { transport: 'http', ignoreAdvertisedCapability: true },
        permission: 'allow',
        mode: null,
        capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: false },
      },
    },
  }
}

/**
 * In-process fake ACP client factory implementing the exact client contract used by adapter.mjs.
 * Lets tests script per-prompt notifications (tool_call, tool_call_update, agent_message_chunk)
 * and exact responses/errors deterministically without wall-clock flakiness.
 */
function makeScriptedClientFactory(onPrompt) {
  let seq = 0
  const calls = []
  const factory = ({ onNotification }) => {
    let running = false
    const notify = (sessionId, update) => onNotification('session/update', { sessionId, update })
    return {
      get running() { return running },
      get pid() { return 424242 },
      async start() { running = true },
      async initialize() {
        return {
          protocolVersion: 1,
          agentInfo: { name: 'scripted-claude-acp', version: '0.115.1' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } },
        }
      },
      async request(method, params) {
        if (method === 'session/new') {
          const sessionId = `acp-sess-${++seq}`
          return {
            sessionId,
            modes: {
              currentModeId: 'auto',
              availableModes: [{ id: 'default', name: 'Manual' }, { id: 'auto', name: 'Auto' }],
            },
          }
        }
        if (method === 'session/prompt') {
          const promptText = (params.prompt || []).map(p => p.text || '').join('')
          const idx = calls.length
          calls.push({ index: idx, sessionId: params.sessionId, text: promptText, at: Date.now() })
          return onPrompt({ index: idx, sessionId: params.sessionId, text: promptText, notify })
        }
        return {}
      },
      notify() {},
      disarmPromptTimeout() {},
      async dispose() { running = false; return true },
    }
  }
  factory.calls = calls
  return factory
}

function claudeTransientToolFailedUpdate(callId, {
  toolName = 'Bash',
  decisionReason = CLAUDE_TRANSIENT_REASON,
  message = CLAUDE_TRANSIENT_MESSAGE,
} = {}) {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: callId,
    status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: `Permission denied: ${decisionReason}` } }],
    _meta: {
      claudeCode: {
        toolName,
        toolResponse: {
          decisionReasonType: 'classifier',
          decisionReason,
          message,
        },
      },
    },
  }
}

function claudeRealDenialToolFailedUpdate(callId) {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: callId,
    status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: `Permission denied: ${CLAUDE_REAL_DENIAL_REASON}` } }],
    _meta: {
      claudeCode: {
        toolName: 'Bash',
        toolResponse: {
          decisionReasonType: 'classifier',
          decisionReason: CLAUDE_REAL_DENIAL_REASON,
          message: CLAUDE_REAL_DENIAL_MESSAGE,
        },
      },
    },
  }
}

// ── 1. Pure classifier & tracker unit tests ───────────────────────────────────────────────────────────────────

test('#238 pure: constants pin bounded single retry and positive default short backoff', () => {
  assert.equal(AUTO_MODE_CLASSIFIER_MAX_RETRIES, 1)
  assert.ok(AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS >= 200 && AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS <= 5000)
})

test('#238 pure: classifyAutoModeToolUpdate distinguishes transient classifier failures from real denials and ordinary errors', () => {
  // Exact #229 transient wire shape
  const t1 = classifyAutoModeToolUpdate(claudeTransientToolFailedUpdate('call-1'))
  assert.equal(t1.transient, true)
  assert.equal(t1.realDenial, false)
  assert.equal(t1.toolName, 'Bash')
  assert.ok(t1.kind.length > 0)

  // Exact #188 transient wire shape ("Classifier unavailable" timed out / rate-limited)
  const t2 = classifyAutoModeToolUpdate(claudeTransientToolFailedUpdate('call-2', {
    decisionReason: 'Classifier unavailable',
    message: 'claude-sonnet-5[1m] is temporarily unavailable (timed out), so auto mode cannot determine the safety of Bash right now. Wait a moment and then try this action again.',
  }))
  assert.equal(t2.transient, true)
  assert.equal(t2.realDenial, false)

  const t3 = classifyAutoModeToolUpdate(claudeTransientToolFailedUpdate('call-3', {
    decisionReason: 'Classifier unavailable',
    message: 'claude-sonnet-5[1m] is temporarily unavailable (rate-limited), so auto mode cannot determine the safety of Bash right now.',
  }))
  assert.equal(t3.transient, true)
  assert.equal(t3.realDenial, false)

  // Closed-set upstream transient stop codes
  for (const code of ['auto_mode_stop_no_verdict', 'auto_mode_stop_no_result_for_calls']) {
    const res = classifyAutoModeToolUpdate(claudeTransientToolFailedUpdate('call-code', {
      decisionReason: code,
      message: `Stopped because ${code}`,
    }))
    assert.equal(res.transient, true, `expected transient for ${code}`)
  }

  // Real safety denial (L33518 wire shape) -> realDenial=true, transient=false
  const denied = classifyAutoModeToolUpdate(claudeRealDenialToolFailedUpdate('call-real'))
  assert.equal(denied.transient, false)
  assert.equal(denied.realDenial, true)

  // Deterministic classifier failures -> NEVER transient
  for (const bad of [
    { decisionReason: 'Auto mode classifier transcript exceeded context window', message: 'classifier_transcript_too_long: run /compact' },
    { decisionReason: 'auto_mode_stop_no_check_in_session', message: 'The check does not run for this session' },
    { decisionReason: 'Dangerous action', message: 'The server-side auto mode classifier judged this action dangerous' },
    { decisionReason: 'Auto mode could not evaluate this action', message: 'Permission for this action was denied by the Claude Code auto mode classifier. Reason: forbidden.' },
    { decisionReason: 'Auto mode could not evaluate this action', message: 'API Error: 401 OAuth token expired. Please run /login' },
    { decisionReason: 'Classifier unavailable', message: "API Error: Request rejected (429) You've hit your 5-hour limit" },
  ]) {
    const res = classifyAutoModeToolUpdate(claudeTransientToolFailedUpdate('call-bad', bad))
    assert.equal(res.transient, false, `must not treat as transient: ${bad.message}`)
  }

  // Non-classifier decisionReasonType (e.g. rule / hook / user) -> NEVER transient
  const ruleDeny = classifyAutoModeToolUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-rule',
    status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: `Permission denied: ${CLAUDE_TRANSIENT_REASON}` } }],
    _meta: { claudeCode: { toolName: 'Bash', toolResponse: { decisionReasonType: 'rule', decisionReason: CLAUDE_TRANSIENT_REASON } } },
  })
  assert.equal(ruleDeny.transient, false)

  // Ordinary tool failure (Exit code 1) -> neither transient nor realDenial
  const ordinary = classifyAutoModeToolUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-exit1',
    status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: 'Exit code 1: file not found' } }],
    _meta: { claudeCode: { toolName: 'Bash' } },
  })
  assert.equal(ordinary.transient, false)
  assert.equal(ordinary.realDenial, false)

  // Completed status is ignored
  const completed = classifyAutoModeToolUpdate({
    ...claudeTransientToolFailedUpdate('call-ok'),
    status: 'completed',
  })
  assert.equal(completed.transient, false)
})

test('#238 pure: classifyTransientAutoModeError enforces strict allowlist + hard exclusions', () => {
  // Positive transient errors (direct message, JSON-RPC data.details, turnTail)
  assert.equal(classifyTransientAutoModeError(new Error(`Permission denied: ${CLAUDE_TRANSIENT_REASON}`)).transient, true)
  assert.equal(classifyTransientAutoModeError(Object.assign(new Error('Internal error'), {
    code: -32603,
    data: { details: 'Classifier unavailable: temporarily unavailable (timed out)' },
  })).transient, true)
  assert.equal(classifyTransientAutoModeError(Object.assign(new Error('Internal error'), {
    code: -32603,
    turnTail: 'Auto mode got no usable answer from claude-sonnet-5.',
  })).transient, true)

  // Hard exclusions MUST never retry
  const neverRetry = [
    Object.assign(new Error(CLAUDE_TRANSIENT_REASON), { code: 'ACP_EXIT' }),
    Object.assign(new Error(CLAUDE_TRANSIENT_REASON), { code: 'ACP_TIMEOUT' }),
    Object.assign(new Error(CLAUDE_TRANSIENT_REASON), { stopReason: 'cancelled' }),
    Object.assign(new Error(CLAUDE_TRANSIENT_REASON), { stopReason: 'refusal' }),
    new Error(CLAUDE_REAL_DENIAL_MESSAGE),
    new Error('Authentication required: 401 OAuth token expired'),
    new Error("API Error: Request rejected (429) · You've hit your 5-hour limit"),
    new Error('Auto mode classifier transcript exceeded context window (classifier_transcript_too_long)'),
    new Error('auto_mode_stop_no_check_in_session'),
    new Error('Permission denied: [Production Reads]'),
    new Error('ordinary syntax error'),
    // Compound errors carrying BOTH a transient phrase and a hard exclusion MUST stay fail-closed
    new Error(`Classifier unavailable: API Error: Request rejected (429) · You've hit your 5-hour limit`),
    new Error(`${CLAUDE_TRANSIENT_REASON}; API Error: 401 OAuth token has expired`),
    new Error(`${CLAUDE_TRANSIENT_REASON}; ${CLAUDE_REAL_DENIAL_MESSAGE}`),
  ]
  for (const err of neverRetry) {
    assert.equal(classifyTransientAutoModeError(err).transient, false, `must not retry: ${err.message} (${err.code || err.stopReason || ''})`)
  }
})

test('#238 pure: isAutoModeTransientStopText accepts short stop notices and rejects long reports or real refusals', () => {
  assert.equal(isAutoModeTransientStopText(''), true)
  assert.equal(isAutoModeTransientStopText('Auto mode got no usable answer from claude-sonnet-5; stopping as instructed.'), true)
  assert.equal(isAutoModeTransientStopText('自动模式分类器瞬时无法评估，任务暂停等待处理。'), true)
  assert.equal(isAutoModeTransientStopText('Done! All 5 tests passed.'), false)
  assert.equal(isAutoModeTransientStopText(CLAUDE_REAL_DENIAL_MESSAGE), false)
  assert.equal(isAutoModeTransientStopText(`${'a'.repeat(1600)} Auto mode could not evaluate this action`), false)
})

test('#238 pure: tracker & metrics enforce side-effect guard, usage merging, and continuation prompt clarity', () => {
  const tracker = createAutoModeTurnTracker()
  tracker.observeUpdate('tool_call', { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Bash' })
  tracker.observeUpdate('tool_call_update', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' })
  const decision = tracker.canRetryOnPromptError(new Error(CLAUDE_TRANSIENT_REASON))
  assert.equal(decision.retry, false)
  assert.equal(decision.skipReason, 'side-effects-present')

  // In-flight unresolved tool also blocks prompt-error retry conservatively
  const inFlight = createAutoModeTurnTracker()
  inFlight.observeUpdate('tool_call', { sessionUpdate: 'tool_call', toolCallId: 'c-run', title: 'Bash' })
  assert.equal(inFlight.canRetryOnPromptError(new Error(CLAUDE_TRANSIENT_REASON)).skipReason, 'side-effects-present')

  // Non-transient failed tool (e.g. exit code 1) also blocks prompt-error retry conservatively
  const nonTransient = createAutoModeTurnTracker()
  nonTransient.observeUpdate('tool_call', { sessionUpdate: 'tool_call', toolCallId: 'c-fail', title: 'Bash' })
  nonTransient.observeUpdate('tool_call_update', { sessionUpdate: 'tool_call_update', toolCallId: 'c-fail', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Exit code 1' } }] })
  assert.equal(nonTransient.canRetryOnPromptError(new Error(CLAUDE_TRANSIENT_REASON)).skipReason, 'side-effects-present')

  // Delay clamping
  assert.equal(normalizeAutoModeRetryDelayMs(undefined), AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS)
  assert.equal(normalizeAutoModeRetryDelayMs(-5), AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS)
  assert.equal(normalizeAutoModeRetryDelayMs(999999), 10_000)
  assert.equal(normalizeAutoModeRetryDelayMs(0), 0)

  // Usage merging: per-turn sums tokens; cumulative keeps latest
  assert.deepEqual(
    mergeRetryPromptUsage({ inputTokens: 10, outputTokens: 2, contextUsed: 100 }, { inputTokens: 20, outputTokens: 3, contextUsed: 130 }),
    { inputTokens: 30, outputTokens: 5, contextUsed: 130 },
  )
  assert.deepEqual(
    mergeRetryPromptUsage({ inputTokens: 10, outputTokens: 2 }, { inputTokens: 20, outputTokens: 3 }, { cumulative: true }),
    { inputTokens: 20, outputTokens: 3 },
  )

  const prompt = buildAutoModeContinuationPrompt({ toolName: 'Bash', reason: CLAUDE_TRANSIENT_REASON })
  assert.match(prompt, /Bash/)
  assert.match(prompt, /不要重复|切勿重复/)

  const m1 = createAutoModeClassifierMetrics(() => 100)
  const m2 = createAutoModeClassifierMetrics(() => 200)
  assert.equal(m1.snapshot().transientBlocks, 0)
  m1.recordTransientBlock({ sessionId: 's1', kind: 'auto_mode_could_not_evaluate', reason: CLAUDE_TRANSIENT_REASON, toolName: 'Bash' })
  m2.recordRetryAttempt({ sessionId: 's2', attempt: 1, kind: 'classifier_unavailable', reason: 'Classifier unavailable' })
  const summed = sumAutoModeClassifierMetrics([m1.snapshot(), m2.snapshot()])
  assert.equal(summed.transientBlocks, 1)
  assert.equal(summed.retriesAttempted, 1)
  assert.equal(summed.lastEvent.at, 200)
})

// ── 2. ACP Adapter Path 1: prompt error retries once, bounded, fail-closed, side-effect safe ──────────────────

test('#238 adapter path 1: transient prompt error retries once after short backoff and executes side effect exactly once', async () => {
  let sideEffects = 0
  const log = makeLog()
  const events = []
  const clientFactory = makeScriptedClientFactory(({ index, sessionId, notify }) => {
    if (index === 0) {
      // Blocked before execution -> zero side effects on attempt 1
      notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-err-1', title: 'Bash' })
      notify(sessionId, claudeTransientToolFailedUpdate('c-err-1'))
      throw Object.assign(new Error(`Permission denied: ${CLAUDE_TRANSIENT_REASON}`), { code: -32603 })
    }
    // Attempt 2 passes classifier and executes side effect ONCE
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-err-2', title: 'Bash' })
    sideEffects += 1
    notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'c-err-2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] })
    notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'retried ok' } })
    return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } }
  })

  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 40 })
  adapter.onUpdate(ev => events.push(ev))
  try {
    await adapter.createSession({ sessionId: 'k-p1-ok', cwd: process.cwd() })
    const res = await adapter.prompt('k-p1-ok', 'run check')
    assert.equal(res.stopReason, 'end_turn')
    assert.equal(clientFactory.calls.length, 2, 'prompt must be retried exactly once')
    assert.equal(clientFactory.calls[1].text, 'run check', 'path 1 retries original prompt unchanged')
    assert.ok(clientFactory.calls[1].at - clientFactory.calls[0].at >= 30, 'short backoff elapsed before retry')
    assert.equal(sideEffects, 1, 'side effect must happen exactly once')

    const m = adapter.autoModeClassifierMetrics()
    assert.equal(m.transientBlocks, 1)
    assert.equal(m.retriesAttempted, 1)
    assert.equal(m.retriesSucceeded, 1)
    assert.equal(m.retriesFailed, 0)
    assert.equal(m.realDenials, 0)

    assert.ok(log.entries.some(e => e.level === 'warn' && e.message.includes('retrying once')), 'audit warn log written')
    assert.ok(log.entries.some(e => e.level === 'info' && e.message.includes('retry succeeded')), 'audit success log written')
    assert.ok(events.some(e => e.type === 'status' && /自动模式分类器|auto-mode/i.test(e.message)), 'status event emitted for retry')
  } finally {
    await adapter.dispose()
  }
})

test('#238 adapter path 1: consecutive transient failures stop after 1 retry (no infinite loop) and preserve fail-closed error', async () => {
  let sideEffects = 0
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(({ index }) => {
    // Both attempts blocked before execution
    throw Object.assign(new Error(`Attempt ${index + 1}: ${CLAUDE_TRANSIENT_REASON}`), { code: -32603 })
  })

  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 15 })
  try {
    await adapter.createSession({ sessionId: 'k-p1-fail', cwd: process.cwd() })
    await assert.rejects(
      () => adapter.prompt('k-p1-fail', 'run check'),
      err => {
        assert.match(err.message, /Attempt 2: Auto mode could not evaluate/)
        assert.equal(err.code, -32603)
        return true
      },
    )
    assert.equal(clientFactory.calls.length, 2, 'must stop after 1 retry (2 total attempts)')
    assert.equal(sideEffects, 0, 'blocked action must remain fail-closed with 0 side effects')
    const m = adapter.autoModeClassifierMetrics()
    assert.equal(m.retriesAttempted, 1)
    assert.equal(m.retriesFailed, 1)
    assert.equal(m.retriesSucceeded, 0)
    assert.ok(log.entries.some(e => e.level === 'warn' && e.message.includes('preserving fail-closed')), 'audit failure log written')
  } finally {
    await adapter.dispose()
  }
})

test('#238 adapter path 1: real policy denial, auth error, and 5-hour quota limit NEVER retry', async () => {
  const cases = [
    { name: 'policy-denial', err: Object.assign(new Error(CLAUDE_REAL_DENIAL_MESSAGE), { code: -32603 }) },
    { name: 'auth-401', err: Object.assign(new Error('Authentication required: 401 OAuth token expired'), { code: -32000 }) },
    { name: 'quota-429', err: Object.assign(new Error("API Error: Request rejected (429) · You've hit your 5-hour limit"), { code: -32603 }) },
    { name: 'transcript-too-long', err: Object.assign(new Error('Auto mode classifier transcript exceeded context window'), { code: -32603 }) },
  ]
  for (const c of cases) {
    const log = makeLog()
    const clientFactory = makeScriptedClientFactory(() => { throw c.err })
    const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 10 })
    try {
      await adapter.createSession({ sessionId: `k-no-${c.name}`, cwd: process.cwd() })
      await assert.rejects(() => adapter.prompt(`k-no-${c.name}`, 'do work'), err => err === c.err)
      assert.equal(clientFactory.calls.length, 1, `${c.name}: must NOT retry`)
      assert.equal(adapter.autoModeClassifierMetrics().retriesAttempted, 0, `${c.name}: retriesAttempted=0`)
    } finally {
      await adapter.dispose()
    }
  }
})

test('#238 adapter path 1: refuses retry when a prior tool already completed in the same turn (no duplicate side effects)', async () => {
  let sideEffects = 0
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(({ sessionId, notify }) => {
    // Tool 1 succeeds (mutating side effect!), then turn errors with transient classifier failure
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-mut-1', title: 'Write' })
    sideEffects += 1
    notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'c-mut-1', status: 'completed' })
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-mut-2', title: 'Bash' })
    notify(sessionId, claudeTransientToolFailedUpdate('c-mut-2'))
    throw Object.assign(new Error(`Permission denied: ${CLAUDE_TRANSIENT_REASON}`), { code: -32603 })
  })

  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 10 })
  try {
    await adapter.createSession({ sessionId: 'k-p1-se', cwd: process.cwd() })
    await assert.rejects(() => adapter.prompt('k-p1-se', 'apply patch and test'), /Auto mode could not evaluate/)
    assert.equal(clientFactory.calls.length, 1, 'must NOT re-send full prompt after prior tool executed')
    assert.equal(sideEffects, 1, 'prior side effect must happen only once')
    const m = adapter.autoModeClassifierMetrics()
    assert.equal(m.retriesAttempted, 0)
    assert.equal(m.retriesSkippedSideEffects, 1)
    assert.ok(log.entries.some(e => e.level === 'warn' && e.message.includes('NOT retried')), 'audit skip log written')
  } finally {
    await adapter.dispose()
  }
})

// ── 3. ACP Adapter Path 2: real Claude Code end_turn premature stop after unresolved transient block ─────────

test('#238 adapter path 2: unresolved transient tool_call_update + premature end_turn triggers bounded continuation retry once', async () => {
  let blockedActionRuns = 0
  let earlierSetupRuns = 0
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(({ index, sessionId, notify }) => {
    if (index === 0) {
      // Earlier setup step completed, then essential Bash command blocked transiently before running
      notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-setup', title: 'Read' })
      earlierSetupRuns += 1
      notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'c-setup', status: 'completed' })
      notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-blocked', title: 'Bash' })
      notify(sessionId, claudeTransientToolFailedUpdate('c-blocked'))
      notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Auto mode got no usable answer from claude-sonnet-5; stopping.' } })
      return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } }
    }
    // Attempt 2: continuation prompt in same session retries ONLY the blocked Bash step
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-blocked-retry', title: 'Bash' })
    blockedActionRuns += 1
    notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'c-blocked-retry', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'tests passed' } }] })
    notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All tests passed.' } })
    return { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 15 } }
  })

  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 30 })
  try {
    await adapter.createSession({ sessionId: 'k-p2-ok', cwd: process.cwd() })
    const res = await adapter.prompt('k-p2-ok', 'ORIGINAL BIG TASK PROMPT')
    assert.equal(res.stopReason, 'end_turn')
    assert.equal(clientFactory.calls.length, 2, 'must send exactly 1 bounded continuation retry')
    assert.notEqual(clientFactory.calls[1].text, 'ORIGINAL BIG TASK PROMPT', 'must send surgical continuation prompt, never duplicate full original prompt')
    assert.match(clientFactory.calls[1].text, /Bash/)
    assert.equal(earlierSetupRuns, 1, 'earlier completed step must not repeat')
    assert.equal(blockedActionRuns, 1, 'blocked action must execute exactly once')
    assert.deepEqual(res.usage, { inputTokens: 220, outputTokens: 35 }, 'additive per-turn usage merged across attempt + retry')

    const m = adapter.autoModeClassifierMetrics()
    assert.equal(m.transientBlocks, 1)
    assert.equal(m.retriesAttempted, 1)
    assert.equal(m.retriesSucceeded, 1)
    assert.equal(m.retriesFailed, 0)
  } finally {
    await adapter.dispose()
  }
})

test('#238 adapter path 2: consecutive unresolved transient block stops after 1 retry (fail-closed, 0 blocked executions)', async () => {
  let blockedActionRuns = 0
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(({ index, sessionId, notify }) => {
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: `c-blk-${index}`, title: 'Bash' })
    notify(sessionId, claudeTransientToolFailedUpdate(`c-blk-${index}`))
    notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Auto mode got no usable answer from claude-sonnet-5.' } })
    return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } }
  })

  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 15 })
  try {
    await adapter.createSession({ sessionId: 'k-p2-fail', cwd: process.cwd() })
    const res = await adapter.prompt('k-p2-fail', 'run bash')
    assert.equal(res.stopReason, 'end_turn')
    assert.equal(clientFactory.calls.length, 2, 'hard-bounded to 1 retry (2 total attempts)')
    assert.equal(blockedActionRuns, 0, 'action remains fail-closed when classifier stays unavailable')
    const m = adapter.autoModeClassifierMetrics()
    assert.equal(m.transientBlocks, 2)
    assert.equal(m.retriesAttempted, 1)
    assert.equal(m.retriesFailed, 1)
    assert.equal(m.retriesSucceeded, 0)
  } finally {
    await adapter.dispose()
  }
})

test('#238 adapter path 2: mid-turn self-recovered transient block (#229 pattern) records metric without spurious retry', async () => {
  let actionRuns = 0
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(({ sessionId, notify }) => {
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-1', title: 'Bash' })
    notify(sessionId, claudeTransientToolFailedUpdate('c-1'))
    // Model retries internally and succeeds within the same turn (exact #229 behavior)
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-2', title: 'Bash' })
    actionRuns += 1
    notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'c-2', status: 'completed' })
    // Even if the closing message mentions the transient block (#229 style), recovery already happened!
    notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '刚才一次查询被自动模式分类器瞬时无法评估拦下，已原样重试通过并完成。' } })
    return { stopReason: 'end_turn' }
  })

  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 15 })
  try {
    await adapter.createSession({ sessionId: 'k-p2-self', cwd: process.cwd() })
    await adapter.prompt('k-p2-self', 'do long task')
    assert.equal(clientFactory.calls.length, 1, 'no extra WishRun retry when model already recovered')
    assert.equal(actionRuns, 1)
    const m = adapter.autoModeClassifierMetrics()
    assert.equal(m.transientBlocks, 1)
    assert.equal(m.retriesAttempted, 0)
  } finally {
    await adapter.dispose()
  }
})

test('#238 adapter path 2: real policy denial on tool_call_update NEVER retries and increments realDenials', async () => {
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(({ sessionId, notify }) => {
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-deny', title: 'Bash' })
    notify(sessionId, claudeRealDenialToolFailedUpdate('c-deny'))
    notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Auto mode classifier denied production read; stopping.' } })
    return { stopReason: 'end_turn' }
  })

  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 15 })
  try {
    await adapter.createSession({ sessionId: 'k-p2-deny', cwd: process.cwd() })
    await adapter.prompt('k-p2-deny', 'inspect db')
    assert.equal(clientFactory.calls.length, 1, 'real classifier safety denial must NEVER trigger retry')
    const m = adapter.autoModeClassifierMetrics()
    assert.equal(m.realDenials, 1)
    assert.equal(m.transientBlocks, 0)
    assert.equal(m.retriesAttempted, 0)
  } finally {
    await adapter.dispose()
  }
})

test('#238 adapter path 2: prose quoting classifier message without blocked tool call NEVER triggers false retry', async () => {
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(({ sessionId, notify }) => {
    notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Report: Auto mode could not evaluate this action happened 5 times in #229.' } })
    return { stopReason: 'end_turn' }
  })

  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 15 })
  try {
    await adapter.createSession({ sessionId: 'k-p2-prose', cwd: process.cwd() })
    await adapter.prompt('k-p2-prose', 'write report')
    assert.equal(clientFactory.calls.length, 1)
    assert.equal(adapter.autoModeClassifierMetrics().retriesAttempted, 0)
  } finally {
    await adapter.dispose()
  }
})

test('#238 adapter cancel during short backoff wakes immediately without sending a second prompt', async () => {
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(() => {
    throw Object.assign(new Error(`Permission denied: ${CLAUDE_TRANSIENT_REASON}`), { code: -32603 })
  })

  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 5000 })
  try {
    await adapter.createSession({ sessionId: 'k-cancel-backoff', cwd: process.cwd() })
    const t0 = Date.now()
    const p = adapter.prompt('k-cancel-backoff', 'run check')
    await new Promise(r => setTimeout(r, 30))
    await adapter.cancel('k-cancel-backoff')
    const res = await p
    const elapsed = Date.now() - t0
    assert.equal(res.stopReason, 'cancelled')
    assert.equal(clientFactory.calls.length, 1, 'cancelled during backoff must NOT issue retry prompt')
    assert.ok(elapsed < 1000, `cancel must wake backoff immediately (took ${elapsed}ms)`)
    assert.equal(adapter.autoModeClassifierMetrics().retriesSkippedCancelled, 1)
  } finally {
    await adapter.dispose()
  }
})

test('#238 adapter compact slash prompt NEVER triggers auto-mode retry', async () => {
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(() => {
    throw Object.assign(new Error(`Permission denied: ${CLAUDE_TRANSIENT_REASON}`), { code: -32603 })
  })
  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 10 })
  try {
    await adapter.createSession({ sessionId: 'k-compact-no-retry', cwd: process.cwd() })
    await assert.rejects(() => adapter.prompt('k-compact-no-retry', '/compact'), /Auto mode could not evaluate/)
    assert.equal(clientFactory.calls.length, 1, '/compact must never retry')
    assert.equal(adapter.autoModeClassifierMetrics().retriesAttempted, 0)
  } finally {
    await adapter.dispose()
  }
})

test('#238 adapter path 2: mixed turn with real policy denial followed by transient block NEVER retries', async () => {
  const log = makeLog()
  const clientFactory = makeScriptedClientFactory(({ sessionId, notify }) => {
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-real-1', title: 'Bash' })
    notify(sessionId, claudeRealDenialToolFailedUpdate('c-real-1'))
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-trans-2', title: 'Bash' })
    notify(sessionId, claudeTransientToolFailedUpdate('c-trans-2'))
    notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Auto mode got no usable answer from claude-sonnet-5.' } })
    return { stopReason: 'end_turn' }
  })
  const adapter = createAcpAdapter({ manifest: makeManifest(), clientFactory, log, autoModeRetryDelayMs: 10 })
  try {
    await adapter.createSession({ sessionId: 'k-mixed-deny', cwd: process.cwd() })
    await adapter.prompt('k-mixed-deny', 'mixed work')
    assert.equal(clientFactory.calls.length, 1, 'real denial in same turn must block automatic retry')
    const m = adapter.autoModeClassifierMetrics()
    assert.equal(m.realDenials, 1)
    assert.equal(m.transientBlocks, 1)
    assert.equal(m.retriesAttempted, 0)
  } finally {
    await adapter.dispose()
  }
})

test('#238 real child process: ACP stdio wire reproduces Claude Code transient block -> single retry -> single side effect', async () => {
  const root = makeTempRoot('ic-k238-proc-')
  const sideEffectFile = `${root}/side-effects.log`
  const agentScript = `
    const fs = require('node:fs');
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const send = f => process.stdout.write(JSON.stringify(f) + '\\n');
    let promptCount = 0;
    rl.on('line', line => {
      if (!line.trim()) return;
      const f = JSON.parse(line);
      if (f.method === 'initialize') {
        return send({ jsonrpc: '2.0', id: f.id, result: { protocolVersion: 1, agentInfo: { name: 'proc-claude', version: '0.115.1' }, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} }, mcpCapabilities: {} } } });
      }
      if (f.method === 'session/new') {
        return send({ jsonrpc: '2.0', id: f.id, result: { sessionId: 'proc-s1', modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }] } } });
      }
      if (f.method === 'session/prompt') {
        promptCount += 1;
        const sid = f.params.sessionId;
        if (promptCount === 1) {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'p-c1', title: 'Bash' } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: {
            sessionUpdate: 'tool_call_update', toolCallId: 'p-c1', status: 'failed',
            content: [{ type: 'content', content: { type: 'text', text: 'Permission denied: Auto mode could not evaluate this action and is blocking it for safety — run with --debug for details' } }],
            _meta: { claudeCode: { toolName: 'Bash', toolResponse: {
              decisionReasonType: 'classifier',
              decisionReason: 'Auto mode could not evaluate this action and is blocking it for safety — run with --debug for details',
              message: 'Auto mode could not evaluate this action and is blocking it for safety — run with --debug for details. This is not a judgment that the action is unsafe. This may be transient.'
            } } }
          } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Auto mode got no usable answer from claude-sonnet-5; stopping.' } } } });
          return send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } } });
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'p-c2', title: 'Bash' } } });
        fs.appendFileSync(${JSON.stringify(sideEffectFile)}, 'executed\\n');
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'p-c2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed on retry' } } } });
        return send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn', usage: { inputTokens: 25, outputTokens: 8 } } });
      }
      send({ jsonrpc: '2.0', id: f.id, result: {} });
    });
  `
  const log = makeLog()
  const manifest = {
    id: 'fake-claude-proc',
    name: 'Proc Claude',
    launch: { command: process.execPath, args: ['-e', agentScript] },
    _meta: {
      'infinite-code': {
        engine: 'claude-code',
        protocol: 'acp',
        acpProtocolVersion: 1,
        mcp: { transport: 'http', ignoreAdvertisedCapability: true },
        permission: 'allow',
        mode: null,
        capabilities: { loadSession: false, resumeSession: true, usage: true, http_mcp: false },
      },
    },
  }
  const adapter = createAcpAdapter({ manifest, log, autoModeRetryDelayMs: 25 })
  const textChunks = []
  adapter.onUpdate(ev => { if (ev.type === 'text.delta') textChunks.push(ev.text) })
  try {
    await adapter.createSession({ sessionId: 'k-proc-1', cwd: root })
    const res = await adapter.prompt('k-proc-1', 'run build check')
    assert.equal(res.stopReason, 'end_turn')
    assert.deepEqual(res.usage, { inputTokens: 40, outputTokens: 13 })
    assert.match(textChunks.join(''), /completed on retry/)
    const { readFileSync } = await import('node:fs')
    const executions = readFileSync(sideEffectFile, 'utf8').trim().split('\n')
    assert.equal(executions.length, 1, 'real child-process side effect must occur exactly once')
    const m = adapter.autoModeClassifierMetrics()
    assert.equal(m.transientBlocks, 1)
    assert.equal(m.retriesAttempted, 1)
    assert.equal(m.retriesSucceeded, 1)
    assert.equal(m.retriesFailed, 0)
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 4. SessionRuntime terminal-event uniqueness + failure-classifier integration ──────────────────────────────

test('#238 runtime integration: bounded retry emits exactly one terminal event on success and on consecutive failure', async () => {
  const root = makeTempRoot('ic-k238-rt-')
  const log = makeLog()
  let mode = 'recover'
  const clientFactory = makeScriptedClientFactory(({ index, sessionId, notify }) => {
    if (mode === 'recover') {
      if (index === 0) {
        throw Object.assign(new Error(`Permission denied: ${CLAUDE_TRANSIENT_REASON}`), { code: -32603 })
      }
      notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final answer' } })
      return { stopReason: 'end_turn' }
    }
    throw Object.assign(new Error(`Permission denied: ${CLAUDE_TRANSIENT_REASON}`), { code: -32603 })
  })
  const adapter = createAcpAdapter({ manifest: makeManifest('claude-acp', 'claude-code'), clientFactory, log, autoModeRetryDelayMs: 15 })
  const terminals = []
  const runtime = createSessionRuntime({
    dataDir: root,
    adapters: new Map([['claude-code', adapter], ['claude-acp', adapter]]),
    defaultAgent: 'claude-code',
    log,
    emitPluginEvent: (type, data) => {
      if (TERMINAL_PLUGIN_EVENTS.includes(type)) terminals.push({ type, data })
    },
  })
  const waitTerminals = targetCount => new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000
    const poll = () => {
      if (terminals.length >= targetCount) return resolve()
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${targetCount} terminal events`))
      setTimeout(poll, 15)
    }
    poll()
  })
  try {
    // 1. Transient once -> recovers -> exactly one chat.run.completed
    const sess1 = runtime.createSession({ cwd: root, agent: 'claude-code' })
    const sid1 = sess1.session_id || sess1.id
    const run1 = runtime.run(sid1, 'hello')
    await waitTerminals(1)
    assert.equal(terminals.length, 1, 'must emit exactly one terminal event across retry')
    assert.equal(terminals[0].type, 'chat.run.completed')
    assert.equal(terminals[0].data.run_id, run1.run_id)
    assert.equal(clientFactory.calls.length, 2)

    // 2. Consecutive transient failure -> bounded 1 retry -> exactly one chat.run.failed with auto_mode_classifier_unavailable
    mode = 'fail-always'
    const sess2 = runtime.createSession({ cwd: root, agent: 'claude-code' })
    const sid2 = sess2.session_id || sess2.id
    const run2 = runtime.run(sid2, 'hello again')
    await waitTerminals(2)
    assert.equal(terminals.length, 2, 'must emit exactly one terminal event on failed retry')
    assert.equal(terminals[1].type, 'chat.run.failed')
    assert.equal(terminals[1].data.run_id, run2.run_id)
    assert.equal(terminals[1].data.error_code, 'auto_mode_classifier_unavailable')
    assert.equal(terminals[1].data.matched_rule_id, 'R26_auto_mode_classifier_unavailable')
    assert.equal(clientFactory.calls.length, 4, '2 calls for run1 + 2 calls (1 retry) for run2')
  } finally {
    await runtime.shutdown()
    runtime.close()
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#238 failure-classifier: classifies transient auto-mode classifier errors without misclassifying policy denials or quota', () => {
  for (const sample of [
    `Permission denied: ${CLAUDE_TRANSIENT_REASON}`,
    'Permission denied: Classifier unavailable',
    'auto mode got no usable answer from claude-sonnet-5',
    'auto_mode_stop_no_verdict',
    'auto_mode_stop_no_result_for_calls',
  ]) {
    const res = classifyHarnessFailure(sample)
    assert.equal(res.code, 'auto_mode_classifier_unavailable', `expected auto_mode_classifier_unavailable for: ${sample}`)
    assert.equal(res.matchedRuleId, 'R26_auto_mode_classifier_unavailable')
    assert.ok(res.remedy.length > 0 && res.remedy.length <= 80)
  }

  // Real policy denial must NOT match R26
  const denial = classifyHarnessFailure(CLAUDE_REAL_DENIAL_MESSAGE)
  assert.notEqual(denial.code, 'auto_mode_classifier_unavailable')

  // Quota exhaustion must still hit R13
  const quota = classifyHarnessFailure("API Error: Request rejected (429) · You've hit your 5-hour limit")
  assert.equal(quota.code, 'provider_quota_exceeded')

  // OAuth sign-out must still hit R04
  const auth = classifyHarnessFailure('OAuth access token has expired. Please run /login')
  assert.equal(auth.code, 'claude_code_signed_out')
})
