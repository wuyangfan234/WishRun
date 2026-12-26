// @tier render @area projects shell
// #146 Phone top bar on one row (language / theme / sign-out are in the 「更多」 sheet, #423) and the setup guide: hidden everywhere
// once onboarding is complete and reopened only from 设置 → 通用. Opening / closing it by hand does not write
// onboardingCompleted; finishing the wizard still saves onboardingCompleted: true.
// IC_K146_EVIDENCE=1 node --test test/k146-topbar-onboarding.test.mjs regenerates the screenshots and report.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const binary = findChromium()
const evidence = process.env.IC_K146_EVIDENCE === '1' && evidenceOut('k146-topbar-onboarding')
const messages = { zh, en }
// Evidence runs keep the temp root out of the home directory: the guide prints the SQLite path on step 1.
// #150: registered (makeTempRoot), so a killed run leaves a root the hygiene sweep reclaims.
const tempRoot = prefix => makeTempRoot(prefix, { base: evidence && process.platform !== 'win32' ? '/tmp' : tmpdir() })

test('#146 contract: no top-bar quick-start button, guide gated on onboardingCompleted, reopen lives in settings', () => {
  const app = readFileSync(join(repo, 'frontend/src/App.jsx'), 'utf8')
  const settings = readFileSync(join(repo, 'frontend/src/components/SettingsView.jsx'), 'utf8')
  const css = readFileSync(join(repo, 'frontend/src/styles/app.css'), 'utf8')
  assert.doesNotMatch(app, /\bCompass\b/, 'the top bar no longer renders the quick-start compass')
  assert.doesNotMatch(app, /app\.quickStart|app\.showOrHideQuickStart/)
  assert.equal(zh['app.quickStart'], undefined)
  assert.equal(en['app.showOrHideQuickStart'], undefined)
  assert.match(app, /const autoShowOnboarding = Boolean\(state && state\.settings && onboardingCompleted === false\)/)
  assert.match(app, /onOpenOnboarding=\{openOnboardingGuide\}/)
  assert.match(settings, /data-testid="settings-reopen-onboarding"/)
  assert.match(settings, /onClick=\{\(\) => onOpenOnboarding\?\.\(\)\}/)
  // The phone action group never wraps; the old <=389px two-row stacking rule is gone.
  const phone = [...css.matchAll(/@media\s*\(max-width:\s*(\d+)px\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)]
  const wraps = phone.filter(m => /\.ic-topbar-right\s*\{[^}]*flex-wrap:\s*wrap/.test(m[2]))
  assert.deepEqual(wraps.map(m => m[1]), [])
  assert.ok(phone.some(m => m[1] === '860' && /\.ic-topbar-right\s*\{[^}]*flex-wrap:\s*nowrap/.test(m[2])))
  assert.doesNotMatch(css, /grid-template-rows:\s*auto auto;\s*row-gap:\s*2px/)
})

// Layout fixture only: a signed-in session, activity counts and cards waiting on the user, so the action group is
// as crowded as it gets. The kernel is a real --no-engine instance; nothing runs.
function crowdedFixture() {
  const q = new URLSearchParams(location.search)
  if (!q.has('counts')) return
  const [builds, reviews, waiting] = q.get('counts').split(',').map(Number)
  const signedIn = q.get('auth') === '1'
  const fetch0 = window.fetch
  window.fetch = async (...args) => {
    const url = String(args[0])
    if (signedIn && url.startsWith('/api/auth/state')) {
      return Response.json({ enabled: true, authenticated: true, username: 'demo', hasPassword: true, sessionDays: 30 })
    }
    const res = await fetch0(...args)
    if (url === '/api/rpc/list-cards' && res.ok && waiting && JSON.parse(args[1].body).input.kinds) {
      const data = await res.json()
      data.result.cards = Array.from({ length: waiting }, (_, i) => ({ id: 'card-w' + i, kind: 'decision', status: 'open', title: 'q' + i, questions: [], createdAt: i + 1 }))
      return Response.json(data)
    }
    if (url !== '/api/rpc/get-state' || !res.ok) return res
    const data = await res.json()
    data.result.activeBuilds = Array.from({ length: builds }, (_, i) => 'build-' + i)
    data.result.activeReviews = Array.from({ length: reviews }, (_, i) => 'review-' + i)
    return Response.json(data)
  }
}

async function measureTopbar() {
  await document.fonts.ready
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  await Promise.allSettled(document.querySelector('.ic-sidebar').getAnimations().map(a => a.finished))
  const visible = el => Boolean(el) && el.getClientRects().length > 0
  const box = el => {
    const r = el.getBoundingClientRect()
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height, cy: r.top + r.height / 2 }
  }
  const bar = document.querySelector('.ic-topbar')
  const right = bar.querySelector('.ic-topbar-right')
  const flatten = el => (getComputedStyle(el).display === 'contents' ? [...el.children].flatMap(flatten) : [el])
  const name = el => el.dataset.testid || el.querySelector('[data-testid]')?.dataset.testid
    || (el.classList.contains('ic-badge') ? 'badge' : String(el.className))
  // #372 A phone shows one block there (page name over project); its two lines share the bar's centre line together.
  const phoneHead = bar.querySelector('.ic-phone-head')
  const identity = (phoneHead ? [['head', '.ic-phone-head']] : [['logo', '.ic-topbar-brand svg'], ['sse', '.ic-sse-dot']])
    .map(([id, sel]) => [id, bar.querySelector(sel)]).filter(([, el]) => visible(el)).map(([id, el]) => ({ id, ...box(el) }))
  const actions = [...right.children].flatMap(flatten).filter(visible).map(el => {
    const button = el.matches('button') ? el : el.querySelector(':scope > button')
    const hit = button ? getComputedStyle(button, '::after') : null
    const b = box(el)
    const probe = document.elementFromPoint(b.left + b.w / 2, b.cy)
    return {
      id: name(el), ...b,
      button: Boolean(button),
      // Bordered pills keep their visual size and get a transparent 40px ::after (the #81 rule).
      hitH: button ? Math.max(button.getBoundingClientRect().height, hit.content !== 'none' ? parseFloat(hit.height) || 0 : 0) : null,
      hitW: button ? Math.max(button.getBoundingClientRect().width, hit.content !== 'none' ? parseFloat(hit.width) || 0 : 0) : null,
      reachable: el.contains(probe),
    }
  }).sort((a, b) => a.left - b.left)
  const barBox = box(bar)
  const all = [...identity, ...actions]
  const centerDelta = Math.max(...all.map(i => Math.abs(i.cy - barBox.cy)))
  const overlaps = actions.slice(1).filter((a, i) => a.left < actions[i].right - 0.5).map(a => a.id)
  const brand = phoneHead || bar.querySelector('.ic-topbar-brand')
  const tabBadge = document.querySelector('[data-testid="mobile-tab-badge-board"]')
  const has = sel => visible(bar.querySelector(sel))
  return {
    width: innerWidth, locale: document.documentElement.lang.split('-')[0], theme: document.documentElement.dataset.theme,
    barH: barBox.h, barMinH: parseFloat(getComputedStyle(bar).minHeight),
    centerDelta: +centerDelta.toFixed(2),
    outsideBar: all.filter(i => i.top < barBox.top - 0.5 || i.bottom > barBox.bottom + 0.5).map(i => i.id),
    outsideViewport: all.filter(i => i.left < -0.5 || i.right > innerWidth + 0.5).map(i => i.id),
    overlaps,
    brandOverlap: actions.length > 0 && box(brand).right > actions[0].left + 0.5,
    unreachable: actions.filter(a => !a.reachable).map(a => a.id),
    smallTargets: innerWidth <= 860 ? actions.filter(a => a.button && (a.hitH < 40 - 0.5 || a.hitW < 40 - 0.5)).map(a => a.id) : [],
    docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    barOverflow: bar.scrollWidth > bar.clientWidth + 0.5 || right.scrollWidth > right.clientWidth + 0.5,
    compass: Boolean(bar.querySelector('.lucide-compass')),
    more: visible(document.querySelector('[data-testid="mobile-tab-more"]')),
    tabBadge: visible(tabBadge) ? { text: tabBadge.textContent, inside: box(tabBadge).left >= 0 && box(tabBadge).right <= innerWidth && tabBadge.scrollWidth <= tabBadge.clientWidth } : null,
    inline: { locale: has('[data-testid="topbar-locale"]'), theme: has('[data-testid="topbar-theme"]'), logout: has('[data-testid="topbar-logout"]') },
    actions: actions.map(a => ({ id: a.id, left: +a.left.toFixed(1), w: +a.w.toFixed(1), h: +a.h.toFixed(1), cy: +a.cy.toFixed(1) })),
    identity: identity.map(i => ({ id: i.id, cy: +i.cy.toFixed(1) })),
  }
}

