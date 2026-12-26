// @tier integration @area todos cards knowledge topics runtime engine
// #443 A read tool sends the model a summary that says what it left out, and the whole text when asked for it. `data`,
// read by callers in this process, stays whole either way.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { NATIVE_MCP_TOOL_NAMES, registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { buildMemoryHome } from '../src/core/memory-home.mjs'
import { buildAutomatedWakePrompt } from '../src/core/prompts.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const T0 = 1_790_000_000_000
const SHA = { base: 'a'.repeat(40), head: 'b'.repeat(40) }
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
// Quotes and line breaks, because JSON escaping counts towards the text the model receives.
const filler = chars => '第 1 步：改动 "mcp-tools"，保留 data\n'.repeat(Math.ceil(chars / 20)).slice(0, chars)
const sample = (count, make) => Array.from({ length: count }, (_, i) => make(i))
const plain = value => JSON.parse(JSON.stringify(value))

const hunk = (file, rows) => sample(rows, n => `+  const row${n} = compute(${file}, ${n}) // HUNK-BODY`).join('\n')
const files = (count, rows) => sample(count, i => ({ path: `src/core/module-${i}.mjs`, status: 'M', additions: rows, deletions: 5, hunk: hunk(i, rows) }))
const DRIFT = {
  available: true, baseBranch: 'main', recordedBaseSha: SHA.base, baseTipSha: SHA.base, headSha: SHA.head, ahead: 1, behind: 2,
  status: 'diverged', mergeable: false, conflictCount: 1, conflictFiles: ['src/a.mjs'], notice: '基准分支 main 已前进 2 提交',
}

const heavyCard = () => ({
  spec: filler(15_000),
  progress: '正在跑门禁',
  lastError: filler(2000),
  baseSha: SHA.base, branchName: 'infinite-code/proj-sample-443', reviewSha: SHA.head,
  diffs: files(20, 200),
  diffStat: { files: 20, additions: 4000, deletions: 100, headSha: SHA.head },
  buildChat: [
    ...sample(238, i => ({ role: 'run', kind: 'tool', at: T0 + i, name: 'Bash', args: filler(200), out: `TOOL-OUT ${filler(300)}` })),
    { role: 'assistant', at: T0 + 300, text: `倒数第二条 ${filler(5000)}` },
    { role: 'reviewer', at: T0 + 301, text: '最后一条' },
    { role: 'run', kind: 'tool', at: T0 + 302, name: 'Bash', args: 'ls', out: 'TOOL-OUT' },
  ],
  timeline: sample(60, i => ({ at: T0 + i, kind: 'gate', event: `事件 ${i}：${filler(500)}`, args: `ARGS ${filler(2000)}` })),
  plan: { text: `方案 ${filler(9000)}`, proposedAt: T0 },
  acceptance: sample(6, i => ({ item: `验收 ${i}`, result: 'pass', evidence: filler(200) })),
  agentTodos: sample(30, i => ({ content: `步骤 ${i} ${filler(100)}`, status: 'completed' })),
  testGate: {
    executed: true, exitCode: 1, durationMs: 81_234, headSha: SHA.head, scope: 'full', summary: filler(1500),
    outputTail: `GATE-TAIL ${filler(2900)}`, failureCount: 9, failures: sample(8, i => `失败用例 ${i}`), baseDrift: DRIFT,
  },
  review: { verdict: 'CHANGES_REQUESTED', headSha: SHA.head, reviewerAgentId: 'agent-reviewer', reviewedAt: T0, summary: filler(2000) },
  deliverable: { delivered: false, reason: 'no_evidence', hint: '补充命令输出', text: filler(16_000), workspaceDir: '/workspace/adhoc/443' },
})

