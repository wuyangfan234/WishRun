// @tier integration @area engine
// Regression & integration tests for #199:
// dsh-acp catalog-to-live-connection consistency detection, safe idle reconnect/resume,
// in-flight turn protection, -32602/ModelRejected self-heal & rollback, and conservative resume recovery.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import {
  detectDshCatalogMismatch,
  isRecoverableModelRejection,
  pickDshFallbackModel,
} from '../src/harness/acp/model-options.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { detectSpecFor } from '../src/harness/detect-specs.mjs'
import { probeHarnessCatalog } from '../src/harness/model-discovery.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { applyModelConfig, createSessionRuntime } from '../src/session-runtime.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const silentLog = { info() {}, warn() {}, error() {} }
const registry = createHarnessRegistry()

function demoPatchYaml(models, { provider = 'demo', apiKeyEnv = 'DEMO_API_KEY', baseURL = 'https://example.invalid/v1' } = {}) {
  const lines = [
    '# Synthetic DSH Cordis patch',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    `      ${provider}:`,
    '        displayName: Demo Provider',
    ...(apiKeyEnv ? [`        apiKeyEnv: ${apiKeyEnv}`] : []),
    '        api: openai-completions',
    `        baseURL: ${baseURL}`,
    '        models:',
  ]
  for (const m of models) {
    lines.push(`          - id: ${m.id}`)
    if (m.name) lines.push(`            name: ${m.name}`)
    if (m.contextWindow) lines.push(`            contextWindow: ${m.contextWindow}`)
  }
  return lines.join('\n') + '\n'
}

const OLD_MODELS = [
  { id: 'vendor-a/old-1', name: 'Old 1', contextWindow: 128000 },
  { id: 'vendor-a/opus-5.5', name: 'Opus 5.5 Old', contextWindow: 256000 },
]
const NEW_MODELS = [
  { id: 'deepseek/deepseek-v4.1-flash', name: 'V4.1 Flash', contextWindow: 1000000 },
  { id: 'vendor-b/opus-5-5', name: 'Opus 5.5 New', contextWindow: 1000000 },
]

const OFFICIAL_FLASH = '["deepseek-official","deepseek-flash"]'
const ACCOUNT_FLASH = '["deepseek-account","deepseek-flash"]'
const DEMO_OLD_1 = '["demo","vendor-a/old-1"]'
const DEMO_OLD_OPUS = '["demo","vendor-a/opus-5.5"]'
const DEMO_NEW_FLASH = '["demo","deepseek/deepseek-v4.1-flash"]'
const DEMO_NEW_OPUS = '["demo","vendor-b/opus-5-5"]'

function makeDshConfigOptions(demoModels, { currentValue = OFFICIAL_FLASH, includeAccount = false } = {}) {
  return [
    {
      id: 'model',
      category: 'model',
      currentValue,
      options: [
        { group: 'deepseek-official', options: [{ value: OFFICIAL_FLASH, name: 'deepseek-flash' }] },
        ...(includeAccount ? [{ group: 'deepseek-account', options: [{ value: ACCOUNT_FLASH, name: 'DeepSeek Flash' }] }] : []),
        ...(demoModels.length
          ? [{ group: 'demo', options: demoModels.map(m => ({ value: JSON.stringify(['demo', m.id]), name: m.name || m.id })) }]
          : []),
      ],
    },
    { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: ['off', 'low', 'high', 'max'] },
  ]
}

function makeDshManifest(launch = { command: process.execPath, args: [] }) {
  return {
    id: 'dsh-acp',
    name: 'DeepSeek Harness',
    launch,
    _meta: {
      'infinite-code': {
        engine: 'dsh',
        protocol: 'acp',
        permission: 'allow',
        mcp: { transport: 'http' },
        capabilities: { http_mcp: true, resumeSession: true, loadSession: false },
      },
    },
  }
}

function initDshHome(dir, models) {
  const dshHome = join(dir, '.dsh')
  mkdirSync(join(dshHome, 'profiles', 'acp'), { recursive: true })
  writeFileSync(join(dshHome, '.credentials.yaml'), 'entries:\n  DEMO_API_KEY:\n    value: "placeholder-nonempty"\n')
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(models))
  return dshHome
}

