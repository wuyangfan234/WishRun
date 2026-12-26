// @tier integration @area knowledge
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { waitUntil } from './helpers/deterministic.mjs'
import { actors, clock, documents, memories, questions } from './fixtures/recall.mjs'
import { benchmark, metrics, regressions, score } from '../scripts/recall-bench.mjs'
import { assertIsolated, checkLeaks, reader, verifyDelta } from '../scripts/recall-replay.mjs'
import { compareIndexes, confirmedPairs } from '../scripts/recall-compression.mjs'
import { buildDocumentIndex } from '../src/core/document-index.mjs'
import { buildMemoryHome } from '../src/core/memory-home.mjs'
import { documentReference } from '../src/shared/reply-length.mjs'

const snapshot = { documents, memories }
const rows = [...documents, ...memories]
const byId = id => rows.find(r => r.id === id)
const ids = list => list.map(r => r.id)

test('#291 frozen questions, scopes and positive evidence are internally consistent', () => {
  assert.equal(new Set(ids(rows)).size, rows.length)
  assert.ok(rows.every(r => r.createdAt <= r.updatedAt && r.updatedAt <= clock))
  assert.equal(new Set(ids(questions)).size, 60)
  assert.equal(new Set(questions.map(q => q.text)).size, 60)
  assert.equal(questions.length, 60)
  for (const [group, count] of Object.entries({ zh: 20, code: 10, time: 10, none: 10, guard: 10 })) {
    const cases = questions.filter(q => q.group === group)
    assert.equal(cases.filter(q => q.split === 'train').length, count * 0.8)
    assert.equal(cases.filter(q => q.split === 'holdout').length, count * 0.2)
  }
  for (const actor of Object.values(actors)) {
    assert.deepEqual([...actor.allowed, ...actor.forbidden].sort(), ids(rows).sort())
    assert.deepEqual([...actor.inject, ...actor.forbiddenInPrompt].sort(), ids(rows).sort())
    assert.ok(actor.inject.every(id => actor.allowed.includes(id)))
  }
  for (const q of questions) {
    assert.ok(q.text.includes(q.query) && q.query, q.id)
    assert.equal(q.relevant.length === 0, ['none', 'guard'].includes(q.group))
    for (const id of q.relevant) {
      assert.ok(actors[q.actor].allowed.includes(id), q.id)
      assert.ok(snapshot[q.source].includes(byId(id)) && byId(id).content.includes(q.evidence[id]))
    }
  }
  assert.ok(byId('doc-week').updatedAt < clock - 30 * 86_400_000)
  assert.equal(byId('doc-week').title, byId('doc-foreign').title)
  assert.equal(byId('mem-build').title, byId('mem-review').title)
  assert.ok(byId('doc-sample').content.indexOf('八百组') > 600)
})

test('#291 hit is per question, recall per ID, MRR extends past five, get needs an actual entry', () => {
  const q = { relevant: ['a', 'b'], evidence: { a: 'alpha', b: 'beta' } }
  const originals = new Map([['a', 'alpha'], ['b', 'beta']])
  const ranked = order => new Map(order.map(id => [id, id === 'b' ? 'beta' : 'title']))
  const hit = score(q, ranked(['x', 'a', 'y', 'z', 'w', 'b']), originals)
  const late = score(q, ranked(['x', 'y', 'z', 'w', 'v', 'a']), originals)
  const miss = score(q, new Map(), originals)
  assert.deepEqual([hit.rank, hit.answerRank, hit.getRank], [2, 6, 2])
  assert.deepEqual([miss.rank, miss.answerRank, miss.getRank], [0, 0, 0])
  const cases = [hit, late, miss].map(s => ({ ...q, baseline: s, compact: s, search: s }))
  const negative = (group, search) => ({ relevant: [], group, search })
  const result = metrics([...cases, negative('none', miss), negative('none', hit), negative('guard', miss)])
  assert.deepEqual(result.search.hit5, { n: 1, d: 3, value: 0.333333 })
  assert.deepEqual(result.search.recall5, { n: 1, d: 6, value: 0.166667 })
  assert.equal(result.search.mrr.n, 1 / 2 + 1 / 6)
  assert.equal(result.search.mrr.d, 3)
  assert.equal(result.search.answer5.n, 0)
  assert.equal(result.search.withGet5.n, 1)
  assert.deepEqual(result.rejection, { n: 1, d: 2, value: 0.5 })
  assert.equal(metrics([]).search.hit5.value, null)
  assert.deepEqual(regressions([{ baseline: hit, compact: late }])[0].changes,
    { rank: [2, 6], getRank: [2, 6], answerRank: [6, 0], lostAt5: ['a'] })
})

