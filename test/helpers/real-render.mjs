// Shared harness for the real-render tests: a --no-engine kernel on a temp data dir + a system
// Chromium/Chrome driven over CDP with Node's built-in fetch / WebSocket. Zero dependencies.
//
// #96 (CI on ubuntu-latest = Ubuntu 26.04, kernel.apparmor_restrict_unprivileged_userns=1):
//  - /usr/bin/chromium there is an unpackaged build with no AppArmor userns profile; it aborts with
//    "FATAL ... No usable sandbox!" (SIGABRT) before DevTools listens. /usr/bin/google-chrome (the .deb, which
//    ships the AppArmor profile) starts fine. So Google Chrome is preferred over Chromium on Linux.
//  - A child killed by a signal has exitCode === null and signalCode set. The old cleanup waited for an 'exit'
//    event that had already fired, so it hung forever, the kernel was never stopped and the whole `node --test`
//    run blocked until the 10-minute job limit. exited() below checks both fields.
//  - Linux Chrome forks zygote/renderer/crashpad children that outlive a SIGKILL of the main pid and keep
//    writing the profile dir (CI: rmSync → ENOTEMPTY on <profile>/Default). Chromium now runs in its own process
//    group and is stopped by killing the whole group and waiting until the group is empty.
//  - Every network wait is bounded, the browser's stderr is kept for the failure message, and the test's
//    AbortSignal (aborted on test timeout) kills both children, so a stuck test can never wedge the suite.
import { AsyncLocalStorage } from 'node:async_hooks'
import { killTree } from '../../src/harness/cli-process.mjs'
import { makeProtection, safeRemove } from '../../src/shared/safe-remove.mjs'
import {
  EXCLUDED_TEMP_NAME, OWNED_TEMP_NAME, canonicalPath, findChromeSingletonDir, makeRegisteredTemp, processGroupAlive,
  registerTemp, releaseGoneTemps, systemTempRoots, unregisterTemp,
} from '../../src/shared/temp-registry.mjs'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync,
  rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { availableParallelism, homedir, tmpdir, totalmem } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { getCallSites, inspect } from 'node:util'
import { compileFunction } from 'node:vm'
import { isInstalledBrowser, tierForbidsBrowser } from './tier-guard.mjs'

const T0 = Date.now()
// #318: every step also lands in a small in-memory ring. A lock holder publishes it inside its claim marker, so a
// waiter that times out can name which test, in which worktree, holds the slot and what it was doing last.
const STEP_LIMIT = 12
const HOLDER_FLUSH_MS = 200
const recentSteps = []
const heldClaims = new Set()
let holderFlushTimer = null

/** IC_RENDER_TRACE=1 for all steps, or lock for just the inter-process timeline. */
export function trace(msg) {
  recordStep(msg)
  const mode = process.env.IC_RENDER_TRACE
  if (!mode || (mode === 'lock' && !msg.startsWith('lock '))) return
  process.stderr.write(`[render ${new Date().toISOString()} +${Date.now() - T0}ms pid=${process.pid} ${basename(process.argv[1] || '')}] ${msg}\n`)
}

/** The last steps (trace messages) of this process, oldest first: `{ t: epoch ms, msg }`. Recorded whether or not
 *  IC_RENDER_TRACE is set. */
export function recentRenderSteps() {
  return recentSteps.map(step => ({ ...step }))
}

function recordStep(msg) {
  recentSteps.push({ t: Date.now(), msg: String(msg).slice(0, 240) })
  if (recentSteps.length > STEP_LIMIT) recentSteps.shift()
  if (heldClaims.size > 0 && !holderFlushTimer) {
    holderFlushTimer = setTimeout(flushHolderInfo, HOLDER_FLUSH_MS)
    holderFlushTimer.unref?.()
  }
}

// ---- Render lock (#143, multi-slot semaphore #253, machine-wide quota #318) --------------------------------
// Each worktree owns an independent K-slot FIFO semaphore (default 2-3 locally, 1-2 in CI by CPU count;
// IC_RENDER_SLOTS overrides, IC_RENDER_SLOTS=1 rolls back to strict single-slot mutex). Each slot owns an
// exclusive lock dir and its own shared Chromium host (#249), so concurrent renderTests within one worktree
// never share a browser process or collide on BrowserContexts, while different worktrees remain completely
// isolated via the worktree-path hash namespace.
//
//   <tmpdir>/infinite-code-render-<uid>-<key>.lock          slot 0 mutex: marker dir <pid>-<since>-<id>
//   <tmpdir>/infinite-code-render-<uid>-<key>.lock.slot-N   slot N (N>=1) mutex: marker dir <pid>-<since>-<id>
//   <tmpdir>/infinite-code-render-<uid>-<key>.lock.queue    shared FIFO queue: <seq>-<pid>-<since>-<id>
//   <tmpdir>/infinite-code-render-<uid>-<key>.lock[.slot-N].browser.json  per-slot shared Chromium metadata
//
// Only the waiter holding the smallest live ticket (position === 0) may reclaim stale slots or claim a free
// slot, so a late arrival can never overtake an earlier waiter even when multiple slots open simultaneously.
// A ticket whose process is gone, or that stopped being refreshed (stalled process, reused pid), is dropped by
// whoever sees it; a waiter that finds its own ticket dropped requeues at the tail. Tickets are removed on
// acquire, cancel, timeout and process exit, and the queue directory is removed once empty.
//
// #318 machine-wide quota: after its worktree slot, a renderTest also takes one of K tokens of a second semaphore
// of exactly the same kind, shared by every worktree and gate of this user (default K = min(4, cores/2, GiB/4);
// IC_RENDER_GLOBAL_SLOTS overrides, 0/off disables). A gate gives every run its own TMPDIR, so the quota lives in the
// system temp root with a per-user prefix (renderQuotaRoot(); IC_RENDER_GLOBAL_DIR overrides):
//
//   <quota root>/infinite-code-render-<uid>-global.lock[.slot-N]  token N: marker dir <pid>-<since>-<id>
//   <quota root>/infinite-code-render-<uid>-global.lock.queue     machine-wide FIFO queue of slot holders
//
// Worktree slot first, quota second. Both FIFO waits share one budget. A warm Chromium keeps a separate
// <token>.host marker until its process group exits or the process that launched it is gone. The head waiter prefers
// its own warm slot, then unused capacity. Under pressure it asks one idle host to retire and waits for that host to
// exit before proceeding.
// No cross-worktree CDP or reading another gate's profile. A PID supplied by a quota file is signalled in one case only
// (#365): the process that launched the browser is gone and the process table still shows that browser's own
// --user-data-dir on that process group (reapOrphanBrowser).
// Every claim marker holds a holder.json (pid, worktree, test file and name, recent steps) and every ticket a short
// JSON of the same, both read only to explain a timeout.
const STALE_MS = 150_000
// FIFO wait = hold times queued ahead (#143: max 50s alone, 55s with three worktrees in parallel). #318 cut the
// default from 240s to 90s, so a wedged holder fails fast with its diagnostics instead of stretching the gate by
// minutes (#310: 240s of lock wait + 120s of test budget). IC_RENDER_LOCK_WAIT_MS overrides.
const DEFAULT_WAIT_MS = 90_000
const TICKET_STALE_MS = 30_000
const HEARTBEAT_MS = 1_000
const POLL_MS = 50
const MAX_RENDER_SLOTS = 16
const QUOTA_SLOT_CAP = 4
// A worktree slot held while waiting for a quota token is re-stamped long before a peer may reclaim it as expired.
const RESTAMP_MS = 30_000
// How long a stress probe with a private quota waits for room on the real machine before it runs anyway (#365).
export const PROBE_QUOTA_WAIT_MS = 30_000
const HOLDER_FILE = 'holder.json'
const LOCK_PREFIX = `infinite-code-render-${process.getuid?.() ?? 'local'}-`
const QUOTA_NAME = `${LOCK_PREFIX}global.lock`
const QUOTA_HOST = new RegExp(`^${LOCK_PREFIX}global\\.lock(?:\\.slot-[1-9]\\d*)?\\.host(?:-\\w{6})?$`)
const NAMESPACE_ENTRY = new RegExp(
  `^${LOCK_PREFIX}(?:[0-9a-f]{12}|global)\\.lock(?:(\\.queue)|(?:\\.slot-[1-9]\\d*)?(\\.browser\\.json(?:\\.[A-Za-z0-9._-]+)?|-\\w{6})?)$`
)
// Trace vocabulary per stage. Quota lines avoid slot=/slots=/busy=/ns= so render-lock-trace keeps its per-worktree stats.
const STAGE_KEYS = {
  worktree: { tag: 'lock', slot: 'slot', slots: 'slots', busy: 'busy', ns: 'ns' },
  quota: { tag: 'lock quota', slot: 'token', slots: 'tokens', busy: 'inuse', ns: 'quota' },
}
const TICKET = /^(\d{12})-(\d+)-(\d+)-[0-9a-f]+$/
const HELPER_FILE = fileURLToPath(import.meta.url)
const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)))
const renderContext = new AsyncLocalStorage()
const waitEvalTimeout = new AsyncLocalStorage()
const currentRenderSignal = () => renderContext.getStore()?.signal

/** Conservative default concurrency slots for the render lock when IC_RENDER_SLOTS is unset.
 *  CI: 1 slot on <=3 cores, 2 slots on >=4 cores; Local: 1 on <=2 cores, 2 on >=3 cores (explicit IC_RENDER_SLOTS=3
 *  is supported for single-worktree runs while default 2 avoids CPU saturation & SIGKILL escalations under parallel worktrees). */
export function defaultRenderSlots({
  env = process.env,
  cpus = availableParallelism(),
} = {}) {
  const cores = Number.isInteger(cpus) && cpus > 0 ? cpus : 1
  const ciVal = String(env?.CI ?? '').trim().toLowerCase()
  const isCI = Boolean(ciVal && ciVal !== '0' && ciVal !== 'false')
  if (isCI) return cores >= 4 ? 2 : 1
  return cores <= 2 ? 1 : 2
}

/** Resolve and validate render concurrency slots from explicit override or IC_RENDER_SLOTS env var. */
export function resolveRenderSlots({
  slots,
  env = process.env,
  cpus = availableParallelism(),
} = {}) {
  if (slots !== undefined) {
    if (!Number.isInteger(slots) || slots < 1 || slots > MAX_RENDER_SLOTS) {
      throw new RangeError(`render slots must be an integer between 1 and ${MAX_RENDER_SLOTS}`)
    }
    return slots
  }
  const raw = env?.IC_RENDER_SLOTS
  if (raw === undefined) return defaultRenderSlots({ env, cpus })
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(`IC_RENDER_SLOTS must be an integer between 1 and ${MAX_RENDER_SLOTS}`)
  }
  const n = Number(trimmed)
  if (!Number.isInteger(n) || n < 1 || n > MAX_RENDER_SLOTS) {
    throw new RangeError(`IC_RENDER_SLOTS must be an integer between 1 and ${MAX_RENDER_SLOTS}`)
  }
  return n
}

export function slotLockDir(dir, slot = 0) {
  if (!Number.isInteger(slot) || slot < 0) {
    throw new RangeError(`render slot must be a non-negative integer (got ${slot})`)
  }
  return slot === 0 ? dir : `${dir}.slot-${slot}`
}

/** Default machine-wide cap on Chromium rendering at once across all worktrees (#318) when IC_RENDER_GLOBAL_SLOTS is
 *  unset: one per 2 cores and per 4 GiB of memory, at most 4 (10 cores / 24 GiB -> 4, 4-core CI runner -> 2). */
export function defaultGlobalRenderSlots({ cpus = availableParallelism(), memBytes = totalmem() } = {}) {
  const cores = Number.isInteger(cpus) && cpus > 0 ? cpus : 1
  const gib = Number.isFinite(memBytes) && memBytes > 0 ? memBytes / 2 ** 30 : 0
  return Math.max(1, Math.min(QUOTA_SLOT_CAP, Math.floor(cores / 2), Math.floor(gib / 4)))
}

/** Machine-wide quota tokens: IC_RENDER_GLOBAL_SLOTS (1..16) or the default; 0 / off disables the quota (returns 0). */
export function resolveGlobalRenderSlots({ env = process.env, cpus, memBytes } = {}) {
  const raw = env?.IC_RENDER_GLOBAL_SLOTS
  if (raw === undefined) return defaultGlobalRenderSlots({ cpus, memBytes })
  const trimmed = String(raw).trim().toLowerCase()
  if (trimmed === 'off' || trimmed === '0') return 0
  const n = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN
  if (!Number.isInteger(n) || n < 1 || n > MAX_RENDER_SLOTS) {
    throw new RangeError(`IC_RENDER_GLOBAL_SLOTS must be off, 0 or an integer between 1 and ${MAX_RENDER_SLOTS}`)
  }
  return n
}

