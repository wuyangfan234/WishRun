// @tier integration @area engine
// #358 Pi over its RPC mode (`pi --mode rpc`), the third adapter family.
// Runs against test/fixtures/fake-pi.mjs, a scripted process that follows the frames of Pi 1.4.0 and loads the real
// approval extension. No real Pi, account or model takes part.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createPiRpcAdapter, PI_GATE_ENV, PI_MIN_VERSION, PI_RPC_DEFAULT_TIMEOUTS, piMcpServers, piSessionIdFor } from '../src/harness/pi-rpc/adapter.mjs'
import { addUsage, findModel, policyToolCall } from '../src/harness/pi-rpc/frames.mjs'
import { createPiRpcProcess } from '../src/harness/pi-rpc/process.mjs'
import { PI_RPC_TIMEOUT_KEYS, validateHarnessManifest } from '../src/harness/manifest.mjs'
import { createHarnessRegistry, protocolOf } from '../src/harness/registry.mjs'
import { createSessionRuntime, TERMINAL_PLUGIN_EVENTS } from '../src/session-runtime.mjs'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const FAKE = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const shipped = () => structuredClone(createHarnessRegistry({ log: quiet }).get('pi-rpc'))

/** The shipped manifest with the fake CLI in place of `pi`. */
function manifestFor({ timeouts = {}, launch = { command: process.execPath, args: [FAKE] } } = {}) {
  const manifest = shipped()
  manifest.launch = launch
  Object.assign(manifest._meta['infinite-code'], { timeouts: { ...manifest._meta['infinite-code'].timeouts, ...timeouts } })
  return manifest
}

function setup(t, { timeouts, launch, env, files = {}, ...options } = {}) {
  const { root, defer } = tempDir(t, 'ic-k358-')
  const dir = join(root, 'pi')
  const cwd = join(root, 'repo')
  mkdirSync(dir)
  mkdirSync(cwd)
  const control = (name, text) => writeFileSync(join(dir, name), text)
  for (const [name, text] of Object.entries(files)) control(name, text)
  const adapter = createPiRpcAdapter({ manifest: manifestFor({ timeouts, launch }), cwd, env: { INFINITE_CODE_PI_BIN: '', FAKE_PI_DIR: dir, ...env }, log: quiet, ...options })
  defer(() => adapter.dispose())
  const events = []
  adapter.onUpdate(e => events.push(e))
  const log = what => (existsSync(join(dir, 'log.jsonl')) ? readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []).filter(e => !what || e.what === what)
  const received = type => log('received').map(e => e.frame).filter(f => f.type === type)
  const text = () => events.filter(e => e.type === 'text.delta').map(e => e.text).join('')
  const open = (extra = {}) => adapter.createSession({ sessionId: 's1', cwd, sessionRole: 'builder', ...extra })
  return { root, dir, cwd, defer, control, adapter, events, log, received, text, open, sessions: () => readdirSync(join(dir, 'sessions')) }
}
const code = expected => err => { assert.equal(err.code, expected, err.stack); return true }
const tools = calls => `fake:tools ${JSON.stringify(calls)}`

// ── manifest ───────────────────────────────────────────────────────────────────────────────────────────────────────
test('k358 manifest: pi-rpc is a protocol of its own and refuses the other families\' fields', () => {
  const manifest = shipped()
  assert.equal(protocolOf(manifest), 'pi-rpc')
  assert.equal(manifest.name, 'Pi')
  assert.deepEqual([...PI_RPC_TIMEOUT_KEYS], Object.keys(PI_RPC_DEFAULT_TIMEOUTS), 'schema and adapter know the same timeouts')
  assert.ok(!manifest._meta['infinite-code'].envAllowlist.includes('PI_PACKAGE_DIR'), 'it would change what pi --version reports')
  const refuses = (change, field) => {
    const bad = shipped()
    change(bad, bad._meta['infinite-code'])
    assert.throws(() => validateHarnessManifest(bad), err => { assert.equal(err.code, 'HARNESS_MANIFEST_INVALID'); assert.ok(err.field.endsWith(field), `${err.field} ≠ ${field}`); return true })
  }
  refuses(m => { delete m.launch; m.distribution = { npx: { package: `x@${m.version}` } } }, 'launch')
  refuses((_, meta) => { delete meta.envAllowlist }, 'envAllowlist')
  refuses((_, meta) => { meta.mcp.transport = 'none' }, 'mcp.transport')
  refuses((_, meta) => { meta.capabilities.interject = true }, 'capabilities.interject')
  refuses((_, meta) => { meta.acpProtocolVersion = 1 }, 'acpProtocolVersion')
  refuses((_, meta) => { meta.mode = 'default' }, 'mode')
  refuses((_, meta) => { meta.readOnlyWorkerTools = true }, 'readOnlyWorkerTools')
  refuses((_, meta) => { meta.follow = { commands: ['pi'] } }, 'follow')
  refuses((_, meta) => { meta.streamJson = {} }, 'streamJson')
  refuses((_, meta) => { meta.timeouts = { idleMs: 1 } }, 'timeouts.idleMs')
})

