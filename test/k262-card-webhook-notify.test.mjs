// @tier integration @area cards notify
// #262 Webhook Notification Verification for Actionable Declarative Cards:
// - `core.card.created` / `core.card.revised` wired to existing `ask_user` & `deploy_pending` switches (zero new switches)
// - Actionable open `decision` / `plan` / `delivery` cards trigger redacted notifications with deep links (`?card=`)
// - Read-only `note` / `auto_merged_summary` / `acknowledge`-only / closed / resolved-in-flight / `delivery_facts_drifted` cards do NOT trigger
// - Deduplicates cleanly with `core.todo.question`, `core.topic.waiting`, `core.todo.plan.ready`, `core.todo.created`, `core.todo.deploy.pending`
// - Quiet hours (Asia/Shanghai) and event/channel switches keep exact existing behavior
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, createOrchestrator, gitExec } from '../src/core/index.mjs'
import { createWebhookNotifier } from '../src/core/webhook-notify.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const KEY = 'SCT000000fakekey'
const SCT_OK = JSON.stringify({ code: 0, message: '', data: { pushid: '1', readkey: 'r' } })
const FEISHU_OK = JSON.stringify({ code: 0, msg: 'success' })
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

async function startReceiver(t, respond) {
  const hits = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    hits.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(raw) })
    respond(res, hits.length)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { hits, url: `http://127.0.0.1:${server.address().port}` }
}

