// Scripted stand-in for `pi --mode rpc` (#358). No model, no network beyond the session's MCP address.
//
// Frames, their order and the side effects follow @earendil-works/pi-coding-agent 1.4.0 (docs/{rpc,rpc-commands,
// rpc-extension-ui,json,mcp,cli}.md, dist/modes/rpc/rpc-mode.js, dist/core/agent-session.js):
//   • JSONL split on LF only; responses carry the command's id; an event never does;
//   • an extension that fails to load ends the process with exit code 1; session_start runs before stdin is read;
//   • `prompt` is answered when it was accepted, the run ends with agent_end and then agent_settled;
//   • `abort` does nothing to a prompt whose run has not begun, otherwise it is answered once the session is idle;
//   • tool_execution_start comes before the tool_call handlers; a handler that blocks or throws keeps the tool from running;
//   • SIGTERM kills the shell commands started by tools (each in its own process group), then exits with 143.
// The approval extension is the real one: it is copied next to a stub of the package it imports and loaded from there.
//
// Everything lives in FAKE_PI_DIR: log.jsonl (what happened, by pid), sessions/, and these optional control files:
//   version   what --version prints (default 1.4.0)
//   boot      silent = never answers; no-gate = ignores --extension; bad-extension = fails to load it;
//             no-mcp = never connects the MCP servers
//   go        releases a prompt that waits for it (`fake:late`)
// The word after `fake:` in a prompt picks one of SCRIPTS below; any other prompt gets `reply`.
import { spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DIR = process.env.FAKE_PI_DIR
const argv = process.argv.slice(2)
const control = name => { try { return readFileSync(join(DIR, name), 'utf8').trim() } catch { return '' } }
const log = (what, data = {}) => appendFileSync(join(DIR, 'log.jsonl'), JSON.stringify({ pid: process.pid, what, ...data }) + '\n')
const tick = () => new Promise(resolve => setTimeout(resolve, 5))

if (argv.includes('--version')) {
  log('version')
  process.stdout.write(`${control('version') || '1.4.0'}\n`)
  process.exit(0)
}

const boot = control('boot')
const option = name => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : '')
log('start', { argv, cwd: process.cwd(), env: Object.keys(process.env) })
if (option('--mode') !== 'rpc') { process.stderr.write('fake pi: only --mode rpc is scripted\n'); process.exit(1) }

// ── output ─────────────────────────────────────────────────────────────────────────────────────────────────────────
let sink = null
const out = frame => { const line = JSON.stringify(frame) + '\n'; if (sink) sink.push(line); else process.stdout.write(line) }
const respond = (id, command, data) => out({ id, type: 'response', command, success: true, ...(data === undefined ? {} : { data }) })
const refuse = (id, command, error) => out({ id, type: 'response', command, success: false, error })

