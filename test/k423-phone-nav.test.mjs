// @tier unit
// #423 Phone navigation without a page: the five bottom tabs, what a tap does from every screen, and the back key
// closing one layer at a time; and the status on an Agent's card. The rendered shell is checked in k423-mobile-tabs.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { agentStatus } from '../frontend/src/lib/agent-status.js'
import { LAYER, PHONE_TABS, createLayers, createPhoneHistory, phoneTabOf, tapPhoneTab } from '../frontend/src/lib/phone-nav.js'
import { fakeWindow, landed } from './helpers/fake-history.mjs'

test('#423 every page highlights exactly one of the five tabs', () => {
  assert.deepEqual(PHONE_TABS, ['topics', 'board', 'agents', 'quota', 'more'])
  const pages = {
    topics: [{ view: 'workbench', panel: 'topics' }],
    board: [{ view: 'workbench', panel: 'board' }],
    agents: [{ view: 'agents', panel: 'topics' }, { view: 'agents', panel: 'board' }],
    quota: [{ view: 'quota', panel: 'board' }],
    more: ['schedules', 'knowledge', 'settings'].map(view => ({ view, panel: 'topics' })),
  }
  for (const [tab, list] of Object.entries(pages)) {
    for (const page of list) assert.equal(phoneTabOf(page), tab, JSON.stringify(page))
  }
})

test('#423 tapping a tab: other tabs go to their root page, the current one returns to its own, 更多 only opens a sheet', () => {
  const pages = [
    { view: 'workbench', panel: 'topics' }, { view: 'workbench', panel: 'board' },
    { view: 'agents', panel: 'topics' }, { view: 'quota', panel: 'board' }, { view: 'settings', panel: 'topics' },
  ]
  for (const page of pages) {
    for (const tab of PHONE_TABS) {
      const action = tapPhoneTab(page, tab)
      if (tab === 'more') assert.deepEqual(action, { sheet: true })
      else if (tab === phoneTabOf(page)) assert.deepEqual(action, { root: true })
      else assert.equal(phoneTabOf({ ...page, ...action }), tab, 'one tap reaches the page')
      assert.ok(!('chat' in action), 'no tab forgets the open chat, so 话题 can bring it back')
    }
  }
})

// A page whose layers are named; `log` records what the back key closed.
function phonePage(href = 'http://localhost/', { onForward = () => {} } = {}) {
  const win = fakeWindow(href)
  const layers = createLayers()
  const open = new Map()
  const log = []
  const nav = createPhoneHistory({ window: win, layers, onForward })
  const page = {
    win, layers, log, nav,
    show(name, rank, { refuse = false } = {}) {
      open.set(name, layers.open(rank, () => { log.push(name); if (!refuse) page.hide(name) }))
    },
    hide(name) { open.get(name)?.(); open.delete(name) },
    // The chat's layer and its address change in one render, as in App.jsx.
    chat(id) {
      open.set('chat', layers.open(LAYER.detail, () => { log.push('chat'); page.hide('chat'); nav.update({ phone: true, topicId: '' }) }))
      nav.update({ phone: true, topicId: id })
    },
    async back() { win.history.back(); await landed() },
    depth: () => win.history.state?.icDepth,
    names: () => [...open.keys()],
    dispose: nav.dispose,
  }
  nav.update({ phone: true, topicId: '' })
  return page
}

test('#423 back closes the top layer only, whatever order they were opened in', async () => {
  const page = phonePage()
  // Opened out of order on purpose: a card from a notification while a dialog is already up.
  page.show('confirm', LAYER.dialog)
  page.chat('moon')
  page.show('card', LAYER.card)
  page.show('drawer', LAYER.sheet)
  page.show('desk', LAYER.desk)
  page.show('picker', LAYER.dialog)
  await landed()
  assert.equal(page.depth(), 6)
  for (const name of ['picker', 'confirm', 'card', 'desk', 'drawer', 'chat']) {
    await page.back()
    assert.equal(page.log.at(-1), name)
  }
  assert.equal(page.log.length, 6, 'one press, one layer')
  assert.equal(page.depth(), 0)
  assert.equal(page.win.left(), false)
  await page.back()
  assert.equal(page.win.left(), true, 'on a root page the key belongs to the browser again')
  page.dispose()
})

