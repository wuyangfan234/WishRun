// @tier integration @area quota runtime
// Tests for Todo #31: errors.mjs remedy invariants, ordered classifyHarnessFailure rules,
// 4 mandatory harness/provider special cases, priority ordering, unknown fallback, and
// end-to-end run.failed -> timeline / topic message / get-todo-detail remedy propagation.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { ERRORS, MAX_REMEDY_LENGTH, getErrorEntry, getErrorRemedy } from '../src/shared/errors.mjs'
import {
  HARNESS_FAILURE_RULES,
  UNKNOWN_FAILURE_CODE,
  UNKNOWN_FAILURE_REMEDY,
  UNKNOWN_FAILURE_RULE_ID,
  classifyHarnessFailure,
} from '../src/shared/failure-classifier.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

function waitFor(predicate, { timeoutMs = 4000, intervalMs = 15, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const check = () => {
      try {
        if (predicate()) return resolve()
      } catch (err) {
        return reject(err)
      }
      if (Date.now() - start > timeoutMs) return reject(new Error(`timed out waiting for ${label}`))
      setTimeout(check, intervalMs)
    }
    check()
  })
}

test('remedy invariants: every ERRORS entry, classifier rule, and unknown fallback has non-empty remedy <= 80 chars', () => {
  assert.ok(ERRORS.length >= 27)
  for (const e of ERRORS) {
    assert.equal(typeof e.remedy, 'string', `${e.name}: remedy must be string`)
    assert.ok(e.remedy.trim().length > 0, `${e.name}: remedy must be non-empty`)
    assert.ok(e.remedy.length <= MAX_REMEDY_LENGTH, `${e.name}: remedy exceeds ${MAX_REMEDY_LENGTH} chars (${e.remedy.length})`)
    assert.equal(getErrorRemedy(e.code), e.remedy, `${e.name}: getErrorRemedy matches`)
  }

  assert.ok(HARNESS_FAILURE_RULES.length >= 20)
  const ruleIds = new Set()
  let prevRank = 0
  for (const rule of HARNESS_FAILURE_RULES) {
    assert.match(rule.id, /^R(\d{2})_[a-z0-9_]+$/, `rule id ${rule.id} follows Rnn_<slug>`)
    const rank = Number(rule.id.slice(1, 3))
    assert.ok(rank > prevRank, `rule id ${rule.id} is strictly ordered after R${String(prevRank).padStart(2, '0')}`)
    prevRank = rank
    assert.ok(!ruleIds.has(rule.id), `duplicate rule id: ${rule.id}`)
    ruleIds.add(rule.id)
    assert.equal(typeof rule.code, 'string')
    assert.ok(rule.code.length > 0)
    assert.ok(rule.pattern instanceof RegExp)
    assert.equal(typeof rule.remedy, 'string', `${rule.id}: remedy must be string`)
    assert.ok(rule.remedy.trim().length > 0, `${rule.id}: remedy must be non-empty`)
    assert.ok(rule.remedy.length <= MAX_REMEDY_LENGTH, `${rule.id}: remedy exceeds ${MAX_REMEDY_LENGTH} chars (${rule.remedy.length})`)
  }

  assert.ok(UNKNOWN_FAILURE_REMEDY.trim().length > 0)
  assert.ok(UNKNOWN_FAILURE_REMEDY.length <= MAX_REMEDY_LENGTH)
})

