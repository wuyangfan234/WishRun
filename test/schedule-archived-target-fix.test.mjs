// @tier render @area schedules
// Schedules whose target is archived / gone: the edit dialog no longer fake-selects option 1, the backend refuses to
// silently save an archived topic, retargeting moves projectId and clears a stale "target gone" auto-disable reason, and
// card rules expose their managing topic's archived state. New exports are reached through namespace imports so a tree
// without them fails case by case instead of failing the whole file at import time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createCoreEngine } from '../src/core/index.mjs'
import * as engineMod from '../src/core/schedule-engine.mjs'
import * as sv from '../frontend/src/lib/schedule-view.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const ARCHIVED_REASON = '目标话题已归档，调度已自动停用'
const binary = findChromium()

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

async function setup() {
  const root = makeTempRoot('ic-sched-stale-')
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime: makeRuntime(), log: quiet })
  const p1 = (await engine.dispatchRpc('add-project', { name: 'p-one', defaultBranch: 'main', ownerAgentId: 'agent-builder' })).project
  const p2 = (await engine.dispatchRpc('add-project', { name: 'p-two', defaultBranch: 'main', ownerAgentId: 'agent-builder' })).project
  const db = engine.db
  const o = engine.orchestrator
  return {
    root, engine, db, o, p1, p2,
    topic(title, projectId = p1.id) { return db.createTopic({ title, autopilot: false, projectId }) },
    async card(title, projectId = p1.id, topicId = '') { return (await o.createTodo({ projectId, title, kind: 'research', spec: title, topicId })).todo },
    // Archive + one sweep, exactly how production reaches "auto-disabled because the topic is archived".
    async archiveAndSweep(topicId) {
      db.updateTopic(topicId, { archived: true })
      await engine.tickSchedules(Date.now())
    },
    close() { try { engine.dispose() } catch {} removeTempRoot(root) },
  }
}

// ---------------------------------------------------------------- backend: save guard

test('A1 已归档话题：编辑表单显式提交旧 topicId（即便停用）/ 启用 / 新建一律拒绝；纯停用开关与不带目标的停用编辑放行', async () => {
  const ctx = await setup()
  try {
    const dead = ctx.topic('将归档的巡检话题')
    const sch = ctx.o.saveSchedule({ target: 'topic', topicId: dead.id, frequency: 'weekly', weekday: 0, hour: 3, minute: 30 })
    await ctx.archiveAndSweep(dead.id)
    const off = ctx.db.getSchedule(sch.id)
    assert.equal(off.enabled, false)
    assert.equal(off.disabledReason, ARCHIVED_REASON)

    // The old front end posted exactly this (the archived id kept in state, enabled omitted) and it saved "successfully".
    assert.throws(() => ctx.o.saveSchedule({ id: sch.id, target: 'topic', topicId: dead.id, todoId: '', frequency: 'daily', hour: 8, minute: 0 }),
      /已归档.*未归档话题/)
    assert.throws(() => ctx.o.saveSchedule({ id: sch.id, target: 'topic', topicId: dead.id, enabled: false, frequency: 'daily' }), /已归档/)
    assert.equal(ctx.db.getSchedule(sch.id).frequency, 'weekly', '被拒的保存不落库')
    assert.throws(() => ctx.o.saveSchedule({ id: sch.id, enabled: true }), /不能为它创建或启用/)
    assert.throws(() => ctx.o.saveSchedule({ target: 'topic', topicId: dead.id, frequency: 'daily', enabled: false }), /已归档/, '新建停用也不行')

    // Pure disable (list toggle) and a disabled edit that does not name the target stay allowed.
    assert.equal(ctx.o.saveSchedule({ id: sch.id, enabled: false }).enabled, false)
    const edited = ctx.o.saveSchedule({ id: sch.id, hour: 4 })
    assert.equal(edited.hour, 4)
    assert.equal(edited.enabled, false)
    assert.equal(edited.disabledReason, ARCHIVED_REASON, '目标仍无效时不清停用原因')
    assert.equal(edited.topicId, dead.id)
  } finally {
    ctx.close()
  }
})

