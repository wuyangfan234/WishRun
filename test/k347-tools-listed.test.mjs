// @tier integration @area engine server
// #347 The tool-list self-check waits for the event instead of polling: listed before or after the wait began, timed
// out, or the session removed meanwhile. Nothing (wait, timer) is left behind, and a run without tools never starts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createStreamJsonAdapter } from '../src/harness/stream-json/adapter.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const REPO = fileURLToPath(new URL('..', import.meta.url))
const MOCK = fileURLToPath(new URL('./fixtures/stream-json-mock.mjs', import.meta.url))
const NEVER_MS = 600_000 // a wait that only an event may end: reaching it would hang the test, not pass it
const timers = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length

async function openBridge(t) {
  const bridge = createMcpBridge({ tools: new Map([['whoami', { name: 'whoami', execute: async () => ({ ok: true }) }]]), makeRun: identity => ({ identity }), log: quiet })
  await bridge.listen(0, '127.0.0.1')
  t.after(() => bridge.close())
  const urls = new Map()
  const urlFor = sid => {
    if (!urls.has(sid)) urls.set(sid, bridge.urlFor(bridge.issueToken({ sessionId: sid })))
    return urls.get(sid)
  }
  const list = async sid => {
    const res = await fetch(urlFor(sid), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
    return (await res.json()).result.tools.map(tool => tool.name)
  }
  return { bridge, urlFor, list, servers: sid => [{ type: 'http', name: 'infinite-code', url: urlFor(sid) }] }
}
const wire = bridge => ({ sessionId, since, waitMs, signal }) => bridge.whenToolsListed(sessionId, since, waitMs, { signal })

// ── the bridge ─────────────────────────────────────────────────────────────────────────────────────────────────
test('#347 桥：先列后等立即为真；先等后列由应答唤醒；更早的列表不算数', async t => {
  const { bridge, urlFor, list } = await openBridge(t)
  urlFor('s')
  urlFor('other')
  assert.deepEqual(await list('s'), ['whoami'])
  assert.equal(await bridge.whenToolsListed('s', 0, NEVER_MS), true)
  assert.equal(bridge.pendingListWaits, 0, 'listed before the wait: nothing registered')

  const future = Date.now() + 3_600_000
  const later = bridge.whenToolsListed('s', future, NEVER_MS)
  await list('s')
  assert.equal(bridge.pendingListWaits, 1, 'a listing older than `since` wakes nobody')
  bridge.revokeSession('s')
  await assert.rejects(later, { revoked: true })

  const waits = [bridge.whenToolsListed('other', 0, NEVER_MS), bridge.whenToolsListed('other', Date.now(), NEVER_MS)]
  assert.equal(bridge.pendingListWaits, 2)
  await list('other')
  assert.deepEqual(await Promise.all(waits), [true, true])
  assert.equal(bridge.pendingListWaits, 0)
})

test('#347 桥：超时与中止得到 false，撤销、无令牌与关闭立即拒绝，等待者和定时器都不残留', async t => {
  const { bridge, urlFor } = await openBridge(t)
  for (const sid of ['s', 'gone', 'closing']) urlFor(sid)
  const before = timers()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timedOut = bridge.whenToolsListed('s', 0, 10_000)
  t.mock.timers.tick(9_999)
  assert.equal(bridge.pendingListWaits, 1)
  t.mock.timers.tick(1)
  assert.equal(await timedOut, false)
  t.mock.timers.reset()

  assert.equal(await bridge.whenToolsListed('s'), false, 'without waitMs it only answers what is known')
  const abort = new AbortController()
  const aborted = bridge.whenToolsListed('s', 0, NEVER_MS, { signal: abort.signal })
  abort.abort()
  assert.equal(await aborted, false)
  assert.equal(await bridge.whenToolsListed('s', 0, NEVER_MS, { signal: abort.signal }), false)

  const removed = bridge.whenToolsListed('gone', 0, NEVER_MS)
  const kept = bridge.whenToolsListed('closing', 0, NEVER_MS)
  assert.equal(timers(), before + 2)
  bridge.revokeSession('gone')
  await assert.rejects(removed, { revoked: true })
  await assert.rejects(bridge.whenToolsListed('gone', 0, NEVER_MS), { revoked: true }, 'removed before the wait began')
  assert.equal(bridge.pendingListWaits, 1, 'other sessions keep waiting')
  await bridge.close()
  await assert.rejects(kept, { revoked: true })
  assert.equal(bridge.pendingListWaits, 0)
  assert.equal(timers(), before)
})

// ── the ACP adapter ────────────────────────────────────────────────────────────────────────────────────────────
function acp(bridge, { mcpListedMs = NEVER_MS, onOpen = () => {} } = {}) {
  const calls = [], checks = []
  let clients = 0
  const adapter = createAcpAdapter({
    log: quiet,
    manifest: { id: 'k347-acp', launch: { command: 'fake' }, _meta: { 'infinite-code': { engine: 'k347', mcp: { transport: 'http' }, permission: 'allow', timeouts: { mcpListedMs } } } },
    mcpListed: o => { checks.push(o); return wire(bridge)(o) },
    clientFactory: () => {
      const pid = 100 + ++clients
      let seq = 0
      return {
        pid, running: true,
        async start() {},
        async initialize() { return { agentInfo: { name: 'fake', version: '1' }, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } } } },
        async request(method, params) {
          calls.push([method, params?.sessionId || ''])
          if (method !== 'session/new') return method === 'session/prompt' ? { stopReason: 'end_turn' } : {}
          const sessionId = `acp-${clients}-${++seq}`
          onOpen(sessionId)
          return { sessionId }
        },
        notify(method, params) { calls.push([method, params?.sessionId || '']) },
        async dispose() { this.running = false },
      }
    },
  })
  return { adapter, calls, checks, clients: () => clients }
}
const waiting = bridge => waitUntil(() => bridge.pendingListWaits === 1, { label: 'the self-check to wait' })

