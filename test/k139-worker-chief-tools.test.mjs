// @tier integration @area todos cards knowledge
// #139 执行者提示词与总管写工具 ACL 对齐：buildWorkerPrompt 不再要求执行者调用 update_topic_brief，
// 也不出现其它执行者调不了的总管写工具指令；总管提示词保留简报纪律；update_topic_brief 仍仅总管可写。
// 总管写工具集合从真实 registerNativeMcpTools 的权限守卫推导（卡片会话调用即「无权调用总管写工具」），不手抄清单。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import * as prompts from '../src/core/prompts.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const { BRIEF_DISCIPLINE_RULE, buildChiefInstructions, buildFollowUpPrompt, buildReviewPrompt, buildWorkerPrompt } = prompts
// Namespace lookup keeps the leak assertions below meaningful (not an import error) on code without the export.
const WORKER_BRIEF_RULE = prompts.WORKER_BRIEF_RULE || ''
const CHIEF_ONLY_ERROR = /无权调用总管写工具/
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function createFakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  const ensure = id => {
    if (!sessions.has(id)) sessions.set(id, { id, agent: 'hermes', running: false, messages: [] })
    return sessions.get(id)
  }
  return {
    runs,
    createSession() {
      seq += 1
      const id = `sess-k139-${seq}`
      ensure(id)
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      ensure(sessionId).running = true
      seq += 1
      const run = { sessionId, prompt: String(prompt), run_id: `run-k139-${seq}` }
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

async function mcpCall(url, name, args, id = 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  return { isError: Boolean(body.result?.isError), text: body.result?.content?.[0]?.text || '' }
}

/** Chief-only write tools = non-readOnly tools whose ACL rejects a card session before execute runs. */
async function deriveChiefOnlyTools(tools, cardSessionId) {
  const chiefOnly = []
  const workerWritable = []
  for (const [name, tool] of tools) {
    if (tool.readOnly) continue
    const res = await tool.execute({}, { identity: { sessionId: cardSessionId } })
    if (!res.ok && CHIEF_ONLY_ERROR.test(res.error || '')) chiefOnly.push(name)
    else workerWritable.push(name)
  }
  return { chiefOnly, workerWritable }
}

// Every card-session prompt the worker or reviewer can receive. Inputs carry no free text so only builder wording is scanned.
const todoBase = { id: 'td-k139', number: 139, title: '提示词与 ACL 对齐', projectId: 'p1' }
const repoProject = { id: 'p1', name: 'infinite-code', defaultBranch: 'main', testCommand: 'npm test', repoPath: '/repo' }
const WORKER_PROMPT_CASES = [
  ...['code', 'research', 'content', 'question', 'deploy', 'ops'].map(kind => [kind, {
    todo: { ...todoBase, kind, worktreePath: kind === 'code' ? '/wt' : '', branchName: kind === 'code' ? 'ic/139' : '' },
    project: repoProject,
    memoryToken: 'mct.demo',
  }]),
  ['plan', { todo: { ...todoBase, kind: 'code' }, project: repoProject, withPlan: true }],
  ['workspace', { todo: { ...todoBase, kind: 'code' }, project: { id: 'p1', name: 'ws', mode: 'workspace', repoPath: '/ws' } }],
  ['workspace-plan', { todo: { ...todoBase, kind: 'code' }, project: { id: 'p1', name: 'ws', mode: 'workspace', repoPath: '/ws' }, withPlan: true }],
  ['repo-readonly', { todo: { ...todoBase, kind: 'research' }, project: repoProject, selfServe: { mode: 'repo-readonly', inboxDir: '/inbox' } }],
  ['adhoc', {
    todo: { ...todoBase, kind: 'content', deliverable: { workspaceDir: '/adhoc/139' } },
    project: { id: 'p1', name: 'adhoc', mode: 'workspace', systemKey: 'adhoc', repoPath: '/adhoc' },
  }],
]

function leakedChiefTools(text, chiefOnly) {
  // The worker brief note names update_topic_brief only to say it is not callable; that sentence is the sole allowed mention.
  const scrubbed = WORKER_BRIEF_RULE ? text.split(WORKER_BRIEF_RULE).join('') : text
  return chiefOnly.filter(name => new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(scrubbed))
}

test('#139 worker/plan/review/follow-up prompts never instruct Chief-only write tools; Chief keeps the brief rule', async () => {
  const root = makeTempRoot('ic-k139-acl-')
  const engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'),
    runtime: createFakeRuntime(), adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet,
  })
  try {
    const { project } = await engine.dispatchRpc('add-project', { name: 'k139-acl' })
    const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'ACL 探针', kind: 'research', spec: 'x' })
    engine.db.updateTodo(todo.id, { sessionId: 'sess-k139-card' })
    const { chiefOnly, workerWritable } = await deriveChiefOnlyTools(engine.tools, 'sess-k139-card')

    // Sanity on the derived map: the topic tools are Chief-only, the documented worker tools are not.
    for (const name of ['update_topic_brief', 'rename_topic', 'set_topic_project', 'run_build', 'merge_build']) {
      assert.ok(chiefOnly.includes(name), `${name} should be Chief-only, derived=${chiefOnly.join(',')}`)
    }
    for (const name of ['ask_user', 'save_document', 'manage_memory', 'propose_memory', 'update_todo_progress']) {
      assert.ok(workerWritable.includes(name), `${name} should stay callable from card sessions`)
    }

    // Behavioural checks first, so the old code fails on the instruction itself rather than on the missing export.
    for (const [label, input] of WORKER_PROMPT_CASES) {
      const text = buildWorkerPrompt(input)
      assert.equal(text.includes(BRIEF_DISCIPLINE_RULE), false, `worker (${label}) still carries the Chief brief rule`)
      assert.doesNotMatch(text, /调用 `update_topic_brief` 时/, `worker (${label}) is told to call update_topic_brief`)
      assert.deepEqual(leakedChiefTools(text, chiefOnly), [], `worker (${label}) mentions Chief-only write tools`)
    }

    assert.ok(WORKER_BRIEF_RULE, 'prompts.mjs exports WORKER_BRIEF_RULE')
    assert.match(WORKER_BRIEF_RULE, /话题简报由总管维护.*无需也无权调用 `update_topic_brief`.*最终回复.*`save_document`/)
    for (const [label, input] of WORKER_PROMPT_CASES) {
      const text = buildWorkerPrompt(input)
      const discipline = text.slice(text.indexOf('## 执行纪律'))
      assert.ok(discipline.includes(WORKER_BRIEF_RULE), `worker (${label}) states that the Chief maintains the brief`)
    }

    // Reviewer and rework turns also run in card sessions (todos.review_session_id / session_id).
    const review = buildReviewPrompt({ todo: { ...todoBase, kind: 'code' }, project: repoProject, headSha: 'abc' })
    const followUp = buildFollowUpPrompt({ todo: { ...todoBase, kind: 'code' }, project: repoProject, note: '补测试' })
    assert.deepEqual(leakedChiefTools(review, chiefOnly), [], 'review prompt mentions Chief-only write tools')
    assert.deepEqual(leakedChiefTools(followUp, chiefOnly), [], 'follow-up prompt mentions Chief-only write tools')

    // Chief side: brief discipline stays, the worker note does not replace it.
    const chief = buildChiefInstructions({ settings: { chiefReplyMaxChars: 1200 }, topic: { id: 'topic-1', title: 't' } })
    assert.ok(chief.includes(BRIEF_DISCIPLINE_RULE), 'Chief instructions keep the brief discipline rule')
    assert.equal(chief.includes(WORKER_BRIEF_RULE), false, 'Chief instructions do not get the worker note')
    assert.ok(chief.includes('`update_topic_brief`'))
  } finally {
    engine.dispose?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#139 real sessions over createMcpBridge: worker prompt has no brief instruction, worker update_topic_brief denied, Chief allowed', async () => {
  const root = makeTempRoot('ic-k139-real-')
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'),
    runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet,
  })
  const bridge = createMcpBridge({
    tools: engine.tools,
    makeRun: identity => ({ identity, signal: new AbortController().signal }),
    serverName: engine.mcpServerName,
    log: quiet,
  })
  try {
    await bridge.listen(0)
    const { project } = await engine.dispatchRpc('add-project', { name: 'k139-real' })
    const { topic } = await engine.dispatchRpc('create-topic', { title: 'k139 真会话', projectId: project.id })

    await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '核对简报权限' })
    const chiefRun = runtime.runs.at(-1)
    assert.ok(chiefRun?.prompt.includes(BRIEF_DISCIPLINE_RULE), 'real Chief session prompt keeps the brief rule')

    const { todo } = await engine.orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: '调研简报权限', kind: 'research', spec: '只读核对',
    })
    await engine.orchestrator.startBuild({ todoId: todo.id })
    const workerRun = runtime.runs.at(-1)
    assert.ok(workerRun && workerRun.sessionId !== chiefRun.sessionId, 'worker session started')
    assert.equal(engine.db.getTodo(todo.id).sessionId, workerRun.sessionId, 'worker session is bound to the card')
    assert.equal(workerRun.prompt.includes(BRIEF_DISCIPLINE_RULE), false, 'real worker prompt is not told to call update_topic_brief')
    assert.ok(workerRun.prompt.includes(WORKER_BRIEF_RULE), 'real worker prompt says the Chief maintains the brief')

    const workerUrl = bridge.urlFor(bridge.issueToken({ sessionId: workerRun.sessionId }))
    const chiefUrl = bridge.urlFor(bridge.issueToken({ sessionId: chiefRun.sessionId }))

    const denied = await mcpCall(workerUrl, 'update_topic_brief', { topic_id: topic.id, goal: '执行者越权写简报' }, 1)
    assert.equal(denied.isError, true)
    assert.match(denied.text, /权限不足：任务卡执行\/审查会话无权调用总管写工具 update_topic_brief/)
    assert.notEqual(engine.db.getTopic(topic.id).brief?.goal, '执行者越权写简报', 'denied call must not write the brief')

    const allowed = await mcpCall(chiefUrl, 'update_topic_brief', { topic_id: topic.id, goal: '总管写简报' }, 2)
    assert.equal(allowed.isError, false, allowed.text)
    assert.equal(engine.db.getTopic(topic.id).brief.goal, '总管写简报')

    // The worker's documented reporting path stays open.
    const doc = await mcpCall(workerUrl, 'save_document', { title: 'k139 进展', content: '执行者用文档汇报' }, 3)
    assert.equal(doc.isError, false, doc.text)
  } finally {
    await bridge.close()
    engine.dispose?.()
    rmSync(root, { recursive: true, force: true })
  }
})
