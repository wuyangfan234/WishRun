// @tier integration @area topics settings
// #73 总管回复长度纪律：提示词硬性纪律 + save_document 工具（第 39 个）+ 每条回复 charCount/overLength 软打标
// + /api/documents/:id 原文路由 + 前端文档引用解析。所有断言都打真实入口：真 createCoreEngine、真 createMcpBridge
// HTTP JSON-RPC、真 createStandaloneServer；运行时用内存假 runtime（只记录 prompt，结束由测试触发）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { MAX_DOCUMENT_CONTENT_CHARS } from '../src/core/diff-budget.mjs'
import { buildChiefInstructions, buildReplyDisciplineReminder, REPLY_DISCIPLINE_HEADING } from '../src/core/prompts.mjs'
import {
  DEFAULT_CHIEF_REPLY_MAX_CHARS,
  buildReplyLengthMeta,
  countReplyChars,
  documentReference,
  extractDocumentRefs,
  normalizeChiefReplyMaxChars,
  parseDocumentHref,
} from '../src/shared/reply-length.mjs'
import { parseCharCountTitle } from '../frontend/src/lib/doc-ref.js'
import { parseInlineTokens } from '../frontend/src/lib/markdown.js'
import { buildSettingsPatch, draftsFromSettings, DRAFT_SAVE_KEYS } from '../frontend/src/lib/settings-view.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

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
    createSession({ agent = 'hermes' } = {}) {
      seq += 1
      const id = `sess-k73-${seq}`
      ensure(id, agent)
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      ensure(sessionId).running = true
      seq += 1
      const run = { sessionId, prompt: String(prompt), run_id: `run-k73-${seq}` }
      runs.push(run)
      return { run_id: run.run_id }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    setReply(id, text) {
      const s = ensure(id)
      s.running = false
      s.messages = [{ role: 'user', content: 'q' }, { role: 'assistant', content: text }]
    },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

function setup() {
  const root = makeTempRoot('ic-k73-')
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
  })
  return { root, runtime, engine, db: engine.db }
}

async function mcpCall(url, name, args, id = 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  const text = body.result?.content?.[0]?.text || ''
  return { isError: Boolean(body.result?.isError), text, data: body.result?.isError ? null : JSON.parse(text) }
}

test('#73 prompt: Chief instructions carry the hard length section right after the execution rules, with the settings value', () => {
  const text = buildChiefInstructions({ settings: { chiefReplyMaxChars: 1200, charter: '章程正文' } })
  const rules = text.indexOf('执行准则：')
  const section = text.indexOf(REPLY_DISCIPLINE_HEADING)
  const charter = text.indexOf('## 工作台章程')
  assert.ok(rules >= 0 && section > rules && charter > section, 'section sits after 执行准则 and before 工作台章程')
  assert.match(text, /默认单条回复 ≤ 1200 字（当前设置值）/)
  assert.match(text, /会话里只给：结论 3-5 条 \+ 文档引用 \+ 下一步/)
  assert.match(text, /save_document/)
  assert.match(text, /不得把长文直接铺在会话里/)
  for (const s of ['多个文件的逐行证据', '完整测试输出', '长表格', '逐步推理', '可复用的方案说明']) assert.ok(text.includes(s), `进文档: ${s}`)
  for (const s of ['结论', '需要用户拍板的选项', '失败项', '卡片编号与阶段']) assert.ok(text.includes(s), `留会话: ${s}`)
  // configurable + clamped to [400, 10000]; missing settings → default 1200
  assert.match(buildChiefInstructions({ settings: { chiefReplyMaxChars: 2500 } }), /≤ 2500 字/)
  assert.match(buildChiefInstructions({ settings: { chiefReplyMaxChars: 50 } }), /≤ 400 字/)
  assert.match(buildChiefInstructions({ settings: { chiefReplyMaxChars: 5000 } }), /≤ 5000 字/)
  assert.match(buildChiefInstructions({ settings: { chiefReplyMaxChars: 10001 } }), /≤ 10000 字/)
  assert.match(buildChiefInstructions({}), /≤ 1200 字/)
  assert.match(buildReplyDisciplineReminder(1800), /≤ 1800 字.*save_document/)
  assert.match(buildReplyDisciplineReminder(5000), /≤ 5000 字/)
  assert.match(buildReplyDisciplineReminder(10001), /≤ 10000 字/)
})

