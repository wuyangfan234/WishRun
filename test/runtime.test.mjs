// @tier integration @area runtime
// Session runtime + MCP bridge tests. Fake adapter, real SQLite, no harness process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createSessionRuntime, inputToText, RUN_STATUS } from '../src/session-runtime.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { mapSessionUpdate, selectPermissionOption } from '../src/adapters/hermes-acp.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const tempDir = () => makeTempRoot('infinite-code-rt-')
const waitFor = async (fn, { timeoutMs = 5000, label = 'condition' } = {}) => {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(r => setTimeout(r, 20))
  }
}

/** Adapter whose prompt resolves only when the test calls release(). */
function makeFakeAdapter() {
  const listeners = new Set()
  let release = null
  return {
    id: 'fake',
    agentInfo: { name: 'fake-harness', version: '9.9.9' },
    models: [{ id: 'fake-model', provider: 'fake' }],
    prompts: [],
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(sessionId, event) { for (const fn of listeners) fn({ ...event, sessionId }) },
    async createSession({ sessionId }) { return { sessionId, models: this.models } },
    async prompt(sessionId, text) {
      this.prompts.push({ sessionId, text })
      this.emit(sessionId, { type: 'text.delta', text: 'working…' })
      await new Promise(resolve => { release = resolve })
      this.emit(sessionId, { type: 'text.delta', text: 'done' })
      return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
    },
    release() { const r = release; release = null; r?.() },
    async cancel() {},
    async dispose() {},
  }
}

test('mapSessionUpdate: ACP update shapes from the recorded evidence frames', () => {
  const file = new URL('./fixtures/recorded/acp-frames.jsonl', import.meta.url)
  const frames = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const updates = frames.filter(f => f.frame?.method === 'session/update').map(f => f.frame.params.update)
  assert.ok(updates.length > 5, 'evidence must contain session/update frames')
  const mapped = updates.flatMap(u => mapSessionUpdate(u))
  assert.ok(mapped.some(e => e.type === 'text.delta'), 'agent_message_chunk → text.delta')
  assert.ok(mapped.some(e => e.type === 'tool.started'), 'tool_call → tool.started')
  assert.ok(mapped.some(e => e.type === 'tool.completed'), 'tool_call_update(completed) → tool.completed')
  const started = mapped.find(e => e.type === 'tool.started')
  assert.match(started.name, /\S/, 'tool.started carries a name')
  assert.deepEqual(mapSessionUpdate(null), [])
  assert.deepEqual(mapSessionUpdate({ sessionUpdate: 'unknown_thing' }), [])
})

// K6-1/G14 replaced K4's pickPermissionOption (always the most permissive option) with a policy.
test('selectPermissionOption: Hermes default policy allow picks allow_once; nothing on the allow side → null', () => {
  const opts = [{ optionId: 'r', kind: 'reject_once' }, { optionId: 'a', kind: 'allow_once' }, { optionId: 'aa', kind: 'allow_always' }]
  assert.equal(selectPermissionOption(opts, 'allow').optionId, 'a')
  assert.equal(selectPermissionOption([{ optionId: 'a', kind: 'allow_once' }], 'allow').optionId, 'a')
  assert.equal(selectPermissionOption([{ optionId: 'r', kind: 'reject_once' }], 'allow'), null)
  assert.equal(selectPermissionOption([], 'allow'), null)
})

