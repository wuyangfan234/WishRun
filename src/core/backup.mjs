// #355 Backups of the two kernel databases, always taken, checked and published as one group:
//
//   <outDir>/<kind>-<UTC stamp>-<random>/   0700
//     kernel.sqlite, infinite-code.sqlite   0600, VACUUM INTO + quick_check + sha256 in a Worker (backup-worker.mjs)
//     manifest.json                         0600, kind, times, app version, size and sha256 of both files
//
// A group is built in <outDir>/.tmp-<name> and renamed into place once both databases are checked, so a directory
// with a group name is always complete. One backup at a time per outDir (.backup.lock): whoever holds the lock knows
// that every .tmp-* directory in there was left behind by a run that is over.
//
// ORDER MATTERS: kernel.sqlite first, infinite-code.sqlite second.
//   - kernel.sqlite holds the results (messages, runs, settlement_outbox) and stamps settlement_outbox.applied_at;
//   - infinite-code.sqlite holds their effect and the receipt (applied_settlements, keyed by run_id), committed in one
//     transaction BEFORE the kernel stamps applied_at (outbox-helpers.mjs stampSettlement).
// With the orchestration snapshot taken last, every run the kernel snapshot calls applied has its receipt and effect
// in the other file; a run settled in between is replayed at boot and recognised by its receipt. The other way round,
// a run settled in between would be stamped applied in one file and be unknown to the other, and boot replay only
// looks at rows with applied_at IS NULL: the result would be gone. test/k355-backup.test.mjs proves both directions.
//
// Backups stay on this machine: nothing here copies them to a NAS or any other place (they contain API keys).
import { randomBytes } from 'node:crypto'
import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, statfsSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { KERNEL_HOME } from '../config.mjs'
import { acquireDataDirLock, isProcessAlive, readLockFile } from '../lock.mjs'
import { BRAND_NAME } from '../shared/brand.mjs'
import { safeRemove } from '../shared/safe-remove.mjs'
import { canonicalPath } from '../shared/temp-registry.mjs'
import { VERSION } from '../shared/version.mjs'
import { syncFile } from './backup-worker.mjs'
import { assertNoPendingRestore } from './restore-marker.mjs'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WORKER_URL = new URL('./backup-worker.mjs', import.meta.url)

/** In backup order (see above). */
export const BACKUP_DATABASES = Object.freeze(['kernel.sqlite', 'infinite-code.sqlite'])
/** daily: the kernel's timer; deploy: before an upgrade; manual: by hand; restore: taken by an in-place restore. */
export const BACKUP_KINDS = Object.freeze(['daily', 'deploy', 'manual', 'restore'])
/** Newest groups kept per kind. A kind only ever evicts its own groups: manual ones never push out a deploy backup. */
export const BACKUP_KEEP = Object.freeze({ daily: 3, deploy: 3, manual: 3, restore: 2 })
export const BACKUP_SETS_DIRNAME = 'db-sets'
export const BACKUP_MANIFEST = 'manifest.json'
export const BACKUP_LOCK = '.backup.lock'
export const BACKUP_TIMEOUT_MS = 30 * MINUTE // per database
// Longer than any run can take. Past it a lock whose pid is alive again belongs to a recycled pid, not to a backup.
export const BACKUP_LOCK_STALE_MS = 2 * HOUR

const STAMPED = '\\d{8}T\\d{9}Z-[0-9a-f]{6}'
const GROUP_NAME = new RegExp(`^(${BACKUP_KINDS.join('|')})-${STAMPED}$`)
const TEMP_NAME = new RegExp(`^\\.tmp-(?:${BACKUP_KINDS.join('|')}|raw)-${STAMPED}$`)
// Every directory this module and an in-place restore make, whatever backup directory they are in: hygiene keeps its
// hands off them. raw: plain copies of databases too damaged for a checked backup; only a person removes those.
export const BACKUP_MANAGED_NAME = new RegExp(`^(?:\\.tmp-)?(?:${BACKUP_KINDS.join('|')}|raw)-${STAMPED}$`)

export const backupEntryName = (kind, at) => `${kind}-${new Date(at).toISOString().replace(/[-:.]/g, '')}-${randomBytes(3).toString('hex')}`

/** <KERNEL_HOME>/backups/db-sets for that home's own data dir, else <dataDir>/backups/db-sets. */
export function defaultBackupDir(dataDir, kernelHome = KERNEL_HOME) {
  const own = canonicalPath(dataDir) === canonicalPath(join(kernelHome, 'data'))
  return join(own ? kernelHome : resolve(dataDir), 'backups', BACKUP_SETS_DIRNAME)
}

