// @tier integration @area ops
// #355 Backups of the two kernel databases (src/core/backup.mjs), their restore (src/core/backup-restore.mjs), the daily
// timer and the two CLIs. Synthetic databases in a registered temp dir only; the live data dir is never involved.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BACKUP_DATABASES, BACKUP_LOCK, BACKUP_LOCK_STALE_MS, createBackup, createBackupService, defaultBackupDir, listBackupGroups,
  sweepBackupTemps, tryLockBackupDir,
} from '../src/core/backup.mjs'
import { restoreInPlace, restoreToDirectory, settleRestore, settlementReport, verifyBackupGroup } from '../src/core/backup-restore.mjs'
import { sha256File, snapshotDatabase } from '../src/core/backup-worker.mjs'
import { DB_FILENAME, openCoreDb } from '../src/core/db.mjs'
import { pruneBackups } from '../src/core/hygiene.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { RESTORE_MARKER } from '../src/core/restore-marker.mjs'
import { acquireDataDirLock } from '../src/lock.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { VERSION } from '../src/shared/version.mjs'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { cleanKernelEnv, spawnTestKernel, stopTestKernel, stubCli } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const [KERNEL_DB, CORE_DB] = BACKUP_DATABASES
const script = name => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url))
const mode = path => statSync(path).mode & 0o777
const posix = process.platform !== 'win32'

function openTiny(path) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS t (v TEXT)')
  return db
}
function put(dataDir, value) {
  mkdirSync(dataDir, { recursive: true })
  for (const name of BACKUP_DATABASES) {
    const db = openTiny(join(dataDir, name))
    db.prepare('INSERT INTO t VALUES (?)').run(value)
    db.close()
  }
}
function values(dir) {
  return BACKUP_DATABASES.map(name => {
    const db = new DatabaseSync(join(dir, name), { readOnly: true })
    try { return db.prepare('SELECT v FROM t ORDER BY rowid').all().map(r => r.v).join(',') } finally { db.close() }
  })
}
function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k355-')
  const dataDir = join(root, 'data')
  return { root, defer, dataDir, backups: join(root, 'backups'), outDir: join(root, 'backups', 'db-sets') }
}
async function freePort() {
  const server = createServer()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()
  await new Promise(done => server.close(done))
  return port
}

// ---- backup --------------------------------------------------------------------------------------------------

test('#355 a group holds both databases, checked, 0600, kernel.sqlite first, taken while a writer has them open', async t => {
  const { dataDir, outDir, defer } = setup(t)
  assert.equal(CORE_DB, DB_FILENAME)
  put(dataDir, 'a')
  const writer = openTiny(join(dataDir, KERNEL_DB))
  defer(() => writer.close())
  writer.exec("INSERT INTO t VALUES ('in-wal'); BEGIN IMMEDIATE; INSERT INTO t VALUES ('uncommitted')")

  const order = []
  const r = await createBackup({ dataDir, outDir, kind: 'deploy', onDatabase: ({ name }) => { order.push(name) } })
  writer.exec('COMMIT')

  assert.deepEqual(order, ['kernel.sqlite', 'infinite-code.sqlite'])
  assert.deepEqual(readdirSync(outDir), [r.name], 'no temp dir and no lock left')
  assert.match(r.name, /^deploy-\d{8}T\d{9}Z-[0-9a-f]{6}$/)
  assert.deepEqual(readdirSync(r.path).sort(), ['infinite-code.sqlite', 'kernel.sqlite', 'manifest.json'])
  assert.deepEqual(values(r.path), ['a,in-wal', 'a'], 'committed WAL content is in, an open transaction is not')
  const m = JSON.parse(readFileSync(join(r.path, 'manifest.json'), 'utf8'))
  assert.deepEqual([m.format, m.kind, m.version, m.databases.map(d => d.name)], [1, 'deploy', VERSION, BACKUP_DATABASES.slice()])
  for (const d of m.databases) {
    assert.equal(d.bytes, statSync(join(r.path, d.name)).size)
    assert.equal(d.sha256, sha256File(join(r.path, d.name)))
  }
  assert.ok(m.databases[0].finishedAt <= m.databases[1].startedAt)
  if (posix) {
    assert.deepEqual([mode(outDir), mode(r.path)], [0o700, 0o700])
    for (const f of readdirSync(r.path)) assert.equal(mode(join(r.path, f)), 0o600, f)
  }
  assert.equal(verifyBackupGroup(r.path).manifest.kind, 'deploy')
})

test('#355 a database that fails quick_check, is empty or missing publishes nothing and leaves nothing behind', async t => {
  const { root, dataDir, outDir } = setup(t)
  put(dataDir, 'a')
  // A row that breaks its NOT NULL: VACUUM INTO copies it without complaint, only the check of the copy notices.
  const core = openTiny(join(dataDir, CORE_DB))
  core.enableDefensive?.(false) // newer Node versions guard sqlite_master by default
  core.exec(`CREATE TABLE n (v TEXT); INSERT INTO n VALUES (NULL); PRAGMA writable_schema = ON;
    UPDATE sqlite_master SET sql = 'CREATE TABLE n (v TEXT NOT NULL)' WHERE name = 'n'; PRAGMA writable_schema = RESET`)
  core.close()
  const target = join(root, 'one.sqlite')
  assert.throws(() => snapshotDatabase({ source: join(dataDir, CORE_DB), target }), /quick_check/)
  assert.deepEqual(readdirSync(root).filter(n => n.startsWith('one.sqlite')), [], 'neither the target nor its partial file')
  await assert.rejects(createBackup({ dataDir, outDir }), /quick_check/)
  assert.deepEqual(readdirSync(outDir), [], 'the good kernel.sqlite snapshot is not published on its own')

  const torn = join(root, 'torn')
  put(torn, 'a')
  const big = openTiny(join(torn, CORE_DB))
  big.exec('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO t SELECT hex(randomblob(40)) FROM n')
  big.close()
  const raw = readFileSync(join(torn, CORE_DB))
  writeFileSync(join(torn, CORE_DB), raw.fill(0xff, 4096 * 5, 4096 * 6))
  await assert.rejects(createBackup({ dataDir: torn, outDir }), /malformed/)
  assert.deepEqual(readdirSync(outDir), [], 'a damaged page stops the backup as well')

  const empty = join(root, 'empty')
  put(empty, 'a')
  writeFileSync(join(empty, CORE_DB), '')
  await assert.rejects(createBackup({ dataDir: empty, outDir }), /没有任何表/)
  await assert.rejects(createBackup({ dataDir: join(root, 'nowhere'), outDir }), /找不到数据库文件/)
  await assert.rejects(createBackup({ dataDir, outDir, kind: 'weekly' }), /未知的备份类别/)
  assert.deepEqual(readdirSync(outDir), [])
})

test('#355 cancelled, timed out and disk-full backups clean up after themselves', async t => {
  const { dataDir, outDir } = setup(t)
  put(dataDir, 'a')
  const ac = new AbortController()
  await assert.rejects(createBackup({ dataDir, outDir, signal: ac.signal, onDatabase: () => ac.abort(new Error('stopping')) }), /stopping/)
  assert.deepEqual(readdirSync(outDir), [])
  await assert.rejects(createBackup({ dataDir, outDir, timeoutMs: 0 }), /未完成/)
  assert.deepEqual(readdirSync(outDir), [])
  await assert.rejects(createBackup({ dataDir, outDir, free: () => 10 }), /磁盘空间不足/)
  assert.deepEqual(readdirSync(outDir), [])
})

