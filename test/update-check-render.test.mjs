// @tier render @area ops
// Real settings/RPC round-trip while the manual GitHub response is held back.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { VERSION } from '../src/shared/version.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { fetchUpdateCheck } from '../frontend/src/lib/api.js'
import { waitUntil } from './helpers/deterministic.mjs'
import { closePageServer } from './helpers/render-matrix.mjs'
import { makeTempRoot, tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const [major, minor, patch] = VERSION.split('.')
const newerTag = `v${major}.${minor}.${Number.parseInt(patch, 10) + 1}`
const newBadge = '新版本 ' + newerTag
const releaseUrl = 'https://github.com/wuyangfan234/WishRun/releases/tag/' + newerTag

async function shot(page, name) {
  const dir = process.env.K108_SHOTS
  if (!dir) return
  await waitFor(() => page.evaluate('!document.querySelector(".ic-toast")'), 'AUTO notification cleared')
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name + '.png'), Buffer.from(data, 'base64'))
}

test('#108 update status only accepts a positive safe settings revision from the header', async t => {
  let headers
  t.mock.method(globalThis, 'fetch', () => Response.json({ ok: true }, { headers }))
  for (const [raw, expected] of [[null, null], ['invalid', null], ['0', null], ['9007199254740992', null], ['123', 123]]) {
    headers = raw === null ? {} : { 'X-Settings-Updated-At': raw }
    assert.deepEqual(await fetchUpdateCheck(false), { ok: true, settingsUpdatedAt: expected }, String(raw))
  }
})

renderTest('#108 saving new-topic AUTO during manual refresh preserves the result and both release links',
  { skip: binary ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 60000 },
  async signal => {
    const root = makeTempRoot('ic-update-render-')
    const response = Promise.withResolvers()
    let requests = 0
    const core = createCoreEngine({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'),
      updateFetch: async () => ++requests === 1 ? Response.json({ tag_name: VERSION }) : response.promise,
    })
    const server = createStandaloneServer({ core })
    let browser, page
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      await core.dispatchRpc('save-settings', { onboardingCompleted: true, newTopicAutopilotDefault: true })
      await core.updateChecker.checkNow()
      const { port } = await server.listen(0)
      browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)
      const element = id => `document.querySelector('[data-testid="${id}"]')`
      const click = id => page.evaluate(`${element(id)}.click()`)
      const text = id => page.evaluate(`${element(id)}?.innerText`)
      const attr = (id, name) => page.evaluate(`${element(id)}?.getAttribute('${name}')`)
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
      await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
      const settings = `document.querySelector('.ic-sb-foot button[aria-label="设置"]')`
      await waitFor(() => page.evaluate(`!!${settings}`), 'settings')
      await page.evaluate(`${settings}.click()`)
      await waitFor(async () => await text('update-status') === '已是最新', 'current release')
      assert.equal(await text('sidebar-update'), undefined)
      await click('update-check-now')
      await waitFor(() => requests === 2, 'manual check started')
      await page.evaluate("window.dispatchEvent(new Event('focus'))")
      const auto = 'switch-new-topic-autopilot-default'
      assert.equal(await attr(auto, 'aria-checked'), 'true')
      await click(auto)
      await waitFor(async () => await attr(auto, 'aria-checked') === 'false' && await attr(auto, 'disabled') === null, 'AUTO save applied')
      assert.equal(core.db.getSettings().newTopicAutopilotDefault, false)
      assert.equal(await attr('update-check-now', 'aria-busy'), 'true')
      response.resolve(Response.json({ tag_name: newerTag, html_url: releaseUrl }))
      await waitFor(async () => await text('update-status') === '有新版本', 5000, 'manual result')
      assert.equal(await attr('update-check-now', 'aria-busy'), 'false')
      assert.equal(await text('sidebar-update'), newBadge)
      for (const id of ['sidebar-update', 'update-release']) {
        assert.equal(await attr(id, 'href'), releaseUrl)
        assert.equal(await attr(id, 'target'), '_blank')
        assert.equal(await attr(id, 'rel'), 'noopener noreferrer')
      }
      // #377 The kernel says how it can be updated in an answer of its own.
      await waitFor(async () => /git pull/.test(await text('settings-updates')), 'manual instructions')
      await shot(page, 'updated-zh')
      await click('locale-en')
      await waitFor(async () => await text('update-status') === 'Update available', 'English result')
      assert.equal(await text('sidebar-update'), 'New version ' + newerTag)
      await shot(page, 'updated-en')

      // A rolled-back kernel still serves useful status JSON, without a settings revision.
      await page.evaluate(`(() => {
        const send = window.fetch
        window.legacyReads = 0
        window.fetch = async (url, init) => {
          if (url !== '/api/update-check') return send(url, init)
          const read = ++window.legacyReads
          const response = await send(url, init)
          const headers = new Headers(response.headers)
          if (read === 1) headers.delete('X-Settings-Updated-At')
          else headers.set('X-Settings-Updated-At', 'invalid')
          const result = new Response(response.body, { headers })
          const json = result.json.bind(result)
          result.json = async () => {
            const data = await json()
            window.legacyParsed = read
            return data
          }
          return result
        }
      })()`)
      // 保留两段 5.5 秒防重试窗口。收到并解码真实响应后只推进当前页面的时钟。
      await page.send('Emulation.setVirtualTimePolicy', { policy: 'pause' })
      for (const [read, revision] of [[1, 'missing'], [2, 'invalid']]) {
        await page.evaluate("window.dispatchEvent(new Event('focus'))")
        await waitUntil(() => page.evaluate(`window.legacyParsed === ${read}`), { label: revision + ' revision GET', signal })
        const start = await page.evaluate('performance.now()')
        await page.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 5501 })
        await waitUntil(() => page.evaluate(`performance.now() >= ${start + 5500}`), { label: 'legacy retry window', signal })
        assert.equal(await page.evaluate('window.legacyReads'), read, revision + ' revision must not cause a GET loop')
      }
      await click('settings-open-diagnostics')
      await waitFor(() => text('settings-advanced-header'), 'advanced settings')
      assert.equal(await text('update-status'), 'Update available')
      assert.equal(await attr('update-release', 'href'), releaseUrl)
      assert.equal(await page.evaluate(`${element('update-check-now')}.disabled`), false)
      assert.match(await text('settings-updates'), /git pull/)
      await shot(page, 'diagnostics')
      await click('switch-update-check')
      // 虚拟钟在预算耗尽后会暂停，让关闭设置后的状态读取和界面提交也跑完。
      await waitUntil(() => page.evaluate('window.legacyParsed >= 3'), { label: 'status after opt-out', signal })
      await page.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 1000 })
      await waitFor(async () => await text('update-status') === 'Update checks are off', 'disabled')
      assert.equal(await text('sidebar-update'), undefined)
      assert.equal(await text('update-release'), undefined)
      assert.equal(await page.evaluate(`${element('update-check-now')}.disabled`), true)
      await click('btn-settings-back-from-advanced')
      await waitFor(() => text('settings-open-diagnostics'), 'back to general settings')
      assert.equal(await text('update-status'), 'Update checks are off')
      assert.equal(requests, 2)
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await server.close()
      await core.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

