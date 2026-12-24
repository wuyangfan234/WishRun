// @tier unit
// #252 (OPT-1 Slice 2): Unit, security, and state-machine guard tests for the centered
// "Deck of Cards" stage (pure declarative rendering, multi-question forms, no pre-selection,
// Something else inline fallback, non-disruptive arrivals, keyboard flow, stale offer guards,
// Before/After media channel safety, host-authoritative facts bar, and #188 delta SSE).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RISK_DIMENSION_ORDER,
  activateCustomAnswer,
  buildCardThreadMessage,
  buildDecisionSubmitPayload,
  buildQuickDecidePayload,
  cardUrgencyRank,
  cardReasonIds,
  collectCardEvidence,
  countPendingCardsByTopic,
  createEmptyCardDraft,
  ensureCardDraft,
  evaluateDecisionDraft,
  fetchDeckCards,
  filterCardThreadMessages,
  filterCardsByTab,
  findPendingCardForTodo,
  groupDeckCards,
  hasOfferDrifted,
  isDecisionPutAside,
  isStaleOfferError,
  keepsPinnedCard,
  listPendingCards,
  matchesDeckToggleKey,
  orderedRiskDimensions,
  reconcileActiveCardId,
  resolveCardActionButtons,
  resolveDeckKeyAction,
  resolveSafeCardImageUrl,
  sanitizeDeclarativeCard,
  setQuestionCustomText,
  sortDeckCards,
  stepDeckCardId,
  summarizeHostFacts,
  toggleOptionSelection,
} from '../frontend/src/lib/card-deck.js'
import { classifyWorkbenchEvent } from '../frontend/src/lib/state-sync.js'
import { DECK_SHORTCUTS } from '../frontend/src/lib/shortcuts.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