test('A2 改绑到有效话题：projectId 跟随新话题、清过时 disabledReason 与 disabled: lastStatus；不勾选启用时仍保持停用', async () => {
  const ctx = await setup()
  try {
    const dead = ctx.topic('旧话题', ctx.p1.id)
    const live = ctx.topic('新话题（另一个项目）', ctx.p2.id)
    const sch = ctx.o.saveSchedule({ target: 'topic', topicId: dead.id, frequency: 'daily', hour: 6, minute: 0 })
    assert.equal(sch.projectId, ctx.p1.id)
    await ctx.archiveAndSweep(dead.id)
    ctx.db.saveSchedule({ id: sch.id, lastStatus: `disabled: ${ARCHIVED_REASON}` })

    const moved = ctx.o.saveSchedule({ id: sch.id, target: 'topic', topicId: live.id, todoId: '', frequency: 'daily', hour: 6, minute: 0 })
    assert.equal(moved.topicId, live.id)
    assert.equal(moved.projectId, ctx.p2.id, 'projectId 跟随新话题，不沿用旧项目')
    assert.equal(moved.enabled, false, '没要求启用就保持停用')
    assert.equal(moved.disabledReason, '', '过时的目标失效原因被清掉')
    assert.equal(moved.lastStatus, '', '过时的 disabled: 文案被清掉')
    const listed = ctx.db.listSchedules().find(s => s.id === sch.id)
    assert.equal(listed.targetState, 'ok')
    assert.equal(sv.scheduleResultView(listed).disabledReason, '', '列表不再挂红警')

    // A non-target reason (quota / failure limit) is not ours to clear.
    const other = ctx.o.saveSchedule({ target: 'topic', topicId: live.id, frequency: 'daily' })
    ctx.db.saveSchedule({ id: other.id, enabled: false, disabledReason: '连续失败 3/3 次（最近：unknown），已自动停用' })
    const kept = ctx.o.saveSchedule({ id: other.id, hour: 10 })
    assert.match(kept.disabledReason, /连续失败/)
  } finally {
    ctx.close()
  }
})

test('A3 保存并重新启用：一步改绑 + enabled:true → 启用、排期、原因清空', async () => {
  const ctx = await setup()
  try {
    const dead = ctx.topic('旧话题')
    const live = ctx.topic('活话题')
    const sch = ctx.o.saveSchedule({ target: 'topic', topicId: dead.id, frequency: 'hourly', minute: 5 })
    await ctx.archiveAndSweep(dead.id)
    const back = ctx.o.saveSchedule({ id: sch.id, enabled: true, target: 'topic', topicId: live.id, todoId: '', frequency: 'hourly', minute: 5 })
    assert.equal(back.enabled, true)
    assert.equal(back.topicId, live.id)
    assert.ok(back.nextRunAt > Date.now())
    assert.equal(back.disabledReason, '')
    await ctx.engine.tickSchedules(Date.now())
    assert.equal(ctx.db.getSchedule(sch.id).enabled, true, '下一轮 sweep 不会再把它停掉')
  } finally {
    ctx.close()
  }
})