const toggle = 'document.querySelector("[data-testid=switch-update-check]")'
const click = page => page.evaluate(toggle + '.click()')
const checked = page => page.evaluate(toggle + '?.getAttribute("aria-checked")')
const ready = async (page, on) => await checked(page) === String(on) &&
  await page.evaluate(`!${toggle}.disabled && document.querySelector('[data-testid=update-check-now]').disabled === ${!on}`)
const badge = page => page.evaluate('document.querySelector("[data-testid=sidebar-update]")?.innerText')
const settings = `document.querySelector('.ic-sb-foot button[aria-label="设置"]')`
const trackActivation = page => page.evaluate(`(() => {
  window.activationCount = 0
  window.addEventListener('focus', () => window.activationCount++)
  document.addEventListener('visibilitychange', () => window.activationCount++)
})()`)
const status = page => page.evaluate('document.querySelector("[data-testid=update-status]")?.innerText')
const auto = 'document.querySelector("[data-testid=switch-new-topic-autopilot-default]")'

async function openClients(port, pages) {
  // A 必须先订阅，才能在延迟事件场景里只拦截 A 的流。
  for (const page of pages) {
    await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
    await waitFor(() => page.evaluate(`!!${settings}`), 'settings')
    await page.evaluate(`${settings}.click()`)
    await waitFor(() => ready(page, true), 'initial opt-in')
  }
}

renderTest('#108 two-client update and settings synchronization',
  { skip: binary ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 90_000 },
  async (signal, t) => {
    const { root, defer } = tempDir(t, 'ic-k320-update-browsers-')
    const browsers = []
    const pages = []
    const unwatch = killOnAbort(signal, () => browsers.map(b => b.proc))
    defer(async () => {
      unwatch()
      for (const page of pages) page.close()
      await Promise.all(browsers.map(b => stop(b.proc)))
    })
    for (const name of ['chrome-a', 'chrome-b']) {
      const browser = await launchChromium({ binary, userDataDir: join(root, name) })
      browsers.push(browser)
      const page = await openPage(browser) // both have the port of the Chromium they share
      pages.push(page)
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
    }

    await t.test('#108 two clients reconcile snapshots, focus, delayed first SSE subscription and a committed 400',
      child => reconcileSnapshots(child, pages, signal))
    for (const source of ['get-state', 'save-settings']) {
      await t.test(`#108 connected clients reconcile ${source} before delayed off/on SSE events`,
        child => reconcileEvents(child, pages, signal, source))
    }
  })

