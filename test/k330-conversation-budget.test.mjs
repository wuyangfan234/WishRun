// @tier integration @area runtime todos
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCoreEngine } from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const budget = 500_000
const bytes = value => Buffer.byteLength(JSON.stringify(value))
const reply = '本次核对覆盖了历史会话和本轮的工具执行情况，两类记录均可正常读取，结论与实际运行情况一致。'

function fixture(t, events = []) {
  const { root, defer } = tempDir(t, 'ic-k330-')
  const dataDir = join(root, 'data')
  const listeners = new Set()
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession() {},
    async prompt(sessionId) {
      for (const event of events) for (const receive of listeners) receive({ sessionId, ...event })
      return { stopReason: 'end_turn' }
    },
  }
  const runtime = createSessionRuntime({ dataDir, adapter, log: {} })
  defer(() => runtime.close())
  const core = createCoreEngine({ dataDir, runtime, workspaceDir: root, startupRecovery: false, drainOnStartup: false })
  defer(() => core.dispose())
  const sessionId = runtime.createSession().id
  const reviewSessionId = runtime.createSession().id
  const projectId = core.db.createProject({ name: '会话' }).id
  const { id: todoId } = core.db.createTodo({
    projectId, sessionId, reviewSessionId, kind: 'question', title: '核对', phase: 'building',
  })
  const insert = runtime.db.prepare('INSERT INTO messages (session_id, id, role, content, reasoning, tool_calls, timestamp) VALUES (?,?,?,?,?,?,?)')
  const add = (id, content, { sid = sessionId, role = 'assistant', calls = null, reasoning = null } = {}) =>
    insert.run(sid, id, role, content, reasoning, calls, Date.now())
  return { runtime, core, sessionId, reviewSessionId, todoId, add, defer }
}

test('#330 工具结果只落摘要，输入按码点截取，字节数按 UTF-8 计算，实时事件保留原文', async t => {
  const input = { query: '📚'.repeat(300) }
  const text = '结果📚\n'.repeat(60_000)
  const { runtime, sessionId, todoId } = fixture(t, [
    { type: 'tool.started', callId: 'one', name: 'search', input },
    { type: 'tool.started', callId: 'one', name: '重复帧' },
    { type: 'tool.completed', callId: 'one', result: { text } },
    { type: 'tool.started', callId: 'two', name: 'read', input: '目录' },
    { type: 'tool.failed', callId: 'two', error: '失败'.repeat(500) },
    { type: 'tool.started', name: 'open' },
    { type: 'text.delta', text: reply },
  ])
  const frames = []
  const handle = runtime.connect(sessionId, frame => frames.push(frame))
  const run = await runtime.run(sessionId, '核验', { wait: true, settlement: { todoId, stage: 'build' } })
  handle.close()
  assert.equal(run.status, 'completed')
  assert.deepEqual(frames.find(f => f.event === 'tool.started').input, input)
  assert.equal(frames.find(f => f.event === 'tool.completed').result.text, text)
  assert.equal(runtime.getOutboxEntry(run.run_id).payload.toolCallsCount, 3)
  const raw = runtime.db.prepare("SELECT tool_calls FROM messages WHERE role = 'assistant'").get().tool_calls
  const before = bytes([
    { id: 'one', name: 'search', input, result: { text } },
    { id: 'two', name: 'read', input: '目录', result: null, error: '失败'.repeat(500) },
    { id: `${run.run_id}:tool-2`, name: 'open', result: null },
  ])
  t.diagnostic(`三次调用原结构 ${before} 字节，实际落库 ${Buffer.byteLength(raw)} 字节`)
  assert.ok(Buffer.byteLength(raw) < before / 100)
  assert.deepEqual(JSON.parse(raw), [
    { id: 'one', name: 'search', input: [...JSON.stringify(input)].slice(0, 200).join(''), resultBytes: Buffer.byteLength(text), error: null },
    { id: 'two', name: 'read', input: '目录', resultBytes: 0, error: '失败'.repeat(100) },
    { id: `${run.run_id}:tool-2`, name: 'open', input: '', resultBytes: 0, error: null },
  ])
  const page = runtime.messages(sessionId)
  assert.deepEqual(page.messages.at(-1).tool_calls, JSON.parse(raw))
  assert.equal(page.truncated, undefined)
})