const isLink = path => Boolean(lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())

/**
 * defaultBackupDir(), refused when backups/ or db-sets/ is a symbolic link: nobody asked for the place it leads to, it
 * may be a NAS, and the data holds API keys. Whoever wants backups elsewhere names the place (--out-dir).
 */
export function ownBackupDir(dataDir) {
  const dir = defaultBackupDir(dataDir)
  for (const path of [dirname(dir), dir]) {
    if (isLink(path)) throw new Error(`默认备份目录 ${path} 是软链接，已拒绝使用；确实要备份到别处，请用 --out-dir 指定`)
  }
  return dir
}

/**
 * The directory to write to, created 0700 when missing. Our own one is tightened to 0700 if it was wider. A directory
 * the caller named keeps its mode, it may hold other things: the groups inside are 0700, only their names can be seen.
 */
export function openBackupDir(dataDir, outDir) {
  const dir = outDir ?? ownBackupDir(dataDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (outDir === undefined) chmodSync(dir, 0o700)
  return realpathSync(dir)
}

// Makes a rename durable. Not every platform can open a directory; the rename itself stands either way.
export function syncDir(dir) {
  try {
    const fd = openSync(dir, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  } catch {}
}

// ---- lock and leftovers --------------------------------------------------------------------------------------

function lockLiveness(dir, now) {
  const holder = readLockFile(join(dir, BACKUP_LOCK))
  const since = Date.parse(holder?.acquiredAt)
  const expiredPid = now - since > BACKUP_LOCK_STALE_MS ? Number(holder.pid) : 0
  return { holder, isAlive: pid => pid !== expiredPid && isProcessAlive(pid) }
}

/** The lock of a backup directory, or null while another backup holds it. */
export function tryLockBackupDir(dir, now = Date.now()) {
  try {
    return acquireDataDirLock(dir, { filename: BACKUP_LOCK, isAlive: lockLiveness(dir, now).isAlive })
  } catch (err) {
    if (err?.code === 'KERNEL_DATADIR_LOCKED') return null
    throw err
  }
}

const tempNames = dir => readdirSync(dir).filter(name => TEMP_NAME.test(name)).sort()

/**
 * Removes what interrupted backups left in `dir`. While a backup holds the lock nothing is touched, however old it
 * looks; once the holder is gone (or its lock is past BACKUP_LOCK_STALE_MS) every .tmp-* directory is an orphan.
 * A `dir` that is a symbolic link is not looked into: what lies behind it is not ours to remove.
 * Returns { busy, entries: [{ name, ...safeRemove result }] }; a dry run writes nothing, not even the lock.
 */
export async function sweepBackupTemps({ dir, dryRun = false, protect, budget, now = Date.now() } = {}) {
  let names
  try { names = isLink(dir) ? [] : tempNames(dir) } catch { return { busy: false, entries: [] } }
  if (!names.length) return { busy: false, entries: [] }
  let lock = null
  if (dryRun) {
    const { holder, isAlive } = lockLiveness(dir, now)
    if (holder && isAlive(Number(holder.pid))) return { busy: true, entries: names.map(name => ({ name })) }
  } else {
    lock = tryLockBackupDir(dir, now)
    if (!lock) return { busy: true, entries: names.map(name => ({ name })) }
  }
  try {
    const entries = []
    for (const name of names) entries.push({ name, ...await safeRemove(join(dir, name), { root: dir, protect, dryRun, budget, expect: 'dir' }) })
    return { busy: false, entries }
  } finally {
    lock?.release()
  }
}

// ---- groups --------------------------------------------------------------------------------------------------

/** Whether `list` describes exactly the two databases, in order. */
export const describesDatabases = list => Array.isArray(list) && list.length === BACKUP_DATABASES.length
  && list.every((d, i) => d?.name === BACKUP_DATABASES[i] && Number.isSafeInteger(d.bytes) && d.bytes > 0 && /^[0-9a-f]{64}$/.test(d.sha256))

/** The manifest of a group, validated; throws when it is missing or does not describe exactly the two databases. */
export function readBackupManifest(groupDir) {
  const m = JSON.parse(readFileSync(join(groupDir, BACKUP_MANIFEST), 'utf8'))
  const ok = m?.format === 1 && BACKUP_KINDS.includes(m.kind) && Number.isFinite(Date.parse(m.createdAt)) && describesDatabases(m.databases)
  if (!ok) throw new Error(`备份清单不完整或格式不认识：${join(groupDir, BACKUP_MANIFEST)}`)
  return m
}

/** Published groups in `dir`, newest first. Anything without our name and a matching manifest is not a group. */
export function listBackupGroups(dir) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const groups = []
  for (const e of entries) {
    const kind = e.isDirectory() && GROUP_NAME.exec(e.name)?.[1]
    if (!kind) continue
    const path = join(dir, e.name)
    try {
      // Listings are also used on fatal startup. Never follow a redirected manifest or block on a FIFO.
      if (!lstatSync(join(path, BACKUP_MANIFEST)).isFile()) continue
      const manifest = readBackupManifest(path)
      if (manifest.kind === kind) groups.push({ name: e.name, path, kind, createdAt: Date.parse(manifest.createdAt), manifest })
    } catch {}
  }
  return groups.sort((a, b) => b.createdAt - a.createdAt || (a.name < b.name ? 1 : -1))
}

// Under the lock. `current` was just published and always stays, even if the clock was set back since the others.
async function pruneGroups(dir, { kind, keep, current, spare }) {
  const limit = Math.max(1, Math.floor(Number(keep?.[kind])) || BACKUP_KEEP[kind])
  const pruned = []
  const errors = []
  for (const g of listBackupGroups(dir).filter(x => x.kind === kind && x.name !== current).slice(limit - 1)) {
    if (g.path === spare) continue
    // Renamed first: a removal cut short leaves an orphan the next run clears, never half a group.
    const doomed = join(dir, `.tmp-${g.name}`)
    try {
      renameSync(g.path, doomed)
      const r = await safeRemove(doomed, { root: dir, expect: 'dir' })
      if (!r.removed) throw new Error(r.error || r.reason)
      pruned.push(g.name)
    } catch (err) {
      errors.push({ name: g.name, error: String(err?.message || err) })
    }
  }
  return { pruned, errors }
}

// ---- backup --------------------------------------------------------------------------------------------------

// Settles only once the thread is gone, so nothing writes into the temp directory after the caller removes it.
function runSnapshotWorker(task, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, { workerData: { backupSnapshot: task }, execArgv: ['--disable-warning=ExperimentalWarning'] })
    let snapshot = null
    let failure = null
    const stop = reason => { failure ??= reason; void worker.terminate() }
    const onAbort = () => stop(signal.reason)
    const timer = setTimeout(() => stop(new Error(`备份超过 ${Math.round(timeoutMs / 1000)} 秒未完成`)), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.on('message', value => { snapshot = value })
    worker.on('error', err => { failure ??= err })
    worker.on('exit', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (failure) reject(failure)
      else if (!snapshot) reject(new Error(`备份线程异常退出（${code}）`))
      else resolve(snapshot)
    })
  })
}

