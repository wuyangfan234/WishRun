// #367 How one test run is split into tracks and what is read back from them. scripts/run-tests.mjs starts and stops
// the processes.
//
// A track is one `node --test` with the files of one tier. The tiers wait for different things: unit tests for a CPU,
// integration tests mostly for timers and child processes, render tests for a Chromium slot. In one common queue a
// few render files waiting for a slot held up everything behind them. Every track runs its files, none is skipped, and
// the run passes only when all tracks do.
//
// IC_TEST_TRACKS=0 goes back to a single `node --test`.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { resolveGlobalRenderSlots, resolveRenderSlots } from '../test/helpers/real-render.mjs'
import { TIERS, UNIT_FILE_BUDGET_MS } from './test-tiers.mjs'

export const EVENTS_REPORTER_URL = new URL('./test-profile-reporter.mjs', import.meta.url).href
const GUARD_URL = new URL('../test/helpers/tier-guard.mjs', import.meta.url).href
// One hanging unit test must not hold up the run. Far above anything a unit test may take, see UNIT_FILE_BUDGET_MS.
const UNIT_TEST_TIMEOUT_MS = 20_000
// Below this many cores the tracks run one after another.
const PARALLEL_TRACKS_MIN_CORES = 4

// Flags that describe one `node --test` process: with them the arguments go to a single one, unchanged.
const SINGLE_RUN_FLAG = /^--(?:test-concurrency|test-shard|test-isolation|experimental-test-|test-coverage-|watch)/

/** `--name value` and `--name=value` occurrences of a flag, in order. */
export function flagValues(flags, name) {
  const values = []
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === name) values.push(flags[++i])
    else if (flags[i].startsWith(name + '=')) values.push(flags[i].slice(name.length + 1))
  }
  return values
}

/**
 * Add the events reporter to a flag list. node --test pairs the n-th reporter with the n-th destination and drops its
 * default reporter as soon as one is named, so a human-readable one is spelled out as well.
 */
export function withEvents(flags, path, { human = process.stdout.isTTY || Number(process.versions.node.split('.')[0]) >= 23 ? 'spec' : 'tap' } = {}) {
  const reporters = flagValues(flags, '--test-reporter')
  const destinations = flagValues(flags, '--test-reporter-destination')
  const added = []
  if (!reporters.length) added.push(`--test-reporter=${human}`, '--test-reporter-destination=stdout')
  else if (!destinations.length) for (const _ of reporters) added.push('--test-reporter-destination=stdout')
  return [...flags, ...added, `--test-reporter=${EVENTS_REPORTER_URL}`, `--test-reporter-destination=${path}`]
}

/**
 * Render slots of a full run. It is the only one of its repository, so it draws more pages at once than a selection
 * does. One machine-wide token stays free for the gates of other cards. An explicit IC_RENDER_SLOTS always wins.
 */
export function fullRunRenderSlots({ env = process.env, cpus, memBytes } = {}) {
  const slots = resolveRenderSlots({ env, cpus })
  return env.IC_RENDER_SLOTS === undefined ? Math.max(slots, resolveGlobalRenderSlots({ env, cpus, memBytes }) - 1) : slots
}

export function trackConcurrency(tier, { cores = availableParallelism(), slots = resolveRenderSlots() } = {}) {
  if (cores < PARALLEL_TRACKS_MIN_CORES) return Math.max(1, cores - 1)
  // One file more than there are slots: it starts its kernel while the others draw. More would only wait in the queue.
  if (tier === 'render') return slots + 1
  return tier === 'unit' ? Math.ceil(cores / 2) : cores - 1
}

/**
 * Tracks of a plan in the order they are reported, or null when it has to run as one `node --test`. `tierOf` gives the
 * tier of a repository file.
 */
export function planTracks(plan, tierOf, { env = process.env, cores = availableParallelism() } = {}) {
  if (env.IC_TEST_TRACKS === '0' || !plan.files || plan.flags.some(flag => SINGLE_RUN_FLAG.test(flag))) return null
  // Several processes cannot share one report: neither a file nor a format with a single document.
  if (flagValues(plan.flags, '--test-reporter-destination').some(path => path !== 'stdout' && path !== 'stderr')) return null
  if (flagValues(plan.flags, '--test-reporter').some(name => !['spec', 'tap', 'dot'].includes(name))) return null
  const groups = Object.fromEntries(TIERS.map(tier => [tier, []]))
  for (const file of new Set(plan.files)) groups[tierOf(file)].push(file)
  const slots = resolveRenderSlots({ env, cpus: cores })
  return TIERS.filter(tier => groups[tier].length).map(tier => ({
    tier,
    files: groups[tier],
    args: [
      '--test',
      ...(tier === 'render' ? [] : ['--import', GUARD_URL]),
      `--test-concurrency=${trackConcurrency(tier, { cores, slots })}`,
      ...(tier === 'unit' && !flagValues(plan.flags, '--test-timeout').length ? [`--test-timeout=${UNIT_TEST_TIMEOUT_MS}`] : []),
    ],
  }))
}

