// #55 Run log tap: build/review session text + tool calls → the todo's buildChat (role 'run') + SSE increments.
//
// The business events reaching orchestrator.handleRuntimeEvent carry no text and no tool input, so the first
// event of a build/review session attaches one listener on that session's real runtime stream
// (runtime.connect: the same frames the session SSE serves). Rows are buffered and flushed every
// RUN_LOG_FLUSH_MS through db.appendTodoRunLog (cap: clampBuildChat), then one RUN_LOG_EVENT per card carries
// only the new rows. The terminal event flushes synchronously before the orchestrator settles the run, so the
// final reply row lands after the run rows. Nothing here touches phase, queue, gate or review state.
import {
  RUN_LOG_EVENT, RUN_LOG_ROLE, RUN_TEXT_MAX_CHARS, clipRunText, lastRunLogSeq, splitToolTitle, summarizeToolOutput, toolSignature,
} from '../shared/run-log.mjs'

export const RUN_LOG_FLUSH_MS = 1500
const TERMINAL = new Set(['chat.run.completed', 'run.completed', 'chat.run.failed', 'run.failed', 'chat.run.stopped', 'abort.completed'])

/**
 * @param {object} deps
 * @param {(sessionId: string) => ({ todoId: string, src: 'build'|'review' } | null)} deps.owner  active build/review lookup
 */
