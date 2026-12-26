// @tier render @area shell topics board
// #423 Phone navigation (<= 860px) in a real browser: 话题 / 看板 / 团队 one tap away, the topic list and its filter, the
// chat and the tabs around it, 更多, unsaved Agent edits, and one back press closing one layer.
// The rules themselves are unit-tested in k423-phone-nav.test.mjs. Fixture data is fictional.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { drawerOpen, drawerShut, gone, openPhonePage, shows, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, rpc } from './helpers/real-render.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'
const tab = id => `[data-testid=mobile-tab-${id}]`
const byId = id => `document.querySelector('[data-testid="${id}"]')`
const inChat = `${shows('chat-back')} && ${shows('mobile-tabbar')}`
const onList = `${shows('mobile-home')} && ${gone('chat-back')}`
const onBoard = "document.querySelector('.ic-workbench')?.dataset.phonePanel === 'board'"
const topicParam = "(new URLSearchParams(location.search).get('topic') || '')"
const currentTabs = "[...document.querySelectorAll('.ic-tabbar [aria-current=page]')].map(el => el.dataset.testid.replace('mobile-tab-', ''))"
const depth = 'history.state?.icDepth'

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: 'star-atlas', displayName: '星图手册', autoDispatch: false })
    db.createProject({ id: 'harbor', name: 'harbor-kit', displayName: '港口调度台', autoDispatch: false })
    db.saveAgent({ id: 'agent-builder', name: '织光', role: 'builder' })
    for (let i = 0; i < 18; i++) db.createTopic({ id: 'fill' + i, title: '观测笔记 ' + i, projectId: i % 3 ? 'atlas' : 'harbor' })
    db.createTopic({ id: 'loose', title: '想做的小工具清单' })
    db.createTopic({ id: 'moon', title: '月相日历小组件与离线星表的缓存策略', projectId: 'atlas' })
    for (let i = 0; i < 16; i++) {
      db.appendTopicMessage('moon', { role: i % 2 ? 'assistant' : 'user', content: `第 ${i + 1} 条：先把范围列清楚，再开始动手。\n\n下次打开图鉴，回到上次浏览的星区。` })
    }
    db.createTodo({ id: 'one', projectId: 'atlas', topicId: 'moon', title: '本地月相计算', kind: 'research', phase: 'todo' })
    db.createTodo({ id: 'two', projectId: 'harbor', topicId: 'fill0', title: '排班表导入', kind: 'research', phase: 'done' })
  } finally {
    db.close()
  }
}

