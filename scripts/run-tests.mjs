#!/usr/bin/env node
// Shared-Chromium test runner wrapper for `npm test` (OPT-3 slices 1-2).
// Runs `node --test` over the repository test files (or caller-supplied args) with IC_RENDER_SHARED_OWNER_PID
// set to this runner's PID, then deterministically shuts down all per-slot shared Chromium hosts for this
// worktree in parallel before exiting so gate-runner / run-with-temp / render-lock-stress never observe
// orphaned browsers or temp dir races.
//
// #317 suites: `--suite all|unit|integration|render|smoke` (runner-only flag, never passed to node --test). Every
// default test file belongs to exactly one of unit, integration and render, the tier on its first line (#367,
// scripts/test-tiers.mjs); a file that cannot be read counts as render (never dropped). `all` (the default, `npm test`)
// is the full run. `smoke` is a small set of files from all three tiers and never a full run. With explicit test files
// a suite keeps only its own and refuses paths it cannot classify (globs, directories, missing files).
// Before #367 there were two suites: what was `unit` then is unit and integration now.
//
// #367 the tiers of a run go to parallel `node --test` processes, see scripts/test-tracks.mjs.
//
// #367 `--cache` (or IC_TEST_CACHE=1) takes over earlier passes of unit and integration files whose inputs have not
// changed, see scripts/test-cache.mjs. Off by default. `--no-cache` always wins, `--verify-hits <n>` runs n of them anyway.
//
// #365 one full run at a time: a run that covers all files, or all integration or all render files, first takes the
// full-run lock of this repository, shared by all of its worktrees. Two full runs side by side starve each other of
// CPU and render tokens and fail on timeouts that say nothing about the code. The waiting time is reported to the
// gate (IC_GATE_QUEUED_FILE), which does not count it against the gate timeout.
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { killTree } from '../src/harness/cli-process.mjs'
import { acquireDataDirLock, isProcessAlive, readLockFile } from '../src/lock.mjs'
import { makeRegisteredTemp, unregisterTemp } from '../src/shared/temp-registry.mjs'
import { renderLockDir, renderQuotaRoot, shutdownSharedBrowser, sweepRenderLocks } from '../test/helpers/real-render.mjs'
import { TRACE_URL, VERIFY_HITS, openTestCache, sample } from './test-cache.mjs'
import { SMOKE_TESTS, TIERS, tierOfSource } from './test-tiers.mjs'
import {
  cacheLines, detailLines, fullRunRenderSlots, planTracks, problemLines, readTrack, runLine, runsInParallel, trackLine, trackProblems, withEvents,
} from './test-tracks.mjs'

export const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SHUTDOWN_SIGNALS = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
const SIGNAL_HARD_DEADLINE_MS = 1100

export function collectDefaultTestFiles(repoRoot = REPO_ROOT) {
  const listDir = rel => readdirSync(join(repoRoot, rel))
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => `${rel}/${name}`)
  return [...listDir('test'), ...listDir('test/contracts')]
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

export const TEST_SUITES = Object.freeze(['all', ...TIERS, 'smoke'])

export class TestRunArgError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TestRunArgError'
  }
}

/** Tier of one test file. A file that cannot be read counts as render, the tier with the most room. */
export function classifyTestFile(file, repoRoot = REPO_ROOT) {
  let source
  try {
    source = readFileSync(resolve(repoRoot, String(file)), 'utf8')
  } catch {
    return 'render'
  }
  return tierOfSource(source)
}

/** Split test files into the three disjoint tiers, keeping the given order inside each. */
export function partitionTestFiles(files = [], repoRoot = REPO_ROOT) {
  const tiers = Object.fromEntries(TIERS.map(tier => [tier, []]))
  for (const file of files) tiers[classifyTestFile(file, repoRoot)].push(file)
  return tiers
}

/** Default test files of one suite; 'all' is exactly collectDefaultTestFiles(). */
export function collectSuiteTestFiles(suite = 'all', repoRoot = REPO_ROOT) {
  const name = normalizeSuite(suite)
  const files = collectDefaultTestFiles(repoRoot)
  if (name === 'smoke') return files.filter(file => SMOKE_TESTS.includes(file))
  return name === 'all' ? files : partitionTestFiles(files, repoRoot)[name]
}

