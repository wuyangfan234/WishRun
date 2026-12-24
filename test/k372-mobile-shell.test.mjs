// @tier render @area shell topics
// #372 Phone shell (<= 860px): the bottom tab bar, every secondary entry still within reach, and the topic chat as a
// detail screen with a back button instead of the bar. Fixture data is fictional; the kernel runs with --no-engine.
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { openCoreDb } from '../src/core/db.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { REPO_ROOT } from './helpers/evidence-out.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { useWideFont } from './helpers/render-matrix.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const skip = !binary && 'no Chromium/Chrome binary found'
const TABS = ['workbench', 'agents', 'schedules', 'knowledge', 'quota']

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: 'star-atlas', displayName: '星图手册', autoDispatch: false })
    for (let i = 0; i < 12; i++) db.createTopic({ id: 'fill' + i, title: '观测笔记 ' + i, projectId: 'atlas' })
    db.createTopic({ id: 'moon', title: '月相日历小组件与离线星表的缓存策略', projectId: 'atlas' })
    for (let i = 0; i < 24; i++) {
      db.appendTopicMessage('moon', { role: i % 2 ? 'assistant' : 'user', content: `第 ${i + 1} 条：先把范围列清楚，再开始动手。\n\n下次打开图鉴，回到上次浏览的星区。` })
    }
    const card = (id, phase) => db.createTodo({ id, projectId: 'atlas', topicId: 'moon', title: '卡片 ' + id, kind: 'research', phase })
    card('one', 'todo')
    card('two', 'done')
  } finally {
    db.close()
  }
}

// Layout data only: activity counts, open decisions and a signed-in session. Nothing runs on the isolated kernel.
function fixture() {
  const q = new URLSearchParams(location.search)
  const fetch0 = window.fetch
  window.fetch = async (...args) => {
    const url = String(args[0])
    if (q.get('auth') === '1' && url.startsWith('/api/auth/state')) {
      return Response.json({ enabled: true, authenticated: true, username: 'demo', hasPassword: true, sessionDays: 30 })
    }
    const res = await fetch0(...args)
    const [builds, reviews, waiting] = (q.get('counts') || '0,0,0').split(',').map(Number)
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
  window.pageErrors = []
  addEventListener('error', e => window.pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => window.pageErrors.push(String(e.reason?.message || e.reason)))
}

function measureShell() {
  const box = el => { const r = el.getBoundingClientRect(); return { x: r.x, top: r.top, bottom: r.bottom, w: r.width, h: r.height } }
  const bar = document.querySelector('.ic-tabbar')
  const items = [...bar.querySelectorAll('.ic-tabbar-item')]
  return {
    bar: box(bar), body: box(document.querySelector('.ic-body')), role: bar.localName, name: bar.getAttribute('aria-label'),
    labels: items.map(el => el.querySelector('.ic-tabbar-label').textContent),
    current: items.filter(el => el.getAttribute('aria-current') === 'page').map(el => el.dataset.testid),
    badges: Object.fromEntries([...bar.querySelectorAll('.ic-tabbar-badge')].map(el => [el.dataset.testid.replace('mobile-tab-badge-', ''), el.textContent])),
    problems: items.flatMap(el => {
      const r = el.getBoundingClientRect(), label = el.querySelector('.ic-tabbar-label')
      const text = document.createRange()
      text.selectNodeContents(label)
      const lines = new Set([...text.getClientRects()].map(b => Math.round(b.top))).size
      return [
        (r.height < 40 || r.width < 40) && 'small',
        label.scrollWidth > label.clientWidth && 'label cut',
        lines !== 1 && 'label lines ' + lines,
        !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) && 'covered',
        r.bottom > innerHeight && 'below the screen',
      ].filter(Boolean).map(p => el.dataset.testid + ': ' + p)
    }),
    overflow: document.documentElement.scrollWidth > innerWidth || bar.scrollWidth > bar.clientWidth,
    // Pixels of screen height that really open the drawer, above and below the project name included.
    menuHit: (() => {
      const btn = document.querySelector('.ic-phone-head .ic-mobile-menu-btn'), r = btn.getBoundingClientRect()
      let hits = 0
      for (let y = 0.5; y < r.bottom + 40; y++) if (btn.contains(document.elementFromPoint(r.x + r.width / 2, y))) hits++
      return hits
    })(),
  }
}

const shows = id => `!!document.querySelector('[data-testid="${id}"]')?.getClientRects().length`
const gone = id => `!(${shows(id)})`
const drawerOpen = "document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0"
const drawerShut = "document.querySelector('.ic-sidebar').getBoundingClientRect().right <= 0"

