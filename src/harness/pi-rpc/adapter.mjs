// pi-rpc harness adapter (#358): Pi (`pi --mode rpc`), the third adapter family next to ../acp and ../stream-json.
// Same HarnessAdapter shape (../types.d.ts). Protocol facts were read from @earendil-works/pi-coding-agent 1.4.0
// (docs/{rpc,rpc-commands,rpc-extension-ui,json,mcp,cli}.md, dist/modes/rpc, dist/core/agent-session.js) and compared
// with 1.11.0; the framing is described in ./process.mjs.
//   • start()/detect()    `pi --version`; below PI_MIN_VERSION → HARNESS_VERSION_UNSUPPORTED. RPC mode has no initialize
//                         command, so the first get_state of a process is the handshake;
//   • createSession()     one Pi process per kernel session, under a session id derived from the kernel's
//                         (`--session-id` opens it or creates it), so a new process continues the same conversation;
//   • prompt()            text/thinking deltas and tool events as they come. Only `agent_settled` ends a turn: agent_end
//                         may be followed by a retry or a compaction. A failed model call is an assistant message with
//                         stopReason "error", not a failed command;
//   • permission          Pi asks nobody before running a tool. ./extension.mjs, loaded with --extension, asks here for
//                         every call and evaluatePermissionPolicy decides. No ready signal from it → no session;
//   • cancel()            `abort`; a turn that has not settled after cancelMs loses its process (SIGTERM → SIGKILL).
//                         prompt() resolves `cancelled` only once the turn or the process really ended;
//   • idle processes      closed after idleExitMs; the next call starts a new one on the same Pi session.
// A message cannot be put into a running turn: the kernel has no call for it (it queues per session), so interject=false.
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileRedactPatterns, redactText } from '../../shared/redact.mjs'
import { monotonicNowMs } from '../../shared/monotonic-clock.mjs'
import { effortFailure } from '../../shared/reasoning-effort.mjs'
import { USAGE_SCOPES } from '../../shared/usage-accounting.mjs'
import { evaluatePermissionPolicy, isReadOnlySession, PERMISSION_POLICIES } from '../acp/adapter.mjs'
import { execCli, spawnCli } from '../cli-process.mjs'
import { parseCliVersion } from '../cli-version.mjs'
import { resolveHarnessLaunch } from '../launch-resolver.mjs'
import { META_KEY, validateHarnessManifest } from '../manifest.mjs'
import { classifyHarnessAvailability } from '../status.mjs'
import { compareHarnessVersions } from '../update-specs.mjs'
import { addUsage, callLabel, contentText, contextTokens, findModel, kernelToolName, messageOutcome, modelId, modelInfo, policyToolCall } from './frames.mjs'
import { clip, createPiRpcProcess, PI_MAX_LINE_BYTES, rpcError, timeoutError } from './process.mjs'

/** The oldest release this protocol was read from. Older ones are refused, not tried. */
export const PI_MIN_VERSION = '1.4.0'
export const PI_RPC_DEFAULT_TIMEOUTS = Object.freeze({
  initializeMs: 60000, // `pi --version`, and spawn → first get_state answer
  commandMs: 30000, // state, model and thinking-level commands (a prompt has no deadline of its own)
  compactMs: 300000,
  cancelMs: 3000, // abort → settled, before the process is ended
  exitGraceMs: 10000, // stdin EOF / SIGTERM → exit, before SIGKILL
  mcpListedMs: 10000, // after the handshake: the injected MCP must have been listed by then
  idleExitMs: 15 * 60 * 1000, // an idle session's process is closed; the conversation stays in Pi's session file
})
export const PI_GATE_EXTENSION = fileURLToPath(new URL('./extension.mjs', import.meta.url))
export const PI_GATE_ENV = 'INFINITE_CODE_PI_GATE'
/** Marks the extension's own frames: status key of the ready signal, title of an approval question. */
export const PI_GATE_KEY = 'infinite-code-permission'
// Owned by the adapter, not by the manifest: the approval step depends on them. --no-extensions keeps out extensions
// that could change a tool's arguments after the approval; --no-approve ignores the project's own .pi resources.
const SESSION_ARGS = Object.freeze(['--mode', 'rpc', '--no-extensions', '--no-approve', '--offline', '--extension', PI_GATE_EXTENSION])
const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor'])

