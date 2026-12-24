// @tier integration @area cards
// #370: archiving handled cards of the Wish Desk, and reading the desk by page number. An unanswered card can never be
// archived, archiving changes nothing but the mark, and every number is the kernel's count of the same filter.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createCoreEngine, openCoreDb } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import {
  applyCardToPage, changesDeckCards, countPendingCardsByTopic, deckPageQuery, deckPagerItems, fetchDeckCards, filterCardsByTab, isInDeckView, listPendingCards,
} from '../frontend/src/lib/card-deck.js'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const DAY = 24 * 60 * 60 * 1000
const ids = cards => cards.map(c => c.id)

async function setup(t) {
  const { root } = tempDir(t, 'ic-k370-')
  const events = []
  const engine = createCoreEngine({
    dataDir: root, workspaceDir: root, adapters: new Map(), log: quiet,
    emitEvent(type, data) { if (type.startsWith('core.card.')) events.push([type, data.action, data.card.id]) },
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
  const list = async input => {
    const { status, result, error } = await post('list-cards', input)
    assert.equal(status, 200, error)
    return result
  }
  const { db } = engine
  const row = id => ({ ...db.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) })
  const history = id => db.listCardObservations(id).map(o => o.eventKind)
  /** A card in the given status, last touched `age` ms ago. */
  const card = (status = 'open', { kind = 'decision', age = 0, ...rest } = {}) => {
    const made = db.createCard({
      kind, title: `${kind} ${status}`, ...rest,
      ...(kind === 'decision' ? { questions: [{ id: 'q', prompt: '选哪套？', options: [{ id: 'a', label: '线性' }] }] } : {}),
    })
    const at = Date.now() - age
    db.db.prepare('UPDATE cards SET status = ?, created_at = ?, updated_at = ? WHERE id = ?').run(status, at, at, made.id)
    return db.getCard(made.id)
  }
  return { root, engine, db, events, post, list, row, history, card }
}

test('#370 旧库补 archived_at 列：追加在最后、旧卡一律未归档、重复打开不变', t => {
  const { root } = tempDir(t, 'ic-k370-old-')
  const open = () => openCoreDb({ dataDir: root, workspaceDir: root })
  let core = open()
  const { id } = core.createCard({ kind: 'note', title: '旧说明' })
  core.close()
  const raw = new DatabaseSync(join(root, 'infinite-code.sqlite'))
  raw.exec('DROP INDEX idx_cards_archived; ALTER TABLE cards DROP COLUMN archived_at')
  raw.close()
  for (let i = 0; i < 2; i += 1) {
    core = open()
    assert.equal(core.db.prepare('PRAGMA table_info(cards)').all().at(-1).name, 'archived_at')
    assert.equal(core.getCard(id).archivedAt, 0)
    assert.equal(core.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'idx_cards_archived'").get().n, 1)
    core.close()
  }
})

test('#370 没处理的卡拒绝归档；已处理的可归档、可恢复，只动归档标记并留审计，重复操作不再写', async t => {
  const { engine, events, post, row, history, card } = await setup(t)
  for (const status of ['open', 'put_aside']) {
    const waiting = card(status)
    const before = [row(waiting.id), history(waiting.id)]
    const refused = await post('archive-card', { cardId: waiting.id })
    assert.equal(refused.status, 400)
    assert.match(refused.error, /还没有处理，不能归档/)
    assert.deepEqual([row(waiting.id), history(waiting.id)], before, `${status}：什么都没写`)
  }
  assert.deepEqual(events, [])

  for (const status of ['resolved', 'declined']) {
    const done = card(status, { age: 5000 })
    const before = row(done.id)
    const audit = history(done.id)
    const { status: http, result } = await post('archive-card', { cardId: done.id })
    assert.equal(http, 200)
    assert.ok(result.card.archivedAt > 0)
    assert.deepEqual({ ...row(done.id), archived_at: 0 }, before, '正文、答案、状态、更新时间都不变')
    assert.equal((await post('archive-card', { cardId: done.id })).result.unchanged, true)
    assert.deepEqual(history(done.id).filter(k => k === 'archived'), ['archived'])

    // By its id the card opens as before, with its history.
    const read = (await post('get-card', { cardId: done.id, includeObservations: true })).result
    assert.deepEqual([read.card.status, read.card.archivedAt > 0, read.observations.some(o => o.eventKind === 'archived')], [status, true, true])

    assert.equal((await post('unarchive-card', { cardId: done.id })).result.card.archivedAt, 0)
    assert.deepEqual(row(done.id), before)
    assert.equal((await post('unarchive-card', { cardId: done.id })).result.unchanged, true)
    assert.deepEqual(history(done.id).toSorted(), [...audit, 'archived', 'unarchived'].toSorted())
    assert.deepEqual(events.splice(0), [['core.card.updated', 'archived', done.id], ['core.card.updated', 'unarchived', done.id]])
  }

  assert.equal((await post('archive-card', { cardId: 'card-none' })).status, 404)
  assert.equal((await post('archive-card', {})).status, 400)
  // Only the user files cards away, and no agent tool leads here.
  const done = card('resolved')
  await assert.rejects(engine.orchestrator.setCardArchived({ cardId: done.id, archived: true, caller: 'chief' }), { code: 'CARD_FORBIDDEN' })
  assert.deepEqual([...engine.tools.keys()].filter(name => /archive/.test(name)), [])
})

test('#370 每日清理只归档超期的已处理卡，待处理与暂搁的再旧也不动，再跑一次为 0，恢复过的不会第二天又被收走', async t => {
  const { db, history, row, card, post } = await setup(t)
  const old = 40 * DAY
  const done = [card('resolved', { age: old }), card('declined', { age: old }), card('resolved', { kind: 'note', age: old })]
  const kept = [card('open', { age: old }), card('put_aside', { age: old }), card('open', { kind: 'note', age: old }), card('resolved', { age: 29 * DAY })]
  const before = done.map(c => row(c.id))
  const { result } = await post('run-retention-cleanup', { retentionDays: 30 })
  assert.equal(result.cardsArchived, 3)
  assert.deepEqual(done.map(c => ({ ...row(c.id), archived_at: 0 })), before)
  assert.ok(done.every(c => db.getCard(c.id).archivedAt > 0 && history(c.id).filter(k => k === 'archived').length === 1))
  assert.deepEqual(kept.map(c => [db.getCard(c.id).archivedAt, history(c.id).includes('archived')]), kept.map(() => [0, false]))

  assert.equal(db.runRetentionCleanup({ retentionDays: 30 }).cardsArchived, 0)
  await post('unarchive-card', { cardId: done[0].id })
  assert.equal(db.runRetentionCleanup({ retentionDays: 30 }).cardsArchived, 0)
  assert.equal(db.runRetentionCleanup({ retentionDays: 30, now: Date.now() + 31 * DAY }).cardsArchived, 2, '再过一个保留期：恢复过的那张，和当时未超期的那张')
  assert.equal(db.getCard(kept[1].id).status, 'put_aside')
})

test('#370 列表与计数默认不含已归档；includeArchived、archivedOnly 与 MCP include_archived 才带上', async t => {
  const { engine, db, list, card } = await setup(t)
  const open = card('open')
  const [live, filed] = [card('resolved'), card('declined')]
  db.setCardArchived(filed.id, true)
  const closed = { statuses: ['resolved', 'declined'] }

  assert.deepEqual(ids((await list({})).cards), [open.id])
  let got = await list({ includeClosed: true })
  assert.deepEqual(ids(got.cards).sort(), ids([open, live]).sort())
  assert.deepEqual(got.counts, { open: 1, putAside: 0, resolved: 1, declined: 0, total: 2 })
  got = await list({ ...closed, includeArchived: true, page: 1 })
  assert.deepEqual([ids(got.cards).sort(), got.total, got.counts.declined], [ids([live, filed]).sort(), 2, 1])
  got = await list({ archivedOnly: true })
  assert.deepEqual([ids(got.cards), got.counts.total], [[filed.id], 1])

  const chief = { identity: { sessionId: db.createTopic({ title: '总管', sessionId: 'sess-chief' }).sessionId } }
  const { list_cards: tool } = Object.fromEntries(engine.tools)
  assert.equal(tool.inputSchema.properties.include_archived.default, false)
  const viaTool = async args => ids((await tool.execute(args, chief)).data.cards).sort()
  assert.deepEqual(await viaTool({ include_closed: true }), ids([open, live]).sort())
  assert.deepEqual(await viaTool({ include_closed: true, include_archived: true }), ids([open, live, filed]).sort())
})

test('#370 页码：总数与页数精确，超出末页为空，参数越界收回范围；不带 page 时游标照旧', async t => {
  const { list, card, db } = await setup(t)
  const done = Array.from({ length: 105 }, (_, i) => card('resolved', { age: 1000 * (i + 1) }))
  Array.from({ length: 7 }, () => card('resolved', { kind: 'note' }))
  card('open')
  const closed = { statuses: ['resolved', 'declined'] }
  const decisions = { ...closed, kind: 'decision' }

  const seen = []
  for (const [page, size, more] of [[1, 50, true], [2, 50, true], [3, 5, false], [4, 0, false]]) {
    const got = await list({ ...decisions, page })
    assert.deepEqual([got.cards.length, got.total, got.page, got.pageSize, got.totalPages, got.hasMore], [size, 105, page, 50, 3, more], `第 ${page} 页`)
    seen.push(...ids(got.cards))
  }
  assert.deepEqual(seen, ids(done), '最近处理的在前，不重不漏')

  // Kinds are counted apart, and a page that is filtered says so in its counts too.
  const both = await list({ ...closed, kinds: ['decision', 'note'], page: 3 })
  assert.deepEqual([both.total, both.cards.length, both.counts.resolved, both.counts.open], [112, 12, 112, 1])
  const notes = await list({ kind: 'note', ...closed, page: 1 })
  assert.deepEqual([notes.total, notes.counts], [7, { open: 0, putAside: 0, resolved: 7, declined: 0, total: 7 }])
  assert.deepEqual((await list({})).counts, { open: 1, putAside: 0, resolved: 112, declined: 0, total: 113 }, '不带筛选的计数含义不变')

  for (const [input, page, pageSize] of [
    [{ page: 0 }, 1, 50], [{ page: -3, pageSize: 0 }, 1, 50], [{ page: 'x', pageSize: 5000 }, 1, 200], [{ page: '2', pageSize: '100' }, 2, 100], [{ page: 1, pageSize: 1 }, 1, 1],
  ]) {
    const got = await list({ ...decisions, ...input })
    assert.deepEqual([got.page, got.pageSize, got.cards.length], [page, pageSize, Math.min(pageSize, 105 - (page - 1) * pageSize)], JSON.stringify(input))
  }
  const none = await list({ kind: 'plan', page: 1 })
  assert.deepEqual([none.cards, none.total, none.totalPages, none.hasMore], [[], 0, 0, false])

  // A card is looked up on the page it is on. One the filter leaves out changes nothing.
  assert.equal((await list({ ...decisions, page: 1, locateCardId: done[60].id })).page, 2)
  db.setCardArchived(done[60].id, true)
  assert.equal((await list({ ...decisions, page: 1, locateCardId: done[60].id })).page, 1)

  const walked = []
  let cursor = ''
  do {
    const got = await list({ ...decisions, limit: 40, cursor })
    assert.deepEqual(['total', 'page', 'totalPages'].filter(k => k in got), [], '旧接口的返回不变')
    assert.equal(got.hasMore, Boolean(got.nextCursor))
    walked.push(...ids(got.cards))
    cursor = got.nextCursor
  } while (cursor)
  assert.deepEqual(walked, ids(done).filter(id => id !== done[60].id))
})

test('#370 内核分页的顺序与许愿台列表的顺序是同一套规则', async t => {
  const { db, list, card } = await setup(t)
  const review = approved => ({ review: { approved }, deliveryState: { requiresMerge: true } })
  const merge = { actions: [{ id: 'approve_merge', label: '确认合入' }] }
  const samples = [
    { kind: 'note' }, { kind: 'note', facts: { deliveryState: { deployPending: true } } },
    { kind: 'plan' }, { kind: 'delivery' }, { kind: 'decision' },
    { kind: 'delivery', facts: { deliveryState: { deployPending: true } } },
    { kind: 'delivery', facts: { deliveryState: { unreviewedMergePending: true } } },
    { kind: 'delivery', facts: review(false), ...merge }, { kind: 'delivery', facts: review(true), ...merge }, { kind: 'delivery', facts: review(false) },
    { kind: 'delivery', facts: { deliveryState: { requiresMerge: true } }, ...merge },
  ]
  for (const status of ['open', 'put_aside', 'resolved', 'declined']) {
    samples.forEach(({ facts, actions, ...input }, i) => {
      const { id } = card(status, { ...input, age: (i * 7919) % 5 * 1000 }) // several cards share a millisecond bucket
      db.db.prepare('UPDATE cards SET facts_json = ?, actions_json = ?, created_at = created_at / 1000 * 1000, updated_at = updated_at / 1000 * 1000 WHERE id = ?')
        .run(JSON.stringify(facts || {}), JSON.stringify(actions || []), id)
    })
  }
  db.db.prepare("UPDATE cards SET facts_json = '{broken' WHERE id = (SELECT id FROM cards WHERE status = 'open' AND kind = 'plan')").run()
  for (const tab of ['open', 'put_aside', 'closed']) {
    const got = await list(deckPageQuery({ tab, pageSize: 200 }))
    assert.equal(got.cards.length, tab === 'closed' ? 22 : 11)
    assert.deepEqual(ids(got.cards), ids(filterCardsByTab(got.cards.toReversed(), tab)), tab)
  }
})

test('#370 归档不会让内核再补一张同样的卡', async t => {
  const { root } = tempDir(t, 'ic-k370-boot-')
  const boot = () => createCoreEngine({ dataDir: root, workspaceDir: root, adapters: new Map(), log: quiet })
  let engine = boot()
  await engine.orchestrator.startupRecovery
  const project = engine.db.createProject({ name: '星图', autoDispatch: false })
  const todo = engine.db.createTodo({ projectId: project.id, title: '导入方案', kind: 'research', phase: 'confirm', plan: '1. 先导入索引' })
  await engine.dispose()
  engine = boot()
  await engine.orchestrator.startupRecovery
  const [made, ...rest] = engine.db.listCards({ todoId: todo.id }).cards
  assert.deepEqual([made.kind, rest], ['plan', []], '启动时补出一张方案卡')
  await engine.orchestrator.declineCard({ cardId: made.id, offerId: made.offerId, caller: 'user' })
  engine.db.setCardArchived(made.id, true)
  await engine.dispose()
  engine = boot()
  t.after(() => engine.dispose())
  await engine.orchestrator.startupRecovery
  assert.deepEqual(ids(engine.db.listCards({ todoId: todo.id, includeClosed: true, includeArchived: true }).cards), [made.id])
})

test('#370 顶栏与话题角标取全部待拍板，与页码、说明、归档无关', async t => {
  const { db, list, card } = await setup(t)
  const topic = db.createTopic({ title: '离线地图' })
  for (let i = 0; i < 230; i += 1) card('open', { topicId: topic.id })
  for (let i = 0; i < 3; i += 1) card('open', { kind: 'note', topicId: topic.id })
  card('put_aside', { kind: 'note' })
  db.setCardArchived(card('resolved').id, true)
  card('resolved')
  const { cards, counts } = await fetchDeckCards((name, input) => list(input))
  assert.equal(listPendingCards(cards).length, 230)
  assert.equal(countPendingCardsByTopic(cards).get(topic.id), 230)
  assert.deepEqual(counts, { notes: 3, notesPutAside: 1, closed: 1 })
})

test('#370 页码折叠保留首末页与相邻页；页上的卡变了就地更新，离开这一页的拿掉', () => {
  assert.deepEqual(deckPagerItems(1, 1), [1])
  assert.deepEqual(deckPagerItems(1, 4), [1, 2, 3, 4])
  assert.deepEqual(deckPagerItems(1, 9), [1, 2, 0, 9])
  assert.deepEqual(deckPagerItems(4, 9), [1, 2, 3, 4, 5, 0, 9])
  assert.deepEqual(deckPagerItems(5, 9), [1, 0, 4, 5, 6, 0, 9])
  assert.deepEqual(deckPagerItems(9, 9), [1, 0, 8, 9])

  const a = { id: 'a', status: 'resolved', archivedAt: 0, updatedAt: 10 }
  const page = { total: 51, cards: [a, { ...a, id: 'b' }], view: { tab: 'closed', archive: 'active' } }
  const filed = applyCardToPage(page, { ...a, archivedAt: 20 })
  assert.deepEqual([ids(filed.cards), filed.total], [['b'], 50])
  assert.equal(applyCardToPage(page, { ...a, updatedAt: 9, status: 'open' }), page, '迟到的旧版本不覆盖')
  assert.equal(applyCardToPage(page, { ...a, id: 'c' }), page, '别页的卡不塞进来')
  assert.deepEqual(applyCardToPage({ ...page, view: { tab: 'closed', archive: 'all' } }, { ...a, archivedAt: 20 }).cards[0].archivedAt, 20)
  assert.deepEqual(['active', 'archived', 'all'].map(archive => isInDeckView({ ...a, archivedAt: 5 }, { tab: 'closed', archive })), [false, true, true])
  assert.equal(isInDeckView({ ...a, status: 'open' }, { tab: 'closed', archive: 'all' }), false)
})

test('#370 内核带着卡片发出的每一种事件，许愿台都会跟着更新', () => {
  const dir = new URL('../src/core/', import.meta.url)
  const source = readdirSync(dir).filter(f => f.endsWith('.mjs')).map(f => readFileSync(new URL(f, dir), 'utf8')).join('\n')
  const types = new Set([...source.matchAll(/'(core\.[\w.]+)', (?:payload: )?\{[^}\n]*\bcard\b/g)].map(m => m[1]))
  for (const type of ['core.card.created', 'core.card.revised', 'core.todo.question', 'core.topic.waiting']) assert.ok(types.has(type), type)
  assert.deepEqual([...types].filter(type => !changesDeckCards(type)), [])
  assert.deepEqual(['core.todo.deleted', 'core.topic.deleted', 'core.project.deleted'].filter(type => !changesDeckCards(type)), [])
  assert.deepEqual(['core.todo.updated', 'core.topic.message', 'core.settings.updated', ''].filter(changesDeckCards), [])
})
