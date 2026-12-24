// @tier integration @area engine topics
// #362: the context popup of a topic switched from dsh to Kimi named dsh-acp as the engine, refused compaction with
// dsh's reason, and showed neither window nor used tokens. Pinned here, through public entry points only:
//   1. the pre-check (compact-topic-session dryRun) takes harness, engine, capability and reason from one manifest: that
//      of the session /compact would go to, or, without such a session, of the config the next turn starts with;
//   2. a model picked mid-run (`pendingSelection`) does not change the answer before that run ends; one picked while the
//      topic is idle changes it at once when it leaves the session behind;
//   3. Kimi's `usage_update` reaches the topic (used tokens, window, learned model window) and books no billing tokens;
//   4. Kimi's /compact is over when Kimi says how it ended, not when it answers the command.
// The manifests are the shipped ones, so a changed capability in harnesses/ is seen here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const HARNESSES = fileURLToPath(new URL('../harnesses/', import.meta.url))
const shipped = id => JSON.parse(readFileSync(join(HARNESSES, id, 'harness.json'), 'utf8'))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const KIMI_MODEL = 'kimi-code/k3.2-flash'
const KIMI_PICK = { source: 'catalog', harness: 'kimi-acp', model: KIMI_MODEL, effort: 'high' }
const KIMI_CONFIG = `catalog:kimi-acp:${KIMI_MODEL}:high`

function registryOf(...ids) {
  const items = new Map(ids.map(id => [id, shipped(id)]))
  return {
    get: id => items.get(id) || null,
    byEngine: engine => [...items.values()].find(m => m._meta['infinite-code'].engine === engine) || null,
    list: () => [...items.values()],
  }
}

// ── 1 and 2. Which engine the pre-check is about ─────────────────────────────────────────────────────────────────

function fakeRuntime() {
  const sessions = new Map()
  let seq = 0
  return {
    sessions,
    createSession({ agent, cwd, modelConfig = null, role }) {
      const s = { id: `sess-k362-${++seq}`, agent, cwd, modelConfig, role, running: false, runId: '' }
      sessions.set(s.id, s)
      return s
    },
    getSession: id => sessions.get(id) || null,
    getSessionModelConfig: id => sessions.get(id)?.modelConfig || null,
    setSessionModelConfig(id, cfg) { const s = sessions.get(id); if (s) s.modelConfig = cfg },
    hasLiveSession: id => sessions.has(id),
    isRunning: id => Boolean(sessions.get(id)?.running),
    pendingCancellation: () => null,
    run(id) {
      const s = sessions.get(id)
      s.running = true
      s.runId = `run-k362-${++seq}`
      return { run_id: s.runId }
    },
    async stop() { return { ok: true } },
    messages: () => ({ messages: [], total: 0 }),
    listSessions: () => [...sessions.values()],
  }
}

function fakeAdapter() {
  const calls = []
  return { calls, onUpdate: () => () => {}, async compact(sessionId) { calls.push(sessionId); return { command: '/compact', stopReason: 'end_turn' } } }
}

/** A topic whose Chief agent is configured for dsh, as in the report. */
function setup(t, { engines = ['dsh', 'kimi'] } = {}) {
  const { root, defer } = tempDir(t, 'ic-k362-')
  const runtime = fakeRuntime()
  const adapters = new Map(engines.map(e => [e, fakeAdapter()]))
  const engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters,
    registry: registryOf('dsh-acp', 'kimi-acp'), defaultHarness: 'dsh-acp', log: quiet,
    startupRecovery: false, drainOnStartup: false,
  })
  defer(() => engine.dispose())
  const { id: topicId, chiefAgentId } = engine.db.createTopic({ title: 'k362' })
  engine.db.saveAgent({
    ...engine.db.getAgent(chiefAgentId), harness: 'dsh-acp',
    modelConfigs: [
      { id: 'cfg-dsh', label: '', harness: 'dsh-acp', provider: '', model: 'deepseek-flash', effort: '' },
      { id: 'cfg-dsh-2', label: '', harness: 'dsh-acp', provider: '', model: 'deepseek-pro', effort: '' },
    ],
  })
  const rpc = (name, input = {}) => engine.dispatchRpc(name, { topicId, ...input })
  return {
    engine, runtime, adapters, topicId, rpc,
    topic: () => engine.db.getTopic(topicId),
    session: () => runtime.sessions.get(engine.db.getTopic(topicId).sessionId),
    async check() {
      const { basis, harness, engine: name, supported, reason, hasSession } = await rpc('compact-topic-session', { dryRun: true })
      return { basis, harness, engine: name, supported, reason, hasSession }
    },
    send: content => rpc('send-topic-message', { content }),
    async finish() {
      const s = runtime.sessions.get(engine.db.getTopic(topicId).sessionId)
      s.running = false
      await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: s.id, run_id: s.runId } })
    },
  }
}

