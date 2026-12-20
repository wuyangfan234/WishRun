// K6-1: generic ACP adapter (src/harness/acp/adapter.mjs), its manifest, the session/update mapper, and the three
// fixes G8 / G13 / G14. G13 and G14 run against a real child process (test/fixtures/fake-acp-agent.mjs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import { createFileGate } from './helpers/deterministic.mjs'
import {
  IGNORED_SESSION_UPDATES, MAPPED_SESSION_UPDATES, SESSION_UPDATE_KINDS, TOOL_CALL_STATUSES, mapSessionUpdate,
} from '../src/harness/acp/map-update.mjs'
import {
  createAcpAdapter, normalizeMcpServer, resolveAcpManifest, selectPermissionOption, DEFAULT_TIMEOUTS,
  classifyPermissionRequest, resolveModelTarget, normalizeModelTarget, modelMatchesTarget,
} from '../src/harness/acp/adapter.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { dirname } from 'node:path'
import { HERMES_ACP_MANIFEST, createHermesAcpAdapter, mapSessionUpdate as reexported } from '../src/adapters/hermes-acp.mjs'
import { applyModelConfig, createSessionRuntime, PLUGIN_EVENTS, TERMINAL_PLUGIN_EVENTS } from '../src/session-runtime.mjs'
import { createAcpClient as createRealClient } from '../src/acp/client.mjs'

const fixture = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const SCHEMA = JSON.parse(readFileSync(fixture('acp-schema-v1.36.1.json'), 'utf8'))
const AGENT = fixture('fake-acp-agent.mjs')
// #150: registered temp roots (pid + worktree), so an aborted run leaves something the hygiene sweep can reclaim.
const tempDir = () => makeTempRoot('infinite-code-acp-')
const quiet = () => {
  const lines = []
  const push = level => (message, data) => lines.push({ level, message: String(message), data })
  return { lines, info: push('info'), warn: push('warn'), error: push('error') }
}
const waitFor = async (fn, { timeoutMs = 8000, label = 'condition' } = {}) => {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(r => setTimeout(r, 20))
  }
}
const readLog = file => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])

function manifest(over = {}) {
  const meta = {
    protocol: 'acp', acpProtocolVersion: 1,
    mcp: { transport: 'http', ignoreAdvertisedCapability: true },
    permission: 'allow',
    capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: false },
    ...(over.meta || {}),
  }
  return { id: 'fake-acp', name: 'Fake', launch: { command: process.execPath, args: [AGENT], env: over.env || {} }, _meta: { 'infinite-code': meta } }
}

// ── G8 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('G8: the mapper universe is exactly the 19 sessionUpdate kinds of ACP schema-v1.36.1', () => {
  assert.equal(SCHEMA.source, 'https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/schema-v1.36.1/schema/v1/schema.json')
  assert.equal(SCHEMA.sessionUpdate.length, 19)
  assert.deepEqual([...SESSION_UPDATE_KINDS], SCHEMA.sessionUpdate)
  assert.deepEqual([...TOOL_CALL_STATUSES], SCHEMA.toolCallStatus)
  const mapped = Object.keys(MAPPED_SESSION_UPDATES)
  const ignored = Object.keys(IGNORED_SESSION_UPDATES)
  assert.deepEqual(mapped.filter(k => ignored.includes(k)), [], 'a kind is mapped or ignored, never both')
  assert.deepEqual([...mapped, ...ignored].sort(), [...SCHEMA.sessionUpdate].sort(), 'every kind is decided, nothing extra')
})

test('G8: ignored kinds (pinned list) map to nothing, each with a stated reason', () => {
  const IGNORED = [
    'user_message_chunk', 'plan_removed', 'available_commands_update', 'config_option_update', 'session_info_update',
    'compaction_summary_chunk', 'subagent_update', 'session_message', 'session_message_chunk',
  ]
  assert.deepEqual(Object.keys(IGNORED_SESSION_UPDATES), IGNORED)
  for (const kind of IGNORED) {
    assert.match(IGNORED_SESSION_UPDATES[kind], /\S{10}/, `${kind} has a reason`)
    assert.deepEqual(mapSessionUpdate({ sessionUpdate: kind, content: { type: 'text', text: 'x' }, title: 't', entries: [] }), [], kind)
  }
})

test('G8: each mapped kind produces its event', () => {
  const t = { type: 'text', text: 'hi' }
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'agent_message_chunk', content: t }), [{ type: 'text.delta', text: 'hi' }])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'agent_thought_chunk', content: t }), [{ type: 'reasoning.delta', text: 'hi' }])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Read', rawInput: { p: 1 } }), [{ type: 'tool.started', callId: 'c1', name: 'Read', input: { p: 1 } }])
  const done = { sessionUpdate: 'tool_call_update', toolCallId: 'c1', content: [{ type: 'content', content: t }] }
  assert.deepEqual(mapSessionUpdate({ ...done, status: 'completed' }), [{ type: 'tool.completed', callId: 'c1', result: { text: 'hi' } }])
  assert.deepEqual(mapSessionUpdate({ ...done, status: 'failed' }), [{ type: 'tool.failed', callId: 'c1', error: 'hi' }])
  for (const status of ['pending', 'in_progress', undefined]) assert.deepEqual(mapSessionUpdate({ ...done, status }), [], `status ${status}`)
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'plan', entries: [] }), [{ type: 'status', phase: 'planning', message: 'plan updated' }])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'plan_update', planId: 'p', entries: [] }), [{ type: 'status', phase: 'planning', message: 'plan updated' }])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'code' }), [{ type: 'status', phase: 'working', message: 'mode: code' }])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'notice', severity: 'info', title: 'Rate limited' }), [{ type: 'status', phase: 'working', message: 'notice: Rate limited' }])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'compaction_update', compactionId: 'k', status: 'in_progress' }), [{ type: 'status', phase: 'compressing', message: 'compaction in_progress' }])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'usage_update', used: 1200, size: 200000, cost: { amount: 0.02, currency: 'USD' } }), [{ type: 'usage', usage: { contextUsed: 1200, contextSize: 200000, cost: { amount: 0.02, currency: 'USD' } } }])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'usage_update', used: 1200 }), [], 'used/size are required by the schema')
})

test('G8: kinds and statuses outside ACP v1 that K4 accepted now map to nothing', () => {
  const t = { type: 'text', text: 'hi' }
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'agent_message_delta', content: t }), [])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'agent_thought_delta', content: t }), [])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'error' }), [])
  assert.deepEqual(mapSessionUpdate(null), [])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'unknown_thing' }), [])
})

test('replay: recorded acp-frames.jsonl maps frame for frame as the K4 mapper did (golden from bb62240)', () => {
  const golden = JSON.parse(readFileSync(fixture('map-update-golden.acp-frames.json'), 'utf8'))
  assert.equal(golden.baseline, 'bb62240')
  const lines = readFileSync(new URL('./fixtures/recorded/acp-frames.jsonl', import.meta.url), 'utf8').split('\n')
  assert.ok(golden.frames.length >= 15)
  for (const g of golden.frames) {
    const update = JSON.parse(lines[g.line - 1]).frame.params.update
    assert.equal(update.sessionUpdate, g.sessionUpdate)
    assert.deepEqual(mapSessionUpdate(update), g.events, `${g.file}:${g.line}`)
  }
  assert.equal(reexported, mapSessionUpdate, 'src/adapters/hermes-acp.mjs re-exports the same mapper')
})

// ── manifest ────────────────────────────────────────────────────────────────────────────────────────────────────

test('manifest: invalid fields are refused with HARNESS_MANIFEST_INVALID; defaults fill timeouts', () => {
  const bad = [
    { id: 'Bad' },
    { launch: { command: '' } },
    { meta: { mcp: { transport: 'sse' } } },
    { meta: { permission: 'ask' } },
    { meta: { acpProtocolVersion: 2 } },
    { meta: { timeouts: { initializeMs: -1 } } },
    { meta: { capabilities: { loadSession: 'yes' } } },
  ]
  for (const b of bad) {
    const m = manifest(b)
    if (b.id) m.id = b.id
    if (b.launch) m.launch = b.launch
    assert.throws(() => resolveAcpManifest(m), err => err.code === 'HARNESS_MANIFEST_INVALID', JSON.stringify(b))
  }
  const r = resolveAcpManifest(manifest())
  assert.deepEqual({ ...r.timeouts }, { ...DEFAULT_TIMEOUTS })
  assert.equal(r.envAllowlist, null)
})

test('manifest: the Hermes manifest resolves to the K4 launch parameters', () => {
  const r = resolveAcpManifest(HERMES_ACP_MANIFEST)
  assert.equal(r.id, 'hermes-acp')
  assert.equal(r.command, 'hermes')
  assert.deepEqual([...r.args], ['acp', '--accept-hooks'])
  assert.deepEqual({ ...r.mcp }, { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: true })
  assert.equal(r.permission, 'allow')
  assert.deepEqual({ ...r.timeouts }, {
    initializeMs: 60000,
    sessionNewMs: 120000,
    loadMs: 300000,
    compactMs: 300000,
    cancelMs: 20000,
    exitGraceMs: 15000,
    mcpListedMs: 10000,
    reattachRetries: 5,
    reattachRetryMs: 1000,
  })
  assert.equal(r.mcp.verifyListed, true)
  assert.equal(r.envAllowlist, null, 'Hermes keeps inheriting process.env')
})

test('manifest: command/args/env/timeouts/transport reach the client exactly as declared', async () => {
  const seen = { factory: null, calls: [] }
  const clientFactory = opts => {
    seen.factory = opts
    return {
      async start() {},
      async initialize(_info, o) { seen.calls.push(['initialize', o]); return { agentInfo: { name: 'x', version: '1' }, agentCapabilities: { mcpCapabilities: { http: true } } } },
      async request(method, params, o) { seen.calls.push([method, o, params]); return { sessionId: 'acp-1' } },
      notify() {}, async dispose() {},
    }
  }
  process.env.K61_KEEP = 'kept'
  process.env.K61_DROP = 'dropped'
  try {
    const adapter = createAcpAdapter({
      log: quiet(), clientFactory, env: { EXTRA: '1' },
      manifest: manifest({ env: { LAUNCH_ENV: 'L' }, meta: { envAllowlist: ['K61_KEEP'], timeouts: { initializeMs: 1111, sessionNewMs: 2222 }, mcp: { transport: 'http' }, capabilities: { http_mcp: true } } }),
    })
    await adapter.createSession({ sessionId: 'k1', cwd: '/w', mcpServers: [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/t', headers: [] }] })
    assert.equal(seen.factory.command, process.execPath)
    assert.deepEqual(seen.factory.args, [AGENT])
    assert.equal(seen.factory.inheritEnv, false, 'an envAllowlist turns off process.env inheritance')
    assert.deepEqual(seen.factory.env, { K61_KEEP: 'kept', LAUNCH_ENV: 'L', EXTRA: '1' })
    assert.deepEqual(seen.calls[0], ['initialize', { timeoutMs: 1111 }])
    assert.equal(seen.calls[1][0], 'session/new')
    assert.deepEqual(seen.calls[1][1], { timeoutMs: 2222 })
    assert.equal(seen.calls[1][2].mcpServers[0].type, 'http', 'the agent advertises http, so the entry goes out')
  } finally { delete process.env.K61_KEEP; delete process.env.K61_DROP }
})

test('manifest: HTTP MCP entries are refused (not dropped) when transport or capability does not allow them', async () => {
  const clientFactory = () => ({ async start() {}, async initialize() { return { agentCapabilities: {} } }, async request() { return { sessionId: 'a' } }, notify() {}, async dispose() {} })
  const http = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/t', headers: [] }]
  const stdioOnly = createAcpAdapter({ log: quiet(), clientFactory, manifest: manifest({ meta: { mcp: { transport: 'stdio' } } }) })
  await assert.rejects(stdioOnly.createSession({ sessionId: 's', cwd: '/', mcpServers: http }), err => err.code === 'HARNESS_MCP_UNSUPPORTED')
  const strict = createAcpAdapter({ log: quiet(), clientFactory, manifest: manifest({ meta: { mcp: { transport: 'http', ignoreAdvertisedCapability: false } } }) })
  await assert.rejects(strict.createSession({ sessionId: 's', cwd: '/', mcpServers: http }), /does not advertise mcpCapabilities.http/)
  const hermesLike = createAcpAdapter({ log: quiet(), clientFactory, manifest: manifest() })
  await hermesLike.createSession({ sessionId: 's', cwd: '/', mcpServers: http })
  await strict.createSession({ sessionId: 's2', cwd: '/', mcpServers: [{ name: 'local', command: '/bin/sh', args: [], env: [] }] })
})

// ── G14 ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test('G14: selectPermissionOption follows the policy and never crosses to the other side', () => {
  const all = [{ optionId: 'aa', kind: 'allow_always' }, { optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }, { optionId: 'rr', kind: 'reject_always' }]
  assert.equal(selectPermissionOption(all, 'allow').optionId, 'a', 'allow prefers a one-shot grant')
  assert.equal(selectPermissionOption([{ optionId: 'aa', kind: 'allow_always' }], 'allow').optionId, 'aa')
  assert.equal(selectPermissionOption(all, 'reject').optionId, 'r')
  assert.equal(selectPermissionOption([{ optionId: 'rr', kind: 'reject_always' }], 'reject').optionId, 'rr')
  assert.equal(selectPermissionOption([{ optionId: 'r', kind: 'reject_once' }], 'allow'), null)
  assert.equal(selectPermissionOption([{ optionId: 'a', kind: 'allow_once' }], 'reject'), null)
  assert.throws(() => selectPermissionOption(all, 'ask'), /allow\|reject/)
})

async function runtimeWith(adapter, { mcpUrlFor = sid => `http://127.0.0.1:9/mcp/tok-${sid}` } = {}) {
  const dataDir = tempDir()
  const events = []
  const runtime = createSessionRuntime({
    dataDir, adapter, log: quiet(),
    emitPluginEvent: (type, data) => events.push({ type, ...data }),
    mcpUrlFor,
  })
  const connect = []
  const session = runtime.createSession({ title: 't', cwd: dataDir })
  runtime.connect(session.id, e => connect.push(e))
  const runAndWait = async text => {
    const res = runtime.run(session.id, text)
    await waitFor(() => events.find(e => e.run_id === res.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)), { label: `terminal of ${text}` })
    return res.run_id
  }
  const cleanup = async () => { await adapter.dispose(); runtime.close(); rmSync(dataDir, { recursive: true, force: true }) }
  return { runtime, session, events, connect, runAndWait, cleanup, dataDir }
}

