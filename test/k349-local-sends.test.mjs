// @tier unit
// #349 The rules behind the local echo (which sends are still waiting, where they are drawn, what a refusal gives
// back), the identity the board's topics keep, and the reused time formatters. No browser: see k349-local-echo-render.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SEND_CONFIRM_MS, acceptSend, addSend, createLocalSend, dropSend, expectsQueue, repliesAbove, rowIdOf, unsettledSends,
} from '../frontend/src/lib/local-sends.js'
import { draftAfterReject, draftAfterSend } from '../frontend/src/lib/composer-draft.js'
import { boardTopics } from '../frontend/src/lib/topic-scope.js'
import { HISTORY_PAGE_SIZE, emptyHistory, historySummary, olderPageRequest, windowWithRoom } from '../frontend/src/lib/topic-history.js'
import { formatShanghaiTime, shanghaiYear } from '../frontend/src/lib/api.js'
import { t, writeLocale } from '../frontend/src/lib/i18n/index.js'

const send = (id, topicId = 'A', extra = {}) => createLocalSend({ id, topicId, content: `内容 ${id}`, at: 100, createdAt: 1, ...extra })
const row = id => ({ id: `kernel-${id}`, role: 'user', meta: { clientSendId: id } })
const topic = (id, { messages = [], queue = [], messagesWindow = 'tail', ...rest } = {}) => ({ id, messages, queue, messagesWindow, ...rest })
const ids = sends => sends.map(s => s.id)

test('未落定：消息或排队项带回同一个 id 就让位，没有变化时返回原数组', () => {
  const sends = [send('s1'), send('s2')]
  assert.equal(unsettledSends(sends, [topic('A')]), sends, '还没回来：原样返回，不触发多余渲染')
  assert.deepEqual(ids(unsettledSends(sends, [topic('A', { messages: [row('s1')] })])), ['s2'])
  assert.deepEqual(ids(unsettledSends(sends, [topic('A', { queue: [row('s2')] })])), ['s1'])
  assert.deepEqual(unsettledSends(sends, [topic('A', { messages: [row('s1')], queue: [row('s2')] })]), [])
  const none = []
  assert.equal(unsettledSends(none, [topic('A')]), none)
})

test('未落定：只认自己话题里的 id，内容相同、没有 id 的消息不算', () => {
  const sends = [send('s1', 'A'), send('s2', 'B')]
  const crossed = [topic('A', { messages: [row('s2')] }), topic('B', { queue: [row('s1')] })]
  assert.equal(unsettledSends(sends, crossed), sends)
  const lookalike = [topic('A', { messages: [{ id: 'm1', role: 'user', content: '内容 s1' }, { id: 'm2', meta: null }] })]
  assert.equal(unsettledSends(sends, lookalike), sends)
  // A topic that is missing from the snapshot, or whose rows were not sent along, says nothing about its sends.
  assert.equal(unsettledSends(sends, []), sends)
  assert.equal(unsettledSends(sends, undefined), sends)
  assert.equal(unsettledSends(sends, [{ id: 'A', messagesWindow: 'none' }]), sends)
})

test('未落定：重复的 id 只留一份，两行带同一个 id 也一起让位', () => {
  const first = send('s1')
  const once = addSend([], first)
  assert.equal(addSend(once, send('s1')), once)
  assert.deepEqual(unsettledSends(once, [topic('A', { messages: [row('s1')], queue: [row('s1')] })]), [])
})

test('未落定：乱序到达——消息先于应答，后发的先回来，旧快照晚到，都不多不少', () => {
  let sends = [send('s1'), send('s2')]
  sends = unsettledSends(sends, [topic('A', { messages: [row('s2')] })])
  assert.deepEqual(ids(sends), ['s1'], '后发的先落定，先发的继续等')
  assert.equal(acceptSend(sends, 's2', { queued: false, at: 300 }), sends, '应答晚于消息：已让位的不会再画出来')
  assert.equal(dropSend(sends, 's2'), sends)
  sends = acceptSend(sends, 's1', { queued: false, at: 300 })
  assert.equal(unsettledSends(sends, [topic('A', { messagesWindow: 'full' })], 299), sends, '应答之前发出的快照不能判它落定')
})