function normalizeSuite(value) {
  const name = String(value ?? '')
  if (!TEST_SUITES.includes(name)) {
    throw new TestRunArgError(`invalid --suite value ${JSON.stringify(name)}: expected one of ${TEST_SUITES.join(', ')}`)
  }
  return name
}

/** Remove the runner-only `--suite <name>` / `--suite=<name>` (before any `--`) and validate it. */
export function extractSuiteArg(userArgs = []) {
  const args = Array.isArray(userArgs) ? userArgs.map(String) : []
  const rest = []
  let suite = null
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { rest.push(...args.slice(i)); break }
    if (arg === '--suite' || arg.startsWith('--suite=')) {
      if (suite !== null) throw new TestRunArgError('--suite given more than once')
      if (arg === '--suite') {
        if (i + 1 >= args.length) throw new TestRunArgError(`missing value for --suite: expected one of ${TEST_SUITES.join(', ')}`)
        suite = normalizeSuite(args[++i])
      } else {
        suite = normalizeSuite(arg.slice('--suite='.length))
      }
      continue
    }
    rest.push(arg)
    if (VALUE_FLAGS.has(arg) && i + 1 < args.length) rest.push(args[++i])
  }
  return { suite: suite ?? 'all', args: rest }
}

/** Remove the runner-only `--cache`, `--no-cache` and `--verify-hits <n>`: { cache: null | { enabled, verify }, args }. */
function extractCacheArgs(args = []) {
  const rest = []
  const seen = {}
  const count = text => {
    if (!/^\d{1,4}$/.test(text ?? '')) throw new TestRunArgError(`invalid --verify-hits value ${JSON.stringify(text ?? '')}: expected a number of files`)
    return Number(text)
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { rest.push(...args.slice(i)); break }
    if (arg === '--cache') seen.on = true
    else if (arg === '--no-cache') seen.off = true
    else if (arg === '--verify-hits') seen.verify = count(args[++i])
    else if (arg.startsWith('--verify-hits=')) seen.verify = count(arg.slice('--verify-hits='.length))
    else {
      rest.push(arg)
      if (VALUE_FLAGS.has(arg) && i + 1 < args.length) rest.push(args[++i])
    }
  }
  if (!Object.keys(seen).length) return { cache: null, args: rest }
  return { cache: { enabled: !seen.off, verify: seen.verify ?? VERIFY_HITS }, args: rest }
}

/** Indexes of positional (test file / pattern) arguments: non-flags outside flag values, and everything after `--`. */
function positionalIndexes(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      for (let j = i + 1; j < args.length; j++) out.push(j)
      break
    }
    if (VALUE_FLAGS.has(arg)) { i += 1; continue }
    if (!arg.startsWith('-')) out.push(i)
  }
  return out
}

const isExistingFile = (arg, repoRoot) => {
  try { return statSync(resolve(repoRoot, arg)).isFile() } catch { return false }
}

/** Explicit file argument → repository-relative POSIX path (as given when it lies outside the repository). */
const repoRelative = (arg, repoRoot) => {
  const rel = relative(resolve(repoRoot), resolve(repoRoot, arg))
  return !rel || rel.startsWith('..') || isAbsolute(rel) ? arg : rel.split(sep).join('/')
}

function classifyExplicitFile(arg, suite, repoRoot) {
  if (!isExistingFile(arg, repoRoot)) {
    throw new TestRunArgError(`--suite ${suite} cannot classify ${JSON.stringify(arg)}: not an existing test file `
      + '(globs and directories are not expanded here; use --suite all to pass them to node --test)')
  }
  if (suite === 'smoke') return SMOKE_TESTS.includes(repoRelative(arg, repoRoot)) ? 'smoke' : ''
  return classifyTestFile(arg, repoRoot)
}

// The pre-#317 argument handling, unchanged for --suite all (`npm test`): explicit args pass through
// unchanged; without any positional argument the full default file list is appended.
function nodeArgsFor(args, repoRoot) {
  const explicit = positionalIndexes(args).map(i => args[i])
  if (!explicit.length) {
    const files = collectDefaultTestFiles(repoRoot)
    return { nodeArgs: ['--test', ...args, ...files], files }
  }
  const files = explicit.every(arg => isExistingFile(arg, repoRoot)) ? explicit.map(arg => repoRelative(arg, repoRoot)) : null
  return { nodeArgs: ['--test', ...args], files }
}

