// @tier render @area topics
// Sidebar unread-reply dot and "needs a look" filter guard (PR #30).
// 1. Pure helpers in frontend/src/lib/topic-unread.js: the first-run baseline and its floor, the unread rule and the
//    reply order, replies a tail window hides, marking read only on a visible workbench, pending kept separate,
//    storage fallbacks, trimming and tabs that never undo each other, marking read that settles at the cursor limit.
// 2. Wiring: App owns the read state and the decision (WorkbenchView remounts on every view switch and stays out of
//    it), the sidebar dot / filter / rail (with #210 error mark priority), CSS before #81 (and before #210's block)
//    that wins over the idle-row and phone slot rules, paired zh/en i18n.
// 3. Real Chromium on an in-process kernel: replies landing in other topics (through #188 delta sync), a notice
//    after a reply, #210 fault-mark precedence in the 10px slot, a running topic, the filter (all + project scope),
//    other views and a hidden page keeping the dot, reload, the rail, 1440 zh/en light/dark + #212 196px narrow
//    sidebar, 390 / 320 phones (44px rows, one-line head, no overflow), and 500-cursor store settlement on a live page.
// Set IC_K213_EVIDENCE=1 to write screenshots & DOM/geometry report.json into evidence/k213-pr30/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import * as unread from '../frontend/src/lib/topic-unread.js'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { DESKTOP_MOUSE_ARGS, findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(repo, rel), 'utf8')
// Source assertions print the pattern, not the whole file, when they fail.
const has = (src, re, msg) => assert.ok(re.test(src), msg || `missing ${re}`)
const hasNot = (src, re, msg) => assert.ok(!re.test(src), msg || `unexpected ${re}`)

const evidenceDir = process.env.IC_K213_EVIDENCE === '1' ? evidenceOut('k213-pr30') : ''

function memStore(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)) },
    removeItem: k => { data.delete(k) },
  }
}
const brokenStore = {
  getItem() { throw new Error('SecurityError') },
  setItem() { throw new Error('QuotaExceededError') },
}

const msg = (id, role, createdAt) => ({ id, role, createdAt, content: 'x' })
const topic = (id, messages, extra = {}) => ({
  id,
  title: id,
  messages,
  lastMessageAt: messages.length ? messages[messages.length - 1].createdAt : 0,
  ...extra,
})
const cursorsOf = topics => ({ v: 1, floor: 0, topics })

test('unreadTopicIds: the rows and every number that counts them use one set', () => {
  const topic = (id, at, extra = {}) => ({ id, messages: at ? [{ id: 'm-' + id, role: 'assistant', createdAt: at }] : [], ...extra })
  const cursors = { v: 1, floor: 100, topics: { read: { id: 'm-read', at: 200 } } }
  const topics = [topic('new', 200), topic('read', 200), topic('old', 50), topic('busy', 200), topic('gone', 200, { archived: true }), topic('hidden', 0), topic('empty', 0)]
  // `hidden`: a notice covers the reply in the snapshot, the page still remembers it.
  const replies = { hidden: { id: 'm-hidden', at: 300 } }
  const ids = unread.unreadTopicIds(topics, { cursors, replies, runningOf: tp => tp.id === 'busy' })
  assert.deepEqual([...ids], ['new', 'hidden'])
  assert.equal(unread.unreadTopicIds(topics, { cursors: null }).size, 0, 'nothing is unread before the baseline')
  assert.equal(unread.unreadTopicIds(null).size, 0)
})

test('first run: an empty store seeds every live topic as read; later pages and archived topics never light up', () => {
  assert.equal(unread.TOPIC_READ_CURSORS_KEY, 'infinite-code:topic-read-cursors')
  const st = memStore()
  assert.equal(unread.readTopicReadCursors(st), null, 'nothing stored: the caller seeds')
  const topics = [
    topic('t1', [msg('m1', 'assistant', 1000)]),
    topic('t2', [msg('m2', 'chief', 2000)]),
    topic('t3', [msg('m3', 'user', 3000)]),
    topic('t4', [msg('m4', 'assistant', 4000)], { archived: true }),
  ]
  const seeded = unread.writeTopicReadCursors(unread.seedTopicReadCursors(topics, { now: 5000 }), st)
  assert.deepEqual(Object.keys(seeded.topics).sort(), ['t1', 't2'], 'archived and reply-less topics get no cursor')
  assert.equal(seeded.floor, 5000, 'floor = the snapshot time')
  for (const tp of topics) assert.equal(unread.isTopicUnread(tp, seeded), false, tp.id)
  assert.equal(unread.isTopicUnread(topic('later-page', [msg('m9', 'assistant', 900)]), seeded), false, 'a topic the seed never saw')
  assert.deepEqual(unread.readTopicReadCursors(st), seeded, 'persisted under the documented key')
  assert.equal(unread.isTopicUnread(topics[0], null), false, 'not seeded yet: nothing is unread')
})

test('unread: a reply after the cursor, or a topic born after the baseline; replies order by time, then id', () => {
  const t1 = topic('t1', [msg('m1', 'assistant', 1000)])
  const cursors = unread.seedTopicReadCursors([t1], { now: 1500 })
  assert.equal(unread.isTopicUnread(t1, cursors), false)
  const newer = topic('t1', [msg('m1', 'assistant', 1000), msg('u1', 'user', 2000), msg('m2', 'assistant', 2100)])
  assert.equal(unread.isTopicUnread(newer, cursors), true)
  assert.equal(unread.isTopicUnread(topic('t1', [msg('m0', 'assistant', 500)]), cursors), false, 'an older reply never lights it')
  // Same millisecond: the greater id is the newer reply, so every tab agrees on the order.
  assert.equal(unread.isTopicUnread(topic('t1', [msg('m1z', 'assistant', 1000)]), cursors), true)
  assert.equal(unread.isTopicUnread(topic('t1', [msg('m1', 'assistant', 1000), msg('m0z', 'assistant', 1000)]), cursors), false)
  assert.deepEqual(unread.latestTopicReply(topic('x', [msg('b', 'assistant', 7), msg('a', 'assistant', 7)])), { id: 'b', at: 7 })
  assert.equal(unread.isTopicUnread(topic('fresh', [msg('u', 'user', 1600), msg('r', 'assistant', 1700)]), cursors), true, 'born after the baseline')
  assert.equal(unread.isTopicUnread(topic('empty', []), cursors), false)
  // A reply without its own time uses the topic's lastMessageAt.
  assert.equal(unread.isTopicUnread({ id: 't1', messages: [{ id: 'm5', role: 'assistant' }], lastMessageAt: 3000 }, cursors), true)
  assert.equal(unread.isReplyAfter({ id: 'a', at: 2 }, null), true)
  assert.equal(unread.isReplyAfter(null, { id: 'a', at: 2 }), false)
  assert.deepEqual(unread.newerReply({ id: 'a', at: 2 }, { id: 'b', at: 1 }), { id: 'a', at: 2 })
  assert.deepEqual(unread.newerReply(null, { id: 'b', at: 1 }), { id: 'b', at: 1 })
  assert.equal(unread.newerReply(null, null), null)
})

