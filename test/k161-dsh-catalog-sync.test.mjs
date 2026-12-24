// @tier integration @area engine
// Regression tests for #161: dsh-acp automatic local model catalog sync, first-session auto-caching,
// authoritative stale-row cleanup (e.g. removed deepseek-official/deepseek-v4-flash), and failure/empty fallback.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { authFingerprintFor, detectSpecFor } from '../src/harness/detect-specs.mjs'
import { enrichDshModels, hasDshCredential, parseDshYaml, readDshLocalConfig } from '../src/harness/dsh-config.mjs'
import { createHarnessDiscoveryService, mergeDshLocalCatalog, probeHarnessCatalog } from '../src/harness/model-discovery.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const silentLog = { info() {}, warn() {}, error() {} }
const registry = createHarnessRegistry()

function demoPatchYaml(models, { provider = 'demo', apiKeyEnv = 'DEMO_API_KEY', disabled = false } = {}) {
  const lines = [
    '# Shared DSH layer',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    ...(disabled ? ['  disabled: true'] : []),
    '  config:',
    '    providers:',
    `      ${provider}:`,
    '        displayName: Demo Gateway',
    ...(apiKeyEnv ? [`        apiKeyEnv: ${apiKeyEnv}`] : []),
    '        api: anthropic-messages',
    '        baseURL: https://example.invalid/v1',
    '        models:',
  ]
  for (const m of models) {
    lines.push(`          - id: ${m.id}`)
    if (m.name) lines.push(`            name: ${m.name}`)
    if (m.contextWindow) lines.push(`            contextWindow: ${m.contextWindow}`)
    if (m.efforts) {
      lines.push('            reasoningEfforts:')
      for (const e of m.efforts) lines.push(`              ${e}: ${e === 'off' ? 'null' : e}`)
    }
  }
  return lines.join('\n') + '\n'
}

const FIVE_DEMO_MODELS = [
  { id: 'vendor-a/opus-5.5', name: 'Opus 5.5 · Vendor A', contextWindow: 1000000, efforts: ['off', 'high', 'max'] },
  { id: 'vendor-b/fable-5-2', name: 'Fable 5.2 · Vendor B', contextWindow: 1000000, efforts: ['off', 'high', 'max'] },
  { id: 'vendor-b/opus-5-5', name: 'Opus 5.5 · Vendor B', contextWindow: 1000000, efforts: ['off', 'high', 'max'] },
  { id: 'vendor-c/fast-4.7', name: 'Fast 4.7 · Vendor C', contextWindow: 256000, efforts: ['off', 'high', 'max'] },
  { id: 'vendor-d/deepseek/v4.1-flash', name: 'V4.1 Flash · Vendor D', contextWindow: 1000000, efforts: ['off', 'high', 'max'] },
]

function createFakeDshManifest(dir, { caps = { close: {}, list: {}, resume: {} }, sessionPayloadPath = '', failInit = false } = {}) {
  const log = join(dir, 'acp-calls.jsonl')
  const script = `
    const fs = require('node:fs')
    const readline = require('node:readline')
    const logPath = process.env.ACP_LOG
    const payloadPath = process.env.ACP_PAYLOAD
    const failInit = process.env.ACP_FAIL_INIT === '1'
    const caps = JSON.parse(process.env.ACP_CAPS || '{}')
    readline.createInterface({ input: process.stdin }).on('line', line => {
      if (!line.trim()) return
      fs.appendFileSync(logPath, line + '\\n')
      const { id, method } = JSON.parse(line)
      const reply = body => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }))
      if (method === 'initialize') {
        if (failInit) return reply({ error: { code: -32000, message: 'init failed' } })
        return reply({ result: { agentInfo: { name: 'dsh-acp', version: '0.3.0-rc.3' }, agentCapabilities: { sessionCapabilities: caps } } })
      }
      if (method === 'session/options') return reply({ error: { code: -32601, message: 'Method not found' } })
      if (method === 'session/new') {
        const body = payloadPath && fs.existsSync(payloadPath) ? JSON.parse(fs.readFileSync(payloadPath, 'utf8')) : {}
        return reply({ result: { sessionId: 'probe-wire', ...body } })
      }
      if (method === 'session/close') return reply({ result: {} })
      reply({ result: {} })
    })`
  const manifest = {
    id: 'dsh-acp',
    name: 'DeepSeek Harness',
    launch: { command: process.execPath, args: ['-e', script] },
    _meta: {
      'infinite-code': {
        engine: 'dsh',
        protocol: 'acp',
        permission: 'allow',
        mcp: { transport: 'http' },
        capabilities: { http_mcp: true },
      },
    },
  }
  const env = {
    [detectSpecFor(manifest).overrideEnv]: process.execPath,
    ACP_LOG: log,
    ACP_PAYLOAD: sessionPayloadPath,
    ACP_CAPS: JSON.stringify(caps),
    ACP_FAIL_INIT: failInit ? '1' : '0',
  }
  const calls = () => {
    try {
      const raw = readFileSync(log, 'utf8').trim()
      return raw ? raw.split('\n').map(l => JSON.parse(l)) : []
    } catch { return [] }
  }
  return { manifest, env, log, calls, methods: () => calls().map(c => c.method) }
}

