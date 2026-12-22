#!/usr/bin/env node
// #317 `npm run test:profile`: per-file wall-time profile of the repository test suites.
//
// Runs the same suite runner as `npm test` (scripts/run-tests.mjs → runTestPlan: --suite selection, shared Chromium
// owner, render-lock sweep, signal teardown) with one extra node --test reporter (scripts/test-profile-reporter.mjs)
// that writes file-level JSON lines into a registered temp dir. Afterwards it prints the top-N slowest test files and
// writes a JSON report. The exit code is the test run's exit code (2 for a usage error, nothing run).
//
// Usage:
//   node scripts/test-profile.mjs [--suite all|unit|render] [--top N] [--out <path>] [node --test args...] [files...]
//   npm run test:profile -- --suite render --top 10 --out /tmp/render-profile.json
//   npm run test:profile -- test/readme.test.mjs test/k249-shared-chromium.test.mjs
//
// Without --out the JSON goes to <os tmpdir>/wishrun-test-profile/<worktree>-<hash>.json (overwritten by the next
// profile of the same worktree), never into the repository. Without any --test-reporter the human-readable progress
// uses the `dot` reporter on stdout; given reporters keep their destinations (default stdout).
// "seconds" of a file = wall time of its node --test subprocess, including time spent waiting for a render slot;
// files run concurrently, so the per-file times overlap and their sum exceeds the wall time of the run.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makeRegisteredTemp, unregisterTemp } from '../src/shared/temp-registry.mjs'
import {
  REPO_ROOT, TestRunArgError, VALUE_FLAGS, classifyTestFile, planTestRun, runTestPlan,
} from './run-tests.mjs'

export const PROFILE_SCHEMA = 'wishrun-test-profile@1'
export const DEFAULT_TOP = 20
export const PROFILE_REPORTER_URL = pathToFileURL(fileURLToPath(new URL('./test-profile-reporter.mjs', import.meta.url))).href

const USAGE = [
  'Usage: node scripts/test-profile.mjs [--suite all|unit|render] [--top N] [--out <path>] [node --test args...] [files...]',
  '',
  'Runs the test suite like `npm test` and reports per-file wall time, pass/fail/skip counts and totals.',
  '  --suite   all (default) | unit (files without renderTest() calls) | render (files with renderTest() calls)',
  `  --top     how many of the slowest files to print (default ${DEFAULT_TOP})`,
  '  --out     where to write the JSON report (default: a file under the OS temp dir, path printed at the end)',
  'Other arguments are passed to node --test unchanged (e.g. --test-concurrency=4, --test-name-pattern, test files).',
].join('\n')

function takeValue(list, i, name) {
  const arg = list[i]
  if (arg === name) {
    if (i + 1 >= list.length || list[i + 1].startsWith('--')) throw new TestRunArgError(`missing value for ${name}`)
    return { value: list[i + 1], next: i + 2 }
  }
  return { value: arg.slice(name.length + 1), next: i + 1 }
}

/** Split profile-only flags (--out, --top, --help) from the arguments that go to scripts/run-tests.mjs. */
export function parseProfileArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : []
  const rest = []
  let out = ''
  let top = DEFAULT_TOP
  let help = false
  let i = 0
  while (i < list.length) {
    const arg = list[i]
    if (arg === '--') { rest.push(...list.slice(i)); break }
    if (arg === '--help' || arg === '-h') { help = true; i += 1; continue }
    if (arg === '--out' || arg.startsWith('--out=')) {
      const { value, next } = takeValue(list, i, '--out')
      if (!value) throw new TestRunArgError('--out needs a file path')
      out = value
      i = next
      continue
    }
    if (arg === '--top' || arg.startsWith('--top=')) {
      const { value, next } = takeValue(list, i, '--top')
      if (!/^[1-9]\d*$/.test(value)) throw new TestRunArgError(`--top needs a positive integer, got ${JSON.stringify(value)}`)
      top = Number(value)
      i = next
      continue
    }
    rest.push(arg)
    if (VALUE_FLAGS.has(arg) && i + 1 < list.length) { rest.push(list[i + 1]); i += 2; continue }
    i += 1
  }
  return { out, top, help, rest }
}

function countFlag(args, name) {
  let n = 0
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (arg === name) { n += 1; i += 1; continue }
    if (arg.startsWith(`${name}=`)) { n += 1; continue }
    if (VALUE_FLAGS.has(arg)) i += 1
  }
  return n
}

/**
 * Prefix the profile reporter (and a human-readable one) to the user's run-tests arguments. node --test pairs the
 * n-th --test-reporter with the n-th --test-reporter-destination, so the profile pair goes first and user reporters
 * without destinations get stdout, as node --test would give a single reporter.
 */