test('replies: assistant and chief messages count (executor replies too); user and system messages never do', () => {
  assert.equal(unread.isReplyMessage(msg('a', 'assistant', 1)), true)
  assert.equal(unread.isReplyMessage(msg('c', 'chief', 1)), true)
  assert.equal(unread.isReplyMessage({ ...msg('e', 'assistant', 1), meta: { role: 'executor' } }), true)
  assert.equal(unread.isReplyMessage(msg('u', 'user', 1)), false)
  assert.equal(unread.isReplyMessage(msg('s', 'system', 1)), false)
  const tp = topic('t', [msg('a', 'assistant', 10), msg('u', 'user', 20), msg('s', 'system', 30)])
  assert.deepEqual(unread.latestTopicReply(tp), { id: 'a', at: 10 })
  assert.equal(unread.isTopicUnread(tp, cursorsOf({ t: { id: 'a', at: 10 } })), false, 'your own message or a notice is no reply')
})

test('tail windows: a notice after a reply keeps the remembered reply; a full window is authoritative', () => {
  const reply = topic('t', [msg('r2', 'assistant', 20)], { messagesWindow: 'tail' })
  let known = unread.rememberTopicReplies({}, [reply])
  assert.deepEqual(known, { t: { id: 'r2', at: 20 } })
  assert.equal(unread.rememberTopicReplies(known, [reply]), known, 'nothing new: same object')
  const notice = topic('t', [msg('s1', 'system', 30)], { messagesWindow: 'tail' })
  known = unread.rememberTopicReplies(known, [notice])
  assert.deepEqual(known.t, { id: 'r2', at: 20 }, 'the notice hides the reply from the tail, not from the page')
  const cursors = cursorsOf({ t: { id: 'r1', at: 10 } })
  assert.equal(unread.isTopicUnread(notice, cursors), false, 'the tail alone cannot see it')
  assert.equal(unread.isTopicUnread(notice, cursors, { reply: unread.newerReply(known.t, unread.latestTopicReply(notice)) }), true)
  // A full window replaces what was remembered (a removed reply does not linger), 'none' rows are skipped.
  known = unread.rememberTopicReplies(known, [topic('t', [msg('r1', 'assistant', 10)], { messagesWindow: 'full' })])
  assert.deepEqual(known.t, { id: 'r1', at: 10 })
  assert.deepEqual(unread.rememberTopicReplies(known, [topic('t', [msg('u', 'user', 40)])]), {}, 'a full window without replies')
  assert.equal(unread.rememberTopicReplies(known, [{ id: 't', messages: [], messagesWindow: 'none' }]), known)
})

test('exemptions: archived and running topics are never unread (running from the flag or from the caller)', () => {
  const cursors = cursorsOf({ t: { id: 'a', at: 10 } })
  const newer = extra => topic('t', [msg('a', 'assistant', 10), msg('b', 'assistant', 20)], extra)
  assert.equal(unread.isTopicUnread(newer(), cursors), true)
  assert.equal(unread.isTopicUnread(newer({ archived: true }), cursors), false)
  assert.equal(unread.isTopicUnread(newer({ running: true }), cursors), false)
  assert.equal(unread.isTopicUnread(newer(), cursors, { running: true }), false, 'card-driven running from isTopicRunning')
  assert.equal(unread.isTopicUnread(newer({ running: true }), cursors, { running: false }), true, 'the caller value wins')
})

test('mark read: only the workbench in a visible page; a cursor never moves back and an unchanged one is not rewritten', () => {
  for (const view of ['agents', 'schedules', 'knowledge', 'quota', 'settings']) {
    assert.equal(unread.shouldMarkTopicRead({ view, topicId: 't' }), false, view)
  }
  assert.equal(unread.shouldMarkTopicRead({ view: 'workbench', topicId: 't', pageHidden: true }), false, 'hidden page')
  assert.equal(unread.shouldMarkTopicRead({ view: 'workbench', topicId: '' }), false)
  assert.equal(unread.shouldMarkTopicRead({ view: 'workbench', topicId: 't' }), true)
  const cursors = cursorsOf({ t: { id: 'a', at: 10 } })
  const next = unread.markTopicRead(cursors, 't', { id: 'b', at: 20 })
  assert.deepEqual(next.topics.t, { id: 'b', at: 20 })
  assert.equal(unread.markTopicRead(next, 't', { id: 'b', at: 20 }), next, 'same reply: same object (no write loop)')
  assert.equal(unread.markTopicRead(next, 't', { id: 'old', at: 5 }), next, 'never moves back')
  assert.equal(unread.markTopicRead(next, 't', { id: 'a', at: 20 }), next, 'same time, smaller id: not newer')
  assert.deepEqual(unread.markTopicRead(next, 'u', { id: 'x', at: 1 }).topics.u, { id: 'x', at: 1 })
  assert.equal(unread.markTopicRead(null, 't', { id: 'b', at: 20 }), null, 'not seeded: nothing to mark')
  assert.equal(unread.markTopicRead(next, 't', null), next)
})

test('pending is separate: needs a look = unread or a card waiting on the desk, and reading a topic never clears it', () => {
  const cursors = cursorsOf({ a: { id: 'a1', at: 10 }, b: { id: 'b1', at: 10 } })
  const a = topic('a', [msg('a1', 'assistant', 10), msg('a2', 'assistant', 20)])
  const b = topic('b', [msg('b1', 'assistant', 10)], { waiting: { question: 'q', askedAt: 15 } })
  const c = topic('c', [msg('c1', 'assistant', 99)], { archived: true, waiting: { question: 'q' } })
  // #350 The desk's cards decide. `topic.waiting` stays set while its card is put aside, so it is not asked.
  const waitingOf = tp => ['b', 'c'].includes(tp.id)
  const unreadOf = tp => unread.isTopicUnread(tp, cursors)
  assert.deepEqual(unread.topicAttentionCounts([a, b, c], unreadOf, waitingOf), { unread: 1, waiting: 1, attention: 2 })
  assert.deepEqual(unread.topicAttentionCounts([a, b], () => false, waitingOf), { unread: 0, waiting: 1, attention: 1 })
  assert.deepEqual(unread.topicAttentionCounts([a, b], () => false, () => false), { unread: 0, waiting: 0, attention: 0 }, 'put aside: nothing waits')
  assert.equal(unread.markTopicRead(cursors, 'b', unread.latestTopicReply(b)), cursors)
})

