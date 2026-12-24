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
//   {"type":"fail","file":<abs path>,"name":<test name>}
//     for a failed test that has no failed subtest of its own (#367, what the runner lists at the end of a run).
// A file that dies before reporting (syntax error, process.exit) still gets its "file" line with passed=false.
import { isAbsolute, normalize, sep } from 'node:path'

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
    return {
      type: 'file',
      file: data.file,
      name: data.name,
      durationMs: Number(data.details?.duration_ms) || 0,
      passed: data.details?.passed === true,
    }
  }
  if ((event.type === 'test:pass' || event.type === 'test:fail') && Number.isInteger(data.testNumber) && isFileWrapper(data)) {
    return { type: 'wrapper', file: data.file, passed: event.type === 'test:pass' }
  }
  if (event.type === 'test:fail' && data.file && data.todo === undefined && data.skip === undefined
    && data.details?.error?.failureType !== 'subtestsFailed') {
    return { type: 'fail', file: data.file, name: String(data.name || '') }
  }
  if (event.type === 'test:summary') {
    const base = { counts: { ...(data.counts || {}) }, durationMs: Number(data.duration_ms) || 0, success: data.success === true }
    return typeof data.file === 'string' && data.file ? { type: 'summary', file: data.file, ...base } : { type: 'total', ...base }
  }
  return null
}

export default async function * profileReporter(source) {
  for await (const event of source) {
    const line = profileLine(event)
    if (line) yield `${JSON.stringify(line)}\n`
  }
}
