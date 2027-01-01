// One admission per OS user, independent of Git, the kernel database and the gate's private TMPDIR.
// SQLite (WAL mode) serializes the short read/modify/write steps. No transaction spans an await or a test.
// #609/#622: WAL + synchronous=NORMAL, pure in-memory 1Hz CPU sampling (write only on pause transitions),
// light pool penetrating running/queued exclusive runs, 92%/15s & 78%/5s CPU hysteresis, dual heavy under CPU<55%,
// and per-repo/project scope isolation for non-render CPU budgets.
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { availableParallelism, totalmem, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { CPU_SAMPLE_MS, cpuCounters, createHostPressureGuard, hostPressureGuardEnabled, sampleCpu } from './host-pressure.mjs'

export const LIGHT_MAX_FILES = 8
export const LIGHT_MAX_WORKERS = 2
export const LIGHT_MAX_RENDER_FILES = 2
export const HEAVY_MAX_CONCURRENT = 2
export const HEAVY_DUAL_CPU_PERCENT = 55
export const HEAVY_DUAL_MIN_FREE_WORKERS = 2

const RULES = {
  cpuHighPercent: [92, 1, 100, 'IC_TEST_CPU_HIGH_PERCENT'],
  cpuLowPercent: [78, 0, 99, 'IC_TEST_CPU_LOW_PERCENT'],
  cpuHighMs: [15_000, 1000, 3600_000, 'IC_TEST_CPU_HIGH_MS'],
  cpuLowMs: [5_000, 1000, 3600_000, 'IC_TEST_CPU_LOW_MS'],
  cpuPercent: [75, 1, 100, 'IC_TEST_CPU_PERCENT'],
  memoryPerWorkerMiB: [3072, 128, 65536, 'IC_TEST_MEMORY_PER_WORKER_MIB'],
  maxWorkers: [12, 1, 128, 'IC_TEST_MAX_WORKERS'],
  testWorkerBudget: [0, 0, 128, 'IC_TEST_WORKER_BUDGET'],
  pauseNewTestGates: [false, 0, 1, 'IC_TEST_PAUSE'],
}

export function gateSettings(patch = {}, env = {}) {
  const bad = key => { throw new RangeError('无效的测试闸设置 ' + key) }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) bad('settings')
  for (const key of Object.keys(patch)) if (!Object.hasOwn(RULES, key)) bad(key)
  const settings = {}
  for (const [key, [fallback, min, max, variable]] of Object.entries(RULES)) {
    const raw = env[variable]
    let value = Object.hasOwn(patch, key) ? patch[key] : fallback
    if (raw !== undefined) {
      if (!/^\d+$/.test(raw)) bad(variable)
      value = Number(raw)
      if (typeof fallback === 'boolean' && value <= 1) value = Boolean(value)
    }
    if (typeof fallback === 'boolean' ? typeof value !== 'boolean'
      : !Number.isInteger(value) || value < min || value > max) bad(key)
    settings[key] = value
  }
  if (settings.cpuLowPercent >= settings.cpuHighPercent) bad('cpuLowPercent')
  return settings
}

// Leave CPU for the desktop and non-test processes. Bound the estimated memory of the file workers
// (including their child kernels/browsers) independently, and avoid unlimited fan-out on large hosts.
export function testWorkerLimit(settings, { cores = availableParallelism(), memory = totalmem() } = {}) {
  if (settings.testWorkerBudget) return settings.testWorkerBudget
  const cpu = Math.floor(cores * settings.cpuPercent / 100)
  const ram = Math.floor(memory / 2 ** 20 / settings.memoryPerWorkerMiB)
  return Number.isFinite(cpu + ram) ? Math.max(1, Math.min(cpu, ram, settings.maxWorkers)) : 1
}

// #541 Phase 2 / #609: reserved worker pool for lightweight targeted tests so they do not queue
// behind a heavy affected selection. IC_TEST_LIGHT_WORKERS=0 restores strict single-owner exclusion.
export function lightWorkerPool(limit, env = process.env) {
  if (!Number.isInteger(limit) || limit < 4) return 0
  const raw = env?.IC_TEST_LIGHT_WORKERS
  if (raw !== undefined) {
    const trimmed = String(raw).trim()
    if (!/^\d+$/.test(trimmed)) throw new RangeError('无效的测试闸设置 IC_TEST_LIGHT_WORKERS')
    const n = Number(trimmed)
    if (n > LIGHT_MAX_WORKERS) throw new RangeError('无效的测试闸设置 IC_TEST_LIGHT_WORKERS')
    return Math.min(n, limit - 2)
  }
  return Math.min(LIGHT_MAX_WORKERS, limit - 2)
}

export function classifyAdmission({ merge = false, exclusive = false, light = false, files = null, renderFiles = 0 } = {}) {
  if (merge || exclusive || !Array.isArray(files) || files.length === 0) return 'exclusive'
  if (light) return 'light'
  const renders = Number.isInteger(renderFiles) && renderFiles >= 0 ? renderFiles : 0
  if (files.length <= LIGHT_MAX_FILES && renders <= LIGHT_MAX_RENDER_FILES) return 'light'
  return 'heavy'
}