test('#423 a drawer over a root page takes one back, and the page underneath stays', async () => {
  const page = phonePage('http://localhost/?theme=dark')
  await landed()
  page.show('drawer', LAYER.sheet)
  await landed()
  await page.back()
  assert.deepEqual(page.names(), [])
  assert.equal(page.win.left(), false)
  assert.equal(page.win.at(), 0)
  assert.equal(page.win.location.search, '?theme=dark')
  page.dispose()
})

test('#423 closing by button and by the back key end at the same depth, with no dead entry in between', async () => {
  const page = phonePage()
  for (let i = 0; i < 3; i++) {
    page.show('sheet', LAYER.sheet)
    await landed()
    page.hide('sheet')
    await landed()
    page.show('sheet', LAYER.sheet)
    await landed()
    await page.back()
  }
  assert.equal(page.win.at(), 0)
  assert.equal(page.win.history.length, 2, 'the one forward entry is reused')
  // One layer replaced by another in the same turn (更多 → 项目列表) keeps the entry.
  page.show('sheet', LAYER.sheet)
  await landed()
  page.hide('sheet')
  page.show('drawer', LAYER.sheet)
  await landed()
  assert.equal(page.win.at(), 1)
  await page.back()
  assert.deepEqual(page.names(), [])
  assert.equal(page.win.at(), 0)
  // Several at once: a card opens its topic from the desk, all of it closes together.
  page.show('desk', LAYER.desk)
  page.show('card', LAYER.card)
  await landed()
  page.hide('card')
  page.hide('desk')
  await landed()
  assert.equal(page.win.at(), 0)
  await page.back()
  assert.equal(page.win.left(), true)
  page.dispose()
})

test('#423 a layer that refuses to close (unsaved changes) keeps its entry', async () => {
  const page = phonePage()
  page.show('agent', LAYER.detail, { refuse: true })
  await landed()
  await page.back()
  await page.back()
  assert.deepEqual(page.log, ['agent', 'agent'])
  assert.deepEqual(page.names(), ['agent'])
  assert.equal(page.depth(), 1)
  assert.equal(page.win.left(), false)
  page.dispose()
})

test('#423 forward onto a closed sheet returns, forward onto a chat asks for that topic', async () => {
  const asked = []
  const page = phonePage('http://localhost/', { onForward: id => { asked.push(id) } })
  page.show('sheet', LAYER.sheet)
  await landed()
  await page.back()
  page.win.history.forward()
  await landed()
  assert.equal(page.win.at(), 0)
  assert.deepEqual(asked, [])

  page.chat('moon')
  await landed()
  assert.equal(page.win.location.search, '?topic=moon')
  await page.back()
  // The topic is gone by now: nothing opens, so the address goes back to the root page too.
  page.win.history.forward()
  await landed()
  assert.deepEqual(asked, ['moon'])
  assert.equal(page.win.at(), 0)
  assert.equal(page.win.location.search, '')
  page.dispose()
})

test('#423 a link to a heading inside a message neither closes the chat nor breaks the way back', async () => {
  const page = phonePage()
  page.chat('moon')
  await landed()
  page.win.openHash('#limits')
  await landed()
  assert.deepEqual(page.names(), ['chat'])
  assert.equal(page.depth(), 1)
  await page.back()
  assert.deepEqual(page.names(), ['chat'], 'back to where the link was')
  await page.back()
  assert.deepEqual(page.names(), [])
  assert.equal(page.win.left(), false)
  page.dispose()
})

test('#423 a link to a chat keeps its address and gets the topic list underneath', async () => {
  const page = phonePage('http://localhost/?welcome=0&topic=moon&theme=dark')
  page.chat('moon')
  await landed()
  assert.deepEqual(page.win.entries(), ['?welcome=0&theme=dark', '?welcome=0&topic=moon&theme=dark'])
  await page.back()
  assert.deepEqual(page.names(), [])
  assert.equal(page.win.left(), false)
  page.dispose()
})