renderTest('#423 topics, board and team are one tap away; the topic list fills the first screen and filters what is loaded', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap }) => {
    const pageFacts = () => evaluate(`({ current: ${currentTabs}, overflow: document.documentElement.scrollWidth > innerWidth,
      small: [...document.querySelectorAll('.ic-phone-home :is(button, input, select), .ic-topbar button')].filter(el => el.getClientRects().length
        && Math.max(el.getBoundingClientRect().height, parseFloat(getComputedStyle(el, '::after').height) || 0) < 40).map(el => el.dataset.testid || el.className) })`)
    for (const [width, height, rows] of [[390, 844, 8], [360, 800, 7]]) {
      for (const locale of ['zh', 'en']) {
        await size(width, height)
        await go('', locale)
        await wait(onList)
        // The list starts right under the head and the filter line: no counters above it.
        const list = await evaluate(`(() => {
          const rows = [...document.querySelectorAll('.ic-phone-row')], bar = document.querySelector('.ic-tabbar').getBoundingClientRect().top
          return { top: rows[0].getBoundingClientRect().top, visible: rows.filter(r => r.getBoundingClientRect().bottom <= bar).length }
        })()`)
        assert.ok(list.top < 150 && list.visible >= rows, JSON.stringify({ width, locale, ...list }))
        for (const [id, ready] of [['topics', onList], ['board', onBoard], ['agents', shows('agents-overview')], ['topics', onList]]) {
          await tap(tab(id))
          await wait(`${ready} && String(${currentTabs}) === '${id}'`, `${id} in one tap`)
          assert.deepEqual(await pageFacts(), { current: [id], overflow: false, small: [] }, `${width} ${locale} ${id}`)
        }
      }
    }

    // Filter by text and by project; the note counts, clearing brings everything back.
    await size(390, 844)
    await go()
    const titles = () => evaluate("[...document.querySelectorAll('.ic-phone-row-title > span')].map(el => el.textContent)")
    const all = await titles()
    assert.equal(all.length, 20)
    await tap('[data-testid=mobile-topic-filter]')
    await send('Input.insertText', { text: '笔记 1' })
    await wait("document.querySelectorAll('.ic-phone-row').length === 9")
    assert.ok((await titles()).every(t => t.includes('笔记 1')))
    assert.equal(await evaluate("document.querySelector('.ic-phone-filter-note').textContent"), zh['mobile.filterResult'].replace('{count}', 9))
    const pick = value => evaluate(`(() => { const el = ${byId('mobile-topic-project')}
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, '${value}'); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await pick('harbor')
    await wait("document.querySelectorAll('.ic-phone-row').length === 2") // 12 and 15
    // The filter is still there after a visit to another tab.
    await tap(tab('board'))
    await wait(onBoard)
    await tap(tab('topics'))
    await wait(onList)
    assert.deepEqual([await evaluate(`${byId('mobile-topic-filter')}.value`), (await titles()).length], ['笔记 1', 2])
    await pick('none')
    await tap('[data-testid=mobile-topic-filter-clear]')
    await wait("document.querySelectorAll('.ic-phone-row').length === 20")
    assert.deepEqual(await titles(), all)
  }))

renderTest('#423 a chat keeps the tabs: they leave it and bring it back, back returns to the list where it was, and a missing topic never opens another chat', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap, key, kernel }) => {
    await size(390, 844)
    await go()
    // The list keeps its place while a chat is open.
    await evaluate("document.querySelector('.ic-phone-home').scrollTo({ top: 300, behavior: 'instant' })")
    await wait("document.querySelector('.ic-phone-home').scrollTop === 300")
    const row = await evaluate("[...document.querySelectorAll('.ic-phone-row')].find(r => r.getBoundingClientRect().top > 200).dataset.testid.replace('mobile-topic-', '')")
    await tap(`[data-testid=mobile-topic-${row}]`)
    await wait(`${inChat} && ${topicParam} === '${row}'`)
    await tap('[data-testid=chat-back]')
    await wait(onList)
    assert.equal(await evaluate("document.querySelector('.ic-phone-home').scrollTop"), 300)

    // Tap 话题 on the list: to the top. Then list -> chat -> board -> team -> the same chat -> list.
    await tap(tab('topics'))
    await wait("document.querySelector('.ic-phone-home').scrollTop === 0")
    await tap('[data-testid=mobile-topic-moon]')
    await wait(`${inChat} && ${depth} === 1`)
    assert.deepEqual(await evaluate(currentTabs), ['topics'])
    for (const [id, ready] of [['board', onBoard], ['agents', shows('agents-overview')]]) {
      await tap(tab(id))
      await wait(`${ready} && ${depth} === 0 && !${topicParam}`)
    }
    await tap(tab('topics'))
    await wait(`${inChat} && ${topicParam} === 'moon' && ${depth} === 1`)
    await tap(tab('topics'))
    await wait(`${onList} && ${depth} === 0`)

    // A card opened on the board leads to its own topic.
    await tap(tab('board'))
    await tap('[data-testid=todo-card-one]')
    await wait("!!document.querySelector('.ic-drawer')")
    await waitCssSettled(evaluate, '.ic-drawer')
    assert.ok(await evaluate(`${onBoard} && ${depth} === 1`), 'the card lies over the board')
    await evaluate('history.back()')
    await wait(`!document.querySelector('.ic-drawer') && ${onBoard} && ${depth} === 0`)

    // The keyboard shrinks the visual viewport only (iOS, current Android Chrome). Composer, then tabs, then the keyboard.
    await go('&topic=moon')
    await wait(inChat)
    await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } })
    const chat = () => evaluate(`(() => {
      const box = s => document.querySelector(s).getBoundingClientRect()
      const hit = s => { const r = box(s); return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest(s) }
      const list = document.querySelector('.ic-chat-messages'), bar = box('.ic-tabbar')
      return { gap: Math.round(bar.top - box('.ic-composer').bottom), barBottom: Math.round(bar.bottom), barHeight: Math.round(bar.height), keyboard: document.querySelector('.ic-shell').hasAttribute('data-keyboard'),
        input: hit('.ic-composer-textarea'), send: hit('.ic-send-btn'), tab: hit('.ic-tabbar-item'), fromLatest: Math.round(list.scrollHeight - list.scrollTop - list.clientHeight) }
    })()`)
    await wait("document.querySelector('.ic-tabbar').offsetHeight > 80", 'home indicator')
    await settleFrames(evaluate)
    const rest = await chat()
    assert.deepEqual({ ...rest, barHeight: 0, fromLatest: 0 }, { gap: 0, barBottom: 844, barHeight: 0, keyboard: false, input: true, send: true, tab: true, fromLatest: 0 })
    await evaluate("document.querySelector('.ic-composer-textarea').focus()")
    const visible = height => evaluate(`(() => {
      if (${height}) Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => ${height} })
      else delete visualViewport.height
      visualViewport.dispatchEvent(new Event('resize'))
    })()`)
    await visible(500)
    await wait("document.querySelector('.ic-shell').getBoundingClientRect().height === 500")
    await settleFrames(evaluate, 3)
    const typing = await chat()
    assert.deepEqual({ ...typing, barHeight: 0, fromLatest: 0 }, { gap: 0, barBottom: 500, barHeight: 0, keyboard: true, input: true, send: true, tab: true, fromLatest: 0 })
    assert.equal(rest.barHeight - typing.barHeight, 34, 'the keyboard covers the home indicator, so the bar gives its space back')
    assert.ok(typing.fromLatest <= 48, JSON.stringify(typing))
    // Reading older messages: the keyboard does not pull the chat back to the end.
    await visible(0)
    await wait("document.querySelector('.ic-shell').getBoundingClientRect().height === 844")
    await evaluate("(() => { const l = document.querySelector('.ic-chat-messages'); l.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true })); l.scrollTop = 100 })()")
    await settleFrames(evaluate, 3)
    await visible(500)
    await wait("document.querySelector('.ic-shell').getBoundingClientRect().height === 500")
    await settleFrames(evaluate, 3)
    assert.ok((await chat()).fromLatest > 200)
    await visible(0)
    await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0 } })

    // The open topic is archived in another window, deleted from the drawer, or was never there: the list, not somebody
    // else's chat.
    for (const [id, lose] of [
      ['fill2', () => rpc(kernel.base, 'archive-topic', { id: 'fill2', archived: true })],
      ['fill17', async () => {
        await tap('.ic-chat-header .ic-mobile-menu-btn')
        await wait(drawerOpen)
        await tap('[data-testid=topic-more-fill17]')
        await tap('[data-testid=topic-ctx-delete]')
        await tap('[data-testid=confirm-delete-topic-confirm]')
        await wait(`!${byId('topic-row-fill17')}`)
        if (await evaluate(drawerOpen)) await key('Escape')
      }],
    ]) {
      await go('&topic=' + id)
      await wait(`${inChat} && ${topicParam} === '${id}'`)
      await lose()
      await wait(`${drawerShut} && ${onList} && !${topicParam} && ${depth} === 0`, id + ' is gone')
      assert.equal(await evaluate(`!!${byId('mobile-topic-' + id)}`), false)
    }
    await go('&topic=nowhere')
    await wait(`${onList} && !${topicParam}`)
  }))

renderTest('#423 a number on a tab means something to deal with there: unread replies on 话题, decisions on 看板, never running work', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ evaluate, wait, size, go, tap, key, kernel, dataDir }) => {
    const badges = "JSON.stringify(Object.fromEntries([...document.querySelectorAll('.ic-tabbar-badge')].map(el => [el.dataset.testid.replace('mobile-tab-badge-', ''), el.textContent])))"
    const shown = want => `${badges} === ${JSON.stringify(JSON.stringify(want))}`
    const dots = "[...document.querySelectorAll('.ic-phone-row')].filter(r => r.querySelector('.ic-unread-dot')).map(r => r.dataset.testid.replace('mobile-topic-', '')).sort()"
    // A reply as an engine would leave it: in the kernel's data, announced by the next state change.
    const reply = async (...ids) => {
      const db = openCoreDb({ dataDir })
      try { for (const id of ids) db.appendTopicMessage(id, { role: 'assistant', content: '整理好了，等你有空看一眼。' }) } finally { db.close() }
      for (const id of ids) await rpc(kernel.base, 'update-topic', { id, pinned: true })
    }
    for (const width of [390, 360]) {
      await size(width, 800)
      // Work is running and nothing waits: no number anywhere.
      await go('&counts=2,1,0')
      await wait(onList)
      assert.ok(await evaluate(shown({})), await evaluate(badges))
      assert.equal(await evaluate(`${byId('mobile-tab-agents')}.ariaLabel`), zh['nav.agents'])

      // The badge counts the rows that have a dot, and reading one takes it off.
      await reply('fill3', 'fill4')
      await wait(shown({ topics: '2' }))
      assert.deepEqual(await evaluate(dots), ['fill3', 'fill4'])
      assert.equal(await evaluate(`${byId('mobile-tab-topics')}.ariaLabel`), `${zh['mobile.topics']}，${zh['mobile.badgeUnread'].replace('{count}', 2)}`)
      await tap('[data-testid=mobile-topic-fill3]')
      await wait(`${inChat} && ${shown({ topics: '1' })}`)

      // A chat behind the board is not being read: its reply counts until the tab brings it back.
      await tap(tab('board'))
      await wait(onBoard)
      await reply('fill3')
      await wait(shown({ topics: '2' }))
      await tap(tab('topics'))
      await wait(`${inChat} && ${topicParam} === 'fill3' && ${shown({ topics: '1' })}`)
      await tap('[data-testid=chat-back]')
      await tap('[data-testid=mobile-topic-fill4]')
      await wait(`${inChat} && ${shown({})}`)

      // Decisions: the number on 看板 leads to a page whose head says the same and opens the Wish Desk.
      await go('&counts=2,1,3')
      await wait(shown({ board: '3' }))
      await tap(tab('board'))
      await wait(onBoard)
      const pill = await evaluate(`(() => { const el = ${byId('approval-inbox-btn')}, title = document.querySelector('.ic-phone-head-title').getBoundingClientRect(), r = el.getBoundingClientRect()
        return { text: el.innerText.replace(/\\s/g, ''), clear: r.left > title.x && r.right <= innerWidth, hit: parseFloat(getComputedStyle(el, '::after').height), overflow: document.documentElement.scrollWidth > innerWidth } })()`)
      assert.deepEqual(pill, { text: zh['approvalInbox.pending'] + 3, clear: true, hit: 40, overflow: false })
      await tap('[data-testid=approval-inbox-btn]')
      await wait(shows('card-deck-stage'))
      await key('Escape')
      await wait(`${gone('card-deck-stage')} && ${onBoard}`)
    }
  }))

renderTest('#423 one back press closes one layer, and closing by button leaves the same history', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ evaluate, wait, size, go, tap, key }) => {
    await size(390, 844)
    await go()
    await wait(`${onList} && ${depth} === 0`)
    const here = await evaluate('location.href')
    const length = () => evaluate('history.length')
    const back = () => evaluate('history.back()')
    const openDrawer = async () => {
      await tap('.ic-phone-head .ic-mobile-menu-btn')
      await wait(`${drawerOpen} && ${depth} === 1`)
    }

    // The bug: on a root page the drawer had no entry, so back left the page as well.
    await openDrawer()
    const grown = await length()
    await back()
    await wait(`${drawerShut} && ${depth} === 0`)
    assert.ok(await evaluate(`location.href === ${JSON.stringify(here)} && ${onList}`))
    for (const close of [() => key('Escape'), () => evaluate("document.querySelector('.ic-mobile-scrim').click()"), back]) {
      await openDrawer()
      await close()
      await wait(`${drawerShut} && ${depth} === 0`)
      assert.equal(await length(), grown, 'the next layer reuses the entry: nothing piles up')
    }

    // Chat, sheet, desk, card and a dialog, one press each.
    await tap('[data-testid=mobile-topic-moon]')
    await wait(`${inChat} && ${depth} === 1`)
    await tap(tab('more'))
    await wait(`${shows('more-sheet')} && ${depth} === 2`)
    await back()
    await wait(`${gone('more-sheet')} && ${inChat} && ${depth} === 1`)
    await tap(tab('more'))
    await tap('[data-testid=more-deck]')
    await wait(`${gone('more-sheet')} && ${shows('card-deck-stage')} && ${depth} === 2`)
    await back()
    await wait(`${gone('card-deck-stage')} && ${inChat} && ${depth} === 1`)
    // Escape on the desk is answered once: the desk goes, the chat under it stays.
    await tap(tab('more'))
    await tap('[data-testid=more-deck]')
    await wait(`${gone('more-sheet')} && ${shows('card-deck-stage')} && ${depth} === 2`)
    await key('Escape')
    await wait(`${gone('card-deck-stage')} && ${depth} === 1`)
    await settleFrames(evaluate, 3)
    assert.ok(await evaluate(`${inChat} && ${topicParam} === 'moon' && ${depth} === 1`), 'Escape closed the desk only')
    await back()
    await wait(`${onList} && ${depth} === 0`)

    await tap(tab('board'))
    await wait(onBoard)
    await tap('[data-testid=todo-card-one]')
    await wait(`!!document.querySelector('.ic-drawer') && ${depth} === 1`)
    await tap('[data-testid=btn-delete-todo]')
    await wait(`!!document.querySelector('.ic-confirm, [role=alertdialog]') && ${depth} === 2`)
    await back()
    await wait(`!document.querySelector('.ic-confirm, [role=alertdialog]') && !!document.querySelector('.ic-drawer') && ${depth} === 1`)
    await back()
    await wait(`!document.querySelector('.ic-drawer') && ${onBoard} && ${depth} === 0`)
    assert.ok(await evaluate(`${onBoard} && !!${byId('todo-card-one')}`), 'nothing was deleted')
  }))

renderTest('#423 a large phone turned sideways gets the desktop layout: a page opened right then still loads, and the way back is the same afterwards', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap }) => {
    // history.go() on the turn would cancel the load that follows it (#350 and #297 failed on that, not every time).
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const go = history.go
      window.steps = 0
      history.go = function (n) { window.steps++; return go.call(this, n) }
    })()` })
    for (let i = 0; i < 6; i++) {
      await size(390, 844)
      await go('&topic=moon')
      await wait(`${inChat} && ${depth} === 1`)
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await go('&todo=two') // waits for its own address
    }

    // There and back with a chat open: same chat, same entry, one press to the list.
    await size(390, 844)
    await go()
    await tap('[data-testid=mobile-topic-moon]')
    await wait(`${inChat} && ${depth} === 1`)
    const length = await evaluate('history.length')
    await size(932, 430)
    await wait(`${gone('mobile-tabbar')} && ${topicParam} === 'moon'`)
    await settleFrames(evaluate, 3)
    assert.equal(await evaluate('window.steps'), 0, 'turning the phone moves nothing')
    await size(390, 844)
    await wait(`${inChat} && ${topicParam} === 'moon' && ${depth} === 1`)
    await settleFrames(evaluate, 3)
    assert.deepEqual(await evaluate('[history.length, window.steps]'), [length, 0])

    // A reload keeps the chat on its entry as well.
    await evaluate('window.before = true')
    await send('Page.reload')
    await wait(`!window.before && ${inChat} && ${topicParam} === 'moon' && ${depth} === 1`)
    await settleFrames(evaluate, 3)
    assert.deepEqual(await evaluate('[history.length, window.steps]'), [length, 0])
    await evaluate('history.back()')
    await wait(`${onList} && ${depth} === 0 && !${topicParam}`)
  }))