test('#161 parseDshYaml & readDshLocalConfig: layered volatile providers, credentials, metadata, and fail-closed errors', t => {
  const dir = makeTempRoot('ic-k161-yaml-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = join(dir, '.dsh')
  mkdirSync(join(dshHome, 'profiles', 'acp'), { recursive: true })

  // Profile patch declares old provider `acme`, plus `!!js` expression and block scalar entry.
  writeFileSync(join(dshHome, 'profiles', 'acp', 'cordis.patch.yml'), [
    '- id: plan-mode',
    '  config:',
    '    section: >',
    "      User's note: don't execute.",
    '- id: deepseek-account',
    '  config:',
    '    desktopPlatform: !!js "ctx.get(\'profileContext\')?.name === \'desktop\'',
    '      ? process.platform',
    '      : null"',
    '- id: acp',
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-flash',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      acme:',
    '        displayName: Acme',
    '        models:',
    '        - id: acme/old',
    "          name: Acme's Old Model",
  ].join('\n') + '\n')

  // Shared home layer overrides `llm-pi-ai.config.providers` wholesale (volatile map semantics).
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(FIVE_DEMO_MODELS))

  // Without DEMO_API_KEY in env or .credentials.yaml, `demo` is tracked as managed but omitted from active models.
  const withoutKey = readDshLocalConfig({ env: { DSH_HOME: dshHome }, home: dir })
  assert.equal(withoutKey.hasConfig, true)
  assert.equal(withoutKey.configFailed, false)
  assert.deepEqual(withoutKey.models, [])
  assert.deepEqual(withoutKey.managedProviders.sort(), ['acme', 'demo'])

  // Nested `.credentials.yaml` satisfies `apiKeyEnv` without exposing values.
  writeFileSync(join(dshHome, '.credentials.yaml'), 'version: 1\nentries:\n  DEMO_API_KEY:\n    value: "placeholder-nonempty"\n')
  const withCredFile = readDshLocalConfig({ env: { DSH_HOME: dshHome }, home: dir })
  assert.equal(withCredFile.configFailed, false)
  assert.equal(withCredFile.models.length, 5)
  assert.equal(withCredFile.models[0].id, '["demo","vendor-a/opus-5.5"]')
  assert.equal(withCredFile.models[0].name, 'Opus 5.5 · Vendor A')
  assert.equal(withCredFile.models[0].provider, 'demo')
  assert.equal(withCredFile.models[0].contextWindow, 1000000)
  assert.deepEqual(withCredFile.models[0].reasoningEfforts, ['off', 'high', 'max'])
  assert.equal(withCredFile.models[3].contextWindow, 256000)
  assert.equal(withCredFile.defaultModelId, '["deepseek-official","deepseek-flash"]')

  // Environment variable also satisfies `apiKeyEnv` when `.credentials.yaml` has empty value.
  writeFileSync(join(dshHome, '.credentials.yaml'), 'entries:\n  DEMO_API_KEY: ""\n')
  assert.equal(hasDshCredential(parseDshYaml('entries:\n  DEMO_API_KEY: ""\n'), 'DEMO_API_KEY'), false)
  const withEnvKey = readDshLocalConfig({ env: { DSH_HOME: dshHome, DEMO_API_KEY: 'env-key' }, home: dir })
  assert.equal(withEnvKey.models.length, 5)

  // `enrichDshModels` fills missing contextWindow for surviving ACP models without adding back removed ones.
  const enriched = enrichDshModels([
    { id: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' },
    { id: '["demo","vendor-a/opus-5.5"]', name: 'Opus 5.5 · Vendor A' },
  ], withEnvKey)
  assert.equal(enriched.length, 2)
  assert.equal(enriched[1].contextWindow, 1000000)
  assert.equal(enriched[0].contextWindow, undefined)

  // Disabled `llm-pi-ai` yields 0 models while keeping `demo` in managedProviders.
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(FIVE_DEMO_MODELS, { disabled: true }))
  const disabledRes = readDshLocalConfig({ env: { DSH_HOME: dshHome, DEMO_API_KEY: 'env-key' }, home: dir })
  assert.equal(disabledRes.configFailed, false)
  assert.deepEqual(disabledRes.models, [])
  assert.ok(disabledRes.managedProviders.includes('demo'))

  // Corrupt YAML fails closed (`configFailed: true`).
  writeFileSync(join(dshHome, 'cordis.patch.yml'), '- id: "unterminated\n')
  const broken = readDshLocalConfig({ env: { DSH_HOME: dshHome, DEMO_API_KEY: 'env-key' }, home: dir })
  assert.equal(broken.configFailed, true)
})

