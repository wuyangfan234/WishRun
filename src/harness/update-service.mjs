// #242 Engine update service: official version checks, per-engine update lock & in-flight turn guard,
// safe non-interactive command execution (no sudo), post-update #229 follow switching & preflight verdict,
// redacted traceable output, and restart-safe state persistence (never leaves stale 'updating' after restart).
// Zero third-party dependencies.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { BRAND_NAME } from '../shared/brand.mjs'
import { compileRedactPatterns, redactText } from '../shared/redact.mjs'
import { VERSION } from '../shared/version.mjs'
import { killTree, spawnCli } from './cli-process.mjs'
import { cliCompanionVersionTarget, cliInstallVersion, cliVersionTarget, refreshCliVersions, requestCliVersion } from './cli-version.mjs'
import { clearHarnessVersionCache, hermesInstallVersion } from './hermes-version.mjs'
import { clearInstallIdentityCache } from './install-identity.mjs'
import { resolveHarnessLaunch } from './launch-resolver.mjs'
import {
  OFFICIAL_GITHUB_API,
  OFFICIAL_NPM_REGISTRY,
  classifyUpdateCapability,
  compareHarnessVersions,
  normalizeVersion,
  updateSpecFor,
} from './update-specs.mjs'

export const HARNESS_UPDATE_STATES = Object.freeze([
  'unknown', 'checking', 'up-to-date', 'available', 'updating', 'succeeded', 'failed', 'manual',
])

export const CHECK_TIMEOUT_MS = 5000
export const CHECK_CACHE_TTL_MS = 30 * 60 * 1000
export const UPDATE_COMMAND_TIMEOUT_MS = 5 * 60 * 1000
export const MAX_UPDATE_OUTPUT_CHARS = 1200
export const MAX_UPDATE_ERROR_CHARS = 300
export const MAX_RAW_OUTPUT_BYTES = 64 * 1024

const STATE_FILENAME = 'harness-update-state.json'
const NPM_PACKAGE_RE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g

// Built from fragments so privacy-scan never self-matches on the scanner patterns themselves.
const EXTRA_UPDATE_REDACT = Object.freeze([
  new RegExp('\\bnpm_[A-Za-z0-9]{16,}\\b', 'g'),
  new RegExp('\\bs' + 'k-[A-Za-z0-9_-]{20,}\\b', 'g'),
  new RegExp('\\bgh' + '[pousr]_[A-Za-z0-9]{20,}\\b', 'g'),
  new RegExp('\\bgithub' + '_pat_[A-Za-z0-9_]{20,}\\b', 'g'),
  /(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi,
  /(\/\/[^\s:]+:_authToken=)[^\s'"`]+/gi,
])

function stripAnsi(s) {
  return String(s || '').replace(ANSI_RE, '')
}

export function sanitizeUpdateOutput(raw, manifestRedact = [], maxChars = MAX_UPDATE_OUTPUT_CHARS) {
  const plain = stripAnsi(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  let patterns = []
  try { patterns = compileRedactPatterns(manifestRedact) } catch {}
  let out = redactText(plain, patterns)
  for (const re of EXTRA_UPDATE_REDACT) {
    re.lastIndex = 0
    out = out.replace(re, (...m) => {
      if (re.source.startsWith('(https?:')) return `${m[1]}<redacted>@`
      if (re.source.startsWith('(\\/\\/')) return `${m[1]}<redacted>`
      return '<redacted>'
    })
  }
  out = out.trim()
  if (out.length <= maxChars) return out
  return `…${out.slice(-(maxChars - 1))}`
}

function clipError(raw, manifestRedact = []) {
  const clean = sanitizeUpdateOutput(raw, manifestRedact, MAX_UPDATE_ERROR_CHARS * 2).replace(/\s+/g, ' ').trim()
  return clean.length > MAX_UPDATE_ERROR_CHARS ? `${clean.slice(0, MAX_UPDATE_ERROR_CHARS - 1)}…` : clean
}

function makeError(message, { status = 409, code, ...extra } = {}) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}), ...extra })
}

/**
 * Sanitize a persisted entry loaded from disk.
 * CRITICAL INVARIANT (#242): any in-flight state (`updating` / `checking`) must NEVER survive a kernel restart.
 */
export function sanitizePersistedUpdateEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const persistedState = String(raw.state || '')
  const rawOutcome = String(raw.lastOutcome || '')
  // Strip any stale in-flight status written before a crash or by a tampered file.
  const staleInFlight = persistedState === 'updating' || persistedState === 'checking'
    || rawOutcome === 'updating' || rawOutcome === 'checking'
  const lastOutcome = !staleInFlight && (rawOutcome === 'succeeded' || rawOutcome === 'failed') ? rawOutcome : ''
  const checkedAt = Number.isSafeInteger(raw.checkedAt) && raw.checkedAt >= 0 ? raw.checkedAt : 0
  const startedAt = !staleInFlight && Number.isSafeInteger(raw.startedAt) && raw.startedAt >= 0 ? raw.startedAt : 0
  const finishedAt = !staleInFlight && Number.isSafeInteger(raw.finishedAt) && raw.finishedAt >= 0 ? raw.finishedAt : 0
  const preflightState = !staleInFlight && ['ok', 'failed', 'skipped'].includes(String(raw.preflightState || ''))
    ? String(raw.preflightState) : ''
  return {
    latestVersion: normalizeVersion(raw.latestVersion),
    checkedAt,
    checkError: typeof raw.checkError === 'string' ? raw.checkError.slice(0, 120) : '',
    source: ['npm', 'github', 'none'].includes(String(raw.source || '')) ? String(raw.source) : 'none',
    packageName: typeof raw.packageName === 'string' ? raw.packageName.slice(0, 160) : '',
    lastOutcome,
    fromVersion: lastOutcome && typeof raw.fromVersion === 'string' ? raw.fromVersion.slice(0, 80) : '',
    toVersion: lastOutcome && typeof raw.toVersion === 'string' ? raw.toVersion.slice(0, 80) : '',
    startedAt: lastOutcome ? startedAt : 0,
    finishedAt: lastOutcome ? finishedAt : 0,
    error: lastOutcome && typeof raw.error === 'string' ? raw.error.slice(0, MAX_UPDATE_ERROR_CHARS) : '',
    outputTail: lastOutcome && typeof raw.outputTail === 'string' ? raw.outputTail.slice(0, MAX_UPDATE_OUTPUT_CHARS) : '',
    exitCode: lastOutcome && (raw.exitCode === null || Number.isSafeInteger(raw.exitCode)) ? raw.exitCode : null,
    preflightState: lastOutcome ? preflightState : '',
    targetIdentity: lastOutcome && typeof raw.targetIdentity === 'string' ? raw.targetIdentity.slice(0, 80) : '',
  }
}

function readPersistedState(file) {
  const map = new Map()
  if (!file) return map
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const entries = parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
      ? parsed.entries : (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {})
    for (const [id, raw] of Object.entries(entries)) {
      if (typeof id !== 'string' || !id) continue
      const clean = sanitizePersistedUpdateEntry(raw)
      if (clean) map.set(id, clean)
    }
  } catch { /* cold start or unreadable cache */ }
  return map
}

function writePersistedState(dataDir, file, records) {
  if (!dataDir || !file) return false
  const entries = {}
  for (const [id, rec] of records.entries()) {
    // Never write any transient 'updating' / 'checking' status to disk.
    entries[id] = sanitizePersistedUpdateEntry(rec)
  }
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
    return true
  } catch {
    try { unlinkSync(tmp) } catch {}
    return false
  }
}

function currentVersionFromLaunch(manifest, launch) {
  if (!manifest || !launch) return ''
  if (manifest.id === 'hermes-acp') {
    return launch.binaryPath ? hermesInstallVersion(launch.binaryPath) : ''
  }
  if (launch.companion?.path) {
    return cliInstallVersion(cliCompanionVersionTarget(manifest, { installed: true, follow: { companion: launch.companion } })?.id || '', launch.companion.path)
      || String(launch.companion.version || '')
  }
  if (launch.source === 'local' && launch.binaryPath) {
    return cliInstallVersion(manifest.id, launch.binaryPath) || String(launch.version || '')
  }
  return ''
}