test('#355 a database replaced between the two snapshots (a restore meanwhile) publishes nothing', async t => {
  const { root, dataDir, outDir } = setup(t)
  put(dataDir, 'a')
  put(join(root, 'other'), 'b')
  const swap = ({ name }) => { if (name === KERNEL_DB) renameSync(join(root, 'other', CORE_DB), join(dataDir, CORE_DB)) }
  await assert.rejects(createBackup({ dataDir, outDir, onDatabase: swap }), /被替换/)
  assert.deepEqual(readdirSync(outDir), [])
})

test('#355 retention: the newest 3 per kind stay, kinds never evict each other, the new group survives a clock set back', async t => {
  const { dataDir, outDir } = setup(t)
  put(dataDir, 'a')
  let at = Date.UTC(2026, 11, 1)
  const take = kind => createBackup({ dataDir, outDir, kind, now: () => at })
  const daily = []
  const deploy = await take('deploy')
  for (let i = 0; i < 5; i++) { at += DAY; daily.push((await take('daily')).name) }
  const manual = await take('manual')
  mkdirSync(join(outDir, 'daily-notes'))
  const names = () => listBackupGroups(outDir).map(g => g.name)
  assert.deepEqual(names().filter(n => n.startsWith('daily')), daily.slice(2).reverse())
  assert.ok(names().includes(deploy.name) && names().includes(manual.name))

  at -= 30 * DAY
  const back = await take('daily')
  assert.deepEqual(back.pruned, [daily[2]])
  assert.deepEqual(names().filter(n => n.startsWith('daily')), [daily[4], daily[3], back.name])
  assert.ok(existsSync(join(outDir, 'daily-notes')), 'a directory that is not a group is left alone')
})

test('#355 the main thread keeps running and writing while a Worker backs up a large database', async t => {
  const { root, dataDir, outDir, defer } = setup(t)
  put(dataDir, 'a')
  const live = openTiny(join(dataDir, KERNEL_DB))
  defer(() => live.close())
  live.exec(`PRAGMA synchronous = NORMAL; CREATE TABLE blobs (b BLOB);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2400) INSERT INTO blobs SELECT randomblob(65536) FROM n`)
  const insert = live.prepare("INSERT INTO t VALUES ('during')")

  const from = performance.now()
  snapshotDatabase({ source: join(dataDir, KERNEL_DB), target: join(root, 'main-thread.sqlite') })
  const blocked = performance.now() - from

  // The best of three rounds: load on the machine can stretch one, a backup on the main thread stretches all of them.
  const rounds = []
  for (let round = 0; round < 3; round++) {
    let last = performance.now()
    let gap = 0
    let writes = 0
    const beat = () => { const at = performance.now(); gap = Math.max(gap, at - last); last = at }
    const timer = setInterval(() => { insert.run(); writes += 1; beat() }, 2)
    try { await createBackup({ dataDir, outDir, kind: 'daily', keep: { daily: 1 } }) } finally { clearInterval(timer) }
    beat()
    rounds.push({ gap, writes })
  }
  const best = Math.min(...rounds.map(r => r.gap))
  t.diagnostic(`main thread blocked ${blocked.toFixed(0)}ms by the direct call; longest gaps with the Worker: ${rounds.map(r => `${r.gap.toFixed(0)}ms/${r.writes} writes`).join(', ')}`)
  assert.ok(best < blocked / 3, `longest gap ${best.toFixed(1)}ms, direct call ${blocked.toFixed(1)}ms`)
  assert.ok(rounds.every(r => r.writes > 5), 'the live database took writes in every round')
})

// ---- crash between the two databases -------------------------------------------------------------------------

