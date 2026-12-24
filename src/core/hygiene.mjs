// #150 software hygiene: one sweep for the regenerable artifacts WishRun leaves behind, run at startup, in the
// daily maintenance tick and on demand (run-hygiene-sweep), plus a per-card cleanup when a card reaches a terminal
// state. Inventory, ownership rules and defaults: docs/hygiene.md.
//
// Temp dirs, registry entries, backups, empty worktree dirs (and, in the render helper, Chromium singleton dirs) are
// removed through safeRemove() (src/shared/safe-remove.mjs): the target must be a direct, non-symlink child of the
// root being swept (after resolving real paths), must neither contain nor lie inside a protected path (data dir,
// repositories, workspace, attachments, ~/.hermes …), and must pass its category's ownership + age + liveness checks
// first. Two removals have their own path: kernel logs (log-retention.mjs renames / unlinks only regular *.jsonl /
// *.jsonl.1 files directly in the log dir — directory entries that are links or dirs are never touched) and orphan
// worktrees (`git worktree remove` of their own repository through removeWorktree with allowedRoot = worktreesRoot,
// only for a clean worktree, branch kept). safeRemove is the general-purpose primitive; these two are the only
// exceptions. Whatever cannot be established — ownership, a lock's content, a directory listing, a scan cut short by
// its cap, whether a registered path is really gone — is skipped and reported, never treated as "free to delete". A failure is recorded and never
// thrown: hygiene must not block a card transition or the maintenance tick.
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { BACKUP_LOCK, BACKUP_MANAGED_NAME, BACKUP_SETS_DIRNAME, sweepBackupTemps } from './backup.mjs'
import { gitExec, isBootstrapSymlinkEntry, removeWorktree } from './git-engine.mjs'
import { DEFAULT_LOG_ROTATE_BYTES, logHygiene } from './log-retention.mjs'
import { canonicalPathProblem, makeProtection, pathBytes, protectedReason, safeRemove, within } from '../shared/safe-remove.mjs'
import {
  CHROME_SINGLETON_NAME, EXCLUDED_TEMP_NAME, OWNED_TEMP_NAME, TEMP_FAMILY_PREFIX, TEMP_REGISTRY_DIRNAME, canonicalPath,
  entryHolders, holderAlive, inspectTempRegistry, isProcessAlive, nameAllowedForKind, processGroupAlive,
} from '../shared/temp-registry.mjs'

export { makeProtection, pathBytes, protectedReason, safeRemove }

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const MB = 1024 * 1024
export const HYGIENE_CONFIG_KV = 'hygiene.config'
export const HYGIENE_LAST_KV = 'hygiene.last'
export const HYGIENE_CARDS_KV = 'hygiene.cards'
const LIST_CAP = 20 // items kept per list in the persisted report
// Directory scans that decide "old" / "no live kernel": past the cap the answer is unknown, so the dir is skipped.
export const MTIME_SCAN_CAP = 1000
export const LOCK_SCAN_CAP = 200

export const DEFAULT_HYGIENE_CONFIG = Object.freeze({
  // true: automatic sweeps (startup / daily / card terminal) only report. A manual run-hygiene-sweep is a dry run
  // unless it passes dryRun:false.
  dryRun: false,
  tempMinAgeHours: 24, // unregistered owned-looking temp dirs: reported as manual cleanup candidates after this long untouched (never removed)
  registeredMinAgeMinutes: 10, // registered temp dirs whose producer pid is gone
  logMaxTotalMB: 256, // hard cap for *.jsonl + *.jsonl.1 in the kernel log dir (rotated generations go first)
  backupKeep: 3, // newest backups of each kind always kept (at least 1)
  backupRetentionDays: 0, // 0 = follow settings.retentionDays
  orphanWorktreeMinAgeHours: 24, // unreferenced worktree dirs: untouched for this long
})
const LIMITS = Object.freeze({
  tempMinAgeHours: [1, 24 * 365],
  registeredMinAgeMinutes: [1, 7 * 24 * 60],
  logMaxTotalMB: [16, 1024 * 1024],
  backupKeep: [1, 100],
  backupRetentionDays: [0, 3650],
  orphanWorktreeMinAgeHours: [1, 24 * 365],
})

/** Validated config: unknown keys dropped, numbers rounded and clamped, `base` supplies what `raw` omits. */
export function normalizeHygieneConfig(raw = {}, base = DEFAULT_HYGIENE_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const out = { ...DEFAULT_HYGIENE_CONFIG }
  for (const k of Object.keys(out)) if (base && base[k] !== undefined) out[k] = base[k]
  if (src.dryRun !== undefined) out.dryRun = src.dryRun === true
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (src[k] === undefined || src[k] === null || src[k] === '') continue
    const n = Math.round(Number(src[k]))
    if (Number.isFinite(n)) out[k] = Math.min(hi, Math.max(lo, n))
  }
  return out
}

/**
 * Which roots beyond its own data dir a kernel process sweeps (null = none, no startup sweep).
 * One-shot (--rpc), engine-less and node --test kernels: none. The per-user system temp roots only for the kernel on
 * the canonical default data dir (<home>/.infinite-code/data) or with the explicit opt-in
 * INFINITE_CODE_HYGIENE_SYSTEM_TEMP=1 (=0 turns it off even there): a hand-started instance on its own
 * INFINITE_CODE_HOME never sweeps the host's temp dirs. <kernelHome>/backups when the data dir is that home's.
 */