test('G14: policy from the manifest (allow) and an override (reject) reach the real agent, with a log line and a status event', async () => {
  for (const [permission, expected, verb] of [[undefined, 'opt-once', 'allowed'], ['reject', 'opt-deny', 'rejected']]) {
    const log = quiet()
    const adapter = createAcpAdapter({ manifest: manifest(), log, permission, env: { FAKE_ACP_CAPS: JSON.stringify({ mcpCapabilities: {} }) } })
    const rt = await runtimeWith(adapter)
    try {
      const runId = await rt.runAndWait('perm please')
      const deltas = rt.connect.filter(e => e.run_id === runId && e.event === 'message.delta').map(e => e.text).join('')
      assert.equal(deltas, `permission:${expected}`, `policy ${permission ?? 'manifest default'} → ${expected}`)
      const status = rt.connect.find(e => e.run_id === runId && e.event === 'status.update' && /^permission /.test(e.text))
      assert.ok(status, 'a visible status.update for the decision')
      assert.match(status.text, new RegExp(`^permission ${verb} \\((allow|reject)_once\\): write greet.js$`))
      assert.ok(log.lines.some(l => l.level === 'info' && l.message.startsWith(`[acp] permission ${verb}`)), 'and a log line')
      assert.equal(adapter.permission, permission ?? 'allow')
    } finally { await rt.cleanup() }
  }
  assert.throws(() => createAcpAdapter({ manifest: manifest(), permission: 'yolo' }), err => err.code === 'HARNESS_MANIFEST_INVALID')
})

// ── G13 ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test('G13: kill -9 the agent between runs → next run respawns and resumes the session with mcpServers re-sent', async () => {
  const dir = tempDir()
  const agentLog = join(dir, 'agent.jsonl')
  const log = quiet()
  const adapter = createAcpAdapter({ manifest: manifest(), log, env: { FAKE_ACP_LOG: agentLog } })
  const rt = await runtimeWith(adapter)
  try {
    const run1 = await rt.runAndWait('first')
    assert.ok(rt.events.find(e => e.run_id === run1 && e.type === PLUGIN_EVENTS.completed))
    const pid1 = adapter.pid
    assert.ok(pid1 > 0)
    process.kill(pid1, 'SIGKILL')
    await waitFor(() => adapter.pid === null, { label: 'adapter drops the dead client' })
    assert.ok(log.lines.some(l => /process exited; 1 session\(s\) detached/.test(l.message)))

    const run2 = await rt.runAndWait('second')
    assert.ok(rt.events.find(e => e.run_id === run2 && e.type === PLUGIN_EVENTS.completed), 'run after the kill completes')
    const pid2 = adapter.pid
    assert.ok(pid2 > 0 && pid2 !== pid1, 'a new process was spawned')
    const frames = readLog(agentLog)
    const created = frames.find(f => f.pid === pid1 && f.method === 'session/new')
    const resumed = frames.find(f => f.pid === pid2 && f.method === 'session/resume')
    assert.ok(resumed, 'session/resume sent to the new process')
    assert.ok(!frames.some(f => f.pid === pid2 && f.method === 'session/new'), 'no new session needed')
    const acpId = frames.find(f => f.pid === pid1 && f.method === 'session/prompt').params.sessionId
    assert.equal(resumed.params.sessionId, acpId)
    assert.deepEqual(resumed.params.mcpServers, created.params.mcpServers, 'mcpServers re-sent unchanged')
    assert.equal(resumed.params.mcpServers[0].url, `http://127.0.0.1:9/mcp/tok-${rt.session.id}`)
    assert.equal(frames.find(f => f.pid === pid2 && f.method === 'session/prompt').params.sessionId, acpId)
    const text2 = rt.connect.filter(e => e.run_id === run2 && e.event === 'message.delta').map(e => e.text).join('')
    assert.equal(text2, `pid=${pid2} echo:second`)
    assert.ok(rt.connect.some(e => e.run_id === run2 && e.event === 'status.update' && e.text === 'harness restarted; session restored'))
  } finally { await rt.cleanup(); rmSync(dir, { recursive: true, force: true }) }
})

test('G13 (L5): kill -9 during a run → that run fails exactly once, the orphaned turn is cancelled, the next run resumes', async () => {
  const dir = tempDir()
  const agentLog = join(dir, 'agent.jsonl')
  const adapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { reattachRetries: 3, reattachRetryMs: 25 } } }),
    log: quiet(),
    env: { FAKE_ACP_LOG: agentLog, FAKE_ACP_BUSY_FILE: join(dir, 'busy'), FAKE_ACP_BUSY_REJECT_COUNT: '1' },
  })
  const rt = await runtimeWith(adapter)
  try {
    const hung = rt.runtime.run(rt.session.id, 'hang here')
    await waitFor(() => rt.connect.find(e => e.run_id === hung.run_id && e.event === 'message.delta'), { label: 'hung run streaming' })
    const queued = rt.runtime.run(rt.session.id, 'after the crash')
    assert.equal(queued.status, 'queued', 'serial queue still holds the second run')
    process.kill(adapter.pid, 'SIGKILL')
    await waitFor(() => rt.events.find(e => e.run_id === queued.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)), { label: 'queued run terminal' })
    const terminalsOf = id => rt.events.filter(e => e.run_id === id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
    assert.deepEqual(terminalsOf(hung.run_id).map(e => e.type), [PLUGIN_EVENTS.failed], 'exactly one terminal, failed')
    assert.match(terminalsOf(hung.run_id)[0].error, /ACP process exited/)
    assert.deepEqual(terminalsOf(queued.run_id).map(e => e.type), [PLUGIN_EVENTS.completed])
    await new Promise(r => setTimeout(r, 100))
    assert.equal(terminalsOf(hung.run_id).length, 1, 'no late duplicate')
    // The backend still held the dead turn: the new process cancels it, waits out `session_busy`, then resumes.
    const pid1 = readLog(agentLog).find(f => f.method === 'initialize').pid
    const second = readLog(agentLog).filter(f => f.pid !== pid1).map(f => f.method).filter(Boolean)
    assert.equal(second.indexOf('session/cancel') >= 0 && second.indexOf('session/cancel') < second.indexOf('session/resume'), true, `cancel before resume: ${second}`)
    assert.ok(second.filter(mm => mm === 'session/resume').length >= 2, 'first resume hit session_busy and was retried')
    assert.ok(!second.includes('session/new'), 'the session was restored, not replaced')
  } finally { await rt.cleanup(); rmSync(dir, { recursive: true, force: true }) }
})

// ── #130: a restore is not a stop ──────────────────────────────────────────────────────────────────────────────
// Hermes v1.0.4 mounts a session on session/resume (or load) even while its turn still runs or queues in the
// gateway, and a session/cancel from another process never reaches that turn. FAKE_ACP_GATEWAY=1 models exactly that.

const gatewayManifest = (timeouts = {}) => manifest({ meta: { engine: 'hermes', timeouts } })
const terminalsOf = (rt, id) => rt.events.filter(e => e.run_id === id && TERMINAL_PLUGIN_EVENTS.includes(e.type))

// Another client of the same fake gateway. Its pid is logged like any other process's frames.
async function otherClientResume(dir, env, sessionId) {
  const probe = createRealClient({ command: process.execPath, args: [AGENT], cwd: dir, env, log: quiet() })
  try {
    await probe.start()
    await probe.initialize()
    return { pid: probe.pid, result: await probe.request('session/resume', { sessionId, cwd: dir, mcpServers: [] }, { timeoutMs: 3000 }) }
  } finally { await probe.dispose() }
}

for (const state of ['running', 'queued']) {
  test(`#130 G13 Hermes: kill -9 while the gateway turn is ${state} → that run and the queued one fail once each, the session stays reserved although resume would succeed; acknowledged → the same session resumes with the same MCP server`, async () => {
    const dir = tempDir()
    const agentLog = join(dir, 'agent.jsonl')
    const busyFile = join(dir, 'busy')
    const env = { FAKE_ACP_LOG: agentLog, FAKE_ACP_BUSY_FILE: busyFile, FAKE_ACP_GATEWAY: '1', ...(state === 'queued' ? { FAKE_ACP_HANG_STATE: 'queued' } : {}) }
    const adapter = createAcpAdapter({ manifest: gatewayManifest(), log: quiet(), env })
    const rt = await runtimeWith(adapter)
    const sid = rt.session.id
    try {
      const hung = rt.runtime.run(sid, 'hang here')
      await waitFor(() => existsSync(busyFile), { label: 'gateway turn admitted' })
      const queued = rt.runtime.run(sid, 'after the crash')
      assert.equal(queued.status, 'queued')
      const [acpId, recorded = 'running'] = readFileSync(busyFile, 'utf8').split(':')
      assert.equal(recorded, state)
      const pid1 = adapter.pid
      process.kill(pid1, 'SIGKILL')
      await waitFor(() => terminalsOf(rt, queued.run_id).length, { label: 'queued run terminal' })
      assert.deepEqual(terminalsOf(rt, hung.run_id).map(e => e.type), [PLUGIN_EVENTS.failed])
      assert.match(terminalsOf(rt, hung.run_id)[0].error, /ACP process exited/)
      assert.deepEqual(terminalsOf(rt, queued.run_id).map(e => e.type), [PLUGIN_EVENTS.failed])
      assert.match(terminalsOf(rt, queued.run_id)[0].error, /未确认停止/)
      const status = rt.runtime.stopStatus(sid)
      assert.deepEqual(status.held.map(h => [h.acpSessionId, h.reason]), [[acpId, 'process-exited']])
      assert.equal(status.acknowledgeable, true)
      await rt.runtime.stop(sid)
      assert.equal(await rt.runtime.waitForStop(sid), false)
      // Nothing went out on the old session: the adapter spawned no replacement to cancel, resume or replace it.
      assert.deepEqual(readLog(agentLog).filter(f => f.pid !== pid1), [])
      // The counterexample: the gateway would answer another client's resume with success right now.
      const probe = await otherClientResume(dir, env, acpId)
      assert.deepEqual(probe.result, {})
      assert.deepEqual(readLog(agentLog).filter(f => f.method === 'resume-while-busy').map(f => [f.pid, f.params.sessionId, f.params.state]), [[probe.pid, acpId, state]])
      assert.ok(rt.runtime.pendingCancellation(sid), 'a successful resume proves nothing')
      const refused = await rt.runtime.run(sid, 'still refused', { wait: true })
      assert.equal(refused.status, 'failed')
      assert.match(refused.error, /未确认停止/)
      assert.equal(readLog(agentLog).filter(f => f.method === 'session/prompt').length, 1)
      // The turn ends in the gateway; the user checks it there and confirms.
      writeFileSync(busyFile, '')
      assert.ok(rt.runtime.pendingCancellation(sid), 'an idle gateway is not reported to WishRun either')
      assert.equal(rt.runtime.acknowledgeStop(sid, { acpSessionId: 'someone-else' }).ok, false)
      assert.deepEqual(rt.runtime.acknowledgeStop(sid), { ok: true, acknowledged: 1, pending: false })
      assert.deepEqual(readLog(agentLog).filter(f => f.pid !== pid1 && f.pid !== probe.pid), [], 'the acknowledgement sends nothing')
      const after = await rt.runtime.run(sid, 'after ack', { wait: true })
      assert.equal(after.status, 'completed')
      const frames = readLog(agentLog)
      const pid2 = adapter.pid
      const created = frames.find(f => f.pid === pid1 && f.method === 'session/new')
      const resumed = frames.filter(f => f.pid === pid2 && f.method === 'session/resume')
      assert.equal(resumed.length, 1)
      assert.equal(resumed[0].params.sessionId, acpId)
      assert.deepEqual(resumed[0].params.mcpServers, created.params.mcpServers, 'same MCP server re-mounted')
      assert.equal(resumed[0].params.mcpServers[0].url, `http://127.0.0.1:9/mcp/tok-${sid}`)
      assert.ok(!frames.some(f => f.pid === pid2 && (f.method === 'session/new' || f.method === 'session/cancel')))
      for (const id of [hung.run_id, queued.run_id, refused.run_id, after.run_id]) assert.equal(terminalsOf(rt, id).length, 1, `one terminal for ${id}`)
    } finally { await rt.cleanup(); rmSync(dir, { recursive: true, force: true }) }
  })
}

// Crash a gateway turn and return what the tests below build on: the held ACP id and the dead process's pid.
async function crashGatewayTurn(rt, adapter, busyFile) {
  const hung = rt.runtime.run(rt.session.id, 'hang here')
  await waitFor(() => existsSync(busyFile) && readFileSync(busyFile, 'utf8'), { label: 'gateway turn admitted' })
  const [acpId] = readFileSync(busyFile, 'utf8').split(':')
  const pid = adapter.pid
  process.kill(pid, 'SIGKILL')
  await waitFor(() => terminalsOf(rt, hung.run_id).length, { label: 'crashed run terminal' })
  assert.deepEqual(rt.runtime.stopStatus(rt.session.id).held.map(h => [h.acpSessionId, h.reason]), [[acpId, 'process-exited']])
  return { acpId, pid }
}

test('#130 Hermes: shutting down a replacement process cancels only its own turns, never a session held from the exited one', async () => {
  const dir = tempDir()
  const agentLog = join(dir, 'agent.jsonl')
  const busyFile = join(dir, 'busy')
  const adapter = createAcpAdapter({ manifest: gatewayManifest({ cancelMs: 300 }), log: quiet(), env: { FAKE_ACP_LOG: agentLog, FAKE_ACP_BUSY_FILE: busyFile, FAKE_ACP_GATEWAY: '1' } })
  const rt = await runtimeWith(adapter)
  try {
    const { acpId, pid } = await crashGatewayTurn(rt, adapter, busyFile)
    const other = rt.runtime.createSession({ title: 'other', cwd: rt.dataDir })
    rt.runtime.run(other.id, 'hang elsewhere')
    await waitFor(() => readLog(agentLog).some(f => f.pid !== pid && f.method === 'session/prompt'), { label: 'other turn on the replacement' })
    const pid2 = adapter.pid
    const otherAcp = readLog(agentLog).find(f => f.pid === pid2 && f.method === 'session/prompt').params.sessionId
    await rt.runtime.shutdown()
    const cancels = readLog(agentLog).filter(f => f.method === 'session/cancel').map(f => [f.pid, f.params.sessionId])
    assert.deepEqual(cancels, [[pid2, otherAcp]])
    assert.ok(adapter.unconfirmedGatewayStops().some(s => s.kernelId === rt.session.id && s.acpId === acpId), 'still carried to the next kernel')
  } finally { await rt.cleanup(); rmSync(dir, { recursive: true, force: true }) }
})