function setup(t, stubs = {}) {
  const { root, defer } = tempDir(t, 'ic-k443-read-')
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'), startupRecovery: false, drainOnStartup: false, log: quiet,
  })
  defer(() => core.dispose())
  const { db } = core
  const project = db.createProject({ name: 'sample', testCommand: 'npm test' })
  const topic = db.createTopic({ title: '摘要', projectId: project.id })
  db.updateTopic(topic.id, { sessionId: 'chief' })
  const { id } = db.createTodo({ projectId: project.id, topicId: topic.id, title: '重型卡', kind: 'code' })
  const todo = db.updateTodo(id, { ...heavyCard(), phase: 'review', sessionId: 'worker', agentId: 'agent-builder' })
  const tools = registerNativeMcpTools(Object.assign(Object.create(core.orchestrator), stubs))
  const call = (name, args = {}, sessionId = 'chief') => tools.get(name).execute(args, { identity: { sessionId } })
  /** What the model reads, next to what the tool returned before the summary. */
  const read = async (name, args, sessionId) => {
    const { ok, data, content, error } = await call(name, args, sessionId)
    assert.equal(ok, true, error)
    return { data, content, sent: JSON.parse(content.split('\n\n')[0]) }
  }
  const report = (label, before, content) => t.diagnostic(`${label}: ${JSON.stringify(before).length} -> ${content.length} characters`)
  return { core, db, project, topic, todo, tools, call, read, report }
}

test('#443 get_todo_detail 默认只回摘要并写明省略了什么，include 按需补回全文，data 不变', async t => {
  const ctx = setup(t)
  const { todo, read, report } = ctx
  const args = { todo_id: todo.id }
  const { data, content, sent } = await read('get_todo_detail', args)
  report('get_todo_detail (failed gate, every field at its limit)', data, content)
  assert.ok(content.length < 32_000, `${content.length} characters`)
  assert.doesNotMatch(content, /HUNK-BODY|TOOL-OUT|ARGS/)
  assert.deepEqual(data, (await ctx.core.dispatchRpc('get-todo-detail', { todoId: todo.id })), 'data is what the RPC answers')
  assert.equal(data.todo.diffs[0].hunk, todo.diffs[0].hunk)

  const card = sent.todo
  assert.equal(sent.todoId, todo.id)
  for (const key of ['id', 'number', 'title', 'projectId', 'topicId', 'phase', 'kind', 'agentId', 'branchName', 'baseBranch', 'baseSha', 'mergeCommitSha',
    'reviewSha', 'sessionId', 'reworkCount', 'failedCount', 'progress', 'lastError', 'acceptance', 'agentTodos', 'diffStat']) {
    assert.deepEqual(card[key], todo[key], key)
  }
  assert.ok(card.spec.length <= 2000 && todo.spec.startsWith(card.spec.slice(0, -1)))
  assert.deepEqual([card.specChars, card.buildChatCount], [15_000, 241])
  assert.deepEqual(card.diffs, todo.diffs.map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions })))
  assert.deepEqual(card.timeline.map(e => e.at), todo.timeline.slice(-15).map(e => e.at))
  for (const entry of card.timeline) assert.ok(Object.keys(entry).join() === 'at,kind,event' && entry.event.length <= 300)
  assert.deepEqual(card.buildChat.map(e => [e.at, e.role]), [[T0 + 300, 'assistant'], [T0 + 301, 'reviewer']])
  assert.equal(card.buildChat[0].text.length, 500)
  assert.ok(card.plan.text.length <= 2000)
  assert.deepEqual([card.review.verdict, card.review.approved, card.review.summaryChars], ['CHANGES_REQUESTED', false, 2000])
  assert.deepEqual([card.deliverable.text.length, card.deliverable.workspaceDir, card.deliverable.reason], [2000, '/workspace/adhoc/443', 'no_evidence'])
  // A failed gate brings the end of its output: no single include part carries it.
  const { testGate } = card
  assert.deepEqual([testGate.configured, testGate.passed, testGate.exitCode, testGate.failures.length, testGate.baseDrift.behind], [true, false, 1, 5, 2])
  assert.equal(testGate.outputTail, todo.testGate.outputTail)
  for (const note of [/spec 后 13000 字（传 include:\['spec'\]/, /20 个文件的差异正文 \d+ 字符（传 include:\['diffs'\]/, /timeline 45 条/, /buildChat 239 条/, /实施方案后 \d+ 字（传 include:\['all'\]/]) {
    assert.match(card.omitted, note)
  }

  // One part at a time, the others stay summaries.
  for (const [part, key] of [['spec', 'spec'], ['diffs', 'diffs'], ['timeline', 'timeline'], ['build_chat', 'buildChat']]) {
    const { todo: whole } = (await read('get_todo_detail', { ...args, include: [part] })).sent
    for (const other of ['spec', 'diffs', 'timeline', 'buildChat']) {
      assert.deepEqual(whole[other], plain(other === key ? todo[other] : card[other]), `include ${part}: ${other}`)
    }
    assert.ok(!whole.omitted.includes(`'${part}'`), whole.omitted)
  }
  const two = (await read('get_todo_detail', { ...args, include: ['spec', 'diffs'] })).sent.todo
  assert.deepEqual([two.spec, two.diffs], [todo.spec, todo.diffs])
  const all = await read('get_todo_detail', { ...args, include: ['all'] })
  assert.equal(all.content, JSON.stringify(all.data))
  assert.deepEqual(all.sent.todo.testGate, todo.testGate)

  // The same card once its gate has passed: no plan to confirm, no error to look into.
  ctx.db.updateTodo(todo.id, { plan: null, lastError: '', testGate: { ...todo.testGate, exitCode: 0, failures: [], failureCount: 0 } })
  const passed = await read('get_todo_detail', args)
  report('get_todo_detail (passed gate)', passed.data, passed.content)
  assert.ok(passed.content.length < 30_000, `${passed.content.length} characters`)
  assert.deepEqual([passed.sent.todo.testGate.passed, 'outputTail' in passed.sent.todo.testGate], [true, false])

  for (const include of ['spec', ['hunks'], [null]]) {
    const refused = await ctx.call('get_todo_detail', { ...args, include })
    assert.equal(refused.ok, false)
    assert.match(refused.error, /spec \/ diffs \/ timeline \/ build_chat \/ all/)
  }
})