export const runsInParallel = (cores = availableParallelism()) => cores >= PARALLEL_TRACKS_MIN_CORES

/** Relative to the repository. A file elsewhere gets its real path: Node lists its tests under that, but the file itself
 *  under the path as it was passed, which on macOS leads through a link for everything in the temp directory. */
const repoPath = (file, roots) => {
  const paths = roots.map(root => relative(resolve(root), file)).filter(path => path && !path.startsWith('..') && !isAbsolute(path))
  if (paths.length) return paths[0].split(sep).join('/')
  try { return realpathSync(file) } catch { return file }
}

/**
 * What the events of one track say: counts, failed tests, time per file, and files that never reported. `failedTests` has
 * the number of failed tests of every file that ran to its end, `exits` how the process of a failed file ended.
 */
export function readTrack(eventsPath, { files, roots }) {
  const seen = {
    tests: 0, failed: 0, skipped: 0, fileMs: {}, failures: [], failedFiles: [], unreported: [], clean: {}, failedTests: {}, exits: {}, stderr: {},
  }
  const text = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : ''
  for (const line of text.split('\n')) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    const file = event.file ? repoPath(event.file, roots) : ''
    if (event.type === 'summary') {
      const { tests = 0, failed = 0, cancelled = 0, skipped = 0 } = event.counts
      seen.tests += tests
      seen.failed += failed + cancelled
      seen.skipped += skipped
      seen.failedTests[file] = failed + cancelled
      if (tests > 0 && failed + cancelled + skipped + (event.counts.todo ?? 0) === 0) seen.clean[file] = tests
    } else if (event.type === 'file') {
      seen.fileMs[file] = Math.round(event.durationMs)
      if (event.passed) continue
      seen.failedFiles.push(file)
      seen.exits[file] = event.signal ? `信号 ${event.signal}` : Number.isInteger(event.exitCode) ? `退出码 ${event.exitCode}` : event.message
    } else if (event.type === 'fail') {
      const frames = (event.frames ?? []).map(frame => repoPath(frame, roots))
      seen.failures.push({ file, name: event.name, at: `${file}:${event.line}:${event.column}`, message: event.message, frames })
    } else if (event.type === 'stderr') seen.stderr[file] = event.text
  }
  // An explicit argument may lie outside the repository or be spelled through a link.
  const reported = new Set(Object.keys(seen.fileMs))
  const asked = files.map(file => [file, repoPath(resolve(roots[0], file), roots)])
  seen.unreported = asked.filter(([, path]) => !reported.has(path)).map(([file]) => file)
  // Tests that a helper registered: Node lists them under the helper, not under the file that ran them.
  const own = new Set(asked.map(([, path]) => path))
  seen.helpers = [...new Set(seen.failures.map(({ file }) => file).filter(file => !own.has(file)))]
  // `clean`: every test of the file ran and passed, and its process ended well. Number of tests by file.
  const failed = new Set([...seen.failedFiles, ...seen.failures.map(({ file }) => file)])
  for (const file of Object.keys(seen.clean)) if (!reported.has(file) || failed.has(file)) delete seen.clean[file]
  return seen
}

const seconds = ms => (ms / 1000).toFixed(1)
const TIER_NAMES = { unit: '单元', integration: '集成', render: '渲染' }
const SHOWN_PROBLEMS = 30
const SHOWN_DETAILS = 20
// Leaves room for the heading and for what npm prints after a failed script.
const DETAIL_ROOM = 2600

/** One line when a track ends. */
export function trackLine({ track, exit, seen }, ms) {
  return `${TIER_NAMES[track.tier]}轨${exit.code === 0 ? '通过' : `未通过（rc=${exit.code ?? exit.signal}）`}：${track.files.length} 个文件，`
    + `${seen.tests} 项测试，失败 ${seen.failed}，跳过 ${seen.skipped}，用时 ${seconds(ms)} 秒`
    + (track.cached?.length ? `，另有 ${track.cached.length} 个文件沿用缓存` : '')
}

/** What the cache did, one line each: checked again and different, not kept and why. */
export function cacheLines({ refused, broken }) {
  const reasons = Object.entries(Object.groupBy(refused.values(), reason => reason)).map(([reason, { length }]) => `${reason} ${length} 个`)
  return [
    ...broken.map(file => `缓存抽检不符 ${file}：同样的输入上次通过，这次没有通过。已删除这条记录，本次按实跑结果算`),
    ...(reasons.length ? [`结果不入缓存的非渲染测试 ${refused.size} 个，每次实跑：${reasons.join('，')}`] : []),
  ]
}

/**
 * Everything that failed in a track: { file, what }, plus `message`, `at` and `frames` where they are known. Failed tests
 * come first, then the files whose failure they do not explain (`elsewhere`: they do, but under the name of a helper).
 * Only a file that never reported its counts ended early: its process crashed, was killed or called process.exit(), and
 * the rest of its tests did not run (#391).
 */
