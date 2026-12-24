// @tier integration @area cards
// #351 「全部已读」 over the real HTTP server: one request marks the notes that were on screen, in the versions shown.
// Whatever arrived or was rewritten since then stays unread, a second submit is no error, and one card that is not a
// note refuses the whole batch without a write.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { countNotesLeft, filterCardsByTab, groupDeckCards, listPendingCards } from '../frontend/src/lib/card-deck.js'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const item = card => ({ cardId: card.id, offerId: card.offerId })
const ids = cards => cards.map(c => c.id)

async function setup(t) {
  const { root } = tempDir(t, 'ic-k351-')
  const events = []
  const engine = createCoreEngine({
    dataDir: root, workspaceDir: root, adapters: new Map(), log: quiet,
    emitEvent(type, data) { if (type.startsWith('core.card.')) events.push([type, data.card.id]) },
  })
  const web = createStandaloneServer({ core: engine, log: quiet })
  t.after(async () => { await web.close(); await engine.dispose() })
  const { port } = await web.listen(0)
  const post = async (name, input) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/rpc/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }),
    })
    return { status: res.status, ...(await res.json()) }
  }
  const { db } = engine
  const note = n => db.createCard({ kind: 'note', title: `说明 ${n}` })
  const statuses = cards => cards.map(c => db.getCard(c.id).status)
  const count = table => db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
  return { engine, db, events, post, note, statuses, count }
}

test('#351 8 条快照：1 条刚修订、1 条点击后才到、1 条重复提交，计数精确，事件只发给真正读掉的', async t => {
  const { db, events, post, note, statuses } = await setup(t)
  const notes = Array.from({ length: 8 }, (_, i) => note(i + 1))
  const [repeated, revised] = notes
  await post('acknowledge-cards', { items: [item(repeated)] })
  const items = notes.map(item)
  const { offerId: nextOffer } = db.reviseCard(revised.id, { title: '说明 2（补充了耗时）' }, { actor: 'chief' })
  assert.notEqual(nextOffer, revised.offerId)
  const late = note(9)
  events.length = 0

  const { status, result } = await post('acknowledge-cards', { items })
  assert.equal(status, 200)
  assert.deepEqual([result.read, result.already, result.changed], [ids(notes.slice(2)), [repeated.id], [revised.id]])
  assert.ok(Array.isArray(result.state.todos), '状态随应答返回一次')
  assert.deepEqual(statuses([revised, late]), ['open', 'open'])
  assert.deepEqual(events, notes.slice(2).map(c => ['core.card.resolved', c.id]))

  // Read is kind + status + action: the same record as a single 「已读」.
  const single = await post('resolve-card', { cardId: late.id, offerId: late.offerId })
  const shape = ({ kind, status, resolution: { action, note, actor, offerId }, resolvedAt }) =>
    ({ kind, status, action, note, actor, offerId: Boolean(offerId), at: resolvedAt > 0 })
  assert.deepEqual(shape(db.getCard(notes[7].id)), { kind: 'note', status: 'resolved', action: 'acknowledge', note: '', actor: 'user', offerId: true, at: true })
  assert.deepEqual(shape(db.getCard(notes[7].id)), shape(single.result.card))

  // The same click sent twice, and one card named twice: nothing new is written.
  events.length = 0
  const again = await post('acknowledge-cards', { items: [...items, items[7]] })
  assert.deepEqual([again.result.read, again.result.already.length, again.result.changed], [[], 8, [revised.id]])
  assert.deepEqual(events, [])
})

