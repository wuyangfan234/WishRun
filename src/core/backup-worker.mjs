// #355 One live database → one verified snapshot file. src/core/backup.mjs runs this file as a Worker, so neither
// VACUUM INTO nor the check and the hash ever block the kernel's event loop; restore and the tests import the same
// functions directly. Only node: built-ins here: a worker start must not load the kernel.
//
// VACUUM INTO instead of sqlite.backup(): package.json allows Node 22.13, sqlite.backup() needs 22.16.
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readSync, renameSync, rmSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'

export function syncFile(path) {
  const fd = openSync(path, 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

export function sha256File(path) {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(path, 'r')
  try {
    for (let n = readSync(fd, buf); n > 0; n = readSync(fd, buf)) hash.update(buf.subarray(0, n))
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/** Throws unless `path` is a SQLite database that passes quick_check and holds at least one table. */
export function checkDatabaseFile(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const found = db.prepare('PRAGMA quick_check(1)').all().map(row => row.quick_check)
    if (found.length !== 1 || found[0] !== 'ok') throw new Error(`quick_check 未通过：${found.join('; ') || '无结果'}`)
    // A zero-byte file is a valid empty database to SQLite. Accepting one would rotate good backups out for nothing.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) throw new Error('数据库里没有任何表')
  } finally {
    db.close()
  }
}

/**
 * Snapshot `source` into `target` (which must not exist): VACUUM INTO `<target>.partial` over a read-only connection
 * of its own, quick_check, fsync, sha256, and only then the rename. Any failure removes the partial file and throws,
 * so a file named `target` is always a checked one.
 */
export function snapshotDatabase({ source, target }) {
  const partial = `${target}.partial`
  // Created first and 0600: SQLite writes into an existing empty file and keeps its mode (the data holds API keys).
  closeSync(openSync(partial, 'wx', 0o600))
  try {
    const db = new DatabaseSync(source, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 10000')
      db.prepare('VACUUM INTO ?').run(partial)
    } finally {
      db.close()
    }
    checkDatabaseFile(partial)
    syncFile(partial)
    const snapshot = { bytes: statSync(partial).size, sha256: sha256File(partial) }
    renameSync(partial, target)
    return snapshot
  } catch (err) {
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(partial + suffix, { force: true })
    throw err
  }
}

if (!isMainThread && workerData?.backupSnapshot) parentPort.postMessage(snapshotDatabase(workerData.backupSnapshot))