test('A4 卡片目标改绑 / 卡↔话题互切：projectId 跟随新目标', async () => {
  const ctx = await setup()
  try {
    const c1 = await ctx.card('卡一', ctx.p1.id)
    const c2 = await ctx.card('卡二', ctx.p2.id)
    const sch = ctx.o.saveSchedule({ todoId: c1.id, frequency: 'daily' })
    assert.equal(sch.projectId, ctx.p1.id)
    assert.equal(ctx.o.saveSchedule({ id: sch.id, todoId: c2.id }).projectId, ctx.p2.id)
    const t2 = ctx.topic('项目二的话题', ctx.p2.id)
    const t1 = ctx.topic('项目一的话题', ctx.p1.id)
    assert.equal(ctx.o.saveSchedule({ id: sch.id, target: 'topic', topicId: t1.id }).projectId, ctx.p1.id, 'card → topic 跟随话题')
    assert.equal(ctx.o.saveSchedule({ id: sch.id, target: 'topic', topicId: t2.id }).projectId, ctx.p2.id)
    const back = ctx.o.saveSchedule({ id: sch.id, target: 'card', todoId: c1.id })
    assert.equal(back.projectId, ctx.p1.id, 'topic → card 跟随卡片')
    assert.equal(back.topicId, '')
    // Unchanged target keeps the stored projectId (no surprise moves on unrelated edits).
    assert.equal(ctx.o.saveSchedule({ id: sch.id, hour: 11 }).projectId, ctx.p1.id)
  } finally {
    ctx.close()
  }
})

test('A5 listSchedules：卡片定时只读透出管理话题 targetTopicId / Name / Archived，不改 targetState、不自动停用', async () => {
  const ctx = await setup()
  try {
    const mgr = ctx.topic('管理话题')
    const card = await ctx.card('被管理的卡', ctx.p1.id, mgr.id)
    const loose = await ctx.card('无话题的卡', ctx.p1.id)
    const sch = ctx.o.saveSchedule({ todoId: card.id, frequency: 'hourly', minute: 0 })
    const sch2 = ctx.o.saveSchedule({ todoId: loose.id, frequency: 'hourly', minute: 0 })
    const tsch = ctx.o.saveSchedule({ target: 'topic', topicId: mgr.id, frequency: 'hourly', minute: 0 })
    let row = ctx.db.listSchedules().find(s => s.id === sch.id)
    assert.equal(ctx.db.getTodo(card.id).topicId, mgr.id)
    assert.deepEqual([row.targetTopicId, row.targetTopicName, row.targetTopicArchived], [mgr.id, '管理话题', false])
    await ctx.archiveAndSweep(mgr.id)
    row = ctx.db.listSchedules().find(s => s.id === sch.id)
    assert.equal(row.targetTopicArchived, true)
    assert.equal(row.targetState, 'ok', 'targetState 仍只表示卡片本身')
    assert.equal(ctx.db.getSchedule(sch.id).enabled, true, '卡片定时不因管理话题归档被停用')
    const r2 = ctx.db.listSchedules().find(s => s.id === sch2.id)
    assert.deepEqual([r2.targetTopicId, r2.targetTopicName, r2.targetTopicArchived], ['', '', false])
    const tr = ctx.db.listSchedules().find(s => s.id === tsch.id)
    assert.equal('targetTopicArchived' in tr, false, '话题定时不带这组字段')
    // The RPC the page uses carries the same fields.
    const viaRpc = (await ctx.engine.dispatchRpc('list-schedules', {})).schedules.find(s => s.id === sch.id)
    assert.equal(viaRpc.targetTopicArchived, true)
  } finally {
    ctx.close()
  }
})

test('A6 schedule-engine 导出：目标失效原因判定只认两条话题失效原因', () => {
  assert.equal(typeof engineMod.isScheduleTargetGoneReason, 'function')
  assert.equal(engineMod.isScheduleTargetGoneReason(ARCHIVED_REASON), true)
  assert.equal(engineMod.isScheduleTargetGoneReason('目标话题不存在（已删除），调度已自动停用'), true)
  assert.equal(engineMod.isScheduleTargetGoneReason('额度探测 6 次仍未恢复，已自动停用'), false)
  assert.equal(engineMod.isScheduleTargetGoneReason(''), false)
})