test('#330 末轮结算跨越超大记录，保留新旧调用计数且不借用前轮证据', async t => {
  const { runtime, core, sessionId, todoId, add } = fixture(t)
  const legacy = JSON.stringify([{ name: 'old', result: { text: '原文'.repeat(100_000) } }])
  add('previous', '上轮', { calls: legacy })
  add('user', '这轮', { role: 'user' })
  add('old', '已读', { calls: legacy })
  add('invalid', '', { calls: '{' })
  add('summary', reply, { calls: JSON.stringify([{ id: 'a', resultBytes: 5 }, { id: 'b', error: '失败' }]), reasoning: '思考'.repeat(100_000) })
  const settle = async runId => {
    // 旧 outbox 没有 reply 与 toolCallsCount，走真实的末轮回读和充分性判定。
    runtime.commitExternalOutbox({ runId, sessionId, todoId, terminalKind: 'completed', payload: { stage: 'build' } })
    await core.orchestrator.flushPendingTodoOutbox({ todoId })
    return core.db.getTodo(todoId).deliverable
  }
  const first = await settle('first')
  assert.equal(first.toolCalls, 3)
  assert.equal(first.delivered, true)
  assert.equal(first.text, reply)
  core.db.updateTodo(todoId, { phase: 'building' })
  add('next', '下一轮', { role: 'user' })
  add('answer', reply)
  const next = await settle('next')
  assert.equal(next.toolCalls, 0)
  assert.equal(next.reason, 'no_evidence')
  assert.equal(runtime.db.prepare("SELECT tool_calls FROM messages WHERE id = 'old'").get().tool_calls, legacy)

  // 证据恰在展示页会截掉的回复末尾。结算仍须使用完整回复。
  core.db.updateTodo(todoId, { phase: 'building' })
  add('last', '核对来源', { role: 'user' })
  add('long', reply.repeat(4000) + '参考 README.md。')
  assert.equal(runtime.messages(sessionId, { limit: 1, tail: true }).truncated, true)
  const last = await settle('long')
  assert.equal(last.toolCalls, 0)
  assert.equal(last.delivered, true)
})

test('#330 messages 按字节限制正向和尾页，页内顺序、偏移及省略条数可核对', t => {
  const { runtime, sessionId, add } = fixture(t)
  for (let i = 0; i < 6; i++) add(String(i), '文'.repeat(60_000))
  for (const tail of [false, true]) {
    const ids = []
    let offset = 0
    for (;;) {
      const page = runtime.messages(sessionId, { limit: 5, offset, tail })
      assert.ok(bytes(page) <= budget)
      const n = page.messages.length
      assert.ok(n > 0)
      const omitted = Math.min(5, 6 - offset) - n
      if (omitted) {
        assert.equal(page.truncated, true)
        assert.equal(page.omittedMessages, omitted)
        assert.match(page.truncationNote, /已截断.*省略/)
      } else assert.equal(page.truncated, undefined)
      assert.equal(page.total, 6)
      assert.equal(page.offset, tail ? 6 - offset - n : offset)
      assert.equal(page.hasMore, offset + n < 6)
      ids[tail ? 'unshift' : 'push'](...page.messages.map(m => m.id))
      offset += n
      if (!page.hasMore) break
    }
    assert.deepEqual(ids, ['0', '1', '2', '3', '4', '5'])
  }
})

test('#330 messages 单条超限也能翻页，保留可读正文并标明省略量，不改写历史工具记录', async t => {
  const { runtime, core, sessionId, todoId, add } = fixture(t)
  const legacy = JSON.stringify([{ result: { text: '历史'.repeat(120_000) } }])
  add('legacy', reply, { calls: legacy })
  add('huge', '原文📚"\\\n'.repeat(90_000), { reasoning: '思考'.repeat(120_000) })
  const first = runtime.messages(sessionId, { limit: 1 })
  assert.ok(bytes(first) <= budget)
  assert.equal(first.truncated, true)
  assert.equal(first.messages[0].content, reply)
  assert.equal(first.hasMore, true)
  assert.equal(runtime.db.prepare("SELECT tool_calls FROM messages WHERE id = 'legacy'").get().tool_calls, legacy)
  const page = runtime.messages(sessionId, { offset: 1 })
  assert.ok(bytes(page) <= budget)
  assert.equal(page.truncated, true)
  assert.equal(page.hasMore, false)
  assert.match(page.truncationNote, /已截断.*\d+.*字节/)
  assert.ok(page.messages[0].content.startsWith('原文📚'))
  assert.ok(page.messages[0].content.isWellFormed())
  const data = await core.dispatchRpc('get-todo-conversation', { todoId, limit: 1 })
  assert.ok(bytes(data) <= budget)
  assert.equal(data.truncated, true)
  assert.equal(data.totalMessages, 2)
  assert.match(data.truncationNote, /已截断/)
})

test('#330 整卡会话累计两侧分页和合并时省略的条数，正常 limit 不记为截断', async t => {
  const { core, sessionId, reviewSessionId, todoId, add } = fixture(t)
  for (const sid of [sessionId, reviewSessionId]) {
    for (let i = 0; i < 5; i++) add(sid + i, '旧'.repeat(60_000), { sid })
    add(sid + '5', '新', { sid })
  }
  const read = limit => core.dispatchRpc('get-todo-conversation', { todoId, limit })
  const small = await read(1)
  assert.equal(small.truncated, undefined)
  assert.deepEqual([small.totalMessages, small.totalReviewMessages], [6, 6])
  const page = await read(5)
  assert.ok(bytes(page) <= budget)
  assert.equal(page.truncated, true)
  assert.equal(page.omittedMessages, 5 - page.messages.length)
  assert.equal(page.omittedReviewMessages, 5 - page.reviewMessages.length)
  assert.ok(page.omittedMessages > 0 && page.omittedReviewMessages > 0)
  assert.match(page.truncationNote, /构建消息.*审查消息/)
})

