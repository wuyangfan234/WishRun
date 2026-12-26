// @tier integration @area merge todos cards engine
// Todo #27 tests: real model config application + fallback, non-code card semantics (question/content/deploy),
// merge safety valves (confirmUnreviewedMerge + stall watchdog), skill ledger, and backward-compatible DB schema.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcpAdapter, modelMatchesTarget, normalizeModelTarget } from '../src/harness/acp/adapter.mjs'
import { createSessionRuntime, applyModelConfig } from '../src/session-runtime.mjs'
import {
  SKILL_INDEX_HEADING,
  SKILL_WRITE_RULE,
  buildWorkerPrompt,
  classifyModelFailure,
  createCoreEngine,
  gitExec,
  isCodeKind,
  isNoCodeKind,
  isOpsKind,
  isTextDeliverableKind,
  judgeTextDeliverable,
  listTeamSkills,
  listWorktreeSkills,
  normalizeTodoKind,
  openCoreDb,
  parseSkillFrontmatter,
  skillsChangedBetween,
  skillsMergedTimelineText,
} from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const quiet = { info() {}, warn() {}, error() {} }

async function waitFor(predicate, timeoutMs = 8000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, stepMs))
  }
  throw new Error('waitFor timed out')
}

async function initTempGitRepo(baseDir) {
  const repoDir = join(baseDir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@infinite-code.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Infinite CI'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'app.mjs'), 'export const v = 1\n')
  writeFileSync(join(repoDir, 'check.mjs'), 'console.log("ok")\n')
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'initial commit'], { cwd: repoDir })
  return repoDir
}

function fakeManifest({ id, engine, env = {} }) {
  return {
    id,
    name: id,
    launch: { command: process.execPath, args: [FAKE_AGENT], env },
    _meta: {
      'infinite-code': {
        engine,
        protocol: 'acp',
        acpProtocolVersion: 1,
        mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false },
        permission: 'allow',
        capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: false },
      },
    },
  }
}

// ── 1. Model configuration really takes effect + fallback ────────────────────────────────────────────────────

