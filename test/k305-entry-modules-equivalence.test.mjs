// @tier integration @area todos ops
// #305 Startup recovery, the #64 autonomy loops and the #59 daily maintenance moved out of the orchestrator. These
// cases use only the public engine surface (createCoreEngine, startupRecovery, tickAutonomy, tickWatchdog,
// tickMaintenance, getDiagnostics and RPCs), so the same file runs unchanged against the pre-split orchestrator
// (base a4315741) to show that boot reports, card and topic writes, events, loop results and maintenance records
// did not change. The injected timers are checked at the factory level in k305-entry-timers.test.mjs, which imports
// the new modules and so cannot run against the base.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCoreEngine } from '../src/core/index.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const MIN = 60 * 1000
// The kernel clock is fixed; database stamps use real time, which stays well before it.
const T0 = 1_900_000_000_000

// In-memory runtime shared across "restarts": every run stays running until the test says otherwise.
function makeRuntime(clockRef) {
  let seq = 0
  return {
    sessions: new Map(),
    runs: [],
    active: new Set(),
    createSession({ title, agent, cwd }) {
      seq += 1
      const id = `sess-${seq}`
      this.sessions.set(id, { id, title, agent, cwd, is_running: true, last_activity_at: clockRef.now, open_tools: 0 })
      return this.sessions.get(id)
    },
    getSession(id) { return this.sessions.get(id) || null },
    isRunning(id) { return this.active.has(id) },
    setSessionModelConfig() {},
    run(id, prompt) {
      seq += 1
      const runId = `run-${seq}`
      this.runs.push({ sessionId: id, prompt: String(prompt), runId })
      this.active.add(id)
      return { status: 'accepted', session_id: id, run_id: runId }
    },
    async stop(id) {
      this.active.delete(id)
      return { ok: true, stopped: true }
    },
    messages() { return { messages: [] } },
  }
}

function fixture(t) {
  const { root } = tempDir(t, 'ic-k305-')
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  mkdirSync(workspaceDir, { recursive: true })
  const clockRef = { now: T0 }
  const runtime = makeRuntime(clockRef)
  const events = []
  let engine = null
  const ctx = {
    root, dataDir, clockRef, runtime, events,
    get engine() { return engine },
    get db() { return engine.db },
    get o() { return engine.orchestrator },
    open(opts = {}) {
      engine = createCoreEngine({
        dataDir, workspaceDir, runtime, log: quiet, clock: () => clockRef.now,
        emitEvent: (type, payload) => events.push([type, payload]),
        ...opts,
      })
      return engine
    },
    restart(opts = {}) {
      engine.dispose()
      events.length = 0
      return ctx.open(opts)
    },
  }
  t.after(() => { try { engine?.dispose() } catch {} })
  return ctx
}

async function seedProject(ctx) {
  const { project } = await ctx.engine.dispatchRpc('add-project', { name: 'k305', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  const topic = ctx.db.createTopic({ title: 'k305 总管话题', autopilot: true, projectId: project.id })
  const card = async title => (await ctx.o.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'research', spec: title })).todo
  return { project, topic, card }
}

const lastTimeline = (todo, n = 1) => (todo?.timeline || []).slice(-n).map(e => ({ ...e }))
const kindsOf = (todo, kind) => (todo?.timeline || []).filter(e => e && e.kind === kind)

