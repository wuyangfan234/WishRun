// @tier integration @area engine
// Hermetic tests for native harness binary detection, credential-change auto-activation,
// zero-token per-harness model discovery parsers & disk cache, and catalog direct topic selection.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { stubCli } from './helpers/spawn-env.mjs'
import { fakeHermes, NO_PYTHON, ordinaryIdentity, ordinaryRow, PYTHON3, runtimeLookup } from './helpers/fake-hermes-runtime.mjs'
import { dirname, join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { authFingerprintFor, authSnapshotFor, DETECT_SPECS, hermesProfileId, readDiscoveryFile, resolveHermesDiscoveryHome, resolveNativeBinary } from '../src/harness/detect-specs.mjs'
import { hermesBinaryId, hermesInstallVersion } from '../src/harness/hermes-version.mjs'
import { blake2b, composeNamedCatalog, declaredModelIds, hermesEndpointFingerprint, hermesNativeEndpoint, hermesRowTier } from '../src/harness/hermes-custom-models.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { splitAcpVariant } from '../src/harness/acp/model-options.mjs'
import { effortOptionsForModel } from '../frontend/src/lib/model-picker.js'
import { createAcpAdapter, extractSessionModelMeta } from '../src/harness/acp/adapter.mjs'
import { flattenAcpConfigOptions, harnessStatus } from '../src/harness/status.mjs'
import { formatConfigLabel } from '../src/core/failover.mjs'
import {
  acceptRuntimeReport,
  createHarnessDiscoveryService,
  HERMES_STALE_RETAIN_MS,
  parseAcpSessionModels,
  parseClaudeInitModels,
  parseCodexModelsList,
  parseCursorModelsOutput,
  parseOpencodeModelsPayload,
  probeHarnessCatalog,
  retainHermesRows,
} from '../src/harness/model-discovery.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const silentLog = { info() {}, warn() {}, error() {} }

// #131 A Hermes launcher that answers nothing but the runtime lookup, so ordinary cache rows are judged
// by the Hermes v1.0.4 rules. Without python3 the plain stub leaves every row unjudged.
function hermesStub(dir, name = 'hermes') {
  return PYTHON3 ? fakeHermes(dir, { name }) : stubCli(dir, name)
}

// A poll can start a local scan that judges rows in a child process. Wait until it has finished.
async function settle(svc, id = 'hermes-acp') {
  await nextTurn()
  while (svc.isProbing(id)) await new Promise(resolve => setImmediate(resolve))
}

function withTemp(fn) {
  return async t => {
    const dir = makeTempRoot('ic-discovery-')
    try { await fn(dir, t) } finally { rmSync(dir, { recursive: true, force: true }) }
  }
}

test('resolveNativeBinary & harnessStatus: npx-distributed harness without native CLI reports not-installed', withTemp(async dir => {
  const bin = join(dir, 'bin')
  const npx = stubCli(bin, 'npx')
  const claudeManifest = createHarnessRegistry().get('claude-acp')
  const missing = harnessStatus({ manifest: claudeManifest, adapter: { health: () => ({ state: 'unknown' }) }, PATH: bin, env: {} })
  assert.equal(missing.state, 'not-installed')
  assert.equal(missing.installed, false)
  assert.match(missing.reason, /claude/)

  assert.equal(missing.canProbePackage, true)
  const launched = harnessStatus({
    manifest: claudeManifest, PATH: bin, env: {},
    adapter: { health: () => ({ state: 'available', stage: 'session/prompt', at: 42 }) },
    discovery: { state: 'not-installed', stage: 'detect', checkedAt: 99 },
  })
  assert.equal(launched.state, 'available')
  assert.equal(launched.installed, true)
  assert.equal(launched.binaryPath, npx)

  // Once the native binary exists (or override env points to it), harness becomes installed.
  const customBin = stubCli(join(dir, 'custom'), 'claude')
  const byEnv = resolveNativeBinary(claudeManifest, { PATH: bin, env: { INFINITE_CODE_CLAUDE_BIN: customBin } })
  assert.equal(byEnv.found, true)
  assert.equal(byEnv.path, customBin)

  const present = harnessStatus({
    manifest: claudeManifest,
    adapter: { health: () => ({ state: 'unknown' }) },
    PATH: bin,
    env: { INFINITE_CODE_CLAUDE_BIN: customBin },
    discovery: { state: 'available', stage: 'discovery', checkedAt: 42, models: [{ id: 'claude-sonnet-5-5' }] },
  })
  assert.equal(present.state, 'available')
  assert.equal(present.installed, true)
  assert.equal(present.modelCount, 1)

  // Live adapter health always takes precedence over cached discovery state.
  const authFailed = harnessStatus({
    manifest: claudeManifest,
    adapter: { health: () => ({ state: 'needs-auth', reason: 'expired', stage: 'session/prompt', at: 99 }) },
    PATH: bin,
    env: { INFINITE_CODE_CLAUDE_BIN: customBin },
    discovery: { state: 'available', stage: 'discovery', checkedAt: 42, models: [{ id: 'claude-sonnet-5-5' }] },
  })
  assert.equal(authFailed.state, 'needs-auth')
  assert.equal(authFailed.reason, 'expired')
}))

test('DETECT_SPECS covers all 17 built-in harnesses', () => {
  assert.equal(Object.keys(DETECT_SPECS).length, 17)
})

test('model output parsers normalize full metadata per CLI format', () => {
  const claude = parseClaudeInitModels([
    { value: 'default', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Default', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'opus', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'claude-opus-5-5', supportedEffortLevels: ['low', 'medium', 'high'] },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5[200k]', displayName: 'claude-sonnet-5-5', supportedEffortLevels: ['low', 'medium', 'high'] },
  ], { harness: 'claude-acp', engine: 'claude-code' })
  assert.equal(claude.length, 2)
  assert.equal(claude[0].id, 'claude-opus-5-5[1m]')
  assert.equal(claude[0].contextWindow, 1_000_000)
  assert.equal(claude[0].isDefault, true)
  assert.deepEqual(claude[1].contextWindow, 200_000)

  const codex = parseCodexModelsList([
    { id: 'gpt-5.5', model: 'gpt-5.5', hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }] },
    { id: 'internal-hidden', hidden: true },
    { id: 'legacy-hide', visibility: 'hide' },
  ], { harness: 'codex-acp', engine: 'codex' })
  assert.equal(codex.length, 1)
  assert.deepEqual(codex[0].reasoningEfforts, ['low', 'xhigh'])
  assert.equal(codex[0].isDefault, true)
  assert.deepEqual(parseCodexModelsList([' model-a ', '  '], {}).map(m => m.id), ['model-a'])

  const cursor = parseCursorModelsOutput('\u001b[1mAvailable models:\u001b[0m\nclaude-4-sonnet - Claude 4 Sonnet (default)\ngpt-5 - GPT 5\n', { harness: 'cursor-cli', engine: 'cursor' })
  assert.equal(cursor.length, 2)
  assert.equal(cursor[0].isDefault, true)

  const opencode = parseOpencodeModelsPayload({
    providers: [{ id: 'anthropic', models: { 'claude-sonnet': { id: 'claude-sonnet', name: 'Claude Sonnet', limit: { context: 200000 }, variants: { low: {}, high: {} } } } }],
  }, { harness: 'opencode-acp', engine: 'opencode' })
  assert.equal(opencode.length, 1)
  assert.equal(opencode[0].id, 'anthropic/claude-sonnet')
  assert.deepEqual(opencode[0].reasoningEfforts, ['low', 'high'])
  assert.equal(opencode[0].contextWindow, 200000)

  const acp = parseAcpSessionModels({
    models: { currentModelId: 'xai:grok-4', availableModels: [{ modelId: 'xai:grok-4', name: 'Grok 4' }] },
    configOptions: [{ id: 'reasoning_effort', options: [{ value: 'medium' }, { value: 'high' }] }],
  }, { harness: 'hermes-acp', engine: 'hermes' })
  assert.equal(acp.length, 1)
  assert.equal(acp[0].isDefault, true)
  assert.deepEqual(acp[0].reasoningEfforts, ['medium', 'high'])

  // Grouped ACP SessionConfigOptionGroup payload (real shape emitted by `dsh --profile acp`).
  const dshPayload = {
    configOptions: [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: '["deepseek-official","deepseek-v4-flash"]',
        options: [
          {
            group: 'deepseek-official',
            name: 'DeepSeek',
            options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' }],
          },
          {
            group: 'deepseek-account',
            name: 'DeepSeek Account',
            options: [
              { value: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
              { value: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro', description: 'Flagship' },
            ],
          },
        ],
      },
      {
        id: 'reasoning_effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [{ value: 'off' }, { value: 'low' }, { value: 'high' }, { value: 'max' }],
      },
    ],
  }
  const dshModels = parseAcpSessionModels(dshPayload, { harness: 'dsh-acp', engine: 'dsh' })
  assert.equal(dshModels.length, 3)
  assert.equal(dshModels[1].isDefault, true)
  assert.equal(dshModels[0].isDefault, undefined)
  const withKey = parseAcpSessionModels(dshPayload, { engine: 'dsh' }, { hasApiKey: true })
  assert.equal(withKey[0].isDefault, true)
  assert.equal(dshModels[0].provider, 'deepseek-official')
  assert.equal(dshModels[2].id, '["deepseek-account","deepseek-v4-pro"]')
  assert.equal(dshModels[2].name, 'DeepSeek-V4-Pro')
  assert.equal(dshModels[2].provider, 'deepseek-account')
  assert.deepEqual(dshModels[2].reasoningEfforts, ['off', 'low', 'high', 'max'])
  assert.equal(flattenAcpConfigOptions(dshPayload.configOptions[0].options).length, 3)
  assert.equal(extractSessionModelMeta(dshPayload).models.length, 3)
})

test('Hermes and Codex fingerprints ignore touches, usage counters and cache refreshes but detect real edits', withTemp(async dir => {
  for (const id of ['hermes-acp', 'codex-acp']) {
    const home = join(dir, id)
    mkdirSync(home)
    const env = { HERMES_HOME: home, CODEX_HOME: home }
    const fingerprint = () => authFingerprintFor({ id }, { env })
    const auth = join(home, 'auth.json')
    const hermes = id === 'hermes-acp'
    const cache = join(home, hermes ? 'provider_models_cache.json' : 'models_cache.json')
    const saveAuth = (value, tick) => writeFileSync(auth, JSON.stringify({
      updated_at: tick, last_refresh: tick, credential_pool: { example: [{
        request_count: tick, last_used_at: tick, last_status_at: tick,
        account: tick === 1 ? { value, enabled: true } : { enabled: true, value },
      }] },
    }))
    const saveCache = (model, tick) => writeFileSync(cache, JSON.stringify(hermes
      ? { example: { at: tick, fp: String(tick), models: [model] } }
      : { fetched_at: tick, etag: String(tick), models: [{ slug: model }] }))
    saveAuth('example-a', 1)
    saveCache('model-a', 1)
    const first = fingerprint()
    for (const p of [auth, cache]) utimesSync(p, 100, 100)
    assert.equal(fingerprint(), first)
    saveAuth('example-a', 2)
    saveCache('model-a', 2)
    for (const p of [auth, cache]) utimesSync(p, 100, 100)
    assert.equal(fingerprint(), first)
    saveAuth('example-b', 2)
    utimesSync(auth, 100, 100)
    const changed = fingerprint()
    assert.notEqual(changed, first)
    saveCache('model-b', 2)
    utimesSync(cache, 100, 100)
    assert.notEqual(fingerprint(), changed)
    assert.doesNotMatch(fingerprint(), /example|model/)
    if (hermes) {
      for (const file of ['config.yaml', '.env']) {
        const path = join(home, file)
        writeFileSync(path, 'example-a')
        const original = fingerprint()
        utimesSync(path, 100, 100)
        assert.equal(fingerprint(), original)
        writeFileSync(path, 'example-b')
        utimesSync(path, 100, 100)
        assert.notEqual(fingerprint(), original)
      }
    } else {
      writeFileSync(cache, JSON.stringify({ models: ['model-a'] }))
      assert.equal(fingerprint(), changed)
      writeFileSync(cache, JSON.stringify({ models: ['model-b'] }))
      assert.notEqual(fingerprint(), changed)
    }
  }
}))

test('content fingerprints distinguish missing, exactly 8 MiB and oversized files without using mtime', withTemp(async dir => {
  const limit = 8 * 1024 * 1024
  const env = { HERMES_HOME: dir, CODEX_HOME: dir }
  for (const [id, name] of [['hermes-acp', '.env'], ['codex-acp', 'models_cache.json']]) {
    const file = join(dir, name)
    const fingerprint = () => authFingerprintFor({ id }, { env, home: dir })
    const missing = fingerprint()
    const bytes = Buffer.alloc(limit, 97)
    writeFileSync(file, bytes)
    assert.equal(readDiscoveryFile(file).length, limit)
    const exact = fingerprint()
    bytes[limit - 1]++
    writeFileSync(file, bytes)
    assert.notEqual(fingerprint(), exact)
    writeFileSync(file, Buffer.alloc(limit + 1))
    const oversized = fingerprint()
    assert.notEqual(oversized, missing)
    assert.notEqual(oversized, exact)
    writeFileSync(file, Buffer.alloc(limit + 1, 98))
    assert.equal(fingerprint(), oversized, 'same-size oversized rewrites must not be hashed')
    assert.ok(readDiscoveryFile(file) === null, 'oversized files are not returned to catalog readers')
    utimesSync(file, 100, 100)
    assert.equal(fingerprint(), oversized)
    writeFileSync(file, Buffer.alloc(limit + 2))
    assert.notEqual(fingerprint(), oversized)
    rmSync(file)
    assert.equal(fingerprint(), missing)
  }
}))

test('discovery keeps the checked file across atomic replacement and bounds reads even if it grows', withTemp(async (dir, t) => {
  const file = join(dir, 'auth.json')
  const replacement = join(dir, 'replacement')
  const limit = 8 * 1024 * 1024
  const fingerprint = () => authFingerprintFor({ id: 'codex-acp' }, { env: { CODEX_HOME: dir } })
  writeFileSync(file, 'false')
  writeFileSync(replacement, Buffer.alloc(limit + 1))
  const original = fingerprint()
  const { fstatSync, readSync } = fs
  let fd
  let checkedTarget
  let readTarget
  let bytesRead = 0
  let failRead = false
  let afterCheck = () => fs.renameSync(replacement, file)
  // Swap the path immediately after the size check, including for the old path-based reader.
  for (const method of ['statSync', 'fstatSync']) {
    const stat = fs[method]
    t.mock.method(fs, method, (target, ...args) => {
      const result = stat(target, ...args)
      if (method === 'fstatSync') fd = target
      if (afterCheck && result.size === 5 && (target === file || target === fd)) {
        checkedTarget = target
        const change = afterCheck
        afterCheck = null
        change()
      }
      return result
    })
  }
  t.mock.method(fs, 'readSync', (...args) => {
    if (failRead) throw new Error('simulated read failure')
    readTarget = args[0]
    const n = readSync(...args)
    bytesRead += n
    return n
  })
  syncBuiltinESMExports()
  try {
    assert.equal(fingerprint(), original, 'an atomic replacement must wait for the next sample')
    assert.equal(afterCheck, null)
    assert.equal(checkedTarget, readTarget, 'check and read must use the same descriptor')
    assert.equal(bytesRead, 5)
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })
    const oversized = fingerprint()
    assert.notEqual(oversized, original)
    assert.equal(bytesRead, 5, 'no read on an oversized file')
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })

    writeFileSync(file, 'false')
    afterCheck = () => fs.truncateSync(file, limit + 1)
    bytesRead = 0
    assert.equal(fingerprint(), oversized, 'discard a partial snapshot after in-place growth')
    assert.equal(afterCheck, null)
    assert.ok(bytesRead <= 5, 'read at most the checked length')
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })

    writeFileSync(file, 'false')
    failRead = true
    assert.throws(() => readDiscoveryFile(file), /simulated read failure/)
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
}))

test('Hermes session effort groups fill gaps without overriding model choices or guessing from currentValue', () => {
  const models = { availableModels: [{ modelId: 'a' }, { modelId: 'b', reasoningEfforts: ['low'] }, { modelId: 'c' }] }
  const effort = { category: 'thought_level', currentValue: 'high' }
  const read = options => extractSessionModelMeta({ models, configOptions: [
    { ...effort, options }, { id: 'model', options: [{ value: 'c', supportedReasoningEfforts: ['none'] }] },
  ] }, 'hermes').models
  assert.equal(read([])[0].reasoningEfforts, undefined)
  assert.deepEqual(read([{ group: 'levels', options: ['default', 'HIGH', { value: 'high' }, 'ultra'] }])
    .map(m => m.reasoningEfforts), [['default', 'high', 'ultra'], ['low'], ['none']])
})

function useHermesHome(t, dir) {
  const saved = process.env.HERMES_HOME
  process.env.HERMES_HOME = dir
  t.after(() => {
    if (saved === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = saved
  })
}

test('Hermes session/new enriches the next get-model-catalog and persists picker choices without refresh', withTemp(async (dir, t) => {
  useHermesHome(t, dir)
  // #137 Discovery records reports only from the installed Hermes. Install the process this adapter launches.
  useHermesBin(t, process.execPath)
  const manifest = createHarnessRegistry().get('hermes-acp')
  const registry = { list: () => [manifest], get: id => id === manifest.id ? manifest : null }
  const id = 'example:alpha'
  const adapter = createAcpAdapter({ log: silentLog, manifest: { ...manifest, launch: {
    command: process.execPath, args: [join(import.meta.dirname, 'fixtures/fake-acp-agent.mjs')],
    env: { FAKE_ACP_EFFORT: '1', FAKE_ACP_MODELS: JSON.stringify({ currentModelId: id, availableModels: [{ modelId: id }] }) },
  } } })
  const core = createCoreEngine({ registry, dataDir: dir, workspaceDir: dir, adapters: new Map([['hermes', adapter]]),
    harnessAutoProbe: false, log: silentLog })
  try {
    const catalog = () => core.dispatchRpc('get-model-catalog', { harness: manifest.id })
    assert.deepEqual((await catalog()).models, [])
    await adapter.createSession({ sessionId: 'test', cwd: dir })
    const levels = ['default', 'low', 'medium', 'high', 'xhigh']
    assert.deepEqual(adapter.models[0].reasoningEfforts, levels)
    const model = (await catalog()).models.find(m => m.id === id)
    assert.deepEqual(model.reasoningEfforts, levels)
    assert.deepEqual(effortOptionsForModel(model).map(o => o.value), ['', ...levels.slice(1)])
    const disk = JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8'))
    assert.deepEqual(disk.entries[manifest.id].models[0].reasoningEfforts, levels)
  } finally {
    core.dispose()
    await adapter.dispose()
  }
}))

test('Hermes profile efforts reach local models immediately and survive provider changes, restart and profile switches', { skip: NO_PYTHON }, withTemp(async (dir, t) => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const registry = { list: () => [manifest], get: id => id === manifest.id ? manifest : null }
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  useHermesHome(t, dir)
  const savedBin = process.env.INFINITE_CODE_HERMES_BIN
  process.env.INFINITE_CODE_HERMES_BIN = env.INFINITE_CODE_HERMES_BIN
  t.after(() => {
    if (savedBin === undefined) delete process.env.INFINITE_CODE_HERMES_BIN
    else process.env.INFINITE_CODE_HERMES_BIN = savedBin
  })
  const selector = join(dir, 'active_profile')
  writeHermesProfile(dir, 'local')
  writeHermesProfile(join(dir, 'profiles', 'team'), 'local')
  let options = []
  let availableModels = [{ modelId: 'example:session' }, { modelId: 'example:own', reasoningEfforts: ['low'] }]
  const adapter = createAcpAdapter({ manifest, cwd: dir, log: silentLog, clientFactory: () => ({
    running: true, async start() {}, async dispose() {}, notify() {},
    async initialize() { return {} },
    async request(method, { cwd }) {
      assert.equal(method, 'session/new')
      return { sessionId: cwd + options.length, models: { availableModels },
        configOptions: [{ category: 'thought_level', currentValue: 'high', options }] }
    },
  }) })
  const core = createCoreEngine({ registry, dataDir: dir, workspaceDir: dir, adapters: { hermes: adapter },
    harnessAutoProbe: false, log: silentLog, discoverHarnessFn: async () => ({ ok: true, stage: 'local', models: ['example:local'] }) })
  const restart = () => createHarnessDiscoveryService({ registry, dataDir: dir, env, log: silentLog })
  const catalog = async (refresh = false) => (await core.dispatchRpc('get-model-catalog', { harness: manifest.id, refresh })).models
  const efforts = models => Object.fromEntries(models.map(m => [m.id, m.reasoningEfforts]))
  const levels = ['standard', 'deep']
  try {
    assert.deepEqual(efforts(await catalog(true)), { 'example:local': undefined })
    await adapter.createSession({ sessionId: 'empty', cwd: dir })
    assert.equal(efforts(await catalog())['example:session'], undefined)
    options = levels
    await adapter.createSession({ sessionId: 'reported', cwd: dir })
    const disk = JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8'))
    assert.deepEqual(efforts(disk.entries[manifest.id].models), {
      'example:local': levels, 'example:session': levels, 'example:own': ['low'],
    })
    writeFileSync(selector, 'team')
    const teamOnly = restart()
    try {
      assert.deepEqual(efforts(teamOnly.getCachedModels()), {
        'example:local': undefined, 'example:session': undefined, 'example:own': ['low'],
      })
      teamOnly.recordExternalModels(manifest.id, 'hermes', [{ id: 'example:team' }], { sharedEfforts: ['team-level'] })
      assert.deepEqual(efforts(teamOnly.getCachedModels()), {
        'example:local': ['team-level'], 'example:session': ['team-level'], 'example:own': ['low'], 'example:team': ['team-level'],
      })
    } finally { teamOnly.dispose() }
    writeFileSync(selector, 'default')
    const backToA = restart()
    try {
      assert.deepEqual(efforts((await backToA.refreshOne(manifest.id, { force: true })).models), {
        'example:local': levels,
      })
    } finally { backToA.dispose() }
    writeFileSync(selector, 'default')
    availableModels = []
    options = ['revised']
    await adapter.createSession({ sessionId: 'updated', cwd: dir })
    assert.deepEqual(efforts(await catalog()), {
      'example:local': options, 'example:session': options, 'example:own': ['low'],
    })
    options = []
    availableModels = [{ modelId: 'example:local' }, { modelId: 'example:session' }]
    await adapter.createSession({ sessionId: 'cleared', cwd: dir })
    assert.deepEqual(efforts(await catalog()), {
      'example:local': undefined, 'example:session': undefined, 'example:own': ['low'],
    })
    const clearedDisk = JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8'))
    assert.equal(clearedDisk.hermesEfforts && Object.keys(clearedDisk.hermesEfforts).length, 0)
    writeFileSync(selector, 'team')
    assert.deepEqual(efforts((await core.dispatchRpc('get-model-catalog', { harness: manifest.id })).models), {
      'example:local': undefined, 'example:session': undefined, 'example:own': ['low'],
    }, 'old adapter models remain visible but have no A档位')
    options = ['late', 'old', 'report']
    availableModels = [{ modelId: 'example:local' }]
    await adapter.createSession({ sessionId: 'late', cwd: dir })
    assert.deepEqual(efforts((await core.dispatchRpc('get-model-catalog', { harness: manifest.id })).models), {
      'example:local': undefined, 'example:session': undefined, 'example:own': ['low'],
    }, 'late A event cannot gain B档位')
  } finally {
    core.dispose()
    await adapter.dispose()
  }
  const team = restart()
  try {
    assert.deepEqual(efforts(team.getCachedModels()), {
      'example:local': undefined, 'example:session': undefined, 'example:own': ['low'],
    })
    assert.deepEqual(efforts((await team.refreshOne(manifest.id)).models), { 'example:local': undefined })
  } finally { team.dispose() }
  writeFileSync(selector, 'default')
  writeFileSync(join(dir, 'provider_models_cache.json'), JSON.stringify({
    another: ordinaryRow('another', ['new']), example: ordinaryRow('example', ['local']),
  }))
  const restored = restart()
  try {
    assert.deepEqual(efforts((await restored.refreshOne(manifest.id)).models), {
      'example:local': undefined, 'another:new': undefined,
    })
  } finally { restored.dispose() }
}))

// Serve the two JSON sections and a profile variable via config get. Mark any
// other command (including ACP) before it can read stdin or open a session.
// #131 With `runtime`, a POSIX launcher also answers the runtime lookup that judges ordinary rows.
function hermesConfigCli(dir, marker, { runtime = false } = {}) {
  const script = join(dir, 'config.cjs')
  writeFileSync(script, `
    const fs = require('node:fs')
    const { join } = require('node:path')
    const [command, action, section, ...flags] = process.argv.slice(${runtime ? 2 : 1})
    if (require('node:path').basename(command) !== 'config' || action !== 'get'
      || !['providers', 'custom_providers', 'EXAMPLE_API_KEY'].includes(section)
      || !flags.includes('--json') || !flags.includes('--raw')) {
      fs.writeFileSync(process.env.BAD_COMMAND, 'unexpected command')
      process.exit(1)
    }
    try {
      const cfg = JSON.parse(fs.readFileSync(join(process.env.HERMES_HOME, 'config.yaml'), 'utf8'))
      fs.writeFileSync(1, JSON.stringify(cfg[section] ?? null))
    } catch {
      fs.writeFileSync(2, 'private-config-error')
      process.exitCode = 1
    }
    process.exit()
  `)
  if (runtime) {
    const arms = `  config) exec "${process.execPath}" "${script}" "$@" ;;`
    return { INFINITE_CODE_HERMES_BIN: fakeHermes(dir, { name: 'hermes-config', arms, unexpected: `/usr/bin/touch "${marker}"; exit 1` }), BAD_COMMAND: marker }
  }
  return {
    INFINITE_CODE_HERMES_BIN: process.execPath, BAD_COMMAND: marker,
    NODE_OPTIONS: '--require="' + script.replaceAll('\\', '/') + '"',
  }
}

