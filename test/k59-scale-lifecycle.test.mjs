// @tier integration @area ops todos
// #59 规模与生命周期：Keyset 分页边界、看门狗轻量投影 + 索引、get-state 分页视图、话题自动归档（选卡规则 / 审计 /
// 恢复 / 不唤醒）、每日维护节流、保留裁剪先备份、前端分页视图纯函数。断言打真实入口：真 openCoreDb、真 createCoreEngine
// （dispatchRpc / tickWatchdog / tickMaintenance），前端纯函数直接 import。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  buildStateView,
  doneLaneMore,
  listedTopics,
  mergeTopicWindows,
  nextActiveTopicId,
  serverProgress,
  topicTotals,
} from '../frontend/src/lib/state-view.js'
import { formatBytes, logFileRows, storageRows } from '../frontend/src/lib/storage-view.js'
import { collectCompletionEvents } from '../frontend/src/lib/notifications.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import { hasDbstat } from './helpers/dbstat.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const tmp = () => makeTempRoot('ic-k59-')
const DAY = 24 * 60 * 60 * 1000

function withDb(fn) {
  const dir = tmp()
  const db = openCoreDb({ dataDir: dir })
  try {
    return fn(db, dir)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withCore(fn, opts = {}) {
  const dir = tmp()
  const events = []
  const core = createCoreEngine({
    dataDir: join(dir, 'data'),
    workspaceDir: join(dir, 'ws'),
    log: quiet,
    startupRecovery: false,
    drainOnStartup: false,
    emitEvent: (type, data) => events.push({ type, data }),
    ...opts,
  })
  try {
    return await fn(core, events, dir)
  } finally {
    await core.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

const setUpdated = (db, table, id, at) => db.db.prepare(`UPDATE ${table} SET updated_at = ? WHERE id = ?`).run(at, id)
const plan = (db, sql, ...params) => db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail).join(' | ')

// ── Keyset 分页边界 ────────────────────────────────────────────────────────────────────────────────────────────

test('#59 keyset todos: first / middle / last / empty page, duplicate updated_at keys, every id exactly once, no OFFSET', () => {
  withDb(db => {
    const ids = []
    for (let i = 0; i < 7; i++) ids.push(db.createTodo({ projectId: 'p1', title: `t${i}` }).id)
    // 4 rows share one updated_at (duplicate key): the id tie-breaker must still split them across pages.
    ids.forEach((id, i) => setUpdated(db, 'todos', id, i < 4 ? 5000 : 5000 + i))
    const seen = []
    let cursor = ''
    const pages = []
    for (;;) {
      const p = db.listTodosPage({ limit: 3, cursor })
      pages.push(p.todos.length)
      seen.push(...p.todos.map(t => t.id))
      if (!p.hasMore) {
        assert.equal(p.nextCursor, '', 'last page has no cursor')
        break
      }
      cursor = p.nextCursor
    }
    assert.deepEqual(pages, [3, 3, 1])
    assert.equal(new Set(seen).size, 7)
    assert.deepEqual([...seen].sort(), [...ids].sort())
    // Order: updated_at DESC, id DESC.
    const exp = db.listTodos({}).map(t => ({ id: t.id, u: t.updatedAt })).sort((a, b) => b.u - a.u || (a.id < b.id ? 1 : -1)).map(t => t.id)
    assert.deepEqual(seen, exp)
    // Exactly the limit → hasMore false, no cursor.
    const exact = db.listTodosPage({ limit: 7 })
    assert.equal(exact.todos.length, 7)
    assert.equal(exact.hasMore, false)
    // Empty: unknown project, and an empty phase set.
    assert.deepEqual(db.listTodosPage({ projectId: 'nope' }), { todos: [], hasMore: false, nextCursor: '' })
    assert.deepEqual(db.listTodosPage({ phases: [] }), { todos: [], hasMore: false, nextCursor: '' })
    // Malformed cursor is a 400, never a silent first page.
    assert.throws(() => db.listTodosPage({ cursor: 'bm90LWpzb24' }), e => e.status === 400)
  })
  const src = readFileSync(new URL('../src/core/db.mjs', import.meta.url), 'utf8')
  for (const fn of ['listTodosPage', 'listTopicsPage']) {
    const body = src.slice(src.indexOf(`function ${fn}(`), src.indexOf('\n  }\n', src.indexOf(`function ${fn}(`)))
    assert.ok(body.length > 100, fn)
    assert.doesNotMatch(body, /OFFSET/i, `${fn} must not use OFFSET`)
  }
})

test('#59 keyset topics: pinned first, duplicate updated_at split by id, archived filter, last page + empty', () => {
  withDb(db => {
    const t = []
    for (let i = 0; i < 5; i++) t.push(db.createTopic({ title: `tp${i}` }).id)
    t.forEach(id => setUpdated(db, 'topics', id, 9000)) // all the same key
    db.setTopicPinned(t[3], true)
    db.setTopicArchived(t[4], true)
    const walk = opts => {
      const out = []
      let cursor = ''
      for (;;) {
        const p = db.listTopicsPage({ limit: 2, cursor, ...opts })
        out.push(...p.topics.map(x => x.id))
        if (!p.hasMore) return out
        cursor = p.nextCursor
      }
    }
    const live = walk({})
    assert.equal(live[0], t[3], 'pinned first')
    assert.equal(live.length, 4, 'archived excluded by default')
    assert.equal(new Set(live).size, 4)
    assert.ok(!live.includes(t[4]))
    assert.deepEqual(walk({ archivedOnly: true }), [t[4]])
    assert.equal(walk({ includeArchived: true }).length, 5)
    const counts = db.countTopics()
    assert.equal(counts.live, 4)
    assert.equal(counts.archived, 1)
    withDb(empty => assert.deepEqual(empty.listTopicsPage({}), { topics: [], hasMore: false, nextCursor: '' }))
  })
})

// ── 看门狗轻量投影 + 索引 ──────────────────────────────────────────────────────────────────────────────────────

test('#59 listTodoRunStates: no diffs / buildChat / timeline / spec fields, and the query seeks idx_todos_phase_updated', () => {
  withDb(db => {
    const a = db.createTodo({ projectId: 'p1', title: 'big', spec: 'x'.repeat(5000) })
    db.updateTodo(a.id, { phase: 'building', diffs: [{ path: 'a', hunk: 'y'.repeat(30000) }], buildChat: [{ role: 'user', text: 'z'.repeat(3000) }] })
    db.createTodo({ projectId: 'p1', title: 'idle' })
    const rows = db.listTodoRunStates({ phases: ['building', 'reviewing', 'merging'] })
    assert.equal(rows.length, 1)
    const r = rows[0]
    assert.equal(r.id, a.id)
    assert.equal(r.phase, 'building')
    for (const k of ['diffs', 'buildChat', 'timeline', 'spec', 'plan', 'review', 'testGate']) assert.ok(!(k in r), `no ${k}`)
    assert.deepEqual(Object.keys(r).sort(), ['archived', 'branchName', 'id', 'number', 'phase', 'projectId', 'reviewSessionId', 'sessionId', 'updatedAt', 'worktreePath'])
    // Capture the SQL listTodoRunStates really executes (the mapper hides a SELECT * behind the same keys).
    const executed = []
    const origPrepare = db.db.prepare
    db.db.prepare = function (sql) { executed.push(String(sql)); return origPrepare.call(this, sql) }
    try {
      db.listTodoRunStates({ phases: ['building', 'reviewing', 'merging'] })
    } finally {
      db.db.prepare = origPrepare
    }
    const sql = executed.find(q => /FROM\s+todos/i.test(q))
    assert.ok(sql, `listTodoRunStates ran a todos query (got ${JSON.stringify(executed)})`)
    assert.doesNotMatch(sql, /\*/, 'no SELECT *')
    for (const col of ['diffs_json', 'build_chat_json', 'timeline_json', 'spec']) assert.ok(!sql.includes(col), `query reads ${col}`)
    const qp = plan(db, sql, 'building', 'reviewing', 'merging')
    assert.match(qp, /SEARCH todos USING (COVERING )?INDEX idx_todos_phase_updated/)
    assert.doesNotMatch(qp, /SCAN todos/)
    // Index creation is idempotent: reopening does not fail and keeps one index.
    const n = db.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_todos_phase_updated'").get().n
    assert.equal(n, 1)
  })
})

test('#59 tickWatchdog orphan scan reads the projection (full row read only when a card is acted on)', async () => {
  await withCore(async core => {
    const t = core.db.createTodo({ projectId: 'p1', title: 'fresh' })
    core.db.updateTodo(t.id, { phase: 'building', diffs: [{ path: 'a', hunk: 'y'.repeat(30000) }] })
    let fullReads = 0
    let listTodosCalls = 0
    let projectionCalls = 0
    const orig = { getTodo: core.db.getTodo, listTodos: core.db.listTodos, listTodoRunStates: core.db.listTodoRunStates }
    core.db.getTodo = id => { fullReads += 1; return orig.getTodo(id) }
    core.db.listTodos = (...a) => { listTodosCalls += 1; return orig.listTodos(...a) }
    core.db.listTodoRunStates = (...a) => { projectionCalls += 1; return orig.listTodoRunStates(...a) }
    let res
    try {
      res = await core.tickWatchdog()
    } finally {
      Object.assign(core.db, orig)
    }
    assert.equal(res.checked, 1)
    assert.deepEqual(res.orphaned, [])
    assert.equal(listTodosCalls, 0, 'the tick never reads full rows through listTodos')
    assert.ok(projectionCalls >= 1, 'the orphan scan goes through listTodoRunStates')
    assert.equal(fullReads, 0, 'a fresh running card is checked without loading its row')
  })
})

// ── get-state 分页视图 ─────────────────────────────────────────────────────────────────────────────────────────

test('#59 get-state page view: active topic window, others tail-1, referenced topics out of page, todos live + terminal page, full mode', async () => {
  await withCore(async core => {
    const db = core.db
    const topics = []
    for (let i = 0; i < 5; i++) {
      const tp = db.createTopic({ title: `tp${i}` })
      for (let m = 0; m < 6; m++) db.appendTopicMessage(tp.id, { role: m % 2 ? 'assistant' : 'user', content: `${i}-${m}`, createdAt: 1000 + i * 100 + m })
      topics.push(tp.id)
    }
    // Card referencing the oldest topic (outside a 2-topic page).
    const live = db.createTodo({ projectId: 'p1', title: 'live', topicId: topics[0] })
    db.updateTodo(live.id, { phase: 'review' })
    for (let i = 0; i < 5; i++) {
      const d = db.createTodo({ projectId: 'p1', title: `done${i}` })
      db.updateTodo(d.id, { phase: 'done', diffs: [{ path: 'x', hunk: 'h'.repeat(1000) }], diffStat: { files: 1 } })
    }
    const st = await core.dispatchRpc('get-state', { topicLimit: 2, todoLimit: 2, activeTopicId: topics[1] })
    assert.equal(st.page.mode, 'page')
    assert.equal(st.page.topics.returned, 2)
    assert.equal(st.page.topics.hasMore, true)
    assert.equal(st.page.topics.live, 5)
    const byId = new Map(st.topics.map(t => [t.id, t]))
    assert.deepEqual(st.topics.filter(t => !t.outOfPage).map(t => t.id), [topics[4], topics[3]], 'page = 2 most recent')
    assert.equal(byId.get(topics[1]).messagesWindow, 'full')
    assert.equal(byId.get(topics[1]).messages.length, 6)
    assert.equal(byId.get(topics[1]).outOfPage, true, 'active topic outside the page still comes along')
    assert.equal(byId.get(topics[3]).messagesWindow, 'tail')
    assert.ok(!byId.has(topics[2]), 'unreferenced topic outside the page is not sent')
    assert.equal(byId.get(topics[4]).messagesWindow, 'tail')
    assert.equal(byId.get(topics[4]).messages.length, 1)
    assert.equal(byId.get(topics[4]).messages[0].content, '4-5')
    assert.equal(byId.get(topics[4]).messagesOmitted, 5)
    assert.equal(byId.get(topics[0]).outOfPage, true, 'topic referenced by a returned card')
    assert.equal(byId.get(topics[0]).messages.length, 0)
    // Todos: the live card + 2 newest terminal cards; counts cover everything.
    assert.equal(st.todos.filter(t => t.phase === 'review').length, 1)
    assert.equal(st.todos.filter(t => t.phase === 'done').length, 2)
    assert.equal(st.page.todos.hasMore, true)
    assert.equal(st.todoCounts.total, 6)
    assert.equal(st.todoCounts.byPhase.done, 5)
    for (const t of st.todos) {
      assert.equal(t.stub, true)
      assert.ok(!('diffs' in t) && !('buildChat' in t) && !('spec' in t))
    }
    assert.equal(st.todos.find(t => t.phase === 'done').diffCount, 1, 'diffCount from diff_stat without reading diffs')
    // Next terminal page via the cursor.
    const st2 = await core.dispatchRpc('get-state', { topicLimit: 2, todoLimit: 2, todoCursor: st.page.todos.nextCursor })
    const done1 = st.todos.filter(t => t.phase === 'done').map(t => t.id)
    const done2 = st2.todos.filter(t => t.phase === 'done').map(t => t.id)
    assert.equal(done2.length, 2)
    assert.equal(done1.filter(id => done2.includes(id)).length, 0)
    // 「显示已归档」: an old archived topic comes as its own page, not pushed out by the live page.
    db.setTopicArchived(topics[2], true)
    const withArch = await core.dispatchRpc('get-state', { topicLimit: 2, includeArchivedTopics: true })
    const arch = withArch.topics.find(t => t.id === topics[2])
    assert.ok(arch && arch.archived && !arch.outOfPage, 'archived page row')
    assert.equal(withArch.page.topics.archivedReturned, 1)
    assert.ok(!(await core.dispatchRpc('get-state', { topicLimit: 2 })).topics.some(t => t.id === topics[2]))
    // Full mode = every topic with its window and every card.
    const full = await core.dispatchRpc('get-state', { full: true })
    assert.equal(full.page.mode, 'full')
    assert.equal(full.topics.length, 4, 'full mode keeps the old includeArchived=false default')
    assert.ok(full.topics.every(t => t.messages.length === 6))
    assert.equal(full.todos.length, 6)
  })
})

test('#59 the HTTP envelope view shapes the state of mutation RPCs (rpcView), explicit input wins', async () => {
  await withCore(async core => {
    const a = core.db.createTopic({ title: 'a' })
    const b = core.db.createTopic({ title: 'b' })
    for (const tp of [a, b]) for (let m = 0; m < 3; m++) core.db.appendTopicMessage(tp.id, { role: 'user', content: `${tp.title}${m}` })
    const view = { activeTopicId: a.id, topicLimit: 10 }
    const res = await core.dispatchRpc('set-topic-pinned', { topicId: b.id, pinned: true }, { view })
    const ta = res.state.topics.find(t => t.id === a.id)
    const tb = res.state.topics.find(t => t.id === b.id)
    assert.equal(ta.messagesWindow, 'full')
    assert.equal(ta.messages.length, 3)
    assert.equal(tb.messagesWindow, 'tail')
    const explicit = await core.dispatchRpc('get-state', { activeTopicId: b.id }, { view })
    assert.equal(explicit.topics.find(t => t.id === b.id).messagesWindow, 'full')
  })
})

// ── 话题自动归档：选卡规则 / 审计 / 恢复 / 不唤醒 ───────────────────────────────────────────────────────────────

test('#59 auto-archive candidate rules (idle > N days, nothing pending) and configurable threshold', () => {
  withDb(db => {
    const now = 1_000 * DAY
    const old = now - 40 * DAY
    const mk = (title, extra = () => {}) => {
      const tp = db.createTopic({ title })
      db.db.prepare('UPDATE topics SET last_message_at = ?, created_at = ?, updated_at = ? WHERE id = ?').run(old, old - DAY, old, tp.id)
      extra(tp)
      return tp.id
    }
    const idle = mk('idle')
    const doneCard = mk('done-card', tp => { const d = db.createTodo({ projectId: 'p', title: 'd', topicId: tp.id }); db.updateTodo(d.id, { phase: 'done' }) })
    const openCard = mk('open-card', tp => db.createTodo({ projectId: 'p', title: 'o', topicId: tp.id }))
    const archivedOpenCard = mk('archived-open-card', tp => { const d = db.createTodo({ projectId: 'p', title: 'o', topicId: tp.id }); db.db.prepare('UPDATE todos SET archived = 1 WHERE id = ?').run(d.id) })
    const pinned = mk('pinned', tp => db.setTopicPinned(tp.id, true))
    const running = mk('running', tp => db.db.prepare('UPDATE topics SET running = 1 WHERE id = ?').run(tp.id))
    const queued = mk('queued', tp => db.db.prepare("INSERT INTO topic_queue (id, topic_id, text, created_at) VALUES (?, ?, 'q', ?)").run(`q-${tp.id}`, tp.id, old))
    const waiting = mk('waiting', tp => db.db.prepare('UPDATE topics SET waiting_json = ? WHERE id = ?').run(JSON.stringify({ title: 'pick', askedAt: old }), tp.id))
    const answered = mk('answered', tp => db.db.prepare('UPDATE topics SET waiting_json = ? WHERE id = ?').run(JSON.stringify({ title: 'pick', askedAt: old, answeredAt: old + 1 }), tp.id))
    const restored = mk('restored', tp => db.db.prepare('UPDATE topics SET restored_at = ? WHERE id = ?').run(now - 2 * DAY, tp.id))
    const recent = db.createTopic({ title: 'recent' }).id
    db.db.prepare('UPDATE topics SET last_message_at = ?, created_at = ? WHERE id = ?').run(now - 2 * DAY, now - 3 * DAY, recent)
    const got = new Set(db.selectTopicAutoArchiveCandidates({ days: 30, now }).map(c => c.id))
    assert.deepEqual([...got].sort(), [idle, doneCard, archivedOpenCard, answered].sort())
    for (const id of [openCard, pinned, running, queued, waiting, restored, recent]) assert.ok(!got.has(id), id)
    assert.equal(db.selectTopicAutoArchiveCandidates({ days: 60, now }).length, 0, '40 days idle < 60-day threshold')
  })
})

test('#59 archive / restore: audit rows, archived_at / restored_at, update-topic flip audited, running topic refused', async () => {
  await withCore(async (core, events) => {
    const db = core.db
    const tp = db.createTopic({ title: 'x' })
    const res = await core.dispatchRpc('archive-topic', { topicId: tp.id, archived: true })
    assert.equal(res.changed, true)
    assert.equal(res.topic.archived, true)
    assert.equal(res.topic.archivedBy, 'user')
    assert.ok(res.topic.archivedAt > 0)
    assert.ok(!res.state.topics.some(t => t.id === tp.id && !t.outOfPage), 'gone from the default page')
    const withArchived = await core.dispatchRpc('get-state', { includeArchivedTopics: true })
    assert.ok(withArchived.topics.some(t => t.id === tp.id && t.archived))
    const back = await core.dispatchRpc('archive-topic', { topicId: tp.id, archived: false })
    assert.equal(back.topic.archived, false)
    assert.ok(back.topic.restoredAt > 0)
    await core.dispatchRpc('update-topic', { id: tp.id, archived: true })
    const log = (await core.dispatchRpc('list-topic-archive-log', { topicId: tp.id })).log
    assert.deepEqual(log.map(l => l.action), ['archive', 'restore', 'archive']) // newest first
    assert.ok(log.every(l => l.actor === 'user'))
    assert.ok(events.some(e => e.type === 'core.topic.archived'))
    // Messages are kept (archive never deletes).
    const r = db.createTopic({ title: 'busy' })
    db.appendTopicMessage(r.id, { role: 'user', content: 'hi' })
    db.db.prepare('UPDATE topics SET running = 1 WHERE id = ?').run(r.id)
    await assert.rejects(core.dispatchRpc('archive-topic', { topicId: r.id }), e => e.status === 409)
    assert.equal(db.listTopicMessages(tp.id).total, 0)
    assert.equal(db.listTopicMessages(r.id).total, 1)
  })
})

test('#59 an archived topic is never woken: orphan heal logs skipped_archived and emits no core.wake', async () => {
  await withCore(async (core, events) => {
    const db = core.db
    const mk = archived => {
      const tp = db.createTopic({ title: archived ? 'arch' : 'live', autopilot: true })
      if (archived) db.setTopicArchived(tp.id, true, { actor: 'auto' })
      const t = db.createTodo({ projectId: 'p1', title: 'orphan', topicId: tp.id })
      db.updateTodo(t.id, { phase: 'building' })
      setUpdated(db, 'todos', t.id, Date.now() - 3 * 60 * 60 * 1000)
      return { tp, t }
    }
    const a = mk(true)
    const b = mk(false)
    const res = await core.tickWatchdog()
    assert.deepEqual([...res.orphaned].sort(), [a.t.id, b.t.id].sort())
    const wakes = db.listWakeLog(20)
    const wa = wakes.filter(w => w.topicId === a.tp.id)
    const wb = wakes.filter(w => w.topicId === b.tp.id)
    assert.deepEqual(wa.map(w => w.status), ['skipped_archived'])
    assert.deepEqual(wb.map(w => w.status), ['sent'])
    const wakeEvents = events.filter(e => e.type === 'core.wake')
    assert.ok(wakeEvents.every(e => e.data.topicId !== a.tp.id))
    assert.ok(wakeEvents.some(e => e.data.topicId === b.tp.id))
    assert.equal(db.listTopicMessages(a.tp.id).total, 0, 'no prompt appended to the archived topic')
  })
})

test('#59 daily maintenance: at most once per 24 h (kv persisted), honours the switch, audits auto archives', async () => {
  await withCore(async (core, events) => {
    const db = core.db
    const now = Date.now()
    const tp = db.createTopic({ title: 'stale' })
    db.db.prepare('UPDATE topics SET last_message_at = ?, created_at = ? WHERE id = ?').run(now - 45 * DAY, now - 46 * DAY, tp.id)
    db.updateSettings({ topicAutoArchive: false })
    const off = await core.orchestrator.tickMaintenance(now)
    assert.equal(off.ran, true)
    assert.equal(off.topicArchive.enabled, false)
    assert.equal(db.getTopic(tp.id).archived, false)
    assert.equal((await core.orchestrator.tickMaintenance(now + 60_000)).ran, false, 'throttled for 24 h')
    db.updateSettings({ topicAutoArchive: true, topicAutoArchiveDays: 30 })
    const on = await core.orchestrator.tickMaintenance(now + DAY + 1)
    assert.equal(on.ran, true)
    assert.equal(on.topicArchive.archived, 1)
    assert.ok(on.retention && typeof on.retention.wakeDeleted === 'number', 'retention cleanup rides the same tick')
    const t = db.getTopic(tp.id)
    assert.equal(t.archived, true)
    assert.equal(t.archivedBy, 'auto')
    assert.equal(db.listTopicArchiveLog({ topicId: tp.id })[0].actor, 'auto')
    assert.ok(events.some(e => e.type === 'core.topic.auto_archived'))
    const st = db.getSettings()
    assert.equal(st.topicAutoArchive, true)
    assert.equal(st.topicAutoArchiveDays, 30)
    assert.equal(db.updateSettings({ topicAutoArchiveDays: 9999 }).topicAutoArchiveDays, 365)
    // Saving another setting keeps both values.
    assert.equal(db.updateSettings({ notifySound: false }).topicAutoArchiveDays, 365)
  })
})

// ── 容量与保留裁剪 ────────────────────────────────────────────────────────────────────────────────────────────

test('#59 storageStats rows/bytes; trimStorage dry-run changes nothing, real run backs up first and keeps the timeline', () => {
  withDb((db, dir) => {
    const tp = db.createTopic({ title: 'old' })
    for (let i = 0; i < 8; i++) db.appendTopicMessage(tp.id, { role: 'user', content: `m${i}` })
    db.setTopicArchived(tp.id, true)
    const live = db.createTopic({ title: 'live' })
    for (let i = 0; i < 8; i++) db.appendTopicMessage(live.id, { role: 'user', content: `l${i}` })
    const t = db.createTodo({ projectId: 'p', title: 'arch' })
    db.updateTodo(t.id, { phase: 'done', diffs: [{ path: 'a', hunk: 'h'.repeat(500) }], buildChat: Array.from({ length: 20 }, (_, i) => ({ role: 'user', text: `c${i}` })), timeline: [{ at: 1, event: 'keep me' }] })
    db.db.prepare('UPDATE todos SET archived = 1 WHERE id = ?').run(t.id)
    const st = db.storageStats()
    const row = name => st.tables.find(x => x.name === name)
    assert.equal(row('topic_messages').rows, 16)
    // bytes comes from the dbstat virtual table, which only some node:sqlite builds compile in (Node 22.13's
    // bundled SQLite 3.47.2 lacks ENABLE_DBSTAT_VTAB; 22.23 has it). Probe it via the shared helper: with dbstat
    // every table reports real page bytes; without it every table reports null (never a made-up 0).
    if (hasDbstat(db)) {
      assert.ok(row('todos').bytes > 0, 'dbstat available: todos page bytes > 0')
      for (const r of st.tables) assert.equal(typeof r.bytes, 'number', `${r.name}.bytes is a number`)
    } else {
      for (const r of st.tables) assert.equal(r.bytes, null, `no dbstat: ${r.name}.bytes is null, not 0`)
    }
    assert.ok(st.tables.length > 0)
    assert.ok(st.dbFileBytes > 0)
    const dry = db.trimStorage({ keepMessages: 3, keepChat: 5 })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.archivedTopicMessages, 5)
    assert.equal(dry.archivedTodos, 1)
    assert.equal(db.listTopicMessages(tp.id).total, 8, 'dry run deletes nothing')
    const real = db.trimStorage({ dryRun: false, keepMessages: 3, keepChat: 5 })
    assert.ok(real.backupPath.startsWith(join(dir, 'backups')))
    assert.ok(existsSync(real.backupPath))
    const lines = readFileSync(real.backupPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(lines.filter(l => l.table === 'topic_messages').length, 5)
    assert.ok(lines.find(l => l.table === 'todos').row.diffs_json.includes('hhhh'), 'backup keeps the original row')
    assert.deepEqual(db.listTopicMessages(tp.id).messages.map(m => m.content), ['m5', 'm6', 'm7'])
    assert.equal(db.listTopicMessages(live.id).total, 8, 'live topics untouched')
    const after = db.getTodo(t.id)
    assert.equal(after.buildChat.length, 5)
    assert.equal(after.diffs[0].hunk, '')
    assert.equal(after.diffs[0].path, 'a')
    assert.deepEqual(after.timeline.map(e => e.event), ['keep me'])
  })
})

// ── 前端纯函数 ────────────────────────────────────────────────────────────────────────────────────────────────

test('#59 frontend state-view: windows survive a tail snapshot, selection survives a snapshot built for another view', () => {
  const cache = new Map()
  const m = (id, c) => ({ id, role: 'assistant', content: c })
  const full = { topics: [{ id: 'a', messages: [m('1', 'x'), m('2', 'y')], messagesOmitted: 3, messagesWindow: 'full' }] }
  assert.equal(mergeTopicWindows(full, cache), full)
  const tailSame = { topics: [{ id: 'a', messages: [m('2', 'y')], messagesOmitted: 4, messagesWindow: 'tail' }] }
  const merged = mergeTopicWindows(tailSame, cache)
  assert.deepEqual(merged.topics[0].messages.map(x => x.id), ['1', '2'])
  assert.equal(merged.topics[0].messagesOmitted, 3)
  const tailNew = { topics: [{ id: 'a', messages: [m('3', 'z')], messagesOmitted: 5, messagesWindow: 'tail' }] }
  assert.deepEqual(mergeTopicWindows(tailNew, cache).topics[0].messages.map(x => x.id), ['1', '2', '3'])
  const unknown = { topics: [{ id: 'b', messages: [m('9', 'q')], messagesWindow: 'tail' }] }
  assert.equal(mergeTopicWindows(unknown, cache), unknown)

  const snapFor = (activeTopicId, ids) => ({ topics: ids.map(id => ({ id })), page: { topics: { activeTopicId } } })
  assert.equal(nextActiveTopicId('x', snapFor('y', ['y', 'z'])), 'x', 'snapshot built for another topic keeps the selection')
  assert.equal(nextActiveTopicId('x', snapFor('x', ['y', 'z'])), 'y', 'built for x and x is gone → first row')
  assert.equal(nextActiveTopicId('', { topics: [{ id: 'r', outOfPage: true }, { id: 'p' }] }), 'p')
  assert.equal(nextActiveTopicId('x', { topics: [{ id: 'q' }] }), 'q', 'legacy snapshot without page info')
  assert.deepEqual(listedTopics([{ id: 'a' }, { id: 'b', outOfPage: true }]).map(t => t.id), ['a'])
  assert.deepEqual(topicTotals({ topics: [{ id: 'a' }], page: { topics: { live: 900, archived: 12, hasMore: true } } }), { live: 900, archived: 12, hasMore: true })
  assert.deepEqual(buildStateView({ activeTopicId: 't', activeProjectId: 'p', showArchivedTopics: true }), { activeTopicId: 't', projectId: 'p', topicLimit: 100, todoLimit: 200, includeArchivedTopics: true })
})

test('#59 frontend progress / done-lane load-more / capacity rows / archived topics never notify', () => {
  const state = {
    todoCounts: { byProject: { p: { total: 50, done: 30, closed: 5 } } },
    page: { todos: { hasMore: true } },
  }
  const loaded = [{ projectId: 'p', phase: 'done' }, { projectId: 'p', phase: 'todo' }]
  assert.deepEqual(serverProgress(state, 'p', loaded), { done: 35, total: 50, percent: 70 })
  assert.deepEqual(doneLaneMore(state, 'p', loaded), { hasMore: true, remaining: 34 })
  assert.deepEqual(serverProgress({}, '', loaded), { done: 1, total: 2, percent: 50 })
  assert.deepEqual(storageRows({ tables: [{ name: 'wake_log', rows: 9, bytes: 10 }, { name: 'todos', rows: 1, bytes: 99 }] }).map(r => r.label), ['任务卡', '唤醒日志'])
  assert.equal(formatBytes(1536), '1.5 KB')
  const prev = { topics: [{ id: 'a', updatedAt: 1, messages: [{ id: 'm1', role: 'assistant', content: 'x' }] }] }
  const next = { topics: [{ id: 'a', updatedAt: 2, archived: true, messages: [{ id: 'm2', role: 'assistant', content: 'y' }] }] }
  assert.equal(collectCompletionEvents(prev, next).length, 0)
  next.topics[0].archived = false
  assert.equal(collectCompletionEvents(prev, next).length, 1)
})

test('#59 referencedAttachmentIds = per-id isAttachmentReferenced (word boundaries, short-prefix fallback)', () => {
  withDb(db => {
    const ids = ['att-1', 'att-12', 'att-3a', 'x9', 'zz-7']
    const t = db.createTodo({ projectId: 'p', title: 'r', spec: 'see ![](/api/attachments/att-12) and zz-7.' })
    db.appendTopicMessage(db.createTopic({ title: 'm' }).id, { role: 'user', content: 'x', meta: { attachments: [{ id: 'att-3a' }] } })
    const per = ids.filter(id => db.isAttachmentReferenced(id)).sort()
    assert.deepEqual(per, ['att-12', 'att-3a', 'zz-7'])
    assert.deepEqual([...db.referencedAttachmentIds(ids)].sort(), per, 'mixed ids → per-id fallback')
    assert.deepEqual([...db.referencedAttachmentIds(['att-1', 'att-12', 'att-3a'])].sort(), ['att-12', 'att-3a'], 'prefix scan: att-1 is not matched by att-12')
    assert.ok(t.id)
  })
})


// ── 审查退回第 1 轮：恢复写 updated_at / 日志容量与轮转 / 已归档话题发消息自动恢复 / diffCount 对拍 ─────────────────

test('#59 restored topic returns to the first page (restore writes updated_at; 101+ topics)', async () => {
  await withCore(async core => {
    const db = core.db
    const ids = []
    for (let i = 0; i < 105; i++) ids.push(db.createTopic({ title: `t${i}` }).id)
    ids.forEach((id, i) => db.db.prepare('UPDATE topics SET updated_at = ?, last_message_at = ? WHERE id = ?').run(1_000_000 + i, 1_000_000 + i, id))
    const oldest = ids[0]
    db.setTopicArchived(oldest, true, { actor: 'auto' })
    const inFirstPage = st => st.topics.some(t => t.id === oldest && !t.outOfPage && !t.archived)
    const before = await core.dispatchRpc('get-state', {})
    assert.equal(before.page.topics.returned, 100)
    assert.equal(inFirstPage(before), false, 'archived: not in the live page')
    const res = await core.dispatchRpc('archive-topic', { topicId: oldest, archived: false })
    assert.equal(res.topic.archived, false)
    assert.ok(res.topic.updatedAt > 1_000_104, 'restore stamps updated_at')
    assert.equal(res.topic.restoredAt, res.topic.updatedAt)
    const after = await core.dispatchRpc('get-state', {})
    assert.equal(inFirstPage(after), true, 'restored: back in the first page')
    assert.equal(after.topics.filter(t => !t.outOfPage)[0].id, oldest, 'and at the top (most recent activity)')
  })
})

function logFixture(dir) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'acp-frames.jsonl'), 'x'.repeat(2000) + '\n')
  writeFileSync(join(dir, 'mcp-calls.jsonl'), '{"a":1}\n')
  writeFileSync(join(dir, 'old-frames.jsonl.1'), 'y'.repeat(300))
  const old = (Date.now() - 60 * DAY) / 1000
  utimesSync(join(dir, 'old-frames.jsonl.1'), old, old)
  writeFileSync(join(dir, 'kernel.out.log'), 'z'.repeat(5000)) // launchd holds it open: listed, never renamed
}