// The phone layout, turned to the desktop one (a large phone held sideways) and back.
function turnable() {
  const page = phonePage()
  return Object.assign(page, {
    async turn(phone, topicId = '') {
      page.nav.update({ phone, topicId })
      await landed()
    },
  })
}

test('#423 turning to the desktop layout and back never moves through history, and an open chat finds its entry again', async () => {
  const page = turnable()
  page.chat('moon')
  await landed()
  page.hide('chat') // the desktop shows the chat next to the board: no layer
  await page.turn(false)
  page.win.history.replaceState(page.win.history.state, '', '/?topic=moon&from=desktop') // it names its topic itself
  assert.deepEqual([page.win.at(), page.win.steps()], [1, 0], 'a page load that starts now is not cancelled')
  page.chat('moon')
  await landed()
  assert.deepEqual([page.win.at(), page.win.steps(), page.win.history.length], [1, 0, 2])
  assert.equal(page.win.location.search, '?topic=moon&from=desktop')
  await page.back()
  assert.deepEqual([page.names(), page.win.at(), page.win.left()], [[], 0, false])
  await page.back()
  assert.equal(page.win.left(), true)
  page.dispose()
})

test('#423 an entry whose layer closed on the desktop layout serves the next layer and never costs a back press', async () => {
  // Back on the phone layout: a new layer takes the entry, one press closes it, the next one leaves.
  const page = turnable()
  page.show('card', LAYER.card)
  await landed()
  await page.turn(false)
  page.hide('card')
  await landed()
  await page.turn(true)
  assert.deepEqual([page.win.at(), page.win.steps()], [1, 0])
  page.show('drawer', LAYER.sheet)
  await landed()
  assert.equal(page.win.history.length, 2, 'nothing piles up')
  await page.back()
  assert.deepEqual([page.log, page.win.at(), page.win.left()], [['drawer'], 0, false])
  await page.back()
  assert.equal(page.win.left(), true)
  page.dispose()

  // The key pressed right there, with nothing open, on either layout: it leaves the page.
  for (const phone of [true, false]) {
    const bare = turnable()
    bare.show('desk', LAYER.desk)
    bare.show('card', LAYER.card)
    await landed()
    await bare.turn(false)
    bare.hide('card')
    bare.hide('desk')
    await landed()
    if (phone) await bare.turn(true)
    assert.equal(bare.win.at(), 2)
    await bare.back()
    assert.equal(bare.win.left(), true, 'one press, phone layout: ' + phone)
    bare.dispose()
  }

  // Under an open chat the unused entry is passed over as well.
  const chat = turnable()
  chat.chat('moon')
  chat.show('desk', LAYER.desk)
  await landed()
  chat.hide('chat')
  await chat.turn(false)
  chat.hide('desk')
  await landed()
  chat.chat('moon')
  await landed()
  assert.equal(chat.win.at(), 2)
  await chat.back()
  assert.deepEqual([chat.names(), chat.win.left()], [[], false], 'one press closes the chat')
  await chat.back()
  assert.equal(chat.win.left(), true)
  chat.dispose()
})

test('#423 a step back that never lands (a restored tab without the entries below) does not stop the back key', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // What the page has queued runs first, then the clock moves on by `ms`; nothing here waits for real time.
  const pass = async (ms = 0) => {
    for (const tick of [ms, 0, 0, 0]) {
      for (let i = 0; i < 4; i++) await null
      t.mock.timers.tick(tick)
    }
  }
  const page = phonePage()
  page.show('card', LAYER.card)
  await pass()
  page.win.dropBelow()
  page.hide('card')
  await pass()
  assert.deepEqual([page.win.at(), page.depth(), page.win.steps()], [0, 1, 1], 'the step has nowhere to go')
  await pass(1000)
  assert.equal(page.depth(), 0, 'the entry left over is the root page')
  page.show('drawer', LAYER.sheet)
  await pass()
  assert.deepEqual([page.win.at(), page.depth()], [1, 1])
  page.win.history.back()
  await pass()
  assert.deepEqual([page.log, page.win.at()], [['drawer'], 0], 'back works again')
  page.dispose()
})

