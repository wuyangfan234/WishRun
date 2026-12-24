// @tier integration @area todos topics knowledge
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const execFileAsync = promisify(execFile)
const quiet = { info() {}, warn() {}, error() {} }

async function initGitRepo(dir) {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  writeFileSync(join(dir, 'index.mjs'), 'export const v = 1\n')
  writeFileSync(join(dir, 'check.mjs'), 'process.exit(0)\n')
  await execFileAsync('git', ['add', '-A'], { cwd: dir })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir })
}

function makeFakeRuntime({ clock = () => Date.now(), hasOutputDefault = true } = {}) {
  let seq = 0
  let runSeq = 0
  const sessions = new Map()
  const runs = []
  const stops = []
  return {
    sessions,
    runs,
    stops,
    createSession({ title, agent, cwd }) {
      const id = `sess-${++seq}`
      sessions.set(id, { id, title, agent, cwd, running: false, hasOutput: hasOutputDefault, lastActivityAt: clock(), reply: 'ok', messages: [] })
      return { id }
    },
    getSession(id) {
      const s = sessions.get(id)
      if (!s) return null
      return {
        id: s.id,
        title: s.title,
        agent: s.agent,
        is_running: s.running,
        has_output: s.hasOutput,
        last_activity_at: s.lastActivityAt,
        open_tools: 0,
      }
    },
    isRunning(id) { return Boolean(sessions.get(id)?.running) },
    hasLiveSession(id) { return sessions.has(id) },
    setSessionModelConfig() {},
    run(id, prompt, opts = {}) {
      const s = sessions.get(id)
      if (!s) throw new Error(`missing session ${id}`)
      s.running = true
      s.lastActivityAt = clock()
      const run_id = `run-${++runSeq}`
      runs.push({ sessionId: id, run_id, prompt, modelConfig: opts.modelConfig || null })
      return { run_id }
    },
    async stop(id) {
      stops.push(id)
      const s = sessions.get(id)
      if (s) s.running = false
      return { ok: true }
    },
    setReply(id, text) {
      const s = sessions.get(id)
      if (!s) return
      s.reply = text
      s.messages.push({ role: 'assistant', content: text })
    },
    messages(id) {
      const s = sessions.get(id)
      return { messages: s ? s.messages : [] }
    },
    remove(id) { sessions.delete(id) },
  }
}