const flagsOf = args => {
  const positional = new Set(positionalIndexes(args))
  return args.filter((arg, i) => arg !== '--' && !positional.has(i))
}

/**
 * Plan one run: { suite, nodeArgs, flags, files, excluded, cache }. `files` is the concrete list the run covers (null when
 * explicit arguments are passed through unchanged under --suite all), `flags` the arguments that are not files,
 * `excluded` the explicit files dropped because they belong to another suite, `cache` what the arguments say about the
 * result cache (null: nothing). Throws TestRunArgError on an invalid --suite or an explicit file that cannot be classified.
 */
export function planTestRun(userArgs = [], repoRoot = REPO_ROOT) {
  const { suite, args: others } = extractSuiteArg(userArgs)
  const { cache, args } = extractCacheArgs(others)
  const flags = flagsOf(args)
  if (suite === 'all') return { suite, flags, ...nodeArgsFor(args, repoRoot), excluded: [], cache }
  const positional = positionalIndexes(args)
  if (positional.length === 0) {
    const files = collectSuiteTestFiles(suite, repoRoot)
    // 传空清单会让 node --test 自动发现并执行另一套件的文件。
    if (!files.length) throw new TestRunArgError(`no test files for --suite ${suite}`)
    return { suite, flags, nodeArgs: ['--test', ...args, ...files], files, excluded: [], cache }
  }
  const drop = new Set()
  const files = []
  const excluded = []
  for (const i of positional) {
    if (classifyExplicitFile(args[i], suite, repoRoot) === suite) files.push(repoRelative(args[i], repoRoot))
    else { drop.add(i); excluded.push(args[i]) }
  }
  if (files.length === 0) {
    throw new TestRunArgError(`none of the given test files belong to --suite ${suite} (all ${excluded.length} are in other suites)`)
  }
  return { suite, flags, nodeArgs: ['--test', ...args.filter((_, i) => !drop.has(i))], files, excluded, cache }
}

export function buildNodeTestArgs(userArgs = [], repoRoot = REPO_ROOT) {
  return planTestRun(userArgs, repoRoot).nodeArgs
}

// ---- Full-run lock (#365) ------------------------------------------------------------------------------------
const FULL_LOCK_FILE = 'full-test.lock'
const FULL_TICKET = /^(\d{15})-(\d+)-[0-9a-f]{8}\.wait$/
const FULL_POLL_MS = 1000
// Holder and waiters touch their file on every poll. A file that stays untouched for this many polls of an observer
// belongs to a dead process whose pid was reused. Polls, not clock time: a laptop that slept must not look like that.
const FULL_STALLED_POLLS = 60
export const FULL_WAIT_MS = 60 * 60_000
// A full run behind a private lock still shares the machine with other cards' targeted runs, so its render waits get
// more room than the 90s default of a single test file.
const FULL_RENDER_WAIT_MS = 300_000

/** Lock directory of this repository's full runs. Lives next to the render quota, so it ignores a gate's private
 *  TMPDIR, and probes with a private IC_RENDER_GLOBAL_DIR stay private here too. */
export function fullRunLockDir(repoRoot = REPO_ROOT, { env = process.env } = {}) {
  let identity = resolve(repoRoot)
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (common) identity = common
  } catch {}
  try { identity = realpathSync(identity) } catch {}
  const key = createHash('sha256').update(identity).digest('hex').slice(0, 12)
  return join(renderQuotaRoot({ env }), `infinite-code-full-test-${process.getuid?.() ?? 'local'}-${key}`)
}

/** Whether a plan is a full run: every test file, every integration or every render file, or arguments whose files are
 *  unknown (globs, directories). A selection that leaves out a file of both tracks does not queue, however large it is.
 *  The unit track takes seconds and needs nothing that a full run could starve it of. */
