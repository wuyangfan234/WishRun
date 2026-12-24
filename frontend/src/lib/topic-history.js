// #297 On-demand chat history.
// get-state carries only the newest window of the active topic (40 messages) plus `messagesOmitted`. Earlier
// messages stay in the kernel and are fetched a page at a time through `list-topic-messages` { beforeSeq }. This
// module is the pure state machine behind the 「查看更早消息」 entry: it keeps the pages that were fetched for one
// topic, merges them with whatever window the next snapshot brings, and forgets them when the topic changes.
//
// `seq` is the kernel's message order (unique, ascending); `id` is the identity used for de-duplication.

export const HISTORY_PAGE_SIZE = 40

/** Shared empty list: a stable identity for "no messages" so memo/effect dependencies do not churn. */
export const NO_MESSAGES = Object.freeze([])

/**
 * #349 The kernel's window with room for `arriving` messages it does not hold yet. A full window drops its oldest
 * message for each new one; doing that when the message is sent, not when the kernel's copy lands, keeps the list the
 * same height through the takeover. Returns the same array when nothing has to go.
 */
export function windowWithRoom(messages, omitted, arriving) {
  const free = omitted > 0 ? 0 : Math.max(0, HISTORY_PAGE_SIZE - messages.length)
  const dropped = Math.max(0, arriving - free)
  return dropped ? messages.slice(dropped) : messages
}

const seqOf = msg => {
  const seq = Number(msg?.seq)
  return Number.isFinite(seq) && seq > 0 ? seq : 0
}
const listOf = value => (Array.isArray(value) ? value : NO_MESSAGES)
const countOf = value => Math.max(0, Math.floor(Number(value) || 0))

/** Smallest seq carried by a list, 0 when none of its messages has one. */
export function earliestSeq(messages) {
  let first = 0
  for (const msg of listOf(messages)) {
    const seq = seqOf(msg)
    if (seq && (!first || seq < first)) first = seq
  }
  return first
}

/** Union by id in ascending seq; a later list wins for the same id. Messages without id or seq cannot be placed. */
export function mergeBySeq(...lists) {
  const byId = new Map()
  for (const list of lists) {
    for (const msg of listOf(list)) {
      if (msg && msg.id && seqOf(msg)) byId.set(msg.id, msg)
    }
  }
  return [...byId.values()].sort((a, b) => seqOf(a) - seqOf(b))
}

/**
 * History of one topic.
 *  - `older`     fetched/carried messages strictly before the current window (ascending seq, unique ids);
 *                only held while a page is loading or after one was applied
 *  - `window`    the snapshot window `older` is aligned with, `omitted` the kernel's count of messages before
 *                it; null / 0 until the first load is requested
 *  - `expanded`  at least one page was applied (the reader asked for history)
 *  - `exhausted` the kernel has nothing earlier
 *  - `status`    'idle' | 'loading' | 'error', `error` the failure text to show next to 「重试」
 *  - `request`   token of the request in flight; a response with another token is stale
 *  - `pages`     pages applied so far (changes exactly when earlier messages were prepended)
 */
export function emptyHistory(topicId = '') {
  return {
    topicId: String(topicId || ''), older: NO_MESSAGES, window: null, omitted: 0,
    expanded: false, exhausted: false, status: 'idle', error: '', request: 0, pages: 0,
  }
}

const isUntouched = hist => hist.window === null && !hist.expanded && hist.status === 'idle'

/** The history that applies to `topicId`: a history recorded for another topic never leaks into this one. */
export function historyFor(hist, topicId) {
  const id = String(topicId || '')
  return hist && hist.topicId === id ? hist : emptyHistory(id)
}

/** `messages` that sit strictly before `window`. The window owns its own seq range. */
function beforeWindow(messages, window) {
  const first = earliestSeq(window)
  return first ? messages.filter(msg => seqOf(msg) < first) : messages
}

/**
 * Re-align the held messages with a newer window: whatever slid out of the previous window joins them.
 * `gap` compares the kernel's count of messages before the new window with what is held plus what was never
 * loaded; anything but 0 means messages came or went that this client never saw (a burst larger than the
 * window while the page was asleep, or storage trimming), so the held history can no longer be trusted.
 */
function realign(hist, window, omitted) {
  if (hist.window === null || (hist.window === window && hist.omitted === omitted)) return { older: hist.older, gap: 0 }
  const older = beforeWindow(mergeBySeq(hist.older, hist.window), window)
  const neverLoaded = hist.omitted - hist.older.length
  return { older, gap: omitted - older.length - neverLoaded }
}

const holdsMessages = hist => hist.expanded || hist.status === 'loading'

