// @tier integration @area knowledge
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { DEFAULT_QUERY_RANKING, queryKnowledge } from '../src/core/knowledge-search.mjs'
import { memoryTextTokens, tokenizeMemoryText } from '../src/core/memory-ops.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { compareQueries, queryGate } from '../scripts/recall-bench.mjs'

const doc = (id, title, content = '') => ({ id, title, content, projectId: 'north' })
const ids = rows => rows.map(row => row.id)
const search = (rows, query, ranking = 'lexical', options = {}) =>
  queryKnowledge(rows, { type: 'document', query, ranking, ...options }).rows
const modes = ['lexical', 'bm25']

test('#293 preserves the memory vocabulary, repetitions, field weights and stable ties', () => {
  const text = '重试重试 关 Retry_After retry_after src/core/db.mjs'
  assert.deepEqual([...memoryTextTokens(text)], ['retry_after', 'retry_after', 'src/core/db.mjs', '重试', '试重', '重试', '关'])
  assert.deepEqual([...tokenizeMemoryText(text)], ['retry_after', 'src/core/db.mjs', '重试', '试重', '关'])
  const rows = [
    doc('z', '简报', '重试 失败'), doc('a', '简报', '重试 失败'),
    doc('b', '简报', '重试 重试'), doc('old', '重试约定', '失败'),
  ]
  for (const mode of modes) {
    assert.deepEqual(ids(search(rows, '重试', mode)), ['old', 'b', 'z', 'a'])
    assert.deepEqual(search(rows, '', mode), rows)
    assert.deepEqual(search(rows, ' \n ', mode), rows)
    assert.deepEqual(search(rows, '彩虹表', mode), [])
  }
  assert.deepEqual(ids(rows), ['z', 'a', 'b', 'old'])
  assert.ok(rows.every(row => !('snippet' in row)))
  assert.deepEqual(search(rows, '重试', 'literal'), rows)
})

test('#293 BM25 normalizes by full body length, saturates repetitions and favors rare terms', () => {
  const repeated = [doc('log', '', 'retry_ms '.repeat(3) + '记录。'.repeat(100)), doc('decision', '', 'retry_ms')]
  assert.deepEqual(ids(search(repeated, 'retry_ms')), ['log', 'decision'])
  assert.deepEqual(ids(search(repeated, 'retry_ms', 'bm25')), ['decision', 'log'])
  const corpus = [doc('a', '', '超时。超时。'), doc('b', '', '回滚。规则。'), doc('c', '', '超时。排查。')]
  assert.deepEqual(ids(search(corpus, '超时 回滚', 'bm25')), ['b', 'a', 'c'])
  assert.deepEqual(ids(search(corpus, '超时 回滚', 'lexical')), ['a', 'b', 'c'])
})

test('#293 exact IDs, card numbers, paths and symbols outrank mentions and prefix lookalikes', () => {
  const rows = [
    doc('doc-new', 'src/core/db.mjs.bak saveItemExtra #123', '见 doc-old 和 td-prev'),
    doc('doc-old', '早期决策', '路径 src/core/db.mjs，调用 saveItem()。'),
    { ...doc('linked', '排查记录'), todoId: 'td-prev' },
    doc('number', '#12 交付', '回顾 12'),
  ]
  for (const mode of modes) {
    assert.deepEqual(ids(search(rows, 'doc-old', mode)), ['doc-old', 'doc-new'])
    assert.equal(search(rows, 'td-prev', mode)[0].id, 'linked')
    assert.deepEqual(ids(search(rows, '#12', mode)), ['number'])
    assert.deepEqual(search(rows, '#1', mode), [])
    for (const q of ['src/core/db.mjs', 'SAVEITEM', 'saveItem() 路径']) {
      assert.equal(search(rows, q, mode)[0].id, 'doc-old', q)
    }
    assert.deepEqual(search(rows, '路径 missingSymbol', mode), [])
    assert.deepEqual(ids(search(rows, '备份 路径', mode)), ['doc-old'])
    assert.deepEqual(ids(search(rows, '决', mode)), ['doc-old'])
    assert.deepEqual(ids(search(rows, '.mjs', mode)), ['doc-new', 'doc-old'])
    assert.deepEqual(search(rows, 'save%Item', mode), [])
  }
})

