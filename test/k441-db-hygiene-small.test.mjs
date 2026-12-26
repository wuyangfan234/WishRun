// @tier integration @area runtime ops todos files
// #441 Small long-run fixes of the two databases: the WAL size limit, a damaged work_journal_pending row, attachment files
// no row owns, and kernel.sqlite in the capacity numbers. Real databases and real files on a temp data dir.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { storeAttachment } from '../src/attachments.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { hasFts5 } from './helpers/fts5.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const DAY = 24 * 60 * 60 * 1000
const MIB = 1024 * 1024
const LIMIT = 67108864
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

// Opening the core database says this once where SQLite has no FTS5 (Node 22.13). Only this exact line, and only there.
const NO_FTS5_WARNING = '[core] memory FTS5 index unavailable, ranking continues in process {"error":"no such module: fts5"}'

function warnings() {
  const list = []
  const warn = (...args) => {
    const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    if (line !== NO_FTS5_WARNING || hasFts5()) list.push(line)
  }
  return { list, log: { ...quiet, warn } }
}

function openCore(t, { log = null } = {}) {
  const { root, defer } = tempDir(t, 'ic-k441-core-')
  const dataDir = join(root, 'data')
  const db = openCoreDb({ dataDir, log })
  defer(() => db.close())
  return { root, dataDir, db, defer }
}

function openKernel(t) {
  const { root, defer } = tempDir(t, 'ic-k441-kernel-')
  const dataDir = join(root, 'data')
  const runtime = createSessionRuntime({ dataDir, adapters: new Map(), log: quiet })
  defer(() => runtime.close())
  return { dataDir, db: runtime.db, defer }
}

// ── WAL size limit ──────────────────────────────────────────────────────────────────────────────────────────────────

const STORES = [
  ['kernel.sqlite', t => openKernel(t)],
  ['infinite-code.sqlite', t => { const core = openCore(t); return { ...core, db: core.db.db } }],
]
for (const [file, open] of STORES) {
  test(`#441 ${file}：journal_size_limit 为 64 MiB，长读撑大的 WAL 在释放后收回，继续写不再超限`, t => {
    const { dataDir, db, defer } = open(t)
    assert.equal(db.prepare('PRAGMA journal_size_limit').get().journal_size_limit, LIMIT)
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')

    const wal = () => statSync(join(dataDir, `${file}-wal`)).size
    db.exec('CREATE TABLE k441_load (id INTEGER PRIMARY KEY, body BLOB)')
    const put = db.prepare('INSERT OR REPLACE INTO k441_load (id, body) VALUES (?, randomblob(?))')
    const write = commits => { for (let i = 0; i < commits; i += 1) put.run(i % 8, MIB) }

    const reader = new DatabaseSync(join(dataDir, file), { readOnly: true })
    defer(() => { if (reader.isOpen) reader.close() })
    reader.exec('BEGIN')
    reader.prepare('SELECT COUNT(*) FROM k441_load').get()
    write(72)
    assert.ok(wal() > LIMIT, `precondition: the open read lets the WAL grow past the limit (${wal()})`)
    reader.exec('COMMIT')
    reader.close()

    write(3) // the first commit checkpoints everything, the next one starts the WAL over and cuts the file
    assert.ok(wal() <= LIMIT, `back under the limit once the read is over (${wal()})`)
    let peak = 0
    for (let i = 0; i < 90; i += 1) { write(1); peak = Math.max(peak, wal()) }
    assert.ok(peak <= LIMIT, `90 MiB more never pass it (${peak})`)
  })
}

// ── work_journal_pending ────────────────────────────────────────────────────────────────────────────────────────────

