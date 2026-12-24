// @tier integration @area todos cards merge
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { createDeferredGate, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const appliedAt = 1_800_000_000_000
const timestamp = appliedAt + 100

function fixture(t, clock = () => appliedAt) {
  const { root, defer } = tempDir(t, 'ic-k303-')
  const pending = new Map()
  const steps = []
  const events = []
  const runtime = {
    listPendingOutbox({ todoId, topicId, sessionId } = {}) {
      return [...pending.values()].filter(row => (!todoId || row.todoId === todoId)
        && (!topicId || row.topicId === topicId) && (!sessionId || row.sessionId === sessionId))
    },
    getOutboxEntry: id => pending.get(id),
    markOutboxApplied(runId, at) {
      // 从另一条连接观察提交，避免把事务内可见的写入误认成已经提交。
      const committed = reader.prepare('SELECT applied_at FROM applied_settlements WHERE run_id = ?').get(runId)
      steps.push(['stamp', runId, at, committed?.applied_at, db.listPendingWorkJournal().length])
      pending.delete(runId)
    },
    createSession: () => ({ id: 'builder-session' }),
    run(_sessionId, _prompt, { settlement }) {
      steps.push(['dispatch', settlement.todoId])
      return { run_id: 'downstream-build' }
    },
  }
  t.mock.method(Date, 'now', () => timestamp)
  const core = createOrchestrator({
    dataDir: root, workspaceDir: root, runtime, clock, log: {},
    startupRecovery: false, drainOnStartup: false,
    emitEvent(type, payload) {
      steps.push(type)
      events.push([type, payload])
    },
  })
  defer(() => core.dispose())
  const { db } = core
  const reader = new DatabaseSync(db.dbPath, { readOnly: true })
  defer(() => reader.close())
  const { id: projectId } = db.createProject({ name: '回放' })
  const { id: topicId } = db.createTopic({ projectId, title: '跟进', autopilot: false, sessionId: 'chief-session' })
  return { core, db, projectId, topicId, runtime, pending, steps, events }
}

test('#303 合入结算回滚无事件，重放先提交和回写，再广播解锁与摘要、唤醒和出队', async t => {
  const { core, db, projectId, topicId, pending, steps, events } = fixture(t)
  const todo = db.createTodo({ projectId, topicId, title: '上游', phase: 'merging', worktreePath: 'wt', branchName: 'feature' })
  const child = db.createTodo({ projectId, title: '下游', phase: 'queued', dependsOn: [todo.id] })
  db.enqueueTodoBuild({ todoId: child.id, projectId })
  const merge = {
    ok: true, outcome: 'merged', baseBranch: 'main', branchName: 'feature', branchHead: 'a'.repeat(40),
    mergeCommitSha: 'b'.repeat(40), worktreeRemoved: true, branchDeleted: true,
  }
  const runId = `merge:${todo.id}:${merge.mergeCommitSha}`
  const mergedSkills = ['example']
  const row = {
    todoId: todo.id, runId, terminalKind: 'merge_completed',
    payload: { ...merge, stage: 'merge', outcome: 'completed', autoMerged: true, mergedSkills, skillsLine: '已合入技能 example' },
  }
  pending.set(runId, row)
  db.db.exec(`CREATE TRIGGER reject_merge BEFORE INSERT ON applied_settlements
    BEGIN SELECT RAISE(ABORT, 'database is locked'); END`)
  const flush = () => core.flushPendingTodoOutbox({ todoId: todo.id })
  assert.deepEqual((await flush()).deferred, [{ runId, todoId: todo.id, stage: 'merge', error: 'database is locked' }])
  assert.deepEqual(steps, [])
  assert.deepEqual(db.getTodo(todo.id), todo)
  assert.deepEqual(db.getTodo(child.id), child)
  assert.equal(db.getAppliedSettlement(runId), null)
  assert.deepEqual(db.listPendingWorkJournal(), [])
  assert.deepEqual(db.listCards({ todoId: todo.id }).cards, [])

  db.db.exec('DROP TRIGGER reject_merge')
  assert.deepEqual((await flush()).applied, [{ runId, todoId: todo.id, stage: 'merge', terminalKind: 'merge_completed' }])
  const done = db.getTodo(todo.id)
  assert.equal(done.phase, 'done')
  assert.equal(done.worktreePath, '')
  assert.deepEqual(done.timeline.slice(-2), [
    { at: appliedAt, event: '已合入 main（bbbbbbbb）（已自动清理工作树与分支）' },
    { at: appliedAt, event: row.payload.skillsLine },
  ])
  assert.deepEqual(steps, [
    ['stamp', runId, appliedAt, appliedAt, 1],
    'core.todo.unblocked', 'core.card.created', 'core.todo.merged', 'core.wake',
    'core.memory.injection', ['dispatch', child.id], 'core.todo.activity', 'core.todo.build.started',
  ])
  const unlocked = { ...child, timeline: [...child.timeline, { at: timestamp, event: `前置任务 #${todo.number} 已完成，全部依赖已解锁` }] }
  assert.deepEqual(events[0][1], { todo: unlocked, unlockedBy: todo.id, timestamp })
  assert.equal(events[1][1].trigger, 'auto_merged_summary')
  assert.deepEqual(events[2][1], { todo: done, merge, mergedSkills, timestamp })
  assert.deepEqual(events[3][1], { topicId, todoId: todo.id, trigger: 'merged', phase: 'done', timestamp })
  assert.equal(db.getTodo(child.id).phase, 'building')
  steps.length = 0
  pending.set(runId, row)
  assert.deepEqual((await flush()).applied, [])
  assert.deepEqual(steps, [['stamp', runId, appliedAt, appliedAt, 0]])
  assert.equal(db.listWorkJournal({ todoId: todo.id }).length, 1)
  assert.equal(db.listCards({ todoId: todo.id, kind: 'note' }).cards.length, 1)
})

test('#303 归属冲突保持待处理，合入失败保留工作树和原错误，重复回放不解锁', async t => {
  const { core, db, projectId, topicId, pending, steps, events } = fixture(t)
  const todo = db.createTodo({ projectId, topicId, title: '冲突', phase: 'merging', worktreePath: 'wt' })
  const child = db.createTodo({ projectId, title: '仍被阻塞', dependsOn: [todo.id] })
  const runId = `merge-fail:${todo.id}:op`
  const error = '合并分支失败（conflict）'
  const payload = { todoId: 'other', error, errorCode: 'conflict', baseDrift: { available: true, behind: 1 } }
  const row = { runId, todoId: todo.id, terminalKind: 'merge_failed', payload }
  pending.set(runId, row)
  const flush = () => core.flushPendingTodoOutbox({ todoId: todo.id })
  const conflict = {
    runId, sessionId: '', todoId: todo.id, stage: 'merge', reason: 'todo_id_mismatch',
    candidateTodoIds: [todo.id, 'other'], detectedAt: appliedAt,
  }
  assert.deepEqual((await flush()).conflicts, [conflict])
  assert.deepEqual(core.getTodoRunStatus(runId).conflict, conflict)
  assert.deepEqual(steps, [])
  payload.todoId = todo.id
  const results = await Promise.all([flush(), flush()])
  assert.equal(results.flatMap(r => r.applied).length, 1)
  const failed = db.getTodo(todo.id)
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.lastError, error)
  assert.equal(failed.worktreePath, todo.worktreePath)
  // #350: the entry also names its kind and the error, so the desk can open a card for the failed merge.
  assert.deepEqual(failed.timeline.at(-1), { at: appliedAt, kind: 'merge.failed', error, event: `合入失败：${error}` })
  assert.deepEqual(events, [
    ['core.todo.merge.failed', { todo: failed, error, errorCode: 'conflict', timestamp }],
    ['core.wake', { topicId, todoId: todo.id, trigger: 'merge_failed', phase: 'failed', timestamp }],
  ])
  assert.equal(core.getTodoRunStatus(runId).conflict, null)
  assert.deepEqual(db.getTodo(child.id), child)
  assert.deepEqual(db.listWorkJournal({ todoId: todo.id }), [])
})