// A database replaced under a running backup (an in-place restore) is another file under the same name.
const fileId = path => { const s = statSync(path, { bigint: true }); return `${s.dev}:${s.ino}` }
const fileBytes = path => statSync(path, { throwIfNoEntry: false })?.size || 0

function freeBytes(dir) {
  const s = statfsSync(dir)
  return s.bavail * s.bsize
}

/**
 * Take one backup group of the databases in `dataDir` and apply the retention of its kind. The kernel may be running
 * and writing. Rejects without publishing anything when a database is missing or fails its check, another backup is
 * running, the disk is too full, or a restore is unfinished or replaced a database meanwhile (the two snapshots would
 * not belong together). Without `outDir` the group goes to ownBackupDir(). `onDatabase({ name })` is awaited after each
 * database. `spare` is a group path the retention must leave alone (the group an in-place restore is reading).
 */
export async function createBackup({
  dataDir, outDir, kind = 'manual', keep = BACKUP_KEEP, timeoutMs = BACKUP_TIMEOUT_MS,
  signal, onDatabase, spare = '', now = () => Date.now(), free = freeBytes,
} = {}) {
  if (!BACKUP_KINDS.includes(kind)) throw new Error(`未知的备份类别：${kind}（可用：${BACKUP_KINDS.join('、')}）`)
  const sources = BACKUP_DATABASES.map(name => ({ name, path: join(resolve(dataDir), name) }))
  for (const s of sources) {
    if (!statSync(s.path, { throwIfNoEntry: false })?.isFile()) throw new Error(`找不到数据库文件：${s.path}`)
  }
  assertNoPendingRestore(resolve(dataDir))
  const ids = sources.map(s => fileId(s.path))
  const dir = openBackupDir(dataDir, outDir)
  const lock = tryLockBackupDir(dir, now())
  if (!lock) throw new Error(`另一个备份正在进行：${dir}`)
  try {
    for (const name of tempNames(dir)) await safeRemove(join(dir, name), { root: dir, expect: 'dir' })
    // Filling the disk would hurt the live databases, so leave half as much again as the copies can take.
    const needed = Math.ceil(1.5 * sources.reduce((n, s) => n + fileBytes(s.path) + fileBytes(`${s.path}-wal`), 0))
    const available = free(dir)
    if (available < needed) throw new Error(`磁盘空间不足：需要约 ${needed} 字节，可用 ${available} 字节`)

    const startedAt = now()
    const name = backupEntryName(kind, startedAt)
    const temp = join(dir, `.tmp-${name}`)
    const path = join(dir, name)
    let manifest
    mkdirSync(temp, { mode: 0o700 })
    try {
      const databases = []
      for (const s of sources) {
        signal?.throwIfAborted()
        const from = now()
        const snapshot = await runSnapshotWorker({ source: s.path, target: join(temp, s.name) }, { timeoutMs, signal })
        databases.push({ name: s.name, ...snapshot, startedAt: new Date(from).toISOString(), finishedAt: new Date(now()).toISOString() })
        await onDatabase?.({ name: s.name })
      }
      signal?.throwIfAborted()
      if (sources.some((s, i) => fileId(s.path) !== ids[i])) throw new Error('备份期间数据库被替换，两份快照不属于同一组，已放弃')
      manifest = {
        format: 1, kind, createdAt: new Date(startedAt).toISOString(), finishedAt: new Date(now()).toISOString(),
        app: BRAND_NAME, version: VERSION, node: process.versions.node, databases,
      }
      const file = join(temp, BACKUP_MANIFEST)
      writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      syncFile(file)
      syncDir(temp)
      renameSync(temp, path)
      syncDir(dir)
    } catch (err) {
      rmSync(temp, { recursive: true, force: true, maxRetries: 2 })
      throw err
    }
    const { pruned, errors } = await pruneGroups(dir, { kind, keep, current: name, spare })
    return { name, path, kind, manifest, bytes: manifest.databases.reduce((n, d) => n + d.bytes, 0), ms: now() - startedAt, pruned, pruneErrors: errors }
  } finally {
    lock.release()
  }
}