async function startServerChan(t) {
  const hub = await startReceiver(t, res => res.end(SCT_OK))
  const prev = process.env.INFINITE_CODE_SERVERCHAN_BASE
  process.env.INFINITE_CODE_SERVERCHAN_BASE = hub.url
  t.after(() => {
    if (prev === undefined) delete process.env.INFINITE_CODE_SERVERCHAN_BASE
    else process.env.INFINITE_CODE_SERVERCHAN_BASE = prev
  })
  return hub
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

function setupNotifierHarness(t, { startTime = '2026-01-01T12:00:00+08:00' } = {}) {
  let now = Date.parse(startTime)
  const clock = () => now
  const advance = ms => { now += ms }
  const waits = []
  const { root: dataDir, defer } = tempDir(t, 'ic-k262-notify-')
  const core = createOrchestrator({
    dataDir,
    log: quiet,
    clock,
    emitEvent: () => {},
    notificationSleep: async ms => { waits.push(ms); advance(ms) },
    startupRecovery: false,
    drainOnStartup: false,
  })
  defer(() => core.dispose())
  const rpc = core.dispatchRpc
  const save = input => rpc('save-notifications', input)
  const history = async () => (await rpc('get-notifications')).deliveries
  const waitSettled = async count => {
    await waitUntil(async () => {
      const rows = await history()
      return rows.length === count && rows.every(r => r.outcome !== 'queued')
    }, { label: `wait for ${count} settled notification rows` })
    return history()
  }
  return { core, rpc, save, history, waitSettled, clock, advance, waits, dataDir }
}

test('#262-N1 显式 create_card（decision/plan/delivery）与部署红线触发外部通知，兼容旧 6 开关、深链、脱敏与缺省字段防崩', async t => {
  const sct = await startServerChan(t)
  const feishu = await startReceiver(t, res => res.end(FEISHU_OK))
  const { core, rpc, save, waitSettled } = setupNotifierHarness(t)

  // Event switch set stays 100% compatible with existing 6 keys (no new default-off switches)
  const initial = await rpc('get-notifications')
  assert.deepEqual(
    Object.keys(initial.settings.events).sort(),
    ['ask_user', 'build_failed', 'deploy_pending', 'gate_failed', 'merge_failed', 'merged'],
  )

  await save({
    serverchan: { key: KEY, enabled: true },
    feishu: { url: `${feishu.url}/hook`, enabled: true },
    events: { ask_user: true, deploy_pending: true },
    minIntervalSec: 0,
  })

  const project = core.db.createProject({ name: 'WishRun Demo', requireHumanForDeploy: true })
  const topic = core.db.createTopic({ title: '缓存与部署决策', projectId: project.id })

  // 1) Explicit decision card bound to todo + topic (with sensitive token in title -> must be redacted)
  const { todo: decTodo } = await core.createTodo({ projectId: project.id, topicId: topic.id, title: '队列路由重构' })
  const decRes = await core.createCard({
    kind: 'decision',
    todoId: decTodo.id,
    topicId: topic.id,
    projectId: project.id,
    title: '路由策略拍板 Bearer secret-abc-123',
    summary: '需要人类拍板队列策略',
    questions: [{
      id: 'q1',
      prompt: '选择策略？',
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    }],
    caller: 'chief',
  })
  await waitSettled(2) // serverchan + feishu
  assert.equal(sct.hits.length, 1)
  assert.equal(feishu.hits.length, 1)
  assert.ok(sct.hits[0].body.title.startsWith(`需你拍板 · #${decTodo.number} 队列路由重构`))
  assert.match(sct.hits[0].body.desp, /\*\*项目\*\*：WishRun Demo/)
  assert.match(sct.hits[0].body.desp, /\*\*话题\*\*：T-01 缓存与部署决策/)
  assert.ok(!sct.hits[0].body.desp.includes('secret-abc-123'), 'ServerChan redacts token in card title')
  assert.ok(!feishu.hits[0].body.content.text.includes('secret-abc-123'), 'Feishu redacts token in card title')
  const decLink = /\[打开看板\]\(([^)]+)\)/.exec(sct.hits[0].body.desp)?.[1]
  assert.ok(decLink)
  const decUrl = new URL(decLink)
  assert.equal(decUrl.searchParams.get('todo'), decTodo.id)
  assert.equal(decUrl.searchParams.get('card'), decRes.card.id)
  assert.ok(feishu.hits[0].body.content.text.includes(`card=${decRes.card.id}`))

  // 2) Explicit plan card bound to todo
  const { todo: planTodo } = await core.createTodo({ projectId: project.id, topicId: topic.id, title: '数据层拆分任务' })
  const planRes = await core.createCard({
    kind: 'plan',
    todoId: planTodo.id,
    title: '数据层拆分实施方案',
    body: '详见架构图',
    actions: [{ id: 'confirm_plan' }, { id: 'request_changes' }],
    caller: 'chief',
  })
  await waitSettled(4)
  assert.equal(sct.hits.length, 2)
  assert.ok(sct.hits[1].body.title.startsWith(`需你拍板 · #${planTodo.number} 数据层拆分任务`))
  const planUrl = new URL(/\[打开看板\]\(([^)]+)\)/.exec(sct.hits[1].body.desp)[1])
  assert.equal(planUrl.searchParams.get('todo'), planTodo.id)
  assert.equal(planUrl.searchParams.get('card'), planRes.card.id)

  // 3) Explicit delivery card with `complete` (workspace acceptance) -> triggers ask_user with ?todo=&card=
  const { todo: accTodo } = await core.createTodo({ projectId: project.id, title: '交付验收确认任务' })
  const accRes = await core.createCard({
    kind: 'delivery',
    todoId: accTodo.id,
    title: '交付验收待拍板',
    summary: '请验收后完成',
    actions: [{ id: 'complete' }, { id: 'request_changes' }],
    caller: 'chief',
  })
  await waitSettled(6)
  assert.equal(sct.hits.length, 3)
  assert.ok(sct.hits[2].body.title.startsWith(`需你拍板 · #${accTodo.number} 交付验收确认任务`))
  const accUrl = new URL(/\[打开看板\]\(([^)]+)\)/.exec(sct.hits[2].body.desp)[1])
  assert.equal(accUrl.searchParams.get('todo'), accTodo.id)
  assert.equal(accUrl.searchParams.get('card'), accRes.card.id)

  // 4) Topic-only decision card (no todoId) -> loads topic/project from DB cleanly & links ?topic=&card=
  const topic2 = core.db.createTopic({ title: '跨仓话题取舍', projectId: project.id })
  const topicCard = await core.createCard({
    kind: 'decision',
    topicId: topic2.id,
    title: '跨仓架构选型',
    questions: [{ id: 'q1', prompt: '选哪个？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }],
    caller: 'chief',
  })
  await waitSettled(8)
  assert.equal(sct.hits.length, 4)
  assert.equal(sct.hits[3].body.title, '需你拍板 · T-02 跨仓话题取舍')
  const topicUrl = new URL(/\[打开看板\]\(([^)]+)\)/.exec(sct.hits[3].body.desp)[1])
  assert.equal(topicUrl.searchParams.get('topic'), topic2.id)
  assert.equal(topicUrl.searchParams.get('card'), topicCard.card.id)

  // 5) Project-only standalone decision card (no todoId, no topicId) -> never crashes & links ?card=
  const orphanCard = await core.createCard({
    kind: 'decision',
    projectId: project.id,
    title: '全局架构选型确认',
    questions: [{ id: 'q1', prompt: '确认？', options: [{ id: 'yes', label: '是' }, { id: 'no', label: '否' }] }],
    caller: 'chief',
  })
  await waitSettled(10)
  assert.equal(sct.hits.length, 5)
  assert.equal(sct.hits[4].body.title, '需你拍板 · 全局架构选型确认')
  assert.match(sct.hits[4].body.desp, /\*\*卡片\*\*：全局架构选型确认/)
  assert.equal(new URL(/\[打开看板\]\(([^)]+)\)/.exec(sct.hits[4].body.desp)[1]).searchParams.get('card'), orphanCard.card.id)

  // 6) Explicit delivery card with `approve_deploy` -> maps to deploy_pending (`部署待放行`)
  const { todo: relTodo } = await core.createTodo({ projectId: project.id, title: '手工放行生产发布', kind: 'ops' })
  const depRes = await core.createCard({
    kind: 'delivery',
    todoId: relTodo.id,
    title: '生产发布审批',
    actions: [{ id: 'approve_deploy' }],
    caller: 'chief',
  })
  await waitSettled(12)
  assert.equal(sct.hits.length, 6)
  assert.ok(sct.hits[5].body.title.startsWith(`部署待放行 · #${relTodo.number} 手工放行生产发布`))
  const depUrl = new URL(/\[打开看板\]\(([^)]+)\)/.exec(sct.hits[5].body.desp)[1])
  assert.equal(depUrl.searchParams.get('todo'), relTodo.id)
  assert.equal(depUrl.searchParams.get('card'), depRes.card.id)

  // 7) Direct notifier resilience: card referencing a missing/deleted todoId never crashes
  const notifier = createWebhookNotifier({ db: core.db, log: quiet, sleep: async () => {} })
  t.after(() => notifier.dispose())
  const fakeMissingCard = core.db.createCard({
    kind: 'decision',
    title: '缺省关联容错卡片',
    questions: [{ id: 'q1', prompt: 'ok?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }],
    authorRole: 'chief',
  })
  notifier.enqueue('core.card.created', { card: { ...fakeMissingCard, todoId: 'td-missing-999', projectId: 'proj-missing-999' } })
  await waitUntil(() => sct.hits.length === 7, { label: 'missing-todo card falls back safely to cardId' })
  assert.equal(sct.hits[6].body.title, '需你拍板 · 缺省关联容错卡片')
  assert.equal(new URL(/\[打开看板\]\(([^)]+)\)/.exec(sct.hits[6].body.desp)[1]).searchParams.get('card'), fakeMissingCard.id)
})

