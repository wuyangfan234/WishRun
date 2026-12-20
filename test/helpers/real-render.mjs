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
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync,
  rmSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'

const T0 = Date.now()
/** IC_RENDER_TRACE=1 for all steps, or lock for just the inter-process timeline. */
export function trace(msg) {
  const mode = process.env.IC_RENDER_TRACE
  if (!mode || (mode === 'lock' && !msg.startsWith('lock '))) return
  process.stderr.write(`[render ${new Date().toISOString()} +${Date.now() - T0}ms pid=${process.pid} ${basename(process.argv[1] || '')}] ${msg}\n`)
}

// ---- Render lock (#143, multi-slot semaphore #253) ----------------------------------------------------------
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
const STALE_MS = 150_000
// FIFO wait = hold times queued ahead (#143: max 50s alone, 55s with three worktrees in parallel; old max 118s).
// The budget keeps the per-test Node timeout (wait + body) well inside the 900s gate. IC_RENDER_LOCK_WAIT_MS overrides.
const DEFAULT_WAIT_MS = 240_000
const TICKET_STALE_MS = 30_000
const HEARTBEAT_MS = 1_000
const POLL_MS = 50
const MAX_RENDER_SLOTS = 16
const LOCK_PREFIX = `infinite-code-render-${process.getuid?.() ?? 'local'}-`
const NAMESPACE_ENTRY = new RegExp(
  `^${LOCK_PREFIX}[0-9a-f]{12}\\.lock(?:(\\.queue)|(?:\\.slot-[1-9]\\d*)?(\\.browser\\.json(?:\\.[A-Za-z0-9._-]+)?|-\\w{6})?)$`
)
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