test('#347 ACP：等待期间引擎列出工具即开跑，整个过程只查询一次', async t => {
  const { bridge, list, servers } = await openBridge(t)
  const { adapter, checks, clients } = acp(bridge)
  const opening = adapter.createSession({ sessionId: 's', cwd: REPO, mcpServers: servers('s') })
  await waiting(bridge)
  await list('s')
  assert.equal((await opening).sessionId, 'acp-1-1')
  assert.deepEqual([checks.length, clients(), bridge.pendingListWaits], [1, 1, 0])
  await adapter.dispose()
})

test('#347 ACP：始终没列工具则重开一次后拒绝，不发提问，也不留等待者', async t => {
  const { bridge, servers } = await openBridge(t)
  const { adapter, calls, checks, clients } = acp(bridge, { mcpListedMs: 20 })
  await assert.rejects(adapter.createSession({ sessionId: 's', cwd: REPO, mcpServers: servers('s') }), { code: 'HARNESS_MCP_NOT_LISTED' })
  assert.deepEqual([checks.length, clients(), bridge.pendingListWaits], [2, 2, 0], 'one wait per opened session')
  assert.equal(adapter.health().state, 'error')
  assert.equal(calls.some(([method]) => method === 'session/prompt'), false)
  await adapter.dispose()
})

test('#347 ACP：等待中会话被移除，立即关闭该会话并拒绝，不重启共享进程，不影响引擎健康', async t => {
  const { bridge, servers } = await openBridge(t)
  const { adapter, calls, clients } = acp(bridge)
  const opening = adapter.createSession({ sessionId: 's', cwd: REPO, mcpServers: servers('s') })
  await waiting(bridge)
  bridge.revokeSession('s')
  await assert.rejects(opening, { revoked: true })
  assert.deepEqual(calls.filter(([, id]) => id === 'acp-1-1').map(([method]) => method), ['session/cancel', 'session/close'])
  assert.deepEqual([clients(), adapter.health().state, bridge.pendingListWaits], [1, 'available', 0])
  assert.equal(adapter.hasSession('s'), false)
  await adapter.dispose()
})

test('#347 ACP：等待中适配器关停，立即拒绝，不再拉起进程', async t => {
  const { bridge, servers } = await openBridge(t)
  const { adapter, clients } = acp(bridge)
  const opening = assert.rejects(adapter.createSession({ sessionId: 's', cwd: REPO, mcpServers: servers('s') }), /adapter disposed/)
  await waiting(bridge)
  await adapter.dispose()
  await opening
  assert.deepEqual([clients(), bridge.pendingListWaits], [1, 0])
})