const DSH_REASON = 'dsh-acp 的清单声明 capabilities.compaction=false（引擎不支持主动压缩）'
const onKimi = basis => ({ basis, harness: 'kimi-acp', engine: 'kimi', supported: true, reason: '', hasSession: basis === 'session' })
const onDsh = basis => ({ basis, harness: 'dsh-acp', engine: 'dsh', supported: false, reason: DSH_REASON, hasSession: basis === 'session' })

test('the reported case: Chief agent on dsh-acp, topic and session on Kimi → the pre-check and /compact are about Kimi', async t => {
  const h = setup(t)
  const session = h.runtime.createSession({ agent: 'kimi', modelConfig: { id: KIMI_CONFIG, harness: 'kimi-acp', model: KIMI_MODEL, effort: 'high' } })
  h.engine.db.updateTopic(h.topicId, {
    sessionId: session.id, activeConfigId: KIMI_CONFIG,
    modelState: { configId: KIMI_CONFIG, harness: 'kimi-acp', requestedModel: KIMI_MODEL, actualModelId: KIMI_MODEL, contextWindow: null },
  })
  assert.equal(h.engine.db.getAgent(h.topic().chiefAgentId).harness, 'dsh-acp')
  assert.deepEqual(await h.check(), onKimi('session'))
  assert.equal((await h.rpc('compact-topic-session', { dryRun: true })).compactMs, shipped('kimi-acp')._meta['infinite-code'].timeouts.compactMs)

  assert.equal((await h.rpc('compact-topic-session')).harness, 'kimi-acp')
  assert.deepEqual([h.adapters.get('kimi').calls, h.adapters.get('dsh').calls], [[session.id], []])
})

test('the engine of the session decides also when nothing recorded names its harness', async t => {
  const h = setup(t)
  const session = h.runtime.createSession({ agent: 'kimi' })
  h.engine.db.updateTopic(h.topicId, { sessionId: session.id })
  assert.deepEqual(await h.check(), onKimi('session'))
  // Records of another engine are not mixed in either.
  session.modelConfig = { id: 'x', harness: 'dsh-acp', model: 'deepseek-flash' }
  h.engine.db.updateTopic(h.topicId, { modelState: { harness: 'dsh-acp' } })
  assert.deepEqual(await h.check(), onKimi('session'))
})

test('when Kimi really is unavailable the reason names Kimi', async t => {
  const h = setup(t, { engines: ['dsh'] })
  await h.rpc('set-topic-model', KIMI_PICK)
  const res = await h.check()
  assert.deepEqual([res.harness, res.engine, res.supported], ['kimi-acp', 'kimi', false])
  assert.match(res.reason, /kimi/)
  assert.doesNotMatch(res.reason, /dsh/)
})

test('no session yet: the config of the next turn decides, before and after a pick', async t => {
  const h = setup(t)
  assert.deepEqual(await h.check(), onDsh('next-turn'))
  await h.rpc('set-topic-model', KIMI_PICK)
  assert.deepEqual(await h.check(), onKimi('next-turn'))
  await assert.rejects(h.rpc('compact-topic-session'), { code: 'COMPACT_NO_SESSION', message: /尚未和总管对话过/ })
  await h.send('hi')
  assert.equal(h.session().agent, 'kimi', 'the pre-check named the engine the turn really started on')
  assert.deepEqual(await h.check(), onKimi('session'))
})

test('picked mid-run: the running session decides until its run ends, then the pick does', async t => {
  const h = setup(t)
  await h.send('hi')
  const old = h.session()
  assert.equal(old.agent, 'dsh')
  await h.rpc('set-topic-model', KIMI_PICK)
  assert.equal(h.topic().modelState.pendingSelection.configId, KIMI_CONFIG)
  assert.deepEqual(await h.check(), onDsh('session'))
  await h.finish()
  assert.equal(h.topic().modelState.pendingSelection, undefined)
  assert.equal(h.topic().sessionId, old.id, 'the old session is still attached')
  assert.deepEqual(await h.check(), onKimi('next-turn'))
})

