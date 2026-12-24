// #365 The merge queue: one line of cards per main repository, whoever asked for the merge. The first card owns the
// repository from its first check until it has landed or given up, full test run included, so what it tested is what
// it lands and no other card can make that run worthless in between.
//
// The line itself is only in memory. What a restart needs is on the cards: the merge.queued / merge.gate mark in the
// timeline carries the ticket (when it was drawn, by whom, for which commit), and startup-recovery.mjs lines them up
// again by `queuedAt`.
//
// #367 The first card can take the ones behind it along (merge-train.mjs): they get `aboard`, share its full test run
// and land with it, or get off and wait at their old place.

// The progress text of a card in the line. Recognised again when the card has left it.
export const MERGE_PLACE_RE = /^合入队列第 \d+ 位/

const MAX_NAMED_AHEAD = 5
const MAX_ARRIVAL_WAIT_MS = 10_000

function placeText(line, index) {
  const ticket = line[index]
  if (index === 0) {
    if (!ticket.note && !ticket.waited) return '' // went straight through: nothing to tell
    return `合入队列第 1 位：${ticket.note || '正在核对合入条件'}`
  }
  if (ticket.running) return `合入队列第 ${index + 1} 位：${ticket.note || `与 #${line[0].number} 同一趟合入列车`}`
  const ahead = line.slice(0, index).map(({ number }) => `#${number}`)
  const named = ahead.length > MAX_NAMED_AHEAD ? `${ahead.slice(0, MAX_NAMED_AHEAD).join('、')} 等` : ahead.join('、')
  return `合入队列第 ${index + 1} 位（共 ${line.length} 张），等待 ${named}，轮到后自动合入`
}

export const leftQueueError = message => Object.assign(new Error(message), { mergeCancelled: true, leftQueue: true })

/** `publish(todoId, text)` shows a card's place in the line; '' once it has none. */
export function createMergeQueue({ publish = () => {} } = {}) {
  const lines = new Map() // repoKey -> tickets in order, the running one first
  const arriving = new Map() // repoKey -> promises of cards that are about to join

  function show(line) {
    line.forEach((ticket, index) => publish(ticket.todoId, placeText(line, index)))
  }

  function drop(repoKey, ticket) {
    const line = lines.get(repoKey)
    line.splice(line.indexOf(ticket), 1)
    if (!line.length) lines.delete(repoKey)
    publish(ticket.todoId, '')
  }

  function advance(repoKey) {
    for (let line = lines.get(repoKey); line && !line[0].running; line = lines.get(repoKey)) {
      const [ticket] = line
      if (ticket.waited && !ticket.wanted()) {
        drop(repoKey, ticket)
        ticket.reject(leftQueueError('排队期间任务卡状态或审查绑定的提交已变化，已撤出合入队列'))
        continue
      }
      ticket.running = true
      // Called right here, not in a later turn of the event loop: the card must be locked before anybody else looks.
      // The place is given up before the caller hears the outcome, so that it can ask again at once.
      const finish = settle => value => {
        drop(repoKey, ticket)
        advance(repoKey)
        settle(value)
      }
      ticket.turn().then(finish(ticket.resolve), finish(ticket.reject))
    }
    const line = lines.get(repoKey)
    if (line) show(line)
  }

  function find(todoId) {
    for (const [repoKey, line] of lines) {
      const index = line.findIndex(ticket => ticket.todoId === todoId)
      if (index >= 0) return { repoKey, ticket: line[index], position: index + 1, size: line.length, running: Boolean(line[index].running) }
    }
    return null
  }

  return {
    find,
    isBusy: repoKey => lines.has(repoKey),

    /**
     * Take a place and resolve with what `turn` (an async function) returns. Places go by `queuedAt`; nobody overtakes
     * the running card. `wanted` is asked when a card that had to wait comes first: false takes it out unmerged.
     * `merge` is what a train needs to merge the card without its `turn`.
     */
    join({ repoKey, todoId, number, queuedAt, headSha = '', wanted = () => true, turn, merge = null }) {
      if (find(todoId)) throw new Error(`merge queue: ${todoId} is already in line`)
      return new Promise((resolve, reject) => {
        const line = lines.get(repoKey) || []
        lines.set(repoKey, line)
        const ticket = { todoId, number, queuedAt, headSha, wanted, turn, merge, resolve, reject, waited: line.length > 0, running: false, note: '' }
        const next = line.findIndex(other => !other.running && other.queuedAt > queuedAt)
        line.splice(next < 0 ? line.length : next, 0, ticket)
        advance(repoKey)
      })
    },

    /** Say that a card will join in a moment. Call the result once it has joined or given up. */
    announce(repoKey) {
      let done
      const arrival = new Promise(resolve => { done = resolve })
      const due = arriving.get(repoKey) || new Set()
      arriving.set(repoKey, due.add(arrival))
      return () => {
        due.delete(arrival)
        if (!due.size && arriving.get(repoKey) === due) arriving.delete(repoKey)
        done()
      }
    },

    /** Wait for the cards announced so far, but not for one that is held up. */
    async arrivals(repoKey) {
      let timer
      const enough = new Promise(resolve => { timer = setTimeout(resolve, MAX_ARRIVAL_WAIT_MS) })
      await Promise.race([Promise.all(arriving.get(repoKey) || []), enough])
      clearTimeout(timer)
    },

    /** Whether another card is waiting behind the running one or on its way there. */
    hasOthers: repoKey => arriving.has(repoKey) || lines.get(repoKey)?.some(ticket => !ticket.running) === true,

    /** The cards waiting behind the running one, in order. */
    waiting: repoKey => (lines.get(repoKey) || []).filter(ticket => !ticket.running),

    /** Take a waiting card along. Like the running one it cannot leave any more. */
    board(ticket) {
      ticket.running = true
      show(lines.get(find(ticket.todoId).repoKey))
    },

    /** The end of the ride: back to waiting at the same place, or out of the line with a result. */
    alight(ticket, { landed = null, error = null } = {}) {
      const { repoKey } = find(ticket.todoId)
      Object.assign(ticket, { running: false, waited: true, note: '' })
      if (landed || error) drop(repoKey, ticket)
      show(lines.get(repoKey) || [])
      if (landed) ticket.resolve(landed)
      else if (error) ticket.reject(error)
    },

    /** Take a waiting card out of the line. The running one cannot leave: whoever stops it stops its turn. */
    leave(todoId, message = '已撤出合入队列') {
      const found = find(todoId)
      if (!found || found.running) return false
      drop(found.repoKey, found.ticket)
      found.ticket.reject(leftQueueError(message))
      advance(found.repoKey)
      return true
    },

    /** What the running card is doing. */
    note(todoId, text) {
      const found = find(todoId)
      if (!found?.running) return
      found.ticket.note = text
      show(lines.get(found.repoKey))
    },
  }
}
