// @tier integration @area topics
// Opt-in kernel-side automatic compaction of a Chief topic (createCoreEngine({ autoCompact: true }); main.mjs sets it
// from INFINITE_CODE_AUTO_COMPACT=1). With it on: a settled Chief turn at >= contextWarnPercent compacts in the
// background; below the threshold, compaction=false, no session, a non-empty queue or a busy topic never compact; one
// attempt per session per cooldown window whatever the outcome; a failing compaction never escapes as an unhandled
// rejection and never locks the topic; messages that arrive mid-compaction (automatic or manual) are queued and
// delivered right after it. With it off (the default) nothing compacts automatically and messages are handled as before.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { showsTopicErrorMark } from '../frontend/src/lib/topic-locator.js'
import { collectCompletionEvents } from '../frontend/src/lib/notifications.js'
import { waitUntil } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const COOLDOWN = 10 * 60 * 1000

function manifest(id, { engine = 'hermes', compaction = true, protocol = 'acp', compactMs = 300000 } = {}) {
  return {
    id,
    name: id,
    version: '0.0.0',
    _meta: { 'infinite-code': { engine, protocol, capabilities: { compaction }, timeouts: { compactMs } } },
  }
}

function fakeAdapter(compactImpl) {
  const listeners = new Set()
  const calls = []
  return {
    calls,
    listeners,
    impl: compactImpl,
    emit(ev) { for (const fn of listeners) fn(ev) },
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async compact(sessionId, opts) {
      calls.push({ sessionId, opts })
      return this.impl(sessionId, opts, this)
    },
  }
}

function fakeRuntime() {
  let seq = 0
  const sessions = new Map()
  const runs = []
  const stopPending = new Set()
  return {
    sessions,
    runs,
    stopPending,
    createSession({ title, agent, cwd, modelConfig, role }) {
      const id = `sess-${++seq}`
      const s = { id, title, agent, cwd, role, modelConfig, is_running: false, activeRunId: '', messages: [] }
      sessions.set(id, s)
      return s
    },
    getSession(id) { return sessions.get(id) || null },
    hasLiveSession(id) { return sessions.has(id) },
    setSessionModelConfig(id, cfg) { const s = sessions.get(id); if (s) s.modelConfig = cfg },
    isRunning(id) { return Boolean(sessions.get(id)?.is_running) },
    pendingCancellation(id) { return stopPending.has(String(id)) ? { sessionId: String(id) } : null },
    run(id, prompt) {
      const s = sessions.get(id)
      const run_id = `run-${++seq}`
      if (s) { s.is_running = true; s.activeRunId = run_id; s.messages.push({ role: 'user', content: prompt }) }
      runs.push({ sessionId: id, runId: run_id, prompt })
      return { run_id }
    },
    async stop(id) { const s = sessions.get(id); if (s) { s.is_running = false; s.activeRunId = '' } return { ok: true } },
    messages(id) { const list = sessions.get(id)?.messages || []; return { messages: list, total: list.length } },
    remove(id) { sessions.delete(id) },
  }
}

function setup({ adapter, manifestOpts = {}, engineOpts = { autoCompact: true }, onEvent = null, log = quiet } = {}) {
  const root = makeTempRoot('ic-auto-compact-')
  const registryItems = {}
  const rt = fakeRuntime()
  const events = []
  let now = 1_700_000_000_000
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime: rt,
    adapters: new Map(adapter ? [[manifestOpts.engine || 'hermes', adapter]] : []),
    registry: { get: id => registryItems[id] || null, list: () => Object.values(registryItems) },
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => {
      events.push({ type, payload })
      if (onEvent) onEvent(type, payload, h)
    },
    log,
    clock: () => now,
    startupRecovery: false,
    drainOnStartup: false,
    ...engineOpts,
  })
  const topic = engine.db.createTopic({ title: 'auto compaction' })
  const harness = engine.db.getAgent(topic.chiefAgentId)?.harness || 'hermes-acp'
  registryItems[harness] = manifest(harness, manifestOpts)
  const h = {
    engine,
    rt,
    events,
    topic,
    advance(ms) { now += ms },
    now() { return now },
    auto(type) { return events.filter(e => e.type === `core.topic.auto_compact.${type}`) },
    autoEvents() { return events.filter(e => e.type.startsWith('core.topic.auto_compact')) },
    send(content) { return engine.dispatchRpc('send-topic-message', { topicId: topic.id, content }) },
    // Finish the latest run with the given context reading (what usage_update left on the topic during the turn).
    async complete({ used, window = 200000, engineStillRunning = false } = {}) {
      const run = rt.runs.at(-1)
      const t = engine.db.getTopic(topic.id)
      if (used !== undefined) {
        engine.db.updateTopic(topic.id, { modelState: { ...(t.modelState || {}), contextWindow: window, contextUsed: used } })
      }
      const s = rt.sessions.get(run.sessionId)
      s.is_running = engineStillRunning
      if (!engineStillRunning) s.activeRunId = ''
      s.messages.push({ role: 'assistant', content: `reply to ${run.runId}` })
      await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: run.sessionId, run_id: run.runId } })
    },
    async turn(content, reading) { await h.send(content); await h.complete(reading) },
    close() { engine.dispose(); removeTempRoot(root) },
  }
  return h
}