test('#305 启动对账：卡片中断、排队补行、话题复位、自主循环启动对账与排空，报告、落库和事件与拆分前一致', async t => {
  const ctx = fixture(t)
  ctx.open({ startupRecovery: false, drainOnStartup: false })
  const { topic, card } = await seedProject(ctx)
  const a = await card('构建中')
  const b = await card('审查中')
  const c = await card('合入中')
  const d = await card('排队缺行')
  const f = await card('上次重启中断')
  ctx.db.updateTodo(a.id, { phase: 'building', sessionId: 'sess-a' })
  ctx.db.updateTodo(b.id, { phase: 'reviewing', reviewSessionId: 'sess-b' })
  ctx.db.updateTodo(c.id, { phase: 'merging', branchName: 'infinite-code/k305-c' })
  ctx.db.updateTodo(d.id, { phase: 'queued' })
  ctx.db.removeTodoFromQueue(d.id)
  const restartError = '内核重启，运行已中断（中断于构建阶段）'
  ctx.db.updateTodo(f.id, {
    phase: 'failed',
    lastError: restartError,
    timeline: [...ctx.db.getTodo(f.id).timeline, { at: T0 - MIN, event: '上次中断', kind: 'run.failed', error: restartError, errorCode: 'KERNEL_RESTART_INTERRUPTED', interruptedPhase: 'building' }],
  })
  ctx.db.updateTopic(topic.id, { running: true, activeRunId: 'run-old' })
  const wake = ctx.db.appendWakeLog({ topicId: topic.id, todoId: a.id, trigger: 'build_failed', status: 'delivered', wakeKey: 'k305:delivered', phase: 'building', at: T0 })

  ctx.restart()
  const report = await ctx.o.startupRecovery
  const title = id => ctx.db.getTodo(id)?.title
  assert.deepEqual({
    ...report,
    // Cards stamped in the same millisecond come back in id order, so compare the set; the events follow the report.
    interrupted: report.interrupted.map(x => ({ ...x, todoId: title(x.todoId), number: typeof x.number }))
      .sort((x, y) => x.fromPhase.localeCompare(y.fromPhase)),
    requeued: report.requeued.map(title),
    topicsReset: report.topicsReset.map(x => ({ ...x, topicId: x.topicId === topic.id })),
  }, {
    at: T0,
    interrupted: [
      { todoId: '构建中', number: 'number', fromPhase: 'building', toPhase: 'failed', worktreePath: '' },
      { todoId: '合入中', number: 'number', fromPhase: 'merging', toPhase: 'failed', worktreePath: '' },
      { todoId: '审查中', number: 'number', fromPhase: 'reviewing', toPhase: 'failed', worktreePath: '' },
    ],
    requeued: ['排队缺行'],
    errors: [],
    outboxReplayed: [],
    todoOutboxReplayed: [],
    outboxConflicts: [],
    topicsReset: [{ topicId: true, wasRunning: true, previousRunId: 'run-old', pendingQueue: 0 }],
    cardsBackfilled: [], // #346
    autonomy: { wakesRequeued: 1, resumesScheduled: 3, resumeLimitReached: 0 },
    drained: 1,
  })

  // Interrupted cards: phase, error and the exact timeline lines.
  const ra = ctx.db.getTodo(a.id)
  assert.equal(ra.phase, 'failed')
  assert.equal(ra.lastError, '内核重启，运行已中断（中断于构建阶段）')
  assert.deepEqual(lastTimeline(ra), [{
    at: T0, event: '内核重启，运行已中断：构建未完成，卡片已退回失败（建议处置：在卡片点「继续重跑」或「全新重跑」；合入中断的先核对 base 分支再 retry_merge）',
    kind: 'run.failed', error: '内核重启，运行已中断（中断于构建阶段）', errorCode: 'KERNEL_RESTART_INTERRUPTED',
    remedy: '在卡片点「继续重跑」或「全新重跑」；合入中断的先核对 base 分支再 retry_merge', matchedRuleId: 'K_KERNEL_RESTART_INTERRUPTED', interruptedPhase: 'building',
  }])
  assert.equal(ctx.db.getTodo(b.id).lastError, '内核重启，运行已中断（中断于独立审查阶段）')
  const rc = ctx.db.getTodo(c.id)
  assert.equal(rc.lastError, '内核重启，运行已中断（中断于合入主分支阶段）')
  assert.deepEqual(lastTimeline(rc, 2).map(e => e.event), [
    '工作树与分支已保留，未删除：infinite-code/k305-c',
    '合入在途被中断：主仓可能残留未完成的合并或已产生合并提交，重试合入前请先核对 base 分支',
  ])
  // The queued card lost its row: re-enqueued with one timeline line, then drained into a build.
  const rd = ctx.db.getTodo(d.id)
  assert.ok(rd.timeline.some(e => e.event === '内核重启对账：排队卡缺少队列记录，已重新入队'))
  assert.equal(rd.phase, 'building')
  assert.equal(ctx.runtime.runs.length, 1)
  // The topic is writable again and says so once.
  const rt = ctx.db.getTopic(topic.id)
  assert.equal(rt.running, false)
  assert.equal(rt.activeRunId, '')
  const sys = ctx.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'system')
  assert.equal(sys.length, 1)
  assert.equal(sys[0].content, '上次运行已随内核中断（未正常收尾），话题已恢复为可发送状态。')
  assert.deepEqual(sys[0].meta, { kind: 'run_interrupted', reason: 'kernel_restart', previousRunId: 'run-old', pendingQueue: 0, stopUnconfirmed: false })
  // Autonomy boot pass: the delivered wake is pending again.
  assert.equal(ctx.db.getWakeLog(wake.id).status, 'pending')

  // Events: the three interruptions in report order, then the drained build.
  const interruptedEvents = ctx.events.filter(([type]) => type === 'core.todo.interrupted')
    .map(([, p]) => [p.todo.id, p.previousPhase, p.errorCode, p.todo.phase])
  assert.deepEqual(interruptedEvents, report.interrupted.map(x => [x.todoId, x.fromPhase, 'KERNEL_RESTART_INTERRUPTED', 'failed']))
  const firstNonBoot = ctx.events.findIndex(([type]) => type !== 'core.todo.interrupted')
  assert.equal(firstNonBoot, 3, 'boot interruptions are emitted before anything the drain does')

  // Diagnostics read the same boot report and the scheduled resumes.
  const diag = await ctx.o.getDiagnostics()
  assert.deepEqual(diag.startupRecovery, {
    at: T0, interrupted: 3, requeued: 1, topicsReset: 1, outboxReplayed: 0, todoOutboxReplayed: 0,
    outboxConflicts: 0, cardsBackfilled: 0, cardsTruncated: 0, errors: 0, // #346
    autonomy: { wakesRequeued: 1, resumesScheduled: 3, resumeLimitReached: 0 },
  })
  // Restart resumes: the two cards interrupted now are due one base later, the earlier one at once; never the merge.
  assert.deepEqual(diag.autonomy.loops.restartResume.scheduled.map(x => [x.title, x.attempt, x.dueAt, x.remaining]).sort(), [
    ['上次重启中断', 1, T0, 3],
    ['审查中', 1, T0 + MIN, 3],
    ['构建中', 1, T0 + MIN, 3],
  ].sort())
})

