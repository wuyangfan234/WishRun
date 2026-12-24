// @tier integration @area todos merge
// #304 Build and review settlement moved out of the orchestrator. These cases use only the public engine surface
// (createOrchestrator, flushPendingTodoOutbox, and createCoreEngine with a real session runtime for held stops), so
// the same file runs unchanged against the pre-split orchestrator (base 1d609682) to show that terminal states,
// events, wakes and their order did not change.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createCoreEngine } from '../src/core/index.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const appliedAt = 1_800_000_000_000
const timestamp = appliedAt + 100
const sha = ch => ch.repeat(40)

function fixture(t, { run = null } = {}) {
  const { root, defer } = tempDir(t, 'ic-k304-')
  const pending = new Map()
  const steps = []
  const events = []
  const runs = []
  // Stamps and events in one order, each tagged with its card, for per-card sequence checks.
  const trail = []
  const runtime = {
    listPendingOutbox({ todoId, topicId, sessionId } = {}) {
      return [...pending.values()].filter(row => (!todoId || row.todoId === todoId)
        && (!topicId || row.topicId === topicId) && (!sessionId || row.sessionId === sessionId))
    },
    getOutboxEntry: id => pending.get(id),
    markOutboxApplied(runId, at) {
      // Read through another connection: a stamp before the commit would see no row.
      const committed = reader.prepare('SELECT applied_at FROM applied_settlements WHERE run_id = ?').get(runId)
      steps.push(['stamp', runId, at, committed?.applied_at ?? null])
      trail.push([`stamp:${committed?.applied_at === at ? 'committed' : 'uncommitted'}`, pending.get(runId)?.todoId ?? ''])
      pending.delete(runId)
    },
    run(sessionId, prompt, opts = {}) {
      runs.push({ sessionId, prompt, settlement: opts.settlement })
      if (run) return run(sessionId, prompt, opts)
      return { run_id: `run-${runs.length}` }
    },
  }
  t.mock.method(Date, 'now', () => timestamp)
  const core = createOrchestrator({
    dataDir: join(root, 'data'), workspaceDir: root, runtime, clock: () => appliedAt, log: {},
    startupRecovery: false, drainOnStartup: false,
    emitEvent(type, payload) {
      steps.push(type)
      events.push([type, payload])
      trail.push([type, payload?.todo?.id ?? payload?.todoId ?? ''])
    },
  })
  defer(() => core.dispose())
  const { db } = core
  const reader = new DatabaseSync(db.dbPath, { readOnly: true })
  defer(() => reader.close())
  const { id: topicId } = db.createTopic({ title: '跟进', autopilot: false, sessionId: 'chief-session' })
  const flush = todoId => core.flushPendingTodoOutbox({ todoId })
  const sequenceOf = todoId => trail.filter(([, id]) => id === todoId).map(([kind]) => kind)
  return { core, db, root, topicId, pending, steps, events, runs, flush, sequenceOf }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function initRepo(root) {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'k304@example.invalid'])
  git(repo, ['config', 'user.name', 'k304'])
  writeFileSync(join(repo, 'README.md'), '# k304\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'init'])
  return repo
}

function addWorktree(repo, root, name) {
  const wt = join(root, name)
  git(repo, ['worktree', 'add', '-b', name, wt, 'main'])
  writeFileSync(join(wt, `${name}.txt`), `${name}\n`)
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', name])
  return { wt, head: git(wt, ['rev-parse', 'HEAD']) }
}

const wakes = events => events.filter(([type]) => type === 'core.wake').map(([, p]) => p.trigger)
const applied = (db, runId) => db.getAppliedSettlement(runId)?.result