// A nested node:test fixture may remove all IC_* runner controls, e.g. to exercise a clean
// invocation of the cache. Preserve just its parent reference, never a trusted worker count.
function parentSession(env) {
  if (!env.INFINITE_CODE_TEST_SESSION) return null
  try {
    const parent = JSON.parse(env.INFINITE_CODE_TEST_SESSION)
    if (typeof parent?.id === 'string' && parent.id && typeof parent.dir === 'string' && parent.dir) return parent
  } catch {}
  return { id: 'invalid' }
}

export function testGateDirectory(env = process.env) {
  if (env.IC_GATE_DIRECTORY) return resolve(env.IC_GATE_DIRECTORY)
  const inherited = parentSession(env)
  if (inherited?.dir) return inherited.dir
  const parent = process.platform === 'win32' ? env.LOCALAPPDATA || tmpdir() : '/tmp'
  return join(parent, 'infinite-code-test-gate-' + (process.getuid?.() ?? 'local'))
}

export function manifestDigest(files) {
  return createHash('sha256').update(JSON.stringify([...files].sort())).digest('hex')
}

// #622 Canonical repository/project scope shared by all worktrees of the same Git repository,
// falling back to the canonical directory path for non-Git workspaces.
export function resolveTestScope(dir) {
  if (!dir) return ''
  let identity = resolve(String(dir))
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: identity, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim()
    if (common) identity = resolve(identity, common)
  } catch {}
  try { identity = realpathSync(identity) } catch {}
  return createHash('sha256').update(identity).digest('hex').slice(0, 12)
}

export const VALUE_FLAGS = new Set([
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-shard',
  '--test-timeout',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-coverage-lines',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '--import',
  '--require',
  '-r',
])

// Node CLI flags that take a separate value token (superset of VALUE_FLAGS, keeping VALUE_FLAGS intact).
export const NODE_VALUE_FLAGS = new Set([
  ...VALUE_FLAGS,
  '-C',
  '--allow-fs-read',
  '--allow-fs-write',
  '--build-snapshot-config',
  '--conditions',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--debug-port',
  '--diagnostic-dir',
  '--disable-proto',
  '--disable-warning',
  '--dns-result-order',
  '--env-file',
  '--env-file-if-exists',
  '--experimental-config-file',
  '--experimental-default-type',
  '--experimental-loader',
  '--experimental-sea-config',
  '--experimental-test-isolation',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--icu-data-dir',
  '--input-type',
  '--inspect-port',
  '--inspect-publish-uid',
  '--loader',
  '--localstorage-file',
  '--max-http-header-size',
  '--openssl-config',
  '--redirect-warnings',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--report-signal',
  '--secure-heap',
  '--secure-heap-min',
  '--snapshot-blob',
  '--test-global-setup',
  '--test-isolation',
  '--test-rerun-failures',
  '--title',
  '--tls-cipher-list',
  '--tls-keylog',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--trace-require-module',
  '--unhandled-rejections',
  '--use-largepages',
  '--v8-pool-size',
  '--watch-kill-signal',
  '--watch-path',
])

const NODE_STOP_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '--check', '--run'])

// Locate `--test` in a `node [node-flags...] --test [...]` argv slice (excluding the node binary).
// Returns -1 when a script path, `--`, or eval/print/check/run flag appears before `--test`.
export function findNodeTestIndex(args) {
  if (!Array.isArray(args)) return -1
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--') return -1
    if (arg === '--test') return i
    if (NODE_STOP_FLAGS.has(arg) || /^--(?:eval|print|run)=/.test(arg)) return -1
    if (NODE_VALUE_FLAGS.has(arg)) { i += 1; continue }
    if (arg.startsWith('-')) continue
    return -1
  }
  return -1
}

// Clamp the one-process paths too, including explicit --test-concurrency, pre---test Node flags and unknown globs.
// A value belonging to another flag, or a file after --, must never become an option.
export function limitNodeTestArgs(args, limit) {
  const result = [...args]
  let found = false
  let insertAt = -1
  for (let i = 0; i < result.length && result[i] !== '--'; i++) {
    const arg = result[i]
    if (arg === '--test' && insertAt < 0) {
      insertAt = i + 1
      continue
    }
    if (arg === '--test-concurrency' || arg.startsWith('--test-concurrency=')) {
      found = true
      if (arg === '--test-concurrency') {
        if (i + 1 < result.length) {
          const value = result[++i]
          if (Number(value) > limit) result[i] = String(limit)
        }
      } else {
        const value = arg.slice(arg.indexOf('=') + 1)
        if (Number(value) > limit) result[i] = '--test-concurrency=' + limit
      }
    } else if (NODE_VALUE_FLAGS.has(arg)) i++
  }
  if (!found) result.splice(insertAt >= 0 ? insertAt : 1, 0, '--test-concurrency=' + limit)
  return result
}

const KINDS = new Set(['exclusive', 'heavy', 'light'])
const validKind = value => value === undefined || KINDS.has(value)
const validFilesCount = value => value === undefined || value === null || (Number.isInteger(value) && value > 0)
const validScope = value => value === undefined || value === '' || (typeof value === 'string' && value.length <= 64)
const validRender = value => value === undefined || typeof value === 'boolean'
const sameScope = (a, b) => !a?.scope || !b?.scope || a.scope === b.scope
// Non-render requests isolate CPU budgets strictly by repository/project scope (unscoped legacy
// entries share scope via sameScope). Render requests also account for peer render entries across projects.
const countsForRow = (entry, row) => sameScope(entry, row) || (Boolean(row?.render) && Boolean(entry?.render))
const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff
const validTicket = item => item && typeof item.id === 'string' && item.id && validPid(item.pid)
  && typeof item.merge === 'boolean' && Number.isFinite(item.at) && typeof item.held === 'boolean'
  && validKind(item.kind) && validFilesCount(item.filesCount) && validScope(item.scope) && validRender(item.render)
