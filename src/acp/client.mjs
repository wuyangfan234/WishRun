// Minimal ACP (Agent Client Protocol) client: JSON-RPC 2.0 over stdio, one frame per line.
//
// Why hand-rolled: Hermes' initialize does NOT advertise `mcpCapabilities.http`, yet it accepts HTTP MCP servers.
// A spec-strict client (including the official SDK) would refuse to send them. We also want the raw frames on
// disk for evidence. See docs/archive/02-kernel-minimal.md §1.
import { spawnCli } from '../harness/cli-process.mjs'
import { isOwnChild, listDescendants, terminateTree } from '../harness/process-tree.mjs'
import { appendFileSync, createWriteStream, fstatSync, lstatSync, mkdirSync, renameSync } from 'node:fs'
import { lstat, mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { compileRedactPatterns, redactText } from '../shared/redact.mjs'
import { VERSION } from '../shared/version.mjs'

export const ACP_PROTOCOL_VERSION = 1
export const DEFAULT_STDERR_THROTTLE_MS = 60_000
// #612 Async buffered ACP frame log defaults (matches log-retention.mjs 50 MiB rotation line).
export const DEFAULT_FRAME_LOG_ROTATE_BYTES = 50 * 1024 * 1024
export const DEFAULT_FRAME_LOG_FLUSH_MS = 50
export const DEFAULT_FRAME_LOG_FLUSH_BYTES = 64 * 1024
export const DEFAULT_FRAME_LOG_MAX_BUFFER_BYTES = 4 * 1024 * 1024
export const DEFAULT_TOOL_CALL_UPDATE_MAX_BYTES = 4096

const FRAME_LOG_DISABLE_SENTINELS = new Set(['0', 'off', 'false', 'none', 'null'])
const FRAME_LOG_ENABLE_SENTINELS = new Set(['1', 'on', 'true', 'yes'])
const activeFrameLogWriters = new Set()

const PERMISSION_CHECK_STDERR_PREFIX = 'Unexpected case:'
const STDERR_TAIL_MAX_CHARS = 16_384

function parseToggleBytes(explicit, envRaw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER, allowZero = true } = {}) {
  const raw = explicit !== undefined ? explicit : envRaw
  if (raw === false || (allowZero && raw === 0)) return 0
  if (raw === undefined || raw === null) return fallback
  const text = String(raw).trim().toLowerCase()
  if (!text) return fallback
  if (allowZero && FRAME_LOG_DISABLE_SENTINELS.has(text)) return 0
  const n = Math.floor(Number(text))
  if (!Number.isFinite(n)) return fallback
  if (allowZero && n <= 0) return 0
  return Math.max(min, Math.min(max, n))
}

function parseBoolSwitch(explicit, envRaw, fallback = false) {
  const raw = explicit !== undefined ? explicit : envRaw
  if (typeof raw === 'boolean') return raw
  if (raw === undefined || raw === null) return fallback
  const text = String(raw).trim().toLowerCase()
  if (!text) return fallback
  if (FRAME_LOG_ENABLE_SENTINELS.has(text)) return true
  if (FRAME_LOG_DISABLE_SENTINELS.has(text)) return false
  return fallback
}

export function resolveFrameLogConfig(options = {}, env = process.env) {
  return {
    rotateBytes: parseToggleBytes(
      options.frameLogRotateBytes,
      env?.INFINITE_CODE_ACP_FRAME_LOG_ROTATE_BYTES,
      DEFAULT_FRAME_LOG_ROTATE_BYTES,
      { min: 1024, max: 1024 * 1024 * 1024, allowZero: true },
    ),
    flushMs: parseToggleBytes(
      options.frameLogFlushMs,
      env?.INFINITE_CODE_ACP_FRAME_LOG_FLUSH_MS,
      DEFAULT_FRAME_LOG_FLUSH_MS,
      { min: 1, max: 10_000, allowZero: false },
    ),
    flushBytes: parseToggleBytes(
      options.frameLogFlushBytes,
      env?.INFINITE_CODE_ACP_FRAME_LOG_FLUSH_BYTES,
      DEFAULT_FRAME_LOG_FLUSH_BYTES,
      { min: 1024, max: 16 * 1024 * 1024, allowZero: false },
    ),
    maxBufferBytes: parseToggleBytes(
      options.frameLogMaxBufferBytes,
      env?.INFINITE_CODE_ACP_FRAME_LOG_MAX_BUFFER_BYTES,
      DEFAULT_FRAME_LOG_MAX_BUFFER_BYTES,
      { min: 4096, max: 64 * 1024 * 1024, allowZero: false },
    ),
    toolCallUpdateMaxBytes: parseToggleBytes(
      options.toolCallUpdateMaxBytes,
      env?.INFINITE_CODE_ACP_FRAME_TOOL_UPDATE_MAX_BYTES,
      DEFAULT_TOOL_CALL_UPDATE_MAX_BYTES,
      { min: 256, max: 16 * 1024 * 1024, allowZero: true },
    ),
    sync: parseBoolSwitch(options.frameLogSync, env?.INFINITE_CODE_ACP_FRAME_LOG_SYNC, false),
  }
}

