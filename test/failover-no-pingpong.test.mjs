// @tier integration @area quota
// Failover chains must start the fallback config they selected, and must not bounce between configs when the
// agent's ordinary cooldown is 0 minutes (modelCooldownMinutes=0):
//   - review failover (run.failed / zero-output watchdog) used to call runIndependentReview without the chosen
//     configId, so pickStartConfig started the config that had just failed again;
//   - every chain (review / build / topic / topic executor / resumed build) excluded only the config that failed last,
//     so with no live cooldown it went primary -> fallback -> primary -> ... forever.
// The fake runtime stops after MAX_RUNS runs so that the old behaviour turns a case red instead of hanging it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { mergeTriedConfigIds, normalizeModelConfigs, selectNextFallbackConfig } from '../src/core/failover.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const FAULT = 'HTTP 503 Service Unavailable' // upstream_fault: switchable, not a quota failure
const MAX_RUNS = 8

function makeFakeRuntime({ clock, hasOutput = true, reportPromptPhase = false }) {
  let seq = 0
  const sessions = new Map()
  const runs = []
  return {
    runs,
    createSession({ title, agent, cwd } = {}) {
      const id = `sess-${++seq}`
      sessions.set(id, { id, title, agent, cwd, running: false, lastActivityAt: clock(), promptStartedAt: 0, messages: [] })
      return { id }
    },
    getSession(id) {
      const s = sessions.get(id)
      if (!s) return null
      return {
        id,
        title: s.title,
        agent: s.agent,
        cwd: s.cwd,
        is_running: s.running,
        has_output: hasOutput,
        last_activity_at: s.lastActivityAt,
        open_tools: 0,
        ...(reportPromptPhase
          ? { run_phase: s.running ? 'prompting' : 'idle', prompt_started_at: s.running ? s.promptStartedAt : 0 }
          : {}),
      }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    hasLiveSession: id => sessions.has(id),
    setSessionModelConfig() {},
    run(sessionId, prompt, opts = {}) {
      if (runs.length >= MAX_RUNS) throw new Error(`ping-pong guard: more than ${MAX_RUNS} runs`)
      const s = sessions.get(sessionId)
      if (!s) throw new Error(`missing session ${sessionId}`)
      s.running = true
      s.lastActivityAt = clock()
      s.promptStartedAt = clock()
      const run_id = `run-${++seq}`
      runs.push({ sessionId, run_id, configId: opts?.modelConfig?.id || '' })
      return { run_id }
    },
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    finish(id) { const s = sessions.get(id); if (s) s.running = false },
    complete(id, text) {
      const s = sessions.get(id)
      if (s) {
        s.running = false
        s.messages.push({ role: 'assistant', content: text })
      }
    },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

const twoConfigs = [
  { id: 'cfg-primary', label: 'primary', harness: 'hermes-acp', model: 'vendor/model-a' },
  { id: 'cfg-fallback-1', label: 'fallback', harness: 'hermes-acp', model: 'vendor/model-b' },
]
const threeConfigs = [
  ...twoConfigs,
  { id: 'cfg-fallback-2', label: 'fallback-2', harness: 'hermes-acp', model: 'vendor/model-c' },
]
// Ordinary failures do not cool a config down at all; only quota exhaustion does (7 days).
const zeroCooldown = { autoFallback: true, modelCooldownMinutes: 0, quotaCooldownMinutes: 10080, modelConfigs: twoConfigs }

async function setup(t, { hasOutput = true, reportPromptPhase = false, agentPatch = zeroCooldown } = {}) {
  const { root, defer } = tempDir(t, 'ic-failover-')
  let now = Date.now()
  const clock = () => now
  const errorLog = join(root, 'errors.log')
  writeFileSync(errorLog, '') // keep the host's engine error log out: a quota hint there would turn a plain fault into a 7-day cooldown
  const runtime = makeFakeRuntime({ clock, hasOutput, reportPromptPhase })
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    firstResponseTimeoutMs: 500,
    hermesErrorLogPath: errorLog,
    clock,
    log: quiet,
  })
  defer(() => engine.dispose())
  const db = engine.db
  db.updateSettings({ maxConcurrentBuilds: 4 })
  for (const id of ['agent-reviewer', 'agent-builder', 'agent-chief']) db.saveAgent({ ...db.getAgent(id), ...agentPatch })
  const { project } = await engine.dispatchRpc('add-project', { name: 'failover-demo', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  const card = async title => (await engine.orchestrator.createTodo({ projectId: project.id, title, kind: 'research', spec: title })).todo
  const failLast = async (error = FAULT) => {
    const run = runtime.runs.at(-1)
    runtime.finish(run.sessionId)
    await engine.handleRuntimeEvent({ type: 'run.failed', data: { sessionId: run.sessionId, runId: run.run_id, error } })
  }
  const completeLast = async (text = 'done with sufficient detail for deliverable verification '.repeat(4)) => {
    const run = runtime.runs.at(-1)
    runtime.complete(run.sessionId, text)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run.sessionId, runId: run.run_id } })
  }
  const advance = ms => { now += ms; return now }
  return { runtime, engine, db, o: engine.orchestrator, card, failLast, completeLast, advance }
}