test('#304 构建终态逐类结算一次：提交后再回写和广播，唤醒在事件之后；重复回放只回写', async t => {
  const { db, topicId, pending, steps, events, flush } = fixture(t)
  const { id: projectId } = db.createProject({ name: '构建' })
  const card = (title, kind) => db.createTodo({ projectId, topicId, title, kind, phase: 'building', sessionId: `s-${title}` })

  const plain = card('纯代码', 'code')
  const okRow = { runId: 'build-ok', todoId: plain.id, sessionId: plain.sessionId, terminalKind: 'completed', payload: { stage: 'build', reply: '已完成' } }
  pending.set(okRow.runId, okRow)
  assert.deepEqual((await flush(plain.id)).applied, [{ runId: 'build-ok', todoId: plain.id, stage: 'build', terminalKind: 'completed' }])
  const done = db.getTodo(plain.id)
  assert.equal(done.phase, 'review')
  assert.deepEqual(done.timeline.at(-1), { at: appliedAt, event: '构建完成，进入待验收（review）' })
  assert.deepEqual(applied(db, 'build-ok'), { stage: 'build', outcome: 'completed', phase: 'review' })
  assert.deepEqual(steps, [['stamp', 'build-ok', appliedAt, appliedAt], 'core.todo.build.completed', 'core.wake'])
  assert.deepEqual(events[0][1], { todo: done, timestamp })
  assert.deepEqual(wakes(events), ['build_completed'])

  // Replaying the same outbox row only acknowledges it again.
  steps.length = 0
  events.length = 0
  pending.set(okRow.runId, okRow)
  assert.deepEqual((await flush(plain.id)).applied, [])
  assert.deepEqual(steps, [['stamp', 'build-ok', appliedAt, appliedAt]])
  assert.deepEqual(db.getTodo(plain.id), done)

  const text = card('文本', 'content')
  steps.length = 0
  events.length = 0
  pending.set('build-thin', { runId: 'build-thin', todoId: text.id, sessionId: text.sessionId, terminalKind: 'completed', payload: { stage: 'build', reply: '好' } })
  await flush(text.id)
  const rejected = db.getTodo(text.id)
  assert.equal(rejected.deliverable.delivered, false)
  assert.equal(applied(db, 'build-thin').outcome, 'deliverable_rejected')
  assert.deepEqual(steps.slice(1), ['core.todo.deliverable.rejected', 'core.wake'])
  assert.deepEqual(wakes(events), ['deliverable_insufficient'])

  const broken = card('失败', 'code')
  steps.length = 0
  events.length = 0
  const failure = { code: 'unknown', remedy: '检查日志', matchedRuleId: '' }
  pending.set('build-fail', {
    runId: 'build-fail', todoId: broken.id, sessionId: broken.sessionId, terminalKind: 'failed',
    payload: { stage: 'build', error: '构建会话崩溃', diagnosedFailure: failure },
  })
  await flush(broken.id)
  const failed = db.getTodo(broken.id)
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.lastError, '构建会话崩溃')
  assert.equal(failed.failedCount, 1)
  assert.deepEqual(failed.timeline.at(-1), {
    at: appliedAt, event: '构建失败：构建会话崩溃（建议处置：检查日志）', kind: 'run.failed',
    error: '构建会话崩溃', errorCode: 'unknown', remedy: '检查日志', matchedRuleId: '',
  })
  assert.deepEqual(applied(db, 'build-fail'), { stage: 'build', outcome: 'failed', phase: 'failed', errorCode: 'unknown' })
  assert.deepEqual(steps.slice(1), ['core.todo.build.failed', 'core.wake'])
  assert.deepEqual(events[0][1], { todo: failed, error: '构建会话崩溃', errorCode: 'unknown', remedy: '检查日志', matchedRuleId: '', timestamp })
  assert.deepEqual(wakes(events), ['build_failed'])
  assert.deepEqual(db.listWorkJournal({ todoId: broken.id }).map(r => r.eventKind), ['failed'])

  const halted = card('停止', 'code')
  steps.length = 0
  events.length = 0
  pending.set('build-stop', { runId: 'build-stop', todoId: halted.id, sessionId: halted.sessionId, terminalKind: 'stopped', payload: { stage: 'build' } })
  await flush(halted.id)
  const stopped = db.getTodo(halted.id)
  assert.equal(stopped.phase, 'todo')
  assert.deepEqual(stopped.timeline.at(-1), { at: appliedAt, event: '构建运行已中止，退回待开始' })
  assert.deepEqual(steps.slice(1), ['core.todo.build.stopped'])
  assert.deepEqual(events[0][1], { todo: stopped, sessionId: halted.sessionId, runId: 'build-stop', timestamp })
})