test('Hermes catalog reads only local model IDs and never launches ACP, including with a missing or broken cache', { skip: NO_PYTHON }, withTemp(async dir => {
  const marker = join(dir, 'spawned')
  const env = { HERMES_HOME: dir, ...hermesConfigCli(dir, marker, { runtime: true }) }
  const manifest = createHarnessRegistry().get('hermes-acp')
  const warnings = []
  let now = 0
  let probes = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, dataDir: dir, home: dir, env,
    clock: () => now,
    discoverFn: (manifest, opts) => {
      probes++
      assert.ok(!JSON.stringify(opts).includes('private-'), 'only filtered model data may reach discovery')
      return probeHarnessCatalog(manifest, opts)
    },
    log: { warn: (...args) => warnings.push(args) },
  })
  const cache = join(dir, 'provider_models_cache.json')
  const probe = async () => {
    const entry = await svc.refreshOne(manifest.id, { force: true })
    assert.doesNotMatch(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8') + JSON.stringify(warnings), /private-/)
    return entry
  }
  try {
    writeFileSync(join(dir, 'config.yaml'), 'model: private-config\n')
    const empty = await probe()
    assert.equal(empty.state, 'unknown')
    assert.deepEqual(empty.models, [])
    writeFileSync(join(dir, 'auth.json'), '{"value":"private-auth"')
    writeFileSync(cache, '{"private-cache":')
    assert.deepEqual((await probe()).models, [])
    const endpoint = 'https://example.com/'
    writeFileSync(cache, JSON.stringify({
      example: ordinaryRow('example', ['alpha', 'beta', { raw: 'private-data' }, 'https://private-model']),
      // #131 A row of another credential identity is never served.
      vendor: { models: ['other-identity'], fp: 'private-fingerprint', at: now / 1000 },
      auto: ordinaryRow('auto', ['vendor/gamma']),
      [`custom:${endpoint}#private-endpoint`]: { models: ['other'] },
    }))
    const result = await probe()
    assert.equal(result.state, 'unknown', 'local files cannot prove login')
    assert.deepEqual(result.models.map(m => m.id), ['vendor/gamma', 'example:alpha', 'example:beta'])
    assert.equal(result.models.some(m => m.isDefault), false)
    svc.recordExternalModels(manifest.id, 'hermes', [
      { id: 'example:beta', reasoningEfforts: ['high'] }, { id: 'custom:example:other' },
    ])
    now += 1001
    const refreshed = await probe()
    assert.equal(probes, 4)
    assert.equal(refreshed.checkedAt, now)
    assert.deepEqual(refreshed.models.find(m => m.id === 'example:beta').reasoningEfforts, ['high'])
    assert.ok(refreshed.models.some(m => m.id === 'custom:example:other'))
    writeFileSync(join(dir, 'config.yaml'), '{}')
    writeFileSync(cache, JSON.stringify({ example: ordinaryRow('example', ['beta', 'new']) }))
    const changed = await probe()
    assert.notEqual(changed.authFingerprint, refreshed.authFingerprint)
    assert.deepEqual(changed.models.map(m => [m.id, m.reasoningEfforts]), [['example:beta', ['high']], ['example:new', undefined]])
    assert.equal(existsSync(marker), false)
  } finally {
    svc.dispose()
  }
}))

async function customCatalogFixture(dir, t, handle, { leaks = [], runtime = false, ...options } = {}) {
  const leak = new RegExp(['private-', 'https?:', '127\\.0\\.0\\.1', 'feedfacecafebeef', ...leaks].join('|'))
  const server = createServer(handle)
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  const root = join(dir, 'home')
  const profile = join(root, 'profiles', 'team')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(root, 'active_profile'), 'team')
  const marker = join(dir, 'unexpected')
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { HERMES_HOME: root, ...hermesConfigCli(dir, marker, { runtime }) }
  const warnings = []
  let now = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, dataDir: dir, home: dir, env, clock: () => now,
    log: { warn: (...args) => warnings.push(args) }, ...options,
  })
  t.after(() => svc.dispose())
  const refresh = async (opts) => {
    const entry = await svc.refreshOne(manifest.id, opts)
    const disk = readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8')
    assert.doesNotMatch(JSON.stringify([entry, warnings]) + disk, leak)
    assert.equal(existsSync(marker), false, 'no ACP or interactive CLI commands')
    assert.equal(existsSync(join(profile, 'state.db')), false)
    return entry.models.map(m => m.id)
  }
  return {
    svc, refresh, profile, env, manifest, advance: ms => { now += ms }, now: () => now,
    base: 'http://127.0.0.1:' + server.address().port,
    configure: config => writeFileSync(join(profile, 'config.yaml'), JSON.stringify(config)),
    saveCache: rows => writeFileSync(join(profile, 'provider_models_cache.json'), JSON.stringify(rows)),
  }
}

// #131 A Hermes named endpoint cache row under the exact key Hermes writes for these credentials.
function hermesNamedRow(url, apiKey, models, at, extra = {}) {
  const fp = hermesEndpointFingerprint(apiKey, extra.entry)
  const { entry, ...row } = extra
  return [`custom:${url.replace(/\/+$/, '').toLowerCase()}#${fp}`, { fp, at, models, ...row }]
}

test('Hermes named providers discover new models on manual refresh and TTL polling without an ACP session', withTemp(async (dir, t) => {
  const requests = []
  const models = ['vendor/first']
  const { svc, base, configure, refresh, advance, env, manifest } = await customCatalogFixture(dir, t, (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization, req.headers['x-api-key'], req.headers['anthropic-version']])
    const ids = req.url === '/legacy/v1/models' ? models : req.url === '/other/models' ? ['beta'] : null
    if (!ids) return res.writeHead(404).end()
    res.end(JSON.stringify({ data: ids.map(id => ({ id, description: 'private-text' })) }))
  })
  env.EXAMPLE_API_KEY = 'private-shadowed'
  configure({
    EXAMPLE_API_KEY: 'private-bearer',
    custom_providers: [{ name: 'Demo GW', base_url: base + '/legacy/', api_key: 'private-header', api_mode: 'anthropic_messages' }],
    providers: {
      acme: { name: 'Display Name', base_url: base + '/other/v1', key_env: 'EXAMPLE_API_KEY' },
      hidden: { enabled: false, base_url: base, api_key: 'private-disabled' },
      local: { discover_models: false, api: base, default_model: 'declared' },
    },
  })
  assert.deepEqual((await refresh()).sort(), ['custom:acme:beta', 'custom:demo-gw:vendor/first', 'custom:local:declared'])
  assert.deepEqual(requests.sort(), [
    ['GET', '/legacy/models', undefined, 'private-header', '2023-06-01'],
    ['GET', '/legacy/v1/models', undefined, 'private-header', '2023-06-01'],
    ['GET', '/other/models', 'Bearer private-bearer', undefined, undefined],
    ['GET', '/other/v1/models', 'Bearer private-bearer', undefined, undefined],
  ])
  models.push('vendor/new')
  advance(20_000)
  assert.deepEqual(svc.pollAuthChanges(), [])
  assert.equal((await refresh({ revalidate: true })).includes('custom:demo-gw:vendor/new'), false)
  assert.equal(requests.length, 4)
  assert.ok((await refresh({ force: true })).includes('custom:demo-gw:vendor/new'))
  await refresh({ force: true })
  models.push('vendor/next')
  for (let i = 0; i < 29; i++) {
    advance(20_000)
    assert.deepEqual(svc.pollAuthChanges(), [])
  }
  assert.equal(requests.length, 8)
  advance(20_000)
  assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
  assert.ok((await refresh()).includes('custom:demo-gw:vendor/next'))
  assert.equal(requests.length, 12)
}))

test('#131 Hermes named discovery keeps the identity-matched cache row beside a paginated listing only; a complete one drops the rest', withTemp(async (dir, t) => {
  const cached = Array.from({ length: 20 }, (_, i) => 'vendor/model-' + i)
  const live = [...cached.slice(0, 9), 'vendor/new']
  let more = true
  const fps = ['private-credential', 'private-acme', 'private-local'].map(key => hermesEndpointFingerprint(key))
  const { base, configure, refresh, saveCache } = await customCatalogFixture(dir, t, (req, res) => {
    if (req.url !== '/models') return res.writeHead(401).end()
    res.end(JSON.stringify({ data: live.map(id => ({ id })), has_more: more }))
  }, { leaks: fps })
  configure({ providers: {
    example: { api: base, api_key: 'private-credential' },
    acme: { base_url: base + '/shared', api_key: 'private-acme' },
    local: { base_url: base + '/shared', api_key: 'private-local' },
    gateway: { base_url: base + '/rotated', api_key: 'private-rotated' },
  } })
  saveCache(Object.fromEntries([
    hermesNamedRow(base, 'private-credential', cached, 0),
    // Credentials sharing a URL each own a row. Rows of other credentials are never read.
    hermesNamedRow(base + '/shared', 'private-acme', ['acme-row'], 0),
    hermesNamedRow(base + '/shared', 'private-local', ['local-row'], 0),
    [`custom:${base}/shared#private-fp`, { fp: 'private-fp', at: 0, models: ['private-shared'] }],
    [`custom:${base}/rotated#private-one`, { fp: 'private-one', at: 0, models: ['private-one'] }],
    [`custom:${base}/rotated#private-two`, { fp: 'private-two', at: 0, models: ['private-two'] }],
  ]))
  const shared = ['custom:acme:acme-row', 'custom:local:local-row']
  const example = ids => ids.map(id => 'custom:example:' + id)
  assert.deepEqual((await refresh()).sort(), [...shared, ...example([...cached, 'vendor/new'])].sort())
  // Hermes reads one page as the whole list: without a next page the listing is complete.
  more = false
  assert.deepEqual((await refresh({ force: true })).sort(), [...shared, ...example(live)].sort())
}))

test('Hermes named endpoint failures keep cached and last known models without exposing credentials', { skip: NO_PYTHON }, withTemp(async (dir, t) => {
  let mode = 'unauthorized'
  let calls = 0
  // #131 Hermes keys the endpoint row with this fingerprint. It must stay out of IDs, caches and logs.
  const endpointFp = hermesEndpointFingerprint('private-credential')
  const { base, profile, configure, refresh, advance, env, manifest } = await customCatalogFixture(dir, t, (req, res) => {
    calls++
    if (mode === 'timeout') return
    if (mode === 'unauthorized') return res.writeHead(401).end('private-unauthorized')
    res.end(JSON.stringify({ data: [{ id: 'live' }, { id: 'private-credential' }, { id: base }, { id: endpointFp }] }))
  // #162 runtime:true runs newly written POSIX sh + Node + Python helpers concurrently; under parallel npm test load
  // on macOS, 1200ms frequently aborts hermesCacheRows before the first refresh finishes. 4000ms keeps the timeout
  // probe bounded while absorbing cold-spawn queueing.
  }, { timeoutMs: 4000, leaks: [endpointFp], runtime: true })
  const config = { custom_providers: [{ name: 'example', base_url: base + '/v1/', api_key: 'private-credential' }] }
  configure(config)
  const cache = join(profile, 'provider_models_cache.json')
  const save = (at) => writeFileSync(cache, JSON.stringify({
    [`custom:${base}/v1#${endpointFp}`]: { at, fp: endpointFp, models: ['previous', 'private-credential', base, 'x-' + endpointFp] },
    [`custom:${base}/other#private-fp`]: { models: ['private-other'] },
    example: ordinaryRow('example', ['canonical'], { at }),
  }))
  save(1)
  const fp = authFingerprintFor(manifest, { env })
  assert.deepEqual(await refresh(), ['example:canonical', 'custom:example:previous'])
  assert.ok(calls > 0)
  save(2)
  assert.equal(authFingerprintFor(manifest, { env }), fp)
  mode = 'live'
  advance(2000)
  assert.ok((await refresh({ force: true })).includes('custom:example:live'))
  mode = 'timeout'
  advance(2000)
  const before = calls
  writeFileSync(join(profile, 'auth.json'), '{"account":"edited"}')
  const stale = await refresh({ force: true })
  assert.ok(calls > before)
  // #131 The cached row is no newer than the complete listing that dropped `previous`: it cannot bring it back.
  assert.deepEqual(stale.sort(), ['custom:example:live', 'example:canonical'])
  writeFileSync(join(profile, 'config.yaml'), 'private-broken-config')
  assert.deepEqual((await refresh({ force: true })).sort(), stale, 'config read failure must preserve known models')
  const other = join(env.HERMES_HOME, 'profiles', 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'config.yaml'), JSON.stringify(config))
  writeFileSync(join(env.HERMES_HOME, 'active_profile'), 'other')
  mode = 'unauthorized'
  assert.deepEqual(await refresh({ force: true }), [], 'a profile switch must never inherit the previous catalog')
}))

test('Hermes keeps failed provider models across restart only for the same profile', withTemp(async (dir, t) => {
  let available = true
  const fixture = await customCatalogFixture(dir, t, (req, res) => {
    if (!available) return res.writeHead(401).end()
    res.end(JSON.stringify({ data: [{ id: 'known' }] }))
  })
  const { svc, base, profile, env, manifest, configure, refresh } = fixture
  // #131 Hermes discovers only with a credential (or native Ollama).
  const config = { custom_providers: [{ name: 'example', base_url: base, api_key: 'private-key' }] }
  configure(config)
  assert.deepEqual(await refresh(), ['custom:example:known'])
  svc.dispose()
  writeFileSync(join(profile, 'auth.json'), '{"account":"changed"}')
  available = false
  // #131 Retention is bounded in time, so the restarted service keeps the same clock.
  const create = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, home: dir, env, clock: fixture.now })
  let restarted = create()
  try {
    assert.deepEqual((await restarted.refreshOne(manifest.id, { force: true })).models.map(m => m.id), ['custom:example:known'])
  } finally { restarted.dispose() }
  const other = join(env.HERMES_HOME, 'profiles', 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'config.yaml'), JSON.stringify(config))
  writeFileSync(join(env.HERMES_HOME, 'active_profile'), 'other')
  restarted = create()
  try {
    assert.deepEqual((await restarted.refreshOne(manifest.id, { force: true })).models, [])
  } finally { restarted.dispose() }
}))

test('#131 Hermes endpoint fingerprints and BLAKE2b-8 match Hermes v1.0.4 hashlib vectors', () => {
  const inputs = ['', 'abc', 'x'.repeat(127), 'y'.repeat(128), 'z'.repeat(129), 'q'.repeat(300)]
  assert.deepEqual(inputs.map(s => blake2b(Buffer.from(s), 8).toString('hex')), [
    'e4a6a0577479b2b4', 'd8bb14d833d59559', '8e70a0af447c4ffc', '154f7ef96586c007', '398f33dd8b0cdcaf', '1a58e5292ed57fba',
  ])
  for (const s of inputs) assert.equal(blake2b(Buffer.from(s)).toString('hex'), createHash('blake2b512').update(s).digest('hex'))
  // _custom_endpoint_fingerprint after config_providers normalization: API mode aliases, str headers.
  assert.equal(hermesEndpointFingerprint('private-credential'), '3b0ca32f72aa5786')
  assert.equal(hermesEndpointFingerprint('k', { api_mode: 'anthropic' }), '486c9be80770e19a')
  assert.equal(hermesEndpointFingerprint('k', { transport: 'openai_chat', extra_headers: { 'X-B': 'v', 'X-A': 'é😀\u007f"\\\n' } }), 'a4ba57e6045da328')
  assert.equal(hermesEndpointFingerprint('', { apiMode: 'responses', extra_headers: { a: null } }), '76623e6c6ec2abb6')
  // Python would stringify a number differently. The identity is then unknown, not guessed.
  assert.equal(hermesEndpointFingerprint('k', { extra_headers: { 'X-N': 1 } }), '')
})

test('#131 named catalog status: declared, complete, paginated, failed, native authority, the stale window and the last confirmation', () => {
  const day = 24 * 3600
  const row = (models, age, native = false) => ({ at: 1000 - age, models, native })
  // A native row is the catalog of a native endpoint; the next test covers one under any other endpoint.
  const compose = opts => composeNamedCatalog({ declared: ['d'], nowSec: 1000, native: Boolean(opts.row?.native), ...opts })
  assert.deepEqual(compose({ discover: false, live: ['x'], row: row(['r'], 0) }), { ids: ['d'], status: 'complete' })
  assert.deepEqual(compose({ live: ['x'], row: row(['r'], 0) }), { ids: ['d', 'x'], status: 'complete' })
  assert.deepEqual(compose({ live: ['x'], partial: true, row: row(['r'], 7 * day - 1) }),
    { ids: ['d', 'x', 'r'], status: 'partial', rowAt: 1000 - 7 * day + 1, rowNewer: true })
  assert.deepEqual(compose({ live: ['x'], partial: true, row: row(['r'], 7 * day) }), { ids: ['d', 'x'], status: 'partial' })
  // Hermes also treats an empty generic listing as a failure and serves its row instead.
  assert.deepEqual(compose({ live: [], row: row(['r'], 7200) }), { ids: ['d', 'r'], status: 'failed', rowAt: 1000 - 7200, rowNewer: true })
  assert.deepEqual(compose({ live: null, row: row(['r'], 7 * day) }), { ids: ['d'], status: 'failed' })
  assert.deepEqual(compose({ live: null, row: null }), { ids: ['d'], status: 'failed' })
  assert.deepEqual(compose({ row: row([], 299, true) }), { ids: [], status: 'empty' })
  assert.deepEqual(compose({ row: row(['n'], 299, true) }), { ids: ['n'], status: 'complete' })
  assert.deepEqual(compose({ row: row(['n'], 300, true) }), { ids: ['n'], status: 'failed', rowAt: 700, rowNewer: true })
  assert.deepEqual(compose({ row: row([], 300, true) }), { ids: ['d'], status: 'failed' })
  assert.deepEqual([3599, 3600, 7 * day - 1, 7 * day].map(age => hermesRowTier(row(['r'], age), 1000)), ['fresh', 'stale', 'stale', ''])
  assert.deepEqual([299, 300].map(age => hermesRowTier(row([], age, true), 1000)), ['fresh', ''])
  // A usable native row is served before a non-empty generic listing, complete or paginated. Only an
  // unusable one (stale and empty, or past the stale window) leaves the catalog to the listing.
  for (const partial of [false, true]) {
    assert.deepEqual(compose({ live: ['x'], partial, row: row([], 299, true) }), { ids: [], status: 'empty' })
    assert.deepEqual(compose({ live: ['x'], partial, row: row(['n'], 299, true) }), { ids: ['n'], status: 'complete' })
    assert.deepEqual(compose({ live: ['x'], partial, row: row(['n'], 300, true) }), { ids: ['n'], status: 'failed', rowAt: 700, rowNewer: true })
    assert.deepEqual(compose({ live: ['x'], partial, row: row(['n'], 7 * day - 1, true) }).status, 'failed')
  }
  assert.deepEqual(compose({ live: ['x'], row: row([], 300, true) }), { ids: ['d', 'x'], status: 'complete' })
  assert.deepEqual(compose({ live: ['x'], row: row(['n'], 7 * day, true) }), { ids: ['d', 'x'], status: 'complete' })
  assert.deepEqual(compose({ discover: false, live: ['x'], row: row([], 0, true) }), { ids: ['d'], status: 'complete' })
  // A row written before the endpoint's last local confirmation (ms) keeps confirmed IDs only. A row
  // written after it is Hermes' own later listing and stands in full. A complete listing needs neither.
  const confirmed = { ids: ['a', 'b'], at: 800_000 }
  const old = { at: 700, models: ['a', 'b', 'c'], native: false }
  assert.deepEqual(compose({ row: old, confirmed }), { ids: ['d', 'a', 'b'], status: 'failed', rowAt: 700, rowNewer: false })
  assert.deepEqual(compose({ row: { ...old, at: 800 }, confirmed }), { ids: ['d', 'a', 'b'], status: 'failed', rowAt: 800, rowNewer: false })
  assert.deepEqual(compose({ row: { ...old, at: 800.5 }, confirmed }), { ids: ['d', 'a', 'b', 'c'], status: 'failed', rowAt: 800.5, rowNewer: true })
  assert.deepEqual(compose({ live: ['x'], partial: true, row: old, confirmed }), { ids: ['d', 'x', 'a', 'b'], status: 'partial', rowAt: 700, rowNewer: false })
  assert.deepEqual(compose({ row: { ...old, native: true }, confirmed }), { ids: ['a', 'b'], status: 'failed', rowAt: 700, rowNewer: false })
  assert.deepEqual(compose({ live: ['x'], row: { ...old, native: true }, confirmed }), { ids: ['a', 'b'], status: 'failed', rowAt: 700, rowNewer: false })
  assert.deepEqual(compose({ live: ['x'], row: old, confirmed }), { ids: ['d', 'x'], status: 'complete' })
})

// #131 Vectors measured with Hermes v1.0.4 itself (evidence/k131-hermes-catalog-sync/hermes-v104-reconciliation.md).
test('#131 declared models, native endpoints and keyless entries follow what Hermes v1.0.4 acp_adapter reads', () => {
  // _normalize_provider_models, then _declared_model_ids (probes S1-S5, N2).
  assert.deepEqual(declaredModelIds('pinned'), [], 'a string never reaches the named catalog')
  assert.deepEqual(declaredModelIds(['pinned']), ['pinned'])
  assert.deepEqual(declaredModelIds({ pinned: { context_length: 8 } }), ['pinned'])
  assert.deepEqual(declaredModelIds({ A: {}, __discovered_model_catalog__: true, __explicit_model_allowlist__: true, __x__: {}, a: {} }), ['A', '__x__'])
  assert.deepEqual(declaredModelIds(['a', 'A', { id: ' ', name: false }, { id: 'i' }, 3, null, [' j ']]), ['a', 'i'])
  assert.deepEqual(declaredModelIds([{ id: ' ', name: ' n ' }, { id: 7, name: 'm' }, ' x ', 'X']), ['n', 'm', 'x'])
  for (const value of [undefined, null, '', [], {}, 3, true]) assert.deepEqual(declaredModelIds(value), [])
  // should_use_ollama_native_catalog as _entry_catalog asks it (N1-N14, G, GK).
  const url = 'http://127.0.0.1:5000/v1'
  assert.deepEqual([
    hermesNativeEndpoint('ollama', url, url), hermesNativeEndpoint('Ollama', url), hermesNativeEndpoint('ollama', url, 'http://127.0.0.1:6000'),
    hermesNativeEndpoint('custom:ollama', url), hermesNativeEndpoint('local', url, 'http://127.0.0.1:5000/api'),
    hermesNativeEndpoint('local', 'http://localhost:11434/v1'), hermesNativeEndpoint('', 'http://localhost:11434/api/tags', 'localhost:11434'),
    hermesNativeEndpoint('local', url), hermesNativeEndpoint('lab-ollama', url), hermesNativeEndpoint('', url),
    hermesNativeEndpoint('ollama', 'https://ollama.com/v1'), hermesNativeEndpoint('local', 'https://api.ollama.com:11434/v1', 'https://api.ollama.com:11434'),
  ], ['yes', 'yes', 'probe', 'yes', 'yes', 'probe', 'yes', 'no', 'no', 'no', 'no', 'no'])
  const compose = opts => composeNamedCatalog({ declared: ['d'], nowSec: 1000, ...opts })
  const row = (models, age, native = true) => ({ at: 1000 - age, models, native })
  // Any other endpoint reads an empty native row like a generic one: never authoritative (GK1, GK2).
  assert.deepEqual(compose({ live: ['x'], row: row([], 0) }), { ids: ['d', 'x'], status: 'complete' })
  assert.deepEqual(compose({ row: row([], 0) }), { ids: ['d'], status: 'failed', rowAt: 1000, rowNewer: true })
  // A non-empty native row keeps its result type there (_NativePickerModelList): it replaces declared models and
  // the listing, on the generic 1 h TTL (GK3, GK4), and stale it is served alone as a refresh that failed (GK5).
  assert.deepEqual(compose({ live: ['x'], row: row(['n'], 0) }), { ids: ['n'], status: 'complete' })
  assert.deepEqual(compose({ live: ['x'], row: row(['n'], 600) }), { ids: ['n'], status: 'complete' }, 'the generic 1 h window, not the native 300 s one')
  assert.deepEqual(compose({ live: ['x'], row: row(['n'], 7200) }), { ids: ['n'], status: 'failed', rowAt: -6200, rowNewer: true })
  // The same row without native_catalog is a generic one: declared models beside the listing.
  assert.deepEqual(compose({ live: ['x'], row: row(['n'], 600, false) }), { ids: ['d', 'x'], status: 'complete' })
  // A native endpoint: a usable native row first, else /api/tags, else the generic listing beside declared models.
  assert.deepEqual(compose({ native: true, tags: ['t'], live: ['x'] }), { ids: ['t'], status: 'complete' })
  assert.deepEqual(compose({ native: true, tags: [], live: ['x'] }), { ids: [], status: 'empty' })
  assert.deepEqual(compose({ native: true, tags: null, live: ['x'] }), { ids: ['d', 'x'], status: 'complete' })
  assert.deepEqual(compose({ native: true, tags: ['t'], row: row([], 0) }), { ids: [], status: 'empty' })
  assert.deepEqual(compose({ native: true, tags: ['t'], row: row(['n'], 600) }), { ids: ['n'], status: 'failed', rowAt: 400, rowNewer: true })
  assert.deepEqual(compose({ native: true, tags: ['t'], row: row([], 600) }), { ids: ['t'], status: 'complete' })
  assert.deepEqual(compose({ tags: ['t'], live: ['x'] }), { ids: ['d', 'x'], status: 'complete' }, 'tags count only for a native endpoint')
  // Nothing to discover with: the declared models, unless the endpoint is native Ollama.
  assert.deepEqual(compose({ keyless: true, live: ['x'], row: row(['n'], 0, false) }), { ids: ['d'], status: 'complete' })
  assert.deepEqual(compose({ keyless: true, native: true, tags: ['t'] }), { ids: ['t'], status: 'complete' })
})