test('#355 SIGKILL between the two databases: nothing published, hygiene spares the running backup and clears the dead one', { skip: !posix }, async t => {
  const { root, dataDir, backups, outDir, defer } = setup(t)
  put(dataDir, 'a')
  const gate = createFileGate(root, 'between')
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { writeFileSync } from 'node:fs'
    import { createBackup } from ${JSON.stringify(new URL('../src/core/backup.mjs', import.meta.url).href)}
    const [, dataDir, outDir, ready] = process.argv
    await createBackup({ dataDir, outDir, kind: 'daily', onDatabase: () => { writeFileSync(ready, '1'); return new Promise(() => setInterval(() => {}, 1000)) } })
  `, dataDir, outDir, gate.readyPath], { stdio: ['ignore', 'ignore', 'inherit'] })
  const exited = new Promise(done => child.once('exit', done))
  defer(async () => { child.kill('SIGKILL'); await exited })
  await gate.waitReady()

  const [temp] = readdirSync(outDir).filter(n => n.startsWith('.tmp-'))
  assert.deepEqual(readdirSync(join(outDir, temp)), ['kernel.sqlite'], 'stopped between the two databases')
  await assert.rejects(createBackup({ dataDir, outDir }), /另一个备份正在进行/)
  utimesSync(join(outDir, temp), 1, 1) // age is no argument against a live holder
  for (const dryRun of [true, false]) {
    const res = await pruneBackups({ dirs: [backups], dryRun })
    assert.deepEqual([res.removed, res.wouldRemove, res.skipped.map(s => [s.name, s.reason])], [[], [], [[temp, 'backup-in-flight']]])
  }

  child.kill('SIGKILL')
  await exited
  assert.deepEqual(listBackupGroups(outDir), [])
  assert.deepEqual((await pruneBackups({ dirs: [backups], dryRun: true })).wouldRemove.map(r => r.name), [temp])
  assert.ok(existsSync(join(outDir, temp)), 'a dry run removes nothing')
  assert.deepEqual((await pruneBackups({ dirs: [backups] })).removed.map(r => r.name), [temp])

  mkdirSync(join(outDir, temp))
  const next = await createBackup({ dataDir, outDir, kind: 'daily' })
  assert.deepEqual(readdirSync(outDir), [next.name], 'the next backup clears an orphan as well')
})

test('#355 the lock of a recycled pid expires, a fresh one of a live pid does not', t => {
  const { root } = setup(t)
  const hold = age => writeFileSync(join(root, BACKUP_LOCK), JSON.stringify({ pid: process.pid, token: 'x', acquiredAt: new Date(Date.now() - age).toISOString() }))
  hold(BACKUP_LOCK_STALE_MS / 2)
  assert.equal(tryLockBackupDir(root), null)
  hold(BACKUP_LOCK_STALE_MS + HOUR)
  const lock = tryLockBackupDir(root)
  assert.ok(lock)
  lock.release()
})

test('#355 hygiene never ages out backup groups, wherever the backup dir is, and still prunes loose snapshots', async t => {
  const { dataDir, backups, outDir } = setup(t)
  put(dataDir, 'a')
  const now = () => Date.now() - 400 * DAY
  const kept = [await createBackup({ dataDir, outDir, now }), await createBackup({ dataDir, outDir: backups, now })]
  // What an in-place restore over damaged databases keeps, with --out-dir on the old backup dir: to hygiene it looks like a snapshot.
  const raw = join(backups, 'raw-20250101T000000000Z-abcdef')
  put(raw, 'raw')
  for (const path of [...kept.map(g => g.path), raw]) utimesSync(path, 1, 1)
  for (const n of ['old-1.sqlite', 'old-2.sqlite']) {
    openTiny(join(backups, n)).close()
    utimesSync(join(backups, n), 1 + Number(n[4]), 1 + Number(n[4]))
  }
  const res = await pruneBackups({ dirs: [backups], keep: 1, retentionDays: 1 })
  assert.deepEqual(res.removed.map(r => r.name), ['old-1.sqlite'])
  assert.deepEqual([res.managed, res.unknown], [3, []])
  for (const g of kept) verifyBackupGroup(g.path)
  assert.deepEqual(values(raw), ['raw', 'raw'])
})

test('#355 a linked db-sets/ or backups/ is not swept and not written to unless the user names the place', { skip: !posix }, async t => {
  const { root, dataDir } = setup(t)
  put(dataDir, 'a')
  const outside = join(root, 'outside')
  const temp = '.tmp-daily-20261201T000000000Z-abcdef'
  for (const dir of [outside, join(outside, 'db-sets')]) {
    mkdirSync(join(dir, temp), { recursive: true })
    writeFileSync(join(dir, temp, KERNEL_DB), 'not ours')
  }
  const untouched = what => {
    for (const dir of [outside, join(outside, 'db-sets')]) {
      assert.deepEqual(readdirSync(dir).sort(), dir === outside ? [temp, 'db-sets'] : [temp], what)
      assert.equal(readFileSync(join(dir, temp, KERNEL_DB), 'utf8'), 'not ours', what)
    }
  }
  const { path: group } = await createBackup({ dataDir, outDir: join(root, 'named') })
  const linked = {
    'db-sets': backups => { mkdirSync(backups); symlinkSync(outside, join(backups, 'db-sets')) },
    backups: backups => symlinkSync(outside, backups),
  }
  for (const [what, link] of Object.entries(linked)) {
    const backups = join(dataDir, 'backups') // where the default is for a data dir that is not the home's own
    rmSync(backups, { recursive: true, force: true })
    link(backups)
    for (const dryRun of [true, false]) {
      // #363 filters links before calling the temp sweep. Exercise its own guard independently.
      const dir = what === 'db-sets' ? join(backups, what) : backups
      assert.deepEqual((await sweepBackupTemps({ dir, dryRun })).entries, [], what)
      const res = await pruneBackups({ dirs: [backups], dryRun })
      assert.deepEqual([res.wouldRemove, res.removed], [[], []], what)
      assert.deepEqual(res.unknown.map(u => u.name), what === 'db-sets' ? ['db-sets'] : [])
      assert.deepEqual(res.skipped.map(s => [s.name, s.reason]), [[what, 'symlink']]) // #363
    }
    await assert.rejects(createBackup({ dataDir, kind: 'daily' }), /软链接/, what)
    await assert.rejects(restoreInPlace({ group, dataDir, port: await freePort() }), /软链接/, what)
    const warnings = []
    const clock = fakeClock()
    const service = createBackupService({ dataDir, clock, log: { info() {}, warn: (...a) => warnings.push(a) }, startupDelayMs: 0 })
    service.start()
    await clock.fire()
    await service.stop()
    assert.match(warnings[0][1].error, /软链接/, 'the kernel says so and keeps running')
    untouched(what)
  }
  assert.deepEqual(values(dataDir), ['a', 'a'])

  symlinkSync(join(dataDir, 'backups'), join(root, 'backups')) // the home's own default, through both CLIs
  const port = String(await freePort())
  for (const r of [await cli('backup-now.mjs', [], root), await cli('restore-backup.mjs', ['--group', group, '--in-place', '--confirm-restore', '--port', port], root)]) {
    assert.deepEqual([r.code, /软链接/.test(r.stderr)], [1, true], r.stdout + r.stderr)
  }
  untouched('CLIs')

  writeFileSync(join(outside, 'notes'), 'mine')
  const named = await cli('backup-now.mjs', ['--out-dir', join(root, 'backups'), '--json'], root)
  assert.equal(named.code, 0, named.stderr)
  assert.deepEqual(readdirSync(outside).sort(), ['db-sets', JSON.parse(named.stdout).name, 'notes'].sort(), 'named: used, and an orphan with our name cleared there')
  assert.ok(existsSync(join(outside, 'db-sets', temp)))
})

test('#355 an existing backup dir: our own is tightened to 0700, one the user named keeps its mode', { skip: !posix }, async t => {
  const { root, dataDir } = setup(t)
  put(dataDir, 'a')
  const own = defaultBackupDir(dataDir)
  const named = join(root, 'named')
  for (const dir of [own, named]) {
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o755)
  }
  const groups = [await createBackup({ dataDir }), await createBackup({ dataDir, outDir: named })]
  assert.deepEqual([mode(own), mode(named)], [0o700, 0o755])
  assert.deepEqual(groups.map(g => mode(g.path)), [0o700, 0o700])
})

// ---- order of the two databases, with the real engine --------------------------------------------------------

function gatedAdapter() {
  const listeners = new Set()
  const prompts = []
  return {
    id: 'fake-backup-acp',
    prompts,
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    onStopChange() { return () => {} },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId) {
      const turn = Promise.withResolvers()
      prompts.push(turn)
      const text = await turn.promise
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text })
      return { stopReason: 'end_turn' }
    },
    async cancel() { return { ok: true } },
    unconfirmedGatewayStops() { return [] },
    inflightGatewayPrompts() { return [] },
    pendingCancellation() { return null },
    heldStops() { return [] },
    acknowledgeStop() { return { acknowledged: 0 } },
    async close() {},
  }
}

function boot(dataDir, root, { deaf = () => false } = {}) {
  const adapter = gatedAdapter()
  let core = null
  const runtime = createSessionRuntime({
    dataDir, adapter, log: quiet,
    emitPluginEvent: (type, data) => { if (!deaf()) void core?.handleRuntimeEvent({ type, data }) },
  })
  core = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), runtime, log: quiet, drainOnStartup: false })
  let open = true
  return {
    adapter, runtime, core, db: core.db, o: core.orchestrator,
    close() { if (open) { open = false; core.dispose(); runtime.close() } },
  }
}
const applied = env => env.runtime.db.prepare('SELECT COUNT(*) AS n FROM settlement_outbox WHERE applied_at IS NOT NULL').get().n
const replies = (env, topicId) => env.db.listTopicMessages(topicId).messages.filter(m => m.role === 'assistant').map(m => m.content)

// A topic with one turn running and one message queued. between() lets both turns finish and settle.
async function busyTopic(env) {
  const topic = env.db.createTopic({ title: '备份顺序' })
  await env.o.sendTopicMessage({ topicId: topic.id, content: '第一条' })
  await waitUntil(() => env.adapter.prompts.length === 1, { label: 'first turn running' })
  assert.equal((await env.o.sendTopicMessage({ topicId: topic.id, content: '第二条' })).queued, true)
  return {
    topicId: topic.id,
    async between() {
      env.adapter.prompts[0].resolve('回复一')
      await waitUntil(() => env.adapter.prompts.length === 2, { label: 'queued turn running' })
      env.adapter.prompts[1].resolve('回复二')
      await waitUntil(() => applied(env) === 2 && !env.db.getTopic(topic.id).running, { label: 'both turns settled' })
    },
  }
}

test('#355 order: turns that settle between the two snapshots survive a restore, each reply exactly once', async t => {
  const { root, dataDir, outDir, defer } = setup(t)
  const env = boot(dataDir, root)
  defer(() => env.close())
  await env.core.startupRecovery
  const { topicId, between } = await busyTopic(env)
  const group = await createBackup({ dataDir, outDir, onDatabase: ({ name }) => (name === KERNEL_DB ? between() : undefined) })
  assert.deepEqual(replies(env, topicId), ['回复一', '回复二'])
  env.close()

  const restored = restoreToDirectory({ group: group.path, to: join(root, 'restored') })
  assert.deepEqual(restored.settlements.orphaned, [])
  const again = boot(restored.to, root)
  defer(() => again.close())
  await again.core.startupRecovery
  assert.deepEqual(replies(again, topicId), ['回复一', '回复二'])
  assert.equal(again.db.getTopic(topicId).running, false)
  assert.equal(again.db.listTopicQueue(topicId).length, 0)
})

test('#355 order: a result committed but not applied before the backup is applied by the restored kernel', async t => {
  const { root, dataDir, outDir, defer } = setup(t)
  let deaf = false
  const env = boot(dataDir, root, { deaf: () => deaf })
  defer(() => env.close())
  await env.core.startupRecovery
  const topic = env.db.createTopic({ title: '待补应用' })
  await env.o.sendTopicMessage({ topicId: topic.id, content: '触发' })
  await waitUntil(() => env.adapter.prompts.length === 1, { label: 'turn running' })
  deaf = true // the kernel dies between its two commits: kernel.sqlite has the reply, the other database never hears of it
  env.adapter.prompts[0].resolve('唯一的回复')
  await waitUntil(() => env.runtime.listPendingOutbox().length === 1, { label: 'result committed in kernel.sqlite' })
  const group = await createBackup({ dataDir, outDir })
  assert.deepEqual(replies(env, topic.id), [])
  env.close()

  const restored = restoreToDirectory({ group: group.path, to: join(root, 'restored') })
  assert.deepEqual(restored.settlements, { pending: 1, orphaned: [] })
  const again = boot(restored.to, root)
  defer(() => again.close())
  const report = await again.core.startupRecovery
  assert.equal(report.outboxReplayed.length, 1)
  assert.deepEqual(replies(again, topic.id), ['唯一的回复'])
  assert.deepEqual(settlementReport(restored.to), { pending: 0, orphaned: [] })
})

test('#355 order: the opposite order does lose a settled reply (why kernel.sqlite goes first)', async t => {
  const { root, dataDir, defer } = setup(t)
  const env = boot(dataDir, root)
  defer(() => env.close())
  await env.core.startupRecovery
  const { topicId, between } = await busyTopic(env)
  const wrong = join(root, 'wrong')
  mkdirSync(wrong)
  snapshotDatabase({ source: join(dataDir, CORE_DB), target: join(wrong, CORE_DB) })
  await between()
  snapshotDatabase({ source: join(dataDir, KERNEL_DB), target: join(wrong, KERNEL_DB) })
  env.close()

  assert.equal(settlementReport(wrong).orphaned.length, 2, 'both runs are stamped applied without a receipt')
  const again = boot(wrong, root)
  defer(() => again.close())
  const report = await again.core.startupRecovery
  assert.deepEqual(report.outboxReplayed, [], 'boot replay does not look at stamped rows')
  t.diagnostic(`replies after restoring the wrong order: ${JSON.stringify(replies(again, topicId))}`)
  assert.equal(replies(again, topicId).includes('回复二'), false)
})

// #439 The daily retention takes old rows out of both databases: the outbox first, then the receipts.
test('#439 a backup taken after the daily retention restores with nothing pending and no orphans; receipts first would orphan every run', async t => {
  const { root, dataDir, outDir, defer } = setup(t)
  const env = boot(dataDir, root)
  defer(() => env.close())
  await env.core.startupRecovery
  const { topicId, between } = await busyTopic(env)
  await between()
  const later = Date.now() + 40 * DAY
  const receiptsFirst = join(root, 'receipts-first')
  mkdirSync(receiptsFirst)
  for (const name of BACKUP_DATABASES) snapshotDatabase({ source: join(dataDir, name), target: join(receiptsFirst, name) })
  const copy = openCoreDb({ dataDir: receiptsFirst })
  assert.equal(copy.pruneAppliedSettlements({ olderThanMs: 30 * DAY, now: later, kernelOutboxRunIds: [] }), 2)
  copy.close()
  assert.equal(settlementReport(receiptsFirst).orphaned.length, 2, 'the wrong order: applied runs without a receipt')

  env.db.updateSettings({ topicAutoArchive: false })
  const { kernelRetention } = await env.o.tickMaintenance(later)
  assert.deepEqual(kernelRetention, { runInputsCleared: 2, outboxDeleted: 1, outboxKept: 1, receiptsDeleted: 1 })
  const group = await createBackup({ dataDir, outDir })
  env.close()
  const restored = restoreToDirectory({ group: group.path, to: join(root, 'restored') })
  assert.deepEqual(restored.settlements, { pending: 0, orphaned: [] })
  const again = boot(restored.to, root)
  defer(() => again.close())
  assert.deepEqual((await again.core.startupRecovery).outboxReplayed, [])
  assert.deepEqual(replies(again, topicId), ['回复一', '回复二'])
})

// ---- restore -------------------------------------------------------------------------------------------------

test('#355 restore into a directory: round trip, and damaged or incomplete groups are refused without a trace', async t => {
  const { root, dataDir, outDir } = setup(t)
  put(dataDir, 'a')
  const good = await createBackup({ dataDir, outDir })
  const { to, settlements } = restoreToDirectory({ group: good.path, to: join(root, 'out') })
  assert.deepEqual([values(to), readdirSync(to).sort(), settlements], [['a', 'a'], [CORE_DB, KERNEL_DB], null])
  if (posix) for (const n of BACKUP_DATABASES) assert.equal(mode(join(to, n)), 0o600)
  assert.throws(() => restoreToDirectory({ group: good.path, to }), /空目录/)
  assert.throws(() => restoreToDirectory({ group: good.path, to: dataDir }), /空目录/)

  const damage = {
    'one flipped byte': [/sha256/, g => { const f = join(g, CORE_DB); const b = readFileSync(f); b[b.length - 1] ^= 1; writeFileSync(f, b) }],
    'a truncated file': [/大小/, g => writeFileSync(join(g, KERNEL_DB), readFileSync(join(g, KERNEL_DB)).subarray(0, 4096))],
    'no manifest entry for one database': [/清单/, g => {
      const f = join(g, 'manifest.json'); const m = JSON.parse(readFileSync(f)); m.databases.pop(); writeFileSync(f, JSON.stringify(m))
    }],
    'a manifest naming another file': [/清单/, g => {
      const f = join(g, 'manifest.json'); const m = JSON.parse(readFileSync(f)); m.databases[1].name = `../${CORE_DB}`; writeFileSync(f, JSON.stringify(m))
    }],
  }
  for (const [what, [why, spoil]] of Object.entries(damage)) {
    const g = await createBackup({ dataDir, outDir, kind: 'deploy' })
    spoil(g.path)
    assert.throws(() => verifyBackupGroup(g.path), why, what)
    assert.throws(() => restoreToDirectory({ group: g.path, to: join(root, 'bad') }), why, what)
    assert.equal(existsSync(join(root, 'bad')), false, what)
  }
})

test('#355 restore in place refuses while the kernel may be running and changes nothing', async t => {
  const { dataDir, outDir, defer } = setup(t)
  put(dataDir, 'old')
  const { path: group } = await createBackup({ dataDir, outDir })
  put(dataDir, 'new')
  const port = await freePort()
  const restore = extra => restoreInPlace({ group, dataDir, outDir, port, ...extra })
  const untouched = what => {
    assert.deepEqual(values(dataDir), ['old,new', 'old,new'], what)
    assert.deepEqual(readdirSync(dataDir).filter(n => n.includes('.restore-')), [], what)
  }

  const lock = acquireDataDirLock(dataDir)
  await assert.rejects(restore(), /内核仍在运行/)
  lock.release()
  untouched('live kernel.lock')

  writeFileSync(join(dataDir, 'kernel.lock'), '{}')
  await assert.rejects(restore(), /无法识别/)
  assert.equal(readFileSync(join(dataDir, 'kernel.lock'), 'utf8'), '{}', 'an unreadable lock is not taken over')
  writeFileSync(join(dataDir, 'kernel.lock'), JSON.stringify({ pid: spawnedAndGone(), token: 'x' }))
  untouched('unreadable kernel.lock')

  const server = createServer()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  defer(() => new Promise(done => server.close(done)))
  await assert.rejects(restore({ port: server.address().port }), /端口/)
  untouched('listening port')
  assert.deepEqual(listBackupGroups(outDir).map(g => g.kind), ['manual'], 'refused before a safety backup was needed')

  const other = new DatabaseSync(join(dataDir, CORE_DB))
  other.prepare('SELECT * FROM t').all()
  await assert.rejects(restore(), /其他进程/)
  other.close()
  untouched('a connection without a lock')
  assert.equal(existsSync(join(dataDir, 'kernel.lock')), false, 'the lock is given back')
})

function spawnedAndGone() {
  // A pid that cannot be alive: above every platform's pid limit, still a positive integer.
  return 2 ** 30
}

test('#355 restore in place: backs up what is there, swaps both databases, and can be undone from that backup', async t => {
  const { dataDir, outDir } = setup(t)
  put(dataDir, 'old')
  const { path: group } = await createBackup({ dataDir, outDir })
  put(dataDir, 'new')
  // A kernel that was killed leaves a WAL with committed rows: they belong in the safety backup, not in the restored file.
  const killed = openTiny(join(dataDir, KERNEL_DB))
  killed.exec("INSERT INTO t VALUES ('wal')")
  const wal = readFileSync(join(dataDir, `${KERNEL_DB}-wal`))
  const main = readFileSync(join(dataDir, KERNEL_DB))
  killed.close()
  writeFileSync(join(dataDir, KERNEL_DB), main)
  writeFileSync(join(dataDir, `${KERNEL_DB}-wal`), wal)
  writeFileSync(join(dataDir, `${CORE_DB}.restore-abc123`), 'left by a killed restore')

  const port = await freePort()
  const r = await restoreInPlace({ group, dataDir, outDir, port })
  assert.deepEqual(values(dataDir), ['old', 'old'])
  assert.deepEqual(readdirSync(dataDir).sort(), [CORE_DB, KERNEL_DB], 'no WAL of the old databases, no staged files, no lock')
  assert.equal(r.safety.type, 'backup')
  assert.deepEqual(values(r.safety.path), ['old,new,wal', 'old,new'])

  // Restoring from a safety backup takes further ones, which must not push out the group being restored.
  for (let i = 0; i < 3; i++) await restoreInPlace({ group: r.safety.path, dataDir, outDir, port })
  assert.deepEqual(values(dataDir), ['old,new,wal', 'old,new'])
  verifyBackupGroup(r.safety.path)
})

test('#355 restore in place over damaged databases keeps them as plain copies', async t => {
  const { dataDir, outDir } = setup(t)
  put(dataDir, 'old')
  const { path: group } = await createBackup({ dataDir, outDir })
  writeFileSync(join(dataDir, CORE_DB), 'this is not a database any more')
  writeFileSync(join(dataDir, `${CORE_DB}-wal`), 'nor is this a wal')
  const { safety } = await restoreInPlace({ group, dataDir, outDir, port: await freePort() })
  assert.deepEqual(values(dataDir), ['old', 'old'])
  assert.equal(existsSync(join(dataDir, `${CORE_DB}-wal`)), false)
  assert.equal(safety.type, 'raw')
  assert.equal(readFileSync(join(safety.path, CORE_DB), 'utf8'), 'this is not a database any more')
  assert.equal(readFileSync(join(safety.path, `${CORE_DB}-wal`), 'utf8'), 'nor is this a wal')
  assert.ok(existsSync(join(safety.path, KERNEL_DB)))
  if (posix) assert.deepEqual([mode(safety.path), mode(join(safety.path, CORE_DB))], [0o700, 0o600])
})

// ---- an in-place restore that is cut short -------------------------------------------------------------------

const digests = dir => readdirSync(dir).filter(n => n !== 'kernel.lock').sort().map(n => [n, sha256File(join(dir, n))])
const phase = dataDir => JSON.parse(readFileSync(join(dataDir, RESTORE_MARKER), 'utf8')).phase
const INCOMPLETE = { code: 'KERNEL_RESTORE_INCOMPLETE' }

// <home>/data as `kill -9` leaves it right after the first of the two files was replaced: 'old' was restored over 'old,new'.
async function killedRestore(home) {
  const dataDir = join(home, 'data')
  const outDir = join(home, 'backups', 'db-sets')
  put(dataDir, 'old')
  const { path: group } = await createBackup({ dataDir, outDir })
  put(dataDir, 'new')
  const port = await freePort()
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { restoreInPlace } from ${JSON.stringify(new URL('../src/core/backup-restore.mjs', import.meta.url).href)}
    const [, group, dataDir, outDir, port] = process.argv
    await restoreInPlace({ group, dataDir, outDir, port: Number(port), onReplaced: () => {
      process.kill(process.pid, 'SIGKILL')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    } })
  `, group, dataDir, outDir, String(port)], { stdio: ['ignore', 'ignore', 'inherit'] })
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL'])
  assert.deepEqual(values(dataDir), ['old', 'old,new'], 'two points in time')
  return { dataDir, outDir, group, port }
}