function previewFieldValue(value, maxChars) {
  let raw = ''
  if (typeof value === 'string') {
    raw = value
  } else if (Array.isArray(value)) {
    const texts = []
    for (const item of value) {
      const text = typeof item === 'string'
        ? item
        : (typeof item?.text === 'string'
          ? item.text
          : (typeof item?.content?.text === 'string' ? item.content.text : ''))
      if (text) texts.push(text)
      if (texts.join('\n').length >= maxChars * 2) break
    }
    raw = texts.length ? texts.join('\n') : (() => { try { return JSON.stringify(value) || '' } catch { return '' } })()
  } else if (value != null) {
    try { raw = JSON.stringify(value) || '' } catch { raw = '' }
  }
  const preview = Array.from(raw.slice(0, maxChars * 2)).slice(0, maxChars).join('')
  const serialized = typeof value === 'string' ? value : (() => { try { return JSON.stringify(value) || '' } catch { return '' } })()
  return {
    bytes: Buffer.byteLength(serialized, 'utf8'),
    ...(Array.isArray(value) ? { items: value.length } : {}),
    preview,
  }
}

/**
 * Summarize oversized ACP `tool_call_update` frames before writing to disk, never mutating the in-memory frame.
 * Preserves replay/classification metadata (`sessionUpdate`, `toolCallId`, `status`, `kind`, `title`, `locations`).
 * Pass `maxBytes <= 0` to disable summarization and keep raw frames verbatim.
 */
export function summarizeFrameForLog(frame, maxBytes = DEFAULT_TOOL_CALL_UPDATE_MAX_BYTES) {
  if (!maxBytes || maxBytes <= 0) return frame
  if (!frame || typeof frame !== 'object') return frame
  if (frame.method !== 'session/update') return frame
  const update = frame.params?.update
  if (!update || typeof update !== 'object' || update.sessionUpdate !== 'tool_call_update') return frame
  let rawUpdate = ''
  try { rawUpdate = JSON.stringify(update) || '' } catch { return frame }
  const origBytes = Buffer.byteLength(rawUpdate, 'utf8')
  if (origBytes <= maxBytes) return frame

  let metaField
  if (update._meta !== undefined) {
    try {
      const metaJson = JSON.stringify(update._meta) || ''
      const metaBytes = Buffer.byteLength(metaJson, 'utf8')
      metaField = metaBytes <= 512 ? update._meta : { summarized: true, bytes: metaBytes }
    } catch {
      metaField = { summarized: true }
    }
  }
  const summaryUpdate = {
    sessionUpdate: update.sessionUpdate,
    ...(update.toolCallId !== undefined ? { toolCallId: update.toolCallId } : {}),
    ...(update.status !== undefined ? { status: update.status } : {}),
    ...(update.kind !== undefined ? { kind: update.kind } : {}),
    ...(update.title !== undefined ? { title: Array.from(String(update.title).slice(0, 400)).slice(0, 200).join('') } : {}),
    ...(update.locations !== undefined
      ? { locations: Array.isArray(update.locations) ? update.locations.slice(0, 10) : update.locations }
      : {}),
    ...(metaField !== undefined ? { _meta: metaField } : {}),
    summarized: true,
    originalBytes: origBytes,
    ...(update.content !== undefined ? { contentSummary: previewFieldValue(update.content, 512) } : {}),
    ...(update.rawInput !== undefined ? { rawInputSummary: previewFieldValue(update.rawInput, 256) } : {}),
    ...(update.rawOutput !== undefined ? { rawOutputSummary: previewFieldValue(update.rawOutput, 512) } : {}),
  }
  return {
    ...frame,
    params: {
      ...frame.params,
      update: summaryUpdate,
    },
  }
}

/**
 * #612 Async buffered JSONL frame log writer with bounded memory backpressure, periodic flush, external-rotation
 * detection (safe alongside daily `logHygiene` renames), and on-write 50 MiB immediate rotation to `<path>.1`.
 */