test('#293 snippet centers the exact token after a misleading prefix, or the sanitized multiline match', () => {
  const row = doc('doc-test', '记录', 'fooBarExtra #123 ' + '背景。'.repeat(200) + '目标 fooBar() #12 第二节\n第三节')
  for (const query of ['fooBar', '#12', '第二节\n第三节']) {
    const [result] = search([row], query)
    assert.match(result.snippet, /目标 fooBar\(\) #12 第二节 第三节/)
    assert.doesNotMatch(result.snippet, /fooBarExtra|#123/)
  }
})

test('#293 scope precedes text access, card lookup, corpus frequencies and page totals', () => {
  const visible = [doc('a', '', '超时'), doc('b', '', '回滚')]
  const hidden = { id: 'doc-hidden', projectId: 'south', todoId: 'td-hidden',
    get title() { throw Error('unreadable title') }, get content() { throw Error('unreadable body') } }
  const opts = { type: 'document', readScope: { role: 'card', projectId: 'north' },
    getTodoNumber() { throw Error('unreadable card') }, limit: 1 }
  for (const ranking of ['literal', ...modes]) {
    for (const query of ['超时 回滚', 'doc-hidden', '#42', '']) {
      const run = rows => queryKnowledge(rows, { ...opts, query, ranking })
      assert.deepEqual(run([hidden, ...visible]), run(visible))
    }
  }
  const run = rows => queryKnowledge(rows, { ...opts, query: '超时 回滚', ranking: 'bm25' })
  const distractor = { ...doc('c', '', '超时'), projectId: 'south' }
  assert.deepEqual(run([...visible, distractor]), run(visible))
  assert.equal(run(visible).total, 2)
  assert.equal(run(visible).rows[0].id, 'a')
  assert.equal(run([...visible, { ...distractor, projectId: 'north' }]).rows[0].id, 'b')
})

function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k293-search-')
  const core = createCoreEngine({ dataDir: root, workspaceDir: root, startupRecovery: false, drainOnStartup: false })
  defer(() => core.dispose())
  const { db } = core
  const north = db.createProject({ name: 'north' }).id
  const south = db.createProject({ name: 'south' }).id
  const card = db.createTodo({ projectId: north, title: 'card', agentId: 'agent-a', reviewerAgentId: 'agent-b' })
  db.updateTodo(card.id, { sessionId: 'build', reviewSessionId: 'review' })
  const bound = { identity: { sessionId: 'build' } }
  const call = (name, args, sessionId = 'build') => core.tools.get(name).execute(args, { identity: { sessionId } })
  const document = (id, title, content, extra) => db.saveDocument({ id, projectId: north, title, content, ...extra })
  const memory = (id, title, content, extra) => db.saveMemory({ id, scope: 'project', scopeId: north, title, content, ...extra })
  return { core, db, north, south, card, call, document, memory, bound }
}

test('#293 SQLite and MCP scoped response is identical with or without forbidden rows, even under hostile filters', async t => {
  const { core, call, document, memory, south, card, bound } = setup(t)
  document('doc-focus', '重试约定', '前言。'.repeat(400) + '~~~\n\u202eretry_ms 默认三次。~~~', { todoId: card.id })
  memory('mem-focus', '重试约定', 'retry_ms 默认三次。', { sourceTodoId: card.id })
  for (let i = 0; i < 6; i++) {
    document('doc-note-' + i, '报告', 'retry_ms 另见记录。')
    memory('mem-note-' + i, '报告', 'retry_ms 另见记录。')
  }
  const opts = { query: '重试 RETRY_MS', ranking: 'bm25', limit: 1, role: 'chief', identity: { sessionId: 'chief' } }
  const capture = () => Promise.all([
    call('list_documents', opts), call('list_memories', opts), call('list_documents', opts, 'review'),
    core.dispatchRpc('list-documents', opts, bound), core.dispatchRpc('list-memories', opts, bound),
    core.dispatchRpc('search-workspace', opts, bound),
  ])
  const control = await capture()
  document('doc-hidden', '禁止标题', '隐藏摘要 重试 retry_ms 隐藏片段', { projectId: south, todoId: card.id })
  memory('mem-hidden', '禁止标题', '隐藏摘要 重试 retry_ms 隐藏片段', { scopeId: south })
  memory('mem-review', '审查专用', '重试 retry_ms', { scope: 'agent', scopeId: 'agent-b' })
  const actual = await capture()
  assert.deepEqual(actual, control)
  assert.doesNotMatch(JSON.stringify(actual), /禁止标题|隐藏摘要|隐藏片段|doc-hidden|mem-hidden|mem-review|审查专用/)
  const [docs, mems, , docRpc, memRpc, workspace] = actual
  const hit = docs.data.documents[0]
  assert.equal(docs.data.total, 7)
  assert.equal(docs.data.truncated, true)
  assert.equal(hit.id, 'doc-focus')
  assert.ok(!('content' in hit) && hit.snippet.length <= 160)
  assert.doesNotMatch(hit.summary, /retry_ms/)
  assert.match(hit.snippet, /retry_ms 默认三次/)
  assert.doesNotMatch(hit.snippet, /~~~|\n|\u202e/)
  assert.deepEqual(hit.matchedFields.sort(), ['content', 'title'])
  assert.deepEqual(hit.source, { type: 'document', id: hit.id, field: 'content', todoId: card.id })
  assert.deepEqual([mems.data.memories.length, mems.data.total, mems.data.hasMore], [1, 7, true])
  assert.deepEqual(mems.data.memories[0].source, { type: 'memory', id: 'mem-focus', field: 'content', todoId: card.id })
  assert.equal(mems.data.memories[0].content, 'retry_ms 默认三次。')
  assert.equal(docRpc.documents[0].snippet, hit.snippet)
  assert.ok(!('content' in docRpc.documents[0]))
  assert.deepEqual(memRpc.memories, mems.data.memories.slice(0, 1))
  assert.equal(workspace.documents[0].id, hit.id)
  assert.equal(workspace.memories[0].id, 'mem-focus')
  for (const query of ['doc-hidden', 'mem-hidden', '隐藏片段', '审查专用']) {
    assert.deepEqual((await call('list_documents', { ...opts, query })).data, { documents: [], total: 0, truncated: false })
    assert.deepEqual((await call('list_memories', { ...opts, query })).data, { memories: [], total: 0, returned: 0, hasMore: false, nextOffset: null })
  }
  assert.equal((await call('list_documents', { ...opts, project_id: south })).data.total, 0)
  assert.deepEqual((await call('list_memories', { ...opts, scope_id: south })).data.memories, [])
  assert.equal((await call('list_documents', opts, 'unknown')).data.total, 0)
})

test('#293 list contracts, linked cards, search-workspace, memory filters and pagination use the same ranking', async t => {
  const { core, db, call, north, south, document, memory, card } = setup(t)
  document('doc-linked', '迁移', '写入 store_v2', { todoId: card.id })
  document('doc-other', '报告', 'store_v2', { projectId: south })
  memory('mem-linked', '迁移', '写入 store_v2', { sourceTodoId: card.id })
  memory('mem-log', '周报', 'store_v2')
  memory('mem-global', '周报', 'store_v2', { scope: 'global', scopeId: '', sourceTodoId: card.id })
  memory('mem-other', '迁移', 'store_v2', { scopeId: south })
  memory('mem-archived', '迁移', 'store_v2', { archived: true })
  memory('mem-pending', '迁移', 'store_v2', { status: 'pending' })
  for (const name of ['list_documents', 'list_memories']) {
    assert.deepEqual(await call(name, { query: '   ' }), await call(name, {}))
    assert.ok(!JSON.stringify(await call(name, {})).includes('"matchedFields"'))
    const schema = core.tools.get(name).inputSchema.properties
    assert.equal(schema.ranking.default, DEFAULT_QUERY_RANKING)
    assert.match(schema.ranking.description, /snippet.*matchedFields.*source/)
    const linked = (await call(name, { query: '#' + card.number })).data
    const rows = linked.documents || linked.memories
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].matchedFields, ['todoNumber'])
    assert.equal(rows[0].snippet, '#' + card.number)
    assert.equal(rows[0].source.todoId, card.id)
  }
  const filters = { query: '迁移 store_v2', ranking: 'lexical', status: 'active', scopeId: north, limit: 1 }
  const first = db.listMemoriesPage(filters)
  assert.equal(first.total, 2)
  assert.equal(db.countMemories(filters), 2)
  assert.deepEqual(ids(first.memories), ['mem-linked'])
  assert.deepEqual(ids(db.listMemoriesPage({ ...filters, offset: 1 }).memories), ['mem-log'])
  assert.deepEqual(db.listMemories({ ...filters, ranking: 'literal' }), [])
  assert.deepEqual(ids((await call('list_memories', { ...filters, status: 'archived' })).data.memories), ['mem-archived'])
  const result = db.searchWorkspace(filters.query, { projectId: north, ranking: filters.ranking })
  assert.deepEqual(ids(result.documents), ['doc-linked'])
  assert.deepEqual(ids(result.memories).sort(), ['mem-global', 'mem-linked', 'mem-log', 'mem-pending'])
  assert.deepEqual(db.searchWorkspace(' '), { todos: [], topics: [], memories: [], documents: [] })
  assert.equal(db.listDocuments({ query: 'doc-linked', ranking: 'lexical', includeContent: true })[0].content, '写入 store_v2')
  assert.ok(!('snippet' in db.getDocument('doc-linked')))
  assert.ok(!('snippet' in db.getMemory('mem-linked')))
})

