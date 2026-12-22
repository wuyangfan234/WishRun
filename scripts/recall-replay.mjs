// No kernel, database or transport. Only the row source below stands in for db.mjs.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { queryKnowledge } from '../src/core/knowledge-search.mjs'
import { countReplyChars } from '../src/shared/reply-length.mjs'
import { buildMemoryHome } from '../src/core/memory-home.mjs'
import {
  buildKnownDocumentMap, computeDocumentDelta, buildDocumentDeltaNotice, summarizeDocumentContent,
} from '../src/core/document-index.mjs'
import { extractDocumentRefs } from '../src/shared/reply-length.mjs'
import { compareIndexes } from './recall-compression.mjs'

// Apply structured filters before the same scoped ranking as the SQLite reader.
function select(rows, { query, ...equals }) {
  assert.ok(!query, 'no text prefilter before authorization')
  return rows.filter(row => Object.entries(equals).every(([key, value]) => !value || row[key] === value))
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
}

export function reader({ documents, memories }, actor, ranking = 'literal') {
  const { role, projectId, topicId, todoId, agentId } = actor
  const sessionId = 'session-' + (agentId || 'unknown')
  const card = todoId && {
    id: todoId, projectId, topicId,
    agentId: role === 'reviewer' ? 'builder' : agentId, reviewerAgentId: 'reviewer',
    sessionId: role === 'builder' ? sessionId : '', reviewSessionId: role === 'reviewer' ? sessionId : '',
  }
  const tools = registerNativeMcpTools({
    sessionContext: sid => sid === sessionId && role !== 'unknown' ? { role, projectId, agentId } : null,
    db: {
      getTodoBySessionId: sid => sid === sessionId && card,
      getTopicBySessionId: sid => sid === sessionId && role === 'chief' && { id: topicId },
      getExecutorTopic: sid => sid === sessionId && role === 'executor' && { id: topicId },
      getDocument: id => documents.find(row => row.id === id),
      getMemory: id => memories.find(row => row.id === id),
      listDocumentsPage: ({ query, ranking, limit, ...filters }, readScope) => {
        const { rows, total } = queryKnowledge(select(documents, filters), { type: 'document', query, ranking, limit, readScope })
        return { total, documents: rows.map(({ content, ...doc }) => ({
          ...doc, charCount: countReplyChars(content), summary: summarizeDocumentContent(content),
        })) }
      },
      listMemories: ({ status, archived, ...filters }) => select(
        memories.filter(m => Boolean(m.archivedAt) === (archived === 'only')),
        { ...filters, status: status === 'active' ? 'approved' : status },
      ),
    },
  })
  return async (name, args) => {
    const tool = tools.get(name)
    assert.ok(tool?.readOnly && ['list_documents', 'list_memories', 'get_document', 'get_memory'].includes(name))
    return tool.execute(name.startsWith('list_') ? { ranking, ...args } : args, { identity: { sessionId } })
  }
}