test('#262-N2 排除非阻断/只读/已关闭卡片：note、auto_merged 摘要、acknowledge-only、requireHumanForDeploy=false 与已 resolve 均不推送', async t => {
  const sct = await startServerChan(t)
  const { core, save, history } = setupNotifierHarness(t)
  await save({
    serverchan: { key: KEY, enabled: true },
    events: { ask_user: true, deploy_pending: true },
    minIntervalSec: 0,
  })

  const project = core.db.createProject({ name: 'Quiet Nonblock', requireHumanForDeploy: true })
  const noDeployProj = core.db.createProject({ name: 'No Deploy Gate', requireHumanForDeploy: false })
  const { todo: doneTodo } = await core.createTodo({ projectId: project.id, title: '已完成自动合入卡' })
  core.db.updateTodo(doneTodo.id, { phase: 'done', mergeCommitSha: 'abcdef1234567890abcdef1234567890abcdef12' })
  const { todo: infoTodo } = await core.createTodo({ projectId: project.id, title: '信息提示任务' })
  const { todo: noGateDeployTodo } = await core.createTodo({ projectId: noDeployProj.id, title: '无需审批部署', kind: 'deploy' })

  // 1) Explicit read-only `note` card -> MUST NOT notify
  await core.createCard({ kind: 'note', projectId: project.id, title: '只读记录卡', summary: '仅供参考', caller: 'chief' })
  // 2) Auto-merged read-only summary `note` card -> MUST NOT notify `ask_user`
  await core.createAutoMergedSummaryCard(doneTodo.id, { mergeRes: { mergeCommitSha: 'abcdef1234567890abcdef1234567890abcdef12' } })
  // 3) Delivery card with ONLY `acknowledge` (non-blocking info) -> MUST NOT notify
  await core.createCard({ kind: 'delivery', todoId: infoTodo.id, title: '仅知悉提示', actions: [{ id: 'acknowledge' }], caller: 'chief' })
  // 4) Plan card with ONLY `acknowledge` -> MUST NOT notify
  await core.createCard({ kind: 'plan', todoId: infoTodo.id, title: '只读方案备忘', body: '仅供知悉', actions: [{ id: 'acknowledge' }], caller: 'chief' })
  // 5) Deploy delivery card on project with requireHumanForDeploy=false -> MUST NOT notify
  await core.createCard({ kind: 'delivery', todoId: noGateDeployTodo.id, title: '无需人工审批的部署', actions: [{ id: 'approve_deploy' }], caller: 'chief' })
  // 6) Direct `delivery_facts_drifted` & resolved/declined/put_aside cards -> MUST NOT notify
  const notifier = createWebhookNotifier({ db: core.db, log: quiet, sleep: async () => {} })
  t.after(() => notifier.dispose())
  notifier.enqueue('core.card.revised', {
    card: { id: 'card-drift', kind: 'delivery', status: 'open', title: 'drift', actions: [{ id: 'approve_merge' }] },
    trigger: 'delivery_facts_drifted',
  })
  for (const closedStatus of ['resolved', 'declined', 'put_aside']) {
    notifier.enqueue('core.card.created', {
      card: { id: `card-${closedStatus}`, kind: 'decision', status: closedStatus, title: '已关闭卡片' },
    })
  }

  await flushMicrotasks()
  assert.equal(sct.hits.length, 0, 'non-actionable / note / auto_merged / closed cards must never send external push')
  assert.equal((await history()).length, 0)

  // 7) Open decision card pushes once; resolving it triggers no additional push
  const openDecision = await core.createCard({
    kind: 'decision',
    projectId: project.id,
    title: '随后被解决的卡',
    questions: [{ id: 'q1', prompt: '选一个', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }],
    caller: 'chief',
  })
  await waitUntil(() => sct.hits.length === 1, { label: 'open decision card pushes once' })
  await core.resolveCard({
    cardId: openDecision.card.id,
    offerId: openDecision.card.offerId,
    answers: [{ questionId: 'q1', optionId: 'a' }],
    caller: 'user',
    humanApproved: true,
  })
  await flushMicrotasks()
  assert.equal(sct.hits.length, 1)
})

