// @tier integration @area ops
// #357 Exercise the real entry point with synthetic databases, isolated homes and ephemeral ports only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { BACKUP_DATABASES, BACKUP_MANIFEST, createBackup } from '../src/core/backup.mjs'
import { sha256File } from '../src/core/backup-worker.mjs'
import { classifyDatabaseError } from '../src/core/database-failure.mjs'
import { CHECK_INTERVAL_MS, CLEAN_MARKER, openStartupDatabases } from '../src/core/database-startup.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { cleanKernelEnv, spawnTestKernel, stopTestKernel } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const [KERNEL, CORE] = BACKUP_DATABASES
const main = fileURLToPath(new URL('../main.mjs', import.meta.url))
const cli = ['--disable-warning=ExperimentalWarning', main, '--no-build-web', '--port', '0', '--mcp-port', '0']
const privateText = 'private-value-never-print'

function fixture(t, dir = 'data') {
  const { root, defer } = tempDir(t, 'ic-k357-')
  const home = join(root, privateText)
  const dataDir = join(home, dir)
  mkdirSync(dataDir, { recursive: true })
  const env = cleanKernelEnv({
    HOME: home, USERPROFILE: home, INFINITE_CODE_HOME: home, INFINITE_CODE_DATA_DIR: dataDir, HERMES_HOME: join(home, 'hermes'),
    PATH: root, INFINITE_CODE_HARNESS: 'hermes-acp',
  })
  const file = name => join(dataDir, name)
  const marker = file(CLEAN_MARKER)
  const readMarker = () => JSON.parse(readFileSync(marker, 'utf8'))
  function sql(name, script) {
    const db = new DatabaseSync(file(name))
    try { db.exec(script) } finally { db.close() }
  }
  function run({ flags = [], args = [], warnings = false } = {}) {
    const r = spawnSync(process.execPath, [...flags, ...(warnings ? cli.slice(1) : cli), ...args], {
      env, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL',
    })
    assert.ifError(r.error)
    assert.equal(r.signal, null)
    assert.equal(existsSync(file('kernel.lock')), false, 'lock released')
    return r
  }
  function rpc() {
    const r = run({ args: ['--no-engine', '--rpc', 'get-diagnostics'] })
    assert.equal(r.status, 0, r.stderr)
    JSON.parse(r.stdout)
    return r.stderr
  }
  return { dataDir, env, defer, file, marker, readMarker, sql, run, rpc }
}

function failure(r, status, category, code, database) {
  assert.equal(r.status, status, r.stderr)
  assert.doesNotMatch(r.stdout + r.stderr, /MCP bridge on|listening on|core ready|private-value-never-print|Error:|stack|ERR_SQLITE/)
  assert.equal(r.stderr.trimEnd().split('\n').length, 1, r.stderr)
  const report = JSON.parse(r.stderr)
  assert.deepEqual({ ...report, message: '', remedy: '', suggestedBackup: '' },
    { ok: false, code, category, database, message: '', remedy: '', suggestedBackup: '' })
  assert.ok(report.message && report.remedy)
  return report
}

test('#357 SQLite primary and extended codes win over misleading messages, including during migration', () => {
  for (const [category, codes] of [
    ['disk', [3, 8, 10, 13, 14, 8 | (2 << 8), 10 | (3 << 8)]],
    ['locked', [5, 6, 5 | (2 << 8), 6 | (1 << 8)]],
    ['corrupt', [11, 26, 11 | (1 << 8)]],
  ]) {
    for (const errcode of codes) {
      assert.equal(classifyDatabaseError({ code: 'ERR_SQLITE_ERROR', errcode, message: 'database is locked' }), category)
    }
  }
  for (const code of ['SQLITE_FULL', 'SQLITE_IOERR_WRITE', 'SQLITE_READONLY', 'ENOSPC', 'EACCES', 'EROFS']) {
    assert.equal(classifyDatabaseError({ code }), 'disk')
  }
  assert.equal(classifyDatabaseError({ code: 'SQLITE_LOCKED_SHAREDCACHE' }), 'locked')
  assert.equal(classifyDatabaseError({ code: 'SQLITE_BUSY' }), 'locked')
  assert.equal(classifyDatabaseError({ errcode: 1, message: 'no such column: SQLITE_BUSY' }), null)
})

