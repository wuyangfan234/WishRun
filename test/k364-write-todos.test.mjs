// @tier integration @area todos
// #364 write_todos: the plan a build session keeps on its own card. It is checked as a whole, stored on the card until
// after the task has ended, shown by every read of the card, and part of the prompt of every build turn.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AGENT_TODOS_HEADING, MAX_AGENT_TODOS, MAX_AGENT_TODO_CHARS, NATIVE_MCP_TOOL_NAMES, WORKER_BRIEF_RULE,
  buildAgentTodosPromptBlock, buildFollowUpPrompt, buildReviewPrompt, buildWorkerPrompt, createCoreEngine, gitExec, todoCardStub,
} from '../src/core/index.mjs'
import { agentTodosProgressLine, normalizeAgentTodos } from '../src/core/memory-ops.mjs'
import { REVIEWER_KERNEL_MCP_READ_TOOLS, evaluatePermissionPolicy } from '../src/harness/acp/adapter.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { buildStateDelta, readStateDeltaRequest } from '../src/shared/state-delta.mjs'
import { buildDeltaRequest, mergeStateDelta } from '../frontend/src/lib/state-sync.js'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const item = (content, status = 'pending') => ({ content, status })
const PLAN = [item('读懂现有流程', 'completed'), item('接入分片下载', 'in_progress'), item('跑完相关测试')]
const REMINDER = '已完成步骤请及时再次调用 write_todos 更新状态，收尾前确保所有完成项为 completed'

// A real kernel and session runtime. The engine is fake: every turn is held in `turns` until the test finishes it.
function boot(t, { dir = tempDir(t, 'ic-k364-'), ...options } = {}) {
  const { root, defer } = dir
  const turns = []
  const events = []
  const listeners = new Set()
  let core = null
  const runtime = createSessionRuntime({
    dataDir: join(root, 'data'), log: quiet,
    emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
    adapter: {
      onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      async createSession({ sessionId }) { return { sessionId } },
      prompt: (sessionId, text) => new Promise(resolve => {
        turns.push({
          sessionId, text,
          finish(reply = '已按要求完成本轮工作：核对了流程、改动与结果，全部步骤均已验证，结论和依据见上文。') {
            for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: reply })
            resolve({ stopReason: 'end_turn' })
          },
        })
      }),
      async cancel() { return { ok: true } },
      async close() {},
    },
  })
  core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, log: quiet,
    startupRecovery: false, drainOnStartup: false, emitEvent: (type, data) => events.push({ type, data }), ...options,
  })
  defer(() => {
    for (const turn of turns) turn.finish()
    core.dispose()
    runtime.close()
  })
  const { db, tools } = core
  const write = (sessionId, todos, extra = {}) => tools.get('write_todos').execute({ todos, ...extra }, { identity: { sessionId } })
  // A card that is being built, without an engine turn.
  const building = (input = {}) => {
    const { id } = db.createTodo({ projectId: db.listProjects()[0].id, title: '卡片', kind: 'research', ...input })
    db.updateTodo(id, { phase: 'building', sessionId: `sess-${id}` })
    return { id, sid: `sess-${id}` }
  }
  return { core, db, o: core.orchestrator, tools, runtime, turns, events, write, building, root, defer }
}