test('4 mandatory special cases never fall into generic 401/403/5xx rules', () => {
  const genericCodes = new Set(['provider_auth_invalid', 'provider_account_refused', 'provider_upstream_error', 'unknown'])

  // 1. Codex signed out (with and without 401/Unauthorized/500 noise or agent JSON-RPC numeric code)
  for (const sample of [
    'workspace routing discovery unauthorized',
    '401 Unauthorized: workspace routing discovery unauthorized',
    'Error: refresh token was revoked (401)',
    Object.assign(new Error('ACP process exited (code=1): refresh token was revoked'), { code: 'ACP_EXIT' }),
    Object.assign(new Error('refresh token was revoked'), { code: -32001 }),
  ]) {
    const res = classifyHarnessFailure(sample)
    assert.equal(res.code, 'codex_signed_out', `codex_signed_out expected for: ${String(sample?.message || sample)}`)
    assert.equal(res.matchedRuleId, 'R01_codex_signed_out')
    assert.match(res.remedy, /codex login/)
    assert.ok(!genericCodes.has(res.code))
  }

  // 2. Codex provider mismatch (even if wrapped in 401/500 text or JSON-RPC numeric code)
  for (const sample of [
    'This chat uses openai, but your current provider is custom-relay',
    '500 Internal Server Error: This chat uses chatgpt, but your current provider is openrouter',
    Object.assign(new Error('This chat uses openai, but your current provider is custom-relay'), { code: -32700 }),
  ]) {
    const res = classifyHarnessFailure(sample)
    assert.equal(res.code, 'codex_provider_mismatch')
    assert.equal(res.matchedRuleId, 'R03_codex_provider_mismatch')
    assert.match(res.remedy, /provider/)
    assert.ok(!genericCodes.has(res.code))
  }

  // 3. Claude Code OAuth expired / invalid / /login (with mid-sentence API Error: 401 or agent JSON-RPC -32602/-32603)
  for (const sample of [
    'Failed to authenticate. API Error: 401 OAuth access token has expired',
    'OAuth token is invalid. Please run /login to re-authenticate.',
    'OAuth access token has been revoked',
    Object.assign(new Error('Failed to authenticate. API Error: 401 OAuth access token has expired'), { code: -32603 }),
    Object.assign(new Error('OAuth access token has expired. Please run /login'), { code: -32602 }),
  ]) {
    const res = classifyHarnessFailure(sample)
    assert.equal(res.code, 'claude_code_signed_out', `claude_code_signed_out expected for: ${String(sample?.message || sample)}`)
    assert.equal(res.matchedRuleId, 'R04_claude_code_signed_out')
    assert.match(res.remedy, /\/login/)
    assert.ok(!genericCodes.has(res.code))
  }

  // 4. Provider region unsupported (even when status is 400 / 403 / 503 or agent JSON-RPC -32601)
  for (const sample of [
    '400 FAILED_PRECONDITION: User location is not supported for the API use',
    'API Error: 403 unsupported_country_region_territory',
    '503 Service Unavailable: Country, region, or territory not supported',
    '403 Request blocked before it reached the origin',
    Object.assign(new Error('User location is not supported'), { code: -32601 }),
  ]) {
    const res = classifyHarnessFailure(sample)
    assert.equal(res.code, 'provider_region_unsupported', `provider_region_unsupported expected for: ${String(sample?.message || sample)}`)
    assert.equal(res.matchedRuleId, 'R05_provider_region_unsupported')
    assert.match(res.remedy, /代理|地区/)
    assert.ok(!genericCodes.has(res.code))
  }
})

test('agent JSON-RPC numeric codes act as wrappers (rules first, registry fallback when unmatched)', () => {
  // Exact regression probes from independent review
  const claudeRpc = classifyHarnessFailure(
    Object.assign(new Error('OAuth access token has expired. Please run /login'), { code: -32602 }),
  )
  assert.equal(claudeRpc.code, 'claude_code_signed_out')
  assert.equal(claudeRpc.matchedRuleId, 'R04_claude_code_signed_out')

  const codexRpc = classifyHarnessFailure(
    Object.assign(new Error('refresh token was revoked'), { code: -32001 }),
  )
  assert.equal(codexRpc.code, 'codex_signed_out')
  assert.equal(codexRpc.matchedRuleId, 'R01_codex_signed_out')

  const regionRpc = classifyHarnessFailure(
    Object.assign(new Error('User location is not supported'), { code: -32601 }),
  )
  assert.equal(regionRpc.code, 'provider_region_unsupported')
  assert.equal(regionRpc.matchedRuleId, 'R05_provider_region_unsupported')

  // Unmatched message with JSON-RPC code still falls back to kernel registry (Step 3)
  const unmatchedRpc = classifyHarnessFailure(
    Object.assign(new Error('unknown method custom/foo'), { code: -32601 }),
  )
  assert.equal(unmatchedRpc.code, '-32601')
  assert.equal(unmatchedRpc.matchedRuleId, 'K_METHOD_NOT_FOUND')
  assert.equal(unmatchedRpc.remedy, getErrorEntry(-32601).remedy)
})