test('inputToText: string, content blocks and objects', () => {
  assert.equal(inputToText('hi'), 'hi')
  assert.equal(inputToText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(inputToText({ content: [{ type: 'text', text: 'x' }] }), 'x')
  assert.equal(inputToText(null), '')
})

test('runtime: serial queue, one terminal event per run, messages readable back, is_running while working', async () => {
  const dir = tempDir()
  const adapter = makeFakeAdapter()
  const pluginEvents = []
  const runtime = createSessionRuntime({
    dataDir: dir,
    adapter,
    log: { info() {}, warn() {}, error() {} },
    emitPluginEvent: (type, data) => pluginEvents.push({ type, data }),
  })
  try {
    const s = runtime.createSession({ title: 'queue test' })
    const first = runtime.run(s.id, 'first prompt')
    assert.equal(first.status, 'accepted')
    await waitFor(() => runtime.isRunning(s.id), { label: 'first run started' })

    const second = runtime.run(s.id, 'second prompt')
    assert.equal(second.status, 'queued', 'a second run while busy must be queued, never run in parallel')
    assert.ok(second.queue_id)

    assert.equal(runtime.getSession(s.id).is_running, true, 'get() must expose is_running for the liveness probe')
    assert.equal(runtime.getSession(s.id).queue_length, 1)

    adapter.release()
    await waitFor(() => pluginEvents.filter(e => e.type === 'chat.run.completed' && e.data.run_id === first.run_id).length === 1, { label: 'first run completed' })
    await waitFor(() => adapter.prompts.length === 2, { label: 'second run picked up' })
    adapter.release()
    await waitFor(() => pluginEvents.filter(e => e.type === 'chat.run.completed' && e.data.run_id === second.run_id).length === 1, { label: 'second run completed' })

    // terminal exactly once even though two runs finished
    const completed = pluginEvents.filter(e => e.type === 'chat.run.completed')
    assert.equal(completed.length, 2)
    assert.equal(new Set(completed.map(e => e.data.run_id)).size, 2, 'each run id produces exactly one terminal event')
    assert.equal(runtime.isRunning(s.id), false)

    const page = runtime.messages(s.id, { limit: 50 })
    assert.equal(page.total, 4, 'two user + two assistant messages')
    assert.equal(page.messages[0].role, 'user')
    assert.equal(page.messages[0].content, 'first prompt')
    assert.equal(page.messages[1].role, 'assistant')
    assert.match(page.messages[1].content, /done/)
    assert.equal(page.messages[1].finish_reason, 'stop')
    assert.equal(page.hasMore, false)

    const rows = runtime.db.prepare('SELECT status, usage FROM runs ORDER BY created_at ASC').all()
    assert.deepEqual(rows.map(r => r.status), [RUN_STATUS.completed, RUN_STATUS.completed])
    assert.ok(rows[0].usage, 'usage is persisted from the prompt result')
  } finally {
    runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime: connect() sends `resumed` with isWorking first — the liveness probe depends on it', async () => {
  const dir = tempDir()
  const adapter = makeFakeAdapter()
  const runtime = createSessionRuntime({ dataDir: dir, adapter, log: { info() {}, warn() {}, error() {} } })
  try {
    const s = runtime.createSession({ title: 'connect test' })
    const seen = []
    const handle = runtime.connect(s.id, evt => seen.push(evt))
    assert.equal(seen[0].event, 'resumed', 'first frame must be resumed')
    assert.equal(seen[0].isWorking, false)
    assert.equal(seen[0].session_id, s.id)
    runtime.run(s.id, 'go')
    await waitFor(() => seen.some(e => e.event === 'run.started'), { label: 'run.started' })
    const midRun = []
    const second = runtime.connect(s.id, evt => midRun.push(evt))
    assert.equal(midRun[0].event, 'resumed')
    assert.equal(midRun[0].isWorking, true, 'a mid-run connect must report isWorking true')
    second.close()
    adapter.release()
    await waitFor(() => seen.some(e => e.event === 'run.completed'), { label: 'run.completed' })
    handle.close()
  } finally {
    runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime: stop() marks the active run stopped and emits no completed event', async () => {
  const dir = tempDir()
  const adapter = makeFakeAdapter()
  const pluginEvents = []
  const runtime = createSessionRuntime({ dataDir: dir, adapter, log: { info() {}, warn() {}, error() {} }, emitPluginEvent: (t, d) => pluginEvents.push({ type: t, data: d }) })
  try {
    const s = runtime.createSession({ title: 'stop test' })
    const run1 = runtime.run(s.id, 'long task')
    await waitFor(() => runtime.isRunning(s.id))
    await runtime.stop(s.id)
    adapter.release()
    await waitFor(() => pluginEvents.some(e => e.type === 'chat.run.stopped' && e.data.run_id === run1.run_id), { label: 'run.stopped' })
    assert.equal(pluginEvents.filter(e => e.type === 'chat.run.completed').length, 0, 'a stopped run must not also complete')
  } finally {
    runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mcp bridge: per-session token decides the identity the tool sees; bad tokens are refused', async () => {
  const identities = []
  const bridge = createMcpBridge({
    tools: new Map([
      ['whoami', { name: 'whoami', description: 'who am i', inputSchema: { type: 'object', properties: {} }, execute: async (_input, run) => { identities.push(run.identity); return { ok: true, content: `session=${run.identity.sessionId}` } } }],
      ['boom', { name: 'boom', description: 'fails', execute: async () => ({ ok: false, error: 'nope' }) }],
    ]),
    makeRun: identity => ({ identity }),
    log: { info() {}, warn() {}, error() {} },
  })
  const { port } = await bridge.listen(0)
  const tokenA = bridge.issueToken({ sessionId: 'sess-A', userId: 1, profile: 'default' })
  const tokenB = bridge.issueToken({ sessionId: 'sess-B', userId: 1, profile: 'default' })
  const post = async (token, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, body: res.status === 202 ? null : await res.json() }
  }
  try {
    const init = await post(tokenA, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    assert.equal(init.status, 200)
    assert.ok(init.body.result.serverInfo.name)

    const discover = await post(tokenA, { jsonrpc: '2.0', id: 2, method: 'server/discover', params: {} })
    assert.equal(discover.status, 200, 'Hermes sends server/discover before initialize; it must answer')

    const list = await post(tokenA, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })
    assert.deepEqual(list.body.result.tools.map(t => t.name).sort(), ['boom', 'whoami'])

    const callA = await post(tokenA, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'whoami', arguments: {} } })
    const callB = await post(tokenB, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'whoami', arguments: {} } })
    assert.match(callA.body.result.content[0].text, /sess-A/)
    assert.match(callB.body.result.content[0].text, /sess-B/)
    assert.deepEqual(identities.map(i => i.sessionId), ['sess-A', 'sess-B'], 'the token decides the identity, not the payload')

    const failed = await post(tokenA, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'boom', arguments: {} } })
    assert.equal(failed.body.result.isError, true, 'ok:false must surface as isError')

    const bad = await post('not-a-token', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'whoami', arguments: {} } })
    assert.equal(bad.body.error.code, -32001, 'an unknown token cannot call tools')

    const notification = await post(tokenA, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
    assert.equal(notification.status, 202, 'notifications get 202 with no body')

    bridge.revokeSession('sess-A')
    const afterRevoke = await post(tokenA, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'whoami', arguments: {} } })
    assert.equal(afterRevoke.body.error.code, -32001, 'a revoked session token stops working')
  } finally {
    await bridge.close()
  }
})