/** The history as it applies to the window on screen right now (before `advanceHistory` has recorded it). */
function resolve(hist, topicId, windowMessages, omitted) {
  const win = listOf(windowMessages)
  const own = historyFor(hist, topicId)
  if (!holdsMessages(own)) return { own, win, older: NO_MESSAGES }
  const { older, gap } = realign(own, win, countOf(omitted))
  // Unseen changes: fall back to the plain window (the entry is there again) rather than show a silent hole.
  if (gap) return { own: emptyHistory(own.topicId), win, older: NO_MESSAGES }
  return { own, win, older }
}

/**
 * Messages to render: the fetched history followed by the snapshot window. The window is authoritative for its
 * own seq range (a message the kernel dropped there disappears, a refreshed copy replaces the old one). Once the
 * reader has expanded history, messages that slide out of a newer window are kept instead of vanishing.
 * `omitted` is the kernel's count of messages before the window (`messagesOmitted`).
 */
export function historyMessages(hist, topicId, windowMessages, omitted = 0) {
  const { own, win, older } = resolve(hist, topicId, windowMessages, omitted)
  return own.expanded && older.length ? [...older, ...win] : win
}

/**
 * Follow a new snapshot window (or a topic switch). Returns the same object when nothing has to be recorded, so
 * the common case (history never opened) costs no state update.
 */
export function advanceHistory(hist, topicId, windowMessages, omitted = 0) {
  const id = String(topicId || '')
  const win = listOf(windowMessages)
  if (hist.topicId !== id) return isUntouched(hist) ? hist : emptyHistory(id)
  const count = countOf(omitted)
  if (hist.window === null || (hist.window === win && hist.omitted === count)) return hist
  if (!holdsMessages(hist)) return { ...hist, window: win, omitted: count }
  const { older, gap } = realign(hist, win, count)
  if (gap) return emptyHistory(id)
  return { ...hist, window: win, omitted: count, older }
}

/** Parameters of the next page, or null when there is nothing to anchor the page on. */
export function olderPageRequest(topicId, messages, limit = HISTORY_PAGE_SIZE) {
  const beforeSeq = earliestSeq(messages)
  if (!topicId || !beforeSeq) return null
  return { topicId: String(topicId), limit, beforeSeq }
}

/** A load starts: align with the window on screen and remember the request token. */
export function beginLoad(hist, { topicId, token, window, omitted = 0 }) {
  const win = listOf(window)
  const own = historyFor(hist, topicId)
  let aligned = own.window === null ? own : advanceHistory(own, topicId, win, omitted)
  if (aligned.window === null) aligned = { ...aligned, window: win, omitted: countOf(omitted) }
  return { ...aligned, status: 'loading', error: '', request: token }
}

/**
 * A page arrived. Stale responses (another topic, a superseded request) are ignored. A short page, or a page
 * that adds nothing new, means the kernel has no earlier messages.
 */
export function applyPage(hist, { topicId, token, messages, limit = HISTORY_PAGE_SIZE }) {
  if (hist.topicId !== String(topicId || '') || hist.request !== token || hist.status !== 'loading') return hist
  const page = listOf(messages)
  const older = beforeWindow(mergeBySeq(hist.older, page), listOf(hist.window))
  const added = older.length - hist.older.length
  return {
    ...hist, older, expanded: true, status: 'idle', error: '',
    exhausted: page.length < limit || added <= 0,
    pages: hist.pages + 1,
  }
}

/** A load failed: keep the pages already on screen and expose the error so the reader can retry. */
export function failLoad(hist, { topicId, token, error }) {
  if (hist.topicId !== String(topicId || '') || hist.request !== token || hist.status !== 'loading') return hist
  return { ...hist, older: hist.expanded ? hist.older : NO_MESSAGES, status: 'error', error: String(error || '') }
}

/**
 * What the entry at the top of the list shows.
 * `omitted` is the kernel's count of messages before the snapshot window (`messagesOmitted`).
 */
export function historySummary(hist, topicId, windowMessages, omitted = 0, arriving = 0) {
  const { own, win, older } = resolve(hist, topicId, windowMessages, omitted)
  // Keep the earlier-messages entry and its cursor aligned with the visible window, including at exactly 40.
  // Once the reader has paged back, keep every row as usual.
  const messages = own.expanded ? (older.length ? [...older, ...win] : win) : windowWithRoom(win, omitted, arriving)
  const remaining = Math.max(0, countOf(omitted) + win.length - messages.length)
  const hasMore = !own.exhausted && remaining > 0 && earliestSeq(messages) > 0
  return {
    messages,
    remaining: hasMore ? remaining : 0,
    hasMore,
    loading: own.status === 'loading',
    error: own.status === 'error' ? own.error : '',
    failed: own.status === 'error',
    expanded: own.expanded,
    // Only after the reader paged back to the very first message.
    complete: own.expanded && !hasMore && own.status === 'idle',
    pages: own.pages,
  }
}