export function buildProfileRunArgs(userArgs = [], jsonlPath = '') {
  const args = Array.isArray(userArgs) ? userArgs.map(String) : []
  const reporters = countFlag(args, '--test-reporter')
  const destinations = countFlag(args, '--test-reporter-destination')
  if (destinations > 0 && destinations !== reporters) {
    throw new TestRunArgError(`got ${reporters} --test-reporter but ${destinations} --test-reporter-destination; give one destination per reporter or none`)
  }
  const prefix = [`--test-reporter=${PROFILE_REPORTER_URL}`, `--test-reporter-destination=${jsonlPath}`]
  if (reporters === 0) prefix.push('--test-reporter=dot', '--test-reporter-destination=stdout')
  else if (destinations === 0) for (let i = 0; i < reporters; i++) prefix.push('--test-reporter-destination=stdout')
  return [...prefix, ...args]
}

function repoRoots(repoRoot) {
  const roots = [resolve(repoRoot)]
  try { roots.push(realpathSync(repoRoot)) } catch {}
  return roots
}

/** Absolute path reported by node --test → repository-relative POSIX path (unchanged when outside the repo). */
export function toRepoPath(file, repoRoot = REPO_ROOT) {
  const abs = String(file || '')
  for (const root of repoRoots(repoRoot)) {
    const rel = relative(root, abs)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/')
  }
  return abs
}

const COUNT_KEYS = Object.freeze(['tests', 'pass', 'fail', 'skipped', 'todo', 'cancelled'])

function fileCounts(entry) {
  if (!entry.counts && !entry.wrapper) {
    // No per-file test:summary: the file died before its runner reported (syntax error, process.exit, crash).
    // node --test counts such a file as one failed test, so the totals stay comparable with its own summary.
    const failed = entry.status === 'fail' ? 1 : 0
    return { tests: failed, pass: 0, fail: failed, skipped: 0, todo: 0, cancelled: 0 }
  }
  const c = entry.counts || {}
  const counts = {
    tests: Number(c.tests) || 0,
    pass: Number(c.passed) || 0,
    fail: Number(c.failed) || 0,
    skipped: Number(c.skipped) || 0,
    todo: Number(c.todo) || 0,
    cancelled: Number(c.cancelled) || 0,
  }
  // 文件进程的结果只在 Node 实际为它编号时计入，避免重复计算普通的用例失败。
  if (entry.wrapper) {
    counts.tests += 1
    counts[entry.wrapper] += 1
  }
  return counts
}

/**
 * Fold the reporter's JSON lines into per-file rows (sorted slowest first) and totals. `selectedFiles` (repo-relative
 * paths, or null when the caller passed globs/dirs through) lists the files the run was meant to cover; any of them
 * without a single reported line ends up in `unreported`.
 */
export function aggregateProfile(text, {
  repoRoot = REPO_ROOT,
  selectedFiles = null,
  classify = file => classifyTestFile(file, repoRoot),
} = {}) {
  const byFile = new Map()
  let total = null
  const row = file => {
    const key = toRepoPath(file, repoRoot)
    if (!byFile.has(key)) byFile.set(key, { file: key, durationMs: null, status: null, counts: null })
    return byFile.get(key)
  }
  for (const raw of String(text || '').split('\n')) {
    if (!raw.trim()) continue
    let line
    try { line = JSON.parse(raw) } catch { continue }
    if (line?.type === 'file' && line.file) {
      const r = row(line.file)
      r.durationMs = Number(line.durationMs) || 0
      r.status = line.passed === true ? 'pass' : 'fail'
    } else if (line?.type === 'wrapper' && line.file) {
      row(line.file).wrapper = line.passed ? 'pass' : 'fail'
    } else if (line?.type === 'summary' && line.file) {
      const r = row(line.file)
      r.counts = line.counts || {}
      if (r.status === null) r.status = line.success === true ? 'pass' : 'fail'
    } else if (line?.type === 'total') {
      total = line
    }
  }

  const files = [...byFile.values()].map(r => ({
    file: r.file,
    suite: classify(r.file),
    durationMs: r.durationMs === null ? null : Math.round(r.durationMs * 10) / 10,
    status: r.status || 'fail',
    ...fileCounts(r),
    summary: r.counts !== null,
  }))
  files.sort((a, b) => ((b.durationMs ?? -1) - (a.durationMs ?? -1)) || a.file.localeCompare(b.file))

  const totals = { files: files.length, failedFiles: 0, fileMsSum: 0 }
  for (const key of COUNT_KEYS) totals[key] = 0
  const suites = {}
  for (const f of files) {
    if (f.status === 'fail') totals.failedFiles += 1
    totals.fileMsSum += f.durationMs || 0
    for (const key of COUNT_KEYS) totals[key] += f[key]
    const s = suites[f.suite] || (suites[f.suite] = { files: 0, tests: 0, fileMsSum: 0 })
    s.files += 1
    s.tests += f.tests
    s.fileMsSum += f.durationMs || 0
  }
  totals.fileMsSum = Math.round(totals.fileMsSum)
  for (const s of Object.values(suites)) s.fileMsSum = Math.round(s.fileMsSum)

  const reported = new Set(files.map(f => f.file))
  const unreported = Array.isArray(selectedFiles) ? selectedFiles.filter(f => !reported.has(f)) : []
  const nodeTotals = total
    ? { ...fileCounts({ counts: total.counts, status: total.success ? 'pass' : 'fail' }), durationMs: Math.round(total.durationMs) }
    : null
  return { files, totals, suites, unreported, nodeTotals }
}

