// @tier integration @area topics engine
// Tests for Todo #33: context window extraction (_meta.totalContextTokens), DB persistence,
// get-state exposure, configurable threshold advisory (without auto-compaction), and unknown handling.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcpAdapter, extractSessionModelMeta } from '../src/harness/acp/adapter.mjs'
import {
  DEFAULT_CONTEXT_WARN_PERCENT,
  evaluateContextThreshold,
  formatContextTokens,
  normalizeContextWarnPercent,
  parseContextWindow,
} from '../src/shared/context-window.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  evaluateContextStatus,
  formatActiveModelLabel,
  formatContextWindowLabel,
  parseContextWindow as frontendParseContextWindow,
  resolveModelContextWindow,
} from '../frontend/src/lib/api.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const quiet = { info() {}, warn() {}, error() {} }

function fakeManifest({ id = 'hermes-acp', engine = 'hermes', env = {} } = {}) {
  return {
    id,
    name: `Fake ${id}`,
    launch: { command: process.execPath, args: [FAKE_AGENT], env },
    _meta: {
      'infinite-code': {
        engine,
        vendor: 'test',
        protocol: 'acp',
        acpProtocolVersion: 1,
        modes: ['global'],
        mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false },
        permission: 'allow',
        capabilities: { loadSession: false, resumeSession: true, usage: true, http_mcp: false },
      },
    },
  }
}

async function waitFor(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('waitFor timed out')
}

test('extractSessionModelMeta: preserves _meta.totalContextTokens and sets models[].contextWindow without altering existing fields', () => {
  const fixture = {
    models: {
      currentModelId: 'anthropic:claude-sonnet-4-5',
      availableModels: [
        {
          modelId: 'anthropic:claude-sonnet-4-5',
          name: 'Claude Sonnet 4.5',
          description: '200K context model',
          _meta: { totalContextTokens: 200000, vendor: 'anthropic' },
        },
        {
          modelId: 'google:gemini-2.5-pro',
          name: 'Gemini 2.5 Pro',
          description: '1M context model',
          _meta: { totalContextTokens: 1000000 },
        },
      ],
    },
    configOptions: [
      { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: [] },
    ],
  }

  const meta = extractSessionModelMeta(fixture)
  assert.equal(meta.currentModelId, 'anthropic:claude-sonnet-4-5')
  assert.equal(meta.currentEffort, 'high')
  assert.equal(meta.configOptions.length, 1)
  assert.equal(meta.currentContextWindow, 200000)
  assert.equal(meta.models.length, 2)

  assert.equal(meta.models[0].id, 'anthropic:claude-sonnet-4-5')
  assert.equal(meta.models[0].name, 'Claude Sonnet 4.5')
  assert.equal(meta.models[0].description, '200K context model')
  assert.equal(meta.models[0].contextWindow, 200000)
  assert.equal(meta.models[0]._meta?.totalContextTokens, 200000)
  assert.equal(meta.models[0]._meta?.vendor, 'anthropic')

  assert.equal(meta.models[1].id, 'google:gemini-2.5-pro')
  assert.equal(meta.models[1].contextWindow, 1000000)
  assert.equal(meta.models[1]._meta?.totalContextTokens, 1000000)

  // Also handles initialize-style `_meta.modelState.availableModels`
  const initStyle = extractSessionModelMeta({
    _meta: {
      modelState: {
        currentModelId: 'openai:gpt-5',
        availableModels: [
          { modelId: 'openai:gpt-5', name: 'GPT-5', _meta: { totalContextTokens: 400000 } },
        ],
      },
    },
  })
  assert.equal(initStyle.currentModelId, 'openai:gpt-5')
  assert.equal(initStyle.models[0].contextWindow, 400000)
  assert.equal(initStyle.models[0]._meta?.totalContextTokens, 400000)
  assert.equal(initStyle.currentContextWindow, 400000)
})