test('#303 非 Git 完成等运行库落盘后才写验收与流水，沿用同一操作标识', async t => {
  const { core, db, projectId, runtime, pending, events, steps } = fixture(t)
  const todo = db.createTodo({ projectId, title: '非代码交付', kind: 'content', phase: 'review' })
  const acceptanceResults = [{ text: '已验收', passed: true }]
  runtime.commitExternalOutbox = row => {
    pending.set(row.runId, { ...row, buffered: true })
    return { buffered: true }
  }
  const result = await core.mergeBuild({ todoId: todo.id, acceptanceResults, caller: 'user' })
  assert.deepEqual(result, { ok: true, deferred: true, settlementPending: true, todo })
  const [row] = pending.values()
  assert.match(row.runId, new RegExp(`^merge-complete:${todo.id}:[0-9a-f]{12}$`))
  assert.equal(row.terminalKind, 'complete_completed')
  assert.equal((await core.flushPendingTodoOutbox()).deferred.length, 1)
  assert.deepEqual(steps, [])
  assert.deepEqual(db.getTodo(todo.id), todo)
  assert.equal(db.getAppliedSettlement(row.runId), null)
  row.buffered = false
  await core.flushPendingTodoOutbox()
  const done = db.getTodo(todo.id)
  assert.equal(done.phase, 'done')
  assert.deepEqual(done.acceptance, acceptanceResults)
  assert.deepEqual(steps, [['stamp', row.runId, appliedAt, appliedAt, 1], 'core.todo.completed'])
  assert.deepEqual(events[0][1], { todo: done, timestamp })
  assert.deepEqual(db.listWorkJournal({ todoId: todo.id }).map(r => [r.eventKind, r.actor]), [['completed', 'user']])
})

