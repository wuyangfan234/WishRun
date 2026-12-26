// Multi-slot semaphore, per-slot shared Chromium concurrency, crash isolation, SIGTERM teardown,
// multi-worktree isolation and trace observability probes for OPT-3 slice 2 (#253).
// Placed under test/helpers/ so test/render-lock.test.mjs's static renderTest-before-launchChromium
// guard continues to apply strictly to test/*.test.mjs files.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createFileGate, waitUntil } from './deterministic.mjs'
import { listSharedLeftovers } from './k249-shared-probe.mjs'
import {
  DESKTOP_MOUSE_ARGS, acquireRenderLock, fetchBounded, findChromium, readDevToolsPort, renderLockDir, renderQuotaDir, reserveProbeQuota, slotLockDir,
} from './real-render.mjs'
import { copyWithImports } from './fake-worktree.mjs'
import { makeTempRoot, removeTempRoot } from './temp-dir.mjs'
import { processGroupAlive, readTempRegistry } from '../../src/shared/temp-registry.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const REAL_RENDER_URL = pathToFileURL(fileURLToPath(new URL('./real-render.mjs', import.meta.url))).href
const RUN_TESTS_PATH = fileURLToPath(new URL('../../scripts/run-tests.mjs', import.meta.url))
const TRACE_TOOL_PATH = fileURLToPath(new URL('../../.agents/tools/render-lock-trace', import.meta.url))

// How long a slot may take to hold its Chromium. A Chromium that never answers is given the same 25s by launchChromium,
// so its own error comes too late: what the wait found on the spot has to tell the reason (#391).
const READY_MS = 25_000
// Where one slot goes wrong on purpose its budget is short, but the other one still has to start a real Chromium, and that
// takes as long as the machine is busy. The report waits this long for it (#436). It has to stay below the 25s after
// which the launch that goes wrong gives up by itself.
const HEALTHY_MS = 20_000
// A file that keeps its slot for the probe must outlast the wait for the others, or two slots are never held at once.
const HOLD_MS = 60_000

const pidGone = pid => {
  try { process.kill(pid, 0); return false } catch (err) { return err?.code === 'ESRCH' }
}

function cleanChildEnv(tmp, extra = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('INFINITE_CODE_') && k !== 'INFINITE_CODE_CHROMIUM') continue
    if (
      k === 'NODE_TEST_CONTEXT'
      || k === 'IC_RENDER_LOCK_KEY'
      || k === 'IC_RENDER_SHARED_OWNER_PID'
      || k === 'IC_RENDER_ISOLATED_BROWSER'
      || k === 'IC_RENDER_SLOTS'
      || k === 'IC_RENDER_TRACE'
      || k === 'IC_RENDER_GLOBAL_SLOTS'
      || k === 'IC_RENDER_GLOBAL_DIR'
    ) continue
    env[k] = v
  }
  env.TMPDIR = tmp
  if (process.platform === 'win32') env.TEMP = env.TMP = tmp
  // #318: the probe's machine-wide quota lives in its own TMPDIR, so leftovers there are checked too and the probe
  // never queues behind (or holds tokens from) the real render tests of the running gate.
  env.IC_RENDER_GLOBAL_DIR = tmp
  return { ...env, ...extra }
}

export function spawnCollect(cmd, args, opts = {}) {
  const proc = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  proc.stdout.on('data', d => { stdout += String(d) })
  proc.stderr.on('data', d => { stderr += String(d) })
  const exit = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })))
  const closed = new Promise(resolve => proc.once('close', resolve))
  return { proc, exit, closed, ended: () => proc.exitCode !== null || proc.signalCode !== null, stdout: () => stdout, stderr: () => stderr }
}

const names = dir => { try { return readdirSync(dir) } catch { return [] } }

/** Claims in a probe's private lock root: the marker of every held slot, token and Chromium host, with who holds it. */
function claimsIn(tmp) {
  return names(tmp).filter(name => /\.lock(?:\.slot-\d+)?(?:\.host)?$/.test(name)).flatMap(name => names(join(tmp, name)).flatMap(owner => {
    try { return [{ name, pid: Number(owner.split('-')[0]), ...JSON.parse(readFileSync(join(tmp, name, owner, 'holder.json'), 'utf8')) }] } catch { return [] }
  }))
}

const shortName = name => name.replace(/^infinite-code-render-\w+?-/, '')

const linesOf = (command, ...args) => execFileSync(command, args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, timeout: 5000,
}).split('\n')

/** Who answers on the DevTools port that a Chromium says it has (#395: it binds one itself). A Chromium that could not have
 *  its port on 127.0.0.1 takes the same one on [::1] without an error, and nobody ever finds it there. */
async function describeChromium({ name, browserPid, userDataDir }) {
  name = shortName(name)
  if (pidGone(browserPid)) return `${name}: Chromium pid ${browserPid} is gone`
  const port = readDevToolsPort(userDataDir)
  if (!port) return `${name}: Chromium pid ${browserPid} runs, but has not reported a DevTools port`
  const answers = await Promise.all(['127.0.0.1', '[::1]'].map(async host => {
    try {
      const res = await fetchBounded(`http://${host}:${port}/json/version`, {}, 1000)
      return `${host} ${(await res.text()).includes('webSocketDebuggerUrl') ? 'is Chromium' : `is something else (HTTP ${res.status})`}`
    } catch (err) { return `${host} does not answer (${err.cause?.code || err.name})` }
  }))
  return `${name}: Chromium pid ${browserPid} runs, DevTools port ${port}: ${answers.join(', ')}`
}

// ---- A stand-in for Chromium (#391) ------------------------------------------------------------------------------

/** Writes a shell script to launch instead of `binary`. Its first launch is the real one, every later one runs the shell
 *  code `fails` before that. Each launch leaves a line in `root`, see launchesOf().
 *  The shell itself decides who is first, by creating a file that must not exist (noclobber, O_EXCL). `mkdir` is no such
 *  claim: the one of Ubuntu 26.04 (uutils 0.10) looks first and then takes a directory that another process has just
 *  created for its own. Of two launches at the same moment both were the first one, and nothing went wrong (#401). */
export function standInChromium(root, { binary, fails }) {
  const launcher = join(root, 'chromium')
  writeFileSync(launcher, `#!/bin/sh
slot='?' args=''
case "$IC_SHARED_BROWSER_CONFIG" in *'"slot":'*) slot=\${IC_SHARED_BROWSER_CONFIG##*'"slot":'}; slot=\${slot%%[!0-9]*};; esac
for arg in "$@"; do case "$arg" in --remote-debugging-port=*|--user-data-dir=*) args="$args $arg";; esac; done
launch() { echo "$$ slot $slot at $(date -u +%H:%M:%SZ), $1:$args" >> '${root}/launches'; }
if (set -C; : > '${root}/first') 2>/dev/null; then launch 'the real one'; exec '${binary}' "$@"; fi
launch 'goes wrong'
${fails}
exec '${binary}' "$@"
`, { mode: 0o755 })
  return launcher
}

/** One line for each launch of the stand-in in `root`: its pid and slot, which way it went, and what that pid is now.
 *  Paths in `root` are given without it, a gate keeps only the beginning of a message. */