test('未落定：应答之后请求的完整窗口里没有它（已撤回或不在窗口内）也算落定，其他窗口不算', () => {
  const waiting = [send('s1')]
  assert.equal(unsettledSends(waiting, [topic('A', { messagesWindow: 'full' })], 999), waiting, '还没应答：快照再新也不能说明什么')
  const accepted = acceptSend(waiting, 's1', { queued: true, at: 300 })
  for (const messagesWindow of ['tail', 'none', 'cached']) {
    assert.equal(unsettledSends(accepted, [topic('A', { messagesWindow })], 999), accepted, messagesWindow)
  }
  assert.deepEqual(unsettledSends(accepted, [topic('A', { messagesWindow: 'full' })], 301), [])
})

test('应答决定消息去了哪里，并重新计 1.5 秒', () => {
  const [direct] = acceptSend([send('s1', 'A', { queued: true })], 's1', { queued: false, at: 300 })
  assert.deepEqual([direct.queued, direct.acceptedAt, direct.confirmAt], [false, 300, 300 + SEND_CONFIRM_MS])
  const [kept] = acceptSend([send('s1', 'A', { queued: true })], 's1', { at: 300 })
  assert.equal(kept.queued, true, '应答没说就保持原位')
  assert.equal(send('s1').confirmAt, 100 + SEND_CONFIRM_MS)
  assert.equal(SEND_CONFIRM_MS, 1500)
})

test('应答带回内核那一行就直接画它，按钮和时间立即可用；别的行不认', () => {
  const [accepted] = acceptSend([send('s1', 'A', { queued: true })], 's1', { queued: true, row: row('s1'), at: 300 })
  assert.deepEqual([accepted.row.id, accepted.row.sending, rowIdOf(accepted.row)], ['kernel-s1', undefined, 's1'])
  for (const other of [undefined, null, row('s2'), { id: 'x' }]) {
    const [kept] = acceptSend([send('s1')], 's1', { row: other, at: 300 })
    assert.equal(kept.row.sending, true)
  }
})

test('回显排在发送时已有的回复下面，自己引出的回复永远在它下面', () => {
  assert.equal(repliesAbove(send('s1'), []), 0)
  assert.equal(repliesAbove(send('s1'), ['own']), 0, '自己的回复不管在输出还是在交接，都不会跑到问题上面')
  const later = send('s2', 'A', { afterRuns: ['r1', 'r2'] })
  assert.equal(repliesAbove(later, ['r1', 'r2', 'own']), 2)
  assert.equal(repliesAbove(later, ['r2', 'own']), 1, '已入库的回复移进列表，不再计')
  assert.equal(repliesAbove(later, ['own']), 0)
})

test('满窗口为在途消息让出位置，没满不动，不需要让时返回原数组', () => {
  const full = Array.from({ length: HISTORY_PAGE_SIZE }, (_, i) => i)
  assert.equal(windowWithRoom(full, 5, 0), full)
  assert.deepEqual(windowWithRoom(full, 5, 1), full.slice(1))
  assert.deepEqual(windowWithRoom(full, 0, 2), full.slice(2), '刚好满：下一条就会挤掉最旧的')
  const roomy = full.slice(1)
  assert.equal(windowWithRoom(roomy, 0, 1), roomy)
  assert.deepEqual(windowWithRoom(roomy, 0, 2), roomy.slice(1))
})

test('第 41 条回显出现时，首条仍可从更早消息入口加载；展开或拒收后原本的行仍在', () => {
  const full = Array.from({ length: HISTORY_PAGE_SIZE }, (_, i) => ({ id: 'm' + i, seq: i + 1 }))
  const hist = emptyHistory('A')
  const projected = historySummary(hist, 'A', full, 0, 1)
  assert.deepEqual([projected.hasMore, projected.remaining], [true, 1])
  assert.equal(olderPageRequest('A', projected.messages).beforeSeq, 2)
  assert.equal(projected.messages[0], full[1])
  assert.equal(historySummary(hist, 'A', full, 0, 0).messages, full)
  assert.equal(historySummary({ ...hist, expanded: true }, 'A', full, 0, 1).messages, full)
})

