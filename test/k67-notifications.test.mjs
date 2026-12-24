// @tier integration @area notify
// #67 Notification engine: settings switches (db + RPC), snapshot diff on real get-state snapshots (dedup key
// stability, ≤3 per diff), channel routing (switches off = no side effects) and silent degradation of the
// browser APIs (no Web Audio / not unlocked / insecure context / permission denied).
import { zhSource } from './helpers/zh-source.mjs'
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import {
  CHIME_PRESETS,
  MAX_EVENTS_PER_DIFF,
  collectCompletionEvents,
  createNotificationCenter,
  detectCompletionEvents,
  executeNotificationPlan,
  getAudioStatus,
  getBrowserNotificationPermission,
  installAudioUnlock,
  playNotificationChime,
  requestBrowserNotificationPermission,
  resetAudioForTests,
  scheduleChime,
  showBrowserNotification,
  todoGateKind,
  unlockAudio,
} from '../frontend/src/lib/notifications.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const tmp = () => makeTempRoot('ic-k67-')
const sleep = ms => new Promise(r => setTimeout(r, ms))

afterEach(() => {
  delete globalThis.window
  resetAudioForTests()
})

// ------------------------------------------------------------------ settings

test('#67 settings: new db defaults popup=1 sound=1 browser=0; saves persist across reopen and other saves', () => {
  const dir = tmp()
  try {
    let db = openCoreDb({ dataDir: dir })
    const s0 = db.getSettings()
    assert.equal(s0.notifyPopup, true)
    assert.equal(s0.notifySound, true)
    assert.equal(s0.notifyBrowser, false)
    db.updateSettings({ notifyPopup: false, notifySound: false, notifyBrowser: true })
    assert.equal(db.updateSettings({ retentionDays: 40 }).notifyBrowser, true, 'saving another key keeps the switches')
    db.close()
    db = openCoreDb({ dataDir: dir })
    const s1 = db.getSettings()
    assert.deepEqual([s1.notifyPopup, s1.notifySound, s1.notifyBrowser], [false, false, true])
    db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#67 migration: db without the columns gets them with defaults 1/1/0, idempotent on reopen', () => {
  const dir = tmp()
  try {
    openCoreDb({ dataDir: dir }).close()
    const raw = new DatabaseSync(join(dir, 'infinite-code.sqlite'))
    for (const c of ['notify_popup', 'notify_sound', 'notify_browser']) raw.exec(`ALTER TABLE settings DROP COLUMN ${c}`)
    raw.close()
    for (let i = 0; i < 2; i++) {
      const db = openCoreDb({ dataDir: dir })
      const s = db.getSettings()
      assert.deepEqual([s.notifyPopup, s.notifySound, s.notifyBrowser], [true, true, false])
      db.close()
    }
    const ro = new DatabaseSync(join(dir, 'infinite-code.sqlite'), { readOnly: true })
    const row = ro.prepare('SELECT notify_popup AS p, notify_sound AS s, notify_browser AS b FROM settings WHERE id = 1').get()
    assert.deepEqual({ ...row }, { p: 1, s: 1, b: 0 })
    ro.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#67 RPC: get-state exposes the switches, save-settings writes them, tool count unchanged (52)', async () => {
  const dir = tmp()
  const engine = createCoreEngine({ dataDir: dir, workspaceDir: dir, log: quiet, startupRecovery: false, drainOnStartup: false })
  try {
    const st = await engine.dispatchRpc('get-state', {})
    assert.deepEqual([st.settings.notifyPopup, st.settings.notifySound, st.settings.notifyBrowser], [true, true, false])
    const saved = await engine.dispatchRpc('save-settings', { notifySound: false })
    assert.equal(saved.settings.notifySound, false)
    assert.equal(saved.state.settings.notifySound, false)
    assert.equal(saved.state.settings.notifyPopup, true)
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 52)
  } finally {
    engine.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ diff on real snapshots

async function withEngine(fn) {
  const dir = tmp()
  const engine = createCoreEngine({ dataDir: dir, workspaceDir: dir, log: quiet, startupRecovery: false, drainOnStartup: false })
  try {
    const project = engine.db.createProject({ name: 'k67', repoPath: dir })
    const topic = engine.db.createTopic({ title: '通知话题', projectId: project.id })
    const todo = engine.db.createTodo({ projectId: project.id, topicId: topic.id, title: '通知卡' })
    const snap = () => engine.dispatchRpc('get-state', {})
    await fn({ engine, db: engine.db, project, topic, todo, snap })
  } finally {
    engine.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('#67 dedup key on real get-state: repeat snapshot silent, unrelated edits silent, stale replay silent, real re-done fires again', async () => {
  await withEngine(async ({ db, todo, snap }) => {
    const center = createNotificationCenter()
    assert.equal(center.ingest(await snap()).events.length, 0, 'first snapshot is the baseline')
    db.updateTodo(todo.id, { phase: 'building' })
    await sleep(3)
    const building = await snap()
    assert.equal(center.ingest(building).events.length, 0)
    await sleep(3)
    db.updateTodo(todo.id, { phase: 'done', timeline: [...db.getTodo(todo.id).timeline, { at: Date.now(), event: '完成' }] })
    const done1 = await snap()
    const ev1 = center.ingest(done1).events
    assert.deepEqual(ev1.map(e => e.kind), ['done'])
    const key1 = ev1[0].id
    assert.equal(key1, `done:${todo.id}:${done1.todos[0].updatedAt}`)

    // same snapshot arrives again (SSE burst / two RPC responses) → nothing
    assert.equal(center.ingest(done1).events.length, 0)
    assert.equal(center.ingest(await snap()).events.length, 0)
    // stale snapshot from before done, then the fresh one again → nothing (high-water view)
    assert.equal(center.ingest(building).events.length, 0)
    assert.equal(center.ingest(done1).events.length, 0)
    // unrelated field changes on the done card (title, tags, timeline growth) → nothing
    await sleep(3)
    db.updateTodo(todo.id, { title: '通知卡（改名）', tags: ['x'] })
    db.updateTodo(todo.id, { timeline: [...db.getTodo(todo.id).timeline, { at: Date.now(), event: '备注' }] })
    assert.equal(center.ingest(await snap()).events.length, 0)

    // genuinely done again after rework → fires, with a new key
    await sleep(3)
    db.updateTodo(todo.id, { phase: 'building' })
    assert.equal(center.ingest(await snap()).events.length, 0)
    await sleep(3)
    db.updateTodo(todo.id, { phase: 'done' })
    const ev2 = center.ingest(await snap()).events
    assert.deepEqual(ev2.map(e => e.kind), ['done'])
    assert.notEqual(ev2[0].id, key1)
  })
})

test('#67 five event kinds from real snapshots: failed, gate (plan/question/merge/deliverable), chief reply, topic waiting', async () => {
  await withEngine(async ({ db, project, topic, todo, snap }) => {
    const center = createNotificationCenter()
    const t2 = db.createTodo({ projectId: project.id, topicId: topic.id, title: '方案卡' })
    const t3 = db.createTodo({ projectId: project.id, topicId: topic.id, title: '提问卡' })
    const t4 = db.createTodo({ projectId: project.id, topicId: topic.id, title: '合入卡', kind: 'code' })
    const t5 = db.createTodo({ projectId: project.id, topicId: topic.id, title: '调研卡', kind: 'research' })
    center.ingest(await snap())
    await sleep(3)
    db.updateTodo(todo.id, { phase: 'failed', lastError: '门禁失败：npm test exit 1' })
    db.updateTodo(t2.id, { phase: 'confirm', plan: { text: '方案', proposedAt: Date.now() } })
    db.updateTodo(t3.id, { phase: 'confirm', question: { title: '选哪个', askedAt: Date.now(), answeredAt: 0 } })
    db.updateTodo(t4.id, { phase: 'review', branchName: 'b', reviewSha: 'abc', review: { verdict: 'APPROVED' } })
    db.updateTodo(t5.id, { phase: 'review', deliverable: { delivered: true } })
    db.appendTopicMessage(topic.id, { role: 'assistant', content: '**已完成**分析' })
    db.updateTopic(topic.id, { waiting: { title: '要不要上线', askedAt: Date.now(), answeredAt: 0 } })
    const next = await snap()
    const out = center.ingest(next)
    assert.equal(out.total, 7)
    assert.equal(out.events.length, MAX_EVENTS_PER_DIFF, 'capped at 3 per diff')
    assert.equal(out.dropped, 4)
    assert.equal(out.events[0].kind, 'failed', 'failures first')
    // the full, uncapped list for this diff (same input as the center saw)
    const full = collectCompletionEvents({ todos: next.todos.map(t => ({ ...t, phase: 'todo', hasPlan: false, hasQuestion: false, deliverable: null, updatedAt: 0 })), topics: next.topics.map(t => ({ ...t, messages: [], waiting: null, updatedAt: 0 })) }, next)
    const byTitle = Object.fromEntries(full.map(e => [e.body.split(' — ')[0] || e.title, e]))
    assert.equal(byTitle['通知卡'].kind, 'failed')
    assert.match(byTitle['方案卡'].title, /方案已就绪，待你确认/)
    assert.match(byTitle['提问卡'].title, /决策问题，等你回复/)
    assert.match(byTitle['合入卡'].title, /审查通过，待你合并验收/)
    assert.match(byTitle['调研卡'].title, /成果已交付，待你验收/)
    assert.ok(full.some(e => e.kind === 'chief-done' && e.body === '已完成 分析'))
    assert.ok(full.some(e => e.kind === 'topic-wait' && e.body === '要不要上线'))
    // replaying the same snapshot: the 4 dropped events never resurface
    assert.equal(center.ingest(next).events.length, 0)
  })
})

test('#67 gate kind derivation', () => {
  assert.equal(todoGateKind({ phase: 'confirm', hasPlan: true }), 'plan')
  assert.equal(todoGateKind({ phase: 'confirm', hasPlan: true, hasQuestion: true }), 'question')
  assert.equal(todoGateKind({ phase: 'review', deliverable: { delivered: true } }), 'deliverable')
  assert.equal(todoGateKind({ phase: 'review', branchName: 'x' }), 'merge')
  assert.equal(todoGateKind({ phase: 'review' }), 'review')
  assert.equal(todoGateKind({ phase: 'review', hasQuestion: true }), 'review')
  assert.equal(todoGateKind({ phase: 'building', hasPlan: true }), '')
})

test('#67 >3 events in one diff are truncated and the cap is per diff', () => {
  const prev = { todos: [], topics: [] }
  const next = { todos: [], topics: [] }
  for (let i = 1; i <= 6; i++) {
    prev.todos.push({ id: `t${i}`, number: i, phase: 'building', updatedAt: 1 })
    next.todos.push({ id: `t${i}`, number: i, phase: 'done', title: `c${i}`, updatedAt: 2 })
  }
  assert.equal(collectCompletionEvents(prev, next).length, 6)
  assert.equal(detectCompletionEvents(prev, next).length, 3)
  assert.deepEqual(detectCompletionEvents(prev, next).map(e => e.todoId), ['t1', 't2', 't3'])
})

// ------------------------------------------------------------------ routing

function planFor(settings) {
  const center = createNotificationCenter()
  center.ingest({ todos: [{ id: 'a', number: 1, phase: 'building', updatedAt: 1 }], topics: [], settings })
  return center.ingest({ todos: [{ id: 'a', number: 1, phase: 'done', title: 'x', updatedAt: 2 }], topics: [], settings })
}

test('#67 switches off → no side effects on that channel; defaults route popup + sound, not desktop', () => {
  const calls = { notify: 0, chime: 0, desktop: 0 }
  const channels = { notify: () => calls.notify++, chime: () => { calls.chime++; return true }, desktop: () => { calls.desktop++; return true } }
  const off = executeNotificationPlan(planFor({ notifyPopup: false, notifySound: false, notifyBrowser: false }), channels)
  assert.deepEqual(calls, { notify: 0, chime: 0, desktop: 0 })
  assert.deepEqual(off, { popup: 0, sound: false, desktop: 0 })
  executeNotificationPlan(planFor({}), channels)
  assert.deepEqual(calls, { notify: 1, chime: 1, desktop: 0 }, 'defaults: popup + sound, desktop only when notifyBrowser === true')
  executeNotificationPlan(planFor({ notifyBrowser: true }), channels)
  assert.deepEqual(calls, { notify: 2, chime: 2, desktop: 1 })
})

test('#67 several events in one snapshot: one toast + one desktop each, but a single chime', () => {
  const center = createNotificationCenter()
  const mk = phase => ({ todos: ['a', 'b'].map((id, i) => ({ id, number: i + 1, phase, updatedAt: phase === 'building' ? 1 : 2 })), topics: [], settings: { notifyBrowser: true } })
  center.ingest(mk('building'))
  const plan = center.ingest(mk('done'))
  const chimes = []
  let toasts = 0
  let desktops = 0
  executeNotificationPlan(plan, { notify: () => toasts++, chime: t => chimes.push(t), desktop: () => ++desktops })
  assert.deepEqual([toasts, desktops, chimes], [2, 2, ['success']])
})

// ------------------------------------------------------------------ browser API degradation

class FakeParam {
  constructor(log, name) { this.log = log; this.name = name }
  setValueAtTime(v, t) { this.log.push([this.name, 'set', v, t]) }
  exponentialRampToValueAtTime(v, t) { this.log.push([this.name, 'ramp', v, t]) }
}
function fakeAudioCtor({ throwOnCreate = false, initial = 'suspended' } = {}) {
  return class FakeAudioContext {
    constructor() {
      if (throwOnCreate) throw new Error('blocked')
      this.state = initial
      this.currentTime = 1
      this.destination = {}
      this.log = []
      FakeAudioContext.last = this
    }
    resume() { this.state = 'running'; this.onstatechange?.(); return Promise.resolve() }
    createOscillator() {
      const log = this.log
      return { type: '', frequency: new FakeParam(log, 'freq'), connect() {}, start: t => log.push(['osc', 'start', t]), stop: t => log.push(['osc', 'stop', t]) }
    }
    createGain() { return { gain: new FakeParam(this.log, 'gain'), connect() {} } }
  }
}

test('#67 audio: no AudioContext → unsupported, play returns false, nothing throws', () => {
  globalThis.window = {}
  assert.equal(getAudioStatus(), 'unsupported')
  assert.equal(unlockAudio(), 'unsupported')
  assert.equal(playNotificationChime('success'), false)
})

test('#67 audio: before a gesture nothing is created and play is a silent no-op; after the gesture it plays', async () => {
  const Ctor = fakeAudioCtor()
  globalThis.window = { AudioContext: Ctor }
  assert.equal(getAudioStatus(), 'locked')
  assert.equal(playNotificationChime('success'), false)
  assert.equal(Ctor.last, undefined, 'no AudioContext constructed without a gesture')
  const listeners = {}
  const target = { addEventListener: (ev, fn) => { listeners[ev] = fn }, removeEventListener: ev => { delete listeners[ev] } }
  installAudioUnlock(target)
  assert.deepEqual(Object.keys(listeners).sort(), ['keydown', 'pointerdown', 'touchstart'])
  listeners.pointerdown()
  await Promise.resolve()
  assert.equal(getAudioStatus(), 'ready')
  assert.deepEqual(Object.keys(listeners), [], 'unlock listeners removed once running')
  assert.equal(playNotificationChime('attention'), true)
  assert.equal(Ctor.last.log.filter(x => x[0] === 'osc' && x[1] === 'start').length, 2)
})

test('#67 audio: constructor throwing (blocked) degrades silently', () => {
  globalThis.window = { AudioContext: fakeAudioCtor({ throwOnCreate: true }) }
  assert.doesNotThrow(() => unlockAudio())
  assert.equal(playNotificationChime('error'), false)
})

test('#67 chime schedule: three distinct tones with the specified notes, waves and envelope', () => {
  const sched = {}
  for (const tone of ['success', 'attention', 'error']) {
    const Ctor = fakeAudioCtor({ initial: 'running' })
    const ctx = new Ctor()
    sched[tone] = scheduleChime(ctx, tone, 0)
    const ramps = ctx.log.filter(x => x[0] === 'gain' && x[1] === 'ramp')
    assert.equal(ramps.length, CHIME_PRESETS[tone].notes.length * 2, 'attack + release ramp per note')
    for (const n of sched[tone]) assert.ok(n.gain >= 0.08 && n.gain <= 0.09)
  }
  assert.deepEqual(sched.success.map(n => n.note), ['C5', 'E5', 'G5'])
  assert.deepEqual(sched.attention.map(n => n.note), ['D5', 'A5'])
  assert.deepEqual(sched.error.map(n => n.note), ['G4', 'Eb4'])
  assert.deepEqual([...new Set(sched.success.map(n => n.type))], ['sine'])
  assert.deepEqual([...new Set(sched.error.map(n => n.type))], ['triangle'])
})

function fakeNotification(permission, { requestResult = permission, throwOnRequest = false } = {}) {
  const made = []
  class N {
    constructor(title, opts) { this.title = title; this.opts = opts; made.push(this) }
    close() { this.closed = true }
  }
  N.permission = permission
  N.requestPermission = async () => {
    if (throwOnRequest) throw new Error('nope')
    N.permission = requestResult
    return requestResult
  }
  return { N, made }
}

test('#67 desktop: isSecureContext=false → insecure, request does not prompt, show is a no-op', async () => {
  const { N, made } = fakeNotification('default')
  let asked = 0
  N.requestPermission = async () => { asked++; return 'granted' }
  globalThis.window = { Notification: N, isSecureContext: false }
  assert.equal(getBrowserNotificationPermission(), 'insecure')
  assert.equal(await requestBrowserNotificationPermission(), 'insecure')
  assert.equal(asked, 0)
  assert.equal(showBrowserNotification({ title: 't' }), false)
  assert.equal(made.length, 0)
})

test('#67 desktop: permission denied (or request throws) degrades silently', async () => {
  const denied = fakeNotification('default', { requestResult: 'denied' })
  globalThis.window = { Notification: denied.N, isSecureContext: true }
  assert.equal(await requestBrowserNotificationPermission(), 'denied')
  assert.equal(showBrowserNotification({ title: 't' }), false)
  assert.equal(denied.made.length, 0)
  const throwing = fakeNotification('default', { throwOnRequest: true })
  globalThis.window = { Notification: throwing.N, isSecureContext: true }
  assert.equal(await requestBrowserNotificationPermission(), 'denied')
  globalThis.window = {}
  assert.equal(getBrowserNotificationPermission(), 'unsupported')
  assert.equal(showBrowserNotification({ title: 't' }), false)
})

test('#67 desktop: granted → silent notification with tag, click focuses and runs onClick', () => {
  const { N, made } = fakeNotification('granted')
  let focused = 0
  let clicked = 0
  globalThis.window = { Notification: N, isSecureContext: true, focus: () => focused++ }
  assert.equal(showBrowserNotification({ title: '任务 #1 已完成', body: 'x', tag: 'done:a:2', onClick: () => clicked++, timeoutMs: 5 }), true)
  assert.equal(made.length, 1)
  assert.equal(made[0].opts.silent, true)
  assert.equal(made[0].opts.tag, 'done:a:2')
  made[0].onclick()
  assert.deepEqual([focused, clicked, made[0].closed], [1, 1, true])
})

// ------------------------------------------------------------------ wiring

test('#67 wiring: App diffs in Workbench.applySnapshot, settings page has the three switches + permission UI', () => {
  const app = readFileSync(new URL('../frontend/src/App.jsx', import.meta.url), 'utf8')
  const wb = app.slice(app.indexOf('function Workbench('))
  assert.ok(wb.length > 0 && app.indexOf('function Workbench(') > app.indexOf('export default function App('))
  assert.match(wb, /const applySnapshot = useCallback\(snap => \{\n\s+if \(!snap\) return[\s\S]*?snap\.updatedAt < latestSnapshotAt\.current\) return[\s\S]*?executeNotificationPlan\(notifyCenterRef\.current\.ingest\(snap\), \{ notify,/)
  assert.doesNotMatch(app.slice(0, app.indexOf('function Workbench(')), /createNotificationCenter\(/)
  const sv = zhSource(readFileSync(new URL('../frontend/src/components/SettingsView.jsx', import.meta.url), 'utf8'))
  for (const id of ['switch-notify-popup', 'switch-notify-sound', 'switch-notify-browser', 'notify-permission-status', 'notify-request-permission', 'notify-audio-status']) {
    assert.ok(sv.includes(`"${id}"`), id)
  }
  assert.match(sv, /点击页面任意位置后声音生效/)
  const lib = readFileSync(new URL('../frontend/src/lib/notifications.js', import.meta.url), 'utf8')
  assert.doesNotMatch(lib, /console\.(error|warn)/)
  assert.doesNotMatch(lib, /new Audio\(|\.mp3|\.wav|\.ogg/)
})
