// #417 Closing engine sessions nobody uses. An engine that runs every session in a process of its own (Claude Code: some
// 200 MB each) keeps that process for as long as the session is open, long after its card is done or its topic went
// quiet. A closed session is not lost: its next message restores it under the same id (adapter parkSession).
//
//   • A card that is over (merged, completed, closed) gives up its build and review sessions right away. Whatever holds
//     them at that moment, such as a command still running, is looked at again with every sweep.
//   • Any other session goes once it was unused for `timeoutMs`, or for a minute while the host is short of memory (#426).
//
// The adapter decides for which engines, and whether a session is idle at all: no turn, no unconfirmed stop, no command
// left running. Here belongs what only the core knows: `inUse(sessionId)`, its card is queued, tested, reviewed or
// merged, and `isOver(sessionId)`, its card is done or closed.
export const DEFAULT_IDLE_CLOSE_MS = 15 * 60 * 1000
const SWEEP_MS = 60 * 1000
const PRESSURE_IDLE_MS = 60 * 1000

/** INFINITE_CODE_ACP_IDLE_CLOSE_MS: whole milliseconds, 0 = never close a session. Anything else means the default. */
export function idleCloseMs(value) {
  const text = String(value ?? '').trim()
  return /^\d+$/.test(text) ? Number(text) : DEFAULT_IDLE_CLOSE_MS
}

export function createIdleSessions({ runtime, timeoutMs, inUse, isOver, log = console }) {
  const over = new Set() // sessions of cards that are over and still open
  let timer = null
  let sweeping = null

  // Resolves to whether the session was closed.
  async function park(sessionId, idleMs = timeoutMs) {
    if (!timer) return false
    try {
      if (over.has(sessionId) && !isOver(sessionId)) over.delete(sessionId) // the user sent the card on
      const done = over.has(sessionId)
      const busy = () => !timer || (done ? !isOver(sessionId) : inUse(sessionId))
      if (!await runtime.parkSession(sessionId, { idleMs: done ? 0 : idleMs, busy })) return false
      over.delete(sessionId)
      return true
    } catch (err) {
      log?.warn?.('[core] closing an idle engine session failed', { sessionId, error: String(err?.message || err) })
      return false
    }
  }

  // One after the other: each look reads the process table.
  async function sweepOpen(idleMs) {
    const open = new Set(runtime.parkableSessions())
    for (const sessionId of over) if (!open.has(sessionId)) over.delete(sessionId)
    let closed = 0
    for (const sessionId of open) if (await park(sessionId, idleMs)) closed += 1
    return closed
  }

  function sweep(idleMs) {
    if (!timer) return Promise.resolve()
    sweeping ??= sweepOpen(idleMs)
      .catch(err => log?.warn?.('[core] looking for idle engine sessions failed', { error: String(err?.message || err) }))
      .finally(() => { sweeping = null })
    return sweeping
  }

  if (timeoutMs > 0 && runtime?.parkSession) {
    timer = setInterval(() => sweep(), Math.min(timeoutMs, SWEEP_MS))
    timer.unref()
  }

  return {
    sweep: () => sweep(),
    /** #426 The host is short of memory. Only the time a session has to be unused changes; 0 = never still holds. */
    async reclaim() {
      while (sweeping) await sweeping
      const closed = await sweep(Math.min(timeoutMs, PRESSURE_IDLE_MS))
      if (closed) log?.info?.('[core] host is short of memory: closed idle engine sessions', { closed })
    },
    /** The card is over. Runs after the caller returned, so its settlement is complete; never throws. */
    cardOver(todo) {
      if (!timer) return
      const sessions = [todo.sessionId, todo.reviewSessionId].filter(Boolean)
      for (const sessionId of sessions) over.add(sessionId)
      setImmediate(() => { for (const sessionId of sessions) void park(sessionId) })
    },
    stop() {
      clearInterval(timer)
      timer = null
      over.clear()
    },
  }
}