/** Validated manifest → the settings this adapter runs on. */
export function resolvePiRpcManifest(manifest) {
  const v = validateHarnessManifest(manifest)
  const meta = v._meta[META_KEY]
  if (meta.protocol !== 'pi-rpc') {
    throw Object.assign(new Error(`harness manifest ${v.id}: protocol must be "pi-rpc" for the Pi RPC adapter, got ${JSON.stringify(meta.protocol ?? 'acp')}`), { code: 'HARNESS_MANIFEST_INVALID' })
  }
  return Object.freeze({
    id: v.id,
    engine: meta.engine,
    name: v.name,
    env: Object.freeze({ ...(v.launch.env || {}) }),
    envAllowlist: Object.freeze([...meta.envAllowlist]),
    permission: meta.permission,
    verifyListed: meta.mcp.verifyListed !== false,
    timeouts: Object.freeze({ ...PI_RPC_DEFAULT_TIMEOUTS, ...(meta.timeouts || {}) }),
    capabilities: Object.freeze({ ...meta.capabilities }),
    redact: Object.freeze([...(meta.redact || [])]),
  })
}

/** Pi accepts letters, digits, `.`, `_` and `-`, starting and ending with a letter or digit. */
export function piSessionIdFor(kernelId) {
  const id = String(kernelId)
  return /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/.test(id) ? `wishrun-${id}` : `wishrun-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`
}

const mcpUnsupported = message => Object.assign(new Error(message), { code: 'HARNESS_MCP_UNSUPPORTED' })