test('#130 Hermes: after acknowledgement a refused resume opens a new session without cancelling the old one; a busy answer keeps it instead', async () => {
  for (const refusal of ['not-found', 'busy']) {
    const dir = tempDir()
    const agentLog = join(dir, 'agent.jsonl')
    const busyFile = join(dir, 'busy')
    // Without FAKE_ACP_GATEWAY the fake answers resume of a busy session with session_busy (positive evidence).
    const env = { FAKE_ACP_LOG: agentLog, FAKE_ACP_BUSY_FILE: busyFile, ...(refusal === 'not-found' ? { FAKE_ACP_RESUME_FAIL: '1' } : {}) }
    const adapter = createAcpAdapter({ manifest: gatewayManifest({ reattachRetries: 1, reattachRetryMs: 10 }), log: quiet(), env })
    const rt = await runtimeWith(adapter)
    const sid = rt.session.id
    try {
      const { acpId, pid } = await crashGatewayTurn(rt, adapter, busyFile)
      if (refusal === 'not-found') writeFileSync(busyFile, '')
      assert.equal(rt.runtime.acknowledgeStop(sid).ok, true)
      const next = await rt.runtime.run(sid, 'after ack', { wait: true })
      const pid2 = adapter.pid
      const later = readLog(agentLog).filter(f => f.pid !== pid)
      assert.ok(later.some(f => f.method === 'session/resume' && f.params.sessionId === acpId))
      assert.deepEqual(later.filter(f => f.method === 'session/cancel'), [], 'no cancel for a session this process never prompted')
      if (refusal === 'not-found') {
        assert.equal(next.status, 'completed')
        assert.equal(later.filter(f => f.method === 'session/new').length, 1)
        continue
      }
      assert.equal(next.status, 'failed')
      assert.match(next.error, /busy|Internal error/)
      assert.deepEqual(later.filter(f => f.method === 'session/new' || f.method === 'session/prompt'), [], 'a busy session is neither replaced nor prompted')
      writeFileSync(busyFile, '')
      assert.equal((await rt.runtime.run(sid, 'gateway idle now', { wait: true })).status, 'completed')
      const prompted = readLog(agentLog).filter(f => f.pid === adapter.pid && f.method === 'session/prompt').map(f => f.params.sessionId)
      assert.deepEqual(prompted, [acpId], 'the same session resumed once the gateway released it')
      assert.ok(pid2 > 0)
    } finally { await rt.cleanup(); rmSync(dir, { recursive: true, force: true }) }
  }
})

test('#130 Hermes: an unanswered cancel holds the session; acknowledgement is refused during the grace, the late original reply confirms it once', async () => {
  const dir = tempDir()
  const agentLog = join(dir, 'agent.jsonl')
  const cancelGate = createFileGate(dir, 'cancel-release')
  const adapter = createAcpAdapter({ manifest: gatewayManifest({ cancelMs: 150 }), log: quiet(), env: { FAKE_ACP_LOG: agentLog, FAKE_ACP_CANCEL_RELEASE_FILE: cancelGate.releasePath } })
  const rt = await runtimeWith(adapter)
  const other = rt.runtime.createSession({ title: 'busy', cwd: rt.dataDir })
  try {
    // Another turn keeps the shared process busy, so it is not recycled after the second grace.
    const busy = rt.runtime.run(other.id, 'hang to keep the process busy')
    const sid = rt.session.id
    const hung = rt.runtime.run(sid, 'hang here')
    await waitFor(() => readLog(agentLog).filter(f => f.method === 'session/prompt').length === 2, { label: 'both turns sent' })
    const pid = adapter.pid
    await rt.runtime.stop(sid)
    assert.deepEqual(rt.runtime.stopStatus(sid).held, [])
    assert.deepEqual(rt.runtime.acknowledgeStop(sid), { ok: false, acknowledged: 0, error: '会话仍在本地运行，请先停止再确认' })
    assert.equal(await rt.runtime.waitForStop(sid), false)
    assert.deepEqual(terminalsOf(rt, hung.run_id).map(e => e.type), [PLUGIN_EVENTS.stopped])
    assert.deepEqual(rt.runtime.stopStatus(sid).held.map(h => h.reason), ['cancel-unanswered'])
    assert.equal(rt.runtime.stopStatus(sid).acknowledgeable, true)
    cancelGate.release()
    await rt.runtime.pendingCancellation(sid)
    assert.equal(rt.runtime.pendingCancellation(sid), null)
    assert.equal(adapter.pid, pid, 'the original process answered')
    assert.deepEqual(rt.runtime.acknowledgeStop(sid), { ok: true, acknowledged: 0 })
    await new Promise(r => setTimeout(r, 50))
    assert.deepEqual(terminalsOf(rt, hung.run_id).map(e => e.type), [PLUGIN_EVENTS.stopped], 'no second terminal')
    const next = await rt.runtime.run(sid, 'next', { wait: true })
    assert.equal(next.status, 'completed')
    await rt.runtime.stop(other.id)
    await waitFor(() => terminalsOf(rt, busy.run_id).length, { label: 'busy turn ended' })
  } finally { await rt.cleanup(); rmSync(dir, { recursive: true, force: true }) }
})

test('#130 Hermes: a completed turn and a cancel answered within its grace hold nothing and need no acknowledgement', async () => {
  const dir = tempDir()
  const agentLog = join(dir, 'agent.jsonl')
  const adapter = createAcpAdapter({ manifest: gatewayManifest({ cancelMs: 2000 }), log: quiet(), env: { FAKE_ACP_LOG: agentLog } })
  const rt = await runtimeWith(adapter)
  const sid = rt.session.id
  try {
    const done = await rt.runtime.run(sid, 'plain turn', { wait: true })
    assert.equal(done.status, 'completed')
    assert.equal(rt.runtime.pendingCancellation(sid), null)
    assert.deepEqual(rt.runtime.stopStatus(sid), { pending: false, running: false, held: [], acknowledgeable: false })
    const hung = rt.runtime.run(sid, 'hang here')
    await waitFor(() => readLog(agentLog).filter(f => f.method === 'session/prompt').length === 2, { label: 'turn sent' })
    await rt.runtime.stop(sid)
    assert.equal(await rt.runtime.waitForStop(sid), true, 'the original cancelled reply is the evidence')
    assert.deepEqual(terminalsOf(rt, hung.run_id).map(e => e.type), [PLUGIN_EVENTS.stopped])
    assert.equal(rt.runtime.pendingCancellation(sid), null)
    assert.equal((await rt.runtime.run(sid, 'again', { wait: true })).status, 'completed')
  } finally { await rt.cleanup(); rmSync(dir, { recursive: true, force: true }) }
})

test('G13: resume refused → session/new; load-only agent → session/load with its history replay kept out of the run', async () => {
  for (const [caps, resumeFail, expectMethod] of [
    [{ sessionCapabilities: { resume: {} }, mcpCapabilities: {} }, '1', 'session/new'],
    [{ loadSession: true, mcpCapabilities: {} }, '0', 'session/load'],
  ]) {
    const dir = tempDir()
    const agentLog = join(dir, 'agent.jsonl')
    const adapter = createAcpAdapter({ manifest: manifest(), log: quiet(), env: { FAKE_ACP_LOG: agentLog, FAKE_ACP_CAPS: JSON.stringify(caps), FAKE_ACP_RESUME_FAIL: resumeFail } })
    const rt = await runtimeWith(adapter)
    try {
      await rt.runAndWait('one')
      const pid1 = adapter.pid
      process.kill(pid1, 'SIGKILL')
      await waitFor(() => adapter.pid === null, { label: 'client dropped' })
      const run2 = await rt.runAndWait('two')
      const pid2 = adapter.pid
      const frames = readLog(agentLog).filter(f => f.pid === pid2)
      const methods = frames.map(f => f.method).filter(m => m && m.startsWith('session/'))
      assert.equal(methods.at(-2), expectMethod, `${JSON.stringify(caps)} → ${expectMethod} (saw ${methods})`)
      const attach = frames.find(f => f.method === expectMethod)
      assert.equal(attach.params.mcpServers[0].name, 'infinite-code', `${expectMethod} carries mcpServers`)
      const text2 = rt.connect.filter(e => e.run_id === run2 && e.event === 'message.delta').map(e => e.text).join('')
      assert.equal(text2, `pid=${pid2} echo:two`, 'no HISTORY-REPLAY text leaks into the run')
      assert.ok(rt.events.find(e => e.run_id === run2 && e.type === PLUGIN_EVENTS.completed))
    } finally { await rt.cleanup(); rmSync(dir, { recursive: true, force: true }) }
  }
})

test('G13: a start that fails leaves no half-open client; the next call tries a fresh spawn', async () => {
  let made = 0
  const adapter = createAcpAdapter({
    log: quiet(),
    manifest: { ...manifest(), launch: { command: join(tmpdir(), 'no-such-acp-binary-k61') } },
    clientFactory: opts => { made++; return createRealClient(opts) },
  })
  await assert.rejects(adapter.start(), /ENOENT/)
  assert.equal(adapter.pid, null)
  await assert.rejects(adapter.start(), /ENOENT/)
  assert.equal(made, 2, 'second call spawned again instead of reusing a dead client')
  await adapter.dispose()
})

