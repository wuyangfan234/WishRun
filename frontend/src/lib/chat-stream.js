import { t as translate } from './i18n/index.js'
// Pure helpers for the Chief conversation stream (live run block, tool strip, reply duration).
// No DOM / React here so `node --test` can import them directly.

/** Max tool pills shown inline before the "+N" overflow pill (same as the legacy plugin ChatPane). */
export const TOOL_STRIP_LIMIT = 6

/** Collapsed height of a long assistant reply, in px (same as the legacy plugin .ot-md-wrap.is-clamped). */
export const MESSAGE_CLAMP_PX = 248

/** A reply is only clamped when it exceeds the clamp by this much, so we never hide just one line. */
export const MESSAGE_CLAMP_SLACK_PX = 56

/** `9s` / `12s` / `1m 9s` / `1h 2m`; empty string for unknown, non-finite or negative input. */
export function formatDuration(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return ''
  const totalSec = Math.floor(n / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  if (h > 0) return `${h}h ${m}m`
  return `${m}m ${s}s`
}

/**
 * Tool names from MCP bridges look like `mcp__<server>__<tool>`; the pill shows only `<tool>`
 * (the full name stays in the tooltip). Other names pass through unchanged.
 */
export function shortToolName(name) {
  const full = String(name || '').trim()
  if (!full.startsWith('mcp__')) return full || 'tool'
  const rest = full.slice(5)
  const cut = rest.lastIndexOf('__')
  if (cut <= 0 || cut >= rest.length - 2) return full
  return rest.slice(cut + 2)
}

/** Split tools into the inline window (last `limit`) and the hidden count. */
export function splitToolStrip(tools, { expanded = false, limit = TOOL_STRIP_LIMIT } = {}) {
  const list = Array.isArray(tools) ? tools : []
  if (expanded || list.length <= limit) return { visible: list, hiddenCount: 0 }
  return { visible: list.slice(-limit), hiddenCount: list.length - limit }
}

/**
 * How many of the newest pills fit on one row of width `containerWidth`.
 * `widths` are the natural widths of the inline window (oldest → newest); when any call stays hidden
 * the "+N" pill (`moreWidth`) must fit too. Always returns at least 1 so the newest call is visible.
 */
export function fitToolStrip(widths, containerWidth, { gap = 5, moreWidth = 40, total = 0 } = {}) {
  const list = Array.isArray(widths) ? widths.map(Number) : []
  const W = Number(containerWidth)
  if (!list.length) return 0
  if (!Number.isFinite(W) || W <= 0) return list.length
  const all = Math.max(Number(total) || 0, list.length)
  let used = 0
  let k = 0
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const need = used + (k > 0 ? gap : 0) + (Number.isFinite(list[i]) ? list[i] : 0)
    const hiddenAfter = all - (k + 1)
    const extra = hiddenAfter > 0 ? gap + moreWidth : 0
    if (need + extra > W) break
    used = need
    k += 1
  }
  return Math.max(1, k)
}

export function emptyLiveStream() {
  return { runId: '', startedAt: 0, running: false, text: '', reasoning: '', status: '', tools: [] }
}

const TEXT_EVENTS = new Set(['message.delta', 'text.delta', 'chat.text.delta'])
const REASONING_EVENTS = new Set(['reasoning.delta', 'thinking.delta'])
const STATUS_EVENTS = new Set(['status.update'])
const START_EVENTS = new Set(['run.started', 'chat.run.started'])
const TOOL_START_EVENTS = new Set(['tool.started', 'chat.tool.started'])
const TOOL_DONE_EVENTS = new Set(['tool.completed', 'chat.tool.completed'])
const TOOL_FAIL_EVENTS = new Set(['tool.failed', 'chat.tool.failed'])
const END_EVENTS = new Set([
  'run.completed', 'run.failed', 'run.stopped', 'abort.completed',
  'chat.run.completed', 'chat.run.failed', 'chat.run.stopped',
])

function eventName(evt) {
  return String(evt?.event || evt?.type || '')
}

function eventRunId(evt) {
  return String(evt?.run_id || evt?.runId || '')
}

const TOOL_STATUSES = new Set(['running', 'done', 'failed'])
const isTerminalTool = status => status === 'done' || status === 'failed'

/** A frame of another run while this one is live (e.g. the stop of a queued run, a late frame of an old run). */
function isForeignRun(state, runId) {
  return Boolean(state.running && state.runId && runId && state.runId !== runId)
}

/**
 * Merge two tool lists by stable id, order of first appearance. A terminal status (done/failed) never goes
 * back to running, so a late or repeated `tool.started` cannot undo a completion.
 */