export function hygieneLayout({
  dataDir, kernelHome, isRpcMode = false, noEngine = false, env = process.env, home = homedir(),
  systemRoots = () => [], platform = process.platform,
} = {}) {
  if (isRpcMode || noEngine || env.NODE_TEST_CONTEXT) return null
  const data = canonicalPath(dataDir)
  const canonicalDefault = data === canonicalPath(join(home, '.infinite-code', 'data'))
  const optIn = String(env.INFINITE_CODE_HYGIENE_SYSTEM_TEMP ?? '').trim()
  const systemTemp = optIn === '1' || (optIn !== '0' && canonicalDefault)
  const ownHome = Boolean(kernelHome) && data === canonicalPath(join(kernelHome, 'data'))
  if (!systemTemp && !ownHome) return null
  return {
    tempRoots: systemTemp ? systemRoots() : [],
    reportRoots: systemTemp && platform !== 'win32' ? ['/tmp'] : [],
    backupDirs: ownHome ? [join(kernelHome, 'backups')] : [],
    startupDelayMs: 60_000,
  }
}

// ---- scans (fail-closed) -------------------------------------------------------------------------------------

// 'present', 'gone' (ENOENT only) or 'stat-failed' (permission / IO / anything else: not known to be gone, so a
// registry entry naming it is kept and the path is reported, never dropped).
async function pathState(p) {
  try {
    await lstat(p)
    return 'present'
  } catch (err) {
    return err?.code === 'ENOENT' ? 'gone' : 'stat-failed'
  }
}

/** Newest mtime of `dir` and its top-level entries: { at } or { unknown: reason } (unreadable, over the cap). */
async function newestMtime(dir, cap = MTIME_SCAN_CAP) {
  let newest
  try { newest = (await lstat(dir)).mtimeMs } catch { return { unknown: 'scan-failed' } }
  let names
  try { names = await readdir(dir) } catch { return { unknown: 'scan-failed' } }
  if (names.length > cap) return { unknown: 'scan-truncated' }
  for (const n of names) {
    try { newest = Math.max(newest, (await lstat(join(dir, n))).mtimeMs) } catch (err) {
      if (err?.code !== 'ENOENT') return { unknown: 'scan-failed' }
    }
  }
  return { at: newest }
}

/**
 * Whether a kernel (test, script or dev instance) may be using `dir` as its data dir: <dir>/kernel.lock or
 * <dir>/<sub>/kernel.lock. '' only when every lock that exists was read and names a dead pid; otherwise the reason:
 * live-kernel, lock-unreadable (any read / parse error but ENOENT, or no positive integer pid in it), scan-failed,
 * scan-truncated (> cap subdirs).
 */
async function kernelLockState(dir, isAlive, cap = LOCK_SCAN_CAP) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch (err) { return err?.code === 'ENOENT' ? '' : 'scan-failed' }
  const subdirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort()
  if (subdirs.length > cap) return 'scan-truncated'
  for (const f of [join(dir, 'kernel.lock'), ...subdirs.map(n => join(dir, n, 'kernel.lock'))]) {
    let raw
    try { raw = await readFile(f, 'utf8') } catch (err) {
      if (err?.code === 'ENOENT') continue
      return 'lock-unreadable'
    }
    let lock
    try { lock = JSON.parse(raw) } catch { return 'lock-unreadable' }
    // A lock that parses but names no usable pid ({}, a string, 0, -1, 1.5 …) is as unknown as a torn one.
    const pid = lock?.pid
    if (!(typeof pid === 'number' && Number.isInteger(pid) && pid > 0)) return 'lock-unreadable'
    if (isAlive(pid)) return 'live-kernel'
  }
  return ''
}

async function uniqueReal(list) {
  const out = []
  for (const p of list || []) {
    if (!p) continue
    try {
      const r = await realpath(p)
      if (!out.includes(r)) out.push(r)
    } catch {}
  }
  return out
}

// A registry entry is removed like anything else: a regular file directly inside the (already checked) registry dir.
// true only for a confirmed removal (or an entry already gone); a failure is recorded as an error of its own — the
// entry stays, and whatever was reported for its target stands. `registry.dropped` counts confirmed drops only.
async function dropEntry(res, item, file, registryDir) {
  const r = await safeRemove(file, { root: registryDir, expect: 'file' })
  if (r.removed || r.reason === 'gone') return true
  res.errors.push({ ...item, entry: basename(file), reason: 'entry-remove-failed', error: r.error || r.reason })
  return false
}

function tally(res, item, r) {
  const row = { ...item, bytes: r.bytes || 0, ...(r.approx ? { approx: true } : {}) }
  if (r.removed) {
    res.removed.push(row)
    res.bytesFreed += r.bytes || 0
  } else if (r.wouldRemove) {
    res.wouldRemove.push(row)
    res.bytesWouldFree += r.bytes || 0
  } else if (r.reason === 'remove-failed') {
    res.errors.push({ ...item, reason: r.reason, error: r.error })
  } else {
    res.skipped.push({ ...item, reason: r.reason })
  }
}

const newResult = extra => ({ removed: [], wouldRemove: [], skipped: [], errors: [], bytesFreed: 0, bytesWouldFree: 0, ...extra })

function activeSets(active) {
  return {
    todoIds: new Set([...(active?.todoIds || [])].filter(Boolean).map(String)),
    worktrees: new Set([...(active?.worktrees || [])].filter(Boolean).map(p => canonicalPath(p))),
  }
}
const claimsActiveCard = (entry, act) =>
  Boolean((entry.todoId && act.todoIds.has(entry.todoId)) || (entry.worktree && act.worktrees.has(entry.worktree)))

