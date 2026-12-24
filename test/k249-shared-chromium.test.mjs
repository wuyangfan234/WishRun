// @tier render
// #249 OPT-3 slice 1: slot-level shared headless Chromium + anonymous BrowserContext isolation.
// Covers: opt-out guards, sweepRenderLocks for .browser.json, cross-process reuse & cleanup,
// localStorage/cookie isolation, same-context newTab & Target.createTarget injection,
// dual-client visibility, leaked-lease cleanup, crash self-healing, SIGTERM/owner-death teardown,
// and multi-worktree isolation.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join } from 'node:path'
import { after, before, test } from 'node:test'
import { buildNodeTestArgs, collectDefaultTestFiles } from '../scripts/run-tests.mjs'
import {
  listSharedLeftovers,
  runCrashRecoveryProbe,
  runCrossProcessSharedProbe,
  runInProcessSingleFileProbe,
  runMultiWorktreeSharedProbe,
  runShutdownOwnerMismatchProbe,
  runSignalAndOwnerDeathProbe,
  startSharedProbeSuite,
} from './helpers/k249-shared-probe.mjs'
import {
  fetchBounded, findChromium, killOnAbort, launchChromium, openPage, renderLockDir, renderTest,
  shouldUseSharedBrowser, stop, sweepRenderLocks, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
let stopProbeSuite
before(async () => { if (binary) stopProbeSuite = await startSharedProbeSuite() })
after(async () => { await stopProbeSuite?.() })
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid

async function listBrowserContexts(debugPort) {
  const ver = await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/version`)).json()
  const ws = new WebSocket(ver.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws open timeout')), 5000)
    ws.onopen = () => { clearTimeout(timer); resolve() }
    ws.onerror = err => { clearTimeout(timer); reject(err) }
  })
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Target.getBrowserContexts timeout')), 5000)
      ws.onmessage = ev => {
        const msg = JSON.parse(ev.data)
        if (msg.id !== 1) return
        clearTimeout(timer)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result?.browserContextIds || [])
      }
      ws.send(JSON.stringify({ id: 1, method: 'Target.getBrowserContexts', params: {} }))
    })
  } finally {
    try { ws.close() } catch {}
  }
}

// ── 1. Pure unit & guard tests (always run, no Chromium needed) ──────────────────────────────────────────────

test('#249 shouldUseSharedBrowser honors isolatedBrowser, extraArgs, custom tempRoots, env kill-switch and renderTest context', () => {
  const ctx = { signal: new AbortController().signal, isolatedBrowser: false }
  assert.equal(shouldUseSharedBrowser({ binary: '/bin/chrome', ctx, env: {} }), true)
  assert.equal(shouldUseSharedBrowser({ binary: '', ctx, env: {} }), false)
  assert.equal(shouldUseSharedBrowser({ binary: '/bin/chrome', ctx: null, env: {} }), false)
  assert.equal(shouldUseSharedBrowser({ binary: '/bin/chrome', ctx: null, sharedBrowser: true, env: {} }), true)
  assert.equal(shouldUseSharedBrowser({ binary: '/bin/chrome', ctx, sharedBrowser: false, env: {} }), false)
  assert.equal(shouldUseSharedBrowser({ binary: '/bin/chrome', ctx, isolatedBrowser: true, env: {} }), false)
  assert.equal(shouldUseSharedBrowser({ binary: '/bin/chrome', ctx: { ...ctx, isolatedBrowser: true }, env: {} }), false)
  assert.equal(shouldUseSharedBrowser({ binary: '/bin/chrome', ctx, extraArgs: ['--blink-settings=primaryPointerType=4'], env: {} }), false)
  assert.equal(shouldUseSharedBrowser({ binary: '/bin/chrome', ctx, hasCustomTempRoots: true, env: {} }), false)
  assert.equal(shouldUseSharedBrowser({ binary: '/bin/chrome', ctx, env: { IC_RENDER_ISOLATED_BROWSER: '1' } }), false)
})

test('#249/#253 probe detects shared roots, every lock artifact and Chromium singletons alongside Linux fetcher scratch', t => {
  const tmp = makeTempRoot('ic-k285-probe-')
  t.after(() => removeTempRoot(tmp))
  const fetcher = 'com.google.Chrome.chrome_chrome_url_fetcher_.AbC123'
  mkdirSync(join(tmp, fetcher))
  mkdirSync(join(tmp, 'org.chromium.Chromium.chromium_chrome_url_fetcher_.AbC123'))
  mkdirSync(join(tmp, 'org.chromium.Chromium.chromium_chrome_Unpacker_BeginUnzipping.AbC123'))
  assert.deepEqual(listSharedLeftovers(tmp), [])

  const lock = basename(renderLockDir({ identity: 'probe', root: tmp }))
  const dirs = [
    'ic-shared-chrome-AbC123', lock, `${lock}.queue`, `${lock}.slot-1`, `${lock}.slot-1-AbC123`,
    'com.google.Chrome.AbC123', '.org.chromium.Chromium.AbC123', 'com.google.chrome.for.testing.AbC123',
  ]
  const files = [`${lock}.browser.json`, `${lock}.slot-1.browser.json`, `${lock}.slot-1.browser.json.123.tmp`]
  for (const name of dirs) mkdirSync(join(tmp, name))
  for (const name of files) writeFileSync(join(tmp, name), '{}')
  assert.deepEqual(listSharedLeftovers(tmp).sort(), [...dirs, ...files].sort())
  assert.ok(existsSync(join(tmp, fetcher)), 'inspection leaves unrelated scratch for the probe root teardown')
})

test('#249 sweepRenderLocks removes dead/corrupt .browser.json and orphan .tmp while preserving live shared hosts', t => {
  const root = makeTempRoot('ic-k249-sweep-')
  t.after(() => removeTempRoot(root))
  const prefix = basename(renderLockDir({ identity: 'sweep-k249', root })).replace(/[0-9a-f]{12}\.lock$/, '')
  const dead = deadPid()

  const deadMeta = join(root, `${prefix}111111111111.lock.browser.json`)
  writeFileSync(deadMeta, JSON.stringify({ v: 1, brokerPid: dead, browserPid: dead, ownerPid: dead }) + '\n')

  const liveMeta = join(root, `${prefix}222222222222.lock.browser.json`)
  writeFileSync(liveMeta, JSON.stringify({ v: 1, brokerPid: process.pid, browserPid: process.pid, ownerPid: process.pid }) + '\n')

  const corruptOld = join(root, `${prefix}333333333333.lock.browser.json`)
  writeFileSync(corruptOld, '{broken')
  const past = new Date(Date.now() - 30_000)
  utimesSync(corruptOld, past, past)

  const deadTmp = join(root, `${prefix}444444444444.lock.browser.json.${dead}.tmp`)
  writeFileSync(deadTmp, '{}')

  const liveTmp = join(root, `${prefix}555555555555.lock.browser.json.${process.pid}.tmp`)
  writeFileSync(liveTmp, '{}')

  sweepRenderLocks(root)
  assert.deepEqual(readdirSync(root).sort(), [basename(liveMeta), basename(liveTmp)].sort())
})

test('#249 scripts/run-tests.mjs builds sorted default test files and preserves explicit args', () => {
  const defaults = collectDefaultTestFiles()
  assert.ok(defaults.includes('test/k249-shared-chromium.test.mjs'))
  assert.ok(defaults.some(f => f.startsWith('test/contracts/')))
  assert.deepEqual(buildNodeTestArgs([]).slice(0, 1), ['--test'])
  assert.equal(buildNodeTestArgs([]).length, defaults.length + 1)
  assert.deepEqual(buildNodeTestArgs(['--test-reporter=tap', 'test/render-lock.test.mjs']), [
    '--test', '--test-reporter=tap', 'test/render-lock.test.mjs',
  ])
  const flaggedDefault = buildNodeTestArgs(['--test-reporter=tap'])
  assert.equal(flaggedDefault[0], '--test')
  assert.equal(flaggedDefault[1], '--test-reporter=tap')
  assert.equal(flaggedDefault.length, defaults.length + 2)
  const splitFlagDefault = buildNodeTestArgs(['--test-reporter', 'spec'])
  assert.equal(splitFlagDefault[1], '--test-reporter')
  assert.equal(splitFlagDefault[2], 'spec')
  assert.equal(splitFlagDefault.length, defaults.length + 3)
})

test('#249 shutdownSharedBrowser refuses ownerPid mismatch without deleting metadata', async t => {
  await runShutdownOwnerMismatchProbe(t)
})

// ── 2. Cross-process, crash recovery, signal & multi-worktree probes ─────────────────────────────────────────

test('#249 cross-process scripts/run-tests.mjs shares 1 Chromium across files and leaves zero leftovers on exit', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: 90_000,
}, async t => {
  await runCrossProcessSharedProbe(t)
})

test('#249 crash self-healing: SIGKILLing shared Chromium between test files respawns cleanly on next test', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: 90_000,
}, async t => {
  await runCrashRecoveryProbe(t)
})

test('#249 SIGTERM to scripts/run-tests.mjs and ownerPid SIGKILL both clean up shared Chromium and temp roots', {
  skip: (!binary && 'Chromium unavailable') || (process.platform === 'win32' && 'POSIX signals'),
  timeout: 90_000,
}, async t => {
  await runSignalAndOwnerDeathProbe(t)
})

test('#249 multi-worktree isolation: concurrent worktrees under one TMPDIR run separate shared Chromium hosts', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: 90_000,
}, async t => {
  await runMultiWorktreeSharedProbe(t)
})

test('#249 in-process single-file mode reuses 1 Chromium across renderTests and cleans up on pass and fail', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: 90_000,
}, async t => {
  await runInProcessSingleFileProbe(t)
})

// ── 3. Real renderTest BrowserContext isolation & opt-out tests ──────────────────────────────────────────────

let sharedTestServer = null
let sharedOrigin = ''
async function ensureTestOrigin() {
  if (sharedOrigin) return sharedOrigin
  sharedTestServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><title>k249</title></head><body><div id="ok">ready</div></body></html>')
  })
  await new Promise(resolve => sharedTestServer.listen(0, '127.0.0.1', resolve))
  sharedOrigin = `http://127.0.0.1:${sharedTestServer.address().port}`
  return sharedOrigin
}
after(async () => {
  if (sharedTestServer) {
    await new Promise(resolve => sharedTestServer.close(resolve))
    sharedTestServer = null
    sharedOrigin = ''
  }
})

const observedBySlot = new Map()
const observedAllPids = new Set()
let observedCtx1 = ''
let leakedCtx = ''
let leakedPort = 0

renderTest('#249 shared BrowserContext: same-context newTab & Target.createTarget, dual-client isolation & visibility, context disposal', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: 60_000,
}, async signal => {
  const origin = await ensureTestOrigin()
  const root = makeTempRoot('ic-k249-ctx1-')
  let b1, b2, p1, p1Tab2, p2
  const unwatch = killOnAbort(signal, () => [b1?.proc, b2?.proc])
  try {
    b1 = await launchChromium({ binary, userDataDir: join(root, 'chrome-1') })
    assert.equal(b1.shared, true)
    assert.ok(b1.browserContextId, 'shared launch returns anonymous browserContextId')
    observedBySlot.set(b1.slot ?? 0, { pid: b1.proc.pid, port: b1.debugPort })
    observedAllPids.add(b1.proc.pid)
    observedCtx1 = b1.browserContextId

    p1 = await openPage(b1.debugPort)
    await p1.send('Page.navigate', { url: `${origin}/ctx1` })
    await waitFor(() => p1.evaluate("document.getElementById('ok')?.textContent === 'ready'"), 'ctx1 loaded')
    await p1.evaluate("localStorage.setItem('ic_k249_secret', 'from-ctx-1'); document.cookie = 'ic_k249_ck=ctx1; path=/'")
    assert.equal(await p1.evaluate("localStorage.getItem('ic_k249_secret')"), 'from-ctx-1')

    // newTab: true shares storage within the same BrowserContext.
    p1Tab2 = await openPage(b1.debugPort, { newTab: true })
    await p1Tab2.send('Page.navigate', { url: `${origin}/ctx1-tab2` })
    await waitFor(() => p1Tab2.evaluate("document.getElementById('ok')?.textContent === 'ready'"), 'ctx1 tab2 loaded')
    assert.equal(await p1Tab2.evaluate("localStorage.getItem('ic_k249_secret')"), 'from-ctx-1', 'newTab shares localStorage in same BrowserContext')
    assert.match(await p1Tab2.evaluate('document.cookie'), /ic_k249_ck=ctx1/)
    await p1.send('Page.bringToFront')
    await waitFor(() => p1.evaluate("document.visibilityState === 'visible'"), 'p1 back to foreground')
    p1Tab2.close()
    p1Tab2 = null

    // Page-level Target.createTarget without explicit browserContextId auto-injects lease context (triggers hidden).
    const { targetId: bgTarget } = await p1.send('Target.createTarget', { url: 'about:blank' })
    try {
      await waitFor(() => p1.evaluate("document.visibilityState === 'hidden'"), 4_000, 'same-context Target.createTarget hides page1')
      await p1.send('Page.bringToFront')
      await waitFor(() => p1.evaluate("document.visibilityState === 'visible'"), 4_000, 'Page.bringToFront restores page1')
    } finally {
      await p1.send('Target.closeTarget', { targetId: bgTarget }).catch(() => {})
    }

    // Second simultaneous client in the same test gets a separate BrowserContext on the same Chromium process.
    b2 = await launchChromium({ binary, userDataDir: join(root, 'chrome-2') })
    assert.equal(b2.shared, true)
    assert.equal(b2.proc.pid, b1.proc.pid, 'second client reuses the same shared Chromium')
    assert.notEqual(b2.browserContextId, b1.browserContextId, 'second client gets its own BrowserContext')
    // One Chromium, one port: it no longer says which of the two is meant, only the browser itself does (#395).
    assert.equal(b2.debugPort, b1.debugPort)
    await assert.rejects(openPage(b1.debugPort), /2 browsers of this process share that port/)
    p2 = await openPage(b2)
    await p2.send('Page.navigate', { url: `${origin}/ctx2` })
    await waitFor(() => p2.evaluate("document.getElementById('ok')?.textContent === 'ready'"), 'ctx2 loaded')
    assert.equal(await p2.evaluate("localStorage.getItem('ic_k249_secret')"), null, 'simultaneous BrowserContext has isolated localStorage')
    assert.equal(await p2.evaluate('document.cookie'), '', 'simultaneous BrowserContext has isolated cookies')
    assert.equal(await p1.evaluate("document.visibilityState"), 'visible', 'separate BrowserContexts stay visible simultaneously')
    assert.equal(await p2.evaluate("document.visibilityState"), 'visible')

    // Stopping leases disposes their BrowserContexts without killing the shared browser.
    p1.close(); p1 = null
    p2.close(); p2 = null
    await Promise.all([stop(b1.proc), stop(b2.proc)])
    await assert.rejects(openPage(b1.debugPort), /has been stopped/, 'the port alone must not lead to the context all tests share')
    await assert.rejects(openPage(b1), /has been stopped/)
    const remaining = await listBrowserContexts(b1.debugPort)
    assert.equal(remaining.includes(b1.browserContextId), false, 'b1 BrowserContext disposed on stop()')
    assert.equal(remaining.includes(b2.browserContextId), false, 'b2 BrowserContext disposed on stop()')
  } finally {
    unwatch()
    p1Tab2?.close()
    p1?.close()
    p2?.close()
    await Promise.all([stop(b1?.proc), stop(b2?.proc)])
    rmSync(root, { recursive: true, force: true })
  }
})

