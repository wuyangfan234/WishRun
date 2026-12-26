// @tier integration @area todos merge
// #192 新增总管删卡 MCP 工具 delete_todo（复用 deleteTodoSafely 安全链路）：
//   1. 工具注册（53）、schema、description、ACP 审查官只读护栏拒绝与参数校验
//   2. 权限 fail-closed（真 MCP 桥 + 直接调用）：worker / 审查官 / 话题执行者 / 已退役 / 未绑卡非总管 / 未知 / 缺身份全拒，总管放行
//   3. done 卡级联清理（关联表、文档/已审记忆/用量/完工流水 detach、孤立/共享附件）、外部工作树跳过与路径不泄露
//   4. 运行中/排队卡停止 + 内核工作树与分支安全清理（已合入删分支、未合入留分支）+ 并发队列解锁 + 下游 dependsOn 清理与自动解锁
//   5. 既有保护保持不变：合入中拒绝（真实 inFlightMerges + MCP 桩双验证）、引擎未确认停止保留卡与工作树
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, gitExec, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { evaluatePermissionPolicy, REVIEWER_KERNEL_MCP_READ_TOOLS } from '../src/harness/acp/adapter.mjs'
import { isWorktreeRegistered } from './helpers/git-worktree.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

const TODO_TABLES = {
  memories: 'source_todo_id',
  todo_watches: 'todo_id',
  todo_queue: 'todo_id',
  documents: 'todo_id',
  schedules: 'todo_id',
  usage_records: 'todo_id',
  wake_log: 'todo_id',
  memory_tokens: 'todo_id',
  work_journal: 'todo_id',
  work_journal_pending: 'todo_id',
  artifacts: 'todo_id',
  artifact_versions: 'todo_id',
  external_waits: 'todo_id',
}

