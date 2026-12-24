// #333 Declarative visual blocks: a fenced code block whose language is exactly `wishrun-visual` and whose body is JSON.
// One validator plus one fence scanner, shared by the kernel (prose length meta) and the web UI (rendering), so both
// sides always agree on what is a visual block. Zero dependencies; safe to import from frontend/src.
// Nothing here executes model output: a block is parsed as data, copied into a fresh object field by field, or rejected.

export const VISUAL_BLOCK_LANG = 'wishrun-visual'
export const VISUAL_BLOCK_VERSION = 1
export const VISUAL_BLOCK_TYPES = Object.freeze(['bar', 'line', 'steps'])
export const VISUAL_STEP_STATUSES = Object.freeze(['done', 'doing', 'todo', 'blocked', 'failed'])
export const VISUAL_BLOCK_LIMITS = Object.freeze({
  maxBytes: 8 * 1024,
  maxDepth: 6,
  maxTextChars: 120,
  maxSeries: 6,
  maxPoints: 60,
  minLinePoints: 2,
  maxSteps: 12,
})

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SUMMARY_SCAN_CHARS = 64 * 1024

// ---------------------------------------------------------------------------------------------------------------------
// Fences. The Markdown renderer (frontend/src/lib/markdown.js) imports these same functions.
//
// Fenced code blocks may be indented by up to 3 spaces (e.g. under a list item) and use 3+ backticks. Info strings
// stay one word (as before); a line with a backtick after the fence is inline code, not a fence.
// Pairing rules (column-0 ``` fences behave exactly as before):
// - a closing fence is never indented deeper than its opening fence (a diff context line " ```" inside a column-0
//   block does not close it);
// - a 3-backtick fence closes only on exactly 3 backticks (old behaviour); a 4+ fence closes on at least as many;
// - an indented fence (list item) that never closes stops right before the next column-0 ATX heading, so a cut-off
//   field cannot swallow the following "## ..." sections and flip the code / prose pairing after it;
// - a column-0 4+ backtick line only opens a fence when its closing fence exists; otherwise it stays text (old
//   behaviour), so a stray / cut-off "````text" cannot swallow the rest of the message.
const FENCE_OPEN_RE = /^( {0,3})(`{3,})([^\s`]*)\s*$/
const FENCE_CLOSE_RE = /^( {0,3})(`{3,})\s*$/

export function matchFenceOpen(line) {
  const m = FENCE_OPEN_RE.exec(line)
  return m ? { indent: m[1].length, ticks: m[2].length, lang: m[3] || '' } : null
}

export function isFenceClose(line, ticks, openIndent) {
  const m = FENCE_CLOSE_RE.exec(line)
  if (!m || m[1].length > openIndent) return false
  return ticks === 3 ? m[2].length === 3 : m[2].length >= ticks
}

function hasFenceClose(lines, from, fence) {
  for (let j = from; j < lines.length; j++) if (isFenceClose(lines[j], fence.ticks, fence.indent)) return true
  return false
}

function endsIndentedFence(line, openIndent) {
  return openIndent > 0 && /^#{1,6}\s+/.test(line)
}

/**
 * The fenced block opening at lines[at], or null when that line does not open one.
 * `end` is the index of the first line after the block; `closed` is false for a block cut off mid-stream.
 */
export function readFence(lines, at) {
  const fence = matchFenceOpen(lines[at])
  if (!fence || !(fence.indent > 0 || fence.ticks === 3 || hasFenceClose(lines, at + 1, fence))) return null
  let i = at + 1
  while (i < lines.length && !isFenceClose(lines[i], fence.ticks, fence.indent) && !endsIndentedFence(lines[i], fence.indent)) i++
  const closed = i < lines.length && isFenceClose(lines[i], fence.ticks, fence.indent)
  return { ...fence, bodyStart: at + 1, bodyEnd: i, end: closed ? i + 1 : i, closed }
}

/** A closed fence whose language is exactly `wishrun-visual`. A half-streamed one is still an ordinary code block. */
export function isVisualFence(fence) {
  return Boolean(fence && fence.closed && fence.lang === VISUAL_BLOCK_LANG)
}

/**
 * Splits a reply into prose and visual blocks. `prose` is the text without the closed `wishrun-visual` fences (valid
 * or not: the reader never sees that JSON as prose). Without such a block, `prose` is the input text itself.
 */
export function splitVisualBlocks(text) {
  const src = String(text ?? '')
  if (!src.includes(VISUAL_BLOCK_LANG)) return { prose: src, count: 0 }
  const lines = src.split('\n')
  const kept = []
  let count = 0
  let i = 0
  while (i < lines.length) {
    const fence = readFence(lines, i)
    const end = fence ? fence.end : i + 1
    if (isVisualFence(fence)) count++
    else for (let j = i; j < end; j++) kept.push(lines[j])
    i = end
  }
  return count ? { prose: kept.join('\n'), count } : { prose: src, count: 0 }
}

// ---------------------------------------------------------------------------------------------------------------------
// Validation

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const own = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : undefined)
const charLength = text => Array.from(text).length

class VisualBlockError extends Error {
  constructor(reason, path = '') {
    super(path ? `${reason}: ${path}` : reason)
    this.reason = reason
    this.path = path
  }
}

const fail = (reason, path) => { throw new VisualBlockError(reason, path) }

/** Depth and key check over the whole parsed value, unknown fields included. Recursion stops at maxDepth. */
function checkStructure(value, depth) {
  if (!value || typeof value !== 'object') return
  if (depth > VISUAL_BLOCK_LIMITS.maxDepth) fail('too-deep')
  if (Array.isArray(value)) {
    for (const item of value) checkStructure(item, depth + 1)
    return
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) fail('forbidden-key', key)
    checkStructure(value[key], depth + 1)
  }
}

function readText(value, path) {
  if (typeof value !== 'string' || !value.trim()) fail('missing-text', path)
  if (charLength(value) > VISUAL_BLOCK_LIMITS.maxTextChars) fail('text-too-long', path)
  return value
}

function readOptionalText(value, path) {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string') fail('bad-text', path)
  return value.trim() ? readText(value, path) : ''
}

function readSeries(raw, type) {
  const { maxSeries, maxPoints, minLinePoints } = VISUAL_BLOCK_LIMITS
  if (!Array.isArray(raw) || !raw.length) fail('missing-series', 'series')
  if (raw.length > maxSeries) fail('too-many-series', 'series')
  let total = 0
  const series = raw.map((item, si) => {
    const path = `series[${si}]`
    if (!isObject(item)) fail('bad-series', path)
    const name = readText(own(item, 'name'), `${path}.name`)
    const points = own(item, 'points')
    if (!Array.isArray(points) || !points.length) fail('missing-points', `${path}.points`)
    total += points.length
    if (total > maxPoints) fail('too-many-points', `${path}.points`)
    return {
      name,
      points: points.map((point, pi) => {
        const at = `${path}.points[${pi}]`
        if (!Array.isArray(point) || point.length !== 2) fail('bad-point', at)
        const label = readText(point[0], `${at}[0]`)
        // JSON.parse turns 1e999 into Infinity, so a number check alone is not enough.
        if (typeof point[1] !== 'number' || !Number.isFinite(point[1])) fail('bad-number', `${at}[1]`)
        return [label, point[1]]
      }),
    }
  })
  if (type === 'line' && total < minLinePoints) fail('too-few-points', 'series')
  return series
}

function readSteps(raw) {
  if (!Array.isArray(raw) || !raw.length) fail('missing-steps', 'steps')
  if (raw.length > VISUAL_BLOCK_LIMITS.maxSteps) fail('too-many-steps', 'steps')
  return raw.map((item, i) => {
    const path = `steps[${i}]`
    if (!isObject(item)) fail('bad-step', path)
    const label = readText(own(item, 'label'), `${path}.label`)
    const status = own(item, 'status')
    if (!VISUAL_STEP_STATUSES.includes(status)) fail('bad-status', `${path}.status`)
    return { label, status, note: readOptionalText(own(item, 'note'), `${path}.note`) }
  })
}

function readBlock(raw) {
  if (!isObject(raw)) fail('not-object')
  checkStructure(raw, 1)
  if (own(raw, 'v') !== VISUAL_BLOCK_VERSION) fail('bad-version', 'v')
  const type = own(raw, 'type')
  if (!VISUAL_BLOCK_TYPES.includes(type)) fail('unknown-type', 'type')
  const block = {
    type,
    title: readText(own(raw, 'title'), 'title'),
    summary: readText(own(raw, 'summary'), 'summary'),
    asOf: readOptionalText(own(raw, 'asOf'), 'asOf'),
  }
  if (type === 'steps') return { ...block, steps: readSteps(own(raw, 'steps')) }
  return { ...block, unit: readOptionalText(own(raw, 'unit'), 'unit'), series: readSeries(own(raw, 'series'), type) }
}

/**
 * Validates the body of a `wishrun-visual` fence. Never throws.
 * @returns {{ok:true, block:object} | {ok:false, reason:string, path:string, summary:string}}
 *   `block` holds only known, checked fields. On failure `summary` is what could be recovered for the fallback, or ''.
 */
export function parseVisualBlock(source) {
  const text = String(source ?? '')
  try {
    if (new TextEncoder().encode(text).length > VISUAL_BLOCK_LIMITS.maxBytes) fail('too-large')
    let raw
    try { raw = JSON.parse(text) } catch { fail('bad-json') }
    return { ok: true, block: readBlock(raw) }
  } catch (err) {
    if (!(err instanceof VisualBlockError)) throw err
    return { ok: false, reason: err.reason, path: err.path, summary: extractVisualSummary(text) }
  }
}

/**
 * The one-sentence `summary` of a block that failed validation, or '' when none can be read. Broken JSON is searched
 * for a complete `"summary": "..."` string literal; a cut-off or single-quoted one is not guessed at.
 */
export function extractVisualSummary(source) {
  const text = String(source ?? '').slice(0, SUMMARY_SCAN_CHARS)
  let summary
  try {
    const raw = JSON.parse(text)
    summary = isObject(raw) ? own(raw, 'summary') : ''
  } catch {
    const m = /"summary"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text)
    if (m) try { summary = JSON.parse(m[1]) } catch { summary = '' }
  }
  if (typeof summary !== 'string') return ''
  const chars = Array.from(summary.trim())
  const { maxTextChars } = VISUAL_BLOCK_LIMITS
  return chars.length > maxTextChars ? `${chars.slice(0, maxTextChars).join('')}…` : chars.join('')
}