test('#441 待补流水 10 好 1 坏：每日维护补写并清空好行，坏行保留、只汇总一条警告，坏行所属卡片仍如实显示待补', async t => {
  const { root, defer } = tempDir(t, 'ic-k441-journal-')
  const { list, log } = warnings()
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), log, drainOnStartup: false })
  defer(() => core.dispose())
  await core.startupRecovery
  const { db, orchestrator: o } = core
  const project = db.createProject({ name: 'p', autoDispatch: false })
  const ids = Array.from({ length: 11 }, (_, i) => {
    const { id } = db.createTodo({ projectId: project.id, title: `卡 ${i}`, kind: 'research' })
    db.finishTodoWithPendingJournal(id, { phase: 'done' }, { eventKind: 'completed', summary: `完工 ${i}`, actor: 'user' })
    return id
  })
  const [bad] = ids.splice(4, 1) // in the middle, so good rows sit on both sides of it
  db.db.prepare("UPDATE work_journal_pending SET entry_json = '{bad' WHERE todo_id = ?").run(bad)
  const pending = () => db.db.prepare('SELECT * FROM work_journal_pending ORDER BY rowid').all().map(row => ({ ...row }))
  const [badRow] = pending().filter(row => row.todo_id === bad)
  const damagedWarnings = () => list.filter(line => line.includes('损坏待补流水'))
  assert.equal(pending().length, 11)
  assert.equal(list.length, 0)

  const now = Date.now()
  assert.equal((await o.tickMaintenance(now)).ran, true)
  assert.deepEqual(pending(), [badRow], 'only the damaged row is left, unchanged')
  assert.deepEqual(ids.map(id => db.listWorkJournal({ todoId: id }).map(row => row.summary)),
    [0, 1, 2, 3, 5, 6, 7, 8, 9, 10].map(i => [`完工 ${i}`]))
  assert.equal(db.listWorkJournal({ todoId: bad }).length, 0)
  assert.deepEqual(damagedWarnings(), [`[core] 跳过 1 条损坏待补流水，首个 id=${badRow.idempotency_key}`])

  assert.equal((await o.tickMaintenance(now + 2 * DAY)).ran, true)
  assert.deepEqual(pending(), [badRow])
  assert.equal(damagedWarnings().length, 2, 'one line per pass')

  // Skipping must not read as done: the row still waits, so the card says so and a retry does not claim success.
  assert.equal((await o.getTodoDetail({ todoId: bad })).todo.journalPending, true)
  assert.equal((await o.getTodoDetail({ todoId: ids[0] })).todo.journalPending, false)
  await assert.rejects(o.retryMerge({ todoId: bad }), /流水仍待同步/)
  assert.equal((await o.retryMerge({ todoId: ids[0] })).ok, true)
})

test('#441 待补流水：能解析但不是对象的行同样按损坏处理，多条坏行合并成一条警告', t => {
  const { list, log } = warnings()
  const { db } = openCore(t, { log })
  const put = db.db.prepare('INSERT INTO work_journal_pending (idempotency_key, todo_id, entry_json) VALUES (?, ?, ?)')
  ;['{bad', '', 'null', '[]', '"text"', '7'].forEach((json, i) => put.run(`bad-${i}`, 'td-a', json))
  put.run('good', 'td-a', '{"title":"好行"}')
  put.run('other', 'td-b', '{"title":"别的卡"}')
  assert.deepEqual(db.listPendingWorkJournal('td-a'), [{ title: '好行', todoId: 'td-a', idempotencyKey: 'good' }])
  assert.deepEqual(list, ['[core] 跳过 6 条损坏待补流水，首个 id=bad-0'])
  assert.deepEqual(db.listPendingWorkJournal('td-b').map(entry => entry.idempotencyKey), ['other'])
  assert.deepEqual([db.countPendingWorkJournal('td-a'), db.countPendingWorkJournal('td-b'), db.countPendingWorkJournal()], [7, 1, 8])
  assert.equal(list.length, 1, 'no damaged row, no warning')
})

// ── Attachment files without a row ──────────────────────────────────────────────────────────────────────────────────

const id12 = n => `att-${n.toString(16).padStart(12, '0')}`

function attachmentDir(t, options) {
  const env = openCore(t, options)
  const now = Date.now()
  const root = join(env.dataDir, 'attachments')
  mkdirSync(root, { recursive: true })
  // An upload that never came back from the row insert leaves its file; `over` stands in for that.
  const store = (text, over = {}) => storeAttachment({ db: { ...env.db, ...over }, dataDir: env.dataDir, buffer: Buffer.from(text), originalName: 'note.txt' })
  const age = (path, days) => { const at = (now - days * DAY) / 1000; lutimesSync(path, at, at) }
  const put = (rel, days = 40) => {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, rel)
    age(path, days)
    return rel
  }
  const tree = (dir = root) => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? [relative(root, path), ...tree(path)] : [relative(root, path)]
  }).sort()
  const mention = content => env.db.appendTopicMessage(env.db.createTopic({ title: 't' }).id, { content })
  const clean = (retentionDays = 30, at = now) => env.db.runRetentionCleanup({ retentionDays, now: at }).orphanAttachmentFilesRemoved
  return { ...env, now, root, store, age, put, tree, mention, clean }
}