test('mcp bridge: call log records at/token(truncated)/sessionId/profile/tool/ok/ms, never the full token', async () => {
  const dir = tempDir()
  const callLog = join(dir, 'calls.jsonl')
  const bridge = createMcpBridge({
    tools: new Map([['whoami', { name: 'whoami', execute: async (_input, run) => ({ ok: true, content: String(run.identity.sessionId) }) }]]),
    makeRun: identity => ({ identity }),
    log: { info() {}, warn() {}, error() {} },
    callLog,
  })
  const { port } = await bridge.listen(0)
  const tokenA = bridge.issueToken({ sessionId: 'sess-A', userId: 1, profile: 'default' })
  const tokenB = bridge.issueToken({ sessionId: 'sess-B', userId: 1, profile: 'p2' })
  const call = token => fetch(`http://127.0.0.1:${port}/mcp/${token}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }),
  }).then(r => r.json())
  try {
    await call(tokenA)
    await call(tokenB)
    const raw = readFileSync(callLog, 'utf8')
    assert.ok(!raw.includes(tokenA) && !raw.includes(tokenB), 'the full token never reaches the log')
    const rows = raw.trim().split('\n').map(l => JSON.parse(l))
    assert.deepEqual(rows.map(r => [r.sessionId, r.profile, r.tool, r.ok]), [['sess-A', 'default', 'whoami', true], ['sess-B', 'p2', 'whoami', true]])
    assert.equal(rows[0].token, `${tokenA.slice(0, 10)}…`)
    for (const r of rows) {
      assert.ok(!Number.isNaN(Date.parse(r.at)))
      assert.equal(typeof r.ms, 'number')
    }
  } finally {
    await bridge.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