test('A7 MCP 调度工具语义：list_schedules 透出卡片管理话题字段；update_schedule 不误伤停用编辑、拒绝启用已归档话题规则', async () => {
  const ctx = await setup()
  try {
    const listTool = ctx.engine.tools.get('list_schedules')
    const createTool = ctx.engine.tools.get('create_schedule')
    const updateTool = ctx.engine.tools.get('update_schedule')
    const dead = ctx.topic('MCP 已归档话题')
    const card = await ctx.card('MCP 关联卡', ctx.p1.id, dead.id)
    const topicSch = ctx.o.saveSchedule({ target: 'topic', topicId: dead.id, frequency: 'daily', hour: 9, minute: 0 })
    const createdRes = await createTool.execute({ todo_id: card.id, frequency: 'daily', hour: 10, minute: 0 })
    assert.equal(createdRes.ok, true)
    const cardSch = createdRes.data.schedule
    assert.equal(cardSch.target, 'card')
    await ctx.archiveAndSweep(dead.id)

    const listRes = await listTool.execute({})
    assert.equal(listRes.ok, true)
    const listed = listRes.data.schedules
    const cardRow = listed.find(s => s.id === cardSch.id)
    assert.deepEqual([cardRow.targetTopicId, cardRow.targetTopicName, cardRow.targetTopicArchived], [dead.id, 'MCP 已归档话题', true])
    assert.equal('targetTopicArchived' in listed.find(s => s.id === topicSch.id), false)

    // update_schedule does not expose topic_id: disabling / editing note on an archived topic rule still succeeds without clearing disabledReason.
    const editRes = await updateTool.execute({ schedule_id: topicSch.id, note: '保持停用仅改备注', enabled: false })
    assert.equal(editRes.ok, true)
    assert.equal(editRes.data.schedule.enabled, false)
    assert.equal(editRes.data.schedule.note, '保持停用仅改备注')
    assert.equal(editRes.data.schedule.disabledReason, ARCHIVED_REASON)

    // Re-enabling an archived topic schedule via update_schedule is rejected with the archived-topic guard message.
    const enableRes = await updateTool.execute({ schedule_id: topicSch.id, enabled: true })
    assert.equal(enableRes.ok, false)
    assert.match(enableRes.error, /目标话题已归档，不能为它创建或启用定时推进/)
  } finally {
    ctx.close()
  }
})

// ---------------------------------------------------------------- front end: pure helpers

const live1 = { id: 'topic-live-1', title: '第一个活话题' }
const live2 = { id: 'topic-live-2', title: '第二个活话题' }
const card1 = { id: 'td-1', number: 1, title: '卡一' }
const card2 = { id: 'td-2', number: 2, title: '卡二' }

test('F1 编辑已归档 / 已删除话题定时：选中值为空 + stale，占位存在，第 1 项不是当前值（选它必触发 onChange）', () => {
  for (const targetState of ['archived', 'missing']) {
    const sch = { id: 's', target: 'topic', topicId: 'topic-dead', targetName: '旧话题', targetState, enabled: false, disabledReason: ARCHIVED_REASON }
    const sel = sv.resolveScheduleEditSelection(sch, { topics: [live1, live2], todos: [card1] })
    assert.equal(sel.target, 'topic')
    assert.equal(sel.topicId, '', '不保留失效旧 ID')
    assert.equal(sel.stale.topic, true)
    assert.equal(sel.previousName, '旧话题')
    assert.equal(sel.todoId, 'td-1', '另一侧默认值是真实选项，不会假选中')
    const view = sv.scheduleSelectView(sel.topicId, [live1, live2], { stale: sel.stale.topic })
    assert.deepEqual([view.value, view.valid, view.placeholder], ['', false, true])
    assert.notEqual(view.value, view.options[0].id, '列表第 1 项不是当前值')
    // After the user picks option 1 the select is valid, the placeholder stays (disabled) so the select does not remount.
    const picked = sv.scheduleSelectView(live1.id, [live1, live2], { stale: true })
    assert.deepEqual([picked.value, picked.valid, picked.placeholder], [live1.id, true, true])
  }
  assert.equal(sv.scheduleTargetProblem({ target: 'topic', topicId: '' }, { topics: [live1] }), 'empty')
  assert.equal(sv.scheduleTargetProblem({ target: 'topic', topicId: 'topic-dead' }, { topics: [live1] }), 'invalid')
  assert.equal(sv.scheduleTargetProblem({ target: 'topic', topicId: live1.id }, { topics: [live1] }), '')
})