test('#357 non-database: suggest only the newest intact #355 group, never overwrite or disclose the data path', async t => {
  const f = fixture(t)
  f.rpc()
  let time = Date.UTC(2026, 0, 1)
  // The child has its own KERNEL_HOME. Use its default sibling backup directory from the parent process.
  const outDir = join(f.dataDir, '..', 'backups', 'db-sets')
  const backup = kind => createBackup({ dataDir: f.dataDir, outDir, kind, now: () => time++ })
  const older = await backup('daily')
  const good = await backup('deploy')
  const damaged = await backup('manual')
  const gone = await backup('daily')
  const broken = join(damaged.path, CORE)
  const bytes = readFileSync(broken)
  bytes[bytes.length - 1] ^= 1
  writeFileSync(broken, bytes)
  unlinkSync(join(gone.path, KERNEL))
  writeFileSync(f.file(CORE), privateText + '\nmalformed input')
  const before = BACKUP_DATABASES.map(name => sha256File(f.file(name)))
  const report = failure(f.run(), 20, 'not_a_database', 'DB_NOT_A_DATABASE', CORE)
  assert.match(report.remedy, /scripts\/restore-backup\.mjs --group/)
  assert.equal(resolve(f.dataDir, report.suggestedBackup), good.path)
  assert.deepEqual(BACKUP_DATABASES.map(name => sha256File(f.file(name))), before)
  assert.equal(existsSync(f.marker), false)
  if (process.platform !== 'win32') {
    const manifest = join(good.path, BACKUP_MANIFEST)
    renameSync(manifest, manifest + '.moved')
    symlinkSync(manifest + '.moved', manifest)
    const next = failure(f.run(), 20, 'not_a_database', 'DB_NOT_A_DATABASE', CORE)
    assert.equal(resolve(f.dataDir, next.suggestedBackup), older.path)
  }
})

test('#357 a truncated page with SQLite magic is corrupt, bad magic is not_a_database', t => {
  const f = fixture(t)
  f.sql(KERNEL, 'CREATE TABLE t(x); INSERT INTO t VALUES (zeroblob(32000))')
  truncateSync(f.file(KERNEL), 4096)
  const report = failure(f.run(), 21, 'corrupt', 'DB_CORRUPT', KERNEL)
  assert.equal('suggestedBackup' in report, false)
  assert.equal(statSync(f.file(KERNEL)).size, 4096)
  writeFileSync(f.file(KERNEL), privateText)
  failure(f.run(), 20, 'not_a_database', 'DB_NOT_A_DATABASE', KERNEL)
  assert.equal(existsSync(f.file(CORE)), false)
})

test('#357 independent data directory: a newer-schema backup is not a usable rollback target', async t => {
  const f = fixture(t, 'standalone')
  f.rpc()
  const usable = await createBackup({ dataDir: f.dataDir, now: () => Date.UTC(2026, 0, 1) })
  f.sql(CORE, 'PRAGMA user_version = 1')
  await createBackup({ dataDir: f.dataDir, now: () => Date.UTC(2026, 0, 2) })
  const report = failure(f.run(), 24, 'schema_newer', 'DB_SCHEMA_NEWER', CORE)
  assert.equal(resolve(f.dataDir, report.suggestedBackup), usable.path)
})

test('#357 a trigger abort during startup exposes neither the SQL error text nor its embedded values', t => {
  const f = fixture(t)
  f.rpc()
  f.sql(CORE, `CREATE TRIGGER reject_insert BEFORE INSERT ON projects
    BEGIN SELECT RAISE(ABORT, '${privateText}'); END`)
  failure(f.run(), 22, 'migration_failed', 'DB_MIGRATION_FAILED', CORE)
})

