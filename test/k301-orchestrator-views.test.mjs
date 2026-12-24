// @tier integration @area board todos merge
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { createStateViews } from '../src/core/state-views.mjs'
import { createSystemViews } from '../src/core/system-views.mjs'
import { createDeferredGate } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

function openKernel(t, options = {}) {
  const { root, defer } = tempDir(t, 'ic-k301-')
  const core = createOrchestrator({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'),
    startupRecovery: false, drainOnStartup: false, ...options,
  })
  defer(() => core.dispose())
  return core
}

test('#301 快照时间戳按实例递增，分页与全量视图保留各自的消息窗口和队列截断', async t => {
  const now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  const core = openKernel(t, { clock: () => now + 1_000 })
  const other = openKernel(t)
  const { db } = core
  const a = db.createTopic({ title: 'A' })
  const b = db.createTopic({ title: 'B' })
  db.setTopicPinned(a.id, true)
  for (let i = 0; i < 42; i++) db.appendTopicMessage(b.id, { role: 'user', content: String(i) })
  for (let i = 0; i < 22; i++) db.enqueueTopicMessage(b.id, String(i))
  const page = await core.dispatchRpc('get-state', { activeTopicId: a.id }, { view: { activeTopicId: b.id } })
  const full = core.getStateSnapshot({ full: true })
  assert.deepEqual([page.updatedAt, full.updatedAt, other.getStateSnapshot().updatedAt], [now, now + 1, now])
  assert.deepEqual(page.topics.map(row => row.id), [a.id, b.id])
  const tail = page.topics[1]
  const window = full.topics.find(row => row.id === b.id)
  assert.deepEqual([tail.messagesWindow, tail.messagesOmitted, tail.messages[0].content], ['tail', 41, '41'])
  assert.deepEqual([window.messagesWindow, window.messagesOmitted, window.messages.length], ['full', 2, 40])
  for (const row of [tail, window]) {
    assert.equal(row.queueCount, 22)
    assert.deepEqual(row.queue, db.listTopicQueue(b.id).slice(0, 20))
  }
  await assert.rejects(core.dispatchRpc('get-state', { todoCursor: 'bad' }), { status: 400, message: 'invalid page cursor' })
  assert.equal(core.getStateSnapshot().updatedAt, now + 2)
})

test('#301 失败卡摘要与详情共用当前模型窗口，错误提示只在摘要截断', async t => {
  const adapter = { models: [{ id: 'demo', contextWindow: 1000 }] }
  const core = openKernel(t, { adapters: new Map([['demo', adapter]]) })
  const { db } = core
  db.recordModelWindows({ demo: 500 })
  const remedy = '甲'.repeat(121)
  const { id } = db.createTodo({ projectId: 'p', title: '故障', phase: 'failed' })
  db.updateTodo(id, {
    lastError: '故障', modelState: { actualModelId: 'demo', contextUsed: 800 },
    timeline: [{ kind: 'run.failed', error: '故障', errorCode: 'demo', remedy, matchedRuleId: 'rule' }],
  })
  const [card] = core.getStateSnapshot().todos
  assert.equal(card.modelState.contextAlert.status, 'warn')
  assert.equal(card.lastErrorRemedy, '甲'.repeat(119) + '…')
  assert.equal(card.lastErrorCode, 'demo')
  adapter.models = [{ id: 'demo', contextWindow: 2000 }]
  const { todo } = await core.dispatchRpc('get-todo-detail', { todoId: id })
  assert.equal(todo.modelState.contextAlert.status, 'ok')
  assert.deepEqual(todo.modelState, core.getStateSnapshot({ full: true }).todos[0].modelState)
  assert.deepEqual([todo.lastErrorRemedy, todo.lastErrorRuleId], [remedy, 'rule'])
  assert.deepEqual(db.getModelWindows(), { demo: 500 })
})

