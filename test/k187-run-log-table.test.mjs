// @tier integration @area runtime todos
// #187 存储层折中档的行为与结构守卫：
// 1. 核心库连接 synchronous = NORMAL（每次打开都设置；WAL / 外键 / busy_timeout / 页缓存不变）。
// 2. 运行日志行存进 todo_run_log，卡片行的 build_chat_json 只留对话行；所有读路径拿到的 buildChat 与改前的单列
//    JSON 逐项、逐字节相同（随机操作序列对照改前模型 clampBuildChat([...旧, ...新])）。
// 3. 运行日志冲刷不读不写卡片行（updated_at 不动），WAL 不随卡片行大小增长；两类上限、seq 连续、卡片被删不写。
// 4. 旧库升级：改前代码录制的 build_chat_json（test/fixtures/recorded/k187-legacy-build-chat.json）升级后读出
//    逐字节不变；迁移幂等、一个事务、失败不动旧数据且下次打开重试；反向合并（回滚）往返不变。
// 5. 删除 / 引用扫描 / 容量统计 / 归档裁剪链路跟随新表。
// 6. 回滚脚本 scripts/run-log-restore.mjs：默认只预览，--apply 并回，内核在跑时拒绝。
// 数值基线见 .agents/tools/core-bench（本文件只锁行为与结构）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  CORE_DB_CACHE_KIB, CORE_DB_SYNCHRONOUS, DB_FILENAME, MAX_CHAT_ENTRIES, MAX_CHAT_ENTRY_CHARS, MAX_RUN_LOG_ENTRIES, clampBuildChat, createCoreEngine,
  fitTodoDetail, openCoreDb,
} from '../src/core/index.mjs'
import {
  RUN_LOG_PENDING_INDEX, RUN_LOG_SCHEMA_SQL, RUN_LOG_TABLE, mergeBuildChat, migrateRunLogRows, restoreRunLogRows,
} from '../src/core/run-log-store.mjs'
import { createRunLogTap } from '../src/core/run-log-tap.mjs'
import { RUN_LOG_EVENT, RUN_LOG_ROLE } from '../src/shared/run-log.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { dbstatTableBytes, hasDbstat } from './helpers/dbstat.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const LEGACY = JSON.parse(readFileSync(new URL('./fixtures/recorded/k187-legacy-build-chat.json', import.meta.url), 'utf8'))
const legacyCard = name => LEGACY.cards.find(card => card.name === name)
const isRun = entry => entry?.role === RUN_LOG_ROLE

function dirs(t) {
  const { root, defer } = tempDir(t, 'ic-k187-')
  return { dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), defer }
}
function openDb(t) {
  const d = dirs(t)
  const db = openCoreDb(d)
  d.defer(() => { try { db.db.close() } catch {} })
  return { ...d, db }
}
// A second open of the same data dir (the previous handle must be closed by the caller).
function reopen(d) {
  const db = openCoreDb({ dataDir: d.dataDir, workspaceDir: d.workspaceDir })
  d.defer(() => { try { db.db.close() } catch {} })
  return db
}
const pragma = (db, name) => Object.values(db.db.prepare(`PRAGMA ${name}`).get())[0]
const prepared = (db, fn) => {
  const raw = db.db.prepare.bind(db.db)
  const seen = []
  db.db.prepare = sql => { seen.push(String(sql)); return raw(sql) }
  try { fn() } finally { db.db.prepare = raw }
  return seen
}
const column = (db, id) => db.db.prepare('SELECT build_chat_json FROM todos WHERE id = ?').get(id).build_chat_json
const tableRows = (db, id) => db.db.prepare(`SELECT pos, entry_json FROM ${RUN_LOG_TABLE} WHERE todo_id = ? ORDER BY pos`).all(id)
const tableCount = (db, id) => Number(db.db.prepare(`SELECT COUNT(*) AS n FROM ${RUN_LOG_TABLE} WHERE todo_id = ?`).get(id).n)
const hasTable = db => Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${RUN_LOG_TABLE}'`).get())
// The list every reader must get, byte for byte (key order included).
const sameList = (actual, expected, msg) => {
  assert.deepEqual(actual, expected, msg)
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), msg)
}
// Card row holds conversation rows only; the table holds at most both caps.
function assertLayout(db, id) {
  const conv = JSON.parse(column(db, id))
  assert.equal(conv.some(isRun), false, 'no run row left in todos.build_chat_json')
  const rows = tableRows(db, id)
  assert.ok(rows.filter(r => r.entry_json !== null).length <= MAX_RUN_LOG_ENTRIES, 'run rows within their cap')
  assert.ok(rows.filter(r => r.entry_json === null).length <= MAX_CHAT_ENTRIES, 'markers within the conversation cap')
}
// Turns a data dir into the layout from before #187: no run-log table, no pending index, the whole list in the column.
function toLegacyLayout(dataDir, columns) {
  const raw = new DatabaseSync(join(dataDir, DB_FILENAME))
  try {
    raw.exec(`DROP TABLE IF EXISTS ${RUN_LOG_TABLE}; DROP INDEX IF EXISTS ${RUN_LOG_PENDING_INDEX}`)
    const set = raw.prepare('UPDATE todos SET build_chat_json = ? WHERE id = ?')
    for (const [id, json] of Object.entries(columns)) assert.equal(Number(set.run(json, id).changes), 1, `legacy column written for ${id}`)
    assert.equal(hasTable(raw), false)
  } finally {
    raw.close()
  }
}
function seedLegacyCards(db) {
  const project = db.createProject({ name: 'legacy', autoDispatch: false })
  for (const card of LEGACY.cards) db.createTodo({ id: card.id, projectId: project.id, title: card.name, kind: 'research' })
  db.db.prepare('UPDATE todos SET updated_at = 1000 + number').run()
  return project
}
// A run-log tap on one card with a frame feeder (flushes only when told).
function tapOn(db, todoId, { emitted = [], sid = 'sess-1', src = 'build' } = {}) {
  const listeners = new Map()
  const tap = createRunLogTap({
    db, log: quiet, flushMs: 24 * 60 * 60 * 1000,
    emit: (type, payload) => emitted.push({ type, payload }),
    owner: () => ({ todoId, src }),
    runtime: { connect(s, fn) { listeners.set(s, fn); return { close() {} } } },
  })
  tap.observe('chat.run.started', sid)
  const frame = f => listeners.get(sid)({ run_id: 'run-1', ...f })
  const feed = (n, tag = 'c') => {
    for (let i = 0; i < n; i += 1) {
      frame({ event: 'message.delta', text: `第 ${i} 步` })
      frame({ event: 'tool.started', call_id: `${tag}-${n}-${i}`, name: 'terminal', input: { command: `echo ${i}` } })
      frame({ event: 'tool.completed', call_id: `${tag}-${n}-${i}`, result: `输出 ${i}` })
    }
  }
  return { tap, frame, feed, emitted }
}

test('#187 核心库连接 synchronous = NORMAL：每次打开都设置，WAL / 外键 / busy_timeout / 页缓存保持', t => {
  const d = openDb(t)
  const check = db => {
    assert.equal(pragma(db, 'synchronous'), 1, 'NORMAL')
    assert.equal(pragma(db, 'journal_mode'), 'wal')
    assert.equal(pragma(db, 'foreign_keys'), 1)
    assert.equal(pragma(db, 'busy_timeout'), 5000)
    assert.equal(pragma(db, 'cache_size'), -CORE_DB_CACHE_KIB)
  }
  assert.equal(CORE_DB_SYNCHRONOUS, 'NORMAL')
  check(d.db)
  // Commits and rollbacks behave as before under NORMAL.
  const project = d.db.createProject({ name: 'p', autoDispatch: false })
  const { id } = d.db.createTodo({ projectId: project.id, title: '卡', kind: 'research' })
  d.db.db.exec('BEGIN IMMEDIATE')
  d.db.updateTodo(id, { lastError: '回滚掉' })
  d.db.appendTodoRunLog(id, [{ role: RUN_LOG_ROLE, seq: 1, type: 'text', text: '回滚掉' }])
  d.db.db.exec('ROLLBACK')
  assert.equal(d.db.getTodo(id).lastError, '')
  assert.deepEqual(d.db.getTodo(id).buildChat, [])
  d.db.updateTodo(id, { lastError: '已提交' })
  d.db.db.close()

  const again = reopen(d)
  check(again)
  assert.equal(again.getTodo(id).lastError, '已提交')
  // Per connection, not stored in the file: a plain connection still gets SQLite's default (FULL = 2), so going
  // back is the constant alone.
  const plain = new DatabaseSync(join(d.dataDir, DB_FILENAME))
  try { assert.equal(Object.values(plain.prepare('PRAGMA synchronous').get())[0], 2) } finally { plain.close() }
})

