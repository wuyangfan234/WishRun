// #55 Run log: the build/review session's assistant text and tool calls, persisted into the todo's buildChat
// (rows with role 'run') and streamed to the drawer's 「运行」 tab. Pure ESM, shared by the kernel (writing the
// rows) and the web UI (aggregating them).
//
// Row shapes (all carry { role: 'run', type, src: 'build'|'review', runId, seq, at }):
//   text   { text, chars }                          assistant text between two tool calls (clipped, chars = original length)
//   tool   { callId, name, args, sig, status, ms?, out? }   one tool call; status running|done|failed
//   result { callId, status, ms, out? }             the outcome of a tool call whose `tool` row was already flushed
// `seq` is monotonic per todo (1, 2, 3 …) and survives restarts (derived from the persisted rows), so a client
// dedupes increments by seq and «已截断 N 条» is simply the first visible seq − 1.

export const RUN_LOG_ROLE = 'run'
export const RUN_LOG_EVENT = 'core.todo.runlog.appended'
export const RUN_TEXT_MAX_CHARS = 2000
export const RUN_ARG_MAX_CHARS = 160
export const RUN_OUT_MAX_CHARS = 240

const ARG_KEYS = ['command', 'cmd', 'path', 'file_path', 'filePath', 'pattern', 'query', 'url', 'name', 'title', 'description']

const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim()
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** JSON with sorted keys, depth-limited, long strings clipped; stable across runs for the same input. */
export function stableStringify(value, depth = 0) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value.length > 2000 ? value.slice(0, 2000) : value)
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  if (depth > 4) return '"…"'
  if (Array.isArray(value)) return `[${value.slice(0, 50).map(v => stableStringify(v, depth + 1)).join(',')}]`
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().slice(0, 50).map(k => `${JSON.stringify(k)}:${stableStringify(value[k], depth + 1)}`).join(',')}}`
  }
  return JSON.stringify(String(value))
}

/** 32-bit FNV-1a as 8 hex chars (no node:crypto, so the browser computes the same value). */
export function fnv1a(str) {
  let h = 0x811c9dc5
  const s = String(str)
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/** Same tool + same arguments ⇒ same signature. Unknown input (null) still keys on the name. */
export function toolSignature(name, input) {
  return `${String(name || 'tool')}#${fnv1a(stableStringify(input ?? null))}`
}

/** The argument worth showing in one line: a well-known key first (command / path / pattern …), else the JSON. */
export function summarizeToolInput(input) {
  if (input === null || input === undefined) return ''
  if (typeof input === 'string') return clip(oneLine(input), RUN_ARG_MAX_CHARS)
  if (typeof input === 'object' && !Array.isArray(input)) {
    for (const k of ARG_KEYS) {
      const v = input[k]
      if (typeof v === 'string' && v.trim()) return clip(oneLine(v), RUN_ARG_MAX_CHARS)
      if (Array.isArray(v) && v.length && v.every(x => typeof x === 'string')) return clip(oneLine(v.join(' ')), RUN_ARG_MAX_CHARS)
    }
  }
  return clip(oneLine(stableStringify(input)), RUN_ARG_MAX_CHARS)
}

/**
 * Display name + argument line of a tool call. ACP engines (hermes) title a call "terminal: wc -l data.csv" and
 * may send no rawInput: split the title so the row reads「terminal · wc -l data.csv」. The stored signature keeps
 * using the full title + input (toolSignature), so splitting never merges two different calls.
 */
export function splitToolTitle(title, input) {
  const t = String(title || 'tool')
  const fromInput = summarizeToolInput(input)
  const m = /^([A-Za-z_][\w.-]{0,60}):\s+([\s\S]+)$/.exec(t)
  if (m) return { name: m[1], args: fromInput || clip(oneLine(m[2]), RUN_ARG_MAX_CHARS) }
  return { name: t, args: fromInput }
}

export function summarizeToolOutput(out) {
  const text = typeof out === 'string' ? out : (out && typeof out === 'object' ? String(out.text ?? out.error ?? '') : '')
  // Hermes results read "terminal result\n- **output:** 5 data.csv\n- **exit_code:** 0": skip the header line,
  // drop the markdown field label, keep the exit code.
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean).filter(l => !/^[\w.:-]+ result$/i.test(l))
  const first = (lines[0] || '').replace(/^-?\s*\*\*[\w ]+:\*\*\s*/, '')
  const exit = /exit_code:?\**:?\s*(-?\d+)/i.exec(text)
  const line = first && exit && !/^exit/i.test(first) ? `${first} · exit ${exit[1]}` : (first || (exit ? `exit ${exit[1]}` : ''))
  return clip(oneLine(line), RUN_OUT_MAX_CHARS)
}