test('storage: private mode, quota and corrupt values degrade silently; trimming raises the floor; tabs never undo each other', () => {
  assert.equal(unread.readTopicReadCursors(brokenStore), null)
  const kept = unread.writeTopicReadCursors(cursorsOf({ t: { id: 'a', at: 2 } }), brokenStore)
  assert.deepEqual(kept.topics.t, { id: 'a', at: 2 }, 'a failing store still applies to this page')
  const key = unread.TOPIC_READ_CURSORS_KEY
  assert.equal(unread.readTopicReadCursors(memStore({ [key]: '{not json' })), null)
  assert.equal(unread.readTopicReadCursors(memStore({ [key]: '[1,2]' })), null)
  const odd = unread.readTopicReadCursors(memStore({ [key]: JSON.stringify({ floor: 'x', topics: { a: null, b: { id: 'm', at: '7' }, c: { at: 3 } } }) }))
  assert.deepEqual(odd, { v: 1, floor: 0, topics: { b: { id: 'm', at: 7 } } }, 'bad rows dropped, numbers coerced')

  assert.equal(unread.TOPIC_READ_CURSORS_LIMIT, 500)
  const many = cursorsOf({})
  for (let i = 1; i <= 520; i++) many.topics[`t${i}`] = { id: `m${i}`, at: i * 10 }
  const st = memStore()
  const written = unread.writeTopicReadCursors(many, st)
  assert.equal(Object.keys(written.topics).length, 500)
  assert.ok(!written.topics.t1 && written.topics.t520, 'the oldest read cursors go first')
  assert.equal(written.floor, 200, 'the floor rises to the newest dropped cursor')
  assert.equal(unread.isTopicUnread(topic('t1', [msg('m1', 'assistant', 10)]), written), false, 'a trimmed topic stays read')
  assert.equal(Object.keys(unread.trimTopicReadCursors(many, 3).topics).length, 3)

  // Two tabs: every write merges with the store and keeps the newer cursor per topic.
  const shared = memStore()
  unread.writeTopicReadCursors(cursorsOf({ a: { id: 'a2', at: 20 }, b: { id: 'b1', at: 10 } }), shared)
  const tabB = unread.writeTopicReadCursors(cursorsOf({ a: { id: 'a1', at: 10 }, b: { id: 'b2', at: 30 } }), shared)
  assert.deepEqual(tabB.topics, { a: { id: 'a2', at: 20 }, b: { id: 'b2', at: 30 } })
  assert.deepEqual(unread.mergeTopicReadCursors(null, tabB), tabB)
  // Same millisecond, different replies: both tabs settle on one cursor instead of overwriting each other forever.
  const tie = memStore()
  let tabX = unread.writeTopicReadCursors(cursorsOf({ t: { id: 'r-a', at: 50 } }), tie)
  let tabY = unread.writeTopicReadCursors(cursorsOf({ t: { id: 'r-b', at: 50 } }), tie)
  tabX = unread.mergeTopicReadCursors(tabX, unread.readTopicReadCursors(tie))
  assert.deepEqual(tabX.topics.t, tabY.topics.t)
  assert.equal(unread.markTopicRead(tabX, 't', { id: 'r-a', at: 50 }), tabX, 'the tab that saw the other reply writes nothing')
  tabY = unread.writeTopicReadCursors(tabY, tie)
  assert.deepEqual(unread.readTopicReadCursors(tie).topics.t, { id: 'r-b', at: 50 })
})

test('mark read settles at the cursor limit: a topic older than every kept cursor is written at most once', () => {
  const limit = unread.TOPIC_READ_CURSORS_LIMIT
  const full = cursorsOf({})
  for (let i = 1; i <= limit; i++) full.topics[`t${i}`] = { id: `m${i}`, at: 10_000 + i }
  const old = topic('old', [msg('r-old', 'assistant', 500)])
  // Replays App's mark-read effect: a changed object is written and set, and setting it runs the effect again.
  const replay = (cursors, st) => {
    let writes = 0
    for (let round = 0; round < 50; round++) {
      const next = unread.markTopicRead(cursors, old.id, unread.latestTopicReply(old))
      if (next === cursors) break
      writes++
      cursors = unread.writeTopicReadCursors(next, st)
    }
    return { cursors, writes }
  }

  // This page's own cursors fill the store, all newer than the topic it opens.
  const st = memStore()
  let setItems = 0
  const counted = { getItem: k => st.getItem(k), setItem: (k, v) => { setItems++; st.setItem(k, v) } }
  const own = replay(unread.writeTopicReadCursors(full, st), counted)
  assert.ok(own.writes <= 1, `settles after at most one write, wrote ${own.writes} times`)
  assert.equal(setItems, own.writes, 'one store write per round')
  assert.equal(Object.keys(own.cursors.topics).length, limit, 'the limit holds')
  assert.ok(!own.cursors.topics.old && own.cursors.floor >= 500, 'the new cursor was trimmed and left the floor behind it')
  assert.equal(unread.isTopicUnread(old, own.cursors), false)
  // Another tab filled the store: the merged write trims this page's new cursor the same way.
  const other = replay(cursorsOf({}), memStore({ [unread.TOPIC_READ_CURSORS_KEY]: JSON.stringify(full) }))
  assert.ok(other.writes <= 1, `another tab's full store: wrote ${other.writes} times`)
  assert.equal(unread.isTopicUnread(old, other.cursors), false)
  // Without a cursor, a reply the floor covers is already read and is not written; a newer one still is.
  const floored = { v: 1, floor: 900, topics: {} }
  assert.equal(unread.markTopicRead(floored, 'x', { id: 'r', at: 900 }), floored)
  assert.deepEqual(unread.markTopicRead(floored, 'x', { id: 'r', at: 901 }).topics.x, { id: 'r', at: 901 })
})