test('#303 已完成回合迟到的停止意图只补暂停和自动提醒清理，保留原回执时间与人工队列', async t => {
  let now = appliedAt
  const { core, db, topicId, pending, steps } = fixture(t, () => now)
  const runId = 'late-stop'
  const sessionId = 'chief-session'
  const row = { topicId, runId, sessionId, terminalKind: 'completed', payload: { reply: '原回复' } }
  pending.set(runId, row)
  const flush = () => core.flushPendingTopicOutbox({ topicId })
  await flush()
  const first = db.getAppliedSettlement(runId)
  now += 1000
  const human = db.enqueueTopicMessage(topicId, '人工消息')
  db.enqueueTopicMessage(topicId, '自动提醒', { automatedWake: true })
  row.payload.stopIntent = true
  pending.set(runId, row)
  assert.deepEqual((await flush()).applied, [{ runId, topicId, terminalKind: 'completed' }])
  pending.set(runId, row)
  assert.deepEqual((await flush()).applied, [])
  assert.deepEqual(db.getAppliedSettlement(runId), {
    ...first, result: { ...first.result, stopIntentApplied: true, queuePaused: true, remainingQueueCount: 1 },
  })
  assert.deepEqual(db.listTopicQueue(topicId), [human])
  assert.equal(db.getTopic(topicId).queuePaused, true)
  assert.deepEqual(db.listTopicMessages(topicId).messages.map(m => m.content), ['原回复'])
  const stamp = ['stamp', runId, appliedAt, appliedAt, 0]
  assert.deepEqual(steps, [stamp, 'core.topic.message', 'core.topic.run.completed', stamp, stamp])
})

test('#303 未确认停止时并发回放共用一个监听，确认后只回写和广播一次', async t => {
  const { core, db, topicId, runtime, pending, steps } = fixture(t)
  const sessionId = 'chief-session'
  const runId = 'held-stop'
  const gate = createDeferredGate()
  const confirmed = gate.enter()
  runtime.pendingCancellation = sid => sid === sessionId && !gate.isOpen ? confirmed : null
  pending.set(runId, { runId, sessionId, topicId, terminalKind: 'stopped', payload: { stopIntent: true } })
  try {
    const flush = () => core.flushPendingTopicOutbox({ topicId })
    await Promise.all([flush(), flush()])
    assert.equal(db.getAppliedSettlement(runId), null)
    assert.deepEqual(steps, [])
  } finally {
    gate.release()
  }
  await waitUntil(() => !pending.has(runId), { label: '停止确认后回写运行库' })
  assert.deepEqual(steps, [['stamp', runId, appliedAt, appliedAt, 0], 'core.topic.run.stopped'])
})