renderTest('#372 bottom tab bar: size, labels, badges, page switching without a reload, and every secondary entry', { skip, timeout: 110_000 },
  signal => withPage(signal, async ({ send, evaluate, wait, size, go, tap, key }) => {
    for (const [locale, messages, width, height] of [['zh', zh, 390, 844], ['zh', zh, 320, 640], ['en', en, 360, 800], ['en', en, 390, 844], ['zh', zh, 820, 1180], ['zh', zh, 844, 390]]) {
      await size(width, height)
      await go('', locale)
      const m = await evaluate(`(${measureShell})()`)
      const where = JSON.stringify({ locale, width, ...m })
      assert.equal(m.role, 'nav', where)
      assert.equal(m.name, messages['mobile.tabs'], where)
      assert.deepEqual(m.labels, [messages['nav.workbench'], 'Agent', messages['nav.scheduleShort'], messages['nav.knowledge'], messages['nav.quotaShort']], where)
      assert.deepEqual(m.current, ['mobile-tab-workbench'], where)
      assert.deepEqual([m.problems, m.badges, m.overflow], [[], {}, false], where)
      assert.ok(m.bar.h >= 48 && m.bar.h <= 56 && m.bar.w === width && m.bar.bottom === height, where)
      assert.ok(m.body.bottom <= m.bar.top + 0.5, 'content ends above the bar ' + where)
      assert.ok(m.menuHit >= 40, 'page head hit area ' + where)
    }

    // With a wide system font a long label takes room from its neighbours, down to the narrowest phone.
    for (const width of [360, 320]) {
      await size(width, 640)
      await go('', 'en')
      await useWideFont(evaluate)
      await settleFrames(evaluate)
      const m = await evaluate(`(${measureShell})()`)
      assert.deepEqual([m.problems, m.overflow], [[], false], JSON.stringify({ width, ...m }))
    }

    // A home indicator adds to the bar; the buttons stay above it.
    await size(390, 844)
    const plain = await evaluate(`(${measureShell})()`)
    await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } })
    await wait(`document.querySelector('.ic-tabbar').offsetHeight === ${plain.bar.h + 34}`, 'safe area')
    const notch = await evaluate(`({ item: document.querySelector('.ic-tabbar-item').getBoundingClientRect().bottom,
      title: document.querySelector('.ic-phone-head-title').getBoundingClientRect().top })`)
    assert.ok(notch.item <= 844 - 34 && notch.title >= 47, JSON.stringify(notch))
    await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0 } })

    // Counts: decisions on the workbench, builds + reviews on the Agent tab, capped like the top bar.
    await go('&counts=70,40,3&auth=1')
    await wait(shows('mobile-tab-badge-workbench'))
    const crowded = await evaluate(`(${measureShell})()`)
    assert.deepEqual([crowded.badges, crowded.problems, crowded.overflow], [{ workbench: '3', agents: '99+' }, [], false])
    assert.equal(await evaluate("document.querySelector('[data-testid=mobile-tab-agents]').ariaLabel"),
      `${zh['nav.agents']}，${zh['mobile.badgeActivity'].replace('{builds}', 70).replace('{reviews}', 40)}`)

    // Each tab is a view switch inside the same document.
    await evaluate('window.sameDocument = true')
    for (const id of [...TABS.slice(1), 'workbench']) {
      await tap(`[data-testid=mobile-tab-${id}]`)
      await wait(`document.querySelector('.ic-phone-head-title').textContent === ${JSON.stringify(zh['nav.' + id])}`, id)
      const m = await evaluate(`(${measureShell})()`)
      assert.deepEqual([m.current, m.problems, m.overflow], [['mobile-tab-' + id], [], false], id)

      // On every tab: decisions, search, and the tray with settings, language, theme and sign-out.
      for (const [open, layer] of [['approval-inbox-btn', 'card-deck-stage'], ['topbar-search-trigger', 'command-palette']]) {
        const at = await tap(`[data-testid=${open}]`)
        assert.ok(at.w >= 40 && at.h >= 40, `${id} ${open} ${JSON.stringify(at)}`)
        await wait(shows(layer))
        await key('Escape')
        await wait(gone(layer))
      }
      await tap('[data-testid=topbar-more]')
      for (const item of ['topbar-settings', 'topbar-locale', 'topbar-theme', 'topbar-logout']) {
        await waitCssSettled(evaluate, `[data-testid=${item}]`, { signal })
        assert.ok(await evaluate(`(() => { const el = document.querySelector('[data-testid=${item}]'), r = el.getBoundingClientRect()
          return r.width >= 40 && r.height >= 40 && r.left >= 0 && r.right <= innerWidth && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) })()`), `${id} ${item}`)
      }
      await key('Escape')
      await wait("document.querySelector('[data-testid=topbar-more]').ariaExpanded === 'false'")
    }

    // Settings: no tab of its own, reached from the tray; no tab claims to be current there.
    await tap('[data-testid=topbar-more]')
    await tap('[data-testid=topbar-settings]')
    await wait(`document.querySelector('.ic-phone-head-title').textContent === ${JSON.stringify(zh['nav.settings'])}`)
    assert.deepEqual((await evaluate(`(${measureShell})()`)).current, [])

    // The head opens the drawer: projects, topics, the "new" menu (card, topic, project …) and all six pages.
    await tap('.ic-phone-head .ic-mobile-menu-btn')
    await wait(drawerOpen)
    for (const sel of ['.ic-sb-project-toggle', '[data-testid=topic-row-moon]', '.ic-sb-foot .ic-rail-btn:last-child']) {
      await wait(`(() => { const r = document.querySelector('${sel}')?.getBoundingClientRect(); return r?.height >= 40 && r.left >= 0 })()`, sel)
    }
    assert.equal(await evaluate("document.querySelectorAll('.ic-sb-foot .ic-rail-btn').length"), 6)
    await tap('[data-testid=sidebar-new-btn]')
    await wait("document.querySelectorAll('[data-testid=sidebar-new-menu] [role=menuitem]').length === 5")
    await tap('[data-testid=sidebar-new-btn]')
    await key('Escape')
    await wait(drawerShut)

    // Picking a project shows its board.
    await tap('.ic-phone-head .ic-mobile-menu-btn')
    await wait(drawerOpen)
    await tap('.ic-sb-project-toggle')
    await tap('#sidebar-projects .ic-nav-item-label')
    await wait("document.querySelector('.ic-workbench')?.dataset.phonePanel === 'board'")
    assert.equal(await evaluate('window.sameDocument'), true, 'no page load on the way')

    // The desktop has neither the bar nor the phone head.
    for (const width of [861, 1280]) {
      await size(width, 800)
      await wait("!!document.querySelector('.ic-topbar-brand')")
      assert.equal(await evaluate("document.querySelectorAll('.ic-tabbar, .ic-phone-head, .ic-phone-home, .ic-chat-back').length"), 0, String(width))
      await wait("Math.round(document.querySelector('.ic-body').getBoundingClientRect().bottom) === 800", 'the workspace reaches the window edge')
    }
  }))

