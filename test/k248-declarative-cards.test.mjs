// @tier integration @area cards
// #248 (OPT-1 Slice 1): Declarative Decision/Delivery Cards backend protocol,
// backward-compatible ask_user multi-question extension, and host-authoritative delivery snapshot aggregation.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CARD_KINDS,
  CARD_RISK_DIMENSIONS,
  CARD_STATUSES,
  NATIVE_MCP_TOOL_NAMES,
  createCoreEngine,
  gitExec,
  normalizeCardInput,
  openCoreDb,
} from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evaluatePermissionPolicy, REVIEWER_KERNEL_MCP_READ_TOOLS } from '../src/harness/acp/adapter.mjs'
import { buildChiefInstructions, buildFollowUpPrompt, buildReviewPrompt, buildWorkerPrompt } from '../src/core/prompts.mjs'
import { ERROR_CODES } from '../src/shared/errors.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
)

async function mcpCall(url, name, args, id = 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  const text = body.result?.content?.[0]?.text || ''
  let parsed = null
  try { parsed = JSON.parse(text) } catch {}
  return { isError: Boolean(body.result?.isError), text, parsed }
}

async function rpcPost(baseUrl, name, input = {}) {
  const res = await fetch(`${baseUrl}/api/rpc/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input }),
  })
  const body = await res.json()
  return { status: res.status, body }
}

function createFakeRuntime() {
  const sessions = new Map()
  const contexts = new Map()
  const runs = []
  let seq = 0
  return {
    runs,
    setContext(sessionId, ctx) { contexts.set(sessionId, ctx) },
    getSessionContext: id => contexts.get(id) || null,
    createSession({ agent = 'hermes' } = {}) {
      seq += 1
      const id = `sess-k248-${seq}`
      sessions.set(id, { id, agent, running: false, messages: [] })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      if (!sessions.has(sessionId)) sessions.set(sessionId, { id: sessionId, agent: 'hermes', running: false, messages: [] })
      sessions.get(sessionId).running = true
      seq += 1
      const runId = `run-k248-${seq}`
      runs.push({ sessionId, prompt: String(prompt), runId })
      return { run_id: runId }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) {
      const s = sessions.get(id)
      if (s) s.running = false
      return { ok: true }
    },
    messages: id => ({ messages: sessions.get(id)?.messages || [], total: (sessions.get(id)?.messages || []).length }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

function seedAttachment(db, dataDir, id, { mime = 'image/png', originalName = 'shot.png', buf = ONE_PX_PNG, width = 1, height = 1 } = {}) {
  const dir = join(dataDir, 'attachments')
  mkdirSync(dir, { recursive: true })
  const relPath = `${id}-${originalName}`
  writeFileSync(join(dir, relPath), buf)
  const sha256 = createHash('sha256').update(buf).update(id).digest('hex')
  return db.createAttachment({
    id,
    originalName,
    mime,
    size: buf.length,
    sha256,
    width,
    height,
    relPath,
    scope: 'todo',
  })
}

async function initTempGitRepo(baseDir) {
  const repoDir = join(baseDir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@example.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test CI'], { cwd: repoDir })
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  mkdirSync(join(repoDir, 'assets'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const value = 1\n')
  writeFileSync(join(repoDir, 'package-lock.json'), '{"name":"demo","lockfileVersion":3}\n')
  writeFileSync(join(repoDir, 'assets', 'after.png'), ONE_PX_PNG)
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'initial'], { cwd: repoDir })
  return repoDir
}

test('#248-1 纯声明式 JSON Schema：拦截 HTML/JS/CSS/iframe、预选选项、关闭手写兜底、伪造 facts、非法风险/证据', () => {
  assert.deepEqual([...CARD_KINDS], ['decision', 'delivery', 'plan', 'note'])
  assert.deepEqual([...CARD_STATUSES], ['open', 'put_aside', 'resolved', 'declined'])
  assert.equal(CARD_RISK_DIMENSIONS.length, 7)

  // Forbidden HTML / JS / CSS / iframe fields rejected at top level and nested levels.
  for (const badPayload of [
    { title: 't', html: '<div>hi</div>' },
    { title: 't', iframe: 'https://example.com' },
    { title: 't', script: 'alert(1)' },
    { title: 't', style: 'body{color:red}' },
    { title: 't', component: 'CustomWidget' },
    { title: 't', questions: [{ id: 'q1', prompt: 'p', rawHtml: '<script>' }] },
    { title: 't', options: [{ id: 'a', label: 'A', srcdoc: '<p>x</p>' }] },
    { title: 't', evidence: [{ kind: 'attachment', attachmentId: 'att-00000001', onclick: 'evil()' }] },
  ]) {
    assert.throws(
      () => normalizeCardInput(badPayload),
      err => err.code === 'CARD_SCHEMA_INVALID' && err.status === 400,
      `must reject forbidden markup field: ${JSON.stringify(badPayload)}`,
    )
  }

  // Caller-supplied `facts` is always rejected (host-authoritative only).
  assert.throws(
    () => normalizeCardInput({ kind: 'delivery', title: '交付', facts: { testGate: { passed: true } } }),
    err => err.code === 'CARD_SCHEMA_INVALID' && /facts/.test(err.message),
  )

  // Preselection is strictly forbidden; recommended / default / asBuilt are markers only.
  for (const preKey of ['selected', 'preselected', 'checked', 'defaultSelected']) {
    assert.throws(
      () => normalizeCardInput({ title: '决策', options: [{ id: 'a', label: 'A', [preKey]: true }] }),
      err => err.code === 'CARD_SCHEMA_INVALID' && /预选/.test(err.message),
    )
  }
  const okMarkers = normalizeCardInput({
    title: '技术选型',
    options: [
      { id: 'a', label: '方案 A', pro: '简单', con: '功能少', recommended: true },
      { id: 'b', label: '方案 B', default: true, as_built: true },
    ],
  })
  assert.equal(okMarkers.questions.length, 1)
  assert.equal(okMarkers.questions[0].allowCustom, true)
  assert.equal(okMarkers.questions[0].options[0].recommended, true)
  assert.equal(okMarkers.questions[0].options[0].pro, '简单')
  assert.equal(okMarkers.questions[0].options[0].con, '功能少')
  assert.equal(okMarkers.questions[0].options[1].default, true)
  assert.equal(okMarkers.questions[0].options[1].asBuilt, true)
  assert.equal('selected' in okMarkers.questions[0].options[0], false)

  // Disabling inline custom fallback is rejected.
  assert.throws(
    () => normalizeCardInput({
      title: '多题',
      questions: [{ id: 'q1', prompt: '第一题', allow_custom: false, options: [{ id: 'a', label: 'A' }] }],
    }),
    err => err.code === 'CARD_SCHEMA_INVALID' && /手写兜底/.test(err.message),
  )

  // 7-dimension risk validation: accepts valid dimensions (including snake_case alias), rejects score/unknown/>100 chars.
  const okRisk = normalizeCardInput({
    title: '风险自评',
    risk: {
      blast_radius: { level: 'medium', reason: '仅影响卡片协议后端与只读聚合接口' },
      undo: { level: 'low', reason: '纯增量表迁移，可一键回退' },
      dependencies: { level: 'low', reason: '零第三方运行依赖' },
    },
  })
  assert.deepEqual(okRisk.risk, {
    dimensions: {
      blastRadius: { level: 'medium', reason: '仅影响卡片协议后端与只读聚合接口' },
      undo: { level: 'low', reason: '纯增量表迁移，可一键回退' },
      dependencies: { level: 'low', reason: '零第三方运行依赖' },
    },
  })
  assert.throws(
    () => normalizeCardInput({ title: 'r', risk: { blastRadius: { level: 'low', reason: 'ok' }, totalScore: 3 } }),
    err => err.code === 'CARD_SCHEMA_INVALID' && /总分/.test(err.message),
  )
  assert.throws(
    () => normalizeCardInput({ title: 'r', risk: { unknownDim: { level: 'low', reason: 'ok' } } }),
    err => err.code === 'CARD_SCHEMA_INVALID',
  )
  assert.throws(
    () => normalizeCardInput({ title: 'r', risk: { undo: { level: 'extreme', reason: 'ok' } } }),
    err => err.code === 'CARD_SCHEMA_INVALID',
  )
  assert.throws(
    () => normalizeCardInput({ title: 'r', risk: { undo: { level: 'low', reason: 'x'.repeat(101) } } }),
    err => err.code === 'CARD_SCHEMA_INVALID' && /100/.test(err.message),
  )

  // Evidence validation: safe internal refs pass; javascript:/external/traversal/svg rejected.
  const okEv = normalizeCardInput({
    title: '证据卡',
    evidence: [
      { kind: 'attachment', attachment_id: 'att-00000002', label: '新截图', role: 'after' },
      { kind: 'document', document_id: 'doc-00000000', label: '架构报告' },
      { kind: 'before_after', after: { kind: 'repo_image', path: 'assets/after.png' }, label: '新增视图' },
    ],
  }, { defaultProjectId: 'proj-demo' })
  assert.equal(okEv.evidence.length, 3)
  assert.equal(okEv.evidence[2].isNew, true)
  assert.equal(okEv.evidence[2].before, null)
  assert.equal(okEv.evidence[2].after.url, '/api/projects/proj-demo/image?path=assets%2Fafter.png')

  for (const badEv of [
    { kind: 'attachment', url: 'javascript:alert(1)' },
    { kind: 'attachment', url: 'https://evil.example/a.png' },
    { kind: 'attachment', url: 'data:text/html,<script>alert(1)</script>' },
    { kind: 'repo_image', path: '../secrets/key.png' },
    { kind: 'repo_image', path: '/etc/passwd.png' },
    { kind: 'repo_image', path: 'assets/xss.svg' },
  ]) {
    assert.throws(
      () => normalizeCardInput({ title: 'bad', evidence: [badEv] }),
      err => err.code === 'CARD_SCHEMA_INVALID',
      `must reject unsafe evidence: ${JSON.stringify(badEv)}`,
    )
  }
})

test('#248-2 旧库向后兼容迁移、持久化重开、级联清理与过期文档引用保护', t => {
  const { root } = tempDir(t, 'ic-k248-db-')
  const dataDir = join(root, 'data')

  // Simulate a pre-#248 legacy DB without `cards` / `card_observations`, containing legacy question & waiting rows.
  let db = openCoreDb({ dataDir })
  const proj = db.createProject({ name: 'legacy-proj', repoPath: root })
  const topic = db.createTopic({ projectId: proj.id, title: '旧话题' })
  const todo = db.createTodo({ projectId: proj.id, topicId: topic.id, title: '旧卡片', kind: 'research' })
  db.updateTodo(todo.id, {
    phase: 'confirm',
    question: { title: '旧问题', why: '历史原因', options: [{ id: 'opt-1', label: '继续' }], askedAt: 1000, answeredAt: 0 },
  })
  db.updateTopic(topic.id, {
    waiting: { title: '旧话题等待', options: [{ id: 'a', label: 'A', recommended: true }], askedAt: 1000, answeredAt: 0 },
  })
  db.db.exec('DROP TABLE card_observations; DROP TABLE cards;')
  assert.equal(db.listTables().includes('cards'), false)
  db.close()

  // Reopen with current code: idempotent migration creates cards + card_observations and preserves legacy rows.
  db = openCoreDb({ dataDir })
  try {
    assert.ok(db.listTables().includes('cards'))
    assert.ok(db.listTables().includes('card_observations'))
    assert.equal(db.getTodo(todo.id).question.title, '旧问题')
    assert.equal(db.getTopic(topic.id).waiting.title, '旧话题等待')

    // Expired report document referenced in an open card must be protected by retention cleanup!
    const oldTs = Date.now() - 45 * 86400 * 1000
    const protectedDoc = db.saveDocument({ projectId: proj.id, title: '证据报告', kind: 'report', content: 'old evidence' })
    const orphanDoc = db.saveDocument({ projectId: proj.id, title: '无引用旧报告', kind: 'report', content: 'expired' })
    db.db.prepare('UPDATE documents SET created_at = ?, updated_at = ? WHERE id IN (?, ?)').run(oldTs, oldTs, protectedDoc.id, orphanDoc.id)
    const refCard = db.createCard({
      kind: 'note',
      projectId: proj.id,
      topicId: topic.id,
      todoId: todo.id,
      title: '引用证据文档的卡',
      evidence: [{ kind: 'document', documentId: protectedDoc.id, url: `/api/documents/${protectedDoc.id}` }],
    })
    const cleanup = db.runRetentionCleanup({ retentionDays: 30 })
    assert.ok(db.getDocument(protectedDoc.id), 'document cited by open card is protected from retention deletion')
    assert.ok(!db.getDocument(orphanDoc.id), 'unreferenced expired report is cleaned')
    assert.ok(cleanup.documentsDeleted >= 1)

    // Delete topic deletes topic-only cards while keeping todo-bound cards.
    const topicOnlyCard = db.createCard({ kind: 'decision', projectId: proj.id, topicId: topic.id, todoId: '', title: '话题专属卡' })
    db.deleteTopic(topic.id)
    assert.equal(db.getCard(topicOnlyCard.id), null)
    assert.equal(db.listCardObservations(topicOnlyCard.id).length, 0)
    assert.ok(db.getCard(refCard.id), 'todo-bound card survives topic deletion')

    // Delete todo cascades its cards and observations.
    const todoDel = db.deleteTodoCascade(todo.id)
    assert.equal(todoDel.deleted, true)
    assert.equal(todoDel.cascade.cards, 1)
    assert.ok(todoDel.cascade.card_observations >= 1)
    assert.equal(db.getCard(refCard.id), null)
    assert.equal(db.listCardObservations(refCard.id).length, 0)

    // Delete project cascades remaining project cards and observations.
    const projCard = db.createCard({ kind: 'note', projectId: proj.id, title: '项目说明卡' })
    const preview = db.countProjectCascade(proj.id)
    assert.equal(preview.children.cards, 1)
    const projDel = db.deleteProjectCascade(proj.id)
    assert.equal(projDel.deleted, true)
    assert.equal(projDel.children.cards, 1)
    assert.equal(db.getCard(projCard.id), null)
  } finally {
    db.close()
  }
})

test('#248-3 ask_user 向后兼容 + 多题/取舍/推荐不预选/行内手写兜底/Put aside/Reopen/Decline/offer_id 陈旧拦截', async t => {
  const { root } = tempDir(t, 'ic-k248-flow-')
  const dataDir = join(root, 'data')
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({ dataDir, workspaceDir: root, runtime, adapters: new Map(), log: quiet })
  const bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
  const web = createStandaloneServer({ core: engine, runtime, log: quiet })
  t.after(async () => {
    await web.close()
    await bridge.close()
    await engine.dispose()
  })

  await bridge.listen(0)
  const { port } = await web.listen(0)
  const baseUrl = `http://127.0.0.1:${port}`

  const { project } = await engine.dispatchRpc('add-project', { name: 'deck-demo', repoPath: root })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '架构拍板', projectId: project.id })
  const chiefSid = 'sess-chief-k248'
  engine.db.updateTopic(topic.id, { sessionId: chiefSid })
  runtime.setContext(chiefSid, { role: 'chief', topicId: topic.id })
  const chiefUrl = bridge.urlFor(bridge.issueToken({ sessionId: chiefSid }))

  // A. Legacy single-question ask_user on a todo + legacy answer_question compatibility.
  const { todo: legacyTodo } = await engine.orchestrator.createTodo({
    projectId: project.id, topicId: topic.id, title: '旧契约兼容卡', kind: 'research',
  })
  const wSess1 = runtime.createSession()
  engine.db.updateTodo(legacyTodo.id, { sessionId: wSess1.id, agentId: 'agent-builder', phase: 'building' })
  runtime.setContext(wSess1.id, { role: 'builder', todoId: legacyTodo.id })
  const worker1Url = bridge.urlFor(bridge.issueToken({ sessionId: wSess1.id }))

  const legacyAsk = await mcpCall(worker1Url, 'ask_user', {
    todo_id: legacyTodo.id,
    title: '保留旧行为？',
    why: '兼容性验证',
    recommendation: '推荐保留',
    options: ['保留', { id: 'skip', label: '跳过', recommended: true }],
  }, 1)
  assert.equal(legacyAsk.isError, false, legacyAsk.text)
  const legacyState = engine.db.getTodo(legacyTodo.id)
  assert.equal(legacyState.phase, 'confirm')
  assert.equal(legacyState.question.title, '保留旧行为？')
  assert.equal(legacyState.question.options[0].id, 'opt-1')
  assert.equal(legacyState.question.options[1].id, 'skip')
  assert.equal(legacyState.question.options[1].recommended, true)
  assert.ok(legacyState.question.cardId)
  assert.ok(legacyState.question.offerId)
  assert.ok(legacyState.question.lifecycleId)

  // todo-action answer_question answers a plain single question and closes its card. #351: like an extended card, it has
  // to name the offer it answers, through the RPC and in the kernel alike.
  const legacyInput = { todoId: legacyTodo.id, action: 'answer_question', optionId: 'opt-1', note: '保持一致' }
  const noOffer = await rpcPost(baseUrl, 'todo-action', legacyInput)
  assert.deepEqual([noOffer.status, noOffer.body.code], [400, ERROR_CODES.CARD_SCHEMA_INVALID])
  await assert.rejects(engine.orchestrator.answerQuestion({ todoId: legacyTodo.id, optionId: 'opt-1' }), { code: ERROR_CODES.CARD_SCHEMA_INVALID })
  assert.deepEqual([engine.db.getTodo(legacyTodo.id).phase, engine.db.getCard(legacyState.question.cardId).status], ['confirm', 'open'])
  const legacyAnswer = await rpcPost(baseUrl, 'todo-action', { ...legacyInput, offerId: legacyState.question.offerId })
  assert.equal(legacyAnswer.status, 200)
  const afterLegacy = engine.db.getTodo(legacyTodo.id)
  assert.equal(afterLegacy.question.answeredOptionId, 'opt-1')
  assert.equal(afterLegacy.question.answeredText, '选择: opt-1；保持一致')
  assert.equal(engine.db.getCard(legacyState.question.cardId).status, 'resolved')

  // B. Extended multi-question ask_user + revision rotates offerId + stale offer rejected (409) + Put aside / Reopen + handwritten fallback!
  const att = seedAttachment(engine.db, dataDir, 'att-k248shot1')
  const doc = engine.db.saveDocument({
    projectId: project.id,
    topicId: topic.id,
    title: '调研全文',
    kind: 'report',
    content: `详情 ![示意图](/api/attachments/${att.id})`,
  })
  const { todo: multiTodo } = await engine.orchestrator.createTodo({
    projectId: project.id, topicId: topic.id, title: '多题决策卡', kind: 'research',
  })
  const wSess2 = runtime.createSession()
  engine.db.updateTodo(multiTodo.id, { sessionId: wSess2.id, agentId: 'agent-builder', phase: 'building' })
  runtime.setContext(wSess2.id, { role: 'builder', todoId: multiTodo.id })
  const worker2Url = bridge.urlFor(bridge.issueToken({ sessionId: wSess2.id }))

  const askV1 = await mcpCall(worker2Url, 'ask_user', {
    todo_id: multiTodo.id,
    title: 'OPT-1 方案确认 v1',
    why: '需要两道架构拍板',
    questions: [
      {
        id: 'd1',
        prompt: '技术形态选择',
        options: [
          { id: 'a', label: 'A 声明式卡片叠', pro: '安全且轻快', con: '无任意 HTML', recommended: true },
          { id: 'b', label: 'B 轻量弹窗', pro: '改动小', con: '交互弱', default: true },
        ],
      },
      {
        id: 'd2',
        prompt: '合入默认节奏',
        multi_select: true,
        options: [
          { id: 'auto', label: '纯后端自动合入', recommended: true },
          { id: 'ui', label: 'UI 改图停卡确认' },
        ],
      },
    ],
    evidence: [
      { kind: 'attachment', attachment_id: att.id, label: '示意图' },
      { kind: 'document', document_id: doc.id, label: '架构调研' },
    ],
    risk: {
      blastRadius: { level: 'medium', reason: '新增协议表与 API，兼容旧接口' },
      undo: { level: 'low', reason: '增量结构可回滚' },
    },
  }, 2)
  assert.equal(askV1.isError, false, askV1.text)
  // #442 ask_user answers with a receipt of the card, get_card returns all of it.
  const { card: cardV1 } = (await mcpCall(worker2Url, 'get_card', { card_id: askV1.parsed.card.id }, 21)).parsed
  assert.deepEqual([askV1.parsed.card.lifecycleId, askV1.parsed.card.offerId, askV1.parsed.card.revision], [cardV1.lifecycleId, cardV1.offerId, 1])
  assert.deepEqual(askV1.parsed.card.evidence, { count: 2, labels: ['示意图', '架构调研'] })
  assert.equal(cardV1.revision, 1)
  assert.equal(cardV1.status, 'open')
  assert.equal(cardV1.questions.length, 2)
  assert.equal(cardV1.questions[0].allowCustom, true)
  assert.equal(cardV1.questions[1].allowCustom, true)
  assert.equal(cardV1.evidence[0].exists, true)
  assert.equal(cardV1.evidence[1].exists, true)

  // Revise in-place via second ask_user: lifecycleId immutable, offerId rotates!
  const askV2 = await mcpCall(worker2Url, 'ask_user', {
    todo_id: multiTodo.id,
    title: 'OPT-1 方案确认 v2（补充第 2 题说明）',
    why: '更新了风险说明',
    questions: [
      {
        id: 'd1',
        prompt: '技术形态选择',
        options: [
          { id: 'a', label: 'A 声明式卡片叠', pro: '安全且轻快', con: '无任意 HTML', recommended: true },
          { id: 'b', label: 'B 轻量弹窗', pro: '改动小', con: '交互弱', default: true },
        ],
      },
      {
        id: 'd2',
        prompt: '合入默认节奏',
        multi_select: true,
        options: [
          { id: 'auto', label: '纯后端自动合入', recommended: true },
          { id: 'ui', label: 'UI 改图停卡确认' },
        ],
      },
    ],
  }, 3)
  assert.equal(askV2.isError, false, askV2.text)
  const cardV2 = askV2.parsed.card
  assert.equal(cardV2.id, cardV1.id)
  assert.equal(cardV2.lifecycleId, cardV1.lifecycleId, 'lifecycleId must remain immutable across revisions')
  assert.notEqual(cardV2.offerId, cardV1.offerId, 'offerId must rotate on revision')
  assert.equal(cardV2.revision, 2)

  // Stale offerId rejected with 409 CARD_STALE_OFFER, card remains open, observation recorded!
  const staleRes = await rpcPost(baseUrl, 'resolve-card', {
    cardId: cardV2.id,
    offerId: cardV1.offerId,
    answers: [
      { questionId: 'd1', optionId: 'a' },
      { questionId: 'd2', optionId: 'auto' },
    ],
  })
  assert.equal(staleRes.status, 409)
  assert.equal(staleRes.body.code, ERROR_CODES.CARD_STALE_OFFER)
  assert.equal(engine.db.getCard(cardV2.id).status, 'open')
  assert.equal(engine.db.getTodo(multiTodo.id).phase, 'confirm')
  const obsAfterStale = engine.db.listCardObservations(cardV2.id)
  assert.ok(obsAfterStale.some(o => o.eventKind === 'stale_rejected' && o.payload.attemptedOfferId === cardV1.offerId))

  // Missing offerId rejected with 400 CARD_SCHEMA_INVALID.
  const noOfferRes = await rpcPost(baseUrl, 'resolve-card', {
    cardId: cardV2.id,
    answers: [{ questionId: 'd1', optionId: 'a' }, { questionId: 'd2', optionId: 'auto' }],
  })
  assert.equal(noOfferRes.status, 400)
  assert.equal(noOfferRes.body.code, ERROR_CODES.CARD_SCHEMA_INVALID)

  // Unanswered question rejected even though options have recommended/default markers (NO pre-selection!).
  const partialRes = await rpcPost(baseUrl, 'resolve-card', {
    cardId: cardV2.id,
    offerId: cardV2.offerId,
    answers: [{ questionId: 'd1', optionId: 'a' }],
  })
  assert.equal(partialRes.status, 400)
  assert.equal(partialRes.body.code, ERROR_CODES.CARD_SCHEMA_INVALID)
  assert.match(partialRes.body.error, /d2/)
  assert.equal(engine.db.getCard(cardV2.id).status, 'open')

  // Put aside: stale offer fails 409; valid offer transitions open -> put_aside while preserving todo confirm/question!
  const staleAside = await rpcPost(baseUrl, 'put-aside-card', { cardId: cardV2.id, offerId: cardV1.offerId })
  assert.equal(staleAside.status, 409)
  assert.equal(staleAside.body.code, ERROR_CODES.CARD_STALE_OFFER)

  const asideOk = await rpcPost(baseUrl, 'put-aside-card', { cardId: cardV2.id, offerId: cardV2.offerId, note: '下午再拍板' })
  assert.equal(asideOk.status, 200)
  assert.equal(asideOk.body.result.card.status, 'put_aside')
  assert.equal(asideOk.body.result.card.putAsideNote, '下午再拍板')
  assert.equal(engine.db.getTodo(multiTodo.id).phase, 'confirm', 'Put aside preserves waiting task phase')
  assert.equal(engine.db.getTodo(multiTodo.id).question.answeredAt, 0, 'Put aside keeps question unanswered')

  // Reopen: put_aside -> open.
  const reopenOk = await rpcPost(baseUrl, 'reopen-card', { cardId: cardV2.id, offerId: cardV2.offerId })
  assert.equal(reopenOk.status, 200)
  assert.equal(reopenOk.body.result.card.status, 'open')

  // Multi-question resolve with inline handwritten fallback (`customText`) on Q2 + top-level note!
  const resolveOk = await rpcPost(baseUrl, 'resolve-card', {
    cardId: cardV2.id,
    offerId: cardV2.offerId,
    answers: [
      { questionId: 'd1', optionId: 'a' },
      { questionId: 'd2', customText: '纯后端自动合入，但周五晚不自动合' },
    ],
    note: '分 3 张切片卡推进',
  })
  assert.equal(resolveOk.status, 200, JSON.stringify(resolveOk.body))
  assert.equal(resolveOk.body.result.card.status, 'resolved')
  assert.equal(resolveOk.body.result.card.resolution.answers[0].optionId, 'a')
  assert.equal(resolveOk.body.result.card.resolution.answers[1].customText, '纯后端自动合入，但周五晚不自动合')
  assert.match(resolveOk.body.result.card.resolution.formattedText, /纯后端自动合入，但周五晚不自动合/)
  assert.match(resolveOk.body.result.card.resolution.formattedText, /分 3 张切片卡推进/)
  assert.equal(engine.db.getTodo(multiTodo.id).phase, 'building')
  assert.ok(runtime.runs.at(-1).prompt.includes('纯后端自动合入，但周五晚不自动合'))

  // Re-resolving / putting aside / declining a closed card fails with 409 CARD_ALREADY_CLOSED.
  for (const rpcName of ['resolve-card', 'put-aside-card', 'reopen-card', 'decline-card']) {
    const again = await rpcPost(baseUrl, rpcName, { cardId: cardV2.id, offerId: cardV2.offerId, note: 'retry' })
    assert.equal(again.status, 409)
    assert.equal(again.body.code, ERROR_CODES.CARD_ALREADY_CLOSED)
  }

  // C. Decline flow on topic decision card & todo decision card!
  const topicAsk = await mcpCall(chiefUrl, 'ask_user', {
    topic_id: topic.id,
    title: '话题级决策：是否开启试验开关？',
    options: [{ id: 'yes', label: '开启' }, { id: 'no', label: '关闭' }],
  }, 4)
  assert.equal(topicAsk.isError, false, topicAsk.text)
  const topicCard = topicAsk.parsed.card
  assert.equal(engine.db.getTopic(topic.id).waiting.offerId, topicCard.offerId)

  const staleDecline = await rpcPost(baseUrl, 'decline-card', { cardId: topicCard.id, offerId: 'ofr-wrong', reason: 'stale' })
  assert.equal(staleDecline.status, 409)
  assert.equal(staleDecline.body.code, ERROR_CODES.CARD_STALE_OFFER)

  const declineTopic = await rpcPost(baseUrl, 'decline-card', { cardId: topicCard.id, offerId: topicCard.offerId, reason: '暂不考虑' })
  assert.equal(declineTopic.status, 200)
  assert.equal(declineTopic.body.result.card.status, 'declined')
  assert.equal(engine.db.getTopic(topic.id).waiting, null, 'declining topic decision card clears topic.waiting')
  // Declining an already-declined card again MUST fail with 409 CARD_ALREADY_CLOSED (never silently idempotent!).
  const declineTopicAgain = await rpcPost(baseUrl, 'decline-card', { cardId: topicCard.id, offerId: topicCard.offerId, reason: '重复拒绝' })
  assert.equal(declineTopicAgain.status, 409)
  assert.equal(declineTopicAgain.body.code, ERROR_CODES.CARD_ALREADY_CLOSED)

  // Topic decision card multi-question resolve: clears topic.waiting and dispatches structured reply!
  const topicAsk2 = await mcpCall(chiefUrl, 'ask_user', {
    topic_id: topic.id,
    title: '话题多题决策',
    questions: [
      { id: 't1', prompt: '是否继续？', options: [{ id: 'go', label: '继续', recommended: true }, { id: 'stop', label: '暂停' }] },
      { id: 't2', prompt: '优先级', options: [{ id: 'p0', label: 'P0' }, { id: 'p1', label: 'P1', default: true }] },
    ],
  }, 401)
  assert.equal(topicAsk2.isError, false, topicAsk2.text)
  const topicMultiCard = topicAsk2.parsed.card
  const resolveTopicMulti = await rpcPost(baseUrl, 'resolve-card', {
    cardId: topicMultiCard.id,
    offerId: topicMultiCard.offerId,
    answers: [
      { questionId: 't1', optionId: 'go' },
      { questionId: 't2', customText: '按 P0 优先推进，明天上午复查' },
    ],
  })
  assert.equal(resolveTopicMulti.status, 200, JSON.stringify(resolveTopicMulti.body))
  assert.equal(resolveTopicMulti.body.result.card.status, 'resolved')
  assert.equal(engine.db.getTopic(topic.id).waiting, null)

  // Stale offerId on legacy todo-action answer_question is also rejected with 409 CARD_STALE_OFFER!
  const { todo: staleLegacyTodo } = await engine.orchestrator.createTodo({
    projectId: project.id, topicId: topic.id, title: 'answer_question 陈旧校验卡', kind: 'research',
  })
  const slAsk1 = await engine.orchestrator.askUser({ todoId: staleLegacyTodo.id, title: '第一版问题', options: ['选一'], caller: 'chief' })
  const slAsk2 = await engine.orchestrator.askUser({ todoId: staleLegacyTodo.id, title: '第二版问题', options: ['选二'], caller: 'chief' })
  assert.notEqual(slAsk1.card.offerId, slAsk2.card.offerId)
  const slStale = await rpcPost(baseUrl, 'todo-action', {
    todoId: staleLegacyTodo.id,
    action: 'answer_question',
    optionId: 'opt-1',
    offerId: slAsk1.card.offerId,
  })
  assert.equal(slStale.status, 409)
  assert.equal(slStale.body.code, ERROR_CODES.CARD_STALE_OFFER)

  // Plan card & Note card resolve with offerId guard.
  const { todo: planTodo } = await engine.orchestrator.createTodo({
    projectId: project.id, topicId: topic.id, title: '方案确认卡', kind: 'research',
  })
  engine.db.updateTodo(planTodo.id, { phase: 'confirm', plan: { text: '1. 先落表 2. 再写单测' } })
  const planCard = (await mcpCall(chiefUrl, 'create_card', { todo_id: planTodo.id, kind: 'plan', title: '实施方案确认' }, 402)).parsed.card
  assert.equal(planCard.kind, 'plan')
  assert.ok(planCard.facts?.snapshotOfferId)
  const planResolve = await rpcPost(baseUrl, 'resolve-card', {
    cardId: planCard.id,
    offerId: planCard.offerId,
    action: 'confirm_plan',
    note: '同意按方案推进',
  })
  assert.equal(planResolve.status, 200, JSON.stringify(planResolve.body))
  assert.equal(planResolve.body.result.card.status, 'resolved')
  assert.equal(engine.db.getTodo(planTodo.id).phase, 'building')

  const noteCard = (await mcpCall(chiefUrl, 'create_card', { project_id: project.id, kind: 'note', title: '发布摘要说明' }, 403)).parsed.card
  const noteResolve = await rpcPost(baseUrl, 'resolve-card', { cardId: noteCard.id, offerId: noteCard.offerId, note: '已知悉' })
  assert.equal(noteResolve.status, 200)
  assert.equal(noteResolve.body.result.card.status, 'resolved')

  // Todo decision card decline: does NOT resume building, marks question declined and moves out of confirm.
  const { todo: decTodo } = await engine.orchestrator.createTodo({
    projectId: project.id, topicId: topic.id, title: '拒绝测试卡', kind: 'research',
  })
  const decAsk = await engine.orchestrator.askUser({
    todoId: decTodo.id,
    title: '是否改写旧接口？',
    options: [{ id: 'rewrite', label: '重写' }],
    caller: 'chief',
  })
  const runsBeforeDecline = runtime.runs.length
  const declineTodo = await rpcPost(baseUrl, 'decline-card', {
    cardId: decAsk.card.id,
    offerId: decAsk.card.offerId,
    reason: '保持旧接口不变',
  })
  assert.equal(declineTodo.status, 200)
  assert.equal(declineTodo.body.result.card.status, 'declined')
  assert.equal(runtime.runs.length, runsBeforeDecline, 'decline must not resume worker execution')
  assert.notEqual(engine.db.getTodo(decTodo.id).phase, 'confirm')
})