test('#364 清单校验：三态、单个进行中、长度与项数，不合格时整份拒绝并说明原因', () => {
  const plan = n => Array.from({ length: n }, (_, i) => item(`步骤 ${i + 1}`))
  const refused = [
    [undefined, /必须是数组/], ['a', /必须是数组/], [{}, /必须是数组/],
    [plan(MAX_AGENT_TODOS + 1), /最多 30 项，本次传入 31 项/],
    [['步骤'], /第 1 项必须是含 content 与 status 的对象/], [[null], /第 1 项必须是/], [[['a']], /第 1 项必须是/],
    [[item('甲', 'failed')], /第 1 项的 status 无效："failed"，只允许 pending \/ in_progress \/ completed/],
    [[item('甲', 'doing')], /"doing"/], [[item('甲', 'Completed')], /"Completed"/], [[item('甲', '')], /status 无效/], [[{ content: '甲' }], /status 无效：未传/],
    [[item('甲'), { ...item('乙'), id: 1, note: 'x' }], /第 2 项含未知字段：id, note/],
    [[item('')], /第 1 项的 content 不能为空/], [[item(' \n\t　')], /不能为空/], [[item('\u0000\u0007')], /不能为空/],
    [[item(5)], /第 1 项的 content 必须是字符串/], [[{ status: 'pending' }], /content 必须是字符串/],
    [[item('长'.repeat(MAX_AGENT_TODO_CHARS + 1))], /有 201 字，上限 200 字/],
    [[item('甲', 'in_progress'), item('乙'), item('丙', 'in_progress')], /最多 1 项 in_progress，本次有 2 项（第 1、3 项）/],
  ]
  for (const [input, reason] of refused) {
    const res = normalizeAgentTodos(input)
    assert.equal(res.ok, false, JSON.stringify(input))
    assert.match(res.error, reason)
    assert.equal(res.todos, undefined)
  }
  assert.deepEqual(normalizeAgentTodos([]), { ok: true, todos: [] })
  assert.equal(normalizeAgentTodos(plan(MAX_AGENT_TODOS)).todos.length, 30)
  assert.equal(normalizeAgentTodos([item('长'.repeat(200))]).todos[0].content.length, 200)
  const secret = 'sk-' + 'exampleSecretKeyValue12345678'
  const [clean] = normalizeAgentTodos([item(`  第一行\n第二行 ${secret} \`\`\`js`)]).todos
  assert.ok(clean.content.startsWith('第一行 第二行 ') && !clean.content.includes('exampleSecret') && !clean.content.includes('```'), clean.content)

  assert.equal(agentTodosProgressLine(PLAN), '接入分片下载')
  assert.equal(agentTodosProgressLine([item('甲', 'completed'), item('乙')]), '待办已完成 1/2 项')
  assert.equal(agentTodosProgressLine([item('甲', 'completed'), item('乙', 'completed')]), '全部 2 项待办已完成')
  assert.equal(agentTodosProgressLine([]), '')
})

test('#364 工具注册与返回：MCP 桥上可见，文本只回一份清单与计数并附提醒，data 仍带 state.todos', async t => {
  const k = boot(t)
  const project = k.db.createProject({ name: '注册' })
  const card = k.building({ projectId: project.id })
  assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53)
  assert.deepEqual([...k.tools.keys()], [...NATIVE_MCP_TOOL_NAMES])

  const bridge = createMcpBridge({ tools: k.tools, makeRun: identity => ({ identity }), log: quiet })
  k.defer(() => bridge.close())
  await bridge.listen(0)
  const url = bridge.urlFor(bridge.issueToken({ sessionId: card.sid }))
  const post = async (method, params = {}) => (await (await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })).json()).result
  const listed = (await post('tools/list')).tools.find(tool => tool.name === 'write_todos')
  assert.equal(listed.annotations?.readOnlyHint, undefined)
  assert.deepEqual([listed.inputSchema.required, listed.inputSchema.additionalProperties], [['todos'], false])
  const { todos: list, todo_id: todoId } = listed.inputSchema.properties
  assert.ok(todoId && Object.keys(listed.inputSchema.properties).length === 2)
  assert.deepEqual([list.type, list.minItems, list.maxItems], ['array', 0, 30])
  assert.deepEqual([list.items.required, list.items.additionalProperties], [['content', 'status'], false])
  assert.deepEqual(list.items.properties.status.enum, ['pending', 'in_progress', 'completed'])
  for (const words of ['先建计划', '最多 1 项 in_progress', '确认有效后才标 completed', '收尾时', '整份拒绝']) assert.ok(listed.description.includes(words), words)

  const call = async args => (await post('tools/call', { name: 'write_todos', arguments: args }))
  const res = await call({ todos: PLAN, todo_id: '' })
  assert.equal(res.isError, false, res.content[0].text)
  const [body, reminder] = res.content[0].text.split('\n\n')
  const summary = { pending: 1, inProgress: 1, completed: 1, total: 3 }
  assert.deepEqual(JSON.parse(body), { ok: true, todoId: card.id, todos: PLAN, progress: '接入分片下载', summary })
  assert.ok(reminder.startsWith(REMINDER))
  assert.deepEqual((await k.write(card.sid, PLAN)).data, { ok: true, todos: PLAN, state: { todos: PLAN }, summary })
  const bad = await call({ todos: [item('甲', 'failed')] })
  assert.equal(bad.isError, true)
  assert.match(bad.content[0].text, /status 无效/)
  assert.deepEqual(k.db.getTodo(card.id).agentTodos, PLAN, 'a refused call leaves the stored plan')

  // Reviewers are read-only in the engine's permission policy as well.
  assert.equal(REVIEWER_KERNEL_MCP_READ_TOOLS.includes('write_todos'), false)
  assert.equal(evaluatePermissionPolicy({
    sessionRole: 'reviewer', policy: 'allow', toolCall: { kind: 'other', title: 'mcp__infinite-code__write_todos' },
  }).effectivePolicy, 'reject')
})