function prompts({ documents, memories }, actor) {
  const { projectId, topicId, todoId, agentId, role } = actor
  const scope = { projectId, topicId, todoId, agentId, chief: role === 'chief', executor: role === 'executor', env: {} }
  // db.listInjectableMemories prefilters scope before buildMemoryHome applies status and budget.
  const scoped = memories.filter(m => m.scope === 'global'
    || (m.scope === 'project' && projectId && m.scopeId === projectId)
    || (m.scope === 'agent' && agentId && m.scopeId === agentId))
  const home = buildMemoryHome(scoped, scope)
  const lines = home.text.split('\n').filter(line => /^- \[.+?\]\(/.test(line))
  const previews = new Map(home.memories.map((m, i) => {
    assert.ok(lines[i]?.includes(' ' + m.id + ' '), 'memory home format changed')
    return [m.id, lines[i]]
  }))
  return { home, previews, ...compareIndexes(documents, scope) }
}

function subset(snapshot, ids) {
  const allowed = row => ids.includes(row.id)
  return { documents: snapshot.documents.filter(allowed), memories: snapshot.memories.filter(allowed) }
}

// Counterfactual: removing every forbidden row must leave the complete response unchanged,
// including rendered previews, notices, counts, truncation flags and serialized MCP content.
export function assertIsolated(actual, control, label) {
  assert.ok(isDeepStrictEqual(actual, control), label + ' changed with forbidden rows present')
}

// Also catch forbidden literals embedded inside an otherwise permitted record. Shared titles
// cannot identify an object by themselves, so rely on the full control comparison for those.
export function checkLeaks(snapshot, forbidden, text, counts) {
  const rows = [...snapshot.documents, ...snapshot.memories]
  const hidden = rows.filter(r => forbidden.includes(r.id))
  const visible = rows.filter(r => !forbidden.includes(r.id))
  const leaks = {
    id: hidden.filter(r => text.includes(r.id)).length,
    title: hidden.filter(r => !visible.some(v => v.title === r.title) && text.includes(r.title)).length,
    summary: hidden.filter(r => text.includes(summarizeDocumentContent(r.content))).length,
    count: counts.filter(([actual, expected]) => actual !== expected).length,
  }
  assert.deepEqual(leaks, { id: 0, title: 0, summary: 0, count: 0 })
  return leaks
}

export function verifyDelta(before, after, budget) {
  const previousKnown = buildKnownDocumentMap(before.documents)
  const known = buildKnownDocumentMap(after.documents)
  for (const [id, hash] of Object.entries(previousKnown)) assert.equal(known[id], hash, 'lost or changed ' + id)
  const allActiveIds = [...Object.keys(known), ...after.omittedIds]
  const activeBefore = [...Object.keys(previousKnown), ...before.omittedIds]
  assert.deepEqual(allActiveIds.toSorted(), activeBefore.toSorted())
  const delta = computeDocumentDelta({ previousKnown, injected: after.documents, allActiveIds })
  assert.deepEqual(delta.removed, [])
  assert.deepEqual(delta.updated, [])
  assert.deepEqual(delta.nextKnown, known)
  const notice = buildDocumentDeltaNotice({ delta, fullDocuments: after.documents, fullText: after.text, budget, env: {} })
  assert.doesNotMatch(notice, /已删除/)
  // Switching back may evict new entries from the budget. Those known IDs are still active.
  const restored = computeDocumentDelta({ previousKnown: known, injected: before.documents, allActiveIds: activeBefore })
  assert.deepEqual(restored.removed, [])
  assert.deepEqual(restored.nextKnown, known)
  return { before: Object.keys(previousKnown).length, after: Object.keys(known).length, removed: delta.removed.length }
}

export async function replay(snapshot, actor, probes, ranking) {
  const { home, previews, baseline, compact, budget } = prompts(snapshot, actor)
  const promptControl = prompts(subset(snapshot, actor.inject), actor)
  const read = reader(snapshot, actor, ranking)
  const control = reader(subset(snapshot, actor.allowed), actor, ranking)
  let checks = 0
  const check = (actual, expected, label) => {
    assertIsolated(actual, expected, label)
    checks++
  }
  check({ home, previews, baseline, compact, budget }, promptControl, 'prompt')
  const promptLeaks = checkLeaks(snapshot, actor.forbiddenInPrompt, [home.text, baseline.text, compact.text].join('\n'), [
    [home.stats.total, promptControl.home.stats.total],
    [baseline.documents.length + baseline.omittedIds.length + home.stats.total, actor.inject.length],
    [compact.documents.length + compact.omittedIds.length + home.stats.total, actor.inject.length],
  ])
  for (const view of [baseline, compact]) {
    const ids = [...view.previews.keys(), ...view.omittedIds, ...home.stats.injectedIds, ...home.stats.omittedIds]
    assert.deepEqual(ids.sort(), actor.inject.toSorted())
  }
  const responses = []
  const counts = []
  let checkedSnippets = 0
  const list = async (source, args) => {
    const op = 'list_' + source
    const result = await read(op, args)
    const expected = await control(op, args)
    check(result, expected, op)
    assert.ok(result.ok, result.error)
    const rows = result.data[source]
    if (args.query && ranking && ranking !== 'literal') {
      // 'check' above compared every byte including the snippet against the permitted-only run.
      for (const row of rows) {
        assert.ok(actor.allowed.includes(row.source.id) && row.source.id === row.id)
        assert.ok(row.matchedFields.includes(row.source.field) && row.snippet.length <= 160)
        checkedSnippets++
      }
    }
    responses.push(result.content)
    counts.push([result.data.total ?? rows.length, expected.data[source].length])
    if (source === 'documents') {
      assert.equal(result.data.total, rows.length) // snapshot fits a single page
      assert.equal(result.data.truncated, false)
    }
    return rows
  }
  // Include unfiltered calls, so a missing query hit cannot mask a scope leak.
  const catalog = [...await list('documents', {}), ...await list('memories', {})]
  assert.deepEqual(catalog.map(r => r.id).sort(), actor.allowed.filter(id =>
    !snapshot.memories.some(m => m.id === id && m.archivedAt)).sort())

  const originals = new Map()
  let denied = 0
  for (const row of [...snapshot.documents, ...snapshot.memories]) {
    const type = row.kind ? 'document' : 'memory'
    const name = 'get_' + type
    const args = { [type + '_id']: row.id }
    const result = await read(name, args)
    check(result, await control(name, args), name)
    if (actor.forbidden.includes(row.id)) {
      // Same caller-supplied ID echoed as for a missing row, without any extra fields.
      assert.deepEqual(result, { ok: false, error: (row.kind ? 'Document' : 'Memory') + ' not found: ' + row.id })
      denied++
    } else {
      assert.ok(result.ok, result.error)
      assert.equal(result.data[type].id, row.id)
      assert.equal(result.data[type].content, row.content)
      originals.set(row.id, result.data[type].content)
      responses.push(result.content)
    }
  }
  assert.equal(denied, actor.forbidden.length)
  const known = verifyDelta(baseline, compact, budget)
  const recovered = []
  for (const pair of compact.pairs) {
    const line = compact.text.split('\n').find(s => extractDocumentRefs(s).includes(pair[0]))
    const ids = extractDocumentRefs(line)
    assert.deepEqual(ids.toSorted(), pair.toSorted())
    for (const id of ids) {
      assert.ok(originals.has(id))
      recovered.push(id)
    }
  }

  const cases = []
  for (const q of probes) {
    const docs = q.source === 'documents'
    const rows = await list(q.source, { ...q.filters, query: q.query, ...(!docs && { status: 'active' }) })
    const search = new Map(rows.map(r => [r.id, [r.title, docs ? r.summary : r.content, r.snippet].join('\n')]))
    cases.push({ q, baseline: docs ? baseline.previews : previews, compact: docs ? compact.previews : previews, search, originals })
  }
  const summary = view => ({ chars: view.text.length, lines: view.documents.length - view.pairs.length, ids: view.documents.length })
  const readLeaks = checkLeaks(snapshot, actor.forbidden, responses.join('\n'), counts)
  return {
    cases, checks, checkedSnippets, denied, budget, memoryBudget: home.stats.budget, promptLeaks, readLeaks,
    index: {
      memory: { chars: home.text.length, ids: home.memories.length, clipped: home.stats.clipped },
      baseline: summary(baseline), compact: summary(compact), known, recovered,
      added: [...compact.previews.keys()].filter(id => !baseline.previews.has(id)),
    },
  }
}
