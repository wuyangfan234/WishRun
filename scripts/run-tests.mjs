#!/usr/bin/env node
// Shared-Chromium test runner wrapper for `npm test` (OPT-3 slices 1-2).
// Runs `node --test` over the repository test files (or caller-supplied args) with IC_RENDER_SHARED_OWNER_PID
// set to this runner's PID, then deterministically shuts down all per-slot shared Chromium hosts for this
// worktree in parallel before exiting so gate-runner / run-with-temp / render-lock-stress never observe
// orphaned browsers or temp dir races.
//
// #317 suites: `--suite all|unit|render` (runner-only flag, never passed to node --test). Every default test file
// belongs to exactly one suite, decided statically from its source: a file containing `renderTest(` is in the
// render suite, every other file in the unit suite; a file that cannot be read counts as render (never dropped).
// `all` (the default, `npm test`) is the unchanged full run. With explicit test files, unit/render keep only the
// files of that suite and refuse paths they cannot classify (globs, directories, missing files).
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { killTree } from '../src/harness/cli-process.mjs'
import { renderLockDir, shutdownSharedBrowser, sweepRenderLocks } from '../test/helpers/real-render.mjs'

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

export const TEST_SUITES = Object.freeze(['all', 'unit', 'render'])
export const RENDER_SUITE_MARKER = 'renderTest('

export class TestRunArgError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TestRunArgError'
  }
}

/** Static suite of one test file: 'render' when its source contains `renderTest(` or cannot be read, else 'unit'. */
export function classifyTestFile(file, repoRoot = REPO_ROOT) {
  let source
  try {
    source = readFileSync(resolve(repoRoot, String(file)), 'utf8')
  } catch {
    return 'render'
  }
  return source.includes(RENDER_SUITE_MARKER) ? 'render' : 'unit'
}

/** Split test files into the two disjoint suites, keeping the given order inside each suite. */
export function partitionTestFiles(files = [], repoRoot = REPO_ROOT) {
  const suites = { unit: [], render: [] }
  for (const file of files) suites[classifyTestFile(file, repoRoot)].push(file)
  return suites
}

/** Default test files of one suite; 'all' is exactly collectDefaultTestFiles(). */
export function collectSuiteTestFiles(suite = 'all', repoRoot = REPO_ROOT) {
  const name = normalizeSuite(suite)
  const files = collectDefaultTestFiles(repoRoot)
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

/**
 * Plan one run: { suite, nodeArgs, files, excluded }. `files` is the concrete list the run covers (null when explicit
 * arguments are passed through unchanged under --suite all), `excluded` the explicit files dropped because they belong
 * to the other suite. Throws TestRunArgError on an invalid --suite or an explicit file that cannot be classified.
 */
export function planTestRun(userArgs = [], repoRoot = REPO_ROOT) {
  const { suite, args } = extractSuiteArg(userArgs)
  if (suite === 'all') return { suite, ...nodeArgsFor(args, repoRoot), excluded: [] }
  const positional = positionalIndexes(args)
  if (positional.length === 0) {
    const files = collectSuiteTestFiles(suite, repoRoot)
    // 传空清单会让 node --test 自动发现并执行另一套件的文件。
    if (!files.length) throw new TestRunArgError(`no test files for --suite ${suite}`)
    return { suite, nodeArgs: ['--test', ...args, ...files], files, excluded: [] }
  }
  const drop = new Set()
  const files = []
  const excluded = []
  for (const i of positional) {
    if (classifyExplicitFile(args[i], suite, repoRoot) === suite) files.push(repoRelative(args[i], repoRoot))
    else { drop.add(i); excluded.push(args[i]) }
  }
  if (files.length === 0) {
    throw new TestRunArgError(`none of the given test files belong to --suite ${suite} (all ${excluded.length} are in the other suite)`)
  }
  return { suite, nodeArgs: ['--test', ...args.filter((_, i) => !drop.has(i))], files, excluded }
}

export function buildNodeTestArgs(userArgs = [], repoRoot = REPO_ROOT) {
  return planTestRun(userArgs, repoRoot).nodeArgs
}

export async function runTestSuite(userArgs = [], options = {}) {
  return runTestPlan(planTestRun(userArgs, options.repoRoot), options)
}

// 画像与普通运行共用同一执行路径，画像核对的文件清单就是实际启动的那一份。
export async function runTestPlan(plan, {
  repoRoot = REPO_ROOT,
  env = process.env,
  stdio = 'inherit',
  lockDir = renderLockDir(),
} = {}) {
  const { nodeArgs } = plan
  if (plan.excluded.length > 0) {
    process.stderr.write(`[run-tests] --suite ${plan.suite}: skipping ${plan.excluded.length} file(s) of the other suite: ${plan.excluded.join(', ')}\n`)
  }
  const childEnv = { ...env }
  const ownSharedScope = childEnv.IC_RENDER_ISOLATED_BROWSER !== '1' && !childEnv.IC_RENDER_SHARED_OWNER_PID
  if (ownSharedScope) childEnv.IC_RENDER_SHARED_OWNER_PID = String(process.pid)

  const child = spawn(process.execPath, nodeArgs, {
    cwd: repoRoot,
    env: childEnv,
    detached: process.platform !== 'win32',
    stdio,
  })

  let signalSeen = ''
  let shuttingDown = false

  const teardownShared = signalMode => (ownSharedScope
    ? shutdownSharedBrowser({ lockDir, ownerPid: process.pid, signalMode }).catch(() => {})
    : Promise.resolve())

  const reRaise = sig => {
    for (const s of SHUTDOWN_SIGNALS) process.off(s, onSignal)
    if (process.platform === 'win32') process.exit(sig === 'SIGINT' ? 130 : 143)
    process.kill(process.pid, sig)
  }

  const childExited = new Promise(resolveExit => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
    child.once('error', err => {
      process.stderr.write(`[run-tests] failed to spawn node --test: ${err?.message || err}\n`)
      resolveExit({ code: 1, signal: null })
    })
  })

  const onSignal = sig => {
    if (shuttingDown) {
      try { killTree(child, 'SIGKILL') } catch {}
      void teardownShared(true).finally(() => {
        try { sweepRenderLocks(dirname(lockDir)) } catch {}
        reRaise(sig)
      })
      return
    }
    shuttingDown = true
    signalSeen = sig
    try { killTree(child, sig) } catch {}
    let deadlineTimer
    const deadline = new Promise(resolveWait => { deadlineTimer = setTimeout(resolveWait, SIGNAL_HARD_DEADLINE_MS) })
    const childDone = Promise.race([childExited, deadline]).then(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { killTree(child, 'SIGKILL') } catch {}
      }
    })
    const cleanup = Promise.allSettled([childDone, teardownShared(true)]).then(() => teardownShared(true))
    Promise.race([cleanup, deadline]).finally(() => {
      clearTimeout(deadlineTimer)
      try { sweepRenderLocks(dirname(lockDir)) } catch {}
      reRaise(sig)
    })
  }

  for (const sig of SHUTDOWN_SIGNALS) process.on(sig, onSignal)

  const result = await childExited
  for (const sig of SHUTDOWN_SIGNALS) process.off(sig, onSignal)
  await teardownShared(false)
  if (ownSharedScope) {
    try { sweepRenderLocks(dirname(lockDir)) } catch {}
  }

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
