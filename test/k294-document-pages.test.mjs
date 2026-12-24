// @tier integration @area knowledge
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreEngine } from '../src/core/index.mjs'
import { buildDocumentIndex, buildKnownDocumentMap, computeDocumentDelta, summarizeDocumentContent } from '../src/core/document-index.mjs'
import { checkDocumentVersions, loadDocument, resetDocumentCache } from '../frontend/src/lib/doc-ref.js'
import { createDeferredGate } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k294-pages-')
  const core = createCoreEngine({ dataDir: root, workspaceDir: root, startupRecovery: false, drainOnStartup: false })
  defer(() => core.dispose())
  const { db } = core
  const projectId = db.createProject({ name: 'atlas' }).id
  const card = db.createTodo({ projectId, title: 'card' })
  db.updateTodo(card.id, { sessionId: 'build', reviewSessionId: 'review' })
  const bind = sessionId => ({ identity: { sessionId } })
  const save = (id, content, extra) => db.saveDocument({ id, title: id, content, projectId, ...extra })
  const list = (input, sid = 'build') => core.dispatchRpc('list-documents', input, bind(sid))
  const call = async (name, input, sid = 'review') => core.tools.get(name).execute(input, bind(sid))
  return { core, db, bind, projectId, card, save, list, call }
}

const ids = result => result.documents.map(d => d.id)

test('#294 equal timestamps have a stable page boundary for SQL, lexical and BM25, including a shrinking last page', async t => {
  const { db, save, list } = setup(t)
  assert.deepEqual(ids(await list({ page: 3 })), [])
  for (const id of ['doc-d', 'doc-b', 'doc-e', 'doc-a', 'doc-c']) save(id, '海图标注 atlas_v2')
  db.db.exec("UPDATE documents SET updated_at=3, created_at=CASE WHEN id='doc-e' THEN 2 ELSE 1 END")
  for (const filter of [{}, ...['lexical', 'bm25', 'literal'].map(ranking => ({ ranking, query: 'ATLAS_V2' }))]) {
    const read = options => list({ ...filter, limit: 2, ...options })
    const first = await read({ page: 1 })
    assert.equal(first.total, 5)
    assert.equal(first.offset, 0)
    assert.deepEqual(ids(first), ['doc-e', 'doc-a'])
    assert.deepEqual(ids(await read({ offset: 2 })), ['doc-b', 'doc-c'])
    assert.deepEqual(ids(await read({ page: 3 })), ['doc-d'])
    assert.deepEqual(ids(await read({ offset: 5 })), [])
    assert.deepEqual(ids(await read({ page: 40 })), ['doc-d'])
    assert.deepEqual(ids(await read({ offset: -1 })), ids(first))
  }
  db.deleteDocument('doc-d')
  const last = await list({ page: 3, limit: 2 })
  assert.equal(last.offset, 2)
  assert.deepEqual(ids(last), ['doc-b', 'doc-c'])
  db.db.exec("UPDATE documents SET updated_at=1 WHERE id='doc-c'")
  assert.deepEqual(ids(await list({ sort: 'updated-asc', limit: 1 })), ['doc-c'])
  assert.equal((await list({ limit: 10000 })).limit, 100)
  assert.equal((await list({ limit: 0 })).limit, 20)
})

