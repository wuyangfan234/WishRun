// @tier unit
// Unit tests for platform UX upgrade pure helpers: ⌘K command palette,
// model picker discovered catalog grouping / reasoning effort / synthetic catalog:* view,
// and harness install splitting.
import test from 'node:test'
import assert from 'node:assert/strict'
import { formatActiveModelLabel, refreshMissingEfforts } from '../frontend/src/lib/api.js'
import { t, writeLocale } from '../frontend/src/lib/i18n/index.js'
import { kernelText } from '../frontend/src/lib/i18n/kernel.js'
import { buildPaletteCommands, filterPaletteCommands } from '../frontend/src/lib/command-palette.js'
import { defaultAgentHarness, splitHarnessesByInstall } from '../frontend/src/lib/harness-matrix.js'
import {
  buildModelPickerGroups,
  catalogMissingHarnesses,
  effortChoicesForSelection,
  effortOptionsForModel,
  flattenPickerItems,
  resolveTopicModelView,
} from '../frontend/src/lib/model-picker.js'
import { SETTINGS_ADVANCED_TAB, SETTINGS_TABS, normalizeSettingsTab, settingsTabLabel } from '../frontend/src/lib/settings-view.js'
import { formatModelDisplayName } from '../frontend/src/lib/workbench-ui.js'

test('new agents and backup routes use the global harness independent of discovery order', () => {
  const google = { id: 'antigravity-cli', engine: 'antigravity', status: { state: 'available' } }
  const dsh = { id: 'dsh-acp', engine: 'dsh', status: { state: 'unknown' } }
  assert.equal(defaultAgentHarness([google, dsh], 'dsh-acp'), 'dsh-acp')
  assert.equal(defaultAgentHarness([dsh, google], 'antigravity'), 'antigravity-cli')
  assert.equal(defaultAgentHarness([google, dsh], 'retired'), 'antigravity-cli')
  assert.equal(defaultAgentHarness([], ''), 'hermes-acp')
})

test('settings tabs expose primary tabs plus secondary diagnostics with legacy aliases', () => {
  assert.deepEqual(SETTINGS_TABS.map(t => t.id), ['general', 'agents', 'projects', 'memory', 'notifications', 'security'])
  assert.equal(SETTINGS_ADVANCED_TAB.id, 'diagnostics')
  assert.equal(normalizeSettingsTab('chief'), 'agents')
  assert.equal(normalizeSettingsTab('charter'), 'agents')
  assert.equal(normalizeSettingsTab('advanced'), 'diagnostics')
  assert.equal(normalizeSettingsTab('auth'), 'security')
  assert.equal(settingsTabLabel('diagnostics'), '高级与诊断')
})

test('splitHarnessesByInstall orders installed engines by readiness and isolates missing ones', () => {
  const { installed, missing } = splitHarnessesByInstall([
    { id: 'gemini-acp', status: { state: 'not-installed', installed: false } },
    { id: 'codex-acp', status: { state: 'needs-auth', installed: true } },
    { id: 'dsh-acp', status: { state: 'unknown', installed: true } },
    { id: 'claude-acp', status: { state: 'available', installed: true } },
    { id: 'cursor-acp', status: { state: 'not-installed', installed: false } },
  ])
  assert.deepEqual(installed.map(h => h.id), ['claude-acp', 'codex-acp', 'dsh-acp'])
  assert.deepEqual(missing.map(h => h.id), ['gemini-acp', 'cursor-acp'])
})

