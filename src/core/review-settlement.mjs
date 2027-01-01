// Independent-review settlement (#304), moved out of the orchestrator unchanged. A verdict binds to the head SHA the
// review was dispatched for: a moved or dirty worktree invalidates it, INCONCLUSIVE gets one automatic follow-up
// question, CHANGES_REQUESTED counts against the rework ceiling, and APPROVED returns an auto-merge plan that the
// caller runs after leaving the per-card settlement chain, serialized per repository.
import { acpStopFailure } from '../session-runtime.mjs'
import { evaluateAutoDispatchBaseGuard } from './build-settlement.mjs'
import { MAX_LAST_ERROR_CHARS, clampText } from './diff-budget.mjs'
import {
  QUOTA_COOLDOWN_CATEGORY, actualReviewModelFacts, formatConfigLabel, mergeTriedConfigIds, normalizeModelConfigs, selectNextFallbackConfig,
} from './failover.mjs'
import { isSqliteLockError } from './outbox-helpers.mjs'
import { isWorkspaceProject } from './project-setup.mjs'
import { REVIEW_SUMMARY_CHARS, REWORK_STREAK_THRESHOLD, formatReviewSummaryTruncationNote, parseReviewVerdict } from './prompts.mjs'
import { isUserAbortedFailure } from './runtime-events.mjs'
import { canTransition, transitionPhase } from './state-machine.mjs'
import { isDeployKind } from './text-deliverable.mjs'
import { lastMergeMark, mergeTicket, pendingMergeFailure } from './two-stage-gate.mjs'

export const REVIEW_VERDICT_NUDGE_PROMPT = '你的上一条审查回复未包含必需的结构化裁决行。请勿修改任何文件，直接在最后一行独占输出 `VERDICT: APPROVED` 或 `VERDICT: CHANGES_REQUESTED`（若需返工请附具体文件路径与修复建议）。'

// Run attributes come from the live run table and fall back to the durable outbox payload (replay, restart).
export function resolveReviewActive({ runId = '', sessionId = '', active = null, payload = {} } = {}) {
  return {
    runId,
    sessionId,
    agentId: String(active?.agentId || payload.agentId || ''),
    configId: String(active?.configId || payload.configId || ''),
    triedConfigIds: Array.isArray(active?.triedConfigIds) && active.triedConfigIds.length
      ? active.triedConfigIds
      : (Array.isArray(payload.triedConfigIds) ? payload.triedConfigIds : []),
    targetHeadSha: String(active?.targetHeadSha || payload.targetHeadSha || ''),
    dispatchId: String(active?.dispatchId || payload.dispatchId || ''),
    routing: active?.routing || payload.routing || null,
    handoff: active?.handoff || payload.handoff || null,
    verdictNudged: Boolean(active?.verdictNudged ?? payload.verdictNudged ?? false),
    priorReviewSummary: String(active?.priorReviewSummary || payload.priorReviewSummary || ''),
    priorReviewFullChars: Number(active?.priorReviewFullChars || payload.priorReviewFullChars || 0),
    priorReviewTruncated: Boolean(active?.priorReviewTruncated ?? payload.priorReviewTruncated ?? false),
    autoReview: Boolean(active?.autoReview ?? payload.autoReview ?? false),
  }
}

// Summary stored on the card. A follow-up reply that is little more than the verdict line keeps the first answer's
// summary in front, and the full length counts both answers even when the first one was already truncated.
export function reviewSummaryFigures({ summary, reply, displayReply, active }) {
  let next = summary
  const displayTrimmed = displayReply.trim()
  let summaryFullChars = displayTrimmed.length
  let summaryTruncated = summaryFullChars > REVIEW_SUMMARY_CHARS
  if (displayReply !== reply) next = clampText(displayTrimmed, REVIEW_SUMMARY_CHARS)
  const strippedNudgeReply = displayTrimmed.replace(/VERDICT\s*:\s*(APPROVED|CHANGES_REQUESTED)\b/gi, '').trim()
  if (active.verdictNudged && active.priorReviewSummary && strippedNudgeReply.length < 40) {
    const combined = `${active.priorReviewSummary}\n\n${displayTrimmed}`.trim()
    const priorFull = Number(active.priorReviewFullChars) || active.priorReviewSummary.length
    summaryFullChars = active.priorReviewTruncated
      ? priorFull + (displayTrimmed ? 2 + displayTrimmed.length : 0)
      : combined.length
    summaryTruncated = Boolean(active.priorReviewTruncated) || combined.length > REVIEW_SUMMARY_CHARS
    next = clampText(combined, REVIEW_SUMMARY_CHARS)
  }
  return { summary: next, summaryFullChars, summaryTruncated }
}

// A review dispatched for a head SHA no longer applies once the worktree moved or holds uncommitted files.
export function isStaleReviewBinding(todo, targetHeadSha, binding) {
  return Boolean(
    todo.worktreePath
    && targetHeadSha
    && (!binding.clean || binding.headSha !== targetHeadSha),
  )
}

// The review record stored on the card, bound to the reviewed head SHA, with the incremental handoff it was given.
export function buildReviewRecord({ parsed, active, reviewerModel, headSha, reviewedAt, stale, binding }) {
  const priorHandoff = active.handoff || null
  return {
    verdict: parsed.verdict,
    explicit: parsed.explicit,
    summary: parsed.summary,
    summaryFullChars: parsed.summaryFullChars,
    summaryTruncated: parsed.summaryTruncated,
    reviewerAgentId: active.agentId,
    reviewerModel,
    headSha,
    reviewedAt,
    ...(priorHandoff?.previousHeadSha ? { previousHeadSha: priorHandoff.previousHeadSha } : {}),
    ...(priorHandoff?.previousChangesRequestedSummary ? {
      previousChangesRequestedSummary: priorHandoff.previousChangesRequestedSummary,
      ...(priorHandoff.previousChangesRequestedHeadSha ? { previousChangesRequestedHeadSha: priorHandoff.previousChangesRequestedHeadSha } : {}),
      ...(priorHandoff.previousChangesRequestedAt ? { previousChangesRequestedAt: priorHandoff.previousChangesRequestedAt } : {}),
      ...(priorHandoff.previousSummaryFullChars ? { previousSummaryFullChars: priorHandoff.previousSummaryFullChars } : {}),
      ...(priorHandoff.previousSummaryTruncated ? { previousSummaryTruncated: true } : {}),
    } : {}),
    ...(priorHandoff ? {
      handoff: {
        status: priorHandoff.status,
        previousHeadSha: priorHandoff.previousHeadSha,
        commitCount: priorHandoff.commitCount,
        rewritten: priorHandoff.rewritten,
      },
    } : {}),
    // #310 routing keeps the plan made at start; on #310 records (primaryConfigId) actualModel / actualFamily add what
    // this review really ran on. Records from before #310 stay exactly as they were.
    ...(active.routing && (active.routing.reason || active.routing.crossFamily || active.routing.quota || active.routing.primaryConfigId)
      ? { routing: active.routing.primaryConfigId ? { ...active.routing, ...actualReviewModelFacts(reviewerModel) } : active.routing }
      : {}),
    ...(stale ? { stale: true, dirtyFiles: binding.dirtyFiles || [] } : {}),
  }
}

// CHANGES_REQUESTED advances the rework count; beyond the configured ceiling the card goes to the user instead.
export function nextReworkStep(reworkCount, maxAutoReworks) {
  const nextReworkCount = Number(reworkCount || 0) + 1
  return { nextReworkCount, limitReached: nextReworkCount > maxAutoReworks }
}