export function mergeTools(base, extra) {
  const out = []
  const index = new Map()
  for (const t of [...(Array.isArray(base) ? base : []), ...(Array.isArray(extra) ? extra : [])]) {
    if (!t || !t.id) continue
    const id = String(t.id)
    const status = TOOL_STATUSES.has(t.status) ? t.status : 'running'
    const name = String(t.name || 'tool')
    if (!index.has(id)) {
      index.set(id, out.length)
      out.push({ id, name, status })
      continue
    }
    const i = index.get(id)
    const cur = out[i]
    out[i] = {
      ...cur,
      name: cur.name === 'tool' ? name : cur.name,
      status: isTerminalTool(cur.status) ? cur.status : status,
    }
  }
  return out
}

/**
 * #70: fold the server's live snapshot (carried by the `resumed` first frame) into the state.
 * The snapshot is the real progress of the run in flight; frames already applied for the same run are kept
 * only where they are not behind it. No run in flight → empty state (the run ended while we were away).
 */
export function applyLiveSnapshot(prev, snapshot, now = Date.now()) {
  const state = prev || emptyLiveStream()
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : null
  if (!snap || !snap.running || !snap.runId) return emptyLiveStream()
  const runId = String(snap.runId)
  const startedAt = Number(snap.startedAt) > 0 ? Number(snap.startedAt) : (state.startedAt || now)
  const snapText = String(snap.text || '')
  const snapReasoning = String(snap.reasoning || '')
  const snapTools = mergeTools(snap.tools, [])
  if (state.runId !== runId) {
    return { runId, startedAt, running: true, text: snapText, reasoning: snapReasoning, status: '', tools: snapTools }
  }
  return {
    runId,
    startedAt,
    running: true,
    text: snapText.length >= state.text.length ? snapText : state.text,
    reasoning: snapReasoning.length >= String(state.reasoning || '').length ? snapReasoning : String(state.reasoning || ''),
    status: state.status || '',
    tools: mergeTools(snapTools, state.tools),
  }
}

/**
 * Fold one session SSE frame into the live stream state.
 * Returns `{ state, timing, endedRunId? }` (terminal ID even without a start frame). `timing` is `{ runId, startedAt, endedAt }` when a run with a known
 * start just ended (used to show "完成 1m 9s" on the reply), otherwise null.
 * Dedupe (#70): tools by `call_id`; text deltas by their `offset` (a delta wholly inside the text we already
 * hold is dropped, a partly overlapping one only adds its tail); frames of another run are ignored while a
 * run is live.
 */