test('#304 审查结论绑定派审 SHA，返工按次计数，超过上限转待拍板，重复回放不重复计数', async t => {
  const { db, topicId, pending, steps, events, flush } = fixture(t)
  db.updateSettings({ maxAutoReworks: 2 })
  const { id: projectId } = db.createProject({ name: '审查' })
  const card = (title, reworkCount = 0) => db.createTodo({
    projectId, topicId, title, phase: 'reviewing', reviewSessionId: `r-${title}`, reworkCount,
  })
  const reviewRow = (todo, runId, reply) => ({
    runId, todoId: todo.id, sessionId: todo.reviewSessionId, terminalKind: 'completed',
    payload: { stage: 'review', reply, targetHeadSha: sha('c') },
  })

  const ok = card('通过')
  pending.set('rev-ok', reviewRow(ok, 'rev-ok', '核对完毕。\nVERDICT: APPROVED'))
  await flush(ok.id)
  const approved = db.getTodo(ok.id)
  assert.equal(approved.phase, 'review')
  assert.equal(approved.reviewSha, sha('c'))
  assert.equal(approved.review.verdict, 'APPROVED')
  assert.equal(approved.review.headSha, sha('c'))
  assert.equal(approved.review.reviewedAt, appliedAt)
  assert.deepEqual(applied(db, 'rev-ok'), {
    stage: 'review', outcome: 'approved', verdict: 'APPROVED', phase: 'review', reviewSha: sha('c'), canAutoMerge: false,
  })
  assert.equal(steps[0][0], 'stamp')
  assert.equal(steps[1], 'core.todo.review.approved')
  assert.equal(steps.at(-1), 'core.wake')
  assert.deepEqual(wakes(events), ['review_approved'])

  const redo = card('返工')
  steps.length = 0
  events.length = 0
  const redoRow = reviewRow(redo, 'rev-redo', '缺少测试。\nVERDICT: CHANGES_REQUESTED')
  pending.set('rev-redo', redoRow)
  await flush(redo.id)
  const parked = db.getTodo(redo.id)
  assert.equal(parked.phase, 'review')
  assert.equal(parked.reworkCount, 1)
  assert.equal(parked.reviewSha, '')
  assert.match(parked.timeline.at(-1).event, /第 1\/2 次/)
  assert.deepEqual(steps.slice(1), ['core.todo.review.changes_requested', 'core.wake'])
  assert.deepEqual(wakes(events), ['review_changes_requested'])
  steps.length = 0
  events.length = 0
  pending.set('rev-redo', redoRow)
  assert.deepEqual((await flush(redo.id)).applied, [])
  assert.deepEqual(steps, [['stamp', 'rev-redo', appliedAt, appliedAt]])
  assert.deepEqual(db.getTodo(redo.id), parked)

  // Reaching exactly the ceiling still reworks automatically; only going past it escalates.
  const edge = card('临界', 1)
  steps.length = 0
  events.length = 0
  pending.set('rev-edge', reviewRow(edge, 'rev-edge', '还差一点。\nVERDICT: CHANGES_REQUESTED'))
  await flush(edge.id)
  const atCeiling = db.getTodo(edge.id)
  assert.equal(atCeiling.phase, 'review')
  assert.equal(atCeiling.reworkCount, 2)
  assert.equal(atCeiling.question, null)
  assert.match(atCeiling.timeline.at(-1).event, /第 2\/2 次/)
  assert.deepEqual(steps.slice(1), ['core.todo.review.changes_requested', 'core.wake'])
  assert.deepEqual(wakes(events), ['review_changes_requested'])

  const limit = card('上限', 2)
  steps.length = 0
  events.length = 0
  pending.set('rev-limit', reviewRow(limit, 'rev-limit', '仍未修好。\nVERDICT: CHANGES_REQUESTED'))
  await flush(limit.id)
  const escalated = db.getTodo(limit.id)
  assert.equal(escalated.phase, 'confirm')
  assert.equal(escalated.reworkCount, 3)
  assert.equal(escalated.question.title, '已连续返工 2 次（达上限 2），请拍板是否继续返工或人工介入')
  assert.deepEqual(escalated.question.options.map(o => o.id), ['continue', 'review'])
  // #346 The question has a card on the Wish Desk, committed with the settlement.
  const limitCards = db.listCards({ todoId: limit.id, includeClosed: true }).cards
  assert.deepEqual(limitCards.map(c => [c.kind, c.status, c.id, c.offerId]), [['decision', 'open', escalated.question.cardId, escalated.question.offerId]])
  assert.deepEqual(limitCards[0].questions[0].options.map(o => o.id), ['continue', 'review'])
  assert.deepEqual(applied(db, 'rev-limit'), {
    stage: 'review', outcome: 'rework_limit', verdict: 'CHANGES_REQUESTED', phase: 'confirm', reworkCount: 3,
  })
  assert.deepEqual(steps.slice(1), ['core.todo.review.changes_requested', 'core.todo.question', 'core.wake'])
  assert.equal(events[0][1].reworkLimitReached, true)
  assert.deepEqual(wakes(events), ['rework_limit_reached'])
  assert.deepEqual(db.listWorkJournal({ todoId: limit.id }).map(r => r.eventKind), ['rework_limit'])
})

