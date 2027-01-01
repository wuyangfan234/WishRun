// #355 / #614 Backups of the two kernel databases, always taken, checked and published as one group:
//
//   <outDir>/<kind>-<UTC stamp>-<random>/   0700
//     kernel.sqlite.<zst|gz>, infinite-code.sqlite.<zst|gz>   0600, VACUUM INTO + quick_check + zstd/gzip + sha256 in a Worker
//     manifest.json                                           0600, format 2 (compressed) or legacy format 1 (uncompressed)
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
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync,
  statSync, statfsSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { KERNEL_HOME } from '../config.mjs'
import { acquireDataDirLock, isProcessAlive, readLockFile } from '../lock.mjs'
import { COMMIT_SHA, readReleaseMeta, runningCommit } from '../release-meta.mjs'
import { BRAND_NAME } from '../shared/brand.mjs'
import { safeRemove } from '../shared/safe-remove.mjs'
import { canonicalPath } from '../shared/temp-registry.mjs'
import { VERSION } from '../shared/version.mjs'
import {
  assertCompressionSupported, BACKUP_COMPRESSIONS, COMPRESSION_EXTENSIONS, DEFAULT_BACKUP_COMPRESSION, syncFile, ZSTD_SUPPORTED,
} from './backup-worker.mjs'
import { assertNoPendingRestore } from './restore-marker.mjs'

export { BACKUP_COMPRESSIONS, COMPRESSION_EXTENSIONS, DEFAULT_BACKUP_COMPRESSION, ZSTD_SUPPORTED }

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WORKER_URL = new URL('./backup-worker.mjs', import.meta.url)

/** In backup order (see above). */
export const BACKUP_DATABASES = Object.freeze(['kernel.sqlite', 'infinite-code.sqlite'])
/** daily: the kernel's timer; deploy: before an upgrade; manual: by hand; restore: taken by an in-place restore. */
export const BACKUP_KINDS = Object.freeze(['daily', 'deploy', 'manual', 'restore'])
/** Kinds that share one rolling retention pool (#614). `restore` keeps its own safety pool. */
export const BACKUP_SHARED_KINDS = Object.freeze(['daily', 'deploy', 'manual'])
export const BACKUP_KEEP_ENV = 'INFINITE_CODE_BACKUP_KEEP'
export const BACKUP_KEEP_LIMITS = Object.freeze({ min: 1, max: 100 })
/**
 * Default retention counts (#614):
 *  - `shared`: daily + deploy + manual share one configurable pool (default 5), always pinning the current group
 *    and the newest group from the immediately previous version/commit;
 *  - `restore`: safety backups taken by an in-place restore stay in their own pool (default 2).
 */
export const BACKUP_KEEP = Object.freeze({ shared: 5, restore: 2 })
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
export async function sweepBackupTemps({ dir, dryRun = false, protect, budget, limit = Infinity, now = Date.now() } = {}) {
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
    for (const name of names) {
      if (entries.length >= limit) entries.push({ name, reason: 'batch-limit' })
      else entries.push({ name, ...await safeRemove(join(dir, name), { root: dir, protect, dryRun, budget, expect: 'dir' }) })
    }
    return { busy: false, entries }
  } finally {
    lock?.release()
  }
}

// ---- groups --------------------------------------------------------------------------------------------------

const clampKeep = value => {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n < BACKUP_KEEP_LIMITS.min) return null
  return Math.min(BACKUP_KEEP_LIMITS.max, n)
}

/**
 * Resolves the effective retention limit for `kind`.
 * Precedence: explicit `keep` option (number, `{ shared, restore }`, or legacy `{ [kind]: n }`) > env
 * `INFINITE_CODE_BACKUP_KEEP` (for the shared pool) > `BACKUP_KEEP` defaults (shared: 5, restore: 2).
 */
export function resolveBackupKeep({ kind = 'manual', keep, env = process.env } = {}) {
  const shared = BACKUP_SHARED_KINDS.includes(kind)
  if (typeof keep === 'number') {
    const n = clampKeep(keep)
    if (n !== null) return n
  } else if (keep && typeof keep === 'object') {
    const raw = shared ? (keep.shared ?? keep[kind]) : keep.restore
    if (raw !== undefined) {
      const n = clampKeep(raw)
      if (n !== null) return n
    }
  }
  if (shared) {
    const envRaw = env?.[BACKUP_KEEP_ENV]
    if (envRaw !== undefined && String(envRaw).trim() !== '') {
      const n = clampKeep(envRaw)
      if (n !== null) return n
    }
    return BACKUP_KEEP.shared
  }
  return BACKUP_KEEP.restore
}

