// #355 / #614 One live database → one verified (optionally compressed) snapshot file. src/core/backup.mjs runs this
// file as a Worker, so neither VACUUM INTO nor compression, quick_check and hashing ever block the kernel's event
// loop; restore, startup checks and tests import the same functions directly. Only node: built-ins here: a worker
// start must not load the kernel.
//
// VACUUM INTO instead of sqlite.backup(): package.json allows Node 22.13, sqlite.backup() needs 22.16.
// Compression defaults to built-in zstd on Node >= 22.15 and falls back to built-in gzip on Node 22.13–22.14.
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, createReadStream, createWriteStream, fsyncSync, openSync, readFileSync, readSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isMainThread, MessageChannel, parentPort, receiveMessageOnPort, Worker, workerData } from 'node:worker_threads'
import zlib from 'node:zlib'

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0')
const SQLITE_HEADER_BYTES = 100
const ZSTD_LEVEL = 6
const PREFIX_READ_SIZES = [128, 256, 512, 1024, 4096, 16384, 65536]
const PREFIX_MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const STREAM_DECOMPRESS_THRESHOLD = 32 * 1024 * 1024
const SYNC_WORKER_TIMEOUT_MS = 30 * 60 * 1000

export const ZSTD_SUPPORTED = typeof zlib.createZstdCompress === 'function' && typeof zlib.createZstdDecompress === 'function'
export const DEFAULT_BACKUP_COMPRESSION = ZSTD_SUPPORTED ? 'zstd' : 'gzip'
export const BACKUP_COMPRESSIONS = Object.freeze(['none', 'gzip', 'zstd'])
export const COMPRESSION_EXTENSIONS = Object.freeze({ none: '', gzip: '.gz', zstd: '.zst' })

export function assertCompressionSupported(compression) {
  if (!BACKUP_COMPRESSIONS.includes(compression)) {
    throw new Error(`未知的压缩方式：${compression}（可用：${BACKUP_COMPRESSIONS.join('、')}）`)
  }
  if (compression === 'zstd' && !ZSTD_SUPPORTED) {
    throw new Error(`当前 Node（${process.versions.node}）不支持内置 zstd，请使用 Node >= 22.15 或改用 gzip`)
  }
}

function createCompressor(compression) {
  assertCompressionSupported(compression)
  if (compression === 'zstd') {
    return zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } })
  }
  return zlib.createGzip()
}

function createDecompressor(compression) {
  assertCompressionSupported(compression)
  return compression === 'zstd' ? zlib.createZstdDecompress() : zlib.createGunzip()
}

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

class HeaderError extends Error {
  constructor(message) {
    super(message)
    this.name = 'HeaderError'
  }
}

function validateSqliteHeader(header) {
  if (header.length < SQLITE_MAGIC.length || !header.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
    throw new HeaderError('文件头不是有效的 SQLite 数据库')
  }
  if (header.length < SQLITE_HEADER_BYTES) {
    throw new HeaderError('SQLite 数据库文件头不完整')
  }
  return Buffer.from(header.subarray(0, SQLITE_HEADER_BYTES))
}

function runSyncWorkerTask(taskKey, payload) {
  const sab = new Int32Array(new SharedArrayBuffer(4))
  const { port1, port2 } = new MessageChannel()
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { [taskKey]: { ...payload, sab, port: port2 } },
    transferList: [port2],
    execArgv: ['--disable-warning=ExperimentalWarning'],
  })
  worker.unref()
  try {
    const status = Atomics.wait(sab, 0, 0, SYNC_WORKER_TIMEOUT_MS)
    if (status === 'timed-out') throw new Error('备份解压线程超时未完成')
    const envelope = receiveMessageOnPort(port1)?.message
    if (!envelope) throw new Error('备份解压线程异常退出')
    if (!envelope.ok) {
      const err = new Error(envelope.error || '备份解压失败')
      if (envelope.code) err.code = envelope.code
      throw err
    }
    return envelope.result
  } finally {
    port1.close()
    void worker.terminate()
  }
}

function readCompressedHeaderStream(path, compression) {
  return new Promise((resolve, reject) => {
    const rs = createReadStream(path)
    const dec = createDecompressor(compression)
    const chunks = []
    let total = 0
    let settled = false
    const done = (err, header) => {
      if (settled) return
      settled = true
      rs.destroy()
      dec.destroy()
      if (err) reject(err)
      else resolve(header)
    }
    dec.on('data', chunk => {
      chunks.push(chunk)
      total += chunk.length
      if (total >= SQLITE_HEADER_BYTES) {
        try { done(null, validateSqliteHeader(Buffer.concat(chunks, total))) } catch (err) { done(err) }
      }
    })
    dec.on('end', () => done(new HeaderError('SQLite 数据库文件头不完整')))
    dec.on('error', done)
    rs.on('error', done)
    rs.pipe(dec)
  })
}

