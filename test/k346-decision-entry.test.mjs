// @tier integration @area cards
// #346 The Wish Desk is the only place a decision is answered. Kernel side: every open question has a card (rework
// limit, boot backfill), no user message closes a decision by accident, an undelivered answer can be sent again, and
// notes never push decisions out of the card list.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCoreEngine } from '../src/core/index.mjs'
import { reworkLimitQuestion } from '../src/core/review-settlement.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function fakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  return {
    runs,
    down: false,
    getSessionContext: () => null,
    listSessions: () => [],
    setSessionModelConfig() {},
    isRunning: () => false,
    createSession({ agent = 'hermes' } = {}) {
      if (this.down) throw new Error('引擎未启动')
      const id = `s-${++seq}`
      sessions.set(id, { id, agent, messages: [] })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    run(sessionId, prompt) {
      runs.push({ sessionId, prompt: String(prompt) })
      return { run_id: `r-${++seq}` }
    },
    stop: async () => ({ ok: true }),
    messages: () => ({ messages: [], total: 0 }),
  }
}

function fixture(t) {
  const { root, defer } = tempDir(t, 'ic-k346-')
  const ctx = { root, runtime: fakeRuntime(), events: [] }
  ctx.open = (opts = {}) => {
    ctx.core = createCoreEngine({
      dataDir: join(root, 'data'), workspaceDir: root, runtime: ctx.runtime, adapters: new Map(), log: quiet,
      emitEvent: (type, payload) => ctx.events.push([type, payload]), drainOnStartup: false, ...opts,
    })
    ctx.db = ctx.core.db
    ctx.o = ctx.core.orchestrator
    return ctx.core.startupRecovery
  }
  ctx.reopen = async opts => {
    await ctx.core.dispose()
    return ctx.open(opts)
  }
  defer(() => ctx.core?.dispose())
  return ctx
}

const TWO = [{ id: 'scope', prompt: '迁移哪些数据？', options: ['全部', '仅收藏'] }, { id: 'when', prompt: '何时上线？', options: ['今天', '周末'] }]

async function askTodo(ctx, { projectId, topicId = '', questions = TWO } = {}) {
  const { todo } = await ctx.o.createTodo({ projectId, topicId, title: '导入观测点', kind: 'research' })
  ctx.db.updateTodo(todo.id, { phase: 'building', agentId: 'agent-builder', sessionId: ctx.runtime.createSession().id })
  return (await ctx.o.askUser({ todoId: todo.id, title: '两题', questions, caller: 'worker' })).card
}

const answersFor = card => card.questions.map(q => ({ questionId: q.id, optionId: q.options[0].id }))