test('Phase 1: 120s zero-output fast-fail cools down dead route using Hermes errors.log hint and fails over immediately', async () => {
  const root = makeTempRoot('ic-p1-fastfail-')
  const repoDir = join(root, 'repo')
  mkdirSync(repoDir, { recursive: true })
  await initGitRepo(repoDir)
  let now = Date.now()
  const hermesLog = join(root, 'errors.log')
  writeFileSync(hermesLog, '2026-12-12 ERROR HTTP 429: monthly quota exhausted, retry after 600s\n')
  const runtime = makeFakeRuntime({ clock: () => now, hasOutputDefault: false })
  const events = []
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: repoDir,
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    firstResponseTimeoutMs: 500,
    hermesErrorLogPath: hermesLog,
    clock: () => now,
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: quiet,
  })
  try {
    const builder = engine.db.saveAgent({
      id: 'ag-ff',
      name: '快败主程',
      role: 'builder',
      harness: 'hermes-acp',
      autoFallback: true,
      modelConfigs: [
        { id: 'cfg-dead', label: '死路', harness: 'hermes-acp', model: 'dead-m1' },
        { id: 'cfg-ok', label: '备选', harness: 'hermes-acp', model: 'good-m2' },
      ],
    })
    const { project } = await engine.dispatchRpc('add-project', { name: 'ff', repoPath: repoDir, ownerAgentId: builder.id })
    const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: '零首字快败测试', kind: 'code', agentId: builder.id })
    const start = await engine.orchestrator.startBuild({ todoId: todo.id })
    assert.equal(engine.db.getTodo(todo.id).activeConfigId, 'cfg-dead')

    // Advance 600ms (> 500ms firstResponseTimeoutMs) while session has zero output.
    now += 600
    const wd = await engine.tickWatchdog(now)
    assert.ok(wd.healed.includes(todo.id), 'watchdog fast-healed zero-output build')
    assert.ok(runtime.stops.includes(start.sessionId), 'wedged session stopped')
    const after = engine.db.getTodo(todo.id)
    assert.equal(after.phase, 'building', 'auto-switched immediately to fallback config')
    assert.equal(after.activeConfigId, 'cfg-ok')
    const cds = engine.db.listCooldownsForAgent(builder.id)
    assert.ok(cds.some(c => c.configId === 'cfg-dead' && c.category === 'quota_spent'), 'dead route cooled down with quota_spent from Hermes errors.log hint')

    // Classifier coverage for 404 knows no model & access restricted.
    assert.equal(classifyHarnessFailure({ message: 'Internal error', turnTail: 'Provider 404: knows no model deepseek-v4.1-flash' }).code, 'model_not_found')
    assert.equal(classifyHarnessFailure({ message: 'access to this model is restricted on this account' }).code, 'provider_account_refused')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Phase 1: Option A Stop+Queue semantics, 10-card wake coalescing without chat flood or truncation, and pause/resume/clear RPCs', async () => {
  const root = makeTempRoot('ic-p1-queue-')
  const runtime = makeFakeRuntime()
  const events = []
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
    const topic = engine.db.createTopic({ title: '排队测试话题', autopilot: true })
    await engine.orchestrator.sendTopicMessage({ topicId: topic.id, content: '先占住第一回合' })
    const msgCountBeforeWakes = engine.db.listTopicMessages(topic.id).messages.length

    // Enqueue 10 ledgered automated wakes (~2,000 chars each = ~20,000 chars total > 12,000 cap).
    const wakes = []
    for (let i = 1; i <= 10; i++) {
      const w = engine.db.appendWakeLog({
        topicId: topic.id,
        todoId: `td-fake-${i}`,
        trigger: 'build_completed',
        phase: 'review',
        status: 'pending',
        wakeKey: `k-${i}`,
        summary: `card ${i}`,
      })
      wakes.push(w)
      await engine.orchestrator.sendTopicMessage({
        topicId: topic.id,
        content: `WAKE_CARD_${i}: ` + 'x'.repeat(1900),
        meta: { automatedWake: true, todoId: `td-fake-${i}`, trigger: 'build_completed', wakeId: w.id, wakeKey: w.wakeKey },
      })
    }
    // Deferred chat log: 10 queued automated wakes must NOT spam 10 raw bubbles into topic_messages!
    assert.equal(engine.db.listTopicMessages(topic.id).messages.length, msgCountBeforeWakes, 'queued automated wakes do not flood chat history')
    const queueRows = engine.db.listTopicQueue(topic.id)
    assert.equal(queueRows.length, 2, '10 wakes split cleanly across 2 budget-bounded queue rows instead of truncating cards #6-#10')
    assert.ok(queueRows[0].text.includes('WAKE_CARD_1') && queueRows[1].text.includes('WAKE_CARD_10'), 'zero cards dropped')

    // Enqueue 1 human message behind the wakes, then hit Stop!
    await engine.orchestrator.sendTopicMessage({ topicId: topic.id, content: '人类补充指令 A' })
    const stopRes = await engine.dispatchRpc('stop-topic-run', { topicId: topic.id })
    assert.equal(stopRes.ok, true)
    assert.equal(stopRes.queuePaused, true, 'human queue preserved and paused after Stop')
    assert.equal(stopRes.remainingQueueCount, 1, 'automated wakes cleared, human message preserved')
    assert.ok(events.some(e => e.type === 'core.topic.run.stopped' && e.payload.topicId === topic.id))
    for (const w of wakes) {
      const row = engine.db.listWakeLog(50).find(x => x.id === w.id)
      assert.equal(row?.status, 'dropped', `cleared wake ${w.id} marked dropped`)
    }

    // Sending another human message while queuePaused MUST queue behind A (never leapfrog!).
    const secondHuman = await engine.orchestrator.sendTopicMessage({ topicId: topic.id, content: '人类补充指令 B' })
    assert.equal(secondHuman.queued, true, 'new message queues behind paused queue without leapfrogging')
    assert.deepEqual(engine.db.listTopicQueue(topic.id).map(q => q.text), ['人类补充指令 A', '人类补充指令 B'])

    // Explicit resume-topic-queue unpauses and launches A first!
    const resRes = await engine.dispatchRpc('resume-topic-queue', { topicId: topic.id })
    assert.equal(resRes.ok, true)
    assert.equal(resRes.launched, true)
    assert.equal(engine.db.getTopic(topic.id).queuePaused, false)
    assert.match(runtime.runs.at(-1).prompt, /人类补充指令 A/)
    assert.deepEqual(engine.db.listTopicQueue(topic.id).map(q => q.text), ['人类补充指令 B'])

    // clear-topic-queue clears remaining B cleanly
    const clrRes = await engine.dispatchRpc('clear-topic-queue', { topicId: topic.id })
    assert.equal(clrRes.ok, true)
    assert.equal(engine.db.listTopicQueue(topic.id).length, 0)
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Phase 1: liveActivity telemetry (zero DB writes), stable laneEnteredAt FIFO timestamp, memory self-echo & update guard, and overnight autonomy guards', async () => {
  const root = makeTempRoot('ic-p1-live-')
  const repoDir = join(root, 'repo')
  mkdirSync(repoDir, { recursive: true })
  await initGitRepo(repoDir)
  let now = Date.now()
  const runtime = makeFakeRuntime({ clock: () => now })
  const events = []
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: repoDir,
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    clock: () => now,
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: quiet,
  })
  try {
    const { project } = await engine.dispatchRpc('add-project', { name: 'live', repoPath: repoDir, ownerAgentId: 'agent-builder' })
    const topic = engine.db.createTopic({ title: '记忆与实时监控话题', projectId: project.id, autopilot: true })
    const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, topicId: topic.id, title: '实时遥测卡', kind: 'code' })
    const laneAtTodo = engine.db.getTodo(todo.id).laneEnteredAt

    // Move to active lane -> laneEnteredAt updates; tool events emit core.todo.activity WITHOUT mutating updatedAt or laneEnteredAt!
    await new Promise(r => setTimeout(r, 10))
    const start = await engine.orchestrator.startBuild({ todoId: todo.id })
    const afterStart = engine.db.getTodo(todo.id)
    assert.ok(afterStart.laneEnteredAt >= laneAtTodo)
    const updatedBeforeTools = afterStart.updatedAt
    const laneBeforeTools = afterStart.laneEnteredAt

    await engine.handleRuntimeEvent({
      type: 'chat.tool.started',
      data: { session_id: start.sessionId, tool: 'terminal', input: { command: 'npm test' } },
    })
    const actEv = events.filter(e => e.type === 'core.todo.activity' && e.payload.todoId === todo.id).at(-1)
    assert.ok(actEv, 'core.todo.activity emitted on tool start')
    assert.equal(actEv.payload.liveActivity.toolCalls, 1)
    assert.equal(actEv.payload.liveActivity.activeTool, 'terminal')
    assert.equal(actEv.payload.liveActivity.currentCommand, 'npm test')
    assert.equal(engine.db.getTodo(todo.id).updatedAt, updatedBeforeTools, 'tool activity does not touch SQLite updated_at')
    assert.equal(engine.db.getTodo(todo.id).laneEnteredAt, laneBeforeTools, 'tool activity does not shift laneEnteredAt')

    const snap = engine.orchestrator.getStateSnapshot({ full: true })
    const stub = snap.todos.find(t => t.id === todo.id)
    assert.equal(stub.liveActivity?.toolCalls, 1)
    assert.equal(stub.laneEnteredAt, laneBeforeTools)

    // Memory hardening: update rejects nonexistent id, create/update syncs topic.knownMemory (zero self-echo!)
    await engine.orchestrator.sendTopicMessage({ topicId: topic.id, content: '初始化总管会话' })
    const chiefSid = engine.db.getTopic(topic.id).sessionId
    const badUpd = await engine.tools.get('manage_memory').execute({ action: 'update', memory_id: 'mem-does-not-exist', title: 'x', content: 'y' }, { identity: { sessionId: chiefSid } })
    assert.equal(badUpd.ok, false, 'update rejects unknown memory_id instead of silently inserting')

    const createdMem = await engine.tools.get('manage_memory').execute({
      action: 'create',
      scope: 'project',
      scope_id: project.id,
      title: '自写入不回声',
      content: '总管写入记忆后同步 knownMemory',
      force: true,
    }, { identity: { sessionId: chiefSid } })
    assert.equal(createdMem.ok, true)
    const memId = createdMem.data.memory.id
    assert.ok(engine.db.getTopic(topic.id).knownMemory?.[memId], 'callerTopic.knownMemory updated immediately after Chief saveMemory')

    // Finish turn 1 and launch turn 2 -> prompt must NOT contain self-echo memory delta for memId!
    const t1Run = runtime.runs.at(-1)
    runtime.setReply(chiefSid, '已记录')
    runtime.sessions.get(chiefSid).running = false
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: chiefSid, runId: t1Run.run_id } })
    await engine.orchestrator.sendTopicMessage({ topicId: topic.id, content: '第二句不该回声刚才自建的记忆' })
    const t2Prompt = runtime.runs.at(-1).prompt
    assert.ok(!t2Prompt.includes('自写入不回声'), 'zero self-echo memory delta on next turn')

    // Overnight autonomy: Chief quota pause defers wakeLedger without burning attempts!
    const t2Run = runtime.runs.at(-1)
    runtime.sessions.get(chiefSid).running = false
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: chiefSid, runId: t2Run.run_id } })
    const chief = engine.db.getAgent('agent-chief')
    const chiefCfgId = chief.modelConfigs?.[0]?.id || 'cfg-primary'
    engine.db.recordConfigCooldown({ agentId: chief.id, configId: chiefCfgId, category: 'quota_spent', reason: '总管额度耗尽' })
    const pendingWake = engine.db.appendWakeLog({
      topicId: topic.id,
      todoId: todo.id,
      trigger: 'build_completed',
      phase: 'building',
      status: 'pending',
      wakeKey: `k-paused:${todo.id}`,
      summary: 'wait for chief quota',
      at: now - 300_000,
    })
    const autoTick = await engine.orchestrator.tickAutonomy(now)
    assert.equal(autoTick.wakeLedger.dropped, 0)
    assert.equal(autoTick.wakeLedger.resent, 0)
    const wakeAfter = engine.db.listWakeLog(50).find(w => w.id === pendingWake.id)
    assert.equal(wakeAfter.status, 'pending', 'wake preserved while Chief is quota-paused')
    assert.equal(wakeAfter.attempts, 0, 'attempts not burned while Chief is quota-paused')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