test('#355 SIGKILL between the two files of an in-place restore: nothing opens the mix, --resume and --rollback each end in one pair', { skip: !posix }, async t => {
  const { root, defer } = setup(t)
  await Promise.all([['resume', 'old'], ['rollback', 'old,new']].map(async ([action, expected]) => {
    const home = join(root, action)
    const { dataDir, outDir, group, port } = await killedRestore(home)
    const mark = JSON.parse(readFileSync(join(dataDir, RESTORE_MARKER), 'utf8'))
    assert.deepEqual([mark.phase, mark.group, mark.databases.map(d => d.sha256)], ['replacing', realpathSync(group), BACKUP_DATABASES.map(n => sha256File(join(group, n)))])
    assert.equal(mode(join(dataDir, RESTORE_MARKER)), 0o600)
    assert.deepEqual(values(mark.safety.path), ['old,new', 'old,new'])

    const before = digests(dataDir)
    const kernel = await run(fileURLToPath(new URL('../main.mjs', import.meta.url)), [
      '--no-build-web', '--port', String(port), '--mcp-port', String(await freePort()), '--data-dir', dataDir, '--workspace', join(home, 'ws'),
    ], home)
    assert.equal(kernel.code, 2, kernel.stdout + kernel.stderr)
    assert.match(kernel.stderr, /KERNEL_RESTORE_INCOMPLETE.*--resume.*--rollback/)
    assert.throws(() => openCoreDb({ dataDir }), INCOMPLETE)
    assert.throws(() => createSessionRuntime({ dataDir, adapter: gatedAdapter(), log: quiet }), INCOMPLETE)
    await assert.rejects(createBackup({ dataDir, outDir }), INCOMPLETE)
    await assert.rejects(restoreInPlace({ group, dataDir, outDir, port }), INCOMPLETE)
    const offline = await cli('run-log-restore.mjs', ['--apply', '--data-dir', dataDir], home)
    assert.deepEqual([offline.code, /KERNEL_RESTORE_INCOMPLETE/.test(offline.stderr)], [1, true])
    assert.deepEqual(digests(dataDir), before, 'none of them changed a byte')
    assert.equal(existsSync(join(dataDir, 'kernel.lock')), false)

    const settled = await cli('restore-backup.mjs', [`--${action}`, '--port', String(port)], home)
    assert.equal(settled.code, 0, settled.stderr)
    assert.deepEqual(values(dataDir), [expected, expected])
    assert.deepEqual(readdirSync(dataDir).sort(), [CORE_DB, KERNEL_DB], 'no mark, no staged or kept files')
    const twice = await cli('restore-backup.mjs', [`--${action}`, '--port', String(port)], home)
    assert.deepEqual([twice.code, /没有未完成的原地恢复/.test(twice.stderr)], [1, true])
    const env = boot(dataDir, home)
    defer(() => env.close())
    await env.core.startupRecovery
    env.close()
  }))
})