test('#248-4 角色权限边界（fail-closed）：总管/主程/审查官/话题执行者/退役会话/未绑定会话 + ACP 策略对齐', async t => {
  const { root } = tempDir(t, 'ic-k248-acl-')
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: root, runtime, adapters: new Map(), log: quiet })
  const bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
  t.after(async () => {
    await bridge.close()
    await engine.dispose()
  })
  await bridge.listen(0)

  // Tool registry & ACP reviewer read-only allowlist invariants.
  assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53)
  assert.equal(engine.tools.size, 53)
  for (const readTool of ['list_cards', 'get_card', 'get_delivery_snapshot']) {
    assert.equal(engine.tools.get(readTool)?.readOnly, true)
    assert.equal(REVIEWER_KERNEL_MCP_READ_TOOLS.includes(readTool), true)
    const kimiAllow = evaluatePermissionPolicy({
      sessionRole: 'reviewer',
      policy: 'allow',
      toolCall: { kind: 'other', title: `mcp__infinite-code__${readTool}` },
    })
    assert.equal(kimiAllow.effectivePolicy, 'allow', `reviewer ACP should allow ${readTool}`)
  }
  for (const writeTool of ['create_card', 'ask_user']) {
    assert.equal(engine.tools.get(writeTool)?.readOnly, false)
    assert.equal(REVIEWER_KERNEL_MCP_READ_TOOLS.includes(writeTool), false)
    const kimiReject = evaluatePermissionPolicy({
      sessionRole: 'reviewer',
      policy: 'allow',
      toolCall: { kind: 'other', title: `mcp__infinite-code__${writeTool}` },
    })
    assert.equal(kimiReject.effectivePolicy, 'reject', `reviewer ACP must reject ${writeTool}`)
    const agyReject = evaluatePermissionPolicy({
      sessionRole: 'reviewer',
      policy: 'allow',
      engine: 'antigravity',
      toolCall: {
        name: 'call_mcp_tool',
        kind: 'execute',
        title: `MCP Tool ${writeTool}`,
        rawInput: { Arguments: {}, ServerName: 'infinite-code_0123abcd', ToolName: writeTool },
      },
    })
    assert.equal(agyReject.effectivePolicy, 'reject', `antigravity reviewer ACP must reject ${writeTool}`)
  }
  // Ensure no MCP tool exists for user-only card decisions.
  for (const userOnly of ['resolve_card', 'put_aside_card', 'reopen_card', 'decline_card']) {
    assert.equal(engine.tools.has(userOnly), false)
  }

  const { project } = await engine.dispatchRpc('add-project', { name: 'acl-proj', repoPath: root })
  const { topic: topicA } = await engine.dispatchRpc('create-topic', { title: '话题 A', projectId: project.id })
  const { topic: topicB } = await engine.dispatchRpc('create-topic', { title: '话题 B', projectId: project.id })
  const { todo: todoA } = await engine.orchestrator.createTodo({ projectId: project.id, topicId: topicA.id, title: '卡 A', kind: 'research' })
  const { todo: todoB } = await engine.orchestrator.createTodo({ projectId: project.id, topicId: topicB.id, title: '卡 B', kind: 'research' })

  const chiefSid = 'sess-acl-chief'
  const workerASid = 'sess-acl-worker-a'
  const reviewerASid = 'sess-acl-reviewer-a'
  const executorASid = 'sess-acl-exec-a'
  const unboundSid = 'sess-acl-unbound'
  engine.db.updateTopic(topicA.id, { sessionId: chiefSid })
  engine.db.db.prepare('UPDATE topics SET executor_agent_id = ?, executor_sessions_json = ? WHERE id = ?')
    .run('agent-builder', JSON.stringify({ 'agent-builder': executorASid }), topicA.id)
  engine.db.updateTodo(todoA.id, { sessionId: workerASid, reviewSessionId: reviewerASid, agentId: 'agent-builder', phase: 'building' })
  runtime.setContext(chiefSid, { role: 'chief', topicId: topicA.id })
  runtime.setContext(workerASid, { role: 'builder', todoId: todoA.id })
  runtime.setContext(reviewerASid, { role: 'reviewer', todoId: todoA.id })
  runtime.setContext(executorASid, { role: 'executor', topicId: topicA.id, agentId: 'agent-builder' })

  const chiefUrl = bridge.urlFor(bridge.issueToken({ sessionId: chiefSid }))
  const workerAUrl = bridge.urlFor(bridge.issueToken({ sessionId: workerASid }))
  const reviewerAUrl = bridge.urlFor(bridge.issueToken({ sessionId: reviewerASid }))
  const executorAUrl = bridge.urlFor(bridge.issueToken({ sessionId: executorASid }))
  const unboundUrl = bridge.urlFor(bridge.issueToken({ sessionId: unboundSid }))

  // Chief creates cards on todoA, todoB, and topicA.
  const cardA = (await mcpCall(chiefUrl, 'create_card', { todo_id: todoA.id, kind: 'note', title: 'A 说明卡' }, 1)).parsed.card
  const cardB = (await mcpCall(chiefUrl, 'create_card', { todo_id: todoB.id, kind: 'note', title: 'B 说明卡' }, 2)).parsed.card
  const cardTopicA = (await mcpCall(chiefUrl, 'create_card', { topic_id: topicA.id, kind: 'note', title: '话题 A 说明卡' }, 3)).parsed.card
  assert.ok(cardA && cardB && cardTopicA)

  // Chief cannot forge `facts` on create_card.
  const forgedFacts = await mcpCall(chiefUrl, 'create_card', {
    todo_id: todoA.id, kind: 'delivery', title: '伪造交付卡', facts: { testGate: { passed: true } },
  }, 4)
  assert.equal(forgedFacts.isError, true)
  assert.match(forgedFacts.text, /facts/)

  // Worker A: cannot create_card; cannot ask_user on todoB or topicB; cannot read cardB or delivery snapshot of todoB!
  assert.equal((await mcpCall(workerAUrl, 'create_card', { todo_id: todoA.id, kind: 'note', title: '越权' }, 5)).isError, true)
  assert.equal((await mcpCall(workerAUrl, 'ask_user', { todo_id: todoB.id, title: '跨卡提问' }, 6)).isError, true)
  assert.equal((await mcpCall(workerAUrl, 'ask_user', { topic_id: topicB.id, title: '跨话题提问' }, 7)).isError, true)
  const wList = await mcpCall(workerAUrl, 'list_cards', {}, 8)
  assert.deepEqual(wList.parsed.cards.map(c => c.id), [cardA.id])
  assert.equal((await mcpCall(workerAUrl, 'get_card', { card_id: cardB.id }, 9)).isError, true)
  assert.equal((await mcpCall(workerAUrl, 'get_delivery_snapshot', { todo_id: todoB.id }, 10)).isError, true)
  assert.equal((await mcpCall(workerAUrl, 'get_delivery_snapshot', { todo_id: todoA.id }, 11)).isError, false)

  // Reviewer A: strictly read-only on own card! Cannot call ask_user (even on own card!) or create_card or read cardB!
  const revAsk = await mcpCall(reviewerAUrl, 'ask_user', { todo_id: todoA.id, title: '审查越权提问' }, 12)
  assert.equal(revAsk.isError, true)
  assert.match(revAsk.text, /审查会话处于只读模式/)
  assert.equal((await mcpCall(reviewerAUrl, 'create_card', { todo_id: todoA.id, kind: 'note', title: '审查越权' }, 13)).isError, true)
  assert.equal((await mcpCall(reviewerAUrl, 'get_card', { card_id: cardA.id }, 14)).isError, false)
  assert.equal((await mcpCall(reviewerAUrl, 'get_card', { card_id: cardB.id }, 15)).isError, true)
  assert.equal((await mcpCall(reviewerAUrl, 'get_delivery_snapshot', { todo_id: todoA.id }, 16)).isError, false)
  assert.equal((await mcpCall(reviewerAUrl, 'get_delivery_snapshot', { todo_id: todoB.id }, 17)).isError, true)

  // Cold reviewer session (no runtime context, only DB review_session_id match) is ALSO blocked from ask_user!
  runtime.setContext(reviewerASid, null)
  const coldRevAsk = await mcpCall(reviewerAUrl, 'ask_user', { todo_id: todoA.id, title: '冷审查越权' }, 18)
  assert.equal(coldRevAsk.isError, true)
  assert.match(coldRevAsk.text, /审查会话处于只读模式/)

  // Topic executor: can read topicA card, cannot read todo cards or delivery snapshots or call ask_user / create_card!
  assert.equal((await mcpCall(executorAUrl, 'get_card', { card_id: cardTopicA.id }, 19)).isError, false)
  assert.equal((await mcpCall(executorAUrl, 'get_card', { card_id: cardA.id }, 20)).isError, true)
  assert.equal((await mcpCall(executorAUrl, 'ask_user', { topic_id: topicA.id, title: '执行者越权' }, 21)).isError, true)
  assert.equal((await mcpCall(executorAUrl, 'create_card', { topic_id: topicA.id, kind: 'note', title: '执行者越权' }, 22)).isError, true)
  assert.equal((await mcpCall(executorAUrl, 'get_delivery_snapshot', { todo_id: todoA.id }, 23)).isError, true)

  // Unbound session fails closed on every card read/write tool.
  assert.deepEqual((await mcpCall(unboundUrl, 'list_cards', {}, 24)).parsed.cards, [])
  assert.equal((await mcpCall(unboundUrl, 'get_card', { card_id: cardA.id }, 25)).isError, true)
  assert.equal((await mcpCall(unboundUrl, 'ask_user', { topic_id: topicA.id, title: '未绑定' }, 26)).isError, true)
  assert.equal((await mcpCall(unboundUrl, 'create_card', { topic_id: topicA.id, kind: 'note', title: '未绑定' }, 27)).isError, true)
  assert.equal((await mcpCall(unboundUrl, 'get_delivery_snapshot', { todo_id: todoA.id }, 28)).isError, true)

  // Defense-in-depth: direct orchestrator resolve/putAside/reopen/decline reject all non-user callers (403 CARD_FORBIDDEN)!
  for (const badCaller of ['', 'chief', 'worker', 'reviewer', 'executor', 'system']) {
    for (const fn of ['resolveCard', 'putAsideCard', 'reopenCard', 'declineCard']) {
      await assert.rejects(
        () => engine.orchestrator[fn]({ cardId: cardA.id, offerId: cardA.offerId, caller: badCaller }),
        err => err.code === 'CARD_FORBIDDEN' && err.status === 403,
        `${fn} must reject caller="${badCaller}"`,
      )
    }
  }
  // Retired worker session fails closed after card deletion!
  await engine.orchestrator.deleteTodoSafely({ todoId: todoA.id })
  assert.equal((await mcpCall(workerAUrl, 'ask_user', { topic_id: topicA.id, title: '退役越权' }, 29)).isError, true)
  assert.deepEqual((await mcpCall(workerAUrl, 'list_cards', {}, 30)).parsed.cards, [])

  // Prompt alignment: Chief gets card guidance; worker/plan/review/follow-up NEVER leak Chief-only `create_card`!
  const chiefPrompt = buildChiefInstructions({ settings: { chiefReplyMaxChars: 1200 }, topic: topicA })
  assert.match(chiefPrompt, /create_card/)
  assert.match(chiefPrompt, /get_delivery_snapshot/)
  for (const text of [
    buildWorkerPrompt({ todo: todoB, project }),
    buildWorkerPrompt({ todo: todoB, project, withPlan: true }),
    buildFollowUpPrompt({ todo: todoB, project, note: '补测' }),
    buildReviewPrompt({ todo: todoB, project, headSha: 'abcdef12' }),
  ]) {
    assert.equal(/\bcreate_card\b/.test(text), false, 'worker/review prompts must not mention Chief-only create_card')
  }
})