test('#187 表结构：主键 (todo_id, pos) 按序读取不排序，存储列只有三列，虚拟列可查；待迁移检查走部分索引', t => {
  const { db } = openDb(t)
  const plan = sql => db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => r.detail).join(' | ')
  assert.deepEqual(db.db.prepare(`PRAGMA table_info(${RUN_LOG_TABLE})`).all().map(c => c.name), ['todo_id', 'pos', 'entry_json'])
  const virtual = db.db.prepare(`PRAGMA table_xinfo(${RUN_LOG_TABLE})`).all().filter(c => c.hidden === 2).map(c => c.name)
  assert.deepEqual(virtual, ['seq', 'at', 'type', 'src', 'run_id', 'call_id', 'tool', 'status', 'text'])
  assert.match(plan(`SELECT entry_json FROM ${RUN_LOG_TABLE} WHERE todo_id = 'x' ORDER BY pos`), /USING INDEX sqlite_autoindex_todo_run_log_1 \(todo_id=\?\)/)
  // Rows up to a page stay in the table's b-tree page (a table clustered by card would move every row over ~1 KB to an overflow page).
  assert.doesNotMatch(db.db.prepare(`SELECT sql FROM sqlite_master WHERE name = '${RUN_LOG_TABLE}'`).get().sql, /WITHOUT\s+ROWID/i)
  assert.doesNotMatch(plan(`SELECT entry_json FROM ${RUN_LOG_TABLE} WHERE todo_id = 'x' ORDER BY pos`), /TEMP B-TREE/)
  // The check every open runs: answered from the (empty) partial index, not by reading every card row.
  assert.match(plan(`SELECT id FROM todos WHERE instr(build_chat_json, '"role":"run"') > 0`), new RegExp(RUN_LOG_PENDING_INDEX))
  // The check every flush runs for its card: a lookup in the same index, never the card row.
  assert.match(plan(`SELECT 1 FROM todos INDEXED BY ${RUN_LOG_PENDING_INDEX} WHERE id = 'x' AND instr(build_chat_json, '"role":"run"') > 0`), new RegExp(`USING INDEX ${RUN_LOG_PENDING_INDEX} \\(id=\\?\\)`))

  const project = db.createProject({ name: 'p', autoDispatch: false })
  const { id } = db.createTodo({ projectId: project.id, title: '卡', kind: 'research' })
  db.appendTodoRunLog(id, [
    { at: 5, role: RUN_LOG_ROLE, seq: 1, type: 'text', src: 'build', runId: 'run-1', text: '先看目录', chars: 4 },
    { at: 6, role: RUN_LOG_ROLE, seq: 2, type: 'tool', src: 'build', runId: 'run-1', callId: 'c1', name: 'terminal', args: 'ls', sig: 'terminal#1', status: 'done', ms: null },
  ])
  const rows = db.db.prepare(`SELECT pos, seq, at, type, src, run_id, call_id, tool, status, text FROM ${RUN_LOG_TABLE} WHERE todo_id = ? ORDER BY pos`).all(id)
  assert.deepEqual(rows.map(r => ({ ...r })), [
    { pos: 1, seq: 1, at: 5, type: 'text', src: 'build', run_id: 'run-1', call_id: null, tool: null, status: null, text: '先看目录' },
    { pos: 2, seq: 2, at: 6, type: 'tool', src: 'build', run_id: 'run-1', call_id: 'c1', tool: 'terminal', status: 'done', text: null },
  ])
  // `ms: null` and a missing `ms` are different rows; both survive the round trip (why the row is stored whole).
  const [text, tool] = db.getTodo(id).buildChat
  assert.equal('ms' in text, false)
  assert.equal(tool.ms, null)
  assert.equal(db.db.prepare('SELECT 1 AS hit FROM todos WHERE instr(build_chat_json, \'"role":"run"\') > 0').get(), undefined)
})

test('#187 mergeBuildChat：标记从最新的对话行往前配对，首条运行行之前的对话行排在最前，多余标记忽略', () => {
  const r = n => ({ role: RUN_LOG_ROLE, seq: n })
  const c = n => ({ role: 'user', text: `c${n}` })
  const conv = [c(1), c(2), c(3)]
  assert.equal(mergeBuildChat(conv, []), conv, 'no table rows: the stored list itself')
  assert.equal(mergeBuildChat(conv, undefined), conv)
  assert.deepEqual(mergeBuildChat(conv, [r(1), null, r(2), null]), [c(1), r(1), c(2), r(2), c(3)])
  assert.deepEqual(mergeBuildChat(conv, [null, null, null, r(1)]), [c(1), c(2), c(3), r(1)])
  assert.deepEqual(mergeBuildChat(conv, [r(1), r(2)]), [c(1), c(2), c(3), r(1), r(2)])
  assert.deepEqual(mergeBuildChat([c(3)], [null, r(1), null, r(2), null]), [r(1), r(2), c(3)], 'two markers lost their rows')
  assert.deepEqual(mergeBuildChat([], [r(1), null]), [r(1)])
  assert.deepEqual(mergeBuildChat('not a list', [r(1)]), [r(1)])
  assert.deepEqual(mergeBuildChat([null, 'x'], [r(1), null]), [null, r(1), 'x'], 'a null conversation entry is not a marker')
  // A row that still holds run rows (an older build appended to it after a rollback): those rows and everything
  // after them are newer than the table rows; the conversation rows before them pair with the markers as usual.
  assert.deepEqual(mergeBuildChat([c(1), c(2), r(8), c(3), r(9)], [r(1), null, r(2)]), [c(1), r(1), c(2), r(2), r(8), c(3), r(9)])
  assert.deepEqual(mergeBuildChat([r(8), c(3)], [r(1), null, r(2)]), [r(1), r(2), r(8), c(3)])
  const unsplit = [c(1), r(8), c(2)]
  assert.equal(mergeBuildChat(unsplit, []), unsplit, 'never split, nothing in the table: the stored list itself')
})

