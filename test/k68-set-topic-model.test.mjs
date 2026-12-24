// @tier integration @area topics engine
// #68: `set-topic-model` RPC — the composer's model capsule switches the model of one Chief topic.
// Pinned: validation (unknown configId / unknown {harness,model,effort} rejected with the available list), the
// choice persisted on topics.active_config_id + modelState (survives a reopen of the database), the next turn really
// runs with it (runtime.run gets that modelConfig), the running branch (current run untouched, pending marker, next
// turn takes it), cooldown cleared, agent defaults untouched, and a timeline line. On the pre-#68 tree the RPC does
// not exist (RPC_NOT_FOUND), so every test here is red there.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

const CONFIGS = [
  { id: 'cfg-a', label: '', harness: 'hermes-acp', provider: 'p1', model: 'model-alpha', effort: 'high' },
  { id: 'cfg-b', label: '', harness: 'hermes-acp', provider: 'p1', model: 'model-beta', effort: 'low' },
  { id: 'cfg-c', label: '', harness: 'codex-acp', provider: '', model: 'gpt-x', effort: 'medium' },
]

function makeRuntime() {
  const sessions = new Map()
  let seq = 0
  return {
    runs: [],
    presets: [],
    createSession({ agent = 'hermes', modelConfig = null } = {}) {
      seq += 1
      const id = `sess-k68-${seq}`
      sessions.set(id, { id, agent, running: false, modelConfig })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig(id, cfg) { this.presets.push({ id, configId: cfg?.id || '' }) },
    run(sessionId, prompt, opts = {}) {
      const s = sessions.get(sessionId)
      if (s) s.running = true
      seq += 1
      const run = { sessionId, run_id: `run-k68-${seq}`, configId: opts.modelConfig?.id || '' }
      this.runs.push(run)
      return { run_id: run.run_id }
    },
    finish(sessionId) { const s = sessions.get(sessionId); if (s) s.running = false },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop() { return { ok: true } },
    messages: () => ({ messages: [] }),
    listSessions: () => [...sessions.values()],
  }
}

function setup(root = makeTempRoot('ic-k68-model-'), { startupRecovery = false } = {}) {
  const runtime = makeRuntime()
  const events = []
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: quiet,
    startupRecovery,
    drainOnStartup: false,
  })
  return { root, runtime, events, engine }
}

async function withChief(engine) {
  const { topic } = await engine.dispatchRpc('create-topic', { title: 'k68 换模型' })
  const chief = engine.db.getAgent(topic.chiefAgentId)
  engine.db.saveAgent({ ...chief, id: chief.id, modelConfigs: CONFIGS })
  return { topic: engine.db.getTopic(topic.id), chief: engine.db.getAgent(chief.id) }
}