test('#304 审查期间工作树前进或变脏：结论失效、不写 reviewSha，卡片退回失败', async t => {
  const { db, root, topicId, pending, steps, events, flush } = fixture(t)
  const repo = initRepo(root)
  const { wt, head } = addWorktree(repo, root, 'stale')
  writeFileSync(join(wt, 'dirty.txt'), 'uncommitted\n')
  const { id: projectId } = db.createProject({ name: '过期', repoPath: repo, defaultBranch: 'main' })
  const todo = db.createTodo({
    projectId, topicId, title: '过期审查', phase: 'reviewing', reviewSessionId: 'r-stale',
    worktreePath: wt, branchName: 'stale', baseBranch: 'main',
  })
  pending.set('rev-stale', {
    runId: 'rev-stale', todoId: todo.id, sessionId: 'r-stale', terminalKind: 'completed',
    payload: { stage: 'review', reply: 'VERDICT: APPROVED', targetHeadSha: head },
  })
  await flush(todo.id)
  const stale = db.getTodo(todo.id)
  assert.equal(stale.phase, 'failed')
  assert.equal(stale.reviewSha, '')
  assert.equal(stale.review.stale, true)
  assert.equal(stale.review.verdict, 'APPROVED')
  assert.deepEqual(stale.review.dirtyFiles, ['dirty.txt'])
  assert.equal(stale.lastError, '审查期间工作树发生变更，审查结论已失效（未提交文件：dirty.txt）')
  assert.equal(applied(db, 'rev-stale').outcome, 'stale')
  assert.deepEqual(steps.slice(1), ['core.todo.review.stale', 'core.wake'])
  const [, payload] = events[0]
  assert.equal(payload.expectedHeadSha, head)
  assert.equal(payload.observedHeadSha, head)
  assert.equal(payload.clean, false)
  assert.deepEqual(wakes(events), ['review_stale'])
})

test('#304 缺 VERDICT 时只追问一次，重放不再派发；追问发不出则退回待验收且不计返工', async t => {
  let refuse = false
  const { db, topicId, pending, runs, flush } = fixture(t, {
    run: () => {
      if (refuse) throw new Error('引擎离线')
      return { run_id: 'nudge-run' }
    },
  })
  const { id: projectId } = db.createProject({ name: '追问' })
  const card = title => db.createTodo({ projectId, topicId, title, phase: 'reviewing', reviewSessionId: `r-${title}` })
  const row = (todo, runId) => ({
    runId, todoId: todo.id, sessionId: todo.reviewSessionId, terminalKind: 'completed',
    payload: { stage: 'review', reply: '看起来还行', targetHeadSha: sha('d'), dispatchId: 'dispatch-1' },
  })

  const asked = card('追问')
  const askRow = row(asked, 'rev-vague')
  pending.set(askRow.runId, askRow)
  await flush(asked.id)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].sessionId, asked.reviewSessionId)
  assert.match(runs[0].prompt, /VERDICT: APPROVED/)
  assert.equal(runs[0].settlement.verdictNudged, true)
  assert.equal(runs[0].settlement.priorReviewSummary, '看起来还行')
  assert.equal(runs[0].settlement.targetHeadSha, sha('d'))
  const waiting = db.getTodo(asked.id)
  assert.equal(waiting.phase, 'reviewing')
  assert.equal(waiting.timeline.at(-1).event, '独立审查回复缺少 VERDICT 裁决行，内核已自动追问一次确认结论')
  assert.deepEqual(applied(db, 'rev-vague'), { stage: 'review', outcome: 'verdict_nudged', nextRunId: 'nudge-run' })
  pending.set(askRow.runId, askRow)
  await flush(asked.id)
  assert.equal(runs.length, 1)

  refuse = true
  const offline = card('离线')
  pending.set('rev-offline', row(offline, 'rev-offline'))
  await flush(offline.id)
  const back = db.getTodo(offline.id)
  assert.equal(back.phase, 'review')
  assert.equal(back.reworkCount, 0)
  assert.equal(back.review.verdict, 'INCONCLUSIVE')
  assert.deepEqual(back.timeline.slice(-2).map(e => e.event), [
    '独立审查自动追问失败（引擎离线），将直接退回待验收',
    '独立审查未输出明确 VERDICT 裁决，退回待验收（未消耗返工次数）',
  ])
  assert.equal(applied(db, 'rev-offline').outcome, 'inconclusive')
})

