// Per-session MCP bridge (Streamable HTTP, JSON responses).
//
// The point: an agent harness gets ONE MCP URL per session, whose path token resolves to that session's identity.
// tools/call then runs the core engine's tool with `run.identity.sessionId` set, which is what src/core/mcp-tools.mjs
// uses to decide who is calling. A token that does not resolve is rejected, so one session can never act as another.
//
// Verified against Hermes ACP: it sends `server/discover` before `initialize`, and it accepts JSON (not SSE)
// responses. See evidence/acp-mcp-requests.jsonl.
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { RUN_TIMEOUT_MS } from './shared/limits.mjs'
import { monotonicNowMs } from './shared/monotonic-clock.mjs'
import { VERSION } from './shared/version.mjs'
import { guardRequestHandler } from './shared/runtime-faults.mjs'
import { isLoopbackHost, isLoopbackOrigin } from './http.mjs'

const MAX_BODY = 4 * 1024 * 1024
// G15: a tool call gets the same 120 s budget as the RunContext handed to it (its signal aborts at 120 s).
// Waiting longer would let a call outlive its handle and void the plugin's deferRunEnd rollback switch.
export const CALL_TIMEOUT_MS = RUN_TIMEOUT_MS

// G18: supported MCP protocol versions (newest first). An unsupported client version negotiates to the latest.
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
])
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]

export { isLoopbackOrigin }

/** Echo the requested protocolVersion when supported; otherwise return the latest supported version (G18). */
export function negotiateProtocolVersion(requested) {
  const v = typeof requested === 'string' ? requested.trim() : ''
  return SUPPORTED_PROTOCOL_VERSIONS.includes(v) ? v : LATEST_PROTOCOL_VERSION
}

function sendJson(res, status, value, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders })
  res.end(JSON.stringify(value))
}

function readBody(req) {
  return new Promise((ok, fail) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > MAX_BODY) { fail(Object.assign(new Error('body too large'), { status: 413 })); req.destroy() }
      else chunks.push(c)
    })
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')))
    req.on('error', fail)
  })
}

/**
 * @param {{
 *   tools: Map<string, {name: string, description?: string, inputSchema?: object, readOnly?: boolean, execute: Function}>,
 *   makeRun: (identity: object) => object,
 *   log?: object, callLog?: string|null, serverName?: string, requireToken?: boolean,
 * }} opts
 */