async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r))
}

function okCompaction(afterUsed = 20000) {
  return async (sid, _opts, self) => {
    if (afterUsed !== null) self.emit({ sessionId: sid, type: 'usage', usage: { contextUsed: afterUsed, contextSize: 200000 } })
    return { command: '/compress', stopReason: 'end_turn' }
  }
}

function gatedCompaction() {
  let release
  const gate = new Promise(r => { release = r })
  const impl = async (sid, _opts, self) => {
    await gate
    self.emit({ sessionId: sid, type: 'usage', usage: { contextUsed: 20000, contextSize: 200000 } })
    return { command: '/compress', stopReason: 'end_turn' }
  }
  return { impl, release: () => release() }
}

test('auto-compact default off: 95% after a turn compacts nothing and emits nothing (upstream behaviour)', async () => {
  for (const engineOpts of [{}, { autoCompact: false }]) {
    const adapter = fakeAdapter(okCompaction(20000))
    const h = setup({ adapter, engineOpts })
    try {
      await h.turn('a', { used: 190000 })
      await settle()
      await h.turn('b', { used: 195000 })
      await settle()
      assert.equal(adapter.calls.length, 0)
      assert.deepEqual(h.autoEvents(), [])
      assert.equal(h.engine.db.getTopic(h.topic.id).modelState.contextUsed, 195000)
    } finally { h.close() }
  }
})

test('auto-compact default off: a message sent during a manual compaction is launched as before (no new queueing)', async () => {
  const gated = gatedCompaction()
  const adapter = fakeAdapter(gated.impl)
  const h = setup({ adapter, engineOpts: {} })
  try {
    await h.turn('A', { used: 60000 })
    const manual = h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id })
    await settle(3)
    const runsBefore = h.rt.runs.length
    assert.equal((await h.send('during manual')).queued, false, 'unchanged: not queued behind the compaction')
    assert.equal(h.rt.runs.length, runsBefore + 1)
    gated.release()
    assert.equal((await manual).ok, true)
    const note = h.engine.db.listTopicMessages(h.topic.id, { limit: 20 }).messages.find(m => m.meta?.kind === 'context.compacted')
    assert.match(note.content, /^上下文已手动压缩/)
    assert.equal(note.meta.auto, undefined)
  } finally { h.close() }
})