/** On-disk file name inside the group directory for a manifest database entry (legacy format 1 or compressed format 2). */
export function backupDatabaseFile(entry) {
  return entry?.compression && entry.compression !== 'none' ? entry.file : entry?.name
}

/** On-disk byte size of a manifest database entry. */
export function backupEntryBytes(entry) {
  return entry?.compression && entry.compression !== 'none' ? entry.compressedBytes : entry?.bytes
}

/** On-disk sha256 of a manifest database entry. */
export function backupEntrySha256(entry) {
  return entry?.compression && entry.compression !== 'none' ? entry.compressedSha256 : entry?.sha256
}

function installedReleaseInfo(kernelHome) {
  try {
    const releases = join(kernelHome, 'releases')
    const target = readlinkSync(join(releases, 'current'))
    if (!COMMIT_SHA.test(target)) return null
    const dir = join(releases, target)
    if (readReleaseMeta(dir)?.commitSha !== target) return null
    let version = ''
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (typeof pkg?.version === 'string' && pkg.version.trim()) version = pkg.version.trim()
    } catch {}
    return { commit: target, version }
  } catch {
    return null
  }
}

/**
 * Resolves the commit SHA of the running release for `dataDir`: prefers this process's own release metadata
 * (`runningCommit()`), and when invoked from a checkout against `<kernelHome>/data` falls back to
 * `<kernelHome>/releases/current` if it points to a complete release.
 */
export function resolveBackupCommit(dataDir, { kernelHome = KERNEL_HOME, env = process.env } = {}) {
  const active = runningCommit(undefined, env)
  if (active) return active
  const home = env?.INFINITE_CODE_HOME || kernelHome
  if (home && canonicalPath(dataDir) === canonicalPath(join(home, 'data'))) {
    return installedReleaseInfo(home)?.commit ?? null
  }
  return null
}

/**
 * Resolves the version & commit identity to stamp on a new backup manifest.
 * Explicit caller values win; when `commit` falls back to `<home>/releases/current` and `version` was not passed
 * explicitly, prefer that installed release's `package.json` version (if present) over the checkout's `VERSION`.
 */
function resolveBackupStamp(dataDir, { version, commit, kernelHome = KERNEL_HOME, env = process.env } = {}) {
  const explicitVersion = version !== undefined
  const explicitCommit = commit !== undefined
  if (explicitCommit) {
    const raw = typeof commit === 'string' ? commit.trim() : ''
    return { version: explicitVersion ? version : VERSION, commit: raw }
  }
  const active = runningCommit(undefined, env)
  if (active) return { version: explicitVersion ? version : VERSION, commit: active }
  const home = env?.INFINITE_CODE_HOME || kernelHome
  if (home && canonicalPath(dataDir) === canonicalPath(join(home, 'data'))) {
    const installed = installedReleaseInfo(home)
    if (installed) {
      return {
        version: explicitVersion ? version : (installed.version || VERSION),
        commit: installed.commit,
      }
    }
  }
  return { version: explicitVersion ? version : VERSION, commit: '' }
}

/**
 * Single canonical version identity of a backup manifest:
 *  - `{ kind: 'commit', value, key: 'commit:<sha>', commit, version }` when a trusted 40/64-hex commit SHA is present;
 *  - `{ kind: 'version', value, key: 'version:<ver>', commit: '', version }` when commit is absent/untrusted;
 *  - `{ kind: 'unknown', value: '', key: '', commit: '', version: '' }` when neither is usable.
 */
export function backupVersionIdentity(manifest) {
  const rawCommit = typeof manifest?.commit === 'string' ? manifest.commit.trim().toLowerCase() : ''
  const commit = COMMIT_SHA.test(rawCommit) ? rawCommit : ''
  const version = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
  if (commit) return { kind: 'commit', value: commit, key: `commit:${commit}`, commit, version }
  if (version) return { kind: 'version', value: version, key: `version:${version}`, commit: '', version }
  return { kind: 'unknown', value: '', key: '', commit: '', version: '' }
}

