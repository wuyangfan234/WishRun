// @tier render @area shell cards
// #428 A toast that is on screen while the Wish Desk is open leaves the desk's top bar alone: on a phone it sits right
// below the bar, so refresh and close can be seen and pressed while the message is still there. Fixture data is fictional.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { gone, shows, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'
const LONG = '没有建成新话题：数据目录所在的磁盘只剩 12 MB，先清理空间再重试。已经写好的草稿还在输入框里，不会丢失。'

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: 'star-atlas', displayName: '星图手册', autoDispatch: false })
    db.createTopic({ id: 'moon', title: '月相日历小组件', projectId: 'atlas' })
    for (const title of ['离线星表多久检查一次更新', '观测点图标用哪一套']) {
      db.createCard({ kind: 'decision', projectId: 'atlas', topicId: 'moon', title, questions: [{ id: 'q', prompt: title, options: [{ id: 'a', label: '方案一' }, { id: 'b', label: '方案二' }] }] })
    }
  } finally {
    db.close()
  }
}

// A toast stays until the test lets it go, so no measurement races its 4.2 seconds. `refuse` makes the next new topic fail.
function pageSetup() {
  const setTimeout0 = window.setTimeout
  const held = []
  window.setTimeout = (fn, ms, ...args) => (ms === 4200 ? -held.push(fn) : setTimeout0(fn, ms, ...args))
  window.expireToasts = () => held.splice(0).map(fn => fn()).length
  const fetch0 = window.fetch
  window.fetch = async (...args) => {
    if (!window.refuse || args[0] !== '/api/rpc/create-topic') return fetch0(...args)
    const error = window.refuse
    window.refuse = ''
    return Response.json({ ok: false, error }, { status: 500 })
  }
  // Every time the desk opens or closes: where the toasts are in that very commit, and what moves them.
  window.moves = []
  new MutationObserver(() => {
    const el = document.querySelector('.ic-toasts')
    if (el) window.moves.push({ desk: el.hasAttribute('data-desk-open'), top: el.getBoundingClientRect().top, moving: el.getAnimations().map(a => a.transitionProperty) })
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-desk-open'] })
}

// The close button is hit in its middle and 2px inside each edge; so are refresh and the tabs in their middle.
const FACTS = `(() => {
  const byId = id => document.querySelector('[data-testid="' + id + '"]')
  const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
  const hits = (el, x, y) => el.contains(document.elementFromPoint(x, y))
  const middle = el => { const r = box(el); return hits(el, (r.left + r.right) / 2, (r.top + r.bottom) / 2) }
  const close = byId('deck-close-btn'), c = box(close), x = (c.left + c.right) / 2, y = (c.top + c.bottom) / 2
  const points = { middle: [x, y], left: [c.left + 2, y], right: [c.right - 2, y], top: [x, c.top + 2], bottom: [x, c.bottom - 2] }
  const toasts = [...document.querySelectorAll('.ic-toast')], text = document.querySelector('.ic-toast-text')
  const t = toasts.length === 1 ? box(toasts[0]) : null
  return {
    covered: Object.keys(points).filter(k => !hits(close, ...points[k]))
      .concat(['deck-refresh-btn', 'deck-tab-open', 'deck-tab-put-aside', 'deck-tab-closed'].filter(id => !middle(byId(id)))),
    toasts: toasts.length, text: text?.innerText, toast: t, bar: box(document.querySelector('.ic-deck-topbar')), close: c,
    readable: !!t && t.left >= 0 && t.right <= innerWidth && t.bottom <= innerHeight && middle(text) && middle(toasts[0].querySelector('button'))
      && getComputedStyle(toasts[0]).opacity === '1' && text.scrollWidth <= text.clientWidth && text.scrollHeight <= text.clientHeight,
    overflow: document.documentElement.scrollWidth > innerWidth,
  }
})()`

renderTest('#428 手机：新建话题的提示还在屏时打开许愿台，关闭、刷新和页签都看得见点得到，提示仍完整可读', { skip, timeout: 110_000 },
  signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap }) => {
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageSetup})()` })
    const motion = value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
    const toastTop = "document.querySelector('.ic-toasts').getBoundingClientRect().top"
    const still = "document.querySelector('.ic-toasts').getAnimations({ subtree: true }).every(a => a.playState !== 'running')"
    // The way of the report: 更多 → 新话题, and 更多 → 许愿台 while its toast is there.
    const pick = async tile => {
      await wait(gone('more-sheet'))
      await tap('[data-testid=mobile-tab-more]')
      await waitCssSettled(evaluate, '[data-testid=more-sheet]') // tap() waits for the tile, not for the sheet that slides it
      await tap(`[data-testid=more-${tile}]`)
    }
    const newTopic = async refuse => {
      await evaluate(`window.refuse = ${JSON.stringify(refuse || '')}`)
      await pick('new-topic')
      await wait(`document.querySelector('.ic-toast-text')?.innerText === ${JSON.stringify(refuse || zh['app.topicCreated'])}`)
    }
    const openDesk = async () => {
      await pick('deck')
      await wait(shows('deck-close-btn'))
      await waitCssSettled(evaluate, '[data-testid=card-deck-stage]')
      await wait(still)
      await settleFrames(evaluate)
    }

    for (const [width, height] of [[320, 640], [390, 844]]) {
      for (const [what, refuse, reduced] of [['short', '', false], ['long', LONG, true]]) {
        const label = `${width}×${height} ${what}`
        await size(width, height)
        await motion(reduced ? 'reduce' : 'no-preference')
        await go()
        await newTopic(refuse)
        await wait(still)
        const rest = await evaluate(toastTop)
        await openDesk()

        const facts = await evaluate(FACTS)
        assert.deepEqual(facts.covered, [], `${label}: ${JSON.stringify(facts)}`)
        assert.deepEqual([facts.toasts, facts.text, facts.readable, facts.overflow], [1, refuse || zh['app.topicCreated'], true, false], `${label}: ${JSON.stringify(facts)}`)
        assert.ok(facts.toast.top >= facts.bar.bottom && facts.toast.top - facts.bar.bottom <= 16, `${label}: right below the bar ${JSON.stringify(facts)}`)
        // It was out of the way from the first frame of the desk, not after a slide across the close button.
        assert.deepEqual(await evaluate('window.moves'), [{ desk: true, top: facts.toast.top, moving: [] }], label)

        // A status bar over the page (installed on a phone with a notch) does not push the toast back over the bar.
        await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } })
        await settleFrames(evaluate)
        assert.deepEqual((await evaluate(FACTS)).covered, [], `${label} with insets`)
        await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0 } })
        await settleFrames(evaluate)

        // A real press on the button closes the desk while the toast is still there, and the toast goes back to its place.
        await tap('[data-testid=deck-close-btn]')
        await wait(gone('card-deck-stage'))
        const back = (await evaluate('window.moves')).slice(1)
        assert.deepEqual(back.map(m => [m.desk, m.moving]), [[false, reduced ? [] : ['top']]], `${label}: ${JSON.stringify(back)}`)
        await wait(`${still} && ${toastTop} === ${rest}`)
        assert.equal(await evaluate("document.querySelectorAll('.ic-toast').length"), 1)
        assert.equal(await evaluate('window.expireToasts()'), 1)
        await wait("!document.querySelector('.ic-toast')")
      }
    }
  }))

renderTest('#428 桌面：提示仍在许愿台顶栏一侧的原位置，不加过渡', { skip, timeout: 60_000 },
  signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap }) => {
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageSetup})()` })
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await size(1280, 900)
    await go()
    await tap('[data-testid=sidebar-new-btn]')
    await tap('[data-testid=new-menu-topic]')
    await wait(`document.querySelector('.ic-toast-text')?.innerText === ${JSON.stringify(zh['app.topicCreated'])}`)
    const place = () => evaluate("(cs => [cs.top, cs.right, cs.bottom, cs.transitionDuration])(getComputedStyle(document.querySelector('.ic-toasts')))")
    const [, right, bottom, duration] = await place()
    assert.deepEqual([right, bottom, duration], ['20px', '20px', '0s'])
    await tap('[data-testid=approval-inbox-btn]')
    await wait(shows('deck-close-btn'))
    await waitCssSettled(evaluate, '[data-testid=card-deck-stage]')
    await waitCssSettled(evaluate, '.ic-toast')
    const facts = await evaluate(FACTS)
    assert.deepEqual([facts.covered, facts.toasts, facts.readable, facts.overflow], [[], 1, true, false], JSON.stringify(facts))
    const [top, deskRight, , deskDuration] = await place()
    assert.deepEqual([top, deskRight, deskDuration], ['8px', '180px', '0s'])
  }))