test('auto-compact on: a Chief turn ending at 85% (>= 80%) with an empty queue compacts once in the background', async () => {
  const adapter = fakeAdapter(okCompaction(20000))
  const warnings = []
  const h = setup({ adapter, log: { ...quiet, warn: msg => warnings.push(msg) } })
  try {
    await h.turn('first', { used: 170000 })
    await waitUntil(() => h.auto('completed').length, 'auto-compaction completed')
    assert.equal(adapter.calls.length, 1)
    assert.equal(adapter.calls[0].sessionId, h.engine.db.getTopic(h.topic.id).sessionId)
    const [triggered] = h.auto('triggered')
    assert.equal(h.auto('triggered').length, 1)
    assert.equal(triggered.payload.percent, 85)
    assert.equal(triggered.payload.thresholdPercent, 80)
    assert.equal(triggered.payload.cooldownMs, COOLDOWN, 'default cooldown is 10 minutes')
    assert.equal(h.auto('completed').length, 1)
    assert.equal(h.auto('failed').length, 0)
    assert.equal(h.autoEvents().some(e => 'topicCode' in e.payload || 'topicNumber' in e.payload), false)
    assert.equal(warnings.includes('[core] topic.auto_compact.failed'), false)
    const note = h.engine.db.listTopicMessages(h.topic.id, { limit: 20 }).messages.find(m => m.meta?.kind === 'context.compacted')
    assert.ok(note, 'a system note records the automatic compaction')
    assert.match(note.content, /^上下文已自动压缩/)
    assert.match(note.content, /85% → 10%/)
    assert.equal(note.meta.auto, true)
    assert.equal(h.engine.db.getTopic(h.topic.id).modelState.contextUsed, 20000)
    assert.equal(adapter.listeners.size, 0)
  } finally { h.close() }
})

test('auto-compact on: exactly 80% triggers; 79.995%, 0 and unreported usage do not and emit nothing; contextWarnPercent is honoured', async () => {
  const adapter = fakeAdapter(okCompaction(20000))
  const below = setup({ adapter })
  try {
    await below.turn('a', { used: 159990 })
    await settle()
    await below.turn('b', { used: 0 })
    await settle()
    const t = below.engine.db.getTopic(below.topic.id)
    below.engine.db.updateTopic(below.topic.id, { modelState: { ...t.modelState, contextUsed: undefined } })
    await below.turn('c', {})
    await settle()
    assert.equal(adapter.calls.length, 0)
    assert.deepEqual(below.autoEvents(), [])
  } finally { below.close() }

  const exact = fakeAdapter(okCompaction(20000))
  const at = setup({ adapter: exact })
  try {
    await at.turn('a', { used: 160000 })
    await settle()
    assert.equal(exact.calls.length, 1, 'the exact boundary counts as reached')
  } finally { at.close() }

  const raised = fakeAdapter(okCompaction(20000))
  const r = setup({ adapter: raised })
  try {
    await r.engine.dispatchRpc('save-settings', { contextWarnPercent: 90 })
    await r.turn('a', { used: 170000 })
    await settle()
    assert.equal(raised.calls.length, 0, '85% < contextWarnPercent=90 → no compaction')
  } finally { r.close() }
})

test('auto-compact on: compaction=false / stream-json engines never compact; one skipped(unsupported), then cooldown', async () => {
  for (const manifestOpts of [{ compaction: false }, { protocol: 'stream-json' }]) {
    const adapter = fakeAdapter(async () => { throw new Error('must not be called') })
    const h = setup({ adapter, manifestOpts })
    try {
      await h.turn('a', { used: 190000 })
      await settle()
      await h.turn('b', { used: 190000 })
      await settle()
      assert.equal(adapter.calls.length, 0)
      assert.equal(h.auto('triggered').length, 0)
      assert.deepEqual(h.auto('skipped').map(e => e.payload.reason), ['unsupported', 'cooldown'])
    } finally { h.close() }
  }
})

test('auto-compact on: no loop inside the cooldown when a successful compaction stays above the threshold', async () => {
  const adapter = fakeAdapter(okCompaction(180000)) // "succeeds" but stays at 90%
  const h = setup({ adapter })
  try {
    await h.turn('a', { used: 170000 })
    await settle()
    assert.equal(adapter.calls.length, 1)
    await h.turn('b', { used: 180000 })
    await settle()
    await h.turn('c', { used: 185000 })
    await settle()
    assert.equal(adapter.calls.length, 1, 'no second attempt inside the cooldown window')
    const cd = h.auto('skipped').filter(e => e.payload.reason === 'cooldown')
    assert.equal(cd.length, 2)
    assert.ok(cd[0].payload.retryInMs > 0 && cd[0].payload.retryInMs <= COOLDOWN)
    h.advance(COOLDOWN - 1)
    await h.turn('d', { used: 185000 })
    await settle()
    assert.equal(adapter.calls.length, 1, 'still cooling at cooldown - 1 ms')
    h.advance(1)
    await h.turn('e', { used: 185000 })
    await settle()
    assert.equal(adapter.calls.length, 2, 'one more attempt once the window has passed')
  } finally { h.close() }
})

