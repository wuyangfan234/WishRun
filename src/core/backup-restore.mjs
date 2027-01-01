// #355 Restore of a backup group (src/core/backup.mjs), used by scripts/restore-backup.mjs:
//   verifyBackupGroup    reads only;
//   restoreToDirectory   unpacks both databases into an empty directory, the live ones are not involved;
//   restoreInPlace       replaces the databases of a STOPPED kernel, after a backup of what is there now;
//   settleRestore        finishes or undoes a restoreInPlace that was killed on the way.
// Every copy is checked against the manifest (size, sha256) and with quick_check before it gets its final name.
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_PORT } from '../config.mjs'
import { LOCK_FILENAME, acquireDataDirLock, readLockFile } from '../lock.mjs'
import {
  BACKUP_DATABASES, backupDatabaseFile, backupEntryBytes, backupEntryName, backupEntrySha256, createBackup,
  describesDatabases, openBackupDir, readBackupManifest, syncDir, tryLockBackupDir,
} from './backup.mjs'
import { checkDatabaseFile, decompressFileSync, sha256File, syncFile } from './backup-worker.mjs'
import { isSqliteLockError } from './outbox-helpers.mjs'
import { RESTORE_MARKER, assertNoPendingRestore, restorePending } from './restore-marker.mjs'
import { makeRegisteredTemp, unregisterTemp } from '../shared/temp-registry.mjs'

const COMPANIONS = ['-wal', '-shm', '-journal']
const KEPT_COMPANIONS = ['', '-wal', '-journal'] // a database and what may hold rows it does not have yet
const LEFTOVER_NAME = /^(?:(?:kernel|infinite-code)\.sqlite\.restore-[0-9a-f]{6}[a-z-]*|restore-in-progress\.json\.partial)$/

const isCompressedEntry = entry => Boolean(entry?.compression && entry.compression !== 'none')

function checkCompressedSource(group, entry) {
  const path = join(group, backupDatabaseFile(entry))
  const st = lstatSync(path)
  if (!st.isFile()) throw new Error(`${entry.name} 不是普通文件`)
  const expectedBytes = backupEntryBytes(entry)
  if (st.size !== expectedBytes) throw new Error(`${entry.name} 大小与清单不符：${st.size}，应为 ${expectedBytes}`)
  if (sha256File(path) !== backupEntrySha256(entry)) throw new Error(`${entry.name} 的 sha256 与清单不符，备份已损坏`)
  return path
}

function checkAgainstManifest(path, entry) {
  const st = lstatSync(path)
  if (!st.isFile()) throw new Error(`${entry.name} 不是普通文件`)
  if (st.size !== entry.bytes) throw new Error(`${entry.name} 大小与清单不符：${st.size}，应为 ${entry.bytes}`)
  if (sha256File(path) !== entry.sha256) throw new Error(`${entry.name} 的 sha256 与清单不符，备份已损坏`)
  try { checkDatabaseFile(path) } catch (err) { throw new Error(`${entry.name} 校验失败：${err?.message || err}`) }
}

/**
 * How the settlements of the two databases fit together (backup.mjs, ORDER MATTERS):
 *   pending   results the kernel will apply at its next start;
 *   orphaned  results stamped applied in kernel.sqlite whose topic or card exists but holds no receipt, i.e. lost ones.
 *             Always 0 for a group taken in the right order. Reported, not refused: old data may have its own history.
 * null when either file is from before the settlement tables.
 */
export function settlementReport(dir) {
  const [kernel, core] = BACKUP_DATABASES.map(name => new DatabaseSync(join(dir, name), { readOnly: true }))
  try {
    const has = (db, table) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
    if (!has(kernel, 'settlement_outbox') || !['applied_settlements', 'topics', 'todos'].every(t => has(core, t))) return null
    const known = core.prepare(`
      SELECT EXISTS(SELECT 1 FROM applied_settlements WHERE run_id = ?) AS receipt,
             EXISTS(SELECT 1 FROM topics WHERE id = ?) OR EXISTS(SELECT 1 FROM todos WHERE id = ?) AS owner`)
    let pending = 0
    const orphaned = []
    for (const row of kernel.prepare('SELECT run_id, topic_id, todo_id, applied_at FROM settlement_outbox').all()) {
      if (row.applied_at === null) { pending += 1; continue }
      const { receipt, owner } = known.get(row.run_id, row.topic_id, row.todo_id)
      if (!receipt && owner) orphaned.push(row.run_id)
    }
    return { pending, orphaned }
  } finally {
    kernel.close()
    core.close()
  }
}