export function applyStreamEvent(prev, evt, now = Date.now(), endedRunIds, request) {
  const state = prev || emptyLiveStream()
  const ev = eventName(evt)
  const runId = eventRunId(evt) || String(evt?.snapshot?.runId || '')
  // A delayed frame can arrive after an idle poll, even without a new run to
  // make it look foreign. Reject it before mutating text, tools or timing.
  if (runId && endedRunIds?.has(runId)) return { state, timing: null, ignored: true }

  if (ev === 'resumed') {
    // An idle first frame has no run ID of its own. It can only retire the
    // run observed when this connection was opened, including on retries.
    if (evt.snapshot?.running === false && request && request.runId !== state.runId) {
      return { state, timing: null, ignored: true }
    }
    if (evt && 'snapshot' in evt) return { state: applyLiveSnapshot(state, evt.snapshot, now), timing: null }
    if (!evt?.isWorking) return { state, timing: null }
    const started = Number(evt.runStartedAt) > 0 ? Number(evt.runStartedAt) : (state.startedAt || now)
    return { state: { ...state, running: true, startedAt: started }, timing: null }
  }

  if (START_EVENTS.has(ev)) {
    if (state.running && state.runId && runId && state.runId === runId) return { state, timing: null }
    return { state: { runId, startedAt: now, running: true, text: '', reasoning: '', status: '', tools: [] }, timing: null }
  }

  if (TEXT_EVENTS.has(ev)) {
    const delta = String(evt?.text ?? evt?.delta ?? '')
    if (!delta || isForeignRun(state, runId)) return { state, timing: null }
    const offset = Number(evt?.offset)
    let add = delta
    if (Number.isFinite(offset) && offset >= 0 && offset < state.text.length) {
      const have = state.text.length - offset
      if (have >= delta.length) return { state, timing: null }
      add = delta.slice(have)
    }
    return {
      state: { ...state, runId: state.runId || runId, running: true, startedAt: state.startedAt || now, status: '', text: state.text + add },
      timing: null,
    }
  }

  if (REASONING_EVENTS.has(ev)) {
    const delta = String(evt?.text ?? evt?.delta ?? '')
    if (!delta || isForeignRun(state, runId)) return { state, timing: null }
    const curReasoning = String(state.reasoning || '')
    const offset = Number(evt?.offset)
    let nextReasoning = curReasoning + delta
    if (Number.isFinite(offset) && offset >= 0 && offset < curReasoning.length) {
      const have = curReasoning.length - offset
      if (have >= delta.length) return { state, timing: null }
      nextReasoning = curReasoning + delta.slice(have)
    } else if (!Number.isFinite(offset) && curReasoning && delta.length >= 24 && curReasoning.endsWith(delta)) {
      return { state, timing: null }
    }
    return {
      state: { ...state, runId: state.runId || runId, running: true, startedAt: state.startedAt || now, status: '', reasoning: nextReasoning },
      timing: null,
    }
  }

  if (STATUS_EVENTS.has(ev)) {
    if (isForeignRun(state, runId)) return { state, timing: null }
    const kind = String(evt?.kind || '').toLowerCase()
    const statusText = String(evt?.text ?? evt?.message ?? '').trim()
    const resetReasoning = kind === 'retry' || kind === 'fallback'
    if (!statusText && !resetReasoning) return { state, timing: null }
    const nextStatus = statusText || state.status || ''
    if (state.running && nextStatus === state.status && !resetReasoning) return { state, timing: null }
    return {
      state: {
        ...state,
        runId: state.runId || runId,
        running: true,
        startedAt: state.startedAt || now,
        status: nextStatus,
        ...(resetReasoning ? { reasoning: '' } : {}),
      },
      timing: null,
    }
  }

  if (TOOL_START_EVENTS.has(ev)) {
    if (isForeignRun(state, runId)) return { state, timing: null }
    const name = String(evt?.name || evt?.tool || 'tool')
    const owner = runId || state.runId
    const fallback = owner ? `${owner}:tool-${state.tools.length}` : `${name}-${now}-${state.tools.length}`
    const id = String(evt?.call_id || evt?.callId || evt?.id || fallback)
    const tools = mergeTools(state.tools, [{ id, name, status: 'running' }])
    return { state: { ...state, runId: state.runId || runId, running: true, startedAt: state.startedAt || now, tools }, timing: null }
  }

  if (TOOL_DONE_EVENTS.has(ev) || TOOL_FAIL_EVENTS.has(ev)) {
    const id = String(evt?.call_id || evt?.callId || evt?.id || '')
    const status = TOOL_FAIL_EVENTS.has(ev) ? 'failed' : 'done'
    if (!id || isForeignRun(state, runId)) return { state, timing: null }
    // Out of order (completion before its start): keep it, the later start only fills in the name.
    const tools = state.tools.some(t => t.id === id)
      ? state.tools.map(t => (t.id === id ? { ...t, status } : t))
      : [...state.tools, { id, name: String(evt?.name || 'tool'), status }]
    return { state: { ...state, tools }, timing: null }
  }

  if (END_EVENTS.has(ev)) {
    if (isForeignRun(state, runId)) return { state, timing: null }
    const endedRunId = runId || state.runId
    const timing = endedRunId && state.startedAt > 0
      ? { runId: endedRunId, startedAt: state.startedAt, endedAt: now }
      : null
    return { state: emptyLiveStream(), timing, endedRunId }
  }

  return { state, timing: null }
}

/**
 * How long the run behind an assistant reply took, in ms, or null when unknown.
 * Order: `meta.durationMs` (if a future server writes it) → timing observed live on this page →
 * gap from the prompting user message. The gap is used only when that user message directly
 * precedes the reply and is not part of a burst of queued user messages (the gap would then
 * include queue wait or belong to another run).
 */
export function resolveReplyDuration(messages, index, runTimings) {
  const list = Array.isArray(messages) ? messages : []
  const msg = list[index]
  if (!msg || msg.role !== 'assistant') return null
  const metaMs = Number(msg.meta?.durationMs)
  if (Number.isFinite(metaMs) && metaMs > 0) return { ms: metaMs, source: 'meta' }
  const timing = msg.runId && runTimings ? runTimings[msg.runId] : null
  if (timing && timing.endedAt > timing.startedAt) {
    return { ms: timing.endedAt - timing.startedAt, source: 'live' }
  }
  const prev = list[index - 1]
  const beforePrev = list[index - 2]
  if (!prev || prev.role !== 'user') return null
  if (beforePrev && beforePrev.role === 'user') return null
  const gap = Number(msg.createdAt) - Number(prev.createdAt)
  if (!Number.isFinite(gap) || gap <= 0) return null
  return { ms: gap, source: 'estimated' }
}

/**
 * #333 What the length badge shows for a reply: prose only, so a chart's JSON never counts towards the limit.
 * Messages stored before `proseChars` existed fall back to the whole-reply `charCount`.
 */