test('预判排队：运行中、已暂停、停止未确认、已有排队项、前一条还没显示，任一成立就直接画在排队条', () => {
  const idle = topic('A')
  assert.equal(expectsQueue({ topic: idle }), false)
  assert.equal(expectsQueue({ topic: idle, liveRunning: true }), true)
  assert.equal(expectsQueue({ topic: { ...idle, queuePaused: true } }), true)
  assert.equal(expectsQueue({ topic: { ...idle, stopUnconfirmed: true } }), true)
  assert.equal(expectsQueue({ topic: topic('A', { queue: [row('q')] }) }), true)
  const accepted = acceptSend([send('s1')], 's1', { queued: false, at: 300 })
  assert.equal(expectsQueue({ topic: idle, sends: accepted }), true)
  assert.equal(expectsQueue({ topic: idle, sends: acceptSend([send('s1', 'B')], 's1', { queued: false, at: 300 }) }), false, '别的话题不影响')
})

test('回显行带齐附件、引用卡片和执行者，与内核那一行共用同一个标识', () => {
  const cards = [{ id: 'td-1', number: 1, title: '导入' }]
  const attachments = [{ id: 'att-1', originalName: 'a.png' }]
  const { row: echo } = send('s1', 'A', { cards, attachments, executor: { id: 'agent-x', name: '小工' } })
  assert.deepEqual(echo.meta, {
    clientSendId: 's1', referencedCards: cards, attachments, role: 'executor', agentId: 'agent-x', agentName: '小工',
  })
  assert.equal(echo.sending, true)
  assert.equal(rowIdOf(echo), rowIdOf(row('s1')))
  assert.equal(rowIdOf({ id: 'old', meta: {} }), 'old')
  assert.deepEqual(send('s2').row.meta, { clientSendId: 's2' }, '没有的字段不写空值')
})

test('被拒：原文放回新输入前面，新输入、新引用、新文件都不丢，也不重复', () => {
  const file = (localId, id) => ({ localId, status: id ? 'ready' : 'uploading', attachment: id ? { id } : null })
  const card = number => ({ id: `td-${number}`, number, title: `卡片 ${number}`, phase: 'todo', projectId: 'p' })
  const sent = { text: '原文', cards: [card(1)], attachments: [file('l1', 'att-1')] }
  const empty = draftAfterSend(sent, sent)
  assert.deepEqual(draftAfterReject(empty, sent), sent, '没有新输入：恢复成发送前的样子')
  const typed = { text: '新写的一句', cards: [card(2)], attachments: [file('l2')] }
  const back = draftAfterReject(typed, sent)
  assert.equal(back.text, '原文\n新写的一句')
  assert.deepEqual(back.cards.map(c => c.id).sort(), ['td-1', 'td-2'])
  assert.deepEqual(back.attachments.map(f => f.localId), ['l1', 'l2'])
  // The same card and the same picture (by local id or by stored id) picked again meanwhile.
  const again = draftAfterReject({ text: '', cards: [card(1)], attachments: [file('l9', 'att-1')] }, sent)
  assert.deepEqual([again.text, again.cards.length, again.attachments.length], ['原文', 1, 1])
  assert.equal(draftAfterReject(typed, { text: '', cards: [], attachments: sent.attachments }).text, '新写的一句', '只发附件时不添空行')
})