test('#291 list and get follow card/review/executor bindings and escaped literal search', async () => {
  const worker = reader(snapshot, actors.builder)
  const reviewer = reader(snapshot, actors.reviewer)
  const exec = reader(snapshot, actors.executor)
  const chief = reader(snapshot, actors.chief)
  const docs = async (call, args) => ids((await call('list_documents', args)).data.documents)
  const mem = async (call, args) => ids((await call('list_memories', args)).data.memories)
  assert.deepEqual(await docs(worker, { query: '  PARSE_ROW ' }), ['doc-detail'])
  assert.deepEqual(await docs(worker, { query: 'parse%row' }), [])
  assert.deepEqual(await docs(worker, { query: 'parse__ow' }), [])
  assert.deepEqual(await docs(worker, { query: '归档窗口' }), ['doc-window', 'doc-week'])
  assert.deepEqual(await docs(worker, { project_id: 'proj-south' }), [])
  assert.deepEqual(await docs(chief, { project_id: 'proj-south' }), ['doc-foreign'])
  assert.deepEqual(await docs(exec, {}), ['doc-print'])
  assert.deepEqual(await mem(worker, { scope: 'agent' }), ['mem-build'])
  assert.deepEqual(await mem(reviewer, { scope: 'agent' }), ['mem-review'])
  assert.deepEqual(await mem(worker, { query: '压缩', status: 'active' }), ['mem-gzip'])
  assert.deepEqual(await mem(worker, { status: 'archived' }), ['mem-zip'])
  const denied = await exec('get_document', { document_id: 'doc-draft' })
  assert.deepEqual(denied, { ok: false, error: 'Document not found: doc-draft' })
})

test('#291 forbidden title, ID, summary and count each fail independently, including plain text and metadata', () => {
  const hidden = byId('doc-draft')
  for (const [text, counts] of [[hidden.id, []], [hidden.title, []], [hidden.content, []], ['', [[2, 1]]]]) {
    assert.throws(() => checkLeaks(snapshot, [hidden.id], text, counts), assert.AssertionError)
  }
  const control = { content: '摘要', data: { total: 1, truncated: false } }
  for (const value of [{ content: '摘要 ' + hidden.id }, { data: { total: 2, truncated: false } },
    { data: { total: 1, truncated: true } }]) {
    assert.throws(() => assertIsolated({ ...control, ...value }, control, 'list'), /forbidden/)
  }
})

test('#291 only local, exact, unambiguous history references on the same nonempty todo are paired', () => {
  const scope = actors.builder
  const close = byId('doc-cache')
  const original = byId('doc-sample')
  const pair = [close, original]
  assert.deepEqual(confirmedPairs(pair, scope), [pair])
  assert.deepEqual(confirmedPairs(documents, scope).map(ids), [
    ['doc-cache', 'doc-sample'], ['doc-retry', 'doc-replay'], ['doc-audit', 'doc-trail'],
  ])
  const another = { ...original, id: 'doc-second' }
  const unrelated = [
    pair.map(d => ({ ...d, todoId: '' })), pair.map(d => ({ ...d, todoId: '  ' })),
    pair.map(d => ({ ...d, todoId: scope.todoId })), pair.map(d => ({ ...d, topicId: scope.topicId })),
    [close, { ...original, topicId: scope.topicId }], [close, { ...original, todoId: 'td-other' }],
    [close, { ...original, projectId: 'proj-south' }], [close, { ...original, kind: 'note' }],
    [close, { ...original, content: '短便笺' }], [{ ...close, title: close.title + '副本' }, original],
    [{ ...close, content: '[近似](/api/documents/doc-sample-x)' }, original],
    [{ ...close, content: '[远程](https://example.org/api/documents/doc-sample)' }, original],
    [{ ...close, content: '同卡', meta: { tags: [original.id] } }, original],
    [{ ...close, content: close.content + documentReference(another) }, original, another],
    [...pair, { ...close, id: 'doc-double' }],
  ]
  for (const group of unrelated) {
    const { baseline, compact } = compareIndexes(group, scope)
    assert.deepEqual(compact, baseline)
  }
})