test('extractSessionModelMeta: missing or malformed _meta.totalContextTokens never crashes and never writes 0', () => {
  const malformedFixture = {
    models: {
      currentModelId: 'm-missing',
      availableModels: [
        { modelId: 'm-missing', name: 'Missing Meta' },
        { modelId: 'm-empty-meta', name: 'Empty Meta', _meta: {} },
        { modelId: 'm-zero', name: 'Zero', _meta: { totalContextTokens: 0 } },
        { modelId: 'm-neg', name: 'Negative', _meta: { totalContextTokens: -128000 } },
        { modelId: 'm-float', name: 'Float', _meta: { totalContextTokens: 128000.5 } },
        { modelId: 'm-nan', name: 'NaN', _meta: { totalContextTokens: Number.NaN } },
        { modelId: 'm-inf', name: 'Infinity', _meta: { totalContextTokens: Number.POSITIVE_INFINITY } },
        { modelId: 'm-str', name: 'String', _meta: { totalContextTokens: '200000' } },
        { modelId: 'm-junk', name: 'Junk', _meta: { totalContextTokens: '200k' } },
        { modelId: 'm-bool', name: 'Bool', _meta: { totalContextTokens: true } },
        { modelId: 'm-null', name: 'Null', _meta: { totalContextTokens: null } },
        { modelId: 'm-arr-meta', name: 'Array Meta', _meta: [200000] },
        'm-plain-string',
      ],
    },
  }

  const meta = extractSessionModelMeta(malformedFixture)
  assert.equal(meta.models.length, 13)
  assert.equal(meta.currentContextWindow, undefined)

  for (const m of meta.models) {
    assert.equal(m.contextWindow, undefined, `${m.id}: contextWindow must be undefined, never 0`)
    assert.notEqual(m.contextWindow, 0)
    assert.equal(m._meta?.totalContextTokens, undefined, `${m.id}: invalid totalContextTokens must not be retained`)
    const roundTripped = JSON.parse(JSON.stringify(m))
    assert.equal('contextWindow' in roundTripped, false, `${m.id}: serialized JSON must not carry 0 or fake window`)
  }

  // Completely malformed top-level inputs must not throw
  for (const bad of [null, undefined, {}, { models: null }, { models: { availableModels: 'oops' } }]) {
    const res = extractSessionModelMeta(bad)
    assert.deepEqual(res.models, [])
    assert.equal(res.currentContextWindow, undefined)
  }
})

test('context-window threshold calculation: configurable X%, exact boundary, unknown window, and frontend helpers', () => {
  assert.equal(DEFAULT_CONTEXT_WARN_PERCENT, 80)
  assert.equal(parseContextWindow(0), undefined)
  assert.equal(parseContextWindow(-5), undefined)
  assert.equal(parseContextWindow('200000'), undefined)
  assert.equal(parseContextWindow(200000), 200000)
  assert.equal(formatContextTokens(undefined), '未知')
  assert.equal(formatContextTokens(0), '未知')
  assert.equal(formatContextTokens(200000), '200K')
  assert.equal(formatContextTokens(1000000), '1M')

  assert.equal(normalizeContextWarnPercent(undefined), 80)
  assert.equal(normalizeContextWarnPercent(75), 75)
  assert.equal(normalizeContextWarnPercent(5), 10)
  assert.equal(normalizeContextWarnPercent(150), 99)
  assert.equal(normalizeContextWarnPercent('not-a-number'), 80)

  const below = evaluateContextThreshold({ contextUsed: 159999, contextWindow: 200000, warnPercent: 80 })
  assert.equal(below.status, 'ok')
  assert.equal(below.shouldWarn, false)
  assert.equal(below.advice, '')

  const exact = evaluateContextThreshold({ contextUsed: 160000, contextWindow: 200000, warnPercent: 80 })
  assert.equal(exact.status, 'warn')
  assert.equal(exact.shouldWarn, true)
  assert.equal(exact.percent, 80)
  assert.match(exact.advice, /\/compact/)
  assert.match(exact.advice, /不自动压缩/)

  const customTight = evaluateContextThreshold({ contextUsed: 120000, contextWindow: 200000, warnPercent: 60 })
  assert.equal(customTight.shouldWarn, true)
  assert.equal(customTight.thresholdPercent, 60)

  const unknown = evaluateContextThreshold({ contextUsed: 120000, contextWindow: 0, warnPercent: 80 })
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.contextWindow, null)
  assert.equal(unknown.shouldWarn, false)
  assert.equal(unknown.advice, '')

  // Frontend api.js helpers mirror backend semantics and always display '未知' when unknown
  assert.equal(formatContextWindowLabel(null), '未知')
  assert.equal(formatContextWindowLabel(undefined), '未知')
  assert.equal(formatContextWindowLabel(0), '未知')
  assert.equal(formatContextWindowLabel(-100), '未知')
  assert.equal(formatContextWindowLabel(200000), '200K')
  assert.equal(formatContextWindowLabel(1000000), '1M')
  assert.equal(resolveModelContextWindow({ 'custom:demo:m-200k': 200000 }, 'm-200k'), 200000)

  const uiUnknown = formatActiveModelLabel({ actualModelId: 'no-window-model', contextWindow: 0 }, null, '')
  assert.equal(uiUnknown.contextWindow, null)
  assert.equal(uiUnknown.contextWindowLabel, '未知')
  assert.equal(uiUnknown.contextStatus.shouldWarn, false)

  const uiWarn = evaluateContextStatus({ contextWindow: 200000, contextUsed: 170000, warnPercent: 80 })
  assert.equal(uiWarn.shouldWarn, true)
  assert.equal(uiWarn.percent, 85)
  assert.equal(uiWarn.windowLabel, '200K')
  assert.match(uiWarn.advice, /\/compact/)
})

