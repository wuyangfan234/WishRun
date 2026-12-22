// Explicit, read-only search only. Prompt selection and its budgets never use these scores.
import { documentInReadScope, sanitizeDocumentText } from './document-index.mjs'
import { memoryInScope } from './knowledge-scope.mjs'
import { memoryIdentifierMatches, memoryTextTokens } from './memory-ops.mjs'

export const QUERY_RANKINGS = ['literal', 'lexical', 'bm25']
export const DEFAULT_QUERY_RANKING = 'lexical'

const fold = text => String(text ?? '').replace(/[A-Z]/g, c => c.toLowerCase())
const isIdentifier = term => /^[a-z0-9]/.test(term)
const normalizeTerm = term => term.endsWith('.') ? term.slice(0, -1) : term
const cardPattern = /#\d+\b/g
const snippetLength = 160
const exactToken = 3

// Preserve repetitions and full field lengths. Store frequencies only for the query vocabulary.
function fieldStats(text, terms, literal) {
  const tf = new Map()
  let length = 0
  for (const token of memoryTextTokens(text)) {
    length++
    const term = normalizeTerm(token)
    if (terms.has(term)) tf.set(term, (tf.get(term) || 0) + 1)
  }
  return { tf, length, literal: fold(text).includes(literal) }
}

function bm25(tf, length, average, n, df) {
  const k1 = 1.2
  const b = 0.75
  const idf = Math.log1p((n - df + 0.5) / (df + 0.5))
  return idf * tf * (k1 + 1) / (tf + k1 * (1 - b + b * length / average))
}

// Sanitize the complete field before cutting a window so neither edge can cut a secret in half.
function snippet(text, { needle, priority }) {
  const clean = sanitizeDocumentText(text, Number.MAX_SAFE_INTEGER)
  if (clean.length <= snippetLength) return clean
  const folded = fold(clean)
  const target = sanitizeDocumentText(needle, Number.MAX_SAFE_INTEGER)
  let pos = folded.indexOf(target)
  if (priority === exactToken) {
    const tokens = target.startsWith('#') ? folded.matchAll(cardPattern) : memoryIdentifierMatches(folded)
    for (const token of tokens) {
      if (normalizeTerm(token[0]) === target) { pos = token.index; break }
    }
  }
  const width = snippetLength - 2
  const start = Math.min(clean.length - width, Math.max(0, pos - Math.max(0, (width - target.length) >> 1)))
  return (start ? '…' : '') + clean.slice(start, start + width).toWellFormed() + (start + width < clean.length ? '…' : '')
}

function annotate({ row, fields, anchor }, type) {
  const { field, needle } = anchor
  const todoId = row.todoId || row.sourceTodoId
  return {
    ...row,
    snippet: snippet(field === 'todoNumber' ? needle : row[field], anchor),
    matchedFields: fields,
    source: { type, id: row.id, field, ...(todoId && { todoId }) },
  }
}

function rank(rows, q, ranking, getTodoNumber, retainIdOnly) {
  const cards = new Set(q.match(cardPattern))
  const terms = new Set(Array.from(memoryTextTokens(q.replace(cardPattern, ' ')), normalizeTerm))
  const identifiers = [...terms].filter(isIdentifier)
  const df = new Map()
  const candidates = []
  let bodyLength = 0
  let titleLength = 0
  let count = 0
  for (const row of rows) {
    count++
    const title = fieldStats(row.title, terms, q)
    const content = fieldStats(row.content, terms, q)
    titleLength += title.length
    bodyLength += content.length
    const hits = new Set([...title.tf.keys(), ...content.tf.keys()])
    for (const term of hits) df.set(term, (df.get(term) || 0) + 1)

    const fields = []
    let anchor
    const match = (field, needle, priority) => {
      if (!fields.includes(field)) fields.push(field)
      if (!anchor || priority > anchor.priority) anchor = { field, needle, priority }
    }
    if (cards.size) {
      // Resolve only links on a visible row, inside the same project. A global memory is
      // never permission to look up a card in an arbitrary project.
      const pid = row.projectId || (row.scope === 'project' && row.scopeId)
      const tid = row.todoId || row.sourceTodoId
      const number = pid && tid && getTodoNumber?.(tid, pid)
      if (number && cards.has('#' + number)) match('todoNumber', '#' + number, 4)
      for (const key of ['title', 'content']) {
        const card = row[key]?.match(cardPattern)?.find(value => cards.has(value))
        if (card) match(key, card, exactToken)
      }
      if (!anchor) continue // #12 must not match #123 or a bare 12
    }
    for (const key of ['id', 'todoId', 'sourceTodoId', 'topicId', 'sourceTopicId']) {
      const id = fold(row[key])
      if (id && (id === q || terms.has(id))) match(key, id, key === 'id' ? 5 : 4)
    }
    const literal = title.literal || content.literal
    // Preserve literal substring hits (including short and punctuation-only queries). For
    // expansion require every identifier or at least half of the distinct Han bigrams.
    const covered = identifiers.length ? identifiers.every(term => hits.has(term))
      : hits.size > 0 && hits.size * 2 >= terms.size
    if (!literal && !anchor && (q.includes('%') || !covered)) continue

    for (const [key, stats] of [['content', content], ['title', title]]) {
      if (stats.literal) match(key, q, 2)
      for (const term of stats.tf.keys()) match(key, term, isIdentifier(term) ? exactToken : 1)
    }
    // SQLite can stream the corpus and re-read just the winners for snippet generation.
    candidates.push({ row: retainIdOnly ? { id: row.id } : row, title, content, fields, anchor, exactTitle: fold(row.title) === q })
  }

  const score = (stats, average) => {
    let value = 0
    for (const [term, tf] of stats.tf) {
      value += ranking === 'lexical' ? tf : bm25(tf, stats.length, average, count, df.get(term))
    }
    return value
  }
  for (const item of candidates) {
    item.score = 3 * score(item.title, titleLength / count) + score(item.content, bodyLength / count)
  }
  // Stable sort retains the original database order on ties.
  return candidates.sort((a, b) => b.anchor.priority - a.anchor.priority
    || b.exactTitle - a.exactTitle || b.score - a.score || b.title.literal - a.title.literal)
}

// The host supplies readScope separately from user filters. Scope precedes even corpus statistics,
// snippet selection, totals and LIMIT. The legacy path also serves as a reproducible control.
export function queryKnowledge(rows, {
  type, query, ranking, readScope, getTodoNumber, limit = 0, offset = 0, offsetFor, loadMatches,
}) {
  const visible = !readScope ? rows : rows.filter(row => type === 'document'
    ? documentInReadScope(row, readScope) : memoryInScope(row, readScope))
  const q = fold(query).trim()
  const mode = QUERY_RANKINGS.includes(ranking) ? ranking : DEFAULT_QUERY_RANKING
  const page = entries => {
    const start = offsetFor ? offsetFor(entries.length) : offset
    return limit ? entries.slice(start, start + limit) : entries
  }
  if (!q || mode === 'literal') {
    const matches = !q ? visible : visible.filter(row => fold(row.title).includes(q) || fold(row.content).includes(q))
    return { rows: page(matches), total: matches.length }
  }
  const matches = rank(visible, q, mode, getTodoNumber, Boolean(loadMatches))
  const selected = page(matches)
  const loaded = loadMatches?.(selected.map(item => item.row.id))
  return {
    rows: selected.map(item => annotate(loaded ? { ...item, row: loaded.get(item.row.id) } : item, type)),
    total: matches.length,
  }
}
