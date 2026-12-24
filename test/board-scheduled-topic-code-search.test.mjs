// @tier unit
import test from 'node:test'
import assert from 'node:assert/strict'
import * as board from '../frontend/src/lib/board-scheduled.js'
import { formatTopicCode } from '../frontend/src/lib/topic-locator.js'
import { formatTopicCode as kernelCode } from '../src/shared/topic-code.mjs'
import { todoMatchesQuery } from '../frontend/src/lib/board-view.js'
import { t } from '../frontend/src/lib/i18n/index.js'

const topicsById = new Map([
  ['weekly', { number: 5, title: '观测周报' }],
  ['release', { number: 50, title: '版本发布' }],
  ['quarter', { number: 123, title: '季度复盘' }],
  ['old-5', { title: '旧话题' }],
])
const rules = [...topicsById.keys()].map(topicId => ({
  target: 'topic', topicId, id: topicId, enabled: true, targetState: 'ok',
  note: topicId === 'old-5' ? 'T-05 交接 #5' : '',
}))
const entries = search => board.topicScheduleEntries(rules, { topicsById, filters: { search } })
const hits = search => entries(search).map(e => e.schedule.id)

test('定时话题编号与话题定位器、内核的格式一致，无编号时返回空串', () => {
  for (const n of [1, 5, 9, 10, 99, 100, 123, 999999999, Number.MAX_SAFE_INTEGER, 0, -1, 1.5, '07', '12', null, undefined, NaN, 2 ** 53, 'x']) {
    assert.equal(board.scheduledTopicCode({ number: n }), formatTopicCode(n), String(n))
    assert.equal(board.scheduledTopicCode({ number: n }), kernelCode(n), String(n))
  }
  assert.equal(board.scheduledTopicCode(null), '')
  assert.deepEqual(entries().map(e => e.topicCode), ['T-05', 'T-50', 'T-123', ''])
})

test('定时话题按 T 前缀精确查号，多词取交集，编号不回退到备注或 ID 的子串', () => {
  for (const q of ['T-05', 't5', 'T05', 't-005', '  t-05   周报 ']) assert.deepEqual(hits(q), ['weekly'], q)
  assert.deepEqual(hits('T-50'), ['release'])
  assert.deepEqual(hits('t123'), ['quarter'])
  for (const q of ['T-0', 't000', 'T-05 复盘', 'T-05 t50', 'T-05 交接', '#5', '5']) assert.deepEqual(hits(q), [], q)
  for (const q of ['5', '#5']) {
    assert.equal(todoMatchesQuery({ number: 5 }, q), true)
    assert.equal(todoMatchesQuery({ number: 50 }, q), false)
  }
  assert.deepEqual(hits('周报'), ['weekly'])
  assert.deepEqual(hits('OLD-5 交接'), ['old-5'])
})

test('悬停话题行显示编号与标题，缺号和分页外话题只显示标题', () => {
  const tip = entry => board.scheduledEntryTooltip(entry).split('\n')
  const line = title => t('boardScheduled.tipTopic', { title })
  const [weekly, , , old] = entries()
  assert.equal(tip(weekly)[0], '观测周报')
  assert.ok(tip(weekly).includes(line('T-05 观测周报')))
  assert.ok(tip(old).includes(line('旧话题')))
  const [paged] = board.topicScheduleEntries([{ ...rules[0], topicId: 'paged', targetName: '旧快照' }], { topicsById })
  assert.equal(paged.topicCode, '')
  assert.ok(tip(paged).includes(line('旧快照')))
})