test('#346 启动补卡：没有卡的历史提问、方案和部署各补一张，重复启动不再新增、拒绝过的不再冒出来，选项编号与拍板结果和原路径一致', async t => {
  const ctx = fixture(t)
  await ctx.open({ startupRecovery: false })
  const { project } = await ctx.core.dispatchRpc('add-project', { name: 'demo', repoPath: ctx.root })
  const question = reworkLimitQuestion({ reworkCount: 2, maxAutoReworks: 2, summary: '仍未修好', askedAt: 1000 })
  const review = { verdict: 'CHANGES_REQUESTED', summary: '仍未修好' }
  const parked = title => ctx.db.createTodo({
    projectId: project.id, title, kind: 'research', phase: 'confirm', agentId: 'agent-builder',
    sessionId: ctx.runtime.createSession().id, question, review,
  }).id
  const viaCard = { continue: parked('卡-继续'), review: parked('卡-接管') }
  const viaKernel = { continue: parked('旧-继续'), review: parked('旧-接管') }
  const answered = ctx.db.createTodo({ projectId: project.id, title: '已答', kind: 'research', phase: 'confirm', question: { ...question, answeredAt: 5 } }).id
  const topic = (waiting, title) => {
    const { id } = ctx.db.createTopic({ title, projectId: project.id })
    ctx.db.updateTopic(id, { waiting })
    return id
  }
  const legacy = topic({ title: '旧话题等待', options: ['保留', { id: 'drop', label: '清空' }], askedAt: 7 }, '旧等待')
  const bare = topic({ question: '只有问题文字' }, '旧文字')
  const done = topic({ title: '已答', answeredAt: 9 }, '已答')
  const plan = ctx.db.createTodo({ projectId: project.id, title: '旧方案', kind: 'research', phase: 'confirm', plan: { text: '分两步迁移' } }).id
  const deploy = ctx.db.createTodo({ projectId: project.id, title: '旧部署', kind: 'deploy' }).id

  const first = await ctx.reopen()
  assert.deepEqual(first.errors, [])
  assert.deepEqual(first.cardsBackfilled.map(c => c.kind).sort(), [...Array(6).fill('decision'), 'delivery', 'plan'])
  assert.deepEqual((await ctx.reopen()).cardsBackfilled, [], 'a second boot adds nothing')
  assert.equal(ctx.db.listCards({ includeClosed: true, limit: 200 }).cards.length, 8)
  // Declining a plan or delivery card leaves the task as it was; a restart does not ask again.
  for (const [todoId, kind] of [[plan, 'plan'], [deploy, 'delivery']]) {
    const card = ctx.db.findActiveCard({ todoId, kind })
    await ctx.core.dispatchRpc('decline-card', { cardId: card.id, offerId: card.offerId })
  }
  assert.deepEqual((await ctx.reopen()).cardsBackfilled, [], 'a declined card does not come back')
  assert.equal(ctx.db.listCards({ todoId: answered, includeClosed: true }).cards.length, 0)
  assert.equal(ctx.db.listCards({ topicId: done, includeClosed: true }).cards.length, 0)

  const { waiting } = ctx.db.getTopic(legacy)
  const [legacyCard] = ctx.db.listCards({ topicId: legacy }).cards
  assert.deepEqual([waiting.cardId, waiting.offerId, waiting.askedAt], [legacyCard.id, legacyCard.offerId, 7])
  assert.deepEqual(legacyCard.questions[0].options.map(o => [o.id, o.label]), [['opt-1', '保留'], ['drop', '清空']])
  assert.equal(ctx.db.listCards({ topicId: bare }).cards[0].title, '只有问题文字')

  for (const optionId of ['continue', 'review']) {
    const [card] = ctx.db.listCards({ todoId: viaCard[optionId] }).cards
    assert.deepEqual(card.questions[0].options.map(o => o.id), ['continue', 'review'])
    await ctx.core.dispatchRpc('resolve-card', { cardId: card.id, offerId: card.offerId, answers: [{ questionId: 'q-1', optionId }], note: '补充' })
    await ctx.o.answerQuestion({ todoId: viaKernel[optionId], optionId, note: '补充', offerId: ctx.db.getTodo(viaKernel[optionId]).question.offerId })
    const pick = id => {
      const { phase, question: q } = ctx.db.getTodo(id)
      return { phase, option: q.answeredOptionId, card: ctx.db.getCard(q.cardId).status }
    }
    assert.deepEqual(pick(viaCard[optionId]), pick(viaKernel[optionId]))
    assert.equal(pick(viaCard[optionId]).card, 'resolved')
    assert.match(ctx.db.getTodo(viaCard[optionId]).question.answeredText, new RegExp(`^选择: ${optionId} \\(.+\\)；补充$`), 'the answer names the option, not only its id')
    if (optionId === 'review') assert.equal(pick(viaCard.review).phase, 'review')
  }
})

// What an older kernel or page stored: other field names, more options than a card has room for, trade-offs, a body.
const NINE = Array.from({ length: 9 }, (_, i) => ({
  id: `way-${i + 1}`, label: `迁移方式 ${i + 1}`, description: `做法 ${i + 1}`, pro: `好处 ${i + 1}`, con: `代价 ${i + 1}`,
}))
const LEGACY = {
  waitingTitle: '旧收藏怎么迁移', waitingOnYou: '两版坐标精度不同', waitingRecommendation: '先选第 9 种',
  body: '## 背景\n\n旧版只存三位小数。', options: NINE, askedAt: 7,
}