export function trackProblems({ exit, seen }) {
  if (exit.code === 0) return []
  const listed = new Set(seen.failures.map(({ file }) => file))
  const files = seen.failedFiles.flatMap(file => {
    const failedTests = seen.failedTests[file]
    const how = seen.exits[file]
    const message = lastWords(seen.stderr[file])
    if (failedTests === undefined) return [{ file, what: `测试进程异常退出${how ? `（${how}）` : ''}`, message }]
    if (failedTests === 0) return [{ file, what: `用例都已通过，但测试进程没有正常结束${how ? `（${how}）` : ''}`, message }]
    if (listed.has(file)) return []
    return [{ file, what: `${failedTests} 条失败用例登记在 ${seen.helpers.join('、') || '其他文件'} 名下`, elsewhere: true }]
  })
  return [
    ...seen.failures.map(({ name, ...failure }) => ({ ...failure, what: name })),
    ...files,
    ...seen.unreported.map(file => ({ file, what: '没有运行结果' })),
  ]
}

/** The line of a crashed process that names its error, or else the last one it printed. */
function lastWords(stderr = '') {
  const lines = stripVTControlCharacters(stderr).split('\n').filter(line => line.trim() && !/^Node\.js v\d/.test(line))
  return lines.findLast(line => /^(?:Uncaught )?\w*Error\b/.test(line)) ?? lines.at(-1)
}

/** What went wrong in a track, by file, and unit files over their budget (reported only: a busy machine is no fault). */
export function problemLines(done) {
  const { track, seen } = done
  const failed = trackProblems(done).map(({ file, what }) => `${file}：${what}`)
  const more = failed.length - SHOWN_PROBLEMS
  const slow = track.tier === 'unit' ? Object.entries(seen.fileMs).filter(([, ms]) => ms > UNIT_FILE_BUDGET_MS) : []
  return [
    ...failed.slice(0, SHOWN_PROBLEMS).map(text => `失败 ${text}`),
    ...(more > 0 ? [`另有 ${more} 条失败`] : []),
    ...slow.map(([file, ms]) => `${file} 用时 ${seconds(ms)} 秒，超出单元测试的 ${seconds(UNIT_FILE_BUDGET_MS)} 秒预算`),
  ]
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const oneLine = text => stripVTControlCharacters(String(text)).replace(/\s+/g, ' ').trim()

/**
 * The reason of every failure, one line each. A gate keeps the last 3000 characters of the output, so this is the very
 * end of a failed run and always fits in there: the more failures, the shorter each line.
 */
export function detailLines(problems) {
  const failures = problems.filter(({ elsewhere }) => !elsewhere)
  if (!failures.length) return []
  const shown = failures.slice(0, SHOWN_DETAILS)
  const room = Math.floor(DETAIL_ROOM / shown.length) - '[run-tests] \n'.length
  return [
    `失败详情（${failures.length} 条${failures.length > shown.length ? `，列出前 ${shown.length} 条` : ''}）：`,
    ...shown.map(({ file, what, message, at = file, frames = [] }) => {
      // The line of the test file that led to the error, then the way down through the helpers.
      const inTest = frames.findIndex(frame => /\.test\.mjs:\d+:\d+$/.test(frame))
      const place = frames[inTest] ?? at
      const way = room < 400 ? [] : inTest < 0 ? frames.slice(0, 2) : frames.slice(0, inTest).reverse().slice(0, 2)
      const via = way.length ? ` | 经由 ${way.join(' → ')}` : ''
      const left = room - place.length - via.length - '   ::  | '.length
      const name = clip(oneLine(what), Math.min(120, Math.max(24, Math.floor(left / 3))))
      const reason = message ? ` | ${clip(oneLine(message), Math.min(300, Math.max(40, left - name.length)))}` : ''
      return clip(`  ${place} :: ${name}${reason}${via}`, room)
    }),
  ]
}

/** The totals, the last line of a run that passed. A gate keeps it in its record. Tests are counted only where they really ran. */
export function runLine(tracks, done, ms) {
  const sum = key => done.reduce((total, { seen }) => total + seen[key], 0)
  const covered = track => track.files.length + (track.cached?.length ?? 0)
  const files = tracks.reduce((total, track) => total + covered(track), 0)
  const cached = tracks.reduce((total, track) => total + (track.cached?.length ?? 0), 0)
  return `共 ${files} 个文件（${tracks.map(track => `${TIER_NAMES[track.tier]} ${covered(track)}`).join('，')}），`
    + (cached ? `实跑 ${files - cached}，沿用缓存 ${cached}，` : '')
    + `${sum('tests')} 项测试，失败 ${sum('failed')}，跳过 ${sum('skipped')}，用时 ${seconds(ms)} 秒`
}