/**
 * Synchronously reads and validates the 100-byte SQLite header from either a plain database file or a gzip/zstd
 * compressed backup file without loading the full compressed file into memory.
 */
export function readSqliteHeader(path, { compression = 'none' } = {}) {
  const mode = compression || 'none'
  if (mode === 'none') {
    const header = Buffer.alloc(SQLITE_HEADER_BYTES)
    const fd = openSync(path, 'r')
    try {
      const n = readSync(fd, header, 0, header.length, 0)
      return validateSqliteHeader(header.subarray(0, n))
    } finally {
      closeSync(fd)
    }
  }
  assertCompressionSupported(mode)
  const size = statSync(path).size
  if (size <= 0) throw new HeaderError('压缩备份文件为空')
  const fd = openSync(path, 'r')
  let needsStream = false
  try {
    for (const wantLen of PREFIX_READ_SIZES) {
      const len = Math.min(wantLen, size)
      const buf = Buffer.allocUnsafe(len)
      const n = readSync(fd, buf, 0, len, 0)
      if (n <= 0) break
      try {
        const out = mode === 'gzip'
          ? zlib.gunzipSync(buf.subarray(0, n), { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: PREFIX_MAX_OUTPUT_BYTES })
          : zlib.zstdDecompressSync(buf.subarray(0, n), { maxOutputLength: PREFIX_MAX_OUTPUT_BYTES })
        if (out.length >= SQLITE_HEADER_BYTES) return validateSqliteHeader(out)
        if (len >= size) return validateSqliteHeader(out)
      } catch (err) {
        if (err instanceof HeaderError) throw err
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') { needsStream = true; break }
        if (len >= size) throw err
      }
      if (len >= size) break
    }
    needsStream = true
  } finally {
    closeSync(fd)
  }
  if (needsStream) return Buffer.from(runSyncWorkerTask('readHeaderTask', { path, compression: mode }))
  throw new HeaderError('SQLite 数据库文件头不完整')
}