test('#346 启动补卡不丢历史原文：字段都进卡，放不下的在正文写全，原记录一字不改，重复启动也不改', async t => {
  const ctx = fixture(t)
  await ctx.open({ startupRecovery: false })
  const { project } = await ctx.core.dispatchRpc('add-project', { name: 'demo', repoPath: ctx.root })
  const topic = waiting => {
    const { id } = ctx.db.createTopic({ title: '旧话题', projectId: project.id })
    ctx.db.updateTopic(id, { waiting })
    return { topicId: id }
  }
  const legacy = topic(LEGACY)
  const small = topic({ title: '保留多久？', why: '影响磁盘', options: [{ id: 'week', label: '一周', pro: '省空间', con: '查不到旧的' }, '一直'] })
  const mixed = topic({ title: '选哪天？', waitingTitle: '发布日', summary: '摘要', why: '另一段理由', options: [{ title: '周一', selected: true, gain: '早', cost: '赶' }] })
  const huge = topic({ title: '长文', body: '长'.repeat(20_000) })
  const many = topic({ title: '九道题', questions: Array.from({ length: 9 }, (_, i) => ({ id: 'same', prompt: `第 ${i + 1} 问`, options: [`甲${i + 1}`, { label: `乙${i + 1}`, con: `慢${i + 1}` }] })) })
  const task = { todoId: ctx.db.createTodo({
    projectId: project.id, title: '导入观测点', kind: 'research', phase: 'confirm', agentId: 'agent-builder',
    sessionId: ctx.runtime.createSession().id, question: { title: '怎么迁移', why: '精度不同', body: LEGACY.body, options: NINE, askedAt: 7 },
  }).id }
  const text = topic('发布窗口还没定，等你一句话')
  // Written before texts were clamped: longer than any limit of today.
  await ctx.core.dispose()
  const file = new DatabaseSync(join(ctx.root, 'data', 'infinite-code.sqlite'))
  const longWhy = '理由'.repeat(1500)
  const long = topicRow => file.prepare('UPDATE topics SET waiting_json = ? WHERE id = ?').run(JSON.stringify(topicRow), small.topicId)
  long({ title: '保留多久？', why: longWhy, options: [{ id: 'week', label: '一周', pro: '省空间', con: '查不到旧的' }, '一直'] })
  const raw = ({ topicId, todoId }) => JSON.parse(topicId
    ? file.prepare('SELECT waiting_json AS j FROM topics WHERE id = ?').get(topicId).j
    : file.prepare('SELECT question_json AS j FROM todos WHERE id = ?').get(todoId).j)
  t.after(() => file.close())
  const targets = [legacy, small, mixed, huge, many, task]
  const before = targets.map(raw)

  const report = await ctx.open()
  assert.deepEqual(report.errors, [])
  const entry = target => report.cardsBackfilled.find(c => (target.topicId ? c.topicId === target.topicId : c.todoId === target.todoId))
  const card = target => ctx.db.getCard(entry(target).cardId)
  targets.forEach((target, i) => {
    const now = raw(target)
    for (const [key, value] of Object.entries(before[i])) assert.deepEqual(now[key], value, `${key} is stored as it was`)
    assert.deepEqual([now.cardId, now.offerId], [card(target).id, card(target).offerId])
    assert.deepEqual(ctx.db.listCardObservations(card(target).id)[0].payload.original, before[i], 'the audit trail keeps it after the answer too')
  })

  assert.deepEqual([card(legacy).title, card(legacy).summary, card(legacy).recommendation], [LEGACY.waitingTitle, LEGACY.waitingOnYou, LEGACY.waitingRecommendation])
  for (const target of [legacy, task]) {
    const { body, questions } = card(target)
    assert.deepEqual(questions[0].options, NINE.slice(0, 8), 'a card holds 8 options, with their trade-offs')
    assert.ok(body.startsWith(LEGACY.body))
    for (const option of NINE) for (const text of [option.label, option.description, option.pro, option.con]) assert.ok(body.includes(text), text)
    assert.deepEqual(entry(target).truncated, ['options'])
  }
  assert.equal(raw(legacy).title, LEGACY.waitingTitle, 'the page finds the title under the name it reads')
  assert.deepEqual(entry(small).truncated, ['why'])
  assert.ok(card(small).body.includes(longWhy))
  assert.deepEqual(card(small).questions[0].options, [{ id: 'week', label: '一周', pro: '省空间', con: '查不到旧的' }, { id: 'opt-2', label: '一直' }])
  assert.equal(entry(mixed).truncated, undefined, 'nothing cut, nothing reported')
  assert.deepEqual(card(mixed).questions[0].options, [{ id: 'opt-1', label: '周一', pro: '早', con: '赶' }])
  for (const text of ['发布日', '另一段理由']) assert.ok(card(mixed).body.includes(text))
  assert.deepEqual(entry(huge).truncated, ['body'])
  assert.match(card(huge).body, /审计记录/)
  assert.deepEqual([entry(many).truncated, card(many).questions.map(q => q.prompt)], [['questions'], Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 问`)])
  for (const text of ['第 9 问', '甲9', '乙9', '慢9']) assert.ok(card(many).body.includes(text), text)
  const { startupRecovery } = await ctx.core.dispatchRpc('get-diagnostics')
  assert.deepEqual([startupRecovery.cardsBackfilled, startupRecovery.cardsTruncated], [7, 5])

  assert.deepEqual([card(text).summary, raw(text).waitingOnYou, raw(text).cardId], ['发布窗口还没定，等你一句话', '发布窗口还没定，等你一句话', card(text).id])

  targets.push(text)
  const once = targets.map(raw)
  const cards = targets.map(card)
  assert.deepEqual((await ctx.reopen()).cardsBackfilled, [])
  assert.deepEqual(targets.map(raw), once, 'a second boot does not touch the records')
  assert.deepEqual(cards.map(c => ctx.db.getCard(c.id)), cards)
  assert.equal(ctx.db.listCards({ includeClosed: true }).cards.length, targets.length)

  // The ninth option has no button: it is answered in writing, and the task keeps all nine.
  const asked = ctx.db.getCard(entry(task).cardId)
  await ctx.core.dispatchRpc('resolve-card', { cardId: asked.id, offerId: asked.offerId, answers: [{ questionId: 'q-1', customText: '迁移方式 9' }] })
  const { question } = ctx.db.getTodo(task.todoId)
  assert.deepEqual([question.options, question.body], [NINE, LEGACY.body])
  assert.match(question.answeredText, /迁移方式 9/)
})

test('#346 等待状态只由决策卡派生：页面不能写入，关掉同话题的另一张卡不清掉还没答的那张', async t => {
  const ctx = fixture(t)
  await ctx.open()
  const { topic } = await ctx.core.dispatchRpc('create-topic', { title: '拍板' })
  for (const [name, input] of [['update-topic', { id: topic.id, waiting: null }], ['update-topic', { id: topic.id, waiting: { title: 'x' } }], ['create-topic', { title: 'y', waiting: { title: 'x' } }]]) {
    await assert.rejects(ctx.core.dispatchRpc(name, input), { code: 'RPC_BAD_INPUT', status: 400 })
  }
  await ctx.core.dispatchRpc('update-topic', { id: topic.id, title: '改名照常' })
  assert.equal(ctx.db.getTopic(topic.id).title, '改名照常')

  const { card: asked } = await ctx.o.askUser({ topicId: topic.id, title: '主问题', questions: TWO, caller: 'chief' })
  const { card: other } = await ctx.o.createCard({ caller: 'chief', kind: 'decision', topicId: topic.id, title: '另一张', options: ['a', 'b'] })
  await ctx.core.dispatchRpc('decline-card', { cardId: other.id, offerId: other.offerId })
  assert.equal(ctx.db.getTopic(topic.id).waiting?.cardId, asked.id)
  await ctx.core.dispatchRpc('put-aside-card', { cardId: asked.id, offerId: asked.offerId })
  assert.equal(ctx.db.getTopic(topic.id).waiting?.cardId, asked.id, 'set aside is still unanswered; the page reads the card status')
  await ctx.core.dispatchRpc('resolve-card', { cardId: asked.id, offerId: asked.offerId, answers: answersFor(asked) })
  assert.equal(ctx.db.getTopic(topic.id).waiting, null)
})

test('#346 用户指令不静默关卡：409 带 cardId，写明放弃的卡才发送；总管 MCP 续跑不变', async t => {
  const ctx = fixture(t)
  await ctx.open()
  const web = createStandaloneServer({ core: ctx.core, runtime: ctx.runtime, log: quiet })
  t.after(() => web.close())
  const { port } = await web.listen(0)
  const post = async input => {
    const res = await fetch(`http://127.0.0.1:${port}/api/rpc/todo-action`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }),
    })
    return { status: res.status, body: await res.json() }
  }
  const { project } = await ctx.core.dispatchRpc('add-project', { name: 'demo', repoPath: ctx.root })

  for (const action of ['message_todo', 'request_changes']) {
    const card = await askTodo(ctx, { projectId: project.id })
    const send = extra => post({ todoId: card.todoId, action, note: '这两个选项有什么区别？', ...extra })
    const chat = () => ctx.db.getTodo(card.todoId).buildChat.length
    const before = [ctx.runtime.runs.length, chat()]
    for (const extra of [{}, { closeCardIds: ['card-other'] }, { humanApproved: true }]) {
      const { status, body } = await send(extra)
      assert.deepEqual([status, body.code, body.cardId], [409, 'CARD_DECISION_PENDING', card.id], action)
    }
    assert.deepEqual([ctx.runtime.runs.length, chat()], before, 'a refused message leaves no trace')
    assert.equal(ctx.db.getCard(card.id).status, 'open')
    assert.equal(ctx.db.getTodo(card.todoId).phase, 'confirm')
    assert.equal((await send({ closeCardIds: [card.id] })).status, 200)
    assert.deepEqual([ctx.db.getCard(card.id).status, ctx.db.getCard(card.id).resolution.via], ['resolved', action])
  }

  const aside = await askTodo(ctx, { projectId: project.id })
  await ctx.core.dispatchRpc('put-aside-card', { cardId: aside.id, offerId: aside.offerId })
  assert.equal((await post({ todoId: aside.todoId, action: 'message_todo', note: '继续' })).status, 200, 'a card set aside does not hold the task')
  assert.equal(ctx.db.getCard(aside.id).status, 'put_aside', 'nobody named it, so it stays')

  const viaChief = await askTodo(ctx, { projectId: project.id })
  const res = await ctx.core.tools.get('message_todo').execute({ todo_id: viaChief.todoId, message: '继续' })
  assert.equal(res.ok, true, res.content)
  assert.notEqual(ctx.db.getTodo(viaChief.todoId).phase, 'confirm')
  assert.equal(ctx.db.getCard(viaChief.id).resolution.action, 'superseded')

  const single = await askTodo(ctx, { projectId: project.id, questions: [{ id: 'q-1', prompt: '保留？', options: ['保留', '清空'] }] })
  const bare = await post({ todoId: single.todoId, action: 'answer_question', optionId: 'opt-1' })
  assert.deepEqual([bare.status, bare.body.code], [400, 'CARD_SCHEMA_INVALID'])
  assert.equal(ctx.db.getCard(single.id).status, 'open')
})