/** Checks a group where it lies (decompressing format-2 groups into a registered temp dir). Throws on the first problem. */
export function verifyBackupGroup(group, { tempBase } = {}) {
  const dir = realpathSync(resolve(group))
  const manifest = readBackupManifest(dir)
  if (!manifest.databases.some(isCompressedEntry)) {
    for (const entry of manifest.databases) checkAgainstManifest(join(dir, entry.name), entry)
    return { group: dir, manifest, settlements: settlementReport(dir) }
  }
  // Verify on-disk compressed archives first so damaged or truncated groups fail before allocating temp files.
  for (const entry of manifest.databases) checkCompressedSource(dir, entry)
  const work = makeRegisteredTemp('ic-backup-verify-', tempBase ? { base: tempBase } : {})
  try {
    chmodSync(work, 0o700)
    for (const entry of manifest.databases) {
      const target = join(work, entry.name)
      decompressFileSync({
        source: join(dir, backupDatabaseFile(entry)),
        target,
        compression: entry.compression,
        expectedBytes: entry.bytes,
      })
      checkAgainstManifest(target, entry)
    }
    return { group: dir, manifest, settlements: settlementReport(work) }
  } finally {
    rmSync(work, { recursive: true, force: true })
    if (!lstatSync(work, { throwIfNoEntry: false })) unregisterTemp(work)
  }
}

// Checked 0600 copies of the databases in `entries` as <dir>/<name><suffix>, or none at all.
function stageDatabases({ group, entries, dir, suffix }) {
  try {
    for (const entry of entries) {
      const staged = join(dir, entry.name + suffix)
      if (isCompressedEntry(entry)) {
        const source = checkCompressedSource(group, entry)
        decompressFileSync({ source, target: staged, compression: entry.compression, expectedBytes: entry.bytes })
        checkAgainstManifest(staged, entry)
      } else {
        copyFileSync(join(group, entry.name), staged, constants.COPYFILE_EXCL)
        chmodSync(staged, 0o600)
        checkAgainstManifest(staged, entry)
        syncFile(staged)
      }
    }
  } catch (err) {
    for (const entry of entries) rmSync(join(dir, entry.name + suffix), { force: true })
    throw err
  }
}

/** Unpacks a group into `to`, which must be missing or empty. A damaged group leaves nothing behind. */
export function restoreToDirectory({ group, to }) {
  const source = realpathSync(resolve(group))
  const manifest = readBackupManifest(source)
  const target = resolve(to)
  const existed = existsSync(target)
  if (existed && (!statSync(target).isDirectory() || readdirSync(target).length)) throw new Error(`目标必须是空目录：${target}`)
  mkdirSync(target, { recursive: true, mode: 0o700 })
  try {
    stageDatabases({ group: source, entries: manifest.databases, dir: target, suffix: '.partial' })
  } catch (err) {
    if (!existed) { try { rmdirSync(target) } catch {} }
    throw err
  }
  for (const name of BACKUP_DATABASES) renameSync(join(target, `${name}.partial`), join(target, name))
  syncDir(target)
  return { group: source, manifest, to: target, settlements: settlementReport(target) }
}

// ---- in place ------------------------------------------------------------------------------------------------

/** 'closed' only when the connection is refused; anything unclear counts as in use. */
function portState(port) {
  return new Promise(done => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = state => { socket.destroy(); done(state) }
    socket.setTimeout(3000, () => finish('unknown'))
    socket.once('connect', () => finish('open'))
    socket.once('error', err => finish(err?.code === 'ECONNREFUSED' ? 'closed' : 'unknown'))
  })
}