// The checks every registered dir passes before removal (sweep and card cleanup alike). '' = may be removed.
// Liveness covers every holder of the entry (temp-registry.mjs): the producer, a browser it launched into the dir
// (with its process group), a kernel started on it — the dir stays while any of them runs.
async function registeredBlock(entry, name, { act, isAlive, isGroupAlive }) {
  if (!nameAllowedForKind(entry.kind, name)) return 'name-not-allowed'
  if (claimsActiveCard(entry, act)) return 'card-active'
  if (entryHolders(entry).some(h => holderAlive(h, { isAlive, isGroupAlive }))) return 'active-pid'
  return ''
}

// ---- temp roots ----------------------------------------------------------------------------------------------

/**
 * Sweep the system temp roots:
 *  0. the registry of a root must be a real directory of this user; otherwise nothing in that root is touched;
 *  1. registered dirs (src/shared/temp-registry.mjs): removed once no holder runs (any holder pid, or any process of
 *     a group holder), the entry is older than registeredMinAgeMs and no active card (`active.todoIds` /
 *     `active.worktrees`) claims it; entries whose path is gone (ENOENT) are dropped, a path whose lstat fails
 *     otherwise is skipped as stat-failed with its entry kept. Invalid / foreign records are only reported, and the
 *     path they name is reported as unconfirmed-claim;
 *  2. nothing else is ever removed. A name proves nothing about ownership (a user repository or notes can carry an
 *     mkdtemp-shaped name too), so an unregistered entry whose name looks like ours (OWNED_TEMP_NAME) is only
 *     reported under report.unconfirmedName — how many, how many untouched at their top level for minAgeMs (manual
 *     cleanup candidates), the first names — however old it is. Chromium singleton dirs and other `ic-*` /
 *     `infinite-code-*` / `wishrun-*` names (hand-made scratch) are only counted. `reportRoots` (e.g. /tmp on macOS)
 *     are counted, never swept.
 * A registered dir with a live / unreadable kernel.lock or an incomplete scan is skipped; render lock namespaces
 * (#143) are never touched.
 */
export async function sweepTemp({
  roots = [], reportRoots = [], now = Date.now(), minAgeMs = DAY, registeredMinAgeMs = 10 * 60 * 1000, protect,
  dryRun = false, isAlive = isProcessAlive, isGroupAlive = processGroupAlive, budget = { entries: 200_000 }, active = null,
} = {}) {
  const res = newResult({
    dryRun, roots: [],
    registry: { dropped: 0, wouldDrop: 0, invalid: [], invalidCount: 0, unsafe: [] },
    report: { chromeSingleton: 0, manualScratch: 0, manualNames: [], unconfirmedName: { count: 0, stale: 0, names: [] } },
  })
  const act = activeSets(active)
  const manual = name => {
    res.report.manualScratch += 1
    if (res.report.manualNames.length < LIST_CAP) res.report.manualNames.push(name)
  }
  // An mkdtemp-shaped name without a registry record: reported only, never removed (see 2. above).
  const unconfirmedName = async (name, p) => {
    const u = res.report.unconfirmedName
    u.count += 1
    if (u.names.length < LIST_CAP) u.names.push(name)
    let st
    try { st = await lstat(p) } catch { return }
    const age = st.isDirectory() ? await newestMtime(p) : { at: st.mtimeMs }
    if (!age.unknown && now - age.at >= minAgeMs) u.stale += 1
  }
  const realRoots = await uniqueReal(roots)
  for (const root of realRoots) {
    res.roots.push(root)
    const reg = inspectTempRegistry(root)
    if (reg.state === 'unsafe' || reg.state === 'unreadable') {
      // Fail closed: without a trustworthy registry none of its claims can be acted on; nothing in this root is removed.
      res.registry.unsafe.push({ root, state: reg.state, reason: reg.reason })
      res.skipped.push({ root, name: TEMP_REGISTRY_DIRNAME, kind: 'registry', rule: 'registry', reason: `registry-${reg.state}` })
      continue
    }
    const claimed = new Set()
    const unconfirmed = new Set()
    for (const { file, entry, valid, reason, claim } of reg.entries) {
      if (!valid) {
        if (claim) unconfirmed.add(claim)
        res.registry.invalidCount += 1
        if (res.registry.invalid.length < LIST_CAP) res.registry.invalid.push({ name: basename(file), reason })
        continue
      }
      claimed.add(entry.path)
      const item = { root, name: basename(entry.path), kind: entry.kind, rule: 'registered' }
      const state = await pathState(entry.path)
      if (state === 'gone') {
        if (dryRun) res.registry.wouldDrop += 1
        else if (await dropEntry(res, item, file, reg.dir)) res.registry.dropped += 1
        continue
      }
      if (state !== 'present') { res.skipped.push({ ...item, reason: state }); continue }
      const block = await registeredBlock(entry, item.name, { act, isAlive, isGroupAlive })
        || (now - Number(entry.createdAt || 0) < registeredMinAgeMs ? 'fresh' : '')
        || await kernelLockState(entry.path, isAlive)
      if (block) { res.skipped.push({ ...item, reason: block }); continue }
      const r = await safeRemove(entry.path, { root, protect, dryRun, expect: 'dir', budget })
      tally(res, item, r)
      if ((r.removed || r.reason === 'gone') && !dryRun) await dropEntry(res, item, file, reg.dir)
    }
    let names = []
    try { names = await readdir(root) } catch (err) {
      res.errors.push({ root, reason: 'readdir-failed', error: String(err?.code || err?.message || err) })
      continue
    }
    for (const name of names.sort()) {
      if (name === TEMP_REGISTRY_DIRNAME || EXCLUDED_TEMP_NAME.test(name)) continue
      const p = join(root, name)
      if (claimed.has(p)) continue
      if (unconfirmed.has(p)) {
        res.skipped.push({ root, name, kind: 'claimed', rule: 'name', reason: 'unconfirmed-claim' })
        continue
      }
      if (CHROME_SINGLETON_NAME.test(name)) { res.report.chromeSingleton += 1; continue }
      if (OWNED_TEMP_NAME.test(name)) { await unconfirmedName(name, p); continue }
      if (TEMP_FAMILY_PREFIX.test(name)) manual(name)
    }
  }
  for (const root of await uniqueReal(reportRoots)) {
    if (realRoots.includes(root)) continue
    let names = []
    try { names = await readdir(root) } catch { continue }
    for (const name of names.sort()) if (TEMP_FAMILY_PREFIX.test(name) && !EXCLUDED_TEMP_NAME.test(name)) manual(name)
  }
  return res
}