// Fake multi-generation DSH client factory: each spawned client snapshots the config state at spawn time
// (just like real `dsh --profile acp`, which never hot-reloads external cordis.patch.yml changes).
function createVersionedDshRig({
  getSpawnModels,
  onPrompt = null,
  onResume = null,
  rejectSetOption = null,
  onSetOption = null,
  includeAccount = false,
} = {}) {
  const clients = []
  const clientFactory = () => {
    const idx = clients.length + 1
    const snapshotModels = structuredClone(getSpawnModels(idx))
    const state = {
      idx,
      running: true,
      disposed: false,
      calls: [],
      sessions: new Map(), // acpSessionId -> { currentModel, currentEffort }
    }
    const buildConfigOptions = (currentModel, currentEffort = 'high') => {
      const opts = makeDshConfigOptions(snapshotModels, { currentValue: currentModel, includeAccount })
      opts[1].currentValue = currentEffort
      return opts
    }
    const validSet = () => new Set([
      OFFICIAL_FLASH,
      ...(includeAccount ? [ACCOUNT_FLASH] : []),
      ...snapshotModels.map(m => JSON.stringify(['demo', m.id])),
    ])
    const client = {
      get pid() { return 50000 + idx },
      get running() { return state.running },
      async start() { state.running = true },
      async dispose() {
        state.running = false
        state.disposed = true
        return true
      },
      notify(method, params) { state.calls.push({ method, params, notify: true }) },
      async initialize() {
        state.calls.push({ method: 'initialize' })
        return {
          agentInfo: { name: 'dsh-acp', version: '0.3.0-rc.3' },
          agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } },
        }
      },
      async request(method, params) {
        state.calls.push({ method, params: structuredClone(params) })
        if (method === 'session/new') {
          const sid = `wire-${idx}-${state.sessions.size + 1}`
          state.sessions.set(sid, { currentModel: OFFICIAL_FLASH, currentEffort: 'high' })
          return { sessionId: sid, configOptions: buildConfigOptions(OFFICIAL_FLASH, 'high') }
        }
        if (method === 'session/resume') {
          if (onResume) {
            const custom = await onResume({ idx, params, snapshotModels, buildConfigOptions, state })
            if (custom !== undefined) return custom
          }
          const sid = params.sessionId
          const cur = state.sessions.get(sid) || { currentModel: OFFICIAL_FLASH, currentEffort: 'high' }
          state.sessions.set(sid, cur)
          return { sessionId: sid, configOptions: buildConfigOptions(cur.currentModel, cur.currentEffort) }
        }
        if (method === 'session/set_config_option') {
          const sess = state.sessions.get(params.sessionId) || { currentModel: OFFICIAL_FLASH, currentEffort: 'high' }
          if (onSetOption) {
            const custom = await onSetOption({ idx, params, sess, snapshotModels, buildConfigOptions })
            if (custom !== undefined) return custom
          }
          if (params.configId === 'model') {
            if (rejectSetOption?.({ idx, params, snapshotModels })) {
              throw Object.assign(new Error(`unknown model option: ${params.value}`), { code: -32602 })
            }
            if (!validSet().has(params.value)) {
              throw Object.assign(new Error(`unknown model option: ${params.value}`), { code: -32602 })
            }
            sess.currentModel = params.value
          } else if (params.configId === 'reasoning_effort') {
            sess.currentEffort = params.value
          }
          state.sessions.set(params.sessionId, sess)
          return { configOptions: buildConfigOptions(sess.currentModel, sess.currentEffort) }
        }
        if (method === 'session/prompt') {
          if (onPrompt) return onPrompt({ idx, params, state })
          return { stopReason: 'end_turn' }
        }
        return {}
      },
    }
    clients.push(state)
    return client
  }
  return { clients, clientFactory }
}

test('#199 pure helpers: detectDshCatalogMismatch, pickDshFallbackModel, and isRecoverableModelRejection', () => {
  // Exact match -> no mismatch (no needless reconnect)
  const same = detectDshCatalogMismatch({
    liveOptionValues: [OFFICIAL_FLASH, DEMO_OLD_1],
    liveAuthFingerprint: 'fp-1',
    catalog: {
      models: [{ id: OFFICIAL_FLASH }, { id: DEMO_OLD_1 }],
      authFingerprint: 'fp-1',
      stage: 'discovery',
      localProviders: ['demo'],
    },
  })
  assert.equal(same.mismatch, false)
  assert.deepEqual(same.missingInLive, [])
  assert.deepEqual(same.extraInLive, [])

  // New model in catalog missing from live options -> mismatch
  const missing = detectDshCatalogMismatch({
    liveOptionValues: [OFFICIAL_FLASH, DEMO_OLD_1],
    liveAuthFingerprint: 'fp-1',
    catalog: {
      models: [{ id: OFFICIAL_FLASH }, { id: DEMO_NEW_FLASH }],
      authFingerprint: 'fp-1',
      stage: 'discovery',
      localProviders: ['demo'],
    },
  })
  assert.equal(missing.mismatch, true)
  assert.deepEqual(missing.missingInLive, [DEMO_NEW_FLASH])
  assert.deepEqual(missing.extraInLive, [DEMO_OLD_1])

  // Local catalog keeps non-managed built-in providers out of extraInLive
  const localSame = detectDshCatalogMismatch({
    liveOptionValues: [OFFICIAL_FLASH, ACCOUNT_FLASH, DEMO_OLD_1],
    liveAuthFingerprint: 'fp-1',
    catalog: {
      models: [{ id: DEMO_OLD_1 }],
      authFingerprint: 'fp-1',
      stage: 'local',
      localProviders: ['demo'],
    },
  })
  assert.equal(localSame.mismatch, false)

  // Local catalog removed a managed provider model -> extraInLive catches it
  const localRemoved = detectDshCatalogMismatch({
    liveOptionValues: [OFFICIAL_FLASH, DEMO_OLD_1, DEMO_OLD_OPUS],
    liveAuthFingerprint: 'fp-1',
    catalog: {
      models: [{ id: DEMO_OLD_1 }],
      authFingerprint: 'fp-1',
      stage: 'local',
      localProviders: ['demo'],
    },
  })
  assert.equal(localRemoved.mismatch, true)
  assert.deepEqual(localRemoved.extraInLive, [DEMO_OLD_OPUS])

  // Auth fingerprint drift alone (e.g. baseURL changed with same model IDs) -> mismatch
  const fpOnly = detectDshCatalogMismatch({
    liveOptionValues: [OFFICIAL_FLASH, DEMO_OLD_1],
    liveAuthFingerprint: 'fp-1',
    catalog: {
      models: [{ id: OFFICIAL_FLASH }, { id: DEMO_OLD_1 }],
      authFingerprint: 'fp-2',
      stage: 'local',
      localProviders: ['demo'],
    },
  })
  assert.equal(fpOnly.mismatch, true)
  assert.equal(fpOnly.fpMismatch, true)

  // Conservative fallback prefers account default when available and no API key, else first option
  const optWithAccount = makeDshConfigOptions(NEW_MODELS, { currentValue: DEMO_OLD_1, includeAccount: true })[0]
  assert.equal(pickDshFallbackModel(optWithAccount, false), ACCOUNT_FLASH)
  assert.equal(pickDshFallbackModel(optWithAccount, true), OFFICIAL_FLASH)

  // Recoverable rejection classification
  assert.equal(isRecoverableModelRejection(Object.assign(new Error('unknown model option: ["demo","x"]'), { code: -32602 })), true)
  assert.equal(isRecoverableModelRejection(new Error('ModelRejected: invalid model')), true)
  assert.equal(isRecoverableModelRejection(null, { readbackMismatch: true }), true)
  assert.equal(isRecoverableModelRejection(Object.assign(new Error('ACP session/set_config_option timed out'), { code: 'ACP_TIMEOUT' })), false)
  assert.equal(isRecoverableModelRejection(Object.assign(new Error('Method not found'), { code: -32601 })), false)
  assert.equal(isRecoverableModelRejection(new Error('Authentication required: API key missing')), false)
})