test('#351 混入 1 张决策卡、不存在的卡、缺 offerId、超过 200 条：整批拒绝且一条都不写', async t => {
  const { engine, db, events, post, note, statuses, count } = await setup(t)
  const notes = [note(1), note(2)]
  const decision = db.createCard({ kind: 'decision', title: '选哪套图标？', questions: [{ id: 'q', prompt: '选哪套？', options: [{ id: 'a', label: '线性' }] }] })
  const plan = db.createCard({ kind: 'plan', title: '导入方案' })
  const before = count('card_observations')
  events.length = 0
  const many = Array.from({ length: 201 }, () => item(notes[0]))
  for (const [items, status, code, error] of [
    [[...notes.map(item), item(decision)], 400, 'CARD_SCHEMA_INVALID', /选哪套图标？.*不是说明卡/],
    [[...notes.map(item), item(plan)], 400, 'CARD_SCHEMA_INVALID', /不是说明卡/],
    [[...notes.map(item), { cardId: 'card-gone', offerId: 'x' }], 404, 'CARD_NOT_FOUND', /card-gone/],
    [[item(notes[0]), { cardId: notes[1].id }], 400, 'CARD_SCHEMA_INVALID', /offerId/],
    [many, 400, 'CARD_SCHEMA_INVALID', /200 条说明（收到 201 条）/],
    [[], 400, 'CARD_SCHEMA_INVALID', /items/],
    [undefined, 400, 'CARD_SCHEMA_INVALID', /items/],
  ]) {
    const res = await post('acknowledge-cards', { items, caller: 'user' })
    assert.deepEqual([res.status, res.ok, res.code], [status, false, code], JSON.stringify(res).slice(0, 200))
    assert.match(res.error, error)
  }
  assert.deepEqual(statuses([...notes, decision, plan]), ['open', 'open', 'open', 'open'])
  assert.deepEqual([events, count('card_observations')], [[], before])

  // Only the user reads: the kernel refuses every other caller, and no agent tool leads here.
  await assert.rejects(engine.orchestrator.acknowledgeCards({ items: notes.map(item), caller: 'chief' }), { code: 'CARD_FORBIDDEN' })
  assert.equal([...engine.tools.keys()].some(name => /acknowledge/.test(name)), false)
  assert.deepEqual(statuses(notes), ['open', 'open'])
  // 200 is still one batch.
  const full = await post('acknowledge-cards', { items: many.slice(1) })
  assert.deepEqual([full.result.read, full.result.already.length], [[notes[0].id], 199])
})

test('#351 已读没有新增数据库列，说明不进待拍板计数，已处理页把已读说明排在决策后面', async t => {
  const { db, post, note } = await setup(t)
  const columns = db.db.prepare('PRAGMA table_info(cards)').all().map(c => c.name)
  assert.deepEqual(columns.filter(name => /read|ack|seen/i.test(name)), [])
  const { offerId, ...decision } = db.createCard({ kind: 'decision', title: '选哪套？', questions: [{ id: 'q', prompt: '选哪套？', options: [{ id: 'a', label: '线性' }] }] })
  await post('resolve-card', { cardId: decision.id, offerId, answers: [{ questionId: 'q', optionIds: ['a'] }] })
  const notes = [note(1), note(2)]
  assert.deepEqual(listPendingCards((await post('list-cards', {})).result.cards), [])
  await post('acknowledge-cards', { items: notes.map(item) })
  const { result } = await post('list-cards', { statuses: ['resolved', 'declined'] })
  assert.equal(result.counts.resolved, 3, '已读说明计入已处理')
  assert.deepEqual(groupDeckCards(result.cards, 'closed').map(g => [g.id, ids(g.cards).sort()]), [['', [decision.id]], ['read', ids(notes).sort()]])
  assert.equal(filterCardsByTab(result.cards, 'closed')[0].id, decision.id)
})

test('#351 #370 剩下的未读按原因分开数：读页后刚到、刚更新、一直在其他页', () => {
  const sent = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(countNotesLeft(sent, []), { arrived: 0, changed: 0, elsewhere: 0 })
  const open = [{ id: 'b', createdAt: 5 }, { id: 'new', createdAt: 21 }, { id: 'same-ms', createdAt: 20 }, { id: 'old', createdAt: 6 }]
  assert.deepEqual(countNotesLeft(sent, open, { total: 4, seenAt: 20 }), { arrived: 2, changed: 1, elsewhere: 1 })
  // Only the newest were read back; the rest of the total is on other pages too.
  assert.deepEqual(countNotesLeft(sent, open, { total: 304, seenAt: 20 }), { arrived: 2, changed: 1, elsewhere: 301 })
})
