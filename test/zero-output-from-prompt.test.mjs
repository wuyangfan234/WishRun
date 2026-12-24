// @tier integration @area engine runtime
// The zero-output fast-fail (firstResponseTimeoutMs) must be counted from the moment the runtime sends
// session/prompt, not from the kernel's launch: session/new (MCP servers start before it answers) and model
// selection can legitimately take a while on a cold engine, and a run killed there was never given to the model.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const log = { info() {}, warn() {}, error() {}, debug() {} }

// In-memory ACP client (no process). session/new and session/set_model can be held open by the test
// (st.newHang / st.modelHang); session/prompt stays pending until the test resolves it, and session/cancel
// answers the pending prompt with stopReason 'cancelled'.
function mockAcp() {
  const st = { seq: 0, calls: [], wire: [], requests: new Map(), newHang: null, modelHang: null }
  const adapter = createAcpAdapter({
    log,
    manifest: {
      id: 'fake-acp', launch: { command: 'fake' },
      _meta: { 'infinite-code': { engine: 'fake', mcp: { transport: 'http' }, permission: 'allow', timeouts: { cancelMs: 100 }, capabilities: { resumeSession: true } } },
    },
    clientFactory() {
      return {
        pid: 1001,
        async start() {},
        async initialize() {
          return { agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } }
        },
        request(method, params = {}) {
          const { sessionId, prompt } = params
          if (method === 'session/new') {
            const id = 'acp-' + ++st.seq
            return st.newHang ? st.newHang.promise.then(() => ({ sessionId: id })) : Promise.resolve({ sessionId: id })
          }
          if (method === 'session/set_model') {
            st.calls.push({ method, sessionId, modelId: params.modelId })
            return st.modelHang ? st.modelHang.promise.then(() => ({})) : Promise.resolve({})
          }
          st.calls.push({ method, sessionId, text: prompt?.[0]?.text })
          const req = Promise.withResolvers()
          st.requests.set(sessionId, req)
          return req.promise
        },
        abandonPrompt(id) { st.requests.get(id)?.reject(new Error('abandoned')) },
        notify(method, { sessionId }) {
          st.wire.push([method, sessionId])
          if (method === 'session/cancel') st.requests.get(sessionId)?.resolve({ stopReason: 'cancelled' })
        },
        async dispose() {},
      }
    },
  })
  return { adapter, st }
}

async function openCore(root, adapter, options = {}) {
  const dataDir = join(root, 'data'), workspaceDir = join(root, 'workspace')
  const forwarder = createRuntimeEventForwarder(() => core)
  const runtime = createSessionRuntime({ dataDir, adapter, log, emitPluginEvent: forwarder.emit })
  const core = createCoreEngine({ dataDir, runtime, workspaceDir, log, ...options })
  await core.startupRecovery
  return { core, runtime, forwarder, close() { core.dispose(); runtime.close() } }
}

