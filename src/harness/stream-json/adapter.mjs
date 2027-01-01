// stream-json harness adapter (#65): the second adapter family next to src/harness/acp/adapter.mjs.
// A stream-json CLI (cursor-agent -p, agy -p, qodercli -p, amp -x, zcode --prompt, and the measured stand-ins
// claude -p / codex exec --json) runs ONE prompt per process and prints its progress as JSON lines. This adapter
// gives the kernel the same HarnessAdapter shape (src/harness/types.d.ts) on top of that:
//   • start()/detect()    the `initialize` equivalent: `<command> <versionArgs>` (default --version) must exit 0
//                         within timeouts.initializeMs; its output is agentInfo.version;
//   • createSession()     no process: records cwd + the per-session MCP servers, refuses MCP it cannot inject
//                         (HARNESS_MCP_UNSUPPORTED) instead of running a session silently without kernel tools;
//   • prompt()            spawns launch.command with launch.args ({{prompt}} / stdin), parses stdout line by line
//                         (./lines.mjs) through the manifest's dialect (./dialects.mjs) into HarnessEvents; the
//                         CLI's init line must come within initializeMs, any stdout line within idleMs;
//   • cancel()            SIGTERM to the process group, SIGKILL after exitGraceMs; the prompt resolves `cancelled`;
//   • restart semantics   no loadSession/resume: turn N>1 is a NEW process whose prompt carries a summary of the
//                         earlier turns of this kernel session (capabilities.checkpoint = "restart");
//   • errors              exit code + stderr tail + the CLI's own result error travel on the Error
//                         (HARNESS_STREAM_ERROR / HARNESS_STREAM_TIMEOUT) and are classified by the shared
//                         src/shared/failure-classifier.mjs; availability by src/harness/status.mjs.
// Interjecting into a running turn is not possible (stdin carries only the prompt): interject=false.
import { spawnCli, killTree as signalTree } from '../cli-process.mjs'
import { isOwnChild, killRemainingGroup } from '../process-tree.mjs'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { effortFailure } from '../../shared/reasoning-effort.mjs'
import { monotonicNowMs } from '../../shared/monotonic-clock.mjs'
import { USAGE_SCOPES } from '../../shared/usage-accounting.mjs'
import { compileRedactPatterns, redactText } from '../../shared/redact.mjs'
import { META_KEY, STREAM_JSON_CHECKPOINT, validateHarnessManifest } from '../manifest.mjs'
import { windowsLaunchCommand } from '../detect-specs.mjs'
import { resolveHarnessLaunch } from '../launch-resolver.mjs'
import { classifyHarnessAvailability } from '../status.mjs'
import { createDialect } from './dialects.mjs'
import { createJsonLineReader, DEFAULT_MAX_LINE_BYTES } from './lines.mjs'

export const STREAM_JSON_DEFAULT_TIMEOUTS = Object.freeze({
  initializeMs: 60000, // spawn → the CLI's init line (and the --version handshake)
  idleMs: 30 * 60 * 1000, // no stdout line inside a turn for this long → hung, killed
  exitGraceMs: 10000, // after the result / a cancel: time to exit by itself before SIGTERM → SIGKILL
  mcpListedMs: 10000, // after the init line: the injected MCP must have been listed by then
})
/** Restart summary budget (characters). */
export const RESTART_LIMITS = Object.freeze({ totalChars: 16000, userChars: 2000, assistantChars: 4000 })
const TAIL_MAX = 4000
const EXIT_FLUSH_MS = 500 // after exit: a descendant may keep either output pipe open