test('#294 list SQL projects a bounded head, MCP preserves metadata, literal search finds escaped punctuation and long tails', async t => {
  const { core, db, save, list, call, bind } = setup(t)
  const content = '🧭航海日志\n' + '背景资料。'.repeat(39800) + ' FiLe_100% \\尾 ÉTÉ'
  const doc = save('doc-long', content, { meta: { tags: ['tag'] } })
  save('doc-short', 'fileX1000 的替代项', { kind: 'artifact' })
  db.db.exec("UPDATE documents SET updated_at=0 WHERE id='doc-short'")
  const queries = []
  const prepare = db.db.prepare.bind(db.db)
  t.mock.method(db.db, 'prepare', sql => {
    if (/FROM documents/i.test(sql)) queries.push(sql)
    return prepare(sql)
  })
  const page = await list({ page: 1, limit: 1 })
  assert.equal(page.documents[0].summary, summarizeDocumentContent(content))
  assert.equal(page.documents[0].charCount, Array.from(content).length)
  assert.ok(!JSON.stringify(page).includes('尾'))
  const catalog = (await call('list_documents', { limit: 1 })).data
  assert.equal(catalog.truncated, true)
  assert.equal(catalog.total, 2)
  assert.deepEqual(catalog.documents, [{
    id: doc.id, title: doc.title, kind: 'note', projectId: doc.projectId, topicId: '', todoId: '',
    url: '/api/documents/doc-long', charCount: Array.from(content).length, summary: summarizeDocumentContent(content),
    tags: ['tag'], createdAt: doc.createdAt, updatedAt: doc.updatedAt,
  }])
  for (const query of ['file_100%', '\\尾', 'été']) {
    const hit = await list({ query, page: 1, ranking: 'literal', matchKind: true })
    assert.equal(hit.total, 1)
    assert.equal(hit.documentCount, 2)
    assert.deepEqual(ids(hit), [doc.id])
    assert.ok(!('content' in hit.documents[0]))
    assert.match(hit.documents[0].snippet, /FiLe_100%/)
  }
  assert.deepEqual(ids(await list({ query: 'artifact', ranking: 'literal', matchKind: true })), ['doc-short'])
  const [artifact] = db.listArtifactDocuments()
  assert.equal(artifact.id, 'doc-short')
  assert.ok(!('content' in artifact) && !('summary' in artifact))
  assert.deepEqual(ids((await call('list_documents', { query: 'artifact', ranking: 'literal' })).data), [])
  assert.ok(queries.some(q => /substr\(content.*LIMIT \? OFFSET \?/i.test(q)))
  for (const sql of queries) assert.doesNotMatch(sql, /SELECT \*|,\s*content\s*(?:,|FROM)/i)
  assert.equal((await core.dispatchRpc('get-document', { id: doc.id }, bind('build'))).document.content, content)
  assert.equal((await call('get_document', { document_id: doc.id })).data.document.content, content)
  const workspace = await core.dispatchRpc('search-workspace', { query: 'FiLe_100%' }, bind('build'))
  assert.deepEqual(ids(workspace), [doc.id])
  assert.ok(!('content' in workspace.documents[0]))
})

test('#294 same-length tail edit with identical timestamps and summaries changes the full known-item hash only for the edited ID', t => {
  const { db, projectId, save } = setup(t)
  const prefix = '# 标题\n' + '正文。'.repeat(66000)
  const first = save('doc-first', prefix + '甲')
  const second = save('doc-second', '无关内容')
  const scope = { projectId, env: {} }
  const before = db.selectDocumentIndex(scope)
  const reference = buildDocumentIndex([first, second], scope)
  assert.deepEqual(before.stats, reference.stats)
  assert.equal(before.text, reference.text)
  const known = buildKnownDocumentMap(before.documents)
  assert.deepEqual(known, buildKnownDocumentMap(reference.documents))
  const saved = save(first.id, prefix + '乙')
  assert.ok(saved.updatedAt > first.updatedAt)
  db.db.prepare('UPDATE documents SET updated_at=? WHERE id=?').run(first.updatedAt, first.id)
  const after = db.selectDocumentIndex(scope)
  assert.equal(after.text, before.text)
  const search = query => ids(db.listDocumentsPage({ query, ranking: 'literal' }))
  assert.deepEqual(search('甲'), [])
  assert.deepEqual(search('乙'), [first.id])
  const delta = computeDocumentDelta({ previousKnown: known, injected: after.documents })
  assert.deepEqual(delta.updated.map(doc => doc.id), [first.id])
  assert.equal(delta.updated[0].content, prefix + '乙')
  assert.deepEqual(delta.removed, [])
  assert.deepEqual(delta.nextKnown, buildKnownDocumentMap([db.getDocument(first.id), second]))
})

test('#294 bound callers cannot infer hidden documents via totals, offsets, snippets, artifacts, direct reads or forged filters', async t => {
  const { core, db, card, save, bind, list, call } = setup(t)
  const other = db.createProject({ name: 'other' })
  save('doc-ok', '允许查看 match_key')
  const fake = { identity: { sessionId: 'chief' }, readScope: null, role: 'chief', limit: 1, page: 99 }
  const capture = async () => Promise.all([
    ...[{}, { ranking: 'literal', matchKind: true, query: 'match_key' }, { ranking: 'bm25', query: 'match_key' },
      { query: '机密' }, { projectId: other.id, includeContent: true }].map(args => list({ ...fake, ...args })),
    list(fake, 'unknown'), call('list_documents', fake), call('list_documents', { ...fake, query: 'match_key' }),
    call('get_document', { document_id: 'doc-private' }),
    core.dispatchRpc('get-document', { id: 'doc-private' }, bind('build')),
    core.dispatchRpc('list-artifacts', {}, bind('build')),
  ])
  const before = await capture()
  save('doc-private', '机密摘要 match_key', { title: '机密标题', kind: 'artifact', projectId: other.id, todoId: card.id })
  assert.deepEqual(await capture(), before)
  assert.equal((await list(fake, 'unknown')).documentCount, 0)
  assert.equal((await list({ projectId: other.id })).total, 0)
  const projectId = db.getAdhocProject().id
  const local = db.createTodo({ projectId, title: 'local' })
  db.updateTodo(local.id, { sessionId: 'temp' })
  save('doc-local', 'local', { projectId, todoId: local.id })
  save('doc-neighbor', 'neighbor', { projectId, todoId: 'other-card' })
  assert.deepEqual(ids(await list({}, 'temp')), ['doc-local'])
  assert.deepEqual(ids(db.selectDocumentIndex({ projectId, todoId: local.id })), ['doc-local'])
  assert.deepEqual(ids((await call('list_documents', {}, 'temp')).data), ['doc-local'])
  assert.equal((await call('get_document', { document_id: 'doc-neighbor' }, 'temp')).ok, false)
})

test('#294 invalidating a saved document does not evict other references or let a late failure evict the new version', async () => {
  const gate = createDeferredGate()
  const read = id => loadDocument(id, async () => ({ document: { id, content: 'new', updatedAt: 2 } }))
  const old = loadDocument('doc-edited', async () => { await gate.enter(); throw Error('stale') })
  try {
    await gate.waitEntered()
    const other = read('doc-other')
    resetDocumentCache('doc-edited')
    const current = read('doc-edited')
    gate.release()
    await assert.rejects(old, /stale/)
    assert.equal(read('doc-edited'), current)
    assert.equal(read('doc-other'), other)
    assert.equal((await current).content, 'new')
    checkDocumentVersions([{ id: 'doc-edited', updatedAt: 3 }, { id: 'doc-other', updatedAt: 2 }])
    await Promise.resolve()
    assert.notEqual(read('doc-edited'), current)
    assert.equal(read('doc-other'), other)
  } finally {
    gate.release()
    resetDocumentCache()
  }
})