// ── session ────────────────────────────────────────────────────────────────────────────────────────────────────────
const MODELS = [
  { id: 'alpha', name: 'Alpha', provider: 'acme', contextWindow: 200000, levels: ['off', 'low', 'high'] },
  { id: 'beta', name: 'Beta', provider: 'acme', contextWindow: 64000, levels: ['off'] },
  { id: 'vendor/gamma', name: 'Gamma', provider: 'router', contextWindow: 128000, levels: ['off', 'high'] },
  { id: 'alpha', name: 'Alpha', provider: 'router', contextWindow: 200000, levels: ['off'] },
]
const wireModel = ({ levels, ...model }) => ({ ...model, api: 'fake', reasoning: levels.length > 1, input: ['text'] })
const sessionId = option('--session-id')
const sessionsDir = join(DIR, 'sessions')
mkdirSync(sessionsDir, { recursive: true })
const stored = readdirSync(sessionsDir).find(name => name.endsWith(`_${sessionId}.jsonl`))
const sessionFile = join(sessionsDir, stored || `2026-12-23T00-00-00-000Z_${sessionId}.jsonl`)
const messages = stored ? readFileSync(sessionFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
const store = message => { messages.push(message); appendFileSync(sessionFile, JSON.stringify(message) + '\n') }
let model = MODELS[0]
let thinkingLevel = 'off'
let lastUsage = null

// ── extension host ─────────────────────────────────────────────────────────────────────────────────────────────────
const handlers = new Map()
const mcp = new Map() // server name -> { url, headers, ready }
const dialogs = new Map() // request id -> resolve
let requests = 0
const emitTo = async (event, payload, ctx) => { let last; for (const fn of handlers.get(event) || []) last = await fn(payload, ctx) ?? last; return last }

function dialog(request, fallback, read, { signal } = {}) {
  if (signal?.aborted) return Promise.resolve(fallback)
  const id = `ui-${++requests}`
  return new Promise(resolve => {
    const done = value => { dialogs.delete(id); signal?.removeEventListener('abort', onAbort); resolve(value) }
    const onAbort = () => done(fallback)
    signal?.addEventListener('abort', onAbort, { once: true })
    dialogs.set(id, reply => done(read(reply)))
    out({ type: 'extension_ui_request', id, ...request })
  })
}
const ui = {
  confirm: (title, message, opts) => dialog({ method: 'confirm', title, message }, false, r => (r.cancelled ? false : 'confirmed' in r ? r.confirmed : false), opts),
  select: (title, options, opts) => dialog({ method: 'select', title, options }, undefined, r => (r.cancelled ? undefined : r.value), opts),
  setStatus: (statusKey, statusText) => out({ type: 'extension_ui_request', id: `ui-${++requests}`, method: 'setStatus', statusKey, statusText }),
}

async function mcpCall(server, method, params = {}) {
  const res = await fetch(server.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...server.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const body = await res.json()
  if (body.error) throw new Error(body.error.message)
  return body.result
}

async function loadExtension(file) {
  const box = mkdtempSync(join(DIR, 'extension-'))
  const stub = join(box, 'node_modules', '@earendil-works', 'pi-coding-agent')
  mkdirSync(stub, { recursive: true })
  writeFileSync(join(stub, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', type: 'module', exports: './index.js' }))
  writeFileSync(join(stub, 'index.js'), 'export const createMcpExtension = options => pi => { pi.mcpHost(options.loadConfig()) }\n')
  copyFileSync(file, join(box, 'extension.mjs'))
  let mcpHost = false
  const { default: factory } = await import(pathToFileURL(join(box, 'extension.mjs')))
  await factory({
    on: (event, fn) => handlers.set(event, [...(handlers.get(event) || []), fn]),
    mcpHost(config) { mcpHost = true; log('mcp-host', { config }) },
    registerMcpServer(name, config) {
      if (!mcpHost) throw new Error('MCP support is not loaded')
      mcp.set(name, { ...config })
      log('mcp-server', { name, config })
    },
  })
}

// ── one run ────────────────────────────────────────────────────────────────────────────────────────────────────────
let run = null // { signal, abort(), done: Promise }
let ignoreStop = false
const shells = new Set() // detached children of tools

const usageOf = (input, output) => ({ input, output, cacheRead: 100, cacheWrite: 10, totalTokens: input + output + 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } })

function say({ text = '', thinking = '', stopReason = 'stop', errorMessage, usage = usageOf(20, 5), stream = true, cut = 3 } = {}) {
  const content = [...(thinking ? [{ type: 'thinking', thinking }] : []), ...(text ? [{ type: 'text', text }] : [])]
  const message = { role: 'assistant', content, provider: model.provider, model: model.id, usage, stopReason, ...(errorMessage ? { errorMessage } : {}) }
  out({ type: 'message_start', message: { ...message, content: [], stopReason: 'pending' } })
  if (stream) {
    for (const [i, [type, whole]] of [['thinking', thinking], ['text', text]].filter(([, s]) => s).entries()) {
      out({ type: 'message_update', usage, assistantMessageEvent: { type: `${type}_start`, contentIndex: i } })
      const chars = [...whole]
      for (let at = 0; at < chars.length; at += cut) out({ type: 'message_update', usage, assistantMessageEvent: { type: `${type}_delta`, contentIndex: i, delta: chars.slice(at, at + cut).join('') } })
      out({ type: 'message_update', usage, assistantMessageEvent: { type: `${type}_end`, contentIndex: i, content: whole } })
    }
  }
  out({ type: 'message_end', message })
  lastUsage = usage
  store(message)
}

async function tool(toolName, args, { work } = {}) {
  const toolCallId = `call-${++requests}`
  out({ type: 'tool_execution_start', toolCallId, toolName, args })
  let blocked
  try { const verdict = await emitTo('tool_call', { type: 'tool_call', toolCallId, toolName, input: args }, { ui, signal: run.signal }); if (verdict?.block) blocked = verdict.reason } catch (err) { blocked = `Extension failed, blocking execution: ${err.message}` }
  let text = blocked
  let isError = blocked !== undefined
  if (!isError) {
    log('ran', { toolName, args })
    const server = [...mcp].find(([name]) => toolName.startsWith(`mcp__${name.replaceAll('-', '_')}__`))
    if (work) await work()
    if (server) {
      const result = await mcpCall(server[1], 'tools/call', { name: toolName.slice(`mcp__${server[0]}__`.length), arguments: args })
        .catch(err => ({ content: [{ type: 'text', text: err.message }], isError: true }))
      text = result.content.map(c => c.text).join('\n')
      isError = Boolean(result.isError)
    } else text = `${toolName} done`
  }
  out({ type: 'tool_execution_end', toolCallId, toolName, result: { content: [{ type: 'text', text }], details: {} }, isError })
}

const untilAborted = async () => { while (!run.signal.aborted) await tick() }

const SCRIPTS = {
  async reply({ text }) { say({ thinking: 'thinking…', text: `echo: ${text}` }) },
  async bytes() { say({ text: 'split 中文 🙂 \u2028 line', cut: 1 }) },
  async block() { say({ text: 'only in message_end', stream: false }) },
  async length() { say({ text: 'cut', stopReason: 'length' }) },
  async history() { say({ text: `messages: ${messages.length}` }) },
  async error({ rest }) { say({ stopReason: 'error', errorMessage: rest }) },
  async retry() {
    say({ stopReason: 'error', errorMessage: '529 overloaded' })
    out({ type: 'agent_end', messages: [], willRetry: true })
    out({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: '529 overloaded' })
    await tick()
    out({ type: 'auto_retry_end', success: true, attempt: 1 })
    out({ type: 'agent_start' })
    say({ text: 'second try' })
  },
  /** `fake:tools [["read", {...}], ...]` */
  async tools({ rest }) {
    say({ text: 'working. ', stopReason: 'toolUse' })
    for (const [name, args] of JSON.parse(rest)) await tool(name, args)
    say({ text: 'done' })
  },
  async question() {
    const picked = await ui.select('Pick one', ['a', 'b'], { signal: run.signal })
    say({ text: `picked: ${picked}` })
  },
  async hang() { say({ text: 'partial', stopReason: 'toolUse' }); await tool('bash', { command: 'sleep 1000' }, { work: untilAborted }) },
  /** Ignores abort, SIGTERM and stdin EOF, with a shell of its own process group still running. */
  async stubborn() {
    ignoreStop = true
    const shell = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    shells.add(shell)
    log('shell', { shell: shell.pid })
    say({ text: 'stuck', stopReason: 'toolUse' })
    await new Promise(() => {})
  },
  async crash() {
    out({ type: 'tool_execution_start', toolCallId: 'call-crash', toolName: 'bash', args: { command: 'boom' } })
    process.stderr.write('FATAL: JavaScript heap out of memory\n')
    process.exit(134)
  },
}

function prompt(id, message) {
  const [, name = 'reply', rest = ''] = /fake:(\w+) ?([^\n]*)/.exec(message) || []
  if (name === 'handled') { respond(id, 'prompt', { disposition: 'handled' }); return }
  if (name === 'refused') { refuse(id, 'prompt', 'No API key found for acme'); return }
  if (run) { refuse(id, 'prompt', 'Agent is already processing'); return }
  const controller = new AbortController()
  const begin = async () => {
    if (name === 'late') while (!existsSync(join(DIR, 'go'))) await tick()
    const mine = { signal: controller.signal, abort: () => controller.abort(), done: Promise.withResolvers() }
    run = mine
    // `bytes` delivers its frames cut every 5 bytes, in the middle of lines and of characters.
    if (name === 'bytes') sink = []
    out({ type: 'agent_start' })
    out({ type: 'turn_start' })
    store({ role: 'user', content: message })
    await (name === 'late' ? untilAborted() : (SCRIPTS[name] || SCRIPTS.reply)({ text: message, rest }))
    if (controller.signal.aborted) say({ stopReason: 'aborted', errorMessage: 'Request was aborted', usage: usageOf(0, 0) })
    out({ type: 'turn_end', message: messages.at(-1), toolResults: [] })
    out({ type: 'agent_end', messages: [] })
    out({ type: 'agent_settled', aborted: controller.signal.aborted })
    if (sink) {
      const bytes = Buffer.from(sink.join(''))
      sink = null
      for (let at = 0; at < bytes.length; at += 5) { process.stdout.write(bytes.subarray(at, at + 5)); if (at % 50 === 0) await tick() }
    }
    run = null
    mine.done.resolve()
  }
  respond(id, 'prompt', { disposition: 'started' })
  void begin()
}

async function handle(command) {
  const { id, type } = command
  switch (type) {
    case 'prompt': return prompt(id, command.message)
    case 'abort': {
      if (ignoreStop) return
      const active = run
      active?.abort()
      await active?.done.promise
      return respond(id, 'abort')
    }
    case 'get_state': return respond(id, type, {
      model: wireModel(model), thinkingLevel, isStreaming: Boolean(run), isCompacting: false, steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time',
      sessionFile, sessionId, autoCompactionEnabled: true, messageCount: messages.length, pendingMessageCount: 0,
    })
    case 'get_available_models': return respond(id, type, { models: MODELS.map(wireModel) })
    case 'get_available_thinking_levels': return respond(id, type, { levels: model.levels })
    case 'set_model': {
      const hit = MODELS.find(m => m.provider === command.provider && m.id === command.modelId)
      if (!hit) return refuse(id, type, `Model not found: ${command.provider}/${command.modelId}`)
      model = hit
      if (!model.levels.includes(thinkingLevel)) thinkingLevel = 'off'
      return respond(id, type, wireModel(model))
    }
    case 'set_thinking_level': thinkingLevel = model.levels.includes(command.level) ? command.level : 'off'; return respond(id, type)
    case 'compact': {
      if (messages.length < 2) return refuse(id, type, 'Nothing to compact (session too small)')
      out({ type: 'compaction_start', reason: 'manual' })
      const result = { summary: `summary (${command.customInstructions || 'no note'})`, firstKeptEntryId: 'e1', tokensBefore: 1000, estimatedTokensAfter: 100, details: {} }
      out({ type: 'compaction_end', reason: 'manual', result, aborted: false, willRetry: false })
      return respond(id, type, result)
    }
    case 'get_session_stats': return respond(id, type, { sessionId, totalMessages: messages.length, contextUsage: { tokens: lastUsage?.totalTokens ?? null, contextWindow: model.contextWindow, percent: null } })
    default: return refuse(id, type, `Unknown command: ${type}`)
  }
}

// ── start and stop ─────────────────────────────────────────────────────────────────────────────────────────────────
function leave(code, why) {
  log('exit', { code, why })
  process.exit(code)
}
process.on('SIGTERM', () => {
  if (ignoreStop) return
  for (const shell of shells) { try { process.kill(-shell.pid, 'SIGKILL') } catch {} }
  leave(143, 'SIGTERM')
})

if (boot === 'bad-extension') { process.stderr.write(`Failed to load extension "${option('--extension')}": boom\n`); process.exit(1) }
if (boot !== 'no-gate') await loadExtension(option('--extension'))
log('ready', { gateVariableLeft: 'INFINITE_CODE_PI_GATE' in process.env })
if (boot !== 'no-mcp') await Promise.all([...mcp.values()].map(server => mcpCall(server, 'tools/list').catch(err => log('mcp-failed', { error: err.message }))))
await emitTo('session_start', { type: 'session_start', reason: 'startup' }, { ui })

let input = Buffer.alloc(0)
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk])
  for (let nl = input.indexOf(10); nl >= 0; nl = input.indexOf(10)) {
    const line = input.subarray(0, nl).toString('utf8')
    input = input.subarray(nl + 1)
    if (!line) continue
    const frame = JSON.parse(line)
    log('received', { frame })
    if (boot === 'silent') continue
    if (frame.type === 'extension_ui_response') { dialogs.get(frame.id)?.(frame); continue }
    void handle(frame)
  }
})
process.stdin.on('end', () => { if (!ignoreStop) leave(0, 'stdin') })