test('end-to-end ACP session creation persists contextWindow in model_state_json, exposes in get-state, survives restart, and warns without auto-compacting', async () => {
  const rootDir = makeTempRoot('ic-33-ctx-')
  const dataDir = join(rootDir, 'data')
  const acpLog = join(rootDir, 'acp-frames.log')

  const modelsEnv = JSON.stringify({
    currentModelId: 'custom:demo:ctx-200k',
    currentEffort: 'medium',
    availableModels: [
      {
        modelId: 'custom:demo:ctx-200k',
        name: 'Demo 200K',
        _meta: { totalContextTokens: 200000 },
      },
      {
        modelId: 'custom:demo:ctx-unknown',
        name: 'Demo Unknown Window',
      },
      {
        modelId: 'custom:demo:ctx-malformed',
        name: 'Demo Malformed Window',
        _meta: { totalContextTokens: 0 },
      },
    ],
  })

  const adapter = createAcpAdapter({
    manifest: fakeManifest({
      id: 'hermes-acp',
      engine: 'hermes',
      env: {
        FAKE_ACP_LOG: acpLog,
        FAKE_ACP_MODELS: modelsEnv,
        FAKE_ACP_SLASH_MODEL: '1',
      },
    }),
    log: quiet,
  })

  const warnEvents = []
  let engine = null
  let runtime = null
  let engine2 = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters: new Map([['hermes', adapter]]),
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({
      dataDir,
      workspaceDir: rootDir,
      runtime,
      adapters: new Map([['hermes', adapter]]),
      defaultHarness: 'hermes-acp',
      emitEvent: (type, payload) => {
        if (type === 'core.context.threshold.warn') warnEvents.push(payload)
      },
      log: quiet,
    })

    const topic = engine.db.createTopic({ title: 'Context Window E2E Topic' })
    const sent = await engine.orchestrator.sendTopicMessage({
      topicId: topic.id,
      content: 'hello context window check',
    })
    await waitFor(() => !engine.db.getTopic(topic.id)?.running)

    // 1. Adapter and session-runtime persisted contextWindow
    const adapterMeta = adapter.getSessionModel(sent.sessionId)
    assert.equal(adapterMeta?.contextWindow, 200000)
    assert.equal(adapterMeta?.models.find(m => m.id === 'custom:demo:ctx-200k')?.contextWindow, 200000)
    assert.equal(adapterMeta?.models.find(m => m.id === 'custom:demo:ctx-unknown')?.contextWindow, undefined)
    assert.equal(adapterMeta?.models.find(m => m.id === 'custom:demo:ctx-malformed')?.contextWindow, undefined)

    const rtSession = runtime.getSession(sent.sessionId)
    assert.equal(rtSession?.model_state?.contextWindow, 200000)

    // 2. Persisted on topics.model_state_json and readable via get-state
    const persistedTopic = engine.db.getTopic(topic.id)
    assert.equal(persistedTopic?.modelState?.actualModelId, 'custom:demo:ctx-200k')
    assert.equal(persistedTopic?.modelState?.contextWindow, 200000)

    const state1 = await engine.dispatchRpc('get-state', {})
    const stateTopic1 = state1.topics.find(t => t.id === topic.id)
    assert.equal(stateTopic1?.modelState?.contextWindow, 200000)
    assert.equal(state1.modelWindows['custom:demo:ctx-200k'], 200000)
    assert.equal(Object.hasOwn(state1.modelWindows, 'custom:demo:ctx-unknown'), false)
    assert.equal(Object.hasOwn(state1.modelWindows, 'custom:demo:ctx-malformed'), false)
    assert.equal(state1.settings.contextWarnPercent, 80)

    // 3. Simulate usage reaching 85% (170,000 / 200,000) -> emits exactly one advisory warning, NO auto-compaction
    assert.equal(warnEvents.length, 0)
    await engine.handleRuntimeEvent({
      type: 'chat.usage.updated',
      data: {
        session_id: sent.sessionId,
        run_id: sent.runId,
        model: 'custom:demo:ctx-200k',
        usage: { contextUsed: 170000, contextSize: 200000, inputTokens: null, outputTokens: null, isEstimated: false },
      },
    })
    assert.equal(warnEvents.length, 1, 'reaching 85% (170K/200K) must emit core.context.threshold.warn exactly once')
    assert.equal(warnEvents[0]?.topicId, topic.id)
    assert.equal(warnEvents[0]?.percent, 85)
    assert.equal(warnEvents[0]?.thresholdPercent, 80)
    assert.equal(warnEvents[0]?.shouldWarn, true)

    const stateWarn = await engine.dispatchRpc('get-state', {})
    const warnTopic = stateWarn.topics.find(t => t.id === topic.id)
    assert.equal(warnTopic?.modelState?.contextUsed, 170000)
    assert.equal(warnTopic?.modelState?.contextAlert?.shouldWarn, true)
    assert.equal(warnTopic?.modelState?.contextAlert?.percent, 85)
    assert.equal(warnTopic?.modelState?.contextAlert?.thresholdPercent, 80)
    assert.match(warnTopic?.modelState?.contextAlert?.advice || '', /\/compact|\/compress/)

    // Verify configurable threshold X% via save-settings RPC
    await engine.dispatchRpc('save-settings', { contextWarnPercent: 90 })
    const stateRaised = await engine.dispatchRpc('get-state', {})
    assert.equal(stateRaised.settings.contextWarnPercent, 90)
    assert.equal(stateRaised.topics.find(t => t.id === topic.id)?.modelState?.contextAlert?.shouldWarn, false)

    await engine.dispatchRpc('save-settings', { contextWarnPercent: 75 })
    const stateLowered = await engine.dispatchRpc('get-state', {})
    assert.equal(stateLowered.topics.find(t => t.id === topic.id)?.modelState?.contextAlert?.shouldWarn, true)

    // Verify NO /compact or /compress prompt was ever sent automatically to the ACP process
    const rawFrames = readFileSync(acpLog, 'utf8')
    assert.doesNotMatch(rawFrames, /\/compact|\/compress/, 'kernel must never trigger automatic compaction')

    // 4. Restart core engine without live adapters -> modelState & modelWindows persist from SQLite
    engine.dispose()
    engine = null
    engine2 = createCoreEngine({
      dataDir,
      workspaceDir: rootDir,
      adapters: new Map(),
      defaultHarness: 'hermes-acp',
      log: quiet,
    })
    const stateAfterRestart = await engine2.dispatchRpc('get-state', {})
    assert.equal(stateAfterRestart.modelWindows['custom:demo:ctx-200k'], 200000)
    assert.equal(stateAfterRestart.settings.contextWarnPercent, 75)
    const restartedTopic = stateAfterRestart.topics.find(t => t.id === topic.id)
    assert.equal(restartedTopic?.modelState?.contextWindow, 200000)
    assert.equal(restartedTopic?.modelState?.contextUsed, 170000)
    assert.equal(restartedTopic?.modelState?.contextAlert?.shouldWarn, true)
  } finally {
    engine?.dispose()
    engine2?.dispose()
    runtime?.close()
    await adapter.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('unknown context window persists as null (never 0) and reports status=unknown in get-state', async () => {
  const rootDir = makeTempRoot('ic-33-unk-')
  const dataDir = join(rootDir, 'data')

  const adapter = createAcpAdapter({
    manifest: fakeManifest({
      id: 'codex-acp',
      engine: 'codex',
      env: {
        FAKE_ACP_MODELS: JSON.stringify({
          currentModelId: 'gpt-no-window',
          availableModels: [
            { modelId: 'gpt-no-window', name: 'GPT No Window' },
          ],
        }),
      },
    }),
    log: quiet,
  })

  let engine = null
  let runtime = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters: new Map([['codex', adapter]]),
      defaultAgent: 'codex',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({
      dataDir,
      workspaceDir: rootDir,
      runtime,
      adapters: new Map([['codex', adapter]]),
      defaultHarness: 'codex-acp',
      log: quiet,
    })

    const topic = engine.db.createTopic({ title: 'Unknown Window Topic' })
    await engine.orchestrator.sendTopicMessage({
      topicId: topic.id,
      content: 'check unknown window handling',
    })
    await waitFor(() => !engine.db.getTopic(topic.id)?.running)

    const state = await engine.dispatchRpc('get-state', {})
    const t = state.topics.find(x => x.id === topic.id)
    assert.equal(t?.modelState?.actualModelId, 'gpt-no-window')
    assert.equal(t?.modelState?.contextWindow, null, 'unknown window must be null, never 0')
    assert.equal(t?.modelState?.contextAlert?.status, 'unknown')
    assert.equal(t?.modelState?.contextAlert?.shouldWarn, false)
    assert.equal(Object.hasOwn(state.modelWindows, 'gpt-no-window'), false)
  } finally {
    engine?.dispose()
    runtime?.close()
    await adapter.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('prompt turn usage.inputTokens alone never populates contextUsed or triggers threshold warning', async () => {
  const rootDir = makeTempRoot('ic-33-input-tokens-')
  const dataDir = join(rootDir, 'data')

  const adapter = createAcpAdapter({
    manifest: fakeManifest({
      id: 'hermes-acp',
      engine: 'hermes',
      env: {
        FAKE_ACP_MODELS: JSON.stringify({
          currentModelId: 'custom:demo:ctx-200k',
          availableModels: [
            { modelId: 'custom:demo:ctx-200k', name: 'Demo 200K', _meta: { totalContextTokens: 200000 } },
          ],
        }),
        FAKE_ACP_PROMPT_USAGE: JSON.stringify({ inputTokens: 999999, outputTokens: 12 }),
      },
    }),
    log: quiet,
  })

  const warnEvents = []
  let engine = null
  let runtime = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters: new Map([['hermes', adapter]]),
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({
      dataDir,
      workspaceDir: rootDir,
      runtime,
      adapters: new Map([['hermes', adapter]]),
      defaultHarness: 'hermes-acp',
      emitEvent: (type, payload) => {
        if (type === 'core.context.threshold.warn') warnEvents.push(payload)
      },
      log: quiet,
    })

    const topic = engine.db.createTopic({ title: 'InputTokens Only Topic' })
    const sent = await engine.orchestrator.sendTopicMessage({
      topicId: topic.id,
      content: 'prompt returns turn inputTokens only without usage_update',
    })
    await waitFor(() => !engine.db.getTopic(topic.id)?.running)

    const state = await engine.dispatchRpc('get-state', {})
    const t = state.topics.find(x => x.id === topic.id)
    assert.equal(t?.modelState?.contextWindow, 200000)
    assert.equal(Object.hasOwn(t?.modelState || {}, 'contextUsed'), false, 'contextUsed must not exist when only turn inputTokens is returned')
    assert.equal(t?.modelState?.contextUsed, undefined)
    assert.equal(t?.modelState?.contextUsedSource, undefined)
    assert.equal(t?.modelState?.contextAlert?.status, 'known')
    assert.equal(t?.modelState?.contextAlert?.shouldWarn, false)
    assert.equal(warnEvents.length, 0)

    const rtSession = runtime.getSession(sent.sessionId)
    assert.equal(Object.hasOwn(rtSession?.model_state || {}, 'contextUsed'), false)
  } finally {
    engine?.dispose()
    runtime?.close()
    await adapter.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('switching models or ACP sessions clears stale contextUsed and contextUpdatedAt to prevent false alerts', async () => {
  const rootDir = makeTempRoot('ic-33-switch-')
  const dataDir = join(rootDir, 'data')

  const adapter = createAcpAdapter({
    manifest: fakeManifest({
      id: 'hermes-acp',
      engine: 'hermes',
      env: {
        FAKE_ACP_MODELS: JSON.stringify({
          currentModelId: 'custom:demo:ctx-200k',
          availableModels: [
            { modelId: 'custom:demo:ctx-200k', name: 'Demo 200K', _meta: { totalContextTokens: 200000 } },
            { modelId: 'custom:demo:ctx-100k', name: 'Demo 100K', _meta: { totalContextTokens: 100000 } },
          ],
        }),
      },
    }),
    log: quiet,
  })

  let engine = null
  let runtime = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters: new Map([['hermes', adapter]]),
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({
      dataDir,
      workspaceDir: rootDir,
      runtime,
      adapters: new Map([['hermes', adapter]]),
      defaultHarness: 'hermes-acp',
      log: quiet,
    })

    const topic = engine.db.createTopic({ title: 'Model Switch Topic' })
    const sent = await engine.orchestrator.sendTopicMessage({
      topicId: topic.id,
      content: 'start with 200k model',
    })
    await waitFor(() => !engine.db.getTopic(topic.id)?.running)

    // Populate 170K / 200K (85%) occupancy on model A
    await engine.handleRuntimeEvent({
      type: 'chat.usage.updated',
      data: {
        session_id: sent.sessionId,
        run_id: sent.runId,
        model: 'custom:demo:ctx-200k',
        usage: { contextUsed: 170000, contextSize: 200000 },
      },
    })
    const beforeSwitch = (await engine.dispatchRpc('get-state', {})).topics.find(t => t.id === topic.id)
    assert.equal(beforeSwitch?.modelState?.contextUsed, 170000)
    assert.equal(beforeSwitch?.modelState?.contextAlert?.shouldWarn, true)
    assert.ok(beforeSwitch?.modelState?.contextUpdatedAt)

    // 1. Switch actualModelId to a smaller 100K model -> stale 170K occupancy MUST be cleared (no 170% false alert)
    await engine.handleRuntimeEvent({
      type: 'chat.model.applied',
      data: {
        session_id: sent.sessionId,
        model_state: {
          actualModelId: 'custom:demo:ctx-100k',
          contextWindow: 100000,
          applied: true,
        },
      },
    })
    const afterModelSwitch = (await engine.dispatchRpc('get-state', {})).topics.find(t => t.id === topic.id)
    assert.equal(afterModelSwitch?.modelState?.actualModelId, 'custom:demo:ctx-100k')
    assert.equal(afterModelSwitch?.modelState?.contextWindow, 100000)
    assert.equal(Object.hasOwn(afterModelSwitch?.modelState || {}, 'contextUsed'), false)
    assert.equal(afterModelSwitch?.modelState?.contextUpdatedAt, undefined)
    assert.equal(afterModelSwitch?.modelState?.contextAlert?.status, 'known')
    assert.equal(afterModelSwitch?.modelState?.contextAlert?.shouldWarn, false)

    // 2. Populate occupancy on model B, then bind a brand-new ACP session with the same model -> stale occupancy MUST be cleared
    await engine.handleRuntimeEvent({
      type: 'chat.usage.updated',
      data: {
        session_id: sent.sessionId,
        run_id: sent.runId,
        model: 'custom:demo:ctx-100k',
        usage: { contextUsed: 85000, contextSize: 100000 },
      },
    })
    assert.equal(engine.db.getTopic(topic.id)?.modelState?.contextUsed, 85000)

    const freshSession = runtime.createSession({ title: 'Fresh Session', agent: 'hermes', cwd: rootDir })
    engine.db.updateTopic(topic.id, { sessionId: freshSession.id })
    await engine.handleRuntimeEvent({
      type: 'chat.model.applied',
      data: {
        session_id: freshSession.id,
        model_state: {
          actualModelId: 'custom:demo:ctx-100k',
          contextWindow: 100000,
          applied: true,
        },
      },
    })
    const afterSessionSwitch = (await engine.dispatchRpc('get-state', {})).topics.find(t => t.id === topic.id)
    assert.equal(afterSessionSwitch?.modelState?.sessionId, freshSession.id)
    assert.equal(Object.hasOwn(afterSessionSwitch?.modelState || {}, 'contextUsed'), false)
    assert.equal(afterSessionSwitch?.modelState?.contextUpdatedAt, undefined)
    assert.equal(afterSessionSwitch?.modelState?.contextAlert?.status, 'known')
    assert.equal(afterSessionSwitch?.modelState?.contextAlert?.shouldWarn, false)

    // 3. Todo turn reset (resetModelStateForTurn without config override) must also clear stale contextUsed/contextUpdatedAt
    const project = engine.db.createProject({ name: 'switch-demo', repoPath: rootDir })
    const todo = engine.db.createTodo({
      projectId: project.id,
      topicId: topic.id,
      title: 'Reset turn clears contextUsed',
      kind: 'research',
      agentId: 'agent-missing-for-fallback-reset',
    })
    engine.db.updateTodo(todo.id, {
      phase: 'building',
      sessionId: freshSession.id,
      modelState: {
        actualModelId: 'custom:demo:ctx-100k',
        contextWindow: 100000,
        contextUsed: 90000,
        contextUsedSource: 'usage_update',
        contextUpdatedAt: Date.now(),
        applied: true,
      },
    })
    await engine.orchestrator.messageTodo({ todoId: todo.id, note: 'follow-up turn' })
    const resetTodo = engine.db.getTodo(todo.id)
    assert.equal(Object.hasOwn(resetTodo?.modelState || {}, 'contextUsed'), false)
    assert.equal(resetTodo?.modelState?.contextUpdatedAt, undefined)
    await waitFor(() => {
      const s = runtime.getSession(freshSession.id)
      return Boolean(s && !s.is_running && s.queue_length === 0)
    })
  } finally {
    engine?.dispose()
    runtime?.close()
    await adapter.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('frontend and backend parseContextWindow and threshold semantics match across all edge inputs', () => {
  const samples = [
    0,
    -1,
    -128000,
    12.5,
    '200000',
    '200k',
    '',
    null,
    undefined,
    true,
    false,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    {},
    [],
    1,
    128000,
    200000,
    1000000,
  ]
  for (const val of samples) {
    const backendParsed = parseContextWindow(val) ?? null
    const frontendParsed = frontendParseContextWindow(val)
    assert.strictEqual(frontendParsed, backendParsed, `mismatch for input ${String(val)}`)

    const backendEval = evaluateContextThreshold({ contextWindow: val, contextUsed: 160000, warnPercent: 80 })
    const frontendEval = evaluateContextStatus({ contextWindow: val, contextUsed: 160000, warnPercent: 80 })
    assert.equal(frontendEval.status, backendEval.status)
    assert.equal(frontendEval.contextWindow, backendEval.contextWindow)
    assert.equal(frontendEval.shouldWarn, backendEval.shouldWarn)
    assert.equal(frontendEval.percent, backendEval.percent)
    assert.equal(frontendEval.advice, backendEval.advice)
  }
})