test('#357 --rpc with Node warnings enabled emits one JSON line on stderr for NOTADB with SQLite magic', t => {
  const f = fixture(t)
  const bytes = Buffer.alloc(4096)
  bytes.write('SQLite format 3\0')
  writeFileSync(f.file(CORE), bytes)
  const r = f.run({ args: ['--rpc', 'get-diagnostics', '--no-engine'], warnings: true })
  assert.equal(r.stdout, '')
  assert.doesNotMatch(r.stderr, /private-value-never-print|stack|ERR_SQLITE/)
  const lines = r.stderr.split('\n').filter(line => line.startsWith('{'))
  assert.equal(lines.length, 1)
  assert.equal(r.stderr.trimEnd().split('\n').at(-1), lines[0])
  failure({ ...r, stderr: lines[0] }, 21, 'corrupt', 'DB_CORRUPT', CORE)
})

test('#357 quick_check non-ok is fatal before migration, even when normal SQL still works', t => {
  const f = fixture(t)
  f.sql(CORE, `PRAGMA ignore_check_constraints = ON;
    CREATE TABLE "${privateText}"(v INTEGER CHECK(v > 0)); INSERT INTO "${privateText}" VALUES (-1)`)
  const before = sha256File(f.file(CORE))
  const r = f.run()
  failure(r, 21, 'corrupt', 'DB_CORRUPT', CORE)
  assert.match(r.stdout, /quick_check start infinite-code\.sqlite.*\n.*quick_check end infinite-code\.sqlite ok=false ms=\d+/)
  assert.equal(sha256File(f.file(CORE)), before)
  assert.equal(existsSync(f.file(KERNEL)), false)
})

for (const database of BACKUP_DATABASES) {
  test(`#357 ${database} user_version is guarded before changing either schema, including offline opens`, t => {
    const f = fixture(t)
    f.sql(database, 'PRAGMA user_version = 1')
    const before = sha256File(f.file(database))
    failure(f.run(), 24, 'schema_newer', 'DB_SCHEMA_NEWER', database)
    const open = database === KERNEL
      ? () => createSessionRuntime({ dataDir: f.dataDir, adapters: new Map() })
      : () => openCoreDb({ dataDir: f.dataDir })
    assert.throws(open, { code: 'DB_SCHEMA_NEWER' })
    assert.equal(sha256File(f.file(database)), before)
    assert.equal(existsSync(f.file(database === CORE ? KERNEL : CORE)), false)
  })

  test(`#357 ${database} incompatible existing columns break migration SQL, not the integrity check`, t => {
    const f = fixture(t)
    f.sql(database, database === KERNEL ? 'CREATE TABLE messages(unexpected)' : 'CREATE TABLE topics(unexpected)')
    const r = f.run()
    failure(r, 22, 'migration_failed', 'DB_MIGRATION_FAILED', database)
    assert.ok(r.stdout.includes(`quick_check end ${database} ok=true`))
    assert.equal(existsSync(f.marker), false)
  })

  test(`#357 ${database} WAL writer is a lock conflict`, t => {
    const f = fixture(t)
    const db = new DatabaseSync(f.file(database))
    f.defer(() => db.close())
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t(v); BEGIN IMMEDIATE')
    failure(f.run(), 25, 'locked', 'DB_LOCKED', database)
  })
}

for (const pragma of ['max_page_count = 1', 'query_only = ON']) {
  test(`#357 disk failure during CREATE TABLE, real SQLite PRAGMA ${pragma} independent of uid`, t => {
    const f = fixture(t)
    // Restrict the connection in this child. SQLite itself raises FULL / READONLY on the ensuing write.
    const hook = `import { DatabaseSync } from 'node:sqlite'
      const exec = DatabaseSync.prototype.exec
      DatabaseSync.prototype.exec = function (sql) {
        if (sql.includes('CREATE TABLE IF NOT EXISTS sessions')) exec.call(this, 'PRAGMA ${pragma}')
        return exec.call(this, sql)
      }`
    const r = f.run({ flags: ['--import', 'data:text/javascript,' + encodeURIComponent(hook)] })
    failure(r, 23, 'disk', 'DB_DISK', KERNEL)
    assert.equal(existsSync(f.marker), false)
  })
}