export function replyLengthInfo(meta) {
  if (typeof meta?.charCount !== 'number') return null
  const charCount = meta.proseChars ?? meta.charCount
  return { charCount, visualBlocks: meta.visualBlocks || 0, replyLimit: meta.replyLimit, overLength: charCount > meta.replyLimit }
}

/**
 * One-line summary of a live run: `正在运行 · 3 个工具 · 已用 12s`.
 * `synced: false` = the page has not received the server snapshot yet (just (re)mounted); with nothing to show
 * the tool count reads `同步中…` instead of a made-up `0 个工具` (#70).
 */
export function summarizeLiveRun({ running, tools, elapsedMs, synced = true }) {
  const list = Array.isArray(tools) ? tools : []
  const parts = [running ? translate('chat.running') : translate('chat.finished'), !synced && list.length === 0 ? translate('chat.syncing') : translate('chat.tools', { count: list.length })]
  const failed = list.filter(t => t.status === 'failed').length
  if (failed > 0) parts.push(translate('chat.failed', { failed }))
  const elapsed = formatDuration(elapsedMs)
  parts.push(elapsed ? translate('chat.used', { elapsed }) : translate('chat.used2'))
  return parts.join(' · ')
}

// Per topic/session. A response can only retire a run already seen at submission.
// Further deltas and confirmations of the same run never move that boundary.
export function createLiveCursor(onChange) {
  let live = emptyLiveStream()
  let firstSeenAt = 0
  const endedRunIds = new Map()
  const submissionTime = request => request?.submittedAt ?? request?.requestedAt

  function commit(next, at, source) {
    if (next === live) return
    const previous = live
    if (previous.runId !== next.runId) {
      if (previous.runId) {
        const inferred = !next.running && (source === 'session' || source === 'resumed')
        endedRunIds.set(previous.runId, inferred ? { source, at } : true)
      }
      firstSeenAt = next.runId ? performance.now() : 0
    }
    live = next
    onChange(next, previous, at, source)
  }

  function canApply(snap, submittedAt) {
    if (typeof snap?.running !== 'boolean' || !Number.isFinite(submittedAt)) return false
    if (snap.running && !snap.runId) return false
    return !live.runId || (snap.running && snap.runId === live.runId) || submittedAt > firstSeenAt
  }

  function snapshot(snap, request, source) {
    const submittedAt = submissionTime(request)
    if (!canApply(snap, submittedAt)) return false
    const sameRun = snap.running && snap.runId === live.runId

    // A whole turn can fit between two idle polls. Saved replies identify
    // ended runs even if their first stream frame is still in transit.
    if (source === 'topic') {
      for (const msg of snap.messages || []) {
        if (msg.role === 'assistant' && msg.runId && msg.runId !== live.runId) endedRunIds.set(msg.runId, true)
      }
    }
    if (!snap.running) {
      if (live.running || live.tools.length) commit(emptyLiveStream(), submittedAt, source)
      return true
    }

    const ended = endedRunIds.get(snap.runId)
    if (ended) {
      // Only a newer HTTP check can correct inferred idle. A session may
      // already be idle while the topic is still diagnosing a failure.
      if (ended === true || submittedAt <= ended.at
        || (ended.source === 'session' && source !== 'session')) return false
      endedRunIds.delete(snap.runId)
    }
    const next = source === 'topic'
      ? (sameRun ? live : { ...emptyLiveStream(), runId: snap.runId, running: true })
      : applyLiveSnapshot(live, snap)
    commit(next, submittedAt, source)
    return true
  }

  function frame(evt, request) {
    if (evt.event === 'resumed' && evt.snapshot) {
      const submittedAt = submissionTime(request)
      if (!canApply(evt.snapshot, submittedAt)) return { ignored: true }
      const result = applyStreamEvent(live, evt, Date.now(), endedRunIds, request)
      if (result.ignored) return result
      const previousRunId = live.runId
      commit(result.state, submittedAt, 'resumed')
      return { ...result, endedRunId: !evt.snapshot.running ? previousRunId : '' }
    }
    const runId = eventRunId(evt)
    if (isForeignRun(live, runId) && !(submissionTime(request) > firstSeenAt)) return { ignored: true }
    const result = applyStreamEvent(live, evt, Date.now(), endedRunIds)
    if (result.endedRunId) endedRunIds.set(result.endedRunId, true)
    if (result.state !== live) commit(result.state, performance.now(), 'stream')
    return result
  }

  return {
    getRunId: () => live.runId,
    snapshot,
    frame,
    stop(runId) {
      if (runId && live.runId === runId) commit(emptyLiveStream(), performance.now(), 'terminal')
    },
  }
}
