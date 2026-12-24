// @tier render @area topics
// #297 Chief chat history on demand: get-state keeps its 40-message window; the 「查看更早消息（还有 N 条）」 entry
// at the top of the list pages backwards through `list-topic-messages` { beforeSeq }.
//  - pure state machine (frontend/src/lib/topic-history.js): page concatenation, de-duplication, exhaustion, topic
//    switch reset, sliding window, unseen-burst fallback, failure + retry
//  - real kernel: the window stays 40 and the pages reassemble the whole topic, archived topics included
//  - real Chromium: entry, loading / failed / complete states, scroll anchor, new messages and streaming while
//    history is open, topic switch, archived topic, English, phone; and the reader's place when the page that
//    lands ends in a long reply (it folds right after it mounts), lands mid-scroll, changes the label of the
//    first message, or regroups everything that was on screen
// IC_K297_EVIDENCE=1 node --test test/k297-topic-history.test.mjs writes the screenshots to evidence/k297-visual/
// (IC_K297_BASELINE_DIST=<web/dist of the base commit> adds the old-UI `before-*` halves;
// IC_K297_PREFIX_DIST=<web/dist of the commit before the review fix> adds the `before-longreply-*` half).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine, createOrchestrator } from '../src/core/index.mjs'
import { MAX_TOPIC_MESSAGES_IN_VIEW } from '../src/core/diff-budget.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import {
  HISTORY_PAGE_SIZE, NO_MESSAGES, advanceHistory, applyPage, beginLoad, emptyHistory, failLoad, historyMessages,
  historySummary, mergeBySeq, olderPageRequest,
} from '../frontend/src/lib/topic-history.js'
import { groupTopicMessages } from '../frontend/src/lib/workbench-ui.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { createDeferredGate, settleFrames } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(repo, rel), 'utf8')
const binary = findChromium()
const evidenceDir = process.env.IC_K297_EVIDENCE === '1' ? evidenceOut('k297-visual') : ''
const baselineDist = process.env.IC_K297_BASELINE_DIST || ''
const prefixDist = process.env.IC_K297_PREFIX_DIST || ''

// ---- pure state machine ------------------------------------------------------------------------------------

const T = 'tp-a'
const msg = (seq, extra = {}) => ({ seq, id: `m${seq}`, role: seq % 2 ? 'user' : 'assistant', content: `#${seq}`, ...extra })
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i))
const seqs = list => list.map(m => m.seq)

/** One click on the entry: request the page before the earliest message on screen and apply the answer. */
function loadPage(hist, { win, omitted, server, token = hist.request + 1, limit = HISTORY_PAGE_SIZE }) {
  const view = historySummary(hist, T, win, omitted)
  const request = olderPageRequest(T, view.messages, limit)
  const page = server.filter(m => m.seq < request.beforeSeq).slice(-limit)
  const loading = beginLoad(hist, { topicId: T, token, window: win, omitted })
  return { request, page, hist: applyPage(loading, { topicId: T, token, messages: page, limit }) }
}

test('#297 未展开历史时原样使用快照窗口，入口显示内核给的更早条数', () => {
  const win = range(91, 130)
  const fresh = emptyHistory()
  assert.equal(historyMessages(fresh, T, win, 90), win, 'the snapshot window itself, no copy and no extra data')
  const view = historySummary(fresh, T, win, 90)
  assert.equal(view.messages, win)
  assert.deepEqual(
    { remaining: view.remaining, hasMore: view.hasMore, loading: view.loading, failed: view.failed, expanded: view.expanded, complete: view.complete, pages: view.pages },
    { remaining: 90, hasMore: true, loading: false, failed: false, expanded: false, complete: false, pages: 0 },
  )
  // A topic that fits its window has no entry and no end marker.
  const short = historySummary(fresh, T, range(1, 6), 0)
  assert.deepEqual({ hasMore: short.hasMore, complete: short.complete, remaining: short.remaining }, { hasMore: false, complete: false, remaining: 0 })
  // Following snapshots without ever opening history never touches the state (no extra renders).
  assert.equal(advanceHistory(fresh, T, win, 90), fresh)
  assert.equal(advanceHistory(fresh, 'tp-b', range(1, 3), 0), fresh)
  assert.equal(historySummary(fresh, '', undefined, 0).messages, NO_MESSAGES)
})

test('#297 以屏上最早一条的 seq 向前分页，每页拼在已有消息上方并保持时间顺序', () => {
  const server = range(1, 130)
  const win = server.slice(-40)
  let hist = emptyHistory()
  assert.deepEqual(olderPageRequest(T, win), { topicId: T, limit: 40, beforeSeq: 91 })

  let step = loadPage(hist, { win, omitted: 90, server })
  hist = step.hist
  let view = historySummary(hist, T, win, 90)
  assert.deepEqual(seqs(view.messages), seqs(range(51, 130)))
  assert.deepEqual({ remaining: view.remaining, hasMore: view.hasMore, pages: view.pages, expanded: view.expanded }, { remaining: 50, hasMore: true, pages: 1, expanded: true })
  assert.equal(view.messages.at(-1), win.at(-1), 'window messages are reused as they are')

  step = loadPage(hist, { win, omitted: 90, server })
  hist = step.hist
  assert.equal(step.request.beforeSeq, 51, 'the next page starts before the earliest message already loaded')
  view = historySummary(hist, T, win, 90)
  assert.deepEqual(seqs(view.messages), seqs(range(11, 130)))
  assert.deepEqual({ remaining: view.remaining, pages: view.pages }, { remaining: 10, pages: 2 })

  step = loadPage(hist, { win, omitted: 90, server })
  hist = step.hist
  assert.equal(step.request.beforeSeq, 11)
  assert.equal(step.page.length, 10)
  view = historySummary(hist, T, win, 90)
  assert.deepEqual(seqs(view.messages), seqs(server))
  assert.deepEqual({ remaining: view.remaining, hasMore: view.hasMore, complete: view.complete, pages: view.pages }, { remaining: 0, hasMore: false, complete: true, pages: 3 })
})

test('#297 按 id 去重并按 seq 排序：页与窗口、页与页、页内重复都只留一条，窗口内的版本优先', () => {
  const win = range(91, 130)
  const loading = beginLoad(emptyHistory(), { topicId: T, token: 1, window: win, omitted: 90 })
  // Out of order, repeated inside the page, and overlapping the window.
  const stale = msg(92, { content: 'stale copy' })
  const page = [msg(90), msg(88), msg(89), msg(88), stale, msg(91, { content: 'stale copy' }), { id: '', seq: 80 }, { id: 'no-seq' }, null]
  const hist = applyPage(loading, { topicId: T, token: 1, messages: page, limit: 40 })
  const view = historySummary(hist, T, win, 90)
  assert.deepEqual(seqs(view.messages), [88, 89, 90, ...seqs(win)])
  assert.equal(new Set(view.messages.map(m => m.id)).size, view.messages.length)
  assert.equal(view.messages.find(m => m.id === 'm92'), win[1], 'the snapshot window owns its range')
  // Loading the same page twice adds nothing and ends paging instead of looping on the same beforeSeq.
  const again = applyPage(beginLoad(hist, { topicId: T, token: 2, window: win, omitted: 90 }), { topicId: T, token: 2, messages: Array.from({ length: 40 }, () => msg(89)), limit: 40 })
  assert.deepEqual(seqs(historyMessages(again, T, win, 90)), [88, 89, 90, ...seqs(win)])
  assert.equal(again.exhausted, true)
  assert.deepEqual(seqs(mergeBySeq([msg(3), msg(1)], [msg(2), msg(1, { content: 'newer' })])), [1, 2, 3])
  assert.equal(mergeBySeq([msg(1)], [msg(1, { content: 'newer' })])[0].content, 'newer')
})