const validHolder = item => validTicket(item) && typeof item.done === 'boolean' && Array.isArray(item.groups) && item.groups.every(validPid)
const validOwner = item => validHolder(item) && Number.isInteger(item.limit) && item.limit > 0 && item.limit <= 128
  && (item.runner === null || validHolder(item.runner))
const exists = pid => {
  try { process.kill(pid, 0); return true } catch (err) {
    if (err.code === 'ESRCH') return false
    throw err // EPERM, unreadable process table, etc. are never proof of death.
  }
}

function active(holder) {
  holder.groups = holder.groups.filter(pid => exists(pid) || (process.platform !== 'win32' && exists(-pid)))
  return holder.groups.length > 0 || (!holder.done && exists(holder.pid))
}

function allOwners(state) {
  const list = []
  const seen = new Set()
  if (state.owner) {
    list.push(state.owner)
    seen.add(state.owner.id)
  }
  if (Array.isArray(state.extraOwners)) {
    for (const holder of state.extraOwners) {
      if (!seen.has(holder.id)) {
        seen.add(holder.id)
        list.push(holder)
      }
    }
  }
  return list
}

function setOwners(state, alive) {
  state.owner = alive[0] ?? null
  if (alive.length > 1) state.extraOwners = alive.slice(1)
  else delete state.extraOwners
  delete state.owners
}

function reconcile(state) {
  if (state?.version !== 1 || !Array.isArray(state.queue) || !state.queue.every(validTicket)
    || (state.owner !== null && !validOwner(state.owner))
    || (state.extraOwners !== undefined && (!Array.isArray(state.extraOwners) || !state.extraOwners.every(validOwner)))
    || !state.settings
    || (state.cpu !== null && !(Number.isFinite(state.cpu?.at) && typeof state.cpu.paused === 'boolean'
      && (state.cpu.since === null || Number.isFinite(state.cpu.since) && state.cpu.since <= state.cpu.at)
      && (state.cpu.busy === null || Number.isFinite(state.cpu.busy) && state.cpu.busy >= 0 && state.cpu.busy <= 100)))) {
    throw new Error('测试闸记录不完整')
  }
  state.queue = state.queue.filter(item => exists(item.pid))
  // Single source of truth for legacy compatibility: `state.owner` is the sole authoritative slot for the
  // primary holder (never shadowed in an `owners` array, so a legacy single-owner kernel clearing `state.owner`
  // to `null` can never be resurrected). Any deprecated `state.owners` shadow field is dropped without revival.
  const alive = []
  for (const holder of allOwners(state)) {
    if (holder.runner && !active(holder.runner)) holder.runner = null
    if (active(holder) || holder.runner) alive.push(holder)
  }
  setOwners(state, alive)
}

const reasons = {
  unknown: '预算状态未知，暂停新发', manual: '已暂停新测试', cpu: 'CPU 忙度熔断',
  memory: '等待内存恢复', running: '已有测试在运行', queue: '等待前序测试', ready: '可以启动',
}

export function gateWaitText({ position, waitedMs, reason, busy }) {
  const seconds = Math.floor(waitedMs / 1000)
  const load = busy === null ? '未知' : Math.round(busy) + '%'
  return '测试排队第 ' + (position || '?') + ' 位，已等 ' + seconds + ' 秒，' + reasons[reason]
    + '，CPU ' + load + (seconds >= 600 ? '，等待已达 10 分钟，请检查测试闸' : '')
}