test('#443 get_todo_detail：详情整体超出传输预算被裁时，include 仍取到卡上的全文；文件过多只列前 200 个', async t => {
  const { db, todo, read } = setup(t)
  // Over 500 KB in all, so the detail itself loses hunks, and its spec is cut to 4000 characters.
  db.updateTodo(todo.id, { buildChat: sample(24, i => ({ role: 'assistant', at: T0 + i, text: '长'.repeat(12_000) })) })
  const spec = await read('get_todo_detail', { todo_id: todo.id, include: ['spec', 'diffs'] })
  assert.ok(spec.data.todo.spec.length <= 4000, 'the detail is over its budget')
  assert.equal(spec.sent.todo.spec, todo.spec)
  assert.deepEqual(spec.sent.todo.diffs, todo.diffs)

  db.updateTodo(todo.id, { buildChat: [], diffs: files(260, 1) })
  const { sent, content } = await read('get_todo_detail', { todo_id: todo.id })
  assert.equal(sent.todo.diffs.length, 200)
  assert.match(sent.todo.omitted, /未列出的 60 个文件/)
  assert.ok(content.length < 50_000, `${content.length} characters`)
})

test('#443 get_todo_detail：没有可省略内容的小卡不虚报省略，待答问题只留标题与选项', async t => {
  const { db, project, topic, read, call } = setup(t)
  const { id } = db.createTodo({ projectId: project.id, topicId: topic.id, title: '小卡', spec: '改一行', kind: 'code' })
  const small = (await read('get_todo_detail', { todo_id: id })).sent.todo
  assert.deepEqual([small.spec, small.specChars, small.diffs, small.timeline.length > 0, small.deliverable], ['改一行', 3, [], true, null])
  assert.deepEqual(small.testGate, { configured: true, executed: false, passed: false, exitCode: null })
  assert.deepEqual(small.review, { present: false })
  assert.doesNotMatch(small.omitted, /未返回/)

  db.updateTodo(id, { phase: 'building', sessionId: 'asking' })
  const asked = await call('ask_user', {
    todo_id: id, title: '选哪个方案', why: filler(1500), body: `QUESTION-BODY ${filler(5000)}`,
    questions: sample(3, q => ({ id: `q${q}`, prompt: `第 ${q} 题`, options: sample(3, o => ({ id: `q${q}o${o}`, label: `选项 ${o}`, pro: `PRO-BODY ${filler(200)}` })) })),
  }, 'asking')
  assert.equal(asked.ok, true, asked.error)
  const { content, sent: { todo: { question } } } = await read('get_todo_detail', { todo_id: id })
  assert.doesNotMatch(content, /QUESTION-BODY|PRO-BODY/)
  assert.deepEqual([question.title, question.questionCount, question.cardId], ['选哪个方案', 3, asked.data.card.id])
  assert.deepEqual(question.options.map(o => o.id), ['q0o0', 'q0o1', 'q0o2'])
})