// ---- daily timer --------------------------------------------------------------------------------------------

/**
 * The resident kernel's daily backup. Whether one is due is read from the newest daily group on disk, never from
 * process state: a restart waits startupDelayMs and then backs up only if the last daily group is a day old, so a
 * restart loop cannot turn into a backup loop and missed days are not made up for. The timer checks at least every
 * checkMs (a machine that slept catches up within the hour); a failed backup is logged and tried again after checkMs.
 */
export function createBackupService({
  dataDir, outDir, log, now = () => Date.now(), clock = globalThis, backup = createBackup,
  startupDelayMs = 5 * MINUTE, checkMs = HOUR,
} = {}) {
  const stopping = new AbortController()
  let timer = null
  let started = false
  let pending = null

  function dueIn() {
    const last = listBackupGroups(outDir ?? ownBackupDir(dataDir)).find(g => g.kind === 'daily')
    return last ? DAY - Math.max(0, now() - last.createdAt) : 0
  }

  function schedule(delay) {
    if (stopping.signal.aborted) return
    timer = clock.setTimeout(() => { pending = tick() }, delay)
    timer?.unref?.()
  }

  async function tick() {
    let next = checkMs
    try {
      const wait = dueIn()
      if (wait > 0) {
        next = Math.min(checkMs, wait)
      } else {
        const r = await backup({ dataDir, outDir, kind: 'daily', signal: stopping.signal, now })
        log?.info?.(`[core] daily backup ${r.name}: ${r.bytes}B in ${r.ms}ms, pruned=${r.pruned.length}`)
        if (r.pruneErrors.length) log?.warn?.('[core] old backups not removed', { errors: r.pruneErrors })
      }
    } catch (err) {
      if (!stopping.signal.aborted) log?.warn?.('[core] daily backup failed', { error: String(err?.message || err) })
    }
    schedule(next)
  }

  return {
    outDir: outDir ?? defaultBackupDir(dataDir),
    start() {
      if (started) return
      started = true
      schedule(startupDelayMs)
    },
    /** Final. Resolves once a backup in progress has been cancelled and its temp directory removed. */
    async stop() {
      stopping.abort(new Error('内核正在停止，备份已取消'))
      clock.clearTimeout(timer)
      await pending
    },
  }
}
