// #48: one place that owns "an async failure nobody awaited".
//
// - guardAsync(): call a function whose result may be a Promise and must never be dropped (event
//   forwarders, fire-and-forget pumps). A sync throw or a rejection is logged at ERROR level with the
//   full stack and recorded in the fault log; the caller's process keeps running.
// - createFaultLog(): bounded in-memory ring (+ optional JSONL file) of those failures, surfaced by
//   the get-diagnostics RPC as `runtimeFaults` so nothing is swallowed silently.
// - installProcessFaultHandlers(): last-resort process.on('unhandledRejection' | 'uncaughtException').
//   Policy: an unhandled rejection is logged + recorded + the kernel keeps serving (a rejection is
//   confined to its own promise chain, while exiting would drop every running build/review session);
//   an uncaught exception is logged + recorded and then the process exits non-zero via `onFatal`,
//   because after a synchronous throw escapes to the event loop Node's state is undefined.
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs'
import { dirname } from 'node:path'
import { redactText } from './redact.mjs'

const MAX_STACK_CHARS = 8000

function describeError(err) {
  if (err instanceof Error) {
    return {
      name: err.name || 'Error',
      message: redactText(String(err.message || '')),
      stack: redactText(String(err.stack || `${err.name}: ${err.message}`)).slice(0, MAX_STACK_CHARS),
    }
  }
  let text
  try { text = typeof err === 'string' ? err : JSON.stringify(err) } catch { text = String(err) }
  return { name: typeof err, message: redactText(String(text ?? '')), stack: '(non-Error rejection value; no stack)' }
}

/**
 * @param {{ limit?: number, file?: string | null, clock?: () => number }} [opts]
 */
export function createFaultLog({ limit = 50, file = null, clock = () => Date.now() } = {}) {
  const recent = []
  const bySource = {}
  let total = 0
  let fileError = ''
  return {
    file,
    record(source, err, context = {}) {
      const entry = { at: clock(), source: String(source || 'unknown'), ...describeError(err), context }
      total += 1
      bySource[entry.source] = (bySource[entry.source] || 0) + 1
      recent.unshift(entry)
      if (recent.length > limit) recent.length = limit
      if (file) {
        try {
          mkdirSync(dirname(file), { recursive: true })
          appendFileSync(file, JSON.stringify({ ...entry, at: new Date(entry.at).toISOString() }) + '\n')
        } catch (e) {
          fileError = String(e?.message || e)
        }
      }
      return entry
    },
    snapshot() {
      return {
        total,
        bySource: { ...bySource },
        lastAt: recent[0]?.at || 0,
        recent: recent.map(e => ({ ...e, context: { ...e.context } })),
        file,
        fileError,
      }
    },
  }
}

// Quoted text may be a piece of the input, a long run with digits may be a key. The full entry stays in the fault log.
function publicMessage(message) {
  const line = String(message ?? '').trim().split('\n')[0].slice(0, 1000)
    .replace(/(?<!\w)(["'`]).*?(?:\1|$)/g, '$1…$1')
    .replace(/(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{16,}/g, '…')
  return line.length > 200 ? line.slice(0, 200) + '…' : line
}

/** #360 The newest process-level fault among `entries` (newest first), short enough for the shutdown record. */
export function processFaultSummary(entries) {
  const entry = entries.find(e => e?.source === 'uncaughtException' || e?.source === 'unhandledRejection')
  return entry
    ? { source: entry.source, at: new Date(entry.at).getTime(), name: String(entry.name).slice(0, 60), message: publicMessage(entry.message) }
    : null
}

/** #360 Entries appended to the fault log file since `since` (ms), newest first. Reads the last 256 KB at most. */
export function readRecentFaults(file, since) {
  let fd
  try {
    fd = openSync(file, 'r')
    const { size } = fstatSync(fd)
    const tail = Buffer.alloc(Math.min(size, 256 * 1024))
    readSync(fd, tail, 0, tail.length, size - tail.length)
    return tail.toString('utf8').split('\n').flatMap(line => {
      try { return [JSON.parse(line)] } catch { return [] } // the cut first line, the empty last one
    }).filter(entry => Date.parse(entry?.at) >= since).reverse()
  } catch {
    return [] // no fault was ever logged
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function report({ log, faults, source, err, context, message }) {
  const info = describeError(err)
  try { faults?.record?.(source, err, context) } catch {}
  try {
    log?.error?.(message || `[faults] ${source} failed`, { ...context, error: info.message, stack: info.stack })
  } catch {}
}

/**
 * Run `fn` and make sure neither a sync throw nor an async rejection escapes unobserved.
 * Returns the (caught) promise when `fn` returned one, so callers that can wait still may.
 */
export function guardAsync(fn, { log, faults, source = 'async', context = {}, message } = {}) {
  let result
  try {
    result = fn()
  } catch (err) {
    report({ log, faults, source, err, context, message })
    return undefined
  }
  if (result && typeof result.then === 'function') {
    return Promise.resolve(result).catch(err => {
      report({ log, faults, source, err, context, message })
      return undefined
    })
  }
  return result
}

/**
 * Wrap an async node:http request handler: a rejection is logged with its stack and answered with a bare 500,
 * instead of escaping as an unhandledRejection (#48).
 */
export function guardRequestHandler(handler, { log, label = '[http]' } = {}) {
  return (req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(err => {
        const info = describeError(err)
        try {
          log?.error?.(`${label} request handler failed`, {
            url: redactText(String(req?.url || '')).slice(0, 200),
            error: info.message,
            stack: info.stack,
          })
        } catch {}
        try {
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: 'internal error' }))
          } else {
            res.end()
          }
        } catch {}
      })
  }
}

/**
 * Install the process-level last-resort handlers. Returns an uninstall function (used by tests).
 * @param {{ proc?: NodeJS.Process, log: any, faults: any, onFatal?: (err: unknown) => void }} opts
 */
export function installProcessFaultHandlers({ proc = process, log, faults, onFatal = () => proc.exit(1) }) {
  const onRejection = reason => {
    report({
      log, faults, source: 'unhandledRejection', err: reason, context: {},
      message: '[workbench] UNHANDLED PROMISE REJECTION (defect: some async result was dropped; kernel keeps running, see get-diagnostics runtimeFaults)',
    })
  }
  let fatal = false
  const onException = (err, origin) => {
    report({
      log, faults, source: 'uncaughtException', err, context: { origin: String(origin || '') },
      message: '[workbench] UNCAUGHT EXCEPTION (defect; process state is undefined, exiting so launchd restarts a clean kernel)',
    })
    if (fatal) return
    fatal = true
    try { onFatal(err) } catch { proc.exit(1) }
  }
  proc.on('unhandledRejection', onRejection)
  proc.on('uncaughtException', onException)
  return () => {
    proc.off('unhandledRejection', onRejection)
    proc.off('uncaughtException', onException)
  }
}