// ── version ────────────────────────────────────────────────────────────────────────────────────────────────────────
test('k358 version: older than 1.4.0 is refused with an upgrade hint and no session process starts', async t => {
  const s = setup(t, { files: { version: '1.3.9' } })
  await assert.rejects(s.open(), err => {
    assert.equal(err.code, 'HARNESS_VERSION_UNSUPPORTED')
    assert.match(err.message, /Pi 1\.3\.9 is too old, 1\.4\.0 or newer/)
    assert.match(err.message, /npm install -g @earendil-works\/pi-coding-agent@latest/)
    assert.equal(classifyHarnessFailure(err).code, 'HARNESS_VERSION_UNSUPPORTED')
    return true
  })
  assert.deepEqual(s.log('start'), [])
  assert.equal(s.adapter.agentInfo, null)
  assert.deepEqual(await s.adapter.detect(), { installed: false, version: '' })

  // The same adapter works once Pi was upgraded.
  s.control('version', PI_MIN_VERSION)
  assert.equal((await s.adapter.verifyCurrentInstall()).version, '1.4.0')
  await s.open()
  assert.equal(s.adapter.agentInfo.version, '1.4.0')
})

test('k358 version: an unreadable version and a missing command are errors', async t => {
  const s = setup(t, { files: { version: 'hello' } })
  await assert.rejects(s.adapter.start(), code('HARNESS_RPC_ERROR'))
  const manifest = manifestFor()
  manifest.launch = { command: join(s.root, 'no-such-pi') }
  const missing = createPiRpcAdapter({ manifest, cwd: s.cwd, log: quiet })
  s.defer(() => missing.dispose())
  await assert.rejects(missing.start(), code('ENOENT'))
  assert.equal(missing.health().state, 'not-installed')
})

// ── opening a session ──────────────────────────────────────────────────────────────────────────────────────────────
test('k358 session: fixed flags, clean environment, one process, stable Pi session id', async t => {
  process.env.K358_SECRET = 'must not reach Pi'
  t.after(() => { delete process.env.K358_SECRET })
  const s = setup(t)
  const opened = await s.open()
  assert.equal(opened.currentModelId, 'acme/alpha')
  assert.equal(opened.contextWindow, 200000)
  assert.deepEqual(opened.models.map(m => m.id), ['acme/alpha', 'acme/beta', 'router/vendor/gamma', 'router/alpha'])
  await s.open()

  const [start, ...more] = s.log('start')
  assert.deepEqual(more, [], 'the second createSession reuses the process')
  assert.deepEqual(start.argv.filter(a => !a.endsWith('extension.mjs')), ['--mode', 'rpc', '--no-extensions', '--no-approve', '--offline', '--extension', '--session-id', 'wishrun-s1'])
  assert.equal(start.cwd, s.cwd)
  assert.ok(start.env.includes(PI_GATE_ENV) && !start.env.includes('K358_SECRET'), start.env.join())
  assert.equal(s.log('ready')[0].gateVariableLeft, false, 'the MCP address does not reach the shell commands of Pi')
  assert.deepEqual([s.adapter.hasSession('s1'), s.adapter.hasSession('other')], [true, false])

  assert.equal(piSessionIdFor('a.b-1'), 'wishrun-a.b-1')
  for (const id of ['../x', '中文', 'x'.repeat(300), 'end-']) assert.match(piSessionIdFor(id), /^wishrun-[0-9a-f]{32}$/)
})

test('k358 session: no handshake answer is a timeout, for createSession and for a prompt, and the process is gone', async t => {
  const s = setup(t, { files: { boot: 'silent' }, timeouts: { initializeMs: 1500, exitGraceMs: 1000 } })
  await assert.rejects(s.open(), code('HARNESS_RPC_TIMEOUT'))
  await assert.rejects(s.adapter.prompt('s1', 'hi'), code('HARNESS_RPC_TIMEOUT'))
  assert.equal(s.adapter.pid, null)
  assert.ok(s.log('start').length && s.log('start').every(e => !alive(e.pid)))
})

test('k358 session: without the approval extension nothing runs', async t => {
  const s = setup(t, { files: { boot: 'no-gate' } })
  await assert.rejects(s.open(), err => code('HARNESS_RPC_ERROR')(err) && assert.match(err.message, /without the permission extension/) === undefined)
  s.control('boot', 'bad-extension')
  await assert.rejects(s.open(), err => code('HARNESS_RPC_EXIT')(err) && assert.match(err.message, /Failed to load extension/) === undefined)
  assert.deepEqual(s.received('prompt'), [])
  assert.equal(s.adapter.pid, null)
})