async function measureSheet() {
  const sheet = document.querySelector('[data-testid="more-sheet"]')
  const items = [...sheet.querySelectorAll('button')].filter(el => el.getClientRects().length).map(el => {
    const r = el.getBoundingClientRect()
    return {
      id: el.dataset.testid, w: r.width, h: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom,
      reachable: el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
    }
  })
  const t = sheet.getBoundingClientRect()
  return {
    expanded: document.querySelector('[data-testid="mobile-tab-more"]').getAttribute('aria-expanded'),
    sheet: { left: t.left, right: t.right, top: t.top, bottom: t.bottom }, width: innerWidth, height: innerHeight, items,
  }
}

function pageHelpers({ send, evaluate }) {
  const clickAt = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    }
  }
  // A real pointer click at the element's centre; the point must land on the element itself, not on whatever covers it.
  const centerOf = sel => evaluate(`(async () => {
    const el = document.querySelector(${JSON.stringify(sel)})
    if (!el) return null
    for (let cur = el; cur; cur = cur.parentElement) {
      const anims = cur.getAnimations().filter(a => a.effect?.getComputedTiming?.().iterations !== Infinity)
      if (anims.length) await Promise.allSettled(anims.map(a => a.finished))
    }
    el.scrollIntoView({ block: 'center', inline: 'nearest' })
    const r = el.getBoundingClientRect()
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    const top = document.elementFromPoint(x, y)
    return { x, y, hit: el.contains(top), top: top ? top.tagName + '.' + String(top.className).slice(0, 60) : null }
  })()`)
  const click = async sel => {
    const at = await centerOf(sel)
    assert.ok(at, 'missing ' + sel)
    assert.ok(at.hit, `${sel} is covered by ${at.top}`)
    await clickAt(at.x, at.y)
  }
  const exists = sel => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return Boolean(el && el.getClientRects().length) })()`)
  // The desktop has the switch in its top bar, a phone in the 「更多」 sheet, which stays open after the change.
  const setLocale = async locale => {
    if (await evaluate(`document.documentElement.lang.startsWith('${locale}')`)) return
    const phone = !(await exists('.ic-locale-toggle'))
    if (phone) {
      await evaluate(`document.querySelector('[data-testid="mobile-tab-more"]').click()`)
      await waitFor(() => exists(`[data-testid="locale-${locale}"]`), 'sheet with the language row')
      await evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
    } else await evaluate("document.querySelector('.ic-locale-toggle').click()")
    await waitFor(() => evaluate(`document.documentElement.lang.startsWith('${locale}')`), 'locale ' + locale)
    if (!phone) return
    await evaluate(`document.querySelector('[data-testid="more-close"]').click()`)
    await waitFor(async () => !(await exists('[data-testid="more-sheet"]')), 'sheet closed')
  }
  // #372 Phone and desktop have different top bars: resolve once the one for this width is on screen.
  const viewport = async (width, height = 844) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: width <= 860 })
    await waitFor(() => evaluate(`!document.querySelector('.ic-topbar') || !!document.querySelector('${width <= 860 ? '.ic-phone-head' : '.ic-topbar-brand'}')`), 'top bar at ' + width)
  }
  const shot = async (file, clip) => {
    if (!evidence) return
    mkdirSync(evidence, { recursive: true })
    const { data } = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) })
    writeFileSync(join(evidence, file), Buffer.from(data, 'base64'))
  }
  return { clickAt, click, exists, setLocale, viewport, shot }
}

// Counts every save-settings call the page makes, with its payload.
function settingsWriteSpy() {
  window.__settingsWrites = []
  const fetch0 = window.fetch
  window.fetch = (...args) => {
    if (String(args[0]) === '/api/rpc/save-settings') {
      try { window.__settingsWrites.push(JSON.parse(args[1]?.body || '{}').input) } catch { window.__settingsWrites.push(null) }
    }
    return fetch0(...args)
  }
}

renderTest('#146 首启与设置引导、完成后的手机顶栏与工具托盘', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async (signal, t) => {
  const [port, mcpPort] = await freePorts(2)
  const root = tempRoot('ic-k320-topbar-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    await rpc(kernel.base, 'create-topic', { title: 'Guide fixture topic' })
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    // 引导从空库开始。完成后沿用同一话题和页面，拥挤顶栏的拦截器仅在带 counts 的文档启用。
    const spy = await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + settingsWriteSpy + ')()' })
    await t.test('首启自动引导、跳过、设置中重新打开、关闭与完成', checkGuide)
    await send('Page.removeScriptToEvaluateOnNewDocument', spy)
    await evaluate('localStorage.clear(); sessionStorage.clear()')
    await t.test('手机顶栏单行居中、语言与主题切换、登录状态及宽字体', checkTopbar)
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }

  async function checkGuide() {
    const { send, evaluate } = page
    const h = pageHelpers(page)
    const completed = async () => (await rpc(kernel.base, 'get-state', {})).result.settings.onboardingCompleted
    assert.equal(await completed(), false, 'a fresh data dir starts with the guide')
    const writes = () => evaluate('window.__settingsWrites')
    const guide = mode => `[data-testid="onboarding-guide"]${mode ? `[data-guide-mode="${mode}"]` : ''}`
    let navSeq = 0
    const open = async (theme = 'light') => {
      const mark = ++navSeq
      await evaluate(`window.__k146NavMark = ${mark}`).catch(() => {})
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}` })
      await waitFor(() => evaluate(`window.__k146NavMark !== ${mark} &&
        !!document.querySelector('.ic-shell[data-ic-ready="true"] .ic-topbar') &&
        document.documentElement.dataset.theme === '${theme}'`), 'ready ' + theme)
    }
    const report = { browser: (await send('Browser.getVersion')).product, steps: [] }
    const step = (name, data = {}) => report.steps.push({ name, ...data })

    // 1. Incomplete: the guide opens by itself on desktop and on a phone, with 「跳过引导」.
    await h.viewport(1280)
    await open()
    await h.setLocale('zh')
    await waitFor(() => h.exists(guide('auto')), 'auto guide (desktop)')
    assert.equal(await evaluate(`document.querySelector('[data-testid="guide-skip"]').textContent.trim()`), zh['guide.skipSetup'])
    assert.equal(await evaluate(`!!document.querySelector('.ic-topbar .lucide-compass')`), false)
    await h.shot('guide-auto-1280-zh-light.png')
    await h.viewport(390)
    assert.equal(await h.exists(guide('auto')), true, 'auto guide (phone)')
    step('incomplete: auto guide on 1280 and 390')

    // 2. Skipping writes onboardingCompleted: true once (unchanged behaviour).
    await h.click('[data-testid="guide-skip"]')
    await waitFor(async () => !(await h.exists(guide())), 'guide closed after skip')
    assert.deepEqual(await writes(), [{ onboardingCompleted: true }])
    assert.equal(await completed(), true)
    step('skip writes onboardingCompleted=true once')

    // 3. Complete: nothing opens by itself on desktop or phone, light or dark, and there is no top-bar entry.
    for (const [width, theme] of [[1280, 'light'], [1280, 'dark'], [390, 'light'], [390, 'dark']]) {
      await h.viewport(width)
      await open(theme)
      // data-ic-ready 与自动引导由同一份设置快照渲染。
      await settleFrames(evaluate)
      assert.equal(await h.exists(guide()), false, `no guide at ${width} ${theme}`)
      assert.equal(await evaluate(`!!document.querySelector('.ic-topbar .lucide-compass')`), false)
      assert.deepEqual(await writes(), [])
    }
    step('complete: guide hidden on 1280/390 in both themes, no compass')

    // 4. 设置 → 通用 → 打开引导 (desktop, zh): manual mode, 「关闭引导」 closes it; opening and closing write nothing.
    await h.viewport(1280)
    await open('light')
    await evaluate(`document.querySelector('.ic-rail-btn[aria-label="${zh['nav.settings']}"]').click()`)
    await waitFor(() => h.exists('[data-testid="settings-onboarding-row"]'), 'settings row (desktop)')
    assert.equal(await evaluate(`document.querySelector('[data-testid="settings-onboarding-section"] .ic-set-section-title').textContent`), zh['settings.onboardingSection'])
    assert.equal(await evaluate(`document.querySelector('[data-testid="settings-reopen-onboarding"]').textContent.trim()`), zh['settings.openOnboarding'])
    await h.click('[data-testid="settings-reopen-onboarding"]')
    await waitFor(() => h.exists(guide('manual')), 'manual guide (desktop)')
    assert.equal(await evaluate(`document.querySelector('[data-testid="guide-skip"]').textContent.trim()`), zh['guide.closeGuide'])
    await h.shot('guide-manual-1280-zh-light.png')
    await h.click('[data-testid="guide-skip"]')
    await waitFor(async () => !(await h.exists(guide())), 'manual guide closed (desktop)')
    assert.deepEqual(await writes(), [], 'opening and closing from settings never saves settings')
    assert.equal(await completed(), true)
    step('desktop: settings reopen → manual guide → close, no settings write')

    // 5. Same on a phone in English / dark: the row fits the settings page and the overlay closes.
    await open('dark')
    await h.setLocale('en')
    await evaluate(`document.querySelector('.ic-rail-btn[aria-label="${en['nav.settings']}"]').click()`)
    await waitFor(() => h.exists('[data-testid="settings-onboarding-row"]'), 'settings row (en)')
    for (const width of [360, 390, 430]) {
      await h.viewport(width)
      const row = await evaluate(`(async () => {
        // Wait for #160 view-enter (ic-panel-fade translateY) and sidebar transitions to finish so
        // compositor float32 transform rounding cannot shave 2^-15 px off a 40px button's rect.
        await Promise.allSettled([...document.querySelectorAll('.ic-view-panel, .ic-sidebar')].flatMap(el => el.getAnimations()).map(a => a.finished))
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        const row = document.querySelector('[data-testid="settings-onboarding-row"]')
        row.scrollIntoView({ block: 'center' })
        const b = row.getBoundingClientRect()
        const btn = document.querySelector('[data-testid="settings-reopen-onboarding"]').getBoundingClientRect()
        const scroll = document.querySelector('.ic-page-scroll')
        const text = row.querySelector('.ic-set-row-text')
        return { width: innerWidth, rowLeft: b.left, rowRight: b.right, btnW: btn.width, btnH: btn.height, btnLeft: btn.left, btnRight: btn.right,
          pageOverflow: scroll.scrollWidth > scroll.clientWidth || document.documentElement.scrollWidth > document.documentElement.clientWidth,
          textClipped: text.scrollWidth > text.clientWidth + 1 || row.scrollWidth > row.clientWidth + 1,
          scrolledX: [...document.querySelectorAll('*')].filter(el => el.scrollLeft > 0).map(el => String(el.className).slice(0, 40)) }
      })()`)
      const where = JSON.stringify(row)
      assert.ok(row.rowLeft >= 0 && row.rowRight <= width && row.btnLeft >= 0 && row.btnRight <= width, where)
      assert.ok(row.btnH >= 40 && row.btnW >= 40, where)
      assert.equal(row.pageOverflow || row.textClipped, false, where)
      assert.deepEqual(row.scrolledX, [], where)
      step('phone settings row', row)
      if (width === 390) await h.shot(`settings-row-${width}-en-dark.png`)
    }
    await h.viewport(390)
    await h.click('[data-testid="settings-reopen-onboarding"]')
    await waitFor(() => h.exists(guide('manual')), 'manual guide (phone)')
    const card = await evaluate(`(() => { const r = document.querySelector('.ic-guide-card').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight } })()`)
    assert.ok(card.left >= 0 && card.right <= card.w && card.top >= 0 && card.bottom <= card.h, JSON.stringify(card))
    assert.equal(await evaluate(`document.querySelector('[data-testid="guide-skip"]').textContent.trim()`), en['guide.closeGuide'])
    await h.shot('guide-manual-390-en-dark.png')
    await h.click('[data-testid="guide-skip"]')
    await waitFor(async () => !(await h.exists(guide())), 'manual guide closed (phone)')
    assert.deepEqual(await writes(), [])
    assert.equal(await completed(), true)
    step('phone: settings reopen → overlay inside viewport → close, no settings write')

    // 6. Finishing a reopened guide is not a "manual close": it still saves onboardingCompleted: true (exactly once,
    //    nothing else through save-settings) and closes the card.
    await h.viewport(1280)
    await h.click('[data-testid="settings-reopen-onboarding"]')
    await waitFor(() => h.exists(guide('manual')), 'manual guide before finish')
    // Step 1 grows when get-diagnostics answers (engine list, install commands) and pushes the later step heads
    // down; click only once the check has settled, or the pointer lands on whatever moved under it.
    await waitFor(() => evaluate(`(() => { const b = document.querySelector('[data-testid="guide-recheck"]'); return Boolean(b && !b.disabled) })()`), 'diagnostics settled')
    await h.click('[data-testid="guide-step-head-3"]')
    await waitFor(() => h.exists('[data-testid="guide-finish"]'), 'finish button')
    await h.click('[data-testid="guide-finish"]')
    await waitFor(async () => !(await h.exists(guide())), 'guide closed after finish')
    assert.deepEqual(await writes(), [{ onboardingCompleted: true }], 'finishing still saves onboardingCompleted: true')
    assert.equal(await completed(), true)
    step('manual guide: finish saves onboardingCompleted=true once and closes the card')

    if (evidence) writeFileSync(join(evidence, 'guide-report.json'), JSON.stringify(report, null, 2) + '\n')
  }

  async function checkTopbar() {
    const { send, evaluate } = page
    const h = pageHelpers(page)
    await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + crowdedFixture + ')()' })
    const report = { browser: (await send('Browser.getVersion')).product, deviceScaleFactor: 2,
      fixture: 'main.mjs --no-engine. In the browser only /api/auth/state (signed in) get-state (activeBuilds / activeReviews) and list-cards (open decisions) are padded to crowd the action group. Units are CSS px.',
      checks: [], sheets: [] }
    const scenarios = [
      { name: 'crowded', query: 'counts=12,12,12&auth=1', signedIn: true },
      { name: 'plain', query: 'counts=0,0,0&auth=0', signedIn: false },
    ]
    const widths = [320, 360, 390, 430, 768, 860, 861, 1280]
    for (const s of scenarios) {
      for (const theme of ['light', 'dark']) {
        await h.viewport(1280)
        await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&${s.query}` })
        await waitFor(() => evaluate(`!!document.querySelector('.ic-shell[data-ic-ready="true"] .ic-topbar') &&
          document.documentElement.dataset.theme === '${theme}'`), 'ready ' + s.name + ' ' + theme)
        if (s.signedIn) await waitFor(() => h.exists('[data-testid="topbar-logout"]'), 'signed-in fixture')
        // 每种宽度只调整一次视口，原地切换中英文。
        for (const width of widths) {
          await h.viewport(width)
          for (const locale of ['zh', 'en']) {
            await h.setLocale(locale)
            const row = await evaluate('(' + measureTopbar + ')()')
            const where = JSON.stringify({ scenario: s.name, ...row })
            const phone = width <= 860
            assert.equal(row.width, width, where)
            assert.equal(row.locale, locale, where)
            assert.equal(row.theme, theme, where)
            assert.equal(row.compass, false, 'no quick-start compass in the top bar ' + where)
            // One row: the bar keeps its own 52px height and every item shares the bar's centre line.
            assert.ok(Math.abs(row.barH - row.barMinH) <= 0.5, 'bar height ' + where)
            assert.ok(row.centerDelta <= 1, 'centre line ' + where)
            assert.deepEqual(row.outsideBar, [], where)
            assert.deepEqual(row.outsideViewport, [], where)
            assert.deepEqual(row.overlaps, [], where)
            assert.equal(row.brandOverlap, false, where)
            assert.deepEqual(row.unreachable, [], where)
            assert.deepEqual(row.smallTargets, [], where)
            assert.equal(row.docOverflow || row.barOverflow, false, where)
            assert.equal(row.more, phone, where)
            assert.deepEqual(row.inline, { locale: !phone, theme: !phone, logout: !phone && s.signedIn }, where)
            if (s.name === 'crowded') {
              const ids = row.actions.map(a => a.id)
              assert.equal(ids.filter(id => /badge/.test(id)).length, phone ? 0 : 2, 'both activity counts stay visible ' + where)
              assert.deepEqual(row.tabBadge, phone ? { text: '12', inside: true } : null, 'phones: the decisions are on the board tab ' + where)
              assert.ok(ids.includes('approval-inbox-btn') && ids.includes('topbar-search-trigger'), where)
            }
            if (evidence && s.name === 'crowded' && [360, 390, 430, 1280].includes(width)) {
              row.file = `bar-${width}-${locale}-${theme}.png`
              await h.shot(row.file, { x: 0, y: 0, width, height: 120 })
            }
            report.checks.push({ scenario: s.name, ...row })
          }
        }
        // #423 更多: real mouse clicks at each phone width, in both themes (zh light / en dark).
        const openSheet = async what => {
          await h.click('[data-testid="mobile-tab-more"]')
          await waitFor(() => h.exists('[data-testid="more-sheet"]'), what)
          await waitCssSettled(evaluate, '[data-testid="more-sheet"]', { label: what })
        }
        const sheetGone = what => waitFor(async () => !(await h.exists('[data-testid="more-sheet"]')), what)
        if (s.name !== 'crowded') continue
        const locale = theme === 'light' ? 'zh' : 'en'
        await h.setLocale(locale)
        for (const width of [320, 360, 390, 430]) {
          await h.viewport(width)
          await evaluate('(' + measureTopbar + ')()')
          await openSheet('sheet open')
          const sheet = await evaluate('(' + measureSheet + ')()')
          const where = JSON.stringify(sheet)
          assert.equal(sheet.expanded, 'true', where)
          assert.deepEqual(sheet.items.map(i => i.id), ['more-close', 'more-deck', 'more-search', 'more-new-topic', 'more-new-todo',
            'more-schedules', 'more-knowledge', 'more-settings', 'more-projects', 'locale-zh', 'locale-en', 'more-theme', 'more-logout'], where)
          for (const item of sheet.items) {
            assert.ok(item.w >= 40 && item.h >= 40, 'sheet target ' + where)
            assert.ok(item.left >= 0 && item.right <= width && item.top >= 0 && item.bottom <= sheet.height, 'sheet inside viewport ' + where)
            assert.ok(item.reachable, 'sheet item reachable ' + where)
          }
          assert.equal((await evaluate(`document.querySelector('[data-testid="more-theme"] > span').textContent`)), messages[locale][theme === 'light' ? 'app.useDarkTheme' : 'app.useLightTheme'])
          if (width === 390) await h.shot(`more-${width}-${locale}-${theme}.png`, { x: 0, y: 0, width, height: sheet.height })
          report.sheets.push({ width, locale, theme, ...sheet })
          // Escape closes and hands focus back to 「更多」.
          await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
          await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
          await sheetGone('sheet closed by Escape')
          assert.equal(await evaluate(`document.activeElement?.dataset.testid`), 'mobile-tab-more')
          // A pointer above the sheet closes it.
          await openSheet('sheet reopened')
          await h.clickAt(width / 2, 20)
          await sheetGone('sheet closed by outside pointer')
        }
        // The theme switches under the open sheet, so the result is on screen.
        await h.viewport(390)
        await openSheet('sheet open for theme')
        await h.click('[data-testid="more-theme"]')
        const flipped = theme === 'light' ? 'dark' : 'light'
        await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${flipped}' && !document.documentElement.dataset.themeTransition`), 'theme switched from the sheet')
        assert.equal(await h.exists('[data-testid="more-sheet"]'), true)
        // The desktop never shows the sheet; leaving the phone layout closes it for good.
        await h.viewport(1280)
        await sheetGone('no sheet on the desktop')
        await h.viewport(390)
        await waitFor(() => h.exists('[data-testid="mobile-tab-more"]'), 'phone again')
        assert.equal(await h.exists('[data-testid="more-sheet"]'), false)
        await h.viewport(1280)
      }
    }
    // #162 Wide-metric font regression: Linux/Ubuntu default sans-serif (DejaVu Sans Bold) renders "12" at 11px/600 as
    // 15.31px vs 11.1px on macOS, widening both badges and the approval inbox count by +4.2px each (+12.5px total).
    // Calibrate a local @font-face via size-adjust so every platform exercises >= 15.5px digit pairs (badge >= 37.3px)
    // at 320px without double-scaling on Linux.
    async function applyWideMetricFont(targetDigitsPx = 15.5) {
      const candidates = ['DejaVu Sans', 'Liberation Sans', 'Noto Sans', 'Ubuntu', 'FreeSans', 'Helvetica Neue', 'Arial', 'Segoe UI', 'Verdana']
      const src = candidates.map(f => `local("${f}")`).join(', ')
      const probeName = 'ICWideMetricProbe'
      const measureDigits = family => {
        const el = document.createElement('span')
        el.textContent = '12'
        el.style.cssText = `position:fixed;visibility:hidden;font-family:${family};font-size:11px;font-weight:600;line-height:1;padding:0;margin:0;`
        document.body.appendChild(el)
        const w = el.getBoundingClientRect().width
        el.remove()
        return w
      }
      let style = document.getElementById('ic-k162-wide-metric')
      if (!style) {
        style = document.createElement('style')
        style.id = 'ic-k162-wide-metric'
        document.head.appendChild(style)
      }
      style.textContent = `@font-face { font-family: "${probeName}"; src: ${src}; font-weight: 100 900; size-adjust: 100%; }`
      await document.fonts.ready
      const baseW = measureDigits(`"${probeName}", sans-serif`)
      const pct = Math.max(100, Math.ceil((targetDigitsPx / baseW) * 100))
      style.textContent = `@font-face { font-family: "${probeName}"; src: ${src}; font-weight: 100 900; size-adjust: ${pct}%; } :root { --font-sans: "${probeName}", sans-serif !important; }`
      await document.fonts.ready
      const scaledW = measureDigits('var(--font-sans)')
      return { baseW: +baseW.toFixed(2), pct, scaledW: +scaledW.toFixed(2) }
    }
    await h.viewport(1280)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&counts=12,12,12&auth=1` })
    await waitFor(() => evaluate(`!!document.querySelector('.ic-shell[data-ic-ready="true"] .ic-topbar') && !!document.querySelector('[data-testid="approval-inbox-btn"].has-items')`), 'ready wide-metric')
    const wideCal = await evaluate(`(${applyWideMetricFont})(15.5)`)
    assert.ok(wideCal.scaledW >= 15.3, 'wide-metric calibration failed: ' + JSON.stringify(wideCal))
    for (const locale of ['zh', 'en']) {
      await h.setLocale(locale)
      await h.viewport(320)
      const row = await evaluate('(' + measureTopbar + ')()')
      const where = JSON.stringify({ scenario: 'crowded-wide-metric', wideCal, ...row })
      assert.deepEqual(row.tabBadge, { text: '12', inside: true }, 'tab badge visible under wide font ' + where)
      assert.ok(Math.abs(row.barH - row.barMinH) <= 0.5, 'bar height under wide font ' + where)
      assert.ok(row.centerDelta <= 1, 'centre line under wide font ' + where)
      assert.deepEqual(row.outsideBar, [], where)
      assert.deepEqual(row.outsideViewport, [], where)
      assert.deepEqual(row.overlaps, [], where)
      assert.equal(row.brandOverlap, false, where)
      assert.deepEqual(row.unreachable, [], where)
      assert.deepEqual(row.smallTargets, [], where)
      assert.equal(row.docOverflow || row.barOverflow, false, where)
      report.checks.push({ scenario: 'crowded-wide-metric', wideCal, ...row })
    }
    if (evidence) writeFileSync(join(evidence, 'topbar-report.json'), JSON.stringify(report, null, 2) + '\n')
  }
})