/**
 * Per-card cleanup: registered temp dirs whose producer ran in the card's worktree (or named the card) and none of
 * whose holders runs any more. No age threshold — the card has reached a terminal state; a live holder (the test
 * process, a browser that outlived it, a kernel) keeps its dir, and so does a claim that another, still active card
 * shares (`active`).
 */
export async function cleanupCardTemp({
  roots = [], worktree = '', todoId = '', protect, dryRun = false, isAlive = isProcessAlive, isGroupAlive = processGroupAlive,
  budget = { entries: 100_000 }, active = null,
} = {}) {
  const res = newResult({ dryRun, registry: { dropped: 0, wouldDrop: 0, unsafe: [] } })
  const wt = worktree ? canonicalPath(worktree) : ''
  if (!wt && !todoId) return res
  const act = activeSets(active)
  for (const root of await uniqueReal(roots)) {
    const reg = inspectTempRegistry(root)
    if (reg.state === 'unsafe' || reg.state === 'unreadable') {
      res.registry.unsafe.push({ root, state: reg.state, reason: reg.reason })
      continue
    }
    for (const { file, entry, valid } of reg.entries) {
      if (!valid) continue
      const match = (todoId && entry.todoId === todoId) || (wt && entry.worktree === wt)
      if (!match) continue
      const item = { root, name: basename(entry.path), kind: entry.kind, rule: 'card' }
      const state = await pathState(entry.path)
      if (state === 'gone') {
        if (dryRun) res.registry.wouldDrop += 1
        else if (await dropEntry(res, item, file, reg.dir)) res.registry.dropped += 1
        continue
      }
      if (state !== 'present') { res.skipped.push({ ...item, reason: state }); continue }
      const block = await registeredBlock(entry, item.name, { act, isAlive, isGroupAlive }) || await kernelLockState(entry.path, isAlive)
      if (block) { res.skipped.push({ ...item, reason: block }); continue }
      const r = await safeRemove(entry.path, { root, protect, dryRun, expect: 'dir', budget })
      tally(res, item, r)
      if ((r.removed || r.reason === 'gone') && !dryRun) await dropEntry(res, item, file, reg.dir)
    }
  }
  return res
}

// ---- backups -------------------------------------------------------------------------------------------------

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1')
const COMPANION = /-(?:wal|shm|journal)$/
const TRIM_BACKUP = /^trim-\d+\.jsonl$/

async function isSqliteFile(p) {
  let fh
  try {
    fh = await open(p, 'r')
    const buf = Buffer.alloc(16)
    const { bytesRead } = await fh.read(buf, 0, 16, 0)
    return bytesRead === 16 && buf.equals(SQLITE_MAGIC)
  } catch {
    return false
  } finally {
    await fh?.close().catch(() => {})
  }
}

// #363 Resolve aliases above backups/ (e.g. /var on macOS), but never adopt a link target as the backup root.
async function backupRoot(path, res) {
  const item = { dir: dirname(path), name: basename(path), kind: 'backup-dir' }
  try {
    const dir = join(await realpath(item.dir), item.name)
    const st = await lstat(dir)
    if (st.isDirectory()) return dir
    tally(res, item, { reason: st.isSymbolicLink() ? 'symlink' : 'not-directory' })
  } catch (err) {
    if (err?.code !== 'ENOENT') tally(res, item, { reason: 'stat-failed' })
  }
}

// Dirents describe the listing, not necessarily the path at the time we enter it or read a header.
async function checkBackupPath(res, path, kind) {
  const reason = await canonicalPathProblem(path)
  if (!reason) return true
  tally(res, { dir: dirname(path), name: basename(path), kind }, { reason })
  return false
}

// The lock owner reads the lock and can unlink a stale one. Only a missing or regular lock file is safe here.
async function backupLockProblem(dir) {
  try {
    const lock = await lstat(join(dir, BACKUP_LOCK))
    if (lock.isSymbolicLink()) return 'symlink'
    return lock.isFile() ? '' : 'lock-unreadable'
  } catch (err) {
    return err?.code === 'ENOENT' ? '' : 'lock-unreadable'
  }
}

/**
 * Backup retention for the kernel's backup dirs. Recognised (ownership by content, not by name):
 *  - SQLite snapshot files (16-byte SQLite header) together with their -wal / -shm / -journal companions;
 *  - snapshot directories holding only such files;
 *  - trim-<ts>.jsonl written by trim-storage;
 *  - -wal / -shm / -journal companions whose snapshot is gone.
 * Per kind the newest `keep` groups always stay; older groups go once older than retentionDays. Anything else
 * (plists, notes, unknown dirs) is listed as unknown and never removed.
 *
 * #355 What src/core/backup.mjs and an in-place restore make (db-sets/, and groups and raw-* copies wherever they are)
 * is theirs to keep or drop: counted as managed, never aged out here. Only the .tmp-* directories of interrupted
 * backups are removed, only while no backup holds the lock of their directory.
 *
 * A linked backup root is skipped as a whole. Links inside a real root (including db-sets/) stay unknown.
 */