test('#355 a cut-short restore can be settled from any point: cut short again, the other way, with files lost', { skip: !posix }, async t => {
  const { root } = setup(t)
  const [a, b, c, d] = await Promise.all(['a', 'b', 'c', 'd'].map(name => killedRestore(join(root, name))))
  const cut = { onReplaced: () => { throw new Error('cut') } }
  const find = (x, re) => readdirSync(x.dataDir).filter(n => re.test(n)).map(n => join(x.dataDir, n))
  const STAGED = /\.restore-[0-9a-f]{6}$/
  const KEPT = /\.restore-[0-9a-f]{6}-old$/

  const lock = acquireDataDirLock(a.dataDir)
  await assert.rejects(settleRestore({ ...a, action: 'rollback' }), /内核仍在运行/)
  lock.release()
  const reader = new DatabaseSync(join(a.dataDir, CORE_DB))
  reader.exec('BEGIN; SELECT * FROM t')
  await assert.rejects(settleRestore({ ...a, action: 'rollback' }), /其他进程/)
  reader.close()
  await assert.rejects(settleRestore({ ...a, action: 'rollback', ...cut }), /cut/)
  assert.equal(phase(a.dataDir), 'rolling-back')
  await assert.rejects(settleRestore({ ...a, action: 'resume', ...cut }), /cut/)
  assert.equal(phase(a.dataDir), 'replacing')
  await settleRestore({ ...a, action: 'rollback' })
  assert.deepEqual([values(a.dataDir), readdirSync(a.dataDir).sort()], [['old,new', 'old,new'], [CORE_DB, KERNEL_DB]])

  // Kept originals gone, staged copies damaged (one of them is already in place): only the group is left to go by.
  rmSync(find(b, KEPT)[0])
  await assert.rejects(settleRestore({ ...b, action: 'rollback' }), /不能回滚.*--resume/)
  assert.throws(() => openCoreDb(b), INCOMPLETE)
  for (const path of find(b, STAGED)) writeFileSync(path, 'damaged')
  const done = await settleRestore({ ...b, action: 'resume' })
  assert.deepEqual([values(b.dataDir), readdirSync(b.dataDir).sort(), done.group], [['old', 'old'], [CORE_DB, KERNEL_DB], realpathSync(b.group)])

  // Staged copies and group gone: the way back is still whole.
  for (const path of find(c, STAGED)) rmSync(path)
  rmSync(c.group, { recursive: true })
  await assert.rejects(settleRestore({ ...c, action: 'resume' }), /ENOENT/)
  assert.throws(() => openCoreDb(c), INCOMPLETE)
  await settleRestore({ ...c, action: 'rollback' })
  assert.deepEqual(values(c.dataDir), ['old,new', 'old,new'])

  // A mark nobody can read is a mark.
  writeFileSync(join(d.dataDir, RESTORE_MARKER), '{"format":1')
  const before = digests(d.dataDir)
  for (const action of ['resume', 'rollback']) await assert.rejects(settleRestore({ ...d, action }), /无法识别恢复标记/)
  assert.throws(() => openCoreDb(d), INCOMPLETE)
  assert.deepEqual(digests(d.dataDir), before)
})