export function reworkLimitQuestion({ reworkCount, maxAutoReworks, summary, askedAt }) {
  return {
    title: `已连续返工 ${reworkCount || 0} 次（达上限 ${maxAutoReworks}），请拍板是否继续返工或人工介入`,
    why: clampText(summary || '独立审查再次要求返工', 600),
    recommendation: '先查看最新审查意见并补充更明确约束，再继续返工或关闭卡片。',
    options: [
      { id: 'continue', label: '补充说明并继续返工' },
      { id: 'review', label: '人工接管评审' },
    ],
    askedAt,
    answeredAt: 0,
    answeredOptionId: '',
    answeredText: '',
  }
}

// Wake text for an approval that is not merged automatically.
export function reviewApprovedWake({ deployHumanGate = false, uiHumanGate = false, workspace = false } = {}) {
  return deployHumanGate
    ? '独立审查已通过，但本卡受部署人工红线保护，需用户在看板人工放行后再收口'
    : uiHumanGate
      ? '独立审查已通过，但本卡含 UI 改动或截图待人工确认，已生成待拍板交付卡等待用户确认后合入'
      : (workspace ? '独立审查通过，交付文件待验收' : '独立审查通过，可合入主分支')
}

export function changesRequestedNotice(nextReworkCount) {
  return nextReworkCount >= 2
    ? `提示：本卡已连续第 ${nextReworkCount} 次被审查打回，请先核查根因并调整方案/拆卡，勿原样重试。`
    : '卡片已停靠在待处理（review），请结合审查意见调用 message_todo 或 run_build 安排返工。'
}

// #623: cap consecutive direct auto-reworks at 2 so the 3rd consecutive rejection ("连续第 3 次")
// always parks for Chief strategy review / card split even if maxAutoReworks is raised above 3.
export const MAX_CONSECUTIVE_AUTO_REWORKS = 2

export function isAutoReworkOnChangesRequestedEnabled(project) {
  if (!project) return false
  if (project.autoReworkOnChangesRequested !== undefined && project.autoReworkOnChangesRequested !== null) {
    return Boolean(project.autoReworkOnChangesRequested)
  }
  return Boolean(project.autoDispatch)
}

// Bare verdict lines without any fix list are ambiguous and must park for Chief instead of blindly reworking.
export function hasActionableReviewFeedback(summary) {
  const stripped = String(summary || '')
    .replace(/VERDICT\s*:\s*(APPROVED|CHANGES_REQUESTED)\b/gi, '')
    .trim()
  return stripped.length > 0
}

// Pure decision gate for post-CHANGES_REQUESTED direct auto-rework (#623).
// Shares evaluateAutoDispatchBaseGuard (incl. testGate.passed === true, deploy redline, uiConfirmPending,
// open/put_aside decisions) and adds reworkLimit, non-consecutive-3rd ceiling, session, and actionable feedback checks.
export function evaluateAutoReworkEligibility({
  todo,
  project,
  parsed,
  nextReworkCount,
  maxAutoReworks,
  reviewSnap = null,
  uiConfirmPending = false,
  hasOpenDecisionCard = false,
  hasQueuedFollowUp = false,
  hasRuntime = false,
  allowedPhases = null,
  expectedVerdict = '',
  expectedReworkCount = null,
  expectedReviewedAt = null,
} = {}) {
  if (Array.isArray(allowedPhases) && !allowedPhases.includes(todo?.phase)) return { eligible: false, reason: 'phase_changed' }
  if (expectedVerdict && todo?.review?.verdict !== expectedVerdict) return { eligible: false, reason: 'verdict_changed' }
  if (expectedReworkCount !== null && Number(todo?.reworkCount || 0) !== Number(expectedReworkCount)) return { eligible: false, reason: 'rework_count_changed' }
  if (expectedReviewedAt !== null && Number(todo?.review?.reviewedAt || 0) !== Number(expectedReviewedAt || 0)) return { eligible: false, reason: 'review_changed' }
  if (!isAutoReworkOnChangesRequestedEnabled(project)) return { eligible: false, reason: 'disabled' }
  if (!hasRuntime) return { eligible: false, reason: 'no_runtime' }
  if (!todo?.sessionId) return { eligible: false, reason: 'no_session' }
  if (hasQueuedFollowUp) return { eligible: false, reason: 'queued_followup' }
  if (nextReworkCount >= maxAutoReworks) return { eligible: false, reason: 'at_max_auto_reworks' }
  if (nextReworkCount > MAX_CONSECUTIVE_AUTO_REWORKS) return { eligible: false, reason: 'consecutive_rework_ceiling' }
  const baseCheck = evaluateAutoDispatchBaseGuard({
    todo,
    project,
    snapshot: reviewSnap,
    uiConfirmPending,
    hasOpenDecisionCard,
    hasQueuedFollowUp,
    hasRuntime,
    allowedPhases,
  })
  if (!baseCheck.eligible) return baseCheck
  if (!hasActionableReviewFeedback(parsed?.summary)) return { eligible: false, reason: 'empty_feedback' }
  return { eligible: true, reason: '' }
}

export function buildAutoReworkNote({ nextReworkCount, maxAutoReworks } = {}) {
  if (Number(nextReworkCount) >= 2) {
    return `独立审查已连续第 ${nextReworkCount}/${maxAutoReworks} 次要求返工（内核自动直通）。请先核查连续打回的根因并调整修复方案，严禁原样重试；对照下方「审查官意见」中的必改清单逐项修复并验证。若发现规格歧义、方案分叉或范围过大需拆卡，请立即调用 ask_user 请总管或用户拍板。`
  }
  return `独立审查要求返工（第 ${nextReworkCount}/${maxAutoReworks} 次，内核自动直通）。请对照下方「审查官意见」中的必改清单逐项修复、运行相关定向测试验证，并提交最新变更。`
}

