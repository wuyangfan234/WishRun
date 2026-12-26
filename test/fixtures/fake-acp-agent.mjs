// A real ACP agent process for adapter tests: JSON-RPC 2.0 over stdio, one frame per line. Not a test file.
//
// Env:
//   FAKE_ACP_LOG          append every frame received from the client (one JSON line each)
//   FAKE_ACP_CANCEL_DELAY_MS  delay the original prompt's cancelled response, as with a remote gateway
//   FAKE_ACP_CANCEL_RELEASE_FILE  deterministic alternative to FAKE_ACP_CANCEL_DELAY_MS: hold the cancelled response
//                         until this file exists (combine with FAKE_ACP_CANCEL_USAGE=1 to attach sample usage)
//   FAKE_ACP_CANCEL_USAGE "1" → include sample usage on delayed/gated cancelled responses
//   FAKE_ACP_BUSY_REJECT_COUNT  positive integer N: on session/cancel with FAKE_ACP_BUSY_FILE, reject the next N
//                         session/resume calls with session_busy before clearing the busy file (deterministic
//                         alternative to the 300ms timer)
//   FAKE_ACP_IGNORE_CANCEL  owner = ignore in the prompt's process, always = gateway stays busy across restarts
//   FAKE_ACP_CAPS         JSON agentCapabilities for initialize (default: resume supported, no load, no http MCP)
//   FAKE_ACP_RESUME_FAIL  "1" → session/resume answers with an error
//   FAKE_ACP_LIST         "1" → on session/new, POST tools/list to every HTTP mcpServers entry before answering
//   FAKE_ACP_LIST_SKIP    path of a counter file: the first N (file content, default 1) session/new calls skip the
//                         listing — models an agent that came up without its MCP servers
//   FAKE_ACP_MODES        JSON availableModes returned by session/new (default: none)
//   FAKE_ACP_PROMPT_ERROR_FILE  while this file exists, every ordinary session/prompt answers a JSON-RPC error whose
//                         message is the file's content (models a provider refusing the turn, e.g. quota exhausted)
//   FAKE_ACP_PROMPT_ANSWER_FILE  one shot: the next ordinary session/prompt is answered as the file's content says,
//                         then the file is removed. `no-stop-reason` (success without a stopReason) and
//                         `unknown-execution` (Hermes' JSON-RPC error for a turn whose outcome is unknown) leave the turn
//                         on in the gateway: with FAKE_ACP_BUSY_FILE its session is marked busy (FAKE_ACP_HANG_STATE) as
//                         for a "hang" prompt. `admitted-turn-failed` is Hermes' terminal error for an admitted turn that
//                         failed; nothing stays busy.
//   FAKE_ACP_BUSY_FILE    models a backend that outlives the process (Hermes' gateway): a "hang" prompt marks its
//                         session busy in this file, session/cancel (from any process) clears it, and session/resume
//                         of a busy session answers `session_busy` until then
//   FAKE_ACP_GATEWAY      "1" → Hermes v1.0.4 semantics for the busy file: session/resume and session/load of a
//                         session whose turn is still running or queued answer success (no running/pending state in
//                         the reply; logged as `resume-while-busy`), and session/cancel only reaches the prompt this
//                         process admitted itself — a cancel from another process leaves the gateway turn running
//   FAKE_ACP_HANG_STATE   gateway state a "hang" prompt records next to its session id (default running; queued)
//   FAKE_ACP_HANG_COMPACT "1" → /compact and /compress never answer (until session/cancel); with FAKE_ACP_BUSY_FILE
//                         the session is marked busy like a "hang" prompt
//   FAKE_ACP_HANG_SLASH_MODEL "1" → a /model slash prompt never answers and marks the session busy the same way
//   FAKE_ACP_HANG_FILE    while this file exists, every ordinary session/prompt behaves like a "hang" prompt (for
//                         callers whose prompt text the test does not choose: memory tidy-up, harness probes)
//
//   FAKE_ACP_PICKER       "1" → session/set_config_option also serves the model picker (FAKE_ACP_EFFORT=1 implies it):
//                         a pick containing FAKE_ACP_REJECT_MODEL fails as Hermes' model_resolution_failed, one
//                         containing FAKE_ACP_MISMATCH_MODEL changes nothing, one containing FAKE_ACP_DEFER_MODEL is
//                         held for the next turn (Hermes' deferred-pick notice, nothing changes), and one containing
//                         FAKE_ACP_GUARD_MODEL first raises Hermes' guarded-model card (model-confirm-*) and switches
//                         only on "allow_once", else fails as model_switch_cancelled (the slash /model path likewise)
//   FAKE_ACP_EFFORT_REPLY how set_config_option(reasoning_effort) answers: "list" (default) the option list, "empty"
//                         `{}` with no update, "notify" `{}` after a config_option_update, "no-option" a list without
//                         the effort option, "blank" a list whose effort currentValue is ""
//   FAKE_ACP_EFFORT_STALE "1" → a set effort is not applied (the readback keeps the old level)
//   FAKE_ACP_EFFORT_PROFILE  level a Hermes `default` reset reads back (the profile's level in force; default "default")
//
//   FAKE_ACP_VERSION      agentInfo.version of initialize (default 1.2.3); when set, an echo answer carries `v=<version>`
//   FAKE_ACP_VERSION_FILE  the version is read once at start from this file's `version: x.y.z` line (an ACP wrapper
//                         that runs the CLI it was handed: #229 companion); FAKE_ACP_VERSION_ENV names the
//                         environment variable that holds the file's path instead (CLAUDE_CODE_EXECUTABLE, CODEX_PATH)
//   FAKE_ACP_PROTOCOL_VERSION  protocolVersion of initialize (default 1)
//   FAKE_ACP_INIT_ERROR   initialize answers a JSON-RPC error with this message (a CLI that needs a login)
//   FAKE_ACP_INIT_ERROR_FILE  while this file exists, initialize answers a JSON-RPC error with its content
//   FAKE_ACP_INIT_UNTIL_FILE  initialize waits until this file exists before answering or failing
//   FAKE_ACP_EXIT_AT_START  exit at once with this code after writing "fake-acp: cannot start" to stderr
//   FAKE_ACP_LATE_CONFIG  "1" → an "until=" turn announces its session's model list again (config_option_update) right
//                         before it answers: what a process still finishing a turn can send after it was replaced
//
// Prompts: text containing "ready=<path>" atomically writes that file when the prompt is admitted (can pair with
// "until=<path>" or "hang"); text containing "until=<path>" echoes once that file exists (deterministic test gate);
// legacy "slow<ms>" echoes after that many ms (prefer ready=/until= to avoid wall-clock races);
// text containing "hang" never answers (until session/cancel); "perm" first asks session/request_permission
// and echoes the chosen option; "twoallow" / "qaperm" ask ordinary approvals with two allow_once options / with
// question+choices tool arguments; "execperm" asks a Hermes exec approval (perm-check-*), "clarify" a Hermes clarify card
// (two answers + Skip; "clarify-open" only Skip, "clarify-noskip" answers only), "modelwarn" Hermes' guarded-model card,
// and "elicit" an elicitation/create form (Hermes clarify for a client that declared elicitation.form), each echoing
// the answer; anything else echoes `pid=<pid> echo:<text>`.
// "agentturn=<path>" models Kimi Code's agent-started turn (#339): the prompt ends on a tool call, and one stdout write
// carries its end_turn, the first frames of a turn no prompt owns, and only then the answered turn's usage_update. Until
// <path> exists the session refuses every session/prompt with turn.agent_busy and ignores session/cancel; then the turn
// finishes its tool, thinks, says "trail-end" and sends the usage_update that ends every Kimi turn.
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