function defaultExecUpdate({ command, args, env, cwd, timeoutMs, signal, manifestRedact = [], spawnImpl = spawnCli }) {
  return new Promise(resolve => {
    let rawOut = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let child = null

    const append = chunk => {
      if (!chunk) return
      rawOut = (rawOut + String(chunk)).slice(-MAX_RAW_OUTPUT_BYTES)
    }

    const done = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({
        ...result,
        outputTail: sanitizeUpdateOutput(rawOut, manifestRedact),
      })
    }

    const kill = () => {
      if (!child) return
      killTree(child, 'SIGTERM')
      const hard = setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) killTree(child, 'SIGKILL')
      }, 3000)
      hard.unref?.()
    }

    const onAbort = () => {
      aborted = true
      kill()
    }

    try {
      const childEnv = {
        ...env,
        CI: '1',
        NO_COLOR: '1',
        NPM_CONFIG_AUDIT: 'false',
        NPM_CONFIG_FUND: 'false',
        NPM_CONFIG_UPDATE_NOTIFIER: 'false',
      }
      child = spawnImpl(command, args, {
        cwd: cwd || tmpdir(),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        shell: false,
      })
    } catch (err) {
      done({
        ok: false,
        exitCode: null,
        timedOut: false,
        error: clipError(String(err?.message || err), manifestRedact),
      })
      return
    }

    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    timer.unref?.()

    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.once('error', err => {
      done({
        ok: false,
        exitCode: null,
        timedOut,
        error: clipError(String(err?.message || err), manifestRedact),
      })
    })
    child.once('close', (exitCode, sig) => {
      if (aborted) {
        done({ ok: false, exitCode: null, timedOut: false, error: '内核关停，引擎更新已中止' })
        return
      }
      if (timedOut) {
        done({ ok: false, exitCode: null, timedOut: true, error: `更新命令超时（超过 ${Math.round(timeoutMs / 1000)} 秒）` })
        return
      }
      if (exitCode === 0) {
        done({ ok: true, exitCode: 0, timedOut: false, error: '' })
        return
      }
      const tailLine = sanitizeUpdateOutput(rawOut, manifestRedact, 240).split('\n').filter(Boolean).slice(-2).join(' | ')
      const baseMsg = `更新命令退出失败（exit=${exitCode ?? 'null'}${sig ? ` signal=${sig}` : ''}）`
      done({
        ok: false,
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        timedOut: false,
        error: clipError(tailLine ? `${baseMsg}：${tailLine}` : baseMsg, manifestRedact),
      })
    })
  })
}

async function fetchLatestFromSource(spec, { fetchImpl, signal, npmRegistryBase = OFFICIAL_NPM_REGISTRY, githubApiBase = OFFICIAL_GITHUB_API }) {
  const ua = `${BRAND_NAME}/${VERSION}`
  if (spec?.npmPackage) {
    if (!NPM_PACKAGE_RE.test(spec.npmPackage)) return { latestVersion: '', checkError: 'Invalid package' }
    const base = String(npmRegistryBase || OFFICIAL_NPM_REGISTRY).replace(/\/+$/, '')
    const url = `${base}/${spec.npmPackage}/latest`
    const res = await fetchImpl(url, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      signal,
      headers: { Accept: 'application/json', 'User-Agent': ua },
    })
    if (res.status === 429) {
      await res.body?.cancel?.().catch(() => {})
      return { latestVersion: '', checkError: 'HTTP 429' }
    }
    if (res.status !== 200) {
      await res.body?.cancel?.().catch(() => {})
      return { latestVersion: '', checkError: `HTTP ${res.status}` }
    }
    const data = await res.json()
    const ver = normalizeVersion(data?.version)
    if (!ver) return { latestVersion: '', checkError: 'Invalid response' }
    return { latestVersion: ver, checkError: '' }
  }
  if (spec?.githubRepo) {
    if (!GITHUB_REPO_RE.test(spec.githubRepo)) return { latestVersion: '', checkError: 'Invalid repo' }
    const base = String(githubApiBase || OFFICIAL_GITHUB_API).replace(/\/+$/, '')
    const url = `${base}/repos/${spec.githubRepo}/releases/latest`
    const res = await fetchImpl(url, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      signal,
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': ua },
    })
    if (res.status === 403 || res.status === 429) {
      await res.body?.cancel?.().catch(() => {})
      return { latestVersion: '', checkError: `HTTP ${res.status}` }
    }
    if (res.status !== 200) {
      await res.body?.cancel?.().catch(() => {})
      return { latestVersion: '', checkError: `HTTP ${res.status}` }
    }
    const data = await res.json()
    if (data?.draft) return { latestVersion: '', checkError: '' }
    const ver = normalizeVersion(data?.tag_name || data?.name)
    if (!ver) return { latestVersion: '', checkError: 'Invalid response' }
    return { latestVersion: ver, checkError: '' }
  }
  return { latestVersion: '', checkError: '' }
}

