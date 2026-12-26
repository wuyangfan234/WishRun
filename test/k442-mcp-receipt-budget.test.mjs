// @tier integration @area todos topics cards merge
// #442 A write tool sends the model a receipt, not the whole card: every text stays within its budget on a card as
// heavy as the store allows, and keeps the fields a caller acts on. `data`, read by callers in this process, stays whole.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const RECEIPT_MAX = 8000
const ASK_USER_MAX = 5000
const ERROR_MAX = 4000
const T0 = 1_790_000_000_000
const SHA = { base: 'a'.repeat(40), head: 'b'.repeat(40), merge: 'c'.repeat(40) }
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

// Quotes and line breaks, because JSON escaping counts towards the text the model receives.
const filler = chars => '第 1 步：改动 "mcp-tools"，保留 data\n'.repeat(Math.ceil(chars / 20)).slice(0, chars)

const heavyCard = () => ({
  spec: filler(15_000),
  progress: filler(200),
  lastError: filler(2000),
  baseSha: SHA.base,
  branchName: 'infinite-code/proj-sample-442',
  reviewSha: SHA.head,
  mergeCommitSha: SHA.merge,
  diffs: Array.from({ length: 20 }, (_, i) => ({
    path: `src/core/module-${i}.mjs`, status: 'M', additions: 150, deletions: 50,
    hunk: Array.from({ length: 200 }, (_, n) => `+  const row${n} = compute(${i}, ${n}) // HUNK-BODY`).join('\n'),
  })),
  diffStat: { files: 20, additions: 3000, deletions: 1000, headSha: SHA.head },
  buildChat: Array.from({ length: 240 }, (_, i) => ({ role: 'run', at: T0 + i, text: `CHAT-BODY ${filler(400)}` })),
  timeline: Array.from({ length: 40 }, (_, i) => ({
    at: T0 + i, kind: 'gate', event: `事件 ${i}：${filler(500)}`, args: filler(2000), out: `TOOL-OUT ${filler(2000)}`,
  })),
  acceptance: Array.from({ length: 6 }, (_, i) => ({ item: `ACCEPT-BODY ${i} ${filler(300)}`, result: 'pass', evidence: filler(300) })),
  agentTodos: Array.from({ length: 30 }, (_, i) => ({ content: `PLAN-BODY ${filler(150)}`, status: i < 12 ? 'completed' : i === 12 ? 'in_progress' : 'pending' })),
  testGate: {
    executed: true, exitCode: 0, durationMs: 81_234, headSha: SHA.head, scope: 'full', summary: filler(1500),
    outputTail: `GATE-OUTPUT ${filler(3000)}`, failureCount: 9, failures: Array.from({ length: 9 }, (_, i) => `失败用例 ${i} ${filler(400)}`),
  },
  review: { verdict: 'APPROVED', headSha: SHA.head, reviewerAgentId: 'agent-reviewer', reviewedAt: T0 + 5, summary: filler(4000) },
  deliverable: { delivered: true, reason: '', text: filler(16_000), workspaceDir: '/workspace/adhoc/442' },
})
const HEAVY_BODIES = ['HUNK-BODY', 'CHAT-BODY', 'TOOL-OUT', 'PLAN-BODY', 'GATE-OUTPUT', 'QUEUE-BODY', 'ACCEPT-BODY']

const DRIFT = {
  available: true, baseBranch: 'main', recordedBaseSha: SHA.base, baseTipSha: SHA.merge, headSha: SHA.head,
  ahead: 2, behind: 3, baseAdvanced: 3, status: 'diverged', mergeable: false, conflictCount: 20,
  conflictFiles: Array.from({ length: 20 }, (_, i) => `src/conflict-${i}.mjs`),
  notice: '基准分支 main 已前进 3 提交', summary: '基准分支 main 已前进 3 提交',
}