test('#131 retained rows follow each endpoint identity: authoritative listings keep none, failures keep their own confirmation until expiry or a newer row', () => {
  // acme lists again, demo fails, gateway is not configured, vendor is an ordinary row.
  const [acme, demo, gateway] = ['custom:acme', 'custom:demo', 'custom:gateway']
  const [k1, k2, all] = ['1', '2', 'f'].map(c => c.repeat(32))
  const previous = [acme + ':kept', acme + ':old', demo + ':old', demo + ':session', gateway + ':x', 'vendor:v', 'vendor:gone'].map(id => ({ id }))
  const prev = { checkedAt: 100, named: {
    [acme]: { key: k1, entries: { [k1]: { ids: ['kept', 'old'], at: 100 } } },
    [demo]: { key: k1, since: 60, entries: { [k1]: { ids: ['old'], at: 50 } } },
  } }
  const entry = (key, status, extra = {}) => ({ key, status, ids: [], ...extra })
  const provider = (status, ...entries) => ({ status, key: entries.length === 1 ? entries[0].key : all, entries })
  const run = (named, extra = {}) => {
    const out = retainHermesRows({
      prev, previous, listed: new Set([acme + ':kept']), named: new Map(Object.entries(named)), configFailed: false,
      unchanged: false, runtimeFirst: false, runtimeIds: new Set(), now: 1000, ...extra,
    })
    return [out.kept.map(m => m.id), out.named, out.staleIds]
  }
  const acmeListed = provider('complete', entry(k1, 'complete', { ids: ['kept'] }))
  const failedDemo = { [acme]: acmeListed, [demo]: provider('failed', entry(k1, 'failed')) }
  assert.deepEqual(run(failedDemo), [[demo + ':old', demo + ':session'], {
    [acme]: { key: k1, entries: { [k1]: { ids: ['kept'], at: 1000 } } },
    [demo]: { key: k1, since: 60, entries: { [k1]: { ids: ['old'], at: 50 } } },
  }, [demo + ':old', demo + ':session']])
  // A confirmation is dated when its result was in hand: the entry's own time, else when the scan
  // returned. Only the windows use the scan's start (`now`).
  const at = extra => run({ [acme]: provider('complete', entry(k1, 'complete', { ids: ['kept'], ...extra })) }, { doneAt: 1900 })[1][acme].entries[k1].at
  assert.deepEqual([at({ confirmedAt: 1700 }), at({})], [1700, 1900])
  assert.deepEqual(run(failedDemo, { unchanged: true })[2], [demo + ':old', demo + ':session'], 'only named rows are stale')
  assert.deepEqual(run(failedDemo, { unchanged: true })[0], [demo + ':old', demo + ':session', gateway + ':x', 'vendor:v', 'vendor:gone'])
  assert.deepEqual(run(failedDemo, { runtimeFirst: true, runtimeIds: new Set(['vendor:v']) })[0], [demo + ':old', demo + ':session', 'vendor:v'])
  assert.deepEqual(run({ [demo]: provider('partial', entry(k1, 'partial')) })[0], [demo + ':old', demo + ':session'])
  for (const status of ['complete', 'empty']) assert.deepEqual(run({ [demo]: provider(status, entry(k1, status)) })[0], [])
  assert.deepEqual(run({ [demo]: provider('failed', entry(k2, 'failed')) })[0], [], 'another endpoint identity')
  assert.deepEqual(run({ [demo]: provider('failed', entry(k2, 'failed')) }, { prev: { checkedAt: 100 } }).slice(0, 2),
    [[demo + ':old', demo + ':session'], { [demo]: { key: k2, entries: {}, since: 100 } }], 'caches before #131')
  // Hermes listed it after the confirmation (50 ms) and after the window of unclaimed rows began (60 ms).
  const newer = rowAt => ({ [demo]: provider('failed', entry(k1, 'failed', { ids: ['new'], rowAt, rowNewer: rowAt * 1000 > 50 })) })
  assert.deepEqual(run(newer(0.061)).slice(0, 2), [[], { [demo]: { key: k1, entries: { [k1]: { ids: ['new'], at: 61 } } } }], 'Hermes listed it later')
  assert.deepEqual(run(newer(0.055))[0], [demo + ':session'])
  assert.deepEqual(run(newer(0.05))[0], [demo + ':old', demo + ':session'])
  // Each window ends on its own clock.
  assert.deepEqual(run(failedDemo, { now: 50 + HERMES_STALE_RETAIN_MS - 1 })[0], [demo + ':old', demo + ':session'])
  assert.deepEqual(run(failedDemo, { now: 50 + HERMES_STALE_RETAIN_MS }).slice(0, 2), [[demo + ':session'], {
    [acme]: { key: k1, entries: { [k1]: { ids: ['kept'], at: 50 + HERMES_STALE_RETAIN_MS } } },
    [demo]: { key: k1, since: 60, entries: {} },
  }])
  assert.deepEqual(run(failedDemo, { now: 60 + HERMES_STALE_RETAIN_MS })[0], [])
  // An unreadable configuration keeps every record and its rows, each on its own clock.
  assert.deepEqual(run({}, { configFailed: true }).slice(0, 2), [[acme + ':old', demo + ':old', demo + ':session', gateway + ':x'], {
    ...prev.named, [gateway]: { entries: {}, since: 100 },
  }])
  // Rows only sessions reported start their window at the first scan that cannot confirm them.
  assert.deepEqual(run({}, { configFailed: true, prev: { ...prev, checkedAt: 0, stage: 'runtime' } })[1][gateway], { entries: {}, since: 1000 })
})

test('#131 entries sharing a slug keep their own rows: a newer row of one replaces only its confirmation', () => {
  const demo = 'custom:demo'
  const [k1, k2, all] = ['1', '2', 'f'].map(c => c.repeat(32))
  const previous = ['a', 'b', 'c', 'both', 'session'].map(id => ({ id: demo + ':' + id }))
  const prev = { checkedAt: 50, named: { [demo]: { key: all, entries: {
    [k1]: { ids: ['a', 'both'], at: 50 }, [k2]: { ids: ['b', 'c', 'both'], at: 50 },
  } } } }
  const run = (one, two) => {
    const out = retainHermesRows({
      prev, previous, listed: new Set([demo + ':b']), configFailed: false, unchanged: false, runtimeFirst: false,
      runtimeIds: new Set(), now: 1000,
      named: new Map([[demo, { status: 'failed', key: all, entries: [{ key: k1, ...one }, { key: k2, ...two }] }]]),
    })
    return [out.kept.map(m => m.id.slice(demo.length + 1)), out.named[demo]]
  }
  // The second endpoint's Hermes row is newer and no longer lists c. The first one still fails.
  assert.deepEqual(run({ status: 'failed', ids: [] }, { status: 'failed', ids: ['b'], rowAt: 0.07, rowNewer: true }), [
    ['a', 'both', 'session'],
    { key: all, since: 50, entries: { [k1]: { ids: ['a', 'both'], at: 50 }, [k2]: { ids: ['b'], at: 70 } } },
  ])
  // A complete listing of the second endpoint drops its rows only.
  assert.deepEqual(run({ status: 'failed', ids: [] }, { status: 'complete', ids: ['b'] })[0], ['a', 'both', 'session'])
  // Unclaimed rows go once every failing endpoint has a newer row.
  assert.deepEqual(run({ status: 'failed', ids: ['a'], rowAt: 0.06, rowNewer: true }, { status: 'failed', ids: ['b'], rowAt: 0.07, rowNewer: true })[0], [])
  assert.deepEqual(run({ status: 'failed', ids: [] }, { status: 'failed', ids: [] })[0], ['a', 'c', 'both', 'session'])
})

test('#131 an authoritatively empty entry empties its provider: a failing entry sharing the slug keeps neither its confirmed rows nor session rows', () => {
  const demo = 'custom:demo'
  const [k1, k2, all] = ['1', '2', 'f'].map(c => c.repeat(32))
  // a only the first endpoint confirmed, b only the second, both by each; session was only ever reported.
  const previous = ['a', 'b', 'both', 'session'].map(id => ({ id: demo + ':' + id }))
  const prev = { checkedAt: 50, named: { [demo]: { key: all, entries: {
    [k1]: { ids: ['a', 'both'], at: 50 }, [k2]: { ids: ['b', 'both'], at: 50 },
  } } } }
  const run = (status, first, second, extra = {}) => {
    const out = retainHermesRows({
      prev, previous, listed: new Set(), configFailed: false, unchanged: false, runtimeFirst: false,
      runtimeIds: new Set(), now: 1000, doneAt: 1000, ...extra,
      named: new Map([[demo, { status, key: all, entries: [{ key: k1, ...first }, { key: k2, ...second }] }]]),
    })
    return [out.kept.map(m => m.id.slice(demo.length + 1)), out.staleIds.map(id => id.slice(demo.length + 1))]
  }
  const empty = { status: 'empty', ids: [], confirmedAt: 900 }
  const failed = { status: 'failed', ids: [] }
  // The second endpoint's confirmation (50 ms) is still live, yet the provider is empty.
  assert.deepEqual(run('empty', empty, failed), [[], []])
  assert.deepEqual(run('empty', failed, empty), [[], []], 'whichever entry is empty')
  // Nor a stale row older than that confirmation, a paginated listing, unchanged files or session reports.
  assert.deepEqual(run('empty', empty, { status: 'failed', ids: ['b'], rowAt: 0.04, rowNewer: false }), [[], []])
  assert.deepEqual(run('empty', empty, { status: 'partial', ids: [] }), [[], []])
  assert.deepEqual(run('empty', empty, failed, { unchanged: true, runtimeFirst: true, runtimeIds: new Set(previous.map(m => m.id)) }), [[], []])
  // The same failing entry beside a complete one keeps its own confirmation and the unclaimed session row.
  assert.deepEqual(run('failed', { status: 'complete', ids: [], confirmedAt: 900 }, failed), [['b', 'both', 'session'], ['b', 'both', 'session']])
  // An unreadable configuration still keeps every confirmed row, as before.
  assert.deepEqual(run('empty', empty, failed, { configFailed: true }), [['a', 'b', 'both'], ['a', 'b', 'both']])
})

test('#131 rows the installed Hermes judges are never carried over; unjudged ones end with the row', () => {
  const previous = ['vendor:v', 'vendor:gone', 'custom:gateway:m', 'auto-like', 'other:o'].map(id => ({ id }))
  const now = 10 * HERMES_STALE_RETAIN_MS
  const run = (rows, extra = {}) => retainHermesRows({
    prev: { checkedAt: 0 }, previous, listed: new Set(), named: new Map(), configFailed: false,
    unchanged: true, runtimeFirst: false, runtimeIds: new Set(), now, cacheRows: new Map(Object.entries(rows)), ...extra,
  }).kept.map(m => m.id)
  // Without any row every previous ID follows the general rule.
  assert.deepEqual(run({}), ['vendor:v', 'vendor:gone', 'custom:gateway:m', 'auto-like', 'other:o'])
  for (const status of ['served', 'rejected']) {
    const rows = { vendor: { status }, 'custom:gateway': { status }, auto: { status } }
    assert.deepEqual(run(rows), ['auto-like', 'other:o'], status)
    assert.deepEqual(run(rows, { runtimeIds: new Set(['vendor:v']) }), ['vendor:v', 'auto-like', 'other:o'], 'a session report')
    assert.deepEqual(run(rows, { unchanged: false, runtimeIds: new Set(['vendor:v']) }), [], 'files changed')
  }
  const at = now / 1000
  const window = HERMES_STALE_RETAIN_MS / 1000
  assert.deepEqual(run({ vendor: { status: 'unknown', at: at - window + 1 } }), previous.map(m => m.id))
  assert.deepEqual(run({ vendor: { status: 'unknown', at: at - window } }), ['custom:gateway:m', 'auto-like', 'other:o'])
  assert.deepEqual(run({ vendor: { status: 'unknown', at: NaN } }), ['custom:gateway:m', 'auto-like', 'other:o'])
  assert.deepEqual(run({ vendor: { status: 'unknown', at } }, { unchanged: false }), [])
  // The longest provider prefix owns an ID.
  assert.deepEqual(run({ custom: { status: 'served' }, 'custom:gateway': { status: 'unknown', at } }), previous.map(m => m.id))
})

test('#131 the Hermes row lookup needs the exact identity and shape; only real named edits change the fingerprint', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { HERMES_HOME: dir }
  writeFileSync(join(dir, 'config.yaml'), 'model: x\n')
  const url = 'https://Example.test/v1'
  const fp = hermesEndpointFingerprint('key')
  const [key] = hermesNamedRow(url + '/', 'key', [], 0)
  assert.equal(key, ['custom', 'https://example.test/v1#' + fp].join(':'))
  const save = rows => writeFileSync(join(dir, 'provider_models_cache.json'), JSON.stringify(rows))
  const snapshot = () => authSnapshotFor(manifest, { env, home: dir })
  const models = ['a', 'x-' + fp, 'https://bad']
  save({ [key]: { fp, at: 5, models }, canonical: { models: ['c'] } })
  const first = snapshot()
  assert.deepEqual(first.selectCustom(url, fp), { at: 5, native: false, models: ['a'] })
  assert.equal(first.selectCustom(url, hermesEndpointFingerprint('other')), null)
  assert.equal(first.selectCustom(url, ''), null)
  // Hermes stamps a new time on every refresh. Only IDs, owner or kind are real changes.
  save({ [key]: { fp, at: 9, models }, canonical: { models: ['c'] } })
  assert.equal(snapshot().fingerprint, first.fingerprint)
  save({ [key]: { fp, at: 9, models: ['a'] }, canonical: { models: ['c'] } })
  assert.notEqual(snapshot().fingerprint, first.fingerprint)
  save({ [key]: { fp, at: 9, models, native_catalog: true }, canonical: { models: ['c'] } })
  assert.notEqual(snapshot().fingerprint, first.fingerprint)
  for (const [row, expected] of [
    [{ fp: 'other', at: 1, models: ['a'] }, null],
    [{ fp, models: ['a'] }, null],
    [{ fp, at: true, models: ['a'] }, null],
    [{ fp, at: '1', models: ['a'] }, null],
    [{ fp, at: 1, models: [] }, null],
    [{ fp, at: 1, models: [], native_catalog: true }, { at: 1, native: true, models: [] }],
  ]) {
    save({ [key]: row })
    assert.deepEqual(snapshot().selectCustom(url, fp), expected, JSON.stringify(row))
  }
}))

test('#131 a complete named listing removes deleted and session-only rows of that provider and never merges them back', { skip: NO_PYTHON }, withTemp(async (dir, t) => {
  let live = ['a', 'b', 'c']
  const fixture = await customCatalogFixture(dir, t, (req, res) => {
    if (req.url !== '/models') return res.writeHead(404).end()
    res.end(JSON.stringify({ data: live.map(id => ({ id })) }))
  }, { leaks: [hermesEndpointFingerprint('private-key')], runtime: true })
  const { svc, base, configure, refresh, advance, now, saveCache, manifest } = fixture
  configure({ providers: { example: { base_url: base, api_key: 'private-key' } } })
  const cache = models => saveCache(Object.fromEntries([
    hermesNamedRow(base, 'private-key', models, now() / 1000), ['vendor', ordinaryRow('vendor', ['m'], { at: now() / 1000 })],
  ]))
  cache(['a', 'b', 'c'])
  assert.deepEqual((await refresh()).sort(), ['custom:example:a', 'custom:example:b', 'custom:example:c', 'vendor:m'])
  const { profileId } = svc.getEntry(manifest.id)
  // A session lists a row the endpoint never listed, and an unrelated one.
  svc.recordExternalModels(manifest.id, 'hermes', ['custom:example:session', 'other:session'], { profileId, sharedEfforts: ['high'] })
  live = ['a', 'b']
  advance(1000)
  const expected = ['custom:example:a', 'custom:example:b', 'other:session', 'vendor:m']
  const synced = await svc.refreshOne(manifest.id, { force: true })
  assert.deepEqual(synced.models.map(m => m.id).sort(), expected)
  // #127 every surviving row still shows the profile's shared efforts.
  assert.ok(synced.models.every(m => JSON.stringify(m.reasoningEfforts) === '["high"]'))
  // Neither the TTL revalidation nor a later manual refresh merges the old cache row back.
  let polled = []
  for (let i = 0; i < 40 && !polled.length; i++) { advance(20_000); polled = svc.pollAuthChanges() }
  assert.deepEqual(polled, [manifest.id])
  assert.deepEqual((await svc.refreshOne(manifest.id)).models.map(m => m.id).sort(), expected)
  assert.deepEqual((await refresh({ force: true })).sort(), expected)
  // A named row change alone is a local change: it is noticed, throttled, then reprobed.
  advance(1000)
  cache(['a'])
  live = ['a']
  assert.deepEqual(svc.pollAuthChanges(), [])
  advance(300_000)
  assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
  assert.deepEqual((await svc.refreshOne(manifest.id)).models.map(m => m.id).sort(), ['custom:example:a', 'vendor:m'])
}))

test('#131 while the endpoint is down, a newer Hermes row of the same identity replaces retained rows and an older one does not', withTemp(async (dir, t) => {
  let up = true
  const { svc, base, configure, refresh, advance, now, saveCache, manifest } = await customCatalogFixture(dir, t, (req, res) => {
    if (!up || req.url !== '/models') return res.writeHead(503).end()
    res.end(JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }))
  }, { leaks: [hermesEndpointFingerprint('private-key')] })
  configure({ providers: { example: { base_url: base, api_key: 'private-key' } } })
  saveCache(Object.fromEntries([hermesNamedRow(base, 'private-key', ['a', 'b'], 0)]))
  const all = ['custom:example:a', 'custom:example:b', 'custom:example:c']
  advance(10_000)
  assert.deepEqual((await refresh()).sort(), all)
  up = false
  advance(10_000)
  assert.deepEqual((await refresh({ force: true })).sort(), all, 'the row predates the last confirmed listing')
  assert.deepEqual(svc.getEntry(manifest.id).staleIds, ['custom:example:c'])
  assert.match(svc.getEntry(manifest.id).reason, /不完整/)
  // Hermes refreshes its own row later and no longer lists b or c.
  advance(10_000)
  saveCache(Object.fromEntries([hermesNamedRow(base, 'private-key', ['a'], now() / 1000)]))
  advance(300_000)
  assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
  assert.deepEqual((await svc.refreshOne(manifest.id)).models.map(m => m.id), ['custom:example:a'])
  assert.deepEqual(svc.getEntry(manifest.id).staleIds, [])
}))

test('#131 rows of an unreachable endpoint expire after the stale window, survive restarts until then and never an identity change', withTemp(async (dir, t) => {
  let up = true
  const fixture = await customCatalogFixture(dir, t, (req, res) => {
    if (!up || req.url !== '/models') return res.writeHead(401).end()
    res.end(JSON.stringify({ data: [{ id: 'a' }] }))
  })
  const { svc, base, configure, refresh, advance, now, env, manifest } = fixture
  const config = key => configure({ providers: { example: { base_url: base, api_key: key } } })
  config('private-one')
  assert.deepEqual(await refresh(), ['custom:example:a'])
  up = false
  // Manual refreshes within a second share one probe, so step by at least that much.
  advance(HERMES_STALE_RETAIN_MS - 1000)
  assert.deepEqual(await refresh({ force: true }), ['custom:example:a'])
  const disk = () => JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8')).entries[manifest.id]
  // The endpoint identity's last confirmation is persisted with the IDs it confirmed.
  assert.deepEqual(Object.values(disk().named['custom:example'].entries), [{ ids: ['a'], at: 0 }])
  svc.dispose()
  const open = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, home: dir, env, clock: now })
  const restarted = open()
  try {
    assert.deepEqual((await restarted.refreshOne(manifest.id, { force: true })).models.map(m => m.id), ['custom:example:a'])
    advance(1000)
    assert.deepEqual((await restarted.refreshOne(manifest.id, { force: true })).models, [], 'expired')
    assert.deepEqual(disk().named['custom:example'].entries, {})
    assert.deepEqual(disk().staleIds, [])
    up = true
    advance(1000)
    assert.deepEqual((await restarted.refreshOne(manifest.id, { force: true })).models.map(m => m.id), ['custom:example:a'])
    // The same slug on other credentials is another source, even while both fail.
    up = false
    config('private-two')
    advance(1000)
    assert.deepEqual((await restarted.refreshOne(manifest.id, { force: true })).models, [])
    up = true
    config('private-one')
    advance(1000)
    assert.deepEqual((await restarted.refreshOne(manifest.id, { force: true })).models.map(m => m.id), ['custom:example:a'])
  } finally { restarted.dispose() }
  const probe = async svc => (await svc.refreshOne(manifest.id, { force: true })).models.map(m => m.id)
  // Owners are persisted: credentials changed while the service was stopped keep nothing.
  up = false
  config('private-two')
  const again = open()
  try {
    assert.deepEqual(await probe(again), [])
    up = true
    config('private-one')
    advance(1000)
    assert.deepEqual(await probe(again), ['custom:example:a'])
    // An unreadable configuration keeps the rows and the owners known before it.
    up = false
    writeFileSync(join(fixture.profile, 'config.yaml'), 'private-broken')
    advance(1000)
    assert.deepEqual(await probe(again), ['custom:example:a'])
    config('private-two')
    advance(1000)
    assert.deepEqual(await probe(again), [])
    // Removing the provider removes its rows at once.
    up = true
    config('private-one')
    advance(1000)
    assert.deepEqual(await probe(again), ['custom:example:a'])
    up = false
    configure({ providers: {} })
    advance(1000)
    assert.deepEqual(await probe(again), [])
  } finally { again.dispose() }
  assert.doesNotMatch(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8'), /private-|127\.0\.0\.1/)
}))

test('#131 entries sharing a slug count as complete only when each of them listed; each keeps only its own rows', withTemp(async (dir, t) => {
  let one = ['a', 'b']
  let two = ['c']
  const { svc, base, configure, refresh, advance, manifest } = await customCatalogFixture(dir, t, (req, res) => {
    const list = req.url === '/one/models' ? one : req.url === '/two/models' ? two : null
    if (!list) return res.writeHead(401).end()
    res.end(JSON.stringify({ data: list.map(id => ({ id })) }))
  })
  configure({
    custom_providers: [{ name: 'demo', base_url: base + '/one', api_key: 'private-one' }],
    providers: { demo: { base_url: base + '/two', api_key: 'private-two' } },
  })
  assert.deepEqual((await refresh()).sort(), ['custom:demo:a', 'custom:demo:b', 'custom:demo:c'])
  one = ['a']
  two = null
  advance(1000)
  // The first endpoint listed completely without b. Only the failing second one keeps its rows.
  assert.deepEqual((await refresh({ force: true })).sort(), ['custom:demo:a', 'custom:demo:c'], 'one entry failed')
  assert.match(svc.getEntry(manifest.id).reason, /不完整/)
  two = ['c']
  advance(1000)
  assert.deepEqual((await refresh({ force: true })).sort(), ['custom:demo:a', 'custom:demo:c'])
  assert.doesNotMatch(svc.getEntry(manifest.id).reason, /不完整/)
}))

test('#131 one failing provider keeps only its own rows while a complete one in the same scan drops its deleted rows', withTemp(async (dir, t) => {
  // acme keeps answering, demo goes down and comes back.
  let acme = ['g1', 'g2']
  let demo = ['b1', 'b2']
  const { svc, base, configure, refresh, advance, manifest } = await customCatalogFixture(dir, t, (req, res) => {
    const list = req.url === '/acme/models' ? acme : req.url === '/demo/models' ? demo : null
    if (!list) return res.writeHead(401).end()
    res.end(JSON.stringify({ data: list.map(id => ({ id })) }))
  })
  configure({ providers: {
    acme: { base_url: base + '/acme', api_key: 'private-acme' },
    demo: { base_url: base + '/demo', api_key: 'private-demo' },
  } })
  const ids = (prefix, list) => list.map(id => `custom:${prefix}:${id}`)
  assert.deepEqual((await refresh()).sort(), [...ids('acme', ['g1', 'g2']), ...ids('demo', ['b1', 'b2'])])
  acme = ['g1']
  demo = null
  advance(1000)
  assert.deepEqual((await refresh({ force: true })).sort(), [...ids('acme', ['g1']), ...ids('demo', ['b1', 'b2'])])
  assert.deepEqual(svc.getEntry(manifest.id).staleIds.sort(), ids('demo', ['b1', 'b2']))
  demo = ['b1']
  advance(1000)
  assert.deepEqual((await refresh({ force: true })).sort(), [...ids('acme', ['g1']), ...ids('demo', ['b1'])])
  assert.deepEqual(svc.getEntry(manifest.id).staleIds, [])
  assert.doesNotMatch(svc.getEntry(manifest.id).reason, /不完整/)
}))

test('#131 a model a complete listing deleted never returns from an unchanged older Hermes row while offline: manual refresh, TTL and restart', withTemp(async (dir, t) => {
  let live = ['a', 'b', 'c']
  const fixture = await customCatalogFixture(dir, t, (req, res) => {
    if (!live || req.url !== '/models') return res.writeHead(503).end()
    res.end(JSON.stringify({ data: live.map(id => ({ id })) }))
  }, { leaks: [hermesEndpointFingerprint('private-key')] })
  const { svc, base, configure, refresh, advance, now, env, manifest, saveCache } = fixture
  const ids = list => list.map(id => 'custom:example:' + id)
  configure({ providers: { example: { base_url: base, api_key: 'private-key' } } })
  // Hermes wrote its row while the endpoint still listed c and does not rewrite it afterwards.
  saveCache(Object.fromEntries([hermesNamedRow(base, 'private-key', ['a', 'b', 'c'], 0)]))
  advance(1000)
  assert.deepEqual((await refresh()).sort(), ids(['a', 'b', 'c']))
  live = ['a', 'b']
  advance(1000)
  assert.deepEqual((await refresh({ force: true })).sort(), ids(['a', 'b']), 'the complete listing deletes c')
  live = null
  advance(1000)
  assert.deepEqual((await refresh({ force: true })).sort(), ids(['a', 'b']), 'manual refresh while offline')
  assert.match(svc.getEntry(manifest.id).reason, /不完整/)
  let polled = []
  for (let i = 0; i < 40 && !polled.length; i++) { advance(20_000); polled = svc.pollAuthChanges() }
  assert.deepEqual(polled, [manifest.id])
  assert.deepEqual((await svc.refreshOne(manifest.id)).models.map(m => m.id).sort(), ids(['a', 'b']), 'TTL revalidation while offline')
  svc.dispose()
  const restarted = createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, home: dir, env, clock: now })
  try {
    const probe = async () => (await restarted.refreshOne(manifest.id, { force: true })).models.map(m => m.id).sort()
    assert.deepEqual(await probe(), ids(['a', 'b']), 'restart while offline')
    // The last confirmation (at 2 s) keeps a and b until its stale window ends. c never comes back.
    advance(2000 + HERMES_STALE_RETAIN_MS - 1000 - now())
    assert.deepEqual(await probe(), ids(['a', 'b']))
    advance(1000)
    assert.deepEqual(await probe(), [])
  } finally { restarted.dispose() }
}))