/**
 * Unified version comparison shared across all backup retention and previous-version protection paths:
 *  1. When BOTH manifests carry a trusted commit SHA, compare commit SHAs ONLY (the same commit is never split into
 *     two versions just because a checkout CLI stamped a different semver string).
 *  2. Otherwise (at least one side lacks a trusted commit), fall back to comparing `version` strings.
 */
export function isDifferentBackupVersion(a, b) {
  const idA = a && typeof a === 'object' && 'kind' in a && 'key' in a ? a : backupVersionIdentity(a)
  const idB = b && typeof b === 'object' && 'kind' in b && 'key' in b ? b : backupVersionIdentity(b)
  if (idA.kind === 'commit' && idB.kind === 'commit') return idA.value !== idB.value
  if (idA.version && idB.version) return idA.version !== idB.version
  return false
}

/**
 * Picks the single "previous version" rollback group to pin in the shared pool (newest-first `pool`), using
 * `backupVersionIdentity` and `isDifferentBackupVersion` as the sole version-identity contract:
 *  - When `currentGroup` has a trusted commit SHA, anchor directly on its identity.
 *  - When `currentGroup` lacks a trusted commit SHA, inherit the active commit from the newest same-semver group that
 *    carries one so an earlier commit on the same semver stays protected; if only one confirmed commit exists on that
 *    semver (no older version behind it), conservatively pin that group as the rollback point.
 */
export function selectPreviousVersionGroup(pool, currentGroup) {
  if (!currentGroup) return null
  const currentId = backupVersionIdentity(currentGroup.manifest)
  let anchor = currentId
  let inferredFrom = null
  if (currentId.kind === 'version') {
    inferredFrom = pool.find(g => {
      if (g.name === currentGroup.name) return false
      const gId = backupVersionIdentity(g.manifest)
      return gId.kind === 'commit' && gId.version === currentId.version
    }) ?? null
    if (inferredFrom) anchor = backupVersionIdentity(inferredFrom.manifest)
  }
  const previous = pool.find(g => g.name !== currentGroup.name && isDifferentBackupVersion(anchor, g.manifest))
  if (previous) return previous
  return inferredFrom
}

/** Whether `list` describes exactly the two uncompressed databases, in order (also used by restore-in-progress.json). */
export const describesDatabases = list => Array.isArray(list) && list.length === BACKUP_DATABASES.length
  && list.every((d, i) => d?.name === BACKUP_DATABASES[i] && Number.isSafeInteger(d.bytes) && d.bytes > 0 && /^[0-9a-f]{64}$/.test(d.sha256))

function describesCompressedDatabases(list, compression) {
  const ext = COMPRESSION_EXTENSIONS[compression]
  if (!ext) return false
  return list.every(d => d.compression === compression
    && d.file === d.name + ext
    && Number.isSafeInteger(d.compressedBytes) && d.compressedBytes > 0
    && /^[0-9a-f]{64}$/.test(d.compressedSha256)
    && (d.userVersion === undefined || (Number.isInteger(d.userVersion) && d.userVersion >= 0)))
}

function describesLegacyDatabases(list) {
  return list.every(d => (d.compression === undefined || d.compression === 'none')
    && (d.file === undefined || d.file === d.name))
}

