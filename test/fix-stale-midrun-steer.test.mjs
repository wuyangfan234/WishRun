// @tier integration @area todos
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveBinary } from '../src/core/git-engine.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import { createFileGate } from './helpers/deterministic.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function makeGitRepo() {
  const dir = makeTempRoot('ic-midsteer-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@infinite-code.dev'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'IC Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# demo\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  return dir
}

function makeRealisticRuntime({ emitStoppedOnStop = true, onStop = null, onRun = null } = {}) {
  let seq = 0
  const sessions = new Map()
  let eventSink = null
  const emitEvent = ev => (typeof eventSink === 'function' ? eventSink(ev) : undefined)
  return {
    sessions,
    setEventSink(fn) { eventSink = fn },
    createSession({ title, agent, cwd, modelConfig, role }) {
      const id = `sess-${++seq}`
      const s = {
        id, title, agent, cwd, role, modelConfig,
        is_running: false, has_output: true, last_activity_at: Date.now(), open_tools: 0,
        activeRunId: '', messages: [],
      }
      sessions.set(id, s)
      return s
    },
    getSession(id) { return sessions.get(id) || null },
    hasLiveSession(id) { return sessions.has(id) },
    setSessionModelConfig(id, cfg) { const s = sessions.get(id); if (s) s.modelConfig = cfg },
    isRunning(id) { return Boolean(sessions.get(id)?.is_running) },
    run(id, prompt, opts = {}) {
      const s = sessions.get(id)
      const run_id = `run-${++seq}`
      if (s) {
        s.is_running = true
        s.activeRunId = run_id
        s.messages.push({ role: 'user', content: prompt })
      }
      if (typeof onRun === 'function') onRun({ session: s, run_id, prompt, opts })
      return { run_id }
    },
    async stop(id) {
      const s = sessions.get(id)
      if (typeof onStop === 'function') await onStop({ session: s, id, emitEvent })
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
    remove(id) { sessions.delete(id) },
  }
}

test('#126 repro (deploy card): mid-run message_todo never clobbers active run and auto-cancels as stale when Turn 1 completes cleanly into review', async () => {
  const dataDir = makeTempRoot('ic-midsteer-data-')
  const repoDir = makeGitRepo()
  const runs = []
  const events = []
  const rt = makeRealisticRuntime({
    onRun: ({ session, run_id, prompt }) => runs.push({ sessionId: session.id, runId: run_id, prompt }),
  })
  const engine = createCoreEngine({
    dataDir,
    workspaceDir: repoDir,
    runtime: rt,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    emitEvent: (type, data) => events.push({ type, data }),
    log: quiet,
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  try {
    const chief = engine.db.saveAgent({ id: 'ag-chief', name: '大总管', role: 'chief', harness: 'hermes-acp', modelConfigs: [{ id: 'c0', harness: 'hermes-acp', model: 'm0' }] })
    const builder = engine.db.saveAgent({ id: 'ag-dev', name: '北辰主程', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }] })
    await engine.dispatchRpc('save-settings', { chiefAgentId: chief.id })
    const { project } = await engine.dispatchRpc('add-project', { name: 'polaris', repoPath: repoDir, ownerAgentId: builder.id })
    const topic = engine.db.createTopic({ title: '部署话题', projectId: project.id, chiefAgentId: chief.id, autopilot: true })
    const { todo } = await engine.dispatchRpc('create-todo', { projectId: project.id, topicId: topic.id, title: '#126 部署上线', kind: 'deploy', agentId: builder.id })
    // #350 The redline is released on its card; the page cannot start past it.
    const deployCard = engine.db.findActiveCard({ todoId: todo.id, kind: 'delivery' })
    await assert.rejects(engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'start_build', humanApproved: true }), err => (
      err.code === 'CARD_GATE_PENDING' && err.status === 409 && err.cardId === deployCard.id
    ))
    // Released without the page: a decision on the card also wakes the Chief, whose run is not what this test counts.
    await engine.orchestrator.approveDeploy({ todoId: todo.id })
    await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'start_build' })

    assert.equal(runs.length, 1, 'Turn 1 started')
    const turn1 = runs[0]

    // While Turn 1 is actively running, Chief sends a default mid-run correction via MCP message_todo (interrupt=false)
    const tools = registerNativeMcpTools(engine.orchestrator)
    const msgTool = tools.get('message_todo')
    const mcpRes = await msgTool.execute({ todo_id: todo.id, message: '【总管纠偏：不要在容器内跑门禁，改宿主】' }, { identity: { sessionId: '' } })
    assert.equal(mcpRes.ok, true)
    assert.equal(mcpRes.data.queuedDuringActiveRun, true)
    assert.match(mcpRes.content, /interrupt=true/)
    assert.equal(runs.length, 1, 'NO second concurrent rt.run() pushed onto busy worker session')

    // Turn 1 finishes cleanly with full deployment report + tool evidence
    const sess = rt.sessions.get(turn1.sessionId)
    sess.messages.push({
      role: 'assistant',
      tool_calls: [{ name: 'terminal', input: { command: 'deploy.sh' } }],
      content: '#126 已完成上线，等待人工确认放行后关单。\n部署提交：a61d61f527dc0c1d516be94038ab9d8f7c251ad7，容器 polaris-app healthy，Restarts=0，/health=200，07 硬门通过 RC=0，双视口截图与 08_perms.sh 权限收尾均已核验完成，回滚点已建立。',
    })
    sess.is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: turn1.sessionId, run_id: turn1.runId } })

    // Turn 1 MUST NOT be swallowed; card parks cleanly in review; stale mid-run correction MUST NOT trigger Round 2!
    const after = engine.db.getTodo(todo.id)
    assert.equal(after.phase, 'review', 'Turn 1 settled cleanly into review')
    assert.equal(after.deliverable?.delivered, true)
    assert.equal(engine.db.getTodoQueueItem(todo.id), null, 'stale mid-run correction auto-removed from todo_queue')
    assert.equal(runs.filter(r => r.sessionId === turn1.sessionId).length, 1, 'ZERO redundant Round 2 executed on worker!')
    assert.ok(after.timeline.some(e => String(e.event).includes('已自动作废') && String(e.event).includes('不要在容器内跑门禁')), 'timeline records cancelled stale mid-run correction')
    assert.ok(events.some(e => e.type === 'core.todo.queue.superseded' && e.data?.todoId === todo.id), 'emits core.todo.queue.superseded')

    // Chief's build_completed wake must explicitly report the cancelled stale correction
    const topicMsgs = engine.db.listTopicMessages(topic.id, { limit: 20 }).messages
    const wakeMsg = topicMsgs.find(m => m.meta?.automatedWake && m.meta?.trigger === 'build_completed')
    assert.ok(wakeMsg, 'Chief received build_completed wake for Turn 1')
    assert.match(wakeMsg.content, /自动取消该过期指令/)
    assert.match(wakeMsg.content, /不要在容器内跑门禁/)
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('mid-run correction IS preserved and replayed when Turn 1 fails (gate_failed / run.failed / deliverable_insufficient)', async () => {
  const dataDir = makeTempRoot('ic-midsteer-fail-')
  const repoDir = makeGitRepo()
  const runs = []
  const rt = makeRealisticRuntime({
    onRun: ({ session, run_id, prompt }) => runs.push({ sessionId: session.id, runId: run_id, prompt }),
  })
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
    const builder = engine.db.saveAgent({ id: 'ag-dev', name: 'Dev', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }] })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'demo',
      repoPath: repoDir,
      ownerAgentId: builder.id,
      testCommand: 'node -e "process.exit(1)"', // deterministic gate failure on Turn 1
    })
    const { todo } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Gate fail card', kind: 'code', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'start_build' })
    const turn1 = runs[0]
    const wt = engine.db.getTodo(todo.id).worktreePath
    writeFileSync(join(wt, 'a.txt'), 'v1\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: wt, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'v1'], { cwd: wt, stdio: 'ignore' })

    // Queue mid-run correction while Turn 1 is still running
    await engine.orchestrator.messageTodo({ todoId: todo.id, note: '修正方向：请跳过容器门禁', caller: 'chief' })
    assert.equal(runs.length, 1)

    // Turn 1 completes but test gate FAILS -> queued correction IS still valid and replays automatically!
    rt.sessions.get(turn1.sessionId).messages.push({ role: 'assistant', content: 'done v1' })
    rt.sessions.get(turn1.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: turn1.sessionId, run_id: turn1.runId } })

    assert.equal(runs.length, 2, 'mid-run correction replayed after Turn 1 gate failed')
    assert.match(runs[1].prompt, /修正方向：请跳过容器门禁/)
    assert.equal(engine.db.getTodo(todo.id).phase, 'building')
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('interrupt=true stops Turn 1 immediately (suppressing synthetic chat.run.stopped) and backs off if Turn 1 raced to completion', async () => {
  const dataDir = makeTempRoot('ic-midsteer-int-')
  const repoDir = makeGitRepo()
  const runs = []
  let completeDuringStop = false
  const rt = makeRealisticRuntime({
    emitStoppedOnStop: true,
    onRun: ({ session, run_id, prompt }) => runs.push({ sessionId: session.id, runId: run_id, prompt }),
    onStop: async ({ session, id, emitEvent }) => {
      if (completeDuringStop && session?.activeRunId) {
        const rid = session.activeRunId
        session.messages.push({
          role: 'assistant',
          tool_calls: [{ name: 'terminal', input: { command: 'check.sh' } }],
          content: '已经全部核验完成并输出了完整部署报告、健康检查 200、镜像哈希与回滚点证据，无需重复执行。',
        })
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
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  try {
    const builder = engine.db.saveAgent({ id: 'ag-dev', name: 'Dev', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }] })
    await engine.dispatchRpc('save-settings', { maxConcurrentBuilds: 1 })
    const { project } = await engine.dispatchRpc('add-project', { name: 'demo', repoPath: repoDir, ownerAgentId: builder.id })
    const { todo } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Interrupt test', kind: 'ops', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'start_build' })
    assert.equal(runs.length, 1)

    // Case A: interrupt=true stops Turn 1 immediately (even with maxConcurrentBuilds=1 & synthetic chat.run.stopped) and starts steering Turn 2
    const resA = await engine.orchestrator.messageTodo({ todoId: todo.id, note: '立刻停止容器测试，改宿主检查', caller: 'chief', interrupt: true })
    assert.equal(resA.interrupted, true)
    assert.equal(runs.length, 2)
    assert.match(runs[1].prompt, /立刻停止容器测试/)
    assert.equal(engine.db.getTodo(todo.id).phase, 'building')
    assert.ok(!engine.db.getTodo(todo.id).timeline.some(e => String(e.event).includes('构建运行已中止，退回待开始')), 'synthetic stop suppressed cleanly')

    // Case B: Turn 2 genuinely finishes while interrupt=true is awaiting stop -> backs off with supersededByCompletion!
    completeDuringStop = true
    const resB = await engine.orchestrator.messageTodo({ todoId: todo.id, note: '又一条慢半拍的纠偏', caller: 'chief', interrupt: true })
    assert.equal(resB.interrupted, false)
    assert.equal(resB.supersededByCompletion, true)
    assert.equal(runs.length, 2, 'NO duplicate Round 3 launched after Turn 2 raced to completion')
    assert.equal(engine.db.getTodo(todo.id).phase, 'review')
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('hasBuildSlot blocks message_todo from colliding with an active independent review & TodoDetailDrawer exposes interrupt steer button', async () => {
  const dataDir = makeTempRoot('ic-midsteer-rev-')
  const repoDir = makeGitRepo()
  const runs = []
  const rt = makeRealisticRuntime({
    onRun: ({ session, run_id, prompt }) => runs.push({ sessionId: session.id, runId: run_id, prompt }),
  })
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
    const builder = engine.db.saveAgent({ id: 'ag-dev', name: 'Dev', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }] })
    const reviewer = engine.db.saveAgent({ id: 'ag-rev', name: 'Rev', role: 'reviewer', harness: 'hermes-acp', modelConfigs: [{ id: 'c2', harness: 'hermes-acp', model: 'm2' }] })
    const { project } = await engine.dispatchRpc('add-project', { name: 'demo', repoPath: repoDir, ownerAgentId: builder.id, reviewerAgentId: reviewer.id, testCommand: '' })
    const { todo } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Review guard', kind: 'code', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'start_build' })
    const wt = engine.db.getTodo(todo.id).worktreePath
    writeFileSync(join(wt, 'x.txt'), 'ok\n')
    execFileSync('git', ['add', 'x.txt'], { cwd: wt, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'x'], { cwd: wt, stdio: 'ignore' })
    rt.sessions.get(runs[0].sessionId).messages.push({ role: 'assistant', content: 'done' })
    rt.sessions.get(runs[0].sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: runs[0].sessionId, run_id: runs[0].runId } })
    assert.equal(engine.db.getTodo(todo.id).phase, 'review')

    // Start independent review
    await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'request_review' })
    assert.equal(engine.db.getTodo(todo.id).phase, 'reviewing')
    assert.equal(runs.length, 2)

    // Calling message_todo while reviewing must queue safely instead of colliding with active review!
    const msgDuringRev = await engine.orchestrator.messageTodo({ todoId: todo.id, note: '审完再补注释', caller: 'user' })
    assert.equal(msgDuringRev.queued, true)
    assert.equal(engine.db.getTodo(todo.id).phase, 'reviewing', 'phase stays reviewing while review runs')
    assert.equal(runs.length, 2, 'builder did not run concurrently with active reviewer')
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }

  const drawer = readFileSync(join(REPO, 'frontend/src/components/TodoDetailDrawer.jsx'), 'utf8')
  assert.match(drawer, /data-testid="btn-drawer-interrupt-steer"/)
  assert.match(drawer, /interrupt: true/)
})

