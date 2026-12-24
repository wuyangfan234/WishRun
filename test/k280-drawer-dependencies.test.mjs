// @tier unit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openCoreDb } from '../src/core/db.mjs'
import { todoCardStub } from '../src/core/diff-budget.mjs'
import { cardDigest } from '../src/shared/state-delta.mjs'
import { drawerDependencies } from '../frontend/src/lib/drawer-dependencies.js'
import { tempDir } from './helpers/temp-dir.mjs'

test('#280 列表只补非空前置 ID，快照增量能清除依赖与等待', t => {
  const { root, defer } = tempDir(t, 'ic-k280-cards-')
  const db = openCoreDb({ dataDir: root })
  defer(() => db.close())
  const a = db.createTodo({ projectId: 'p', title: 'Catalog' })
  const b = db.createTodo({ projectId: 'p', title: 'Map', dependsOn: [a.id] })
  const list = () => db.listTodosPage({ projection: 'card' }).todos.map(todoCardStub)
  const cards = list()
  assert.equal('dependsOn' in cards.find(c => c.id === a.id), false)
  const stub = cards.find(c => c.id === b.id)
  assert.deepEqual(stub.dependsOn, [a.id])
  assert.deepEqual(stub.dependsOn, todoCardStub(b).dependsOn)
  assert.equal('blockedBy' in stub, false)
  assert.notEqual(cardDigest(stub), cardDigest({ ...stub, dependsOn: [] }))
  const detail = { ...b, blockedBy: db.getUnmetDependencies(b) }
  assert.deepEqual(drawerDependencies(cards, detail).waiting.map(c => c.id), [a.id])
  db.updateTodo(a.id, { phase: 'done' })
  assert.deepEqual(drawerDependencies(list(), detail).waiting, [])
  db.deleteTodoCascade(a.id)
  assert.equal(drawerDependencies(list(), detail), null)
})

test('#280 分叉和汇合按最长路径编号，仅列直接相邻卡，顺序不受列表刷新影响', () => {
  const tasks = [
    { id: 'a', number: 1 },
    { id: 'b', number: 2, dependsOn: ['a'], phase: 'building' },
    { id: 'c', number: 3, dependsOn: ['a'], phase: 'done' },
    { id: 'd', number: 4, dependsOn: ['c'], phase: 'done' },
    { id: 'e', number: 5, dependsOn: ['d', 'b', 'b'], phase: 'queued' },
    { id: 'f', number: 6, dependsOn: ['e'] },
    { id: 'g', number: 7 },
  ]
  const forCard = i => drawerDependencies([...tasks].reverse(), tasks[i])
  assert.deepEqual(tasks.slice(0, 6).map((_, i) => [forCard(i).step, forCard(i).total]),
    [[1, 5], [2, 5], [2, 5], [3, 5], [4, 5], [5, 5]])
  assert.deepEqual(forCard(0).after.map(c => c.id), ['b', 'c'])
  assert.deepEqual(forCard(1).after.map(c => c.id), ['e'])
  assert.deepEqual(forCard(4).before.map(c => c.id), ['b', 'd'])
  assert.deepEqual(forCard(4).waiting.map(c => c.id), ['b'])
  assert.deepEqual(forCard(4).after.map(c => c.id), ['f'])
  assert.equal(forCard(6), null)
})

test('#280 详情与前置可在分页之外，阻塞摘要补齐编号，结束或执行中的卡不显示等待', () => {
  const parent = { id: 'a', number: 9, title: 'Atlas', phase: 'review' }
  const child = { id: 'b', number: 12, phase: 'todo', dependsOn: [], blockedBy: [parent] }
  const leaf = { id: 'c', dependsOn: ['b'] }
  const result = drawerDependencies([leaf], child)
  assert.deepEqual(result.before, [parent])
  assert.deepEqual(result.after, [leaf])
  assert.deepEqual(result.waiting, [parent])
  assert.deepEqual([result.step, result.total], [2, 3])
  for (const phase of ['building', 'done', 'closed']) {
    assert.deepEqual(drawerDependencies([], { ...child, phase }).waiting, [])
  }
  const missing = drawerDependencies([], { ...child, blockedBy: [], dependsOn: ['x'] })
  assert.equal(missing.before[0].id, 'x')
  assert.deepEqual(missing.waiting, [])
})

test('#280 异常自环或循环不生成假步骤，长链迭代遍历', () => {
  assert.equal(drawerDependencies([], { id: 'x', dependsOn: ['x'] }), null)
  assert.equal(drawerDependencies([{ id: 'a', dependsOn: ['b'] }], { id: 'b', dependsOn: ['a'] }), null)
  const chain = Array.from({ length: 2000 }, (_, i) => ({ id: String(i + 1), dependsOn: [String(i)] }))
  const result = drawerDependencies(chain, chain[999])
  assert.deepEqual([result.step, result.total], [1001, 2001])
})