test('#262-N3 队列等待期间卡片已被人类处理：deliver 阶段自动取消发送（outcome=cancelled）', async t => {
  const sct = await startServerChan(t)
  let releaseWait
  let waitEntered = false
  const { root: dataDir, defer } = tempDir(t, 'ic-k262-cancel-inflight-')
  const now = Date.parse('2026-01-01T12:00:00+08:00')
  const core = createOrchestrator({
    dataDir,
    log: quiet,
    clock: () => now,
    emitEvent: () => {},
    notificationSleep: () => new Promise(resolve => {
      waitEntered = true
      releaseWait = resolve
    }),
    startupRecovery: false,
    drainOnStartup: false,
  })
  defer(() => core.dispose())

  await core.dispatchRpc('save-notifications', {
    serverchan: { key: KEY, enabled: true },
    events: { ask_user: true },
    minIntervalSec: 30,
  })
  const project = core.db.createProject({ name: 'Inflight Cancel' })

  // Card 1 sends immediately (sets lastAttempt)
  await core.createCard({
    kind: 'decision',
    projectId: project.id,
    title: '第一张拍板卡',
    questions: [{ id: 'q1', prompt: 'Q1', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }],
    caller: 'chief',
  })
  await waitUntil(() => sct.hits.length === 1, { label: 'first card sent' })

  // Card 2 enters minIntervalSec wait; resolve it before spacing finishes!
  const card2 = await core.createCard({
    kind: 'decision',
    projectId: project.id,
    title: '等待期间已解决的拍板卡',
    questions: [{ id: 'q1', prompt: 'Q2', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }],
    caller: 'chief',
  })
  await waitUntil(() => waitEntered, { label: 'second card waiting in spacing queue' })
  await core.resolveCard({
    cardId: card2.card.id,
    offerId: card2.card.offerId,
    answers: [{ questionId: 'q1', optionId: 'a' }],
    caller: 'user',
    humanApproved: true,
  })
  releaseWait()

  await waitUntil(async () => {
    const rows = (await core.dispatchRpc('get-notifications')).deliveries
    return rows.length === 2 && rows.every(r => r.outcome !== 'queued')
  }, { label: 'second delivery settled as cancelled' })

  const rows = (await core.dispatchRpc('get-notifications')).deliveries
  assert.equal(rows[0].outcome, 'cancelled', 'card resolved while queued must cancel instead of pushing stale alert')
  assert.equal(sct.hits.length, 1, 'no stale push sent after card was resolved')
})