// ── framing ────────────────────────────────────────────────────────────────────────────────────────────────────────
test('k358 framing: half lines, several frames in one chunk, a cut character, noise, an oversized line, a last line without newline', async () => {
  const child = Object.assign(new EventEmitter(), { pid: undefined, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
  const frames = []
  const exits = []
  const proc = createPiRpcProcess({ id: 'x', command: 'pi', args: [], env: {}, log: quiet, maxLineBytes: 200, spawnImpl: () => child, onFrame: f => frames.push(f), onExit: err => exits.push(err) })
  const push = data => { child.stdout.write(data) }
  const first = proc.request({ type: 'get_state' })
  const second = proc.request({ type: 'abort' })
  assert.deepEqual(String(child.stdin.read()).split('\n').filter(Boolean).map(line => JSON.parse(line)), [{ id: 'ic-1', type: 'get_state' }, { id: 'ic-2', type: 'abort' }])

  // Answers out of order, the first one cut in the middle.
  push('{"id":"ic-2","type":"response","command":"abort","succ')
  push('ess":true}\n{"id":"ic-1","type":"response","command":"get_state","success":false,"error":"nope"}\n{"type":"a"}\r\n\n{"ty')
  await second
  await assert.rejects(first, err => code('HARNESS_RPC_ERROR')(err) && assert.match(err.message, /refused get_state: nope/) === undefined)
  const wide = Buffer.from(JSON.stringify({ type: 'b', text: '中\u2028🙂' }).slice('{"ty'.length) + '\n')
  push(wide.subarray(0, 13))
  push(wide.subarray(13))
  push('not json\n')
  push(`${JSON.stringify({ type: 'big', text: 'x'.repeat(500) })}\n{"type":"c"}\n{"type":"last"}`)
  child.stdout.end()
  await waitUntil(() => child.stdout.readableEnded || child.stdout.readableLength === 0, 'stdout read')
  const waiting = proc.request({ type: 'prompt', message: 'x' })
  child.stderr.write('bye')
  await waitUntil(() => child.stderr.readableLength === 0, 'stderr read')
  child.emit('close', 7, null)
  await assert.rejects(waiting, err => code('HARNESS_RPC_EXIT')(err) && assert.match(err.message, /code=7 signal=null\): bye/) === undefined)
  assert.deepEqual(frames, [{ type: 'a' }, { type: 'b', text: '中\u2028🙂' }, { type: 'c' }, { type: 'last' }])
  child.emit('exit', 7, null)
  assert.equal(exits.length, 1)
  await assert.rejects(proc.request({ type: 'get_state' }), code('HARNESS_RPC_EXIT'))
})

// ── turns ──────────────────────────────────────────────────────────────────────────────────────────────────────────
test('k358 turn: thinking and text in order, usage, exactly one result', async t => {
  const s = setup(t)
  await s.open()
  const result = await s.adapter.prompt('s1', 'hello')
  assert.deepEqual(result, { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 10, thoughtTokens: null, totalTokens: 135 } })
  assert.equal(s.text(), 'echo: hello')
  assert.equal(s.events.filter(e => e.type === 'reasoning.delta').map(e => e.text).join(''), 'thinking…')
  const kinds = s.events.map(e => e.type)
  assert.ok(kinds.lastIndexOf('reasoning.delta') < kinds.indexOf('text.delta'))
  assert.deepEqual(s.events.at(-1), { type: 'usage', usage: { contextUsed: 135, contextSize: 200000 }, sessionId: 's1' })
  assert.equal(s.adapter.health().state, 'available')

  s.events.length = 0
  await s.adapter.prompt('s1', 'fake:bytes')
  assert.equal(s.text(), 'split 中文 🙂 \u2028 line', 'frames cut every 5 bytes')
  s.events.length = 0
  await s.adapter.prompt('s1', 'fake:block')
  assert.equal(s.text(), 'only in message_end', 'a message without deltas is shown once')
  assert.equal((await s.adapter.prompt('s1', 'fake:length')).stopReason, 'max_tokens')
  assert.equal((await s.adapter.prompt('s1', 'fake:handled')).stopReason, 'end_turn')
})

