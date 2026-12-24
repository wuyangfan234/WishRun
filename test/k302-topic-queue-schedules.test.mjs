// @tier integration @area topics schedules
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { createDeferredGate } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

function fixture(t, options = {}) {
  const { root, defer } = tempDir(t, 'ic-k302-')
  const runs = []
  const events = []
  let session
  const runtime = {
    createSession(args) {
      session = { ...args, id: 'session' }
      return session
    },
    getSession: () => session,
    messages: () => ({ messages: [] }),
    run(sessionId, _prompt, { settlement }) {
      const run_id = 'run-' + (runs.length + 1)
      runs.push({ session_id: sessionId, run_id, settlement })
      return { run_id }
    },
  }
  const core = createOrchestrator({
    dataDir: root, workspaceDir: root, runtime, log: {}, startupRecovery: false, drainOnStartup: false,
    emitEvent: (type, payload) => events.push([type, payload]), ...options,
  })
  defer(() => core.dispose())
  const { db } = core
  const { id: topicId } = db.createTopic({ title: '队列验证', autopilot: true })
  const send = (content, meta) => core.sendTopicMessage({ topicId, content, meta })
  const finish = () => {
    const { session_id, run_id } = runs.at(-1)
    return core.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id, run_id } })
  }
  return { core, db, topicId, runs, events, send, finish }
}

test('#302 只合并队尾相邻唤醒，出队逐条排除本轮合入和已结算副本，人工消息保持原位', async t => {
  const { db, topicId, runs, send, finish } = fixture(t)
  const todo = db.createTodo({ projectId: 'p', topicId, title: '已合入', phase: 'done' })
  const wake = async (text, meta = {}) => {
    const row = db.appendWakeLog({ topicId, status: 'pending', wakeKey: text, summary: text })
    await send(text, { automatedWake: true, wakeId: row.id, wakeKey: text, ...meta })
    return row.id
  }
  await send('进行中')
  const self = await wake('本轮合入', { trigger: 'merged', todoId: todo.id, originRunId: runs[0].run_id })
  const first = await wake('甲')
  const old = await wake('已放弃')
  const second = await wake('乙')
  const human = await send('人工补充')
  const last = await wake('丙')
  const queue = db.listTopicQueue(topicId)
  assert.equal(queue.length, 3)
  assert.deepEqual(queue[0].meta.wakeIds, [self, first, old, second])
  assert.equal(queue[1].id, human.queueItem.id)
  assert.equal(queue[2].meta.wakeId, last)
  const history = () => db.listTopicMessages(topicId).messages.filter(m => m.role === 'user')
  assert.deepEqual(history().map(m => m.content), ['进行中'])
  db.updateWakeLog(old, { status: 'dropped' })
  await finish()
  assert.deepEqual(runs[1].settlement.wakeIds, [first, second])
  assert.deepEqual([self, first, old, second, last].map(id => db.getWakeLog(id).status),
    ['settled', 'delivered', 'dropped', 'delivered', 'pending'])
  const { meta } = history()[1]
  assert.deepEqual([meta.wakeId, meta.wakeIds, meta.coalescedCount], [first, [first, second], 2])
  assert.equal('deferredChatLog' in meta, false)
  await finish()
  await finish()
  await finish()
  assert.deepEqual(history().map(m => m.content), ['进行中', '甲\n\n---\n乙', '人工补充', '丙'])
  assert.deepEqual(runs.map(r => r.settlement.wakeIds), [[], [first, second], [], [last]])
  assert.deepEqual([first, second, last].map(id => db.getWakeLog(id).status), ['settled', 'settled', 'settled'])
  assert.deepEqual(db.listTopicQueue(topicId), [])
})

test('#302 调度读取墙钟，到点触发一次，同毫秒手动触发只记重复审计，事件顺序与载荷不变', async t => {
  const due = Date.parse('2026-01-02T10:00:00+08:00')
  let wall = due - 1
  const { core, db, topicId, send, events } = fixture(t, { clock: () => due + 60_000 })
  t.mock.method(Date, 'now', () => wall)
  await send('占用话题')
  events.length = 0
  const rule = core.saveSchedule({ target: 'topic', topicId, frequency: 'daily', hour: 10, minute: 0, timezone: 'Asia/Shanghai' })
  assert.equal(rule.nextRunAt, due)
  assert.deepEqual(await core.tickSchedules(), [])
  assert.deepEqual(events, [])
  wall = due
  const [fired] = await core.tickSchedules()
  assert.equal(fired.status, 'triggered')
  assert.equal(fired.schedule.nextRunAt, due + 86_400_000)
  assert.deepEqual(await core.tickSchedules(), [])
  const duplicate = await core.triggerSchedule(rule.id)
  assert.equal(duplicate.status, 'duplicate')
  const wakeKey = `schedule:${rule.id}:${due}`
  assert.deepEqual(events, [
    ['core.wake', { topicId, todoId: '', trigger: 'schedule', scheduleId: rule.id, wakeKey, timestamp: due }],
    ['core.schedule.triggered', { ...fired, timestamp: due }],
    ['core.schedule.triggered', { ...duplicate, timestamp: due }],
  ])
  assert.deepEqual(db.listTopicQueue(topicId).map(q => q.meta.wakeKey), [wakeKey])
  assert.deepEqual(db.listWakeLog().map(w => [w.id, w.status, w.attempts]), [[fired.schedule.lastWakeId, 'pending', 1]])
  assert.deepEqual(db.listScheduleRuns({ scheduleId: rule.id }).map(r => r.result), ['duplicate', 'queued-behind-run'])
})

test('#302 等待额度探测时同一内核跳过重入，其他内核照常触发，关停后不补发', async t => {
  const gate = createDeferredGate()
  const { core, db, topicId, events } = fixture(t, {
    quotaProbe: async () => {
      if (!gate.enteredCount) await gate.enter()
      return { recovered: true }
    },
  })
  const other = fixture(t)
  const due = Date.parse('2026-01-02T10:00:00+08:00')
  const once = { target: 'topic', frequency: 'once', runAtIso: new Date(due).toISOString() }
  const rule = core.saveSchedule({ ...once, topicId, retryAfter: 'quota-recovered' })
  other.core.saveSchedule({ ...once, topicId: other.topicId })
  const chief = db.getAgent(db.getSettings().chiefAgentId)
  const cool = failedAt => {
    for (const cfg of chief.modelConfigs) {
      db.recordConfigCooldown({ agentId: chief.id, configId: cfg.id, category: 'quota_spent', failedAt })
    }
  }
  cool(due)
  const [paused] = await core.tickSchedules(due)
  assert.equal(paused.status, 'quota-wait')
  const retryAt = paused.schedule.retryAt
  cool(retryAt)
  assert.deepEqual(await core.tickSchedules(retryAt - 1), [])
  events.length = 0
  const pending = core.tickSchedules(retryAt)
  try {
    await gate.waitEntered()
    assert.deepEqual(await core.tickSchedules(retryAt), [])
    assert.deepEqual((await other.core.tickSchedules(due)).map(r => r.status), ['triggered'])
    core.beginShutdown()
  } finally {
    gate.release()
  }
  assert.deepEqual(await pending, [])
  assert.deepEqual(db.getSchedule(rule.id), paused.schedule)
  assert.deepEqual(db.listWakeLog(), [])
  assert.deepEqual(events, [])
})