test('#199 idle refresh-harnesses detects stale live dsh-acp connection, restarts cleanly, resumes session, and switches to new model without blind send', async t => {
  const dir = makeTempRoot('ic-k199-idle-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = initDshHome(dir, OLD_MODELS)

  let diskModels = OLD_MODELS
  const rig = createVersionedDshRig({ getSpawnModels: () => diskModels })

  const probePayloadPath = join(dir, 'probe-payload.json')
  writeFileSync(probePayloadPath, JSON.stringify({ configOptions: makeDshConfigOptions(OLD_MODELS) }))
  const probeScript = `
    const fs = require('node:fs')
    const readline = require('node:readline')
    readline.createInterface({ input: process.stdin }).on('line', line => {
      if (!line.trim()) return
      const { id, method } = JSON.parse(line)
      const reply = body => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }))
      if (method === 'initialize') return reply({ result: { agentInfo: { name: 'dsh-acp', version: '0.3.0-rc.3' }, agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } } })
      if (method === 'session/new') {
        const body = JSON.parse(fs.readFileSync(process.env.PROBE_PAYLOAD, 'utf8'))
        return reply({ result: { sessionId: 'probe-wire', ...body } })
      }
      reply({ result: {} })
    })`
  const manifest = makeDshManifest({ command: process.execPath, args: ['-e', probeScript] })
  const env = {
    [detectSpecFor(manifest).overrideEnv]: process.execPath,
    DSH_HOME: dshHome,
    HOME: dir,
    PROBE_PAYLOAD: probePayloadPath,
  }
  const adapter = createAcpAdapter({ manifest, log: silentLog, env, clientFactory: rig.clientFactory })
  t.after(() => adapter.dispose())

  const reg = { list: () => [manifest], get: id => (id === 'dsh-acp' ? manifest : null), byEngine: e => (e === 'dsh' ? manifest : null) }
  const core = createCoreEngine({
    dataDir: join(dir, 'data'),
    registry: reg,
    workspaceDir: dir,
    adapters: new Map([['dsh', adapter]]),
    discoveryEnv: env,
    discoveryHome: dir,
    log: silentLog,
    discoverHarnessFn: (m, opts) => probeHarnessCatalog(m, opts),
  })
  t.after(() => core.dispose())

  // 1. Live session opens on old process #1 with old configOptions.
  const opened1 = await adapter.createSession({ sessionId: 'topic-s1', modelConfig: { model: DEMO_OLD_1 } })
  const swOld = await adapter.setModel('topic-s1', { model: DEMO_OLD_1 })
  assert.equal(swOld.ok, true)
  assert.equal(swOld.currentModelId, DEMO_OLD_1)
  assert.equal(rig.clients.length, 1)
  assert.equal(rig.clients[0].disposed, false)

  // 2. User updates ~/.dsh/cordis.patch.yml to NEW_MODELS and runs refresh-harnesses while adapter is idle.
  diskModels = NEW_MODELS
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(NEW_MODELS))
  writeFileSync(probePayloadPath, JSON.stringify({ configOptions: makeDshConfigOptions(NEW_MODELS) }))

  const refreshed = await core.dispatchRpc('refresh-harnesses', { harness: 'dsh-acp', force: true })
  assert.ok(refreshed.models.some(m => m.id === DEMO_NEW_FLASH))

  // Stale idle client #1 must already be disposed!
  assert.equal(rig.clients[0].disposed, true, 'idle stale dsh client restarted on refresh-harnesses')
  assert.equal(adapter.catalogStale, false)

  // 3. Switch model to NEW_MODELS (including an opus-named tuple model to verify no Claude family alias hijack).
  const swNew = await adapter.setModel('topic-s1', { model: DEMO_NEW_FLASH })
  assert.equal(swNew.ok, true)
  assert.equal(swNew.currentModelId, DEMO_NEW_FLASH)
  assert.equal(rig.clients.length, 2, 'respawned fresh dsh client #2')
  // Client #1 must NEVER have received the unsupported new model option.
  assert.equal(
    rig.clients[0].calls.some(c => c.method === 'session/set_config_option' && c.params?.value === DEMO_NEW_FLASH),
    false,
    'never blindly sent unsupported model to stale client #1',
  )
  // Client #2 must have resumed the original wire session and switched cleanly.
  assert.equal(
    rig.clients[1].calls.some(c => c.method === 'session/resume' && c.params?.sessionId === opened1.acpSessionId),
    true,
    'reused existing session/resume mechanism',
  )
  assert.equal(adapter.getSessionModel('topic-s1')?.currentModelId, DEMO_NEW_FLASH)

  // Opus-named new model also switches cleanly on client #2 without extra restart.
  const swOpus = await adapter.setModel('topic-s1', { model: DEMO_NEW_OPUS })
  assert.equal(swOpus.ok, true)
  assert.equal(swOpus.currentModelId, DEMO_NEW_OPUS)
  assert.equal(rig.clients.length, 2, 'no unnecessary restart when already fresh')
})

