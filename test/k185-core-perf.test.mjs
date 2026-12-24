// @tier integration @area runtime board
// #185 框架级调优的行为与结构守卫：
// 1. 看板分页（listTodosPage 无项目）走 idx_todos_board，过滤与排序不再逐行回表；结果与逐卡过滤排序一致。
// 2. 内核库连接的页缓存 = CORE_DB_CACHE_KIB（每次打开都设置）。
// 3. listTopicTails 与逐话题三次查询逐项相等；get-state 的语句数不随话题数增长。
// 4. 追加时间线只在写前读一次整行；appendTodoChatEntries 与逐条 appendTodoChat 落库结果相同。
// 5. 运行日志一次冲刷是一次批量写入，seq 连续，卡片被删时不写不发。#187 起冲刷写运行日志表，卡片行的重写次数
//    由 1 次收紧为 0 次（表结构与迁移见 test/k187-run-log-table.test.mjs）。
// 数值基线见 .agents/tools/core-bench（本文件只锁结构，不断言毫秒数）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { CORE_DB_CACHE_KIB, MAX_CHAT_ENTRIES, MAX_QUEUED_ITEMS_IN_VIEW, MAX_RUN_LOG_ENTRIES, createCoreEngine, openCoreDb } from '../src/core/index.mjs'
import { createRunLogTap } from '../src/core/run-log-tap.mjs'
import { RUN_LOG_EVENT, RUN_LOG_ROLE } from '../src/shared/run-log.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