renderTest('#372 topic chat is a detail screen: no tab bar, a way back to where it was opened, room for the composer and keyboard', { skip, timeout: 110_000 },
  signal => withPage(signal, async ({ send, evaluate, wait, size, go, tap, key }) => {
    const inChat = `${gone('mobile-tabbar')} && ${shows('chat-back')} && !document.querySelector('.ic-topbar')`
    const onList = `${shows('mobile-home')} && ${shows('mobile-tabbar')} && ${gone('chat-back')}`
    const search = () => evaluate("new URLSearchParams(location.search).get('topic')")
    // Header, messages and composer share the visible height without covering each other.
    const layout = () => evaluate(`(() => {
      const r = s => document.querySelector(s).getBoundingClientRect()
      const shell = r('.ic-shell'), head = r('.ic-chat-header'), list = r('.ic-chat-messages-wrap'), box = r('.ic-composer'), scroll = document.querySelector('.ic-chat-messages')
      return { shell: shell.bottom, head: [head.top, head.bottom], list: [list.top, list.bottom], composer: [box.top, box.bottom], h: innerHeight,
        toEnd: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight, overflow: document.documentElement.scrollWidth > innerWidth,
        back: r('[data-testid=chat-back]').width >= 40 && r('[data-testid=chat-back]').height >= 40 }
    })()`)
    const checkLayout = async what => {
      await settleFrames(evaluate)
      await waitFor(async () => (await layout()).toEnd <= 48, what + ': sticks to the last message')
      const m = await layout()
      const where = what + ' ' + JSON.stringify(m)
      assert.ok(m.head[0] >= 0 && m.head[1] <= m.list[0] + 1 && m.list[1] <= m.composer[0] + 1 && m.composer[1] <= m.h + 0.5 && m.shell <= m.h + 0.5, where)
      assert.ok(m.back && !m.overflow, where)
    }

    await size(390, 844)
    await go()
    await wait(onList)
    assert.equal(await search(), null, 'the list does not name the topic the kernel picked')

    // From the list: button, then the browser / Android back key, then forward.
    await tap('[data-testid=mobile-topic-moon]')
    await wait(inChat)
    assert.equal(await search(), 'moon')
    await checkLayout('390×844')
    await tap('[data-testid=chat-back]')
    await wait(onList)
    await wait("!location.search.includes('topic=')")
    await tap('[data-testid=mobile-topic-moon]')
    await wait(inChat)
    await evaluate('history.back()')
    await wait(onList)
    await evaluate('history.forward()')
    await wait(inChat)

    // The keyboard takes height from the visual viewport; the composer stays right above it.
    for (const [width, height] of [[390, 480], [360, 800], [390, 844]]) {
      await size(width, height)
      await wait(`Math.abs(document.querySelector('.ic-shell').getBoundingClientRect().height - ${height}) < 1`)
      await checkLayout(`${width}×${height}`)
    }
    await evaluate("document.querySelector('.ic-composer-textarea').focus()")
    await send('Input.insertText', { text: '草稿' })
    await size(390, 460)
    await wait("Math.abs(document.querySelector('.ic-shell').getBoundingClientRect().height - 460) < 1")
    await checkLayout('typing at 390×460')
    assert.equal(await evaluate("document.querySelector('.ic-composer-textarea').value"), '草稿')
    await size(390, 844)

    // The drawer above the chat: Escape, the scrim and the back key each close only the drawer.
    for (const close of [() => key('Escape'), () => evaluate("document.querySelector('.ic-mobile-scrim').click()"), () => evaluate('history.back()')]) {
      await tap('.ic-chat-header .ic-mobile-menu-btn')
      await wait(drawerOpen)
      await close()
      await wait(drawerShut)
      assert.ok(await evaluate(inChat))
      assert.equal(await search(), 'moon')
    }

    // Opened from another page: back returns to that page. A tab never leads back into the chat.
    await tap('[data-testid=chat-back]')
    await wait(onList)
    await tap('[data-testid=mobile-tab-knowledge]')
    await wait("document.querySelector('[data-testid=mobile-tab-knowledge]').ariaCurrent === 'page'")
    await tap('.ic-phone-head .ic-mobile-menu-btn')
    await wait(drawerOpen)
    await tap('[data-testid=topic-row-moon] .ic-nav-item-label')
    await wait(inChat)
    await tap('[data-testid=chat-back]')
    await wait("document.querySelector('[data-testid=mobile-tab-knowledge]')?.ariaCurrent === 'page'")
    await tap('[data-testid=mobile-tab-workbench]')
    await wait(onList)

    // From the board: back returns to the board.
    await tap('[data-testid=phone-board]')
    await wait("document.querySelector('.ic-workbench').dataset.phonePanel === 'board'")
    await tap('.ic-phone-head .ic-mobile-menu-btn')
    await wait(drawerOpen)
    await tap('[data-testid=topic-row-moon] .ic-nav-item-label')
    await wait(inChat)
    await tap('[data-testid=chat-back]')
    await wait(`document.querySelector('.ic-workbench')?.dataset.phonePanel === 'board' && ${shows('mobile-tabbar')}`)

    // A link opens the chat, a reload stays there, and its back button stays inside the app.
    await go('&topic=moon')
    await wait(inChat)
    await tap('[data-testid=chat-back]')
    await wait(onList)
    await wait("!location.search.includes('topic=')")

    // Rotation to the desktop layout and back keeps the chat.
    await tap('[data-testid=mobile-topic-moon]')
    await wait(inChat)
    await size(1280, 800)
    await wait("!!document.querySelector('.ic-topbar-brand') && !!document.querySelector('.ic-board-pane')?.offsetWidth")
    await size(390, 844)
    await wait(inChat)
  }))