test('#262-N4 去重与计数合并：ask_user + create_card、deploy 创建 + 自动卡片、窗口内修订均只推一次；静默时段与开关语义不变', async t => {
  const sct = await startServerChan(t)
  const { core, save, history, waitSettled, advance } = setupNotifierHarness(t, { startTime: '2026-01-01T12:00:00+08:00' })

  await save({
    serverchan: { key: KEY, enabled: true },
    events: { ask_user: true, deploy_pending: true },
    quiet: { enabled: true, start: '00:00', end: '08:00' },
    minIntervalSec: 0,
    windowMinutes: 10,
  })
  const project = core.db.createProject({ name: 'Dedup Repo', requireHumanForDeploy: true })

  // 1) Todo-bound askUser + explicit create_card(decision) on same todo within window -> 1 push, count=2
  const { todo: todo1 } = await core.createTodo({ projectId: project.id, title: '去重验证任务' })
  await core.askUser({ todoId: todo1.id, title: '请拍板方案' })
  await core.createCard({
    kind: 'decision',
    todoId: todo1.id,
    title: '补充拍板卡片',
    questions: [{ id: 'q1', prompt: '选哪个', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }] }],
    caller: 'chief',
  })
  const afterTodoAsk = await waitSettled(1)
  assert.equal(sct.hits.length, 1, 'ask_user + create_card on same todo sends only 1 push')
  assert.equal(afterTodoAsk[0].count, 2, 'dedup row merges count to 2')

  // 2) Topic-bound askUser + explicit create_card(decision) on same topic within window -> 1 push, count=2
  const topic = core.db.createTopic({ title: '话题去重测试', projectId: project.id })
  await core.askUser({ topicId: topic.id, title: '话题决策一' })
  await core.createCard({
    kind: 'decision',
    topicId: topic.id,
    title: '话题决策补充',
    questions: [{ id: 'q1', prompt: '选哪个', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }] }],
    caller: 'chief',
  })
  const afterTopicAsk = await waitSettled(2)
  assert.equal(sct.hits.length, 2, 'topic ask_user + create_card sends only 1 push')
  assert.equal(afterTopicAsk[0].count, 2)

  // 3) Deploy todo creation (core.todo.created + auto deploy delivery core.card.created) -> 1 deploy_pending push!
  const { todo: depTodo } = await core.createTodo({ projectId: project.id, title: '生产发布任务', kind: 'deploy' })
  const depCard = core.db.findActiveCard({ todoId: depTodo.id, kind: 'delivery' })
  assert.ok(depCard, 'deploy delivery card auto-created')
  // Revising the deploy card inside the same window also merges without a second push
  await core.createCard({
    cardId: depCard.id,
    kind: 'delivery',
    todoId: depTodo.id,
    title: depCard.title,
    summary: '补充发布检查清单',
    actions: [{ id: 'approve_deploy' }],
    caller: 'chief',
  })
  const afterDeploy = await waitSettled(3)
  assert.equal(sct.hits.length, 3, 'deploy todo + auto delivery card + revision sends only 1 push')
  assert.equal(afterDeploy[0].event, 'deploy_pending')
  assert.equal(afterDeploy[0].count, 3)

  // 4) Event switch off: disabling ask_user stops decision/plan/delivery(non-deploy) pushes
  await save({ events: { ask_user: false, deploy_pending: true } })
  await core.createCard({
    kind: 'decision',
    projectId: project.id,
    title: '开关关闭时的决策卡',
    questions: [{ id: 'q1', prompt: 'Q', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }],
    caller: 'chief',
  })
  await flushMicrotasks()
  assert.equal(sct.hits.length, 3, 'ask_user=false suppresses decision card push')

  // 5) Re-enable ask_user, advance into Beijing quiet hours (00:30 Asia/Shanghai = +12.5h from 12:00) -> silent!
  await save({ events: { ask_user: true, deploy_pending: true } })
  advance(12.5 * 3600_000) // 00:30+08:00
  const { todo: quietTodo } = await core.createTodo({ projectId: project.id, title: '静默期任务' })
  await core.createCard({
    kind: 'plan',
    todoId: quietTodo.id,
    title: '凌晨静默期方案卡',
    body: '静默期间不应推送',
    caller: 'chief',
  })
  await flushMicrotasks()
  assert.equal(sct.hits.length, 3, 'quiet hours 00:00-08:00 still suppresses card pushes')
  assert.equal((await history()).length, 3, 'quiet hours writes no delivery row (existing behavior preserved)')

  // Advance to 08:01 Asia/Shanghai (+7h 31m) -> notifications resume cleanly!
  advance((7 * 60 + 31) * 60_000)
  const { todo: wakeTodo } = await core.createTodo({ projectId: project.id, title: '清晨方案任务' })
  await core.createCard({
    kind: 'plan',
    todoId: wakeTodo.id,
    title: '清晨恢复后方案卡',
    body: '08:00 后恢复推送',
    caller: 'chief',
  })
  await waitSettled(4)
  assert.equal(sct.hits.length, 4)
  assert.ok(sct.hits[3].body.title.startsWith(`需你拍板 · #${wakeTodo.number} 清晨方案任务`))
})