test('#443 get_todo_conversation 默认折叠长 user 消息，include_prompts 取全文，其他角色与短消息不动', async t => {
  const prompt = `任务书开头${filler(8000)}任务书结尾`
  const message = (id, role, content) => ({ id, role, content, reasoning: null, tool_calls: null, timestamp: T0 })
  const conversation = {
    todoId: 'td-x', sessionId: 'worker', reviewSessionId: 'reviewer', totalMessages: 5, totalReviewMessages: 2,
    messages: [
      message('u1', 'user', prompt), message('a1', 'assistant', `回复 ${filler(900)}`), message('u2', 'user', '五'.repeat(500)),
      message('u3', 'user', '六'.repeat(501)), message('u4', 'user', `${'😀'.repeat(4000)}x`),
    ],
    reviewMessages: [message('r1', 'user', prompt), message('r2', 'assistant', 'VERDICT: APPROVED')],
  }
  const { read, report } = setup(t, { getTodoConversation: async () => conversation })
  const { data, content, sent } = await read('get_todo_conversation', { todo_id: 'td-x' })
  report('get_todo_conversation', data, content)
  assert.equal(data, conversation, 'data is what the kernel returned')
  assert.ok(content.length < JSON.stringify(conversation).length * 0.4, `${content.length} characters`)
  assert.ok(content.isWellFormed())
  const [first, reply, short, edge] = sent.messages
  assert.equal(first.content, `${prompt.slice(0, 300)}\n…[省略 ${prompt.length - 500} 字]…\n${prompt.slice(-200)}`)
  assert.deepEqual([reply, short], [conversation.messages[1], conversation.messages[2]])
  assert.match(edge.content, /…\[省略 1 字\]…/)
  assert.equal(sent.reviewMessages[0].content, first.content)
  assert.deepEqual(sent.reviewMessages[1], conversation.reviewMessages[1])
  assert.equal(sent.promptTruncated, 4)
  assert.match(sent.promptNote, /include_prompts:true/)

  const whole = await read('get_todo_conversation', { todo_id: 'td-x', include_prompts: true })
  assert.deepEqual(whole.sent, conversation)
})