test('auto-compact on: autoCompactCooldownMs is configurable', async () => {
  const adapter = fakeAdapter(okCompaction(180000))
  const h = setup({ adapter, engineOpts: { autoCompact: true, autoCompactCooldownMs: 1000 } })
  try {
    await h.turn('a', { used: 170000 })
    await settle()
    h.advance(999)
    await h.turn('b', { used: 170000 })
    await settle()
    assert.equal(adapter.calls.length, 1)
    assert.equal(h.auto('triggered')[0].payload.cooldownMs, 1000)
    h.advance(1)
    await h.turn('c', { used: 170000 })
    await settle()
    assert.equal(adapter.calls.length, 2)
  } finally { h.close() }
})

test('auto-compact on: a throw / timeout / non end_turn compaction emits failed, no unhandled rejection, topic stays usable, no retry inside the cooldown', async () => {
  const unhandled = []
  const onUnhandled = err => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  try {
    const failures = [
      ['COMPACT_FAILED', async () => { throw new Error('upstream 500: model overloaded') }],
      ['COMPACT_TIMEOUT', async () => { throw Object.assign(new Error('ACP request session/prompt timed out after 300000ms'), { code: 'ACP_TIMEOUT' }) }],
      ['COMPACT_FAILED', async () => ({ command: '/compress', stopReason: 'cancelled' })],
    ]
    for (const [code, impl] of failures) {
      const adapter = fakeAdapter(impl)
      const warnings = []
      const h = setup({ adapter, log: { ...quiet, warn: (msg, meta) => warnings.push({ msg, meta }) } })
      try {
        await h.turn('a', { used: 170000 })
        await waitUntil(() => h.auto('failed').length, 'auto-compaction failed')
        assert.equal(adapter.calls.length, 1)
        const failed = h.auto('failed')
        assert.equal(failed.length, 1)
        const { payload } = failed[0]
        const run = h.rt.runs[0]
        const locator = { topicId: h.topic.id, topicNumber: 1, topicCode: 'T-01', sessionId: run.sessionId, runId: run.runId }
        assert.ok(run.prompt.includes(`## 当前话题: T-01 auto compaction (${h.topic.id})`))
        for (const [field, value] of Object.entries(locator)) assert.equal(payload[field], value, field)
        assert.equal(payload.code, code)
        assert.ok(payload.error)
        assert.equal(payload.retryInMs, COOLDOWN)
        assert.equal(h.auto('triggered')[0].payload.topicCode, undefined)
        const logs = warnings.filter(w => w.msg === '[core] topic.auto_compact.failed')
        assert.deepEqual(logs.map(w => w.meta), [{ ...locator, errorCode: payload.code }])
        assert.ok(warnings.some(w => w.msg === '[core] topic auto-compact failed' && w.meta.code === payload.code))
        // Background maintenance must not turn a completed reply into a failed turn or an error notification.
        const topic = h.engine.db.getTopic(h.topic.id)
        topic.messages = h.engine.db.listTopicMessages(topic.id, { limit: 20 }).messages
        assert.equal(topic.modelState.contextUsed, 170000, 'a failed compaction changes nothing')
        assert.equal(topic.lastError, null)
        assert.deepEqual(h.events.filter(e => e.type === 'core.topic.run.completed').map(e => e.payload.runId), [run.runId])
        assert.equal(h.events.some(e => e.type === 'core.topic.run.failed'), false)
        assert.equal(showsTopicErrorMark(topic), false)
        assert.equal(collectCompletionEvents({ topics: [h.topic] }, { topics: [topic] }).some(e => e.kind === 'topic-error'), false)
        assert.equal(adapter.listeners.size, 0)
        // Not locked: the next message launches a turn right away, and no retry storm follows.
        const runsBefore = h.rt.runs.length
        assert.equal((await h.send('b')).queued, false)
        assert.equal(h.rt.runs.length, runsBefore + 1)
        await h.complete({ used: 175000 })
        await settle()
        assert.equal(adapter.calls.length, 1, 'a failure is also covered by the cooldown')
        // Manual compaction stays available after an automatic failure.
        adapter.impl = okCompaction(20000)
        assert.equal((await h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id })).ok, true)
      } finally { h.close() }
    }
    await settle()
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('auto-compact on: a queued next message runs first; compaction only after the last turn; busy engine and paused queue skip', async () => {
  const adapter = fakeAdapter(okCompaction(20000))
  const h = setup({ adapter })
  try {
    await h.send('A')
    assert.equal((await h.send('B')).queued, true)
    await h.complete({ used: 170000 })
    await settle()
    assert.equal(h.rt.runs.length, 2, 'the queued message was launched by the drain')
    assert.match(h.rt.runs[1].prompt, /B/)
    assert.equal(adapter.calls.length, 0, 'no compaction while the next turn runs')
    assert.deepEqual(h.autoEvents(), [])
    await h.complete({ used: 175000 })
    await settle()
    assert.equal(adapter.calls.length, 1, 'compacted once the queue is empty')
  } finally { h.close() }

  // The engine still reports the session as running (a turn the adapter has not settled yet) → skipped(busy).
  const a1 = fakeAdapter(okCompaction(20000))
  const b = setup({ adapter: a1 })
  try {
    await b.send('A')
    await b.complete({ used: 170000, engineStillRunning: true })
    await settle()
    assert.equal(a1.calls.length, 0)
    assert.deepEqual(b.auto('skipped').map(e => e.payload.reason), ['busy'])
  } finally { b.close() }

  // A paused queue that still holds a message is not empty: never compact over it.
  const a2 = fakeAdapter(okCompaction(20000))
  const p = setup({ adapter: a2 })
  try {
    await p.send('A')
    await p.send('B')
    p.engine.db.updateTopic(p.topic.id, { queuePaused: true })
    await p.complete({ used: 170000 })
    await settle()
    assert.equal(a2.calls.length, 0)
    assert.equal(p.auto('skipped')[0].payload.reason, 'queued')
    assert.equal(p.engine.db.listTopicQueue(p.topic.id).length, 1, 'the queued message is untouched')
  } finally { p.close() }
})

test('auto-compact on: messages and wakes arriving mid-compaction queue, never reach the compacting session, and are delivered after it; a concurrent manual compaction is COMPACT_IN_PROGRESS', async () => {
  const gated = gatedCompaction()
  const adapter = fakeAdapter(gated.impl)
  const h = setup({ adapter })
  try {
    await h.turn('A', { used: 170000 })
    await settle()
    assert.equal(adapter.calls.length, 1)
    const dry = await h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id, dryRun: true })
    assert.equal(dry.compacting, true)
    const runsBefore = h.rt.runs.length
    assert.equal((await h.send('sent while compacting')).queued, true, 'queued instead of prompting the compacting session')
    const wake = await h.engine.dispatchRpc('send-topic-message', { topicId: h.topic.id, content: 'automatic wake', meta: { automatedWake: true, trigger: 'test' } })
    assert.equal(wake.queued, true)
    assert.equal(h.rt.runs.length, runsBefore, 'nothing was sent to the engine mid-compaction')
    await assert.rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id }), err => err.code === 'COMPACT_IN_PROGRESS')
    gated.release()
    await settle()
    assert.equal(h.auto('completed').length, 1)
    assert.equal(h.rt.runs.length, runsBefore + 1, 'the queued message is delivered right after the compaction')
    assert.match(h.rt.runs.at(-1).prompt, /sent while compacting/)
    const userMsgs = h.engine.db.listTopicMessages(h.topic.id, { limit: 50 }).messages.filter(m => m.role === 'user')
    assert.ok(userMsgs.some(m => m.content === 'sent while compacting'), 'the user message is in the topic log, not lost')
    assert.equal(adapter.calls.length, 1)
  } finally { h.close() }
})