/** Independent of gate-specific TMPDIR, even on sandboxed macOS where getconf DARWIN_USER_TEMP_DIR
 *  can mirror TMPDIR. The uid prefixes all POSIX entries. Probes may supply a private root. */
export function renderQuotaRoot({ env = process.env, platform = process.platform } = {}) {
  if (env?.IC_RENDER_GLOBAL_DIR) return resolve(String(env.IC_RENDER_GLOBAL_DIR))
  if (platform !== 'win32') return realpathSync('/tmp')
  if (env?.LOCALAPPDATA) return resolve(env.LOCALAPPDATA, 'Temp')
  return tmpdir()
}

export function renderQuotaDir({ root = renderQuotaRoot() } = {}) {
  return join(root, QUOTA_NAME)
}

/** The quota renderTest applies: `{ dir, slots }`, or false when IC_RENDER_GLOBAL_SLOTS disables it. */
export function renderQuota({ env = process.env, platform = process.platform, cpus, memBytes } = {}) {
  const slots = resolveGlobalRenderSlots({ env, cpus, memBytes })
  if (!slots) return false
  return { dir: renderQuotaDir({ root: renderQuotaRoot({ env, platform }) }), slots }
}

function normalizeQuota(quota) {
  if (quota === false || quota === null || quota === undefined) return false
  if (typeof quota !== 'object' || typeof quota.dir !== 'string' || !quota.dir
    || !Number.isInteger(quota.slots) || quota.slots < 1 || quota.slots > MAX_RENDER_SLOTS) {
    throw new RangeError(`render quota must be false or { dir, slots } with slots between 1 and ${MAX_RENDER_SLOTS}`)
  }
  return { dir: quota.dir, slots: quota.slots }
}

/** The FIFO wait budget of renderTest / acquireRenderLock: IC_RENDER_LOCK_WAIT_MS or the 90s default (#318). */
export function renderLockWaitMs({ env = process.env } = {}) {
  const ms = Number(env?.IC_RENDER_LOCK_WAIT_MS ?? DEFAULT_WAIT_MS)
  // Node timers overflow above 2^31-1. Leave room for the active test budget.
  const max = 2 ** 31 - 1 - STALE_MS
  if (!Number.isInteger(ms) || ms <= 0 || ms > max) {
    throw new RangeError(`IC_RENDER_LOCK_WAIT_MS must be an integer between 1 and ${max}`)
  }
  return ms
}

function worktreeIdentity() {
  let root = REPO_ROOT
  try { root = realpathSync.native(REPO_ROOT) } catch {}
  return process.platform === 'win32' ? root.toLowerCase() : root
}

/** Lock directory of one worktree: the same identity shares one mutex and queue, another identity is independent.
 *  The identity defaults to the real path of the repository/worktree containing this helper; IC_RENDER_LOCK_KEY
 *  replaces it (giving every worktree the same key serializes them all again). Only a hash reaches the path. */
export function renderLockDir({ identity = process.env.IC_RENDER_LOCK_KEY || worktreeIdentity(), root = tmpdir() } = {}) {
  const key = createHash('sha256').update(String(identity)).digest('hex').slice(0, 12)
  return join(root, `${LOCK_PREFIX}${key}.lock`)
}

const queueOf = dir => `${dir}.queue`
const sharedMetaOf = (dir, slot = 0) => `${slotLockDir(dir, slot)}.browser.json`
const validPid = n => Number.isInteger(n) && n > 0

function listSharedMetaFiles(lockDir) {
  const parent = dirname(lockDir)
  const escaped = basename(lockDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^${escaped}(?:\\.slot-([1-9]\\d*))?\\.browser\\.json$`)
  const found = []
  for (const name of listDir(parent)) {
    const m = pattern.exec(name)
    if (!m) continue
    found.push({ slot: m[1] ? Number(m[1]) : 0, metaFile: join(parent, name) })
  }
  return found.sort((a, b) => a.slot - b.slot)
}

function readJsonQuiet(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function sweepSharedBrowserMeta(path) {
  const meta = readJsonQuiet(path)
  if (!meta || typeof meta !== 'object') {
    let stale = false
    try { stale = Date.now() - statSync(path).mtimeMs >= 5_000 } catch { return }
    if (stale) removeFile(path)
    return
  }
  const brokerAlive = validPid(meta.brokerPid) && !pidGone(meta.brokerPid)
  const browserAlive = validPid(meta.browserPid) && (!pidGone(meta.browserPid) || processGroupAlive(meta.browserPid))
  if (!brokerAlive && !browserAlive) removeFile(path)
}

function listDir(dir) {
  try { return readdirSync(dir) } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}

// Publish a *non-empty* directory in one rename. POSIX refuses to replace another
// non-empty directory. A crash before publication cannot leave a half-written owner.
// #318: the marker carries holder.json, written before publication, so a claim is never visible without it.
function tryClaim(dir, holder) {
  const staging = mkdtempSync(dir + '-')
  const owner = `${process.pid}-${Date.now()}-${staging.slice(-6)}`
  try {
    mkdirSync(join(staging, owner))
    writeFileSync(join(staging, owner, HOLDER_FILE), JSON.stringify({ ...holder, owner, steps: recentRenderSteps() }), { mode: 0o600 })
    renameSync(staging, dir)
    return owner
  } catch (err) {
    rmSync(staging, { recursive: true, force: true })
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(err.code) && existsSync(dir)) return
    if (!['EEXIST', 'ENOTEMPTY'].includes(err.code)) throw err
  }
}

// Remove only the observed generation. A competing reaper or a late release
// can never remove a successor's marker, and rmdir refuses a non-empty lock.
function dropClaim(dir, owner) {
  const marker = join(dir, owner)
  if (dir.endsWith('.host')) removeFile(join(marker, 'retire'))
  removeFile(join(marker, HOLDER_FILE))
  try { rmdirSync(marker) } catch (err) {
    if (err.code === 'ENOENT') return false
    if (!['ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
    // A live holder was refreshing holder.json while an expired claim was reclaimed: drop that generation only.
    rmSync(marker, { recursive: true, force: true, maxRetries: 3 })
  }
  try { rmdirSync(dir) } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
  }
  return true
}

const claimSince = owner => Number(String(owner).split('-')[1])

/** Re-stamp a held claim (rename its marker to a fresh <since>), so a peer cannot reclaim it as expired. */
function restampClaim(claim) {
  const [pid, , id] = claim.owner.split('-')
  const next = `${pid}-${Date.now()}-${id}`
  if (next === claim.owner) return true
  try { renameSync(join(claim.dir, claim.owner), join(claim.dir, next)) } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
  trace(`${STAGE_KEYS[claim.stage].tag} restamped owner=${next} from=${claim.owner} ${STAGE_KEYS[claim.stage].ns}=${claim.ns}`)
  claim.owner = next
  return true
}

let scriptName
// The test file of a node --test worker; empty for `node -e` (where argv[1] is just an argument).
function currentScript() {
  if (scriptName !== undefined) return scriptName
  scriptName = ''
  try { if (process.argv[1] && statSync(process.argv[1]).isFile()) scriptName = basename(process.argv[1]) } catch {}
  return scriptName
}

function holderBase(label = '') {
  return { v: 1, pid: process.pid, worktree: basename(REPO_ROOT), file: currentScript(), test: String(label || '') }
}

function writeHolderInfo(claim) {
  const dest = join(claim.dir, claim.owner, HOLDER_FILE)
  const tmp = `${dest}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ ...claim.holder, owner: claim.owner, updatedAt: Date.now(), steps: recentRenderSteps() }), { mode: 0o600 })
    renameSync(tmp, dest)
  } catch {
    try { unlinkSync(tmp) } catch {}
  }
}

function flushHolderInfo() {
  holderFlushTimer = null
  for (const claim of heldClaims) writeHolderInfo(claim)
}

function pidGone(pid) {
  try { process.kill(pid, 0); return false } catch (err) { return err.code === 'ESRCH' }
}

/** #365: end the Chromium that a killed test process left behind; true when it was signalled. The recorded pid alone
 *  proves nothing (it may be reused), the random profile path in the command line does. Records written before #365
 *  have no such path, and their browser is left alone. */
function reapOrphanBrowser(owner, { browserPid, userDataDir }) {
  if (process.platform === 'win32' || !userDataDir) return false
  let table
  try {
    table = execFileSync('ps', ['-axww', '-o', 'pgid=,command='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, maxBuffer: 64 * 1024 * 1024,
    })
  } catch { return false }
  const profile = ` --user-data-dir=${userDataDir} `
  const ours = table.split('\n').some(line => {
    const [, pgid, command] = /^\s*(\d+)\s(.*)$/.exec(line) || []
    return Number(pgid) === browserPid && `${command} `.includes(profile)
  })
  if (!ours) return false
  trace(`lock quota reap orphan browser=${browserPid} owner=${owner}`)
  try { process.kill(-browserPid, 'SIGKILL') } catch {}
  return true
}

// Browser lifetime can span many tests (and exceed STALE_MS). Only the host releases its own generation, or a peer
// once the process that launched the browser is gone. Such a host is never returned, whatever became of its browser:
// nobody is left to answer a retire request, so it would hold its token, and every waiter's request, forever (#365).
function readResident(dir) {
  const [owner] = listDir(dir)
  if (!owner) return
  const marker = join(dir, owner)
  const info = readJsonQuiet(join(marker, HOLDER_FILE))
  const pid = Number(owner.split('-')[0])
  if (validPid(pid) && pidGone(pid)) {
    const chrome = info?.browserPid
    const running = validPid(chrome) && (!pidGone(chrome) || processGroupAlive(chrome))
    if (running && !reapOrphanBrowser(owner, info)) trace(`lock quota dropped dead host owner=${owner}, browser=${chrome} left running`)
    dropClaim(dir, owner)
    return
  }
  return { dir, owner, key: info?.hostKey, retire: join(marker, 'retire') }
}

/** Ask an idle host to shut down. Nothing is left to ask when its marker is already gone (ENOENT) or a peer asked
 *  first (EEXIST). macOS can report EINVAL instead of ENOENT when open(O_CREAT|O_EXCL) races the host's
 *  rmdir(marker), as in enqueue() below; marker names are never reused, so a missing marker confirms the exit (#328). */
export function requestRetirement(host, { platform = process.platform, write = writeFileSync } = {}) {
  try { write(host.retire, '', { flag: 'wx' }) } catch (err) {
    if (['ENOENT', 'EEXIST'].includes(err.code)) return
    if (platform === 'darwin' && err.code === 'EINVAL' && !existsSync(dirname(host.retire))) return
    throw err
  }
}

function ownerStale(owner) {
  const [pid, since] = owner.split('-').map(Number)
  if (Date.now() - since >= STALE_MS) return 'expired'
  if (pidGone(pid)) return 'dead'
}

