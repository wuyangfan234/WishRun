// @tier integration @area todos quota
import { zhSource } from './helpers/zh-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createCoreEngine } from '../src/core/index.mjs'
import { registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { parseClaudeUsagePayload } from '../src/core/quota-engine.mjs'
import { matchQuotaProvidersForAgent, quotaExhaustionFromProviders } from '../src/core/failover.mjs'
import { evaluatePermissionPolicy } from '../src/harness/acp/adapter.mjs'
import { formatCardLiveActivity } from '../frontend/src/lib/board-view.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import { createFileGate } from './helpers/deterministic.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function makeGitRepo() {
  const dir = makeTempRoot('ic-p5-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@infinite-code.dev'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'IC Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# demo\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  return dir
}

/**
 * Fake runtime mirroring real session-runtime.mjs:
 * `stop(sessionId)` emits `chat.run.stopped` synchronously BEFORE resolving!
 */
function makeRealisticRuntime({ clock = () => Date.now(), emitStoppedOnStop = true, onStop = null, onRun = null } = {}) {
  let seq = 0
  const sessions = new Map()
  let eventSink = null
  const emitEvent = ev => {
    if (typeof eventSink === 'function') return eventSink(ev)
  }
  return {
    sessions,
    setEventSink(fn) { eventSink = fn },
    emitEvent,
    createSession({ title, agent, cwd, modelConfig, role }) {
      const id = `sess-${++seq}`
      const s = {
        id,
        title,
        agent,
        cwd,
        role,
        modelConfig,
        is_running: false,
        has_output: false,
        last_activity_at: clock(),
        open_tools: 0,
        activeRunId: '',
        messages: [],
      }
      sessions.set(id, s)
      return s
    },
    getSession(id) {
      return sessions.get(id) || null
    },
    hasLiveSession(id) {
      return sessions.has(id)
    },
    setSessionModelConfig(id, cfg) {
      const s = sessions.get(id)
      if (s) s.modelConfig = cfg
    },
    isRunning(id) {
      return Boolean(sessions.get(id)?.is_running)
    },
    run(id, prompt, opts = {}) {
      const s = sessions.get(id)
      const run_id = `run-${++seq}`
      if (s) {
        s.is_running = true
        s.has_output = false
        s.last_activity_at = clock()
        s.activeRunId = run_id
        s.messages.push({ role: 'user', content: prompt })
      }
      if (typeof onRun === 'function') onRun({ session: s, run_id, prompt, opts })
      return { run_id }
    },
    async stop(id) {
      const s = sessions.get(id)
      if (typeof onStop === 'function') {
        await onStop({ session: s, id, emitEvent })
      }
      if (s) {
        const rid = s.activeRunId
        s.is_running = false
        s.activeRunId = ''
        if (emitStoppedOnStop && rid) {
          await emitEvent({ type: 'chat.run.stopped', data: { session_id: id, run_id: rid } })
        }
      }
      return { ok: true }
    },
    messages(id) {
      const list = sessions.get(id)?.messages || []
      return { messages: list, total: list.length }
    },
    remove(id) {
      sessions.delete(id)
    },
  }
}

test('Bug #1: real orchestrator liveActivity SSE & get-todo-detail match formatCardLiveActivity contract', async () => {
  const dataDir = makeTempRoot('ic-p5-data-')
  const repoDir = makeGitRepo()
  let now = 1_700_000_000_000
  const rt = makeRealisticRuntime({ clock: () => now })
  const events = []
  const engine = createCoreEngine({
    dataDir,
    workspaceDir: repoDir,
    runtime: rt,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    emitEvent: (type, data) => events.push({ type, data }),
    log: quiet,
    clock: () => now,
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  try {
    const builder = engine.db.saveAgent({
      id: 'ag-dev',
      name: 'Dev',
      role: 'builder',
      harness: 'hermes-acp',
      modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }],
    })
    const { project } = await engine.dispatchRpc('add-project', { name: 'demo', repoPath: repoDir, ownerAgentId: builder.id, testCommand: '' })
    const created = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Live telemetry check', agentId: builder.id })
    const todoId = created.todo.id
    await engine.dispatchRpc('todo-action', { todoId, action: 'start_build' })

    const todo = engine.db.getTodo(todoId)
    now += 45_000
    await engine.handleRuntimeEvent({
      type: 'chat.tool.started',
      data: { session_id: todo.sessionId, tool: 'terminal', input: { command: 'npm test' } },
    })

    // 1) Verify core.todo.activity SSE payload feeds formatCardLiveActivity directly
    const actEvt = [...events].reverse().find(e => e.type === 'core.todo.activity' && e.data?.todoId === todoId)
    assert.ok(actEvt?.data?.liveActivity, 'core.todo.activity carries liveActivity')
    const formatted = formatCardLiveActivity({ phase: 'building', liveActivity: actEvt.data.liveActivity }, now + 10_000)
    assert.equal(formatted.icon, 'tool')
    assert.equal(formatted.label, 'terminal · npm test')
    assert.equal(formatted.toolCount, 1)
    assert.equal(formatted.toolCountText, '1 次工具')
    assert.equal(formatted.elapsedText, '00:55')

    // 2) Verify get-todo-detail also includes liveActivity
    const detail = await engine.dispatchRpc('get-todo-detail', { todoId })
    assert.equal(detail.todo.liveActivity?.activeTool, 'terminal')
    assert.equal(detail.todo.liveActivity?.currentCommand, 'npm test')
    assert.equal(detail.todo.liveActivity?.toolCalls, 1)

    // 3) Verify tool completion preserves lastTool for calm fallback label
    await engine.handleRuntimeEvent({
      type: 'chat.tool.completed',
      data: { session_id: todo.sessionId, tool: 'terminal' },
    })
    const afterDone = await engine.dispatchRpc('get-todo-detail', { todoId })
    const afterFmt = formatCardLiveActivity({ phase: 'building', liveActivity: afterDone.todo.liveActivity }, now + 15_000)
    assert.equal(afterFmt.label, '最近：terminal')
    assert.equal(afterFmt.toolCountText, '1 次工具')
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Bug #2: Chief zero-output fast-fail cools route, preserves wakeIds, and fails over even when runtime.stop emits chat.run.stopped', async () => {
  const dataDir = makeTempRoot('ic-p5-data-')
  const repoDir = makeGitRepo()
  let now = 1_700_000_000_000
  const runs = []
  const rt = makeRealisticRuntime({
    clock: () => now,
    emitStoppedOnStop: true,
    onRun: ({ session, run_id, opts }) => {
      runs.push({ sessionId: session.id, runId: run_id, configId: opts.modelConfig?.id })
    },
  })
  const engine = createCoreEngine({
    dataDir,
    workspaceDir: repoDir,
    runtime: rt,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
    clock: () => now,
    firstResponseTimeoutMs: 120_000,
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  try {
    const chief = engine.db.saveAgent({
      id: 'ag-chief',
      name: '大总管',
      role: 'chief',
      harness: 'hermes-acp',
      autoFallback: true,
      modelConfigs: [
        { id: 'cfg-dead', harness: 'hermes-acp', model: 'dead-model' },
        { id: 'cfg-good', harness: 'hermes-acp', model: 'good-model' },
      ],
    })
    await engine.dispatchRpc('save-settings', { chiefAgentId: chief.id })
    const topic = engine.db.createTopic({ title: 'Failover check', chiefAgentId: chief.id })
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '请推进任务' })
    assert.equal(runs.length, 1)
    assert.equal(runs[0].configId, 'cfg-dead')

    // Advance 130s with zero output -> watchdog calls runtime.stop() which emits chat.run.stopped synchronously!
    now += 130_000
    const res = await engine.tickWatchdog(now)
    assert.ok(res.topicsHealed.includes(topic.id), 'Chief zero-output watchdog healed topic')
    assert.equal(runs.length, 2, 'Chief automatically failed over to cfg-good instead of dying on chat.run.stopped')
    assert.equal(runs[1].configId, 'cfg-good')
    const cooldowns = engine.db.listCooldownsForAgent(chief.id)
    assert.ok(cooldowns.some(c => c.configId === 'cfg-dead'), 'dead primary config was cooled down')
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Bug #3: Build zero-output fast-fail suppresses synthetic chat.run.stopped AND backs off if run genuinely completed during stop', async () => {
  const dataDir = makeTempRoot('ic-p5-data-')
  const repoDir = makeGitRepo()
  let now = 1_700_000_000_000
  const runs = []
  let completeDuringStop = false
  const rt = makeRealisticRuntime({
    clock: () => now,
    emitStoppedOnStop: true,
    onRun: ({ session, run_id, opts }) => {
      runs.push({ sessionId: session.id, runId: run_id, configId: opts.modelConfig?.id })
    },
    onStop: async ({ session, id, emitEvent }) => {
      if (completeDuringStop && session?.activeRunId) {
        const rid = session.activeRunId
        session.messages.push({ role: 'assistant', content: 'Finished right before stop!' })
        session.is_running = false
        session.activeRunId = ''
        await emitEvent({ type: 'chat.run.completed', data: { session_id: id, run_id: rid } })
      }
    },
  })
  const engine = createCoreEngine({
    dataDir,
    workspaceDir: repoDir,
    runtime: rt,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
    clock: () => now,
    firstResponseTimeoutMs: 120_000,
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  try {
    const builder = engine.db.saveAgent({
      id: 'ag-dev',
      name: 'Dev',
      role: 'builder',
      harness: 'hermes-acp',
      autoFallback: true,
      modelConfigs: [
        { id: 'cfg-1', harness: 'hermes-acp', model: 'm1' },
        { id: 'cfg-2', harness: 'hermes-acp', model: 'm2' },
      ],
    })
    const { project } = await engine.dispatchRpc('add-project', { name: 'demo', repoPath: repoDir, ownerAgentId: builder.id, testCommand: '' })
    const { todo } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Build fast-fail', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'start_build' })
    assert.equal(runs.length, 1)
    assert.equal(runs[0].configId, 'cfg-1')

    // Case 3A: runtime.stop fires synthetic chat.run.stopped -> suppressed, watchdog fails over to cfg-2
    now += 130_000
    const res = await engine.tickWatchdog(now)
    assert.ok(res.healed.includes(todo.id), 'watchdog healed stalled zero-output build')
    assert.equal(runs.length, 2, 'build failed over to cfg-2 instead of settling to todo via chat.run.stopped')
    assert.equal(runs[1].configId, 'cfg-2')
    assert.equal(engine.db.getTodo(todo.id).phase, 'building')
    assert.ok(!engine.db.getTodo(todo.id).timeline.some(e => String(e.event).includes('构建运行已中止，退回待开始')), 'no bogus cancelled timeline entry')

    // Case 3B: genuine chat.run.completed arrives during stopStalledSession -> watchdog backs off and leaves card in review!
    const wt = engine.db.getTodo(todo.id).worktreePath
    writeFileSync(join(wt, 'race.txt'), 'ok\n')
    execFileSync('git', ['add', 'race.txt'], { cwd: wt, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'race'], { cwd: wt, stdio: 'ignore' })
    completeDuringStop = true
    now += 130_000
    const res2 = await engine.tickWatchdog(now)
    assert.equal(res2.healed.includes(todo.id), false, 'watchdog backed off when genuine completion won race')
    assert.equal(engine.db.getTodo(todo.id).phase, 'review', 'completed card preserved in review instead of overwritten to failed')
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Bug #4: messageTodo queued during active gate drains after settlingRuns clears and transitions review -> building properly', async () => {
  const dataDir = makeTempRoot('ic-p5-data-')
  const repoDir = makeGitRepo()
  const runs = []
  const rt = makeRealisticRuntime({
    onRun: ({ session, run_id, prompt }) => {
      runs.push({ sessionId: session.id, runId: run_id, prompt })
    },
  })
  let gateStartedResolve = null
  const gateStartedPromise = new Promise(r => { gateStartedResolve = r })
  const engine = createCoreEngine({
    dataDir,
    workspaceDir: repoDir,
    runtime: rt,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    emitEvent: (type, data) => {
      if (type === 'core.todo.gate.started' && gateStartedResolve) {
        const fn = gateStartedResolve
        gateStartedResolve = null
        fn(data)
      }
    },
    log: quiet,
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  const gateHold = createFileGate(dataDir, 'p5-gate')
  try {
    const builder = engine.db.saveAgent({
      id: 'ag-dev',
      name: 'Dev',
      role: 'builder',
      harness: 'hermes-acp',
      modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }],
    })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'demo',
      repoPath: repoDir,
      ownerAgentId: builder.id,
      testCommand: gateHold.nodeWaitCommand({ exitCode: 0 }),
    })
    const { todo } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Settling messageTodo', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'start_build' })
    const run1 = runs[0]
    const cardAfterStart = engine.db.getTodo(todo.id)
    writeFileSync(join(cardAfterStart.worktreePath, 'a.txt'), 'hello\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: cardAfterStart.worktreePath, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'add a'], { cwd: cardAfterStart.worktreePath, stdio: 'ignore' })

    rt.sessions.get(run1.sessionId).messages.push({ role: 'assistant', content: 'done 1' })
    rt.sessions.get(run1.sessionId).is_running = false
    const settle1 = engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: run1.sessionId, run_id: run1.runId } })
    await gateStartedPromise
    await gateHold.waitReady({ label: 'p5 gate process running' })

    // Queue a follow-up message while gate is actively running (settlingRuns holds todo.id)
    await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'message_todo', note: '再补一行注释' })
    assert.ok(engine.db.getTodoQueueItem(todo.id), 'message_todo must queue while test gate is actively running')
    // Keep release file present so the replayed turn's test gate exits immediately.
    gateHold.release()
    await settle1

    // Queued messageTodo must have drained right after settlingRuns cleared!
    assert.equal(runs.length, 2, 'queued messageTodo drained immediately after settlingRuns cleared')
    assert.equal(engine.db.getTodo(todo.id).phase, 'building', 'resumeQueuedBuild transitioned review -> building so build settlement will not drop result')

    // Complete the replayed build and verify it settles cleanly to review!
    const run2 = runs[1]
    rt.sessions.get(run2.sessionId).messages.push({ role: 'assistant', content: 'done 2' })
    rt.sessions.get(run2.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: run2.sessionId, run_id: run2.runId } })
    assert.equal(engine.db.getTodo(todo.id).phase, 'review')
  } finally {
    gateHold.release()
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Bug #5: canceling last paused queue item clears queuePaused & sendTopicMessage returns top-level queuePaused', async () => {
  const dataDir = makeTempRoot('ic-p5-data-')
  const repoDir = makeGitRepo()
  const rt = makeRealisticRuntime()
  const engine = createCoreEngine({
    dataDir,
    workspaceDir: repoDir,
    runtime: rt,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  try {
    const chief = engine.db.saveAgent({
      id: 'ag-chief',
      name: 'Chief',
      role: 'chief',
      harness: 'hermes-acp',
      modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }],
    })
    await engine.dispatchRpc('save-settings', { chiefAgentId: chief.id })
    const topic = engine.db.createTopic({ title: 'Queue pause unlock', chiefAgentId: chief.id })
    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: 'turn 1' })
    const q1 = await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: 'queued 1' })
    assert.equal(q1.queued, true)
    assert.equal(q1.queuePaused, false)

    // Stop pauses queue because 1 human message remains
    await engine.dispatchRpc('stop-topic-run', { topicId: topic.id })
    assert.equal(engine.db.getTopic(topic.id).queuePaused, true)

    // Sending another message while paused returns top-level queuePaused: true
    const q2 = await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: 'queued 2' })
    assert.equal(q2.queued, true)
    assert.equal(q2.queuePaused, true)

    // Cancel first item -> still 1 remaining -> stays paused
    await engine.dispatchRpc('cancel-topic-queue-item', { id: q1.queueItem.id })
    assert.equal(engine.db.getTopic(topic.id).queuePaused, true)

    // Cancel last item -> queue is empty -> queuePaused automatically resets to false!
    const lastCancel = await engine.dispatchRpc('cancel-topic-queue-item', { id: q2.queueItem.id })
    assert.equal(lastCancel.deleted, true)
    assert.equal(lastCancel.queuePaused, false)
    assert.equal(engine.db.getTopic(topic.id).queuePaused, false)
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Bug #6: parseClaudeUsagePayload treats utilization=1 as 1% used (not 100% exhausted) while keeping 0.4 as 40%', () => {
  const onePct = parseClaudeUsagePayload({
    five_hour: { utilization: 1, resets_at: '2026-12-12T22:00:00Z' },
    seven_day: { utilization: 1, resets_at: '2026-12-18T00:00:00Z' },
  })
  assert.equal(onePct.fiveHourPercent, 1)
  assert.equal(onePct.sevenDayPercent, 1)
  assert.equal(onePct.windows[0].usedPct, 1)
  assert.equal(onePct.windows[0].remainingPct, 99)

  const frac = parseClaudeUsagePayload({
    five_hour: { utilization: 0.4, resets_at: '2026-12-12T22:00:00Z' },
    seven_day: { utilization: 0.25, resets_at: '2026-12-18T00:00:00Z' },
  })
  assert.equal(frac.fiveHourPercent, 40)
  assert.equal(frac.sevenDayPercent, 25)
})