test('#355 an error while the two files are replaced puts back what was there, damaged or missing databases included', async t => {
  const { root, dataDir, outDir } = setup(t)
  put(dataDir, 'old')
  const { path: group } = await createBackup({ dataDir, outDir })
  const port = await freePort()
  const db = new DatabaseSync(join(dataDir, KERNEL_DB))
  db.exec("INSERT INTO t VALUES ('new'); PRAGMA journal_mode = DELETE")
  db.close()
  for (const c of ['-wal', '-shm']) rmSync(join(dataDir, CORE_DB + c), { force: true })
  writeFileSync(join(dataDir, CORE_DB), 'this is not a database any more')
  const empty = join(root, 'empty')
  mkdirSync(empty)
  writeFileSync(join(empty, `${CORE_DB}-wal`), 'all that is left of it')
  for (const dir of [dataDir, empty]) {
    const before = digests(dir)
    for (const at of BACKUP_DATABASES) {
      let marked = false
      const onReplaced = name => { marked = existsSync(join(dir, RESTORE_MARKER)); if (name === at) throw new Error('disk error') }
      await assert.rejects(restoreInPlace({ group, dataDir: dir, outDir, port, onReplaced }), /disk error/)
      assert.equal(marked, true)
      assert.deepEqual(digests(dir), before, `${dir} after ${at}`)
    }
    await restoreInPlace({ group, dataDir: dir, outDir, port })
    assert.deepEqual([values(dir), readdirSync(dir).sort()], [['old', 'old'], [CORE_DB, KERNEL_DB]])
  }
})