test('#339 R27: Kimi ACP turn.agent_busy is a known failure and takes nothing from other rules', () => {
  const message = 'Invalid request: another turn is already in progress'
  // The recorded reply, the same as a client Error, code only, text only (lastError in a card), any case.
  for (const sample of [
    { code: -32600, message, data: { code: 'turn.agent_busy' } },
    Object.assign(new Error(message), { code: -32600, data: { code: 'turn.agent_busy' } }),
    { code: -32600, message: 'Invalid request', data: { code: 'turn.agent_busy' } },
    message,
    message.toUpperCase(),
  ]) {
    const res = classifyHarnessFailure(sample)
    assert.deepEqual([res.code, res.matchedRuleId], ['agent_busy', 'R27_agent_busy'], JSON.stringify(sample))
    assert.match(res.remedy, /未结束回合.*自动重试/)
  }
  assert.equal(HARNESS_FAILURE_RULES.at(-1).id, 'R27_agent_busy')
  assert.equal(HARNESS_FAILURE_RULES.length, 27)

  // A provider cause in the same text wins; near misses stay where they were.
  assert.equal(classifyHarnessFailure(`API Error: 429 rate limit; ${message}`).code, 'provider_rate_limited')
  assert.equal(classifyHarnessFailure('Too Many Requests').matchedRuleId, 'R14_provider_rate_limited')
  assert.equal(classifyHarnessFailure({ code: -32600, message: 'Invalid request' }).matchedRuleId, UNKNOWN_FAILURE_RULE_ID)
  assert.equal(classifyHarnessFailure('the agent is busy').matchedRuleId, UNKNOWN_FAILURE_RULE_ID)
  // Other string data.code values are still not read, so their classification does not move.
  for (const code of ['session.occupied', 'rate_limit_error', 'insufficient_quota', 'invalid_api_key']) {
    assert.equal(classifyHarnessFailure({ code: -32600, message: 'Invalid request', data: { code } }).matchedRuleId, UNKNOWN_FAILURE_RULE_ID, code)
  }
})

// -32600 is registered because the resend decision reads it. That must not become a diagnosis of its own.
test('#339: a registered INVALID_REQUEST (-32600) is no fallback: text and the unknown rule decide as before', () => {
  assert.equal(getErrorEntry(-32600).name, 'INVALID_REQUEST')
  const rule = input => { const { code, matchedRuleId } = classifyHarnessFailure(input); return [code, matchedRuleId] }
  for (const code of [-32600, '-32600']) {
    assert.deepEqual(rule({ code, message: 'Invalid request' }), ['unknown', 'R99_unknown'])
    assert.deepEqual(rule({ code, message: 'Invalid request', data: { code: 'session.occupied' } }), ['unknown', 'R99_unknown'])
    assert.deepEqual(rule({ code, message: 'Invalid request: upstream said ACP_TIMEOUT after 60 s' }), ['ACP_TIMEOUT', 'K_ACP_TIMEOUT'])
    assert.deepEqual(rule({ code, message: 'Invalid request: another turn is already in progress' }), ['agent_busy', 'R27_agent_busy'])
    assert.deepEqual(rule({ code, message: 'Invalid request: 429 Too Many Requests' }), ['provider_rate_limited', 'R14_provider_rate_limited'])
  }
  // The other registered numeric codes keep their fallback.
  assert.deepEqual(rule({ code: -32602, message: 'whatever' }), ['-32602', 'K_INVALID_PARAMS'])
})