test('picked while idle: a session the next turn leaves behind is neither described nor compacted', async t => {
  const h = setup(t)
  await h.rpc('set-topic-model', KIMI_PICK)
  await h.send('hi')
  await h.finish()
  assert.deepEqual(await h.check(), onKimi('session'))

  await h.rpc('set-topic-model', { configId: 'cfg-dsh' })
  assert.equal(h.session().agent, 'kimi')
  assert.deepEqual(await h.check(), onDsh('next-turn'))
  // Back again before any turn: the session is of use after all.
  await h.rpc('set-topic-model', KIMI_PICK)
  assert.deepEqual(await h.check(), onKimi('session'))

  await h.rpc('set-topic-model', { configId: 'cfg-dsh' })
  await h.send('on dsh')
  await h.finish()
  assert.deepEqual(await h.check(), onDsh('session'))
  await h.rpc('set-topic-model', KIMI_PICK)
  await assert.rejects(h.rpc('compact-topic-session'), { code: 'COMPACT_NO_SESSION', message: /已换用其他引擎/ })
  assert.deepEqual([h.adapters.get('kimi').calls, h.adapters.get('dsh').calls], [[], []])
})

test('picked while idle on the same engine: the session goes on, so it still decides', async t => {
  const h = setup(t)
  await h.send('hi')
  await h.finish()
  await h.rpc('set-topic-model', { configId: 'cfg-dsh-2' })
  assert.equal(h.topic().modelState.configId, 'cfg-dsh-2')
  assert.deepEqual(await h.check(), onDsh('session'))
})

// ── 3 and 4. Kimi behind its shipped manifest ────────────────────────────────────────────────────────────────────

const say = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const STARTED = 'Context compaction started — it runs in the background and the summary replaces the history when done.'
const SCHEDULED = 'Context compaction scheduled — it will run right after the current turn finishes.'
const COMPLETED = 'Compaction completed.\n- Messages compacted: 12\n- Tokens before: 180,000\n- Tokens after: 9,000'

/** In-process `kimi acp`: `onPrompt(p)` decides what each prompt gets. session/new carries no window, as the real one. */
function scriptedKimi() {
  const kimi = { prompts: [], cancels: 0, disposed: 0, onPrompt: p => p.answer() }
  let hooks = null
  let seq = 0
  const configOptions = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: KIMI_MODEL, options: [{ value: KIMI_MODEL, name: 'K3.2 Flash' }] }]
  kimi.factory = opts => {
    let running = false
    return {
      get running() { return running },
      get pid() { return 4242 },
      async start() { running = true; hooks = opts },
      async initialize() { return { protocolVersion: 1, agentInfo: { name: 'kimi', version: '2.10.1' }, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } } },
      async request(method, params, rpc = {}) {
        if (method === 'session/new') return { sessionId: `kimi-${++seq}`, configOptions }
        if (method === 'session/set_config_option') return { configOptions }
        if (method !== 'session/prompt') return {}
        const reply = Promise.withResolvers()
        const p = {
          sid: params.sessionId, text: params.prompt.map(x => x.text).join(''),
          send(...updates) { for (const update of updates) hooks.onNotification('session/update', { sessionId: params.sessionId, update }) },
          answer(stopReason = 'end_turn') { rpc.onReply?.({ result: { stopReason } }); reply.resolve({ stopReason }) },
        }
        kimi.prompts.push(p)
        kimi.onPrompt(p)
        return reply.promise
      },
      notify(method) { if (method === 'session/cancel') kimi.cancels++ },
      disarmPromptTimeout() {},
      async dispose() { running = false; kimi.disposed++; return true },
    }
  }
  kimi.exit = () => hooks.onExit(Object.assign(new Error('ACP process exited (code=1 signal=null)'), { code: 'ACP_EXIT' }))
  return kimi
}

