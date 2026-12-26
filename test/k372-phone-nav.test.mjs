// @tier unit
// #372 Phone shell, the parts without a page: the history entry of an open chat, the start screen, the badge cap and the
// per-topic counts. The rendered shell is checked in k372-mobile-shell.test.mjs, tabs and layered back in k423-phone-nav.
import test from 'node:test'
import assert from 'node:assert/strict'
import { LAYER, countLabel, createLayers, createPhoneHistory, initialPhoneState } from '../frontend/src/lib/phone-nav.js'
import { topicStats } from '../frontend/src/lib/topic-scope.js'
import { fakeWindow, landed } from './helpers/fake-history.mjs'

// The chat of the phone shell as App.jsx wires it: one layer plus ?topic=.
function chatPage(href, { phone = true } = {}) {
  const win = fakeWindow(href)
  const layers = createLayers()
  const pops = []
  let close = null
  const page = {
    win, pops, layers,
    open(topicId) {
      close ||= layers.open(LAYER.detail, () => { pops.push(''); page.shut() })
      nav.update({ phone, topicId })
    },
    shut() {
      close?.()
      close = null
      nav.update({ phone, topicId: '' })
    },
    chat: () => Boolean(close),
  }
  const nav = createPhoneHistory({ window: win, layers, onForward: id => { pops.push(id); page.open(id) } })
  page.dispose = nav.dispose
  return page
}

test('#372 a chat owns one history entry: the back button and the back key both return to the root screen', async () => {
  const page = chatPage('http://localhost/?theme=dark')
  page.shut()
  page.open('moon')
  await landed()
  assert.deepEqual(page.win.entries(), ['?theme=dark', '?theme=dark&topic=moon'])

  // The button: our own step back is not reported as the user's.
  page.shut()
  await landed()
  assert.equal(page.win.location.search, '?theme=dark')
  assert.deepEqual(page.pops, [])

  // The key, then forward again.
  page.open('moon')
  await landed()
  page.win.history.back()
  await landed()
  assert.equal(page.chat(), false)
  page.win.history.forward()
  await landed()
  assert.deepEqual(page.pops, ['', 'moon'])
  assert.equal(page.chat(), true)
  assert.equal(page.win.entries().length, 2)
  page.dispose()
})

test('#372 a chat opened from a link closes without leaving the site, and a covered chat keeps its entry', async () => {
  const page = chatPage('http://localhost/?topic=moon')
  page.open('moon')
  await landed()
  assert.deepEqual(page.win.entries(), ['', '?topic=moon'], 'the topic list lies underneath')

  let drawer = page.layers.open(LAYER.sheet, () => { drawer(); drawer = null })
  await landed()
  page.win.history.back()
  await landed()
  assert.equal(drawer, null, 'the key closed the drawer above the chat')
  assert.equal(page.chat(), true)
  assert.equal(page.win.location.search, '?topic=moon')

  page.shut()
  await landed()
  assert.equal(page.win.location.search, '')
  assert.equal(page.win.left(), false)
  page.dispose()

  // The desktop layout shows both panes: opening a topic there adds nothing to the history.
  const desk = chatPage('http://localhost/', { phone: false })
  desk.shut()
  desk.open('moon')
  await landed()
  assert.equal(desk.win.entries().length, 1)
  desk.dispose()
})

test('#372 start screen, badge cap and per-topic counts', () => {
  const at = href => initialPhoneState({ location: { href } })
  assert.deepEqual(at('http://localhost/?topic=moon'), { panel: 'topics', chat: 'moon' })
  assert.deepEqual(at('http://localhost/?theme=dark'), { panel: 'topics', chat: '' })
  assert.deepEqual([1, 99, 100].map(countLabel), ['1', '99', '99+'])
  // Finished cards may be paged out, so the kernel's done / total counts win over the loaded cards.
  const todos = [{ id: 'a', topicId: 'moon', phase: 'building' }, { id: 'b', topicId: 'moon', phase: 'done' }]
  assert.deepEqual(topicStats(todos).get('moon'), { active: 1, human: 0, done: 1, total: 2 })
  assert.deepEqual(topicStats(todos, { moon: { done: 7, total: 9 } }).get('moon'), { active: 1, human: 0, done: 7, total: 9 })
})