renderTest('#423 更多 reaches every other page and action within two taps, by keyboard too', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ evaluate, wait, size, go, tap, key }) => {
    for (const [width, height] of [[390, 844], [360, 640]]) {
      await size(width, height)
      await go('&auth=1&counts=0,0,3')
      const open = async () => {
        await tap(tab('more'))
        await wait(`${byId('mobile-tab-more')}.ariaExpanded === 'true'`)
        await waitCssSettled(evaluate, '[data-testid=more-sheet]')
      }
      // Two taps from the topic list: 更多, then the entry.
      for (const [id, there, leave] of [
        ['deck', shows('card-deck-stage'), () => key('Escape')],
        ['search', shows('command-palette'), () => key('Escape')],
        ['new-todo', "!!document.querySelector('.ic-modal')", () => key('Escape')],
        ['projects', `${drawerOpen} && document.querySelector('.ic-sb-project-toggle').ariaExpanded === 'true'`, () => key('Escape')],
        ['schedules', "document.querySelector('[data-view-panel]').dataset.viewPanel === 'schedules'"],
        ['knowledge', "document.querySelector('[data-view-panel]').dataset.viewPanel === 'knowledge'"],
        ['settings', "document.querySelector('[data-view-panel]').dataset.viewPanel === 'settings'"],
      ]) {
        await open()
        await tap(`[data-testid=more-${id}]`)
        await wait(`${there} && ${gone('more-sheet')}`, id)
        if (!leave) assert.deepEqual(await evaluate(currentTabs), ['more'], id)
        await leave?.()
        await wait(`${depth} === 0`, id + ' closed')
        await tap(tab('topics'))
        await wait(onList)
      }

      // Focus moves in, stays in, and comes back; Escape and the scrim close the sheet only.
      await open()
      assert.ok(await evaluate(`${byId('more-sheet')}.contains(document.activeElement)`))
      const seen = new Set()
      for (let i = 0; i < 15; i++) {
        await key('Tab', 9)
        const at = await evaluate(`${byId('more-sheet')}.contains(document.activeElement) && document.activeElement.dataset.testid`)
        assert.ok(at, 'Tab stays in the sheet')
        seen.add(at)
      }
      assert.ok(['more-deck', 'more-settings', 'more-theme', 'more-logout'].every(id => seen.has(id)), [...seen].join())
      await key('Escape')
      await wait(`${gone('more-sheet')} && document.activeElement === ${byId('mobile-tab-more')} && ${onList}`)
      await open()
      await evaluate(`${byId('more-scrim')}.click()`)
      await wait(`${gone('more-sheet')} && ${depth} === 0 && ${onList}`)

      // Language and theme change under the open sheet.
      await open()
      await tap('[data-testid=locale-en]')
      await wait("document.documentElement.lang.startsWith('en')")
      await tap('[data-testid=locale-zh]')
      await wait("document.documentElement.lang.startsWith('zh')")
      await tap('[data-testid=more-theme]')
      await wait("document.documentElement.dataset.theme === 'dark'")
      assert.ok(await evaluate(shows('more-sheet')))
    }

    // A new topic from the sheet opens its chat.
    await go()
    await tap(tab('more'))
    await tap('[data-testid=more-new-topic]')
    await wait(`${inChat} && !!${topicParam} && ${topicParam} !== 'moon' && ${depth} === 1`)
  }))

