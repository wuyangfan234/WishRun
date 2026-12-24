// @tier render @area schedules board
// Board "To do" lane: a separate "Scheduled" section (card-level + topic-level schedules) pinned atop the lane,
// with compact two-row entries. The library is loaded with existsSync + dynamic import(), so on a tree without it
// every case fails on its own instead of the whole file failing to import.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { getZonedParts } from '../src/core/schedule-engine.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import * as i18n from '../frontend/src/lib/i18n/index.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const LIB = new URL('../frontend/src/lib/board-scheduled.js', import.meta.url)
const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
async function lib() {
  assert.ok(existsSync(LIB), 'frontend/src/lib/board-scheduled.js exists')
  return import(LIB.href)
}
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet } }
const memStore = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m } }
const withLocale = (lang, fn) => {
  i18n.writeLocale(lang, memStore())
  try { return fn() } finally { i18n.writeLocale('zh', memStore()) }
}

const DAY = 86400000
const NOW = Date.parse('2026-12-17T03:26:00Z') // 11:26 Asia/Shanghai
const card = (id, extra = {}) => ({ id, number: Number(id.replace(/\D/g, '')) || 1, title: `卡 ${id}`, phase: 'todo', kind: 'research', projectId: 'p-a', ...extra })
const sch = (id, extra = {}) => ({ id, enabled: true, target: 'card', frequency: 'daily', hour: 9, minute: 0, weekday: 1, runAtIso: '', note: '', nextRunAt: 0, retryAt: 0, projectId: 'p-a', todoId: '', topicId: '', ...extra })

// ---------------------------------------------------------------- P: pure functions

test('P1 card entries: enabled rules of all four frequencies; disabled / topic rules do not count; queued / confirm / alert cards stay regular', async () => {
  const m = await lib()
  for (const frequency of ['hourly', 'daily', 'weekly', 'once']) {
    const c = card('c1')
    const entry = m.cardScheduledEntry(c, [sch('s1', { todoId: 'c1', frequency, nextRunAt: NOW + DAY, runAtIso: '2027-03-09T09:00' })])
    assert.equal(entry?.kind, 'card', frequency)
    assert.equal(entry.scheduleCount, 1)
  }
  assert.equal(m.cardScheduledEntry(card('c1'), [sch('s1', { todoId: 'c1', enabled: false })]), null, 'disabled rule')
  assert.equal(m.cardScheduledEntry(card('c1'), [sch('s1', { todoId: 'c1', enabled: 0 })]), null)
  assert.equal(m.cardScheduledEntry(card('c1'), [sch('s1', { todoId: 'c1', target: 'topic', topicId: 't1' })]), null, 'topic rule is not a card rule')
  assert.ok(m.cardScheduledEntry(card('c1'), [sch('s1', { todoId: 'c1', target: '' })]), 'empty target means card')
  assert.ok(m.cardScheduledEntry(card('c1'), [sch('s1', { todoId: 'c1', target: undefined })]))
  assert.equal(m.cardScheduledEntry(card('c1'), [sch('s1', { todoId: 'c2' })]), null, 'rule of another card')
  const rules = [sch('s1', { todoId: 'c1' })]
  for (const phase of ['queued', 'confirm', 'building', 'review']) assert.equal(m.cardScheduledEntry(card('c1', { phase }), rules), null, phase)
  const alerts = [
    { kind: 'deploy', gateOwner: 'human', deployApprovedAt: 0 },
    { deliverable: { delivered: false } },
    { stall: { suspicious: true } },
    { hasQuestion: true },
  ]
  for (const a of alerts) assert.equal(m.cardScheduledEntry(card('c1', a), rules), null, JSON.stringify(a))
  assert.ok(m.cardScheduledEntry(card('c1', { kind: 'deploy', gateOwner: 'human', deployApprovedAt: 5 }), rules), 'approved deploy card')
  assert.ok(m.cardScheduledEntry(card('c1', { deliverable: { delivered: true } }), rules))
})

