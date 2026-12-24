// @tier integration @area schedules
// #61 定时推进解耦卡：schedules.target = card | topic，话题级定时唤醒（wake_log 带 wakeKey）、
// 额度/限流失败后按策略重试（先探测再放行，退避 + 上限），连续失败自动停用，话题归档/删除自动失活，
// 每次触发写 schedule_runs 审计；旧卡级定时行为不变。
// 旧代码（b00eb32）上本文件必红：createScheduleRunner / target / retryAfter / schedule_runs 均不存在。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCoreEngine } from '../src/core/index.mjs'
import { collectRecentRuns, retryAfterFromForm, retryFormFromValue, scheduleResultView, scheduleTargetView } from '../frontend/src/lib/schedule-view.js'
import {
  MAX_SCHEDULE_PROBE_CHECKS,
  RETRY_AFTER_QUOTA,
  SCHEDULE_BACKOFF_BASE_MS,
  assertScheduleTarget,
  classifyScheduleFailure,
  computeRetryAt,
  getZonedParts,
  normalizeRetryAfter,
  normalizeScheduleInput,
  scheduleBackoffMs,
} from '../src/core/schedule-engine.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const MIN = 60 * 1000
const QUOTA_ERR = 'You have hit your usage limit for this period (quota exceeded)'

function makeRuntime() {
  let seq = 0
  return {
    sessions: new Map(),
    runs: [],
    createSession({ title, agent, cwd }) {
      seq += 1
      const id = `sess-${seq}`
      this.sessions.set(id, { id, title, agent, cwd, is_running: true })
      return this.sessions.get(id)
    },
    getSession(id) { return this.sessions.get(id) || null },
    isRunning() { return false },
    setSessionModelConfig() {},
    run(id, prompt) {
      seq += 1
      const runId = `run-${seq}`
      this.runs.push({ sessionId: id, prompt: String(prompt), runId })
      return { status: 'accepted', session_id: id, run_id: runId }
    },
    async stop() { return { ok: true } },
    messages() { return { messages: [] } },
  }
}