test('auto-compact on: a message sent during a manual compaction is queued and delivered after it as well', async () => {
  const gated = gatedCompaction()
  const adapter = fakeAdapter(gated.impl)
  const h = setup({ adapter })
  try {
    await h.turn('A', { used: 60000 })
    await settle()
    assert.equal(adapter.calls.length, 0, '30% → no automatic compaction')
    const manual = h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id })
    await settle(3)
    const runsBefore = h.rt.runs.length
    assert.equal((await h.send('during manual')).queued, true)
    assert.equal(h.rt.runs.length, runsBefore)
    gated.release()
    assert.equal((await manual).ok, true)
    await settle()
    assert.equal(h.rt.runs.length, runsBefore + 1)
    const note = h.engine.db.listTopicMessages(h.topic.id, { limit: 20 }).messages.find(m => m.meta?.kind === 'context.compacted')
    assert.match(note.content, /^上下文已手动压缩/)
  } finally { h.close() }
})

test('auto-compact on: stop-pending skips with reason stop-pending (no cooldown burned) and logs info; executor turn never triggers auto-compact', async () => {
  const infoLogs = []
  const log = {
    info(msg, meta) { infoLogs.push({ msg, meta }) },
    warn() {},
    error() {},
    debug() {},
  }
  const adapter = fakeAdapter(okCompaction(20000))
  const h = setup({ adapter, log })
  try {
    await h.send('first')
    const sid = h.engine.db.getTopic(h.topic.id).sessionId
    h.rt.stopPending.add(sid)
    await h.complete({ used: 170000 })
    await settle()
    assert.equal(adapter.calls.length, 0)
    assert.deepEqual(h.auto('skipped').map(e => e.payload.reason), ['stop-pending'])
    assert.ok(infoLogs.some(l => l.msg.includes('topic auto-compact skipped (stop-pending)')), 'skipped logs info')

    // Clearing stop-pending allows the next settled turn to trigger immediately (cooldown was not consumed).
    h.rt.stopPending.delete(sid)
    await h.turn('second', { used: 170000 })
    await settle()
    assert.equal(adapter.calls.length, 1)
    assert.ok(infoLogs.some(l => l.msg.includes('topic auto-compact triggered')), 'triggered logs info')
  } finally { h.close() }

  // Executor turn on a topic with high Chief context occupancy must not trigger Chief auto-compact.
  const execAdapter = fakeAdapter(okCompaction(20000))
  const e = setup({ adapter: execAdapter })
  try {
    await e.turn('chief seed', { used: 60000 })
    const worker = e.engine.db.saveAgent({ name: 'Worker', role: 'worker', harness: 'hermes-acp' })
    await e.engine.dispatchRpc('set-topic-executor', { topicId: e.topic.id, agentId: worker.id })
    await e.send('executor task')
    assert.notEqual(e.rt.runs.at(-1).sessionId, e.engine.db.getTopic(e.topic.id).sessionId, 'executor turn ran on its own session')
    await e.complete({ used: 180000 })
    await settle()
    assert.equal(execAdapter.calls.length, 0, 'executor turn must not trigger Chief auto-compact')
    assert.deepEqual(e.autoEvents(), [])
  } finally { e.close() }
})

