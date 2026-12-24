// @tier integration @area engine
// #65 second adapter family: stream-json transport.
//   • protocol routing (acp | stream-json | absent → acp) and manifest rules of the family;
//   • the JSON-lines reader on hostile chunking (half line, cut UTF-8, log lines, blank, CRLF, giant, trailing);
//   • dialect mapping on REAL recorded CLI output (test/fixtures/stream-json/*.jsonl, labelled "真进程录制");
//   • the adapter on a SIMULATOR process (test/fixtures/stream-json-mock.mjs, labelled "模拟器"): events, exit-code
//     classification, initialize/idle timeouts, cancel (SIGTERM → SIGKILL), restart semantics, MCP injection rules,
//     and one full session-runtime run.
import { zhSource } from './helpers/zh-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_HARNESS_PROTOCOL,
  HARNESS_PROTOCOLS,
  MATRIX_CAPABILITY_VALUES,
  protocolOfManifest,
  validateHarnessManifest,
} from '../src/harness/manifest.mjs'
import { createHarnessAdapters, createHarnessRegistry, createProtocolAdapterBuilder, protocolOf } from '../src/harness/registry.mjs'
import { createJsonLineReader } from '../src/harness/stream-json/lines.mjs'
import { createDialect } from '../src/harness/stream-json/dialects.mjs'
import { buildRestartPrompt, createStreamJsonAdapter, mcpVarsFor, resolveStreamJsonManifest } from '../src/harness/stream-json/adapter.mjs'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'
import { harnessStatus } from '../src/harness/status.mjs'
import { createSessionRuntime, TERMINAL_PLUGIN_EVENTS } from '../src/session-runtime.mjs'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { kernelText } from '../frontend/src/lib/i18n/kernel.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const MOCK = join(REPO, 'test', 'fixtures', 'stream-json-mock.mjs')
const REC = join(REPO, 'test', 'fixtures', 'stream-json')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const tmp = prefix => makeTempRoot(prefix)
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const sleep = ms => new Promise(r => setTimeout(r, ms))

const acpManifest = (meta = {}) => ({
  id: 'demo-acp', name: 'Demo', version: '1.0.0', description: 'demo', license_url: 'https://example.com/l',
  launch: { command: 'demo', args: ['acp'] },
  _meta: { 'infinite-code': {
    engine: 'demo', vendor: 'demo', acpProtocolVersion: 1, modes: ['global'], mcp: { transport: 'http' }, permission: 'allow',
    capabilities: { loadSession: true, resumeSession: false, usage: true, http_mcp: true }, ...meta,
  } },
})

/** A stream-json manifest that runs the simulator. */
function sjManifest({ scenario = 'ok', prompt = 'arg', mcpArgs, timeouts, caps = {}, extraArgs = [], argvFile, meta = {} } = {}) {
  const args = [MOCK, '--scenario', scenario, ...(argvFile ? ['--argv-file', argvFile] : []), ...extraArgs, ...(prompt === 'arg' ? ['{{prompt}}'] : [])]
  return {
    id: 'mock-stream', name: 'Mock stream-json CLI (simulator)', version: '9.8.7', description: 'test simulator', license_url: 'https://example.com/l',
    launch: { command: process.execPath, args },
    _meta: { 'infinite-code': {
      engine: 'mock', vendor: 'test', protocol: 'stream-json', modes: ['global'], mcp: { transport: 'http', verifyListed: true }, permission: 'allow',
      ...(timeouts ? { timeouts } : {}),
      capabilities: { loadSession: false, resumeSession: false, usage: true, http_mcp: Boolean(mcpArgs?.length), interject: false, checkpoint: 'restart', compaction: false, ...caps },
      streamJson: { dialect: 'claude', prompt, versionArgs: [MOCK, '--version'], ...(mcpArgs ? { mcpArgs } : {}) },
      ...meta,
    } },
  }
}

function collect(adapter) {
  const events = []
  adapter.onUpdate(e => events.push(e))
  return events
}

// ── 1. protocol routing ────────────────────────────────────────────────────────────────────────────────────────
test('k65 protocol: manifest without protocol is acp; acp|stream-json|pi-rpc accepted; anything else refused', () => {
  assert.deepEqual([...HARNESS_PROTOCOLS], ['acp', 'stream-json', 'pi-rpc'])
  assert.equal(DEFAULT_HARNESS_PROTOCOL, 'acp')
  const legacy = validateHarnessManifest(acpManifest())
  assert.equal(legacy._meta['infinite-code'].protocol, undefined, 'a pre-#65 manifest stays valid without protocol')
  assert.equal(protocolOfManifest(legacy), 'acp')
  assert.equal(protocolOf(validateHarnessManifest(acpManifest({ protocol: 'acp' }))), 'acp')
  assert.equal(protocolOf(validateHarnessManifest(sjManifest())), 'stream-json')
  assert.throws(() => validateHarnessManifest(acpManifest({ protocol: 'jsonl' })), e => e.code === 'HARNESS_MANIFEST_INVALID' && /protocol/.test(e.field))
})

