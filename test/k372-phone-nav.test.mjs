// @tier unit
// #372 Phone shell, the parts without a page: the history entry of an open chat, the start screen, the badge cap and the
// per-topic counts. The rendered shell is checked in k372-mobile-shell.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { countLabel, createPhoneChatHistory, initialPhonePanel } from '../frontend/src/lib/phone-nav.js'
import { topicStats } from '../frontend/src/lib/topic-scope.js'

// A session history with asynchronous traversal, like a browser: back() lands on the next turn.
function fakeWindow(href) {
  const entries = [{ url: new URL(href), state: null }]
  let at = 0
  const listeners = new Set()
  const go = step => queueMicrotask(() => {
    if (!entries[at + step]) return
    at += step
    for (const fn of listeners) fn({ state: entries[at].state })
  })
  return {
    entries: () => entries.map(e => e.url.search),
    location: { get href() { return entries[at].url.href }, get search() { return entries[at].url.search } },
    history: {
      get state() { return entries[at].state },
      pushState(state, _title, url) { entries.splice(++at, Infinity, { url: new URL(url, entries[at - 1].url), state }) },
      replaceState(state, _title, url) { entries[at] = { url: new URL(url, entries[at].url), state } },
      back: () => go(-1),
      forward: () => go(1),
    },
    addEventListener: (type, fn) => type === 'popstate' && listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn),
  }
}
const landed = () => new Promise(resolve => setImmediate(resolve))
const chat = topicId => ({ phone: true, open: true, topicId })
const root = { phone: true, open: false, topicId: '' }

test('#372 a chat owns one history entry: the back button and the back key both return to the root screen', async () => {
  const win = fakeWindow('http://localhost/?theme=dark')
  const pops = []
  const nav = createPhoneChatHistory({ window: win, onPop: id => { pops.push(id); return false } })
  nav.sync(root)
  nav.sync(chat('moon'))
  assert.deepEqual(win.entries(), ['?theme=dark', '?theme=dark&topic=moon'])

  // The button: our own step back is not reported as the user's.
  nav.sync(root)
  await landed()
  assert.equal(win.location.search, '?theme=dark')
  assert.deepEqual(pops, [])

  // The key, then forward again.
  nav.sync(chat('moon'))
  win.history.back()
  await landed()
  nav.sync(root)
  win.history.forward()
  await landed()
  assert.deepEqual(pops, ['', 'moon'])
  assert.equal(win.entries().length, 2)
  nav.dispose()
})

test('#372 a chat opened from a link closes without leaving the site, and a covered chat keeps its entry', async () => {
  const win = fakeWindow('http://localhost/?topic=moon')
  const link = createPhoneChatHistory({ window: win, onPop: () => false })
  link.sync(chat('moon'))
  link.sync(root)
  await landed()
  assert.deepEqual(win.entries(), [''], 'only ?topic= is dropped')
  link.dispose()

  const covered = createPhoneChatHistory({ window: win, onPop: () => true })
  covered.sync(root)
  covered.sync(chat('moon'))
  win.history.back()
  await landed()
  assert.equal(win.location.search, '?topic=moon', 'the key closed a drawer above the chat')
  covered.dispose()

  // The desktop layout shows both panes: opening a topic there adds nothing to the history.
  const desk = fakeWindow('http://localhost/')
  const wide = createPhoneChatHistory({ window: desk, onPop: () => false })
  wide.sync({ phone: false, open: false })
  wide.sync({ phone: false, open: true, topicId: 'moon' })
  assert.equal(desk.entries().length, 1)
})

test('#372 start screen, badge cap and per-topic counts', () => {
  const at = href => initialPhonePanel({ location: { href } })
  assert.equal(at('http://localhost/?topic=moon'), 'chat')
  assert.equal(at('http://localhost/?theme=dark'), 'home')
  assert.deepEqual([1, 99, 100].map(countLabel), ['1', '99', '99+'])
  // Finished cards may be paged out, so the kernel's done / total counts win over the loaded cards.
  const todos = [{ id: 'a', topicId: 'moon', phase: 'building' }, { id: 'b', topicId: 'moon', phase: 'done' }]
  assert.deepEqual(topicStats(todos).get('moon'), { active: 1, human: 0, done: 1, total: 2 })
  assert.deepEqual(topicStats(todos, { moon: { done: 7, total: 9 } }).get('moon'), { active: 1, human: 0, done: 7, total: 9 })
})