test('Hermes wrapper: thin layer over generic adapter uses default active profile without injecting HERMES_HOME', async () => {
  const spawned = []
  const clientFactory = opts => { spawned.push(opts); return { async start() {}, async initialize() { return { agentInfo: { name: 'hermes-agent', version: 't' }, agentCapabilities: {} } }, async request() { return { sessionId: 'h-1' } }, notify() {}, async dispose() {} } }
  const adapter = createHermesAcpAdapter({
    log: quiet(),
    clientFactory,
    command: '/opt/hermes',
    env: {
      FOO: '1',
      INFINITE_CODE_HERMES_MCP_ISOLATION: 'on',
      INFINITE_CODE_HERMES_PROFILE: 'infinite-code',
    },
  })
  assert.equal(adapter.id, 'hermes-acp')
  assert.equal(adapter.permission, 'allow')
  await adapter.createSession({ sessionId: 'k', cwd: '/w', mcpServers: [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/x', headers: [] }] })
  assert.equal(spawned[0].command, '/opt/hermes')
  assert.deepEqual(spawned[0].args, ['acp', '--accept-hooks'])
  assert.equal(spawned[0].inheritEnv, true)
  assert.equal(Object.hasOwn(spawned[0].env, 'HERMES_HOME'), false, 'must inherit process HERMES_HOME instead of injecting profiles/infinite-code')
  assert.equal(spawned[0].env.FOO, '1')
  assert.deepEqual(adapter.isolation, { enabled: false })
  await adapter.dispose()

  // Explicit caller HERMES_HOME is passed through as-is (not rewritten to profiles/infinite-code).
  const adapterWithHome = createHermesAcpAdapter({ log: quiet(), clientFactory, command: '/opt/hermes', env: { HERMES_HOME: '/custom/hermes' } })
  await adapterWithHome.start()
  assert.equal(spawned[1].env.HERMES_HOME, '/custom/hermes')
  await adapterWithHome.dispose()
})

// ── supplementary input (tds dist/index.js review) ─────────────────────────────────────────────────────────────

test('mcpServers shape: ACP McpServer — headers/env as [{name,value}], stdio command absolute', () => {
  const PATH = dirname(process.execPath)
  // tds index.js:6245 `pairs` and schema-v1.36.1 HttpHeader/EnvVariable: objects with name/value, not [k, v] tuples
  assert.deepEqual(normalizeMcpServer({ type: 'http', name: 'a', url: 'http://127.0.0.1:1/mcp/x', headers: { Authorization: 'Bearer t' } }),
    { type: 'http', name: 'a', url: 'http://127.0.0.1:1/mcp/x', headers: [{ name: 'Authorization', value: 'Bearer t' }] })
  assert.deepEqual(normalizeMcpServer({ type: 'http', name: 'a', url: 'http://h/x' }).headers, [], 'headers is required by the schema; filled with []')
  assert.deepEqual(normalizeMcpServer({ type: 'http', name: 'a', url: 'http://h/x', headers: [{ name: 'X', value: '1' }] }).headers, [{ name: 'X', value: '1' }])
  const invalid = err => err.code === 'HARNESS_MCP_INVALID'
  assert.throws(() => normalizeMcpServer({ type: 'http', name: 'a', url: 'http://h/x', headers: [['X', '1']] }), invalid, 'tuple form refused')
  assert.throws(() => normalizeMcpServer({ type: 'http', name: 'a', url: 'ftp://h' }), invalid)
  assert.throws(() => normalizeMcpServer({ name: '', command: '/bin/sh' }), invalid)
  const bare = normalizeMcpServer({ name: 's', command: 'node', env: { A: '1' } }, 0, { PATH })
  assert.equal(bare.command, join(PATH, process.platform === 'win32' ? 'node.exe' : 'node'), 'bare name resolved to an absolute path')
  assert.deepEqual(bare.args, [])
  assert.deepEqual(bare.env, [{ name: 'A', value: '1' }])
  assert.equal(normalizeMcpServer({ name: 's', command: '/bin/sh', args: ['-c', 'x'] }).command, '/bin/sh')
  assert.throws(() => normalizeMcpServer({ name: 's', command: './run.sh' }), err => invalid(err) && /must be an absolute path/.test(err.message))
  assert.throws(() => normalizeMcpServer({ name: 's', command: 'no-such-cmd-k61' }, 3, { PATH }), err => invalid(err) && /mcpServers\[3\]\.command must be an absolute path/.test(err.message))
  assert.throws(() => normalizeMcpServer({ name: 's', command: '/bin/sh', env: [['A', '1']] }), invalid)
})

test('mcpServers shape: the adapter sends the normalised entries in session/new', async () => {
  const sent = []
  const clientFactory = () => ({ async start() {}, async initialize() { return { agentCapabilities: {} } }, async request(method, params) { sent.push([method, params]); return { sessionId: 'a' } }, notify() {}, async dispose() {} })
  const adapter = createAcpAdapter({ log: quiet(), clientFactory, manifest: manifest() })
  await adapter.createSession({ sessionId: 's', cwd: '/', mcpServers: [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/t', headers: { 'x-k': 'v' } }, { name: 'local', command: '/bin/sh', env: { A: '1' } }] })
  assert.deepEqual(sent[0][1].mcpServers, [
    { type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/t', headers: [{ name: 'x-k', value: 'v' }] },
    { name: 'local', command: '/bin/sh', args: [], env: [{ name: 'A', value: '1' }] },
  ])
  await assert.rejects(adapter.createSession({ sessionId: 's2', cwd: '/', mcpServers: [{ name: 'x', command: 'rel/x' }] }), err => err.code === 'HARNESS_MCP_INVALID')
})

test('mode: manifest mode is applied with session/set_mode when offered; skipped with a status when not; override null disables', async () => {
  const modes = JSON.stringify([{ id: 'default', name: 'Default' }, { id: 'dont_ask', name: "Don't Ask" }])
  for (const [modeOverride, offered, expectSet, expectNote] of [
    [undefined, modes, true, 'mode set: dont_ask'],
    [undefined, JSON.stringify([{ id: 'default', name: 'Default' }]), false, 'mode dont_ask not offered by the agent (available: default)'],
    [null, modes, false, null],
  ]) {
    const dir = tempDir()
    const agentLog = join(dir, 'agent.jsonl')
    const adapter = createAcpAdapter({ manifest: manifest({ meta: { mode: 'dont_ask' } }), mode: modeOverride, log: quiet(), env: { FAKE_ACP_LOG: agentLog, FAKE_ACP_MODES: offered } })
    const rt = await runtimeWith(adapter)
    try {
      const runId = await rt.runAndWait('hello')
      const setMode = readLog(agentLog).filter(f => f.method === 'session/set_mode')
      assert.equal(setMode.length, expectSet ? 1 : 0)
      if (expectSet) assert.deepEqual({ ...setMode[0].params, sessionId: undefined }, { sessionId: undefined, modeId: 'dont_ask' })
      const notes = rt.connect.filter(e => e.run_id === runId && e.event === 'status.update' && /^mode /.test(e.text)).map(e => e.text)
      assert.deepEqual(notes, expectNote ? [expectNote] : [])
      assert.equal(adapter.mode, modeOverride === null ? null : 'dont_ask')
    } finally { await rt.cleanup(); rmSync(dir, { recursive: true, force: true }) }
  }
  assert.throws(() => resolveAcpManifest(manifest({ meta: { mode: '' } })), err => err.code === 'HARNESS_MANIFEST_INVALID')
  assert.equal(resolveAcpManifest(HERMES_ACP_MANIFEST).mode, null, 'Hermes keeps its default mode (K4 behaviour)')
})

async function bridgeRig(envExtra, metaExtra = {}) {
  const dir = tempDir()
  const agentLog = join(dir, 'agent.jsonl')
  const bridge = createMcpBridge({ tools: new Map([['whoami', { name: 'whoami', execute: async () => ({ ok: true }) }]]), makeRun: i => ({ identity: i }), log: quiet() })
  await bridge.listen(0, '127.0.0.1')
  const tokens = new Map()
  const mcpUrlFor = sid => { if (!tokens.has(sid)) tokens.set(sid, bridge.issueToken({ sessionId: sid })); return bridge.urlFor(tokens.get(sid)) }
  const adapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { mcpListedMs: 400 }, ...metaExtra } }), log: quiet(),
    env: { FAKE_ACP_LOG: agentLog, ...envExtra(dir) },
    mcpListed: ({ sessionId, since }) => bridge.toolsListedSince(sessionId, since),
  })
  const rt = await runtimeWith(adapter, { mcpUrlFor })
  return { ...rt, adapter, agentLog, cleanup: async () => { await rt.cleanup(); await bridge.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('MCP self-check: tools/list seen → one process, one session/new', async () => {
  const rig = await bridgeRig(() => ({ FAKE_ACP_LIST: '1' }))
  try {
    const runId = await rig.runAndWait('one')
    assert.ok(rig.events.find(e => e.run_id === runId && e.type === PLUGIN_EVENTS.completed))
    const frames = readLog(rig.agentLog)
    assert.equal(new Set(frames.map(f => f.pid)).size, 1)
    assert.equal(frames.filter(f => f.method === 'session/new').length, 1)
  } finally { await rig.cleanup() }
})

test('MCP self-check: first session lists no tools → agent restarted, session reopened, run succeeds with a status', async () => {
  const rig = await bridgeRig(dir => { writeFileSync(join(dir, 'skip'), '1'); return { FAKE_ACP_LIST: '1', FAKE_ACP_LIST_SKIP: join(dir, 'skip') } })
  try {
    const runId = await rig.runAndWait('one')
    assert.ok(rig.events.find(e => e.run_id === runId && e.type === PLUGIN_EVENTS.completed), 'run completes after the retry')
    const frames = readLog(rig.agentLog)
    const news = frames.filter(f => f.method === 'session/new')
    assert.equal(news.length, 2)
    assert.notEqual(news[0].pid, news[1].pid, 'second session/new went to a fresh process')
    const prompt = frames.find(f => f.method === 'session/prompt')
    assert.equal(prompt.pid, news[1].pid)
    assert.ok(rig.connect.some(e => e.run_id === runId && e.event === 'status.update' && e.text === 'MCP tools were not listed; agent restarted and session reopened'))
  } finally { await rig.cleanup() }
})

test('MCP self-check: still no tools after the retry → run fails once with HARNESS_MCP_NOT_LISTED, no prompt sent', async () => {
  const rig = await bridgeRig(dir => { writeFileSync(join(dir, 'skip'), '2'); return { FAKE_ACP_LIST: '1', FAKE_ACP_LIST_SKIP: join(dir, 'skip') } })
  try {
    const runId = await rig.runAndWait('one')
    const terminals = rig.events.filter(e => e.run_id === runId && TERMINAL_PLUGIN_EVENTS.includes(e.type))
    assert.deepEqual(terminals.map(e => e.type), [PLUGIN_EVENTS.failed])
    assert.match(terminals[0].error, /did not fetch tools\/list/)
    assert.ok(!readLog(rig.agentLog).some(f => f.method === 'session/prompt'), 'nothing ran without tools')
  } finally { await rig.cleanup() }
})

test('MCP self-check: manifest verifyListed:false turns it off', async () => {
  const rig = await bridgeRig(() => ({}), { mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false } })
  try {
    const runId = await rig.runAndWait('one')
    assert.ok(rig.events.find(e => e.run_id === runId && e.type === PLUGIN_EVENTS.completed))
  } finally { await rig.cleanup() }
})

// ── K6-3: K6-1 boundaries A/B, manifest reattach timeouts, and K6-2 onClientExit/detect ───────────────────────

test('K6-3 boundary A: reattach fails tools/list → restart tries reattach first to keep context; falls back to newSession only if reattach fails', async () => {
  // Case 1: reattach succeeds on the restarted process and tools/list arrives → context preserved, no session/new
  {
    const log = quiet()
    const calls = []
    let clientNum = 0
    let listed = false
    let onExitHook = null
    const clientFactory = opts => {
      const num = ++clientNum
      onExitHook = opts.onExit
      return {
        pid: 100 + num,
        running: true,
        async start() {},
        async initialize() { return { agentInfo: { name: 'mock', version: '1.0' }, agentCapabilities: { sessionCapabilities: { resume: {} } } } },
        async request(method, params) {
          calls.push({ client: num, method, params })
          if (method === 'session/new') return { sessionId: `acp-${num}-1` }
          if (method === 'session/resume') {
            if (num === 3) listed = true // third process (restarted after self-check failure) lists tools
            return {}
          }
          if (method === 'session/prompt') return { stopReason: 'end_turn', usage: null }
          return {}
        },
        notify(method, params) { calls.push({ client: num, method, params }) },
        async dispose() { this.running = false },
      }
    }
    const adapter = createAcpAdapter({
      manifest: manifest({ meta: { timeouts: { mcpListedMs: 80 } } }),
      log,
      clientFactory,
      mcpListed: () => listed,
    })
    const events = []
    adapter.onUpdate(e => events.push(e))
    // Initial open succeeds with tools listed
    listed = true
    await adapter.createSession({ sessionId: 'k1', cwd: '/w', mcpServers: [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/t' }] })
    assert.equal(calls.filter(c => c.client === 1 && c.method === 'session/new').length, 1)
    // Simulate process death → detached with acp-1-1, and bridge has no listing for this fresh check
    listed = false
    onExitHook(new Error('died'))
    // Next createSession: client #2 reattaches, waitListed fails → restarts to client #3 → tries reattach FIRST and succeeds!
    const res = await adapter.createSession({ sessionId: 'k1', cwd: '/w', mcpServers: [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/t' }] })
    assert.equal(res.sessionId, 'acp-1-1', 'kept original ACP sessionId across self-check restart')
    assert.equal(calls.filter(c => c.client === 3 && c.method === 'session/resume').length, 1, 'retried reattach first on client #3')
    assert.equal(calls.filter(c => c.client === 3 && c.method === 'session/new').length, 0, 'did not discard context with session/new')
    assert.ok(events.some(e => e.type === 'status' && e.message === 'MCP tools were not listed; agent restarted and session restored'))
    await adapter.dispose()
  }

  // Case 2: restarted process's reattach still fails tools/list → cancels restored ACP session and falls back to session/new with status
  {
    const log = quiet()
    const calls = []
    let clientNum = 0
    let listed = false
    let onExitHook = null
    const clientFactory = opts => {
      const num = ++clientNum
      onExitHook = opts.onExit
      return {
        pid: 200 + num,
        running: true,
        async start() {},
        async initialize() { return { agentInfo: { name: 'mock', version: '1.0' }, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } },
        async request(method, params) {
          calls.push({ client: num, method, params })
          if (method === 'session/new') {
            if (num === 3) listed = true // fallback session/new lists tools
            return { sessionId: `acp-${num}-new` }
          }
          if (method === 'session/resume') return {}
          return {}
        },
        notify(method, params) { calls.push({ client: num, method, params }) },
        async dispose() { this.running = false },
      }
    }
    const adapter = createAcpAdapter({
      manifest: manifest({ meta: { timeouts: { mcpListedMs: 80 } } }),
      log,
      clientFactory,
      mcpListed: () => listed,
    })
    const events = []
    adapter.onUpdate(e => events.push(e))
    listed = true
    await adapter.createSession({ sessionId: 'k2', cwd: '/w', mcpServers: [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/t' }] })
    listed = false
    onExitHook(new Error('died'))
    const res = await adapter.createSession({ sessionId: 'k2', cwd: '/w', mcpServers: [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/t' }] })
    assert.equal(res.sessionId, 'acp-3-new', 'fell back to newSession after reattach still missed tools/list')
    assert.deepEqual(calls.filter(c => c.client === 3).map(c => c.method), ['session/resume', 'session/cancel', 'session/close', 'session/new'])
    assert.ok(calls.some(c => c.client === 3 && c.method === 'session/cancel' && c.params.sessionId === 'acp-1-new'), 'abandoned restored ACP session cancelled')
    assert.ok(events.some(e => e.type === 'status' && e.message === 'MCP tools were not listed; agent restarted, session could not be restored, started a new one'))
    await adapter.dispose()
  }
})

test('K6-3 boundary A: same-process retry (busy) cancels abandoned ACP session; double failure also cancels and throws HARNESS_MCP_NOT_LISTED', async () => {
  const calls = []
  let seq = 0
  let releasePrompt = null
  let allowList = true
  const clientFactory = () => ({
    pid: 301,
    running: true,
    async start() {},
    async initialize() { return { agentInfo: { name: 'mock', version: '1.0' }, agentCapabilities: {} } },
    async request(method, params) {
      calls.push({ method, params })
      if (method === 'session/new') {
        const id = `acp-${++seq}`
        if (seq === 3) allowList = true // second open for s2 succeeds
        return { sessionId: id }
      }
      if (method === 'session/prompt') {
        return new Promise(r => { releasePrompt = () => r({ stopReason: 'end_turn' }) })
      }
      return {}
    },
    notify(method, params) { calls.push({ method, params }) },
    async dispose() { this.running = false },
  })
  const adapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { mcpListedMs: 80 } } }),
    log: quiet(),
    clientFactory,
    mcpListed: () => allowList,
  })
  const mcp = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/t' }]
  await adapter.createSession({ sessionId: 's1', cwd: '/w', mcpServers: mcp })
  const p1 = adapter.prompt('s1', 'busy turn')
  await new Promise(r => setImmediate(r))

  // s2's first session/new (acp-2) misses tools/list while s1 is prompting → same process, cancels acp-2, opens acp-3
  const events = []
  const off = adapter.onUpdate(e => events.push(e))
  allowList = false
  const s2 = await adapter.createSession({ sessionId: 's2', cwd: '/w', mcpServers: mcp })
  assert.equal(s2.sessionId, 'acp-3')
  assert.ok(calls.some(c => c.method === 'session/cancel' && c.params.sessionId === 'acp-2'), 'first orphaned ACP session cancelled in same process')
  assert.ok(events.some(e => e.sessionId === 's2' && e.type === 'status' && e.message === 'MCP tools were not listed; session reopened in the same process'))
  off()

  // s3 fails tools/list twice → both acp-4 and acp-5 cancelled, throws HARNESS_MCP_NOT_LISTED
  allowList = false
  await assert.rejects(
    adapter.createSession({ sessionId: 's3', cwd: '/w', mcpServers: mcp }),
    err => err.code === 'HARNESS_MCP_NOT_LISTED',
  )
  assert.ok(calls.some(c => c.method === 'session/cancel' && c.params.sessionId === 'acp-4'))
  assert.ok(calls.some(c => c.method === 'session/cancel' && c.params.sessionId === 'acp-5'))

  releasePrompt?.()
  await p1
  await adapter.dispose()
})

test('K6-3 boundary A: same-process retry (busy) after detached reattach fails tools/list reports previous context lost', async () => {
  const calls = []
  let seq = 0
  let onExitHook = null
  let releasePrompt = null
  let allowList = true
  const clientFactory = opts => {
    onExitHook = opts.onExit
    return {
      pid: 310,
      running: true,
      async start() {},
      async initialize() { return { agentInfo: { name: 'mock', version: '1.0' }, agentCapabilities: { sessionCapabilities: { resume: {} } } } },
      async request(method, params) {
        calls.push({ method, params })
        if (method === 'session/new') {
          const id = `acp-${++seq}`
          if (seq === 3) allowList = true // fallback session/new for s1 lists tools
          return { sessionId: id }
        }
        if (method === 'session/resume') return {}
        if (method === 'session/prompt') {
          return new Promise(r => { releasePrompt = () => r({ stopReason: 'end_turn' }) })
        }
        return {}
      },
      notify(method, params) { calls.push({ method, params }) },
      async dispose() { this.running = false },
    }
  }
  const adapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { mcpListedMs: 80 } } }),
    log: quiet(),
    clientFactory,
    mcpListed: () => allowList,
  })
  const mcp = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/t' }]
  // Open s1 (acp-1), then simulate process exit so s1 becomes detached (prev exists)
  await adapter.createSession({ sessionId: 's1', cwd: '/w', mcpServers: mcp })
  onExitHook(new Error('died'))

  // Open s2 (acp-2) and keep it prompting so the adapter is busy
  allowList = true
  await adapter.createSession({ sessionId: 's2', cwd: '/w', mcpServers: mcp })
  const p2 = adapter.prompt('s2', 'busy turn')
  await new Promise(r => setImmediate(r))

  // Reopen detached s1 while s2 is busy: reattach acp-1 misses tools/list → cancels acp-1, opens acp-3 with context-lost note
  const events = []
  adapter.onUpdate(e => events.push(e))
  allowList = false
  const s1 = await adapter.createSession({ sessionId: 's1', cwd: '/w', mcpServers: mcp })
  assert.equal(s1.sessionId, 'acp-3')
  assert.ok(calls.some(c => c.method === 'session/cancel' && c.params.sessionId === 'acp-1'))
  assert.ok(events.some(e => e.sessionId === 's1' && e.type === 'status' && e.message === 'MCP tools were not listed; reopened a new session in the same process (previous context lost)'))

  releasePrompt?.()
  await p2
  await adapter.dispose()
})

test('K6-3 boundary B: restartClient between createSession(A) and prompt(A) does not fail prompt(A); session A auto-restores with mcpServers', async () => {
  const calls = []
  let clientNum = 0
  let sBListed = false
  const clientFactory = () => {
    const num = ++clientNum
    let seq = 0
    return {
      pid: 400 + num,
      running: true,
      async start() {},
      async initialize() { return { agentInfo: { name: 'mock', version: '1.0' }, agentCapabilities: { sessionCapabilities: { resume: {} } } } },
      async request(method, params) {
        calls.push({ client: num, method, params })
        if (method === 'session/new') {
          const id = `c${num}-s${++seq}`
          if (num === 2) sBListed = true
          return { sessionId: id }
        }
        if (method === 'session/resume') return {}
        if (method === 'session/prompt') return { stopReason: 'end_turn', usage: null }
        return {}
      },
      notify(method, params) { calls.push({ client: num, method, params }) },
      async dispose() { this.running = false },
    }
  }
  const adapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { mcpListedMs: 80 } } }),
    log: quiet(),
    clientFactory,
    mcpListed: ({ sessionId }) => (sessionId === 'A' ? true : sBListed),
  })
  const mcpA = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/tok-A' }]
  const mcpB = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/tok-B' }]

  // 1. Session A finishes createSession (prompting === 0 yet)
  await adapter.createSession({ sessionId: 'A', cwd: '/wA', mcpServers: mcpA })
  // 2. Before A calls prompt(), Session B triggers restartClient (moves A into detached!)
  await adapter.createSession({ sessionId: 'B', cwd: '/wB', mcpServers: mcpB })
  assert.equal(clientNum, 2, 'B restarted the client while A was idle between createSession and prompt')
  // 3. Now A calls prompt() — must transparently restore A on client #2 instead of throwing "ACP session not created"
  const res = await adapter.prompt('A', 'hello after restart')
  assert.equal(res.stopReason, 'end_turn')
  const resumedA = calls.find(c => c.client === 2 && c.method === 'session/resume' && c.params.sessionId === 'c1-s1')
  assert.ok(resumedA, 'A was resumed on client #2')
  assert.equal(resumedA.params.mcpServers[0].url, 'http://127.0.0.1:9/mcp/tok-A', 'A kept its original mcpServers')
  const promptA = calls.find(c => c.client === 2 && c.method === 'session/prompt' && c.params.sessionId === 'c1-s1')
  assert.ok(promptA, 'prompt ran on restored session A')
  // A never-created session still throws
  await assert.rejects(adapter.prompt('never-created', 'hi'), /ACP session not created/)
  await adapter.dispose()
})

test('K6-3 boundary B: concurrent createSession calls guard restartClient (opening > 1 avoids killing sibling open)', async () => {
  let clientNum = 0
  let releaseOpenA = null
  let bAttempts = 0
  const clientFactory = () => {
    const num = ++clientNum
    let seq = 0
    return {
      pid: 500 + num,
      running: true,
      async start() {},
      async initialize() { return { agentInfo: { name: 'mock', version: '1.0' }, agentCapabilities: {} } },
      async request(method, params) {
        if (method === 'session/new') {
          const id = `c${num}-s${++seq}`
          if (params.cwd === '/wA') await new Promise(r => { releaseOpenA = r })
          if (params.cwd === '/wB') bAttempts++
          return { sessionId: id }
        }
        return {}
      },
      notify() {},
      async dispose() { this.running = false },
    }
  }
  const adapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { mcpListedMs: 60 } } }),
    log: quiet(),
    clientFactory,
    mcpListed: ({ sessionId }) => (sessionId === 'A' ? true : bAttempts >= 2),
  })
  const mcp = [{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:9/mcp/t' }]
  const openA = adapter.createSession({ sessionId: 'A', cwd: '/wA', mcpServers: mcp })
  await waitFor(() => Boolean(releaseOpenA), { label: 'A in session/new' })
  // B fails first waitListed while A is still inside createSession → must NOT restart client
  await adapter.createSession({ sessionId: 'B', cwd: '/wB', mcpServers: mcp })
  assert.equal(clientNum, 1, 'client was NOT restarted while sibling createSession was in flight')
  releaseOpenA()
  await openA
  await adapter.dispose()
})