/** Validated manifest → the settings this adapter runs on. */
export function resolveStreamJsonManifest(manifest) {
  const v = validateHarnessManifest(manifest)
  const meta = v._meta[META_KEY]
  if (meta.protocol !== 'stream-json') {
    throw Object.assign(new Error(`harness manifest ${v.id}: protocol must be "stream-json" for the stream-json adapter, got ${JSON.stringify(meta.protocol ?? 'acp')}`), { code: 'HARNESS_MANIFEST_INVALID' })
  }
  const sj = meta.streamJson
  const caps = meta.capabilities
  return Object.freeze({
    id: v.id,
    engine: meta.engine,
    name: v.name,
    command: v.launch.command,
    args: Object.freeze([...(v.launch.args || [])]),
    env: Object.freeze({ ...(v.launch.env || {}) }),
    envAllowlist: meta.envAllowlist ? Object.freeze([...meta.envAllowlist]) : null,
    dialect: sj.dialect,
    promptMode: sj.prompt,
    mcpArgs: Object.freeze([...(sj.mcpArgs || [])]),
    versionArgs: Object.freeze([...(sj.versionArgs || ['--version'])]),
    modelArgs: Object.freeze([...(sj.modelArgs || [])]),
    effortArgs: Object.freeze([...(sj.effortArgs || [])]),
    verifyListed: meta.mcp.verifyListed !== false,
    timeouts: Object.freeze({ ...STREAM_JSON_DEFAULT_TIMEOUTS, ...(meta.timeouts || {}) }),
    capabilities: Object.freeze({ loadSession: false, resumeSession: false, usage: caps.usage === true, http_mcp: caps.http_mcp === true }),
    matrix: Object.freeze({ interject: false, checkpoint: STREAM_JSON_CHECKPOINT, compaction: caps.compaction === undefined ? null : caps.compaction }),
    redact: Object.freeze([...(meta.redact || [])]),
  })
}

/** Replace `{{name}}` in each arg with vars[name] (unknown placeholders were refused by the manifest check). */
export function substituteArgs(list, vars) {
  return list.map(a => a.replace(/\{\{([^{}]*)\}\}/g, (_, k) => (vars[k] === undefined ? '' : String(vars[k]))))
}

const mcpUnsupported = msg => Object.assign(new Error(msg), { code: 'HARNESS_MCP_UNSUPPORTED' })

/** Kernel MCP entries → the template variables (Claude/Cursor `mcpServers` JSON for {{mcpConfigJson}}). */
export function mcpVarsFor(servers) {
  const list = Array.isArray(servers) ? servers : []
  const mcpServers = {}
  for (const s of list) {
    const headers = {}
    for (const h of Array.isArray(s.headers) ? s.headers : Object.entries(s.headers || {}).map(([name, value]) => ({ name, value }))) headers[h.name] = h.value
    mcpServers[s.name] = { type: s.type || 'http', url: s.url, ...(Object.keys(headers).length ? { headers } : {}) }
  }
  const first = list[0] || {}
  return { mcpName: first.name || '', mcpUrl: first.url || '', mcpUrlJson: JSON.stringify(first.url || ''), mcpConfigJson: JSON.stringify({ mcpServers }), mcpServersJson: JSON.stringify(mcpServers) }
}