test('#305 自主循环：设置归一、主开关、重入保护，以及重启续跑在退避到期后的一次 tick 结果与拆分前一致', async t => {
  const ctx = fixture(t)
  ctx.open({ startupRecovery: false, drainOnStartup: false })
  // Settings: unknown keys dropped, limits clamped, switches coerced.
  assert.deepEqual(ctx.o.saveAutonomy({ wakeMaxAttempts: 99, gateResweepMs: 1, healReopen: 0, bogus: 1 }), {
    enabled: true, wakeLedger: true, gateResweep: true, stallResweep: true, healReopen: false, restartResume: true, detachedLaunch: true,
    wakeResendMs: 120000, wakeMaxAttempts: 10, gateResweepMs: MIN, gateResweepMax: 2, stallResweepMs: 10 * MIN, stallResweepMax: 2,
    healReopenMax: 2, healReopenCooldownMs: 5 * MIN, restartResumeMax: 3, restartResumeBaseMs: MIN, restartResumeWindowMs: 24 * 60 * MIN,
  })
  assert.deepEqual(await ctx.engine.dispatchRpc('get-autonomy-settings', {}), { autonomy: ctx.o.getAutonomy() })
  // Not launch-capable (drainOnStartup=false): no loop runs.
  assert.deepEqual(await ctx.o.tickAutonomy(T0), { ran: false })
  ctx.o.saveAutonomy({ healReopen: true, gateResweepMs: 10 * MIN, wakeMaxAttempts: 3 })

  const { card } = await seedProject(ctx)
  const a = await card('续跑卡')
  ctx.db.updateTodo(a.id, { phase: 'building', sessionId: 'sess-a' })
  ctx.restart({ startupRecovery: true, drainOnStartup: true })
  const report = await ctx.o.startupRecovery
  assert.deepEqual(report.autonomy, { wakesRequeued: 0, resumesScheduled: 1, resumeLimitReached: 0 })

  // Before the backoff (1 × restartResumeBaseMs after the interruption) nothing starts.
  const early = await ctx.o.tickAutonomy(T0 + 30 * 1000)
  assert.deepEqual(early, {
    ran: true,
    restartResume: { resumed: 0, scheduled: 1 },
    healReopen: { reopened: 0, pending: 0 },
    detachedLaunch: { started: 0, waiting: 0 },
    wakeLedger: { resent: 0, settled: 0, dropped: 0 },
    gateResweep: { sent: 0 },
    stallResweep: { sent: 0 },
  })
  assert.equal(ctx.runtime.runs.length, 0)

  // Re-entrancy: a tick while another one is in flight returns at once.
  ctx.clockRef.now = T0 + MIN
  const first = ctx.o.tickAutonomy()
  assert.deepEqual(await ctx.o.tickAutonomy(), { ran: false })
  const due = await first
  assert.deepEqual(due.restartResume, { resumed: 1, scheduled: 0 })
  assert.deepEqual(due.gateResweep, { sent: 0, throttled: true })
  const resumed = ctx.db.getTodo(a.id)
  assert.equal(resumed.phase, 'building')
  const [note] = kindsOf(resumed, 'autonomy.restart_resume')
  // Handle 1 was the boot drain pass; the id carries the kernel clock.
  assert.equal(note.event, `内核重启后自动续跑（第 1/3 次，退避 60 秒，新句柄 lh-${(T0 + MIN).toString(36)}-2）：沿用原会话 / 工作树 / 分支继续`)
  assert.equal(note.at, T0 + MIN)
  assert.equal(ctx.runtime.runs.length, 1)
  const diag = await ctx.o.getDiagnostics()
  const loop = diag.autonomy.loops.restartResume
  assert.deepEqual([loop.runs, loop.lastAt, loop.lastResult, loop.scheduled], [1, T0 + MIN, '自动续跑 1 张', []])

  // Master switch off: nothing runs.
  ctx.o.saveAutonomy({ enabled: false })
  assert.deepEqual(await ctx.o.tickAutonomy(T0 + 10 * MIN), { ran: false })
})