test('Bug #8 & #9: custom quota provider on empty DB preserves all 7 built-ins; regex-special provider name does not throw and only probes matched providers', async () => {
  const dataDir = makeTempRoot('ic-p5-data-')
  const repoDir = makeGitRepo()
  const engine = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: null, adapters: new Map(), log: quiet })
  try {
    assert.equal(engine.db.listQuotaProviders().length, 0)
    await engine.dispatchRpc('save-quota-provider', {
      label: 'My C++ Proxy',
      provider: 'c++(proxy)',
      endpoint: 'https://example.invalid/quota',
      enabled: true,
    })
    const listed = await engine.dispatchRpc('list-quota-providers', {})
    assert.equal(listed.providers.length, 8, '7 built-ins + 1 custom provider preserved')
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }

  // Bug #9: regex-special provider string never throws, and probeAll receives ONLY matched providers
  const agent = {
    id: 'a1',
    harness: 'hermes-acp',
    modelConfigs: [{ id: 'c1', harness: 'hermes-acp', provider: 'deepseek', model: 'deepseek-chat' }],
  }
  const providers = [
    { id: 'qp-ds', provider: 'deepseek', label: 'DeepSeek' },
    { id: 'qp-weird', provider: 'c++(foo)[bar]', label: 'Weird' },
    { id: 'qp-other', provider: 'kimi', label: 'Kimi' },
  ]
  assert.doesNotThrow(() => matchQuotaProvidersForAgent(agent, providers))
  const probedIds = []
  const res = await quotaExhaustionFromProviders({
    agent,
    providers,
    probeAll: async subset => {
      probedIds.push(...subset.map(p => p.id))
      return subset.map(p => ({ ...p, status: 'ok', exhausted: false }))
    },
  })
  assert.equal(res.exhausted, false)
  assert.deepEqual(probedIds, ['qp-ds'], 'probeAll only probes providers matched to the failing agent')
})