function kimiManifest({ timeouts = {}, agentTurns = { handoffMs: 5, unfinishedMs: 5 } } = {}) {
  const m = shipped('kimi-acp')
  const meta = m._meta['infinite-code']
  meta.timeouts = { ...meta.timeouts, ...timeouts }
  meta.agentTurns = agentTurns
  meta.mcp = { ...meta.mcp, verifyListed: false } // no MCP bridge here
  return m
}

test('the shipped Kimi manifest: usage is reported, compaction depends on the installed version', () => {
  const { capabilities } = shipped('kimi-acp')._meta['infinite-code']
  assert.deepEqual([capabilities.usage, capabilities.compaction], [true, 'version'])
})

test('usage_update of Kimi: used tokens and window reach the topic and the learned windows, no tokens are billed', async t => {
  const { root, defer } = tempDir(t, 'ic-k362-')
  const kimi = scriptedKimi()
  const adapter = createAcpAdapter({ manifest: kimiManifest(), clientFactory: kimi.factory, log: quiet })
  const adapters = new Map([['kimi', adapter]])
  let engine = null
  const events = createRuntimeEventForwarder(() => engine)
  const runtime = createSessionRuntime({ dataDir: join(root, 'data'), adapters, defaultAgent: 'kimi', log: quiet, emitPluginEvent: events.emit })
  engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: root, runtime, adapters, registry: registryOf('dsh-acp', 'kimi-acp'),
    defaultHarness: 'kimi-acp', log: quiet, startupRecovery: false, drainOnStartup: false,
  })
  defer(async () => {
    await runtime.shutdown()
    await events.drain()
    engine.dispose()
    runtime.close()
    await adapter.dispose()
  })
  const { id: topicId } = engine.db.createTopic({ title: 'k362 usage' })
  await engine.dispatchRpc('set-topic-model', { topicId, ...KIMI_PICK, effort: '' })
  const turn = async content => {
    await engine.dispatchRpc('send-topic-message', { topicId, content })
    await waitUntil(() => !engine.db.getTopic(topicId).running, { label: 'the turn to settle' })
    await events.drain()
  }

  await turn('first') // says nothing about usage
  const before = engine.db.getTopic(topicId).modelState
  assert.equal(before.actualModelId, KIMI_MODEL)
  assert.deepEqual([before.contextWindow ?? null, before.contextUsed ?? null], [null, null], 'unknown stays unknown')

  // Kimi sends the reading after its reply.
  kimi.onPrompt = p => { p.send(say('ok')); p.answer(); p.send({ sessionUpdate: 'usage_update', used: 52429, size: 1048576 }) }
  await turn('second')
  const { modelState } = engine.db.getTopic(topicId)
  assert.deepEqual([modelState.contextUsed, modelState.contextWindow, modelState.contextUsedSource], [52429, 1048576, 'usage_update'])
  assert.equal(engine.db.getModelWindows()[KIMI_MODEL], 1048576)
  const state = await engine.dispatchRpc('get-state', {})
  assert.equal(state.topics.find(x => x.id === topicId).modelState.contextAlert.percent, 5)
  assert.equal((await engine.dispatchRpc('compact-topic-session', { topicId, dryRun: true })).before.contextUsed, 52429)
  assert.equal(engine.db.listUsageRecords().length, 0, 'a context reading is not consumption')
  assert.deepEqual(events.failures, [])
})

async function kimiSession(t, opts) {
  const { root, defer } = tempDir(t, 'ic-k362-')
  const kimi = scriptedKimi()
  const adapter = createAcpAdapter({ manifest: kimiManifest(opts), clientFactory: kimi.factory, log: quiet })
  defer(() => adapter.dispose())
  await adapter.createSession({ sessionId: 'c', cwd: root })
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate) }
  return {
    kimi, adapter, settle,
    /** Starts /compact and returns { state } that turns from 'pending' to the result or the error. */
    async compact() {
      const box = { state: 'pending' }
      box.done = adapter.compact('c').then(r => { box.state = r }, err => { box.state = err })
      await settle()
      return box
    },
  }
}