test('#187 读写等价：随机操作序列下 buildChat 与改前单列模型逐字节相同（三张卡交错，含重开库）', t => {
  const d = openDb(t)
  let db = d.db
  let seed = 187
  const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let x = Math.imul(seed ^ seed >>> 15, 1 | seed); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) / 4294967296 }
  const pick = n => Math.floor(rnd() * n)
  let clock = 1000
  let seq = 0
  const conv = () => {
    const roll = rnd()
    if (roll < 0.04) return { at: clock += 1, role: 'assistant', src: 'review', runId: `run-${pick(5)}`, text: `长回复 ${'字'.repeat(MAX_CHAT_ENTRY_CHARS + 50)}` }
    return { at: clock += 1, role: roll < 0.5 ? 'user' : 'assistant', text: `对话 ${clock}` }
  }
  const run = () => {
    seq += 1
    const roll = rnd()
    const base = { at: clock - pick(40), role: RUN_LOG_ROLE, seq, src: roll < 0.2 ? 'review' : 'build', runId: `run-${pick(5)}` }
    if (roll < 0.35) return { ...base, type: 'text', text: roll < 0.02 ? 'x'.repeat(MAX_CHAT_ENTRY_CHARS + 9) : `运行 ${seq}`, chars: 4 }
    if (roll < 0.8) return { ...base, type: 'tool', callId: `c${seq}`, name: 'terminal', args: `echo ${seq}`, sig: `terminal#${seq % 7}`, status: 'done', ms: roll < 0.5 ? null : pick(900), ...(roll < 0.6 ? { out: `输出 ${seq}` } : {}) }
    return { ...base, type: 'result', callId: `c${seq - 1}`, status: 'failed', ms: pick(900) }
  }
  const mixed = n => Array.from({ length: n }, () => (rnd() < 0.22 ? conv() : run()))
  // What updateTodo({ buildChat }) may be handed: entries of any shape, run rows without seq, in any order.
  const anyList = n => Array.from({ length: n }, () => {
    const roll = rnd()
    if (roll < 0.03) return null
    if (roll < 0.05) return `文本 ${pick(99)}`
    if (roll < 0.06) return pick(99)
    if (roll < 0.12) return { role: RUN_LOG_ROLE, type: 'text', text: `无 seq ${pick(99)}` }
    return roll < 0.3 ? conv() : run()
  })
  // Before #187: one JSON array, appended to and clamped as a whole.
  const appended = (list, entries) => clampBuildChat([...list, ...entries.map(entry => ({ at: 0, ...entry }))])

  const project = db.createProject({ name: 'p', autoDispatch: false })
  const first = anyList(30)
  const cards = [
    { id: db.createTodo({ projectId: project.id, title: '卡 甲', kind: 'research', buildChat: first, sessionId: 'sess-jia' }).id, list: clampBuildChat(first) },
    { id: db.createTodo({ projectId: project.id, title: '卡 乙', kind: 'research' }).id, list: [] },
    { id: db.createTodo({ projectId: project.id, title: '卡 丙', kind: 'research' }).id, list: [] },
  ]
  db.updateTodo(cards[1].id, { dependsOn: [cards[0].id], reviewSessionId: 'sess-yi-review' })
  const counts = {}
  const capHit = { run: false, conv: false }
  for (let step = 0; step < 420; step += 1) {
    const card = cards[pick(cards.length)]
    const roll = rnd()
    let op
    let returned
    if (roll < 0.14) {
      op = 'appendTodoChat(conversation)'
      const entry = conv()
      returned = db.appendTodoChat(card.id, entry).buildChat
      card.list = appended(card.list, [entry])
    } else if (roll < 0.30) {
      op = 'appendTodoChat(run)'
      const entry = run()
      returned = db.appendTodoChat(card.id, entry).buildChat
      card.list = appended(card.list, [entry])
    } else if (roll < 0.50) {
      op = 'appendTodoChatEntries(mixed)'
      const entries = mixed(1 + pick(40))
      returned = db.appendTodoChatEntries(card.id, entries).buildChat
      card.list = appended(card.list, entries)
    } else if (roll < 0.53) {
      op = 'appendTodoChatEntries(over both caps)'
      const entries = mixed(MAX_RUN_LOG_ENTRIES + MAX_CHAT_ENTRIES + pick(60))
      returned = db.appendTodoChatEntries(card.id, entries).buildChat
      card.list = appended(card.list, entries)
    } else if (roll < 0.78) {
      op = 'appendTodoRunLog'
      const rows = Array.from({ length: 1 + pick(12) }, run)
      assert.equal(db.appendTodoRunLog(card.id, rows), true)
      card.list = appended(card.list, rows)
    } else if (roll < 0.83) {
      op = 'updateTodo({ buildChat })'
      const list = roll < 0.79 ? [] : anyList(pick(330))
      returned = db.updateTodo(card.id, { buildChat: list }).buildChat
      card.list = clampBuildChat(list)
    } else if (roll < 0.90) {
      op = 'updateTodo(other field)'
      returned = db.updateTodo(card.id, { lastError: `e${step}` }).buildChat
    } else if (roll < 0.95) {
      op = 'appendTodoTimeline'
      returned = db.appendTodoTimeline(card.id, `事件 ${step}`).buildChat
    } else {
      op = 'reopen'
      db.db.close()
      db = reopen(d)
      assert.deepEqual(db.runLogMigration, { cards: 0, rows: 0, ms: db.runLogMigration.ms, error: '' })
    }
    counts[op] = (counts[op] || 0) + 1
    if (returned) sameList(returned, card.list, `step ${step}: value returned by ${op}`)
    for (const c of cards) {
      sameList(db.getTodo(c.id).buildChat, c.list, `step ${step} after ${op}`)
      assertLayout(db, c.id)
      capHit.run ||= c.list.filter(isRun).length === MAX_RUN_LOG_ENTRIES
      capHit.conv ||= c.list.filter(e => !isRun(e)).length === MAX_CHAT_ENTRIES
    }
  }
  assert.ok(Object.keys(counts).length === 9 && Object.values(counts).every(n => n >= 3), `every operation exercised: ${JSON.stringify(counts)}`)
  assert.deepEqual(capHit, { run: true, conv: true }, 'both caps were reached along the way')

  // Every other reader of a whole card returns the same list.
  for (const todo of db.listTodos({ includeArchived: true })) sameList(todo.buildChat, cards.find(c => c.id === todo.id).list, 'listTodos')
  sameList(db.getTodoBySessionId('sess-jia').buildChat, cards[0].list, 'getTodoBySessionId (build session)')
  sameList(db.getTodoBySessionId('sess-yi-review').buildChat, cards[1].list, 'getTodoBySessionId (review session)')
  sameList(db.listDependentTodos(cards[0].id)[0].buildChat, cards[1].list, 'listDependentTodos')
  const found = db.searchWorkspace('卡', { projectId: project.id }).todos
  assert.equal(found.length, 3)
  for (const todo of found) sameList(todo.buildChat, cards.find(c => c.id === todo.id).list, 'searchWorkspace')
  const full = db.listTodosPage({ includeArchived: true }).todos // default projection: the whole card
  assert.equal(full.length, 3)
  for (const todo of full) sameList(todo.buildChat, cards.find(c => c.id === todo.id).list, 'listTodosPage (full)')
  // Projections that never carried the list still do not.
  for (const todo of db.listTodosPage({ projection: 'card' }).todos) assert.equal('buildChat' in todo, false)
  for (const todo of db.listTodosPage({ projection: 'summary' }).todos) assert.equal('buildChat' in todo, false)
})

test('#187 表里一行读不出来：只丢这一行，其余行与对话行顺序不变，之后的追加与批量读取照常；非 JSON 文本写不进表', t => {
  const { db } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const { id } = db.createTodo({ projectId: project.id, title: '卡', kind: 'research' })
  const run = seq => ({ at: seq, role: RUN_LOG_ROLE, seq, type: 'text', text: `运行 ${seq}` })
  db.appendTodoRunLog(id, [run(1), run(2)])
  db.appendTodoChat(id, { at: 9, role: 'user', text: '中途' })
  db.appendTodoRunLog(id, [run(3)])
  // The table refuses text that is not JSON (its generated columns are evaluated on write) …
  assert.throws(() => db.db.prepare(`UPDATE ${RUN_LOG_TABLE} SET entry_json = '{"role":"run","seq":2' WHERE todo_id = ? AND pos = 2`).run(id), /malformed JSON/)
  assert.throws(() => db.db.prepare(`INSERT INTO ${RUN_LOG_TABLE} (todo_id, pos, entry_json) VALUES (?, 99, 'not json')`).run(id), /malformed JSON/)
  // … but SQLite also accepts JSON5, which JSON.parse does not: a row written like that from outside the kernel.
  assert.equal(Number(db.db.prepare(`UPDATE ${RUN_LOG_TABLE} SET entry_json = '{role:"run",seq:2,}' WHERE todo_id = ? AND pos = 2`).run(id).changes), 1)
  const order = list => list.map(e => e.seq || e.text)
  assert.deepEqual(order(db.getTodo(id).buildChat), [1, '中途', 3])
  assert.deepEqual(order(db.listTodos({ includeArchived: true })[0].buildChat), [1, '中途', 3])
  db.appendTodoRunLog(id, [run(4)])
  db.appendTodoChat(id, { at: 10, role: 'assistant', text: '回复' })
  assert.deepEqual(order(db.getTodo(id).buildChat), [1, '中途', 3, 4, '回复'])
})

