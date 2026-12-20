// Topic numbers (T-01, T-02 …) and the failed-topic locator. Pure helpers without JSX or DOM, so `node --test`
// imports them directly.
//
// They work with and without the kernel side of topic numbers:
// - With it, every topic carries `number` (permanent, never reused) and `lastError` (the last unresolved run fault,
//   cleared by the next reply): the number is shown everywhere a topic is named and the fault comes from lastError.
// - Without it neither field exists: every number helper returns '' (never T-undefined / T-00 / T-NaN) and the fault
//   state falls back to the topic's trailing failed system message, so the red mark, the failure toast and the
//   diagnostics copy keep working.
// The format matches the kernel's formatTopicCode: 1..9 padded to two digits, 10 and up as they are.

/** 1 → T-01, 70 → T-70, 100 → T-100; anything that is not a positive safe integer → ''. */
export function formatTopicCode(number) {
  const n = Number(number)
  if (!Number.isSafeInteger(n) || n <= 0) return ''
  return `T-${n < 10 ? `0${n}` : n}`
}

export function topicCode(topic) {
  return formatTopicCode(topic?.number)
}

/** 「T-70 title」; without a number the title as it is. */
export function topicDisplayTitle(topic, fallback = '') {
  const title = String(topic?.title || fallback || '')
  const code = topicCode(topic)
  return code ? `${code} ${title}`.trim() : title
}

/** Locator to paste into a report: 「T-70 (topic-id)」; without a number the topic id alone. */
export function topicLocatorText(topic) {
  const id = String(topic?.id || '')
  const code = topicCode(topic)
  if (!id) return code
  return code ? `${code} (${id})` : id
}

/**
 * Set or replace the `topic` query parameter of `href`, keeping every other parameter (?todo=, ?theme= …) and the
 * hash; an empty topic id removes the parameter. Returns path + query + hash for a same-origin replaceState, or ''
 * when `href` does not parse.
 */
export function withTopicParam(href, topicId) {
  let url
  try { url = new URL(String(href || '')) } catch { return '' }
  const id = String(topicId || '')
  if (id) url.searchParams.set('topic', id)
  else url.searchParams.delete('topic')
  return `${url.pathname}${url.search}${url.hash}`
}

/** Direct link to a topic: <origin>/?topic=<id>. */
export function topicLink(topic, origin = '') {
  const id = String(topic?.id || '')
  if (!id) return ''
  return `${String(origin || '').replace(/\/+$/, '')}/?topic=${encodeURIComponent(id)}`
}

/** 「Copy number and link」: 「T-70 title (topic-id)」 on the first line, the direct link on the second. */
export function topicShareText(topic, origin = '') {
  const code = topicCode(topic)
  const head = [code, String(topic?.title || '').trim()].filter(Boolean).join(' ')
  const id = String(topic?.id || '')
  const first = id ? `${head} (${id})`.trim() : head
  const link = topicLink(topic, origin)
  return link ? `${first}\n${link}` : first
}

// ---------------------------------------------------------------- search by number / id