const clipText = (s, n) => {
  const t = String(s || '').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/**
 * Restart semantics: the prompt for a new process, carrying a summary of the earlier turns of this kernel session
 * (newest kept first when over budget). Turn 1 is sent unchanged.
 * @param {Array<{ user: string, assistant: string, tools: string[], outcome: string }>} turns
 */
export function buildRestartPrompt(turns, text, limits = RESTART_LIMITS) {
  const prior = Array.isArray(turns) ? turns : []
  if (!prior.length) return String(text)
  const blocks = []
  let used = 0
  let omitted = 0
  for (let i = prior.length - 1; i >= 0; i -= 1) {
    const t = prior[i]
    const tools = t.tools?.length ? `\n(tools used: ${[...new Set(t.tools)].join(', ')})` : ''
    const note = t.outcome && t.outcome !== 'completed' ? ` [turn ${t.outcome}]` : ''
    const block = `### Turn ${i + 1}${note}\nUser: ${clipText(t.user, limits.userChars)}\nAssistant: ${clipText(t.assistant, limits.assistantChars) || '(no text)'}${tools}`
    if (used + block.length > limits.totalChars && blocks.length) { omitted = i + 1; break }
    blocks.unshift(block)
    used += block.length
  }
  const head = `[WishRun] This engine has no session resume (stream-json, checkpoint=restart): this is a new process. ` +
    `Earlier turns of this conversation, summarised${omitted ? ` (${omitted} older turn(s) omitted)` : ''}:`
  return `${head}\n\n${blocks.join('\n\n')}\n\n### Current message\n${String(text)}`
}

/** No init line within initializeMs / no stdout within idleMs / no --version answer: the process was killed. */
const timeoutError = (message, extra = {}) => Object.assign(new Error(message), { code: 'HARNESS_STREAM_TIMEOUT', ...extra })
/** The turn ended badly: an error result, a non-zero exit, or an exit without a result line. Wrapper code: the
 * classifier reads the CLI's own text (message + stderr tail) first. */
const turnError = (message, extra = {}) => Object.assign(new Error(message), { code: 'HARNESS_STREAM_ERROR', ...extra })

/**
 * @param {{
 *   manifest: object, cwd?: string, env?: Record<string,string>, log?: object, frameLog?: string|null,
 *   mcpListed?: (o: { sessionId: string, since: number, waitMs: number, signal: AbortSignal }) => boolean|Promise<boolean>,
 *   spawnImpl?: typeof spawnCli, maxLineBytes?: number,
 * }} opts
 */
export function createStreamJsonAdapter({
  manifest,
  cwd,
  env,
  log = console,
  frameLog = null,
  mcpListed = null,
  spawnImpl = spawnCli,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
} = {}) {
  const m = resolveStreamJsonManifest(manifest)
  const command = windowsLaunchCommand(manifest, m.command, { ...process.env, ...m.env, ...env })
  const redactRe = compileRedactPatterns(m.redact)
  const listeners = new Set()
  const sessions = new Map() // kernel sessionId -> { cwd, mcpServers, turns, cliSessionId, model, running }
  const children = new Set()
  let agentInfo = null
  let starting = null
  let disposed = false
  let health = { state: 'unknown', reason: '', stage: '', at: 0 }
  const setHealth = (state, reason, stage) => { health = { state, reason: String(reason || ''), stage, at: Date.now() } }
  const failHealth = (err, stage) => { const c = classifyHarnessAvailability(err); setHealth(c.state, c.reason, stage) }

  if (frameLog) { try { mkdirSync(dirname(frameLog), { recursive: true }) } catch {} }
  const record = (dir, frame) => {
    if (!frameLog) return
    try { appendFileSync(frameLog, redactText(JSON.stringify({ dir, at: new Date().toISOString(), harness: m.id, frame }), redactRe) + '\n', { mode: 0o600 }) } catch {}
  }
  const emit = event => {
    for (const fn of listeners) { try { fn(event) } catch (err) { log.warn?.('[stream-json] update listener failed', { error: String(err?.message || err) }) } }
  }

  function childEnv() {
    const picked = {}
    if (m.envAllowlist) for (const k of m.envAllowlist) if (process.env[k] !== undefined) picked[k] = process.env[k]
    const base = m.envAllowlist ? picked : { ...process.env }
    return { ...base, ...m.env, ...(env || {}) }
  }

  const group = process.platform !== 'win32'
  const alive = child => child.exitCode === null && child.signalCode === null

  // Cancellation, timeouts and the exit guard share one deadline, even if close races them.
  const stopping = new WeakMap()
  function killTree(child, { force = false } = {}) {
    if (!stopping.has(child)) {
      if (!force) signalTree(child, 'SIGTERM')
      stopping.set(child, killRemainingGroup(child, force ? 0 : m.timeouts.exitGraceMs))
    }
    return stopping.get(child)
  }

  // ── initialize equivalent: <command> --version ────────────────────────────────────────────────────────────
  function versionProbe() {
    return new Promise((resolve, reject) => {
      let out = ''
      let err = ''
      let settled = false
      let child
      try {
        child = spawnImpl(command, [...m.versionArgs], { cwd, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: group })
      } catch (e) { reject(e); return }
      children.add(child)
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        killTree(child)
        reject(timeoutError(`${m.id}: ${m.command} ${m.versionArgs.join(' ')} did not answer within ${m.timeouts.initializeMs} ms`, { stage: 'initialize' }))
      }, m.timeouts.initializeMs)
      child.stdout.on('data', c => { if (out.length < TAIL_MAX) out += String(c) })
      child.stderr.on('data', c => { err = (err + String(c)).slice(-TAIL_MAX) })
      child.once('error', e => { children.delete(child); if (settled) return; settled = true; clearTimeout(timer); reject(e) })
      child.once('close', (exitCode, sig) => {
        children.delete(child)
        if (settled) return
        settled = true
        clearTimeout(timer)
        const text = `${out}\n${err}`.trim()
        if (exitCode !== 0) {
          reject(turnError(`${m.id}: ${m.command} ${m.versionArgs.join(' ')} exited (code=${exitCode} signal=${sig})${text ? `: ${clipText(text, 300)}` : ''}`, { exitCode, signal: sig, stderr: err.trim(), stage: 'initialize' }))
          return
        }
        const version = (/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/.exec(text) || [])[0] || clipText(text.split('\n')[0], 60)
        resolve({ name: m.name, version })
      })
    })
  }

  // #229 The CLI is started anew for every turn, so a turn always runs the installed version. The one thing kept
  // between turns is the answer of this version probe: it is dropped when the installation it came from was replaced
  // (../launch-resolver.mjs identity; '' = not identifiable or missing mid-upgrade, which changes nothing).
  const launchIdentity = () => {
    try { return resolveHarnessLaunch(manifest, { env: { ...process.env, ...m.env, ...env } }).identity } catch { return '' }
  }
  let agentInfoInstall = ''
  function checkInstall() {
    if (!agentInfo) return false
    const id = launchIdentity()
    if (!id || id === agentInfoInstall) return false
    log.info?.(`[stream-json] ${m.id}: local install changed; its version is read again`, { was: String(agentInfo.version || '') })
    agentInfo = null
    return true
  }

  function start() {
    checkInstall()
    if (agentInfo) return Promise.resolve(agentInfo)
    if (!starting) {
      const id = launchIdentity()
      starting = versionProbe()
        .then(info => { agentInfo = info; agentInfoInstall = id; return info })
        .catch(err => { failHealth(err, 'initialize'); throw err })
        .finally(() => { starting = null })
    }
    return starting
  }

  function checkMcp(servers) {
    const list = Array.isArray(servers) ? servers : []
    if (!list.length) return []
    if (!m.mcpArgs.length) throw mcpUnsupported(`${m.id}: this stream-json CLI has no per-session MCP injection (manifest streamJson.mcpArgs is empty); refusing to run the session without kernel tools`)
    return list.map((s, i) => {
      if (!s || typeof s !== 'object' || !s.name) throw mcpUnsupported(`${m.id}: mcpServers[${i}] needs a name`)
      if ((s.type !== 'http' && s.type !== 'sse') || !/^https?:\/\//.test(String(s.url || ''))) throw mcpUnsupported(`${m.id}: mcpServers[${i}] must be an http(s) MCP server; stream-json injects only URLs`)
      return { name: String(s.name), type: s.type, url: String(s.url), headers: s.headers || [] }
    })
  }

  async function createSession({ sessionId, cwd: sessCwd, mcpServers = [] } = {}) {
    const kernelId = String(sessionId || '')
    if (!kernelId) throw new Error('stream-json createSession: sessionId is required')
    let servers
    try { servers = checkMcp(mcpServers) } catch (err) { failHealth(err, 'mcp'); throw err }
    await start()
    const prev = sessions.get(kernelId)
    if (prev) {
      prev.cwd = sessCwd || prev.cwd
      prev.mcpServers = servers
    } else {
      sessions.set(kernelId, { cwd: sessCwd || cwd, mcpServers: servers, turns: [], cliSessionId: '', model: '', requestedModel: '', requestedEffort: '', running: null })
    }
    const cur = sessions.get(kernelId)
    return { sessionId: kernelId, models: [], currentModelId: cur.requestedModel || cur.model || '', currentEffort: cur.requestedEffort || '' }
  }

  async function setModel(sessionId, { model = '', effort = '' } = {}) {
    const kernelId = String(sessionId)
    const entry = sessions.get(kernelId)
    if (!entry) throw new Error(`stream-json ${m.id}: unknown session ${kernelId}; call createSession first`)
    const reqModel = String(model || '').trim()
    const reqEffort = String(effort || '').trim()
    const canModel = m.modelArgs.length > 0
    const canEffort = m.effortArgs.length > 0
    if (reqModel && !canModel) {
      return {
        ok: false,
        unsupported: true,
        rejected: false,
        reason: `${m.id} 未声明 streamJson.modelArgs，不支持运行时模型切换`,
        currentModelId: entry.model || '',
        currentEffort: entry.requestedEffort || '',
      }
    }
    if (reqModel) entry.requestedModel = reqModel
    if (reqEffort && canEffort) entry.requestedEffort = reqEffort
    const effortRes = !reqEffort
      ? { ok: true, skipped: true, unsupported: false, reason: '', value: entry.requestedEffort || '' }
      : canEffort
        ? { ok: true, skipped: false, unsupported: false, reason: '', value: reqEffort }
        : { ok: false, skipped: false, unsupported: true, reason: effortFailure(reqEffort, `${m.id} 未声明 streamJson.effortArgs`), value: '' }
    return {
      ok: true,
      unsupported: false,
      rejected: false,
      reason: effortRes.unsupported ? effortRes.reason : '',
      currentModelId: entry.requestedModel || entry.model || '',
      currentEffort: entry.requestedEffort || '',
      model: { ok: true, skipped: !reqModel, unsupported: false, rejected: false, currentModelId: entry.requestedModel || entry.model || '' },
      effort: effortRes,
    }
  }

  function getSessionModel(sessionId) {
    const entry = sessions.get(String(sessionId))
    if (!entry) return null
    return {
      currentModelId: entry.requestedModel || entry.model || '',
      currentEffort: entry.requestedEffort || '',
      models: [],
      contextWindow: undefined,
    }
  }

  function prompt(sessionId, text) {
    const kernelId = String(sessionId)
    const entry = sessions.get(kernelId)
    if (!entry) return Promise.reject(new Error(`stream-json ${m.id}: unknown session ${kernelId}; call createSession first`))
    if (entry.running) return Promise.reject(new Error(`stream-json ${m.id}: a turn is already running on session ${kernelId} (interject is not supported)`))
    const userText = String(text)
    const body = buildRestartPrompt(entry.turns, userText)
    const restart = entry.turns.length
    const vars = {
      prompt: body,
      cwd: entry.cwd || cwd || '',
      model: entry.requestedModel || '',
      effort: entry.requestedEffort || '',
      ...mcpVarsFor(entry.mcpServers),
    }
    const args = [
      ...substituteArgs([...m.args], vars),
      ...(entry.requestedModel && m.modelArgs.length ? substituteArgs([...m.modelArgs], vars) : []),
      ...(entry.requestedEffort && m.effortArgs.length ? substituteArgs([...m.effortArgs], vars) : []),
      ...(entry.mcpServers.length ? substituteArgs([...m.mcpArgs], vars) : []),
    ]
    const dialect = createDialect(m.dialect)
    const spawnedAt = monotonicNowMs()
    const turn = {
      text: [], tools: [], cancelled: false, timedOut: '', mcpRefused: false, mcpRevoked: false, result: null,
      notices: [], stdoutText: [], stderr: '', outputBytes: 0, initSeen: false, mcpCheck: false, child: null, finished: Promise.withResolvers(),
    }
    entry.running = turn

    return new Promise((resolve, reject) => {
      let settled = false
      let initTimer = null
      let idleTimer = null
      let graceTimer = null
      let flushTimer = null
      const listWait = new AbortController()
      const finish = async (err, value) => {
        if (settled) return
        settled = true
        clearTimeout(initTimer)
        clearTimeout(idleTimer)
        clearTimeout(graceTimer)
        clearTimeout(flushTimer)
        listWait.abort()
        const cleanup = stopping.get(turn.child)
        if (cleanup) await cleanup
        children.delete(turn.child)
        entry.running = null
        const assistant = turn.text.join('')
        const outcome = err ? 'failed' : (value?.stopReason === 'cancelled' ? 'cancelled' : 'completed')
        if (!disposed && sessions.get(kernelId) === entry) entry.turns.push({ user: userText, assistant, tools: turn.tools, outcome })
        if (err) reject(err); else resolve(value)
        turn.finished.resolve()
      }

      let child
      try {
        child = spawnImpl(command, args, { cwd: entry.cwd || cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'], detached: group })
      } catch (err) { failHealth(err, 'spawn'); finish(err); return }
      turn.child = child
      children.add(child)
      record('spawn', { command, args: args.map(a => (a === body || (m.promptMode === 'arg' && a.includes(body)) ? `<prompt ${body.length} chars>` : a)), restartTurns: restart, cwd: entry.cwd || cwd || '' })
      emit({ sessionId: kernelId, type: 'status', phase: 'working', message: restart ? `stream-json 重开：新进程 + 前 ${restart} 轮摘要（无会话恢复）` : 'stream-json：新进程' })

      const onTimeout = stage => {
        if (turn.timedOut || settled) return
        turn.timedOut = stage
        log.warn?.(`[stream-json] ${m.id}: ${stage} timeout; killing pid ${child.pid}`)
        killTree(child)
      }
      const armIdle = () => {
        clearTimeout(idleTimer)
        idleTimer = setTimeout(() => onTimeout('idle'), m.timeouts.idleMs)
        idleTimer.unref?.()
      }
      initTimer = setTimeout(() => { if (!turn.initSeen) onTimeout('initialize') }, m.timeouts.initializeMs)
      initTimer.unref?.()

      const verifyMcp = async () => {
        if (!entry.mcpServers.length || !m.verifyListed || typeof mcpListed !== 'function') return
        // Asked once (bridge.whenToolsListed): true when the listing happens, false after waitMs or when the turn ends.
        let listed = false
        try {
          listed = Boolean(await mcpListed({ sessionId: kernelId, since: spawnedAt, waitMs: m.timeouts.mcpListedMs, signal: listWait.signal }))
        } catch (err) { turn.mcpRevoked = err?.revoked === true }
        if (listed || settled) return
        turn.mcpRefused = true
        log.warn?.(`[stream-json] ${m.id}: ${turn.mcpRevoked ? 'the session was removed before the CLI fetched tools/list' : `the CLI did not fetch tools/list within ${m.timeouts.mcpListedMs} ms`}; killing the turn`)
        killTree(child)
      }

      const handleOut = out => {
        if (out.kind === 'init') {
          turn.initSeen = true
          clearTimeout(initTimer)
          if (out.sessionId) entry.cliSessionId = out.sessionId
          if (out.model) entry.model = out.model
          if (!turn.mcpCheck) { turn.mcpCheck = true; void verifyMcp() }
        } else if (out.kind === 'event') {
          const e = out.event
          if (e.type === 'text.delta') turn.text.push(e.text)
          if (e.type === 'tool.started') turn.tools.push(e.name)
          emit({ ...e, sessionId: kernelId })
        } else if (out.kind === 'notice') {
          if (out.text) turn.notices.push(clipText(redactText(out.text, redactRe), 400))
          if (turn.notices.length > 20) turn.notices.shift()
        } else if (out.kind === 'result') {
          turn.result = out
          if (out.text && !dialect.anyText && out.ok) {
            turn.text.push(out.text)
            emit({ sessionId: kernelId, type: 'text.delta', text: out.text })
          }
          // The turn is over; the CLI gets exitGraceMs to flush and leave on its own.
          try { child.stdin?.end() } catch {}
          clearTimeout(idleTimer)
          clearTimeout(graceTimer)
          graceTimer = setTimeout(() => killTree(child), m.timeouts.exitGraceMs)
          graceTimer.unref?.()
        }
      }

      const reader = createJsonLineReader({
        maxLineBytes,
        onEvent(obj) {
          entry.lastUpdateAt = Date.now()
          record('agent->client', obj)
          // Any JSON line counts as the handshake when the dialect has no explicit init line before it.
          let outs = []
          try { outs = dialect.handle(obj) } catch (err) { log.warn?.('[stream-json] dialect failed on a line', { error: String(err?.message || err) }) }
          if (!turn.initSeen && !outs.some(o => o.kind === 'init')) handleOut({ kind: 'init', sessionId: '', model: '' })
          for (const o of outs) handleOut(o)
        },
        onText(line) {
          turn.stdoutText.push(clipText(redactText(line, redactRe), 400))
          if (turn.stdoutText.length > 20) turn.stdoutText.shift()
          record('agent-text', { line: clipText(line, 400) })
        },
        onOversize(bytes) {
          log.warn?.(`[stream-json] ${m.id}: dropped one stdout line of ${bytes} bytes (> ${maxLineBytes})`)
          record('agent-oversize', { bytes })
        },
      })

      child.stdout.on('data', chunk => { turn.outputBytes += Buffer.byteLength(chunk); if (!turn.result) armIdle(); reader.push(chunk) })
      child.stderr.on('data', chunk => {
        turn.outputBytes += Buffer.byteLength(chunk)
        turn.stderr = (turn.stderr + String(chunk)).slice(-TAIL_MAX)
        const t = String(chunk).trim()
        if (t) log.warn?.('[stream-json] agent stderr', { harness: m.id, text: redactText(t, redactRe).slice(0, 400) })
      })
      child.stdin.on('error', err => log.warn?.('[stream-json] agent stdin closed', { error: String(err?.message || err) }))
      child.once('error', err => {
        if (settled) return
        failHealth(err, 'spawn')
        finish(err)
      })
      const onExitCode = (exitCode, sig) => {
        if (settled) return
        reader.end()
        record('exit', { exitCode, signal: sig })
        const stderr = redactText(turn.stderr.trim(), redactRe)
        const tail = [...turn.notices, ...turn.stdoutText].join('\n')
        if (turn.cancelled) { finish(null, { stopReason: 'cancelled', usage: null }); return }
        if (turn.mcpRefused) {
          const err = Object.assign(new Error(`${m.id}: the CLI did not fetch tools/list from the session's MCP server within ${m.timeouts.mcpListedMs} ms; refusing to run without tools`), { code: 'HARNESS_MCP_NOT_LISTED' })
          // A session removed meanwhile says nothing about the harness.
          if (!turn.mcpRevoked) failHealth(err, 'mcp')
          finish(err)
          return
        }
        if (turn.timedOut) {
          const ms = turn.timedOut === 'idle' ? m.timeouts.idleMs : m.timeouts.initializeMs
          const what = turn.timedOut === 'idle' ? 'printed nothing' : 'sent no init line'
          const detail = [stderr, tail].filter(Boolean).join('\n')
          const err = timeoutError(`${m.id}: ${m.command} ${what} for ${ms} ms (${turn.timedOut}); process killed${detail ? `: ${clipText(detail, 300)}` : ''}`, { stage: turn.timedOut, exitCode, signal: sig, stderr: detail.slice(-TAIL_MAX) })
          // Never started (no init line): the harness is not usable as is (login prompt, hung start) → health.
          if (turn.timedOut === 'initialize' || classifyHarnessAvailability(err).state === 'needs-auth') failHealth(err, turn.timedOut)
          finish(err)
          return
        }
        const r = turn.result
        if (r && r.ok) {
          setHealth('available', `一次 stream-json 回合完成（${[agentInfo?.name || m.id, agentInfo?.version].filter(Boolean).join(' ')}）`, 'prompt')
          finish(null, { stopReason: r.stopReason || 'end_turn', usage: m.capabilities.usage ? r.usage || null : null })
          return
        }
        const detail = [stderr, tail].filter(Boolean).join('\n')
        const reason = r
          ? (r.error || 'the CLI reported an error result')
          : `process exited (code=${exitCode} signal=${sig}) without a result event${detail ? `: ${clipText(detail, 300)}` : ''}`
        const err = turnError(`${m.id}: ${reason}`, { exitCode, signal: sig, stderr: [stderr, tail].filter(Boolean).join('\n').slice(-TAIL_MAX), result: r ? { error: r.error } : null })
        // Auth / missing binary, or a CLI that died before its init line, is the harness's state; a model or tool
        // error inside a started turn is not.
        const avail = classifyHarnessAvailability(err).state
        if (avail === 'needs-auth' || avail === 'not-installed' || !turn.initSeen) failHealth(err, turn.initSeen ? 'prompt' : 'initialize')
        finish(err)
      }
      child.once('close', onExitCode)
      child.once('exit', (exitCode, sig) => {
        if (settled) return
        clearTimeout(graceTimer)
        flushTimer = setTimeout(() => {
          killTree(child, { force: true })
          child.stdin?.destroy()
          child.stdout?.destroy()
          child.stderr?.destroy()
          onExitCode(exitCode, sig)
        }, EXIT_FLUSH_MS)
      })

      if (m.promptMode === 'stdin') {
        try { child.stdin.end(body) } catch {}
      } else {
        try { child.stdin.end() } catch {}
      }
    })
  }

  return {
    id: m.id,
    protocol: 'stream-json',
    get usageScope() { return USAGE_SCOPES.turn },
    manifest: m,
    get agentInfo() { return agentInfo },
    get agentCapabilities() { return null },
    get models() { return [] },
    get pid() { for (const c of children) if (c.pid) return c.pid; return null },
    health: () => ({ ...health }),
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    start,
    /** #229 True when the installed CLI was replaced since its version was read (the next start() reads it again). */
    checkInstall,
    /** #242 Check local install and run `--version` handshake to verify the updated CLI launches cleanly. */
    async verifyCurrentInstall() {
      if (disposed) {
        const error = `${m.id}: adapter disposed`
        return { rotated: false, ok: false, version: '', error, preflight: { state: 'failed', at: Date.now(), error } }
      }
      const rotated = checkInstall()
      // Always re-run version probe after an explicit update so a broken binary is caught immediately.
      agentInfo = null
      try {
        const info = await start()
        return { rotated, ok: true, version: String(info?.version || ''), error: '', preflight: { state: 'ok', at: Date.now(), error: '' } }
      } catch (err) {
        const error = String(err?.message || err).slice(0, 300)
        return { rotated, ok: false, version: '', error, preflight: { state: 'failed', at: Date.now(), error } }
      }
    },
    /** #242 Active stream-json turns or version probes currently running. */
    busySummary() {
      let calls = starting ? 1 : 0
      for (const e of sessions.values()) if (e.running) calls += 1
      if (calls === 0 && children.size > 0) calls = children.size
      return { busy: calls > 0, calls, stops: 0, drainingCalls: 0, drainingStops: 0, totalCalls: calls, totalStops: 0 }
    },
    async detect() {
      try { const info = await start(); return { installed: true, version: String(info.version || '') } } catch (err) {
        log.warn?.('[stream-json] detect failed', { harness: m.id, error: String(err?.message || err) })
        return { installed: false, version: '' }
      }
    },
    createSession,
    setModel,
    prompt,
    getSessionLastActivity(sessionId) {
      return Number(sessions.get(String(sessionId))?.lastUpdateAt || 0)
    },
    getSessionProcessInfo(sessionId) {
      const entry = sessions.get(String(sessionId))
      const turn = entry?.running
      if (!turn?.child) return null
      return {
        pid: isOwnChild(turn.child) ? turn.child.pid : null,
        includeRoot: true,
        cwd: entry.cwd || cwd || '',
        shared: false,
        otherCwds: [],
        beforeKeys: null,
        sessionEngineKeys: null,
        ioBytes: Number(turn.outputBytes || 0),
      }
    },
    getSessionModel,
    /** Restart semantics: what the next prompt of this session will carry (tests, diagnostics). */
    sessionTurns(sessionId) { return (sessions.get(String(sessionId))?.turns || []).map(t => ({ ...t, tools: [...t.tools] })) },
    async compact() {
      return { command: '', stopReason: '', usage: null, unsupported: true, reason: `${m.id}: stream-json keeps no live session to compact; capabilities.compaction is what the CLI declares it does by itself` }
    },
    checkKernelMcp() {
      try { checkMcp([{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/probe', headers: [] }]); return true } catch (err) { failHealth(err, 'mcp'); return false }
    },
    recordFailure(err, stage = 'probe') { failHealth(err, stage) },
    discardSession(sessionId) {
      const e = sessions.get(String(sessionId))
      if (!e) return false
      if (e.running) { e.running.cancelled = true; if (e.running.child) killTree(e.running.child) }
      sessions.delete(String(sessionId))
      return true
    },
    async cancel(sessionId) {
      const e = sessions.get(String(sessionId))
      const t = e?.running
      if (!t || !t.child) return
      t.cancelled = true
      killTree(t.child)
      await t.finished.promise
    },
    async dispose() {
      disposed = true
      const waits = []
      for (const c of children) {
        if (alive(c)) waits.push(new Promise(r => { c.once('close', r); const t = setTimeout(r, m.timeouts.exitGraceMs + 1000); t.unref?.() }))
        for (const e of sessions.values()) if (e.running?.child === c) e.running.cancelled = true
        waits.push(killTree(c))
      }
      await Promise.all(waits)
      sessions.clear()
      agentInfo = null
    },
  }
}
