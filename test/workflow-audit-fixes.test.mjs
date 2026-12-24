// @tier integration @area merge todos engine
// Comprehensive regression suite for the 9 user-reported workflow issues & P0-P2 kernel fixes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { distillProvisionalTitle, isDefaultTopicTitle } from '../src/core/title-generator.mjs'
import { classifyModelFailure, DEFAULT_QUOTA_COOLDOWN_MINUTES } from '../src/core/failover.mjs'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'
import { formatTodoDigest, parseReviewVerdict } from '../src/core/prompts.mjs'
import { gitExec, readWorktreeState } from '../src/core/git-engine.mjs'
import { RUN_TEXT_MAX_CHARS, RUN_OUT_MAX_CHARS, aggregateRunLog } from '../src/shared/run-log.mjs'
import { MAX_CHAT_ENTRY_CHARS, todoCardStub } from '../src/core/diff-budget.mjs'
import { DEFAULT_TEST_GATE_TIMEOUT_SEC, RUN_TIMEOUT_MS } from '../src/shared/limits.mjs'
import { applyLiveSnapshot, applyStreamEvent, emptyLiveStream } from '../frontend/src/lib/chat-stream.js'
import { QUOTA_RESUMED_BY_LABEL, resumedByLabel } from '../frontend/src/lib/quota-pause.js'
import { summarizeAutomatedWake } from '../frontend/src/lib/workbench-ui.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import { createDeferredGate, createFileGate, waitUntil } from './helpers/deterministic.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

async function initTempGitRepo(rootDir) {
  const repoDir = join(rootDir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test User'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'app.mjs'), 'export const v = 1\n')
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'init'], { cwd: repoDir })
  return repoDir
}

function makeFakeRuntime({ clock = () => Date.now() } = {}) {
  const sessions = new Map()
  const runs = []
  let seq = 0
  const ensure = (id, agent = 'hermes') => {
    if (!sessions.has(id)) {
      sessions.set(id, {
        id,
        agent,
        is_running: false,
        last_activity_at: clock(),
        open_tools: 0,
        messages: [],
        live: { runId: '', running: false, startedAt: 0, text: '', textLength: 0, tools: [] },
      })
    }
    return sessions.get(id)
  }
  return {
    sessions,
    runs,
    ensure,
    createSession({ agent = 'hermes', title = '' } = {}) {
      seq += 1
      const id = `sess-wf-${seq}`
      const s = ensure(id, agent)
      s.title = title
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt, opts = {}) {
      const s = ensure(sessionId)
      s.is_running = true
      s.last_activity_at = clock()
      seq += 1
      const runId = `run-wf-${seq}`
      s.live = { runId, running: true, startedAt: clock(), text: '', textLength: 0, reasoning: '', reasoningLength: 0, tools: [] }
      runs.push({ sessionId, prompt: String(prompt), run_id: runId, configId: opts?.modelConfig?.id || '' })
      return { status: 'accepted', session_id: sessionId, run_id: runId }
    },
    isRunning: id => Boolean(sessions.get(id)?.is_running),
    async stop(id) {
      const s = sessions.get(id)
      if (s) {
        s.is_running = false
        s.live = { runId: '', running: false, startedAt: 0, text: '', textLength: 0, tools: [] }
      }
      return { ok: true, stopped: true }
    },
    setReply(id, text, reasoning = '') {
      const s = ensure(id)
      s.messages.push({ id: `m-${s.messages.length + 1}`, role: 'assistant', content: text, ...(reasoning ? { reasoning } : {}), timestamp: Math.floor(clock() / 1000) })
      s.is_running = false
      s.live = { runId: '', running: false, startedAt: 0, text: '', textLength: 0, tools: [] }
    },
    messages(id, { limit = 50, tail = false } = {}) {
      const all = sessions.get(id)?.messages || []
      const slice = tail ? all.slice(-limit) : all.slice(0, limit)
      return { messages: slice, total: all.length, limit, offset: 0, hasMore: slice.length < all.length }
    },
    listSessions: () => [...sessions.values()],
  }
}

