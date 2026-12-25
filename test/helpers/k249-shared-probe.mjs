// Cross-process, crash-recovery, signal-teardown and multi-worktree probes for OPT-3 slice 1 (#249).
// Kept under test/helpers/ so test/render-lock.test.mjs's static renderTest-before-launchChromium guard
// applies only to real test/*.test.mjs files while all probe subprocesses run in isolated temp roots.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { waitUntil } from './deterministic.mjs'
import {
  closeInProcessSharedBrowser, fetchBounded, findChromium, renderLockDir, renderQuotaDir, reserveProbeQuota, shutdownSharedBrowser,
} from './real-render.mjs'
import { copyWithImports } from './fake-worktree.mjs'
import { makeTempRoot, removeTempRoot } from './temp-dir.mjs'
import { CHROME_SINGLETON_NAME, processGroupAlive, readTempRegistry } from '../../src/shared/temp-registry.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const REAL_RENDER_URL = pathToFileURL(fileURLToPath(new URL('./real-render.mjs', import.meta.url))).href
const RUN_TESTS_PATH = fileURLToPath(new URL('../../scripts/run-tests.mjs', import.meta.url))

const pidGone = pid => {
  try { process.kill(pid, 0); return false } catch (err) { return err?.code === 'ESRCH' }
}

// The suite deliberately keeps one shared PID alive during three cold launches. Reserve both places
// in the outer machine queue, then exercise that invariant in an isolated two-place quota like #253.
export async function startSharedProbeSuite() {
  const release = await reserveProbeQuota(2, { label: '#249 shared and isolated Chromium' })
  const root = makeTempRoot('ic-k249-quota-')
  const overrides = { IC_RENDER_LOCK_KEY: `k249-suite-${process.pid}`, IC_RENDER_GLOBAL_DIR: root, IC_RENDER_GLOBAL_SLOTS: '2' }
  const prior = new Map(Object.keys(overrides).map(key => [key, process.env[key]]))
  Object.assign(process.env, overrides)
  return async () => {
    try {
      await closeInProcessSharedBrowser()
      await shutdownSharedBrowser({ ownerPid: Number(process.env.IC_RENDER_SHARED_OWNER_PID) || 0 })
      assert.deepEqual(listSharedLeftovers(root), [], 'no shared or isolated browser quota left')
    } finally {
      for (const [key, value] of prior) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      release()
      removeTempRoot(root)
    }
  }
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

function spawnCollect(cmd, args, opts = {}) {
  const proc = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  proc.stdout.on('data', d => { stdout += String(d) })
  proc.stderr.on('data', d => { stderr += String(d) })
  const exit = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })))
  return { proc, exit, stdout: () => stdout, stderr: () => stderr }
}

// Each probe owns its TMPDIR. Use the same singleton names as the registry and SingletonSocket
// lookup. Linux Chrome also creates URL fetcher scratch there, removed with the probe's root.
export function listSharedLeftovers(tmp) {
  return readdirSync(tmp).filter(n =>
    n.startsWith('ic-shared-chrome-')
    || n.startsWith('infinite-code-render-')
    || CHROME_SINGLETON_NAME.test(n))
}