test('auto-compact on: messages queued during a failing compaction still drain after failure, unless failure leaves stop-pending', async () => {
  let rejectCompact
  const gate = new Promise((_r, rej) => { rejectCompact = rej })
  const adapter = fakeAdapter(async () => { await gate })
  const h = setup({ adapter })
  try {
    await h.turn('A', { used: 170000 })
    await settle()
    assert.equal(adapter.calls.length, 1)
    const runsBefore = h.rt.runs.length
    assert.equal((await h.send('queued during failing compact')).queued, true)
    assert.equal(h.rt.runs.length, runsBefore)
    rejectCompact(new Error('upstream 502'))
    await settle()
    assert.equal(h.auto('failed').length, 1)
    assert.equal(h.rt.runs.length, runsBefore + 1, 'queued message drains even when compaction fails')
    assert.match(h.rt.runs.at(-1).prompt, /queued during failing compact/)
  } finally { h.close() }

  // Timeout that leaves stop-pending must keep the queued message held until user confirms stop.
  let rejectTimeout
  const gate2 = new Promise((_r, rej) => { rejectTimeout = rej })
  const adapter2 = fakeAdapter(async sid => {
    try { await gate2 } finally { h2.rt.stopPending.add(String(sid)) }
  })
  const h2 = setup({ adapter: adapter2 })
  try {
    await h2.turn('A', { used: 170000 })
    await settle()
    const runsBefore = h2.rt.runs.length
    assert.equal((await h2.send('held by stop-pending')).queued, true)
    rejectTimeout(Object.assign(new Error('ACP request session/prompt timed out after 300000ms'), { code: 'ACP_TIMEOUT' }))
    await settle()
    assert.equal(h2.auto('failed').length, 1)
    assert.equal(h2.auto('failed')[0].payload.code, 'COMPACT_TIMEOUT')
    assert.equal(h2.rt.runs.length, runsBefore, 'queued message stays held while stop is unconfirmed')
    assert.equal(h2.engine.db.listTopicQueue(h2.topic.id).length, 1)
  } finally { h2.close() }
})