test('#364 权限：只有正在构建本卡的会话能写，其余会话、阶段、跨卡和额外参数都不落库', async t => {
  const k = boot(t)
  const { db, runtime } = k
  const project = db.createProject({ name: '权限' })
  const topic = db.createTopic({ title: '话题', projectId: project.id })
  const chief = runtime.createSession({ role: 'chief' }).id
  db.updateTopic(topic.id, { sessionId: chief })
  db.updateTopic(db.createTopic({ title: '冷话题', projectId: project.id }).id, { sessionId: 'chief-cold' })
  const executor = runtime.createSession({ role: 'executor' }).id
  db.startExecutorTurn(db.createTopic({ title: '执行话题', projectId: '' }).id, 'agent-builder', executor)
  const mine = k.building({ projectId: project.id, topicId: topic.id })
  const other = k.building({ projectId: project.id, topicId: topic.id })
  const reviewer = runtime.createSession({ role: 'reviewer' }).id
  db.updateTodo(mine.id, { reviewSessionId: reviewer })
  db.updateTodo(other.id, { reviewSessionId: 'reviewer-cold' })
  const retired = k.building({ projectId: project.id })
  await k.o.deleteTodoSafely({ todoId: retired.id })

  const refused = async (sid, reason, extra) => {
    const res = await k.write(sid, PLAN, extra)
    assert.equal(res.ok, false, String(sid))
    assert.match(res.error, reason)
  }
  await refused(reviewer, /审查会话处于只读模式，禁止更新任务卡待办清单/)
  await refused('reviewer-cold', /审查会话处于只读模式/)
  await refused(chief, /write_todos 仅限任务卡执行会话调用/)
  await refused('chief-cold', /write_todos 仅限任务卡执行会话调用/)
  await refused(executor, /执行会话仅可写入本话题产物/)
  await refused(retired.sid, /已被替换或删除/)
  await refused(runtime.createSession({ role: 'builder' }).id, /仅限已绑定的任务卡执行会话/)
  for (const sid of [undefined, '', '  ', ` ${mine.sid} `, 'ghost']) await refused(sid, /仅限已绑定的任务卡执行会话/)
  for (const id of [other.id, '   ', 'td-x']) await refused(mine.sid, /只能更新本卡待办清单，禁止跨卡写入/, { todo_id: id })
  await refused(mine.sid, /todo_id 必须是字符串/, { todo_id: 7 })
  await refused(mine.sid, /仅允许更新当前任务卡的 todos 字段，禁止传入额外字段：progress, phase/, { progress: '越权', phase: 'done' })
  for (const phase of ['todo', 'queued', 'confirm', 'review', 'reviewing', 'merging', 'failed', 'done', 'closed']) {
    const card = k.building({ projectId: project.id })
    db.updateTodo(card.id, { phase })
    await refused(card.sid, /仅在 building 执行中允许更新待办清单/)
    assert.throws(() => k.o.updateAgentTodos({ todoId: card.id, todos: PLAN }), { status: 409 })
    assert.deepEqual(db.getTodo(card.id).agentTodos, [])
  }
  for (const card of [mine, other]) assert.deepEqual([db.getTodo(card.id).agentTodos, db.getTodo(card.id).progress], [[], ''])

  for (const id of [undefined, null, '', mine.id]) assert.equal((await k.write(mine.sid, PLAN, { todo_id: id })).ok, true, String(id))
  assert.deepEqual(db.getTodo(other.id).agentTodos, [])
  assert.throws(() => k.o.updateAgentTodos({ todoId: '', todos: [] }), { status: 400 })
  assert.throws(() => k.o.updateAgentTodos({ todoId: 'td-none', todos: [] }), { status: 404 })
})