export function isFullRun(plan, repoRoot = REPO_ROOT) {
  let all
  try { all = collectDefaultTestFiles(repoRoot) } catch { return false }
  if (!plan.files) return true
  const files = new Set(plan.files)
  if (all.every(file => files.has(file))) return true
  const tiers = partitionTestFiles(all, repoRoot)
  return ['integration', 'render'].some(tier => (plan.suite === tier || tiers[tier].length > 1) && tiers[tier].every(file => files.has(file)))
}

export class FullRunBusyError extends Error {
  constructor(message) {
    super(message)
    this.name = 'FullRunBusyError'
  }
}

/** Take the full-run lock in FIFO order. Dead holders and waiters are dropped on sight; never runs without the lock.
 *  `onWait({ holderPid, ahead, waitedMs })` is called on every poll that did not get it. */
export async function acquireFullRunLock({
  dir, timeoutMs = FULL_WAIT_MS, pollMs = FULL_POLL_MS, stalledPolls = FULL_STALLED_POLLS, onWait,
} = {}) {
  const mine = `${String(Date.now()).padStart(15, '0')}-${process.pid}-${randomBytes(4).toString('hex')}.wait`
  const lockPath = join(dir, FULL_LOCK_FILE)
  const touch = path => { const now = new Date(); utimesSync(path, now, now) }
  const beats = new Map()
  const stalled = path => {
    let mtime
    try { mtime = statSync(path).mtimeMs } catch { return false }
    const last = beats.get(path)
    const polls = last?.mtime === mtime ? last.polls + 1 : 0
    beats.set(path, { mtime, polls })
    return polls >= stalledPolls
  }
  const queued = () => readdirSync(dir).sort().filter(name => {
    const pid = Number(FULL_TICKET.exec(name)?.[2])
    if (!pid || name === mine) return name === mine
    if (isProcessAlive(pid) && !stalled(join(dir, name))) return true
    rmSync(join(dir, name), { force: true })
    return false
  })
  // The last one out removes the directory, so an arrival can lose it between mkdir and write (macOS says EINVAL).
  const enter = () => {
    for (let attempt = 1; ; attempt++) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        writeFileSync(join(dir, mine), '', { mode: 0o600 })
        return
      } catch (err) {
        if (attempt >= 20 || !['ENOENT', 'EINVAL'].includes(err.code)) throw err
      }
    }
  }
  const leave = () => {
    try { rmSync(join(dir, mine), { force: true }) } catch {}
    try { rmdirSync(dir) } catch {}
  }
  process.on('exit', leave)
  const start = performance.now()
  try {
    for (;;) {
      // Dropped by a peer while this process was suspended: the same name takes the old place back.
      try { touch(join(dir, mine)) } catch { enter() }
      const ahead = queued().indexOf(mine)
      let holderPid = readLockFile(lockPath)?.pid ?? null
      if (ahead === 0) {
        try {
          const lock = acquireDataDirLock(dir, { filename: FULL_LOCK_FILE, isAlive: pid => isProcessAlive(pid) && !stalled(lockPath) })
          const beat = setInterval(() => { try { touch(lockPath) } catch {} }, pollMs)
          beat.unref()
          const release = () => {
            clearInterval(beat)
            process.off('exit', release)
            lock.release()
            try { rmdirSync(dir) } catch {}
          }
          process.on('exit', release)
          return release
        } catch (err) {
          if (err?.code !== 'KERNEL_DATADIR_LOCKED') throw err
          holderPid = err.holderPid
        }
      }
      const waitedMs = performance.now() - start
      if (waitedMs >= timeoutMs) {
        throw new FullRunBusyError(`等待同仓的另一场全量测试超过 ${Math.round(timeoutMs / 1000)} 秒，本次没有运行任何测试`
          + `（持有者 pid ${holderPid ?? '未知'}，前面还有 ${ahead} 场排队，锁目录 ${dir}）`)
      }
      onWait?.({ holderPid, ahead, waitedMs })
      await new Promise(done => setTimeout(done, Math.min(pollMs, timeoutMs - waitedMs)))
    }
  } finally {
    process.off('exit', leave)
    leave()
  }
}