test('#248-5 交付卡只读聚合接口：真 Git 工作树宿主权威事实快照（门禁/审查/剥离生成文件增删行/证据核验/漂移陈旧拦截/部署红线/完成卡）', async t => {
  const { root } = tempDir(t, 'ic-k248-delivery-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({ dataDir, workspaceDir: root, runtime, adapters: new Map(), log: quiet })
  const bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
  const web = createStandaloneServer({ core: engine, runtime, log: quiet })
  t.after(async () => {
    await web.close()
    await bridge.close()
    await engine.dispose()
  })
  await bridge.listen(0)
  const { port } = await web.listen(0)
  const baseUrl = `http://127.0.0.1:${port}`

  const { project } = await engine.dispatchRpc('add-project', {
    name: 'delivery-proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node -e "process.exit(0)"',
    autoMergeAfterReview: false,
    requireHumanForDeploy: true,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '交付验收', projectId: project.id })
  const chiefSid = 'sess-dlv-chief'
  engine.db.updateTopic(topic.id, { sessionId: chiefSid })
  runtime.setContext(chiefSid, { role: 'chief', topicId: topic.id })
  const chiefUrl = bridge.urlFor(bridge.issueToken({ sessionId: chiefSid }))

  // Create real worktree on a branch with both source change and generated lockfile change.
  const { todo: revTodo } = await engine.orchestrator.createTodo({
    projectId: project.id, topicId: topic.id, title: 'UI 改版与交付验收', kind: 'code',
  })
  const wtDir = join(root, 'wt-rev')
  const branchName = 'infinite-code/k248-rev'
  const baseSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()
  await gitExec(['worktree', 'add', '-b', branchName, wtDir, 'main'], { cwd: repoDir })
  writeFileSync(join(wtDir, 'src', 'app.mjs'), 'export const value = 42\nexport const feature = true\n')
  writeFileSync(join(wtDir, 'package-lock.json'), '{"name":"demo","lockfileVersion":3,"packages":{"a":{"version":"1.0.0"}}}\n')
  await gitExec(['add', '-A'], { cwd: wtDir })
  await gitExec(['commit', '-m', 'feat: update app and lockfile'], { cwd: wtDir })
  const headSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: wtDir })).stdout.trim()

  // Seed genuine image attachment, non-image txt attachment (must be excluded from evidence.images), and a doc citing them + fake missing att!
  const shotAtt = seedAttachment(engine.db, dataDir, 'att-realpng1', { mime: 'image/png', originalName: 'after.png', width: 1440, height: 900 })
  const txtAtt = seedAttachment(engine.db, dataDir, 'att-note0001', { mime: 'text/plain', originalName: 'log.txt', buf: Buffer.from('log'), width: null, height: null })
  const reportDoc = engine.db.saveDocument({
    projectId: project.id,
    topicId: topic.id,
    todoId: revTodo.id,
    title: 'UI 渲染验收报告',
    kind: 'report',
    content: `![real](/api/attachments/${shotAtt.id})\n![missing](/api/attachments/att-doesnotexist)\n![txt](/api/attachments/${txtAtt.id})\n![repo](/api/projects/${project.id}/image?path=assets/after.png)`,
  })

  // Record authoritative DB state: first with skipped testGate (executed: false -> MUST NOT count as passed!).
  engine.db.updateTodo(revTodo.id, {
    phase: 'review',
    worktreePath: wtDir,
    branchName,
    baseBranch: 'main',
    baseSha,
    reviewSha: headSha,
    testGate: { executed: false, exitCode: 0, durationMs: 0, headSha, summary: 'Skipped' },
    review: { verdict: 'APPROVED', explicit: true, summary: 'LGTM', reviewerAgentId: 'agent-reviewer', reviewerModel: 'claude-sonnet', headSha, reviewedAt: Date.now() },
    diffs: [
      { path: 'src/app.mjs', status: 'M', additions: 2, deletions: 1, hunk: '+export const value = 42' },
      { path: 'package-lock.json', status: 'M', additions: 500, deletions: 100, generated: true, hunk: '' },
    ],
    diffStat: { files: 2, additions: 502, deletions: 101 },
  })

  const skippedSnap = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: revTodo.id })).body.result.snapshot
  assert.equal(skippedSnap.testGate.executed, false)
  assert.equal(skippedSnap.testGate.passed, false, 'Skipped test gate must NEVER count as passed')
  assert.equal(skippedSnap.deliveryState.readyToMerge, false)
  assert.ok(skippedSnap.deliveryState.blockingReasons.includes('test_gate_not_passed'))

  // Now set genuine executed rc=0 test gate!
  engine.db.updateTodo(revTodo.id, {
    testGate: { executed: true, exitCode: 0, durationMs: 1234, headSha, summary: 'Passed (rc=0, 1.2s)', failureCount: 0, failures: [] },
  })
  const readyRes = await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: revTodo.id })
  assert.equal(readyRes.status, 200)
  const snap = readyRes.body.result.snapshot
  assert.equal(snap.testGate.executed, true)
  assert.equal(snap.testGate.passed, true)
  assert.equal(snap.testGate.exitCode, 0)
  assert.equal(snap.testGate.durationMs, 1234)
  assert.equal(snap.review.approved, true)
  assert.equal(snap.review.verdict, 'APPROVED')
  assert.equal(snap.review.reviewSha, headSha)
  assert.equal(snap.diff.files, 2)
  assert.equal(snap.diff.additions, 502)
  assert.equal(snap.diff.generatedFiles, 1)
  assert.equal(snap.diff.nonGeneratedFiles, 1)
  assert.equal(snap.diff.nonGeneratedAdditions, 2)
  assert.equal(snap.diff.nonGeneratedDeletions, 1)
  assert.equal(snap.diff.worktreeClean, true)
  assert.equal(snap.deliveryState.hasVisualEvidence, true)
  assert.equal(snap.deliveryState.uiConfirmPending, false, '#262: visual evidence alone without opt-in UI policy never triggers uiConfirmPending')
  assert.equal(snap.deliveryState.reasons.includes('ui_confirmation'), false)
  assert.ok(snap.deliveryState.reasons.includes('manual_merge'))
  assert.equal(snap.deliveryState.readyToMerge, true)
  assert.deepEqual(snap.deliveryState.blockingReasons, [])
  assert.equal(snap.evidence.documents.length, 1)
  assert.equal(snap.evidence.documents[0].documentId, reportDoc.id)
  // Only verified image attachment + valid repo image survive (non-existent and text/plain excluded!).
  assert.equal(snap.evidence.images.length, 2)
  assert.ok(snap.evidence.images.some(img => img.kind === 'attachment' && img.attachmentId === shotAtt.id && img.width === 1440))
  assert.ok(snap.evidence.images.some(img => img.kind === 'repo_image' && img.path === 'assets/after.png'))

  // MCP get_delivery_snapshot rejects forged extra fields fail-closed!
  const forgedSnapCall = await mcpCall(chiefUrl, 'get_delivery_snapshot', {
    todo_id: revTodo.id,
    testGate: { passed: true },
  }, 1)
  assert.equal(forgedSnapCall.isError, true)
  assert.match(forgedSnapCall.text, /伪造/)

  // Chief creates a delivery card -> kernel auto-populates host-authoritative `facts`!
  const createdDelivery = await mcpCall(chiefUrl, 'create_card', {
    todo_id: revTodo.id,
    kind: 'delivery',
    title: '待合入交付卡：UI 改版',
    body: '已完成改版并通过门禁与独立审查。',
    after_steps: ['重启本地常驻内核验证页面'],
    risk: { blastRadius: { level: 'low', reason: '单页 UI 改动' } },
  }, 2)
  assert.equal(createdDelivery.isError, false, createdDelivery.text)
  const dlvCard = createdDelivery.parsed.card
  assert.equal(dlvCard.kind, 'delivery')
  assert.equal(dlvCard.facts.snapshotOfferId, snap.snapshotOfferId)
  assert.equal(dlvCard.facts.testGate.passed, true)
  assert.equal(dlvCard.facts.review.reviewSha, headSha)

  // Dirty the worktree AFTER delivery card was created -> live snapshot detects dirty worktree & invalidates review,
  // AND clicking resolve-card(approve_merge) with the old offerId fails closed with 409 CARD_STALE_OFFER (does NOT merge)!
  writeFileSync(join(wtDir, 'src', 'app.mjs'), 'export const value = 999 // unreviewed edit!\n')
  const dirtySnap = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: revTodo.id })).body.result.snapshot
  assert.equal(dirtySnap.diff.worktreeClean, false)
  assert.equal(dirtySnap.review.stale, true)
  assert.equal(dirtySnap.review.approved, false)
  assert.equal(dirtySnap.deliveryState.readyToMerge, false)
  assert.ok(dirtySnap.deliveryState.blockingReasons.includes('worktree_dirty'))
  assert.notEqual(dirtySnap.snapshotOfferId, snap.snapshotOfferId)

  const staleMergeClick = await rpcPost(baseUrl, 'resolve-card', {
    cardId: dlvCard.id,
    offerId: dlvCard.offerId,
    action: 'approve_merge',
  })
  assert.equal(staleMergeClick.status, 409)
  assert.equal(staleMergeClick.body.code, ERROR_CODES.CARD_STALE_OFFER)
  assert.equal(engine.db.getTodo(revTodo.id).phase, 'review', 'stale delivery click must NOT merge')
  assert.notEqual(engine.db.getCard(dlvCard.id).offerId, dlvCard.offerId, 'drifted delivery card rotates offerId')

  // Deploy redline card + completed card in list-mode delivery snapshot aggregation!
  const { todo: deployTodo } = await engine.orchestrator.createTodo({
    projectId: project.id, topicId: topic.id, title: '部署生产环境', kind: 'deploy',
  })
  const { todo: doneTodo } = await engine.orchestrator.createTodo({
    projectId: project.id, topicId: topic.id, title: '已完成发布卡', kind: 'research',
  })
  engine.db.updateTodo(doneTodo.id, { phase: 'done' })

  const listActiveOnly = (await rpcPost(baseUrl, 'get-delivery-snapshot', { projectId: project.id, includeCompleted: false })).body.result
  assert.ok(listActiveOnly.snapshots.some(s => s.todo.id === revTodo.id))
  const deploySnap = listActiveOnly.snapshots.find(s => s.todo.id === deployTodo.id)
  assert.ok(deploySnap, 'deploy redline card included in eligible delivery snapshots')
  assert.equal(deploySnap.deliveryState.deployPending, true)
  assert.equal(deploySnap.deliveryState.gateOwner, 'human')
  assert.ok(deploySnap.deliveryState.reasons.includes('deploy_redline'))
  assert.ok(deploySnap.availableActions.includes('approve_deploy'))
  assert.equal(listActiveOnly.snapshots.some(s => s.todo.id === doneTodo.id), false)

  const listWithDone = (await rpcPost(baseUrl, 'get-delivery-snapshot', { projectId: project.id, includeCompleted: true })).body.result
  const doneSnap = listWithDone.snapshots.find(s => s.todo.id === doneTodo.id)
  assert.ok(doneSnap && doneSnap.deliveryState.reasons.includes('completed'))

  // Approve deploy via delivery card with valid offerId!
  const deployCardRes = await mcpCall(chiefUrl, 'create_card', {
    todo_id: deployTodo.id, kind: 'delivery', title: '部署放行确认卡',
  }, 3)
  assert.equal(deployCardRes.isError, false, deployCardRes.text)
  const deployResolve = await rpcPost(baseUrl, 'resolve-card', {
    cardId: deployCardRes.parsed.card.id,
    offerId: deployCardRes.parsed.card.offerId,
    action: 'approve_deploy',
    note: '批准部署',
  })
  assert.equal(deployResolve.status, 200, JSON.stringify(deployResolve.body))
  assert.equal(deployResolve.body.result.card.status, 'resolved')
  assert.ok(engine.db.getTodo(deployTodo.id).deployApprovedAt > 0)
})