async function setup(t, stubs = () => ({})) {
  const { root, defer } = tempDir(t, 'ic-k442-receipt-')
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'), startupRecovery: false, drainOnStartup: false, log: quiet,
  })
  defer(() => core.dispose())
  const { db } = core
  const project = db.createProject({ name: 'sample', testCommand: 'npm test' })
  const topic = db.createTopic({ title: '回执', projectId: project.id })
  db.updateTopic(topic.id, { sessionId: 'chief' })
  const { id } = db.createTodo({ projectId: project.id, topicId: topic.id, title: `重型卡${filler(180)}`, kind: 'code' })
  const todo = db.updateTodo(id, { ...heavyCard(), phase: 'review', sessionId: 'worker', agentId: 'agent-builder' })

  // Steps that need Git or an engine answer with what the kernel returns for this card.
  const orchestrator = Object.assign(Object.create(core.orchestrator), stubs(todo))
  const tools = registerNativeMcpTools(orchestrator)
  const bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log: quiet })
  await bridge.listen(0)
  defer(() => bridge.close())
  const call = async (name, args, sessionId = 'chief') => {
    const res = await fetch(bridge.urlFor(bridge.issueToken({ sessionId })), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const { result } = await res.json()
    return { isError: result.isError, text: result.content[0].text }
  }
  const execute = (name, args, sessionId = 'chief') => tools.get(name).execute(args, { identity: { sessionId } })
  return { core, db, project, topic, todo, tools, call, execute }
}

/** The text the bridge sends for a successful call, checked against its budget. */
async function receiptOf(t, ctx, name, args, { max = RECEIPT_MAX, sessionId, before } = {}) {
  const { isError, text } = await ctx.call(name, args, sessionId)
  assert.equal(isError, false, text)
  assert.ok(text.length <= max, `${name}: ${text.length} characters, budget ${max}`)
  for (const body of HEAVY_BODIES) assert.ok(!text.includes(body), `${name} sends no ${body}`)
  if (before) t.diagnostic(`${name}: ${JSON.stringify(before, null, 2).length} -> ${text.length} characters`)
  return JSON.parse(text)
}