test('#199 in-flight prompt is never interrupted on catalog refresh; mid-flight unsupported switch returns actionable hint and deferred restart completes after turn', async t => {
  const dir = makeTempRoot('ic-k199-inflight-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = initDshHome(dir, OLD_MODELS)

  let diskModels = OLD_MODELS
  const promptGate = Promise.withResolvers()
  const promptStarted = Promise.withResolvers()
  const rig = createVersionedDshRig({
    getSpawnModels: () => diskModels,
    onPrompt: async ({ idx }) => {
      if (idx === 1) {
        promptStarted.resolve()
        await promptGate.promise
      }
      return { stopReason: 'end_turn' }
    },
  })

  const manifest = makeDshManifest()
  const env = { DSH_HOME: dshHome, HOME: dir }
  const adapter = createAcpAdapter({ manifest, log: silentLog, env, clientFactory: rig.clientFactory })
  t.after(() => adapter.dispose())

  await adapter.createSession({ sessionId: 's1' })
  await adapter.createSession({ sessionId: 's2' })
  const initSw = await adapter.setModel('s2', { model: DEMO_OLD_1 })
  assert.equal(initSw.ok, true)

  // Start an in-flight prompt on s1.
  const promptPromise = adapter.prompt('s1', 'long running turn')
  t.after(() => { promptGate.resolve(); return promptPromise.catch(() => {}) })
  await promptStarted.promise

  // Update disk config and notify adapter of new catalog while s1 is in-flight!
  diskModels = NEW_MODELS
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(NEW_MODELS))
  const syncRes = await adapter.syncCatalog({
    models: [{ id: OFFICIAL_FLASH }, { id: DEMO_NEW_FLASH }, { id: DEMO_NEW_OPUS }],
    stage: 'discovery',
    localProviders: ['demo'],
  })
  assert.equal(syncRes.stale, true)
  assert.equal(syncRes.restarted, false, 'must NOT kill client while prompt is in flight')
  assert.equal(syncRes.deferred, true)
  assert.equal(rig.clients[0].disposed, false)
  assert.equal(adapter.catalogStale, true)

  // Trying to switch s2 to the new model mid-flight must NOT kill client #1 and must NOT blindly send unsupported value!
  const midSwitch = await adapter.setModel('s2', { model: DEMO_NEW_FLASH })
  assert.equal(midSwitch.ok, false)
  assert.equal(midSwitch.rejected, true)
  assert.match(midSwitch.reason, /进行中的回合|延后|重试/)
  assert.equal(midSwitch.currentModelId, DEMO_OLD_1, 'original model preserved on s2')
  assert.equal(adapter.getSessionModel('s2')?.currentModelId, DEMO_OLD_1)
  assert.equal(rig.clients[0].disposed, false, 'client #1 still alive for s1')
  assert.equal(
    rig.clients[0].calls.some(c => c.method === 'session/set_config_option' && c.params?.value === DEMO_NEW_FLASH),
    false,
    'never blindly sent unsupported new model while stale/busy',
  )

  // Original model on s2 still works while s1 is running.
  const stayValid = await adapter.setModel('s2', { model: DEMO_OLD_OPUS })
  assert.equal(stayValid.ok, true)
  assert.equal(stayValid.currentModelId, DEMO_OLD_OPUS)

  // Finish s1's prompt cleanly!
  promptGate.resolve()
  const turnRes = await promptPromise
  assert.equal(turnRes.stopReason, 'end_turn')

  // Wait a tick for deferred restart to flush now that adapter is idle.
  for (let i = 0; i < 20 && !rig.clients[0].disposed; i++) await nextTurn()
  assert.equal(rig.clients[0].disposed, true, 'deferred restart flushed automatically once in-flight turn ended')

  // Now switching s2 to the new model spawns fresh client #2, resumes s2, and succeeds!
  const afterSwitch = await adapter.setModel('s2', { model: DEMO_NEW_FLASH })
  assert.equal(afterSwitch.ok, true)
  assert.equal(afterSwitch.currentModelId, DEMO_NEW_FLASH)
  assert.equal(rig.clients.length, 2)
  assert.equal(rig.clients[1].calls.some(c => c.method === 'session/resume'), true)
})

