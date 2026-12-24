// @tier integration
import assert from 'node:assert/strict'
import { rmSync, readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { waitUntil } from './helpers/deterministic.mjs'
import { killOnAbort, stop } from './helpers/real-render.mjs'
import {
  runLaunchChromiumHookProbe, runLaunchChromiumMuteAudioProbe, runSignalAndExitCleanupProbe,
} from './helpers/real-render-chromium-probe.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const fixture = (script, { browserLike = false, ipc = false } = {}) => {
  const root = makeTempRoot('ic-render-stop-')
  const resource = join(root, 'resource')
  mkdirSync(resource)
  const marker = join(root, 'signals')
  const ready = join(root, 'ready')
  const stdio = ipc ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore'
  const child = spawn(process.execPath, ['-e', script, root, resource, marker, ready], { detached: true, stdio })
  child.killTree = signal => process.kill(-child.pid, signal)
  // Same flags launchChromium sets: 1500ms grace, whole-group polling and SIGKILL fallback.
  if (browserLike) Object.assign(child, { gracefulStop: true, processGroup: process.platform !== 'win32' })
  return { root, resource, marker, ready, child }
}

const waitExit = async (child, ms) => {
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit', { signal: AbortSignal.timeout(ms) })
}

const killGroup = child => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }

const waitReady = async f => {
  await waitUntil(() => existsSync(f.ready), { timeoutMs: 2000, label: 'child signal handlers installed' })
  assert.equal(existsSync(f.ready), true, 'child installed signal handlers')
}

const childArgs = `const fs=require('node:fs');const [root,resource,p,r]=process.argv.slice(1);`

// Like Chromium: the first SIGTERM starts cleanup. A second one skips it and exits in error.
const shutdownChild = `${childArgs}
  let n = 0
  process.on('SIGTERM', () => {
    fs.appendFileSync(p, 'SIGTERM\\n')
    if (++n > 1) process.exit(1)
    process.once('message', () => { fs.rmSync(resource, { recursive: true, force: true }); process.exit(0) })
    process.send('cleaning')
  })
  fs.writeFileSync(r, 'ready')
  process.channel.ref()
`

async function finishShutdown(f, pending) {
  const [phase] = await Promise.race([
    once(f.child, 'message', { signal: AbortSignal.timeout(2000) }),
    pending.then(() => ['stopped']),
  ])
  assert.equal(phase, 'cleaning', 'stop must wait for the pending cleanup')
  assert.ok(existsSync(f.resource))
  f.child.send('finish')
  await pending
  await waitExit(f.child, 2000)
}