test('#187 批量读取跨 500 张卡的边界：listTodos / listTodosPage 每张卡的 buildChat 与逐卡 getTodo 相同', t => {
  const { db } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const ids = []
  for (let i = 0; i < 503; i += 1) ids.push(db.createTodo({ projectId: project.id, title: `卡 ${i}`, kind: 'research' }).id)
  const withRows = [0, 250, 499, 500, 502]
  for (const i of withRows) {
    db.appendTodoChat(ids[i], { at: i, role: 'user', text: `开工 ${i}` })
    db.appendTodoRunLog(ids[i], [{ at: i, role: RUN_LOG_ROLE, seq: 1, type: 'text', text: `运行 ${i}` }, { at: i, role: RUN_LOG_ROLE, seq: 2, type: 'text', text: `第二行 ${i}` }])
  }
  db.appendTodoChat(ids[1], { at: 1, role: 'user', text: '只有对话' })
  const expected = new Map(ids.map(id => [id, db.getTodo(id).buildChat]))
  assert.deepEqual(withRows.map(i => expected.get(ids[i]).map(e => e.text)), withRows.map(i => [`开工 ${i}`, `运行 ${i}`, `第二行 ${i}`]))
  const all = db.listTodos({ includeArchived: true })
  assert.equal(all.length, 503)
  for (const todo of all) sameList(todo.buildChat, expected.get(todo.id), `listTodos ${todo.title}`)
  const page = db.listTodosPage({ limit: 2000 })
  assert.equal(page.todos.length, 503)
  for (const todo of page.todos) sameList(todo.buildChat, expected.get(todo.id), `listTodosPage ${todo.title}`)
  // Keyset pages: each page carries the rows of its own cards only.
  let cursor = ''
  let seen = 0
  for (let guard = 0; guard < 10; guard += 1) {
    const part = db.listTodosPage({ limit: 200, cursor })
    for (const todo of part.todos) sameList(todo.buildChat, expected.get(todo.id), 'paged')
    seen += part.todos.length
    if (!part.hasMore) break
    cursor = part.nextCursor
  }
  assert.equal(seen, 503)
})

test('#187 中途追加的指令排在 at 更早的运行行之前：顺序按追加先后保存，不按时间戳推断', t => {
  const { db } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const { id } = db.createTodo({ projectId: project.id, title: '卡', kind: 'research' })
  const run = (seq, at) => ({ at, role: RUN_LOG_ROLE, seq, type: 'text', text: `运行 ${seq}` })
  db.appendTodoChat(id, { at: 10, role: 'user', text: '开工' })
  db.appendTodoRunLog(id, [run(1, 20), run(2, 30)])
  db.appendTodoChat(id, { at: 100, role: 'user', text: '中途追加' }) // sent while rows 3 and 4 were still buffered
  db.appendTodoRunLog(id, [run(3, 40), run(4, 50)])
  db.appendTodoChat(id, { at: 110, role: 'assistant', text: '回复' })
  const chat = db.getTodo(id).buildChat
  assert.deepEqual(chat.map(e => e.seq || e.text), ['开工', 1, 2, '中途追加', 3, 4, '回复'])
  assert.notDeepEqual(chat.map(e => e.at), [...chat.map(e => e.at)].sort((a, b) => a - b), 'append order differs from timestamp order here')
  assert.deepEqual(tableRows(db, id).map(r => (r.entry_json === null ? 'marker' : JSON.parse(r.entry_json).seq)), [1, 2, 'marker', 3, 4, 'marker'])
  assert.deepEqual(JSON.parse(column(db, id)).map(e => e.text), ['开工', '中途追加', '回复'])
})

test('#187 运行日志冲刷不读不写卡片行：updated_at 不动，WAL 不随卡片行大小增长，卡片被删不写不发', t => {
  const { db, dataDir } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const small = db.createTodo({ projectId: project.id, title: '小行', kind: 'research' }).id
  const big = db.createTodo({ projectId: project.id, title: '大行', kind: 'research' }).id
  db.updateTodo(big, { diffs: Array.from({ length: 20 }, (_, i) => ({ path: `src/f${i}.mjs`, hunk: Array.from({ length: 300 }, (_, n) => `+const v${i}_${n} = ${n}`).join('\n') })) })
  const rowBytes = Number(db.db.prepare('SELECT length(diffs_json) AS n FROM todos WHERE id = ?').get(big).n)
  assert.ok(rowBytes > 55_000, `a card row of production size, got ${rowBytes} B`)
  const walPath = join(dataDir, `${DB_FILENAME}-wal`)
  const walOf = fn => {
    db.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0')
    fn()
    const size = statSync(walPath).size
    db.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 1000')
    return size
  }
  const wal = {}
  for (const [name, todoId] of [['small', small], ['big', big]]) {
    db.appendTodoChat(todoId, { role: 'user', text: '开工' })
    const stamp = () => db.db.prepare('SELECT updated_at, build_chat_json FROM todos WHERE id = ?').get(todoId)
    const before = { ...stamp() }
    const { tap, feed, emitted } = tapOn(db, todoId, { sid: `sess-${name}` })
    feed(3) // 3 × (text row + tool row) = 6 rows
    const first = prepared(db, () => tap.flushAll())
    assert.equal(first.filter(sql => /\bUPDATE todos\b/.test(sql)).length, 0, 'the card row is not written')
    assert.deepEqual(emitted[0].payload.entries.map(e => e.seq), [1, 2, 3, 4, 5, 6])
    feed(2)
    let second
    wal[name] = walOf(() => { second = prepared(db, () => tap.flushAll()) })
    assert.deepEqual(second, [], 'a flush after the first runs cached statements only: no card row read, no statement compiled')
    assert.deepEqual(emitted[1].payload.entries.map(e => e.seq), [7, 8, 9, 10])
    assert.equal(emitted[1].type, RUN_LOG_EVENT)
    assert.deepEqual({ ...stamp() }, before, 'updated_at and the stored conversation rows are untouched')
    const stored = db.getTodo(todoId).buildChat
    assert.equal(stored[0].text, '开工')
    assert.deepEqual(stored.slice(1).map(({ at, ...row }) => row), emitted.flatMap(e => e.payload.entries).map(({ at, ...row }) => row), 'event payload = stored rows')
    assert.deepEqual(prepared(db, () => tap.flushAll()), [], 'nothing pending, nothing done')
  }
  // 4 rows: a couple of 4 KB pages however large the card row is (before #187 the whole row went to the WAL).
  assert.equal(wal.big, wal.small, 'WAL bytes of a flush do not depend on the size of the card row')
  assert.ok(wal.big <= 5 * 4120 + 32, `a flush writes a few pages, got ${wal.big} B`)
  assert.ok(wal.big < rowBytes / 4)

  // Card deleted mid-run: pending rows are dropped without a write, an event or a throw.
  const { tap, feed, emitted } = tapOn(db, small, { sid: 'sess-gone' })
  feed(1)
  db.deleteTodo(small)
  assert.equal(tableCount(db, small), 0, 'the rows left with the card')
  tap.flushAll()
  assert.equal(emitted.length, 0)
  assert.equal(tableCount(db, small), 0)
})

test('#187 appendTodoRunLog：两类上限各自保留条数、seq 跨上限连续、一次超过上限的批次、非运行行拒绝', t => {
  const { db } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const { id } = db.createTodo({ projectId: project.id, title: '卡', kind: 'research' })
  for (let i = 0; i < MAX_CHAT_ENTRIES + 6; i += 1) db.appendTodoChat(id, { role: i % 2 ? 'assistant' : 'user', text: `对话 ${i}` })
  const { tap, feed, emitted } = tapOn(db, id)
  for (let i = 0; i < 70; i += 1) { feed(2, `r${i}`); tap.flushAll() } // 280 rows in 70 flushes
  const chat = db.getTodo(id).buildChat
  const runs = chat.filter(isRun)
  assert.equal(runs.length, MAX_RUN_LOG_ENTRIES)
  assert.deepEqual(runs.map(r => r.seq), Array.from({ length: MAX_RUN_LOG_ENTRIES }, (_, i) => 41 + i), 'the oldest 40 went, seq stays contiguous')
  assert.equal(chat.filter(e => !isRun(e)).length, MAX_CHAT_ENTRIES, 'a long run never evicts the conversation')
  assert.equal(emitted.at(-1).payload.entries.at(-1).seq, 280)
  assert.equal(tableCount(db, id), MAX_RUN_LOG_ENTRIES)

  // One batch larger than the cap keeps its newest rows; long text is clipped like any buildChat entry.
  const batch = Array.from({ length: MAX_RUN_LOG_ENTRIES + 25 }, (_, i) => ({ at: 1, role: RUN_LOG_ROLE, seq: 1000 + i, type: 'text', text: i === MAX_RUN_LOG_ENTRIES + 24 ? 'y'.repeat(MAX_CHAT_ENTRY_CHARS + 500) : `批 ${i}` }))
  assert.equal(db.appendTodoRunLog(id, batch), true)
  const after = db.getTodo(id).buildChat.filter(isRun)
  assert.deepEqual(after.map(r => r.seq), batch.slice(-MAX_RUN_LOG_ENTRIES).map(r => r.seq))
  assert.deepEqual(after.at(-1), clampBuildChat([batch.at(-1)])[0])
  assert.ok(after.at(-1).text.length <= MAX_CHAT_ENTRY_CHARS)

  // A row without a timestamp gets one, as appendTodoChatEntries gives it.
  const before = Date.now()
  db.appendTodoRunLog(id, [{ role: RUN_LOG_ROLE, seq: 2000, type: 'text', text: '无时间戳' }])
  const last = db.getTodo(id).buildChat.filter(isRun).at(-1)
  assert.ok(last.at >= before)
  assert.equal(Object.keys(last)[0], 'at')

  assert.equal(db.appendTodoRunLog('td-missing', [{ role: RUN_LOG_ROLE, seq: 1 }]), false)
  assert.equal(db.appendTodoRunLog('td-missing', []), false)
  assert.equal(db.appendTodoRunLog(id, []), true)
  const count = tableCount(db, id)
  assert.throws(() => db.appendTodoRunLog(id, [{ role: RUN_LOG_ROLE, seq: 3000 }, { role: 'user', text: '对话行' }]), /run-log rows only/)
  assert.equal(tableCount(db, id), count, 'a rejected batch writes nothing')
})