export function launchesOf(root) {
  let launches
  try { launches = readFileSync(join(root, 'launches'), 'utf8').trim().split('\n') } catch { return [] }
  let now
  try {
    const table = processTable()
    now = pid => { const row = table.get(pid); return row ? `${row.stat} ${row.command.slice(0, 200)}` : 'gone' }
  } catch (err) { now = () => `unknown (${err.message})` }
  return launches.map(line => `launch pid ${line}; now ${now(parseInt(line, 10))}`.replaceAll(`${root}/`, ''))
}

const describeBrowsers = claims => Promise.all(claims.filter(({ browserPid }) => browserPid).map(describeChromium))
const healthy = line => line.includes('127.0.0.1 is Chromium')

/** What every slot, Chromium, launch of a stand-in and run is at. */
async function describeSlots({ runs, tmp, gates }) {
  const claims = claimsIn(tmp)
  const browsers = await describeBrowsers(claims)
  // What is wrong comes first: a gate keeps only the beginning of a message.
  const lines = [
    ...Object.entries(gates).filter(([, gate]) => !gate.isReady()).map(([name]) => `${name} is not ready`),
    ...browsers.filter(line => !healthy(line)), ...launchesOf(dirname(tmp)), ...browsers.filter(healthy),
  ]
  for (const [name, gate] of Object.entries(gates)) if (gate.isReady()) lines.push(`${name} is ready: ${gate.readReady()}`)
  for (const { name, pid, file, steps = [] } of claims.filter(({ browserPid }) => !browserPid)) {
    lines.push(`${shortName(name)}: ${file} pid ${pid} ${pidGone(pid) ? 'gone' : 'alive'}, last steps: ${steps.slice(-4).map(({ msg }) => msg).join(' | ')}`)
  }
  for (const run of runs) {
    if (run.ended()) await Promise.race([run.closed, sleep(1000)])
    lines.push(`run pid ${run.proc.pid} ${run.ended() ? 'has ended' : 'is alive'}`, run.stderr().slice(-1500), run.stdout().slice(-1500))
  }
  return lines.filter(Boolean).join('\n')
}

/** Wait for `until`, by default for every gate to be ready. A file that failed first or a run that is over cannot get
 *  there any more, so that ends the wait at once. Either way the error says what every slot, Chromium and run was at.
 *  `shows` is how the line of a Chromium that goes wrong on purpose looks. When `timeoutMs` is over before it does, or
 *  before another slot is ready, the error waits for both, up to HEALTHY_MS in all. */
async function waitForSlots({ runs, tmp, gates, label, timeoutMs = READY_MS, shows, until = () => Object.values(gates).every(gate => gate.isReady()) }) {
  const failure = gate => { try { return readFileSync(`${gate.readyPath}.failed`, 'utf8') } catch { return '' } }
  const over = message => Object.assign(new Error(message), { fatal: true })
  const wait = (done, options) => waitUntil(async () => {
    if (await done()) return true
    for (const [name, gate] of Object.entries(gates)) if (failure(gate)) throw over(`${name} failed while waiting for ${label}: ${failure(gate)}`)
    // With several runs, one that is done with all its files ends well while the others go on.
    const lost = runs.find(run => run.ended() && (run.proc.exitCode !== 0 || runs.every(other => other.ended())))
    if (lost) throw over(`the run pid ${lost.proc.pid} ended (code=${lost.proc.exitCode} signal=${lost.proc.signalCode}) while waiting for ${label}`)
    return false
  }, { label, ...options })
  const reportable = async () => {
    if (!Object.values(gates).some(gate => gate.isReady())) return false
    const browsers = await describeBrowsers(claimsIn(tmp))
    return browsers.some(healthy) && browsers.some(line => shows.test(line))
  }
  try {
    await wait(until, { timeoutMs })
  } catch (err) {
    if (shows && !err.fatal) await wait(reportable, { timeoutMs: HEALTHY_MS - timeoutMs, intervalMs: 100 }).catch(() => {})
    throw new Error(`${err.message}\n${await describeSlots({ runs, tmp, gates })}`)
  }
}

// ---- Cleaning up after a probe (#397) ------------------------------------------------------------------------
// A probe's directory may go once nobody can write into it any more. The claims in it do not tell: a Chromium host drops
// its own first and only then writes the reply that its start has failed. That file used to appear while the directory
// was being removed (ENOTEMPTY). So the processes themselves have to be gone, and these functions look for them.

/** Every process: parent, group, state and command line. Throws when it cannot tell, that must not look like an end. */
function processTable() {
  const table = new Map()
  for (const line of linesOf('ps', '-axww', '-o', 'pid=,ppid=,pgid=,uid=,stat=,command=')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line)
    if (!row) continue
    const [pid, ppid, pgid, uid] = row.slice(1, 5).map(Number)
    table.set(pid, { pid, ppid, pgid, uid, stat: row[5], command: row[6] })
  }
  if (!table.has(process.pid)) throw new Error('ps does not list the running processes')
  return table
}

/** The environment of each process and with `cwd` its working directory, as text to search. A host names the probe's
 *  directory nowhere else. Never print this, it holds whatever the developer has exported. */
function surroundings(pids, { cwd }) {
  const texts = new Map(pids.map(pid => [pid, '']))
  const add = (pid, text) => { if (texts.has(pid)) texts.set(pid, `${texts.get(pid)}\n${text}`) }
  if (process.platform === 'linux') {
    for (const pid of pids) {
      try { add(pid, readFileSync(`/proc/${pid}/environ`, 'utf8')) } catch {}
      try { add(pid, readlinkSync(`/proc/${pid}/cwd`)) } catch {}
    }
    return texts
  }
  for (const line of linesOf('ps', '-axwwE', '-o', 'pid=,command=')) add(parseInt(line, 10), line)
  if (cwd) {
    let pid
    for (const line of linesOf('/usr/sbin/lsof', '-b', '-w', '-a', '-d', 'cwd', '-u', String(process.getuid()), '-Fpn')) {
      if (line[0] === 'p') pid = Number(line.slice(1))
      else if (line[0] === 'n') add(pid, line.slice(1))
    }
  }
  return texts
}

/** The pids in a probe's own records: who holds a claim, and every host with its Chromium. */
function recordedPids(root) {
  return [root, ...names(root).map(name => join(root, name))].flatMap(dir => [
    ...claimsIn(dir),
    ...names(dir).filter(name => name.endsWith('.browser.json')).map(name => {
      try { return JSON.parse(readFileSync(join(dir, name), 'utf8')) ?? {} } catch { return {} }
    }),
  ]).flatMap(({ pid, brokerPid, browserPid }) => [pid, brokerPid, browserPid])
}

/** Returns a function that lists the live processes of a probe: its runs, whoever its records name, whoever has its
 *  directory in the command line, environment or working directory, all that these started, and their process groups.
 *  It remembers them between calls, a process whose parent has gone is still found. This process, its ancestors and
 *  their groups are never on the list. */
