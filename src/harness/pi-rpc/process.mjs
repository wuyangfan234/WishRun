// One `pi --mode rpc` child process: strict JSONL framing, command/response correlation, bounded shutdown.
//
// Wire facts, read from @earendil-works/pi-coding-agent 1.4.0 (docs/rpc.md, dist/modes/rpc/{rpc-mode,jsonl}.js):
//   • one JSON object per LF-terminated line in both directions. U+2028/2029 may appear inside strings, so
//     node:readline must not be used; ../stream-json/lines.mjs splits on LF bytes only;
//   • command  {id, type, ...}  →  {id, type:"response", command, success:true, data?} | {…, success:false, error}.
//     Responses are matched by id, not by order; an unparsable command is answered with command:"parse" and no id;
//   • every other frame is an event or an extension_ui_request and goes to onFrame, in wire order;
//   • stdout carries the protocol only, stderr is diagnostics;
//   • stdin EOF ends Pi in order. On SIGTERM it first kills the shell commands it started. Those run in process groups
//     of their own, so a bare SIGKILL of Pi would leave them behind: terminate() collects the descendants first.
import { execFile } from 'node:child_process'
import { killTree, spawnCli } from '../cli-process.mjs'
import { createJsonLineReader } from '../stream-json/lines.mjs'
import { redactText } from '../../shared/redact.mjs'

/** agent_end and tool results repeat whole messages, images included. */
export const PI_MAX_LINE_BYTES = 32 * 1024 * 1024
const STDERR_TAIL = 4000
const EXIT_FLUSH_MS = 500 // after `exit`: a grandchild may hold stdout open, so `close` might never come
const KILL_WAIT_MS = 2000
const POSIX = process.platform !== 'win32'

export const clip = (s, n) => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** Pi did not answer a command in time. */
export const timeoutError = message => Object.assign(new Error(message), { code: 'HARNESS_RPC_TIMEOUT' })
/** The Pi process ended while something was waiting for it. Wrapper code: the classifier reads Pi's stderr first. */
export const exitError = (message, extra = {}) => Object.assign(new Error(message), { code: 'HARNESS_RPC_EXIT', ...extra })
/** Pi answered with an error, or a turn ended in one. Wrapper code: the classifier reads Pi's own text first. */
export const rpcError = (message, extra = {}) => Object.assign(new Error(message), { code: 'HARNESS_RPC_ERROR', ...extra })

/** Every live descendant of `pid` (POSIX), read before the parent is killed and the links are lost. */
function descendants(pid) {
  if (!POSIX || !pid) return Promise.resolve([])
  return new Promise(resolve => {
    execFile('ps', ['-A', '-o', 'pid=,ppid='], { timeout: KILL_WAIT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) { resolve([]); return }
      const children = new Map()
      for (const line of stdout.split('\n')) {
        const [child, parent] = line.trim().split(/\s+/).map(Number)
        if (child && parent) children.set(parent, [...(children.get(parent) || []), child])
      }
      const found = []
      const queue = [pid]
      while (queue.length) for (const child of children.get(queue.shift()) || []) { found.push(child); queue.push(child) }
      resolve(found)
    })
  })
}

/**
 * @param {{
 *   id: string, command: string, args: string[], cwd?: string, env: Record<string,string>, log?: object,
 *   redact?: RegExp[], record?: (dir: string, frame: object) => void, maxLineBytes?: number, spawnImpl?: typeof spawnCli,
 *   onFrame: (frame: object) => void, onExit?: (err: Error) => void,
 * }} o
 */
