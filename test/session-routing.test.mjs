// @tier integration @area runtime engine
// K6-3: per-session routing across multiple lazy-start adapters, HARNESS_NOT_INSTALLED on unregistered engines,
// and defaultAgent propagation across createSessionRuntime and createAgentProvider.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import {
  createSessionRuntime,
  CONNECT_EVENTS,
  PLUGIN_EVENTS,
  TERMINAL_CONNECT_EVENTS,
  TERMINAL_PLUGIN_EVENTS,
} from '../src/session-runtime.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createAgentProvider, createHarnessAdapters, createHarnessRegistry } from '../src/harness/registry.mjs'
import { HERMES_ACP_MANIFEST } from '../src/adapters/hermes-acp.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import { waitUntil } from './helpers/deterministic.mjs'

const tempDir = () => makeTempRoot('ic-k63-')
const silentLog = () => {
  const lines = []
  const rec = level => (message, data) => lines.push({ level, message, data })
  return { lines, info: rec('info'), warn: rec('warn'), error: rec('error') }
}
const waitFor = (fn, options) => waitUntil(fn, { timeoutMs: 5000, ...options })

// run(wait) settles in the terminal commit. Flush the pump and any delayed duplicate
// in the original observation window before counting both streams.
async function missingEngineRun(t, rt, id, input) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const out = await rt.run(id, input, { wait: true })
  await nextTurn()
  t.mock.timers.tick(40)
  await nextTurn()
  assert.equal(rt.getSession(id).is_running, false)
  return out
}

/** Lazy fake adapter: records starts, sessions, prompts, cancels, and lets the test control turn completion. */
function makeLazyFakeAdapter(id, { version = '1.0.0', models = [] } = {}) {
  const listeners = new Set()
  const held = new Map() // sessionId -> { resolve, reject }
  let started = false
  return {
    id,
    models,
    starts: 0,
    detects: 0,
    created: [],
    prompts: [],
    cancels: [],
    get agentInfo() { return started ? { name: id, version } : null },
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(sessionId, event) { for (const fn of listeners) fn({ ...event, sessionId }) },
    async start() { if (!started) { started = true; this.starts++ } return this.agentInfo },
    async detect() { this.detects++; await this.start(); return { installed: true, version } },
    async createSession({ sessionId, cwd, mcpServers }) {
      await this.start()
      this.created.push({ sessionId, cwd, mcpServers })
      return { sessionId, models }
    },
    prompt(sessionId, text) {
      this.prompts.push({ sessionId, text })
      this.emit(sessionId, { type: 'text.delta', text: `[${id}] ${text}` })
      return new Promise((resolve, reject) => {
        held.set(sessionId, { resolve, reject })
      })
    },
    complete(sessionId, usage = { inputTokens: 4, outputTokens: 2 }) {
      const h = held.get(sessionId)
      if (!h) throw new Error(`${id}: no held prompt for ${sessionId}`)
      held.delete(sessionId)
      this.emit(sessionId, { type: 'text.delta', text: ' (done)' })
      h.resolve({ stopReason: 'end_turn', usage })
    },
    async cancel(sessionId) {
      this.cancels.push(sessionId)
      const h = held.get(sessionId)
      if (h) {
        held.delete(sessionId)
        h.resolve({ stopReason: 'cancelled', usage: null })
      }
    },
    async dispose() {},
  }
}