function probeProcesses(root, runs) {
  const inRoot = new RegExp(`${root.replace(/[^\w/]/g, '\\$&')}(?![\\w.-])`)
  const known = new Map()
  const groups = new Set()
  return ({ cwd = false } = {}) => {
    const table = processTable()
    const own = new Set()
    for (let row = table.get(process.pid); row && !own.has(row.pid); row = table.get(row.ppid)) own.add(row.pid)
    const ownGroups = new Set([...own].map(pid => table.get(pid).pgid))
    const live = [...table.values()].filter(row => row.uid === process.geteuid() && !row.stat.startsWith('Z') && !own.has(row.pid))
    const around = surroundings(live.map(row => row.pid), { cwd })
    const running = new Set(runs.filter(run => !run.ended()).map(run => run.proc.pid))
    const recorded = new Set(recordedPids(root))
    const found = live.filter(row => running.has(row.pid) || recorded.has(row.pid) || groups.has(row.pgid)
      || known.get(row.pid) === row.command || inRoot.test(row.command) || inRoot.test(around.get(row.pid)))
    for (const { pid } of found) found.push(...live.filter(row => row.ppid === pid && !found.includes(row)))
    for (const row of found) {
      known.set(row.pid, row.command)
      if (row.pgid > 1 && !ownGroups.has(row.pgid)) groups.add(row.pgid)
    }
    return found.map(row => ({ ...row, isRun: running.has(row.pid), target: groups.has(row.pgid) ? -row.pgid : row.pid }))
  }
}

// The runs end first, they take their workers and browsers along. A host whose Chromium has gone cleans up after it and
// ends by itself, so it is asked later than the others.
const END_STEPS = [
  { signal: 'SIGTERM', ms: 3000, to: row => row.isRun, until: left => !left.some(row => row.isRun) },
  { signal: 'SIGTERM', ms: 3000, to: row => !row.command.includes('--shared-browser-host') },
  { signal: 'SIGTERM', ms: 2000 },
  { signal: 'SIGKILL', ms: 5000 },
]

const processLines = rows => rows.map(({ pid, ppid, pgid, stat, command }) => `  pid ${pid} ppid ${ppid} pgid ${pgid} ${stat} ${command.slice(0, 300)}`)

/** End all processes of a probe and return when none is left. Throws when that does not work. */
async function endProcesses(root, runs, steps = END_STEPS) {
  if (process.platform === 'win32') {
    for (const run of runs) if (!run.ended()) run.proc.kill()
  } else {
    const find = probeProcesses(root, runs)
    let first = true
    let left
    let problem
    for (const { signal, ms, to = () => true, until = () => false } of steps) {
      const sent = new Set()
      await waitUntil(() => {
        left = undefined
        // Working directories are slow to get on macOS, so only the first look and the last one ask for them.
        left = find({ cwd: first })
        first = false
        // A process that is just being started can be missing from one list.
        if (!left.length) left = find({ cwd: true })
        if (!left.length || until(left)) return true
        for (const { pid, target } of left.filter(to)) {
          if (sent.has(target)) continue
          sent.add(target)
          try { process.kill(target, signal) } catch { try { process.kill(pid, signal) } catch {} }
        }
        return false
      }, { timeoutMs: ms, intervalMs: 25, label: `the processes of ${root} to end` }).catch(err => { problem = err })
      if (left?.length === 0) break
    }
    if (left?.length !== 0) {
      throw new Error(`the probe has not ended, ${root} stays:\n${left ? processLines(left).join('\n') : problem.message}`, { cause: problem })
    }
  }
  await Promise.all(runs.filter(run => run.proc.pid).map(run => run.exit))
}

/** The one way a probe cleans up: end everything it started, then remove its directory. */
export async function removeProbe(root, runs = [], { steps } = {}) {
  await endProcesses(root, runs, steps)
  try { removeTempRoot(root) } catch (err) {
    const list = (title, read) => {
      let lines
      try { lines = read() } catch (cause) { lines = [`  unknown (${cause.message})`] }
      return [`${title}: ${lines.length || 'none'}`, ...lines.slice(0, 50)]
    }
    throw Object.assign(new Error([
      err.message,
      ...list(`left in ${root}`, () => readdirSync(root, { recursive: true }).map(name => `  ${name}`)),
      ...list('processes that use it', () => processLines(probeProcesses(root, runs)({ cwd: true }))),
    ].join('\n'), { cause: err }), { code: err.code })
  }
}

/** For the source of a probe file: runs `body`, and when it fails before `ready` exists leaves the reason to waitForSlots. */
const ORSAY_SOURCE = `
const orSay = async (ready, body) => {
  try { await body() } catch (err) {
    if (ready && !existsSync(ready)) atomicTouch(ready + '.failed', err?.stack || err)
    throw err
  }
}
`

function writeBarrierRenderFile(path, {
  helperUrl = REAL_RENDER_URL,
  recordPath,
  label,
  originUrl,
  readyFile = '',
  waitFile = '',
  secondTest = false,
  waitMs = 10_000,
  extraArgs = [],
}) {
  const body = `
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findChromium, launchChromium, openPage, renderLockDir, renderTest, stop } from ${JSON.stringify(helperUrl)}
import { waitUntil } from ${JSON.stringify(new URL('./deterministic.mjs', import.meta.url).href)}

const binary = findChromium()
const record = entry => appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(entry) + '\\n')
const atomicTouch = (file, content) => {
  const tmp = file + '.' + process.pid + '.tmp'
  writeFileSync(tmp, String(content))
  renameSync(tmp, file)
}
const waitFileExists = file => waitUntil(() => existsSync(file), { timeoutMs: ${waitMs}, label: 'barrier ' + file })
${ORSAY_SOURCE}
async function runCase(tag, ready, wait) {
  let browser, page
  try {
    browser = await launchChromium({ binary, userDataDir: join(process.env.TMPDIR, 'unused-' + tag), extraArgs: ${JSON.stringify(extraArgs)} })
    page = await openPage(browser.debugPort)
    await page.send('Page.navigate', { url: ${JSON.stringify(originUrl)} + '/' + encodeURIComponent(tag) })
    const prevStorage = await page.evaluate("localStorage.getItem('ic_k253_slot_val')")
    const prevCookie = await page.evaluate('document.cookie')
    await page.evaluate("localStorage.setItem('ic_k253_slot_val', " + JSON.stringify(tag) + "); document.cookie = 'ic_k253_ck=' + " + JSON.stringify(tag) + " + '; path=/'")
    const slot = browser.slot ?? 0
    const metaPath = slot === 0 ? renderLockDir() + '.browser.json' : renderLockDir() + '.slot-' + slot + '.browser.json'
    if (ready) atomicTouch(ready, JSON.stringify({ tag, slot, workerPid: process.pid, browserPid: browser.proc.pid, debugPort: browser.debugPort, metaPath }))
    if (wait) await waitFileExists(wait)
    const afterStorage = await page.evaluate("localStorage.getItem('ic_k253_slot_val')")
    const afterCookie = await page.evaluate('document.cookie')
    record({
      label: ${JSON.stringify(label)},
      tag,
      workerPid: process.pid,
      shared: browser.shared,
      slot,
      browserPid: browser.proc.pid,
      debugPort: browser.debugPort,
      browserContextId: browser.browserContextId || '',
      prevStorage,
      prevCookie,
      afterStorage,
      afterCookie,
    })
    assert.equal(prevStorage, null, 'fresh BrowserContext must not see previous localStorage')
    assert.equal(prevCookie, '', 'fresh BrowserContext must not see previous cookies')
    assert.equal(afterStorage, tag, 'concurrent slot must not contaminate localStorage')
    assert.match(afterCookie, new RegExp('ic_k253_ck=' + tag), 'concurrent slot must not contaminate cookies')
  } finally {
    page?.close()
    await stop(browser?.proc)
  }
}

renderTest(${JSON.stringify(label + '-1')}, { timeout: 60_000 }, async () => {
  await orSay(${JSON.stringify(readyFile)}, () => runCase(${JSON.stringify(label + '-1')}, ${JSON.stringify(readyFile)}, ${JSON.stringify(waitFile)}))
})
${secondTest ? `
renderTest(${JSON.stringify(label + '-2')}, { timeout: 60_000 }, async () => {
  await runCase(${JSON.stringify(label + '-2')}, '', '')
})
` : ''}
`
  writeFileSync(path, body)
}