test('narrowed rules (R09/R12/R16) and documented priority order (rules precede text-scanned kernel codes)', () => {
  // Suggestion 1: ordered rules (Step 2) precede text-scanned kernel code tokens (Step 4)
  const tokenPlusOAuth = classifyHarnessFailure('TOOL_TIMEOUT then OAuth token expired')
  assert.equal(tokenPlusOAuth.code, 'claude_code_signed_out')
  assert.equal(tokenPlusOAuth.matchedRuleId, 'R04_claude_code_signed_out')

  const pureToolTimeout = classifyHarnessFailure('TOOL_TIMEOUT: tool call exceeded limit')
  assert.equal(pureToolTimeout.code, 'TOOL_TIMEOUT')
  assert.equal(pureToolTimeout.matchedRuleId, 'K_TOOL_TIMEOUT')

  // Suggestion 2: R16 requires overflow/exceeded/too long wording, not bare "context window"
  const falseContext500 = classifyHarnessFailure('context window 200k ok but 500 Internal Server Error')
  assert.equal(falseContext500.code, 'provider_upstream_error')
  assert.equal(falseContext500.matchedRuleId, 'R20_provider_upstream_error')

  for (const realOverflow of [
    'context length exceeded',
    'context window overflow',
    'Your context window is too long for this model',
    'prompt is too long',
  ]) {
    const res = classifyHarnessFailure(realOverflow)
    assert.equal(res.code, 'provider_context_overflow', `expected R16 for: ${realOverflow}`)
    assert.equal(res.matchedRuleId, 'R16_provider_context_overflow')
  }

  // Suggestion 3: R09 requires "fatal: Authentication failed", not bare "Authentication failed"
  const providerAuth = classifyHarnessFailure('Authentication failed for provider anthropic')
  assert.equal(providerAuth.code, 'provider_auth_invalid')
  assert.equal(providerAuth.matchedRuleId, 'R18_provider_auth_invalid')

  const gitAuth = classifyHarnessFailure("fatal: Authentication failed for 'https://github.com/org/repo.git'")
  assert.equal(gitAuth.code, 'git_auth_failed')
  assert.equal(gitAuth.matchedRuleId, 'R09_git_auth_failed')

  // Suggestion 4: ModelRejected maps to R12_model_not_found
  for (const rejected of ['ModelRejected', 'ModelRejected: requested model gpt-99 unavailable']) {
    const res = classifyHarnessFailure(rejected)
    assert.equal(res.code, 'model_not_found', `expected R12 for: ${rejected}`)
    assert.equal(res.matchedRuleId, 'R12_model_not_found')
  }
})

test('rule priority ordering: sharper specific rules precede generic 401/403/5xx/network/HTML rules', () => {
  const indexOfRule = id => HARNESS_FAILURE_RULES.findIndex(r => r.id === id)

  assert.ok(indexOfRule('R01_codex_signed_out') < indexOfRule('R18_provider_auth_invalid'))
  assert.ok(indexOfRule('R03_codex_provider_mismatch') < indexOfRule('R18_provider_auth_invalid'))
  assert.ok(indexOfRule('R04_claude_code_signed_out') < indexOfRule('R18_provider_auth_invalid'))
  assert.ok(indexOfRule('R05_provider_region_unsupported') < indexOfRule('R19_provider_account_refused'))
  assert.ok(indexOfRule('R05_provider_region_unsupported') < indexOfRule('R20_provider_upstream_error'))
  assert.ok(indexOfRule('R14_provider_rate_limited') < indexOfRule('R20_provider_upstream_error'))
  assert.ok(indexOfRule('R15_provider_overloaded') < indexOfRule('R20_provider_upstream_error'))
  assert.ok(indexOfRule('R11_git_proxy_down') < indexOfRule('R24_provider_unreachable'))
  assert.ok(indexOfRule('R20_provider_upstream_error') < indexOfRule('R25_provider_html_response'))

  // 503 with overloaded -> overloaded, not generic 5xx
  assert.equal(classifyHarnessFailure('503 Service Unavailable: model is overloaded').code, 'provider_overloaded')
  // 503 with rate limit -> rate_limited, not generic 5xx
  assert.equal(classifyHarnessFailure('503 Service Unavailable: rate limit exceeded').code, 'provider_rate_limited')
  // Loopback proxy down -> git_proxy_down, not generic unreachable
  assert.equal(classifyHarnessFailure('Failed to connect to 127.0.0.1 port 7890: Connection refused').code, 'git_proxy_down')
  // Plain 401 -> provider_auth_invalid
  assert.equal(classifyHarnessFailure('401 Unauthorized: Incorrect API key provided').code, 'provider_auth_invalid')
  // Plain 502 -> provider_upstream_error
  assert.equal(classifyHarnessFailure('502 Bad Gateway').code, 'provider_upstream_error')
  // Bare HTML page without HTTP status -> provider_html_response
  assert.equal(classifyHarnessFailure('<!doctype html><html><body>Just a moment...</body></html>').code, 'provider_html_response')
})