test('F2 卡片兄弟路径 + 弹窗内切换 target：失效 todoId 置空、切换时不残留失效值', () => {
  const sch = { id: 's', target: 'card', todoId: 'td-gone', targetName: '', targetState: 'missing', enabled: true }
  const sel = sv.resolveScheduleEditSelection(sch, { topics: [live1], todos: [card1, card2] })
  assert.deepEqual([sel.target, sel.todoId, sel.stale.card, sel.topicId], ['card', '', true, live1.id])
  assert.equal(sv.scheduleSelectView('', [card1, card2], { stale: true }).placeholder, true)
  assert.equal(sv.scheduleTargetProblem({ target: 'card', todoId: 'td-gone' }, { todos: [card1] }), 'invalid')
  // switching kinds: a dead id on the side being entered is blanked
  assert.deepEqual(sv.normalizeScheduleTargetIds({ topicId: 'topic-dead', todoId: card2.id }, { topics: [live1], todos: [card1, card2] }), { topicId: '', todoId: card2.id })
  // valid target outside the loaded page (backend says ok) → kept as an extra option, no placeholder
  const far = sv.resolveScheduleEditSelection({ target: 'card', todoId: 'td-old', targetName: '#900 很早的卡', targetState: 'ok' }, { todos: [card1] })
  assert.deepEqual([far.todoId, far.stale.card, far.extra.card], ['td-old', false, { id: 'td-old', optionLabel: '#900 很早的卡' }])
  const farView = sv.scheduleSelectView(far.todoId, [card1], { extra: far.extra.card })
  assert.deepEqual([farView.value, farView.placeholder, farView.options.length], ['td-old', false, 2])
  const farOnlyView = sv.scheduleSelectView(far.todoId, [], { extra: far.extra.card })
  assert.deepEqual([farOnlyView.value, farOnlyView.valid, farOnlyView.placeholder, farOnlyView.options.length], ['td-old', true, false, 1])
  assert.equal(sv.scheduleTargetProblem({ target: 'card', todoId: 'td-old' }, { todos: [card1], extra: far.extra }), '')
  // a live, listed target is untouched
  const ok = sv.resolveScheduleEditSelection({ target: 'topic', topicId: live2.id, targetState: 'ok' }, { topics: [live1, live2] })
  assert.deepEqual([ok.topicId, ok.stale.topic], [live2.id, false])
})

test('F3「保存并重新启用」只对停用且目标失效 / 有停用原因的规则出现', () => {
  const ctx = { topics: [live1] }
  assert.equal(sv.scheduleNeedsReenableOffer({ target: 'topic', topicId: 'x', targetState: 'archived', enabled: false }, ctx), true)
  assert.equal(sv.scheduleNeedsReenableOffer({ target: 'topic', topicId: live1.id, targetState: 'ok', enabled: false, disabledReason: ARCHIVED_REASON }, ctx), true)
  assert.equal(sv.scheduleNeedsReenableOffer({ target: 'topic', topicId: live1.id, targetState: 'ok', enabled: false, disabledReason: '' }, ctx), false, '用户手动停用的不提供')
  assert.equal(sv.scheduleNeedsReenableOffer({ target: 'topic', topicId: 'x', targetState: 'archived', enabled: true }, ctx), false)
})