export async function pruneBackups({ dirs = [], keep = 3, retentionDays = 30, now = Date.now(), dryRun = false, protect, budget = { entries: 50_000 } } = {}) {
  const keepN = Math.max(1, Math.floor(Number(keep) || 1))
  const cutoff = now - Math.max(1, Number(retentionDays) || 30) * DAY
  const res = newResult({ dryRun, keep: keepN, retentionDays: Math.max(1, Number(retentionDays) || 30), dirs: [], kept: 0, managed: 0, unknown: [] })
  const backupProtection = { ...protect, requireCanonical: true }
  for (const path of new Set(dirs.filter(Boolean).map(d => resolve(d)))) {
    const dir = await backupRoot(path, res)
    if (!dir || res.dirs.includes(dir) || !await checkBackupPath(res, dir, 'backup-dir')) continue
    res.dirs.push(dir)
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch {
      tally(res, { dir: dirname(dir), name: basename(dir), kind: 'backup-dir' }, { reason: 'scan-failed' })
      continue
    }
    const files = new Set(entries.filter(e => e.isFile()).map(e => e.name))
    const links = new Set()
    const tempDirs = [dir]
    const claimed = new Set()
    const groups = []
    for (const e of entries) {
      if (e.isSymbolicLink()) {
        links.add(e.name)
        tally(res, { dir, name: e.name, kind: 'backup-entry' }, { reason: 'symlink' })
        continue
      }
      if (e.isDirectory()) {
        if (e.name === BACKUP_SETS_DIRNAME) tempDirs.push(join(dir, e.name))
        else if (!BACKUP_MANAGED_NAME.test(e.name)) continue
      } else if (!e.isFile() || e.name !== BACKUP_LOCK) continue
      claimed.add(e.name)
      res.managed += 1
    }
    for (const e of entries) {
      if (!e.isFile() || claimed.has(e.name) || COMPANION.test(e.name)) continue
      const file = join(dir, e.name)
      if (!await checkBackupPath(res, file, 'file')) { claimed.add(e.name); continue }
      if (await isSqliteFile(file)) {
        const members = [e.name, ...['-wal', '-shm', '-journal'].map(s => e.name + s).filter(n => files.has(n))]
        members.forEach(n => claimed.add(n))
        groups.push({ kind: 'sqlite', name: e.name, members, dir: false })
      } else if (TRIM_BACKUP.test(e.name)) {
        claimed.add(e.name)
        groups.push({ kind: 'trim', name: e.name, members: [e.name], dir: false })
      }
    }
    for (const e of entries) {
      if (!e.isDirectory() || claimed.has(e.name)) continue
      const folder = join(dir, e.name)
      if (!await checkBackupPath(res, folder, 'directory')) { claimed.add(e.name); continue }
      let sub = []
      try { sub = await readdir(folder, { withFileTypes: true }) } catch { continue }
      const subFiles = new Set(sub.filter(s => s.isFile()).map(s => s.name))
      let snapshot = sub.length > 0 && sub.every(s => s.isFile())
      for (const s of sub) {
        if (!snapshot) break
        if (COMPANION.test(s.name)) snapshot = subFiles.has(s.name.replace(COMPANION, ''))
        else {
          const file = join(folder, s.name)
          snapshot = await checkBackupPath(res, file, 'file') && await isSqliteFile(file)
        }
      }
      if (snapshot) {
        claimed.add(e.name)
        groups.push({ kind: 'sqlite', name: e.name, members: [e.name], dir: true })
      }
    }
    for (const e of entries) {
      if (!e.isFile() || claimed.has(e.name) || !COMPANION.test(e.name)) continue
      if (files.has(e.name.replace(COMPANION, ''))) continue
      claimed.add(e.name)
      groups.push({ kind: 'orphan-companion', name: e.name, members: [e.name], dir: false })
    }
    for (const e of entries) {
      if (!claimed.has(e.name) && res.unknown.length < LIST_CAP) res.unknown.push({ dir, name: e.name })
    }
    for (const g of groups) {
      g.mtime = 0
      for (const m of g.members) {
        try { g.mtime = Math.max(g.mtime, (await lstat(join(dir, m))).mtimeMs) } catch {}
      }
    }
    for (const kind of ['sqlite', 'trim', 'orphan-companion']) {
      const list = groups.filter(g => g.kind === kind).sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1))
      list.forEach((g, i) => {
        g.keep = (kind !== 'orphan-companion' && i < keepN) ? 'newest' : g.mtime >= cutoff ? 'within-retention' : ''
      })
    }
    for (const g of groups) {
      if (g.keep) { res.kept += 1; continue }
      for (const m of g.members) {
        const item = { dir, name: m, kind: g.kind, group: g.name }
        tally(res, item, await safeRemove(join(dir, m), { root: dir, protect: backupProtection, dryRun, expect: g.dir ? 'dir' : 'file', budget }))
      }
    }
    for (const sets of tempDirs) {
      if (!await checkBackupPath(res, sets, 'backup-dir')) continue
      if (sets === dir && links.has(BACKUP_LOCK)) continue
      const reason = await backupLockProblem(sets)
      if (reason) {
        tally(res, { dir: sets, name: BACKUP_LOCK, kind: 'backup-lock' }, { reason })
        continue
      }
      const { busy, entries: temps } = await sweepBackupTemps({ dir: sets, dryRun, protect: backupProtection, budget })
      for (const { name, ...r } of temps) {
        if (sets === dir && links.has(name)) continue // already reported above
        tally(res, { dir: sets, name, kind: 'backup-temp' }, busy ? { reason: 'backup-in-flight' } : r)
      }
    }
  }
  return res
}

