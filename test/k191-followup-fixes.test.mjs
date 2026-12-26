// @tier integration @area todos topics
// #191 修复 #186 后续发现四项：
//  A. 审查意见摘要截断显式化（保留 2000 字上限，落库记录 summaryFullChars / summaryTruncated，返工与唤醒显式指向 get_todo_conversation）
//  B. 新增只读 MCP 工具 get_topic_messages（完整原文、seq/cursor 翻页、字节预算、meta 脱敏、#140 作用域隔离、ACP 白名单）
//  C. 携带包生产链路补传该话题非归档关联任务卡（活跃优先、保留 10 张上限与 #186 溢出提示）
//  D. 存储层 20000 字上限字段（systemPrompt / charter / spec）超限保存显式报错，不再静默截断，不写部分内容
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  MAX_CHARTER_CHARS,
  MAX_SPEC_CHARS,
  MAX_SYSTEM_PROMPT_CHARS,
  NATIVE_MCP_TOOL_NAMES,
  REVIEW_SUMMARY_CHARS,
  TOPIC_MESSAGES_BUDGET,
  buildAutomatedWakePrompt,
  buildFollowUpPrompt,
  createCoreEngine,
  createOrchestrator,
  formatReviewSummaryTruncationNote,
  parseReviewVerdict,
} from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evaluatePermissionPolicy, REVIEWER_KERNEL_MCP_READ_TOOLS } from '../src/harness/acp/adapter.mjs'
import { fetchBounded } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import i18nZh from '../frontend/src/lib/i18n/zh.js'
import i18nEn from '../frontend/src/lib/i18n/en.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const filler = (n, word = '审查意见') => { let s = ''; while (s.length < n) s += `${word}；`; return s.slice(0, n) }