test('P2 several rules: primary = earliest future trigger, else the first; scheduleCount and tooltip summary', async () => {
  const m = await lib()
  const rules = [
    sch('s1', { todoId: 'c1', frequency: 'weekly', weekday: 0, hour: 3, minute: 30, nextRunAt: NOW + 3 * DAY }),
    sch('s2', { todoId: 'c1', frequency: 'daily', hour: 9, minute: 5, nextRunAt: NOW + DAY / 2 }),
    sch('s3', { todoId: 'c1', frequency: 'once', nextRunAt: 0 }),
    sch('s4', { todoId: 'c1', enabled: false, nextRunAt: NOW + 1000 }),
  ]
  const e = m.cardScheduledEntry(card('c1'), rules)
  assert.equal(e.schedule.id, 's2')
  assert.equal(e.scheduleCount, 3, 'disabled rule is not counted')
  assert.equal(e.nextRunAt, NOW + DAY / 2)
  assert.equal(m.pickPrimarySchedule([sch('a'), sch('b')]).primary.id, 'a', 'no nextRunAt anywhere: the first rule')
  const tip = m.scheduledEntryTooltip(e, { nowMs: NOW })
  assert.match(tip, /^#1 卡 c1/)
  assert.match(tip, /频率：每天 09:05/)
  assert.match(tip, /下次触发：2026\/12\/17 23:26（北京时间）/)
  assert.match(tip, /共 3 条启用中的定时：/)
  assert.match(tip, /· 每周日 03:30/)
  assert.doesNotMatch(tip, /\dT\d/)
  const retry = m.scheduledEntryTooltip(m.cardScheduledEntry(card('c1'), [sch('s9', { todoId: 'c1', retryAt: Date.parse('2026-12-18T00:00:00Z') })]), { nowMs: NOW })
  assert.match(retry, /重试时间：2026\/12\/18 08:00（北京时间）/)
})

const topics = () => new Map([
  ['t-a', { id: 't-a', title: '周报汇总', projectId: 'p-a', archived: false }],
  ['t-b', { id: 't-b', title: '乙话题', projectId: 'p-b', archived: false }],
  ['t-x', { id: 't-x', title: '已归档话题', projectId: 'p-a', archived: true }],
])
const tsch = (id, extra = {}) => sch(id, { target: 'topic', todoId: '', topicId: 't-a', targetState: 'ok', targetName: '周报汇总', ...extra })

test('P3 topic entries: enabled and target alive only; disabled / archived / missing / locally archived are left out', async () => {
  const m = await lib()
  const base = { topicsById: topics(), boardScope: 'all' }
  const ids = list => m.topicScheduleEntries(list, base).map(e => e.schedule.id)
  assert.deepEqual(ids([tsch('ok')]), ['ok'])
  assert.deepEqual(ids([tsch('off', { enabled: false })]), [])
  assert.deepEqual(ids([tsch('arch', { targetState: 'archived' })]), [])
  assert.deepEqual(ids([tsch('miss', { targetState: 'missing' })]), [])
  assert.deepEqual(ids([tsch('local-arch', { topicId: 't-x' })]), [], 'archived in topicsById')
  assert.deepEqual(ids([tsch('no-topic', { topicId: '' })]), [])
  assert.deepEqual(ids([tsch('card', { target: 'card', todoId: 'c1' })]), [], 'card rule is not a topic entry')
  // topic not in a non-empty map (paged out): kept only when the kernel says the target is alive
  assert.deepEqual(ids([tsch('paged', { topicId: 't-zz', targetState: 'ok', targetName: '翻页外话题' })]), ['paged'])
  assert.deepEqual(ids([tsch('paged2', { topicId: 't-zz', targetState: undefined })]), [])
  // empty map (old snapshot / no topics yet) keeps it
  assert.deepEqual(m.topicScheduleEntries([tsch('e', { topicId: 't-zz', targetState: undefined })], { topicsById: new Map() }).map(e => e.schedule.id), ['e'])
  const [entry] = m.topicScheduleEntries([tsch('ok', { note: '' })], base)
  assert.equal(entry.title, '周报汇总', 'empty note falls back to the topic title')
  assert.equal(entry.hasNote, false)
  assert.equal(m.topicScheduleEntries([tsch('n', { topicId: 't-zz', note: '', targetName: '' })], { topicsById: new Map() })[0].title, 't-zz', 'last fallback: topicId')
})

test('P4 project scope: all projects keep everything; one project follows the target topic\'s own projectId (a stale schedule.projectId is ignored)', async () => {
  const m = await lib()
  const list = [
    tsch('a'),
    tsch('stale', { projectId: 'p-old' }), // topic t-a lives in p-a, schedule still says p-old
    tsch('b', { topicId: 't-b', projectId: 'p-b' }),
    tsch('paged', { topicId: 't-zz', projectId: 'p-b', targetState: 'ok' }),
    tsch('none', { topicId: 't-zz', projectId: '', targetState: 'ok' }),
  ]
  const ids = opts => m.topicScheduleEntries(list, { topicsById: topics(), ...opts }).map(e => e.schedule.id)
  assert.deepEqual(ids({ boardScope: 'all', activeProjectId: 'p-a' }), ['a', 'stale', 'b', 'paged', 'none'])
  assert.deepEqual(ids({ boardScope: 'project', activeProjectId: 'p-a' }), ['a', 'stale'])
  assert.deepEqual(ids({ boardScope: 'project', activeProjectId: 'p-b' }), ['b', 'paged'], 'the stale p-old does not follow into p-b / p-old')
  assert.deepEqual(ids({ boardScope: 'project', activeProjectId: 'p-old' }), [])
  assert.deepEqual(ids({ boardScope: 'project', activeProjectId: '' }), ['a', 'stale', 'b', 'paged', 'none'], 'no selected project keeps everything')
  const [stale] = m.topicScheduleEntries([list[1]], { topicsById: topics() })
  assert.equal(stale.projectId, 'p-a')
})

test('P5 topic headline: first line / first sentence of the note, whitespace collapsed, capped; empty note falls back to the topic', async () => {
  const m = await lib()
  assert.equal(m.scheduleNoteHeadline('  每周依赖巡检。逐条核对锁文件'), '每周依赖巡检')
  assert.equal(m.scheduleNoteHeadline('\n\n   数据库备份   季度演练\n第二行'), '数据库备份 季度演练')
  assert.equal(m.scheduleNoteHeadline('Weekly dependency sweep. check all'), 'Weekly dependency sweep. check all', 'ASCII period does not cut')
  assert.equal(m.scheduleNoteHeadline('；只有分号开头'), '；只有分号开头')
  assert.equal(m.scheduleNoteHeadline('每周依赖巡检与自动整理（周一）：逐项核对锁文件并更新'), '每周依赖巡检与自动整理（周一）', 'text after a title-ending full-width colon is the body')
  assert.equal(m.scheduleNoteHeadline('说明：先跑巡检'), '说明：先跑巡检', 'colon after a short prefix does not cut')
  assert.equal(m.scheduleNoteHeadline('07:30 daily check'), '07:30 daily check', 'ASCII colon does not cut')
  assert.equal(m.scheduleNoteHeadline(''), '')
  assert.equal(m.scheduleNoteHeadline(null), '')
  const long = 'x'.repeat(200)
  assert.equal(m.scheduleNoteHeadline(long).length, m.SCHEDULE_HEADLINE_MAX)
  assert.ok(m.scheduleNoteHeadline(long).endsWith('…'))
  const entries = m.topicScheduleEntries([
    tsch('dep', { note: '每周依赖巡检。逐条核对' }),
    tsch('backup', { note: '数据库备份季度演练\n执行恢复脚本' }),
  ], { topicsById: topics() })
  assert.deepEqual(entries.map(e => e.title), ['每周依赖巡检', '数据库备份季度演练'], 'two schedules on one topic get different headlines')
  assert.deepEqual(entries.map(e => e.topicTitle), ['周报汇总', '周报汇总'])
})

test('P6 filters: kind / Agent / a stage other than "To do" hide topic entries; the search matches note and topic title (case-insensitive)', async () => {
  const m = await lib()
  const list = [tsch('dep', { note: '每周依赖巡检' }), tsch('backup', { note: 'Backup 季度演练' })]
  const ids = filters => m.topicScheduleEntries(list, { topicsById: topics(), filters }).map(e => e.schedule.id)
  const F = { search: '', stage: 'all', kind: 'all', agentId: 'all' }
  assert.deepEqual(ids(F), ['dep', 'backup'])
  assert.deepEqual(ids({ ...F, kind: 'code' }), [])
  assert.deepEqual(ids({ ...F, agentId: 'agent-1' }), [])
  assert.deepEqual(ids({ ...F, agentId: 'none' }), [])
  assert.deepEqual(ids({ ...F, stage: 'queued' }), [])
  assert.deepEqual(ids({ ...F, stage: 'todo' }), ['dep', 'backup'], 'stage = To do does not hide them')
  assert.deepEqual(ids({ ...F, search: 'backup' }), ['backup'])
  assert.deepEqual(ids({ ...F, search: '  BACKUP  季度 ' }), ['backup'])
  assert.deepEqual(ids({ ...F, search: '周报' }), ['dep', 'backup'], 'matches the topic title')
  assert.deepEqual(ids({ ...F, search: 't-a' }), ['dep', 'backup'], 'matches the topic id')
  assert.deepEqual(ids({ ...F, search: '不存在' }), [])
  assert.equal(m.topicSchedulesHiddenByFilters(null), false)
  assert.equal(m.topicSchedulesHiddenByFilters({ kind: '' }), false)
})

test('P7 mixed order: by the primary rule\'s nextRunAt, entries without one last in their relative order; regular cards keep their order', async () => {
  const m = await lib()
  const cards = [card('c1'), card('c2'), card('c3', { phase: 'queued' }), card('c4'), card('c5')]
  const schedules = [
    sch('s-c2', { todoId: 'c2', nextRunAt: NOW + 5 * DAY }),
    sch('s-c3', { todoId: 'c3', nextRunAt: NOW + DAY }),
    sch('s-c4', { todoId: 'c4', nextRunAt: 0 }),
    tsch('t-late', { nextRunAt: NOW + 9 * DAY }),
    tsch('t-soon', { nextRunAt: NOW + DAY }),
    tsch('t-none', { nextRunAt: 0 }),
  ]
  const v = m.buildTodoScheduledView({ cards, schedules, topicsById: topics(), boardScope: 'all' })
  assert.deepEqual(v.regular.map(c => c.id), ['c1', 'c3', 'c5'])
  assert.deepEqual(v.items.map(e => e.key), ['topic:t-soon', 'card:c2', 'topic:t-late', 'card:c4', 'topic:t-none'])
  assert.deepEqual([...v.scheduledIds], ['c2', 'c4'])
  assert.equal(v.topicEntries.length, 3)
  const empty = m.buildTodoScheduledView({ cards, schedules: [] })
  assert.deepEqual([empty.regular.length, empty.items.length], [5, 0])
  assert.deepEqual(m.buildTodoScheduledView({}).items, [])
})

test('P8 compact time text: zh / en, 4-digit year across years, never an ISO T; once without nextRunAt parses runAtIso', async () => {
  const m = await lib()
  const nowMs = NOW
  const once = (extra = {}) => sch('o', { frequency: 'once', ...extra })
  const zhOut = [
    m.formatScheduleCompact(sch('h', { frequency: 'hourly', minute: 5 }), { nowMs }),
    m.formatScheduleCompact(sch('d', { frequency: 'daily', hour: 9, minute: 0 }), { nowMs }),
    m.formatScheduleCompact(sch('w', { frequency: 'weekly', weekday: 0, hour: 3, minute: 30 }), { nowMs }),
    m.formatScheduleCompact(sch('w1', { frequency: 'weekly', weekday: 1, hour: 21, minute: 7 }), { nowMs }),
    m.formatScheduleCompact(once({ nextRunAt: Date.parse('2026-12-24T01:00:00Z') }), { nowMs }),
    m.formatScheduleCompact(once({ nextRunAt: Date.parse('2027-03-09T01:00:00Z') }), { nowMs }),
    m.formatScheduleCompact(once({ runAtIso: '2027-03-09T09:00' }), { nowMs }),
    m.formatScheduleCompact(once({ runAtIso: '2027-03-09 09:00' }), { nowMs }),
    m.formatScheduleCompact(once({ runAtIso: '2027-03-09T01:00:00Z' }), { nowMs }),
    m.formatScheduleCompact(once({ runAtIso: '2026-12-31T23:30+08:00' }), { nowMs }),
    m.formatScheduleCompact(once({}), { nowMs }),
  ]
  assert.deepEqual(zhOut, [
    '每小时 :05', '每天 09:00', '每周日 03:30', '每周一 21:07', '下次 12/24 09:00', '下次 2027/03/09 09:00',
    '下次 2027/03/09 09:00', '下次 2027/03/09 09:00', '下次 2027/03/09 09:00', '下次 12/31 23:30', '单次（时间未定）',
  ])
  for (const s of zhOut) assert.doesNotMatch(s, /\dT\d/)
  const enOut = withLocale('en', () => [
    m.formatScheduleCompact(sch('h', { frequency: 'hourly', minute: 5 }), { nowMs }),
    m.formatScheduleCompact(sch('d', { frequency: 'daily', hour: 9, minute: 0 }), { nowMs }),
    m.formatScheduleCompact(sch('w1', { frequency: 'weekly', weekday: 1, hour: 21, minute: 7 }), { nowMs }),
    m.formatScheduleCompact(once({ nextRunAt: Date.parse('2027-03-09T01:00:00Z') }), { nowMs }),
  ])
  assert.deepEqual(enOut, ['Hourly :05', 'Daily 09:00', 'Mon 21:07', 'Next 2027/03/09 09:00'])
  assert.equal(m.parseScheduleRunAt('garbage'), 0)
  assert.equal(m.scheduleNextRunMs(sch('d', { frequency: 'daily', runAtIso: '2027-03-09T09:00' })), 0, 'only once rules fall back to runAtIso')
  // tooltip of a topic entry: headline + note + topic + frequency + next run
  const [entry] = m.topicScheduleEntries([tsch('dep', { note: '每周依赖巡检。逐条核对', frequency: 'weekly', weekday: 0, hour: 3, minute: 30, nextRunAt: Date.parse('2026-12-19T19:30:00Z') })], { topicsById: topics() })
  assert.equal(m.scheduledEntryTooltip(entry, { nowMs }), ['每周依赖巡检', '说明：每周依赖巡检。逐条核对', '话题：周报汇总', '频率：每周日 03:30', '下次触发：2026/12/20 03:30（北京时间）'].join('\n'))
  const [bare] = m.topicScheduleEntries([tsch('bare', { note: '每周依赖巡检' })], { topicsById: topics() })
  assert.doesNotMatch(m.scheduledEntryTooltip(bare, { nowMs }), /说明：/, 'a note that is the headline is not repeated')
  assert.equal(m.scheduleNoteText('  第一行 \n\n  第二行   带空格 '), '第一行 / 第二行 带空格')
  assert.equal(m.scheduleNoteText('x'.repeat(400)).length, m.SCHEDULE_NOTE_TIP_MAX)
  const enTip = withLocale('en', () => m.scheduledEntryTooltip(entry, { nowMs }))
  assert.match(enTip, /Topic: 周报汇总/)
  assert.match(enTip, /Next run: 2026\/12\/20 03:30 \(Beijing time\)/)
})

test('P9 folded state in localStorage: expanded by default, tolerant reads and writes (private mode / quota / junk)', async () => {
  const m = await lib()
  assert.equal(m.BOARD_TODO_SCHEDULED_COLLAPSED_KEY, 'infinite-code:board-todo-scheduled-collapsed')
  const s = memStore()
  assert.equal(m.readScheduledCollapsed(s), false, 'expanded by default')
  assert.equal(m.writeScheduledCollapsed(true, s), true)
  assert.equal(s.m.get(m.BOARD_TODO_SCHEDULED_COLLAPSED_KEY), '1')
  assert.equal(m.readScheduledCollapsed(s), true)
  assert.equal(m.writeScheduledCollapsed(false, s), false)
  assert.equal(m.readScheduledCollapsed(s), false)
  s.setItem(m.BOARD_TODO_SCHEDULED_COLLAPSED_KEY, 'garbage')
  assert.equal(m.readScheduledCollapsed(s), false)
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('quota') } }
  assert.equal(m.readScheduledCollapsed(broken), false)
  assert.equal(m.writeScheduledCollapsed(true, broken), true, 'a failed write does not throw; the page keeps the state')
})

