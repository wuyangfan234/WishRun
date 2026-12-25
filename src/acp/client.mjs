// Minimal ACP (Agent Client Protocol) client: JSON-RPC 2.0 over stdio, one frame per line.
//
// Why hand-rolled: Hermes' initialize does NOT advertise `mcpCapabilities.http`, yet it accepts HTTP MCP servers.
// A spec-strict client (including the official SDK) would refuse to send them. We also want the raw frames on
// disk for evidence. See docs/archive/02-kernel-minimal.md §1.
import { spawnCli } from '../harness/cli-process.mjs'
import { isOwnChild, listDescendants, terminateTree } from '../harness/process-tree.mjs'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { compileRedactPatterns, redactText } from '../shared/redact.mjs'
import { VERSION } from '../shared/version.mjs'

export const ACP_PROTOCOL_VERSION = 1

/**
 * @param {{
 *   command: string, args?: string[], cwd?: string, env?: Record<string,string>,
 *   log?: object, frameLog?: string|null,
 *   onNotification?: (method: string, params: any) => void,
 *   onRequest?: (method: string, params: any) => Promise<any>,
 *   onExit?: (err: Error) => void, inheritEnv?: boolean, redactPatterns?: Array<string|RegExp>,
 *   spawnAgent?: typeof spawnCli, keepDetached?: boolean,
 * }} opts
 */
export function createAcpClient({
  command,
  args = [],
  cwd,
  env,
  log = console,
  frameLog = null,
  onNotification = () => {},
  onRequest = async () => { throw new Error('unsupported client request') },
  onExit = () => {}, // G13: the adapter drops its session table and client on this
  inheritEnv = true, // false = the child gets `env` only (a manifest envAllowlist already picked from process.env)
  redactPatterns = [],
  spawnAgent = spawnCli, // tests hand in a child whose stdout they write themselves, chunk by chunk
  keepDetached = false, // #414 a forced stop spares descendants in a process group of their own (Hermes' shared gateway)
} = {}) {
  let child = null
  let nextId = 1
  let closed = false
  const pending = new Map() // id -> { promise, resolve, reject, method, sessionId, timer }
  // After local cancellation cleanup retain only the request id and its stop acknowledgement.
  const lateReplies = new Map()
  const exitWaiters = []
  const compiledRedact = compileRedactPatterns(redactPatterns)

  if (frameLog) {
    try { mkdirSync(dirname(frameLog), { recursive: true }) } catch {}
  }
  // G17: session/new carries the per-session MCP URL (its path is the bridge token). Redact before the line
  // reaches disk; the agent still receives the real frame.
  const record = (dir, frame) => {
    if (!frameLog) return
    try { appendFileSync(frameLog, redactText(JSON.stringify({ dir, at: new Date().toISOString(), frame }), compiledRedact) + '\n', { mode: 0o600 }) } catch {}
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
    const rl = createInterface({ input: child.stdout })
    rl.on('line', handleLine)
    // A write racing the child's death fails with EPIPE on stdin; unhandled, that 'error' would kill the kernel.
    child.stdin.on('error', err => log.warn?.('[acp] agent stdin closed', { error: String(err?.message || err) }))
    child.stderr.on('data', chunk => {
      const text = String(chunk).trim()
      // G17/G27: harness stderr can echo its MCP config; redact before it reaches the kernel log.
      if (text) log.warn?.('[acp] agent stderr', { text: redactText(text, compiledRedact).slice(0, 400) })
    })
    child.on('exit', (code, signal) => {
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
    child.on('error', err => log.error?.('[acp] spawn failed', { error: String(err?.message || err) }))
    await new Promise((ok, fail) => {
      const onSpawn = () => { proc.off('error', onErr); ok() }
      const onErr = err => {
        proc.off('spawn', onSpawn)
        try { rl.close() } catch {}
        if (child === proc) child = null
        closed = true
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
    if (!child) return true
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
    return !isAlive()
  }

  return {
    start,
    initialize,
    request,
    notify,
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
    get pid() { return child?.pid || null },
    get running() { return Boolean(child) && !closed },
  }
}