function makeFakeRuntime() {
  const sessions = new Map()
  const replies = new Map()
  const runs = []
  let seq = 0
  return {
    sessions,
    runs,
    setReply(sessionId, text) { replies.set(sessionId, text) },
    createSession(ctx = {}) {
      seq += 1
      const id = `sess-${seq}`
      sessions.set(id, { id, running: false, messages: [], ctx: { sessionId: id, ...ctx } })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    getSessionContext: id => sessions.get(id)?.ctx || null,
    setSessionModelConfig() {},
    run(id, prompt) {
      const s = sessions.get(id)
      if (!s) throw new Error(`session not found: ${id}`)
      s.running = true
      seq += 1
      const runId = `run-${seq}`
      const text = String(prompt)
      s.messages.push({ role: 'user', content: text, runId })
      runs.push({ sessionId: id, run_id: runId, prompt: text })
      return { run_id: runId }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    messages(id) {
      const s = sessions.get(id)
      const list = [...(s?.messages || [])]
      if (replies.has(id)) list.push({ role: 'assistant', content: replies.get(id) })
      return { messages: list, total: list.length }
    },
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

function makeFakeAdapter({ onPrompt }) {
  const listeners = new Set()
  return {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId, text) {
      const reply = await onPrompt(sessionId, text)
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: String(reply) })
      return { finishReason: 'stop' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
}

async function waitFor(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

// ============================================================================
// Part A: 审查意见摘要截断显式化
// ============================================================================

test('#191-A parseReviewVerdict 与返工/唤醒提示：未截断/刚好2000/超1字/旧数据兼容', () => {
  assert.equal(REVIEW_SUMMARY_CHARS, 2000)

  const shortText = '发现一处边界缺失。\nVERDICT: CHANGES_REQUESTED'
  const shortParsed = parseReviewVerdict(shortText)
  assert.equal(shortParsed.verdict, 'CHANGES_REQUESTED')
  assert.equal(shortParsed.summary, shortText)
  assert.equal(shortParsed.summaryFullChars, shortText.length)
  assert.equal(shortParsed.summaryTruncated, false)

  // Exactly 2000 chars: NOT truncated
  const suffix = '\nVERDICT: CHANGES_REQUESTED'
  const exact2000 = filler(2000 - suffix.length, '边界') + suffix
  assert.equal(exact2000.length, 2000)
  const parsed2000 = parseReviewVerdict(exact2000)
  assert.equal(parsed2000.verdict, 'CHANGES_REQUESTED')
  assert.equal(parsed2000.summary, exact2000)
  assert.equal(parsed2000.summaryFullChars, 2000)
  assert.equal(parsed2000.summaryTruncated, false)

  // 2001 chars (1 char over): truncated with explicit metadata
  const over2001 = filler(2001 - suffix.length, '超长') + suffix
  assert.equal(over2001.length, 2001)
  const parsed2001 = parseReviewVerdict(over2001)
  assert.equal(parsed2001.verdict, 'CHANGES_REQUESTED')
  assert.equal(parsed2001.summary.length, 2000)
  assert.ok(parsed2001.summary.endsWith('…'))
  assert.equal(parsed2001.summaryFullChars, 2001)
  assert.equal(parsed2001.summaryTruncated, true)

  // INCONCLUSIVE over 2000 also records metadata
  const incOver = filler(2500, '无裁决')
  const parsedInc = parseReviewVerdict(incOver)
  assert.equal(parsedInc.verdict, 'INCONCLUSIVE')
  assert.equal(parsedInc.summary.length, 2000)
  assert.equal(parsedInc.summaryFullChars, 2500)
  assert.equal(parsedInc.summaryTruncated, true)

  const todo = { id: 'td-rev1', number: 191, title: '审查截断测试', phase: 'review', projectId: 'p-1', reviewSessionId: 'rev-sess-99' }
  const project = { id: 'p-1', name: 'demo', repoPath: '/repo' }

  // Untruncated / exact 2000 / legacy missing-metadata / explicit false flag rows produce identical output with no truncation note
  const legacyReview = { verdict: 'CHANGES_REQUESTED', explicit: true, summary: `${'旧'.repeat(1999)}…` }
  const explicitFalseReview = { verdict: 'CHANGES_REQUESTED', explicit: true, summary: '短', summaryFullChars: 3000, summaryTruncated: false }
  for (const rev of [shortParsed, parsed2000, legacyReview, explicitFalseReview]) {
    assert.equal(formatReviewSummaryTruncationNote(rev, todo), '')
    const followUp = buildFollowUpPrompt({ todo, project, review: rev })
    assert.doesNotMatch(followUp, /审查意见已截断/)
    const wake = buildAutomatedWakePrompt({ trigger: 'review_changes_requested', todo: { ...todo, review: rev }, project, detail: rev.summary })
    assert.doesNotMatch(wake, /审查意见已截断/)
  }

  // Exact match between untruncated new shape and legacy shape
  assert.equal(
    buildFollowUpPrompt({ todo, project, review: parsed2000 }),
    buildFollowUpPrompt({ todo, project, review: { verdict: 'CHANGES_REQUESTED', summary: parsed2000.summary } }),
  )

  // Truncated: follow-up and wake explicitly announce original length, 2000 cap, get_todo_conversation + todo_id + reviewSessionId
  const expectedNote = '（审查意见已截断：原文 2001 字，此处上限 2000 字，超出部分未列出。查看审查全文请调用 `get_todo_conversation`（传入 `todo_id: "td-rev1"`，读取返回的 `reviewMessages`，对应审查会话 `reviewSessionId: "rev-sess-99"`）。）'
  assert.equal(formatReviewSummaryTruncationNote(parsed2001, todo), expectedNote)

  const followUpCut = buildFollowUpPrompt({ todo, project, review: parsed2001 })
  assert.ok(followUpCut.includes(expectedNote), followUpCut)
  assert.ok(followUpCut.indexOf(expectedNote) > followUpCut.indexOf('### 审查官意见'))

  // Direct buildAutomatedWakePrompt adds note once for review_changes_requested / rework_limit_reached, never duplicates, never on merged
  const wakeDirect = buildAutomatedWakePrompt({ trigger: 'review_changes_requested', todo: { ...todo, review: parsed2001 }, project, detail: parsed2001.summary })
  assert.equal(wakeDirect.split('审查意见已截断').length - 1, 1)
  assert.ok(wakeDirect.includes(expectedNote))

  const wakeAlreadyHas = buildAutomatedWakePrompt({
    trigger: 'review_changes_requested',
    todo: { ...todo, review: parsed2001 },
    project,
    detail: `${parsed2001.summary}\n${expectedNote}`,
  })
  assert.equal(wakeAlreadyHas.split('审查意见已截断').length - 1, 1, 'must not duplicate note when detail already includes it')

  const wakeMerged = buildAutomatedWakePrompt({ trigger: 'merged', todo: { ...todo, phase: 'done', review: parsed2001 }, project })
  assert.doesNotMatch(wakeMerged, /审查意见已截断/)
})

test('#191-A 走真实编排器 settleReviewRun：落库截断元数据、唤醒总管、返工提示、Turn-2 追问合并与返工上限升级', async t => {
  const { root, defer } = tempDir(t, 'ic-k191-rev-')
  const runtime = makeFakeRuntime()
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), log: quiet })
  defer(() => engine.dispose())
  await engine.startupRecovery
  const { db, orchestrator } = engine

  const builder = db.saveAgent({ name: '主程', role: 'builder', harness: 'hermes-acp' })
  const reviewer = db.saveAgent({ name: '审查官', role: 'reviewer', harness: 'codex-acp' })
  const project = db.createProject({ name: 'p-rev', mode: 'workspace', repoPath: join(root, 'ws-proj'), ownerAgentId: builder.id, reviewerAgentId: reviewer.id })
  const topic = db.createTopic({ title: '审查跟踪', projectId: project.id, autopilot: true })

  const settleChief = async () => {
    for (let i = 0; i < 6; i += 1) {
      const tp = db.getTopic(topic.id)
      if (!tp?.running) break
      const lastChief = runtime.runs.findLast(r => r.sessionId === tp.sessionId)
      if (!lastChief) break
      runtime.sessions.get(tp.sessionId).running = false
      runtime.setReply(tp.sessionId, '收到')
      await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: tp.sessionId, runId: lastChief.run_id } })
    }
  }

  const createAndBuild = async title => {
    const { todo } = await orchestrator.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'research' })
    const started = await orchestrator.startBuild({ todoId: todo.id })
    runtime.sessions.get(started.sessionId).running = false
    runtime.setReply(started.sessionId, '已完成交付，详见报告与核验结果。'.repeat(5))
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: started.sessionId, runId: started.runId } })
    await settleChief()
    return db.getTodo(todo.id)
  }

  // Case 1: Truncated CHANGES_REQUESTED (2600 chars) -> review JSON stores metadata, wake & requestChanges disclose truncation
  const cardCut = await createAndBuild('长审查退回卡')
  await orchestrator.runIndependentReview({ todoId: cardCut.id, caller: 'chief' })
  const revRun1 = runtime.runs.at(-1)
  const tail = '\nVERDICT: CHANGES_REQUESTED'
  const longReply = filler(2600 - tail.length, '问题清单') + tail
  assert.equal(longReply.length, 2600)
  runtime.setReply(revRun1.sessionId, longReply)
  await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revRun1.sessionId, runId: revRun1.run_id } })

  const savedCut = db.getTodo(cardCut.id)
  assert.equal(savedCut.review.verdict, 'CHANGES_REQUESTED')
  assert.equal(savedCut.review.summary.length, 2000, 'card row keeps 2000-char cap')
  assert.equal(savedCut.review.summaryFullChars, 2600)
  assert.equal(savedCut.review.summaryTruncated, true)

  const wakeMsg1 = db.listTopicMessages(topic.id).messages.findLast(m => m.meta?.trigger === 'review_changes_requested')
  assert.ok(wakeMsg1, 'managing topic receives review_changes_requested wake')
  assert.match(wakeMsg1.content, /审查意见已截断：原文 2600 字，此处上限 2000 字/)
  assert.ok(wakeMsg1.content.includes(`todo_id: "${savedCut.id}"`))
  assert.ok(wakeMsg1.content.includes(`reviewSessionId: "${savedCut.reviewSessionId}"`))
  assert.ok(wakeMsg1.content.includes('get_todo_conversation'))

  // Rework follow-up prompt via requestChanges carries the same disclosure
  await orchestrator.requestChanges({ todoId: savedCut.id, note: '请按审查意见修复', caller: 'user' })
  const reworkRun = runtime.runs.findLast(r => r.sessionId === savedCut.sessionId)
  assert.match(reworkRun.prompt, /审查意见已截断：原文 2600 字，此处上限 2000 字/)
  assert.ok(reworkRun.prompt.includes(`todo_id: "${savedCut.id}"`))
  assert.ok(reworkRun.prompt.includes(`reviewSessionId: "${savedCut.reviewSessionId}"`))
  assert.ok(reworkRun.prompt.includes('get_todo_conversation'))

  // Settle chief & builder runs before Case 2
  if (reworkRun) {
    runtime.sessions.get(reworkRun.sessionId).running = false
    runtime.setReply(reworkRun.sessionId, '已处理完毕，全部核验通过。'.repeat(4))
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: reworkRun.sessionId, runId: reworkRun.run_id } })
  }
  await settleChief()

  // Case 2: Turn-1 INCONCLUSIVE (2400 chars) + Turn-2 terse nudge ('VERDICT: CHANGES_REQUESTED')
  const cardNudge = await createAndBuild('追问合并长审查卡')
  await orchestrator.runIndependentReview({ todoId: cardNudge.id, caller: 'chief' })
  const revN1 = runtime.runs.at(-1)
  const turn1Findings = filler(2400, '首轮发现')
  runtime.setReply(revN1.sessionId, turn1Findings)
  await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revN1.sessionId, runId: revN1.run_id } })
  assert.equal(db.getTodo(cardNudge.id).phase, 'reviewing', 'auto-nudge keeps reviewing')
  const revN2 = runtime.runs.at(-1)
  const terseVerdict = 'VERDICT: CHANGES_REQUESTED'
  runtime.setReply(revN2.sessionId, terseVerdict)
  await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revN2.sessionId, runId: revN2.run_id } })

  const savedNudge = db.getTodo(cardNudge.id)
  assert.equal(savedNudge.review.verdict, 'CHANGES_REQUESTED')
  assert.equal(savedNudge.review.summary.length, 2000)
  assert.equal(savedNudge.review.summaryTruncated, true)
  assert.equal(savedNudge.review.summaryFullChars, 2400 + 2 + terseVerdict.length)
  await settleChief()

  // Case 3: Untruncated review (500 chars) does NOT trigger truncation note
  const cardShort = await createAndBuild('短审查退回卡')
  await orchestrator.runIndependentReview({ todoId: cardShort.id, caller: 'chief' })
  const revShort = runtime.runs.at(-1)
  const shortReply = filler(500 - tail.length, '简短意见') + tail
  runtime.setReply(revShort.sessionId, shortReply)
  await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revShort.sessionId, runId: revShort.run_id } })
  const savedShort = db.getTodo(cardShort.id)
  assert.equal(savedShort.review.summaryTruncated, false)
  assert.equal(savedShort.review.summaryFullChars, 500)
  const shortWake = db.listTopicMessages(topic.id).messages.findLast(m => m.meta?.todoId === savedShort.id && m.meta?.trigger === 'review_changes_requested')
  assert.ok(shortWake)
  assert.doesNotMatch(shortWake.content, /审查意见已截断/)
  await settleChief()

  // Case 4: rework_limit_reached with truncated review includes truncation note
  db.updateSettings({ maxAutoReworks: 1 })
  db.updateTodo(cardShort.id, { reworkCount: 1 })
  await orchestrator.runIndependentReview({ todoId: cardShort.id, caller: 'chief' })
  const revEsc = runtime.runs.at(-1)
  const escReply = filler(2300 - tail.length, '超限升级') + tail
  runtime.setReply(revEsc.sessionId, escReply)
  await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: revEsc.sessionId, runId: revEsc.run_id } })
  const savedEsc = db.getTodo(cardShort.id)
  assert.equal(savedEsc.phase, 'confirm')
  const escWake = db.listTopicMessages(topic.id).messages.findLast(m => m.meta?.trigger === 'rework_limit_reached')
  assert.ok(escWake, 'rework_limit_reached wake sent')
  assert.match(escWake.content, /审查意见已截断：原文 2300 字，此处上限 2000 字/)
  assert.ok(escWake.content.includes(`reviewSessionId: "${savedEsc.reviewSessionId}"`))
})