test('Bug #10: manage_memory knownMemory sync respects topic scope visibility and clears on archive/reject', async () => {
  const dataDir = makeTempRoot('ic-p5-data-')
  const repoDir = makeGitRepo()
  const engine = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: null, adapters: new Map(), log: quiet })
  try {
    const { project: p1 } = await engine.dispatchRpc('add-project', { name: 'p1', repoPath: repoDir })
    const { project: p2 } = await engine.dispatchRpc('add-project', { name: 'p2', repoPath: repoDir })
    const chief = engine.db.saveAgent({ id: 'ag-chief', name: 'Chief', role: 'chief', harness: 'hermes-acp' })
    const topic = engine.db.createTopic({ title: 'T1', projectId: p1.id, chiefAgentId: chief.id })
    engine.db.updateTopic(topic.id, { sessionId: 'chief-sess-1', knownMemory: {} })

    const tools = registerNativeMcpTools(engine.orchestrator)
    const manage = tools.get('manage_memory')
    const runCtx = { identity: { sessionId: 'chief-sess-1' } }

    // 1) Create memory for OTHER project p2 -> must NOT pollute topic(p1).knownMemory
    const rOther = await manage.execute({ action: 'create', scope: 'project', scope_id: p2.id, title: 'P2 rule', content: 'only p2' }, runCtx)
    assert.equal(rOther.ok, true)
    const otherId = rOther.data.memory.id
    assert.equal(Object.hasOwn(engine.db.getTopic(topic.id).knownMemory, otherId), false, 'invisible p2 memory not added to p1 topic knownMemory')

    // 2) Create memory for p1 -> added to knownMemory; archive -> removed from knownMemory
    const rOwn = await manage.execute({ action: 'create', scope: 'project', scope_id: p1.id, title: 'P1 rule', content: 'for p1' }, runCtx)
    assert.equal(rOwn.ok, true)
    const ownId = rOwn.data.memory.id
    assert.equal(Object.hasOwn(engine.db.getTopic(topic.id).knownMemory, ownId), true)

    const rArch = await manage.execute({ action: 'archive', memory_id: ownId }, runCtx)
    assert.equal(rArch.ok, true)
    assert.equal(Object.hasOwn(engine.db.getTopic(topic.id).knownMemory, ownId), false, 'archive removes id from knownMemory')

    // 3) Restore -> added back; reject -> removed from knownMemory
    const rRest = await manage.execute({ action: 'restore', memory_id: ownId }, runCtx)
    assert.equal(rRest.ok, true)
    assert.equal(Object.hasOwn(engine.db.getTopic(topic.id).knownMemory, ownId), true)

    const rRej = await manage.execute({ action: 'reject', memory_id: ownId, reason: 'obsolete' }, runCtx)
    assert.equal(rRej.ok, true)
    assert.equal(Object.hasOwn(engine.db.getTopic(topic.id).knownMemory, ownId), false, 'reject removes id from knownMemory')
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Bug #11: evaluatePermissionPolicy allows editing subagent files and reading apply_patch files while still blocking real subagent spawns and reviewer writes', () => {
  assert.equal(
    evaluatePermissionPolicy({ sessionRole: 'builder', policy: 'allow', toolCall: { kind: 'edit', title: 'Edit src/subagent.mjs' } }).effectivePolicy,
    'allow',
  )
  assert.equal(
    evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'allow', toolCall: { kind: 'read', title: 'Read src/apply_patch.mjs' } }).effectivePolicy,
    'allow',
  )
  assert.equal(
    evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'allow', toolCall: { kind: 'search', title: 'Search edit_file in src/' } }).effectivePolicy,
    'allow',
  )
  assert.equal(
    evaluatePermissionPolicy({ sessionRole: 'builder', policy: 'allow', toolCall: { kind: 'other', title: 'delegate_task: research' } }).effectivePolicy,
    'reject',
  )
  assert.equal(
    evaluatePermissionPolicy({ sessionRole: 'builder', policy: 'allow', toolCall: { kind: 'edit', name: 'spawn_subagent', title: 'spawn' } }).effectivePolicy,
    'reject',
  )
  assert.equal(
    evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'allow', toolCall: { kind: 'edit', title: 'Edit README.md' } }).effectivePolicy,
    'reject',
  )
  assert.equal(
    evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'allow', toolCall: { kind: 'execute', title: 'bash', rawInput: { command: 'git commit -m bad' } } }).effectivePolicy,
    'reject',
  )
})