test('#262-N5 端到端闭环：默认自动合入卡不推 ask_user（只推 merged）；手动合入/未审合入/方案卡均正确触发且去重', async t => {
  const sct = await startServerChan(t)
  const { root } = tempDir(t, 'ic-k262-notify-e2e-')
  const dataDir = join(root, 'data')
  const repoDir = join(root, 'repo')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@example.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test CI'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const v = 1\n')
  writeFileSync(join(repoDir, 'check.mjs'), 'process.exit(0)\n')
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'init'], { cwd: repoDir })

  let engine
  let runtime
  let seq = 1
  const sessions = new Map()
  const listeners = new Set()
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId, cwd }) { sessions.set(sessionId, { sessionId, cwd }); return { sessionId } },
    async prompt(sessionId) {
      const meta = sessions.get(sessionId)
      const rtSession = runtime.getSession(sessionId)
      const title = rtSession?.title || ''
      let reply
      if (title.startsWith('Review #')) {
        reply = '审查通过。\nVERDICT: APPROVED'
      } else if (title.includes('方案任务')) {
        reply = '### 实施方案\n1. 先出方案后实施。'
      } else {
        seq += 1
        writeFileSync(join(meta.cwd, 'src', 'app.mjs'), `export const v = ${seq}\n`)
        reply = '改动完成。'
      }
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: reply })
      return { finishReason: 'stop' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
  runtime = createSessionRuntime({
    dataDir,
    adapter,
    log: quiet,
    emitPluginEvent: (type, data) => { void engine?.handleRuntimeEvent({ type, data }) },
  })
  engine = createCoreEngine({ dataDir, workspaceDir: root, runtime, log: quiet })
  const web = createStandaloneServer({ core: engine, runtime, log: quiet })
  t.after(async () => {
    await web.close()
    await engine.dispose()
    runtime.close()
  })
  await web.listen(0)

  await engine.dispatchRpc('save-notifications', {
    serverchan: { key: KEY, enabled: true },
    events: { ask_user: true, merged: true, deploy_pending: true },
    minIntervalSec: 0,
  })

  // A) Auto-merge project: completes & merges -> ONLY `merged` push (NO `ask_user` from auto_merged summary note!)
  const { project: autoProj } = await engine.dispatchRpc('add-project', {
    name: 'Auto Merge Proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    autoMergeAfterReview: true,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { todo: autoTodo } = await engine.orchestrator.createTodo({ projectId: autoProj.id, title: '自动合入任务' })
  await engine.orchestrator.startBuild({ todoId: autoTodo.id })
  await waitUntil(() => engine.db.getTodo(autoTodo.id)?.phase === 'review', { label: 'autoTodo build review' })
  await engine.orchestrator.runIndependentReview({ todoId: autoTodo.id, caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(autoTodo.id)?.phase === 'done', { label: 'autoTodo done' })
  await waitUntil(() => sct.hits.length === 1, { label: 'merged notification sent' })
  await flushMicrotasks()
  assert.equal(sct.hits.length, 1, 'auto-merged summary note must NOT trigger ask_user notification')
  assert.ok(sct.hits[0].body.title.startsWith(`任务已合入 · #${autoTodo.number}`))

  // B) Manual-merge project (`autoMergeAfterReview=false`): review APPROVED -> delivery card triggers `ask_user`!
  const { project: manualProj } = await engine.dispatchRpc('add-project', {
    name: 'Manual Merge Proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    autoMergeAfterReview: false,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { todo: manualTodo } = await engine.orchestrator.createTodo({ projectId: manualProj.id, title: '手动合入确认任务' })
  await engine.orchestrator.startBuild({ todoId: manualTodo.id })
  await waitUntil(() => engine.db.getTodo(manualTodo.id)?.phase === 'review', { label: 'manualTodo review' })
  await engine.orchestrator.runIndependentReview({ todoId: manualTodo.id, caller: 'chief' })
  await waitUntil(() => sct.hits.length === 2, { label: 'manual-merge delivery card triggers ask_user push after APPROVED review' })
  assert.ok(sct.hits[1].body.title.startsWith(`需你拍板 · #${manualTodo.number} 手动合入确认任务`))
  const manualCard = engine.db.findActiveCard({ todoId: manualTodo.id, kind: 'delivery' })
  assert.ok(manualCard)
  const link = new URL(/\[打开看板\]\(([^)]+)\)/.exec(sct.hits[1].body.desp)[1])
  assert.equal(link.searchParams.get('todo'), manualTodo.id)
  assert.equal(link.searchParams.get('card'), manualCard.id)

  // C) PLAN_READY emits both `core.todo.plan.ready` and `core.card.created` -> deduplicated to 1 `ask_user` push!
  const { todo: planTodo } = await engine.orchestrator.createTodo({ projectId: manualProj.id, title: '方案任务', withPlan: true })
  await engine.orchestrator.startBuild({ todoId: planTodo.id, withPlan: true })
  await waitUntil(() => engine.db.getTodo(planTodo.id)?.phase === 'confirm', { label: 'planTodo confirm' })
  await waitUntil(() => sct.hits.length === 3, { label: 'plan ready triggers ask_user once' })
  await flushMicrotasks()
  assert.equal(sct.hits.length, 3, 'PLAN_READY + auto plan card sends only 1 push')
  assert.ok(sct.hits[2].body.title.startsWith(`需你拍板 · #${planTodo.number} 方案任务`))

  // D) Unreviewed merge guard: user triggers mergeBuild without confirmUnreviewed -> synthesizes unreviewed delivery card -> triggers `ask_user`!
  const { todo: unrevTodo } = await engine.orchestrator.createTodo({ projectId: manualProj.id, title: '未审合入确认任务' })
  await engine.orchestrator.startBuild({ todoId: unrevTodo.id })
  await waitUntil(() => engine.db.getTodo(unrevTodo.id)?.phase === 'review', { label: 'unrevTodo review' })
  await assert.rejects(
    engine.orchestrator.mergeBuild({ todoId: unrevTodo.id, caller: 'user' }),
    /未审合入/,
  )
  await waitUntil(() => sct.hits.length === 4, { label: 'unreviewed merge delivery card triggers ask_user push' })
  assert.ok(sct.hits[3].body.title.startsWith(`需你拍板 · #${unrevTodo.number} 未审合入确认任务`))
})
