// @tier integration @area todos
// #304 Pure decisions pulled out of build, review and runtime event settlement, plus the run_id idempotency guard
// inside each settlement factory (the public entries check it first, so only a direct call can reach the inner one).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  codeBuildWake, createBuildSettlement, reportedModelStatePatch, resolveBuildActive, textDeliverableWake,
} from '../src/core/build-settlement.mjs'
import {
  buildReviewRecord, changesRequestedNotice, createReviewSettlement, isStaleReviewBinding, nextReworkStep,
  resolveReviewActive, reviewApprovedWake, reworkLimitQuestion,
} from '../src/core/review-settlement.mjs'
import { findRunBySession, liveTerminalEvent, withProviderTail } from '../src/core/runtime-events.mjs'

const sha = ch => ch.repeat(40)

test('#304 运行时终态结算类别：用户中止的失败按停止结算，其余失败照常', () => {
  const failedFlags = { isFailed: true }
  const failed = liveTerminalEvent({ error: '上游 500' }, failedFlags)
  assert.deepEqual(failed, { userAborted: false, liveEvent: { error: '上游 500', __terminalKind: 'failed' } })
  assert.equal(liveTerminalEvent({ error: 'x', error_code: 'cancelled' }, failedFlags).liveEvent.__terminalKind, 'stopped')
  assert.equal(liveTerminalEvent({ error: 'aborted by user' }, failedFlags).userAborted, true)
  assert.equal(liveTerminalEvent({}, { isStopped: true }).liveEvent.__terminalKind, 'stopped')
  assert.equal(liveTerminalEvent({}, { isCompleted: true }).liveEvent.__terminalKind, 'completed')
})

test('#304 按会话找运行：两端都有 runId 且不同则跳过，按插入顺序取第一个', () => {
  const owners = new Map([
    ['a', { sessionId: 's1', runId: 'old' }],
    ['b', { sessionId: 's1', runId: 'new' }],
    ['c', { sessionId: 's2', runId: '' }],
  ])
  assert.equal(findRunBySession(owners, 's1', 'new').id, 'b')
  assert.equal(findRunBySession(owners, 's1', '').id, 'a')
  assert.equal(findRunBySession(owners, 's2', 'any').id, 'c')
  assert.equal(findRunBySession(owners, 's1', 'gone'), null)
  assert.equal(findRunBySession(owners, 's3', ''), null)
})

test('#304 包裹型错误补上模型侧原文，其余错误原样保留', () => {
  const tail = 'API Error: 429 rate limit exceeded for model x'
  assert.equal(withProviderTail('Internal error', tail), `Internal error — ${tail}`)
  assert.equal(withProviderTail('Internal error', ''), 'Internal error')
  assert.equal(withProviderTail('构建失败', tail), '构建失败')
  assert.equal(withProviderTail(`Internal error ${tail}`, tail), `Internal error ${tail}`)
})

test('#304 返工计数：等于上限仍自动返工，超过上限才转人工', () => {
  assert.deepEqual(nextReworkStep(0, 2), { nextReworkCount: 1, limitReached: false })
  assert.deepEqual(nextReworkStep(1, 2), { nextReworkCount: 2, limitReached: false })
  assert.deepEqual(nextReworkStep(2, 2), { nextReworkCount: 3, limitReached: true })
  assert.deepEqual(nextReworkStep(undefined, 0), { nextReworkCount: 1, limitReached: true })
  const question = reworkLimitQuestion({ reworkCount: 3, maxAutoReworks: 2, summary: '', askedAt: 5 })
  assert.equal(question.title, '已连续返工 3 次（达上限 2），请拍板是否继续返工或人工介入')
  assert.equal(question.why, '独立审查再次要求返工')
  assert.equal(question.askedAt, 5)
  assert.match(changesRequestedNotice(1), /message_todo/)
  assert.match(changesRequestedNotice(2), /连续第 2 次/)
})

test('#304 审查结论只在派审 SHA 未动且工作树干净时有效', () => {
  const todo = { worktreePath: '/wt' }
  const clean = { headSha: sha('a'), clean: true, dirtyFiles: [] }
  assert.equal(isStaleReviewBinding(todo, sha('a'), clean), false)
  assert.equal(isStaleReviewBinding(todo, sha('a'), { ...clean, headSha: sha('b') }), true)
  assert.equal(isStaleReviewBinding(todo, sha('a'), { ...clean, clean: false }), true)
  assert.equal(isStaleReviewBinding(todo, '', { ...clean, clean: false }), false)
  assert.equal(isStaleReviewBinding({ worktreePath: '' }, sha('a'), { ...clean, clean: false }), false)
})