export function createAsyncFrameLogWriter({
  path,
  rotateBytes = DEFAULT_FRAME_LOG_ROTATE_BYTES,
  flushMs = DEFAULT_FRAME_LOG_FLUSH_MS,
  flushBytes = DEFAULT_FRAME_LOG_FLUSH_BYTES,
  maxBufferBytes = DEFAULT_FRAME_LOG_MAX_BUFFER_BYTES,
  sync = false,
  log = null,
} = {}) {
  const pending = []
  let pendingBytes = 0
  let inflightBytes = 0
  let dropped = 0
  let droppedBytes = 0
  let stream = null
  let streamFileId = ''
  let writtenBytes = 0
  let rotations = 0
  let flushedBatches = 0
  let flushTimer = null
  let pumpPromise = null
  let closed = false
  let dirReady = false
  let warnedUnsafeLogDir = false

  const clearTimer = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  function warnUnsafeLogDir() {
    if (warnedUnsafeLogDir) return
    warnedUnsafeLogDir = true
    log?.warn?.('[acp] frame log rotation skipped: unsafe-log-directory', { dir: dirname(path) })
  }

  // Matches src/core/log-retention.mjs:88 — never rotate through a symlinked log directory.
  async function isSafeLogDirAsync() {
    const dirSt = await lstat(dirname(path)).catch(() => null)
    if (!dirSt || !dirSt.isDirectory()) {
      if (dirSt) warnUnsafeLogDir()
      return false
    }
    return true
  }

  function isSafeLogDirSync() {
    const dirSt = lstatSync(dirname(path), { throwIfNoEntry: false })
    if (!dirSt || !dirSt.isDirectory()) {
      if (dirSt) warnUnsafeLogDir()
      return false
    }
    return true
  }

  async function closeStream() {
    if (!stream) return
    const s = stream
    stream = null
    streamFileId = ''
    if (s.destroyed || s.writableEnded) return
    await new Promise(resolve => {
      let done = false
      const finish = () => { if (!done) { done = true; resolve() } }
      s.once('finish', finish)
      s.once('close', finish)
      s.once('error', finish)
      try { s.end() } catch { finish() }
    })
  }

  async function openStream() {
    if (!dirReady) {
      try { await mkdir(dirname(path), { recursive: true }) } catch {}
      dirReady = true
    }
    const s = createWriteStream(path, { flags: 'a', mode: 0o600 })
    const opened = await new Promise(resolve => {
      let done = false
      const finish = ok => { if (!done) { done = true; resolve(ok) } }
      s.once('open', fd => {
        try {
          const st = fstatSync(fd, { bigint: true })
          streamFileId = `${st.dev}:${st.ino}`
          writtenBytes = Number(st.size)
        } catch {
          streamFileId = ''
        }
        finish(true)
      })
      s.once('error', err => {
        if (stream === s) { stream = null; streamFileId = '' }
        log?.warn?.('[acp] frame log open failed', { error: String(err?.message || err) })
        finish(false)
      })
    })
    if (!opened) {
      try { s.destroy() } catch {}
      return false
    }
    s.on('error', err => {
      if (stream === s) { stream = null; streamFileId = '' }
      log?.warn?.('[acp] frame log write failed', { error: String(err?.message || err) })
    })
    stream = s
    return true
  }

  async function rotateNow() {
    if (!(await isSafeLogDirAsync())) return false
    await closeStream()
    try {
      const st = await lstat(path).catch(() => null)
      if (st?.isFile()) {
        await rename(path, `${path}.1`)
        rotations += 1
        writtenBytes = 0
        return true
      }
    } catch (err) {
      log?.warn?.('[acp] frame log rotate failed', { error: String(err?.message || err) })
    }
    return false
  }

  async function ensureFreshStream(nextBytes) {
    const st = await lstat(path, { bigint: true }).catch(() => null)
    if (stream) {
      if (!st || !st.isFile()) {
        await closeStream()
        writtenBytes = 0
      } else {
        const curId = `${st.dev}:${st.ino}`
        if (streamFileId && curId !== streamFileId) {
          await closeStream()
          // Another writer or logHygiene replaced the file: adopt the new file's real size, never the old counter.
          writtenBytes = Number(st.size)
        } else {
          writtenBytes = Math.max(writtenBytes, Number(st.size))
        }
      }
    } else {
      writtenBytes = st?.isFile() ? Number(st.size) : 0
    }
    if (rotateBytes > 0 && writtenBytes > 0 && writtenBytes + nextBytes > rotateBytes) {
      await rotateNow()
    }
    if (!stream) {
      return await openStream()
    }
    return true
  }

  async function writeChunk(chunk) {
    const s = stream
    if (!s || s.destroyed || s.writableEnded) return false
    return await new Promise(resolve => {
      let settled = false
      let wrote = false
      let drained = false
      let failed = false
      const maybeDone = () => {
        if (!settled && wrote && drained) {
          settled = true
          s.off('error', onAbort)
          s.off('close', onAbort)
          resolve(!failed)
        }
      }
      const onAbort = () => {
        failed = true
        if (!settled) {
          settled = true
          s.off('error', onAbort)
          s.off('close', onAbort)
          resolve(false)
        }
      }
      s.once('error', onAbort)
      s.once('close', onAbort)
      const ok = s.write(chunk, 'utf8', err => {
        if (err) failed = true
        wrote = true
        maybeDone()
      })
      if (ok) {
        drained = true
        maybeDone()
      } else {
        s.once('drain', () => {
          drained = true
          maybeDone()
        })
      }
    })
  }

  function takeBatch() {
    const maxBatch = Math.min(maxBufferBytes, Math.max(flushBytes, 256 * 1024))
    let batchBytes = 0
    let count = 0
    while (count < pending.length) {
      const next = pending[count]
      if (count > 0 && batchBytes + next.bytes > maxBatch) break
      if (count > 0 && rotateBytes > 0 && writtenBytes + batchBytes + next.bytes > rotateBytes) break
      batchBytes += next.bytes
      count += 1
    }
    const items = pending.splice(0, count)
    pendingBytes = Math.max(0, pendingBytes - batchBytes)
    return {
      text: items.length === 1 ? items[0].text : items.map(i => i.text).join(''),
      bytes: batchBytes,
    }
  }

  function ensurePump() {
    if (pumpPromise) return pumpPromise
    pumpPromise = (async () => {
      while (pending.length > 0) {
        const batch = takeBatch()
        if (!batch.bytes) continue
        inflightBytes += batch.bytes
        try {
          const ready = await ensureFreshStream(batch.bytes)
          if (!ready) continue
          const ok = await writeChunk(batch.text)
          if (ok) {
            writtenBytes += batch.bytes
            flushedBatches += 1
          }
        } catch (err) {
          log?.warn?.('[acp] frame log pump failed', { error: String(err?.message || err) })
        } finally {
          inflightBytes = Math.max(0, inflightBytes - batch.bytes)
        }
      }
    })().finally(() => {
      pumpPromise = null
      if (pending.length > 0 && !flushTimer && !closed) {
        flushTimer = setTimeout(() => { flushTimer = null; void ensurePump() }, flushMs)
        flushTimer.unref?.()
      }
    })
    return pumpPromise
  }

  function pushDroppedNoticeIfPending() {
    if (dropped <= 0) return
    const notice = JSON.stringify({
      dir: 'meta',
      at: new Date().toISOString(),
      frame: { dropped, droppedBytes, reason: 'buffer-limit' },
    }) + '\n'
    const noticeBytes = Buffer.byteLength(notice, 'utf8')
    if (!closed && pendingBytes + inflightBytes + noticeBytes > maxBufferBytes) return
    dropped = 0
    droppedBytes = 0
    pending.push({ text: notice, bytes: noticeBytes })
    pendingBytes += noticeBytes
  }

  function write(line) {
    if (closed || !path) return false
    const text = String(line)
    const bytes = Buffer.byteLength(text, 'utf8')
    if (sync) {
      try {
        if (!dirReady) { mkdirSync(dirname(path), { recursive: true }); dirReady = true }
        if (rotateBytes > 0 && isSafeLogDirSync()) {
          const st = lstatSync(path, { throwIfNoEntry: false })
          if (st?.isFile() && st.size > 0 && st.size + bytes > rotateBytes) {
            renameSync(path, `${path}.1`)
            rotations += 1
          }
        }
        appendFileSync(path, text, { mode: 0o600 })
        flushedBatches += 1
        return true
      } catch {
        return false
      }
    }
    if (pendingBytes + inflightBytes + bytes > maxBufferBytes) {
      dropped += 1
      droppedBytes += bytes
      clearTimer()
      void ensurePump()
      return false
    }
    pushDroppedNoticeIfPending()
    if (pendingBytes + inflightBytes + bytes > maxBufferBytes) {
      dropped += 1
      droppedBytes += bytes
      clearTimer()
      void ensurePump()
      return false
    }
    pending.push({ text, bytes })
    pendingBytes += bytes
    if (pendingBytes >= flushBytes) {
      clearTimer()
      void ensurePump()
    } else if (!flushTimer && !pumpPromise) {
      flushTimer = setTimeout(() => { flushTimer = null; void ensurePump() }, flushMs)
      flushTimer.unref?.()
    }
    return true
  }

  async function flush() {
    if (sync) return
    clearTimer()
    while (pending.length > 0 || pumpPromise) {
      await ensurePump()
    }
  }

  async function close() {
    if (closed) {
      await flush()
      await closeStream()
      return
    }
    closed = true
    activeFrameLogWriters.delete(writer)
    clearTimer()
    if (!sync) {
      pushDroppedNoticeIfPending()
      await flush()
      await closeStream()
    }
  }

  const writer = {
    write,
    flush,
    close,
    stats() {
      return {
        queuedBytes: pendingBytes + inflightBytes,
        writtenBytes,
        rotations,
        dropped,
        flushedBatches,
        closed,
        sync,
      }
    },
  }
  if (!sync && path) activeFrameLogWriters.add(writer)
  return writer
}