async function startReview(ctx) {
  const t = await ctx.card('review failover')
  ctx.db.updateTodo(t.id, { phase: 'review' })
  await ctx.o.runIndependentReview({ todoId: t.id, reviewerAgentId: 'agent-reviewer' })
  assert.equal(ctx.runtime.runs.length, 1)
  assert.equal(ctx.runtime.runs[0].configId, 'cfg-primary')
  return t
}

const events = t => (t.timeline || []).map(e => String(e.event))

test('failover: mergeTriedConfigIds keeps first-tried order, drops blanks and duplicates', () => {
  assert.deepEqual(mergeTriedConfigIds([], 'c1'), ['c1'])
  assert.deepEqual(mergeTriedConfigIds(['c1'], 'c2', 'c1'), ['c1', 'c2'])
  assert.deepEqual(mergeTriedConfigIds(undefined, '', '  ', null, 'c3'), ['c3'])
  assert.deepEqual(mergeTriedConfigIds('not-an-array', 'c1'), ['c1'])
})

test('failover: selectNextFallbackConfig honours excludeConfigIds when modelCooldownMinutes=0, null once exhausted', () => {
  const now = 1_700_000_000_000
  const mk = n => ({
    modelCooldownMinutes: 0,
    quotaCooldownMinutes: 10080,
    modelConfigs: normalizeModelConfigs(Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, harness: 'hermes-acp', model: `vendor/model-${i + 1}` }))),
  })
  // A 0 ms cooldown window: the records expire immediately and exclude nothing.
  const cds = [{ configId: 'c1', category: 'upstream_fault', failedAt: now }, { configId: 'c2', category: 'upstream_fault', failedAt: now }]
  const two = mk(2)
  assert.equal(selectNextFallbackConfig({ agent: two, failedConfigId: 'c1', cooldowns: cds, nowMs: now })?.config.id, 'c2')
  // Excluding only failedConfigId: once the fallback fails the chain is back on c1 (the ping-pong).
  assert.equal(selectNextFallbackConfig({ agent: two, failedConfigId: 'c2', cooldowns: cds, nowMs: now })?.config.id, 'c1')
  assert.equal(selectNextFallbackConfig({ agent: two, failedConfigId: 'c2', cooldowns: cds, nowMs: now, excludeConfigIds: ['c1', 'c2'] }), null)

  const three = mk(3)
  assert.equal(selectNextFallbackConfig({ agent: three, failedConfigId: 'c2', cooldowns: cds, nowMs: now, excludeConfigIds: ['c1'] })?.config.id, 'c3')
  assert.equal(selectNextFallbackConfig({ agent: three, failedConfigId: 'c3', cooldowns: cds, nowMs: now, excludeConfigIds: ['c1', 'c2', 'c3'] }), null)
  // Backward compatible default; non-arrays and blank ids are ignored.
  assert.equal(selectNextFallbackConfig({ agent: three, failedConfigId: 'c1', cooldowns: cds, nowMs: now, excludeConfigIds: null })?.config.id, 'c2')
  assert.equal(selectNextFallbackConfig({ agent: three, failedConfigId: 'c1', cooldowns: cds, nowMs: now, excludeConfigIds: ['', '  ', undefined] })?.config.id, 'c2')
  // modelCooldownMinutes > 0 is unchanged: c1 is still cooling and stays excluded.
  const cooled = { ...three, modelCooldownMinutes: 60 }
  assert.equal(selectNextFallbackConfig({ agent: cooled, failedConfigId: 'c2', cooldowns: cds, nowMs: now })?.config.id, 'c3')
})