function canAdmit(state, row, settings, hardware, env) {
  const budget = testWorkerLimit(settings, hardware)
  const lightPool = lightWorkerPool(budget, env)
  const paused = settings.pauseNewTestGates ? 'manual' : state.cpu?.paused ? 'cpu' : ''
  if (row.held) return { ok: false, reason: 'memory' }
  if (paused) return { ok: false, reason: paused }

  const owners = allOwners(state)
  const kind = row.kind || 'exclusive'
  const index = state.queue.indexOf(row)
  const ahead = (index >= 0 ? state.queue.slice(0, index) : state.queue).filter(item => !item.held)

  // Degrade to strict single-owner exclusion when pool splitting is disabled, budget < 4,
  // or CPU sampling failed (counters === null) while another test is already running.
  const samplerBroken = state.cpu != null && state.cpu.counters === null
  if (lightPool === 0 || (owners.length > 0 && samplerBroken)) {
    if (owners.length > 0) return { ok: false, reason: 'running' }
    if (ahead.length > 0) return { ok: false, reason: 'queue' }
    const grant = kind === 'light'
      ? Math.min(budget, LIGHT_MAX_WORKERS, row.filesCount || LIGHT_MAX_WORKERS)
      : Math.min(budget, row.filesCount || budget)
    return { ok: true, grant }
  }

  const scopeOwners = owners.filter(holder => countsForRow(holder, row))
  const scopeUsed = scopeOwners.reduce((sum, holder) => sum + holder.limit, 0)
  const scopeLightOwners = scopeOwners.filter(holder => holder.kind === 'light')
  const scopeLightUsed = scopeLightOwners.reduce((sum, holder) => sum + holder.limit, 0)
  const scopeNonLightOwners = scopeOwners.filter(holder => holder.kind !== 'light')
  const crossNonLightOwners = owners.filter(holder => holder.kind !== 'light' && !countsForRow(holder, row))
  const hasScopeExclusive = scopeOwners.some(holder => (holder.kind || 'exclusive') === 'exclusive')
  const scopeHeavyOwners = scopeOwners.filter(holder => holder.kind === 'heavy')
  const hasScopeHeavy = scopeHeavyOwners.length > 0
  const scopeAhead = ahead.filter(item => countsForRow(item, row))

  // #622 kind === 'light': <= LIGHT_MAX_WORKERS, penetrates running or queued exclusive/heavy runs.
  // Non-render light accounting (pool usage, ahead light queue, free budget) is isolated per sameScope;
  // throttled host-wide only by real memory critical (row.held above), manual pause, or sustained CPU >= 92% (paused above).
  if (kind === 'light') {
    const grant = Math.min(lightPool, LIGHT_MAX_WORKERS, row.filesCount || LIGHT_MAX_WORKERS)
    const blockedByCrossRender = item => Boolean(item.render) && owners.some(h => h.render && !sameScope(h, item))
    if (scopeAhead.some(item => item.kind === 'light' && (row.render || !blockedByCrossRender(item)))) {
      return { ok: false, reason: 'queue' }
    }
    const nonLightActiveOrAhead = hasScopeExclusive || hasScopeHeavy
      || scopeAhead.some(item => (item.kind || 'exclusive') !== 'light')
    if (nonLightActiveOrAhead) {
      if (scopeLightUsed + grant > lightPool) return { ok: false, reason: 'running' }
      return { ok: true, grant }
    }
    if (scopeLightOwners.length >= 2 || scopeUsed + grant > budget) return { ok: false, reason: 'running' }
    return { ok: true, grant }
  }

  // #622 Per-repo/project isolation for non-render CPU budgets: another project's non-light run does not
  // lock out this project's budget; host CPU saturation (>= cpuHighPercent) still guards cross-project stacking.
  if (crossNonLightOwners.length > 0) {
    if (state.cpu?.busy != null && state.cpu.busy >= settings.cpuHighPercent) {
      return { ok: false, reason: 'cpu' }
    }
    if (crossNonLightOwners.length >= 2
      && (typeof state.cpu?.busy !== 'number' || state.cpu.busy >= HEAVY_DUAL_CPU_PERCENT)) {
      return { ok: false, reason: 'running' }
    }
  }

  // #622 kind === 'exclusive': mutually exclusive with same-scope exclusive/heavy, coexists with penetrating
  // light runs (<= lightPool) so light never starves exclusive, and isolated from cross-project non-light runs.
  if (kind === 'exclusive') {
    if (scopeNonLightOwners.length > 0) return { ok: false, reason: 'running' }
    if (scopeLightUsed > lightPool) return { ok: false, reason: 'running' }
    if (scopeAhead.some(item => (item.kind || 'exclusive') !== 'light')) {
      return { ok: false, reason: 'queue' }
    }
    return { ok: true, grant: Math.min(budget, row.filesCount || budget) }
  }

  // kind === 'heavy': must not jump ahead of a waiting same-scope exclusive (merge/full) run.
  if (hasScopeExclusive) return { ok: false, reason: 'running' }
  if (scopeAhead.some(item => (item.kind || 'exclusive') === 'exclusive')) {
    return { ok: false, reason: scopeNonLightOwners.length > 0 ? 'running' : 'queue' }
  }
  if (scopeAhead.some(item => item.kind === 'heavy')) return { ok: false, reason: 'queue' }

  const heavyCap = Math.max(1, budget - lightPool)
  const freeInScope = budget - scopeUsed

  if (scopeHeavyOwners.length === 0) {
    const grant = Math.min(heavyCap, row.filesCount || heavyCap)
    if (scopeUsed + grant > budget) return { ok: false, reason: 'running' }
    if (owners.length > 0 && state.cpu?.busy != null && state.cpu.busy >= settings.cpuHighPercent) {
      return { ok: false, reason: 'cpu' }
    }
    return { ok: true, grant }
  }

  // #622 Dual heavy concurrency: allow a 2nd heavy in parallel when actual host CPU < 55% and free workers >= 2,
  // dynamically bounded by free workers in scope and actual filesCount.
  if (scopeHeavyOwners.length >= HEAVY_MAX_CONCURRENT) return { ok: false, reason: 'running' }
  if (state.cpu?.busy != null && state.cpu.busy >= settings.cpuHighPercent) {
    return { ok: false, reason: 'cpu' }
  }
  if (typeof state.cpu?.busy !== 'number' || state.cpu.busy >= HEAVY_DUAL_CPU_PERCENT) {
    return { ok: false, reason: 'running' }
  }
  if (freeInScope < HEAVY_DUAL_MIN_FREE_WORKERS) return { ok: false, reason: 'running' }
  const grant = Math.min(freeInScope, heavyCap, row.filesCount || freeInScope)
  return { ok: true, grant }
}