test('#301 详情查 Git 前读取模型窗口，返回后读取最新的停滞和活动状态', async t => {
  const { db } = openKernel(t)
  const { id } = db.createTodo({ projectId: 'p', title: '进行中' })
  db.updateTodo(id, { modelState: { actualModelId: 'demo' } })
  db.recordModelWindows({ demo: 1000 })
  const gate = createDeferredGate()
  const stallWatch = new Map()
  const sessionActivity = new Map()
  const views = createStateViews({
    db, stallWatch, sessionActivity, clock: () => 900, gateOwnerFor: () => 'chief',
    readTodoBaseDrift: () => gate.enter(),
  })
  const detail = views.getTodoDetail({ todoId: id })
  try {
    await gate.waitEntered()
    db.recordModelWindows({ demo: 2000 })
    stallWatch.set(id, { lastActivityAt: 600, activeTools: ['read'] })
    sessionActivity.set(id, { stage: 'building', toolCalls: 1 })
  } finally {
    gate.release()
  }
  const { todo } = await detail
  assert.equal(todo.modelState.contextWindow, 1000)
  assert.equal(todo.stall.silentMs, 300)
  assert.deepEqual(todo.stall.activeTools, ['read'])
  assert.equal(todo.liveActivity.toolCalls, 1)
})

test('#301 负载字段一一对应原运行表，构建与审查变动在下一次读取时可见', () => {
  const names = [
    'activeTopicRuns', 'activeBuilds', 'activeReviews', 'inFlightMerges', 'stallWatch',
    'settlingRuns', 'parkedRuns', 'settledRuns', 'pendingReopens', 'restartResumes',
    'detachedRows', 'compactingSessions', 'lastQuotaProbeAt',
  ]
  const tables = Object.fromEntries(names.map((name, i) => [
    name, new Map(Array.from({ length: i }, (_, j) => [j, { agentId: 'b' }])),
  ]))
  const views = createSystemViews({ tables, db: { getKv: () => null } })
  const first = views.runtimeLoad().maps
  assert.deepEqual(Object.keys(first), names)
  assert.deepEqual(Object.values(first), names.map((_, i) => i))
  tables.activeBuilds.set('todo', { agentId: 'a' })
  tables.activeReviews.clear()
  assert.deepEqual(views.getAgentLoadStats('a'), { inFlightBuilds: 1, inFlightReviews: 0 })
  assert.deepEqual(views.runtimeLoad().maps, { ...first, activeBuilds: 2, activeReviews: 0 })
})

test('#301 诊断等待自检后读取实时配置、工具、结算统计和维护记录', async t => {
  const gate = createDeferredGate()
  const bridge = { port: 0 }
  const pending = []
  const core = openKernel(t, {
    bridge, runtime: { listPendingOutbox: () => pending },
    doctorFn: async () => { await gate.enter(); return { ok: true } },
  })
  const result = core.dispatchRpc('get-diagnostics')
  try {
    await gate.waitEntered()
    bridge.port = 1234
    core.tools.set('demo', {})
    core.db.updateSettings({ buildStallWarnMs: 4567, quotaFailLimit: 7 })
    core.db.setKv('maintenance.daily', { at: 123 })
    pending.push({ topicId: 'a', todoId: 'b' }, { todoId: 'c' })
  } finally {
    gate.release()
  }
  const diag = await result
  assert.deepEqual(diag.doctor, { ok: true })
  assert.equal(diag.bridgePort, 1234)
  assert.equal(diag.mcpToolsCount, core.tools.size)
  assert.equal(diag.watchdog.warnMs, 4567)
  assert.deepEqual(diag.startupRecovery, { skipped: true })
  assert.deepEqual(diag.settlementOutbox, { pending: 2, pendingTopics: 1, pendingTodos: 1, conflicts: [] })
  assert.deepEqual(diag.load.maintenance, { at: 123 })
  assert.deepEqual(diag.load.maps, (await core.dispatchRpc('get-storage-stats')).load.maps)
  assert.deepEqual(diag.quotaGate, (await core.dispatchRpc('get-quota-gate')).quotaGate)
  assert.equal(diag.quotaGate.settings.quotaFailLimit, 7)
  assert.equal((await core.getSystemConfig()).settings.quotaFailLimit, 7)
  await assert.rejects(core.dispatchRpc('inspect-repo', {}), { message: '项目未配置 repoPath' })
})