test('model config: hermes ACP adapter switches model via /model + readback + reasoning_effort without polluting transcript', async () => {
  const modelsEnv = JSON.stringify({
    currentModelId: 'custom:example:default-model',
    currentEffort: 'medium',
    availableModels: [
      { modelId: 'custom:example:default-model', name: 'Default' },
      { modelId: 'custom:example:deepseek-v4', name: 'DeepSeek V4' },
    ],
  })
  const adapter = createAcpAdapter({
    manifest: fakeManifest({
      id: 'hermes-acp',
      engine: 'hermes',
      env: {
        FAKE_ACP_MODELS: modelsEnv,
        FAKE_ACP_SLASH_MODEL: '1',
        FAKE_ACP_EFFORT: '1',
        FAKE_ACP_REJECT_MODEL: 'broken-model',
        FAKE_ACP_MISMATCH_MODEL: 'sticky-model',
      },
    }),
    log: quiet,
  })
  const emittedTexts = []
  adapter.onUpdate(ev => {
    if (ev.type === 'text.delta') emittedTexts.push(ev.text)
  })
  try {
    await adapter.createSession({ sessionId: 's1', cwd: process.cwd(), mcpServers: [] })
    assert.equal(adapter.getSessionModel('s1').currentModelId, 'custom:example:default-model')

    // Valid switch + effort
    const okRes = await adapter.setModel('s1', {
      provider: 'custom:example',
      model: 'deepseek-v4',
      effort: 'high',
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.unsupported, false)
    assert.equal(okRes.rejected, false)
    assert.equal(okRes.currentModelId, 'custom:example:deepseek-v4')
    assert.equal(okRes.currentEffort, 'high')
    assert.equal(okRes.effort.ok, true)
    assert.deepEqual(emittedTexts, [], '/model internal slash reply must not leak into external transcript')

    // Rejected switch (ModelRejected / model_resolution_failed)
    const rejRes = await adapter.setModel('s1', { provider: 'custom:example', model: 'broken-model' })
    assert.equal(rejRes.ok, false)
    assert.equal(rejRes.unsupported, false)
    assert.equal(rejRes.rejected, true)
    assert.match(rejRes.reason, /ModelRejected|model_resolution_failed/i)
    assert.equal(classifyModelFailure(rejRes.reason).switchable, true)

    // Readback mismatch (agent claims ok but currentModelId did not move)
    const misRes = await adapter.setModel('s1', { provider: 'custom:example', model: 'sticky-model' })
    assert.equal(misRes.ok, false)
    assert.equal(misRes.rejected, true)
    assert.match(misRes.reason, /回读不一致/)
    assert.equal(classifyModelFailure(misRes.reason).switchable, true)
  } finally {
    await adapter.dispose()
  }
})

test('model config: codex-acp / claude-acp without /model and effort honestly report unsupported without faking success', async () => {
  const codexAdapter = createAcpAdapter({
    manifest: fakeManifest({
      id: 'codex-acp',
      engine: 'codex',
      env: {
        FAKE_ACP_MODELS: JSON.stringify({
          currentModelId: 'gpt-6.2-sol[medium]',
          availableModels: [{ modelId: 'gpt-6.2-sol[medium]', name: 'Sol' }],
        }),
      },
    }),
    log: quiet,
  })
  try {
    await codexAdapter.createSession({ sessionId: 'c1', cwd: process.cwd(), mcpServers: [] })
    const res = await codexAdapter.setModel('c1', { provider: 'openai', model: 'gpt-6.2-astra', effort: 'high' })
    assert.equal(res.ok, false)
    assert.equal(res.unsupported, true)
    assert.equal(res.rejected, false)
    assert.match(res.reason, /不支持/)
    assert.equal(res.effort.unsupported, true)
    assert.match(res.effort.reason, /^effort \w+ 未生效（.+ 未提供 reasoning_effort 控制面）$/)

    const applied = await applyModelConfig(codexAdapter, 'c1', { provider: 'openai', model: 'gpt-6.2-astra', effort: 'high' })
    assert.equal(applied.applied, false)
    assert.equal(applied.unsupported, true)
    assert.equal(applied.effortStatus, 'unsupported')
  } finally {
    await codexAdapter.dispose()
  }
})

test('model config: orchestrator falls back along modelConfigs when primary model switch is rejected and exposes actual model in get-todo-detail', async () => {
  const rootDir = makeTempRoot('ic-27-model-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  const hermesAdapter = createAcpAdapter({
    manifest: fakeManifest({
      id: 'hermes-acp',
      engine: 'hermes',
      env: {
        FAKE_ACP_MODELS: JSON.stringify({
          currentModelId: 'custom:example:default-m0',
          availableModels: [
            { modelId: 'custom:example:default-m0', name: 'M0' },
            { modelId: 'custom:example:good-backup-m2', name: 'M2' },
          ],
        }),
        FAKE_ACP_SLASH_MODEL: '1',
        FAKE_ACP_REJECT_MODEL: 'bad-primary-m1',
        // Note: FAKE_ACP_EFFORT omitted → effort is honestly unsupported!
      },
    }),
    log: quiet,
  })
  const adapters = new Map([['hermes', hermesAdapter]])
  let engine = null
  let runtime = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, adapters, defaultHarness: 'hermes-acp', log: quiet })

    const agent = engine.db.saveAgent({
      id: 'agent-hermes-fo',
      name: 'Hermes主程',
      role: 'builder',
      harness: 'hermes-acp',
      autoFallback: true,
      modelConfigs: [
        { id: 'cfg-bad', label: '损坏首选', harness: 'hermes-acp', provider: 'custom:example', model: 'bad-primary-m1', effort: 'high' },
        { id: 'cfg-good', label: '健康备选', harness: 'hermes-acp', provider: 'custom:example', model: 'good-backup-m2', effort: 'high' },
      ],
    })
    const { project } = await engine.dispatchRpc('add-project', { name: 'p-model', repoPath: repoDir, ownerAgentId: agent.id })
    const { todo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '验证模型切换备选链',
      kind: 'content',
      spec: '请输出超过 40 字的完整内容回复以便通过文本交付判定。',
      agentId: agent.id,
    })
    await engine.orchestrator.startBuild({ todoId: todo.id })

    await waitFor(() => {
      const t = engine.db.getTodo(todo.id)
      return t.phase === 'review' && t.activeConfigId === 'cfg-good'
    }, 10000)

    const detail = await engine.orchestrator.getTodoDetail({ todoId: todo.id })
    assert.equal(detail.todo.activeConfigId, 'cfg-good')
    assert.equal(detail.todo.modelState?.actualModelId, 'custom:example:good-backup-m2')
    assert.equal(detail.todo.modelState?.effortStatus, 'unsupported')
    assert.ok(detail.todo.timeline.some(e => e.event.includes('custom:example:good-backup-m2')), 'timeline records actual model')
    assert.ok(detail.todo.timeline.some(e => /effort high 未生效（[^（）]+ 未提供 reasoning_effort 控制面）/.test(e.event)), 'timeline honestly records unsupported effort')

    const cooldowns = engine.db.listCooldownsForAgent(agent.id)
    assert.ok(cooldowns.some(c => c.configId === 'cfg-bad' && c.category === 'model_unavailable'))
  } finally {
    engine?.dispose()
    runtime?.close()
    await hermesAdapter.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

// ── 2. Non-code card semantics (question / content / deploy) ─────────────────────────────────────────────────

test('text deliverable judge: enforces too_short, intent_tail, no_evidence, and no_deploy_proof', () => {
  assert.equal(judgeTextDeliverable({ text: '太短了', kind: 'question', toolCalls: 1 }).reason, 'too_short')
  assert.equal(
    judgeTextDeliverable({
      text: '我已经初步看完了项目目录和配置文件结构，目前确认问题在核心模块里，接下来我会继续阅读代码并给出最终结论。',
      kind: 'question',
      toolCalls: 1,
    }).reason,
    'intent_tail',
  )
  assert.equal(
    judgeTextDeliverable({
      text: '经过全面分析我认为这套架构整体上比较清晰，各层之间职责分明，后续只要按部就班推进即可满足业务目标，没有发现明显障碍。',
      kind: 'question',
      toolCalls: 0,
    }).reason,
    'no_evidence',
  )
  // content allows prose without tool calls or file refs
  assert.equal(
    judgeTextDeliverable({
      text: '经过全面分析我认为这套架构整体上比较清晰，各层之间职责分明，后续只要按部就班推进即可满足业务目标，没有发现明显障碍。',
      kind: 'content',
      toolCalls: 0,
    }).ok,
    true,
  )
  // question passes with concrete file reference
  assert.equal(
    judgeTextDeliverable({
      text: '核查 src/core/orchestrator.mjs 后确认：非代码卡不建 worktree，构建完成后直接走文本交付判定逻辑并记录在时间线中。',
      kind: 'question',
      toolCalls: 0,
    }).ok,
    true,
  )
  // deploy rejects conditional/future phrasing without proof
  assert.equal(
    judgeTextDeliverable({
      text: '已整理发布清单（见 scripts/deploy.sh），等健康检查通过后再切流量上线，目前尚未执行实际部署动作。',
      kind: 'deploy',
      toolCalls: 1,
    }).reason,
    'no_deploy_proof',
  )
  // deploy passes with concrete command output / HTTP 200
  assert.equal(
    judgeTextDeliverable({
      text: '已完成发布脚本执行并完成线上验证：\n```\n$ curl -sf http://127.0.0.1:47100/api/system/info\nHTTP/1.1 200 OK {"ok":true}\n```\n健康检查已通过。',
      kind: 'deploy',
      toolCalls: 1,
    }).ok,
    true,
  )
})

test('non-code cards: question skips worktree and rejects insufficient reply; deploy enforces human redline unless disabled', async () => {
  const rootDir = makeTempRoot('ic-27-noncode-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  let replyToSend = '短回复'
  const mockAdapter = {
    id: 'mock-hermes',
    listeners: new Set(),
    onUpdate(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId) {
      for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: replyToSend })
      return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20, isEstimated: false } }
    },
    async cancel() {},
  }
  const adapters = new Map([['hermes', mockAdapter]])
  let engine = null
  let runtime = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, adapters, defaultHarness: 'hermes-acp', log: quiet })
    const builder = engine.db.saveAgent({ id: 'ag-q', name: '调研员', role: 'builder', harness: 'hermes-acp' })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'p-noncode',
      repoPath: repoDir,
      testCommand: 'exit 1', // must NOT run for non-code cards
      ownerAgentId: builder.id,
    })
    assert.equal(project.requireHumanForDeploy, true)

    // 1. question card: insufficient reply stays in building, no worktree created
    const { todo: qTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '调研非代码交付',
      kind: 'question',
      agentId: builder.id,
    })
    await engine.orchestrator.startBuild({ todoId: qTodo.id })
    await waitFor(() => engine.db.getTodo(qTodo.id).deliverable?.delivered === false)
    const afterShort = engine.db.getTodo(qTodo.id)
    assert.equal(afterShort.phase, 'review', 'insufficient reply parks visibly in review with delivered=false')
    assert.equal(afterShort.worktreePath, '', 'question card must NOT create worktree')
    assert.equal(afterShort.deliverable.reason, 'too_short')
    await assert.rejects(() => engine.orchestrator.completeTodo({ todoId: qTodo.id }), /充分性判定/)

    // Now send substantive reply with concrete file reference
    replyToSend = '核查 app.mjs 与 check.mjs 完毕：当前导出常量 v = 1，测试脚本打印 ok 并返回退出码 0，结论已完整确认。'
    await engine.orchestrator.messageTodo({ todoId: qTodo.id, note: '请补充完整结论与依据' })
    await waitFor(() => engine.db.getTodo(qTodo.id).phase === 'review' && engine.db.getTodo(qTodo.id).deliverable?.delivered === true)
    const afterGood = engine.db.getTodo(qTodo.id)
    assert.equal(afterGood.deliverable.delivered, true)
    assert.equal(afterGood.worktreePath, '')
    await engine.orchestrator.completeTodo({ todoId: qTodo.id })
    assert.equal(engine.db.getTodo(qTodo.id).phase, 'done')

    // 2. deploy card: default gateOwner=human blocks Chief run_build & merge_build
    const { todo: dTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '发布新版本',
      kind: 'deploy',
      agentId: builder.id,
    })
    const detailBefore = await engine.orchestrator.getTodoDetail({ todoId: dTodo.id })
    assert.equal(detailBefore.todo.gateOwner, 'human')
    await assert.rejects(
      () => engine.orchestrator.startBuild({ todoId: dTodo.id, caller: 'chief' }),
      /部署类任务必须由用户放行/,
    )
    await assert.rejects(
      () => engine.orchestrator.mergeBuild({ todoId: dTodo.id, caller: 'chief' }),
      /部署类任务必须由用户放行/,
    )

    // User approves deploy redline and executes
    await engine.orchestrator.approveDeploy({ todoId: dTodo.id, note: '允许发布' })
    replyToSend = '已执行部署命令并完成校验：\n```\n$ systemctl status app\nHTTP/1.1 200 OK\n```\n服务运行正常。'
    await engine.orchestrator.startBuild({ todoId: dTodo.id, caller: 'chief' })
    await waitFor(() => engine.db.getTodo(dTodo.id).phase === 'review')
    assert.equal(engine.db.getTodo(dTodo.id).worktreePath, '')
    await engine.orchestrator.completeTodo({ todoId: dTodo.id, caller: 'user' })
    assert.equal(engine.db.getTodo(dTodo.id).phase, 'done')

    // Project can explicitly disable requireHumanForDeploy
    engine.db.updateProject(project.id, { requireHumanForDeploy: false })
    const { todo: dTodo2 } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '免人工放行部署',
      kind: 'deploy',
      agentId: builder.id,
    })
    assert.equal((await engine.orchestrator.getTodoDetail({ todoId: dTodo2.id })).todo.gateOwner, 'chief')
    await engine.orchestrator.startBuild({ todoId: dTodo2.id, caller: 'chief' })
    await waitFor(() => engine.db.getTodo(dTodo2.id).phase === 'review')
  } finally {
    engine?.dispose()
    runtime?.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

// ── 3. Merge safety valves (confirmUnreviewedMerge + Stall Watchdog) ─────────────────────────────────────────

test('merge safety valve: confirmUnreviewedMerge blocks Chief unreviewed merge and requires user confirmation', async () => {
  const rootDir = makeTempRoot('ic-27-merge-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  const mockAdapter = {
    id: 'mock-code',
    listeners: new Set(),
    onUpdate(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
    async createSession({ sessionId, cwd }) {
      this._cwd = cwd
      return { sessionId }
    },
    async prompt(sessionId, text) {
      if (String(text || '').includes('VERDICT:')) {
        for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: 'VERDICT: APPROVED\nLGTM' })
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 10, isEstimated: false } }
      }
      writeFileSync(join(this._cwd, 'app.mjs'), 'export const v = 99\n')
      for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: 'Updated app.mjs to v=99.' })
      return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 10, isEstimated: false } }
    },
    async cancel() {},
  }
  const adapters = new Map([['hermes', mockAdapter]])
  let engine = null
  let runtime = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, adapters, defaultHarness: 'hermes-acp', log: quiet })

    // Remove reviewer so card lands in `review` without an APPROVED review
    engine.db.deleteAgent('agent-reviewer')
    engine.db.deleteAgent('agent-builder')
    const builder = engine.db.saveAgent({ id: 'ag-only', name: '唯一主程', role: 'builder', harness: 'hermes-acp' })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'p-valve',
      repoPath: repoDir,
      testCommand: 'node check.mjs',
      ownerAgentId: builder.id,
    })
    const { todo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '未审查合入安全阀测试',
      kind: 'code',
      agentId: builder.id,
    })
    await engine.orchestrator.startBuild({ todoId: todo.id })
    await waitFor(() => engine.db.getTodo(todo.id).phase === 'review')
    // Clear any auto-triggered review if chief was picked as fallback reviewer
    engine.db.updateTodo(todo.id, { review: null, reviewSha: '' })

    assert.equal(engine.db.getSettings().confirmUnreviewedMerge, true)
    // Chief cannot merge unreviewed code card
    await assert.rejects(
      () => engine.orchestrator.mergeBuild({ todoId: todo.id, caller: 'chief' }),
      /confirmUnreviewedMerge/,
    )
    // User first click records unreviewedMergeAskSha and asks confirmation
    await assert.rejects(
      () => engine.orchestrator.mergeBuild({ todoId: todo.id, caller: 'user' }),
      /再次确认/,
    )
    assert.ok(engine.db.getTodo(todo.id).unreviewedMergeAskSha.length >= 7)
    // User second click on same HEAD succeeds!
    const merged = await engine.orchestrator.mergeBuild({ todoId: todo.id, caller: 'user' })
    assert.equal(merged.ok, true)
    assert.equal(merged.todo.phase, 'done')
  } finally {
    engine?.dispose()
    runtime?.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('stall watchdog: soft warn, heartbeat ignored, open tool 2x heal, stop confirmation required, and global cooldown', async () => {
  const rootDir = makeTempRoot('ic-27-watchdog-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  let now = 1_700_000_000_000
  let stopBehavior = 'confirm' // 'confirm' | 'hang' | 'reject'
  const stoppedSessions = []
  const fakeRuntime = {
    sessions: new Map(),
    createSession({ title, agent, cwd }) {
      const id = `sess-${this.sessions.size + 1}`
      this.sessions.set(id, { id, title, agent, cwd, is_running: true, last_activity_at: now, open_tools: 0 })
      return this.sessions.get(id)
    },
    getSession(id) { return this.sessions.get(id) || null },
    setSessionModelConfig() {},
    run(id) { return { status: 'accepted', session_id: id, run_id: `run-${id}` } },
    async stop(id) {
      stoppedSessions.push(id)
      if (stopBehavior === 'hang') return new Promise(() => {})
      if (stopBehavior === 'reject') return { ok: false, error: 'host refused stop' }
      const s = this.sessions.get(id)
      if (s) s.is_running = false
      return { ok: true, stopped: true }
    },
    messages() { return { messages: [] } },
  }

  let engine = null
  try {
    engine = createCoreEngine({
      dataDir,
      workspaceDir: repoDir,
      runtime: fakeRuntime,
      defaultHarness: 'hermes-acp',
      clock: () => now,
      stallStopTimeoutMs: 80,
      log: quiet,
    })
    engine.db.updateSettings({
      maxConcurrentBuilds: 4,
      buildStallWatchdog: true,
      buildStallWarnMs: 60_000, // 1 min
      buildStallHealMs: 180_000, // 3 min
      buildStallCooldownMs: 120_000, // 2 min
    })
    const builder = engine.db.saveAgent({ id: 'ag-wd', name: 'WD主程', role: 'builder', harness: 'hermes-acp' })
    const { project } = await engine.dispatchRpc('add-project', { name: 'p-wd', repoPath: repoDir, ownerAgentId: builder.id })
    const { todo: t1 } = await engine.orchestrator.createTodo({ projectId: project.id, title: '卡1', kind: 'code', agentId: builder.id })
    const { todo: t2 } = await engine.orchestrator.createTodo({ projectId: project.id, title: '卡2', kind: 'code', agentId: builder.id })

    const r1 = await engine.orchestrator.startBuild({ todoId: t1.id })
    const r2 = await engine.orchestrator.startBuild({ todoId: t2.id })

    // Heartbeat events after 70s must NOT reset silence
    now += 70_000
    await engine.handleRuntimeEvent({ type: 'status.update', data: { session_id: r1.sessionId } })
    await engine.handleRuntimeEvent({ type: 'thinking.delta', data: { session_id: r1.sessionId } })
    const w1 = await engine.tickWatchdog(now)
    assert.deepEqual(w1.warned.sort(), [t1.id, t2.id].sort())
    assert.equal(w1.healed.length, 0)
    assert.equal(engine.db.getTodo(t1.id).phase, 'building', 'soft warn never stops or moves card')
    const snap = engine.orchestrator.getStateSnapshot()
    assert.equal(snap.todos.find(x => x.id === t1.id).stall.suspicious, true)

    // Open tool on t2 doubles its heal threshold (3m -> 6m) and refreshes activity
    await engine.handleRuntimeEvent({ type: 'chat.tool.started', data: { session_id: r2.sessionId, call_id: 'tc1' } })
    assert.equal((await engine.orchestrator.getTodoDetail({ todoId: t2.id })).todo.stall.suspicious, false)

    // Advance past t1's hard heal (total 200s > 180s), but simulate unconfirmed stop (hangs > 80ms)
    stopBehavior = 'hang'
    now += 130_000
    const w2 = await engine.tickWatchdog(now)
    assert.equal(w2.healed.length, 0)
    assert.equal(engine.db.getTodo(t1.id).phase, 'building', 'unconfirmed stop must NOT move card')
    assert.ok(engine.db.getTodo(t1.id).timeline.some(e => e.event.includes('宿主未确认已停止，保留运行状态')))

    // Close tool on t2 and advance so BOTH t1 and t2 are past hard heal, now with confirmed stop
    await engine.handleRuntimeEvent({ type: 'chat.tool.completed', data: { session_id: r2.sessionId, call_id: 'tc1' } })
    now += 200_000
    stopBehavior = 'confirm'
    const w3 = await engine.tickWatchdog(now)
    assert.equal(w3.healed.length, 1, 'global cooldown heals at most 1 card per pass')
    assert.equal(w3.skipped.some(s => s.reason === 'cooldown'), true)
    assert.equal(engine.db.getTodo(w3.healed[0]).phase, 'todo', 'healed building card returns to todo')
    assert.ok(engine.db.getTodo(w3.healed[0]).worktreePath, 'worktree is preserved on heal')

    // Within cooldown window (60s < 120s), remaining card is still skipped
    now += 60_000
    const w4 = await engine.tickWatchdog(now)
    assert.equal(w4.healed.length, 0)
    assert.equal(w4.skipped.some(s => s.reason === 'cooldown'), true)

    // After cooldown expires (+70s -> 130s > 120s), second card heals
    now += 70_000
    const w5 = await engine.tickWatchdog(now)
    assert.equal(w5.healed.length, 1)
  } finally {
    engine?.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

// ── 4. Skill ledger + worker prompt injection + merge timeline + getSystemConfig / diagnostics ───────────────

test('skill ledger: read-only git indexing, origin card tracing, worker prompt injection, and merge timeline', async () => {
  const rootDir = makeTempRoot('ic-27-skills-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  // Add a committed team skill on main with card #12 in subject
  const skillDir = join(repoDir, '.agents', 'skills', 'release-check')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: release-check\ndescription: Verify release artifacts before tagging\n---\n\n# Body\n',
  )
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'feat(#12): add release-check skill'], { cwd: repoDir })

  // Add an UNCOMMITTED working-tree skill (must NOT appear in listTeamSkills, MUST appear in listWorktreeSkills)
  const dirtyDir = join(repoDir, '.agents', 'skills', 'wip-only')
  mkdirSync(dirtyDir, { recursive: true })
  writeFileSync(join(dirtyDir, 'SKILL.md'), '---\nname: wip-only\ndescription: Uncommitted local skill\n---\n')

  try {
    assert.deepEqual(
      parseSkillFrontmatter('---\nname: "demo"\ndescription: \'hello world\'\n---\nbody'),
      { name: 'demo', description: 'hello world' },
    )

    const team = await listTeamSkills(repoDir, 'main')
    assert.equal(team.error, '')
    assert.equal(team.skills.length, 1, 'listTeamSkills reads git refs only, ignoring uncommitted working-tree skills')
    assert.equal(team.skills[0].name, 'release-check')
    assert.equal(team.skills[0].sourceCard, 12)
    assert.match(team.skills[0].sourceCommit, /^[0-9a-f]{12}$/)

    const wt = listWorktreeSkills(repoDir)
    assert.equal(wt.skills.length, 2)

    const prompt = buildWorkerPrompt({
      todo: { number: 1, title: 'Demo', kind: 'code', worktreePath: repoDir, branchName: 'feat/1' },
      project: { name: 'demo', repoPath: repoDir },
      skills: wt.skills,
    })
    assert.ok(prompt.includes(SKILL_INDEX_HEADING))
    assert.ok(prompt.includes('release-check'))
    assert.ok(prompt.includes(SKILL_WRITE_RULE))

    // Verify getSystemConfig and getDiagnostics expose teamSkills
    const engine = createCoreEngine({ dataDir, workspaceDir: repoDir, defaultHarness: 'hermes-acp', log: quiet })
    try {
      await engine.dispatchRpc('add-project', { name: 'p-skills', repoPath: repoDir, defaultBranch: 'main' })
      const sysCfg = await engine.orchestrator.getSystemConfig()
      assert.equal(sysCfg.teamSkills.length, 1)
      assert.equal(sysCfg.teamSkills[0].skills[0].name, 'release-check')
      const diag = await engine.dispatchRpc('get-diagnostics')
      assert.equal(diag.teamSkills.length, 1)
      assert.equal(diag.teamSkills[0].skills[0].sourceCard, 12)
    } finally {
      engine.dispose()
    }

    // Verify skillsChangedBetween & skillsMergedTimelineText
    const beforeSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()
    await gitExec(['add', '-A'], { cwd: repoDir })
    await gitExec(['commit', '-m', 'feat(#19): promote wip-only skill'], { cwd: repoDir })
    const afterSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()
    const changed = await skillsChangedBetween(repoDir, beforeSha, afterSha)
    assert.deepEqual(changed, ['wip-only'])
    assert.match(skillsMergedTimelineText('main', changed), /本卡带入 1 个技能进 main：wip-only/)
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
})

// ── 5. Backward-compatible SQLite ensureColumn migration ─────────────────────────────────────────────────────

test('db migration: openCoreDb upgrades pre-existing sqlite schema in place via ensureColumn without data loss', () => {
  const rootDir = makeTempRoot('ic-27-dbmig-')
  const dbPath = join(rootDir, 'infinite-code.sqlite')
  const legacy = new DatabaseSync(dbPath)
  try {
    // Simulate a pre-#27 database without the newly added columns
    legacy.exec(`
      CREATE TABLE settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        chief_agent_id TEXT NOT NULL DEFAULT 'agent-chief',
        max_concurrent_builds INTEGER NOT NULL DEFAULT 2,
        default_harness TEXT NOT NULL DEFAULT 'hermes-acp',
        default_clone_root TEXT NOT NULL DEFAULT '',
        charter TEXT NOT NULL DEFAULT '',
        memory_enabled INTEGER NOT NULL DEFAULT 1,
        onboarding_completed INTEGER NOT NULL DEFAULT 0,
        retention_days INTEGER NOT NULL DEFAULT 30,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO settings VALUES (1, 'agent-chief', 3, 'hermes-acp', '', 'keep-me', 1, 1, 45, 1000);
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT '',
        accent TEXT NOT NULL DEFAULT '#3b82f6', description TEXT NOT NULL DEFAULT '',
        repo_path TEXT NOT NULL DEFAULT '', github_repo TEXT NOT NULL DEFAULT '',
        remote_url TEXT NOT NULL DEFAULT '', default_branch TEXT NOT NULL DEFAULT 'main',
        test_command TEXT NOT NULL DEFAULT '', owner_agent_id TEXT NOT NULL DEFAULT '',
        reviewer_agent_id TEXT NOT NULL DEFAULT '', auto_dispatch INTEGER NOT NULL DEFAULT 1,
        auto_answer_routine INTEGER NOT NULL DEFAULT 0, auto_merge_after_review INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO projects VALUES ('p-old', 'legacy', 'Legacy', '#3b82f6', '', '', '', '', 'main', '', '', '', 1, 0, 0, 1000, 1000);
      CREATE TABLE topics (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '',
        chief_agent_id TEXT NOT NULL DEFAULT 'agent-chief', session_id TEXT NOT NULL DEFAULT '',
        active_config_id TEXT NOT NULL DEFAULT '', autopilot INTEGER NOT NULL DEFAULT 0,
        brief_json TEXT NOT NULL DEFAULT '{}', waiting_json TEXT, running INTEGER NOT NULL DEFAULT 0,
        active_run_id TEXT NOT NULL DEFAULT '', last_message_at INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE todos (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, number INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL, spec TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'code',
        phase TEXT NOT NULL DEFAULT 'todo', topic_id TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL DEFAULT '', reviewer_agent_id TEXT NOT NULL DEFAULT '',
        active_config_id TEXT NOT NULL DEFAULT '', session_id TEXT NOT NULL DEFAULT '',
        review_session_id TEXT NOT NULL DEFAULT '', worktree_path TEXT NOT NULL DEFAULT '',
        branch_name TEXT NOT NULL DEFAULT '', base_branch TEXT NOT NULL DEFAULT 'main',
        base_sha TEXT NOT NULL DEFAULT '', review_sha TEXT NOT NULL DEFAULT '',
        merge_commit_sha TEXT NOT NULL DEFAULT '', plan_json TEXT, acceptance_json TEXT NOT NULL DEFAULT '[]',
        question_json TEXT, diffs_json TEXT NOT NULL DEFAULT '[]', diff_stat_json TEXT NOT NULL DEFAULT '{}',
        test_gate_json TEXT, review_json TEXT, timeline_json TEXT NOT NULL DEFAULT '[]',
        build_chat_json TEXT NOT NULL DEFAULT '[]', tags_json TEXT NOT NULL DEFAULT '[]',
        last_error TEXT NOT NULL DEFAULT '', rework_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `)
  } finally {
    legacy.close()
  }

  const db = openCoreDb({ dataDir: rootDir })
  try {
    const s = db.getSettings()
    assert.equal(s.charter, 'keep-me')
    assert.equal(s.maxConcurrentBuilds, 3)
    assert.equal(s.confirmUnreviewedMerge, true)
    assert.equal(s.buildStallWatchdog, true)
    assert.equal(s.buildStallWarnMs, 600_000)

    const p = db.getProject('p-old')
    assert.equal(p.name, 'legacy')
    assert.equal(p.requireHumanForDeploy, true)
  } finally {
    db.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

// ── 6. Regression tests for migrated kinds (feature/bug/research/ops) & custom:<provider>/model slash syntax ──

test('migrated kinds: feature/bug run code worktree+gate+review+merge; research/ops run non-code deliverable judge', async () => {
  assert.equal(isCodeKind('code'), true)
  assert.equal(isCodeKind('feature'), true)
  assert.equal(isCodeKind('bug'), true)
  assert.equal(isCodeKind('research'), false)
  assert.equal(isCodeKind('ops'), false)
  assert.equal(normalizeTodoKind('feature'), 'code')
  assert.equal(normalizeTodoKind('bug'), 'code')
  assert.equal(normalizeTodoKind('research'), 'research')
  assert.equal(normalizeTodoKind('ops'), 'ops')
  assert.equal(isTextDeliverableKind('research'), true)
  assert.equal(isOpsKind('ops'), true)
  assert.equal(isNoCodeKind('research'), true)
  assert.equal(isNoCodeKind('ops'), true)

  const rootDir = makeTempRoot('ic-27-kinds-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  let nextNonCodeReply = '简短占位'
  const mockAdapter = {
    id: 'mock-kinds',
    listeners: new Set(),
    onUpdate(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
    async createSession({ sessionId, cwd }) {
      this._cwds = this._cwds || new Map()
      this._cwds.set(sessionId, cwd)
      return { sessionId }
    },
    async prompt(sessionId, text) {
      const promptText = String(text || '')
      if (promptText.includes('VERDICT:')) {
        for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: 'VERDICT: APPROVED\nChecks out.' })
        return { stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 8, isEstimated: false } }
      }
      if (promptText.includes('非代码') || promptText.includes('运维任务') || promptText.includes('调研 / 问答')) {
        for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: nextNonCodeReply })
        return { stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 12, isEstimated: false } }
      }
      const cwd = this._cwds.get(sessionId)
      writeFileSync(join(cwd, 'app.mjs'), `export const v = ${Date.now()}\n`)
      for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: 'Modified app.mjs and passed check.mjs.' })
      return { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 12, isEstimated: false } }
    },
    async cancel() {},
  }
  const adapters = new Map([['hermes', mockAdapter]])
  let runtime = null
  let engine = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, adapters, defaultHarness: 'hermes-acp', log: quiet })

    const builder = engine.db.saveAgent({ id: 'ag-k-build', name: '主程', role: 'builder', harness: 'hermes-acp' })
    const reviewer = engine.db.saveAgent({ id: 'ag-k-rev', name: '审查官', role: 'reviewer', harness: 'hermes-acp' })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'p-kinds',
      repoPath: repoDir,
      testCommand: 'node check.mjs',
      ownerAgentId: builder.id,
      reviewerAgentId: reviewer.id,
    })

    // db.createTodo / db.updateTodo normalize feature/bug -> code
    const apiFeature = engine.db.createTodo({ projectId: project.id, title: 'API feature', kind: 'feature' })
    assert.equal(apiFeature.kind, 'code')
    const apiUpdated = engine.db.updateTodo(apiFeature.id, { kind: 'bug' })
    assert.equal(apiUpdated.kind, 'code')

    // Simulate #26 migration rows written directly to SQLite with raw `feature` and `bug`
    for (const rawKind of ['feature', 'bug']) {
      const { todo } = await engine.orchestrator.createTodo({
        projectId: project.id,
        title: `迁移-${rawKind}-卡`,
        kind: 'code',
        agentId: builder.id,
        reviewerAgentId: reviewer.id,
      })
      const extDb = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
      try {
        extDb.prepare('UPDATE todos SET kind = ? WHERE id = ?').run(rawKind, todo.id)
      } finally {
        extDb.close()
      }
      assert.equal(engine.db.getTodo(todo.id).kind, rawKind, `raw migrated kind ${rawKind} preserved in DB`)

      await engine.orchestrator.startBuild({ todoId: todo.id })
      await waitFor(() => engine.db.getTodo(todo.id).phase === 'review')
      await engine.orchestrator.runIndependentReview({ todoId: todo.id })
      await waitFor(() => engine.db.getTodo(todo.id).phase === 'review' && engine.db.getTodo(todo.id).review?.verdict === 'APPROVED')
      const ready = engine.db.getTodo(todo.id)
      assert.ok(ready.worktreePath, `${rawKind} card must create isolated worktree`)
      assert.ok(ready.branchName, `${rawKind} card must create branch`)
      assert.equal(ready.testGate?.executed, true, `${rawKind} card must run deterministic test gate`)
      assert.equal(ready.testGate?.exitCode, 0)
      assert.equal(ready.review?.verdict, 'APPROVED', `${rawKind} card must pass independent review`)

      const merged = await engine.orchestrator.mergeBuild({ todoId: todo.id, caller: 'chief' })
      assert.equal(merged.ok, true)
      assert.equal(merged.todo.phase, 'done')
      assert.ok(merged.todo.mergeCommitSha, `${rawKind} card must merge into default branch`)
    }

    // Non-code migrated kinds: research & ops must NOT create worktree and MUST go through deliverable judge
    for (const ncKind of ['research', 'ops']) {
      const { todo } = await engine.orchestrator.createTodo({
        projectId: project.id,
        title: `迁移-${ncKind}-卡`,
        kind: ncKind,
        agentId: builder.id,
      })
      assert.equal(todo.kind, ncKind)

      // 1) Insufficient reply rejected -> parks visibly in `review` with delivered=false (cannot complete)
      nextNonCodeReply = '好的，收到。'
      await engine.orchestrator.startBuild({ todoId: todo.id })
      await waitFor(() => engine.db.getTodo(todo.id).deliverable?.checkedAt > 0)
      const rejected = engine.db.getTodo(todo.id)
      assert.equal(rejected.worktreePath, '', `${ncKind} card must not create worktree`)
      assert.equal(rejected.phase, 'review', `${ncKind} card with insufficient reply parks in review with delivered=false`)
      assert.equal(rejected.deliverable.delivered, false)
      assert.equal(rejected.deliverable.reason, 'too_short')

      // 2) Substantive reply with concrete reference passes -> deliverable.delivered=true in `review`
      nextNonCodeReply = `已完成 ${ncKind} 核验：检查了 app.mjs 与 check.mjs，执行 \`node check.mjs\` 返回 exit code 0（输出 ok），未发现异常并确认当前配置有效。`
      await engine.orchestrator.startBuild({ todoId: todo.id })
      await waitFor(() => engine.db.getTodo(todo.id).phase === 'review' && engine.db.getTodo(todo.id).deliverable?.delivered === true)
      const passed = engine.db.getTodo(todo.id)
      assert.equal(passed.worktreePath, '')
      assert.equal(passed.deliverable.delivered, true)
      if (ncKind === 'ops') {
        assert.ok(passed.timeline.some(e => e.event.includes('运维报告已通过证据校验')))
      }
    }
  } finally {
    engine?.dispose()
    runtime?.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('model config: custom:<provider>/<model> slash format (migrated agents) normalizes, switches, and matches readback', async () => {
  // Pure normalization & readback matching matrix
  const expected = {
    provider: 'custom:demo-gw',
    model: 'agy-cli/gemini-4-neon',
    displayId: 'custom:demo-gw:agy-cli/gemini-4-neon',
  }
  // #132: the endpoint is confirmed by the session's advertised choices (a Hermes named-endpoint row is named after its
  // model) or by a provider field naming it; unconfirmed, nothing is made up and the value stays whole.
  const advertised = { choices: [{ id: 'custom:demo-gw:agy-cli/gemini-4-neon', name: 'agy-cli/gemini-4-neon' }] }
  assert.deepEqual(normalizeModelTarget({ provider: '', model: 'custom:demo-gw/agy-cli/gemini-4-neon' }, advertised), expected)
  assert.deepEqual(normalizeModelTarget({ provider: '', model: 'custom:demo-gw:agy-cli/gemini-4-neon' }, advertised), expected)
  assert.deepEqual(normalizeModelTarget({ provider: 'custom', model: 'demo-gw/agy-cli/gemini-4-neon' }, advertised), expected)
  assert.deepEqual(normalizeModelTarget({ provider: 'custom:demo-gw', model: 'agy-cli/gemini-4-neon' }), expected)
  assert.deepEqual(normalizeModelTarget({ provider: 'custom:demo-gw', model: 'custom:demo-gw/agy-cli/gemini-4-neon' }), expected)
  assert.deepEqual(normalizeModelTarget({ provider: 'demo-gw', model: 'custom:demo-gw/agy-cli/gemini-4-neon' }), expected)
  for (const model of ['custom:demo-gw/agy-cli/gemini-4-neon', 'custom:demo-gw:agy-cli/gemini-4-neon']) {
    assert.deepEqual(normalizeModelTarget({ provider: '', model }), { provider: '', model, displayId: model }, `${model} unconfirmed`)
  }
  assert.deepEqual(normalizeModelTarget({ provider: 'custom', model: 'demo-gw/agy-cli/gemini-4-neon' }),
    { provider: 'custom', model: 'demo-gw/agy-cli/gemini-4-neon', displayId: 'custom:demo-gw/agy-cli/gemini-4-neon' })
  // Must NOT falsely match duplicated provider prefix!
  assert.equal(
    modelMatchesTarget('custom:demo-gw:demo-gw/agy-cli/gemini-4-neon', { provider: '', model: 'custom:demo-gw/agy-cli/gemini-4-neon' }, advertised),
    false,
  )
  assert.equal(
    modelMatchesTarget('custom:demo-gw:agy-cli/gemini-4-neon', { provider: '', model: 'custom:demo-gw/agy-cli/gemini-4-neon' }, advertised),
    true,
  )
  assert.equal(
    modelMatchesTarget('custom:demo-gw:agy-cli/gemini-4-neon', { provider: '', model: 'custom:demo-gw/agy-cli/gemini-4-neon' }),
    false, 'unconfirmed, the legacy slash spelling is not read as endpoint demo-gw',
  )
  assert.equal(
    modelMatchesTarget('custom:demo-gw/agy-cli/gemini-4-neon', { provider: 'custom:demo-gw', model: 'agy-cli/gemini-4-neon' }),
    true,
  )

  // End-to-end ACP adapter + applyModelConfig switch with empty provider + slash model + xhigh effort
  const modelsEnv = JSON.stringify({
    currentModelId: 'custom:example:api.minimax.cn/MiniMax-M4',
    currentEffort: 'medium',
    availableModels: [
      { modelId: 'custom:example:api.minimax.cn/MiniMax-M4', name: 'MiniMax-M4' },
      { modelId: 'custom:demo-gw:agy-cli/gemini-4-neon', name: 'Gemini 4 Neon' },
    ],
  })
  const adapter = createAcpAdapter({
    manifest: fakeManifest({
      id: 'hermes-acp',
      engine: 'hermes',
      env: {
        FAKE_ACP_MODELS: modelsEnv,
        FAKE_ACP_SLASH_MODEL: '1',
        FAKE_ACP_EFFORT: '1',
      },
    }),
    log: quiet,
  })
  try {
    await adapter.createSession({ sessionId: 's-slash', cwd: process.cwd(), mcpServers: [] })
    const applied = await applyModelConfig(adapter, 's-slash', {
      provider: '',
      model: 'custom:demo-gw/agy-cli/gemini-4-neon',
      effort: 'xhigh',
    })
    assert.equal(applied.ok, true)
    assert.equal(applied.applied, true)
    assert.equal(applied.rejected, false)
    assert.equal(applied.requestedProvider, 'custom:demo-gw')
    assert.equal(applied.requestedModel, 'custom:demo-gw:agy-cli/gemini-4-neon')
    assert.equal(applied.actualModelId, 'custom:demo-gw:agy-cli/gemini-4-neon')
    assert.equal(applied.currentEffort, 'xhigh')
    assert.equal(applied.effortStatus, 'applied')
  } finally {
    await adapter.dispose()
  }
})

// ── 7. Security & persistence regression tests (review fixes) ─────────────────────────────────────────────────

test('deploy redline bypass prevention: with_plan, confirm_plan, message_todo, answerQuestion, requestChanges, and update_todo kind swap are all blocked', async () => {
  const rootDir = makeTempRoot('ic-27-deploy-bypass-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  const promptCalls = []
  const mockAdapter = {
    id: 'mock-deploy-bypass',
    listeners: new Set(),
    onUpdate(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId, text) {
      promptCalls.push({ sessionId, text })
      for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: 'Plan ready.' })
      return { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 4, isEstimated: false } }
    },
    async cancel() {},
  }
  const adapters = new Map([['hermes', mockAdapter]])
  let runtime = null
  let engine = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, adapters, defaultHarness: 'hermes-acp', log: quiet })
    const builder = engine.db.saveAgent({ id: 'ag-dep', name: '部署主程', role: 'builder', harness: 'hermes-acp' })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'p-dep-bypass',
      repoPath: repoDir,
      ownerAgentId: builder.id,
    })
    const { todo: dTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '上线部署红线防绕过',
      kind: 'deploy',
      agentId: builder.id,
    })

    // 1) MCP run_build({ with_plan: true }) MUST be rejected (no !withPlan exemption)
    const runWithPlan = await engine.tools.get('run_build').execute({ todo_id: dTodo.id, with_plan: true })
    assert.equal(runWithPlan.ok, false, 'run_build with_plan=true must be blocked by deploy redline')
    assert.match(runWithPlan.error, /部署类任务必须由用户放行/)

    // Even if a deploy card somehow already had a session & confirm/review phase (e.g. legacy DB row),
    // confirm_plan / answerQuestion / requestChanges / message_todo MUST reject when unapproved!
    const fakeSess = runtime.createSession({ title: 'legacy deploy sess', agent: 'hermes', cwd: repoDir })
    engine.db.updateTodo(dTodo.id, { sessionId: fakeSess.id, phase: 'confirm', plan: { text: 'legacy plan' } })

    const confirmRes = await engine.tools.get('confirm_plan').execute({ todo_id: dTodo.id, note: '尝试确认方案绕过' })
    assert.equal(confirmRes.ok, false, 'MCP confirm_plan must be blocked by deploy redline')
    assert.match(confirmRes.error, /部署类任务必须由用户放行/)

    const msgRes = await engine.tools.get('message_todo').execute({ todo_id: dTodo.id, message: '直接执行部署' })
    assert.equal(msgRes.ok, false, 'MCP message_todo must be blocked by deploy redline')
    assert.match(msgRes.error, /部署类任务必须由用户放行/)

    const { card: asking } = await engine.orchestrator.askUser({ todoId: dTodo.id, title: '继续部署？', caller: 'chief' })
    await assert.rejects(
      () => engine.orchestrator.answerQuestion({ todoId: dTodo.id, note: '继续', caller: 'chief', offerId: asking.offerId }),
      /部署类任务必须由用户放行/,
    )
    engine.db.updateTodo(dTodo.id, { phase: 'review' })
    await assert.rejects(
      () => engine.orchestrator.requestChanges({ todoId: dTodo.id, note: '重新部署', caller: 'chief' }),
      /部署类任务必须由用户放行/,
    )
    assert.equal(promptCalls.length, 0, 'no prompt may fire on an unapproved deploy card')

    // 2) MCP update_todo MUST forbid swapping deploy -> non-deploy and non-deploy -> deploy
    const swapOut = await engine.tools.get('update_todo').execute({ todo_id: dTodo.id, kind: 'question' })
    assert.equal(swapOut.ok, false, 'MCP update_todo must reject changing deploy -> question')
    assert.match(swapOut.error, /deploy|部署/)
    assert.equal(engine.db.getTodo(dTodo.id).kind, 'deploy')

    const { todo: cTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '普通代码卡',
      kind: 'code',
      agentId: builder.id,
    })
    const swapIn = await engine.tools.get('update_todo').execute({ todo_id: cTodo.id, kind: 'deploy' })
    assert.equal(swapIn.ok, false, 'MCP update_todo must reject changing code -> deploy')
    assert.match(swapIn.error, /deploy|部署/)
    assert.equal(engine.db.getTodo(cTodo.id).kind, 'code')
  } finally {
    engine?.dispose()
    runtime?.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('MCP safety valve protection: configure_chief and configure_project cannot disable confirmUnreviewedMerge or requireHumanForDeploy', async () => {
  const rootDir = makeTempRoot('ic-27-mcp-valve-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  const mockAdapter = {
    id: 'mock-mcp-valve',
    listeners: new Set(),
    onUpdate(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
    async createSession({ sessionId, cwd }) {
      this._cwds = this._cwds || new Map()
      this._cwds.set(sessionId, cwd)
      return { sessionId }
    },
    async prompt(sessionId, text) {
      if (String(text || '').includes('VERDICT:')) {
        for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: 'VERDICT: APPROVED\nLGTM' })
        return { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 4, isEstimated: false } }
      }
      const cwd = this._cwds.get(sessionId)
      writeFileSync(join(cwd, 'app.mjs'), 'export const v = 99\n')
      for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: 'Updated app.mjs.' })
      return { stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 8, isEstimated: false } }
    },
    async cancel() {},
  }
  const adapters = new Map([['hermes', mockAdapter]])
  let runtime = null
  let engine = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, adapters, defaultHarness: 'hermes-acp', log: quiet })
    assert.equal(engine.tools.size, 53, 'MCP tool count must remain 53 (#36 added 2 memory tools, #154 added 2 document read tools, #191 added get_topic_messages, #192 added delete_todo, #235 added update_todo_progress, #248 added 4 card/delivery tools, #359 added 3 artifact tools, #364 added write_todos)')

    // Schema must NOT expose safety valve / deploy redline toggles
    const chiefProps = engine.tools.get('configure_chief').inputSchema.properties
    for (const forbidden of [
      'confirm_unreviewed_merge',
      'build_stall_watchdog',
      'build_stall_warn_ms',
      'build_stall_heal_ms',
      'build_stall_cooldown_ms',
    ]) {
      assert.equal(Object.hasOwn(chiefProps, forbidden), false, `configure_chief schema must omit ${forbidden}`)
    }
    const projProps = engine.tools.get('configure_project').inputSchema.properties
    assert.equal(Object.hasOwn(projProps, 'require_human_for_deploy'), false, 'configure_project schema must omit require_human_for_deploy')

    engine.db.deleteAgent('agent-reviewer')
    engine.db.deleteAgent('agent-builder')
    const builder = engine.db.saveAgent({ id: 'ag-mv', name: '安全阀主程', role: 'builder', harness: 'hermes-acp' })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'p-mv',
      repoPath: repoDir,
      testCommand: 'node check.mjs',
      ownerAgentId: builder.id,
    })

    // Attempt to disable safety valves via MCP configure_chief & configure_project
    await engine.tools.get('configure_chief').execute({
      confirm_unreviewed_merge: false,
      build_stall_watchdog: false,
      build_stall_warn_ms: 1000,
      build_stall_heal_ms: 2000,
      build_stall_cooldown_ms: 1000,
      charter: 'chief-can-still-update-charter',
    })
    await engine.tools.get('configure_project').execute({
      project_id: project.id,
      require_human_for_deploy: false,
    })
    // Also direct call with caller='chief' must not mutate protected fields
    await engine.orchestrator.configureChief(
      { confirmUnreviewedMerge: false, buildStallWatchdog: false },
      { caller: 'chief' },
    )

    const sAfter = engine.db.getSettings()
    assert.equal(sAfter.confirmUnreviewedMerge, true, 'confirmUnreviewedMerge must remain true after MCP configure_chief')
    assert.equal(sAfter.buildStallWatchdog, true, 'buildStallWatchdog must remain true after MCP configure_chief')
    assert.equal(sAfter.charter, 'chief-can-still-update-charter')
    assert.equal(engine.db.getProject(project.id).requireHumanForDeploy, true, 'requireHumanForDeploy must remain true after MCP configure_project')

    // Unreviewed code card merge_build must STILL be rejected for Chief
    const { todo: codeTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '未审代码卡',
      kind: 'code',
      agentId: builder.id,
    })
    await engine.orchestrator.startBuild({ todoId: codeTodo.id })
    await waitFor(() => engine.db.getTodo(codeTodo.id).phase === 'review')
    engine.db.updateTodo(codeTodo.id, { review: null, reviewSha: '' })
    const mergeRes = await engine.tools.get('merge_build').execute({ todo_id: codeTodo.id })
    assert.equal(mergeRes.ok, false, 'unreviewed merge_build must still be rejected after MCP configure_chief attempt')
    assert.match(mergeRes.error, /confirmUnreviewedMerge/)

    // Deploy card run_build must STILL be rejected for Chief
    const { todo: depTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '红线部署卡',
      kind: 'deploy',
      agentId: builder.id,
    })
    const depRunRes = await engine.tools.get('run_build').execute({ todo_id: depTodo.id })
    assert.equal(depRunRes.ok, false, 'deploy run_build must still be rejected after MCP configure_project attempt')
    assert.match(depRunRes.error, /部署类任务必须由用户放行/)

    // User frontend RPCs CAN still toggle both settings
    await engine.dispatchRpc('save-settings', { confirmUnreviewedMerge: false })
    assert.equal(engine.db.getSettings().confirmUnreviewedMerge, false)
    await engine.dispatchRpc('update-project', { id: project.id, requireHumanForDeploy: false })
    assert.equal(engine.db.getProject(project.id).requireHumanForDeploy, false)
  } finally {
    engine?.dispose()
    runtime?.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('session model_config persistence: survives runtime+core restart on same dataDir and clears stale actualModelId on failure/unsupported', async () => {
  const rootDir = makeTempRoot('ic-27-restart-model-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  function makeTrackingAdapter({ supportSetModel = true } = {}) {
    const setModelCalls = []
    const listeners = new Set()
    return {
      id: supportSetModel ? 'hermes-acp' : 'codex-acp',
      setModelCalls,
      onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      async createSession({ sessionId }) { return { sessionId } },
      async setModel(sessionId, cfg) {
        setModelCalls.push({ sessionId, ...cfg })
        if (!supportSetModel) {
          return {
            ok: false,
            unsupported: true,
            rejected: false,
            reason: 'codex-acp 不支持运行时 /model 切换',
            currentModelId: '',
            currentEffort: '',
            effort: { ok: false, unsupported: true, reason: 'no effort control', value: '' },
          }
        }
        const currentModelId = cfg.provider ? `${cfg.provider}:${cfg.model}` : cfg.model
        return {
          ok: true,
          unsupported: false,
          rejected: false,
          reason: '',
          currentModelId,
          currentEffort: cfg.effort || '',
          effort: { ok: true, unsupported: false, reason: '', value: cfg.effort || '' },
        }
      },
      async prompt(sessionId) {
        const text = '已完成重启后续跑核验：检查了 app.mjs 与 check.mjs，执行 `node check.mjs` 返回退出码 0，服务模型配置已生效。'
        for (const fn of listeners) fn({ sessionId, type: 'text.delta', text })
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 15, isEstimated: false } }
      },
      async cancel() {},
    }
  }

  let runtime1 = null
  let engine1 = null
  let runtime2 = null
  let engine2 = null
  let runtime3 = null
  let engine3 = null
  try {
    // Instance 1: start a build with explicit model config, then shut down runtime + core
    const adapter1 = makeTrackingAdapter({ supportSetModel: true })
    runtime1 = createSessionRuntime({
      dataDir,
      adapters: new Map([['hermes', adapter1]]),
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine1) void engine1.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine1 = createCoreEngine({
      dataDir,
      workspaceDir: repoDir,
      runtime: runtime1,
      adapters: new Map([['hermes', adapter1]]),
      defaultHarness: 'hermes-acp',
      log: quiet,
    })
    const builder = engine1.db.saveAgent({
      id: 'ag-persist',
      name: '持久化主程',
      role: 'builder',
      harness: 'hermes-acp',
      modelConfigs: [
        { id: 'cfg-p1', harness: 'hermes-acp', provider: 'custom:demo-gw', model: 'agy-cli/gemini-4-neon', effort: 'xhigh' },
      ],
    })
    const { project } = await engine1.dispatchRpc('add-project', {
      name: 'p-persist',
      repoPath: repoDir,
      ownerAgentId: builder.id,
    })
    const { todo } = await engine1.orchestrator.createTodo({
      projectId: project.id,
      title: '重启后保持模型配置',
      kind: 'question',
      agentId: builder.id,
    })
    await engine1.orchestrator.startBuild({ todoId: todo.id })
    await waitFor(() => engine1.db.getTodo(todo.id).phase === 'review')
    assert.equal(adapter1.setModelCalls.length, 1)
    const sessionId = engine1.db.getTodo(todo.id).sessionId
    assert.ok(sessionId)

    // Close instance 1 completely (simulate server restart)
    engine1.dispose()
    runtime1.close()
    engine1 = null
    runtime1 = null

    // Instance 2: rebuild runtime + core on the SAME dataDir, call messageTodo
    const adapter2 = makeTrackingAdapter({ supportSetModel: true })
    runtime2 = createSessionRuntime({
      dataDir,
      adapters: new Map([['hermes', adapter2]]),
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine2) void engine2.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine2 = createCoreEngine({
      dataDir,
      workspaceDir: repoDir,
      runtime: runtime2,
      adapters: new Map([['hermes', adapter2]]),
      defaultHarness: 'hermes-acp',
      log: quiet,
    })
    // Also verify runtime-only fallback from sessions.model_config_json works without passing options.modelConfig
    await runtime2.run(sessionId, 'runtime-only-restart-probe', { wait: true })
    assert.equal(adapter2.setModelCalls.length, 1, 'runtime.execute must recover modelConfig from sessions.model_config_json after restart')
    assert.equal(adapter2.setModelCalls[0].model, 'agy-cli/gemini-4-neon')

    // Now call orchestrator.messageTodo and verify setModel is invoked again and applied
    await engine2.orchestrator.messageTodo({ todoId: todo.id, note: '请再次核对 app.mjs' })
    await waitFor(() => adapter2.setModelCalls.length >= 2 && engine2.db.getTodo(todo.id).phase === 'review')
    assert.equal(adapter2.setModelCalls[1].provider, 'custom:demo-gw')
    assert.equal(adapter2.setModelCalls[1].model, 'agy-cli/gemini-4-neon')
    assert.equal(adapter2.setModelCalls[1].effort, 'xhigh')
    assert.equal(engine2.db.getTodo(todo.id).modelState.actualModelId, 'custom:demo-gw:agy-cli/gemini-4-neon')

    engine2.dispose()
    runtime2.close()
    engine2 = null
    runtime2 = null

    // Instance 3: adapter returns unsupported on follow-up turn -> stale actualModelId from previous turn must NOT linger
    const adapter3 = makeTrackingAdapter({ supportSetModel: false })
    runtime3 = createSessionRuntime({
      dataDir,
      adapters: new Map([['hermes', adapter3]]),
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine3) void engine3.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine3 = createCoreEngine({
      dataDir,
      workspaceDir: repoDir,
      runtime: runtime3,
      adapters: new Map([['hermes', adapter3]]),
      defaultHarness: 'hermes-acp',
      log: quiet,
    })
    await engine3.orchestrator.messageTodo({ todoId: todo.id, note: '第三轮切换失败不得显示旧模型' })
    await waitFor(() => adapter3.setModelCalls.length >= 1 && engine3.db.getTodo(todo.id).phase === 'review')
    const afterUnsupported = engine3.db.getTodo(todo.id)
    assert.equal(afterUnsupported.modelState.unsupported, true)
    assert.equal(afterUnsupported.modelState.actualModelId, '', 'stale actualModelId from previous turn must be cleared')
  } finally {
    engine1?.dispose()
    runtime1?.close()
    engine2?.dispose()
    runtime2?.close()
    engine3?.dispose()
    runtime3?.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('hardening: stop() reports cancel error as ok:false, deliverable.text clamped, listWorktreeSkills blocks symlinks, collectTeamSkills caches by tipSha', async () => {
  const rootDir = makeTempRoot('ic-27-harden-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  // 1) runtime.stop() returns { ok: false, error, stopped: false } when adapter.cancel throws
  let releasePrompt = null
  const cancelFailAdapter = {
    id: 'mock-cancel-fail',
    onUpdate() { return () => {} },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt() {
      await new Promise(resolve => { releasePrompt = resolve })
      return { stopReason: 'end_turn' }
    },
    async cancel() {
      throw new Error('ACP cancel socket closed')
    },
  }
  const rt = createSessionRuntime({ dataDir, adapters: new Map([['hermes', cancelFailAdapter]]), defaultAgent: 'hermes', log: quiet })
  try {
    const sess = rt.createSession({ title: 'cancel-err', agent: 'hermes', cwd: repoDir })
    rt.run(sess.id, 'hold')
    await waitFor(() => typeof releasePrompt === 'function')
    const stopRes = await rt.stop(sess.id)
    assert.equal(stopRes.ok, false, 'stop() must return ok:false when adapter.cancel throws')
    assert.equal(stopRes.stopped, false)
    assert.match(stopRes.error, /ACP cancel socket closed/)
    releasePrompt()
    await waitFor(() => !rt.isRunning(sess.id))
  } finally {
    rt.close()
  }

  // 2) deliverable.text is clamped to <= 16000 chars
  const hugeReply = `已核查 app.mjs 与 check.mjs，执行 \`node check.mjs\` 退出码 0。详情：${'A'.repeat(25_000)}`
  let engine = null
  let runtime = null
  try {
    const hugeAdapter = {
      id: 'mock-huge',
      listeners: new Set(),
      onUpdate(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
      async createSession({ sessionId }) { return { sessionId } },
      async prompt(sessionId) {
        for (const fn of this.listeners) fn({ sessionId, type: 'text.delta', text: hugeReply })
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20, isEstimated: false } }
      },
      async cancel() {},
    }
    runtime = createSessionRuntime({
      dataDir: join(rootDir, 'data2'),
      adapters: new Map([['hermes', hugeAdapter]]),
      defaultAgent: 'hermes',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({
      dataDir: join(rootDir, 'data2'),
      workspaceDir: repoDir,
      runtime,
      adapters: new Map([['hermes', hugeAdapter]]),
      defaultHarness: 'hermes-acp',
      log: quiet,
    })
    const builder = engine.db.saveAgent({ id: 'ag-huge', name: '大文本主程', role: 'builder', harness: 'hermes-acp' })
    const { project } = await engine.dispatchRpc('add-project', { name: 'p-huge', repoPath: repoDir, ownerAgentId: builder.id })
    const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: '超大交付文本', kind: 'question', agentId: builder.id })
    await engine.orchestrator.startBuild({ todoId: todo.id })
    await waitFor(() => engine.db.getTodo(todo.id).phase === 'review')
    const saved = engine.db.getTodo(todo.id)
    assert.ok(saved.deliverable.text.length <= 16_000, `deliverable.text must be clamped <= 16000 chars, got ${saved.deliverable.text.length}`)

    // 3) listWorktreeSkills rejects symlinked directories and symlinked SKILL.md files
    const wtDir = join(rootDir, 'wt-symlink')
    const secretFile = join(rootDir, 'outside-secret.md')
    const outsideDir = join(rootDir, 'outside-skill-dir')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(secretFile, '---\nname: leaked-file\ndescription: secret\n---\n')
    writeFileSync(join(outsideDir, 'SKILL.md'), '---\nname: leaked-dir\ndescription: secret\n---\n')
    mkdirSync(join(wtDir, '.agents', 'skills', 'real-skill'), { recursive: true })
    writeFileSync(join(wtDir, '.agents', 'skills', 'real-skill', 'SKILL.md'), '---\nname: real-skill\ndescription: legit skill\n---\n')
    mkdirSync(join(wtDir, '.agents', 'skills', 'symlink-file-skill'), { recursive: true })
    symlinkSync(secretFile, join(wtDir, '.agents', 'skills', 'symlink-file-skill', 'SKILL.md'))
    symlinkSync(outsideDir, join(wtDir, '.agents', 'skills', 'symlink-dir-skill'), process.platform === 'win32' ? 'junction' : 'dir')

    const wtSkills = listWorktreeSkills(wtDir)
    assert.deepEqual(wtSkills.skills.map(s => s.dir), ['real-skill'], 'listWorktreeSkills must reject symlink dirs and symlink SKILL.md')

    // 4) collectTeamSkills caches by (repoPath, branch, tipSha) and invalidates when tipSha advances
    mkdirSync(join(repoDir, '.agents', 'skills', 'skill-one'), { recursive: true })
    writeFileSync(join(repoDir, '.agents', 'skills', 'skill-one', 'SKILL.md'), '---\nname: skill-one\ndescription: first\n---\n')
    await gitExec(['add', '-A'], { cwd: repoDir })
    await gitExec(['commit', '-m', 'feat(#101): add skill-one'], { cwd: repoDir })

    const first = await engine.orchestrator.collectTeamSkills(project.id)
    assert.equal(first[0].skills.length, 1)
    assert.equal(first[0].skills[0].dir, 'skill-one')
    const second = await engine.orchestrator.collectTeamSkills(project.id)
    assert.equal(second[0].skills.length, 1)
    assert.equal(second[0].cached, true, 'second collectTeamSkills on same tipSha must hit cache')

    mkdirSync(join(repoDir, '.agents', 'skills', 'skill-two'), { recursive: true })
    writeFileSync(join(repoDir, '.agents', 'skills', 'skill-two', 'SKILL.md'), '---\nname: skill-two\ndescription: second\n---\n')
    await gitExec(['add', '-A'], { cwd: repoDir })
    await gitExec(['commit', '-m', 'feat(#102): add skill-two'], { cwd: repoDir })

    const third = await engine.orchestrator.collectTeamSkills(project.id)
    assert.equal(third[0].cached, false, 'collectTeamSkills must invalidate cache when tipSha advances')
    assert.deepEqual(third[0].skills.map(s => s.dir), ['skill-one', 'skill-two'])
  } finally {
    engine?.dispose()
    runtime?.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})