test('auto-compact on: already-compacting session skips with reason compacting', async () => {
  const gated = gatedCompaction()
  const adapter = fakeAdapter(gated.impl)
  let manualPromise = null
  const h = setup({
    adapter,
    onEvent(type, payload, harness) {
      if (type === 'core.topic.run.completed' && !manualPromise) {
        // Start a manual compaction right as the turn settles (before drainTopicQueue yields back to autoCompactTopic).
        manualPromise = harness.engine.dispatchRpc('compact-topic-session', { topicId: payload.topicId })
      }
    },
  })
  try {
    await h.turn('A', { used: 170000 })
    await settle()
    assert.equal(adapter.calls.length, 1, 'only the manual compaction ran')
    assert.deepEqual(h.auto('skipped').map(e => e.payload.reason), ['compacting'])
    gated.release()
    assert.equal((await manualPromise).ok, true)
  } finally {
    gated.release()
    if (manualPromise) await manualPromise.catch(() => {})
    h.close()
  }
})

test('auto-compact on: chiefIdle is false while compacting (wake ledger waits instead of resending mid-compaction)', async () => {
  const gated = gatedCompaction()
  const adapter = fakeAdapter(gated.impl)
  const h = setup({ adapter, engineOpts: { autoCompact: true, drainOnStartup: true } })
  try {
    h.engine.db.updateTopic(h.topic.id, { autopilot: true })
    await h.turn('A', { used: 170000 })
    await settle()
    assert.equal(adapter.calls.length, 1, 'auto-compaction is in flight')

    // Insert a pending wake old enough for resend (> wakeResendMs default 3 min).
    const wake = h.engine.db.appendWakeLog({
      topicId: h.topic.id,
      todoId: '',
      trigger: 'schedule',
      summary: 'pending wake during compaction',
      wakeKey: 'wake-during-compact',
      status: 'pending',
      at: h.now() - 10 * 60 * 1000,
    })
    h.engine.db.updateWakeLog(wake.id, { attempts: 1, attemptedAt: h.now() - 10 * 60 * 1000 })
    const runsBefore = h.rt.runs.length
    const mid = await h.engine.orchestrator.tickAutonomy()
    assert.equal(mid.ran, true)
    assert.equal(mid.wakeLedger.resent, 0, 'wake ledger skipped resend while compacting')
    const rowMid = h.engine.db.listWakeLog(10, { status: ['pending', 'delivered'] }).find(w => w.id === wake.id)
    assert.equal(rowMid.attempts, 1, 'wake ledger did not spend an attempt while compacting')
    assert.equal(h.rt.runs.length, runsBefore, 'nothing sent to compacting session')

    // Once compaction finishes, chiefIdle becomes true and wake ledger delivers it.
    gated.release()
    await settle()
    const after = await h.engine.orchestrator.tickAutonomy()
    assert.equal(after.ran, true)
    assert.equal(after.wakeLedger.resent, 1, 'wake ledger resent once compaction finished')
    const rowAfter = h.engine.db.listWakeLog(10, { status: ['pending', 'delivered'] }).find(w => w.id === wake.id)
    assert.equal(rowAfter.attempts, 2, 'wake ledger delivered once compaction finished')
    assert.equal(h.rt.runs.length, runsBefore + 1)
  } finally {
    gated.release()
    await settle(3)
    h.close()
  }
})

test('main.mjs wires autoCompact strictly from INFINITE_CODE_AUTO_COMPACT === "1" (opt-in)', () => {
  const mainSrc = readFileSync(new URL('../main.mjs', import.meta.url), 'utf8')
  assert.match(mainSrc, /autoCompact:\s*process\.env\.INFINITE_CODE_AUTO_COMPACT\s*===\s*'1'/)
})