function describe(state, now, settings, hardware, env) {
  const { cpu, queue } = state
  const owners = allOwners(state)
  const limit = testWorkerLimit(settings, hardware)
  const lightSlots = lightWorkerPool(budgetLimit(limit), env)
  const paused = settings.pauseNewTestGates ? 'manual' : cpu?.paused ? 'cpu' : ''
  const waiting = queue.map((item, i) => {
    const decision = canAdmit(state, item, settings, hardware, env)
    return {
      position: i + 1, waitedMs: Math.max(0, now - item.at), merge: item.merge, kind: item.kind || 'exclusive',
      ...(item.scope ? { scope: item.scope } : {}),
      busy: cpu?.busy ?? null,
      reason: decision.ok ? 'ready' : decision.reason,
    }
  })
  const actives = owners.map(holder => ({
    id: holder.id,
    kind: holder.kind || 'exclusive',
    ...(holder.scope ? { scope: holder.scope } : {}),
    limit: holder.limit,
    merge: holder.merge,
    groups: holder.groups.length,
    draining: holder.done,
  }))
  const usedWorkers = owners.reduce((sum, holder) => sum + holder.limit, 0)
  const activeSummary = owners.length === 0 ? null : owners.length === 1
    ? { limit: owners[0].limit, merge: owners[0].merge, groups: owners[0].groups.length, draining: owners[0].done, kind: owners[0].kind || 'exclusive' }
    : {
        limit: usedWorkers,
        merge: owners.some(holder => holder.merge),
        groups: owners.reduce((sum, holder) => sum + holder.groups.length, 0),
        draining: owners.every(holder => holder.done),
        count: owners.length,
        kind: owners[0].kind || 'exclusive',
      }
  return {
    settings, limit, lightSlots, usedWorkers, busy: cpu?.busy ?? null, sampledAt: cpu?.at ?? null,
    paused: Boolean(paused),
    reason: paused || (owners.length > 0 ? 'running' : 'ready'), waiting,
    active: activeSummary,
    actives,
  }
}

const budgetLimit = value => (Number.isInteger(value) && value > 0 ? value : 1)
const policyKeyOf = s => [s.cpuHighPercent, s.cpuLowPercent, s.cpuHighMs, s.cpuLowMs].join(':')
const unknown = () => ({ paused: true, reason: 'unknown', busy: null, limit: 0, lightSlots: 0, usedWorkers: 0, waiting: [], active: null, actives: [] })