async function reconcileSnapshots(t, pages, signal) {
  const { root, defer } = tempDir(t, 'ic-k320-update-clients-')
  let requests = 0
  let latestTag = newerTag
  // First exercise missed events, then connect the real broadcast path used in main.mjs.
  let broadcast
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'),
    emitEvent: (type, data) => broadcast?.({ type, data }),
    updateFetch: async () => { requests++; return Response.json({ tag_name: latestTag }) },
  })
  const server = createStandaloneServer({ core })
  defer(() => core.dispose())
  defer(() => closePageServer(server, pages, signal))
  await core.dispatchRpc('save-settings', { onboardingCompleted: true })
  const { port } = await server.listen(0)
  await openClients(port, pages)
  const [a, b] = pages
  await click(b)
  await waitFor(() => ready(b, false), 'B disabled checks')
  assert.equal(core.db.getSettings().updateCheckEnabled, false)
  await a.evaluate("window.dispatchEvent(new Event('focus'))")
  await waitFor(() => ready(a, false), 'A saw B disable on focus')
  core.updateChecker.start()
  await click(a)
  await waitFor(() => core.db.getSettings().updateCheckEnabled, 'A saved opt-in')
  await waitFor(() => ready(a, true), 4000, 'A re-enabled despite unchanged settings snapshot')
  await b.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
  await waitFor(() => ready(b, true), 4000, 'B reconciled on visibility')
  await waitFor(async () => await badge(a) === newBadge, 22000, 'automatic release after opt-in')
  assert.equal(requests, 1)
  await shot(a, 'client-a')

  // A never refocuses here. Its unrelated settings save is the first confirmation of B's change.
  await click(b)
  await waitFor(() => ready(b, false), 'B opted out while A showed an update')
  await a.evaluate(auto + '.click()')
  await waitFor(() => a.evaluate(auto + '.ariaChecked === "false"'), 'A saved AUTO')
  await waitFor(() => ready(a, false), 3000, 'A applied the opt-out from the AUTO snapshot')
  assert.equal(await badge(a), undefined)

  // Fail exactly the first status GET after each successful save. Hold the retry to
  // prove that the save itself drove the controls, then release the real local GET.
  for (const on of [true, false]) {
    await a.evaluate(`(() => {
      const send = window.fetch
      window.readCount = 0
      window.fetch = async (url, init) => {
        if (url === '/api/update-check') {
          if (++window.readCount === 1) return Response.json({}, { status: 503 })
          window.fetch = send
          await new Promise(resolve => { window.resumeRead = resolve })
        }
        return send(url, init)
      }
    })()`)
    await click(a)
    await waitFor(() => a.evaluate('window.readCount >= 1'), 'single 503 on status GET')
    assert.equal(core.db.getSettings().updateCheckEnabled, on)
    await waitFor(() => ready(a, on), 2000, 'saved switch survived 503: ' + on)
    if (!on) assert.equal(await badge(a), undefined)
    await waitFor(() => a.evaluate('!!window.resumeRead'), 6000, 'local status retry: ' + on)
    assert.equal(await a.evaluate('document.querySelector("[data-testid=update-status]").innerText'),
      on ? '检查失败，请稍后重试' : '已关闭版本检查')
    await shot(a, on ? 'saved-on-503' : 'saved-off-503')
    await a.evaluate('window.resumeRead(); delete window.resumeRead')
    if (on) await waitFor(async () => await badge(a) === newBadge, 'badge after status retry')
    else assert.equal(await badge(a), undefined)
    assert.equal(requests, 1, 'local retries must never query GitHub')
  }

  // Deliver a stale save response after focus has already confirmed a newer setting.
  await a.evaluate(`(() => {
    const send = window.fetch
    window.fetch = async (url, init) => {
      if (url !== '/api/rpc/save-settings') return send(url, init)
      window.fetch = send
      const res = await send(url, init)
      await new Promise(resolve => { window.resumeSave = resolve })
      return res
    }
  })()`)
  await a.evaluate(auto + '.click()')
  await waitFor(() => a.evaluate('!!window.resumeSave'), 'held stale AUTO snapshot')
  await click(b)
  await waitFor(() => ready(b, true), 'B re-enabled')
  await a.evaluate("window.dispatchEvent(new Event('focus'))")
  await waitFor(async () => await badge(a) === newBadge, 'A confirmed newer opt-in')
  await a.evaluate('window.resumeSave()')
  await waitFor(() => a.evaluate(auto + '.ariaChecked === "true"'), 'late AUTO snapshot delivered')
  assert.equal(await ready(a, true), true)
  assert.equal(await badge(a), newBadge)

  broadcast = server.broadcast
  await trackActivation(a)
  assert.equal(await a.evaluate('document.visibilityState'), 'visible')
  await click(b)
  await waitFor(() => ready(b, false), 'B saved opt-out with SSE')
  await waitFor(() => ready(a, false), 4000, 'foreground A disabled through SSE')
  assert.equal(await badge(a), undefined)
  await shot(a, 'sse-off')
  await click(b)
  await waitFor(() => ready(b, true), 'B saved opt-in with SSE')
  await waitFor(() => ready(a, true), 4000, 'foreground A enabled through SSE')
  await waitFor(async () => await badge(a) === newBadge, 4000, 'foreground A restored badge through SSE')
  assert.equal(await a.evaluate('window.activationCount'), 0)
  assert.equal(requests, 1)
  await shot(a, 'sse-on')

  // Make the real RPC fail while building its response, after SQLite has already committed.
  await a.evaluate(`(() => {
    const send = window.fetch
    window.fetch = (url, init) => {
      if (url === '/api/rpc/save-settings') {
        const body = JSON.parse(init.body)
        init.body = JSON.stringify({ ...body, view: { todoCursor: 'invalid-cursor' } })
      }
      return send(url, init)
    }
  })()`)
  await click(a)
  await waitFor(() => a.evaluate(`window.__icRpcLog.some(r => r.name === 'save-settings' && r.status === 400)`), 'failed snapshot')
  await waitFor(() => ready(a, false), 4000, 'A respected the committed opt-out')
  await waitFor(() => ready(b, false), 4000, 'B received committed opt-out through SSE despite 400')
  assert.equal(await badge(b), undefined)
  assert.equal(await badge(a), undefined)
  assert.equal(core.db.getSettings().updateCheckEnabled, false)
  assert.equal(requests, 1)

  // Hold only the first real EventSource request of each new page. The initial
  // GET and snapshot complete before B saves, so A misses the live event.
  const [serve] = server.server.listeners('request')
  let hold
  server.server.off('request', serve).on('request', (req, res) => {
    const run = () => serve.call(server.server, req, res)
    if (!hold || req.url !== '/api/messages') return run()
    hold(run, () => res.end())
    hold = null
  })
  const delaySubscription = async () => {
    let subscribe, disconnect
    hold = (run, end) => { subscribe = run; disconnect = end }
    await a.send('Page.reload')
    await waitFor(() => subscribe && a.evaluate(`!!${settings}`), 'first SSE subscription held')
    await a.evaluate(`${settings}.click()`)
    return { subscribe, disconnect }
  }
  for (const on of [true, false]) {
    const { subscribe } = await delaySubscription()
    await waitFor(async () => await ready(a, !on) &&
      (await a.evaluate('document.querySelector("[data-testid=settings-updates]").innerText')).includes(newerTag),
      'A loaded the previous status before subscribing')
    await trackActivation(a)
    await click(b)
    await waitFor(() => ready(b, on), 'B saved while A was not subscribed: ' + on)
    assert.equal(await ready(a, !on), true)
    subscribe()
    await waitFor(async () => await ready(a, on) && await badge(a) === (on ? newBadge : undefined),
      5500, 'first SSE connection reconciled the missed switch: ' + on)
    assert.equal(await a.evaluate('window.activationCount'), 0)
    assert.equal(requests, 1)
    await shot(a, on ? 'first-sse-on' : 'first-sse-off')
  }

  // Seed a cold automatic result in this temporary data directory. The switch
  // will be on both before and after the gap, but the release will have changed.
  rmSync(join(root, 'data', 'update-check.json'))
  latestTag = VERSION
  await click(b)
  await waitFor(() => ready(b, true), 'B enabled before the missed release')
  await core.updateChecker.checkNow()
  await b.evaluate("window.dispatchEvent(new Event('focus'))")
  await waitFor(async () => await status(b) === '已是最新', 'B current before its manual check')
  const { subscribe, disconnect } = await delaySubscription()
  await waitFor(async () => await status(a) === '已是最新', 'A current before first subscription')
  await trackActivation(a)
  latestTag = newerTag
  await b.evaluate('document.querySelector("[data-testid=update-check-now]").click()')
  await waitFor(async () => await badge(b) === newBadge, 'B discovered a new release manually')
  for (const on of [false, true]) {
    await click(b)
    await waitFor(() => ready(b, on), 'B toggled during the subscription gap: ' + on)
  }
  await waitFor(async () => await badge(b) === newBadge, 'B restored the new release')
  assert.equal(await status(a), '已是最新')
  assert.equal(await badge(a), undefined)
  await shot(a, 'before-subscription')
  subscribe()
  await waitFor(async () => await status(a) === '有新版本' && await badge(a) === newBadge,
    5500, 'A read the missed release with unchanged opt-in')
  await shot(a, 'after-subscription')

  await a.evaluate(`(() => {
    const send = window.fetch
    window.reconnectReads = 0
    window.fetch = (url, init) => {
      if (url === '/api/update-check') window.reconnectReads++
      return send(url, init)
    }
  })()`)
  disconnect()
  await waitFor(() => a.evaluate('window.reconnectReads > 0'), 5500, 'SSE reconnect read local release details')
  assert.equal(await a.evaluate('window.activationCount'), 0)
  assert.equal(requests, 3, 'only the two automatic checks and the manual check on B may query GitHub')
}