test('看板话题表：消息、运行、排队变化时保持同一个对象，看板用到的字段变了才换', () => {
  const topics = [{ id: 'A', number: 1, title: '甲', projectId: 'p', archived: false, messages: [], running: false }, { id: 'B', number: 2, title: '乙' }]
  const first = boardTopics(topics)
  assert.deepEqual(first.get('A'), { number: 1, title: '甲', projectId: 'p', archived: false })
  assert.equal(boardTopics([{ ...topics[0], messages: [row('s1')], running: true, queueCount: 3 }, { ...topics[1] }], first), first)
  for (const change of [{ title: '改名' }, { number: 9 }, { projectId: 'q' }, { archived: true }]) {
    assert.notEqual(boardTopics([{ ...topics[0], ...change }, topics[1]], first), first, JSON.stringify(change))
  }
  assert.notEqual(boardTopics([topics[0]], first), first, '少了一个话题')
  assert.notEqual(boardTopics([topics[0], { ...topics[1], id: 'C' }], first), first, '数量相同但换了话题')
  assert.equal(boardTopics(undefined).size, 0)
})

// What formatShanghaiTime did before the instances were kept: a new Intl.DateTimeFormat on every call.
function formatWithFreshInstance(tag, ms, { includeSeconds = false, dateOnly = false, year = 'never', nowMs = Date.now() } = {}) {
  const n = Number(ms)
  const date = new Date(n)
  if (!(date.getTime() > 0)) return '—'
  const withYear = year === 'always' || (year === 'auto' && shanghaiYear(n) !== shanghaiYear(nowMs))
  return new Intl.DateTimeFormat(tag, dateOnly
    ? { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }
    : {
        timeZone: 'Asia/Shanghai',
        ...(withYear ? { year: 'numeric' } : {}),
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
        ...(includeSeconds ? { second: '2-digit' } : {}),
        hourCycle: 'h23',
      }).format(date)
}

test('时间格式化：复用实例后，中英文 × 秒 × 仅日期 × 年份 × 有效与无效时刻的输出与旧写法逐字一致', () => {
  const nowMs = Date.UTC(2026, 11, 22, 4, 5, 6)
  const moments = [
    nowMs, String(nowMs), new Date(nowMs),
    Date.UTC(2026, 11, 31, 15, 59, 59), Date.UTC(2026, 11, 31, 16, 0, 0), // either side of midnight in Shanghai
    Date.UTC(2025, 5, 1, 0, 0, 0), 1,
    0, -1, NaN, null, undefined, '', '不是时间', Infinity, 8.64e15 + 1,
  ]
  const before = Intl.DateTimeFormat
  let compared = 0
  try {
    // Languages alternate inside the loop, so an instance kept for one must not answer for the other.
    for (const round of [1, 2]) for (const ms of moments) for (const locale of ['zh', 'en']) {
      writeLocale(locale)
      for (const includeSeconds of [false, true]) for (const dateOnly of [false, true]) for (const year of ['never', 'always', 'auto']) {
        const options = { includeSeconds, dateOnly, year, nowMs }
        assert.equal(formatShanghaiTime(ms, options), formatWithFreshInstance(locale === 'en' ? 'en' : 'zh-CN', ms, options),
          `${round} ${locale} ${String(ms)} ${JSON.stringify(options)}`)
        compared += 1
      }
    }
    assert.equal(compared, 2 * moments.length * 2 * 12)
    // Every shape has been seen by now: nothing below may build another instance.
    let built = 0
    Intl.DateTimeFormat = class extends before { constructor(...args) { super(...args); built += 1 } }
    for (const locale of ['zh', 'en']) {
      writeLocale(locale)
      for (let i = 0; i < 50; i += 1) formatShanghaiTime(nowMs + i, { includeSeconds: i % 2 === 0, dateOnly: i % 3 === 0 })
    }
    assert.equal(built, 0)
  } finally {
    Intl.DateTimeFormat = before
    writeLocale('zh')
  }
})

test('「发送中」有中英文词条', () => {
  try {
    writeLocale('zh')
    assert.equal(t('workbench.sending'), '发送中…')
    assert.equal(t('workbench.syncingMessage'), '已发送，正在同步…')
    writeLocale('en')
    assert.equal(t('workbench.sending'), 'Sending…')
    assert.equal(t('workbench.syncingMessage'), 'Sent, syncing…')
  } finally {
    writeLocale('zh')
  }
})