/** Flush all currently open async ACP frame log writers to disk (used by shutdown and deterministic tests). */
export async function flushAcpFrameLogs() {
  if (!activeFrameLogWriters.size) return
  await Promise.allSettled([...activeFrameLogWriters].map(w => w.flush()))
}

/** Number of currently open async ACP frame log writers registered globally (diagnostics / leak checks). */
export function activeAcpFrameLogCount() {
  return activeFrameLogWriters.size
}

/**
 * Matches upstream `claude-agent-acp` benign high-frequency stderr noise:
 * `Unexpected case: {"type":"system","subtype":"permission_check_status",...}`.
 */
export function isPermissionCheckStatusStderr(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed.startsWith(PERMISSION_CHECK_STDERR_PREFIX)) return false
  const payload = trimmed.slice(PERMISSION_CHECK_STDERR_PREFIX.length).trim()
  if (!payload.startsWith('{')) return false
  try {
    const parsed = JSON.parse(payload)
    return Boolean(parsed && typeof parsed === 'object' && parsed.type === 'system' && parsed.subtype === 'permission_check_status')
  } catch {
    return /"type"\s*:\s*"system"/.test(payload) && /"subtype"\s*:\s*"permission_check_status"/.test(payload)
  }
}

/**
 * @param {{
 *   command: string, args?: string[], cwd?: string, env?: Record<string,string>,
 *   log?: object, frameLog?: string|null,
 *   frameLogRotateBytes?: number, frameLogFlushMs?: number, frameLogFlushBytes?: number,
 *   frameLogMaxBufferBytes?: number, toolCallUpdateMaxBytes?: number, frameLogSync?: boolean,
 *   onNotification?: (method: string, params: any) => void,
 *   onRequest?: (method: string, params: any) => Promise<any>,
 *   onExit?: (err: Error) => void, inheritEnv?: boolean, redactPatterns?: Array<string|RegExp>,
 *   spawnAgent?: typeof spawnCli, keepDetached?: boolean,
 *   stderrThrottleMs?: number, now?: () => number,
 * }} opts
 */