async function reconcileEvents(t, pages, signal, source) {
  const { root, defer } = tempDir(t, 'ic-k320-update-order-')
  let requests = 0
  let server
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'),
    emitEvent: (type, data) => server?.broadcast({ type, data }),
    updateFetch: async () => Response.json({ tag_name: ++requests === 1 ? VERSION : newerTag }),
  })
  server = createStandaloneServer({ core })
  defer(() => core.dispose())
  defer(() => closePageServer(server, pages, signal))
  await core.dispatchRpc('save-settings', { onboardingCompleted: true, newTopicAutopilotDefault: true })
  await core.updateChecker.checkNow()
  const streams = []
  server.server.prependListener('request', (req, res) => {
    if (req.url === '/api/messages') streams.push(res)
  })
  const { port } = await server.listen(0)
  await openClients(port, pages)
  const [a, b] = pages
  await waitFor(async () => streams.length === 2 && await status(a) === '已是最新' && await status(b) === '已是最新',
    'both clients subscribed with the current release')
  await trackActivation(a)
  assert.equal(await a.evaluate('document.visibilityState'), 'visible')

  // Delay only A's settings frames. Both EventSources and all RPCs remain live.
  const delayed = []
  const send = streams[0].write.bind(streams[0])
  streams[0].write = (line, ...args) => {
    if (!line.includes('core.settings.updated')) return send(line, ...args)
    delayed.push(line)
    return true
  }
  await b.evaluate('document.querySelector("[data-testid=update-check-now]").click()')
  await waitFor(async () => await badge(b) === newBadge, 'B found the newer release')
  // Use the unrelated AUTO switch as a visible marker that A applied the snapshot.
  if (source === 'get-state') await core.dispatchRpc('save-settings', { newTopicAutopilotDefault: false })
  for (const on of [false, true]) {
    await click(b)
    await waitFor(() => ready(b, on), 'B committed the switch: ' + on)
  }
  const events = delayed.map(line => JSON.parse(line.slice('data: '.length)).data)
  assert.deepEqual(events.map(event => event.updateCheckEnabled), [false, true])
  assert.equal(events[1].updatedAt, core.db.getSettings().updatedAt)
  assert.equal(await status(a), '已是最新')
  assert.equal(await badge(a), undefined)
  assert.equal(await a.evaluate(auto + '.ariaChecked'), 'true')
  await shot(a, source + '-before')
  if (source === 'get-state') server.broadcast({ type: 'core.topic.updated' })
  else await a.evaluate(auto + '.click()')
  await waitFor(() => a.evaluate(auto + '.ariaChecked === "false"'), 'A applied ' + source + ' before both events')
  for (const line of delayed) send(line)
  await waitFor(async () => await ready(a, true) && await status(a) === '有新版本' && await badge(a) === newBadge,
    5500, 'A reconciled release details after ' + source + ' won the race')
  assert.ok((await a.evaluate('document.querySelector("[data-testid=settings-updates]").innerText')).includes(newerTag))
  assert.equal(await a.evaluate('window.activationCount'), 0)
  assert.equal(streams.length, 2, 'neither client reconnected')
  assert.equal(requests, 2, 'only the initial check and manual refresh on B can query GitHub')
  await shot(a, source + '-after')
}