test('#161 dsh-acp automatic discovery never spawns session/new, auto-syncs DSH config edits with throttle, and preserves runtime-only rows', async t => {
  const dir = makeTempRoot('ic-k161-autosync-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = join(dir, '.dsh')
  mkdirSync(join(dshHome, 'profiles', 'acp'), { recursive: true })
  writeFileSync(join(dshHome, '.credentials.yaml'), 'entries:\n  DEMO_API_KEY:\n    value: "demo-secret"\n')
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(FIVE_DEMO_MODELS))

  const fake = createFakeDshManifest(dir)
  const env = { ...fake.env, DSH_HOME: dshHome }
  const reg = { list: () => [fake.manifest], get: id => (id === 'dsh-acp' ? fake.manifest : null), byEngine: e => (e === 'dsh' ? fake.manifest : null) }
  let now = 1000
  const changes = []
  const svc = createHarnessDiscoveryService({
    dataDir: join(dir, 'data'),
    registry: reg,
    workspaceDir: dir,
    env,
    home: dir,
    clock: () => now,
    minReprobeIntervalMs: 60_000,
    log: silentLog,
    onChange: ev => changes.push(ev),
  })
  t.after(() => svc.dispose())

  // 1. Initial non-manual probe reads local 5 models via zero-session path (`initialize` only, NEVER `session/new`).
  const first = await svc.refreshAll()
  assert.equal(first.length, 1)
  assert.deepEqual(fake.methods(), ['initialize'])
  assert.equal(first[0].entry.stage, 'local')
  assert.equal(first[0].entry.state, 'unknown')
  assert.equal(first[0].entry.models.length, 5)
  assert.equal(first[0].entry.models[0].contextWindow, 1000000)

  // 2. Repeated catalog reads and unchanged polls spawn 0 processes.
  assert.equal(svc.getCachedModels({ harness: 'dsh-acp' }).length, 5)
  assert.deepEqual(svc.pollAuthChanges(), [])
  assert.deepEqual(fake.methods(), ['initialize'])

  // 3. Mtime-only touch (identical content) does NOT flip fingerprint or trigger reprobe.
  const fpBefore = authFingerprintFor(fake.manifest, { env, home: dir })
  const future = new Date(Date.now() + 10_000)
  utimesSync(join(dshHome, 'cordis.patch.yml'), future, future)
  assert.equal(authFingerprintFor(fake.manifest, { env, home: dir }), fpBefore)
  now += 120_000
  assert.deepEqual(svc.pollAuthChanges(), [])
  assert.deepEqual(fake.methods(), ['initialize'])

  // 4. Record a runtime-only model (e.g. from deepseek-account) that is NOT in cordis.patch.yml.
  svc.recordExternalModels('dsh-acp', 'dsh', [{ id: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek Flash' }])
  assert.equal(svc.getCachedModels({ harness: 'dsh-acp' }).length, 6)

  // 5. Edit cordis.patch.yml: remove 1 model and add a 6th model -> throttled until minReprobeIntervalMs, then auto-synced!
  const updatedList = [
    ...FIVE_DEMO_MODELS.slice(1),
    { id: 'vendor-e/nova-2', name: 'Nova 2 · Vendor E', contextWindow: 512000, efforts: ['low', 'high'] },
  ]
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(updatedList))
  // Still inside throttle window if we reset clock delta < 60s? No, lastProbeAt was 1000 and now is 121_000 (>= 60_000).
  // First verify immediate admission after window, then verify a second rapid edit IS throttled.
  const triggered = svc.pollAuthChanges()
  assert.deepEqual(triggered, ['dsh-acp'])
  while (svc.isProbing('dsh-acp')) await nextTurn()
  assert.deepEqual(fake.methods(), ['initialize', 'initialize'], 'config change auto-sync never spawns session/new')
  const idsAfterEdit = svc.getCachedModels({ harness: 'dsh-acp' }).map(m => m.id)
  assert.ok(!idsAfterEdit.includes('["demo","vendor-a/opus-5.5"]'), 'removed demo model cleaned automatically')
  assert.ok(idsAfterEdit.includes('["demo","vendor-e/nova-2"]'), 'added demo model appears automatically')
  assert.ok(idsAfterEdit.includes('["deepseek-account","deepseek-flash"]'), 'runtime-only non-local model preserved')

  // 6. Rapid follow-up edit inside `minReprobeIntervalMs` is throttled (no spawn storm).
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(updatedList.slice(0, 2)))
  now += 10_000
  assert.deepEqual(svc.pollAuthChanges(), [], 'throttled within minReprobeIntervalMs')
  assert.deepEqual(fake.methods(), ['initialize', 'initialize'])

  // 7. Corrupting cordis.patch.yml mid-edit preserves last valid cached catalog.
  writeFileSync(join(dshHome, 'cordis.patch.yml'), '- id: "broken\n')
  now += 60_000
  assert.deepEqual(svc.pollAuthChanges(), ['dsh-acp'])
  while (svc.isProbing('dsh-acp')) await nextTurn()
  assert.deepEqual(svc.getCachedModels({ harness: 'dsh-acp' }).map(m => m.id), idsAfterEdit, 'corrupt YAML keeps previous valid catalog')

  // 8. Deleting cordis.patch.yml cleans local demo models while keeping runtime-only deepseek-account row.
  unlinkSync(join(dshHome, 'cordis.patch.yml'))
  now += 60_000
  assert.deepEqual(svc.pollAuthChanges(), ['dsh-acp'])
  while (svc.isProbing('dsh-acp')) await nextTurn()
  assert.deepEqual(svc.getCachedModels({ harness: 'dsh-acp' }).map(m => m.id), ['["deepseek-account","deepseek-flash"]'])

  // 9. Restarting service after offline cordis.patch.yml creation detects drift on watch poll.
  svc.dispose()
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(FIVE_DEMO_MODELS.slice(0, 3)))
  const svc2 = createHarnessDiscoveryService({
    dataDir: join(dir, 'data'),
    registry: reg,
    workspaceDir: dir,
    env,
    home: dir,
    clock: () => now + 60_000,
    minReprobeIntervalMs: 60_000,
    log: silentLog,
  })
  t.after(() => svc2.dispose())
  assert.deepEqual(svc2.pollAuthChanges(), ['dsh-acp'], 'watch-only restart detects offline DSH config drift')
  while (svc2.isProbing('dsh-acp')) await nextTurn()
  const afterRestart = svc2.getCachedModels({ harness: 'dsh-acp' }).map(m => m.id)
  assert.equal(afterRestart.length, 4)
  assert.ok(afterRestart.includes('["deepseek-account","deepseek-flash"]'))
  assert.ok(afterRestart.includes('["demo","vendor-a/opus-5.5"]'))
})