function removeFile(path) {
  try { unlinkSync(path); return true } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

// rmdir refuses a queue that still holds tickets, so an arrival racing with this can at worst see ENOENT and retry.
function removeQueueIfEmpty(queue) {
  try { rmdirSync(queue) } catch (err) {
    const busy = ['ENOENT', 'ENOTEMPTY', 'EEXIST'].concat(process.platform === 'win32' ? ['EPERM', 'EBUSY', 'EACCES'] : [])
    if (!busy.includes(err.code)) throw err
  }
}

/** Whether openSync(ticket, 'wx') inside enqueue() failed due to a transient queue-removal race.
 *  - ENOENT/EEXIST: queue was removed by removeQueueIfEmpty() or duplicate ticket raced.
 *  - macOS APFS EINVAL: Darwin XNU returns EINVAL when open(O_CREAT|O_EXCL) races with concurrent rmdir(queue).
 *  - Windows EPERM: NTFS reports EPERM while the empty queue directory is being removed. */
export function shouldRetryEnqueueError(err, { platform = process.platform, attempt = 1 } = {}) {
  const code = err?.code
  if (code === 'ENOENT' || code === 'EEXIST') return true
  if (platform === 'darwin' && code === 'EINVAL' && attempt < 50) return true
  if (platform === 'win32' && code === 'EPERM' && attempt < 50) return true
  return false
}

/** Take a ticket strictly after every ticket already queued. Arrivals racing for the same number are
 *  ordered by pid/id; neither can overtake a waiter that was queued before both of them looked. */
function enqueue(queue, holder) {
  for (let attempt = 1; ; attempt++) {
    let seq = 0
    for (const name of listDir(queue)) seq = Math.max(seq, Number(TICKET.exec(name)?.[1] ?? 0))
    const ticket = `${String(seq + 1).padStart(12, '0')}-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}`
    // Not recursive: a lock whose parent directory was removed must fail instead of resurrecting the tree.
    try { mkdirSync(queue, { mode: 0o700 }) } catch (err) { if (err.code !== 'EEXIST') throw err }
    try {
      const fd = openSync(join(queue, ticket), 'wx', 0o600)
      // #318: who is waiting, for the timeout diagnostics of whoever queues behind this ticket.
      try { if (holder) writeSync(fd, JSON.stringify(holder)) } catch {} finally { closeSync(fd) }
      return ticket
    } catch (err) {
      if (!shouldRetryEnqueueError(err, { attempt })) throw err
    }
  }
}

/** Live tickets in FIFO order; dead or no-longer-refreshed tickets are dropped on sight. */
function liveTickets(queue, now = Date.now()) {
  const live = []
  for (const name of listDir(queue).sort()) {
    const ticket = TICKET.exec(name)
    if (!ticket) continue
    let reason = pidGone(Number(ticket[2])) ? 'dead' : undefined
    if (!reason) {
      let mtime
      try { mtime = statSync(join(queue, name)).mtimeMs } catch (err) {
        if (err.code === 'ENOENT') continue
        throw err
      }
      if (now - mtime >= TICKET_STALE_MS) reason = 'stale'
    }
    if (!reason) { live.push(name); continue }
    if (removeFile(join(queue, name))) trace(`lock reap ticket=${name} reason=${reason} ns=${basename(queue)}`)
  }
  return live
}

function tidyQueue(queue) {
  liveTickets(queue)
  removeQueueIfEmpty(queue)
}

function touch(path) {
  const now = new Date()
  try { utimesSync(path, now, now); return true } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

/** Best-effort cleanup of namespaces left behind by killed runs, typically a gate killed on timeout in a
 *  worktree that has since been removed. Drops exactly what those namespaces' own waiters would drop: owners
 *  that are dead or expired, tickets that are dead or stale, empty queues and orphaned claim staging dirs. */
export function sweepRenderLocks(root = tmpdir()) {
  sweepLockRoot(root)
  // run-tests passes this gate's private TMPDIR on signal/exit. A killed worker may also have left a
  // token or ticket in the system quota root. Explicit fixture roots stay fully isolated.
  if (root === tmpdir()) {
    const globalRoot = renderQuotaRoot()
    if (globalRoot !== root) sweepLockRoot(globalRoot, true)
  }
}

function sweepLockRoot(root, quotaOnly = false) {
  for (const name of listDir(root)) {
    if (quotaOnly && !name.startsWith(QUOTA_NAME)) continue
    const entry = NAMESPACE_ENTRY.exec(name)
    if (!entry && !QUOTA_HOST.test(name)) continue
    const path = join(root, name)
    const isQueue = entry?.[1] === '.queue'
    const suffix = entry?.[2] || ''
    try {
      if (!entry && name.endsWith('.host')) {
        readResident(path)
        removeQueueIfEmpty(path)
      } else if (isQueue) tidyQueue(path)
      else if (suffix === '.browser.json') sweepSharedBrowserMeta(path)
      else if (suffix.startsWith('.browser.json.')) {
        const tail = suffix.slice('.browser.json.'.length)
        const tmpPid = Number(tail.split(/[.-]/)[0])
        const orphan = (validPid(tmpPid) && pidGone(tmpPid)) || Date.now() - statSync(path).mtimeMs >= STALE_MS
        if (orphan) removeFile(path)
      } else if (suffix || !entry) {
        const [owner] = listDir(path)
        const orphan = owner ? pidGone(Number(owner.split('-')[0])) : Date.now() - statSync(path).mtimeMs >= STALE_MS
        if (orphan) rmSync(path, { recursive: true, force: true })
      } else {
        const [owner] = listDir(path)
        if (!owner) removeQueueIfEmpty(path)
        else if (ownerStale(owner)) dropClaim(path, owner)
      }
    } catch (err) {
      if (err.code !== 'ENOENT') trace(`lock sweep ${name} failed: ${err.code || err.message}`)
    }
  }
}

// One exit hook for every held lock and queued ticket of this process.
const atExit = new Set()
function onExit(fn) {
  if (atExit.size === 0) process.on('exit', runAtExit)
  atExit.add(fn)
}
function offExit(fn) {
  atExit.delete(fn)
  if (atExit.size === 0) process.off('exit', runAtExit)
}
function runAtExit() {
  for (const fn of [...atExit]) {
    try { fn() } catch {}
  }
}

function pause(ms, signal) {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

const sweptRoots = new Set()

function sweepOnce(root) {
  if (sweptRoots.has(root)) return
  sweptRoots.add(root)
  sweepLockRoot(root)
}

/** Current owners of a semaphore's slots, lowest slot first. */
function readOwners(dir, slots) {
  const owners = []
  for (let slot = 0; slot < slots; slot++) {
    try {
      const [owner] = readdirSync(slotLockDir(dir, slot))
      if (owner) owners.push({ slot, owner })
    } catch (err) { if (err.code !== 'ENOENT') throw err }
  }
  return owners
}

const secs = ms => (Number.isFinite(ms) ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : '?')
const aliveLabel = pid => (validPid(pid) && !pidGone(pid) ? 'alive' : 'gone')

function fmtWho(info) {
  if (!info || typeof info !== 'object') return 'holder info unavailable'
  const parts = []
  if (info.worktree) parts.push(`worktree=${info.worktree}`)
  if (info.file) parts.push(`file=${info.file}`)
  if (info.test) parts.push(`test=${JSON.stringify(info.test)}`)
  if (Number.isInteger(info.worktreeSlot)) parts.push(`worktreeSlot=${info.worktreeSlot}`)
  if (validPid(info.browserPid)) parts.push(`browserPid=${info.browserPid}`)
  return parts.join(' ') || 'holder info unavailable'
}

function fmtSteps(steps, now, n = 6) {
  if (!Array.isArray(steps) || steps.length === 0) return 'none recorded'
  return steps.slice(-n).map(step => `[-${secs(now - step.t)}] ${step.msg}`).join(' | ')
}

function describeOwner(dir, { slot, owner, resident }, now) {
  const [pid, since] = String(owner).split('-').map(Number)
  const info = readJsonQuiet(join(resident || slotLockDir(dir, slot), owner, HOLDER_FILE))
  return { slot, owner, pid, alive: aliveLabel(pid) === 'alive', heldMs: now - (info?.claimedAt ?? since), info }
}

function describeTicket(queue, ticket, now) {
  const m = TICKET.exec(ticket)
  const pid = Number(m?.[2])
  return { ticket, pid, alive: aliveLabel(pid) === 'alive', waitingMs: now - Number(m?.[3]), info: readJsonQuiet(join(queue, ticket)) }
}

// #318: the first line keeps the #143/#253 shape (lock path, owners, tickets queued ahead); the following lines say
// for every holder its pid, liveness, slot, hold time, worktree / test file / test name and last steps, for every
// ticket ahead who waits and since when, and the waiter's own last steps.
function lockTimeoutError({ stage, dir, slots, timeoutMs, start, lastOwners, ahead, queue, holder, holding }) {
  const k = STAGE_KEYS[stage]
  const now = Date.now()
  const current = readOwners(dir, slots)
  const owners = current.length ? current : lastOwners
  if (stage === 'quota') {
    for (let slot = 0; slot < slots; slot++) {
      if (owners.some(o => o.slot === slot)) continue
      const host = readResident(slotLockDir(dir, slot) + '.host')
      if (host) owners.push({ slot, owner: host.owner, resident: host.dir })
    }
  }
  const ownerSummary = stage === 'worktree' && slots === 1
    ? `owner pid-timestamp-id=${owners[0]?.owner}`
    : `owners(${k.slots}=${slots})=${owners.map(o => `${k.slot}${o.slot}:${o.owner}`).join(', ') || 'none'}`
  const scope = stage === 'quota' ? 'machine-wide quota across worktrees; ' : ''
  const head = `timed out after ${timeoutMs}ms waiting for render lock ${dir} (${scope}${ownerSummary}; `
    + `${ahead.length} queued ahead${ahead.length ? ': ' + ahead.join(', ') : ''})`
  const holders = owners.map(o => describeOwner(dir, o, now))
  const queued = ahead.map(ticket => describeTicket(queue, ticket, now))
  const steps = recentRenderSteps()
  const waitedMs = performance.now() - start
  const lines = [`render lock diagnostics: stage=${stage} ${k.slots}=${slots} waited=${secs(waitedMs)} waiter pid=${process.pid} ${fmtWho(holder)}`]
  if (holding) {
    lines.push(`  waiter holds worktree slot${holding.slot}/${holding.slots} of ${holding.ns} for ${secs(now - holding.holder.claimedAt)} while queued for a quota token`)
  }
  const bySlot = new Map(holders.map(h => [h.slot, h]))
  for (let slot = 0; slot < slots; slot++) {
    const h = bySlot.get(slot)
    if (!h) { lines.push(`  ${k.slot}${slot} free`); continue }
    lines.push(`  ${k.slot}${slot} holder owner=${h.owner} pid=${h.pid} ${h.alive ? 'alive' : 'gone'} held=${secs(h.heldMs)}`
      + ` ${fmtWho(h.info)} steps: ${fmtSteps(h.info?.steps, now)}`)
  }
  queued.forEach((q, i) => {
    lines.push(`  ahead#${i + 1} ticket=${q.ticket} pid=${q.pid} ${q.alive ? 'alive' : 'gone'} waiting=${secs(q.waitingMs)} ${fmtWho(q.info)}`)
  })
  lines.push(`  waiter steps: ${fmtSteps(steps, now)}`)
  const err = new Error(`${head}\n${lines.join('\n')}`)
  err.renderLock = { stage, dir, slots, timeoutMs, waitedMs: Math.round(waitedMs), holders, queuedAhead: queued, steps }
  return err
}

function holdClaim({ dir, owner, slot, slots, ns, queue, stage, holder }) {
  const k = STAGE_KEYS[stage]
  const claim = { dir, owner, slot, slots, ns, stage, holder: { ...holder, slot, slots, claimedAt: Date.now() }, acquired: performance.now() }
  const release = () => {
    offExit(release)
    heldClaims.delete(claim)
    if (dropClaim(claim.dir, claim.owner)) {
      trace(`${k.tag} released owner=${claim.owner} ${k.slot}=${slot}/${slots} held=${Math.round(performance.now() - claim.acquired)}ms ${k.ns}=${ns}`)
    }
    tidyQueue(queue)
  }
  claim.release = release
  onExit(release)
  heldClaims.add(claim)
  return claim
}

/** Wait in one K-slot FIFO semaphore (a worktree namespace, or the machine-wide quota) until a slot is claimed. */
async function waitForSlot({ dir, slots: maxSlots, timeoutMs, start, signal, stage, holder, holding, onPoll, spare = false, batch }) {
  const k = STAGE_KEYS[stage]
  const queue = queueOf(dir)
  const ns = basename(dir)
  sweepOnce(dirname(dir))
  let ticket = enqueue(queue, { ...holder, stage })
  let beat = Date.now()
  const leave = () => {
    if (ticket && removeFile(join(queue, ticket))) trace(`${k.tag} dequeued ticket=${ticket} ${k.ns}=${ns}`)
    ticket = undefined
  }
  const quit = () => { leave(); removeQueueIfEmpty(queue) }
  onExit(quit)
  trace(`${k.tag} enqueued ticket=${ticket} ${k.slots}=${maxSlots} ${k.ns}=${ns}`)
  let lastOwnersKey = ''
  let lastOwnersList = []
  let ahead = []
  const indices = Array.from({ length: maxSlots }, (_, i) => i)
  try {
    for (;;) {
      signal?.throwIfAborted()
      onPoll?.()
      if (Date.now() - beat >= HEARTBEAT_MS) {
        beat = Date.now()
        touch(join(queue, ticket))
      }
      const live = liveTickets(queue)
      const position = live.indexOf(ticket)
      if (position < 0) {
        // Dropped as stale while this process was stalled: go to the back of the line.
        if (batch) for (const token of batch.tokens.splice(0)) token.release()
        if (performance.now() - start >= timeoutMs) break
        ticket = enqueue(queue, { ...holder, stage })
        beat = Date.now()
        trace(`${k.tag} requeued ticket=${ticket} ${k.slots}=${maxSlots} ${k.ns}=${ns}`)
        continue
      }
      ahead = live.slice(0, position)
      if (performance.now() - start >= timeoutMs) break
      const activeOwners = []
      const quotaHead = stage === 'quota' && position === 0
      let order = indices
      if (quotaHead) {
        const ranks = indices.map(slot => {
          const host = readResident(slotLockDir(dir, slot) + '.host')
          if (!host) return 1
          return host.key && host.key === holder.hostKey ? 0 : 2
        })
        order = [...indices].sort((a, b) => ranks[a] - ranks[b])
      }
      let needed = batch ? batch.count - batch.tokens.length : 1
      for (const slot of order) {
        const targetDir = slotLockDir(dir, slot)
        let owner
        let dirExists = false
        try {
          const entries = readdirSync(targetDir)
          dirExists = true
          owner = entries[0]
        } catch (err) { if (err.code !== 'ENOENT') throw err }
        if (owner && position === 0) {
          const reason = ownerStale(owner)
          if (reason) {
            trace(`${k.tag} reclaim owner=${owner} reason=${reason} ${k.slot}=${slot}/${maxSlots} ${k.ns}=${ns}`)
            dropClaim(targetDir, owner)
            owner = undefined
            dirExists = false
          }
        }
        if (position === 0 && !owner) {
          if (quotaHead) {
            // Re-check after observing the active token free. A worker can finish launching a host and
            // release its token between the preference scan above and this read.
            const host = readResident(targetDir + '.host')
            if (host && (!host.key || host.key !== holder.hostKey || existsSync(host.retire))) {
              activeOwners.push({ slot, owner: host.owner, resident: host.dir })
              if (!spare && needed > 0) {
                requestRetirement(host)
                needed--
              }
              // Never attach to the previous host on another token while its shutdown is in progress.
              if (host.key && host.key === holder.hostKey) break
              continue
            }
          }
          if (dirExists) removeQueueIfEmpty(targetDir)
          const mine = tryClaim(targetDir, { ...holder, stage, slot, slots: maxSlots, claimedAt: Date.now() })
          if (mine) {
            // Register cleanup synchronously. A fixed-size probe keeps this one FIFO ticket until
            // all its places are ready, so two barriers can't each hold half the available capacity.
            const claim = holdClaim({ dir: targetDir, owner: mine, slot, slots: maxSlots, ns, queue, stage, holder: { ...holder, stage } })
            if (batch) {
              batch.tokens.push(claim)
              trace(`lock quota acquired owner=${mine} token=${slot}/${maxSlots} waited=${Math.round(performance.now() - start)}ms quota=${ns} reservation=probe`)
              needed--
              if (batch.tokens.length < batch.count) continue
            }
            leave()
            removeQueueIfEmpty(queue)
            return claim
          }
          try { [owner] = readdirSync(targetDir) } catch (err) { if (err.code !== 'ENOENT') throw err }
        }
        if (owner) activeOwners.push({ slot, owner })
      }
      if (spare) return
      if (activeOwners.length > 0) {
        const ownersKey = activeOwners.map(o => `${o.slot}:${o.owner}`).join(',')
        if (ownersKey !== lastOwnersKey) {
          trace(`${k.tag} queued owner=${activeOwners[0].owner} owners=${ownersKey} ${k.busy}=${activeOwners.length}/${maxSlots} ahead=${ahead.length} ${k.ns}=${ns}`)
          lastOwnersKey = ownersKey
          lastOwnersList = activeOwners
        }
      }
      const left = timeoutMs - (performance.now() - start)
      if (left <= 0) break
      await pause(Math.min(POLL_MS, left), signal)
    }
    throw lockTimeoutError({ stage, dir, slots: maxSlots, timeoutMs, start, lastOwners: lastOwnersList, ahead, queue, holder, holding })
  } finally {
    offExit(quit)
    if (ticket) {
      leave()
      tidyQueue(queue)
    }
  }
}

/** Take a slot of this worktree's render semaphore and then, when a quota applies, a machine-wide token (#318).
 *  `quota` defaults to the machine-wide quota (renderQuota()) when `dir` is omitted, and to none for an explicit
 *  `dir` (private locks in tests); pass `{ dir, slots }` or false to choose. Both waits share `timeoutMs`. `label`
 *  (the test name) is published for the timeout diagnostics of other waiters. Returns release(), which frees both. */
export async function acquireRenderLock(options = {}) {
  const {
    signal,
    dir = renderLockDir(),
    timeoutMs = renderLockWaitMs(),
    slots = resolveRenderSlots(),
    quota = options.dir === undefined ? renderQuota() : false,
    label = '',
    shared = false,
    restampMs = RESTAMP_MS,
  } = options
  signal?.throwIfAborted()
  const maxSlots = resolveRenderSlots({ slots })
  const machine = normalizeQuota(quota)
  const start = performance.now()
  const holder = { ...holderBase(label), lock: basename(dir) }
  const slot = await waitForSlot({ dir, slots: maxSlots, timeoutMs, start, signal, stage: 'worktree', holder })
  let token
  let hostKey
  if (machine) {
    // Gate-local TMPDIR, worktree, slot and runner must all match before a warm browser can be reused.
    if (shared) hostKey = createHash('sha256').update(`${slot.dir}\0${parseSharedOwnerPid() || process.pid}`).digest('hex')
    const queuedAt = performance.now()
    try {
      const keepSlot = () => {
        // The worktree slot must outlive the quota wait plus the test body; restamp it before a peer may reclaim it.
        if (Date.now() - claimSince(slot.owner) >= restampMs && !restampClaim(slot)) throw lostSlotError(slot)
      }
      token = await waitForSlot({
        dir: machine.dir, slots: machine.slots, timeoutMs, start, signal, stage: 'quota',
        holder: { ...holder, worktreeSlot: slot.slot, hostKey }, holding: slot, onPoll: keepSlot,
      })
      // The body's lifetime (< STALE_MS) starts now, not when the worktree slot was taken.
      if (!restampClaim(slot)) throw lostSlotError(slot)
    } catch (err) {
      try { token?.release() } finally { slot.release() }
      throw err
    }
    token.acquired = performance.now()
    trace(`lock quota acquired owner=${token.owner} token=${token.slot}/${token.slots} waited=${Math.round(token.acquired - queuedAt)}ms `
      + `quota=${token.ns} wt=${slot.ns}`)
    writeHolderInfo(slot)
  }
  trace(`lock acquired owner=${slot.owner} slot=${slot.slot}/${maxSlots} waited=${Math.round(performance.now() - start)}ms ns=${slot.ns}`)
  const release = () => {
    try { token?.release() } finally { slot.release() }
  }
  release.slot = slot.slot
  release.slots = maxSlots
  release.slotDir = slot.dir
  release.owner = slot.owner
  release.quota = token ? { slot: token.slot, slots: token.slots, dir: token.dir, owner: token.owner } : null
  if (token) release.host = { dir: token.dir + '.host', holder: token.holder, claim: join(token.dir, token.owner) }
  return release
}

function lostSlotError(slot) {
  return new Error(`render lock slot${slot.slot}/${slot.slots} of ${slot.ns} was reclaimed while queued for the machine-wide quota `
    + `(owner ${slot.owner}, pid=${process.pid}, held=${secs(Date.now() - slot.holder.claimedAt)}); steps: ${fmtSteps(recentRenderSteps(), Date.now())}`)
}

/** #249/#253 exercise fixed-size barriers in private quota roots. Charge their peak to the real machine too.
 * A barrier needs a single FIFO position even when it requires more than one browser.
 * On a smaller machine the probe runs alone, with its explicit fixture capacity (e.g. the 4-way barrier).
 * #365: this only keeps the load down, nothing a probe asserts depends on it. When other gates keep the machine full
 * past `waitMs`, the probe gives back what it got and runs, instead of failing on somebody else's load. */
export async function reserveProbeQuota(count, {
  signal, label, waitMs = Number(process.env.IC_RENDER_PROBE_WAIT_MS) || PROBE_QUOTA_WAIT_MS,
} = {}) {
  if (!Number.isInteger(count) || count < 1) throw new RangeError('probe quota count must be a positive integer')
  const quota = renderQuota()
  if (!quota) return () => {}
  const tokens = []
  const release = () => { for (const token of tokens.splice(0)) token.release() }
  try {
    await waitForSlot({
      ...quota, stage: 'quota', holder: holderBase(label), signal, start: performance.now(), timeoutMs: waitMs,
      batch: { count: Math.min(count, quota.slots), tokens },
    })
    return release
  } catch (err) {
    release()
    if (!err.renderLock) throw err
    trace(`lock quota probe gave up after ${waitMs}ms, running without tokens label=${label}`)
    return release
  }
}

let inProcessAfterRegistered = false
function ensureInProcessAfterHook() {
  if (inProcessAfterRegistered) return
  inProcessAfterRegistered = true
  try { after(() => closeInProcessSharedBrowser()) } catch {}
}

/** test() for a helper. Node books a test under the file whose code calls test(), and offers no option to name another
 *  one, so every failed render test was listed under this helper and its real file as a crashed process (#391). The call
 *  is made from a frame that carries the position of the `*.test.mjs` line which registered the test. */
function testAtCaller(...args) {
  const site = getCallSites().find(({ scriptName }) => scriptName.endsWith('.test.mjs'))
  if (!site) return test(...args)
  const indent = ' '.repeat((site.columnNumber ?? site.column) - 1)
  return compileFunction(`return (\n${indent}test(...args))`, ['test', 'args'], {
    filename: site.scriptName, lineOffset: site.lineNumber - 2,
  })(test, args)
}

/** Acquire before ports, kernel or in-process server. Keep the original active
 *  budget for killOnAbort, and hold the lock through the body's entire finally. */
export function renderTest(name, { timeout = 120_000, isolatedBrowser = false, ...options } = {}, body) {
  if (timeout >= STALE_MS) throw new RangeError('render timeout must be shorter than the lock lifetime')
  ensureInProcessAfterHook()
  const waitMs = renderLockWaitMs()
  const slots = resolveRenderSlots()
  // #318: renderTest always applies the machine-wide quota (unless IC_RENDER_GLOBAL_SLOTS=off) on top of the
  // worktree slot; the wait for both shares waitMs, so the Node timeout stays waitMs + timeout.
  return testAtCaller(name, { ...options, timeout: waitMs + timeout }, async t => {
    const quota = renderQuota()
    const lockDir = renderLockDir()
    const release = await acquireRenderLock({
      signal: t.signal, dir: lockDir, timeoutMs: waitMs, slots, quota, label: name,
      shared: !isolatedBrowser && process.env.IC_RENDER_ISOLATED_BROWSER !== '1',
    })
    const leases = new Set()
    try {
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(timeout)])
      const ctx = {
        signal,
        lockDir,
        quota,
        host: release.host,
        slot: release.slot,
        slots: release.slots,
        isolatedBrowser: Boolean(isolatedBrowser),
        leases,
      }
      // Nested waits (including Chromium startup) inherit this test's cancellation.
      await renderContext.run(ctx, body, signal, t)
      signal.throwIfAborted()
    } finally {
      await disposeRenderLeases(leases)
      release()
      releaseGoneTemps()
    }
  })
}

// A desktop viewport alone can still report no mouse on headless Linux. Opt in only for
// tests of mouse-specific media queries (Blink pointer:fine = 4, hover:hover = 2).
export const DESKTOP_MOUSE_ARGS = Object.freeze([
  '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
])

export function findChromium() {
  const env = process.env.INFINITE_CODE_CHROMIUM
  const candidates = env ? [env] : []
  if (process.platform === 'win32') {
    for (const dir of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (dir) candidates.push(join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    }
  }
  for (const cache of [join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright')]) {
    if (!existsSync(cache)) continue
    for (const dir of readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)).sort().reverse()) {
      candidates.push(join(cache, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'))
      candidates.push(join(cache, dir, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'))
      candidates.push(join(cache, dir, 'chrome-linux/chrome'))
    }
  }
  candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    // Linux: packaged Google Chrome first (AppArmor userns profile), then distro Chromium.
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser')
  return candidates.find(p => p && existsSync(p)) || null
}

/**
 * n distinct ports that were free a moment ago (all listeners stay open until every port is assigned, so none repeats).
 * Only for a kernel started with fixed --port / --mcp-port arguments: the ports are released again before this returns,
 * so any other process can take one before the kernel binds it. Never for a Chromium, which binds port 0 itself (see
 * launchChromiumDirect), and not for a server of the test's own, which can listen(0) and read server.address().port.
 */
export async function freePorts(n) {
  const servers = []
  try {
    for (let i = 0; i < n; i++) {
      const s = createServer()
      await new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', resolve) })
      servers.push(s)
    }
    return servers.map(s => s.address().port)
  } finally {
    await Promise.all(servers.map(s => new Promise(r => s.close(r))))
  }
}

export const sleep = ms => new Promise(r => setTimeout(r, ms))

const WAIT_MS = 25_000
/** waitFor(fn, label[, signal]) or waitFor(fn, ms, label[, signal]). */
export async function waitFor(fn, timeoutMs = WAIT_MS, what, signal = currentRenderSignal()) {
  if (typeof timeoutMs === 'string') {
    signal = what ?? signal
    what = timeoutMs
    timeoutMs = WAIT_MS
  }
  what ??= 'condition'
  signal?.throwIfAborted()
  trace(`wait ${what}`)
  const until = performance.now() + timeoutMs
  const cancelled = Promise.withResolvers()
  const onAbort = () => cancelled.resolve()
  signal?.addEventListener('abort', onAbort, { once: true })
  const evalTimeout = timeoutMs >= 8_000 ? Math.min(5_000, Math.floor(timeoutMs / 2)) : undefined
  const callFn = evalTimeout ? () => waitEvalTimeout.run(evalTimeout, fn) : fn
  let last
  try {
    do {
      try {
        const result = await Promise.race([callFn(), cancelled.promise])
        signal?.throwIfAborted()
        if (result) { trace(`done ${what}`); return result }
        last = `result=${inspect(result)}`
      } catch (err) {
        signal?.throwIfAborted()
        if (err?.fatal) throw err
        last = `error=${err?.stack || inspect(err)}`
      }
      const left = until - performance.now()
      if (left <= 0) break
      await Promise.race([sleep(Math.min(100, left)), cancelled.promise])
      signal?.throwIfAborted()
    } while (performance.now() < until)
    throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}; last ${last}`)
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

export const fetchBounded = (url, init = {}, ms = 5000) => fetch(url, { ...init, signal: AbortSignal.timeout(ms) })

/** Resolves once the child has exited, whether by exit code or by signal. */
export function exited(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve()
  return new Promise(r => proc.once('exit', r))
}

const groupAlive = pid => { try { process.kill(-pid, 0); return true } catch { return false } }

// A losing timeout in Promise.race would keep a finished test worker alive for up to 5s.
async function exitsWithin(done, ms) {
  let timer
  const limit = new Promise(resolve => { timer = setTimeout(resolve, ms, false) })
  try { return await Promise.race([done.then(() => true), limit]) } finally { clearTimeout(timer) }
}

// One stop per process: a test timeout runs killOnAbort and then the test's finally block. A second SIGTERM
// makes Chromium exit mid-shutdown and leave its temp dirs behind, so later calls share the first Promise.
const stopping = new WeakMap()

/** Signal the child (its whole process group if it was spawned detached), wait up to graceMs, then SIGKILL;
 *  never waits forever. Repeated or concurrent calls for the same process return the first call's Promise. */
export function stop(proc, signal = 'SIGTERM', graceMs) {
  if (!proc) return Promise.resolve()
  if (proc[SHARED_LEASE]) return stopSharedLease(proc)
  let pending = stopping.get(proc)
  if (!pending) {
    pending = stopOnce(proc, signal, graceMs).then(() => afterStop(proc))
    stopping.set(proc, pending)
  }
  return pending
}

// #150: every temp root a render test hands to startKernel / launchChromium is registered (kind render-root, this
// worktree): the nearest ancestor that is a direct child of an allowed system temp root and has an owned mkdtemp
// name. Its holders are this test process plus every process the helper starts on it — the kernel, the browser with
// its whole process group — added right after the spawn, never replacing the holders already there. So when the test
// process is killed while the browser keeps running, the root stays until the browser has exited too; only then do
// the hygiene sweep and the card's terminal cleanup reclaim it. Registered roots this process has already removed are
// unregistered at the end of each renderTest and at exit.
const canonicalRoots = roots => (roots || []).map(r => canonicalPath(r))

export function registerRenderRoot(path, roots = systemTempRoots(), holders = []) {
  roots = canonicalRoots(roots)
  let cur = canonicalPath(path)
  for (;;) {
    const parent = dirname(cur)
    if (!cur || parent === cur) return ''
    if (roots.includes(parent)) {
      const name = basename(cur)
      if (!OWNED_TEMP_NAME.test(name) || EXCLUDED_TEMP_NAME.test(name)) return ''
      return registerTemp({ path: cur, kind: 'render-root', worktree: REPO_ROOT, holders: [{ pid: process.pid, group: false }, ...holders] }) ? cur : ''
    }
    cur = parent
  }
}

// #150: Chromium keeps its process-singleton dir (SingletonSocket / SingletonCookie) in the system temp dir, outside
// the profile, and leaves it behind whenever it is killed. launchChromium registers that dir (located through the
// profile's SingletonSocket link, so it is this browser's own) held by the browser's process group — only when it is a direct
// child of an allowed temp root; a link pointing anywhere else is recorded and never touched. Once the browser has
// exited, the leftover goes through safeRemove; the registration is dropped only when the dir is really gone, so a
// failed removal stays claimable by the hygiene sweep.
function trackChromeSingleton(proc, userDataDir, roots) {
  if (proc.chromeSingleton || proc.chromeSingletonCleanup) return
  proc.chromeSingleton = ''
  roots = canonicalRoots(roots)
  const dir = findChromeSingletonDir(userDataDir)
  if (!dir) return
  if (!roots.includes(dirname(dir))) {
    proc.chromeSingletonCleanup = { name: basename(dir), reason: 'outside-temp-root' }
    trace(`chrome singleton ${basename(dir)} outside the temp roots: left alone`)
    return
  }
  if (!registerTemp({ path: dir, kind: 'chrome-singleton', holders: [{ pid: proc.pid, group: proc.processGroup === true }], worktree: REPO_ROOT })) {
    proc.chromeSingletonCleanup = { name: basename(dir), reason: 'not-registered' }
    return
  }
  proc.chromeSingleton = dir
  proc.chromeSingletonRoot = dirname(dir)
}

const SINGLETON_PROTECT = makeProtection({ contain: [REPO_ROOT, join(homedir(), '.hermes')], inside: [REPO_ROOT, join(homedir(), '.hermes')] })

// ---- Active child tracking (#218) ---------------------------------------------------------------------------
// launchChromium spawns Chrome detached (own POSIX process group) so stop() can reap renderer/gpu helpers cleanly.
// Because a detached process group does not receive signals sent to the test runner's process group (gate-runner
// timeout/abort sends SIGTERM then SIGKILL 1500ms later; Ctrl-C sends SIGINT) and survives an abrupt process.exit(),
// real-render tracks every live child it spawns. Signal listeners are attached only while at least one child is live
// and detached as soon as all children exit.
const SHUTDOWN_SIGNALS = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
const SIGNAL_GRACE_MS = 800
const SIGNAL_HARD_DEADLINE_MS = 1100
const activeChildren = new Set()
let signalHandlersAttached = false
let signalShutdown = null

function sendChildSignal(proc, sig) {
  try {
    if (proc.killTree) proc.killTree(sig)
    else if (proc.processGroup && process.platform !== 'win32' && proc.pid) process.kill(-proc.pid, sig)
    else proc.kill(sig)
  } catch {}
}

function childOrGroupAlive(proc) {
  if (!proc?.pid) return false
  if (proc.exitCode === null && proc.signalCode === null) return true
  return Boolean(proc.processGroup && process.platform !== 'win32' && groupAlive(proc.pid))
}

function killRemainingChildrenOnExit() {
  for (const proc of [...activeChildren]) {
    if (childOrGroupAlive(proc)) sendChildSignal(proc, 'SIGTERM')
    activeChildren.delete(proc)
  }
  detachSignalHandlers()
}

function detachSignalHandlers() {
  if (!signalHandlersAttached) return
  signalHandlersAttached = false
  offExit(killRemainingChildrenOnExit)
  for (const sig of SHUTDOWN_SIGNALS) process.off(sig, onTerminationSignal)
}

function syncSignalHandlers() {
  const active = Boolean(sharedHostSignalHandler) || activeChildren.size > 0 || activeSharedLeases.size > 0
  if (active && !signalHandlersAttached) {
    signalHandlersAttached = true
    onExit(killRemainingChildrenOnExit)
    for (const sig of SHUTDOWN_SIGNALS) process.on(sig, onTerminationSignal)
  } else if (!active && signalHandlersAttached) {
    detachSignalHandlers()
  }
}

function untrackChild(proc) {
  if (activeChildren.delete(proc)) syncSignalHandlers()
}

function trackChild(proc) {
  if (!proc?.pid) return
  activeChildren.add(proc)
  syncSignalHandlers()
  proc.once('exit', () => {
    if (!proc.processGroup || process.platform === 'win32' || !groupAlive(proc.pid)) untrackChild(proc)
  })
}

function reRaiseSignal(sig) {
  detachSignalHandlers()
  if (process.listenerCount(sig) > 0) {
    signalShutdown = null
    syncSignalHandlers()
    return
  }
  if (process.platform === 'win32') process.exit(sig === 'SIGINT' ? 130 : 143)
  process.kill(process.pid, sig)
}

function onTerminationSignal(sig) {
  if (sharedHostSignalHandler) {
    sharedHostSignalHandler(sig)
    return
  }
  // Second signal while tearing down: escalate immediately to SIGKILL and re-raise.
  if (signalShutdown) {
    for (const proc of [...activeChildren]) {
      if (childOrGroupAlive(proc)) sendChildSignal(proc, 'SIGKILL')
    }
    activeChildren.clear()
    detachSignalHandlers()
    runAtExit()
    releaseGoneTemps()
    reRaiseSignal(sig)
    return
  }
  signalShutdown = sig
  const snapshot = [...activeChildren]
  trace(`signal ${sig}: stopping ${snapshot.length} active child(ren)`)
  const stops = snapshot.map(proc => {
    if (proc.chromeSingletonLookup && !proc.chromeSingleton && !proc.chromeSingletonCleanup) {
      trackChromeSingleton(proc, proc.chromeSingletonLookup.userDataDir, proc.chromeSingletonLookup.tempRoots)
    }
    return stop(proc, 'SIGTERM', SIGNAL_GRACE_MS)
  })
  let deadlineTimer
  const deadline = new Promise(resolve => { deadlineTimer = setTimeout(resolve, SIGNAL_HARD_DEADLINE_MS) })
  Promise.race([Promise.allSettled(stops), deadline]).finally(() => {
    clearTimeout(deadlineTimer)
    for (const proc of snapshot) {
      if (childOrGroupAlive(proc)) sendChildSignal(proc, 'SIGKILL')
      activeChildren.delete(proc)
    }
    detachSignalHandlers()
    runAtExit()
    releaseGoneTemps()
    reRaiseSignal(sig)
  })
}

async function afterStop(proc) {
  try {
    if (!proc.chromeSingleton && !proc.chromeSingletonCleanup && proc.chromeSingletonLookup) {
      trackChromeSingleton(proc, proc.chromeSingletonLookup.userDataDir, proc.chromeSingletonLookup.tempRoots)
    }
    const dir = proc.chromeSingleton
    if (!dir) return
    proc.chromeSingleton = ''
    if (!(await exitsWithin(exited(proc), 2000))) {
      proc.chromeSingletonCleanup = { name: basename(dir), reason: 'browser-alive' }
      return
    }
    const r = await safeRemove(dir, { root: proc.chromeSingletonRoot, expect: 'dir', protect: SINGLETON_PROTECT })
    proc.chromeSingletonCleanup = { name: basename(dir), ...r }
    if (r.removed || r.reason === 'gone') unregisterTemp(dir)
    trace(`cleanup chrome singleton ${basename(dir)}: ${r.removed ? 'removed' : r.reason}${r.error ? ` (${r.error})` : ''}`)
  } finally {
    if (proc.sharedTempRoot && !childOrGroupAlive(proc)) {
      const root = proc.sharedTempRoot
      proc.sharedTempRoot = ''
      try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) } catch {}
      if (!existsSync(root)) unregisterTemp(root)
    }
    if (!childOrGroupAlive(proc)) {
      if (proc.resident) {
        clearInterval(proc.resident.watch)
        dropClaim(proc.resident.dir, proc.resident.owner)
      }
      proc.spare?.release()
      untrackChild(proc)
    }
  }
}

async function stopOnce(proc, signal, graceMs) {
  const gracefulBrowser = proc.gracefulStop === true
  const requestedSignal = gracefulBrowser && signal === 'SIGKILL' ? 'SIGTERM' : signal
  const waitMs = graceMs ?? (gracefulBrowser ? 1500 : 5000)
  const send = sig => sendChildSignal(proc, sig)
  if (proc.exitCode === null && proc.signalCode === null) {
    trace(`cleanup ${requestedSignal} pid=${proc.pid} processGroup=${proc.processGroup === true}`)
    send(requestedSignal)
  }
  const done = exited(proc)
  if (proc.processGroup && process.platform !== 'win32' && proc.pid) {
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline && groupAlive(proc.pid)) await sleep(Math.min(25, deadline - Date.now()))
    if (!groupAlive(proc.pid)) return
    trace(`cleanup SIGKILL pid=${proc.pid} processGroup=true`)
    send('SIGKILL')
    const killDeadline = Date.now() + 2000
    while (Date.now() < killDeadline && groupAlive(proc.pid)) await sleep(25)
    await exitsWithin(done, 2000)
    return
  }
  if (await exitsWithin(done, waitMs)) return
  send('SIGKILL')
  await exitsWithin(done, 2000)
}

export function startKernel({ repo, root, port, mcpPort }) {
  const dataDir = join(root, 'data')
  const proc = spawn(process.execPath, ['main.mjs', '--no-engine', '--port', String(port), '--mcp-port', String(mcpPort),
    '--data-dir', dataDir, '--workspace', join(root, 'ws')], { cwd: repo, stdio: 'ignore', env: { ...process.env, HERMES_HOME: join(root, 'hermes') } })
  trackChild(proc)
  registerRenderRoot(root, undefined, proc.pid ? [{ pid: proc.pid, group: false }] : [])
  return { proc, dataDir, base: `http://127.0.0.1:${port}` }
}

// ---- Shared Chromium + BrowserContext isolation (OPT-3 slice 1) ---------------------------------------------
// Ordinary renderTest cases share one headless Chromium per worktree slot (cross-process via a detached host
// when IC_RENDER_SHARED_OWNER_PID is provided by scripts/run-tests.mjs, or in-process for single-file runs).
// Each launchChromium() call receives a fresh anonymous BrowserContext (isolated localStorage/cookies/cache/
// window) and initial about:blank target; stop(browser.proc) disposes only that context, leaving Chromium warm.
// Callers testing browser crash/signal recovery or custom flags opt out via isolatedBrowser: true / extraArgs /
// IC_RENDER_ISOLATED_BROWSER=1.
const SHARED_LEASE = Symbol('shared-chromium-lease')
const activeSharedLeases = new Set()
// DevTools ports of the shared browsers this process ever leased, so that a port can never lead to their common context.
const sharedDevToolsPorts = new Set()
const inProcessSharedBySlot = new Map()
const inProcessClosingBySlot = new Map()
let inProcessBeforeExitHooked = false
let sharedHostSignalHandler = null

export function shouldUseSharedBrowser({
  binary,
  extraArgs = [],
  isolatedBrowser = false,
  sharedBrowser,
  hasCustomTempRoots = false,
  env = process.env,
  ctx = renderContext.getStore(),
} = {}) {
  if (!binary) return false
  if (isolatedBrowser === true) return false
  if (ctx?.isolatedBrowser === true) return false
  if (env.IC_RENDER_ISOLATED_BROWSER === '1') return false
  if (hasCustomTempRoots) return false
  if (Array.isArray(extraArgs) && extraArgs.length > 0) return false
  if (sharedBrowser === false) return false
  if (sharedBrowser === true) return true
  return Boolean(ctx)
}

function parseSharedOwnerPid(env = process.env) {
  const raw = env.IC_RENDER_SHARED_OWNER_PID
  if (!raw) return 0
  const n = Number(raw)
  return validPid(n) ? n : 0
}

async function probeSharedBrowser(debugPort, timeoutMs = 1500) {
  try {
    const res = await fetchBounded(`http://127.0.0.1:${debugPort}/json/version`, {}, timeoutMs)
    if (!res.ok) return null
    const ver = await res.json()
    if (!ver?.webSocketDebuggerUrl) return null
    return { browserWsUrl: ver.webSocketDebuggerUrl, product: ver.Browser || '' }
  } catch {
    return null
  }
}

async function connectCdpWs(wsUrl, { signal, openTimeoutMs = 10_000 } = {}) {
  signal?.throwIfAborted()
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      try { ws.close() } catch {}
      reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      try { ws.close() } catch {}
      reject(new Error('CDP WebSocket open timed out'))
    }, openTimeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    ws.onopen = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve() }
    ws.onerror = e => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(new Error(`CDP WebSocket error: ${e?.message || 'unknown'}`)) }
  })
  let seq = 0
  let closed = false
  const pending = new Map()
  const failAll = err => {
    if (closed) return
    closed = true
    for (const { reject } of pending.values()) reject(err)
    pending.clear()
  }
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    }
  }
  ws.onclose = () => failAll(new Error('CDP WebSocket closed'))
  ws.onerror = () => failAll(new Error('CDP WebSocket error'))
  const send = (method, params = {}, timeoutMs = 15_000) => new Promise((resolve, reject) => {
    if (closed || ws.readyState !== WebSocket.OPEN) {
      reject(new Error(`CDP ${method} failed: WebSocket is not open`))
      return
    }
    const id = ++seq
    if (method !== 'Runtime.evaluate') trace(`cdp ${method}`)
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} timed out`)) }, timeoutMs)
    pending.set(id, {
      resolve: v => { clearTimeout(timer); resolve(v) },
      reject: e => { clearTimeout(timer); reject(e) },
    })
    try {
      ws.send(JSON.stringify({ id, method, params }))
    } catch (err) {
      pending.delete(id)
      clearTimeout(timer)
      reject(err)
    }
  })
  const close = () => {
    failAll(new Error('CDP WebSocket closed'))
    try { ws.close() } catch {}
  }
  return { ws, send, close }
}

async function waitForTargetWsUrl(debugPort, targetId, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    const list = await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/list`)).json()
    const target = list.find(t => t.id === targetId)
    if (target?.webSocketDebuggerUrl) return target.webSocketDebuggerUrl
    if (performance.now() >= deadline) throw new Error(`target ${targetId} not found in Chromium`)
    await sleep(20)
  }
}