test('#199 reactive self-heal: -32602 unknown model option triggers reprobe + single reconnect + retry and succeeds; unknown bogus model does not restart', async t => {
  const dir = makeTempRoot('ic-k199-selfheal-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = initDshHome(dir, OLD_MODELS)

  // Keep disk config unchanged so pre-send check does NOT trigger via authFingerprint;
  // simulate a server/remote model added so only reprobeCatalog discovers DEMO_NEW_FLASH!
  let spawnModels = OLD_MODELS
  let reprobeCalls = 0
  const rig = createVersionedDshRig({ getSpawnModels: () => spawnModels })
  const manifest = makeDshManifest()
  const env = { DSH_HOME: dshHome, HOME: dir }
  const adapter = createAcpAdapter({
    manifest,
    log: silentLog,
    env,
    clientFactory: rig.clientFactory,
    reprobeCatalog: async () => {
      reprobeCalls += 1
      spawnModels = NEW_MODELS
      return {
        models: [{ id: OFFICIAL_FLASH }, { id: DEMO_NEW_FLASH }],
        stage: 'discovery',
        localProviders: ['demo'],
      }
    },
  })
  t.after(() => adapter.dispose())

  await adapter.createSession({ sessionId: 's1' })
  assert.equal(rig.clients.length, 1)

  // 1. Truly bogus model not in reprobed catalog -> fails cleanly WITHOUT restarting live client.
  const bogus = await adapter.setModel('s1', { model: '["demo","totally-missing"]' })
  assert.equal(bogus.ok, false)
  assert.equal(bogus.rejected, true)
  assert.equal(reprobeCalls, 1)
  assert.equal(rig.clients.length, 1, 'no needless restart for nonexistent model')
  assert.equal(rig.clients[0].disposed, false)

  // 2. Real newly-added model -> -32602 -> reprobe confirms -> reconnects once -> retries once -> succeeds!
  const healed = await adapter.setModel('s1', { model: DEMO_NEW_FLASH })
  assert.equal(healed.ok, true)
  assert.equal(healed.currentModelId, DEMO_NEW_FLASH)
  assert.equal(rig.clients.length, 2, 'reconnected once after -32602 self-heal')
  assert.equal(rig.clients[0].disposed, true)
  assert.equal(
    rig.clients[1].calls.filter(c => c.method === 'session/set_config_option' && c.params?.value === DEMO_NEW_FLASH).length,
    1,
    'retried set_config_option exactly once on fresh connection',
  )
})

test('#199 persistent rejection after reconnect rolls back current model, skips effort, leaves no half-switched state, and fails runtime turn cleanly', async t => {
  const dir = makeTempRoot('ic-k199-rollback-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = initDshHome(dir, OLD_MODELS)

  // Process #2 advertises OFFICIAL_FLASH & ACCOUNT_FLASH & DEMO_NEW_FLASH,
  // resumes on ACCOUNT_FLASH (simulating resume resetting default), yet STILL rejects DEMO_NEW_FLASH on set_config_option!
  const rig = createVersionedDshRig({
    getSpawnModels: idx => (idx === 1 ? OLD_MODELS : NEW_MODELS),
    includeAccount: true,
    onResume: ({ idx, params, buildConfigOptions, state }) => {
      if (idx === 2) {
        state.sessions.set(params.sessionId, { currentModel: ACCOUNT_FLASH, currentEffort: 'low' })
        return { sessionId: params.sessionId, configOptions: buildConfigOptions(ACCOUNT_FLASH, 'low') }
      }
      return undefined
    },
    rejectSetOption: ({ params }) => params.value === DEMO_NEW_FLASH,
  })

  const manifest = makeDshManifest()
  const env = { DSH_HOME: dshHome, HOME: dir }
  const adapter = createAcpAdapter({
    manifest,
    log: silentLog,
    env,
    clientFactory: rig.clientFactory,
    reprobeCatalog: async () => ({
      models: [{ id: OFFICIAL_FLASH }, { id: ACCOUNT_FLASH }, { id: DEMO_NEW_FLASH }],
      stage: 'discovery',
      localProviders: ['demo'],
    }),
  })
  t.after(() => adapter.dispose())

  // Wire through real SessionRuntime to verify no false success or prompt dispatch on persistent rejection.
  const runtime = createSessionRuntime({
    dataDir: join(dir, 'rt'),
    adapters: new Map([['dsh', adapter]]),
    defaultAgent: 'dsh',
    log: silentLog,
    defaultCwd: dir,
  })
  t.after(() => runtime.close())

  const sess = runtime.createSession({ title: 'Rollback check', agent: 'dsh', cwd: dir, modelConfig: { model: OFFICIAL_FLASH, effort: 'high' } })
  const okTurn = await runtime.run(sess.id, 'first turn', { wait: true })
  assert.equal(okTurn.status, 'completed')
  assert.equal(adapter.getSessionModel(sess.id)?.currentModelId, OFFICIAL_FLASH)

  // Now update cordis.patch.yml so pre-send or reactive path triggers reconnect, yet DEMO_NEW_FLASH still fails on client #2.
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(NEW_MODELS))

  const badApplied = await applyModelConfig(adapter, sess.id, { model: DEMO_NEW_FLASH, effort: 'max' })
  assert.equal(badApplied.ok, false)
  assert.equal(badApplied.applied, false)
  assert.equal(badApplied.rejected, true)
  assert.match(badApplied.reason, /ModelRejected/)
  // Must have reconnected at most once (clients.length === 2, no infinite loop).
  assert.equal(rig.clients.length, 2)
  // Must have rolled back to OFFICIAL_FLASH (since OFFICIAL_FLASH is still valid on client #2), NOT left on ACCOUNT_FLASH or DEMO_NEW_FLASH!
  assert.equal(badApplied.actualModelId, OFFICIAL_FLASH)
  assert.equal(adapter.getSessionModel(sess.id)?.currentModelId, OFFICIAL_FLASH)
  // Effort 'max' must NOT have been sent when model failed.
  assert.equal(
    rig.clients[1].calls.some(c => c.method === 'session/set_config_option' && c.params?.configId === 'reasoning_effort' && c.params?.value === 'max'),
    false,
    'must not apply effort when model switch failed',
  )
  assert.notEqual(badApplied.effortStatus, 'applied')

  // Running a turn with the broken model fails cleanly and never sends session/prompt to client #2!
  const promptsBefore = rig.clients[1].calls.filter(c => c.method === 'session/prompt').length
  const failedTurn = await runtime.run(sess.id, 'should not prompt', { modelConfig: { model: DEMO_NEW_FLASH }, wait: true })
  assert.equal(failedTurn.status, 'failed')
  assert.match(failedTurn.error || '', /ModelRejected/)
  assert.equal(rig.clients[1].calls.filter(c => c.method === 'session/prompt').length, promptsBefore, 'prompt not sent after ModelRejected')
})

test('#199 session/resume conservative recovery when old session model was removed from new config', async t => {
  const dir = makeTempRoot('ic-k199-resume-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = initDshHome(dir, OLD_MODELS)

  // Sub-case A: session/resume returns removed DEMO_OLD_1 as currentValue while options only list OFFICIAL_FLASH + NEW_MODELS -> auto switches to available model!
  {
    let diskModels = OLD_MODELS
    const rig = createVersionedDshRig({
      getSpawnModels: () => diskModels,
      includeAccount: true,
      onResume: ({ idx, params, buildConfigOptions, state }) => {
        if (idx === 2) {
          state.sessions.set(params.sessionId, { currentModel: DEMO_OLD_1, currentEffort: 'high' })
          return { sessionId: params.sessionId, configOptions: buildConfigOptions(DEMO_OLD_1, 'high') }
        }
        return undefined
      },
    })
    const adapter = createAcpAdapter({ manifest: makeDshManifest(), log: silentLog, env: { DSH_HOME: dshHome, HOME: dir }, clientFactory: rig.clientFactory })
    t.after(() => adapter.dispose())
    const statuses = []
    adapter.onUpdate(ev => { if (ev.type === 'status') statuses.push(ev.message) })

    await adapter.createSession({ sessionId: 's-removed', modelConfig: { model: DEMO_OLD_1 } })
    await adapter.setModel('s-removed', { model: DEMO_OLD_1 })

    diskModels = NEW_MODELS
    writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(NEW_MODELS))
    await adapter.syncCatalog({ models: [{ id: OFFICIAL_FLASH }, { id: ACCOUNT_FLASH }, { id: DEMO_NEW_FLASH }], stage: 'discovery' })

    // Resuming without a new valid target recovers conservatively to ACCOUNT_FLASH without crashing!
    const resumed = await adapter.createSession({ sessionId: 's-removed' })
    assert.equal(resumed.currentModelId, ACCOUNT_FLASH)
    assert.equal(adapter.getSessionModel('s-removed')?.currentModelId, ACCOUNT_FLASH)
    assert.ok(statuses.some(s => /已从新配置移除/.test(s) && s.includes(ACCOUNT_FLASH)), `expected conservative recovery status, got: ${JSON.stringify(statuses)}`)
  }

  // Sub-case B: fallback switch ALSO fails -> still must NOT crash createSession, emits clear recovery guidance!
  {
    let diskModels = OLD_MODELS
    writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(OLD_MODELS))
    const rig = createVersionedDshRig({
      getSpawnModels: () => diskModels,
      onResume: ({ idx, params, buildConfigOptions, state }) => {
        if (idx === 2) {
          state.sessions.set(params.sessionId, { currentModel: DEMO_OLD_1, currentEffort: 'high' })
          return { sessionId: params.sessionId, configOptions: buildConfigOptions(DEMO_OLD_1, 'high') }
        }
        return undefined
      },
      rejectSetOption: ({ idx }) => idx === 2,
    })
    const adapter = createAcpAdapter({ manifest: makeDshManifest(), log: silentLog, env: { DSH_HOME: dshHome, HOME: dir }, clientFactory: rig.clientFactory })
    t.after(() => adapter.dispose())
    const statuses = []
    adapter.onUpdate(ev => { if (ev.type === 'status') statuses.push(ev.message) })

    await adapter.createSession({ sessionId: 's-fallback-fail', modelConfig: { model: DEMO_OLD_1 } })
    await adapter.setModel('s-fallback-fail', { model: DEMO_OLD_1 })

    diskModels = NEW_MODELS
    writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(NEW_MODELS))
    await adapter.syncCatalog({ models: [{ id: OFFICIAL_FLASH }, { id: DEMO_NEW_FLASH }], stage: 'discovery' })

    const resumed = await adapter.createSession({ sessionId: 's-fallback-fail' })
    assert.ok(resumed.acpSessionId, 'must not crash when conservative fallback fails')
    assert.ok(statuses.some(s => /新建会话|手动切换/.test(s)), `expected actionable guidance, got: ${JSON.stringify(statuses)}`)
  }

  // Sub-case C: session/resume itself rejects with -32602 unknown model -> cleanly falls back to session/new without crashing!
  {
    let diskModels = OLD_MODELS
    writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(OLD_MODELS))
    const rig = createVersionedDshRig({
      getSpawnModels: () => diskModels,
      onResume: ({ idx }) => {
        if (idx === 2) throw Object.assign(new Error(`unknown model option: ${DEMO_OLD_1}`), { code: -32602 })
        return undefined
      },
    })
    const adapter = createAcpAdapter({ manifest: makeDshManifest(), log: silentLog, env: { DSH_HOME: dshHome, HOME: dir }, clientFactory: rig.clientFactory })
    t.after(() => adapter.dispose())
    const statuses = []
    adapter.onUpdate(ev => { if (ev.type === 'status') statuses.push(ev.message) })

    await adapter.createSession({ sessionId: 's-resume-throw', modelConfig: { model: DEMO_OLD_1 } })
    await adapter.setModel('s-resume-throw', { model: DEMO_OLD_1 })

    diskModels = NEW_MODELS
    writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(NEW_MODELS))
    await adapter.syncCatalog({ models: [{ id: OFFICIAL_FLASH }, { id: DEMO_NEW_FLASH }], stage: 'discovery' })

    const opened = await adapter.createSession({ sessionId: 's-resume-throw', modelConfig: { model: DEMO_NEW_FLASH } })
    assert.equal(opened.sessionOpened, 'new')
    const sw = await adapter.setModel('s-resume-throw', { model: DEMO_NEW_FLASH })
    assert.equal(sw.ok, true)
    assert.equal(sw.currentModelId, DEMO_NEW_FLASH)
    assert.ok(statuses.some(s => /新建会话|started a new one/.test(s)))
  }
})