test('#297 加载完：整页恰好取尽靠计数收口，短页与空页靠应答收口', () => {
  // 80 earlier messages = two full pages: the count alone ends paging, no third request.
  const server = range(1, 120)
  const win = server.slice(-40)
  let hist = emptyHistory()
  hist = loadPage(hist, { win, omitted: 80, server }).hist
  assert.equal(historySummary(hist, T, win, 80).hasMore, true)
  hist = loadPage(hist, { win, omitted: 80, server }).hist
  let view = historySummary(hist, T, win, 80)
  assert.deepEqual({ hasMore: view.hasMore, complete: view.complete, remaining: view.remaining, total: view.messages.length }, { hasMore: false, complete: true, remaining: 0, total: 120 })
  assert.equal(hist.exhausted, false, 'a full last page is not mistaken for a short one')

  // The kernel's count says 90 but only 5 are left (trimmed meanwhile): the short page ends paging.
  const late = range(91, 130)
  hist = loadPage(emptyHistory(), { win: late, omitted: 90, server: range(86, 130) }).hist
  view = historySummary(hist, T, late, 90)
  assert.deepEqual({ hasMore: view.hasMore, complete: view.complete, remaining: view.remaining, total: view.messages.length }, { hasMore: false, complete: true, remaining: 0, total: 45 })
  assert.equal(hist.exhausted, true)

  // Nothing at all comes back: the entry gives way to the end marker, the list is unchanged.
  hist = loadPage(emptyHistory(), { win: late, omitted: 90, server: late }).hist
  view = historySummary(hist, T, late, 90)
  assert.equal(view.messages, late)
  assert.deepEqual({ hasMore: view.hasMore, complete: view.complete, expanded: view.expanded }, { hasMore: false, complete: true, expanded: true })
})

test('#297 切换话题重置已加载窗口，切回也不复活；迟到或他题的应答一律忽略', () => {
  const server = range(1, 130)
  const win = server.slice(-40)
  const expanded = loadPage(emptyHistory(), { win, omitted: 90, server }).hist
  assert.equal(historySummary(expanded, T, win, 90).messages.length, 80)

  // Rendered for another topic before any effect ran: nothing of topic A shows.
  const winB = [msg(500), msg(501)]
  const viewB = historySummary(expanded, 'tp-b', winB, 0)
  assert.equal(viewB.messages, winB)
  assert.deepEqual({ expanded: viewB.expanded, hasMore: viewB.hasMore, complete: viewB.complete, pages: viewB.pages }, { expanded: false, hasMore: false, complete: false, pages: 0 })

  const onB = advanceHistory(expanded, 'tp-b', winB, 0)
  assert.deepEqual(onB, emptyHistory('tp-b'))
  // Back on A: the plain window with its entry again.
  const backOnA = advanceHistory(onB, T, win, 90)
  const viewA = historySummary(backOnA, T, win, 90)
  assert.equal(viewA.messages, win)
  assert.deepEqual({ expanded: viewA.expanded, remaining: viewA.remaining, hasMore: viewA.hasMore }, { expanded: false, remaining: 90, hasMore: true })

  // A page requested on A answers after the switch: dropped. So is a superseded token.
  const loadingA = beginLoad(emptyHistory(), { topicId: T, token: 7, window: win, omitted: 90 })
  const switched = advanceHistory(loadingA, 'tp-b', winB, 0)
  assert.equal(applyPage(switched, { topicId: T, token: 7, messages: range(51, 90) }), switched)
  assert.equal(failLoad(switched, { topicId: T, token: 7, error: 'late' }), switched)
  assert.equal(applyPage(loadingA, { topicId: T, token: 6, messages: range(51, 90) }), loadingA)
  assert.equal(applyPage(loadingA, { topicId: 'tp-b', token: 7, messages: range(51, 90) }), loadingA)
  const idle = emptyHistory(T)
  assert.equal(applyPage(idle, { topicId: T, token: 0, messages: range(51, 90) }), idle, 'no request in flight, nothing to apply')
})

test('#297 展开后新消息到达：滑出窗口的消息留在列表里，不重不漏，窗口内的更新照常生效', () => {
  const server = range(1, 130)
  const win = server.slice(-40)
  let hist = loadPage(emptyHistory(), { win, omitted: 90, server }).hist

  // Three new messages: the window slides by three, the kernel's count before it grows by three.
  const win2 = range(94, 133)
  const before = historySummary(hist, T, win2, 93)
  assert.deepEqual(seqs(before.messages), seqs(range(51, 133)), 'complete already in the render that precedes the effect')
  assert.equal(before.remaining, 50)
  hist = advanceHistory(hist, T, win2, 93)
  assert.deepEqual(seqs(hist.older), seqs(range(51, 93)))
  const after = historySummary(hist, T, win2, 93)
  assert.deepEqual(seqs(after.messages), seqs(range(51, 133)))
  assert.deepEqual({ remaining: after.remaining, pages: after.pages, expanded: after.expanded }, { remaining: 50, pages: 1, expanded: true })
  assert.equal(advanceHistory(hist, T, win2, 93), hist, 'the same window twice records nothing')

  // The reply being streamed is saved: same ids, one refreshed object inside the window.
  const win3 = win2.map(m => (m.seq === 133 ? { ...m, content: 'final reply' } : m))
  hist = advanceHistory(hist, T, win3, 93)
  const refreshed = historyMessages(hist, T, win3, 93)
  assert.equal(refreshed.at(-1).content, 'final reply')
  assert.deepEqual(seqs(refreshed), seqs(range(51, 133)))

  // A message the kernel removed inside the window range disappears with it.
  const win4 = win3.filter(m => m.seq !== 120)
  assert.equal(historyMessages(advanceHistory(hist, T, win4, 93), T, win4, 93).some(m => m.seq === 120), false)

  // Paging further back still anchors on the earliest loaded message.
  const next = loadPage(hist, { win: win3, omitted: 93, server: range(1, 133) })
  assert.equal(next.request.beforeSeq, 51)
  assert.deepEqual(seqs(historyMessages(next.hist, T, win3, 93)), seqs(range(11, 133)))
})

test('#297 加载途中窗口滑动：页落地后与窗口之间不留缺口', () => {
  const win = range(91, 130)
  let hist = beginLoad(emptyHistory(), { topicId: T, token: 1, window: win, omitted: 90 })
  assert.equal(historySummary(hist, T, win, 90).messages, win, 'nothing changes on screen while the page loads')
  // Two messages arrive before the answer.
  const win2 = range(93, 132)
  assert.equal(historySummary(hist, T, win2, 92).messages, win2)
  hist = advanceHistory(hist, T, win2, 92)
  assert.equal(hist.status, 'loading')
  hist = applyPage(hist, { topicId: T, token: 1, messages: range(51, 90), limit: 40 })
  const view = historySummary(hist, T, win2, 92)
  assert.deepEqual(seqs(view.messages), seqs(range(51, 132)))
  assert.equal(view.remaining, 50)
})