export function createReviewSettlement({
  db, runtime, clock, emit, log, isDisposed, isStopping,
  git,
  activeBuilds, activeReviews, settledRuns, settlingRuns, pendingReviewNudges,
  readRunSettlement, stampSettlement, scheduleOutboxRetry, emitCollectedEvents, serializeTodoSettlement,
  wakeManagingTopic, drainTodoQueue, runIndependentReview, mergeBuild, autoReworkTodo, checkAutoReworkGuard,
  readTodoBaseDrift, materializeRunText, readLastAssistantReply,
  buildHostDeliverySnapshotSync, syncTodoDeliveryCard, syncTodoDeliveryCardWithSnapshot, attachUiChangeSinceConfirm,
  createQuestionCardSync,
  releaseCooldownOnSuccess, countQuotaFailure, quotaFailureKind, syncQuotaPause,
  resolveEffectiveModelFailure, diagnoseRunFailure, resolveTodoBuildModelInfo,
  holdBuildForRetry, recordTodoJournal, watchStall, forgetStall, clearLiveActivity,
}) {
  const { readReviewBinding } = git

  const hasActiveDecisionOrPlanCard = todoId => {
    if (typeof db.findActiveCard === 'function') {
      return Boolean(db.findActiveCard({ todoId, kind: 'decision' }) || db.findActiveCard({ todoId, kind: 'plan' }))
    }
    return Boolean(
      db.listCards?.({ todoId, kind: 'decision', status: 'open', limit: 1 })?.cards?.length
      || db.listCards?.({ todoId, kind: 'decision', status: 'put_aside', limit: 1 })?.cards?.length
      || db.listCards?.({ todoId, kind: 'plan', status: 'open', limit: 1 })?.cards?.length
      || db.listCards?.({ todoId, kind: 'plan', status: 'put_aside', limit: 1 })?.cards?.length,
    )
  }

  // Apply one independent review terminal outbox settlement atomically to infinite-code.sqlite with run_id idempotency.
  // Preserves reviewSha binding, stale-worktree rejection, reworkCount ceiling, and the merge queue's serialization.
  async function consumeReviewSettlement({
    todoId,
    runId = '',
    sessionId = '',
    active = null,
    outbox = null,
    liveEvent = null,
    fromBoot = false,
  }) {
    const rid = String(runId || outbox?.runId || active?.runId || '').trim()
    const source = readRunSettlement(rid, { sessionId, outbox, active, liveEvent })
    if (source.deferred || source.skipped) return source
    const { authOutbox, authRun, payload, sid, terminalKind } = source

    if (rid) {
      const already = db.getAppliedSettlement(rid)
      if (already) {
        pendingReviewNudges.delete(rid)
        try { runtime?.markOutboxApplied?.(rid, already.appliedAt) } catch {}
        settledRuns.add(rid)
        return { alreadyApplied: true, existing: already, terminalKind: already.terminalKind || terminalKind, appliedAt: already.appliedAt }
      }
    }

    const effectiveActive = resolveReviewActive({ runId: rid, sessionId: sid, active, payload })
    const isCurrentReview = row => Boolean(
      row
      && row.phase === 'reviewing'
      && (!sid || row.reviewSessionId === sid),
    )

    const stampApplied = appliedAt => stampSettlement(rid, appliedAt, 'review')

    const todo = db.getTodo(todoId)
    if (!todo) {
      if (rid) {
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: '', todoId: String(todoId || ''), terminalKind,
            result: { stage: 'review', missing: true }, appliedAt: at,
          })
          stampApplied(at)
        } catch (err) {
          if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) } }
          throw err
        }
      }
      return { missing: true, terminalKind }
    }
    if (!isCurrentReview(todo)) {
      if (rid) {
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: todo.topicId || '', todoId: todo.id, terminalKind,
            result: { stage: 'review', superseded: true, currentPhase: todo.phase }, appliedAt: at,
          })
          stampApplied(at)
        } catch (err) {
          if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) } }
          throw err
        }
      }
      return { superseded: true, terminalKind }
    }
    const project = db.getProject(todo.projectId)

    if (terminalKind === 'completed') {
      const reply = (authOutbox && typeof payload.reply === 'string') ? payload.reply : readLastAssistantReply(sid)
      const displayReply = materializeRunText(todo, reply)
      const parsed = parseReviewVerdict(reply)
      const { summary, summaryFullChars, summaryTruncated } = reviewSummaryFigures({
        summary: parsed.summary, reply, displayReply, active: effectiveActive,
      })
      parsed.summary = summary
      parsed.summaryFullChars = summaryFullChars
      parsed.summaryTruncated = summaryTruncated

      const reviewSettleDrift = await readTodoBaseDrift(todo, project)
      let binding = todo.worktreePath
        ? await readReviewBinding(todo.worktreePath, { repoPath: project?.repoPath })
        : { headSha: effectiveActive.targetHeadSha, clean: true, dirtyCount: 0, dirtyFiles: [] }
      if (todo.worktreePath && !isWorkspaceProject(project)) {
        binding = await attachUiChangeSinceConfirm(todo, project, binding)
      }
      if (isDisposed()) return { skipped: true }
      const preTxTodo = db.getTodo(todoId)
      if (!isCurrentReview(preTxTodo)) {
        if (rid) {
          try {
            const at = clock()
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: preTxTodo?.topicId || '', todoId, terminalKind: 'completed',
              result: { stage: 'review', superseded: true, currentPhase: preTxTodo?.phase || '' }, appliedAt: at,
            })
            stampApplied(at)
          } catch (err) {
            if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) } }
            throw err
          }
        }
        return { superseded: true, terminalKind: 'completed' }
      }

      const boundSha = effectiveActive.targetHeadSha || binding.headSha || ''
      const staleWorktree = isStaleReviewBinding(preTxTodo, effectiveActive.targetHeadSha, binding)

      // Turn-1 INCONCLUSIVE auto-nudge (live only): commit Turn-1 chat + ledger and launch Turn-2 with settlement metadata.
      // Deduplicate by original runId so core DB write-lock retries reuse the already-launched nudgeRunId without re-calling runtime.run().
      if (!staleWorktree && parsed.verdict === 'INCONCLUSIVE' && !effectiveActive.verdictNudged && !fromBoot && runtime && preTxTodo.reviewSessionId) {
        const existingNudge = rid ? pendingReviewNudges.get(rid) : null
        let nudgeRunId = String(existingNudge?.nudgeRunId || '')
        let nudgeLaunched = Boolean(existingNudge)
        let nudgeErr = null
        if (!nudgeLaunched) {
          const reviewer = effectiveActive.agentId ? db.getAgent(effectiveActive.agentId) : null
          const revConfigs = reviewer ? normalizeModelConfigs(reviewer.modelConfigs, reviewer) : []
          const revCfg = revConfigs.find(c => c.id === effectiveActive.configId) || revConfigs[0] || null
          const nudgePrompt = REVIEW_VERDICT_NUDGE_PROMPT
          try {
            const launched = runtime.run(preTxTodo.reviewSessionId, nudgePrompt, {
              ...(revCfg ? { modelConfig: revCfg } : {}),
              settlement: {
                stage: 'review',
                todoId,
                agentId: effectiveActive.agentId,
                configId: effectiveActive.configId,
                dispatchId: effectiveActive.dispatchId,
                targetHeadSha: effectiveActive.targetHeadSha,
                triedConfigIds: effectiveActive.triedConfigIds,
                routing: effectiveActive.routing,
                handoff: effectiveActive.handoff,
                verdictNudged: true,
                priorReviewSummary: parsed.summary,
                priorReviewFullChars: summaryFullChars,
                priorReviewTruncated: summaryTruncated,
              },
            })
            if (launched) {
              nudgeLaunched = true
              nudgeRunId = String(launched?.run_id || '')
              if (rid) {
                pendingReviewNudges.set(rid, {
                  todoId,
                  sessionId: preTxTodo.reviewSessionId,
                  nudgeRunId,
                  createdAt: clock(),
                })
                if (pendingReviewNudges.size > 200) {
                  pendingReviewNudges.delete(pendingReviewNudges.keys().next().value)
                }
              }
            }
          } catch (err) {
            nudgeErr = err
          }
        }
        if (nudgeLaunched) {
          const appliedAt = clock()
          const nudgeEvents = []
          let nudgeTx
          try {
            nudgeTx = db.withTransaction('todo_review_nudge', () => {
              if (rid) {
                const existing = db.getAppliedSettlement(rid)
                if (existing) return { alreadyApplied: true, appliedAt: existing.appliedAt }
              }
              const latestTodo = db.getTodo(todoId)
              if (!isCurrentReview(latestTodo)) {
                if (rid) {
                  db.recordAppliedSettlement({
                    runId: rid, sessionId: sid, topicId: latestTodo?.topicId || '', todoId, terminalKind: 'completed',
                    result: { stage: 'review', superseded: true, currentPhase: latestTodo?.phase || '' }, appliedAt,
                  })
                }
                return { superseded: true, appliedAt }
              }
              releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, nudgeEvents)
              if (reply) db.appendTodoChat(todoId, { role: 'assistant', src: 'review', text: displayReply, runId: rid })
              db.appendTodoTimeline(todoId, '独立审查回复缺少 VERDICT 裁决行，内核已自动追问一次确认结论', { reviewDispatchId: effectiveActive.dispatchId })
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: latestTodo.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'review', outcome: 'verdict_nudged', nextRunId: nudgeRunId }, appliedAt,
                })
              }
              return { applied: true, appliedAt }
            })
          } catch (err) {
            if (isSqliteLockError(err)) {
              if (rid) settledRuns.delete(rid)
              log?.warn?.('[core] todo review nudge settlement deferred (database locked)', {
                todoId, runId: rid, nudgeRunId, error: String(err?.message || err),
              })
              scheduleOutboxRetry()
              return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
            }
            throw err
          }
          stampApplied(nudgeTx?.appliedAt || appliedAt)
          if (nudgeTx?.applied) {
            emitCollectedEvents(nudgeEvents)
            const nudgeAuth = nudgeRunId ? runtime?.getAuthoritativeRunState?.(nudgeRunId) : null
            const nudgeEnded = Boolean(
              nudgeAuth && (nudgeAuth.status === 'completed' || nudgeAuth.status === 'failed' || nudgeAuth.status === 'stopped'),
            )
            if (!nudgeEnded) {
              activeReviews.set(todoId, {
                ...effectiveActive,
                runId: nudgeRunId,
                verdictNudged: true,
                priorReviewSummary: parsed.summary,
                priorReviewFullChars: summaryFullChars,
                priorReviewTruncated: summaryTruncated,
              })
              watchStall(todoId, preTxTodo.reviewSessionId, 'reviewing')
            } else {
              scheduleOutboxRetry(50)
            }
            return { applied: true, outcome: 'verdict_nudged', terminalKind: 'completed', skipDrain: true }
          }
          return {
            alreadyApplied: Boolean(nudgeTx?.alreadyApplied),
            superseded: Boolean(nudgeTx?.superseded),
            terminalKind: 'completed',
            skipDrain: true,
          }
        }
        // Auto-nudge failed to launch; fall through to INCONCLUSIVE settlement with note.
        effectiveActive.nudgeFailedNote = `独立审查自动追问失败（${clampText(String(nudgeErr?.message || nudgeErr), 160)}），将直接退回待验收`
      }

      const appliedAt = clock()
      const eventsToEmit = []
      let txResult
      try {
        txResult = db.withTransaction('todo_review_settlement', () => {
          if (rid) {
            const existing = db.getAppliedSettlement(rid)
            if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
          }
          const latestTodo = db.getTodo(todoId)
          if (!isCurrentReview(latestTodo)) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: latestTodo?.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', superseded: true, currentPhase: latestTodo?.phase || '' }, appliedAt,
              })
            }
            return { superseded: true, appliedAt }
          }
          releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, eventsToEmit)
          if (reply) db.appendTodoChat(todoId, { role: 'assistant', src: 'review', text: displayReply, runId: rid })

          const reviewerModel = String(
            liveEvent?.model
            || payload.model
            || latestTodo.reviewModelState?.actualModelId
            || latestTodo.reviewModelState?.requestedModel
            || '',
          )
          const reviewObj = buildReviewRecord({
            parsed, active: effectiveActive, reviewerModel, headSha: boundSha, reviewedAt: appliedAt, stale: staleWorktree, binding,
          })

          if (staleWorktree) {
            const dirtyNote = Array.isArray(binding.dirtyFiles) && binding.dirtyFiles.length
              ? `（未提交文件：${binding.dirtyFiles.slice(0, 6).join(', ')}）`
              : ''
            const reason = `审查期间工作树发生变更，审查结论已失效${dirtyNote}`
            const failedPhase = canTransition(latestTodo.phase, 'BUILD_FAILED') ? transitionPhase(latestTodo.phase, 'BUILD_FAILED') : 'failed'
            const invalidated = db.updateTodo(todoId, {
              phase: failedPhase,
              reviewSha: '',
              review: { ...reviewObj, staleReason: reason },
              lastError: reason,
              timeline: [...(latestTodo.timeline || []), { at: appliedAt, event: reason }],
            })
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: invalidated.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', outcome: 'stale', phase: failedPhase, headSha: boundSha }, appliedAt,
              })
            }
            eventsToEmit.push({
              type: 'core.todo.review.stale',
              payload: { todo: invalidated, review: invalidated.review, expectedHeadSha: effectiveActive.targetHeadSha, observedHeadSha: binding.headSha, clean: binding.clean, dirtyFiles: binding.dirtyFiles || [] },
            })
            return { applied: true, outcome: 'stale', todo: invalidated, reason, appliedAt }
          }

          if (parsed.verdict === 'INCONCLUSIVE') {
            const reviewPhase = canTransition(latestTodo.phase, 'CANCEL') ? transitionPhase(latestTodo.phase, 'CANCEL') : 'review'
            const inconclusive = db.updateTodo(todoId, {
              phase: reviewPhase,
              reviewSha: '',
              review: reviewObj,
              timeline: [
                ...(latestTodo.timeline || []),
                ...(effectiveActive.nudgeFailedNote ? [{ at: appliedAt, event: effectiveActive.nudgeFailedNote }] : []),
                { at: appliedAt, event: '独立审查未输出明确 VERDICT 裁决，退回待验收（未消耗返工次数）' },
              ],
            })
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: inconclusive.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', outcome: 'inconclusive', phase: reviewPhase }, appliedAt,
              })
            }
            eventsToEmit.push({ type: 'core.todo.review.inconclusive', payload: { todo: inconclusive, review: reviewObj } })
            return { applied: true, outcome: 'inconclusive', todo: inconclusive, reviewObj, appliedAt }
          }

          if (parsed.verdict === 'APPROVED') {
            const nextPhase = canTransition(latestTodo.phase, 'REVIEW_APPROVED') ? transitionPhase(latestTodo.phase, 'REVIEW_APPROVED') : 'review'
            let approved = db.updateTodo(todoId, {
              phase: nextPhase,
              reviewSha: boundSha,
              review: reviewObj,
              timeline: [...(latestTodo.timeline || []), { at: appliedAt, event: `独立审查通过（VERDICT: APPROVED${boundSha ? `, ${boundSha.slice(0, 8)}` : ''}）` }],
            })
            eventsToEmit.push({ type: 'core.todo.review.approved', payload: { todo: approved, review: reviewObj } })
            const deployHumanGate = Boolean(
              isDeployKind(approved.kind)
              && project?.requireHumanForDeploy !== false
              && !approved.deployApprovedAt,
            )
            const reviewLiveBinding = approved.worktreePath && !isWorkspaceProject(project)
              ? {
                  headSha: boundSha || binding.headSha || '',
                  clean: Boolean(binding.clean),
                  dirtyFiles: binding.dirtyFiles || [],
                  ...(typeof binding.uiChangedSinceConfirm === 'boolean' ? { uiChangedSinceConfirm: binding.uiChangedSinceConfirm } : {}),
                }
              : null
            let approvedSnap = null
            try {
              approvedSnap = buildHostDeliverySnapshotSync(approved, { liveBinding: reviewLiveBinding, baseDrift: reviewSettleDrift })
            } catch (snapErr) {
              if (isSqliteLockError(snapErr)) throw snapErr
              log?.warn?.('[core] post-review delivery snapshot failed', { todoId, error: String(snapErr?.message || snapErr) })
            }
            const uiHumanGate = Boolean(approvedSnap?.deliveryState?.uiConfirmPending)
            const canAutoMerge = Boolean(project?.autoMergeAfterReview && !deployHumanGate && !uiHumanGate)
            if (canAutoMerge) {
              // #331 the merge may wait for other cards and for a full gate run. Written with the verdict, so a restart
              // in between can tell that this card still owes its auto-merge.
              const event = isWorkspaceProject(project) ? '已排队自动收口'
                : `已排队自动合入${project.testCommand?.trim() ? '，当前提交的全量测试门禁通过后执行' : ''}`
              approved = db.appendTodoTimeline(todoId, event, { kind: 'merge.queued', ...mergeTicket({ headSha: boundSha, queuedAt: appliedAt, autoMerged: true }) })
            } else {
              try {
                const trigger = deployHumanGate
                  ? 'review_approved_deploy_redline'
                  : (uiHumanGate ? 'review_approved_ui_confirm' : 'review_approved_manual_merge')
                syncTodoDeliveryCardWithSnapshot(approved, project, approvedSnap, { trigger, liveBinding: reviewLiveBinding, baseDrift: reviewSettleDrift, eventsToEmit })
              } catch (dlvErr) {
                if (isSqliteLockError(dlvErr)) throw dlvErr
                log?.warn?.('[core] review_approved delivery card sync skipped', { todoId, error: String(dlvErr?.message || dlvErr) })
              }
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: approved.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', outcome: 'approved', verdict: 'APPROVED', phase: nextPhase, reviewSha: boundSha, canAutoMerge }, appliedAt,
              })
            }
            return {
              applied: true,
              outcome: 'approved',
              todo: approved,
              reviewObj,
              deployHumanGate,
              uiHumanGate,
              canAutoMerge,
              appliedAt,
            }
          }

          // CHANGES_REQUESTED
          const maxAutoReworks = db.getSettings().maxAutoReworks ?? REWORK_STREAK_THRESHOLD
          const { nextReworkCount, limitReached } = nextReworkStep(latestTodo.reworkCount, maxAutoReworks)
          if (limitReached) {
            const { card, question } = createQuestionCardSync(reworkLimitQuestion({
              reworkCount: latestTodo.reworkCount, maxAutoReworks, summary: parsed.summary, askedAt: appliedAt,
            }), { projectId: latestTodo.projectId, topicId: latestTodo.topicId, todoId })
            const confirmPhase = canTransition(latestTodo.phase, 'ASK_QUESTION')
              ? transitionPhase(latestTodo.phase, 'ASK_QUESTION')
              : 'confirm'
            const escalated = db.updateTodo(todoId, {
              phase: confirmPhase,
              reviewSha: '',
              review: reviewObj,
              reworkCount: nextReworkCount,
              question,
              timeline: [...(latestTodo.timeline || []), { at: appliedAt, event: `独立审查第 ${nextReworkCount} 次要求返工，已超过自动返工上限（${maxAutoReworks}），转入待你拍板（confirm）` }],
            })
            recordTodoJournal(escalated, {
              eventKind: 'rework_limit',
              finalStatus: 'confirm',
              summary: `自动返工达上限 (${maxAutoReworks})：${parsed.summary || ''}`,
              actor: effectiveActive.agentId || 'reviewer',
              idempotencyKey: `${escalated.id}:rework_limit:${nextReworkCount}`,
            })
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: escalated.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'review', outcome: 'rework_limit', verdict: 'CHANGES_REQUESTED', phase: confirmPhase, reworkCount: nextReworkCount }, appliedAt,
              })
            }
            eventsToEmit.push({ type: 'core.todo.review.changes_requested', payload: { todo: escalated, review: reviewObj, reworkLimitReached: true } })
            eventsToEmit.push({ type: 'core.todo.question', payload: { todo: escalated, question, card } })
            return { applied: true, outcome: 'rework_limit', todo: escalated, reviewObj, maxAutoReworks, nextReworkCount, appliedAt }
          }

          const nextPhase = canTransition(latestTodo.phase, 'REVIEW_CHANGES_REQUESTED')
            ? transitionPhase(latestTodo.phase, 'REVIEW_CHANGES_REQUESTED')
            : 'review'
          const changesLiveBinding = latestTodo.worktreePath && !isWorkspaceProject(project)
            ? {
                headSha: boundSha || binding.headSha || '',
                clean: Boolean(binding.clean),
                dirtyFiles: binding.dirtyFiles || [],
                ...(typeof binding.uiChangedSinceConfirm === 'boolean' ? { uiChangedSinceConfirm: binding.uiChangedSinceConfirm } : {}),
              }
            : null
          let changesSnap = null
          try {
            changesSnap = buildHostDeliverySnapshotSync(
              { ...latestTodo, phase: nextPhase, reviewSha: '', review: reviewObj, reworkCount: nextReworkCount },
              { liveBinding: changesLiveBinding, baseDrift: reviewSettleDrift },
            )
          } catch (snapErr) {
            if (isSqliteLockError(snapErr)) throw snapErr
            log?.warn?.('[core] post-changes-requested delivery snapshot failed', { todoId, error: String(snapErr?.message || snapErr) })
          }
          const autoReworkCheck = evaluateAutoReworkEligibility({
            todo: latestTodo,
            project,
            parsed,
            nextReworkCount,
            maxAutoReworks,
            reviewSnap: changesSnap,
            hasOpenDecisionCard: hasActiveDecisionOrPlanCard(todoId),
            hasQueuedFollowUp: Boolean(db.getTodoQueueItem?.(todoId)),
            hasRuntime: Boolean(runtime && typeof autoReworkTodo === 'function'),
          })
          const canAutoRework = Boolean(autoReworkCheck.eligible && !fromBoot)
          const parkedReview = db.updateTodo(todoId, {
            phase: nextPhase,
            reviewSha: '',
            review: reviewObj,
            reworkCount: nextReworkCount,
            timeline: [
              ...(latestTodo.timeline || []),
              {
                at: appliedAt,
                event: canAutoRework
                  ? `独立审查要求返工（VERDICT: CHANGES_REQUESTED，第 ${nextReworkCount}/${maxAutoReworks} 次），已触发自动回传必改清单直通返工`
                  : `独立审查要求返工（VERDICT: CHANGES_REQUESTED，第 ${nextReworkCount}/${maxAutoReworks} 次），已停靠待处理等待总管调度返工`,
              },
            ],
          })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: parkedReview.topicId || '', todoId, terminalKind: 'completed',
              result: {
                stage: 'review',
                outcome: 'changes_requested',
                verdict: 'CHANGES_REQUESTED',
                phase: nextPhase,
                reworkCount: nextReworkCount,
                ...(canAutoRework ? { canAutoRework: true } : {}),
              },
              appliedAt,
            })
          }
          eventsToEmit.push({
            type: 'core.todo.review.changes_requested',
            payload: { todo: parkedReview, review: reviewObj, ...(canAutoRework ? { autoRework: true } : {}) },
          })
          return {
            applied: true,
            outcome: 'changes_requested',
            todo: parkedReview,
            reviewObj,
            maxAutoReworks,
            nextReworkCount,
            canAutoRework,
            liveBinding: changesLiveBinding,
            appliedAt,
          }
        })
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo review settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
        }
        throw err
      }

      stampApplied(txResult.appliedAt || appliedAt)
      if (!fromBoot) emitCollectedEvents(eventsToEmit)

      if (txResult.applied) {
        if (txResult.outcome === 'stale' && !fromBoot) {
          await wakeManagingTopic(txResult.todo, 'review_stale', txResult.reason, { baseDrift: reviewSettleDrift })
        } else if (txResult.outcome === 'inconclusive' && !fromBoot) {
          await wakeManagingTopic(txResult.todo, 'review_inconclusive', '独立审查未输出明确的 VERDICT（APPROVED / CHANGES_REQUESTED），请查看审查输出后决定重审或返工', { baseDrift: reviewSettleDrift })
        } else if (txResult.outcome === 'approved') {
          if (txResult.canAutoMerge && !fromBoot) {
            return {
              ...txResult,
              terminalKind: 'completed',
              autoMergePlan: {
                todoId,
                project,
                approved: txResult.todo,
                reviewSettleDrift,
              },
            }
          }
          if (!fromBoot) {
            const detail = reviewApprovedWake({ ...txResult, workspace: isWorkspaceProject(project) })
            await wakeManagingTopic(txResult.todo, 'review_approved', detail, { baseDrift: reviewSettleDrift })
          }
        } else if (txResult.outcome === 'rework_limit' && !fromBoot) {
          const escalatedSummary = [parsed.summary, formatReviewSummaryTruncationNote(txResult.reviewObj, txResult.todo)].filter(Boolean).join('\n')
          await wakeManagingTopic(txResult.todo, 'rework_limit_reached', `已达自动返工上限（${txResult.maxAutoReworks} 次），请结合以下审查意见决定下一步：\n${escalatedSummary}`, { baseDrift: reviewSettleDrift })
        } else if (txResult.outcome === 'changes_requested' && !fromBoot) {
          if (txResult.canAutoRework) {
            return {
              ...txResult,
              terminalKind: 'completed',
              autoReworkPlan: {
                todoId,
                project,
                parked: txResult.todo,
                reviewObj: txResult.reviewObj,
                nextReworkCount: txResult.nextReworkCount,
                maxAutoReworks: txResult.maxAutoReworks,
                reviewSettleDrift,
                liveBinding: txResult.liveBinding || null,
              },
            }
          }
          const pivotNotice = changesRequestedNotice(txResult.nextReworkCount)
          await wakeManagingTopic(
            txResult.todo,
            'review_changes_requested',
            [pivotNotice, parsed.summary, formatReviewSummaryTruncationNote(txResult.reviewObj, txResult.todo)].filter(Boolean).join('\n'),
            { baseDrift: reviewSettleDrift },
          )
        }
      }
      return { ...txResult, terminalKind: 'completed' }
    }

    const userAborted = terminalKind === 'stopped'
      || Boolean(payload.userAborted)
      || (terminalKind === 'failed' && isUserAbortedFailure(liveEvent || payload.failure || {}, liveEvent?.error || payload.error || authRun?.error || ''))

    if (terminalKind === 'failed' && !userAborted) {
      const errText = String(liveEvent?.error || payload.error || authRun?.error || '审查会话异常结束')
      const reviewer = effectiveActive.agentId ? db.getAgent(effectiveActive.agentId) : null
      const stopReason = String(liveEvent?.stop_reason || payload.stopReason || payload.failure?.stopReason || '')
      const abnormalStop = acpStopFailure(stopReason)
      let failure = abnormalStop || payload.diagnosedFailure || null
      if (!failure) {
        const diagInput = liveEvent || (payload.failure ? { error_code: payload.failure.code, remedy: payload.failure.remedy, matched_rule_id: payload.failure.matchedRuleId, stop_reason: stopReason } : {})
        failure = (await diagnoseRunFailure(diagInput, errText, reviewer, { todoId })).failure
        if (rid) runtime?.updateRunSettlementMeta?.(rid, { diagnosing: false, diagnosedFailure: failure })
      }
      if (isDisposed() || isStopping()) return { skipped: true }
      const latestTodo = db.getTodo(todoId)
      if (!isCurrentReview(latestTodo)) {
        if (rid) {
          const at = clock()
          try {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: latestTodo?.topicId || '', todoId, terminalKind: 'failed',
              result: { stage: 'review', superseded: true, currentPhase: latestTodo?.phase || '' }, appliedAt: at,
            })
            stampApplied(at)
          } catch (err) {
            if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) } }
            throw err
          }
        }
        return { superseded: true, terminalKind: 'failed' }
      }
      const cls = resolveEffectiveModelFailure(errText, failure)
      const quotaKind = quotaFailureKind(failure, cls)
      const quotaLimit = db.getSettings().quotaFailLimit
      const wouldReachQuotaLimit = Boolean(quotaKind && (Number(latestTodo.quotaFailCount || 0) + 1 >= quotaLimit))

      if (!fromBoot && !abnormalStop && cls.switchable && reviewer?.autoFallback && !wouldReachQuotaLimit) {
        const tried = mergeTriedConfigIds(effectiveActive.triedConfigIds, effectiveActive.configId)
        let fallback = null
        let failoverAt = 0
        const prepEvents = []
        try {
          db.withTransaction('review_failover_prep', () => {
            if (rid && db.getAppliedSettlement(rid)) return
            const cur = db.getTodo(todoId)
            if (!isCurrentReview(cur)) return
            const candidate = selectNextFallbackConfig({
              agent: reviewer,
              failedConfigId: effectiveActive.configId,
              cooldowns: db.listCooldownsForAgent(reviewer.id),
              quotaSnapshots: db.listQuotaProviders(),
              avoidFamily: resolveTodoBuildModelInfo(cur, project)?.family || '',
              nowMs: clock(),
              excludeConfigIds: tried,
            })
            if (!candidate) return
            failoverAt = clock()
            countQuotaFailure(todoId, quotaKind, errText, prepEvents)
            db.recordConfigCooldown({
              agentId: reviewer.id,
              configId: effectiveActive.configId,
              category: quotaKind === 'quota' ? QUOTA_COOLDOWN_CATEGORY : cls.category,
              reason: errText,
            })
            if (quotaKind === 'quota') syncQuotaPause(reviewer, failoverAt, prepEvents)
            db.appendTodoTimeline(todoId, `审查故障（${cls.label}），自动切换至 ${formatConfigLabel(candidate.config, candidate.index)} 重审`)
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: cur.topicId || '', todoId, terminalKind: 'failed',
                result: { stage: 'review', failover: true, fallbackConfigId: candidate.config.id }, appliedAt: failoverAt,
              })
            }
            fallback = candidate
          })
        } catch (err) {
          if (isSqliteLockError(err)) {
            if (rid) settledRuns.delete(rid)
            log?.warn?.('[core] review failover prep deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
            scheduleOutboxRetry()
            return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) }
          }
          throw err
        }
        if (fallback) {
          stampApplied(failoverAt || clock())
          emitCollectedEvents(prepEvents)
          await runIndependentReview({
            todoId,
            reviewerAgentId: reviewer.id,
            configId: fallback.config.id,
            explicitConfig: true,
            triedConfigIds: tried,
            ...(effectiveActive.autoReview ? { caller: 'kernel', autoReview: true, autoReviewFailover: true } : {}),
          })
          return { applied: true, failover: true, terminalKind: 'failed' }
        }
      }

      const reviewFailDrift = await readTodoBaseDrift(latestTodo, project)
      const appliedAt = clock()
      const eventsToEmit = []
      let txResult
      try {
        txResult = db.withTransaction('todo_review_settlement', () => {
          if (rid) {
            const existing = db.getAppliedSettlement(rid)
            if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
          }
          const freshLatestTodo = db.getTodo(todoId)
          if (!isCurrentReview(freshLatestTodo)) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: freshLatestTodo?.topicId || '', todoId, terminalKind: 'failed',
                result: { stage: 'review', superseded: true, currentPhase: freshLatestTodo?.phase || '' }, appliedAt,
              })
            }
            return { superseded: true, appliedAt }
          }
          countQuotaFailure(todoId, quotaKind, errText, eventsToEmit)
          if (quotaKind === 'quota' && reviewer && effectiveActive.configId) {
            db.recordConfigCooldown({ agentId: reviewer.id, configId: effectiveActive.configId, category: QUOTA_COOLDOWN_CATEGORY, reason: errText })
            syncQuotaPause(reviewer, appliedAt, eventsToEmit)
          }
          const curAfterQuota = db.getTodo(todoId)
          const failedPhase = canTransition(curAfterQuota.phase, 'BUILD_FAILED') ? transitionPhase(curAfterQuota.phase, 'BUILD_FAILED') : 'failed'
          const storedError = clampText(errText, MAX_LAST_ERROR_CHARS)
          const timelineEntry = {
            at: appliedAt,
            event: `独立审查失败：${errText}${failure.remedy ? `（建议处置：${failure.remedy}）` : ''}`,
            kind: 'run.failed',
            error: storedError,
            errorCode: failure.code,
            remedy: failure.remedy,
            matchedRuleId: failure.matchedRuleId,
          }
          if (abnormalStop && db.getTodoQueueItem(todoId)) {
            holdBuildForRetry(curAfterQuota, effectiveActive)
            timelineEntry.event += '。已保留未送达的指令，等待明确重试或返工'
          }
          const failedTodo = db.updateTodo(todoId, {
            phase: failedPhase,
            lastError: storedError,
            timeline: [...(curAfterQuota.timeline || []), timelineEntry],
          })
          recordTodoJournal(failedTodo, {
            eventKind: 'review_failed',
            finalStatus: 'failed',
            summary: `独立审查失败：${errText}`,
            actor: effectiveActive.agentId || 'reviewer',
            idempotencyKey: `${failedTodo.id}:review_failed:${rid || failedTodo.updatedAt}`,
          })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: failedTodo.topicId || '', todoId, terminalKind: 'failed',
              result: { stage: 'review', outcome: 'failed', phase: failedPhase, errorCode: failure.code }, appliedAt,
            })
          }
          eventsToEmit.push({
            type: 'core.todo.review.failed',
            payload: {
              todo: failedTodo,
              error: errText,
              errorCode: failure.code,
              remedy: failure.remedy,
              matchedRuleId: failure.matchedRuleId,
            },
          })
          return { applied: true, outcome: 'failed', todo: failedTodo, appliedAt }
        })
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo review failure settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) }
        }
        throw err
      }

      stampApplied(txResult.appliedAt || appliedAt)
      if (!fromBoot) emitCollectedEvents(eventsToEmit)
      if (txResult.applied && !fromBoot) {
        await wakeManagingTopic(txResult.todo, 'review_failed', failure.remedy ? `独立审查失败：${errText}\n建议处置：${failure.remedy}` : `独立审查失败：${errText}`, { baseDrift: reviewFailDrift })
      }
      return { ...txResult, terminalKind: 'failed' }
    }

    // Stopped (or user-aborted) review
    const appliedAt = clock()
    const eventsToEmit = []
    let txResult
    try {
      txResult = db.withTransaction('todo_review_settlement', () => {
        if (rid) {
          const existing = db.getAppliedSettlement(rid)
          if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
        }
        const curStopped = db.getTodo(todoId)
        if (!isCurrentReview(curStopped)) {
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: curStopped?.topicId || '', todoId, terminalKind: 'stopped',
              result: { stage: 'review', superseded: true, currentPhase: curStopped?.phase || '' }, appliedAt,
            })
          }
          return { superseded: true, appliedAt }
        }
        const nextPhase = canTransition(curStopped.phase, 'CANCEL') ? transitionPhase(curStopped.phase, 'CANCEL') : 'review'
        const stopped = db.updateTodo(todoId, {
          phase: nextPhase,
          timeline: [...(curStopped.timeline || []), { at: appliedAt, event: '独立审查已中止，退回待验收（review）' }],
        })
        if (rid) {
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: stopped.topicId || '', todoId, terminalKind: 'stopped',
            result: { stage: 'review', outcome: 'stopped', phase: nextPhase }, appliedAt,
          })
        }
        eventsToEmit.push({ type: 'core.todo.review.stopped', payload: { todo: stopped, sessionId: sid, runId: rid } })
        return { applied: true, outcome: 'stopped', todo: stopped, appliedAt }
      })
    } catch (err) {
      if (isSqliteLockError(err)) {
        if (rid) settledRuns.delete(rid)
        log?.warn?.('[core] todo review stop settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind: 'stopped', error: String(err?.message || err) }
      }
      throw err
    }

    stampApplied(txResult.appliedAt || appliedAt)
    if (!fromBoot) emitCollectedEvents(eventsToEmit)
    return { ...txResult, terminalKind: 'stopped' }
  }

  // Execute post-APPROVED autoMergeAfterReview outside todoOutboxInFlight / settlingRuns: mergeBuild may have to queue
  // behind other cards of the repository and their full gates (#365), and gives up its place by itself when this card
  // is sent back or reviewed again meanwhile.
  async function executeApprovedAutoMerge({ todoId, project, approved, reviewSettleDrift = null }) {
    if (isStopping() || isDisposed()) return null
    const cur = db.getTodo(todoId)
    if (cur?.phase !== 'review' || cur.review?.verdict !== 'APPROVED' || cur.reviewSha !== approved.reviewSha) return null
    const mark = lastMergeMark(cur.timeline)
    try {
      const mergeRes = await mergeBuild({ todoId, autoMerged: true, queuedAt: mark?.queuedAt || mark?.at })
      if (!mergeRes.merge && !mergeRes.deferred) {
        const doneTodo = mergeRes?.todo || db.getTodo(todoId) || approved
        const doneDetail = isWorkspaceProject(project)
          ? '独立审查通过，已完成并关闭验收（文件夹 workspace 项目）'
          : '独立审查通过，已完成并关闭验收'
        await wakeManagingTopic(doneTodo, 'completed', doneDetail)
      }
      return mergeRes
    } catch (err) {
      // mergeInFlight: somebody else asked to merge this card, and that merge reports its own outcome.
      // leftQueue: the card was stopped, sent back or reviewed again while it waited.
      if (isStopping() || isDisposed() || err.mergeInFlight || err.leftQueue) return null
      const errMsg = String(err?.message || err)
      log?.warn?.('[core] autoMergeAfterReview failed', { todoId, error: errMsg })
      let afterFail = db.getTodo(todoId) || approved
      if (afterFail.phase === 'review' && lastMergeMark(afterFail.timeline)?.kind !== 'merge.stopped') {
        afterFail = db.appendTodoTimeline(todoId, `自动合入未完成：${errMsg}`, {
          kind: 'merge.stopped', ...(err.mergeCancelled ? { cancelled: true } : {}),
        })
      }
      // A full gate may have run since the review settled. Re-read the facts for both a refusal and a Git failure.
      if (pendingMergeFailure(afterFail)) {
        await syncTodoDeliveryCard(todoId, { trigger: 'auto_merge_failed' }).catch(error => {
          log?.warn?.('[core] could not sync failed merge card', { todoId, error: String(error?.message || error) })
        })
      }
      if (afterFail.phase === 'review' && !err.mergeCancelled) {
        const workspace = isWorkspaceProject(project)
        const detail = err.humanGate
          ? reviewApprovedWake({ ...err.humanGate, workspace })
          : `独立审查通过，但${workspace ? '自动收口' : '自动合入'}未能完成：${errMsg}`
        await wakeManagingTopic(afterFail, 'review_approved', detail, { baseDrift: reviewSettleDrift })
      }
      await drainTodoQueue().catch(() => {})
      return null
    }
  }

  // #623: Execute post-CHANGES_REQUESTED direct auto-rework outside todoOutboxInFlight / settlingRuns.
  // Sends the mandatory fix list back to the original builder (or queues if build slots are full),
  // notifies the managing topic asynchronously (notifyOnly: true), and falls back to waking Chief if launch fails.
  async function executeAutoRework({
    todoId,
    project,
    parked,
    reviewObj,
    nextReworkCount,
    maxAutoReworks,
    reviewSettleDrift = null,
    liveBinding = null,
  }) {
    if (isStopping() || isDisposed()) return null
    const cur = db.getTodo(todoId)
    if (
      !cur
      || cur.phase !== 'review'
      || cur.review?.verdict !== 'CHANGES_REQUESTED'
      || cur.reworkCount !== parked.reworkCount
      || Number(cur.review?.reviewedAt || 0) !== Number(reviewObj?.reviewedAt || 0)
    ) {
      return null
    }
    const curProject = db.getProject(cur.projectId) || project
    const fallbackWake = async (todoRow, reason = '') => {
      if (isStopping() || isDisposed()) return null
      const latest = db.getTodo(todoId) || todoRow
      if (!latest || latest.phase !== 'review') return null
      if (reason) db.appendTodoTimeline(todoId, `独立审查要求返工，自动直通返工未启动（${clampText(reason, 200)}），已停靠待处理并唤醒总管`)
      const pivotNotice = changesRequestedNotice(nextReworkCount)
      const detail = [
        reason ? `自动返工未启动：${clampText(reason, 160)}` : '',
        pivotNotice,
        reviewObj?.summary || '',
        formatReviewSummaryTruncationNote(reviewObj, latest),
      ].filter(Boolean).join('\n')
      await wakeManagingTopic(latest, 'review_changes_requested', detail, { baseDrift: reviewSettleDrift })
      return null
    }
    let effectiveBinding = liveBinding || null
    let check
    if (typeof checkAutoReworkGuard === 'function') {
      check = await checkAutoReworkGuard({
        todoId,
        project: curProject,
        liveBinding,
        baseDrift: reviewSettleDrift,
        allowedPhases: ['review'],
        expectedReworkCount: parked.reworkCount,
        expectedReviewedAt: Number(reviewObj?.reviewedAt || 0),
        reviewSummary: reviewObj?.summary || '',
      })
      if (isStopping() || isDisposed()) return null
      effectiveBinding = check.liveBinding ?? effectiveBinding
    } else {
      let freshSnap = null
      if (cur.worktreePath && !isWorkspaceProject(curProject)) {
        try {
          const freshBinding = await readReviewBinding(cur.worktreePath, { repoPath: curProject.repoPath })
          if (isStopping() || isDisposed()) return null
          if (
            freshBinding
            && liveBinding
            && freshBinding.headSha === liveBinding.headSha
            && Boolean(freshBinding.clean) === Boolean(liveBinding.clean)
            && typeof liveBinding.uiChangedSinceConfirm === 'boolean'
          ) {
            effectiveBinding = { ...freshBinding, uiChangedSinceConfirm: liveBinding.uiChangedSinceConfirm }
          } else if (freshBinding) {
            effectiveBinding = await attachUiChangeSinceConfirm(cur, curProject, freshBinding)
            if (isStopping() || isDisposed()) return null
          } else {
            effectiveBinding = null
          }
        } catch {
          effectiveBinding = null
        }
      }
      try {
        freshSnap = buildHostDeliverySnapshotSync(cur, { liveBinding: effectiveBinding, baseDrift: reviewSettleDrift })
      } catch {
        freshSnap = null
      }
      check = evaluateAutoReworkEligibility({
        todo: cur,
        project: curProject,
        parsed: { summary: reviewObj?.summary || '' },
        nextReworkCount,
        maxAutoReworks,
        reviewSnap: freshSnap,
        hasOpenDecisionCard: hasActiveDecisionOrPlanCard(todoId),
        hasQueuedFollowUp: Boolean(db.getTodoQueueItem?.(todoId)),
        hasRuntime: Boolean(runtime && typeof autoReworkTodo === 'function'),
        allowedPhases: ['review'],
        expectedVerdict: 'CHANGES_REQUESTED',
        expectedReworkCount: parked.reworkCount,
        expectedReviewedAt: Number(reviewObj?.reviewedAt || 0),
      })
    }
    if (!check.eligible) return fallbackWake(cur)
    const note = buildAutoReworkNote({ nextReworkCount, maxAutoReworks })
    try {
      const reworkRes = await autoReworkTodo({
        todoId: cur.id,
        note,
        expectedReworkCount: parked.reworkCount,
        expectedReviewedAt: Number(reviewObj?.reviewedAt || 0),
        liveBinding: effectiveBinding,
      })
      if (isStopping() || isDisposed()) return null
      if (reworkRes?.guardNotified) return null
      if (reworkRes?.cancelled) {
        const afterCancel = db.getTodo(todoId)
        if (
          afterCancel
          && afterCancel.phase === 'review'
          && afterCancel.review?.verdict === 'CHANGES_REQUESTED'
          && afterCancel.reworkCount === parked.reworkCount
          && Number(afterCancel.review?.reviewedAt || 0) === Number(reviewObj?.reviewedAt || 0)
          && !activeBuilds.has(todoId)
          && !activeReviews.has(todoId)
          && !db.getTodoQueueItem?.(todoId)
        ) {
          return fallbackWake(afterCancel)
        }
        return null
      }
      const latest = db.getTodo(todoId) || reworkRes?.todo || cur
      const statusLine = latest.phase === 'queued'
        ? `独立审查要求返工（第 ${nextReworkCount}/${maxAutoReworks} 次），内核已自动回传必改清单并排队等待并发槽位`
        : `独立审查要求返工（第 ${nextReworkCount}/${maxAutoReworks} 次），内核已自动回传必改清单触发原主程返工`
      const notifyDetail = [
        statusLine,
        nextReworkCount >= 2 ? changesRequestedNotice(nextReworkCount) : '',
        reviewObj?.summary || '',
        formatReviewSummaryTruncationNote(reviewObj, latest),
      ].filter(Boolean).join('\n')
      await wakeManagingTopic(latest, 'review_changes_requested', notifyDetail, {
        baseDrift: reviewSettleDrift,
        notifyOnly: true,
      })
      return reworkRes
    } catch (err) {
      if (isStopping() || isDisposed()) return null
      const errMsg = String(err?.message || err)
      log?.warn?.('[core] autoReworkOnChangesRequested failed', { todoId, nextReworkCount, error: errMsg })
      const afterFail = db.getTodo(todoId) || parked
      if (afterFail.phase === 'review') return fallbackWake(afterFail, errMsg)
      return null
    }
  }

  // A live terminal event of the current review run. Auto-merge and auto-rework run after the per-card chain is released.
  async function settleLiveReviewRun({ todoId, active, runId: effectiveRunId, sessionId, liveEvent }) {
    let reviewDeferred = false
    let reviewSkipDrain = false
    let autoMergePlan = null
    let autoReworkPlan = null
    await serializeTodoSettlement(todoId, async () => {
      if (activeReviews.get(todoId) !== active) return
      // A real completion/failure may already be queued when rework starts.
      // Settle it only if the replacement failed to take ownership.
      if (active.replacing) {
        await active.replacing
        if (isStopping() || activeReviews.get(todoId) !== active) return
      }
      if (effectiveRunId && (settledRuns.has(effectiveRunId) || db.hasAppliedSettlement(effectiveRunId))) return
      settlingRuns.add(todoId)
      activeReviews.delete(todoId)
      forgetStall(todoId)
      try {
        const res = await consumeReviewSettlement({
          todoId,
          runId: effectiveRunId,
          sessionId,
          active,
          liveEvent,
          fromBoot: false,
        })
        reviewDeferred = Boolean(res?.deferred)
        reviewSkipDrain = Boolean(res?.skipDrain)
        if (res?.autoMergePlan) autoMergePlan = res.autoMergePlan
        if (res?.autoReworkPlan) autoReworkPlan = res.autoReworkPlan
      } catch (err) {
        if (isDisposed()) return
        const msg = clampText(String(err?.message || err || '审查收尾异常'), MAX_LAST_ERROR_CHARS)
        log?.warn?.('[core] settleReviewRun threw unexpectedly', { todoId, error: msg })
        const cur = db.getTodo(todoId)
        if (cur && cur.phase === 'reviewing' && !activeReviews.has(todoId)) {
          const failedPhase = canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
          const failed = db.updateTodo(todoId, {
            phase: failedPhase,
            lastError: msg,
            timeline: [...(cur.timeline || []), { at: clock(), event: `独立审查收尾异常，已自动退回失败：${msg}` }],
          })
          emit('core.todo.review.failed', { todo: failed, error: msg })
          await wakeManagingTopic(failed, 'review_failed', `独立审查收尾异常：${msg}`).catch(() => {})
        }
      } finally {
        if (!activeBuilds.has(todoId) && !activeReviews.has(todoId)) clearLiveActivity(todoId)
        settlingRuns.delete(todoId)
      }
    })
    // #623: dispatch direct auto-rework right away; drain queue for any remaining waiting cards.
    if (autoReworkPlan && !isStopping()) {
      await executeAutoRework(autoReworkPlan)
    }
    // The finished review freed its slot: waiting cards start first, a merge may hold on for a full gate run (#331).
    if (!reviewDeferred && !reviewSkipDrain && !isStopping() && db.listTodoQueue().length > 0) await drainTodoQueue().catch(() => {})
    if (autoMergePlan && !isStopping()) {
      await executeApprovedAutoMerge(autoMergePlan)
    }
  }

  return { consumeReviewSettlement, executeApprovedAutoMerge, executeAutoRework, settleLiveReviewRun }
}
