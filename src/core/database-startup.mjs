// #357 Only main.mjs owns kernel.lock and the clean shutdown record. Other users of the two stores
// (e.g. an offline CLI) must neither consume that record nor certify a running kernel as stopped.
import {
  closeSync, lstatSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import { runningCommit } from '../release-meta.mjs'
import {
  BACKUP_DATABASES, BACKUP_SETS_DIRNAME, backupDatabaseFile, backupEntryBytes, backupEntrySha256, listBackupGroups,
  ownBackupDir, syncDir,
} from './backup.mjs'
import { readSqliteHeader, sha256File } from './backup-worker.mjs'
import { DatabaseFailure, MAX_USER_VERSION, classifyDatabaseError, openSupportedDatabase } from './database-failure.mjs'
import { assertNoPendingRestore } from './restore-marker.mjs'

export const CLEAN_MARKER = 'database-clean.json'
export const CHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
const MAGIC = Buffer.from('SQLite format 3\0')

function readHeader(path) {
  const header = Buffer.alloc(100)
  const fd = openSync(path, 'r')
  try {
    const n = readSync(fd, header, 0, header.length, 0)
    if (n < MAGIC.length || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new DatabaseFailure('not_a_database')
    if (n < header.length) throw new DatabaseFailure('corrupt')
    return header
  } finally {
    closeSync(fd)
  }
}

// #355 publishes only after checking BOTH snapshots. Reuse that check only for byte-identical files.
// No extra quick_check or settlement replay on the error path. Never print an absolute home/data path.
function suggestedBackup(dataDir) {
  try {
    for (const group of listBackupGroups(ownBackupDir(dataDir))) {
      try {
        const entries = group.manifest.databases
        const complete = entries.every(entry => {
          const path = join(group.path, backupDatabaseFile(entry))
          const st = lstatSync(path)
          // VACUUM INTO produces a standalone file. The header holds user_version at offset 60.
          if (!st.isFile() || st.size !== backupEntryBytes(entry)) return false
          const header = entry.compression && entry.compression !== 'none'
            ? readSqliteHeader(path, { compression: entry.compression })
            : readHeader(path)
          return header.readUInt32BE(60) <= MAX_USER_VERSION
        })
        if (!complete || !entries.every(e => sha256File(join(group.path, backupDatabaseFile(e))) === backupEntrySha256(e))) continue
        const path = relative(dataDir, group.path)
        const suffix = join('backups', BACKUP_SETS_DIRNAME, group.name)
        // An alias of the default data directory can be far from home. Do not expose its real ancestors.
        return path === suffix || path === join('..', suffix) ? path : join('$INFINITE_CODE_HOME', suffix)
      } catch {} // Missing or damaged group. Try the next newest.
    }
  } catch {} // Inaccessible/default symlinked backups must not mask the original startup failure.
}

export function databaseFailureReport(err, dataDir) {
  const { code, category, database, message, remedy } = err
  const report = { ok: false, code, category, database, message, remedy }
  // #361 The log outlives a rollback. The watchdog must not blame one release for what another one reported.
  const sha = runningCommit()
  if (sha) report.sha = sha
  const backup = suggestedBackup(dataDir)
  if (backup) report.suggestedBackup = backup
  return report
}

// Consume before opening either file. A crash at any later point leaves no record.
function takeMarker(dataDir) {
  const path = join(dataDir, CLEAN_MARKER)
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (!st) return null
  let marker = null
  if (st.isFile() && st.size < 4096) {
    try { marker = JSON.parse(readFileSync(path, 'utf8')) } catch {}
  }
  unlinkSync(path)
  syncDir(dataDir)
  return marker
}

function fileStamp(path) {
  const st = statSync(path, { bigint: true, throwIfNoEntry: false })
  if (!st) return null
  if (!st.isFile()) throw new DatabaseFailure('disk')
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}

// Include any uncheckpointed writes and hot rollback journal. -shm is a rebuildable index.
function fingerprint(path) {
  return [path, path + '-wal', path + '-journal'].map(fileStamp).join('|')
}

// #360 How the previous kernel run ended, or null when there was none. `at` is null when nobody could write it down,
// `lastWriteAt` (the newest database write) is then the closest thing known.
function previousExit(marker, files, staleLock) {
  if (marker && 'exit' in marker) return marker.exit
  // Before #360 only a complete shutdown left a record.
  if (Number.isSafeInteger(marker?.closedAt)) {
    return { clean: true, reason: 'stopped', at: marker.closedAt, signal: null, exitCode: 0, fault: null }
  }
  const written = files.map(path => { try { return statSync(path).mtimeMs } catch { return 0 } })
  // kernel.sqlite comes first. Only a kernel run creates it, --set-password on a new directory does not.
  if (!written[0]) return null
  const lastWriteAt = Math.round(Math.max(...written))
  // A process that exits by itself releases kernel.lock on its way out. One that was killed cannot.
  return { clean: false, reason: staleLock ? 'killed' : 'unrecorded', at: null, signal: null, exitCode: null, fault: null, lastWriteAt }
}

const dataVersion = db => db.prepare('PRAGMA data_version').get().data_version

function lastCheck(marker, name, path, now) {
  const previous = marker?.databases?.[name]
  const at = previous?.checkedAt
  if (!Number.isSafeInteger(at) || at <= 0 || !Number.isSafeInteger(marker.closedAt)
    || marker.closedAt < at || marker.closedAt > now || now - at >= CHECK_INTERVAL_MS) return 0
  return previous.fingerprint === fingerprint(path) ? at : 0
}

function writeMarker(dataDir, stores, now, exit) {
  const databases = {}
  for (const { name, path, checkedAt, identity } of stores) {
    const stamp = fingerprint(path)
    if (checkedAt && stamp.startsWith(identity)) databases[name] = { checkedAt, fingerprint: stamp }
  }
  const path = join(dataDir, CLEAN_MARKER)
  const temp = path + '.partial'
  // A crash between write and rename may leave the previous partial. Never follow it.
  try { unlinkSync(temp) } catch (err) { if (err.code !== 'ENOENT') throw err }
  writeFileSync(temp, JSON.stringify({ closedAt: now, databases, exit }), { mode: 0o600, flag: 'wx', flush: true })
  renameSync(temp, path)
  syncDir(dataDir)
}

function quickCheck({ db, name }, log) {
  const start = performance.now()
  let ok = false
  log.info(`[database] quick_check start ${name}`)
  try {
    const rows = db.prepare('PRAGMA quick_check(1)').all()
    ok = rows.length === 1 && rows[0].quick_check === 'ok'
    if (!ok) throw new DatabaseFailure('corrupt')
  } catch (err) {
    throw new DatabaseFailure(classifyDatabaseError(err) ?? 'corrupt')
  } finally {
    log.info(`[database] quick_check end ${name} ok=${ok} ms=${Math.round(performance.now() - start)}`)
  }
}

// Called synchronously under kernel.lock before listeners, startup reconciliation or concurrent writers.
// Preflight BOTH existing files before any migrations. Hand the same connections to their normal owners.
// oneShot: a --rpc command. It is not a kernel run, so it hands on the exit record it found.
export function openStartupDatabases({
  dataDir, log, openKernel, openCore, staleLock = false, oneShot = false, now = Date.now,
}) {
  assertNoPendingRestore(dataDir)
  const stores = BACKUP_DATABASES.map(name => ({ name, path: join(dataDir, name) }))
  let current
  let fallback = 'disk'
  try {
    const marker = takeMarker(dataDir)
    const lastExit = previousExit(marker, stores.flatMap(({ path }) => [path, path + '-wal']), staleLock)
    for (const store of stores) {
      current = store.name
      if (!fileStamp(store.path)) continue
      readHeader(store.path)
      store.checkedAt = staleLock ? 0 : lastCheck(marker, store.name, store.path, now())
      store.db = openSupportedDatabase(store.path)
      // Fail on a busy writer immediately, before schema setup installs its normal five-second busy_timeout.
      store.db.exec('BEGIN IMMEDIATE; ROLLBACK')
      store.schema = store.db.prepare('PRAGMA main.schema_version').get().schema_version
    }
    for (const store of stores) {
      current = store.name
      if (store.db && !store.checkedAt) {
        quickCheck(store, log)
        store.checkedAt = now()
      }
    }

    function initialize(store, open) {
      current = store.name
      fallback = 'disk'
      store.db ??= openSupportedDatabase(store.path)
      const { dev, ino } = statSync(store.path, { bigint: true })
      store.identity = `${dev}:${ino}:`
      fallback = 'migration_failed'
      const result = open(store.db)
      if (store.schema !== store.db.prepare('PRAGMA main.schema_version').get().schema_version) {
        quickCheck(store, log)
        store.checkedAt = now()
      }
      // Record after journal_mode = WAL, which itself can change data_version.
      store.version = dataVersion(store.db)
      return result
    }
    const runtime = initialize(stores[0], openKernel)
    const coreDb = initialize(stores[1], openCore)

    function record(certified, exit) {
      const at = now()
      const entry = oneShot ? lastExit : { signal: null, exitCode: 0, fault: null, ...exit, at }
      if (!entry && !certified.length) return
      try { writeMarker(dataDir, certified, at, entry) } catch {
        log.warn('[database] shutdown record unavailable, next startup will check both databases')
      }
    }
    return {
      runtime, coreDb, lastExit,
      // Certifies no database, so the next startup checks both, as it does without any record.
      recordExit(exit) { record([], { ...exit, clean: false }) },
      beforeClose() {
        // PRAGMA data_version changes on commits from other connections, even WAL-only changes. Do not
        // bless those, or a replacement file found at the same path, with this connection's last check.
        for (const store of stores) {
          try {
            if (store.version === dataVersion(store.db)) continue
          } catch {}
          store.checkedAt = 0
        }
      },
      markClean(exit) { record(stores, { ...exit, clean: true, reason: 'stopped' }) },
    }
  } catch (err) {
    for (const store of stores) { try { store.db?.close() } catch {} }
    if (err?.code === 'KERNEL_RESTORE_INCOMPLETE') throw err
    throw new DatabaseFailure(classifyDatabaseError(err) ?? fallback, current)
  }
}