test('k358 turn: a model error fails the turn with Pi\'s text; a retry that succeeds does not', async t => {
  const s = setup(t)
  await s.open()
  for (const [text, cause] of [['429 Please slow down', 'provider_rate_limited'], ['401 Incorrect key', 'provider_auth_invalid'], ['insufficient_quota', 'provider_quota_exceeded'], ['no known words', 'HARNESS_RPC_ERROR']]) {
    await assert.rejects(s.adapter.prompt('s1', `fake:error ${text}`), err => {
      assert.deepEqual([err.code, err.message], ['HARNESS_RPC_ERROR', text])
      assert.equal(classifyHarnessFailure(err).code, cause, 'the wrapper code gives way to the provider\'s own text')
      return true
    })
  }
  assert.equal((await s.adapter.prompt('s1', 'fake:retry')).stopReason, 'end_turn', 'agent_end is not the end of a turn')
  assert.equal(s.text(), 'second try')
  assert.ok(s.events.some(e => e.type === 'status' && /retries the model call \(1\/3\): 529/.test(e.message)))
  await assert.rejects(s.adapter.prompt('s1', 'fake:refused'), err => code('HARNESS_RPC_ERROR')(err) && assert.match(err.message, /No API key found/) === undefined)
  assert.equal(s.log('start').length, 1, 'none of this ends the process')
})

test('k358 turn: one at a time per session, sessions do not share a process', async t => {
  const s = setup(t)
  await s.open()
  await s.open({ sessionId: 's2' })
  const hanging = s.adapter.prompt('s1', 'fake:hang')
  await waitUntil(() => s.log('ran').length, 'the tool to run')
  await assert.rejects(s.adapter.prompt('s1', 'again'), /already running/)
  assert.deepEqual([s.adapter.busySummary().busy, s.adapter.busySummary().calls], [true, 1])
  assert.equal((await s.adapter.prompt('s2', 'other')).stopReason, 'end_turn')
  assert.equal(new Set(s.log('start').map(e => e.pid)).size, 2)
  await s.adapter.cancel('s1')
  assert.equal((await hanging).stopReason, 'cancelled')
})

// ── permission ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('k358 permission: an allowed call runs and is logged, a rejected one never runs', async t => {
  const calls = [['read', { path: 'a.txt' }], ['bash', { command: 'npm test' }], ['write', { path: 'b.txt', content: 'x'.repeat(10000) }]]
  const allowed = setup(t)
  await allowed.open()
  assert.equal((await allowed.adapter.prompt('s1', tools(calls))).stopReason, 'end_turn')
  assert.deepEqual(allowed.log('ran').map(e => e.toolName), ['read', 'bash', 'write'])
  const seen = allowed.events.filter(e => e.type.startsWith('tool.'))
  assert.deepEqual(seen.map(e => e.type), ['tool.started', 'tool.completed', 'tool.started', 'tool.completed', 'tool.started', 'tool.completed'])
  assert.deepEqual([seen[2].name, seen[2].input, seen[3].result], ['bash', { command: 'npm test' }, { text: 'bash done' }])
  assert.equal(seen[2].callId, seen[3].callId)
  assert.ok(allowed.events.some(e => e.type === 'status' && e.message === 'permission allowed: bash: npm test'))
  assert.equal(allowed.text(), 'working. done')

  const rejected = setup(t, { permission: 'reject' })
  await rejected.open()
  assert.equal((await rejected.adapter.prompt('s1', tools(calls))).stopReason, 'end_turn', 'the turn goes on, the model is told')
  assert.deepEqual(rejected.log('ran'), [])
  assert.deepEqual(rejected.received('extension_ui_response').map(f => f.confirmed), [false, false, false])
  const failed = rejected.events.filter(e => e.type === 'tool.failed')
  assert.equal(failed.length, 3)
  assert.match(failed[0].error, /Blocked by the permission policy/)
})

test('k358 permission: read-only sessions follow the role guard', async t => {
  const calls = [
    ['read', { path: 'a.txt' }], ['grep', { pattern: 'x' }], ['bash', { command: 'git log -3' }], ['mcp__infinite_code__get_document', { document_id: 'd' }], ['mcp__infinite_code__save_document', { title: 't' }],
    ['bash', { command: 'rm -rf build' }], ['write', { path: 'a', content: '' }], ['edit', { path: 'a' }], ['mcp__infinite_code__delete_todo', { todo_id: 't' }], ['powershell', { command: 'dir' }], ['mcp__other__read', {}],
  ]
  const passed = ['read', 'grep', 'bash', 'mcp__infinite_code__get_document', 'mcp__infinite_code__save_document']
  const s = setup(t, { mcpListed: () => true })
  const mcpServers = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/none', headers: [] }]
  await s.open({ sessionRole: 'reviewer', mcpServers })
  await s.adapter.prompt('s1', tools(calls))
  assert.deepEqual(s.log('ran').map(e => e.toolName), passed)
  assert.ok(s.events.some(e => e.type === 'tool.started' && e.name === 'mcp__infinite-code__get_document'), 'shown under the kernel\'s server name')

  await s.open({ sessionId: 's2', sessionRole: 'builder', readOnly: true, mcpServers })
  await s.adapter.prompt('s2', tools(calls))
  assert.deepEqual(s.log('ran').slice(passed.length).map(e => e.toolName), passed)
  assert.equal(policyToolCall('not json'), null)
})