// ============================================================================
// Part B: 只读 MCP 工具 get_topic_messages（完整原文 + 翻页 + 字节预算 + 脱敏 + #140 权限隔离 + ACP 白名单）
// ============================================================================

test('#191-B get_topic_messages：注册计数 53、ACP 白名单、完整原文、双向翻页、字节预算与 meta 脱敏', async t => {
  const { root, defer } = tempDir(t, 'ic-k191-mcp-')
  const runtime = createSessionRuntime({ dataDir: root, adapter: { createSession() {}, onUpdate() { return () => {} }, async prompt() {} }, log: quiet })
  defer(() => runtime.close())
  const engine = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, log: quiet })
  defer(() => engine.dispose())
  const { db, tools } = engine

  assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53)
  assert.ok(NATIVE_MCP_TOOL_NAMES.includes('get_topic_messages'))
  assert.equal(tools.get('get_topic_messages')?.readOnly, true)
  assert.ok(REVIEWER_KERNEL_MCP_READ_TOOLS.includes('get_topic_messages'))
  assert.equal(
    evaluatePermissionPolicy({
      sessionRole: 'reviewer', policy: 'allow',
      toolCall: { kind: 'other', title: 'mcp__infinite-code__get_topic_messages' },
    }).effectivePolicy,
    'allow',
  )
  assert.equal(
    evaluatePermissionPolicy({
      sessionRole: 'reviewer', policy: 'allow', engine: 'antigravity',
      toolCall: {
        name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool get_topic_messages',
        rawInput: { Arguments: { topic_id: 'topic-00000000' }, ServerName: 'infinite-code_0123abcd', ToolName: 'get_topic_messages' },
      },
    }).effectivePolicy,
    'allow',
  )

  const topic = db.createTopic({ title: '长对话测试' })
  db.updateTopic(topic.id, { sessionId: 'chief-main' })

  const long4000 = `开头标记_${'长文段落'.repeat(995)}_结尾标记`
  assert.ok(long4000.length > 3000)
  const inserted = []
  for (let i = 1; i <= 8; i += 1) {
    const isLong = i === 3 || i === 7
    const content = isLong ? `${i}:${long4000}` : `第 ${i} 条消息内容`
    const meta = i === 2
      ? {
          kind: 'user_note',
          baseDir: '/Users/alice/private-workspace',
          attachments: [{
            id: 'att-1', originalName: 'spec.png', mime: 'image/png', size: 1024, width: 100, height: 80,
            url: '/api/attachments/att-1', localPath: '/Users/alice/.infinite-code/data/attachments/att-1.png',
          }],
        }
      : { automatedWake: i === 5, trigger: i === 5 ? 'build_completed' : undefined }
    inserted.push(db.appendTopicMessage(topic.id, { role: i % 2 ? 'user' : 'assistant', content, meta, createdAt: 1000 + i }))
  }
  // Interleave an executor message in the same topic: Chief channel must NEVER see it
  db.appendTopicMessage(topic.id, {
    role: 'user', content: 'EXECUTOR_PRIVATE_TURN',
    meta: { role: 'executor', agentId: 'ag-exec', agentName: '执行者', baseDir: '/Users/alice/exec-secret' },
  })

  const call = (args, sessionId = 'chief-main') => tools.get('get_topic_messages').execute(args, { identity: { sessionId } })

  // Invalid inputs rejected cleanly
  assert.equal((await call({})).ok, false)
  assert.equal((await call({ topic_id: '   ' })).ok, false)
  assert.equal((await call({ topic_id: topic.id, limit: 0 })).ok, false)
  assert.equal((await call({ topic_id: topic.id, limit: 201 })).ok, false)
  assert.equal((await call({ topic_id: topic.id, limit: 1.5 })).ok, false)
  assert.equal((await call({ topic_id: topic.id, before_seq: 5, after_seq: 1 })).ok, false)
  assert.equal((await call({ topic_id: topic.id, before_seq: 5, cursor: 'before:5' })).ok, false)
  assert.equal((await call({ topic_id: topic.id, cursor: 'bad-cursor' })).ok, false)
  assert.equal((await call({ topic_id: topic.id, before_seq: 0 })).ok, false)
  assert.equal((await call({ topic_id: topic.id, after_seq: -1 })).ok, false)

  // Empty topic returns empty list with total=0 and hasMore=false
  const emptyTopic = db.createTopic({ title: '空话题' })
  const emptyRes = await call({ topic_id: emptyTopic.id })
  assert.equal(emptyRes.ok, true)
  assert.deepEqual(emptyRes.data, {
    topicId: emptyTopic.id,
    topicTitle: '空话题',
    projectId: '',
    messages: [],
    total: 0,
    hasMore: false,
    nextBeforeSeq: null,
    nextAfterSeq: null,
    nextCursor: '',
  })

  // Full unclipped content & meta sanitization
  const allRes = await call({ topic_id: topic.id })
  assert.equal(allRes.ok, true)
  assert.equal(allRes.data.total, 8, 'executor message excluded from Chief channel')
  assert.equal(allRes.data.hasMore, false)
  assert.equal(allRes.data.nextBeforeSeq, null)
  assert.equal(allRes.data.nextCursor, '')
  assert.equal(allRes.data.messages.length, 8)
  assert.equal(allRes.data.messages[2].content, `3:${long4000}`, 'full 4000+ char content returned without 300-char clipping')
  assert.equal(allRes.data.messages[6].content, `7:${long4000}`)
  assert.ok(!allRes.content.includes('EXECUTOR_PRIVATE_TURN'))
  assert.ok(!allRes.content.includes('/Users/alice'), 'no host localPath or baseDir leaked in meta')
  assert.ok(!allRes.content.includes('localPath'))
  assert.ok(!allRes.content.includes('baseDir'))
  assert.deepEqual(allRes.data.messages[1].meta.attachments, [{
    id: 'att-1', originalName: 'spec.png', mime: 'image/png', size: 1024, width: 100, height: 80, url: '/api/attachments/att-1',
  }])

  // Backward pagination (before_seq and cursor): lossless walk across all 8 messages
  const p1 = await call({ topic_id: topic.id, limit: 3 })
  assert.equal(p1.ok, true)
  assert.deepEqual(p1.data.messages.map(m => m.seq), inserted.slice(5, 8).map(m => m.seq))
  assert.equal(p1.data.hasMore, true)
  assert.equal(p1.data.nextBeforeSeq, inserted[5].seq)
  assert.equal(p1.data.nextCursor, `before:${inserted[5].seq}`)

  const p2 = await call({ topic_id: topic.id, limit: 3, before_seq: p1.data.nextBeforeSeq })
  assert.equal(p2.ok, true)
  assert.deepEqual(p2.data.messages.map(m => m.seq), inserted.slice(2, 5).map(m => m.seq))
  assert.equal(p2.data.hasMore, true)
  assert.equal(p2.data.nextCursor, `before:${inserted[2].seq}`)

  const p3 = await call({ topic_id: topic.id, limit: 3, cursor: p2.data.nextCursor })
  assert.equal(p3.ok, true)
  assert.deepEqual(p3.data.messages.map(m => m.seq), inserted.slice(0, 2).map(m => m.seq))
  assert.equal(p3.data.hasMore, false)
  assert.equal(p3.data.nextBeforeSeq, null)
  assert.equal(p3.data.nextCursor, '')

  // Forward pagination (after_seq and cursor)
  const f1 = await call({ topic_id: topic.id, limit: 3, after_seq: inserted[0].seq })
  assert.equal(f1.ok, true)
  assert.deepEqual(f1.data.messages.map(m => m.seq), inserted.slice(1, 4).map(m => m.seq))
  assert.equal(f1.data.hasMore, true)
  assert.equal(f1.data.nextAfterSeq, inserted[3].seq)
  assert.equal(f1.data.nextCursor, `after:${inserted[3].seq}`)

  const f2 = await call({ topic_id: topic.id, limit: 10, cursor: f1.data.nextCursor })
  assert.equal(f2.ok, true)
  assert.deepEqual(f2.data.messages.map(m => m.seq), inserted.slice(4, 8).map(m => m.seq))
  assert.equal(f2.data.hasMore, false)
  assert.equal(f2.data.nextAfterSeq, null)
  assert.equal(f2.data.nextCursor, '')

  // Byte budget cap: 15 huge CJK messages (~54 KB each => ~810 KB > 500 KB) paginate cleanly without dropping any message
  const hugeTopic = db.createTopic({ title: '超大载荷话题' })
  const hugeSeqs = []
  for (let i = 1; i <= 15; i += 1) {
    const body = `M${String(i).padStart(2, '0')}_${'汉'.repeat(18000)}`
    hugeSeqs.push(db.appendTopicMessage(hugeTopic.id, { role: 'assistant', content: body }).seq)
  }
  const collected = []
  let nextBefore = null
  let pages = 0
  for (;;) {
    pages += 1
    const res = await call(nextBefore ? { topic_id: hugeTopic.id, limit: 50, before_seq: nextBefore } : { topic_id: hugeTopic.id, limit: 50 })
    assert.equal(res.ok, true)
    assert.ok(Buffer.byteLength(res.content) <= TOPIC_MESSAGES_BUDGET, `page ${pages} exceeds byte budget`)
    collected.unshift(...res.data.messages)
    if (!res.data.hasMore) break
    assert.ok(Number.isInteger(res.data.nextBeforeSeq))
    nextBefore = res.data.nextBeforeSeq
    assert.ok(pages < 10, 'pagination must terminate')
  }
  assert.ok(pages >= 2, 'budget cap forced multi-page split')
  assert.deepEqual(collected.map(m => m.seq), hugeSeqs, 'all 15 messages recovered losslessly')
  assert.ok(collected.every(m => m.content.length === 18004), 'every message kept full body')
})