/** Reads SQLite PRAGMA user_version (offset 60, uint32 BE) from a plain or compressed database file. */
export function readSqliteUserVersion(path, opts) {
  return readSqliteHeader(path, opts).readUInt32BE(60) >>> 0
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

/** Single-pass streaming compression: computes raw & compressed sizes and sha256 while writing 0600 + fsync. */
export async function compressFile(source, target, compression) {
  assertCompressionSupported(compression)
  if (compression === 'none') throw new Error('compressFile 需要压缩算法（gzip 或 zstd）')
  const rawHash = createHash('sha256')
  const compHash = createHash('sha256')
  let rawBytes = 0
  let compBytes = 0
  const tapRaw = new Transform({
    transform(chunk, _enc, cb) {
      rawBytes += chunk.length
      rawHash.update(chunk)
      cb(null, chunk)
    },
  })
  const tapComp = new Transform({
    transform(chunk, _enc, cb) {
      compBytes += chunk.length
      compHash.update(chunk)
      cb(null, chunk)
    },
  })
  try {
    await pipeline(
      createReadStream(source),
      tapRaw,
      createCompressor(compression),
      tapComp,
      createWriteStream(target, { flags: 'wx', mode: 0o600 }),
    )
    chmodSync(target, 0o600)
    syncFile(target)
    return {
      bytes: rawBytes,
      sha256: rawHash.digest('hex'),
      compressedBytes: compBytes,
      compressedSha256: compHash.digest('hex'),
    }
  } catch (err) {
    rmSync(target, { force: true })
    throw err
  }
}

/** Streaming bounded decompression: refuses outputs exceeding `expectedBytes`, writes 0600 + fsync. */
export async function decompressFile({ source, target, compression, expectedBytes }) {
  assertCompressionSupported(compression)
  if (compression === 'none') throw new Error('decompressFile 需要压缩算法（gzip 或 zstd）')
  const rawHash = createHash('sha256')
  let rawBytes = 0
  const limitTap = new Transform({
    transform(chunk, _enc, cb) {
      rawBytes += chunk.length
      if (Number.isSafeInteger(expectedBytes) && rawBytes > expectedBytes) {
        return cb(new Error(`解压后大小与清单不符：超过 ${expectedBytes} 字节`))
      }
      rawHash.update(chunk)
      cb(null, chunk)
    },
  })
  try {
    await pipeline(
      createReadStream(source),
      createDecompressor(compression),
      limitTap,
      createWriteStream(target, { flags: 'wx', mode: 0o600 }),
    )
    chmodSync(target, 0o600)
    syncFile(target)
    return { bytes: rawBytes, sha256: rawHash.digest('hex') }
  } catch (err) {
    rmSync(target, { force: true })
    throw err
  }
}

/**
 * Synchronous decompression for restoreToDirectory / verifyBackupGroup / stageDatabases.
 * Small files decompress in-process with strict maxOutputLength; large files stream in a short-lived Worker
 * so memory stays bounded regardless of database size.
 */
export function decompressFileSync({ source, target, compression, expectedBytes, streamThreshold = STREAM_DECOMPRESS_THRESHOLD }) {
  assertCompressionSupported(compression)
  const srcSize = statSync(source).size
  if (Number.isSafeInteger(expectedBytes) && expectedBytes <= streamThreshold && srcSize <= streamThreshold) {
    let raw
    try {
      const input = readFileSync(source)
      raw = compression === 'zstd'
        ? zlib.zstdDecompressSync(input, { maxOutputLength: expectedBytes })
        : zlib.gunzipSync(input, { maxOutputLength: expectedBytes })
    } catch (err) {
      if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
        throw new Error(`解压后大小与清单不符：超过 ${expectedBytes} 字节`)
      }
      throw err
    }
    try {
      writeFileSync(target, raw, { flag: 'wx', mode: 0o600 })
      chmodSync(target, 0o600)
      syncFile(target)
      return { bytes: raw.length, sha256: createHash('sha256').update(raw).digest('hex') }
    } catch (err) {
      rmSync(target, { force: true })
      throw err
    }
  }
  return runSyncWorkerTask('decompressTask', { source, target, compression, expectedBytes })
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

/**
 * Async snapshot used by the backup Worker: takes a verified VACUUM INTO copy and, unless `compression === 'none'`,
 * streams it through zstd/gzip into `target` (0600 + fsync + atomic rename), removing the uncompressed staging file.
 */
export async function snapshotDatabaseForBackup({ source, target, compression = DEFAULT_BACKUP_COMPRESSION }) {
  assertCompressionSupported(compression)
  if (compression === 'none') return snapshotDatabase({ source, target })
  const rawPartial = `${target}.sqlite.partial`
  const compPartial = `${target}.partial`
  closeSync(openSync(rawPartial, 'wx', 0o600))
  try {
    const db = new DatabaseSync(source, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 10000')
      db.prepare('VACUUM INTO ?').run(rawPartial)
    } finally {
      db.close()
    }
    checkDatabaseFile(rawPartial)
    const userVersion = readSqliteUserVersion(rawPartial)
    const stats = await compressFile(rawPartial, compPartial, compression)
    renameSync(compPartial, target)
    return {
      file: basename(target),
      compression,
      ...stats,
      userVersion,
    }
  } catch (err) {
    rmSync(compPartial, { force: true })
    throw err
  } finally {
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(rawPartial + suffix, { force: true })
  }
}

function makeSyncWorkerFinisher(sab, port) {
  let done = false
  return envelope => {
    if (done) return
    done = true
    try { port.postMessage(envelope) } finally {
      try { port.close() } catch {}
      Atomics.store(sab, 0, 1)
      Atomics.notify(sab, 0)
    }
  }
}

if (!isMainThread) {
  if (workerData?.backupSnapshot) {
    snapshotDatabaseForBackup(workerData.backupSnapshot).then(
      snapshot => parentPort.postMessage(snapshot),
      err => { throw err },
    )
  } else if (workerData?.decompressTask) {
    const { sab, port, ...task } = workerData.decompressTask
    const finish = makeSyncWorkerFinisher(sab, port)
    process.once('uncaughtException', err => finish({ ok: false, error: String(err?.message || err), code: err?.code }))
    decompressFile(task).then(
      result => finish({ ok: true, result }),
      err => finish({ ok: false, error: String(err?.message || err), code: err?.code }),
    )
  } else if (workerData?.readHeaderTask) {
    const { sab, port, path, compression } = workerData.readHeaderTask
    const finish = makeSyncWorkerFinisher(sab, port)
    process.once('uncaughtException', err => finish({ ok: false, error: String(err?.message || err), code: err?.code }))
    readCompressedHeaderStream(path, compression).then(
      header => finish({ ok: true, result: header }),
      err => finish({ ok: false, error: String(err?.message || err), code: err?.code }),
    )
  }
}