test('#131 entries sharing a slug: a newer Hermes row of one endpoint drops its deleted model; the other, still failing, keeps its own rows', withTemp(async (dir, t) => {
  let one = ['a']
  let two = ['b', 'c']
  const fixture = await customCatalogFixture(dir, t, (req, res) => {
    const list = req.url === '/one/models' ? one : req.url === '/two/models' ? two : null
    if (!list) return res.writeHead(503).end()
    res.end(JSON.stringify({ data: list.map(id => ({ id })) }))
  }, { leaks: ['private-one', 'private-two'].map(key => hermesEndpointFingerprint(key)) })
  const { svc, base, configure, refresh, advance, now, saveCache, manifest } = fixture
  configure({
    custom_providers: [{ name: 'demo', base_url: base + '/one', api_key: 'private-one' }],
    providers: { demo: { base_url: base + '/two', api_key: 'private-two' } },
  })
  // The first endpoint's own Hermes row is older than its listing and names only a deleted model.
  const oneRow = hermesNamedRow(base + '/one', 'private-one', ['gone'], 0)
  saveCache(Object.fromEntries([oneRow]))
  const ids = list => list.map(id => 'custom:demo:' + id)
  advance(1000)
  assert.deepEqual((await refresh()).sort(), ids(['a', 'b', 'c']))
  one = null
  two = null
  advance(1000)
  // Hermes listed the second endpoint later, without c.
  saveCache(Object.fromEntries([oneRow, hermesNamedRow(base + '/two', 'private-two', ['b'], now() / 1000)]))
  advance(1000)
  assert.deepEqual((await refresh({ force: true })).sort(), ids(['a', 'b']))
  assert.deepEqual(svc.getEntry(manifest.id).staleIds, ids(['a']))
  const records = JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8')).entries[manifest.id].named['custom:demo']
  assert.deepEqual(Object.values(records.entries).sort((x, y) => x.at - y.at), [{ ids: ['a'], at: 1000 }, { ids: ['b'], at: 2000 }])
  // The second endpoint answers again with c. The first one still fails and still keeps a only.
  two = ['b', 'c']
  advance(1000)
  assert.deepEqual((await refresh({ force: true })).sort(), ids(['a', 'b', 'c']))
  assert.deepEqual(svc.getEntry(manifest.id).staleIds, ids(['a']))
}))

test('#131 ordinary rows count only with the identity and age the installed Hermes accepts: 60 s fallback, 300 s native, 1 h fresh, 7 d stale, restart', {
  skip: NO_PYTHON,
}, withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const bin = hermesStub(dir)
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: bin }
  let now = 0
  const open = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, home: dir, env, clock: () => now })
  let svc = open()
  const save = rows => writeFileSync(join(dir, 'provider_models_cache.json'), JSON.stringify(rows))
  const probe = async () => (await svc.refreshOne(manifest.id, { force: true })).models.map(m => m.id).sort()
  const at = (ms, check) => async () => { now = ms; return check() }
  const day = 24 * 3600 * 1000
  try {
    save({
      plain: ordinaryRow('plain', ['p', 'gated-p'], { at: 0 }),
      curated: ordinaryRow('curated', ['f', 'gated-f'], { at: 0, fallback: true }),
      ollama: ordinaryRow('ollama', ['o', 'gated-o'], { at: 0 }),
      // Another identity, none, no write time, a boolean one, an empty generic catalog, an unnormalized key.
      wrong: { ...ordinaryRow('wrong', ['w'], { at: 0 }), fp: ordinaryIdentity('plain') },
      unowned: { models: ['u'], at: 0 },
      undated: { fp: ordinaryIdentity('undated'), models: ['d'] },
      flag: ordinaryRow('flag', ['b'], { at: true }),
      empty: ordinaryRow('empty', [], { at: 0 }),
      // Hermes reads a provider's row under its normalized key only, even when the identity would match.
      Upper: ordinaryRow('upper', ['x'], { at: 0 }),
    })
    assert.deepEqual(await probe(), ['curated:f', 'ollama:gated-o', 'ollama:o', 'plain:gated-p', 'plain:p'])
    svc.recordExternalModels(manifest.id, 'hermes', ['plain:session'])
    // Manual refreshes within a second share one probe, so each step is at least that far apart.
    for (const [ms, expected] of [
      [59_000, ['curated:f', 'ollama:gated-o', 'ollama:o', 'plain:gated-p', 'plain:p', 'plain:session']],
      [60_000, ['ollama:gated-o', 'ollama:o', 'plain:gated-p', 'plain:p', 'plain:session']],
      [299_000, ['ollama:gated-o', 'ollama:o', 'plain:gated-p', 'plain:p', 'plain:session']],
      [300_000, ['ollama:o', 'plain:gated-p', 'plain:p', 'plain:session']],
      [3_599_000, ['ollama:o', 'plain:gated-p', 'plain:p', 'plain:session']],
    ]) assert.deepEqual(await at(ms, probe)(), expected, `at ${ms} ms`)
    // No file changes, yet the row leaves its fresh hour: the TTL scan notices.
    now = 3_599_000 + 600_000
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    await settle(svc)
    assert.deepEqual(svc.getCachedModels().map(m => m.id).sort(), ['ollama:o', 'plain:p', 'plain:session'])
    assert.deepEqual(await at(7 * day - 1000, probe)(), ['ollama:o', 'plain:p', 'plain:session'])
    // A restart keeps the catalog, and the rows still expire on Hermes' clock without any file change.
    // Only the session report keeps its usual rule.
    svc.dispose()
    svc = open()
    assert.deepEqual(svc.getCachedModels().map(m => m.id).sort(), ['ollama:o', 'plain:p', 'plain:session'])
    assert.deepEqual(await at(7 * day, probe)(), ['plain:session'])
    // A changed credential identity serves no row that Hermes wrote for the old one. (The changed file
    // also ends the session report's carry-over, as for any local change.)
    save({ plain: ordinaryRow('plain', ['p'], { at: now / 1000 }) })
    assert.deepEqual(await probe(), ['plain:p'])
    writeFileSync(join(dir, '.env'), 'KEY=rotated\n')
    now += 1000
    assert.deepEqual(await probe(), [])
    save({ plain: ordinaryRow('plain', ['p'], { at: now / 1000, env: 'KEY=rotated\n' }) })
    now += 1000
    assert.deepEqual(await probe(), ['plain:p'])
    assert.match(svc.getEntry(manifest.id).reason, /^已读取/)
    // While Hermes cannot judge, nothing new is listed; known rows end with the row's stale window.
    const runtime = join(dir, '.hermes-runtime', 'runtime.json')
    const saved = readFileSync(runtime)
    writeFileSync(runtime, 'private-unsupported')
    save({ plain: ordinaryRow('plain', ['p'], { at: now / 1000, env: 'KEY=rotated\n' }), other: ordinaryRow('other', ['n'], { at: now / 1000 }) })
    now += 1000
    assert.deepEqual(await probe(), [], 'the file changed, so nothing unjudged is carried')
    writeFileSync(runtime, saved)
    now += 1000
    assert.deepEqual(await probe(), ['plain:p'])
    writeFileSync(runtime, 'private-unsupported')
    now += 1000
    assert.deepEqual(await probe(), ['plain:p'], 'unchanged files carry the known row')
    assert.match(svc.getEntry(manifest.id).reason, /不完整/)
    now += 7 * day
    assert.deepEqual(await probe(), [], 'not beyond the row\'s stale window')
    writeFileSync(runtime, saved)
    assert.doesNotMatch(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8'), /private-/)
  } finally { svc.dispose() }
}))

test('#131 a version 2 catalog cache is revalidated once on upgrade; the cache written is version 3, which older builds ignore', {
  skip: NO_PYTHON,
}, withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  writeHermesProfile(dir, 'listed')
  const open = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, home: dir, env })
  const cachePath = join(dir, 'model-catalog-cache.json')
  let svc = open()
  try {
    assert.deepEqual((await svc.refreshOne(manifest.id)).models.map(m => m.id), ['example:listed'])
  } finally { svc.dispose() }
  const written = JSON.parse(readFileSync(cachePath, 'utf8'))
  assert.equal(written.version, 3)
  // What an older build leaves behind: version 2 with rows it never checked, beside a session report.
  const entry = written.entries[manifest.id]
  writeFileSync(cachePath, JSON.stringify({ ...written, version: 2, entries: { ...written.entries, [manifest.id]: {
    ...entry, models: [...entry.models, { id: 'custom:demo:old' }, { id: 'example:session' }], runtimeIds: ['example:session'],
  } } }))
  svc = open()
  try {
    assert.deepEqual(svc.getCachedModels().map(m => m.id), ['example:listed', 'custom:demo:old', 'example:session'])
    assert.deepEqual((await svc.refreshOne(manifest.id, { force: true })).models.map(m => m.id), ['example:listed', 'example:session'])
  } finally { svc.dispose() }
  assert.equal(JSON.parse(readFileSync(cachePath, 'utf8')).version, 3)
}))

// #131 A fake Hermes with one named endpoint `key` (default `local`; `ollama` makes it native Ollama) whose
// generic /models answers `state.listing` and native /api/tags `state.tags`, each a 503 when null, and the
// configured current model custom:<key>:current. `state.requests` counts /models requests, `state.tagRequests`
// /api/tags ones; `state.during`, when set, runs once while a listing request is in flight, before it answers.
async function currentModelFixture(dir, t, { discoverFn, key = 'local', entry = {} } = {}) {
  const state = { listing: ['listed'], tags: null, requests: 0, tagRequests: 0, during: null }
  const server = createServer((req, res) => {
    if (req.url === '/api/tags') {
      state.tagRequests++
      if (!state.tags) return res.writeHead(503).end()
      return res.end(JSON.stringify({ models: state.tags.map(name => ({ name, model: name })) }))
    }
    state.requests++
    if (!state.listing || req.url !== '/v1/models') return res.writeHead(503).end()
    const during = state.during
    state.during = null
    during?.()
    res.end(JSON.stringify({ data: state.listing.map(id => ({ id })) }))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  const url = `http://127.0.0.1:${server.address().port}/v1`
  writeFileSync(join(dir, 'providers.json'), JSON.stringify({ [key]: { base_url: url, api_key: 'private-key', ...entry } }))
  writeFileSync(join(dir, 'config.yaml'), `model: {provider: custom:${key}, default: current}\n`)
  // Hermes' config reader, its runtime and the default-model parser only. Anything else is an unexpected launch.
  const bin = fakeHermes(dir, {
    arms: '  config) if [ "$3" = providers ]; then cat "$ROOT/providers.json"; else printf null; fi ;;',
    defaultReply: `read -r line; printf '["custom:${key}","current"]'`,
    unexpected: '/usr/bin/touch "$ROOT/unexpected"; exit 1',
  })
  const manifest = createHarnessRegistry().get('hermes-acp')
  let now = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, dataDir: dir, home: dir, clock: () => now,
    env: { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: bin, ROOT: dir }, ...(discoverFn && { discoverFn }),
  })
  t.after(() => svc.dispose())
  const probe = async () => {
    const entry = await svc.refreshOne(manifest.id, { force: true })
    assert.equal(existsSync(join(dir, 'unexpected')), false)
    assert.equal(existsSync(join(dir, 'state.db')), false)
    assert.doesNotMatch(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8'), /private-|127\.0\.0\.1/)
    return entry.models.map(m => [m.id, Boolean(m.isDefault)])
  }
  return {
    state, url, probe, advance: ms => { now += ms }, now: () => now, reason: () => svc.getEntry(manifest.id).reason,
    cache: rows => writeFileSync(join(dir, 'provider_models_cache.json'), JSON.stringify(Object.fromEntries(rows))),
    configure: changes => writeFileSync(join(dir, 'providers.json'), JSON.stringify({ [key]: { base_url: url, api_key: 'private-key', ...changes } })),
  }
}

test('#131 the configured current model stays beside a listing; a fresh empty native catalog clears its provider until it expires', {
  skip: NO_PYTHON,
}, withTemp(async (dir, t) => {
  const { state, url, probe, advance, now, cache } = await currentModelFixture(dir, t, { key: 'ollama' })
  assert.deepEqual(await probe(), [['custom:ollama:current', true], ['custom:ollama:listed', false]])
  state.listing = null
  advance(1000)
  cache([hermesNamedRow(url, 'private-key', [], now() / 1000, { native_catalog: true })])
  assert.deepEqual(await probe(), [], 'neither listed nor current rows of an authoritatively empty provider')
  advance(300_000)
  assert.deepEqual(await probe(), [['custom:ollama:current', true]], 'the empty catalog is authoritative only while fresh')
  // A canonical row of the same name is part of that provider too.
  cache([hermesNamedRow(url, 'private-key', [], now() / 1000, { native_catalog: true }), ['ollama', ordinaryRow('ollama', ['twin'], { at: now() / 1000 })]])
  assert.deepEqual(await probe(), [])
  advance(300_000)
  // The current model comes back with the provider, beside the ordinary row that lists another model.
  assert.deepEqual(await probe(), [['custom:ollama:current', true], ['ollama:twin', false]])
}))

test('#131 a usable native catalog outranks a non-empty generic listing: fresh empty clears, fresh replaces, stale is still served', {
  skip: NO_PYTHON,
}, withTemp(async (dir, t) => {
  const { state, url, probe, advance, now, cache, reason } = await currentModelFixture(dir, t, { key: 'ollama' })
  // The generic /models listing answers `listed` throughout, /api/tags never. Neither is requested while a
  // native row would be served, since a usable one decides the catalog either way.
  const requested = async () => {
    const before = [state.tagRequests, state.requests]
    const models = await probe()
    return [models, state.tagRequests - before[0], state.requests - before[1]]
  }
  assert.deepEqual(await requested(), [[['custom:ollama:current', true], ['custom:ollama:listed', false]], 1, 1])
  advance(1000)
  cache([hermesNamedRow(url, 'private-key', [], now() / 1000, { native_catalog: true })])
  assert.deepEqual(await requested(), [[], 0, 0], 'a fresh empty native catalog clears the provider and its current model')
  advance(1000)
  cache([hermesNamedRow(url, 'private-key', ['n'], now() / 1000, { native_catalog: true })])
  assert.deepEqual(await requested(), [[['custom:ollama:current', true], ['custom:ollama:n', false]], 0, 0], 'a fresh native catalog replaces the listing')
  assert.doesNotMatch(reason(), /不完整/)
  advance(300_000)
  assert.deepEqual(await requested(), [[['custom:ollama:current', true], ['custom:ollama:n', false]], 0, 0], 'stale, it is still served before the listing')
  assert.match(reason(), /不完整/)
  // Past the stale window Hermes no longer serves the native row: /api/tags fails, the listing is the catalog again.
  advance(HERMES_STALE_RETAIN_MS)
  assert.deepEqual(await requested(), [[['custom:ollama:current', true], ['custom:ollama:listed', false]], 1, 1])
}))

test('#131 native Ollama endpoints: /api/tags replaces declared models and an empty answer clears the provider; declared models never pin it', {
  skip: NO_PYTHON,
}, withTemp(async (dir, t) => {
  const { state, url, probe, advance, now, cache, configure } = await currentModelFixture(dir, t, { key: 'ollama', entry: { models: ['pinned'] } })
  const requested = async () => {
    const before = [state.tagRequests, state.requests]
    const models = await probe()
    return [models, state.tagRequests - before[0], state.requests - before[1]]
  }
  const current = ['custom:ollama:current', true]
  // /api/tags down: the generic listing beside the declared model, as Hermes falls back (probe N8).
  assert.deepEqual(await requested(), [[current, ['custom:ollama:pinned', false], ['custom:ollama:listed', false]], 1, 1])
  // /api/tags answers: its models alone, without the generic request (N6).
  state.tags = ['tagged']
  advance(1000)
  assert.deepEqual(await requested(), [[current, ['custom:ollama:tagged', false]], 1, 0])
  // An empty answer is authoritative: nothing of the provider, not even its current model (N11).
  state.tags = []
  advance(1000)
  assert.deepEqual(await requested(), [[], 1, 0])
  // A fresh empty native row decides without any request, whatever shape declares models (N1-N5): Hermes
  // normalizes them into a mapping before _models_config_is_allowlist, so none of them pins the catalog.
  state.tags = ['tagged']
  for (const models of [['pinned'], 'pinned', { pinned: { context_length: 8 } }, { pinned: {}, __explicit_model_allowlist__: true }]) {
    for (const extra of [{}, { models_discovered: true }]) {
      configure({ models, ...extra })
      advance(1000)
      cache([hermesNamedRow(url, 'private-key', [], now() / 1000, { native_catalog: true })])
      assert.deepEqual(await requested(), [[], 0, 0], JSON.stringify({ models, ...extra }))
    }
  }
}))

test('#131 under an endpoint Hermes does not read natively, a non-empty native row replaces declared models and the listing without a request, fresh or stale', {
  skip: NO_PYTHON,
}, withTemp(async (dir, t) => {
  const { state, url, probe, advance, now, cache, reason } = await currentModelFixture(dir, t, { entry: { models: ['pinned'] } })
  const requested = async () => {
    const before = [state.tagRequests, state.requests]
    const models = await probe()
    return [models, state.tagRequests - before[0], state.requests - before[1]]
  }
  const current = ['custom:local:current', true]
  state.tags = ['tagged']
  // cached_fetch_api_models returns the row as _NativePickerModelList whatever cache entry point it came through,
  // and _entry_catalog puts it in place of the declared models: probes GK3 (0 s), GK4 (600 s, inside the generic
  // 1 h TTL) and GK5 (2 h, stale-served while Hermes refreshes off-thread) all list `n` alone, with no request.
  for (const age of [0, 600, 7200]) {
    advance(1000)
    cache([hermesNamedRow(url, 'private-key', ['n'], now() / 1000 - age, { native_catalog: true })])
    assert.deepEqual(await requested(), [[current, ['custom:local:n', false]], 0, 0], `${age} s`)
    // Only the stale row is a refresh that failed; 600 s is still fresh on the generic TTL.
    assert.equal(/不完整/.test(reason()), age === 7200, `${age} s`)
  }
  // The same row without native_catalog is a generic one: listed beside the declared models.
  advance(1000)
  cache([hermesNamedRow(url, 'private-key', ['n'], now() / 1000)])
  assert.deepEqual(await requested(), [[current, ['custom:local:pinned', false], ['custom:local:listed', false]], 0, 1])
}))

test('#131 an empty native row under an endpoint Hermes does not read natively is never authoritative; keyless endpoints are not discovered', {
  skip: NO_PYTHON,
}, withTemp(async (dir, t) => {
  const { state, url, probe, advance, now, cache, configure, reason } = await currentModelFixture(dir, t, { entry: { models: ['pinned'] } })
  const requested = async () => {
    const before = [state.tagRequests, state.requests]
    const models = await probe()
    return [models, state.tagRequests - before[0], state.requests - before[1]]
  }
  const current = ['custom:local:current', true]
  // `local` on an ordinary port is no Ollama: the empty native row does not clear the provider (probes GK1, GK2,
  // N13) and is read as a generic row, so WishRun still asks the listing first, as it does beside any generic row
  // (reconciliation F2; Hermes itself serves the row and asks nothing); /api/tags is never asked.
  state.tags = ['tagged']
  cache([hermesNamedRow(url, 'private-key', [], now() / 1000, { native_catalog: true })])
  assert.deepEqual(await requested(), [[current, ['custom:local:pinned', false], ['custom:local:listed', false]], 0, 1])
  state.listing = null
  advance(1000)
  cache([hermesNamedRow(url, 'private-key', [], now() / 1000, { native_catalog: true })])
  // Down, the listing tries the URL with and without /v1, as probe_api_models does.
  assert.deepEqual(await requested(), [[current, ['custom:local:pinned', false]], 0, 2])
  // Without a key, and with key_cmd only, which _entry_catalog never runs, Hermes discovers nothing: the
  // declared models are the catalog and no request is made (K1, K2, D4).
  state.listing = ['listed']
  for (const changes of [{ api_key: '' }, { api_key: '', key_cmd: 'printf private-cmd' }]) {
    configure({ models: ['pinned'], ...changes })
    advance(1000)
    assert.deepEqual(await requested(), [[current, ['custom:local:pinned', false]], 0, 0], JSON.stringify(changes))
    // The declared models are the whole catalog, not what is left of a refresh that failed.
    assert.doesNotMatch(reason(), /不完整/, JSON.stringify(changes))
  }
  configure({ api_key: '' })
  advance(1000)
  assert.deepEqual(await requested(), [[current], 0, 0])
}))

test('#131 entries and declared models as acp_adapter reads them: legacy entries ignore `enabled`, duplicates collapse, a string `models` declares nothing', withTemp(async (dir, t) => {
  const { base, configure, refresh } = await customCatalogFixture(dir, t, (req, res) => {
    if (!req.url.startsWith('/f/')) return res.writeHead(404).end()
    res.end(JSON.stringify({ data: [{ id: 'listed' }] }))
  })
  const off = { discover_models: false }
  configure({
    custom_providers: [
      // A legacy entry has no enabled flag in Hermes' normalized view, so it stays (probe D1).
      { name: 'local', base_url: base + '/a', enabled: false, models: ['one'], ...off },
      { name: 'demo', base_url: base + '/b', models: ['first'], ...off },
    ],
    providers: {
      // The same display name, URL and model as an earlier entry: get_compatible_custom_providers drops it (D3).
      demo: { base_url: base + '/b', models: ['second'], ...off },
      gone: { base_url: base + '/c', enabled: 'off', models: ['x'], ...off },
      // A disabled block is left out before duplicates are counted, so it claims neither its key nor its display
      // name, URL and model: this later block repeating them stays (D14).
      'demo-gw': { name: 'gone', base_url: base + '/c', models: ['kept'], ...off },
      // A string declares nothing (S1); the entry's model still does (S6).
      acme: { base_url: base + '/d', models: 'pinned', default_model: 'd', ...off },
      example: { base_url: base + '/e', models: { A: {}, __discovered_model_catalog__: true, __x__: {}, a: {} }, ...off },
      // discover_models: 'off' is not one of _discover_flag's false words, so it still discovers.
      gateway: { base_url: base + '/f', discover_models: 'off', api_key: 'private-f' },
    },
  })
  assert.deepEqual((await refresh()).sort(), [
    'custom:acme:d', 'custom:demo-gw:kept', 'custom:demo:first', 'custom:example:A', 'custom:example:__x__', 'custom:gateway:listed', 'custom:local:one',
  ])
}))

// #131 providers: blocks for one provider_key, `one` (URL /one) and `two` (URL /two), beside a `demo` block that never
// collides. `hermes config get providers --json` prints the blocks in config.yaml order, and
// get_compatible_custom_providers keeps the first block of each key once trimmed and lowercased.
async function providerKeyScan(dir, t) {
  const { base, configure, refresh, advance } = await customCatalogFixture(dir, t, (req, res) => res.writeHead(404).end())
  const off = { discover_models: false }
  const one = { base_url: base + '/one', models: ['one'], ...off }
  const two = { base_url: base + '/two', models: ['two'], ...off }
  const demo = { base_url: base + '/three', models: ['keep'], ...off }
  const scan = async (...blocks) => {
    configure({ providers: Object.fromEntries(blocks) })
    advance(1000)
    return (await refresh({ force: true })).sort()
  }
  return { scan, one, two, demo }
}

test('#131 providers: keys equal up to case are one provider_key: only the first block in config order is listed', withTemp(async (dir, t) => {
  const { scan, one, two, demo } = await providerKeyScan(dir, t)
  // The review's vector {local: one, LOCAL: two}: in that file order `one` stays (probe D7). Written with
  // safe_dump's sorted keys, as the review's probe did, LOCAL comes first and only `two` stays (D11).
  assert.deepEqual(await scan(['local', one], ['demo', demo], ['LOCAL', two]), ['custom:demo:keep', 'custom:local:one'])
  assert.deepEqual(await scan(['LOCAL', two], ['demo', demo], ['local', one]), ['custom:demo:keep', 'custom:local:two'])
  // The spelling does not matter, only the order (D8).
  assert.deepEqual(await scan(['LOCAL', one], ['demo', demo], ['local', two]), ['custom:demo:keep', 'custom:local:one'])
  // D13: a disabled block claims no key, but _named_custom_provider_catalogs drops every block of its key.
  assert.deepEqual(await scan(['local', { ...one, enabled: false }], ['demo', demo], ['LOCAL', two]), ['custom:demo:keep'])
}))

test('#131 providers: keys equal up to surrounding whitespace are one provider_key: only the first block in config order is listed', withTemp(async (dir, t) => {
  const { scan, one, two, demo } = await providerKeyScan(dir, t)
  // The review's vector {local: one, ' local ': two} in that order (D9), and written sorted (D12).
  assert.deepEqual(await scan(['local', one], ['demo', demo], [' local ', two]), ['custom:demo:keep', 'custom:local:one'])
  assert.deepEqual(await scan([' local ', two], ['demo', demo], ['local', one]), ['custom:demo:keep', 'custom:local:two'])
  // D10.
  assert.deepEqual(await scan([' local ', one], ['demo', demo], ['local', two]), ['custom:demo:keep', 'custom:local:one'])
}))

test('#131 an endpoint Hermes classifies by probing is native only while /api/tags answers like Ollama', withTemp(async (dir, t) => {
  // `Ollama` asks for Ollama but providers.ollama points elsewhere, so Hermes probes /api/tags
  // (should_use_ollama_native_catalog); the same probe is its catalog when it answers. The `ollama` block shares
  // its provider_key once lowercased and comes later, so it is never listed (probe N15); it still sets the base.
  let tags = { models: [{ name: 't', model: 't' }] }
  const requests = []
  const { base, configure, refresh, advance } = await customCatalogFixture(dir, t, (req, res) => {
    requests.push(req.url)
    if (req.url === '/one/api/tags') return tags ? res.end(JSON.stringify(tags)) : res.writeHead(503).end()
    if (req.url === '/one/models') return res.end(JSON.stringify({ data: [{ id: 'listed' }] }))
    res.writeHead(404).end()
  })
  configure({ providers: {
    Ollama: { base_url: base + '/one', api_key: 'private-one' },
    ollama: { base_url: base + '/two', discover_models: false, models: ['two'] },
  } })
  const scan = async () => {
    advance(1000)
    requests.length = 0
    return [(await refresh({ force: true })).sort(), [...requests]]
  }
  assert.deepEqual(await scan(), [['custom:ollama:t'], ['/one/api/tags']])
  // Not Ollama (down, or a malformed answer): an ordinary endpoint, listed generically.
  for (const answer of [null, { models: [{}] }, { models: [{ name: 't' }, 'x'] }]) {
    tags = answer
    assert.deepEqual(await scan(), [['custom:ollama:listed'], ['/one/api/tags', '/one/models']], JSON.stringify(answer))
  }
  // An empty answer is still Ollama's, and authoritative.
  tags = { models: [] }
  assert.deepEqual(await scan(), [[], ['/one/api/tags']])
}))

test('#131 a fresh empty ordinary ollama row is not authoritative: the configured current model stays', { skip: NO_PYTHON }, withTemp(async dir => {
  // Hermes v1.0.4 marks a provider empty only from named endpoints (probes O1, O3); its built-in rows carry no
  // native_catalog_empty, so build_model_state keeps the current model.
  const bin = fakeHermes(dir, {
    arms: '  config) printf null ;;',
    defaultReply: `read -r line; printf '["ollama","current"]'`,
    unexpected: '/usr/bin/touch "$ROOT/unexpected"; exit 1',
  })
  writeFileSync(join(dir, 'config.yaml'), 'model: {provider: ollama, default: current}\n')
  const manifest = createHarnessRegistry().get('hermes-acp')
  let now = 0
  const svc = createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, home: dir, clock: () => now, env: { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: bin, ROOT: dir } })
  try {
    const probe = async () => (await svc.refreshOne(manifest.id, { force: true })).models.map(m => [m.id, Boolean(m.isDefault)])
    writeFileSync(join(dir, 'provider_models_cache.json'), JSON.stringify({ ollama: ordinaryRow('ollama', ['o'], { at: 0 }) }))
    assert.deepEqual(await probe(), [['ollama:current', true], ['ollama:o', false]])
    now += 1000
    writeFileSync(join(dir, 'provider_models_cache.json'), JSON.stringify({ ollama: ordinaryRow('ollama', [], { at: now / 1000 }) }))
    assert.deepEqual(await probe(), [['ollama:current', true]], 'fresh and empty')
    assert.equal(existsSync(join(dir, 'unexpected')), false)
  } finally { svc.dispose() }
}))