async function rejects(promise, code) {
  try {
    await promise
  } catch (err) {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`)
    return err
  }
  assert.fail(`expected ${code}, the call resolved`)
}

test('#68 set-topic-model: unknown configId / unknown triple are rejected with the available list', async () => {
  const { root, engine } = setup()
  try {
    const { topic } = await withChief(engine)
    const e1 = await rejects(engine.dispatchRpc('set-topic-model', { topicId: topic.id, configId: 'cfg-nope' }), 'RPC_BAD_INPUT')
    assert.match(e1.message, /cfg-nope/)
    assert.match(e1.message, /cfg-a=hermes-acp\/model-alpha · effort high/)
    assert.deepEqual(e1.available.map(o => o.id), ['cfg-a', 'cfg-b', 'cfg-c'])
    assert.deepEqual(e1.available.map(o => [o.harness, o.model, o.effort]), CONFIGS.map(c => [c.harness, c.model, c.effort]))

    const e2 = await rejects(engine.dispatchRpc('set-topic-model', { topicId: topic.id, harness: 'hermes-acp', model: 'model-alpha', effort: 'low' }), 'RPC_BAD_INPUT')
    assert.match(e2.message, /不会新建/)
    await rejects(engine.dispatchRpc('set-topic-model', { topicId: topic.id }), 'RPC_BAD_INPUT')
    await rejects(engine.dispatchRpc('set-topic-model', { configId: 'cfg-a' }), 'RPC_BAD_INPUT')
    await rejects(engine.dispatchRpc('set-topic-model', { topicId: 'topic-missing', configId: 'cfg-a' }), 'RPC_BAD_INPUT')
    assert.equal(engine.db.getTopic(topic.id).activeConfigId || '', '', 'a rejected call writes nothing')
  } finally {
    engine.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

test('set-topic-model matches known efforts case-insensitively in both selection paths without rewriting configs', async () => {
  const { root, engine } = setup()
  try {
    const { topic, chief } = await withChief(engine)
    const efforts = ['HIGH', 'Off', '', 'customMode']
    const modelConfigs = efforts.map((effort, i) => ({ ...CONFIGS[0], id: 'choice-' + i, effort }))
    engine.db.saveAgent({ ...chief, modelConfigs })
    const select = input => engine.dispatchRpc('set-topic-model', {
      topicId: topic.id, harness: CONFIGS[0].harness, model: CONFIGS[0].model, ...input,
    })
    for (const source of [undefined, 'catalog']) {
      for (const [i, effort] of ['high', ' OFF ', '', 'customMode'].entries()) {
        assert.equal((await select({ source, effort })).configId, modelConfigs[i].id)
      }
    }
    assert.equal((await select({})).configId, modelConfigs[0].id)
    await rejects(select({ effort: 'custommode' }), 'RPC_BAD_INPUT')
    assert.deepEqual(engine.db.getAgent(chief.id).modelConfigs.map(c => c.effort), efforts)
  } finally {
    engine.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

test('#68 set-topic-model: idle switch persists activeConfigId + modelState (survives reopen), next turn runs with it, agent untouched', async () => {
  const first = setup()
  const { root } = first
  let engine = first.engine
  try {
    const { topic, chief } = await withChief(engine)
    const agentBefore = JSON.stringify(engine.db.getAgent(chief.id))
    const res = await engine.dispatchRpc('set-topic-model', { topicId: topic.id, harness: 'hermes-acp', model: 'model-beta' })
    assert.equal(res.configId, 'cfg-b')
    assert.equal(res.previousConfigId, 'cfg-a')
    assert.equal(res.changed, true)
    assert.equal(res.running, false)
    assert.equal(res.appliesTo, 'next-turn')
    const t = res.state.topics.find(x => x.id === topic.id)
    assert.equal(t.activeConfigId, 'cfg-b', 'get-state carries the new activeConfigId')
    assert.equal(t.modelState.requestedModel, 'p1:model-beta')
    assert.equal(t.modelState.requestedEffort, 'low')
    assert.equal(t.modelState.userSelection.by, 'user')
    assert.equal(JSON.stringify(engine.db.getAgent(chief.id)), agentBefore, 'agent defaults untouched')
    const line = engine.db.listTopicMessages(topic.id).messages.find(m => m.meta?.kind === 'model.switched')
    assert.ok(line, 'timeline line written')
    assert.match(line.content, /^用户切换模型：首选（hermes-acp \/ model-alpha · effort high） → 备选 #1（hermes-acp \/ model-beta · effort low）/)
    assert.ok(first.events.some(e => e.type === 'core.topic.model.selected'))

    // Persistence: reopen the same data dir.
    engine.dispose()
    const second = setup(root)
    engine = second.engine
    const reopened = engine.db.getTopic(topic.id)
    assert.equal(reopened.activeConfigId, 'cfg-b')
    assert.equal(reopened.modelState.requestedModel, 'p1:model-beta')

    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '你好' })
    assert.equal(second.runtime.runs.at(-1).configId, 'cfg-b', 'the next turn runs with the chosen config')
  } finally {
    engine.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

test('#68 set-topic-model: running branch keeps the in-flight run, marks pending, presets the session, next turn takes it', async () => {
  const { root, runtime, engine } = setup()
  try {
    const { topic } = await withChief(engine)
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '第一轮' })
    const run1 = runtime.runs.at(-1)
    assert.equal(run1.configId, 'cfg-a')
    const msBefore = engine.db.getTopic(topic.id).modelState

    const res = await engine.dispatchRpc('set-topic-model', { topicId: topic.id, configId: 'cfg-b' })
    assert.equal(res.running, true)
    assert.equal(res.sessionPreset, true)
    assert.deepEqual(runtime.presets.at(-1), { id: run1.sessionId, configId: 'cfg-b' })
    const mid = engine.db.getTopic(topic.id)
    assert.equal(mid.activeConfigId, 'cfg-b')
    assert.equal(mid.modelState.requestedModel, msBefore.requestedModel, 'in-flight run state stays truthful')
    assert.equal(mid.modelState.pendingSelection.configId, 'cfg-b')
    assert.match(engine.db.listTopicMessages(topic.id).messages.find(m => m.meta?.kind === 'model.switched').content, /本轮运行不受影响，下一轮生效/)
    assert.equal(runtime.runs.length, 1, 'no new run, no hard switch mid-run')

    runtime.finish(run1.sessionId)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run1.sessionId, runId: run1.run_id } })
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '第二轮' })
    const run2 = runtime.runs.at(-1)
    assert.equal(run2.configId, 'cfg-b')
    assert.equal(run2.sessionId, run1.sessionId, 'same engine → same session')
    const after = engine.db.getTopic(topic.id).modelState
    assert.equal(after.requestedModel, 'p1:model-beta')
    assert.equal(after.pendingSelection, undefined, 'pending marker gone once the turn starts')
  } finally {
    engine.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

test('#68 set-topic-model: clears the cooldown of the chosen config; different engine → fresh session next turn; same config is a no-op', async () => {
  const { root, runtime, engine } = setup()
  try {
    const { topic, chief } = await withChief(engine)
    engine.db.recordConfigCooldown({ agentId: chief.id, configId: 'cfg-c', category: 'rate_limit', reason: '429' })
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '第一轮' })
    const run1 = runtime.runs.at(-1)
    runtime.finish(run1.sessionId)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run1.sessionId, runId: run1.run_id } })

    const res = await engine.dispatchRpc('set-topic-model', { topicId: topic.id, configId: 'cfg-c' })
    assert.equal(res.clearedCooldowns, 1)
    assert.equal(engine.db.listCooldownsForAgent(chief.id).filter(c => c.configId === 'cfg-c').length, 0)
    assert.equal(res.freshSessionNext, true)
    assert.equal(res.sessionPreset, false)
    assert.match(engine.db.listTopicMessages(topic.id).messages.find(m => m.meta?.kind === 'model.switched').content, /新开引擎会话/)

    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '第二轮' })
    const run2 = runtime.runs.at(-1)
    assert.equal(run2.configId, 'cfg-c', 'not skipped by pickStartConfig because the cooldown is gone')
    assert.notEqual(run2.sessionId, run1.sessionId)
    runtime.finish(run2.sessionId)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run2.sessionId, runId: run2.run_id } })

    const msBefore = JSON.stringify(engine.db.getTopic(topic.id).modelState)
    const countBefore = engine.db.listTopicMessages(topic.id).messages.length
    const same = await engine.dispatchRpc('set-topic-model', { topicId: topic.id, configId: 'cfg-c' })
    assert.equal(same.changed, false)
    assert.equal(JSON.stringify(engine.db.getTopic(topic.id).modelState), msBefore)
    assert.equal(engine.db.listTopicMessages(topic.id).messages.length, countBefore, 'no timeline line for a no-op')
  } finally {
    engine.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

// ── #68 round 3: a choice made mid-run is promoted when that run ends (any end state) ────────────────────────────
// Review found the idle state after a mid-run switch left activeConfigId=B, modelState.configId=A, actualModelId=A,
// pendingSelection=B; the capsule fell back to A and the「→ B」hint vanished. These pin the three fields together.

function assertConverged(topic, configId, model, label) {
  assert.equal(topic.running, false, `${label}: idle`)
  assert.equal(topic.activeConfigId, configId, `${label}: activeConfigId`)
  assert.equal(topic.modelState.configId, configId, `${label}: modelState.configId`)
  assert.equal(topic.modelState.requestedModel, model, `${label}: requestedModel`)
  assert.equal(topic.modelState.actualModelId, model, `${label}: actualModelId names the chosen config`)
  assert.equal(topic.modelState.actualModelSource, 'user-selection', `${label}: marked as selection, not an engine report`)
  assert.equal(topic.modelState.applied, false, `${label}: not engine-confirmed yet`)
  assert.equal(topic.modelState.pendingSelection, undefined, `${label}: pendingSelection consumed`)
  assert.equal(topic.modelState.userSelection.configId, configId, `${label}: userSelection kept`)
}

async function midRunSwitch(engine, runtime, topicId) {
  await engine.dispatchRpc('send-topic-message', { topicId, content: '第一轮' })
  const run = runtime.runs.at(-1)
  // the engine reports what the in-flight run really uses
  await engine.handleRuntimeEvent({ type: 'chat.model.applied', data: { sessionId: run.sessionId, runId: run.run_id, modelState: { configId: 'cfg-a', actualModelId: 'p1:model-alpha', applied: true } } })
  await engine.dispatchRpc('set-topic-model', { topicId, configId: 'cfg-b' })
  const mid = engine.db.getTopic(topicId)
  assert.equal(mid.modelState.configId, 'cfg-a')
  assert.equal(mid.modelState.pendingSelection.configId, 'cfg-b')
  runtime.finish(run.sessionId)
  return run
}

for (const end of [
  { name: 'completed', type: 'run.completed', data: {} },
  { name: 'failed', type: 'run.failed', data: { error: 'k68 synthetic non-model failure' } },
  { name: 'stopped (engine)', type: 'chat.run.stopped', data: {} },
]) {
  test(`#68 settle: run ${end.name} promotes the pending choice — three fields agree, one timeline line, next turn uses it`, async () => {
    const { root, runtime, engine, events } = setup()
    try {
      const { topic } = await withChief(engine)
      const run = await midRunSwitch(engine, runtime, topic.id)
      await engine.handleRuntimeEvent({ type: end.type, data: { sessionId: run.sessionId, runId: run.run_id, ...end.data } })
      const idle = engine.db.getTopic(topic.id)
      assertConverged(idle, 'cfg-b', 'p1:model-beta', end.name)
      const st = (await engine.dispatchRpc('get-state', {})).topics.find(t => t.id === topic.id)
      assert.equal(st.activeConfigId, 'cfg-b'); assert.equal(st.modelState.configId, 'cfg-b'); assert.equal(st.modelState.pendingSelection, undefined)
      const applied = engine.db.listTopicMessages(topic.id).messages.filter(m => m.meta?.kind === 'model.switch.applied')
      assert.equal(applied.length, 1)
      assert.match(applied[0].content, /^模型切换已生效：首选（hermes-acp \/ model-alpha · effort high） → 备选 #1（hermes-acp \/ model-beta · effort low）/)
      assert.ok(events.some(e => e.type === 'core.topic.model.selected' && e.payload.settled))
      await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '第二轮' })
      assert.equal(runtime.runs.at(-1).configId, 'cfg-b')
      assert.equal(engine.db.getTopic(topic.id).modelState.configId, 'cfg-b')
    } finally {
      engine.dispose(); rmSync(root, { recursive: true, force: true })
    }
  })
}