// ---- worktrees -----------------------------------------------------------------------------------------------

async function git(args, cwd) {
  return (await gitExec(args, { cwd, timeoutMs: 30_000 })).stdout
}

/**
 * Directories under worktreesRoot that no card references. Only a clean Git worktree (status --porcelain empty,
 * untracked AND ignored files included — bootstrap dependency links aside) older than minAgeMs is removed, through
 * `git worktree remove` of its own repository; its branch is kept. Dirty, ignored-file, unreadable or non-worktree
 * dirs are skipped and reported; an empty dir is removed.
 * `busy` (a card is preparing its worktree right now) skips the whole pass. `terminal` lists terminal cards whose
 * worktree still exists: reported only (their worktree lifecycle stays with merge / discard / delete).
 */
export async function sweepOrphanWorktrees({ root, referenced = [], minAgeMs = DAY, now = Date.now(), dryRun = false, protect, busy = false, terminal = [], budget = { entries: 200_000 } } = {}) {
  const res = newResult({ dryRun, root: root || '', terminalResidue: [] })
  if (!root) return res
  let realRoot
  try { realRoot = await realpath(root) } catch { return res }
  res.root = realRoot
  for (const t of terminal) {
    if (t?.worktreePath && (await pathState(t.worktreePath)) !== 'gone' && res.terminalResidue.length < LIST_CAP) {
      res.terminalResidue.push({ todoId: t.id, number: t.number, phase: t.phase, archived: Boolean(t.archived), name: basename(t.worktreePath) })
    }
  }
  if (busy) {
    res.skipped.push({ name: '*', reason: 'worktree-being-prepared' })
    return res
  }
  const refs = new Set(referenced.filter(Boolean).map(p => canonicalPath(p)))
  let names = []
  try { names = await readdir(realRoot) } catch { return res }
  for (const name of names.sort()) {
    const p = join(realRoot, name)
    let st
    try { st = await lstat(p) } catch { continue }
    const item = { name }
    if (st.isSymbolicLink()) { res.skipped.push({ ...item, reason: 'symlink' }); continue }
    if (!st.isDirectory() || refs.has(p)) continue
    const age = await newestMtime(p)
    if (age.unknown || now - age.at < minAgeMs) { res.skipped.push({ ...item, reason: age.unknown || 'fresh' }); continue }
    const pr = protectedReason(p, protect)
    if (pr) { res.skipped.push({ ...item, reason: pr }); continue }
    let gst = null
    try { gst = await lstat(join(p, '.git')) } catch {}
    if (!gst) {
      let empty = false
      try { empty = (await readdir(p)).length === 0 } catch {}
      if (empty) tally(res, { ...item, rule: 'empty' }, await safeRemove(p, { root: realRoot, protect, dryRun, expect: 'dir', budget }))
      else res.skipped.push({ ...item, reason: 'not-git-worktree' })
      continue
    }
    let gitdir = ''
    try { gitdir = gst.isFile() ? await readFile(join(p, '.git'), 'utf8') : '' } catch {}
    if (!gitdir.startsWith('gitdir:')) { res.skipped.push({ ...item, reason: 'not-git-worktree' }); continue }
    let status
    let repoPath
    let branch = ''
    try {
      status = await git(['status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'], p)
      const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], p)).trim()
      repoPath = basename(common) === '.git' ? dirname(common) : common
    } catch (err) {
      res.skipped.push({ ...item, reason: 'git-error', error: String(err?.message || err).slice(0, 200) })
      continue
    }
    try { branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], p)).trim() } catch {}
    const lines = status.split('\n').filter(Boolean)
    const changes = lines.filter(l => !l.startsWith('!! '))
    if (changes.length) {
      res.skipped.push({ ...item, branch, reason: 'dirty', changes: changes.length })
      continue
    }
    // Git-ignored files and dirs (local notes, config, build output) cannot be restored from Git either: any of
    // them keeps the worktree. The only ignored entries that do not count are the dependency links WishRun put there
    // itself (bootstrap symlinks, which removeWorktree unlinks without touching their targets).
    const ignored = lines.filter(l => l.startsWith('!! ') && !isBootstrapSymlinkEntry(p, l.slice(3), repoPath))
    if (ignored.length) {
      res.skipped.push({ ...item, branch, reason: 'ignored', ignored: ignored.length })
      continue
    }
    // A repository living inside the dir (or being the dir) would go with it: never.
    if (within(canonicalPath(repoPath), p)) {
      res.skipped.push({ ...item, reason: 'repository-inside' })
      continue
    }
    const size = await pathBytes(p, budget)
    const row = { ...item, branch, rule: 'orphan-worktree', bytes: size.bytes, ...(size.approx ? { approx: true } : {}) }
    if (dryRun) {
      res.wouldRemove.push(row)
      res.bytesWouldFree += size.bytes
      continue
    }
    try {
      const rmRes = await removeWorktree({ repoPath, worktreePath: p, deleteBranch: false, allowedRoot: realRoot })
      if (rmRes.worktreeRemoved) {
        res.removed.push(row)
        res.bytesFreed += size.bytes
      } else {
        res.errors.push({ ...item, reason: rmRes.skipped ? rmRes.reason : 'remove-failed' })
      }
    } catch (err) {
      res.errors.push({ ...item, reason: 'remove-failed', error: String(err?.message || err).slice(0, 200) })
    }
  }
  return res
}