test('k65 protocol: createProtocolAdapterBuilder routes by protocol; a protocol without factory lands on adapters.failed', () => {
  const built = []
  const build = createProtocolAdapterBuilder({
    acp: m => { built.push(['acp', m.id]); return { id: m.id } },
    'stream-json': m => { built.push(['stream-json', m.id]); return { id: m.id } },
  })
  const legacy = validateHarnessManifest(acpManifest())
  const sj = validateHarnessManifest(sjManifest())
  build(legacy)
  build(sj)
  assert.deepEqual(built, [['acp', 'demo-acp'], ['stream-json', 'mock-stream']])
  const onlyAcp = createProtocolAdapterBuilder({ acp: m => ({ id: m.id }) })
  const map = createHarnessAdapters({ registry: { list: () => [legacy, sj] }, build: onlyAcp, log: quiet })
  assert.deepEqual([...map.keys()], ['demo'])
  assert.equal(map.failed.length, 1)
  assert.match(map.failed[0].error, /no adapter for protocol "stream-json"/)
})

test('k65 protocol: the shipped registry routes 12 ACP + 4 stream-json + 1 pi-rpc manifests and the real factories build them', async () => {
  const reg = createHarnessRegistry({ log: quiet })
  assert.deepEqual(reg.skipped(), [])
  const byProto = p => reg.list().filter(m => protocolOf(m) === p).map(m => m.id)
  assert.deepEqual(byProto('stream-json'), ['amp-cli', 'cursor-cli', 'qoder-cli', 'zcode-cli'])
  assert.equal(byProto('acp').length, 12)
  assert.deepEqual(byProto('pi-rpc'), ['pi-rpc'])
  const { createAcpAdapter } = await import('../src/harness/acp/adapter.mjs')
  const { createPiRpcAdapter } = await import('../src/harness/pi-rpc/adapter.mjs')
  const map = createHarnessAdapters({
    registry: reg,
    log: quiet,
    build: createProtocolAdapterBuilder({
      acp: m => createAcpAdapter({ manifest: m, log: quiet }),
      'stream-json': m => createStreamJsonAdapter({ manifest: m, log: quiet }),
      'pi-rpc': m => createPiRpcAdapter({ manifest: m, log: quiet }),
    }),
  })
  assert.deepEqual(map.failed, [])
  assert.equal(map.get('pi').protocol, 'pi-rpc')
  for (const id of byProto('stream-json')) {
    const a = [...map.values()].find(x => x.id === id)
    assert.equal(a.protocol, 'stream-json', id)
  }
  for (const id of byProto('acp')) assert.equal([...map.values()].find(x => x.id === id).protocol, undefined, `${id} is still the ACP adapter`)
})

// ── 2. manifest rules of the family ────────────────────────────────────────────────────────────────────────────
test('k65 manifest: stream-json must declare its real matrix and a usable launch', () => {
  const bad = [
    [m => { m._meta['infinite-code'].capabilities.interject = true }, /interject/],
    [m => { m._meta['infinite-code'].capabilities.checkpoint = false }, /checkpoint/],
    [m => { m._meta['infinite-code'].capabilities.loadSession = true }, /loadSession/],
    [m => { m._meta['infinite-code'].capabilities.http_mcp = true }, /http_mcp/],
    [m => { m.launch.args = m.launch.args.filter(a => a !== '{{prompt}}') }, /exactly one \{\{prompt\}\}/],
    [m => { m.launch.args.push('{{nope}}') }, /unknown placeholder/],
    [m => { m._meta['infinite-code'].acpProtocolVersion = 1 }, /ACP-only/],
    [m => { m._meta['infinite-code'].mode = 'yolo' }, /set_mode/],
    [m => { m._meta['infinite-code'].timeouts = { sessionNewMs: 1000 } }, /unknown field/],
    [m => { m._meta['infinite-code'].streamJson.dialect = 'gemini' }, /dialect/],
    [m => { delete m._meta['infinite-code'].streamJson }, /streamJson/],
    [m => { delete m.launch; m.distribution = { npx: { package: 'x@9.8.7' } } }, /launch/],
  ]
  for (const [mutate, re] of bad) {
    const m = sjManifest()
    mutate(m)
    assert.throws(() => validateHarnessManifest(m), e => e.code === 'HARNESS_MANIFEST_INVALID' && re.test(e.message), re.source)
  }
  const ok = resolveStreamJsonManifest(sjManifest({ mcpArgs: ['--mcp-config', '{{mcpConfigJson}}'], timeouts: { idleMs: 5000 } }))
  assert.deepEqual(ok.matrix, { interject: false, checkpoint: 'restart', compaction: false })
  assert.equal(ok.timeouts.idleMs, 5000)
  assert.equal(ok.capabilities.http_mcp, true)
})