test('#199 real stdio child process end-to-end: dsh-acp respawns on config drift, resumes session, and switches model', async t => {
  const dir = makeTempRoot('ic-k199-stdio-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = initDshHome(dir, OLD_MODELS)
  const logPath = join(dir, 'stdio-events.jsonl')
  const statePath = join(dir, 'agent-state.json')
  writeFileSync(statePath, JSON.stringify({ models: OLD_MODELS }))

  const childScript = `
    const fs = require('node:fs')
    const readline = require('node:readline')
    const logPath = process.env.STDIO_LOG
    const statePath = process.env.STDIO_STATE
    // Snapshot config at process start (just like real dsh --profile acp)
    const bootedModels = JSON.parse(fs.readFileSync(statePath, 'utf8')).models
    const sessions = new Map()
    const validValues = new Set(['${OFFICIAL_FLASH}', ...bootedModels.map(m => JSON.stringify(['demo', m.id]))])
    const buildOpts = cur => [{
      id: 'model', category: 'model', currentValue: cur,
      options: [
        { group: 'deepseek-official', options: [{ value: '${OFFICIAL_FLASH}', name: 'deepseek-flash' }] },
        { group: 'demo', options: bootedModels.map(m => ({ value: JSON.stringify(['demo', m.id]), name: m.name })) },
      ],
    }]
    readline.createInterface({ input: process.stdin }).on('line', line => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, method: msg.method, params: msg.params }) + '\\n')
      const reply = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...body }) + '\\n')
      if (msg.method === 'initialize') {
        return reply({ result: { agentInfo: { name: 'dsh-acp', version: '0.3.0-rc.3' }, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } } } })
      }
      if (msg.method === 'session/new') {
        const sid = 'stdio-wire-1'
        sessions.set(sid, '${OFFICIAL_FLASH}')
        return reply({ result: { sessionId: sid, configOptions: buildOpts('${OFFICIAL_FLASH}') } })
      }
      if (msg.method === 'session/resume') {
        const sid = msg.params.sessionId
        sessions.set(sid, '${OFFICIAL_FLASH}')
        return reply({ result: { sessionId: sid, configOptions: buildOpts('${OFFICIAL_FLASH}') } })
      }
      if (msg.method === 'session/set_config_option') {
        const val = msg.params.value
        if (!validValues.has(val)) return reply({ error: { code: -32602, message: 'unknown model option: ' + val } })
        sessions.set(msg.params.sessionId, val)
        return reply({ result: { configOptions: buildOpts(val) } })
      }
      reply({ result: {} })
    })`

  const manifest = makeDshManifest({ command: process.execPath, args: ['-e', childScript] })
  const env = { DSH_HOME: dshHome, HOME: dir, STDIO_LOG: logPath, STDIO_STATE: statePath }
  const adapter = createAcpAdapter({ manifest, log: silentLog, env })
  t.after(() => adapter.dispose())

  const s1 = await adapter.createSession({ sessionId: 'real-s1', modelConfig: { model: DEMO_OLD_1 } })
  const pid1 = adapter.pid
  assert.ok(pid1 > 0)
  const sw1 = await adapter.setModel('real-s1', { model: DEMO_OLD_1 })
  assert.equal(sw1.ok, true)

  // Edit cordis.patch.yml AND agent state so only a newly spawned child sees DEMO_NEW_FLASH.
  writeFileSync(statePath, JSON.stringify({ models: NEW_MODELS }))
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(NEW_MODELS))

  // Switch model directly (disk drift detected pre-send -> respawns real child -> resumes -> switches cleanly).
  const sw2 = await adapter.setModel('real-s1', { model: DEMO_NEW_FLASH })
  assert.equal(sw2.ok, true)
  assert.equal(sw2.currentModelId, DEMO_NEW_FLASH)
  const pid2 = adapter.pid
  assert.ok(pid2 > 0 && pid2 !== pid1, 'spawned a fresh OS child process')

  const frames = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(
    frames.some(f => f.pid === pid1 && f.method === 'session/set_config_option' && f.params?.value === DEMO_NEW_FLASH),
    false,
    'old OS child process never received unsupported model option',
  )
  assert.equal(
    frames.some(f => f.pid === pid2 && f.method === 'session/resume' && f.params?.sessionId === s1.acpSessionId),
    true,
    'new OS child process resumed the original ACP session',
  )
})