test('#443 get_todo_diff：正文少时照常返回，超出 30000 字符只列文件，paths 与 include_hunks 取回正文', async t => {
  let snapshot
  const { read, call, report } = setup(t, { refreshTodoDiff: async () => snapshot })
  const at = (total, count = 2) => ({ todoId: 'td-x', diffs: sample(count, i => ({ path: `f${i}`, status: 'M', additions: 1, deletions: 0, hunk: 'x'.repeat(total / count) })), diffStat: { files: count, additions: count, deletions: 0 }, headSha: SHA.head, baseDrift: DRIFT })
  snapshot = at(30_000)
  assert.deepEqual((await read('get_todo_diff', { todo_id: 'td-x' })).sent, snapshot, 'at the limit nothing changes')
  snapshot = at(30_002)
  assert.match((await read('get_todo_diff', { todo_id: 'td-x' })).sent.hunksOmitted, /差异共 30002 字符/)

  snapshot = { todoId: 'td-x', diffs: files(20, 200), diffStat: { files: 20, additions: 4000, deletions: 100 }, headSha: SHA.head, baseDrift: DRIFT }
  const { data, content, sent } = await read('get_todo_diff', { todo_id: 'td-x' })
  report('get_todo_diff', data, content)
  assert.equal(data, snapshot)
  assert.ok(content.length < 5000, `${content.length} characters`)
  assert.deepEqual(sent.diffs[3], { path: 'src/core/module-3.mjs', status: 'M', additions: 200, deletions: 5, hunkChars: snapshot.diffs[3].hunk.length })
  assert.equal(sent.diffs.length, 20)
  assert.deepEqual([sent.diffStat, sent.baseDrift, sent.headSha], [snapshot.diffStat, DRIFT, SHA.head])
  assert.match(sent.hunksOmitted, /已省略正文，传 include_hunks:true 或指定 paths 查看/)

  assert.deepEqual((await read('get_todo_diff', { todo_id: 'td-x', include_hunks: true })).sent, snapshot)
  assert.deepEqual((await read('get_todo_diff', { todo_id: 'td-x', paths: [] })).sent, sent)
  const picked = (await read('get_todo_diff', { todo_id: 'td-x', paths: ['src/core/module-3.mjs', 'nope.mjs'] })).sent
  assert.deepEqual(picked.diffs, [snapshot.diffs[3]])
  assert.deepEqual(picked.missingPaths, ['nope.mjs'])
  assert.equal((await call('get_todo_diff', { todo_id: 'td-x', paths: 'src/core/module-3.mjs' })).ok, false)

  // One huge file is still cut when it is picked, and whole when its text is asked for.
  snapshot = at(70_000, 1)
  const huge = (await read('get_todo_diff', { todo_id: 'td-x', paths: ['f0'] })).sent.diffs[0]
  assert.equal(huge.hunkChars, 70_000)
  assert.match(huge.hunk, /^x{60000}\n…\[省略 10000 字符，传 include_hunks:true 看全文\]$/)
  assert.deepEqual((await read('get_todo_diff', { todo_id: 'td-x', paths: ['f0'], include_hunks: true })).sent.diffs, snapshot.diffs)
})