test('#161 authoritative refresh-harnesses cleans stale deepseek-v4-flash without stale adapter.models resurrection, and failure/empty preserves cache', async t => {
  const dir = makeTempRoot('ic-k161-cleanup-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = join(dir, '.dsh')
  mkdirSync(join(dshHome, 'profiles', 'acp'), { recursive: true })
  writeFileSync(join(dshHome, '.credentials.yaml'), 'entries:\n  DEMO_API_KEY:\n    value: "demo-secret"\n')
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(FIVE_DEMO_MODELS))

  const payloadPath = join(dir, 'dsh-session-payload.json')
  const freshPayload = {
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: '["deepseek-official","deepseek-flash"]',
        options: [
          { group: 'deepseek-official', options: [{ value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' }] },
          { group: 'demo', options: FIVE_DEMO_MODELS.map(m => ({ value: JSON.stringify(['demo', m.id]), name: m.name })) },
        ],
      },
      { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: ['off', 'low', 'high', 'max'] },
    ],
  }
  writeFileSync(payloadPath, JSON.stringify(freshPayload))

  const fake = createFakeDshManifest(dir, { sessionPayloadPath: payloadPath })
  const env = { ...fake.env, DSH_HOME: dshHome }
  const reg = { list: () => [fake.manifest], get: id => (id === 'dsh-acp' ? fake.manifest : null), byEngine: e => (e === 'dsh' ? fake.manifest : null) }

  // Seed persisted cache with stale `deepseek-official/deepseek-v4-flash`.
  const dataDir = join(dir, 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'model-catalog-cache.json'), JSON.stringify({
    version: 3,
    updatedAt: 100,
    entries: {
      'dsh-acp': {
        state: 'available',
        stage: 'discovery',
        checkedAt: 100,
        authFingerprint: 'old-fp',
        binaryPath: process.execPath,
        models: [
          { id: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash', harness: 'dsh-acp', engine: 'dsh', provider: 'deepseek-official' },
          { id: '["demo","stale/removed"]', name: 'Removed Model', harness: 'dsh-acp', engine: 'dsh', provider: 'demo' },
        ],
      },
    },
  }))

  // Live adapter still holds old session's `lastModels` including stale `deepseek-v4-flash`!
  const staleAdapter = createAcpAdapter({
    manifest: fake.manifest,
    log: silentLog,
    env,
    clientFactory: () => ({
      running: true, async start() {}, async dispose() {}, notify() {},
      async initialize() { return { agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } } } },
      async request(method) {
        if (method === 'session/new') {
          return {
            sessionId: 'old-wire',
            configOptions: [{
              id: 'model',
              category: 'model',
              currentValue: '["deepseek-official","deepseek-v4-flash"]',
              options: [
                { group: 'deepseek-official', options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' }] },
                { group: 'demo', options: [{ value: '["demo","stale/removed"]', name: 'Removed Model' }] },
              ],
            }],
          }
        }
        return {}
      },
    }),
  })
  t.after(() => staleAdapter.dispose())
  // Populate `staleAdapter.models` before creating core (simulating an old live session before refresh).
  await staleAdapter.createSession({ sessionId: 'old-session' })
  assert.ok(staleAdapter.models.some(m => m.id === '["deepseek-official","deepseek-v4-flash"]'))

  let now = 5000
  let mode = 'normal'
  const core = createCoreEngine({
    dataDir,
    registry: reg,
    workspaceDir: dir,
    adapters: new Map([['dsh', staleAdapter]]),
    discoveryEnv: env,
    discoveryHome: dir,
    clock: () => now,
    log: silentLog,
    discoverHarnessFn: async (manifest, opts) => {
      if (mode === 'error') return { ok: false, state: 'error', reason: 'probe timed out', stage: 'discovery', models: [] }
      if (mode === 'empty') return { ok: true, state: 'available', reason: '', stage: 'discovery', models: [] }
      return probeHarnessCatalog(manifest, opts)
    },
  })
  t.after(() => core.dispose())

  // 1. Authoritative manual refresh cleans stale `deepseek-v4-flash` and `stale/removed`.
  const refreshed = await core.dispatchRpc('refresh-harnesses', { harness: 'dsh-acp', force: true })
  const refreshedIds = refreshed.models.map(m => m.id)
  assert.equal(refreshedIds.length, 6)
  assert.ok(!refreshedIds.includes('["deepseek-official","deepseek-v4-flash"]'), 'stale deepseek-v4-flash removed')
  assert.ok(!refreshedIds.includes('["demo","stale/removed"]'), 'removed custom model cleaned')
  assert.ok(refreshedIds.includes('["deepseek-official","deepseek-flash"]'))
  assert.equal(refreshed.models.find(m => m.id === '["demo","vendor-a/opus-5.5"]')?.contextWindow, 1000000, 'enriched from cordis.patch.yml')

  // 2. Subsequent `get-model-catalog` (no refresh) must NOT resurrect stale rows from `staleAdapter.models`.
  const afterGet = await core.dispatchRpc('get-model-catalog', { harness: 'dsh-acp' })
  assert.deepEqual(afterGet.models.map(m => m.id), refreshedIds)
  assert.equal(afterGet.harnesses.find(h => h.id === 'dsh-acp')?.status?.modelCount, 6)

  // 3. Disk cache also has zero stale rows.
  const disk = JSON.parse(readFileSync(join(dataDir, 'model-catalog-cache.json'), 'utf8'))
  assert.deepEqual(disk.entries['dsh-acp'].models.map(m => m.id), refreshedIds)

  // 4. Probe failure/timeout preserves last valid cached catalog (never clears!).
  now += 2000
  mode = 'error'
  const onError = await core.dispatchRpc('refresh-harnesses', { harness: 'dsh-acp', force: true })
  assert.deepEqual(onError.models.map(m => m.id), refreshedIds, 'error/timeout preserves previous catalog')

  // 5. Empty authoritative probe `models: []` also preserves last valid cached catalog.
  now += 2000
  mode = 'empty'
  const onEmpty = await core.dispatchRpc('refresh-harnesses', { harness: 'dsh-acp', force: true })
  assert.deepEqual(onEmpty.models.map(m => m.id), refreshedIds, 'empty result preserves previous catalog')
})