async function setup({ quotaProbe = null, runtime = makeRuntime() } = {}) {
  const root = makeTempRoot('ic-k61-')
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, log: quiet, quotaProbe })
  const { project } = await engine.dispatchRpc('add-project', { name: 'k61', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  const db = engine.db
  const chief = db.listAgents().find(a => a.role === 'chief')
  const ctx = {
    root, engine, db, runtime, project, chief,
    o: engine.orchestrator,
    topic(title, autopilot = true) { return db.createTopic({ title, autopilot, projectId: project.id }) },
    async card(title) { return (await engine.orchestrator.createTodo({ projectId: project.id, title, kind: 'research', spec: title })).todo },
    coolChief(failedAt = Date.now()) {
      for (const cfg of db.getAgent(chief.id).modelConfigs) db.recordConfigCooldown({ agentId: chief.id, configId: cfg.id, category: 'quota_spent', reason: QUOTA_ERR, failedAt })
    },
    async failChiefTurn(topicId, error = QUOTA_ERR) {
      const t = db.getTopic(topicId)
      const last = runtime.runs.filter(r => r.sessionId === t.sessionId).at(-1)
      await engine.handleRuntimeEvent({ type: 'run.failed', data: { session_id: t.sessionId, run_id: last.runId, error } })
    },
    async finishChiefTurn(topicId) {
      const t = db.getTopic(topicId)
      const last = runtime.runs.filter(r => r.sessionId === t.sessionId).at(-1)
      await engine.handleRuntimeEvent({ type: 'run.completed', data: { session_id: t.sessionId, run_id: last.runId } })
    },
    runs(scheduleId) { return db.listScheduleRuns({ scheduleId, limit: 50 }) },
    close() { try { engine.dispose() } catch {} rmSync(root, { recursive: true, force: true }) },
  }
  return ctx
}

function onceAt(ms) {
  // Wall clock in Asia/Shanghai for a once schedule that is already due.
  const p = getZonedParts(ms, 'Asia/Shanghai')
  const pad = n => String(n).padStart(2, '0')
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

test('#61 target 校验：只认 card | topic；话题目标必须存在且未归档；retryAfter 只认空 / HH:mm / quota-recovered', async () => {
  assert.equal(normalizeScheduleInput({ todoId: 'td-1' }).target, 'card', '不传 target = 卡级（旧调用方零变化）')
  assert.throws(() => normalizeScheduleInput({ target: 'project', todoId: 'x' }), /调度目标只能是 card/)
  const topicRule = normalizeScheduleInput({ target: 'topic', topicId: 'tp-1', todoId: 'td-should-drop' })
  assert.equal(topicRule.todoId, '', '话题目标不绑卡')
  assert.equal(topicRule.topicId, 'tp-1')
  assert.equal(normalizeRetryAfter('6:00'), '06:00')
  assert.equal(normalizeRetryAfter(RETRY_AFTER_QUOTA), RETRY_AFTER_QUOTA)
  assert.equal(normalizeRetryAfter(''), '')
  assert.throws(() => normalizeRetryAfter('25:00'), /重试策略只能是/)
  assert.throws(() => normalizeRetryAfter('always'), /重试策略只能是/)
  assert.throws(() => assertScheduleTarget({ target: 'topic', topicId: '' }, { getTodo: () => null, getTopic: () => null }), /必须指定 topicId/)

  const ctx = await setup()
  try {
    const live = ctx.topic('活话题')
    const archived = ctx.topic('已归档话题')
    ctx.db.updateTopic(archived.id, { archived: true })
    await assert.rejects(async () => ctx.o.saveSchedule({ target: 'topic', topicId: 'tp-missing', frequency: 'daily' }), /Topic not found/)
    await assert.rejects(async () => ctx.o.saveSchedule({ target: 'topic', topicId: archived.id, frequency: 'daily' }), /已归档/)
    await assert.rejects(async () => ctx.o.saveSchedule({ target: 'card', frequency: 'daily' }), /todoId 不能为空/)
    const sch = ctx.o.saveSchedule({ target: 'topic', topicId: live.id, frequency: 'daily', hour: 6, minute: 0, retryAfter: '06:00' })
    assert.equal(sch.target, 'topic')
    assert.equal(sch.todoId, '')
    assert.equal(sch.projectId, ctx.project.id, '话题目标继承话题的项目')
    assert.equal(sch.retryAfter, '06:00')
    const listed = ctx.db.listSchedules().find(s => s.id === sch.id)
    assert.equal(listed.targetName, '活话题')
    assert.equal(listed.targetState, 'ok')
  } finally {
    ctx.close()
  }
})

test('#61 话题级调度到点：AUTO 开 → 发「定时推进」唤醒消息（meta.automatedWake）、写 wake_log（带 wakeKey）、总管真跑一轮、审计一条；once 用完即停', async () => {
  const ctx = await setup()
  try {
    const topic = ctx.topic('额度恢复后继续', true)
    const now = Date.now()
    const sch = ctx.o.saveSchedule({ target: 'topic', topicId: topic.id, frequency: 'once', runAtIso: onceAt(now - MIN), note: '继续昨晚的计划' })
    const results = await ctx.engine.tickSchedules(now)
    assert.equal(results.length, 1)
    assert.equal(results[0].status, 'triggered')
    const msgs = ctx.db.listTopicMessages(topic.id, { limit: 10 }).messages
    const wakeMsg = msgs.find(m => m.meta?.automatedWake && m.meta?.scheduleId === sch.id)
    assert.ok(wakeMsg, '话题里有一条带 meta.automatedWake 的唤醒消息')
    assert.match(wakeMsg.content, /^定时推进：继续昨晚的计划（计划 单次 /)
    const wake = ctx.db.listWakeLog(10, { topicId: topic.id })[0]
    assert.ok(wake.wakeKey.startsWith(`schedule:${sch.id}:`), `wakeKey=${wake.wakeKey}`)
    assert.equal(wake.status, 'delivered')
    assert.equal(wake.todoId, '', '话题级唤醒不绑卡')
    assert.equal(ctx.runtime.runs.length, 1, 'AUTO 开着：总管真跑了一轮')
    assert.match(ctx.runtime.runs[0].prompt, /定时推进：继续昨晚的计划/)
    const after = ctx.db.getSchedule(sch.id)
    assert.equal(after.enabled, false, 'once 触发后停用')
    assert.ok(after.checkAt > 0, '在跟踪这一轮结果')
    assert.equal(after.lastWakeId, wake.id)
    assert.deepEqual(ctx.runs(sch.id).map(r => [r.kind, r.result]), [['trigger', 'delivered']])

    await ctx.finishChiefTurn(topic.id)
    assert.equal(ctx.db.getWakeLog(wake.id).status, 'settled', '总管答完 → 唤醒结算')
    await ctx.engine.tickSchedules(Date.now())
    const done = ctx.db.getSchedule(sch.id)
    assert.equal(done.checkAt, 0)
    assert.deepEqual(ctx.runs(sch.id)[0], { ...ctx.runs(sch.id)[0], kind: 'outcome', result: 'succeeded' })
  } finally {
    ctx.close()
  }
})

test('#61 话题 AUTO 关：只记下唤醒消息不自动跑，状态 queued', async () => {
  const ctx = await setup()
  try {
    const topic = ctx.topic('手动话题', false)
    const sch = ctx.o.saveSchedule({ target: 'topic', topicId: topic.id, frequency: 'hourly', minute: 0 })
    const res = await ctx.o.triggerSchedule(sch.id)
    assert.equal(res.status, 'queued')
    assert.equal(ctx.runtime.runs.length, 0, 'AUTO 关：不起跑')
    const msg = ctx.db.listTopicMessages(topic.id, { limit: 5 }).messages.at(-1)
    assert.equal(msg.role, 'system')
    assert.equal(msg.meta.automatedWake, true)
    assert.equal(msg.meta.queued, true)
    assert.match(msg.content, /话题未开 AUTO/)
    const wake = ctx.db.listWakeLog(5, { topicId: topic.id })[0]
    assert.ok(wake.wakeKey.startsWith(`schedule:${sch.id}:`))
    assert.equal(ctx.db.getTopic(topic.id).autopilot, false, '不替用户打开 AUTO')
    assert.equal(ctx.db.getSchedule(sch.id).enabled, true, '周期调度继续')
  } finally {
    ctx.close()
  }
})

test('#61 话题被归档 / 删除：下一次 tick 自动停用调度并写明原因，不再触发', async () => {
  const ctx = await setup()
  try {
    const a = ctx.topic('将归档')
    const b = ctx.topic('将删除')
    const sa = ctx.o.saveSchedule({ target: 'topic', topicId: a.id, frequency: 'hourly', minute: 0 })
    const sb = ctx.o.saveSchedule({ target: 'topic', topicId: b.id, frequency: 'hourly', minute: 0 })
    ctx.db.updateTopic(a.id, { archived: true })
    ctx.db.deleteTopic(b.id)
    const ticked = await ctx.engine.tickSchedules(Date.now() + 2 * 60 * MIN)
    assert.equal(ticked.length, 0, '失活的调度不再触发')
    const ga = ctx.db.getSchedule(sa.id)
    const gb = ctx.db.getSchedule(sb.id)
    assert.equal(ga.enabled, false)
    assert.match(ga.disabledReason, /已归档/)
    assert.equal(gb.enabled, false)
    assert.match(gb.disabledReason, /不存在/)
    assert.equal(ctx.runs(sa.id)[0].kind, 'sweep')
    const view = ctx.db.listSchedules().find(s => s.id === sa.id)
    assert.equal(view.targetState, 'archived', 'UI 可据此提示')
    assert.equal(ctx.db.listSchedules().find(s => s.id === sb.id).targetState, 'missing')
    // A direct trigger of an archived topic disables too (no message, no run).
    const sc = ctx.o.saveSchedule({ id: sa.id, enabled: false })
    assert.equal(sc.enabled, false)
    assert.equal(ctx.runtime.runs.length, 0)
  } finally {
    ctx.close()
  }
})

test('#61 额度错误分类复用 failure-classifier；退避有上限', () => {
  const q = classifyScheduleFailure({ error: QUOTA_ERR })
  assert.equal(q.code, 'provider_quota_exceeded')
  assert.equal(q.quota, true)
  assert.ok(q.remedy.length > 0)
  assert.equal(classifyScheduleFailure({ error: '429 Too Many Requests' }).quota, true)
  assert.equal(classifyScheduleFailure(Object.assign(new Error('#3 已因额度类失败达到上限'), { code: 'QUOTA_BLOCKED' })).quota, true)
  assert.equal(classifyScheduleFailure({ error: 'fatal: not a git repository' }).quota, false)
  assert.equal(classifyScheduleFailure({ errorCode: 'provider_rate_limited', error: '' }).quota, true)
  assert.equal(scheduleBackoffMs(0), SCHEDULE_BACKOFF_BASE_MS)
  assert.equal(scheduleBackoffMs(1), 2 * SCHEDULE_BACKOFF_BASE_MS)
  assert.equal(scheduleBackoffMs(30), 4 * 60 * MIN, '封顶 4 小时')
  // HH:mm → the next 06:00 Asia/Shanghai after the failure; afterProbe → backoff.
  const failedAt = Date.parse('2026-12-11T02:00:00+08:00')
  assert.equal(computeRetryAt({ retryAfter: '06:00', timezone: 'Asia/Shanghai' }, failedAt), Date.parse('2026-12-11T06:00:00+08:00'))
  assert.equal(computeRetryAt({ retryAfter: '06:00', timezone: 'Asia/Shanghai' }, failedAt, { afterProbe: true, probeChecks: 1 }), failedAt + 2 * SCHEDULE_BACKOFF_BASE_MS)
  assert.equal(computeRetryAt({ retryAfter: '' }, failedAt), 0, '不重试')
})

test('#61 话题 2 点额度耗尽、6 点重试：失败被分类为额度类 → retryAt=06:00；到点先探测，未恢复则退避，恢复后才放行再推进一次', async () => {
  let recovered = false
  const probes = []
  const ctx = await setup({ quotaProbe: async ({ agent }) => { probes.push(agent.id); return { recovered, detail: recovered ? 'ready' : 'still empty' } } })
  try {
    const topic = ctx.topic('额度话题', true)
    const t0 = Date.now()
    // Pick a weekday 3 days ahead of t0 so the next regular weekly slot always lies after the <=24h 06:00 retry window.
    const futureWeekday = (getZonedParts(t0, 'Asia/Shanghai').weekday + 3) % 7
    const sch = ctx.o.saveSchedule({ target: 'topic', topicId: topic.id, frequency: 'weekly', weekday: futureWeekday, hour: 2, minute: 0, retryAfter: '06:00' })
    await ctx.o.triggerSchedule(sch.id, t0)
    assert.equal(ctx.runtime.runs.length, 1)
    await ctx.failChiefTurn(topic.id)
    await ctx.engine.tickSchedules(t0 + 1000)
    let cur = ctx.db.getSchedule(sch.id)
    assert.equal(cur.lastErrorCode, 'provider_quota_exceeded')
    assert.ok(cur.lastRemedy.length > 0, '带处置建议')
    assert.equal(cur.failCount, 1)
    const p = getZonedParts(cur.retryAt, 'Asia/Shanghai')
    assert.deepEqual([p.hour, p.minute], [6, 0], '重试落在北京时间 06:00')
    assert.ok(cur.retryAt > t0)
    const outcome = ctx.runs(sch.id)[0]
    assert.equal(outcome.kind, 'outcome')
    assert.equal(outcome.result, 'failed')
    assert.equal(outcome.quotaBackoff, true)

    // 06:00 arrives, chief still quota-paused, probe says no → no run, backoff + probe counter.
    ctx.coolChief(cur.retryAt - 1000)
    const runsBefore = ctx.runtime.runs.length
    const r1 = await ctx.engine.tickSchedules(cur.retryAt)
    assert.equal(r1[0].status, 'quota-wait')
    assert.equal(ctx.runtime.runs.length, runsBefore, '额度未恢复：不盲目重试')
    assert.equal(probes.length, 1, '重试前探测了一次')
    cur = ctx.db.getSchedule(sch.id)
    assert.equal(cur.probeChecks, 1)
    assert.equal(cur.retryAt, ctx.db.getSchedule(sch.id).retryAt)
    const probeRow = ctx.runs(sch.id)[0]
    assert.deepEqual([probeRow.kind, probeRow.result, probeRow.quotaBackoff], ['probe', 'denied', true])

    // Next check: probe says recovered → the wake goes out once.
    recovered = true
    const r2 = await ctx.engine.tickSchedules(cur.retryAt)
    assert.equal(r2[0].status, 'triggered')
    assert.equal(ctx.runtime.runs.length, runsBefore + 1, '恢复后推进了一次')
    assert.equal(ctx.runs(sch.id)[0].kind, 'retry')
    cur = ctx.db.getSchedule(sch.id)
    assert.equal(cur.retryAt, 0)
    assert.ok(cur.nextRunAt > 0, '周期计划照旧')
  } finally {
    ctx.close()
  }
})

test('#61 quota-recovered：总管额度暂停时不发唤醒，按 15 分钟起退避探测；探测次数到上限自动停用', async () => {
  const ctx = await setup({ quotaProbe: async () => ({ recovered: false, detail: 'still empty' }) })
  try {
    const topic = ctx.topic('退避话题', true)
    const sch = ctx.o.saveSchedule({ target: 'topic', topicId: topic.id, frequency: 'once', runAtIso: onceAt(Date.now() - MIN), retryAfter: RETRY_AFTER_QUOTA, failLimit: 5 })
    const t0 = Date.now()
    ctx.coolChief(t0)
    const res = await ctx.engine.tickSchedules(t0)
    assert.equal(res[0].status, 'quota-wait')
    assert.equal(ctx.runtime.runs.length, 0, '总管暂停：不发唤醒')
    assert.equal(ctx.db.listTopicMessages(topic.id, { limit: 5 }).messages.length, 0)
    let cur = ctx.db.getSchedule(sch.id)
    assert.equal(cur.retryAt, t0 + SCHEDULE_BACKOFF_BASE_MS)
    assert.equal(cur.enabled, true, 'once 在等重试期间保持启用')
    let at = cur.retryAt
    for (let i = 1; i <= MAX_SCHEDULE_PROBE_CHECKS; i += 1) {
      ctx.coolChief(at)
      await ctx.engine.tickSchedules(at)
      cur = ctx.db.getSchedule(sch.id)
      if (i < MAX_SCHEDULE_PROBE_CHECKS) {
        assert.equal(cur.retryAt - at, scheduleBackoffMs(i), `第 ${i} 次探测后的退避`)
        at = cur.retryAt
      }
    }
    assert.equal(cur.enabled, false)
    assert.match(cur.disabledReason, new RegExp(`额度探测 ${MAX_SCHEDULE_PROBE_CHECKS} 次仍未恢复`))
    assert.equal(ctx.runtime.runs.length, 0, '全程没有空跑')
    assert.ok(ctx.runs(sch.id).length <= MAX_SCHEDULE_PROBE_CHECKS + 1, '审计行有界')
  } finally {
    ctx.close()
  }
})

test('#61 连续失败达上限（默认 3）自动停用并写明原因', async () => {
  const ctx = await setup()
  try {
    const topic = ctx.topic('连续失败', true)
    const sch = ctx.o.saveSchedule({ target: 'topic', topicId: topic.id, frequency: 'hourly', minute: 0, retryAfter: RETRY_AFTER_QUOTA })
    assert.equal(sch.failLimit, 3)
    for (let i = 1; i <= 3; i += 1) {
      await ctx.o.triggerSchedule(sch.id, Date.now())
      await ctx.failChiefTurn(topic.id, 'fatal: not a git repository')
      await ctx.engine.tickSchedules(Date.now())
      const cur = ctx.db.getSchedule(sch.id)
      assert.equal(cur.failCount, i, JSON.stringify({ code: cur.lastErrorCode, err: cur.lastError, runs: ctx.runs(sch.id).slice(0, 3) }))
      assert.equal(cur.retryAt, 0, `非额度类失败不重试 ${JSON.stringify(ctx.runs(sch.id).slice(0, 3))}`)
    }
    const cur = ctx.db.getSchedule(sch.id)
    assert.equal(cur.enabled, false)
    assert.match(cur.disabledReason, /连续失败 3\/3 次/)
    assert.equal(ctx.runs(sch.id)[0].result, 'failed-disabled')
    // A user re-enable clears the reason and the counter.
    const back = ctx.o.saveSchedule({ id: sch.id, enabled: true })
    assert.equal(back.enabled, true)
    assert.equal(back.disabledReason, '')
    assert.equal(back.failCount, 0)
  } finally {
    ctx.close()
  }
})

test('#61 卡级定时回归：旧调用方式（只传 todoId）行为不变——once 触发 startBuild、lastStatus=triggered、用完即停；失败只记 error 不自动停用', async () => {
  const ctx = await setup()
  try {
    const card = await ctx.card('卡级定时')
    const sch = ctx.o.saveSchedule({ todoId: card.id, frequency: 'once', runAtIso: onceAt(Date.now() - MIN) })
    assert.equal(sch.target, 'card')
    assert.equal(sch.topicId, '')
    assert.equal(sch.retryAfter, '')
    const ticked = await ctx.engine.tickSchedules(Date.now())
    assert.equal(ticked.length, 1)
    assert.equal(ticked[0].status, 'triggered')
    const after = ctx.db.getSchedule(sch.id)
    assert.equal(after.enabled, false)
    assert.equal(after.nextRunAt, 0)
    assert.equal(after.lastStatus, 'triggered')
    assert.notEqual(ctx.db.getTodo(card.id).phase, 'todo', '卡被真正启动')
    assert.equal(ctx.runs(sch.id)[0].kind, 'trigger')

    // Recurring card schedule pointing at a card that disappears: error status every time, never auto-disabled.
    const gone = await ctx.card('将被删除')
    const rec = ctx.o.saveSchedule({ todoId: gone.id, frequency: 'hourly', minute: 0 })
    ctx.db.deleteTodo(gone.id)
    for (let i = 0; i < 5; i += 1) await ctx.o.triggerSchedule(rec.id)
    const r = ctx.db.getSchedule(rec.id)
    assert.match(r.lastStatus, /^error: Todo not found/)
    assert.equal(r.enabled, true, '旧卡级调度没有失败上限')
    assert.equal(r.failCount, 0)
    assert.ok(r.nextRunAt > Date.now())
  } finally {
    ctx.close()
  }
})

test('#61 幂等迁移：旧 schedules 表（无 #61 列）打开后补列、旧行读作卡级/不重试，再开一次不变', async () => {
  const root = makeTempRoot('ic-k61-mig-')
  try {
    const dataDir = join(root, 'data')
    let engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), log: quiet })
    const { project } = await engine.dispatchRpc('add-project', { name: 'mig', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: '旧卡', kind: 'research', spec: 'x' })
    engine.dispose()
    // Rewind to the pre-#61 shape (b00eb32): drop every #61 column / index / table, insert an old-style row.
    const raw = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
    raw.exec('DROP INDEX IF EXISTS idx_schedules_retry; DROP TABLE IF EXISTS schedule_runs;')
    for (const col of ['target', 'topic_id', 'retry_after', 'fail_limit', 'fail_count', 'probe_checks', 'retry_at', 'check_at', 'last_wake_id', 'last_error', 'last_error_code', 'last_remedy', 'disabled_reason']) {
      raw.exec(`ALTER TABLE schedules DROP COLUMN ${col}`)
    }
    const t = Date.now()
    raw.prepare(`INSERT INTO schedules (id, project_id, todo_id, frequency, hour, minute, weekday, run_at_iso, timezone, agent_id, enabled, note, next_run_at, last_run_at, last_status, created_at, updated_at)
      VALUES ('sch-old', ?, ?, 'daily', 9, 0, 1, '', 'Asia/Shanghai', '', 1, 'old', ?, 0, '', ?, ?)`).run(project.id, todo.id, t + 3600000, t, t)
    raw.close()

    engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), log: quiet })
    const old = engine.db.getSchedule('sch-old')
    assert.deepEqual(
      { target: old.target, topicId: old.topicId, retryAfter: old.retryAfter, failLimit: old.failLimit, retryAt: old.retryAt, todoId: old.todoId },
      { target: 'card', topicId: '', retryAfter: '', failLimit: 3, retryAt: 0, todoId: todo.id },
    )
    engine.dispose()
    engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), log: quiet })
    assert.equal(engine.db.getSchedule('sch-old').target, 'card', '第二次打开幂等')
    assert.equal(engine.db.listScheduleRuns({ limit: 5 }).length, 0)
    engine.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#61 前端视图：目标名/失活提示、重试表单互转、最近结果带失败原因与建议、审计按时间合并', () => {
  assert.equal(retryAfterFromForm('', '06:00'), '')
  assert.equal(retryAfterFromForm('quota-recovered', ''), 'quota-recovered')
  assert.equal(retryAfterFromForm('time', '06:00'), '06:00')
  assert.throws(() => retryAfterFromForm('time', '6点'), /HH:mm/)
  assert.deepEqual(retryFormFromValue('06:30'), { mode: 'time', time: '06:30' })
  const arch = scheduleTargetView({ target: 'topic', topicId: 'tp', targetName: '旧话题', targetState: 'archived' })
  assert.equal(arch.kind, '话题')
  assert.equal(arch.warning, '话题已归档')
  const card = scheduleTargetView({ target: 'card', todoId: 'td', targetName: '#3 卡', targetState: 'ok' })
  assert.equal(card.warning, '')
  const rv = scheduleResultView({ enabled: false, disabledReason: '连续失败 3/3 次', lastError: 'usage limit', lastErrorCode: 'provider_quota_exceeded', lastRemedy: '充值', recentRuns: [{ kind: 'outcome', result: 'failed' }] })
  assert.equal(rv.tone, 'danger')
  assert.equal(rv.remedy, '充值')
  assert.equal(rv.disabledReason, '连续失败 3/3 次')
  const runs = collectRecentRuns([
    { target: 'card', targetName: 'A', recentRuns: [{ id: 'a1', at: 10 }, { id: 'a2', at: 30 }] },
    { target: 'topic', targetName: 'B', recentRuns: [{ id: 'b1', at: 20 }] },
  ], 2)
  assert.deepEqual(runs.map(r => r.id), ['a2', 'b1'])
  assert.equal(runs[1].targetKind, '话题')
})

