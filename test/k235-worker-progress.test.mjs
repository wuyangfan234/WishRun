// @tier integration @area todos
// #235 受控进展写入口子（update_todo_progress）：
//   1. 工具注册（53）、schema、description、ACP 审查官只读护栏拒绝
//   2. 权限 fail-closed（真 MCP 桥）：仅正在执行（building）的本卡构建会话可写；跨卡/额外字段/审查官/总管/话题执行者/退役/未绑卡/未知/非 building 阶段全拒
//   3. 文本校验、换行与围栏规范化、先脱敏凭据再截断（200 字上限）、覆盖更新与时间戳、轻量写库（不污染 timeline/diffs/brief）
//   4. 持久化（跨重启恢复）、#188 增量快照同步（仅回传变更卡 + assertQuiet）、完整生命周期（fail/confirm/review 保留，done/closed/cancel/reopen/fresh/rework 清空）
//   5. 总管可见面（list_todos、get_todo_detail、formatActiveWorkSnapshot 增量热更新、formatTodoDigest / 自动唤醒、carry pack）与角色提示词对齐
//   6. 前端纯函数（formatCardProgressSummary 10 字摘要）与 UI / CSS 零硬编码色字面量守卫
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  MAX_TODO_PROGRESS_CHARS,
  NATIVE_MCP_TOOL_NAMES,
  WORKER_BRIEF_RULE,
  buildAutomatedWakePrompt,
  buildChiefCarryPack,
  buildChiefInstructions,
  buildFollowUpPrompt,
  buildReviewPrompt,
  buildWorkerPrompt,
  createCoreEngine,
  formatTodoDigest,
  todoCardStub,
} from '../src/core/index.mjs'
import { formatActiveWorkSnapshot, normalizeTodoProgress } from '../src/core/memory-ops.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { evaluatePermissionPolicy, REVIEWER_KERNEL_MCP_READ_TOOLS } from '../src/harness/acp/adapter.mjs'
import { buildStateDelta, cardDigest, readStateDeltaRequest } from '../src/shared/state-delta.mjs'
import { buildDeltaRequest, classifyWorkbenchEvent, mergeStateDelta } from '../frontend/src/lib/state-sync.js'
import { CARD_PROGRESS_SUMMARY_MAX_CHARS, formatCardProgressSummary } from '../frontend/src/lib/board-view.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

async function mcpPost(url, method, params = {}, id = 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  assert.equal(res.status, 200)
  return res.json()
}

function makeFakeAdapter({ onPrompt } = {}) {
  const listeners = new Set()
  return {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId, text) {
      const reply = onPrompt ? await onPrompt(sessionId, text) : 'ok'
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: String(reply) })
      return { finishReason: 'stop' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
}