async function killProcessGroupOrPid(pid, sig) {
  if (!validPid(pid)) return
  if (process.platform === 'win32') {
    killTree({ pid, exitCode: null, signalCode: null, kill: s => process.kill(pid, s) }, sig)
    return
  }
  try {
    process.kill(-pid, sig)
  } catch {
    try { process.kill(pid, sig) } catch {}
  }
}

async function waitPidOrGroupGone(pid, group, ms) {
  if (!validPid(pid)) return true
  const alive = () => !pidGone(pid) || (group && processGroupAlive(pid))
  const deadline = Date.now() + ms
  while (Date.now() < deadline && alive()) await sleep(Math.min(20, Math.max(1, deadline - Date.now())))
  return !alive()
}

async function shutdownSingleSharedBrowserMeta(metaFile, {
  ownerPid = 0,
  timeoutMs = 2_500,
  hardDeadlineMs = SIGNAL_HARD_DEADLINE_MS,
  signalMode = false,
} = {}) {
  const meta = readJsonQuiet(metaFile)
  if (!meta || typeof meta !== 'object') {
    removeFile(metaFile)
    return { stopped: false, reason: 'absent' }
  }
  if (validPid(ownerPid) && meta.ownerPid !== ownerPid) {
    return { stopped: false, reason: 'owner-mismatch' }
  }
  const graceMs = signalMode ? Math.min(SIGNAL_GRACE_MS, hardDeadlineMs) : timeoutMs
  if (process.platform === 'win32') {
    if (validPid(meta.brokerPid) && !pidGone(meta.brokerPid)) await killProcessGroupOrPid(meta.brokerPid, 'SIGTERM')
    if (validPid(meta.browserPid) && !pidGone(meta.browserPid)) await killProcessGroupOrPid(meta.browserPid, 'SIGTERM')
  } else if (validPid(meta.brokerPid) && !pidGone(meta.brokerPid)) {
    try { process.kill(meta.brokerPid, 'SIGTERM') } catch {}
  } else if (validPid(meta.browserPid)) {
    await killProcessGroupOrPid(meta.browserPid, 'SIGTERM')
  }
  const deadline = Date.now() + graceMs
  const allGone = () => (!validPid(meta.brokerPid) || pidGone(meta.brokerPid))
    && (!validPid(meta.browserPid) || (pidGone(meta.browserPid) && !processGroupAlive(meta.browserPid)))
  while (Date.now() < deadline && !allGone()) await sleep(Math.min(20, Math.max(1, deadline - Date.now())))
  if (!allGone()) {
    if (validPid(meta.browserPid)) await killProcessGroupOrPid(meta.browserPid, 'SIGKILL')
    if (validPid(meta.brokerPid) && !pidGone(meta.brokerPid)) {
      try { process.kill(meta.brokerPid, 'SIGKILL') } catch {}
    }
    const killWait = signalMode ? Math.max(100, hardDeadlineMs - graceMs) : 1500
    await waitPidOrGroupGone(meta.browserPid, true, killWait)
    await waitPidOrGroupGone(meta.brokerPid, false, 300)
  }
  if (meta.tempRoot && (!validPid(meta.browserPid) || (pidGone(meta.browserPid) && !processGroupAlive(meta.browserPid)))) {
    const singleton = meta.chromeSingleton || findChromeSingletonDir(meta.userDataDir || join(meta.tempRoot, 'chrome'))
    if (singleton) {
      const roots = canonicalRoots(systemTempRoots())
      if (roots.includes(dirname(singleton))) {
        const r = await safeRemove(singleton, { root: dirname(singleton), expect: 'dir', protect: SINGLETON_PROTECT })
        if (r.removed || r.reason === 'gone') unregisterTemp(singleton)
      }
    }
    try { rmSync(meta.tempRoot, { recursive: true, force: true, maxRetries: 3 }) } catch {}
    if (!existsSync(meta.tempRoot)) unregisterTemp(meta.tempRoot)
  }
  removeFile(metaFile)
  return { stopped: true, brokerPid: meta.brokerPid, browserPid: meta.browserPid }
}