export function createPiRpcProcess({
  id, command, args, cwd, env, log = console, redact = [], record = () => {}, maxLineBytes = PI_MAX_LINE_BYTES,
  spawnImpl = spawnCli, onFrame, onExit = () => {},
}) {
  const pending = new Map() // command id -> { type, resolve, reject, timer }
  const exited = Promise.withResolvers()
  let seq = 0
  let stderr = ''
  let ended = null // the error every later request is refused with
  let flushTimer = null
  let terminating = null

  const child = spawnImpl(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: POSIX })

  function finish(err) {
    if (ended) return
    clearTimeout(flushTimer)
    reader.end() // a last line without its newline still counts, before anything is rejected
    ended = err
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(err) }
    pending.clear()
    child.stdout?.destroy()
    child.stderr?.destroy()
    record('exit', { message: err.message })
    onExit(err)
    exited.resolve(true)
  }

  function onExitCode(exitCode, signal) {
    const tail = redactText(stderr.trim(), redact)
    finish(exitError(`${id}: Pi exited (code=${exitCode} signal=${signal})${tail ? `: ${clip(tail, 600)}` : ''}`, { exitCode, signal, stderr: tail }))
  }

  const reader = createJsonLineReader({
    maxLineBytes,
    onEvent(frame) {
      record('agent->client', frame)
      if (frame.type !== 'response') { onFrame(frame); return }
      const entry = pending.get(frame.id)
      if (!entry) {
        if (frame.success === false) log.warn?.('[pi-rpc] unmatched error response', { harness: id, command: frame.command, error: clip(redactText(String(frame.error || ''), redact), 300) })
        return
      }
      pending.delete(frame.id)
      clearTimeout(entry.timer)
      if (frame.success === true) entry.resolve(frame.data)
      else entry.reject(rpcError(`${id}: Pi refused ${entry.type}: ${clip(redactText(String(frame.error || 'no reason given'), redact), 1000)}`))
    },
    onText(line) { log.warn?.('[pi-rpc] non-protocol line on stdout', { harness: id, text: clip(redactText(line, redact), 300) }) },
    onOversize(bytes) { log.warn?.(`[pi-rpc] ${id}: dropped one stdout line of ${bytes} bytes (> ${maxLineBytes})`) },
  })

  child.stdout.on('data', chunk => reader.push(chunk))
  child.stderr.on('data', chunk => {
    stderr = (stderr + String(chunk)).slice(-STDERR_TAIL)
    const text = String(chunk).trim()
    if (text) log.warn?.('[pi-rpc] agent stderr', { harness: id, text: clip(redactText(text, redact), 400) })
  })
  // A write racing Pi's exit fails with EPIPE; unhandled, that 'error' would take the kernel down.
  child.stdin.on('error', err => log.warn?.('[pi-rpc] agent stdin closed', { harness: id, error: String(err?.message || err) }))
  child.once('error', err => { if (child.pid === undefined) finish(err) }) // never started (ENOENT …): keep the errno
  child.once('exit', (code, signal) => { flushTimer = setTimeout(() => onExitCode(code, signal), EXIT_FLUSH_MS) })
  child.once('close', (code, signal) => onExitCode(code, signal))

  function send(frame) {
    if (ended) throw ended
    record('client->agent', frame)
    child.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  /** Send one command; resolves to response.data. Without timeoutMs it waits until Pi answers or exits. */
  function request(frame, { timeoutMs = 0 } = {}) {
    if (ended) return Promise.reject(ended)
    const requestId = `ic-${++seq}`
    const entry = { ...Promise.withResolvers(), type: frame.type, timer: null }
    pending.set(requestId, entry)
    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        pending.delete(requestId)
        entry.reject(timeoutError(`${id}: Pi did not answer ${frame.type} within ${timeoutMs} ms`))
      }, timeoutMs)
    }
    try { send({ id: requestId, ...frame }) } catch (err) { pending.delete(requestId); clearTimeout(entry.timer); entry.reject(err) }
    return entry.promise
  }

  function waitExit(ms) {
    let timer
    const late = new Promise(resolve => { timer = setTimeout(() => resolve(false), ms) })
    return Promise.race([exited.promise, late]).finally(() => clearTimeout(timer))
  }

  /** SIGTERM, then after graceMs SIGKILL for Pi and everything it started. Resolves to whether the process is gone. */
  function terminate(graceMs) {
    terminating ??= (async () => {
      if (ended) return true
      killTree(child, 'SIGTERM')
      if (await waitExit(graceMs)) return true
      const left = await descendants(child.pid)
      if (ended) return true
      log.warn?.(`[pi-rpc] ${id}: pid ${child.pid} ignored SIGTERM for ${graceMs} ms; killing it`, { descendants: left.length })
      killTree(child, 'SIGKILL')
      for (const pid of left) { try { process.kill(pid, 'SIGKILL') } catch {} }
      return waitExit(KILL_WAIT_MS)
    })()
    return terminating
  }

  /** Close stdin and let Pi leave in order; terminate() takes over when most of graceMs is gone. */
  async function close(graceMs) {
    if (ended) return true
    try { child.stdin.end() } catch {}
    const orderly = Math.max(1, Math.floor(graceMs * 0.7))
    return (await waitExit(orderly)) || terminate(Math.max(1, graceMs - orderly))
  }

  return {
    request, send, close, terminate, exited: exited.promise,
    get pid() { return child.pid ?? null },
    get ended() { return ended },
  }
}