/**
 * Create the kernel-side harness update service.
 */
export function createHarnessUpdateService({
  dataDir = '',
  registry = null,
  getAdapter = () => null,
  noEngine = false,
  env = undefined,
  home = undefined,
  platform = process.platform,
  clock = Date.now,
  log = console,
  fetchImpl = undefined,
  execImpl = undefined,
  checkBusy = () => ({ busy: false, reason: '' }),
  onChange = () => {},
  onPostUpdateSuccess = () => {},
  onLockReleased = () => {},
  checkTimeoutMs = CHECK_TIMEOUT_MS,
  checkCacheTtlMs = CHECK_CACHE_TTL_MS,
  commandTimeoutMs = UPDATE_COMMAND_TIMEOUT_MS,
  npmRegistryBase = OFFICIAL_NPM_REGISTRY,
  githubApiBase = OFFICIAL_GITHUB_API,
  allowNetworkInTests = false,
} = {}) {
  const file = dataDir ? join(dataDir, STATE_FILENAME) : ''
  const records = readPersistedState(file)
  const checking = new Map() // harnessId -> Promise
  const updating = new Map() // harnessId -> { startedAt, fromVersion, phase, controller, promise }
  let disposed = false

  const resolveEnv = () => env || process.env
  const resolveHome = () => home || homedir()

  function resolveLaunch(manifest) {
    return resolveHarnessLaunch(manifest, { env: resolveEnv(), home: resolveHome(), platform })
  }

  function capabilityOf(manifest, launch = resolveLaunch(manifest)) {
    return classifyUpdateCapability(manifest, launch, { env: resolveEnv(), platform })
  }

  function ensureRecord(id, spec) {
    let rec = records.get(id)
    if (!rec) {
      rec = {
        latestVersion: '',
        checkedAt: 0,
        checkError: '',
        source: spec?.npmPackage ? 'npm' : spec?.githubRepo ? 'github' : 'none',
        packageName: spec?.npmPackage || '',
        lastOutcome: '',
        fromVersion: '',
        toVersion: '',
        startedAt: 0,
        finishedAt: 0,
        error: '',
        outputTail: '',
        exitCode: null,
        preflightState: '',
        targetIdentity: '',
      }
      records.set(id, rec)
    }
    return rec
  }

  function persist() {
    if (dataDir && file) writePersistedState(dataDir, file, records)
  }

  function notify(harnessId) {
    if (disposed) return
    try { onChange(String(harnessId || '')) } catch {}
  }

  function isUpdating(harnessIdOrEngine = '') {
    const key = String(harnessIdOrEngine || '').trim()
    if (!key) return updating.size > 0
    if (updating.has(key)) return true
    const m = registry?.get?.(key) || registry?.byEngine?.(key)
    return Boolean(m && updating.has(m.id))
  }

  function effectiveVersion(manifest, launch, adapter = null) {
    return currentVersionFromLaunch(manifest, launch) || liveVersion(adapter)
  }

  /** The version the adapter reports, when no file on this host names one. */
  function liveVersion(adapter) {
    const live = typeof adapter?.followStatus === 'function' ? adapter.followStatus() : null
    if (live?.companion?.version) return String(live.companion.version)
    if (live?.version) return String(live.version)
    if (live?.runningVersion) return String(live.runningVersion)
    return ''
  }

  /** #347 What statusFor reads from disk (launch, who owns the install, recorded version), for a caller that keeps it. */
  function inspectInstall(manifest, launch = resolveLaunch(manifest)) {
    return { launch, capability: capabilityOf(manifest, launch), localVersion: currentVersionFromLaunch(manifest, launch) }
  }

  /**
   * Synchronous, side-effect-free status object for `get-state.harnesses[].status.update`.
   * Contains NO per-read clocks (compliant with #188 state-delta quiet invariant).
   * With `install` (a kept inspectInstall() result) nothing is read from disk.
   */
  function statusFor(manifest, { install = null, launch: providedLaunch = null, currentVersion: providedVersion = '', adapter = null } = {}) {
    if (!manifest?.id) return null
    const id = manifest.id
    const { launch, capability: cap, localVersion } = install || inspectInstall(manifest, providedLaunch || undefined)
    const rec = records.get(id) || null
    const liveUpdate = updating.get(id) || null
    const liveCheck = checking.has(id)
    const currentVersion = String(providedVersion || localVersion || liveVersion(adapter))
    const latestVersion = String(rec?.latestVersion || '')
    const cmp = currentVersion && latestVersion ? compareHarnessVersions(latestVersion, currentVersion) : null
    const updateAvailable = cmp === 1

    const liveFollow = typeof adapter?.followStatus === 'function' ? adapter.followStatus() : null
    const followPreflightFailed = liveFollow?.preflight?.state === 'failed'
    const currentIdentity = String(launch?.identity || '')

    // Determine whether the stored terminal outcome still applies to the current installation.
    const outcomeMatchesInstall = Boolean(
      rec?.lastOutcome
      && (!rec.targetIdentity || !currentIdentity || rec.targetIdentity === currentIdentity),
    )
    // If the user fixed a previously failed install externally (new identity or preflight now ok), don't stay stuck in 'failed'.
    const lastFailedStillActive = Boolean(
      rec?.lastOutcome === 'failed'
      && (rec.preflightState === 'failed'
        ? (followPreflightFailed || (outcomeMatchesInstall && !liveFollow?.preflight))
        : outcomeMatchesInstall),
    )
    const lastSucceededStillFresh = Boolean(
      rec?.lastOutcome === 'succeeded'
      && outcomeMatchesInstall
      && !updateAvailable
      && !followPreflightFailed,
    )

    const effectiveCanUpdate = Boolean(cap.canUpdate && !noEngine && adapter)
    let state = 'unknown'
    if (liveUpdate) state = 'updating'
    else if (liveCheck) state = 'checking'
    else if (!effectiveCanUpdate) state = 'manual'
    else if (lastFailedStillActive) state = 'failed'
    else if (lastSucceededStillFresh) state = 'succeeded'
    else if (updateAvailable) state = 'available'
    else if (cmp !== null && cmp <= 0) state = 'up-to-date'
    else state = 'unknown'

    return {
      state,
      phase: liveUpdate ? liveUpdate.phase : '',
      canUpdate: effectiveCanUpdate,
      installOrigin: cap.installOrigin,
      source: cap.source,
      packageName: cap.packageName,
      command: cap.exec?.display || cap.manualCommand || '',
      manualCommand: cap.manualCommand || '',
      manualReason: !cap.canUpdate ? cap.manualReason : (noEngine || !adapter ? '当前内核未启用引擎更新，请手动更新' : ''),
      currentVersion,
      latestVersion,
      updateAvailable,
      checkedAt: Number(rec?.checkedAt || 0),
      checkError: String(rec?.checkError || ''),
      fromVersion: liveUpdate ? liveUpdate.fromVersion : (rec?.lastOutcome ? rec.fromVersion : ''),
      toVersion: liveUpdate ? '' : (rec?.lastOutcome ? rec.toVersion : ''),
      startedAt: liveUpdate ? liveUpdate.startedAt : (rec?.lastOutcome ? rec.startedAt : 0),
      finishedAt: liveUpdate ? 0 : (rec?.lastOutcome ? rec.finishedAt : 0),
      error: liveUpdate ? '' : (lastFailedStillActive ? rec.error : ''),
      outputTail: liveUpdate ? '' : (rec?.lastOutcome ? rec.outputTail : ''),
      exitCode: liveUpdate ? null : (rec?.lastOutcome ? rec.exitCode : null),
      preflightState: liveUpdate ? '' : (rec?.lastOutcome ? rec.preflightState : ''),
    }
  }

  async function checkOne(manifest, { force = false } = {}) {
    if (disposed || !manifest?.id) return null
    const id = manifest.id
    const spec = updateSpecFor(manifest)
    if (!spec || (!spec.npmPackage && !spec.githubRepo)) {
      return { id, skipped: true, latestVersion: '', checkError: '' }
    }
    const existing = records.get(id)
    const at = clock()
    if (!force && existing?.checkedAt && (at - existing.checkedAt) < checkCacheTtlMs) {
      return { id, cached: true, latestVersion: existing.latestVersion, checkError: existing.checkError }
    }
    // Keep non-forced background checks offline inside node --test unless a mock fetchImpl is explicitly supplied.
    if (!force && !fetchImpl && !allowNetworkInTests && process.env.NODE_TEST_CONTEXT) {
      return { id, skipped: true, latestVersion: existing?.latestVersion || '', checkError: existing?.checkError || '' }
    }
    if (checking.has(id)) return checking.get(id)

    const effectiveFetch = fetchImpl || globalThis.fetch
    if (typeof effectiveFetch !== 'function') {
      return { id, skipped: true, latestVersion: '', checkError: 'Fetch unavailable' }
    }

    const run = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), checkTimeoutMs)
      let result = { latestVersion: '', checkError: '' }
      try {
        result = await fetchLatestFromSource(spec, {
          fetchImpl: effectiveFetch,
          signal: controller.signal,
          npmRegistryBase,
          githubApiBase,
        })
      } catch (err) {
        const msg = controller.signal.aborted
          ? 'Timeout'
          : err instanceof SyntaxError ? 'Invalid response' : 'Offline'
        result = { latestVersion: '', checkError: msg }
      } finally {
        clearTimeout(timer)
      }
      if (disposed) return { id, ...result }
      const rec = ensureRecord(id, spec)
      rec.checkedAt = clock()
      rec.source = spec.npmPackage ? 'npm' : 'github'
      rec.packageName = spec.npmPackage || ''
      rec.checkError = result.checkError
      if (result.latestVersion) rec.latestVersion = result.latestVersion
      else if (!result.checkError) rec.latestVersion = ''
      persist()
      return { id, latestVersion: rec.latestVersion, checkError: rec.checkError }
    })()

    checking.set(id, run)
    notify(id)
    try {
      return await run
    } finally {
      if (checking.get(id) === run) checking.delete(id)
      notify(id)
    }
  }

  async function checkUpdates({ id = '', force = false } = {}) {
    if (disposed) return []
    const target = String(id || '').trim()
    let list = typeof registry?.list === 'function' ? registry.list() : []
    if (target) {
      const one = registry?.get?.(target) || registry?.byEngine?.(target)
      if (!one) throw makeError(`未注册的 harness: ${target}`, { status: 404 })
      list = [one]
    } else {
      // Only check harnesses that are actually installed locally (avoid unnecessary requests for uninstalled CLIs).
      list = list.filter(m => {
        const l = resolveLaunch(m)
        const meta = m._meta?.['infinite-code'] || {}
        return meta.follow?.companion?.env ? Boolean(l.companion?.path) : (l.source === 'local' && l.found)
      })
    }
    const results = await Promise.all(list.map(m => checkOne(m, { force })))
    return results.filter(Boolean)
  }

  async function refreshPostUpdateVersion(manifest) {
    clearInstallIdentityCache()
    if (manifest.id === 'hermes-acp') clearHarnessVersionCache()
    refreshCliVersions(manifest.id)
    const launch = resolveLaunch(manifest)
    const synthStatus = {
      installed: Boolean(launch.found || launch.companion?.path),
      via: launch.source === 'local' ? 'launch' : launch.via,
      binaryPath: launch.binaryPath || '',
      follow: launch.companion ? { companion: launch.companion } : null,
    }
    const targets = [cliVersionTarget(manifest, synthStatus), cliCompanionVersionTarget(manifest, synthStatus)].filter(Boolean)
    await Promise.allSettled(targets.map(t => requestCliVersion(t.id, t.path, { args: t.args, env: resolveEnv() })))
    return { launch, version: currentVersionFromLaunch(manifest, launch) }
  }

  /**
   * Manually triggered one-click update for a single harness.
   * Performs synchronous validation & lock acquisition, then executes the official command + #229 follow switch + preflight.
   */
  async function updateHarness({ id = '', wait = false } = {}) {
    if (disposed) throw makeError('内核正在关停', { status: 503 })
    const key = String(id || '').trim()
    const manifest = registry?.get?.(key) || registry?.byEngine?.(key) || null
    if (!manifest) throw makeError(`未注册的 harness: ${key}`, { status: 404 })
    const engine = manifest._meta?.['infinite-code']?.engine || manifest.id.replace(/-acp$/i, '')
    const adapter = getAdapter(engine)
    if (noEngine || !adapter) {
      throw makeError(`内核以 --no-engine 启动或未启用引擎 ${manifest.name || manifest.id}，无法更新与预检`, {
        status: 409,
        code: 'HARNESS_UPDATE_UNAVAILABLE',
      })
    }
    const launch = resolveLaunch(manifest)
    const cap = capabilityOf(manifest, launch)
    if (!cap.canUpdate || !cap.exec) {
      const hint = cap.manualCommand ? `（建议手动执行：${cap.manualCommand}）` : ''
      throw makeError(`${cap.manualReason || '该引擎需使用自带方式更新'}${hint}`, {
        status: 409,
        code: 'HARNESS_UPDATE_MANUAL_ONLY',
        manualCommand: cap.manualCommand,
        installOrigin: cap.installOrigin,
      })
    }
    if (updating.has(manifest.id)) {
      throw makeError(`引擎 ${manifest.name || manifest.id} 正在更新中，请等待当前更新完成`, {
        status: 409,
        code: 'HARNESS_UPDATE_IN_PROGRESS',
      })
    }
    const busyInfo = checkBusy(manifest, adapter) || { busy: false }
    if (busyInfo.busy) {
      throw makeError(busyInfo.reason || `引擎 ${manifest.name || manifest.id} 当前有进行中的回合或待确认停止，请等待结束后再更新`, {
        status: 409,
        code: 'HARNESS_UPDATE_BUSY',
        busy: busyInfo,
      })
    }

    const fromVersion = effectiveVersion(manifest, launch, adapter)
    const startedAt = clock()
    const controller = new AbortController()
    const spec = updateSpecFor(manifest)
    const manifestRedact = manifest._meta?.['infinite-code']?.redact || []

    const job = {
      startedAt,
      fromVersion,
      phase: 'running-command',
      controller,
      promise: null,
    }
    // Acquire lock synchronously BEFORE any await (TOCTOU-proof).
    updating.set(manifest.id, job)
    log.info?.(`[update] ${manifest.id}: starting official update`, { command: cap.exec.display, fromVersion, origin: cap.installOrigin })
    notify(manifest.id)

    const runner = execImpl || defaultExecUpdate
    job.promise = (async () => {
      try {
        const res = await runner({
          manifest,
          command: cap.exec.command,
          args: cap.exec.args,
          display: cap.exec.display,
          env: resolveEnv(),
          cwd: tmpdir(),
          timeoutMs: commandTimeoutMs,
          signal: controller.signal,
          manifestRedact,
        })

        if (!res?.ok) {
          const refreshed = await refreshPostUpdateVersion(manifest)
          const rec = ensureRecord(manifest.id, spec)
          rec.lastOutcome = 'failed'
          rec.fromVersion = fromVersion
          rec.toVersion = refreshed.version || fromVersion
          rec.startedAt = startedAt
          rec.finishedAt = clock()
          rec.error = clipError(res?.error || '更新命令执行失败', manifestRedact)
          rec.outputTail = sanitizeUpdateOutput(res?.outputTail || '', manifestRedact)
          rec.exitCode = res?.exitCode ?? null
          rec.preflightState = 'skipped'
          rec.targetIdentity = String(refreshed.launch?.identity || '')
          log.warn?.(`[update] ${manifest.id}: official update command failed`, { exitCode: rec.exitCode, error: rec.error })
          return
        }

        // Command succeeded -> automatically run #229 follow switch & preflight verification.
        job.phase = 'switching'
        notify(manifest.id)
        const refreshed = await refreshPostUpdateVersion(manifest)

        job.phase = 'preflighting'
        notify(manifest.id)
        let verify = { rotated: false, ok: false, version: '', error: '当前引擎不支持预检验证', preflight: null }
        try {
          if (typeof adapter.verifyCurrentInstall === 'function') {
            verify = await adapter.verifyCurrentInstall()
          } else {
            adapter.checkInstall?.()
            await adapter.start?.()
            verify = { rotated: false, ok: true, version: String(adapter.agentInfo?.version || ''), error: '', preflight: { state: 'ok', at: clock(), error: '' } }
          }
        } catch (err) {
          verify = {
            rotated: false,
            ok: false,
            version: '',
            error: String(err?.message || err),
            preflight: { state: 'failed', at: clock(), error: String(err?.message || err) },
          }
        }

        // Re-read launch/version after preflight (in case adapter initialization populated reported version or path resolved).
        const afterLaunch = resolveLaunch(manifest)
        const toVersion = refreshed.version || currentVersionFromLaunch(manifest, afterLaunch) || String(verify?.version || '') || fromVersion
        const rec = ensureRecord(manifest.id, spec)
        rec.fromVersion = fromVersion
        rec.toVersion = toVersion
        rec.startedAt = startedAt
        rec.finishedAt = clock()
        rec.outputTail = sanitizeUpdateOutput(res?.outputTail || '', manifestRedact)
        rec.exitCode = typeof res?.exitCode === 'number' ? res.exitCode : 0
        rec.targetIdentity = String(afterLaunch?.identity || '')

        if (verify?.ok) {
          rec.lastOutcome = 'succeeded'
          rec.error = ''
          rec.preflightState = 'ok'
          // If the installed version is now >= known latestVersion, clear any stale checkError.
          const cmpLatest = rec.latestVersion && toVersion ? compareHarnessVersions(toVersion, rec.latestVersion) : null
          if (cmpLatest !== null && cmpLatest >= 0) {
            rec.checkError = ''
          }
          log.info?.(`[update] ${manifest.id}: updated & preflight verified (${fromVersion || '?'} → ${toVersion || '?'})`, { rotated: Boolean(verify.rotated) })
          try { onPostUpdateSuccess(manifest.id) } catch {}
        } else {
          rec.lastOutcome = 'failed'
          const reason = clipError(verify?.error || '新版本启动失败', manifestRedact)
          rec.error = clipError(`新版本预检失败（未回退旧版本）：${reason}`, manifestRedact)
          rec.preflightState = 'failed'
          log.warn?.(`[update] ${manifest.id}: preflight failed after update (not falling back)`, { fromVersion, toVersion, error: reason })
        }
      } catch (err) {
        const rec = ensureRecord(manifest.id, spec)
        rec.lastOutcome = 'failed'
        rec.fromVersion = fromVersion
        rec.toVersion = fromVersion
        rec.startedAt = startedAt
        rec.finishedAt = clock()
        rec.error = clipError(String(err?.message || err), manifestRedact)
        rec.preflightState = 'skipped'
        log.warn?.(`[update] ${manifest.id}: update pipeline threw`, { error: rec.error })
      } finally {
        if (updating.get(manifest.id) === job) updating.delete(manifest.id)
        persist()
        notify(manifest.id)
        try { onLockReleased(manifest.id) } catch {}
      }
    })()

    if (wait) await job.promise
    return {
      id: manifest.id,
      started: true,
      update: statusFor(manifest, { adapter }),
    }
  }

  function dispose() {
    disposed = true
    for (const job of updating.values()) {
      try { job.controller.abort() } catch {}
    }
    updating.clear()
    checking.clear()
  }

  return {
    inspectInstall,
    statusFor,
    checkUpdates,
    updateHarness,
    isUpdating,
    dispose,
  }
}