export function createRunLogTap({ db, runtime, emit, owner, materializeText, clock = () => Date.now(), log = console, isDisposed = () => false, flushMs = RUN_LOG_FLUSH_MS }) {
  const taps = new Map() // sessionId -> tap
  const lastSeq = new Map() // todoId -> last persisted seq
  let timer = null

  function push(tap, row) {
    tap.pending.push(row)
    tap.lastActivityAt = clock()
    if (!timer && !isDisposed()) {
      timer = setTimeout(() => { timer = null; flushAll() }, flushMs)
      timer.unref?.()
    }
  }

  function takeText(tap, runId) {
    const raw = tap.text
    tap.text = ''
    if (!raw.trim()) return
    const { text, chars } = clipRunText(materializeText ? materializeText(tap.todoId, raw) : raw)
    push(tap, { type: 'text', src: tap.src, runId: runId || tap.runId, at: tap.textAt || clock(), text, chars })
  }

  function onFrame(tap, frame) {
    const ev = String(frame?.event || '')
    const runId = String(frame?.run_id || '') || tap.runId
    if (runId) tap.runId = runId
    if (ev === 'resumed') {
      // Attached mid-run: seed what the run produced before the listener existed (tools carry no input here).
      const snap = frame.snapshot || {}
      if (snap.runId) tap.runId = String(snap.runId)
      if (snap.text) { tap.text = String(snap.text); tap.textAt = Number(snap.startedAt || clock()) }
      tap.textOffset = Number(snap.textLength || 0)
      for (const t of Array.isArray(snap.tools) ? snap.tools : []) {
        const status = t.status === 'done' ? 'done' : (t.status === 'failed' ? 'failed' : 'running')
        tap.calls.set(String(t.id), { startedAt: clock() })
        const { name, args } = splitToolTitle(t.name, null)
        push(tap, { type: 'tool', src: tap.src, runId: tap.runId, at: clock(), callId: String(t.id), name, args, sig: toolSignature(String(t.name || 'tool'), null), status })
      }
      return
    }
    if (ev === 'message.delta') {
      const offset = Number(frame.offset ?? -1)
      const full = String(frame.text || '')
      let text = full
      if (offset >= 0 && offset < tap.textOffset) text = full.slice(tap.textOffset - offset) // already seeded
      if (offset >= 0) tap.textOffset = Math.max(tap.textOffset, offset + full.length)
      if (!text) return
      if (!tap.text) tap.textAt = clock()
      tap.text += text
      if (tap.text.length > RUN_TEXT_MAX_CHARS * 4) takeText(tap, runId)
      return
    }
    if (ev === 'tool.started') {
      takeText(tap, runId)
      const callId = String(frame.call_id || '')
      const title = String(frame.name || 'tool')
      const { name, args } = splitToolTitle(title, frame.input)
      tap.calls.set(callId, { startedAt: clock() })
      push(tap, { type: 'tool', src: tap.src, runId, at: clock(), callId, name, args, sig: toolSignature(title, frame.input), status: 'running' })
      return
    }
    if (ev === 'tool.completed' || ev === 'tool.failed') {
      const callId = String(frame.call_id || '')
      const status = ev === 'tool.completed' ? 'done' : 'failed'
      const started = tap.calls.get(callId)
      tap.calls.delete(callId)
      const ms = started ? Math.max(0, clock() - started.startedAt) : null
      const out = summarizeToolOutput(ev === 'tool.completed' ? frame.result : frame.error)
      // Still buffered: finish the same row instead of writing a second one.
      const pendingRow = tap.pending.find(r => r.type === 'tool' && r.callId === callId && r.runId === runId)
      if (pendingRow) Object.assign(pendingRow, { status, ms, ...(out ? { out } : {}) })
      else push(tap, { type: 'result', src: tap.src, runId, at: clock(), callId, status, ms, ...(out ? { out } : {}) })
      return
    }
    if (ev === 'run.completed' || ev === 'run.failed' || ev === 'abort.completed') takeText(tap, runId)
  }

  function readPersistedSeq(todoId) {
    const fromChat = lastRunLogSeq(db.getTodo(todoId)?.buildChat)
    const rawFloor = Number(db.getRunLogSeqFloor?.(todoId) || 0)
    const fromFloor = Number.isSafeInteger(rawFloor) && rawFloor > 0 ? rawFloor : 0
    return Math.max(fromChat, fromFloor)
  }

  function flush(tap) {
    if (!tap.pending.length) return
    const rows = tap.pending.splice(0)
    const seq = tap.seqSynced
      ? (lastSeq.get(tap.todoId) || 0)
      : Math.max(lastSeq.get(tap.todoId) || 0, readPersistedSeq(tap.todoId))
    const written = rows.map((row, i) => ({ role: RUN_LOG_ROLE, seq: seq + 1 + i, ...row }))
    // #187: the rows go to the run-log table; the card row (rewritten whole on every change) is not written.
    if (!db.appendTodoRunLog(tap.todoId, written)) return // card deleted mid-run
    tap.seqSynced = true
    lastSeq.set(tap.todoId, seq + written.length)
    emit(RUN_LOG_EVENT, { todoId: tap.todoId, sessionId: tap.sessionId, src: tap.src, entries: written })
  }

  function safeFlush(tap) {
    try { flush(tap) } catch (err) { log?.warn?.('[core] run log flush failed', { todoId: tap.todoId, error: String(err?.message || err) }) }
  }

  function flushAll() {
    if (isDisposed()) return
    for (const [sid, tap] of [...taps.entries()]) {
      safeFlush(tap)
      // A run cancelled without a terminal frame: drop the tap once its card no longer runs.
      if (!owner(sid) && clock() - tap.lastActivityAt > 60_000) close(sid)
    }
  }

  function close(sessionId) {
    const tap = taps.get(sessionId)
    if (!tap) return
    taps.delete(sessionId)
    try { tap.handle?.close?.() } catch {}
  }

  function attach(sessionId, who) {
    if (taps.has(sessionId) || typeof runtime?.connect !== 'function') return
    const tap = { sessionId, todoId: who.todoId, src: who.src, runId: '', text: '', textAt: 0, textOffset: 0, calls: new Map(), pending: [], handle: null, lastActivityAt: clock(), seqSynced: false }
    taps.set(sessionId, tap)
    try {
      const h = runtime.connect(sessionId, frame => {
        try { onFrame(tap, frame) } catch (err) { log?.warn?.('[core] run log frame failed', { error: String(err?.message || err) }) }
      })
      if (h && typeof h.then === 'function') h.then(x => { if (taps.get(sessionId) === tap) tap.handle = x; else x?.close?.() }).catch(() => {})
      else tap.handle = h
    } catch (err) {
      taps.delete(sessionId)
      log?.warn?.('[core] run log attach failed', { sessionId, error: String(err?.message || err) })
    }
  }

  /** Called with every runtime business event, before the orchestrator handles it. */
  function observe(type, sessionId) {
    if (!sessionId || isDisposed()) return
    const tap = taps.get(sessionId)
    if (TERMINAL.has(type)) {
      if (!tap) return
      takeText(tap, tap.runId)
      safeFlush(tap)
      close(sessionId)
      return
    }
    if (tap) return
    const who = owner(sessionId)
    if (who) { attach(sessionId, who); return }
    // chat.run.started can fire before startBuild / startReview registered the run (rt.run → activeBuilds.set).
    if (type !== 'chat.run.started') return
    for (const delay of [0, 250, 1000]) {
      const t = setTimeout(() => {
        if (isDisposed() || taps.has(sessionId)) return
        const w = owner(sessionId)
        if (w) attach(sessionId, w)
      }, delay)
      t.unref?.()
    }
  }

  return { observe, flushAll, get size() { return taps.size } }
}