test('model picker appends discovered installed models, skips uninstalled/duplicates, and resolves catalog:* directConfig', () => {
  const harnesses = [
    { id: 'claude-acp', name: 'Claude Code', status: { state: 'available', installed: true } },
    { id: 'codex-acp', name: 'Codex', status: { state: 'available', installed: true } },
    { id: 'gemini-acp', name: 'Gemini', status: { state: 'not-installed', installed: false } },
  ]
  const agent = {
    modelConfigs: [
      { id: 'cfg-1', harness: 'claude-acp', model: 'claude-sonnet-4-6', effort: 'medium' },
    ],
  }
  const catalogModels = [
    { id: 'claude-sonnet-4-6', harness: 'claude-acp', engine: 'claude', reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-4-6', harness: 'claude-acp', engine: 'claude', name: 'Opus 4.6', contextWindow: 1_000_000, reasoningEfforts: ['low', 'medium', 'high', 'max'] },
    { id: 'gpt-5.4', harness: 'codex-acp', engine: 'codex', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-2.5-pro', harness: 'gemini-acp', engine: 'gemini' },
  ]
  const groups = buildModelPickerGroups({
    agent,
    activeConfigId: 'catalog:codex-acp:gpt-5.4:xhigh',
    harnesses,
    catalogModels,
  })
  const items = flattenPickerItems(groups)
  assert.deepEqual(items.map(i => `${i.source}:${i.fullModel}`), [
    'catalog:gpt-5.4',
    'preset:claude-sonnet-4-6',
    'catalog:claude-opus-4-6',
  ])
  assert.equal(items[0].isCurrent, true)
  assert.equal(items[0].effort, 'xhigh')
  assert.equal(items[2].contextWindow, 1_000_000)
  assert.deepEqual(catalogMissingHarnesses(harnesses).map(h => h.id), ['gemini-acp'])

  const view = resolveTopicModelView({
    agent,
    topic: {
      activeConfigId: 'catalog:codex-acp:gpt-5.4:xhigh',
      modelState: {
        configId: 'catalog:codex-acp:gpt-5.4:xhigh',
        userSelection: {
          configId: 'catalog:codex-acp:gpt-5.4:xhigh',
          directConfig: { id: 'catalog:codex-acp:gpt-5.4:xhigh', harness: 'codex-acp', model: 'gpt-5.4', effort: 'xhigh' },
        },
        pendingSelection: {
          configId: 'catalog:claude-acp:claude-opus-4-6:max',
          directConfig: { id: 'catalog:claude-acp:claude-opus-4-6:max', harness: 'claude-acp', model: 'claude-opus-4-6', effort: 'max' },
        },
      },
    },
  })
  assert.equal(view.label, 'gpt-5.4')
  assert.equal(view.currentConfig.effort, 'xhigh')
  assert.equal(view.pendingShort, 'claude-opus-4-6')

  const efforts = effortChoicesForSelection({ currentConfig: view.currentConfig, catalogModels })
  assert.deepEqual(efforts.levels.map(l => l.value), ['', 'low', 'medium', 'high', 'xhigh'])
  assert.equal(efforts.currentEffort, 'xhigh')
  assert.equal(effortChoicesForSelection({ currentConfig: { harness: 'claude-acp', model: '' }, catalogModels }), null)
})

test('command palette hides searchOnly entries on empty query and matches installed catalog models + palettes when typing', () => {
  const actions = buildPaletteCommands({
    quickNav: [{ id: 'workbench', view: 'workbench', label: '前往工作台' }],
    projects: [{ id: 'p1', name: 'demo' }],
    topics: [{ id: 't1', title: '首页设计' }],
    activeTopic: { id: 't1', title: '首页设计' },
    harnesses: [
      { id: 'codex-acp', name: 'Codex', status: { state: 'available', installed: true } },
      { id: 'gemini-acp', name: 'Gemini', status: { state: 'not-installed', installed: false } },
    ],
    catalogModels: [
      { id: 'gpt-5.4', harness: 'codex-acp' },
      { id: 'gemini-2.5-pro', harness: 'gemini-acp' },
    ],
  })
  const initial = filterPaletteCommands(actions, '')
  assert.ok(initial.some(a => a.id === 'act:new-topic'))
  assert.ok(!initial.some(a => a.kind === 'select-model'))
  assert.ok(!initial.some(a => a.kind === 'set-palette'))

  const modelHits = filterPaletteCommands(actions, 'gpt-5.4')
  assert.equal(modelHits.length, 1)
  assert.equal(modelHits[0].source, 'catalog')
  assert.equal(filterPaletteCommands(actions, 'gemini-2.5').length, 0)
  assert.ok(filterPaletteCommands(actions, '配色 靛蓝').some(a => a.paletteId === 'iris'))
  const moon = filterPaletteCommands(actions, '配色 月青')
  assert.deepEqual(moon.map(a => [a.paletteId, a.subtitle]), [['moon', '当前']])
  assert.equal(buildPaletteCommands({ palette: 'iris' }).find(a => a.paletteId === 'iris').subtitle, '当前')

  // When harnesses is non-empty and none are installed, catalog models are filtered out completely.
  const allMissing = buildPaletteCommands({
    activeTopic: { id: 't1', title: '首页设计' },
    harnesses: [{ id: 'gemini-acp', status: { state: 'not-installed', installed: false } }],
    catalogModels: [{ id: 'gemini-2.5-pro', harness: 'gemini-acp' }],
  })
  assert.equal(filterPaletteCommands(allMissing, 'gemini-2.5').length, 0)
})

test('formatModelDisplayName unwraps JSON-encoded ACP option tuples cleanly and model picker prefers friendly casing', () => {
  assert.equal(formatModelDisplayName('["deepseek-account","deepseek-v4-pro"]'), 'deepseek-v4-pro')
  assert.equal(formatModelDisplayName('["deepseek-official","deepseek-v4-flash"]'), 'deepseek-v4-flash')
  const groups = buildModelPickerGroups({
    harnesses: [{ id: 'dsh-acp', name: 'DeepSeek Harness', status: { state: 'available', installed: true } }],
    catalogModels: [
      { id: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro', harness: 'dsh-acp', provider: 'deepseek-account', reasoningEfforts: ['off', 'low', 'high', 'max'] },
    ],
  })
  const items = flattenPickerItems(groups)
  assert.equal(items[0].short, 'DeepSeek-V4-Pro')
  const efforts = effortChoicesForSelection({
    currentConfig: { harness: 'dsh-acp', model: '["deepseek-account","deepseek-v4-pro"]', effort: 'off' },
    catalogModels: [{ id: '["deepseek-account","deepseek-v4-pro"]', harness: 'dsh-acp', reasoningEfforts: ['off', 'low', 'high', 'max'] }],
  })
  assert.deepEqual(efforts.levels.map(l => `${l.value}:${l.short}`), [':default', 'off:off', 'low:low', 'high:high', 'max:max'])
})

test('composer and agent offer only the selected model’s reported effort levels', () => {
  const currentConfig = { harness: 'codex-acp', model: 'test', effort: '' }
  const other = { harness: 'other', id: 'test', reasoningEfforts: ['xhigh', 'max'] }
  const entry = { harness: 'codex-acp', id: 'test', defaultEffort: 'high', reasoningEfforts: ['low', 'HIGH', 'high'] }
  const catalogModels = [other, entry]
  try {
    for (const locale of ['zh', 'en']) {
      writeLocale(locale)
      const choices = effortChoicesForSelection({ currentConfig, catalogModels })
      assert.equal(choices.currentEffort, '')
      assert.deepEqual(choices.levels, effortOptionsForModel(entry))
      assert.deepEqual(choices.levels.map(l => l.label), ['default', 'low', 'high'])
      assert.deepEqual(choices.levels.map(l => l.value), ['', 'low', 'high'])
      const absent = effortChoicesForSelection({ currentConfig: { ...currentConfig, effort: 'max' }, catalogModels: [other] })
      assert.deepEqual(absent.levels.map(l => l.label), ['default'])
      assert.deepEqual(absent.levels.map(l => l.optionText), [locale === 'zh' ? 'default（引擎决定）' : 'default (engine decides)'])
      assert.deepEqual(effortOptionsForModel({ reasoningEfforts: ['off'] }).map(l => l.value), ['', 'off'])
      assert.equal(t('models.effortUnreported'), locale === 'zh' ? '该引擎未上报档位' : 'This engine did not report effort levels.')
      const error = 'effort high 未生效（codex-acp 未提供 reasoning_effort 控制面）'
      assert.equal(kernelText(error), locale === 'zh' ? error : 'effort high was not applied (codex-acp does not expose reasoning_effort controls)')
      assert.equal(formatActiveModelLabel({ requestedModel: 'test', requestedEffort: '', currentEffort: 'high' }, { effort: 'off' }).effortLabel, 'default')
      assert.equal(formatActiveModelLabel({ requestedModel: 'test', requestedEffort: 'off' }).effortLabel, 'off')
    }
  } finally { writeLocale('zh') }
})

test('direct catalog suffixes respect provider IDs, pending changes and discovered future efforts', () => {
  const base = 'catalog:codex-acp:vendor:model'
  const catalogModels = [{ harness: 'codex-acp', id: 'vendor:model', reasoningEfforts: ['customMode'] }]
  for (const level of ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'customMode']) {
    const activeConfigId = `${base}:${level}`
    const view = resolveTopicModelView({ topic: { activeConfigId }, catalogModels })
    assert.equal(view.currentConfig.model, 'vendor:model')
    assert.equal(view.currentConfig.effort, level)
    const [item] = flattenPickerItems(buildModelPickerGroups({ activeConfigId, pendingConfigId: base, catalogModels }))
    assert.equal(item.effortLabel, level)
    assert.equal(item.pendingEffortLabel, 'default')
  }
  const exact = resolveTopicModelView({ topic: { activeConfigId: base + ':high' }, catalogModels: [{ harness: 'codex-acp', id: 'vendor:model:high' }] })
  assert.equal(exact.currentConfig.effort, '')
})

test('missing efforts trigger one throttled, harness-scoped refresh and keep the full catalog', async () => {
  const calls = []
  const request = async (name, input) => { calls.push([name, input]); return { models: ['all'] } }
  const missing = effortOptionsForModel(null)
  await refreshMissingEfforts('codex-acp', effortOptionsForModel({ reasoningEfforts: ['off'] }), request)
  assert.equal(calls.length, 0)
  const open = () => refreshMissingEfforts('codex-acp', missing, request)
  const [first, second] = await Promise.all([open(), open()])
  assert.deepEqual(first, { models: ['all'] })
  assert.equal(first, second)
  await open()
  assert.deepEqual(calls, [['get-model-catalog', { harness: 'codex-acp', refresh: true }], ['get-model-catalog', {}]])
})

function effortRefreshFixture(ctx, scoped) {
  let now = 0
  ctx.mock.method(Date, 'now', () => now)
  const calls = []
  const full = { models: [{ harness: 'other', id: 'other-model', reasoningEfforts: ['high'] }] }
  const request = async (name, input) => {
    calls.push([name, input])
    if (typeof scoped === 'function') return scoped(input)
    return input.refresh ? scoped : full
  }
  const open = (harness, seconds, harnesses) => {
    now = seconds * 1000
    return refreshMissingEfforts(harness, effortOptionsForModel(null), request, harnesses)
  }
  return { calls, open, full }
}

const catalogPair = harness => [['get-model-catalog', { harness, refresh: true }], ['get-model-catalog', {}]]

test('temporary errors and thrown requests retry after the harness cooldown', async ctx => {
  for (const [harness, result] of [
    ['error', { state: 'error', models: [] }],
    ['stale', { harnesses: [{ id: 'stale', status: { state: 'error' } }], models: [{ id: 'A' }] }],
    ['throw-refresh', () => { throw new Error('offline') }],
    ['throw-read', input => {
      if (!input.refresh) throw new Error('offline')
      return { state: 'available' }
    }],
  ]) {
    await ctx.test(harness, async t => {
      const { open, calls } = effortRefreshFixture(t, result)
      await open(harness, 0)
      assert.equal(await open(harness, 59.999), null)
      await open(harness, 61)
      const attempt = catalogPair(harness)
      if (harness === 'throw-refresh') attempt.pop()
      assert.deepEqual(calls, [...attempt, ...attempt])
    })
  }
})

test('a successful all-default catalog allows another discovery after 60 seconds', async ctx => {
  const harness = 'all-default'
  const { open, calls, full } = effortRefreshFixture(ctx, {
    harnesses: [{ id: harness, status: { state: 'available' } }],
    models: [{ id: 'A' }, { id: 'B', reasoningEfforts: ['default'] }, { id: 'C', efforts: [] }],
  })
  assert.equal(await open(harness, 0), full)
  assert.equal(await open(harness, 59.999), null)
  assert.equal(await open(harness, 60), full)
  const pair = catalogPair(harness)
  assert.deepEqual(calls, [...pair, ...pair])
})

test('engine aliases share the canonical harness cooldown and in-flight request', async ctx => {
  const id = 'antigravity-cli'
  const engine = 'antigravity'
  const harnesses = [{ id, engine, status: { state: 'available' } }]
  const { open, calls, full } = effortRefreshFixture(ctx, { harnesses, models: [] })
  const results = await Promise.all([open(id, 0, harnesses), open(engine, 0, harnesses)])
  assert.deepEqual(results, [full, full])
  assert.equal(await open(engine, 1), null)
  assert.equal(await open(id, 59.999), null)
  assert.deepEqual(calls, catalogPair(id))
  ctx.diagnostic(`${id}/${engine} 0/1/59.999s 探测=${calls.filter(([, input]) => input.refresh).length} RPC=${calls.length}`)
  assert.equal(await open(engine, 60), full)
  assert.equal(await open(id, 61), null)
  assert.deepEqual(calls, [...catalogPair(id), ...catalogPair(id)])
})

test('an alias resolved by the first probe shares its pending full catalog read', async ctx => {
  const reading = Promise.withResolvers()
  const catalog = Promise.withResolvers()
  const { open, calls } = effortRefreshFixture(ctx, input => {
    if (input.refresh) return { harnesses: [{ id: 'claude-acp', engine: 'claude-code' }] }
    reading.resolve()
    return catalog.promise
  })
  const first = open('claude-code', 0)
  await reading.promise
  const second = open('claude-acp', 1)
  catalog.resolve({ models: [] })
  assert.equal(await first, await second)
  assert.equal(await open('claude-code', 2), null)
  assert.deepEqual(calls, catalogPair('claude-code'))
})