// restore-backup.mjs in a process where the nth fsync of <home>/data fails, as on a dying disk, and says who asked for it.
function restoreWithEio(home, nth, args) {
  const preload = join(home, `eio-${nth}.mjs`)
  writeFileSync(preload, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const { fsyncSync } = fs
    const { ino } = fs.statSync(${JSON.stringify(join(home, 'data'))})
    let left = ${nth}
    fs.fsyncSync = fd => {
      if (fs.fstatSync(fd).ino !== ino || --left !== 0) return fsyncSync(fd)
      const err = Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      fs.writeSync(2, err.stack + '\\n')
      throw err
    }
    syncBuiltinESMExports()
  `)
  return run('--import', [pathToFileURL(preload).href, script('restore-backup.mjs'), ...args], home)
}

test('#355 EIO from a directory sync stops an in-place restore where it is: no rename without a mark on disk, no mark dropped before the renames are', { skip: !posix }, async t => {
  const { root } = setup(t)
  // The syncs of the data dir in an in-place restore, in order. A settlement has the last three.
  const SYNCS = ['links', 'mark', 'replaced', 'cleared']
  const cases = [['links'], ...SYNCS.slice(1).flatMap(at => [[at, 'resume', 'old'], [at, 'rollback', 'old,new']])]
  await Promise.all(cases.map(async ([at, action, expected]) => {
    const home = join(root, `${at}-${action}`)
    const dataDir = join(home, 'data')
    put(dataDir, 'old')
    const { path: group } = await createBackup({ dataDir, outDir: join(home, 'backups', 'db-sets') })
    put(dataDir, 'new')
    const port = ['--port', String(await freePort())]
    const inodes = () => BACKUP_DATABASES.map(name => statSync(join(dataDir, name)).ino)
    const before = inodes()
    const fail = async (nth, args) => {
      const r = await restoreWithEio(home, nth, [...args, ...port])
      const what = `${at} ${args.join(' ')} #${nth}: ${r.stdout}${r.stderr}`
      assert.equal(r.code, 1, what)
      assert.match(r.stderr, /at syncRestoreDir /, what)
      assert.doesNotMatch(r.stderr, /at syncDir /, what)
      return r.stderr
    }

    const stderr = await fail(SYNCS.indexOf(at) + 1, ['--group', group, '--in-place', '--confirm-restore'])
    const replaced = at === 'replaced' || at === 'cleared'
    assert.deepEqual(inodes().map((ino, i) => ino !== before[i]), [replaced, replaced], `${at}: both files replaced or neither`)
    assert.deepEqual(values(dataDir), replaced ? ['old', 'old'] : ['old,new', 'old,new'])
    if (at === 'links') {
      assert.deepEqual(readdirSync(dataDir).sort(), [CORE_DB, KERNEL_DB], 'nothing begun, nothing left')
      return
    }
    assert.match(stderr, replaced ? /双库已替换但目录同步未确认.*--rollback 或 --resume/ : /没有继续替换数据库.*--rollback 或 --resume/)
    const kept = what => {
      assert.throws(() => openCoreDb({ dataDir }), INCOMPLETE, what)
      assert.equal(readdirSync(dataDir).filter(n => /\.restore-[0-9a-f]{6}(?:-old)?$/.test(n)).length, 4, `${what}: both ways out are whole`)
    }
    kept(at)
    for (const nth of [1, 2, 3]) {
      await fail(nth, [`--${action}`])
      kept(`${at}, then ${action} #${nth}`)
    }
    const settled = await cli('restore-backup.mjs', [`--${action}`, ...port], home)
    assert.equal(settled.code, 0, settled.stderr)
    assert.deepEqual([values(dataDir), readdirSync(dataDir).sort()], [[expected, expected], [CORE_DB, KERNEL_DB]])
  }))
})

// ---- daily timer ---------------------------------------------------------------------------------------------

function fakeClock() {
  const timers = []
  return {
    timers,
    setTimeout(fn, ms) { const timer = { fn, ms, unrefed: false, unref() { timer.unrefed = true } }; timers.push(timer); return timer },
    clearTimeout(timer) { if (timer) timer.cleared = true },
    async fire() { const n = timers.length; timers[n - 1].fn(); await waitUntil(() => timers.length > n, { label: 'next check scheduled' }) },
  }
}

test('#355 daily timer: due by the newest daily group on disk, so restarts neither repeat nor make up backups', async t => {
  const { dataDir, outDir } = setup(t)
  put(dataDir, 'a')
  let at = Date.UTC(2026, 11, 1)
  const now = () => at
  const service = () => {
    const clock = fakeClock()
    const s = createBackupService({ dataDir, outDir, now, clock, log: quiet, startupDelayMs: 1000, checkMs: HOUR })
    s.start()
    s.start()
    return { ...s, clock }
  }
  const count = () => listBackupGroups(outDir).filter(g => g.kind === 'daily').length

  const first = service()
  assert.deepEqual(first.clock.timers.map(x => [x.ms, x.unrefed]), [[1000, true]], 'one unref\'d timer, nothing before the startup delay')
  await first.clock.fire()
  assert.equal(count(), 1)
  assert.deepEqual([first.clock.timers[1].ms, first.clock.timers[1].unrefed], [HOUR, true])
  await first.stop()

  for (let restart = 0; restart < 3; restart++) {
    at += HOUR
    const s = service()
    await s.clock.fire()
    await s.stop()
  }
  assert.equal(count(), 1, 'restarts within the day take none')
  await createBackup({ dataDir, outDir, kind: 'deploy', now })
  at += 20.5 * HOUR
  const late = service()
  await late.clock.fire()
  assert.deepEqual([count(), late.clock.timers[1].ms], [1, HOUR / 2], 'the next check falls on the due time')
  at += 5 * DAY
  await late.clock.fire()
  await late.clock.fire()
  assert.equal(count(), 2, 'five missed days are one backup')
  await late.stop()
})

test('#355 daily timer: a failure is logged and tried again; stop cancels a running backup and waits for its cleanup', async t => {
  const { dataDir, outDir } = setup(t)
  const warnings = []
  const log = { info() {}, warn: (...a) => warnings.push(a) }
  const clock = fakeClock()
  const s = createBackupService({ dataDir, outDir, clock, log, startupDelayMs: 0, checkMs: HOUR })
  s.start()
  await clock.fire()
  assert.match(warnings[0][1].error, /找不到数据库文件/)
  assert.equal(clock.timers[1].ms, HOUR)

  put(dataDir, 'a')
  const entered = Promise.withResolvers()
  const running = createBackupService({
    dataDir, outDir, clock, log, startupDelayMs: 0,
    backup: o => createBackup({ ...o, onDatabase: () => { entered.resolve(); return new Promise((_, no) => o.signal.addEventListener('abort', () => no(o.signal.reason))) } }),
  })
  running.start()
  const scheduled = clock.timers.length
  clock.timers.at(-1).fn()
  await entered.promise
  await running.stop()
  assert.deepEqual(readdirSync(outDir), [], 'temp dir and lock are gone when stop() resolves')
  assert.equal(clock.timers.length, scheduled, 'nothing scheduled after stop')
  assert.equal(warnings.length, 1, 'a cancelled backup is not a failure')
  await s.stop()
})

test('#355 the default backup dir sits next to the home\'s own data dir, inside any other data dir', t => {
  const { root } = setup(t)
  assert.equal(defaultBackupDir(join(root, 'data'), root), join(root, 'backups', 'db-sets'))
  assert.equal(defaultBackupDir(join(root, 'other'), root), join(root, 'other', 'backups', 'db-sets'))
})

// ---- CLIs ----------------------------------------------------------------------------------------------------