test('#346 待审阶段也不静默关卡：有打开的决策卡就 409，确认后只关写明的那张', async t => {
  const ctx = fixture(t)
  await ctx.open()
  const { project } = await ctx.core.dispatchRpc('add-project', { name: 'demo', repoPath: ctx.root })
  ctx.db.updateSettings({ maxConcurrentBuilds: 9 })
  const inReview = async () => {
    const { todo } = await ctx.o.createTodo({ projectId: project.id, title: '导入观测点', kind: 'research' })
    ctx.db.updateTodo(todo.id, { phase: 'review', agentId: 'agent-builder', sessionId: ctx.runtime.createSession().id })
    return todo.id
  }
  const make = async (todoId, title, kind = 'decision') => (await ctx.core.dispatchRpc('create-card', { kind, todoId, title, ...(kind === 'decision' ? { options: ['a', 'b'] } : {}) })).card
  const status = card => ctx.db.getCard(card.id).status
  const elsewhere = await make(await inReview(), '别的任务')

  for (const action of ['message_todo', 'request_changes']) {
    const todoId = await inReview()
    const send = closeCardIds => ctx.core.dispatchRpc('todo-action', { todoId, action, note: '先改这个', ...(closeCardIds ? { closeCardIds } : {}) })
    const [first, second, later] = [await make(todoId, '第一张'), await make(todoId, '第二张'), await make(todoId, '先放着')]
    await ctx.core.dispatchRpc('put-aside-card', { cardId: later.id, offerId: later.offerId })
    const others = [await make(todoId, '说明', 'note'), await make(todoId, '方案', 'plan')]
    const before = [ctx.runtime.runs.length, ctx.db.getTodo(todoId).buildChat.length]
    const refused = async (names, ...cards) => {
      await assert.rejects(send(names), err => err.code === 'CARD_DECISION_PENDING' && err.status === 409 && cards.some(c => c.id === err.cardId), action)
      assert.deepEqual([first, second, later, elsewhere].map(status), ['open', 'open', 'put_aside', 'open'])
      assert.equal(ctx.db.getTodo(todoId).phase, 'review')
      assert.deepEqual([ctx.runtime.runs.length, ctx.db.getTodo(todoId).buildChat.length], before)
    }
    await refused(undefined, first, second)
    await refused([elsewhere.id], first, second)
    await refused([second.id], first)
    await refused([first.id], second)
    // A card nobody confirmed stays, whichever task it is on; so does what is no decision.
    await ctx.core.dispatchRpc('put-aside-card', { cardId: second.id, offerId: second.offerId })
    await send([first.id, elsewhere.id, others[0].id])
    assert.deepEqual([first, second, later, elsewhere, others[0]].map(status), ['resolved', 'put_aside', 'put_aside', 'open', 'open'])
    assert.equal(ctx.db.getCard(first.id).resolution.via, action)
    assert.equal(ctx.db.getTodo(todoId).phase, 'building')
    assert.equal(ctx.runtime.runs.length, before[0] + 1)
  }

  // Only notes, plans and cards set aside: nothing to confirm.
  const free = await inReview()
  await make(free, '说明', 'note')
  const parked = await make(free, '先放着')
  await ctx.core.dispatchRpc('put-aside-card', { cardId: parked.id, offerId: parked.offerId })
  await ctx.core.dispatchRpc('todo-action', { todoId: free, action: 'message_todo', note: '继续' })
  assert.deepEqual([ctx.db.getTodo(free).phase, status(parked)], ['building', 'put_aside'])

  // The same button on the Wish Desk: sending a delivery back does not run past the open decision either.
  const delivered = await inReview()
  const open = await make(delivered, '还没答')
  const delivery = await make(delivered, '交付', 'delivery')
  await assert.rejects(ctx.core.dispatchRpc('resolve-card', { cardId: delivery.id, offerId: delivery.offerId, action: 'request_changes', note: '再改改' }), { code: 'CARD_DECISION_PENDING', cardId: open.id })
  assert.deepEqual([status(open), status(delivery), ctx.db.getTodo(delivered).phase], ['open', 'open', 'review'])

  // The Chief is not asked, and outside `confirm` it closes nothing, as before.
  const res = await ctx.core.tools.get('message_todo').execute({ todo_id: delivered, message: '继续' })
  assert.equal(res.ok, true, res.content)
  assert.deepEqual([ctx.db.getTodo(delivered).phase, status(open)], ['building', 'open'])
})

