// Build-run settlement (#304), moved out of the orchestrator unchanged. The orchestrator keeps the run tables,
// the per-card settlement chain, test-gate tracking and the build queue and passes them in by reference. Each
// outcome commits in one infinite-code.sqlite transaction keyed by run_id; the collected events are broadcast after
// the commit, and a write lock rolls back without events and leaves the outbox entry for the retry timer.
import { existsSync } from 'node:fs'
import { deliverableBaseDir } from '../shared/local-file-kinds.mjs'
import { acpStopFailure } from '../session-runtime.mjs'
import { CONTEXT_OVERFLOW_CODE, CONTEXT_OVERFLOW_REPEAT_REMEDY, autoFreshUsed } from './context-overflow.mjs'
import { MAX_DELIVERABLE_TEXT_CHARS, MAX_LAST_ERROR_CHARS, clampText } from './diff-budget.mjs'
import { QUOTA_COOLDOWN_CATEGORY, formatConfigLabel, mergeTriedConfigIds, selectNextFallbackConfig } from './failover.mjs'
import { isSqliteLockError } from './outbox-helpers.mjs'
import { captureWorkspaceDelivery, describeWorkspaceDelivery, isWorkspaceProject } from './project-setup.mjs'
import { isUserAbortedFailure, withProviderTail } from './runtime-events.mjs'
import { canTransition, transitionPhase } from './state-machine.mjs'
import { citedDocumentIds, isCodeKind, isDeployKind, isNoCodeKind, isOpsKind, judgeTextDeliverable, requiresSavedDocument } from './text-deliverable.mjs'
import { affectedGateNote } from './two-stage-gate.mjs'

// Run attributes come from the live run table and fall back to the durable outbox payload (replay, restart).
export function resolveBuildActive({ runId = '', sessionId = '', active = null, payload = {} } = {}) {
  return {
    runId,
    sessionId,
    agentId: String(active?.agentId || payload.agentId || ''),
    configId: String(active?.configId || payload.configId || ''),
    triedConfigIds: Array.isArray(active?.triedConfigIds) && active.triedConfigIds.length
      ? active.triedConfigIds
      : (Array.isArray(payload.triedConfigIds) ? payload.triedConfigIds : []),
    withPlan: Boolean(active?.withPlan ?? payload.withPlan ?? false),
    instructions: String(active?.instructions || payload.instructions || ''),
    dispatchId: String(active?.dispatchId || payload.dispatchId || ''),
  }
}

// The model and effort the run reported only fill fields the card has not recorded for this turn.
export function reportedModelStatePatch(row, reportedModel, reportedEffort) {
  if (!reportedModel && !reportedEffort) return {}
  const prevMs = row?.modelState || {}
  return {
    modelState: {
      ...prevMs,
      ...(reportedModel && !prevMs.actualModelId ? { actualModelId: reportedModel } : {}),
      ...(reportedEffort && !prevMs.currentEffort ? { currentEffort: reportedEffort } : {}),
    },
  }
}

// Wake text for an accepted text deliverable (deploy and ops reports need their own acceptance).
export function textDeliverableWake(kind) {
  return isDeployKind(kind)
    ? '部署报告已就绪，请人工验收放行'
    : (isOpsKind(kind) ? '运维报告已就绪，请验收' : '文本交付已就绪，请验收')
}

// Wake text for a completed code build: repository code waits for an independent review, or for the UI card first.
export function codeBuildWake({ hasRepoCode = false, uiConfirmAutoCard = false, todo = null } = {}) {
  if (!hasRepoCode) return '构建完成，请验收'
  const note = affectedGateNote(todo?.testGate)
  return (uiConfirmAutoCard
    ? '构建与测试门禁已完成，该项目已开启 UI 人工确认且检测到 UI 源码改动，已生成待拍板交付卡，待用户确认后再送独立审查'
    : '构建与测试门禁已完成，已停靠待处理，请核验变更并调用 run_review 派发独立审查')
    + (note ? `。${note}` : '')
}