test('K6-3 constants: manifest timeouts.reattachRetries and reattachRetryMs control busy-retry count and delay', async () => {
  const custom = resolveAcpManifest(manifest({ meta: { timeouts: { reattachRetries: 2, reattachRetryMs: 25 } } }))
  assert.equal(custom.timeouts.reattachRetries, 2)
  assert.equal(custom.timeouts.reattachRetryMs, 25)
  assert.throws(() => resolveAcpManifest(manifest({ meta: { timeouts: { reattachRetries: 0 } } })), err => err.code === 'HARNESS_MANIFEST_INVALID')
  assert.throws(() => resolveAcpManifest(manifest({ meta: { timeouts: { reattachRetryMs: -10 } } })), err => err.code === 'HARNESS_MANIFEST_INVALID')

  // distribution.npx / uvx fallback when launch is absent; launch wins when both present
  const distOnly = resolveAcpManifest({
    id: 'codex-acp',
    distribution: { npx: { package: '@agentclientprotocol/codex-acp@2.13.0', args: ['--flag'] } },
    _meta: { 'infinite-code': { mcp: { transport: 'http' }, permission: 'allow' } },
  })
  assert.equal(distOnly.command, 'npx')
  assert.deepEqual([...distOnly.args], ['-y', '@agentclientprotocol/codex-acp@2.13.0', '--flag'])

  // Live retry count check: reattachRetries: 2 → 1 initial + 2 retries = 3 session/resume calls before falling back to session/new
  let resumeCalls = 0
  let onExitHook = null
  let releasePrompt = null
  const clientFactory = opts => {
    onExitHook = opts.onExit
    return {
      pid: 601,
      running: true,
      async start() {},
      async initialize() { return { agentInfo: { name: 'mock', version: '1.0' }, agentCapabilities: { sessionCapabilities: { resume: {} } } } },
      async request(method) {
        if (method === 'session/new') return { sessionId: `s-${resumeCalls}` }
        if (method === 'session/prompt') return new Promise((_, rej) => { releasePrompt = rej })
        if (method === 'session/resume') {
          resumeCalls++
          throw Object.assign(new Error('Internal error'), { data: { details: 'session_busy' } })
        }
        return {}
      },
      notify() {},
      async dispose() { this.running = false },
    }
  }
  const adapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { reattachRetries: 2, reattachRetryMs: 15 } } }),
    log: quiet(),
    clientFactory,
  })
  await adapter.createSession({ sessionId: 'k', cwd: '/w', mcpServers: [] })
  const p = adapter.prompt('k', 'run').catch(() => {})
  await new Promise(r => setImmediate(r))
  const err = new Error('crash')
  onExitHook(err)
  releasePrompt?.(err)
  await p
  const t0 = Date.now()
  await adapter.createSession({ sessionId: 'k', cwd: '/w', mcpServers: [] })
  assert.equal(resumeCalls, 3, '1 initial attempt + 2 retries (reattachRetries=2)')
  assert.ok(Date.now() - t0 < 1000, 'used fast reattachRetryMs (15ms), not 1000ms')
  await adapter.dispose()
})

test('K6-3 (K6-2 leftover): onClientExit clears agentInfo so detect() re-probes after process death', async () => {
  let spawns = 0
  let shouldFail = false
  let onExitHook = null
  const clientFactory = opts => {
    onExitHook = opts.onExit
    return {
      pid: 700 + spawns,
      running: true,
      async start() {
        spawns++
        if (shouldFail) throw new Error('spawn ENOENT')
      },
      async initialize() { return { agentInfo: { name: 'mock', version: `1.0.${spawns}` }, agentCapabilities: {} } },
      async request() { return {} },
      notify() {},
      async dispose() { this.running = false },
    }
  }
  const adapter = createAcpAdapter({ manifest: manifest(), log: quiet(), clientFactory })
  assert.deepEqual(await adapter.detect(), { installed: true, version: '1.0.1' })
  assert.equal(spawns, 1)
  // While alive, detect() reuses agentInfo without respawning
  assert.deepEqual(await adapter.detect(), { installed: true, version: '1.0.1' })
  assert.equal(spawns, 1)

  // Process dies → agentInfo must be cleared so next detect() genuinely re-probes
  shouldFail = true
  onExitHook(new Error('killed'))
  assert.equal(adapter.agentInfo, null, 'agentInfo cleared on exit')
  assert.deepEqual(await adapter.detect(), { installed: false, version: '' }, 'dead engine reported as not installed')
  assert.equal(spawns, 2, 'detect() re-probed after process exit')

  // Engine comes back with a newer version → detect() sees it
  shouldFail = false
  assert.deepEqual(await adapter.detect(), { installed: true, version: '1.0.3' })
  assert.equal(spawns, 3)
  await adapter.dispose()
})

// ── #32: Per-engine stage timeouts (loadMs / compactMs / exitGraceMs) ───────────────────────────────────────────

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

test('#32 defaults: unconfigured timeouts fall back to DEFAULT_TIMEOUTS and reach load/compact/dispose calls', async () => {
  const fullDefault = resolveAcpManifest(manifest())
  assert.deepEqual({ ...fullDefault.timeouts }, {
    initializeMs: 60000,
    sessionNewMs: 120000,
    loadMs: 300000,
    compactMs: 300000,
    cancelMs: 3000,
    exitGraceMs: 10000,
    mcpListedMs: 10000,
    reattachRetries: 5,
    reattachRetryMs: 1000,
  })
  assert.deepEqual({ ...fullDefault.timeouts }, { ...DEFAULT_TIMEOUTS })

  // Partial override only replaces specified keys; others remain default.
  const partial = resolveAcpManifest(manifest({ meta: { timeouts: { loadMs: 45000 } } }))
  assert.equal(partial.timeouts.loadMs, 45000)
  assert.equal(partial.timeouts.compactMs, DEFAULT_TIMEOUTS.compactMs)
  assert.equal(partial.timeouts.exitGraceMs, DEFAULT_TIMEOUTS.exitGraceMs)

  // Invalid values & unknown keys rejected with HARNESS_MANIFEST_INVALID.
  for (const badTimeouts of [
    { loadMs: 0 }, { loadMs: -1 }, { loadMs: 1.5 },
    { compactMs: 0 }, { compactMs: '300000' },
    { cancelMs: 0 }, { cancelMs: -1 }, { cancelMs: 1.5 },
    { exitGraceMs: 0 }, { exitGraceMs: -100 },
    { unknownStageMs: 5000 },
  ]) {
    assert.throws(
      () => resolveAcpManifest(manifest({ meta: { timeouts: badTimeouts } })),
      err => err.code === 'HARNESS_MANIFEST_INVALID',
      JSON.stringify(badTimeouts),
    )
  }

  // Verify default timeout values are wired into session/load, compact, normal prompt (no timeout), and dispose.
  const calls = []
  let onExitHook = null
  const clientFactory = opts => {
    onExitHook = opts.onExit
    return {
      pid: 901,
      running: true,
      async start() {},
      async initialize(_info, o) {
        calls.push(['initialize', o])
        return { agentInfo: { name: 'mock', version: '1.0' }, agentCapabilities: { loadSession: true } }
      },
      async request(method, params, o) {
        calls.push([method, params, o])
        if (method === 'session/new') return { sessionId: 'acp-def-1' }
        if (method === 'session/load') return {}
        if (method === 'session/prompt') return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
        return {}
      },
      notify() {},
      async dispose(o) { calls.push(['dispose', o]); this.running = false },
    }
  }
  const adapter = createAcpAdapter({ manifest: manifest(), log: quiet(), clientFactory })
  await adapter.createSession({ sessionId: 's1', cwd: '/w', mcpServers: [] })
  // Simulate exit → reattach via session/load (must use default loadMs=300000)
  onExitHook(new Error('died'))
  await adapter.createSession({ sessionId: 's1', cwd: '/w', mcpServers: [] })
  // Normal prompt must keep no timeout (undefined); compact() & /compact prompt must use default compactMs=300000
  await adapter.prompt('s1', 'hello normal turn')
  await adapter.compact('s1')
  await adapter.prompt('s1', '/compact keep summary brief')
  await adapter.dispose()

  const loadCall = calls.find(c => c[0] === 'session/load')
  assert.deepEqual(loadCall[2], { timeoutMs: DEFAULT_TIMEOUTS.loadMs })
  const prompts = calls.filter(c => c[0] === 'session/prompt')
  assert.equal(prompts[0][2], undefined, 'normal prompt remains unbounded')
  assert.deepEqual(prompts[1][2], { timeoutMs: DEFAULT_TIMEOUTS.compactMs })
  assert.equal(prompts[1][1].prompt[0].text, '/compact')
  assert.deepEqual(prompts[2][2], { timeoutMs: DEFAULT_TIMEOUTS.compactMs })
  const disposeCall = calls.find(c => c[0] === 'dispose')
  assert.deepEqual(disposeCall[1], { timeoutMs: DEFAULT_TIMEOUTS.exitGraceMs })
})

