// @tier integration @area engine quota
// #134: Hermes session-cumulative usage vs per-turn usage accounting.
// Verifies delta calculation within a counting cycle, reconnect/restart baseline recovery,
// counter zeroing/rollback, missing baseline (never fabricates), duplicate frames/events,
// streamed + prompt result dedup, context usage independence, and non-Hermes per-turn parity.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createStreamJsonAdapter } from '../src/harness/stream-json/adapter.mjs'
import { createSessionRuntime, PLUGIN_EVENTS, CONNECT_EVENTS } from '../src/session-runtime.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  USAGE_ACCOUNTING,
  USAGE_SCOPES,
  extractBillableUsage,
  parseTokenCount,
  prepareUsageCycleState,
  reconcileRunUsage,
  resolveUsageScope,
} from '../src/shared/usage-accounting.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function acpManifest({ id = 'hermes-acp', engine = 'hermes' } = {}) {
  return {
    id,
    name: `Mock ${id}`,
    version: '1.0.0',
    description: 'test manifest',
    license_url: 'https://example.com/license',
    launch: { command: process.execPath, args: ['-e', ''] },
    _meta: {
      'infinite-code': {
        engine,
        vendor: 'test',
        protocol: 'acp',
        acpProtocolVersion: 1,
        modes: ['global'],
        mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false },
        permission: 'allow',
        mode: null,
        capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: false },
      },
    },
  }
}

/**
 * In-process ACP clientFactory double driving real `createAcpAdapter` wire handling
 * (`session/new`, `session/resume`, `session/load`, `session/prompt`, `session/update`, `onExit`).
 */