test('k65 manifest: ACP rules are unchanged (no "restart", no idleMs, no streamJson on an ACP manifest)', () => {
  assert.deepEqual([...MATRIX_CAPABILITY_VALUES], [true, false, 'version'])
  assert.throws(() => validateHarnessManifest(acpManifest({ capabilities: { loadSession: true, resumeSession: false, usage: true, http_mcp: true, checkpoint: 'restart' } })), /checkpoint/)
  assert.throws(() => validateHarnessManifest(acpManifest({ timeouts: { idleMs: 1000 } })), /unknown field/)
  assert.throws(() => validateHarnessManifest(acpManifest({ streamJson: { dialect: 'claude', prompt: 'arg' } })), /only allowed with protocol/)
  assert.throws(() => validateHarnessManifest(acpManifest({ acpProtocolVersion: undefined })), /acpProtocolVersion/)
})

// ── 3. JSON-lines reader ───────────────────────────────────────────────────────────────────────────────────────
test('k65 lines: half lines, a UTF-8 char cut in two, CRLF, blank lines, log lines, non-object JSON, trailing line', () => {
  const events = []
  const text = []
  const r = createJsonLineReader({ onEvent: o => events.push(o), onText: l => text.push(l) })
  const a = Buffer.from(JSON.stringify({ t: 'a', s: '你好' }) + '\n', 'utf8')
  const cut = a.indexOf(Buffer.from('你')) + 1
  r.push(a.subarray(0, 3)); r.push(a.subarray(3, cut)); r.push(a.subarray(cut))
  r.push('npm warn deprecated thing\n\n   \r\n')
  r.push(JSON.stringify({ t: 'b' }) + '\r\n')
  r.push('[1,2]\n{not json}\n')
  r.push('{"t":"c"') // no newline yet
  assert.deepEqual(events.map(e => e.t), ['a', 'b'])
  r.push('}')
  r.end() // the process exited: flush the trailing line
  assert.deepEqual(events.map(e => e.t), ['a', 'b', 'c'])
  assert.equal(events[0].s, '你好')
  assert.deepEqual(text, ['npm warn deprecated thing', '[1,2]', '{not json}'])
  assert.deepEqual(r.counts, { events: 3, text: 3, blank: 2, oversize: 0 })
})

test('k65 lines: a line over maxLineBytes is dropped whole (also across chunks) and the stream recovers', () => {
  const events = []
  const sizes = []
  const r = createJsonLineReader({ onEvent: o => events.push(o), onOversize: n => sizes.push(n), maxLineBytes: 100 })
  r.push('{"t":"x","pad":"' + 'y'.repeat(60))
  r.push('y'.repeat(80) + '"}\n{"t":"after"}\n')
  r.push('z'.repeat(150) + '\n')
  r.push('{"t":"last"}\n')
  r.push('w'.repeat(300)) // oversize trailing line without newline
  r.end()
  assert.deepEqual(events.map(e => e.t), ['after', 'last'])
  assert.equal(sizes.length, 3)
  assert.ok(sizes.every(n => n > 100))
})