const cli = (name, args, home) => run(script(name), args, home)
function run(file, args, home) {
  return new Promise(done => {
    execFile(process.execPath, [file, ...args], { env: cleanKernelEnv({ INFINITE_CODE_HOME: home }), timeout: 60_000 }, (err, stdout, stderr) => {
      done({ code: err ? err.code : 0, stdout, stderr })
    })
  })
}

test('#355 CLIs: backup-now and restore-backup, their defaults, refusals and exit codes', async t => {
  const { root, dataDir, outDir } = setup(t)
  put(dataDir, 'old')
  const made = await cli('backup-now.mjs', ['--kind', 'deploy', '--json'], root)
  assert.equal(made.code, 0, made.stderr)
  const backup = JSON.parse(made.stdout)
  assert.equal(backup.path, join(outDir, backup.name), 'defaults to <home>/data and <home>/backups/db-sets')
  put(dataDir, 'new')

  const checked = await cli('restore-backup.mjs', ['--group', backup.path], root)
  assert.equal(checked.code, 0, checked.stderr)
  assert.match(checked.stdout, /仅校验，未写入任何文件/)
  const out = await cli('restore-backup.mjs', ['--group', backup.path, '--to', join(root, 'out')], root)
  assert.equal(out.code, 0, out.stderr)
  assert.deepEqual([values(join(root, 'out')), values(dataDir)], [['old', 'old'], ['old,new', 'old,new']])

  const port = String(await freePort())
  for (const args of [[], ['--in-place'], ['--confirm-restore'], ['--in-place', '--confirm-restore', '--to', join(root, 'x')], ['--force'], ['--db-dir', dataDir]]) {
    const r = await cli('restore-backup.mjs', [...(args.length ? ['--group', backup.path] : []), ...args], root)
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`)
  }
  assert.equal((await cli('backup-now.mjs', ['--kind', 'restore'], root)).code, 2)
  assert.equal((await cli('backup-now.mjs', ['--db-dir', join(root, 'nowhere')], root)).code, 1)
  assert.deepEqual(values(dataDir), ['old,new', 'old,new'])

  const lock = acquireDataDirLock(dataDir)
  const refused = await cli('restore-backup.mjs', ['--group', backup.path, '--in-place', '--confirm-restore', '--port', port], root)
  lock.release()
  assert.deepEqual([refused.code, /内核仍在运行/.test(refused.stderr)], [1, true])
  const done = await cli('restore-backup.mjs', ['--group', backup.path, '--in-place', '--confirm-restore', '--port', port], root)
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(values(dataDir), ['old', 'old'])
  assert.deepEqual(listBackupGroups(outDir).map(g => g.kind).sort(), ['deploy', 'restore'])
  assert.match(done.stdout, new RegExp(basename(listBackupGroups(outDir).find(g => g.kind === 'restore').path)))
})

test('#355 CLIs: an option with an empty value is a usage error, never its default', async t => {
  const { root, dataDir, outDir } = setup(t)
  put(dataDir, 'old')
  const { path: group } = await createBackup({ dataDir, outDir })
  put(dataDir, 'new')
  const inPlace = ['--group', group, '--in-place', '--confirm-restore', '--port', String(await freePort())]
  const wrong = [
    ...['db-dir', 'out-dir'].flatMap(name => ['', '  '].map(empty => ['restore-backup.mjs', [...inPlace, `--${name}`, empty]])),
    ['restore-backup.mjs', [...inPlace, '--db-dir=']],
    ['restore-backup.mjs', ['--group', group, '--in-place', '--confirm-restore', '--port', '']],
    ['restore-backup.mjs', ['--group', '']],
    ['restore-backup.mjs', ['--group', group, '--to', '']],
    ['restore-backup.mjs', ['--group', group, '--to', ' ']],
    ['restore-backup.mjs', ['--resume', '--db-dir', '']],
    ['restore-backup.mjs', ['--rollback', '--db-dir', ' ']],
    ['backup-now.mjs', ['--db-dir', '']],
    ['backup-now.mjs', ['--out-dir', ' ']],
  ]
  const mixed = [['--resume', '--rollback'], ['--resume', '--group', group], ['--rollback', '--in-place', '--confirm-restore']].map(args => ['restore-backup.mjs', args])
  for (const [list, why] of [[wrong, /的值是空的/], [mixed, /同时使用/]]) {
    for (const [name, args] of list) {
      const r = await cli(name, args, root)
      assert.deepEqual([r.code, why.test(r.stderr)], [2, true], `${name} ${JSON.stringify(args)}: ${r.stdout}${r.stderr}`)
    }
  }
  assert.deepEqual(values(dataDir), ['old,new', 'old,new'])
  assert.deepEqual(listBackupGroups(outDir).map(g => g.kind), ['manual'], 'neither a backup nor a restore was started')
})

test('#355 real main.mjs: a serving kernel arms the daily backup, is backed up live, refuses an in-place restore and stops cleanly', async t => {
  const { root, dataDir, outDir, defer } = setup(t)
  const env = cleanKernelEnv({ INFINITE_CODE_HOME: root, HERMES_HOME: join(root, 'hermes'), INFINITE_CODE_HERMES_BIN: stubCli(root, 'hermes') })
  const start = async extra => {
    const port = await freePort()
    const child = spawnTestKernel([
      fileURLToPath(new URL('../main.mjs', import.meta.url)), '--no-build-web', '--port', String(port), '--mcp-port', String(await freePort()),
      '--data-dir', dataDir, '--workspace', join(root, 'ws'), ...extra,
    ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = new Promise(done => child.once('exit', code => done(code)))
    defer(async () => { child.kill('SIGKILL'); await exited })
    let output = ''
    for (const s of [child.stdout, child.stderr]) s.on('data', chunk => { output += chunk })
    await waitUntil(() => {
      if (child.exitCode !== null) throw Object.assign(new Error(`kernel exited ${child.exitCode}: ${output}`), { fatal: true })
      return output.includes('[workbench] listening on')
    }, { timeoutMs: 30_000, label: 'kernel listening' })
    return { port, output: () => output, async stop() { stopTestKernel(child); return exited } }
  }

  const kernel = await start([])
  assert.ok(kernel.output().includes(`daily database backup: ${outDir}`), kernel.output())
  assert.deepEqual(listBackupGroups(outDir), [], 'none at startup')
  const made = await cli('backup-now.mjs', ['--json'], root)
  assert.equal(made.code, 0, made.stderr)
  const { path } = JSON.parse(made.stdout)
  assert.deepEqual(verifyBackupGroup(path).settlements, { pending: 0, orphaned: [] })
  const refused = await cli('restore-backup.mjs', ['--group', path, '--in-place', '--confirm-restore', '--port', String(kernel.port)], root)
  assert.deepEqual([refused.code, /内核仍在运行/.test(refused.stderr)], [1, true], refused.stderr)
  assert.equal(await kernel.stop(), 0)

  const restored = await cli('restore-backup.mjs', ['--group', path, '--in-place', '--confirm-restore', '--port', String(kernel.port)], root)
  assert.equal(restored.code, 0, restored.stderr)
  const again = await start(['--no-engine'])
  assert.equal(again.output().includes('daily database backup'), false, '--no-engine kernels take none')
  assert.equal(await again.stop(), 0)
})