/** T-70 / t-70 / T70 / #70 / 70 / T-070 → 70; anything else → 0 (same rule as the kernel's parseTopicNumberQuery). */
export function parseTopicNumberQuery(query) {
  const m = /^(?:t-?|#)?0*(\d{1,9})$/i.exec(String(query ?? '').trim())
  if (!m) return 0
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/** 「topic-<hex…>」 or a bare hex fragment of at least 4 characters → the lower-cased fragment; anything else → ''. */
export function parseTopicIdQuery(query) {
  const q = String(query ?? '').trim().toLowerCase()
  if (/^topic-[0-9a-f-]{1,40}$/.test(q)) return q
  if (/^[0-9a-f]{4,36}$/.test(q)) return q
  return ''
}

/** ⌘K keywords: t-70 t70 #70 70 plus the topic id with and without its prefix (only the id without a number). */
export function topicSearchKeywords(topic) {
  const parts = []
  const n = Number(topic?.number)
  if (Number.isSafeInteger(n) && n > 0) {
    const code = formatTopicCode(n).toLowerCase()
    parts.push(code, code.replace('-', ''), `#${n}`, String(n))
  }
  const id = String(topic?.id || '').toLowerCase()
  if (id) parts.push(id, id.replace(/^topic-/, ''))
  return parts.join(' ')
}

/** Exact locator hit: 2 = the number matches, 1 = the topic id contains the fragment, 0 = not a locator query or no hit. */
export function topicLocatorRank(topic, query) {
  const n = parseTopicNumberQuery(query)
  if (n && Number(topic?.number) === n) return 2
  const idPart = parseTopicIdQuery(query)
  if (idPart && String(topic?.id || '').toLowerCase().includes(idPart)) return 1
  return 0
}

// ---------------------------------------------------------------- fault state

const ERROR_SUMMARY_MAX = 140

/** First non-empty line, whitespace collapsed, cut by code point and closed with 「…」. */
export function summarizeTopicError(text, max = ERROR_SUMMARY_MAX) {
  const line = String(text || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || ''
  const flat = line.replace(/\s+/g, ' ')
  const chars = Array.from(flat)
  return chars.length <= max ? flat : `${chars.slice(0, Math.max(1, max - 1)).join('')}…`
}

/**
 * A system message that reports a run fault: a failed run (run_failed, or any errorCode / error), a queued turn that
 * could not start, or a stall-watchdog abort (an automatic switch to a fallback model is not a fault).
 */
export function isTopicFailureMessage(message) {
  if (!message || message.role !== 'system') return false
  const meta = message.meta && typeof message.meta === 'object' ? message.meta : {}
  if (meta.kind === 'run_failed' || meta.kind === 'queue_launch_failed' || meta.errorCode || meta.error) return true
  return meta.kind === 'topic.stall.healed' && !meta.failover
}

function lastMessage(topic) {
  const list = Array.isArray(topic?.messages) ? topic.messages : []
  return list.length ? list[list.length - 1] : null
}

/**
 * The topic's current fault, or null. `topic.lastError` first (kept until the next successful reply); without it the
 * trailing failed system message (kernels without lastError, and faults recorded before it existed). `key` tells a
 * new fault from one already seen (notification dedup).
 */
export function getTopicErrorState(topic) {
  if (!topic) return null
  const le = topic.lastError
  if (le && typeof le === 'object' && (le.error || le.errorCode)) {
    const at = Number(le.at) || 0
    return {
      source: 'lastError',
      errorCode: String(le.errorCode || ''),
      error: String(le.error || ''),
      summary: summarizeTopicError(le.error || le.errorCode),
      runId: String(le.runId || ''),
      sessionId: String(le.sessionId || ''),
      messageId: String(le.messageId || ''),
      at,
      key: `le:${le.messageId || le.runId || ''}:${at}`,
    }
  }
  const tail = lastMessage(topic)
  if (!isTopicFailureMessage(tail)) return null
  const meta = tail.meta || {}
  const text = meta.error || tail.content || meta.kind || ''
  return {
    source: 'message',
    errorCode: String(meta.errorCode || meta.kind || ''),
    error: String(text),
    summary: summarizeTopicError(text),
    runId: String(meta.runId || tail.runId || ''),
    sessionId: String(meta.sessionId || ''),
    messageId: String(tail.id || ''),
    at: Number(tail.createdAt) || 0,
    key: `msg:${tail.id || ''}`,
  }
}

/** Red mark on a topic row: not archived, not running (a running row keeps its pulse dot) and a fault on record. */
export function showsTopicErrorMark(topic, { running } = {}) {
  if (!topic || topic.archived) return false
  if (running ?? Boolean(topic.running)) return false
  return Boolean(getTopicErrorState(topic))
}

/** Tooltip detail for the red mark: 「errorCode · summary」 (either alone when the other is missing). */
export function topicErrorDetail(state) {
  if (!state) return ''
  return [state.errorCode, state.summary].filter(Boolean).join(' · ')
}

/** Count every red mark, but only add a topic to the total if it wasn't already unread or pending. */
export function foldTopicErrorsIntoAttention(base, topics, { faulted = tp => showsTopicErrorMark(tp), attended = () => false } = {}) {
  let error = 0
  let attention = Number(base?.attention) || 0
  for (const tp of topics || []) {
    if (!tp || tp.archived || !faulted(tp)) continue
    error++
    if (!attended(tp)) attention++
  }
  return { ...base, error, attention }
}

// ---------------------------------------------------------------- diagnostics copy

/**
 * 「[T-70] title | topicId=… | errorCode=… | runId=… | sessionId=… | time | summary」. The message's own meta comes
 * first; topic.lastError fills the gaps when it describes the same message. Without a number the 「[T-xx] 」 prefix is
 * left out; an empty field is written as 「-」 so the columns stay in place for grep.
 */
export function buildTopicDiagnostic({ topic = null, message = null, timeText = '' } = {}) {
  const meta = message?.meta && typeof message.meta === 'object' ? message.meta : {}
  const le = topic?.lastError && typeof topic.lastError === 'object' ? topic.lastError : null
  const sameAsLast = Boolean(le) && (!message?.id || !le.messageId || le.messageId === message.id)
  const pick = (...vals) => vals.map(v => String(v ?? '').trim()).find(Boolean) || '-'
  const code = topicCode(topic)
  const title = String(topic?.title || '').trim() || '-'
  const errorText = meta.error || message?.content || (sameAsLast ? le.error : '')
  const fields = [
    `${code ? `[${code}] ` : ''}${title}`,
    `topicId=${pick(topic?.id, message?.topicId)}`,
    `errorCode=${pick(meta.errorCode, sameAsLast ? le.errorCode : '', meta.kind)}`,
    `runId=${pick(meta.runId, message?.runId, sameAsLast ? le.runId : '')}`,
    `sessionId=${pick(meta.sessionId, sameAsLast ? le.sessionId : '', topic?.sessionId)}`,
    pick(timeText),
    pick(summarizeTopicError(errorText, 300)),
  ]
  return fields.join(' | ')
}