test('k358 permission: the extension blocks unless the answer is exactly true', async t => {
  const s = setup(t)
  await s.open()
  // The copy the fake Pi loaded, with the stub of the package it imports beside it.
  const box = readdirSync(s.dir).find(name => name.startsWith('extension-'))
  process.env[PI_GATE_ENV] = JSON.stringify({ key: 'k', servers: [] })
  const { default: gate } = await import(join(s.dir, box, 'extension.mjs'))
  const handlers = {}
  await gate({ on: (event, fn) => { handlers[event] = fn } })
  assert.equal(process.env[PI_GATE_ENV], undefined)
  const ask = (answer, input = { command: 'ls' }) => handlers.tool_call({ toolCallId: '1', toolName: 'bash', input }, { ui: { confirm: async (key, message) => (typeof answer === 'function' ? answer(key, message) : answer) } })
  assert.equal(await ask(true), undefined)
  for (const no of [false, undefined, 'true', 1, {}]) assert.equal((await ask(no)).block, true, String(no))
  await assert.rejects(ask(() => { throw new Error('gone') }), /gone/, 'Pi blocks the tool when the handler throws')
  let asked = null
  await ask((_, message) => { asked = JSON.parse(message); return true }, { command: 'x'.repeat(9000), content: 'y'.repeat(9000) })
  assert.deepEqual([asked.input.command.length, asked.input.content.length], [9000, 4097], 'a command is judged whole')
  assert.equal((await ask(true, { command: 'z'.repeat(2 * 1024 * 1024) })).block, true)
})

test('k358 permission: any other dialog is dismissed instead of answered', async t => {
  const s = setup(t)
  await s.open()
  await s.adapter.prompt('s1', 'fake:question')
  assert.equal(s.text(), 'picked: undefined')
  assert.deepEqual(s.received('extension_ui_response').map(f => f.cancelled), [true])
  assert.ok(s.events.some(e => e.type === 'status' && /dialog dismissed: Pick one/.test(e.message)))
})

// ── cancellation ───────────────────────────────────────────────────────────────────────────────────────────────────
test('k358 cancel: abort ends the turn, the process and the session stay', async t => {
  const s = setup(t, { timeouts: { cancelMs: 20000 } })
  await s.open()
  const running = s.adapter.prompt('s1', 'fake:hang')
  await waitUntil(() => s.log('ran').length, 'the tool to run')
  await s.adapter.cancel('s1')
  await s.adapter.cancel('s1')
  assert.equal(await s.adapter.waitForCancellation('s1'), 'replied')
  assert.equal((await running).stopReason, 'cancelled')
  assert.equal(s.received('abort').length, 1)
  assert.equal((await s.adapter.prompt('s1', 'next')).stopReason, 'end_turn')
  assert.equal(s.log('start').length, 1)
})

test('k358 cancel: before the run begins it waits for agent_start, where abort takes effect', async t => {
  const s = setup(t, { timeouts: { cancelMs: 20000 } })
  await s.open()
  const running = s.adapter.prompt('s1', 'fake:late')
  await waitUntil(() => s.received('prompt').length, 'the prompt to arrive')
  await s.adapter.cancel('s1')
  assert.ok(s.adapter.pendingCancellation('s1'))
  await s.adapter.setModel('s1') // a round trip: whatever was sent before it has arrived
  assert.deepEqual(s.received('abort'), [])
  assert.equal(s.adapter.busySummary().calls, 1, 'the turn is still open')
  s.control('go', '1')
  assert.equal((await running).stopReason, 'cancelled')
  assert.equal(s.received('abort').length, 1)
  assert.equal(s.adapter.pendingCancellation('s1'), null)
})

test('k358 cancel: a Pi that ignores abort and SIGTERM is killed together with the shell it started', { skip: process.platform === 'win32' && 'POSIX process groups' }, async t => {
  const s = setup(t, { timeouts: { cancelMs: 100, exitGraceMs: 300 } })
  await s.open()
  const running = s.adapter.prompt('s1', 'fake:stubborn')
  await waitUntil(() => s.text() === 'stuck', 'the turn to hang')
  const { pid, shell } = s.log('shell')[0]
  t.after(() => { for (const p of [pid, shell]) { try { process.kill(p, 'SIGKILL') } catch {} } })
  assert.ok(alive(pid) && alive(shell))
  await s.adapter.cancel('s1')
  assert.equal(await s.adapter.waitForCancellation('s1'), 'exited')
  assert.equal((await running).stopReason, 'cancelled')
  assert.equal(alive(pid), false)
  await waitUntil(() => !alive(shell), 'the shell to be gone')
  assert.equal((await s.adapter.prompt('s1', 'fake:history')).stopReason, 'end_turn')
  assert.match(s.text(), /messages: [1-9]/, 'a new process continues the same Pi session')
})

