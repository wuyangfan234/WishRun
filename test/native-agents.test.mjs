// @tier integration @area engine
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { stubCli } from './helpers/spawn-env.mjs'
import { join } from 'node:path'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createAcpAdapter, extractSessionModelMeta } from '../src/harness/acp/adapter.mjs'
import { createHarnessDiscoveryService, parseAcpSessionModels } from '../src/harness/model-discovery.mjs'
import { harnessStatus } from '../src/harness/status.mjs'
import { applyModelConfig } from '../src/session-runtime.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const registry = createHarnessRegistry()
const api = '["deepseek-official","deepseek-v4-flash"]'
const account = '["deepseek-account","deepseek-flash"]'
const pro = '["deepseek-account","deepseek-v4-pro"]'
const dsh = (current = api, loggedIn = true) => ({
  configOptions: [{
    id: 'model', category: 'model', currentValue: current,
    options: [
      { group: 'deepseek-official', options: [{ value: api }] },
      ...(loggedIn ? [{ group: 'deepseek-account', options: [{ value: account }, { value: pro }] }] : []),
    ],
  }],
})

function rig(t, id, payload, { key = '', ignoreSelection = false } = {}) {
  const manifest = structuredClone(registry.get(id))
  const calls = []
  delete manifest.distribution
  manifest.launch = { command: 'fake-agent' }
  const adapter = createAcpAdapter({
    manifest, log: {}, env: { DEEPSEEK_API_KEY: key },
    clientFactory: () => ({
      running: true, async start() {}, async dispose() {}, notify() {},
      async initialize() { return { agentCapabilities: { mcpCapabilities: { http: true } } } },
      async request(method, params) {
        if (method === 'session/new') return { sessionId: 'acp-session', ...payload }
        if (method === 'session/prompt') throw new Error('no API key for provider route "deepseek-official"')
        if (method === 'session/set_config_option') {
          calls.push([params.configId, params.value])
          if (!ignoreSelection) payload.configOptions.find(o => o.id === params.configId).currentValue = params.value
          return { configOptions: payload.configOptions }
        }
        return {}
      },
    }),
  })
  t.after(() => adapter.dispose())
  return { adapter, calls }
}

test('native engines resolve without npx and retired engines cannot resurface from disk', t => {
  const dir = makeTempRoot('ic-native-registry-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [id, command, args] of [
    ['dsh-acp', 'dsh', '--profile acp'], ['kimi-acp', 'kimi', 'acp'], ['antigravity-cli', 'agy', 'acp'],
  ]) {
    stubCli(dir, command)
    const manifest = registry.get(id)
    assert.equal(manifest._meta['infinite-code'].protocol, 'acp')
    const status = harnessStatus({ manifest, PATH: dir, env: {} })
    assert.equal(status.installed, true)
    assert.equal(status.command, `${command} ${args}`)
  }
  assert.ok(!registry.get('gemini-acp'))
  const cache = join(dir, 'model-catalog-cache.json')
  const legacy = { models: [{ id: 'old' }] }
  writeFileSync(cache, JSON.stringify({ version: 2, entries: { 'gemini-acp': legacy, 'kimi-acp': legacy } }))
  const discovery = createHarnessDiscoveryService({ registry, dataDir: dir })
  t.after(() => discovery.dispose())
  assert.deepEqual(discovery.getCachedModels().map(m => m.harness), ['kimi-acp'])
})

test('DSH login selects only the advertised account on a fresh unpinned session and checks readback', async t => {
  for (const [payload, modelConfig, key, expected] of [
    [dsh(), null, '', account], [dsh(), { effort: 'high' }, '', account],
    [dsh(), { model: api }, '', api], [dsh(), { model: pro }, '', api],
    [dsh(), { provider: 'deepseek-official' }, '', api], [dsh(), null, 'configured', api],
    [dsh(api, false), null, '', api], [dsh(pro), null, '', pro],
  ]) {
    const { adapter, calls } = rig(t, 'dsh-acp', payload, { key })
    const first = await adapter.createSession({ sessionId: 's', modelConfig })
    assert.equal(first.currentModelId, expected)
    await adapter.createSession({ sessionId: 's' })
    assert.deepEqual(calls, expected === account ? [['model', account]] : [])
    if (modelConfig?.model === pro) {
      const result = await applyModelConfig(adapter, 's', modelConfig)
      assert.equal(result.actualModelId, pro)
    }
  }
  const { adapter } = rig(t, 'dsh-acp', dsh(), { ignoreSelection: true })
  await assert.rejects(adapter.createSession({ sessionId: 's' }), /ModelRejected/)
  assert.ok(!adapter.getSessionModel('s'))
})

test('DSH API error does not mark the separately offered account as signed out', async t => {
  const { adapter } = rig(t, 'dsh-acp', dsh())
  await adapter.createSession({ sessionId: 's', modelConfig: { model: api } })
  await assert.rejects(adapter.prompt('s', 'check'), /DeepSeek 账号/)
  assert.equal(adapter.health().state, 'unknown')
})

test('Antigravity keeps preview intact and recognizes an effort declared only on the base model', async t => {
  const base = 'gemini-3-pro'
  const payload = {
    models: { availableModels: [base + '-preview', base + '-future', { modelId: base, reasoningEfforts: ['future'] }] },
    configOptions: [
      { id: 'model', currentValue: base, options: [base] },
      { id: 'thought_level', category: 'thought_level', options: ['future'] },
    ],
  }
  const { adapter, calls } = rig(t, 'antigravity-cli', payload)
  const session = await adapter.createSession({ sessionId: 's' })
  assert.deepEqual(session.models.map(m => m.id), [base, base + '-preview'])
  await adapter.setModel('s', { model: base + '-preview' })
  assert.deepEqual(calls, [['model', base + '-preview']])
  await adapter.setModel('s', { model: base + '-future' })
  assert.deepEqual(calls.slice(1), [['model', base], ['thought_level', 'future']])
})

for (const [id, engine, base, variant, effortId] of [
  ['codex-acp', 'codex', 'gpt-6.3-astra', 'gpt-6.3-astra[low]', 'reasoning_effort'],
  ['antigravity-cli', 'antigravity', 'gemini-4-neon', 'gemini-4-neon-low', 'thought_level'],
]) {
  test(`${engine}: catalog and live sessions share base IDs, old variants apply their actual effort`, async t => {
    const payload = {
      models: { currentModelId: variant, availableModels: [variant.replace('low', 'high'), variant, 'other'].map(modelId => ({ modelId })) },
      configOptions: [
        { id: 'model', category: 'model', currentValue: base, options: [{ value: base }, { value: 'other' }] },
        { id: effortId, category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
      ],
    }
    const catalog = parseAcpSessionModels(payload, { engine, harness: id })
    assert.deepEqual(catalog.map(m => m.id), [base, 'other'])
    assert.deepEqual(catalog[0].reasoningEfforts, ['low', 'high'])
    assert.equal(catalog[1].reasoningEfforts, undefined)
    assert.equal(extractSessionModelMeta(payload, engine).currentModelId, base)
    const { adapter, calls } = rig(t, id, payload)
    await adapter.createSession({ sessionId: 's' })
    const applied = await applyModelConfig(adapter, 's', { model: variant })
    assert.equal(applied.actualModelId, base)
    assert.equal(applied.currentEffort, 'low')
    assert.deepEqual(calls, [['model', base], [effortId, 'low']])
    await adapter.setModel('s', { model: variant, effort: 'high' })
    assert.deepEqual(calls.at(-1), [effortId, 'high'])
  })
}