test('#1 auto-title: distillProvisionalTitle + first user message auto-naming + rename_topic force protection', async () => {
  assert.equal(isDefaultTopicTitle('新话题'), true)
  assert.equal(isDefaultTopicTitle('新话题 77'), true)
  assert.equal(isDefaultTopicTitle('修复测试门禁超时'), false)

  assert.equal(distillProvisionalTitle('请帮我排查 https://example.com/a ```js\nfoo()\n``` 登录态超时问题'), '排查 登录态超时问题')
  assert.equal(distillProvisionalTitle('@大总管 能不能优化一下北辰台任务中心的性能？'), '优化一下北辰台任务中心的性能')
  assert.ok(distillProvisionalTitle('这是一段非常非常非常非常非常长的话题描述需要被自动截断').length <= 18)

  const root = makeTempRoot('ic-wf-title-')
  const events = []
  const runtime = makeFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: root,
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: quiet,
  })
  try {
    const { topic } = await engine.dispatchRpc('create-topic', { title: '新话题 77' })
    assert.equal(topic.isUserNamed, false)

    // Automated wake must NOT rename the topic.
    await engine.orchestrator.sendTopicMessage({ topicId: topic.id, content: '[infinite-code 自动唤醒] 忽略我', meta: { automatedWake: true } })
    assert.equal(engine.db.getTopic(topic.id).title, '新话题 77')
    await engine.orchestrator.stopTopicRun(topic.id)

    // First real user message auto-names the topic and keeps isUserNamed=false.
    await engine.orchestrator.sendTopicMessage({ topicId: topic.id, content: '请帮我排查测试门禁超时与审查模型显示问题' })
    const named = engine.db.getTopic(topic.id)
    assert.notEqual(named.title, '新话题 77')
    assert.ok(named.title.includes('排查测试门禁超时'))
    assert.equal(named.isUserNamed, false)
    assert.ok(events.some(e => e.type === 'core.topic.updated' && e.payload.topicId === topic.id))

    // Chief rename_topic succeeds while isUserNamed=false.
    const r1 = await engine.tools.get('rename_topic').execute({ topic_id: topic.id, title: '门禁与审查排查' })
    assert.equal(r1.ok, true)
    assert.equal(engine.db.getTopic(topic.id).title, '门禁与审查排查')
    assert.equal(engine.db.getTopic(topic.id).isUserNamed, false)

    // User manual rename locks isUserNamed=true.
    await engine.dispatchRpc('update-topic', { id: topic.id, title: '我手定的名字' })
    assert.equal(engine.db.getTopic(topic.id).isUserNamed, true)

    // Chief rename_topic without force is refused.
    const r2 = await engine.tools.get('rename_topic').execute({ topic_id: topic.id, title: '覆盖尝试' })
    assert.equal(r2.ok, false)
    assert.equal(engine.db.getTopic(topic.id).title, '我手定的名字')

    // With force=true it succeeds.
    const r3 = await engine.tools.get('rename_topic').execute({ topic_id: topic.id, title: '用户确认改名', force: true })
    assert.equal(r3.ok, true)
    assert.equal(engine.db.getTopic(topic.id).title, '用户确认改名')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#2 watchdog precision + stall.cleared + is_running=false detection + ACP cancel grace escape', async () => {
  let now = 1_700_000_000_000
  const root = makeTempRoot('ic-wf-wd-')
  const repoDir = await initTempGitRepo(root)
  const events = []
  const runtime = makeFakeRuntime({ clock: () => now })
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: repoDir,
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => events.push({ type, payload }),
    clock: () => now,
    log: quiet,
  })
  try {
    engine.db.updateSettings({ buildStallWatchdog: true, buildStallWarnMs: 60_000, buildStallHealMs: 180_000, buildStallCooldownMs: 60_000 })
    const builder = engine.db.saveAgent({ id: 'ag-wd2', name: 'WD2', role: 'builder', harness: 'hermes-acp' })
    const { project } = await engine.dispatchRpc('add-project', { name: 'p-wd2', repoPath: repoDir, ownerAgentId: builder.id })
    const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: '工具活跃看门狗', kind: 'code', agentId: builder.id })
    const started = await engine.orchestrator.startBuild({ todoId: todo.id })

    // Open tool doubles soft warn threshold (60s -> 120s) and tracks active tool name.
    const sess = runtime.getSession(started.sessionId)
    sess.open_tools = 1
    await engine.handleRuntimeEvent({ type: 'chat.tool.started', data: { session_id: started.sessionId, name: 'pytest' } })
    now += 70_000
    const w1 = await engine.tickWatchdog(now)
    assert.equal(w1.warned.length, 0, 'open tool doubles soft warn threshold so 70s does not warn')
    assert.deepEqual((await engine.orchestrator.getTodoDetail({ todoId: todo.id })).todo.stall.activeTools, ['pytest'])

    now += 60_000 // total 130s > 120s
    const w2 = await engine.tickWatchdog(now)
    assert.deepEqual(w2.warned, [todo.id])
    assert.ok(engine.db.getTodo(todo.id).timeline.some(e => e.event.includes('pytest')))

    // New activity clears stall.suspicious and emits core.todo.stall.cleared.
    sess.open_tools = 0
    await engine.handleRuntimeEvent({ type: 'chat.tool.completed', data: { session_id: started.sessionId, name: 'pytest' } })
    assert.ok(events.some(e => e.type === 'core.todo.stall.cleared' && e.payload.todoId === todo.id))

    // Dead runtime session (is_running=false) starts unknownSince and recovers after STALL_UNKNOWN_HEAL_MS (3 min).
    sess.is_running = false
    await engine.tickWatchdog(now)
    now += 185_000
    const w3 = await engine.tickWatchdog(now)
    assert.deepEqual(w3.healed, [todo.id], 'is_running=false session heals cleanly instead of hanging')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }

  // ACP adapter cancel grace unblocks wedged session/prompt when agent ignores session/cancel.
  const shutdown = []
  const fakeManifest = {
    id: 'fake-acp',
    name: 'Fake ACP',
    launch: { command: 'fake', args: [] },
    _meta: { 'infinite-code': { protocol: 'acp', engine: 'fake', mcp: { transport: 'http', verifyListed: false }, permission: 'allow' } },
  }
  const promptArrived = createDeferredGate()
  const adapter = createAcpAdapter({
    manifest: fakeManifest,
    log: quiet,
    clientFactory: () => ({
      running: true,
      pid: 1234,
      async start() {},
      async initialize() { return { agentInfo: { name: 'fake', version: '1.0' }, agentCapabilities: {} } },
      request(method) {
        if (method === 'session/new') return Promise.resolve({ sessionId: 'acp-1' })
        if (method === 'session/prompt') {
          promptArrived.enter()
          return new Promise(() => {}) // hangs forever ignoring cancel
        }
        return Promise.resolve({})
      },
      notify(method, params) { shutdown.push([method, params.sessionId]) },
      async dispose() { shutdown.push(['dispose']) },
    }),
  })
  await adapter.createSession({ sessionId: 'k-1', cwd: tmpdir(), mcpServers: [] })
  const promptPromise = adapter.prompt('k-1', 'hello')
  await promptArrived.waitEntered(1, { label: 'session/prompt sent' })
  await adapter.cancel('k-1', { graceMs: 60 })
  await assert.rejects(() => promptPromise, /ACP cancel grace expired/)
  assert.deepEqual(shutdown, [['session/cancel', 'acp-1']], 'first grace only releases the prompt')
  await waitUntil(() => shutdown.some(([m]) => m === 'dispose'), { timeoutMs: 5000, label: 'wedged adapter disposed after second grace' })
  assert.deepEqual(shutdown, [['session/cancel', 'acp-1'], ['session/cancel', 'acp-1'], ['dispose']],
    'a second silent grace with no other runs retries cancel before recycling the wedged process')
  await adapter.dispose()
})