test('#191-B get_topic_messages #140 作用域隔离（真 MCP 桥）：总管全读，非总管按范围隔离，越权与缺身份 fail closed', async t => {
  const { root, defer } = tempDir(t, 'ic-k191-scope-')
  const runtime = createSessionRuntime({ dataDir: root, adapter: { createSession() {}, onUpdate() { return () => {} }, async prompt() {} }, log: quiet })
  defer(() => runtime.close())
  const engine = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, log: quiet })
  defer(() => engine.dispose())
  const { db, tools } = engine

  const bN = db.saveAgent({ name: 'north-b', role: 'builder' }).id
  const rN = db.saveAgent({ name: 'north-r', role: 'reviewer' }).id
  const bS = db.saveAgent({ name: 'south-b', role: 'builder' }).id
  const pN = db.createProject({ name: 'north', ownerAgentId: bN, reviewerAgentId: rN })
  const pS = db.createProject({ name: 'south', ownerAgentId: bS })

  const tpN1 = db.createTopic({ projectId: pN.id, title: 'North 1' })
  const tpN2 = db.createTopic({ projectId: pN.id, title: 'North 2' })
  const tpS = db.createTopic({ projectId: pS.id, title: 'South 1' })
  const tpUnboundA = db.createTopic({ projectId: '', title: 'Unbound A' })
  const tpUnboundB = db.createTopic({ projectId: '', title: 'Unbound B' })
  const tpExec = db.createTopic({ projectId: '', title: 'Exec Topic' })
  db.updateTopic(tpN1.id, { sessionId: 'chief-north' })
  db.setTopicArchived(tpS.id, true)

  db.appendTopicMessage(tpN1.id, { role: 'user', content: 'NORTH_1_CHIEF_MSG' })
  db.appendTopicMessage(tpN1.id, { role: 'user', content: 'NORTH_1_EXEC_SECRET', meta: { role: 'executor', agentId: bN } })
  db.appendTopicMessage(tpN2.id, { role: 'user', content: 'NORTH_2_MSG' })
  db.appendTopicMessage(tpS.id, { role: 'user', content: 'SOUTH_ARCHIVED_SECRET' })
  db.appendTopicMessage(tpUnboundA.id, { role: 'user', content: 'UNBOUND_A_MSG' })
  db.appendTopicMessage(tpUnboundB.id, { role: 'user', content: 'UNBOUND_B_SECRET' })
  db.appendTopicMessage(tpExec.id, { role: 'user', content: 'EXEC_TOPIC_CHIEF_MSG' })
  db.appendTopicMessage(tpExec.id, { role: 'user', content: 'EXEC_A_OWN_MSG', meta: { role: 'executor', agentId: bN } })
  db.appendTopicMessage(tpExec.id, { role: 'user', content: 'EXEC_B_OTHER_MSG', meta: { role: 'executor', agentId: bS } })

  const cardN = db.createTodo({ projectId: pN.id, topicId: tpN1.id, title: 'north card', agentId: bN, reviewerAgentId: rN })
  db.updateTodo(cardN.id, { sessionId: 'build-north', reviewSessionId: 'review-north' })

  const adhocCard = db.createTodo({ projectId: db.getAdhocProject().id, topicId: tpUnboundA.id, title: 'adhoc card', agentId: bN })
  db.updateTodo(adhocCard.id, { sessionId: 'build-adhoc' })

  const execSidA = runtime.createSession({ role: 'executor', agentId: bN, projectId: '' }).id
  db.startExecutorTurn(tpExec.id, bN, execSidA)
  const customNorthSid = runtime.createSession({ role: 'custom', projectId: pN.id, agentId: rN }).id
  const unboundBuilderSid = runtime.createSession({ role: 'builder' }).id

  // Retired worker session
  const cardRetired = db.createTodo({ projectId: pN.id, topicId: tpN1.id, title: 'retired', agentId: bN })
  const retiredSid = runtime.createSession({ role: 'builder', projectId: pN.id, agentId: bN }).id
  db.updateTodo(cardRetired.id, { sessionId: retiredSid })
  db.updateTodo(cardRetired.id, { sessionId: 'replacement-sid' })

  const bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log: quiet })
  await bridge.listen(0)
  defer(() => bridge.close())

  const client = sessionId => {
    const url = bridge.urlFor(bridge.issueToken({ sessionId, userId: 1, profile: 'default' }))
    return async (name, args = {}) => {
      const res = await fetchBounded(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      return (await res.json()).result
    }
  }
  const parse = r => JSON.parse(r.content[0].text)

  // Chief reads all topics (including archived & unbound), never sees executor private turns
  const chief = client('chief-north')
  assert.deepEqual(parse(await chief('get_topic_messages', { topic_id: tpN1.id })).messages.map(m => m.content), ['NORTH_1_CHIEF_MSG'])
  assert.deepEqual(parse(await chief('get_topic_messages', { topic_id: tpS.id })).messages.map(m => m.content), ['SOUTH_ARCHIVED_SECRET'])
  assert.deepEqual(parse(await chief('get_topic_messages', { topic_id: tpUnboundB.id })).messages.map(m => m.content), ['UNBOUND_B_SECRET'])
  assert.deepEqual(parse(await chief('get_topic_messages', { topic_id: tpExec.id })).messages.map(m => m.content), ['EXEC_TOPIC_CHIEF_MSG'])

  // Builder, Reviewer, Custom in North: own topic & North project topics only; out-of-scope identical to missing id
  for (const sid of ['build-north', 'review-north', customNorthSid]) {
    const call = client(sid)
    const own = await call('get_topic_messages', { topic_id: tpN1.id })
    assert.equal(own.isError, false, sid)
    assert.deepEqual(parse(own).messages.map(m => m.content), ['NORTH_1_CHIEF_MSG'], `${sid} never sees executor turn`)
    const sameProj = await call('get_topic_messages', { topic_id: tpN2.id })
    assert.equal(sameProj.isError, false, sid)
    assert.deepEqual(parse(sameProj).messages.map(m => m.content), ['NORTH_2_MSG'])

    const missing = await call('get_topic_messages', { topic_id: 'topic-missing' })
    for (const forbidden of [tpS.id, tpUnboundA.id, tpUnboundB.id, tpExec.id]) {
      const denied = await call('get_topic_messages', { topic_id: forbidden })
      assert.equal(denied.isError, true, `${sid} denied ${forbidden}`)
      assert.equal(denied.content[0].text, `Topic not found: ${forbidden}`)
      assert.equal(denied.content[0].text.replace(forbidden, 'topic-missing'), missing.content[0].text)
    }
  }

  // Adhoc card: can read its own managing topic tpUnboundA, CANNOT read another unbound topic tpUnboundB or project topics
  const adhocCall = client('build-adhoc')
  assert.deepEqual(parse(await adhocCall('get_topic_messages', { topic_id: tpUnboundA.id })).messages.map(m => m.content), ['UNBOUND_A_MSG'])
  for (const forbidden of [tpUnboundB.id, tpN1.id, tpS.id]) {
    assert.equal((await adhocCall('get_topic_messages', { topic_id: forbidden })).isError, true, `adhoc denied ${forbidden}`)
  }

  // Executor A in tpExec: ONLY its own executor turns in tpExec (never Chief turns, never Executor B, never other topics)
  const execCall = client(execSidA)
  const execOwn = await execCall('get_topic_messages', { topic_id: tpExec.id })
  assert.equal(execOwn.isError, false)
  assert.deepEqual(parse(execOwn).messages.map(m => m.content), ['EXEC_A_OWN_MSG'])
  assert.equal(parse(execOwn).total, 1)
  assert.equal((await execCall('get_topic_messages', { topic_id: tpN1.id })).isError, true)
  assert.equal((await execCall('get_topic_messages', { topic_id: tpUnboundA.id })).isError, true)

  // Retired, unbound, unknown, missing identity all fail closed
  for (const sid of [retiredSid, unboundBuilderSid, 'ghost-sid', '']) {
    const res = await tools.get('get_topic_messages').execute({ topic_id: tpN1.id }, sid ? { identity: { sessionId: sid } } : {})
    assert.equal(res.ok, false, `must fail closed for ${JSON.stringify(sid)}`)
    assert.equal(res.error, `Topic not found: ${tpN1.id}`)
  }
})