/** Stop the cross-process shared Chromium host(s) for `lockDir` (specific `slot` when supplied, or all slots
 *  belonging to `lockDir` in parallel). Refuses entries whose `ownerPid` does not match when supplied. */
export async function shutdownSharedBrowser({
  lockDir = renderLockDir(),
  slot,
  ownerPid = 0,
  timeoutMs = 2_500,
  hardDeadlineMs = SIGNAL_HARD_DEADLINE_MS,
  signalMode = false,
} = {}) {
  if (slot !== undefined) {
    const metaFile = sharedMetaOf(lockDir, slot)
    const res = await shutdownSingleSharedBrowserMeta(metaFile, { ownerPid, timeoutMs, hardDeadlineMs, signalMode })
    return { ...res, slot }
  }
  const files = listSharedMetaFiles(lockDir)
  if (files.length === 0) return { stopped: false, reason: 'absent', slots: [] }
  const results = await Promise.all(files.map(async ({ slot: s, metaFile }) => ({
    slot: s,
    ...(await shutdownSingleSharedBrowserMeta(metaFile, { ownerPid, timeoutMs, hardDeadlineMs, signalMode })),
  })))
  const stopped = results.filter(r => r.stopped)
  if (stopped.length > 0) {
    return {
      stopped: true,
      count: stopped.length,
      brokerPid: stopped[0].brokerPid,
      browserPid: stopped[0].browserPid,
      slots: results,
    }
  }
  if (results.some(r => r.reason === 'owner-mismatch')) {
    return { stopped: false, reason: 'owner-mismatch', slots: results }
  }
  return { stopped: false, reason: 'absent', slots: results }
}