test('#442 卡片写工具在重型卡上只回精简回执，必要字段都在，data 仍是完整返回', async t => {
  const queueItem = {
    id: 'queue-1', todoId: 'td-x', status: 'queued', priority: 5, reason: '续聊指令',
    resume: { prompt: `QUEUE-BODY ${filler(12_000)}`, followUps: [filler(12_000)] }, startNotes: [`QUEUE-BODY ${filler(12_000)}`],
  }
  const merge = { ok: true, outcome: 'merged', baseBranch: 'main', mergeCommitSha: SHA.merge, worktreeRemoved: true, branchDeleted: true }
  const discard = { removed: [], skipped: [], keptBranches: ['kept'], failed: [{ todoId: 'td-x', path: '/worktrees/x', error: `HEAD ${filler(60_000)}` }] }
  const returned = {}
  const ctx = await setup(t, todo => {
    Object.assign(returned, {
      run_build: { queued: false, todo, sessionId: 'worker', runId: 'run-1', configId: 'cfg', baseDrift: DRIFT },
      run_review: { todo, sessionId: 'reviewer', runId: 'run-2', headSha: SHA.head, baseDrift: DRIFT },
      message_todo: { ok: true, message: '已送达', queued: true, todo, queueItem },
      confirm_plan: { ok: true, queued: true, todo, queueItem },
      merge_build: { ok: true, merge, mergedSkills: ['.agents/skills/a'], commitMessage: 'feat(#442)', baseDrift: DRIFT, todo },
      retry_merge: { ok: true, todo },
      cancel_build: { ok: true, todo, discard },
      complete_todo: { ok: true, todo },
    })
    const answer = name => async () => returned[name]
    return {
      startBuild: answer('run_build'), runIndependentReview: answer('run_review'), messageTodo: answer('message_todo'),
      confirmPlan: answer('confirm_plan'), dispatchMerge: answer('merge_build'), retryMerge: answer('retry_merge'),
      cancelBuild: answer('cancel_build'), completeTodo: answer('complete_todo'),
    }
  })
  const { todo } = ctx
  const args = { todo_id: todo.id, message: '继续' }
  const receipts = {}
  for (const name of Object.keys(returned)) {
    receipts[name] = await receiptOf(t, ctx, name, args, { before: returned[name] })
    assert.equal((await ctx.execute(name, args)).data, returned[name], `${name}: data is what the kernel returned`)

    const card = receipts[name].todo
    for (const key of ['id', 'number', 'projectId', 'topicId', 'kind', 'phase', 'agentId', 'branchName', 'baseBranch', 'baseSha', 'mergeCommitSha', 'reviewSha', 'sessionId', 'reworkCount', 'failedCount']) {
      assert.equal(card[key], todo[key], `${name}: ${key}`)
    }
    assert.ok(card.title.length <= 120 && card.progress.length <= 200)
    for (const key of ['spec', 'diffs', 'buildChat', 'question', 'plan', 'acceptance']) assert.ok(!(key in card), `${name} leaves ${key} out`)
    assert.deepEqual([card.specChars, card.buildChatCount], [15_000, 240])
    assert.deepEqual(card.diffStat, todo.diffStat)
    assert.deepEqual(card.agentTodos, { total: 30, completed: 12, inProgress: 1 })
    assert.match(card.omitted, /spec 15000 字.*验收 6 条.*20 个文件.*buildChat 240 条.*timeline 32 条.*get_todo_detail/)
  }

  // What a delivery report is written from.
  for (const name of ['merge_build', 'complete_todo']) {
    const card = receipts[name].todo
    assert.equal(card.mergeCommitSha, SHA.merge)
    const { summary, ...review } = card.review
    assert.deepEqual(review, { present: true, verdict: 'APPROVED', approved: true, reviewSha: SHA.head, reviewerAgentId: 'agent-reviewer', reviewedAt: T0 + 5, summaryChars: 4000 })
    assert.ok(summary.length <= 1000 && todo.review.summary.startsWith(summary.slice(0, -1)))
    const { summary: gateSummary, failures, ...gate } = card.testGate
    assert.deepEqual(gate, { configured: true, executed: true, passed: true, exitCode: 0, durationMs: 81_234, headSha: SHA.head, scope: 'full', failureCount: 9 })
    assert.ok(gateSummary.length <= 500)
    assert.equal(failures.length, 5)
    assert.ok(failures.every(line => line.length <= 200))
    assert.deepEqual(card.deliverable, {
      delivered: true, text: todo.deliverable.text.slice(0, 2000), truncated: true, textChars: 16_000, workspaceDir: '/workspace/adhoc/442',
    })
    assert.deepEqual(card.timeline.map(e => e.at), todo.timeline.slice(-8).map(e => e.at))
    for (const entry of card.timeline) {
      assert.deepEqual(Object.keys(entry), ['at', 'kind', 'event'])
      assert.ok(entry.event.length <= 300)
    }
  }

  // The fields next to the card.
  assert.deepEqual(receipts.merge_build.merge, merge)
  assert.deepEqual([receipts.merge_build.ok, receipts.merge_build.mergedSkills, receipts.merge_build.commitMessage], [true, ['.agents/skills/a'], 'feat(#442)'])
  for (const name of ['run_build', 'run_review', 'merge_build']) {
    const { baseDrift } = receipts[name]
    assert.deepEqual([baseDrift.status, baseDrift.ahead, baseDrift.behind, baseDrift.mergeable, baseDrift.conflictCount, baseDrift.summary], ['diverged', 2, 3, false, 20, DRIFT.summary])
    assert.ok(!('conflictFiles' in baseDrift))
  }
  assert.deepEqual([receipts.run_build.queued, receipts.run_build.sessionId, receipts.run_build.runId], [false, 'worker', 'run-1'])
  assert.deepEqual([receipts.run_review.runId, receipts.run_review.headSha], ['run-2', SHA.head])
  assert.deepEqual([receipts.message_todo.ok, receipts.message_todo.message, receipts.message_todo.queued], [true, '已送达', true])
  for (const name of ['message_todo', 'confirm_plan']) {
    assert.deepEqual(receipts[name].queueItem, { id: 'queue-1', status: 'queued', priority: 5, reason: '续聊指令' })
  }
  assert.deepEqual(receipts.cancel_build.discard.keptBranches, ['kept'])
  assert.match(receipts.cancel_build.discard.failed[0].error, /^HEAD /)
})

