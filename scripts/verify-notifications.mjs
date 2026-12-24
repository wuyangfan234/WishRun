// Run from the repository root after building web/dist. All traffic stays on loopback.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findChromium, freePorts, launchChromium, openPage, rpc, sleep, startKernel, stop, waitFor } from '../test/helpers/real-render.mjs'
import { startWebhookReceiver } from '../test/helpers/webhook-receiver.mjs'

const binary = findChromium()
assert.ok(binary, 'Set INFINITE_CODE_CHROMIUM to the Chromium executable')
// VERIFY_NOTIFICATIONS_OUT lets a card verify into a scratch directory without touching evidence/.
const out = process.env.VERIFY_NOTIFICATIONS_OUT || 'evidence/k38-webhook-notify'
mkdirSync(out, { recursive: true })
const root = mkdtempSync(join(tmpdir(), 'ic-push-ui-'))
process.env.INFINITE_CODE_HOME = root
process.env.INFINITE_CODE_HOST = '127.0.0.1'
// Loopback stand-in for sctapi.ftqq.com; the kernel child inherits INFINITE_CODE_SERVERCHAN_BASE.
const sendKey = 'SCT' + '000000fakekey'
const { hits: requests, ...receiver } = await startWebhookReceiver({
  path: `/${sendKey}.send`,
  respond: res => res.end(JSON.stringify({ code: 0, message: '', data: { pushid: '1', readkey: 'r' } })),
})
process.env.INFINITE_CODE_SERVERCHAN_BASE = receiver.url
const [port, mcpPort] = await freePorts(2)
const { proc, base } = startKernel({ repo: process.cwd(), root, port, mcpPort })
let browser, page
try {
  await waitFor(() => rpc(base, 'save-settings', { onboardingCompleted: true }), 15000, 'kernel')
  browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
  page = await openPage(browser.debugPort)
  const { evaluate, send } = page
  await send('Page.enable')
  const wait = expr => waitFor(() => evaluate(expr), 10000, expr)
  const click = async id => {
    const selector = `document.querySelector('[data-testid="${id}"]')`
    await wait(`!!${selector} && !${selector}.disabled`)
    await evaluate(`${selector}.click()`)
  }
  const results = []
  for (const [locale, width, theme] of [['zh', 1440, 'light'], ['en', 390, 'dark'], ['en', 1440, 'light'], ['zh', 390, 'light']]) {
    const height = width === 390 ? 844 : 1000
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width === 390 })
    if (results.length) await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}')`)
    await send('Page.navigate', { url: base + '/?theme=' + theme + '&width=' + width })
    const label = locale === 'zh' ? '设置' : 'Settings'
    const nav = `document.querySelector('.ic-rail-btn[aria-label="${label}"]')`
    await wait(`location.search.endsWith('width=${width}') && !!${nav} && document.documentElement.lang.startsWith('${locale}')`)
    await evaluate(`${nav}.click()`)
    await click('settings-tab-notifications')
    await wait(`!!document.querySelector('[data-testid="push-settings"]')`)
    await sleep(300)
    const metrics = await evaluate(`(() => {
      const panel = document.querySelector('.ic-push-form')
      const switches = Array.from(panel.querySelectorAll('[role=switch]'))
      const overflow = [document.documentElement, ...document.querySelectorAll('.ic-settings-inner, .ic-settings-tabs, .ic-push-form, .ic-push-form *')]
        .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1 && el.tagName !== 'INPUT')
        .map(el => [el.tagName, el.className, el.scrollWidth, el.clientWidth])
      return { width: window.innerWidth, height: window.innerHeight, lang: document.documentElement.lang,
        status: panel.querySelector('[role=status]').innerText, switches: switches.length,
        checked: switches.filter(el => el.getAttribute('aria-checked') === 'true').length, overflow }
    })()`)
    console.log(JSON.stringify(metrics))
    const file = `${locale}-${width}.png`
    writeFileSync(join(out, file), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'))
    assert.equal(metrics.width, width)
    assert.equal(metrics.switches, 9)
    assert.equal(metrics.status.trim(), results.length ? (locale === 'zh' ? '已启用' : 'Enabled') : '未启用')
    assert.equal(metrics.checked, results.length ? 2 : 0)
    assert.deepEqual(metrics.overflow, [])
    if (width === 390) {
      await evaluate(`document.querySelector('[data-testid="push-channel-serverchan"]').scrollIntoView({ block: 'center' })`)
      await sleep(250)
      metrics.channels = locale + '-390-channels.png'
      writeFileSync(join(out, metrics.channels), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'))
    }
    if (results.length && width === 390) {
      await evaluate(`document.querySelector('[data-testid="push-history"]').scrollIntoView({ block: 'end' })`)
      await sleep(250)
      metrics.history = locale + '-390-history.png'
      writeFileSync(join(out, metrics.history), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'))
    }
    results.push({ file, ...metrics })
    if (results.length === 1) {
      await click('push-deploy_pending')
      await click('push-serverchan')
      await evaluate(`(() => {
        const el = document.querySelector('[data-testid="push-key-serverchan"]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '${sendKey}')
        el.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await click('push-save')
      await wait(`!document.querySelector('[data-testid="push-save"]')`)
      assert.equal(requests.length, 0)
      assert.equal(await evaluate(`document.querySelector('[data-testid="push-key-serverchan"]').value`), 'SCT****')
      assert.equal(await evaluate(`document.querySelector('[data-testid="push-serverchan-signup"]').getAttribute('href')`), 'https://sct.ftqq.com/r/1000083')
      await click('push-test-serverchan')
      await wait(`document.querySelector('[data-testid="push-history"]').innerText.includes('200')`)
      assert.deepEqual(requests.map(r => [r.url, r.body.title]), [['/' + sendKey + '.send', '测试通知 · WishRun']])
    }
  }

  const { project } = (await rpc(base, 'add-project', { name: 'Preview', requireHumanForDeploy: true })).result
  const { todo } = (await rpc(base, 'create-todo', { title: 'Verify board link', projectId: project.id, kind: 'deploy' })).result
  await waitFor(() => requests.length === 2, 5000, 'deploy_pending')
  const link = /\[打开看板\]\(([^)]+)\)/.exec(requests[1].body.desp)?.[1]
  assert.equal(link, base + '/?todo=' + todo.id)
  await send('Page.navigate', { url: link })
  await wait(`document.querySelector('.ic-drawer')?.innerText.includes('Verify board link')`)
  const report = { results, requests: requests.map(r => r.body.title), openedCard: link.endsWith(todo.id) }
  console.log(JSON.stringify(report))
  writeFileSync(join(out, 'render.json'), JSON.stringify(report, null, 2) + '\n')
} finally {
  page?.close()
  await stop(browser?.proc)
  await stop(proc)
  receiver.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