// Like probeHarnessCatalog, but its named entries carry no time of their own (`confirmedAt`).
async function undatedCatalog(...args) {
  const res = await probeHarnessCatalog(...args)
  for (const provider of res.namedProviders?.values() ?? []) for (const e of provider.entries) delete e.confirmedAt
  return res
}

for (const [label, discoverFn] of [['the entry', undefined], ['the scan', undatedCatalog]]) {
  test(`#131 a confirmation is dated when ${label} had its listing: a Hermes row written during the request never brings back a model it removed`, {
    skip: NO_PYTHON,
  }, withTemp(async (dir, t) => {
    const { state, url, probe, advance, now, cache } = await currentModelFixture(dir, t, { discoverFn })
    const current = ['custom:local:current', true]
    state.listing = ['a', 'b']
    assert.deepEqual(await probe(), [current, ['custom:local:a', false], ['custom:local:b', false]])
    // The scan starts at 1 s. At 1.5 s Hermes writes its own row, still with b; at 2 s the listing answers without b.
    advance(1000)
    state.listing = ['a']
    state.during = () => {
      advance(500)
      cache([hermesNamedRow(url, 'private-key', ['a', 'b'], now() / 1000)])
      advance(500)
    }
    assert.deepEqual(await probe(), [current, ['custom:local:a', false]])
    assert.equal(now(), 2000)
    // Offline from now on: Hermes serves its 1.5 s row, which is older than the listing that removed b,
    // on manual refresh, TTL revalidation and after the row turns stale.
    state.listing = null
    for (const step of [1000, 60_000, 3_600_000]) {
      advance(step)
      assert.deepEqual(await probe(), [current, ['custom:local:a', false]], `${step} ms later`)
    }
    // A row Hermes writes after that listing is its later view and stands in full.
    advance(1000)
    cache([hermesNamedRow(url, 'private-key', ['a', 'c'], now() / 1000)])
    assert.deepEqual(await probe(), [current, ['custom:local:a', false], ['custom:local:c', false]])
  }))
}

test('#131 the configured current model is restored when other ordinary providers list models and no listing names it', {
  skip: NO_PYTHON,
}, withTemp(async (dir, t) => {
  const { state, probe, advance, now, cache } = await currentModelFixture(dir, t)
  cache([['deepseek', ordinaryRow('deepseek', ['d'], { at: now() / 1000 })]])
  assert.deepEqual(await probe(), [['custom:local:current', true], ['deepseek:d', false], ['custom:local:listed', false]])
  // Listed by the endpoint as well: one row, still marked as the current model.
  state.listing = ['listed', 'current']
  advance(1000)
  assert.deepEqual(await probe(), [['custom:local:current', true], ['deepseek:d', false], ['custom:local:listed', false]])
}))

test('#131 a fresh empty native catalog of one entry empties the provider while another entry of the same slug is offline: manual refresh, restart and later failed scans', {
  skip: NO_PYTHON,
}, withTemp(async (dir, t) => {
  // Two endpoints share the slug `ollama`: the providers.ollama block (/one), native Ollama, and a legacy entry of
  // the same name (/two), an ordinary endpoint. Each generic /models answers its list, or 503 when null; /api/tags
  // never answers. The second one also lists the configured current model, custom:ollama:current.
  const lists = { one: ['a', 'b'], two: ['c', 'current'] }
  const server = createServer((req, res) => {
    const list = lists[/^\/(one|two)\/models$/.exec(req.url)?.[1]]
    if (!list) return res.writeHead(503).end()
    res.end(JSON.stringify({ data: list.map(id => ({ id })) }))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  const base = `http://127.0.0.1:${server.address().port}`
  writeFileSync(join(dir, 'custom_providers.json'), JSON.stringify([{ name: 'ollama', base_url: base + '/two', api_key: 'private-two' }]))
  writeFileSync(join(dir, 'providers.json'), JSON.stringify({ ollama: { base_url: base + '/one', api_key: 'private-one' } }))
  writeFileSync(join(dir, 'config.yaml'), 'model: {provider: custom:ollama, default: current}\n')
  const bin = fakeHermes(dir, {
    arms: '  config) case "$3" in providers|custom_providers) /bin/cat "$ROOT/$3.json" ;; *) printf null ;; esac ;;',
    defaultReply: `read -r line; printf '["custom:ollama","current"]'`,
    unexpected: '/usr/bin/touch "$ROOT/unexpected"; exit 1',
  })
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: bin, ROOT: dir }
  let now = 0
  const advance = ms => { now += ms }
  const open = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, home: dir, env, clock: () => now })
  let svc = open()
  t.after(() => svc.dispose())
  const leak = new RegExp(['private-', '127\\.0\\.0\\.1', ...['private-one', 'private-two'].map(key => hermesEndpointFingerprint(key))].join('|'))
  // Models with their default mark and stale IDs, in memory and on disk.
  const probe = async () => {
    const entry = await svc.refreshOne(manifest.id, { force: true })
    assert.equal(existsSync(join(dir, 'unexpected')), false)
    assert.equal(existsSync(join(dir, 'state.db')), false)
    const text = readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8')
    assert.doesNotMatch(text, leak)
    const disk = JSON.parse(text).entries[manifest.id]
    return [entry.models.map(m => [m.id, Boolean(m.isDefault)]).sort(), entry.staleIds, disk.models.map(m => m.id).sort(), disk.staleIds]
  }
  // A canonical row of the same name is part of that provider too.
  const twin = ['ollama', ordinaryRow('ollama', ['twin'], { at: 0 })]
  const cache = rows => writeFileSync(join(dir, 'provider_models_cache.json'), JSON.stringify(Object.fromEntries([twin, ...rows])))
  cache([])
  const all = [['custom:ollama:a', false], ['custom:ollama:b', false], ['custom:ollama:c', false], ['custom:ollama:current', true], ['ollama:twin', false]]
  assert.deepEqual(await probe(), [all, [], all.map(([id]) => id), []])
  // At 1 s Hermes writes an empty native catalog for the first endpoint, which still answers a non-empty
  // generic listing; the second endpoint goes offline. Its last confirmation (at 0 s, c and current) is still live.
  advance(1000)
  lists.two = null
  cache([hermesNamedRow(base + '/one', 'private-one', [], now / 1000, { native_catalog: true })])
  const emptied = [[], [], [], []]
  assert.deepEqual(await probe(), emptied, 'neither confirmed, same-name nor current rows of an authoritatively empty provider')
  lists.one = null
  advance(1000)
  assert.deepEqual(await probe(), emptied, 'a later scan with both endpoints offline')
  svc.dispose()
  svc = open()
  advance(1000)
  assert.deepEqual(await probe(), emptied, 'restart')
  advance(1000)
  assert.deepEqual(await probe(), emptied, 'a failed scan after the restart')
  // Once the empty catalog is stale, the provider is no longer empty: the current model and the canonical
  // row come back, but no model the failing endpoint confirmed before the provider was emptied.
  advance(300_000)
  assert.deepEqual((await probe())[0], [['custom:ollama:current', true], ['ollama:twin', false]])
}))

test('#137 Hermes watch follows launcher, target and stamp without changing profile or opening ACP', { skip: NO_PYTHON }, withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const tree = join(dir, 'hermes-agent')
  const bin = join(tree, '.venv', 'bin')
  mkdirSync(bin, { recursive: true })
  const stamp = join(tree, 'install-stamp.json')
  const target = join(bin, 'hermes')
  const wrapper = join(dir, 'hermes')
  const marker = join(dir, 'unexpected')
  const install = version => writeFileSync(stamp, JSON.stringify({ displayVersion: version }))
  install('1.0.1')
  writeFileSync(wrapper, `#!/bin/sh\nexec "${target}" "$@"\n`, { mode: 0o755 })
  // #131 Only the runtime lookup that judges ordinary rows may run.
  writeFileSync(target, `#!/bin/sh\n${runtimeLookup(dir)}touch "${marker}"\n`, { mode: 0o755 })
  writeHermesProfile(dir, 'local')
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: wrapper }
  const registry = { list: () => [manifest] }
  let now = 0, probes = 0, updates = 0
  const open = () => createHarnessDiscoveryService({ registry, dataDir: dir, env, home: dir,
    clock: () => now, onChange: () => updates++,
    discoverFn: (...args) => { probes++; return probeHarnessCatalog(...args) },
  })
  let svc = open()
  const id = manifest.id
  try {
    const initial = await svc.refreshOne(id)
    svc.recordExternalModels(id, 'hermes', ['old'], { sharedEfforts: ['high'] })
    // #229 A changed installation is read again on the next poll: its catalog does not wait out the reprobe interval
    // (the clock never moves here).
    for (const change of [() => fs.appendFileSync(wrapper, '\n'), () => fs.appendFileSync(target, '# changed\n'), () => install('1.0.22')]) {
      change()
      assert.deepEqual(svc.pollAuthChanges(), [id])
      const entry = await svc.refreshOne(id)
      assert.equal(entry.authFingerprint, initial.authFingerprint)
      assert.deepEqual(entry.models.map(m => [m.id, m.reasoningEfforts]), [['example:local', ['high']]])
      assert.deepEqual(svc.pollAuthChanges(), [])
    }
    assert.equal(updates, 4)
    assert.equal(harnessStatus({ manifest, env, discovery: svc.getEntry(id) }).installedVersion, '1.0.22')
    svc.dispose()
    svc = open()
    await svc.refreshOne(id)
    assert.equal(probes, 4)
    svc.dispose()
    const cache = join(dir, 'model-catalog-cache.json')
    const old = JSON.parse(readFileSync(cache))
    delete old.entries[id].binaryId
    writeFileSync(cache, JSON.stringify(old))
    svc = open()
    assert.deepEqual(svc.getCachedModels()[0].reasoningEfforts, ['high'])
    await svc.refreshOne(id)
    assert.equal(probes, 5)
    assert.match(JSON.parse(readFileSync(cache)).entries[id].binaryId, /^[a-f0-9]{64}$/)
    svc.dispose()
    svc = open()
    assert.deepEqual(svc.pollAuthChanges(), [])
    assert.equal(probes, 5)
    writeHermesProfile(join(dir, 'profiles', 'team'), 'other')
    writeFileSync(join(dir, 'active_profile'), 'team')
    install('1.0.33')
    assert.deepEqual((await svc.refreshOne(id, { force: true })).models.map(m => [m.id, m.reasoningEfforts]), [['example:other', undefined]])
    assert.equal(existsSync(marker), false)
  } finally { svc.dispose() }
}))

// #229 replaces the #137 rule "the process is recycled once every session it holds is released": a session held for
// days kept the old installation running. Now only the turn already on the wire stays with the replaced process.
test('#229 Hermes upgrade during an active prompt: the turn ends on the replaced process, everything new runs on the new install', { skip: NO_PYTHON }, withTemp(async (dir, t) => {
  useHermesHome(t, dir)
  writeHermesProfile(dir, 'current')
  const manifest = createHarnessRegistry().get('hermes-acp')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  mkdirSync(join(dir, 'hermes-agent'))
  const path = join(bin, 'hermes')
  const lookup = runtimeLookup(dir)
  const install = version => {
    writeFileSync(path, `#!/bin/sh\n${lookup}exit 1\n# ${version}\n`, { mode: 0o755 })
    writeFileSync(join(dir, 'hermes-agent', 'install-stamp.json'), JSON.stringify({ baseVersion: version }))
  }
  install('1.0.1')
  const old = process.env.INFINITE_CODE_HERMES_BIN
  process.env.INFINITE_CODE_HERMES_BIN = path
  t.after(() => {
    if (old === undefined) delete process.env.INFINITE_CODE_HERMES_BIN
    else process.env.INFINITE_CODE_HERMES_BIN = old
  })
  const begun = Promise.withResolvers(), reply = Promise.withResolvers()
  const clients = []
  let opened = 0
  const adapter = createAcpAdapter({ manifest, cwd: dir, log: silentLog, clientFactory: opts => {
    const client = { version: `1.0.${clients.length + 1}`, notify: opts.onNotification, wire: [], disposed: false }
    const first = clients.push(client) === 1
    return { running: true, async start() {}, async dispose() { client.disposed = true },
      async initialize() { return { agentInfo: { version: client.version } } },
      async request(method) {
        client.wire.push(method)
        if (method === 'session/prompt') {
          if (!first) return { stopReason: 'end_turn' }
          begun.resolve()
          return reply.promise
        }
        assert.equal(method, 'session/new')
        return { sessionId: String(++opened), models: { availableModels: ['old-a', 'old-b'].map(modelId => ({ modelId })) } }
      },
    }
  } })
  const core = createCoreEngine({ registry: { list: () => [manifest], get: () => manifest }, dataDir: dir,
    workspaceDir: dir, adapters: { hermes: adapter }, harnessAutoProbe: false, log: silentLog })
  const refresh = () => core.dispatchRpc('refresh-harnesses', { id: manifest.id })
  const retired = () => clients.filter(c => c.disposed).length
  const stopped = async n => { while (retired() < n) await nextTurn() }
  try {
    await refresh()
    await adapter.createSession({ sessionId: 'active', cwd: dir })
    const turn = adapter.prompt('active', 'test')
    // The public call is active before its first awaited lookup sends the wire request.
    install('1.0.2')
    assert.equal(adapter.checkHermesInstall(), true)
    // The replaced process keeps the turn it runs. The new install is started at once (preflight).
    assert.equal(retired(), 0)
    await begun.promise
    const result = await refresh()
    assert.equal(retired(), 0)
    assert.equal(clients.length, 2)
    const status = result.state.harnesses[0].status
    assert.equal(status.installedVersion, '1.0.2')
    assert.equal(status.follow.runningVersion, '1.0.2')
    assert.equal(status.follow.preflight.state, 'ok')
    assert.deepEqual(status.follow.draining.map(d => [d.version, d.calls, d.sessions]), [['1.0.1', 1, 1]])
    assert.deepEqual([status.follow.lastSwitch.from, status.follow.lastSwitch.to], ['1.0.1', '1.0.2'])
    assert.equal(status.modelCount, 1)
    assert.deepEqual(result.models.map(m => m.id), ['example:current'])
    // A late report of the replaced process changes nothing.
    clients[0].notify('session/update', { sessionId: '1', update: { sessionUpdate: 'config_option_update',
      configOptions: [{ category: 'thought_level', options: ['late'] }] } })
    const afterLate = await core.dispatchRpc('get-model-catalog', { harness: manifest.id })
    assert.equal(afterLate.models[0].reasoningEfforts, undefined)
    // A session opened while the old turn still runs is opened on the new install.
    await adapter.createSession({ sessionId: 'meanwhile', cwd: dir })
    assert.deepEqual(clients[1].wire, ['session/new'])
    reply.resolve({ stopReason: 'end_turn' })
    assert.equal((await turn).stopReason, 'end_turn')
    // That turn was the last thing on the wire of the replaced process: it is stopped without waiting for any
    // session to be released, and the session moves to the new install.
    await stopped(1)
    assert.equal(clients[0].disposed, true)
    assert.equal(adapter.agentInfo.version, '1.0.2')
    while (adapter.followStatus().draining.length) await nextTurn()
    await adapter.createSession({ sessionId: 'active', cwd: dir })
    assert.equal((await adapter.prompt('active', 'again')).stopReason, 'end_turn')
    assert.deepEqual(clients[0].wire, ['session/new', 'session/prompt'], 'nothing reached the replaced process after the upgrade')
    assert.deepEqual(clients[1].wire, ['session/new', 'session/new', 'session/prompt'])
    // The next upgrade finds only idle sessions: the process is replaced on the refresh that sees it.
    install('1.0.3')
    await refresh()
    await stopped(2)
    assert.equal(clients.length, 3)
    assert.equal((await adapter.detect()).version, '1.0.3')
  } finally { reply.resolve({}); await core.dispose(); await adapter.dispose() }
}))

test('#229 idle Hermes sessions move to the new install on the refresh that sees it; the replaced process gets no further call', withTemp(async (dir, t) => {
  useHermesHome(t, dir)
  const manifest = createHarnessRegistry().get('hermes-acp')
  const registry = { list: () => [manifest], get: () => manifest }
  const path = stubCli(join(dir, 'bin'), 'hermes')
  const tree = join(dir, 'hermes-agent')
  mkdirSync(tree)
  const stamp = join(tree, 'install-stamp.json')
  const install = version => writeFileSync(stamp, JSON.stringify({ displayVersion: version }))
  install('1.0.1')
  const old = process.env.INFINITE_CODE_HERMES_BIN
  process.env.INFINITE_CODE_HERMES_BIN = path
  t.after(() => {
    if (old === undefined) delete process.env.INFINITE_CODE_HERMES_BIN
    else process.env.INFINITE_CODE_HERMES_BIN = old
  })
  const calls = []
  const adapter = createAcpAdapter({ manifest, cwd: dir, log: silentLog, clientFactory: ({ command }) => {
    const version = hermesInstallVersion(command)
    const modelId = version === '1.0.1' ? 'A' : 'B'
    calls.push('spawn-' + modelId)
    const call = name => calls.push(`${modelId}:${name}`)
    return { running: true, async start() {}, async dispose() { call('dispose') },
      async initialize() { return { agentInfo: { version }, agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } } },
      notify(method) { call(method) },
      async request(method, params) {
        call(method)
        if (method === 'session/new') return { sessionId: `${modelId}${calls.length}`, models: { availableModels: [{ modelId }] } }
        if (method === 'session/resume') return { models: { availableModels: [{ modelId }] } }
        return { stopReason: 'end_turn' }
      },
    }
  } })
  const core = createCoreEngine({ registry, dataDir: dir, workspaceDir: dir, adapters: { hermes: adapter },
    harnessAutoProbe: false, log: silentLog })
  const open = sessionId => adapter.createSession({ sessionId, cwd: dir })
  const disk = () => JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'))).entries[manifest.id]
  try {
    const one = await open('one')
    await open('two')
    await adapter.prompt('one', 'first')
    assert.deepEqual(calls, ['spawn-A', 'A:session/new', 'A:session/new', 'A:session/prompt'])
    assert.deepEqual(disk().models.map(m => m.id), ['A'])
    install('1.0.22')
    await core.dispatchRpc('refresh-harnesses', { id: manifest.id })
    while (adapter.followStatus().draining.length) await nextTurn()
    // Both sessions were idle: the replaced process is stopped at once (no session/close: the sessions live on),
    // and the new install is started because the old one was in use.
    assert.deepEqual(calls.slice(4), ['A:dispose', 'spawn-B'])
    assert.equal(adapter.agentInfo.version, '1.0.22')
    assert.equal((await adapter.detect()).version, '1.0.22')
    // Their next call restores them on the new install by ACP session id.
    assert.equal(adapter.hasSession('one'), false)
    const statuses = []
    const off = adapter.onUpdate(e => { if (e.type === 'status') statuses.push(e.message) })
    assert.equal((await open('one')).sessionId, one.sessionId)
    off()
    assert.deepEqual(statuses, ['本机引擎已更新（1.0.1 → 1.0.22）; session restored'])
    await adapter.prompt('one', 'again')
    assert.deepEqual(calls.slice(6), ['B:session/resume', 'B:session/prompt'])
    await adapter.discardSession('one')
    await adapter.discardSession('two')
    await open('new')
    assert.equal(calls.filter(c => c.startsWith('A:')).length, 4, 'nothing reached the replaced process after the upgrade')
    assert.equal(calls.filter(c => c.startsWith('spawn-')).length, 2)
    assert.deepEqual(disk().models.map(m => m.id), ['B'])
    const status = (await core.dispatchRpc('get-state')).harnesses[0].status
    assert.equal(status.modelCount, 1)
    assert.equal(status.installedVersion, '1.0.22')
    assert.equal(status.follow.switches, 1)
  } finally { await core.dispose(); await adapter.dispose() }
}))

test('#137 runtime B before local reprobe replaces A and preserves profile-local models and shared efforts', { skip: NO_PYTHON }, withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const id = manifest.id
  const bin = hermesStub(dir)
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: bin }
  const open = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, env, dataDir: dir, home: dir })
  const rows = entry => entry.models.map(m => [m.id, m.reasoningEfforts])
  const disk = () => JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'))).entries[id]
  const levels = ['high']
  writeHermesProfile(dir, 'local')
  let svc = open()
  try {
    const { profileId, binaryId } = await svc.refreshOne(id)
    const a = { profileId, binaryId, sharedEfforts: levels }
    svc.recordExternalModels(id, 'hermes', ['A'], a)
    assert.deepEqual(rows(disk()), [['example:local', levels], ['A', levels]])
    svc.dispose()
    fs.appendFileSync(bin, '\n')
    svc = open()
    const b = { profileId, binaryId: hermesBinaryId(bin) }
    svc.recordExternalModels(id, 'hermes', ['B'], b)
    const expected = [['example:local', levels], ['B', levels]]
    assert.deepEqual(rows(svc.getEntry(id)), expected)
    assert.equal(disk().binaryId, b.binaryId)
    assert.deepEqual(rows(disk()), expected)
    svc.recordExternalModels(id, 'hermes', ['late-A'], { ...a, sharedEfforts: ['late'] })
    assert.deepEqual(rows(disk()), expected)
    svc.dispose()
    svc = open()
    assert.deepEqual(svc.pollAuthChanges(), [id])
    assert.deepEqual(rows(await svc.refreshOne(id)), expected)
    writeHermesProfile(join(dir, 'profiles', 'team'), 'team')
    writeFileSync(join(dir, 'active_profile'), 'team')
    const team = await svc.refreshOne(id, { force: true })
    svc.recordExternalModels(id, 'hermes', ['late'], b)
    assert.deepEqual(rows(disk()), [['example:team', undefined]])
    svc.recordExternalModels(id, 'hermes', ['team-B'], { ...b, profileId: team.profileId, sharedEfforts: ['low'] })
    assert.deepEqual(rows(disk()), [['example:team', ['low']], ['team-B', ['low']]])
    writeFileSync(join(dir, 'active_profile'), 'default')
    // A default process may report before the local scan. The team rows still cached must not follow it.
    svc.recordExternalModels(id, 'hermes', ['B'], b)
    assert.deepEqual(rows(disk()), [['B', levels]])
    assert.equal(disk().profileId, profileId)
    assert.deepEqual(rows(await svc.refreshOne(id, { force: true })), expected)
  } finally { svc.dispose() }
}))