test('stop sends SIGTERM and child removes its temporary resource before exit', async () => {
  const f = fixture(`${childArgs}process.on('SIGTERM',()=>{fs.rmSync(resource,{recursive:true,force:true});fs.writeFileSync(p,'SIGTERM');process.exit(0)});fs.writeFileSync(r,'ready');setInterval(()=>{},1000)`)
  try {
    await waitReady(f)
    await stop(f.child, 'SIGTERM', 500)
    assert.equal(f.child.signalCode, null)
    assert.equal(existsSync(f.resource), false)
    assert.equal(readFileSync(f.marker, 'utf8'), 'SIGTERM')
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('stop escalates to SIGKILL only after grace when child ignores SIGTERM', async () => {
  const f = fixture(`${childArgs}process.on('SIGTERM',()=>fs.appendFileSync(p,'SIGTERM'));fs.writeFileSync(r,'ready');setInterval(()=>{},1000)`)
  try {
    await waitReady(f)
    await stop(f.child, 'SIGTERM', 100)
    assert.equal(f.child.signalCode, 'SIGKILL')
    assert.equal(readFileSync(f.marker, 'utf8'), 'SIGTERM')
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('stop passes SIGTERM before SIGKILL to a killTree cleanup hook', async () => {
  const signals = []
  const proc = {
    pid: 0, detached: false, exitCode: null, signalCode: null,
    once(event, callback) { this.onExit = callback },
    killTree(sig) {
      signals.push(sig)
      if (sig === 'SIGKILL') { this.signalCode = sig; this.onExit?.() }
    },
  }
  await stop(proc, 'SIGTERM', 1)
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
})

test('abort cleanup alone sends SIGTERM and waits for child cleanup and exit', async () => {
  const f = fixture(`${childArgs}process.on('SIGTERM',()=>{fs.rmSync(resource,{recursive:true,force:true});fs.writeFileSync(p,'clean');process.exit(0)});fs.writeFileSync(r,'ready');setInterval(()=>{},1000)`)
  const controller = new AbortController()
  try {
    await waitReady(f)
    killOnAbort(controller.signal, () => [f.child])
    controller.abort()
    await waitExit(f.child, 2000)
    assert.equal(f.child.signalCode, null)
    assert.equal(f.child.exitCode, 0)
    assert.equal(existsSync(f.resource), false)
    assert.equal(readFileSync(f.marker, 'utf8'), 'clean')
    assert.throws(() => process.kill(f.child.pid, 0), { code: 'ESRCH' })
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('abort cleanup followed by finally stop shares one stop and sends a single SIGTERM', async () => {
  const f = fixture(shutdownChild, { browserLike: true, ipc: true })
  const controller = new AbortController()
  try {
    await waitReady(f)
    killOnAbort(controller.signal, () => [f.child])
    controller.abort()
    const pending = stop(f.child)
    await finishShutdown(f, pending)
    assert.equal(stop(f.child), pending, 'later calls reuse the finished stop')
    await stop(f.child, 'SIGKILL')
    assert.equal(readFileSync(f.marker, 'utf8'), 'SIGTERM\n')
    assert.equal(f.child.signalCode, null)
    assert.equal(f.child.exitCode, 0)
    assert.equal(existsSync(f.resource), false)
  } finally { killGroup(f.child); rmSync(f.root, { recursive: true, force: true }) }
})

test('concurrent stop calls send a single SIGTERM and wait for graceful cleanup', async () => {
  const f = fixture(shutdownChild, { browserLike: true, ipc: true })
  try {
    await waitReady(f)
    await finishShutdown(f, Promise.all([stop(f.child), stop(f.child)]))
    assert.equal(readFileSync(f.marker, 'utf8'), 'SIGTERM\n')
    assert.equal(f.child.signalCode, null)
    assert.equal(f.child.exitCode, 0)
    assert.equal(existsSync(f.resource), false)
  } finally { killGroup(f.child); rmSync(f.root, { recursive: true, force: true }) }
})

test('abort cleanup alone falls back to SIGKILL after grace when child ignores SIGTERM', async () => {
  const f = fixture(`${childArgs}process.on('SIGTERM',()=>fs.appendFileSync(p,'SIGTERM\\n'));fs.writeFileSync(r,'ready');setInterval(()=>{},1000)`, { browserLike: true })
  const controller = new AbortController()
  try {
    await waitReady(f)
    killOnAbort(controller.signal, () => [f.child])
    const started = Date.now()
    controller.abort()
    await waitExit(f.child, 5000)
    assert.equal(f.child.signalCode, 'SIGKILL')
    assert.ok(Date.now() - started >= 1400, `SIGKILL came before the 1500ms grace: ${Date.now() - started}ms`)
    assert.equal(readFileSync(f.marker, 'utf8'), 'SIGTERM\n')
    assert.throws(() => process.kill(-f.child.pid, 0), { code: 'ESRCH' })
  } finally { killGroup(f.child); rmSync(f.root, { recursive: true, force: true }) }
})

test('stop waits for a detached child process group after its parent exits', async () => {
  const root = makeTempRoot('ic-render-group-')
  const pidFile = join(root, 'grandchild.pid')
  // The grandchild publishes its pid (atomically) only after its SIGTERM handler is installed.
  const childCode = "const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[1]+'.tmp',String(process.pid));fs.renameSync(process.argv[1]+'.tmp',process.argv[1]);setInterval(()=>{},1000)"
  const parentCode = `const {spawn}=require('node:child_process');process.on('SIGTERM',()=>process.exit(0));spawn(process.execPath,['-e',${JSON.stringify(childCode)},process.argv[1]],{stdio:'ignore'});setInterval(()=>{},1000)`
  const parent = spawn(process.execPath, ['-e', parentCode, pidFile], { detached: true, stdio: 'ignore' })
  parent.processGroup = true
  try {
    await waitUntil(() => existsSync(pidFile), { timeoutMs: 5000, label: 'grandchild PID published' })
    assert.equal(existsSync(pidFile), true)
    const grandchildPid = Number(readFileSync(pidFile, 'utf8'))
    const started = Date.now()
    await stop(parent, 'SIGTERM', 180)
    assert.ok(Date.now() - started >= 150, `stop returned before grace: ${Date.now() - started}ms`)
    // The SIGKILLed grandchild is an orphan that launchd/init reaps asynchronously. Under load macOS answers EPERM
    // for it (and for its group) until then; a live process of ours would always be signalable, so only a
    // successful kill(…, 0) after a bounded wait means something survived.
    const probe = target => { try { process.kill(target, 0); return 'alive' } catch (err) { return err.code } }
    for (const [target, what] of [[-parent.pid, 'process group'], [grandchildPid, 'grandchild']]) {
      await waitUntil(() => probe(target) !== 'alive', { timeoutMs: 2000, label: `${what} exited` })
      assert.ok(['ESRCH', 'EPERM'].includes(probe(target)), `${what} ${Math.abs(target)} survived: ${probe(target)}`)
    }
  } finally {
    try { process.kill(-parent.pid, 'SIGKILL') } catch {}
    rmSync(root, { recursive: true, force: true })
  }
})

test('launchChromium fake binary exercises production hook on success and startup failure', async () => {
  await runLaunchChromiumHookProbe()
})

test('launchChromium starts the headless browser with --mute-audio so page audio never reaches the host speakers', async () => {
  await runLaunchChromiumMuteAudioProbe()
})

test('#218 worker SIGTERM / SIGINT (including stubborn browsers) and abrupt process.exit stop detached browsers without leaking listeners', { skip: process.platform === 'win32' && 'POSIX process groups and signals' }, async t => {
  await runSignalAndExitCleanupProbe(t)
})

test('real-render UI teardown calls do not force-kill browsers and remain statically guarded', () => {
  // Any holder of a .proc counts (browser?.proc, browser.proc, b.proc), not just a variable named browser.
  const forbidden = [
    [/\bstop\(\s*\w+\??\.proc\s*,\s*['"]SIGKILL['"]/, 'must gracefully stop Chromium'],
    [/\b\w+\??\.proc\??\.kill(?:Tree)?\s*(?:\?\.)?\s*\(\s*['"]SIGKILL['"]/, 'must not directly SIGKILL Chromium'],
    [/\b\w+\??\.proc\??\.killTree\s*(?:\?\.)?\s*\(/, 'must not bypass stop()'],
  ]
  const hit = source => forbidden.find(([pattern]) => pattern.test(source))
  for (const bad of [
    "await stop(browser?.proc, 'SIGKILL')", 'await stop(browser.proc, "SIGKILL")', "browsers.map(b => stop(b.proc, 'SIGKILL'))",
    "browser.proc.kill('SIGKILL')", "b.proc?.kill('SIGKILL')", 'browser.proc.killTree?.()', "b.proc.killTree('SIGTERM')",
  ]) assert.ok(hit(bad), `guard misses: ${bad}`)
  for (const good of [
    'await stop(browser?.proc)', 'if (browser) await stop(browser.proc)', 'browsers.map(b => stop(b.proc))',
    "await stop(kernel, 'SIGTERM')", 'killOnAbort(signal, () => browsers.map(b => b.proc))',
  ]) assert.equal(hit(good), undefined, `guard rejects: ${good}`)

  const dir = new URL('.', import.meta.url)
  const files = readdirSync(dir).filter(name => name.endsWith('.test.mjs') && name !== 'real-render-stop.test.mjs').flatMap(name => {
    const source = readFileSync(new URL(name, dir), 'utf8')
    return source.includes('launchChromium' + '(') ? [[name, source]] : []
  })
  for (const [name, source] of files) {
    const [pattern, why] = hit(source) ?? []
    assert.equal(pattern, undefined, `${name} ${why}: ${source.match(pattern)?.[0]}`)
  }
  assert.equal(files.length >= 13, true, 'guard covers the UI browser tests')
})
