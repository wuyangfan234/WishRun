// @tier integration @area topics
// #86 简报写入侧软预算：BRIEF_SOFT_LIMITS / findOversizedBriefFields + update_topic_brief oversized 提示
// + 总管执行准则「话题简报要短」（#139 起 worker 改为「简报由总管维护」）。覆盖真实 createCoreEngine + createMcpBridge HTTP JSON-RPC 与真实会话 prompt。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  BRIEF_SOFT_LIMITS,
  MAX_BRIEF_TEXT_CHARS,
  clampBrief,
  findOversizedBriefFields,
} from '../src/core/diff-budget.mjs'
import {
  BRIEF_DISCIPLINE_RULE,
  REPLY_DISCIPLINE_HEADING,
  WORKER_BRIEF_RULE,
  buildChiefInstructions,
  buildWorkerPrompt,
} from '../src/core/prompts.mjs'
import {
  createCoreEngine,
  NATIVE_MCP_TOOL_NAMES,
  BRIEF_SOFT_LIMITS as INDEX_BRIEF_SOFT_LIMITS,
  findOversizedBriefFields as indexFindOversizedBriefFields,
} from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function createFakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  const ensure = (id, agent = 'hermes') => {
    if (!sessions.has(id)) sessions.set(id, { id, agent, running: false, messages: [] })
    return sessions.get(id)
  }
  return {
    runs,
    createSession({ agent = 'hermes' } = {}) {
      seq += 1
      const id = `sess-k86-${seq}`
      ensure(id, agent)
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      ensure(sessionId).running = true
      seq += 1
      const run = { sessionId, prompt: String(prompt), run_id: `run-k86-${seq}` }
      runs.push(run)
      return { run_id: run.run_id }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) {
      const s = sessions.get(id)
      if (s) s.running = false
      return { ok: true }
    },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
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

async function mcpCall(url, name, args, id = 1) {
  const body = await mcpPost(url, 'tools/call', { name, arguments: args }, id)
  const text = body.result?.content?.[0]?.text || ''
  return {
    isError: Boolean(body.result?.isError),
    text,
    data: body.result?.isError ? null : JSON.parse(text),
  }
}

test('#86 diff-budget: BRIEF_SOFT_LIMITS exported & frozen, clampBrief 2000/2001 hard cap unchanged, findOversizedBriefFields boundaries', () => {
  assert.equal(MAX_BRIEF_TEXT_CHARS, 2000, 'DB hard cap remains 2000')
  assert.equal(Object.isFrozen(BRIEF_SOFT_LIMITS), true)
  assert.equal(INDEX_BRIEF_SOFT_LIMITS, BRIEF_SOFT_LIMITS)
  assert.equal(indexFindOversizedBriefFields, findOversizedBriefFields)
  assert.deepEqual(BRIEF_SOFT_LIMITS, {
    goal: 200,
    progress: 400,
    next: 100,
    waitingOnYou: 2000,
    waitingTitle: 2000,
    waitingRecommendation: 2000,
    blocked: 2000,
  })

  // clampBrief hard cap boundary: 2000 untouched, 2001 clamped to 1999 + '…' (length 2000)
  const exact2000 = '字'.repeat(2000)
  const over2001 = '字'.repeat(2001)
  const clampedExact = clampBrief({
    goal: exact2000,
    progress: exact2000,
    next: exact2000,
    waitingOnYou: exact2000,
    waitingTitle: exact2000,
    waitingRecommendation: exact2000,
    blocked: exact2000,
  })
  for (const key of Object.keys(BRIEF_SOFT_LIMITS)) {
    assert.equal(clampedExact[key].length, 2000, `${key} at 2000 stays 2000`)
    assert.equal(clampedExact[key], exact2000, `${key} at 2000 is not truncated`)
  }

  const clampedOver = clampBrief({
    goal: over2001,
    progress: over2001,
    next: over2001,
    waitingOnYou: over2001,
    waitingTitle: over2001,
    waitingRecommendation: over2001,
    blocked: over2001,
  })
  for (const key of Object.keys(BRIEF_SOFT_LIMITS)) {
    assert.equal(clampedOver[key].length, 2000, `${key} at 2001 clamps to 2000`)
    assert.equal(clampedOver[key].endsWith('…'), true, `${key} at 2001 ends with ellipsis`)
    assert.equal(clampedOver[key].slice(0, 1999), '字'.repeat(1999))
  }

  // Soft-limit values above 200/400/100 but <= 2000 are NOT truncated by clampBrief
  const softExceed = {
    goal: 'g'.repeat(250),
    progress: 'p'.repeat(618),
    next: 'n'.repeat(150),
  }
  const clampedSoft = clampBrief(softExceed)
  assert.equal(clampedSoft.goal, softExceed.goal)
  assert.equal(clampedSoft.progress, softExceed.progress)
  assert.equal(clampedSoft.next, softExceed.next)

  // findOversizedBriefFields: exact thresholds -> []
  assert.deepEqual(findOversizedBriefFields(null), [])
  assert.deepEqual(findOversizedBriefFields({}), [])
  assert.deepEqual(
    findOversizedBriefFields({
      goal: 'g'.repeat(200),
      progress: 'p'.repeat(400),
      next: 'n'.repeat(100),
      waitingOnYou: 'w'.repeat(2000),
      waitingTitle: 't'.repeat(2000),
      waitingRecommendation: 'r'.repeat(2000),
      blocked: 'b'.repeat(2000),
      waitingOptions: ['A', 'B'],
    }),
    [],
  )

  // findOversizedBriefFields: threshold + 1 -> exact reports in canonical key order
  assert.deepEqual(
    findOversizedBriefFields({
      goal: 'g'.repeat(201),
      progress: 'p'.repeat(401),
      next: 'n'.repeat(101),
      waitingOnYou: 'w'.repeat(500),
      blocked: 'b'.repeat(2001),
    }),
    [
      { field: 'goal', chars: 201, suggested: 200 },
      { field: 'progress', chars: 401, suggested: 400 },
      { field: 'next', chars: 101, suggested: 100 },
      { field: 'blocked', chars: 2001, suggested: 2000 },
    ],
  )
})

test('#86 MCP update_topic_brief over real createMcpBridge: returns oversized hints without rejecting or mutating content; tool count stays 53', async () => {
  const root = makeTempRoot('ic-k86-mcp-')
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
  })
  const bridge = createMcpBridge({
    tools: engine.tools,
    makeRun: identity => ({ identity, signal: new AbortController().signal }),
    serverName: engine.mcpServerName,
    log: quiet,
  })

  try {
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53)
    assert.equal(engine.tools.size, 53)

    await bridge.listen(0)
    const token = bridge.issueToken({ sessionId: 'chief-k86', userId: 1, profile: 'default' })
    const url = bridge.urlFor(token)

    const listRes = await mcpPost(url, 'tools/list', {}, 1)
    assert.equal(listRes.result.tools.length, 53)
    const toolMeta = listRes.result.tools.find(t => t.name === 'update_topic_brief')
    assert.ok(toolMeta, 'update_topic_brief is registered')
    assert.match(toolMeta.description, /goal ≤200.*progress ≤400.*next ≤100/)

    const { topic } = await engine.dispatchRpc('create-topic', { title: 'k86 简报测试话题' })

    // 1. Compliant write -> oversized is present and empty []
    const okGoal = '目标：收敛简报写入侧软预算并加提示词纪律。'
    const okProgress = '已完成 diff-budget 常量与检测函数，进入 MCP 联调。'
    const okNext = '补齐单测与真会话取证，全绿后交付。'
    const compliant = await mcpCall(
      url,
      'update_topic_brief',
      { topic_id: topic.id, goal: okGoal, progress: okProgress, next: okNext },
      2,
    )
    assert.equal(compliant.isError, false, compliant.text)
    assert.equal(Object.hasOwn(compliant.data, 'oversized'), true, 'oversized key is never omitted')
    assert.deepEqual(compliant.data.oversized, [])
    assert.equal(compliant.data.topic.brief.goal, okGoal)
    assert.equal(compliant.data.topic.brief.progress, okProgress)
    assert.equal(compliant.data.topic.brief.next, okNext)

    // 2. Oversized write (realistic 618-char progress + 250-char goal + 120-char next; waiting_on_you 500 <= 2000)
    const longGoal = '目'.repeat(250)
    const longProgress = '进'.repeat(618)
    const longNext = '下'.repeat(120)
    const normalWaiting = '待'.repeat(500)
    const over = await mcpCall(
      url,
      'update_topic_brief',
      {
        topic_id: topic.id,
        goal: longGoal,
        progress: longProgress,
        next: longNext,
        waiting_on_you: normalWaiting,
      },
      3,
    )
    assert.equal(over.isError, false, 'soft budget must not reject writes')
    assert.deepEqual(over.data.oversized, [
      { field: 'goal', chars: 250, suggested: 200 },
      { field: 'progress', chars: 618, suggested: 400 },
      { field: 'next', chars: 120, suggested: 100 },
    ])
    // Content persisted verbatim (no truncation below 2000, no warning text injected into brief)
    const stored = engine.db.getTopic(topic.id).brief
    assert.equal(stored.goal, longGoal)
    assert.equal(stored.progress, longProgress)
    assert.equal(stored.next, longNext)
    assert.equal(stored.waitingOnYou, normalWaiting)
    assert.equal(Object.hasOwn(stored, 'oversized'), false, 'oversized metadata never leaks into DB brief_json')

    // 3. Partial update leaving oversized progress untouched still reports progress in oversized
    const partial = await mcpCall(
      url,
      'update_topic_brief',
      { topic_id: topic.id, goal: '精简后目标', next: '精简后下一步' },
      4,
    )
    assert.equal(partial.isError, false)
    assert.deepEqual(partial.data.oversized, [
      { field: 'progress', chars: 618, suggested: 400 },
    ])

    // 4. Hard-cap overflow (>2000): still succeeds, oversized reports raw chars, DB stays clamped to 2000
    const hugeBlocked = '阻'.repeat(2005)
    const hardOver = await mcpCall(
      url,
      'update_topic_brief',
      { topic_id: topic.id, progress: '精简进展', blocked: hugeBlocked },
      5,
    )
    assert.equal(hardOver.isError, false)
    assert.deepEqual(hardOver.data.oversized, [
      { field: 'blocked', chars: 2005, suggested: 2000 },
    ])
    const storedAfterHard = engine.db.getTopic(topic.id).brief
    assert.equal(storedAfterHard.blocked.length, 2000)
    assert.equal(storedAfterHard.blocked.endsWith('…'), true)

    // 5. Self-correction back within limits -> oversized returns []
    const fixed = await mcpCall(
      url,
      'update_topic_brief',
      { topic_id: topic.id, blocked: '' },
      6,
    )
    assert.equal(fixed.isError, false)
    assert.deepEqual(fixed.data.oversized, [])

    // 6. Missing topic still errors
    const missing = await mcpCall(url, 'update_topic_brief', { topic_id: 'topic-nope', goal: 'x' }, 7)
    assert.equal(missing.isError, true)
  } finally {
    await bridge.close()
    engine.dispose?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#86 prompts: Chief and Worker prompts carry the brief-length discipline rule (pure builders + real session launch)', async () => {
  // Pure function checks
  const chiefText = buildChiefInstructions({
    settings: { chiefReplyMaxChars: 1200, charter: '工作台章程' },
    topic: { id: 'topic-1', title: '简报纪律测试' },
  })
  const chiefRulesIdx = chiefText.indexOf('执行准则：')
  const chiefBriefIdx = chiefText.indexOf(BRIEF_DISCIPLINE_RULE)
  const replyHeadingIdx = chiefText.indexOf(REPLY_DISCIPLINE_HEADING)
  assert.ok(chiefRulesIdx >= 0 && chiefBriefIdx > chiefRulesIdx && replyHeadingIdx > chiefBriefIdx, 'Chief rule sits inside 执行准则 before 回复长度纪律')
  assert.match(chiefText, /话题简报要短.*goal ≤200 字.*progress ≤400 字.*next ≤100 字.*save_document/)
  // #437: the limits say how long, this says when.
  assert.match(BRIEF_DISCIPLINE_RULE, /仅在目标、阶段、关键进展或待拍板项发生实质变化时更新，例行汇报或无变化不更新/)

  // #139: update_topic_brief is Chief-only, so worker prompts carry WORKER_BRIEF_RULE instead of the brief rule.
  for (const kind of ['code', 'research', 'content', 'deploy', 'ops']) {
    const workerText = buildWorkerPrompt({
      todo: { number: 86, title: '简报软预算', kind, projectId: 'p1', worktreePath: kind === 'code' ? '/tmp/wt' : '' },
      project: { id: 'p1', name: 'infinite-code', defaultBranch: 'main', testCommand: 'npm test' },
    })
    const disciplineIdx = workerText.indexOf('## 执行纪律')
    const workerBriefIdx = workerText.indexOf(WORKER_BRIEF_RULE)
    assert.ok(disciplineIdx >= 0 && workerBriefIdx > disciplineIdx, `worker (${kind}) brief note sits under ## 执行纪律`)
    assert.equal(workerText.includes(BRIEF_DISCIPLINE_RULE), false, `worker (${kind}) is not told to call update_topic_brief`)
  }
  const planPrompt = buildWorkerPrompt({
    todo: { number: 86, title: '方案模式', kind: 'code', projectId: 'p1' },
    project: { id: 'p1', name: 'infinite-code' },
    withPlan: true,
  })
  assert.ok(planPrompt.includes(WORKER_BRIEF_RULE), 'plan mode worker prompt carries the worker brief note')
  assert.equal(planPrompt.includes(BRIEF_DISCIPLINE_RULE), false, 'plan mode worker prompt drops the Chief brief rule')

  // Real session launch checks via createCoreEngine: Chief turn + Worker build turn
  const root = makeTempRoot('ic-k86-prompt-')
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
  })
  try {
    const { project } = await engine.dispatchRpc('add-project', { name: 'k86-proj' })
    const { topic } = await engine.dispatchRpc('create-topic', { title: 'k86 真会话取证', projectId: project.id })

    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '核对简报规则' })
    const chiefRun = runtime.runs.at(-1)
    assert.ok(chiefRun, 'Chief session started')
    assert.ok(chiefRun.prompt.includes(BRIEF_DISCIPLINE_RULE), 'real Chief session prompt includes brief rule')

    const { todo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      topicId: topic.id,
      title: '调研简报现状',
      kind: 'research',
      spec: '检查话题简报长度分布',
    })
    await engine.orchestrator.startBuild({ todoId: todo.id })
    const workerRun = runtime.runs.at(-1)
    assert.ok(workerRun && workerRun.run_id !== chiefRun.run_id, 'Worker session started')
    assert.ok(workerRun.prompt.includes(WORKER_BRIEF_RULE), 'real Worker session prompt carries the worker brief note')
    assert.equal(workerRun.prompt.includes(BRIEF_DISCIPLINE_RULE), false, 'real Worker session prompt is not told to call update_topic_brief')
  } finally {
    engine.dispose?.()
    rmSync(root, { recursive: true, force: true })
  }
})