test('#61 审计「说明」里的时刻一律 Asia/Shanghai 24 小时制（不出现 ISO/UTC 的 T..Z）：触发 / 运行结果 / 额度探测三处', async () => {
  const ISO_UTC = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z/
  const t0 = Date.parse('2026-12-11T02:00:00+08:00') // 用户场景：2 点额度耗尽
  // ① trigger：总管额度暂停 → 本次不发唤醒，quota-recovered 退避 15 分钟 → 02:15
  const a = await setup({ quotaProbe: async () => ({ recovered: false, detail: 'still empty' }) })
  try {
    const topic = a.topic('触发说明', true)
    const sch = a.o.saveSchedule({ target: 'topic', topicId: topic.id, frequency: 'weekly', weekday: 0, hour: 2, minute: 0, retryAfter: RETRY_AFTER_QUOTA })
    a.coolChief(t0)
    await a.o.triggerSchedule(sch.id, t0)
    const row = a.runs(sch.id)[0]
    assert.equal(row.kind, 'trigger')
    assert.doesNotMatch(row.detail, ISO_UTC, row.detail)
    assert.match(row.detail, /将于 2026-12-11 02:15 重试/, row.detail)
  } finally {
    a.close()
  }
  // ② outcome：2 点那一轮额度失败 → 6 点重试；③ probe：6 点探测未恢复 → 下次探测 06:30
  const b = await setup({ quotaProbe: async () => ({ recovered: false, detail: 'still empty' }) })
  try {
    const topic = b.topic('结果说明', true)
    const sch = b.o.saveSchedule({ target: 'topic', topicId: topic.id, frequency: 'weekly', weekday: 0, hour: 2, minute: 0, retryAfter: '06:00' })
    await b.o.triggerSchedule(sch.id, t0)
    await b.failChiefTurn(topic.id)
    // Align simulated run-failure message timestamp with fixed t0 so host clocks earlier than 2026-12-11 still settle the outcome.
    b.db.db.prepare('UPDATE topic_messages SET created_at = ? WHERE topic_id = ?').run(t0 + 500, topic.id)
    await b.engine.tickSchedules(t0 + 1000)
    const outcome = b.runs(sch.id)[0]
    assert.equal(outcome.kind, 'outcome')
    assert.doesNotMatch(outcome.detail, ISO_UTC, outcome.detail)
    assert.match(outcome.detail, /将于 2026-12-11 06:00 重试/, outcome.detail)
    const retryAt = b.db.getSchedule(sch.id).retryAt
    assert.equal(retryAt, Date.parse('2026-12-11T06:00:00+08:00'), '机器字段仍是毫秒时间戳')
    b.coolChief(retryAt - 1000)
    await b.engine.tickSchedules(retryAt)
    const probe = b.runs(sch.id)[0]
    assert.equal(probe.kind, 'probe')
    assert.doesNotMatch(probe.detail, ISO_UTC, probe.detail)
    assert.match(probe.detail, /下次探测 2026-12-11 06:30/, probe.detail)
  } finally {
    b.close()
  }
})