function countRows(db, todoId) {
  const out = { todos: Number(db.db.prepare('SELECT COUNT(*) AS n FROM todos WHERE id = ?').get(todoId).n) }
  for (const [table, col] of Object.entries(TODO_TABLES)) {
    out[table] = Number(db.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`).get(todoId).n)
  }
  return out
}

function zeroRows() {
  return Object.fromEntries(['todos', ...Object.keys(TODO_TABLES)].map(t => [t, 0]))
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

async function initRepo(dir) {
  mkdirSync(dir, { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: dir })
  await gitExec(['config', 'user.email', 'ci@infinite-code.local'], { cwd: dir })
  await gitExec(['config', 'user.name', 'Infinite CI'], { cwd: dir })
  writeFileSync(join(dir, 'index.mjs'), 'export const value = 1\n')
  await gitExec(['add', '-A'], { cwd: dir })
  await gitExec(['commit', '-m', 'initial'], { cwd: dir })
  return dir
}

function seedAttachment(db, dataDir, id, { reuseCount = 0 } = {}) {
  const relPath = `2026-12/${id}.png`
  const abs = join(dataDir, 'attachments', relPath)
  mkdirSync(join(dataDir, 'attachments', '2026-12'), { recursive: true })
  writeFileSync(abs, `png-${id}`)
  db.createAttachment({
    id,
    mime: 'image/png',
    size: 8,
    sha256: createHash('sha256').update(id).digest('hex'),
    relPath,
    createdAt: Date.now() - 2 * 3600e3,
  })
  if (reuseCount) db.db.prepare('UPDATE attachments SET reuse_count = ? WHERE id = ?').run(reuseCount, id)
  return abs
}

function seedTodoRows(db, { projectId, todoId, topicId }) {
  db.setTodoWatch({ todoId, topicId })
  const sched = db.saveSchedule({ projectId, todoId, frequency: 'daily', enabled: true, nextRunAt: Date.now() + 864e5 })
  db.appendScheduleRun({ scheduleId: sched.id, target: 'card', targetId: todoId, at: Date.now(), kind: 'trigger', result: 'started' })
  db.saveDocument({ projectId, todoId, title: 'card doc', content: 'report' })
  db.recordUsage({ projectId, todoId, sessionId: 's-k192', inputTokens: 12, outputTokens: 6 })
  db.appendWakeLog({ topicId, todoId, trigger: 'merged', summary: 'done' })
  db.appendWorkJournal({ projectId, todoId, topicId, eventKind: 'merged', finalStatus: 'done', title: 'card done', summary: 'merged' })
  db.db.prepare('INSERT INTO work_journal_pending (idempotency_key, todo_id, entry_json) VALUES (?, ?, ?)')
    .run(`${todoId}:completed:1`, todoId, JSON.stringify({ projectId, topicId, eventKind: 'completed', finalStatus: 'done' }))
  db.issueMemoryToken({ projectId, todoId })
  db.saveMemory({ scope: 'project', scopeId: projectId, title: 'pending', content: 'waits for review', status: 'pending', sourceTodoId: todoId })
  return db.saveMemory({ scope: 'project', scopeId: projectId, title: 'approved', content: 'project knowledge', status: 'approved', sourceTodoId: todoId })
}

function createHangingAdapter(id, { hang = false, refuseCancel = false } = {}) {
  const listeners = new Set()
  const pending = new Map()
  return {
    id,
    models: [{ id: `${id}-default`, harness: `${id}-acp` }],
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId) {
      if (!hang) {
        for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: 'ok' })
        return { stopReason: 'end_turn' }
      }
      await new Promise(resolve => pending.set(sessionId, resolve))
      return { stopReason: 'cancelled' }
    },
    async cancel(sessionId) {
      if (refuseCancel) throw new Error('adapter refused cancel')
      const fn = pending.get(sessionId)
      pending.delete(sessionId)
      if (fn) fn()
    },
    releaseAll() {
      for (const [sid, fn] of pending) {
        pending.delete(sid)
        fn()
      }
    },
    pendingCount: () => pending.size,
  }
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

test('#192 delete_todo 工具注册（53）、schema/description、ACP 审查官拒绝与参数校验', async () => {
  const root = makeTempRoot('ic-k192-reg-')
  let engine = null
  let bridge = null
  try {
    engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), adapters: new Map(), log: quiet })
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53)
    assert.ok(NATIVE_MCP_TOOL_NAMES.includes('delete_todo'))
    assert.equal(engine.tools.size, 53)
    assert.deepEqual([...engine.tools.keys()], [...NATIVE_MCP_TOOL_NAMES])

    const tool = engine.tools.get('delete_todo')
    assert.ok(tool)
    assert.equal(tool.readOnly, false)
    assert.deepEqual(tool.inputSchema.required, ['todo_id'])
    assert.equal(tool.inputSchema.properties.todo_id?.type, 'string')
    assert.equal(tool.inputSchema.properties.reason?.type, 'string')
    assert.match(tool.description, /仅总管/)
    assert.match(tool.description, /停止.*cancel_build|无需先调 cancel_build/)
    assert.match(tool.description, /worktreesRoot/)
    assert.match(tool.description, /分支仅在已合入时删除/)
    assert.match(tool.description, /级联清理/)

    // Never allowlisted as a read-only tool for reviewers
    assert.equal(REVIEWER_KERNEL_MCP_READ_TOOLS.includes('delete_todo'), false)
    assert.equal(
      evaluatePermissionPolicy({
        sessionRole: 'reviewer', policy: 'allow',
        toolCall: { kind: 'other', title: 'mcp__infinite-code__delete_todo' },
      }).effectivePolicy,
      'reject',
    )
    assert.equal(
      evaluatePermissionPolicy({
        sessionRole: 'reviewer', policy: 'allow', engine: 'antigravity',
        toolCall: {
          name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool delete_todo',
          rawInput: { Arguments: { todo_id: 'td-00000000' }, ServerName: 'infinite-code_0123abcd', ToolName: 'delete_todo' },
        },
      }).effectivePolicy,
      'reject',
    )

    // Real MCP bridge exposes delete_todo without readOnlyHint
    const topic = engine.db.createTopic({ title: 'k192 chief' })
    engine.db.updateTopic(topic.id, { sessionId: 'chief-k192-reg' })
    bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
    await bridge.listen(0)
    const url = bridge.urlFor(bridge.issueToken({ sessionId: 'chief-k192-reg' }))
    const listed = (await mcpPost(url, 'tools/list', {}, 1)).result.tools
    assert.equal(listed.length, 53)
    const meta = listed.find(t => t.name === 'delete_todo')
    assert.ok(meta)
    assert.equal(meta.annotations?.readOnlyHint, undefined)

    // Input validation and missing card error
    const call = args => tool.execute(args, { identity: { sessionId: 'chief-k192-reg' } })
    assert.equal((await call({})).ok, false)
    assert.match((await call({})).error, /非空 todo_id/)
    assert.equal((await call({ todo_id: '   ' })).ok, false)
    assert.equal((await call({ todo_id: 123 })).ok, false)
    const badReason = await call({ todo_id: 'td-missing', reason: 42 })
    assert.equal(badReason.ok, false)
    assert.match(badReason.error, /reason/)
    const missing = await call({ todo_id: 'td-does-not-exist' })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /Todo not found: td-does-not-exist/)
  } finally {
    if (bridge) await bridge.close()
    if (engine) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#192 delete_todo 权限 fail-closed（真 MCP 桥）：worker/审查官/执行者/已退役/未绑卡/未知/无身份均拒绝，总管允许', async () => {
  const root = makeTempRoot('ic-k192-acl-')
  let runtime = null
  let engine = null
  let bridge = null
  try {
    runtime = createSessionRuntime({
      dataDir: join(root, 'data'),
      adapter: { createSession() {}, onUpdate() { return () => {} }, async prompt() {} },
      log: quiet,
    })
    engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, log: quiet })
    const { db, tools } = engine
    const project = db.createProject({ name: 'acl-proj', ownerAgentId: 'agent-builder', reviewerAgentId: 'agent-reviewer' })
    const topic = db.createTopic({ title: '主话题', projectId: project.id })
    const chiefSid = runtime.createSession({ role: 'chief' }).id
    db.updateTopic(topic.id, { sessionId: chiefSid })

    const target = db.createTodo({ projectId: project.id, topicId: topic.id, title: '受保护任务卡', kind: 'research' })
    const workerCard = db.createTodo({ projectId: project.id, topicId: topic.id, title: '执行卡', kind: 'code' })
    db.updateTodo(workerCard.id, { sessionId: 'sess-worker-192', reviewSessionId: 'sess-reviewer-192' })

    // Executor session (active in runtime) + executor session only in DB (simulating post-restart cold runtime)
    const execTopic = db.createTopic({ title: '执行话题', projectId: '' })
    const execSidLive = runtime.createSession({ role: 'executor', agentId: 'agent-builder', projectId: '' }).id
    db.startExecutorTurn(execTopic.id, 'agent-builder', execSidLive)
    const execTopicCold = db.createTopic({ title: '冷执行话题', projectId: '' })
    db.startExecutorTurn(execTopicCold.id, 'agent-builder', 'sess-exec-cold-192')

    // Unbound non-chief runtime sessions
    const unboundBuilderSid = runtime.createSession({ role: 'builder', agentId: 'agent-builder', projectId: project.id }).id
    const unboundReviewerSid = runtime.createSession({ role: 'reviewer', agentId: 'agent-reviewer', projectId: project.id }).id
    const customSid = runtime.createSession({ role: 'custom', agentId: 'agent-builder', projectId: project.id }).id

    // Retired card session (a card deleted earlier retires its sessionId)
    const doomedCard = db.createTodo({ projectId: project.id, topicId: topic.id, title: '旧卡', kind: 'research' })
    db.updateTodo(doomedCard.id, { sessionId: 'sess-retired-192' })
    await engine.orchestrator.deleteTodoSafely({ todoId: doomedCard.id })
    assert.equal(engine.orchestrator.isRetiredCardSession('sess-retired-192'), true)

    bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log: quiet })
    await bridge.listen(0)

    const callOverBridge = async (sessionId, args) => {
      const url = bridge.urlFor(bridge.issueToken({ sessionId }))
      return (await mcpPost(url, 'tools/call', { name: 'delete_todo', arguments: args }, 1)).result
    }

    // Worker & reviewer card sessions: rejected by shared chief-only ACL guard
    for (const sid of ['sess-worker-192', 'sess-reviewer-192']) {
      const r = await callOverBridge(sid, { todo_id: target.id })
      assert.equal(r.isError, true, `card session ${sid} must be denied`)
      assert.match(r.content[0].text, /无权调用总管写工具 delete_todo/)
    }
    // Retired card session
    {
      const r = await callOverBridge('sess-retired-192', { todo_id: target.id })
      assert.equal(r.isError, true)
      assert.match(r.content[0].text, /权限不足/)
    }
    // Live & cold executor sessions, unbound builder/reviewer/custom, unknown ghost session
    for (const sid of [execSidLive, 'sess-exec-cold-192', unboundBuilderSid, unboundReviewerSid, customSid, 'ghost-sid-192']) {
      const r = await callOverBridge(sid, { todo_id: target.id })
      assert.equal(r.isError, true, `${sid} must be denied`)
      assert.match(r.content[0].text, /权限不足|执行会话仅可写入本话题产物/)
    }
    // Missing / blank / padded identity via direct execute
    for (const run of [undefined, {}, { identity: {} }, { identity: { sessionId: '' } }, { identity: { sessionId: '   ' } }, { identity: { sessionId: ` ${chiefSid} ` } }]) {
      const r = await tools.get('delete_todo').execute({ todo_id: target.id }, run)
      assert.equal(r.ok, false, `unidentified run ${JSON.stringify(run)} must fail closed`)
      assert.match(r.error, /权限不足：仅总管会话可调用 delete_todo/)
    }

    // Target card must remain untouched after every denied call
    assert.ok(db.getTodo(target.id), 'target card survives all unauthorized calls')

    // Chief session over real MCP bridge succeeds
    const allowed = await callOverBridge(chiefSid, { todo_id: target.id, reason: '权限核验后清理' })
    assert.equal(allowed.isError, false, allowed.content[0].text)
    const body = JSON.parse(allowed.content[0].text)
    assert.equal(body.deleted, true)
    assert.equal(body.id, target.id)
    assert.equal(body.todoId, target.id)
    assert.equal(body.number, target.number)
    assert.equal(body.title, '受保护任务卡')
    assert.equal(body.reason, '权限核验后清理')
    assert.equal(db.getTodo(target.id), undefined)

    // Cold chief session (bound only in topics.session_id, not in runtime) also succeeds
    const topicCold = db.createTopic({ title: '冷总管话题', projectId: project.id })
    db.updateTopic(topicCold.id, { sessionId: 'chief-cold-192' })
    const cardCold = db.createTodo({ projectId: project.id, topicId: topicCold.id, title: '冷总管删除测试', kind: 'research' })
    const coldRes = await callOverBridge('chief-cold-192', { todo_id: cardCold.id })
    assert.equal(coldRes.isError, false, coldRes.content[0].text)
    assert.equal(db.getTodo(cardCold.id), undefined)

    // Runtime-only chief session (role=chief) also succeeds
    const runtimeChiefSid = runtime.createSession({ role: 'chief' }).id
    const cardRtChief = db.createTodo({ projectId: project.id, topicId: topic.id, title: '运行时总管删除测试', kind: 'research' })
    const rtRes = await callOverBridge(runtimeChiefSid, { todo_id: cardRtChief.id })
    assert.equal(rtRes.isError, false, rtRes.content[0].text)
    assert.equal(db.getTodo(cardRtChief.id), undefined)
  } finally {
    if (bridge) await bridge.close()
    if (runtime) runtime.close()
    if (engine) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#192 delete_todo done 卡级联清理、文档/记忆/用量 detach、外部工作树跳过与路径不泄露', async () => {
  const root = realpathSync.native(makeTempRoot('ic-k192-cascade-'))
  const dataDir = join(root, 'data')
  const repoDir = await initRepo(join(root, 'repo'))
  let engine = null
  let bridge = null
  try {
    engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), adapters: new Map(), log: quiet })
    const { db, tools } = engine
    const { project } = await engine.dispatchRpc('add-project', { name: 'cascade', repoPath: repoDir, defaultBranch: 'main' })
    const topic = db.createTopic({ title: 'chief', projectId: project.id })
    db.updateTopic(topic.id, { sessionId: 'chief-cascade-192' })

    const attOwned = 'att-1920000000a1'
    const attShared = 'att-1920000000b2'
    const attReused = 'att-1920000000c3'
    const attDoc = 'att-1920000000d4'
    const ownedFile = seedAttachment(db, dataDir, attOwned)
    const sharedFile = seedAttachment(db, dataDir, attShared)
    const reusedFile = seedAttachment(db, dataDir, attReused, { reuseCount: 1 })
    const docFile = seedAttachment(db, dataDir, attDoc)

    // External worktree outside worktreesRoot (must be skipped untouched, and its path must not leak in MCP response)
    const foreignWt = join(root, 'external-tool', 'wt-card-192')
    await gitExec(['worktree', 'add', '-b', 'ext/card-192', foreignWt, 'main'], { cwd: repoDir })
    writeFileSync(join(foreignWt, 'wip.txt'), 'keep me\n')

    const { todo: card } = await engine.orchestrator.createTodo({
      projectId: project.id,
      topicId: topic.id,
      title: '已完成待清理卡',
      spec: `refs ![a](/api/attachments/${attOwned}) ![b](/api/attachments/${attShared}) ![c](/api/attachments/${attReused})`,
    })
    const { todo: other } = await engine.orchestrator.createTodo({
      projectId: project.id,
      title: '无关保留卡',
      spec: `keeps ![b](/api/attachments/${attShared})`,
    })
    db.updateTodo(card.id, { phase: 'done', worktreePath: foreignWt, branchName: 'ext/card-192' })
    const approvedMem = seedTodoRows(db, { projectId: project.id, todoId: card.id, topicId: topic.id })
    seedTodoRows(db, { projectId: project.id, todoId: other.id, topicId: topic.id })
    const reportDoc = db.saveDocument({
      projectId: project.id,
      todoId: card.id,
      title: '交付报告',
      kind: 'report',
      content: `img ![d](/api/attachments/${attDoc})`,
    })
    const otherBefore = countRows(db, other.id)

    bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log: quiet })
    await bridge.listen(0)
    const url = bridge.urlFor(bridge.issueToken({ sessionId: 'chief-cascade-192' }))
    const callRes = (await mcpPost(url, 'tools/call', {
      name: 'delete_todo',
      arguments: { todo_id: card.id, reason: '清理已完成归档卡' },
    }, 1)).result
    assert.equal(callRes.isError, false, callRes.content[0].text)
    const rawText = callRes.content[0].text
    assert.ok(!rawText.includes(foreignWt), 'MCP response must not leak local host worktree path')
    assert.ok(!rawText.includes(root), 'MCP response must not leak temp/host root path')

    const body = JSON.parse(rawText)
    assert.equal(body.deleted, true)
    assert.equal(body.id, card.id)
    assert.equal(body.todoId, card.id)
    assert.equal(body.number, card.number)
    assert.equal(body.title, '已完成待清理卡')
    assert.equal(body.reason, '清理已完成归档卡')
    assert.deepEqual(body.stopped, [])
    assert.deepEqual(body.worktrees, {
      removed: [],
      skipped: [{ todoId: card.id, reason: 'outside-allowed-root' }],
      keptBranches: ['ext/card-192'],
      failed: [],
    })
    assert.equal(body.cascade.memories, 1)
    assert.equal(body.cascade.todo_watches, 1)
    assert.equal(body.cascade.schedules, 1)
    assert.equal(body.cascade.schedule_runs, 1)
    assert.equal(body.cascade.wake_log, 1)
    assert.equal(body.cascade.memory_tokens, 1)
    assert.equal(body.cascade.documents, 0)
    assert.equal(body.cascade.attachments, 1)
    assert.equal(body.detached.memories, 1)
    assert.equal(body.detached.documents, 2)
    assert.equal(body.detached.usage_records, 1)
    assert.equal(body.detached.work_journal, 1)
    assert.equal(body.detached.work_journal_pending, 1)
    assert.deepEqual(body.attachments.removed, [{ id: attOwned, fileDeleted: true }])
    assert.deepEqual(
      body.attachments.kept.map(k => `${k.id}:${k.reason}`).sort(),
      [`${attShared}:still-referenced`, `${attReused}:reused`].sort(),
    )

    // DB & filesystem verification
    assert.deepEqual(countRows(db, card.id), zeroRows())
    assert.deepEqual(db.countTodoReferences(card.id), zeroRows())
    assert.equal(db.getMemory(approvedMem.id).sourceTodoId, '')
    assert.equal(db.getDocument(reportDoc.id).todoId, '')
    assert.equal(db.getAttachment(attOwned), null)
    assert.equal(existsSync(ownedFile), false)
    assert.ok(db.getAttachment(attShared) && existsSync(sharedFile))
    assert.ok(db.getAttachment(attReused) && existsSync(reusedFile))
    assert.ok(db.getAttachment(attDoc) && existsSync(docFile))
    assert.ok(existsSync(join(foreignWt, 'wip.txt')), 'external worktree untouched')
    assert.equal(await isWorktreeRegistered(repoDir, foreignWt), true)
    assert.ok((await gitExec(['branch', '--list', 'ext/card-192'], { cwd: repoDir })).stdout.includes('ext/card-192'))
    assert.deepEqual(countRows(db, other.id), otherBefore)

    // Adhoc card deletion retains its workspace directory without leaking absolute path in MCP response
    const adhocProj = db.getAdhocProject()
    const adhocCard = db.createTodo({ projectId: adhocProj.id, topicId: topic.id, title: '临时卡', kind: 'content', agentId: 'agent-builder' })
    const adhocDir = adhocCard.deliverable.workspaceDir
    assert.ok(adhocDir && existsSync(adhocDir))
    const adhocRes = (await mcpPost(url, 'tools/call', { name: 'delete_todo', arguments: { todo_id: adhocCard.id } }, 2)).result
    assert.equal(adhocRes.isError, false, adhocRes.content[0].text)
    assert.ok(!adhocRes.content[0].text.includes(adhocDir), 'adhoc delete MCP response must not leak workspaceDir path')
    const adhocBody = JSON.parse(adhocRes.content[0].text)
    assert.equal(adhocBody.deleted, true)
    assert.equal(adhocBody.workspaceRetained, true)
    assert.ok(existsSync(adhocDir), 'adhoc workspace directory stays on disk')
  } finally {
    if (bridge) await bridge.close()
    if (engine) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#192 delete_todo 停止运行中/排队卡、内核工作树与分支规则、并发队列解锁、依赖清理与自动解锁', async () => {
  const root = realpathSync.native(makeTempRoot('ic-k192-live-'))
  const dataDir = join(root, 'data')
  const repoDir = await initRepo(join(root, 'repo'))
  const codex = createHangingAdapter('codex', { hang: true })
  const adapters = new Map([
    ['hermes', createHangingAdapter('hermes')],
    ['codex', codex],
    ['claude', createHangingAdapter('claude')],
  ])
  let runtime = null
  let engine = null
  let bridge = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      mcpServerName: 'infinite-code',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    const deletedEvents = []
    engine = createCoreEngine({
      dataDir,
      workspaceDir: join(root, 'ws'),
      runtime,
      adapters,
      defaultHarness: 'hermes-acp',
      emitEvent: (type, data) => { if (type === 'core.todo.deleted') deletedEvents.push(data) },
      log: quiet,
    })
    const { db, tools, orchestrator } = engine
    db.updateSettings({ maxConcurrentBuilds: 1 })
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'live-proj', repoPath: repoDir, defaultBranch: 'main', testCommand: '', ownerAgentId: 'agent-builder',
    })
    const topic = db.createTopic({ title: 'live chief', projectId: project.id })
    db.updateTopic(topic.id, { sessionId: 'chief-live-192' })

    bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log: quiet })
    await bridge.listen(0)
    const chiefUrl = bridge.urlFor(bridge.issueToken({ sessionId: 'chief-live-192' }))
    const callDelete = async (args, id = 1) => (await mcpPost(chiefUrl, 'tools/call', { name: 'delete_todo', arguments: args }, id)).result

    // --- Part A: running card with unmerged commit -> stopped, worktree removed, unmerged branch kept, queued sibling unlocked ---
    const { todo: runningCard } = await orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '运行中占槽卡', kind: 'code', spec: 'work',
    })
    const { todo: siblingQueued } = await orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '并发排队后续卡', kind: 'research', spec: 'wait slot',
    })
    await orchestrator.startBuild({ todoId: runningCard.id })
    const liveA = await waitFor(() => {
      const t = db.getTodo(runningCard.id)
      return t?.phase === 'building' && t.sessionId && runtime.isRunning(t.sessionId) && t.worktreePath && existsSync(t.worktreePath) ? t : null
    })
    // Make an unmerged commit inside the kernel worktree so git branch -d must keep the branch
    writeFileSync(join(liveA.worktreePath, 'unmerged.mjs'), 'export const wip = true\n')
    await gitExec(['add', '-A'], { cwd: liveA.worktreePath })
    await gitExec(['commit', '-m', 'wip unmerged'], { cwd: liveA.worktreePath })

    const qRes = await orchestrator.startBuild({ todoId: siblingQueued.id })
    assert.equal(qRes.queued, true)
    assert.equal(db.getTodo(siblingQueued.id).phase, 'queued')

    const delA = await callDelete({ todo_id: runningCard.id, reason: '需求取消' }, 1)
    assert.equal(delA.isError, false, delA.content[0].text)
    assert.ok(!delA.content[0].text.includes(liveA.worktreePath), 'must not leak kernel worktree absolute path')
    const bodyA = JSON.parse(delA.content[0].text)
    assert.equal(bodyA.deleted, true)
    assert.equal(bodyA.stopped.length, 1)
    assert.equal(bodyA.stopped[0].ok, true)
    assert.equal(bodyA.stopped[0].fromPhase, 'building')
    assert.equal(bodyA.worktrees.removed.length, 1)
    assert.equal(bodyA.worktrees.removed[0].branch, liveA.branchName)
    assert.equal(bodyA.worktrees.removed[0].branchDeleted, false)
    assert.deepEqual(bodyA.worktrees.keptBranches, [liveA.branchName])
    assert.equal(existsSync(liveA.worktreePath), false, 'kernel worktree removed')
    assert.equal(await isWorktreeRegistered(repoDir, liveA.worktreePath), false)
    assert.ok((await gitExec(['branch', '--list', liveA.branchName], { cwd: repoDir })).stdout.includes(liveA.branchName), 'unmerged branch kept')
    assert.equal(runtime.isRunning(liveA.sessionId), false)
    assert.equal(orchestrator.isRetiredCardSession(liveA.sessionId), true, 'deleted card session retired')
    assert.ok(deletedEvents.some(e => e.todoId === runningCard.id && e.stopped === 1), 'core.todo.deleted emitted')

    // Sibling card was automatically drained out of todo_queue and started
    await waitFor(() => db.getTodo(siblingQueued.id)?.phase === 'building')
    // Clean up siblingQueued via delete_todo as well
    const delSibling = await callDelete({ todo_id: siblingQueued.id }, 2)
    assert.equal(delSibling.isError, false, delSibling.content[0].text)
    assert.equal(db.getTodo(siblingQueued.id), undefined)

    // --- Part B: running card with merged branch -> worktree AND branch both removed ---
    const { todo: mergedBranchCard } = await orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '已合入分支卡', kind: 'code', spec: 'no new commits',
    })
    await orchestrator.startBuild({ todoId: mergedBranchCard.id })
    const liveB = await waitFor(() => {
      const t = db.getTodo(mergedBranchCard.id)
      return t?.phase === 'building' && t.worktreePath && existsSync(t.worktreePath) ? t : null
    })
    const delB = await callDelete({ todo_id: mergedBranchCard.id }, 3)
    assert.equal(delB.isError, false, delB.content[0].text)
    const bodyB = JSON.parse(delB.content[0].text)
    assert.equal(bodyB.worktrees.removed.length, 1)
    assert.equal(bodyB.worktrees.removed[0].branchDeleted, true)
    assert.deepEqual(bodyB.worktrees.keptBranches, [])
    assert.equal(existsSync(liveB.worktreePath), false)
    assert.equal((await gitExec(['branch', '--list', liveB.branchName], { cwd: repoDir })).stdout.trim(), '', 'merged branch deleted')

    // --- Part C: deleting a queued card + deleting a dependency card unlocks downstream queued card and clears dependsOn ---
    db.updateSettings({ maxConcurrentBuilds: 2 })
    const { todo: upstream } = await orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '前置依赖卡 P', kind: 'research', spec: 'upstream',
    })
    const { todo: downstreamQueued } = await orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '下游排队卡 Q', kind: 'research', spec: 'wait P', dependsOn: [upstream.id],
    })
    const { todo: downstreamIdle } = await orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '下游待开始卡 R', kind: 'research', spec: 'depends on P', dependsOn: [upstream.id],
    })
    const { todo: queuedVictim } = await orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '待删排队卡 S', kind: 'research', spec: 'wait P then delete', dependsOn: [upstream.id],
    })

    const startQ = await orchestrator.startBuild({ todoId: downstreamQueued.id })
    assert.equal(startQ.queued, true)
    assert.equal(startQ.waitingOnDeps, true)
    assert.equal(db.getTodo(downstreamQueued.id).phase, 'queued')

    const startS = await orchestrator.startBuild({ todoId: queuedVictim.id })
    assert.equal(startS.queued, true)
    assert.equal(db.getTodo(queuedVictim.id).phase, 'queued')

    // Delete queued card S directly via MCP delete_todo
    const delS = await callDelete({ todo_id: queuedVictim.id }, 4)
    assert.equal(delS.isError, false, delS.content[0].text)
    const bodyS = JSON.parse(delS.content[0].text)
    assert.equal(bodyS.deleted, true)
    assert.equal(bodyS.stopped.length, 1)
    assert.equal(bodyS.stopped[0].fromPhase, 'queued')
    assert.equal(db.getTodo(queuedVictim.id), undefined)
    assert.equal(db.getTodoQueueItem(queuedVictim.id), null)

    // Delete upstream card P -> strips P from R & Q dependsOn, and drainTodoQueue immediately starts Q
    const delP = await callDelete({ todo_id: upstream.id, reason: '前置取消' }, 5)
    assert.equal(delP.isError, false, delP.content[0].text)
    assert.equal(db.getTodo(upstream.id), undefined)
    assert.deepEqual(db.getTodo(downstreamIdle.id).dependsOn, [], 'downstream idle card dependsOn stripped (no deadlock)')
    assert.deepEqual(db.getTodo(downstreamQueued.id).dependsOn, [], 'downstream queued card dependsOn stripped')
    await waitFor(() => db.getTodo(downstreamQueued.id)?.phase === 'building')

    // Release hanging builds cleanly before teardown
    codex.releaseAll()
  } finally {
    codex.releaseAll()
    if (bridge) await bridge.close()
    if (runtime) runtime.close()
    if (engine) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#192 delete_todo 保留合入中拒绝（真实在飞 merge + 桩）与引擎未确认停止保护', async () => {
  const root = realpathSync.native(makeTempRoot('ic-k192-guard-'))
  const dataDir = join(root, 'data')
  const repoDir = await initRepo(join(root, 'repo'))
  const stubbornCodex = createHangingAdapter('codex', { hang: true, refuseCancel: true })
  const adapters = new Map([
    ['hermes', createHangingAdapter('hermes')],
    ['codex', stubbornCodex],
    ['claude', createHangingAdapter('claude')],
  ])
  let runtime = null
  let engine = null
  let bridge = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      mcpServerName: 'infinite-code',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), runtime, adapters, defaultHarness: 'hermes-acp', log: quiet })
    const { db, tools, orchestrator } = engine
    const gateHoldFile = join(root, 'gate-hold')
    const gateStartedFile = join(root, 'gate-started')
    const gateScript = join(root, 'hold-gate.mjs')
    writeFileSync(gateHoldFile, 'hold')
    writeFileSync(
      gateScript,
      `import { existsSync, writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(gateStartedFile)}, '1')\nconst timer = setInterval(() => { if (!existsSync(${JSON.stringify(gateHoldFile)})) { clearInterval(timer); process.exit(0) } }, 25)\n`,
    )
    const gateCmd = `node ${JSON.stringify(gateScript)}`
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'guard-proj', repoPath: repoDir, defaultBranch: 'main', testCommand: gateCmd, ownerAgentId: 'agent-builder',
    })
    const topic = db.createTopic({ title: 'guard chief', projectId: project.id })
    const chiefSid = runtime.createSession({ agent: 'hermes', cwd: repoDir, role: 'chief' }).id
    db.updateTopic(topic.id, { sessionId: chiefSid })
    bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log: quiet })
    await bridge.listen(0)
    const chiefUrl = bridge.urlFor(bridge.issueToken({ sessionId: chiefSid }))
    const callDelete = async (args, id = 1) => (await mcpPost(chiefUrl, 'tools/call', { name: 'delete_todo', arguments: args }, id)).result

    // 1) Engine fails to confirm stop -> delete_todo refuses, keeping card and worktree intact
    const { todo: stubbornCard } = await orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '拒停卡', kind: 'code', spec: 'stubborn',
    })
    await orchestrator.startBuild({ todoId: stubbornCard.id })
    const liveStubborn = await waitFor(() => {
      const t = db.getTodo(stubbornCard.id)
      return t?.phase === 'building' && t.sessionId && runtime.isRunning(t.sessionId) && t.worktreePath && existsSync(t.worktreePath) ? t : null
    })
    const stopRefused = await callDelete({ todo_id: stubbornCard.id, reason: '尝试强删' }, 1)
    assert.equal(stopRefused.isError, true)
    assert.match(stopRefused.content[0].text, /引擎未确认停止，已保留任务卡和工作树/)
    assert.ok(db.getTodo(stubbornCard.id), 'card kept when engine stop is unconfirmed')
    assert.ok(existsSync(liveStubborn.worktreePath), 'worktree kept when engine stop is unconfirmed')

    // Release stubborn run so teardown & subsequent steps are clean
    stubbornCodex.releaseAll()
    await waitFor(() => !runtime.isRunning(liveStubborn.sessionId))

    // 2) Real in-flight merge refuses deletion (card + worktree kept until merge ends)
    const wtMerge = join(dataDir, 'worktrees', 'k192-merging-wt')
    await gitExec(['worktree', 'add', '-b', 'infinite-code/k192-merge', wtMerge, 'main'], { cwd: repoDir })
    writeFileSync(join(wtMerge, 'index.mjs'), 'export const value = 192\n')
    await gitExec(['add', '-A'], { cwd: wtMerge })
    await gitExec(['commit', '-m', 'k192 change'], { cwd: wtMerge })
    const headSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: wtMerge })).stdout.trim()
    const baseSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()

    const { todo: mergingCard } = await orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '合入中受保护卡', kind: 'code', spec: 'merge',
    })
    db.updateTodo(mergingCard.id, {
      phase: 'review',
      worktreePath: wtMerge,
      branchName: 'infinite-code/k192-merge',
      baseBranch: 'main',
      baseSha,
      reviewSha: headSha,
      review: { verdict: 'APPROVED', summary: 'ok', reviewSha: headSha, stale: false },
      testGate: null, // forces ensureMergeGate inside inFlightMerges lock
    })

    const mergePromise = orchestrator.mergeBuild({ todoId: mergingCard.id, caller: 'chief' })
    await waitFor(() => existsSync(gateStartedFile))

    const mergeRefused = await callDelete({ todo_id: mergingCard.id }, 2)
    assert.equal(mergeRefused.isError, true)
    assert.match(mergeRefused.content[0].text, /任务卡正在合入主分支，合入结束后再删除/)
    assert.ok(db.getTodo(mergingCard.id), 'merging card must remain in DB')
    assert.ok(existsSync(wtMerge), 'merging worktree must remain on disk')

    // Release gate and wait for merge to finish cleanly
    rmSync(gateHoldFile, { force: true })
    await mergePromise
    assert.equal(db.getTodo(mergingCard.id).phase, 'done')

    // After merge finishes, chief delete_todo succeeds
    const afterMerge = await callDelete({ todo_id: mergingCard.id }, 3)
    assert.equal(afterMerge.isError, false, afterMerge.content[0].text)
    assert.equal(db.getTodo(mergingCard.id), undefined)

    // 3) Unit stub check: delete_todo faithfully propagates deleteTodoSafely refusal without swallowing errors
    let stubCalls = 0
    const stubTools = registerNativeMcpTools({
      db: {
        getTodoBySessionId: () => null,
        getTopicBySessionId: sid => (sid === 'chief-stub' ? { id: 'tp-stub', sessionId: sid } : null),
        getTodo: id => ({ id, number: 9, title: 'stub card' }),
      },
      async deleteTodoSafely({ todoId }) {
        stubCalls += 1
        throw new Error(`任务卡正在合入主分支，合入结束后再删除 (${todoId})`)
      },
    })
    const stubRes = await stubTools.get('delete_todo').execute(
      { todo_id: 'td-stub-merge' },
      { identity: { sessionId: 'chief-stub' } },
    )
    assert.equal(stubCalls, 1)
    assert.equal(stubRes.ok, false)
    assert.match(stubRes.error, /任务卡正在合入主分支，合入结束后再删除/)
  } finally {
    stubbornCodex.releaseAll()
    if (bridge) await bridge.close()
    if (runtime) runtime.close()
    if (engine) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
