// Sidebar "unread reply" dot and "needs a look" filter: pure helpers (no JSX or DOM, so node --test can import
// them). Read state is client-only: it lives in this browser's localStorage and is never sent to the kernel.
//
// "Unread" (a reply you have not looked at; looking at the topic clears it) is kept apart from "pending" (an
// ask_user decision, `topic.waiting`; only answering it clears it). Nothing here touches `waiting`.
//
// Stored value: { v: 1, floor, topics: { [topicId]: { id, at } } }
// - topics[id]: the newest reply (assistant or chief message) read in that topic, as message id + createdAt (ms).
// - floor: a topic without a cursor counts as read up to this time. It is set when the store is first seeded, so
//   topics on later pages that the seed never saw stay read, and raised when old cursors are trimmed, so a trimmed
//   topic does not come back as unread. A topic created after the seed is unread once it has a newer reply.
//
// Replies are ordered by time, then by id, so every tab agrees on which of two replies is newer and a cursor only
// ever moves forward (two tabs can never undo each other's writes).
//
// Snapshots carry only the newest message of the topics that are not open ('tail' windows), so a notice posted
// after a reply hides that reply. The page therefore remembers the newest reply it has seen per topic
// (rememberTopicReplies). A reply already hidden that way when the page loads shows up once the topic is opened.

export const TOPIC_READ_CURSORS_KEY = 'infinite-code:topic-read-cursors'
export const TOPIC_READ_CURSORS_LIMIT = 500
export const REPLY_ROLES = Object.freeze(['assistant', 'chief'])