export function clipRunText(text) {
  const s = String(text ?? '').trim()
  return { text: s.length > RUN_TEXT_MAX_CHARS ? `${s.slice(0, RUN_TEXT_MAX_CHARS)}…` : s, chars: s.length }
}

export function isRunLogEntry(e) {
  return Boolean(e && typeof e === 'object' && e.role === RUN_LOG_ROLE)
}

/** Highest seq among persisted rows (0 when none). */
export function lastRunLogSeq(chat) {
  let max = 0
  for (const e of Array.isArray(chat) ? chat : []) {
    if (isRunLogEntry(e) && Number(e.seq) > max) max = Number(e.seq)
  }
  return max
}

/** Merge increments into a list, deduped by seq, kept in seq order (conversation rows without seq keep `at` order). */
export function mergeRunLog(base, incoming) {
  const seen = new Set()
  const out = []
  for (const e of [...(Array.isArray(base) ? base : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!e || typeof e !== 'object') continue
    if (isRunLogEntry(e)) {
      const key = `s${e.seq}`
      if (seen.has(key)) continue
      seen.add(key)
    }
    out.push(e)
  }
  return out.sort((a, b) => {
    const ar = isRunLogEntry(a), br = isRunLogEntry(b)
    if (ar && br) return Number(a.seq) - Number(b.seq)
    return Number(a.at || 0) - Number(b.at || 0)
  })
}

/** Rows for the 「运行」 tab + the summary (elapsed, waiting tool, call count) of the latest run. */
export function aggregateRunLog(chat, { now = Date.now(), running = false } = {}) {
  const list = Array.isArray(chat) ? chat.filter(e => e && typeof e === 'object') : []
  const rows = []
  const toolByKey = new Map()
  let firstSeq = 0
  for (const e of list) {
    if (!isRunLogEntry(e)) {
      if (e.role === 'assistant' || e.role === 'user') {
        const text = String(e.text ?? e.content ?? '')
        if (text.trim()) {
          rows.push({
            kind: 'message',
            role: e.role,
            at: Number(e.at || 0),
            text,
            runId: String(e.runId || ''),
            ...(e.src ? { src: String(e.src) } : {}),
          })
        }
      }
      continue
    }
    const seq = Number(e.seq || 0)
    if (seq && (!firstSeq || seq < firstSeq)) firstSeq = seq
    const runId = String(e.runId || '')
    if (e.type === 'text') {
      rows.push({ kind: 'text', seq, at: Number(e.at || 0), runId, src: e.src || 'build', text: String(e.text || ''), chars: Number(e.chars || 0) })
    } else if (e.type === 'tool') {
      const row = {
        kind: 'tool', seq, at: Number(e.at || 0), runId, src: e.src || 'build', callId: String(e.callId || ''),
        name: String(e.name || 'tool'), args: String(e.args || ''), status: String(e.status || 'running'),
        ms: Number.isFinite(Number(e.ms)) && e.ms !== undefined && e.ms !== null ? Number(e.ms) : null,
        out: String(e.out || ''),
      }
      rows.push(row)
      if (row.callId) toolByKey.set(`${runId}|${row.callId}`, row)
    } else if (e.type === 'result') {
      const hit = toolByKey.get(`${runId}|${String(e.callId || '')}`)
      if (hit) {
        hit.status = String(e.status || hit.status)
        if (e.ms !== undefined && e.ms !== null) hit.ms = Number(e.ms)
        if (e.out) hit.out = String(e.out)
      }
    }
  }

  // Latest run = the runId of the last run-log row.
  const runRows = rows.filter(r => r.kind === 'tool' || r.kind === 'text')
  const latestRunId = runRows.length ? runRows[runRows.length - 1].runId : ''
  const latest = runRows.filter(r => r.runId === latestRunId)
  const latestTools = latest.filter(r => r.kind === 'tool')
  const startedAt = latest.length ? latest[0].at : 0
  const lastAt = latest.length ? latest[latest.length - 1].at : 0
  const waiting = [...latestTools].reverse().find(r => r.status === 'running') || null
  return {
    rows,
    hasRunLog: runRows.length > 0,
    truncated: firstSeq > 1 ? firstSeq - 1 : 0,
    latest: {
      runId: latestRunId,
      src: latest.length ? latest[latest.length - 1].src : '',
      startedAt,
      elapsedMs: startedAt ? Math.max(0, (running ? now : lastAt) - startedAt) : 0,
      toolCalls: latestTools.length,
      waiting: waiting ? { name: waiting.name, args: waiting.args, since: waiting.at } : null,
    },
  }
}

/** 12m34s / 1h02m / 8s */
export function formatElapsed(ms) {
  const s = Math.max(0, Math.floor(Number(ms || 0) / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h) return `${h}h${String(m).padStart(2, '0')}m`
  if (m) return `${m}m${String(sec).padStart(2, '0')}s`
  return `${sec}s`
}