test('#346 指令没能启动时，写明要关的卡仍可答', async t => {
  const ctx = fixture(t)
  await ctx.open()
  const { project } = await ctx.core.dispatchRpc('add-project', { name: 'demo', repoPath: ctx.root })
  for (const action of ['message_todo', 'request_changes']) {
    const card = await askTodo(ctx, { projectId: project.id })
    const { run } = ctx.runtime
    ctx.runtime.run = () => { throw new Error('引擎未启动') }
    await assert.rejects(ctx.core.dispatchRpc('todo-action', { todoId: card.todoId, action, note: '继续', closeCardIds: [card.id] }), /引擎未启动/)
    ctx.runtime.run = run
    assert.deepEqual([ctx.db.getTodo(card.todoId).phase, ctx.db.getCard(card.id).status], ['confirm', 'open'], action)
    await ctx.core.dispatchRpc('resolve-card', { cardId: card.id, offerId: card.offerId, answers: answersFor(card) })
    assert.equal(ctx.db.getTodo(card.todoId).phase, 'building')
  }
})

test('#346 答案没送达话题：返回 replyDelivered=false 并记在卡上，重发送出全部答案且不重复拍板', async t => {
  const ctx = fixture(t)
  await ctx.open()
  const ask = async title => {
    const { topic } = await ctx.core.dispatchRpc('create-topic', { title })
    return (await ctx.o.askUser({ topicId: topic.id, title, questions: TWO, caller: 'chief' })).card
  }
  const card = await ask('发布窗口')
  ctx.runtime.down = true
  const failed = await ctx.core.dispatchRpc('resolve-card', { cardId: card.id, offerId: card.offerId, answers: answersFor(card) })
  assert.equal(failed.replyDelivered, false)
  assert.equal(failed.card.status, 'resolved')
  assert.equal(failed.card.resolution.replyDelivered, false)
  assert.equal(ctx.db.getTopic(card.topicId).waiting, null)
  assert.equal(ctx.db.listTopicMessages(card.topicId).messages.length, 0)
  const { resolvedAt } = failed.card

  const again = await ctx.core.dispatchRpc('resend-card-reply', { cardId: card.id })
  assert.deepEqual([again.replyDelivered, again.replyError], [false, '引擎未启动'])

  ctx.runtime.down = false
  await ctx.reopen()
  const sent = await ctx.core.dispatchRpc('resend-card-reply', { cardId: card.id })
  assert.equal(sent.replyDelivered, true)
  const messages = ctx.db.listTopicMessages(card.topicId).messages.filter(m => m.role === 'user')
  assert.equal(messages.length, 1)
  assert.match(messages[0].content, /全部[\s\S]*今天/)
  assert.equal((await ctx.core.dispatchRpc('resend-card-reply', { cardId: card.id })).replyDelivered, true)
  assert.equal(ctx.db.listTopicMessages(card.topicId).messages.filter(m => m.role === 'user').length, 1, 'sent once')
  const stored = ctx.db.getCard(card.id)
  assert.deepEqual([stored.status, stored.resolvedAt, stored.resolution.answers.length], ['resolved', resolvedAt, 2])
  assert.deepEqual(ctx.db.listCardObservations(card.id).map(o => o.eventKind).filter(k => /resolved|reply/.test(k)), ['resolved', 'reply_failed', 'reply_failed', 'reply_delivered'])

  const fine = await ask('正常送达')
  const ok = await ctx.core.dispatchRpc('resolve-card', { cardId: fine.id, offerId: fine.offerId, answers: answersFor(fine) })
  assert.equal(ok.replyDelivered, true)
  await assert.rejects(ctx.core.dispatchRpc('resend-card-reply', { cardId: fine.id }), { code: 'CARD_SCHEMA_INVALID' })
})