export function createTestAdmission({
  env = process.env, dir = testGateDirectory(env), clock = Date.now, readCpu = cpuCounters, hardware,
  pollMs = 250, inherited = env.IC_GATE_SESSION || parentSession(env)?.id,
} = {}) {
  const path = join(dir, 'gate.sqlite')
  const marker = join(dir, 'initialized')
  const walPath = `${path}-wal`

  let localCpu = null
  let cachedSettings = null
  let cachedPolicyKey = ''
  let lastPolicyVersion = 0
  let lastCpuEpoch = 0
  let lastStatSig = ''

  function verifyDirAndFile() {
    mkdirSync(dir, { mode: 0o700, recursive: true })
    const root = lstatSync(dir)
    if (!root.isDirectory() || (process.getuid && (root.uid !== process.getuid() || (root.mode & 0o077)))) {
      throw new Error('测试闸目录不可用')
    }
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (file && !file.isFile()) throw new Error('测试闸文件不可用')
    // An absent database beside an initialization marker is not a new machine. In particular
    // never replace a lost active grant with an empty queue while the group could still be alive.
    if (!file && lstatSync(marker, { throwIfNoEntry: false })) throw new Error('测试闸文件丢失')
    return file
  }

  function statSignature() {
    const main = lstatSync(path, { throwIfNoEntry: false })
    const wal = lstatSync(walPath, { throwIfNoEntry: false })
    return `${main?.mtimeMs ?? 0}:${main?.size ?? 0}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`
  }

  function openDb({ ensureWal = false } = {}) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA busy_timeout=200; PRAGMA synchronous=NORMAL')
      if (ensureWal) {
        const mode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase()
        if (mode !== 'wal') db.exec('PRAGMA journal_mode=WAL')
      }
      return db
    } catch (err) {
      db.close()
      throw err
    }
  }

  function syncLocalCpuFromState(state) {
    cachedSettings = state.settings
    const effective = gateSettings(state.settings, env)
    const pKey = policyKeyOf(effective)
    const pVer = Number(state.cpuPolicyVersion || 0)
    const cEpoch = Number(state.cpuEpoch || 0)
    if (state.cpu) {
      const epochChanged = cEpoch !== lastCpuEpoch
      if (!localCpu || epochChanged
        || (state.cpu.counters === null && state.cpu.at > localCpu.at)) {
        localCpu = { ...state.cpu }
      } else if (state.cpu.busy !== null
        && ((localCpu.busy === null && state.cpu.at >= localCpu.at) || state.cpu.at > localCpu.at + CPU_SAMPLE_MS)) {
        // Same pause epoch: adopt a peer's valid delta only when our own sample is cold (busy===null)
        // or stale (>1s behind), and never shorten an active continuous hysteresis window (`since`).
        const merged = { ...state.cpu }
        if (merged.paused === localCpu.paused && localCpu.since !== null
          && merged.since !== null && merged.since <= localCpu.at
          && state.cpu.at - localCpu.at <= 3 * CPU_SAMPLE_MS) {
          merged.since = Math.min(localCpu.since, merged.since)
        }
        localCpu = merged
      }
    }
    if (pVer !== lastPolicyVersion || (cachedPolicyKey && cachedPolicyKey !== pKey)) {
      if (localCpu) localCpu.since = null
    }
    lastCpuEpoch = cEpoch
    lastPolicyVersion = pVer
    cachedPolicyKey = pKey
    return effective
  }

  function sampleMemoryCpu(now, effective) {
    if (!localCpu || now < localCpu.at || now - localCpu.at >= CPU_SAMPLE_MS) {
      let counters = null
      try { counters = readCpu() } catch {}
      localCpu = sampleCpu(localCpu, counters, now, effective)
    }
    return localCpu
  }

  function cpuNeedsPersist(persisted, sampled) {
    if (!sampled) return false
    if (!persisted) return true
    if (sampled.paused !== persisted.paused) return true
    if ((sampled.counters === null) !== (persisted.counters === null)) return true
    return false
  }

  // Read the current state without taking a write lock or writing WAL frames.
  // Returns null if the database is not initialized yet (cold start requires BEGIN IMMEDIATE serialization).
  function peekState({ sample = false } = {}) {
    const file = verifyDirAndFile()
    if (!file || !lstatSync(marker, { throwIfNoEntry: false })) return null
    const db = openDb({ ensureWal: false })
    try {
      const mode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase()
      const row = db.prepare('SELECT value FROM admission WHERE id=1').get()
      if (!row?.value) throw new Error('测试闸记录不完整')
      const before = row.value
      const state = JSON.parse(before)
      reconcile(state)
      const dirty = JSON.stringify(state) !== before || mode !== 'wal'
      const effective = syncLocalCpuFromState(state)
      const now = clock()
      const sampled = sample ? sampleMemoryCpu(now, effective) : (localCpu ?? state.cpu)
      const persistCpu = sample && cpuNeedsPersist(state.cpu, sampled)
      lastStatSig = statSignature()
      return { state, now, effective, sampled, dirty, persistCpu }
    } finally { db.close() }
  }

  function change(edit, { sample = false } = {}) {
    const file = verifyDirAndFile()
    const db = openDb({ ensureWal: true })
    try {
      db.exec('BEGIN IMMEDIATE')
      if (!file) {
        db.exec('CREATE TABLE IF NOT EXISTS admission (id INTEGER PRIMARY KEY, value TEXT NOT NULL)')
        db.prepare('INSERT OR IGNORE INTO admission VALUES(1, ?)').run(JSON.stringify({
          version: 1, queue: [], owner: null, settings: {}, cpu: null, cpuPolicyVersion: 0, cpuEpoch: 0,
        }))
        if (!lstatSync(marker, { throwIfNoEntry: false })) writeFileSync(marker, '1', { flag: 'wx' })
        // A malformed override must not roll back the initial schema.
        db.exec('COMMIT; BEGIN IMMEDIATE')
      }
      const before = db.prepare('SELECT value FROM admission WHERE id=1').get().value
      const state = JSON.parse(before)
      reconcile(state)
      const effective = syncLocalCpuFromState(state)
      const now = clock()
      if (sample) {
        const sampled = sampleMemoryCpu(now, effective)
        if (cpuNeedsPersist(state.cpu, sampled)) {
          state.cpu = { ...sampled }
          state.cpuEpoch = Number(state.cpuEpoch || 0) + 1
          lastCpuEpoch = state.cpuEpoch
        }
      }
      const viewState = localCpu ? { ...state, cpu: localCpu } : state
      const result = edit(state, now, effective, viewState)
      let after = JSON.stringify(state)
      if (after !== before) {
        // Piggyback only a valid in-memory CPU delta (busy !== null) onto an already-committed write
        // (zero extra fsyncs). Never let a cold-start invalid-delta sample (busy === null, since === null)
        // overwrite an active hysteresis window; real sampler failures (counters === null) are persisted above.
        if (localCpu && localCpu.busy !== null && state.cpu && localCpu.at > state.cpu.at
          && localCpu.paused === state.cpu.paused) {
          const nextCpu = { ...localCpu }
          if (state.cpu.since !== null && nextCpu.since !== null
            && nextCpu.since <= state.cpu.at
            && nextCpu.at - state.cpu.at <= 3 * CPU_SAMPLE_MS) {
            nextCpu.since = Math.min(state.cpu.since, nextCpu.since)
          }
          state.cpu = nextCpu
          after = JSON.stringify(state)
        }
        db.prepare('UPDATE admission SET value=? WHERE id=1').run(after)
      }
      db.exec('COMMIT')
      lastStatSig = statSignature()
      return result
    } finally { db.close() }
  }

  function inspect(patch) {
    if (patch !== undefined) {
      return change((state, now) => {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new RangeError('无效的测试闸设置')
        const settings = gateSettings({ ...state.settings, ...patch })
        const previous = gateSettings(state.settings)
        if (['cpuHighPercent', 'cpuLowPercent', 'cpuHighMs', 'cpuLowMs'].some(key => settings[key] !== previous[key])) {
          if (state.cpu) state.cpu.since = null
          if (localCpu) localCpu.since = null
          state.cpuPolicyVersion = Number(state.cpuPolicyVersion || 0) + 1
          lastPolicyVersion = state.cpuPolicyVersion
        }
        state.settings = settings
        cachedSettings = settings
        const effective = gateSettings(state.settings, env)
        cachedPolicyKey = policyKeyOf(effective)
        const viewState = localCpu ? { ...state, cpu: localCpu } : state
        return describe(viewState, now, effective, hardware, env)
      }, { sample: true })
    }
    const peek = peekState({ sample: true })
    if (!peek || peek.dirty || peek.persistCpu) {
      return change((state, now, effective, viewState) => describe(viewState, now, effective, hardware, env), { sample: true })
    }
    const viewState = peek.sampled ? { ...peek.state, cpu: peek.sampled } : peek.state
    return describe(viewState, peek.now, peek.effective, hardware, env)
  }

  function status() {
    try { return inspect() } catch { return unknown() }
  }

  // #609: Pure in-memory 1Hz CPU sampling — zero SQLite open/write/fsync during steady state.
  // Only opens gate.sqlite when CPU pause state actually flips (false <-> true) or settings file changed externally.
  function monitor() {
    let disposed = false
    let ticks = 0
    try { peekState({ sample: false }) } catch {}
    const tick = () => {
      if (disposed) return
      ticks += 1
      // Refresh settings if another process modified gate.sqlite (check stat every 10s, zero SQLite opens otherwise).
      if (ticks % 10 === 0) {
        try {
          const sig = statSignature()
          if (sig !== lastStatSig) peekState({ sample: false })
        } catch {}
      }
      let effective
      try { effective = gateSettings(cachedSettings || {}, env) } catch { return }
      const beforePaused = localCpu?.paused ?? false
      const beforeBroken = localCpu ? localCpu.counters === null : false
      const now = clock()
      const next = sampleMemoryCpu(now, effective)
      if (next.paused !== beforePaused || (next.counters === null) !== beforeBroken) {
        try {
          change((state, writeNow, eff) => {
            if (!state.cpu || state.cpu.at <= next.at) {
              state.cpu = { ...next }
              state.cpuEpoch = Number(state.cpuEpoch || 0) + 1
              lastCpuEpoch = state.cpuEpoch
              localCpu = { ...next }
            } else {
              localCpu = sampleCpu({ ...state.cpu }, next.counters, writeNow, eff)
              if (cpuNeedsPersist(state.cpu, localCpu)) {
                state.cpu = { ...localCpu }
                state.cpuEpoch = Number(state.cpuEpoch || 0) + 1
                lastCpuEpoch = state.cpuEpoch
              }
            }
          })
        } catch {}
      }
    }
    const timer = setInterval(tick, CPU_SAMPLE_MS)
    timer.unref()
    return () => { disposed = true; clearInterval(timer) }
  }

  // Do not forget a withdrawal if another process briefly locks the database.
  function withdraw(id) {
    try {
      change(state => {
        state.queue = state.queue.filter(item => item.id !== id)
        for (const holder of allOwners(state)) {
          if (holder.id === id) holder.done = true
          if (holder.runner?.id === id) holder.runner.done = true
        }
        reconcile(state)
      })
    } catch {
      const retry = setTimeout(() => withdraw(id), CPU_SAMPLE_MS)
      retry.unref()
    }
  }

  function lease(id, limit, claim, kind = 'exclusive') {
    let released = false
    const stop = claim === id ? monitor() : null
    return {
      limit,
      kind,
      exclusive: kind === 'exclusive',
      env: { IC_GATE_SESSION: id, IC_GATE_DIRECTORY: dir },
      workerEnv: { IC_GATE_WORKER: '1', INFINITE_CODE_TEST_SESSION: JSON.stringify({ id, dir }) },
      track(pid) {
        if (!pid) return
        change(state => {
          const holder = allOwners(state).find(item => item.id === id)
          if (released || !holder || holder.done || !validPid(pid)) throw new Error('测试授权已失效')
          if (!holder.groups.includes(pid)) holder.groups.push(pid)
          if (claim && holder.runner?.id === claim) holder.runner.groups.push(pid)
        })
      },
      release() {
        if (released) return
        released = true
        stop?.()
        if (claim) withdraw(claim)
      },
    }
  }

  // Boot must not sweep or check out a replacement for a candidate still under test.
  // Scope by kernel worktree root so unrelated kernels can recover independently.
  async function waitForMergeCleanup(root, signal) {
    const scope = manifestDigest([resolve(root)])
    while (!signal.aborted) {
      try {
        const peek = peekState({ sample: false })
        if (!peek) return
        if (!allOwners(peek.state).some(holder => holder.mergeScope === scope)) {
          if (peek.dirty) {
            try { change(() => {}) } catch {}
          }
          return
        }
      } catch {} // no proof that the former group has exited
      await sleep(pollMs, undefined, { signal }).catch(err => { if (!signal.aborted) throw err })
    }
  }

  async function acquire({
    merge = false, mergeRoot, files = null, exclusive = false, light = false, renderFiles = 0, scope = '',
    signal, onWait, memory, verify, runner = false,
  } = {}) {
    const kind = classifyAdmission({ merge, exclusive, light, files, renderFiles })
    const filesCount = Array.isArray(files) && files.length > 0 ? files.length : null
    const cleanScope = typeof scope === 'string' ? scope.trim().slice(0, 64) : ''
    const hasRender = Number.isInteger(renderFiles) && renderFiles > 0
    const ticket = {
      id: randomUUID(), pid: process.pid, at: clock(), merge, held: false, kind, filesCount,
      ...(cleanScope ? { scope: cleanScope } : {}),
      ...(hasRender ? { render: true } : {}),
    }
    let admitted = false
    let queued = false
    let checked = false
    try {
      for (;;) {
        if (signal?.aborted) return null
        const held = Boolean(await memory?.(checked))
        if (signal?.aborted) return null
        let result
        try {
          // Fast read-only check while already queued and waiting: avoid opening a write transaction every pollMs.
          let skipWrite = false
          if (queued || inherited) {
            const peek = peekState({ sample: true })
            if (peek && !peek.dirty && !peek.persistCpu) {
              const viewState = peek.sampled ? { ...peek.state, cpu: peek.sampled } : peek.state
              if (inherited) {
                const holder = allOwners(viewState).find(item => item.id === inherited)
                if (!holder || holder.done) { result = unknown(); skipWrite = true }
                else if (held) { result = { reason: 'memory', busy: viewState.cpu?.busy ?? null }; skipWrite = true }
                else if (runner && holder.runner) { result = { reason: 'running', position: 1, busy: viewState.cpu?.busy ?? null }; skipWrite = true }
              } else {
                const row = viewState.queue.find(item => item.id === ticket.id)
                if (row && row.held === held) {
                  const decision = canAdmit(viewState, row, peek.effective, hardware, env)
                  if (!decision.ok) {
                    const pos = viewState.queue.indexOf(row) + 1
                    result = {
                      position: pos, waitedMs: Math.max(0, peek.now - row.at), merge: row.merge, kind: row.kind || 'exclusive',
                      busy: viewState.cpu?.busy ?? null, reason: decision.reason,
                    }
                    skipWrite = true
                  }
                }
              }
            }
          }
          if (!skipWrite) {
            result = change((state, now, effective, viewState) => {
              if (inherited) {
                const holder = allOwners(state).find(item => item.id === inherited)
                if (!holder || holder.done) return unknown()
                if (held) return { reason: 'memory', busy: viewState.cpu?.busy ?? null }
                // A compound platform command can start several sibling runners. They must
                // never each spend the whole grant. A nested file already owns its slot.
                if (runner && holder.runner) return { reason: 'running', position: 1, busy: viewState.cpu?.busy ?? null }
                if (!checked) return { check: true }
                if (runner) holder.runner = { ...ticket, groups: [], done: false }
                return { grant: holder.limit, kind: holder.kind || 'exclusive' }
              }
              let row = state.queue.find(item => item.id === ticket.id)
              if (!row) {
                row = ticket
                state.queue.push(row)
                state.queue.sort((a, b) => Number(b.merge) - Number(a.merge)) // stable within each class
              }
              row.held = held
              const evalState = viewState.cpu ? { ...state, cpu: viewState.cpu } : state
              const decision = canAdmit(evalState, row, effective, hardware, env)
              if (!decision.ok) {
                const view = describe(evalState, now, effective, hardware, env)
                return view.waiting[state.queue.indexOf(row)]
              }
              if (!checked) return { check: true }
              const granted = { ...row, groups: [], done: false, limit: decision.grant, runner: null }
              if (merge && mergeRoot) granted.mergeScope = manifestDigest([resolve(mergeRoot)])
              setOwners(state, [...allOwners(state), granted])
              state.queue.splice(state.queue.indexOf(row), 1)
              return { grant: decision.grant, kind: granted.kind || 'exclusive' }
            }, { sample: true })
          }
          queued = !inherited
        } catch { result = unknown() }
        if (result.check) {
          await verify?.()
          checked = true
          continue
        }
        if (result.grant) {
          const grant = lease(inherited || ticket.id, result.grant, !inherited || runner ? ticket.id : null, result.kind || kind)
          admitted = true
          return grant
        }
        checked = false
        onWait?.({ position: null, waitedMs: Math.max(0, clock() - ticket.at), ...result })
        await sleep(pollMs, undefined, { signal }).catch(err => { if (!signal?.aborted) throw err })
      }
    } finally {
      if (!admitted && queued) withdraw(ticket.id)
    }
  }

  return { acquire, status, monitor, save: inspect, waitForMergeCleanup }
}