test('#357 new databases, clean restart, seven days, external modification and unreadable record', t => {
  const f = fixture(t)
  assert.equal(CHECK_INTERVAL_MS, 7 * 24 * 60 * 60 * 1000)
  const checked = () => Array.from(f.rpc().matchAll(/quick_check end (\S+) ok=true/g), m => m[1])
  assert.deepEqual(checked(), BACKUP_DATABASES)
  const first = f.readMarker()
  assert.ok(first.closedAt >= first.databases[KERNEL].checkedAt)
  assert.deepEqual(checked(), [])
  assert.equal(f.readMarker().databases[KERNEL].checkedAt, first.databases[KERNEL].checkedAt)
  const expired = f.readMarker()
  expired.databases[CORE].checkedAt -= CHECK_INTERVAL_MS
  writeFileSync(f.marker, JSON.stringify(expired))
  assert.deepEqual(checked(), [CORE])
  assert.deepEqual(checked(), [])
  utimesSync(f.file(KERNEL), 123, 123)
  assert.deepEqual(checked(), [KERNEL])
  writeFileSync(f.marker, '{')
  assert.deepEqual(checked(), BACKUP_DATABASES)
})

test('#357 exactly seven days since the check, independent of later shutdown times, or actual DDL', t => {
  const f = fixture(t)
  let at = Date.UTC(2026, 0, 1)
  function boot(migrate = false) {
    const checked = []
    const log = { info(line) { if (line.includes('quick_check start')) checked.push(line.split(' ').at(-1)) } }
    const databases = openStartupDatabases({
      dataDir: f.dataDir, log, now: () => at,
      openKernel(db) {
        db.exec('CREATE TABLE IF NOT EXISTS t(i)')
        if (migrate) db.exec('ALTER TABLE t ADD COLUMN b')
        return db
      },
      openCore(db) { db.exec('CREATE TABLE IF NOT EXISTS t(i)'); return db },
    })
    databases.beforeClose()
    databases.runtime.close()
    databases.coreDb.close()
    databases.markClean()
    return checked
  }
  assert.deepEqual(boot(), BACKUP_DATABASES)
  at += CHECK_INTERVAL_MS - 1
  assert.deepEqual(boot(), [])
  at++
  assert.deepEqual(boot(), BACKUP_DATABASES)
  assert.deepEqual(boot(true), [KERNEL])
  assert.deepEqual(boot(), [])
})

test('#357 failed database close leaves no clean marker', t => {
  const f = fixture(t)
  f.rpc()
  const hook = `import { DatabaseSync } from 'node:sqlite'
    DatabaseSync.prototype.close = () => { throw new Error('failed close') }`
  const r = f.run({
    flags: ['--import', 'data:text/javascript,' + encodeURIComponent(hook)],
    args: ['--no-engine', '--rpc', 'get-diagnostics'],
  })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(f.marker), false)
  assert.equal(f.rpc().match(/quick_check start/g)?.length, 2)
})

test('#357 graceful shutdown writes the marker, SIGKILL after readiness leaves neither store clean', async t => {
  const f = fixture(t)
  async function serve(kill, whileServing = () => {}) {
    const child = spawnTestKernel([...cli, '--no-engine'], {
      env: f.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, killSignal: 'SIGKILL',
    })
    const done = once(child, 'close')
    let logs = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { logs += b })
    try {
      await waitUntil(() => child.exitCode !== null || logs.includes('listening on http'), { label: 'kernel listener', timeoutMs: 20000 })
      assert.match(logs, /listening on http/)
      assert.equal(existsSync(f.marker), false)
      whileServing()
      if (kill) child.kill('SIGKILL')
      else stopTestKernel(child)
      const [code] = await done
      if (!kill) assert.equal(code, 0, logs)
      return logs
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await done
    }
  }
  await serve(false)
  assert.ok(existsSync(f.marker))
  // A different connection can commit to the WAL while the main file still has the same mtime.
  await serve(false, () => f.sql(CORE, 'UPDATE settings SET updated_at = updated_at + 1'))
  assert.deepEqual(Object.keys(f.readMarker().databases), [KERNEL])
  const afterWrite = f.rpc()
  assert.match(afterWrite, /quick_check start infinite-code/)
  assert.doesNotMatch(afterWrite, /quick_check start kernel/)
  assert.doesNotMatch(await serve(true), /quick_check start/)
  assert.equal(existsSync(f.marker), false)
  assert.equal(f.rpc().match(/quick_check start/g)?.length, 2)
  assert.doesNotMatch(f.rpc(), /quick_check start/)
})