test('#347 全链路：运行时移除正在开跑的会话，等待随之结束，另一会话照常运行', async t => {
  const { bridge, urlFor, list } = await openBridge(t)
  const { root, defer } = tempDir(t, 'ic-k347-runtime-')
  const { adapter, calls, clients } = acp(bridge)
  const runtime = createSessionRuntime({ dataDir: root, adapter, log: quiet, mcpUrlFor: urlFor, onSessionRemoved: sid => bridge.revokeSession(sid) })
  defer(async () => { await adapter.dispose(); runtime.close() })
  const doomed = runtime.createSession({ title: 'doomed', cwd: root }).id
  runtime.run(doomed, 'hello')
  await waiting(bridge)
  await runtime.remove(doomed)
  await waitUntil(() => calls.some(([method, id]) => method === 'session/close' && id === 'acp-1-1'), { label: 'the half-opened session to be closed' })
  assert.equal(bridge.pendingListWaits, 0)

  const next = runtime.createSession({ title: 'next', cwd: root }).id
  const run = runtime.run(next, 'hi', { wait: true })
  await waiting(bridge)
  await list(next)
  await run
  assert.equal(clients(), 1, 'the shared process was not restarted')
  assert.deepEqual(calls.filter(([method]) => method === 'session/prompt'), [['session/prompt', 'acp-1-2']], 'only the live session was prompted')
})

// ── the stream-json adapter ────────────────────────────────────────────────────────────────────────────────────
function streamJson(bridge, scenario, mcpListedMs = NEVER_MS) {
  return createStreamJsonAdapter({
    log: quiet, mcpListed: wire(bridge),
    manifest: {
      id: 'k347-stream', name: 'mock', version: '1.0.0', description: 'test simulator', license_url: 'https://example.com/l',
      launch: { command: process.execPath, args: [MOCK, '--scenario', scenario, '{{prompt}}'] },
      _meta: { 'infinite-code': {
        engine: 'mock', vendor: 'test', protocol: 'stream-json', modes: ['global'], mcp: { transport: 'http', verifyListed: true }, permission: 'allow', timeouts: { mcpListedMs, exitGraceMs: 300 },
        capabilities: { loadSession: false, resumeSession: false, usage: true, http_mcp: true, interject: false, checkpoint: 'restart', compaction: false },
        streamJson: { dialect: 'claude', prompt: 'arg', versionArgs: [MOCK, '--version'], mcpArgs: ['--mcp-config', '{{mcpConfigJson}}'] },
      } },
    },
  })
}

test('#347 stream-json：超时与会话移除都会结束进程并拒绝；移除不算引擎故障', async t => {
  const { bridge, servers } = await openBridge(t)
  const late = streamJson(bridge, 'slow', 20)
  await late.createSession({ sessionId: 'late', cwd: REPO, mcpServers: servers('late') })
  await assert.rejects(late.prompt('late', 'x'), { code: 'HARNESS_MCP_NOT_LISTED' })
  assert.deepEqual([late.health().state, bridge.pendingListWaits], ['error', 0])
  await late.dispose()

  const removed = streamJson(bridge, 'slow')
  await removed.createSession({ sessionId: 'gone', cwd: REPO, mcpServers: servers('gone') })
  const health = removed.health().state
  const turn = assert.rejects(removed.prompt('gone', 'x'), { code: 'HARNESS_MCP_NOT_LISTED' })
  await waiting(bridge)
  bridge.revokeSession('gone')
  await turn
  assert.deepEqual([removed.health().state, bridge.pendingListWaits], [health, 0])
  await removed.dispose()
})

test('#347 stream-json：列出工具后回合继续；回合先结束时等待一并撤下', async t => {
  const { bridge, list, servers } = await openBridge(t)
  const adapter = streamJson(bridge, 'slow')
  await adapter.createSession({ sessionId: 's', cwd: REPO, mcpServers: servers('s') })
  const turn = adapter.prompt('s', 'x')
  await waiting(bridge)
  await list('s')
  await waitUntil(() => bridge.pendingListWaits === 0, { label: 'the wait to end' })
  await adapter.cancel('s')
  assert.equal((await turn).stopReason, 'cancelled', 'the turn was still running, not refused')
  await adapter.dispose()

  const quick = streamJson(bridge, 'echo')
  await quick.createSession({ sessionId: 'q', cwd: REPO, mcpServers: servers('q') })
  assert.equal((await quick.prompt('q', 'x')).stopReason, 'end_turn')
  assert.equal(bridge.pendingListWaits, 0)
  await quick.dispose()
})