test('P1-2 & P1-3: Chief mid-run steer during test gate auto-cancels on gate pass; ask_user discards mid-run queue instead of hijacking confirm', async () => {
  const dataDir = makeTempRoot('ic-midsteer-p123-')
  const repoDir = makeGitRepo()
  const runs = []
  const rt = makeRealisticRuntime({
    onRun: ({ session, run_id, prompt }) => runs.push({ sessionId: session.id, runId: run_id, prompt }),
  })
  let gateStartResolve = null
  const gateStartP = new Promise(r => { gateStartResolve = r })
  const engine = createCoreEngine({
    dataDir,
    workspaceDir: repoDir,
    runtime: rt,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    emitEvent: (type, data) => {
      if (type === 'core.todo.gate.started' && gateStartResolve) {
        const fn = gateStartResolve
        gateStartResolve = null
        fn(data)
      }
    },
    log: quiet,
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  const gateHold = createFileGate(dataDir, 'gate-steer')
  try {
    const builder = engine.db.saveAgent({ id: 'ag-dev', name: 'Dev', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }] })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'demo',
      repoPath: repoDir,
      ownerAgentId: builder.id,
      testCommand: gateHold.nodeWaitCommand({ exitCode: 0 }),
    })

    // Part A (P1-2): Chief message_todo during Turn 1 AND again during active test gate -> both auto-cancel when gate passes!
    const { todo: cGate } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Gate stale steer', kind: 'code', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: cGate.id, action: 'start_build' })
    const wt = engine.db.getTodo(cGate.id).worktreePath
    writeFileSync(join(wt, 'g.txt'), 'ok\n')
    execFileSync('git', ['add', 'g.txt'], { cwd: wt, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'g'], { cwd: wt, stdio: 'ignore' })
    await engine.orchestrator.messageTodo({ todoId: cGate.id, note: '门禁前纠偏1', caller: 'chief' })
    rt.sessions.get(runs[0].sessionId).messages.push({ role: 'assistant', content: 'done g' })
    rt.sessions.get(runs[0].sessionId).is_running = false
    const settleP = engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: runs[0].sessionId, run_id: runs[0].runId } })
    await gateStartP
    await gateHold.waitReady({ label: 'gate process running' })
    const duringGate = await engine.orchestrator.messageTodo({ todoId: cGate.id, note: '门禁中纠偏2', caller: 'chief' })
    assert.equal(duringGate.queuedDuringActiveRun, true, 'Chief steer during gate keeps mid-run tag')
    gateHold.release()
    await settleP
    assert.equal(engine.db.getTodo(cGate.id).phase, 'review')
    assert.equal(engine.db.getTodoQueueItem(cGate.id), null, 'both Chief mid-run steers auto-cancelled when gate passed')
    assert.equal(runs.length, 1, 'ZERO redundant Round 2 after gate pass')

    // Part B (P1-3): Worker calls ask_user while a mid-run message_todo is queued -> stays cleanly in confirm!
    const { todo: cAsk } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Ask user card', kind: 'ops', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: cAsk.id, action: 'start_build' })
    assert.equal(runs.length, 2)
    await engine.orchestrator.messageTodo({ todoId: cAsk.id, note: '运行中过期提示', caller: 'chief' })
    await engine.orchestrator.askUser({ todoId: cAsk.id, title: '选择部署窗口？', why: '需要确认', options: ['立即', '凌晨'] })
    assert.equal(engine.db.getTodo(cAsk.id).phase, 'confirm', 'confirm phase NOT hijacked back to building')
    assert.equal(engine.db.getTodoQueueItem(cAsk.id), null, 'mid-run queue discarded when worker asked user')
    assert.equal(runs.length, 2, 'NO concurrent rt.run() pushed onto asking worker')
  } finally {
    gateHold.release()
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('P1-4 & P1-5 & P2-1: interrupt=true delivers when Turn 1 fails during stop, handles stopUnconfirmed cleanly, requestChanges handles failed race, and quota_blocked is never bypassed', async () => {
  const dataDir = makeTempRoot('ic-midsteer-p145-')
  const repoDir = makeGitRepo()
  const runs = []
  let stopBehavior = 'normal'
  const rt = makeRealisticRuntime({
    emitStoppedOnStop: true,
    onRun: ({ session, run_id, prompt }) => runs.push({ sessionId: session.id, runId: run_id, prompt }),
    onStop: async ({ session, id, emitEvent }) => {
      if (stopBehavior === 'fail_during_stop' && session?.activeRunId) {
        const rid = session.activeRunId
        session.is_running = false
        session.activeRunId = ''
        await emitEvent({ type: 'chat.run.failed', data: { session_id: id, run_id: rid, error: 'network reset' } })
      }
    },
  })
  const origStop = rt.stop.bind(rt)
  rt.stop = async id => {
    if (stopBehavior === 'unconfirmed') return { ok: false, error: 'host busy' }
    return origStop(id)
  }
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
    const builder = engine.db.saveAgent({ id: 'ag-dev', name: 'Dev', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }] })
    await engine.dispatchRpc('save-settings', { quotaFailLimit: 1 })
    const { project } = await engine.dispatchRpc('add-project', { name: 'demo', repoPath: repoDir, ownerAgentId: builder.id })

    // 1) P1-4(1): Turn 1 FAILS during interrupt=true stop -> must NOT drop urgent correction as supersededByCompletion!
    const { todo: c1 } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Fail during interrupt', kind: 'ops', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: c1.id, action: 'start_build' })
    stopBehavior = 'fail_during_stop'
    const resFail = await engine.orchestrator.messageTodo({ todoId: c1.id, note: '紧急修复方案', caller: 'chief', interrupt: true })
    assert.notEqual(resFail.supersededByCompletion, true, 'failed turn is NOT treated as clean completion')
    assert.equal(engine.db.getTodo(c1.id).phase, 'building', 'urgent correction still launched after failed turn')
    assert.equal(runs.length, 2)
    assert.match(runs[1].prompt, /紧急修复方案/)

    // 2) P1-4(2): stop returns ok:false -> returns stopUnconfirmed=true and queues safely without clobbering activeBuilds!
    stopBehavior = 'unconfirmed'
    const resUnconf = await engine.orchestrator.messageTodo({ todoId: c1.id, note: '二次纠偏', caller: 'chief', interrupt: true })
    assert.equal(resUnconf.stopUnconfirmed, true)
    assert.equal(resUnconf.queued, true)
    assert.equal(runs.length, 2, 'did not launch duplicate run when stop was unconfirmed')

    // 3) P1-5: requestChanges while building when Turn 1 fails during stop -> transitions cleanly without throwing!
    stopBehavior = 'fail_during_stop'
    await assert.doesNotReject(() => engine.orchestrator.requestChanges({ todoId: c1.id, note: '按新口径重写', caller: 'user' }))
    assert.equal(engine.db.getTodo(c1.id).phase, 'building')

    // 4) P2-1: Turn 1 fails with quota_blocked while a mid-run follow-up is queued -> drainTodoQueue MUST NOT bypass quota_blocked!
    stopBehavior = 'normal'
    const { todo: cQuota } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Quota block card', kind: 'ops', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: cQuota.id, action: 'start_build' })
    const qRun = runs[runs.length - 1]
    await engine.orchestrator.messageTodo({ todoId: cQuota.id, note: '运行中补充', caller: 'chief' })
    const runsBeforeQuotaFail = runs.length
    rt.sessions.get(qRun.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.failed', data: { session_id: qRun.sessionId, run_id: qRun.runId, error: 'HTTP 429: monthly quota exhausted' } })
    assert.ok(Number(engine.db.getTodo(cQuota.id).quotaBlockedAt || 0) > 0, 'card marked quota_blocked')
    assert.equal(runs.length, runsBeforeQuotaFail, 'queued mid-run instruction did NOT bypass QUOTA_BLOCKED guardrail')
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Final delta regressions: requestChanges on reviewing with queued message transitions cleanly to building & settles; post-stop enforceQuotaBlock blocks Chief', async () => {
  const dataDir = makeTempRoot('ic-midsteer-final-')
  const repoDir = makeGitRepo()
  const runs = []
  let failQuotaDuringStop = false
  const rt = makeRealisticRuntime({
    emitStoppedOnStop: true,
    onRun: ({ session, run_id, prompt }) => runs.push({ sessionId: session.id, runId: run_id, prompt }),
    onStop: async ({ session, id, emitEvent }) => {
      if (failQuotaDuringStop && session?.activeRunId) {
        const rid = session.activeRunId
        session.is_running = false
        session.activeRunId = ''
        await emitEvent({ type: 'chat.run.failed', data: { session_id: id, run_id: rid, error: 'HTTP 429: monthly quota exhausted' } })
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
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  try {
    const builder = engine.db.saveAgent({ id: 'ag-dev', name: 'Dev', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }] })
    const reviewer = engine.db.saveAgent({ id: 'ag-rev', name: 'Rev', role: 'reviewer', harness: 'hermes-acp', modelConfigs: [{ id: 'c2', harness: 'hermes-acp', model: 'm2' }] })
    await engine.dispatchRpc('save-settings', { quotaFailLimit: 1 })
    const { project } = await engine.dispatchRpc('add-project', { name: 'demo', repoPath: repoDir, ownerAgentId: builder.id, reviewerAgentId: reviewer.id, testCommand: '' })

    // 1) P1: reviewing card already has a queued message_todo -> requestChanges stops review, queues/drains cleanly into building, and settles back to review!
    const { todo: cRev } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Review + requestChanges', kind: 'code', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: cRev.id, action: 'start_build' })
    const wt = engine.db.getTodo(cRev.id).worktreePath
    writeFileSync(join(wt, 'r.txt'), 'v1\n')
    execFileSync('git', ['add', 'r.txt'], { cwd: wt, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'v1'], { cwd: wt, stdio: 'ignore' })
    rt.sessions.get(runs[0].sessionId).messages.push({ role: 'assistant', content: 'done 1' })
    rt.sessions.get(runs[0].sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: runs[0].sessionId, run_id: runs[0].runId } })
    await engine.dispatchRpc('todo-action', { todoId: cRev.id, action: 'request_review' })
    assert.equal(engine.db.getTodo(cRev.id).phase, 'reviewing')
    await engine.orchestrator.messageTodo({ todoId: cRev.id, note: '审查期补充1', caller: 'user' })
    assert.ok(engine.db.getTodoQueueItem(cRev.id), 'queued during review')

    // Now requestChanges on reviewing card while queue row already exists (admitted=false, busy=false)
    await engine.orchestrator.requestChanges({ todoId: cRev.id, note: '明确退回修改', caller: 'user' })
    assert.equal(engine.db.getTodo(cRev.id).phase, 'building', 'card transitioned out of reviewing into building (never stuck in reviewing)')
    assert.equal(engine.db.getTodo(cRev.id).reviewSha, '', 'reviewSha cleared')
    const reworkRun = runs[runs.length - 1]
    rt.sessions.get(reworkRun.sessionId).messages.push({ role: 'assistant', content: 'done rework' })
    rt.sessions.get(reworkRun.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: reworkRun.sessionId, run_id: reworkRun.runId } })
    assert.equal(engine.db.getTodo(cRev.id).phase, 'review', 'rework completion settled cleanly to review (not silently dropped)')

    // 2) P2: Turn 1 hits quota_blocked during interrupt=true stop -> Chief gets QUOTA_BLOCKED instead of bypassing!
    const { todo: cQb } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Post-stop quota block', kind: 'ops', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: cQb.id, action: 'start_build' })
    failQuotaDuringStop = true
    await assert.rejects(
      () => engine.orchestrator.messageTodo({ todoId: cQb.id, note: '总管打断', caller: 'chief', interrupt: true }),
      err => err?.code === 'QUOTA_BLOCKED',
      'Chief interrupt=true re-checks enforceQuotaBlock after stopStalledSession',
    )
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Review round-2 regressions: reservingBuilds post-stop drain never starves queued cards; requestChanges during settleReviewRun aborts autoMerge; invalid phases rejected upfront', async () => {
  const dataDir = makeTempRoot('ic-midsteer-r2-')
  const repoDir = makeGitRepo()
  const runs = []
  let stopMode = 'none' // 'complete' | 'quota_fail'
  const rt = makeRealisticRuntime({
    emitStoppedOnStop: true,
    onRun: ({ session, run_id, prompt }) => runs.push({ sessionId: session.id, runId: run_id, prompt }),
    onStop: async ({ session, id, emitEvent }) => {
      if (!session?.activeRunId) return
      const rid = session.activeRunId
      if (stopMode === 'complete') {
        session.messages.push({
          role: 'assistant',
          content: '## 运维任务已完成\n\n已执行目标实例健康检查与配置核验：端口监听正常、HTTP `/health` 返回 200、错误日志为空，全部变更与回滚点校验通过，可进入验收确认阶段。',
        })
        session.is_running = false
        session.activeRunId = ''
        await emitEvent({ type: 'chat.run.completed', data: { session_id: id, run_id: rid } })
      } else if (stopMode === 'quota_fail') {
        session.is_running = false
        session.activeRunId = ''
        await emitEvent({ type: 'chat.run.failed', data: { session_id: id, run_id: rid, error: 'HTTP 429: monthly quota exhausted' } })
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
  })
  rt.setEventSink(ev => engine.handleRuntimeEvent(ev))
  try {
    const builder = engine.db.saveAgent({ id: 'ag-dev', name: 'Dev', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'm1' }] })
    const builder2 = engine.db.saveAgent({ id: 'ag-dev2', name: 'Dev2', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'c1b', harness: 'hermes-acp', model: 'm1b' }] })
    const reviewer = engine.db.saveAgent({ id: 'ag-rev', name: 'Rev', role: 'reviewer', harness: 'hermes-acp', modelConfigs: [{ id: 'c2', harness: 'hermes-acp', model: 'm2' }] })
    await engine.dispatchRpc('save-settings', { maxConcurrentBuilds: 1, quotaFailLimit: 1 })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'demo',
      repoPath: repoDir,
      ownerAgentId: builder.id,
      reviewerAgentId: reviewer.id,
      testCommand: '',
      autoMergeAfterReview: true,
    })
    const { project: project2 } = await engine.dispatchRpc('add-project', {
      name: 'demo2',
      repoPath: repoDir,
      ownerAgentId: builder2.id,
      reviewerAgentId: reviewer.id,
      testCommand: '',
    })

    // 1a) P1: maxConcurrentBuilds=1, Card A finishes cleanly during interrupt=true stop while Card B is queued -> Card B MUST drain immediately!
    const { todo: cardA } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Card A clean finish', kind: 'ops', agentId: builder.id })
    const { todo: cardB } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Card B waiting', kind: 'ops', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: cardA.id, action: 'start_build' })
    await engine.dispatchRpc('todo-action', { todoId: cardB.id, action: 'start_build' })
    assert.equal(engine.db.getTodo(cardA.id).phase, 'building')
    assert.equal(engine.db.getTodo(cardB.id).phase, 'queued')

    stopMode = 'complete'
    const supRes = await engine.orchestrator.messageTodo({ todoId: cardA.id, note: '已过期的打断', caller: 'chief', interrupt: true })
    assert.equal(supRes.supersededByCompletion, true, 'A returned supersededByCompletion')
    assert.equal(supRes.interrupted, false)
    assert.equal(engine.db.getTodo(cardB.id).phase, 'building', 'queued Card B drained immediately after reservingBuilds release')
    assert.equal(engine.db.getTodoQueueItem(cardB.id), null, 'Card B popped from todo_queue')

    // Finish Card B cleanly
    stopMode = 'none'
    const runB = runs[runs.length - 1]
    rt.sessions.get(runB.sessionId).messages.push({ role: 'assistant', content: '## Card B 运维结果\n\n已核验 Card B 目标配置与状态输出，所有检查项均通过且无异常告警，可进入待处理验收。' })
    rt.sessions.get(runB.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: runB.sessionId, run_id: runB.runId } })
    assert.equal(engine.db.getTodo(cardB.id).phase, 'review')

    // 1b) P1: maxConcurrentBuilds=1, Card A2 hits quota_blocked during requestChanges stop while Card B2 (healthy builder2) is queued ->
    // Chief requestChanges throws QUOTA_BLOCKED AND Card B2 STILL drains immediately; explicit user override lifts block!
    const { todo: cardA2 } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Card A2 quota fail', kind: 'ops', agentId: builder.id })
    const { todo: cardB2 } = await engine.dispatchRpc('create-todo', { projectId: project2.id, title: 'Card B2 waiting', kind: 'ops', agentId: builder2.id })
    await engine.dispatchRpc('todo-action', { todoId: cardA2.id, action: 'start_build' })
    await engine.dispatchRpc('todo-action', { todoId: cardB2.id, action: 'start_build' })
    assert.equal(engine.db.getTodo(cardB2.id).phase, 'queued')

    stopMode = 'quota_fail'
    await assert.rejects(
      () => engine.orchestrator.requestChanges({ todoId: cardA2.id, note: '总管返工', caller: 'chief' }),
      err => err?.code === 'QUOTA_BLOCKED',
      'Chief requestChanges rejects with QUOTA_BLOCKED after post-stop quota block',
    )
    assert.equal(engine.db.getTodo(cardB2.id).phase, 'building', 'queued Card B2 (healthy agent) drained immediately despite QUOTA_BLOCKED throw')
    assert.ok(Number(engine.db.getTodo(cardA2.id).quotaBlockedAt || 0) > 0, 'Card A2 stays quota_blocked')

    // Finish Card B2 cleanly, lift builder's quota pause, then verify explicit user caller lifts A2's quotaBlockedAt cleanly
    stopMode = 'none'
    const runB2 = runs[runs.length - 1]
    rt.sessions.get(runB2.sessionId).messages.push({ role: 'assistant', content: '## Card B2 运维结果\n\n已核验 Card B2 目标配置与状态输出，所有检查项均通过且无异常告警，可进入待处理验收。' })
    rt.sessions.get(runB2.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: runB2.sessionId, run_id: runB2.runId } })
    await engine.dispatchRpc('resume-quota-pause', { agentId: builder.id })
    const userOverride = await engine.orchestrator.messageTodo({ todoId: cardA2.id, note: '人工确认恢复并继续', caller: 'user' })
    assert.equal(userOverride.ok, true)
    assert.equal(Number(engine.db.getTodo(cardA2.id).quotaBlockedAt || 0), 0, 'explicit user call clears quotaBlockedAt')
    const runA2Resume = runs[runs.length - 1]
    rt.sessions.get(runA2Resume.sessionId).messages.push({ role: 'assistant', content: '## Card A2 运维结果\n\n人工恢复后已重新执行全部运维检查项，状态正常且已留痕，可进入待处理验收。' })
    rt.sessions.get(runA2Resume.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: runA2Resume.sessionId, run_id: runA2Resume.runId } })

    // 2) P1: requestChanges while settleReviewRun is suspended in settlingRuns (awaiting readReviewBinding) with autoMergeAfterReview=true ->
    // MUST immediately set phase='queued' + reviewSha='', aborting settleReviewRun so rejected code is NEVER merged into main!
    const { todo: cAutoMerge } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Abort autoMerge during settleReviewRun', kind: 'code', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: cAutoMerge.id, action: 'start_build' })
    const wt = engine.db.getTodo(cAutoMerge.id).worktreePath
    writeFileSync(join(wt, 'rejected.txt'), 'do-not-merge\n')
    execFileSync('git', ['add', 'rejected.txt'], { cwd: wt, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'feat: rejected change'], { cwd: wt, stdio: 'ignore' })
    const buildRun = runs[runs.length - 1]
    rt.sessions.get(buildRun.sessionId).messages.push({ role: 'assistant', content: 'build done' })
    rt.sessions.get(buildRun.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: buildRun.sessionId, run_id: buildRun.runId } })

    await engine.dispatchRpc('todo-action', { todoId: cAutoMerge.id, action: 'request_review' })
    assert.equal(engine.db.getTodo(cAutoMerge.id).phase, 'reviewing')
    const revRun = runs[runs.length - 1]
    rt.sessions.get(revRun.sessionId).messages.push({ role: 'assistant', content: 'Looks good.\nVERDICT: APPROVED' })
    rt.sessions.get(revRun.sessionId).is_running = false

    let stopCalledDuringSettle = false
    const origRtStop = rt.stop
    rt.stop = async (...args) => {
      stopCalledDuringSettle = true
      return origRtStop(...args)
    }
    // Hold readReviewBinding open: a `git` ahead on PATH parks `git status --porcelain` of this worktree at the gate and
    // hands everything else to the real git. requestChanges reads the base drift, which never runs `git status`.
    const bindingGate = createFileGate(dataDir, 'review-binding')
    const shimDir = join(dataDir, 'git-shim')
    mkdirSync(shimDir)
    writeFileSync(join(shimDir, 'git'), `#!/bin/sh
case " $* " in *' status --porcelain '*)
if [ "$(pwd -P)" = '${realpathSync(wt)}' ]; then
${bindingGate.shWait()}
fi ;;
esac
exec '${resolveBinary('git')}' "$@"
`, { mode: 0o755 })
    const origPath = process.env.PATH
    process.env.PATH = `${shimDir}${delimiter}${origPath}`
    const settlePromise = engine.handleRuntimeEvent({
      type: 'chat.run.completed',
      data: { session_id: revRun.sessionId, run_id: revRun.runId },
    })
    try {
      // Once the gate reports ready, consumeReviewSettlement has removed activeReviews, added settlingRuns, and is
      // suspended in readReviewBinding. It cannot reach its atomic DB tx before the release in `finally`.
      await bindingGate.waitReady({ label: 'consumeReviewSettlement suspended in readReviewBinding' })
      const midSettleTodo = engine.db.getTodo(cAutoMerge.id)
      assert.equal(midSettleTodo.phase, 'reviewing', 'consumeReviewSettlement is mid-flight in reviewing')
      assert.equal(
        (midSettleTodo.buildChat || []).some(m => m.src === 'review' && m.runId === revRun.runId),
        false,
        'OPT-5 atomic settlement must not leak review buildChat before single-tx commit',
      )

      const rcDuringSettle = await engine.orchestrator.requestChanges({ todoId: cAutoMerge.id, note: '紧急退回：禁止自动合入', caller: 'user' })
      assert.equal(stopCalledDuringSettle, false, 'proves consumeReviewSettlement already removed activeReviews and entered settlingRuns')
      assert.equal(rcDuringSettle.queued, true, 'queued while consumeReviewSettlement still holds settlingRuns')
      assert.equal(engine.db.getTodo(cAutoMerge.id).phase, 'queued', 'phase immediately switched to queued to invalidate isCurrentReview')
      assert.equal(engine.db.getTodo(cAutoMerge.id).reviewSha, '', 'reviewSha cleared immediately')
    } finally {
      rt.stop = origRtStop
      process.env.PATH = origPath
      bindingGate.release()
      await settlePromise
    }
    const afterSettle = engine.db.getTodo(cAutoMerge.id)
    assert.equal(afterSettle.phase, 'building', 'settleReviewRun aborted without auto-merging, and its finally drained queued rework into building')
    assert.equal(afterSettle.mergeCommitSha || '', '', 'rejected branch was NEVER merged into main')
    const mainHeadSubject = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: repoDir, encoding: 'utf8' }).trim()
    assert.ok(!mainHeadSubject.includes('rejected change'), `main branch must not contain rejected change, got: ${mainHeadSubject}`)

    // Complete the drained rework cleanly to verify settlement works
    const reworkRun = runs[runs.length - 1]
    rt.sessions.get(reworkRun.sessionId).messages.push({ role: 'assistant', content: 'rework complete' })
    rt.sessions.get(reworkRun.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: reworkRun.sessionId, run_id: reworkRun.runId } })
    assert.equal(engine.db.getTodo(cAutoMerge.id).phase, 'review')

    // 3) P2: requestChanges rejects merging, done, and closed cards upfront without mutating reworkCount or launching builds
    const runsBeforeInvalid = runs.length
    for (const invalidPhase of ['merging', 'done', 'closed']) {
      const { todo: badCard } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: `Invalid ${invalidPhase}`, kind: 'ops', agentId: builder.id })
      engine.db.updateTodo(badCard.id, { phase: invalidPhase, sessionId: runB.sessionId })
      await assert.rejects(
        () => engine.orchestrator.requestChanges({ todoId: badCard.id, note: '非法退回', caller: 'user' }),
        /无法退回修改|Transition REQUEST_CHANGES is not allowed/,
        `requestChanges must reject phase=${invalidPhase} upfront`,
      )
      assert.equal(engine.db.getTodo(badCard.id).phase, invalidPhase, `phase=${invalidPhase} untouched`)
      assert.equal(Number(engine.db.getTodo(badCard.id).reworkCount || 0), 0, `reworkCount untouched for ${invalidPhase}`)
    }
    assert.equal(runs.length, runsBeforeInvalid, 'no build launched for invalid phases')

    // 4) P2: messageTodo(interrupt=true) on a live session MUST respect hasBuildSlot (quotaPause / lowered maxConcurrentBuilds)
    // and queue in phase='queued' rather than bypassing quota pause and burning quotaFailCount!
    await engine.dispatchRpc('save-settings', { maxConcurrentBuilds: 2, quotaFailLimit: 3 })
    const { todo: cPauseA } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Concurrent A', kind: 'ops', agentId: builder.id })
    const { todo: cPauseB } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: 'Concurrent B quota fail', kind: 'ops', agentId: builder.id })
    await engine.dispatchRpc('todo-action', { todoId: cPauseA.id, action: 'start_build' })
    const runPauseA = runs[runs.length - 1]
    await engine.dispatchRpc('todo-action', { todoId: cPauseB.id, action: 'start_build' })
    const runPauseB = runs[runs.length - 1]
    assert.equal(engine.db.getTodo(cPauseA.id).phase, 'building')
    assert.equal(engine.db.getTodo(cPauseB.id).phase, 'building')

    // Card B fails once with quota exhaustion -> opens agent-level quota pause for builder
    rt.sessions.get(runPauseB.sessionId).is_running = false
    await engine.handleRuntimeEvent({ type: 'chat.run.failed', data: { session_id: runPauseB.sessionId, run_id: runPauseB.runId, error: 'HTTP 429: monthly quota exhausted' } })
    const runsBeforeIntPause = runs.length

    // Chief calls interrupt=true on Card A while builder is quota-paused -> stops A and parks in queued (NO immediate rt.run!)
    const intPauseRes = await engine.orchestrator.messageTodo({ todoId: cPauseA.id, note: '暂停期间打断并纠偏', caller: 'chief', interrupt: true })
    assert.equal(intPauseRes.ok, true)
    assert.equal(intPauseRes.interrupted, true)
    assert.equal(intPauseRes.queued, true, 'interrupt=true queued because builder is quota-paused')
    assert.equal(intPauseRes.runId, '', 'no run started while builder is quota-paused')
    assert.equal(engine.db.getTodo(cPauseA.id).phase, 'queued', 'card moved to queued')
    assert.equal(runs.length, runsBeforeIntPause, 'did NOT bypass quota pause to invoke rt.run')
    assert.ok(engine.db.getTodo(cPauseA.id).timeline.some(t => /转入排队/.test(t.event)), 'timeline accurately reflects queued status')
    assert.equal(runPauseA.sessionId, intPauseRes.sessionId)

    // Lifting quota pause drains the queued interrupt correction automatically!
    await engine.dispatchRpc('resume-quota-pause', { agentId: builder.id })
    assert.equal(engine.db.getTodo(cPauseA.id).phase, 'building', 'queued interrupt resumed cleanly once quota pause lifted')
    const resumedA = runs.slice(runsBeforeIntPause).find(r => r.sessionId === runPauseA.sessionId)
    assert.ok(resumedA, 'Card A resumed in its live session once quota pause lifted')
    assert.match(resumedA.prompt, /暂停期间打断并纠偏/)
  } finally {
    engine.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})
