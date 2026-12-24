// @tier integration @area engine runtime
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { buildChiefRulesUpdateNotice, computeChiefInstructionsKey } from '../src/core/prompts.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

function setup(t, overrides = {}) {
  const { root: dataDir, defer } = tempDir(t, 'ic-dispatch-runtime-')
  const adapter = {
    onUpdate(fn) { this.emit = fn; return () => {} },
    async createSession() {},
    async prompt() {},
    ...overrides,
  }
  const rt = createSessionRuntime({ dataDir, adapter, defaultCwd: dataDir, mcpUrlFor: () => 'http://localhost/mock' })
  defer(() => rt.close())
  return rt
}

test('queued runs pin the admission-time model and MCP policy, including the engine default', async t => {
  const seen = []
  const rt = setup(t, {
    async createSession({ mcpServers }) { this.mcp = mcpServers.length },
    async setModel(_, { model }) { this.model = model; return { ok: true, currentModelId: model } },
    async prompt(_, text) { seen.push([text, this.model, this.mcp]) },
  })
  const { id } = rt.createSession({})
  const waits = [
    rt.run(id, 'one', { wait: true }),
    rt.run(id, 'two', { wait: true, modelConfig: { model: 'a', disableMcp: true } }),
    rt.run(id, 'three', { wait: true }),
    rt.run(id, 'four', { wait: true, modelConfig: { model: 'b' } }),
  ]
  const results = await Promise.all(waits)
  assert.ok(results.every(r => r.status === 'completed'))
  assert.deepEqual(seen, [['one', undefined, 1], ['two', 'a', 0], ['three', 'a', 0], ['four', 'b', 1]])
})

test('duplicate and out-of-order tool notifications cannot hide another live tool from the watchdog', async t => {
  let snapshot
  const rt = setup(t, {
    async prompt(sessionId) {
      const emit = (type, callId) => this.emit({ sessionId, type, callId, name: 'read' })
      emit('tool.started', 'a')
      emit('tool.started', 'b')
      emit('tool.started', 'b')
      emit('tool.completed', 'a')
      emit('tool.completed', 'a')
      emit('tool.started', 'a')
      emit('tool.failed', 'missing')
      snapshot = rt.getSession(sessionId)
      emit('tool.completed', 'b')
    },
  })
  await rt.run(rt.createSession({}).id, 'check', { wait: true })
  assert.equal(snapshot.open_tools, 1)
  assert.deepEqual(snapshot.live.tools.map(x => x.status), ['done', 'running'])
})

test('waiters settle for dropped, removed and interrupted runs, including synchronous cancellation', async t => {
  const rt = setup(t)
  const { id } = rt.createSession({})
  const run = () => rt.run(id, 'check', { wait: true })
  const stopped = run()
  await rt.stop(id)
  assert.equal((await stopped).status, 'stopped')
  const removed = run()
  rt.remove(id)
  assert.equal((await removed).status, 'stopped')
  const pending = rt.run(rt.createSession({}).id, 'check', { wait: true })
  rt.close()
  assert.equal((await pending).status, 'stopped')
})

test('hot Chief instructions track agent roles and ownership across projects, without timestamp churn', () => {
  const agent = { id: 'worker', name: '前端', role: 'builder', harness: 'devin-acp', description: '前端开发' }
  const opts = { agents: [agent], project: { id: 'a' }, projects: [{ id: 'b' }] }
  const key = computeChiefInstructionsKey(opts)
  assert.equal(key, computeChiefInstructionsKey({ ...opts, agents: [{ ...agent, updatedAt: 500 }] }))
  for (const patch of [{ role: 'reviewer' }, { description: '后端开发' }, { harness: 'opencode-acp' }]) {
    assert.notEqual(key, computeChiefInstructionsKey({ ...opts, agents: [{ ...agent, ...patch }] }))
  }
  const changed = { ...opts, projects: [{ id: 'b', ownerAgentId: agent.id }] }
  assert.notEqual(key, computeChiefInstructionsKey(changed))
  const notice = buildChiefRulesUpdateNotice(changed)
  assert.match(notice, /worker.*前端.*b/)
  assert.match(notice, /list_todos/)
  assert.match(notice, /重复建卡/)
})


