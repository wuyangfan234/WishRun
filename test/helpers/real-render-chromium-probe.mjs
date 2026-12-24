import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { launchChromium, stop } from './real-render.mjs'
import { sweepTemp } from '../../src/core/hygiene.mjs'
import { processGroupAlive, readTempRegistry } from '../../src/shared/temp-registry.mjs'
import { makeTempRoot } from './temp-dir.mjs'

const fakeBinary = (root, mode, extraEnv = {}) => {
  const marker = join(root, `${mode}.signals`)
  const binary = join(root, `fake-${mode}`)
  const sourceFile = fileURLToPath(new URL('./fake-chromium.cjs', import.meta.url))
  const extra = Object.entries(extraEnv).map(([k, v]) => `process.env.${k}=${JSON.stringify(v)}\n`).join('')
  writeFileSync(binary, `#!/usr/bin/env node\nprocess.env.IC_FAKE_CHROMIUM_MODE=${JSON.stringify(mode)}\nprocess.env.IC_FAKE_CHROMIUM_MARKER=${JSON.stringify(marker)}\n${extra}require(${JSON.stringify(sourceFile)})\n`, { mode: 0o755 })
  chmodSync(binary, 0o755)
  return { binary, marker }
}

export async function runLaunchChromiumHookProbe() {
  const root = makeTempRoot('ic-launch-chromium-probe-')
  try {
    const ok = fakeBinary(root, 'success')
    const browser = await launchChromium({ binary: ok.binary, userDataDir: join(root, 'profile-ok') })
    assert.equal(browser.proc.gracefulStop, true)
    assert.equal(browser.proc.processGroup, process.platform !== 'win32')
    await stop(browser.proc, 'SIGKILL')
    assert.equal(browser.proc.signalCode, null)
    assert.equal(readFileSync(ok.marker, 'utf8'), 'SIGTERM')

    const failing = fakeBinary(root, 'failure')
    await assert.rejects(launchChromium({ binary: failing.binary, userDataDir: join(root, 'profile-fail') }), /timed out after 25000ms waiting for chromium/)
    assert.equal(readFileSync(failing.marker, 'utf8'), 'SIGTERM\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** launchChromium starts the browser muted: page audio (e.g. the notification chime that a simulated click unlocks)
 *  must never reach the host's speakers. The fake records the switches it was started with. */
export async function runLaunchChromiumMuteAudioProbe() {
  const root = makeTempRoot('ic-launch-chromium-args-probe-')
  const argvFile = join(root, 'argv.json')
  const ok = fakeBinary(root, 'success', { IC_FAKE_CHROMIUM_ARGV: argvFile })
  let browser
  try {
    browser = await launchChromium({ binary: ok.binary, userDataDir: join(root, 'profile') })
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'))
    assert.ok(argv.includes('--headless=new'), `not a headless launch: ${argv.join(' ')}`)
    assert.ok(argv.includes('--mute-audio'), `headless Chromium must be started with --mute-audio: ${argv.join(' ')}`)
  } finally {
    if (browser) await stop(browser.proc)
    rmSync(root, { recursive: true, force: true })
  }
}

/** #150: launchChromium registers the browser's own process-singleton dir (found through <profile>/SingletonSocket)
 *  under the browser pid; the hygiene sweep keeps it while the browser runs, and stop() removes the leftover once the
 *  browser has exited (the fake, like a killed Chromium, never removes it itself). */
export async function runChromeSingletonProbe() {
  const root = realpathSync(makeTempRoot('ic-chrome-singleton-probe-'))
  const systemTemp = join(root, 'system-temp')
  mkdirSync(systemTemp)
  const singleton = join(systemTemp, 'com.google.chrome.for.testing.AbC123')
  const ok = fakeBinary(root, 'success', { IC_FAKE_CHROMIUM_SINGLETON: singleton })
  let browser
  try {
    browser = await launchChromium({ binary: ok.binary, userDataDir: join(root, 'profile'), tempRoots: [systemTemp] })
    const entries = readTempRegistry(systemTemp)
    assert.equal(entries.length, 1, 'one registry entry')
    assert.equal(entries[0].valid, true)
    assert.equal(entries[0].entry.kind, 'chrome-singleton')
    assert.equal(entries[0].entry.path, singleton)
    assert.equal(entries[0].entry.pid, browser.proc.pid, 'owned by the browser pid')
    const live = await sweepTemp({ roots: [systemTemp], now: Date.now() + 60 * 60 * 1000, registeredMinAgeMs: 0 })
    assert.deepEqual(live.skipped.map(s => [s.name, s.reason]), [['com.google.chrome.for.testing.AbC123', 'active-pid']])
    assert.equal(live.removed.length, 0)
    assert.ok(existsSync(singleton), 'kept while the browser runs')
    await stop(browser.proc)
    assert.equal(readFileSync(ok.marker, 'utf8'), 'SIGTERM')
    assert.equal(browser.proc.chromeSingletonCleanup?.removed, true)
    assert.equal(existsSync(singleton), false, 'leftover singleton dir removed after the browser exited')
    assert.equal(readTempRegistry(systemTemp).length, 0, 'registry entry dropped')
  } finally {
    if (browser) await stop(browser.proc)
    rmSync(root, { recursive: true, force: true })
  }
}

/** #150: a SingletonSocket that points outside the allowed temp roots is neither registered nor removed. */
export async function runChromeSingletonOutsideProbe() {
  const root = realpathSync(makeTempRoot('ic-chrome-outside-probe-'))
  const systemTemp = join(root, 'system-temp')
  const elsewhere = join(root, 'elsewhere')
  mkdirSync(systemTemp)
  mkdirSync(elsewhere)
  const singleton = join(elsewhere, 'com.google.chrome.for.testing.Out123')
  const ok = fakeBinary(root, 'success', { IC_FAKE_CHROMIUM_SINGLETON: singleton })
  let browser
  try {
    browser = await launchChromium({ binary: ok.binary, userDataDir: join(root, 'profile'), tempRoots: [systemTemp] })
    assert.deepEqual(browser.proc.chromeSingletonCleanup, { name: 'com.google.chrome.for.testing.Out123', reason: 'outside-temp-root' })
    assert.equal(readTempRegistry(elsewhere).length, 0, 'nothing registered next to the foreign dir')
    assert.equal(readTempRegistry(systemTemp).length, 0)
    await stop(browser.proc)
    assert.equal(readFileSync(ok.marker, 'utf8'), 'SIGTERM')
    assert.ok(existsSync(join(singleton, 'SingletonSocket')), 'the dir outside the temp roots is left alone')
  } finally {
    if (browser) await stop(browser.proc)
    rmSync(root, { recursive: true, force: true })
  }
}

/** #150: when the leftover cannot be removed, the registration stays (the sweep can reclaim it) and the failure is
 *  recorded on the process. */
export async function runChromeSingletonRemoveFailureProbe() {
  const root = realpathSync(makeTempRoot('ic-chrome-rmfail-probe-'))
  const systemTemp = join(root, 'system-temp')
  mkdirSync(systemTemp)
  const singleton = join(systemTemp, 'com.google.chrome.for.testing.Rmf123')
  const locked = join(singleton, 'locked')
  const ok = fakeBinary(root, 'success', { IC_FAKE_CHROMIUM_SINGLETON: singleton })
  let browser
  try {
    browser = await launchChromium({ binary: ok.binary, userDataDir: join(root, 'profile'), tempRoots: [systemTemp] })
    mkdirSync(locked)
    writeFileSync(join(locked, 'held'), 'x')
    chmodSync(locked, 0o500)
    await stop(browser.proc)
    assert.equal(readFileSync(ok.marker, 'utf8'), 'SIGTERM')
    assert.equal(browser.proc.chromeSingletonCleanup?.reason, 'remove-failed')
    assert.ok(existsSync(singleton), 'still there')
    const entries = readTempRegistry(systemTemp)
    assert.equal(entries.length, 1, 'registration kept for the sweep')
    assert.equal(entries[0].entry.path, singleton)
  } finally {
    if (browser) await stop(browser.proc)
    try { chmodSync(locked, 0o700) } catch {}
    rmSync(root, { recursive: true, force: true })
  }
}

/** #218: registerRenderRoot / trackChromeSingleton canonicalize caller-supplied tempRoots (e.g. symlinked TMPDIR or
 *  macOS /var vs /private/var) so neither the browser holder nor the chrome-singleton registration is silently lost. */
export async function runChromeSymlinkTempRootsProbe() {
  const root = realpathSync(makeTempRoot('ic-chrome-symlink-probe-'))
  const realTmp = join(root, 'real-tmp')
  const aliasTmp = join(root, 'alias-tmp')
  mkdirSync(realTmp)
  symlinkSync(realTmp, aliasTmp)
  const renderRoot = join(realTmp, 'ic-alias-AbC123')
  mkdirSync(renderRoot)
  const singleton = join(realTmp, 'com.google.chrome.for.testing.Als123')
  const ok = fakeBinary(root, 'success', { IC_FAKE_CHROMIUM_SINGLETON: singleton })
  let browser
  try {
    browser = await launchChromium({
      binary: ok.binary, userDataDir: join(renderRoot, 'chrome'), tempRoots: [aliasTmp],
    })
    const entries = readTempRegistry(realTmp).filter(e => e.valid).map(e => e.entry)
    assert.deepEqual(entries.map(e => [basename(e.path), e.kind]).sort(), [
      ['com.google.chrome.for.testing.Als123', 'chrome-singleton'],
      ['ic-alias-AbC123', 'render-root'],
    ])
    const renderEntry = entries.find(e => e.kind === 'render-root')
    assert.ok(renderEntry.holders.some(h => h.pid === browser.proc.pid && h.group === (process.platform !== 'win32')),
      'browser holder recorded on render-root even when tempRoots is a symlink alias')
    await stop(browser.proc)
    assert.equal(existsSync(singleton), false, 'singleton removed on stop')
  } finally {
    if (browser) await stop(browser.proc)
    rmSync(root, { recursive: true, force: true })
  }
}

const waitUntil = async (fn, ms = 4000) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (fn()) return true
    await new Promise(r => setTimeout(r, 20))
  }
  return Boolean(fn())
}

const pidGone = pid => { try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' } }

/** #218: terminating a worker via SIGTERM / SIGINT (including when Chromium ignores SIGTERM and must be escalated to
 *  SIGKILL within gate-runner's 1500ms window) or abrupt process.exit() stops the detached browser process group,
 *  cleans its singleton dir and render lock, and leaves zero leaked signal listeners after normal stop(). */
export async function runSignalAndExitCleanupProbe(t) {
  const root = realpathSync(makeTempRoot('ic-signal-cleanup-probe-'))
  const realRenderUrl = pathToFileURL(fileURLToPath(new URL('./real-render.mjs', import.meta.url))).href
  const toKill = []
  t?.after(() => {
    for (const pid of toKill) {
      try { process.kill(-pid, 'SIGKILL') } catch {}
      try { process.kill(pid, 'SIGKILL') } catch {}
    }
    rmSync(root, { recursive: true, force: true })
  })

  // 1) Normal launch + stop leaves zero extra signal listeners on the process.
  const before = {
    SIGTERM: process.listenerCount('SIGTERM'),
    SIGINT: process.listenerCount('SIGINT'),
    SIGHUP: process.listenerCount('SIGHUP'),
  }
  const ok = fakeBinary(root, 'success')
  let normal
  try {
    normal = await launchChromium({ binary: ok.binary, userDataDir: join(root, 'prof-normal'), tempRoots: [root] })
    assert.equal(process.listenerCount('SIGTERM'), before.SIGTERM + 1, 'SIGTERM listener attached while browser runs')
    await stop(normal.proc)
    normal = null
    assert.deepEqual({
      SIGTERM: process.listenerCount('SIGTERM'),
      SIGINT: process.listenerCount('SIGINT'),
      SIGHUP: process.listenerCount('SIGHUP'),
    }, before, 'signal listeners detached once all browsers stop')
  } finally {
    if (normal) await stop(normal.proc)
  }

  // 2) Child worker killed by SIGTERM (normal & stubborn SIGTERM-ignoring browser), SIGINT, and abrupt process.exit(1).
  const cases = [
    { name: 'sigterm-graceful', tag: 'Stg123', signal: 'SIGTERM', stubborn: false },
    { name: 'sigterm-stubborn', tag: 'Stb123', signal: 'SIGTERM', stubborn: true },
    { name: 'sigint-graceful', tag: 'Sin123', signal: 'SIGINT', stubborn: false },
    { name: 'abrupt-exit', tag: 'Ext123', signal: null, stubborn: false },
  ]
  for (const c of cases) {
    const tmp = join(root, `tmp-${c.name}`)
    mkdirSync(tmp)
    const lockDir = join(tmp, 'render.lock')
    const singleton = join(tmp, `com.google.chrome.for.testing.${c.tag}`)
    const bin = fakeBinary(root, c.name, {
      IC_FAKE_CHROMIUM_SINGLETON: singleton,
      ...(c.stubborn ? { IC_FAKE_CHROMIUM_IGNORE_SIGTERM: '1' } : {}),
    })
    const script = `
      import { join } from 'node:path'
      import { acquireRenderLock, launchChromium } from ${JSON.stringify(realRenderUrl)}
      await acquireRenderLock({ dir: process.argv[1] })
      const browser = await launchChromium({
        binary: process.argv[2], userDataDir: join(process.argv[3], 'profile'), tempRoots: [process.argv[3]],
      })
      process.stdout.write(JSON.stringify({ browserPid: browser.proc.pid }) + '\\n')
      if (process.argv[4] === 'exit') setTimeout(() => process.exit(17), 30)
      else setInterval(() => {}, 1000)
    `
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INFINITE_CODE_') && k !== 'NODE_TEST_CONTEXT'))
    const worker = spawn(process.execPath, ['--input-type=module', '-e', script, lockDir, bin.binary, tmp, c.signal ? 'hold' : 'exit'], {
      env: { ...env, TMPDIR: tmp }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    toKill.push(worker.pid)
    let err = ''
    worker.stderr.on('data', d => { err += d })
    const exit = new Promise(resolve => worker.once('exit', (code, signal) => resolve({ code, signal })))
    const made = await new Promise((resolve, reject) => {
      let out = ''
      worker.stdout.on('data', d => { out += d; if (out.includes('\n')) resolve(JSON.parse(out.split('\n')[0])) })
      exit.then(s => reject(new Error(`${c.name} exited early (${JSON.stringify(s)}): ${err}`)))
    })
    toKill.push(made.browserPid)
    assert.ok(existsSync(lockDir), `${c.name}: lock held before termination`)
    assert.ok(existsSync(singleton), `${c.name}: singleton created before termination`)

    const started = Date.now()
    if (c.signal) worker.kill(c.signal)
    const status = await exit
    const elapsed = Date.now() - started

    if (c.signal) {
      assert.equal(status.signal, c.signal, `${c.name}: preserves ${c.signal} exit signal`)
      assert.ok(elapsed < 1450, `${c.name}: finished teardown within gate-runner 1500ms grace (${elapsed}ms)`)
    } else {
      assert.equal(status.code, 17, `${c.name}: preserves exit code`)
    }
    assert.ok(await waitUntil(() => pidGone(made.browserPid) && !processGroupAlive(made.browserPid), 3000),
      `${c.name}: detached browser process group ${made.browserPid} must not survive`)
    assert.equal(existsSync(lockDir), false, `${c.name}: render lock released`)
    if (c.signal) {
      assert.equal(existsSync(singleton), false, `${c.name}: chrome singleton cleaned during signal teardown`)
      assert.match(readFileSync(bin.marker, 'utf8'), /^SIGTERM/, `${c.name}: browser received SIGTERM before any SIGKILL`)
    }
  }
}