test('#32 timeout & no-leak: initializeMs and sessionNewMs expiry throw ACP_TIMEOUT and terminate the agent process', async () => {
  for (const [stage, envFlag, timeouts, invoke] of [
    ['initialize', 'FAKE_ACP_HANG_INIT', { initializeMs: 180, exitGraceMs: 250 }, a => a.start()],
    ['session/new', 'FAKE_ACP_HANG_NEW', { sessionNewMs: 180, exitGraceMs: 250 }, a => a.createSession({ sessionId: 'k-new', cwd: '/tmp', mcpServers: [] })],
  ]) {
    const dir = tempDir()
    const agentLog = join(dir, 'agent.jsonl')
    const adapter = createAcpAdapter({
      manifest: manifest({ meta: { timeouts } }),
      log: quiet(),
      env: { FAKE_ACP_LOG: agentLog, [envFlag]: '1' },
    })
    try {
      await assert.rejects(invoke(adapter), err => err.code === 'ACP_TIMEOUT')
      assert.equal(adapter.pid, null, `client cleared after ${stage} timeout`)
      const frames = readLog(agentLog)
      assert.ok(frames.length >= 1 && frames[0].pid > 0, `real agent process actually received ${stage}`)
      assert.equal(isPidAlive(frames[0].pid), false, `agent pid ${frames[0].pid} must not leak after ${stage} ACP_TIMEOUT`)
    } finally {
      await adapter.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('#32 timeout & no-leak: session/load replay expiry throws ACP_TIMEOUT, mutes replay, and terminates the wedged process', async () => {
  const dir = tempDir()
  const agentLog = join(dir, 'agent.jsonl')
  const hangLoadFlag = join(dir, 'hang-load')
  const adapter = createAcpAdapter({
    manifest: manifest({
      meta: {
        capabilities: { loadSession: true, resumeSession: false, usage: true, http_mcp: false },
        timeouts: { loadMs: 200, exitGraceMs: 250 },
      },
    }),
    log: quiet(),
    env: {
      FAKE_ACP_LOG: agentLog,
      FAKE_ACP_CAPS: JSON.stringify({ loadSession: true, mcpCapabilities: {} }),
      FAKE_ACP_HANG_LOAD_FILE: hangLoadFlag,
    },
  })
  const leakedUpdates = []
  const off = adapter.onUpdate(e => leakedUpdates.push(e))
  try {
    await adapter.createSession({ sessionId: 'k-load', cwd: dir, mcpServers: [] })
    const pid1 = adapter.pid
    assert.ok(pid1 > 0)
    // Kill first process so k-load moves to detached, then trigger hang on session/load in the second process.
    writeFileSync(hangLoadFlag, '1')
    process.kill(pid1, 'SIGKILL')
    await waitFor(() => adapter.pid === null, { label: 'pid1 exit observed' })

    const t0 = Date.now()
    await assert.rejects(
      adapter.createSession({ sessionId: 'k-load', cwd: dir, mcpServers: [] }),
      err => err.code === 'ACP_TIMEOUT' && /session\/load/.test(err.message),
    )
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 3000, `loadMs timeout should fire promptly, took ${elapsed}ms`)
    assert.equal(adapter.pid, null, 'wedged client cleared after session/load timeout')

    const loadFrame = readLog(agentLog).find(f => f.method === 'session/load')
    assert.ok(loadFrame && loadFrame.pid > 0 && loadFrame.pid !== pid1, 'second real process handled session/load')
    assert.equal(isPidAlive(loadFrame.pid), false, `agent pid ${loadFrame.pid} must not leak after session/load ACP_TIMEOUT`)
    assert.equal(
      leakedUpdates.some(e => e.type === 'text.delta' && e.text.includes('HISTORY-REPLAY')),
      false,
      'history replay emitted before timeout must stay muted',
    )
  } finally {
    off()
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#32 compact: auto-selects /compress vs /compact, succeeds normally, and on compactMs timeout throws ACP_TIMEOUT with zero process leak', async () => {
  const dir = tempDir()
  const agentLog = join(dir, 'agent.jsonl')
  const frameLog = join(dir, 'frames.jsonl')
  // 1. Happy path: advertises `compress` (Hermes convention) → adapter.compact() sends `/compress` and emits compressing status
  const okAdapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { compactMs: 5000, exitGraceMs: 250 } } }),
    log: quiet(),
    frameLog,
    env: { FAKE_ACP_LOG: agentLog, FAKE_ACP_COMMANDS: JSON.stringify(['compress', 'help']) },
  })
  const events = []
  okAdapter.onUpdate(e => events.push(e))
  try {
    await okAdapter.createSession({ sessionId: 'k-ok', cwd: dir, mcpServers: [] })
    // Wait for the fact, not for a guessed delay: the ACP client appends an inbound frame to frameLog and runs the
    // notification handler in the same synchronous handleLine call, so once the available_commands_update frame
    // is in the log the adapter has already recorded `compress` (directly, or via earlyState merged at
    // registration when the frame beat createSession's registration).
    await waitFor(() => readLog(frameLog).some(f => f.dir === 'agent->client' && f.frame?.params?.update?.sessionUpdate === 'available_commands_update'), { label: 'available_commands_update handled' })
    const res = await okAdapter.compact('k-ok', { instruction: 'focus on diff' })
    assert.equal(res.command, '/compress')
    assert.equal(res.stopReason, 'end_turn')
    assert.deepEqual(res.usage, { inputTokens: 10, outputTokens: 2 })
    assert.ok(events.some(e => e.type === 'status' && e.phase === 'compressing'))
    const promptFrame = readLog(agentLog).find(f => f.method === 'session/prompt')
    assert.equal(promptFrame.params.prompt[0].text, '/compress focus on diff')
  } finally {
    await okAdapter.dispose()
  }

  // 2. Timeout path (via compact() and via prompt('/compact')): rejects with ACP_TIMEOUT and kills wedged process
  for (const mode of ['compact-method', 'compact-prompt']) {
    const hangLog = join(dir, `hang-${mode}.jsonl`)
    const hangAdapter = createAcpAdapter({
      manifest: manifest({ meta: { timeouts: { compactMs: 180, exitGraceMs: 250 } } }),
      log: quiet(),
      env: { FAKE_ACP_LOG: hangLog, FAKE_ACP_HANG_COMPACT: '1', FAKE_ACP_COMMANDS: JSON.stringify(['compact']) },
    })
    try {
      await hangAdapter.createSession({ sessionId: 'k-hang', cwd: dir, mcpServers: [] })
      const pid = hangAdapter.pid
      assert.ok(pid > 0)
      const call = mode === 'compact-method' ? hangAdapter.compact('k-hang') : hangAdapter.prompt('k-hang', '/compact')
      await assert.rejects(call, err => err.code === 'ACP_TIMEOUT')
      assert.equal(hangAdapter.pid, null, `${mode}: wedged client cleared after compactMs timeout`)
      assert.equal(isPidAlive(pid), false, `${mode}: agent pid ${pid} must not leak after compact ACP_TIMEOUT`)
    } finally {
      await hangAdapter.dispose()
    }
  }
  rmSync(dir, { recursive: true, force: true })
})