test('failover: review run.failed (cooldown 0) restarts on the selected fallback, then fails once both were tried', async t => {
  const ctx = await setup(t)
  const todo = await startReview(ctx)
  await ctx.failLast()
  assert.equal(ctx.runtime.runs.length, 2)
  assert.equal(ctx.runtime.runs[1].configId, 'cfg-fallback-1', 'the retry must not go back to the config that just failed')
  const mid = ctx.db.getTodo(todo.id)
  assert.equal(mid.phase, 'reviewing')
  assert.equal(mid.reviewActiveConfigId, 'cfg-fallback-1')
  assert.ok(events(mid).some(e => e.includes('审查故障') && e.includes('重审')), `timeline records the switch: ${events(mid).join(' | ')}`)

  await ctx.failLast()
  assert.equal(ctx.runtime.runs.length, 2, 'no further retry once primary and fallback were each tried')
  const end = ctx.db.getTodo(todo.id)
  assert.equal(end.phase, 'failed')
  assert.match(end.lastError, /503/)
})

test('failover: review zero-output timeout (cooldown 0) restarts on the selected fallback, then fails', async t => {
  // Also verifies coexistence with #174 (prompt_started_at / run_phase='prompting').
  const ctx = await setup(t, { hasOutput: false, reportPromptPhase: true })
  const todo = await startReview(ctx)
  const wd1 = await ctx.engine.tickWatchdog(ctx.advance(600))
  assert.ok(wd1.healed.includes(todo.id))
  assert.equal(ctx.runtime.runs.length, 2)
  assert.equal(ctx.runtime.runs[1].configId, 'cfg-fallback-1', 'the retry must not go back to the config that just timed out')
  assert.equal(ctx.db.getTodo(todo.id).phase, 'reviewing')

  await ctx.engine.tickWatchdog(ctx.advance(600))
  assert.equal(ctx.runtime.runs.length, 2, 'no further retry once primary and fallback were each tried')
  const end = ctx.db.getTodo(todo.id)
  assert.equal(end.phase, 'failed')
  assert.match(end.lastError, /零首字超时/)
})

test('failover: build run.failed and zero-output timeout (cooldown 0) try each config once, then fail', async t => {
  const ctx = await setup(t)
  const todo = await ctx.card('build failover')
  await ctx.o.startBuild({ todoId: todo.id })
  assert.equal(ctx.runtime.runs[0].configId, 'cfg-primary')
  await ctx.failLast()
  assert.equal(ctx.runtime.runs[1]?.configId, 'cfg-fallback-1')
  await ctx.failLast()
  assert.equal(ctx.runtime.runs.length, 2, 'must not bounce back to cfg-primary')
  assert.equal(ctx.db.getTodo(todo.id).phase, 'failed')

  const ctx2 = await setup(t, { hasOutput: false })
  const todo2 = await ctx2.card('build zero output')
  await ctx2.o.startBuild({ todoId: todo2.id })
  await ctx2.engine.tickWatchdog(ctx2.advance(600))
  assert.equal(ctx2.runtime.runs[1]?.configId, 'cfg-fallback-1')
  await ctx2.engine.tickWatchdog(ctx2.advance(600))
  await ctx2.engine.tickWatchdog(ctx2.advance(600))
  assert.equal(ctx2.runtime.runs.length, 2, 'must not bounce back to cfg-primary')
  assert.equal(ctx2.db.getTodo(todo2.id).phase, 'failed')
})

test('failover: topic run.failed and zero-output timeout (cooldown 0) try each config once, then settle', async t => {
  const waitRuns = async (ctx, n) => {
    for (let i = 0; i < 100 && ctx.runtime.runs.length < n; i += 1) await new Promise(r => setTimeout(r, 5))
    assert.equal(ctx.runtime.runs.length, n)
  }
  const ctx = await setup(t)
  const topic = ctx.db.createTopic({ title: 'topic failover', projectId: '' })
  await ctx.o.sendTopicMessage({ topicId: topic.id, content: 'hello' })
  await waitRuns(ctx, 1)
  assert.equal(ctx.runtime.runs[0].configId, 'cfg-primary')
  await ctx.failLast()
  assert.equal(ctx.runtime.runs[1]?.configId, 'cfg-fallback-1')
  await ctx.failLast()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(ctx.runtime.runs.length, 2, 'must not bounce back to cfg-primary')
  assert.equal(ctx.db.getTopic(topic.id).running, false)

  const ctx2 = await setup(t, { hasOutput: false })
  const topic2 = ctx2.db.createTopic({ title: 'topic zero output', projectId: '' })
  await ctx2.o.sendTopicMessage({ topicId: topic2.id, content: 'hello' })
  await waitRuns(ctx2, 1)
  await ctx2.engine.tickWatchdog(ctx2.advance(600))
  assert.equal(ctx2.runtime.runs[1]?.configId, 'cfg-fallback-1')
  await ctx2.engine.tickWatchdog(ctx2.advance(600))
  await ctx2.engine.tickWatchdog(ctx2.advance(600))
  assert.equal(ctx2.runtime.runs.length, 2, 'must not bounce back to cfg-primary')
  assert.equal(ctx2.db.getTopic(topic2.id).running, false)
})