test('#305 自主循环 tick 核对上一进程留下的未确认停止：确认前保留卡片与占位，确认后退回失败并安排续跑，与拆分前一致', async t => {
  const ctx = fixture(t)
  // The engine still holds a stop for this session: no confirmation until the test releases it.
  const held = new Set(['sess-held'])
  const never = new Promise(() => {})
  Object.assign(ctx.runtime, {
    pendingCancellation: sid => (held.has(sid) ? never : null),
    waitForStop: async sid => !held.has(sid),
  })
  ctx.open({ startupRecovery: false, drainOnStartup: false })
  const { card } = await seedProject(ctx)
  const a = await card('停止待确认')
  ctx.db.updateTodo(a.id, { phase: 'building', sessionId: 'sess-held' })

  ctx.restart()
  const report = await ctx.o.startupRecovery
  assert.deepEqual([report.interrupted, report.autonomy, report.drained], [[], { wakesRequeued: 0, resumesScheduled: 0, resumeLimitReached: 0 }, 0])
  const kept = ctx.db.getTodo(a.id)
  assert.equal(kept.phase, 'building')
  assert.match(kept.timeline.at(-1).event, /^内核重启后无法确认原回合已结束，保留任务和工作树，暂停自动续跑。/)

  // Before the recheck interval the tick does not ask again; afterwards the confirmed stop releases the card.
  ctx.clockRef.now = T0 + 30 * 1000
  const before = await ctx.o.tickAutonomy()
  assert.deepEqual(before.restartResume, { resumed: 0, scheduled: 0 })
  held.delete('sess-held')
  assert.equal(ctx.db.getTodo(a.id).phase, 'building')
  ctx.clockRef.now = T0 + MIN
  const after = await ctx.o.tickAutonomy()
  assert.deepEqual(after.restartResume, { resumed: 0, scheduled: 1 })
  const released = ctx.db.getTodo(a.id)
  assert.equal(released.phase, 'failed')
  assert.equal(released.lastError, '内核重启，运行已中断（中断于构建阶段）')
  assert.equal(released.timeline.findLast(e => e.kind === 'run.failed').at, T0 + MIN)
  const diag = await ctx.o.getDiagnostics()
  assert.deepEqual(diag.autonomy.loops.restartResume.scheduled.map(x => [x.title, x.attempt, x.dueAt]), [['停止待确认', 1, T0 + 2 * MIN]])
})