test('P10 source contract: lib imports i18n only; board wiring keeps the card contract; styles and i18n constraints', async () => {
  await lib()
  const src = read('frontend/src/lib/board-scheduled.js')
  const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map(x => x[1])
  assert.deepEqual(imports, ['./i18n/index.js'])
  assert.deepEqual(src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(l => l.replace(/\/\/.*$/, '')).filter(l => /[\u4e00-\u9fff]/.test(l)), [], 'no Chinese outside comments')

  const kb = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(kb, /^import \{ buildTodoScheduledView, formatScheduleCompact, readScheduledCollapsed, scheduledEntryTooltip, writeScheduledCollapsed \} from '\.\.\/lib\/board-scheduled\.js'$/m)
  const compact = kb.slice(kb.indexOf('function ScheduledTodoCard('), kb.indexOf('function ScheduledTopicItem('))
  for (const re of [/draggable\n/, /onDragStart=\{handleDragStart\}/, /onDragEnd=\{handleDragEnd\}/, /onClick=\{\(\) => onSelectTodo\?\.\(card\.id\)\}/,
    /data-testid=\{`todo-card-\$\{card\.id\}`\}/, /data-flip-id=\{card\.id\}/, /data-lane=\{laneId\}/, /className="ic-todo-card-title"/,
    /data-scheduled-compact="true"/, /data-scheduled-kind="card"/, /<ScheduledProjectTag/]) {
    assert.match(compact, re, String(re))
  }
  const topicItem = kb.slice(kb.indexOf('function ScheduledTopicItem('), kb.indexOf('function TodoScheduledSection('))
  assert.match(topicItem, /onClick=\{\(\) => onSelectTopic\?\.\(schedule\.topicId\)\}/)
  assert.match(topicItem, /data-testid=\{`todo-schedule-topic-\$\{schedule\.id\}`\}/)
  assert.match(topicItem, /data-scheduled-kind="topic"/)
  assert.doesNotMatch(topicItem, /draggable/)
  assert.match(kb, /data-testid="todo-scheduled-section"/)
  assert.match(kb, /data-testid="todo-scheduled-toggle"/)
  assert.match(kb, /aria-expanded=\{expanded\}/)
  assert.match(kb, /data-testid="todo-scheduled-count"/)
  // the four-lane board itself is unchanged: same columns, scheduled cards still in the todo lane's FLIP set
  assert.match(kb, /KANBAN_COLUMNS\.map\(col =>/)
  assert.match(kb, /visible: lane\.col\.id === 'done' \? lane\.cards\.slice\(0, doneLimit\) : lane\.cards,\n/)

  const wb = read('frontend/src/components/WorkbenchView.jsx')
  assert.match(wb, /<KanbanBoard\b[\s\S]*?schedules=\{state\?\.schedules\}[\s\S]*?\/>/)

  const css = read('frontend/src/styles/app.css')
  const start = css.indexOf('Board "To do" lane: "Scheduled" section')
  assert.ok(start > 0, 'app.css has the section block')
  const end = css.indexOf('@container todo-sched (max-width: 239px) {', start)
  assert.ok(end > start, 'narrow-lane container query')
  const block = css.slice(start, css.indexOf('\n}\n', end) + 2)
  assert.doesNotMatch(block.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, 'no colour literals')
  const sizes = [...block.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)]
  assert.ok(sizes.length >= 5)
  for (const px of sizes) assert.ok(Number(px[1]) >= 12, px[0])
  assert.ok(start < css.indexOf('#81 Mobile touch targets'), 'block sits before the #81 mobile block')

  const keys = Object.keys(zh).filter(k => k.startsWith('boardScheduled'))
  assert.ok(keys.length >= 19)
  for (const k of keys) {
    assert.ok(en[k], `en ${k}`)
    const vars = s => [...s.matchAll(/\{(\w+)\}/g)].map(x => x[1]).sort().join(',')
    assert.equal(vars(zh[k]), vars(en[k]), k)
  }
  for (const k of keys.filter(k => k.startsWith('boardScheduled.'))) assert.ok(src.includes(`'${k}'`), `lib uses ${k}`)
  for (const k of keys.filter(k => k.startsWith('boardScheduledSection.'))) assert.ok(kb.includes(`'${k}'`), `board uses ${k}`)
})