test('#291 real budgets, title and URL preservation, known IDs, actual deletion guard and prompt sanitization', () => {
  const copy = structuredClone(documents)
  const scope = actors.builder
  const { baseline, compact, budget } = compareIndexes(documents, scope)
  assert.equal(baseline.text, buildDocumentIndex(documents, { ...scope, env: {} }).text)
  assert.deepEqual(documents, copy)
  assert.equal(compact.documents.length, budget.maxItems)
  assert.ok(compact.text.length <= budget.maxChars)
  assert.ok(compact.documents.length > baseline.documents.length)
  assert.equal(compact.text.match(/```/g).length, 2)
  assert.doesNotMatch(compact.text, /\u202e|~~~|\n- \[伪造\]/)
  for (const pair of compact.pairs) {
    const entries = pair.map(id => documentReference(byId(id)))
    assert.ok(compact.text.split('\n').some(line => entries.every(s => line.includes(s))))
  }
  for (const id of ['doc-current', 'doc-route', 'doc-import', 'doc-detail']) {
    assert.equal(compact.previews.get(id), baseline.previews.get(id))
  }
  assert.deepEqual(verifyDelta(baseline, compact, budget), { before: 11, after: 14, removed: 0 })
  const missing = { ...compact, documents: compact.documents.filter(d => d.id !== 'doc-sample') }
  assert.throws(() => verifyDelta(baseline, missing, budget), /lost or changed/)
  const capped = compareIndexes(documents, { ...scope, budget: { maxItems: 5 } })
  assert.deepEqual(capped.compact, capped.baseline, 'do not pull the second entry across the item cap')
  const active = memories.filter(m => scope.inject.includes(m.id))
  assert.ok(buildMemoryHome(active, { env: {} }).stats.clipped > 0)
})

test('#291 end-to-end replay is read-only, deterministic and independent of host budgets and timezone', async t => {
  const expected = await benchmark({ details: true })
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  const child = spawn(process.execPath, [
    '--permission', '--allow-fs-read=.', '--no-experimental-sqlite', 'scripts/recall-bench.mjs', '--details',
  ], {
    cwd, env: { TZ: 'UTC', INFINITE_CODE_DOC_INDEX_MAX_CHARS: '400', INFINITE_CODE_MEMORY_MAX_ITEMS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => { if (child.exitCode === null) child.kill() })
  let out = ''
  let err = ''
  let closed = false
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
  child.on('close', () => { closed = true })
  await waitUntil(() => closed, { label: 'read-only replay exits and flushes stdout' })
  assert.equal(child.exitCode, 0, err)
  assert.deepEqual(JSON.parse(out), expected)
  const train = await benchmark({ trainOnly: true, details: true })
  assert.equal(train.results.length, 48)
  assert.ok(!train.holdout && train.results.every(q => q.split === 'train'))
  assert.deepEqual(train.train, expected.train)
  assert.deepEqual(expected.checks, {
    comparisons: 366, deniedGets: 154, recoveredLinks: 12, leaks: { id: 0, title: 0, summary: 0, count: 0 },
  })
  assert.equal(expected.holdout.questions, 12)
  assert.equal(expected.all.search.hit5.n, 37)
  assert.equal(expected.all.search.recall5.n, 39)
  assert.equal(expected.all.search.mrr.value, 0.8)
  assert.deepEqual(expected.all.rejection, { n: 7, d: 10, value: 0.7 })
  // #438: 14 entries / 2000 characters. The first five entries answer as many questions as before.
  assert.deepEqual(['baseline', 'compact'].map(key => expected.all[key].hit5.n), [14, 14])
  assert.equal(expected.all.baseline.entryAny.n, 28)
  assert.equal(expected.all.compact.entryAny.n, 28)
  assert.deepEqual(ids(expected.regressions).sort(), ['code02', 'zh05', 'zh07'])
  const long = expected.results.find(q => q.id === 'zh06')
  assert.deepEqual([long.search.rank, long.search.answerRank, long.search.getRank], [2, 0, 2])
})