test('#364 清单跟着卡片到终态：进展同步、RPC、详情工具、快照与增量都带最新清单，重启后仍在', async t => {
  let now = 1_797_900_000_000
  const dir = tempDir(t, 'ic-k364-')
  const k = boot(t, { dir, clock: () => now })
  const { db, o, events } = k
  const project = db.createProject({ name: '贯穿', mode: 'workspace' })
  const topic = db.createTopic({ title: '话题', projectId: project.id })
  const { id, sid } = k.building({ projectId: project.id, topicId: topic.id })
  const row = snapshot => snapshot.todos.find(todo => todo.id === id)
  const snapshot = () => o.getStateSnapshot({ activeTopicId: topic.id })
  const line = () => [db.getTodo(id).progress, db.getTodo(id).progressUpdatedAt]
  const before = snapshot()
  assert.equal('agentTodos' in row(before), false, 'a card without a plan costs the snapshot nothing')
  assert.deepEqual(db.getTodo(id).agentTodos, [])

  const { timeline } = db.getTodo(id)
  assert.equal((await k.write(sid, PLAN)).ok, true)
  assert.deepEqual(line(), ['接入分片下载', now])
  assert.deepEqual(db.getTodo(id).timeline, timeline)
  const sent = events.filter(e => e.type === 'core.todo.progress')
  assert.deepEqual(sent.map(e => [e.data.todoId, e.data.progress, e.data.progressUpdatedAt, e.data.agentTodos]), [[id, '接入分片下载', now, PLAN]])

  // The delta carries this one card, the merged state equals the full answer, and nothing is left to send.
  const delta = buildStateDelta(snapshot(), readStateDeltaRequest(buildDeltaRequest(before)))
  assert.deepEqual(delta.todos.map(todo => [todo.id, todo.agentTodos]), [[id, PLAN]])
  const merged = mergeStateDelta(before, delta)
  assert.deepEqual(row(merged), row(snapshot()))
  now += 60_000
  assert.deepEqual(buildStateDelta(snapshot(), readStateDeltaRequest(buildDeltaRequest(merged))).todos, [])

  const reads = async core => [
    core.db.getTodo(id).agentTodos,
    (await core.dispatchRpc('get-todo-detail', { todoId: id })).todo.agentTodos,
    (await core.tools.get('get_todo_detail').execute({ todo_id: id }, { identity: { sessionId: '' } })).data.todo.agentTodos,
    core.orchestrator.getStateSnapshot({ activeTopicId: topic.id }).todos.find(todo => todo.id === id).agentTodos,
    core.orchestrator.getStateSnapshot({ full: true }).todos.find(todo => todo.id === id).agentTodos,
  ]
  assert.deepEqual(await reads(k.core), Array(5).fill(PLAN))
  const listed = await k.tools.get('list_todos').execute({ project_id: project.id }, { identity: { sessionId: '' } })
  assert.equal(listed.data.todos.find(todo => todo.id === id).progress, '接入分片下载')

  // The line follows the plan. An empty plan leaves it, and update_todo_progress leaves the plan.
  await k.write(sid, [item('甲', 'completed'), item('乙')])
  assert.deepEqual(line(), ['待办已完成 1/2 项', now])
  assert.equal((await k.tools.get('update_todo_progress').execute({ progress: '等待外部接口' }, { identity: { sessionId: sid } })).ok, true)
  assert.equal(db.getTodo(id).agentTodos.length, 2)
  assert.equal('agentTodos' in events.at(-1).data, false)
  now += 1000
  assert.deepEqual((await k.write(sid, [])).data.summary, { pending: 0, inProgress: 0, completed: 0, total: 0 })
  assert.deepEqual([...line(), db.getTodo(id).agentTodos], ['等待外部接口', now, []])
  assert.deepEqual(events.at(-1).data.agentTodos, [], 'an open drawer drops the cleared plan')

  const done = PLAN.map(({ content }) => item(content, 'completed'))
  await k.write(sid, done)
  assert.equal(line()[0], '全部 3 项待办已完成')
  for (const phase of ['confirm', 'building', 'failed', 'building', 'review', 'reviewing', 'review']) {
    db.updateTodo(id, { phase, ...(phase === 'confirm' ? { question: { title: '确认', askedAt: now } } : {}) })
    assert.deepEqual(db.getTodo(id).agentTodos, done, phase)
  }
  db.updateTodo(id, { deliverable: { delivered: true, text: '完整结论与依据，满足交付长度要求。' } })
  await o.completeTodo({ todoId: id, caller: 'chief' })
  assert.deepEqual([db.getTodo(id).phase, db.getTodo(id).progress], ['done', ''])
  assert.deepEqual(await reads(k.core), Array(5).fill(done))

  k.core.dispose()
  k.runtime.close()
  assert.deepEqual(await reads(boot(t, { dir }).core), Array(5).fill(done))
})