test('#59 storageStats logs: every file in the log dir with bytes / mtime and a total, in get-storage-stats + diagnostics', async () => {
  const dir = tmp()
  const logDir = join(dir, 'logs')
  logFixture(logDir)
  try {
    await withCore(async core => {
      const { storage } = await core.dispatchRpc('get-storage-stats', {})
      assert.ok(storage.logs, 'storage.logs present')
      const names = storage.logs.files.map(f => f.name)
      assert.deepEqual([...names].sort(), ['acp-frames.jsonl', 'kernel.out.log', 'mcp-calls.jsonl', 'old-frames.jsonl.1'])
      assert.equal(storage.logs.files[0].name, 'kernel.out.log', 'largest first')
      assert.equal(storage.logs.totalBytes, 2001 + 8 + 300 + 5000)
      assert.ok(storage.logs.files.every(f => f.mtime > 0))
      const diag = await core.dispatchRpc('get-diagnostics', {})
      assert.equal(diag.storage.logs.totalBytes, storage.logs.totalBytes)
      assert.deepEqual(logFileRows(storage.logs, 3).map(f => f.name), ['kernel.out.log', 'acp-frames.jsonl', '其余 2 个文件'])
    }, { logDir })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#59 log rotation in the daily maintenance: *.jsonl over the cap → .1 (one generation), old .1 deleted, others untouched', async () => {
  const dir = tmp()
  const logDir = join(dir, 'logs')
  logFixture(logDir)
  writeFileSync(join(logDir, 'acp-frames.jsonl.1'), 'previous generation')
  try {
    await withCore(async core => {
      const rep = await core.orchestrator.tickMaintenance(Date.now())
      assert.equal(rep.ran, true)
      assert.deepEqual(rep.logs.rotated.map(r => r.name), ['acp-frames.jsonl'])
      assert.deepEqual(rep.logs.deleted.map(r => r.name), ['old-frames.jsonl.1'])
      assert.equal(existsSync(join(logDir, 'acp-frames.jsonl')), false)
      assert.equal(readFileSync(join(logDir, 'acp-frames.jsonl.1'), 'utf8').length, 2001, 'one generation: the old .1 was replaced')
      assert.equal(readFileSync(join(logDir, 'mcp-calls.jsonl'), 'utf8'), '{"a":1}\n', 'under the cap: untouched')
      assert.equal(readFileSync(join(logDir, 'kernel.out.log'), 'utf8').length, 5000, '.log (held open by launchd) is never renamed')
      assert.equal(existsSync(join(logDir, 'old-frames.jsonl.1')), false)
      // The writers append by path, so the next line starts a fresh file.
      appendFileSync(join(logDir, 'acp-frames.jsonl'), '{"next":1}\n')
      assert.equal(readFileSync(join(logDir, 'acp-frames.jsonl'), 'utf8'), '{"next":1}\n')
      assert.equal(db_maint(core).logs.rotated.length, 1, 'report persisted for the settings page')
    }, { logDir, logRotateBytes: 1000 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
const db_maint = core => core.db.getKv('maintenance.daily', null)

test('#59 sending in an archived topic restores it first (audited) and the reply path treats it as live', async () => {
  await withCore(async (core, events) => {
    // running = 1 keeps the send on the queue path (no engine attached in this test); the restore happens first.
    const busy = t => core.db.db.prepare('UPDATE topics SET running = 1 WHERE id = ?').run(t.id)
    const tp = core.db.createTopic({ title: 'old' })
    core.db.setTopicArchived(tp.id, true, { actor: 'auto' })
    busy(tp)
    const res = await core.dispatchRpc('send-topic-message', { topicId: tp.id, content: '继续' })
    assert.equal(res.queued, true)
    assert.equal(res.restored, true)
    const t = core.db.getTopic(tp.id)
    assert.equal(t.archived, false)
    assert.ok(t.restoredAt > 0)
    const log = core.db.listTopicArchiveLog({ topicId: tp.id })
    assert.equal(log[0].action, 'restore')
    assert.equal(log[0].reason, '在已归档话题中发送消息，自动恢复')
    assert.ok(events.some(e => e.type === 'core.topic.restored' && e.data.via === 'send'))
    assert.deepEqual(core.db.listTopicQueue(tp.id).map(item => item.text), ['继续'])
    assert.equal(core.db.listTopicMessages(tp.id).total, 0, 'queued input enters history only when dispatched')
    // A live topic: no restore flag, no audit row.
    const live = core.db.createTopic({ title: 'live' })
    busy(live)
    const r2 = await core.dispatchRpc('send-topic-message', { topicId: live.id, content: 'hi' })
    assert.equal(r2.restored, undefined)
    assert.equal(core.db.listTopicArchiveLog({ topicId: live.id }).length, 0)
  })
})

test('#59 diffCount from diff_stat (card projection) equals diffs.length (full row) for every recorded shape', () => {
  withDb(db => {
    const cases = [
      { diffs: [], diffStat: {} },
      { diffs: [{ path: 'a', hunk: 'x' }], diffStat: { files: 1, additions: 1, deletions: 0 } },
      { diffs: [{ path: 'a' }, { path: 'b' }, { path: 'c' }], diffStat: { files: 3, additions: 9, deletions: 2 } },
      { diffs: [{ path: 'a' }, { path: 'b' }], diffStat: { filesChanged: 2, additions: 61, deletions: 1 } }, // migrated rows
      { diffs: [{ path: 'a' }, { path: 'b' }], diffStat: {} }, // no stat recorded → falls back to the JSON array
    ]
    const ids = cases.map((c, i) => {
      const t = db.createTodo({ projectId: 'p', title: `d${i}` })
      db.updateTodo(t.id, { phase: 'done', diffs: c.diffs, diffStat: c.diffStat })
      return t.id
    })
    const card = new Map(db.listTodosPage({ projection: 'card', limit: 100 }).todos.map(t => [t.id, t]))
    for (const id of ids) {
      const full = db.getTodo(id)
      assert.equal(card.get(id).diffCount, full.diffs.length, `${id}: card diffCount = full diffs.length`)
      assert.ok(!('diffs' in card.get(id)))
    }
  })
})