test('#297 客户端漏看一批消息（超过一个窗口）时收起已加载历史，不显示带断档的列表', () => {
  const server = range(1, 130)
  const win = server.slice(-40)
  const hist = loadPage(emptyHistory(), { win, omitted: 90, server }).hist
  // 60 messages arrived while the page was asleep: 131..150 were in neither window.
  const far = range(151, 190)
  const view = historySummary(hist, T, far, 150)
  assert.equal(view.messages, far)
  assert.deepEqual({ expanded: view.expanded, hasMore: view.hasMore, remaining: view.remaining, complete: view.complete }, { expanded: false, hasMore: true, remaining: 150, complete: false })
  assert.deepEqual(advanceHistory(hist, T, far, 150), emptyHistory(T))
  // Storage trimming under an open history is the same case from the other side.
  const trimmed = historySummary(hist, T, win, 30)
  assert.equal(trimmed.messages, win)
  assert.equal(trimmed.remaining, 30)
  // An exact slide of a whole window (40 new messages) loses nothing and keeps the history.
  const slid = range(131, 170)
  assert.deepEqual(seqs(historySummary(hist, T, slid, 130).messages), seqs(range(51, 170)))
})

test('#297 加载失败保留现有列表并给出错误，重试沿用同一 beforeSeq 并清除错误', () => {
  const server = range(1, 130)
  const win = server.slice(-40)
  let hist = loadPage(emptyHistory(), { win, omitted: 90, server }).hist
  const shown = historyMessages(hist, T, win, 90)

  hist = beginLoad(hist, { topicId: T, token: 2, window: win, omitted: 90 })
  assert.deepEqual({ loading: historySummary(hist, T, win, 90).loading, error: hist.error }, { loading: true, error: '' })
  hist = failLoad(hist, { topicId: T, token: 2, error: 'HTTP 500' })
  let view = historySummary(hist, T, win, 90)
  assert.deepEqual({ failed: view.failed, error: view.error, loading: view.loading, hasMore: view.hasMore, complete: view.complete, remaining: view.remaining, pages: view.pages },
    { failed: true, error: 'HTTP 500', loading: false, hasMore: true, complete: false, remaining: 50, pages: 1 })
  assert.deepEqual(seqs(view.messages), seqs(shown), 'what was loaded stays on screen')
  assert.deepEqual(olderPageRequest(T, view.messages), { topicId: T, limit: 40, beforeSeq: 51 })

  const retried = loadPage(hist, { win, omitted: 90, server, token: 3 })
  assert.equal(retried.request.beforeSeq, 51)
  view = historySummary(retried.hist, T, win, 90)
  assert.deepEqual({ failed: view.failed, error: view.error, remaining: view.remaining, pages: view.pages }, { failed: false, error: '', remaining: 10, pages: 2 })
  assert.deepEqual(seqs(view.messages), seqs(range(11, 130)))

  // The very first load failing leaves the plain window; a later retry still pages from its first message.
  let first = failLoad(beginLoad(emptyHistory(), { topicId: T, token: 1, window: win, omitted: 90 }), { topicId: T, token: 1, error: 'offline' })
  assert.equal(historySummary(first, T, win, 90).messages, win)
  const win2 = range(96, 135)
  first = advanceHistory(first, T, win2, 95)
  assert.deepEqual(first.older, NO_MESSAGES, 'nothing half-loaded is kept across the failure')
  const recovered = loadPage(first, { win: win2, omitted: 95, server: range(1, 135), token: 2 })
  assert.equal(recovered.request.beforeSeq, 96)
  assert.deepEqual(seqs(historyMessages(recovered.hist, T, win2, 95)), seqs(range(56, 135)))
})

// ---- real kernel: window size and paging --------------------------------------------------------------------

test('#297 真内核：get-state 仍只带最近 40 条，beforeSeq 分页取回整个话题，归档话题同样可用', async () => {
  const root = makeTempRoot('ic-k297-')
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'),
    log: { info() {}, warn() {}, error() {}, debug() {} }, startupRecovery: false, drainOnStartup: false,
  })
  try {
    const { db } = core
    const other = db.createTopic({ title: 'other' })
    const long = db.createTopic({ title: 'long' })
    for (let i = 1; i <= 95; i++) {
      // Interleaved with another topic: seq is not contiguous within one topic.
      db.appendTopicMessage(other.id, { role: 'user', content: `other ${i}`, createdAt: 1000 + i })
      db.appendTopicMessage(long.id, { id: `lm-${i}`, role: i % 2 ? 'user' : 'assistant', content: `long ${i}`, createdAt: 2000 + i })
    }
    assert.equal(MAX_TOPIC_MESSAGES_IN_VIEW, 40)
    assert.equal(HISTORY_PAGE_SIZE, 40)

    const pageThrough = async topicId => {
      const state = await core.dispatchRpc('get-state', { activeTopicId: topicId })
      const topic = state.topics.find(t => t.id === topicId)
      const requests = []
      let hist = emptyHistory()
      for (;;) {
        const view = historySummary(hist, topicId, topic.messages, topic.messagesOmitted)
        if (!view.hasMore) return { topic, view, requests }
        const request = olderPageRequest(topicId, view.messages)
        requests.push(request)
        hist = beginLoad(hist, { topicId, token: requests.length, window: topic.messages, omitted: topic.messagesOmitted })
        const res = await core.dispatchRpc('list-topic-messages', request)
        assert.ok(res.messages.length <= request.limit)
        assert.ok(res.messages.every(m => m.topicId === topicId && m.seq < request.beforeSeq))
        hist = applyPage(hist, { topicId, token: requests.length, messages: res.messages, limit: request.limit })
        assert.ok(requests.length < 10, 'paging must terminate')
      }
    }

    const { topic, view, requests } = await pageThrough(long.id)
    assert.deepEqual({ window: topic.messages.length, omitted: topic.messagesOmitted, kind: topic.messagesWindow }, { window: 40, omitted: 55, kind: 'full' })
    assert.deepEqual(topic.messages.map(m => m.id), Array.from({ length: 40 }, (_, i) => `lm-${56 + i}`))
    assert.equal(requests.length, 2, '55 earlier messages = one full page and a short one')
    assert.deepEqual(requests.map(r => ({ topicId: r.topicId, limit: r.limit })), [{ topicId: long.id, limit: 40 }, { topicId: long.id, limit: 40 }])
    assert.equal(requests[0].beforeSeq, topic.messages[0].seq)
    assert.deepEqual(view.messages.map(m => m.id), Array.from({ length: 95 }, (_, i) => `lm-${i + 1}`))
    assert.deepEqual(view.messages.map(m => m.id), db.listTopicMessages(long.id, { limit: 500 }).messages.map(m => m.id))
    assert.deepEqual({ complete: view.complete, remaining: view.remaining }, { complete: true, remaining: 0 })
    // Reading history changed nothing in storage.
    assert.equal(db.listTopicMessages(long.id, { limit: 1 }).total, 95)

    await core.dispatchRpc('archive-topic', { topicId: long.id })
    const archived = await pageThrough(long.id)
    assert.equal(archived.topic.archived, true)
    assert.deepEqual({ window: archived.topic.messages.length, omitted: archived.topic.messagesOmitted }, { window: 40, omitted: 55 })
    assert.equal(archived.view.messages.length, 95)
    assert.equal(archived.view.complete, true)
  } finally {
    await core.dispose()
    removeTempRoot(root)
  }
})

// ---- wiring ----------------------------------------------------------------------------------------------