test('#187 旧库升级：改前代码录制的 build_chat_json 迁移后逐字节读回，幂等，新库无事可做', t => {
  const d = openDb(t)
  assert.deepEqual({ ...d.db.runLogMigration, ms: 0 }, { cards: 0, rows: 0, ms: 0, error: '' }, 'a new database has nothing to move')
  seedLegacyCards(d.db)
  d.db.db.close()
  toLegacyLayout(d.dataDir, Object.fromEntries(LEGACY.cards.map(card => [card.id, card.buildChatJson])))

  const db = reopen(d)
  const expectRows = LEGACY.cards.reduce((n, card) => n + JSON.parse(card.buildChatJson).filter(isRun).length, 0)
  assert.equal(db.runLogMigration.error, '')
  assert.equal(db.runLogMigration.cards, 3, 'interleaved, capped, run-only')
  assert.equal(db.runLogMigration.rows, expectRows)
  assert.equal(expectRows, 14 + MAX_RUN_LOG_ENTRIES + 4)
  for (const card of LEGACY.cards) {
    const list = JSON.parse(card.buildChatJson)
    const got = db.getTodo(card.id)
    assert.equal(JSON.stringify(got.buildChat), card.buildChatJson, `${card.name}: read back byte for byte`)
    assert.equal(got.updatedAt, 1000 + got.number, `${card.name}: updated_at untouched`)
    assert.equal(column(db, card.id), JSON.stringify(list.filter(e => !isRun(e))), `${card.name}: the row keeps its conversation rows only`)
    assert.deepEqual(tableRows(db, card.id).filter(r => r.entry_json !== null).map(r => r.entry_json), list.filter(isRun).map(e => JSON.stringify(e)), `${card.name}: every run row moved, in order`)
  }
  assert.equal(tableCount(db, legacyCard('conversation-only').id), 0, 'a card without run rows gets no table row')
  // The recorded card where a mid-run note precedes rows with an older timestamp.
  const interleaved = db.getTodo(legacyCard('interleaved').id).buildChat
  assert.deepEqual(interleaved.slice(0, 7).map(e => (isRun(e) ? e.seq : e.role)), ['user', 1, 2, 3, 4, 'user', 5])
  assert.equal(interleaved.find(e => e.seq === 9).ms, null)
  // seq goes on from the migrated rows.
  const capped = legacyCard('capped')
  const lastSeq = JSON.parse(capped.buildChatJson).filter(isRun).at(-1).seq
  const { tap, feed, emitted } = tapOn(db, capped.id)
  feed(1)
  tap.flushAll()
  assert.deepEqual(emitted[0].payload.entries.map(e => e.seq), [lastSeq + 1, lastSeq + 2])
  assert.equal(db.getTodo(capped.id).buildChat.filter(isRun).length, MAX_RUN_LOG_ENTRIES)

  // Idempotent: again on the open handle, and again at the next open.
  assert.deepEqual(migrateRunLogRows(db.db), { cards: 0, rows: 0 })
  const snapshot = LEGACY.cards.map(card => JSON.stringify(db.getTodo(card.id).buildChat))
  db.db.close()
  const again = reopen(d)
  assert.deepEqual({ ...again.runLogMigration, ms: 0 }, { cards: 0, rows: 0, ms: 0, error: '' })
  assert.deepEqual(LEGACY.cards.map(card => JSON.stringify(again.getTodo(card.id).buildChat)), snapshot)
})

test('#187 引擎启动即迁移并记一行日志：卡片详情 RPC 与看板快照读到的内容和改前一致，失败时记告警不拦启动', async t => {
  const d = openDb(t)
  seedLegacyCards(d.db)
  d.db.db.close()
  toLegacyLayout(d.dataDir, Object.fromEntries(LEGACY.cards.map(card => [card.id, card.buildChatJson])))
  const logs = []
  const log = { ...quiet, info: (...args) => logs.push(['info', ...args]), warn: (...args) => logs.push(['warn', ...args]) }
  const start = async () => {
    const engine = createCoreEngine({ dataDir: d.dataDir, workspaceDir: d.workspaceDir, runtime: null, adapters: new Map(), log })
    await engine.startupRecovery
    return engine
  }
  let engine = await start()
  d.defer(() => engine.dispose())
  const moved = logs.filter(l => /run-log rows moved to todo_run_log/.test(String(l[1])))
  assert.equal(moved.length, 1)
  assert.equal(moved[0][0], 'info')
  assert.deepEqual({ ...moved[0][2], ms: 0 }, { cards: 3, rows: 14 + MAX_RUN_LOG_ENTRIES + 4, ms: 0, error: '' })
  for (const card of LEGACY.cards) {
    const detail = await engine.dispatchRpc('get-todo-detail', { todoId: card.id })
    const before = JSON.parse(card.buildChatJson) // what db.getTodo handed to the same RPC before #187
    sameList(detail.todo.buildChat, fitTodoDetail({ ...detail.todo, buildChat: before }).buildChat, `get-todo-detail ${card.name}`)
    if (card.name !== 'capped') assert.equal(JSON.stringify(detail.todo.buildChat), card.buildChatJson, `${card.name}: the whole list reaches the drawer`)
  }
  const state = engine.orchestrator.getStateSnapshot()
  const stubs = state.todos.filter(todo => LEGACY.cards.some(card => card.id === todo.id))
  assert.equal(stubs.length, LEGACY.cards.length)
  for (const stub of stubs) assert.equal('buildChat' in stub, false, 'board cards never carried the list')
  await engine.dispose()

  // The next start has nothing to move and says nothing.
  logs.length = 0
  engine = await start()
  assert.deepEqual(logs.filter(l => /run-log rows/.test(String(l[1]))), [])
  await engine.dispose()

  // A failing pass: one warning, the kernel starts and serves the card as before.
  const failing = legacyCard('run-only')
  {
    const raw = new DatabaseSync(join(d.dataDir, DB_FILENAME))
    raw.exec('PRAGMA foreign_keys = ON')
    restoreRunLogRows(raw)
    raw.exec(`CREATE TRIGGER k187_fail BEFORE INSERT ON ${RUN_LOG_TABLE} WHEN NEW.todo_id = '${failing.id}' BEGIN SELECT RAISE(ABORT, 'k187 injected failure'); END`)
    raw.close()
  }
  logs.length = 0
  engine = await start()
  const warned = logs.filter(l => /run-log rows not moved to todo_run_log/.test(String(l[1])))
  assert.equal(warned.length, 1)
  assert.equal(warned[0][0], 'warn')
  assert.match(warned[0][2].error, /k187 injected failure/)
  const detail = await engine.dispatchRpc('get-todo-detail', { todoId: failing.id })
  assert.equal(JSON.stringify(detail.todo.buildChat), failing.buildChatJson)
})

test('#187 迁移成功后收回 WAL：搬了多少运行日志就写了多少 WAL，打开返回时已交还磁盘', t => {
  const d = openDb(t)
  const project = d.db.createProject({ name: 'p', autoDispatch: false })
  const capped = legacyCard('capped').buildChatJson
  const columns = {}
  for (let i = 0; i < 40; i += 1) columns[d.db.createTodo({ projectId: project.id, title: `卡 ${i}`, kind: 'research' }).id] = capped
  d.db.db.close()
  toLegacyLayout(d.dataDir, columns)
  const moved = 40 * capped.length
  assert.ok(moved > 1_500_000, 'well over a megabyte of run-log rows to move')
  const db = reopen(d)
  assert.deepEqual({ ...db.runLogMigration, ms: 0 }, { cards: 40, rows: 40 * MAX_RUN_LOG_ENTRIES, ms: 0, error: '' })
  const wal = statSync(join(d.dataDir, `${DB_FILENAME}-wal`)).size
  assert.ok(wal < moved / 8, `WAL after the migrating open: ${wal} B for ${moved} B moved`)
  assert.equal(JSON.stringify(db.getTodo(Object.keys(columns)[39]).buildChat), capped)
})