// ── 4. dialects on real recordings (真进程录制) ─────────────────────────────────────────────────────────────────
const recorded = name => readFileSync(join(REC, name), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const runDialect = (dialect, objs) => { const d = createDialect(dialect); return objs.flatMap(o => d.handle(o)) }

test('k65 dialect claude (真进程录制 claude 2.1.304): partial deltas once, tool start/result, result usage', () => {
  const outs = runDialect('claude', recorded('claude-2.1.304-tool-turn.jsonl'))
  const init = outs.find(o => o.kind === 'init')
  assert.equal(init.model, 'vendor/claude-opus-5.5')
  const ev = outs.filter(o => o.kind === 'event').map(o => o.event)
  const tools = ev.filter(e => e.type.startsWith('tool.'))
  assert.deepEqual(tools.map(e => e.type), ['tool.started', 'tool.completed'])
  assert.equal(tools[0].name, 'Bash')
  assert.equal(tools[0].input.command, 'echo hello-k65')
  assert.equal(tools[1].callId, tools[0].callId)
  assert.match(tools[1].result.text, /hello-k65/)
  const text = ev.filter(e => e.type === 'text.delta').map(e => e.text).join('')
  assert.equal(text.trim(), 'DONE', 'text from stream_event deltas is not repeated from the assistant message')
  const result = outs.find(o => o.kind === 'result')
  assert.equal(result.ok, true)
  assert.equal(result.text, 'DONE')
  assert.ok(result.usage.input_tokens > 0)
})

test('k65 dialect codex (真进程录制 codex-cli 0.138.0): command_execution → tool events, agent_message text, turn.completed', () => {
  const outs = runDialect('codex', recorded('codex-0.138.0-tool-turn.jsonl'))
  assert.equal(outs[0].kind, 'init')
  assert.ok(outs.some(o => o.kind === 'notice' && /deprecated/.test(o.text)), 'the error item is a notice, not a failure')
  const ev = outs.filter(o => o.kind === 'event').map(o => o.event)
  assert.deepEqual(ev.map(e => e.type), ['tool.started', 'tool.completed', 'text.delta'])
  assert.equal(ev[0].name, 'shell')
  assert.match(ev[1].result.text, /hello-k65/)
  assert.equal(ev[2].text.trim(), 'DONE')
  const result = outs.find(o => o.kind === 'result')
  assert.deepEqual([result.ok, result.text, result.usage.output_tokens], [true, 'DONE', 8])
})

test('k65 dialect antigravity (真进程录制 agy 1.5.28): init + error result carry the server refusal verbatim', () => {
  const outs = runDialect('antigravity', recorded('agy-1.5.28-account-disabled.jsonl'))
  assert.equal(outs[0].kind, 'init')
  assert.match(outs[0].sessionId, /^[0-9a-f-]{36}$/)
  const result = outs.find(o => o.kind === 'result')
  assert.equal(result.ok, false)
  assert.match(result.error, /disabled in this account/)
  assert.equal(classifyHarnessFailure({ code: 'HARNESS_STREAM_ERROR', message: result.error }).matchedRuleId, 'R19_provider_account_refused')
})

test('k65 dialects cursor / zcode (上游文档形状，未经真 CLI 验证): tool + text + result mapping', () => {
  const cursor = runDialect('cursor', [
    { type: 'system', subtype: 'init', session_id: 's1', model: 'gpt-x' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking.' }] } },
    { type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { shellToolCall: { args: { command: 'ls' } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: { shellToolCall: { args: { command: 'ls' }, result: { success: { stdout: 'a\n' } } } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } }, // closing repeat
    { type: 'result', subtype: 'success', is_error: false, result: 'Looking.Done.' },
  ])
  const cev = cursor.filter(o => o.kind === 'event').map(o => o.event)
  assert.deepEqual(cev.map(e => e.type), ['text.delta', 'tool.started', 'tool.completed', 'text.delta'])
  assert.equal(cev[1].name, 'shell')
  const zcode = runDialect('zcode', [
    { type: 'session.started', sessionId: 'z1' },
    { type: 'model.streaming', sessionId: 'z1', payload: { kind: 'text_delta', delta: 'hi' } },
    { type: 'tool.updated', sessionId: 'z1', payload: { kind: 'started', toolCallId: 't1', toolName: 'Bash', input: {} } },
    { type: 'tool.updated', sessionId: 'z1', payload: { kind: 'failed', toolCallId: 't1', error: 'denied' } },
    { type: 'turn.failed', sessionId: 'z1', payload: { error: { message: 'quota exceeded' } } },
    { type: 'result', sessionId: 'z1', response: 'hi' },
  ])
  assert.deepEqual(zcode.filter(o => o.kind === 'event').map(o => o.event.type), ['text.delta', 'tool.started', 'tool.failed'])
  assert.deepEqual(zcode.filter(o => o.kind === 'result').map(o => [o.ok, o.error]), [[false, 'quota exceeded']])
})

// ── 5. adapter on the simulator (模拟器) ─────────────────────────────────────────────────────────────────────────
test('k65 adapter (模拟器): initialize = --version handshake; one turn maps events, returns usage, marks health available', async () => {
  const adapter = createStreamJsonAdapter({ manifest: sjManifest({ scenario: 'ok' }), log: quiet })
  const events = collect(adapter)
  try {
    assert.equal(adapter.health().state, 'unknown')
    assert.deepEqual(await adapter.detect(), { installed: true, version: '9.8.7' })
    await adapter.createSession({ sessionId: 'k1', cwd: REPO, mcpServers: [] })
    const r = await adapter.prompt('k1', 'hello')
    assert.equal(r.stopReason, 'end_turn')
    assert.deepEqual(r.usage, { input_tokens: 11, output_tokens: 7 })
    const types = events.filter(e => e.type !== 'status').map(e => e.type)
    assert.deepEqual(types, ['text.delta', 'text.delta', 'tool.started', 'tool.completed', 'text.delta'])
    assert.ok(events.every(e => e.sessionId === 'k1'))
    const text = events.filter(e => e.type === 'text.delta').map(e => e.text).join('')
    assert.equal(text, '你好，world\n\necho:5', 'cut UTF-8 + CRLF + skipped duplicate + tool gap')
    assert.equal(adapter.health().state, 'available')
    assert.equal(adapter.getSessionModel('k1').currentModelId, 'mock-model-1')
  } finally { await adapter.dispose() }
})

test('stream-json (模拟器): missing effortArgs is translated inside the full effort failure', async () => {
  const adapter = createStreamJsonAdapter({ manifest: sjManifest(), log: quiet })
  try {
    await adapter.createSession({ sessionId: 'effort', cwd: REPO })
    const result = await adapter.setModel('effort', { effort: 'HIGH' })
    assert.equal(result.effort.unsupported, true)
    assert.equal(result.reason, result.effort.reason)
    assert.equal(kernelText(result.reason), 'effort high 未生效（mock-stream 未声明 streamJson.effortArgs）')
    writeLocale('en')
    assert.equal(kernelText(result.reason), 'effort high was not applied (mock-stream has no streamJson.effortArgs)')
  } finally {
    writeLocale('zh')
    await adapter.dispose()
  }
})

test('k65 adapter (模拟器): initialize handshake failure → not installed / health error', async () => {
  const missing = sjManifest()
  missing.launch.command = '/nonexistent/k65-cli'
  const a = createStreamJsonAdapter({ manifest: missing, log: quiet })
  assert.deepEqual(await a.detect(), { installed: false, version: '' })
  assert.equal(a.health().state, 'not-installed')
  const b = createStreamJsonAdapter({ manifest: sjManifest(), env: { MOCK_VERSION_FAIL: '1' }, log: quiet })
  await assert.rejects(b.createSession({ sessionId: 'x', cwd: REPO }), e => e.code === 'HARNESS_STREAM_ERROR' && e.exitCode === 2 && /cannot start/.test(e.message))
  assert.equal(b.health().state, 'error')
})

test('k65 adapter (模拟器): exit codes and error results classify through the shared failure-classifier', async () => {
  const run = async scenario => {
    const a = createStreamJsonAdapter({ manifest: sjManifest({ scenario }), log: quiet })
    try {
      await a.createSession({ sessionId: 's', cwd: REPO })
      const err = await a.prompt('s', 'x').then(() => null, e => e)
      return { err, health: a.health(), cls: err && classifyHarnessFailure(err) }
    } finally { await a.dispose() }
  }
  const early = await run('early-exit')
  assert.equal(early.err.code, 'HARNESS_STREAM_ERROR')
  assert.equal(early.err.exitCode, 3)
  assert.match(early.err.stderr, /simulated crash/)
  assert.equal(early.cls.matchedRuleId, 'K_HARNESS_STREAM_ERROR', 'no provider rule matched → the wrapper registry entry')
  assert.equal(early.health.state, 'unknown', 'a crash inside a started turn is not the harness availability')

  const auth = await run('error-result')
  assert.match(auth.err.message, /401 Invalid API key/)
  assert.equal(auth.cls.matchedRuleId, 'R18_provider_auth_invalid', 'wrapper code: provider text rule wins')
  assert.equal(auth.health.state, 'needs-auth')

  const login = await run('not-logged-in')
  assert.match(login.err.message, /without a result event: Error: Authentication required/)
  assert.equal(login.health.state, 'needs-auth')

  const e127 = await run('exit127')
  assert.equal(e127.err.exitCode, 127)
  assert.equal(e127.health.state, 'not-installed')

  const none = await run('no-result')
  assert.match(none.err.message, /exited \(code=0 signal=null\) without a result event/)
})

test('k65 adapter (模拟器): no init line within initializeMs / no output within idleMs → HARNESS_STREAM_TIMEOUT, process killed', async () => {
  const pidOf = file => JSON.parse(readFileSync(file, 'utf8')).pid
  const dir = tmp('ic-k65-to-')
  try {
    const f1 = join(dir, 'a.json')
    const a = createStreamJsonAdapter({ manifest: sjManifest({ scenario: 'silent', argvFile: f1, timeouts: { initializeMs: 600, exitGraceMs: 300 } }), log: quiet })
    await a.createSession({ sessionId: 's', cwd: REPO })
    const t0 = Date.now()
    const e1 = await a.prompt('s', 'x').then(() => null, e => e)
    assert.equal(e1.code, 'HARNESS_STREAM_TIMEOUT')
    assert.equal(e1.stage, 'initialize')
    assert.ok(Date.now() - t0 < 5000)
    assert.equal(alive(pidOf(f1)), false)
    assert.equal(a.health().state, 'error')
    assert.equal(classifyHarnessFailure(e1).matchedRuleId, 'K_HARNESS_STREAM_TIMEOUT')

    const f2 = join(dir, 'b.json')
    const b = createStreamJsonAdapter({ manifest: sjManifest({ scenario: 'stall', argvFile: f2, timeouts: { idleMs: 500, exitGraceMs: 300 } }), log: quiet })
    await b.createSession({ sessionId: 's', cwd: REPO })
    const e2 = await b.prompt('s', 'x').then(() => null, e => e)
    assert.equal(e2.code, 'HARNESS_STREAM_TIMEOUT')
    assert.equal(e2.stage, 'idle')
    assert.equal(alive(pidOf(f2)), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('k65 adapter (模拟器): cancel ends the turn as cancelled; a CLI ignoring SIGTERM is SIGKILLed after exitGraceMs', async () => {
  const dir = tmp('ic-k65-cancel-')
  try {
    for (const scenario of ['slow', 'ignore-term']) {
      const f = join(dir, `${scenario}.json`)
      const a = createStreamJsonAdapter({ manifest: sjManifest({ scenario, argvFile: f, timeouts: { exitGraceMs: 400 } }), log: quiet })
      const events = collect(a)
      await a.createSession({ sessionId: 's', cwd: REPO })
      const p = a.prompt('s', 'x')
      while (!events.some(e => e.type === 'text.delta')) await sleep(20)
      const t0 = Date.now()
      await a.cancel('s')
      const r = await p
      assert.equal(r.stopReason, 'cancelled', scenario)
      const pid = JSON.parse(readFileSync(f, 'utf8')).pid
      assert.equal(alive(pid), false, `${scenario}: process gone`)
      if (scenario === 'ignore-term' && process.platform !== 'win32') assert.ok(Date.now() - t0 >= 350, 'needed the SIGKILL escalation')
      assert.equal(a.sessionTurns('s')[0].outcome, 'cancelled')
      await a.dispose()
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('k65 adapter (模拟器): restart semantics — turn 2 is a new process whose prompt carries the turn-1 summary', async () => {
  const dir = tmp('ic-k65-restart-')
  try {
    for (const mode of ['arg', 'stdin']) {
      const f = join(dir, `${mode}.json`)
      const a = createStreamJsonAdapter({ manifest: sjManifest({ scenario: 'echo', prompt: mode, argvFile: f }), log: quiet })
      const events = collect(a)
      await a.createSession({ sessionId: 's', cwd: REPO })
      await a.prompt('s', 'first question')
      const first = JSON.parse(readFileSync(f, 'utf8'))
      assert.equal(first.prompt, 'first question', `${mode}: turn 1 unchanged`)
      await a.prompt('s', 'second question')
      const second = JSON.parse(readFileSync(f, 'utf8'))
      assert.notEqual(second.pid, first.pid, 'a new process')
      assert.match(second.prompt, /no session resume \(stream-json, checkpoint=restart\)/)
      assert.match(second.prompt, /### Turn 1\nUser: first question\nAssistant: ECHO<first question>/)
      assert.match(second.prompt, /### Current message\nsecond question$/)
      assert.ok(events.some(e => e.type === 'status' && /重开：新进程 \+ 前 1 轮摘要/.test(e.message)))
      assert.deepEqual(a.sessionTurns('s').map(t => t.outcome), ['completed', 'completed'])
      await a.dispose()
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('k65 restart prompt: budget keeps the newest turns and says how many were omitted', () => {
  const turns = Array.from({ length: 6 }, (_, i) => ({ user: `u${i}`, assistant: 'a'.repeat(900), tools: ['Bash', 'Bash'], outcome: i === 2 ? 'failed' : 'completed' }))
  const p = buildRestartPrompt(turns, 'now', { totalChars: 2000, userChars: 100, assistantChars: 900 })
  assert.match(p, /\(4 older turn\(s\) omitted\)/)
  assert.ok(!p.includes('User: u3'))
  assert.match(p, /### Turn 5\nUser: u4/)
  assert.match(p, /\(tools used: Bash\)/)
  assert.equal(buildRestartPrompt([], 'only'), 'only')
})

test('k65 adapter (模拟器): MCP — refused without injection, substituted with it, verified by tools/list', async () => {
  const mcp = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:47101/mcp/tok-1', headers: [] }]
  const none = createStreamJsonAdapter({ manifest: sjManifest(), log: quiet })
  await assert.rejects(none.createSession({ sessionId: 's', cwd: REPO, mcpServers: mcp }), e => e.code === 'HARNESS_MCP_UNSUPPORTED')
  assert.equal(none.checkKernelMcp(), false)
  assert.equal(none.health().state, 'error')
  const vars = mcpVarsFor(mcp)
  assert.deepEqual(JSON.parse(vars.mcpConfigJson), { mcpServers: { 'infinite-code': { type: 'http', url: 'http://127.0.0.1:47101/mcp/tok-1' } } })
  assert.deepEqual(JSON.parse(vars.mcpServersJson), { 'infinite-code': { type: 'http', url: 'http://127.0.0.1:47101/mcp/tok-1' } })
  assert.equal(vars.mcpUrlJson, '"http://127.0.0.1:47101/mcp/tok-1"')

  const dir = tmp('ic-k65-mcp-')
  try {
    const f = join(dir, 'argv.json')
    const listedCalls = []
    const ok = createStreamJsonAdapter({
      manifest: sjManifest({ scenario: 'echo', argvFile: f, mcpArgs: ['--mcp-config', '{{mcpConfigJson}}', '-c', 'mcp_servers.{{mcpName}}.url={{mcpUrlJson}}'] }),
      log: quiet,
      mcpListed: o => { listedCalls.push(o); return true },
    })
    assert.equal(ok.checkKernelMcp(), true)
    await ok.createSession({ sessionId: 's', cwd: REPO, mcpServers: mcp })
    await ok.prompt('s', 'x')
    const { argv } = JSON.parse(readFileSync(f, 'utf8'))
    assert.ok(argv.includes(vars.mcpConfigJson))
    assert.ok(argv.includes('mcp_servers.infinite-code.url="http://127.0.0.1:47101/mcp/tok-1"'))
    assert.equal(listedCalls[0].sessionId, 's')
    await ok.dispose()

    const notListed = createStreamJsonAdapter({
      manifest: sjManifest({ scenario: 'slow', mcpArgs: ['--mcp-config', '{{mcpConfigJson}}'], timeouts: { mcpListedMs: 300, exitGraceMs: 300 } }),
      log: quiet,
      mcpListed: () => false,
    })
    await notListed.createSession({ sessionId: 's', cwd: REPO, mcpServers: mcp })
    await assert.rejects(notListed.prompt('s', 'x'), e => e.code === 'HARNESS_MCP_NOT_LISTED')
    assert.equal(notListed.health().state, 'error')
    await notListed.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('k65 adapter (模拟器): a giant stdout line is dropped and the turn still completes', async () => {
  const a = createStreamJsonAdapter({ manifest: sjManifest({ scenario: 'oversize' }), log: quiet, maxLineBytes: 64 * 1024 })
  const events = collect(a)
  try {
    await a.createSession({ sessionId: 's', cwd: REPO })
    const r = await a.prompt('s', 'x')
    assert.equal(r.stopReason, 'end_turn')
    assert.deepEqual(events.filter(e => e.type === 'text.delta').map(e => e.text), ['after-giant'])
  } finally { await a.dispose() }
})

test('k65 session-runtime (模拟器): a stream-json run settles once with the assistant message, the runtime needs no change', async () => {
  const dir = tmp('ic-k65-rt-')
  const adapter = createStreamJsonAdapter({ manifest: sjManifest({ scenario: 'ok' }), log: quiet })
  const emitted = []
  const runtime = createSessionRuntime({ dataDir: dir, adapters: new Map([['mock', adapter]]), defaultAgent: 'mock', log: quiet, defaultCwd: REPO, emitPluginEvent: (type, data) => emitted.push({ type, data }) })
  try {
    const s = runtime.createSession({ agent: 'mock', cwd: REPO })
    runtime.run(s.id, 'hello')
    while (!emitted.some(e => TERMINAL_PLUGIN_EVENTS.includes(e.type))) await sleep(20)
    await sleep(100)
    assert.deepEqual(emitted.filter(e => TERMINAL_PLUGIN_EVENTS.includes(e.type)).map(e => e.type), ['chat.run.completed'])
    const msgs = runtime.messages(s.id).messages
    const last = msgs[msgs.length - 1]
    assert.equal(last.role, 'assistant')
    assert.equal(last.content, '你好，world\n\necho:5')
    assert.equal(last.tool_calls[0].name, 'Bash')
  } finally {
    runtime.close()
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 6. capability matrix as get-state reports it ───────────────────────────────────────────────────────────────
test('k65 matrix: get-state.harnesses marks stream-json rows interject=false / checkpoint=restart / compaction as declared', async () => {
  const { createCoreEngine } = await import('../src/core/index.mjs')
  const dir = tmp('ic-k65-state-')
  const core = createCoreEngine({ dataDir: join(dir, 'core'), workspaceDir: dir, registry: createHarnessRegistry({ log: quiet }), adapters: new Map(), log: quiet })
  try {
    const st = await core.dispatchRpc('get-state', {})
    const rows = Object.fromEntries(st.harnesses.map(h => [h.id, h]))
    for (const id of ['amp-cli', 'cursor-cli', 'qoder-cli', 'zcode-cli']) {
      assert.equal(rows[id].protocol, 'stream-json', id)
      assert.equal(rows[id].capabilities.interject, false, id)
      assert.equal(rows[id].capabilities.checkpoint, 'restart', id)
      assert.equal(rows[id].capabilities.loadSession, false, id)
    }
    assert.equal(rows['antigravity-cli'].protocol, 'acp')
    assert.equal(rows['antigravity-cli'].capabilities.http_mcp, true)
    assert.equal(rows['cursor-cli'].capabilities.compaction, false)
    assert.deepEqual([rows['qoder-cli'].capabilities.http_mcp, rows['amp-cli'].capabilities.http_mcp, rows['cursor-cli'].capabilities.http_mcp], [true, true, false])
    assert.equal(rows['codex-acp'].protocol, 'acp')
    assert.equal(rows['hermes-acp'].protocol, 'acp')
    assert.notEqual(rows['codex-acp'].capabilities.checkpoint, 'restart')
  } finally {
    await core.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('k65 status: an unprobed stream-json harness is unknown, never "available"', () => {
  const m = validateHarnessManifest(sjManifest())
  const st = harnessStatus({ manifest: m, adapter: createStreamJsonAdapter({ manifest: m, log: quiet }), PATH: process.env.PATH })
  assert.equal(st.state, 'unknown')
  assert.equal(st.via, 'launch')
})

test('k65 settings matrix lib: protocol column and "restart" checkpoint label', async () => {
  const { capabilityLabel, protocolLabel, MATRIX_COLUMNS } = await import('../frontend/src/lib/harness-matrix.js')
  assert.deepEqual(MATRIX_COLUMNS.map(c => c.key), ['interject', 'checkpoint', 'compaction'])
  assert.equal(capabilityLabel('restart').text, '重开')
  assert.deepEqual([true, false, 'version', null].map(v => capabilityLabel(v).text), ['支持', '不支持', '视版本', '未声明'])
  assert.equal(protocolLabel({ protocol: 'stream-json' }).text, 'stream-json')
  assert.equal(protocolLabel({}).text, 'ACP')
  const jsx = zhSource(readFileSync(join(REPO, 'frontend', 'src', 'components', 'HarnessMatrix.jsx'), 'utf8'))
  assert.match(jsx, /<th>引擎 · 协议<\/th>/)
  assert.match(jsx, /data-protocol=/)
})

test('k65 doctor: a missing optional stream-json CLI is listed without WARN; a missing default still FAILs; ACP optional still WARNs', async () => {
  const { runDoctor } = await import('../src/doctor.mjs')
  const dir = tmp('ic-k65-doctor-')
  const write = m => { mkdirSync(join(dir, 'h', m.id), { recursive: true }); writeFileSync(join(dir, 'h', m.id, 'harness.json'), JSON.stringify(m)) }
  const acpOk = acpManifest(); acpOk.launch.command = process.execPath
  const sjMissing = sjManifest(); sjMissing.launch.command = '/nonexistent/k65-cli'
  write(acpOk)
  write(sjMissing)
  const cli = async harness => (await runDoctor({ dataDir: join(dir, 'dd'), workspace: join(dir, 'ws'), harness, harnessesDir: join(dir, 'h') })).checks.find(c => c.id === 'harness-cli')
  try {
    const a = await cli('demo-acp')
    assert.equal(a.status, 'pass')
    assert.match(a.summary, /可选 stream-json CLI 未安装（按需自行安装，不计告警）：mock-stream\(\/nonexistent\/k65-cli\)/)
    assert.equal((await cli('mock-stream')).status, 'fail', 'the default harness missing is a failure whatever its protocol')
    const acpMissing = acpManifest(); acpMissing.id = 'other-acp'; acpMissing._meta['infinite-code'].engine = 'other'; acpMissing.launch.command = '/nonexistent/acp-cli'
    write(acpMissing)
    assert.equal((await cli('demo-acp')).status, 'warn', 'ACP optional harness missing: unchanged WARN')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
