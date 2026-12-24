// #349 Local echo of a message on its way to the kernel.
//
// Pressing send draws the message at once from what this tab already knows. The request carries a `clientSendId` in
// its meta, the kernel stores that meta with the message (or the queue row) unchanged, and the echo gives way the
// moment a snapshot holds a row with the same id. Which echoes are still waiting is derived from the snapshot while
// rendering, so the two are never on screen together.
// Plain ES module without JSX or React so `node --test` drives it directly.

/** An echo the kernel has not shown back after this long asks for one full snapshot (both event streams may be silent). */
export const SEND_CONFIRM_MS = 1500

const sendIdOf = row => row?.meta?.clientSendId || ''

/** Identity of a message or queue row on screen: the echo and the kernel's row are the same row. */
export const rowIdOf = row => sendIdOf(row) || row.id

/**
 * One send. `row` has the fields of both a kernel message and a queue row, so the same code renders all three.
 *  - `queued`      drawn in the queue strip instead of the conversation
 *  - `offline`     the workbench stream was down at send time: keep a local preview until history catches up
 *  - `afterRuns`   the runs whose replies were drawn below the list when it was sent; the echo belongs below those
 *  - `acceptedAt`  when the kernel's answer arrived, 0 while the request is in flight
 *  - `confirmAt`   when to stop waiting for the event streams
 */
export function createLocalSend({ id, topicId, content, cards = [], attachments = [], executor = null, queued = false, offline = false, afterRuns = [], at, createdAt }) {
  return {
    id, topicId, queued, offline, afterRuns, acceptedAt: 0, confirmAt: at + SEND_CONFIRM_MS,
    row: {
      id, sending: true, role: 'user', content, text: content, createdAt,
      meta: {
        clientSendId: id,
        ...(cards.length ? { referencedCards: cards } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(executor ? { role: 'executor', agentId: executor.id, agentName: executor.name } : {}),
      },
    },
  }
}

export const addSend = (sends, send) => (sends.some(s => s.id === send.id) ? sends : [...sends, send])
export const dropSend = (sends, id) => (sends.some(s => s.id === id) ? sends.filter(s => s.id !== id) : sends)

/**
 * The kernel answered: where the message really went, and a fresh wait for the snapshot that shows it. `row` is the
 * message or queue row the answer carries. It is drawn from here on, so its time and its actions are there at once.
 */
export function acceptSend(sends, id, { queued, row, at }) {
  if (!sends.some(s => s.id === id)) return sends
  return sends.map(s => (s.id !== id ? s : {
    ...s, acceptedAt: at, confirmAt: at + SEND_CONFIRM_MS, queued: typeof queued === 'boolean' ? queued : s.queued,
    row: sendIdOf(row) === id ? { ...row, awaitingSnapshot: true } : s.row,
  }))
}

/**
 * Where an echo goes among the replies drawn below the list (`runIds`, top to bottom): how many of them it stands
 * under. Only those that were there when it was sent count; its own reply came later and stays below it.
 */
export const repliesAbove = (send, runIds) => runIds.reduce((n, id, i) => (send.afterRuns.includes(id) ? i + 1 : n), 0)

/**
 * The sends a snapshot does not account for yet. A send is settled when its own topic holds its id, as a message or
 * as a queue row. An accepted one is also settled by any full window requested after the answer: the kernel had it by
 * then, so a row that is missing was cleared or lies outside the window, and the echo must not outlive it.
 * Returns the same array when nothing settled.
 */
export function unsettledSends(sends, topics, snapshotAt = 0) {
  if (!sends.length) return sends
  const left = sends.filter(send => {
    const topic = (topics || []).find(t => t?.id === send.topicId)
    if (!topic) return true
    const holds = rows => Array.isArray(rows) && rows.some(row => sendIdOf(row) === send.id)
    if (holds(topic.messages) || holds(topic.queue)) return false
    return !(send.acceptedAt && snapshotAt > send.acceptedAt && topic.messagesWindow === 'full')
  })
  return left.length === sends.length ? sends : left
}

/**
 * Whether the kernel will queue a message sent now, so the echo starts where the message will be. Its answer has the
 * last word (acceptSend). A direct send that was accepted but not shown yet means its turn is already running.
 */
export function expectsQueue({ topic, liveRunning = false, sends = [] }) {
  return Boolean(liveRunning || topic.queuePaused || topic.stopUnconfirmed || topic.queue?.length
    || sends.some(s => s.topicId === topic.id && (s.queued || s.acceptedAt)))
}