test('#252-1 纯声明式渲染守卫：前端卡片组件严禁 dangerouslySetInnerHTML/iframe/eval，并递归剥离非法标记键', () => {
  for (const rel of [
    'frontend/src/components/CardDeckStage.jsx',
    'frontend/src/components/CardDeckMedia.jsx',
    'frontend/src/lib/card-deck.js',
  ]) {
    const src = read(rel)
    assert.doesNotMatch(src, /dangerouslySetInnerHTML/, `${rel} must not use dangerouslySetInnerHTML`)
    assert.doesNotMatch(src, /<iframe\b/i, `${rel} must not render iframe`)
    assert.doesNotMatch(src, /\.innerHTML\s*=/, `${rel} must not write innerHTML`)
    assert.doesNotMatch(src, /\beval\s*\(|new Function\s*\(/, `${rel} must not eval`)
  }

  const dirty = {
    id: 'card-1',
    title: '安全检查',
    html: '<img src=x onerror=alert(1)>',
    iframe: 'https://evil.example',
    script: 'alert(1)',
    questions: [
      {
        id: 'q1',
        prompt: '选项',
        rawHtml: '<b>no</b>',
        options: [{ id: 'a', label: 'A', onclick: 'evil()', srcdoc: '<p>x</p>' }],
      },
    ],
  }
  const clean = sanitizeDeclarativeCard(dirty)
  assert.equal(clean.id, 'card-1')
  assert.equal('html' in clean, false)
  assert.equal('iframe' in clean, false)
  assert.equal('script' in clean, false)
  assert.equal('rawHtml' in clean.questions[0], false)
  assert.equal('onclick' in clean.questions[0].options[0], false)
  assert.equal('srcdoc' in clean.questions[0].options[0], false)
  assert.equal(clean.questions[0].options[0].label, 'A')
})

test('#252-2 图片证据安全通道：仅放行 /api/attachments 与 /api/repo-asset，拒绝外链/脚本协议/路径穿越/脱敏占位', () => {
  assert.equal(
    resolveSafeCardImageUrl({ kind: 'attachment', attachmentId: 'att-abc12345', exists: true }),
    '/api/attachments/att-abc12345',
  )
  // Maps Slice 1 legacy /api/projects/<pid>/image?path=... to the real safe /api/repo-asset channel.
  assert.equal(
    resolveSafeCardImageUrl({
      kind: 'repo_image',
      projectId: 'proj-00000000',
      path: 'assets/after.png',
      url: '/api/projects/proj-00000000/image?path=assets%2Fafter.png',
      exists: true,
    }),
    '/api/repo-asset?projectId=proj-00000000&path=assets%2Fafter.png',
  )
  assert.equal(
    resolveSafeCardImageUrl({
      url: '/api/projects/proj-00000000/image?path=docs%2Fbefore.webp',
    }),
    '/api/repo-asset?projectId=proj-00000000&path=docs%2Fbefore.webp',
  )

  for (const bad of [
    null,
    { kind: 'attachment', attachmentId: 'att-abc12345', exists: false },
    { kind: 'attachment', attachmentId: '../secret', exists: true },
    { kind: 'repo_image', projectId: 'proj-00000000', path: '../outside.png', exists: true },
    { kind: 'repo_image', projectId: 'proj-00000000', path: '/etc/passwd.png', exists: true },
    { kind: 'repo_image', projectId: 'proj-00000000', path: 'assets/xss.svg', exists: true },
    { kind: 'repo_image', projectId: 'proj-00000000', path: 'assets\\win.png', exists: true },
    { url: 'https://evil.example/a.png' },
    { url: 'http://127.0.0.1:9999/a.png' },
    { url: 'javascript:alert(1)' },
    { url: 'data:image/png;base64,AAAA' },
    { url: 'file:///Users/alice/secret.png' },
  ]) {
    assert.equal(resolveSafeCardImageUrl(bad), '', `must reject unsafe ref: ${JSON.stringify(bad)}`)
  }

  const ev = collectCardEvidence({
    projectId: 'proj-00000000',
    evidence: [
      {
        kind: 'before_after',
        label: '顶栏改版',
        before: { kind: 'attachment', attachmentId: 'att-before01', exists: true },
        after: { kind: 'attachment', attachmentId: 'att-after001', exists: true },
      },
      {
        kind: 'before_after',
        label: '新增卡片叠',
        before: null,
        after: { kind: 'repo_image', projectId: 'proj-00000000', path: 'shots/new.png', exists: true },
      },
      { kind: 'attachment', attachmentId: 'att-redacted', exists: false },
      { kind: 'document', documentId: 'doc-demo-a', title: '验收报告', exists: true },
    ],
    facts: {
      evidence: {
        images: [
          { kind: 'attachment', attachmentId: 'att-after001', exists: true }, // duplicate, must dedup
          { kind: 'attachment', attachmentId: 'att-extra001', label: '额外截图', exists: true },
        ],
        documents: [
          { documentId: 'doc-demo-a', title: '验收报告' }, // duplicate
          { documentId: 'doc-demo-b', title: '补充说明' },
        ],
      },
    },
  })
  assert.equal(ev.comparisons.length, 2)
  assert.equal(ev.comparisons[0].isNew, false)
  assert.equal(ev.comparisons[1].isNew, true)
  assert.equal(ev.comparisons[1].after.src, '/api/repo-asset?projectId=proj-00000000&path=shots%2Fnew.png')
  assert.equal(ev.standaloneImages.length, 1)
  assert.equal(ev.standaloneImages[0].src, '/api/attachments/att-extra001')
  assert.equal(ev.documents.length, 2)
  assert.equal(ev.redactedCount, 1)
})

test('#252-3 多题就地表单：recommended/default/asBuilt 绝不预选，每题保留 Something else 手写兜底', () => {
  const multiCard = {
    id: 'card-multi',
    offerId: 'ofr-multi-1',
    kind: 'decision',
    status: 'open',
    title: '架构拍板',
    questions: [
      {
        id: 'q1',
        prompt: '选择卡片渲染方式',
        multiSelect: false,
        allowCustom: true,
        options: [
          { id: 'decl', label: '纯声明式 React', pro: '零 XSS', con: '无自由 HTML', recommended: true, default: true },
          { id: 'iframe', label: '沙箱 iframe', pro: '自由度高', con: '维护重', asBuilt: true },
        ],
      },
      {
        id: 'q2',
        prompt: '需要纳入首批验证项（多选）',
        multiSelect: true,
        allowCustom: true,
        options: [
          { id: 'kbd', label: '键盘流', recommended: true },
          { id: 'mobile', label: '移动端 390px', default: true },
          { id: 'dark', label: '暗色主题' },
        ],
      },
    ],
  }

  const draft0 = createEmptyCardDraft(multiCard)
  assert.deepEqual(draft0.answers.q1.optionIds, [], 'recommended/default must NEVER be pre-selected')
  assert.deepEqual(draft0.answers.q2.optionIds, [], 'multi-select recommended/default must NEVER be pre-selected')
  const eval0 = evaluateDecisionDraft(multiCard, draft0)
  assert.equal(eval0.complete, false)
  assert.deepEqual(eval0.missingQuestionIds, ['q1', 'q2'])
  assert.equal(buildDecisionSubmitPayload(multiCard, draft0, { offerId: multiCard.offerId }).ok, false)

  // Answer q1 via inline "Something else" handwritten text; q2 via multi-select two options + custom text.
  let q1Ans = activateCustomAnswer(multiCard.questions[0], draft0.answers.q1)
  q1Ans = setQuestionCustomText(multiCard.questions[0], q1Ans, '先声明式，后续按需评估静态图表')
  let q2Ans = toggleOptionSelection(multiCard.questions[1], draft0.answers.q2, 'mobile')
  q2Ans = toggleOptionSelection(multiCard.questions[1], q2Ans, 'kbd')
  assert.deepEqual(q2Ans.optionIds, ['kbd', 'mobile'], 'multi-select preserves canonical option order')
  q2Ans = setQuestionCustomText(multiCard.questions[1], q2Ans, '额外覆盖英文模式')

  const draft1 = { answers: { q1: q1Ans, q2: q2Ans }, note: '今晚前落地' }
  assert.equal(evaluateDecisionDraft(multiCard, draft1).complete, true)
  const built = buildDecisionSubmitPayload(multiCard, draft1, { offerId: multiCard.offerId })
  assert.equal(built.ok, true)
  assert.deepEqual(built.payload, {
    cardId: 'card-multi',
    offerId: 'ofr-multi-1',
    answers: [
      { questionId: 'q1', customText: '先声明式，后续按需评估静态图表' },
      { questionId: 'q2', optionIds: ['kbd', 'mobile'], customText: '额外覆盖英文模式' },
    ],
    note: '今晚前落地',
    humanApproved: true,
  })

  // Single-select picking a preset option closes inline custom fallback and replaces previous choice.
  const q1Pick = toggleOptionSelection(multiCard.questions[0], q1Ans, 'decl')
  assert.deepEqual(q1Pick.optionIds, ['decl'])
  assert.equal(q1Pick.customOpen, false)
  // Missing offerId is always refused.
  assert.equal(buildDecisionSubmitPayload(multiCard, draft1, { offerId: '' }).reason, 'missing_offer')

  // Quick ⌘1–4 payload: rejected for multi-question cards, allowed for single-question single-select cards.
  assert.equal(buildQuickDecidePayload(multiCard, 0, { offerId: multiCard.offerId }).ok, false)
  const singleCard = {
    id: 'card-single',
    offerId: 'ofr-single-1',
    kind: 'decision',
    status: 'open',
    questions: [{ id: 'q-1', prompt: '发布策略', multiSelect: false, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }],
  }
  const quick = buildQuickDecidePayload(singleCard, 1, { offerId: 'ofr-single-1', note: '快捷键拍板' })
  assert.equal(quick.ok, true)
  assert.deepEqual(quick.payload, {
    cardId: 'card-single',
    offerId: 'ofr-single-1',
    answers: [{ questionId: 'q-1', optionId: 'b' }],
    note: '快捷键拍板',
    humanApproved: true,
  })
  assert.equal(buildQuickDecidePayload(singleCard, 3, { offerId: 'ofr-single-1' }).reason, 'out_of_range')
})

test('#252-4 排序、新卡不顶掉在读卡、切卡与视图持久化', () => {
  const cNote = { id: 'c-note', kind: 'note', status: 'open', createdAt: 100 }
  const cDecisionOld = { id: 'c-dec-1', kind: 'decision', status: 'open', createdAt: 200 }
  const cDecisionNew = { id: 'c-dec-2', kind: 'decision', status: 'open', createdAt: 300 }
  const cDeploy = { id: 'c-dep', kind: 'delivery', status: 'open', createdAt: 400, facts: { deliveryState: { deployPending: true } } }
  const cDelivery = { id: 'c-dlv', kind: 'delivery', status: 'open', createdAt: 150 }
  const cPlan = { id: 'c-plan', kind: 'plan', status: 'open', createdAt: 180 }

  assert.equal(cardUrgencyRank(cDeploy), 0)
  assert.equal(cardUrgencyRank(cDecisionOld), 1)
  assert.equal(cardUrgencyRank(cDelivery), 2)
  assert.equal(cardUrgencyRank(cPlan), 3)
  assert.equal(cardUrgencyRank(cNote), 4)

  const sorted = sortDeckCards([cNote, cDecisionNew, cPlan, cDelivery, cDecisionOld, cDeploy], { tab: 'open' })
  assert.deepEqual(sorted.map(c => c.id), ['c-dep', 'c-dec-1', 'c-dec-2', 'c-dlv', 'c-plan', 'c-note'])

  // User is currently reading c-dec-2; higher-urgency c-dep arrives -> MUST NOT displace c-dec-2!
  const before = [cDecisionOld, cDecisionNew, cNote]
  const afterArrival = [cDeploy, cDecisionOld, cDecisionNew, cNote]
  const rec1 = reconcileActiveCardId({ currentCardId: 'c-dec-2', nextCards: afterArrival, previousCards: before })
  assert.equal(rec1.activeCardId, 'c-dec-2', 'new higher-priority card must NEVER displace currently read card')

  // #350 When c-dec-2 itself is resolved: the next card that waits for the user, from the top after the last one.
  // A note is never the answer to "what is next to decide".
  const afterResolve = [cDeploy, cDecisionOld, cNote]
  const next = (currentCardId, nextCards, previousCards) =>
    reconcileActiveCardId({ currentCardId, nextCards, previousCards, notesApart: true }).activeCardId
  assert.equal(next('c-dec-2', afterResolve, afterArrival), 'c-dep')
  assert.equal(next('c-dep', [cDecisionOld, cNote], afterResolve), 'c-dec-1')
  assert.equal(next('c-dec-1', [cNote], [cDecisionOld, cNote]), '', 'nothing left to decide: the empty state, not a note')
  assert.equal(next('', [cNote], []), '')
  assert.equal(next('', [cDeploy, cNote], [cNote]), 'c-dep', 'a card that arrives while nothing is open is shown')
  // A note that was read leads to the next note, then back to what still waits.
  const cNote2 = { ...cNote, id: 'c-note-2' }
  assert.equal(next('c-note', [cDeploy, cNote2], [cDeploy, cNote, cNote2]), 'c-note-2')
  assert.equal(next('c-note-2', [cDeploy], [cDeploy, cNote2]), 'c-dep')
  // The other tabs are one list.
  assert.equal(reconcileActiveCardId({ currentCardId: 'c-dec-2', nextCards: afterResolve, previousCards: afterArrival }).activeCardId, 'c-note')

  // Cycling ⇧⌘[ / ⇧⌘]
  assert.equal(stepDeckCardId(afterResolve, 'c-dep', 1), 'c-dec-1')
  assert.equal(stepDeckCardId(afterResolve, 'c-dep', -1), 'c-note')
  assert.equal(stepDeckCardId(afterResolve, 'c-note', 1), 'c-dep')

  // #350 The left column: redlines, decisions, deliveries, plans, then the notes; the longest wait first in each.
  const merge = (id, facts, extra = {}) => ({
    id, status: 'open', kind: 'delivery', createdAt: 50, actions: [{ id: 'approve_merge' }], facts, ...extra,
  })
  const unreviewed = merge('u', { deliveryState: { requiresMerge: true }, review: { approved: false } })
  const failedMerge = merge('f', { deliveryState: { requiresMerge: true, mergeFailure: { stage: 'stopped' } }, review: { approved: true } })
  const groups = groupDeckCards([
    { id: 'n', status: 'open', kind: 'note', createdAt: 1 },
    { id: 'p', status: 'open', kind: 'plan', createdAt: 2 },
    failedMerge,
    { id: 'd2', status: 'open', kind: 'decision', createdAt: 9 },
    { id: 'd1', status: 'open', kind: 'decision', createdAt: 3 },
    { id: 'gone', status: 'resolved', kind: 'decision', createdAt: 3 },
    unreviewed,
  ])
  assert.deepEqual(groups.map(g => [g.id, g.cards.map(c => c.id)]), [
    ['redline', ['u']], ['decision', ['d1', 'd2']], ['delivery', ['f']], ['plan', ['p']], ['note', ['n']],
  ])
  assert.deepEqual(cardReasonIds(unreviewed), ['unreviewed_merge'])
  assert.deepEqual(cardReasonIds(failedMerge), ['merge_failed'])
  assert.deepEqual(cardReasonIds({ kind: 'decision' }), [])

  // Filter tabs
  const mixed = [
    { id: 'a', status: 'open', kind: 'decision', createdAt: 10 },
    { id: 'b', status: 'put_aside', kind: 'decision', updatedAt: 20 },
    { id: 'c', status: 'resolved', kind: 'delivery', updatedAt: 30 },
    { id: 'd', status: 'declined', kind: 'decision', updatedAt: 40 },
  ]
  assert.deepEqual(filterCardsByTab(mixed, 'open').map(c => c.id), ['a'])
  assert.deepEqual(filterCardsByTab(mixed, 'put_aside').map(c => c.id), ['b'])
  assert.deepEqual(filterCardsByTab(mixed, 'closed').map(c => c.id), ['d', 'c'])
})

test('#252-5 宿主权威事实条：Skipped 绝不算通过、审查失效优先标红、7 维风险不算总分', () => {
  // Skipped gate MUST NEVER be marked passed even if a corrupted payload had passed=true!
  const skippedFacts = summarizeHostFacts({
    facts: {
      snapshotOfferId: 'ofr-dlv-1',
      testGate: { configured: true, executed: false, passed: true, exitCode: null },
      review: { present: true, verdict: 'APPROVED', approved: true, reviewSha: 'deadbeef', stale: true, staleReason: 'HEAD moved' },
      diff: { files: 4, additions: 100, deletions: 20, generatedFiles: 1, nonGeneratedFiles: 3, nonGeneratedAdditions: 40, nonGeneratedDeletions: 10, headSha: '1234567890', worktreeClean: false },
      deliveryState: { readyToMerge: false, blockingReasons: ['test_gate_not_passed', 'review_stale', 'worktree_dirty'] },
    },
  })
  assert.equal(skippedFacts.gate.status, 'skipped')
  assert.equal(skippedFacts.gate.passed, false, 'Skipped test gate must NEVER count as passed')
  assert.equal(skippedFacts.review.status, 'stale')
  assert.equal(skippedFacts.review.approved, false, 'Stale review must NEVER count as approved')
  assert.equal(skippedFacts.diff.nonGeneratedFiles, 3)
  assert.equal(skippedFacts.diff.generatedFiles, 1)

  const greenFacts = summarizeHostFacts({
    facts: {
      snapshotOfferId: 'ofr-dlv-2',
      testGate: { configured: true, executed: true, exitCode: 0, durationMs: 12500 },
      review: { present: true, verdict: 'APPROVED', approved: true, reviewSha: 'abcd1234', stale: false, headMatchesCurrent: true },
      deliveryState: { readyToMerge: true, blockingReasons: [] },
    },
  })
  assert.equal(greenFacts.gate.status, 'passed')
  assert.equal(greenFacts.gate.passed, true)
  assert.equal(greenFacts.review.status, 'approved')
  assert.equal(greenFacts.review.approved, true)

  const riskDims = orderedRiskDimensions({
    dimensions: {
      dependencies: { level: 'low', reason: '零新依赖' },
      blastRadius: { level: 'high', reason: '涉及顶栏与舞台交互' },
      undo: { level: 'medium', reason: '独立前端模块可回退' },
    },
  })
  assert.deepEqual(riskDims.map(d => d.key), ['blastRadius', 'undo', 'dependencies'])
  assert.equal(RISK_DIMENSION_ORDER.length, 7)

  // Delivery / Plan / Note actions derivation
  const dlvActions = resolveCardActionButtons({
    kind: 'delivery',
    status: 'open',
    facts: { availableActions: ['approve_merge', 'request_changes'], deliveryState: { requiresMerge: true, readyToMerge: true }, review: { approved: true } },
  })
  assert.deepEqual(dlvActions.map(a => [a.id, a.shortcutIndex, a.requiresNote]), [
    ['approve_merge', 1, false],
    ['request_changes', 2, true],
  ])
  const noteActions = resolveCardActionButtons({ kind: 'note', status: 'open' })
  assert.deepEqual(noteActions.map(a => a.id), ['acknowledge'])

  // #350 A merge that failed can be started again although its last checks are out of date; without a passing review
  // it still asks a second time. A task whose delivery is incomplete cannot be accepted.
  const act = (id, facts) => resolveCardActionButtons({ kind: 'delivery', status: 'open', actions: [{ id }], facts })[0]
  const failed = approved => ({
    deliveryState: { requiresMerge: true, readyToMerge: false, mergeFailure: { stage: 'failed' } },
    testGate: { configured: true, passed: false }, review: { approved },
  })
  assert.deepEqual([act('approve_merge', failed(true)).blocked, act('approve_merge', failed(true)).confirmUnreviewed], [false, false])
  assert.deepEqual([act('approve_merge', failed(false)).blocked, act('approve_merge', failed(false)).confirmUnreviewed], [false, true])
  assert.equal(act('approve_merge', { ...failed(true), deliveryState: { requiresMerge: true, readyToMerge: false } }).blocked, true)
  assert.equal(act('complete', { deliveryState: { readyToComplete: false } }).blocked, true)
  assert.equal(act('complete', { deliveryState: { readyToComplete: true } }).blocked, false)
})

test('#387 固定的那一版：后端改题目不换掉它，状态、归档、答案是否送达变了就跟上', () => {
  const open = { id: 'card-x', kind: 'decision', status: 'open', archivedAt: 0, offerId: 'ofr-1', revision: 1, title: '发布窗口', questions: [{ id: 'when' }], resolution: null }
  // Rewritten while it is being read: stays, and is reported as drifted.
  const revised = { ...open, offerId: 'ofr-2', revision: 2, title: '发布窗口（改）', questions: [{ id: 'when' }, { id: 'scope' }], updatedAt: 9 }
  assert.equal(keepsPinnedCard(open, revised), true)
  assert.equal(hasOfferDrifted(open, revised).drifted, true)

  assert.equal(keepsPinnedCard(open, { ...open, status: 'put_aside' }), false)
  const closed = replyDelivered => ({ ...open, status: 'resolved', resolution: { action: 'resolve', ...(replyDelivered === undefined ? {} : { replyDelivered }) } })
  assert.equal(keepsPinnedCard(open, closed(false)), false)
  assert.equal(keepsPinnedCard(closed(true), { ...closed(true), archivedAt: 5 }), false)

  for (const was of [undefined, false, true]) {
    for (const is of [undefined, false, true]) assert.equal(keepsPinnedCard(closed(was), closed(is)), was === is, `${was} → ${is}`)
  }
  assert.equal(keepsPinnedCard(closed(false), { ...closed(false), updatedAt: 9 }), true, '又一次没送到：卡片不必换')
})

test('#252-6 陈旧 offer_id 漂移检测、409 冲突识别、键盘路由、顶栏去重与 #188 增量分类', () => {
  const c1 = { id: 'card-x', kind: 'delivery', offerId: 'ofr-1', revision: 1, facts: { snapshotOfferId: 'ofr-dlv-a', diff: { headSha: 'aaaa1111' } } }
  const c2 = { id: 'card-x', kind: 'delivery', offerId: 'ofr-2', revision: 2, facts: { snapshotOfferId: 'ofr-dlv-a', diff: { headSha: 'aaaa1111' } } }
  assert.equal(hasOfferDrifted(c1, c1).drifted, false)
  assert.equal(hasOfferDrifted(c1, c2).drifted, true)
  assert.equal(hasOfferDrifted(c1, c2).reason, 'offer_rotated')
  // Identical core facts (e.g. brand-new delivery card whose own evidence wasn't in create-time facts) must NOT false-alarm
  assert.equal(hasOfferDrifted(c1, c1, { snapshotOfferId: 'ofr-dlv-b', diff: { headSha: 'aaaa1111' } }).drifted, false)
  // Real underlying HEAD / gate / review drift MUST be flagged
  assert.equal(hasOfferDrifted(c1, c1, { snapshotOfferId: 'ofr-dlv-b', diff: { headSha: 'bbbb2222' } }).drifted, true)
  assert.equal(hasOfferDrifted(c1, c1, { snapshotOfferId: 'ofr-dlv-b', diff: { headSha: 'bbbb2222' } }).reason, 'facts_drifted')

  assert.equal(isStaleOfferError({ code: 'CARD_STALE_OFFER', status: 409 }), true)
  assert.equal(isStaleOfferError({ status: 409, message: 'offer_id mismatch' }), true)
  assert.equal(isStaleOfferError({ status: 400, message: 'bad input' }), false)

  // Keyboard routing
  assert.equal(matchesDeckToggleKey({ metaKey: true, shiftKey: true, code: 'KeyD', key: 'D' }), true)
  assert.equal(matchesDeckToggleKey({ ctrlKey: true, shiftKey: true, key: 'd' }), true)
  assert.equal(matchesDeckToggleKey({ metaKey: true, shiftKey: true, altKey: true, key: 'd' }), false)
  assert.equal(matchesDeckToggleKey({ metaKey: true, shiftKey: true, key: 'd', isComposing: true }), false)

  assert.deepEqual(resolveDeckKeyAction({ metaKey: true, shiftKey: true, code: 'BracketLeft', key: '[' }, { open: true }), { type: 'prev' })
  assert.deepEqual(resolveDeckKeyAction({ metaKey: true, shiftKey: true, code: 'BracketRight', key: ']' }, { open: true }), { type: 'next' })
  assert.deepEqual(resolveDeckKeyAction({ metaKey: true, code: 'Digit2', key: '2' }, { open: true, actionable: true }), { type: 'quick-slot', index: 1 })
  assert.equal(resolveDeckKeyAction({ metaKey: true, code: 'Digit2', key: '2' }, { open: true, actionable: true, nestedOverlayOpen: true }), null)
  assert.equal(resolveDeckKeyAction({ metaKey: true, code: 'Digit2', key: '2' }, { open: true, actionable: true, busy: true }), null)
  assert.equal(resolveDeckKeyAction({ metaKey: true, code: 'Digit2', key: '2', isComposing: true }, { open: true, actionable: true }), null)
  assert.deepEqual(resolveDeckKeyAction({ ctrlKey: true, key: 'Enter' }, { open: true, actionable: true }), { type: 'submit' })
  assert.equal(DECK_SHORTCUTS.length, 3)

  // #346 The topbar and the desk's pending tab count the same list: every open card except notes, urgent first.
  const cards = [
    { id: 'c1', kind: 'decision', status: 'open', todoId: 'td-1' },
    { id: 'c4', kind: 'delivery', status: 'open', todoId: 'td-3' },
    { id: 'c5', kind: 'note', status: 'open', projectId: 'p1' },
    { id: 'c6', kind: 'decision', status: 'put_aside', todoId: 'td-4' },
    { id: 'c7', kind: 'plan', status: 'resolved', todoId: 'td-5' },
  ]
  assert.deepEqual(listPendingCards(cards).map(c => c.id).sort(), ['c1', 'c4'])
  assert.deepEqual(listPendingCards(cards).map(c => c.id), filterCardsByTab(cards, 'open').filter(c => c.kind !== 'note').map(c => c.id))
  // #350 The sidebar, the chat summary and notifications count and find cards in that list too.
  const placed = [
    ...cards.map(c => ({ ...c, topicId: c.id === 'c4' ? 'tp-2' : 'tp-1' })),
    { id: 'c8', kind: 'decision', status: 'open', topicId: 'tp-1' },
    { id: 'c9', kind: 'decision', status: 'open' },
  ]
  assert.deepEqual([...countPendingCardsByTopic(placed)].sort(), [['tp-1', 2], ['tp-2', 1]])
  assert.equal(findPendingCardForTodo(placed, 'td-3')?.id, 'c4')
  assert.equal(findPendingCardForTodo(placed, 'td-4'), null, 'set aside: it no longer asks')
  assert.equal(findPendingCardForTodo(placed, ''), null)
  assert.equal(isDecisionPutAside({ cardId: 'c6' }, cards), true)
  assert.equal(isDecisionPutAside({ cardId: 'c1' }, cards), false)
  assert.equal(isDecisionPutAside(null, cards), false)

  // Card thread formatting & filtering
  const cardObj = { id: 'card-abc', revision: 2, title: '接口确认' }
  assert.equal(buildCardThreadMessage(cardObj, '这里需要兼容性吗？'), '[card:card-abc r2 · 接口确认]\n这里需要兼容性吗？')
  const msgs = [
    { id: 'm1', role: 'user', content: '无关话题消息' },
    { id: 'm2', role: 'assistant', content: '无关回复' },
    { id: 'm3', role: 'user', content: '追问', meta: { cardId: 'card-abc' } },
    { id: 'm4', role: 'assistant', content: '已补充到 r2' },
    { id: 'm5', role: 'user', content: '下一件无关的事' },
    { id: 'm6', role: 'assistant', content: '好的' },
  ]
  assert.deepEqual(filterCardThreadMessages(msgs, cardObj).map(m => m.id), ['m3', 'm4'])
  assert.equal(filterCardThreadMessages(msgs, cardObj, { showAllTopic: true }).length, 6)

  // #188 delta SSE classification for core.card.*
  for (const type of ['core.card.created', 'core.card.revised', 'core.card.updated', 'core.card.resolved', 'core.card.declined']) {
    assert.deepEqual(classifyWorkbenchEvent({ type }), { kind: 'delta' }, `${type} must stay on #188 delta path`)
  }

  // Ensure ensureCardDraft preserves valid selections and drops removed options after revision
  const revisedCard = {
    id: 'card-r',
    questions: [{ id: 'q1', multiSelect: true, options: [{ id: 'a' }, { id: 'c' }] }],
  }
  const carried = ensureCardDraft(revisedCard, {
    answers: { q1: { optionIds: ['a', 'removed'], customOpen: true, customText: '保留手写' } },
    note: '保留附言',
  })
  assert.deepEqual(carried.answers.q1.optionIds, ['a'])
  assert.equal(carried.answers.q1.customText, '保留手写')
  assert.equal(carried.note, '保留附言')
})

test('#346 选择跟内容走：修订后同编号换了文字就清掉选择，手写与附言保留；文字没变则保留', () => {
  const card = labels => ({ id: 'card-r', questions: [{ id: 'q1', options: labels.map((label, i) => ({ id: `opt-${i + 1}`, label })) }] })
  const old = card(['保留', '清空'])
  const draft = { ...createEmptyCardDraft(old), note: '附言' }
  draft.answers.q1 = { ...toggleOptionSelection(old.questions[0], draft.answers.q1, 'opt-1'), customText: '手写' }
  assert.deepEqual(ensureCardDraft(old, draft).answers.q1.optionIds, ['opt-1'])

  const changed = ensureCardDraft(card(['清空', '保留']), draft)
  assert.deepEqual([changed.answers.q1.optionIds, changed.answers.q1.customText, changed.note], [[], '手写', '附言'])
  const extended = ensureCardDraft(card(['保留', '清空', '归档']), ensureCardDraft(old, draft))
  assert.deepEqual(extended.answers.q1.optionIds, ['opt-1'], 'a choice whose text did not change survives, also after a round trip')

  const multi = { id: 'q1', multiSelect: true, options: old.questions[0].options }
  const both = toggleOptionSelection(multi, toggleOptionSelection(multi, null, 'opt-1'), 'opt-2')
  const next = { id: 'card-r', questions: [{ ...multi, options: [{ id: 'opt-1', label: '保留' }, { id: 'opt-2', label: '归档' }] }] }
  assert.deepEqual(ensureCardDraft(next, { answers: { q1: both } }).answers.q1.optionIds, ['opt-1'])
})

test('#346 #370 许愿台取卡：非说明卡翻页取全，说明卡与已处理只取数；任一请求失败整体失败，不留半份列表', async () => {
  const calls = []
  const counts = { open: 2, putAside: 0, resolved: 3, declined: 1 }
  const pages = { '': { cards: [{ id: 'd1' }], nextCursor: 'n1', counts }, n1: { cards: [{ id: 'd2' }], nextCursor: '', counts } }
  const rpc = async (name, input) => {
    calls.push([name, input])
    return input.kinds ? pages[input.cursor || ''] : { cards: [{ id: 'note' }], nextCursor: 'more', counts: { open: 240, putAside: 1, resolved: 70, declined: 0 } }
  }
  const got = await fetchDeckCards(rpc)
  assert.deepEqual([got.cards.map(c => c.id), got.counts], [['d1', 'd2'], { notes: 240, notesPutAside: 1, closed: 74 }])
  assert.equal(calls.length, 3)
  assert.ok(calls.every(([name, input]) => name === 'list-cards' && !(input.kinds || [input.kind]).includes('note') === Boolean(input.kinds)))
  await assert.rejects(fetchDeckCards(async (name, input) => {
    if (input.cursor) throw new Error('断开')
    return rpc(name, input)
  }), /断开/)
})