test('#187 迁移只改布局：超过上限的旧列、形似运行行的嵌套值、非紧凑 JSON、坏 JSON 读回都与改前一致', t => {
  const d = openDb(t)
  const project = d.db.createProject({ name: 'p', autoDispatch: false })
  const mk = title => d.db.createTodo({ projectId: project.id, title, kind: 'research' }).id
  const run = seq => ({ at: seq, role: RUN_LOG_ROLE, seq, type: 'text', text: `运行 ${seq}` })
  const over = Array.from({ length: MAX_RUN_LOG_ENTRIES + MAX_CHAT_ENTRIES + 80 }, (_, i) => (i % 9 ? run(i) : { at: i, role: 'user', text: `对话 ${i}` }))
  const columns = {
    [mk('超上限')]: JSON.stringify(over), // written from outside the kernel, never clamped
    [mk('嵌套')]: JSON.stringify([{ role: 'assistant', text: '引用', meta: { role: RUN_LOG_ROLE } }]),
    [mk('非紧凑')]: '[ { "role": "run", "seq": 1 }, { "role": "user", "text": "空格" } ]',
    [mk('坏 JSON')]: '[{"role":"run","seq":1}',
    [mk('非数组')]: '{"role":"run"}',
  }
  d.db.db.close()
  toLegacyLayout(d.dataDir, columns)
  const before = (id, json) => { try { return JSON.parse(json) } catch { return [] } } // what getTodo returned before #187
  const db = reopen(d)
  assert.deepEqual({ ...db.runLogMigration, ms: 0 }, { cards: 1, rows: over.filter(isRun).length, ms: 0, error: '' })
  for (const [id, json] of Object.entries(columns)) assert.deepEqual(db.getTodo(id).buildChat, before(id, json), `card ${db.getTodo(id).title}`)
  const [overId, , spacedId] = Object.keys(columns)
  assert.equal(JSON.stringify(db.getTodo(overId).buildChat), columns[overId], 'nothing clamped by the migration')
  assert.equal(tableCount(db, spacedId), 0, 'not matched by the pending check: stays in the row, still read as before')
  // The next append brings the oversized card within both caps, exactly as the old whole-list clamp did.
  db.appendTodoChat(overId, { at: 9999, role: 'user', text: '续' })
  sameList(db.getTodo(overId).buildChat, clampBuildChat([...over, { at: 9999, role: 'user', text: '续' }]))
  // Rewriting a card normalises whatever its row still held.
  const spaced = db.updateTodo(spacedId, { buildChat: [...db.getTodo(spacedId).buildChat, run(2)] }).buildChat
  assert.deepEqual(spaced.map(e => e.seq || e.text), [1, '空格', 2])
  assertLayout(db, spacedId)
})

test('#187 迁移是一个事务：中途失败不动任何旧数据，未迁移的卡照常读写，下次打开重试成功', t => {
  const d = openDb(t)
  seedLegacyCards(d.db)
  d.db.db.close()
  const columns = Object.fromEntries(LEGACY.cards.map(card => [card.id, card.buildChatJson]))
  toLegacyLayout(d.dataDir, columns)
  const failing = legacyCard('run-only') // the last pending card: the two before it are already written when it fails
  {
    const raw = new DatabaseSync(join(d.dataDir, DB_FILENAME))
    raw.exec(RUN_LOG_SCHEMA_SQL)
    raw.exec(`CREATE TRIGGER k187_fail BEFORE INSERT ON ${RUN_LOG_TABLE} WHEN NEW.todo_id = '${failing.id}' BEGIN SELECT RAISE(ABORT, 'k187 injected failure'); END`)
    raw.close()
  }
  let db = reopen(d)
  assert.match(db.runLogMigration.error, /k187 injected failure/)
  assert.equal(db.runLogMigration.cards, 0)
  assert.equal(Number(db.db.prepare(`SELECT COUNT(*) AS n FROM ${RUN_LOG_TABLE}`).get().n), 0, 'rolled back as a whole')
  for (const card of LEGACY.cards) {
    assert.equal(column(db, card.id), card.buildChatJson, `${card.name}: column untouched`)
    assert.equal(JSON.stringify(db.getTodo(card.id).buildChat), card.buildChatJson, `${card.name}: still read as before`)
  }
  // The kernel keeps working on a card that was not moved: new rows land after the old ones, in order, and the
  // first append splits that card (written whole once, as every append was before #187).
  const card = legacyCard('interleaved')
  const model = JSON.parse(card.buildChatJson)
  const added = [{ at: 1, role: RUN_LOG_ROLE, seq: 15, type: 'text', text: '失败后继续跑' }, { at: 2, role: RUN_LOG_ROLE, seq: 16, type: 'text', text: '第二行' }]
  const { tap, feed, emitted } = tapOn(db, card.id)
  feed(1)
  tap.flushAll()
  assert.deepEqual(emitted[0].payload.entries.map(e => e.seq), [15, 16], 'seq goes on from the rows still in the card row')
  model.push(...db.getTodo(card.id).buildChat.slice(-2))
  sameList(db.getTodo(card.id).buildChat, model, 'first flush on an unsplit card')
  assertLayout(db, card.id)
  feed(1)
  assert.deepEqual(prepared(db, () => tap.flushAll()).filter(sql => /\btodos SET\b/.test(sql)), [], 'the next flush is on the fast path')
  model.push(...db.getTodo(card.id).buildChat.slice(-2))
  db.appendTodoChat(card.id, { at: 3, role: 'user', text: '失败后追加' })
  db.appendTodoRunLog(card.id, [{ at: 4, role: RUN_LOG_ROLE, seq: 19, type: 'text', text: '再一行' }])
  model.push({ at: 3, role: 'user', text: '失败后追加' }, { at: 4, role: RUN_LOG_ROLE, seq: 19, type: 'text', text: '再一行' })
  sameList(db.getTodo(card.id).buildChat, model)
  assert.deepEqual(model.filter(isRun).map(e => e.seq), Array.from({ length: 19 }, (_, i) => i + 1))
  // A conversation row appended to an unsplit card splits it as well.
  const capped = legacyCard('capped')
  db.appendTodoChat(capped.id, { at: 5, role: 'user', text: '未迁移卡上的追加' })
  sameList(db.getTodo(capped.id).buildChat, clampBuildChat([...JSON.parse(capped.buildChatJson), { at: 5, role: 'user', text: '未迁移卡上的追加' }]))
  assertLayout(db, capped.id)
  // The card whose rows cannot be written: the append fails as a whole and its row stays as it was.
  assert.throws(() => db.appendTodoRunLog(failing.id, added), /k187 injected failure/)
  assert.throws(() => db.appendTodoChat(failing.id, { role: 'user', text: 'x' }), /k187 injected failure/)
  assert.equal(column(db, failing.id), failing.buildChatJson)
  assert.equal(JSON.stringify(db.getTodo(failing.id).buildChat), failing.buildChatJson)
  const warned = []
  const failTap = createRunLogTap({
    db, log: { ...quiet, warn: (...args) => warned.push(args) }, flushMs: 24 * 60 * 60 * 1000, emit: () => assert.fail('nothing stored, nothing announced'),
    owner: () => ({ todoId: failing.id, src: 'build' }),
    runtime: { connect(s, fn) { failTap.frame = fn; return { close() {} } } },
  })
  failTap.observe('chat.run.started', 'sess-fail')
  failTap.frame({ run_id: 'run-1', event: 'message.delta', text: '写不进去' })
  failTap.frame({ run_id: 'run-1', event: 'tool.started', call_id: 'c1', name: 'terminal', input: { command: 'ls' } })
  failTap.flushAll() // logged, not thrown
  assert.equal(warned.length, 1)
  assert.match(JSON.stringify(warned[0]), /k187 injected failure/)
  db.db.exec('DROP TRIGGER k187_fail')
  db.db.close()

  db = reopen(d)
  assert.equal(db.runLogMigration.error, '')
  assert.equal(db.runLogMigration.cards, 1, 'the two cards written in between were split by those writes')
  assert.equal(db.runLogMigration.rows, 4)
  sameList(db.getTodo(card.id).buildChat, model, 'the rows written in between are kept, in order')
  assertLayout(db, card.id)
  assert.equal(JSON.stringify(db.getTodo(failing.id).buildChat), failing.buildChatJson)
  assertLayout(db, failing.id)
  for (const other of LEGACY.cards.filter(c => ![card.id, capped.id, failing.id].includes(c.id))) {
    assert.equal(JSON.stringify(db.getTodo(other.id).buildChat), other.buildChatJson)
    assertLayout(db, other.id)
  }
})