function lockStoppedKernel(dir) {
  const file = join(dir, LOCK_FILENAME)
  // Taking the lock would treat an unreadable one as stale. Here that is a guess about a running kernel.
  if (existsSync(file) && !(Number(readLockFile(file)?.pid) > 0)) throw new Error(`无法识别 ${file}，不能确认内核已停止；确认后请手工删除它再重试`)
  try {
    return acquireDataDirLock(dir)
  } catch (err) {
    if (err?.code === 'KERNEL_DATADIR_LOCKED') throw new Error(`内核仍在运行（pid ${err.holderPid ?? '?'}），请先停止再原地恢复`)
    throw err
  }
}

// What is in the data dir now, before it is replaced. Databases that no longer pass a checked backup — the usual
// reason to restore — are kept as plain file copies in raw-*, which no retention removes. Throws if neither works.
async function backupBeforeRestore({ dir, outDir, spare }) {
  const files = DB_FILES.map(f => f.file).filter(file => existsSync(join(dir, file)))
  if (!files.length) return { type: 'none' }
  let reason
  try {
    return { type: 'backup', path: (await createBackup({ dataDir: dir, outDir, kind: 'restore', spare })).path }
  } catch (err) {
    reason = String(err?.message || err)
  }
  const sets = openBackupDir(dir, outDir)
  const lock = tryLockBackupDir(sets)
  if (!lock) throw new Error(`恢复前备份失败：${reason}`)
  const name = backupEntryName('raw', Date.now())
  const temp = join(sets, `.tmp-${name}`)
  try {
    mkdirSync(temp, { mode: 0o700 })
    for (const file of files) {
      const copy = join(temp, file)
      copyFileSync(join(dir, file), copy, constants.COPYFILE_EXCL)
      chmodSync(copy, 0o600)
      syncFile(copy)
    }
    renameSync(temp, join(sets, name))
    syncDir(sets)
    return { type: 'raw', path: join(sets, name), reason }
  } catch (err) {
    rmSync(temp, { recursive: true, force: true })
    throw new Error(`恢复前备份失败，未改动任何文件：${reason}；原样复制也失败：${err?.message || err}`)
  } finally {
    lock.release()
  }
}

// Leaving WAL mode needs the database to itself: it fails while any other process has the file open (a kernel without
// a lock, a sqlite3 shell), and it folds the WAL into the file, so none is left to be replayed over the new one. One
// that is not in WAL mode, as after a restore that was cut short, shows only those that are reading or writing.
function requireUnused(path) {
  if (!existsSync(path)) return
  let db
  try {
    db = new DatabaseSync(path)
    db.exec('PRAGMA busy_timeout = 1000')
    const mode = db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode
    if (mode !== 'delete') throw new Error('database is locked')
    db.exec('BEGIN EXCLUSIVE; COMMIT')
  } catch (err) {
    if (isSqliteLockError(err)) throw new Error(`仍有其他进程打开着 ${path}，未恢复`)
    // Damaged beyond that: its files were copied as they are, and putRestored removes the companions.
  } finally {
    try { db?.close() } catch {}
  }
}

// ---- the replacement: two renames that must both happen or neither -------------------------------------------------
//
// Before the first rename the data dir holds, next to the databases, both ways out:
//   <name>.restore-<id>          the checked copy that is to go in,
//   <name>.restore-<id>-old...   a hard link to what is there now, a WAL or journal of a damaged database included,
// and then restore-in-progress.json (restore-marker.mjs), which keeps every kernel, CLI and backup out. Files are put
// in place as further hard links, so both ways out stay whole until the mark is gone and either can be walked again
// from any point. A process killed on the way leaves the mark, and --resume or --rollback finishes the job.
//
// Each step relies on the one before being on disk, so every directory sync in here is syncRestoreDir: a failed one
// stops the replacement where it is. Never syncDir (backup.mjs), which ignores errors.