/** Kernel MCP entries → Pi's registerMcpServer arguments. What Pi cannot take is refused, never dropped. */
export function piMcpServers(id, servers) {
  return (Array.isArray(servers) ? servers : []).map((s, i) => {
    const at = `${id}: mcpServers[${i}]`
    if (!/^[A-Za-z0-9_-]+$/.test(String(s?.name || ''))) throw mcpUnsupported(`${at} needs a name of letters, digits, "_" and "-"`)
    if (s.type !== 'http' || !/^https?:\/\//.test(String(s.url || ''))) throw mcpUnsupported(`${at} must be a streamable HTTP server; this adapter injects neither SSE nor stdio servers into Pi`)
    const headers = {}
    for (const { name, value } of Array.isArray(s.headers) ? s.headers : Object.entries(s.headers || {}).map(([name, value]) => ({ name, value }))) {
      // Pi expands ${VAR} in a header value and runs one that starts with "!" as a shell command.
      if (/^!|\$/.test(String(value))) throw mcpUnsupported(`${at} header ${name}: Pi would expand or execute this value`)
      headers[name] = String(value)
    }
    // `direct`: the model sees the kernel tools from the first prompt, which waits up to 10 s for this server.
    return { name: s.name, config: { type: 'http', url: String(s.url), exposure: 'direct', ...(Object.keys(headers).length ? { headers } : {}) } }
  })
}

/**
 * @param {{
 *   manifest: object, cwd?: string, env?: Record<string,string>, permission?: 'allow'|'reject', log?: object,
 *   frameLog?: string|null, spawnImpl?: typeof spawnCli, maxLineBytes?: number,
 *   mcpListed?: (o: { sessionId: string, since: number, waitMs: number, signal: AbortSignal }) => boolean|Promise<boolean>,
 * }} opts
 */
export function createPiRpcAdapter({
  manifest, cwd, env, permission, log = console, frameLog = null, mcpListed = null, spawnImpl = spawnCli, maxLineBytes = PI_MAX_LINE_BYTES,
} = {}) {
  const m = resolvePiRpcManifest(manifest)
  const policy = permission || m.permission
  if (!PERMISSION_POLICIES.includes(policy)) {
    throw Object.assign(new Error(`harness ${m.id}: permission must be one of ${PERMISSION_POLICIES.join('|')}, got ${JSON.stringify(policy)}`), { code: 'HARNESS_MANIFEST_INVALID' })
  }
  const redact = compileRedactPatterns(m.redact)
  const listeners = new Set()
  // kernel sessionId -> { kernelId, piSessionId, cwd, servers, sessionRole, readOnly, proc, ready, gateReady, spawnedWith,
  //   opening, openCancelled, closing, idleTimer, turn, model, effort, contextWindow, models, sessionFile, lastUpdateAt, discarded }
  const sessions = new Map()
  let agentInfo = null
  let agentInstall = ''
  let starting = null
  let versionChild = null
  let models = []
  let disposed = false
  let health = { state: 'unknown', reason: '', stage: '', at: 0 }
  const setHealth = (state, reason, stage) => { health = { state, reason: String(reason || ''), stage, at: Date.now() } }
  const failHealth = (err, stage) => { const c = classifyHarnessAvailability(err); setHealth(c.state, c.reason, stage) }

  if (frameLog) { try { mkdirSync(dirname(frameLog), { recursive: true }) } catch {} }
  const recorder = sessionId => (dir, frame) => {
    if (!frameLog) return
    try { appendFileSync(frameLog, redactText(JSON.stringify({ dir, at: new Date().toISOString(), harness: m.id, sessionId, frame }), redact) + '\n', { mode: 0o600 }) } catch {}
  }
  const emit = (entry, event) => {
    for (const fn of listeners) { try { fn({ ...event, sessionId: entry.kernelId }) } catch (err) { log.warn?.('[pi-rpc] update listener failed', { error: String(err?.message || err) }) } }
  }
  const status = (entry, message, phase = 'working') => emit(entry, { type: 'status', phase, message })

  // ── the installed CLI ──────────────────────────────────────────────────────────────────────────────────────────
  const launch = () => resolveHarnessLaunch(manifest, { env: { ...process.env, ...m.env, ...env } })
  // Only the allowlisted names: an inherited PI_PACKAGE_DIR, for one, would change what `pi --version` reports.
  function childEnv(extra = {}) {
    const picked = Object.fromEntries(m.envAllowlist.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]))
    return { ...picked, ...m.env, ...env, ...extra }
  }

  function readVersion({ command, args }) {
    return new Promise((resolve, reject) => {
      versionChild = execCli(command, [...args, '--version'], { cwd, env: childEnv(), timeout: m.timeouts.initializeMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
        versionChild = null
        if (err?.code === 'ENOENT') { reject(err); return }
        const said = clip(redactText(`${stderr || ''}\n${stdout || ''}`, redact), 300)
        if (err) { reject(err.killed || /timed out/.test(err.message) ? timeoutError(`${m.id}: pi --version did not answer within ${m.timeouts.initializeMs} ms`) : rpcError(`${m.id}: pi --version failed (code=${err.code ?? null} signal=${err.signal ?? null}): ${said}`)); return }
        const version = parseCliVersion(stdout, stderr)
        const order = compareHarnessVersions(version, PI_MIN_VERSION)
        if (order === null) { reject(rpcError(`${m.id}: pi --version printed no version: ${said}`)); return }
        if (order < 0) {
          reject(Object.assign(new Error(`${m.id}: Pi ${version} is too old, ${PI_MIN_VERSION} or newer is required. Upgrade with "npm install -g @earendil-works/pi-coding-agent@latest" or "pi update"`), { code: 'HARNESS_VERSION_UNSUPPORTED', version, minVersion: PI_MIN_VERSION }))
          return
        }
        resolve({ name: m.name, version })
      })
      versionChild?.stdin?.end?.()
    })
  }

  /** #229 True when the installed CLI was replaced since its version was read (the next start() reads it again). */
  function checkInstall() {
    if (!agentInfo) return false
    const { identity } = launch()
    if (!identity || identity === agentInstall) return false // '' = missing or being replaced right now
    agentInfo = null
    return true
  }

  function start() {
    checkInstall()
    if (agentInfo) return Promise.resolve(agentInfo)
    if (!starting) {
      const l = launch()
      starting = readVersion(l)
        .then(info => { agentInfo = info; agentInstall = l.identity; return info })
        .catch(err => { failHealth(err, 'initialize'); throw err })
        .finally(() => { starting = null })
    }
    return starting
  }

  // ── one process per session ────────────────────────────────────────────────────────────────────────────────────
  function need(sessionId) {
    const entry = sessions.get(String(sessionId))
    if (!entry || entry.discarded) throw new Error(`${m.id}: unknown session ${sessionId}; call createSession first`)
    return entry
  }

  function applyState(entry, state) {
    entry.model = modelId(state?.model)
    entry.effort = String(state?.thinkingLevel || '')
    entry.contextWindow = modelInfo(state?.model)?.contextWindow
    entry.sessionFile = String(state?.sessionFile || '')
    entry.lastUpdateAt = Date.now()
    return state
  }

  /** A short command. A Pi that stops answering is ended, so the next call gets a working process. */
  async function ask(proc, frame) {
    try { return await proc.request(frame, { timeoutMs: m.timeouts.commandMs }) } catch (err) {
      if (err.code === 'HARNESS_RPC_TIMEOUT') void proc.terminate(m.timeouts.exitGraceMs)
      throw err
    }
  }

  async function readModels(entry, proc) {
    const data = await ask(proc, { type: 'get_available_models' })
    entry.models = (Array.isArray(data?.models) ? data.models : []).map(modelInfo).filter(Boolean)
    models = entry.models
  }

  /** Pi tells the levels of the current model only. */
  async function readEfforts(entry, proc) {
    const data = await ask(proc, { type: 'get_available_thinking_levels' })
    const levels = (Array.isArray(data?.levels) ? data.levels : []).map(String)
    entry.models = entry.models.map(x => (x.id === entry.model ? { ...x, reasoningEfforts: levels } : x))
    models = entry.models
    return levels
  }

  async function verifyMcp(entry, proc, since) {
    if (!entry.servers.length || !m.verifyListed || typeof mcpListed !== 'function') return
    const wait = new AbortController()
    void proc.exited.then(() => wait.abort())
    let listed = false
    let revoked = false
    try {
      listed = Boolean(await mcpListed({ sessionId: entry.kernelId, since, waitMs: m.timeouts.mcpListedMs, signal: wait.signal }))
    } catch (err) { revoked = err?.revoked === true }
    if (proc.ended) throw proc.ended
    if (!listed) throw Object.assign(new Error(`${m.id}: Pi did not fetch tools/list from the session's MCP server within ${m.timeouts.mcpListedMs} ms; refusing to run without tools`), { code: 'HARNESS_MCP_NOT_LISTED', revoked })
  }

  function onProcessExit(entry, proc, err) {
    if (entry.proc === proc) {
      entry.proc = null
      entry.ready = false
      clearTimeout(entry.idleTimer)
    }
    if (entry.turn?.proc === proc) settle(entry, entry.turn, { error: err })
  }

  /** Fixed when Pi starts: where it runs, its MCP servers, its binary. A change needs a new process. */
  const spawnSettings = (entry, { identity }) => JSON.stringify([entry.cwd, entry.servers, identity])

  async function open(entry) {
    await entry.closing // never two processes on one session file
    await start()
    if (disposed || entry.discarded || entry.openCancelled) throw rpcError(`${m.id}: session ${entry.kernelId} was closed while it was opening`)
    const l = launch()
    const since = monotonicNowMs()
    entry.gateReady = false
    entry.spawnedIdentity = l.identity
    entry.spawnedWith = spawnSettings(entry, l)
    let proc
    try {
      proc = createPiRpcProcess({
        id: m.id, command: l.command, args: [...l.args, ...SESSION_ARGS, '--session-id', entry.piSessionId],
        cwd: entry.cwd, env: childEnv({ [PI_GATE_ENV]: JSON.stringify({ key: PI_GATE_KEY, servers: entry.servers }) }),
        log, redact, record: entry.sessionRole === 'memory-proposal' ? undefined : recorder(entry.kernelId), maxLineBytes, spawnImpl,
        onFrame: frame => { if (entry.proc === proc) onFrame(entry, frame) },
        onExit: err => onProcessExit(entry, proc, err),
      })
      entry.proc = proc
      const state = applyState(entry, await proc.request({ type: 'get_state' }, { timeoutMs: m.timeouts.initializeMs }))
      if (!entry.gateReady) throw rpcError(`${m.id}: Pi started without the permission extension; refusing to run tools nobody checks`)
      if (state?.sessionId !== entry.piSessionId) throw rpcError(`${m.id}: Pi opened session ${state?.sessionId} instead of ${entry.piSessionId}`)
      await verifyMcp(entry, proc, since)
      await readModels(entry, proc)
      await readEfforts(entry, proc)
      entry.ready = true
      armIdle(entry)
      return proc
    } catch (err) {
      await proc?.terminate(m.timeouts.exitGraceMs)
      if (!entry.discarded && !entry.openCancelled && !entry.turn?.cancelled && !err.revoked) failHealth(err, 'session')
      throw err
    }
  }

  function ensureOpen(entry) {
    if (disposed) return Promise.reject(rpcError(`${m.id}: adapter disposed`))
    if (entry.ready && entry.proc) return Promise.resolve(entry.proc)
    if (!entry.opening) {
      entry.openCancelled = false
      entry.opening = open(entry).finally(() => { entry.opening = null })
    }
    return entry.opening
  }

  function closeProcess(entry) {
    clearTimeout(entry.idleTimer)
    const proc = entry.proc
    if (!proc) return entry.closing || Promise.resolve(true)
    entry.proc = null
    entry.ready = false
    const closing = proc.close(m.timeouts.exitGraceMs).finally(() => { if (entry.closing === closing) entry.closing = null })
    entry.closing = closing
    return closing
  }

  function armIdle(entry) {
    clearTimeout(entry.idleTimer)
    if (!entry.proc || disposed) return
    entry.idleTimer = setTimeout(() => { if (!entry.turn && !entry.opening) void closeProcess(entry) }, m.timeouts.idleExitMs)
    entry.idleTimer.unref?.()
  }

  async function createSession({ sessionId, cwd: sessionCwd, mcpServers = [], sessionRole = 'chief', modelConfig = null, readOnly = false } = {}) {
    const kernelId = String(sessionId || '')
    if (!kernelId) throw new Error('pi-rpc createSession: sessionId is required')
    let servers
    try { servers = piMcpServers(m.id, mcpServers) } catch (err) { failHealth(err, 'mcp'); throw err }
    const previous = sessions.get(kernelId)
    if (previous?.discarded) await previous.closing
    let entry = sessions.get(kernelId)
    if (!entry) {
      entry = { kernelId, piSessionId: piSessionIdFor(kernelId), proc: null, ready: false, opening: null, openCancelled: false, closing: null, idleTimer: null, turn: null, model: '', effort: '', models: [], sessionFile: '', lastUpdateAt: 0, discarded: false }
      sessions.set(kernelId, entry)
    }
    Object.assign(entry, { cwd: sessionCwd || cwd, servers, sessionRole, readOnly: isReadOnlySession(sessionRole, modelConfig, readOnly) })
    if (entry.ready && !entry.turn) {
      const l = launch()
      // No identity = follow-local disabled, or the binary is missing/being replaced right now;
      // keep the running binary in that case, but still restart when cwd or MCP servers changed.
      const effectiveIdentity = l.identity || entry.spawnedIdentity || ''
      if (spawnSettings(entry, { identity: effectiveIdentity }) !== entry.spawnedWith) await closeProcess(entry)
    }
    await ensureOpen(entry)
    return { sessionId: kernelId, models: entry.models, currentModelId: entry.model, currentEffort: entry.effort, contextWindow: entry.contextWindow }
  }

  // ── turns ──────────────────────────────────────────────────────────────────────────────────────────────────────
  function beginTurn(entry, kind) {
    clearTimeout(entry.idleTimer)
    entry.turn = { kind, proc: null, started: false, cancelled: false, abortSent: false, settled: false, error: '', stopReason: 'end_turn', usage: null, streamed: false, openTools: new Set(), killTimer: null, result: Promise.withResolvers(), ended: Promise.withResolvers() }
    return entry.turn
  }

  /** The one place a turn ends; whoever comes second changes nothing. */
  function settle(entry, turn, { error = null, stopReason = 'end_turn', value = {} } = {}) {
    if (turn.settled) return
    turn.settled = true
    clearTimeout(turn.killTimer)
    for (const callId of turn.openTools) emit(entry, { type: 'tool.failed', callId, error: 'the turn ended before this tool finished' })
    if (entry.turn === turn) entry.turn = null
    armIdle(entry)
    if (turn.cancelled) turn.result.resolve({ stopReason: 'cancelled', usage: turn.usage, ...value })
    else if (error) {
      const { state } = classifyHarnessAvailability(error)
      if (state !== 'error') failHealth(error, turn.kind) // signed out or gone; a model or tool error is not the harness's state
      turn.result.reject(error)
    } else {
      setHealth('available', `Pi ${agentInfo?.version || ''} completed a turn`, turn.kind)
      turn.result.resolve({ stopReason, usage: turn.usage, ...value })
    }
    turn.ended.resolve('ended')
  }

  function runTurn(sessionId, kind, drive) {
    let entry
    try { entry = need(sessionId) } catch (err) { return Promise.reject(err) }
    if (entry.turn) return Promise.reject(new Error(`${m.id}: a turn is already running on session ${entry.kernelId}`))
    const turn = beginTurn(entry, kind)
    void (async () => {
      const proc = await ensureOpen(entry)
      if (turn.cancelled) settle(entry, turn)
      if (turn.settled) return
      turn.proc = proc
      await drive(entry, turn, proc)
    })().catch(error => settle(entry, turn, { error }))
    return turn.result.promise
  }

  const prompt = (sessionId, text) => runTurn(sessionId, 'prompt', async (entry, turn, proc) => {
    // Pi answers once it took the prompt; the turn itself ends with agent_settled. `handled` = an extension or command
    // consumed the text, no run follows.
    const data = await proc.request({ type: 'prompt', message: String(text) })
    if (data?.disposition === 'handled') settle(entry, turn)
  })

  const compact = (sessionId, { instruction = '' } = {}) => runTurn(sessionId, 'compact', async (entry, turn, proc) => {
    const note = String(instruction || '').trim()
    try {
      await proc.request({ type: 'compact', ...(note ? { customInstructions: note } : {}) }, { timeoutMs: m.timeouts.compactMs })
    } catch (err) {
      if (err.code === 'HARNESS_RPC_TIMEOUT') await proc.terminate(m.timeouts.exitGraceMs) // it would go on compacting under the next prompt
      throw err
    }
    // Unknown until the next model call in most cases; then nothing is reported.
    const stats = await ask(proc, { type: 'get_session_stats' }).catch(() => null)
    reportContext(entry, stats?.contextUsage?.tokens)
    settle(entry, turn, { value: { command: 'compact' } })
  })

  function reportContext(entry, tokens) {
    if (Number.isSafeInteger(tokens) && tokens > 0 && entry.contextWindow) emit(entry, { type: 'usage', usage: { contextUsed: tokens, contextSize: entry.contextWindow } })
  }

  function onAssistantMessage(entry, turn, message) {
    Object.assign(turn, messageOutcome(message))
    turn.usage = addUsage(turn.usage, message.usage)
    reportContext(entry, contextTokens(message.usage))
    const text = turn.streamed ? '' : contentText((Array.isArray(message.content) ? message.content : []).filter(c => c?.type === 'text'))
    if (text) emit(entry, { type: 'text.delta', text })
  }

  function onFrame(entry, frame) {
    entry.lastUpdateAt = Date.now()
    if (frame.type === 'extension_ui_request') { onDialog(entry, frame); return }
    if (frame.type === 'extension_error') { log.warn?.('[pi-rpc] extension error', { harness: m.id, event: frame.event, error: clip(redactText(String(frame.error || ''), redact), 400) }); return }
    const turn = entry.turn
    if (!turn) return
    switch (frame.type) {
      case 'agent_start':
        turn.started = true
        turn.error = '' // a retry starts over
        if (turn.cancelled) sendAbort(entry, turn)
        return
      case 'message_start':
        turn.streamed = false
        return
      case 'message_update': {
        const delta = frame.assistantMessageEvent
        if (typeof delta?.delta !== 'string' || !delta.delta) return
        if (delta.type === 'text_delta') { turn.streamed = true; emit(entry, { type: 'text.delta', text: delta.delta }) }
        if (delta.type === 'thinking_delta') emit(entry, { type: 'reasoning.delta', text: delta.delta })
        return
      }
      case 'message_end':
        if (frame.message?.role === 'assistant') onAssistantMessage(entry, turn, frame.message)
        return
      case 'tool_execution_start':
        turn.openTools.add(String(frame.toolCallId))
        emit(entry, { type: 'tool.started', callId: String(frame.toolCallId), name: kernelToolName(frame.toolName, entry.servers.map(s => s.name)), input: frame.args })
        return
      case 'tool_execution_end': {
        const callId = String(frame.toolCallId)
        turn.openTools.delete(callId)
        const text = contentText(frame.result?.content)
        emit(entry, frame.isError ? { type: 'tool.failed', callId, error: text || 'tool failed' } : { type: 'tool.completed', callId, result: { text } })
        return
      }
      case 'compaction_start':
        status(entry, `Pi compaction started (${frame.reason || 'automatic'})`, 'compressing')
        return
      case 'auto_retry_start':
        status(entry, `Pi retries the model call (${frame.attempt}/${frame.maxAttempts}): ${clip(redactText(String(frame.errorMessage || ''), redact), 200)}`)
        return
      case 'agent_settled':
        if (turn.kind !== 'prompt') return // compaction ends with its own response
        if (frame.aborted === true) turn.cancelled = true
        // The provider's text stays first: the classifier recognises "429 …" or "401 …" only at the start.
        settle(entry, turn, turn.error
          ? { error: rpcError(clip(redactText(turn.error, redact), 2000)) }
          : { stopReason: turn.stopReason })
    }
  }

  // ── permission ─────────────────────────────────────────────────────────────────────────────────────────────────
  function judge(entry, call) {
    if (!call) return { effectivePolicy: 'reject', reason: 'the tool call could not be read' }
    if (entry.turn?.kind !== 'prompt' || entry.turn.cancelled) return { effectivePolicy: 'reject', reason: 'no running turn owns this call' }
    // allowWorkerTools: a read-only session still saves its report and asks the user through the kernel's tools.
    return evaluatePermissionPolicy({ sessionRole: entry.sessionRole, policy, toolCall: call, engine: m.engine, readOnly: entry.readOnly, allowWorkerTools: true })
  }

  function onDialog(entry, frame) {
    const answer = reply => { try { entry.proc.send({ type: 'extension_ui_response', id: frame.id, ...reply }) } catch {} } // gone: nothing runs any more
    if (frame.method === 'setStatus' && frame.statusKey === PI_GATE_KEY) { entry.gateReady = frame.statusText === 'ready'; return }
    if (frame.method === 'confirm' && frame.title === PI_GATE_KEY) {
      const call = policyToolCall(frame.message, entry.servers.map(s => s.name))
      const { effectivePolicy, reason } = judge(entry, call)
      const allowed = effectivePolicy === 'allow'
      answer({ confirmed: allowed })
      const decision = entry.sessionRole === 'memory-proposal' ? 'permission rejected: memory proposal'
        : `permission ${allowed ? 'allowed' : 'rejected'}: ${call ? redactText(callLabel(call), redact) : 'unknown tool'}${reason ? ` — ${reason}` : ''}`
      log.info?.(`[pi-rpc] ${decision}`, { harness: m.id, policy: effectivePolicy, sessionRole: entry.sessionRole, sessionId: entry.kernelId })
      status(entry, decision)
      return
    }
    if (DIALOG_METHODS.has(frame.method)) {
      // A question only the user can answer; nothing here can show it to them while Pi waits.
      answer({ cancelled: true })
      status(entry, `Pi dialog dismissed: ${clip(redactText(String(frame.title || frame.method), redact), 160)}`)
      return
    }
    if (frame.method === 'notify' && frame.notifyType !== 'info') log.warn?.('[pi-rpc] notice', { harness: m.id, text: clip(redactText(String(frame.message || ''), redact), 400) })
  }

  // ── cancellation ───────────────────────────────────────────────────────────────────────────────────────────────
  // `abort` does nothing to a prompt whose run has not begun, so before agent_start it waits for that event.
  function sendAbort(entry, turn) {
    if (turn.abortSent) return
    turn.abortSent = true
    // Pi answers after the session went idle, so the answer itself ends a turn whose agent_settled was lost.
    turn.proc.request({ type: 'abort' }).then(() => settle(entry, turn), err => log.warn?.('[pi-rpc] abort failed', { harness: m.id, error: String(err?.message || err) }))
  }

  async function cancel(sessionId) {
    const entry = sessions.get(String(sessionId))
    const turn = entry?.turn
    if (!turn && entry?.opening) { // stopped before its prompt: createSession need not wait for the handshake
      entry.openCancelled = true
      void entry.proc?.terminate(m.timeouts.exitGraceMs)
    }
    if (!turn || turn.cancelled) return
    turn.cancelled = true
    turn.killTimer = setTimeout(() => {
      log.warn?.(`[pi-rpc] ${m.id}: the turn did not stop within ${m.timeouts.cancelMs} ms; ending its process`, { sessionId: entry.kernelId })
      if (entry.proc) void entry.proc.terminate(m.timeouts.exitGraceMs)
      else settle(entry, turn)
    }, m.timeouts.cancelMs)
    if (turn.proc && (turn.started || turn.kind === 'compact')) sendAbort(entry, turn)
  }

  /** Bounded: `abandoned` only if the process outlived SIGKILL. */
  async function waitForCancellation(sessionId) {
    const entry = sessions.get(String(sessionId))
    const ended = entry?.turn?.cancelled ? entry.turn.ended.promise : entry?.openCancelled ? entry.opening?.catch(() => {}) : null
    if (!ended) return 'replied'
    let timer
    const late = new Promise(resolve => { timer = setTimeout(() => resolve('abandoned'), m.timeouts.cancelMs + m.timeouts.exitGraceMs + 5000) })
    try { return await Promise.race([ended.then(() => (entry.proc ? 'replied' : 'exited')), late]) } finally { clearTimeout(timer) }
  }

  // ── model and thinking level ───────────────────────────────────────────────────────────────────────────────────
  async function setModel(sessionId, { provider = '', model = '', effort = '' } = {}) {
    const entry = need(sessionId)
    const proc = await ensureOpen(entry)
    const wantModel = String(model || '').trim()
    const wantEffort = String(effort || '').trim().toLowerCase()
    const outcome = (extra = {}) => ({
      ok: true, unsupported: false, rejected: false, reason: '', currentModelId: entry.model, currentEffort: entry.effort, contextWindow: entry.contextWindow,
      model: { ok: true, skipped: !wantModel, unsupported: false, rejected: false, currentModelId: entry.model },
      effort: { ok: true, skipped: true, unsupported: false, reason: '', value: entry.effort }, ...extra,
    })
    if (wantModel) {
      const rejected = reason => outcome({ ok: false, rejected: true, reason: `ModelRejected: ${reason}`, model: { ok: false, skipped: false, unsupported: false, rejected: true, currentModelId: entry.model } })
      const target = { provider: String(provider || '').trim(), model: wantModel }
      let hit = findModel(entry.models, target)
      if (!hit) { await readModels(entry, proc); hit = findModel(entry.models, target) }
      if (!hit) return rejected(`${[target.provider, wantModel].filter(Boolean).join('/')} is not one of the models Pi has credentials for, or several providers offer it`)
      if (hit.id !== entry.model) {
        try {
          await ask(proc, { type: 'set_model', provider: hit.provider, modelId: hit.id.slice(hit.provider.length + 1) })
        } catch (err) {
          if (err.code !== 'HARNESS_RPC_ERROR') throw err
          return rejected(clip(err.message, 300))
        }
        applyState(entry, await ask(proc, { type: 'get_state' }))
        if (entry.model !== hit.id) return rejected(`Pi still reports ${entry.model || 'no model'} after switching to ${hit.id}`)
      }
    }
    const levels = await readEfforts(entry, proc)
    if (!wantEffort) return outcome()
    const level = wantEffort === 'none' ? 'off' : wantEffort
    const failed = (reason, unsupported) => outcome({ reason: effortFailure(wantEffort, reason), effort: { ok: false, skipped: false, unsupported, reason: effortFailure(wantEffort, reason), value: entry.effort } })
    if (!levels.includes(level)) return failed(`${entry.model} offers ${levels.join(', ') || 'no level'}`, true)
    if (level !== entry.effort) {
      await ask(proc, { type: 'set_thinking_level', level })
      applyState(entry, await ask(proc, { type: 'get_state' }))
    }
    if (entry.effort !== level) return failed(`Pi reports ${entry.effort || 'nothing'}`, false)
    return outcome({ effort: { ok: true, skipped: false, unsupported: false, reason: '', value: entry.effort } })
  }

  // ── end of life ────────────────────────────────────────────────────────────────────────────────────────────────
  async function discardSession(sessionId, { probe = false } = {}) {
    const entry = sessions.get(String(sessionId))
    if (!entry || entry.discarded) return false
    entry.discarded = true
    const opening = entry.opening
    const turn = entry.turn
    entry.closing = (async () => {
      if (turn) turn.cancelled = true
      const proc = entry.proc
      await proc?.close(m.timeouts.exitGraceMs)
      await opening?.catch(() => {})
      if (turn) settle(entry, turn)
      clearTimeout(entry.idleTimer)
      // A probe or a one-shot proposal does not belong in the user's Pi conversation history.
      if ((probe || entry.sessionRole === 'memory-proposal') && entry.sessionFile && basename(entry.sessionFile).includes(entry.piSessionId)) {
        rmSync(entry.sessionFile, { force: true })
      }
      if (sessions.get(entry.kernelId) === entry) sessions.delete(entry.kernelId)
    })()
    await entry.closing
    return true
  }

  return {
    id: m.id,
    protocol: 'pi-rpc',
    // open() refuses to prompt without the extension that gates every tool through evaluatePermissionPolicy.
    gatesAllTools: true,
    get usageScope() { return USAGE_SCOPES.turn },
    manifest: m,
    get agentInfo() { return agentInfo },
    get agentCapabilities() { return null },
    get models() { return models },
    get pid() { for (const e of sessions.values()) if (e.proc?.pid) return e.proc.pid; return null },
    health: () => ({ ...health }),
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    start,
    checkInstall,
    /** #242 Read the version again after an update; sessions move to the new binary at their next call. */
    async verifyCurrentInstall() {
      const rotated = checkInstall()
      agentInfo = null
      try {
        if (disposed) throw rpcError(`${m.id}: adapter disposed`)
        const info = await start()
        return { rotated, ok: true, version: info.version, error: '', preflight: { state: 'ok', at: Date.now(), error: '' } }
      } catch (err) {
        const error = clip(err?.message || err, 300)
        return { rotated, ok: false, version: '', error, preflight: { state: 'failed', at: Date.now(), error } }
      }
    },
    busySummary() {
      let calls = starting ? 1 : 0
      for (const e of sessions.values()) if (e.turn || e.opening) calls += 1
      return { busy: calls > 0, calls, stops: 0, drainingCalls: 0, drainingStops: 0, totalCalls: calls, totalStops: 0 }
    },
    async detect() {
      try { return { installed: true, version: (await start()).version } } catch (err) {
        log.warn?.('[pi-rpc] detect failed', { harness: m.id, error: String(err?.message || err) })
        return { installed: false, version: '' }
      }
    },
    createSession,
    /** The conversation can go on: a live process, or Pi's session file to reopen. */
    hasSession(sessionId) {
      const entry = sessions.get(String(sessionId))
      return Boolean(entry && !entry.discarded && (entry.proc || (entry.sessionFile && existsSync(entry.sessionFile))))
    },
    setModel,
    getSessionModel(sessionId) {
      const entry = sessions.get(String(sessionId))
      return entry ? { currentModelId: entry.model, currentEffort: entry.effort, models: entry.models, contextWindow: entry.contextWindow } : null
    },
    getSessionLastActivity: sessionId => sessions.get(String(sessionId))?.lastUpdateAt || 0,
    getSessionProcessInfo(sessionId) {
      const entry = sessions.get(String(sessionId))
      if (!entry?.proc) return null
      return {
        pid: entry.proc.ownPid ?? null,
        includeRoot: false,
        cwd: entry.cwd || '',
        shared: false,
        otherCwds: [],
        beforeKeys: null,
        sessionEngineKeys: null,
        ioBytes: typeof entry.proc.ioBytes === 'number' ? entry.proc.ioBytes : null,
      }
    },
    prompt,
    compact,
    checkKernelMcp() {
      try { piMcpServers(m.id, [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/probe', headers: [] }]); return true } catch (err) { failHealth(err, 'mcp'); return false }
    },
    recordFailure(err, stage = 'probe') { failHealth(err, stage) },
    cancel,
    waitForCancellation,
    pendingCancellation(sessionId) {
      const turn = sessions.get(String(sessionId))?.turn
      return turn?.cancelled ? turn.ended.promise : null
    },
    async cancelActivePrompts() {
      await Promise.all([...sessions].filter(([, e]) => e.turn).map(async ([id]) => { await cancel(id); await waitForCancellation(id) }))
    },
    discardSession,
    async dispose() {
      disposed = true
      versionChild?.kill('SIGKILL')
      await Promise.all([...sessions.values()].map(async entry => {
        if (entry.turn) entry.turn.cancelled = true
        await closeProcess(entry)
        await entry.opening?.catch(() => {})
      }))
      sessions.clear()
      agentInfo = null
    },
  }
}