test('kernel error registry integration and unknown fallback', () => {
  // Registered non-wrapper Error object
  const notInstalled = Object.assign(
    new Error('HARNESS_NOT_INSTALLED: no harness registered for engine "codex"'),
    { code: 'HARNESS_NOT_INSTALLED' },
  )
  const r1 = classifyHarnessFailure(notInstalled)
  assert.equal(r1.code, 'HARNESS_NOT_INSTALLED')
  assert.equal(r1.matchedRuleId, 'K_HARNESS_NOT_INSTALLED')
  assert.equal(r1.remedy, getErrorEntry('HARNESS_NOT_INSTALLED').remedy)

  // ACP_TIMEOUT Error beats generic model_timeout
  const acpTimeout = Object.assign(new Error('ACP session/prompt timed out after 30000 ms'), { code: 'ACP_TIMEOUT' })
  const r2 = classifyHarnessFailure(acpTimeout)
  assert.equal(r2.code, 'ACP_TIMEOUT')
  assert.equal(r2.matchedRuleId, 'K_ACP_TIMEOUT')
  assert.equal(r2.remedy, getErrorEntry('ACP_TIMEOUT').remedy)

  // Plain persisted string from ACP_EXIT
  const r3 = classifyHarnessFailure('ACP process exited (code=null signal=SIGKILL)')
  assert.equal(r3.code, 'ACP_EXIT')
  assert.equal(r3.matchedRuleId, 'K_ACP_EXIT')
  assert.equal(r3.remedy, getErrorEntry('ACP_EXIT').remedy)

  // Unknown inputs fall back deterministically
  for (const unknownInput of ['totally unrecognizable quirk 9981', '', '   ', null, undefined, {}]) {
    const res = classifyHarnessFailure(unknownInput)
    assert.deepEqual(res, {
      code: UNKNOWN_FAILURE_CODE,
      remedy: UNKNOWN_FAILURE_REMEDY,
      matchedRuleId: UNKNOWN_FAILURE_RULE_ID,
    })
  }
})