function syncRestoreDir(dir) {
  const fd = openSync(dir, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

// For errors that leave the mark in place.
const unfinished = (what, err) => new Error(
  `${what}（${err?.message || err}）。恢复标记和回滚材料都已保留，内核会拒绝启动，请用 --rollback 或 --resume 处理`, { cause: err },
)

const suffixOf = tx => `.restore-${tx.id}`
const stagedPath = (dir, tx, name) => join(dir, name + suffixOf(tx))
const DB_FILES = BACKUP_DATABASES.flatMap(name => KEPT_COMPANIONS.map(c => ({ name, companion: c, file: name + c })))
const oldPath = (dir, tx, { name, companion }) => join(dir, `${name}${suffixOf(tx)}-old${companion}`)

function writeMarker(dir, tx) {
  const file = join(dir, RESTORE_MARKER)
  const temp = `${file}.partial`
  rmSync(temp, { force: true })
  try {
    writeFileSync(temp, JSON.stringify(tx, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    syncFile(temp)
    renameSync(temp, file)
  } catch (err) {
    rmSync(temp, { force: true })
    throw err
  }
  try { syncRestoreDir(dir) } catch (err) { throw unfinished('恢复标记已写入但目录同步未确认，没有继续替换数据库', err) }
}

function readMarker(dir) {
  const file = join(dir, RESTORE_MARKER)
  let tx = null
  try { tx = JSON.parse(readFileSync(file, 'utf8')) } catch {}
  const ok = tx?.format === 1 && /^[0-9a-f]{6}$/.test(tx.id) && typeof tx.group === 'string' && describesDatabases(tx.databases)
    && Array.isArray(tx.previous) && tx.previous.every(name => DB_FILES.some(f => f.file === name)) && typeof tx.safety?.type === 'string'
  if (!ok) throw new Error(`无法识别恢复标记 ${file}，不能自动继续或回滚，处理办法见 docs/local-launchd-ops.md 6.4`)
  return tx
}

// Only without a mark: with one, these files are the way out.
function removeLeftovers(dir) {
  for (const name of readdirSync(dir)) if (LEFTOVER_NAME.test(name)) rmSync(join(dir, name), { force: true })
}

function putInPlace(from, target) {
  const link = `${from}-link`
  rmSync(link, { force: true })
  linkSync(from, link)
  renameSync(link, target)
  rmSync(link, { force: true }) // a rename onto another link to the same file does nothing and leaves this one
}

const removeCompanions = target => { for (const c of COMPANIONS) rmSync(target + c, { force: true }) }

function putRestored(dir, tx, onReplaced) {
  for (const name of BACKUP_DATABASES) {
    removeCompanions(join(dir, name))
    putInPlace(stagedPath(dir, tx, name), join(dir, name))
    onReplaced?.(name)
  }
}

function putPrevious(dir, tx, onReplaced) {
  for (const name of BACKUP_DATABASES) {
    removeCompanions(join(dir, name))
    if (!tx.previous.includes(name)) rmSync(join(dir, name), { force: true })
    for (const f of DB_FILES) if (f.name === name && tx.previous.includes(f.file)) putInPlace(oldPath(dir, tx, f), join(dir, f.file))
    onReplaced?.(name)
  }
}

// The renames are on disk before the mark goes, and the mark is gone for good before the way out does. It is renamed
// away, not deleted: when its removal cannot be confirmed it is put back.
function finishRestore(dir) {
  const file = join(dir, RESTORE_MARKER)
  const cleared = `${file}.partial`
  try {
    syncRestoreDir(dir)
    renameSync(file, cleared)
    try {
      syncRestoreDir(dir)
    } catch (err) {
      renameSync(cleared, file)
      throw err
    }
  } catch (err) {
    throw unfinished('双库已替换但目录同步未确认', err)
  }
  removeLeftovers(dir)
}

async function requireStopped(dir, port) {
  if (await portState(port) !== 'closed') throw new Error(`端口 ${port} 有服务在监听或无法确认，不能确认内核已停止`)
  for (const name of BACKUP_DATABASES) {
    const st = lstatSync(join(dir, name), { throwIfNoEntry: false })
    if (st && !st.isFile()) throw new Error(`${join(dir, name)} 不是普通文件，不能原地替换`)
  }
}

/**
 * Replaces the databases in `dataDir` with those of `group`. Refuses unless the kernel is certainly stopped: its lock
 * is free (and is then held until the end, so a supervisor cannot start one meanwhile), nothing listens on `port`,
 * and no other process has the databases open. The group is checked and copied next to its targets first, then what is
 * there now is backed up, then both files are replaced. An error on the way puts both originals back; a kill leaves the
 * mark for settleRestore. `outDir` defaults to the kernel's own backup dir; `onReplaced(name)` runs after each file.
 */
export async function restoreInPlace({ group, dataDir, outDir, port = DEFAULT_PORT, onReplaced }) {
  const source = realpathSync(resolve(group))
  const manifest = readBackupManifest(source)
  const dir = realpathSync(resolve(dataDir))
  const lock = lockStoppedKernel(dir)
  let marked = false
  try {
    assertNoPendingRestore(dir)
    await requireStopped(dir, port)
    removeLeftovers(dir)
    const tx = {
      format: 1, id: randomBytes(3).toString('hex'), phase: 'replacing', startedAt: new Date().toISOString(), group: source,
      databases: manifest.databases.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
    }
    stageDatabases({ group: source, entries: manifest.databases, dir, suffix: suffixOf(tx) })
    tx.safety = await backupBeforeRestore({ dir, outDir, spare: source })
    for (const name of BACKUP_DATABASES) requireUnused(join(dir, name))
    const previous = DB_FILES.filter(f => existsSync(join(dir, f.file)))
    for (const f of previous) linkSync(join(dir, f.file), oldPath(dir, tx, f))
    tx.previous = previous.map(f => f.file)
    syncRestoreDir(dir)
    writeMarker(dir, tx)
    marked = true
    try {
      putRestored(dir, tx, onReplaced)
    } catch (err) {
      try {
        putPrevious(dir, tx)
        finishRestore(dir)
      } catch (undo) {
        throw unfinished(`${err?.message || err}；换回原来的双库没有完成`, undo?.cause ?? undo)
      }
      throw err
    }
    finishRestore(dir)
    return { group: source, manifest, dataDir: dir, safety: tx.safety, settlements: settlementReport(dir) }
  } finally {
    if (!marked && !restorePending(dir)) removeLeftovers(dir) // once marked, only finishRestore may
    lock.release()
  }
}

/**
 * Finishes an in-place restore that was cut short, under the same conditions as restoreInPlace. `resume` puts in both
 * databases of the group (copied from it again where a staged copy is gone or damaged), `rollback` puts back both that
 * were there before. Either may itself be cut short and run again, in either direction.
 */
export async function settleRestore({ dataDir, action, port = DEFAULT_PORT, onReplaced }) {
  if (action !== 'resume' && action !== 'rollback') throw new Error(`未知的操作：${action}`)
  const dir = realpathSync(resolve(dataDir))
  const lock = lockStoppedKernel(dir)
  try {
    if (!restorePending(dir)) throw new Error(`${dir} 没有未完成的原地恢复`)
    const tx = readMarker(dir)
    await requireStopped(dir, port)
    for (const name of BACKUP_DATABASES) requireUnused(join(dir, name))
    if (action === 'resume') {
      let groupManifest = null
      for (const entry of tx.databases) {
        const staged = stagedPath(dir, tx, entry.name)
        try {
          checkAgainstManifest(staged, entry)
        } catch {
          rmSync(staged, { force: true })
          groupManifest ??= readBackupManifest(tx.group)
          const sourceEntry = groupManifest.databases.find(d => d.name === entry.name)
          if (!sourceEntry || sourceEntry.bytes !== entry.bytes || sourceEntry.sha256 !== entry.sha256) {
            throw new Error(`备份组 ${tx.group} 中的 ${entry.name} 与恢复标记不一致，无法继续`)
          }
          stageDatabases({ group: tx.group, entries: [sourceEntry], dir, suffix: suffixOf(tx) })
        }
      }
      writeMarker(dir, { ...tx, phase: 'replacing' })
      putRestored(dir, tx, onReplaced)
    } else {
      const lost = DB_FILES.filter(f => tx.previous.includes(f.file) && !existsSync(oldPath(dir, tx, f)))
      if (lost.length) {
        throw new Error(`恢复前的 ${lost.map(f => f.file).join('、')} 已不在数据目录，不能回滚。请先用 --resume 完成恢复${tx.safety.path ? `，恢复前的备份在 ${tx.safety.path}` : ''}`)
      }
      writeMarker(dir, { ...tx, phase: 'rolling-back' })
      putPrevious(dir, tx, onReplaced)
    }
    finishRestore(dir)
    return { action, group: tx.group, dataDir: dir, safety: tx.safety, settlements: action === 'resume' ? settlementReport(dir) : null }
  } finally {
    lock.release()
  }
}