test('#137 late local probe from A cannot replace runtime-only B after a same-profile upgrade', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const id = manifest.id
  const bin = stubCli(dir, 'hermes')
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: bin }
  const result = Promise.withResolvers()
  const svc = createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, env,
    discoverFn: () => result.promise })
  const report = model => svc.recordExternalModels(id, 'hermes', [model], { binaryId: hermesBinaryId(bin) })
  try {
    report('A')
    const inFlight = svc.refreshOne(id)
    assert.equal(svc.isProbing(id), true)
    fs.appendFileSync(bin, '\n')
    report('B')
    assert.deepEqual(svc.getCachedModels().map(m => m.id), ['B'])
    result.resolve({ ok: true, stage: 'local', models: ['obsolete'] })
    await inFlight
    const entry = JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'))).entries[id]
    assert.deepEqual(entry.models.map(m => m.id), ['B'])
    assert.equal(entry.binaryId, hermesBinaryId(bin))
    assert.equal(harnessStatus({ manifest, env, discovery: entry }).modelCount, 1)
  } finally { svc.dispose() }
}))

// An absolute launch command keeps discovery on this stub even while it is missing.
function stubHermesDiscovery(dir, local) {
  const base = createHarnessRegistry().get('hermes-acp')
  const bin = stubCli(join(dir, 'bin'), 'hermes')
  const manifest = { ...base, launch: { ...base.launch, command: bin } }
  writeHermesProfile(dir, 'unused')
  writeHermesProfile(join(dir, 'profiles', 'team'), 'unused')
  const open = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, env: { HERMES_HOME: dir },
    dataDir: dir, home: dir,
    discoverFn: async (_, { hermesHome }) => ({ ok: true, stage: 'local', models: hermesHome.endsWith('team') ? ['team-local'] : local() }) })
  const disk = () => JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'))).entries[manifest.id]
  const ids = entry => entry.models.map(m => m.id).sort()
  // The profile a process launched now would report, without writing a cache.
  const profileOf = () => hermesProfileId(resolveHermesDiscoveryHome({ env: { HERMES_HOME: dir }, home: dir, args: manifest.launch.args }))
  return { id: manifest.id, bin, open, disk, ids, profileOf }
}

test('#137 IDs reported by B survive its local scan even when A listed them locally and B config drops them', withTemp(async dir => {
  let local = ['local', 'shared', 'A-only']
  const { id, bin, open, disk, ids } = stubHermesDiscovery(dir, () => local)
  const efforts = entry => [...new Set(entry.models.map(m => JSON.stringify(m.reasoningEfforts)))]
  let svc = open()
  try {
    const { profileId, binaryId: a } = await svc.refreshOne(id)
    svc.recordExternalModels(id, 'hermes', ['A-only', 'A-run'], { profileId, binaryId: a, sharedEfforts: ['high'] })
    assert.deepEqual(disk().runtimeIds, ['A-only', 'A-run'])
    fs.appendFileSync(bin, '\n')
    const b = hermesBinaryId(bin)
    const report = models => svc.recordExternalModels(id, 'hermes', models, { profileId, binaryId: b })
    report(['B-only'])
    // shared is already listed as an A local row. B reporting it changes ownership, not the picker.
    report(['shared', 'B-only'])
    assert.deepEqual(ids(disk()), ['A-only', 'B-only', 'local', 'shared'])
    assert.deepEqual(disk().runtimeIds, ['B-only', 'shared'])
    svc.dispose()
    svc = open()
    // B's own config removes shared and adds B-local before its first local scan.
    local = ['local', 'B-local']
    const scanned = await svc.refreshOne(id, { force: true })
    for (const entry of [scanned, disk()]) {
      assert.deepEqual(ids(entry), ['B-local', 'B-only', 'local', 'shared'])
      assert.deepEqual(entry.runtimeIds, ['B-only', 'shared'])
      assert.equal(entry.binaryId, b)
    }
    assert.deepEqual(efforts(scanned), ['["high"]'])
    // C lists shared locally before any C process reports. B's ownership does not carry over.
    fs.appendFileSync(bin, '\n')
    local = ['local', 'shared']
    const c = await svc.refreshOne(id, { force: true })
    for (const entry of [c, disk()]) {
      assert.deepEqual(ids(entry), ['local', 'shared'])
      assert.deepEqual(entry.runtimeIds, [])
    }
    writeFileSync(join(dir, 'active_profile'), 'team')
    const team = await svc.refreshOne(id, { force: true })
    report(['leak'])
    svc.recordExternalModels(id, 'hermes', ['leak'], { profileId, binaryId: hermesBinaryId(bin) })
    for (const entry of [team, disk()]) {
      assert.deepEqual(entry.models.map(m => [m.id, m.reasoningEfforts]), [['team-local', undefined]])
      assert.deepEqual(entry.runtimeIds, [])
    }
    writeFileSync(join(dir, 'active_profile'), 'default')
    assert.deepEqual((await svc.refreshOne(id, { force: true })).models.map(m => [m.id, m.reasoningEfforts]),
      [['local', ['high']], ['shared', ['high']]])
  } finally { svc.dispose() }
}))

test('#137 a late A report while the command is missing mid-upgrade keeps the B catalog', withTemp(async dir => {
  const { id, bin, open, disk, ids } = stubHermesDiscovery(dir, () => ['local'])
  const svc = open()
  try {
    const { profileId, binaryId: a } = await svc.refreshOne(id)
    fs.appendFileSync(bin, '\n')
    const b = hermesBinaryId(bin)
    svc.recordExternalModels(id, 'hermes', ['B'], { profileId, binaryId: b })
    fs.renameSync(bin, bin + '.moving')
    svc.recordExternalModels(id, 'hermes', ['late-A'], { profileId, binaryId: a })
    // B itself may still report: the same installation does not replace anything.
    svc.recordExternalModels(id, 'hermes', ['B-more'], { profileId, binaryId: b })
    fs.renameSync(bin + '.moving', bin)
    svc.recordExternalModels(id, 'hermes', ['late-A'], { profileId, binaryId: a })
    for (const entry of [svc.getEntry(id), disk()]) {
      assert.deepEqual(ids(entry), ['B', 'B-more', 'local'])
      assert.deepEqual(entry.runtimeIds, ['B', 'B-more'])
      assert.equal(entry.binaryId, b)
    }
  } finally { svc.dispose() }
}))

test('#137 acceptRuntimeReport admits the cached installation, the installed one, or an unnamed report only', () => {
  const b = { binaryId: 'b' }
  for (const [prev, report, current, expected] of [
    [b, { binaryId: 'b' }, '', true], // B while its command is missing
    [b, { binaryId: 'a' }, 'b', false],
    [b, { binaryId: 'a' }, '', false],
    [b, { binaryId: 'c' }, 'c', true],
    [null, { binaryId: 'a' }, 'b', false], // empty or other-profile cache
    [null, { binaryId: 'a' }, '', false],
    [null, { binaryId: 'b' }, 'b', true],
    [{ binaryId: '' }, { binaryId: 'a' }, 'b', false],
    [null, {}, 'b', true],
    [b, { binaryId: '' }, '', true],
  ]) assert.equal(acceptRuntimeReport(prev, report, current), expected, JSON.stringify([prev, report, current]))
})

test('#137 with nothing cached, a late A report is refused once B is installed, efforts included', withTemp(async dir => {
  const { id, bin, open, disk, ids, profileOf } = stubHermesDiscovery(dir, () => ['local'])
  const cache = join(dir, 'model-catalog-cache.json')
  const svc = open()
  try {
    const profileId = profileOf()
    const a = hermesBinaryId(bin)
    fs.appendFileSync(bin, '\n')
    const b = hermesBinaryId(bin)
    svc.recordExternalModels(id, 'hermes', ['late-A'], { profileId, binaryId: a, sharedEfforts: ['stale'] })
    assert.equal(svc.getEntry(id), null)
    assert.equal(existsSync(cache), false)
    svc.recordExternalModels(id, 'hermes', ['B'], { profileId, binaryId: b, sharedEfforts: ['deep'] })
    for (const entry of [svc.getEntry(id), disk()]) {
      assert.deepEqual(entry.models.map(m => [m.id, m.reasoningEfforts]), [['B', ['deep']]])
      assert.equal(entry.binaryId, b)
    }
    assert.deepEqual(ids(svc.getEntry(id)), ['B'])
    assert.deepEqual(Object.values(JSON.parse(readFileSync(cache)).hermesEfforts), [['deep']])
  } finally { svc.dispose() }
}))

test('#137 a late default report from A cannot replace a team cache once B is installed; B then replaces it alone', withTemp(async dir => {
  const { id, bin, open, disk, ids, profileOf } = stubHermesDiscovery(dir, () => ['local'])
  const selector = join(dir, 'active_profile')
  const svc = open()
  try {
    const defaultId = profileOf()
    const a = hermesBinaryId(bin)
    writeFileSync(selector, 'team')
    const team = await svc.refreshOne(id)
    assert.notEqual(team.profileId, defaultId)
    fs.appendFileSync(bin, '\n')
    const b = hermesBinaryId(bin)
    writeFileSync(selector, 'default')
    svc.recordExternalModels(id, 'hermes', ['late-A'], { profileId: defaultId, binaryId: a, sharedEfforts: ['stale'] })
    for (const entry of [svc.getEntry(id), disk()]) {
      assert.deepEqual(ids(entry), ['team-local'])
      assert.equal(entry.profileId, team.profileId)
      assert.equal(entry.binaryId, a)
    }
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'))).hermesEfforts, {})
    svc.recordExternalModels(id, 'hermes', ['B'], { profileId: defaultId, binaryId: b, sharedEfforts: ['deep'] })
    for (const entry of [svc.getEntry(id), disk()]) {
      assert.deepEqual(entry.models.map(m => [m.id, m.reasoningEfforts]), [['B', ['deep']]])
      assert.equal(entry.profileId, defaultId)
      assert.equal(entry.binaryId, b)
      assert.deepEqual(entry.runtimeIds, ['B'])
    }
  } finally { svc.dispose() }
}))

test('#137 a refused late A report changes neither the B catalog nor the profile shared efforts', withTemp(async dir => {
  const { id, bin, open, disk, profileOf } = stubHermesDiscovery(dir, () => ['local'])
  const cache = join(dir, 'model-catalog-cache.json')
  const rows = entry => entry.models.map(m => [m.id, m.reasoningEfforts])
  let svc = open()
  try {
    const { profileId, binaryId: a } = await svc.refreshOne(id)
    assert.equal(profileOf(), profileId)
    fs.appendFileSync(bin, '\n')
    const b = hermesBinaryId(bin)
    svc.recordExternalModels(id, 'hermes', ['B'], { profileId, binaryId: b, sharedEfforts: ['keep'] })
    const expected = [['local', ['keep']], ['B', ['keep']]]
    svc.recordExternalModels(id, 'hermes', ['late-A'], { profileId, binaryId: a, sharedEfforts: ['stale'] })
    // An effort-only update from A is refused the same way.
    svc.recordExternalModels(id, 'hermes', [], { profileId, binaryId: a, sharedEfforts: [] })
    for (const entry of [svc.getEntry(id), disk()]) assert.deepEqual(rows(entry), expected)
    assert.deepEqual(Object.values(JSON.parse(readFileSync(cache)).hermesEfforts), [['keep']])
    svc.dispose()
    svc = open()
    assert.deepEqual(rows(svc.getEntry(id)), expected)
  } finally { svc.dispose() }
}))

test('#137 unstamped Hermes tracks the launcher and tree replacement, not arbitrary files inside it', withTemp(async dir => {
  const bin = stubCli(join(dir, 'bin'), 'hermes')
  const tree = join(dir, 'hermes-agent')
  const bare = hermesBinaryId(bin)
  assert.ok(bare)
  assert.equal(hermesInstallVersion(bin), '')
  mkdirSync(tree)
  const first = hermesBinaryId(bin)
  assert.notEqual(first, bare)
  writeFileSync(join(tree, 'other'), 'change')
  assert.equal(hermesBinaryId(bin), first)
  fs.renameSync(tree, tree + '.old')
  mkdirSync(tree)
  assert.notEqual(hermesBinaryId(bin), first)
  assert.equal(hermesInstallVersion(bin), '')
}))

test('#137 same-path Hermes replacement refreshes fake CLI models and recovers after an offline upgrade', { skip: NO_PYTHON }, withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const bin = join(dir, 'hermes')
  const marker = join(dir, 'unexpected')
  const lookup = runtimeLookup(dir)
  const install = model => {
    const config = { demo: { base_url: 'https://example.invalid', discover_models: false, models: [model] } }
    writeFileSync(bin + '.new', `#!/bin/sh
${lookup}if [ "$1" != config ] || [ "$2" != get ]; then touch "${marker}"; exit 1; fi
if [ -f "${dir}/offline" ]; then exit 1; fi
if [ "$3" = providers ]; then echo '${JSON.stringify(config)}'; else echo null; fi
`, { mode: 0o755 })
    fs.renameSync(bin + '.new', bin)
  }
  writeHermesProfile(dir, 'fixed')
  writeFileSync(join(dir, 'config.yaml'), '{}')
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: bin }
  const open = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, env, home: dir })
  let svc = open()
  const refresh = async () => (await svc.refreshOne(manifest.id, { force: true })).models.map(m => m.id)
  try {
    install('first')
    assert.deepEqual(await refresh(), ['example:fixed', 'custom:demo:first'])
    install('other')
    assert.deepEqual(await refresh(), ['example:fixed', 'custom:demo:other'])
    writeFileSync(join(dir, 'offline'), '')
    install('third')
    assert.deepEqual(await refresh(), ['example:fixed', 'custom:demo:other'])
    svc.dispose()
    svc = open()
    rmSync(join(dir, 'offline'))
    assert.deepEqual(await refresh(), ['example:fixed', 'custom:demo:third'])
    svc.dispose()
    svc = open()
    install('final')
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    assert.deepEqual(await refresh(), ['example:fixed', 'custom:demo:final'])
    assert.equal(existsSync(marker), false)
  } finally { svc.dispose() }
}))

function useHermesBin(t, path) {
  const saved = process.env.INFINITE_CODE_HERMES_BIN
  process.env.INFINITE_CODE_HERMES_BIN = path
  t.after(() => {
    if (saved === undefined) delete process.env.INFINITE_CODE_HERMES_BIN
    else process.env.INFINITE_CODE_HERMES_BIN = saved
  })
}

test('#229 an upgrade seen during a public call lets it finish on the replaced process, which then stops and reports nothing', withTemp(async (dir, t) => {
  useHermesHome(t, dir)
  const base = createHarnessRegistry().get('hermes-acp')
  const path = stubCli(join(dir, 'bin'), 'hermes')
  // An absolute launch command cannot fall back to another Hermes on PATH while it is missing.
  const manifest = { ...base, launch: { ...base.launch, command: path } }
  const calls = [], reports = [], clients = []
  const adapter = createAcpAdapter({ manifest, cwd: dir, log: silentLog, clientFactory: ({ onNotification }) => {
    const modelId = clients.length ? 'B' : 'A'
    clients.push({ notify: onNotification })
    return { running: true, async start() {}, async dispose() { calls.push(`${modelId}:dispose`) }, notify() {},
      async initialize() { return { agentInfo: { version: modelId } } },
      async request(method) {
        calls.push(`${modelId}:${method}`)
        return { sessionId: modelId + calls.length, models: { availableModels: [{ modelId }] } }
      },
    }
  } })
  adapter.onHermesCatalog(report => reports.push([report.binaryId, report.models.map(m => m.id)]))
  try {
    assert.equal((await adapter.detect()).version, 'A')
    // An installer may remove the launcher for a moment. The same file coming back is not an upgrade.
    fs.renameSync(path, path + '.moved')
    assert.equal(adapter.checkHermesInstall(), false)
    assert.ok(adapter.followStatus().missingSince > 0)
    fs.renameSync(path + '.moved', path)
    assert.equal(adapter.checkHermesInstall(), false)
    assert.equal(adapter.followStatus().missingSince, 0)
    assert.equal(adapter.agentInfo.version, 'A')
    // No session is held yet. Only the call in flight keeps the replaced process.
    const opening = adapter.createSession({ sessionId: 'early', cwd: dir })
    fs.appendFileSync(path, '\n')
    assert.equal(adapter.checkHermesInstall(), true)
    assert.deepEqual(calls, [])
    assert.equal(adapter.health().state, 'unknown', 'nothing is known about the new install yet')
    await opening
    while (adapter.followStatus().draining.length) await nextTurn()
    assert.deepEqual(calls, ['A:session/new', 'A:dispose'])
    // The answer came from a replaced install: its catalog is not reported, nor is anything it says later.
    assert.deepEqual(reports, [])
    clients[0].notify('session/update', { sessionId: 'A1', update: { sessionUpdate: 'config_option_update',
      configOptions: [{ category: 'thought_level', options: ['late'] }] } })
    assert.deepEqual(reports, [])
    // The new install was started when the old one was replaced (preflight), and takes every later call.
    assert.equal(adapter.agentInfo.version, 'B')
    await adapter.createSession({ sessionId: 'during', cwd: dir })
    assert.deepEqual(calls.slice(2), ['B:session/new'])
    assert.deepEqual(reports, [[hermesBinaryId(path), ['B']]])
    // The session the replaced process opened moved here too; this fake cannot resume it, so it is opened anew.
    assert.equal(adapter.hasSession('early'), false)
    await adapter.createSession({ sessionId: 'early', cwd: dir })
    assert.deepEqual(calls.slice(3), ['B:session/new'])
    assert.equal(clients.length, 2)
  } finally { await adapter.dispose() }
}))

test('#137 after an upgrade #127 shared efforts stay with their profile until the new process reports', { skip: NO_PYTHON }, withTemp(async (dir, t) => {
  useHermesHome(t, dir)
  const manifest = createHarnessRegistry().get('hermes-acp')
  const path = hermesStub(join(dir, 'bin'))
  const tree = join(dir, 'hermes-agent')
  mkdirSync(tree)
  const install = version => writeFileSync(join(tree, 'install-stamp.json'), JSON.stringify({ displayVersion: version }))
  install('1.0.1')
  useHermesBin(t, path)
  const selector = join(dir, 'active_profile')
  writeHermesProfile(dir, 'local')
  writeHermesProfile(join(dir, 'profiles', 'team'), 'team')
  let notify
  const adapter = createAcpAdapter({ manifest, cwd: dir, log: silentLog, clientFactory: ({ command, onNotification }) => {
    const old = hermesInstallVersion(command) === '1.0.1'
    notify = onNotification
    return { running: true, async start() {}, async dispose() {}, notify() {},
      async initialize() { return { agentInfo: { version: old ? '1.0.1' : '1.0.2' } } },
      async request(method) {
        assert.equal(method, 'session/new')
        return { sessionId: old ? 'a' : 'b',
          models: { availableModels: [{ modelId: old ? 'A' : 'B' }, { modelId: 'own', reasoningEfforts: ['low'] }] },
          configOptions: [{ category: 'thought_level', currentValue: 'x', options: old ? ['slow', 'fast'] : ['deep'] }] }
      },
    }
  } })
  const registry = { list: () => [manifest], get: () => manifest }
  const core = createCoreEngine({ registry, dataDir: dir, workspaceDir: dir, adapters: { hermes: adapter },
    harnessAutoProbe: false, log: silentLog })
  const efforts = models => Object.fromEntries(models.map(m => [m.id, m.reasoningEfforts]))
  const refresh = async () => efforts((await core.dispatchRpc('refresh-harnesses', { id: manifest.id })).models)
  const catalog = async () => efforts((await core.dispatchRpc('get-model-catalog', { harness: manifest.id })).models)
  const late = (sessionId, level) => notify('session/update', { sessionId, update: { sessionUpdate: 'config_option_update',
    configOptions: [{ category: 'thought_level', options: [level] }] } })
  const saved = () => Object.values(JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8')).hermesEfforts)
  const a = ['slow', 'fast'], b = ['deep']
  try {
    assert.deepEqual(await refresh(), { 'example:local': undefined })
    await adapter.createSession({ sessionId: 'old', cwd: dir })
    assert.deepEqual(await catalog(), { 'example:local': a, A: a, own: ['low'] })
    install('1.0.2')
    // The profile keeps its levels. Only the rows learned from the old process go.
    assert.deepEqual(await refresh(), { 'example:local': a })
    late('a', 'stale')
    assert.deepEqual(await catalog(), { 'example:local': a })
    assert.deepEqual(saved(), [a])
    await adapter.discardSession('old')
    await adapter.createSession({ sessionId: 'new', cwd: dir })
    assert.deepEqual(await catalog(), { 'example:local': b, B: b, own: ['low'] })
    writeFileSync(selector, 'team')
    assert.deepEqual(await refresh(), { 'example:team': undefined })
    late('b', 'leak')
    assert.deepEqual(await catalog(), { 'example:team': undefined })
    assert.deepEqual(saved(), [b])
    writeFileSync(selector, 'default')
    assert.deepEqual(await refresh(), { 'example:local': b })
  } finally { await core.dispose(); await adapter.dispose() }
  const restarted = createHarnessDiscoveryService({ registry, dataDir: dir, home: dir, log: silentLog,
    env: { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: path } })
  try {
    assert.deepEqual(efforts(restarted.getCachedModels()), { 'example:local': b })
  } finally { restarted.dispose() }
}))

test('#137 a launcher without a resolvable install tree or stamp keeps a stable identity and no version', withTemp(async dir => {
  assert.equal(hermesBinaryId(join(dir, 'missing')), '')
  const tree = join(dir, 'hermes-agent')
  const target = join(tree, 'venv', 'bin', 'hermes')
  const wrapper = join(dir, 'hermes')
  writeFileSync(wrapper, `#!/bin/sh\nexec "${target}" "$@"\n`, { mode: 0o755 })
  // The forwarding target does not exist yet: only the launcher identifies the installation.
  const pending = hermesBinaryId(wrapper)
  assert.match(pending, /^[a-f0-9]{64}$/)
  assert.equal(hermesBinaryId(wrapper), pending)
  assert.equal(hermesInstallVersion(wrapper), '')
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, '#!/bin/sh\n', { mode: 0o755 })
  const unstamped = hermesBinaryId(wrapper)
  assert.notEqual(unstamped, pending)
  const stamp = join(tree, 'install-stamp.json')
  mkdirSync(stamp)
  assert.equal(hermesBinaryId(wrapper), unstamped)
  assert.equal(hermesInstallVersion(wrapper), '')
  rmSync(stamp, { recursive: true })
  // An unreadable stamp still marks the replacement, without inventing a version.
  writeFileSync(stamp, '{')
  const broken = hermesBinaryId(wrapper)
  assert.notEqual(broken, unstamped)
  assert.equal(hermesInstallVersion(wrapper), '')
  writeFileSync(stamp, JSON.stringify({ displayVersion: '1.0.2', padding: 'x'.repeat(65536) }))
  assert.notEqual(hermesBinaryId(wrapper), broken)
  assert.equal(hermesInstallVersion(wrapper), '')
  writeFileSync(stamp, JSON.stringify({ displayVersion: '1.0.2' }))
  assert.equal(hermesInstallVersion(wrapper), '1.0.2')
}))

// `env` is the profile's .env, which the fake Hermes derives each row identity from.
function writeHermesProfile(base, model, env = '') {
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, 'config.yaml'), '')
  if (env) writeFileSync(join(base, '.env'), env)
  writeFileSync(join(base, 'provider_models_cache.json'), JSON.stringify({ example: ordinaryRow('example', [model], { env }) }))
}

for (const change of ['removed', 'replaced']) {
  test('Hermes saves one provider snapshot when the open cache is ' + change, { skip: NO_PYTHON }, withTemp(async (dir, t) => {
    const manifest = createHarnessRegistry().get('hermes-acp')
    const home = fs.realpathSync.native(dir)
    const env = { HERMES_HOME: home, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
    const cache = join(home, 'provider_models_cache.json')
    const saved = join(home, 'original')
    const replacement = join(home, 'replacement')
    writeHermesProfile(home, 'final')
    writeFileSync(replacement, '{"example":{"models":["intermediate"]}}')
    const fingerprint = () => authFingerprintFor(manifest, { env, home })
    const original = fingerprint()
    let now = 0
    const svc = createHarnessDiscoveryService({
      registry: { list: () => [manifest] }, dataDir: dir, env, home, clock: () => now,
    })
    const check = (model, fp) => {
      const disk = JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8'))
      for (const entry of [disk.entries[manifest.id], svc.getEntry(manifest.id)]) {
        assert.equal(entry.authFingerprint, fp)
        assert.deepEqual(entry.models.map(m => m.id), ['example:' + model])
      }
    }
    try {
      const { openSync } = fs
      let opens = 0
      t.mock.method(fs, 'openSync', (path, ...args) => {
        const first = path === cache && ++opens === 1
        const fd = openSync(path, ...args)
        if (first) {
          fs.renameSync(cache, saved)
          if (change === 'replaced') fs.renameSync(replacement, cache)
        }
        return fd
      })
      syncBuiltinESMExports()
      try {
        await svc.refreshOne(manifest.id)
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
        fs.renameSync(saved, cache)
      }
      assert.equal(fingerprint(), original)
      check('final', original)
      assert.equal(opens, 1)
      // #131 Until the cache TTL, when ordinary rows are judged again on Hermes' clock.
      while (now < 580_000) {
        now += 20_000
        assert.deepEqual(svc.pollAuthChanges(), [])
      }
      await svc.refreshOne(manifest.id, { force: true })
      check('final', original)

      // A real later update must still replace the snapshot on poll and on force.
      writeHermesProfile(home, 'polled')
      now += 300_000
      assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
      await settle(svc)
      check('polled', fingerprint())
      writeHermesProfile(home, 'manual')
      await svc.refreshOne(manifest.id, { force: true })
      check('manual', fingerprint())
    } finally {
      svc.dispose()
    }
  }))
}

test('Hermes keeps a missing provider snapshot empty until the next observation', { skip: NO_PYTHON }, withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  const missing = fingerprint()
  let now = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir, clock: () => now,
    discoverFn: (...args) => {
      if (!now) writeFileSync(join(dir, 'provider_models_cache.json'), JSON.stringify({ example: ordinaryRow('example', ['later']) }))
      return probeHarnessCatalog(...args)
    },
  })
  try {
    const first = await svc.refreshOne(manifest.id)
    assert.equal(first.authFingerprint, missing)
    assert.deepEqual(first.models, [])
    now = 300_000
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    await settle(svc)
    assert.equal(svc.getEntry(manifest.id).authFingerprint, fingerprint())
    assert.deepEqual(svc.getCachedModels().map(m => m.id), ['example:later'])
  } finally {
    svc.dispose()
  }
}))

