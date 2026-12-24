// @tier integration @area todos
// #53 并发准入：确认方案 / 答复 / 返工 / 续聊 / 审查后自动返工五条续跑路径都受 maxConcurrentBuilds 约束。
// 满额时入 todo_queue（带入队理由 + 时间线说明），本次指令随队列行保留；名额释放后由 drainTodoQueue 带原指令拉起。
// 修复前的实现里这五条路径直接 activeBuilds.set，max=1 时 activeBuilds 会涨到 6，第一条断言即红。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildAgentTodosPromptBlock, createCoreEngine } from '../src/core/index.mjs'
import { todoCardStub } from '../src/core/diff-budget.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

// Deterministic in-memory runtime: records every prompt it is asked to run; a run only ends when the test says so.
function createFakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  const ensure = (id, agent = 'hermes') => {
    if (!sessions.has(id)) sessions.set(id, { id, agent, running: false, messages: [] })
    return sessions.get(id)
  }
  return {
    runs,
    ensure,
    createSession({ agent = 'hermes' } = {}) {
      seq += 1
      const id = `sess-new-${seq}`
      ensure(id, agent)
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      const s = ensure(sessionId)
      s.running = true
      seq += 1
      const run = { sessionId, prompt: String(prompt), run_id: `run-${seq}` }
      runs.push(run)
      return { run_id: run.run_id }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    finish(id) { const s = sessions.get(id); if (s) s.running = false },
    setReply(id, text) { ensure(id).messages = [{ role: 'user', content: 'q' }, { role: 'assistant', content: text }] },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

function setup(emitEvent) {
  const root = makeTempRoot('ic-k53-')
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    emitEvent,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
  })
  engine.db.updateSettings({ maxConcurrentBuilds: 1 })
  return { root, runtime, engine, db: engine.db, o: engine.orchestrator }
}

test('#120 askUser 后续跑、答复、取消、关闭和删除同步刷新待拍板', async t => {
  for (const action of ['messageTodo', 'answerQuestion', 'confirmPlan', 'startBuild', 'cancelBuild', 'closeTodo', 'deleteTodoSafely']) {
    await t.test(action, async t => {
      const ctx = setup()
      const { engine, db, o, root } = ctx
      t.after(() => { engine.dispose(); rmSync(root, { recursive: true, force: true }) })
      const { project } = await engine.dispatchRpc('add-project', { name: 'demo', ownerAgentId: 'agent-builder' })
      const { id: todoId } = await parkedCard({ ...ctx, project }, {
        title: '星图', phase: 'building', sessionId: 'sess-demo',
      })
      const snapshot = async expected => {
        const state = await engine.dispatchRpc('get-state', {})
        const card = state.todos.find(row => row.id === todoId)
        assert.equal(card?.hasQuestion ?? false, expected)
        return card?.phase
      }
      await snapshot(false)
      const { card } = await o.askUser({ todoId, title: '继续？', options: ['继续'] })
      assert.equal(await snapshot(true), 'confirm')
      await o[action]({ todoId, note: '继续', optionId: 'opt-1', offerId: card.offerId, closeCardIds: [card.id] }) // #346 a person names the card they give up
      const phase = await snapshot(false)
      const todo = db.getTodo(todoId)
      if (action === 'deleteTodoSafely') return assert.ok(!todo && !phase)
      assert.equal(phase, ({ cancelBuild: 'todo', closeTodo: 'closed' })[action] || 'building')
      if (action === 'answerQuestion') {
        assert.ok(todo.question.answeredAt)
        assert.equal(todo.question.answeredOptionId, 'opt-1')
      } else assert.equal(todo.question, null)
      const row = db.db.prepare('SELECT question_json FROM todos WHERE id = ?').get(todoId)
      assert.deepEqual(JSON.parse(row.question_json), todo.question)
    })
  }
})

test('#120 历史 building / done 问题不进审批箱，重新确认方案不复活，completeTodo 清理旧问题', async t => {
  const { engine, db, o, root } = setup()
  const sql = db.db
  t.after(() => { engine.dispose(); rmSync(root, { recursive: true, force: true }) })
  const project = db.createProject({ name: 'demo', autoDispatch: false })
  const question = { title: '旧问题', answeredAt: 0 }
  for (const phase of ['building', 'done', 'review']) {
    const { id } = db.createTodo({ projectId: project.id, title: phase, kind: 'research', phase })
    sql.prepare('UPDATE todos SET question_json = ? WHERE id = ?').run(JSON.stringify(question), id)
    assert.equal(todoCardStub({ phase, question }).hasQuestion, false)
    const state = await engine.dispatchRpc('get-state', {})
    assert.equal(state.todos.find(card => card.id === id).hasQuestion, false)
    if (phase === 'building') assert.equal(db.updateTodo(id, { phase: 'confirm' }).question, null)
    if (phase === 'review') {
      await o.completeTodo({ todoId: id })
      assert.equal(db.getTodo(id).phase, 'done')
      assert.equal(sql.prepare('SELECT question_json FROM todos WHERE id = ?').get(id).question_json, null)
    }
  }
})