test('#441 附件孤儿：只删无行、无引用、超过 30 天、命名与位置都符合的普通文件和 .tmp，其余一律保留，再跑为 0', t => {
  const env = attachmentDir(t)
  const { db, root, store, put, age, tree } = env
  assert.throws(() => store('孤儿', { createAttachment() { throw new Error('crash before the row') } }), /crash before the row/)
  const [crashed] = tree().filter(path => path.endsWith('.txt'))
  age(join(root, crashed), 40)
  const doomed = [crashed, put(`2026-01/${id12(1)}.png`), put(`2026-01/${id12(2)}.png.0a1b2c3d.tmp`)]

  // Has a row
  const owned = store('有行').attachment
  age(owned.localPath, 40)
  put(`${owned.relPath}.0a1b2c3d.tmp`)
  // No row, but something in the database mentions it
  env.mention(`看图 ![](/api/attachments/${id12(3)}) 与 ${id12(4)}`)
  db.saveDocument({ title: '报告', content: `见 /api/attachments/${id12(5)}`, kind: 'note' })
  put(`2026-01/${id12(3)}.png`)
  put(`2026-01/${id12(4)}.png.0a1b2c3d.tmp`)
  put(`2026-01/${id12(5)}.pdf`)
  // Not old enough
  put(`2026-01/${id12(6)}.png`, 29)
  put(`2026-01/${id12(7)}.png.0a1b2c3d.tmp`, 0)
  // Not a name the writer gives
  for (const name of ['photo.png', '.DS_Store', id12(8), `${id12(8)}0.png`, `${id12(8)}.png.bak`, `${id12(8)}.png.tmp`, `${id12(8)}.png.0A1B2C3D.tmp`,
    'att-ABCDEF012345.png', 'att-notes.png', `x${id12(8)}.png`]) put(`2026-01/${name}`)
  // Not where the writer puts it
  put(`${id12(9)}.png`)
  put(`misc/${id12(9)}.png`)
  put(`2026-13/${id12(9)}.png`)
  put(`2026-01/sub/${id12(9)}.png`)
  mkdirSync(join(root, '2026-01', `${id12(10)}.png`))
  age(join(root, '2026-01', `${id12(10)}.png`), 40)
  // Symlinks: a file, and a whole month
  const outside = join(env.root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, `${id12(11)}.png`), 'outside')
  age(join(outside, `${id12(11)}.png`), 40)
  symlinkSync(join(outside, `${id12(11)}.png`), join(root, '2026-01', `${id12(12)}.png`))
  age(join(root, '2026-01', `${id12(12)}.png`), 40)
  symlinkSync(outside, join(root, '2026-02'))

  const before = tree()
  for (const path of doomed) assert.ok(before.includes(path), path)
  assert.equal(env.clean(), 3)
  assert.deepEqual(tree(), before.filter(path => !doomed.includes(path)))
  assert.deepEqual(readdirSync(outside), [`${id12(11)}.png`])
  assert.equal(env.clean(), 0)
  assert.deepEqual(tree(), before.filter(path => !doomed.includes(path)))
})

test('#441 附件孤儿：附件表一行都没有时（像是丢库后新建的库）一个文件也不删', t => {
  const env = attachmentDir(t)
  env.put(`2026-01/${id12(1)}.png`)
  assert.equal(env.clean(), 0)
  env.store('有行')
  assert.equal(env.clean(), 1)
})

test('#441 附件孤儿：30 天是下限，更长的保留期照样生效；附件目录本身是软链时整个跳过', t => {
  const env = attachmentDir(t)
  env.store('有行')
  const file = env.put(`2026-01/${id12(1)}.png`, 20)
  assert.equal(env.clean(1), 0, 'a shorter retention does not lower the 30 days')
  env.age(join(env.root, file), 40)
  assert.equal(env.clean(90), 0, 'a longer retention keeps it')

  const elsewhere = join(dirname(env.root), 'elsewhere')
  renameSync(env.root, elsewhere)
  symlinkSync(elsewhere, env.root)
  assert.equal(env.clean(), 0)
  assert.ok(existsSync(join(elsewhere, file)))
  assert.ok(lstatSync(env.root).isSymbolicLink())
})