test('#423 an address without a chat is not rewritten', async () => {
  const page = phonePage('http://localhost/?todo=a,b&q=x%20y#top')
  await landed()
  const close = page.layers.open(LAYER.sheet, () => {})
  await landed()
  assert.deepEqual(page.win.entries(), ['?todo=a,b&q=x%20y#top', '?todo=a,b&q=x%20y#top'])
  close()
  page.dispose()
})

test('#423 a page reloaded with a layer open starts from what is on screen', async () => {
  const win = fakeWindow('http://localhost/')
  win.history.replaceState({ icDepth: 0 }, '', '/')
  win.history.pushState({ icDepth: 1 }, '', '/?topic=moon')
  win.history.pushState({ icDepth: 2 }, '', '/?topic=moon')
  const layers = createLayers()
  const nav = createPhoneHistory({ window: win, layers, onForward: () => {} })
  const closeChat = layers.open(LAYER.detail, () => { closeChat(); nav.update({ phone: true, topicId: '' }) }) // the drawer above it is not back
  nav.update({ phone: true, topicId: 'moon' })
  await landed()
  assert.deepEqual([win.at(), win.steps(), layers.count()], [2, 0, 1], 'loading a page moves nothing')
  win.history.back()
  await landed()
  assert.deepEqual([layers.count(), win.location.search, win.left()], [0, '', false], 'one press closes the chat')
  win.history.back()
  await landed()
  assert.equal(win.left(), true, 'and the next one leaves')
  nav.dispose()
})

test('#423 an Agent card shows the most telling state: running, engine fault, cooling down, idle', () => {
  const engine = (id, state) => ({ id, status: { state } })
  const state = {
    settings: { chiefAgentId: 'chief' },
    harnesses: [engine('a', 'ready'), engine('b', 'needs-auth'), engine('c', 'error')],
    todos: [{ id: 't1', agentId: 'dev' }, { id: 't2', agentId: 'dev', reviewerAgentId: 'rev' }, { id: 't3', agentId: 'dev' }],
    topics: [{ id: 'x', running: true }, { id: 'y', running: true, chiefAgentId: 'dev' }, { id: 'z' }],
    activeBuilds: ['t1'], activeReviews: ['t2'],
  }
  const at = 1000
  const of = (agent, over) => agentStatus({ harness: 'a', ...agent }, { ...state, ...over }, at)
  assert.deepEqual(of({ id: 'dev' }), { kind: 'running', count: 2 }, 'one build and one topic it leads; t3 waits')
  assert.deepEqual(of({ id: 'rev' }), { kind: 'running', count: 1 }, 'a review counts for the reviewer only')
  assert.deepEqual(of({ id: 'chief' }), { kind: 'running', count: 1 }, 'a topic without its own lead belongs to the default one')

  const free = { id: 'free' }
  assert.deepEqual(of(free), { kind: 'idle' })
  assert.deepEqual(of({ ...free, harness: 'b' }), { kind: 'fault', engine: 'needs-auth' })
  const routes = (...ids) => ({ ...free, modelConfigs: ids.map(harness => ({ harness })) })
  assert.deepEqual(of(routes('c', 'b')), { kind: 'fault', engine: 'error' })
  assert.deepEqual(of(routes('c', 'a')), { kind: 'idle' }, 'a usable fallback is no fault')
  assert.deepEqual(of({ ...free, cooldowns: [{ untilMs: at + 1 }] }), { kind: 'cooling' })
  assert.deepEqual(of({ ...free, cooldowns: [{ untilMs: at }] }), { kind: 'idle' }, 'the rest is over')
  assert.deepEqual(agentStatus(free, null, at), { kind: 'idle' }, 'nothing is known yet')
})