test('Chief loads only open work and preserves closed dependencies without reading task payloads', t => {
  const { root: dataDir, defer } = tempDir(t, 'ic-dispatch-runtime-')
  const db = openCoreDb({ dataDir })
  defer(() => db.close())
  const projectId = db.createProject({ name: 'a', repoPath: dataDir }).id
  const other = db.createProject({ name: 'b', repoPath: join(dataDir, 'b') })
  const make = title => db.createTodo({ projectId, title })
  const done = make('done'), closed = make('closed'), archived = make('archived')
  const active = db.createTodo({ projectId, title: 'active', dependsOn: [closed.id, done.id] })
  db.createTodo({ projectId: other.id, title: 'unrelated' })
  db.db.prepare("UPDATE todos SET phase = 'done' WHERE id = ?").run(done.id)
  db.db.prepare("UPDATE todos SET phase = 'closed' WHERE id = ?").run(closed.id)
  db.db.prepare('UPDATE todos SET archived = 1 WHERE id = ?').run(archived.id)
  const [row] = db.listChiefTodos(projectId)
  assert.equal(db.listChiefTodos().length, 2)
  assert.equal(db.listChiefTodos(projectId).length, 1)
  assert.equal(row.id, active.id)
  assert.equal('buildChat' in row || 'diffs' in row || 'timeline' in row, false)
  assert.deepEqual(db.getUnmetDependencies(row).map(d => d.id), [closed.id])
})

test('removing idle and still-opening sessions releases the adapter and never starts a deleted prompt', async t => {
  const discarded = []
  const started = Promise.withResolvers()
  const pause = Promise.withResolvers()
  let opening = false, prompts = 0
  const rt = setup(t, {
    async createSession() { if (opening) { started.resolve(); await pause.promise } },
    async prompt() { prompts++ },
    discardSession(id) { discarded.push(id) },
  })
  const idle = rt.createSession({}).id
  await rt.run(idle, 'finished', { wait: true })
  rt.remove(idle)
  assert.deepEqual(discarded, [idle])
  const next = rt.createSession({}).id
  opening = true
  const waiting = rt.run(next, 'never start', { wait: true })
  await started.promise
  rt.remove(next)
  assert.equal((await waiting).status, 'stopped')
  pause.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(discarded, [idle, next])
  assert.equal(rt.hasLiveSession(next), false)
  assert.equal(prompts, 1)
})

test('unassigned work prefers a healthy engine, honors explicit assignment and never borrows another project owner', async t => {
  const { root: dataDir, defer } = tempDir(t, 'ic-dispatch-runtime-')
  const gate = Promise.withResolvers()
  const adapter = state => ({
    health: () => ({ state, at: 1 }), onUpdate: () => () => {}, async createSession() {},
    async prompt() { await gate.promise }, async cancel() { gate.resolve() },
  })
  const adapters = new Map([['hermes', adapter('needs-auth')], ['devin', adapter('available')]])
  const runtime = createSessionRuntime({ dataDir, adapters })
  defer(() => runtime.close())
  const orch = createOrchestrator({ dataDir, workspaceDir: dataDir, runtime, adapters, log: {} })
  const { db } = orch
  defer(() => orch.dispose())
  defer(async () => {
    gate.resolve()
    await new Promise(resolve => setImmediate(resolve))
  })
  const target = db.createProject({ name: 'free', repoPath: dataDir, mode: 'workspace' })
  const primary = db.listAgents().find(a => a.role === 'builder')
  const spare = db.saveAgent({ id: 'devin-worker', name: '开发二', role: 'builder', harness: 'devin-acp' })
  const create = () => db.createTodo({ projectId: target.id, title: 'research', kind: 'research' })
  const auto = await orch.startBuild({ todoId: create().id })
  assert.equal(auto.todo.agentId, spare.id)
  const manual = await orch.startBuild({ todoId: create().id, agentId: primary.id })
  assert.equal(manual.todo.agentId, primary.id)
  for (const a of [spare, primary]) {
    db.createProject({ name: a.name, repoPath: join(dataDir, a.id), ownerAgentId: a.id, mode: 'workspace' })
  }
  db.updateSettings({ maxConcurrentBuilds: 6 })
  await assert.rejects(orch.startBuild({ todoId: create().id }), /未找到可用的开发主程/)
})