function writeRenderFixtureFile(path, { helperUrl = REAL_RENDER_URL, recordPath, label, secondTest = false, failTest = false, afterFirstHook = '' }) {
  const body = `
import assert from 'node:assert/strict'
import { appendFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { findChromium, launchChromium, openPage, renderTest, stop } from ${JSON.stringify(helperUrl)}

const binary = findChromium()
const record = entry => appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(entry) + '\\n')

async function runCase(tag) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><title>k249</title><main>' + tag + '</main>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  let browser, page
  try {
    browser = await launchChromium({ binary, userDataDir: join(process.env.TMPDIR, 'unused-' + tag) })
    page = await openPage(browser.debugPort)
    await page.send('Page.navigate', { url: 'http://127.0.0.1:' + port + '/' })
    const origin = await page.evaluate('location.origin')
    const prev = await page.evaluate("localStorage.getItem('k249_probe')")
    await page.evaluate("localStorage.setItem('k249_probe', " + JSON.stringify(tag) + ")")
    const now = await page.evaluate("localStorage.getItem('k249_probe')")
    record({
      label: ${JSON.stringify(label)},
      tag,
      workerPid: process.pid,
      shared: browser.shared,
      browserPid: browser.proc.pid,
      debugPort: browser.debugPort,
      browserContextId: browser.browserContextId || '',
      origin,
      prev,
      now,
    })
    assert.equal(prev, null, 'fresh BrowserContext must not see previous localStorage')
    assert.equal(now, tag)
    ${failTest ? "throw new Error('intentional failure')" : ''}
  } finally {
    page?.close()
    await stop(browser?.proc)
    await new Promise(resolve => server.close(resolve))
  }
}

renderTest(${JSON.stringify(label + '-1')}, { timeout: 60_000 }, async () => {
  await runCase(${JSON.stringify(label + '-1')})
  ${afterFirstHook}
})
${secondTest ? `
renderTest(${JSON.stringify(label + '-2')}, { timeout: 60_000 }, async () => {
  await runCase(${JSON.stringify(label + '-2')})
})
` : ''}
`
  writeFileSync(path, body)
}