function makeAcpHarness({
  id = 'hermes-acp',
  engine = 'hermes',
  onNew,
  onResume,
  onLoad,
  onPrompt,
} = {}) {
  let seq = 0
  let currentClient = null
  let currentHandlers = null
  const rpcCalls = []
  const clientFactory = opts => {
    currentHandlers = opts
    const client = {
      pid: 1000 + (++seq),
      running: true,
      async start() {},
      async initialize() {
        return {
          agentInfo: { name: id, version: '1.0.4' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        }
      },
      async request(method, params) {
        rpcCalls.push({ method, params })
        if (method === 'session/new') {
          return onNew
            ? onNew(params, client, currentHandlers)
            : { sessionId: `acp-sess-${seq}` }
        }
        if (method === 'session/resume') {
          if (onResume) return onResume(params, client, currentHandlers)
          return {}
        }
        if (method === 'session/load') {
          if (onLoad) return onLoad(params, client, currentHandlers)
          return {}
        }
        if (method === 'session/prompt') {
          return onPrompt(params, {
            notifyUpdate(update) {
              currentHandlers.onNotification('session/update', {
                sessionId: params.sessionId,
                update,
              })
            },
          })
        }
        return {}
      },
      notify() {},
      async dispose() { this.running = false },
    }
    currentClient = client
    return client
  }
  const adapter = createAcpAdapter({
    manifest: acpManifest({ id, engine }),
    log: quiet,
    clientFactory,
  })
  return {
    adapter,
    rpcCalls,
    crash(msg = 'process exited') {
      if (currentClient) currentClient.running = false
      currentHandlers?.onExit?.(new Error(msg))
    },
  }
}

async function setupStack({ rootDir, adapters, defaultEngine = 'hermes', defaultHarness = 'hermes-acp' }) {
  const dataDir = join(rootDir, 'data')
  const workspaceDir = join(rootDir, 'ws')
  let engine = null
  const forwarder = createRuntimeEventForwarder(() => engine)
  const pluginEvents = []
  const runtime = createSessionRuntime({
    dataDir,
    adapters,
    defaultAgent: defaultEngine,
    emitPluginEvent: (type, data) => {
      pluginEvents.push({ type, data })
      forwarder.emit(type, data)
    },
    log: quiet,
  })
  engine = createCoreEngine({
    dataDir,
    workspaceDir,
    runtime,
    adapters,
    defaultHarness,
    startupRecovery: false,
    drainOnStartup: false,
    log: quiet,
  })
  const runtimeIdle = () => runtime.listSessions().every(s => !s.is_running)
  return {
    dataDir,
    workspaceDir,
    runtime,
    engine,
    pluginEvents,
    async drain() {
      await forwarder.drain({ isIdle: runtimeIdle })
      assert.deepEqual(forwarder.failures, [], 'no runtime event handler failures')
    },
    async close() {
      await forwarder.drain({ isIdle: runtimeIdle }).catch(() => {})
      engine.dispose()
      runtime.close()
    },
  }
}

test('#134 Hermes multi-turn cumulative usage records only per-turn deltas while keeping context usage independent', async () => {
  const rootDir = makeTempRoot('ic-k134-hermes-multi-')
  const turns = [
    {
      context: { used: 12000, size: 200000 },
      usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 5000, thoughtTokens: 50, totalTokens: 6200 },
    },
    {
      context: { used: 18500, size: 200000 },
      usage: { inputTokens: 1800, outputTokens: 500, cachedReadTokens: 17000, thoughtTokens: 120, totalTokens: 19300 },
    },
    {
      context: { used: 22000, size: 200000 },
      usage: { inputTokens: 2100, outputTokens: 620, cachedReadTokens: 25000, thoughtTokens: 120, totalTokens: 27720 },
    },
  ]
  let idx = 0
  const harness = makeAcpHarness({
    id: 'hermes-acp',
    engine: 'hermes',
    onNew: () => ({ sessionId: 'hermes-cycle-1' }),
    onPrompt: (_params, { notifyUpdate }) => {
      const t = turns[idx++]
      notifyUpdate({ sessionUpdate: 'usage_update', used: t.context.used, size: t.context.size })
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${idx}` } })
      return { stopReason: 'end_turn', usage: t.usage }
    },
  })
  const stack = await setupStack({ rootDir, adapters: new Map([['hermes', harness.adapter]]) })
  try {
    const topic = stack.engine.db.createTopic({ title: 'Hermes Multi-turn' })
    const sess = stack.runtime.createSession({ title: 'Hermes Session', agent: 'hermes', cwd: rootDir })
    stack.engine.db.updateTopic(topic.id, { sessionId: sess.id })

    const r1 = await stack.runtime.run(sess.id, 'turn 1', { wait: true })
    const r2 = await stack.runtime.run(sess.id, 'turn 2', { wait: true })
    const r3 = await stack.runtime.run(sess.id, 'turn 3', { wait: true })
    await stack.drain()

    // Per-turn deltas on run results
    assert.equal(r1.usage?.usageScope, 'session_cumulative')
    assert.equal(r1.usage?.usageAccounting, 'delta')
    assert.equal(r1.usage?.inputTokens, 1000)
    assert.equal(r1.usage?.outputTokens, 200)
    assert.equal(r1.usage?.cacheReadTokens, 5000)
    assert.equal(r1.usage?.thoughtTokens, 50)
    assert.equal(r1.usage?.totalTokens, 6200)

    assert.equal(r2.usage?.usageAccounting, 'delta')
    assert.equal(r2.usage?.inputTokens, 800)
    assert.equal(r2.usage?.outputTokens, 300)
    assert.equal(r2.usage?.cacheReadTokens, 12000)
    assert.equal(r2.usage?.thoughtTokens, 70)
    assert.equal(r2.usage?.totalTokens, 13100)

    assert.equal(r3.usage?.usageAccounting, 'delta')
    assert.equal(r3.usage?.inputTokens, 300)
    assert.equal(r3.usage?.outputTokens, 120)
    assert.equal(r3.usage?.cacheReadTokens, 8000)
    assert.equal(r3.usage?.thoughtTokens, 0)
    assert.equal(r3.usage?.totalTokens, 8420)

    // DB usage_records must sum to the final cumulative total, never double-counting history
    const records = stack.engine.db.listUsageRecords({ limit: 20 })
    assert.equal(records.length, 3)
    const summary = stack.engine.db.summarizeUsage()
    assert.equal(summary.inputTokens, 2100)
    assert.equal(summary.outputTokens, 620)
    assert.equal(summary.cacheReadTokens, 25000)
    assert.equal(summary.totalTokens, 27720)

    // Context usage stays independent (from usage_update, never from inputTokens)
    const storedTopic = stack.engine.db.getTopic(topic.id)
    assert.equal(storedTopic?.modelState?.contextUsed, 22000)
    assert.equal(storedTopic?.modelState?.contextWindow, 200000)
    assert.equal(storedTopic?.modelState?.contextUsedSource, 'usage_update')
  } finally {
    await stack.close()
    await harness.adapter.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('#134 Hermes reconnect (session/resume), fallback to session/new, and runtime restart baseline recovery', async () => {
  const rootDir = makeTempRoot('ic-k134-hermes-reconnect-')
  let resumeShouldFail = false
  let newSeq = 0
  const replyQueue = [
    { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }, // Turn 1 on acp-1
    { inputTokens: 1500, outputTokens: 350, totalTokens: 1850 }, // Turn 2 after process crash + session/resume acp-1
    { inputTokens: 2100, outputTokens: 500, totalTokens: 2600 }, // Turn 3 after runtime restart + resume acp-1
    { inputTokens: 4000, outputTokens: 900, totalTokens: 4900 }, // Turn 4 after process crash + resume fail → session/new acp-2
  ]
  const harness = makeAcpHarness({
    id: 'hermes-acp',
    engine: 'hermes',
    onNew: () => ({ sessionId: `hermes-acp-${++newSeq}` }),
    onResume: () => {
      if (resumeShouldFail) throw new Error('session retired')
      return {}
    },
    onLoad: () => {
      if (resumeShouldFail) throw new Error('session retired')
      return {}
    },
    onPrompt: (_params, { notifyUpdate }) => {
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return { stopReason: 'end_turn', usage: replyQueue.shift() }
    },
  })

  const stack1 = await setupStack({ rootDir, adapters: new Map([['hermes', harness.adapter]]) })
  let sid = ''
  try {
    const sess = stack1.runtime.createSession({ title: 'Reconnect Test', agent: 'hermes', cwd: rootDir })
    sid = sess.id

    // Turn 1: fresh session/new hermes-acp-1
    const r1 = await stack1.runtime.run(sid, 't1', { wait: true })
    assert.equal(r1.usage?.inputTokens, 1000)
    assert.equal(r1.usage?.outputTokens, 200)

    // Process crash → adapter detaches → Turn 2 reattaches via session/resume hermes-acp-1
    harness.crash('hermes acp died')
    const r2 = await stack1.runtime.run(sid, 't2', { wait: true })
    assert.equal(r2.usage?.usageAccounting, 'delta')
    assert.equal(r2.usage?.inputTokens, 500, 'Turn 2 after process reconnect must diff from persisted baseline')
    assert.equal(r2.usage?.outputTokens, 150)

    await stack1.drain()
  } finally {
    await stack1.close()
    await harness.adapter.dispose()
  }

  // Kernel/runtime restart on the SAME dataDir: adapter resumes hermes-acp-1 → persisted baseline in SQLite must survive!
  const resumedAdapter = {
    id: 'hermes-acp',
    usageScope: 'session_cumulative',
    onUpdate: () => () => {},
    async createSession() {
      return { sessionId: 'hermes-acp-1', acpSessionId: 'hermes-acp-1', sessionOpened: 'session/resume' }
    },
    async prompt() {
      return { stopReason: 'end_turn', usage: replyQueue.shift() }
    },
    async cancel() {},
  }
  const stack2 = await setupStack({ rootDir, adapters: new Map([['hermes', resumedAdapter]]) })
  try {
    const r3 = await stack2.runtime.run(sid, 't3', { wait: true })
    await stack2.drain()
    assert.equal(r3.usage?.usageAccounting, 'delta')
    assert.equal(r3.usage?.inputTokens, 600, 'Turn 3 after kernel restart must recover baseline from kernel.sqlite')
    assert.equal(r3.usage?.outputTokens, 150)
  } finally {
    await stack2.close()
  }

  // Process reconnect where resume/load fails → fallback to session/new (new cycle hermes-acp-2 starting from 0)
  resumeShouldFail = true
  const harness3 = makeAcpHarness({
    id: 'hermes-acp',
    engine: 'hermes',
    onNew: () => ({ sessionId: `hermes-acp-${++newSeq}` }),
    onResume: () => { throw new Error('gone') },
    onLoad: () => { throw new Error('gone') },
    onPrompt: (_params, { notifyUpdate }) => {
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh' } })
      return { stopReason: 'end_turn', usage: replyQueue.shift() }
    },
  })
  const stack3 = await setupStack({ rootDir, adapters: new Map([['hermes', harness3.adapter]]) })
  try {
    const r4 = await stack3.runtime.run(sid, 't4', { wait: true })
    await stack3.drain()
    assert.equal(r4.usage?.usageAccounting, 'delta')
    assert.equal(r4.usage?.inputTokens, 4000, 'New session/new cycle starts from 0 even if larger than prior cycle baseline')
    assert.equal(r4.usage?.outputTokens, 900)

    const summary = stack3.engine.db.summarizeUsage()
    assert.equal(summary.inputTokens, 1000 + 500 + 600 + 4000)
    assert.equal(summary.outputTokens, 200 + 150 + 150 + 900)
  } finally {
    await stack3.close()
    await harness3.adapter.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('#134 Hermes counter zeroing and counter rollback start a fresh cycle from zero without negative deltas', async () => {
  const rootDir = makeTempRoot('ic-k134-hermes-reset-')
  const sequence = [
    { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 3000, totalTokens: 4200 }, // Turn 1
    { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, totalTokens: 0 },            // Turn 2: explicit zeroing
    { inputTokens: 350, outputTokens: 80, cachedReadTokens: 1000, totalTokens: 1430 },   // Turn 3: after zeroing
    { inputTokens: 1200, outputTokens: 300, cachedReadTokens: 4000, totalTokens: 5500 }, // Turn 4: normal increment
    { inputTokens: 250, outputTokens: 350, cachedReadTokens: 500, totalTokens: 1100 },   // Turn 5: rollback (in<1200, out>300)
    { inputTokens: 600, outputTokens: 420, cachedReadTokens: 1200, totalTokens: 2220 },  // Turn 6: increment after rollback
  ]
  const harness = makeAcpHarness({
    id: 'hermes-acp',
    engine: 'hermes',
    onNew: () => ({ sessionId: 'hermes-reset-1' }),
    onPrompt: (_params, { notifyUpdate }) => {
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return { stopReason: 'end_turn', usage: sequence.shift() }
    },
  })
  const stack = await setupStack({ rootDir, adapters: new Map([['hermes', harness.adapter]]) })
  try {
    const sess = stack.runtime.createSession({ title: 'Reset Test', agent: 'hermes', cwd: rootDir })
    const results = []
    for (let i = 0; i < 6; i++) {
      results.push(await stack.runtime.run(sess.id, `t${i + 1}`, { wait: true }))
    }
    await stack.drain()

    // Turn 1
    assert.deepEqual([results[0].usage.inputTokens, results[0].usage.outputTokens, results[0].usage.cacheReadTokens], [1000, 200, 3000])
    // Turn 2: zeroed
    assert.equal(results[1].usage.usageAccounting, 'cycle_reset')
    assert.deepEqual([results[1].usage.inputTokens, results[1].usage.outputTokens, results[1].usage.cacheReadTokens], [0, 0, 0])
    // Turn 3: fresh from 0
    assert.equal(results[2].usage.usageAccounting, 'delta')
    assert.deepEqual([results[2].usage.inputTokens, results[2].usage.outputTokens, results[2].usage.cacheReadTokens], [350, 80, 1000])
    // Turn 4: delta
    assert.deepEqual([results[3].usage.inputTokens, results[3].usage.outputTokens, results[3].usage.cacheReadTokens], [850, 220, 3000])
    // Turn 5: atomic rollback — whole counter set measured from 0 (output is 350, NOT 350-300=50)
    assert.equal(results[4].usage.usageAccounting, 'cycle_reset')
    assert.deepEqual([results[4].usage.inputTokens, results[4].usage.outputTokens, results[4].usage.cacheReadTokens], [250, 350, 500])
    // Turn 6: delta after rollback
    assert.equal(results[5].usage.usageAccounting, 'delta')
    assert.deepEqual([results[5].usage.inputTokens, results[5].usage.outputTokens, results[5].usage.cacheReadTokens], [350, 70, 700])

    // Zero-delta Turn 2 must not add a 0-token row; total sums exact per-turn usage across all cycles
    const records = stack.engine.db.listUsageRecords({ limit: 20 })
    assert.equal(records.length, 5)
    const summary = stack.engine.db.summarizeUsage()
    assert.equal(summary.inputTokens, 1000 + 350 + 850 + 250 + 350)
    assert.equal(summary.outputTokens, 200 + 80 + 220 + 350 + 70)
    assert.equal(summary.cacheReadTokens, 3000 + 1000 + 3000 + 500 + 700)
  } finally {
    await stack.close()
    await harness.adapter.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('#134 Hermes missing baseline never fabricates delta, preserves context usage, and anchors baseline for next turn', async () => {
  const rootDir = makeTempRoot('ic-k134-hermes-missing-base-')
  const listeners = new Set()
  const turns = [
    { inputTokens: 50000, outputTokens: 8000, totalTokens: 58000 },
    { inputTokens: 51500, outputTokens: 8400, totalTokens: 59900 },
  ]
  const resumedForeignAdapter = {
    id: 'hermes-acp',
    usageScope: 'session_cumulative',
    onUpdate: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession() {
      return { sessionId: 'foreign-acp-99', acpSessionId: 'foreign-acp-99', sessionOpened: 'session/resume' }
    },
    async prompt(sessionId) {
      const u = turns.shift()
      for (const fn of listeners) {
        fn({ sessionId, type: 'usage', usage: { contextUsed: 45000, contextSize: 200000 } })
        fn({ sessionId, type: 'text.delta', text: 'hi' })
      }
      return { stopReason: 'end_turn', usage: u }
    },
    async cancel() {},
  }
  const stack = await setupStack({ rootDir, adapters: new Map([['hermes', resumedForeignAdapter]]) })
  try {
    const topic = stack.engine.db.createTopic({ title: 'Missing Baseline Topic' })
    const sess = stack.runtime.createSession({ title: 'Resumed Without Baseline', agent: 'hermes', cwd: rootDir })
    stack.engine.db.updateTopic(topic.id, { sessionId: sess.id })

    // Turn 1: resumed without stored baseline → MUST NOT fabricate 50000/8000
    const r1 = await stack.runtime.run(sess.id, 'first observed', { wait: true })
    await stack.drain()
    assert.equal(r1.usage?.usageScope, 'session_cumulative')
    assert.equal(r1.usage?.usageAccounting, 'unknown')
    assert.equal(r1.usage?.usageUnknownReason, 'missing_baseline')
    assert.equal(r1.usage?.inputTokens, null)
    assert.equal(r1.usage?.outputTokens, null)
    assert.equal(stack.engine.db.listUsageRecords({ limit: 10 }).length, 0, 'missing baseline must not write fabricated usage_records row')
    assert.equal(stack.engine.db.getTopic(topic.id)?.modelState?.contextUsed, 45000, 'context usage still updated independently')

    // Turn 2: same cycle now anchored at (50000, 8000) → exact delta (1500, 400)
    const r2 = await stack.runtime.run(sess.id, 'second observed', { wait: true })
    await stack.drain()
    assert.equal(r2.usage?.usageAccounting, 'delta')
    assert.equal(r2.usage?.inputTokens, 1500)
    assert.equal(r2.usage?.outputTokens, 400)
    assert.equal(r2.usage?.totalTokens, 1900)
    const records = stack.engine.db.listUsageRecords({ limit: 10 })
    assert.equal(records.length, 1)
    assert.equal(records[0].inputTokens, 1500)
    assert.equal(records[0].outputTokens, 400)
  } finally {
    await stack.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('#134 Hermes duplicate streamed frames, streamed+prompt same cumulative, repeated cumulative across turns, and duplicate orchestrator events do not double-count', async () => {
  const rootDir = makeTempRoot('ic-k134-hermes-dup-')
  const listeners = new Set()
  let turnNo = 0
  const adapter = {
    id: 'hermes-acp',
    usageScope: 'session_cumulative',
    onUpdate: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession() {
      return { sessionId: 'hermes-dup-1', acpSessionId: 'hermes-dup-1', sessionOpened: turnNo === 0 ? 'new' : 'reused' }
    },
    async prompt(sessionId) {
      turnNo += 1
      const emit = ev => { for (const fn of listeners) fn({ sessionId, ...ev }) }
      if (turnNo === 1) {
        // Duplicate streamed frames + progression + 0-heartbeat + prompt result repeating exact same cumulative!
        emit({ type: 'usage', usage: { inputTokens: 120, outputTokens: 30, contextUsed: 8000, contextSize: 200000 } })
        emit({ type: 'usage', usage: { inputTokens: 120, outputTokens: 30, contextUsed: 8000, contextSize: 200000 } })
        emit({ type: 'usage', usage: { inputTokens: 300, outputTokens: 70, contextUsed: 11000, contextSize: 200000 } })
        emit({ type: 'usage', usage: { contextUsed: 0, contextSize: 200000 } })
        emit({ type: 'text.delta', text: 't1' })
        return { stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 70, totalTokens: 370 } }
      }
      if (turnNo === 2) {
        // Turn 2 returns identical cumulative (e.g. cancelled before API call) → delta = 0
        emit({ type: 'text.delta', text: 't2' })
        return { stopReason: 'cancelled', usage: { inputTokens: 300, outputTokens: 70, totalTokens: 370 } }
      }
      if (turnNo === 3) {
        // Turn 3 sends streamed cumulative only (result.usage = null) + context-only follow-up frame
        emit({ type: 'usage', usage: { inputTokens: 500, outputTokens: 110, totalTokens: 610, contextUsed: 14000, contextSize: 200000 } })
        emit({ type: 'usage', usage: { inputTokens: 500, outputTokens: 110, totalTokens: 610 } })
        emit({ type: 'usage', usage: { contextUsed: 14500, contextSize: 200000 } })
        emit({ type: 'text.delta', text: 't3' })
        return { stopReason: 'end_turn', usage: null }
      }
      // Turn 4: prompt result re-reports the exact same cumulative (500, 110) already accounted in Turn 3
      emit({ type: 'text.delta', text: 't4' })
      return { stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 110, totalTokens: 610 } }
    },
    async cancel() {},
  }

  const stack = await setupStack({ rootDir, adapters: new Map([['hermes', adapter]]) })
  try {
    const topic = stack.engine.db.createTopic({ title: 'Dup Test' })
    const sess = stack.runtime.createSession({ title: 'Dup Session', agent: 'hermes', cwd: rootDir })
    stack.engine.db.updateTopic(topic.id, { sessionId: sess.id })

    const r1 = await stack.runtime.run(sess.id, 'p1', { wait: true })
    const r2 = await stack.runtime.run(sess.id, 'p2', { wait: true })
    const r3 = await stack.runtime.run(sess.id, 'p3', { wait: true })
    const r4 = await stack.runtime.run(sess.id, 'p4', { wait: true })
    await stack.drain()

    assert.equal(r1.usage?.inputTokens, 300)
    assert.equal(r1.usage?.outputTokens, 70)
    assert.equal(r2.usage?.inputTokens, 0)
    assert.equal(r2.usage?.outputTokens, 0)
    assert.equal(r3.usage?.inputTokens, 200)
    assert.equal(r3.usage?.outputTokens, 40)
    assert.equal(r4.usage?.inputTokens, 0)
    assert.equal(r4.usage?.outputTokens, 0)

    // Replay duplicate chat.usage.updated + usage.updated for the SAME run_id → must be idempotent!
    await stack.engine.handleRuntimeEvent({
      type: PLUGIN_EVENTS.usage,
      data: { session_id: sess.id, run_id: r1.run_id, usage: r1.usage },
    })
    await stack.engine.handleRuntimeEvent({
      type: CONNECT_EVENTS.usage,
      data: { session_id: sess.id, run_id: r1.run_id, usage: r1.usage },
    })
    // Context-only follow-up on same run_id must still update contextUsed without inserting a token row
    await stack.engine.handleRuntimeEvent({
      type: PLUGIN_EVENTS.usage,
      data: { session_id: sess.id, run_id: r1.run_id, usage: { contextUsed: 15500, contextSize: 200000, inputTokens: null, outputTokens: null } },
    })

    const records = stack.engine.db.listUsageRecords({ limit: 20 })
    assert.equal(records.length, 2, 'only Turn 1 (300/70) and Turn 3 (200/40) had positive deltas')
    const summary = stack.engine.db.summarizeUsage()
    assert.equal(summary.inputTokens, 500)
    assert.equal(summary.outputTokens, 110)
    assert.equal(summary.totalTokens, 610)
    assert.equal(stack.engine.db.getTopic(topic.id)?.modelState?.contextUsed, 15500)
  } finally {
    await stack.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('#134 non-Hermes ACP harnesses (codex/claude/dsh), stream-json, and unknown-scope adapters preserve exact per-turn accounting', async () => {
  const rootDir = makeTempRoot('ic-k134-non-hermes-')

  // 1. Non-Hermes ACP: codex, claude-code, dsh
  for (const [id, engine] of [['codex-acp', 'codex'], ['claude-acp', 'claude-code'], ['dsh-acp', 'dsh']]) {
    const dir = join(rootDir, id)
    const turns = [
      { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400, totalTokens: 1600 },
      { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400, totalTokens: 1600 }, // equal to Turn 1
      { inputTokens: 400, outputTokens: 80, cachedReadTokens: 100, totalTokens: 580 },    // smaller than Turn 2
      { inputTokens: 1500, outputTokens: 300, cachedReadTokens: 600, totalTokens: 2400 }, // larger than Turn 3
    ]
    const h = makeAcpHarness({
      id,
      engine,
      onNew: () => ({ sessionId: `${id}-s1` }),
      onPrompt: (_params, { notifyUpdate }) => {
        notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
        return { stopReason: 'end_turn', usage: turns.shift() }
      },
    })
    const stack = await setupStack({ rootDir: dir, adapters: new Map([[engine, h.adapter]]), defaultEngine: engine, defaultHarness: id })
    try {
      const sess = stack.runtime.createSession({ title: `${id} test`, agent: engine, cwd: rootDir })
      const out = []
      for (let i = 0; i < 4; i++) out.push(await stack.runtime.run(sess.id, `p${i}`, { wait: true }))
      await stack.drain()

      assert.deepEqual(out.map(r => [r.usage.inputTokens, r.usage.outputTokens, r.usage.usageScope]), [
        [1000, 200, 'turn'],
        [1000, 200, 'turn'],
        [400, 80, 'turn'],
        [1500, 300, 'turn'],
      ], `${id} must stay strictly per-turn`)
      const summary = stack.engine.db.summarizeUsage()
      assert.equal(summary.inputTokens, 3900)
      assert.equal(summary.outputTokens, 780)
      assert.equal(summary.cacheReadTokens, 1500)
      assert.equal(summary.totalTokens, 6180)
    } finally {
      await stack.close()
      await h.adapter.dispose()
    }
  }

  // 2. stream-json harness (claude dialect): two turns with identical usage both recorded per-turn
  const sjScript = join(rootDir, 'fake-stream-json.mjs')
  writeFileSync(sjScript, `
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0) }
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sj-1', model: 'demo-model', tools: [], mcp_servers: [] }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 200 } }))
`)
  const sjAdapter = createStreamJsonAdapter({
    manifest: {
      id: 'demo-cli',
      name: 'Demo CLI',
      version: '1.0.0',
      description: 'stream-json test',
      license_url: 'https://example.com/license',
      launch: { command: process.execPath, args: [sjScript, '{{prompt}}'] },
      _meta: {
        'infinite-code': {
          engine: 'demo-sj',
          vendor: 'test',
          protocol: 'stream-json',
          modes: ['global'],
          mcp: { transport: 'http', verifyListed: false },
          permission: 'allow',
          capabilities: { loadSession: false, resumeSession: false, usage: true, http_mcp: false, interject: false, checkpoint: 'restart' },
          streamJson: { dialect: 'claude', prompt: 'arg' },
        },
      },
    },
    cwd: rootDir,
    log: quiet,
  })
  const sjStack = await setupStack({ rootDir: join(rootDir, 'sj'), adapters: new Map([['demo-sj', sjAdapter]]), defaultEngine: 'demo-sj', defaultHarness: 'demo-cli' })
  try {
    const sess = sjStack.runtime.createSession({ title: 'SJ Test', agent: 'demo-sj', cwd: rootDir })
    const r1 = await sjStack.runtime.run(sess.id, 'p1', { wait: true })
    const r2 = await sjStack.runtime.run(sess.id, 'p2', { wait: true })
    await sjStack.drain()
    assert.equal(r1.usage?.usageScope, 'turn')
    assert.equal(r1.usage?.inputTokens, 500)
    assert.equal(r2.usage?.inputTokens, 500)
    const summary = sjStack.engine.db.summarizeUsage()
    assert.equal(summary.inputTokens, 1000)
    assert.equal(summary.outputTokens, 200)
    assert.equal(summary.cacheReadTokens, 400)
  } finally {
    await sjStack.close()
    await sjAdapter.dispose()
  }

  // 3. Unknown-scope adapter: never fabricates cumulative delta; keeps existing per-turn pass-through
  const unknownAdapter = {
    id: 'custom-unknown',
    onUpdate: () => () => {},
    async createSession({ sessionId }) { return { sessionId } },
    async prompt() { return { stopReason: 'end_turn', usage: { inputTokens: 250, outputTokens: 50 } } },
    async cancel() {},
  }
  const unkStack = await setupStack({ rootDir: join(rootDir, 'unk'), adapters: new Map([['hermes', unknownAdapter]]) })
  try {
    const sess = unkStack.runtime.createSession({ title: 'Unknown Scope', agent: 'hermes', cwd: rootDir })
    const r1 = await unkStack.runtime.run(sess.id, 'u1', { wait: true })
    const r2 = await unkStack.runtime.run(sess.id, 'u2', { wait: true })
    await unkStack.drain()
    assert.equal(r1.usage?.usageScope, 'unknown')
    assert.equal(r1.usage?.inputTokens, 250)
    assert.equal(r2.usage?.inputTokens, 250, 'unknown scope must not fabricate cumulative delta')
    assert.equal(unkStack.engine.db.summarizeUsage().inputTokens, 500)
  } finally {
    await unkStack.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('#134 usage-accounting unit invariants: token parser, alias stripping, cycleId mismatch, and partial seeded baseline', () => {
  // Non-negative safe integer parsing rejects booleans, blanks, negatives, floats, NaN, objects
  for (const bad of [null, undefined, true, false, '', '   ', -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
    assert.equal(parseTokenCount(bad), null, `expected null for ${String(bad)}`)
  }
  assert.equal(parseTokenCount(0), 0)
  assert.equal(parseTokenCount(42), 42)
  assert.equal(parseTokenCount('42'), 42)

  // Scope resolution precedence
  assert.equal(resolveUsageScope({ usageScope: 'session_cumulative' }, { usageScope: 'turn' }), USAGE_SCOPES.sessionCumulative)
  assert.equal(resolveUsageScope({ usageScope: 'turn' }, { gateway: true }), USAGE_SCOPES.turn)
  assert.equal(resolveUsageScope({ cumulative: true }, null), USAGE_SCOPES.sessionCumulative)
  assert.equal(resolveUsageScope(null, { gateway: true }), USAGE_SCOPES.sessionCumulative)
  assert.equal(resolveUsageScope(null, { protocol: 'stream-json' }), USAGE_SCOPES.turn)
  assert.equal(resolveUsageScope(null, { id: 'plain-mock' }), USAGE_SCOPES.unknown)

  // Raw token aliases (input_tokens / cachedReadTokens / total_tokens) must NEVER leak stale cumulative counts onto delta
  const state0 = prepareUsageCycleState(null, { scope: USAGE_SCOPES.sessionCumulative, cycleId: 'c1', sessionOpened: 'new' })
  const turn1 = reconcileRunUsage({
    rawUsage: { input_tokens: 100, output_tokens: 20, cachedReadTokens: 500, total_tokens: 620 },
    scope: USAGE_SCOPES.sessionCumulative,
    cycleState: state0,
    cycleId: 'c1',
  })
  const turn2 = reconcileRunUsage({
    rawUsage: { input_tokens: 180, output_tokens: 45, cachedReadTokens: 900, total_tokens: 1125 },
    scope: USAGE_SCOPES.sessionCumulative,
    cycleState: turn1.nextState,
    cycleId: 'c1',
  })
  assert.equal(turn2.usage.usageAccounting, USAGE_ACCOUNTING.delta)
  assert.equal(turn2.usage.inputTokens, 80)
  assert.equal(turn2.usage.outputTokens, 25)
  assert.equal(turn2.usage.cacheReadTokens, 400)
  assert.equal(turn2.usage.totalTokens, 505)
  assert.equal('input_tokens' in turn2.usage, false, 'raw snake_case alias must not leak cumulative value')
  assert.equal('cachedReadTokens' in turn2.usage, false, 'raw cachedReadTokens alias must not leak cumulative value')
  assert.equal('total_tokens' in turn2.usage, false, 'raw total_tokens alias must not leak cumulative value')

  // Mismatched cycleId on resume must invalidate prior cycle baseline instead of subtracting old cycle from new cycle
  const mismatched = prepareUsageCycleState(turn2.nextState, {
    scope: USAGE_SCOPES.sessionCumulative,
    cycleId: 'c2-different',
    sessionOpened: 'session/resume',
  })
  assert.equal(mismatched.baselineKnown, false)
  const missRes = reconcileRunUsage({
    rawUsage: { inputTokens: 9000, outputTokens: 1000 },
    scope: USAGE_SCOPES.sessionCumulative,
    cycleState: mismatched,
    cycleId: 'c2-different',
  })
  assert.equal(missRes.usage.usageAccounting, USAGE_ACCOUNTING.unknown)
  assert.equal(missRes.usage.inputTokens, null)
  assert.equal(extractBillableUsage(missRes.usage), null)

  // Seeded mid-session baseline without cacheReadTokens must not fabricate cacheReadTokens delta when it first appears
  const afterSeed = reconcileRunUsage({
    rawUsage: { inputTokens: 9300, outputTokens: 1050, cachedReadTokens: 4000 },
    scope: USAGE_SCOPES.sessionCumulative,
    cycleState: missRes.nextState,
    cycleId: 'c2-different',
  })
  assert.equal(afterSeed.usage.inputTokens, 300)
  assert.equal(afterSeed.usage.outputTokens, 50)
  assert.equal(afterSeed.usage.cacheReadTokens, undefined, 'unobserved counter on seeded baseline is not fabricated')
  const afterCacheSeeded = reconcileRunUsage({
    rawUsage: { inputTokens: 9500, outputTokens: 1100, cachedReadTokens: 5200 },
    scope: USAGE_SCOPES.sessionCumulative,
    cycleState: afterSeed.nextState,
    cycleId: 'c2-different',
  })
  assert.equal(afterCacheSeeded.usage.cacheReadTokens, 1200, 'subsequent turn diffs once counter is seeded')
})

test('#134 Hermes context usage stays independent when cumulative inputTokens exceeds context window, and Turn 1 null usage preserves fresh zero baseline', async () => {
  const rootDir = makeTempRoot('ic-k134-ctx-indep-')
  const warnEvents = []
  let turnNo = 0
  const harness = makeAcpHarness({
    id: 'hermes-acp',
    engine: 'hermes',
    onNew: () => ({
      sessionId: 'hermes-ctx-1',
      models: {
        currentModelId: 'custom:demo:m-200k',
        availableModels: [{ modelId: 'custom:demo:m-200k', name: 'Demo 200K', _meta: { totalContextTokens: 200000 } }],
      },
    }),
    onPrompt: (_params, { notifyUpdate }) => {
      turnNo += 1
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `r${turnNo}` } })
      if (turnNo === 1) {
        // Turn 1 returns no token usage (e.g. local command or context-only) — fresh zero baseline must persist for Turn 2
        notifyUpdate({ sessionUpdate: 'usage_update', used: 20000, size: 200000 })
        return { stopReason: 'end_turn', usage: null }
      }
      if (turnNo === 2) {
        notifyUpdate({ sessionUpdate: 'usage_update', used: 35000, size: 200000 })
        return { stopReason: 'end_turn', usage: { inputTokens: 180000, outputTokens: 2000, totalTokens: 182000 } }
      }
      // Cumulative inputTokens (350K) exceeds 200K context window, while real context occupancy is 40K (20%)
      notifyUpdate({ sessionUpdate: 'usage_update', used: 40000, size: 200000 })
      return { stopReason: 'end_turn', usage: { inputTokens: 350000, outputTokens: 5000, totalTokens: 355000 } }
    },
  })
  const dataDir = join(rootDir, 'data')
  const workspaceDir = join(rootDir, 'ws')
  let engine = null
  const forwarder = createRuntimeEventForwarder(() => engine)
  const runtime = createSessionRuntime({
    dataDir,
    adapters: new Map([['hermes', harness.adapter]]),
    defaultAgent: 'hermes',
    emitPluginEvent: (type, data) => forwarder.emit(type, data),
    log: quiet,
  })
  engine = createCoreEngine({
    dataDir,
    workspaceDir,
    runtime,
    adapters: new Map([['hermes', harness.adapter]]),
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => { if (type === 'core.context.threshold.warn') warnEvents.push(payload) },
    startupRecovery: false,
    drainOnStartup: false,
    log: quiet,
  })
  const idle = () => runtime.listSessions().every(s => !s.is_running)
  try {
    const topic = engine.db.createTopic({ title: 'Context Independence' })
    const sess = runtime.createSession({ title: 'Ctx Session', agent: 'hermes', cwd: rootDir })
    engine.db.updateTopic(topic.id, { sessionId: sess.id })

    const r1 = await runtime.run(sess.id, 't1', { wait: true })
    const r2 = await runtime.run(sess.id, 't2', { wait: true })
    const r3 = await runtime.run(sess.id, 't3', { wait: true })
    await forwarder.drain({ isIdle: idle })
    assert.deepEqual(forwarder.failures, [])

    assert.equal(r1.usage?.usageAccounting, USAGE_ACCOUNTING.contextOnly)
    assert.equal(r1.usage?.inputTokens, null)
    assert.equal(r2.usage?.usageAccounting, USAGE_ACCOUNTING.delta)
    assert.equal(r2.usage?.inputTokens, 180000, 'fresh zero baseline from session/new survives Turn 1 null usage')
    assert.equal(r3.usage?.inputTokens, 170000)
    assert.equal(r3.usage?.outputTokens, 3000)

    // Context usage stays at 40K/200K (20%), NEVER polluted by 350K cumulative inputTokens, NO false warning
    assert.equal(warnEvents.length, 0)
    const t = engine.db.getTopic(topic.id)
    assert.equal(t?.modelState?.contextUsed, 40000)
    assert.equal(t?.modelState?.contextWindow, 200000)
    assert.equal(engine.db.summarizeUsage().inputTokens, 350000)
    assert.equal(engine.db.listUsageRecords({ limit: 10 }).length, 2, 'context-only Turn 1 writes no token row')
  } finally {
    await forwarder.drain({ isIdle: idle }).catch(() => {})
    engine.dispose()
    runtime.close()
    await harness.adapter.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('#134 orchestrator defense-in-depth reconciles raw un-reconciled cumulative events and deduplicates out-of-order replays', async () => {
  const rootDir = makeTempRoot('ic-k134-orch-raw-')
  const engine = createCoreEngine({
    dataDir: join(rootDir, 'data'),
    workspaceDir: join(rootDir, 'ws'),
    startupRecovery: false,
    drainOnStartup: false,
    log: quiet,
  })
  try {
    // 1. Raw cumulative without baseline → marked unknown, not billed, seeds baseline at (2000, 300)
    await engine.handleRuntimeEvent({
      type: PLUGIN_EVENTS.usage,
      data: {
        session_id: 'raw-s1',
        run_id: 'raw-r1',
        usage: { inputTokens: 2000, outputTokens: 300, usageScope: 'session_cumulative', usageCycleId: 'raw-c1' },
      },
    })
    assert.equal(engine.db.listUsageRecords({ limit: 10 }).length, 0)

    // 2. Next raw cumulative on same cycle → billed delta (400, 60)
    await engine.handleRuntimeEvent({
      type: PLUGIN_EVENTS.usage,
      data: {
        session_id: 'raw-s1',
        run_id: 'raw-r2',
        usage: { inputTokens: 2400, outputTokens: 360, usageScope: 'session_cumulative', usageCycleId: 'raw-c1' },
      },
    })
    assert.equal(engine.db.listUsageRecords({ limit: 10 }).length, 1)
    assert.equal(engine.db.summarizeUsage().inputTokens, 400)
    assert.equal(engine.db.summarizeUsage().outputTokens, 60)

    // 3. Out-of-order replay of raw-r2 with sessionOpened='new' must NOT duplicate or corrupt baseline
    await engine.handleRuntimeEvent({
      type: PLUGIN_EVENTS.usage,
      data: {
        session_id: 'raw-s1',
        run_id: 'raw-r2',
        usage: { inputTokens: 2400, outputTokens: 360, usageScope: 'session_cumulative', usageCycleId: 'raw-c1', sessionOpened: 'new' },
      },
    })
    // 4. Turn 3 still diffs cleanly from (2400, 360) → delta (100, 20)
    await engine.handleRuntimeEvent({
      type: PLUGIN_EVENTS.usage,
      data: {
        session_id: 'raw-s1',
        run_id: 'raw-r3',
        usage: { inputTokens: 2500, outputTokens: 380, usageScope: 'session_cumulative', usageCycleId: 'raw-c1' },
      },
    })
    assert.equal(engine.db.listUsageRecords({ limit: 10 }).length, 2)
    assert.equal(engine.db.summarizeUsage().inputTokens, 500)
    assert.equal(engine.db.summarizeUsage().outputTokens, 80)
  } finally {
    engine.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})