test('P11 unowned topic: a topic found in topicsById with an empty projectId does not fall back to a stale schedule.projectId', async () => {
  const m = await lib()
  const map = new Map([...topics(), ['t-ind', { id: 't-ind', title: '独立话题', projectId: '', archived: false }]])
  const list = [
    tsch('ind', { topicId: 't-ind', projectId: 'p-old', targetName: '独立话题' }), // unowned topic, schedule still says p-old
    tsch('paged', { topicId: 't-zz', projectId: 'p-old', targetState: 'ok', targetName: '翻页外话题' }),
  ]
  const ids = opts => m.topicScheduleEntries(list, { topicsById: map, ...opts }).map(e => e.schedule.id)
  assert.deepEqual(ids({ boardScope: 'project', activeProjectId: 'p-old' }), ['paged'], 'unowned topic stays out; a paged-out topic falls back to schedule.projectId')
  assert.deepEqual(ids({ boardScope: 'project', activeProjectId: 'p-a' }), [])
  assert.deepEqual(ids({ boardScope: 'all', activeProjectId: 'p-old' }), ['ind', 'paged'])
  const [ind, paged] = m.topicScheduleEntries(list, { topicsById: map, boardScope: 'all' })
  assert.equal(ind.projectId, '', 'no wrong project tag')
  assert.equal(paged.projectId, 'p-old')
  const [none] = m.topicScheduleEntries([tsch('none', { topicId: 't-zz', projectId: undefined, targetState: 'ok' })], { topicsById: map })
  assert.equal(none.projectId, '')
  const v = m.buildTodoScheduledView({ cards: [], schedules: list, topicsById: map, boardScope: 'project', activeProjectId: 'p-old' })
  assert.deepEqual(v.items.map(e => e.key), ['topic:paged'])
})