if (process.env.FAKE_ACP_EXIT_AT_START) {
  process.stderr.write('fake-acp: cannot start\n')
  process.exit(Number(process.env.FAKE_ACP_EXIT_AT_START) || 1)
}
const versionFile = process.env.FAKE_ACP_VERSION_FILE || (process.env.FAKE_ACP_VERSION_ENV ? process.env[process.env.FAKE_ACP_VERSION_ENV] || '' : '')
let fileVersion = ''
if (versionFile) { try { fileVersion = (/version:\s*(\S+)/.exec(readFileSync(versionFile, 'utf8')) || [])[1] || '' } catch {} }
const declaredVersion = fileVersion || process.env.FAKE_ACP_VERSION || ''
const logFile = process.env.FAKE_ACP_LOG || ''
const busyFile = process.env.FAKE_ACP_BUSY_FILE || ''
// Renamed into place, so whoever sees the file also finds the session in it (#436).
const markBusy = text => {
  const tmp = `${busyFile}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, busyFile)
}
const busyState = () => (busyFile && existsSync(busyFile) ? readFileSync(busyFile, 'utf8') : '').split(':')
const isBusy = sid => Boolean(sid) && busyState()[0] === sid
const gatewayMode = process.env.FAKE_ACP_GATEWAY === '1'
// A gateway mounts a session even while its turn runs or queues; record that it did, for the tests' evidence.
const mountedWhileBusy = (method, sid) => {
  if (logFile) appendFileSync(logFile, JSON.stringify({ pid: process.pid, method: 'resume-while-busy', id: null, params: { via: method, sessionId: sid, state: busyState()[1] || 'running' }, result: null }) + '\n')
}
const caps = process.env.FAKE_ACP_CAPS ? JSON.parse(process.env.FAKE_ACP_CAPS) : { loadSession: false, sessionCapabilities: { resume: {} }, mcpCapabilities: {} }
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
const text = (sessionId, t) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } })

let seq = 0
let nextOwnId = 1000
const waiting = new Map() // our request id -> resolve
const held = new Map() // sessionId -> prompt request id
const agentTurns = new Set() // sessions running a turn no prompt owns (agentturn=)
const sessionModels = new Map() // sessionId -> { currentModelId, currentEffort, availableModels }

// A request to the client; `onResult` gets its result.
function ask(method, params, onResult) {
  const id = nextOwnId++
  waiting.set(id, onResult)
  send({ jsonrpc: '2.0', id, method, params })
}
// Hermes' guarded-model card (acp_adapter/gateway_server.py _model_confirmer): switch only on "allow_once".
function confirmModel(sessionId, model, done) {
  ask('session/request_permission', {
    sessionId,
    toolCall: {
      toolCallId: `model-confirm-${nextOwnId}`, title: `Model Selection Warning: ${model}`, kind: 'other', status: 'pending',
      rawInput: { model, provider: 'demo-provider', guards: ['cost'] },
    },
    options: [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Switch anyway' },
      { optionId: 'deny', kind: 'reject_once', name: 'Cancel' },
    ],
  }, result => done(result?.outcome?.outcome === 'selected' && result.outcome.optionId === 'allow_once'))
}

function buildConfigOptions(st) {
  const opts = []
  if (st.availableModels.length || st.currentModelId) {
    opts.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: st.currentModelId,
      options: st.availableModels.map(m => ({ value: m.modelId || m.id, name: m.name || m.modelId || m.id })),
    })
  }
  if (process.env.FAKE_ACP_EFFORT === '1') {
    opts.push({
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: st.currentEffort || 'default',
      options: ['default', 'low', 'medium', 'high', 'xhigh'].map(v => ({ value: v, name: v })),
    })
  }
  return opts
}

const rl = createInterface({ input: process.stdin })

if (process.env.FAKE_ACP_IGNORE_SIGTERM === '1') {
  process.on('SIGTERM', () => {})
}
if (process.env.FAKE_ACP_IGNORE_STDIN_EOF === '1') {
  setInterval(() => {}, 60000)
}
const selfExitDelayMs = Number(process.env.FAKE_ACP_SELF_EXIT_DELAY_MS || '0')
if (selfExitDelayMs > 0) {
  rl.on('close', () => {
    setTimeout(() => {
      if (process.env.FAKE_ACP_FLUSH_FILE) {
        writeFileSync(process.env.FAKE_ACP_FLUSH_FILE, `flushed:${process.pid}`)
      }
      process.exit(0)
    }, selfExitDelayMs)
  })
}

rl.on('line', line => {
  if (!line.trim()) return
  const f = JSON.parse(line)
  if (logFile) appendFileSync(logFile, JSON.stringify({ pid: process.pid, method: f.method ?? null, id: f.id ?? null, params: f.params ?? null, result: f.result ?? null }) + '\n')
  if (f.id !== undefined && f.method === undefined) { waiting.get(f.id)?.(f.result); waiting.delete(f.id); return }
  const reply = result => send({ jsonrpc: '2.0', id: f.id, result })
  const fail = message => send({ jsonrpc: '2.0', id: f.id, error: { code: -32000, message } })
  switch (f.method) {
    case 'initialize': {
      if (process.env.FAKE_ACP_HANG_INIT === '1') return
      const finishInit = () => {
        const errFile = process.env.FAKE_ACP_INIT_ERROR_FILE
        const initErr = (errFile && existsSync(errFile)) ? readFileSync(errFile, 'utf8').trim() : (process.env.FAKE_ACP_INIT_ERROR || '')
        if (initErr) return fail(initErr)
        return reply({ protocolVersion: Number(process.env.FAKE_ACP_PROTOCOL_VERSION) || 1, agentInfo: { name: 'fake-acp', version: declaredVersion || '1.2.3' }, agentCapabilities: caps })
      }
      const initGate = process.env.FAKE_ACP_INIT_UNTIL_FILE
      if (initGate && !existsSync(initGate)) {
        const timer = setInterval(() => {
          if (rl.closed) return clearInterval(timer)
          if (!existsSync(initGate)) return
          clearInterval(timer)
          finishInit()
        }, 15)
        return
      }
      return finishInit()
    }
    case 'session/new': {
      if (process.env.FAKE_ACP_HANG_NEW === '1') return
      const sessionId = `fake-${process.pid}-${++seq}`
      const modes = process.env.FAKE_ACP_MODES ? { currentModeId: 'default', availableModes: JSON.parse(process.env.FAKE_ACP_MODES) } : undefined
      let extra = {}
      if (process.env.FAKE_ACP_MODELS) {
        const parsedModels = JSON.parse(process.env.FAKE_ACP_MODELS)
        const st = {
          currentModelId: String(parsedModels.currentModelId || ''),
          currentEffort: String(parsedModels.currentEffort || 'default'),
          availableModels: Array.isArray(parsedModels.availableModels) ? parsedModels.availableModels : [],
        }
        sessionModels.set(sessionId, st)
        extra = {
          models: { currentModelId: st.currentModelId, availableModels: st.availableModels },
          configOptions: buildConfigOptions(st),
        }
      }
      const answer = () => {
        const result = { sessionId, ...(modes ? { modes } : {}), ...extra }
        if (process.env.FAKE_ACP_COMMANDS) {
          const availableCommands = JSON.parse(process.env.FAKE_ACP_COMMANDS).map(name => ({ name: String(name), description: '' }))
          const note = { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands } } }
          // FAKE_ACP_COMMANDS_SAME_WRITE=1: reply and notification in one stdout write (one chunk on the client side),
          // the shape that loaded machines produce and that used to lose the commands before session registration.
          if (process.env.FAKE_ACP_COMMANDS_SAME_WRITE === '1') {
            const notes = [note]
            if (process.env.FAKE_ACP_EARLY_CONFIG) {
              notes.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: JSON.parse(process.env.FAKE_ACP_EARLY_CONFIG) } } })
            }
            process.stdout.write([{ jsonrpc: '2.0', id: f.id, result }, ...notes].map(fr => JSON.stringify(fr) + '\n').join(''))
            return
          }
          reply(result)
          send(note)
          return
        }
        reply(result)
      }
      if (process.env.FAKE_ACP_LIST !== '1') return answer()
      const skipFile = process.env.FAKE_ACP_LIST_SKIP
      if (skipFile && existsSync(skipFile)) {
        const left = Number(readFileSync(skipFile, 'utf8') || '1')
        if (left > 0) { writeFileSync(skipFile, String(left - 1)); return answer() }
      }
      const http = (f.params.mcpServers || []).filter(m => m.type === 'http')
      Promise.all(http.map(m => fetch(m.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }).catch(() => null)))
        .then(answer)
      return
    }
    case 'session/set_mode':
      return reply({})
    case 'session/set_config_option': {
      const sid = f.params?.sessionId
      const st = sessionModels.get(sid)
      if (!st || (process.env.FAKE_ACP_EFFORT !== '1' && process.env.FAKE_ACP_PICKER !== '1')) {
        return send({ jsonrpc: '2.0', id: f.id, error: { code: -32601, message: 'set_config_option unsupported' } })
      }
      const rpcError = details => send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: 'Internal error', data: { details } } })
      const answer = () => {
        const configOptions = buildConfigOptions(st)
        update(sid, { sessionUpdate: 'config_option_update', configOptions })
        reply({ configOptions })
      }
      if (f.params?.configId === 'model') {
        const value = String(f.params.value || '')
        const hit = name => process.env[name] && value.includes(process.env[name])
        if (hit('FAKE_ACP_REJECT_MODEL')) return rpcError('model_resolution_failed')
        if (hit('FAKE_ACP_MISMATCH_MODEL')) return answer()
        if (hit('FAKE_ACP_DEFER_MODEL')) {
          text(sid, `${value} applies from your next message.\n`)
          return answer()
        }
        if (hit('FAKE_ACP_GUARD_MODEL')) {
          return confirmModel(sid, value, ok => {
            if (!ok) return rpcError('model_switch_cancelled')
            st.currentModelId = value
            answer()
          })
        }
        st.currentModelId = value
        return answer()
      }
      if (f.params?.configId === 'reasoning_effort') {
        const value = String(f.params.value || 'default')
        if (process.env.FAKE_ACP_EFFORT_STALE !== '1') {
          st.currentEffort = value === 'default' ? (process.env.FAKE_ACP_EFFORT_PROFILE || 'default') : value
        }
        const mode = process.env.FAKE_ACP_EFFORT_REPLY || 'list'
        if (mode === 'empty') return reply({})
        if (mode === 'notify') {
          update(sid, { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(st) })
          return reply({})
        }
        if (mode === 'no-option') return reply({ configOptions: buildConfigOptions(st).filter(o => o.id !== 'reasoning_effort') })
        if (mode === 'blank') return reply({ configOptions: buildConfigOptions(st).map(o => o.id === 'reasoning_effort' ? { ...o, currentValue: '' } : o) })
      }
      return answer()
    }
    case 'session/resume':
      if (isBusy(f.params.sessionId) && gatewayMode) mountedWhileBusy('session/resume', f.params.sessionId)
      else if (isBusy(f.params.sessionId)) {
        const rejectMatch = /^reject=(\d+)$/.exec(busyState()[1] || '')
        if (rejectMatch) {
          const left = Number(rejectMatch[1])
          if (left <= 1) rmSync(busyFile, { force: true })
          else markBusy(`${f.params.sessionId}:reject=${left - 1}`)
        }
        return send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: 'Internal error', data: { details: 'session_busy' } } })
      }
      if (process.env.FAKE_ACP_RESUME_FAIL === '1') return fail('no such session')
      text(f.params.sessionId, 'HISTORY-REPLAY') // Hermes' resume replays history too (evidence/k6/20261209-k6-1-g13)
      return reply({})
    case 'session/load':
      if (isBusy(f.params.sessionId) && gatewayMode) mountedWhileBusy('session/load', f.params.sessionId)
      // History replay, as the spec has load do: these belong to earlier turns, not to the current run.
      update(f.params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old prompt' } })
      text(f.params.sessionId, 'HISTORY-REPLAY')
      if (process.env.FAKE_ACP_HANG_LOAD === '1' || (process.env.FAKE_ACP_HANG_LOAD_FILE && existsSync(process.env.FAKE_ACP_HANG_LOAD_FILE))) return
      return reply({})
    case 'session/cancel': {
      const ignore = process.env.FAKE_ACP_IGNORE_CANCEL
      if (ignore === 'always' || (ignore === 'owner' && held.has(f.params.sessionId))) return
      // Hermes cancels only the admission this process holds; a foreign turn keeps running.
      if (gatewayMode && !held.has(f.params.sessionId)) return
      if (isBusy(f.params.sessionId)) {
        const rejectCount = Number(process.env.FAKE_ACP_BUSY_REJECT_COUNT || '0')
        if (Number.isInteger(rejectCount) && rejectCount > 0) markBusy(`${f.params.sessionId}:reject=${rejectCount}`)
        else setTimeout(() => rmSync(busyFile, { force: true }), 300) // settles a moment later
      }
      const id = held.get(f.params.sessionId)
      if (id !== undefined) {
        held.delete(f.params.sessionId)
        const delay = Number(process.env.FAKE_ACP_CANCEL_DELAY_MS)
        const releaseFile = process.env.FAKE_ACP_CANCEL_RELEASE_FILE || ''
        const withUsage = delay > 0 || process.env.FAKE_ACP_CANCEL_USAGE === '1'
        const answer = () => send({ jsonrpc: '2.0', id, result: {
          stopReason: 'cancelled', ...(withUsage ? { usage: { inputTokens: 11, outputTokens: 3 } } : {}),
        } })
        if (releaseFile) {
          const timer = setInterval(() => {
            if (rl.closed) return clearInterval(timer)
            if (!existsSync(releaseFile)) return
            clearInterval(timer)
            answer()
          }, 15)
        } else if (delay > 0) setTimeout(() => { if (!rl.closed) answer() }, delay)
        else answer()
      }
      return
    }
    case 'session/prompt': {
      const sid = f.params.sessionId
      const t = f.params.prompt.map(p => p.text || '').join('')
      if (agentTurns.has(sid)) {
        return send({ jsonrpc: '2.0', id: f.id, error: { code: -32600, message: 'Invalid request: another turn is already in progress', data: { code: 'turn.agent_busy' } } })
      }
      const ready = /ready=(\S+)/.exec(t)
      if (ready) {
        const tmp = `${ready[1]}.${process.pid}.tmp`
        writeFileSync(tmp, String(process.pid))
        renameSync(tmp, ready[1])
      }
      const hangBusy = () => {
        held.set(sid, f.id)
        if (busyFile) markBusy(process.env.FAKE_ACP_HANG_STATE ? `${sid}:${process.env.FAKE_ACP_HANG_STATE}` : sid)
      }
      if (process.env.FAKE_ACP_HANG_SLASH_MODEL === '1' && /^\/model(?:\s|$)/.test(t.trim())) return hangBusy()
      if (process.env.FAKE_ACP_SLASH_MODEL === '1' && /^\/model(?:\s|$)/.test(t.trim())) {
        const st = sessionModels.get(sid) || { currentModelId: 'default:m0', currentEffort: 'default', availableModels: [] }
        const arg = t.trim().slice('/model'.length).trim()
        if (!arg) {
          text(sid, `Current model: ${st.currentModelId}\n`)
          return reply({ stopReason: 'end_turn' })
        }
        const mProv = /^(.*?)\s+--provider\s+(\S+)$/.exec(arg)
        const bareModel = mProv ? mProv[1].trim() : arg
        const prov = mProv ? mProv[2].trim() : ''
        if (process.env.FAKE_ACP_REJECT_MODEL && bareModel.includes(process.env.FAKE_ACP_REJECT_MODEL)) {
          return send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: 'Internal error', data: { details: 'model_resolution_failed' } } })
        }
        if (process.env.FAKE_ACP_GUARD_MODEL && bareModel.includes(process.env.FAKE_ACP_GUARD_MODEL)) {
          return confirmModel(sid, bareModel, ok => {
            if (!ok) {
              text(sid, 'Model switch cancelled.\n')
              return reply({ stopReason: 'end_turn' })
            }
            st.currentModelId = prov ? `${prov}:${bareModel}` : bareModel
            sessionModels.set(sid, st)
            update(sid, { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(st) })
            text(sid, `Model switched to: ${bareModel}\n${prov ? `Provider: ${prov}\n` : ''}`)
            reply({ stopReason: 'end_turn' })
          })
        }
        if (process.env.FAKE_ACP_DEFER_MODEL && bareModel.includes(process.env.FAKE_ACP_DEFER_MODEL)) {
          text(sid, `${bareModel} applies from your next message.\n`)
          return reply({ stopReason: 'end_turn' })
        }
        if (process.env.FAKE_ACP_MISMATCH_MODEL && bareModel.includes(process.env.FAKE_ACP_MISMATCH_MODEL)) {
          // Pretend to succeed without changing currentModelId (must be caught by readback!)
          text(sid, `Model switched to: ${st.currentModelId}\n`)
          update(sid, { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(st) })
          return reply({ stopReason: 'end_turn' })
        }
        st.currentModelId = prov ? `${prov}:${bareModel}` : bareModel
        sessionModels.set(sid, st)
        update(sid, { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(st) })
        text(sid, `Model switched to: ${bareModel}\n${prov ? `Provider: ${prov}\n` : ''}`)
        return reply({ stopReason: 'end_turn' })
      }
      if (/^\/(?:compact|compress)(?:\s|$)/i.test(t.trim())) {
        update(sid, { sessionUpdate: 'compaction_update', status: 'in_progress' })
        if (process.env.FAKE_ACP_HANG_COMPACT === '1') return hangBusy()
        update(sid, { sessionUpdate: 'compaction_update', status: 'completed' })
        text(sid, `compacted:${t.trim()}`)
        return reply({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } })
      }
      const answerFile = process.env.FAKE_ACP_PROMPT_ANSWER_FILE
      if (answerFile && existsSync(answerFile)) {
        const answer = readFileSync(answerFile, 'utf8').trim()
        rmSync(answerFile, { force: true })
        const rpcError = details => send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: 'Internal error', data: { details } } })
        if (answer === 'admitted-turn-failed') return rpcError('admitted_turn_failed')
        if (busyFile) markBusy(process.env.FAKE_ACP_HANG_STATE ? `${sid}:${process.env.FAKE_ACP_HANG_STATE}` : sid)
        text(sid, 'working on it')
        if (answer === 'no-stop-reason') return reply({})
        return rpcError('unknown_execution: do not resend accepted input; a turn in this session was lost when the gateway restarted and its outcome is unknown')
      }
      const promptErrorFile = process.env.FAKE_ACP_PROMPT_ERROR_FILE
      if (promptErrorFile && existsSync(promptErrorFile)) {
        return send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: readFileSync(promptErrorFile, 'utf8') } })
      }
      if (t.includes('hang') || (process.env.FAKE_ACP_HANG_FILE && existsSync(process.env.FAKE_ACP_HANG_FILE))) {
        held.set(sid, f.id)
        if (busyFile) markBusy(process.env.FAKE_ACP_HANG_STATE ? `${sid}:${process.env.FAKE_ACP_HANG_STATE}` : sid)
        text(sid, 'working on it')
        return
      }
      const echo = label => result => {
        const o = result?.outcome
        text(sid, `${label}:${o ? (o.outcome === 'selected' ? o.optionId : o.outcome) : `${result?.action}${result?.content ? JSON.stringify(result.content) : ''}`}`)
        reply({ stopReason: 'end_turn' })
      }
      if (t.includes('execperm')) {
        // Hermes' dangerous-command approval (acp_adapter/permissions.py).
        return ask('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'perm-check-1', title: 'list files: ls', kind: 'execute', status: 'pending', rawInput: { command: 'ls', description: 'list files' } },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'allow_session', kind: 'allow_always', name: 'Allow for session' },
            { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always' },
            { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
          ],
        }, echo('permission'))
      }
      if (t.includes('twoallow')) {
        // An ordinary command approval of another engine that offers two allow_once grants.
        return ask('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'call-2a', title: 'Bash: ls', kind: 'execute', rawInput: { command: 'ls' } },
          options: [
            { optionId: 'run-a', kind: 'allow_once', name: 'Run' },
            { optionId: 'run-b', kind: 'allow_once', name: 'Run in sandbox' },
            { optionId: 'no', kind: 'reject_once', name: 'Deny' },
          ],
        }, echo('permission'))
      }
      if (t.includes('qaperm')) {
        // An ordinary tool approval whose arguments happen to be a question and choices (a survey tool).
        return ask('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'call-qa', title: 'post_poll', kind: 'other', rawInput: { question: 'Lunch?', choices: ['a', 'b'] } },
          options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
        }, echo('permission'))
      }
      if (t.includes('clarify')) {
        // Hermes' clarify card for a client without form elicitation (acp_adapter/elicitation.py).
        const choices = t.includes('clarify-open') ? [] : ['Use PostgreSQL', 'Use SQLite']
        const options = choices.map((name, i) => ({ optionId: `choice-${i}`, kind: 'allow_once', name }))
        if (!t.includes('clarify-noskip')) options.push({ optionId: 'skip', kind: 'reject_once', name: 'Skip' })
        return ask('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'clarify-p1', title: 'Which database?', kind: 'other', status: 'pending', rawInput: { question: 'Which database?', choices } },
          options,
        }, echo('clarify'))
      }
      if (t.includes('modelwarn')) return confirmModel(sid, 'demo:7b', ok => { text(sid, `modelwarn:${ok ? 'switched' : 'kept'}`); reply({ stopReason: 'end_turn' }) })
      if (t.includes('elicit')) {
        return ask('elicitation/create', {
          sessionId: sid, mode: 'form', message: 'Which database?',
          requestedSchema: { type: 'object', properties: { answer: { type: 'string', enum: ['Use PostgreSQL', 'Use SQLite'] } }, required: ['answer'] },
        }, echo('elicitation'))
      }
      if (t.includes('perm')) {
        const id = nextOwnId++
        waiting.set(id, result => {
          const o = result?.outcome
          text(sid, `permission:${o?.outcome === 'selected' ? o.optionId : o?.outcome}`)
          reply({ stopReason: 'end_turn' })
        })
        send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-1', title: 'write greet.js', kind: 'edit' },
          options: [
            { optionId: 'opt-always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'opt-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once' },
          ],
        } })
        return
      }
      const promptUsage = process.env.FAKE_ACP_PROMPT_USAGE
        ? JSON.parse(process.env.FAKE_ACP_PROMPT_USAGE)
        : { inputTokens: 3, outputTokens: 4 }
      const answerEcho = () => {
        text(sid, `pid=${process.pid}${declaredVersion ? ` v=${declaredVersion}` : ''} echo:${t}`)
        reply({ stopReason: 'end_turn', usage: promptUsage })
      }
      const agentTurn = /agentturn=(\S+)/.exec(t)
      if (agentTurn) {
        const write = frames => process.stdout.write(frames.map(fr => JSON.stringify(fr) + '\n').join(''))
        const note = u => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } })
        const say = (kind, value) => note({ sessionUpdate: kind, content: { type: 'text', text: value } })
        const usage = note({ sessionUpdate: 'usage_update', used: 10, size: 100 })
        agentTurns.add(sid)
        write([
          say('agent_message_chunk', 'lead;'),
          note({ sessionUpdate: 'tool_call', toolCallId: '1:a', title: 'Bash', rawInput: { command: 'find /' } }),
          note({ sessionUpdate: 'tool_call_update', toolCallId: '1:a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] }),
          { jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } },
          say('agent_message_chunk', 'trail-1;'),
          note({ sessionUpdate: 'tool_call', toolCallId: '2:b', title: 'Read', rawInput: { path: 'a' } }),
          usage,
        ])
        const timer = setInterval(() => {
          if (rl.closed) return clearInterval(timer)
          if (!existsSync(agentTurn[1])) return
          clearInterval(timer)
          agentTurns.delete(sid)
          write([
            note({ sessionUpdate: 'tool_call_update', toolCallId: '2:b', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'file' } }] }),
            say('agent_thought_chunk', 'trail-thought'),
            say('agent_message_chunk', 'trail-end'),
            usage,
          ])
        }, 15)
        return
      }
      const slow = /slow(\d+)/.exec(t)
      if (slow) {
        held.set(sid, f.id)
        setTimeout(() => {
          if (rl.closed || held.get(sid) !== f.id) return
          held.delete(sid)
          answerEcho()
        }, Number(slow[1]))
        return
      }
      const gate = /until=(\S+)/.exec(t)
      if (gate) {
        held.set(sid, f.id)
        const timer = setInterval(() => {
          if (rl.closed || held.get(sid) !== f.id) return clearInterval(timer)
          if (!existsSync(gate[1])) return
          clearInterval(timer)
          held.delete(sid)
          const st = process.env.FAKE_ACP_LATE_CONFIG === '1' && sessionModels.get(sid)
          if (st) update(sid, { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(st) })
          answerEcho()
        }, 15)
        return
      }
      return answerEcho()
    }
    default:
      if (f.id !== undefined) send({ jsonrpc: '2.0', id: f.id, error: { code: -32601, message: `unknown method ${f.method}` } })
  }
})