test('#443 list_memories 默认 50 条预览并可翻到底，query 保留命中片段，全文只在 get_memory', async t => {
  const { db, project, read, call, report } = setup(t)
  for (let i = 0; i < 160; i++) {
    db.saveMemory({
      id: `mem-${i}`, scope: 'project', scopeId: project.id, category: 'convention',
      title: `第 ${i} 条约定${'题'.repeat(80)}`, content: `${filler(1500)} FULL-BODY ${i % 2 ? 'retry_ms' : ''}`,
    })
  }
  const first = await read('list_memories', {})
  const everything = db.listMemories({})
  report('list_memories', { memories: everything }, first.content)
  assert.ok(first.content.length < 20_000, `${first.content.length} characters`)
  assert.doesNotMatch(first.content, /FULL-BODY/)
  assert.deepEqual([first.sent.total, first.sent.returned, first.sent.hasMore, first.sent.nextOffset], [160, 50, true, 50])
  assert.deepEqual(Object.keys(first.sent.memories[0]), ['id', 'title', 'category', 'scope', 'scopeId', 'status', 'updatedAt', 'preview'])
  assert.ok(first.sent.memories.every(m => m.preview.length === 120))
  assert.deepEqual(first.data.memories, everything.slice(0, 50), 'data has the whole rows of this page')

  const seen = []
  let pages = 0
  for (let offset = 0; offset !== null; pages++) {
    const { sent } = await read('list_memories', { offset })
    seen.push(...sent.memories.map(m => m.id))
    offset = sent.nextOffset
  }
  assert.equal(pages, 4)
  assert.deepEqual(seen, everything.map(m => m.id), 'every memory once, in order')

  const hits = await read('list_memories', { query: 'retry_ms', limit: 30, offset: 60 })
  assert.deepEqual([hits.sent.total, hits.sent.returned, hits.sent.hasMore, hits.sent.nextOffset], [80, 20, false, null])
  assert.match(hits.sent.memories[0].snippet, /retry_ms/)
  assert.deepEqual(hits.sent.memories[0].matchedFields, ['content'])
  assert.equal((await read('list_memories', { limit: 200 })).sent.returned, 160)
  assert.match((await read('get_memory', { memory_id: seen[50] })).sent.memory.content, /FULL-BODY/)
  for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { offset: -1 }, { offset: '50' }]) {
    assert.equal((await call('list_memories', bad)).ok, false, JSON.stringify(bad))
  }
})

test('#443 list_cards 只回数量与摘要，题目与正文留给 get_card', async t => {
  const { project, topic, read, call, report } = setup(t)
  const asked = await call('ask_user', {
    topic_id: topic.id, title: `请拍板${filler(150)}`, why: filler(1500), body: `CARD-BODY ${filler(6000)}`,
    questions: sample(4, q => ({
      id: `q${q}`, prompt: `PROMPT-BODY ${filler(500)}`, options: sample(3, o => ({ id: `q${q}o${o}`, label: `选项 ${o}`, pro: `PRO-BODY ${filler(200)}` })),
    })),
  })
  assert.equal(asked.ok, true, asked.error)
  const { data, content, sent } = await read('list_cards', { project_id: project.id })
  report('list_cards', data, content)
  assert.doesNotMatch(content, /CARD-BODY|PROMPT-BODY|PRO-BODY/)
  assert.equal(data.cards[0].questions.length, 4, 'data keeps the whole card')
  const [card] = sent.cards
  assert.deepEqual(Object.keys(card), ['id', 'kind', 'status', 'title', 'summary', 'todoId', 'topicId', 'questionCount', 'optionCount', 'evidenceCount', 'updatedAt'])
  assert.deepEqual([card.id, card.kind, card.status, card.topicId, card.questionCount, card.optionCount, card.evidenceCount],
    [asked.data.card.id, 'decision', 'open', topic.id, 4, 12, 0])
  assert.ok(card.title.length <= 120 && card.summary.length <= 200)
  assert.deepEqual([sent.counts, sent.hasMore, sent.nextCursor], [data.counts, data.hasMore, data.nextCursor])
  assert.match(sent.omitted, /get_card/)
  assert.match((await read('get_card', { card_id: card.id })).content, /PROMPT-BODY/)
})