test('#304 审查记录字段与顺序不变，失效时附未提交文件', () => {
  const parsed = { verdict: 'APPROVED', explicit: true, summary: 'ok', summaryFullChars: 2, summaryTruncated: false }
  const active = { agentId: 'rev', handoff: null, routing: null }
  const plain = buildReviewRecord({ parsed, active, reviewerModel: 'm', headSha: sha('c'), reviewedAt: 9, stale: false, binding: {} })
  assert.deepEqual(Object.keys(plain), [
    'verdict', 'explicit', 'summary', 'summaryFullChars', 'summaryTruncated', 'reviewerAgentId', 'reviewerModel', 'headSha', 'reviewedAt',
  ])
  const stale = buildReviewRecord({ parsed, active, reviewerModel: 'm', headSha: sha('c'), reviewedAt: 9, stale: true, binding: { dirtyFiles: ['x.txt'] } })
  assert.deepEqual([stale.stale, stale.dirtyFiles], [true, ['x.txt']])
  const handoff = { status: 'incremental', previousHeadSha: sha('d'), commitCount: 2, rewritten: false }
  const routed = buildReviewRecord({
    parsed, active: { ...active, handoff, routing: { reason: '跨家族' } }, reviewerModel: 'm', headSha: sha('c'), reviewedAt: 9, stale: false, binding: {},
  })
  assert.equal(routed.previousHeadSha, sha('d'))
  assert.deepEqual(routed.handoff, handoff)
  assert.deepEqual(routed.routing, { reason: '跨家族' })
})

test('#304 运行属性先取内存运行表，缺失时回落到持久化的 outbox 载荷', () => {
  const payload = { agentId: 'p-agent', targetHeadSha: sha('e'), triedConfigIds: ['c1'], verdictNudged: true, withPlan: true }
  const review = resolveReviewActive({ runId: 'r', sessionId: 's', active: null, payload })
  assert.equal(review.agentId, 'p-agent')
  assert.equal(review.targetHeadSha, sha('e'))
  assert.deepEqual(review.triedConfigIds, ['c1'])
  assert.equal(review.verdictNudged, true)
  assert.equal(resolveReviewActive({ active: { targetHeadSha: sha('f'), verdictNudged: false }, payload }).targetHeadSha, sha('f'))
  assert.equal(resolveReviewActive({ active: { verdictNudged: false }, payload }).verdictNudged, false)
  const build = resolveBuildActive({ runId: 'r', sessionId: 's', active: { agentId: 'live', triedConfigIds: [] }, payload })
  assert.deepEqual([build.agentId, build.withPlan, build.triedConfigIds], ['live', true, ['c1']])
})

test('#304 上报模型只补空位，不覆盖本轮已记录的模型与档位', () => {
  assert.deepEqual(reportedModelStatePatch({ modelState: {} }, '', ''), {})
  assert.deepEqual(reportedModelStatePatch({ modelState: { actualModelId: 'a' } }, 'b', 'high'), {
    modelState: { actualModelId: 'a', currentEffort: 'high' },
  })
  assert.deepEqual(reportedModelStatePatch(null, 'b', ''), { modelState: { actualModelId: 'b' } })
})

test('#304 唤醒文案：部署红线优先于 UI 确认，文本交付按卡种区分', () => {
  assert.match(reviewApprovedWake({ deployHumanGate: true, uiHumanGate: true }), /部署人工红线/)
  assert.match(reviewApprovedWake({ uiHumanGate: true }), /UI 改动/)
  assert.equal(reviewApprovedWake({ workspace: true }), '独立审查通过，交付文件待验收')
  assert.equal(reviewApprovedWake(), '独立审查通过，可合入主分支')
  assert.equal(codeBuildWake(), '构建完成，请验收')
  assert.match(codeBuildWake({ hasRepoCode: true }), /run_review/)
  assert.match(codeBuildWake({ hasRepoCode: true, uiConfirmAutoCard: true }), /待拍板交付卡/)
  assert.equal(textDeliverableWake('deploy'), '部署报告已就绪，请人工验收放行')
  assert.equal(textDeliverableWake('content'), '文本交付已就绪，请验收')
})

function idempotencyDeps() {
  const marks = []
  const settledRuns = new Set()
  const pendingReviewNudges = new Map([['run-1', { nudgeRunId: 'n' }]])
  const deps = {
    db: {
      getAppliedSettlement: id => (id === 'run-1' ? { appliedAt: 7, terminalKind: 'completed', todoId: 't1' } : null),
      getTodo() { throw new Error('已结算的运行不应再读卡片') },
    },
    runtime: { markOutboxApplied: (id, at) => marks.push([id, at]) },
    git: {},
    settledRuns,
    pendingReviewNudges,
    activeBuilds: new Map(),
    readRunSettlement: () => ({ authOutbox: true, authRun: false, payload: {}, sid: 's1', terminalKind: 'failed' }),
  }
  return { deps, marks, settledRuns, pendingReviewNudges }
}

test('#304 结算模块内层幂等：已结算的 run_id 只回写运行库，不再读卡或改状态', async () => {
  const review = idempotencyDeps()
  const out = await createReviewSettlement(review.deps).consumeReviewSettlement({ todoId: 't1', runId: 'run-1' })
  assert.equal(out.alreadyApplied, true)
  assert.equal(out.terminalKind, 'completed')
  assert.deepEqual(review.marks, [['run-1', 7]])
  assert.equal(review.settledRuns.has('run-1'), true)
  assert.equal(review.pendingReviewNudges.has('run-1'), false)

  const build = idempotencyDeps()
  const res = await createBuildSettlement(build.deps).consumeBuildSettlement({ todoId: 't1', runId: 'run-1' })
  assert.deepEqual([res.alreadyApplied, res.appliedAt], [true, 7])
  assert.deepEqual(build.marks, [['run-1', 7]])
  assert.equal(build.settledRuns.has('run-1'), true)
})