function lockWaitMs() {
  const ms = Number(process.env.IC_RENDER_LOCK_WAIT_MS ?? DEFAULT_WAIT_MS)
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
function tryClaim(dir) {
  const staging = mkdtempSync(dir + '-')
  const owner = `${process.pid}-${Date.now()}-${staging.slice(-6)}`
  try {
    mkdirSync(join(staging, owner))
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
  try { rmdirSync(join(dir, owner)) } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
  try { rmdirSync(dir) } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
  }
  return true
}

function pidGone(pid) {
  try { process.kill(pid, 0); return false } catch (err) { return err.code === 'ESRCH' }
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
function enqueue(queue) {
  for (let attempt = 1; ; attempt++) {
    let seq = 0
    for (const name of listDir(queue)) seq = Math.max(seq, Number(TICKET.exec(name)?.[1] ?? 0))
    const ticket = `${String(seq + 1).padStart(12, '0')}-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}`
    // Not recursive: a lock whose parent directory was removed must fail instead of resurrecting the tree.
    try { mkdirSync(queue) } catch (err) { if (err.code !== 'EEXIST') throw err }
    try {
      closeSync(openSync(join(queue, ticket), 'wx'))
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
  for (const name of listDir(root)) {
    const entry = NAMESPACE_ENTRY.exec(name)
    if (!entry) continue
    const path = join(root, name)
    const isQueue = entry[1] === '.queue'
    const suffix = entry[2] || ''
    try {
      if (isQueue) tidyQueue(path)
      else if (suffix === '.browser.json') sweepSharedBrowserMeta(path)
      else if (suffix.startsWith('.browser.json.')) {
        const tail = suffix.slice('.browser.json.'.length)
        const tmpPid = Number(tail.split(/[.-]/)[0])
        const orphan = (validPid(tmpPid) && pidGone(tmpPid)) || Date.now() - statSync(path).mtimeMs >= STALE_MS
        if (orphan) removeFile(path)
      } else if (suffix) {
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

export async function acquireRenderLock({
  signal,
  dir = renderLockDir(),
  timeoutMs = lockWaitMs(),
  slots = resolveRenderSlots(),
} = {}) {
  signal?.throwIfAborted()
  const maxSlots = resolveRenderSlots({ slots })
  const start = performance.now()
  const queue = queueOf(dir)
  const ns = basename(dir)
  if (!sweptRoots.has(dirname(dir))) {
    sweptRoots.add(dirname(dir))
    sweepRenderLocks(dirname(dir))
  }
  let ticket = enqueue(queue)
  let beat = Date.now()
  const leave = () => {
    if (ticket && removeFile(join(queue, ticket))) trace(`lock dequeued ticket=${ticket} ns=${ns}`)
    ticket = undefined
  }
  const quit = () => { leave(); removeQueueIfEmpty(queue) }
  onExit(quit)
  trace(`lock enqueued ticket=${ticket} slots=${maxSlots} ns=${ns}`)
  let lastOwnersKey = ''
  let lastOwnersList = []
  let ahead = []
  try {
    for (;;) {
      signal?.throwIfAborted()
      if (Date.now() - beat >= HEARTBEAT_MS) {
        beat = Date.now()
        touch(join(queue, ticket))
      }
      const live = liveTickets(queue)
      const position = live.indexOf(ticket)
      if (position < 0) {
        // Dropped as stale while this process was stalled: go to the back of the line.
        ticket = enqueue(queue)
        beat = Date.now()
        trace(`lock requeued ticket=${ticket} slots=${maxSlots} ns=${ns}`)
        continue
      }
      ahead = live.slice(0, position)
      const activeOwners = []
      for (let slot = 0; slot < maxSlots; slot++) {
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
            trace(`lock reclaim owner=${owner} reason=${reason} slot=${slot}/${maxSlots} ns=${ns}`)
            dropClaim(targetDir, owner)
            owner = undefined
            dirExists = false
          }
        }
        if (position === 0 && !owner) {
          if (dirExists) removeQueueIfEmpty(targetDir)
          const mine = tryClaim(targetDir)
          if (mine) {
            leave()
            removeQueueIfEmpty(queue)
            const acquired = performance.now()
            const release = () => {
              offExit(release)
              if (dropClaim(targetDir, mine)) {
                trace(`lock released owner=${mine} slot=${slot}/${maxSlots} held=${Math.round(performance.now() - acquired)}ms ns=${ns}`)
              }
              tidyQueue(queue)
            }
            release.slot = slot
            release.slots = maxSlots
            release.slotDir = targetDir
            release.owner = mine
            onExit(release)
            trace(`lock acquired owner=${mine} slot=${slot}/${maxSlots} waited=${Math.round(acquired - start)}ms ns=${ns}`)
            return release
          }
          try { [owner] = readdirSync(targetDir) } catch (err) { if (err.code !== 'ENOENT') throw err }
        }
        if (owner) activeOwners.push({ slot, owner })
      }
      if (activeOwners.length > 0) {
        const ownersKey = activeOwners.map(o => `${o.slot}:${o.owner}`).join(',')
        if (ownersKey !== lastOwnersKey) {
          trace(`lock queued owner=${activeOwners[0].owner} owners=${ownersKey} busy=${activeOwners.length}/${maxSlots} ahead=${ahead.length} ns=${ns}`)
          lastOwnersKey = ownersKey
          lastOwnersList = activeOwners
        }
      }
      const left = timeoutMs - (performance.now() - start)
      if (left <= 0) break
      await pause(Math.min(POLL_MS, left), signal)
    }
    const ownerSummary = maxSlots === 1
      ? `owner pid-timestamp-id=${lastOwnersList[0]?.owner}`
      : `owners(slots=${maxSlots})=${lastOwnersList.map(o => `slot${o.slot}:${o.owner}`).join(', ') || 'none'}`
    throw new Error(`timed out after ${timeoutMs}ms waiting for render lock ${dir} (${ownerSummary}; `
      + `${ahead.length} queued ahead${ahead.length ? ': ' + ahead.join(', ') : ''})`)
  } finally {
    offExit(quit)
    if (ticket) {
      leave()
      tidyQueue(queue)
    }
  }
}

let inProcessAfterRegistered = false
function ensureInProcessAfterHook() {
  if (inProcessAfterRegistered) return
  inProcessAfterRegistered = true
  try { after(() => closeInProcessSharedBrowser()) } catch {}
}

/** Acquire before ports, kernel or in-process server. Keep the original active
 *  budget for killOnAbort, and hold the lock through the body's entire finally. */
export function renderTest(name, { timeout = 120_000, isolatedBrowser = false, ...options } = {}, body) {
  if (timeout >= STALE_MS) throw new RangeError('render timeout must be shorter than the lock lifetime')
  ensureInProcessAfterHook()
  const waitMs = lockWaitMs()
  const slots = resolveRenderSlots()
  return test(name, { ...options, timeout: waitMs + timeout }, async t => {
    const lockDir = renderLockDir()
    const release = await acquireRenderLock({ signal: t.signal, dir: lockDir, timeoutMs: waitMs, slots })
    const leases = new Set()
    try {
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(timeout)])
      const ctx = {
        signal,
        lockDir,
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

/** n distinct free ports (all listeners stay open until every port is assigned, so none repeats). */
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
    if (!childOrGroupAlive(proc)) untrackChild(proc)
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
const virtualPortLeases = new Map()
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
  const [debugPort] = await freePorts(1)
  let launched
  try {
    launched = await launchChromiumDirect({ binary, debugPort, userDataDir, extraArgs, tempRoots: systemTempRoots() })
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
  if (virtualPortLeases.get(lease.virtualDebugPort) === lease) virtualPortLeases.delete(lease.virtualDebugPort)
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

async function openSharedLease({ binary, debugPort, extraArgs = [], signal, lockDir, slot = 0, ctx }) {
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
        virtualDebugPort: debugPort,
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
      virtualPortLeases.set(debugPort, lease)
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

async function launchChromiumDirect({ binary, debugPort, userDataDir, extraArgs = [], tempRoots = systemTempRoots() }) {
  currentRenderSignal()?.throwIfAborted()
  const proc = spawn(binary, ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-gpu',
    // --headless=new still plays page audio (e.g. Web Audio notification chimes) through the host's speakers.
    '--mute-audio',
    // Without these, macOS Chrome blocks the first HTTP request on a Keychain prompt nobody sees.
    '--use-mock-keychain', '--password-store=basic', '--hide-scrollbars', ...extraArgs, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' })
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
  try {
    await waitFor(async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw Object.assign(new Error(`Chromium exited before DevTools came up (code=${proc.exitCode} signal=${proc.signalCode})`), { fatal: true })
      }
      return (await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/list`, {}, 3000)).json()).some(t => t.type === 'page')
    }, 'chromium')
  } catch (e) {
    trackChromeSingleton(proc, userDataDir, tempRoots)
    await stop(proc)
    throw new Error(`${e.message}\n--- ${binary} stderr (tail) ---\n${tail()}`)
  }
  trackChromeSingleton(proc, userDataDir, tempRoots)
  return { proc, stderrTail: tail, shared: false, debugPort }
}

/** Launch headless Chromium (or lease an isolated BrowserContext on the shared slot Chromium inside renderTest).
 *  Pass `isolatedBrowser: true` (here or on renderTest) to force a dedicated cold Chromium process. */
export async function launchChromium(options = {}) {
  const { binary, debugPort, userDataDir, extraArgs = [], tempRoots, isolatedBrowser = false, sharedBrowser } = options
  const hasCustomTempRoots = tempRoots !== undefined
  const ctx = renderContext.getStore()
  if (shouldUseSharedBrowser({ binary, extraArgs, isolatedBrowser, sharedBrowser, hasCustomTempRoots, ctx })) {
    return openSharedLease({
      binary,
      debugPort,
      extraArgs,
      signal: ctx?.signal,
      lockDir: ctx?.lockDir || renderLockDir(),
      slot: ctx?.slot ?? 0,
      ctx,
    })
  }
  return launchChromiumDirect({
    binary,
    debugPort,
    userDataDir,
    extraArgs,
    tempRoots: hasCustomTempRoots ? tempRoots : systemTempRoots(),
  })
}

/**
 * Minimal CDP client over the initial about:blank page target, a second tab (`newTab`: own page, script realm and
 * connections, shared storage within the same BrowserContext), or an explicit `targetId`. Every call is bounded.
 */
export async function openPage(debugPort, { newTab = false, targetId } = {}) {
  const lease = virtualPortLeases.get(debugPort)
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
  const { binary, extraArgs = [], lockDir, slot = 0, metaFile, handshakeFile, ownerPid } = cfg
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
    const [debugPort] = await freePorts(1)
    browser = await launchChromiumDirect({ binary, debugPort, userDataDir, extraArgs, tempRoots: systemTempRoots() })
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