test('Hermes resolves relative homes from the engine workspace for discovery and fingerprints', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const workspaceDir = join(dir, 'workspace')
  const team = join(workspaceDir, 'profiles', 'team')
  writeHermesProfile(team, 'team-model')
  const env = { HERMES_HOME: 'profiles/team', INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  const expected = authFingerprintFor(manifest, { env: { HERMES_HOME: team } })
  const opts = { cwd: workspaceDir, env, home: dir }
  const direct = await probeHarnessCatalog(manifest, opts)
  assert.deepEqual(direct.models.map(m => m.id), ['example:team-model'])
  assert.equal(authFingerprintFor(manifest, opts), expected)
  const svc = createHarnessDiscoveryService({ registry: { list: () => [manifest] }, workspaceDir, env, home: dir })
  try {
    const entry = await svc.refreshOne(manifest.id)
    assert.deepEqual(entry.models, direct.models)
    assert.equal(entry.authFingerprint, expected)
  } finally {
    svc.dispose()
  }
}))

test('Hermes expands environment variables before tilde for the catalog and its fingerprint', withTemp(async dir => {
  const workspace = join(dir, 'workspace')
  const team = join(workspace, 'profiles', 'team')
  writeHermesProfile(team, 'team-model')
  const inspect = hermesHomeReader(dir, { HOME: dir, ROOT: '~/workspace' })
  const expected = await inspect(team)
  assert.deepEqual(expected.ids, ['example:team-model'])
  for (const prefix of ['$HOME/workspace', '${HOME}/workspace', '~/workspace', '${ROOT}']) {
    assert.deepEqual(await inspect(prefix + '/profiles/team'), expected, prefix)
  }
}))

test('Hermes refuses a symlink followed by .. when folding it would select another profile', withTemp(async (dir, t) => {
  const workspace = join(dir, 'workspace')
  const outside = join(dir, 'outside')
  const team = join(workspace, 'profiles', 'team')
  writeHermesProfile(team, 'workspace-model')
  writeHermesProfile(join(outside, 'profiles', 'team'), 'outside-model')
  mkdirSync(join(workspace, 'plain'))
  mkdirSync(join(outside, 'child'))
  symlinkSync(join(outside, 'child'), join(workspace, 'link'), 'junction')
  const inspect = hermesHomeReader(dir, { HOME: dir }, workspace)
  const rejected = await inspect(join(dir, 'missing'))
  const expected = await inspect(team)
  assert.equal(rejected.ok, false)
  assert.deepEqual(rejected.ids, [])
  assert.deepEqual(expected.ids, ['example:workspace-model'])
  // Keep the literal .. until the directory identity has been checked.
  for (const prefix of [workspace + '/', '', '~/workspace/', '$HOME/workspace/']) {
    assert.deepEqual(await inspect(prefix + 'link/../profiles/team'), rejected)
    assert.deepEqual(await inspect(prefix + 'plain/../profiles/team'), expected)
  }
  // A matching canonical name alone is insufficient if the directory changed.
  const raw = workspace + '/plain/../profiles/team'
  const { statSync } = fs
  t.mock.method(fs, 'statSync', (path, ...args) => statSync(path === raw ? outside : path, ...args))
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await inspect(raw), rejected)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
}))

test('Hermes active_profile selects team and only team authentication changes trigger a reprobe', { skip: NO_PYTHON }, withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = join(dir, '.hermes')
  const team = join(root, 'profiles', 'team')
  const env = { HERMES_HOME: root, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  // #131 Each profile's own credentials identify its rows.
  writeHermesProfile(root, 'main-model', 'KEY=root\n')
  writeHermesProfile(team, 'team-model')
  writeFileSync(join(root, 'active_profile'), 'team\n')
  writeFileSync(join(team, 'auth.json'), '{"account":"first"}')
  const initial = fingerprint()
  let now = 0
  const calls = []
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir, clock: () => now,
    discoverFn: (...args) => { calls.push(now); return probeHarnessCatalog(...args) },
  })
  try {
    await svc.refreshAll()
    assert.deepEqual(svc.getCachedModels().map(m => m.id), ['example:team-model'])
    now = 300_000
    writeFileSync(join(root, 'auth.json'), '{"account":"other"}')
    assert.equal(fingerprint(), initial)
    assert.deepEqual(svc.pollAuthChanges(), [])
    writeFileSync(join(team, 'auth.json'), '{"account":"third"}')
    assert.notEqual(fingerprint(), initial)
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    await settle(svc)
    assert.deepEqual(calls, [0, 300_000])
    assert.equal(svc.getEntry(manifest.id).authFingerprint, fingerprint())
    assert.equal(svc.getEntry(manifest.id).checkedAt, now)
    now += 300_000
    assert.deepEqual(svc.pollAuthChanges(), [])
    writeFileSync(join(root, 'active_profile'), 'default')
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    await settle(svc)
    assert.deepEqual(calls, [0, 300_000, 600_000])
    assert.deepEqual(svc.getCachedModels().map(m => m.id), ['example:main-model'])
  } finally {
    svc.dispose()
  }
}))

test('Hermes follows the suffixed default home and fingerprints switches between identical profiles', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = process.platform === 'win32' ? join(dir, 'AppData', 'Local', 'hermes') : join(dir, '.hermes')
  const env = { INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  const model = async () => (await probeHarnessCatalog(manifest, { env, home: dir })).models[0]?.id
  writeHermesProfile(root, 'main-model')
  writeHermesProfile(root + '-dev', 'dev-model')
  writeHermesProfile(join(root, 'profiles', 'team'), 'shared-model')
  writeHermesProfile(join(root, 'profiles', 'other'), 'shared-model')
  const active = join(root, 'active_profile')
  writeFileSync(active, '\uFEFFTeam\n')
  assert.equal(await model(), 'example:shared-model')
  const team = fingerprint()
  writeFileSync(active, 'other')
  assert.notEqual(fingerprint(), team)
  assert.equal(await model(), 'example:shared-model')
  env.HERMES_DATA_DIR_SUFFIX = '-dev'
  assert.equal(await model(), 'example:dev-model')
  const dev = fingerprint()
  writeFileSync(join(root + '-dev', 'auth.json'), '{}')
  assert.notEqual(fingerprint(), dev)
}))

for (const suffix of [' Work', ' ']) {
  test('Hermes preserves literal default directory suffix ' + JSON.stringify(suffix), { skip: process.platform === 'win32' }, withTemp(async dir => {
    const manifest = createHarnessRegistry().get('hermes-acp')
    const env = { HERMES_DATA_DIR_SUFFIX: suffix, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
    const target = join(dir, '.hermes' + suffix)
    const trimmed = join(dir, '.hermes' + suffix.trim())
    writeHermesProfile(target, 'literal')
    writeHermesProfile(trimmed, 'trimmed')
    const opts = { env, home: dir }
    const real = fs.realpathSync.native(target)
    assert.ok(resolveHermesDiscoveryHome(opts) === real, 'the selected directory must include the literal suffix')
    assert.deepEqual((await probeHarnessCatalog(manifest, opts)).models.map(m => m.id), ['example:literal'])
    const fp = authFingerprintFor(manifest, opts)
    assert.equal(fp, authFingerprintFor(manifest, { ...opts, hermesHome: real }))
    writeFileSync(join(trimmed, 'auth.json'), '{"account":"other"}')
    assert.equal(authFingerprintFor(manifest, opts), fp)
    writeFileSync(join(target, 'auth.json'), '{"account":"selected"}')
    assert.notEqual(authFingerprintFor(manifest, opts), fp)
  }))
}

test('Hermes explicit profile overrides active_profile and unsafe selectors never read another directory', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = join(dir, 'custom-home')
  const pinned = join(root, 'profiles', 'pinned')
  const env = { HERMES_HOME: pinned, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  const probe = async (...args) => {
    const target = { ...manifest, launch: { ...manifest.launch, args: ['acp', ...args] } }
    return (await probeHarnessCatalog(target, { env, home: dir })).models[0]?.id
  }
  writeHermesProfile(root, 'root-model')
  writeHermesProfile(pinned, 'pinned-model')
  writeHermesProfile(join(root, 'profiles', 'team'), 'team-model')
  const active = join(root, 'active_profile')
  writeFileSync(active, 'team')
  assert.equal(await probe(), 'example:pinned-model')
  assert.equal(await probe('-p', 'Team'), 'example:team-model')
  assert.equal(await probe('--profile=default'), 'example:root-model')
  env.HERMES_HOME = root
  assert.equal(await probe('--profile', 'pinned'), 'example:pinned-model')
  mkdirSync(join(root, 'profiles', '.deleted'))
  writeFileSync(join(root, 'profiles', '.deleted', 'team'), '')
  for (const name of ['team', '..', '../profiles/pinned', 'missing', 'team/../../profiles/pinned']) {
    assert.equal(await probe('--profile', name), undefined)
    writeFileSync(active, name)
    assert.equal(await probe(), undefined)
  }
  if (process.platform !== 'win32') {
    symlinkSync(root, join(root, 'profiles', 'outside'), 'dir')
    writeFileSync(active, 'outside')
    assert.equal(await probe(), undefined)
  }
}))

test('pinned Hermes homes reject deleted profiles, markerless directories and symlink escapes', withTemp(async (dir, t) => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = join(dir, 'home')
  const profiles = join(root, 'profiles')
  const pinned = join(profiles, 'team')
  const env = { HERMES_HOME: pinned, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  const probe = () => probeHarnessCatalog(manifest, { env, home: dir })
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  writeHermesProfile(root, 'root-model')
  writeHermesProfile(pinned, 'old-model')
  // Exercise the same directory identity on case-sensitive test volumes too.
  for (const variant of ['Profiles', 'PROFILES']) {
    const alias = join(root, variant)
    if (!existsSync(alias)) symlinkSync(profiles, alias, 'junction')
  }
  writeFileSync(join(root, 'active_profile'), 'default')
  const valid = fingerprint()
  assert.equal((await probe()).models[0].id, 'example:old-model')
  env.HERMES_HOME = pinned + '/.'
  assert.equal((await probe()).models[0].id, 'example:old-model')
  assert.equal(fingerprint(), valid)
  env.HERMES_HOME = join(root, 'Profiles', 'team')
  assert.equal((await probe()).models[0].id, 'example:old-model')
  assert.equal(fingerprint(), valid)
  // Simulate distinct directories even on a case-insensitive volume.
  const { statSync } = fs
  const variant = join(root, 'Profiles')
  t.mock.method(fs, 'statSync', (path, ...args) => statSync(path === variant ? root : path, ...args))
  syncBuiltinESMExports()
  try {
    assert.deepEqual((await probe()).models, [])
    assert.notEqual(fingerprint(), valid)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  env.HERMES_HOME = pinned
  mkdirSync(join(profiles, '.deleted'))
  writeFileSync(join(profiles, '.deleted', 'team'), '')
  const invalid = fingerprint()
  assert.notEqual(invalid, valid)
  const assertRejected = async path => {
    // Keep the raw suffix until discovery. join() would remove it in the fixture.
    for (const suffix of ['', '/.']) {
      env.HERMES_HOME = path + suffix
      const result = await probe()
      assert.deepEqual(result.models, [])
      assert.equal(result.ok, false)
      assert.equal(fingerprint(), invalid)
    }
  }
  await assertRejected(pinned)
  await assertRejected(join(root, 'Profiles', 'team'))
  writeFileSync(join(pinned, 'auth.json'), '{}')
  assert.equal(fingerprint(), invalid)
  env.HERMES_HOME = join(profiles, 'markerless')
  mkdirSync(env.HERMES_HOME)
  writeFileSync(join(env.HERMES_HOME, 'provider_models_cache.json'), '{"example":{"models":["stale"]}}')
  await assertRejected(env.HERMES_HOME)
  if (process.platform !== 'win32') {
    env.HERMES_HOME = join(profiles, 'escape')
    symlinkSync(root, env.HERMES_HOME, 'dir')
    await assertRejected(env.HERMES_HOME)
    await assertRejected(join(root, 'PROFILES', 'escape'))
  }
}))

function hermesHomeReader(dir, extraEnv = {}, cwd = dir) {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { ...extraEnv, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  const opts = { env, home: dir, cwd }
  return async path => {
    env.HERMES_HOME = path
    const { ok, models } = await probeHarnessCatalog(manifest, opts)
    return { ok, ids: models.map(m => m.id), fingerprint: authFingerprintFor(manifest, opts) }
  }
}

test('Hermes directory aliases cannot bypass pinned profile checks or change their fingerprints', withTemp(async dir => {
  const inspect = hermesHomeReader(dir)
  const root = join(dir, 'home')
  const profiles = join(root, 'profiles')
  const team = join(profiles, 'team')
  const members = join(root, 'members')
  const external = join(dir, 'ext-members')
  const direct = join(dir, 'direct')
  const outside = join(dir, 'outside')
  const sub = join(team, 'sub')
  writeHermesProfile(team, 'team-sample')
  writeHermesProfile(sub, 'sub-sample')
  writeHermesProfile(outside, 'outside-sample')
  symlinkSync(profiles, members, 'junction')
  symlinkSync(profiles, external, 'junction')
  symlinkSync(team, direct, 'junction')
  symlinkSync(outside, join(profiles, 'escape'), 'junction')
  const valid = await inspect(team)
  assert.equal(valid.ids[0], 'example:team-sample')
  const aliases = [join(members, 'team'), join(external, 'team'), direct]
  for (const alias of aliases) assert.deepEqual(await inspect(alias), valid)
  assert.equal((await inspect(sub)).ids[0], 'example:sub-sample')
  mkdirSync(join(profiles, '.deleted'))
  writeFileSync(join(profiles, '.deleted', 'team'), '')
  const rejected = await inspect(team)
  assert.equal(rejected.ok, false)
  assert.deepEqual(rejected.ids, [])
  assert.notEqual(rejected.fingerprint, valid.fingerprint)
  for (const alias of [...aliases, join(members, 'escape'), join(external, 'escape'), sub]) {
    assert.deepEqual(await inspect(alias), rejected)
  }
}))

test('Hermes checks profile ancestors before intermediate symlinks can hide a deleted owner', withTemp(async dir => {
  const inspect = hermesHomeReader(dir)
  const profiles = join(dir, 'home', 'profiles')
  const team = join(profiles, 'team')
  const linked = join(profiles, 'linked')
  const outside = join(dir, 'outside')
  const deleted = join(profiles, '.deleted')
  writeHermesProfile(team, 'team-sample')
  writeHermesProfile(join(outside, 'sub'), 'outside-sample')
  symlinkSync(outside, linked, 'junction')
  symlinkSync(outside, join(team, 'extra'), 'junction')
  symlinkSync(profiles, join(dir, 'members'), 'junction')
  symlinkSync(team, join(dir, 'direct'), 'junction')
  symlinkSync(linked, join(dir, 'indirect'), 'junction')
  mkdirSync(deleted)
  writeFileSync(join(deleted, 'team'), '')
  writeFileSync(join(deleted, 'linked'), '')
  const rejected = await inspect(team)
  assert.equal(rejected.ok, false)
  assert.deepEqual(rejected.ids, [])
  assert.notEqual((await inspect(join(outside, 'sub'))).fingerprint, rejected.fingerprint)
  for (const path of [
    join(linked, 'sub'), join(team, 'extra', 'sub'), join(dir, 'indirect', 'sub'),
    join(dir, 'members', 'team', 'extra', 'sub'), join(dir, 'direct', 'extra', 'sub'),
  ]) assert.deepEqual(await inspect(path), rejected)
  rmSync(join(deleted, 'linked'))
  assert.deepEqual(await inspect(join(linked, 'sub')), rejected)
  // The named profiles container itself must not redirect outside its root.
  const alias = join(dir, 'alias-home', 'profiles')
  mkdirSync(join(dir, 'alias-home'))
  symlinkSync(dir, alias, 'junction')
  assert.deepEqual(await inspect(join(alias, 'outside', 'sub')), rejected)
}))

test('Hermes pinned name case variants must identify the same directory on either filesystem', withTemp(async (dir, t) => {
  const inspect = hermesHomeReader(dir)
  const profiles = join(fs.realpathSync.native(dir), 'home', 'profiles')
  const team = join(profiles, 'team')
  const variant = join(profiles, 'Team')
  const other = join(profiles, 'other')
  writeHermesProfile(team, 'team-sample')
  writeHermesProfile(other, 'other-sample')
  const shared = existsSync(variant)
  if (!shared) writeHermesProfile(variant, 'distinct-sample')
  const valid = await inspect(team)
  const rejected = await inspect(join(profiles, 'missing'))
  assert.equal(valid.ids[0], 'example:team-sample')
  assert.equal(rejected.ok, false)
  assert.deepEqual(await inspect(variant), shared ? valid : rejected)
  // Also exercise the opposite volume behavior using real directory stats.
  const { lstatSync } = fs
  t.mock.method(fs, 'lstatSync', (path, ...args) => {
    if (path === variant) return lstatSync(shared ? other : team, ...args)
    return lstatSync(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await inspect(variant), shared ? rejected : valid)
    mkdirSync(join(profiles, '.deleted'))
    writeFileSync(join(profiles, '.deleted', 'team'), '')
    assert.deepEqual(await inspect(variant), rejected)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.deepEqual(await inspect(variant), rejected)
}))

test('Hermes rejects inaccessible deletion markers for pinned, case alias and active profiles', withTemp(async (dir, t) => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = join(dir, 'home')
  const profiles = join(root, 'profiles')
  const team = join(profiles, 'team')
  const variant = join(root, 'Profiles')
  const deleted = join(profiles, '.deleted')
  writeHermesProfile(team, 'team-sample')
  if (!existsSync(variant)) symlinkSync(profiles, variant, 'junction')
  writeFileSync(join(root, 'active_profile'), 'team')
  mkdirSync(deleted)
  const marker = join(fs.realpathSync.native(deleted), 'team')
  const env = { HERMES_HOME: root, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  const valid = fingerprint()
  writeFileSync(marker, '')
  const invalid = fingerprint()
  assert.notEqual(invalid, valid)
  const check = async () => {
    for (const path of [team, join(variant, 'team'), root]) {
      env.HERMES_HOME = path
      const result = await probeHarnessCatalog(manifest, { env, home: dir })
      assert.equal(result.ok, false)
      assert.deepEqual(result.models, [])
      assert.equal(fingerprint(), invalid)
    }
  }
  // Simulate chmod 000 even when the test runner can bypass file permissions.
  const { lstatSync } = fs
  rmSync(marker)
  t.mock.method(fs, 'lstatSync', (path, ...args) => {
    if (path === marker) throw Object.assign(new Error('denied'), { code: 'EACCES' })
    return lstatSync(path, ...args)
  })
  syncBuiltinESMExports()
  try { await check() } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  rmSync(deleted, { recursive: true })
  writeFileSync(deleted, 'not a directory')
  await check()
}))

test('Hermes local discovery reports reason and checkedAt without masking measured session health', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: hermesStub(dir) }
  writeHermesProfile(dir, 'local-model')
  const svc = createHarnessDiscoveryService({ registry: { list: () => [manifest] }, env, home: dir, clock: () => 120 })
  try {
    const discovery = await svc.refreshOne(manifest.id)
    const status = state => harnessStatus({ manifest, env, home: dir, discovery, adapter: { health: () => ({ state, at: 50 }) } })
    const local = status('unknown')
    assert.equal(local.state, 'unknown')
    assert.equal(local.stage, 'local')
    assert.equal(local.checkedAt, 120)
    assert.equal(local.reason, discovery.reason)
    assert.match(local.reason, /登录状态待会话验证/)
    assert.equal(harnessStatus({ manifest, env, discovery }).stage, 'local')
    assert.equal(harnessStatus({ manifest, env, discovery, noEngine: true }).stage, 'static')
    for (const state of ['available', 'needs-auth', 'error']) {
      assert.equal(status(state).state, state)
      assert.equal(status(state).checkedAt, 50)
    }
  } finally {
    svc.dispose()
  }
}))

test('bootstrap queue cannot bypass a poll that won the race for the fourth harness', withTemp(async dir => {
  const codex = createHarnessRegistry().get('codex-acp')
  const bin = stubCli(dir, 'codex')
  const blockers = [1, 2, 3].map(n => ({ id: 'busy-' + n, launch: { command: bin, args: [] } }))
  const env = { CODEX_HOME: dir, INFINITE_CODE_CODEX_BIN: bin }
  const auth = join(dir, 'auth.json')
  const release = Promise.withResolvers()
  const calls = []
  let now = 0
  let occupied = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [...blockers, codex] }, env, home: dir, clock: () => now,
    enabled: true, autoStartDelayMs: -1, watchIntervalMs: 0,
    discoverFn: async m => {
      if (m.id === codex.id) calls.push(now)
      else { occupied++; await release.promise }
      return { ok: true, models: ['model'] }
    },
  })
  try {
    svc.start()
    const bootstrap = svc.refreshAll()
    assert.equal(occupied, 3)
    now = 20_000
    writeFileSync(auth, '{"account":"first"}')
    assert.deepEqual(svc.pollAuthChanges(), [codex.id])
    await nextTurn()
    const first = svc.getEntry(codex.id)
    now = 21_000
    writeFileSync(auth, '{"account":"other"}')
    release.resolve()
    await bootstrap
    assert.deepEqual(calls, [20_000])
    assert.deepEqual(svc.getEntry(codex.id), first)
    now = 319_999
    assert.deepEqual(svc.pollAuthChanges(), [])
    now = 320_000
    assert.deepEqual(svc.pollAuthChanges(), [codex.id])
    await nextTurn()
    assert.deepEqual(svc.pollAuthChanges(), [])
    assert.deepEqual(calls, [20_000, 320_000])
    assert.equal(svc.getEntry(codex.id).authFingerprint, authFingerprintFor(codex, { env, home: dir }))
  } finally {
    release.resolve()
    svc.dispose()
  }
}))

for (const outcome of ['restored unchanged', 'still absent', 'restored with new auth']) {
  test('CLI missing during throttle is rechecked at the deadline: ' + outcome, { skip: NO_PYTHON }, withTemp(async (dir, t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
    const bin = hermesStub(dir, 'local-cli')
    const manifest = { id: 'hermes-acp', launch: { command: bin, args: ['acp'] } }
    const env = { HERMES_HOME: dir, PATH: dir }
    writeHermesProfile(dir, 'local-model')
    const calls = []
    const svc = createHarnessDiscoveryService({
      registry: { list: () => [manifest] }, env, home: dir,
      discoverFn: (...args) => { calls.push(Date.now()); return probeHarnessCatalog(...args) },
    })
    try {
      const initial = await svc.refreshOne(manifest.id)
      const entry = () => svc.getEntry(manifest.id)
      const status = () => harnessStatus({ manifest, env, home: dir, adapter: {}, discovery: entry() })
      assert.equal(status().modelCount, 1)
      t.mock.timers.tick(20_000)
      fs.renameSync(bin, bin + '.away')
      assert.equal(status().installed, false)
      assert.deepEqual(svc.pollAuthChanges(), [])
      assert.equal(entry(), initial)
      assert.equal(svc.getCachedModels().length, 1)
      t.mock.timers.tick(20_000)
      if (outcome === 'restored unchanged') {
        fs.renameSync(bin + '.away', bin)
        assert.equal(status().installed, true)
        assert.equal(status().state, initial.state)
        assert.equal(status().modelCount, 1)
      }
      assert.deepEqual(svc.pollAuthChanges(), [])
      t.mock.timers.tick(259_999)
      assert.equal(entry(), initial)
      if (outcome === 'restored with new auth') {
        fs.renameSync(bin + '.away', bin)
        writeFileSync(join(dir, 'auth.json'), '{"account":"changed"}')
      }
      t.mock.timers.tick(1)
      await settle(svc)
      if (outcome === 'restored unchanged') {
        assert.equal(entry(), initial)
      } else if (outcome === 'still absent') {
        assert.equal(entry().state, 'not-installed')
        assert.equal(entry().checkedAt, 300_000)
        assert.deepEqual(svc.getCachedModels(), [])
      } else {
        assert.equal(status().modelCount, 1)
        assert.notEqual(entry().authFingerprint, initial.authFingerprint)
        assert.equal(entry().authFingerprint, authFingerprintFor(manifest, { env, home: dir }))
      }
      assert.deepEqual(svc.pollAuthChanges(), [])
      assert.deepEqual(calls, outcome === 'restored with new auth' ? [0, 300_000] : [0])
    } finally {
      svc.dispose()
    }
  }))
}

test('an edit during a failed probe survives the failure and automatic retries until the deadline', withTemp(async (dir, t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const manifest = createHarnessRegistry().get('codex-acp')
  const env = { CODEX_HOME: dir, INFINITE_CODE_CODEX_BIN: stubCli(dir, 'codex') }
  const first = Promise.withResolvers()
  const calls = []
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir,
    discoverFn: async () => {
      calls.push(Date.now())
      return calls.length === 1 ? first.promise : { ok: true, models: ['model'] }
    },
  })
  try {
    const initial = svc.refreshOne(manifest.id)
    t.mock.timers.tick(20_000)
    writeFileSync(join(dir, 'auth.json'), '{"account":"new"}')
    assert.deepEqual(svc.pollAuthChanges(), [])
    first.reject(new Error('temporary failure'))
    await assert.rejects(initial, /temporary failure/)
    t.mock.timers.tick(280_000)
    await nextTurn()
    assert.deepEqual(calls, [0, 300_000])
    assert.deepEqual(svc.pollAuthChanges(), [])
    await svc.refreshAll({ revalidate: true })
    assert.deepEqual(calls, [0, 300_000])
  } finally {
    svc.dispose()
  }
}))