test('#304 同一仓库两张卡同时审查通过：结论先提交，自动合入按仓库串行，两张都合入', async t => {
  const { db, root, topicId, pending, events, flush, sequenceOf } = fixture(t)
  const repo = initRepo(root)
  const { id: projectId } = db.createProject({ name: '合入', repoPath: repo, defaultBranch: 'main', autoMergeAfterReview: true })
  const cards = ['alpha', 'beta'].map(name => {
    const { wt, head } = addWorktree(repo, root, name)
    const todo = db.createTodo({
      projectId, topicId, title: name, phase: 'reviewing', reviewSessionId: `r-${name}`,
      worktreePath: wt, branchName: name, baseBranch: 'main', baseSha: git(repo, ['rev-parse', 'main']),
    })
    pending.set(`rev-${name}`, {
      runId: `rev-${name}`, todoId: todo.id, sessionId: `r-${name}`, terminalKind: 'completed',
      payload: { stage: 'review', reply: '可以合入。\nVERDICT: APPROVED', targetHeadSha: head },
    })
    return { todo, head }
  })

  await Promise.all(cards.map(({ todo }) => flush(todo.id)))
  for (const { todo, head } of cards) {
    const merged = db.getTodo(todo.id)
    assert.equal(merged.phase, 'done', `${todo.title} 应已合入`)
    assert.equal(merged.reviewSha, head)
    assert.equal(applied(db, `rev-${todo.title}`).canAutoMerge, true)
    assert.equal(git(repo, ['merge-base', '--is-ancestor', head, 'main']), '')
  }
  // Per card: the verdict commits before the run database is stamped, then approval, merge and the merged wake.
  // #365: whichever card queues second shows its place, once while waiting and once when its turn comes.
  const second = events.filter(([type]) => type === 'core.todo.merged').at(-1)[1].todo.id
  for (const { todo } of cards) {
    const places = todo.id === second ? ['core.todo.progress', 'core.todo.progress'] : []
    assert.deepEqual(sequenceOf(todo.id), ['stamp:committed', 'core.todo.review.approved', ...places, 'core.todo.merged', 'core.wake'], todo.title)
  }
  assert.deepEqual(wakes(events), ['merged', 'merged'])
})

// A real session runtime whose adapter can leave a stop unconfirmed (#130), so a failed turn is held until the user
// acknowledges it. Both the held live event and the outbox retry registered meanwhile wait on the same promise.
function heldStopAdapter() {
  const updates = new Set()
  const stopChanges = new Set()
  const prompts = []
  const held = new Map()
  return {
    id: 'fake-k304-acp',
    prompts,
    onUpdate(fn) { updates.add(fn); return () => updates.delete(fn) },
    onStopChange(fn) { stopChanges.add(fn); return () => stopChanges.delete(fn) },
    async createSession({ sessionId, cwd }) { return { sessionId, cwd } },
    prompt(sessionId, text) {
      const turn = { sessionId, text: String(text), ...Promise.withResolvers() }
      prompts.push(turn)
      return turn.promise
    },
    async cancel(sessionId) {
      prompts.findLast(p => p.sessionId === sessionId)?.resolve({ stopReason: 'cancelled' })
      return { ok: true }
    },
    holdStop(sessionId) {
      held.set(sessionId, { since: Date.now(), ...Promise.withResolvers() })
      for (const fn of stopChanges) fn({ sessionId })
    },
    unconfirmedGatewayStops() { return [...held.keys()].map(kernelId => ({ kernelId, acpId: `acp-${kernelId}` })) },
    inflightGatewayPrompts() { return [] },
    pendingCancellation(sessionId) { return held.get(sessionId)?.promise || null },
    heldStops(sessionId) {
      const h = held.get(sessionId)
      return h ? [{ acpSessionId: `acp-${sessionId}`, reason: 'process-exited', since: h.since }] : []
    },
    acknowledgeStop(sessionId) {
      const h = held.get(sessionId)
      if (!h) return { acknowledged: 0 }
      held.delete(sessionId)
      for (const fn of stopChanges) fn({ sessionId })
      h.resolve('acknowledged')
      return { acknowledged: 1 }
    },
    async close() {},
  }
}