test('#47 session-state updates that arrive in the same chunk as the session/new reply are kept, not dropped', async () => {
  const dir = tempDir()
  const frameLog = join(dir, 'frames.jsonl')
  // Reply + available_commands_update + config_option_update in ONE stdout write: the client handles all three
  // lines synchronously, before createSession's continuation registers the session. The old handler required a
  // registered session and silently dropped both updates (compact fell back to /compact, model stayed stale).
  const adapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { compactMs: 5000, exitGraceMs: 250 } } }),
    log: quiet(),
    frameLog,
    env: {
      FAKE_ACP_LOG: join(dir, 'agent.jsonl'),
      FAKE_ACP_COMMANDS: JSON.stringify(['compress']),
      FAKE_ACP_COMMANDS_SAME_WRITE: '1',
      FAKE_ACP_EARLY_CONFIG: JSON.stringify([
        { id: 'model', category: 'model', currentValue: 'early-model', options: [] },
        { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: [] },
      ]),
    },
  })
  try {
    const opened = await adapter.createSession({ sessionId: 'k-early', cwd: dir, mcpServers: [] })
    const inbound = readLog(frameLog).filter(f => f.dir === 'agent->client').map(f => f.frame?.params?.update?.sessionUpdate || 'reply')
    assert.ok(inbound.includes('available_commands_update') && inbound.includes('config_option_update'), 'both updates were already handled when createSession resolved')
    assert.equal(opened.currentModelId, 'early-model')
    assert.equal(opened.currentEffort, 'high')
    assert.deepEqual(adapter.getSessionModel('k-early').currentModelId, 'early-model')
    const res = await adapter.compact('k-early')
    assert.equal(res.command, '/compress')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#32 exitGraceMs: waits for stdin-EOF self-exit flush before signaling, and force-kills hung processes within exitGraceMs', async () => {
  const dir = tempDir()
  const flushFile = join(dir, 'flushed.txt')
  // 1. Clean self-exit within exitGraceMs: agent flushes to disk after 80ms on stdin EOF (must not be killed early)
  const cleanAdapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { exitGraceMs: 1000 } } }),
    log: quiet(),
    env: { FAKE_ACP_SELF_EXIT_DELAY_MS: '80', FAKE_ACP_FLUSH_FILE: flushFile },
  })
  try {
    await cleanAdapter.start()
    const pid = cleanAdapter.pid
    assert.ok(pid > 0)
    await cleanAdapter.dispose()
    assert.equal(existsSync(flushFile), true, 'agent must get stdin-EOF grace to flush before exit')
    assert.equal(readFileSync(flushFile, 'utf8'), `flushed:${pid}`)
    assert.equal(isPidAlive(pid), false, `clean agent pid ${pid} exited`)
  } finally {
    await cleanAdapter.dispose()
  }

  // 2. Hung process ignoring stdin EOF & SIGTERM: escalated to SIGKILL after exitGraceMs with zero leak
  const stuckAdapter = createAcpAdapter({
    manifest: manifest({ meta: { timeouts: { exitGraceMs: 250 } } }),
    log: quiet(),
    env: { FAKE_ACP_IGNORE_STDIN_EOF: '1', FAKE_ACP_IGNORE_SIGTERM: '1' },
  })
  try {
    await stuckAdapter.start()
    const pid = stuckAdapter.pid
    assert.ok(pid > 0)
    const t0 = Date.now()
    await stuckAdapter.dispose()
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= (process.platform === 'win32' ? 170 : 200) && elapsed < 2500, `dispose must honor exitGraceMs (~250ms), took ${elapsed}ms`)
    assert.equal(isPidAlive(pid), false, `stuck agent pid ${pid} must be SIGKILLed and never leak`)
  } finally {
    await stuckAdapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── #132 Hermes interaction semantics: questions and warnings, model ids, effort readback ───────────────────────────

// An adapter on the fake agent with Hermes' engine (or `engine`); `say` prompts and returns the agent's reply text,
// `sent` lists every frame the agent received (FAKE_ACP_LOG).
async function fake132(env = {}, { role = 'chief', permission, engine = 'hermes' } = {}) {
  const dir = tempDir()
  const frames = join(dir, 'agent.jsonl')
  const log = quiet()
  const adapter = createAcpAdapter({ manifest: manifest({ meta: { engine } }), log, permission, env: { FAKE_ACP_LOG: frames, ...env } })
  const events = []
  adapter.onUpdate(e => events.push(e))
  await adapter.createSession({ sessionId: 's132', cwd: dir, mcpServers: [], sessionRole: role })
  const say = async text => {
    const from = events.length
    await adapter.prompt('s132', text)
    return events.slice(from).filter(e => e.type === 'text.delta').map(e => e.text).join('')
  }
  const sent = () => readLog(frames)
  const statuses = () => events.filter(e => e.type === 'status').map(e => e.message)
  const cleanup = async () => { await adapter.dispose(); rmSync(dir, { recursive: true, force: true }) }
  return { adapter, events, log, say, sent, statuses, cleanup }
}

test('#132 classifyPermissionRequest: a Hermes clarify card or model warning is not an approval; Hermes approvals and recorded cards stay approvals', () => {
  const answers = [
    { optionId: 'choice-0', kind: 'allow_once', name: 'Use PostgreSQL' },
    { optionId: 'choice-1', kind: 'allow_once', name: 'Use SQLite' },
    { optionId: 'skip', kind: 'reject_once', name: 'Skip' },
  ]
  const clarify = { toolCallId: 'clarify-p1', title: 'Which database?', kind: 'other', rawInput: { question: 'Which database?', choices: ['Use PostgreSQL', 'Use SQLite'] } }
  // The audit's reproduction: the policy primitive alone takes the first answer, so it must never see this card.
  assert.equal(selectPermissionOption(answers, 'allow').optionId, 'choice-0')
  assert.equal(classifyPermissionRequest(clarify), 'clarify')
  assert.equal(classifyPermissionRequest({ toolCallId: 'clarify-p2', kind: 'other', rawInput: { question: 'Anything else?', choices: [] } }), 'clarify', 'open question: Skip only')
  assert.equal(classifyPermissionRequest({ toolCallId: 'q1', kind: 'other', rawInput: { question: 'Which?', choices: ['a'] } }), 'clarify', 'by its raw input')
  const warning = { toolCallId: 'model-confirm-0a1b2c', title: 'Model Selection Warning: demo:7b', kind: 'other', rawInput: { model: 'demo:7b', provider: 'ollama', guards: ['cost'] } }
  assert.equal(classifyPermissionRequest(warning), 'model-confirm')
  assert.equal(classifyPermissionRequest({ ...warning, toolCallId: 'w2' }), 'model-confirm', 'by its raw input')
  // Hermes' own approvals (acp_adapter/permissions.py, edit_approval.py), and no guessing from options.
  assert.equal(classifyPermissionRequest({ toolCallId: 'perm-check-1', kind: 'execute', rawInput: { command: 'ls', description: 'list' } }), 'approval')
  assert.equal(classifyPermissionRequest({ toolCallId: 'edit-1', kind: 'edit', rawInput: { tool: 'write_file', arguments: { question: 'q', choices: [] } } }), 'approval')
  assert.equal(classifyPermissionRequest({ toolCallId: 'x1', kind: 'other' }), 'approval', 'two allow_once options are not read as answers')
  assert.equal(classifyPermissionRequest({ toolCallId: 'x2', kind: 'execute', rawInput: { question: 'Which?', choices: ['a'], command: 'ls' } }), 'approval', 'raw input counts only on a kind:other card')
  assert.equal(classifyPermissionRequest({}), 'approval')
  assert.equal(classifyPermissionRequest(undefined), 'approval')
  // The recorded permission requests of real engines (test/fixtures/recorded: kimi review and devin cards; no Hermes
  // card is recorded there) never look like a Hermes question or warning either.
  const root = fixture('recorded')
  let n = 0
  for (const file of readdirSync(root, { recursive: true }).filter(f => f.endsWith('.jsonl'))) {
    for (const line of readFileSync(join(root, file), 'utf8').split('\n').filter(Boolean)) {
      const row = JSON.parse(line)
      const frame = row.frame ?? row
      if (frame?.method !== 'session/request_permission') continue
      n++
      assert.equal(classifyPermissionRequest(frame.params.toolCall), 'approval', `${file}: ${frame.params.toolCall?.toolCallId}`)
    }
  }
  assert.ok(n >= 8, `recorded permission requests replayed: ${n}`)
})

test('#132 only Hermes cards are classified: other engines keep the policy for two allow_once options or question/choices arguments', async () => {
  for (const role of ['chief', 'reviewer']) {
    const other = await fake132({}, { engine: 'fake', role })
    try {
      assert.equal(await other.say('twoallow please'), 'permission:run-a', `${role}: a command approval with two allow_once grants`)
      assert.equal(await other.say('qaperm please'), role === 'reviewer' ? 'permission:deny' : 'permission:allow_once', `${role}: question/choices arguments are tool input`)
      assert.equal(other.statuses().some(s => /\[clarify\]|\[model-confirm\]/.test(s)), false)
    } finally { await other.cleanup() }
  }
  const hermes = await fake132()
  try {
    assert.equal(await hermes.say('twoallow please'), 'permission:run-a', 'Hermes: options alone never make a question')
  } finally { await hermes.cleanup() }
})

test('#132 Hermes clarify card: never an answer — Skip in every role, cancelled when the card offers no Skip', async () => {
  for (const role of ['chief', 'builder', 'reviewer']) {
    const h = await fake132({}, { role })
    try {
      assert.equal(await h.say('clarify please'), 'clarify:skip', `${role}: the explicit Skip, not choice-0`)
      assert.equal(await h.say('clarify-open please'), 'clarify:skip', `${role}: open question`)
      assert.equal(await h.say('clarify-noskip please'), 'clarify:cancelled', `${role}: no Skip offered → cancelled (Hermes records skipped)`)
      assert.equal(h.statuses().filter(s => /^permission (skipped \(reject_once\)|cancelled) \[clarify\] — 澄清问题需要用户本人作答，WishRun 不代选答案，已显式跳过: Which database\?$/.test(s)).length, 3)
      assert.ok(h.log.lines.some(l => l.level === 'info' && l.message.startsWith('[acp] permission skipped (reject_once) [clarify]')))
    } finally { await h.cleanup() }
  }
  const strict = await fake132({}, { permission: 'reject' })
  try {
    assert.equal(await strict.say('clarify please'), 'clarify:skip', 'a reject policy skips too, never denies by answering')
  } finally { await strict.cleanup() }
})

test('#132 Hermes model warning is cancelled in every role; exec and edit approvals keep the role policy', async () => {
  for (const role of ['chief', 'builder', 'reviewer']) {
    const h = await fake132({}, { role })
    try {
      assert.equal(await h.say('modelwarn please'), 'modelwarn:kept', `${role}: Cancel, never "Switch anyway"`)
      assert.ok(h.statuses().some(s => /^permission rejected \(reject_once\) \[model-confirm\] — 模型警告需要用户本人确认，WishRun 不代为同意/.test(s)))
      // Ordinary approvals are unchanged: allow → allow_once; the reviewer may run a read-only command, not edit.
      assert.equal(await h.say('execperm please'), 'permission:allow_once', `${role}: exec approval`)
      assert.equal(await h.say('perm please'), role === 'reviewer' ? 'permission:opt-deny' : 'permission:opt-once', `${role}: edit approval`)
    } finally { await h.cleanup() }
  }
  const strict = await fake132({}, { permission: 'reject' })
  try {
    assert.equal(await strict.say('execperm please'), 'permission:deny', 'a reject policy still rejects approvals')
  } finally { await strict.cleanup() }
})

test('#132 Hermes declares form elicitation and declines elicitation/create; other engines do not declare it', async () => {
  const h = await fake132()
  try {
    const init = h.sent().find(r => r.method === 'initialize')
    assert.deepEqual(init.params.clientCapabilities, { elicitation: { form: {} }, fs: { readTextFile: false, writeTextFile: false }, terminal: false })
    assert.equal(await h.say('elicit please'), 'elicitation:decline', 'declined, never accepted with content')
    assert.deepEqual(h.sent().filter(r => r.method === null && r.result && 'action' in r.result).map(r => r.result), [{ action: 'decline' }])
    assert.ok(h.statuses().some(s => /^elicitation declined \[clarify\] — 澄清问题需要用户本人作答，WishRun 不代答，已显式跳过: Which database\?$/.test(s)))
  } finally { await h.cleanup() }
  const other = await fake132({}, { engine: 'fake' })
  try {
    const init = other.sent().find(r => r.method === 'initialize')
    assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false })
    assert.equal(await other.say('elicit please'), 'elicitation:decline', 'an agent that asks anyway gets no answer either')
  } finally { await other.cleanup() }
})

// Hermes picker rows (acp_adapter/model_catalog.py): `<provider label> · <model>`, a named endpoint's row `<model>`.
const CHOICES_132 = [
  { id: 'openrouter:base-model', name: 'OpenRouter · base-model' },
  { id: 'custom:ollama:demo:7b', name: 'Ollama · demo:7b' },
  { id: 'lmstudio:demo:7b', name: 'LM Studio · demo:7b' },
  { id: 'custom:acme:deepseek/x', name: 'deepseek/x' },
]

test('#132 resolveModelTarget: a colon splits only at a confirmed provider, so demo:7b stays a model', () => {
  // The audit's reproduction: provider=ollama, model=demo:7b used to become provider=demo, model=7b.
  assert.deepEqual(normalizeModelTarget({ provider: 'ollama', model: 'demo:7b' }), { provider: 'ollama', model: 'demo:7b', displayId: 'ollama:demo:7b' })
  assert.deepEqual(normalizeModelTarget({ model: 'demo:7b' }), { provider: '', model: 'demo:7b', displayId: 'demo:7b' })
  assert.deepEqual(normalizeModelTarget({ model: 'vendor/alpha:free' }), { provider: '', model: 'vendor/alpha:free', displayId: 'vendor/alpha:free' })
  const choices = [
    ...CHOICES_132,
    { id: 'anthropic:claude-opus-5', provider: 'anthropic' }, // a catalog entry names its provider
    { id: 'custom:acme:eu:m2', provider: 'custom:acme:eu' }, // beside custom:acme (CHOICES_132)
  ]
  const r = (provider, model) => resolveModelTarget({ provider, model }, { choices })
  const t = (provider, model, source, choice = '') => ({ provider, model, displayId: `${provider}:${model}`, source, choice })
  // Full encoding and split fields of one advertised choice.
  assert.deepEqual(r('', 'custom:ollama:demo:7b'), t('custom:ollama', 'demo:7b', 'choice', 'custom:ollama:demo:7b'))
  assert.deepEqual(r('custom:ollama', 'demo:7b'), t('custom:ollama', 'demo:7b', 'choice', 'custom:ollama:demo:7b'))
  assert.deepEqual(r('lmstudio', 'demo:7b'), t('lmstudio', 'demo:7b', 'choice', 'lmstudio:demo:7b'))
  const bare = (model, choice = '') => ({ provider: '', model, displayId: model, source: 'bare', choice })
  // Explicit fields not advertised as such: kept exactly.
  assert.deepEqual(r('ollama', 'demo:7b'), t('ollama', 'demo:7b', 'explicit'))
  // A model that repeats its field is self-encoded: split only at a confirmed provider, else whole (round 2). This is
  // also what rows stored before #132 look like: set-topic-model guessed the field from the model's first colon.
  assert.deepEqual(r('anthropic', 'anthropic:claude-x'), t('anthropic', 'claude-x', 'encoded'))
  assert.deepEqual(r('ollama', 'ollama:demo:7b'), bare('ollama:demo:7b'))
  assert.deepEqual(r('demo', 'demo:7b'), bare('demo:7b'), 'a guessed provider demo is not made the provider')
  assert.deepEqual(r('custom', 'custom:example:demo:7b'), bare('custom:example:demo:7b'))
  // Named custom endpoints: the advertised name; the longest advertised custom prefix.
  assert.deepEqual(r('', 'custom:acme:deepseek/x'), t('custom:acme', 'deepseek/x', 'choice', 'custom:acme:deepseek/x'))
  assert.deepEqual(r('', 'custom:acme:eu:m3'), t('custom:acme:eu', 'm3', 'encoded'))
  assert.deepEqual(r('', 'custom:acme:m3'), t('custom:acme', 'm3', 'encoded'))
  // The legacy `custom:<name>/<model>` (migrated rows) once `custom:<name>`, or its colon spelling, is advertised.
  assert.deepEqual(r('', 'custom:acme/deepseek/x'), t('custom:acme', 'deepseek/x', 'encoded', 'custom:acme:deepseek/x'))
  assert.deepEqual(resolveModelTarget({ model: 'custom:demo-gw/agy/m' }, { choices: [{ id: 'custom:demo-gw:agy/m', name: 'M' }] }),
    t('custom:demo-gw', 'agy/m', 'encoded', 'custom:demo-gw:agy/m'))
  assert.deepEqual(r('custom', 'acme/deepseek/x'), t('custom:acme', 'deepseek/x', 'explicit', 'custom:acme:deepseek/x'))
  assert.deepEqual(resolveModelTarget({ provider: 'custom', model: 'qwen:7b' }, { choices: [{ id: 'custom:qwen:7b', provider: 'custom:qwen' }] }),
    t('custom:qwen', '7b', 'choice', 'custom:qwen:7b'), 'a named endpoint the engine advertises')
  // Unconfirmed `custom:<name>`, colon or slash: no endpoint is made up (Hermes, hermes_cli/models.py parse_model_input,
  // reads the rest as the model of the bare `custom` endpoint when <name> is not configured).
  for (const options of [{}, { choices }]) {
    const n = (provider, model) => resolveModelTarget({ provider, model }, options)
    assert.deepEqual(n('', 'custom:example:demo:7b'), bare('custom:example:demo:7b'))
    assert.deepEqual(n('', 'custom:example/demo:7b'), bare('custom:example/demo:7b'))
    assert.deepEqual(n('openai', 'custom:example:demo:7b'), bare('custom:example:demo:7b'), 'a stale field is dropped, nothing synthesised')
    assert.deepEqual(n('custom', 'example:demo:7b'), t('custom', 'example:demo:7b', 'explicit'))
    assert.deepEqual(n('custom', 'example/demo:7b'), t('custom', 'example/demo:7b', 'explicit'))
    // A field naming the endpoint is a declaration, not a guess.
    assert.deepEqual(n('custom:example', 'custom:example/demo:7b'), t('custom:example', 'demo:7b', 'explicit'))
    assert.deepEqual(n('example', 'custom:example:demo:7b'), t('custom:example', 'demo:7b', 'explicit'))
  }
  // A confirmed provider prefix overrides a stale field; an unconfirmed one is part of the model.
  assert.deepEqual(r('openai', 'anthropic:claude-sonnet-5'), t('anthropic', 'claude-sonnet-5', 'encoded'))
  assert.deepEqual(r('openai', 'demo:7b'), t('openai', 'demo:7b', 'explicit'))
  // Model tags and variants without a provider stay whole.
  assert.deepEqual(r('', 'qwen3.5:4b'), bare('qwen3.5:4b'))
})