async function startHtmlServer(t) {
  const { createServer } = await import('node:http')
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><title>k253</title><div id="ok">ready</div>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

/** Probe 1 + 5: IC_RENDER_SLOTS=2 executes 2 real renderTests simultaneously on distinct shared Chromium
 *  hosts with full BrowserContext isolation, reuses both warm hosts across 4 files, leaves 0 leftovers,
 *  and produces accurate multi-slot metrics in render-lock-trace. */
export async function runMultiSlotConcurrentProbe(t) {
  const binary = findChromium()
  if (!binary) return { skipped: true }
  t.after(await reserveProbeQuota(2, { label: t.name, signal: t.signal }))
  const originUrl = await startHtmlServer(t)
  const root = realpathSync(makeTempRoot('ic-k253-conc-'))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const runs = []
  t.after(() => removeProbe(root, runs))

  const recordPath = join(root, 'records.jsonl')
  const g1 = createFileGate(root, 'f1')
  const g2 = createFileGate(root, 'f2')
  // f1 and f2 cross-wait on each other's ready files: this can ONLY succeed if both hold slots simultaneously!
  const f1 = join(root, 'slot-a.test.mjs')
  const f2 = join(root, 'slot-b.test.mjs')
  const f3 = join(root, 'slot-c.test.mjs')
  const f4 = join(root, 'slot-d.test.mjs')
  writeBarrierRenderFile(f1, { recordPath, label: 'fileA', originUrl, readyFile: g1.readyPath, waitFile: g2.readyPath })
  writeBarrierRenderFile(f2, { recordPath, label: 'fileB', originUrl, readyFile: g2.readyPath, waitFile: g1.readyPath })
  writeBarrierRenderFile(f3, { recordPath, label: 'fileC', originUrl, secondTest: true })
  writeBarrierRenderFile(f4, { recordPath, label: 'fileD', originUrl, secondTest: true })

  const run = spawnCollect(process.execPath, [RUN_TESTS_PATH, '--test-reporter=tap', '--test-concurrency=4', f1, f2, f3, f4], {
    cwd: REPO_ROOT,
    // #318: the barrier needs both slots at once, so the probe's private quota allows exactly 2.
    env: cleanChildEnv(tmp, { IC_RENDER_LOCK_KEY: 'k253-conc-only', IC_RENDER_SLOTS: '2', IC_RENDER_GLOBAL_SLOTS: '2', IC_RENDER_TRACE: 'lock' }),
  })
  runs.push(run)
  const res = await run.exit
  assert.equal(res.code, 0, `multi-slot run-tests failed:\n${run.stdout()}\n${run.stderr()}`)

  const records = readFileSync(recordPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(records.length, 6, 'all 6 renderTests across 4 files executed')
  const byTag = Object.fromEntries(records.map(r => [r.tag, r]))
  assert.equal(byTag['fileA-1'].shared, true)
  assert.equal(byTag['fileB-1'].shared, true)
  assert.notEqual(byTag['fileA-1'].slot, byTag['fileB-1'].slot, 'simultaneous barrier files held distinct slots')
  assert.deepEqual([byTag['fileA-1'].slot, byTag['fileB-1'].slot].sort(), [0, 1])
  assert.notEqual(byTag['fileA-1'].browserPid, byTag['fileB-1'].browserPid, 'each slot uses its own shared Chromium host')
  assert.notEqual(byTag['fileA-1'].debugPort, byTag['fileB-1'].debugPort, 'each slot uses its own debugPort')

  const uniqueBrowserPids = new Set(records.map(r => r.browserPid))
  assert.equal(uniqueBrowserPids.size, 2, `6 tests across 4 files reused exactly 2 per-slot shared Chromium PIDs (got ${uniqueBrowserPids.size})`)
  const uniqueContexts = new Set(records.map(r => r.browserContextId))
  assert.equal(uniqueContexts.size, 6, 'every renderTest got a distinct anonymous BrowserContext')

  for (const pid of uniqueBrowserPids) {
    assert.equal(pidGone(pid), true, `shared Chromium pid ${pid} must be exited on run-tests return`)
    assert.equal(processGroupAlive(pid), false, `shared Chromium group ${pid} must be gone`)
  }
  assert.deepEqual(listSharedLeftovers(tmp), [], 'zero leftovers after multi-slot suite exit')
  assert.deepEqual(readTempRegistry(tmp), [], 'zero temp-registry entries after multi-slot suite exit')

  // Verify render-lock-trace parses the multi-slot log accurately.
  const traceLog = join(root, 'multi-slot.log')
  writeFileSync(traceLog, run.stdout() + '\n' + run.stderr())
  const traced = spawnCollect(TRACE_TOOL_PATH, [traceLog], { cwd: REPO_ROOT })
  const traceRes = await traced.exit
  assert.equal(traceRes.code, 0, `render-lock-trace failed: ${traced.stderr()}`)
  const summary = JSON.parse(traced.stdout())
  assert.equal(summary.runs.length, 1)
  const r = summary.runs[0]
  assert.equal(r.lockTimeouts, 0)
  assert.equal(r.slotsObserved, 2)
  assert.deepEqual(r.slotsUsed, [0, 1])
  assert.equal(r.sameSlotOverlaps, 0, 'per-slot mutual exclusion invariant')
  assert.equal(r.maxSameNamespaceConcurrency, 2, 'observed peak concurrency of 2 slots')
  assert.ok(r.acquisitions >= 6, `acquisitions=${r.acquisitions}`)
  // #318: every renderTest also took a machine-wide token; the two barrier tests held both at once.
  assert.equal(r.quota.tokens, 2)
  assert.equal(r.quota.acquisitions, r.acquisitions)
  assert.equal(r.quota.timeouts, 0)
  assert.equal(r.quota.maxConcurrency, 2)
  return { records, summary: r }
}

/** Probe 2: SIGKILLing slot-1's shared Chromium mid-flight leaves concurrent slot-0 unaffected,
 *  and the next renderTest on slot-1 transparently respawns a fresh Chromium with 0 leftovers. */
export async function runPerSlotCrashIsolationProbe(t) {
  const binary = findChromium()
  if (!binary) return { skipped: true }
  t.after(await reserveProbeQuota(2, { label: t.name, signal: t.signal }))
  const originUrl = await startHtmlServer(t)
  const root = realpathSync(makeTempRoot('ic-k253-crash-'))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const runs = []
  t.after(() => removeProbe(root, runs))

  const recordPath = join(root, 'records.jsonl')
  const g0 = createFileGate(root, 's0')
  const g1 = createFileGate(root, 's1')
  const f0 = join(root, 'slot0-steady.test.mjs')
  const f1 = join(root, 'slot1-victim.test.mjs')
  const f2 = join(root, 'slot1-recover.test.mjs')

  // f0 holds slot 0 across the entire kill-and-respawn event on slot 1.
  writeBarrierRenderFile(f0, { recordPath, label: 'steady', originUrl, readyFile: g0.readyPath, waitFile: g0.releasePath, waitMs: HOLD_MS })
  // f1 takes slot 1, reports readiness, then waits until released so parent can kill slot 1's Chromium after f1 finishes.
  writeBarrierRenderFile(f1, { recordPath, label: 'victim', originUrl, readyFile: g1.readyPath, waitFile: g1.releasePath })
  // f2 runs sequentially after f1 in another file? We pass f0 and f1 first? Even cleaner: put victim + recover in the SAME file f1
  // so f0 stays on slot 0 while f1's test 1 finishes, parent SIGKILLs slot 1's Chromium, and f1's test 2 acquires slot 1 and respawns!
  const killedMetaReady = createFileGate(root, 'kill-done')
  const recovered = createFileGate(root, 'recovered')
  writeFileSync(f1, `
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findChromium, launchChromium, openPage, renderLockDir, renderTest, stop, waitFor } from ${JSON.stringify(REAL_RENDER_URL)}

const binary = findChromium()
const record = entry => appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(entry) + '\\n')
const atomicTouch = (file, content) => {
  const tmp = file + '.' + process.pid + '.tmp'
  writeFileSync(tmp, String(content))
  renameSync(tmp, file)
}
const waitFile = async (file, ms = 20_000) => {
  const until = Date.now() + ms
  while (!existsSync(file)) {
    if (Date.now() >= until) throw new Error('timeout waiting ' + file)
    await new Promise(r => setTimeout(r, 15))
  }
}
${ORSAY_SOURCE}
renderTest('victim-1', { timeout: 60_000 }, () => orSay(${JSON.stringify(g1.readyPath)}, async () => {
  const browser = await launchChromium({ binary, userDataDir: join(process.env.TMPDIR, 'unused-v1') })
  const page = await openPage(browser.debugPort)
  await page.send('Page.navigate', { url: ${JSON.stringify(originUrl)} + '/v1' })
  const slot = browser.slot ?? 0
  const metaPath = slot === 0 ? renderLockDir() + '.browser.json' : renderLockDir() + '.slot-' + slot + '.browser.json'
  record({ tag: 'victim-1', slot, browserPid: browser.proc.pid, debugPort: browser.debugPort, metaPath })
  page.close()
  await stop(browser.proc)
  atomicTouch(${JSON.stringify(g1.readyPath)}, JSON.stringify({ slot, browserPid: browser.proc.pid, metaPath }))
}))

renderTest('recover-2', { timeout: 60_000 }, () => orSay(${JSON.stringify(recovered.readyPath)}, async () => {
  await waitFile(${JSON.stringify(killedMetaReady.releasePath)})
  let browser, page
  try {
    browser = await launchChromium({ binary, userDataDir: join(process.env.TMPDIR, 'unused-v2') })
    page = await openPage(browser.debugPort)
    await page.send('Page.navigate', { url: ${JSON.stringify(originUrl)} + '/v2' })
    // Page.navigate can resolve before the recovered renderer parses the response.
    await waitFor(() => page.evaluate("document.getElementById('ok') !== null"), 5_000, 'recovered page marker')
    assert.equal(await page.evaluate("document.getElementById('ok')?.textContent"), 'ready')
    record({ tag: 'recover-2', slot: browser.slot ?? 0, browserPid: browser.proc.pid, debugPort: browser.debugPort })
    atomicTouch(${JSON.stringify(recovered.readyPath)}, 'recovered')
  } finally {
    page?.close()
    await stop(browser?.proc)
  }
}))
`)
  void f2

  const lockName = 'k253-crash-iso'
  const run = spawnCollect(process.execPath, [RUN_TESTS_PATH, '--test-concurrency=2', f0, f1], {
    cwd: REPO_ROOT,
    env: cleanChildEnv(tmp, { IC_RENDER_LOCK_KEY: lockName, IC_RENDER_SLOTS: '2', IC_RENDER_GLOBAL_SLOTS: '2' }),
  })
  runs.push(run)

  // Wait until BOTH steady (holding one slot) AND victim-1 (holding the other slot) are ready.
  await waitForSlots({ runs: [run], tmp, gates: { steady: g0, victim: g1 }, label: 'the steady and the victim slot' })
  const infoSteady = JSON.parse(g0.readReady())
  const infoVictim = JSON.parse(g1.readReady())
  assert.notEqual(infoSteady.slot, infoVictim.slot, 'steady and victim occupy distinct slots')
  assert.notEqual(infoSteady.browserPid, infoVictim.browserPid, 'steady and victim have distinct Chromium PIDs')

  const victimMeta = JSON.parse(readFileSync(infoVictim.metaPath, 'utf8'))
  const victimSingleton = victimMeta.chromeSingleton || ''

  // SIGKILL the victim slot's broker FIRST and then its Chromium while steady slot is still actively open,
  // so stale .browser.json metadata remains on disk and forces acquireSharedBrowser's stale-meta cleanup path!
  try { process.kill(victimMeta.brokerPid, 'SIGKILL') } catch {}
  await waitUntil(() => pidGone(victimMeta.brokerPid), { timeoutMs: 5_000, label: 'victim broker exited after SIGKILL' })
  try { process.kill(-victimMeta.browserPid, 'SIGKILL') } catch { try { process.kill(victimMeta.browserPid, 'SIGKILL') } catch {} }
  await waitUntil(() => pidGone(victimMeta.browserPid) && !processGroupAlive(victimMeta.browserPid), {
    timeoutMs: 5_000,
    label: 'victim Chromium exited after SIGKILL',
  })
  assert.equal(existsSync(infoVictim.metaPath), true, 'stale victim metadata remains on disk after broker+browser SIGKILL')
  // Steady slot's Chromium must still be completely alive!
  assert.equal(pidGone(infoSteady.browserPid), false, 'steady slot Chromium stays alive when peer slot crashes')

  // Let recover-2 proceed on the victim slot (while steady still holds the other slot!), then release steady.
  killedMetaReady.release('go')
  await waitForSlots({ runs: [run], tmp, gates: { 'recover-2': recovered }, label: 'recover-2 to respawn the peer slot while steady stays held' })
  assert.equal(pidGone(infoSteady.browserPid), false, 'stale-meta cleanup on victim slot must NOT kill live peer slot Chromium')
  g0.release('done')

  const res = await run.exit
  assert.equal(res.code, 0, `crash isolation run failed:\n${run.stdout()}\n${run.stderr()}`)
  const rows = readFileSync(recordPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const byTag = Object.fromEntries(rows.map(r => [r.tag, r]))
  assert.equal(byTag['steady-1'].browserPid, infoSteady.browserPid, 'steady slot finished on its original Chromium')
  assert.equal(byTag['recover-2'].slot, infoVictim.slot, 'recover-2 took the crashed slot')
  assert.notEqual(byTag['recover-2'].browserPid, infoVictim.browserPid, 'recover-2 transparently respawned a fresh Chromium')
  assert.notEqual(byTag['recover-2'].browserPid, infoSteady.browserPid)
  if (victimSingleton) {
    assert.equal(existsSync(victimSingleton), false, `SIGKILLed slot Chromium singleton dir cleaned (${victimSingleton})`)
  }
  assert.deepEqual(listSharedLeftovers(tmp), [], 'zero leftovers after per-slot crash isolation suite')
  assert.deepEqual(readTempRegistry(tmp), [], 'zero temp-registry entries after per-slot crash isolation suite')
}

/** Probe 3: SIGTERM to scripts/run-tests.mjs while 2 concurrent slots are actively holding Chromium
 *  tears down BOTH brokers and BOTH Chromium process groups within gate-runner's 1500ms grace window.
 *  `env(root)` adds to the environment of the run. Files it needs go into the probe's directory. With a stand-in for
 *  Chromium in it, a slot has to fail: the probe never returns then, and says what it found when both got ready. */
export async function runMultiSlotSigtermProbe(t, { env = () => ({}), readyMs = READY_MS, shows } = {}) {
  const binary = findChromium()
  if (!binary || process.platform === 'win32') return { skipped: true }
  t.after(await reserveProbeQuota(2, { label: t.name, signal: t.signal }))
  const originUrl = await startHtmlServer(t)
  const root = realpathSync(makeTempRoot('ic-k253-sigterm-'))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const runs = []
  t.after(() => removeProbe(root, runs))

  const g0 = createFileGate(root, 'hold0')
  const g1 = createFileGate(root, 'hold1')
  const neverRelease = join(root, 'never.release')
  const f0 = join(root, 'hold0.test.mjs')
  const f1 = join(root, 'hold1.test.mjs')
  const rec = join(root, 'unused.jsonl')
  writeBarrierRenderFile(f0, { recordPath: rec, label: 'hold0', originUrl, readyFile: g0.readyPath, waitFile: neverRelease, waitMs: HOLD_MS })
  writeBarrierRenderFile(f1, { recordPath: rec, label: 'hold1', originUrl, readyFile: g1.readyPath, waitFile: neverRelease, waitMs: HOLD_MS })

  const extraEnv = env(root)
  const runner = spawnCollect(process.execPath, [RUN_TESTS_PATH, '--test-concurrency=2', f0, f1], {
    cwd: REPO_ROOT,
    env: cleanChildEnv(tmp, { IC_RENDER_LOCK_KEY: 'k253-sigterm-2slots', IC_RENDER_SLOTS: '2', IC_RENDER_GLOBAL_SLOTS: '2', ...extraEnv }),
  })
  runs.push(runner)

  const gates = { 'slot 0': g0, 'slot 1': g1 }
  await waitForSlots({ runs: [runner], tmp, gates, label: 'both slots to hold Chromium', timeoutMs: readyMs, shows })
  if (extraEnv.INFINITE_CODE_CHROMIUM) {
    throw new Error(`both slots hold Chromium, but one of its launches should have gone wrong\n${await describeSlots({ runs, tmp, gates })}`)
  }
  const info0 = JSON.parse(g0.readReady())
  const info1 = JSON.parse(g1.readReady())
  assert.notEqual(info0.slot, info1.slot)
  const meta0 = JSON.parse(readFileSync(info0.metaPath, 'utf8'))
  const meta1 = JSON.parse(readFileSync(info1.metaPath, 'utf8'))
  assert.ok(!pidGone(meta0.browserPid) && !pidGone(meta1.browserPid), 'both slot browsers live before SIGTERM')

  const t0 = Date.now()
  runner.proc.kill('SIGTERM')
  const exit = await runner.exit
  const elapsed = Date.now() - t0
  assert.equal(exit.signal, 'SIGTERM', `runner preserves SIGTERM exit signal (${JSON.stringify(exit)})`)
  assert.ok(elapsed < 1450, `multi-slot SIGTERM teardown finished within 1500ms gate grace (${elapsed}ms)`)
  for (const [idx, m] of [[0, meta0], [1, meta1]]) {
    assert.equal(pidGone(m.brokerPid), true, `slot ${idx} broker already exited before run-tests returned`)
    assert.equal(pidGone(m.browserPid), true, `slot ${idx} Chromium already exited before run-tests returned`)
    assert.equal(processGroupAlive(m.browserPid), false, `slot ${idx} Chromium group gone`)
  }
  assert.deepEqual(listSharedLeftovers(tmp), [], 'zero leftovers after multi-slot SIGTERM teardown')
  assert.deepEqual(readTempRegistry(tmp), [], 'zero temp-registry entries after multi-slot SIGTERM teardown')
  return { elapsed }
}

/** Probe 4: Two separate fake worktrees sharing one TMPDIR each run IC_RENDER_SLOTS=2 concurrently
 *  (4 distinct Chromium hosts across 2 namespaces) with zero collision and zero leftovers. */
export async function runMultiWorktreeMultiSlotProbe(t) {
  const binary = findChromium()
  if (!binary) return { skipped: true }
  t.after(await reserveProbeQuota(4, { label: t.name, signal: t.signal }))
  const originUrl = await startHtmlServer(t)
  const root = realpathSync(makeTempRoot('ic-k253-mwt-'))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const runs = []
  t.after(() => removeProbe(root, runs))

  const makeFakeWt = name => copyWithImports(join(root, name), 'scripts/run-tests.mjs', 'scripts/test-profile-reporter.mjs')

  const wtA = makeFakeWt('wt-a')
  const wtB = makeFakeWt('wt-b')
  const recA = join(root, 'rec-a.jsonl')
  const recB = join(root, 'rec-b.jsonl')
  const ga1 = createFileGate(root, 'a1')
  const ga2 = createFileGate(root, 'a2')
  const gb1 = createFileGate(root, 'b1')
  const gb2 = createFileGate(root, 'b2')
  const helperA = pathToFileURL(join(wtA, 'test/helpers/real-render.mjs')).href
  const helperB = pathToFileURL(join(wtB, 'test/helpers/real-render.mjs')).href

  const fa1 = join(wtA, 'a1.test.mjs')
  const fa2 = join(wtA, 'a2.test.mjs')
  const fb1 = join(wtB, 'b1.test.mjs')
  const fb2 = join(wtB, 'b2.test.mjs')
  // 4-cycle ring barrier (wtA1 -> wtA2 -> wtB1 -> wtB2 -> wtA1) mathematically requires all 4 slots
  // across both worktrees to be held simultaneously; colliding namespaces with IC_RENDER_SLOTS=2 cannot satisfy it.
  writeBarrierRenderFile(fa1, { helperUrl: helperA, recordPath: recA, label: 'wtA1', originUrl, readyFile: ga1.readyPath, waitFile: ga2.readyPath })
  writeBarrierRenderFile(fa2, { helperUrl: helperA, recordPath: recA, label: 'wtA2', originUrl, readyFile: ga2.readyPath, waitFile: gb1.readyPath })
  writeBarrierRenderFile(fb1, { helperUrl: helperB, recordPath: recB, label: 'wtB1', originUrl, readyFile: gb1.readyPath, waitFile: gb2.readyPath })
  writeBarrierRenderFile(fb2, { helperUrl: helperB, recordPath: recB, label: 'wtB2', originUrl, readyFile: gb2.readyPath, waitFile: ga1.readyPath })

  // #318: the 4-cycle needs 4 Chromium at once across both worktrees; the probe's private quota allows exactly 4.
  const env = cleanChildEnv(tmp, { IC_RENDER_SLOTS: '2', IC_RENDER_GLOBAL_SLOTS: '4' })
  const runA = spawnCollect(process.execPath, [join(wtA, 'scripts/run-tests.mjs'), '--test-concurrency=2', fa1, fa2], { cwd: wtA, env })
  const runB = spawnCollect(process.execPath, [join(wtB, 'scripts/run-tests.mjs'), '--test-concurrency=2', fb1, fb2], { cwd: wtB, env })
  runs.push(runA, runB)
  const [resA, resB] = await Promise.all([runA.exit, runB.exit])
  assert.equal(resA.code, 0, `wtA failed:\n${runA.stdout()}\n${runA.stderr()}`)
  assert.equal(resB.code, 0, `wtB failed:\n${runB.stdout()}\n${runB.stderr()}`)

  const rowsA = readFileSync(recA, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const rowsB = readFileSync(recB, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(rowsA.length, 2)
  assert.equal(rowsB.length, 2)
  assert.deepEqual(rowsA.map(r => r.slot).sort(), [0, 1])
  assert.deepEqual(rowsB.map(r => r.slot).sort(), [0, 1])
  const allPids = new Set([...rowsA, ...rowsB].map(r => r.browserPid))
  assert.equal(allPids.size, 4, '2 worktrees x 2 slots spawned 4 completely isolated Chromium hosts')
  for (const pid of allPids) assert.equal(pidGone(pid), true)
  assert.deepEqual(listSharedLeftovers(tmp), [], 'zero leftovers after multi-worktree multi-slot runs')
  assert.deepEqual(readTempRegistry(tmp), [], 'zero temp-registry entries after multi-worktree multi-slot runs')
}

/** #318 probe: three fake worktrees, each IC_RENDER_SLOTS=2 with two files that want a real Chromium at the same
 *  time (6 in total), share a machine-wide quota of 3. Exactly 3 render while the other 3 hold their worktree slot and
 *  queue for a token, without having started a browser; every freed token goes to the head of the machine-wide FIFO;
 *  render-lock-trace sees at most 3 tokens held across the three logs; nothing is left behind. */
export async function runCrossWorktreeQuotaProbe(t) {
  const binary = findChromium()
  if (!binary) return { skipped: true }
  const QUOTA = 3
  t.after(await reserveProbeQuota(QUOTA, { label: t.name, signal: t.signal }))
  const originUrl = await startHtmlServer(t)
  const root = realpathSync(makeTempRoot('ic-k318-quota-'))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const quotaDir = renderQuotaDir({ root: tmp })
  const makeFakeWt = name => copyWithImports(join(root, name), 'scripts/run-tests.mjs', 'scripts/test-profile-reporter.mjs')
  const labels = ['a1', 'a2', 'b1', 'b2', 'c1', 'c2']
  const gates = Object.fromEntries(labels.map(label => [label, createFileGate(root, label)]))
  const runs = []
  t.after(async () => {
    // Let each runner tear down its own detached brokers, including on a failed assertion.
    for (const gate of Object.values(gates)) if (!gate.isReleased()) gate.release('cleanup')
    await removeProbe(root, runs.map(({ run }) => run))
  })
  for (const w of ['a', 'b', 'c']) {
    const wt = makeFakeWt(`wt-${w}`)
    // Beside the worktree, like a gate's own TMPDIR. Linux Chromium puts its singleton dir in TMPDIR and never
    // deletes it, and the helper refuses to remove anything inside the repository it belongs to (#326).
    const localTmp = join(root, `tmp-${w}`)
    mkdirSync(localTmp)
    const helperUrl = pathToFileURL(join(wt, 'test/helpers/real-render.mjs')).href
    const files = [1, 2].map(i => {
      const label = `${w}${i}`
      const file = join(wt, `${label}.test.mjs`)
      writeBarrierRenderFile(file, {
        helperUrl, recordPath: join(root, 'records.jsonl'), label, originUrl,
        readyFile: gates[label].readyPath, waitFile: gates[label].releasePath, waitMs: 60_000,
      })
      return file
    })
    const env = cleanChildEnv(localTmp, {
      IC_RENDER_SLOTS: '2', IC_RENDER_GLOBAL_DIR: tmp, IC_RENDER_GLOBAL_SLOTS: String(QUOTA), IC_RENDER_TRACE: 'lock',
    })
    const run = spawnCollect(process.execPath, [join(wt, 'scripts/run-tests.mjs'), '--test-reporter=tap', '--test-concurrency=2', ...files], { cwd: wt, env })
    runs.push({ wt: `wt-${w}`, run, localTmp })
  }

  const quotaTickets = () => {
    try { return readdirSync(`${quotaDir}.queue`).sort() } catch (err) { if (err.code !== 'ENOENT') throw err; return [] }
  }
  const tokensHeld = () => readdirSync(tmp).filter(n => /-global\.lock(?:\.slot-\d+)?$/.test(n)).length
  const ready = () => labels.filter(label => gates[label].isReady())
  // PID history survives metadata removal and includes browsers left warm by a runner with another live file.
  const liveHosts = () => [...new Set(ready().map(l => JSON.parse(gates[l].readReady()).browserPid))]
    .filter(pid => !pidGone(pid) || processGroupAlive(pid))
  const samples = []
  const sample = phase => {
    const s = { phase, rendering: ready().filter(l => !gates[l].isReleased()).length, tokensHeld: tokensHeld(), queued: quotaTickets().length, liveChromium: liveHosts().length }
    samples.push(s)
    return s
  }

  const slots = { runs: runs.map(({ run }) => run), tmp, gates }
  await waitForSlots({
    ...slots, until: () => ready().length > QUOTA || (ready().length === QUOTA && quotaTickets().length === labels.length - QUOTA),
    timeoutMs: 45_000, label: '3 rendering and 3 queued for a machine-wide token',
  })
  const peak = sample('saturated')
  assert.deepEqual(peak, { phase: 'saturated', rendering: 3, tokensHeld: 3, queued: 3, liveChromium: 3 },
    'the quota caps rendering Chromium at 3; the 3 waiters have not started a browser')

  const handoffs = []
  const released = []
  while (released.length < labels.length) {
    const queue = quotaTickets()
    const before = ready()
    const victim = before.find(l => !released.includes(l))
    gates[victim].release('go')
    released.push(victim)
    if (queue.length === 0) continue
    const headPid = Number(queue[0].split('-')[1])
    await waitForSlots({ ...slots, until: () => ready().length === before.length + 1, timeoutMs: 30_000, label: `the token freed by ${victim} to be handed over` })
    const next = ready().find(l => !before.includes(l))
    const info = JSON.parse(gates[next].readReady())
    handoffs.push({ freedBy: victim, next, headPid, workerPid: info.workerPid })
    assert.equal(info.workerPid, headPid, `${next} is the head of the machine-wide FIFO when ${victim} frees its token`)
    const s = sample(`after ${victim}`)
    assert.ok(s.rendering <= QUOTA && s.tokensHeld <= QUOTA && s.liveChromium <= QUOTA, JSON.stringify(s))
  }
  const results = await Promise.all(runs.map(r => r.run.exit))
  results.forEach((res, i) => assert.equal(res.code, 0, `${runs[i].wt} failed:\n${runs[i].run.stdout()}\n${runs[i].run.stderr()}`))

  const records = readFileSync(join(root, 'records.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(records.length, labels.length)
  const browserPids = new Set(records.map(r => r.browserPid))
  for (const pid of browserPids) {
    assert.equal(pidGone(pid), true, `Chromium ${pid} exited`)
    assert.equal(processGroupAlive(pid), false)
  }
  for (const dir of [tmp, ...runs.map(r => r.localTmp)]) {
    assert.deepEqual(listSharedLeftovers(dir), [], 'no worktree lock, quota token, queue or shared Chromium leftovers')
    assert.deepEqual(readTempRegistry(dir), [], 'zero temp-registry entries')
  }

  const logs = runs.map(({ wt, run }) => {
    const log = join(root, `${wt}.log`)
    writeFileSync(log, run.stdout() + '\n' + run.stderr())
    return log
  })
  const traced = spawnCollect(TRACE_TOOL_PATH, logs, { cwd: REPO_ROOT })
  assert.equal((await traced.exit).code, 0, traced.stderr())
  const summary = JSON.parse(traced.stdout())
  assert.equal(summary.quotaAcrossLogs.tokens, QUOTA)
  assert.equal(summary.quotaAcrossLogs.maxConcurrency, QUOTA, 'across the 3 worktrees at most 3 tokens were ever held at once')
  for (const r of summary.runs) {
    assert.equal(r.lockTimeouts, 0)
    assert.equal(r.quota.acquisitions, 2)
    assert.equal(r.sameSlotOverlaps, 0)
  }
  return { samples, handoffs, distinctChromium: browserPids.size, quotaAcrossLogs: summary.quotaAcrossLogs, runs: summary.runs }
}

export { renderLockDir, slotLockDir }

/** #365 probe: every token of the "machine" (a private quota root standing in for it) is held by somebody else for the
 *  whole run. The real multi-slot probe, run as its own test process against that machine, must still pass. */
export async function runSaturatedMachineProbe(t) {
  if (!findChromium()) return { skipped: true }
  t.after(await reserveProbeQuota(2, { label: t.name, signal: t.signal }))
  const root = realpathSync(makeTempRoot('ic-k365-full-machine-'))
  const slots = 2
  const quota = { dir: renderQuotaDir({ root }), slots }
  const held = []
  const runs = []
  t.after(() => { for (const release of held) release() })
  t.after(() => removeProbe(root, runs))
  for (let i = 0; i < slots; i++) held.push(await acquireRenderLock({ dir: join(root, `other-${i}.lock`), slots: 1, quota }))

  const run = spawnCollect(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern=^#253 multi-slot real Chromium', join(REPO_ROOT, 'test/k253-render-slots.test.mjs'),
  ], {
    cwd: REPO_ROOT,
    env: cleanChildEnv(root, { IC_RENDER_GLOBAL_SLOTS: String(slots), IC_RENDER_PROBE_WAIT_MS: '300', IC_RENDER_TRACE: 'lock' }),
  })
  runs.push(run)
  const res = await run.exit
  const out = `${run.stdout()}\n${run.stderr()}`
  assert.equal(res.code, 0, out)
  assert.match(out, /^# pass 1$/m, 'the probe itself ran')
  assert.match(out, /lock quota probe gave up after 300ms/, 'it did meet the full machine')
  assert.deepEqual(held.map(release => readdirSync(release.quota.dir)), held.map(release => [release.quota.owner]), 'the holders kept their tokens')
}

/** #365 probe: one token in total. A worker launches a real Chromium and is SIGKILLed, so nobody answers a retire
 *  request. The next worker must get the token and render, and the first Chromium must be gone. */
export async function runKilledWorkerQuotaProbe(t) {
  if (!findChromium()) return { skipped: true }
  t.after(await reserveProbeQuota(1, { label: t.name, signal: t.signal }))
  const originUrl = await startHtmlServer(t)
  const root = realpathSync(makeTempRoot('ic-k365-orphan-'))
  const runs = []
  t.after(() => removeProbe(root, runs))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const recordPath = join(root, 'records.jsonl')
  const gate = createFileGate(root, 'killed')
  const killed = join(root, 'killed.test.mjs')
  const next = join(root, 'next.test.mjs')
  // Extra arguments force a dedicated Chromium, the kind found holding tokens for over an hour.
  writeBarrierRenderFile(killed, {
    recordPath, label: 'killed', originUrl, readyFile: gate.readyPath, waitFile: gate.releasePath, waitMs: 60_000, extraArgs: DESKTOP_MOUSE_ARGS,
  })
  writeBarrierRenderFile(next, { recordPath, label: 'next', originUrl })
  // Run the files directly: `node --test` would add a parent between the probe and the worker it kills.
  const env = cleanChildEnv(tmp, { IC_RENDER_SLOTS: '1', IC_RENDER_GLOBAL_SLOTS: '1', IC_RENDER_LOCK_WAIT_MS: '30000', IC_RENDER_TRACE: 'lock' })
  const first = spawnCollect(process.execPath, [killed], { cwd: REPO_ROOT, env })
  runs.push(first)
  await waitForSlots({ runs: [first], tmp, gates: { killed: gate }, label: 'the worker to hold its Chromium', timeoutMs: 60_000 })
  const { browserPid } = JSON.parse(gate.readReady())
  first.proc.kill('SIGKILL')
  await first.exit
  assert.equal(pidGone(browserPid), false, 'the orphan must outlive its worker for this probe to mean anything')

  const second = spawnCollect(process.execPath, [next], { cwd: REPO_ROOT, env })
  runs.push(second)
  assert.equal((await second.exit).code, 0, `${second.stdout()}\n${second.stderr()}`)
  assert.match(second.stdout() + second.stderr(), new RegExp(`lock quota reap orphan browser=${browserPid} `))
  assert.equal(processGroupAlive(browserPid), false)
  assert.equal(readFileSync(recordPath, 'utf8').trim().split('\n').map(l => JSON.parse(l).label).join(), 'next')
}