test('#442 合入仍在排队时保留 mergePending 与提示；没有门禁、审查记录的卡不会写成通过', async t => {
  let answer
  const ctx = await setup(t, () => ({ dispatchMerge: async () => answer }))
  const base = { ...ctx.todo, review: null, deliverable: null, timeline: [], diffs: [], spec: '', buildChat: [], agentTodos: [] }

  answer = { ok: true, mergePending: true, note: '勿重复调用 merge_build', todo: { ...base, testGate: null } }
  const pending = await receiptOf(t, ctx, 'merge_build', { todo_id: ctx.todo.id })
  assert.deepEqual([pending.ok, pending.mergePending, pending.note], [true, true, '勿重复调用 merge_build'])
  assert.deepEqual(pending.todo.testGate, { configured: true, executed: false, passed: false, exitCode: null })
  assert.deepEqual(pending.todo.review, { present: false })
  assert.equal(pending.todo.deliverable, null)

  // A skipped gate has no rc to report, whatever its record says.
  answer = { ok: true, todo: { ...base, testGate: { executed: false, exitCode: 0, summary: 'Skipped' }, review: { verdict: 'APPROVED', stale: true, summary: 'ok' } } }
  const skipped = await receiptOf(t, ctx, 'merge_build', { todo_id: ctx.todo.id })
  assert.deepEqual([skipped.todo.testGate.executed, skipped.todo.testGate.passed, skipped.todo.testGate.exitCode], [false, false, null])
  assert.deepEqual([skipped.todo.review.verdict, skipped.todo.review.approved, skipped.todo.review.stale], ['APPROVED', false, true])

  // No card at all: a kernel that is shutting down.
  answer = { cancelled: true }
  assert.deepEqual(await receiptOf(t, ctx, 'merge_build', { todo_id: ctx.todo.id }), { cancelled: true })
})

test('#442 message_todo 的五条提示句原样返回', async t => {
  let answer
  const ctx = await setup(t, todo => ({ messageTodo: async () => ({ ok: true, todo, ...answer }) }))
  for (const [flags, sentence] of [
    [{ supersededByCompletion: true }, /^原构建回合已在打断落地前抢先完成/],
    [{ stopUnconfirmed: true, stopError: '超时' }, /^尝试打断当前构建回合但宿主未确认停止（超时）/],
    [{ interrupted: true, queued: true }, /^已打断原构建回合，但当前受并发上限/],
    [{ interrupted: true }, /^已打断当前构建回合，并立即将纠偏指令送达/],
    [{ queuedDuringActiveRun: true, queued: true }, /^该任务卡正在构建中，指令已安全暂存.*interrupt=true/],
  ]) {
    answer = flags
    const { isError, text } = await ctx.call('message_todo', { todo_id: ctx.todo.id, message: '继续' })
    assert.equal(isError, false)
    assert.match(text, sentence)
    assert.ok(text.length < 200)
  }
})

