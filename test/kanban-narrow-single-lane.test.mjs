// @tier unit
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { SPLIT_BOARD_MIN } from '../frontend/src/lib/board-view.js'

const lanes = () => import('../frontend/src/lib/board-single-lane.js')
const ids = ['todo', 'active', 'review', 'done']

test('单列只用于已测量、宽度小于分栏下限的桌面看板', async () => {
  const { boardSingleLane } = await lanes()
  for (const width of [1, 243, '406', SPLIT_BOARD_MIN - 1]) {
    assert.equal(boardSingleLane(width), true)
    assert.equal(boardSingleLane(width, true), false)
  }
  for (const width of [undefined, NaN, -5, 0, SPLIT_BOARD_MIN, 590, 820]) assert.equal(boardSingleLane(width), false)
})

test('优先保留点选列（含空列），其次执行中、首个有卡列、第一列', async () => {
  const { resolveSingleLane } = await lanes()
  const counts = { todo: 2, active: 1, review: 0, done: 3 }
  assert.equal(resolveSingleLane('review', counts, ids), 'review')
  assert.equal(resolveSingleLane('gone', counts, ids), 'active')
  assert.equal(resolveSingleLane('', counts, ids), 'active')
  assert.equal(resolveSingleLane('', { ...counts, active: 0 }, ids), 'todo')
  assert.equal(resolveSingleLane('', { done: 1 }, ids), 'done')
  assert.equal(resolveSingleLane('', {}, ids), 'todo')
  assert.equal(resolveSingleLane('', counts, ['review', 'done']), 'done')
  assert.equal(resolveSingleLane('', counts, []), '')
})

test('切换器样式位于移动端触控块前，颜色与字号沿用主题变量', () => {
  const css = readFileSync(new URL('../frontend/src/styles/app.css', import.meta.url), 'utf8')
  const start = css.indexOf('.ic-lane-switch {')
  const end = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(start > 0 && start < end)
  const rules = css.slice(start, end)
  assert.doesNotMatch(rules, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i)
  assert.match(rules, /font-size:\s*var\(--fs-xs\)/)
  assert.match(css, /\.ic-kanban-wrap::before,\s*\.ic-kanban-wrap::after \{[^}]*width: 32px;/)
})