export function createAcpClient({
  command,
  args = [],
  cwd,
  env,
  log = console,
  frameLog = null,
  frameLogRotateBytes,
  frameLogFlushMs,
  frameLogFlushBytes,
  frameLogMaxBufferBytes,
  toolCallUpdateMaxBytes,
  frameLogSync,
  onNotification = () => {},
  onRequest = async () => { throw new Error('unsupported client request') },
  onExit = () => {}, // G13: the adapter drops its session table and client on this
  onStderrActivity = () => {},
  inheritEnv = true, // false = the child gets `env` only (a manifest envAllowlist already picked from process.env)
  redactPatterns = [],
  spawnAgent = spawnCli, // tests hand in a child whose stdout they write themselves, chunk by chunk
  keepDetached = false, // #414 a forced stop spares descendants in a process group of their own (Hermes' shared gateway)
  stderrThrottleMs = DEFAULT_STDERR_THROTTLE_MS,
  now = Date.now,
} = {}) {
  let child = null
  let nextId = 1
  let closed = false
  const pending = new Map() // id -> { promise, resolve, reject, method, sessionId, timer }
  // After local cancellation cleanup retain only the request id and its stop acknowledgement.
  const lateReplies = new Map()
  const exitWaiters = []
  const compiledRedact = compileRedactPatterns(redactPatterns)
  const frameLogCfg = resolveFrameLogConfig({
    frameLogRotateBytes,
    frameLogFlushMs,
    frameLogFlushBytes,
    frameLogMaxBufferBytes,
    toolCallUpdateMaxBytes,
    frameLogSync,
  })
  const frameWriter = frameLog
    ? createAsyncFrameLogWriter({
        path: frameLog,
        rotateBytes: frameLogCfg.rotateBytes,
        flushMs: frameLogCfg.flushMs,
        flushBytes: frameLogCfg.flushBytes,
        maxBufferBytes: frameLogCfg.maxBufferBytes,
        sync: frameLogCfg.sync,
        log,
      })
    : null
  let frameWriterClosePromise = null
  const closeFrameWriterOnce = () => {
    if (!frameWriter) return Promise.resolve()
    frameWriterClosePromise ??= frameWriter.close().catch(() => {})
    return frameWriterClosePromise
  }

  // G17: session/new carries the per-session MCP URL (its path is the bridge token). Redact before the line
  // reaches disk; the agent still receives the real frame.
  const record = (dir, frame) => {
    if (!frameWriter) return
    try {
      const loggedFrame = summarizeFrameForLog(frame, frameLogCfg.toolCallUpdateMaxBytes)
      const line = redactText(JSON.stringify({ dir, at: new Date().toISOString(), frame: loggedFrame }), compiledRedact) + '\n'
      frameWriter.write(line)
    } catch {}
  }

  function write(frame) {
    if (!child || child.killed || closed) throw new Error('ACP process is not running')
    record('client->agent', frame)
    child.stdin.write(JSON.stringify(frame) + '\n')
  }

  // `onReply(frame)` runs synchronously when the response line is read, before any line after it is handled. The
  // promise settles only once the whole stdout chunk has been processed (#339).
  function request(method, params, { timeoutMs = 0, onReply = null } = {}) {
    const id = nextId++
    const frame = { jsonrpc: '2.0', id, method, params }
    const entry = { ...Promise.withResolvers(), method, sessionId: params?.sessionId, timer: null, onReply }
    pending.set(id, entry)
    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        settle(id, req => req.reject(Object.assign(new Error(`ACP ${method} timed out after ${timeoutMs} ms`), { code: 'ACP_TIMEOUT' })))
      }, timeoutMs)
      entry.timer.unref?.()
    }
    try { write(frame) } catch (err) { settle(id, req => req.reject(err)) }
    return entry.promise
  }

  function notify(method, params) {
    write({ jsonrpc: '2.0', method, params })
  }

  function settle(id, fn) {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    if (entry.timer) clearTimeout(entry.timer)
    fn(entry)
  }

  function handleLine(line) {
    if (!line.trim()) return
    let frame
    try { frame = JSON.parse(line) } catch { log.warn?.('[acp] unparsable line from agent', { head: redactText(line, compiledRedact).slice(0, 120) }); return }
    record('agent->client', frame)
    // Response to one of our requests
    if (frame.id !== undefined && frame.method === undefined) {
      const acknowledge = lateReplies.get(frame.id)
      if (acknowledge && (Object.hasOwn(frame, 'result') || Number.isInteger(frame.error?.code))) {
        lateReplies.delete(frame.id)
        acknowledge(frame) // the caller decides whether this answer ends the turn (#130 round 8)
        return
      }
      pending.get(frame.id)?.onReply?.(frame)
      settle(frame.id, entry => frame.error ? entry.reject(Object.assign(new Error(String(frame.error.message || 'ACP error')), { code: frame.error.code, data: frame.error.data })) : entry.resolve(frame.result))
      return
    }
    // Notification from the agent
    if (frame.id === undefined && frame.method) {
      try { onNotification(frame.method, frame.params || {}) } catch (err) { log.warn?.('[acp] notification handler failed', { method: frame.method, error: String(err?.message || err) }) }
      return
    }
    // Request from the agent (e.g. session/request_permission) — must always answer, or the prompt hangs
    if (frame.id !== undefined && frame.method) {
      // Entered here, in wire order: what the handler decides from (is a stopped turn still running?) must not be changed
      // first by a later frame of the same chunk (#339). Only the answer is asynchronous.
      let answer
      try { answer = Promise.resolve(onRequest(frame.method, frame.params || {})) } catch (err) { answer = Promise.reject(err) }
      answer
        .then(result => write({ jsonrpc: '2.0', id: frame.id, result: result === undefined ? null : result }))
        .catch(err => write({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: String(err?.message || err).slice(0, 300) } }))
        // #48: write() throws once the agent is gone; that must not become an unhandledRejection.
        .catch(err => log.warn?.('[acp] could not answer agent request', { method: frame.method, error: String(err?.message || err) }))
    }
  }

  async function start() {
    if (child) return
    closed = false
    const proc = spawnAgent(command, args, { cwd, env: inheritEnv ? { ...process.env, ...env } : { ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    child = proc
    let processExited = false
    let stdoutEnded = Boolean(child.stdout?.destroyed || child.stdout?.readableEnded)
    const maybeCloseFrameWriter = () => {
      if (processExited && stdoutEnded) void closeFrameWriterOnce()
    }
    const rl = createInterface({ input: child.stdout })
    rl.on('line', handleLine)
    rl.on('close', () => {
      stdoutEnded = true
      maybeCloseFrameWriter()
    })
    // A write racing the child's death fails with EPIPE on stdin; unhandled, that 'error' would kill the kernel.
    child.stdin.on('error', err => log.warn?.('[acp] agent stdin closed', { error: String(err?.message || err) }))
    const throttleWindowMs = Number.isFinite(Number(stderrThrottleMs)) && Number(stderrThrottleMs) > 0
      ? Math.floor(Number(stderrThrottleMs))
      : 0
    let stderrTail = ''
    let lastPermissionCheckAt = -Infinity
    let suppressedPermissionCheck = 0
    let lastSuppressedPermissionCheckText = ''

    // G17/G27: harness stderr can echo its MCP config; redact before it reaches the kernel log.
    const emitNormalStderr = lines => {
      const text = lines.join('\n').trim()
      if (!text) return
      try { onStderrActivity(Buffer.byteLength(text)) } catch {}
      log.warn?.('[acp] agent stderr', { text: redactText(text, compiledRedact).slice(0, 400) })
    }
    const handlePermissionCheckStderr = line => {
      const text = redactText(line, compiledRedact).slice(0, 400)
      if (throttleWindowMs <= 0) {
        log.warn?.('[acp] agent stderr', { text })
        return
      }
      const ts = now()
      if (ts - lastPermissionCheckAt >= throttleWindowMs) {
        const suppressed = suppressedPermissionCheck
        suppressedPermissionCheck = 0
        lastSuppressedPermissionCheckText = ''
        lastPermissionCheckAt = ts
        log.warn?.('[acp] agent stderr', {
          kind: 'permission_check_status',
          throttled: true,
          ...(suppressed > 0 ? { suppressed } : {}),
          text,
        })
      } else {
        suppressedPermissionCheck += 1
        lastSuppressedPermissionCheckText = text
      }
    }
    const processStderrLines = lines => {
      let batch = []
      for (const rawLine of lines) {
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        if (isPermissionCheckStatusStderr(trimmed)) {
          if (batch.length) { emitNormalStderr(batch); batch = [] }
          handlePermissionCheckStderr(trimmed)
        } else {
          batch.push(rawLine)
        }
      }
      if (batch.length) emitNormalStderr(batch)
    }
    const mightBeSplitPermissionCheck = tail => {
      const trimmed = tail.trimStart()
      if (!trimmed || tail.length > STDERR_TAIL_MAX_CHARS) return false
      return PERMISSION_CHECK_STDERR_PREFIX.startsWith(trimmed) || trimmed.startsWith(PERMISSION_CHECK_STDERR_PREFIX)
    }
    const flushStderr = () => {
      if (stderrTail) {
        const tail = stderrTail
        stderrTail = ''
        processStderrLines([tail])
      }
      if (suppressedPermissionCheck > 0) {
        const suppressed = suppressedPermissionCheck
        const text = lastSuppressedPermissionCheckText
        suppressedPermissionCheck = 0
        lastSuppressedPermissionCheckText = ''
        log.warn?.('[acp] agent stderr', {
          kind: 'permission_check_status',
          throttled: true,
          suppressed,
          text,
        })
      }
    }
    child.stderr.on('data', chunk => {
      const combined = stderrTail + String(chunk)
      const parts = combined.split(/\r?\n/)
      const tail = parts.pop() ?? ''
      if (parts.length) processStderrLines(parts)
      if (mightBeSplitPermissionCheck(tail)) {
        stderrTail = tail
      } else {
        stderrTail = ''
        if (tail.trim()) processStderrLines([tail])
      }
    })
    child.stderr.on('end', flushStderr)
    child.on('exit', (code, signal) => {
      flushStderr()
      processExited = true
      if (frameWriter) {
        if (stdoutEnded) void closeFrameWriterOnce()
        else void frameWriter.flush()
      }
      closed = true
      lateReplies.clear()
      const err = Object.assign(new Error(`ACP process exited (code=${code} signal=${signal})`), { code: 'ACP_EXIT', exitCode: code, signal })
      for (const [id, entry] of pending) {
        pending.delete(id)
        if (entry.timer) clearTimeout(entry.timer)
        entry.reject(err)
      }
      for (const fn of exitWaiters.splice(0)) fn(err)
      try { onExit(err) } catch (e) { log.warn?.('[acp] exit handler failed', { error: String(e?.message || e) }) }
    })
    child.on('close', () => {
      processExited = true
      stdoutEnded = true
      maybeCloseFrameWriter()
    })
    child.on('error', err => log.error?.('[acp] spawn failed', { error: String(err?.message || err) }))
    await new Promise((ok, fail) => {
      const onSpawn = () => { proc.off('error', onErr); ok() }
      const onErr = err => {
        proc.off('spawn', onSpawn)
        try { rl.close() } catch {}
        if (child === proc) child = null
        closed = true
        void closeFrameWriterOnce()
        fail(err)
      }
      proc.once('spawn', onSpawn)
      proc.once('error', onErr)
    })
  }

  // `capabilities` adds client capabilities beyond the fixed fs/terminal refusal. #132: a harness whose agent asks
  // the user through ACP elicitation (Hermes clarify, acp_adapter/elicitation.py) declares `elicitation: { form: {} }`
  // so the question arrives as `elicitation/create`, which the adapter declines explicitly, instead of a permission
  // card whose first allow option would be the first answer.
  async function initialize(clientInfo = { name: 'infinite-code-kernel', version: VERSION }, { timeoutMs = 60000, capabilities = null } = {}) {
    const result = await request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { ...(capabilities || {}), fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo,
    }, { timeoutMs })
    return result || {}
  }

  async function dispose({ timeoutMs = 10000 } = {}) {
    if (!child) {
      await closeFrameWriterOnce()
      return true
    }
    const proc = child
    child = null
    const graceMs = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000
    const isAlive = () => proc.exitCode === null && proc.signalCode === null
    const exited = new Promise(ok => {
      if (!isAlive()) return ok()
      proc.once('exit', () => ok())
      exitWaiters.push(() => ok())
    })
    // Close stdin first so the agent finishes pending session/rollout writes and exits on its own.
    try { proc.stdin.end() } catch {}
    const wait = ms => {
      let timer
      const timed = new Promise(ok => { timer = setTimeout(() => ok(false), ms); timer.unref?.() })
      return Promise.race([exited.then(() => true), timed]).finally(() => clearTimeout(timer))
    }
    const stdinGraceMs = Math.max(1, Math.floor(graceMs * 0.7))
    const termGraceMs = Math.max(1, graceMs - stdinGraceMs)
    // Did not exit on stdin EOF within grace: escalate to SIGTERM, then SIGKILL. #414: `proc` may be no more than a
    // wrapper (`npm exec`, `sh -c`) around the real engine, so everything below it goes with it.
    if (isAlive() && !(await wait(stdinGraceMs)) && isAlive()) {
      const left = await terminateTree(proc, { graceMs: termGraceMs, keepDetached })
      if (left.length) log.warn?.('[acp] processes of the agent outlived SIGKILL', { pid: proc.pid, left: left.map(p => p.pid) })
    }
    await closeFrameWriterOnce()
    return !isAlive()
  }

  return {
    start,
    initialize,
    request,
    notify,
    flushFrameLog: () => (frameWriter ? frameWriter.flush() : Promise.resolve()),
    frameLogStats: () => (frameWriter ? frameWriter.stats() : null),
    // Cancellation has its own deadline. Keep the original RPC pending for its real response.
    disarmPromptTimeout(request) {
      for (const entry of pending.values()) {
        if (entry.method !== 'session/prompt' || entry.promise !== request) continue
        clearTimeout(entry.timer)
        entry.timer = null
        return
      }
    },
    // The shared process may remain healthy even if one cancelled prompt never replies.
    abandonPrompt(sessionId, onReply) {
      for (const [id, entry] of pending) {
        if (entry.method === 'session/prompt' && entry.sessionId === sessionId) {
          if (onReply) lateReplies.set(id, onReply)
          settle(id, req => req.reject(new Error('ACP prompt abandoned after cancellation')))
        }
      }
    },
    dispose,
    /** #414 What runs below the agent process now ({ pid, start, … }); null when that cannot be told. */
    async descendants(options) { return isOwnChild(child) && !closed ? listDescendants(child.pid, options) : null },
    get ownPid() { return isOwnChild(child) && !closed ? child.pid : null },
    get pid() { return child?.pid || null },
    get running() { return Boolean(child) && !closed },
  }
}