test('#199 non-dsh ACP harnesses (kimi-acp, codex-acp) keep existing ModelRejected semantics without DSH reconnect', async t => {
  for (const harnessId of ['kimi-acp', 'codex-acp']) {
    const manifest = structuredClone(registry.get(harnessId))
    delete manifest.distribution
    manifest.launch = { command: process.execPath }
    let spawned = 0
    const adapter = createAcpAdapter({
      manifest,
      log: silentLog,
      clientFactory: () => {
        spawned += 1
        return {
          running: true, async start() {}, async dispose() { return true }, notify() {},
          async initialize() { return { agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } } },
          async request(method, params) {
            if (method === 'session/new') {
              return {
                sessionId: `wire-${spawned}`,
                configOptions: [{ id: 'model', category: 'model', currentValue: 'm-1', options: [{ value: 'm-1' }] }],
              }
            }
            if (method === 'session/set_config_option') {
              throw Object.assign(new Error(`unknown model option: ${params.value}`), { code: -32602 })
            }
            return {}
          },
        }
      },
    })
    t.after(() => adapter.dispose())
    assert.equal(adapter.syncCatalog, undefined, `${harnessId} does not expose DSH syncCatalog`)
    await adapter.createSession({ sessionId: 's1' })
    const res = await adapter.setModel('s1', { model: 'm-unknown' })
    assert.equal(res.ok, false)
    assert.equal(res.rejected, true)
    assert.match(res.reason, /ModelRejected/)
    assert.equal(spawned, 1, `${harnessId} must not restart on -32602`)
  }
})

