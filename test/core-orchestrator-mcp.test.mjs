// @tier integration @area todos merge topics knowledge cards
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine, gitExec, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const runtimeIdle = runtime => () => !runtime || runtime.listSessions().every(s => !s.is_running)
const failureSummary = events => events.failures.map(f => `${f.type}: ${f.error?.stack || f.error}`)

function createMockAcpAdapter(id, handler) {
  const listeners = new Set()
  const sessions = new Map()
  return {
    id,
    models: [{ id: `${id}-default`, harness: `${id}-acp` }],
    onUpdate(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async createSession({ sessionId, cwd }) {
      sessions.set(sessionId, { sessionId, cwd })
      return { sessionId }
    },
    async prompt(sessionId, text) {
      const ctx = sessions.get(sessionId) || { sessionId, cwd: process.cwd() }
      const reply = await handler({ sessionId, cwd: ctx.cwd, text, id })
      if (reply?.error) throw new Error(reply.error)
      const out = String(reply?.text ?? reply ?? 'ok')
      for (const fn of listeners) {
        fn({
          sessionId,
          type: 'text.delta',
          text: out,
        })
      }
      return {
        stopReason: 'end_turn',
        usage: reply?.usage || { inputTokens: 120, outputTokens: 60, isEstimated: false },
      }
    },
    async cancel() {},
  }
}

async function waitFor(predicate, timeoutMs = 8000, stepMs = 25) {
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
  writeFileSync(join(repoDir, 'index.mjs'), 'export const value = 1\n')
  writeFileSync(join(repoDir, 'check.mjs'), `import { value } from './index.mjs'\nif (value < 1) process.exit(1)\nconsole.log('ok 1 - check passes')\n`)
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'initial'], { cwd: repoDir })
  return repoDir
}

async function mcpPost(url, method, params = {}, id = 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  assert.equal(res.status, 200)
  return res.json()
}