renderTest('#249 shared BrowserContext: subsequent renderTest reuses Chromium PID with zero state leakage and auto-disposes forgotten leases', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: 60_000,
}, async signal => {
  const origin = await ensureTestOrigin()
  const root = makeTempRoot('ic-k249-ctx2-')
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    assert.equal(browser.shared, true)
    const slotKey = browser.slot ?? 0
    const prevSlot = observedBySlot.get(slotKey)
    if (prevSlot) {
      assert.equal(browser.proc.pid, prevSlot.pid, 'subsequent renderTest on same slot reuses same shared Chromium PID')
    }
    observedBySlot.set(slotKey, { pid: browser.proc.pid, port: browser.debugPort })
    observedAllPids.add(browser.proc.pid)
    assert.notEqual(browser.browserContextId, observedCtx1)
    page = await openPage(browser.debugPort)
    await page.send('Page.navigate', { url: `${origin}/next` })
    await waitFor(() => page.evaluate("document.getElementById('ok')?.textContent === 'ready'"), 'next ctx loaded')
    assert.equal(await page.evaluate("localStorage.getItem('ic_k249_secret')"), null, 'no localStorage leak from prior renderTest')
    assert.equal(await page.evaluate('document.cookie'), '', 'no cookie leak from prior renderTest')
    // Deliberately skip stop(browser.proc) to verify renderTest finally disposes the lease before releasing the lock.
    leakedCtx = browser.browserContextId
    leakedPort = browser.debugPort
    page.close()
    page = null
  } finally {
    unwatch()
    rmSync(root, { recursive: true, force: true })
  }
})