/** Queue one full run and tell both the reader of the log and the gate that it is waiting, not hanging. */
async function enterFullRun(repoRoot, env) {
  let shown = ''
  let waited = 0
  const configured = Number(env.IC_FULL_TEST_WAIT_MS)
  const release = await acquireFullRunLock({
    dir: fullRunLockDir(repoRoot, { env }),
    ...(configured > 0 ? { timeoutMs: configured } : {}),
    onWait({ holderPid, ahead, waitedMs }) {
      waited = waitedMs
      if (env.IC_GATE_QUEUED_FILE) try { writeFileSync(env.IC_GATE_QUEUED_FILE, String(Math.round(waitedMs))) } catch {}
      const line = `正在跑的是 pid ${holderPid ?? '未知'}，前面还有 ${ahead} 场排队`
      if (line !== shown) process.stderr.write(`[run-tests] 同仓已有一场全量测试，排队等待：${line}\n`)
      shown = line
    },
  })
  if (shown) process.stderr.write(`[run-tests] 轮到本次全量测试，共等待 ${Math.round(waited / 1000)} 秒\n`)
  return release
}

export async function runTestSuite(userArgs = [], options = {}) {
  return runTestPlan(planTestRun(userArgs, options.repoRoot), options)
}

/** Move the files whose earlier pass still holds from `files` to `cached` of each track. Null when the cache cannot be used. */
function useCache({ tracks, plan, repoRoot, env, childEnv, traceDir, say }) {
  const covers = tier => tier === 'unit' || tier === 'integration'
  const covered = tracks.filter(track => covers(track.tier))
  if (!covered.length) return null
  const cache = openTestCache({ repoRoot, env, runEnv: childEnv, flags: plan.flags, files: covered.flatMap(track => track.files) })
  if (cache.refused) {
    say(process.stderr, `本次不用结果缓存，全部实跑：${cache.refused}`)
    return null
  }
  mkdirSync(traceDir)
  const hits = cache.lookup(covered.flatMap(track => track.files))
  const checked = new Set(sample(hits.keys(), plan.cache?.verify ?? VERIFY_HITS))
  const saved = [...hits].filter(([file]) => !checked.has(file)).reduce((total, [, { ms }]) => total + ms, 0)
  for (const track of covered) {
    track.cached = track.files.filter(file => hits.has(file) && !checked.has(file))
    track.files = track.files.filter(file => !track.cached.includes(file))
  }
  say(process.stderr, `结果缓存：命中 ${hits.size} 个文件，抽检实跑 ${checked.size} 个，其余 ${hits.size - checked.size} 个沿用（上次合计用时 ${Math.round(saved / 1000)} 秒）`)
  return {
    covers,
    traceDir,
    keep(done) {
      const observed = done.filter(({ track }) => covers(track.tier))
      const results = new Map(observed.flatMap(({ seen }) => Object.entries(seen.clean).map(([file, tests]) => [file, { tests, ms: seen.fileMs[file] }])))
      const ran = observed.flatMap(({ track }) => track.files)
      const broken = [...checked].filter(file => ran.includes(file) && !results.has(file))
      for (const file of broken) cache.drop(file)
      const refused = cache.keep(results, traceDir)
      return { refused, broken, stored: results.size - refused.size }
    },
  }
}

/** Tell the gate what really ran: `executed` files, `cacheHits` taken over, `uncachedRuns` of the executed ones that left no reusable result. */
function reportCoverage(path, tracks, kept) {
  const count = key => tracks.reduce((total, track) => total + (track[key]?.length ?? 0), 0)
  const executed = count('files')
  try { writeFileSync(path, JSON.stringify({ executed, cacheHits: count('cached'), uncachedRuns: executed - (kept?.stored ?? 0) })) } catch {}
}