/** Verify scripts/run-tests.mjs shares 1 Chromium across 2 separate test files and tears down everything before exit. */
export async function runCrossProcessSharedProbe(t) {
  const binary = findChromium()
  if (!binary) return { skipped: true }
  const root = realpathSync(makeTempRoot('ic-k249-xproc-'))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const recordPath = join(root, 'records.jsonl')
  const f1 = join(root, 'a.test.mjs')
  const f2 = join(root, 'b.test.mjs')
  writeRenderFixtureFile(f1, { recordPath, label: 'fileA' })
  writeRenderFixtureFile(f2, { recordPath, label: 'fileB' })
  t.after(() => removeTempRoot(root))

  const run = spawnCollect(process.execPath, [RUN_TESTS_PATH, '--test-concurrency=1', f1, f2], {
    cwd: REPO_ROOT,
    env: cleanChildEnv(tmp, { IC_RENDER_LOCK_KEY: 'k249-xproc-only', IC_RENDER_SLOTS: '1', IC_RENDER_GLOBAL_SLOTS: '1' }),
  })
  const res = await run.exit
  assert.equal(res.code, 0, `run-tests failed:\n${run.stdout()}\n${run.stderr()}`)
  const records = readFileSync(recordPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(records.length, 2)
  assert.notEqual(records[0].workerPid, records[1].workerPid, 'two test files ran in distinct Node worker processes')
  assert.equal(records[0].shared, true)
  assert.equal(records[1].shared, true)
  assert.equal(records[0].browserPid, records[1].browserPid, 'both test files reused the exact same shared Chromium PID')
  assert.equal(records[0].debugPort, records[1].debugPort, 'both test files talked to the same shared debugPort')
  assert.notEqual(records[0].browserContextId, records[1].browserContextId, 'each test got a distinct BrowserContext')

  // Immediately after run-tests.mjs exits, browser, broker, lock, .browser.json and ic-shared-chrome-* must already be gone.
  assert.equal(pidGone(records[0].browserPid), true, 'shared Chromium must already be exited when run-tests returns')
  assert.equal(processGroupAlive(records[0].browserPid), false, 'shared Chromium process group must already be gone')
  assert.deepEqual(listSharedLeftovers(tmp), [], 'zero temp/lock/meta/singleton leftovers after run-tests exit')
  assert.deepEqual(readTempRegistry(tmp), [], 'zero temp-registry entries left after run-tests exit')
  return { records }
}

/** Verify crash self-healing: SIGKILLing the shared Chromium between two files causes file 2 to respawn cleanly. */
export async function runCrashRecoveryProbe(t) {
  const binary = findChromium()
  if (!binary) return { skipped: true }
  const root = realpathSync(makeTempRoot('ic-k249-crash-'))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const recordPath = join(root, 'records.jsonl')
  const singletonPath = join(root, 'killed-singleton.txt')
  const f1 = join(root, 'first.test.mjs')
  const f2 = join(root, 'second.test.mjs')
  const metaLockDir = renderLockDir({ identity: 'k249-crash-only', root: tmp })
  const metaFile = `${metaLockDir}.browser.json`
  writeRenderFixtureFile(f1, {
    recordPath,
    label: 'beforeCrash',
    afterFirstHook: `
      const { readFileSync, writeFileSync } = await import('node:fs')
      const meta = JSON.parse(readFileSync(${JSON.stringify(metaFile)}, 'utf8'))
      writeFileSync(${JSON.stringify(singletonPath)}, String(meta.chromeSingleton || ''))
      try { process.kill(-meta.browserPid, 'SIGKILL') } catch { try { process.kill(meta.browserPid, 'SIGKILL') } catch {} }
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        try { process.kill(meta.browserPid, 0); await new Promise(r => setTimeout(r, 20)) } catch { break }
      }
    `,
  })
  writeRenderFixtureFile(f2, { recordPath, label: 'afterCrash' })
  t.after(() => removeTempRoot(root))

  const run = spawnCollect(process.execPath, [RUN_TESTS_PATH, '--test-concurrency=1', f1, f2], {
    cwd: REPO_ROOT,
    env: cleanChildEnv(tmp, { IC_RENDER_LOCK_KEY: 'k249-crash-only' }),
  })
  const res = await run.exit
  assert.equal(res.code, 0, `crash recovery run failed:\n${run.stdout()}\n${run.stderr()}`)
  const records = readFileSync(recordPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(records.length, 2)
  assert.equal(records[0].shared, true)
  assert.equal(records[1].shared, true)
  assert.notEqual(records[0].browserPid, records[1].browserPid, 'second file transparently respawned a fresh shared Chromium')
  assert.equal(pidGone(records[1].browserPid), true, 'respawned shared Chromium exited cleanly at suite end')
  assert.equal(processGroupAlive(records[1].browserPid), false)
  const killedSingleton = readFileSync(singletonPath, 'utf8').trim()
  if (killedSingleton) {
    assert.equal(existsSync(killedSingleton), false, `SIGKILLed shared Chromium singleton dir must be removed (${killedSingleton})`)
    assert.equal(
      readTempRegistry(dirname(killedSingleton)).some(e => e.entry?.path === killedSingleton),
      false,
      'SIGKILLed shared Chromium singleton registration must be unregistered after removal',
    )
  }
  assert.deepEqual(listSharedLeftovers(tmp), [], 'zero leftovers after crash recovery suite')
  assert.deepEqual(readTempRegistry(tmp), [], 'zero registry entries left')
  return { records }
}

/** Verify SIGTERM to scripts/run-tests.mjs and SIGKILL of ownerPid both reap the shared Chromium and temp roots cleanly. */
export async function runSignalAndOwnerDeathProbe(t) {
  const binary = findChromium()
  if (!binary || process.platform === 'win32') return { skipped: true }
  const root = realpathSync(makeTempRoot('ic-k249-signal-'))
  const toKill = []
  t.after(() => {
    for (const pid of toKill) {
      try { process.kill(-pid, 'SIGKILL') } catch {}
      try { process.kill(pid, 'SIGKILL') } catch {}
    }
    removeTempRoot(root)
  })

  // 1) SIGTERM to scripts/run-tests.mjs while a renderTest holds the shared Chromium.
  const tmp1 = join(root, 'tmp-sigterm')
  mkdirSync(tmp1)
  const ready1 = join(root, 'ready1.json')
  const holdTest1 = join(root, 'hold1.test.mjs')
  writeFileSync(holdTest1, `
    import { renameSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { findChromium, launchChromium, openPage, renderLockDir, renderTest } from ${JSON.stringify(REAL_RENDER_URL)}
    renderTest('hold until SIGTERM', { timeout: 60_000 }, async () => {
      const browser = await launchChromium({ binary: findChromium(), userDataDir: join(process.env.TMPDIR, 'unused') })
      await openPage(browser.debugPort)
      const metaPath = renderLockDir() + '.browser.json'
      const tmp = ${JSON.stringify(ready1 + '.tmp')}
      writeFileSync(tmp, JSON.stringify({ browserPid: browser.proc.pid, metaPath }))
      renameSync(tmp, ${JSON.stringify(ready1)})
      await new Promise(() => {})
    })
  `)
  const runner1 = spawnCollect(process.execPath, [RUN_TESTS_PATH, holdTest1], {
    cwd: REPO_ROOT,
    env: cleanChildEnv(tmp1, { IC_RENDER_LOCK_KEY: 'k249-sigterm' }),
  })
  toKill.push(runner1.proc.pid)
  await waitUntil(() => existsSync(ready1), { timeoutMs: 25_000, label: 'sigterm test launched shared browser' })
  const info1 = JSON.parse(readFileSync(ready1, 'utf8'))
  const meta1 = JSON.parse(readFileSync(info1.metaPath, 'utf8'))
  assert.ok(existsSync(renderQuotaDir({ root: tmp1 }) + '.host'), 'the shared browser occupies a physical quota place')
  toKill.push(meta1.brokerPid, meta1.browserPid)
  assert.ok(!pidGone(meta1.brokerPid) && !pidGone(meta1.browserPid), 'broker and Chromium alive before SIGTERM')

  const t0 = Date.now()
  runner1.proc.kill('SIGTERM')
  const exit1 = await runner1.exit
  const elapsed1 = Date.now() - t0
  assert.equal(exit1.signal, 'SIGTERM', `runner preserves SIGTERM exit signal (got ${JSON.stringify(exit1)})`)
  assert.ok(elapsed1 < 1450, `SIGTERM teardown finished within 1500ms gate-runner grace (${elapsed1}ms)`)
  // scripts/run-tests.mjs must tear down the shared Chromium & broker BEFORE exiting on SIGTERM (zero race with gate-runner).
  assert.equal(pidGone(meta1.brokerPid), true, 'shared broker must already be gone when run-tests exits on SIGTERM')
  assert.equal(pidGone(meta1.browserPid), true, 'shared Chromium must already be gone when run-tests exits on SIGTERM')
  assert.equal(processGroupAlive(meta1.browserPid), false, 'shared Chromium process group must already be gone')
  assert.deepEqual(listSharedLeftovers(tmp1), [], 'zero leftovers after SIGTERM teardown')
  assert.deepEqual(readTempRegistry(tmp1), [], 'zero temp-registry entries after SIGTERM teardown')

  // 2) Owner PID abruptly SIGKILLed: broker watchdog must detect dead ownerPid and tear down Chromium + temp root.
  const tmp2 = join(root, 'tmp-owner-kill')
  mkdirSync(tmp2)
  const ready2 = join(root, 'ready2.json')
  const holdTest2 = join(root, 'hold2.test.mjs')
  writeFileSync(holdTest2, `
    import { renameSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { findChromium, launchChromium, openPage, renderLockDir, renderTest, stop } from ${JSON.stringify(REAL_RENDER_URL)}
    renderTest('spawn broker then idle', { timeout: 60_000 }, async () => {
      const browser = await launchChromium({ binary: findChromium(), userDataDir: join(process.env.TMPDIR, 'unused') })
      const page = await openPage(browser.debugPort)
      page.close()
      await stop(browser.proc)
      const metaPath = renderLockDir() + '.browser.json'
      const tmp = ${JSON.stringify(ready2 + '.tmp')}
      writeFileSync(tmp, JSON.stringify({ metaPath }))
      renameSync(tmp, ${JSON.stringify(ready2)})
      await new Promise(() => {})
    })
  `)
  const owner = spawnCollect(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: REPO_ROOT })
  toKill.push(owner.proc.pid)
  const lockName = 'k249-owner-kill'
  const worker2 = spawnCollect(process.execPath, ['--test', holdTest2], {
    cwd: REPO_ROOT,
    env: cleanChildEnv(tmp2, { IC_RENDER_LOCK_KEY: lockName, IC_RENDER_SHARED_OWNER_PID: String(owner.proc.pid) }),
  })
  toKill.push(worker2.proc.pid)
  await waitUntil(() => existsSync(ready2), { timeoutMs: 25_000, label: 'owner-kill broker started' })
  const { metaPath: metaPath2 } = JSON.parse(readFileSync(ready2, 'utf8'))
  const meta2 = JSON.parse(readFileSync(metaPath2, 'utf8'))
  toKill.push(meta2.brokerPid, meta2.browserPid)
  assert.equal(meta2.ownerPid, owner.proc.pid)
  assert.ok(!pidGone(meta2.brokerPid) && !pidGone(meta2.browserPid))

  owner.proc.kill('SIGKILL')
  await owner.exit
  assert.ok(await waitUntil(() => pidGone(meta2.brokerPid) && pidGone(meta2.browserPid) && !processGroupAlive(meta2.browserPid), {
    timeoutMs: 4000,
    label: 'broker watchdog stopped Chromium after owner SIGKILL',
  }))
  assert.equal(existsSync(metaPath2), false, 'broker removed .browser.json on owner death')
  assert.equal(existsSync(meta2.tempRoot), false, 'broker removed ic-shared-chrome-* tempRoot on owner death')
  worker2.proc.kill('SIGKILL')
  await worker2.exit
  assert.equal(existsSync(renderQuotaDir({ root: tmp2 }) + '.host'), false, 'watchdog released the Chromium place on owner death')
  return { elapsed1 }
}

/** Verify two separate fake worktrees sharing one TMPDIR launch independent shared Chromium hosts without collision. */
export async function runMultiWorktreeSharedProbe(t) {
  const binary = findChromium()
  if (!binary) return { skipped: true }
  const root = realpathSync(makeTempRoot('ic-k249-wt-'))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  t.after(() => removeTempRoot(root))

  const makeFakeWt = name => copyWithImports(join(root, name), 'scripts/run-tests.mjs', 'scripts/test-profile-reporter.mjs')

  const wtA = makeFakeWt('wt-a')
  const wtB = makeFakeWt('wt-b')
  const recA = join(root, 'rec-a.jsonl')
  const recB = join(root, 'rec-b.jsonl')
  const testA = join(wtA, 'a.test.mjs')
  const testB = join(wtB, 'b.test.mjs')
  writeRenderFixtureFile(testA, {
    helperUrl: pathToFileURL(join(wtA, 'test/helpers/real-render.mjs')).href,
    recordPath: recA,
    label: 'wtA',
    secondTest: true,
  })
  writeRenderFixtureFile(testB, {
    helperUrl: pathToFileURL(join(wtB, 'test/helpers/real-render.mjs')).href,
    recordPath: recB,
    label: 'wtB',
    secondTest: true,
  })

  const env = cleanChildEnv(tmp, { IC_RENDER_GLOBAL_SLOTS: '2' })
  const runA = spawnCollect(process.execPath, [join(wtA, 'scripts/run-tests.mjs'), testA], { cwd: wtA, env })
  const runB = spawnCollect(process.execPath, [join(wtB, 'scripts/run-tests.mjs'), testB], { cwd: wtB, env })
  const [resA, resB] = await Promise.all([runA.exit, runB.exit])
  assert.equal(resA.code, 0, `wtA failed:\n${runA.stdout()}\n${runA.stderr()}`)
  assert.equal(resB.code, 0, `wtB failed:\n${runB.stdout()}\n${runB.stderr()}`)

  const rowsA = readFileSync(recA, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const rowsB = readFileSync(recB, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(rowsA.length, 2)
  assert.equal(rowsB.length, 2)
  assert.equal(rowsA[0].browserPid, rowsA[1].browserPid, 'wtA reused its own shared Chromium')
  assert.equal(rowsB[0].browserPid, rowsB[1].browserPid, 'wtB reused its own shared Chromium')
  assert.notEqual(rowsA[0].browserPid, rowsB[0].browserPid, 'wtA and wtB used isolated shared Chromium instances')
  assert.notEqual(rowsA[0].debugPort, rowsB[0].debugPort, 'wtA and wtB used distinct debug ports')
  assert.deepEqual(listSharedLeftovers(tmp), [], 'zero leftovers after concurrent multi-worktree runs')
  assert.deepEqual(readTempRegistry(tmp), [], 'zero registry entries after concurrent multi-worktree runs')
}

/** How a probe child ended and what it printed. Its errors come first: a gate record keeps 300 characters of a message. */
function childStory(label, { code, signal }, run) {
  const output = `${run.stdout()}\n${run.stderr()}`
  const errors = (output.match(/\b\w*error: [^]{0,100}/gi) || []).map(text => text.replace(/\s+/g, ' '))
  return `${label} child ended with code=${code} signal=${signal}; ${errors.join(' / ') || 'no error printed'}\n${output}`
}

/** Verify in-process single-file node --test mode reuses 1 Chromium and cleans up cleanly on both pass and fail. */
export async function runInProcessSingleFileProbe(t) {
  const binary = findChromium()
  if (!binary) return { skipped: true }
  const root = realpathSync(makeTempRoot('ic-k249-inproc-'))
  t.after(() => removeTempRoot(root))

  for (const mode of ['pass', 'fail']) {
    const tmp = join(root, `tmp-${mode}`)
    mkdirSync(tmp)
    const recordPath = join(root, `rec-${mode}.jsonl`)
    const file = join(root, `${mode}.test.mjs`)
    writeRenderFixtureFile(file, {
      recordPath,
      label: `inproc-${mode}`,
      secondTest: true,
      failTest: mode === 'fail',
    })
    const run = spawnCollect(process.execPath, ['--test', file], {
      cwd: REPO_ROOT,
      env: cleanChildEnv(tmp, { IC_RENDER_LOCK_KEY: `k249-inproc-${mode}` }),
    })
    const [code, signal] = await once(run.proc, 'close') // not `exit`, which can come before the last output
    const said = childStory(mode, { code, signal }, run)
    if (mode === 'pass') assert.equal(code, 0, said)
    else assert.notEqual(code, 0, said)
    // A child that never got as far as its records fails too. Then its own error is what matters, not a missing file.
    const rows = existsSync(recordPath) ? readFileSync(recordPath, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []
    assert.equal(rows.length, 2, said)
    assert.equal(rows[0].shared, true)
    assert.equal(rows[1].shared, true)
    assert.equal(rows[0].browserPid, rows[1].browserPid, `${mode}: both renderTests in one file reused 1 in-process Chromium`)
    assert.notEqual(rows[0].browserContextId, rows[1].browserContextId)
    assert.equal(pidGone(rows[0].browserPid), true, `${mode}: in-process Chromium stopped before node --test exited`)
    assert.equal(processGroupAlive(rows[0].browserPid), false)
    assert.deepEqual(listSharedLeftovers(tmp), [], `${mode}: zero leftovers in single-file mode`)
    assert.deepEqual(readTempRegistry(tmp), [], `${mode}: zero registry entries in single-file mode`)
  }
}

/** Verify shutdownSharedBrowser refuses to kill a host owned by another ownerPid, and cleans up matching ownerPid. */
export async function runShutdownOwnerMismatchProbe(t) {
  const root = realpathSync(makeTempRoot('ic-k249-owner-'))
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => {
    try { dummy.kill('SIGKILL') } catch {}
    removeTempRoot(root)
  })
  const lockDir = renderLockDir({ identity: 'k249-mismatch', root })
  const metaPath = `${lockDir}.browser.json`
  writeFileSync(metaPath, JSON.stringify({
    v: 1,
    brokerPid: dummy.pid,
    browserPid: dummy.pid,
    ownerPid: 999999,
  }) + '\n')
  const skipped = await shutdownSharedBrowser({ lockDir, ownerPid: process.pid })
  assert.equal(skipped.stopped, false)
  assert.equal(skipped.reason, 'owner-mismatch')
  assert.equal(existsSync(metaPath), true, 'must not remove metadata belonging to another owner')
  assert.equal(pidGone(dummy.pid), false, 'must not signal a broker owned by another ownerPid')
}

export { fetchBounded }