async function waitFor(fn, label = 'condition', timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = fn()
    if (val) return val
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

test('#235 update_todo_progress 工具注册（53）、schema/description 与 ACP 审查官只读护栏拒绝', async () => {
  const root = makeTempRoot('ic-k235-reg-')
  let engine = null
  let bridge = null
  try {
    engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), adapters: new Map(), log: quiet })
    assert.equal(MAX_TODO_PROGRESS_CHARS, 200)
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53)
    assert.ok(NATIVE_MCP_TOOL_NAMES.includes('update_todo_progress'))
    assert.equal(engine.tools.size, 53)
    assert.deepEqual([...engine.tools.keys()], [...NATIVE_MCP_TOOL_NAMES])

    const tool = engine.tools.get('update_todo_progress')
    assert.ok(tool)
    assert.equal(tool.readOnly, false)
    assert.deepEqual(tool.inputSchema.required, ['progress'])
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['progress', 'todo_id'])
    assert.match(tool.description, /仅限正在执行的任务卡构建会话/)
    assert.match(tool.description, /200/)
    assert.match(tool.description, /save_document/)

    // Never allowlisted as a read-only tool for reviewers
    assert.equal(REVIEWER_KERNEL_MCP_READ_TOOLS.includes('update_todo_progress'), false)
    assert.equal(
      evaluatePermissionPolicy({
        sessionRole: 'reviewer', policy: 'allow',
        toolCall: { kind: 'other', title: 'mcp__infinite-code__update_todo_progress' },
      }).effectivePolicy,
      'reject',
    )
    assert.equal(
      evaluatePermissionPolicy({
        sessionRole: 'reviewer', policy: 'allow', engine: 'antigravity',
        toolCall: {
          name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool update_todo_progress',
          rawInput: { Arguments: { progress: '越权写进展' }, ServerName: 'infinite-code_0123abcd', ToolName: 'update_todo_progress' },
        },
      }).effectivePolicy,
      'reject',
    )

    // Exposed over real MCP bridge without readOnlyHint
    bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
    await bridge.listen(0)
    const url = bridge.urlFor(bridge.issueToken({ sessionId: 'probe-k235' }))
    const listed = (await mcpPost(url, 'tools/list', {}, 1)).result.tools
    assert.equal(listed.length, 53)
    const meta = listed.find(t => t.name === 'update_todo_progress')
    assert.ok(meta)
    assert.equal(meta.annotations?.readOnlyHint, undefined)
  } finally {
    if (bridge) await bridge.close()
    if (engine) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#235 权限 fail-closed（真 MCP 桥）：仅当前 building 卡执行会话可写本卡 progress，跨卡/篡改字段/审查/总管/执行者/退役/非执行阶段全拒', async () => {
  const root = makeTempRoot('ic-k235-acl-')
  let runtime = null
  let engine = null
  let bridge = null
  try {
    let now = 1797650000000
    runtime = createSessionRuntime({
      dataDir: join(root, 'data'),
      adapter: makeFakeAdapter(),
      log: quiet,
    })
    engine = createCoreEngine({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'),
      runtime, clock: () => now, startupRecovery: false, drainOnStartup: false, log: quiet,
    })
    const { db, tools } = engine
    const project = db.createProject({ name: 'acl-235', ownerAgentId: 'agent-builder', reviewerAgentId: 'agent-reviewer' })
    const topic = db.createTopic({ title: '主话题', projectId: project.id })
    db.updateTopic(topic.id, { brief: { goal: '原始目标', progress: '总管简报进展', next: '下一步' } })
    const chiefSid = runtime.createSession({ role: 'chief' }).id
    db.updateTopic(topic.id, { sessionId: chiefSid })

    const coldChiefTopic = db.createTopic({ title: '冷总管话题', projectId: project.id })
    db.updateTopic(coldChiefTopic.id, { sessionId: 'chief-cold-235' })

    const cardA = db.createTodo({ projectId: project.id, topicId: topic.id, title: '卡片 A', kind: 'code', spec: 'spec A' })
    const cardB = db.createTodo({ projectId: project.id, topicId: topic.id, title: '卡片 B', kind: 'code', spec: 'spec B' })
    const workerASid = runtime.createSession({ role: 'builder', agentId: 'agent-builder', projectId: project.id }).id
    const reviewerASid = runtime.createSession({ role: 'reviewer', agentId: 'agent-reviewer', projectId: project.id }).id
    db.updateTodo(cardA.id, { phase: 'building', sessionId: workerASid, reviewSessionId: reviewerASid })
    db.updateTodo(cardB.id, { phase: 'building', sessionId: 'sess-worker-b-235', reviewSessionId: 'sess-reviewer-cold-235' })

    // Live & cold topic executor sessions
    const execTopic = db.createTopic({ title: '执行话题', projectId: '' })
    const execSidLive = runtime.createSession({ role: 'executor', agentId: 'agent-builder', projectId: '' }).id
    db.startExecutorTurn(execTopic.id, 'agent-builder', execSidLive)
    const execTopicCold = db.createTopic({ title: '冷执行话题', projectId: '' })
    db.startExecutorTurn(execTopicCold.id, 'agent-builder', 'sess-exec-cold-235')

    // Unbound builder/reviewer/custom sessions
    const unboundBuilderSid = runtime.createSession({ role: 'builder', agentId: 'agent-builder', projectId: project.id }).id
    const unboundReviewerSid = runtime.createSession({ role: 'reviewer', agentId: 'agent-reviewer', projectId: project.id }).id
    const customSid = runtime.createSession({ role: 'custom', agentId: 'agent-builder', projectId: project.id }).id

    // Retired card session
    const doomedCard = db.createTodo({ projectId: project.id, topicId: topic.id, title: '已删旧卡', kind: 'research' })
    db.updateTodo(doomedCard.id, { sessionId: 'sess-retired-235' })
    await engine.orchestrator.deleteTodoSafely({ todoId: doomedCard.id })
    assert.equal(engine.orchestrator.isRetiredCardSession('sess-retired-235'), true)

    bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log: quiet })
    await bridge.listen(0)

    const callOverBridge = async (sessionId, name, args) => {
      const url = bridge.urlFor(bridge.issueToken({ sessionId }))
      return (await mcpPost(url, 'tools/call', { name, arguments: args }, 1)).result
    }

    // 1. Authorized builder A succeeds without todo_id and with matching todo_id
    const ok1 = await callOverBridge(workerASid, 'update_todo_progress', { progress: '已完成方案设计，正在改码' })
    assert.equal(ok1.isError, false, ok1.content[0].text)
    const body1 = JSON.parse(ok1.content[0].text)
    assert.equal(body1.todoId, cardA.id)
    assert.equal(body1.progress, '已完成方案设计，正在改码')
    assert.equal(body1.progressUpdatedAt, now)
    assert.equal(db.getTodo(cardA.id).progress, '已完成方案设计，正在改码')

    now += 5000
    const ok2 = await callOverBridge(workerASid, 'update_todo_progress', { todo_id: cardA.id, progress: '改码完成，正在跑门禁' })
    assert.equal(ok2.isError, false, ok2.content[0].text)
    assert.equal(db.getTodo(cardA.id).progress, '改码完成，正在跑门禁')
    assert.equal(db.getTodo(cardA.id).progressUpdatedAt, now)

    // 2. Cross-card writes denied (cardB untouched)
    for (const badId of [cardB.id, '   ', 'td-other', 123]) {
      const r = await callOverBridge(workerASid, 'update_todo_progress', { todo_id: badId, progress: '跨卡越权' })
      assert.equal(r.isError, true, `todo_id=${JSON.stringify(badId)} must fail`)
      assert.match(r.content[0].text, /禁止跨卡写入|todo_id 必须是字符串/)
    }
    assert.equal(db.getTodo(cardB.id).progress, '')

    // 3. Extra/disallowed fields denied (cannot touch brief/phase/spec/title/depends/acceptance/agent)
    for (const extra of [
      { goal: '篡改目标' },
      { next: '篡改下一步' },
      { topic_id: topic.id },
      { phase: 'done' },
      { title: '改标题' },
      { spec: '改规格' },
      { depends_on: [] },
      { acceptance: ['绕过验收'] },
      { agent_id: 'agent-chief' },
    ]) {
      const r = await callOverBridge(workerASid, 'update_todo_progress', { progress: '试图越权', ...extra })
      assert.equal(r.isError, true, `extra field ${Object.keys(extra).join(',')} must fail`)
      assert.match(r.content[0].text, /仅允许更新当前任务卡的 progress 字段/)
    }
    // Card A & Topic brief remain strictly untouched by rejected calls
    assert.equal(db.getTodo(cardA.id).progress, '改码完成，正在跑门禁')
    assert.equal(db.getTodo(cardA.id).title, '卡片 A')
    assert.equal(db.getTodo(cardA.id).phase, 'building')
    assert.deepEqual(db.getTopic(topic.id).brief, { goal: '原始目标', progress: '总管简报进展', next: '下一步' })

    // 4. Builder STILL cannot call update_topic_brief or update_todo (no privilege escalation)
    for (const chiefTool of ['update_topic_brief', 'update_todo']) {
      const r = await callOverBridge(workerASid, chiefTool, { topic_id: topic.id, todo_id: cardA.id, progress: '越权' })
      assert.equal(r.isError, true, `builder must still be denied ${chiefTool}`)
      assert.match(r.content[0].text, /无权调用总管写工具/)
    }

    // 5. Reviewers (live + cold), Chief (live + cold), Topic Executors (live + cold), Retired, Unbound, Ghost -> ALL DENIED
    const deniedCallers = [
      [reviewerASid, /审查会话处于只读模式/],
      ['sess-reviewer-cold-235', /审查会话处于只读模式/],
      [chiefSid, /仅限任务卡执行会话调用.*update_topic_brief/],
      ['chief-cold-235', /仅限任务卡执行会话调用.*update_topic_brief/],
      [execSidLive, /执行会话仅可写入本话题产物/],
      ['sess-exec-cold-235', /仅限已绑定的任务卡执行会话/],
      ['sess-retired-235', /已被替换或删除/],
      [unboundBuilderSid, /仅限已绑定的任务卡执行会话/],
      [unboundReviewerSid, /审查会话处于只读模式/],
      [customSid, /仅限已绑定的任务卡执行会话/],
      ['ghost-session-235', /仅限已绑定的任务卡执行会话/],
    ]
    for (const [sid, pattern] of deniedCallers) {
      const r = await callOverBridge(sid, 'update_todo_progress', { todo_id: cardA.id, progress: '越权写入' })
      assert.equal(r.isError, true, `caller ${sid} must be denied`)
      assert.match(r.content[0].text, pattern, `unexpected error for ${sid}: ${r.content[0].text}`)
    }
    // Missing / blank / whitespace-padded identity via direct execute
    for (const run of [undefined, {}, { identity: {} }, { identity: { sessionId: '' } }, { identity: { sessionId: '   ' } }, { identity: { sessionId: ` ${workerASid} ` } }]) {
      const r = await tools.get('update_todo_progress').execute({ progress: '无身份' }, run)
      assert.equal(r.ok, false)
      assert.match(r.error, /权限不足/)
    }
    assert.equal(db.getTodo(cardA.id).progress, '改码完成，正在跑门禁')
    assert.equal(db.getTodo(cardB.id).progress, '')

    // 6. Non-building phases rejected at BOTH MCP layer (before orchestrator call) AND orchestrator layer directly
    for (const phase of ['todo', 'queued', 'confirm', 'review', 'reviewing', 'merging', 'failed', 'done', 'closed']) {
      const c = db.createTodo({ projectId: project.id, topicId: topic.id, title: `阶段-${phase}`, kind: 'research' })
      const sid = `sess-phase-${phase}`
      db.updateTodo(c.id, { phase, sessionId: sid })
      const r = await callOverBridge(sid, 'update_todo_progress', { progress: '非执行阶段尝试写入' })
      assert.equal(r.isError, true, `phase=${phase} must reject progress write`)
      assert.match(r.content[0].text, /仅在 building 执行中允许更新进展/)
      assert.equal(db.getTodo(c.id).progress, '')
      assert.throws(() => engine.orchestrator.updateTodoProgress({ todoId: c.id, progress: '直接调用非执行阶段' }), /仅在 building 执行中允许更新进展/)
    }

    // 7. MCP layer must fail closed on inactive phase before reaching orchestrator.updateTodoProgress
    let orchCalled = 0
    const { registerNativeMcpTools } = await import('../src/core/mcp-tools.mjs')
    const stubTools = registerNativeMcpTools({
      db: { getTodoBySessionId: sid => (sid === 'sess-stub-done' ? { id: 'td-stub', phase: 'done', sessionId: sid, reviewSessionId: '' } : null) },
      updateTodoProgress() { orchCalled += 1; return { todoId: 'td-stub', progress: 'x' } },
    })
    const stubRes = await stubTools.get('update_todo_progress').execute({ progress: '迟到写入' }, { identity: { sessionId: 'sess-stub-done' } })
    assert.equal(stubRes.ok, false)
    assert.equal(orchCalled, 0, 'MCP guard rejects non-building card before invoking orchestrator')
  } finally {
    if (bridge) await bridge.close()
    if (runtime) runtime.close()
    if (engine) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#235 文本校验、先脱敏后截断（200 字上限）、轻量写库与零 timeline 噪声', async () => {
  // Pure normalization unit checks
  assert.equal(normalizeTodoProgress(null).ok, false)
  assert.equal(normalizeTodoProgress(123).ok, false)
  assert.equal(normalizeTodoProgress('').ok, false)
  assert.equal(normalizeTodoProgress('  \n\t\r  ').ok, false)

  // Newlines, control chars, and backtick fences neutralized
  const flat = normalizeTodoProgress('第一行\n\n```js\n第二行\u0007\t第三行\n```')
  assert.equal(flat.ok, true)
  assert.equal(flat.progress.includes('\n'), false)
  assert.equal(flat.progress.includes('```'), false)
  assert.equal(flat.progress, "第一行 '''js 第二行 第三行 '''")

  // Exact 200 chars -> not truncated; 201 chars -> truncated with ellipsis at 200
  const exact200 = '进'.repeat(200)
  const r200 = normalizeTodoProgress(exact200)
  assert.equal(r200.ok, true)
  assert.equal(r200.truncated, false)
  assert.equal(r200.progress.length, 200)
  const r201 = normalizeTodoProgress(`${exact200}尾`)
  assert.equal(r201.ok, true)
  assert.equal(r201.truncated, true)
  assert.equal(r201.originalChars, 201)
  assert.equal(r201.progress.length, 200)
  assert.ok(r201.progress.endsWith('…'))

  // Credential redaction happens BEFORE truncation (secret straddling char 195 must not leak prefix!)
  const fakeMcp = 'mcp_' + 'abcdef0123456789abcdef0123456789'
  const fakeMem = 'mct.' + 'td-00000000.abcdef0123456789'
  const fakeBearer = 'Bearer ' + 'tok_' + 'example_secret_value_xyz'
  const fakeSk = 'sk-' + 'exampleSecretKeyValue12345678'
  const fakeGh = 'ghp_' + 'ExampleGitHubToken123456'
  const fakeSct = 'SCT' + '999999ExampleKey'
  const fakeFeishu = 'https://open.feishu.cn/open-apis/bot/v2/hook/example-hook-id'
  for (const secret of [fakeMcp, fakeMem, fakeBearer, fakeSk, fakeGh, fakeSct, fakeFeishu]) {
    const res = normalizeTodoProgress(`检查配置 ${secret} 完成`)
    assert.equal(res.ok, true)
    assert.equal(res.redacted, true, `must redact ${secret.slice(0, 8)}`)
    assert.equal(res.progress.includes(secret), false, `must not keep raw ${secret.slice(0, 8)}`)
  }
  const straddle = normalizeTodoProgress(`${'甲'.repeat(192)} ${fakeSk}`)
  assert.equal(straddle.ok, true)
  assert.equal(straddle.redacted, true)
  assert.equal(straddle.progress.includes('exampleSecret'), false, 'secret crossing truncation boundary must be redacted first')

  // End-to-end lightweight write: does not touch timeline / spec / diffs / buildChat
  const root = makeTempRoot('ic-k235-light-')
  const events = []
  let now = 1797651000000
  const engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'),
    clock: () => now, startupRecovery: false, drainOnStartup: false, log: quiet,
    emitEvent: (type, data) => events.push({ type, data }),
  })
  try {
    const { db, tools } = engine
    const project = db.createProject({ name: 'light-235' })
    const card = db.createTodo({
      projectId: project.id, title: '轻量更新卡', kind: 'code', spec: 'keep spec',
      acceptance: ['keep acc'],
    })
    db.updateTodo(card.id, { phase: 'building', sessionId: 'sess-light-235' })
    const before = db.getTodo(card.id)
    const beforeTimelineLen = before.timeline.length

    const longInput = `阶段进度：${'测'.repeat(240)}`
    const r = await tools.get('update_todo_progress').execute(
      { progress: longInput },
      { identity: { sessionId: 'sess-light-235' } },
    )
    assert.equal(r.ok, true)
    assert.equal(r.data.truncated, true)
    assert.equal(r.data.maxChars, 200)
    assert.equal(r.data.progress.length, 200)
    assert.match(r.data.hint, /save_document/)

    const after = db.getTodo(card.id)
    assert.equal(after.timeline.length, beforeTimelineLen, 'progress update must not spam timeline')
    assert.equal(after.spec, 'keep spec')
    assert.deepEqual(after.acceptance, ['keep acc'])
    assert.equal(after.progressUpdatedAt, now)

    const progEvt = events.find(e => e.type === 'core.todo.progress' && e.data?.todoId === card.id)
    assert.ok(progEvt, 'emits core.todo.progress SSE event')
    assert.equal(progEvt.data.progress, r.data.progress)
    assert.equal(progEvt.data.progressUpdatedAt, now)
    assert.deepEqual(classifyWorkbenchEvent({ type: 'core.todo.progress' }), { kind: 'delta' })
  } finally {
    await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#235 持久化（重启恢复）、#188 增量快照同步与生命周期（fail/confirm/review 保留，done/closed/cancel/reopen/fresh/rework 清空）', async () => {
  const root = makeTempRoot('ic-k235-life-')
  const dataDir = join(root, 'data')
  const wsDir = join(root, 'ws')
  let now = 1797652000000
  let engine = createCoreEngine({
    dataDir, workspaceDir: wsDir, clock: () => now,
    startupRecovery: false, drainOnStartup: false, log: quiet,
  })
  let persistedCardId = ''
  try {
    const { db, orchestrator, tools } = engine
    const project = db.createProject({ name: 'life-235', mode: 'workspace', ownerAgentId: 'agent-builder' })
    const topic = db.createTopic({ title: '生命周期话题', projectId: project.id })

    // Card 1: test #188 delta sync + persistence across kernel restart
    const c1 = db.createTodo({ projectId: project.id, topicId: topic.id, title: '持久化测试卡', kind: 'research' })
    const cOther = db.createTodo({ projectId: project.id, topicId: topic.id, title: '无关对照卡', kind: 'research' })
    persistedCardId = c1.id
    db.updateTodo(c1.id, { phase: 'building', sessionId: 'sess-c1' })

    const baseSnap = orchestrator.getStateSnapshot({ activeTopicId: topic.id })
    const baseC1 = baseSnap.todos.find(t => t.id === c1.id)
    assert.equal(baseC1.progress, undefined)

    now += 1000
    const res = await tools.get('update_todo_progress').execute(
      { progress: '第一阶段完成，等待重启测试' },
      { identity: { sessionId: 'sess-c1' } },
    )
    assert.equal(res.ok, true)

    // #188 delta: only c1 travels, cOther does not; second delta is empty (assertQuiet)
    const req1 = buildDeltaRequest(baseSnap)
    const parsed1 = readStateDeltaRequest(req1)
    assert.ok(parsed1)
    const fullAfter = orchestrator.getStateSnapshot({ activeTopicId: topic.id })
    const delta1 = buildStateDelta(fullAfter, parsed1)
    assert.deepEqual(delta1.todos.map(t => t.id), [c1.id], 'delta sends only the card whose progress changed')
    assert.equal(delta1.todos[0].progress, '第一阶段完成，等待重启测试')
    assert.equal(delta1.todos[0].progressUpdatedAt, now)
    assert.notEqual(cardDigest(baseC1), cardDigest(delta1.todos[0]))

    const merged = mergeStateDelta(baseSnap, delta1)
    assert.ok(merged)
    const req2 = buildDeltaRequest(merged)
    const delta2 = buildStateDelta(fullAfter, readStateDeltaRequest(req2))
    assert.deepEqual(delta2.todos, [], 'steady-state follow-up delta stays empty (no clock churn)')
    assert.equal(delta2.todos.includes(cOther.id), false)

    // Card 2: confirm & review preserve; completeTodo -> done clears
    const c2 = db.createTodo({ projectId: project.id, topicId: topic.id, title: '完工清空卡', kind: 'research' })
    db.updateTodo(c2.id, { phase: 'building', sessionId: 'sess-c2' })
    await tools.get('update_todo_progress').execute({ progress: '调研完成 80%' }, { identity: { sessionId: 'sess-c2' } })
    db.updateTodo(c2.id, { phase: 'confirm', question: { title: '确认方案', askedAt: now } })
    assert.equal(db.getTodo(c2.id).progress, '调研完成 80%', 'confirm preserves progress')
    db.updateTodo(c2.id, { phase: 'review', deliverable: { delivered: true, text: '完整结论与依据超过二十字用于测试通过验收' } })
    assert.equal(db.getTodo(c2.id).progress, '调研完成 80%', 'review preserves progress')
    db.updateTodo(c2.id, { phase: 'reviewing' })
    assert.equal(db.getTodo(c2.id).progress, '调研完成 80%', 'reviewing preserves progress')
    db.updateTodo(c2.id, { phase: 'review' })
    await orchestrator.completeTodo({ todoId: c2.id, caller: 'chief' })
    assert.equal(db.getTodo(c2.id).phase, 'done')
    assert.equal(db.getTodo(c2.id).progress, '', 'done clears progress')
    assert.equal(db.getTodo(c2.id).progressUpdatedAt, 0, 'done clears progressUpdatedAt')

    // Card 3: failed preserves; closeTodo -> closed clears
    const c3 = db.createTodo({ projectId: project.id, topicId: topic.id, title: '失败保留与关闭清空卡', kind: 'research' })
    db.updateTodo(c3.id, { phase: 'building', sessionId: 'sess-c3' })
    await tools.get('update_todo_progress').execute({ progress: '正在跑门禁第 2 步' }, { identity: { sessionId: 'sess-c3' } })
    db.updateTodo(c3.id, { phase: 'failed', lastError: '测试失败' })
    assert.equal(db.getTodo(c3.id).progress, '正在跑门禁第 2 步', 'failed preserves last progress for diagnosis')
    await orchestrator.closeTodo({ todoId: c3.id, caller: 'user' })
    assert.equal(db.getTodo(c3.id).phase, 'closed')
    assert.equal(db.getTodo(c3.id).progress, '', 'closed clears progress')
    assert.equal(db.getTodo(c3.id).progressUpdatedAt, 0)

    // Card 4: cancelBuild clears; reopenTodo clears
    const c4 = db.createTodo({ projectId: project.id, topicId: topic.id, title: '取消清空卡', kind: 'research' })
    db.updateTodo(c4.id, { phase: 'building', sessionId: 'sess-c4' })
    await tools.get('update_todo_progress').execute({ progress: '构建中途' }, { identity: { sessionId: 'sess-c4' } })
    await orchestrator.cancelBuild({ todoId: c4.id, reason: '用户取消' })
    assert.equal(db.getTodo(c4.id).progress, '', 'cancelBuild clears progress')
    assert.equal(db.getTodo(c4.id).progressUpdatedAt, 0)

    // Card 5: requestChanges (rework from review) clears stale progress
    const c5 = db.createTodo({ projectId: project.id, topicId: topic.id, title: '返工清空卡', kind: 'research' })
    db.updateTodo(c5.id, { phase: 'building', sessionId: 'sess-c5' })
    await tools.get('update_todo_progress').execute({ progress: '第一轮已完工' }, { identity: { sessionId: 'sess-c5' } })
    db.updateTodo(c5.id, { phase: 'review' })
    assert.equal(db.getTodo(c5.id).progress, '第一轮已完工')
    await orchestrator.requestChanges({ todoId: c5.id, note: '补边界用例', caller: 'chief' })
    assert.equal(db.getTodo(c5.id).progress, '', 'requestChanges clears previous round progress')
    assert.equal(db.getTodo(c5.id).progressUpdatedAt, 0)

    // Dispose and reopen kernel with startupRecovery=true -> c1 moves building->failed and KEEPS persisted progress!
    await engine.dispose()
    engine = createCoreEngine({
      dataDir, workspaceDir: wsDir, clock: () => now + 60_000,
      startupRecovery: true, drainOnStartup: false, log: quiet,
    })
    await engine.startupRecovery
    const afterRestart = engine.db.getTodo(persistedCardId)
    assert.equal(afterRestart.phase, 'failed')
    assert.equal(afterRestart.progress, '第一阶段完成，等待重启测试', 'persisted progress survives kernel restart')
    assert.equal(afterRestart.progressUpdatedAt, now)
    const snapAfterRestart = engine.orchestrator.getStateSnapshot({ activeTopicId: topic.id })
    assert.equal(snapAfterRestart.todos.find(t => t.id === persistedCardId)?.progress, '第一阶段完成，等待重启测试')
  } finally {
    if (engine) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#235 总管可见面（list_todos / get_todo_detail / 在飞快照热更新 / 自动唤醒 / carry pack）与角色提示词对齐', async () => {
  const root = makeTempRoot('ic-k235-chief-')
  const runs = []
  let now = Date.UTC(2026, 11, 19, 6, 30, 0) // 2026-12-19 14:30 Asia/Shanghai
  let engine = null
  const runtime = createSessionRuntime({
    dataDir: join(root, 'data'),
    adapter: makeFakeAdapter({
      onPrompt: (sid, text) => new Promise(resolve => {
        runs.push({ sid, text, finish: reply => resolve(reply ?? '收到') })
      }),
    }),
    emitPluginEvent: (type, data) => { void engine?.handleRuntimeEvent({ type, data }) },
    log: quiet,
  })
  engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'),
    runtime, clock: () => now, startupRecovery: false, drainOnStartup: false, log: quiet,
  })
  try {
    const { db, orchestrator, tools } = engine
    const project = db.createProject({ name: 'chief-235', ownerAgentId: 'agent-builder' })
    const topic = db.createTopic({ title: '总管视角话题', projectId: project.id, autopilot: true })
    const card = db.createTodo({ projectId: project.id, topicId: topic.id, title: '长任务执行卡', kind: 'code' })
    db.updateTodo(card.id, { phase: 'building', sessionId: 'sess-worker-chief' })

    // Chief turn 1 (cold): no progress yet
    await orchestrator.sendTopicMessage({ topicId: topic.id, content: '开始跟进' })
    await waitFor(() => runs.length === 1, 'chief turn 1')
    assert.doesNotMatch(runs[0].text, /进展:/)
    runs[0].finish('明白')
    await waitFor(() => !db.getTopic(topic.id).running, 'turn 1 settled')

    // Worker updates progress
    const up = await tools.get('update_todo_progress').execute(
      { progress: '已完成数据库迁移与权限守卫，正在跑门禁' },
      { identity: { sessionId: 'sess-worker-chief' } },
    )
    assert.equal(up.ok, true)

    // list_todos & get_todo_detail return progress + progressUpdatedAt
    const chiefSid = db.getTopic(topic.id).sessionId
    const listed = await tools.get('list_todos').execute({ project_id: project.id }, { identity: { sessionId: chiefSid } })
    assert.equal(listed.ok, true)
    const row = listed.data.todos.find(t => t.id === card.id)
    assert.equal(row.progress, '已完成数据库迁移与权限守卫，正在跑门禁')
    assert.equal(row.progressUpdatedAt, now)

    const detail = await tools.get('get_todo_detail').execute({ todo_id: card.id }, { identity: { sessionId: chiefSid } })
    assert.equal(detail.ok, true)
    assert.equal(detail.data.todo.progress, '已完成数据库迁移与权限守卫，正在跑门禁')
    assert.equal(detail.data.todo.progressUpdatedAt, now)

    // Chief turn 2 (hot session): activeWorkSnapshot key changed -> receives updated progress automatically!
    await orchestrator.sendTopicMessage({ topicId: topic.id, content: '现在进度如何' })
    await waitFor(() => runs.length === 2, 'chief turn 2')
    assert.equal(runs[1].sid, runs[0].sid, 'same live Chief session')
    assert.match(runs[1].text, /\[当前在飞工作态快照/)
    assert.match(runs[1].text, /进展:已完成数据库迁移与权限守卫，正在跑门禁/)
    runs[1].finish('已看到进展')
    await waitFor(() => !db.getTopic(topic.id).running, 'turn 2 settled')

    // Active work snapshot purity: card without progress keeps identical format/key
    const emptySnap = formatActiveWorkSnapshot({ todos: [{ id: 'td-x', number: 1, phase: 'building', title: '无进展' }] })
    assert.equal(emptySnap.text.includes('进展:'), false)
    const withSnap = formatActiveWorkSnapshot({ todos: [{ id: 'td-x', number: 1, phase: 'building', title: '无进展', progress: '跑测试中' }] })
    assert.match(withSnap.text, /\| 进展:跑测试中/)
    assert.notEqual(emptySnap.key, withSnap.key)

    // formatTodoDigest / automated wake prompt includes progress + Asia/Shanghai 24-hour clock
    const cardRow = db.getTodo(card.id)
    const digest = formatTodoDigest(cardRow, project)
    assert.match(digest, /进展: 已完成数据库迁移与权限守卫，正在跑门禁（更新于 2026-12-19 14:30）/)
    const wake = buildAutomatedWakePrompt({ trigger: 'build_failed', todo: cardRow, project })
    assert.ok(wake.includes('进展: 已完成数据库迁移与权限守卫，正在跑门禁（更新于 2026-12-19 14:30）'))

    // buildChiefCarryPack & buildChiefInstructions fallback list surface progress
    const carry = buildChiefCarryPack({ topic, project, todos: db.listTopicCarryTodos(topic.id) })
    assert.match(carry, /进展: 已完成数据库迁移与权限守卫，正在跑门禁/)
    const chiefFallback = buildChiefInstructions({ project, activeTodos: [cardRow] })
    assert.match(chiefFallback, /progress=已完成数据库迁移与权限守卫，正在跑门禁/)
    assert.match(chiefFallback, /update_todo_progress/)

    // Role prompts alignment: worker & follow-up get update_todo_progress guidance; reviewer NEVER does!
    assert.match(WORKER_BRIEF_RULE, /update_todo_progress/)
    const workerPrompt = buildWorkerPrompt({ todo: cardRow, project })
    assert.ok(workerPrompt.includes('`update_todo_progress`'))
    const followUpPrompt = buildFollowUpPrompt({ todo: cardRow, project, note: '补测试' })
    assert.ok(followUpPrompt.includes('`update_todo_progress`'))
    const reviewPrompt = buildReviewPrompt({ todo: cardRow, project, headSha: 'abc1234' })
    assert.equal(reviewPrompt.includes('update_todo_progress'), false, 'reviewer prompt must never instruct update_todo_progress')
  } finally {
    while (runs.length) runs.shift().finish('done')
    await engine.dispose()
    runtime.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#235 前端辅助函数（formatCardProgressSummary 10 字摘要）与 UI/CSS 守卫', () => {
  // #235 Kanban card outside summary: <= 10 Unicode chars, verbatim within limit, truncated with … above limit
  assert.equal(CARD_PROGRESS_SUMMARY_MAX_CHARS, 10)
  assert.equal(formatCardProgressSummary(''), '')
  assert.equal(formatCardProgressSummary('   \n\t  '), '')
  assert.equal(formatCardProgressSummary(null), '')
  assert.equal(formatCardProgressSummary(undefined), '')
  assert.equal(formatCardProgressSummary('跑完单测通过'), '跑完单测通过')
  assert.equal(formatCardProgressSummary('  第一段\n\t第二段  '), '第一段 第二段')
  // Exact 10 Chinese chars -> untouched (no ellipsis)
  assert.equal(formatCardProgressSummary('已完成后端与权限守卫'), '已完成后端与权限守卫')
  assert.equal(Array.from(formatCardProgressSummary('已完成后端与权限守卫')).length, 10)
  // > 10 Chinese chars -> 9 chars + … (10 chars total)
  const zhLong = formatCardProgressSummary('已完成后端与权限守卫，正在补前端实时展示')
  assert.equal(zhLong, '已完成后端与权限守…')
  assert.equal(Array.from(zhLong).length, 10)
  assert.ok(zhLong.endsWith('…'))
  // English & trailing space trimming before ellipsis
  assert.equal(formatCardProgressSummary('Running full test suite now'), 'Running f…')
  assert.equal(Array.from(formatCardProgressSummary('Running full test suite now')).length, 10)
  assert.equal(formatCardProgressSummary('Phase 1: running tests'), 'Phase 1:…')
  assert.ok(Array.from(formatCardProgressSummary('Phase 1: running tests')).length <= 10)
  // Surrogate-pair emoji + Chinese: code-point safe (never splits surrogate pairs)
  const emojiSummary = formatCardProgressSummary('🚀🎉 正在跑全量门禁和渲染验证')
  assert.equal(emojiSummary, '🚀🎉 正在跑全量门…')
  assert.equal(Array.from(emojiSummary).length, 10)
  assert.equal(emojiSummary.includes('\uFFFD'), false)

  // todoCardStub carries progress & progressUpdatedAt only when present
  const plain = todoCardStub({ id: 'td-1', projectId: 'p-1', number: 1, title: 'a', phase: 'building' })
  assert.equal('progress' in plain, false)
  assert.equal('progressUpdatedAt' in plain, false)
  const active = todoCardStub({ id: 'td-2', projectId: 'p-1', number: 2, title: 'b', phase: 'building', progress: '跑单测中', progressUpdatedAt: 1797652000000 })
  assert.equal(active.progress, '跑单测中')
  assert.equal(active.progressUpdatedAt, 1797652000000)

  // Kanban card renders <=10-char summary via formatCardProgressSummary; detail drawer renders full text
  const kanbanSrc = readFileSync(new URL('../frontend/src/components/KanbanBoard.jsx', import.meta.url), 'utf8')
  assert.match(kanbanSrc, /const progressSummary = progressText \? formatCardProgressSummary\(progressText\) : ''/)
  assert.match(kanbanSrc, /data-testid=\{`todo-card-progress-text-\$\{card\.id\}`\}>\{progressSummary\}/)
  const drawerSrc = readFileSync(new URL('../frontend/src/components/TodoDetailDrawer.jsx', import.meta.url), 'utf8')
  assert.equal(drawerSrc.includes('formatCardProgressSummary'), false, 'detail drawer must show full progress, not truncated summary')
  assert.match(drawerSrc, /const progressText = \['done', 'closed'\]\.includes\(todo\?\.phase\) \? '' : String\(todo\?\.progress \|\| ''\)\.trim\(\)/)
  assert.match(drawerSrc, /data-testid="todo-progress-text">\{kernelText\(progressText\)\}/)

  // CSS Card 235 block strictly token-driven (zero raw hex/rgb/hsl color literals) and single-line on Kanban card
  const css = readFileSync(new URL('../frontend/src/styles/app.css', import.meta.url), 'utf8')
  const start = css.indexOf('/* Card 235')
  assert.ok(start > 0, 'app.css contains Card 235 styles')
  const end = css.indexOf('.ic-todo-card[draggable="true"]', start)
  assert.ok(end > start)
  const block = css.slice(start, end)
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'no raw hex colors in Card 235 CSS')
  assert.doesNotMatch(block, /\b(?:rgb|rgba|hsl|hsla)\s*\(/i, 'no raw rgb/hsl colors in Card 235 CSS')
  assert.equal(block.includes('-webkit-line-clamp'), false, 'Kanban card progress must be single-line, not multi-line clamp')
  assert.match(block, /\.ic-todo-card-progress-text\s*\{[^}]*white-space:\s*nowrap;/)
})