// tempDir removes the root after the deferred closers ran (handles first, directory last).
function openDb(t) {
  const { root, defer } = tempDir(t, 'ic-k185-')
  const db = openCoreDb({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
  defer(() => { try { db.db.close() } catch {} })
  return { root, db }
}

// Every SQL text prepared on the raw handle while fn runs.
function prepared(db, fn) {
  const raw = db.db.prepare.bind(db.db)
  const seen = []
  db.db.prepare = sql => { seen.push(String(sql)); return raw(sql) }
  try { fn() } finally { db.db.prepare = raw }
  return seen
}
const isTodoUpdate = sql => /^\s*UPDATE todos\b/.test(sql)
const isTodoRead = sql => /^\s*SELECT \* FROM todos WHERE id = \?/.test(sql)
const plan = (db, sql, params = []) => db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail).join(' | ')

test('#185 看板分页走 idx_todos_board：计划不回落到 idx_todos_counts，分页结果与逐卡过滤排序一致', t => {
  const { db } = openDb(t)
  const p1 = db.createProject({ name: 'p1', autoDispatch: false })
  const p2 = db.createProject({ name: 'p2', autoDispatch: false })
  const phases = ['done', 'closed', 'todo', 'review', 'failed', 'done', 'done']
  const ids = []
  for (let i = 0; i < 60; i += 1) {
    const { id } = db.createTodo({ projectId: (i % 3 ? p1 : p2).id, title: `卡 ${i}`, kind: 'research' })
    db.updateTodo(id, { phase: phases[i % phases.length], archived: i % 11 === 0 })
    ids.push(id)
  }
  // Ties on updated_at must fall back to id DESC exactly as before.
  db.db.prepare('UPDATE todos SET updated_at = 1000 WHERE number % 4 = 0').run()

  const terminal = ['done', 'closed']
  const sqls = prepared(db, () => db.listTodosPage({ phases: terminal, limit: 7, projection: 'card' }))
  const pageSql = sqls.find(sql => /FROM todos/.test(sql))
  assert.ok(pageSql, 'listTodosPage prepared its page query')
  const detail = plan(db, pageSql, [...terminal, 8])
  assert.match(detail, /idx_todos_board/)
  assert.doesNotMatch(detail, /idx_todos_counts/)

  const expected = db.listTodos({ includeArchived: true })
    .filter(card => terminal.includes(card.phase) && !card.archived)
    .sort((a, b) => (b.updatedAt - a.updatedAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map(card => card.id)
  assert.ok(expected.length > 14, 'enough terminal cards for three pages')
  const got = []
  let cursor = ''
  for (let guard = 0; guard < 50; guard += 1) {
    const page = db.listTodosPage({ phases: terminal, limit: 7, cursor, projection: 'card' })
    got.push(...page.todos.map(card => card.id))
    if (!page.hasMore) break
    cursor = page.nextCursor
  }
  assert.deepEqual(got, expected)
})

test('#185 旧库升级：缺少 idx_todos_board 的库重新打开后补上索引，页缓存每次打开都设置', t => {
  const { root, defer } = tempDir(t, 'ic-k185-')
  const dataDir = join(root, 'data')
  const hasIndex = db => Boolean(db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_todos_board'").get())
  const cache = db => db.db.prepare('PRAGMA cache_size').get().cache_size

  const first = openCoreDb({ dataDir, workspaceDir: join(root, 'ws') })
  assert.equal(hasIndex(first), true)
  assert.equal(cache(first), -CORE_DB_CACHE_KIB)
  assert.ok(CORE_DB_CACHE_KIB >= 16 * 1024, 'a board page of production-size rows (~10 MB) fits the page cache')
  first.db.exec('DROP INDEX idx_todos_board')
  assert.equal(hasIndex(first), false)
  first.db.close()

  const second = openCoreDb({ dataDir, workspaceDir: join(root, 'ws') })
  defer(() => { try { second.db.close() } catch {} })
  assert.equal(hasIndex(second), true)
  assert.equal(cache(second), -CORE_DB_CACHE_KIB)
})

test('#185 listTopicTails 与逐话题 lastTopicMessage / countTopicMessages / listTopicQueue 逐项相等', t => {
  const { db } = openDb(t)
  const topics = []
  for (let i = 0; i < 12; i += 1) topics.push(db.createTopic({ title: `话题 ${i}` }))
  // Interleaved inserts: the newest message of a topic is not the globally newest row.
  for (let i = 0; i < 90; i += 1) {
    const topic = topics[(i * 7) % 9] // topics 9..11 stay without messages
    db.appendTopicMessage(topic.id, { role: i % 2 ? 'assistant' : 'user', content: `消息 ${i}`, meta: { n: i } })
  }
  const queued = []
  for (let i = 0; i < 14; i += 1) queued.push(db.enqueueTopicMessage(topics[i % 4].id, `排队 ${i}`, { n: i }))
  // Reordered queue: the last item of topic 0 jumps to the front.
  db.promoteTopicQueueItem(topics[0].id, queued[12].id)
  // A row that is not waiting any more must not show up.
  db.db.prepare("UPDATE topic_queue SET status = 'held' WHERE id = ?").run(queued[1].id)

  const ids = topics.map(topic => topic.id)
  const tails = db.listTopicTails([...ids, ids[0], '', 'topic-missing'])
  assert.deepEqual([...tails.keys()].sort(), [...ids, 'topic-missing'].sort())
  for (const id of ids) {
    const tail = tails.get(id)
    assert.deepEqual(tail.last, db.lastTopicMessage(id) || null, `last message of ${id}`)
    assert.equal(tail.total, db.countTopicMessages(id), `message count of ${id}`)
    assert.deepEqual(tail.queue, db.listTopicQueue(id), `queue of ${id}`)
  }
  assert.equal(tails.get(ids[0]).queue[0].id, queued[12].id)
  assert.equal(tails.get(ids[1]).queue.some(item => item.id === queued[1].id), false)
  assert.deepEqual(tails.get(ids[10]), { last: null, total: 0, queue: [] })
  assert.deepEqual(tails.get('topic-missing'), { last: null, total: 0, queue: [] })
  assert.equal(db.listTopicTails([]).size, 0)
})

test('#185 listTopicTails 跨 500 个 id 的分块边界仍给全每个话题', t => {
  const { db } = openDb(t)
  const ids = []
  for (let i = 0; i < 503; i += 1) ids.push(db.createTopic({ title: `话题 ${i}` }).id)
  for (const i of [0, 250, 499, 500, 502]) db.appendTopicMessage(ids[i], { role: 'user', content: `消息 ${i}` })
  db.enqueueTopicMessage(ids[501], '排队')
  const tails = db.listTopicTails(ids)
  assert.equal(tails.size, 503)
  for (const i of [0, 250, 499, 500, 502]) assert.equal(tails.get(ids[i]).last?.content, `消息 ${i}`)
  assert.equal(tails.get(ids[1]).last, null)
  assert.equal(tails.get(ids[501]).queue.length, 1)
})

test('#185 get-state 的语句数不随话题数增长，话题尾部视图与逐话题查询一致', async t => {
  const { root, defer } = tempDir(t, 'ic-k185-')
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime: null, adapters: new Map(), log: quiet })
  defer(() => engine.dispose())
  await engine.startupRecovery
  const { db, orchestrator: o } = engine

  const addTopics = n => {
    const made = []
    for (let i = 0; i < n; i += 1) {
      const topic = db.createTopic({ title: `话题 ${made.length}-${i}` })
      for (let k = 0; k < 1 + (i % 3); k += 1) db.appendTopicMessage(topic.id, { role: 'user', content: `消息 ${i}-${k}` })
      if (i % 5 === 0) for (let k = 0; k < MAX_QUEUED_ITEMS_IN_VIEW + 2; k += 1) db.enqueueTopicMessage(topic.id, `排队 ${k}`)
      made.push(topic)
    }
    return made
  }
  const first = addTopics(4)
  const active = first[0].id
  const few = prepared(db, () => o.getStateSnapshot({ activeTopicId: active })).length
  addTopics(40)
  const many = prepared(db, () => o.getStateSnapshot({ activeTopicId: active })).length
  assert.equal(many, few, 'statements per snapshot stay constant when 40 topics are added')

  const state = o.getStateSnapshot({ activeTopicId: active })
  const tails = state.topics.filter(topic => topic.messagesWindow === 'tail')
  assert.equal(tails.length, 43)
  for (const topic of tails) {
    const last = db.lastTopicMessage(topic.id)
    const queue = db.listTopicQueue(topic.id)
    assert.deepEqual(topic.messages, last ? [last] : [])
    assert.equal(topic.messagesOmitted, Math.max(0, db.countTopicMessages(topic.id) - (last ? 1 : 0)))
    assert.equal(topic.queueCount, queue.length)
    assert.deepEqual(topic.queue, queue.slice(0, MAX_QUEUED_ITEMS_IN_VIEW))
  }
  assert.ok(tails.some(topic => topic.queueCount > topic.queue.length), 'a long queue is capped in the view but counted in full')
  const activeView = state.topics.find(topic => topic.id === active)
  assert.equal(activeView.messagesWindow, 'full')
  assert.equal(activeView.queueCount, db.listTopicQueue(active).length)
})

test('#185 追加时间线：写前只读一次整行，返回值与落库一致', t => {
  const { db } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const { id } = db.createTodo({ projectId: project.id, title: '卡', kind: 'research' })
  let updated
  const sqls = prepared(db, () => { updated = db.appendTodoTimeline(id, '第一条', { kind: 'note' }) })
  assert.equal(sqls.filter(isTodoUpdate).length, 1)
  assert.equal(sqls.filter(isTodoRead).length, 2, 'one read before the write, one for the returned row')
  assert.deepEqual(updated, db.getTodo(id))
  assert.deepEqual(updated.timeline.at(-1).event, '第一条')
  assert.equal(updated.timeline.at(-1).kind, 'note')
  assert.equal(db.appendTodoTimeline('td-missing', 'x'), null)
  assert.throws(() => db.updateTodo('td-missing', { title: 'x' }), /Todo not found/)

  // updateTodo and the append helpers share one write path: a field that is not patched keeps its stored value.
  db.appendTodoChat(id, { role: 'user', text: '续聊' })
  const before = db.getTodo(id)
  const patched = db.updateTodo(id, { lastError: '门禁失败' })
  assert.equal(patched.lastError, '门禁失败')
  assert.deepEqual(patched.timeline, before.timeline)
  assert.deepEqual(patched.buildChat, before.buildChat)
  assert.equal(db.appendTodoTimeline(id, '第二条').lastError, '门禁失败')
  assert.deepEqual(db.getTodo(id).timeline.map(e => e.event).slice(-2), ['第一条', '第二条'])
})

test('#185 appendTodoChatEntries 一次写入，落库与逐条 appendTodoChat 相同（含两类上限裁剪）', t => {
  const { db } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const a = db.createTodo({ projectId: project.id, title: '逐条', kind: 'research' }).id
  const b = db.createTodo({ projectId: project.id, title: '批量', kind: 'research' }).id
  const entries = []
  for (let i = 0; i < MAX_RUN_LOG_ENTRIES + MAX_CHAT_ENTRIES + 40; i += 1) {
    entries.push(i % 6 === 0
      ? { at: 1000 + i, role: i % 12 ? 'assistant' : 'user', text: `对话 ${i}` }
      : { at: 1000 + i, role: RUN_LOG_ROLE, seq: i, type: 'text', text: `运行 ${i}` })
  }
  for (const entry of entries) db.appendTodoChat(a, entry)
  let result
  const sqls = prepared(db, () => { result = db.appendTodoChatEntries(b, entries) })
  assert.equal(sqls.filter(isTodoUpdate).length, 1)
  const one = db.getTodo(a).buildChat
  const batch = db.getTodo(b).buildChat
  assert.deepEqual(batch, one)
  assert.deepEqual(result.buildChat, batch)
  assert.equal(batch.filter(e => e.role === RUN_LOG_ROLE).length, MAX_RUN_LOG_ENTRIES)
  assert.equal(batch.filter(e => e.role !== RUN_LOG_ROLE).length, MAX_CHAT_ENTRIES)
  assert.equal(batch.at(-1).text, entries.at(-1).text)

  // Rows without a timestamp get one; a second batch lands after the first.
  const before = Date.now()
  const next = db.appendTodoChatEntries(b, [{ role: 'user', text: '无时间戳' }, { role: 'assistant', text: '第二条' }]).buildChat
  assert.deepEqual(next.slice(-2).map(e => e.text), ['无时间戳', '第二条'])
  assert.ok(next.at(-2).at >= before && next.at(-1).at >= before)
  assert.equal(db.appendTodoChatEntries('td-missing', [{ role: 'user', text: 'x' }]), null)
  assert.equal(db.appendTodoChat('td-missing', { role: 'user', text: 'x' }), null)
})

test('#185 运行日志一次冲刷一次批量写入（#187 起不重写卡片行）：seq 连续、事件与落库一致、卡片被删时不写不发', t => {
  const { db } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const { id: todoId } = db.createTodo({ projectId: project.id, title: '运行中', kind: 'research' })
  db.appendTodoChat(todoId, { role: 'user', text: '开工' })
  const listeners = new Map()
  const emitted = []
  const tap = createRunLogTap({
    db, log: quiet, flushMs: 24 * 60 * 60 * 1000,
    emit: (type, payload) => emitted.push({ type, payload }),
    owner: () => ({ todoId, src: 'build' }),
    runtime: { connect(sid, fn) { listeners.set(sid, fn); return { close() {} } } },
  })
  tap.observe('chat.run.started', 'sess-1')
  const frame = f => listeners.get('sess-1')({ run_id: 'run-1', ...f })
  const feed = n => {
    for (let i = 0; i < n; i += 1) {
      frame({ event: 'message.delta', text: `第 ${i} 步` })
      frame({ event: 'tool.started', call_id: `c-${n}-${i}`, name: 'terminal', input: { command: `echo ${i}` } })
      frame({ event: 'tool.completed', call_id: `c-${n}-${i}`, result: `输出 ${i}` })
    }
  }

  feed(3) // 3 × (text row + tool row) = 6 rows in one flush
  const first = prepared(db, () => tap.flushAll())
  assert.equal(first.filter(isTodoUpdate).length, 0, 'six rows, no card row write (one before #187)')
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].type, RUN_LOG_EVENT)
  assert.deepEqual(emitted[0].payload.entries.map(e => e.seq), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(emitted[0].payload.entries.map(e => e.type), ['text', 'tool', 'text', 'tool', 'text', 'tool'])
  const stored = () => db.getTodo(todoId).buildChat.filter(e => e.role === RUN_LOG_ROLE)
  assert.deepEqual(stored().map(({ at, ...row }) => row), emitted[0].payload.entries.map(({ at, ...row }) => row))
  assert.equal(db.getTodo(todoId).buildChat[0].text, '开工', 'conversation rows are untouched')

  feed(2)
  const second = prepared(db, () => tap.flushAll())
  assert.equal(second.filter(isTodoUpdate).length, 0)
  assert.deepEqual(emitted[1].payload.entries.map(e => e.seq), [7, 8, 9, 10])
  assert.deepEqual(stored().map(e => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

  assert.equal(prepared(db, () => tap.flushAll()).filter(isTodoUpdate).length, 0, 'nothing pending, nothing written')

  // Card deleted mid-run: the pending rows are dropped without a write, an event or a throw.
  feed(1)
  db.deleteTodo(todoId)
  const gone = prepared(db, () => tap.flushAll())
  assert.equal(gone.filter(isTodoUpdate).length, 0)
  assert.equal(emitted.length, 2)
})