test('failover: 3-config review chain, topic executor, and resumed build try each config once (cooldown 0)', async t => {
  // 1) 3-config review chain: primary -> fallback-1 -> fallback-2 -> failed
  const ctx = await setup(t, { agentPatch: { ...zeroCooldown, modelConfigs: threeConfigs } })
  const todo = await startReview(ctx)
  await ctx.failLast()
  assert.equal(ctx.runtime.runs[1]?.configId, 'cfg-fallback-1')
  await ctx.failLast()
  assert.equal(ctx.runtime.runs[2]?.configId, 'cfg-fallback-2')
  await ctx.failLast()
  assert.equal(ctx.runtime.runs.length, 3, 'every config in a 3-config chain is tried once')
  assert.equal(ctx.db.getTodo(todo.id).phase, 'failed')

  // 2) Topic executor turn failover at cooldown 0
  const execCtx = await setup(t)
  execCtx.db.saveAgent({ id: 'agent-exec', name: 'Exec', role: 'general', systemPrompt: 'exec', ...zeroCooldown })
  const execTopic = execCtx.db.createTopic({ title: 'exec failover', projectId: '' })
  await execCtx.engine.dispatchRpc('set-topic-executor', { topicId: execTopic.id, agentId: 'agent-exec' })
  await execCtx.o.sendTopicMessage({ topicId: execTopic.id, content: 'run exec' })
  assert.equal(execCtx.runtime.runs[0]?.configId, 'cfg-primary')
  await execCtx.failLast()
  assert.equal(execCtx.runtime.runs[1]?.configId, 'cfg-fallback-1')
  await execCtx.failLast()
  assert.equal(execCtx.runtime.runs.length, 2, 'topic executor must not ping-pong at cooldown 0')
  assert.equal(execCtx.db.getTopic(execTopic.id).running, false)

  // 3) Resumed build (launchOrFallbackResume) failover at cooldown 0
  const resumeCtx = await setup(t)
  const buildTodo = await resumeCtx.card('resume failover')
  await resumeCtx.o.startBuild({ todoId: buildTodo.id })
  await resumeCtx.completeLast()
  assert.equal(resumeCtx.db.getTodo(buildTodo.id).phase, 'review')
  await resumeCtx.o.messageTodo({ todoId: buildTodo.id, note: 'follow up instruction' })
  assert.equal(resumeCtx.runtime.runs.length, 2)
  assert.equal(resumeCtx.runtime.runs[1]?.configId, 'cfg-primary')
  await resumeCtx.failLast()
  assert.equal(resumeCtx.runtime.runs[2]?.configId, 'cfg-fallback-1')
  await resumeCtx.failLast()
  assert.equal(resumeCtx.runtime.runs.length, 3, 'resumed build must not ping-pong back to cfg-primary')
  assert.equal(resumeCtx.db.getTodo(buildTodo.id).phase, 'failed')
})

test('failover: non-zero modelCooldownMinutes still skips cooled primary and finishes cleanly', async t => {
  const ctx = await setup(t, { agentPatch: { ...zeroCooldown, modelCooldownMinutes: 60 } })
  const todo = await startReview(ctx)
  await ctx.failLast()
  assert.equal(ctx.runtime.runs.length, 2)
  assert.equal(ctx.runtime.runs[1].configId, 'cfg-fallback-1')
  assert.equal(ctx.db.getTodo(todo.id).reviewActiveConfigId, 'cfg-fallback-1')
  await ctx.failLast()
  assert.equal(ctx.runtime.runs.length, 2)
  assert.equal(ctx.db.getTodo(todo.id).phase, 'failed')
})