test('#346 list-cards 按多个类型分页：201 张说明卡不挤掉更早的决策，超过一页能取全', async t => {
  const ctx = fixture(t)
  await ctx.open()
  const { project } = await ctx.core.dispatchRpc('add-project', { name: 'demo', repoPath: ctx.root })
  const make = (kind, i) => ctx.db.createCard({ kind, projectId: project.id, title: `${kind}-${i}`, createdAt: 1000 + i })
  for (let i = 0; i < 203; i += 1) make('decision', i)
  for (let i = 0; i < 201; i += 1) make('note', 1000 + i)
  const list = input => ctx.core.dispatchRpc('list-cards', { limit: 200, ...input })
  assert.equal((await list({})).cards.filter(c => c.kind === 'decision').length, 0, 'the single list the page used to read')
  const kinds = ['decision', 'delivery', 'plan']
  const first = await list({ kinds })
  const second = await list({ kinds, cursor: first.nextCursor })
  assert.deepEqual([first.cards.length, second.cards.length, second.nextCursor], [200, 3, ''])
  assert.equal(new Set([...first.cards, ...second.cards].map(c => c.id)).size, 203)
  assert.ok([...first.cards, ...second.cards].every(c => c.kind === 'decision'))
  await assert.rejects(list({ kinds: ['decision', 'bogus'] }), { code: 'CARD_SCHEMA_INVALID' })
})

test('#346 重新启动构建会取代未答的决策：启动被拒时卡片仍可答，真正启动或排队后才关卡', async t => {
  const ctx = fixture(t)
  await ctx.open()
  const { project } = await ctx.core.dispatchRpc('add-project', { name: 'demo', repoPath: ctx.root })
  const start = todoId => ctx.o.startBuild({ todoId, fresh: true, caller: 'user' })
  const card = await askTodo(ctx, { projectId: project.id })
  ctx.runtime.down = true
  await assert.rejects(start(card.todoId), /引擎未启动/)
  assert.deepEqual([ctx.db.getTodo(card.todoId).phase, ctx.db.getCard(card.id).status], ['confirm', 'open'])
  ctx.runtime.down = false
  await start(card.todoId)
  assert.deepEqual([ctx.db.getTodo(card.todoId).phase, ctx.db.getCard(card.id).resolution.via], ['building', 'start_build'])

  const second = await askTodo(ctx, { projectId: project.id })
  ctx.db.updateSettings({ maxConcurrentBuilds: 1 })
  assert.equal((await start(second.todoId)).queued, true)
  assert.deepEqual([ctx.db.getTodo(second.todoId).phase, ctx.db.getCard(second.id).resolution.via], ['queued', 'start_build'])
})