test('#132 modelMatchesTarget: the same model under another provider is not the target', () => {
  const choices = CHOICES_132
  assert.equal(modelMatchesTarget('ollama:demo:7b', { provider: 'ollama', model: 'demo:7b' }), true)
  assert.equal(modelMatchesTarget('custom:ollama:demo:7b', { provider: 'ollama', model: 'demo:7b' }, { choices }), true, 'Hermes treats ollama and custom:ollama as one provider')
  assert.equal(modelMatchesTarget('lmstudio:demo:7b', { provider: 'ollama', model: 'demo:7b' }, { choices }), false)
  assert.equal(modelMatchesTarget('custom:ollama:demo:7b', { model: 'lmstudio:demo:7b' }, { choices }), false)
  assert.equal(modelMatchesTarget('lmstudio:demo:7b', { model: 'lmstudio:demo:7b' }, { choices }), true)
  assert.equal(modelMatchesTarget('demo:7b', { provider: 'ollama', model: 'demo:7b' }), false, 'a readback without the provider does not confirm it')
  assert.equal(modelMatchesTarget('7b', { provider: 'ollama', model: 'demo:7b' }), false)
  assert.equal(modelMatchesTarget('custom:ollama:demo:7b', { model: 'demo:7b' }), true, 'a bare tag: whichever provider Hermes resolved it on')
  // Round 2: only ollama ≡ custom:ollama; a named custom endpoint and the canonical provider of the same name differ,
  // both ways, with and without the session's choices.
  for (const options of [{}, { choices }]) {
    assert.equal(modelMatchesTarget('ollama:demo:7b', { provider: 'custom:ollama', model: 'demo:7b' }, options), true)
    assert.equal(modelMatchesTarget('openrouter:demo', { provider: 'custom:openrouter', model: 'demo' }, options), false)
    assert.equal(modelMatchesTarget('custom:openrouter:demo', { provider: 'openrouter', model: 'demo' }, options), false)
    assert.equal(modelMatchesTarget('acme:deepseek/x', { provider: 'custom:acme', model: 'deepseek/x' }, options), false)
    assert.equal(modelMatchesTarget('custom:acme:deepseek/x', { provider: 'acme', model: 'deepseek/x' }, options), false)
  }
})

test('#132 applyModelConfig: a canonical readback does not count as the same-named custom endpoint, so the switch runs', async () => {
  const stub = current => {
    const calls = []
    return {
      calls,
      id: 'stub',
      getSessionModel: () => ({ currentModelId: current, currentEffort: '', models: [], contextWindow: null }),
      async setModel(_sid, cfg) {
        calls.push(cfg)
        const id = cfg.provider ? `${cfg.provider}:${cfg.model}` : cfg.model
        return { ok: true, rejected: false, unsupported: false, currentModelId: id, model: { ok: true }, effort: { ok: true, skipped: true } }
      },
    }
  }
  for (const [current, provider, model] of [['openrouter:demo', 'custom:openrouter', 'demo'], ['custom:openrouter:demo', 'openrouter', 'demo']]) {
    const adapter = stub(current)
    const res = await applyModelConfig(adapter, 's', { provider, model })
    assert.equal(res.skipped, false, `${current} is not ${provider}:${model}`)
    assert.equal(res.applied, true)
    assert.equal(adapter.calls.length, 1, 'setModel was called')
  }
  // ollama and custom:ollama are one provider: already there, no switch.
  const same = stub('custom:ollama:demo:7b')
  const res = await applyModelConfig(same, 's', { provider: 'ollama', model: 'demo:7b' })
  assert.equal(res.skipped, true)
  assert.equal(same.calls.length, 0)
})

const MODELS_132 = JSON.stringify({
  currentModelId: 'openrouter:base-model', currentEffort: 'medium',
  availableModels: CHOICES_132.map(({ id, name }) => ({ modelId: id, name })),
})

test('#132 Hermes setModel: picker values go through Hermes\' own picker, explicit pairs through /model --provider, tags stay whole', async () => {
  const h = await fake132({ FAKE_ACP_MODELS: MODELS_132, FAKE_ACP_PICKER: '1', FAKE_ACP_SLASH_MODEL: '1' })
  const picks = () => h.sent().filter(r => r.method === 'session/set_config_option' && r.params.configId === 'model').map(r => r.params.value)
  const slashes = () => h.sent().filter(r => r.method === 'session/prompt').map(r => r.params.prompt.map(p => p.text).join(''))
  try {
    for (const [cfg, value] of [
      [{ model: 'custom:ollama:demo:7b' }, 'custom:ollama:demo:7b'], // full encoding, as advertised
      [{ provider: 'lmstudio', model: 'demo:7b' }, 'lmstudio:demo:7b'], // split fields of an advertised choice
      [{ model: 'custom:acme:deepseek/x' }, 'custom:acme:deepseek/x'], // named endpoint
      [{ model: 'qwen3.5:4b' }, 'qwen3.5:4b'], // a bare tag: Hermes splits nothing it does not know
    ]) {
      const res = await h.adapter.setModel('s132', cfg)
      assert.equal(res.ok, true, JSON.stringify(cfg))
      assert.equal(res.currentModelId, value)
      assert.equal(picks().at(-1), value, 'sent to the picker exactly as resolved')
    }
    assert.deepEqual(slashes(), [], 'no /model for picker values')
    // An explicit (provider, model) pair Hermes does not list: /model keeps the tag, the provider stays ollama.
    const res = await h.adapter.setModel('s132', { provider: 'ollama', model: 'demo:7b' })
    assert.equal(res.ok, true)
    assert.equal(res.currentModelId, 'ollama:demo:7b')
    assert.deepEqual(slashes(), ['/model demo:7b --provider ollama'])
    assert.deepEqual(h.events.filter(e => e.type === 'text.delta'), [], 'no internal reply becomes run output')
  } finally { await h.cleanup() }
})

test('#132 Hermes setModel: unconfirmed custom values and rows stored before #132 go whole to Hermes\' picker, no endpoint made up', async () => {
  const h = await fake132({ FAKE_ACP_MODELS: MODELS_132, FAKE_ACP_PICKER: '1', FAKE_ACP_SLASH_MODEL: '1' })
  const picks = () => h.sent().filter(r => r.method === 'session/set_config_option' && r.params.configId === 'model').map(r => r.params.value)
  const slashes = () => h.sent().filter(r => r.method === 'session/prompt').map(r => r.params.prompt.map(p => p.text).join(''))
  try {
    for (const [cfg, value] of [
      [{ model: 'custom:example:demo:7b' }, 'custom:example:demo:7b'], // custom:example is not advertised
      [{ model: 'custom:example/demo:7b' }, 'custom:example/demo:7b'], // nor its legacy slash spelling
      [{ provider: 'demo', model: 'demo:7b' }, 'demo:7b'], // a row whose provider was guessed from the colon
      [{ provider: 'custom', model: 'custom:example:demo:7b' }, 'custom:example:demo:7b'], // same, custom family
      [{ model: 'custom:acme/deepseek/x' }, 'custom:acme:deepseek/x'], // legacy slash of an advertised endpoint
    ]) {
      const res = await h.adapter.setModel('s132', cfg)
      assert.equal(res.ok, true, JSON.stringify(cfg))
      assert.equal(picks().at(-1), value, `${JSON.stringify(cfg)}: Hermes gets the value to split`)
      assert.equal(res.currentModelId, value)
    }
    assert.deepEqual(slashes(), [], 'never /model <rest> --provider <made-up endpoint>')
    // An explicit bare `custom` field keeps its model as written: /model --provider custom, no custom:example endpoint
    const res = await h.adapter.setModel('s132', { provider: 'custom', model: 'example:demo:7b' })
    assert.equal(res.ok, true)
    assert.deepEqual(slashes(), ['/model example:demo:7b --provider custom'])
  } finally { await h.cleanup() }
})

test('#132 Hermes setModel: a refused, deferred or guarded pick is not applied, through the picker and through /model', async () => {
  const h = await fake132({
    FAKE_ACP_MODELS: MODELS_132, FAKE_ACP_PICKER: '1', FAKE_ACP_SLASH_MODEL: '1',
    FAKE_ACP_REJECT_MODEL: 'broken', FAKE_ACP_DEFER_MODEL: 'later', FAKE_ACP_GUARD_MODEL: 'pricey',
  })
  const paths = name => [[{ model: `custom:acme:${name}` }, 'picker'], [{ provider: 'ollama', model: `${name}:1b` }, '/model']]
  try {
    for (const [cfg, path] of paths('broken')) {
      const res = await h.adapter.setModel('s132', cfg)
      assert.equal(res.rejected, true, path)
      assert.match(res.reason, /^ModelRejected: model_resolution_failed$/, path)
    }
    for (const [cfg, path] of paths('later')) {
      const res = await h.adapter.setModel('s132', cfg)
      assert.equal(res.rejected, true, path)
      assert.equal(res.model.deferred, true, path)
      assert.match(res.reason, /^模型切换已延后到下一轮（Hermes 会话仍有回合在运行），本轮未确认生效：期望 .+，实际 openrouter:base-model$/, path)
    }
    for (const [cfg, path] of paths('pricey')) {
      const res = await h.adapter.setModel('s132', cfg)
      assert.equal(res.rejected, true, path)
      assert.match(res.reason, /；模型警告需要用户本人确认，WishRun 未代为同意（Model Selection Warning: (custom:acme:)?pricey(:1b)?）$/, path)
      assert.equal(h.adapter.getSessionModel('s132').currentModelId, 'openrouter:base-model', `${path}: model unchanged`)
    }
    assert.deepEqual(h.sent().filter(r => r.method === null && r.result?.outcome).map(r => r.result.outcome.optionId), ['deny', 'deny'], 'the warning was answered Cancel, never "Switch anyway"')
    assert.deepEqual(h.events.filter(e => e.type === 'text.delta'), [], 'the deferred notice is not run output')
  } finally { await h.cleanup() }
})

test('#132 Hermes without the model picker falls back to /model; a bare tag is sent whole', async () => {
  const h = await fake132({ FAKE_ACP_MODELS: MODELS_132, FAKE_ACP_SLASH_MODEL: '1' })
  try {
    const res = await h.adapter.setModel('s132', { model: 'qwen3.5:4b' })
    assert.equal(res.ok, true)
    assert.equal(res.currentModelId, 'qwen3.5:4b')
    assert.equal(h.sent().filter(r => r.method === 'session/set_config_option').length, 1, 'the picker was tried first')
    assert.deepEqual(h.sent().filter(r => r.method === 'session/prompt').map(r => r.params.prompt[0].text), ['/model qwen3.5:4b'])
  } finally { await h.cleanup() }
})

test('#132 effort is applied only on a readback of this request; the sent level is reported unknown', async () => {
  const cases = [
    // [label, env, requested, status, currentEffort, confirmedEffort, readback, reason]
    ['readback in the reply', {}, 'high', 'applied', 'high', 'high', 'confirmed'],
    ['readback by config_option_update', { FAKE_ACP_EFFORT_REPLY: 'notify' }, 'high', 'applied', 'high', 'high', 'confirmed'],
    ['no reply list', { FAKE_ACP_EFFORT_REPLY: 'empty' }, 'high', 'failed', '', '', 'missing', /^effort high 未生效（未回读确认：引擎回包没有推理档位的当前值）$/],
    ['no effort option', { FAKE_ACP_EFFORT_REPLY: 'no-option' }, 'high', 'failed', '', '', 'missing', /未回读确认/],
    ['empty current value', { FAKE_ACP_EFFORT_REPLY: 'blank' }, 'high', 'failed', '', '', 'missing', /未回读确认/],
    ['old value read back', { FAKE_ACP_EFFORT_STALE: '1' }, 'high', 'failed', 'medium', '', 'mismatch', /^effort high 未生效（回读为 medium）$/],
    ['default hands back the profile level', { FAKE_ACP_EFFORT_PROFILE: 'low' }, 'default', 'applied', 'low', 'low', 'confirmed'],
    ['none', {}, 'none', 'applied', 'none', 'none', 'confirmed'],
    // A route may send another level (Hermes: Kimi K3 medium → high); only the session level is visible.
    ['a level the route may map', {}, 'xhigh', 'applied', 'xhigh', 'xhigh', 'confirmed'],
  ]
  for (const [label, env, effort, status, current, confirmed, readback, reason] of cases) {
    const h = await fake132({ FAKE_ACP_MODELS: MODELS_132, FAKE_ACP_EFFORT: '1', ...env })
    try {
      const res = await applyModelConfig(h.adapter, 's132', { effort })
      assert.equal(res.effortStatus, status, label)
      assert.equal(res.currentEffort, current, label)
      assert.equal(res.confirmedEffort, confirmed, label)
      assert.equal(res.effortReadback, readback, label)
      assert.equal(res.wireEffortStatus, 'unknown', label)
      if (reason) assert.match(res.effortReason, reason, label)
      const sets = () => h.sent().filter(r => r.method === 'session/set_config_option' && r.params.configId === 'reasoning_effort').map(r => r.params.value)
      assert.deepEqual(sets(), [effort], `${label}: sent as requested, no level list of our own`)
      // (A reply list without the effort option replaces the session's list, so that case has no control left.)
      if (status !== 'applied' && env.FAKE_ACP_EFFORT_REPLY !== 'no-option') {
        await applyModelConfig(h.adapter, 's132', { effort })
        assert.equal(sets().length, 2, `${label}: an unconfirmed level is not the session's, the next run sets it again`)
      }
    } finally { await h.cleanup() }
  }
  // `default` is Hermes' reset; another engine must read back the value it was given.
  const other = await fake132({ FAKE_ACP_MODELS: MODELS_132, FAKE_ACP_EFFORT: '1', FAKE_ACP_EFFORT_PROFILE: 'low' }, { engine: 'fake' })
  try {
    const res = await applyModelConfig(other.adapter, 's132', { effort: 'default' })
    assert.equal(res.effortStatus, 'failed')
    assert.equal(res.effortReadback, 'mismatch')
  } finally { await other.cleanup() }
})

test('#132 effort is not reported applied when the model switch failed first', async () => {
  const h = await fake132({ FAKE_ACP_MODELS: MODELS_132, FAKE_ACP_EFFORT: '1', FAKE_ACP_SLASH_MODEL: '1', FAKE_ACP_REJECT_MODEL: 'broken' })
  try {
    const res = await applyModelConfig(h.adapter, 's132', { provider: 'ollama', model: 'broken:1b', effort: 'high' })
    assert.equal(res.rejected, true)
    assert.equal(res.effortStatus, 'failed')
    assert.equal(res.effortReason, 'effort high 未生效（模型切换未生效，未设置推理档位）')
    assert.equal(res.confirmedEffort, '')
    assert.equal(h.sent().filter(r => r.method === 'session/set_config_option' && r.params.configId === 'reasoning_effort').length, 0)
  } finally { await h.cleanup() }
})