test('#187 回滚：restoreRunLogRows 把表行并回卡片行（改前布局），再升级读回不变；旧版本在未并回的库上追加的行不丢', t => {
  const d = openDb(t)
  seedLegacyCards(d.db)
  d.db.db.close()
  toLegacyLayout(d.dataDir, Object.fromEntries(LEGACY.cards.map(card => [card.id, card.buildChatJson])))
  let db = reopen(d)
  const card = legacyCard('interleaved')
  db.appendTodoRunLog(card.id, [{ at: 1, role: RUN_LOG_ROLE, seq: 15, type: 'text', text: '升级后的运行行' }])
  db.appendTodoChat(card.id, { at: 2, role: 'assistant', text: '升级后的回复' })
  const lists = Object.fromEntries(LEGACY.cards.map(c => [c.id, JSON.stringify(db.getTodo(c.id).buildChat)]))
  const stamps = db.db.prepare('SELECT id, updated_at FROM todos ORDER BY id').all().map(r => ({ ...r }))

  const restored = restoreRunLogRows(db.db)
  assert.equal(restored.cards, 3)
  assert.equal(restored.rows, 15 + MAX_RUN_LOG_ENTRIES + 4)
  assert.equal(Number(db.db.prepare(`SELECT COUNT(*) AS n FROM ${RUN_LOG_TABLE}`).get().n), 0)
  for (const c of LEGACY.cards) assert.equal(column(db, c.id), lists[c.id], `${c.name}: the column is the whole list again, as a build before #187 reads it`)
  assert.deepEqual(db.db.prepare('SELECT id, updated_at FROM todos ORDER BY id').all().map(r => ({ ...r })), stamps)
  assert.deepEqual(restoreRunLogRows(db.db), { cards: 0, rows: 0 }, 'nothing left to restore')
  db.db.close()

  // Upgrading again moves the rows out again; the lists are the same.
  db = reopen(d)
  assert.equal(db.runLogMigration.cards, 3)
  for (const c of LEGACY.cards) assert.equal(JSON.stringify(db.getTodo(c.id).buildChat), lists[c.id])

  // A build from before #187 run on this database without restoring first: it reads the conversation rows and
  // appends run rows + its reply to the column. Nothing is lost at the next upgrade; its rows come last.
  const conv = JSON.parse(column(db, card.id))
  const oldBuild = [{ at: 5, role: RUN_LOG_ROLE, seq: 1, type: 'text', text: '旧版本写的运行行' }, { at: 6, role: 'assistant', text: '旧版本写的回复' }]
  db.db.close()
  {
    const raw = new DatabaseSync(join(d.dataDir, DB_FILENAME))
    raw.prepare('UPDATE todos SET build_chat_json = ? WHERE id = ?').run(JSON.stringify([...conv, ...oldBuild]), card.id)
    raw.close()
  }
  db = reopen(d)
  assert.deepEqual({ ...db.runLogMigration, ms: 0 }, { cards: 1, rows: 16, ms: 0, error: '' })
  sameList(db.getTodo(card.id).buildChat, [...JSON.parse(lists[card.id]), ...oldBuild])
  assertLayout(db, card.id)
})