test('#443 list_agents 默认不带 systemPrompt、完整 description 与接口地址，full 才返回', async t => {
  const { db, read, report } = setup(t)
  const description = `擅长后端。${'说'.repeat(160)}DESCRIPTION-TAIL`
  const { id } = db.saveAgent({
    name: '主程', role: 'builder', harness: 'hermes-acp', model: 'model-a', baseUrl: 'https://example.invalid/BASE-URL', description,
    systemPrompt: `PROMPT-BODY ${filler(3000)}`,
    modelConfigs: [{ id: 'cfg-1', label: '首选', harness: 'hermes-acp', model: 'model-a', effort: 'high', baseUrl: 'https://example.invalid/BASE-URL' }],
  })
  const { data, content, sent } = await read('list_agents', {})
  report('list_agents', data, content)
  assert.doesNotMatch(content, /PROMPT-BODY|DESCRIPTION-TAIL|BASE-URL|"systemPrompt"/)
  const agent = sent.agents.find(a => a.id === id)
  assert.deepEqual([agent.name, agent.role, agent.harness, agent.model, agent.concurrentCapable, agent.ownedProjects, agent.crossFamilyReview], ['主程', 'builder', 'hermes-acp', 'model-a', true, [], true])
  assert.ok(agent.description.length <= 160 && description.startsWith(agent.description.slice(0, -1)))
  assert.deepEqual([agent.descriptionTruncated, agent.descriptionChars], [true, description.length])
  assert.deepEqual(agent.modelConfigs, [{ id: 'cfg-1', label: '首选', harness: 'hermes-acp', model: 'model-a', effort: 'high' }])
  assert.ok(sent.agents.filter(a => a.id !== id).every(a => !('descriptionTruncated' in a)), 'short descriptions are whole')

  const full = await read('list_agents', { full: true })
  assert.equal(full.content, JSON.stringify(full.data))
  assert.deepEqual([full.sent.agents.find(a => a.id === id).description, data.agents.find(a => a.id === id).description], [description, description])
  assert.match(full.content, /PROMPT-BODY/)
})

test('#443 write_todos 只回显一份清单', async t => {
  const { db, todo, read, report } = setup(t)
  db.updateTodo(todo.id, { phase: 'building' })
  const todos = sample(30, i => ({ content: `步骤 ${i} ${'做'.repeat(150)}`, status: i ? 'pending' : 'in_progress' }))
  const { data, content, sent } = await read('write_todos', { todos }, 'worker')
  report('write_todos', data, content)
  assert.deepEqual(sent, { ok: true, todoId: todo.id, todos, progress: todos[0].content, summary: { pending: 29, inProgress: 1, completed: 0, total: 30 } })
  assert.equal(content.split('步骤 7 ').length, 2)
  assert.deepEqual(data.state, { todos })
})

test('#443 工具仍为 53 个；新参数都可选；唤醒提示与记忆首页先指向快照和检索', t => {
  const { tools } = setup(t)
  assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53)
  assert.deepEqual([...tools.keys()], [...NATIVE_MCP_TOOL_NAMES])
  for (const [name, keys] of [
    ['get_todo_detail', ['include']], ['get_todo_conversation', ['include_prompts']], ['get_todo_diff', ['paths', 'include_hunks']],
    ['list_memories', ['limit', 'offset']], ['list_agents', ['full']],
  ]) {
    const { inputSchema } = tools.get(name)
    for (const key of keys) assert.ok(inputSchema.properties[key] && !inputSchema.required?.includes(key), `${name}.${key}`)
  }

  const wake = (trigger, todo = {}) => buildAutomatedWakePrompt({ trigger, todo: { id: 'td-1', number: 1, title: '卡', kind: 'code', phase: 'review', ...todo } })
  const mergeGate = { executed: true, exitCode: 1, stage: 'merge' }
  for (const text of [wake('gate_failed'), wake('gate_failed', { testGate: mergeGate }), wake('build_completed', { kind: 'research' })]) {
    assert.match(text, /先调 `get_delivery_snapshot`.*`get_todo_detail`（默认摘要，传 `include` 取原文）/)
  }
  for (const text of [wake('build_completed', { kind: 'research' }), wake('review_inconclusive')]) {
    assert.match(text, /`get_todo_conversation`（默认已折叠平台长提示词，查提示词原文传 `include_prompts`）/)
  }

  const row = { id: 'mem-1', scope: 'global', category: 'convention', title: '约定', content: '正文', status: 'approved', updatedAt: 1 }
  assert.match(buildMemoryHome([row], { env: {} }).text, /按关键词 `list_memories\(query\)` 检索，再用 `get_memory\(memory_id\)` 读取全文/)
})