const fmtSeconds = ms => (ms === null || ms === undefined ? '-' : (ms / 1000).toFixed(2))

/** Human-readable summary: totals, the top-N slowest files, per-suite sums and where the JSON went. */
export function formatProfileTable(report, { top = DEFAULT_TOP, outPath = '' } = {}) {
  const t = report.totals
  const lines = ['']
  lines.push(`[test-profile] suite=${report.suite} exit=${report.exitCode} wall=${fmtSeconds(report.wallMs)}s files=${t.files} `
    + `tests=${t.tests} pass=${t.pass} fail=${t.fail} skipped=${t.skipped} todo=${t.todo} cancelled=${t.cancelled} failedFiles=${t.failedFiles}`)
  const shown = report.files.slice(0, top)
  lines.push(`[test-profile] top ${shown.length} of ${report.files.length} files by wall time of their node --test subprocess `
    + '(includes waiting for a render slot; files overlap):')
  const header = ['#', 'seconds', 'suite', 'tests', 'pass', 'fail', 'skip', 'todo', 'cancel', 'file']
  const rows = shown.map((f, i) => [String(i + 1), fmtSeconds(f.durationMs), f.suite, String(f.tests), String(f.pass), String(f.fail),
    String(f.skipped), String(f.todo), String(f.cancelled), f.status === 'fail' ? `${f.file}  [FAIL]` : f.file])
  const widths = header.map((h, col) => Math.max(h.length, ...rows.map(r => r[col].length)))
  const leftAligned = new Set([0, 2])
  const pad = cells => cells.map((c, col) => {
    if (col === cells.length - 1) return c
    return leftAligned.has(col) ? c.padEnd(widths[col]) : c.padStart(widths[col])
  }).join('  ')
  lines.push(`  ${pad(header)}`)
  for (const r of rows) lines.push(`  ${pad(r)}`)
  const suiteParts = Object.entries(report.suites).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, s]) => `${name} ${s.files} files / ${s.tests} tests / sum ${fmtSeconds(s.fileMsSum)}s`)
  lines.push(`[test-profile] by suite: ${suiteParts.join(' | ') || '(none)'}; sum of all file times ${fmtSeconds(t.fileMsSum)}s`)
  if (report.unreported.length) {
    lines.push(`[test-profile] WARNING ${report.unreported.length} selected file(s) reported nothing: ${report.unreported.join(', ')}`)
  }
  if (outPath) lines.push(`[test-profile] JSON report: ${outPath}`)
  return `${lines.join('\n')}\n`
}

/** Default JSON location: one file per worktree under the OS temp dir, overwritten by the next profile run. */
export function defaultProfileOutPath(repoRoot = REPO_ROOT, base = tmpdir()) {
  const hash = createHash('sha256').update(resolve(repoRoot)).digest('hex').slice(0, 8)
  const slug = basename(resolve(repoRoot)).replace(/[^A-Za-z0-9._-]/g, '_') || 'repo'
  return join(base, 'wishrun-test-profile', `${slug}-${hash}.json`)
}

export async function runProfile(argv = [], {
  repoRoot = REPO_ROOT,
  env = process.env,
  stdio = 'inherit',
  stdout = process.stdout,
  cwd = process.cwd(),
  tempBase = tmpdir(),
} = {}) {
  const opts = parseProfileArgs(argv)
  if (opts.help) { stdout.write(`${USAGE}\n`); return 0 }
  const work = makeRegisteredTemp('ic-test-profile-', { base: tempBase, worktree: repoRoot })
  const jsonl = join(work, 'events.jsonl')
  const startedAt = new Date()
  const t0 = performance.now()
  try {
    const plan = planTestRun(buildProfileRunArgs(opts.rest, jsonl), repoRoot)
    const exitCode = await runTestPlan(plan, { repoRoot, env, stdio })
    const wallMs = Math.round(performance.now() - t0)
    const text = existsSync(jsonl) ? readFileSync(jsonl, 'utf8') : ''
    const report = {
      schema: PROFILE_SCHEMA,
      suite: plan.suite,
      args: opts.rest,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      cpus: availableParallelism(),
      exitCode,
      wallMs,
      ...aggregateProfile(text, { repoRoot, selectedFiles: plan.files }),
    }
    const out = opts.out ? resolve(cwd, opts.out) : defaultProfileOutPath(repoRoot, tempBase)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
    stdout.write(formatProfileTable(report, { top: opts.top, outPath: out }))
    return exitCode
  } finally {
    rmSync(work, { recursive: true, force: true })
    unregisterTemp(work)
  }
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
    process.exitCode = await runProfile(process.argv.slice(2))
  } catch (err) {
    if (!(err instanceof TestRunArgError)) throw err
    process.stderr.write(`[test-profile] ${err.message}\n${USAGE}\n`)
    process.exitCode = 2
  }
}