test('#442 真内核：建卡、改卡、取消与话题三件套的返回都在预算内，data 不变', async t => {
  const ctx = await setup(t)
  const { db, topic, todo } = ctx
  const spec = filler(15_000)

  const newCard = { project_id: ctx.project.id, title: '新卡', spec, kind: 'research' }
  const { data: before } = await ctx.execute('create_todo', newCard)
  assert.deepEqual(before.todo, db.getTodo(before.todo.id))
  const made = await receiptOf(t, ctx, 'create_todo', newCard, { before })
  assert.deepEqual([made.todo.title, made.todo.topicId, made.todo.phase, made.todo.specChars], ['新卡', topic.id, 'todo', 15_000])

  const edited = await receiptOf(t, ctx, 'update_todo', { todo_id: todo.id, title: '改名' }, { before: { todo } })
  assert.equal(edited.todo.title, '改名')
  const direct = await ctx.execute('update_todo', { todo_id: todo.id, title: '再改名' })
  assert.deepEqual(direct.data.todo, db.getTodo(todo.id))
  assert.equal(direct.data.todo.diffs.length, 20)

  const cancelled = await receiptOf(t, ctx, 'cancel_build', { todo_id: made.todo.id, discard: true })
  assert.deepEqual(cancelled.discard, { removed: [], skipped: [], keptBranches: [], failed: [] })

  // A topic carries the pending question and what its session already knows; only its brief is of use here.
  const question = { title: '旧问题', why: filler(2000), options: [{ id: 'a', label: 'WAITING-BODY' }] }
  db.updateTopic(topic.id, { waiting: question, knownMemory: { hash: 'KNOWN-BODY' } })
  const brief = { goal: '目'.repeat(300), progress: '进'.repeat(700), next: '下一步' }
  for (const [name, args] of [
    ['update_topic_brief', brief],
    ['rename_topic', { title: '新标题', force: true }],
    ['set_topic_project', { project_id: '' }],
  ]) {
    const before = (await ctx.execute(name, { topic_id: topic.id, ...args })).data
    assert.equal(before.topic.waiting.title, '旧问题', `${name}: data keeps the whole topic`)
    const sent = await receiptOf(t, ctx, name, { topic_id: topic.id, ...args }, { before })
    assert.deepEqual(Object.keys(sent.topic).sort(), ['brief', 'id', 'projectId', 'running', 'title'])
    assert.deepEqual(sent.topic.brief, brief)
    assert.doesNotMatch(JSON.stringify(sent), /WAITING-BODY|KNOWN-BODY/)
    if (name === 'update_topic_brief') assert.deepEqual(sent.oversized.map(o => o.field), ['goal', 'progress'])
    if (name === 'rename_topic') assert.equal(sent.topic.title, '新标题')
    if (name === 'set_topic_project') assert.deepEqual([sent.topic.projectId, sent.changed, sent.project], ['', false, null])
  }
})

test('#442 ask_user 只回卡号与首题摘要，不回题目全文与整张任务卡', async t => {
  const ctx = await setup(t)
  const { db, project, topic, todo } = ctx
  const doc = db.saveDocument({ projectId: project.id, topicId: topic.id, todoId: todo.id, title: '对照说明', kind: 'report', content: 'x' })
  const ask = {
    title: `请拍板${filler(150)}`, why: filler(1500), recommendation: filler(1500), body: filler(8000),
    questions: Array.from({ length: 8 }, (_, q) => ({
      id: `q${q}`, prompt: `第 ${q} 题 ${filler(600)}`,
      options: Array.from({ length: 8 }, (_, o) => ({ id: `q${q}-o${o}`, label: `选项 ${o} ${filler(200)}`, pro: `PRO-BODY ${filler(200)}`, con: `CON-BODY ${filler(200)}` })),
    })),
    evidence: Array.from({ length: 16 }, (_, i) => ({ kind: 'document', documentId: doc.id, label: `图 ${i}`, caption: `CAPTION-BODY ${filler(200)}` })),
  }
  const check = (sent, card) => {
    assert.deepEqual([sent.card.id, sent.card.lifecycleId, sent.card.offerId, sent.card.revision, sent.card.status, sent.card.title],
      [card.id, card.lifecycleId, card.offerId, card.revision, 'open', card.title])
    assert.equal(sent.card.evidence.count, 16)
    assert.deepEqual(sent.card.evidence.labels.slice(0, 2), ['图 0', '图 1'])
    assert.ok(sent.question.prompt.startsWith('第 0 题') && sent.question.prompt.length <= 200)
    assert.equal(sent.question.count, 8)
    assert.deepEqual(sent.question.options.map(o => o.id), card.questions[0].options.map(o => o.id))
    assert.doesNotMatch(JSON.stringify(sent), /PRO-BODY|CON-BODY|CAPTION-BODY|第 1 题/)
  }

  const byChief = await receiptOf(t, ctx, 'ask_user', { topic_id: topic.id, ...ask }, { max: ASK_USER_MAX })
  check(byChief, db.getCard(byChief.card.id))
  assert.deepEqual(byChief.topic, { id: topic.id, title: '回执', projectId: project.id, running: false })
  const again = await ctx.execute('ask_user', { topic_id: topic.id, ...ask })
  assert.equal(again.data.topic.waiting.questions.length, 8, 'data keeps the whole question')
  t.diagnostic(`ask_user (topic): ${JSON.stringify(again.data, null, 2).length} -> ${again.content.length} characters`)

  db.updateTodo(todo.id, { phase: 'building' })
  const byWorker = await receiptOf(t, ctx, 'ask_user', { todo_id: todo.id, ...ask }, { max: ASK_USER_MAX, sessionId: 'worker' })
  check(byWorker, db.getCard(byWorker.card.id))
  assert.deepEqual([byWorker.ok, byWorker.todoId, byWorker.topicId, byWorker.phase], [true, todo.id, topic.id, 'confirm'])
  const direct = await ctx.execute('ask_user', { todo_id: todo.id, ...ask }, 'worker')
  assert.deepEqual([direct.data.todo.diffs.length, direct.data.card.questions.length], [20, 8])
  t.diagnostic(`ask_user (card): ${JSON.stringify(direct.data, null, 2).length} -> ${direct.content.length} characters`)

  // Another tool on the waiting card says a question is open without repeating it.
  const waiting = await receiptOf(t, ctx, 'update_todo', { todo_id: todo.id, title: '仍在等待' })
  assert.deepEqual([waiting.todo.question.pending, waiting.todo.question.answered], [true, false])
  assert.ok(waiting.todo.question.title.length <= 100)
})