test('#199 core integration: auto-discovery refresh + orchestrator-wired catalogReprobe self-heal via createCoreEngine', async t => {
  const dir = makeTempRoot('ic-k199-core-int-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = initDshHome(dir, OLD_MODELS)

  let spawnModels = OLD_MODELS
  let probeModels = OLD_MODELS
  let probeCalls = 0
  const rig = createVersionedDshRig({ getSpawnModels: () => spawnModels })
  const manifest = makeDshManifest()
  const env = {
    [detectSpecFor(manifest).overrideEnv]: process.execPath,
    DSH_HOME: dshHome,
    HOME: dir,
  }
  const adapter = createAcpAdapter({ manifest, log: silentLog, env, clientFactory: rig.clientFactory })
  t.after(() => adapter.dispose())
  const reg = { list: () => [manifest], get: id => (id === 'dsh-acp' ? manifest : null), byEngine: e => (e === 'dsh' ? manifest : null) }

  let now = 10_000
  const core = createCoreEngine({
    dataDir: join(dir, 'data'),
    registry: reg,
    workspaceDir: dir,
    adapters: new Map([['dsh', adapter]]),
    discoveryEnv: env,
    discoveryHome: dir,
    clock: () => now,
    log: silentLog,
    discoverHarnessFn: async (_m, { manual }) => {
      probeCalls += 1
      if (!manual) {
        return {
          ok: true,
          state: 'unknown',
          reason: 'local read',
          stage: 'local',
          models: probeModels.map(m => ({ id: JSON.stringify(['demo', m.id]), name: m.name, provider: 'demo' })),
          managedProviders: ['demo'],
          binaryPath: process.execPath,
        }
      }
      return {
        ok: true,
        state: 'available',
        reason: '',
        stage: 'discovery',
        models: [
          { id: OFFICIAL_FLASH, name: 'deepseek-flash', provider: 'deepseek-official' },
          ...probeModels.map(m => ({ id: JSON.stringify(['demo', m.id]), name: m.name, provider: 'demo' })),
        ],
        localIds: probeModels.map(m => JSON.stringify(['demo', m.id])),
        managedProviders: ['demo'],
        binaryPath: process.execPath,
      }
    },
  })
  t.after(() => core.dispose())

  // 1. Open session on client #1 (OLD_MODELS).
  await adapter.createSession({ sessionId: 'core-s1', modelConfig: { model: DEMO_OLD_1 } })
  assert.equal(rig.clients.length, 1)

  // 2. Non-manual local discovery refresh (`get-model-catalog({ refresh: true })`) detects new model and recycles idle client #1.
  spawnModels = NEW_MODELS
  probeModels = NEW_MODELS
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(NEW_MODELS))
  now += 400_000
  const cat = await core.dispatchRpc('get-model-catalog', { harness: 'dsh-acp', refresh: true })
  assert.ok(cat.models.some(m => m.id === DEMO_NEW_FLASH))
  assert.equal(rig.clients[0].disposed, true, 'auto/local discovery refresh recycled idle stale client #1')

  // Switching to DEMO_NEW_FLASH spawns client #2, resumes, and succeeds.
  const sw2 = await adapter.setModel('core-s1', { model: DEMO_NEW_FLASH })
  assert.equal(sw2.ok, true)
  assert.equal(sw2.currentModelId, DEMO_NEW_FLASH)
  assert.equal(rig.clients.length, 2)

  // 3. Now simulate a remote model added WITHOUT editing cordis.patch.yml:
  //    client #2 rejects with -32602 -> orchestrator's wired catalogReprobe runs manual discovery ->
  //    discovers DEMO_REMOTE -> reconnects client #2 to client #3 -> retries once -> succeeds!
  const DEMO_REMOTE = '["demo","vendor-z/remote-v5"]'
  const REMOTE_MODELS = [...NEW_MODELS, { id: 'vendor-z/remote-v5', name: 'Remote V5', contextWindow: 512000 }]
  spawnModels = REMOTE_MODELS
  probeModels = REMOTE_MODELS
  now += 5000
  const probesBefore = probeCalls
  const sw3 = await adapter.setModel('core-s1', { model: DEMO_REMOTE })
  assert.equal(sw3.ok, true, `expected sw3.ok=true, got: ${JSON.stringify(sw3)} (probes=${probeCalls}, clients=${rig.clients.length})`)
  assert.equal(sw3.currentModelId, DEMO_REMOTE)
  assert.ok(probeCalls > probesBefore, 'orchestrator-wired catalogReprobe was invoked on -32602')
  assert.equal(rig.clients.length, 3, 'reconnected once after reprobe confirmed remote model')
  assert.equal(rig.clients[1].disposed, true)
})