test('wiring: App owns the read state, the sidebar draws dot / filter / rail (with #210 error mark precedence), CSS before #81 wins the icon slot, i18n', () => {
  const app = read('frontend/src/App.jsx')
  has(app, /from '\.\/lib\/topic-unread\.js'/)
  has(app, /useState\(\(\) => readTopicReadCursors\(\)\)/)
  has(app, /seedTopicReadCursors\(state\.topics, \{ now: state\.updatedAt \}\)/)
  has(app, /shouldMarkTopicRead\(\{ view, topicId: activeTopic\.id, pageHidden \}\)/)
  has(app, /setTopicReplies\(prev => rememberTopicReplies\(prev, topics\)\)/)
  has(app, /document\.addEventListener\('visibilitychange', onVisibility\)/)
  has(app, /window\.addEventListener\('storage', onStorage\)/)
  has(app, /readCursors=\{topicReadCursors\}\n\s*topicReplies=\{topicReplies\}/)
  // #423 The phone's topic rows and the number on its 话题 tab read one set.
  has(app, /unreadTopics=\{phoneUnreadTopics\}/)
  has(app, /topics: \{ count: phoneUnreadTopics\.size,/)
  // The workbench panel remounts on every view switch (key={activeView}): it must not mark anything read.
  has(app, /key=\{activeView\}/)
  for (const file of ['frontend/src/components/WorkbenchView.jsx', 'frontend/src/components/Sidebar.jsx']) {
    hasNot(read(file), /markTopicRead|writeTopicReadCursors|seedTopicReadCursors/, `${file} never writes read state`)
  }

  const sb = read('frontend/src/components/Sidebar.jsx')
  has(sb, /import \{ topicAttentionCounts, unreadTopicIds \} from '\.\.\/lib\/topic-unread\.js'/)
  // Running pulse dot > #210 fault red mark > PR #30 unread dot share the 10px slot without colliding.
  has(sb, /\{running && <span className="ic-pulse-dot" aria-hidden="true" data-testid=\{`topic-running-\$\{tp\.id\}`\} \/>\}\n\s*\{errMark && <span className="ic-topic-err-mark"[^>]+data-testid=\{`topic-error-\$\{tp\.id\}`\} \/>\}\n\s*\{!errMark && unread && <span className="ic-unread-dot" aria-hidden="true" data-testid=\{`topic-unread-\$\{tp\.id\}`\} \/>\}/)
  has(sb, /\$\{unread \? 'is-unread' : ''\}/)
  has(sb, /data-topic-unread=\{unread \? 'true' : 'false'\}/)
  has(sb, /\{unread && translate\('topicUnread\.srSuffix'\)\}/)
  has(sb, /data-testid="topic-attention-filter"/)
  has(sb, /disabled=\{!attentionOnly && attention\.attention === 0\}/)
  has(sb, /data-testid="topic-attention-empty"/)
  // Flat topic rows are rendered directly from listRows without the removed decorative tree-rail.
  has(sb, /const firstTailIndex = listRows\.findIndex\(r => r\.unassignedTail\)/)
  has(sb, /listRows\.map\(\(row, i\) => \(/)
  hasNot(sb, /ic-topic-tree-rail|data-tree-pos/, 'decorative tree rail removed')
  has(sb, /data-testid=\{`rail-topic-unread-\$\{tp\.id\}`\}/)
  has(sb, /translate\('topicUnread\.railTip', \{ base: railTopicsTip, unread: attention\.unread \}\)/)
  has(sb, /\{waiting && <span className="ic-badge warn">\{translate\('sidebar\.pending'\)\}<\/span>\}/)
  hasNot(sb, /(?:tp|t)\.waiting\b/, '#350 the pending badge reads the desk cards, not topic.waiting')

  const css = read('frontend/src/styles/app.css')
  const start = css.indexOf(' * Sidebar unread-reply dot')
  const k81 = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(start > 0 && k81 > start, 'block sits before #81 (k81 needs #81 last)')
  const head = css.lastIndexOf('/* ====', start)
  const before = css.slice(0, head).replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(before.split('{').length - before.split('}').length, 0, 'top level, not nested in an earlier @media')
  const nextSection = css.indexOf('/* ====', start + 10)
  const block = css.slice(head, nextSection > start && nextSection < k81 ? nextSection : k81)
  const slot = css.indexOf('.ic-sidebar .ic-topic-row.is-unread:not(.is-running):not(.is-archived) .ic-sb-icon {')
  assert.ok(slot > start && slot < k81)
  // Same specificity as the phone rule (0,6,0), so it has to come later; it also beats the idle-row rule (0,4,0).
  assert.ok(slot > css.indexOf('.ic-topic-row:not(.is-running):has(.ic-topic-tail > .ic-badge.warn) .ic-sb-icon {'))
  assert.ok(slot > css.indexOf('.ic-topic-row:not(.is-running):not(.is-archived) .ic-sb-icon {'))
  has(block, /\.ic-sidebar \.ic-topic-row\.is-unread:not\(\.is-running\):not\(\.is-archived\) \.ic-sb-icon \{\s*display: inline-flex;\s*width: 10px;/)
  has(block, /@media \(min-width: 861px\) \{\s*\.ic-sidebar \.ic-section-head\.ic-topic-section-head \{\s*flex-wrap: nowrap;\s*flex-shrink: 0;/)
  hasNot(block, /\.ic-topic-row[^{]*\{[^}]*\b(min-)?height:/, 'row heights untouched (44px phone rows)')
  hasNot(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'token colours only')
  has(read('web/dist/app.css'), /\.ic-unread-dot\b/, 'shipped in web/dist/app.css')
  has(read('web/dist/app.css'), /\.ic-topic-attn-count\b/, 'badge shipped in web/dist/app.css')

  const keys = ['empty', 'filter', 'filterTitleNone', 'filterTitleOff', 'filterTitleOn', 'railTip', 'srSuffix', 'unreadReply']
  for (const key of keys) assert.ok(zh[`topicUnread.${key}`] && en[`topicUnread.${key}`], key)
  assert.equal(zh['topicUnread.filter'], '待看')
  assert.equal(zh['topicUnread.unreadReply'], '有新回复未读')
})

// ── Real Chromium on an in-process kernel ──
const binary = findChromium()
const NAMED = [
  ['quiet', 'Quiet unassigned topic', ''],
  ['pending', 'Waiting on a decision', ''],
  ['side', 'Reply lands here', 'proj-unread'],
  ['away', 'Reply while away', 'proj-unread'],
  ['main', 'Main topic on the workbench', 'proj-unread'],
]

function seed(db) {
  db.updateSettings({ onboardingCompleted: true })
  const projUnread = db.createProject({ id: 'proj-unread', name: 'Unread lab project', githubRepo: 'acme/unread-lab', autoDispatch: false })
  db.createProject({ id: 'proj-other', name: 'Other workspace', autoDispatch: false })
  // Keep project order deterministic even when Date.now() ticks between the two inserts:
  // listProjects() sorts by updated_at DESC, created_at DESC and the workbench defaults to projects[0].
  db.db.prepare("UPDATE projects SET created_at = ?, updated_at = ? WHERE id = 'proj-other'").run(projUnread.createdAt - 60000, projUnread.updatedAt - 60000)
  // Three-digit counts: the 252px head has to fit the title and four segments on one row, and the list is full.
  for (let i = 1; i <= 100; i++) db.createTopic({ title: `Filler topic ${i}`, projectId: i % 2 ? 'proj-unread' : '' })
  db.db.prepare("UPDATE topics SET updated_at = updated_at - 600000 WHERE title LIKE 'Filler topic %'").run()
  const ids = {}
  for (const [key, title, projectId] of NAMED) {
    const tp = db.createTopic({ title, projectId })
    db.appendTopicMessage(tp.id, { role: 'user', content: 'Question' })
    db.appendTopicMessage(tp.id, { role: 'assistant', content: 'First answer' })
    ids[key] = tp.id
  }
  // One topic belonging to proj-other so project-scoped filter vs global attention badge is verified.
  const otherTp = db.createTopic({ title: 'Other project topic', projectId: 'proj-other' })
  db.appendTopicMessage(otherTp.id, { role: 'user', content: 'Question' })
  db.appendTopicMessage(otherTp.id, { role: 'assistant', content: 'Initial answer' })
  ids.other = otherTp.id

  db.createCard({ kind: 'decision', projectId: db.getTopic(ids.pending).projectId, topicId: ids.pending, title: 'Ship it?', questions: [{ id: 'ship', prompt: 'Ship it?', options: [{ id: 'y', label: 'Yes' }] }] })
  return ids
}

renderTest('real page: dot on new replies, filter, read only on a visible workbench, reload, rail, 252px/196px head, dark/en, phones, 500-cursor settlement', {
  skip: !binary && !evidenceDir && 'Chromium or Chrome not found', timeout: 120000,
}, async signal => {
  const root = makeTempRoot('ic-topic-unread-')
  let web, core, runtime, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  const report = { capturedAt: new Date().toISOString(), screenshots: [], checks: {}, pageErrors: [] }
  try {
    // No engine turn ever runs here: replies are written the way the kernel writes them, followed by its event.
    const adapter = { onUpdate: () => () => {}, createSession: async ({ sessionId }) => ({ sessionId }), prompt: () => new Promise(() => {}), cancel: async () => {} }
    runtime = createSessionRuntime({ dataDir: root, adapter, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
    core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent: (type, data) => web?.broadcast({ type, data }) })
    await core.startupRecovery
    web = createStandaloneServer({ core, runtime })
    // Track live /api/messages SSE handshakes so post() never broadcasts before a reloaded page subscribes.
    let sseConnects = 0
    web.server.on('request', req => {
      if (req.method === 'GET' && (req.url === '/api/messages' || req.url?.startsWith('/api/messages?'))) sseConnects++
    })
    const ids = seed(core.db)
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome'), extraArgs: DESKTOP_MOUSE_ARGS })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__icUnreadErrors = []
        window.addEventListener('error', e => window.__icUnreadErrors.push('error: ' + String(e.message || e.error || 'unknown')))
        window.addEventListener('unhandledrejection', e => window.__icUnreadErrors.push('rejection: ' + String(e.reason || 'unknown')))
        const origErr = console.error.bind(console)
        console.error = (...args) => {
          window.__icUnreadErrors.push('console.error: ' + args.map(a => String(a)).join(' '))
          origErr(...args)
        }
        window.__icStreams = []
        const OrigEventSource = window.EventSource
        if (typeof OrigEventSource === 'function') {
          window.EventSource = class extends OrigEventSource {
            constructor(...args) { super(...args); window.__icStreams.push(this) }
          }
        }
        window.__icStreamOpen = () => window.__icStreams.length > 0 && window.__icStreams.at(-1).readyState === EventSource.OPEN
      })()`,
    })

    const assertNoPageErrors = async label => {
      const errs = await evaluate('window.__icUnreadErrors || []')
      if (errs.length) report.pageErrors.push({ label, errs })
      assert.deepEqual(errs, [], `${label}: zero page/console errors`)
    }
    const snap = async (filename, meta = {}) => {
      if (!evidenceDir) return
      mkdirSync(evidenceDir, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidenceDir, `${filename}.png`), Buffer.from(data, 'base64'))
      report.screenshots.push({ file: `${filename}.png`, ...meta })
    }
    const post = (topicId, role = 'assistant', content = 'New reply') => {
      const m = core.db.appendTopicMessage(topicId, { role, content })
      web.broadcast({ type: 'core.topic.message', data: { topicId, messageId: m.id } })
      return m
    }
    // A visible marker in the same snapshot as a change that draws nothing: rename the quiet topic and wait for it.
    let marks = 0
    const settle = async () => {
      const title = `Quiet unassigned topic ${++marks}`
      core.db.updateTopic(ids.quiet, { title })
      web.broadcast({ type: 'core.topic.updated', data: { topicId: ids.quiet } })
      await waitFor(() => evaluate(`document.querySelector('[data-testid="topic-row-${ids.quiet}"] .ic-nav-item-label')?.textContent === ${JSON.stringify(title)}`), `snapshot ${marks}`)
    }
    const viewport = (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w <= 860 })
    const dot = id => `[data-testid="topic-unread-${id}"]`
    const exists = sel => evaluate(`Boolean(document.querySelector(${JSON.stringify(sel)}))`)
    const gone = sel => evaluate(`!document.querySelector(${JSON.stringify(sel)})`)
    const nav = label => evaluate(`document.querySelector('.ic-sidebar button.ic-rail-btn[aria-label="${label}"]').click(); true`)
    const rows = () => evaluate("[...document.querySelectorAll('.ic-topic-row')].map(r => r.dataset.testid.slice('topic-row-'.length))")
    const ready = `document.querySelectorAll('.ic-topic-row').length >= 100 && Boolean(localStorage.getItem('${unread.TOPIC_READ_CURSORS_KEY}')) && Boolean(window.__icStreamOpen?.())`
    // Stamp outgoing documents with a monotonic token so reload/navigate never resolves against a dying pre-reload DOM,
    // wait for the fresh page's /api/messages SSE handshake to register on web.server, and verify EventSource.OPEN in ready.
    let navSeq = 0
    const reloadAndWait = async (cond, label) => {
      const token = ++navSeq
      const prevSse = sseConnects
      await evaluate(`window.__icNavGuard = ${token}; true`)
      await send('Page.reload', {})
      await waitFor(async () => {
        if (sseConnects <= prevSse) return false
        const fresh = await evaluate(`window.__icNavGuard !== ${token}`).catch(() => false)
        if (!fresh) return false
        return Boolean(await cond())
      }, label)
    }
    const navigateAndWait = async (url, cond, label) => {
      const token = ++navSeq
      const prevSse = sseConnects
      await evaluate(`window.__icNavGuard = ${token}; true`).catch(() => {})
      await send('Page.navigate', { url })
      await waitFor(async () => {
        if (sseConnects <= prevSse) return false
        const fresh = await evaluate(`window.__icNavGuard !== ${token}`).catch(() => false)
        if (!fresh) return false
        return Boolean(await cond())
      }, label)
    }
    /** The topic head: nothing past its box, every segment is on one row and hittable, the list starts below it. */
    const head = async (what, { oneLine } = {}) => {
      const m = await evaluate(`(() => {
        const h = document.querySelector('.ic-sidebar .ic-topic-section-head')
        const r = h.getBoundingClientRect()
        const scopeEl = h.querySelector('.ic-topic-scope')
        const scope = scopeEl.getBoundingClientRect()
        const label = h.firstElementChild.getBoundingClientRect()
        const list = document.querySelector('[data-testid=topic-list]').getBoundingClientRect()
        const rects = []
        const chips = [...h.querySelectorAll('.ic-topic-scope-btn')].map(b => {
          const c = b.getBoundingClientRect()
          rects.push(c)
          const hasCornerBadge = Boolean(b.querySelector('.ic-topic-attn-count'))
          const svg = b.querySelector('svg')?.getBoundingClientRect()
          const contentFits = hasCornerBadge
            ? (!svg || (svg.left >= c.left - 0.5 && svg.right <= c.right + 0.5))
            : b.scrollWidth <= b.clientWidth + 0.5
          return b.contains(document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2))
            && c.left >= scope.left - 0.5 && c.right <= scope.right + 0.5
            && c.left >= r.left - 0.5 && c.right <= r.right + 0.5
            && contentFits
        })
        const mids = rects.map(c => c.top + c.height / 2)
        const scopeSameRow = rects.length === 4 && (Math.max(...mids) - Math.min(...mids)) <= 1.5
        const badge = h.querySelector('.ic-topic-attn-count')?.getBoundingClientRect()
        return { overflow: h.scrollWidth > h.clientWidth, scopeInHead: scope.left >= r.left - 0.5 && scope.right <= r.right + 0.5,
          chips, scopeSameRow, badgeIn: !badge || (badge.right <= r.right + 0.5),
          below: list.top >= scope.bottom - 0.5, oneLine: scope.left >= label.right }
      })()`)
      assert.deepEqual(
        { overflow: m.overflow, scopeInHead: m.scopeInHead, chips: m.chips, scopeSameRow: m.scopeSameRow, badgeIn: m.badgeIn, below: m.below },
        { overflow: false, scopeInHead: true, chips: [true, true, true, true], scopeSameRow: true, badgeIn: true, below: true },
        what,
      )
      if (oneLine !== undefined) assert.equal(m.oneLine, oneLine, `${what}: one line`)
      return m
    }

    // First visit: the baseline marks everything read; only the pending decision needs a look.
    await viewport(1440, 900)
    await navigateAndWait(`${base}/?theme=light&welcome=0&topic=${ids.main}`, () => exists('.ic-sidebar'), 'app')
    await evaluate("localStorage.setItem('infinite-code:locale', 'zh'); localStorage.setItem('infinite-code:sidebar-rail', '0'); localStorage.removeItem('infinite-code:sidebar-width'); localStorage.setItem('infinite-code:topic-scope', 'all'); true")
    await reloadAndWait(
      () => evaluate(`(${ready}) && document.documentElement.lang.startsWith('zh')`),
      'rows and baseline',
    )
    assert.equal(await evaluate("document.querySelector('#sidebar-projects .ic-nav-item.active .ic-nav-item-label')?.textContent"), 'Unread lab project', 'proj-unread is active project')
    assert.equal(await evaluate("document.querySelectorAll('.ic-sidebar .ic-unread-dot').length"), 0, 'no dot after the baseline')
    const stored = await evaluate(`JSON.parse(localStorage.getItem('${unread.TOPIC_READ_CURSORS_KEY}'))`)
    assert.ok(stored.floor > 0 && stored.topics[ids.side] && stored.topics[ids.main], 'floor and cursors stored')
    const chip = '[data-testid=topic-attention-filter]'
    assert.deepEqual(await evaluate(`(() => { const b = document.querySelector('${chip}'); return [b.disabled, b.ariaPressed, document.querySelector('[data-testid=topic-attention-count]')?.textContent] })()`), [false, 'false', '1'])
    report.checks.zhHead252 = await head('zh 252 head')
    // Compatibility smoke: #198 GitHub badge, #210 T-xx topic codes, #211 ownership pill, #59 desktop load-more button all present.
    const compat = await evaluate(`(() => {
      const loadMore = document.querySelector('[data-testid="topic-load-more"]')
      const rowMore = document.querySelector('.ic-sidebar .ic-topic-row .ic-topic-more-btn')
      return {
        ghBadge: Boolean(document.querySelector('.ic-sidebar .ic-project-gh-badge')),
        topicCodes: document.querySelectorAll('.ic-sidebar .ic-topic-code').length,
        ownerPill: Boolean(document.querySelector('[data-testid=chat-topic-owner]')),
        loadMoreDisplay: loadMore ? getComputedStyle(loadMore).display : '',
        loadMoreHeight: loadMore ? loadMore.offsetHeight : 0,
        rowMoreDisplay: rowMore ? getComputedStyle(rowMore).display : '',
      }
    })()`)
    assert.equal(compat.ghBadge, true, '#198 GitHub badge present')
    assert.ok(compat.topicCodes >= 100, '#210 topic codes present')
    assert.equal(compat.ownerPill, false, '#259 chat ownership pill removed from chat header')
    assert.ok(compat.loadMoreDisplay && compat.loadMoreDisplay !== 'none' && compat.loadMoreHeight > 0, `#59 desktop load-more button stays visible (${JSON.stringify(compat)})`)
    assert.ok(await evaluate("matchMedia('(hover: hover) and (pointer: fine)').matches"), 'desktop mouse media')
    assert.equal(compat.rowMoreDisplay, 'none', '#244 desktop row-tail more button stays hidden on hover:hover')
    report.checks.baseline = { unreadDots: 0, attentionCount: '1', compat }
    await snap('01-desktop-1440-light-zh-baseline', { viewport: '1440x900', theme: 'light', locale: 'zh' })

    // A reply in another topic: arrives via #188 delta sync; dot takes the 10px icon slot; row keeps its height; bold title; count 2.
    const rowHeight = () => evaluate(`document.querySelector('[data-testid="topic-row-${ids.main}"]').getBoundingClientRect().height`)
    const h0 = await rowHeight()
    post(ids.side)
    await waitFor(() => exists(dot(ids.side)), 'dot on the side topic')
    const deltaCount = await evaluate('window.__icStateSync?.stats?.delta || 0')
    assert.ok(deltaCount > 0, `#188 incremental delta sync drove the unread update (delta=${deltaCount})`)
    const side = await evaluate(`(() => {
      const row = document.querySelector('[data-testid="topic-row-${ids.side}"]')
      const d = row.querySelector('.ic-unread-dot').getBoundingClientRect()
      return { cls: row.classList.contains('is-unread'), data: row.dataset.topicUnread, slot: row.querySelector('.ic-sb-icon').getBoundingClientRect().width,
        dot: [d.width, d.height], weight: getComputedStyle(row.querySelector('.ic-nav-item-label')).fontWeight, h: row.getBoundingClientRect().height,
        title: row.title.endsWith(${JSON.stringify(zh['topicUnread.unreadReply'])}), count: document.querySelector('[data-testid=topic-attention-count]').textContent }
    })()`)
    assert.deepEqual(side, { cls: true, data: 'true', slot: 10, dot: [7, 7], weight: '600', h: h0, title: true, count: '2' })
    report.checks.unreadReply = { ...side, deltaCount }
    await snap('02-desktop-1440-light-zh-unread-dot', { viewport: '1440x900', theme: 'light', locale: 'zh' })

    // A notice after the reply hides it from the tail window: the dot stays.
    post(ids.side, 'system', 'Model switch applied')
    await settle()
    assert.equal(await exists(dot(ids.side)), true, 'a later notice does not clear the dot')

    // #210 fault red mark precedence: when an unread idle topic also has an unresolved fault, the 10px slot shows the red mark only (no double dot),
    // while keeping is-unread / data-topic-unread; clearing the fault brings the unread dot right back.
    const errMsg = core.db.appendTopicMessage(ids.side, { role: 'system', content: '执行失败：HTTP 502', meta: { kind: 'run_failed', errorCode: 'provider_http_502', error: 'HTTP 502' } })
    core.db.setTopicLastError(ids.side, { error: 'HTTP 502', errorCode: 'provider_http_502', messageId: errMsg.id, at: errMsg.createdAt })
    web.broadcast({ type: 'core.topic.updated', data: { topicId: ids.side } })
    await waitFor(async () => (await exists(`[data-testid="topic-error-${ids.side}"]`)) && (await gone(dot(ids.side))), '#210 error mark takes the 10px slot over unread dot')
    assert.equal(await evaluate(`document.querySelector('[data-testid="topic-row-${ids.side}"]').dataset.topicUnread`), 'true')
    core.db.clearTopicLastError(ids.side)
    post(ids.side, 'system', 'Fault cleared notice')
    await waitFor(async () => (await gone(`[data-testid="topic-error-${ids.side}"]`)) && (await exists(dot(ids.side))), 'unread dot returns after fault cleared')

    // A running topic shows its pulse instead.
    core.db.updateTopic(ids.side, { running: true })
    web.broadcast({ type: 'core.topic.updated', data: { topicId: ids.side } })
    await waitFor(async () => (await exists(`[data-testid="topic-running-${ids.side}"]`)) && (await gone(dot(ids.side))), 'running replaces the dot')
    core.db.updateTopic(ids.side, { running: false })
    web.broadcast({ type: 'core.topic.updated', data: { topicId: ids.side } })
    await waitFor(() => exists(dot(ids.side)), 'dot back after the run')

    // The filter lists the open topic, unread and pending topics, with a closed tree track; it clears nothing.
    // Also verify project scope vs global badge: post a reply in proj-other's topic -> global badge = 3,
    // while project scope (proj-unread) lists main + side + pending (not other), and all scope lists all 4.
    post(ids.other)
    await waitFor(() => evaluate("document.querySelector('[data-testid=topic-attention-count]')?.textContent === '3'"), 'global badge counts other project too')
    await evaluate(`document.querySelector('${chip}').click(); true`)
    await waitFor(async () => (await rows()).length === 4, 'filtered rows in all scope')
    assert.deepEqual(new Set(await rows()), new Set([ids.main, ids.side, ids.pending, ids.other]))
    const rowLefts = await evaluate("[...document.querySelectorAll('.ic-topic-row')].map(r => Math.round(r.getBoundingClientRect().left))")
    assert.equal(new Set(rowLefts).size, 1, `flat filtered rows aligned: ${rowLefts}`)
    assert.equal(await evaluate("document.querySelectorAll('.ic-topic-tree-rail, .ic-topic-tree-node').length"), 0, 'no decorative tree rail')
    assert.equal(await evaluate(`document.querySelector('${chip}').ariaPressed`), 'true')
    assert.equal(await exists(dot(ids.side)), true)
    await snap('03-desktop-1440-light-zh-attention-filter', { viewport: '1440x900', theme: 'light', locale: 'zh', rows: await rows(), rowLefts })
    // Switch scope to 'project' (proj-unread): badge stays 3 (all live topics), filtered list hides ids.other.
    await evaluate("document.querySelector('[data-testid=topic-scope-project]').click(); true")
    await waitFor(async () => (await rows()).length === 3, 'filtered rows in project scope')
    assert.deepEqual(new Set(await rows()), new Set([ids.main, ids.side, ids.pending]))
    assert.equal(await evaluate("document.querySelector('[data-testid=topic-attention-count]')?.textContent"), '3', 'badge still counts every live topic')
    await evaluate("document.querySelector('[data-testid=topic-scope-all]').click(); true")
    await waitFor(async () => (await rows()).length === 4, 'back to all scope')
    await evaluate(`document.querySelector('${chip}').click(); true`)
    await waitFor(async () => (await rows()).length >= 100, 'all rows again')
    // Clear ids.other unread by opening it then returning to ids.main so later checks match cleanly.
    await evaluate(`document.querySelector('[data-testid="topic-row-${ids.other}"]').click(); true`)
    await waitFor(() => gone(dot(ids.other)), 'opening other clears its dot')
    await evaluate(`document.querySelector('[data-testid="topic-row-${ids.main}"]').click(); true`)
    await waitFor(() => evaluate(`document.querySelector('[data-testid="topic-row-${ids.main}"]').classList.contains('active')`), 'back on main')

    // Away from the workbench replies keep their dots, the open topic's too, until the workbench shows it.
    await nav(zh['nav.settings'])
    await waitFor(() => evaluate("!document.querySelector('.ic-workbench')"), 'settings view')
    post(ids.away)
    post(ids.main)
    await waitFor(async () => (await exists(dot(ids.away))) && (await exists(dot(ids.main))), 'dots while away')
    await snap('04-desktop-1440-light-zh-settings-keeps-dots', { viewport: '1440x900', theme: 'light', locale: 'zh' })
    await nav(zh['nav.workbench'])
    await waitFor(() => gone(dot(ids.main)), 'back on the workbench: the open topic is read')
    assert.equal(await exists(dot(ids.away)), true, 'other topics keep their dot')
    await evaluate(`document.querySelector('[data-testid="topic-row-${ids.away}"]').click(); true`)
    await waitFor(() => gone(dot(ids.away)), 'opening a topic reads it')

    // A hidden page reads nothing: the reply in the open topic waits for the page to come back.
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
    try {
      await waitFor(() => evaluate("document.visibilityState === 'hidden'"), 'page hidden')
      post(ids.away)
      await waitFor(() => exists(dot(ids.away)), 'dot while hidden')
      await send('Page.bringToFront')
      await waitFor(() => evaluate("document.visibilityState === 'visible'"), 'page visible')
      await waitFor(() => gone(dot(ids.away)), 'read once visible')
    } finally {
      await send('Target.closeTarget', { targetId }).catch(() => {})
    }
    // A reply in the open topic of a visible workbench advances the read cursor and leaves no dot.
    const liveReply = post(ids.away)
    await settle()
    await waitFor(
      () => evaluate(`JSON.parse(localStorage.getItem('${unread.TOPIC_READ_CURSORS_KEY}') || '{}')?.topics?.[${JSON.stringify(ids.away)}]?.id === ${JSON.stringify(liveReply.id)}`),
      'open topic reply advances read cursor',
    )
    await waitFor(() => gone(dot(ids.away)), 'open topic reply leaves no unread dot')

    // Cursors survive a reload.
    post(ids.quiet)
    await waitFor(() => exists(dot(ids.quiet)), 'dot on the quiet topic')
    await reloadAndWait(() => evaluate(ready), 'rows after reload')
    await waitFor(() => exists(dot(ids.quiet)), 'dot after reload')
    assert.equal(await exists(dot(ids.away)), false)

    // Rail: the topics button carries a dot, tooltip includes unread count, flyout row carries the dot & bold class.
    await evaluate("document.querySelector('.ic-sb-toggle').click(); true")
    await waitFor(() => exists('.ic-sidebar.is-rail [data-testid=rail-topics-dot]'), 'rail dot')
    const railTip = await evaluate("document.querySelector('[data-rail-menu=topics]').getAttribute('data-tip')")
    assert.ok(railTip.includes('有新回复未读'), `rail tip includes unread count: ${railTip}`)
    await evaluate("document.querySelector('[data-rail-menu=topics]').click(); true")
    await waitFor(() => exists(`[data-testid="rail-topic-unread-${ids.quiet}"]`), 'flyout dot')
    assert.equal(await evaluate(`document.querySelector('[data-testid="rail-topic-unread-${ids.quiet}"]').closest('.ic-nav-item').classList.contains('is-unread')`), true)
    await snap('05-desktop-1440-light-zh-rail-flyout', { viewport: '1440x900', theme: 'light', locale: 'zh', railTip })
    await evaluate("document.querySelector('[data-rail-menu=topics]').click(); true")
    await evaluate("document.querySelector('.ic-sb-toggle').click(); true")
    await waitFor(() => evaluate("!document.querySelector('.ic-sidebar.is-rail')"), 'expanded again')

    // Dark theme 1440 zh + #212 narrow 196px sidebar compatibility (with live attention count badge).
    await navigateAndWait(
      `${base}/?theme=dark&welcome=0&topic=${ids.away}`,
      () => evaluate(`(${ready}) && document.documentElement.dataset.theme === 'dark'`),
      'dark zh page',
    )
    await waitFor(() => exists(dot(ids.quiet)), 'dark dot visible')
    report.checks.zhDarkHead252 = await head('zh dark 252 head', { oneLine: true })
    await snap('06-desktop-1440-dark-zh-unread', { viewport: '1440x900', theme: 'dark', locale: 'zh' })
    await evaluate("localStorage.setItem('infinite-code:sidebar-width', '196'); true")
    await reloadAndWait(
      () => evaluate(`(${ready}) && Math.round(document.querySelector('.ic-sidebar')?.getBoundingClientRect().width || 0) === 196`),
      '196px sidebar',
    )
    report.checks.zhHead196 = await head('zh 196 narrow sidebar head', { oneLine: true })
    await evaluate("localStorage.removeItem('infinite-code:sidebar-width'); true")

    // English 252px head (light + dark): #309 title and switch share one row, clickable and inside the column.
    await evaluate("localStorage.setItem('infinite-code:locale', 'en'); true")
    await navigateAndWait(
      `${base}/?theme=light&welcome=0&topic=${ids.away}`,
      () => evaluate(`(${ready}) && document.documentElement.lang.startsWith('en') && document.documentElement.dataset.theme === 'light'`),
      'English light page',
    )
    report.checks.enHead252Light = await head('en 252 light head', { oneLine: true })
    await snap('07-desktop-1440-light-en-252', { viewport: '1440x900', theme: 'light', locale: 'en' })
    await navigateAndWait(
      `${base}/?theme=dark&welcome=0&topic=${ids.away}`,
      () => evaluate(`(${ready}) && document.documentElement.lang.startsWith('en') && document.documentElement.dataset.theme === 'dark'`),
      'English dark page',
    )
    report.checks.enHead252Dark = await head('en 252 dark head', { oneLine: true })
    await snap('08-desktop-1440-dark-en-252', { viewport: '1440x900', theme: 'dark', locale: 'en' })

    // Live-page 500-cursor store settlement: fill storage with 500 newer cursors (including the currently open topic
    // so reload leaves floor=0), then open an older topic -> exactly 1 setItem (trimmed + floor raised), never loops.
    const oldReplyAt = core.db.getTopic(ids.main).lastMessageAt
    await evaluate(`(() => {
      const topics = {}
      const baseAt = ${Number(oldReplyAt) + 100000}
      topics[${JSON.stringify(ids.away)}] = { id: 'm-away-future', at: baseAt }
      for (let i = 1; i < ${unread.TOPIC_READ_CURSORS_LIMIT}; i++) topics['synthetic-' + i] = { id: 'm-' + i, at: baseAt + i }
      localStorage.setItem('${unread.TOPIC_READ_CURSORS_KEY}', JSON.stringify({ v: 1, floor: 0, topics }))
      return true
    })()`)
    await reloadAndWait(() => evaluate(ready), 'reloaded with 500 cursors')
    await evaluate(`(() => {
      window.__cursorSetItemCount = 0
      const orig = Storage.prototype.setItem
      Storage.prototype.setItem = function(k, v) {
        if (k === '${unread.TOPIC_READ_CURSORS_KEY}') window.__cursorSetItemCount++
        return orig.apply(this, arguments)
      }
      return true
    })()`)
    await evaluate(`document.querySelector('[data-testid="topic-row-${ids.main}"]').click(); true`)
    await waitFor(() => evaluate(`document.querySelector('[data-testid="topic-row-${ids.main}"]').classList.contains('active')`), 'old topic opened')
    await waitFor(() => evaluate('window.__cursorSetItemCount >= 1'), '500-cursor write settled')
    // Force a full subsequent snapshot re-render and settled frames: a write loop would increment writes > 1,
    // while a properly settled cursor store stays strictly at 1 write.
    await settle()
    await settleFrames(evaluate, 3)
    const settlement = await evaluate(`(() => {
      const cur = JSON.parse(localStorage.getItem('${unread.TOPIC_READ_CURSORS_KEY}'))
      return {
        writes: window.__cursorSetItemCount,
        dot: Boolean(document.querySelector('[data-testid="topic-unread-${ids.main}"]')),
        storedCount: Object.keys(cur.topics).length,
        floor: cur.floor,
        oldKept: Boolean(cur.topics[${JSON.stringify(ids.main)}]),
      }
    })()`)
    assert.equal(settlement.writes, 1, `500-cursor live page settles in exactly 1 write, got ${settlement.writes}`)
    assert.equal(settlement.dot, false, 'old topic stays read after 500-cursor settlement')
    assert.equal(settlement.storedCount, unread.TOPIC_READ_CURSORS_LIMIT, 'cursor store remains capped at 500')
    assert.equal(settlement.oldKept, false, 'trimmed out of the 500 kept cursors')
    assert.ok(settlement.floor >= oldReplyAt, `floor raised to cover the trimmed old topic (${settlement.floor} >= ${oldReplyAt})`)
    report.checks.settlement500 = settlement

    // Phones: 44px rows (an unread row next to a pending badge keeps its dot), one-line head, no overflow.
    // Re-seed clean cursors so quiet & pending are clearly unread on phones.
    await evaluate(`localStorage.removeItem('${unread.TOPIC_READ_CURSORS_KEY}'); true`)
    await navigateAndWait(`${base}/?theme=light&welcome=0&topic=${ids.main}`, () => evaluate(ready), 'clean baseline before phones')
    post(ids.quiet)
    post(ids.pending)
    await waitFor(async () => (await exists(dot(ids.pending))) && (await exists(dot(ids.quiet))), 'dots ready before phones')
    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    report.checks.phones = {}
    for (const [w, h, locale, shotName] of [
      [390, 844, 'zh', '09-phone-390-light-zh-drawer'],
      [320, 640, 'en', '10-phone-320-light-en-drawer'],
    ]) {
      await viewport(w, h)
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}'); true`)
      await reloadAndWait(
        () => evaluate(`(${ready}) && document.documentElement.lang.startsWith('${locale}') && Boolean(document.querySelector('.ic-mobile-menu-btn'))`),
        `${w}px page`,
      )
      await evaluate("document.querySelector('.ic-mobile-menu-btn').click(); true")
      await waitFor(() => evaluate("document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0"), `${w}px drawer`)
      const m = await evaluate(`(() => {
        const rowOf = id => document.querySelector('[data-testid="topic-row-' + id + '"]')
        const pending = rowOf(${JSON.stringify(ids.pending)})
        const d = pending.querySelector('.ic-unread-dot').getBoundingClientRect()
        const heights = [...document.querySelectorAll('.ic-topic-row')].slice(0, 12).map(r => Math.round(r.getBoundingClientRect().height))
        return { heights: [...new Set(heights)], pendingDot: [d.width, d.height], badge: Boolean(pending.querySelector('.ic-topic-tail > .ic-badge.warn')),
          quiet: Boolean(rowOf(${JSON.stringify(ids.quiet)}).querySelector('.ic-unread-dot')), page: document.documentElement.scrollWidth <= window.innerWidth }
      })()`)
      assert.deepEqual(m, { heights: [44], pendingDot: [7, 7], badge: true, quiet: true, page: true }, `${w}px`)
      const hm = await head(`${w}px head`, { oneLine: true })
      report.checks.phones[`${w}x${h}-${locale}`] = { ...m, head: hm }
      await snap(shotName, { viewport: `${w}x${h}`, theme: 'light', locale })
    }

    await assertNoPageErrors('final')
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true })
      writeFileSync(join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    core?.dispose()
    runtime?.close()
    removeTempRoot(root)
  }
})