function store(s) {
  if (s) return s
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

const num = v => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** A reply is a lead or executor agent message (role assistant, or the older `chief`); never user or system. */
export function isReplyMessage(message) {
  return Boolean(message) && REPLY_ROLES.includes(message.role)
}

/** True when reply `a` comes after reply `b` (later time; same time: greater id). Missing `b`: any `a` is after. */
export function isReplyAfter(a, b) {
  if (!a?.id) return false
  if (!b?.id) return true
  const ta = num(a.at)
  const tb = num(b.at)
  return ta > tb || (ta === tb && String(a.id) > String(b.id))
}

/** The newer of two replies ({ id, at } or null). */
export function newerReply(a, b) {
  return isReplyAfter(a, b) ? a : (b || a || null)
}

/** Newest reply among the topic's loaded messages: { id, at } or null. A reply without a time uses lastMessageAt. */
export function latestTopicReply(topic) {
  const list = Array.isArray(topic?.messages) ? topic.messages : []
  let best = null
  for (const m of list) {
    if (!isReplyMessage(m) || !m.id) continue
    best = newerReply(best, { id: String(m.id), at: num(m.createdAt) || num(topic?.lastMessageAt) })
  }
  return best
}

const sameReply = (a, b) => (a && b ? a.id === b.id && a.at === b.at : !a && !b)

/**
 * Newest reply seen per topic in this page's snapshots: { [topicId]: { id, at } }. A full message window is
 * authoritative and replaces what was remembered; a 'tail' or 'cached' window can only move it forward. Returns the
 * same object when nothing changed.
 */
export function rememberTopicReplies(known, topics) {
  const prev = known && typeof known === 'object' ? known : {}
  let next = prev
  for (const tp of topics || []) {
    if (!tp?.id || !Array.isArray(tp.messages)) continue
    const kind = tp.messagesWindow || 'full'
    if (kind === 'none') continue
    const seen = latestTopicReply(tp)
    const value = kind === 'full' ? seen : newerReply(prev[tp.id], seen)
    if (sameReply(value, prev[tp.id])) continue
    if (next === prev) next = { ...prev }
    if (value) next[tp.id] = value
    else delete next[tp.id]
  }
  return next
}

function normalizeCursors(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const topics = {}
  const src = raw.topics && typeof raw.topics === 'object' && !Array.isArray(raw.topics) ? raw.topics : {}
  for (const [tid, cur] of Object.entries(src)) {
    if (!tid || !cur || typeof cur !== 'object' || !cur.id) continue
    topics[tid] = { id: String(cur.id), at: num(cur.at) }
  }
  return { v: 1, floor: num(raw.floor), topics }
}

/** Empty cursors, for a page that has to keep working without a readable store. */
export function emptyTopicReadCursors(floor = 0) {
  return { v: 1, floor: num(floor), topics: {} }
}

/**
 * Stored cursors, or null when nothing is stored yet (the caller then seeds a baseline). An unreadable store or a
 * corrupt value also returns null: seeding again marks the current topics read, the safe direction.
 */
export function readTopicReadCursors(s) {
  try {
    const raw = store(s)?.getItem(TOPIC_READ_CURSORS_KEY)
    if (raw == null || raw === '') return null
    return normalizeCursors(JSON.parse(raw))
  } catch {
    return null
  }
}

/** Keep the `limit` most recently read cursors; the floor rises to the newest dropped `at`. */
export function trimTopicReadCursors(cursors, limit = TOPIC_READ_CURSORS_LIMIT) {
  const c = normalizeCursors(cursors) || emptyTopicReadCursors()
  const entries = Object.entries(c.topics)
  const max = Math.max(0, Math.floor(Number(limit)) || 0)
  if (entries.length <= max) return c
  entries.sort((a, b) => b[1].at - a[1].at)
  const dropped = entries.slice(max)
  const floor = Math.max(c.floor, ...dropped.map(([, cur]) => cur.at))
  return { v: 1, floor, topics: Object.fromEntries(entries.slice(0, max)) }
}

/** Per topic keep the newer cursor, and the higher floor. Every write merges, so tabs never undo each other. */
export function mergeTopicReadCursors(a, b) {
  const x = normalizeCursors(a)
  const y = normalizeCursors(b)
  if (!x) return y
  if (!y) return x
  const topics = { ...x.topics }
  for (const [tid, cur] of Object.entries(y.topics)) {
    if (isReplyAfter(cur, topics[tid])) topics[tid] = cur
  }
  return { v: 1, floor: Math.max(x.floor, y.floor), topics }
}

/**
 * Write the cursors merged with whatever another tab stored meanwhile, then trimmed. Returns the cursors that now
 * apply; a failing store (private mode, quota) is ignored and the cursors still apply to this page.
 */
export function writeTopicReadCursors(cursors, s, limit = TOPIC_READ_CURSORS_LIMIT) {
  let next = normalizeCursors(cursors) || emptyTopicReadCursors()
  try {
    const st = store(s)
    next = trimTopicReadCursors(mergeTopicReadCursors(readTopicReadCursors(st), next), limit)
    st?.setItem(TOPIC_READ_CURSORS_KEY, JSON.stringify(next))
  } catch {
    next = trimTopicReadCursors(next, limit)
  }
  return next
}

/**
 * First-run baseline: the newest reply of every known live topic counts as read, and the floor is the newest time
 * known (the snapshot time when given), so topics on later pages do not light up either.
 */
export function seedTopicReadCursors(topics, { now = 0 } = {}) {
  const out = {}
  let floor = num(now)
  for (const tp of topics || []) {
    if (!tp?.id || tp.archived) continue
    const reply = latestTopicReply(tp)
    floor = Math.max(floor, num(tp.lastMessageAt), reply?.at || 0)
    if (reply) out[tp.id] = reply
  }
  return { v: 1, floor, topics: out }
}

/**
 * Unread: a live topic that is not running and whose newest reply comes after what was last read there (without a
 * cursor: is newer than the floor). `running` defaults to `topic.running` (the sidebar passes isTopicRunning);
 * `reply` defaults to the newest reply in the topic's messages (the sidebar passes the remembered one). Before the
 * cursors are seeded nothing is unread.
 */
export function isTopicUnread(topic, cursors, { running, reply } = {}) {
  if (!topic || topic.archived || !cursors) return false
  if (running ?? Boolean(topic.running)) return false
  const latest = reply === undefined ? latestTopicReply(topic) : reply
  if (!latest?.id) return false
  const cur = cursors.topics ? cursors.topics[topic.id] : null
  return cur ? isReplyAfter(latest, cur) : num(latest.at) > num(cursors.floor)
}

/**
 * Ids of the unread topics: one answer for the topic rows and for every number that counts them. `replies` is what
 * rememberTopicReplies keeps, `runningOf(topic)` the caller's running test.
 */
export function unreadTopicIds(topics, { cursors, replies, runningOf } = {}) {
  const ids = new Set()
  for (const tp of topics || []) {
    const reply = newerReply(replies?.[tp.id], latestTopicReply(tp))
    if (isTopicUnread(tp, cursors, { running: runningOf?.(tp), reply })) ids.add(tp.id)
  }
  return ids
}

/** Only the workbench, in a visible page, marks its open topic read; other views and hidden tabs keep the dot. */
export function shouldMarkTopicRead({ view, topicId, pageHidden = false } = {}) {
  return view === 'workbench' && Boolean(topicId) && !pageHidden
}

/**
 * Cursors with `reply` read in `topicId`. The same object when it changes nothing: a cursor never moves back, and a
 * topic without a cursor whose reply the floor already covers counts as read (as in isTopicUnread). Writing a cursor
 * there anyway would not settle once the store is full: trimming drops it again on every write.
 */
export function markTopicRead(cursors, topicId, reply) {
  if (!cursors || !topicId || !reply?.id) return cursors
  const cur = cursors.topics?.[topicId]
  if (cur ? !isReplyAfter(reply, cur) : num(reply.at) <= num(cursors.floor)) return cursors
  return { ...cursors, v: 1, topics: { ...(cursors.topics || {}), [topicId]: { id: String(reply.id), at: num(reply.at) } } }
}

/**
 * Cursors with every currently unread topic marked read in one pass, reusing `markTopicRead`. Uses each topic's
 * newest known reply (`replies` from rememberTopicReplies merged with `latestTopicReply`), skips archived, running
 * and already-read/floor-covered topics, and returns the same `cursors` object when nothing changes.
 */
export function markAllTopicsRead(cursors, topics, { replies, runningOf } = {}) {
  if (!cursors) return cursors
  let next = cursors
  for (const tp of topics || []) {
    if (!tp?.id) continue
    const reply = newerReply(replies?.[tp.id], latestTopicReply(tp))
    if (!isTopicUnread(tp, next, { running: runningOf?.(tp), reply })) continue
    next = markTopicRead(next, tp.id, reply)
  }
  return next
}

/**
 * Counts for the filter chip and the rail tooltip. `unreadOf(topic)` is the caller's unread test, `waitingOf(topic)`
 * whether a card of the topic waits on the Wish Desk (#350): the same test as the pending badge of its row.
 */
export function topicAttentionCounts(topics, unreadOf, waitingOf) {
  let unread = 0
  let waiting = 0
  let attention = 0
  for (const tp of topics || []) {
    if (!tp || tp.archived) continue
    const u = Boolean(unreadOf?.(tp))
    const w = Boolean(waitingOf?.(tp))
    if (u) unread++
    if (w) waiting++
    if (u || w) attention++
  }
  return { unread, waiting, attention }
}
