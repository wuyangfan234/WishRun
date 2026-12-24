// @tier integration @area todos topics merge
// Regression tests for Chief prompt architecture, project-dedicated Agent ownership enforcement,
// same-Agent multi-card concurrency, hot-sync routing keys, and review/merge wake semantics.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import {
  CHIEF_RULES_VERSION,
  buildAutomatedWakePrompt,
  buildChiefInstructions,
  buildChiefRulesUpdateNotice,
  buildWorkerPrompt,
  computeChiefInstructionsKey,
  formatTodoDigest,
} from '../src/core/prompts.mjs'
import { formatActiveWorkSnapshot } from '../src/core/memory-ops.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

function makeTempDir(prefix = 'ic-dispatch-') {
  return makeTempRoot(prefix)
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Test Bot'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' })
  writeFileSync(join(dir, 'index.mjs'), 'export const v = 1\n', 'utf8')
  writeFileSync(join(dir, 'check.mjs'), 'process.exit(0)\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' })
}

function makeFakeAdapter({ onPrompt } = {}) {
  const listeners = new Set()
  const sessions = new Map()
  const prompts = []
  return {
    sessions,
    prompts,
    onUpdate(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async createSession({ sessionId, cwd, mcpServers }) {
      sessions.set(sessionId, { cwd, mcpServers })
      return { sessionId }
    },
    async prompt(sessionId, text) {
      prompts.push({ sessionId, text })
      const reply = onPrompt ? await onPrompt(sessionId, text, listeners) : 'ok'
      if (reply !== null && reply !== undefined) {
        for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: String(reply) })
      }
      return { finishReason: 'stop' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
}

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

test('#59 总管首轮和老话题热更新都要求收口即沉淀', () => {
  const notice = buildChiefRulesUpdateNotice()
  for (const text of [buildChiefInstructions(), notice]) {
    const rules = text.split('## 收口即沉淀')[1]?.split('\n##')[0] || ''
    assert.match(rules, /`merge_build` 成功或 `complete_todo` 成功后.*同一回合.*必须调用 `save_document`/)
    assert.match(rules, /短回复也适用.*不得.*下次再写.*只在聊天/)
    assert.match(rules, /#<number> <title>（交付报告）.*kind=report.*必须传 `todo_id`/)
    assert.match(rules, /传 `todo_id` 即可.*同卡.*自动更新.*不重复新建/)
    assert.doesNotMatch(rules, /先查同卡|从.*reference.*取出 ID|list_documents/)
    assert.match(rules, /^- 结果.*合入提交 SHA.*mergeCommitSha.*收口时间.*北京时间/m)
    assert.match(rules, /^- 审查裁决.*review\.verdict.*原值/m)
    assert.match(rules, /^- 合入方式.*审查通过合入.*用户确认未审合入.*无 Git 合入.*强制完成/m)
    assert.match(rules, /^- 测试门禁 rc.*testGate\.executed=true.*testGate\.exitCode.*跳过.*不能算通过/m)
    assert.match(rules, /^- 交付正文摘要.*deliverable\.text.*前 2000 字.*注明截断/m)
    assert.match(rules, /无记录.*不得推测.*不得把未验证.*写成通过/)
    assert.match(rules, /reference.*原样贴.*回复/)
    assert.match(rules, /save_document.*失败.*回复.*失败原因.*不得声称已入库/)
  }
  assert.ok(notice.includes(`灵魂与规则热更新 | ${CHIEF_RULES_VERSION}`))
})

test('prompts: project-bound & unbound Chief instructions enforce ownership grouping, multi-card concurrency, wake guidance, and hot-sync keys', () => {
  const agents = [
    { id: 'chief-1', name: '大总管', role: 'chief', harness: 'hermes-acp', authMode: 'native', systemPrompt: '你是旧插件大总管' },
    { id: 'dev-gen', name: '开发 Agent', role: 'builder', roleLabel: '开发执行', description: '通用开发主程', harness: 'hermes-acp', authMode: 'native' },
    { id: 'owner-a', name: '北辰主程', role: 'builder', roleLabel: '开发执行', description: '北辰台专属主程', harness: 'hermes-acp', authMode: 'native' },
    { id: 'owner-b', name: 'Nimbus 主程', role: 'builder', roleLabel: '开发执行', description: 'Nimbus 专属主程', harness: 'hermes-acp', authMode: 'native' },
    { id: 'spec-a', name: '调研专员', role: 'custom', roleLabel: '外部调研', description: '专项信息调研', harness: 'hermes-acp', authMode: 'native' },
    { id: 'rev-1', name: '审查 Agent', role: 'reviewer', roleLabel: '代码审查', description: '独立只读审查', harness: 'hermes-acp', authMode: 'native' },
  ]
  const projA = {
    id: 'proj-a', name: 'polaris-app', displayName: '北辰台', mode: 'repo',
    repoPath: '/repo/polaris', defaultBranch: 'main', testCommand: './scripts/test.sh',
    ownerAgentId: 'owner-a', reviewerAgentId: 'rev-1', autoMergeAfterReview: true, requireHumanForDeploy: true,
  }
  const projB = {
    id: 'proj-b', name: 'nimbus', displayName: 'Nimbus', mode: 'repo',
    repoPath: '/repo/zt', defaultBranch: 'main', ownerAgentId: 'owner-b', reviewerAgentId: 'rev-1',
  }

  // 1. Bound project prompt
  const bound = buildChiefInstructions({
    chief: agents[0],
    settings: { chiefReplyMaxChars: 1200, maxConcurrentBuilds: 6 },
    project: projA,
    projects: [projA, projB],
    topic: { id: 'top-1', title: '北辰迭代', autopilot: true },
    agents,
    activeTodos: [{ id: 'td-1', number: 121, phase: 'building', title: '提示词优化', agentId: 'owner-a' }],
    concurrency: { active: 1, max: 6 },
  })
  assert.equal(CHIEF_RULES_VERSION, 'v7-topic-executor')
  assert.match(bound, /非项目工作不建卡.*执行 Agent.*产物中心/)
  assert.doesNotMatch(bound, /create_todo 省略 project_id/)
  assert.match(bound, /专属主程（ownerAgent）: 北辰主程 \(owner-a\)/)
  assert.match(bound, /默认审查官（reviewerAgent）: 审查 Agent \(rev-1\)/)
  assert.match(bound, /全局构建并发上限=6/)
  assert.match(bound, /审查通过自动合入=开启/)
  assert.match(bound, /同一项目专属 Agent 完全可以同时并发执行多张无依赖的任务卡|同一个项目专属 Agent 完全可以同时并发执行多张无依赖的任务卡/)
  assert.match(bound, /严禁调用宿主自带的 memory 工具/)
  assert.match(bound, /严禁总管绕过任务卡亲自修改项目业务代码/)
  // Ownership grouping: owner-a sits in group 1 before dev-gen (group 3), owner-b sits in group 4 (forbidden cross-project)
  const idxOwnerA = bound.indexOf('### 1) 本项目专属主程')
  const idxRev = bound.indexOf('### 2) 独立审查官')
  const idxGeneral = bound.indexOf('### 3) 其他未绑定单项目主程')
  const idxOtherDedicated = bound.indexOf('### 4) 其他项目专属 Agent（严禁跨项目派发到当前项目）')
  assert.ok(idxOwnerA > 0 && idxRev > idxOwnerA && idxGeneral > idxRev && idxOtherDedicated > idxGeneral)
  assert.ok(bound.indexOf('owner-a 北辰主程') < bound.indexOf('dev-gen 开发 Agent'))
  assert.ok(bound.indexOf('owner-b Nimbus 主程 [专属项目: Nimbus]') > idxOtherDedicated)
  assert.match(bound, /## 活跃任务卡（全局构建并发 1\/6）[\s\S]*#121 td-1 \[building\] 提示词优化 \| agent=北辰主程/)

  // 2. Unbound cross-project prompt shows full project-to-owner map
  const unbound = buildChiefInstructions({
    chief: agents[0],
    settings: { maxConcurrentBuilds: 6 },
    project: null,
    projects: [projA, projB],
    agents,
  })
  assert.match(unbound, /## 项目与专属主程映射（全局构建并发上限=6）/)
  assert.match(unbound, /proj-a 北辰台 \(repo\) \| 专属主程=北辰主程 \(owner-a\)/)
  assert.match(unbound, /proj-b Nimbus \(repo\) \| 专属主程=Nimbus 主程 \(owner-b\)/)

  // 3. computeChiefInstructionsKey changes on project binding / owner change / maxConcurrentBuilds
  const k1 = computeChiefInstructionsKey({ chief: agents[0], settings: { maxConcurrentBuilds: 6 }, project: projA, agents })
  const k2 = computeChiefInstructionsKey({ chief: agents[0], settings: { maxConcurrentBuilds: 4 }, project: projA, agents })
  const k3 = computeChiefInstructionsKey({ chief: agents[0], settings: { maxConcurrentBuilds: 6 }, project: { ...projA, ownerAgentId: 'owner-b' }, agents })
  const k4 = computeChiefInstructionsKey({ chief: agents[0], settings: { maxConcurrentBuilds: 6 }, project: null, projects: [projA, projB], agents })
  assert.notEqual(k1, k2)
  assert.notEqual(k1, k3)
  assert.notEqual(k1, k4)

  const notice = buildChiefRulesUpdateNotice({ chief: agents[0], settings: { maxConcurrentBuilds: 6 }, project: projA, agents })
  assert.match(notice, /调度与并发硬护栏/)
  assert.match(notice, /非项目工作不建卡.*执行 Agent/)
  assert.match(notice, /北辰主程 \(owner-a\)/)

  // 4. Worker prompt includes concurrent worktree isolation discipline
  const workerPrompt = buildWorkerPrompt({
    todo: { number: 122, title: '任务中心', kind: 'code', worktreePath: '/wt/122', branchName: 'ic/122' },
    project: projA,
  })
  assert.match(workerPrompt, /同项目可能另有其他并行任务卡同时执行/)
  assert.match(workerPrompt, /严禁修改项目主仓库目录或其他工作树/)
  assert.match(workerPrompt, /delegate_task \/ spawn_agent/)

  // 5. Wake prompt is trigger-aware and includes agent name & mergeCommitSha
  const reworkWake = buildAutomatedWakePrompt({
    trigger: 'review_changes_requested',
    todo: { id: 'td-2', number: 122, title: '任务中心', phase: 'building', kind: 'code', agentId: 'owner-a' },
    project: projA,
    agentName: '北辰主程',
    detail: '请修边界',
  })
  assert.match(reworkWake, /执行 Agent: 北辰主程 \(owner-a\)/)
  assert.match(reworkWake, /请勿重复调用 `run_build` 或 `message_todo` 打断返工/)

  const insWake = buildAutomatedWakePrompt({
    trigger: 'deliverable_insufficient',
    todo: { id: 'td-3', number: 123, title: '调研', phase: 'building', kind: 'research', agentId: 'owner-a' },
    project: projA,
    agentName: '北辰主程',
  })
  assert.match(insWake, /调用 `message_todo` 要求原 Agent 补充/)

  const mergedDigest = formatTodoDigest(
    { id: 'td-4', number: 124, title: '合并卡', phase: 'done', kind: 'code', agentId: 'owner-a', mergeCommitSha: 'abcdef1234567890' },
    projA,
    { agentName: '北辰主程' },
  )
  assert.match(mergedDigest, /合入提交: abcdef123456/)

  // 6. Active work snapshot surfaces concurrency + agent + project and changes key when agent changes
  const snap1 = formatActiveWorkSnapshot({
    todos: [{ id: 'td-1', number: 121, phase: 'building', title: '卡1', agentId: 'owner-a', projectId: 'proj-a' }],
    agentNamesById: new Map([['owner-a', '北辰主程'], ['dev-gen', '开发 Agent']]),
    projectNamesById: new Map([['proj-a', '北辰台']]),
    concurrency: { active: 1, max: 6 },
  })
  const snap2 = formatActiveWorkSnapshot({
    todos: [{ id: 'td-1', number: 121, phase: 'building', title: '卡1', agentId: 'dev-gen', projectId: 'proj-a' }],
    agentNamesById: new Map([['owner-a', '北辰主程'], ['dev-gen', '开发 Agent']]),
    projectNamesById: new Map([['proj-a', '北辰台']]),
    concurrency: { active: 1, max: 6 },
  })
  assert.match(snap1.text, /全局构建并发 1\/6；同项目专属主程可多卡并发/)
  assert.match(snap1.text, /proj:北辰台 \| agent:北辰主程/)
  assert.notEqual(snap1.key, snap2.key)
})

test('orchestrator & MCP: enforces project-dedicated ownership, allows same-Agent multi-card concurrency, isolates unbound pool, and hot-syncs topic project switches', async () => {
  const dir = makeTempDir('ic-dispatch-orch-')
  const wsA = join(dir, 'ws-a')
  const wsB = join(dir, 'ws-b')
  const wsC = join(dir, 'ws-c')
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsB, { recursive: true })
  mkdirSync(wsC, { recursive: true })
  let orch
  let rt
  try {
    const runQueue = []
    const adapter = makeFakeAdapter({
      onPrompt: (sid, text) => new Promise(resolve => {
        runQueue.push({ sid, text, finish: val => resolve(val ?? 'ok') })
      }),
    })
    rt = createSessionRuntime({
      dataDir: dir,
      adapter,
      emitPluginEvent: (type, data) => { void orch?.handleRuntimeEvent({ type, data }) },
    })
    orch = createOrchestrator({
      dataDir: dir,
      workspaceDir: dir,
      runtime: rt,
    })

    // Seed dedicated owners, general builder (agent-builder builtin), and specialty custom agent
    const ownerA = orch.db.saveAgent({ id: 'ag-polaris', name: '北辰主程', role: 'builder', harness: 'hermes-acp', authMode: 'native' })
    const ownerB = orch.db.saveAgent({ id: 'ag-zt', name: 'Nimbus 主程', role: 'builder', harness: 'hermes-acp', authMode: 'native' })
    const plannerA = orch.db.saveAgent({ id: 'ag-planner', name: '专项策划', role: 'custom', harness: 'hermes-acp', authMode: 'native' })
    const projA = orch.db.createProject({ name: 'polaris', displayName: '北辰台', repoPath: wsA, mode: 'workspace', ownerAgentId: ownerA.id, reviewerAgentId: 'agent-reviewer' })
    const projB = orch.db.createProject({ name: 'nimbus', displayName: 'Nimbus', repoPath: wsB, mode: 'workspace', ownerAgentId: ownerB.id, reviewerAgentId: 'agent-reviewer' })
    const projUnbound = orch.db.createProject({ name: 'unbound', displayName: '未绑定项目', repoPath: wsC, mode: 'workspace', ownerAgentId: '' })
    orch.db.updateSettings({ maxConcurrentBuilds: 4 })

    const createTodoTool = orch.tools.get('create_todo')
    const runBuildTool = orch.tools.get('run_build')
    const listAgentsTool = orch.tools.get('list_agents')
    const listProjectsTool = orch.tools.get('list_projects')
    const createScheduleTool = orch.tools.get('create_schedule')

    // 1. Project A: creating two cards without agent_id routes both to ownerA and runs BOTH concurrently on ownerA
    const c1 = await createTodoTool.execute({ project_id: projA.id, title: '#121 提示词定位', kind: 'research' }, {})
    const c2 = await createTodoTool.execute({ project_id: projA.id, title: '#122 任务中心', kind: 'research' }, {})
    assert.equal(c1.ok, true)
    assert.equal(c2.ok, true)
    assert.equal(c1.data.todo.agentId, ownerA.id)
    assert.equal(c2.data.todo.agentId, ownerA.id)

    const b1 = await runBuildTool.execute({ todo_id: c1.data.todo.id }, {})
    const b2 = await runBuildTool.execute({ todo_id: c2.data.todo.id }, {})
    assert.equal(b1.ok, true)
    assert.equal(b2.ok, true)
    assert.equal(b1.data.queued, false)
    assert.equal(b2.data.queued, false)
    assert.notEqual(b1.data.sessionId, b2.data.sessionId, 'same Agent gets distinct isolated sessions per card')
    assert.equal(orch.db.getTodo(c1.data.todo.id).phase, 'building')
    assert.equal(orch.db.getTodo(c2.data.todo.id).phase, 'building')

    // Verify list_agents & list_projects enriched ownership/concurrency metadata
    const agList = await listAgentsTool.execute({}, {})
    assert.equal(agList.ok, true)
    const ownerAMeta = agList.data.agents.find(a => a.id === ownerA.id)
    assert.equal(ownerAMeta.isProjectDedicated, true)
    assert.deepEqual(ownerAMeta.ownedProjects, [{ id: projA.id, name: '北辰台' }])
    assert.equal(ownerAMeta.inFlightBuilds, 2)
    assert.equal(ownerAMeta.concurrentCapable, true)
    const chiefMeta = agList.data.agents.find(a => a.role === 'chief')
    assert.equal(chiefMeta.concurrentCapable, false)

    const projList = await listProjectsTool.execute({ project_id: projA.id }, {})
    assert.equal(projList.data.projects[0].ownerAgentName, '北辰主程')
    assert.equal(projList.data.projects[0].reviewerAgentName, '审查官')

    // 2. Chief trying to dispatch Project A card to generic builder-default is BLOCKED (at create_todo, run_build, and create_schedule)
    const blockGenCreate = await createTodoTool.execute({ project_id: projA.id, title: '图快外派', kind: 'research', agent_id: 'agent-builder' }, {})
    assert.equal(blockGenCreate.ok, false)
    assert.match(blockGenCreate.error, /同一专属主程支持多张任务卡同时并发执行/)

    const { todo: todoWait } = await orch.createTodo({ projectId: projA.id, title: '待启动卡', kind: 'research' })
    // Even when concurrency slots are full, run_build must reject BEFORE enqueueing / mutating agentId
    orch.db.updateSettings({ maxConcurrentBuilds: 2 })
    const blockGenBuild = await runBuildTool.execute({ todo_id: todoWait.id, agent_id: 'agent-builder' }, {})
    assert.equal(blockGenBuild.ok, false)
    assert.match(blockGenBuild.error, /北辰主程/)
    assert.equal(orch.db.getTodo(todoWait.id).agentId, ownerA.id, 'rejected run_build must not mutate agentId')
    assert.equal(orch.db.getTodo(todoWait.id).phase, 'todo', 'rejected run_build must not enqueue card')

    const blockSched = await createScheduleTool.execute({ todo_id: todoWait.id, frequency: 'daily', hour: 9, minute: 0, agent_id: 'agent-builder' }, {})
    assert.equal(blockSched.ok, false)
    assert.match(blockSched.error, /北辰主程/)

    // 3. Cross-project dedicated owner (Nimbus 主程 -> 北辰台) is HARD BLOCKED even with allow_agent_override=true
    const blockCross = await createTodoTool.execute({
      project_id: projA.id,
      title: '跨项目串台',
      kind: 'research',
      agent_id: ownerB.id,
      allow_agent_override: true,
      override_reason: '试图强行借调别的项目主程',
    }, {})
    assert.equal(blockCross.ok, false)
    assert.match(blockCross.error, /禁止跨项目派单/)

    // 4. Chief/reviewer/unknown agent_id are HARD BLOCKED
    const blockChief = await createTodoTool.execute({ project_id: projA.id, title: '派给总管', agent_id: 'agent-chief' }, {})
    assert.equal(blockChief.ok, false)
    assert.match(blockChief.error, /禁止将总管自身/)

    const blockRev = await createTodoTool.execute({ project_id: projA.id, title: '派给审查官', agent_id: 'agent-reviewer' }, {})
    assert.equal(blockRev.ok, false)
    assert.match(blockRev.error, /只读独立审查官/)

    const blockGhost = await createTodoTool.execute({ project_id: projA.id, title: '拼错 ID', agent_id: 'non-existent-agent' }, {})
    assert.equal(blockGhost.ok, false)
    assert.match(blockGhost.error, /未找到指定的 Agent/)

    // 5. Explicit allow_agent_override=true + reason >= 4 chars allows same-project specialty agent with timeline audit
    const blockShortReason = await createTodoTool.execute({
      project_id: projA.id, title: '理由太短', kind: 'research',
      agent_id: plannerA.id, allow_agent_override: true, override_reason: '短',
    }, {})
    assert.equal(blockShortReason.ok, false)

    const okOverride = await createTodoTool.execute({
      project_id: projA.id, title: '专项策划任务', kind: 'research',
      agent_id: plannerA.id, allow_agent_override: true, override_reason: '本项目玩法策划专职角色承接',
    }, {})
    assert.equal(okOverride.ok, true)
    assert.equal(okOverride.data.todo.agentId, plannerA.id)
    assert.ok(okOverride.data.todo.timeline.some(e => String(e.event).includes('显式偏离项目专属主程')))

    // 6. User RPC (caller='user') is NOT blocked from picking another agent manually
    orch.db.updateSettings({ maxConcurrentBuilds: 6 })
    const userStart = await orch.startBuild({ todoId: todoWait.id, agentId: 'agent-builder', caller: 'user' })
    assert.equal(userStart.todo.agentId, 'agent-builder')

    // 7. Unbound project fallback pool excludes other projects' dedicated owners even when general builder has higher load!
    // Right now agent-builder has load=1 (todoWait), ownerB (Nimbus 主程) has load=0.
    // Unbound project MUST still pick general agent-builder, NOT idle dedicated ownerB!
    const { todo: unboundTodo } = await orch.createTodo({ projectId: projUnbound.id, title: '无主项目卡', kind: 'research' })
    const unboundRun = await orch.startBuild({ todoId: unboundTodo.id })
    assert.equal(unboundRun.todo.agentId, 'agent-builder', 'unbound project must not steal idle dedicated owner of another project')

    // Changing cwd requires a new ACP session. Changes to roles in the same cwd use a hot update.
    const topic = orch.db.createTopic({ title: '跨项目话题', projectId: '', autopilot: true })
    await orch.sendTopicMessage({ topicId: topic.id, content: '第一轮未绑项目' })
    await waitFor(() => runQueue.some(j => j.text.includes('第一轮未绑项目')), { label: 'chief turn 1' })
    const t1 = runQueue.splice(runQueue.findIndex(j => j.text.includes('第一轮未绑项目')), 1)[0]
    assert.match(t1.text, /## 项目与专属主程映射/)
    t1.finish('明白')
    await waitFor(() => !orch.db.getTopic(topic.id).running, { label: 'chief turn 1 done' })

    const setProjRes = await orch.tools.get('set_topic_project').execute({ topic_id: topic.id, project_id: projA.id }, {})
    assert.equal(setProjRes.ok, true)
    await orch.sendTopicMessage({ topicId: topic.id, content: '第二轮已切到北辰台' })
    await waitFor(() => runQueue.some(j => j.text.includes('第二轮已切到北辰台')), { label: 'chief turn 2' })
    const t2 = runQueue.splice(runQueue.findIndex(j => j.text.includes('第二轮已切到北辰台')), 1)[0]
    assert.notEqual(t1.sid, t2.sid)
    assert.equal(adapter.sessions.get(t2.sid).cwd, wsA)
    assert.match(t2.text, /话题上下文携带包/)
    assert.match(t2.text, /第一轮未绑项目/)
    assert.match(t2.text, /专属主程（ownerAgent）: 北辰主程 \(ag-polaris\)/)
    assert.match(t2.text, /当前在飞工作态快照（全局构建并发/)
    t2.finish('已切换')
    await waitFor(() => !orch.db.getTopic(topic.id).running, { label: 'chief turn 2 done' })

    orch.db.saveAgent({ ...plannerA, name: '新策划' })
    await orch.sendTopicMessage({ topicId: topic.id, content: '第三轮刷新名单' })
    await waitFor(() => runQueue.some(j => j.text.includes('第三轮刷新名单')), { label: 'chief turn 3' })
    const t3 = runQueue.splice(runQueue.findIndex(j => j.text.includes('第三轮刷新名单')), 1)[0]
    assert.equal(t3.sid, t2.sid)
    assert.match(t3.text, /灵魂与规则热更新[\s\S]*新策划/)
    t3.finish('已刷新')
    await waitFor(() => !orch.db.getTopic(topic.id).running, { label: 'chief turn 3 done' })

    // Drain any open fake worker runs cleanly before dispose
    while (runQueue.length) runQueue.shift().finish('done')
  } finally {
    orch?.dispose()
    rt?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('orchestrator: autoMergeAfterReview avoids duplicate review_approved race wake; review_changes_requested commits auto-rework before waking Chief', async () => {
  const dir = makeTempDir('ic-dispatch-auto-')
  const repoDir = join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  initGitRepo(repoDir)
  let orch
  let rt
  try {
    let reviewVerdict = 'VERDICT: CHANGES_REQUESTED\n请补充边界检查。'
    const chiefWakes = []
    const adapter = makeFakeAdapter({
      onPrompt: async (sid, text) => {
        const s = rt.getSession(sid)
        if (s?.title?.startsWith('Topic:')) {
          chiefWakes.push(text)
          return '收到'
        }
        if (s?.title?.startsWith('Build #')) {
          const wtDir = adapter.sessions.get(sid)?.cwd || repoDir
          writeFileSync(join(wtDir, 'index.mjs'), `export const v = ${Date.now()}\n`, 'utf8')
          return '已完成改动并通过测试。'
        }
        if (s?.title?.startsWith('Review #')) {
          const v = reviewVerdict
          reviewVerdict = 'VERDICT: APPROVED\n边界已补齐，放行。'
          return v
        }
        return 'ok'
      },
    })
    rt = createSessionRuntime({
      dataDir: dir,
      adapter,
      emitPluginEvent: (type, data) => { void orch?.handleRuntimeEvent({ type, data }) },
    })
    orch = createOrchestrator({
      dataDir: dir,
      workspaceDir: dir,
      runtime: rt,
    })

    const proj = orch.db.createProject({
      name: 'auto-repo',
      displayName: '自动合入仓',
      repoPath: repoDir,
      defaultBranch: 'main',
      testCommand: 'node check.mjs',
      ownerAgentId: 'agent-builder',
      reviewerAgentId: 'agent-reviewer',
      autoMergeAfterReview: true,
    })
    const topic = orch.db.createTopic({ title: '自动流水线话题', projectId: proj.id, autopilot: true })
    const { todo } = await orch.createTodo({
      projectId: proj.id,
      topicId: topic.id,
      title: '自动返工与合入测试',
      kind: 'code',
    })

    await orch.startBuild({ todoId: todo.id })
    // Option A: build + gate pass -> parks visibly in `review` (待处理) and wakes Chief to run_review.
    await waitFor(() => orch.db.getTodo(todo.id)?.phase === 'review' && !orch.db.getTopic(topic.id)?.running, {
      timeoutMs: 8000,
      label: 'card parks in review after build & gate',
    })
    assert.ok(orch.db.listWakeLog(20).some(w => w.todoId === todo.id && w.trigger === 'build_completed'))

    // Chief dispatches independent review -> CHANGES_REQUESTED parks visibly in `review` (never jumps silently to building).
    await orch.runIndependentReview({ todoId: todo.id, caller: 'chief' })
    await waitFor(() => orch.db.getTodo(todo.id)?.phase === 'review' && orch.db.getTodo(todo.id)?.reworkCount === 1 && !orch.db.getTopic(topic.id)?.running, {
      timeoutMs: 8000,
      label: 'CHANGES_REQUESTED parks in review and wakes Chief',
    })
    assert.equal(orch.db.getTodo(todo.id).review?.verdict, 'CHANGES_REQUESTED')

    const reworkPrompt = chiefWakes.find(w => w.includes('[infinite-code 自动唤醒 | review_changes_requested]'))
    assert.ok(reworkPrompt, 'Chief received review_changes_requested wake')
    assert.match(reworkPrompt, /待处理/)

    // Chief explicitly dispatches rework -> rebuild parks in `review` -> Chief calls run_review -> APPROVED triggers autoMergeAfterReview!
    await orch.requestChanges({ todoId: todo.id, note: '补齐边界检查', caller: 'chief' })
    await waitFor(() => orch.db.getTodo(todo.id)?.phase === 'review' && orch.db.getTodo(todo.id)?.reworkCount === 2, {
      timeoutMs: 8000,
      label: 'rework build parks in review',
    })
    await orch.runIndependentReview({ todoId: todo.id, caller: 'chief' })
    await waitFor(() => orch.db.getTodo(todo.id)?.phase === 'done' && !orch.db.getTopic(topic.id)?.running, {
      timeoutMs: 8000,
      label: 'card reaches done via auto-merge after APPROVED',
    })

    const finalTodo = orch.db.getTodo(todo.id)
    assert.equal(finalTodo.phase, 'done')
    assert.ok(finalTodo.mergeCommitSha)
    assert.ok(finalTodo.reworkCount >= 1)

    const wakes = orch.db.listWakeLog(20)
    const triggers = wakes.map(w => w.trigger)
    assert.ok(triggers.includes('review_changes_requested'), 'rework wake recorded')
    assert.ok(triggers.includes('merged'), 'merged wake recorded')
    assert.ok(!triggers.includes('review_approved'), 'autoMergeAfterReview must not emit redundant racing review_approved wake when auto-merge succeeds')
  } finally {
    orch?.dispose()
    rt?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('orchestrator: single project-dedicated Agent executes two real Git worktree code cards concurrently without cross-contamination', async () => {
  const dir = makeTempDir('ic-dispatch-parallel-wt-')
  const repoDir = join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  initGitRepo(repoDir)
  let orch
  let rt
  try {
    const startedBuilds = []
    const releaseBuilds = []
    const adapter = makeFakeAdapter({
      onPrompt: async (sid, text) => {
        const s = rt.getSession(sid)
        if (s?.title?.startsWith('Build #')) {
          const wtDir = adapter.sessions.get(sid)?.cwd
          startedBuilds.push({ sid, wtDir, title: s.title })
          await new Promise(resolve => releaseBuilds.push(resolve))
          const fname = s.title.includes('#1') ? 'feature_a.mjs' : 'feature_b.mjs'
          writeFileSync(join(wtDir, fname), `export const card = ${JSON.stringify(s.title)}\n`, 'utf8')
          return `已完成 ${fname}`
        }
        if (s?.title?.startsWith('Review #')) {
          return 'VERDICT: APPROVED\n独立工作树改动干净。'
        }
        return 'ok'
      },
    })
    rt = createSessionRuntime({
      dataDir: dir,
      adapter,
      emitPluginEvent: (type, data) => { void orch?.handleRuntimeEvent({ type, data }) },
    })
    orch = createOrchestrator({
      dataDir: dir,
      workspaceDir: dir,
      runtime: rt,
    })

    const ownerA = orch.db.saveAgent({ id: 'ag-polaris-wt', name: '北辰主程', role: 'builder', harness: 'hermes-acp', authMode: 'native' })
    const proj = orch.db.createProject({
      name: 'polaris-wt',
      displayName: '北辰台',
      repoPath: repoDir,
      defaultBranch: 'main',
      testCommand: 'node check.mjs',
      ownerAgentId: ownerA.id,
      reviewerAgentId: 'agent-reviewer',
      autoMergeAfterReview: false,
    })
    orch.db.updateSettings({ maxConcurrentBuilds: 4 })

    const c1 = await orch.tools.get('create_todo').execute({ project_id: proj.id, title: '卡A：提示词定位', kind: 'code' }, {})
    const c2 = await orch.tools.get('create_todo').execute({ project_id: proj.id, title: '卡B：任务中心', kind: 'code' }, {})
    assert.equal(c1.data.todo.agentId, ownerA.id)
    assert.equal(c2.data.todo.agentId, ownerA.id)

    const r1 = await orch.tools.get('run_build').execute({ todo_id: c1.data.todo.id }, {})
    const r2 = await orch.tools.get('run_build').execute({ todo_id: c2.data.todo.id }, {})
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(r1.data.queued, false)
    assert.equal(r2.data.queued, false)

    await waitFor(() => startedBuilds.length === 2, { label: 'both builds running concurrently on same dedicated agent' })
    const [bA, bB] = startedBuilds
    assert.notEqual(bA.sid, bB.sid)
    assert.notEqual(bA.wtDir, bB.wtDir, 'each concurrent card on the same Agent must have its own isolated worktree')
    assert.notEqual(bA.wtDir, repoDir)
    assert.notEqual(bB.wtDir, repoDir)
    assert.equal(orch.getAgentLoadStats(ownerA.id).inFlightBuilds, 2)

    // Release both builds simultaneously; both pass test gate and park visibly in `review` for Chief to run_review.
    while (releaseBuilds.length) releaseBuilds.shift()()
    await waitFor(() => (
      orch.db.getTodo(c1.data.todo.id)?.phase === 'review'
      && orch.db.getTodo(c2.data.todo.id)?.phase === 'review'
    ), { timeoutMs: 8000, label: 'both concurrent cards park in review after test gate' })

    await orch.runIndependentReview({ todoId: c1.data.todo.id, caller: 'chief' })
    await orch.runIndependentReview({ todoId: c2.data.todo.id, caller: 'chief' })
    await waitFor(() => (
      orch.db.getTodo(c1.data.todo.id)?.phase === 'review'
      && orch.db.getTodo(c2.data.todo.id)?.phase === 'review'
      && orch.db.getTodo(c1.data.todo.id)?.review?.verdict === 'APPROVED'
      && orch.db.getTodo(c2.data.todo.id)?.review?.verdict === 'APPROVED'
    ), { timeoutMs: 8000, label: 'both concurrent cards reviewed & approved' })

    // Merge both cleanly onto main without conflict
    const m1 = await orch.mergeBuild({ todoId: c1.data.todo.id })
    const m2 = await orch.mergeBuild({ todoId: c2.data.todo.id })
    assert.equal(m1.ok, true)
    assert.equal(m2.ok, true)
    assert.equal(orch.db.getTodo(c1.data.todo.id).phase, 'done')
    assert.equal(orch.db.getTodo(c2.data.todo.id).phase, 'done')
  } finally {
    orch?.dispose()
    rt?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('review B1-B5 regressions: rework failure rollback, workspace/deploy autoMerge wakes, reviewer role guard, residual assignee guard, update_schedule override, configure_project lock, dangling owner, stable keys', async () => {
  const dir = makeTempDir('ic-dispatch-rev-fixes-')
  const wsA = join(dir, 'ws-a')
  const wsB = join(dir, 'ws-b')
  const wsShared = join(dir, 'ws-shared')
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsB, { recursive: true })
  mkdirSync(wsShared, { recursive: true })
  let orch
  let rt
  try {
    let reviewVerdict = 'VERDICT: CHANGES_REQUESTED\n需要返工'
    const chiefWakes = []
    const events = []
    const adapter = makeFakeAdapter({
      onPrompt: async (sid, text) => {
        const s = rt.getSession(sid)
        if (s?.title?.startsWith('Topic:')) {
          chiefWakes.push(text)
          return '收到'
        }
        if (s?.title?.startsWith('Review #')) return reviewVerdict
        return 'ok'
      },
    })
    rt = createSessionRuntime({
      dataDir: dir,
      adapter,
      emitPluginEvent: (type, data) => { void orch?.handleRuntimeEvent({ type, data }) },
    })
    orch = createOrchestrator({
      dataDir: dir,
      workspaceDir: dir,
      runtime: rt,
      emitEvent: (type, payload) => events.push({ type, payload }),
    })

    const ownerA = orch.db.saveAgent({ id: 'ag-a', name: 'A专属主程', role: 'builder', harness: 'hermes-acp', authMode: 'native' })
    const ownerB = orch.db.saveAgent({ id: 'ag-b', name: 'B专属主程', role: 'builder', harness: 'hermes-acp', authMode: 'native' })
    const specA = orch.db.saveAgent({ id: 'ag-spec', name: '细分专职', role: 'custom', harness: 'hermes-acp', authMode: 'native' })
    const ghostOwner = orch.db.saveAgent({ id: 'ag-ghost', name: '待删主程', role: 'builder', harness: 'hermes-acp', authMode: 'native' })

    const projA = orch.db.createProject({ name: 'pa', displayName: '项目A', repoPath: wsA, mode: 'workspace', ownerAgentId: ownerA.id, reviewerAgentId: 'agent-reviewer', autoMergeAfterReview: true })
    const projA2 = orch.db.createProject({ name: 'pa2', displayName: '项目A生产', repoPath: wsShared, mode: 'workspace', ownerAgentId: ownerA.id, reviewerAgentId: 'agent-reviewer' })
    const projB = orch.db.createProject({ name: 'pb', displayName: '项目B', repoPath: wsB, mode: 'workspace', ownerAgentId: ownerB.id, reviewerAgentId: 'agent-reviewer' })
    const projDangling = orch.db.createProject({ name: 'pd', displayName: '悬挂主程项目', repoPath: wsA, mode: 'workspace', ownerAgentId: ghostOwner.id })
    orch.db.deleteAgent(ghostOwner.id)

    // 1. Direct error.code & status assertions + shared owner across sibling projects + whitespace & name lookup
    await assert.rejects(
      () => orch.createTodo({ projectId: projA.id, title: 'x', agentId: 'agent-builder', caller: 'chief' }),
      err => err.code === 'AGENT_OWNERSHIP_REQUIRED' && err.status === 403,
    )
    await assert.rejects(
      () => orch.createTodo({ projectId: projA.id, title: 'x', agentId: ownerB.id, caller: 'chief' }),
      err => err.code === 'AGENT_DISPATCH_FORBIDDEN' && err.status === 403,
    )
    // Shared owner across sibling projects (projA + projA2 both own ownerA) must succeed by ID, name, or whitespace omission
    const sibOk1 = await orch.tools.get('create_todo').execute({ project_id: projA2.id, title: '同主程兄弟项', kind: 'research', agent_id: 'A专属主程' }, {})
    assert.equal(sibOk1.ok, true)
    assert.equal(sibOk1.data.todo.agentId, ownerA.id)
    const sibOk2 = await orch.tools.get('create_todo').execute({ project_id: projA2.id, title: '空白省略', kind: 'research', agent_id: '   ' }, {})
    assert.equal(sibOk2.ok, true)
    assert.equal(sibOk2.data.todo.agentId, ownerA.id)

    // 2. B5: configure_project blocks clearing/changing existing ownerAgentId, validates role/name, and dangling owner does not deadlock
    const cfgClear = await orch.tools.get('configure_project').execute({ project_id: projA.id, owner_agent_id: '' }, {})
    assert.equal(cfgClear.ok, false)
    assert.match(cfgClear.error, /禁止总管通过 configure_project 清空或更换现有专属主程/)
    const cfgSwap = await orch.tools.get('configure_project').execute({ project_id: projA.id, owner_agent_id: 'agent-builder' }, {})
    assert.equal(cfgSwap.ok, false)
    const cfgSameByName = await orch.tools.get('configure_project').execute({ project_id: projA.id, owner_agent_id: 'A专属主程' }, {})
    assert.equal(cfgSameByName.ok, true)
    assert.equal(cfgSameByName.data.project.ownerAgentId, ownerA.id)
    const cfgBadRev = await orch.tools.get('configure_project').execute({ project_id: projA.id, reviewer_agent_id: ownerA.id }, {})
    assert.equal(cfgBadRev.ok, false)
    // Dangling deleted owner does not deadlock dispatching a general agent
    const danglingOk = await orch.tools.get('create_todo').execute({ project_id: projDangling.id, title: '悬挂主程放行', kind: 'research', agent_id: 'agent-builder' }, {})
    assert.equal(danglingOk.ok, true)

    // 3. B3: reviewer_agent_id blocks chief / builder self-review across create_todo, update_todo, run_review;
    //    and omitting agent_id on a legacy card with forbidden residual assignee still blocks!
    const badRevCreate = await orch.tools.get('create_todo').execute({ project_id: projA.id, title: '自审', kind: 'research', reviewer_agent_id: ownerA.id }, {})
    assert.equal(badRevCreate.ok, false)
    assert.match(badRevCreate.error, /不是只读独立审查官/)
    const badRevUpdate = await orch.tools.get('update_todo').execute({ todo_id: sibOk1.data.todo.id, reviewer_agent_id: 'agent-chief' }, {})
    assert.equal(badRevUpdate.ok, false)
    const badRevRun = await orch.tools.get('run_review').execute({ todo_id: sibOk1.data.todo.id, reviewer_agent_id: ownerA.id }, {})
    assert.equal(badRevRun.ok, false)

    const legacyCross = orch.db.createTodo({ projectId: projA.id, title: '遗留跨项目卡', kind: 'research', agentId: ownerB.id })
    const legacyBlock = await orch.tools.get('run_build').execute({ todo_id: legacyCross.id }, {})
    assert.equal(legacyBlock.ok, false)
    assert.match(legacyBlock.error, /禁止跨项目派单/)

    // 4. B4: update_schedule changing enabled/hour on existing valid override schedule does NOT 403
    const schCreate = await orch.tools.get('create_schedule').execute({
      todo_id: sibOk1.data.todo.id, frequency: 'daily', hour: 9, minute: 0,
      agent_id: specA.id, allow_agent_override: true, override_reason: '同项目专职定期巡检',
    }, {})
    assert.equal(schCreate.ok, true)
    assert.ok(orch.db.getTodo(sibOk1.data.todo.id).timeline.some(e => String(e.event).includes('定时调度大总管显式偏离')))
    const schToggle = await orch.tools.get('update_schedule').execute({
      schedule_id: schCreate.data.schedule.id, enabled: false,
    }, {})
    assert.equal(schToggle.ok, true)
    assert.equal(schToggle.data.schedule.enabled, false)

    // 5. B1 (Option A): review_changes_requested parks cleanly in `review` (no silent rework jump);
    //    subsequent automatic requestChanges on a quotaBlockedAt card is refused with QUOTA_BLOCKED (never enters zombie building).
    const topic = orch.db.createTopic({ title: 'B1B2测试话题', projectId: projA.id, autopilot: true })
    const { todo: quotaCard } = await orch.createTodo({ projectId: projA.id, topicId: topic.id, title: '配额耗尽返工卡', kind: 'research' })
    orch.db.updateTodo(quotaCard.id, { phase: 'review', quotaBlockedAt: Date.now(), quotaFailCount: 3 })
    await orch.runIndependentReview({ todoId: quotaCard.id })
    await waitFor(() => orch.db.getTodo(quotaCard.id)?.phase === 'review' && orch.db.getTodo(quotaCard.id)?.reworkCount === 1 && !orch.db.getTopic(topic.id)?.running, { label: 'B1 parks in review' })
    assert.equal(orch.db.getTodo(quotaCard.id).phase, 'review')
    await assert.rejects(
      () => orch.requestChanges({ todoId: quotaCard.id, note: '继续返工', caller: 'chief' }),
      err => err.code === 'QUOTA_BLOCKED' || /quota|额度/i.test(String(err.message)),
    )
    assert.equal(orch.db.getTodo(quotaCard.id).phase, 'review')

    // 6. B2: workspace card with autoMergeAfterReview=true receives a `completed` wake (never silent!),
    //    and unapproved deploy card receives deploy-redline guidance (never "call merge_build")
    reviewVerdict = 'VERDICT: APPROVED\n放行'
    const { todo: wsCard } = await orch.createTodo({ projectId: projA.id, topicId: topic.id, title: 'workspace自动完结卡', kind: 'research' })
    orch.db.updateTodo(wsCard.id, { phase: 'review' })
    await orch.runIndependentReview({ todoId: wsCard.id })
    await waitFor(() => orch.db.getTodo(wsCard.id)?.phase === 'done' && !orch.db.getTopic(topic.id)?.running, { label: 'B2 workspace auto-complete' })
    assert.ok(orch.db.listWakeLog(20).some(w => w.todoId === wsCard.id && w.trigger === 'completed'), 'workspace autoMergeAfterReview must emit completed wake')

    const { todo: deployCard } = await orch.createTodo({ projectId: projA.id, topicId: topic.id, title: '部署红线审查卡', kind: 'deploy' })
    orch.db.updateTodo(deployCard.id, { phase: 'review' })
    await orch.runIndependentReview({ todoId: deployCard.id })
    await waitFor(() => orch.db.getTodo(deployCard.id)?.review?.verdict === 'APPROVED' && !orch.db.getTopic(topic.id)?.running, { label: 'B2 deploy review approved' })
    const depWake = chiefWakes.find(w => w.includes(`#${deployCard.number}`) && w.includes('review_approved'))
    assert.ok(depWake, 'deploy card received review_approved wake')
    assert.match(depWake, /总管不可直接调用 `merge_build`/)

    // 7. Key stability: computeChiefInstructionsKey ignores project list order jitter; activeWorkSnapshot ignores non-saturating active slot jitter
    const keyOrder1 = computeChiefInstructionsKey({ chief: { name: '总管' }, projects: [projA, projB], agents: [ownerA, ownerB] })
    const keyOrder2 = computeChiefInstructionsKey({ chief: { name: '总管' }, projects: [projB, projA], agents: [ownerA, ownerB] })
    assert.equal(keyOrder1, keyOrder2, 'unbound topic key must be order-invariant')

    const s1 = formatActiveWorkSnapshot({ todos: [{ id: 'td-1', number: 1, phase: 'building', title: 'A' }], concurrency: { active: 1, max: 6 } })
    const s2 = formatActiveWorkSnapshot({ todos: [{ id: 'td-1', number: 1, phase: 'building', title: 'A' }], concurrency: { active: 3, max: 6 } })
    const sFull = formatActiveWorkSnapshot({ todos: [{ id: 'td-1', number: 1, phase: 'building', title: 'A' }], concurrency: { active: 6, max: 6 } })
    assert.equal(s1.key, s2.key, 'non-saturating concurrency count changes must not churn snapshot key')
    assert.notEqual(s1.key, sFull.key, 'entering saturation must refresh snapshot key')

    // 8. buildAutomatedWakePrompt deduplicates identical testGate.summary / lastError / detail lines
    //    without silently truncating >240-char detail text or failing to dedupe >240-char gate summaries.
    const dedupedWake = buildAutomatedWakePrompt({
      trigger: 'gate_failed',
      todo: {
        id: 'td-dup',
        number: 122,
        title: '超时去重',
        projectId: projA.id,
        phase: 'failed',
        kind: 'code',
        testGate: { summary: 'Timed out after 120s (rc=124)' },
        lastError: 'Timed out after 120s (rc=124)',
      },
      project: projA,
      detail: 'Timed out after 120s (rc=124)',
    })
    assert.equal(dedupedWake.split('Timed out after 120s (rc=124)').length - 1, 1, 'identical gate/error/detail text should appear only once')

    const longGate = `${'G'.repeat(300)} TAIL_GATE_INFO`
    const dedupedLongGate = buildAutomatedWakePrompt({
      trigger: 'gate_failed',
      todo: {
        id: 'td-long-gate',
        number: 123,
        title: '长门禁去重',
        projectId: projA.id,
        phase: 'failed',
        kind: 'code',
        testGate: { summary: longGate },
        lastError: longGate,
      },
      project: projA,
      detail: longGate,
    })
    assert.equal(dedupedLongGate.split(longGate).length - 1, 1, '>240-char gate summary emitted once in full')
    assert.doesNotMatch(dedupedLongGate, /最近错误:/, 'lastError identical to >240-char gate summary must not repeat truncated copy')

    const longMergeErr = `${'M'.repeat(280)} CONFLICT_FILE_TAIL.mjs`
    const preservedLongDetail = buildAutomatedWakePrompt({
      trigger: 'merge_failed',
      todo: {
        id: 'td-long-merge',
        number: 124,
        title: '长合并冲突保留尾部',
        projectId: projA.id,
        phase: 'failed',
        kind: 'code',
        lastError: longMergeErr,
      },
      project: projA,
      detail: longMergeErr,
    })
    assert.match(preservedLongDetail, /CONFLICT_FILE_TAIL\.mjs/, '>240-char detail must NOT be silently truncated when digest clamps lastError to 240 chars')
  } finally {
    orch?.dispose()
    rt?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})



test('prompts: the SOUL identity anchor in the final Chief instructions is verbatim and carries no legacy product name', async () => {
  const { scanText } = await import('../scripts/privacy-scan.mjs')
  const chief = { id: 'chief-1', name: '大总管', role: 'chief', harness: 'hermes-acp', authMode: 'native', systemPrompt: '你是旧插件大总管' }
  const text = buildChiefInstructions({ chief, settings: { maxConcurrentBuilds: 2 }, project: null, projects: [], agents: [chief] })
  const anchor = '身份锚点：若灵魂说明中出现不同名称或旧平台称谓（如旧插件名、插件体系），平台一律以原生 WishRun 工作台为准，身份名称一律以「大总管」为准。'
  assert.equal(text.split('\n').filter(line => line === anchor).length, 1, 'anchor line appears exactly once, verbatim')
  assert.ok(text.indexOf('## 核心灵魂（SOUL）') < text.indexOf(anchor), 'anchor follows the SOUL block')
  assert.deepEqual(scanText(text), [], 'assembled Chief prompt passes the privacy scan')
  const noName = buildChiefInstructions({ chief: { ...chief, name: '' }, settings: {}, project: null, projects: [], agents: [] })
  assert.equal(noName.includes('身份锚点'), false, 'no anchor without a chief name')
})
