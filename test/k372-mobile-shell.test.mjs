// @tier render @area shell topics
// #372 / #423 Phone shell (<= 860px): the bottom tab bar, every secondary entry within two taps, and the topic chat as a
// detail screen that keeps the bar. Fixture data is fictional; the kernel runs with --no-engine.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { drawerOpen, drawerShut, gone, shows, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, waitFor } from './helpers/real-render.mjs'
import { useWideFont } from './helpers/render-matrix.mjs'

const binary = findChromium()
const skip = !binary && 'no Chromium/Chrome binary found'
const TABS = ['topics', 'board', 'agents', 'quota']
const TITLES = { topics: zh['mobile.topics'], board: zh['mobile.board'], agents: zh['nav.agents'], quota: zh['nav.quota'] }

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

renderTest('#372 bottom tab bar: size, labels, badges, page switching without a reload, and every secondary entry', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap, key }) => {
    for (const [locale, messages, width, height] of [['zh', zh, 390, 844], ['zh', zh, 320, 640], ['en', en, 360, 800], ['en', en, 390, 844], ['zh', zh, 820, 1180], ['zh', zh, 844, 390]]) {
      await size(width, height)
      await go('', locale)
      const m = await evaluate(`(${measureShell})()`)
      const where = JSON.stringify({ locale, width, ...m })
      assert.equal(m.role, 'nav', where)
      assert.equal(m.name, messages['mobile.tabs'], where)
      assert.deepEqual(m.labels, [messages['mobile.topics'], messages['mobile.board'], messages['mobile.agentsShort'], messages['nav.quotaShort'], messages['mobile.more']], where)
      assert.deepEqual(m.current, ['mobile-tab-topics'], where)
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

    // Decisions are counted on the board tab, capped like the top bar. Running work is not: nothing to settle there.
    await go('&counts=70,40,120')
    await wait(`document.querySelector('[data-testid=mobile-tab-badge-board]')?.textContent === '99+'`)
    assert.deepEqual((await evaluate(`(${measureShell})()`)).problems, [])
    await go('&counts=70,40,3&auth=1')
    await wait(shows('mobile-tab-badge-board'))
    const crowded = await evaluate(`(${measureShell})()`)
    assert.deepEqual([crowded.badges, crowded.problems, crowded.overflow], [{ board: '3' }, [], false])
    assert.deepEqual(await evaluate("['board', 'agents'].map(id => document.querySelector('[data-testid=mobile-tab-' + id + ']').ariaLabel)"),
      [`${zh['mobile.board']}，${zh['approvalInbox.decisionsNeeded'].replace('{count}', 3)}`, zh['nav.agents']])

    // Each tab is a view switch inside the same document.
    await evaluate('window.sameDocument = true')
    for (const id of [...TABS.slice(1), 'topics']) {
      await tap(`[data-testid=mobile-tab-${id}]`)
      await wait(`document.querySelector('.ic-phone-head-title').textContent === ${JSON.stringify(TITLES[id])}`, id)
      const m = await evaluate(`(${measureShell})()`)
      assert.deepEqual([m.current, m.problems, m.overflow], [['mobile-tab-' + id], [], false], id)

      // On every tab: decisions, search, and the sheet with settings, language, theme and sign-out.
      for (const [open, layer] of [['approval-inbox-btn', 'card-deck-stage'], ['topbar-search-trigger', 'command-palette']]) {
        const at = await tap(`[data-testid=${open}]`)
        // On the board the desk button is a worded pill: its own height plus the 40px ::after of the #81 rule.
        const reach = await evaluate(`parseFloat(getComputedStyle(document.querySelector('[data-testid=${open}]'), '::after').height) || 0`)
        assert.ok(at.w >= 40 && Math.max(at.h, reach) >= 40, `${id} ${open} ${JSON.stringify({ ...at, reach })}`)
        await wait(shows(layer))
        await key('Escape')
        await wait(gone(layer))
      }
      await tap('[data-testid=mobile-tab-more]')
      for (const item of ['more-settings', 'locale-en', 'more-theme', 'more-logout']) {
        await waitCssSettled(evaluate, `[data-testid=${item}]`, { signal })
        assert.ok(await evaluate(`(() => { const el = document.querySelector('[data-testid=${item}]'), r = el.getBoundingClientRect()
          return r.width >= 40 && r.height >= 40 && r.left >= 0 && r.right <= innerWidth && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) })()`), `${id} ${item}`)
      }
      assert.deepEqual((await evaluate(`(${measureShell})()`)).current, ['mobile-tab-' + id], 'the sheet moves no highlight')
      await key('Escape')
      await wait(gone('more-sheet'))
      assert.equal(await evaluate("document.querySelector('[data-testid=mobile-tab-more]').ariaExpanded"), 'false')
    }

    // The pages without a tab of their own open from the sheet, and 更多 stays current on them.
    for (const [item, title] of [['schedules', 'nav.schedules'], ['knowledge', 'nav.knowledge'], ['settings', 'nav.settings']]) {
      await tap('[data-testid=mobile-tab-more]')
      await tap(`[data-testid=more-${item}]`)
      await wait(`document.querySelector('.ic-phone-head-title').textContent === ${JSON.stringify(zh[title])}`, item)
      await wait(gone('more-sheet'))
      const m = await evaluate(`(${measureShell})()`)
      assert.deepEqual([m.current, m.problems, m.overflow], [['mobile-tab-more'], [], false], item)
    }

    // The head opens the drawer: projects, topics, the "new" menu (card, topic, project …) and the pages without a tab.
    await tap('.ic-phone-head .ic-mobile-menu-btn')
    await wait(drawerOpen)
    for (const sel of ['.ic-sb-project-toggle', '[data-testid=topic-row-moon]', '.ic-sb-foot .ic-rail-btn:last-child']) {
      await wait(`(() => { const r = document.querySelector('${sel}')?.getBoundingClientRect(); return r?.height >= 40 && r.left >= 0 })()`, sel)
    }
    assert.equal(await evaluate("document.querySelectorAll('.ic-sb-foot .ic-rail-btn').length"), 3)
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

renderTest('#372 topic chat is a detail screen: it keeps the tab bar, goes back to the topic list, and leaves room for composer and keyboard', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap, key }) => {
    const inChat = `${shows('mobile-tabbar')} && ${shows('chat-back')} && !document.querySelector('.ic-topbar')`
    const onList = `${shows('mobile-home')} && ${shows('mobile-tabbar')} && ${gone('chat-back')}`
    const search = () => evaluate("new URLSearchParams(location.search).get('topic')")
    // Header, messages, composer and tab bar share the visible height without covering each other.
    const layout = () => evaluate(`(() => {
      const r = s => document.querySelector(s).getBoundingClientRect()
      const shell = r('.ic-shell'), head = r('.ic-chat-header'), list = r('.ic-chat-messages-wrap'), box = r('.ic-composer'), bar = r('.ic-tabbar'), scroll = document.querySelector('.ic-chat-messages')
      return { shell: shell.bottom, bar: [bar.top, bar.bottom], head: [head.top, head.bottom], list: [list.top, list.bottom], composer: [box.top, box.bottom], h: innerHeight,
        toEnd: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight, overflow: document.documentElement.scrollWidth > innerWidth,
        back: r('[data-testid=chat-back]').width >= 40 && r('[data-testid=chat-back]').height >= 40 }
    })()`)
    const checkLayout = async what => {
      await settleFrames(evaluate)
      await waitFor(async () => (await layout()).toEnd <= 48, what + ': sticks to the last message')
      const m = await layout()
      const where = what + ' ' + JSON.stringify(m)
      assert.ok(m.head[0] >= 0 && m.head[1] <= m.list[0] + 1 && m.list[1] <= m.composer[0] + 1 && Math.abs(m.composer[1] - m.bar[0]) <= 1 && m.bar[1] <= m.h + 0.5 && m.shell <= m.h + 0.5, where)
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

    // The topics tab holds the chat (#423): another tab hides it, 话题 brings it back, 话题 again shows the list.
    const boardShown = `document.querySelector('.ic-workbench')?.dataset.phonePanel === 'board' && ${shows('mobile-tabbar')}`
    await tap('[data-testid=mobile-tab-board]')
    await wait(boardShown)
    assert.equal(await search(), null, 'the board does not name the chat behind it')
    await tap('[data-testid=mobile-tab-topics]')
    await wait(inChat)
    await tap('[data-testid=mobile-tab-topics]')
    await wait(onList)

    // Opened from another page or from the board: back always leads to the topic list.
    for (const [open, there] of [
      [async () => { await tap('[data-testid=mobile-tab-more]'); await tap('[data-testid=more-knowledge]') }, "document.querySelector('[data-testid=mobile-tab-more]').ariaCurrent === 'page'"],
      [() => tap('[data-testid=mobile-tab-board]'), boardShown],
    ]) {
      await open()
      await wait(there)
      await tap('.ic-phone-head .ic-mobile-menu-btn')
      await wait(drawerOpen)
      await tap('[data-testid=topic-row-moon] .ic-nav-item-label')
      await wait(inChat)
      await tap('[data-testid=chat-back]')
      await wait(onList)
    }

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
