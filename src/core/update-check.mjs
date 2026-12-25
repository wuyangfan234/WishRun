import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { acquireDataDirLock } from '../lock.mjs'
import { BRAND_NAME } from '../shared/brand.mjs'
import { VERSION } from '../shared/version.mjs'

export const PUBLIC_REPO = 'wuyangfan234/WishRun'
export const PUBLIC_API = `https://api.github.com/repos/${PUBLIC_REPO}`
const RELEASES = `https://github.com/${PUBLIC_REPO}/releases/`
const DAY = 24 * 60 * 60 * 1000
const MIN_INTERVAL = 30_000
const STABLE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/

// Only stable versions participate. Build metadata has no precedence.
export function compareSemver(a, b) {
  const left = typeof a === 'string' && STABLE.exec(a)
  const right = typeof b === 'string' && STABLE.exec(b)
  if (!left || !right) return null
  for (let i = 1; i <= 3; i++) {
    if (left[i] !== right[i]) return BigInt(left[i]) > BigInt(right[i]) ? 1 : -1
  }
  return 0
}

function releaseInfo(tag, name, url, publishedAt) {
  const latestTag = typeof tag === 'string' && STABLE.test(tag) ? tag : null
  return {
    latestVersion: latestTag?.replace(/^v/, '') ?? null,
    latestTag,
    releaseName: latestTag && typeof name === 'string' ? name : null,
    releaseUrl: latestTag && typeof url === 'string' && url.startsWith(RELEASES) ? url : RELEASES + 'latest',
    publishedAt: latestTag && typeof publishedAt === 'string' ? publishedAt : null,
  }
}

async function fetchLatest(fetchImpl, signal, canCheck) {
  const options = {
    method: 'GET', credentials: 'omit', redirect: 'error', signal,
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': `${BRAND_NAME}/${VERSION}` },
  }
  let response = await fetchImpl(PUBLIC_API + '/releases/latest', options)
  const tags = response.status === 404
  if (tags) {
    await response.body?.cancel()
    signal.throwIfAborted()
    if (!canCheck()) return releaseInfo()
    response = await fetchImpl(PUBLIC_API + '/tags?per_page=30', options)
  }
  if (response.status !== 200) {
    await response.body?.cancel()
    return { lastError: `HTTP ${response.status}` }
  }
  const data = await response.json()
  if (tags) {
    if (!Array.isArray(data)) return { lastError: 'Invalid response' }
    let highest = null
    for (const tag of data) {
      if (tag?.draft || tag?.prerelease || typeof tag?.name !== 'string' || !tag.name.startsWith('v') || !STABLE.test(tag.name)) continue
      if (highest === null || compareSemver(tag.name, highest) === 1) highest = tag.name
    }
    return releaseInfo(highest)
  }
  if (data?.draft || data?.prerelease) return releaseInfo()
  if (typeof data?.tag_name !== 'string') return { lastError: 'Invalid response' }
  return releaseInfo(data.tag_name, data.name, data.html_url, data.published_at)
}

function validTimes({ checkedAt, lastManualAt }, now) {
  return Number.isSafeInteger(checkedAt) && checkedAt >= 0 && checkedAt <= now &&
    (lastManualAt === null || (Number.isSafeInteger(lastManualAt) && lastManualAt >= 0 && lastManualAt <= checkedAt))
}

// hrtime uses the host monotonic clock shared by the kernel and CLI.
// Resolve the optional boot marker lazily, so startup and automatic checks never probe it.
let boot
function readManualClock() {
  if (boot === undefined) {
    boot = null
    try {
      const id = process.platform === 'linux' ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')
        : process.platform === 'darwin' ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'],
          { encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] }) : ''
      if (id.trim()) boot = createHash('sha256').update(id.trim()).digest('hex')
    } catch { /* Restricted hosts can still detect a reset when the tick count decreases. */ }
  }
  return { boot, ms: Number(process.hrtime.bigint() / 1_000_000n) }
}

function readCache(file) {
  try {
    const raw = readFileSync(file, 'utf8')
    const { rev, checkedAt, lastManualAt = null, lastManualClock: stamp, lastError,
      latestTag, latestVersion, releaseName, releaseUrl, publishedAt } = JSON.parse(raw)
    if (lastError !== null && (typeof lastError !== 'string' || !/^(?:Network error|Invalid response|Timeout|HTTP \d{3})$/.test(lastError))) return null
    if (typeof releaseUrl !== 'string' || (releaseName !== null && typeof releaseName !== 'string') ||
        (publishedAt !== null && typeof publishedAt !== 'string')) return null
    const info = releaseInfo(latestTag, releaseName, releaseUrl, publishedAt)
    if (latestTag !== info.latestTag || latestVersion !== info.latestVersion || (lastError && latestTag)) return null
    const lastManualClock = Number.isSafeInteger(stamp?.ms) && stamp.ms >= 0 &&
      (stamp.boot === null || typeof stamp.boot === 'string') ? { boot: stamp.boot, ms: stamp.ms } : null
    // Legacy files have no revision. Compare their original contents until the next write.
    return { rev: typeof rev === 'string' && rev ? rev : raw, result: { ...info, checkedAt, lastManualAt, lastManualClock, lastError } }
  } catch { /* Missing or damaged caches are cold starts. */ }
  return null
}