async function assertQuestionClosed({ engine, db }, id, phase) {
  const row = db.db.prepare('SELECT phase, question_json FROM todos WHERE id = ?').get(id)
  assert.deepEqual([row.phase, row.question_json], [phase, null])
  const state = await engine.dispatchRpc('get-state', {})
  assert.equal(state.todos.find(card => card.id === id).hasQuestion, false)
}

async function chiefResume(engine, id) {
  const res = await engine.tools.get('message_todo').execute({ todo_id: id, message: '继续观测' })
  assert.equal(res.ok, true, res.content)
  return res.data
}

test('#120 R1 无会话确认方案、答复后重新确认及关闭重开不带入上轮决定', async t => {
  const ctx = setup()
  const { db, o, root, engine } = ctx
  t.after(() => { engine.dispose(); rmSync(root, { recursive: true, force: true }) })
  const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
  const { id } = db.createTodo({ projectId: project.id, title: '观测', kind: 'research' })
  const ask = title => o.askUser({ todoId: id, title, options: ['继续'] })
  await ask('第一轮')
  await o.confirmPlan({ todoId: id })
  await assertQuestionClosed(ctx, id, 'building')
  await ask('第二轮')
  await o.answerQuestion({ todoId: id, optionId: 'opt-1', offerId: db.getTodo(id).question.offerId })
  const answered = db.getTodo(id).question
  assert.ok(answered.answeredAt)
  db.updateTodo(id, { phase: 'confirm', plan: { text: '新方案' } })
  await assertQuestionClosed(ctx, id, 'confirm')
  db.updateTodo(id, { question: answered })
  await assertQuestionClosed(ctx, id, 'confirm')
  await ask('第三轮')
  assert.equal(db.getTodo(id).question.title, '第三轮')
  await o.answerQuestion({ todoId: id, note: '决定', offerId: db.getTodo(id).question.offerId })
  await o.closeTodo({ todoId: id })
  await o.reopenTodo({ todoId: id })
  await assertQuestionClosed(ctx, id, 'todo')
  await ask('第四轮')
  assert.equal(db.getTodo(id).question.title, '第四轮')
  assert.equal(todoCardStub(db.getTodo(id)).hasQuestion, true)
})

for (const mode of ['startBuild', 'queued start', 'resume', 'existing resume', 'no session']) {
  test(`#120 R1 满额时 ${mode} 在排队写入中关闭问题，释放后只派发一次`, async () => {
    await withSlotTaken('星图', async ctx => {
      const { engine, db, o, runtime, project, holder } = ctx
      const { id } = await parkedCard(ctx, { title: '观测', phase: 'todo', sessionId: 'sess-sky' })
      if (mode === 'queued start' || mode === 'no session') db.updateTodo(id, { sessionId: '' })
      await o.askUser({ todoId: id, title: '继续？' })
      if (mode === 'queued start') db.enqueueTodoBuild({ todoId: id, projectId: project.id, withPlan: true })
      if (mode === 'existing resume') db.upsertTodoQueueResume({ todoId: id, projectId: project.id, resume: { prompt: '原要求', keepPhase: true } })
      const result = mode === 'startBuild' ? await o.startBuild({ todoId: id }) : await chiefResume(engine, id)
      assert.equal(result.queued, true)
      await assertQuestionClosed(ctx, id, 'queued')
      await releaseSlot(engine, db, runtime, holder.id)
      await assertQuestionClosed(ctx, id, 'building')
      assert.equal(runtime.runs.length, 2)
      if (mode !== 'startBuild') assert.equal(runtime.runs.at(-1).prompt.split('继续观测').length, 2)
      if (mode === 'existing resume') assert.match(runtime.runs.at(-1).prompt, /原要求/)
      if (mode === 'queued start') assert.match(runtime.runs.at(-1).prompt, /输出实施方案/)
    })
  })
}

test('#120 R1 准备中 message_todo 在首轮启动前消除待答复，不重复启动', async t => {
  const ctx = setup()
  const { engine, db, o, runtime, root } = ctx
  t.after(() => { engine.dispose(); rmSync(root, { recursive: true, force: true }) })
  const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
  const { id } = db.createTodo({ projectId: project.id, title: '观测', kind: 'research' })
  await o.askUser({ todoId: id, title: '继续？' })
  const launching = o.startBuild({ todoId: id })
  assert.equal(db.getTodoQueueItem(id).status, 'preparing')
  const note = o.messageTodo({ todoId: id, note: '继续观测', caller: 'chief' })
  const before = db.db.prepare('SELECT phase, question_json FROM todos WHERE id = ?').get(id)
  await Promise.all([launching, note])
  assert.deepEqual([before.phase, before.question_json], ['queued', null])
  await assertQuestionClosed(ctx, id, 'building')
  assert.equal(runtime.runs.length, 1)
  assert.match(runtime.runs[0].prompt, /继续观测/)
})