test('P12 once-rule tooltip: with a next run the frequency line just says Once; without one it stays "time not set"; recurring rules unchanged', async () => {
  const m = await lib()
  assert.equal(zh['boardScheduled.onceLabel'], '单次')
  assert.equal(en['boardScheduled.onceLabel'], 'Once')
  const at = Date.parse('2026-12-31T01:00:00Z')
  const cardTip = rule => m.scheduledEntryTooltip(m.cardScheduledEntry(card('c1'), [rule]), { nowMs: NOW })
  for (const rule of [sch('o1', { todoId: 'c1', frequency: 'once', nextRunAt: at }), sch('o2', { todoId: 'c1', frequency: 'once', runAtIso: '2026-12-31T09:00' })]) {
    const tip = cardTip(rule)
    assert.match(tip, /^频率：单次$/m, rule.id)
    assert.match(tip, /^下次触发：2026\/12\/31 09:00（北京时间）$/m, rule.id)
    assert.doesNotMatch(tip, /频率：.*\d{2}:\d{2}/, `${rule.id}: no time on the frequency line`)
    assert.equal((tip.match(/12\/31 09:00/g) || []).length, 1, `${rule.id}: the time appears once`)
    const enTip = withLocale('en', () => cardTip(rule))
    assert.match(enTip, /^Schedule: Once$/m, rule.id)
    assert.match(enTip, /^Next run: 2026\/12\/31 09:00 \(Beijing time\)$/m, rule.id)
    assert.equal((enTip.match(/12\/31 09:00/g) || []).length, 1)
  }
  const unset = cardTip(sch('o3', { todoId: 'c1', frequency: 'once' }))
  assert.match(unset, /^频率：单次（时间未定）$/m)
  assert.doesNotMatch(unset, /下次触发/)
  assert.match(withLocale('en', () => cardTip(sch('o3', { todoId: 'c1', frequency: 'once' }))), /^Schedule: Once \(time not set\)$/m)
  const [topicOnce] = m.topicScheduleEntries([tsch('t-once', { frequency: 'once', nextRunAt: at, note: '数据库备份季度演练' })], { topicsById: topics() })
  assert.equal(m.scheduledEntryTooltip(topicOnce, { nowMs: NOW }), ['数据库备份季度演练', '话题：周报汇总', '频率：单次', '下次触发：2026/12/31 09:00（北京时间）'].join('\n'))
  assert.match(cardTip(sch('d', { todoId: 'c1', frequency: 'daily', hour: 9, minute: 5, nextRunAt: NOW + DAY })), /^频率：每天 09:05$/m)
  assert.match(cardTip(sch('h', { todoId: 'c1', frequency: 'hourly', minute: 5, nextRunAt: NOW + DAY })), /^频率：每小时 :05$/m)
  assert.equal(m.formatScheduleCompact(sch('o1', { frequency: 'once', nextRunAt: at }), { nowMs: NOW }), '下次 12/31 09:00', 'the compact second row is unchanged')
})

test('P13 pinned: the section renders before the regular cards and gets hasRegularBelow; the dashed rule only when regular cards follow', async () => {
  await lib()
  const kb = read('frontend/src/components/KanbanBoard.jsx')
  const sec = kb.indexOf('<TodoScheduledSection\n')
  const cards = kb.indexOf('<TodoCard\n', kb.indexOf('function TodoScheduledSection('))
  assert.ok(sec > 0 && cards > 0 && sec < cards, 'section renders before the regular <TodoCard> list')
  assert.match(kb, /hasRegularBelow=\{todoRegular\.length > 0\}/)
  assert.match(kb, /has-regular-below/)
  const css = read('frontend/src/styles/app.css')
  const rule = css.match(/\.ic-kanban-col-body > \.ic-todo-sched\.has-regular-below \{([^}]*)\}/)
  assert.ok(rule, 'bottom rule of the pinned section')
  assert.match(rule[1], /border-bottom: 1px dashed var\(--border-strong\)/)
  assert.doesNotMatch(rule[1], /border-top/)
})

// ---------------------------------------------------------------- E: real Chromium (in-process kernel, no engine)