function writeCache(dataDir, file, result) {
  const rev = randomUUID()
  const temp = `${file}.${rev}.tmp`
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(temp, JSON.stringify({ rev, ...result }), { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
    return true
  } catch {
    // A read-only data directory must not break checks or kernel startup.
    try { unlinkSync(temp) } catch {}
    return false
  }
}

// Separate from kernel.lock: the CLI never needs to own or stop the running kernel.
function tryCacheLock(dataDir) {
  try {
    return acquireDataDirLock(dataDir, { filename: 'update-check.lock' })
  } catch (err) {
    if (err.code === 'KERNEL_DATADIR_LOCKED') return null
    // A read-only directory still permits an in-memory check, never an unguarded disk write.
    return { readOnly: true, release() {} }
  }
}

export function createUpdateChecker({
  dataDir, enabled = true, getEnabled, fetchImpl = globalThis.fetch, now = Date.now, clock = globalThis,
  manualClock = readManualClock,
}) {
  const file = join(dataDir, 'update-check.json')
  const empty = { ...releaseInfo(), checkedAt: null, lastManualAt: null, lastError: null }
  let result = empty
  let diskRev = null
  let memoryOnly = null
  let started = false
  let timer = null
  let pending = null

  function canCheck() {
    if (getEnabled) {
      try { setEnabled(getEnabled()) } catch { setEnabled(false) }
    }
    return enabled
  }

  function getStatus() {
    // Disk wins even if the clock caught up before this process noticed a rollback.
    // An unpersisted result is usable only while its underlying file is unchanged.
    const disk = readCache(file)
    const at = now()
    const rev = disk?.rev ?? null
    if (memoryOnly && (rev !== diskRev || !validTimes(memoryOnly, at))) memoryOnly = null
    diskRev = rev
    result = memoryOnly ?? (disk && validTimes(disk.result, at) ? disk.result : empty)
    canCheck()
    const { lastManualAt, lastManualClock, ...fields } = result
    return {
      currentVersion: VERSION, ...fields, enabled, lastError: enabled ? result.lastError : null,
      updateAvailable: enabled && !result.lastError && compareSemver(result.latestVersion, VERSION) === 1,
    }
  }

  function schedule(minDelay = 0) {
    clock.clearTimeout(timer)
    if (!started || !enabled) return
    const age = Math.max(0, now() - result.checkedAt)
    const remaining = result.checkedAt === null ? 0 : Math.max(0, DAY - age)
    timer = clock.setTimeout(() => checkNow(), Math.max(minDelay, remaining))
    timer.unref?.()
  }

  async function request(controller) {
    const { signal } = controller
    const aborted = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    try {
      return await Promise.race([fetchLatest(fetchImpl, signal, canCheck), aborted])
    } catch (err) {
      // Never expose the response body, exception, proxy URL or stack.
      return { lastError: signal.aborted ? 'Timeout' : err instanceof SyntaxError ? 'Invalid response' : 'Network error' }
    }
  }

  async function run(controller, force) {
    const timeout = clock.setTimeout(() => controller.abort(), 5000)
    let lock = tryCacheLock(dataDir)
    try {
      // Simultaneous manual checks share one request across processes. Re-read after acquiring.
      while (!lock && !controller.signal.aborted) {
        await delay(40)
        lock = tryCacheLock(dataDir)
      }
      const state = getStatus()
      if (!enabled || pending?.controller !== controller) return state
      if (controller.signal.aborted) return { ...state, lastError: 'Timeout', updateAvailable: false }
      const beforeRev = diskRev
      const at = now()
      const previous = force ? result.lastManualAt : result.checkedAt
      const stamp = force ? manualClock() : null
      const prior = result.lastManualClock
      // A missing marker can mean different permissions, not a reboot. Trust advancing
      // ticks unless both markers identify different boots. Legacy records use wall time.
      const differentBoot = stamp?.boot != null && prior?.boot != null && stamp.boot !== prior.boot
      const age = stamp && prior && !differentBoot && stamp.ms >= prior.ms
        ? stamp.ms - prior.ms : Math.max(0, at - previous)
      if (previous !== null && age < (force ? MIN_INTERVAL : DAY)) return state

      // A manual refresh may overtake an automatic request. Only serialize the latter's publish.
      if (!force) { lock.release(); lock = null }
      const info = await request(controller)
      if (pending?.controller !== controller) return getStatus()
      if (!force) lock = tryCacheLock(dataDir)
      const current = getStatus()
      if (!lock || !enabled || diskRev !== beforeRev) return current
      const checkedAt = now()
      const lastManualAt = force ? Math.min(at, checkedAt) : result.lastManualAt
      const lastManualClock = stamp ?? result.lastManualClock
      const next = { ...releaseInfo(), lastError: null, ...info, checkedAt, lastManualAt, lastManualClock }
      if (lock.readOnly || !writeCache(dataDir, file, next)) memoryOnly = next
      return getStatus()
    } finally {
      clock.clearTimeout(timeout)
      try { lock?.release() } catch { /* A lost cache lock must not stop the kernel. */ }
    }
  }

  async function checkNow({ force = false } = {}) {
    const state = getStatus()
    if (!enabled) return state
    if (pending) return pending.promise
    const controller = new AbortController()
    const task = { controller }
    pending = task
    task.promise = run(controller, force).finally(() => {
      if (pending !== task) return
      pending = null
      schedule(MIN_INTERVAL)
    })
    return task.promise
  }

  function cancel() {
    clock.clearTimeout(timer)
    pending?.controller.abort()
    pending = null
  }

  function setEnabled(value) {
    if (enabled === value) return
    enabled = value
    if (enabled) schedule(10_000)
    else cancel()
  }

  return {
    getStatus,
    checkNow,
    start() { getStatus(); started = true; schedule(10_000) },
    stop() { started = false; cancel() },
    setEnabled,
  }
}