test('F4 卡片定时管理话题已归档预警；旧内核缺字段安静降级（无文案、无 undefined）', () => {
  const named = sv.scheduleTargetView({ target: 'card', todoId: 'td-1', targetName: '#1 卡', targetState: 'ok', targetTopicId: 'topic-m', targetTopicName: '管理话题', targetTopicArchived: true })
  assert.equal(named.topicWarning, '所属管理话题「管理话题」已归档，触发后通知可能无法送达')
  assert.equal(named.state, 'ok')
  assert.equal(named.warning, '')
  const unnamed = sv.scheduleTargetView({ target: 'card', todoId: 'td-1', targetName: '#1 卡', targetTopicArchived: true })
  assert.equal(unnamed.topicWarning, zh['schedule.cardTopicArchived'])
  const legacy = sv.scheduleTargetView({ target: 'card', todoId: 'td-1', targetName: '#1 卡', targetState: 'ok' })
  assert.equal(legacy.topicWarning, '', '旧内核：无字段 → 无提示')
  assert.equal(sv.scheduleTargetView({ target: 'card', todoId: 'td-1', targetName: '#1 卡', targetTopicArchived: false }).topicWarning, '')
  assert.equal(sv.scheduleTargetView({ target: 'topic', topicId: 'x', targetName: 't', targetTopicArchived: true }).topicWarning, '', '话题定时不显示')
  for (const k of ['schedule.cardTopicArchived', 'schedule.cardTopicArchivedNamed', 'schedules.pickTopicAgain', 'schedules.pickCardAgain', 'schedules.saveAndReenable', 'schedules.previousTargetGone']) {
    assert.ok(zh[k] && en[k], k)
  }
})