test('#187 回滚脚本 run-log-restore：默认只预览不改库，--apply 并回并清空表，内核在跑时拒绝，之后再升级读回不变', t => {
  const d = openDb(t)
  const project = d.db.createProject({ name: 'p', autoDispatch: false })
  const { id } = d.db.createTodo({ projectId: project.id, title: '卡', kind: 'research' })
  const other = d.db.createTodo({ projectId: project.id, title: '只有对话', kind: 'research' }).id
  const run = seq => ({ at: seq, role: RUN_LOG_ROLE, seq, type: 'text', text: `运行 ${seq}` })
  d.db.appendTodoChat(id, { at: 1, role: 'user', text: '开工' })
  d.db.appendTodoRunLog(id, [run(1), run(2)])
  d.db.appendTodoChat(id, { at: 2, role: 'user', text: '中途' })
  d.db.appendTodoRunLog(id, [run(3)])
  d.db.appendTodoChat(other, { at: 3, role: 'user', text: '只聊天' })
  const list = JSON.stringify(d.db.getTodo(id).buildChat)
  const stamp = d.db.getTodo(id).updatedAt
  d.db.db.close()

  const script = fileURLToPath(new URL('../scripts/run-log-restore.mjs', import.meta.url))
  const cli = (...args) => {
    const res = spawnSync(process.execPath, [script, '--data-dir', d.dataDir, '--json', ...args], { encoding: 'utf8' })
    return { status: res.status, out: JSON.parse(res.stdout.trim().split('\n').at(-1)) }
  }
  const raw = fn => { const db = new DatabaseSync(join(d.dataDir, DB_FILENAME)); try { return fn(db) } finally { db.close() } }
  const inTable = () => raw(db => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${RUN_LOG_TABLE}`).get().n))
  const inRow = () => raw(db => db.prepare('SELECT build_chat_json, updated_at FROM todos WHERE id = ?').get(id))

  const dry = cli()
  assert.deepEqual([dry.status, dry.out.ok, dry.out.applied, dry.out.cards, dry.out.rows], [0, true, false, 1, 3])
  assert.equal(inTable(), 4, 'a dry run changes nothing (3 run rows + 1 marker)')

  // A live kernel holds kernel.lock: refuse, change nothing, leave its lock alone.
  const lockPath = join(d.dataDir, 'kernel.lock')
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), token: 'k187', dataDir: d.dataDir }))
  const refused = cli('--apply')
  assert.equal(refused.status, 1)
  assert.match(refused.out.error, /内核仍在运行/)
  assert.equal(inTable(), 4)
  assert.equal(existsSync(lockPath), true)
  rmSync(lockPath)

  const applied = cli('--apply')
  assert.deepEqual([applied.status, applied.out.ok, applied.out.applied, applied.out.cards, applied.out.rows, applied.out.left], [0, true, true, 1, 3, 0])
  assert.equal(inTable(), 0)
  assert.equal(inRow().build_chat_json, list, 'the row holds the whole list again')
  assert.equal(Number(inRow().updated_at), stamp)
  assert.equal(existsSync(lockPath), false, 'its own lock is released')
  assert.deepEqual([cli('--apply').out.cards, cli().out.rows], [0, 0], 'repeatable')

  const db = reopen(d)
  assert.deepEqual({ ...db.runLogMigration, ms: 0 }, { cards: 1, rows: 3, ms: 0, error: '' })
  assert.equal(JSON.stringify(db.getTodo(id).buildChat), list)
  assertLayout(db, id)

  const missing = spawnSync(process.execPath, [script, '--data-dir', join(d.dataDir, 'nope'), '--json'], { encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.match(JSON.parse(missing.stdout).error, /找不到核心库/)
})

test('#187 删除链路：删卡 / 级联删卡 / 删项目都带走运行日志行；回执不变，运行行里引用的附件照旧随卡清理', t => {
  const { db, dataDir } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const topic = db.createTopic({ title: '话题', projectId: project.id })
  const mk = title => db.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'research' }).id
  const seedAttachment = id => {
    const relPath = `2026-12/${id}.png`
    mkdirSync(join(dataDir, 'attachments', '2026-12'), { recursive: true })
    writeFileSync(join(dataDir, 'attachments', relPath), `png-${id}`)
    db.createAttachment({ id, mime: 'image/png', size: 8, sha256: `${id}-sha`.padEnd(64, '0'), relPath, createdAt: Date.now() - 2 * 3600e3 })
    return join(dataDir, 'attachments', relPath)
  }
  const run = (seq, text) => ({ role: RUN_LOG_ROLE, seq, type: 'text', text })
  const [a, b, c] = [mk('单表删'), mk('级联删'), mk('留下')]
  const own = seedAttachment('att-k187own')
  const shared = seedAttachment('att-k187shared')
  db.appendTodoRunLog(a, [run(1, 'a')])
  db.appendTodoRunLog(b, [run(1, '截图 attachment://att-k187own'), run(2, '另一张 /api/attachments/att-k187shared')])
  db.appendTodoChat(b, { role: 'assistant', text: '回复' })
  db.appendTodoRunLog(c, [run(1, '也用到 attachment://att-k187shared')])
  // The schema-driven reference scan sees the table (no column list to keep in step).
  assert.equal(db.isAttachmentReferenced('att-k187own'), true)
  assert.equal(db.isAttachmentReferenced('att-k187own', { tables: [RUN_LOG_TABLE] }), true)
  assert.equal(db.isAttachmentReferenced('att-k187own', { tables: ['todos'] }), false, 'the id is only in a run row')

  assert.deepEqual(db.deleteTodo(a), { deleted: true })
  assert.equal(tableCount(db, a), 0)

  assert.equal(tableCount(db, b), 3, '2 run rows + 1 marker')
  const report = db.deleteTodoCascade(b)
  assert.equal(report.deleted, true)
  assert.equal(tableCount(db, b), 0)
  assert.equal(RUN_LOG_TABLE in report.cascade, false, 'the receipt lists the same tables as before')
  assert.equal(db.TODO_CASCADE_TABLES.includes(RUN_LOG_TABLE), false)
  assert.equal(Object.values(report.cascade).reduce((n, v) => n + Number(v || 0), 0), 1, 'only the attachment row is counted, as when the run rows were part of the card row')
  assert.deepEqual(report.attachments.removed, [{ id: 'att-k187own', fileDeleted: true }])
  assert.deepEqual(report.attachments.kept, [{ id: 'att-k187shared', reason: 'still-referenced' }])
  assert.equal(existsSync(own), false)
  assert.equal(existsSync(shared), true)

  assert.equal(tableCount(db, c), 1)
  assert.equal(db.deleteProjectCascade(project.id).deleted, true)
  assert.equal(Number(db.db.prepare(`SELECT COUNT(*) AS n FROM ${RUN_LOG_TABLE}`).get().n), 0)
  assert.deepEqual(db.db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('#187 保留期清理：只在活跃卡运行行里被引用的过期文档仍受保护，归档完成卡的不受保护', t => {
  const { db } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const now = Date.now()
  const oldTs = now - 90 * 24 * 3600e3
  const doc = title => {
    const d = db.saveDocument({ projectId: project.id, todoId: '', kind: 'report', title, content: '正文' })
    db.db.prepare('UPDATE documents SET updated_at = ? WHERE id = ?').run(oldTs, d.id)
    return d
  }
  const kept = doc('被活跃卡运行行引用')
  const gone = doc('被归档卡运行行引用')
  const open = db.createTodo({ projectId: project.id, title: '活跃', kind: 'research' }).id
  const done = db.createTodo({ projectId: project.id, title: '已完成', kind: 'research' }).id
  const run = text => [{ role: RUN_LOG_ROLE, seq: 1, type: 'text', text }]
  db.appendTodoRunLog(open, run(`沿用 /api/documents/${kept.id}`))
  db.appendTodoRunLog(done, run(`沿用 /api/documents/${gone.id}`))
  db.updateTodo(done, { phase: 'done', archived: true })
  const res = db.runRetentionCleanup({ retentionDays: 30, now })
  assert.equal(res.documentsDeleted, 1)
  assert.deepEqual(res.documentsSkippedReasons, { referenced: 1 })
  assert.ok(db.getDocument(kept.id))
  assert.equal(db.getDocument(gone.id) ?? null, null)
})

test('#187 容量统计与归档裁剪：buildChat 字节按整份列表计、表页计入 todos；裁剪保留最新 N 条并备份被删的表行', t => {
  const { db, dataDir } = openDb(t)
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const mk = title => db.createTodo({ projectId: project.id, title, kind: 'research' }).id
  const run = seq => ({ at: seq, role: RUN_LOG_ROLE, seq, type: 'text', text: `运行 ${seq}` })
  const [mixed, runOnly, convOnly, live] = [mk('混合'), mk('只有运行行'), mk('只有对话'), mk('未归档')]
  db.appendTodoChat(mixed, { at: 1, role: 'user', text: '开工' })
  db.appendTodoRunLog(mixed, Array.from({ length: 20 }, (_, i) => run(i + 1)))
  db.appendTodoChat(mixed, { at: 2, role: 'assistant', text: '回复' })
  db.appendTodoRunLog(mixed, [run(21)])
  db.appendTodoRunLog(runOnly, [run(1), run(2), run(3)])
  db.appendTodoChat(convOnly, { at: 1, role: 'user', text: '只聊天' })
  db.appendTodoRunLog(live, Array.from({ length: 9 }, (_, i) => run(i + 1)))
  const ids = [mixed, runOnly, convOnly, live]
  const bytes = id => JSON.stringify(db.getTodo(id).buildChat).length // the column length before #187
  const stats = db.storageStats()
  assert.equal(stats.todoColumns.buildChatBytes, ids.reduce((n, id) => n + bytes(id), 0))
  assert.equal(stats.todoColumns.maxBuildChatBytes, Math.max(...ids.map(bytes)))
  assert.equal(stats.tables.some(table => table.name === RUN_LOG_TABLE), false, 'no new row in the capacity table: the pages count as card bytes')
  assert.equal(stats.tables.find(table => table.name === 'todos').rows, 4)
  // bytes comes from the dbstat virtual table, which only some node:sqlite builds compile in (Node 22.13's
  // bundled SQLite 3.47.2 lacks ENABLE_DBSTAT_VTAB; 22.23 has it). Probe it via the shared helper (same as k59):
  // with dbstat verify run-log pages roll into todos.bytes; without it every table reports null (never 0).
  if (hasDbstat(db)) {
    const cardPages = dbstatTableBytes(db, ['todos', RUN_LOG_TABLE])
    const runLogPages = dbstatTableBytes(db, RUN_LOG_TABLE)
    assert.ok(runLogPages >= 2 * 4096, 'the table and its index have pages')
    assert.equal(stats.tables.find(table => table.name === 'todos').bytes, cardPages, 'run-log table + index pages are card bytes')
  } else {
    assert.ok(stats.tables.length > 0)
    for (const table of stats.tables) assert.equal(table.bytes, null, `no dbstat: ${table.name}.bytes is null, not 0`)
  }

  for (const id of [mixed, runOnly, convOnly]) db.updateTodo(id, { phase: 'done', archived: true })
  const before = Object.fromEntries(ids.map(id => [id, db.getTodo(id).buildChat]))
  const dry = db.trimStorage({ keepChat: 5 })
  assert.equal(dry.archivedTodos, 1, 'only the archived card longer than keepChat')
  assert.equal(dry.bytesBefore, JSON.stringify(db.getTodo(mixed).diffs).length + bytes(mixed))
  assert.equal(dry.bytesAfter, JSON.stringify(db.getTodo(mixed).diffs).length + JSON.stringify(before[mixed].slice(-5)).length)
  for (const id of ids) sameList(db.getTodo(id).buildChat, before[id], 'dry run changes nothing')

  const real = db.trimStorage({ dryRun: false, keepChat: 5 })
  assert.ok(real.backupPath.startsWith(join(dataDir, 'backups')))
  sameList(db.getTodo(mixed).buildChat, before[mixed].slice(-5), 'the newest 5 of the whole list, as before')
  assert.deepEqual(db.getTodo(mixed).buildChat.map(e => e.seq || e.role), [18, 19, 20, 'assistant', 21])
  for (const id of [runOnly, convOnly, live]) sameList(db.getTodo(id).buildChat, before[id])
  assertLayout(db, mixed)
  // Reversible from the backup: the card row and every table row the trim removed.
  const lines = readFileSync(real.backupPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const row = lines.find(line => line.table === 'todos').row
  const slots = lines.filter(line => line.table === RUN_LOG_TABLE && line.row.todo_id === mixed).map(line => (line.row.entry_json === null ? null : JSON.parse(line.row.entry_json)))
  sameList(mergeBuildChat(JSON.parse(row.build_chat_json), slots), before[mixed])
})