renderTest('#423 team page: status on every card, and unsaved edits hold every way out until they are discarded', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap, key }) => {
    await size(390, 844)
    await go()
    await openPhonePage({ evaluate, wait }, 'agents')
    await wait(shows('agents-overview'))
    const states = await evaluate("[...document.querySelectorAll('[data-testid^=agent-list-item-]')].map(el => el.querySelector('.ic-agent-status')?.textContent || '')")
    assert.ok(states.length >= 3 && states.every(Boolean), JSON.stringify(states))

    await tap('[data-testid=agent-list-item-agent-builder]')
    await wait(`${shows('agents-detail-pane')} && ${depth} === 1`)
    await tap('[data-testid=btn-agent-back]')
    await wait(`${shows('agents-overview')} && ${depth} === 0`)
    await tap('[data-testid=agent-list-item-agent-builder]')
    await wait(shows('agents-detail-pane'))
    await tap('[data-testid=input-agent-name]')
    await key('End', 35)
    await send('Input.insertText', { text: '草稿' })
    const draft = `${byId('input-agent-name')}?.value === '织光草稿'`
    await wait(draft)

    // Another tab, a page from 更多 and a topic from the drawer all ask; staying keeps page, draft and highlight.
    const dialog = `!!${byId('confirm-leave-dirty-view')}`
    for (const leave of [
      () => tap(tab('board')),
      () => tap(tab('topics')),
      async () => { await tap(tab('more')); await tap('[data-testid=more-knowledge]') },
      async () => { await tap('.ic-mobile-menu-btn'); await wait(drawerOpen); await tap('[data-testid=topic-row-moon] .ic-nav-item-label') },
    ]) {
      await leave()
      await wait(dialog, 'asks before leaving')
      await key('Escape')
      await wait(gone('confirm-leave-dirty-view'))
      assert.ok(await evaluate(`${shows('agents-detail-pane')} && ${draft} && String(${currentTabs}) === 'agents'`), 'still on the draft')
      if (await evaluate(drawerOpen)) await key('Escape')
      await wait(`${drawerShut} && ${depth} === 1`)
    }
    // The back key does not throw the draft away either, and still works afterwards.
    await evaluate('history.back()')
    await wait(`${shows('agents-detail-pane')} && ${draft} && ${depth} === 1 && document.querySelectorAll('.ic-agents-detail .ic-btn.danger, [data-testid=agents-detail-pane] .ic-btn.danger').length > 0`, 'back asks too')
    assert.ok(await evaluate(draft))

    await tap(tab('board'))
    await wait(dialog)
    await tap('[data-testid=confirm-leave-dirty-view-confirm]')
    await wait(`${onBoard} && ${depth} === 0`)
    await tap(tab('agents'))
    await wait(shows('agents-overview'))
    await tap('[data-testid=agent-list-item-agent-builder]')
    await wait(`${byId('input-agent-name')}?.value === '织光'`, 'the draft is gone, the name is not')
  }))