test('#330 会话合并预算覆盖构建、审查和运行中快照，两侧最新回复都可见', async t => {
  const { runtime, core, sessionId, reviewSessionId, todoId, add } = fixture(t)
  for (const sid of [sessionId, reviewSessionId]) {
    add(sid + '-old', '旧'.repeat(100_000), { sid })
    add(sid + '-new', '最新回复', { sid })
  }
  const read = () => core.dispatchRpc('get-todo-conversation', { todoId })
  for (const running of [false, true]) {
    if (running) {
      const live = { running, text: '进度'.repeat(100_000), reasoning: '思考'.repeat(100_000), tools: [{ name: '工具'.repeat(100_000) }] }
      t.mock.method(runtime, 'getSession', () => ({ live }))
    }
    const data = await read()
    assert.ok(bytes(data) <= budget)
    assert.equal(data.truncated, true)
    assert.match(data.truncationNote, /已截断.*省略/)
    assert.deepEqual([data.totalMessages, data.totalReviewMessages], [2, 2])
    assert.equal(data.omittedMessages, 2 - data.messages.length)
    assert.equal(data.omittedReviewMessages, 2 - data.reviewMessages.length)
    assert.equal(data.messages.at(-1).content, '最新回复')
    assert.equal(data.reviewMessages.at(-1).content, '最新回复')
    if (running) {
      assert.ok(data.live.text.startsWith('进度'))
      assert.ok(data.reviewLive.text.startsWith('进度'))
      assert.match(data.truncationNote, /字节/)
    }
  }
})

test('#330 会话和任务卡的超长元数据也计入预算', async t => {
  const { runtime, core, add } = fixture(t)
  const huge = '目'.repeat(180_000)
  const { id } = runtime.createSession({ cwd: huge })
  add('metadata', reply, { sid: id })
  const page = runtime.messages(id)
  assert.ok(bytes(page) <= budget)
  assert.equal(page.session.id, id)
  assert.equal(page.messages[0].content, reply)
  assert.match(page.truncationNote, /已截断.*字节/)
  const todo = core.db.createTodo({ id: huge, projectId: 'p', sessionId: id, title: '元数据' })
  const data = await core.dispatchRpc('get-todo-conversation', { todoId: todo.id })
  assert.ok(bytes(data) <= budget)
  assert.equal(data.truncated, true)
  assert.match(data.truncationNote, /已截断.*字节/)
  assert.equal(data.messages[0].content, reply)
})

test('#330 MCP 完整 HTTP 响应计入 JSON 二次转义，超限明确告知，正常结果保持原样', async t => {
  const { core, todoId, add, defer } = fixture(t)
  const bridge = createMcpBridge({ tools: core.tools, makeRun: identity => ({ identity }) })
  await bridge.listen(0)
  defer(() => bridge.close())
  const url = bridge.urlFor(bridge.issueToken({ sessionId: 'chief' }))
  const read = async (args = {}) => {
    const params = { name: 'get_todo_conversation', arguments: { todo_id: todoId, ...args } }
    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 'request-330', method: 'tools/call', params }),
    })
    assert.equal(res.status, 200)
    const body = await res.text()
    t.diagnostic(`完整 HTTP 响应 ${Buffer.byteLength(body)} 字节`)
    assert.ok(Buffer.byteLength(body) <= budget)
    const { result } = JSON.parse(body)
    assert.equal(result.isError, false)
    return JSON.parse(result.content[0].text)
  }
  add('normal', reply)
  const small = await read()
  assert.equal(small.truncated, undefined)
  assert.equal(small.messages[0].content, reply)
  const escaped = '"\\'.repeat(100_000)
  assert.ok(bytes(escaped) < budget && bytes(JSON.stringify(escaped)) > budget)
  add('large', escaped)
  const data = await read()
  assert.equal(data.truncated, true)
  assert.match(data.truncationNote, /已截断.*省略/)
  assert.equal(data.totalMessages, 2)
  assert.equal(data.messages.at(-1).id, 'large')
  const direct = await core.tools.get('get_todo_conversation').execute({ todo_id: todoId })
  t.diagnostic(`工具直接返回值 ${bytes(direct)} 字节`)
  assert.ok(bytes(direct) <= budget)
  assert.deepEqual(direct.data, data)
  assert.equal(direct.content, JSON.stringify(data))

  // #443 The prompts of the workbench are folded unless asked for. The byte budget holds either way.
  const prompt = `任务书开头${'甲'.repeat(3000)}任务书结尾`
  add('prompt', prompt, { role: 'user' })
  const folded = await read()
  assert.equal(folded.promptTruncated, 1)
  assert.equal(folded.messages.at(-1).content, `${prompt.slice(0, 300)}\n…[省略 ${prompt.length - 500} 字]…\n${prompt.slice(-200)}`)
  const whole = await read({ include_prompts: true })
  assert.equal(whole.promptTruncated, undefined)
  assert.equal(whole.messages.at(-1).content, prompt)
  const both = await core.tools.get('get_todo_conversation').execute({ todo_id: todoId })
  assert.ok(bytes(both) <= budget)
  assert.deepEqual(both.data, whole, 'data keeps the whole prompt')
})
