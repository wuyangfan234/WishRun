// @tier render @area shell
// IC_TOPBAR_EVIDENCE=1 node --test test/mobile-topbar.test.mjs regenerates the screenshots and measurements.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const binary = findChromium()
const evidence = process.env.IC_TOPBAR_EVIDENCE === '1' && evidenceOut('mobile-topbar')

test('#40 / #372 顶栏的活动徽标只属于桌面：手机不显示为数字角标，不再有任何断点折叠文字', () => {
  const css = readFileSync(join(repo, 'frontend/src/styles/app.css'), 'utf8')
  const media = [...css.matchAll(/@media\s*\(max-width:\s*(\d+)px\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)]
  const collapse = /\.ic-activity-label\s*\{[^}]*display:\s*none/
  assert.deepEqual(media.filter(m => collapse.test(m[2])).map(m => Number(m[1])), [])
  const app = readFileSync(join(repo, 'frontend/src/App.jsx'), 'utf8')
  for (const list of ['activeBuilds', 'activeReviews']) assert.match(app, new RegExp(`\\{!isMobile && state\\?\\.${list}\\?\\.length > 0 && \\(\\s*<span className="ic-badge`))
  assert.match(css, /\.ic-topbar-right\s*\{[^}]*min-width:\s*0/)
  assert.match(css, /\.ic-topbar-right > \.ic-badge\s*\{[^}]*flex:\s*none/)
})

// Feed only the two activity arrays to the real React app. No jobs run on the isolated --no-engine kernel.
function activityFixture() {
  const [builds, reviews] = new URLSearchParams(location.search).get('counts').split(',').map(Number)
  const fetch = window.fetch
  window.fetch = async (...args) => {
    const res = await fetch(...args)
    if (args[0] !== '/api/rpc/get-state' || !res.ok) return res
    const data = await res.json()
    data.result.activeBuilds = Array.from({ length: builds }, (_, i) => 'build-' + i)
    data.result.activeReviews = Array.from({ length: reviews }, (_, i) => 'review-' + i)
    return Response.json(data)
  }
}

async function measure() {
  await document.fonts.ready
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  // On a desktop-to-phone resize the sidebar slides offscreen across the top bar.
  await Promise.allSettled(document.querySelector('.ic-sidebar').getAnimations().map(a => a.finished))
  const bar = document.querySelector('.ic-topbar')
  // Phones name the page instead of the product. Running work is no number there: a tap could settle nothing (#423).
  const brand = bar.querySelector('.ic-topbar-brand, .ic-phone-head')
  const tab = document.querySelector('[data-testid=mobile-tab-agents]')
  const brandRight = brand.getBoundingClientRect().right
  const group = bar.querySelector('.ic-topbar-right')
  const rightLeft = group.getBoundingClientRect().left
  const elements = [...group.querySelectorAll(':scope > .ic-badge')]
  const badges = elements.map(el => {
    const rect = el.getBoundingClientRect()
    return {
      text: el.innerText.trim(), title: el.title, aria: el.getAttribute('aria-label'),
      label: el.querySelector('.ic-activity-label').getClientRects().length > 0,
      gap: parseFloat(getComputedStyle(el).columnGap),
      hit: el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
    }
  })
  const overflow = [bar, group, ...elements].some(el => el.scrollWidth > el.clientWidth)
  return { width: innerWidth, locale: document.documentElement.lang.split('-')[0], brandRight, rightLeft,
    logoWidth: brand.querySelector('svg').getBoundingClientRect().width, overlap: brandRight > rightLeft, overflow, badges,
    tab: tab && { badges: document.querySelectorAll('.ic-tabbar-badge').length, aria: tab.getAttribute('aria-label'),
      overflow: document.documentElement.scrollWidth > innerWidth } }
}

renderTest('#40 中英文顶栏保留完整语义，单、双徽标及两位数不挤占品牌区', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 60000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-topbar-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    await rpc(kernel.base, 'save-settings', { onboardingCompleted: true })
    await rpc(kernel.base, 'create-topic', { title: 'Topbar fixture topic' })
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + activityFixture + ')()' })
    const report = { browser: (await send('Browser.getVersion')).product, deviceScaleFactor: 2,
      fixture: 'main.mjs --no-engine，浏览器端仅为 get-state 的 activeBuilds / activeReviews 提供布局测试数据。边界单位为 CSS px。', checks: [] }
    const phones = [320, 390, 430, 586, 768]
    for (const [builds, reviews] of [[2, 1], [12, 12], [12, 0], [0, 12]]) {
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 844, deviceScaleFactor: 2, mobile: false })
      await send('Page.navigate', { url: kernel.base + '/?theme=light&counts=' + builds + ',' + reviews })
      await waitFor(() => evaluate(`location.search.endsWith('counts=${builds},${reviews}') &&
        !!document.querySelector('.ic-shell[data-ic-ready="true"] .ic-activity-label')`), 'activity badges')
      for (const [locale, messages] of Object.entries({ zh, en })) {
        if (!await evaluate(`document.documentElement.lang.startsWith('${locale}')`)) {
          // The switch is in the top bar on the desktop, in 「更多」 on a phone (#423).
          await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 844, deviceScaleFactor: 2, mobile: false })
          await waitFor(() => evaluate("!!document.querySelector('.ic-locale-toggle')"), 'desktop bar')
          await evaluate("document.querySelector('.ic-locale-toggle').click()")
        }
        for (const width of [...phones, 860, 861, 1280]) {
          const mobile = width <= 860
          await send('Emulation.setDeviceMetricsOverride', { width, height: width === 586 ? 1374 : 844, deviceScaleFactor: 2, mobile })
          const row = await evaluate('(' + measure + ')()')
          const where = JSON.stringify(row)
          assert.equal(row.width, width, where)
          assert.equal(row.locale, locale, where)
          assert.ok(row.logoWidth > 0 && !row.overlap && !row.overflow, where)
          assert.deepEqual(row.tab, mobile ? {
            badges: 0, overflow: false, aria: messages['nav.agents'],
          } : null, where)
          const expected = mobile ? [] : [['phase.building', builds], ['phase.reviewing', reviews]].filter(([, n]) => n)
          assert.equal(row.badges.length, expected.length, where)
          expected.forEach(([key, n], i) => {
            const badge = row.badges[i]
            const name = messages[key] + ' ' + n
            assert.equal(badge.title, name, where)
            assert.equal(badge.aria, name, where)
            assert.equal(badge.label, true, where)
            assert.ok(badge.hit && badge.gap > 0, where)
            assert.equal(badge.text.replace(/\s/g, ''), messages[key].replace(/\s/g, '') + n, where)
          })
          if (evidence && builds === 2 && phones.includes(width)) {
            mkdirSync(evidence, { recursive: true })
            row.file = width + '-' + locale + '.png'
            const { data } = await send('Page.captureScreenshot', { format: 'png' })
            writeFileSync(join(evidence, row.file), Buffer.from(data, 'base64'))
          }
          if (!row.file) delete row.badges
          report.checks.push({ builds, reviews, ...row })
        }
      }
    }
    if (evidence) writeFileSync(join(evidence, 'render-report.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