test('#442 错误文本首尾保留、总长不超过 4000 字符；短错误原样返回', async t => {
  let message
  const ctx = await setup(t, () => ({ startBuild: async () => { throw new Error(message) } }))
  const fails = async text => {
    message = text
    const res = await ctx.call('run_build', { todo_id: ctx.todo.id })
    assert.equal(res.isError, true)
    return res.text
  }
  const hook = `git worktree add 失败：HEAD-MARK\n${'hook: checking files ...\n'.repeat(8800)}fatal: TAIL-MARK`
  assert.ok(hook.length > 210_000)
  const cut = await fails(hook)
  assert.ok(cut.length <= ERROR_MAX, `${cut.length} characters`)
  assert.ok(cut.startsWith('git worktree add 失败：HEAD-MARK\n'))
  assert.ok(cut.endsWith('fatal: TAIL-MARK'))
  const [, omitted] = cut.match(/…\[中间省略 (\d+) 字符/)
  assert.equal(cut.replace(/\n…\[中间省略[^\]]*\]…\n/, '').length + Number(omitted), hook.length, 'the note gives the real number')

  assert.equal(await fails('Todo not found'), 'Todo not found')
  assert.equal(await fails('x'.repeat(ERROR_MAX)), 'x'.repeat(ERROR_MAX))
  assert.ok((await fails('x'.repeat(ERROR_MAX + 1))).length <= ERROR_MAX)
  // Never half an emoji at either edge of the cut.
  for (const emojis of [`x${'😀'.repeat(5000)}`, `${'😀'.repeat(5000)}x`]) assert.ok((await fails(emojis)).isWellFormed())
})

test('#442 默认返回是紧凑 JSON，解析后与 data 相等', async t => {
  const ctx = await setup(t)
  for (const [name, args] of [['list_projects', {}], ['get_todo_detail', { todo_id: ctx.todo.id, include: ['all'] }]]) {
    const { data, content } = await ctx.execute(name, args)
    assert.doesNotMatch(content, /\n {2}/)
    assert.deepEqual(JSON.parse(content), JSON.parse(JSON.stringify(data)))
    assert.equal(content.length, JSON.stringify(data).length)
  }
})