test("Kimi's /compact: the answer to the command is not the end, 'Compaction completed.' is", async t => {
  for (const first of [STARTED, SCHEDULED]) {
    const { kimi, compact, settle } = await kimiSession(t)
    kimi.onPrompt = p => { p.send(say(first)); p.answer() }
    const c = await compact()
    const [p] = kimi.prompts
    assert.equal(p.text, '/compact')
    assert.equal(c.state, 'pending', first)
    p.send(say('Compaction is blocked by the current turn; retry when the turn is idle.'))
    await settle()
    assert.equal(c.state, 'pending', 'blocked for now is no outcome')
    p.send(say(COMPLETED))
    await c.done
    assert.deepEqual(c.state, { command: '/compact', stopReason: 'end_turn', usage: null })
    assert.equal(kimi.disposed, 0)
  }
})

test("Kimi's /compact: an outcome that comes before the answer counts, and an answer without a start ends it as before", async t => {
  const { kimi, adapter } = await kimiSession(t)
  kimi.onPrompt = p => { p.send(say(STARTED), say(COMPLETED)); p.answer() }
  assert.equal((await adapter.compact('c')).stopReason, 'end_turn')
  kimi.onPrompt = p => p.answer()
  assert.equal((await adapter.compact('c')).stopReason, 'end_turn')
})

test("Kimi's /compact that fails is an error in Kimi's words, never a success", async t => {
  const { kimi, compact, adapter } = await kimiSession(t)
  kimi.onPrompt = p => { p.send(say('/compact failed: No messages to compact in current history.')); p.answer() }
  await assert.rejects(adapter.compact('c'), /No messages to compact in current history/)
  kimi.onPrompt = p => { p.send(say(STARTED)); p.answer() }
  const c = await compact()
  kimi.prompts.at(-1).send(say('Compaction cancelled.'))
  await c.done
  assert.match(String(c.state.message), /Compaction cancelled\./)
  // The session is free again.
  kimi.onPrompt = p => { p.send(say('hello')); p.answer() }
  assert.equal((await adapter.prompt('c', 'x')).stopReason, 'end_turn')
})

test("Kimi's /compact without an outcome: compactMs bounds it, and the process is recycled as after any compaction timeout", async t => {
  const { kimi, adapter } = await kimiSession(t, { timeouts: { compactMs: 40 } })
  kimi.onPrompt = p => { p.send(say(STARTED)); p.answer() }
  await assert.rejects(adapter.compact('c'), { code: 'ACP_TIMEOUT' })
  assert.equal(kimi.disposed, 1)
})

test("a stop that another session's engine turn ignores recycles the process only after Kimi's compaction is over", async t => {
  const { kimi, adapter, compact } = await kimiSession(t)
  await adapter.createSession({ sessionId: 'other', cwd: process.cwd() })
  kimi.onPrompt = () => {} // never answered
  const other = assert.rejects(adapter.prompt('other', 'x'), /cancel/)
  await waitUntil(() => kimi.prompts.length === 1, { label: 'the other prompt' })
  kimi.onPrompt = p => { p.send(say(STARTED)); p.answer() }
  const graceMs = 10
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const c = await compact()
  await adapter.cancel('other', { graceMs })
  const cancellation = adapter.waitForCancellation('other')
  t.mock.timers.tick(graceMs)
  await other
  t.mock.timers.tick(graceMs)
  assert.equal(await cancellation, 'abandoned')
  t.mock.timers.tick(graceMs) // Even a full idle window cannot recycle the process during compaction.
  assert.deepEqual([kimi.disposed, c.state], [0, 'pending'])
  kimi.prompts.at(-1).send(say(COMPLETED))
  await c.done
  assert.equal(c.state.stopReason, 'end_turn')
  t.mock.timers.tick(graceMs)
  assert.equal(kimi.disposed, 1)
})

test("waiting for Kimi's compaction ends at once on stop, process exit and shutdown", async t => {
  const start = async () => {
    const s = await kimiSession(t)
    s.kimi.onPrompt = p => { p.send(say(STARTED)); p.answer() }
    s.c = await s.compact()
    assert.equal(s.c.state, 'pending')
    return s
  }
  const stopped = await start()
  await stopped.adapter.cancel('c')
  await stopped.c.done
  assert.equal(stopped.c.state.stopReason, 'cancelled')
  assert.equal(stopped.kimi.cancels, 1)

  const died = await start()
  died.kimi.exit()
  await died.c.done
  assert.equal(died.c.state.code, 'ACP_EXIT')

  const closed = await start()
  await closed.adapter.dispose()
  await closed.c.done
  assert.equal(closed.c.state.stopReason, 'cancelled')
})