renderTest('E real render: mixed card + topic schedule section (membership / counts / order / project scope incl. a stale projectId), compact two rows, fold persistence, search opens it, click card opens the drawer, click topic opens the topic, desktop / narrow split / 360px without overflow, type >= 12px', {
  skip: !binary && 'Chromium or Chrome not found', timeout: 140000,
}, async signal => {
  const root = makeTempRoot('ic-board-sched-')
  let server = null
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), log: quiet,
    emitEvent: (type, data) => server?.broadcast?.({ type, data }),
  })
  server = createStandaloneServer({ core, log: quiet })
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    const rpc = (name, input) => core.dispatchRpc(name, input)
    await rpc('save-settings', { onboardingCompleted: true })
    const A = (await rpc('add-project', { name: 'alpha-sched', displayName: '甲项目', defaultBranch: 'main' })).project
    const B = (await rpc('add-project', { name: 'beta-sched', displayName: '乙项目', defaultBranch: 'main' })).project
    const C = (await rpc('add-project', { name: 'gamma-sched', displayName: '丙项目', defaultBranch: 'main' })).project
    const tA = (await rpc('create-topic', { title: '周报汇总', projectId: A.id })).topic
    const tB = (await rpc('create-topic', { title: '乙的话题', projectId: B.id })).topic
    const tC = (await rpc('create-topic', { title: '丙的话题', projectId: C.id })).topic
    const tArch = (await rpc('create-topic', { title: '将归档的话题', projectId: A.id })).topic
    const mk = async (projectId, title) => (await rpc('create-todo', { projectId, title, kind: 'research', spec: 'x' })).todo
    const plain = await mk(A.id, '普通待开始卡')
    const daily = await mk(A.id, '每天九点的定时卡，标题很长很长很长很长很长很长很长很长很长')
    const onceB = await mk(B.id, '乙项目单次定时卡')
    const queued = await mk(A.id, '排队中的定时卡')
    const offCard = await mk(A.id, '停用规则的卡')
    core.db.updateTodo(queued.id, { phase: 'queued' })
    // The kernel runs on the real clock, so the fixture is derived from the Shanghai calendar (the clock the board shows):
    //   - weekly rule 3 days ahead: always later than the daily 09:00 rule (<= 24h away), which stays the primary one.
    //     A fixed Wednesday 10:15 became the earliest trigger every Wednesday 09:00-10:15 and failed the '每天 09:00' check;
    //   - next year in Shanghai, not on the host: on Jan 1 a host west of it is still in the old year, and the entry
    //     would drop the year from its text.
    const today = getZonedParts(Date.now(), 'Asia/Shanghai')
    const laterWeekday = (today.weekday + 3) % 7
    const year = today.year + 1
    const save = async input => (await rpc('save-schedule', { enabled: true, ...input })).schedule
    const sDaily = await save({ target: 'card', todoId: daily.id, frequency: 'daily', hour: 9, minute: 0 })
    await save({ target: 'card', todoId: daily.id, frequency: 'weekly', weekday: laterWeekday, hour: 10, minute: 15 })
    const sOnceB = await save({ target: 'card', todoId: onceB.id, frequency: 'once', runAtIso: `${year}-03-09T09:00` })
    await save({ target: 'card', todoId: queued.id, frequency: 'daily', hour: 8, minute: 0 })
    await save({ target: 'card', todoId: offCard.id, frequency: 'daily', hour: 8, minute: 0, enabled: false })
    const sDep = await save({ target: 'topic', topicId: tA.id, frequency: 'weekly', weekday: 0, hour: 3, minute: 30, note: '每周依赖巡检。逐条核对锁文件' })
    const sBackup = await save({ target: 'topic', topicId: tA.id, frequency: 'once', runAtIso: `${year}-02-01T09:00`, note: 'Backup 季度演练\n执行恢复脚本' })
    await save({ target: 'topic', topicId: tB.id, frequency: 'daily', hour: 7, minute: 0, enabled: false, note: '停用的话题定时' })
    const sArch = await save({ target: 'topic', topicId: tArch.id, frequency: 'daily', hour: 7, minute: 0, note: '归档目标的话题定时' })
    const sC = await save({ target: 'topic', topicId: tC.id, frequency: 'hourly', minute: 45, note: '' })
    await rpc('archive-topic', { topicId: tArch.id, archived: true })
    // A schedule row can carry a stale projectId (e.g. saved before its topic moved): the topic's projectId must win.
    core.db.saveSchedule({ id: sBackup.id, projectId: B.id })
    const listed = core.db.listSchedules()
    assert.equal(listed.find(s => s.id === sBackup.id).projectId, B.id)
    assert.equal(listed.find(s => s.id === sArch.id).targetState, 'archived')
    const next = id => listed.find(s => s.id === id).nextRunAt
    const allExpected = [
      { key: daily.id, at: Math.min(next(sDaily.id), ...listed.filter(s => s.todoId === daily.id).map(s => s.nextRunAt)) },
      { key: onceB.id, at: next(sOnceB.id) }, { key: sDep.id, at: next(sDep.id) }, { key: sBackup.id, at: next(sBackup.id) }, { key: sC.id, at: next(sC.id) },
    ].sort((a, b) => a.at - b.at).map(x => x.key)

    const { port } = await server.listen(0)
    const base = `http://127.0.0.1:${port}`
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "window.addEventListener('error', e => { (window.__pageErrors ||= []).push(String(e.message)) })" })
    const viewport = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    await viewport(1440, 900)
    const q = sel => `document.querySelector(${JSON.stringify(sel)})`
    const load = async (theme = 'light') => {
      await send('Page.navigate', { url: `${base}/?theme=${theme}&welcome=0` })
      await waitFor(() => evaluate(`!!document.querySelector('.ic-shell[data-ic-ready="true"]') && !!${q('[data-testid="lane-todo"]')}`), 'board')
    }
    const section = () => evaluate(`(() => {
      const sec = ${q('[data-testid="todo-scheduled-section"]')}
      const lane = ${q('[data-testid="lane-todo"]')}
      const regular = [...lane.querySelectorAll('.ic-kanban-col-body > .ic-todo-card')].map(el => el.dataset.flipId)
      if (!sec) return { present: false, regular, count: lane.querySelector('[data-testid="lane-count-todo"]')?.textContent }
      const items = [...sec.querySelectorAll('[data-scheduled-compact="true"]')].map(el => ({ kind: el.dataset.scheduledKind, id: el.dataset.scheduledKind === 'card' ? el.dataset.flipId : el.dataset.testid.replace('todo-schedule-topic-', ''),
        text: [...el.children].map(row => row.textContent).join('\\n'), title: el.title }))
      const t = ${q('[data-testid="todo-scheduled-toggle"]')}
      return { present: true, regular, items, expanded: t.getAttribute('aria-expanded'), badge: ${q('[data-testid="todo-scheduled-count"]')}.textContent,
        count: lane.querySelector('[data-testid="lane-count-todo"]')?.textContent, empty: !!lane.querySelector('[data-testid="lane-empty-todo"]'),
        sepStyle: getComputedStyle(sec).borderBottomStyle, topStyle: getComputedStyle(sec).borderTopStyle,
        pinned: (() => { const first = lane.querySelector('.ic-kanban-col-body > .ic-todo-card'); if (!first) return null
          return { before: !!(sec.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING), gap: first.getBoundingClientRect().top - sec.getBoundingClientRect().bottom } })() }
    })()`)
    const projectRow = name => `[...document.querySelectorAll('#sidebar-projects [role="button"]')].find(el => el.textContent.includes(${JSON.stringify(name)}))`

    // ① all-projects view: mixed section, counts, order
    await load()
    await waitFor(async () => (await section()).present, 'section')
    let s = await section()
    assert.deepEqual(s.items.map(i => i.id), allExpected, 'card + topic entries by nextRunAt')
    assert.deepEqual(s.items.map(i => i.kind).sort(), ['card', 'card', 'topic', 'topic', 'topic'])
    assert.deepEqual(new Set(s.regular), new Set([plain.id, queued.id, offCard.id]), 'queued card / disabled-rule card stay regular')
    assert.equal(s.badge, '5')
    assert.equal(s.count, '8', 'lane count = 3 regular + 2 scheduled cards + 3 topic schedules')
    assert.equal(s.expanded, 'true', 'expanded by default')
    assert.equal(s.sepStyle, 'dashed', 'dashed rule under the section when regular cards follow')
    assert.equal(s.topStyle, 'none', 'no top rule')
    assert.ok(s.pinned?.before && s.pinned.gap >= 0, `section sits above the first regular card: ${JSON.stringify(s.pinned)}`)
    const byId = Object.fromEntries(s.items.map(i => [i.id, i]))
    assert.match(byId[daily.id].text, /^#\d+\s*每天九点的定时卡/)
    assert.match(byId[daily.id].text, /每天 09:00\s*\+1/)
    assert.match(byId[daily.id].text, /甲项目/, 'all-projects view shows a project tag')
    assert.match(byId[onceB.id].text, new RegExp(`下次 ${year}/03/09 09:00`))
    assert.match(byId[sDep.id].text, /^话题\s*每周依赖巡检\n/)
    assert.match(byId[sDep.id].text, /每周日 03:30/)
    assert.match(byId[sDep.id].text, /周报汇总/)
    assert.match(byId[sBackup.id].text, /^话题\s*Backup 季度演练/)
    assert.match(byId[sBackup.id].text, /甲项目/, 'a topic schedule with a stale projectId shows the topic\'s own project')
    assert.match(byId[sC.id].text, /^话题\s*丙的话题/, 'empty note falls back to the topic title')
    assert.match(byId[sC.id].text, /每小时 :45/)
    assert.match(byId[sDep.id].title, /下次触发：.*（北京时间）/)
    assert.match(byId[daily.id].title, /共 2 条启用中的定时/)
    for (const i of s.items) assert.doesNotMatch(i.text + i.title, /\dT\d/)

    // ② compact geometry: two rows, <= 65% of a regular card, type >= 12px, no overflow
    const geometry = () => evaluate(`(() => {
      const normal = ${q(`[data-testid="todo-card-${plain.id}"]`)}
      const sec = ${q('[data-testid="todo-scheduled-section"]')}
      const body = sec.closest('.ic-kanban-col-body')
      const br = body.getBoundingClientRect()
      const items = [...sec.querySelectorAll('[data-scheduled-compact="true"]')].map(el => {
        const r = el.getBoundingClientRect()
        const rows = [...el.children].filter(c => c.getBoundingClientRect().height > 0)
        const rowTops = new Set(rows.map(c => Math.round(c.getBoundingClientRect().top)))
        const when = el.querySelector('.ic-todo-sched-when')
        return { h: r.height, rows: rows.length, rowTops: rowTops.size, inside: r.left >= br.left - 0.5 && r.right <= br.right + 0.5,
          whenClipped: when.scrollWidth > when.clientWidth + 0.5, whenRight: when.getBoundingClientRect().right <= r.right + 0.5, width: r.width }
      })
      const tiny = []
      for (const el of sec.querySelectorAll('*')) {
        const own = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())
        if (own && parseFloat(getComputedStyle(el).fontSize) < 12) tiny.push(el.className + ':' + getComputedStyle(el).fontSize)
      }
      const first = body.querySelector(':scope > .ic-todo-card')
      const pin = first ? { before: !!(sec.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING), gap: first.getBoundingClientRect().top - sec.getBoundingClientRect().bottom } : null
      const cs = getComputedStyle(sec)
      const overlap = [...body.children].filter(el => el.getBoundingClientRect().height > 0).map(el => el.getBoundingClientRect())
        .some((r, i, all) => i > 0 && r.top < all[i - 1].bottom - 0.5)
      return { pin, sep: cs.borderBottomStyle, sepWidth: cs.borderBottomWidth, overlap, theme: document.documentElement.dataset.theme || '',
        normal: normal?.getBoundingClientRect().height || 0, items, tiny, doc: document.documentElement.scrollWidth - innerWidth,
        body: body.scrollWidth - body.clientWidth, lanes: document.querySelectorAll('[data-testid="kanban-grid"] > [data-testid^="lane-"]').length }
    })()`)
    // IC_BOARD_SCHED_SHOTS=<dir>: also save screenshots + the measured geometry (off by default).
    const shot = async (name, data) => {
      const dir = process.env.IC_BOARD_SCHED_SHOTS
      if (!dir) return
      mkdirSync(dir, { recursive: true })
      const { data: png } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(dir, `${name}.png`), Buffer.from(png, 'base64'))
      if (data) writeFileSync(join(dir, `${name}.json`), JSON.stringify(data, null, 2))
    }
    const checkGeometry = (g, label) => {
      assert.ok(g.items.length > 0, label)
      for (const it of g.items) {
        assert.equal(it.rows, 2, `${label}: two rows`)
        assert.equal(it.rowTops, 2, `${label}: rows do not overlap`)
        assert.ok(it.inside, `${label}: entry inside the lane`)
        assert.equal(it.whenClipped, false, `${label}: the frequency / time text is not clipped (width ${it.width})`)
        assert.ok(it.whenRight, `${label}: the time text stays inside the entry`)
      }
      assert.deepEqual(g.tiny, [], `${label}: type >= 12px`)
      if (g.pin) {
        assert.ok(g.pin.before && g.pin.gap >= 0, `${label}: section above the first regular card ${JSON.stringify(g.pin)}`)
        assert.deepEqual([g.sep, g.sepWidth], ['dashed', '1px'], `${label}: dashed rule when regular cards follow`)
      } else assert.equal(g.sep, 'none', `${label}: no dangling rule without regular cards`)
      assert.equal(g.overlap, false, `${label}: lane items do not overlap`)
      assert.ok(g.doc <= 0, `${label}: no page overflow ${g.doc}`)
      assert.ok(g.body <= 0, `${label}: no lane overflow ${g.body}`)
    }
    let g = await geometry()
    await shot('1440-split', g)
    checkGeometry(g, '1440')
    assert.equal(g.lanes, 4, 'four lanes')
    for (const it of g.items) assert.ok(it.h <= g.normal * 0.65, `compact height ${it.h} <= regular ${g.normal} x 65%`)
    await load('dark')
    await waitFor(async () => (await section()).present, 'section dark')
    g = await geometry()
    await shot('1440-dark', g)
    checkGeometry(g, '1440 dark')
    assert.ok(g.pin, 'dark: regular cards below')
    assert.equal(g.theme, 'dark', 'dark theme applied')

    // ③ click a compact card → detail drawer; click a topic entry → that topic opens
    await evaluate(`${q(`[data-testid="todo-card-${daily.id}"]`)}.click()`)
    await waitFor(() => evaluate(`!!document.querySelector('.ic-drawer[role="dialog"]') && document.querySelector('.ic-drawer[role="dialog"]').textContent.includes('每天九点的定时卡')`), 'drawer opened')
    await load()
    await waitFor(async () => (await section()).present, 'section again')
    await evaluate(`${q(`[data-testid="todo-schedule-topic-${sBackup.id}"]`)}.click()`)
    await waitFor(() => evaluate(`${q('.ic-chat-title-text')}?.textContent === '周报汇总'`), 'topic opened')
    await waitFor(() => evaluate(`${q(`[data-testid="todo-schedule-topic-${sBackup.id}"]`)}.classList.contains('is-current')`), 'topic entry marked current')
    assert.equal(await evaluate(`${q(`[data-testid="todo-schedule-topic-${sDep.id}"]`)}.tagName`), 'BUTTON')
    assert.equal(await evaluate(`${q(`[data-testid="todo-schedule-topic-${sDep.id}"]`)}.draggable`), false)
    assert.equal(await evaluate(`${q(`[data-testid="todo-card-${daily.id}"]`)}.draggable`), true)

    // ④ fold → persisted → survives a reload; the header (with count) stays
    await evaluate(`${q('[data-testid="todo-scheduled-toggle"]')}.click()`)
    await waitFor(async () => (await section()).expanded === 'false', 'folded')
    s = await section()
    assert.deepEqual([s.items.length, s.badge, s.count], [0, '5', '8'])
    assert.equal(s.sepStyle, 'dashed', 'folded: still a rule when regular cards follow')
    assert.ok(s.pinned?.before && s.pinned.gap >= 0, `folded: still above the first regular card: ${JSON.stringify(s.pinned)}`)
    assert.equal(await evaluate(`localStorage.getItem('infinite-code:board-todo-scheduled-collapsed')`), '1')
    await load()
    await waitFor(async () => (await section()).present, 'section after reload')
    assert.equal((await section()).expanded, 'false', 'still folded after a reload')
    await shot('1440-folded')

    // ⑤ a search that hits a topic schedule opens the folded section (no write); clearing it folds again
    await evaluate(`${q('[data-testid="btn-board-filter"]')}.click()`)
    await waitFor(() => evaluate(`!!${q('[data-testid="input-board-search"]')}`), 'filter pop')
    const typeSearch = v => evaluate(`(() => { const el = ${q('[data-testid="input-board-search"]')}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await typeSearch('backup')
    await waitFor(async () => { const x = await section(); return x.present && x.expanded === 'true' && x.items.length === 1 }, 'search opened the section')
    s = await section()
    await shot('1440-search', s)
    assert.deepEqual(s.items.map(i => i.id), [sBackup.id])
    assert.equal(s.count, '1')
    assert.equal(s.empty, false, 'no empty-lane placeholder when only a topic schedule matches')
    assert.equal(s.sepStyle, 'none', 'no rule without regular cards')
    assert.equal(await evaluate(`localStorage.getItem('infinite-code:board-todo-scheduled-collapsed')`), '1', 'opening by search does not write')
    await typeSearch('每天九点')
    await waitFor(async () => { const x = await section(); return x.present && x.items.length === 1 && x.items[0].id === daily.id && x.expanded === 'true' }, 'search hit a card')
    await typeSearch('')
    await waitFor(async () => { const x = await section(); return x.present && x.expanded === 'false' && x.badge === '5' }, 'back to folded')
    await evaluate(`${q('[data-testid="todo-scheduled-toggle"]')}.click()`)
    await waitFor(async () => (await section()).expanded === 'true', 'expanded again')
    assert.equal(await evaluate(`localStorage.getItem('infinite-code:board-todo-scheduled-collapsed')`), '0')
    await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))')

    // ⑥ one-project scope: topic schedules follow the topic's own project (stale projectId ignored); no project tags
    await evaluate(`localStorage.setItem('infinite-code:board-scope', 'project')`)
    await load()
    await evaluate(`${projectRow('甲项目')}.click()`)
    await waitFor(async () => { const x = await section(); return x.present && !x.items.some(i => i.id === onceB.id) && x.items.some(i => i.id === sBackup.id) }, 'scope A')
    s = await section()
    await shot('1440-project-a', s)
    assert.deepEqual(new Set(s.items.map(i => i.id)), new Set([daily.id, sDep.id, sBackup.id]))
    assert.equal(s.count, String(3 + 1 + 2))
    assert.equal(await evaluate(`document.querySelectorAll('[data-testid="todo-scheduled-section"] [data-testid="todo-sched-project"]').length`), 0, 'no project tags in one-project scope')
    await evaluate(`${projectRow('乙项目')}.click()`)
    await waitFor(async () => { const x = await section(); return x.present && x.items.length === 1 && x.items[0].id === onceB.id }, 'scope B')
    s = await section()
    assert.deepEqual([s.regular.length, s.count, s.empty, s.sepStyle], [0, '1', false, 'none'], 'no regular cards: no placeholder, no rule')
    await evaluate(`${projectRow('丙项目')}.click()`)
    await waitFor(async () => { const x = await section(); return x.present && x.items.length === 1 && x.items[0].id === sC.id }, 'scope C: topic only')
    s = await section()
    assert.deepEqual([s.regular.length, s.count, s.empty], [0, '1', false], 'a lane with only a topic schedule')
    await evaluate(`localStorage.setItem('infinite-code:board-scope', 'all')`)

    // ⑦ narrow board pane (wide chat split) and a 360px phone: same two-row entries, no overflow
    await evaluate(`localStorage.setItem('infinite-code:workbench-split', '1100')`)
    await viewport(1280, 860)
    await load()
    await waitFor(async () => (await section()).present, 'narrow split')
    // The board measures its width after the first paint: wait until the empty lanes have folded into rails.
    await waitFor(() => evaluate(`document.querySelectorAll('[data-testid^="lane-rail-"]').length === 3`), 'narrow split: empty lanes folded into rails')
    g = await geometry()
    await shot('1280-narrow-split', g)
    checkGeometry(g, 'narrow split')
    for (const it of g.items) assert.ok(it.h <= g.normal * 0.65, `narrow split: ${it.h} <= ${g.normal} x 65%`)
    await evaluate(`localStorage.removeItem('infinite-code:workbench-split')`)
    await viewport(360, 780, true)
    await load()
    await evaluate(`${q('[data-testid="phone-board"]')}.click()`)
    await waitFor(async () => (await section()).present, 'phone board')
    g = await geometry()
    await shot('360-phone', g)
    checkGeometry(g, '360px')
    for (const it of g.items) assert.ok(it.h <= g.normal * 0.65, `360: ${it.h} <= ${g.normal} x 65%`)

    // ⑧ FLIP round-trip: a scheduled card moving todo -> active -> todo flies back cleanly with zero page errors
    await viewport(1440, 900)
    await load()
    await waitFor(async () => (await section()).present, 'flip baseline')
    const tSpare = (await rpc('create-topic', { title: '触发刷新', projectId: A.id })).topic
    core.db.updateTodo(daily.id, { phase: 'building' })
    await rpc('archive-topic', { topicId: tSpare.id, archived: true })
    await waitFor(() => evaluate(`${q(`[data-flip-id="${daily.id}"]`)}?.dataset.lane === 'active'`), 'scheduled card moved to active')
    core.db.updateTodo(daily.id, { phase: 'todo' })
    await rpc('archive-topic', { topicId: tSpare.id, archived: false })
    await waitFor(() => evaluate(`!!${q(`[data-testid="todo-scheduled-section"] [data-flip-id="${daily.id}"][data-lane="todo"]`)}`), 'scheduled card flew back to scheduled section')

    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    try { await server?.close?.() } catch {}
    try { core.dispose() } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