test('end-to-end: run.failed carries remedy, writes timeline & topic system message, and enriches get-todo-detail', async () => {
  const dir = makeTempRoot('ic-remedy-e2e-')
  let nextFailure = null
  const failingAdapter = {
    engine: 'hermes',
    onUpdate() { return () => {} },
    async createSession() { return { nativeId: 'native-1' } },
    async prompt() {
      const err = nextFailure || new Error('workspace routing discovery unauthorized')
      throw err
    },
    async cancel() {},
  }

  const emitted = []
  let core = null
  const adapterMap = new Map([['hermes', failingAdapter], ['hermes-acp', failingAdapter]])
  const runtime = createSessionRuntime({
    dataDir: dir,
    adapters: adapterMap,
    defaultAgent: 'hermes-acp',
    log: { info() {}, warn() {}, error() {} },
    emitPluginEvent: (type, data) => {
      emitted.push({ type, data })
      void core?.handleRuntimeEvent({ type, data })
    },
  })

  core = createCoreEngine({
    dataDir: dir,
    runtime,
    adapters: adapterMap,
    log: { info() {}, warn() {}, error() {} },
  })

  try {
    // Disable autoFallback and pin harness to our fake failing adapter so a single run.failed settles immediately
    const builder = core.db.listAgents().find(a => a.role === 'builder') || core.db.listAgents()[0]
    const chief = core.db.listAgents().find(a => a.role === 'chief') || builder
    const pinnedCfg = [{ id: 'cfg-test', label: '测试配置', harness: 'hermes-acp', authMode: 'native', provider: '', model: '', effort: '' }]
    core.db.saveAgent({ ...builder, harness: 'hermes-acp', autoFallback: false, modelConfigs: pinnedCfg })
    core.db.saveAgent({ ...chief, harness: 'hermes-acp', autoFallback: false, modelConfigs: pinnedCfg })

    const project = core.db.createProject({ name: 'Remedy Test Project', repoPath: '' })
    const { todo } = await core.dispatchRpc('create-todo', {
      projectId: project.id,
      title: '验证 codex_signed_out 处置建议',
      kind: 'research',
      agentId: builder.id,
    })

    // 1. Trigger a todo build failure with codex_signed_out
    nextFailure = new Error('workspace routing discovery unauthorized')
    const connectFrames = []
    await core.dispatchRpc('todo-action', { todoId: todo.id, action: 'start_build', agentId: builder.id })
    const runningTodo = core.db.getTodo(todo.id)
    const conn = runtime.connect(runningTodo.sessionId, evt => connectFrames.push(evt))

    await waitFor(() => core.db.getTodo(todo.id)?.phase === 'failed', { label: 'todo failed' })
    conn.close()

    const failedEvents = emitted.filter(e => e.type === 'chat.run.failed' && e.data.session_id === runningTodo.sessionId)
    assert.equal(failedEvents.length, 1, 'chat.run.failed emitted exactly once')
    assert.equal(failedEvents[0].data.error_code, 'codex_signed_out')
    assert.equal(failedEvents[0].data.matched_rule_id, 'R01_codex_signed_out')
    assert.match(failedEvents[0].data.remedy, /codex login/)

    // Verify timeline entry carries structured remedy + readable event text
    const { todo: detail } = await core.dispatchRpc('get-todo-detail', { todoId: todo.id })
    assert.equal(detail.phase, 'failed')
    assert.equal(detail.lastErrorCode, 'codex_signed_out')
    assert.equal(detail.lastErrorRuleId, 'R01_codex_signed_out')
    assert.match(detail.lastErrorRemedy, /codex login/)
    const failedTimeline = detail.timeline.filter(item => item?.kind === 'run.failed')
    assert.equal(failedTimeline.length, 1)
    assert.equal(failedTimeline[0].error, 'workspace routing discovery unauthorized')
    assert.equal(failedTimeline[0].errorCode, 'codex_signed_out')
    assert.equal(failedTimeline[0].matchedRuleId, 'R01_codex_signed_out')
    assert.equal(failedTimeline[0].remedy, detail.lastErrorRemedy)
    assert.match(failedTimeline[0].event, /建议处置：/)

    // Verify get-state stub also carries lastErrorRemedy when phase === 'failed'
    const state = await core.dispatchRpc('get-state', {})
    const stub = state.todos.find(t => t.id === todo.id)
    assert.equal(stub.lastErrorCode, 'codex_signed_out')
    assert.equal(stub.lastErrorRemedy, detail.lastErrorRemedy)

    // Suggestion 6: get-state omits lastErrorRemedy/lastErrorCode once card is not in failed phase
    core.db.updateTodo(todo.id, { phase: 'review' })
    const stateAfterRecover = await core.dispatchRpc('get-state', {})
    const recoveredStub = stateAfterRecover.todos.find(t => t.id === todo.id)
    assert.equal(recoveredStub.lastErrorRemedy, undefined)
    assert.equal(recoveredStub.lastErrorCode, undefined)

    // 2. Trigger a topic run failure with claude_code_signed_out
    nextFailure = new Error('Failed to authenticate. API Error: 401 OAuth access token has expired')
    const topic = core.db.createTopic({ title: 'Remedy Topic', projectId: project.id, agentId: chief.id })
    await core.dispatchRpc('send-topic-message', { topicId: topic.id, content: 'hello' })

    await waitFor(() => {
      const { messages } = core.db.listTopicMessages(topic.id, { limit: 20 })
      return messages.some(m => m.role === 'system' && m.meta?.kind === 'run_failed')
    }, { label: 'topic system run_failed message' })

    const { messages } = core.db.listTopicMessages(topic.id, { limit: 20 })
    const sysFail = messages.find(m => m.role === 'system' && m.meta?.kind === 'run_failed')
    assert.equal(sysFail.meta.errorCode, 'claude_code_signed_out')
    assert.equal(sysFail.meta.matchedRuleId, 'R04_claude_code_signed_out')
    assert.match(sysFail.meta.remedy, /\/login/)
    assert.match(sysFail.content, /建议处置：/)

    // 3. Trigger HARNESS_NOT_INSTALLED on a direct runtime session and check connect stream run.failed
    const missingSess = runtime.createSession({ title: 'missing engine', agent: 'unregistered-engine' })
    const missingFrames = []
    const missingConn = runtime.connect(missingSess.id, evt => missingFrames.push(evt))
    runtime.run(missingSess.id, 'ping')
    await waitFor(() => missingFrames.some(f => f.event === 'run.failed'), { label: 'missing engine run.failed' })
    missingConn.close()
    const rf = missingFrames.filter(f => f.event === 'run.failed')
    assert.equal(rf.length, 1)
    assert.equal(rf[0].error_code, 'HARNESS_NOT_INSTALLED')
    assert.equal(rf[0].matched_rule_id, 'K_HARNESS_NOT_INSTALLED')
    assert.equal(rf[0].remedy, getErrorEntry('HARNESS_NOT_INSTALLED').remedy)
  } finally {
    core.dispose()
    runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('todo error block matches timeline run.failed code and never shows engine remedy for gate or merge failures', async () => {
  const dir = makeTempRoot('ic-remedy-gate-')
  let nextFailure = null
  const failingAdapter = {
    engine: 'hermes',
    onUpdate() { return () => {} },
    async createSession() { return { nativeId: 'native-gate-1' } },
    async prompt() {
      throw nextFailure || new Error('opaque failure')
    },
    async cancel() {},
  }

  let core = null
  const adapterMap = new Map([['hermes', failingAdapter], ['hermes-acp', failingAdapter]])
  const runtime = createSessionRuntime({
    dataDir: dir,
    adapters: adapterMap,
    defaultAgent: 'hermes-acp',
    log: { info() {}, warn() {}, error() {} },
    emitPluginEvent: (type, data) => {
      void core?.handleRuntimeEvent({ type, data })
    },
  })

  core = createCoreEngine({
    dataDir: dir,
    runtime,
    adapters: adapterMap,
    log: { info() {}, warn() {}, error() {} },
  })

  try {
    const builder = core.db.listAgents().find(a => a.role === 'builder') || core.db.listAgents()[0]
    const pinnedCfg = [{ id: 'cfg-test', label: '测试配置', harness: 'hermes-acp', authMode: 'native', provider: '', model: '', effort: '' }]
    core.db.saveAgent({ ...builder, harness: 'hermes-acp', autoFallback: false, modelConfigs: pinnedCfg })

    const project = core.db.createProject({ name: 'Gate Isolation Project', repoPath: '' })

    // 1. Runtime throws internal kernel code ACP_TIMEOUT with an opaque message that text-only
    //    classification would map to "unknown": timeline code and drawer error block code MUST agree.
    const { todo: runtimeCard } = await core.dispatchRpc('create-todo', {
      projectId: project.id,
      title: '验证 timeline 与错误块 code 严格一致',
      kind: 'research',
      agentId: builder.id,
    })
    nextFailure = Object.assign(new Error('opaque timeout message without marker'), { code: 'ACP_TIMEOUT' })
    await core.dispatchRpc('todo-action', { todoId: runtimeCard.id, action: 'start_build', agentId: builder.id })
    await waitFor(() => core.db.getTodo(runtimeCard.id)?.phase === 'failed', { label: 'runtimeCard failed' })

    const { todo: runtimeDetail } = await core.dispatchRpc('get-todo-detail', { todoId: runtimeCard.id })
    const lastRunFailed = [...runtimeDetail.timeline].reverse().find(item => item?.kind === 'run.failed')
    assert.ok(lastRunFailed, 'timeline must contain run.failed entry')
    assert.equal(lastRunFailed.error, 'opaque timeout message without marker')
    assert.equal(lastRunFailed.errorCode, 'ACP_TIMEOUT')
    assert.equal(runtimeDetail.lastErrorCode, lastRunFailed.errorCode)
    assert.equal(runtimeDetail.lastErrorRemedy, lastRunFailed.remedy)
    assert.equal(runtimeDetail.lastErrorRuleId, 'K_ACP_TIMEOUT')

    // 2. If a subsequent non-engine failure (e.g. test gate or merge) overwrites lastError on that same card,
    //    entry.error !== todo.lastError -> drawer and get-state MUST NOT show an engine remedy.
    const gateSummaryAfterRun = 'npm test exited 1: ECONNREFUSED 127.0.0.1:5432 / 500 Internal Server Error'
    core.db.updateTodo(runtimeCard.id, {
      phase: 'failed',
      lastError: gateSummaryAfterRun,
      testGate: { executed: true, exitCode: 1, summary: gateSummaryAfterRun },
      timeline: [...runtimeDetail.timeline, { at: Date.now(), event: `测试门禁失败：${gateSummaryAfterRun}` }],
    })
    const { todo: overwrittenDetail } = await core.dispatchRpc('get-todo-detail', { todoId: runtimeCard.id })
    assert.equal(overwrittenDetail.lastError, gateSummaryAfterRun)
    assert.equal(overwrittenDetail.lastErrorRemedy, '')
    assert.equal(overwrittenDetail.lastErrorCode, '')
    assert.equal(overwrittenDetail.lastErrorRuleId, '')

    // 3. Standalone test gate failure (card has NO run.failed entry at all) whose summary contains
    //    ECONNREFUSED / Internal Server Error / Authentication failed MUST NOT get any engine remedy.
    const { todo: gateCard } = await core.dispatchRpc('create-todo', {
      projectId: project.id,
      title: '验证门禁失败不误报引擎处置建议',
      kind: 'code',
      agentId: builder.id,
    })
    const gateSummary = 'test gate failed: ECONNREFUSED 127.0.0.1:8080; 500 Internal Server Error; Authentication failed'
    core.db.updateTodo(gateCard.id, {
      phase: 'failed',
      lastError: gateSummary,
      testGate: { executed: true, exitCode: 1, summary: gateSummary },
      timeline: [
        { at: Date.now() - 1000, event: '启动构建' },
        { at: Date.now(), event: `测试门禁失败：${gateSummary}` },
      ],
    })
    const { todo: gateDetail } = await core.dispatchRpc('get-todo-detail', { todoId: gateCard.id })
    assert.equal(gateDetail.lastError, gateSummary)
    assert.equal(gateDetail.lastErrorRemedy, '')
    assert.equal(gateDetail.lastErrorCode, '')
    assert.equal(gateDetail.lastErrorRuleId, '')

    const state = await core.dispatchRpc('get-state', {})
    const gateStub = state.todos.find(t => t.id === gateCard.id)
    const overwrittenStub = state.todos.find(t => t.id === runtimeCard.id)
    assert.equal(gateStub.lastErrorRemedy, undefined)
    assert.equal(gateStub.lastErrorCode, undefined)
    assert.equal(overwrittenStub.lastErrorRemedy, undefined)
    assert.equal(overwrittenStub.lastErrorCode, undefined)

    // 4. Legacy compatibility fallback: pre-#31 card with NO structured run.failed entry but a legacy
    //    "构建失败：<lastError>" timeline line still derives remedy via text classification.
    const { todo: legacyCard } = await core.dispatchRpc('create-todo', {
      projectId: project.id,
      title: '验证历史旧卡无 run.failed 字段的文本兜底',
      kind: 'research',
      agentId: builder.id,
    })
    const legacyErr = 'workspace routing discovery unauthorized'
    core.db.updateTodo(legacyCard.id, {
      phase: 'failed',
      lastError: legacyErr,
      timeline: [{ at: Date.now(), event: `构建失败：${legacyErr}` }],
    })
    const { todo: legacyDetail } = await core.dispatchRpc('get-todo-detail', { todoId: legacyCard.id })
    assert.equal(legacyDetail.lastErrorCode, 'codex_signed_out')
    assert.match(legacyDetail.lastErrorRemedy, /codex login/)
  } finally {
    core.dispose()
    runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