export function createBuildSettlement({
  db, runtime, clock, emit, log, dataDir, drainOnStartup, isDisposed, isStopping,
  git, runTrackedTestGate,
  activeBuilds, activeReviews, parkedRuns, settledRuns, settlingRuns, settlingBuildMeta, pendingBuildGateCache,
  readRunSettlement, stampSettlement, scheduleOutboxRetry, emitCollectedEvents, serializeTodoSettlement,
  wakeManagingTopic, drainTodoQueue, startBuild, reviewConfirmedUi,
  executionProject, ensureWorktreeDeps, readTodoBaseDrift, mergeDiffStatWithDrift, gateOwnerFor,
  materializeRunText, materializeMarkdown, readLastAssistantReply, readLastTurnToolCalls,
  buildHostDeliverySnapshotSync, syncTodoDeliveryCardWithSnapshot, syncTodoPlanCardSync,
  attachUiChangeSinceConfirm, clearPendingUiConfirmation, reusableUiConfirmation,
  releaseCooldownOnSuccess, countQuotaFailure, quotaFailureKind, syncQuotaPause, notePausedOnCard,
  resolveEffectiveModelFailure, diagnoseRunFailure, discardStaleMidRunQueue, retryInstructions, holdBuildForRetry,
  assertAdhocAgentUnchanged, requireAdhocAgent, recordTodoJournal, forgetStall, clearLiveActivity,
}) {
  const { commitWorktreeChanges, captureWorktreeSnapshot, readReviewBinding } = git

  // Apply one build terminal outbox settlement atomically to infinite-code.sqlite with run_id idempotency.
  // Async Git / test-gate work executes before the single infinite-code.sqlite transaction so a transient lock
  // rolls back cleanly without duplicating build_chat replies or losing the committed build output.
  async function consumeBuildSettlement({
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
        try { runtime?.markOutboxApplied?.(rid, already.appliedAt) } catch {}
        settledRuns.add(rid)
        return { alreadyApplied: true, existing: already, terminalKind: already.terminalKind || terminalKind, appliedAt: already.appliedAt }
      }
    }

    const effectiveActive = resolveBuildActive({ runId: rid, sessionId: sid, active, payload })
    const isCurrentBuild = row => Boolean(
      row
      && row.phase === 'building'
      && !activeBuilds.has(todoId)
      && (!sid || row.sessionId === sid),
    )

    const stampApplied = appliedAt => stampSettlement(rid, appliedAt, 'build')

    const todo = db.getTodo(todoId)
    if (!todo) {
      if (rid) {
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: '', todoId: String(todoId || ''), terminalKind,
            result: { stage: 'build', missing: true }, appliedAt: at,
          })
          stampApplied(at)
        } catch (err) {
          if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) } }
          throw err
        }
      }
      return { missing: true, terminalKind }
    }
    if (!isCurrentBuild(todo)) {
      if (rid) {
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: todo.topicId || '', todoId: todo.id, terminalKind,
            result: { stage: 'build', superseded: true, currentPhase: todo.phase }, appliedAt: at,
          })
          stampApplied(at)
        } catch (err) {
          if (isSqliteLockError(err)) { scheduleOutboxRetry(); return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) } }
          throw err
        }
      }
      return { superseded: true, terminalKind }
    }
    const project = executionProject(todo, { create: false })
    const reportedModel = String(liveEvent?.model || payload.model || '')
    const reportedEffort = String(liveEvent?.effort || payload.effort || '')

    if (terminalKind === 'completed') {
      const reply = (authOutbox && typeof payload.reply === 'string') ? payload.reply : readLastAssistantReply(sid)
      const displayReply = materializeRunText(todo, reply)
      const toolCalls = (authOutbox && Number.isFinite(payload.toolCallsCount) && payload.toolCallsCount > 0)
        ? Number(payload.toolCallsCount)
        : readLastTurnToolCalls(sid)

      const buildModelStatePatch = row => reportedModelStatePatch(row, reportedModel, reportedEffort)

      // 1A. Plan-mode completion (`withPlan` -> `confirm`)
      if (effectiveActive.withPlan && !todo.plan?.confirmedAt) {
        const appliedAt = clock()
        const eventsToEmit = []
        let txResult
        try {
          txResult = db.withTransaction('todo_build_settlement', () => {
            if (rid) {
              const existing = db.getAppliedSettlement(rid)
              if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
            }
            const cur = db.getTodo(todoId)
            if (!isCurrentBuild(cur)) {
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: cur?.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', superseded: true, currentPhase: cur?.phase || '' }, appliedAt,
                })
              }
              return { superseded: true, appliedAt }
            }
            releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, eventsToEmit)
            if (reply) db.appendTodoChat(todoId, { role: 'assistant', text: displayReply, runId: rid })
            const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
            const confirmPhase = canTransition(cur.phase, 'PLAN_READY') ? transitionPhase(cur.phase, 'PLAN_READY') : 'confirm'
            const updated = db.updateTodo(todoId, {
              phase: confirmPhase,
              ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
              ...buildModelStatePatch(cur),
              plan: { text: reply, proposedAt: appliedAt },
              timeline: [
                ...(db.getTodo(todoId)?.timeline || []),
                { at: appliedAt, event: '方案已产出，等待确认' },
                ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
              ],
            })
            eventsToEmit.push({ type: 'core.todo.plan.ready', payload: { todo: updated } })
            try {
              syncTodoPlanCardSync(updated.id, { trigger: 'plan_ready', eventsToEmit })
            } catch (planCardErr) {
              if (isSqliteLockError(planCardErr)) throw planCardErr
              log?.warn?.('[core] syncTodoPlanCard skipped', { todoId: updated.id, error: String(planCardErr?.message || planCardErr) })
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: updated.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', outcome: 'plan_ready', phase: confirmPhase }, appliedAt,
              })
            }
            return { applied: true, outcome: 'plan_ready', todo: updated, staleMid, appliedAt }
          })
        } catch (err) {
          if (isSqliteLockError(err)) {
            if (rid) settledRuns.delete(rid)
            log?.warn?.('[core] todo build settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
            scheduleOutboxRetry()
            return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
          }
          throw err
        }
        stampApplied(txResult.appliedAt || appliedAt)
        if (!fromBoot) emitCollectedEvents(eventsToEmit)
        if (txResult.applied && !fromBoot) {
          await wakeManagingTopic(txResult.todo, 'plan_ready', txResult.staleMid ? `方案已就绪，请确认\n${txResult.staleMid.wakeNote}` : '方案已就绪，请确认')
        }
        return { ...txResult, terminalKind: 'completed' }
      }

      // 1B. Non-code deliverable cards (`question` / `content` / `research` / `deploy` / `ops`)
      if (isNoCodeKind(todo.kind)) {
        // First builds, message_todo follow-ups and boot replays all settle here, so they share one judgment (#348).
        // Documents are looked up only when the spec orders one.
        const evidence = requiresSavedDocument(todo.spec)
          ? { hasDocument: db.listDocumentsPage({ todoId, limit: 1 }).total > 0 || citedDocumentIds(reply).some(id => db.getDocument(id)) }
          : {}
        const judgment = judgeTextDeliverable({ text: reply, kind: todo.kind, toolCalls, spec: todo.spec, ...evidence })
        const appliedAt = clock()
        const eventsToEmit = []
        let txResult
        try {
          txResult = db.withTransaction('todo_build_settlement', () => {
            if (rid) {
              const existing = db.getAppliedSettlement(rid)
              if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
            }
            const cur = db.getTodo(todoId)
            if (!isCurrentBuild(cur)) {
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: cur?.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', superseded: true, currentPhase: cur?.phase || '' }, appliedAt,
                })
              }
              return { superseded: true, appliedAt }
            }
            releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, eventsToEmit)
            if (reply) db.appendTodoChat(todoId, { role: 'assistant', text: displayReply, runId: rid })
            const owner = gateOwnerFor(cur, project)
            const clampedReply = clampText(deliverableBaseDir(cur, project)
              ? displayReply
              : materializeMarkdown(reply, cur?.projectId || project?.id || '', 'todo'), MAX_DELIVERABLE_TEXT_CHARS)

            if (!judgment.ok) {
              const parkPhase = cur.phase === 'building' ? transitionPhase(cur.phase, 'BUILD_COMPLETED') : cur.phase
              const rejected = db.updateTodo(todoId, {
                phase: parkPhase,
                ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
                ...buildModelStatePatch(cur),
                deliverable: {
                  delivered: false,
                  reason: judgment.reason,
                  hint: judgment.hint,
                  text: clampedReply,
                  toolCalls,
                  checkedAt: appliedAt,
                  gateOwner: owner,
                },
                timeline: [
                  ...(cur.timeline || []),
                  {
                    at: appliedAt,
                    event: `本轮回复（${reply.length} 字，工具调用 ${toolCalls} 次）未通过交付判定（${judgment.reason}）：${judgment.hint}，已转入待处理等待总管补充指令（不可直接收口）`,
                  },
                ],
              })
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: rejected.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', outcome: 'deliverable_rejected', phase: parkPhase, reason: judgment.reason }, appliedAt,
                })
              }
              eventsToEmit.push({ type: 'core.todo.deliverable.rejected', payload: { todo: rejected, judgment } })
              return { applied: true, outcome: 'deliverable_rejected', todo: rejected, judgment, appliedAt }
            }

            const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
            const reviewPhase = cur.phase === 'building' ? transitionPhase(cur.phase, 'BUILD_COMPLETED') : cur.phase
            const ready = db.updateTodo(todoId, {
              phase: reviewPhase,
              ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
              ...buildModelStatePatch(cur),
              deliverable: {
                delivered: true,
                reason: '',
                hint: '',
                text: clampedReply,
                toolCalls,
                deliveredAt: appliedAt,
                gateOwner: owner,
              },
              timeline: [
                ...(cur.timeline || []),
                {
                  at: appliedAt,
                  event: isDeployKind(cur.kind)
                    ? `部署报告已通过证据校验（${reply.length} 字，工具调用 ${toolCalls} 次），进入待验收（${owner === 'human' ? '需人工放行' : '可验收'}）`
                    : isOpsKind(cur.kind)
                      ? `运维报告已通过证据校验（${reply.length} 字，工具调用 ${toolCalls} 次），进入待验收（review）`
                      : `文本交付已通过充分性判定（${reply.length} 字，工具调用 ${toolCalls} 次），进入待验收（review）`,
                },
                ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
              ],
            })
            eventsToEmit.push({ type: 'core.todo.build.completed', payload: { todo: ready } })
            try {
              const readySnap = buildHostDeliverySnapshotSync(ready, { liveBinding: null, baseDrift: null })
              if (readySnap.deliveryState.deployPending || readySnap.deliveryState.uiConfirmPending) {
                syncTodoDeliveryCardWithSnapshot(ready, project, readySnap, {
                  trigger: readySnap.deliveryState.deployPending ? 'deploy_review_ready' : 'visual_review_ready',
                  liveBinding: null,
                  baseDrift: null,
                  eventsToEmit,
                })
              }
            } catch (dlvErr) {
              if (isSqliteLockError(dlvErr)) throw dlvErr
              log?.warn?.('[core] non-code delivery card sync skipped', { todoId: ready.id, error: String(dlvErr?.message || dlvErr) })
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: ready.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', outcome: 'completed', phase: reviewPhase }, appliedAt,
              })
            }
            return { applied: true, outcome: 'completed', todo: ready, staleMid, appliedAt }
          })
        } catch (err) {
          if (isSqliteLockError(err)) {
            if (rid) settledRuns.delete(rid)
            log?.warn?.('[core] todo build settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
            scheduleOutboxRetry()
            return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
          }
          throw err
        }
        if (txResult.outcome === 'deliverable_rejected') parkedRuns.delete(todoId)
        stampApplied(txResult.appliedAt || appliedAt)
        if (!fromBoot) emitCollectedEvents(eventsToEmit)
        if (txResult.applied && !fromBoot) {
          if (txResult.outcome === 'deliverable_rejected') {
            await wakeManagingTopic(txResult.todo, 'deliverable_insufficient', `${judgment.hint}（已停靠待处理，需补证据后再收口）`)
          } else {
            const baseWake = textDeliverableWake(txResult.todo.kind)
            await wakeManagingTopic(txResult.todo, 'build_completed', txResult.staleMid ? `${baseWake}\n${txResult.staleMid.wakeNote}` : baseWake)
          }
        }
        return { ...txResult, terminalKind: 'completed' }
      }

      // 1C. Workspace or Git worktree code build (async commit + diff + test gate BEFORE single atomic DB tx)
      let gateArtifact = null
      const cached = rid ? pendingBuildGateCache.get(rid) : null
      if (cached && cached.todoId === todoId) {
        if (cached.kind === 'code' && todo.worktreePath && existsSync(todo.worktreePath)) {
          const curBinding = await readReviewBinding(todo.worktreePath, { repoPath: project?.repoPath }).catch(() => null)
          if (curBinding?.clean && cached.headSha && curBinding.headSha === cached.headSha) {
            gateArtifact = cached
          } else {
            pendingBuildGateCache.delete(rid)
          }
        } else if (cached.kind === 'workspace' || cached.kind === 'plain') {
          gateArtifact = cached
        }
      }

      const recordSupersededBuild = curRow => {
        if (!rid) return
        try {
          const at = clock()
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: curRow?.topicId || '', todoId, terminalKind: 'completed',
            result: { stage: 'build', superseded: true, currentPhase: curRow?.phase || '' }, appliedAt: at,
          })
          stampApplied(at)
        } catch (supErr) {
          if (isSqliteLockError(supErr)) throw supErr
        }
      }

      try {
        if (!gateArtifact) {
          if (isCodeKind(todo.kind) && isWorkspaceProject(project)) {
            const snap = captureWorkspaceDelivery({ dataDir, todoId, dir: project.repoPath })
            const { gate, cancelled } = await runTrackedTestGate({
              todoId, todoNumber: todo.number,
              command: project.testCommand,
              cwd: project.repoPath,
              project,
              sessionId: sid,
              runId: rid,
            })
            if (isDisposed()) return { skipped: true }
            const cur = db.getTodo(todoId)
            if (cancelled || !isCurrentBuild(cur)) {
              if (!cancelled) recordSupersededBuild(cur)
              return { cancelled: Boolean(cancelled), superseded: !cancelled }
            }
            gateArtifact = {
              todoId, kind: 'workspace', headSha: '',
              commitInfo: null, snap, gate, postGateDrift: null, readyLiveBinding: null,
            }
          } else if (isCodeKind(todo.kind) && todo.worktreePath && project) {
            let commitInfo = { committed: false, headSha: '' }
            try {
              commitInfo = await commitWorktreeChanges(todo.worktreePath, `feat(#${todo.number}): ${todo.title}`, {
                repoPath: project.repoPath,
              })
            } catch (err) {
              log?.warn?.('[core] auto-commit worktree failed', { todoId, error: String(err?.message || err) })
            }
            if (isDisposed()) return { skipped: true }
            const afterCommitTodo = db.getTodo(todoId)
            if (!isCurrentBuild(afterCommitTodo)) {
              recordSupersededBuild(afterCommitTodo)
              return { superseded: true }
            }
            const snap = await captureWorktreeSnapshot({
              repoPath: project.repoPath,
              worktreePath: todo.worktreePath,
              baseBranch: todo.baseBranch || project.defaultBranch || 'main',
              baseSha: todo.baseSha,
            })
            if (isDisposed()) return { skipped: true }
            const afterSnapTodo = db.getTodo(todoId)
            if (!isCurrentBuild(afterSnapTodo)) {
              recordSupersededBuild(afterSnapTodo)
              return { superseded: true }
            }
            ensureWorktreeDeps(todo, project)
            const { gate, cancelled } = await runTrackedTestGate({
              todoId, todoNumber: todo.number,
              command: project.testCommand,
              cwd: todo.worktreePath,
              bindGitHead: true,
              affected: true,
              project,
              sessionId: sid,
              runId: rid,
              baseDrift: snap.baseDrift,
            })
            if (isDisposed()) return { skipped: true }
            const cur = db.getTodo(todoId)
            if (cancelled || !isCurrentBuild(cur)) {
              if (!cancelled) recordSupersededBuild(cur)
              return { cancelled: Boolean(cancelled), superseded: !cancelled }
            }
            const postGateDrift = await readTodoBaseDrift(cur, project) || (snap.baseDrift?.available ? snap.baseDrift : null)
            if (isDisposed()) return { skipped: true }
            const afterDriftTodo = db.getTodo(todoId)
            if (!isCurrentBuild(afterDriftTodo)) {
              recordSupersededBuild(afterDriftTodo)
              return { superseded: true }
            }
            let readyLiveBinding = existsSync(cur.worktreePath)
              ? await readReviewBinding(cur.worktreePath, { repoPath: project?.repoPath }).catch(() => null)
              : null
            if (isDisposed()) return { skipped: true }
            if (readyLiveBinding) {
              readyLiveBinding = await attachUiChangeSinceConfirm(cur, project, readyLiveBinding)
              if (isDisposed()) return { skipped: true }
            }
            gateArtifact = {
              todoId,
              kind: 'code',
              headSha: String(gate?.headSha || commitInfo.headSha || readyLiveBinding?.headSha || ''),
              commitInfo,
              snap,
              gate,
              postGateDrift,
              readyLiveBinding,
            }
          } else {
            gateArtifact = {
              todoId, kind: 'plain', headSha: '',
              commitInfo: null, snap: null, gate: null, postGateDrift: null, readyLiveBinding: null,
            }
          }
          if (rid && gateArtifact) {
            pendingBuildGateCache.set(rid, gateArtifact)
            if (pendingBuildGateCache.size > 100) pendingBuildGateCache.delete(pendingBuildGateCache.keys().next().value)
          }
        }
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo build gate prep deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
        }
        throw err
      }

      const appliedAt = clock()
      const eventsToEmit = []
      let txResult
      try {
        txResult = db.withTransaction('todo_build_settlement', () => {
          if (rid) {
            const existing = db.getAppliedSettlement(rid)
            if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
          }
          const cur = db.getTodo(todoId)
          if (!isCurrentBuild(cur)) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: cur?.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', superseded: true, currentPhase: cur?.phase || '' }, appliedAt,
              })
            }
            return { superseded: true, appliedAt }
          }
          releaseCooldownOnSuccess(effectiveActive.agentId, effectiveActive.configId, eventsToEmit)
          if (reply) db.appendTodoChat(todoId, { role: 'assistant', text: displayReply, runId: rid })

          if (gateArtifact.kind === 'workspace') {
            const { snap, gate } = gateArtifact
            const evidenceLine = describeWorkspaceDelivery(snap.diffStat)
            if (gate.executed && gate.exitCode !== 0) {
              const failedPhase = canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
              const failedTodo = db.updateTodo(todoId, {
                phase: failedPhase,
                ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
                ...buildModelStatePatch(cur),
                diffs: snap.diffs,
                diffStat: snap.diffStat,
                testGate: gate,
                lastError: gate.summary,
                failedCount: Number(cur.failedCount || 0) + 1,
                timeline: [...(cur.timeline || []), { at: appliedAt, event: evidenceLine }, { at: appliedAt, event: `测试门禁失败：${gate.summary}` }],
              })
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: failedTodo.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', outcome: 'gate_failed', phase: failedPhase, exitCode: gate.exitCode }, appliedAt,
                })
              }
              eventsToEmit.push({ type: 'core.todo.gate.failed', payload: { todo: failedTodo, testGate: gate } })
              return { applied: true, outcome: 'gate_failed', todo: failedTodo, gate, baseDrift: null, appliedAt }
            }
            const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
            const reviewPhase = transitionPhase(cur.phase, 'BUILD_COMPLETED')
            const ready = db.updateTodo(todoId, {
              phase: reviewPhase,
              ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
              ...buildModelStatePatch(cur),
              diffs: snap.diffs,
              diffStat: snap.diffStat,
              testGate: gate,
              timeline: [
                ...(cur.timeline || []),
                { at: appliedAt, event: evidenceLine },
                { at: appliedAt, event: gate.executed ? `测试门禁通过：${gate.summary}` : '未配置门禁（文件夹 workspace 项目：不建分支、不跑合并门禁）' },
                { at: appliedAt, event: '构建完成，进入待验收（review）' },
                ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
              ],
            })
            eventsToEmit.push({ type: 'core.todo.build.completed', payload: { todo: ready } })
            try {
              const readySnap = buildHostDeliverySnapshotSync(ready, { liveBinding: null, baseDrift: null })
              if (readySnap.deliveryState.deployPending || readySnap.deliveryState.uiConfirmPending) {
                syncTodoDeliveryCardWithSnapshot(ready, project, readySnap, {
                  trigger: readySnap.deliveryState.deployPending ? 'build_completed_deploy_redline' : 'build_completed_ui_confirm',
                  liveBinding: null,
                  baseDrift: null,
                  eventsToEmit,
                })
              }
            } catch (dlvErr) {
              if (isSqliteLockError(dlvErr)) throw dlvErr
              log?.warn?.('[core] build_completed delivery card sync skipped', { todoId: ready.id, error: String(dlvErr?.message || dlvErr) })
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: ready.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', outcome: 'completed', phase: reviewPhase }, appliedAt,
              })
            }
            return { applied: true, outcome: 'completed', todo: ready, staleMid, hasRepoCode: false, uiConfirmAutoCard: false, baseDrift: null, appliedAt }
          }

          if (gateArtifact.kind === 'code') {
            const { commitInfo, snap, gate, postGateDrift, readyLiveBinding } = gateArtifact
            const effectiveDiffStat = mergeDiffStatWithDrift(snap.diffStat, postGateDrift)
            const deliveryDriftNote = postGateDrift?.notice && (!gate.executed || postGateDrift.notice !== snap.baseDrift?.notice)
              ? [{ at: appliedAt, event: postGateDrift.notice }]
              : []
            const zeroChangeNote = (!commitInfo.committed && snap.diffs.length === 0)
              ? [{ at: appliedAt, event: '注意：本轮构建未检测到任何代码文件改动（0 files changed）' }]
              : []
            if (gate.exitCode !== 0) {
              const failedPhase = canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
              const failedTodo = db.updateTodo(todoId, {
                phase: failedPhase,
                ...clearPendingUiConfirmation(cur),
                ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
                ...buildModelStatePatch(cur),
                diffs: snap.diffs,
                diffStat: effectiveDiffStat,
                testGate: gate,
                lastError: gate.summary,
                failedCount: Number(cur.failedCount || 0) + 1,
                timeline: [...(cur.timeline || []), ...zeroChangeNote, ...deliveryDriftNote, { at: appliedAt, event: `测试门禁失败：${gate.summary}` }],
              })
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: failedTodo.topicId || '', todoId, terminalKind: 'completed',
                  result: { stage: 'build', outcome: 'gate_failed', phase: failedPhase, exitCode: gate.exitCode, headSha: gate.headSha || '' }, appliedAt,
                })
              }
              eventsToEmit.push({
                type: 'core.todo.gate.failed',
                payload: { todo: failedTodo, testGate: gate, ...(postGateDrift ? { baseDrift: postGateDrift } : {}) },
              })
              return { applied: true, outcome: 'gate_failed', todo: failedTodo, gate, baseDrift: postGateDrift, appliedAt }
            }

            const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
            const reviewPhase = transitionPhase(cur.phase, 'BUILD_COMPLETED')
            // Consume once in the settlement transaction, before any delivery snapshot or event.
            const confirmed = reusableUiConfirmation(cur, gateArtifact)
            const ready = db.updateTodo(todoId, {
              phase: reviewPhase,
              ...clearPendingUiConfirmation(cur),
              ...(confirmed ? { uiConfirmedAt: confirmed.confirmedAt, uiConfirmedSha: confirmed.headSha } : {}),
              ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
              ...buildModelStatePatch(cur),
              diffs: snap.diffs,
              diffStat: effectiveDiffStat,
              testGate: gate,
              timeline: [
                ...(cur.timeline || []),
                ...(commitInfo.committed ? [{ at: appliedAt, event: `工作树已自动提交（${commitInfo.headSha.slice(0, 8)}）` }] : []),
                ...zeroChangeNote,
                ...deliveryDriftNote,
                { at: appliedAt, event: gate.executed ? `测试门禁通过：${gate.summary}` : '构建完成（未配置测试门禁）' },
                { at: appliedAt, event: confirmed
                  ? `复用用户在 ask_user 的一次 UI 确认（${confirmed.cardId}，${confirmed.headSha.slice(0, 8)}），待独立审查`
                  : '构建与门禁完成，进入待处理（待总管派发独立审查）' },
                ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
              ],
            })
            eventsToEmit.push({
              type: 'core.todo.build.completed',
              payload: { todo: ready, ...(postGateDrift ? { baseDrift: postGateDrift } : {}) },
            })
            if (confirmed) eventsToEmit.push({
              type: 'core.todo.ui.confirmed',
              payload: { todo: ready, headSha: confirmed.headSha, source: 'ask_user', cardId: confirmed.cardId },
            })
            let uiConfirmAutoCard = false
            try {
              const readySnap = buildHostDeliverySnapshotSync(ready, { liveBinding: readyLiveBinding, baseDrift: postGateDrift })
              if (readySnap.deliveryState.deployPending || readySnap.deliveryState.uiConfirmPending) {
                const synced = syncTodoDeliveryCardWithSnapshot(ready, project, readySnap, {
                  trigger: readySnap.deliveryState.deployPending ? 'build_completed_deploy_redline' : 'build_completed_ui_confirm',
                  liveBinding: readyLiveBinding,
                  baseDrift: postGateDrift,
                  eventsToEmit,
                })
                uiConfirmAutoCard = Boolean(synced?.card && readySnap.deliveryState.uiConfirmPending)
              }
            } catch (dlvErr) {
              if (isSqliteLockError(dlvErr)) throw dlvErr
              log?.warn?.('[core] build_completed delivery card sync skipped', { todoId: ready.id, error: String(dlvErr?.message || dlvErr) })
            }
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: ready.topicId || '', todoId, terminalKind: 'completed',
                result: { stage: 'build', outcome: 'completed', phase: reviewPhase, headSha: gateArtifact.headSha || '' }, appliedAt,
              })
            }
            return { applied: true, outcome: 'completed', todo: ready, staleMid, hasRepoCode: true, uiConfirmAutoCard, uiReused: Boolean(confirmed), baseDrift: postGateDrift, appliedAt }
          }

          // Plain build completion (code kind without repo/worktree)
          const staleMid = discardStaleMidRunQueue(todoId, effectiveActive, rid, eventsToEmit)
          const reviewPhase = transitionPhase(cur.phase, 'BUILD_COMPLETED')
          const ready = db.updateTodo(todoId, {
            phase: reviewPhase,
            ...(cur.quotaFailCount ? { quotaFailCount: 0 } : {}),
            ...buildModelStatePatch(cur),
            timeline: [
              ...(cur.timeline || []),
              { at: appliedAt, event: '构建完成，进入待验收（review）' },
              ...(staleMid ? [{ at: appliedAt, event: staleMid.timelineEvent }] : []),
            ],
          })
          eventsToEmit.push({ type: 'core.todo.build.completed', payload: { todo: ready } })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: ready.topicId || '', todoId, terminalKind: 'completed',
              result: { stage: 'build', outcome: 'completed', phase: reviewPhase }, appliedAt,
            })
          }
          return { applied: true, outcome: 'completed', todo: ready, staleMid, hasRepoCode: false, uiConfirmAutoCard: false, baseDrift: null, appliedAt }
        })
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo build settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'completed', error: String(err?.message || err) }
        }
        throw err
      }

      stampApplied(txResult.appliedAt || appliedAt)
      if (!fromBoot) emitCollectedEvents(eventsToEmit)
      if (txResult.applied && (!fromBoot || (drainOnStartup && txResult.uiReused))) {
        if (txResult.outcome === 'gate_failed') {
          await wakeManagingTopic(txResult.todo, 'gate_failed', txResult.gate.summary, txResult.baseDrift ? { baseDrift: txResult.baseDrift } : undefined)
        } else if (txResult.uiReused) {
          try {
            await reviewConfirmedUi(txResult.todo)
          } catch (err) {
            // The build is already settled. A failed review dispatch must never replay the gate.
            const current = db.getTodo(todoId)
            if (current?.phase === 'review') {
              db.appendTodoTimeline(todoId, `UI 已确认，自动送审未启动：${err.message}`)
              await wakeManagingTopic(current, 'ui_confirmed', '用户已确认 UI，自动送审未启动，请调用 run_review 发起独立审查')
            }
          }
        } else {
          const baseWake = codeBuildWake(txResult)
          await wakeManagingTopic(
            txResult.todo,
            'build_completed',
            txResult.staleMid ? `${baseWake}\n${txResult.staleMid.wakeNote}` : baseWake,
            txResult.baseDrift ? { baseDrift: txResult.baseDrift } : undefined,
          )
        }
      }
      return { ...txResult, terminalKind: 'completed' }
    }

    const userAborted = terminalKind === 'stopped'
      || Boolean(payload.userAborted)
      || (terminalKind === 'failed' && isUserAbortedFailure(liveEvent || payload.failure || {}, liveEvent?.error || payload.error || authRun?.error || ''))

    if (terminalKind === 'failed' && !userAborted) {
      const errText = withProviderTail(String(liveEvent?.error || payload.error || authRun?.error || '构建会话异常结束'), liveEvent?.turn_tail)
      const builder = effectiveActive.agentId ? db.getAgent(effectiveActive.agentId) : null
      const stopReason = String(liveEvent?.stop_reason || payload.stopReason || payload.failure?.stopReason || '')
      const abnormalStop = acpStopFailure(stopReason)
      let failure = abnormalStop || payload.diagnosedFailure || null
      if (!failure) {
        const diagInput = liveEvent || (payload.failure ? { error_code: payload.failure.code, remedy: payload.failure.remedy, matched_rule_id: payload.failure.matchedRuleId, stop_reason: stopReason } : {})
        failure = (await diagnoseRunFailure(diagInput, errText, builder, { todoId })).failure
        if (rid) runtime?.updateRunSettlementMeta?.(rid, { diagnosing: false, diagnosedFailure: failure })
      }
      if (isDisposed() || isStopping()) return { skipped: true }
      const curAfterDiag = db.getTodo(todoId)
      if (!isCurrentBuild(curAfterDiag)) {
        if (rid) {
          const at = clock()
          try {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: curAfterDiag?.topicId || '', todoId, terminalKind: 'failed',
              result: { stage: 'build', superseded: true, currentPhase: curAfterDiag?.phase || '' }, appliedAt: at,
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
      const wouldReachQuotaLimit = Boolean(quotaKind && (Number(curAfterDiag.quotaFailCount || 0) + 1 >= quotaLimit))

      // Automatic failover to next fallback config (live only; atomic prep transaction so lock rolls back cleanly).
      if (!fromBoot && !abnormalStop && cls.switchable && builder?.autoFallback && !wouldReachQuotaLimit) {
        const tried = mergeTriedConfigIds(effectiveActive.triedConfigIds, effectiveActive.configId)
        let fallback = null
        let failoverAt = 0
        const prepEvents = []
        try {
          db.withTransaction('build_failover_prep', () => {
            if (rid && db.getAppliedSettlement(rid)) return
            const cur = db.getTodo(todoId)
            if (!isCurrentBuild(cur)) return
            const cooldownsBefore = db.listCooldownsForAgent(builder.id)
            const candidate = selectNextFallbackConfig({
              agent: builder,
              failedConfigId: effectiveActive.configId,
              cooldowns: cooldownsBefore,
              excludeConfigIds: tried,
            })
            if (!candidate) return
            failoverAt = clock()
            countQuotaFailure(todoId, quotaKind, errText, prepEvents)
            db.recordConfigCooldown({
              agentId: builder.id,
              configId: effectiveActive.configId,
              category: quotaKind === 'quota' ? QUOTA_COOLDOWN_CATEGORY : cls.category,
              reason: errText,
            })
            db.appendTodoTimeline(todoId, `构建故障（${cls.label}），自动切换至 ${formatConfigLabel(candidate.config, candidate.index)} 重跑`)
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: cur.topicId || '', todoId, terminalKind: 'failed',
                result: { stage: 'build', failover: true, fallbackConfigId: candidate.config.id }, appliedAt: failoverAt,
              })
            }
            fallback = candidate
          })
        } catch (err) {
          if (isSqliteLockError(err)) {
            if (rid) settledRuns.delete(rid)
            log?.warn?.('[core] build failover prep deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
            scheduleOutboxRetry()
            return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) }
          }
          throw err
        }
        if (fallback) {
          stampApplied(failoverAt || clock())
          emitCollectedEvents(prepEvents)
          await startBuild({
            todoId,
            agentId: builder.id,
            configId: fallback.config.id,
            explicitConfig: true,
            triedConfigIds: tried,
            withPlan: effectiveActive.withPlan,
            retryOf: effectiveActive,
            fresh: true,
            auto: true,
          })
          return { applied: true, failover: true, terminalKind: 'failed' }
        }
      }

      // #415 The fresh session overflowed as well: later reruns stay in it, so say what has to change instead.
      if (failure.code === CONTEXT_OVERFLOW_CODE && autoFreshUsed(db.listAppliedSettlements({ todoId }), curAfterDiag.sessionId)) {
        failure = { ...failure, remedy: CONTEXT_OVERFLOW_REPEAT_REMEDY }
      }

      const failDrift = await readTodoBaseDrift(curAfterDiag, project)
      const appliedAt = clock()
      const eventsToEmit = []
      let txResult
      try {
        txResult = db.withTransaction('todo_build_settlement', () => {
          if (rid) {
            const existing = db.getAppliedSettlement(rid)
            if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
          }
          const cur = db.getTodo(todoId)
          if (!isCurrentBuild(cur)) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: sid, topicId: cur?.topicId || '', todoId, terminalKind: 'failed',
                result: { stage: 'build', superseded: true, currentPhase: cur?.phase || '' }, appliedAt,
              })
            }
            return { superseded: true, appliedAt }
          }
          const quotaGuard = countQuotaFailure(todoId, quotaKind, errText, eventsToEmit)
          if (quotaKind === 'quota' && builder && effectiveActive.configId) {
            db.recordConfigCooldown({ agentId: builder.id, configId: effectiveActive.configId, category: QUOTA_COOLDOWN_CATEGORY, reason: errText })
          }
          const storedError = clampText(errText, MAX_LAST_ERROR_CHARS)
          if (!abnormalStop && quotaKind === 'quota' && builder && !quotaGuard.reached) {
            const pause = syncQuotaPause(builder, appliedAt, eventsToEmit)
            if (pause) {
              const curQ = db.getTodo(todoId)
              if (project?.systemKey === 'adhoc') assertAdhocAgentUnchanged(curQ, requireAdhocAgent(builder.id).id)
              db.updateTodo(todoId, {
                phase: 'queued',
                lastError: storedError,
                failedCount: Number(curQ.failedCount || 0) + 1,
                timeline: [
                  ...(curQ.timeline || []),
                  {
                    at: appliedAt,
                    event: `构建失败：${errText}${failure.remedy ? `（建议处置：${failure.remedy}）` : ''}`,
                    kind: 'run.failed',
                    error: storedError,
                    errorCode: failure.code,
                    remedy: failure.remedy,
                    matchedRuleId: failure.matchedRuleId,
                  },
                ],
              })
              const instructions = retryInstructions(effectiveActive, db.getTodoQueueItem(todoId))
              db.enqueueTodoBuild({ todoId, projectId: curQ.projectId, withPlan: effectiveActive.withPlan, fresh: false })
              if (instructions) db.appendTodoQueueStartNote(todoId, instructions)
              notePausedOnCard(todoId, pause, builder)
              const queuedTodo = db.getTodo(todoId)
              if (rid) {
                db.recordAppliedSettlement({
                  runId: rid, sessionId: sid, topicId: queuedTodo?.topicId || '', todoId, terminalKind: 'failed',
                  result: { stage: 'build', outcome: 'quota_requeued', phase: 'queued', errorCode: failure.code }, appliedAt,
                })
              }
              eventsToEmit.push({ type: 'core.todo.queued', payload: { todo: queuedTodo, quotaPaused: true } })
              return { applied: true, outcome: 'quota_requeued', todo: queuedTodo, appliedAt }
            }
          }

          const freshCur = db.getTodo(todoId)
          const failedPhase = canTransition(freshCur.phase, 'BUILD_FAILED') ? transitionPhase(freshCur.phase, 'BUILD_FAILED') : 'failed'
          const timelineEntry = {
            at: appliedAt,
            event: `构建失败：${errText}${failure.remedy ? `（建议处置：${failure.remedy}）` : ''}`,
            kind: 'run.failed',
            error: storedError,
            errorCode: failure.code,
            remedy: failure.remedy,
            matchedRuleId: failure.matchedRuleId,
          }
          if (abnormalStop) {
            holdBuildForRetry(freshCur, effectiveActive)
            timelineEntry.event += '。已保留原任务要求，等待明确重试'
          }
          const failed = db.updateTodo(todoId, {
            phase: failedPhase,
            lastError: storedError,
            failedCount: Number(freshCur.failedCount || 0) + 1,
            timeline: [...(freshCur.timeline || []), timelineEntry],
          })
          recordTodoJournal(failed, {
            eventKind: 'failed',
            finalStatus: 'failed',
            summary: errText,
            actor: effectiveActive.agentId || 'builder',
            idempotencyKey: `${failed.id}:build_failed:${rid || failed.updatedAt}`,
          })
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: failed.topicId || '', todoId, terminalKind: 'failed',
              result: { stage: 'build', outcome: 'failed', phase: failedPhase, errorCode: failure.code }, appliedAt,
            })
          }
          eventsToEmit.push({
            type: 'core.todo.build.failed',
            payload: {
              todo: failed,
              error: errText,
              errorCode: failure.code,
              remedy: failure.remedy,
              matchedRuleId: failure.matchedRuleId,
            },
          })
          return { applied: true, outcome: 'failed', todo: failed, appliedAt }
        })
      } catch (err) {
        if (isSqliteLockError(err)) {
          if (rid) settledRuns.delete(rid)
          log?.warn?.('[core] todo build failure settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
          scheduleOutboxRetry()
          return { deferred: true, locked: true, terminalKind: 'failed', error: String(err?.message || err) }
        }
        throw err
      }

      stampApplied(txResult.appliedAt || appliedAt)
      if (!fromBoot) emitCollectedEvents(eventsToEmit)
      if (txResult.applied && txResult.outcome === 'failed' && !fromBoot) {
        await wakeManagingTopic(txResult.todo, 'build_failed', failure.remedy ? `${errText}\n建议处置：${failure.remedy}` : errText, { baseDrift: failDrift })
      }
      return { ...txResult, terminalKind: 'failed' }
    }

    // Stopped (including user-aborted run.failed arriving outside cancelBuild)
    const appliedAt = clock()
    const eventsToEmit = []
    let txResult
    try {
      txResult = db.withTransaction('todo_build_settlement', () => {
        if (rid) {
          const existing = db.getAppliedSettlement(rid)
          if (existing) return { alreadyApplied: true, existing, appliedAt: existing.appliedAt }
        }
        const curStopped = db.getTodo(todoId)
        if (!curStopped || curStopped.phase !== 'building' || (sid && curStopped.sessionId !== sid)) {
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: sid, topicId: curStopped?.topicId || '', todoId, terminalKind: 'stopped',
              result: { stage: 'build', superseded: true, currentPhase: curStopped?.phase || '' }, appliedAt,
            })
          }
          return { superseded: true, appliedAt }
        }
        const nextPhase = canTransition(curStopped.phase, 'CANCEL') ? transitionPhase(curStopped.phase, 'CANCEL') : 'todo'
        const stopped = db.updateTodo(todoId, {
          phase: nextPhase,
          timeline: [...(curStopped.timeline || []), { at: appliedAt, event: '构建运行已中止，退回待开始' }],
        })
        if (rid) {
          db.recordAppliedSettlement({
            runId: rid, sessionId: sid, topicId: stopped.topicId || '', todoId, terminalKind: 'stopped',
            result: { stage: 'build', outcome: 'stopped', phase: nextPhase }, appliedAt,
          })
        }
        eventsToEmit.push({ type: 'core.todo.build.stopped', payload: { todo: stopped, sessionId: sid, runId: rid } })
        return { applied: true, outcome: 'stopped', todo: stopped, appliedAt }
      })
    } catch (err) {
      if (isSqliteLockError(err)) {
        if (rid) settledRuns.delete(rid)
        log?.warn?.('[core] todo build stop settlement deferred (database locked)', { todoId, runId: rid, error: String(err?.message || err) })
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind: 'stopped', error: String(err?.message || err) }
      }
      throw err
    }

    stampApplied(txResult.appliedAt || appliedAt)
    if (!fromBoot) emitCollectedEvents(eventsToEmit)
    return { ...txResult, terminalKind: 'stopped' }
  }

  // A live terminal event of the current build run. The card moves from activeBuilds to settlingRuns before any
  // await, so the watchdog never mistakes the commit, snapshot and test gate for an orphaned run.
  async function settleLiveBuildRun({ todoId, active, runId: effectiveRunId, sessionId, liveEvent }) {
    let buildDeferred = false
    await serializeTodoSettlement(todoId, async () => {
      if (activeBuilds.get(todoId) !== active) return
      if (effectiveRunId && (settledRuns.has(effectiveRunId) || db.hasAppliedSettlement(effectiveRunId))) return
      settlingRuns.add(todoId)
      settlingBuildMeta.set(todoId, { runId: effectiveRunId, dispatchId: active.dispatchId || '', sessionId: active.sessionId || sessionId || '' })
      activeBuilds.delete(todoId)
      forgetStall(todoId)
      try {
        const res = await consumeBuildSettlement({
          todoId,
          runId: effectiveRunId,
          sessionId,
          active,
          liveEvent,
          fromBoot: false,
        })
        buildDeferred = Boolean(res?.deferred)
      } catch (err) {
        if (isDisposed()) return
        const msg = clampText(String(err?.message || err || '构建收尾异常'), MAX_LAST_ERROR_CHARS)
        log?.warn?.('[core] settleBuildRun threw unexpectedly', { todoId, error: msg })
        const cur = db.getTodo(todoId)
        if (cur && cur.phase === 'building' && !activeBuilds.has(todoId)) {
          const failedPhase = canTransition(cur.phase, 'BUILD_FAILED') ? transitionPhase(cur.phase, 'BUILD_FAILED') : 'failed'
          const failed = db.updateTodo(todoId, {
            phase: failedPhase,
            lastError: msg,
            failedCount: Number(cur.failedCount || 0) + 1,
            timeline: [...(cur.timeline || []), { at: clock(), event: `构建收尾异常，已自动退回失败（工作树已保留）：${msg}` }],
          })
          emit('core.todo.build.failed', { todo: failed, error: msg, errorCode: err?.code })
          await wakeManagingTopic(failed, 'build_failed', `构建收尾异常：${msg}`).catch(() => {})
        }
      } finally {
        if (!activeBuilds.has(todoId) && !activeReviews.has(todoId)) clearLiveActivity(todoId)
        settlingBuildMeta.delete(todoId)
        settlingRuns.delete(todoId)
      }
    })
    if (!buildDeferred && !isStopping() && db.listTodoQueue().length > 0) await drainTodoQueue().catch(() => {})
  }

  return { consumeBuildSettlement, settleLiveBuildRun }
}