test('#297 接线：未读计数仍按内核总数，样式只用 token 且位于 #81 块之前，中英文词条齐全', () => {
  const view = read('frontend/src/components/WorkbenchView.jsx')
  assert.match(view, /const history = useTopicHistory\(activeTopic, \{ onBeforePrepend: notePrepend \}\)\s*const topicMessages = history\.messages/)
  assert.match(view, /const messageCount = Number\(activeTopic\?\.messagesOmitted \|\| 0\) \+ \(activeTopic\?\.messages\?\.length \|\| 0\)/)

  const hook = read('frontend/src/components/useTopicHistory.js')
  assert.match(hook, /rpc\('list-topic-messages', request\)/)
  assert.doesNotMatch(hook, /get-state|afterSeq/)

  for (const key of ['topicHistory.allLoaded', 'topicHistory.failed', 'topicHistory.loadOlder', 'topicHistory.loadOlderHint', 'topicHistory.loading', 'topicHistory.retry']) {
    assert.ok(zh[key] && en[key], key)
  }
  assert.equal(zh['topicHistory.loadOlder'], '查看更早消息（还有 {count} 条）')

  const css = read('frontend/src/styles/app.css')
  const start = css.indexOf('/* k297 Entry above the oldest message')
  const end = css.indexOf('/* Chief stream: inline tool pills')
  assert.ok(start > 0 && end > start && end < css.indexOf(' * #81 Mobile touch targets'), '#297 rules sit before the #81 block')
  const block = css.slice(start, end)
  // Comments count too: the repo-wide guards read the whole sheet, so a card number written as a hash plus three
  // digits in a comment is taken for a colour literal.
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|!important/, 'tokens only, comments included')
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'app.css stays free of colour literals')
  assert.match(read('web/dist/app.css'), /\.ic-history-loader-btn\s*\{/, 'web/dist/app.css ships the rules')
})

// ---- real Chromium ---------------------------------------------------------------------------------------

const pad = n => String(n).padStart(3, '0')
const chatIdOf = m => (m.role === 'assistant' ? m.runId || m.id : m.id)
/** Top-level entries of the rendered list, in order (a collapsed failure run is one entry). */
const expectedChatIds = messages => groupTopicMessages(messages).map(e => (e.type === 'message' ? chatIdOf(e.msg) : e.id))

function seedLongTopic(db, topicId, count, prefix = 'm') {
  let createdAt = Date.now() - (count + 5) * 60_000
  for (let i = 1; i <= count; i++) {
    let row
    if (i >= 49 && i <= 52) {
      // A failure run that straddles a page boundary (pages end at 50 | 51): it regroups when the page lands.
      row = { role: 'system', content: `执行失败：第 ${i} 次上游 HTTP 500`, meta: { kind: 'run_failed', error: 'HTTP 500 upstream', errorCode: 'provider_http_500' } }
    } else if (i % 20 === 0) {
      row = { role: 'user', content: `[自动唤醒] 第 ${i} 条：任务卡已完成`, meta: { automatedWake: true, trigger: 'completed' } }
    } else if (i % 10 === 5) {
      row = { role: 'user', content: `第 ${i} 条：请执行者核对构建产物`, meta: { role: 'executor', agentId: 'agent-builder', agentName: 'Builder' } }
    } else if (i % 2) {
      row = { role: 'user', content: `第 ${i} 条：这一步的进展如何？` }
    } else {
      row = { role: 'assistant', content: `第 ${i} 条回复：\n\n- 已核对改动范围\n- 门禁通过，等待审查\n\n下一步继续推进。` }
    }
    db.appendTopicMessage(topicId, { id: `${prefix}${pad(i)}`, createdAt, ...row })
    createdAt += 60_000
  }
}

/** 80 turns, user / assistant in turn unless `special(i)` gives the row: the window is 41..80, the one page 1..40. */
function seedBoundaryTopic(db, topicId, prefix, special = () => null) {
  let createdAt = Date.now() - 90 * 60_000
  for (let i = 1; i <= 80; i++) {
    const row = special(i) || (i % 2
      ? { role: 'user', content: `第 ${i} 条：这一步的进展如何？` }
      : { role: 'assistant', content: `第 ${i} 条回复：已核对，继续推进。` })
    db.appendTopicMessage(topicId, { id: `${prefix}${pad(i)}`, createdAt, ...row })
    createdAt += 60_000
  }
}
const longReply = i => ({ role: 'assistant', content: `第 ${i} 条回复，逐项核对：\n\n${Array.from({ length: 40 }, (_, n) => `- 第 ${n + 1} 项：已核对`).join('\n')}` })
const failedRun = i => ({ role: 'system', content: `执行失败：第 ${i} 次上游 HTTP 500`, meta: { kind: 'run_failed', error: 'HTTP 500 upstream', errorCode: 'provider_http_500' } })

function pageHooks() {
  window.__errors = []
  addEventListener('error', e => window.__errors.push(String(e.message || e)))
  addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.message || e.reason)))
  const origError = console.error.bind(console)
  console.error = (...args) => { window.__errors.push(args.map(String).join(' ')); origError(...args) }
  localStorage.setItem('infinite-code:welcome-seen', '1')
  sessionStorage.setItem('infinite-code:welcome-seen', '1')
  window.byId = id => document.querySelector('[data-testid="' + id + '"]')
  window.chat = () => byId('chat-messages')
  window.gap = () => chat().scrollHeight - chat().scrollTop - chat().clientHeight
  window.chatIds = () => [...document.querySelectorAll('.ic-chat-history > [data-chat-id]:not([data-testid="live-run-block"])')].map(el => el.dataset.chatId)
  // Offset of a message from the top of the scroll viewport, in CSS px.
  window.topOf = id => {
    const el = chat().querySelector('[data-chat-id="' + id + '"]')
    return el ? Math.round((el.getBoundingClientRect().top - chat().getBoundingClientRect().top) * 100) / 100 : null
  }
  window.loader = () => {
    const row = byId('history-loader')
    const btn = byId('history-load-older')
    if (!row) return null
    return {
      state: row.dataset.state, label: btn.textContent.trim(), busy: btn.getAttribute('aria-busy') || '',
      title: btn.getAttribute('title') || '', height: Math.round(row.getBoundingClientRect().height * 100) / 100,
      error: byId('history-load-error')?.textContent || '', first: row === document.querySelector('.ic-chat-history').firstElementChild,
    }
  }
  window.geometry = () => ({ top: chat().scrollTop, height: chat().scrollHeight, client: chat().clientHeight })
  window.rectOf = target => {
    const el = typeof target === 'string' ? document.querySelector(target) : target
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, w: r.width, h: r.height }
  }
  window.pageCalls = () => (window.__icRpcLog || []).filter(r => r.name === 'list-topic-messages').length
  // The first message whose top edge is on screen: what a reader would call the first message they see.
  window.firstInView = () => {
    const view = chat().getBoundingClientRect()
    return [...chat().querySelectorAll('.ic-chat-history > [data-chat-id]')].find(el => el.getBoundingClientRect().top >= view.top)?.dataset.chatId || null
  }
  window.partOf = (id, selector) => chat().querySelector('[data-chat-id="' + id + '"] ' + selector)
  window.bubbleTop = id => Math.round((partOf(id, '.ic-msg-bubble').getBoundingClientRect().top - chat().getBoundingClientRect().top) * 100) / 100
  // A reader's scroll at the one moment no input can be aimed at: `__scrollAfterPage` px, right after the app has
  // taken the next history page and before it is rendered (same task: the hops outlast the app's own awaits).
  const json = Response.prototype.json
  Response.prototype.json = function () {
    const parsed = json.call(this)
    const px = window.__scrollAfterPage
    if (!px || !this.url.includes('/api/rpc/list-topic-messages')) return parsed
    window.__scrollAfterPage = 0
    return parsed.then(data => {
      let hops = 20
      const hop = () => { if (--hops) queueMicrotask(hop); else chat().scrollTop += px }
      queueMicrotask(hop)
      return data
    })
  }
}