// ============================================================================
// Part C: 携带包「关联任务卡」生产链路补全
// ============================================================================

test('#191-C 携带包生产链路：真实会话运行时传入该话题非归档关联任务卡（活跃优先 + 溢出说明），无关联卡时节隐藏', async t => {
  const { root, defer } = tempDir(t, 'ic-k191-carry-')
  const runQueue = []
  let orch
  const adapter = makeFakeAdapter({ onPrompt: (sid, text) => new Promise(resolve => { runQueue.push({ sid, text, finish: val => resolve(val ?? 'ok') }) }) })
  const rt = createSessionRuntime({ dataDir: root, adapter, emitPluginEvent: (type, data) => { void orch?.handleRuntimeEvent({ type, data }) } })
  defer(() => rt.close())
  orch = createOrchestrator({ dataDir: root, workspaceDir: root, runtime: rt })
  defer(() => orch.dispose())
  defer(() => { while (runQueue.length) runQueue.shift().finish('done') })
  const { db } = orch

  const builder = db.saveAgent({ name: '星图主程', role: 'builder', harness: 'hermes-acp' })
  const proj = db.createProject({ name: 'p-carry', displayName: '携带包测试项', mode: 'workspace', ownerAgentId: builder.id })

  const runFirstTurn = async (topicId, content) => {
    await orch.sendTopicMessage({ topicId, content })
    await waitFor(() => runQueue.some(j => j.text.includes(content)), `turn ${content}`)
    const job = runQueue.splice(runQueue.findIndex(j => j.text.includes(content)), 1)[0]
    job.finish('收到')
    await waitFor(() => !db.getTopic(topicId).running, 'settled')
    return job.text
  }

  // 1. Topic with prior messages and NO associated todos: no "### 关联任务卡" section
  const tpEmpty = db.createTopic({ title: '无卡话题', projectId: proj.id })
  db.appendTopicMessage(tpEmpty.id, { role: 'user', content: '上一轮背景' })
  const promptEmpty = await runFirstTurn(tpEmpty.id, '无卡首轮')
  assert.ok(promptEmpty.includes('## WishRun 话题上下文携带包'))
  assert.equal(promptEmpty.includes('### 关联任务卡'), false, 'no associated todos section when topic has 0 todos')

  // 2. Topic with 3 active + 10 done (13 non-archived) + 2 archived + 1 card on another topic
  const tpFull = db.createTopic({ title: '多卡话题', projectId: proj.id })
  const tpOther = db.createTopic({ title: '别的话题', projectId: proj.id })
  db.appendTopicMessage(tpFull.id, { role: 'user', content: '历史讨论' })

  const activeIds = []
  for (let i = 1; i <= 3; i += 1) {
    const c = db.createTodo({ projectId: proj.id, topicId: tpFull.id, title: `活跃卡${i}`, phase: i === 1 ? 'building' : 'review', agentId: builder.id })
    activeIds.push(c.id)
  }
  const doneIds = []
  for (let i = 1; i <= 10; i += 1) {
    const c = db.createTodo({ projectId: proj.id, topicId: tpFull.id, title: `已完成卡${i}`, phase: 'done', agentId: builder.id })
    doneIds.push(c.id)
  }
  const archivedCard = db.createTodo({ projectId: proj.id, topicId: tpFull.id, title: '已归档卡', phase: 'done', archived: true, agentId: builder.id })
  const otherTopicCard = db.createTodo({ projectId: proj.id, topicId: tpOther.id, title: '其他话题卡', phase: 'building', agentId: builder.id })

  const promptFull = await runFirstTurn(tpFull.id, '恢复后继续推进')
  const carryStart = promptFull.indexOf('## WishRun 话题上下文携带包')
  assert.ok(carryStart >= 0, 'carry pack injected')
  const carrySection = promptFull.slice(carryStart)
  const linkedStart = carrySection.indexOf('### 关联任务卡')
  const recentStart = carrySection.indexOf('### 最近对话摘要')
  assert.ok(linkedStart >= 0 && recentStart > linkedStart, 'linked todos section precedes recent messages')
  const linkedLines = carrySection.slice(linkedStart, recentStart).trim().split('\n').slice(1)
  const todoRows = linkedLines.filter(l => /^- #\d+ td-/.test(l))
  assert.equal(todoRows.length, 10, 'capped at CARRY_PACK_TODO_LIMIT = 10')
  // All 3 active cards must appear in the first 3 rows (never crowded out by newer done cards)
  const top3Ids = todoRows.slice(0, 3).map(l => /^- #\d+ (td-\S+)/.exec(l)[1])
  assert.deepEqual(new Set(top3Ids), new Set(activeIds), 'open cards prioritized before done cards')
  // Archived and other-topic cards must not appear
  assert.equal(carrySection.includes(archivedCard.id), false, 'archived card excluded')
  assert.equal(carrySection.includes(otherTopicCard.id), false, 'other topic card excluded')
  // Exact #186 overflow notice for 13 non-archived cards
  assert.equal(
    linkedLines.at(-1),
    '- （另有 3 张关联任务卡未列出，共 13 张；需全量请调 `list_todos`）',
  )

  // 3. Topic with linked cards even when there are no prior messages and no brief
  const tpCardsOnly = db.createTopic({ title: '仅有卡话题', projectId: proj.id })
  const soleCard = db.createTodo({ projectId: proj.id, topicId: tpCardsOnly.id, title: '看板先建的卡', phase: 'todo', agentId: builder.id })
  const promptCardsOnly = await runFirstTurn(tpCardsOnly.id, '看下这个话题的卡')
  assert.ok(promptCardsOnly.includes('### 关联任务卡'))
  assert.ok(promptCardsOnly.includes(soleCard.id))
  assert.doesNotMatch(promptCardsOnly, /另有 \d+ 张关联任务卡未列出/)
})

// ============================================================================
// Part D: 存储层 20000 字上限字段超限保存显式拒绝（DB / MCP / HTTP RPC）
// ============================================================================

test('#191-D 存储层超限显式拒绝：DB / MCP / HTTP RPC 均拒写并含字段/上限/实际长度，正常长度与旧库兼容', async t => {
  const { root, defer } = tempDir(t, 'ic-k191-limit-')
  const runtime = createSessionRuntime({ dataDir: root, adapter: { createSession() {}, onUpdate() { return () => {} }, async prompt() {} }, log: quiet })
  defer(() => runtime.close())
  const engine = createCoreEngine({ dataDir: root, workspaceDir: join(root, 'ws'), runtime, log: quiet })
  defer(() => engine.dispose())
  const { db, tools } = engine

  assert.deepEqual([MAX_SYSTEM_PROMPT_CHARS, MAX_CHARTER_CHARS, MAX_SPEC_CHARS], [20_000, 20_000, 20_000])

  const exact20k = '字'.repeat(20_000)
  const over20001 = '超'.repeat(20_001)
  const proj = db.createProject({ name: 'p-limit', mode: 'workspace' })

  // 1. Exact 20000 succeeds everywhere
  const agOk = db.saveAgent({ name: '满配主程', role: 'builder', systemPrompt: exact20k })
  assert.equal(agOk.systemPrompt.length, 20_000)
  const setOk = db.updateSettings({ charter: exact20k })
  assert.equal(setOk.charter.length, 20_000)
  const tdOk = db.createTodo({ projectId: proj.id, title: '满配卡', spec: exact20k })
  assert.equal(tdOk.spec.length, 20_000)
  const tdUpdOk = db.updateTodo(tdOk.id, { spec: exact20k })
  assert.equal(tdUpdOk.spec.length, 20_000)

  // 2. Direct DB rejects 20001 with field, cap, actual length, status=400, and ZERO partial writes
  assert.throws(
    () => db.saveAgent({ name: '新建超限', role: 'builder', systemPrompt: over20001 }),
    err => err.status === 400 && /systemPrompt 超过 20000 字符上限（当前 20001 字符），未保存/.test(err.message),
  )
  assert.equal(db.findAgentByRef('新建超限'), null, 'rejected new agent not created')

  assert.throws(
    () => db.saveAgent({ id: agOk.id, description: 'should-not-save', systemPrompt: over20001 }),
    err => err.status === 400 && /systemPrompt 超过 20000 字符上限（当前 20001 字符），未保存/.test(err.message),
  )
  assert.equal(db.getAgent(agOk.id).description, agOk.description, 'failed saveAgent did not partially update description')
  assert.equal(db.getAgent(agOk.id).systemPrompt, exact20k)

  const prevConcurrency = db.getSettings().maxConcurrentBuilds
  assert.throws(
    () => db.updateSettings({ maxConcurrentBuilds: 9, charter: over20001 }),
    err => err.status === 400 && /charter 超过 20000 字符上限（当前 20001 字符），未保存/.test(err.message),
  )
  assert.equal(db.getSettings().maxConcurrentBuilds, prevConcurrency, 'failed updateSettings did not partially write other settings')
  assert.equal(db.getSettings().charter, exact20k)

  // createTodo rejection must NOT burn todo_counters number or create adhoc workspace dir
  const adhocId = db.getAdhocProject().id
  assert.throws(
    () => db.createTodo({ projectId: adhocId, title: '超限临时卡', spec: over20001 }),
    err => err.status === 400 && /spec 超过 20000 字符上限（当前 20001 字符），未保存/.test(err.message),
  )
  assert.equal(existsSync(join(root, 'ws', 'adhoc', '1')), false, 'rejected adhoc createTodo must not create workspace dir')
  const firstValidAdhoc = db.createTodo({ projectId: adhocId, title: '正常临时卡', spec: 'ok' })
  assert.equal(firstValidAdhoc.number, 1, 'rejected createTodo must not burn todo number')

  assert.throws(
    () => db.updateTodo(tdOk.id, { title: '不应生效标题', spec: over20001 }),
    err => err.status === 400 && /spec 超过 20000 字符上限（当前 20001 字符），未保存/.test(err.message),
  )
  assert.equal(db.getTodo(tdOk.id).title, '满配卡', 'failed updateTodo did not partially write title')
  assert.equal(db.getTodo(tdOk.id).spec, exact20k)

  // 3. Legacy DB compatibility: pre-existing >20000 row does not break unrelated field updates, still rejects editing that field over cap
  const legacyOver = '旧'.repeat(20_500)
  db.db.prepare('UPDATE agents SET system_prompt = ? WHERE id = ?').run(legacyOver, agOk.id)
  db.db.prepare('UPDATE settings SET charter = ? WHERE id = 1').run(legacyOver)
  db.db.prepare('UPDATE todos SET spec = ? WHERE id = ?').run(legacyOver, tdOk.id)
  assert.equal(db.saveAgent({ id: agOk.id, description: 'compat-desc' }).description, 'compat-desc')
  assert.equal(db.getAgent(agOk.id).systemPrompt, legacyOver)
  assert.equal(db.updateSettings({ maxConcurrentBuilds: 4 }).maxConcurrentBuilds, 4)
  assert.equal(db.getSettings().charter, legacyOver)
  assert.equal(db.updateTodo(tdOk.id, { phase: 'building' }).phase, 'building')
  assert.equal(db.getTodo(tdOk.id).spec, legacyOver)
  assert.throws(() => db.saveAgent({ id: agOk.id, systemPrompt: over20001 }), /systemPrompt 超过 20000 字符上限/)
  assert.throws(() => db.updateSettings({ charter: over20001 }), /charter 超过 20000 字符上限/)
  assert.throws(() => db.updateTodo(tdOk.id, { spec: over20001 }), /spec 超过 20000 字符上限/)
  // Restore clean 20k before MCP/HTTP checks
  db.updateSettings({ charter: '正常章程' })

  // 4. MCP entry points (configure_agent, configure_chief, create_todo, update_todo) over real bridge
  const chiefTopic = db.createTopic({ title: '总管测试' })
  db.updateTopic(chiefTopic.id, { sessionId: 'chief-limit' })
  const bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log: quiet })
  await bridge.listen(0)
  defer(() => bridge.close())
  const mcpUrl = bridge.urlFor(bridge.issueToken({ sessionId: 'chief-limit', userId: 1, profile: 'default' }))
  const mcpCall = async (name, args) => {
    const res = await fetchBounded(mcpUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    return (await res.json()).result
  }

  const rAg = await mcpCall('configure_agent', { name: 'MCP超限', role: 'builder', system_prompt: over20001 })
  assert.equal(rAg.isError, true)
  assert.match(rAg.content[0].text, /systemPrompt 超过 20000 字符上限（当前 20001 字符），未保存/)
  assert.equal(db.findAgentByRef('MCP超限'), null)

  // configure_chief with valid system_prompt + over-limit charter must NOT partially update chief system_prompt
  const chiefBefore = db.getAgent(db.getSettings().chiefAgentId)
  const rChiefCharter = await mcpCall('configure_chief', { system_prompt: 'partial-write-forbidden', charter: over20001 })
  assert.equal(rChiefCharter.isError, true)
  assert.match(rChiefCharter.content[0].text, /charter 超过 20000 字符上限（当前 20001 字符），未保存/)
  assert.equal(db.getAgent(chiefBefore.id).systemPrompt, chiefBefore.systemPrompt, 'configure_chief must not partially write chief when charter is rejected')

  const rChiefSoul = await mcpCall('configure_chief', { system_prompt: over20001, max_concurrent_builds: 7 })
  assert.equal(rChiefSoul.isError, true)
  assert.match(rChiefSoul.content[0].text, /systemPrompt 超过 20000 字符上限（当前 20001 字符），未保存/)
  assert.equal(db.getSettings().maxConcurrentBuilds, 4, 'configure_chief must not update settings when system_prompt is rejected')

  const rCreateTd = await mcpCall('create_todo', { project_id: proj.id, title: 'MCP超限卡', spec: over20001 })
  assert.equal(rCreateTd.isError, true)
  assert.match(rCreateTd.content[0].text, /spec 超过 20000 字符上限（当前 20001 字符），未保存/)

  const rUpdateTd = await mcpCall('update_todo', { todo_id: tdOk.id, spec: over20001 })
  assert.equal(rUpdateTd.isError, true)
  assert.match(rUpdateTd.content[0].text, /spec 超过 20000 字符上限（当前 20001 字符），未保存/)

  // 5. HTTP RPC entry points over real standalone server return HTTP 400 + RPC_BAD_INPUT + readable error
  const server = createStandaloneServer({ core: engine, runtime, dataDir: root, log: quiet })
  const { port } = await server.listen(0, '127.0.0.1')
  defer(() => server.close())
  const postRpc = async (name, input) => {
    const res = await fetchBounded(`http://127.0.0.1:${port}/api/rpc/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input }),
    })
    return { status: res.status, body: await res.json() }
  }

  for (const [name, input, field] of [
    ['save-agent', { name: 'HTTP超限', role: 'builder', systemPrompt: over20001 }, 'systemPrompt'],
    ['save-settings', { charter: over20001 }, 'charter'],
    ['quick-configure-chief', { systemPrompt: 'http-partial-forbidden', charter: over20001 }, 'charter'],
    ['create-todo', { projectId: proj.id, title: 'HTTP超限卡', spec: over20001 }, 'spec'],
  ]) {
    const { status, body } = await postRpc(name, input)
    assert.equal(status, 400, `${name} returns HTTP 400`)
    assert.equal(body.ok, false, `${name} ok=false`)
    assert.equal(body.code, 'RPC_BAD_INPUT', `${name} code=RPC_BAD_INPUT`)
    assert.match(body.error, new RegExp(`${field} 超过 20000 字符上限（当前 20001 字符），未保存`), `${name} message`)
    // Frontend kernelFormat.fieldLimit matches this exact error shape in both zh and en without needing UI changes
    assert.equal(
      body.error,
      i18nZh['kernelFormat.fieldLimit'].replace('{id}', field).replace('{max}', '20000').replace('{count}', '20001'),
    )
    assert.ok(i18nEn['kernelFormat.fieldLimit'].includes('{id}') && i18nEn['kernelFormat.fieldLimit'].includes('{max}') && i18nEn['kernelFormat.fieldLimit'].includes('{count}'))
  }
  assert.equal(db.getAgent(chiefBefore.id).systemPrompt, chiefBefore.systemPrompt, 'HTTP quick-configure-chief left chief untouched')
})