// Below the tests on purpose: render-lock.test.mjs wants a renderTest() registration ahead of every browser launch.
async function withPage(signal, body) {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const dir = makeTempRoot('ic-k372-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    seed(join(dir, 'data'))
    kernel = startKernel({ repo: REPO_ROOT, root: dir, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(dir, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + fixture + ')()' })
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const wait = (expr, what = expr) => waitFor(() => evaluate(expr), what)
    const size = async (width, height) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 860 })
      // The blank start page has no viewport meta; go() checks the size after the first load.
      await wait(`!document.querySelector('.ic-shell') || (innerWidth === ${width} && innerHeight === ${height})`, `${width}×${height}`)
    }
    let seq = 0
    const go = async (query = '', locale = 'zh') => {
      const mark = 'n' + ++seq
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}')`).catch(() => {})
      await send('Page.navigate', { url: `${kernel.base}/?theme=light&mark=${mark}${query}` })
      await wait(`location.search.includes('mark=${mark}') && !!document.querySelector('.ic-shell[data-ic-ready="true"]')`)
      if (await evaluate(`document.documentElement.lang.startsWith('${locale}')`)) return
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}')`)
      await go(query, locale)
    }
    // A real tap: the point has to land on the element, not on something that covers it.
    const tap = async sel => {
      await waitCssSettled(evaluate, sel, { signal })
      const at = await wait(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)})
        if (!el?.offsetHeight && !el?.getClientRects().length) return false
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
        return el.contains(document.elementFromPoint(x, y)) && { x, y, w: r.width, h: r.height }
      })()`, 'reachable ' + sel)
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 })
      }
      return at
    }
    const key = async (name, code = 27) => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code })
    }
    await body({ send, evaluate, wait, size, go, tap, key })
    assert.deepEqual(await evaluate('window.pageErrors'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}