// 画像与普通运行共用同一执行路径，画像核对的文件清单就是实际启动的那一份。`eventsPath` 收下全部轨道的文件级事件。
export async function runTestPlan(plan, {
  repoRoot = REPO_ROOT,
  env = process.env,
  stdio = 'inherit',
  lockDir = renderLockDir(),
  eventsPath = '',
} = {}) {
  const say = (stream, line) => { if (stdio === 'inherit') stream.write(`[run-tests] ${line}\n`) }
  if (plan.excluded.length > 0) {
    process.stderr.write(`[run-tests] --suite ${plan.suite}: skipping ${plan.excluded.length} file(s) of other suites: ${plan.excluded.join(', ')}\n`)
  }
  const childEnv = { ...env }
  // A full run started by a test of a full run must not wait for its own parent.
  const nested = isProcessAlive(env.IC_FULL_TEST_RUN)
  let leaveFullRun = () => {}
  if (!nested && isFullRun(plan, repoRoot)) {
    try { leaveFullRun = await enterFullRun(repoRoot, env) } catch (err) {
      if (!(err instanceof FullRunBusyError)) throw err
      process.stderr.write(`[run-tests] ${err.message}\n`)
      return 1
    }
    childEnv.IC_FULL_TEST_RUN = String(process.pid)
    childEnv.IC_RENDER_LOCK_WAIT_MS ||= String(FULL_RENDER_WAIT_MS)
    childEnv.IC_RENDER_SLOTS = String(fullRunRenderSlots({ env }))
  }
  for (const name of ['IC_GATE_QUEUED_FILE', 'IC_GATE_COVERAGE_FILE', 'IC_TEST_TIER', 'IC_TEST_TRACE_DIR', 'IC_TEST_CACHE']) delete childEnv[name]
  const ownSharedScope = childEnv.IC_RENDER_ISOLATED_BROWSER !== '1' && !childEnv.IC_RENDER_SHARED_OWNER_PID
  if (ownSharedScope) childEnv.IC_RENDER_SHARED_OWNER_PID = String(process.pid)

  const started = performance.now()
  const tracks = planTracks(plan, file => classifyTestFile(file, repoRoot), { env: childEnv })
  const work = tracks ? makeRegisteredTemp('ic-test-tracks-', { worktree: repoRoot }) : ''
  const removeWork = () => {
    if (!work) return
    try { rmSync(work, { recursive: true, force: true }) } catch {}
    try { unregisterTemp(work) } catch {}
  }
  process.on('exit', removeWork)
  // A profile measures, so it always runs everything.
  const cache = tracks && !eventsPath && (plan.cache?.enabled ?? env.IC_TEST_CACHE === '1')
    ? useCache({ tracks, plan, repoRoot, env, childEnv, traceDir: join(work, 'trace'), say })
    : null

  const running = new Set()
  const exits = []
  let signalSeen = ''
  let shuttingDown = false

  const start = (args, { tier = '', output = stdio } = {}) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: { ...childEnv, ...(tier ? { IC_TEST_TIER: tier } : {}), ...(cache?.covers(tier) ? { IC_TEST_TRACE_DIR: cache.traceDir } : {}) },
      detached: process.platform !== 'win32',
      stdio: output,
    })
    running.add(child)
    const held = []
    child.stdout?.on('data', chunk => held.push(chunk))
    child.stderr?.on('data', chunk => held.push(chunk))
    const exited = new Promise(resolveExit => {
      let status = null
      child.once('exit', (code, signal) => {
        status = { code, signal }
        running.delete(child)
        if (!child.stdout) resolveExit(status)
      })
      // Everything it printed has arrived.
      if (child.stdout) child.once('close', () => resolveExit(status ?? { code: 1, signal: null }))
      child.once('error', err => {
        running.delete(child)
        process.stderr.write(`[run-tests] failed to spawn node --test: ${err?.message || err}\n`)
        resolveExit({ code: 1, signal: null })
      })
    })
    exits.push(exited)
    return exited.then(result => ({ ...result, output: Buffer.concat(held) }))
  }

  const teardownShared = signalMode => (ownSharedScope
    ? shutdownSharedBrowser({ lockDir, ownerPid: process.pid, signalMode }).catch(() => {})
    : Promise.resolve())

  const reRaise = sig => {
    for (const s of SHUTDOWN_SIGNALS) process.off(s, onSignal)
    leaveFullRun()
    removeWork()
    if (process.platform === 'win32') process.exit(sig === 'SIGINT' ? 130 : 143)
    process.kill(process.pid, sig)
  }

  const killAll = sig => { for (const child of running) try { killTree(child, sig) } catch {} }

  const onSignal = sig => {
    if (shuttingDown) {
      killAll('SIGKILL')
      void teardownShared(true).finally(() => {
        try { sweepRenderLocks(dirname(lockDir)) } catch {}
        reRaise(sig)
      })
      return
    }
    shuttingDown = true
    signalSeen = sig
    killAll(sig)
    let deadlineTimer
    const deadline = new Promise(resolveWait => { deadlineTimer = setTimeout(resolveWait, SIGNAL_HARD_DEADLINE_MS) })
    const childDone = Promise.race([Promise.all(exits), deadline]).then(() => killAll('SIGKILL'))
    const cleanup = Promise.allSettled([childDone, teardownShared(true)]).then(() => teardownShared(true))
    Promise.race([cleanup, deadline]).finally(() => {
      clearTimeout(deadlineTimer)
      try { sweepRenderLocks(dirname(lockDir)) } catch {}
      reRaise(sig)
    })
  }

  for (const sig of SHUTDOWN_SIGNALS) process.on(sig, onSignal)

  // The longest track writes straight to the terminal, the others are printed when it is done.
  const filled = tracks?.filter(track => track.files.length)
  const front = filled?.at(-1)
  const roots = [repoRoot]
  try { roots.push(realpathSync(repoRoot)) } catch {}
  const runTrack = async track => {
    const events = join(work, `${track.tier}.jsonl`)
    const from = performance.now()
    const observed = cache?.covers(track.tier) ? ['--import', TRACE_URL] : []
    const exit = await start([...track.args, ...observed, ...withEvents(plan.flags, events), ...track.files],
      { tier: track.tier, output: track === front || stdio !== 'inherit' ? stdio : ['inherit', 'pipe', 'pipe'] })
    const seen = readTrack(events, { files: track.files, roots })
    // A file that was asked for and never reported did not run. An exit code of 0 does not make up for that.
    if (exit.code === 0 && seen.unreported.length) exit.code = 1
    const done = { track, exit, seen, events }
    say(process.stderr, trackLine(done, performance.now() - from))
    return done
  }
  const runTracks = async () => {
    const done = []
    if (runsInParallel()) done.push(...await Promise.all(filled.map(runTrack)))
    else for (const track of filled) if (!shuttingDown) done.push(await runTrack(track))
    const kept = shuttingDown ? null : cache?.keep(done)
    if (env.IC_GATE_COVERAGE_FILE && !shuttingDown) reportCoverage(env.IC_GATE_COVERAGE_FILE, tracks, kept)
    for (const { track, exit } of done) if (track !== front && exit.output.length) process.stdout.write(exit.output)
    if (eventsPath) writeFileSync(eventsPath, done.map(({ events }) => { try { return readFileSync(events, 'utf8') } catch { return '' } }).join(''))
    // On the stream of the test output, so that they are its last lines for whoever reads it through a pipe.
    // The reasons of the failures come last of all (#391): a gate keeps only the end, and theirs may be minutes back.
    for (const line of [
      ...done.flatMap(problemLines), ...(kept ? cacheLines(kept) : []), runLine(tracks, done, performance.now() - started),
      ...detailLines(done.flatMap(trackProblems)),
    ]) say(process.stdout, line)
    return done.find(({ exit }) => exit.code !== 0)?.exit ?? { code: 0, signal: null }
  }

  const result = tracks
    ? await runTracks()
    : await start(eventsPath && plan.files
      ? ['--test', ...withEvents(plan.flags, eventsPath), ...plan.files]
      : eventsPath ? withEvents(plan.nodeArgs, eventsPath) : plan.nodeArgs)
  for (const sig of SHUTDOWN_SIGNALS) process.off(sig, onSignal)
  await teardownShared(false)
  if (ownSharedScope) {
    try { sweepRenderLocks(dirname(lockDir)) } catch {}
  }
  leaveFullRun()
  removeWork()
  process.off('exit', removeWork)

  if (signalSeen) return signalSeen === 'SIGINT' ? 130 : 143
  if (result.signal) {
    if (process.platform === 'win32') return result.signal === 'SIGINT' ? 130 : 143
    process.kill(process.pid, result.signal)
  }
  return result.code ?? 1
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  try {
    process.exitCode = await runTestSuite(process.argv.slice(2))
  } catch (err) {
    if (!(err instanceof TestRunArgError)) throw err
    process.stderr.write(`[run-tests] ${err.message}\n`)
    process.exitCode = 2
  }
}