test('Bug #7 & Visual CSS audit: OnboardingModal narrows effect deps strictly to [open] and app.css uses zero undefined tokens', () => {
  const ob = readFileSync(join(REPO, 'frontend/src/components/OnboardingModal.jsx'), 'utf8')
  assert.match(ob, /\}, \[open\]\)/, 'OnboardingModal useEffect depends strictly on [open]')
  assert.match(ob, /stateRef\.current = state/, 'OnboardingModal reads state via ref without cancelling diagnostics on SSE')

  const tokensCss = readFileSync(join(REPO, 'frontend/src/styles/tokens.css'), 'utf8')
  const appCss = readFileSync(join(REPO, 'frontend/src/styles/app.css'), 'utf8')
  const defined = new Set(['--ic-chat-w'])
  for (const m of (tokensCss + '\n' + appCss).matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) defined.add(m[1])
  const missing = []
  for (const m of appCss.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    if (!defined.has(m[1])) missing.push(m[1])
  }
  assert.deepEqual([...new Set(missing)], [], 'zero undefined CSS custom properties in app.css')

  // Item 9 & Item 3 polish (aligned with the legacy plugin): pure custom MIME (no text/plain paste duplicate),
  // unmount cleanup for data-card-dragging, drag hint title, and non-truncating default wait label.
  const kb = zhSource(readFileSync(join(REPO, 'frontend/src/components/KanbanBoard.jsx'), 'utf8'))
  assert.doesNotMatch(kb, /setData\(['"]text\/plain['"]/, 'card drag uses pure custom MIME so textarea never pastes duplicate text')
  assert.match(kb, /draggingSelfRef/, 'card cleans up data-card-dragging if unmounted mid-drag')
  assert.match(kb, /title="打开详情，或拖入左侧输入框引用"/, 'card advertises drag-to-composer affordance on hover')
  assert.equal(formatCardLiveActivity({ phase: 'building', updatedAt: 1000 }, 2000).label, '待响应')
})