async function heldFailoverRun(t, stage) {
  const { root, defer } = tempDir(t, 'ic-k304-held-')
  const adapter = heldStopAdapter()
  const events = []
  let core = null
  const forwarder = createRuntimeEventForwarder(() => core)
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const runtime = createSessionRuntime({ dataDir: join(root, 'data'), adapter, log: quiet, emitPluginEvent: forwarder.emit })
  mkdirSync(join(root, 'ws'), { recursive: true })
  core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, log: quiet, drainOnStartup: false,
    wrappedFailureProbe: { probe: async () => null }, emitEvent: (type, data) => events.push([type, data]),
  })
  defer(async () => {
    await forwarder.drain()
    core.dispose()
    runtime.close()
  })
  const { db } = core
  const o = core.orchestrator
  const configs = prefix => [
    { id: `${prefix}-a`, label: 'A', harness: 'hermes-acp', provider: 'acme', model: `${prefix}-model-a` },
    { id: `${prefix}-b`, label: 'B', harness: 'hermes-acp', provider: 'acme', model: `${prefix}-model-b` },
  ]
  const builder = db.saveAgent({ id: 'ag-k304-builder', name: '主程', role: 'builder', harness: 'hermes-acp', autoFallback: true, modelConfigs: configs('b') })
  const reviewer = db.saveAgent({ id: 'ag-k304-reviewer', name: '审查官', role: 'reviewer', harness: 'hermes-acp', autoFallback: true, modelConfigs: configs('r') })
  const project = db.createProject({
    name: '换模', repoPath: initRepo(root), defaultBranch: 'main', testCommand: `${process.execPath} -e "process.exit(0)"`,
    ownerAgentId: builder.id, reviewerAgentId: reviewer.id,
  })
  const { todo } = await o.createTodo({ projectId: project.id, title: `${stage}换模失败`, kind: 'code', agentId: builder.id })
  await o.startBuild({ todoId: todo.id, agentId: builder.id })
  await waitUntil(() => adapter.prompts.length === 1, { label: 'build prompt' })
  let turn = adapter.prompts[0]
  if (stage === 'review') {
    writeFileSync(join(db.getTodo(todo.id).worktreePath, 'feature.txt'), 'feature\n')
    turn.resolve({ stopReason: 'end_turn' })
    await waitUntil(() => db.getTodo(todo.id).phase === 'review', { label: 'build settled for review' })
    await o.runIndependentReview({ todoId: todo.id })
    await waitUntil(() => adapter.prompts.length === 2, { label: 'review prompt' })
    turn = adapter.prompts[1]
  }

  // The first config times out while its stop stays unconfirmed: settlement waits for the user's acknowledgement.
  adapter.holdStop(turn.sessionId)
  turn.reject(Object.assign(new Error('ACP request timed out'), { code: 'ACP_TIMEOUT' }))
  await waitUntil(() => db.getTodo(todo.id).timeline.some(e => e.event.includes('原回合未确认结束')), { label: 'failure held' })
  await core.tickWatchdog()
  // The backup config cannot open a session, so the failover launch itself throws.
  const createSession = runtime.createSession.bind(runtime)
  runtime.createSession = () => { throw new Error('备用会话创建失败') }
  defer(() => { runtime.createSession = createSession })
  const mark = events.length
  runtime.acknowledgeStop(turn.sessionId)

  const busy = stage === 'review' ? 'reviewing' : 'building'
  await waitUntil(() => db.getTodo(todo.id).phase !== busy, { label: `${busy} settled after acknowledgement` })
  await forwarder.drain()
  const failed = db.getTodo(todo.id)
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.lastError, '备用会话创建失败')
  const failure = stage === 'review' ? 'core.todo.review.failed' : 'core.todo.build.failed'
  const after = events.slice(mark).filter(([type]) => type === failure)
  assert.equal(after.length, 1)
  assert.equal(after[0][1].error, '备用会话创建失败')
  assert.equal(runtime.listPendingOutbox({ todoId: todo.id }).length, 0)
  assert.deepEqual(forwarder.failures, [])
}

for (const stage of ['build', 'review']) {
  test(`#304 ${stage === 'review' ? '审查' : '构建'}失败在未确认停止解除后换模，备用会话创建失败时卡片退回失败并广播一次`, async t => {
    await heldFailoverRun(t, stage)
  })
}