test('K6-3 routing: two adapters, two concurrent sessions → routed separately, events never cross, one terminal each, stop cancels the right adapter', async () => {
  const dir = tempDir()
  const aHermes = makeLazyFakeAdapter('hermes-acp')
  const aCodex = makeLazyFakeAdapter('codex-acp')
  const pluginEvents = []
  const rt = createSessionRuntime({
    dataDir: dir,
    adapters: new Map([['hermes', aHermes], ['codex', aCodex]]),
    log: silentLog(),
    emitPluginEvent: (type, data) => pluginEvents.push({ type, ...data }),
  })
  try {
    assert.equal(aHermes.starts, 0, 'lazy: hermes not started on runtime creation')
    assert.equal(aCodex.starts, 0, 'lazy: codex not started on runtime creation')

    const s1 = rt.createSession({ title: 'hermes sess', agent: 'hermes' })
    const s2 = rt.createSession({ title: 'codex sess', agent: 'codex' })
    const c1 = []
    const c2 = []
    rt.connect(s1.id, e => c1.push(e))
    rt.connect(s2.id, e => c2.push(e))

    const r1 = rt.run(s1.id, 'task-H')
    const r2 = rt.run(s2.id, 'task-C')
    await waitFor(() => aHermes.prompts.length === 1 && aCodex.prompts.length === 1, { label: 'both adapters running' })

    assert.equal(aHermes.starts, 1)
    assert.equal(aCodex.starts, 1)
    assert.deepEqual(aHermes.prompts, [{ sessionId: s1.id, text: 'task-H' }])
    assert.deepEqual(aCodex.prompts, [{ sessionId: s2.id, text: 'task-C' }])

    // Emit an unrelated event on aHermes with s2.id — s2 is only subscribed to aCodex, so s2 must NOT see it!
    aHermes.emit(s2.id, { type: 'text.delta', text: 'LEAKED-FROM-HERMES' })
    aCodex.emit(s1.id, { type: 'text.delta', text: 'LEAKED-FROM-CODEX' })

    // Complete s1 on hermes, stop s2 on codex
    aHermes.complete(s1.id)
    await rt.stop(s2.id)

    await waitFor(() =>
      pluginEvents.some(e => e.run_id === r1.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)) &&
      pluginEvents.some(e => e.run_id === r2.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)),
    { label: 'both runs terminal' })

    // Terminal events: exactly one per run on both connect stream and plugin bus
    assert.deepEqual(
      c1.filter(e => e.run_id === r1.run_id && TERMINAL_CONNECT_EVENTS.includes(e.event)).map(e => e.event),
      [CONNECT_EVENTS.completed],
    )
    assert.deepEqual(
      c2.filter(e => e.run_id === r2.run_id && TERMINAL_CONNECT_EVENTS.includes(e.event)).map(e => e.event),
      [CONNECT_EVENTS.stopped],
    )
    assert.deepEqual(
      pluginEvents.filter(e => e.run_id === r1.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)).map(e => e.type),
      [PLUGIN_EVENTS.completed],
    )
    assert.deepEqual(
      pluginEvents.filter(e => e.run_id === r2.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)).map(e => e.type),
      [PLUGIN_EVENTS.stopped],
    )

    // No cross-talk in text deltas
    const text1 = c1.filter(e => e.event === 'message.delta').map(e => e.text).join('')
    const text2 = c2.filter(e => e.event === 'message.delta').map(e => e.text).join('')
    assert.equal(text1, '[hermes-acp] task-H (done)')
    assert.equal(text2, '[codex-acp] task-C')
    assert.ok(!text1.includes('LEAKED') && !text2.includes('LEAKED'))

    // stop(s2) cancelled codex only, never hermes
    assert.deepEqual(aCodex.cancels, [s2.id])
    assert.deepEqual(aHermes.cancels, [])
  } finally {
    rt.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('K6-3 routing: unregistered engine fails with HARNESS_NOT_INSTALLED and emits run.failed exactly once', async t => {
  const dir = tempDir()
  const aHermes = makeLazyFakeAdapter('hermes-acp')
  const pluginEvents = []
  const rt = createSessionRuntime({
    dataDir: dir,
    adapters: new Map([['hermes', aHermes]]),
    log: silentLog(),
    emitPluginEvent: (type, data) => pluginEvents.push({ type, ...data }),
  })
  try {
    const s = rt.createSession({ title: 'missing engine', agent: 'claude-code' })
    assert.equal(s.agent, 'claude-code')
    const frames = []
    rt.connect(s.id, e => frames.push(e))

    const out = await missingEngineRun(t, rt, s.id, 'hello')
    assert.equal(out.status, 'failed')
    assert.match(out.error, /HARNESS_NOT_INSTALLED/)

    const connectTerminals = frames.filter(e => e.run_id === out.run_id && TERMINAL_CONNECT_EVENTS.includes(e.event))
    const pluginTerminals = pluginEvents.filter(e => e.run_id === out.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
    assert.deepEqual(connectTerminals.map(e => e.event), [CONNECT_EVENTS.failed])
    assert.match(connectTerminals[0].error, /HARNESS_NOT_INSTALLED/)
    assert.deepEqual(pluginTerminals.map(e => e.type), [PLUGIN_EVENTS.failed])
    assert.match(pluginTerminals[0].error, /HARNESS_NOT_INSTALLED/)
    assert.equal(aHermes.starts, 0, 'unrelated adapter was never started')
    assert.equal(aHermes.prompts.length, 0)
  } finally {
    rt.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('K6-3 routing: omitting agent uses defaultAgent through host.sessions.create and ctx; adapters stay lazy until used or detect()ed', async () => {
  const dir = tempDir()
  const regDir = tempDir()
  try {
    const codexManifest = {
      id: 'codex-acp',
      name: 'Codex',
      version: '2.13.0',
      description: 'Codex ACP',
      license: 'Apache-2.0',
      license_url: 'https://github.com/agentclientprotocol/codex-acp/blob/main/LICENSE',
      distribution: { npx: { package: '@agentclientprotocol/codex-acp@2.13.0' } },
      _meta: {
        'infinite-code': {
          engine: 'codex',
          vendor: 'openai',
          protocol: 'acp',
          acpProtocolVersion: 1,
          modes: ['global'],
          mcp: { transport: 'http', ignoreAdvertisedCapability: false },
          permission: 'allow',
          capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: true },
        },
      },
    }
    mkdirSync(join(regDir, 'hermes-acp'), { recursive: true })
    writeFileSync(join(regDir, 'hermes-acp', 'harness.json'), JSON.stringify(HERMES_ACP_MANIFEST))
    mkdirSync(join(regDir, 'codex-acp'), { recursive: true })
    writeFileSync(join(regDir, 'codex-acp', 'harness.json'), JSON.stringify(codexManifest))

    const harnesses = createHarnessRegistry({ dir: regDir, log: silentLog() })
    const createdAdapters = {}
    const adapters = createHarnessAdapters({
      registry: harnesses,
      build: m => {
        const a = makeLazyFakeAdapter(m.id, {
          version: m.version,
          models: [{ id: `${m.id}-model`, provider: m._meta['infinite-code'].vendor }],
        })
        createdAdapters[m.id] = a
        return a
      },
    })
    assert.deepEqual([...adapters.keys()].sort(), ['codex', 'hermes'])

    // Default engine set to codex (mirrors INFINITE_CODE_HARNESS=codex-acp)
    const rt = createSessionRuntime({
      dataDir: dir,
      log: silentLog(),
      adapters,
      defaultAgent: 'codex',
    })
    const provider = createAgentProvider({
      registry: harnesses,
      adapters: [...adapters.values()],
      failed: adapters.failed,
      log: silentLog(),
    })

    // Startup is completely lazy: neither adapter started or detected
    assert.equal(createdAdapters['hermes-acp'].starts, 0)
    assert.equal(createdAdapters['codex-acp'].starts, 0)
    assert.equal(createdAdapters['hermes-acp'].detects, 0)
    assert.equal(createdAdapters['codex-acp'].detects, 0)

    // Omitting `agent` in createSession must use defaultAgent ('codex'), NOT hard-coded 'hermes'
    const session = rt.createSession({ title: 'default agent test' })
    assert.equal(session.agent, 'codex')

    const runPromise = rt.run(session.id, 'ping default', { wait: true })
    await waitFor(() => createdAdapters['codex-acp'].prompts.length === 1, { label: 'codex received default prompt' })
    assert.equal(createdAdapters['hermes-acp'].starts, 0, 'hermes still untouched while codex runs')
    createdAdapters['codex-acp'].complete(session.id)
    const done = await runPromise
    assert.equal(done.status, 'completed')

    // provider.list probes every registered adapter via its own detect()
    const agents = await provider.list()
    assert.deepEqual(
      agents.map(a => [a.id, a.status.installed, a.status.version]),
      [['codex', true, '2.13.0'], ['hermes', true, '1.0.0']],
    )
    assert.equal(createdAdapters['codex-acp'].detects, 1)
    assert.equal(createdAdapters['hermes-acp'].detects, 1)

    rt.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(regDir, { recursive: true, force: true })
  }
})

test('K6-3 routing: createHarnessAdapters isolates build errors (e.g. distribution.binary-only manifest) so kernel starts and missing engine fails with HARNESS_NOT_INSTALLED once', async t => {
  const dir = tempDir()
  const regDir = tempDir()
  try {
    // Valid per validateHarnessManifest (distribution.binary), but createAcpAdapter's resolveAcpManifest throws
    // HARNESS_MANIFEST_INVALID: launch.command is required.
    const binaryOnlyCodex = {
      id: 'codex-acp',
      name: 'Codex Binary',
      version: '2.13.0',
      description: 'Codex ACP via binary archive only',
      license: 'Apache-2.0',
      license_url: 'https://github.com/agentclientprotocol/codex-acp/blob/main/LICENSE',
      distribution: {
        binary: {
          'darwin-arm64': {
            archive: 'https://example.com/codex-acp-2.13.0-darwin-arm64.tar.gz',
            cmd: 'codex-acp',
          },
        },
      },
      _meta: {
        'infinite-code': {
          engine: 'codex',
          vendor: 'openai',
          protocol: 'acp',
          acpProtocolVersion: 1,
          modes: ['global'],
          mcp: { transport: 'http', ignoreAdvertisedCapability: false },
          permission: 'allow',
          capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: true },
        },
      },
    }
    mkdirSync(join(regDir, 'hermes-acp'), { recursive: true })
    writeFileSync(join(regDir, 'hermes-acp', 'harness.json'), JSON.stringify(HERMES_ACP_MANIFEST))
    mkdirSync(join(regDir, 'codex-acp'), { recursive: true })
    writeFileSync(join(regDir, 'codex-acp', 'harness.json'), JSON.stringify(binaryOnlyCodex))

    const log = silentLog()
    const harnesses = createHarnessRegistry({ dir: regDir, log })
    assert.deepEqual(harnesses.skipped(), [], 'both manifests pass registry validation')
    assert.deepEqual(harnesses.list().map(m => m.id), ['codex-acp', 'hermes-acp'])

    const fakeHermes = makeLazyFakeAdapter('hermes-acp', { version: '1.0.0' })
    const adapters = createHarnessAdapters({
      registry: harnesses,
      log,
      build: m => (m.id === 'hermes-acp' ? fakeHermes : createAcpAdapter({ manifest: m, log })),
    })

    assert.ok(adapters instanceof Map, 'still returns a Map')
    assert.deepEqual([...adapters.keys()], ['hermes'], 'only hermes survived adapter construction')
    assert.equal(adapters.failed.length, 1)
    assert.equal(adapters.failed[0].id, 'codex-acp')
    assert.equal(adapters.failed[0].engine, 'codex')
    assert.match(adapters.failed[0].error, /launch\.command is required/)
    assert.ok(log.lines.some(l => l.level === 'warn' && /failed to build adapter/.test(l.message)))

    const pluginEvents = []
    const rt = createSessionRuntime({
      dataDir: dir,
      log,
      adapters,
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => pluginEvents.push({ type, data }),
    })
    const provider = createAgentProvider({
      registry: harnesses,
      adapters: [...adapters.values()],
      failed: adapters.failed,
      log,
    })

    // Observable in provider.list(): codex is listed as not installed and its build failure appears in skipped
    const agents = await provider.list()
    assert.deepEqual(
      agents.map(a => [a.id, a.status.installed]),
      [['codex', false], ['hermes', true]],
    )
    const skipped = provider.skipped()
    assert.equal(skipped.length, 1)
    assert.equal(skipped[0].id, 'codex-acp')
    assert.equal(skipped[0].field, 'adapter')
    assert.match(skipped[0].error, /launch\.command is required/)

    // Running a codex session fails with HARNESS_NOT_INSTALLED and emits run.failed exactly once
    const { id } = rt.createSession({ title: 'binary codex', agent: 'codex' })
    const frames = []
    const handle = rt.connect(id, e => frames.push(e))
    const out = await missingEngineRun(t, rt, id, 'hello codex')
    assert.equal(out.status, 'failed')
    assert.match(out.error, /HARNESS_NOT_INSTALLED/)

    const connectTerminals = frames.filter(e => e.run_id === out.run_id && TERMINAL_CONNECT_EVENTS.includes(e.event))
    const pluginTerminals = pluginEvents.filter(e => e.data?.run_id === out.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
    assert.deepEqual(connectTerminals.map(e => e.event), [CONNECT_EVENTS.failed])
    assert.match(connectTerminals[0].error, /HARNESS_NOT_INSTALLED/)
    assert.deepEqual(pluginTerminals.map(e => e.type), [PLUGIN_EVENTS.failed])
    assert.match(pluginTerminals[0].data.error, /HARNESS_NOT_INSTALLED/)
    assert.equal(fakeHermes.prompts.length, 0)

    handle.close()
    rt.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(regDir, { recursive: true, force: true })
  }
})
