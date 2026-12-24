// @tier integration @area topics todos
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

function fixture(t, options = {}) {
  const root = makeTempRoot('ic-chief-')
  const runs = []
  const sessions = new Map()
  const runtime = {
    createSession(args) {
      const id = 'session-' + (sessions.size + 1)
      sessions.set(id, { ...args, id })
      return { id }
    },
    getSession: id => sessions.get(id),
    hasLiveSession: id => sessions.has(id),
    messages: () => ({ messages: [{ role: 'assistant', content: '处理完毕' }] }),
    async stop() { return { ok: true } },
    run(sessionId, prompt) {
      const run_id = 'run-' + (runs.length + 1)
      runs.push({ sessionId, prompt, run_id })
      return { run_id }
    },
  }
  const o = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, ...options })
  t.after(() => {
    o.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const { db } = o
  const project = db.createProject({ name: '开发', mode: 'workspace', repoPath: root })
  const topicId = db.createTopic({ title: '交付', projectId: project.id, autopilot: true }).id
  const send = (content, meta) => o.sendTopicMessage({ topicId, content, meta })
  const finish = (run = runs.at(-1)) => o.handleRuntimeEvent({
    type: 'chat.run.completed', data: { session_id: run.sessionId, run_id: run.run_id },
  })
  const wake = async text => {
    const row = db.appendWakeLog({ topicId, trigger: 'schedule', status: 'pending', wakeKey: text, summary: text })
    await send(text, { automatedWake: true, trigger: 'schedule', wakeId: row.id, wakeKey: text })
    return row.id
  }
  const rpc = (name, args = {}) => o.dispatchRpc(name, { topicId, ...args })
  return { o, db, topicId, project, rpc, runtime, runs, send, finish, wake }
}

test('关闭 AUTO 立即撤下合并唤醒，保留人工指令，再开启也不补发', async t => {
  const { db, topicId, send, wake, rpc, finish, runs } = fixture(t)
  await send('开始检查')
  const ids = [await wake('提醒甲'), await wake('提醒乙')]
  await send('仅汇报进度')
  await rpc('set-topic-autopilot', { autopilot: false })
  assert.deepEqual(db.listTopicQueue(topicId).map(q => q.text), ['仅汇报进度'])
  assert.deepEqual(ids.map(id => db.getWakeLog(id).status), ['dropped', 'dropped'])
  await rpc('set-topic-autopilot', { autopilot: true })
  await finish()
  assert.match(runs.at(-1).prompt, /仅汇报进度/)
  await finish()
  assert.equal(runs.length, 2)
})

test('重启遗留的合并唤醒补发后，每条只执行一次，不再从队列重复执行', async t => {
  const { db, topicId, o, wake, finish, runs } = fixture(t)
  db.updateTopic(topicId, { queuePaused: true })
  const ids = [await wake('提醒甲'), await wake('提醒乙')]
  db.updateTopic(topicId, { queuePaused: false })
  await o.tickAutonomy(Date.now() + 121000)
  assert.ok(runs.length)
  for (let i = 0; i < 3 && db.getTopic(topicId).running; ++i) await finish()
  assert.deepEqual(ids.map(id => db.getWakeLog(id).status), ['settled', 'settled'])
  for (const text of ['提醒甲', '提醒乙']) {
    assert.equal(runs.filter(r => r.prompt.includes(text)).length, 1, text)
  }
  assert.equal(db.listTopicQueue(topicId).length, 0)
})

test('停止等待引擎响应时收到的人工消息仍可继续，自动唤醒不会留在队列', async t => {
  const { db, topicId, runtime, rpc, send, wake, runs } = fixture(t)
  await send('处理中')
  const pending = Promise.withResolvers()
  runtime.stop = () => pending.promise
  const stop = rpc('stop-topic-run')
  await send('刚补充的说明')
  const wid = await wake('新提醒')
  pending.resolve({ ok: true })
  const res = await stop
  assert.equal(res.queuePaused, true)
  assert.equal(res.remainingQueueCount, 1)
  assert.equal(db.getWakeLog(wid).status, 'dropped')
  assert.equal(db.getTopic(topicId).queuePaused, true)
  await rpc('resume-topic-queue')
  assert.match(runs.at(-1).prompt, /刚补充的说明/)
})

test('已撤回或尚未出队的指令不会通过冷启动历史提前送达', async t => {
  const { runtime, runs, send, finish, rpc, db, topicId } = fixture(t)
  await send('第一轮')
  const withdrawn = await send('撤回这项操作')
  await send('先做甲')
  await send('后做乙')
  await rpc('cancel-topic-queue-item', { id: withdrawn.queueItem.id })
  runtime.hasLiveSession = () => false
  await finish()
  assert.match(runs.at(-1).prompt, /先做甲/)
  assert.doesNotMatch(runs.at(-1).prompt, /撤回这项操作|后做乙/)
  assert.equal(runs.at(-1).prompt.split('先做甲').length, 2)
  await finish()
  assert.match(runs.at(-1).prompt, /后做乙/)
  assert.deepEqual(db.listTopicMessages(topicId).messages.map(m => m.content), ['第一轮', '处理完毕', '先做甲', '处理完毕', '后做乙'])
})

test('长指令排队不丢结尾，出队启动异常时保留队首和顺序，恢复只送达一次', async t => {
  const { db, topicId, rpc, runtime, send, finish, runs } = fixture(t)
  await send('占用首轮')
  const text = '段'.repeat(13000) + '最后还要验证'
  await send(text)
  await send('收尾')
  assert.equal(db.listTopicQueue(topicId)[0].text.length, text.length)
  const run = runtime.run
  runtime.run = () => { throw new Error('引擎暂不可用') }
  await finish()
  assert.equal(db.getTopic(topicId).queuePaused, true)
  assert.deepEqual(db.listTopicQueue(topicId).map(q => q.text), [text, '收尾'])
  runtime.run = run
  await rpc('resume-topic-queue')
  assert.ok(runs.at(-1).prompt.includes(text))
  await finish()
  assert.match(runs.at(-1).prompt, /收尾/)
  assert.equal(db.listTopicMessages(topicId).messages.filter(m => m.content === text).length, 1)
})

test('并发占满时，重复开工不能把在审卡改成排队并覆盖审查结果', async t => {
  const { db, o, project, runs, finish, runtime } = fixture(t)
  db.updateSettings({ maxConcurrentBuilds: 1 })
  const card = phase => db.createTodo({ projectId: project.id, kind: 'research', title: phase, phase })
  const reviewing = card('review')
  await o.runIndependentReview({ todoId: reviewing.id })
  const reviewRun = runs[0]
  await o.startBuild({ todoId: card('todo').id })
  await assert.rejects(o.startBuild({ todoId: reviewing.id }), /reviewing|审查/)
  assert.equal(db.getTodo(reviewing.id).phase, 'reviewing')
  assert.ok(!db.getTodoQueueItem(reviewing.id))
  runtime.messages = () => ({ messages: [{ role: 'assistant', content: '理由明确，需返工。\nVERDICT: CHANGES_REQUESTED' }] })
  await finish(reviewRun)
  assert.equal(db.getTodo(reviewing.id).phase, 'review')
})

test('真实会话运行时空回复和只有工具的回合不重复上一轮总管回复', async t => {
  const root = makeTempRoot('ic-chief-reply-')
  const handlers = new Set()
  let turn = 0
  const adapter = {
    onUpdate(fn) { handlers.add(fn); return () => handlers.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId) {
      turn++
      for (const emit of handlers) {
        if (turn === 1) emit({ sessionId, type: 'text.delta', text: '上一轮已完成' })
        if (turn === 3) emit({ sessionId, type: 'tool.started', callId: 'call', name: 'list_todos' })
      }
      return { stopReason: 'end_turn' }
    },
  }
  let done
  const runtime = createSessionRuntime({
    dataDir: root, adapter,
    emitPluginEvent: (type, data) => o.handleRuntimeEvent({ type, data }),
  })
  const o = createOrchestrator({ dataDir: root, workspaceDir: root, runtime,
    emitEvent: type => { if (type === 'core.topic.run.completed') done.resolve() },
  })
  t.after(() => { o.dispose(); runtime.close(); rmSync(root, { recursive: true, force: true }) })
  const topicId = o.db.createTopic({ title: '问答' }).id
  for (const content of ['第一轮', '空回复', '只有工具']) {
    done = Promise.withResolvers()
    await o.sendTopicMessage({ topicId, content })
    await done.promise
  }
  assert.deepEqual(o.db.listTopicMessages(topicId).messages.filter(m => m.role === 'assistant').map(m => m.content), ['上一轮已完成'])
})

test('多次置顶按最后一次操作排序，队列超出展示上限仍显示总数', async t => {
  const { db, send, rpc, topicId } = fixture(t)
  await send('占用首轮')
  const items = []
  for (let i = 0; i < 21; i++) items.push((await send('任务' + i)).queueItem)
  for (const item of items.slice(1, 4)) await rpc('promote-topic-queue-item', { id: item.id })
  const topic = (await rpc('get-state')).topics.find(tp => tp.id === topicId)
  assert.deepEqual(topic.queue.slice(0, 4).map(row => row.text), ['任务3', '任务2', '任务1', '任务0'])
  assert.equal(topic.queueCount, 21)
  assert.equal(topic.queue.length, 20)
  assert.equal(db.listTopicQueue(topicId).length, 21)
})

test('停止后旧回合的延迟故障诊断不能覆盖新一轮', { timeout: 5000 }, async t => {
  const probe = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { o, db, topicId, send, rpc } = fixture(t, {
    quotaExhaustionProbe: () => { started.resolve(); return probe.promise },
  })
  const first = await send('旧指令')
  const failure = o.handleRuntimeEvent({
    type: 'chat.run.failed',
    data: { sessionId: first.sessionId, runId: first.runId, error: 'Internal error', error_code: '-32603' },
  })
  await started.promise
  await rpc('stop-topic-run')
  const second = await send('新指令')
  probe.resolve({ exhausted: false })
  await failure
  assert.equal(db.getTopic(topicId).activeRunId, second.runId)
  assert.equal(db.getTopic(topicId).running, true)
})

test('构建还在准备时取消，主程不再收到指令，名额能继续派发', async t => {
  const { db, project, o, runs } = fixture(t)
  db.updateSettings({ maxConcurrentBuilds: 1 })
  const card = title => db.createTodo({ projectId: project.id, title, kind: 'research' })
  const first = card('要取消的卡')
  const next = card('下一张卡')
  const starting = o.startBuild({ todoId: first.id })
  const queued = await o.startBuild({ todoId: next.id })
  assert.equal(queued.queued, true)
  await o.cancelBuild({ todoId: first.id })
  await starting
  assert.equal(db.getTodo(first.id).phase, 'todo')
  assert.deepEqual(runs.map(r => r.prompt.includes(next.title)), [true])
  assert.equal(db.getTodo(next.id).phase, 'building')
})

test('首轮排队的卡还没有 session，补充要求必须随首次派发一起送达', async t => {
  const { db, project, o, runs } = fixture(t)
  db.updateSettings({ maxConcurrentBuilds: 1 })
  const card = title => db.createTodo({ projectId: project.id, title, kind: 'research' })
  const first = card('首轮')
  const next = card('等待首次派发')
  await o.startBuild({ todoId: first.id })
  await o.startBuild({ todoId: next.id, withPlan: true })
  const res = await o.messageTodo({ todoId: next.id, note: '额外验收要求甲' })
  await o.messageTodo({ todoId: next.id, note: '额外验收要求乙' })
  assert.ok(db.getTodoQueueItem(next.id).withPlan)
  await o.cancelBuild({ todoId: first.id })
  assert.match(runs.at(-1).prompt, /额外验收要求甲[\s\S]+额外验收要求乙/)
  assert.equal(res.queued, true)
})

for (const fallback of [true, false]) {
  test((fallback ? '切换备用模型' : '额度恢复') + '后，保留正在执行的返工要求和未送达的纠偏', async t => {
    const { db, project, o, runs, finish } = fixture(t)
    const configs = ['模型甲', '模型乙'].map((model, i) => ({ id: 'cfg-' + i, harness: 'hermes-acp', model }))
    const agent = db.saveAgent({ ...db.getAgent('agent-builder'), autoFallback: fallback, modelConfigs: fallback ? configs : configs.slice(0, 1) })
    const card = db.createTodo({ projectId: project.id, title: '资料核验', kind: 'research', agentId: agent.id })
    await o.startBuild({ todoId: card.id })
    await finish()
    await o.messageTodo({ todoId: card.id, note: '补上第二组数据' })
    await o.messageTodo({ todoId: card.id, note: '同时核对时区' })
    const current = runs.at(-1)
    await o.handleRuntimeEvent({ type: 'chat.run.failed', data: {
      sessionId: current.sessionId, runId: current.run_id, error: '预扣费额度失败：余额不足',
    } })
    if (!fallback) {
      assert.equal(db.getTodo(card.id).phase, 'queued')
      await o.resumeQuotaPause({ agentId: agent.id })
    }
    assert.equal(runs.length, 3)
    assert.match(runs.at(-1).prompt, /补上第二组数据[\s\S]+同时核对时区/)
    assert.equal(db.getTodoQueueItem(card.id) ?? null, null)
  })
}

test('主程仍在工作时拒绝提前送审，完成后可以正常审查', async t => {
  const { db, project, o, runs, finish } = fixture(t)
  const card = db.createTodo({ projectId: project.id, title: '在途', kind: 'research' })
  await o.startBuild({ todoId: card.id })
  await assert.rejects(o.runIndependentReview({ todoId: card.id }), /构建/)
  assert.equal(db.getTodo(card.id).phase, 'building')
  assert.equal(runs.length, 1)
  await finish()
  await o.runIndependentReview({ todoId: card.id })
  assert.equal(db.getTodo(card.id).phase, 'reviewing')
})

test('备用模型也无法启动时，解除大总管的运行状态，保留可以重试的后续消息', async t => {
  const { db, topicId, send, rpc, runs, runtime, o } = fixture(t)
  const modelConfigs = ['甲', '乙'].map((model, i) => ({ id: 'model-' + i, harness: 'hermes-acp', model }))
  db.saveAgent({ ...db.getAgent('agent-chief'), autoFallback: true, modelConfigs })
  const first = await send('检查')
  await send('下一项')
  const run = runtime.run
  runtime.run = () => { throw new Error('备用引擎不可用') }
  await o.handleRuntimeEvent({ type: 'chat.run.failed', data: {
    sessionId: first.sessionId, runId: first.runId, error: '预扣费额度失败：余额不足',
  } })
  assert.equal(db.getTopic(topicId).running, false)
  assert.equal(db.getTopic(topicId).queuePaused, true)
  assert.deepEqual(db.listTopicQueue(topicId).map(q => q.text), ['下一项'])
  assert.match(db.listTopicMessages(topicId).messages.find(m => m.meta?.kind === 'run_failed')?.content || '', /备用引擎不可用/)
  runtime.run = run
  await rpc('resume-topic-queue')
  assert.match(runs.at(-1).prompt, /下一项/)
})

test('引擎同步拒收的首条指令不写历史，修改后重发不携带被拒内容', async t => {
  const { db, topicId, send, runs, runtime } = fixture(t)
  const run = runtime.run
  runtime.run = () => { throw new Error('引擎未就绪') }
  await assert.rejects(send('废弃的要求'), /引擎未就绪/)
  assert.deepEqual(db.listTopicMessages(topicId).messages, [])
  runtime.run = run
  await send('新要求')
  assert.doesNotMatch(runs.at(-1).prompt, /废弃的要求/)
})

test('排队超出消息长度限制时明确拒收，历史和原队列不变', async t => {
  const { db, topicId, send } = fixture(t)
  await send('继续')
  await send('稍后再发')
  await assert.rejects(send('字'.repeat(20_001)), /20000/)
  assert.deepEqual(db.listTopicQueue(topicId).map(q => q.text), ['稍后再发'])
  assert.deepEqual(db.listTopicMessages(topicId).messages.map(m => m.content), ['继续'])
})

test('准备首轮环境时收到的总管补充随首轮发出，不触发第二次构建', async t => {
  const { db, project, o, runs, finish } = fixture(t)
  const { id: todoId } = db.createTodo({ projectId: project.id, title: '今日进展', kind: 'research' })
  const starting = o.startBuild({ todoId, extraPrompt: '先核对工作量' })
  await o.messageTodo({ todoId, note: '再核对统计周期', caller: 'chief' })
  await starting
  assert.match(runs[0].prompt, /先核对工作量[\s\S]+再核对统计周期/)
  await finish()
  assert.equal(runs.length, 1)
  assert.equal(db.getTodoQueueItem(todoId) ?? null, null)
})

test('取消等待引擎确认期间不能重复启动同一张卡', async t => {
  const { db, project, o, runs, runtime } = fixture(t)
  const { id: todoId } = db.createTodo({ projectId: project.id, title: '准备取消', kind: 'research' })
  await o.startBuild({ todoId })
  const hold = Promise.withResolvers()
  runtime.stop = () => hold.promise
  const stopping = o.cancelBuild({ todoId })
  try {
    const res = await o.startBuild({ todoId })
    assert.equal(res.alreadyRunning, true)
  } finally {
    hold.resolve({ ok: true })
    await stopping
  }
  assert.equal(runs.length, 1)
  assert.equal(db.getTodo(todoId).phase, 'todo')
})

test('引擎拒绝停止的任务仍由内核跟踪，保留名额和排队指令，可再次取消', async t => {
  const { db, project, o, runs, runtime } = fixture(t)
  db.updateSettings({ maxConcurrentBuilds: 1 })
  const { id: todoId } = db.createTodo({ projectId: project.id, title: '仍在执行', kind: 'research' })
  const next = db.createTodo({ projectId: project.id, title: '后续验收', kind: 'research' })
  await o.startBuild({ todoId })
  await o.messageTodo({ todoId, note: '复核范围' })
  await o.startBuild({ todoId: next.id })
  runtime.isRunning = () => true
  runtime.stop = async () => ({ ok: false, error: '停止请求被拒绝' })
  await assert.rejects(o.cancelBuild({ todoId }), /停止请求被拒绝/)
  assert.equal(db.getTodo(todoId).phase, 'building')
  assert.equal(db.getTodoQueueItem(todoId)?.resume?.prompt, '复核范围')
  assert.equal(runs.length, 1)
  runtime.isRunning = () => false
  runtime.stop = async () => ({ ok: true })
  await o.cancelBuild({ todoId })
  assert.match(runs.at(-1).prompt, /后续验收/)
})

test('大总管引擎拒绝停止，不能提前放行新请求或清除唤醒', async t => {
  const { db, topicId, send, runtime, rpc, runs, wake, finish } = fixture(t)
  const first = await send('仍在执行')
  const wid = await wake('稍后唤醒')
  runtime.stop = async () => ({ ok: false, error: '停止尚未确认' })
  await assert.rejects(rpc('stop-topic-run'), /停止尚未确认/)
  assert.equal(db.getTopic(topicId).activeRunId, first.runId)
  assert.equal((await send('继续排队')).queued, true)
  assert.equal(runs.length, 1)
  assert.notEqual(db.getWakeLog(wid).status, 'dropped')
  await finish()
  assert.match(runs.at(-1).prompt, /稍后唤醒/)
})