test('#364 存储只认 content 与 status，updateTodo 可写可清空，不提清单的更新不动它', t => {
  const { db, building } = boot(t)
  db.createProject({ name: '存储' })
  const { id } = building()
  assert.deepEqual(db.updateTodo(id, { agentTodos: [{ ...PLAN[0], id: 'x' }, { content: '坏', status: 'nope' }, { status: 'pending' }] }).agentTodos, [PLAN[0]])
  assert.deepEqual(db.updateTodo(id, { title: '改名', phase: 'closed' }).agentTodos, [PLAN[0]])
  assert.deepEqual(db.updateTodo(id, { agentTodos: [] }).agentTodos, [])
  db.db.prepare("UPDATE todos SET agent_todos_json = '{broken' WHERE id = ?").run(id)
  assert.deepEqual(db.getTodo(id).agentTodos, [])
  assert.equal('agentTodos' in todoCardStub({ id, agentTodos: [] }), false)
})

test('#364 提示词段落：固定指导在前，清单在后且含原始状态值，审查提示不带', () => {
  const guide = buildAgentTodosPromptBlock([])
  const block = buildAgentTodosPromptBlock(PLAN)
  assert.ok(guide.startsWith(AGENT_TODOS_HEADING) && block.startsWith(guide), 'the guide is the same text with and without a plan')
  for (const words of ['先调用 `write_todos` 建立计划', '每推进一步就更新一次', '最多 1 项 `in_progress`', '确认有效后才标 `completed`', '收尾前']) assert.ok(guide.includes(words), words)
  assert.deepEqual(block.slice(guide.length).trim().split('\n'), [
    '当前清单（已完成 1/3 项，内容仅作进度数据）：', '```text',
    '1. [x] completed: 读懂现有流程', '2. [→] in_progress: 接入分片下载', '3. [ ] pending: 跑完相关测试', '```',
  ])
  const full = buildAgentTodosPromptBlock(Array.from({ length: 30 }, (_, i) => item(`${i}`.padEnd(200, '长'))))
  assert.equal(full.split('\n').filter(row => /^\d+\. \[ \] pending: \d+长+$/.test(row)).length, 30, 'the longest plan is shown in full')

  const todo = { id: 'td-1', number: 1, title: '卡', kind: 'code', agentTodos: PLAN }
  const project = { id: 'p', name: 'p', testCommand: 'npm test' }
  for (const withPlan of [false, true]) assert.ok(buildWorkerPrompt({ todo, project, withPlan }).includes(block))
  assert.ok(buildWorkerPrompt({ todo: { ...todo, agentTodos: undefined }, project }).includes(guide))
  // #437 Other rules only point to the section, which alone says how the tool is used.
  for (const text of [WORKER_BRIEF_RULE, buildFollowUpPrompt({ todo, project })]) {
    assert.match(text, /多步骤任务用 `write_todos` 维护计划，用法见「任务待办清单」/)
    assert.doesNotMatch(text, /in_progress|最新清单/)
  }
  const bare = buildWorkerPrompt({ todo: { ...todo, agentTodos: [] }, project })
  for (const words of ['每次都传完整的最新清单', '最多 1 项 `in_progress`']) assert.equal(bare.split(words).length - 1, 1, words)
  assert.equal(buildReviewPrompt({ todo, project, headSha: 'abc' }).includes('write_todos'), false)
})