async function until(cond, what) {
  for (let i = 0; i < 400; i++) {
    if (await cond()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}

test('zero-output: getSession reports prompt_started_at / run_phase across session/new, setModel, prompt and idle', async t => {
  const { root, defer } = tempDir(t, 'ic-zero-output-')
  const { adapter, st } = mockAcp()
  st.newHang = Promise.withResolvers()
  st.modelHang = Promise.withResolvers()
  const runtime = createSessionRuntime({ dataDir: join(root, 'data'), adapter, log, emitPluginEvent() {} })
  defer(() => runtime.close())
  defer(() => adapter.dispose())
  const { id: sessionId } = runtime.createSession({ title: 'phases', agent: 'fake-acp', cwd: root })
  assert.deepEqual(
    (({ prompt_started_at, run_phase }) => ({ prompt_started_at, run_phase }))(runtime.getSession(sessionId)),
    { prompt_started_at: 0, run_phase: 'idle' },
  )
  runtime.run(sessionId, 'hello', { modelConfig: { model: 'demo-model' } })
  await until(() => runtime.isRunning(sessionId), 'run started')
  const init = runtime.getSession(sessionId)
  assert.equal(init.run_phase, 'initializing', 'session/new has not answered yet')
  assert.equal(init.prompt_started_at, 0)
  assert.ok(init.run_started_at > 0)

  st.newHang.resolve()
  await until(() => st.calls.some(c => c.method === 'session/set_model'), 'set_model sent')
  const selecting = runtime.getSession(sessionId)
  assert.equal(selecting.run_phase, 'initializing', 'still initializing while applying model')
  assert.equal(selecting.prompt_started_at, 0)

  st.modelHang.resolve()
  await until(() => st.calls.some(c => c.method === 'session/prompt'), 'prompt sent')
  const prompting = runtime.getSession(sessionId)
  assert.equal(prompting.run_phase, 'prompting')
  assert.ok(prompting.prompt_started_at >= init.run_started_at)

  st.requests.get('acp-1').resolve({ stopReason: 'end_turn' })
  await until(() => !runtime.isRunning(sessionId), 'run finished')
  assert.equal(runtime.getSession(sessionId).run_phase, 'idle')
  assert.equal(runtime.getSession(sessionId).prompt_started_at, 0)
})

test('zero-output: topic run slow session/new is not a zero-output timeout; the clock starts at session/prompt', async t => {
  const { root, defer } = tempDir(t, 'ic-zero-output-')
  const { adapter, st } = mockAcp()
  st.newHang = Promise.withResolvers()
  const { core, runtime, forwarder, close } = await openCore(root, adapter, { firstResponseTimeoutMs: 120000 })
  defer(close)
  defer(() => adapter.dispose())
  defer(() => forwarder.drain())
  const { db, orchestrator: o } = core
  const topicId = db.createTopic({ title: 'cold start' }).id
  const { sessionId } = await o.sendTopicMessage({ topicId, content: 'slow start' })
  await until(() => runtime.isRunning(sessionId), 'run started')
  assert.equal(runtime.getSession(sessionId).run_phase, 'initializing')

  await o.tickWatchdog(Date.now() + 130000) // > 120 s after launch, still inside session/new
  await forwarder.drain()
  assert.equal(st.wire.filter(w => w[0] === 'session/cancel').length, 0, 'no session/cancel while session/new is pending')
  assert.equal(db.getTopic(topicId).running, true)
  assert.ok(!db.listTopicMessages(topicId, { limit: 20 }).messages.some(m => /零首字/.test(m.content || '')), 'no zero-output notice')

  st.newHang.resolve()
  await until(() => st.calls.some(c => c.method === 'session/prompt'), 'prompt sent')
  const promptAt = runtime.getSession(sessionId).prompt_started_at
  assert.ok(promptAt > 0)
  await o.tickWatchdog(promptAt + 60000)
  assert.equal(db.getTopic(topicId).running, true, '60 s after session/prompt: below the 120 s limit')
  await o.tickWatchdog(promptAt + 121000)
  await forwarder.drain()
  assert.ok(st.wire.some(w => w[0] === 'session/cancel'), 'the silent prompt is cancelled')
  assert.ok(
    db.listTopicMessages(topicId, { limit: 20 }).messages.some(m => /零首字超时（121s/.test(m.content || '')),
    'timed out 121 s after session/prompt',
  )
})

// Card runs (build / review) and topic runs share the rule. A runtime without run_phase keeps the launch-time clock.
function phasedRuntime({ clock }) {
  let seq = 0
  const sessions = new Map()
  const runs = []
  return {
    runs,
    phase: null, // null = do not report run_phase / prompt_started_at (older runtime)
    promptAt: 0,
    createSession({ title, agent, cwd } = {}) {
      const id = `sess-${++seq}`
      sessions.set(id, { id, title, agent, cwd, running: false, lastActivityAt: clock() })
      return { id }
    },
    getSession(id) {
      const s = sessions.get(id)
      if (!s) return null
      const phased = this.phase ? { run_phase: this.phase, prompt_started_at: this.phase === 'prompting' ? this.promptAt : 0 } : {}
      return { id, title: s.title, agent: s.agent, cwd: s.cwd, is_running: s.running, has_output: false, last_activity_at: s.lastActivityAt, open_tools: 0, ...phased }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    hasLiveSession: id => sessions.has(id),
    setSessionModelConfig() {},
    run(sessionId, prompt, opts = {}) {
      const s = sessions.get(sessionId)
      s.running = true
      s.lastActivityAt = clock()
      const run_id = `run-${++seq}`
      runs.push({ sessionId, run_id, configId: opts?.modelConfig?.id || '' })
      return { run_id }
    },
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    messages: () => ({ messages: [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

for (const reportsPhase of [true, false]) {
  test(`zero-output: topic run ${reportsPhase ? 'counts from prompt_started_at' : 'without run_phase keeps the launch-time clock'}`, async t => {
    const { root, defer } = tempDir(t, 'ic-zero-output-')
    let now = Date.now()
    const clock = () => now
    const runtime = phasedRuntime({ clock })
    const engine = createCoreEngine({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(),
      defaultHarness: 'hermes-acp', firstResponseTimeoutMs: 1000, hermesErrorLogPath: join(root, 'missing.log'), clock, log,
    })
    defer(() => engine.dispose())
    const { db } = engine
    const topicId = db.createTopic({ title: reportsPhase ? 'phased topic' : 'legacy runtime topic' }).id
    await engine.orchestrator.sendTopicMessage({ topicId, content: 'ping' })
    assert.equal(runtime.runs.length, 1)

    if (reportsPhase) {
      runtime.phase = 'initializing'
      now += 5000
      await engine.tickWatchdog(now)
      assert.equal(db.getTopic(topicId).running, true, 'still initializing 5 s after launch: no zero-output timeout')
      runtime.phase = 'prompting'
      runtime.promptAt = now
      now += 500
      await engine.tickWatchdog(now)
      assert.equal(db.getTopic(topicId).running, true, '0.5 s after session/prompt: below the 1 s limit')
      now += 600
      await engine.tickWatchdog(now)
    } else {
      now += 500
      await engine.tickWatchdog(now)
      assert.equal(db.getTopic(topicId).running, true, 'below 1 s limit')
      now += 600
      await engine.tickWatchdog(now)
    }
    assert.equal(db.getTopic(topicId).running, false, 'zero-output timeout fired for topic')
    assert.ok(db.listTopicMessages(topicId, { limit: 20 }).messages.some(m => /零首字超时（1s/.test(m.content || '')))
  })
}

for (const reportsPhase of [true, false]) {
  test(`zero-output: build run ${reportsPhase ? 'counts from prompt_started_at' : 'without run_phase keeps the launch-time clock'}`, async t => {
    const { root, defer } = tempDir(t, 'ic-zero-output-')
    let now = Date.now()
    const clock = () => now
    const runtime = phasedRuntime({ clock })
    const engine = createCoreEngine({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(),
      defaultHarness: 'hermes-acp', firstResponseTimeoutMs: 1000, hermesErrorLogPath: join(root, 'missing.log'), clock, log,
    })
    defer(() => engine.dispose())
    const { db } = engine
    const { project } = await engine.dispatchRpc('add-project', { name: 'zero-output-demo', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    const todo = (await engine.orchestrator.createTodo({ projectId: project.id, title: 'build', kind: 'research', spec: 'build' })).todo
    await engine.orchestrator.startBuild({ todoId: todo.id })
    assert.equal(runtime.runs.length, 1)
    const healed = () => db.getTodo(todo.id).phase !== 'building'

    if (reportsPhase) {
      runtime.phase = 'initializing'
      now += 5000
      await engine.tickWatchdog(now)
      assert.equal(healed(), false, 'still initializing 5 s after launch: no zero-output timeout')
      runtime.phase = 'prompting'
      runtime.promptAt = now
      now += 500
      await engine.tickWatchdog(now)
      assert.equal(healed(), false, '0.5 s after session/prompt: below the 1 s limit')
      now += 600
      await engine.tickWatchdog(now)
    } else {
      now += 1100
      await engine.tickWatchdog(now)
    }
    assert.equal(healed(), true, 'zero-output timeout fired')
    assert.match(db.getTodo(todo.id).timeline.map(e => String(e.event)).join(' | '), /零首字超时（1s/)
  })
}

for (const reportsPhase of [true, false]) {
  test(`zero-output: review run ${reportsPhase ? 'counts from prompt_started_at' : 'without run_phase keeps the launch-time clock'}`, async t => {
    const { root, defer } = tempDir(t, 'ic-zero-output-')
    let now = Date.now()
    const clock = () => now
    const runtime = phasedRuntime({ clock })
    const engine = createCoreEngine({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(),
      defaultHarness: 'hermes-acp', firstResponseTimeoutMs: 1000, hermesErrorLogPath: join(root, 'missing.log'), clock, log,
    })
    defer(() => engine.dispose())
    const { db } = engine
    const { project } = await engine.dispatchRpc('add-project', { name: 'zero-output-review', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    const todo = (await engine.orchestrator.createTodo({ projectId: project.id, title: 'review', kind: 'research', spec: 'review' })).todo
    db.updateTodo(todo.id, { phase: 'review' })
    await engine.orchestrator.runIndependentReview({ todoId: todo.id })
    assert.equal(runtime.runs.length, 1)
    assert.equal(db.getTodo(todo.id).phase, 'reviewing')
    const healed = () => db.getTodo(todo.id).phase !== 'reviewing'

    if (reportsPhase) {
      runtime.phase = 'initializing'
      now += 5000
      await engine.tickWatchdog(now)
      assert.equal(healed(), false, 'still initializing 5 s after launch: no zero-output timeout')
      runtime.phase = 'prompting'
      runtime.promptAt = now
      now += 500
      await engine.tickWatchdog(now)
      assert.equal(healed(), false, '0.5 s after session/prompt: below the 1 s limit')
      now += 600
      await engine.tickWatchdog(now)
    } else {
      now += 1100
      await engine.tickWatchdog(now)
    }
    assert.equal(healed(), true, 'zero-output timeout fired for review')
    assert.match(db.getTodo(todo.id).timeline.map(e => String(e.event)).join(' | '), /独立审查零首字超时（1s/)
  })
}