test('#68 settle: stop-topic-run (user 停止) and boot reconciliation also promote; reopen keeps it', async () => {
  const first = setup()
  const { root } = first
  let engine = first.engine
  try {
    const { topic } = await withChief(engine)
    await midRunSwitch(engine, first.runtime, topic.id)
    await engine.dispatchRpc('stop-topic-run', { topicId: topic.id })
    assertConverged(engine.db.getTopic(topic.id), 'cfg-b', 'p1:model-beta', 'stop-topic-run')

    // boot: a residual running=1 topic carrying a pending choice (kill -9 mid-run)
    const { topic: t2 } = await engine.dispatchRpc('create-topic', { title: 'k68 boot' })
    engine.db.updateTopic(t2.id, {
      running: true, activeRunId: 'run-dead', sessionId: 'sess-dead', activeConfigId: 'cfg-c',
      modelState: { configId: 'cfg-a', requestedModel: 'p1:model-alpha', actualModelId: 'p1:model-alpha', applied: true, pendingSelection: { configId: 'cfg-c', by: 'user', at: 1 } },
    })
    engine.dispose()
    const second = setup(root, { startupRecovery: true })
    engine = second.engine
    await engine.startupRecovery
    const booted = engine.db.getTopic(t2.id)
    assert.equal(booted.running, false)
    assert.equal(booted.activeConfigId, 'cfg-c'); assert.equal(booted.modelState.configId, 'cfg-c'); assert.equal(booted.modelState.actualModelId, 'gpt-x')
    assert.equal(booted.modelState.pendingSelection, undefined)
    // reopen (= page refresh reads the same rows): the first topic still on cfg-b
    assertConverged(engine.db.getTopic(topic.id), 'cfg-b', 'p1:model-beta', 'after reopen')
  } finally {
    engine.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

test('#68 settle: a pending choice overtaken by another write is dropped, never promoted; no-pending end states are untouched', async () => {
  const { root, runtime, engine } = setup()
  try {
    const { topic } = await withChief(engine)
    const run = await midRunSwitch(engine, runtime, topic.id)
    // picking the in-flight config back while running cancels the pending choice
    await engine.dispatchRpc('set-topic-model', { topicId: topic.id, configId: 'cfg-a' })
    assert.equal(engine.db.getTopic(topic.id).modelState.pendingSelection, undefined)
    const before = JSON.stringify(engine.db.getTopic(topic.id).modelState)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run.sessionId, runId: run.run_id } })
    const idle = engine.db.getTopic(topic.id)
    assert.equal(idle.activeConfigId, 'cfg-a'); assert.equal(idle.modelState.configId, 'cfg-a')
    assert.equal(JSON.stringify(idle.modelState), before, 'no pending → modelState untouched by the end state')
    assert.equal(engine.db.listTopicMessages(topic.id).messages.filter(m => m.meta?.kind === 'model.switch.applied').length, 0)

    // stale pending (activeConfigId moved elsewhere by another writer) → dropped
    engine.db.updateTopic(topic.id, { running: true, activeConfigId: 'cfg-c', modelState: { ...idle.modelState, pendingSelection: { configId: 'cfg-b' } } })
    await engine.dispatchRpc('stop-topic-run', { topicId: topic.id })
    const t = engine.db.getTopic(topic.id)
    assert.equal(t.modelState.pendingSelection, undefined)
    assert.equal(t.modelState.configId, 'cfg-a', 'not promoted to the stale choice')
  } finally {
    engine.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

test('#132 catalog selection takes the provider only from the catalog: a colon of the model invents none', async () => {
  const { root, engine } = setup()
  try {
    const { topic } = await withChief(engine)
    const direct = () => engine.db.getTopic(topic.id).modelState.userSelection.directConfig
    await engine.dispatchRpc('set-topic-model', { topicId: topic.id, source: 'catalog', harness: 'hermes-acp', model: 'demo:7b', effort: '' })
    assert.deepEqual([direct().provider, direct().model], ['', 'demo:7b'], 'an Ollama tag is not provider demo')
    assert.equal(engine.db.getTopic(topic.id).modelState.requestedModel, 'demo:7b')
    await engine.dispatchRpc('set-topic-model', { topicId: topic.id, source: 'catalog', harness: 'hermes-acp', model: 'custom:ollama:demo:7b', provider: 'custom:ollama', effort: '' })
    assert.deepEqual([direct().provider, direct().model], ['custom:ollama', 'custom:ollama:demo:7b'])
    assert.equal(engine.db.getTopic(topic.id).modelState.requestedModel, 'custom:ollama:demo:7b')
  } finally {
    engine.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

test('catalog selection persists off separately from engine default after reopen', async () => {
  const first = setup()
  let engine = first.engine
  try {
    const { topic } = await withChief(engine)
    for (const effort of ['off', '']) {
      const result = await engine.dispatchRpc('set-topic-model', {
        topicId: topic.id, source: 'catalog', harness: 'codex-acp', model: 'test-model', effort,
      })
      assert.equal(result.changed, true)
      engine.dispose()
      engine = setup(first.root).engine
      const saved = engine.db.getTopic(topic.id)
      assert.equal(saved.activeConfigId, 'catalog:codex-acp:test-model' + (effort ? ':off' : ''))
      assert.equal(saved.modelState.userSelection.directConfig.effort, effort)
      assert.equal(saved.modelState.requestedEffort, effort)
    }
  } finally {
    engine.dispose()
    rmSync(first.root, { recursive: true, force: true })
  }
})