test('#305 孤儿恢复：看门狗把无运行的陈旧运行态卡退回失败并唤醒总管，与拆分前一致', async t => {
  const ctx = fixture(t)
  ctx.open({ startupRecovery: false, drainOnStartup: false })
  ctx.db.updateSettings({ buildStallWatchdog: true })
  const { topic, card } = await seedProject(ctx)
  const a = await card('孤儿卡')
  ctx.db.updateTodo(a.id, { phase: 'reviewing', reviewSessionId: 'sess-orphan' })
  ctx.events.length = 0
  await ctx.o.tickWatchdog()
  const healed = ctx.db.getTodo(a.id)
  assert.equal(healed.phase, 'failed')
  assert.equal(healed.lastError, '停滞看门狗：卡片处于运行阶段但内核没有对应运行（孤儿）（中断于独立审查阶段）')
  const [failed] = kindsOf(healed, 'run.failed')
  assert.deepEqual({ ...failed, at: failed.at === T0 }, {
    at: true,
    event: '停滞看门狗：卡片处于运行阶段但内核没有对应运行（孤儿）：独立审查未完成，卡片已退回失败（建议处置：在卡片点「继续重跑」或「全新重跑」；合入中断的先核对 base 分支再 retry_merge）',
    kind: 'run.failed', error: healed.lastError, errorCode: 'RUN_ORPHANED',
    remedy: '在卡片点「继续重跑」或「全新重跑」；合入中断的先核对 base 分支再 retry_merge', matchedRuleId: 'K_RUN_ORPHANED', interruptedPhase: 'reviewing',
  })
  const types = ctx.events.map(([type]) => type)
  assert.equal(types[0], 'core.todo.interrupted')
  assert.equal(ctx.events[0][1].errorCode, 'RUN_ORPHANED')
  const wakes = ctx.events.filter(([type]) => type === 'core.wake').map(([, p]) => [p.trigger, p.topicId === topic.id, p.phase])
  assert.deepEqual(wakes, [['stall_healed', true, 'failed']])
  // A second tick finds nothing left to recover.
  ctx.events.length = 0
  await ctx.o.tickWatchdog()
  assert.equal(ctx.events.filter(([type]) => type === 'core.todo.interrupted').length, 0)

  // A build this process tracks is never an orphan, even when its session is not running and its row looks stale.
  const live = await card('在途卡')
  await ctx.o.startBuild({ todoId: live.id })
  const { sessionId } = ctx.db.getTodo(live.id)
  ctx.runtime.active.delete(sessionId)
  ctx.events.length = 0
  await ctx.o.tickWatchdog()
  assert.equal(ctx.db.getTodo(live.id).phase, 'building')
  assert.deepEqual(ctx.events.filter(([type]) => type === 'core.todo.interrupted'), [])
})

