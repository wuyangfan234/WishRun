// @tier integration @area runtime ops topics todos
// #439 Daily retention of kernel.sqlite: repeated prompts in runs.input, applied settlement_outbox rows and, only after
// those, their receipts (applied_settlements) in infinite-code.sqlite. Real runtime and engine on a temp data dir. Time
// passes by handing tickMaintenance() a later `now`: rows written by real turns need no back-dating.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { settlementReport } from '../src/core/backup-restore.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { iterateRows } from '../src/shared/sqlite-rows.mjs'
import { createDeferredGate, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const DAY = 24 * 60 * 60 * 1000
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const SETTLED = { pending: 0, orphaned: [] }

// Answers every prompt at once, except one with [hold] in it: that one waits for a cancel.
function echoAdapter() {
  const listeners = new Set()
  const held = new Map() // sessionId -> gate
  return {
    id: 'fake-retention-acp',
    held,
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId, text) {
      if (String(text).includes('[hold]')) {
        const gate = createDeferredGate()
        held.set(sessionId, gate)
        await gate.enter()
        held.delete(sessionId)
        return { stopReason: 'cancelled' }
      }
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: '回复' })
      return { stopReason: 'end_turn' }
    },
    async cancel(sessionId) { held.get(sessionId)?.release(); return { ok: true } },
    unconfirmedGatewayStops() { return [] },
    inflightGatewayPrompts() { return [] },
    pendingCancellation() { return null },
    heldStops() { return [] },
    acknowledgeStop() { return { acknowledged: 0 } },
    async close() {},
  }
}

function openRuntime(t, prefix) {
  const { root, defer } = tempDir(t, prefix)
  const adapter = echoAdapter()
  const runtime = createSessionRuntime({ dataDir: join(root, 'data'), adapter, log: quiet })
  defer(() => runtime.close())
  return { runtime, adapter, db: runtime.db }
}

function boot(root, { log = quiet } = {}) {
  const dataDir = join(root, 'data')
  const adapter = echoAdapter()
  let core = null
  const runtime = createSessionRuntime({
    dataDir, adapter, log: quiet, emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  core = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), runtime, log, drainOnStartup: false })
  core.db.updateSettings({ topicAutoArchive: false })
  let open = true
  return {
    dataDir, adapter, runtime, core, db: core.db, o: core.orchestrator,
    close() { if (open) { open = false; core.dispose(); runtime.close() } },
  }
}

const column = (db, sql, ...params) => [...iterateRows(db.prepare(sql), ...params)].map(row => Object.values(row)[0])
const outboxIds = env => column(env.runtime.db, 'SELECT run_id FROM settlement_outbox ORDER BY rowid')
const receiptIds = env => column(env.db.db, 'SELECT run_id FROM applied_settlements ORDER BY rowid')