// ---- report --------------------------------------------------------------------------------------------------

const clip = list => (list || []).slice(0, LIST_CAP)
function countReasons(list) {
  const out = {}
  for (const s of list || []) out[s.reason] = (out[s.reason] || 0) + 1
  return out
}
function compactSection(sec) {
  if (!sec || sec.error) return sec || null
  const out = { ...sec }
  for (const k of ['removed', 'wouldRemove', 'errors']) if (Array.isArray(out[k])) { out[`${k}Count`] = out[k].length; out[k] = clip(out[k]) }
  if (Array.isArray(out.skipped)) { out.skippedCount = out.skipped.length; out.skippedReasons = countReasons(out.skipped); out.skipped = clip(out.skipped) }
  return out
}

/** The persisted / RPC form: lists clipped to 20 rows, counts and skip reasons kept in full. */
export function compactHygieneReport(rep) {
  if (!rep) return null
  const out = { ...rep }
  for (const k of ['temp', 'backups', 'worktrees']) if (out[k]) out[k] = compactSection(out[k])
  if (out.logs && !out.logs.error) {
    out.logs = {
      ...out.logs,
      rotated: clip(out.logs.rotated), deleted: clip(out.logs.deleted),
      ...(out.logs.cap ? { cap: { ...out.logs.cap, deleted: clip(out.logs.cap.deleted) } } : {}),
    }
  }
  return out
}

function totalsOf(rep) {
  const t = { bytesFreed: 0, bytesWouldFree: 0, removed: 0, wouldRemove: 0, skipped: 0, errors: 0 }
  for (const k of ['temp', 'backups', 'worktrees']) {
    const s = rep[k]
    if (!s || s.error) { if (s?.error) t.errors += 1; continue }
    t.bytesFreed += s.bytesFreed || 0
    t.bytesWouldFree += s.bytesWouldFree || 0
    t.removed += s.removed.length
    t.wouldRemove += s.wouldRemove.length
    t.skipped += s.skipped.length
    t.errors += s.errors.length
  }
  const logs = rep.logs
  if (logs && !logs.error) {
    // A rotation that replaces an older generation frees that file too (rotated[].replacedBytes).
    const replaced = (logs.rotated || []).filter(r => r.replacedBytes > 0).map(r => ({ bytes: r.replacedBytes }))
    const gone = [...(logs.deleted || []), ...(logs.cap?.deleted || []), ...replaced]
    const bytes = gone.reduce((n, f) => n + (f.bytes || 0), 0)
    if (rep.dryRun) { t.bytesWouldFree += bytes; t.wouldRemove += gone.length } else { t.bytesFreed += bytes; t.removed += gone.length }
    t.errors += (logs.errors || []).length + (logs.cap?.errors || []).length
  } else if (logs?.error) {
    t.errors += 1
  }
  return t
}

// ---- service -------------------------------------------------------------------------------------------------

/**
 * Hygiene service bound to one kernel. Callbacks keep it decoupled from the orchestrator:
 *  getActivity() → { preparing, activeTodoIds: Set<string>, activeWorktrees: string[] }  (cards that must not be
 *  cleaned now: no sweep entry point — startup, daily, manual, card terminal — removes what they claim)
 * tempRoots / reportRoots / backupDirs are only what the caller passes (main.mjs: hygieneLayout); <dataDir>/backups,
 * <dataDir>/worktrees and logDir are always in. externalPaths (default ~/.hermes and $HERMES_HOME) are protected both
 * ways: never removed, never inside or above a removed target.
 */