test('k358 cancel: while the process is still opening', async t => {
  const s = setup(t, { files: { boot: 'silent' }, timeouts: { cancelMs: 100, exitGraceMs: 1000 } })
  await assert.rejects(s.adapter.prompt('s1', 'hi'), /unknown session/)
  const opening = assert.rejects(s.open())
  const running = s.adapter.prompt('s1', 'hi')
  await waitUntil(() => s.received('get_state').length, 'the handshake to be sent')
  await s.adapter.cancel('s1')
  assert.equal((await running).stopReason, 'cancelled')
  await opening
  assert.deepEqual(s.received('prompt'), [])
  assert.equal(alive(s.log('start')[0].pid), false)
})

test('k358 cancel: during createSession, before there is a prompt', async t => {
  const s = setup(t, { files: { boot: 'silent' }, timeouts: { exitGraceMs: 1000 } })
  const opening = assert.rejects(s.open(), code('HARNESS_RPC_EXIT'))
  await waitUntil(() => s.received('get_state').length, 'the handshake to be sent')
  await s.adapter.cancel('s1')
  assert.equal(await s.adapter.waitForCancellation('s1'), 'exited')
  await opening
  assert.equal(alive(s.log('start')[0].pid), false)
  assert.notEqual(s.adapter.health().state, 'error', 'a stop is not a failure of the engine')
  s.control('boot', '')
  await s.open()
})

// ── end of a process ───────────────────────────────────────────────────────────────────────────────────────────────
test('k358 crash: the turn fails once with exit code and stderr, open tools are closed, the next prompt goes on', async t => {
  const s = setup(t)
  await s.open()
  await s.adapter.prompt('s1', 'hello')
  await assert.rejects(s.adapter.prompt('s1', 'fake:crash'), err => {
    assert.equal(err.code, 'HARNESS_RPC_EXIT')
    assert.equal(err.exitCode, 134)
    assert.match(err.message, /heap out of memory/)
    return true
  })
  assert.deepEqual(s.events.filter(e => e.type.startsWith('tool.')).map(e => [e.type, e.callId]), [['tool.started', 'call-crash'], ['tool.failed', 'call-crash']])
  assert.equal(s.adapter.pid, null)
  assert.equal(s.adapter.hasSession('s1'), true, 'the conversation is on disk')
  s.events.length = 0
  await s.adapter.prompt('s1', 'fake:history')
  assert.equal(s.text(), 'messages: 4')
  assert.deepEqual(s.log('start').map(e => e.argv.at(-1)), ['wishrun-s1', 'wishrun-s1'])
})