test('#120 R1 收尾仍忙时答复新问题，立刻排队，上一轮退出后仅续跑一次', async t => {
  let reply, asked, pending
  const ctx = setup((type, data) => {
    if (type !== 'core.todo.plan.ready') return
    const todoId = data.todo.id
    asked = ctx.o.askUser({ todoId, title: '方案还需修改？' })
    reply = ctx.o.messageTodo({ todoId, note: '继续观测', caller: 'chief' })
    pending = assertQuestionClosed(ctx, todoId, 'queued')
  })
  const { engine, db, o, runtime, root } = ctx
  t.after(() => { engine.dispose(); rmSync(root, { recursive: true, force: true }) })
  const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
  const { id } = db.createTodo({ projectId: project.id, title: '观测', kind: 'research' })
  const { sessionId, runId } = await o.startBuild({ todoId: id, withPlan: true })
  runtime.setReply(sessionId, '方案正文')
  runtime.finish(sessionId)
  await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId, runId } })
  assert.ok(asked && reply && pending)
  await Promise.all([asked, reply, pending])
  await assertQuestionClosed(ctx, id, 'building')
  assert.equal(runtime.runs.length, 2)
  assert.equal(runtime.runs[1].prompt, `继续观测\n\n${buildAgentTodosPromptBlock([])}`)
})

test('#120 R1 旧会话仍运行时拒绝覆盖，确认停止后 MCP 续跑清空原始问题', async t => {
  const ctx = setup()
  const { engine, db, o, runtime, root } = ctx
  t.after(() => { engine.dispose(); rmSync(root, { recursive: true, force: true }) })
  const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
  const { id } = db.createTodo({ projectId: project.id, title: '观测', kind: 'research' })
  const { sessionId } = await o.startBuild({ todoId: id })
  await o.askUser({ todoId: id, title: '继续？' })
  await assert.rejects(o.messageTodo({ todoId: id, note: '继续观测' }), /停止/)
  assert.equal(db.getTodo(id).question.answeredAt, 0)
  assert.equal(runtime.runs.length, 1)
  runtime.finish(sessionId)
  await chiefResume(engine, id)
  await assertQuestionClosed(ctx, id, 'building')
  assert.equal(runtime.runs.length, 2)
  assert.equal(runtime.runs[1].sessionId, sessionId)
})

const activeCount = async o => (await o.getDiagnostics()).activeBuilds
const lastRunFor = (runtime, sessionId) => [...runtime.runs].reverse().find(r => r.sessionId === sessionId)
const queueRow = (db, todoId) => db.listTodoQueue().find(q => q.todoId === todoId)

// A card parked in `phase` with a live build session, as the earlier rounds of a real build leave it.
async function parkedCard(ctx, { title, phase, sessionId, extra = {} }) {
  const { project } = ctx
  const { todo } = await ctx.o.createTodo({ projectId: project.id, title, kind: 'research', spec: title })
  ctx.runtime.ensure(sessionId)
  return ctx.db.updateTodo(todo.id, { phase, sessionId, agentId: 'agent-builder', ...extra })
}