// Both the repository runner and a targeted node --test through run-with-temp enter here.
export async function admitTestRunner({ env, files, exclusive = false, light = false, renderFiles = 0, scope = '', signal, stderr = process.stderr }) {
  const gate = createTestAdmission({ env })
  const guard = !env.IC_GATE_SESSION && !parentSession(env) && process.platform === 'darwin'
    && hostPressureGuardEnabled(env.INFINITE_CODE_HOST_PRESSURE_GUARD) ? createHostPressureGuard({ signal }) : null
  let shown = ''
  const worker = env.IC_GATE_WORKER === '1' || Boolean(parentSession(env))
  const admission = await gate.acquire({
    files, exclusive, light, renderFiles, scope, signal, runner: !worker, memory: fresh => guard?.check({ fresh }),
    onWait(wait) {
      const stamp = [wait.reason, wait.position, Math.floor(wait.waitedMs / 10_000)].join('/')
      if (shown !== stamp) stderr.write('[run-tests] ' + gateWaitText(wait) + '\n')
      shown = stamp
    },
  })
  if (!admission || !worker) return admission
  // Nested commands borrow the calling file's slot. Private browser probes deliberately
  // exercise fixed parallel barriers inside one fixture, after reserveProbeQuota().
  const probe = env.IC_GATE_PROBE === '1' && env.IC_RENDER_GLOBAL_DIR && env.IC_GATE_SESSION && env.IC_RENDER_SLOTS === '2'
  return { ...admission, limit: probe ? 2 : 1 }
}