test('#161 first real ACP session auto-caches catalog and cleans stale rows; older dsh process cannot overwrite newer cordis.patch.yml', async t => {
  const dir = makeTempRoot('ic-k161-session-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = join(dir, '.dsh')
  mkdirSync(join(dshHome, 'profiles', 'acp'), { recursive: true })
  writeFileSync(join(dshHome, '.credentials.yaml'), 'entries:\n  DEMO_API_KEY:\n    value: "demo-secret"\n')
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml(FIVE_DEMO_MODELS.slice(0, 2)))

  const fake = createFakeDshManifest(dir)
  const env = { ...fake.env, DSH_HOME: dshHome }
  const reg = { list: () => [fake.manifest], get: id => (id === 'dsh-acp' ? fake.manifest : null), byEngine: e => (e === 'dsh' ? fake.manifest : null) }
  const dataDir = join(dir, 'data')
  mkdirSync(dataDir, { recursive: true })

  // Seed disk cache with an outdated row before the first real session runs.
  writeFileSync(join(dataDir, 'model-catalog-cache.json'), JSON.stringify({
    version: 3,
    updatedAt: 50,
    entries: {
      'dsh-acp': {
        state: 'unknown',
        stage: 'runtime',
        checkedAt: 0,
        authFingerprint: '',
        binaryPath: process.execPath,
        models: [
          { id: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash', harness: 'dsh-acp', engine: 'dsh', provider: 'deepseek-official' },
        ],
      },
    },
  }))

  let sessionOptions = [
    { group: 'deepseek-official', options: [{ value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' }] },
    { group: 'deepseek-account', options: [{ value: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek Flash' }] },
    { group: 'demo', options: FIVE_DEMO_MODELS.slice(0, 2).map(m => ({ value: JSON.stringify(['demo', m.id]), name: m.name })) },
  ]
  const adapter = createAcpAdapter({
    manifest: fake.manifest,
    log: silentLog,
    env,
    clientFactory: () => ({
      running: true, async start() {}, async dispose() {}, notify() {},
      async initialize() { return { agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } } } },
      async request(method) {
        if (method === 'session/new') {
          return {
            sessionId: 'live-wire-' + Math.random(),
            configOptions: [{
              id: 'model',
              category: 'model',
              currentValue: '["deepseek-official","deepseek-flash"]',
              options: sessionOptions,
            }],
          }
        }
        return {}
      },
    }),
  })
  t.after(() => adapter.dispose())

  let now = 1000
  const events = []
  const core = createCoreEngine({
    dataDir,
    registry: reg,
    workspaceDir: dir,
    adapters: new Map([['dsh', adapter]]),
    discoveryEnv: env,
    discoveryHome: dir,
    clock: () => now,
    log: silentLog,
    emitEvent: (type, payload) => events.push({ type, payload }),
  })
  t.after(() => core.dispose())

  // 1. Opening first real ACP session automatically writes catalog to disk cache & emits core.harnesses.updated.
  await adapter.createSession({ sessionId: 'topic-1', modelConfig: { model: '["deepseek-official","deepseek-flash"]' } })
  const catalog1 = await core.dispatchRpc('get-model-catalog', { harness: 'dsh-acp' })
  const ids1 = catalog1.models.map(m => m.id)
  assert.equal(ids1.length, 4)
  assert.ok(!ids1.includes('["deepseek-official","deepseek-v4-flash"]'), 'first real session cleans stale cached row')
  assert.ok(ids1.includes('["deepseek-account","deepseek-flash"]'))
  assert.equal(catalog1.models.find(m => m.id === '["demo","vendor-a/opus-5.5"]')?.contextWindow, 1000000)
  assert.ok(events.some(e => e.type === 'core.harnesses.updated' && e.payload.harnessId === 'dsh-acp'))
  const disk1 = JSON.parse(readFileSync(join(dataDir, 'model-catalog-cache.json'), 'utf8'))
  assert.deepEqual(disk1.entries['dsh-acp'].models.map(m => m.id), ids1)

  // 2. Now user edits cordis.patch.yml to replace m0 with m2 while the old dsh process is still running.
  writeFileSync(join(dshHome, 'cordis.patch.yml'), demoPatchYaml([FIVE_DEMO_MODELS[1], FIVE_DEMO_MODELS[2]]))
  now += 400_000
  // Non-manual local refresh picks up the edited cordis.patch.yml (adds m2, removes m0, keeps deepseek-account).
  await core.dispatchRpc('get-model-catalog', { harness: 'dsh-acp', refresh: true })
  const afterLocal = (await core.dispatchRpc('get-model-catalog', { harness: 'dsh-acp' })).models.map(m => m.id)
  assert.ok(!afterLocal.includes('["demo","vendor-a/opus-5.5"]'))
  assert.ok(afterLocal.includes('["demo","vendor-b/opus-5-5"]'))
  assert.ok(afterLocal.includes('["deepseek-account","deepseek-flash"]'))

  // 3. Another session opens on the OLD already-running dsh process (stale spawn authFingerprint):
  // it must NOT resurrect removed m0 or wipe newly added m2!
  await adapter.createSession({ sessionId: 'topic-2', modelConfig: { model: '["deepseek-official","deepseek-flash"]' } })
  const afterStaleProc = (await core.dispatchRpc('get-model-catalog', { harness: 'dsh-acp' })).models.map(m => m.id)
  assert.ok(!afterStaleProc.includes('["demo","vendor-a/opus-5.5"]'), 'stale process cannot resurrect removed local model')
  assert.ok(afterStaleProc.includes('["demo","vendor-b/opus-5-5"]'), 'stale process cannot erase newly added local model')
  assert.ok(afterStaleProc.includes('["deepseek-account","deepseek-flash"]'))
})

test('#161 mergeDshLocalCatalog pure unit invariants and non-dsh ACP harnesses unaffected', async t => {
  const merged = mergeDshLocalCatalog({
    previous: [
      { id: '["deepseek-account","deepseek-flash"]', provider: 'deepseek-account', name: 'DeepSeek Flash' },
      { id: '["demo","old-1"]', provider: 'demo', name: 'Old 1', reasoningEfforts: ['high'] },
      { id: '["demo","keep-1"]', provider: 'demo', name: 'Keep 1', reasoningEfforts: ['low', 'high'], contextWindow: 128000 },
    ],
    prevLocalIds: ['["demo","old-1"]', '["demo","keep-1"]'],
    prevLocalProviders: ['demo'],
    localModels: [
      { id: '["demo","keep-1"]', provider: 'demo', name: 'Keep 1 Updated' },
      { id: '["demo","new-2"]', provider: 'demo', name: 'New 2', contextWindow: 512000 },
    ],
    managedProviders: ['demo'],
    configFailed: false,
  })
  assert.deepEqual(merged.models.map(m => m.id), [
    '["deepseek-account","deepseek-flash"]',
    '["demo","keep-1"]',
    '["demo","new-2"]',
  ])
  assert.deepEqual(merged.models[1].reasoningEfforts, ['low', 'high'], 'surviving local model carries cached efforts when omitted')
  assert.equal(merged.models[1].contextWindow, 128000)
  assert.deepEqual(merged.localIds, ['["demo","keep-1"]', '["demo","new-2"]'])
  assert.deepEqual(merged.localProviders, ['demo'])

  // Config failure preserves everything untouched.
  const failed = mergeDshLocalCatalog({
    previous: merged.models,
    prevLocalIds: merged.localIds,
    prevLocalProviders: merged.localProviders,
    localModels: [],
    managedProviders: [],
    configFailed: true,
  })
  assert.deepEqual(failed.models, merged.models)
  assert.deepEqual(failed.localIds, merged.localIds)
  assert.deepEqual(failed.localProviders, merged.localProviders)

  // Non-dsh ACP harness without session/options still never opens session/new on non-manual discovery,
  // preserves runtime-learned models across preview/empty probes, and cleans stale rows on manual refresh.
  const dir = makeTempRoot('ic-k161-kimi-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const kimiManifest = structuredClone(registry.get('kimi-acp'))
  const log = join(dir, 'kimi-calls.jsonl')
  let returnEmpty = false
  const script = `
    const fs = require('node:fs')
    const readline = require('node:readline')
    readline.createInterface({ input: process.stdin }).on('line', line => {
      fs.appendFileSync(process.env.KIMI_LOG, line + '\\n')
      const { id, method } = JSON.parse(line)
      const reply = body => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }))
      if (method === 'initialize') return reply({ result: { agentCapabilities: { sessionCapabilities: { close: {} } } } })
      if (method === 'session/new') {
        const opts = fs.existsSync(process.env.KIMI_EMPTY) ? [] : [{ id: 'model', currentValue: 'kimi-new', options: [{ value: 'kimi-new', name: 'Kimi New' }] }]
        return reply({ result: { sessionId: 'k-wire', configOptions: opts } })
      }
      reply({ result: {} })
    })`
  kimiManifest.launch = { command: process.execPath, args: ['-e', script] }
  const emptyMarker = join(dir, 'empty')
  const env = { [detectSpecFor(kimiManifest).overrideEnv]: process.execPath, KIMI_LOG: log, KIMI_EMPTY: emptyMarker }
  let now = 100
  const svc = createHarnessDiscoveryService({
    dataDir: join(dir, 'data'),
    registry: { list: () => [kimiManifest], get: () => kimiManifest, byEngine: () => kimiManifest },
    workspaceDir: dir,
    env,
    home: dir,
    clock: () => now,
    log: silentLog,
  })
  t.after(() => svc.dispose())
  svc.recordExternalModels('kimi-acp', 'kimi', [{ id: 'kimi-old' }])
  await svc.refreshAll()
  const methods1 = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l).method)
  assert.deepEqual(methods1, ['initialize'])
  assert.deepEqual(svc.getCachedModels().map(m => m.id), ['kimi-old'])

  // Authoritative manual refresh cleans `kimi-old` and installs `kimi-new`.
  await svc.refreshOne('kimi-acp', { force: true })
  assert.deepEqual(svc.getCachedModels().map(m => m.id), ['kimi-new'])

  // Empty manual refresh preserves `kimi-new` rather than clearing catalog.
  writeFileSync(emptyMarker, '1')
  now += 2000
  await svc.refreshOne('kimi-acp', { force: true })
  assert.deepEqual(svc.getCachedModels().map(m => m.id), ['kimi-new'])
})

test('#161 live config_option_update notification updates ACP catalog and emits onCatalog', async t => {
  const manifest = {
    id: 'dsh-acp',
    name: 'DeepSeek Harness',
    launch: { command: process.execPath },
    _meta: { 'infinite-code': { engine: 'dsh', protocol: 'acp', permission: 'allow', mcp: { transport: 'http' } } },
  }
  let notifyFn
  const adapter = createAcpAdapter({
    manifest,
    log: silentLog,
    clientFactory: ({ onNotification }) => {
      notifyFn = onNotification
      return {
        running: true, async start() {}, async dispose() {}, notify() {},
        async initialize() { return { agentCapabilities: { mcpCapabilities: { http: true } } } },
        async request(method) {
          if (method === 'session/new') {
            return {
              sessionId: 'wire-1',
              configOptions: [{
                id: 'model', category: 'model', currentValue: '["demo","m1"]',
                options: [{ group: 'demo', options: [{ value: '["demo","m1"]', name: 'M1' }] }],
              }],
            }
          }
          return {}
        },
      }
    },
  })
  t.after(() => adapter.dispose())
  const reports = []
  const unsub = adapter.onCatalog(r => reports.push(r))
  t.after(() => unsub())

  await adapter.createSession({ sessionId: 's1', modelConfig: { model: '["demo","m1"]' } })
  assert.equal(reports.length, 1)
  assert.deepEqual(reports[0].models.map(m => m.id), ['["demo","m1"]'])

  notifyFn('session/update', {
    sessionId: 'wire-1',
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [{
        id: 'model', category: 'model', currentValue: '["demo","m2"]',
        options: [{ group: 'demo', options: [{ value: '["demo","m2"]', name: 'M2' }] }],
      }],
    },
  })
  assert.equal(reports.length, 2)
  assert.deepEqual(reports[1].models.map(m => m.id), ['["demo","m2"]'])
  assert.deepEqual(adapter.models.map(m => m.id), ['["demo","m2"]'])
})