/** Stop the in-process shared Chromium for a specific slot or all slots (single-file `node --test` runs). */
export async function closeInProcessSharedBrowser(slot) {
  if (slot === undefined) {
    const allSlots = new Set([...inProcessSharedBySlot.keys(), ...inProcessClosingBySlot.keys()])
    if (allSlots.size === 0) return
    await Promise.allSettled([...allSlots].map(s => closeInProcessSharedBrowser(s)))
    return
  }
  const existing = inProcessClosingBySlot.get(slot)
  if (existing) return existing
  const cur = inProcessSharedBySlot.get(slot)
  if (!cur) return
  inProcessSharedBySlot.delete(slot)
  const pending = (async () => {
    try {
      await stop(cur.proc)
    } finally {
      if (cur.tempRoot && !childOrGroupAlive(cur.proc)) {
        try { rmSync(cur.tempRoot, { recursive: true, force: true, maxRetries: 3 }) } catch {}
        if (!existsSync(cur.tempRoot)) unregisterTemp(cur.tempRoot)
      }
      releaseGoneTemps()
      inProcessClosingBySlot.delete(slot)
    }
  })()
  inProcessClosingBySlot.set(slot, pending)
  return pending
}

async function invalidateSharedBrowser(shared, lockDir) {
  if (!shared) return
  const slot = shared.slot ?? 0
  if (shared.mode === 'in-process') {
    await closeInProcessSharedBrowser(slot)
  } else if (shared.mode === 'cross-process') {
    await shutdownSharedBrowser({ lockDir, slot, ownerPid: shared.ownerPid, timeoutMs: 2000 })
  }
}

