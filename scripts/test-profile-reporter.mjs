// #317 node --test reporter used by `npm run test:profile` (scripts/test-profile.mjs).
//
// Emits one JSON line per file-level fact, nothing per test case:
//   {"type":"file","file":<abs path>,"name":<path as passed>,"durationMs":<wall ms of the file's subprocess>,"passed":bool}
//     from the runner's file wrapper `test:complete` (nesting 0, line 1 / column 1, name = the path that was passed);
//   {"type":"summary","file":<abs path>,"counts":{tests,passed,failed,skipped,todo,cancelled,...},"durationMs","success"}
//     from the per-file `test:summary` a process-isolated file reports when its run ends;
//   {"type":"total","counts":{...},"durationMs","success"}
//     from the final `test:summary` without `file` (the whole run).
//   {"type":"wrapper","file":<abs path>,"passed":bool}
//     when Node also counts the file itself as a numbered test (empty selection or process-level failure).
//   {"type":"fail","file":<abs path>,"name":<test name>,"line","column","message","frames":["<abs path>:<line>:<column>",...]}
//     for a failed test that has no failed subtest of its own (#367, what the runner lists at the end of a run). The
//     position is where the test was registered, the frames are those of the thrown error, innermost first (#391).
//   {"type":"stderr","file":<abs path>,"text":<last output>}
//     at the end, for a failed file without a failed test: all that says why its process ended (#391).
// A file that dies before reporting (syntax error, process.exit) still gets its "file" line with passed=false, then also
// with the exitCode or signal of its process. It never gets a "summary" line.
import { realpathSync } from 'node:fs'
import { isAbsolute, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'

const FRAME = /(?:^|[\s(])(file:\/\/.+?|\/.+?|[A-Za-z]:\\.+?):(\d+):(\d+)\)?$/
// Of an error message or the stderr of a file. The runner prints far less.
const TEXT_KEPT = 2000

/** Positions in the stack of an error, innermost first. Node's own frames have no path and drop out. */
function framesOf(stack) {
  return String(stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).flatMap(line => {
    const [, path, row, column] = FRAME.exec(line.trim()) ?? []
    if (!path || path.includes('/node_modules/')) return []
    try { return [`${path.startsWith('file:') ? fileURLToPath(path) : path}:${row}:${column}`] } catch { return [] }
  })
}

/** What a failed test threw. Node wraps it, with the original as the cause. */
function thrownBy(error) {
  const thrown = error?.cause ?? error
  const message = typeof thrown?.message === 'string' ? thrown.message || thrown.name || 'Error' : typeof thrown === 'string' ? thrown : inspect(thrown)
  return { message: message.slice(0, TEXT_KEPT), frames: framesOf(thrown?.stack) }
}

function isFileWrapper(data) {
  if (!data || data.nesting !== 0 || data.line !== 1 || data.column !== 1) return false
  const file = typeof data.file === 'string' ? data.file : ''
  const name = typeof data.name === 'string' ? data.name : ''
  if (!file || !name) return false
  if (isAbsolute(name)) return normalize(name) === normalize(file)
  return normalize(file).endsWith(`${sep}${normalize(name)}`)
}

export function profileLine(event) {
  const data = event?.data
  if (!data) return null
  if (event.type === 'test:complete' && isFileWrapper(data)) {
    const passed = data.details?.passed === true
    const { exitCode, signal, message } = data.details?.error ?? {}
    return {
      type: 'file',
      file: data.file,
      name: data.name,
      durationMs: Number(data.details?.duration_ms) || 0,
      passed,
      ...(passed ? {} : { exitCode, signal, message }),
    }
  }
  if ((event.type === 'test:pass' || event.type === 'test:fail') && Number.isInteger(data.testNumber) && isFileWrapper(data)) {
    return { type: 'wrapper', file: data.file, passed: event.type === 'test:pass' }
  }
  if (event.type === 'test:fail' && data.file && data.todo === undefined && data.skip === undefined
    && data.details?.error?.failureType !== 'subtestsFailed') {
    return {
      type: 'fail', file: data.file, name: String(data.name || ''), line: data.line, column: data.column, ...thrownBy(data.details?.error),
    }
  }
  if (event.type === 'test:summary') {
    const base = { counts: { ...(data.counts || {}) }, durationMs: Number(data.duration_ms) || 0, success: data.success === true }
    return typeof data.file === 'string' && data.file ? { type: 'summary', file: data.file, ...base } : { type: 'total', ...base }
  }
  return null
}

/** One key per file, however an event spells it: as it was passed, maybe through a link, or by its real path (#395). */
const keyOf = file => {
  try { return realpathSync.native(file) } catch { return resolve(file) }
}

export default async function * profileReporter(source) {
  const stderr = new Map()
  const broken = new Map() // to the path in the line of the file: the reader matches the two lines by it
  const explained = new Set()
  for await (const event of source) {
    // Under the path as it was passed, and possibly after the result of the file.
    if (event.type === 'test:stderr' && event.data?.file) {
      const file = keyOf(event.data.file)
      stderr.set(file, ((stderr.get(file) ?? '') + event.data.message).slice(-TEXT_KEPT))
    }
    const line = profileLine(event)
    if (!line) continue
    if (line.type === 'file' && !line.passed) broken.set(keyOf(line.file), line.file)
    if (line.type === 'summary' && line.counts.failed + line.counts.cancelled > 0) explained.add(keyOf(line.file))
    yield `${JSON.stringify(line)}\n`
  }
  for (const [key, file] of broken) {
    if (!explained.has(key) && stderr.has(key)) yield `${JSON.stringify({ type: 'stderr', file, text: stderr.get(key) })}\n`
  }
}
