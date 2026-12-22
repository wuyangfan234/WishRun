// Offline presentation experiment only. Keep both original records for ranking, get and delta.
import assert from 'node:assert/strict'
import {
  buildDocumentIndex, DOC_INDEX_SUMMARY_CHARS, documentInInjectionScope, sanitizeDocumentText,
} from '../src/core/document-index.mjs'
import { DOCUMENT_ID_RE, documentReference, documentUrl, extractDocumentRefs } from '../src/shared/reply-length.mjs'
import { MAX_TITLE_CHARS } from '../src/core/diff-budget.mjs'

const delivery = d => d.title.endsWith('（交付报告）')

export function confirmedPairs(rows, scope) {
  const cards = new Map()
  for (const d of rows) {
    if (!scope.projectId || d.projectId !== scope.projectId || !documentInInjectionScope(d, scope)
      || d.kind !== 'report' || !d.todoId?.trim() || d.todoId === scope.todoId
      || (scope.topicId && d.topicId === scope.topicId) || !DOCUMENT_ID_RE.test(d.id)) continue
    if (!cards.has(d.todoId)) cards.set(d.todoId, [])
    cards.get(d.todoId).push(d)
  }
  const pairs = []
  for (const reports of cards.values()) {
    const deliveries = reports.filter(delivery)
    if (deliveries.length !== 1) continue
    const [close] = deliveries
    // Only explicit local Markdown references. A similar ID, a shared tag or a card number proves nothing.
    const refs = extractDocumentRefs(close.content.replace(/https?:\/\/[^\s)]+/gi, ''))
    const originals = reports.filter(d => !delivery(d) && refs.includes(d.id))
    if (originals.length === 1 && originals[0].content.length > DOC_INDEX_SUMMARY_CHARS) {
      pairs.push([close, originals[0]])
    }
  }
  return pairs
}

function render(index, candidates) {
  const { documents, text } = index
  const lines = text.split('\n')
  const start = lines.findIndex(line => line.startsWith('- ['))
  const previews = new Map()
  const positions = new Map()
  for (const [i, d] of documents.entries()) {
    const line = lines[start + i]
    assert.ok(line?.includes('(' + documentUrl(d.id) + ')'), 'document index format changed')
    positions.set(d.id, start + i)
    previews.set(d.id, line)
  }
  const pairs = []
  for (const pair of candidates) {
    if (!pair.every(d => positions.has(d.id))) continue
    const [first, second] = pair.toSorted((a, b) => positions.get(a.id) - positions.get(b.id))
    const entries = [first, second].map(d => (delivery(d) ? '交付 ' : '原文 ') +
      documentReference({ id: d.id, title: sanitizeDocumentText(d.title, MAX_TITLE_CHARS) }))
    const combined = '- [report|本项目] ' + entries.join(' · ')
    const a = positions.get(first.id)
    const b = positions.get(second.id)
    if (combined.length >= lines[a].length + lines[b].length + 1) continue
    lines[a] = combined
    lines[b] = null
    previews.set(first.id, entries[0])
    previews.set(second.id, entries[1])
    pairs.push(pair.map(d => d.id))
  }
  return { text: lines.filter(line => line !== null).join('\n'), previews, documents, pairs, omittedIds: index.stats.omittedIds }
}

export function compareIndexes(rows, scope) {
  const options = { ...scope, env: {} }
  const current = buildDocumentIndex(rows, options)
  const { budget } = current.stats
  const baseline = render(current, [])
  const candidates = confirmedPairs(rows, scope)
  let compact = render(current, candidates)
  // Credit only measured savings, including line breaks. Let the production selector itself
  // recalculate the notice, item cap and last summary. Stop when the visible prefix stops growing.
  let selection = current
  while (compact.pairs.length && compact.omittedIds.length && compact.documents.length < budget.maxItems) {
    const saved = selection.text.length - compact.text.length
    const next = buildDocumentIndex(rows, { ...options, budget: { ...budget, maxChars: budget.maxChars + saved } })
    if (next.documents.length <= selection.documents.length) break
    const trial = render(next, candidates)
    if (trial.text.length > budget.maxChars) break
    compact = trial
    selection = next
  }
  assert.ok(compact.text.length <= budget.maxChars && compact.documents.length <= budget.maxItems)
  return { baseline, compact, budget }
}