test('#73 settings: chiefReplyMaxChars defaults to 1200, persists, clamps to 400–10000; settings page drafts round-trip it', () => {
  const { root, db, engine } = setup()
  try {
    assert.equal(db.getSettings().chiefReplyMaxChars, DEFAULT_CHIEF_REPLY_MAX_CHARS)
    assert.equal(db.updateSettings({ chiefReplyMaxChars: 2000 }).chiefReplyMaxChars, 2000)
    assert.equal(db.updateSettings({ chiefReplyMaxChars: 10 }).chiefReplyMaxChars, 400)
    assert.equal(db.updateSettings({ chiefReplyMaxChars: 5000 }).chiefReplyMaxChars, 5000)
    assert.equal(db.getSettings().chiefReplyMaxChars, 5000)
    assert.equal(db.updateSettings({ maxConcurrentBuilds: 3 }).chiefReplyMaxChars, 5000, 'unrelated patch keeps it')
    assert.equal(db.db.prepare('SELECT chief_reply_max_chars AS n FROM settings WHERE id = 1').get().n, 5000)
    assert.equal(draftsFromSettings(db.getSettings()).chiefReplyMaxChars, '5000')
    assert.equal(db.updateSettings({ chiefReplyMaxChars: 1e9 }).chiefReplyMaxChars, 10000)
    assert.equal(db.getSettings().chiefReplyMaxChars, 10000)
    assert.equal(db.updateSettings({ chiefReplyMaxChars: 'abc' }).chiefReplyMaxChars, 10000, 'garbage keeps the current value')
    assert.equal(db.updateSettings({ contextWarnPercent: 85 }).chiefReplyMaxChars, 10000, 'unrelated patch keeps the ceiling')
    assert.equal(normalizeChiefReplyMaxChars(undefined), 1200)
    assert.ok(DRAFT_SAVE_KEYS.includes('chiefReplyMaxChars'))
    const drafts = { ...draftsFromSettings(db.getSettings()), chiefReplyMaxChars: '900' }
    assert.deepEqual(buildSettingsPatch(drafts, ['chiefReplyMaxChars']), { chiefReplyMaxChars: 900 })
    assert.deepEqual(buildSettingsPatch({ ...drafts, chiefReplyMaxChars: '9' }, ['chiefReplyMaxChars']), { chiefReplyMaxChars: 400 })
    assert.deepEqual(buildSettingsPatch({ ...drafts, chiefReplyMaxChars: '5000' }, ['chiefReplyMaxChars']), { chiefReplyMaxChars: 5000 })
    assert.deepEqual(buildSettingsPatch({ ...drafts, chiefReplyMaxChars: '10001' }, ['chiefReplyMaxChars']), { chiefReplyMaxChars: 10000 })
  } finally {
    engine.dispose?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#73 chief turns: first turn embeds the section, follow-up turns carry the one-line reminder; replies get charCount/overLength meta (content untouched) and diagnostics aggregate them', async () => {
  const { root, runtime, engine, db } = setup()
  try {
    db.updateSettings({ chiefReplyMaxChars: 1200 })
    const { topic } = await engine.dispatchRpc('create-topic', { title: 'k73 话题' })
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '第一条' })
    const first = runtime.runs.at(-1)
    assert.ok(first.prompt.includes(REPLY_DISCIPLINE_HEADING), 'new session prompt has the section')
    assert.match(first.prompt, /默认单条回复 ≤ 1200 字/)

    const short = '结论：门禁全绿。'.repeat(20) // 160 chars
    runtime.setReply(first.sessionId, short)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: first.sessionId, runId: first.run_id } })

    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '第二条' })
    const second = runtime.runs.at(-1)
    assert.equal(second.sessionId, first.sessionId, 'same chief session')
    assert.ok(!second.prompt.includes(REPLY_DISCIPLINE_HEADING), 'follow-up does not repeat the whole section')
    assert.match(second.prompt, /^第二条\n\n\[回复纪律\] 本条回复 ≤ 1200 字/)

    const long = `${'长'.repeat(3000)}\n\n详见 [K73 证据](/api/documents/doc-00000000 "3000 字")`
    runtime.setReply(second.sessionId, long)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: second.sessionId, runId: second.run_id } })

    const { messages } = db.listTopicMessages(topic.id)
    const replies = messages.filter(m => m.role === 'assistant')
    assert.equal(replies.length, 2)
    assert.equal(replies[0].content, short)
    assert.deepEqual(replies[0].meta, { charCount: 160, proseChars: 160, visualBlocks: 0, replyLimit: 1200, overLength: false, docRefs: [] })
    assert.equal(replies[1].content, long, 'soft limit: content is stored as-is, never truncated')
    assert.equal(replies[1].meta.charCount, countReplyChars(long))
    assert.equal(replies[1].meta.overLength, true)
    assert.deepEqual(replies[1].meta.docRefs, ['doc-00000000'])

    const diag = await engine.dispatchRpc('get-diagnostics', {})
    assert.equal(diag.chiefReplies.threshold, 1200)
    assert.equal(diag.chiefReplies.sampled, 2)
    assert.equal(diag.chiefReplies.overLengthCount, 1)
    assert.equal(diag.chiefReplies.withDocRefs, 1)
    assert.equal(diag.chiefReplies.maxChars, countReplyChars(long))
    assert.equal(diag.chiefReplies.recent[0].id, replies[1].id, 'newest first')
  } finally {
    engine.dispose?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#73 save_document over real MCP bridge: tool #39, lands in documents with caller topic scope, returns url + reference; update via document_id; 200000 cap unchanged', async () => {
  const { root, runtime, engine, db } = setup()
  const bridge = createMcpBridge({
    tools: engine.tools,
    makeRun: identity => ({ identity, signal: new AbortController().signal }),
    serverName: engine.mcpServerName,
    log: quiet,
  })
  const http = createStandaloneServer({ core: engine, runtime, log: quiet })
  try {
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 52)
    assert.ok(NATIVE_MCP_TOOL_NAMES.includes('save_document'))
    assert.equal(engine.tools.size, 52)
    assert.equal(MAX_DOCUMENT_CONTENT_CHARS, 200_000, 'document cap is still 200000')

    const { project } = await engine.dispatchRpc('add-project', { name: 'k73-proj' })
    const { topic } = await engine.dispatchRpc('create-topic', { title: 'k73 文档', projectId: project.id })
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '写长文' })
    const chiefSession = db.getTopic(topic.id).sessionId
    assert.ok(chiefSession)

    await bridge.listen(0)
    const url = bridge.urlFor(bridge.issueToken({ sessionId: chiefSession, userId: 1, profile: 'default' }))
    const list = await (await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })).json()
    assert.equal(list.result.tools.length, 52)
    const schema = list.result.tools.find(t => t.name === 'save_document').inputSchema
    assert.deepEqual(schema.required, ['title', 'content'])
    for (const k of ['title', 'content', 'document_id', 'project_id', 'topic_id', 'todo_id', 'tags']) assert.ok(schema.properties[k], k)

    const body = `# K73 长文\n\n${'证据行。'.repeat(1000)}` // 4000+ chars
    const saved = await mcpCall(url, 'save_document', { title: 'K73 证据', content: body, tags: ['k73', 'k73', 'evidence'] }, 2)
    assert.equal(saved.isError, false, saved.text)
    const d = saved.data
    assert.match(d.id, /^doc/)
    assert.equal(d.url, `/api/documents/${d.id}`)
    assert.equal(d.charCount, countReplyChars(body))
    assert.equal(d.reference, `[K73 证据](/api/documents/${d.id} "${d.charCount} 字")`)
    assert.equal(d.updated, false)
    const row = db.getDocument(d.id)
    assert.equal(row.content, body)
    assert.equal(row.topicId, topic.id, 'defaults to caller topic')
    assert.equal(row.projectId, project.id, 'defaults to caller topic project')
    assert.deepEqual(row.meta.tags, ['k73', 'evidence'])
    assert.equal(row.kind, 'report')
    assert.deepEqual(extractDocumentRefs(`见 ${d.reference}`), [d.id])

    // update the same document through document_id (no second tool)
    const upd = await mcpCall(url, 'save_document', { document_id: d.id, title: 'K73 证据 v2', content: '短正文' }, 3)
    assert.equal(upd.isError, false, upd.text)
    assert.equal(upd.data.id, d.id)
    assert.equal(upd.data.updated, true)
    assert.equal(db.getDocument(d.id).title, 'K73 证据 v2')
    assert.equal(db.getDocument(d.id).topicId, topic.id, 'scope kept on update')
    assert.equal(db.listDocuments().length, 1)

    // refusals: empty, oversize, unknown ids
    assert.equal((await mcpCall(url, 'save_document', { title: '', content: 'x' }, 4)).isError, true)
    assert.equal((await mcpCall(url, 'save_document', { title: 't', content: '   ' }, 5)).isError, true)
    const big = await mcpCall(url, 'save_document', { title: 'big', content: 'x'.repeat(MAX_DOCUMENT_CONTENT_CHARS + 1) }, 6)
    assert.equal(big.isError, true)
    assert.match(big.text, /200000/)
    assert.equal((await mcpCall(url, 'save_document', { title: 'ok', content: 'x'.repeat(MAX_DOCUMENT_CONTENT_CHARS) }, 7)).isError, false, 'exactly 200000 is accepted')
    assert.equal((await mcpCall(url, 'save_document', { document_id: 'doc-missing', title: 't', content: 'x' }, 8)).isError, true)
    assert.equal((await mcpCall(url, 'save_document', { title: 't', content: 'x', project_id: 'proj-missing' }, 9)).isError, true)

    // the url opens: raw Markdown over the standalone server; unknown / malformed ids → 404 DOCUMENT_NOT_FOUND
    const { port } = await http.listen(0, '127.0.0.1')
    const raw = await fetch(`http://127.0.0.1:${port}${d.url}`)
    assert.equal(raw.status, 200)
    assert.match(raw.headers.get('content-type'), /^text\/markdown; charset=utf-8/)
    assert.equal(await raw.text(), '短正文')
    const dl = await fetch(`http://127.0.0.1:${port}${d.url}?download=1`)
    assert.match(dl.headers.get('content-disposition'), /^attachment; filename="doc[^"]*\.md"/)
    await dl.arrayBuffer()
    for (const bad of ['doc-nope1234', '..%2F..%2Fetc', 'a']) {
      const r = await fetch(`http://127.0.0.1:${port}/api/documents/${bad}`)
      assert.equal(r.status, 404, bad)
      assert.equal((await r.json()).code, 'DOCUMENT_NOT_FOUND')
    }
  } finally {
    await bridge.close()
    await http.close()
    engine.dispose?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#59 save_document 说明交付报告的归属、更新和引用方式', () => {
  const { root, engine } = setup()
  try {
    const { description, inputSchema } = engine.tools.get('save_document')
    assert.match(description, /长报告.*逐行证据/)
    assert.match(description, /kind=report/)
    assert.match(description, /todo_id.*project_id.*topic_id/)
    assert.match(description, /同卡.*document_id.*更新.*避免重复新建/)
    assert.match(description, /reference.*原样贴.*回复/)
    assert.ok(description.includes(`正文上限 ${MAX_DOCUMENT_CONTENT_CHARS} 字符`))
    assert.deepEqual(inputSchema.required, ['title', 'content'])
    assert.ok(!('kind' in inputSchema.properties))
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#59 save_document 以目标卡归属入库，同卡用 reference 中的 document_id 更新唯一报告', async () => {
  const { root, engine, db } = setup()
  try {
    const caller = db.createProject({ name: '调用方项目' })
    const chief = db.createTopic({ projectId: caller.id, sessionId: 'chief-report' })
    const run = { identity: { sessionId: chief.sessionId } }
    const project = db.createProject({ name: '交付项目' })
    const topic = db.createTopic({ projectId: project.id })
    const todo = db.createTodo({ projectId: project.id, topicId: topic.id, title: '交付验证' })
    const tool = engine.tools.get('save_document')
    const args = { todo_id: todo.id, title: `#${todo.number} ${todo.title}（交付报告）`, content: '初稿' }
    const saved = await tool.execute(args, run)
    assert.equal(saved.ok, true, saved.error)
    assert.equal(saved.data.updated, false)
    assert.equal(saved.data.projectId, project.id)
    assert.equal(saved.data.topicId, topic.id)
    assert.equal(saved.data.todoId, todo.id)
    const [id] = extractDocumentRefs(saved.data.reference)
    assert.equal(id, saved.data.id)

    const updated = await tool.execute({ ...args, document_id: id, content: '修订后的交付证据' }, run)
    assert.equal(updated.ok, true, updated.error)
    assert.equal(updated.data.updated, true)
    assert.equal(updated.data.id, id)
    const docs = db.listDocuments({ todoId: todo.id, includeContent: true })
    assert.equal(docs.length, 1)
    assert.equal(docs[0].id, id)
    assert.equal(docs[0].kind, 'report')
    assert.equal(docs[0].content, '修订后的交付证据')
    assert.equal(docs[0].projectId, project.id)
    assert.equal(docs[0].topicId, topic.id)

    const unbound = db.createTodo({ projectId: project.id, title: '未关联话题' })
    const other = await tool.execute({ todo_id: unbound.id, title: '独立报告', content: '正文' }, run)
    assert.equal(other.ok, true, other.error)
    assert.equal(other.data.topicId, '', '未关联话题的卡不能继承调用方话题')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

function reportFixture(t) {
  const { root, engine, db } = setup()
  t.after(() => {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const project = db.createProject({ name: '收口验证' })
  const topic = db.createTopic({ projectId: project.id, sessionId: 'chief-report' })
  const createCard = title => db.createTodo({ projectId: project.id, topicId: topic.id, title })
  const todo = createCard('交付验证')
  const title = `#${todo.number} ${todo.title}（交付报告）`
  const save = async (content, overrides = {}) => {
    const result = await engine.tools.get('save_document').execute(
      { todo_id: todo.id, title, content, ...overrides }, { identity: { sessionId: topic.sessionId } },
    )
    assert.equal(result.ok, true, result.error)
    return result.data
  }
  return { db, todo, title, createCard, save }
}

test('#59 自动更新同卡报告，无需 document_id，不同卡即使标题相同也互不影响', async t => {
  const { db, todo, createCard, save } = reportFixture(t)
  const first = await save('初稿', { tags: ['验收'] })
  const second = await save('修订')
  assert.equal(first.updated, false)
  assert.equal(second.updated, true)
  assert.equal(second.id, first.id)
  assert.equal(db.listDocuments({ todoId: todo.id }).length, 1)
  assert.equal(db.getDocument(first.id).content, '修订')
  assert.deepEqual(db.getDocument(first.id).meta.tags, ['验收'])

  const other = createCard('其他卡')
  const third = await save('另一份', { todo_id: other.id })
  assert.equal(third.updated, false)
  assert.notEqual(third.id, first.id)
  const renamed = await save('改名后', { title: '#1 新标题（交付报告）' })
  assert.equal(renamed.id, first.id)
  assert.equal(db.getDocument(third.id).content, '另一份')
  assert.equal(db.listDocuments().length, 2)
})

test('#59 自动更新只匹配交付报告，保留同卡人工文档及同名 note', async t => {
  const { db, todo, title, save } = reportFixture(t)
  const note = db.saveDocument({ todoId: todo.id, kind: 'note', title, content: '笔记' })
  const before = await save('人工记录', { title: '验收记录' })
  const first = await save('初稿')
  assert.equal(first.updated, false)
  const after = await save('补充记录', { title: '验收（交付报告）附录' })
  assert.equal(after.updated, false)
  assert.equal((await save('定稿')).id, first.id)
  assert.equal(db.getDocument(note.id).content, '笔记')
  assert.equal(db.getDocument(before.id).content, '人工记录')
  assert.equal(db.getDocument(after.id).content, '补充记录')
  assert.equal(db.getDocument(first.id).content, '定稿')
})

test('#59 自动更新仅选择 updated_at 最新的同卡报告，显式 document_id 优先', async t => {
  const { db, todo, title, save } = reportFixture(t)
  const seed = { todoId: todo.id, kind: 'report', title }
  const latest = db.saveDocument({ ...seed, content: '最新' })
  const older = db.saveDocument({ ...seed, content: '历史' })
  db.db.prepare('UPDATE documents SET updated_at = 1 WHERE id = ?').run(older.id)
  const result = await save('本次交付')
  assert.equal(result.updated, true)
  assert.equal(result.id, latest.id)
  assert.equal(db.getDocument(older.id).content, '历史')
  assert.equal((await save('指定修订', { document_id: older.id })).id, older.id)
  assert.equal(db.getDocument(latest.id).content, '本次交付')
  assert.equal(db.listDocuments({ todoId: todo.id }).length, 2)
})

test('#59 自动更新长标题报告时保留交付报告后缀', async t => {
  const { save } = reportFixture(t)
  const title = `#1 ${'长'.repeat(200)}（交付报告）`
  const first = await save('初稿', { title })
  assert.ok(first.title.length <= 200)
  assert.ok(first.title.endsWith('（交付报告）'))
  assert.equal((await save('定稿', { title })).id, first.id)
})

test('#73 reference syntax: readable Markdown link, parsed the same way by kernel and web UI', () => {
  const ref = documentReference({ id: 'doc-xyz98765', title: '标题 [含括号]', charCount: 4012 })
  assert.equal(ref, '[标题 含括号](/api/documents/doc-xyz98765 "4012 字")', 'brackets in titles cannot break the link')
  const tok = parseInlineTokens(`详见 ${ref} 。`).find(t => t.type === 'link')
  assert.equal(tok.href, '/api/documents/doc-xyz98765')
  assert.equal(parseDocumentHref(tok.href), 'doc-xyz98765')
  assert.equal(parseCharCountTitle(tok.title), 4012)
  assert.equal(parseDocumentHref('http://192.168.0.2:47100/api/documents/doc-xyz98765'), 'doc-xyz98765', 'absolute copy still resolves')
  assert.equal(parseDocumentHref('/api/documents/doc-xyz98765.md'), 'doc-xyz98765')
  for (const bad of ['/api/attachments/doc-xyz98765', '/api/documents/', '/api/documents/a/b', 'javascript:alert(1)', '/api/documents/x%2F..']) {
    assert.equal(parseDocumentHref(bad), '', bad)
  }
  assert.deepEqual(buildReplyLengthMeta('一二三', 400), { charCount: 3, proseChars: 3, visualBlocks: 0, replyLimit: 400, overLength: false, docRefs: [] })
  assert.equal(buildReplyLengthMeta('😀'.repeat(401), 400).overLength, true, 'counts code points, not UTF-16 units')
  assert.equal(buildReplyLengthMeta('x'.repeat(400), 400).overLength, false, 'exactly at the limit is not over')
})