test('k358 restart: a new working directory or a replaced binary takes a new process, on the same Pi session', { skip: process.platform === 'win32' && 'shell launcher' }, async t => {
  const { root } = tempDir(t, 'ic-k358-bin-')
  const pi = join(root, 'pi')
  const install = note => { writeFileSync(pi, `#!/bin/sh\n# ${note}\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 }) }
  install('first')
  const s = setup(t, { env: { INFINITE_CODE_PI_BIN: pi }, launch: { command: 'pi' } })
  await s.open()
  await s.adapter.prompt('s1', 'hello')
  const other = join(s.root, 'other')
  mkdirSync(other)
  await s.open({ cwd: other })
  await s.open({ cwd: other })
  assert.deepEqual(s.log('start').map(e => e.cwd), [s.cwd, other])
  await s.adapter.prompt('s1', 'fake:history')
  assert.match(s.text(), /messages: 3$/)

  install('second')
  s.control('version', '1.11.0')
  await s.open({ cwd: other })
  assert.equal(s.log('start').length, 3)
  assert.equal(s.adapter.agentInfo.version, '1.11.0')
  assert.deepEqual(s.log('start').map(e => alive(e.pid)), [false, false, true])
})

test('k358 idle: the process is closed in order and opened again on demand', async t => {
  const s = setup(t, { timeouts: { idleExitMs: 150 } })
  await s.open()
  await s.adapter.prompt('s1', 'hello')
  await waitUntil(() => s.adapter.pid === null && s.log('exit').length === 1, 'the idle exit')
  assert.deepEqual([s.log('exit')[0].why, s.log('exit')[0].code], ['stdin', 0])
  await s.adapter.prompt('s1', 'fake:history')
  assert.match(s.text(), /messages: 3$/)
})

test('k358 end of life: discard and dispose leave no process; a probe leaves no session file', async t => {
  const s = setup(t)
  await s.open()
  await s.adapter.prompt('s1', 'hello')
  assert.equal(await s.adapter.discardSession('s1'), true)
  assert.equal(await s.adapter.discardSession('s1'), false)
  assert.equal(s.adapter.hasSession('s1'), false)
  assert.equal(s.sessions().length, 1, 'the user\'s history is kept')
  await s.open({ sessionId: 'probe-1' })
  await s.adapter.prompt('probe-1', 'hello')
  assert.equal(s.sessions().length, 2)
  await s.adapter.discardSession('probe-1', { probe: true })
  assert.deepEqual(s.sessions().map(f => f.endsWith('_wishrun-s1.jsonl')), [true])

  await s.open({ sessionId: 's3' })
  const running = s.adapter.prompt('s3', 'fake:hang')
  await waitUntil(() => s.log('ran').length, 'the tool to run')
  await s.adapter.dispose()
  assert.equal((await running).stopReason, 'cancelled')
  assert.deepEqual(s.log('start').map(e => alive(e.pid)), [false, false, false])
  await assert.rejects(s.open(), code('HARNESS_RPC_ERROR'))
})

// ── MCP ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('k358 mcp: what Pi cannot take is refused before anything starts', async t => {
  const s = setup(t)
  for (const [server, why] of [
    [{ type: 'sse', name: 'a', url: 'http://127.0.0.1:1/' }, /neither SSE nor stdio/],
    [{ name: 'a', command: '/bin/true' }, /neither SSE nor stdio/],
    [{ type: 'http', name: 'a b', url: 'http://127.0.0.1:1/' }, /needs a name/],
    [{ type: 'http', name: 'a', url: 'http://127.0.0.1:1/', headers: [{ name: 'x', value: '!id' }] }, /expand or execute/],
    [{ type: 'http', name: 'a', url: 'http://127.0.0.1:1/', headers: { x: '${HOME}' } }, /expand or execute/],
  ]) await assert.rejects(s.open({ mcpServers: [server] }), err => code('HARNESS_MCP_UNSUPPORTED')(err) && assert.match(err.message, why) === undefined)
  assert.deepEqual(s.log(), [])
  assert.deepEqual(piMcpServers('x', [{ type: 'http', name: 'a', url: 'http://h/', headers: [{ name: 'k', value: 'v' }] }]), [{ name: 'a', config: { type: 'http', url: 'http://h/', exposure: 'direct', headers: { k: 'v' } } }])
})

test('k358 mcp: a session whose tools were never listed does not open, and the address stays out of argv and the frame log', async t => {
  const { root } = tempDir(t, 'ic-k358-log-')
  const frameLog = join(root, 'frames.jsonl')
  let listed = false
  const asked = []
  const s = setup(t, { files: { boot: 'no-mcp' }, frameLog, mcpListed: o => { asked.push(o.sessionId); return listed } })
  const mcpServers = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/tok3n', headers: [] }]
  await assert.rejects(s.open({ mcpServers }), code('HARNESS_MCP_NOT_LISTED'))
  await assert.rejects(s.adapter.prompt('s1', 'hi'), code('HARNESS_MCP_NOT_LISTED'))
  assert.deepEqual(s.received('prompt'), [])
  listed = true
  await s.open({ mcpServers })
  await s.adapter.prompt('s1', 'hi')
  assert.deepEqual(asked, ['s1', 's1', 's1'])
  assert.deepEqual(s.log('mcp-host')[0].config, { servers: [], errors: [] }, 'the user\'s own servers are not read')
  assert.equal(s.log('mcp-server')[0].config.exposure, 'direct')
  assert.ok(!JSON.stringify(s.log('start')).includes('tok3n'))
  const frames = readFileSync(frameLog, 'utf8')
  assert.ok(frames.includes('agent_settled') && !frames.includes('tok3n'))
})

// ── model, thinking level, compaction ──────────────────────────────────────────────────────────────────────────────
test('k358 model: switches by provider and id, reports what Pi ended on, refuses the unknown and the ambiguous', async t => {
  const s = setup(t)
  await s.open()
  const set = await s.adapter.setModel('s1', { provider: 'acme', model: 'beta' })
  assert.deepEqual([set.ok, set.currentModelId, set.contextWindow], [true, 'acme/beta', 64000])
  assert.equal((await s.adapter.setModel('s1', { model: 'router/vendor/gamma', effort: 'high' })).currentEffort, 'high')
  assert.equal((await s.adapter.setModel('s1', { model: 'acme/alpha', effort: 'low' })).currentEffort, 'low')
  assert.equal((await s.adapter.setModel('s1', { effort: 'none' })).currentEffort, 'off')
  const unknown = await s.adapter.setModel('s1', { provider: 'acme', model: 'nope' })
  assert.deepEqual([unknown.ok, unknown.rejected], [false, true])
  assert.match(unknown.reason, /^ModelRejected: acme\/nope/)
  assert.equal((await s.adapter.setModel('s1', { model: 'alpha' })).rejected, true, 'two providers offer it')
  const effort = await s.adapter.setModel('s1', { provider: 'acme', model: 'beta', effort: 'high' })
  assert.deepEqual([effort.ok, effort.model.ok, effort.effort.ok, effort.effort.unsupported], [true, true, false, true])
  assert.equal(s.adapter.getSessionModel('s1').currentModelId, 'acme/beta')
  assert.deepEqual(s.received('set_model').map(f => `${f.provider} ${f.modelId}`), ['acme beta', 'router vendor/gamma', 'acme alpha', 'acme beta'])
  assert.equal(findModel([], { model: 'x' }), null)
  assert.equal(addUsage(null, undefined), null)
})

test('k358 compact: a turn of its own, with the instruction passed on', async t => {
  const s = setup(t)
  await s.open()
  await assert.rejects(s.adapter.compact('s1'), err => code('HARNESS_RPC_ERROR')(err) && assert.match(err.message, /Nothing to compact/) === undefined)
  await s.adapter.prompt('s1', 'hello')
  s.events.length = 0
  assert.equal((await s.adapter.compact('s1', { instruction: 'keep the plan' })).command, 'compact')
  assert.equal(s.received('compact').at(-1).customInstructions, 'keep the plan')
  assert.deepEqual(s.events.map(e => e.type), ['status', 'usage'])
})

// ── through the kernel's session runtime ───────────────────────────────────────────────────────────────────────────
test('k358 runtime: a run with a kernel tool completes, a crash fails, a stop stops; each ends exactly once', async t => {
  let calls = 0
  const kernelTools = new Map([['list_todos', { name: 'list_todos', description: 'd', inputSchema: { type: 'object', properties: {} }, readOnly: true, async execute() { calls += 1; return { ok: true, content: 'three todos' } } }]])
  const bridge = createMcpBridge({ tools: kernelTools, log: quiet, serverName: 'infinite-code', makeRun: identity => ({ identity, signal: AbortSignal.timeout(10000) }) })
  const s = setup(t, { timeouts: { cancelMs: 20000 }, mcpListed: ({ sessionId, since, waitMs, signal }) => bridge.whenToolsListed(sessionId, since, waitMs, { signal }) })
  await bridge.listen(0, '127.0.0.1')
  s.defer(() => bridge.close())
  const urls = new Map()
  const mcpUrlFor = sid => { if (!urls.has(sid)) urls.set(sid, bridge.urlFor(bridge.issueToken({ sessionId: sid }))); return urls.get(sid) }
  const emitted = []
  const data = join(s.root, 'data')
  mkdirSync(data)
  const runtime = createSessionRuntime({ dataDir: data, defaultCwd: s.cwd, defaultAgent: 'pi', adapters: new Map([['pi', s.adapter]]), log: quiet, mcpUrlFor, emitPluginEvent: (type, event) => emitted.push({ type, event }) })
  s.defer(() => runtime.close())
  const ends = () => emitted.filter(e => TERMINAL_PLUGIN_EVENTS.includes(e.type)).map(e => e.type)
  const { id } = runtime.createSession({ agent: 'pi', cwd: s.cwd })

  const done = await runtime.run(id, tools([['mcp__infinite_code__list_todos', {}]]), { wait: true })
  assert.equal(done.status, 'completed', done.error)
  assert.equal(calls, 1)
  const answer = runtime.messages(id).messages.at(-1)
  assert.equal(answer.role, 'assistant')
  assert.match(answer.content, /done$/)
  assert.equal(answer.tool_calls[0].name, 'mcp__infinite-code__list_todos')

  const crashed = await runtime.run(id, 'fake:crash', { wait: true })
  assert.equal(crashed.status, 'failed')
  assert.match(crashed.error, /HARNESS_RPC_EXIT|Pi exited \(code=134/)

  const ran = s.log('ran').length
  const stopping = runtime.run(id, 'fake:hang', { wait: true })
  await waitUntil(() => s.log('ran').length > ran, 'the tool to run')
  assert.equal((await runtime.stop(id)).stopped, true)
  assert.equal((await stopping).status, 'stopped')
  assert.deepEqual(ends(), ['chat.run.completed', 'chat.run.failed', 'chat.run.stopped'])
})