async function spawnSharedBrowserHost({ binary, extraArgs, lockDir, slot = 0, metaFile, ownerPid, signal }) {
  signal?.throwIfAborted()
  const nonce = `${process.pid}-${randomBytes(4).toString('hex')}`
  const handshakeFile = `${metaFile}.${nonce}.init`
  const hostEnv = { ...process.env }
  delete hostEnv.NODE_TEST_CONTEXT
  delete hostEnv.IC_RENDER_TRACE
  hostEnv.IC_SHARED_BROWSER_CONFIG = JSON.stringify({
    binary,
    extraArgs,
    host: renderContext.getStore()?.host,
    lockDir,
    slot,
    metaFile,
    handshakeFile,
    ownerPid,
  })
  const child = spawn(process.execPath, [HELPER_FILE, '--shared-browser-host'], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: hostEnv,
  })
  let exitedInfo = null
  const onExitChild = (code, sig) => { exitedInfo = { code, sig } }
  child.once('exit', onExitChild)
  const deadline = performance.now() + 35_000
  try {
    for (;;) {
      signal?.throwIfAborted()
      const msg = readJsonQuiet(handshakeFile)
      if (msg) {
        if (msg.ok && msg.meta) {
          child.off('exit', onExitChild)
          child.unref()
          return msg.meta
        }
        throw new Error(msg.error || `shared Chromium host failed`)
      }
      if (exitedInfo) {
        // Re-check handshake file once in case the host wrote it right before exiting.
        const finalMsg = readJsonQuiet(handshakeFile)
        if (finalMsg?.error) throw new Error(finalMsg.error)
        throw new Error(`shared Chromium host exited early (code=${exitedInfo.code} signal=${exitedInfo.sig})`)
      }
      const left = deadline - performance.now()
      if (left <= 0) {
        try { killTree(child, 'SIGKILL') } catch {}
        throw new Error('timed out starting shared Chromium host')
      }
      await pause(Math.min(15, left), signal)
    }
  } catch (err) {
    if (signal?.aborted) {
      try { killTree(child, 'SIGTERM') } catch {}
    }
    throw err
  } finally {
    child.off('exit', onExitChild)
    removeFile(handshakeFile)
    removeFile(`${handshakeFile}.tmp`)
  }
}

async function acquireSharedBrowser({ binary, extraArgs = [], lockDir = renderLockDir(), slot = 0, signal } = {}) {
  signal?.throwIfAborted()
  const canonicalBin = canonicalPath(binary)
  const argsSig = JSON.stringify(extraArgs)
  const ownerPid = parseSharedOwnerPid()
  if (ownerPid && !pidGone(ownerPid)) {
    const metaFile = sharedMetaOf(lockDir, slot)
    const meta = readJsonQuiet(metaFile)
    if (
      meta?.v === 1
      && (meta.slot ?? 0) === slot
      && meta.ownerPid === ownerPid
      && meta.binary === canonicalBin
      && JSON.stringify(meta.extraArgs || []) === argsSig
      && validPid(meta.brokerPid) && !pidGone(meta.brokerPid)
      && validPid(meta.browserPid) && !pidGone(meta.browserPid)
    ) {
      const live = await probeSharedBrowser(meta.debugPort)
      if (live) {
        return { mode: 'cross-process', ...meta, slot, browserWsUrl: live.browserWsUrl, reused: true, stderrTail: () => '' }
      }
    }
    if (meta) await shutdownSharedBrowser({ lockDir, slot, timeoutMs: 2000 })
    const fresh = await spawnSharedBrowserHost({ binary, extraArgs, lockDir, slot, metaFile, ownerPid, signal })
    trace(`spawned shared ${binary} pid=${fresh.browserPid} brokerPid=${fresh.brokerPid} port=${fresh.debugPort} slot=${slot}`)
    return { mode: 'cross-process', ...fresh, slot, reused: false, stderrTail: () => '' }
  }

  // In-process shared Chromium (single-file runs or runs without scripts/run-tests.mjs).
  const existing = inProcessSharedBySlot.get(slot)
  if (
    existing
    && existing.binary === canonicalBin
    && existing.argsSig === argsSig
    && existing.proc.exitCode === null
    && existing.proc.signalCode === null
  ) {
    const live = await probeSharedBrowser(existing.debugPort)
    if (live) {
      return {
        mode: 'in-process',
        slot,
        browserPid: existing.proc.pid,
        debugPort: existing.debugPort,
        browserWsUrl: live.browserWsUrl,
        reused: true,
        stderrTail: existing.stderrTail,
      }
    }
  }
  if (existing) await closeInProcessSharedBrowser(slot)

  const tempRoot = makeRegisteredTemp('ic-shared-chrome-', { base: tmpdir(), worktree: REPO_ROOT, kind: 'render-root' })
  const userDataDir = join(tempRoot, 'chrome')
  let launched
  try {
    launched = await launchChromiumDirect({
      binary, userDataDir, extraArgs, tempRoots: systemTempRoots(), host: renderContext.getStore()?.host,
    })
    const { debugPort } = launched
    const live = await probeSharedBrowser(debugPort, 5000)
    if (!live) throw new Error('shared Chromium missing browser WebSocket debugger URL')
    launched.proc.sharedTempRoot = tempRoot
    launched.proc.unref()
    launched.proc.stderr?.unref?.()
    inProcessSharedBySlot.set(slot, {
      proc: launched.proc,
      slot,
      debugPort,
      browserWsUrl: live.browserWsUrl,
      binary: canonicalBin,
      argsSig,
      tempRoot,
      userDataDir,
      stderrTail: launched.stderrTail,
    })
    const resident = launched.proc.resident
    if (resident) {
      resident.watch = setInterval(() => {
        if (existsSync(resident.retire)) void closeInProcessSharedBrowser(slot)
      }, POLL_MS)
      resident.watch.unref()
    }
    if (!inProcessBeforeExitHooked) {
      inProcessBeforeExitHooked = true
      process.on('beforeExit', () => {
        if (inProcessSharedBySlot.size > 0) void closeInProcessSharedBrowser()
      })
    }
    return {
      mode: 'in-process',
      slot,
      browserPid: launched.proc.pid,
      debugPort,
      browserWsUrl: live.browserWsUrl,
      reused: false,
      stderrTail: launched.stderrTail,
    }
  } catch (err) {
    if (launched?.proc) await stop(launched.proc)
    try { rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 }) } catch {}
    if (!existsSync(tempRoot)) unregisterTemp(tempRoot)
    throw err
  }
}

function stopSharedLease(procHandle) {
  let pending = stopping.get(procHandle)
  if (!pending) {
    const lease = procHandle[SHARED_LEASE]
    pending = disposeSharedLease(lease)
    stopping.set(procHandle, pending)
  }
  return pending
}

async function disposeSharedLease(lease) {
  if (!lease || lease.disposed) return
  lease.disposed = true
  for (const ws of [...lease.pageSockets]) {
    try { ws.close() } catch {}
  }
  lease.pageSockets.clear()
  activeSharedLeases.delete(lease)
  syncSignalHandlers()
  let healthy = true
  try {
    await lease.browserCdp.send('Target.disposeBrowserContext', { browserContextId: lease.browserContextId }, 5_000)
    trace(`shared dispose context=${lease.browserContextId} port=${lease.shared.debugPort} slot=${lease.slot}`)
  } catch (err) {
    const msg = String(err?.message || '')
    if (!msg.includes('Failed to find context')) healthy = false
    trace(`shared dispose failed context=${lease.browserContextId} slot=${lease.slot}: ${msg}`)
  } finally {
    lease.browserCdp.close()
    if (lease.procHandle) lease.procHandle.exitCode = 0
  }
  if (!healthy) await invalidateSharedBrowser(lease.shared, lease.lockDir)
}

async function disposeRenderLeases(leases) {
  if (!leases?.size) return
  const list = [...leases]
  leases.clear()
  await Promise.allSettled(list.map(lease => stopSharedLease(lease.procHandle)))
}

async function openSharedLease({ binary, extraArgs = [], signal, lockDir, slot = 0, ctx }) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const shared = await acquireSharedBrowser({ binary, extraArgs, lockDir, slot, signal })
    let browserCdp
    let browserContextId = ''
    try {
      browserCdp = await connectCdpWs(shared.browserWsUrl, { signal })
      // Per-slot exclusive invariant: each slot has its own shared Chromium host and at most one holder at a time.
      // When this process holds zero active leases on this slot's browser, any leftover anonymous contexts belong
      // to an earlier crashed/SIGKILLed worker on the same slot and can be safely swept without disturbing other slots.
      const activeOnSameBrowser = [...activeSharedLeases].some(l => l.shared.debugPort === shared.debugPort)
      if (!activeOnSameBrowser) {
        const listed = await browserCdp.send('Target.getBrowserContexts', {}, 5_000).catch(() => ({ browserContextIds: [] }))
        for (const leftover of listed?.browserContextIds || []) {
          trace(`shared sweep orphan context=${leftover} port=${shared.debugPort} slot=${slot}`)
          await browserCdp.send('Target.disposeBrowserContext', { browserContextId: leftover }, 5_000).catch(() => {})
        }
      }
      const created = await browserCdp.send('Target.createBrowserContext', { disposeOnDetach: true }, 10_000)
      browserContextId = created.browserContextId
      const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank', browserContextId }, 10_000)
      const lease = {
        shared,
        lockDir,
        slot,
        browserContextId,
        initialTargetId: targetId,
        browserCdp,
        pageSockets: new Set(),
        disposed: false,
      }
      const procHandle = {
        [SHARED_LEASE]: lease,
        pid: shared.browserPid,
        shared: true,
        slot,
        browserContextId,
        debugPort: shared.debugPort,
        exitCode: null,
        signalCode: null,
      }
      lease.procHandle = procHandle
      activeSharedLeases.add(lease)
      syncSignalHandlers()
      sharedDevToolsPorts.add(shared.debugPort)
      ctx?.leases?.add(lease)
      if (shared.reused) trace(`shared reuse pid=${shared.browserPid} port=${shared.debugPort} slot=${slot} context=${browserContextId}`)
      else trace(`shared ready pid=${shared.browserPid} port=${shared.debugPort} slot=${slot} context=${browserContextId}`)
      return {
        proc: procHandle,
        stderrTail: shared.stderrTail,
        shared: true,
        slot,
        browserContextId,
        debugPort: shared.debugPort,
      }
    } catch (err) {
      if (browserContextId && browserCdp) {
        await browserCdp.send('Target.disposeBrowserContext', { browserContextId }, 2_000).catch(() => {})
      }
      browserCdp?.close()
      if (attempt === 0 && shared.reused && !signal?.aborted) {
        trace(`shared reuse failed slot=${slot} (${err.message}); respawning shared Chromium`)
        await invalidateSharedBrowser(shared, lockDir)
        continue
      }
      throw err
    }
  }
}

const devToolsPortFile = userDataDir => join(userDataDir, 'DevToolsActivePort')

/** The DevTools port a Chromium bound for itself, 0 until it listens. With --remote-debugging-port=0 it then writes the
 *  port and the path of its browser WebSocket into its profile; without both lines the file is still being written. */
export function readDevToolsPort(userDataDir) {
  let text
  try { text = readFileSync(devToolsPortFile(userDataDir), 'utf8') } catch { return 0 }
  const port = Number(/^(\d+)\r?\n\/devtools\/browser\/\S/.exec(text)?.[1])
  return port >= 1 && port <= 65535 ? port : 0
}

/**
 * Start a Chromium of its own. It binds its DevTools port itself (port 0) and says which one it got, so no other process
 * can take the port in between (#395). With a port chosen beforehand that did happen: Chromium then listens on [::1]
 * without an error, and everybody who polls 127.0.0.1 waits in vain or talks to a stranger.
 */