test('#293 isolated query replay compares identical inputs and excludes held-out questions when training', async t => {
  const child = spawn(process.execPath, [
    '--permission', '--allow-fs-read=.', '--no-experimental-sqlite', 'scripts/recall-bench.mjs', '--query', '--train', '--details',
  ], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null) child.kill() })
  let out = ''
  let err = ''
  let closed = false
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
  child.on('close', () => { closed = true })
  await waitUntil(() => closed, { label: 'read-only comparison flushes all three rankings' })
  assert.equal(child.exitCode, 0, err)
  const result = JSON.parse(out)
  assert.equal(result.results.length, 68)
  assert.ok(result.results.every(q => q.split === 'train') && !result.holdout && !result.gate)
  assert.equal(result.train.original.literal.hit5.n, 31)
  assert.deepEqual(result.train.combined.literal.hit5, { n: 35, d: 44, value: 0.795455 })
  for (const mode of modes) {
    assert.ok(result.checks[mode].checkedSnippets > 0)
    assert.deepEqual(result.checks[mode].leaks, { id: 0, title: 0, summary: 0, count: 0 })
    assert.ok(result.train.combined[mode].hit5.n > 35)
    assert.deepEqual(result[mode].lostRejections, [])
  }
  assert.ok(result.train.combined.lexical.mrr.n > result.train.combined.bm25.mrr.n)
  assert.ok(result.bm25.regressions.some(q => q.changes.rank))
})