test('#441 附件孤儿：每次最多删 200 个，被引用而保留的文件不占名额', t => {
  const env = attachmentDir(t)
  const { relPath } = env.store('有行').attachment
  const kept = Array.from({ length: 201 }, (_, i) => id12(i)) // sorts before the ones to delete
  env.mention(kept.join(' '))
  for (const id of kept) env.put(`2026-01/${id}.png`)
  for (let i = 0; i < 205; i += 1) env.put(`2026-01/${id12(1000 + i)}.png`)
  assert.deepEqual([env.clean(), env.clean(), env.clean()], [200, 5, 0])
  assert.deepEqual(env.tree(), ['2026-01', ...kept.map(id => `2026-01/${id}.png`), dirname(relPath), relPath].sort())
})

const noChmod = process.platform === 'win32' || process.getuid?.() === 0
test('#441 附件孤儿：删不掉的跳过并汇总一条警告，其余照删，清理不中断', { skip: noChmod && 'directory permissions do not apply' }, t => {
  const { list, log } = warnings()
  const env = attachmentDir(t, { log })
  const { relPath } = env.store('有行').attachment
  const stuck = [env.put(`2026-01/${id12(1)}.png`), env.put(`2026-01/${id12(2)}.png`)]
  env.put(`2026-02/${id12(3)}.png`)
  chmodSync(join(env.root, '2026-01'), 0o555)
  env.defer(() => chmodSync(join(env.root, '2026-01'), 0o755))
  assert.equal(env.clean(), 1)
  assert.deepEqual(env.tree(), ['2026-01', ...stuck, '2026-02', dirname(relPath), relPath].sort())
  assert.deepEqual(list, ['[core] orphan attachment files not removed {"failed":2,"error":"EACCES"}'])
})

// ── Capacity numbers ────────────────────────────────────────────────────────────────────────────────────────────────

test('#441 容量统计：新增内核库与 WAL 大小、五张表的行数，旧字段不变；内核库只看大小不打开', t => {
  const { db, dataDir } = openCore(t)
  const kernelFile = join(dataDir, 'kernel.sqlite')
  assert.deepEqual(db.storageStats().kernel, { dbFileBytes: 0, walFileBytes: 0 })
  assert.equal(existsSync(kernelFile), false, 'not created by looking')

  writeFileSync(kernelFile, 'not a database') // opening this one would throw
  writeFileSync(`${kernelFile}-wal`, 'wal')
  db.recordAppliedSettlement({ runId: 'run-1', terminalKind: 'completed', appliedAt: 1 })
  db.appendWorkJournal({ title: '一', summary: '一' })
  db.db.exec("INSERT INTO work_journal_pending (idempotency_key, todo_id, entry_json) VALUES ('a', 'td-a', '{}'), ('b', 'td-a', '{bad')")
  const stats = db.storageStats()
  assert.deepEqual(stats.kernel, { dbFileBytes: 14, walFileBytes: 3 })
  assert.equal(stats.dbFileBytes, statSync(join(dataDir, 'infinite-code.sqlite')).size)
  assert.equal(stats.walFileBytes, statSync(join(dataDir, 'infinite-code.sqlite-wal')).size)
  assert.ok(stats.walFileBytes > 0)
  assert.deepEqual(Object.keys(stats).filter(key => key !== 'kernel'),
    ['at', 'dbFileBytes', 'walFileBytes', 'tables', 'todoColumns', 'topicMessageTextBytes', 'attachments', 'topics', 'logs'])
  const rows = Object.fromEntries(stats.tables.map(table => [table.name, table.rows]))
  assert.deepEqual([rows.applied_settlements, rows.cards, rows.card_observations, rows.work_journal, rows.work_journal_pending], [1, 0, 0, 1, 2])
  assert.equal(stats.tables.length, 21)

  db.db.exec('DROP TABLE card_observations') // a database from before the table
  assert.deepEqual(db.storageStats().tables.map(table => table.name), stats.tables.map(table => table.name).filter(name => name !== 'card_observations'))
})