test('#4 + #6 + #7 + #8: budgets, quota classifier, self-healing, reviewModelState, reasoning stream/snapshot', async () => {
  assert.equal(RUN_TEXT_MAX_CHARS, 2000)
  assert.equal(RUN_OUT_MAX_CHARS, 240)
  assert.equal(MAX_CHAT_ENTRY_CHARS, 12000)
  assert.equal(DEFAULT_QUOTA_COOLDOWN_MINUTES, 360)
  assert.equal(DEFAULT_TEST_GATE_TIMEOUT_SEC, 300)
  assert.equal(RUN_TIMEOUT_MS, 120000)

  // #6: bare quota/billing words do NOT falsely trigger quota_spent; RPM/TPM maps to rate_limited.
  assert.equal(classifyModelFailure('failed to inspect quota config file').switchable, false)
  assert.equal(classifyModelFailure('balance check script exited 1').switchable, false)
  assert.equal(classifyModelFailure('HTTP 429: requests per minute usage limit exceeded, retry-after 30s').category, 'rate_limited')
  assert.equal(classifyModelFailure('Provider said: HTTP 429: Upstream MONTHLY_REQUEST_COUNT reached').category, 'quota_spent')
  assert.equal(classifyHarnessFailure({ message: 'HTTP 429: usage limit per minute exceeded, retry-after 10s' }).code, 'provider_rate_limited')
  // #6: turnTail prose mentioning 使用限额 without provider error marker must NOT trigger R13!
  const proseErr = classifyHarnessFailure({
    message: 'Internal error',
    code: -32603,
    data: { details: 'admitted_turn_failed' },
    turnTail: '我已经修复了代码里的使用限额和 quota 校验逻辑，正在收尾。',
  })
  assert.notEqual(proseErr.code, 'provider_quota_exceeded')
  // Real provider error in turnTail still triggers R13 (#91 contract preserved).
  const realTailErr = classifyHarnessFailure({
    message: 'Internal error',
    code: -32603,
    data: { details: 'admitted_turn_failed' },
    turnTail: 'Provider said: HTTP 429: 已达到 Token Plan 用量上限 (2056)',
  })
  assert.equal(realTailErr.code, 'provider_quota_exceeded')

  // #8: chat-stream.js reasoning.delta + replay dedupe + status retry reset + empty status ref stability.
  let st = applyStreamEvent(emptyLiveStream(), { event: 'run.started', run_id: 'r1' }, 100).state
  st = applyStreamEvent(st, { event: 'reasoning.delta', run_id: 'r1', offset: 0, text: '先检查代码' }, 110).state
  st = applyStreamEvent(st, { event: 'reasoning.delta', run_id: 'r1', offset: 0, text: '先检查代码' }, 120).state
  assert.equal(st.reasoning, '先检查代码', 'duplicate offset reasoning delta is dropped')
  st = applyStreamEvent(st, { event: 'reasoning.delta', run_id: 'r1', offset: 3, text: '代码再跑测试' }, 130).state
  assert.equal(st.reasoning, '先检查代码再跑测试', 'partial overlap offset reasoning delta appends tail only')
  const sameRef = applyStreamEvent(st, { event: 'status.update', run_id: 'r1' }, 135).state
  assert.equal(sameRef, st, 'empty status.update keeps reference identity')
  const retried = applyStreamEvent(st, { event: 'status.update', run_id: 'r1', kind: 'retry', text: 'retrying' }, 140).state
  assert.equal(retried.reasoning, '', 'retry status resets reasoning buffer')
  const snapFolded = applyLiveSnapshot(emptyLiveStream(), { runId: 'r2', running: true, startedAt: 200, text: 'hi', reasoning: 'think', tools: [] }, 210)
  assert.equal(snapFolded.reasoning, 'think')

  // #8: session-runtime reasoning snapshot + DB persistence + tail=1 messages query.
  const rtDir = makeTempRoot('ic-wf-rt-')
  try {
    const emitter = new EventEmitter()
    const promptGate = createDeferredGate()
    const fakeAdapter = {
      id: 'fake-acp',
      onUpdate: fn => { emitter.on('u', fn); return () => emitter.off('u', fn) },
      async createSession({ sessionId }) { return { sessionId, models: [], currentModelId: '' } },
      async prompt() { await promptGate.enter(); return { stopReason: 'end_turn', usage: null } },
      async cancel() { promptGate.release() },
    }
    const rt = createSessionRuntime({ dataDir: rtDir, adapter: fakeAdapter, log: quiet })
    const s = rt.createSession({ title: 'reasoning-test' })
    const r = rt.run(s.id, 'hi')
    await promptGate.waitEntered(1, { label: 'reasoning prompt entered' })
    emitter.emit('u', { sessionId: s.id, type: 'reasoning.delta', text: '步骤一：分析' })
    emitter.emit('u', { sessionId: s.id, type: 'text.delta', text: '结论如下' })
    const live = rt.liveSnapshot(s.id)
    assert.equal(live.running, true)
    assert.equal(live.reasoning, '步骤一：分析')
    assert.equal(live.reasoningLength, 6)
    promptGate.release()
    await waitUntil(() => !rt.liveSnapshot(s.id).running && rt.messages(s.id, { limit: 1, tail: true }).messages.length === 1, {
      timeoutMs: 5000, label: 'assistant reply persisted',
    })
    const page = rt.messages(s.id, { limit: 1, tail: true })
    assert.equal(page.messages.length, 1)
    assert.equal(page.messages[0].role, 'assistant')
    assert.equal(page.messages[0].reasoning, '步骤一：分析')
    assert.equal(page.messages[0].content, '结论如下')
    assert.equal(r.run_id.startsWith('run-'), true)
    rt.close()
  } finally {
    rmSync(rtDir, { recursive: true, force: true })
  }

  // #6 self-healing + MCP release_agent_cooldown + #7 reviewModelState + #4 get-todo-conversation RPC
  const root = makeTempRoot('ic-wf-q7-')
  const repoDir = await initTempGitRepo(root)
  const runtime = makeFakeRuntime()
  const events = []
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: repoDir,
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: quiet,
  })
  try {
    const builder = engine.db.saveAgent({
      id: 'ag-b',
      name: '主程',
      role: 'builder',
      harness: 'hermes-acp',
      modelConfigs: [{ id: 'cfg-b1', label: 'B1', harness: 'hermes-acp', model: 'builder-model' }],
    })
    const reviewer = engine.db.saveAgent({
      id: 'ag-r',
      name: '独立审查官',
      role: 'reviewer',
      harness: 'codex-acp',
      modelConfigs: [{ id: 'cfg-r1', label: 'R1', harness: 'codex-acp', model: 'reviewer-model' }],
    })
    const { project } = await engine.dispatchRpc('add-project', { name: 'p-q7', repoPath: repoDir, ownerAgentId: builder.id, reviewerAgentId: reviewer.id })
    const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: '审查模型显示测试', kind: 'code' })

    // Cooldown builder -> paused -> MCP release_agent_cooldown unpauses and drains queue.
    engine.db.recordConfigCooldown({ agentId: builder.id, configId: 'cfg-b1', category: 'quota_spent', reason: '余额不足' })
    const pausedStart = await engine.orchestrator.startBuild({ todoId: todo.id })
    assert.equal(pausedStart.quotaPaused, true)
    const released = await engine.tools.get('release_agent_cooldown').execute({ agent: builder.id })
    assert.equal(released.ok, true)
    assert.equal(released.data.started, 1, 'MCP release_agent_cooldown unpauses and dispatches queued card')
    assert.equal(engine.db.getTodo(todo.id).phase, 'building')

    // Re-add cooldown and finish build -> releaseCooldownOnSuccess clears it automatically!
    const buildRun = runtime.runs.at(-1)
    engine.db.recordConfigCooldown({ agentId: builder.id, configId: 'cfg-b1', category: 'quota_spent', reason: '误报冷却' })
    writeFileSync(join(engine.db.getTodo(todo.id).worktreePath, 'app.mjs'), 'export const v = 2\n')
    runtime.setReply(buildRun.sessionId, '构建完成，已修改 app.mjs')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: buildRun.sessionId, runId: buildRun.run_id } })
    assert.equal(engine.db.listCooldownsForAgent(builder.id).length, 0, 'successful build self-heals cooldown')

    // Option A: build completes -> parks cleanly in review; Chief explicitly invokes runIndependentReview.
    assert.equal(engine.db.getTodo(todo.id).phase, 'review')
    await engine.orchestrator.runIndependentReview({ todoId: todo.id, caller: 'chief' })
    const revTodo = engine.db.getTodo(todo.id)
    assert.equal(revTodo.phase, 'reviewing')
    assert.equal(revTodo.reviewActiveConfigId, 'cfg-r1')
    await engine.handleRuntimeEvent({
      type: 'chat.model.applied',
      data: { session_id: revTodo.reviewSessionId, model_state: { actualModelId: 'reviewer-model-v2', applied: true } },
    })
    const afterModel = engine.db.getTodo(todo.id)
    assert.equal(afterModel.reviewModelState.actualModelId, 'reviewer-model-v2')
    assert.notEqual(afterModel.modelState?.actualModelId, 'reviewer-model-v2')
    const stub = todoCardStub(afterModel)
    assert.equal(stub.reviewModelState.actualModelId, 'reviewer-model-v2')

    // #4 get-todo-conversation RPC returns full untruncated messages.
    const conv = await engine.dispatchRpc('get-todo-conversation', { todoId: todo.id, limit: 50 })
    assert.equal(conv.totalMessages, 1)
    assert.equal(conv.messages[0].content, '构建完成，已修改 app.mjs')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#9 + P0-P2: per-project gate timeout, cancellable gate + isCurrentBuild, ephemeral caches, review_stale preservation, INCONCLUSIVE nudge, reviewing restart resume, merge worktree auto-cleanup', async () => {
  assert.equal(parseReviewVerdict('看起来还不错但忘了写裁决行').verdict, 'INCONCLUSIVE')

  const root = makeTempRoot('ic-wf-p0-')
  const repoDir = await initTempGitRepo(root)
  const runtime = makeFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: repoDir,
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
  })
  try {
    // Settings & per-project test timeout config.
    assert.equal(engine.db.getSettings().testGateTimeoutSec, 300)
    await engine.dispatchRpc('save-settings', { testGateTimeoutSec: 450 })
    assert.equal(engine.db.getSettings().testGateTimeoutSec, 450)

    const builder = engine.db.saveAgent({ id: 'ag-p0-b', name: '主程', role: 'builder', harness: 'hermes-acp' })
    const reviewer = engine.db.saveAgent({ id: 'ag-p0-r', name: '审查官', role: 'reviewer', harness: 'codex-acp' })
    const gateHold = createFileGate(root, 'cancel-gate')
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'p-p0',
      repoPath: repoDir,
      ownerAgentId: builder.id,
      reviewerAgentId: reviewer.id,
      testCommand: gateHold.nodeWaitCommand({ maxMs: 30_000 }),
      testTimeoutSec: 600,
    })
    assert.equal(project.testTimeoutSec, 600)
    const mcpProjRes = await engine.tools.get('configure_project').execute({ project_id: project.id, test_timeout_sec: 480 })
    assert.equal(mcpProjRes.ok, true)
    assert.equal(engine.db.getProject(project.id).testTimeoutSec, 480)

    // 1. Cancellable test gate + isCurrentBuild guard!
    const { todo: cancelCard } = await engine.orchestrator.createTodo({ projectId: project.id, title: '可取消门禁', kind: 'code' })
    const start1 = await engine.orchestrator.startBuild({ todoId: cancelCard.id })
    writeFileSync(join(start1.todo.worktreePath, 'app.mjs'), 'export const v = 99\n')
    runtime.setReply(start1.sessionId, 'done')
    const settlePromise = engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: start1.sessionId, runId: start1.runId } })
    await gateHold.waitReady({ label: 'cancellable test gate started' })
    const t0 = Date.now()
    await engine.orchestrator.cancelBuild({ todoId: cancelCard.id })
    await settlePromise
    assert.ok(Date.now() - t0 < 4000, 'cancelBuild aborts running test gate promptly')
    assert.equal(engine.db.getTodo(cancelCard.id).phase, 'todo', 'settleBuildRun must not overwrite cancelled card with failed')

    // 2. askUser normalizes recommended option & closing its card clears brief.waitingOnYou (#346: the only way to clear it).
    const { topic } = await engine.dispatchRpc('create-topic', { title: '拍板话题' })
    engine.db.updateTopic(topic.id, { brief: { goal: 'g', waitingOnYou: '请选择', waitingTitle: '拍板' } })
    const { card: topicCard } = await engine.orchestrator.askUser({ topicId: topic.id, title: '选方案', options: [{ id: 'a', label: 'A', recommended: true }, { id: 'b', label: 'B' }] })
    assert.equal(engine.db.getTopic(topic.id).waiting.options[0].recommended, true)
    await assert.rejects(engine.dispatchRpc('clear-topic-waiting', { topicId: topic.id }), { code: 'RPC_NOT_FOUND' })
    await engine.dispatchRpc('decline-card', { cardId: topicCard.id, offerId: topicCard.offerId })
    assert.equal(engine.db.getTopic(topic.id).waiting, null)
    assert.equal(engine.db.getTopic(topic.id).brief.waitingOnYou, '')

    // 3. Switch project testCommand to fast passing command for review/merge/stale/inconclusive tests.
    engine.db.updateProject(project.id, { testCommand: 'node -e "process.exit(0)"' })
    const { todo: revCard } = await engine.orchestrator.createTodo({ projectId: project.id, title: '审查与合入测试', kind: 'code' })
    const start2 = await engine.orchestrator.startBuild({ todoId: revCard.id })
    const wt = start2.todo.worktreePath
    writeFileSync(join(wt, 'app.mjs'), 'export const v = 42\n')
    runtime.setReply(start2.sessionId, 'implemented v=42')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: start2.sessionId, runId: start2.runId } })
    assert.equal(engine.db.getTodo(revCard.id).phase, 'review')
    await engine.orchestrator.runIndependentReview({ todoId: revCard.id, caller: 'chief' })
    assert.equal(engine.db.getTodo(revCard.id).phase, 'reviewing')

    // Ephemeral caches (__pycache__ / .pytest_cache) must NOT pollute readWorktreeState.
    mkdirSync(join(wt, '__pycache__'), { recursive: true })
    writeFileSync(join(wt, '__pycache__', 'x.pyc'), 'bin')
    assert.equal((await readWorktreeState(wt, 'main', { repoPath: repoDir })).clean, true)

    // INCONCLUSIVE review triggers one automatic nudge, then APPROVED on reply!
    const revRun1 = runtime.runs.at(-1)
    runtime.setReply(revRun1.sessionId, '代码结构清晰，没有问题，但忘了写裁决行。')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revRun1.sessionId, runId: revRun1.run_id } })
    assert.equal(engine.db.getTodo(revCard.id).phase, 'reviewing', 'first INCONCLUSIVE nudges in-session instead of failing')
    assert.equal(engine.db.getTodo(revCard.id).reworkCount, 0)

    const nudgeRun = runtime.runs.at(-1)
    assert.match(nudgeRun.prompt, /VERDICT: APPROVED/)
    runtime.setReply(nudgeRun.sessionId, '确认无误。\nVERDICT: APPROVED')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: nudgeRun.sessionId, runId: nudgeRun.run_id } })
    assert.equal(engine.db.getTodo(revCard.id).phase, 'review')
    assert.equal(engine.db.getTodo(revCard.id).review.verdict, 'APPROVED')

    // mergeBuild auto-cleans worktree & branch while keeping mergeCommitSha & diffs!
    // #120: a pre-upgrade question must not follow a reviewed card through merge.
    engine.db.db.prepare('UPDATE todos SET question_json = ? WHERE id = ?').run(JSON.stringify({ answeredAt: 0 }), revCard.id)
    const merged = await engine.orchestrator.mergeBuild({ todoId: revCard.id })
    assert.equal(merged.todo.phase, 'done')
    assert.equal(merged.todo.question, null)
    assert.equal(engine.db.db.prepare('SELECT question_json FROM todos WHERE id = ?').get(revCard.id).question_json, null)
    const snapshot = await engine.dispatchRpc('get-state', {})
    assert.equal(snapshot.todos.find(card => card.id === revCard.id).hasQuestion, false)
    assert.equal(merged.ok, true)
    assert.equal(merged.merge.worktreeRemoved, true)
    assert.equal(merged.merge.branchDeleted, true)
    assert.equal(existsSync(wt), false, 'merged worktree removed from disk')
    assert.equal(merged.todo.worktreePath, '')
    assert.ok(merged.todo.mergeCommitSha)
    assert.ok(merged.todo.branchName)
    assert.ok(merged.todo.diffs.length > 0)

    // 4. Genuine dirty file during review preserves verdict & summary + dirtyFiles on review_stale.
    const { todo: staleCard } = await engine.orchestrator.createTodo({ projectId: project.id, title: '脏工作树审查', kind: 'code' })
    const start3 = await engine.orchestrator.startBuild({ todoId: staleCard.id })
    writeFileSync(join(start3.todo.worktreePath, 'app.mjs'), 'export const v = 50\n')
    runtime.setReply(start3.sessionId, 'v=50')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: start3.sessionId, runId: start3.runId } })
    await engine.orchestrator.runIndependentReview({ todoId: staleCard.id, caller: 'chief' })
    const revRunStale = runtime.runs.at(-1)
    writeFileSync(join(start3.todo.worktreePath, 'stray.txt'), 'dirty')
    runtime.setReply(revRunStale.sessionId, '全部通过！\nVERDICT: APPROVED')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revRunStale.sessionId, runId: revRunStale.run_id } })
    const afterStale = engine.db.getTodo(staleCard.id)
    assert.equal(afterStale.phase, 'failed')
    assert.equal(afterStale.review.stale, true)
    assert.equal(afterStale.review.verdict, 'APPROVED', 'review_stale preserves original verdict instead of wiping it')
    assert.ok(afterStale.review.summary.includes('全部通过'))
    assert.deepEqual(afterStale.review.dirtyFiles, ['stray.txt'])

    // 5. tickRestartResume resumes a reviewing-interrupted card via runIndependentReview, NOT startBuild!
    const { todo: resumeRev } = await engine.orchestrator.createTodo({ projectId: project.id, title: '重启续审测试', kind: 'code' })
    const start4 = await engine.orchestrator.startBuild({ todoId: resumeRev.id })
    writeFileSync(join(start4.todo.worktreePath, 'app.mjs'), 'export const v = 60\n')
    runtime.setReply(start4.sessionId, 'v=60')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: start4.sessionId, runId: start4.runId } })
    await engine.orchestrator.runIndependentReview({ todoId: resumeRev.id, caller: 'chief' })
    assert.equal(engine.db.getTodo(resumeRev.id).phase, 'reviewing')
    engine.dispose()

    // Reopen fresh engine to simulate kernel restart while card was in `reviewing`.
    let bootNow = Date.now()
    const runtime2 = makeFakeRuntime({ clock: () => bootNow })
    const engine2 = createCoreEngine({
      dataDir: join(root, 'data'),
      workspaceDir: repoDir,
      runtime: runtime2,
      adapters: new Map(),
      defaultHarness: 'hermes-acp',
      clock: () => bootNow,
      log: quiet,
    })
    try {
      assert.equal(engine2.db.getTodo(resumeRev.id).phase, 'failed')
      bootNow += 120_000
      const autoRes = await engine2.orchestrator.tickAutonomy(bootNow)
      assert.equal(autoRes.restartResume.resumed, 1)
      assert.equal(engine2.db.getTodo(resumeRev.id).phase, 'reviewing', 'interrupted reviewing card resumes as runIndependentReview, not startBuild')
      assert.equal(engine2.db.getTodo(resumeRev.id).lastError, '', 'runIndependentReview clears stale lastError when resuming from failed')
    } finally {
      engine2.dispose()
    }
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('review-fix regressions: stale review stub/digest, run-log review src, chat-stream status clear, INCONCLUSIVE Turn-1 preservation + nudge throw, reviewer quota pause, DB is_user_named backfill', async () => {
  // 1. todoCardStub & formatTodoDigest surface stale review honestly; aggregateRunLog preserves src on message rows.
  const staleStub = todoCardStub({
    id: 'td-stale',
    number: 88,
    title: '过期审查卡',
    phase: 'failed',
    kind: 'code',
    review: { verdict: 'APPROVED', stale: true, staleReason: 'HEAD moved after review', summary: 'looks good', reviewedAt: 1000, headSha: 'deadbeef' },
  })
  assert.equal(staleStub.review.stale, true)
  assert.equal(staleStub.review.staleReason, 'HEAD moved after review')
  assert.match(formatTodoDigest({ number: 88, title: '过期审查卡', phase: 'failed', kind: 'code', review: staleStub.review }), /APPROVED（已失效）/)

  const agg = aggregateRunLog([
    { role: 'assistant', src: 'review', content: '独立审查结论：VERDICT: APPROVED', ts: 1000 },
  ])
  assert.equal(agg.rows[0].kind, 'message')
  assert.equal(agg.rows[0].src, 'review')

  // 2. chat-stream clears transient status.update when reasoning.delta or text.delta arrives.
  let st = applyStreamEvent(emptyLiveStream(), { event: 'run.started', run_id: 'r-st' }, 100).state
  st = applyStreamEvent(st, { event: 'status.update', run_id: 'r-st', text: 'stream-json：新进程' }, 110).state
  assert.equal(st.status, 'stream-json：新进程')
  st = applyStreamEvent(st, { event: 'reasoning.delta', run_id: 'r-st', text: '正在排查' }, 120).state
  assert.equal(st.status, '', 'reasoning.delta clears transient status banner')
  st = applyStreamEvent(st, { event: 'status.update', run_id: 'r-st', text: 'permission allowed' }, 130).state
  assert.equal(st.status, 'permission allowed')
  st = applyStreamEvent(st, { event: 'text.delta', run_id: 'r-st', text: '已定位原因' }, 140).state
  assert.equal(st.status, '', 'text.delta clears transient status banner')

  // 3. Quota pause labels & review_inconclusive wake reminder label.
  assert.equal(QUOTA_RESUMED_BY_LABEL.success, '运行成功自动解除')
  assert.equal(resumedByLabel('chief'), '大总管手动解除')
  const wake = summarizeAutomatedWake({
    role: 'user',
    meta: { automatedWake: true, trigger: 'review_inconclusive' },
    content: '[infinite-code 自动唤醒 | review_inconclusive]\n任务 #12 (td-12): 测试',
  })
  assert.equal(wake.text, '自动提醒 · #12 审查待明确裁决')
  assert.equal(wake.tone, 'warn')

  // 4. DB migration backfill sets is_user_named=1 for legacy custom titles and 0 for default titles.
  const migRoot = makeTempRoot('ic-wf-mig-')
  try {
    const dataDir = join(migRoot, 'data')
    const rt1 = makeFakeRuntime()
    const e1 = createCoreEngine({ dataDir, workspaceDir: migRoot, runtime: rt1, adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet })
    const tDefault = e1.db.createTopic({ title: '新话题 99' })
    const tCustom = e1.db.createTopic({ title: '既有用户自定义专题' })
    const tCustomPrefix = e1.db.createTopic({ title: '新话题 2026规划' })
    e1.dispose()

    const rawDb = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
    rawDb.exec('ALTER TABLE topics DROP COLUMN is_user_named')
    rawDb.close()

    const e2 = createCoreEngine({ dataDir, workspaceDir: migRoot, runtime: makeFakeRuntime(), adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet })
    try {
      assert.equal(e2.db.getTopic(tDefault.id).isUserNamed, false, 'legacy default title stays auto-nameable')
      assert.equal(e2.db.getTopic(tCustom.id).isUserNamed, true, 'legacy custom title is backfilled as is_user_named=1')
      assert.equal(e2.db.getTopic(tCustomPrefix.id).isUserNamed, true, 'legacy title with non-digit suffix after 新话题 N is treated as user-named')
      const refused = await e2.tools.get('rename_topic').execute({ topic_id: tCustom.id, title: '误覆盖' })
      assert.equal(refused.ok, false)
    } finally {
      e2.dispose()
    }
  } finally {
    rmSync(migRoot, { recursive: true, force: true })
  }

  // 5. INCONCLUSIVE Turn-1 findings preserved when Turn-2 nudge replies tersely; nudge runtime.run() throw degrades cleanly;
  //    import_github_project schema exposes test_timeout_sec; reviewing restart resume respects reviewer quota pause.
  const root = makeTempRoot('ic-wf-revfix-')
  const repoDir = await initTempGitRepo(root)
  const runtime = makeFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: repoDir,
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
  })
  try {
    assert.ok(engine.tools.get('import_github_project').inputSchema.properties.test_timeout_sec, 'import_github_project exposes test_timeout_sec')

    const builder = engine.db.saveAgent({
      id: 'ag-rf-b',
      name: '主程',
      role: 'builder',
      harness: 'hermes-acp',
      modelConfigs: [{ id: 'cfg-rf-b', label: 'B', harness: 'hermes-acp', model: 'b-mod' }],
    })
    const reviewer = engine.db.saveAgent({
      id: 'ag-rf-r',
      name: '审查官',
      role: 'reviewer',
      harness: 'codex-acp',
      modelConfigs: [{ id: 'cfg-rf-r', label: 'R', harness: 'codex-acp', model: 'r-mod' }],
    })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'p-rf',
      repoPath: repoDir,
      ownerAgentId: builder.id,
      reviewerAgentId: reviewer.id,
      testCommand: 'node -e "process.exit(0)"',
    })

    // 5a: Turn-1 substantive findings preserved when Turn-2 nudge replies with terse verdict only.
    const { todo: cardA } = await engine.orchestrator.createTodo({ projectId: project.id, title: '保留首轮审查发现', kind: 'code' })
    const startA = await engine.orchestrator.startBuild({ todoId: cardA.id })
    writeFileSync(join(startA.todo.worktreePath, 'app.mjs'), 'export const v = 101\n')
    runtime.setReply(startA.sessionId, 'done 101')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: startA.sessionId, runId: startA.runId } })
    await engine.orchestrator.runIndependentReview({ todoId: cardA.id, caller: 'chief' })
    const revA1 = runtime.runs.at(-1)
    runtime.setReply(revA1.sessionId, '发现 2 个 P1 缺陷：1. 缺少边界校验导致空指针；2. 竞态清理未判重。请务必修复后再合并。')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revA1.sessionId, runId: revA1.run_id } })
    assert.equal(engine.db.getTodo(cardA.id).phase, 'reviewing')
    const revA2 = runtime.runs.at(-1)
    runtime.setReply(revA2.sessionId, 'VERDICT: CHANGES_REQUESTED')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revA2.sessionId, runId: revA2.run_id } })
    const savedA = engine.db.getTodo(cardA.id)
    assert.equal(savedA.review.verdict, 'CHANGES_REQUESTED')
    assert.ok(savedA.review.summary.includes('发现 2 个 P1 缺陷'), 'Turn-1 findings are preserved alongside terse Turn-2 verdict')
    await engine.orchestrator.cancelBuild({ todoId: cardA.id })

    // 5b: If runtime.run throws during INCONCLUSIVE auto-nudge, card settles cleanly to review instead of stranding.
    const { todo: cardB } = await engine.orchestrator.createTodo({ projectId: project.id, title: '追问异常兜底', kind: 'code' })
    const startB = await engine.orchestrator.startBuild({ todoId: cardB.id })
    writeFileSync(join(startB.todo.worktreePath, 'app.mjs'), 'export const v = 102\n')
    runtime.setReply(startB.sessionId, 'done 102')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: startB.sessionId, runId: startB.runId } })
    await engine.orchestrator.runIndependentReview({ todoId: cardB.id, caller: 'chief' })
    const revB1 = runtime.runs.at(-1)
    const origRun = runtime.run.bind(runtime)
    runtime.run = () => { throw new Error('simulated nudge spawn failure') }
    try {
      runtime.setReply(revB1.sessionId, '审查意见如下，但忘了写裁决行。')
      await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revB1.sessionId, runId: revB1.run_id } })
    } finally {
      runtime.run = origRun
    }
    const savedB = engine.db.getTodo(cardB.id)
    assert.equal(savedB.phase, 'review', 'nudge throw settles cleanly to review instead of stranding in reviewing')
    assert.equal(savedB.review.verdict, 'INCONCLUSIVE')
    assert.ok(savedB.timeline.some(e => e.event.includes('独立审查自动追问失败')), 'catch timeline diagnostic entry is preserved instead of overwritten')

    // 5c: tickRestartResume for reviewing-interrupted card checks reviewerQuotaPaused (not builder pause).
    const { todo: cardC } = await engine.orchestrator.createTodo({ projectId: project.id, title: '审查官冷却延迟续审', kind: 'code' })
    const startC = await engine.orchestrator.startBuild({ todoId: cardC.id })
    writeFileSync(join(startC.todo.worktreePath, 'app.mjs'), 'export const v = 103\n')
    runtime.setReply(startC.sessionId, 'done 103')
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: startC.sessionId, runId: startC.runId } })
    await engine.orchestrator.runIndependentReview({ todoId: cardC.id, caller: 'chief' })
    assert.equal(engine.db.getTodo(cardC.id).phase, 'reviewing')
    engine.dispose()

    let bootNow = Date.now()
    const eBoot = createCoreEngine({
      dataDir: join(root, 'data'),
      workspaceDir: repoDir,
      runtime: makeFakeRuntime({ clock: () => bootNow }),
      adapters: new Map(),
      defaultHarness: 'hermes-acp',
      clock: () => bootNow,
      log: quiet,
    })
    try {
      assert.equal(eBoot.db.getTodo(cardC.id).phase, 'failed')
      // Pause REVIEWER -> reviewing-interrupted card must defer resume.
      eBoot.db.recordConfigCooldown({ agentId: reviewer.id, configId: 'cfg-rf-r', category: 'quota_spent', reason: '审查官额度不足' })
      bootNow += 120_000
      const resPaused = await eBoot.orchestrator.tickAutonomy(bootNow)
      assert.equal(resPaused.restartResume.resumed, 0, 'paused reviewer defers reviewing restart resume')
      assert.equal(eBoot.db.getTodo(cardC.id).phase, 'failed')

      // Clear reviewer cooldown & pause BUILDER -> reviewing-interrupted card MUST resume (builder pause irrelevant to reviewer!).
      eBoot.db.clearConfigCooldowns(reviewer.id)
      eBoot.db.recordConfigCooldown({ agentId: builder.id, configId: 'cfg-rf-b', category: 'quota_spent', reason: '主程额度不足' })
      bootNow += 60_000
      const resReady = await eBoot.orchestrator.tickAutonomy(bootNow)
      assert.equal(resReady.restartResume.resumed, 1, 'healthy reviewer resumes reviewing card even if builder is quota-paused')
      assert.equal(eBoot.db.getTodo(cardC.id).phase, 'reviewing')
    } finally {
      eBoot.dispose()
    }
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