function addRun(db, { id, session = 's', status = 'completed', input = '', createdAt = 1, endedAt = createdAt }) {
  db.prepare('INSERT INTO runs (id, session_id, status, input, started_at, ended_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, session, status, input, createdAt, endedAt, createdAt)
}
function addMessage(db, content, { session = 's', role = 'user' } = {}) {
  db.prepare('INSERT INTO messages (id, session_id, role, content, timestamp) VALUES (?, ?, ?, ?, 1)').run('m', session, role, content)
}
function addOutbox(db, { id, session = 's', appliedAt }) {
  db.prepare("INSERT INTO settlement_outbox (run_id, session_id, topic_id, terminal_kind, created_at, applied_at) VALUES (?, ?, 'topic-x', 'completed', 1, ?)")
    .run(id, session, appliedAt)
}

// Real turns of one topic, settled in both databases. Returns their run ids, oldest first.
async function talk(env, topicId, contents) {
  const runs = []
  for (const content of contents) {
    const { runId } = await env.o.sendTopicMessage({ topicId, content })
    await waitUntil(() => env.runtime.getOutboxEntry(runId)?.appliedAt && !env.db.getTopic(topicId).running, { label: `${content} settled` })
    runs.push(runId)
  }
  return runs
}

// A merge or completion of a card, settled in both databases by the calls the merge settlement makes.
function settleCard(env, todoId, runId, at) {
  env.runtime.commitExternalOutbox({ runId, todoId, terminalKind: 'merge_completed', createdAt: at })
  env.db.recordAppliedSettlement({ runId, todoId, terminalKind: 'merge_completed', appliedAt: at })
  env.runtime.markOutboxApplied(runId, at)
}

function addCard(env, projectId, title, { phase, archived }) {
  const todo = env.db.createTodo({ projectId, title, phase })
  env.db.db.prepare('UPDATE todos SET archived = ? WHERE id = ?').run(archived ? 1 : 0, todo.id)
  return todo.id
}

test('#439 第 1 步：只清空超过 14 天、已终态且会话里有同文用户消息的 runs.input，messages 一字不动', t => {
  const { runtime, db } = openRuntime(t, 'ic-k439-inputs-')
  const now = 100 * DAY
  const old = now - 14 * DAY - 1
  const cases = [
    // id, expected input after the pass, run, messages of its session
    ['completed', '', {}, [['提示词']]],
    ['failed', '', { status: 'failed' }, [['提示词']]],
    ['stopped', '', { status: 'stopped' }, [['提示词']]],
    ['message-among-others', '', {}, [['别的'], ['提示词'], ['再一条']]],
    ['exactly-14-days', '提示词', { endedAt: now - 14 * DAY }, [['提示词']]],
    ['recent', '提示词', { endedAt: now - DAY }, [['提示词']]],
    ['running', '提示词', { status: 'running' }, [['提示词']]],
    ['queued', '提示词', { status: 'queued' }, [['提示词']]],
    ['interrupted', '提示词', { status: 'interrupted' }, [['提示词']]],
    ['abandoned', '提示词', { status: 'abandoned' }, [['提示词']]],
    ['no-end', '提示词', { endedAt: null }, [['提示词']]],
    ['zero-end', '提示词', { endedAt: 0 }, [['提示词']]],
    ['no-message', '提示词', { status: 'stopped' }, []],
    ['assistant-said-it', '提示词', {}, [['提示词', 'assistant']]],
    ['same-length', '提示词', {}, [['提示辞']]],
    ['longer-message', '提示词', {}, [['提示词 ']]],
  ]
  for (const [id, , run, messages] of cases) {
    addRun(db, { id, session: id, input: '提示词', createdAt: old, ...run })
    for (const [content, role] of messages) addMessage(db, content, { session: id, role })
  }
  const messages = () => [...iterateRows(db.prepare('SELECT * FROM messages ORDER BY seq'))].map(row => ({ ...row }))
  const before = messages()

  assert.equal(runtime.clearOldRunInputs({ olderThanMs: 14 * DAY, now }), 4)
  assert.deepEqual(
    Object.fromEntries([...iterateRows(db.prepare('SELECT id, input FROM runs'))].map(row => [row.id, row.input])),
    Object.fromEntries(cases.map(([id, expected]) => [id, expected])),
  )
  assert.deepEqual(messages(), before)
  assert.equal(runtime.clearOldRunInputs({ olderThanMs: 14 * DAY, now }), 0, 'nothing left for a second pass')
})

test('#439 第 1 步：真实运行时里没开跑就取消的 run 保留原文，跑过的清空', async t => {
  const { runtime, adapter, db } = openRuntime(t, 'ic-k439-cancelled-')
  const { id: sid } = runtime.createSession({ title: '排队取消' })
  const started = runtime.run(sid, '[hold] 先跑的').run_id
  await waitUntil(() => adapter.held.has(sid), { label: 'first run waits' })
  const queued = runtime.run(sid, '还没轮到的原文').run_id
  await runtime.stop(sid)
  await waitUntil(() => !runtime.isRunning(sid), { label: 'both runs over' })
  assert.deepEqual([runtime.getRun(started).status, runtime.getRun(queued).status], ['stopped', 'stopped'])

  assert.equal(runtime.clearOldRunInputs({ olderThanMs: 14 * DAY, now: Date.now() + 15 * DAY }), 1)
  const input = id => db.prepare('SELECT input FROM runs WHERE id = ?').get(id).input
  assert.equal(input(started), '')
  assert.equal(input(queued), '还没轮到的原文')
})

test('#439 第 2 步：只删已结算超过 14 天的 outbox 行，每个会话最近一次 run 的行保留', t => {
  const { runtime, db } = openRuntime(t, 'ic-k439-outbox-')
  const now = 100 * DAY
  const old = now - 14 * DAY - 1
  // Session a: the last run is the latest by created_at, although its row was written first.
  addRun(db, { id: 'a-latest', session: 'a', createdAt: 30 })
  addRun(db, { id: 'a-1', session: 'a', createdAt: 10 })
  addRun(db, { id: 'a-unapplied', session: 'a', createdAt: 20 })
  addRun(db, { id: 'a-14-days', session: 'a', createdAt: 21 })
  // Session b: the same created_at twice, the later row wins, as in persistStopIntentInKernel.
  addRun(db, { id: 'b-1', session: 'b', createdAt: 10 })
  addRun(db, { id: 'b-latest', session: 'b', createdAt: 10 })
  addOutbox(db, { id: 'a-latest', session: 'a', appliedAt: old })
  addOutbox(db, { id: 'a-1', session: 'a', appliedAt: old })
  addOutbox(db, { id: 'a-unapplied', session: 'a', appliedAt: null })
  addOutbox(db, { id: 'a-14-days', session: 'a', appliedAt: now - 14 * DAY })
  addOutbox(db, { id: 'b-1', session: 'b', appliedAt: old })
  addOutbox(db, { id: 'b-latest', session: 'b', appliedAt: old })
  addOutbox(db, { id: 'merge:td-1:abc', session: '', appliedAt: old }) // a merge has no run and no session

  assert.equal(runtime.pruneAppliedOutbox({ olderThanMs: 14 * DAY, now }), 3)
  assert.deepEqual(runtime.listOutboxRunIds().sort(), ['a-14-days', 'a-latest', 'a-unapplied', 'b-latest'])
  assert.equal(runtime.pruneAppliedOutbox({ olderThanMs: 14 * DAY, now }), 0)
})

test('#439 第 3 步：只删超过 30 天、内核库已无该行、非活跃 run、属于已归档终态卡或无卡的回执', t => {
  const { root, defer } = tempDir(t, 'ic-k439-receipts-')
  const env = boot(root)
  defer(() => env.close())
  const project = env.db.createProject({ name: 'k439', displayName: '示例项目' })
  const now = Date.now()
  const old = now - 30 * DAY - 1
  const receipt = (runId, todoId = '', appliedAt = old) => env.db.recordAppliedSettlement({ runId, todoId, terminalKind: 'completed', appliedAt })
  const gone = []
  const kept = []
  for (const phase of ['done', 'closed', 'building', 'review', 'blocked']) {
    for (const archived of [true, false]) {
      const runId = `${phase}-${archived ? 'archived' : 'open'}`
      receipt(runId, addCard(env, project.id, runId, { phase, archived }))
      ;(archived && (phase === 'done' || phase === 'closed') ? gone : kept).push(runId)
    }
  }
  receipt('no-card'); gone.push('no-card')
  receipt('card-row-missing', 'td-missing'); kept.push('card-row-missing')
  receipt('exactly-30-days', '', now - 30 * DAY); kept.push('exactly-30-days')
  receipt('still-in-kernel'); kept.push('still-in-kernel')
  receipt('active-run'); kept.push('active-run')
  env.db.updateTopic(env.db.createTopic({ title: '活跃话题' }).id, { activeRunId: 'active-run' })

  const prune = kernelOutboxRunIds => env.db.pruneAppliedSettlements({ olderThanMs: 30 * DAY, now, kernelOutboxRunIds })
  for (const unknown of [undefined, null, 'still-in-kernel', new Set(['still-in-kernel'])]) {
    assert.throws(() => prune(unknown), TypeError, 'an unreadable list is never taken for an empty one')
  }
  assert.equal(receiptIds(env).length, gone.length + kept.length)

  // More rows than SQLite takes as bound parameters in one statement.
  const manyIds = Array.from({ length: 40_000 }, (_, i) => `run-${i}`)
  assert.equal(prune([...manyIds, 'still-in-kernel']), gone.length)
  assert.deepEqual(receiptIds(env).sort(), kept.sort())
  assert.equal(prune(['still-in-kernel']), 0)
})

test('#439 分批：每次最多 5 批，余下的留给下一次；中途出错照抛，已完成的批次保留', t => {
  const { root, defer } = tempDir(t, 'ic-k439-batches-')
  const env = boot(root)
  defer(() => env.close())
  const db = env.runtime.db
  for (let i = 0; i < 13; i += 1) {
    addRun(db, { id: `r${i}`, input: `提示词 ${i}`, createdAt: i + 1 })
    addMessage(db, `提示词 ${i}`)
    addOutbox(db, { id: `r${i}`, appliedAt: 1 })
    env.db.recordAppliedSettlement({ runId: `r${i}`, appliedAt: 1 })
  }
  const age = { olderThanMs: DAY, now: 10 * DAY, batchLimit: 2 }
  assert.deepEqual([1, 2, 3].map(() => env.runtime.clearOldRunInputs(age)), [10, 3, 0])

  db.exec("CREATE TRIGGER k439_stuck BEFORE DELETE ON settlement_outbox WHEN OLD.run_id = 'r5' BEGIN SELECT RAISE(ABORT, 'disk trouble'); END")
  assert.throws(() => env.runtime.pruneAppliedOutbox(age), /disk trouble/)
  assert.deepEqual(outboxIds(env), ['r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12'], 'the failed batch is rolled back as a whole')
  db.exec('DROP TRIGGER k439_stuck')
  assert.deepEqual([1, 2].map(() => env.runtime.pruneAppliedOutbox(age)), [8, 0], 'r12 is the latest run')

  const receipts = { ...age, kernelOutboxRunIds: env.runtime.listOutboxRunIds() }
  assert.deepEqual([1, 2, 3].map(() => env.db.pruneAppliedSettlements(receipts)), [10, 2, 0])
  assert.deepEqual(receiptIds(env), ['r12'])
})

test('#439 每日维护：三步依次清理，恢复检查 0 未结算 0 孤儿，再跑为 0；空闲 40 天的话题点停止再重启也不多出未结算行', async t => {
  const { root, defer } = tempDir(t, 'ic-k439-daily-')
  const lines = []
  const env = boot(root, { log: { ...quiet, info: (...args) => lines.push(args), warn: (...args) => lines.push(args) } })
  defer(() => env.close())
  await env.core.startupRecovery
  const topicId = env.db.createTopic({ title: '空闲话题' }).id
  const [first, second, latest] = await talk(env, topicId, ['第一条', '第二条', '第三条'])
  const project = env.db.createProject({ name: 'k439', displayName: '示例项目' })
  const start = Date.now()
  settleCard(env, addCard(env, project.id, '已归档', { phase: 'done', archived: true }), 'merge:archived', start)
  settleCard(env, addCard(env, project.id, '还在做', { phase: 'review', archived: false }), 'merge:open', start)
  const chat = env.db.listTopicMessages(topicId).messages.map(m => [m.role, m.content])
  const history = env.runtime.messages(topicSession(env, topicId))

  const early = await env.o.tickMaintenance(start + 13 * DAY)
  assert.deepEqual(early.kernelRetention, { runInputsCleared: 0, outboxDeleted: 0, outboxKept: 5, receiptsDeleted: 0 })

  // Between 14 and 30 days only the kernel side goes.
  const kernelOnly = await env.o.tickMaintenance(start + 20 * DAY)
  assert.deepEqual(kernelOnly.kernelRetention, { runInputsCleared: 3, outboxDeleted: 4, outboxKept: 1, receiptsDeleted: 0 })
  assert.deepEqual(outboxIds(env), [latest])
  assert.deepEqual(receiptIds(env), [first, second, latest, 'merge:archived', 'merge:open'])
  assert.deepEqual(settlementReport(env.dataDir), SETTLED)

  lines.length = 0
  const full = await env.o.tickMaintenance(start + 40 * DAY)
  assert.deepEqual(full.kernelRetention, { runInputsCleared: 0, outboxDeleted: 0, outboxKept: 1, receiptsDeleted: 3 })
  assert.deepEqual(receiptIds(env), [latest, 'merge:open'])
  assert.deepEqual(settlementReport(env.dataDir), SETTLED)
  assert.deepEqual(env.db.getKv('maintenance.daily').kernelRetention, full.kernelRetention)
  assert.deepEqual(lines.filter(([text]) => text.includes('kernel retention')), [['[core] kernel retention', full.kernelRetention]], 'one line per pass')

  const again = await env.o.tickMaintenance(start + 41 * DAY)
  assert.deepEqual(again.kernelRetention, { runInputsCleared: 0, outboxDeleted: 0, outboxKept: 1, receiptsDeleted: 0 })
  assert.deepEqual(env.db.listTopicMessages(topicId).messages.map(m => [m.role, m.content]), chat)
  assert.deepEqual(env.runtime.messages(topicSession(env, topicId)), history)

  // The user presses stop on the idle topic: the runtime falls back to its latest run.
  assert.equal((await env.core.dispatchRpc('stop-topic-run', { topicId })).ok, true)
  assert.equal(env.runtime.getRun(latest).stopIntent, true, 'the stop did reach the old run')
  assert.deepEqual(env.runtime.listPendingOutbox(), [])
  assert.deepEqual(settlementReport(env.dataDir), SETTLED)
  env.close()

  const restarted = boot(root)
  defer(() => restarted.close())
  const recovery = await restarted.core.startupRecovery
  assert.deepEqual(recovery.outboxReplayed, [])
  assert.deepEqual(restarted.db.listTopicMessages(topicId).messages.map(m => [m.role, m.content]), chat, 'nothing is replayed into the topic')
  assert.deepEqual(settlementReport(restarted.dataDir), SETTLED)
  await talk(restarted, topicId, ['第四条'])
  assert.deepEqual(settlementReport(restarted.dataDir), SETTLED)
})

test('#439 每日维护端到端：内核 outbox 清空后（剩余 0 行），对应的已归档卡回执在同一次维护里删除', async t => {
  const { root, defer } = tempDir(t, 'ic-k439-empty-')
  const env = boot(root)
  defer(() => env.close())
  await env.core.startupRecovery
  const project = env.db.createProject({ name: 'k439', displayName: '示例项目' })
  const now = Date.now()
  settleCard(env, addCard(env, project.id, '已归档', { phase: 'done', archived: true }), 'merge:only', now - 40 * DAY)

  const { kernelRetention } = await env.o.tickMaintenance(now)
  assert.deepEqual(kernelRetention, { runInputsCleared: 0, outboxDeleted: 1, outboxKept: 0, receiptsDeleted: 1 }, 'an empty list is a success, not a failure of the kernel side')
  assert.deepEqual(env.runtime.listOutboxRunIds(), [])
  assert.deepEqual(receiptIds(env), [])
  assert.deepEqual(settlementReport(env.dataDir), SETTLED)
})

test('#439 每日维护端到端：outbox 还有剩余时，只删已清掉的 run 的回执，仍在内核库的 run 回执保留', async t => {
  const { root, defer } = tempDir(t, 'ic-k439-mixed-')
  const env = boot(root)
  defer(() => env.close())
  await env.core.startupRecovery
  const project = env.db.createProject({ name: 'k439', displayName: '示例项目' })
  const now = Date.now()
  const old = now - 40 * DAY
  const archived = title => addCard(env, project.id, title, { phase: 'done', archived: true })
  // Two runs of one card session, both long settled: the older one goes, the latest one keeps its outbox row.
  addRun(env.runtime.db, { id: 'build-1', session: 'card', createdAt: old })
  addRun(env.runtime.db, { id: 'build-latest', session: 'card', createdAt: old + 1 })
  const card = archived('两次构建')
  settleCard(env, card, 'build-1', old)
  settleCard(env, card, 'build-latest', old)
  // The receipt is old, but the kernel stamped its row only 13 days ago.
  settleCard(env, archived('补盖时间戳'), 'merge:stamped-late', old)
  env.runtime.db.prepare("UPDATE settlement_outbox SET applied_at = ? WHERE run_id = 'merge:stamped-late'").run(now - 13 * DAY)

  const { kernelRetention } = await env.o.tickMaintenance(now)
  assert.deepEqual(kernelRetention, { runInputsCleared: 0, outboxDeleted: 1, outboxKept: 2, receiptsDeleted: 1 })
  assert.deepEqual(outboxIds(env), ['build-latest', 'merge:stamped-late'])
  assert.deepEqual(receiptIds(env), ['build-latest', 'merge:stamped-late'])
  assert.deepEqual(settlementReport(env.dataDir), SETTLED)
})

function topicSession(env, topicId) {
  return env.db.getTopic(topicId).sessionId
}

test('#439 失败矩阵：内核侧任一步失败或读不到剩余 outbox，回执一行不删，其他维护步骤照常；故障排除后下次补齐', async t => {
  const faults = {
    runInputsCleared: {
      break: env => env.runtime.db.exec("CREATE TRIGGER k439_fault BEFORE UPDATE OF input ON runs BEGIN SELECT RAISE(ABORT, 'step 1 broken'); END"),
      heal: env => env.runtime.db.exec('DROP TRIGGER k439_fault'),
      report: { outboxDeleted: 2, receiptsSkipped: 'kernel-side-failed', errors: { runInputsCleared: 'step 1 broken' } },
      next: { runInputsCleared: 3, outboxDeleted: 0, outboxKept: 1, receiptsDeleted: 2 },
    },
    outboxDeleted: {
      break: env => env.runtime.db.exec("CREATE TRIGGER k439_fault BEFORE DELETE ON settlement_outbox BEGIN SELECT RAISE(ABORT, 'step 2 broken'); END"),
      heal: env => env.runtime.db.exec('DROP TRIGGER k439_fault'),
      report: { runInputsCleared: 3, receiptsSkipped: 'kernel-side-failed', errors: { outboxDeleted: 'step 2 broken' } },
      next: { runInputsCleared: 0, outboxDeleted: 2, outboxKept: 1, receiptsDeleted: 2 },
    },
    outboxKept: {
      break: (env, t) => t.mock.method(env.runtime, 'listOutboxRunIds', () => { throw new Error('list unreadable') }),
      heal: (env, t) => t.mock.restoreAll(),
      report: { runInputsCleared: 3, outboxDeleted: 2, receiptsSkipped: 'kernel-side-failed', errors: { outboxKept: 'list unreadable' } },
      next: { runInputsCleared: 0, outboxDeleted: 0, outboxKept: 1, receiptsDeleted: 2 },
    },
    receiptsDeleted: {
      break: env => env.db.db.exec("CREATE TRIGGER k439_fault BEFORE DELETE ON applied_settlements BEGIN SELECT RAISE(ABORT, 'step 3 broken'); END"),
      heal: env => env.db.db.exec('DROP TRIGGER k439_fault'),
      report: { runInputsCleared: 3, outboxDeleted: 2, outboxKept: 1, errors: { receiptsDeleted: 'step 3 broken' } },
      next: { runInputsCleared: 0, outboxDeleted: 0, outboxKept: 1, receiptsDeleted: 2 },
    },
  }
  for (const [name, fault] of Object.entries(faults)) {
    await t.test(name, async t => {
      const { root, defer } = tempDir(t, 'ic-k439-fault-')
      const env = boot(root)
      defer(() => env.close())
      await env.core.startupRecovery
      const runs = await talk(env, env.db.createTopic({ title: '故障' }).id, ['一', '二', '三'])
      const start = Date.now()

      fault.break(env, t)
      const failed = await env.o.tickMaintenance(start + 40 * DAY)
      assert.equal(failed.ran, true)
      assert.deepEqual(failed.kernelRetention, fault.report)
      assert.deepEqual(receiptIds(env), runs, 'no receipt is gone')
      assert.deepEqual(settlementReport(env.dataDir), SETTLED)
      assert.ok(Number.isInteger(failed.retention.wakeDeleted) && !failed.memoryGovernance.error && failed.hygiene.totals, 'the other steps ran')

      fault.heal(env, t)
      assert.deepEqual((await env.o.tickMaintenance(start + 41 * DAY)).kernelRetention, fault.next)
      assert.deepEqual(receiptIds(env), [runs[2]])
      assert.deepEqual(settlementReport(env.dataDir), SETTLED)
    })
  }
})