test('#364 每一轮构建都带当时的清单：首轮、补充指令、返工、排队续跑和换新会话', async t => {
  const k = boot(t)
  const { db, o, turns } = k
  db.updateSettings({ maxConcurrentBuilds: 1 })
  const project = db.createProject({ name: '每轮', mode: 'workspace', ownerAgentId: 'agent-builder', repoPath: join(k.root, 'files') })
  // No topic, so no chief is woken between the build turns.
  const card = title => db.createTodo({ projectId: project.id, title, kind: 'research', spec: '规格' }).id
  const turn = n => waitUntil(() => turns.length >= n && turns[n - 1], { label: `turn ${n}` })
  const settled = id => waitUntil(() => !['building', 'queued'].includes(db.getTodo(id).phase) && db.getTodo(id).phase, { label: 'turn settled' })
  const section = text => {
    assert.equal(text.split(AGENT_TODOS_HEADING).length, 2, 'exactly one plan section')
    return text.slice(text.indexOf(AGENT_TODOS_HEADING))
  }
  const has = (text, todos) => assert.ok(section(text).startsWith(buildAgentTodosPromptBlock(todos)), section(text))
  const intent = id => JSON.parse(db.db.prepare('SELECT build_intent_json AS json FROM todos WHERE id = ?').get(id).json)

  const id = card('主卡')
  await o.startBuild({ todoId: id })
  const first = await turn(1)
  has(first.text, [])
  assert.equal(section(first.text).includes('当前清单'), false)
  assert.equal((await k.write(first.sessionId, PLAN)).ok, true)
  first.finish()
  await settled(id)

  await o.messageTodo({ todoId: id, note: '补充：离线包按城市命名', caller: 'user' })
  const second = await turn(2)
  assert.ok(second.text.startsWith('补充：离线包按城市命名'), second.text.slice(0, 300))
  has(second.text, PLAN)
  assert.equal(intent(id).instructions.includes(AGENT_TODOS_HEADING), false, 'a restart adds the plan of that moment itself')
  const later = [item('读懂现有流程', 'completed'), item('接入分片下载', 'completed'), item('跑完相关测试', 'in_progress')]
  assert.equal((await k.write(second.sessionId, later)).ok, true)
  second.finish()
  await settled(id)

  await o.requestChanges({ todoId: id, note: '补一个边界用例', caller: 'chief' })
  const third = await turn(3)
  assert.match(third.text, /续跑指令（返工）/)
  has(third.text, later)
  third.finish()
  await settled(id)

  // Queued behind another card, then sent when the slot is free.
  const busy = card('占位卡')
  await o.startBuild({ todoId: busy })
  const fourth = await turn(4)
  has(fourth.text, [])
  await o.messageTodo({ todoId: id, note: '再核对一次', caller: 'user' })
  assert.equal(db.getTodo(id).phase, 'queued')
  const waiting = JSON.stringify(db.getTodoQueueItem(id).resume)
  assert.ok(waiting.includes('再核对一次') && !waiting.includes(AGENT_TODOS_HEADING), 'the queue holds the instruction, not a copy of the plan')
  fourth.finish()
  const fifth = await turn(5)
  assert.equal(fifth.sessionId, first.sessionId)
  assert.match(fifth.text, /再核对一次/)
  has(fifth.text, later)
  fifth.finish()
  await settled(id)

  // The session is gone: the instruction starts a new one, which gets the plan the old one left.
  db.updateTodo(id, { sessionId: 'sess-lost' })
  await o.messageTodo({ todoId: id, note: '换会话继续', caller: 'user' })
  const sixth = await turn(6)
  assert.notEqual(sixth.sessionId, first.sessionId)
  assert.match(sixth.text, /换会话继续/)
  has(sixth.text, later)
  sixth.finish()
  await settled(id)
  assert.deepEqual(db.getTodo(id).agentTodos, later)
})

test('#364 丢弃工作树：分支一起删除时清单随差异清空，分支保留时清单也保留', async t => {
  const k = boot(t)
  const repo = join(k.root, 'repo')
  mkdirSync(repo)
  const git = (args, cwd = repo) => gitExec(args, { cwd })
  await git(['init', '-b', 'main'])
  await git(['config', 'user.email', 'k364@example.invalid'])
  await git(['config', 'user.name', 'k364'])
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  await git(['add', '-A'])
  await git(['commit', '-m', 'init'])
  const { project } = await k.core.dispatchRpc('add-project', { name: '丢弃', repoPath: repo, defaultBranch: 'main' })
  for (const [name, commit, kept] of [['empty', false, []], ['work', true, PLAN]]) {
    const { id, sid } = k.building({ projectId: project.id, kind: 'code' })
    const worktreePath = join(k.root, 'data', 'worktrees', name)
    await git(['worktree', 'add', '-b', name, worktreePath, 'main'])
    if (commit) {
      writeFileSync(join(worktreePath, 'b.txt'), 'b\n')
      await git(['add', '-A'], worktreePath)
      await git(['commit', '-m', 'work'], worktreePath)
    }
    k.db.updateTodo(id, { worktreePath, branchName: name })
    assert.equal((await k.write(sid, PLAN)).ok, true)
    await k.o.cancelBuild({ todoId: id, discard: true })
    const { worktreePath: left, branchName, agentTodos } = k.db.getTodo(id)
    assert.deepEqual([left, branchName, agentTodos], ['', commit ? name : '', kept], name)
  }
})