async function launchChromiumDirect({ binary, userDataDir, extraArgs = [], tempRoots = systemTempRoots(), host }) {
  currentRenderSignal()?.throwIfAborted()
  let resident
  if (host) {
    // The prior broker can die after we obtained the token but before the first page opens (#253).
    readResident(host.dir)
    const owner = tryClaim(host.dir, { ...host.holder, pid: process.pid, claimedAt: Date.now() })
    if (!owner) throw new Error(`Chromium quota slot already occupied: ${basename(host.dir)}`)
    if (!existsSync(host.claim)) {
      dropClaim(host.dir, owner)
      throw new Error('Chromium quota claim lost during startup')
    }
    resident = { dir: host.dir, owner, retire: join(host.dir, owner, 'retire') }
  }
  let proc
  try {
    // Chromium leaves the file behind when it ends. In a profile used before it names the port of the previous one.
    rmSync(devToolsPortFile(userDataDir), { force: true })
    proc = spawn(binary, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-gpu',
      // --headless=new still plays page audio (e.g. Web Audio notification chimes) through the host's speakers.
      '--mute-audio',
      // Without these, macOS Chrome blocks the first HTTP request on a Keychain prompt nobody sees.
      '--use-mock-keychain', '--password-store=basic', '--hide-scrollbars', ...extraArgs, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' })
  } catch (err) {
    if (resident) dropClaim(resident.dir, resident.owner)
    throw err
  }
  if (resident) {
    proc.resident = resident
    writeHolderInfo({ ...resident, holder: { ...host.holder, pid: process.pid, browserPid: proc.pid, userDataDir, claimedAt: Date.now() } })
  }
  proc.gracefulStop = true
  proc.processGroup = process.platform !== 'win32'
  proc.killTree = signal => killTree(proc, signal)
  proc.chromeSingletonLookup = { userDataDir, tempRoots }
  trackChild(proc)
  // Synchronously after the spawn: the browser (its whole group) joins this test process as a holder of the root.
  registerRenderRoot(userDataDir, tempRoots, proc.pid ? [{ pid: proc.pid, group: proc.processGroup }] : [])
  let stderr = ''
  proc.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); trace(`chromium: ${String(d).trim().slice(0, 300)}`) })
  proc.once('error', e => { stderr += `\nspawn error: ${e.message}` })
  trace(`spawned ${binary} pid=${proc.pid} processGroup=${proc.processGroup}`)
  const tail = () => stderr.trim().split('\n').slice(-12).join('\n')
  let debugPort = 0
  try {
    await waitFor(async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw Object.assign(new Error(`Chromium exited before DevTools came up (code=${proc.exitCode} signal=${proc.signalCode})`), { fatal: true })
      }
      debugPort ||= readDevToolsPort(userDataDir)
      if (!debugPort) throw new Error('Chromium has not reported a DevTools port yet (no DevToolsActivePort in its profile)')
      return (await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/list`, {}, 3000)).json()).some(t => t.type === 'page')
    }, 'chromium')
  } catch (e) {
    trackChromeSingleton(proc, userDataDir, tempRoots)
    await stop(proc)
    throw new Error(`${e.message}\n--- ${binary} stderr (tail) ---\n${tail()}`)
  }
  trackChromeSingleton(proc, userDataDir, tempRoots)
  trace(`chromium pid=${proc.pid} DevTools port=${debugPort}`)
  proc.debugPort = debugPort
  return { proc, stderrTail: tail, shared: false, debugPort }
}

/** Launch headless Chromium (or lease an isolated BrowserContext on the shared slot Chromium inside renderTest).
 *  Pass `isolatedBrowser: true` (here or on renderTest) to force a dedicated cold Chromium process.
 *  The returned `debugPort` (also `proc.debugPort`) is the port Chromium really listens on; it cannot be chosen (#395). */
export async function launchChromium(options = {}) {
  const { binary, userDataDir, extraArgs = [], tempRoots, isolatedBrowser = false, sharedBrowser } = options
  if ('debugPort' in options) {
    throw new TypeError('launchChromium() takes no debugPort: Chromium binds its own. Open the page with openPage(browser.debugPort)')
  }
  // #367: also reached from the child processes of a test, where the guard itself is not loaded.
  if (tierForbidsBrowser() && isInstalledBrowser(binary || findChromium())) {
    throw new Error(`a test of tier ${process.env.IC_TEST_TIER} starts a real browser; its first line must be "// @tier render"`)
  }
  const hasCustomTempRoots = tempRoots !== undefined
  const ctx = renderContext.getStore()
  if (shouldUseSharedBrowser({ binary, extraArgs, isolatedBrowser, sharedBrowser, hasCustomTempRoots, ctx })) {
    return openSharedLease({
      binary,
      extraArgs,
      signal: ctx?.signal,
      lockDir: ctx?.lockDir || renderLockDir(),
      slot: ctx?.slot ?? 0,
      ctx,
    })
  }
  // A dedicated launch can follow a shared context in the same test. Borrow a genuinely free token
  // without queuing behind another slot holder (which could deadlock). Otherwise vacate our idle host.
  let spare
  let host = ctx?.host
  if (host && readResident(host.dir)) {
    spare = await waitForSlot({
      ...ctx.quota, start: performance.now(), signal: ctx.signal, stage: 'quota', spare: true,
      holder: { ...host.holder, hostKey: undefined },
    })
    if (spare) {
      trace(`lock quota acquired owner=${spare.owner} token=${spare.slot}/${spare.slots} waited=0ms quota=${spare.ns}`)
      host = { dir: spare.dir + '.host', holder: spare.holder, claim: join(spare.dir, spare.owner) }
    } else {
      if ([...ctx.leases].some(l => !l.disposed)) throw new Error('No spare Chromium quota for simultaneous isolated launch')
      await closeInProcessSharedBrowser(ctx.slot)
      await shutdownSharedBrowser({ lockDir: ctx.lockDir, slot: ctx.slot, ownerPid: parseSharedOwnerPid() })
    }
  }
  try {
    // A cold browser never qualifies for shared reuse, including between body completion and a t.after stop.
    if (host) host = { ...host, holder: { ...host.holder, hostKey: undefined } }
    const browser = await launchChromiumDirect({
      binary, userDataDir, extraArgs, host,
      tempRoots: hasCustomTempRoots ? tempRoots : systemTempRoots(),
    })
    browser.proc.spare = spare
    sharedDevToolsPorts.delete(browser.debugPort)
    return browser
  } catch (err) {
    spare?.release()
    throw err
  }
}

/** The BrowserContext a caller of openPage() means, undefined for a Chromium of its own. Two leases of one test share the
 *  port of their browser, and without a lease the port leads to the context all tests have in common: both are errors. */
function leaseBehind(browser, debugPort) {
  if (typeof browser !== 'number') {
    const lease = (browser.proc ?? browser)[SHARED_LEASE]
    if (lease?.disposed) throw new Error('openPage(): this browser has been stopped')
    return lease
  }
  const leases = [...activeSharedLeases].filter(lease => lease.shared.debugPort === debugPort)
  if (leases.length > 1) {
    throw new Error(`openPage(${debugPort}): ${leases.length} browsers of this process share that port, pass the one from launchChromium() instead`)
  }
  if (!leases.length && sharedDevToolsPorts.has(debugPort)) throw new Error(`openPage(${debugPort}): the browser on that port has been stopped`)
  return leases[0]
}

/**
 * Minimal CDP client over the initial about:blank page target, a second tab (`newTab`: own page, script realm and
 * connections, shared storage within the same BrowserContext), or an explicit `targetId`. Every call is bounded.
 * `browser` is what launchChromium() returned, or its `debugPort` while no second browser is open.
 */
export async function openPage(browser, { newTab = false, targetId } = {}) {
  const debugPort = typeof browser === 'number' ? browser : browser?.debugPort
  if (!Number.isInteger(debugPort) || debugPort <= 0) throw new TypeError('openPage() needs the browser from launchChromium() or its debugPort')
  const lease = leaseBehind(browser, debugPort)
  let wsUrl
  if (lease) {
    let tid = targetId || lease.initialTargetId
    if (!targetId && newTab) {
      const created = await lease.browserCdp.send('Target.createTarget', {
        url: 'about:blank',
        browserContextId: lease.browserContextId,
      })
      tid = created.targetId
    }
    wsUrl = await waitForTargetWsUrl(lease.shared.debugPort, tid)
  } else if (targetId) {
    wsUrl = await waitForTargetWsUrl(debugPort, targetId)
  } else {
    const target = newTab
      ? await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()
      : (await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(t => t.type === 'page')
    wsUrl = target?.webSocketDebuggerUrl
  }
  if (!wsUrl) throw new Error('no page target in Chromium')
  const client = await connectCdpWs(wsUrl, { signal: currentRenderSignal() })
  if (lease) {
    lease.pageSockets.add(client.ws)
    client.ws.addEventListener('close', () => lease.pageSockets.delete(client.ws))
  }
  const send = (method, params = {}, timeoutMs) => {
    // Keep tabs opened via page-level Target.createTarget inside the lease's isolated BrowserContext so
    // same-context localStorage sharing and background visibilityState transitions match a standalone browser.
    if (lease && method === 'Target.createTarget' && params?.browserContextId === undefined) {
      return client.send(method, { ...params, browserContextId: lease.browserContextId }, timeoutMs)
    }
    return client.send(method, params, timeoutMs)
  }
  const evaluate = async expression => {
    const evalTimeout = waitEvalTimeout.getStore()
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, evalTimeout)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed')
    return r.result.value
  }
  return { send, evaluate, close: () => { lease?.pageSockets.delete(client.ws); client.close() } }
}

export async function rpc(base, name, input) {
  const res = await fetchBounded(`${base}/api/rpc/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ input }),
  }, 10000)
  if (res.status !== 200) throw new Error(`${name} -> HTTP ${res.status}`)
  return res.json()
}

/** On test abort (timeout / cancel) kill the children right away, so a stuck test body cannot keep the file alive. */
export function killOnAbort(signal, procs) {
  const onAbort = () => { for (const p of procs()) { void stop(p) } }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  return () => signal?.removeEventListener('abort', onAbort)
}

// ---- Detached cross-process shared Chromium host CLI (--shared-browser-host) --------------------------------
async function runSharedBrowserHost() {
  process.stdout.on('error', () => {})
  process.stderr.on('error', () => {})
  const cfg = JSON.parse(process.env.IC_SHARED_BROWSER_CONFIG || '{}')
  const { binary, extraArgs = [], lockDir, slot = 0, metaFile, handshakeFile, ownerPid, host } = cfg
  const writeAtomic = (dest, payload) => {
    const tmp = `${dest}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, dest)
  }
  const reply = payload => {
    if (!handshakeFile) return
    try { writeAtomic(handshakeFile, payload) } catch {}
  }
  if (!binary || !metaFile || !validPid(ownerPid)) {
    reply({ ok: false, error: 'invalid shared browser host config' })
    process.exit(2)
  }
  if (pidGone(ownerPid)) {
    reply({ ok: false, error: `owner pid ${ownerPid} is already gone` })
    process.exit(0)
  }

  let tempRoot = ''
  let browser = null
  let watchdog = null
  let shuttingDown = false

  const shutdown = async (reason, sig = null) => {
    if (shuttingDown) {
      if (sig && browser?.proc && childOrGroupAlive(browser.proc)) sendChildSignal(browser.proc, 'SIGKILL')
      return
    }
    shuttingDown = true
    if (watchdog) clearInterval(watchdog)
    const proc = browser?.proc
    if (proc) {
      const grace = sig ? SIGNAL_GRACE_MS : 1500
      let deadlineTimer
      const hard = new Promise(resolve => { deadlineTimer = setTimeout(resolve, sig ? SIGNAL_HARD_DEADLINE_MS : 2500) })
      await Promise.race([stop(proc, 'SIGTERM', grace).catch(() => {}), hard])
      clearTimeout(deadlineTimer)
      if (childOrGroupAlive(proc)) {
        sendChildSignal(proc, 'SIGKILL')
        await waitPidOrGroupGone(proc.pid, proc.processGroup === true, 500)
      }
    }
    if (tempRoot && (!proc || !childOrGroupAlive(proc))) {
      try { rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 }) } catch {}
      if (!existsSync(tempRoot)) unregisterTemp(tempRoot)
    }
    removeFile(metaFile)
    releaseGoneTemps()
    process.exit(0)
  }

  sharedHostSignalHandler = sig => { void shutdown(`signal:${sig}`, sig) }
  syncSignalHandlers()

  try {
    tempRoot = makeRegisteredTemp('ic-shared-chrome-', { base: tmpdir(), worktree: REPO_ROOT, kind: 'render-root' })
    const userDataDir = join(tempRoot, 'chrome')
    browser = await launchChromiumDirect({ binary, userDataDir, extraArgs, tempRoots: systemTempRoots(), host })
    const { debugPort } = browser
    const live = await probeSharedBrowser(debugPort, 5_000)
    if (!live) throw new Error('shared Chromium missing /json/version webSocketDebuggerUrl')
    if (pidGone(ownerPid)) {
      reply({ ok: false, error: `owner pid ${ownerPid} exited during startup` })
      await shutdown('owner-exited-during-startup')
      return
    }
    const meta = {
      v: 1,
      slot: Number.isInteger(slot) && slot >= 0 ? slot : 0,
      brokerPid: process.pid,
      browserPid: browser.proc.pid,
      ownerPid,
      debugPort,
      browserWsUrl: live.browserWsUrl,
      binary: canonicalPath(binary),
      extraArgs,
      tempRoot: canonicalPath(tempRoot),
      userDataDir: canonicalPath(userDataDir),
      chromeSingleton: browser.proc.chromeSingleton || '',
      lockDir: canonicalPath(lockDir || ''),
      startedAt: Date.now(),
    }
    writeAtomic(metaFile, meta)
    browser.proc.once('exit', () => { void shutdown('browser-exited') })
    watchdog = setInterval(() => {
      if (pidGone(ownerPid)) void shutdown('owner-exited')
      else if (browser.proc.resident && existsSync(browser.proc.resident.retire)) void shutdown('quota-handoff')
    }, 50)
    reply({ ok: true, meta })
  } catch (err) {
    reply({ ok: false, error: String(err?.message || err) })
    await shutdown('startup-failed')
  }
}

const isSharedBrowserHostMain = () => {
  if (!process.argv.includes('--shared-browser-host')) return false
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(HELPER_FILE) } catch { return false }
}

if (isSharedBrowserHostMain()) {
  void runSharedBrowserHost()
}