export function createHygieneService({
  db, dataDir, workspaceDir = '', logDir = '', logRotateBytes = DEFAULT_LOG_ROTATE_BYTES, tempRoots = [], reportRoots = [],
  backupDirs = [], protectPaths = [], getActivity = () => ({ preparing: false, activeTodoIds: new Set(), activeWorktrees: [] }),
  isAlive = isProcessAlive, isGroupAlive = processGroupAlive, log = console, clock = () => Date.now(),
  externalPaths = [join(homedir(), '.hermes'), process.env.HERMES_HOME].filter(Boolean),
} = {}) {
  const worktreesRoot = join(dataDir, 'worktrees')
  const allBackupDirs = [join(dataDir, 'backups'), ...backupDirs]
  let inFlight = null
  let closed = false
  const cardPending = new Set()

  const config = () => normalizeHygieneConfig(db.getKv(HYGIENE_CONFIG_KV, null) || {})
  function saveConfig(patch = {}) {
    const next = normalizeHygieneConfig(patch, config())
    db.setKv(HYGIENE_CONFIG_KV, next)
    return next
  }

  function protection() {
    const repos = []
    try {
      for (const p of db.listProjects()) if (p.repoPath) repos.push(p.repoPath)
      const adhoc = db.getAdhocProject?.()
      if (adhoc?.repoPath) repos.push(adhoc.repoPath)
    } catch {}
    return makeProtection({
      contain: [dataDir, logDir, workspaceDir, ...repos, ...externalPaths, ...protectPaths],
      inside: [...repos, workspaceDir, join(dataDir, 'attachments'), join(dataDir, 'project-avatars'), ...externalPaths, ...protectPaths],
    })
  }

  async function sweep({ dryRun, reason = 'manual', now = clock() } = {}) {
    if (closed) return { ran: false, reason: 'closed' }
    if (inFlight) return { ran: false, reason: 'in-flight' }
    const run = (async () => {
      const cfg = config()
      const dry = dryRun === undefined ? cfg.dryRun : dryRun === true
      const started = Date.now()
      const settings = db.getSettings()
      const protect = protection()
      const budget = { entries: 400_000 }
      const rep = { ran: true, at: now, reason, dryRun: dry, config: cfg }
      const activity = getActivity() || {}
      const active = { todoIds: activity.activeTodoIds || new Set(), worktrees: activity.activeWorktrees || [] }
      try {
        // The cap is computed on the state after this round's rotation (simulated under dry run).
        rep.logs = logHygiene({ dir: logDir, maxBytes: logRotateBytes, retentionDays: settings.retentionDays, maxTotalBytes: cfg.logMaxTotalMB * MB, now, dryRun: dry })
      } catch (err) {
        rep.logs = { error: String(err?.message || err) }
      }
      try {
        rep.backups = await pruneBackups({
          dirs: allBackupDirs, keep: cfg.backupKeep, retentionDays: cfg.backupRetentionDays || settings.retentionDays,
          now, dryRun: dry, protect, budget,
        })
      } catch (err) {
        rep.backups = { error: String(err?.message || err) }
      }
      try {
        const rows = db.listTodoRunStates({ phases: ['todo', 'queued', 'confirm', 'building', 'reviewing', 'merging', 'review', 'failed', 'done', 'closed'] })
        rep.worktrees = await sweepOrphanWorktrees({
          root: worktreesRoot,
          referenced: rows.map(r => r.worktreePath),
          terminal: rows.filter(r => (r.phase === 'done' || r.phase === 'closed') && r.worktreePath),
          minAgeMs: cfg.orphanWorktreeMinAgeHours * HOUR,
          now, dryRun: dry, protect, busy: Boolean(activity.preparing), budget,
        })
      } catch (err) {
        rep.worktrees = { error: String(err?.message || err) }
      }
      try {
        rep.temp = await sweepTemp({
          roots: tempRoots, reportRoots, now, minAgeMs: cfg.tempMinAgeHours * HOUR,
          registeredMinAgeMs: cfg.registeredMinAgeMinutes * 60 * 1000, protect, dryRun: dry, isAlive, isGroupAlive, budget, active,
        })
      } catch (err) {
        rep.temp = { error: String(err?.message || err) }
      }
      rep.totals = totalsOf(rep)
      rep.ms = Date.now() - started
      if (!closed) { try { db.setKv(HYGIENE_LAST_KV, compactHygieneReport(rep)) } catch {} }
      const t = rep.totals
      if (t.removed || t.errors) {
        log?.info?.(`[core] hygiene ${reason}${dry ? ' (dry run)' : ''}: removed=${t.removed} freed=${t.bytesFreed}B skipped=${t.skipped} errors=${t.errors}`)
      }
      return rep
    })()
    inFlight = run
    try { return await run } finally { inFlight = null }
  }

  // One card reached a terminal state (or was cancelled / deleted). Runs after the caller returns; never throws.
  function scheduleCard(todo, reason) {
    if (!todo?.id || closed) return null
    const target = { todoId: String(todo.id), number: Number(todo.number || 0), worktree: String(todo.worktreePath || ''), reason }
    const p = new Promise(resolve => setImmediate(resolve)).then(async () => {
      if (closed) return { ...target, skipped: 'closed' }
      const activity = getActivity() || {}
      const live = activity.activeTodoIds?.has?.(target.todoId)
      const row = { at: clock(), ...target, worktree: target.worktree ? basename(target.worktree) : '' }
      if (live) {
        row.skipped = 'card-active'
      } else if (!tempRoots.length) {
        row.skipped = 'no-temp-roots'
      } else {
        const cfg = config()
        const active = { todoIds: activity.activeTodoIds || new Set(), worktrees: activity.activeWorktrees || [] }
        const r = await cleanupCardTemp({ roots: tempRoots, worktree: target.worktree, todoId: target.todoId, protect: protection(), dryRun: cfg.dryRun, isAlive, isGroupAlive, active })
        Object.assign(row, {
          dryRun: cfg.dryRun, removed: r.removed.length, wouldRemove: r.wouldRemove.length, bytesFreed: r.bytesFreed,
          skipped: r.skipped.length ? countReasons(r.skipped) : undefined, errors: r.errors.length || undefined,
        })
        if (r.removed.length || r.errors.length) {
          log?.info?.(`[core] card hygiene #${target.number} (${reason}): removed=${r.removed.length} freed=${r.bytesFreed}B errors=${r.errors.length}`)
        }
      }
      if (closed) return row
      try {
        const ring = db.getKv(HYGIENE_CARDS_KV, null)
        db.setKv(HYGIENE_CARDS_KV, [row, ...(Array.isArray(ring) ? ring : [])].slice(0, 30))
      } catch {}
      return row
    }).catch(err => {
      log?.warn?.('[core] card hygiene failed', { todoId: target.todoId, error: String(err?.message || err) })
      return { ...target, error: String(err?.message || err) }
    })
    cardPending.add(p)
    p.finally(() => cardPending.delete(p))
    return p
  }

  async function flushCards() {
    while (cardPending.size) await Promise.allSettled([...cardPending])
  }

  function status() {
    return {
      config: config(),
      last: db.getKv(HYGIENE_LAST_KV, null),
      cards: db.getKv(HYGIENE_CARDS_KV, null) || [],
      roots: { temp: [...tempRoots], report: [...reportRoots], backups: [...allBackupDirs], worktrees: worktreesRoot, logs: logDir || '' },
      running: Boolean(inFlight),
    }
  }

  // The owner is shutting down (its database closes next): pending work stops touching it.
  function close() { closed = true }

  return { sweep, scheduleCard, flushCards, status, config, saveConfig, protection, close }
}