renderTest('#297 真渲染：入口、加载中/失败重试/加载完、滚动锚点、新消息与流式、切话题、归档、英文与手机、分页交界处的长回复', {
  skip: !binary && 'Chromium / Chrome not found',
  timeout: 120_000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k297-')
  let web, oldWeb, prefixWeb, browser, page, core, runtime
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  const handlers = new Set()
  let turn = null
  let turns = 0
  const adapter = {
    onUpdate(fn) { handlers.add(fn); return () => handlers.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    prompt() { turns += 1; turn = Promise.withResolvers(); return turn.promise },
    async cancel() { turn?.resolve({ stopReason: 'cancelled' }) },
  }

  try {
    runtime = createSessionRuntime({ dataDir: root, adapter, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
    core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, firstResponseTimeoutMs: 60_000, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    await core.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })

    const archivedTopic = (await core.dispatchRpc('create-topic', { title: '归档长话题' })).topic
    seedLongTopic(db, archivedTopic.id, 55, 'a')
    await core.dispatchRpc('archive-topic', { topicId: archivedTopic.id })
    const shortTopic = (await core.dispatchRpc('create-topic', { title: '短话题' })).topic
    for (let i = 1; i <= 6; i++) db.appendTopicMessage(shortTopic.id, { id: `s${pad(i)}`, role: i % 2 ? 'user' : 'assistant', content: `短话题第 ${i} 条` })
    const longTopic = (await core.dispatchRpc('create-topic', { title: '长话题：发布前核对' })).topic
    seedLongTopic(db, longTopic.id, 130)
    const all = () => db.listTopicMessages(longTopic.id, { limit: 500 }).messages
    const seqOf = id => all().find(m => m.id === id).seq

    web = createStandaloneServer({ core, runtime })
    const base = `http://127.0.0.1:${(await web.listen(0)).port}`
    if (evidenceDir && baselineDist) {
      assert.ok(existsSync(join(baselineDist, 'app.js')), 'IC_K297_BASELINE_DIST must hold a built web/dist')
      oldWeb = createStandaloneServer({ core, runtime, webDistDir: baselineDist })
    }
    const oldBase = oldWeb ? `http://127.0.0.1:${(await oldWeb.listen(0)).port}` : ''

    // Every history page goes through this hook: park it, fail it, or just record it.
    const pages = []
    let pageHook = null
    const dispatch = core.dispatchRpc
    core.dispatchRpc = async (name, payload, ...rest) => {
      if (name === 'list-topic-messages') {
        pages.push({ ...payload })
        if (pageHook) await pageHook(payload)
      }
      return dispatch.call(core, name, payload, ...rest)
    }

    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    const wait = (expr, what = expr) => waitFor(() => evaluate(expr), 20_000, what)
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageHooks})();` })

    // Evidence mode: raw screenshots plus the rectangles the comparison boards outline.
    const marks = {}
    const facts = {}
    const shot = async name => {
      if (!evidenceDir) return
      mkdirSync(evidenceDir, { recursive: true })
      await settleFrames(evaluate, 2)
      marks[name] = await evaluate(`({
        pane: rectOf('.ic-chat-pane') || rectOf('[data-testid="chat-messages"]'), messages: rectOf('[data-testid="chat-messages"]'),
        loader: rectOf('[data-testid="history-loader"]'), end: rectOf('[data-testid="history-complete"]'),
        m091: rectOf(chat().querySelector('[data-chat-id="m091"]')),
        b041: rectOf(chat().querySelector('[data-chat-id="b041"]')),
      })`)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(data, 'base64'))
    }
    // The base commit's UI at the top of the same topic (evidence only).
    const oldTop = async name => {
      await evaluate('chat().scrollTop = 0')
      await wait(`chat().scrollTop === 0 && !!byId('jump-to-bottom')`, 'old UI at the top')
      assert.equal(await evaluate(`!!byId('history-loader')`), false, 'the base commit has no entry')
      await shot(name)
    }
    const open = async ({ origin = base, topicId, w = 1440, h = 900, mobile = false, theme = 'light', locale = 'zh' }) => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile })
      await send('Page.navigate', { url: `${origin}/?theme=${theme}&topic=${topicId}` })
      await wait(`!!document.querySelector('.ic-shell[data-ic-ready="true"]')`, `ready ${topicId}`)
      if (await evaluate(`localStorage.getItem('infinite-code:locale') || 'zh'`) !== locale) {
        await evaluate(`localStorage.setItem('infinite-code:locale', ${JSON.stringify(locale)}); location.reload()`)
        await wait(`!!document.querySelector('.ic-shell[data-ic-ready="true"]') && localStorage.getItem('infinite-code:locale') === ${JSON.stringify(locale)}`, `locale ${locale}`)
      }
      await wait(`chatIds().length > 0 && gap() <= 1`, `messages of ${topicId}`)
    }
    const ids = () => evaluate('chatIds()')
    const waitIds = async (expected, what) => {
      await wait(`chatIds().length === ${expected.length}`, `${what}: ${expected.length} entries`)
      assert.deepEqual(await ids(), expected, what)
    }
    // Scroll to the very top as a reader would and wait until the list has stopped following the bottom.
    const toTop = async () => {
      await evaluate('chat().scrollTop = 0')
      await wait(`chat().scrollTop === 0 && !!byId('jump-to-bottom')`, 'reader at the top')
      await settleFrames(evaluate, 2)
    }
    const clickLoader = () => evaluate(`byId('history-load-older').click()`)
    const near = (actual, expected, what, tolerance = 1) => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} vs ${expected}`)

    // ---- 1. First paint: the newest 40 only, the entry above them, no history request -----------------------
    if (oldBase) {
      await open({ origin: oldBase, topicId: longTopic.id })
      await shot('before-initial-bottom-light-desktop')
      await oldTop('before-entry-light-desktop')
    }
    await open({ topicId: longTopic.id })
    await waitIds(expectedChatIds(all().slice(-40)), 'initial window = newest 40')
    assert.deepEqual(await evaluate('loader()'), {
      state: 'idle', label: '查看更早消息（还有 90 条）', busy: '', title: '向前加载 40 条更早的消息，当前阅读位置保持不动', height: 28, error: '', first: true,
    })
    assert.equal(await evaluate(`(() => {
      const entry = byId('history-loader')
      const rows = [...document.querySelectorAll('.ic-chat-history > [data-chat-id]')]
      return rows.length > 0 && rows.every(el => entry.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING
        && el.getBoundingClientRect().top >= entry.getBoundingClientRect().bottom)
    })()`), true, 'the entry comes before every message, in the document and on screen')
    assert.equal(await evaluate('pageCalls()'), 0, 'opening a long topic fetches no history page')
    assert.equal(pages.length, 0)
    Object.assign(facts, { windowSize: (await ids()).length, pageCallsOnOpen: pages.length })
    assert.equal(await evaluate(`!!byId('history-complete')`), false)
    const stateOnLoad = await dispatch.call(core, 'get-state', { activeTopicId: longTopic.id })
    assert.equal(stateOnLoad.topics.find(t => t.id === longTopic.id).messages.length, 40)
    await shot('after-initial-bottom-light-desktop')

    await toTop()
    await shot('after-entry-light-desktop')
    await shot('before-loadolder-light-desktop')

    // ---- 2. One click: loading state, then the page lands above and the reader does not move ---------------
    const gate = createDeferredGate()
    pageHook = () => gate.enter()
    let before = await evaluate(`({ ...geometry(), m091: topOf('m091'), m093: topOf('m093') })`)
    assert.equal(before.top, 0)
    await clickLoader()
    await gate.waitEntered(1, { label: 'first history page request' })
    await wait(`loader()?.state === 'loading'`, 'loading state')
    assert.deepEqual(await evaluate('loader()'), { state: 'loading', label: '正在加载更早消息…', busy: 'true', title: '', height: 28, error: '', first: true })
    assert.deepEqual(pages.at(-1), { topicId: longTopic.id, limit: 40, beforeSeq: seqOf('m091') })
    // Clicking again while the page loads sends nothing.
    await clickLoader()
    await settleFrames(evaluate, 3)
    assert.equal(gate.enteredCount, 1)
    assert.deepEqual(await evaluate(`({ ...geometry(), m091: topOf('m091'), m093: topOf('m093') })`), before, 'nothing moves while loading')
    await shot('after-loading-light-desktop')
    gate.release()

    await waitIds(expectedChatIds(all().slice(-80)), 'first page prepended in order, no duplicates')
    let after = await evaluate(`({ ...geometry(), m091: topOf('m091'), m093: topOf('m093') })`)
    near(after.m091, before.m091, 'the first message on screen keeps its place')
    near(after.m093, before.m093, 'the messages below keep their place')
    assert.ok(after.height - before.height > 1000, `the page added real height (${after.height - before.height}px)`)
    near(after.top - before.top, after.height - before.height, 'scrollTop moved by exactly what was added above')
    assert.equal((await evaluate('loader()')).label, '查看更早消息（还有 50 条）')
    assert.equal(await evaluate(`!!byId('jump-to-bottom') && !byId('jump-to-bottom-count')`), true, 'still reading history, nothing counted as new')
    Object.assign(facts, {
      anchorBefore: before.m091, anchorAfter: after.m091, scrollTopBefore: before.top, scrollTopAfter: after.top,
      heightAdded: after.height - before.height,
    })
    await shot('after-loadolder-light-desktop')

    // ---- 3. Failure keeps the list and offers retry; the retry regroups a failure run across the boundary ---
    await toTop()
    await shot('after-loadolder-top-light-desktop')
    assert.equal((await ids())[0], 'fail-group-m051', 'the list starts with the tail of a failure run')
    pageHook = () => { throw Object.assign(new Error('历史分页读取失败（测试注入）'), { status: 500 }) }
    before = await evaluate(`({ ...geometry(), m053: topOf('m053'), ids: chatIds().length })`)
    await clickLoader()
    await wait(`loader()?.state === 'error'`, 'error state')
    const failed = await evaluate('loader()')
    assert.deepEqual({ state: failed.state, label: failed.label, busy: failed.busy, height: failed.height, first: failed.first }, { state: 'error', label: '重试', busy: '', height: 28, first: true })
    assert.equal(failed.error, '更早消息加载失败：历史分页读取失败（测试注入）')
    assert.deepEqual(await evaluate(`({ ...geometry(), m053: topOf('m053'), ids: chatIds().length })`), before, 'a failed load changes nothing on screen')
    await shot('after-error-light-desktop')

    pageHook = null
    await clickLoader()
    await waitIds(expectedChatIds(all().slice(-120)), 'retry prepends the second page')
    assert.deepEqual(pages.slice(-2).map(p => p.beforeSeq), [seqOf('m051'), seqOf('m051')], 'the retry asks for the same page')
    const regrouped = await ids()
    assert.ok(regrouped.includes('fail-group-m049') && !regrouped.includes('fail-group-m051'), 'the failure run regrouped with the new page')
    after = await evaluate(`({ ...geometry(), m053: topOf('m053') })`)
    near(after.m053, before.m053, 'the reader keeps their place although the first entry on screen was regrouped')
    near(after.top - before.top, after.height - before.height, 'scrollTop moved by exactly what was added above')
    assert.equal((await evaluate('loader()')).label, '查看更早消息（还有 10 条）')

    // ---- 4. Last page: the entry becomes the start-of-conversation marker ----------------------------------
    await toTop()
    before = await evaluate(`({ ...geometry(), m011: topOf('m011'), m013: topOf('m013') })`)
    await clickLoader()
    await waitIds(expectedChatIds(all()), 'the whole topic is on screen')
    assert.equal(pages.at(-1).beforeSeq, seqOf('m011'))
    assert.equal(await evaluate('loader()'), null, 'no entry once everything is loaded')
    assert.equal(await evaluate(`byId('history-complete')?.textContent`), '已是最早的消息')
    after = await evaluate(`({ ...geometry(), m011: topOf('m011'), m013: topOf('m013') })`)
    near(after.m011, before.m011, 'last page: the first message on screen keeps its place')
    near(after.m013, before.m013, 'last page: the messages below keep their place')
    const pagesSoFar = pages.length
    assert.equal(pagesSoFar, 4, 'three pages plus one failed attempt')
    // Messages that came in through history pages render exactly like the window's: wake notices stay folded
    // into one-line reminders, the failure run stays one collapsed group, executor turns keep their label.
    assert.deepEqual(await evaluate(`({
      wakes: [...document.querySelectorAll('[data-testid="topic-wake-notice"]')].map(el => el.dataset.chatId),
      groups: [...document.querySelectorAll('[data-testid="failure-group"]')].map(el => [el.dataset.chatId, el.dataset.count, el.dataset.expanded]),
      executor: [...document.querySelectorAll('.ic-msg.user .ic-msg-meta')].filter(el => el.textContent.includes('→ Builder')).length,
      rawWakeBubbles: [...document.querySelectorAll('.ic-msg .ic-msg-bubble')].filter(el => el.textContent.includes('[自动唤醒]')).length,
    })`), {
      wakes: ['m020', 'm040', 'm060', 'm080', 'm100', 'm120'],
      groups: [['fail-group-m049', '4', 'false']],
      executor: 13,
      rawWakeBubbles: 0,
    })
    await toTop()
    await shot('after-complete-light-desktop')

    // ---- 5. New messages while reading history: nothing loaded is lost, the reader stays put ---------------
    before = await evaluate(`({ ...geometry(), m003: topOf('m003') })`)
    const arrive = (id, content) => {
      const message = db.appendTopicMessage(longTopic.id, { id, role: 'assistant', content })
      web.broadcast({ type: 'core.topic.message', data: { topicId: longTopic.id, message } })
    }
    arrive('m131', '第 131 条：新到的回复')
    await wait(`byId('jump-to-bottom-count')?.textContent === '1'`, 'one new message counted')
    await waitIds(expectedChatIds(all()), 'history kept after a new message')
    for (const n of [132, 133, 134]) arrive(`m${n}`, `第 ${n} 条：连续新到的回复`)
    await wait(`byId('jump-to-bottom-count')?.textContent === '4'`, 'four new messages counted')
    await waitIds(expectedChatIds(all()), 'history kept while the window slides')
    after = await evaluate(`({ ...geometry(), m003: topOf('m003') })`)
    assert.equal(after.top, before.top, 'new messages do not move a reader of old history')
    near(after.m003, before.m003, 'the message being read keeps its place')
    assert.equal(pages.length, pagesSoFar, 'new messages trigger no history request')

    // ---- 6. A streamed turn while history is open -----------------------------------------------------------
    await core.dispatchRpc('send-topic-message', { topicId: longTopic.id, content: '流式一问：现在到哪一步了？' })
    await waitFor(() => turns >= 1, 10_000, 'adapter turn started')
    const sessionId = db.getTopic(longTopic.id).sessionId
    for (const fn of handlers) fn({ sessionId, type: 'text.delta', text: '流式输出片段：正在核对最后一项。' })
    await wait(`byId('live-run-block')?.textContent.includes('流式输出片段')`, 'streamed text on screen')
    assert.deepEqual((await ids()).slice(0, 3), expectedChatIds(all()).slice(0, 3), 'the oldest loaded messages are still there while streaming')
    assert.equal(await evaluate('chatIds().length'), expectedChatIds(all()).length)
    turn.resolve({ stopReason: 'end_turn' })
    await waitFor(() => !db.getTopic(longTopic.id).running, 10_000, 'turn settled')
    await wait(`!byId('live-run-block')`, 'live block replaced by the saved reply')
    await waitIds(expectedChatIds(all()), 'history kept after the streamed reply was saved')
    assert.equal(all().length, 136)
    assert.equal(await evaluate(`byId('history-complete')?.textContent`), '已是最早的消息')
    assert.equal(pages.length, pagesSoFar)

    // ---- 7. Switching topics resets the loaded history ------------------------------------------------------
    await evaluate(`byId('topic-row-${shortTopic.id}').click()`)
    await waitIds(['s001', 's002', 's003', 's004', 's005', 's006'], 'short topic')
    assert.equal(await evaluate(`!byId('history-loader') && !byId('history-complete')`), true, 'a short topic shows neither entry nor marker')
    await evaluate(`byId('topic-row-${longTopic.id}').click()`)
    await waitIds(expectedChatIds(all().slice(-40)), 'back on the long topic: the newest 40 again')
    await wait(`loader()?.label === '查看更早消息（还有 96 条）' && gap() <= 1 && !byId('jump-to-bottom')`, 'entry reset, list at the bottom')
    assert.equal(pages.length, pagesSoFar, 'switching topics fetches no history page')

    // ---- 8. Archived topic ----------------------------------------------------------------------------------
    await open({ topicId: archivedTopic.id })
    await waitIds(expectedChatIds(db.listTopicMessages(archivedTopic.id, { limit: 500 }).messages.slice(-40)), 'archived topic window')
    assert.equal((await evaluate('loader()')).label, '查看更早消息（还有 15 条）')
    await toTop()
    await clickLoader()
    await waitIds(expectedChatIds(db.listTopicMessages(archivedTopic.id, { limit: 500 }).messages), 'archived topic fully loaded')
    assert.equal(await evaluate(`byId('history-complete')?.textContent`), '已是最早的消息')
    assert.equal(pages.at(-1).topicId, archivedTopic.id)

    // ---- 9. Dark, English, phone -----------------------------------------------------------------------------
    await open({ topicId: longTopic.id, theme: 'dark' })
    await toTop()
    await shot('after-entry-dark-desktop')

    await open({ topicId: longTopic.id, locale: 'en' })
    await toTop()
    const english = await evaluate('loader()')
    assert.deepEqual({ label: english.label, title: english.title }, { label: 'Show earlier messages (96 more)', title: 'Loads 40 earlier messages and keeps your place' })
    await shot('after-entry-en-light-desktop')
    before = await evaluate(`({ ...geometry(), anchor: topOf(chatIds()[0]), id: chatIds()[0] })`)
    await clickLoader()
    await wait(`loader()?.label === 'Show earlier messages (56 more)'`, 'English count after one page')
    near(await evaluate(`topOf(${JSON.stringify(before.id)})`), before.anchor, 'English: the reader keeps their place')

    await open({ topicId: longTopic.id, w: 390, h: 844, mobile: true, locale: 'zh' })
    await evaluate(`document.querySelector('[data-testid="chat-messages"]').scrollTop = 0`)
    await wait(`chat().scrollTop === 0 && !!byId('jump-to-bottom')`, 'phone: reader at the top')
    await settleFrames(evaluate, 2)
    const phone = await evaluate(`(() => {
      const btn = byId('history-load-older')
      const r = btn.getBoundingClientRect()
      const hit = y => btn.contains(document.elementFromPoint(r.left + r.width / 2, y)) || document.elementFromPoint(r.left + r.width / 2, y) === btn
      const mid = r.top + r.height / 2
      return {
        label: btn.textContent.trim(), drawn: Math.round(r.height), hitTop: hit(mid - 19), hitBottom: hit(mid + 19),
        inside: r.left >= 0 && r.right <= innerWidth, docOverflow: document.documentElement.scrollWidth - innerWidth,
        listOverflow: chat().scrollWidth - chat().clientWidth,
      }
    })()`)
    assert.deepEqual(phone, { label: '查看更早消息（还有 96 条）', drawn: 28, hitTop: true, hitBottom: true, inside: true, docOverflow: 0, listOverflow: 0 })
    await shot('after-entry-light-phone')
    before = await evaluate(`({ ...geometry(), anchor: topOf(chatIds()[0]), id: chatIds()[0] })`)
    await clickLoader()
    await wait(`loader()?.label === '查看更早消息（还有 56 条）'`, 'phone: one page loaded')
    near(await evaluate(`topOf(${JSON.stringify(before.id)})`), before.anchor, 'phone: the reader keeps their place')
    await shot('after-loadolder-light-phone')

    assert.deepEqual(await evaluate('window.__errors'), [], 'no page errors')

    // ---- Evidence only: the same states on the base commit's UI (no entry), then the comparison boards ------
    if (oldBase) {
      await open({ origin: oldBase, topicId: longTopic.id, theme: 'dark' })
      await oldTop('before-entry-dark-desktop')
      await open({ origin: oldBase, topicId: longTopic.id, locale: 'en' })
      await oldTop('before-entry-en-light-desktop')
      await open({ origin: oldBase, topicId: longTopic.id, w: 390, h: 844, mobile: true, locale: 'zh' })
      await oldTop('before-entry-light-phone')
    }
    // ---- 9. Review: the page that lands ends in a long reply, which folds to 248px right after it mounts ------
    // (Topics made here, after every screenshot of the confirmed UI, so those keep the sidebar they were taken with.)
    const topicOf = async (title, prefix, special) => {
      const topic = (await core.dispatchRpc('create-topic', { title })).topic
      seedBoundaryTopic(db, topic.id, prefix, special)
      return { id: topic.id, all: () => db.listTopicMessages(topic.id, { limit: 500 }).messages }
    }
    const edge = await topicOf('长回复在分页交界', 'b', i => (i === 40 ? longReply(i) : null))
    const place = `({ ...geometry(), b041: topOf('b041'), b042: topOf('b042'), b043: topOf('b043'), first: firstInView() })`
    const foldOf = id => evaluate(`(() => {
      const clamp = partOf(${JSON.stringify(id)}, '[data-testid="msg-clamp"]')
      return { clamped: clamp.dataset.clamped, shown: Math.round(clamp.getBoundingClientRect().height), natural: clamp.querySelector('.ic-msg-clamp-inner').scrollHeight }
    })()`)
    const toEdgeTop = async origin => {
      await open({ origin, topicId: edge.id })
      await waitIds(expectedChatIds(edge.all().slice(-40)), 'boundary topic: newest 40')
      await toTop()
      assert.equal(await evaluate('firstInView()'), 'b041')
    }
    if (evidenceDir && prefixDist) {
      // Evidence only: the same clicks on the build before this fix throw the reader forward by what the reply folds.
      assert.ok(existsSync(join(prefixDist, 'app.js')), 'IC_K297_PREFIX_DIST must hold a built web/dist')
      prefixWeb = createStandaloneServer({ core, runtime, webDistDir: prefixDist })
      await toEdgeTop(`http://127.0.0.1:${(await prefixWeb.listen(0)).port}`)
      const was = await evaluate(place)
      await clickLoader()
      await waitIds(expectedChatIds(edge.all()), 'before the fix: whole topic on screen')
      await settleFrames(evaluate, 2)
      const thrown = await evaluate(place)
      const fold = await foldOf('b040')
      near(was.b041 - thrown.b041, fold.natural - fold.shown, 'before the fix: the reader is thrown forward by exactly what the long reply folded', 2)
      assert.notEqual(thrown.first, 'b041')
      facts.longReplyBeforeFix = { sha: process.env.IC_K297_PREFIX_SHA || '', b041Before: was.b041, b041After: thrown.b041, firstInView: thrown.first }
      await shot('before-longreply-light-desktop')
    }

    await toEdgeTop(base)
    before = await evaluate(place)
    await shot('after-longreply-start-light-desktop')
    await clickLoader()
    await waitIds(expectedChatIds(edge.all()), 'boundary topic: whole topic on screen')
    await settleFrames(evaluate, 2)
    const fold = await foldOf('b040')
    assert.equal(fold.clamped, 'true', 'the last message of the page is a folded long reply')
    assert.equal(fold.shown, 248)
    assert.ok(fold.natural - fold.shown > 500, `the reply folded by a lot (${fold.natural}px to ${fold.shown}px)`)
    after = await evaluate(place)
    near(after.b041, before.b041, 'a long reply folding at the page boundary leaves the first message on screen where it was')
    near(after.b042, before.b042, 'and the messages below it')
    near(after.b043, before.b043, 'and the messages below it')
    assert.equal(after.first, 'b041', 'the reader still starts at the same message')
    near(after.top - before.top, after.height - before.height, 'scrollTop moved by exactly what stayed above after the reply folded')
    assert.equal(await evaluate(`byId('history-complete')?.textContent`), '已是最早的消息')
    assert.deepEqual(await evaluate('window.__errors'), [], 'no page errors')
    Object.assign(facts, { longReply: { natural: fold.natural, folded: fold.shown, b041Before: before.b041, b041After: after.b041, firstInView: after.first } })
    await shot('after-longreply-light-desktop')

    // The same page landing while the reader keeps scrolling (1px a frame): only their own movement shows.
    await toEdgeTop(base)
    before = await evaluate(place)
    const landing = createDeferredGate()
    pageHook = () => landing.enter()
    await clickLoader()
    await landing.waitEntered(1, { label: 'history page while the reader scrolls' })
    await evaluate(`(() => {
      window.__scrolled = 0
      const step = () => {
        if (window.__scrolled < 0) return
        chat().scrollTop += 1
        window.__scrolled += 1
        requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })()`)
    await settleFrames(evaluate, 3)
    landing.release()
    pageHook = null
    await waitIds(expectedChatIds(edge.all()), 'the page landed mid-scroll')
    await settleFrames(evaluate, 3)
    const scrolling = await evaluate(`(() => { const scrolled = window.__scrolled; window.__scrolled = -1; return { scrolled, b041: topOf('b041'), b043: topOf('b043') } })()`)
    assert.ok(scrolling.scrolled >= 6, `the reader was scrolling before and after the page landed (${scrolling.scrolled}px)`)
    near(scrolling.b041, before.b041 - scrolling.scrolled, 'mid-scroll: the first message moved by the reader\'s own scrolling only')
    near(scrolling.b043, before.b043 - scrolling.scrolled, 'mid-scroll: so did the messages below')
    assert.deepEqual(await evaluate('window.__errors'), [], 'no page errors')

    // ---- 10. The reply above takes the label off the first message; the reader scrolls while the page is on its way
    const twin = await topicOf('交界处连续两条回复', 'c', i => (i === 41 ? { role: 'assistant', content: '第 41 条回复：接着上一条继续。' } : null))
    await open({ topicId: twin.id })
    await waitIds(expectedChatIds(twin.all().slice(-40)), 'label topic: newest 40')
    await toTop()
    const labelled = `({ label: !!partOf('c041', '> .ic-msg-meta'), bubble: bubbleTop('c041'), c043: topOf('c043'), c044: topOf('c044') })`
    before = await evaluate(labelled)
    assert.equal(before.label, true, 'the first message of the window carries the sender label')
    await evaluate('window.__scrollAfterPage = 24')
    await clickLoader()
    await waitIds(expectedChatIds(twin.all()), 'label topic: whole topic on screen')
    await settleFrames(evaluate, 2)
    after = await evaluate(labelled)
    assert.equal(after.label, false, 'the reply above it now carries the label')
    near(after.bubble, before.bubble - 24, 'the bubble of the first message moved by the reader\'s 24px only, not by the label it lost')
    near(after.c043, before.c043 - 24, 'the messages below moved by the reader\'s 24px only')
    near(after.c044, before.c044 - 24, 'the messages below moved by the reader\'s 24px only')
    assert.deepEqual(await evaluate('window.__errors'), [], 'no page errors')

    // ---- 11. Everything on screen is regrouped away: what was below the fold keeps its place ----------------
    // The window opens with 25 of a run of 35 failures; expanded, they fill the screen. The page brings the other
    // 10, the run becomes a new (collapsed) group, and no message that was on screen is left to hold on to.
    const run = await topicOf('整屏都是失败记录', 'd', i => (i >= 31 && i <= 65 ? failedRun(i) : null))
    await open({ topicId: run.id })
    await waitIds(expectedChatIds(run.all().slice(-40)), 'failure topic: newest 40')
    await toTop()
    assert.equal((await ids())[0], 'fail-group-d041')
    await evaluate(`byId('failure-group-toggle').click()`)
    await wait(`byId('failure-group')?.dataset.expanded === 'true' && topOf('d066') > geometry().client`, 'the expanded failure run fills the screen')
    await settleFrames(evaluate, 2)
    before = await evaluate(`({ ...geometry(), d066: topOf('d066'), d067: topOf('d067') })`)
    assert.equal(before.top, 0)
    await clickLoader()
    await waitIds(expectedChatIds(run.all()), 'failure topic: whole topic on screen')
    await settleFrames(evaluate, 2)
    assert.deepEqual(await evaluate(`[byId('failure-group').dataset.chatId, byId('failure-group').dataset.count, byId('failure-group').dataset.expanded]`), ['fail-group-d031', '35', 'false'])
    after = await evaluate(`({ ...geometry(), d066: topOf('d066'), d067: topOf('d067') })`)
    near(after.d066, before.d066, 'nothing that was on screen survived: the first message below keeps its place')
    near(after.d067, before.d067, 'nothing that was on screen survived: the messages below keep their place')
    near(after.top - before.top, after.height - before.height, 'scrollTop moved by what the list grew')
    assert.deepEqual(await evaluate('window.__errors'), [], 'no page errors')

    if (evidenceDir && existsSync(join(repo, 'evidence/k297/boards.mjs'))) {
      const { buildBoards } = await import('../evidence/k297/boards.mjs')
      const boards = await buildBoards({
        send, evaluate, wait, visualDir: evidenceDir, outDir: join(evidenceDir, '..'), tmpDir: root, marks, facts,
        baseSha: process.env.IC_K297_BASELINE_SHA || 'base', hasBaseline: Boolean(oldBase),
        prefixSha: process.env.IC_K297_PREFIX_SHA || '', hasPrefix: Boolean(prefixWeb),
      })
      writeFileSync(join(evidenceDir, '..', 'k297', 'report.json'), JSON.stringify({ boards, facts, marks }, null, 2) + '\n')
    }
  } finally {
    unwatch()
    turn?.resolve({ stopReason: 'cancelled' })
    try { page?.close() } catch {}
    await stop(browser?.proc)
    try { await oldWeb?.close?.() } catch {}
    try { await prefixWeb?.close?.() } catch {}
    try { await web?.close?.() } catch {}
    try { await core?.dispose?.() } catch {}
    try { runtime?.close?.() } catch {}
    try { removeTempRoot(root) } catch {}
  }
})