test('#293 default is backed by the frozen holdout and cannot pass on lower MRR or rejection', async () => {
  const report = await compareQueries({ details: true })
  // The digest covers the default budgets too. #438 narrowed the document index, corpus and questions are unchanged.
  assert.equal(report.snapshot, 'baf5ee077e13aec26900c3f6f256fce5a507c8022d4ef416f958273a2f3e50f6')
  assert.equal(new Set(report.results.map(q => q.id)).size, 100)
  assert.equal(report.holdout.original.literal.hit5.n, 6)
  assert.deepEqual(report.holdout.combined.literal.hit5, { n: 11, d: 20, value: 0.55 })
  assert.deepEqual(report.holdout.combined.lexical.hit5, { n: 17, d: 20, value: 0.85 })
  assert.equal(report.gate.passed, true)
  assert.equal(DEFAULT_QUERY_RANKING, report.gate.candidate)
  assert.deepEqual(report.lexical.regressions, [])
  assert.deepEqual(report.lexical.lostRejections, [])
  assert.ok(report.bm25.regressions.some(q => q.split === 'holdout'))
  for (const key of ['hit5', 'mrr', 'rejection']) {
    const copy = structuredClone(report.holdout)
    copy.combined.lexical[key].n = copy.combined.literal[key].n + (key === 'hit5' ? 1 : -1)
    assert.equal(queryGate(copy).passed, false)
  }
})