test('core integration: 52 native MCP tools over createMcpBridge + serial topics + full worktree build->gate->review->merge + failover + schedules', async () => {
  const rootDir = makeTempRoot('ic-core-e2e-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  let engine = null
  let runtime = null
  let bridge = null
  // #48: track every async handleRuntimeEvent so teardown can wait for it instead of racing db.close().
  const events = createRuntimeEventForwarder(() => engine)

  let reviewCallCount = 0
  let failoverAttempts = 0

  const adapters = new Map([
    ['hermes', createMockAcpAdapter('hermes', async ({ text }) => {
      await new Promise(r => setTimeout(r, 30))
      return { text: `Chief reply to: ${text.slice(-30)}` }
    })],
    ['codex', createMockAcpAdapter('codex', async ({ cwd, text }) => {
      if (text.includes('TRIGGER_FAILOVER')) {
        failoverAttempts += 1
        if (failoverAttempts === 1) return { error: 'HTTP 429 rate limit exceeded' }
      }
      // Write real code change inside the isolated worktree
      if (text.includes('rework') || text.includes('返工')) {
        writeFileSync(join(cwd, 'index.mjs'), 'export const value = 42\nexport const fixed = true\n')
        return { text: 'Applied reviewer requested changes and verified tests.' }
      }
      if (text.includes('非代码文本交付任务')) {
        return { text: '已完成巡检与调研分析：检查了仓库中的 `index.mjs` 与 `check.mjs`，执行 `node check.mjs` 退出码为 0，所有配置与状态均正常。' }
      }
      writeFileSync(join(cwd, 'index.mjs'), 'export const value = 2\n')
      return { text: 'Implemented feature in isolated worktree.' }
    })],
    ['claude', createMockAcpAdapter('claude', async ({ text }) => {
      reviewCallCount += 1
      if (text.includes('NEED_REWORK') && reviewCallCount === 1) {
        return { text: 'Please bump value to 42.\nVERDICT: CHANGES_REQUESTED' }
      }
      return { text: 'All checks passed, diff is clean.\nVERDICT: APPROVED' }
    })],
  ])

  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      mcpServerName: 'infinite-code',
      emitPluginEvent: events.emit,
      log: { info() {}, warn() {}, error() {} },
    })

    engine = createCoreEngine({
      dataDir,
      workspaceDir: repoDir,
      runtime,
      adapters,
      defaultHarness: 'hermes-acp',
      log: { info() {}, warn() {}, error() {} },
    })

    assert.equal(engine.mcpServerName, 'infinite-code')
    assert.equal(engine.tools.size, 52)
    assert.deepEqual([...engine.tools.keys()], [...NATIVE_MCP_TOOL_NAMES])

    // 1. Wire up real createMcpBridge and invoke native tools over HTTP JSON-RPC
    bridge = createMcpBridge({
      tools: engine.tools,
      makeRun: identity => ({ identity, signal: new AbortController().signal }),
      serverName: engine.mcpServerName,
      log: { info() {}, warn() {}, error() {} },
    })
    await bridge.listen(0)

    const { project } = await engine.dispatchRpc('add-project', {
      name: 'ic-sample',
      repoPath: repoDir,
      defaultBranch: 'main',
      testCommand: 'node check.mjs',
      ownerAgentId: 'agent-builder',
      reviewerAgentId: 'agent-reviewer',
    })
    const { topic } = await engine.dispatchRpc('create-topic', { title: '规划话题', projectId: project.id })

    engine.db.updateTopic(topic.id, { sessionId: 'chief-session-1' })
    const token = bridge.issueToken({ sessionId: 'chief-session-1', userId: 1, profile: 'default' })
    const mcpUrl = bridge.urlFor(token)

    const initRes = await mcpPost(mcpUrl, 'initialize', { protocolVersion: '2025-11-25' }, 1)
    assert.equal(initRes.result.serverInfo.name, 'infinite-code')

    const listRes = await mcpPost(mcpUrl, 'tools/list', {}, 2)
    assert.equal(listRes.result.tools.length, 52)

    const sysCfgRes = await mcpPost(mcpUrl, 'tools/call', { name: 'get_system_config', arguments: {} }, 3)
    assert.equal(sysCfgRes.result.isError, false)
    const sysCfg = JSON.parse(sysCfgRes.result.content[0].text)
    // #81: brand is the display name; the MCP server name stays the identifier.
    assert.equal(sysCfg.brand, 'WishRun')
    assert.equal(sysCfg.mcpServerName, 'infinite-code')

    // Create card via MCP tool create_todo
    const createRes = await mcpPost(mcpUrl, 'tools/call', {
      name: 'create_todo',
      arguments: {
        project_id: project.id,
        topic_id: topic.id,
        title: '实现核心特性',
        spec: '更新 index.mjs 并确保 node check.mjs 通过',
        kind: 'code',
      },
    }, 4)
    assert.equal(createRes.result.isError, false)
    const createdTodo = JSON.parse(createRes.result.content[0].text).todo
    assert.equal(createdTodo.phase, 'todo')

    // Memory tools via MCP
    const memCreate = await mcpPost(mcpUrl, 'tools/call', {
      name: 'manage_memory',
      arguments: { action: 'create', scope: 'project', scope_id: project.id, title: '规则1', content: '必须跑 check.mjs' },
    }, 5)
    assert.equal(memCreate.result.isError, false)
    const memId = JSON.parse(memCreate.result.content[0].text).memory.id
    const memGet = await mcpPost(mcpUrl, 'tools/call', { name: 'get_memory', arguments: { memory_id: memId } }, 6)
    assert.equal(JSON.parse(memGet.result.content[0].text).memory.title, '规则1')

    // 2. Serial topic conversation queue: 2 back-to-back messages execute strictly in order
    const firstTurn = await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '第一条消息' })
    assert.equal(firstTurn.queued, false)
    const secondTurn = await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '第二条消息' })
    assert.equal(secondTurn.queued, true)

    await waitFor(() => {
      const { messages } = engine.db.listTopicMessages(topic.id)
      const assistantReplies = messages.filter(m => m.role === 'assistant')
      return assistantReplies.length >= 2 && !engine.db.getTopic(topic.id).running
    })
    const topicMsgs = engine.db.listTopicMessages(topic.id).messages
    assert.equal(topicMsgs.filter(m => m.role === 'assistant').length, 2)

    // 3. Full card lifecycle: run_build -> real Git worktree -> real test gate -> park in review -> Chief calls run_review -> merge_build -> main updated
    const runRes = await mcpPost(mcpUrl, 'tools/call', { name: 'run_build', arguments: { todo_id: createdTodo.id } }, 7)
    assert.equal(runRes.result.isError, false)

    await waitFor(() => engine.db.getTodo(createdTodo.id).phase === 'review')
    const revCallRes = await mcpPost(mcpUrl, 'tools/call', { name: 'run_review', arguments: { todo_id: createdTodo.id } }, 701)
    assert.equal(revCallRes.result.isError, false)

    await waitFor(() => {
      const t = engine.db.getTodo(createdTodo.id)
      return t.phase === 'review' && t.review?.verdict === 'APPROVED' && Boolean(t.reviewSha)
    })

    const readyTodo = engine.db.getTodo(createdTodo.id)
    assert.equal(readyTodo.testGate.executed, true)
    assert.equal(readyTodo.testGate.exitCode, 0)
    assert.equal(readyTodo.review.verdict, 'APPROVED')
    assert.ok(readyTodo.reviewSha)
    assert.equal(readyTodo.testGate.headSha, readyTodo.reviewSha)

    const mergeRes = await mcpPost(mcpUrl, 'tools/call', {
      name: 'merge_build',
      arguments: {
        todo_id: createdTodo.id,
        commit_message: 'feat(#1): land feature to main',
        acceptance_results: [{ item: 'check.mjs passes', result: 'pass', evidence: 'rc=0' }],
      },
    }, 8)
    assert.equal(mergeRes.result.isError, false)
    const mergedTodo = engine.db.getTodo(createdTodo.id)
    assert.equal(mergedTodo.phase, 'done')
    assert.ok(mergedTodo.mergeCommitSha)
    assert.ok(readFileSync(join(repoDir, 'index.mjs'), 'utf8').includes('value = 2'))

    // 4. Reviewer CHANGES_REQUESTED -> parks in review -> Chief dispatches rework -> APPROVED
    reviewCallCount = 0
    const { todo: reworkTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '返工测试卡',
      spec: 'NEED_REWORK 触发首轮返工',
    })
    await engine.orchestrator.startBuild({ todoId: reworkTodo.id })
    await waitFor(() => engine.db.getTodo(reworkTodo.id).phase === 'review')
    await engine.orchestrator.runIndependentReview({ todoId: reworkTodo.id })
    await waitFor(() => {
      const t = engine.db.getTodo(reworkTodo.id)
      return t.phase === 'review' && t.review?.verdict === 'CHANGES_REQUESTED' && t.reworkCount === 1
    })
    await engine.orchestrator.requestChanges({ todoId: reworkTodo.id, note: '请按审查意见返工' })
    await waitFor(() => engine.db.getTodo(reworkTodo.id).phase === 'review' && engine.db.getTodo(reworkTodo.id).reworkCount >= 2)
    await engine.orchestrator.runIndependentReview({ todoId: reworkTodo.id })
    await waitFor(() => {
      const t = engine.db.getTodo(reworkTodo.id)
      return t.phase === 'review' && t.review?.verdict === 'APPROVED' && t.reworkCount >= 1
    })
    assert.ok(engine.db.getTodo(reworkTodo.id).reworkCount >= 1)

    // 5. Failover with cooldown on 429 rate limit
    const failoverAgent = engine.db.saveAgent({
      name: '带备选主程',
      role: 'builder',
      harness: 'codex-acp',
      authMode: 'isolated',
      autoFallback: true,
      modelConfigs: [
        { id: 'cfg-primary', label: '首选', harness: 'codex-acp', authMode: 'isolated', model: 'm1' },
        { id: 'cfg-backup', label: '备选', harness: 'codex-acp', authMode: 'isolated', model: 'm2' },
      ],
    })
    const { todo: foTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '故障切换测试卡',
      spec: 'TRIGGER_FAILOVER',
      agentId: failoverAgent.id,
    })
    await engine.orchestrator.startBuild({ todoId: foTodo.id })
    await waitFor(() => {
      const t = engine.db.getTodo(foTodo.id)
      return t.phase === 'review' && t.activeConfigId === 'cfg-backup'
    })
    const cooldowns = engine.db.listCooldownsForAgent(failoverAgent.id)
    assert.ok(cooldowns.some(c => c.configId === 'cfg-primary' && c.category === 'rate_limited'))

    // 6. Schedule creation via MCP + tickSchedules trigger + once auto-disable
    const { todo: schTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '定时巡检卡',
      kind: 'research',
    })
    const schCreate = await mcpPost(mcpUrl, 'tools/call', {
      name: 'create_schedule',
      arguments: {
        todo_id: schTodo.id,
        frequency: 'once',
        run_at: '2026-01-01T00:00:00Z',
        timezone: 'Asia/Shanghai',
      },
    }, 9)
    assert.equal(schCreate.result.isError, false)
    const schId = JSON.parse(schCreate.result.content[0].text).schedule.id
    const ticked = await engine.tickSchedules(Date.now())
    assert.equal(ticked.length, 1)
    assert.equal(engine.db.getSchedule(schId).enabled, false)
    await waitFor(() => engine.db.getTodo(schTodo.id).phase === 'review')

    // 7. maxConcurrentBuilds queueing & auto-dispatch when slot frees
    engine.db.updateSettings({ maxConcurrentBuilds: 1 })
    const { todo: q1 } = await engine.orchestrator.createTodo({ projectId: project.id, title: '排队卡1', kind: 'research' })
    const { todo: q2 } = await engine.orchestrator.createTodo({ projectId: project.id, title: '排队卡2', kind: 'research' })
    const s1 = await engine.orchestrator.startBuild({ todoId: q1.id })
    const s2 = await engine.orchestrator.startBuild({ todoId: q2.id })
    assert.equal(s1.queued, false)
    assert.equal(s2.queued, true)
    assert.equal(engine.db.getTodo(q2.id).phase, 'queued')
    await waitFor(() => engine.db.getTodo(q1.id).phase === 'review' && engine.db.getTodo(q2.id).phase === 'review')

    // 8. Diagnostics, state, usage, search, and RPC_NOT_FOUND
    const diag = await engine.dispatchRpc('get-diagnostics')
    assert.equal(diag.brand, 'WishRun')
    assert.equal(diag.mcpToolsCount, 52)
    const usage = await engine.dispatchRpc('get-token-usage')
    assert.ok(usage.totalTokens > 0)
    const search = await engine.dispatchRpc('search-workspace', { query: '核心特性', projectId: project.id })
    assert.ok(search.todos.length >= 1)
    await assert.rejects(() => engine.dispatchRpc('nonexistent-rpc'), err => err.code === 'RPC_NOT_FOUND')
    await events.drain({ isIdle: runtimeIdle(runtime) })
    assert.deepEqual(failureSummary(events), [], 'no runtime event handler may reject')
  } finally {
    if (bridge) await bridge.close()
    await events.drain({ isIdle: runtimeIdle(runtime) }).catch(() => {})
    if (engine) engine.dispose()
    if (runtime) runtime.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('core security & invariants: dep re-bootstrap before gate/rework, mandatory review merge gate, stale review detection, and event runId/stop robustness', async () => {
  const rootDir = makeTempRoot('ic-core-invariants-')
  const dataDir = join(rootDir, 'data')
  const repoDir = await initTempGitRepo(rootDir)

  // Add .gitignore + node_modules/dep in main repo; testCommand verifies node_modules/dep exists after commit!
  writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n')
  mkdirSync(join(repoDir, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(repoDir, 'node_modules', 'dep', 'index.cjs'), 'module.exports = 42\n')
  writeFileSync(
    join(repoDir, 'dep-check.mjs'),
    `import { existsSync } from 'node:fs'\nimport { value } from './index.mjs'\nif (!existsSync('node_modules/dep/index.cjs')) { console.error('missing node_modules/dep'); process.exit(1) }\nif (value < 1) process.exit(1)\nconsole.log('ok 1 - dep exists and check passes')\n`,
  )
  await gitExec(['add', '.gitignore', 'dep-check.mjs'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'add dep check'], { cwd: repoDir })

  let engine = null
  let runtime = null
  // #48: track every async handleRuntimeEvent so teardown can wait for it instead of racing db.close().
  const events = createRuntimeEventForwarder(() => engine)
  let observedDepOnRework = false
  let tamperDuringReview = false
  let driftHeadDuringReview = false
  let holdReview = false
  let releaseReview = null

  const adapters = new Map([
    ['hermes', createMockAcpAdapter('hermes', async () => ({ text: 'Chief ok' }))],
    ['codex', createMockAcpAdapter('codex', async ({ cwd, text }) => {
      if (text.includes('FAIL_GATE')) {
        writeFileSync(join(cwd, 'index.mjs'), 'export const value = -1\n')
        return { text: 'Wrote failing code.' }
      }
      if (text.includes('返工') || text.includes('rework') || text.includes('request_changes')) {
        observedDepOnRework = readFileSync(join(cwd, 'node_modules', 'dep', 'index.cjs'), 'utf8').includes('42')
        writeFileSync(join(cwd, 'index.mjs'), 'export const value = 99\n')
        return { text: 'Reworked with deps intact.' }
      }
      writeFileSync(join(cwd, 'index.mjs'), 'export const value = 7\n')
      return { text: 'Built feature.' }
    })],
    ['claude', createMockAcpAdapter('claude', async ({ cwd, text }) => {
      if (holdReview) {
        await new Promise(resolve => { releaseReview = resolve })
        return { text: 'VERDICT: APPROVED' }
      }
      if (tamperDuringReview) {
        // Mutate worktree while review is in progress
        writeFileSync(join(cwd, 'tampered.txt'), 'uncommitted mutation during review\n')
      }
      if (driftHeadDuringReview) {
        // Commit a brand new SHA while review is running (worktree stays clean, but HEAD drifted)
        writeFileSync(join(cwd, 'drift.txt'), 'new commit during review\n')
        await gitExec(['add', 'drift.txt'], { cwd })
        await gitExec(['commit', '-m', 'sneaky commit during review'], { cwd })
      }
      if (text.includes('REJECT_ONLY')) {
        return { text: 'Issues found.\nVERDICT: CHANGES_REQUESTED' }
      }
      return { text: 'Looks good.\nVERDICT: APPROVED' }
    })],
  ])

  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      mcpServerName: 'infinite-code',
      emitPluginEvent: events.emit,
      log: { info() {}, warn() {}, error() {} },
    })

    engine = createCoreEngine({
      dataDir,
      workspaceDir: repoDir,
      runtime,
      adapters,
      defaultHarness: 'hermes-acp',
      log: { info() {}, warn() {}, error() {} },
    })

    // Note: intentionally omit reviewerAgentId to verify fallback to reviewer role (requirement #3)
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'dep-project',
      repoPath: repoDir,
      defaultBranch: 'main',
      testCommand: 'node dep-check.mjs',
      ownerAgentId: 'agent-builder',
      reviewerAgentId: '',
    })

    // A. Requirement #2 + #3 fallback reviewer: dep re-bootstrapped after commitWorktreeChanges so testCommand sees node_modules/dep,
    // and review still runs automatically even with empty project.reviewerAgentId
    const { todo: depTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '依赖软链重引导与兜底审查测试',
      spec: '验证提交后重引导 node_modules/dep 供门禁执行并触发兜底审查',
    })
    await engine.orchestrator.startBuild({ todoId: depTodo.id })
    await waitFor(() => engine.db.getTodo(depTodo.id).phase === 'review')
    await engine.orchestrator.runIndependentReview({ todoId: depTodo.id })
    await waitFor(() => {
      const t = engine.db.getTodo(depTodo.id)
      return t.phase === 'review' && t.review?.verdict === 'APPROVED' && Boolean(t.reviewSha)
    })
    const depReady = engine.db.getTodo(depTodo.id)
    assert.equal(depReady.testGate.executed, true)
    assert.equal(depReady.testGate.exitCode, 0)
    assert.equal(depReady.reviewerAgentId, 'agent-reviewer')

    // Rework via requestChanges must also re-bootstrap node_modules/dep before runtime.run
    await engine.orchestrator.requestChanges({ todoId: depTodo.id, note: '请返工并确认依赖软链存在' })
    await waitFor(() => {
      const t = engine.db.getTodo(depTodo.id)
      return t.phase === 'review' && t.reworkCount >= 1
    })
    await engine.orchestrator.runIndependentReview({ todoId: depTodo.id })
    await waitFor(() => {
      const t = engine.db.getTodo(depTodo.id)
      return t.phase === 'review' && t.reworkCount >= 1 && t.review?.verdict === 'APPROVED'
    })
    assert.equal(observedDepOnRework, true)

    // Merge succeeds cleanly and cleans up symlinks
    const mergeOk = await engine.orchestrator.mergeBuild({ todoId: depTodo.id })
    assert.equal(mergeOk.ok, true)
    assert.ok(readFileSync(join(repoDir, 'index.mjs'), 'utf8').includes('value = 99'))

    // B. Requirement #3 negative merge-gate tests (3 cases):
    // B1. No review verdict -> merge rejected
    const { todo: noReviewTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '无审查拒合测试',
      spec: '无审查结论',
    })
    const startedNr = await engine.orchestrator.startBuild({ todoId: noReviewTodo.id })
    await waitFor(() => engine.db.getTodo(noReviewTodo.id).phase === 'review')
    engine.db.updateTodo(noReviewTodo.id, { review: null, reviewSha: '' })
    await assert.rejects(
      () => engine.orchestrator.mergeBuild({ todoId: noReviewTodo.id }),
      /尚未通过独立审查/,
    )
    assert.ok(startedNr.todo.worktreePath && startedNr.todo.branchName)

    // B2. Review verdict CHANGES_REQUESTED -> merge rejected
    engine.db.updateTodo(noReviewTodo.id, {
      review: { verdict: 'CHANGES_REQUESTED', summary: 'need fixes' },
      reviewSha: 'deadbeef',
    })
    await assert.rejects(
      () => engine.orchestrator.mergeBuild({ todoId: noReviewTodo.id }),
      /尚未通过独立审查/,
    )

    // B3. Failing test gate -> merge rejected even if review is APPROVED
    const { todo: badGateTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '门禁失败拒合测试',
      spec: 'FAIL_GATE',
    })
    await engine.orchestrator.startBuild({ todoId: badGateTodo.id })
    await waitFor(() => engine.db.getTodo(badGateTodo.id).phase === 'failed')
    engine.db.updateTodo(badGateTodo.id, {
      phase: 'review',
      review: { verdict: 'APPROVED', summary: 'forced' },
      reviewSha: 'deadbeef',
    })
    await assert.rejects(
      () => engine.orchestrator.mergeBuild({ todoId: badGateTodo.id }),
      /测试门禁未通过/,
    )

    // C. Requirement #4: worktree modified during review invalidates APPROVED verdict
    tamperDuringReview = true
    const { todo: staleTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '审查期间工作树变更失效测试',
      spec: '审查中篡改工作树',
    })
    await engine.orchestrator.startBuild({ todoId: staleTodo.id })
    await waitFor(() => engine.db.getTodo(staleTodo.id).phase === 'review')
    await engine.orchestrator.runIndependentReview({ todoId: staleTodo.id })
    await waitFor(() => {
      const t = engine.db.getTodo(staleTodo.id)
      return t.phase === 'failed' && t.lastError.includes('审查期间工作树发生变更')
    })
    tamperDuringReview = false
    const staleAfter = engine.db.getTodo(staleTodo.id)
    assert.equal(staleAfter.reviewSha, '')
    assert.equal(staleAfter.review?.stale, true)
    await assert.rejects(
      () => engine.orchestrator.mergeBuild({ todoId: staleTodo.id }),
      /尚未通过独立审查/,
    )

    // C2. Requirement #4: new commit during review drifts HEAD away from targetHeadSha -> also invalidated
    driftHeadDuringReview = true
    const { todo: driftTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '审查期间 HEAD 漂移失效测试',
      spec: '审查中新增提交导致 HEAD 漂移',
    })
    await engine.orchestrator.startBuild({ todoId: driftTodo.id })
    await waitFor(() => engine.db.getTodo(driftTodo.id).phase === 'review')
    await engine.orchestrator.runIndependentReview({ todoId: driftTodo.id })
    await waitFor(() => {
      const t = engine.db.getTodo(driftTodo.id)
      return t.phase === 'failed' && t.lastError.includes('审查期间工作树发生变更')
    })
    driftHeadDuringReview = false
    assert.equal(engine.db.getTodo(driftTodo.id).reviewSha, '')

    // D. Requirement #7: mismatched runId event is ignored, and stopped review exits reviewing -> review cleanly
    holdReview = true
    const { todo: stopRevTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '审查中止与 runId 校对测试',
      spec: '验证中止审查退回 review',
    })
    await engine.orchestrator.startBuild({ todoId: stopRevTodo.id })
    await waitFor(() => engine.db.getTodo(stopRevTodo.id).phase === 'review')
    await engine.orchestrator.runIndependentReview({ todoId: stopRevTodo.id })
    await waitFor(() => engine.db.getTodo(stopRevTodo.id).phase === 'reviewing')
    const reviewingSnap = engine.db.getTodo(stopRevTodo.id)

    // Inject a stale/mismatched runId event -> must be ignored, card stays reviewing
    await engine.handleRuntimeEvent({
      type: 'chat.run.stopped',
      data: { session_id: reviewingSnap.reviewSessionId, run_id: 'wrong-run-id-999' },
    })
    assert.equal(engine.db.getTodo(stopRevTodo.id).phase, 'reviewing')

    // Stop the active review session via real runtime.stop() -> emits matching chat.run.stopped
    const stopPromise = runtime.stop(reviewingSnap.reviewSessionId)
    holdReview = false
    if (releaseReview) releaseReview()
    await stopPromise
    await waitFor(() => {
      const t = engine.db.getTodo(stopRevTodo.id)
      return t.phase === 'review' && !runtime.isRunning(reviewingSnap.reviewSessionId)
    })
    const afterStop = engine.db.getTodo(stopRevTodo.id)
    assert.equal(afterStop.phase, 'review')
    assert.ok(afterStop.timeline.some(e => String(e.event || '').includes('独立审查已中止')))
    await events.drain({ isIdle: runtimeIdle(runtime) })
    assert.deepEqual(failureSummary(events), [], 'no runtime event handler may reject')
  } finally {
    if (releaseReview) releaseReview()
    await events.drain({ isIdle: runtimeIdle(runtime) }).catch(() => {})
    if (engine) engine.dispose()
    if (runtime) runtime.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
})