test('#53 five resume paths respect maxConcurrentBuilds=1: queue with reason + timeline, keep the instruction, replay it when a slot frees', async () => {
  const ctx = setup()
  const { root, runtime, engine, db, o } = ctx
  try {
    const { project } = await engine.dispatchRpc('add-project', { name: 'k53', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    ctx.project = project

    // Card A occupies the only slot.
    const { todo: a } = await o.createTodo({ projectId: project.id, title: 'A running', kind: 'research', spec: 'run' })
    const startA = await o.startBuild({ todoId: a.id })
    assert.equal(startA.queued, false)
    assert.equal(await activeCount(o), 1)

    // startBuild itself still queues when full (unchanged behaviour).
    const { todo: s } = await o.createTodo({ projectId: project.id, title: 'S fresh start', kind: 'research', spec: 'start' })
    const startS = await o.startBuild({ todoId: s.id })
    assert.equal(startS.queued, true)
    assert.equal(db.getTodo(s.id).phase, 'queued')

    const b = await parkedCard(ctx, { title: 'B confirm', phase: 'confirm', sessionId: 'sess-b', extra: { plan: { text: 'plan', proposedAt: Date.now() } } })
    const c = await parkedCard(ctx, { title: 'C question', phase: 'review', sessionId: 'sess-c' })
    const { card: asking } = await o.askUser({ todoId: c.id, title: 'pick', options: [{ id: 'opt1', label: 'one' }] })
    const d = await parkedCard(ctx, { title: 'D review', phase: 'review', sessionId: 'sess-d' })
    const e = await parkedCard(ctx, { title: 'E chat', phase: 'review', sessionId: 'sess-e' })
    const f = await parkedCard(ctx, { title: 'F auto rework', phase: 'review', sessionId: 'sess-f' })

    const runsBefore = runtime.runs.length
    await o.confirmPlan({ todoId: b.id, note: 'NOTE-B 按方案二做' })
    await o.answerQuestion({ todoId: c.id, optionId: 'opt1', note: 'ANS-C 选一', offerId: asking.offerId })
    await o.requestChanges({ todoId: d.id, note: 'REWORK-D 改掉边界' })
    await o.messageTodo({ todoId: e.id, note: 'CHAT-E 第一句' })
    await o.messageTodo({ todoId: e.id, note: 'CHAT-E2 后来补充' })

    // Option A: independent review CHANGES_REQUESTED parks visibly in `review` (Chief then dispatches requestChanges which respects maxConcurrentBuilds=1).
    const rev = await o.runIndependentReview({ todoId: f.id })
    runtime.setReply(rev.sessionId, '边界没处理 REVIEW-F\nVERDICT: CHANGES_REQUESTED')
    runtime.finish(rev.sessionId)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: rev.sessionId, runId: rev.runId } })
    assert.equal(db.getTodo(f.id).phase, 'review', 'CHANGES_REQUESTED parks visibly in review before Chief dispatches rework')
    await o.requestChanges({ todoId: f.id, note: '按审查意见处理 REVIEW-F', caller: 'chief' })

    // 1. The cap holds on every path: only A is running, no resume prompt reached the runtime.
    assert.equal(await activeCount(o), 1, 'activeBuilds must stay within maxConcurrentBuilds=1')
    const resumedPrompts = runtime.runs.slice(runsBefore).filter(r => r.sessionId !== rev.sessionId)
    assert.deepEqual(resumedPrompts.map(r => r.sessionId), [], 'no resume path may start a run while the slot is taken')

    // 2. Each card is queued with a readable reason and a timeline line saying so.
    const expectReason = { [b.id]: '确认方案', [c.id]: '答复决策', [d.id]: '要求返工', [e.id]: '续聊指令', [f.id]: '要求返工' }
    for (const [todoId, reason] of Object.entries(expectReason)) {
      const t = db.getTodo(todoId)
      assert.equal(t.phase, 'queued', `${t.title} is queued`)
      const row = queueRow(db, todoId)
      assert.ok(row, `${t.title} has a todo_queue row`)
      assert.ok(row.reason.includes(reason), `${t.title} queue reason "${row.reason}" names ${reason}`)
      const line = (t.timeline || []).map(x => x.event).find(ev => ev.includes('并发已满'))
      assert.ok(line && line.includes(reason), `${t.title} timeline explains the queueing: ${line}`)
    }

    // 3. Ordering: resumes of in-flight cards rank ahead of the fresh start; FIFO among themselves.
    const order = db.listTodoQueue().map(q => q.todoId)
    assert.deepEqual(order, [b.id, c.id, d.id, e.id, f.id, s.id])

    // 4. Release: A ends -> the queue drains one at a time, each card resumes in its own session with its own instruction.
    const expectPrompt = {
      [b.id]: ['sess-b', ['NOTE-B 按方案二做']],
      [c.id]: ['sess-c', ['ANS-C 选一', 'opt1']],
      [d.id]: ['sess-d', ['REWORK-D 改掉边界']],
      [e.id]: ['sess-e', ['CHAT-E 第一句', 'CHAT-E2 后来补充']],
      [f.id]: ['sess-f', ['REVIEW-F']],
    }
    let current = { id: a.id, sessionId: db.getTodo(a.id).sessionId, runId: startA.runId }
    for (const todoId of order.slice(0, 5)) {
      runtime.finish(current.sessionId)
      await engine.handleRuntimeEvent({ type: 'run.failed', data: { sessionId: current.sessionId, runId: current.runId, error: 'finished for test' } })
      const [sid, needles] = expectPrompt[todoId]
      const t = db.getTodo(todoId)
      assert.equal(t.phase, 'building', `${t.title} is pulled from the queue`)
      assert.equal(queueRow(db, todoId), undefined, `${t.title} left the queue`)
      assert.equal(await activeCount(o), 1, 'still never more than one running')
      const run = lastRunFor(runtime, sid)
      assert.ok(run, `${t.title} ran in its own session ${sid}`)
      for (const n of needles) assert.ok(run.prompt.includes(n), `${t.title} replayed prompt carries "${n}":\n${run.prompt}`)
      current = { id: todoId, sessionId: sid, runId: run.run_id }
    }
    // Finally the fresh start gets its turn through the unchanged startBuild path.
    runtime.finish(current.sessionId)
    await engine.handleRuntimeEvent({ type: 'run.failed', data: { sessionId: current.sessionId, runId: current.runId, error: 'finished for test' } })
    assert.equal(db.getTodo(s.id).phase, 'building')
    assert.equal(db.listTodoQueue().length, 0)
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#53 a running card queues default follow-ups without clobbering active run, and interrupt=true continues in place; free slots admit immediately', async () => {
  const ctx = setup()
  const { root, runtime, engine, db, o } = ctx
  try {
    const { project } = await engine.dispatchRpc('add-project', { name: 'k53b', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    ctx.project = project
    const { todo: a } = await o.createTodo({ projectId: project.id, title: 'A', kind: 'research', spec: 'run' })
    await o.startBuild({ todoId: a.id })
    const sid = db.getTodo(a.id).sessionId
    const qRes = await o.messageTodo({ todoId: a.id, note: 'same card follow-up' })
    assert.equal(await activeCount(o), 1)
    assert.equal(qRes.queued, true, 'default messageTodo on a running card parks in todo_queue instead of clobbering activeBuilds.runId')
    assert.ok(queueRow(db, a.id)?.resume?.queuedDuringDispatchId, 'mid-run follow-up tagged with active dispatchId')

    // Explicit interrupt=true stops the in-flight run and redirects immediately in the same single slot.
    const intRes = await o.messageTodo({ todoId: a.id, note: 'urgent steer now', interrupt: true })
    assert.equal(intRes.interrupted, true)
    assert.equal(await activeCount(o), 1)
    assert.equal(queueRow(db, a.id), undefined, 'stale mid-run queue cleared when interrupt=true takes over')
    assert.ok(lastRunFor(runtime, sid).prompt.includes('urgent steer now'))

    db.updateSettings({ maxConcurrentBuilds: 2 })
    const d = await parkedCard(ctx, { title: 'D', phase: 'review', sessionId: 'sess-d2' })
    await o.requestChanges({ todoId: d.id, note: 'go now' })
    assert.equal(db.getTodo(d.id).phase, 'building')
    assert.equal(await activeCount(o), 2)
    assert.ok(lastRunFor(runtime, 'sess-d2').prompt.includes('go now'))
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#53 a chat message for a card whose fresh start is queued rides along with that startBuild (not dropped, not converted)', async () => {
  const ctx = setup()
  const { root, runtime, engine, db, o } = ctx
  try {
    const { project } = await engine.dispatchRpc('add-project', { name: 'k53d', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    ctx.project = project
    const { todo: a } = await o.createTodo({ projectId: project.id, title: 'A', kind: 'research', spec: 'run' })
    const startA = await o.startBuild({ todoId: a.id })
    const r = await parkedCard(ctx, { title: 'R retry', phase: 'failed', sessionId: 'sess-r' })
    assert.equal((await o.startBuild({ todoId: r.id })).queued, true)
    await o.messageTodo({ todoId: r.id, note: 'LATE-NOTE 排队时补一句' })
    const row = queueRow(db, r.id)
    // r2: start rows keep resume_json empty; the instruction is stored on the row's start notes instead.
    assert.equal(row.resume, null, 'still a startBuild row')
    assert.deepEqual(row.startNotes, ['LATE-NOTE 排队时补一句'])
    assert.equal(await activeCount(o), 1)

    runtime.finish(db.getTodo(a.id).sessionId)
    await engine.handleRuntimeEvent({ type: 'run.failed', data: { sessionId: db.getTodo(a.id).sessionId, runId: startA.runId, error: 'done' } })
    assert.equal(db.getTodo(r.id).phase, 'building')
    const run = lastRunFor(runtime, db.getTodo(r.id).sessionId)
    assert.ok(run.prompt.includes('LATE-NOTE 排队时补一句'), 'worker prompt carries the queued message')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#53 a new instruction for a card with a queued one never skips it, even when a slot is free', async () => {
  const ctx = setup()
  const { root, runtime, engine, db, o } = ctx
  try {
    const { project } = await engine.dispatchRpc('add-project', { name: 'k53e', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    ctx.project = project
    const { todo: a } = await o.createTodo({ projectId: project.id, title: 'A', kind: 'research', spec: 'run' })
    await o.startBuild({ todoId: a.id })
    const d = await parkedCard(ctx, { title: 'D', phase: 'review', sessionId: 'sess-d5' })
    await o.requestChanges({ todoId: d.id, note: 'FIRST-REWORK' })
    assert.equal(db.getTodo(d.id).phase, 'queued')
    db.updateSettings({ maxConcurrentBuilds: 2 }) // a slot frees without any drain having run
    const res = await o.messageTodo({ todoId: d.id, note: 'SECOND-CHAT' })
    assert.equal(res.queued, false)
    assert.equal(db.getTodo(d.id).phase, 'building')
    assert.equal(queueRow(db, d.id), undefined)
    const runs = runtime.runs.filter(r => r.sessionId === 'sess-d5')
    assert.equal(runs.length, 1, 'one run carrying both instructions')
    assert.ok(runs[0].prompt.includes('FIRST-REWORK') && runs[0].prompt.includes('SECOND-CHAT'), runs[0].prompt)
    assert.ok(runs[0].prompt.indexOf('FIRST-REWORK') < runs[0].prompt.indexOf('SECOND-CHAT'), 'in the order the user said them')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#53 queued instructions survive a kernel restart (stored on the queue row, not in memory)', async () => {
  const ctx = setup()
  const { root, runtime, engine, db, o } = ctx
  let engine2 = null
  try {
    const { project } = await engine.dispatchRpc('add-project', { name: 'k53c', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    ctx.project = project
    const { todo: a } = await o.createTodo({ projectId: project.id, title: 'A', kind: 'research', spec: 'run' })
    await o.startBuild({ todoId: a.id })
    const d = await parkedCard(ctx, { title: 'D', phase: 'review', sessionId: 'sess-d3' })
    await o.requestChanges({ todoId: d.id, note: 'PERSISTED-REWORK' })
    assert.equal(db.getTodo(d.id).phase, 'queued')
    engine.dispose()

    engine2 = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet })
    const row = queueRow(engine2.db, d.id)
    assert.ok(row && row.resume && row.resume.prompt.includes('PERSISTED-REWORK'), 'instruction is on the persisted queue row')
    await engine2.orchestrator.drainTodoQueue()
    assert.equal(engine2.db.getTodo(d.id).phase, 'building')
    assert.ok(lastRunFor(runtime, 'sess-d3').prompt.includes('PERSISTED-REWORK'))
  } finally {
    if (engine2) engine2.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- #53 round 2: one queue row = one meaning (resume_json set = resume row, empty = start row) ----

const sleep = ms => new Promise(r => setTimeout(r, ms))
// A startBuild run sends the full worker prompt (it always carries this round's memory token); a resume sends only the instruction.
const isResumePrompt = p => !p.includes('本轮记忆令牌')

// Ends whatever holds the only slot so the queue drains exactly one card.
async function releaseSlot(engine, db, runtime, todoId) {
  const t = db.getTodo(todoId)
  const run = lastRunFor(runtime, t.sessionId)
  runtime.finish(t.sessionId)
  await engine.handleRuntimeEvent({ type: 'run.failed', data: { sessionId: t.sessionId, runId: run.run_id, error: 'finished for test' } })
}

async function withSlotTaken(name, fn) {
  const ctx = setup()
  const { root, engine, o } = ctx
  try {
    const { project } = await engine.dispatchRpc('add-project', { name, defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    ctx.project = project
    const { todo: a } = await o.createTodo({ projectId: project.id, title: 'A holder', kind: 'research', spec: 'run' })
    await o.startBuild({ todoId: a.id })
    ctx.holder = a
    await fn(ctx)
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

test('#53 r2 bug1: retry_fresh on a card with a queued resume really starts a NEW session and never replays the old resume text', async () => {
  await withSlotTaken('k53-r2-fresh', async ({ engine, db, o, runtime, holder, ...ctx }) => {
    const d = await parkedCard({ engine, db, o, runtime, ...ctx }, { title: 'D', phase: 'review', sessionId: 'sess-old-d' })
    await o.requestChanges({ todoId: d.id, note: 'OLD-RESUME-TEXT' })
    assert.ok(queueRow(db, d.id).resume, 'resume row queued first')
    await engine.dispatchRpc('todo-action', { todoId: d.id, action: 'retry_fresh' })
    const row = queueRow(db, d.id)
    assert.equal(row.resume, null, 'enqueueTodoBuild turned the row into a start row (resume cleared)')
    assert.equal(row.fresh, true)
    assert.equal(row.priority, 0)
    const superseded = db.getTodo(d.id).timeline.map(x => x.event).find(ev => ev.includes('被本次启动取代'))
    assert.ok(superseded && superseded.includes('OLD-RESUME-TEXT'), `dropped resume text is recorded, not silently lost: ${superseded}`)

    await releaseSlot(engine, db, runtime, holder.id)
    const t = db.getTodo(d.id)
    assert.equal(t.phase, 'building')
    assert.notEqual(t.sessionId, 'sess-old-d', 'fresh start opened a new session')
    const run = lastRunFor(runtime, t.sessionId)
    assert.ok(run, 'the run went to the new session')
    assert.equal(runtime.runs.some(r => r.sessionId === 'sess-old-d'), false, 'nothing ran in the old session')
    assert.equal(run.prompt.includes('OLD-RESUME-TEXT'), false, 'old resume text is not the prompt')
  })
})

test('#53 r2 bug1: start_build(withPlan) on a card with a queued resume runs in plan mode, not as a resume', async () => {
  await withSlotTaken('k53-r2-plan', async ({ engine, db, o, runtime, holder, ...ctx }) => {
    const d = await parkedCard({ engine, db, o, runtime, ...ctx }, { title: 'D', phase: 'review', sessionId: 'sess-plan-d' })
    await o.requestChanges({ todoId: d.id, note: 'OLD-RESUME-PLAN' })
    await engine.dispatchRpc('todo-action', { todoId: d.id, action: 'start_build', withPlan: true })
    assert.equal(queueRow(db, d.id).withPlan, true)
    assert.equal(queueRow(db, d.id).resume, null)

    await releaseSlot(engine, db, runtime, holder.id)
    const t = db.getTodo(d.id)
    const run = lastRunFor(runtime, t.sessionId)
    assert.ok(run.prompt.includes('输出实施方案'), `plan-mode worker prompt:\n${run.prompt.slice(0, 200)}`)
    assert.equal(run.prompt.includes('OLD-RESUME-PLAN'), false)
    runtime.setReply(t.sessionId, '方案：一、二、三')
    runtime.finish(t.sessionId)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: t.sessionId, runId: run.run_id } })
    assert.equal(db.getTodo(d.id).phase, 'confirm', 'withPlan took effect: the run ended as a plan waiting for confirmation')
  })
})

test('#53 r2 order: resumes before starts, FIFO within a level; every row runs the way it was queued', async () => {
  await withSlotTaken('k53-r2-order', async ({ engine, db, o, runtime, holder, ...ctx }) => {
    const c = { engine, db, o, runtime, ...ctx }
    const { todo: s } = await o.createTodo({ projectId: ctx.project.id, title: 'S start', kind: 'research', spec: 's' })
    await o.startBuild({ todoId: s.id })
    await sleep(5)
    const r1 = await parkedCard(c, { title: 'R1 resume', phase: 'review', sessionId: 'sess-r1' })
    await o.requestChanges({ todoId: r1.id, note: 'R1-NOTE' })
    await sleep(5)
    const r2 = await parkedCard(c, { title: 'R2 resume', phase: 'review', sessionId: 'sess-r2' })
    await o.messageTodo({ todoId: r2.id, note: 'R2-NOTE' })
    await sleep(5)
    // X was a resume, then the user restarted it: it is a start row now and must queue as one.
    const x = await parkedCard(c, { title: 'X restarted', phase: 'review', sessionId: 'sess-x' })
    await o.requestChanges({ todoId: x.id, note: 'X-OLD' })
    await sleep(5)
    await engine.dispatchRpc('todo-action', { todoId: x.id, action: 'start_build' })

    const queued = db.listTodoQueue().map(q => `${db.getTodo(q.todoId).title}|p${q.priority}|${q.resume ? 'resume' : 'start'}`)
    const actual = []
    let holderId = holder.id
    for (let i = 0; i < 4; i += 1) {
      const before = runtime.runs.length
      await releaseSlot(engine, db, runtime, holderId)
      const run = runtime.runs[before]
      const t = db.getTodo([s, r1, r2, x].find(k => db.getTodo(k.id).sessionId === run.sessionId).id)
      actual.push(`${t.title}:${isResumePrompt(run.prompt) ? 'resume' : 'start'}`)
      holderId = t.id
    }
    console.log(`# k53-order queue=${JSON.stringify(queued)}`)
    console.log(`# k53-order drained=${JSON.stringify(actual)}`)
    assert.deepEqual(actual, ['R1 resume:resume', 'R2 resume:resume', 'S start:start', 'X restarted:start'])
  })
})

test('#53 r2 bug2: a queued resume whose session is gone runs in a new session with the instruction; the card is not failed', async () => {
  await withSlotTaken('k53-r2-nosess', async ({ engine, db, o, runtime, holder, ...ctx }) => {
    const c = { engine, db, o, runtime, ...ctx }
    const g = await parkedCard(c, { title: 'G empty session', phase: 'review', sessionId: 'sess-g' })
    await o.requestChanges({ todoId: g.id, note: 'NOTE-G-KEEP' })
    db.updateTodo(g.id, { sessionId: '' })
    // h: the session id is still on the card but the runtime no longer knows it (e.g. session table cleared).
    const h = await parkedCard(c, { title: 'H ghost session', phase: 'review', sessionId: 'sess-h' })
    await o.messageTodo({ todoId: h.id, note: 'NOTE-H-KEEP' })
    db.updateTodo(h.id, { sessionId: 'sess-ghost-unknown' })

    let holderId = holder.id
    for (const [card, needle] of [[g, 'NOTE-G-KEEP'], [h, 'NOTE-H-KEEP']]) {
      await releaseSlot(engine, db, runtime, holderId)
      const t = db.getTodo(card.id)
      assert.notEqual(t.phase, 'failed', `${t.title}: not failed (${t.lastError})`)
      assert.equal(t.phase, 'building')
      assert.ok(t.sessionId && t.sessionId !== 'sess-ghost-unknown')
      const run = lastRunFor(runtime, t.sessionId)
      assert.ok(run && run.prompt.includes(needle), `${t.title}: instruction carried into the new session`)
      assert.ok(t.timeline.some(x => x.event.includes('原会话已不在，改用新会话执行排队指令')), `${t.title}: timeline explains`)
      holderId = t.id
    }
  })
})

test('#53 r2 invariants: a start row is never overwritten by a resume write; a contradictory row runs as a fresh start', async () => {
  await withSlotTaken('k53-r2-inv', async ({ engine, db, o, runtime, holder, ...ctx }) => {
    const c = { engine, db, o, runtime, ...ctx }
    const s = await parkedCard(c, { title: 'S fresh retry', phase: 'failed', sessionId: 'sess-s' })
    await engine.dispatchRpc('todo-action', { todoId: s.id, action: 'retry_fresh' })
    assert.throws(
      () => db.upsertTodoQueueResume({ todoId: s.id, projectId: ctx.project.id, priority: 1, reason: 'x', resume: { prompt: 'p', followUps: [] } }),
      err => err.code === 'QUEUE_ROW_CONFLICT',
    )
    assert.equal(queueRow(db, s.id).fresh, true, 'start row untouched')
    assert.equal(queueRow(db, s.id).resume, null)
    // Through the orchestrator a chat for that card is kept as a start note; the fresh intent survives.
    await o.messageTodo({ todoId: s.id, note: 'S-LATE-CHAT' })
    assert.equal(queueRow(db, s.id).fresh, true)
    assert.deepEqual(queueRow(db, s.id).startNotes, ['S-LATE-CHAT'])

    // A row carrying both meanings (only reachable from a hand-edited / older database).
    const k = await parkedCard(c, { title: 'K contradictory', phase: 'review', sessionId: 'sess-k' })
    await o.requestChanges({ todoId: k.id, note: 'K-RESUME' })
    db.db.prepare('UPDATE todo_queue SET fresh = 1 WHERE todo_id = ?').run(k.id)
    await releaseSlot(engine, db, runtime, holder.id)
    const t = db.getTodo(k.id)
    assert.equal(t.phase, 'building')
    assert.notEqual(t.sessionId, 'sess-k', 'ran as a fresh start')
    assert.equal(lastRunFor(runtime, t.sessionId).prompt.includes('K-RESUME'), false)
    const line = t.timeline.map(x => x.event).find(ev => ev.includes('队列行状态矛盾'))
    assert.ok(line && line.includes('K-RESUME'), `contradiction recorded with the unexecuted text: ${line}`)
  })
})

// ---- #53 × #52: a queued resume that keeps its phase (card in building) meets startup reconciliation ----
test('#53×#52 restart: a kept-phase queued resume is reconciled to failed, then drained back into building with its instruction', async () => {
  await withSlotTaken('k53-k52-boot', async ({ engine, db, o, runtime, root, ...ctx }) => {
    const c = { engine, db, o, runtime, ...ctx }
    // A non-code card left in `building` without a run (deliverable wait): message_todo keeps the phase and queues.
    const p = await parkedCard(c, { title: 'P parked', phase: 'building', sessionId: 'sess-p', extra: { deliverable: { delivered: false, reason: 'too_short' } } })
    await o.messageTodo({ todoId: p.id, note: 'P-KEEP-NOTE' })
    assert.equal(queueRow(db, p.id).resume.keepPhase, true)
    engine.dispose()

    const e2 = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet })
    try {
      const report = await e2.orchestrator.startupRecovery
      assert.ok(report.interrupted.some(x => x.todoId === p.id), '#52 reconciliation still owns the stale building card')
      const t = e2.db.getTodo(p.id)
      assert.equal(t.phase, 'building', `drained back into building, not left running as ${t.phase}`)
      assert.equal((await e2.orchestrator.getDiagnostics()).activeBuilds, 1)
      assert.ok(lastRunFor(runtime, 'sess-p').prompt.includes('P-KEEP-NOTE'), 'instruction replayed after restart')
    } finally {
      e2.dispose()
    }
  })
})