// 仅读上一个用例的 CDP 上下文列表。直接检查，不能让下一次拿锁或创建租约时的孤儿清扫掩盖泄漏。
test('#249 shared BrowserContext: forgotten lease from prior renderTest is already disposed before next test starts', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: 60_000,
}, async () => {
  assert.ok(leakedPort && leakedCtx, 'prior test recorded shared port and leaked context id')
  const remaining = await listBrowserContexts(leakedPort)
  assert.equal(remaining.includes(leakedCtx), false, 'renderTest finally disposed the forgotten BrowserContext before releasing lock')
})

renderTest('#249 isolatedBrowser: renderTest option forces cold dedicated Chromium without disturbing shared instance', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: 60_000,
  isolatedBrowser: true,
}, async signal => {
  const root = makeTempRoot('ic-k249-iso-rt-')
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    assert.equal(browser.shared, false)
    assert.equal(observedAllPids.has(browser.proc.pid), false, 'isolatedBrowser must launch a distinct Chromium process')
    page = await openPage(browser.debugPort)
    assert.ok((await page.send('Browser.getVersion')).product)
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    rmSync(root, { recursive: true, force: true })
  }
})

renderTest('#249 isolatedBrowser: launchChromium option, extraArgs and IC_RENDER_ISOLATED_BROWSER=1 fall back to cold launch', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: 60_000,
}, async signal => {
  const root = makeTempRoot('ic-k249-iso-call-')
  const prevEnv = process.env.IC_RENDER_ISOLATED_BROWSER
  let b0, b1, b2, b3, b4
  const unwatch = killOnAbort(signal, () => [b0?.proc, b1?.proc, b2?.proc, b3?.proc, b4?.proc])
  try {
    b0 = await launchChromium({ binary, userDataDir: join(root, 'c0') })
    assert.equal(b0.shared, true)
    const slotSharedPid = b0.proc.pid
    await stop(b0.proc); b0 = null

    b1 = await launchChromium({ binary, userDataDir: join(root, 'c1'), isolatedBrowser: true })
    assert.equal(b1.shared, false)
    assert.notEqual(b1.proc.pid, slotSharedPid)
    await stop(b1.proc); b1 = null

    b2 = await launchChromium({
      binary,
      userDataDir: join(root, 'c2'),
      extraArgs: ['--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2'],
    })
    assert.equal(b2.shared, false)
    assert.notEqual(b2.proc.pid, slotSharedPid)
    await stop(b2.proc); b2 = null

    process.env.IC_RENDER_ISOLATED_BROWSER = '1'
    b3 = await launchChromium({ binary, userDataDir: join(root, 'c3') })
    assert.equal(b3.shared, false)
    assert.notEqual(b3.proc.pid, slotSharedPid)
    await stop(b3.proc); b3 = null

    if (prevEnv === undefined) delete process.env.IC_RENDER_ISOLATED_BROWSER
    else process.env.IC_RENDER_ISOLATED_BROWSER = prevEnv

    // Shared Chromium remained intact throughout isolated launches.
    b4 = await launchChromium({ binary, userDataDir: join(root, 'c4') })
    assert.equal(b4.shared, true)
    assert.equal(b4.proc.pid, slotSharedPid, 'shared Chromium stays warm and reusable after isolated launches')
  } finally {
    if (prevEnv === undefined) delete process.env.IC_RENDER_ISOLATED_BROWSER
    else process.env.IC_RENDER_ISOLATED_BROWSER = prevEnv
    unwatch()
    await Promise.all([stop(b0?.proc), stop(b1?.proc), stop(b2?.proc), stop(b3?.proc), stop(b4?.proc)])
    rmSync(root, { recursive: true, force: true })
  }
})