test('#305 每日维护：一次维护的记录、24 小时节流、话题自动归档与保留状态读取，与拆分前一致', async t => {
  const ctx = fixture(t)
  ctx.open({ startupRecovery: false, drainOnStartup: false })
  assert.equal((await ctx.engine.dispatchRpc('get-retention-status', {})).lastDailyRetention, null)
  const archive = ctx.o.runTopicAutoArchive({ dryRun: true, force: true })
  assert.deepEqual({ ...archive, days: typeof archive.days }, { enabled: true, days: 'number', dryRun: true, candidates: 0, archived: [] })
  assert.deepEqual(ctx.o.runTopicAutoArchive(), { enabled: true, days: ctx.db.getSettings().topicAutoArchiveDays, dryRun: false, candidates: 0, archived: [] })
  ctx.db.updateSettings({ topicAutoArchive: false })
  assert.deepEqual(ctx.o.runTopicAutoArchive(), { enabled: false, days: ctx.db.getSettings().topicAutoArchiveDays, dryRun: false, candidates: 0, archived: [] })

  const first = await ctx.o.tickMaintenance(T0)
  assert.equal(first.ran, true)
  assert.equal(first.at, T0)
  assert.deepEqual(Object.keys(first).sort(), ['at', 'hygiene', 'kernelRetention', 'logs', 'memoryGovernance', 'ms', 'ran', 'retention', 'topicArchive'])
  assert.deepEqual(first.topicArchive, { enabled: false, days: ctx.db.getSettings().topicAutoArchiveDays, dryRun: false, candidates: 0, archived: 0 })
  assert.equal(first.hygiene.reason, 'daily')
  const { ran: _ran, ...stored } = first
  assert.deepEqual(ctx.db.getKv('maintenance.daily', null), stored)
  // Within 24 h (and on a clock that went backwards) the record stays and nothing runs.
  assert.deepEqual(await ctx.o.tickMaintenance(T0 + 23 * 60 * MIN), { ran: false, lastAt: T0 })
  // An empty workspace: nothing expired, so every count is 0 and no skip reason was recorded.
  const cutoff = T0 - ctx.db.getSettings().retentionDays * 24 * 60 * MIN
  const status = await ctx.engine.dispatchRpc('get-retention-status', {})
  assert.deepEqual(status.lastDailyRetention, {
    at: T0, scope: 'workspace_expired_documents', cutoff,
    documentsDeleted: 0, documentsBytesFreed: 0, documentsSkipped: 0, documentsSkippedReasons: {},
  })
  // The reader keeps only the known skip reasons with non-negative integer counts, and nulls malformed fields.
  ctx.db.setKv('maintenance.daily', {
    ...stored,
    retention: {
      cutoff, documentsDeleted: 2, documentsBytesFreed: -1, documentsSkipped: 'x',
      documentsSkippedReasons: { pinned: 3, referenced: 0, manual_note: -1, active_todo: 1.5, unknown_reason: 4 },
    },
  })
  assert.deepEqual((await ctx.engine.dispatchRpc('get-retention-status', {})).lastDailyRetention, {
    at: T0, scope: 'workspace_expired_documents', cutoff,
    documentsDeleted: 2, documentsBytesFreed: null, documentsSkipped: null,
    documentsSkippedReasons: { pinned: 3, referenced: 0 },
  })
  // A completion whose journal write failed is written by the next daily pass, once.
  const { card } = await seedProject(ctx)
  const done = await card('流水待补')
  ctx.db.db.exec(`CREATE TRIGGER k305_reject_journal BEFORE INSERT ON work_journal
    BEGIN SELECT RAISE(ABORT, 'work_journal unavailable'); END`)
  await ctx.o.completeTodo({ todoId: done.id, caller: 'user' })
  ctx.db.db.exec('DROP TRIGGER k305_reject_journal')
  assert.equal(ctx.db.listWorkJournal({ todoId: done.id }).length, 0)
  const next = await ctx.o.tickMaintenance(T0 + 24 * 60 * MIN)
  assert.equal(next.ran, true)
  assert.equal(ctx.db.getKv('maintenance.daily', null).at, T0 + 24 * 60 * MIN)
  assert.deepEqual(ctx.db.listWorkJournal({ todoId: done.id }).map(j => j.eventKind), ['completed'])
  assert.equal(ctx.db.getTodo(done.id).timeline.filter(e => e.event === '完工流水已补写').length, 1)
})

test('#305 启动卫生清扫：对账结束后按延迟清扫一次，一小时内重启不再清扫，与拆分前一致', async t => {
  const ctx = fixture(t)
  // Only setTimeout is mocked: the startup sweep timer fires on tick, the boot's setImmediate deferral still runs.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  ctx.open({ hygiene: { startupDelayMs: 60 * 1000 }, drainOnStartup: false })
  await ctx.o.startupRecovery
  t.mock.timers.tick(60 * 1000 - 1)
  assert.equal(ctx.db.getKv('hygiene.last', null), null, 'not before the delay')
  t.mock.timers.tick(1)
  const startup = await ctx.o.runHygieneSweep({ dryRun: true })
  assert.deepEqual([startup.ran, startup.reason], [false, 'in-flight'], 'the startup sweep is running')
  t.mock.timers.reset()
  const swept = await waitUntil(() => ctx.db.getKv('hygiene.last', null), { label: 'startup sweep recorded' })
  assert.deepEqual([swept.reason, swept.at], ['startup', T0])

  // A restart within the hour of that sweep schedules the timer but does not sweep again.
  ctx.clockRef.now = T0 + 59 * MIN
  t.mock.timers.enable({ apis: ['setTimeout'] })
  ctx.restart({ hygiene: { startupDelayMs: 0 }, drainOnStartup: false })
  await ctx.o.startupRecovery
  t.mock.timers.tick(0)
  const probe = await ctx.o.runHygieneSweep({ dryRun: true })
  assert.deepEqual([probe.ran, probe.reason], [true, 'manual'], 'no startup sweep was started')
  t.mock.timers.reset()
})