/** The manifest of a group, validated; throws when it is missing or does not describe exactly the two databases. */
export function readBackupManifest(groupDir) {
  const m = JSON.parse(readFileSync(join(groupDir, BACKUP_MANIFEST), 'utf8'))
  const base = BACKUP_KINDS.includes(m?.kind) && Number.isFinite(Date.parse(m?.createdAt)) && describesDatabases(m?.databases)
  const legacyOk = m?.format === 1 && (m.compression === undefined || m.compression === 'none') && describesLegacyDatabases(m.databases)
  const compressedOk = m?.format === 2 && (m.compression === 'gzip' || m.compression === 'zstd') && describesCompressedDatabases(m.databases, m.compression)
  if (!base || (!legacyOk && !compressedOk)) throw new Error(`备份清单不完整或格式不认识：${join(groupDir, BACKUP_MANIFEST)}`)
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

// Under the lock.
// - `daily`, `deploy` and `manual` share one configurable pool (default 5), pinning `current` (even on a clock step
//   back) AND the newest group from the immediately previous version/commit so an upgrade rollback target is never
//   pushed out by subsequent backups of the current version.
// - `restore` keeps its own pool (default 2) and never evicts or gets evicted by the shared pool.
// - `spare` (a group currently being restored) is never deleted and does not consume a quota slot.
async function pruneGroups(dir, { kind, keep, current, spare, env }) {
  const limit = resolveBackupKeep({ kind, keep, env })
  const shared = BACKUP_SHARED_KINDS.includes(kind)
  const pool = listBackupGroups(dir).filter(x => (shared ? BACKUP_SHARED_KINDS.includes(x.kind) : x.kind === kind))
  const pinned = new Set([current])
  if (shared) {
    const currentGroup = pool.find(g => g.name === current)
    const previousVersion = selectPreviousVersionGroup(pool, currentGroup)
    if (previousVersion) pinned.add(previousVersion.name)
  }
  const kept = new Set(pinned)
  for (const g of pool) {
    if (g.path === spare) continue
    if (kept.size >= limit) break
    kept.add(g.name)
  }
  const pruned = []
  const errors = []
  for (const g of pool) {
    if (kept.has(g.name) || g.path === spare) continue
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
 * Take one backup group of the databases in `dataDir` and apply the retention rules. The kernel may be running
 * and writing. Rejects without publishing anything when a database is missing or fails its check, another backup is
 * running, the disk is too full, or a restore is unfinished or replaced a database meanwhile (the two snapshots would
 * not belong together). Without `outDir` the group goes to ownBackupDir(). `onDatabase({ name })` is awaited after each
 * database. `spare` is a group path the retention must leave alone (the group an in-place restore is reading).
 */
export async function createBackup({
  dataDir, outDir, kind = 'manual', keep, compression = DEFAULT_BACKUP_COMPRESSION,
  version, commit, env = process.env, timeoutMs = BACKUP_TIMEOUT_MS,
  signal, onDatabase, spare = '', now = () => Date.now(), free = freeBytes,
} = {}) {
  if (!BACKUP_KINDS.includes(kind)) throw new Error(`未知的备份类别：${kind}（可用：${BACKUP_KINDS.join('、')}）`)
  assertCompressionSupported(compression)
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
    const ext = COMPRESSION_EXTENSIONS[compression]
    let manifest
    mkdirSync(temp, { mode: 0o700 })
    try {
      const databases = []
      for (const s of sources) {
        signal?.throwIfAborted()
        const from = now()
        const snapshot = await runSnapshotWorker({ source: s.path, target: join(temp, s.name + ext), compression }, { timeoutMs, signal })
        databases.push({ name: s.name, ...snapshot, startedAt: new Date(from).toISOString(), finishedAt: new Date(now()).toISOString() })
        await onDatabase?.({ name: s.name })
      }
      signal?.throwIfAborted()
      if (sources.some((s, i) => fileId(s.path) !== ids[i])) throw new Error('备份期间数据库被替换，两份快照不属于同一组，已放弃')
      const stamp = resolveBackupStamp(dataDir, { version, commit, env })
      manifest = {
        format: compression === 'none' ? 1 : 2,
        ...(compression !== 'none' ? { compression } : {}),
        kind,
        createdAt: new Date(startedAt).toISOString(),
        finishedAt: new Date(now()).toISOString(),
        app: BRAND_NAME,
        version: stamp.version,
        ...(stamp.commit ? { commit: stamp.commit } : {}),
        node: process.versions.node,
        databases,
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
    const { pruned, errors } = await pruneGroups(dir, { kind, keep, current: name, spare, env })
    const bytes = manifest.databases.reduce((n, d) => n + backupEntryBytes(d), 0)
    const rawBytes = manifest.databases.reduce((n, d) => n + d.bytes, 0)
    return { name, path, kind, compression, manifest, bytes, rawBytes, ms: now() - startedAt, pruned, pruneErrors: errors }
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
  dataDir, outDir, keep, log, now = () => Date.now(), clock = globalThis, backup = createBackup,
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
        const r = await backup({ dataDir, outDir, kind: 'daily', ...(keep !== undefined ? { keep } : {}), signal: stopping.signal, now })
        const rawNote = r.rawBytes && r.rawBytes !== r.bytes ? ` (raw ${r.rawBytes}B)` : ''
        log?.info?.(`[core] daily backup ${r.name}: ${r.bytes}B${rawNote} in ${r.ms}ms, pruned=${r.pruned.length}`)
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
