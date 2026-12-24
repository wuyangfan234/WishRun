// @tier unit @area cards
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCardViews } from '../src/core/card-views.mjs'
import { createCardWriters } from '../src/core/card-writers.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

test('卡片同步沿用外层结算事务，回滚不留卡片，暂存事件不提前发出', t => {
  const { root, defer } = tempDir(t, 'ic-k299-cards-')
  const db = openCoreDb({ dataDir: root, workspaceDir: root })
  defer(() => db.close())
  const clock = () => 1_700_000_000_000
  const emitted = []
  const views = createCardViews({ db, dataDir: root, clock })
  const writers = createCardWriters({
    db, clock, ...views,
    emit: (type, payload) => emitted.push({ type, payload }),
  })
  const project = db.createProject({ name: 'cards', mode: 'workspace', requireHumanForDeploy: true })
  const projectId = project.id
  const plan = db.createTodo({ projectId, title: '方案', phase: 'confirm', plan: { text: '第一版' } })
  const deploy = db.createTodo({ projectId, title: '部署', kind: 'deploy' })
  const done = db.createTodo({ projectId, title: '完成', phase: 'done' })

  function writeCards() {
    const eventsToEmit = []
    const snapshot = views.buildHostDeliverySnapshotSync(deploy)
    const { card: planCard } = writers.syncTodoPlanCardSync(plan.id, { eventsToEmit })
    const { card: delivery } = writers.syncTodoDeliveryCardWithSnapshot(deploy, project, snapshot, { eventsToEmit })
    const { card: note } = writers.createAutoMergedSummaryCardSync(done.id, { eventsToEmit })
    assert.deepEqual([planCard.kind, delivery.kind, note.kind], ['plan', 'delivery', 'note'])
    assert.equal(delivery.facts.capturedAt, clock())
    assert.deepEqual(eventsToEmit, [
      { type: 'core.card.created', payload: { card: planCard, trigger: 'plan_ready' } },
      { type: 'core.card.created', payload: { card: delivery, trigger: 'sync' } },
      { type: 'core.card.created', payload: { card: note, trigger: 'auto_merged_summary' } },
    ])
    assert.deepEqual(emitted, [])
    assert.equal(views.listCards({ projectId }).cards.length, 3)
  }

  const rollback = new Error('rollback')
  assert.throws(() => db.withTransaction('rollback_cards', () => {
    writeCards()
    throw rollback
  }), err => err === rollback)
  assert.deepEqual(views.listCards({ projectId, includeClosed: true }).cards, [])

  db.withTransaction('commit_cards', writeCards)
  assert.equal(views.listCards({ projectId }).cards.length, 3)
  db.updateTodo(plan.id, { plan: { text: '第二版' } })
  const revised = writers.syncTodoPlanCardSync(plan.id)
  assert.equal(revised.card.revision, 2)
  assert.deepEqual(emitted, [
    { type: 'core.card.revised', payload: { card: revised.card, trigger: 'plan_ready' } },
  ])
})
