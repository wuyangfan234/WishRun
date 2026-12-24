// @tier unit
import { zhSource } from './helpers/zh-source.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  BOARD_SCOPE_KEY, boardProjectIdFor, filterBoardTodos, readBoardScope, writeBoardScope,
} from '../frontend/src/lib/board-view.js'
import { buildStateView, doneLaneMore, serverProgress } from '../frontend/src/lib/state-view.js'
import { TOPIC_SCOPE_KEY } from '../frontend/src/lib/topic-scope.js'

const read = file => zhSource(readFileSync(new URL('../frontend/src/' + file, import.meta.url), 'utf8'))

test('#33 看板范围默认全部，独立持久化，非法值和存储异常安全回落', () => {
  const data = new Map([[TOPIC_SCOPE_KEY, 'all']])
  const storage = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) }
  assert.equal(readBoardScope(storage), 'all')
  assert.equal(writeBoardScope('project', storage), 'project')
  assert.equal(data.get(BOARD_SCOPE_KEY), 'project')
  assert.equal(data.get(TOPIC_SCOPE_KEY), 'all')
  assert.equal(readBoardScope(storage), 'project')
  assert.equal(writeBoardScope('all', storage), 'all')
  assert.equal(readBoardScope(storage), 'all')
  data.set(BOARD_SCOPE_KEY, 'invalid')
  assert.equal(readBoardScope(storage), 'all')
  assert.equal(writeBoardScope('invalid', storage), 'all')
  assert.equal(data.get(BOARD_SCOPE_KEY), 'all')
  const blocked = { getItem() { throw Error('denied') }, setItem() { throw Error('denied') } }
  assert.equal(readBoardScope(blocked), 'all')
  assert.equal(writeBoardScope('project', blocked), 'project')
})

const todos = [
  { projectId: 'A', phase: 'todo' },
  { projectId: 'B', phase: 'building' },
  { projectId: 'A', phase: 'done' },
  { projectId: 'B', phase: 'closed' },
]
const state = {
  todoCounts: { byProject: { A: { total: 2, done: 1 }, B: { total: 6, done: 3, closed: 2 } } },
  page: { todos: { hasMore: false } },
}

test('#33 切换上下文不影响全部项目的终态分页、卡片和全量统计', () => {
  for (const context of ['A', 'B', '']) {
    const id = boardProjectIdFor('all', context)
    assert.equal(buildStateView({ activeProjectId: id }).projectId, '')
    const rows = filterBoardTodos(todos, id)
    assert.equal(rows, todos)
    assert.deepEqual(serverProgress(state, id, rows), { done: 6, total: 8, percent: 75 })
    assert.deepEqual(doneLaneMore(state, id, rows), { hasMore: true, remaining: 4 })
  }
  assert.equal(boardProjectIdFor('invalid', 'A'), '')
  assert.equal(boardProjectIdFor('project', ''), '')
})

test('#33 本项目跟随点选，排除其他项目的活动卡及内核补回的近期终态卡', () => {
  const id = boardProjectIdFor('project', 'A')
  assert.equal(buildStateView({ activeProjectId: id }).projectId, 'A')
  const rows = filterBoardTodos(todos, id)
  assert.deepEqual(rows, [todos[0], todos[2]])
  assert.deepEqual(serverProgress(state, id, rows), { done: 1, total: 2, percent: 50 })
  assert.deepEqual(doneLaneMore(state, id, todos), { hasMore: false, remaining: 0 })
  const b = boardProjectIdFor('project', 'B')
  assert.deepEqual(filterBoardTodos(todos, b), [todos[1], todos[3]])
  assert.deepEqual(doneLaneMore(state, b, todos), { hasMore: true, remaining: 4 })
})

test('#33 范围切换等待新快照时，上一范围的更多标记不会误用到本项目', () => {
  const pending = { ...state, page: { todos: { projectId: '', hasMore: true } } }
  const rows = filterBoardTodos(todos, 'A')
  assert.deepEqual(doneLaneMore(pending, 'A', rows), { hasMore: false, remaining: 0 })
  assert.deepEqual(doneLaneMore(pending, '', todos), { hasMore: true, remaining: 4 })
  assert.deepEqual(serverProgress({}, 'A', rows), { done: 1, total: 2, percent: 50 })
})

test('#33 看板请求、筛选和计数共用范围，新建卡仍用上下文项目', () => {
  const app = read('App.jsx')
  const wb = read('components/WorkbenchView.jsx')
  const board = read('components/KanbanBoard.jsx')
  assert.match(app, /useState\(\(\) => readBoardScope\(\)\)/)
  assert.match(app, /setBoardScopeState\(writeBoardScope\(next\)\)/)
  assert.match(app, /boardProjectId = boardProjectIdFor\(boardScope, activeProjectId\)/)
  assert.match(app, /buildStateView\(\{[^}]*activeProjectId: boardProjectId/)
  assert.match(app, /boardProjectId=\{boardProjectId\}/)
  assert.match(app, /defaultProjectId=\{activeProjectId\}/)
  assert.doesNotMatch(app.slice(app.indexOf('onSelectProject={id => {'), app.indexOf('onSelectTopic={tp => {')), /setBoardScope|setTopicScope/)
  assert.match(wb, /filterBoardTodos\(allTodos, boardProjectId\)/)
  assert.match(wb, /serverProgress\(state, boardProjectId, projectTodos\)/)
  assert.match(wb, /doneLaneMore\(state, boardProjectId,/)
  assert.match(wb, /aria-label="看板范围"/)
  assert.match(wb, /<RepoBrowser project=\{activeProject\}/)
  assert.match(board, /<ProjectAvatar/)
  assert.match(board, /projectsById.*get\(card.projectId\)/)
})