test('F5 源码契约：两个 <select> 都在失效时绑定空值并渲染 disabled 占位；保存走校验与 enabled:true 恢复', () => {
  const src = readFileSync(join(repo, 'frontend/src/components/SchedulesView.jsx'), 'utf8')
  assert.match(src, /<option value="" disabled data-testid="schedule-topic-placeholder">/)
  assert.match(src, /<option value="" disabled data-testid="schedule-todo-placeholder">/)
  assert.match(src, /value=\{topicSel\.value\}/)
  assert.match(src, /value=\{cardSel\.value\}/)
  assert.match(src, /resolveScheduleEditSelection\(sch, \{ topics, todos \}\)/)
  assert.match(src, /scheduleTargetProblem\(/)
  assert.match(src, /targetEdit\?\.reenableOffer && reenable \? \{ enabled: true \}/)
  assert.doesNotMatch(src, /setTopicId\(sch\.topicId \|\| topics\[0\]/, '旧的假选中写法已移除')
})

// ---------------------------------------------------------------- real Chromium, isolated kernel

function legacySchedulesShim() {
  // ?legacy=1: an older kernel — list-schedules without the targetTopicId / targetTopicName / targetTopicArchived fields.
  if (!location.search.includes('legacy=1')) return
  const orig = window.fetch.bind(window)
  window.fetch = async (...args) => {
    const res = await orig(...args)
    const url = String(args[0]?.url || args[0] || '')
    if (!url.includes('/api/rpc/list-schedules')) return res
    const body = await res.clone().json().catch(() => null)
    if (!body?.result?.schedules) return res
    for (const s of body.result.schedules) { delete s.targetTopicId; delete s.targetTopicName; delete s.targetTopicArchived }
    return new Response(JSON.stringify(body), { status: res.status, statusText: res.statusText, headers: res.headers })
  }
  window.addEventListener('error', e => { (window.__pageErrors ||= []).push(String(e.message)) })
}

renderTest('E 真渲染：编辑已归档话题定时不假选中第 1 项 → 选第 1 项触发 onChange → 保存并重新启用 → 红警消失、topicId 切换；卡片管理话题预警 + 旧内核降级', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 110000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-sched-stale-ui-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    await rpc(kernel.base, 'save-settings', { onboardingCompleted: true })
    const deadId = (await rpc(kernel.base, 'create-topic', { title: '将归档的巡检话题' })).result.topic.id
    const liveA = (await rpc(kernel.base, 'create-topic', { title: '活跃话题甲' })).result.topic.id
    const liveB = (await rpc(kernel.base, 'create-topic', { title: '活跃话题乙' })).result.topic.id
    const sch = (await rpc(kernel.base, 'save-schedule', { target: 'topic', topicId: deadId, frequency: 'weekly', weekday: 0, hour: 3, minute: 30, enabled: true, note: '每周巡检' })).result.schedule
    // Card rule whose managing topic gets archived.
    const project = (await rpc(kernel.base, 'add-project', { name: 'ui-schedules', defaultBranch: 'main' })).result.project
    const mgr = (await rpc(kernel.base, 'create-topic', { title: '卡片的管理话题', projectId: project.id })).result.topic.id
    const todo = (await rpc(kernel.base, 'create-todo', { projectId: project.id, title: '定时卡', kind: 'research', spec: 'x', topicId: mgr })).result.todo
    const cardSch = (await rpc(kernel.base, 'save-schedule', { target: 'card', todoId: todo.id, frequency: 'daily', hour: 9, minute: 0, enabled: true })).result.schedule
    await rpc(kernel.base, 'archive-topic', { topicId: deadId, archived: true })
    await rpc(kernel.base, 'archive-topic', { topicId: mgr, archived: true })
    // --no-engine runs no scheduler tick: write the row the way the sweep + trigger leave it (isolated temp DB only).
    const sql = new DatabaseSync(join(kernel.dataDir, 'infinite-code.sqlite'))
    sql.exec('PRAGMA busy_timeout = 5000')
    sql.prepare('UPDATE schedules SET enabled = 0, next_run_at = 0, disabled_reason = ?, last_status = ? WHERE id = ?').run(ARCHIVED_REASON, `disabled: ${ARCHIVED_REASON}`, sch.id)
    sql.close()
    const before = (await rpc(kernel.base, 'list-schedules', {})).result.schedules
    assert.equal(before.find(s => s.id === sch.id).targetState, 'archived')
    assert.equal(before.find(s => s.id === cardSch.id).targetTopicArchived, true)

    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${legacySchedulesShim})();` })
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    const openSchedules = async url => {
      await send('Page.navigate', { url })
      await waitFor(() => evaluate(`!!document.querySelector('.ic-shell[data-ic-ready="true"] button[aria-label="${zh['nav.schedules']}"]')`), 'shell')
      await evaluate(`document.querySelector('button[aria-label="${zh['nav.schedules']}"]').click()`)
      await waitFor(() => evaluate(`!!document.querySelector('[data-testid="schedule-row-${sch.id}"]') && !!document.querySelector('[data-testid="schedule-row-${cardSch.id}"]')`), 'schedule rows')
    }
    await openSchedules(`${kernel.base}/?theme=light&welcome=0`)

    // E1 list: red warning on the archived-topic rule, amber managing-topic warning on the card rule
    const rowText = id => evaluate(`document.querySelector('[data-testid="schedule-row-${id}"] [data-testid="schedule-target-warning"]')?.textContent || ''`)
    assert.match(await rowText(sch.id), /已归档/)
    const cardWarn = await evaluate(`document.querySelector('[data-testid="schedule-row-${cardSch.id}"] [data-testid="schedule-card-topic-warning"]')?.textContent || ''`)
    assert.equal(cardWarn, '所属管理话题「卡片的管理话题」已归档，触发后通知可能无法送达')

    // E2 open edit: placeholder selected (value ''), option 1 is a live topic but NOT selected
    await evaluate(`document.querySelector('[data-testid="btn-edit-schedule-${sch.id}"]').click()`)
    await waitFor(() => evaluate(`!!document.querySelector('[data-testid="schedule-topic-select"]')`), 'edit modal')
    const sel0 = await evaluate(`(() => { const s = document.querySelector('[data-testid="schedule-topic-select"]'); return {
      value: s.value, index: s.selectedIndex, first: { value: s.options[0].value, disabled: s.options[0].disabled, text: s.options[0].text },
      second: s.options[1]?.value, ids: [...s.options].map(o => o.value), hint: document.querySelector('[data-testid="schedule-stale-target-hint"]')?.textContent || '',
      reenable: !!document.querySelector('[data-testid="schedule-reenable"]'), reenableDisabled: document.querySelector('[data-testid="schedule-reenable"]')?.disabled } })()`)
    assert.equal(sel0.value, '')
    assert.equal(sel0.index, 0)
    assert.deepEqual(sel0.first, { value: '', disabled: true, text: zh['schedules.pickTopicAgain'] })
    assert.ok(!sel0.ids.includes(deadId), '已归档话题不在选项里')
    assert.ok([liveA, liveB].includes(sel0.second), JSON.stringify(sel0))
    assert.match(sel0.hint, /将归档的巡检话题/)
    assert.deepEqual([sel0.reenable, sel0.reenableDisabled], [true, true], '没选有效目标前不能勾选重新启用')

    // E3 saving without choosing: the browser's `required` check blocks it — no RPC, row unchanged
    await evaluate(`document.querySelector('.ic-modal-foot button[type="submit"]').click()`)
    await new Promise(r => setTimeout(r, 300))
    assert.equal((await rpc(kernel.base, 'list-schedules', {})).result.schedules.find(s => s.id === sch.id).topicId, deadId)

    // E4 choose option 1 (the first live topic): a real change → onChange → React state; tick "save and re-enable"; save
    const firstId = sel0.second
    await evaluate(`(() => { const s = document.querySelector('[data-testid="schedule-topic-select"]'); s.focus(); s.selectedIndex = 1; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await waitFor(() => evaluate(`document.querySelector('[data-testid="schedule-reenable"]')?.disabled === false`), 'onChange reached React (re-enable unlocked)')
    assert.equal(await evaluate(`document.querySelector('[data-testid="schedule-topic-select"]').value`), firstId)
    await evaluate(`document.querySelector('[data-testid="schedule-reenable"]').click()`)
    await waitFor(() => evaluate(`document.querySelector('[data-testid="schedule-reenable"]').checked === true`), 'ticked')
    await evaluate(`document.querySelector('.ic-modal-foot button[type="submit"]').click()`)
    await waitFor(() => evaluate(`!document.querySelector('.ic-modal')`), 'modal closed after save')
    const after = (await rpc(kernel.base, 'list-schedules', {})).result.schedules.find(s => s.id === sch.id)
    assert.deepEqual([after.topicId, after.enabled, after.disabledReason, after.lastStatus, after.targetState], [firstId, true, '', '', 'ok'])
    assert.equal(after.note, '每周巡检', '其它字段原样保留')

    // E5 list: red warning gone, row shows the new topic name, switch on
    await waitFor(async () => (await rowText(sch.id)) === '', 'warning gone')
    const rowNow = await evaluate(`(() => { const r = document.querySelector('[data-testid="schedule-row-${sch.id}"]'); return { name: r.querySelector('.ic-sched-target-name').textContent, on: r.querySelector('.ic-switch input').checked } })()`)
    assert.match(rowNow.name, firstId === liveA ? /活跃话题甲/ : /活跃话题乙/)
    assert.equal(rowNow.on, true)

    // E6 old kernel (no targetTopic* fields): no managing-topic warning, no stray text, no page errors
    await openSchedules(`${kernel.base}/?theme=light&welcome=0&legacy=1`)
    assert.equal(await evaluate(`!!document.querySelector('[data-testid="schedule-card-topic-warning"]')`), false)
    assert.doesNotMatch(await evaluate('document.body.innerText'), /undefined|null|NaN/)
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