test('#248-6 返工安全回归：ask_user 白名单防透传、显式 card_id 跨项目绑定、旧 answer_question 防绕过、evidence 跨项目隔离', async t => {
  const { root } = tempDir(t, 'ic-k248-sec-')
  const dataDir = join(root, 'data')
  const repoA = join(root, 'repo-a')
  const repoB = join(root, 'repo-b')
  mkdirSync(join(repoA, 'assets'), { recursive: true })
  mkdirSync(join(repoB, 'assets'), { recursive: true })
  writeFileSync(join(repoA, 'assets', 'a-ok.png'), ONE_PX_PNG)
  writeFileSync(join(repoB, 'assets', 'b-secret.png'), ONE_PX_PNG)

  const runtime = createFakeRuntime()
  const engine = createCoreEngine({ dataDir, workspaceDir: root, runtime, adapters: new Map(), log: quiet })
  const bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
  const web = createStandaloneServer({ core: engine, runtime, log: quiet })
  t.after(async () => {
    await web.close()
    await bridge.close()
    await engine.dispose()
  })
  await bridge.listen(0)
  const { port } = await web.listen(0)
  const baseUrl = `http://127.0.0.1:${port}`

  // Schema hard-guards: additionalProperties: false on ask_user & create_card.
  assert.equal(engine.tools.get('ask_user')?.inputSchema?.additionalProperties, false)
  assert.equal(engine.tools.get('create_card')?.inputSchema?.additionalProperties, false)

  const { project: projA } = await engine.dispatchRpc('add-project', { name: 'proj-alpha', repoPath: repoA })
  const { project: projB } = await engine.dispatchRpc('add-project', { name: 'proj-beta', repoPath: repoB })
  const { topic: topicA } = await engine.dispatchRpc('create-topic', { title: '项目A话题', projectId: projA.id })
  const { topic: topicB } = await engine.dispatchRpc('create-topic', { title: '项目B话题', projectId: projB.id })
  const { topic: topicUnbound } = await engine.dispatchRpc('create-topic', { title: '未绑定话题', projectId: '' })
  const { todo: todoA } = await engine.orchestrator.createTodo({ projectId: projA.id, topicId: topicA.id, title: 'A项目任务', kind: 'research' })
  const { todo: todoB } = await engine.orchestrator.createTodo({ projectId: projB.id, topicId: topicB.id, title: 'B项目任务', kind: 'research' })

  const chiefSid = 'sess-sec-chief'
  const workerASid = 'sess-sec-worker-a'
  engine.db.updateTopic(topicA.id, { sessionId: chiefSid })
  engine.db.updateTodo(todoA.id, { sessionId: workerASid, agentId: 'agent-builder', phase: 'building' })
  runtime.setContext(chiefSid, { role: 'chief', topicId: topicA.id })
  runtime.setContext(workerASid, { role: 'builder', todoId: todoA.id })
  const chiefUrl = bridge.urlFor(bridge.issueToken({ sessionId: chiefSid }))
  const workerAUrl = bridge.urlFor(bridge.issueToken({ sessionId: workerASid }))

  // --- 1. ask_user & create_card extra-arg passthrough escalation blocked fail-closed ---
  const camelEscalation = await mcpCall(workerAUrl, 'ask_user', {
    todoId: todoB.id,
    title: '试图用 camelCase todoId 跨项目篡改 B 任务',
    options: [{ id: 'hijack', label: '劫持' }],
  }, 101)
  assert.equal(camelEscalation.isError, true, 'worker camelCase todoId must be rejected')
  assert.match(camelEscalation.text, /todoId/)
  assert.equal(engine.db.getTodo(todoB.id).phase, 'todo', 'Project B todo must stay untouched')
  assert.equal(engine.db.getTodo(todoB.id).question, null, 'Project B todo must have no question')
  assert.equal(engine.db.listCards({ todoId: todoB.id, includeClosed: true }).cards.length, 0)
  assert.equal(engine.db.getTodo(todoA.id).phase, 'building', 'Project A todo must stay unaffected')
  assert.equal(engine.db.getTodo(todoA.id).question, null)

  for (const badArgs of [
    { todo_id: todoA.id, caller: 'chief', title: '伪造 caller' },
    { todo_id: todoA.id, topicId: topicB.id, title: '伪造 topicId' },
    { todo_id: todoA.id, unknown_param: 'evil', title: '未知参数' },
    { todo_id: todoA.id, facts: { testGate: { passed: true } }, title: '伪造 facts' },
  ]) {
    const r = await mcpCall(workerAUrl, 'ask_user', badArgs, 102)
    assert.equal(r.isError, true, `ask_user must reject extra args: ${JSON.stringify(badArgs)}`)
  }
  assert.equal(engine.db.getTodo(todoB.id).phase, 'todo')
  assert.equal(engine.db.getTopic(topicB.id).waiting, null)

  const chiefExtraCreate = await mcpCall(chiefUrl, 'create_card', {
    todo_id: todoA.id,
    todoId: todoB.id,
    kind: 'note',
    title: '试图透传 todoId',
  }, 103)
  assert.equal(chiefExtraCreate.isError, true, 'create_card must reject extra camelCase todoId')
  assert.match(chiefExtraCreate.text, /todoId/)
  assert.equal(engine.db.listCards({ todoId: todoB.id, includeClosed: true }).cards.length, 0)

  // Legitimate workerA ask_user still succeeds on todoA while todoB stays untouched.
  const validWorkerAsk = await mcpCall(workerAUrl, 'ask_user', {
    todo_id: todoA.id,
    title: 'A卡正常决策',
    options: [{ id: 'ok', label: '确认' }],
  }, 104)
  assert.equal(validWorkerAsk.isError, false, validWorkerAsk.text)
  const todoACardV1 = validWorkerAsk.parsed.card
  assert.equal(engine.db.getTodo(todoA.id).phase, 'confirm')
  assert.equal(engine.db.getTodo(todoB.id).phase, 'todo')

  // --- 2. Explicit card_id / lifecycle_id exact binding & no fallback ---
  const topicCardBRes = await mcpCall(chiefUrl, 'ask_user', {
    topic_id: topicB.id,
    title: 'B项目话题原始决策',
    options: [{ id: 'keep', label: '保持' }],
  }, 201)
  assert.equal(topicCardBRes.isError, false, topicCardBRes.text)
  const topicCardB = topicCardBRes.parsed.card

  const topicCardARes = await mcpCall(chiefUrl, 'ask_user', {
    topic_id: topicA.id,
    title: 'A项目话题原始决策',
    options: [{ id: 'go', label: '继续' }],
  }, 202)
  assert.equal(topicCardARes.isError, false, topicCardARes.text)
  const topicCardA = topicCardARes.parsed.card

  const noteCardA = (await mcpCall(chiefUrl, 'create_card', {
    todo_id: todoA.id,
    kind: 'note',
    title: 'A任务非决策说明卡',
  }, 203)).parsed.card

  // 2a/2b: Worker A trying to revise Project B topic card by explicit card_id or lifecycle_id MUST fail.
  for (const crossRef of [
    { todo_id: todoA.id, card_id: topicCardB.id, title: '跨项目改B话题卡' },
    { todo_id: todoA.id, lifecycle_id: topicCardB.lifecycleId, title: '跨项目lifecycle改B话题卡' },
    { todo_id: todoA.id, card_id: topicCardA.id, title: '跨目标改A话题卡' },
    { todo_id: todoA.id, card_id: noteCardA.id, title: '跨类型改note卡' },
  ]) {
    const res = await mcpCall(workerAUrl, 'ask_user', crossRef, 204)
    assert.equal(res.isError, true, `workerA must not revise mismatched card: ${JSON.stringify(crossRef)}`)
  }
  assert.equal(engine.db.getCard(topicCardB.id).revision, 1)
  assert.equal(engine.db.getCard(topicCardB.id).title, 'B项目话题原始决策')
  assert.equal(engine.db.getCard(topicCardA.id).revision, 1)
  assert.equal(engine.db.getCard(noteCardA.id).revision, 1)

  // 2c/2d: Chief targeting topicA cannot revise topicCardB (cross-project) or todoACardV1 (todo->topic).
  assert.equal((await mcpCall(chiefUrl, 'ask_user', { topic_id: topicA.id, card_id: topicCardB.id, title: '总管跨项目改B话题卡' }, 205)).isError, true)
  assert.equal((await mcpCall(chiefUrl, 'ask_user', { topic_id: topicA.id, card_id: todoACardV1.id, title: '话题改任务卡' }, 206)).isError, true)
  assert.equal(engine.db.getCard(topicCardB.id).revision, 1)
  assert.equal(engine.db.getCard(todoACardV1.id).revision, 1)

  // 2e: Explicit missing card_id / lifecycle_id MUST error (never fall back to todoA's active card!).
  const missingCardRes = await mcpCall(workerAUrl, 'ask_user', {
    todo_id: todoA.id,
    card_id: 'card-missing000',
    title: '不存在的显式卡片',
  }, 207)
  assert.equal(missingCardRes.isError, true, 'missing explicit card_id must fail')
  assert.match(missingCardRes.text, /Card not found/)
  assert.equal(engine.db.getCard(todoACardV1.id).revision, 1, 'must NOT fall back to active card')
  assert.equal(engine.db.getCard(todoACardV1.id).offerId, todoACardV1.offerId)

  const missingLifecycleRes = await mcpCall(workerAUrl, 'ask_user', {
    todo_id: todoA.id,
    lifecycle_id: 'clf-missing000',
    title: '不存在的显式 lifecycle',
  }, 208)
  assert.equal(missingLifecycleRes.isError, true)
  assert.equal(engine.db.getCard(todoACardV1.id).revision, 1)

  // 2f: create_card explicit cross-project / cross-target revision MUST fail.
  assert.equal((await mcpCall(chiefUrl, 'create_card', { topic_id: topicA.id, card_id: topicCardB.id, kind: 'decision', title: '跨项目修订' }, 209)).isError, true)
  assert.equal((await mcpCall(chiefUrl, 'create_card', { todo_id: todoA.id, card_id: topicCardA.id, kind: 'decision', title: '跨目标修订' }, 210)).isError, true)
  assert.equal(engine.db.getCard(topicCardB.id).revision, 1)

  // 2g: Direct mismatched projectId on same topicId is also rejected fail-closed.
  const mismatchedProjCard = engine.db.createCard({
    kind: 'decision', projectId: projB.id, topicId: topicA.id, todoId: '', title: '漂移项目卡',
  })
  await assert.rejects(
    () => engine.orchestrator.askUser({ topicId: topicA.id, cardId: mismatchedProjCard.id, title: '改漂移卡', caller: 'chief' }),
    err => err.code === 'CARD_FORBIDDEN' && err.status === 403,
  )

  // 2h: Same-target explicit card_id revision succeeds and rotates offerId.
  const reviseOwn = await mcpCall(workerAUrl, 'ask_user', {
    todo_id: todoA.id,
    card_id: todoACardV1.id,
    title: 'A卡显式原地修订',
    options: [{ id: 'ok', label: '确认' }],
  }, 211)
  assert.equal(reviseOwn.isError, false, reviseOwn.text)
  assert.equal(reviseOwn.parsed.card.id, todoACardV1.id)
  assert.equal(reviseOwn.parsed.card.revision, 2)
  assert.notEqual(reviseOwn.parsed.card.offerId, todoACardV1.offerId)

  // --- 3. Legacy answer_question MUST enforce offerId + full answer validation on extended/multi-question cards ---
  const { todo: multiTodo } = await engine.orchestrator.createTodo({
    projectId: projA.id, topicId: topicA.id, title: '多题防绕过卡', kind: 'research',
  })
  const mSess = runtime.createSession()
  engine.db.updateTodo(multiTodo.id, { sessionId: mSess.id, agentId: 'agent-builder', phase: 'building' })
  runtime.setContext(mSess.id, { role: 'builder', todoId: multiTodo.id })
  const mWorkerUrl = bridge.urlFor(bridge.issueToken({ sessionId: mSess.id }))

  const mV1 = (await mcpCall(mWorkerUrl, 'ask_user', {
    todo_id: multiTodo.id,
    title: '两题决策 v1',
    questions: [
      { id: 'q1', prompt: '选择方案', options: [{ id: 'a', label: '方案A', pro: '快', con: '简', recommended: true }, { id: 'b', label: '方案B', default: true }] },
      { id: 'q2', prompt: '发布范围', options: [{ id: 'local', label: '仅本地', recommended: true }, { id: 'all', label: '全部' }] },
    ],
  }, 301)).parsed.card
  const mV2 = (await mcpCall(mWorkerUrl, 'ask_user', {
    todo_id: multiTodo.id,
    card_id: mV1.id,
    title: '两题决策 v2',
    questions: [
      { id: 'q1', prompt: '选择方案', options: [{ id: 'a', label: '方案A', pro: '快', con: '简', recommended: true }, { id: 'b', label: '方案B', default: true }] },
      { id: 'q2', prompt: '发布范围', options: [{ id: 'local', label: '仅本地', recommended: true }, { id: 'all', label: '全部' }] },
    ],
  }, 302)).parsed.card
  const runsBeforeBypass = runtime.runs.length

  // 3a: Missing offerId -> 400 CARD_SCHEMA_INVALID, todo & card untouched!
  const missOffer = await rpcPost(baseUrl, 'todo-action', {
    todoId: multiTodo.id,
    action: 'answer_question',
    optionId: 'a',
    answers: [{ questionId: 'q1', optionId: 'a' }, { questionId: 'q2', optionId: 'local' }],
  })
  assert.equal(missOffer.status, 400)
  assert.equal(missOffer.body.code, ERROR_CODES.CARD_SCHEMA_INVALID)
  assert.equal(engine.db.getTodo(multiTodo.id).phase, 'confirm')
  assert.equal(engine.db.getTodo(multiTodo.id).question.answeredAt, 0)
  assert.equal(engine.db.getCard(mV2.id).status, 'open')
  assert.equal(runtime.runs.length, runsBeforeBypass)

  // 3b: Stale offerId -> 409 CARD_STALE_OFFER, stale_rejected observation logged, todo & card untouched!
  const staleAns = await rpcPost(baseUrl, 'todo-action', {
    todoId: multiTodo.id,
    action: 'answer_question',
    offerId: mV1.offerId,
    answers: [{ questionId: 'q1', optionId: 'a' }, { questionId: 'q2', optionId: 'local' }],
  })
  assert.equal(staleAns.status, 409)
  assert.equal(staleAns.body.code, ERROR_CODES.CARD_STALE_OFFER)
  assert.equal(engine.db.getTodo(multiTodo.id).phase, 'confirm')
  assert.equal(engine.db.getCard(mV2.id).status, 'open')
  assert.equal(runtime.runs.length, runsBeforeBypass)
  assert.ok(engine.db.listCardObservations(mV2.id).some(o => o.eventKind === 'stale_rejected' && o.payload.attemptedOfferId === mV1.offerId))

  // 3c: Invalid optionId with valid offerId -> 400 CARD_SCHEMA_INVALID, todo & card untouched!
  const badOptAns = await rpcPost(baseUrl, 'todo-action', {
    todoId: multiTodo.id,
    action: 'answer_question',
    offerId: mV2.offerId,
    answers: [{ questionId: 'q1', optionId: 'nonexistent-opt' }, { questionId: 'q2', optionId: 'local' }],
  })
  assert.equal(badOptAns.status, 400)
  assert.equal(badOptAns.body.code, ERROR_CODES.CARD_SCHEMA_INVALID)
  assert.equal(engine.db.getTodo(multiTodo.id).phase, 'confirm')
  assert.equal(engine.db.getCard(mV2.id).status, 'open')
  assert.equal(runtime.runs.length, runsBeforeBypass)

  // 3d: Missing required question q2 (even though q2 has recommended) -> 400 CARD_SCHEMA_INVALID, todo & card untouched!
  const partialAns = await rpcPost(baseUrl, 'todo-action', {
    todoId: multiTodo.id,
    action: 'answer_question',
    offerId: mV2.offerId,
    answers: [{ questionId: 'q1', optionId: 'a' }],
  })
  assert.equal(partialAns.status, 400)
  assert.equal(partialAns.body.code, ERROR_CODES.CARD_SCHEMA_INVALID)
  assert.equal(engine.db.getTodo(multiTodo.id).phase, 'confirm')
  assert.equal(engine.db.getCard(mV2.id).status, 'open')
  assert.equal(runtime.runs.length, runsBeforeBypass)

  // 3e: Legacy shorthand optionId-only on multi-question card (with offerId) -> MUST NOT resolve multi-question card!
  const shorthandMulti = await rpcPost(baseUrl, 'todo-action', {
    todoId: multiTodo.id,
    action: 'answer_question',
    offerId: mV2.offerId,
    optionId: 'a',
    note: '企图单题敷衍多题卡',
  })
  assert.equal(shorthandMulti.status, 400)
  assert.equal(shorthandMulti.body.code, ERROR_CODES.CARD_SCHEMA_INVALID)
  assert.equal(engine.db.getCard(mV2.id).status, 'open')
  assert.equal(runtime.runs.length, runsBeforeBypass)

  // 3f: Valid offerId + full multi-question answers with inline handwritten fallback -> 200 resolved + resumed!
  const validMultiAns = await rpcPost(baseUrl, 'todo-action', {
    todoId: multiTodo.id,
    action: 'answer_question',
    offerId: mV2.offerId,
    answers: [
      { questionId: 'q1', optionId: 'a' },
      { questionId: 'q2', somethingElse: '仅在灰度环境启用，周三再放全量' },
    ],
    note: '按此执行',
  })
  assert.equal(validMultiAns.status, 200, JSON.stringify(validMultiAns.body))
  assert.equal(engine.db.getCard(mV2.id).status, 'resolved')
  assert.equal(engine.db.getCard(mV2.id).resolution.answers[1].customText, '仅在灰度环境启用，周三再放全量')
  assert.equal(engine.db.getTodo(multiTodo.id).phase, 'building')
  assert.equal(runtime.runs.length, runsBeforeBypass + 1)
  assert.ok(runtime.runs.at(-1).prompt.includes('仅在灰度环境启用，周三再放全量'))

  // 3g: Extended single-question card (pro/con + custom questionId) also requires offerId!
  const { todo: extSingleTodo } = await engine.orchestrator.createTodo({
    projectId: projA.id, topicId: topicA.id, title: '扩展单题卡', kind: 'research',
  })
  const extAsk = await engine.orchestrator.askUser({
    todoId: extSingleTodo.id,
    title: '单题但带取舍说明',
    options: [{ id: 'opt-a', label: 'A', pro: '省事', con: '慢' }],
    caller: 'chief',
  })
  const extNoOffer = await rpcPost(baseUrl, 'todo-action', {
    todoId: extSingleTodo.id,
    action: 'answer_question',
    optionId: 'opt-a',
  })
  assert.equal(extNoOffer.status, 400)
  assert.equal(extNoOffer.body.code, ERROR_CODES.CARD_SCHEMA_INVALID)
  assert.equal(engine.db.getCard(extAsk.card.id).status, 'open')

  // --- 4. evidence[] cross-project isolation + fail-closed unreferenced attachment + allowlist redaction ---
  const attB = seedAttachment(engine.db, dataDir, 'att-projbshot1', { originalName: 'proj-b-secret.png', width: 1920, height: 1080 })
  const attA = seedAttachment(engine.db, dataDir, 'att-projashot1', { originalName: 'proj-a-valid.png', width: 800, height: 600 })
  const attMsgA = seedAttachment(engine.db, dataDir, 'att-msgprojA01', { originalName: 'proj-a-msg.png', width: 640, height: 480 })
  const attOrphan = seedAttachment(engine.db, dataDir, 'att-orphan0001', { originalName: 'orphan-unreferenced.png', width: 320, height: 240 })
  const docB = engine.db.saveDocument({
    projectId: projB.id,
    topicId: topicB.id,
    todoId: todoB.id,
    title: '项目B机密文档标题',
    kind: 'report',
    content: `SECRET_B_CONTENT ![b](/api/attachments/${attB.id})`,
  })
  const docA = engine.db.saveDocument({
    projectId: projA.id,
    topicId: topicA.id,
    todoId: todoA.id,
    title: '项目A合法文档标题',
    kind: 'report',
    content: `VALID_A_CONTENT ![a](/api/attachments/${attA.id})`,
  })
  // Same-project topic message references attMsgA so it is legitimately scoped to projA/topicA.
  engine.db.appendTopicMessage(topicA.id, {
    role: 'user',
    content: `附上截图 ![msg](/api/attachments/${attMsgA.id})`,
  })

  // 4a: Write-time rejection for cross-project references AND unreferenced/orphan attachments (default-deny).
  for (const deniedEv of [
    [{ kind: 'document', document_id: docB.id, label: '企图引用B文档' }],
    [{ kind: 'attachment', attachment_id: attB.id, label: '企图引用B附件' }],
    [{ kind: 'attachment', attachment_id: attOrphan.id, label: '企图绑定无引用附件' }],
    [{ kind: 'before_after', before: { kind: 'attachment', attachment_id: attB.id }, after: { kind: 'attachment', attachment_id: attA.id } }],
    [{ kind: 'before_after', before: { kind: 'attachment', attachment_id: attOrphan.id }, after: { kind: 'attachment', attachment_id: attA.id } }],
    [{ kind: 'repo_image', project_id: projB.id, path: 'assets/b-secret.png' }],
  ]) {
    const wAsk = await mcpCall(workerAUrl, 'ask_user', {
      todo_id: todoA.id,
      title: '越权或无引用证据测试',
      evidence: deniedEv,
    }, 401)
    assert.equal(wAsk.isError, true, `workerA ask_user must reject denied evidence: ${JSON.stringify(deniedEv)}`)

    const cCreate = await mcpCall(chiefUrl, 'create_card', {
      todo_id: todoA.id,
      kind: 'note',
      title: '总管越权或无引用证据测试',
      evidence: deniedEv,
    }, 402)
    assert.equal(cCreate.isError, true, `chief create_card must reject denied evidence: ${JSON.stringify(deniedEv)}`)
  }

  // Unbound topic cannot cite Project B document, unreferenced attachment, or any repo_image.
  assert.equal((await mcpCall(chiefUrl, 'ask_user', {
    topic_id: topicUnbound.id,
    title: '未绑定话题引B文档',
    evidence: [{ kind: 'document', document_id: docB.id }],
  }, 403)).isError, true)
  assert.equal((await mcpCall(chiefUrl, 'ask_user', {
    topic_id: topicUnbound.id,
    title: '未绑定话题引无引用附件',
    evidence: [{ kind: 'attachment', attachment_id: attOrphan.id }],
  }, 4031)).isError, true)
  assert.equal((await mcpCall(chiefUrl, 'ask_user', {
    topic_id: topicUnbound.id,
    title: '未绑定话题引仓库图',
    evidence: [{ kind: 'repo_image', path: 'assets/b-secret.png' }],
  }, 404)).isError, true)

  // Same-project already-referenced evidence (docA + attA from docA + attMsgA from topicA message + repo_image in projA) succeeds!
  const validEvCard = await mcpCall(chiefUrl, 'create_card', {
    todo_id: todoA.id,
    kind: 'note',
    title: '项目A合法证据卡',
    evidence: [
      { kind: 'document', document_id: docA.id },
      { kind: 'attachment', attachment_id: attA.id },
      { kind: 'attachment', attachment_id: attMsgA.id },
      { kind: 'repo_image', path: 'assets/a-ok.png' },
    ],
  }, 405)
  assert.equal(validEvCard.isError, false, validEvCard.text)
  assert.equal(validEvCard.parsed.card.evidence[0].exists, true)
  assert.equal(validEvCard.parsed.card.evidence[0].title, '项目A合法文档标题')
  assert.equal(validEvCard.parsed.card.evidence[1].exists, true)
  assert.equal(validEvCard.parsed.card.evidence[1].originalName, 'proj-a-valid.png')
  assert.equal(validEvCard.parsed.card.evidence[2].exists, true)
  assert.equal(validEvCard.parsed.card.evidence[2].originalName, 'proj-a-msg.png')
  assert.equal(validEvCard.parsed.card.evidence[3].exists, true)

  // 4b: Read-time enrichment MUST reconstruct allowlist-only redacted placeholders for unauthorized/unreferenced refs
  // (zero spread, zero IDs, zero paths, zero readable URLs, zero metadata, including before_after sub-refs!).
  const rawLeakyCard = engine.db.createCard({
    kind: 'note',
    projectId: projA.id,
    topicId: topicA.id,
    todoId: todoA.id,
    title: '直接落库越权与无引用证据脱敏校验',
    evidence: [
      { kind: 'document', documentId: docB.id, url: `/api/documents/${docB.id}`, label: 'B机密标签' },
      { kind: 'attachment', attachmentId: attB.id, url: `/api/attachments/${attB.id}`, label: 'B截图标签' },
      { kind: 'attachment', attachmentId: attOrphan.id, url: `/api/attachments/${attOrphan.id}`, label: '无引用附件标签' },
      { kind: 'repo_image', projectId: projB.id, path: 'assets/b-secret.png', url: `/api/projects/${projB.id}/image?path=assets%2Fb-secret.png` },
      {
        kind: 'before_after',
        before: { kind: 'attachment', attachmentId: attB.id, url: `/api/attachments/${attB.id}` },
        after: { kind: 'attachment', attachmentId: attA.id, url: `/api/attachments/${attA.id}` },
        isNew: false,
      },
      {
        kind: 'before_after',
        before: { kind: 'repo_image', projectId: projB.id, path: 'assets/b-secret.png', url: `/api/projects/${projB.id}/image?path=assets%2Fb-secret.png` },
        after: { kind: 'repo_image', projectId: projA.id, path: 'assets/a-ok.png', url: `/api/projects/${projA.id}/image?path=assets%2Fa-ok.png` },
        isNew: false,
      },
    ],
  })
  const readViaRpc = await rpcPost(baseUrl, 'get-card', { cardId: rawLeakyCard.id })
  assert.equal(readViaRpc.status, 200)
  const evRead = readViaRpc.body.result.card.evidence
  // Every unauthorized or unreferenced entry MUST be reconstructed strictly as { kind, exists: false, url: '' }!
  assert.deepEqual(evRead[0], { kind: 'document', exists: false, url: '' })
  assert.deepEqual(evRead[1], { kind: 'attachment', exists: false, url: '' })
  assert.deepEqual(evRead[2], { kind: 'attachment', exists: false, url: '' })
  assert.deepEqual(evRead[3], { kind: 'repo_image', exists: false, url: '' })
  // before_after: foreign attachment & foreign repo_image sub-refs stripped of ID/path/URL; same-project after preserved!
  assert.deepEqual(evRead[4].before, { kind: 'attachment', exists: false, url: '' })
  assert.equal(evRead[4].after.exists, true)
  assert.equal(evRead[4].after.attachmentId, attA.id)
  assert.equal(evRead[4].after.originalName, 'proj-a-valid.png')
  assert.deepEqual(evRead[5].before, { kind: 'repo_image', exists: false, url: '' })
  assert.equal(evRead[5].after.exists, true)
  assert.equal(evRead[5].after.path, 'assets/a-ok.png')

  // Full serialized RPC & MCP payloads MUST NOT contain any foreign/unreferenced IDs, paths, readable URLs, or metadata!
  const rpcSerialized = JSON.stringify(readViaRpc.body)
  const workerReadLeaky = await mcpCall(workerAUrl, 'get_card', { card_id: rawLeakyCard.id }, 406)
  assert.equal(workerReadLeaky.isError, false, workerReadLeaky.text)
  for (const leakedToken of [
    docB.id, `/api/documents/${docB.id}`, '项目B机密文档标题',
    attB.id, `/api/attachments/${attB.id}`, 'proj-b-secret.png',
    attOrphan.id, `/api/attachments/${attOrphan.id}`, 'orphan-unreferenced.png',
    projB.id, 'assets/b-secret.png', `/api/projects/${projB.id}/image`,
  ]) {
    assert.equal(rpcSerialized.includes(leakedToken), false, `RPC get-card leaked: ${leakedToken}`)
    assert.equal(workerReadLeaky.text.includes(leakedToken), false, `MCP get_card leaked: ${leakedToken}`)
  }
})