export function createMcpBridge({ tools = null, getTools = null, makeRun, log = console, callLog = null, serverName = 'infinite-code', requireToken = true, callTimeoutMs = CALL_TIMEOUT_MS } = {}) {
  // Tests may shorten the budget; nothing may lengthen it past the 120 s handle.
  const timeoutMs = Math.max(1, Math.min(CALL_TIMEOUT_MS, Number(callTimeoutMs) || CALL_TIMEOUT_MS))
  const tokens = new Map() // token -> { sessionId, userId, profile, createdAt }
  // sessionId -> last time a harness fetched tools/list with that session's token. The adapter's MCP self-check
  // reads it: a session whose harness never listed the tools would run without them, silently.
  const listedAt = new Map()
  // #347 sessionId -> waits of whenToolsListed still pending. Each holds one timer; all go with the session's token.
  const listWaits = new Map()
  let server = null
  let listening = null
  // Resolved per call so tools registered during engine startup are visible once the bridge listens.
  const toolMap = () => (getTools ? getTools() : tools) || new Map()

  if (callLog) { try { mkdirSync(dirname(callLog), { recursive: true }) } catch {} }
  const record = entry => {
    if (!callLog) return
    try { appendFileSync(callLog, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n') } catch {}
  }

  function issueToken({ sessionId, userId = 1, profile = 'default' }) {
    const token = `mcp_${randomBytes(18).toString('hex')}`
    tokens.set(token, { sessionId: String(sessionId), userId, profile, createdAt: Date.now() })
    return token
  }
  function revokeSession(sessionId) {
    const sid = String(sessionId)
    for (const [token, entry] of tokens) if (entry.sessionId === sid) tokens.delete(token)
    listedAt.delete(sid)
    rejectListWaits(sid)
  }

  const toolsListedSince = (sessionId, since = 0) => (listedAt.get(String(sessionId)) ?? -1) >= since
  const revokedError = sid => Object.assign(new Error(`MCP access of session ${sid} was revoked`), { revoked: true })
  const rejectListWaits = sid => { for (const wait of [...(listWaits.get(sid) || [])]) wait.reject(revokedError(sid)) }

  /**
   * #347 Resolves true as soon as the session's harness has fetched tools/list at or after `since`, false when that
   * did not happen within `waitMs` or `signal` aborted first. Rejects with `revoked: true` when the session has no
   * token (any more): nothing can list its tools then. No polling, and nothing stays behind once it settles.
   */
  function whenToolsListed(sessionId, since = 0, waitMs = 0, { signal = null } = {}) {
    const sid = String(sessionId)
    if (toolsListedSince(sid, since)) return Promise.resolve(true)
    if (!(waitMs > 0) || signal?.aborted) return Promise.resolve(false)
    if (![...tokens.values()].some(entry => entry.sessionId === sid)) return Promise.reject(revokedError(sid))
    const { promise, resolve, reject } = Promise.withResolvers()
    const settle = finish => value => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      const waits = listWaits.get(sid)
      waits?.delete(wait)
      if (!waits?.size) listWaits.delete(sid)
      finish(value)
    }
    const wait = { since, resolve: settle(resolve), reject: settle(reject) }
    const stop = () => wait.resolve(toolsListedSince(sid, since))
    const timer = setTimeout(stop, waitMs)
    signal?.addEventListener('abort', stop, { once: true })
    if (!listWaits.has(sid)) listWaits.set(sid, new Set())
    listWaits.get(sid).add(wait)
    return promise
  }

  function wakeListWaits(sid) {
    for (const wait of [...(listWaits.get(sid) || [])]) if (toolsListedSince(sid, wait.since)) wait.resolve(true)
  }
  function resolveToken(token) {
    const entry = tokens.get(String(token || ''))
    // `raw` stays inside the bridge; the call log only ever sees a truncated prefix of it.
    return entry ? { ...entry, raw: String(token) } : null
  }

  function listTools() {
    return [...toolMap().values()].map(t => ({
      name: String(t.name),
      description: String(t.description || ''),
      inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      annotations: t.readOnly ? { readOnlyHint: true } : undefined,
    }))
  }

  async function callTool(token, name, args) {
    const tool = toolMap().get(String(name))
    if (!tool) {
      const err = new Error(`unknown tool: ${name}`)
      err.code = -32602
      throw err
    }
    const identity = token ? { sessionId: token.sessionId, userId: token.userId, profile: token.profile } : {}
    const started = Date.now()
    let result = null
    let ok = true
    let note = ''
    let timer = null
    let onAbort = null
    const run = makeRun(identity)
    try {
      result = await Promise.race([
        Promise.resolve().then(() => tool.execute(args && typeof args === 'object' ? args : {}, run)),
        new Promise((_, fail) => {
          const timeout = () => fail(Object.assign(new Error(`tool call timed out after ${timeoutMs} ms`), { code: 'TOOL_TIMEOUT' }))
          timer = setTimeout(timeout, timeoutMs)
          timer.unref?.()
          // The handle's own signal ends the call too (plugin shutdown, or its 120 s timeout firing first).
          if (run?.signal) {
            onAbort = timeout
            if (run.signal.aborted) timeout()
            else run.signal.addEventListener('abort', onAbort, { once: true })
          }
        }),
      ])
      ok = result?.ok !== false
    } catch (err) {
      ok = false
      note = String(err?.message || err).slice(0, 300)
      result = { ok: false, content: '', error: note }
    } finally {
      clearTimeout(timer)
      if (onAbort) run.signal.removeEventListener('abort', onAbort)
    }
    record({
      // Truncated so the log proves which token was used without making it replayable.
      token: token?.raw ? `${token.raw.slice(0, 10)}…` : 'anonymous',
      sessionId: token?.sessionId || '',
      profile: token?.profile || '',
      tool: String(name),
      ok,
      ms: Date.now() - started,
      ...(note ? { error: note } : {}),
    })
    // A failed call with no content reports its error text (e.g. the timeout), not an empty string.
    const text = typeof result?.content === 'string' && result.content
      ? result.content
      : !ok && result?.error && result?.data === undefined
        ? String(result.error)
        : JSON.stringify(result?.data ?? result?.content ?? { ok: result?.ok }, null, 2)
    return { content: [{ type: 'text', text }], isError: !ok }
  }

  async function handleMessage(token, msg) {
    const method = String(msg?.method || '')
    if (method === 'initialize' || method === 'server/discover') {
      return {
        protocolVersion: negotiateProtocolVersion(msg?.params?.protocolVersion),
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: serverName, version: VERSION },
      }
    }
    if (method === 'ping') return {}
    if (method === 'tools/list') {
      // A token revoked while its request was still being read leaves no record behind.
      // Use monotonicNowMs so a backward wall-clock step (NTP / VM time sync) between spawn and
      // tools/list cannot leave listedAt < since and falsely trip HARNESS_MCP_NOT_LISTED (#605).
      if (token && tokens.has(token.raw)) listedAt.set(token.sessionId, monotonicNowMs())
      return { tools: listTools() }
    }
    if (method === 'tools/call') {
      if (requireToken && !token) throw Object.assign(new Error('unknown or expired MCP token'), { code: -32001 })
      return callTool(token, msg?.params?.name, msg?.params?.arguments)
    }
    if (method === 'resources/list') return { resources: [] }
    if (method === 'prompts/list') return { prompts: [] }
    throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 })
  }

  function createHttpServer() {
    return createServer(guardRequestHandler(async (req, res) => {
      if (req.headers.origin !== undefined && !isLoopbackOrigin(String(req.headers.origin))) {
        return sendJson(res, 403, { error: 'forbidden origin', code: 'HTTP_ORIGIN_FORBIDDEN' })
      }
      if (req.headers.host !== undefined && !isLoopbackHost(String(req.headers.host))) {
        return sendJson(res, 403, { error: 'forbidden host', code: 'HTTP_ORIGIN_FORBIDDEN' })
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const match = /^\/mcp\/([A-Za-z0-9_-]+)$/.exec(url.pathname)
      if (!match) return sendJson(res, 404, { error: 'not found' })
      const rawProto = req.headers['mcp-protocol-version']
      if (rawProto !== undefined) {
        const proto = String(Array.isArray(rawProto) ? rawProto[0] : rawProto).trim()
        if (!SUPPORTED_PROTOCOL_VERSIONS.includes(proto)) {
          return sendJson(res, 400, {
            error: `unsupported MCP-Protocol-Version: ${proto || '(empty)'}`,
            code: 'MCP_PROTOCOL_VERSION_UNSUPPORTED',
            supported: [...SUPPORTED_PROTOCOL_VERSIONS],
          })
        }
      }
      const token = resolveToken(match[1])
      if (req.method === 'HEAD') { res.writeHead(200, { 'mcp-session-id': match[1] }); return res.end() }
      if (req.method === 'GET') {
        // We answer with JSON only; the spec's optional SSE channel is not needed by any harness we drive.
        res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain' })
        return res.end('SSE channel not offered; POST JSON-RPC to this URL')
      }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
      let body
      try { body = JSON.parse(await readBody(req)) } catch (err) {
        return sendJson(res, err?.status || 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      }
      const batch = Array.isArray(body) ? body : [body]
      const answers = []
      for (const msg of batch) {
        const isNotification = msg?.id === undefined || msg?.id === null
        if (isNotification) {
          // notifications/initialized, notifications/cancelled, ... — nothing to answer
          continue
        }
        try {
          const result = await handleMessage(token, msg)
          answers.push({ jsonrpc: '2.0', id: msg.id, result })
        } catch (err) {
          answers.push({ jsonrpc: '2.0', id: msg.id, error: { code: Number(err?.code) || -32603, message: String(err?.message || err).slice(0, 500) } })
        }
      }
      if (!answers.length) { res.writeHead(202, { 'mcp-session-id': match[1] }); return res.end() }
      // Whoever waits for the listing sends the prompt next: wake them once the harness has been sent its tools.
      if (token && batch.some(msg => msg?.method === 'tools/list')) res.once('close', () => wakeListWaits(token.sessionId))
      return sendJson(res, 200, Array.isArray(body) ? answers : answers[0], { 'mcp-session-id': match[1] })
    }, { log, label: '[mcp]' }))
  }

  return {
    issueToken,
    revokeSession,
    resolveToken,
    listTools,
    /** True when the session's harness fetched tools/list at or after `since` (ms epoch). */
    toolsListedSince,
    whenToolsListed,
    /** Waits of whenToolsListed that have not settled. */
    get pendingListWaits() { return [...listWaits.values()].reduce((n, waits) => n + waits.size, 0) },
    get port() { return listening?.port || null },
    urlFor(token) {
      if (!listening) throw new Error('MCP bridge is not listening yet')
      return `http://127.0.0.1:${listening.port}/mcp/${token}`
    },
    listen(port = 0, host = '127.0.0.1') {
      server = createHttpServer()
      return new Promise((ok, fail) => {
        server.once('error', fail)
        server.listen(port, host, () => { server.off('error', fail); listening = server.address(); ok(listening) })
      })
    },
    close() {
      for (const sid of [...listWaits.keys()]) rejectListWaits(sid)
      if (!server) return Promise.resolve()
      const s = server
      server = null
      listening = null
      return new Promise(ok => s.close(() => ok()))
    },
  }
}