test('inFlight joins manual and automatic requests even after the interval expires, then drains one change', withTemp(async (dir, t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const manifest = createHarnessRegistry().get('codex-acp')
  const env = { CODEX_HOME: dir, INFINITE_CODE_CODEX_BIN: stubCli(dir, 'codex') }
  const release = Promise.withResolvers()
  let calls = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir,
    discoverFn: async () => {
      calls++
      await release.promise
      return { ok: true, models: ['model'] }
    },
  })
  try {
    const first = svc.refreshOne(manifest.id)
    const manual = svc.refreshOne(manifest.id, { force: true })
    t.mock.timers.tick(300_001)
    writeFileSync(join(dir, 'auth.json'), '{"account":"new"}')
    const automatic = svc.refreshOne(manifest.id, { revalidate: true })
    assert.deepEqual(svc.pollAuthChanges(), [])
    assert.equal(calls, 1)
    release.resolve()
    const entry = await first
    assert.equal(await manual, entry)
    assert.equal(await automatic, entry)
    t.mock.timers.tick(1)
    await nextTurn()
    assert.equal(calls, 2)
    assert.equal(svc.getEntry(manifest.id).authFingerprint, authFingerprintFor(manifest, { env, home: dir }))
    assert.deepEqual(svc.pollAuthChanges(), [])
  } finally {
    release.resolve()
    svc.dispose()
  }
}))

test('pending timer drains the latest in-flight and throttled edits once without another poll', withTemp(async (dir, t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const manifest = createHarnessRegistry().get('codex-acp')
  const env = { CODEX_HOME: dir, INFINITE_CODE_CODEX_BIN: stubCli(dir, 'codex') }
  const edit = value => writeFileSync(join(dir, 'auth.json'), JSON.stringify({ account: value }))
  const release = Promise.withResolvers()
  const calls = []
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir, minReprobeIntervalMs: 60_000,
    discoverFn: async () => {
      calls.push(Date.now())
      await release.promise
      return { ok: true, models: ['model'] }
    },
  })
  try {
    edit(1)
    const initial = svc.refreshOne(manifest.id)
    t.mock.timers.tick(10_000)
    edit(2)
    const joined = svc.refreshOne(manifest.id)
    assert.deepEqual(svc.pollAuthChanges(), [])
    release.resolve()
    const [a, b] = await Promise.all([initial, joined])
    assert.equal(a, b)
    t.mock.timers.tick(10_000)
    edit(3)
    await svc.refreshOne(manifest.id)
    edit(4)
    assert.deepEqual(svc.pollAuthChanges(), [])
    t.mock.timers.tick(39_999)
    assert.deepEqual(calls, [0])
    t.mock.timers.tick(1)
    await nextTurn()
    assert.deepEqual(calls, [0, 60_000])
    assert.equal(svc.getEntry(manifest.id).authFingerprint, authFingerprintFor(manifest, { env, home: dir }))
    t.mock.timers.tick(10_000)
    edit(5)
    assert.deepEqual(svc.pollAuthChanges(), [])
    await svc.refreshOne(manifest.id, { force: true })
    await svc.refreshAll({ force: true })
    assert.deepEqual(calls, [0, 60_000, 70_000])
    t.mock.timers.tick(120_000)
    assert.deepEqual(svc.pollAuthChanges(), [])
    assert.deepEqual(calls, [0, 60_000, 70_000])
    edit(6)
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    await nextTurn()
    edit(7)
    assert.deepEqual(svc.pollAuthChanges(), [])
    // The previous probe has finished, so only this poll can arm the timer.
    t.mock.timers.tick(60_000)
    await nextTurn()
    assert.deepEqual(calls, [0, 60_000, 70_000, 190_000, 250_000])
    assert.deepEqual(svc.pollAuthChanges(), [])
    edit(8)
    assert.deepEqual(svc.pollAuthChanges(), [])
    svc.dispose()
    t.mock.timers.tick(60_000)
    assert.deepEqual(calls, [0, 60_000, 70_000, 190_000, 250_000])
  } finally {
    release.resolve()
    svc.dispose()
  }
}))

test('environment throttle is per harness, cancels reverted edits and permits manual refresh', withTemp(async dir => {
  const manifests = ['hermes-acp', 'codex-acp'].map(id => createHarnessRegistry().get(id))
  const env = {
    HERMES_HOME: dir, CODEX_HOME: dir, INFINITE_CODE_MIN_REPROBE_INTERVAL_MS: '60000',
    INFINITE_CODE_HERMES_BIN: hermesStub(dir), INFINITE_CODE_CODEX_BIN: stubCli(dir, 'codex'),
  }
  let now = 0
  const calls = []
  const svc = createHarnessDiscoveryService({
    registry: { list: () => manifests }, env, home: dir, clock: () => now,
    discoverFn: async m => { calls.push([m.id, now]); return { ok: true, models: ['model'] } },
  })
  try {
    const auth = join(dir, 'auth.json')
    writeFileSync(auth, '{}')
    await svc.refreshAll()
    now = 20_000
    writeFileSync(auth, '{"account":"example"}')
    assert.deepEqual(svc.pollAuthChanges(), [])
    await svc.refreshOne('codex-acp', { force: true })
    now = 60_000
    writeFileSync(auth, '{}')
    assert.deepEqual(svc.pollAuthChanges(), [])
    now = 80_000
    assert.deepEqual(svc.pollAuthChanges(), ['codex-acp'])
    await nextTurn()
    assert.deepEqual(calls, [['hermes-acp', 0], ['codex-acp', 0], ['codex-acp', 20_000], ['codex-acp', 80_000]])
    assert.equal(svc.getEntry('codex-acp').checkedAt, 80_000)
  } finally {
    svc.dispose()
  }
}))

test('automatic effort lookups share the gate across pages and only refresh-harnesses can force', withTemp(async (dir, t) => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const registry = { list: () => [manifest], get: id => id === manifest.id ? manifest : null }
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: hermesStub(dir), INFINITE_CODE_MIN_REPROBE_INTERVAL_MS: '300000' }
  const saved = Object.entries(env).map(([key]) => [key, process.env[key]])
  Object.assign(process.env, env)
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const calls = []
  const core = createCoreEngine({
    registry, dataDir: join(dir, 'data'), workspaceDir: dir, adapters: { hermes: { models: [] } },
    log: silentLog, clock: () => now,
    discoverHarnessFn: async () => { calls.push(now); return { ok: true, models: ['model'] } },
  })
  try {
    const pages = await Promise.all([import('../frontend/src/lib/api.js?page1'), import('../frontend/src/lib/api.js?page2')])
    const open = async (page, seconds) => {
      now = seconds * 1000
      const catalog = await pages[page].refreshMissingEfforts(manifest.id, ['default'], core.dispatchRpc)
      assert.deepEqual(catalog.models.map(m => m.id), ['model'])
    }
    await open(0, 0)
    await open(0, 60)
    writeFileSync(join(dir, 'auth.json'), '{"account":"changed"}')
    await open(1, 80)
    await core.dispatchRpc('get-model-catalog', { refresh: true, force: true, manual: true })
    assert.deepEqual(calls, [0])
    now = 150_000
    await core.dispatchRpc('refresh-harnesses', { harness: manifest.id, force: true })
    await core.dispatchRpc('refresh-harnesses', { force: true })
    await open(0, 300)
    await open(1, 450)
    assert.deepEqual(calls, [0, 150_000, 450_000])
  } finally {
    core.dispose()
  }
}))

test('createHarnessDiscoveryService caches atomically and detects login after the configured interval', withTemp(async dir => {
  const dataDir = join(dir, 'data')
  const home = join(dir, 'home')
  const bin = join(dir, 'bin')
  const codexHome = join(home, '.codex')
  mkdirSync(codexHome, { recursive: true })
  const codexBin = stubCli(bin, 'codex')
  const manifest = { id: 'codex-acp', name: 'Codex', launch: { command: codexBin, args: [] }, _meta: { 'infinite-code': { engine: 'codex' } } }
  const registry = { list: () => [manifest], get: id => (id === 'codex-acp' ? manifest : null), byEngine: e => (e === 'codex' ? manifest : null) }
  const env = { PATH: bin, CODEX_HOME: codexHome }

  const calls = []
  let now = 10
  const changes = []
  const svc = createHarnessDiscoveryService({
    dataDir,
    registry,
    env,
    home,
    enabled: true,
    autoStartDelayMs: -1,
    watchIntervalMs: 0,
    clock: () => now,
    minReprobeIntervalMs: 40_000,
    log: silentLog,
    onChange: ev => changes.push(ev.harnessId),
    discoverFn: async () => {
      calls.push(now)
      if (calls.length === 1) return { ok: false, state: 'needs-auth', reason: 'not logged in', stage: 'discovery', models: [] }
      return { ok: true, state: 'available', reason: '', stage: 'discovery', models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }] }
    },
  })
  svc.start()
  const first = await svc.refreshAll({ force: false })
  assert.equal(first[0].entry.state, 'needs-auth')
  assert.equal(existsSync(join(dataDir, 'model-catalog-cache.json')), true)

  // Unchanged auth file → pollAuthChanges triggers nothing.
  assert.deepEqual(svc.pollAuthChanges(), [])

  // Simulating external login writes auth.json → fingerprint flips and auto-activates to available.
  const fpBefore = authFingerprintFor(manifest, { env, home })
  const authPath = join(codexHome, 'auth.json')
  writeFileSync(authPath, '{"ok":true}')
  const future = new Date(Date.now() + 5000)
  utimesSync(authPath, future, future)
  assert.notEqual(authFingerprintFor(manifest, { env, home }), fpBefore)

  now += 20_000
  assert.deepEqual(svc.pollAuthChanges(), [])
  now += 20_000
  const triggered = svc.pollAuthChanges()
  assert.deepEqual(triggered, ['codex-acp'])
  await nextTurn()
  assert.deepEqual(calls, [10, 40_010])
  assert.equal(svc.getEntry('codex-acp').checkedAt, 40_010)
  assert.equal(svc.getEntry('codex-acp')?.state, 'available')
  assert.equal(svc.getCachedModels({ harness: 'codex-acp' }).length, 1)
  assert.ok(changes.length >= 2)
  // A session can fill in levels after a cache hit with the same ID.
  svc.recordExternalModels('codex-acp', 'codex', [{ id: 'gpt-5.5', reasoningEfforts: ['low', 'high'] }])
  svc.dispose()

  // New instance hydrates persisted cache immediately without spawning discoverFn.
  const svc2 = createHarnessDiscoveryService({ dataDir, registry, env, home, log: silentLog, discoverFn: async () => { throw new Error('should not spawn') } })
  assert.equal(svc2.getCachedModels({ harness: 'codex-acp' })[0]?.id, 'gpt-5.5')
  assert.deepEqual(svc2.getCachedModels({ harness: 'codex-acp' })[0].reasoningEfforts, ['low', 'high'])
  assert.equal(svc2.getCachedModels({ harness: 'claude-acp' }).length, 0)
  svc2.dispose()
}))

test('get-model-catalog filters by harness and set-topic-model source=catalog applies without mutating failover chain', withTemp(async dir => {
  const bin = join(dir, 'bin')
  const agyBin = stubCli(bin, 'agy')
  const manifest = { id: 'antigravity-cli', name: 'Antigravity', launch: { command: agyBin, args: [] }, _meta: { 'infinite-code': { engine: 'antigravity', protocol: 'stream-json' } } }
  const registry = { list: () => [manifest], get: id => (id === 'antigravity-cli' ? manifest : null), byEngine: e => (e === 'antigravity' ? manifest : null) }
  const capturedConfigs = []
  const fakeRuntime = {
    createSession: ({ modelConfig }) => ({ id: 's-1', agent: 'antigravity', modelConfig }),
    run: (_sid, _prompt, opts) => { capturedConfigs.push(opts?.modelConfig); return { run_id: 'r-1', status: 'accepted' } },
    getSession: () => null,
    setSessionModelConfig() {},
    stopRun() {},
    stop() {},
    isRunning: () => false,
  }
  const adapters = new Map([['antigravity', { health: () => ({ state: 'unknown' }), models: [] }]])
  const core = createCoreEngine({
    dataDir: join(dir, 'data'),
    registry,
    adapters,
    runtime: fakeRuntime,
    log: silentLog,
    discoverHarnessFn: async () => ({
      ok: true,
      state: 'available',
      stage: 'discovery',
      models: [{ id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', contextWindow: 1_000_000, reasoningEfforts: ['low', 'high'] }],
    }),
  })
  try {
    const chief = core.db.saveAgent({
      name: 'Chief',
      role: 'chief',
      harness: 'antigravity-cli',
      modelConfigs: [{ id: 'cfg-main', harness: 'antigravity-cli', model: 'gemini-4-neon-medium', effort: 'medium' }],
    })
    core.db.updateSettings({ chiefAgentId: chief.id })
    const tp = core.db.createTopic({ title: 't', chiefAgentId: chief.id })

    const refreshed = await core.dispatchRpc('refresh-harnesses', { harness: 'antigravity-cli' })
    assert.equal(refreshed.models.length, 1)
    assert.equal(refreshed.models[0].id, 'gemini-4-neon-xhigh')
    adapters.get('antigravity').models = [{ id: 'gemini-4-neon-xhigh', reasoningEfforts: ['max'] }]
    const catalog = await core.dispatchRpc('get-model-catalog', { harness: 'antigravity-cli' })
    assert.deepEqual(catalog.models[0].reasoningEfforts, ['low', 'high'], 'runtime variants cannot replace discovery')
    assert.equal((await core.dispatchRpc('get-model-catalog', { harness: 'other-harness' })).models.length, 0)

    // Existing strict contract (without source:'catalog') still rejects unknown model.
    await assert.rejects(() => core.dispatchRpc('set-topic-model', { topicId: tp.id, harness: 'antigravity-cli', model: 'gemini-4-neon-xhigh' }), err => err.code === 'RPC_BAD_INPUT')

    // Catalog direct selection succeeds without modifying chief.modelConfigs failover chain.
    const switched = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    })
    assert.equal(switched.ok, true)
    assert.equal(switched.configId, 'catalog:antigravity-cli:gemini-4-neon-xhigh:xhigh')
    assert.equal(core.db.getAgent(chief.id).modelConfigs.length, 1)

    await core.dispatchRpc('send-topic-message', { topicId: tp.id, content: 'hello' })
    assert.equal(capturedConfigs[0]?.model, 'gemini-4-neon-xhigh')
    assert.equal(capturedConfigs[0]?.effort, 'xhigh')
    assert.equal(core.db.getTopic(tp.id).modelState?.directConfig?.model, 'gemini-4-neon-xhigh')

    // Turn 2 after ending turn 1 via stop-topic-run (real settle path) must retain catalog directConfig.
    await core.dispatchRpc('stop-topic-run', { topicId: tp.id })
    await core.dispatchRpc('send-topic-message', { topicId: tp.id, content: 'second turn' })
    assert.equal(capturedConfigs[1]?.model, 'gemini-4-neon-xhigh')
    assert.equal(capturedConfigs[1]?.effort, 'xhigh')

    // While running on configs[0], switching to catalog:* and cancelling back to configs[0] clears pendingSelection.
    core.db.updateTopic(tp.id, {
      running: true,
      activeConfigId: 'cfg-main',
      modelState: { configId: 'cfg-main', requestedModel: 'gemini-4-neon-medium' },
    })
    const pendingRes = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    })
    assert.equal(pendingRes.changed, true)
    assert.equal(core.db.getTopic(tp.id).modelState?.pendingSelection?.configId, 'catalog:antigravity-cli:gemini-4-neon-xhigh:xhigh')
    // Re-selecting the same pending catalog config is a no-op.
    const dupPending = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    })
    assert.equal(dupPending.changed, false)
    // Re-selecting configs[0] cancels the pending catalog switch cleanly.
    const cancelPending = await core.dispatchRpc('set-topic-model', { topicId: tp.id, configId: 'cfg-main' })
    assert.equal(cancelPending.changed, true)
    assert.equal(core.db.getTopic(tp.id).modelState?.pendingSelection, undefined)
    assert.equal(core.db.getTopic(tp.id).activeConfigId, 'cfg-main')

    // Timeline messages never render `备选 #-1`; catalog direct picks use `目录直选`.
    const msgs = core.db.getTopic(tp.id).messages || []
    assert.ok(msgs.every(m => !String(m.content || '').includes('备选 #-1')))
    assert.match(formatConfigLabel({ harness: 'antigravity-cli', model: 'gemini-4-neon-xhigh' }, -1), /^目录直选（/)

    // Slash-prefixed catalog model matching provider (e.g. OpenCode `anthropic/claude-sonnet`) avoids double prefix.
    await core.dispatchRpc('stop-topic-run', { topicId: tp.id })
    const slashRes = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      provider: 'anthropic',
      model: 'anthropic/claude-sonnet',
    })
    assert.equal(slashRes.ok, true)
    assert.equal(core.db.getTopic(tp.id).modelState?.userSelection?.directConfig?.provider, '')
    assert.equal(core.db.getTopic(tp.id).modelState?.requestedModel, 'anthropic/claude-sonnet')

    // JSON tuple ACP model value (e.g. dsh `["deepseek-account","deepseek-v4-pro"]`) also avoids double prefix.
    const tupleRes = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      provider: 'deepseek-account',
      model: '["deepseek-account","deepseek-v4-pro"]',
      effort: 'high',
    })
    assert.equal(tupleRes.ok, true)
    assert.equal(core.db.getTopic(tp.id).modelState?.userSelection?.directConfig?.provider, '')
    assert.equal(core.db.getTopic(tp.id).modelState?.requestedModel, '["deepseek-account","deepseek-v4-pro"]')
  } finally {
    core.dispose()
  }
}))

test('review regressions: launch overrideEnv/homeDirs detection, newer discovery timestamp wins, version-only stays unknown, and dispose aborts in-flight probe', withTemp(async dir => {
  const home = join(dir, 'home')
  const emptyBin = join(dir, 'empty-bin')
  mkdirSync(emptyBin, { recursive: true })
  const hermesBin = stubCli(join(home, '.hermes', 'bin'), 'hermes')
  const hermesManifest = { id: 'hermes-acp', name: 'Hermes', launch: { command: 'hermes', args: ['acp'] }, _meta: { 'infinite-code': { engine: 'hermes' } } }

  // Launch-type harness residing in spec.homeDirs (outside stripped launchd PATH) is detected as installed.
  const viaHome = harnessStatus({
    manifest: hermesManifest,
    adapter: { health: () => ({ state: 'needs-auth', reason: 'stale', stage: 'session/prompt', at: 50 }) },
    env: { PATH: emptyBin },
    home,
    discovery: { state: 'available', stage: 'discovery', checkedAt: 120, models: [{ id: 'm1' }] },
  })
  assert.equal(viaHome.installed, true)
  assert.equal(viaHome.binaryPath, hermesBin)
  assert.equal(viaHome.state, 'available', 'newer external-login discovery supersedes older needs-auth adapter health')

  // Launch-type harness via explicit overrideEnv is also recognized even with empty PATH.
  const customAmp = stubCli(join(dir, 'custom'), 'my-amp')
  const ampManifest = { id: 'amp-cli', name: 'Amp', launch: { command: 'amp', args: [] }, _meta: { 'infinite-code': { engine: 'amp', protocol: 'stream-json' } } }
  const viaEnv = harnessStatus({
    manifest: ampManifest,
    adapter: { health: () => ({ state: 'unknown' }) },
    PATH: emptyBin,
    env: { INFINITE_CODE_AMP_BIN: customAmp },
    home,
  })
  assert.equal(viaEnv.installed, true)
  assert.equal(viaEnv.binaryPath, customAmp)

  // version-only discovery never fabricates `available` from `--version` alone (#58).
  const verProbe = await probeHarnessCatalog(ampManifest, { env: { PATH: emptyBin, INFINITE_CODE_AMP_BIN: customAmp }, home })
  assert.equal(verProbe.ok, true)
  assert.equal(verProbe.state, 'unknown')
  assert.equal(verProbe.stage, 'version')

  // dispose() immediately aborts signal passed to in-flight discoverFn.
  let aborted = false
  const registry = { list: () => [ampManifest], get: id => (id === 'amp-cli' ? ampManifest : null), byEngine: () => null }
  const svc = createHarnessDiscoveryService({
    dataDir: join(dir, 'data'),
    registry,
    env: { PATH: emptyBin, INFINITE_CODE_AMP_BIN: customAmp },
    home,
    log: silentLog,
    discoverFn: (_m, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = true; resolve({ ok: false, state: 'error', reason: 'aborted', models: [] }) }, { once: true })
    }),
  })
  const p = svc.refreshOne('amp-cli', { force: true })
  svc.dispose()
  await p
  assert.equal(aborted, true)

  // recordExternalModels merges models only: never bumps checkedAt to resurrect stale failures
  // and never promotes an unknown/missing discovery entry to `available` over failed live health (#58).
  let nowTick = 10
  const svcMeta = createHarnessDiscoveryService({
    dataDir: join(dir, 'data-meta'),
    registry,
    env: { PATH: emptyBin, INFINITE_CODE_AMP_BIN: customAmp },
    home,
    clock: () => nowTick,
    log: silentLog,
    discoverFn: async () => ({ ok: false, state: 'needs-auth', reason: 'old failure', stage: 'discovery', models: [] }),
  })
  try {
    // Trigger 1: stale needs-auth at t=10, live adapter succeeds at t=20, external models recorded at t=30.
    await svcMeta.refreshOne('amp-cli', { force: true })
    nowTick = 30
    svcMeta.recordExternalModels('amp-cli', 'amp', [{ id: 'amp-1' }])
    assert.equal(svcMeta.getEntry('amp-cli')?.checkedAt, 10)
    const afterPass = harnessStatus({
      manifest: ampManifest,
      adapter: { health: () => ({ state: 'available', at: 20 }), models: [{ id: 'amp-1' }] },
      PATH: emptyBin,
      env: { INFINITE_CODE_AMP_BIN: customAmp },
      home,
      discovery: svcMeta.getEntry('amp-cli'),
    })
    assert.equal(afterPass.state, 'available')
    assert.equal(afterPass.modelCount, 1)

    // Trigger 2: no prior discovery entry; models scraped during initialize before session/prompt needs-auth.
    svcMeta.recordExternalModels('hermes-acp', 'hermes', [{ id: 'h-1' }])
    assert.equal(svcMeta.getEntry('hermes-acp')?.state, 'unknown')
    assert.equal(svcMeta.getEntry('hermes-acp')?.checkedAt, 0)
    const afterFail = harnessStatus({
      manifest: hermesManifest,
      adapter: { health: () => ({ state: 'needs-auth', reason: 'no key', at: 20 }), models: [{ id: 'h-1' }] },
      env: { PATH: emptyBin },
      home,
      discovery: svcMeta.getEntry('hermes-acp'),
    })
    assert.equal(afterFail.state, 'needs-auth')
    assert.equal(afterFail.modelCount, 1)
  } finally {
    svcMeta.dispose()
  }
}))

test('Antigravity only splits known or model-declared efforts and keeps preview IDs alongside variants', () => {
  const options = [{ value: 'gemini-3-pro' }, { value: 'gemini-test', reasoningEfforts: ['future'] }]
  const split = id => splitAcpVariant('antigravity', id, options)
  for (const suffix of ['preview', 'experimental', '2026', 'test_1', 'future']) {
    assert.equal(split('gemini-3-pro-' + suffix), null)
  }
  assert.deepEqual(split('gemini-test-ultra'), { model: 'gemini-test', effort: 'ultra' })
  assert.deepEqual(split('gemini-test-future'), { model: 'gemini-test', effort: 'future' })
  const catalog = parseAcpSessionModels({
    models: { availableModels: ['gemini-3-pro-preview', 'gemini-3-pro-high', 'gemini-test-future'] },
    configOptions: [{ id: 'model', options }],
  }, { engine: 'antigravity' })
  assert.deepEqual(catalog.find(m => m.id === 'gemini-3-pro').reasoningEfforts, ['high'])
  assert.ok(catalog.some(m => m.id === 'gemini-3-pro-preview'))
  assert.ok(!catalog.some(m => m.id === 'gemini-test-future'))
})

test('per-model declarations win over variants and ACP thought levels, including Codex cache objects', () => {
  const [cached] = parseCodexModelsList([{ slug: 'test', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }], { engine: 'codex' })
  assert.deepEqual(cached.reasoningEfforts, ['low', 'high'])
  const [explicit] = parseOpencodeModelsPayload([{ id: 'provider', models: [{ id: 'test', reasoningEfforts: ['off'], variants: { max: {} } }] }])
  assert.deepEqual(explicit.reasoningEfforts, ['off'])
  const options = [{ value: 'gemini-test' }, { value: 'gemini-test-pro' }]
  for (const effort of ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
    assert.deepEqual(splitAcpVariant('antigravity', `gemini-test-${effort}`, options), { model: 'gemini-test', effort })
  }
  assert.equal(splitAcpVariant('antigravity', 'other-ultra', options), null)
  assert.equal(splitAcpVariant('antigravity', 'gemini-test-pro', options), null)
  const model = { id: 'gemini-test', reasoningEfforts: ['low', 'high'] }
  const configOptions = [
    { id: 'model', currentValue: model.id, options },
    { category: 'thought_level', options: ['low', 'high', 'max'] },
  ]
  const parse = availableModels => parseAcpSessionModels({ models: { availableModels }, configOptions }, { engine: 'antigravity' })
  assert.deepEqual(parse([model])[0].reasoningEfforts, ['low', 'high'])
  const variants = parse([model, 'gemini-test-max', 'gemini-test-pro-ultra', 'gemini-test-pro-minimal', 'gemini-test-pro-none'])
  assert.deepEqual(variants.map(m => m.reasoningEfforts), [['low', 'high'], ['none', 'minimal', 'ultra']])
})
