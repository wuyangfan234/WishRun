// Restart and orphan recovery (#305), moved out of the orchestrator unchanged. Startup reconciliation runs once per
// orchestrator instance: task-card outbox replay, interrupted runs, topic outbox replay, interrupted topics and the
// autonomy boot pass, each in its own guard, then the deferred async replay and queue drain. The stall watchdog's
// orphan scan shares isTrackedRun / interruptOrphanedRun. The orchestrator keeps the run tables, the settlement
// chains and the shutdown flags and passes them in by reference; isStopping() / isDisposed() read the current flags.
// setImmediate is injected as well: the deferred replay and drain wait one macrotask through it, never the global.
import { UNCONFIRMED_STOP_HINT, unconfirmedStopText } from '../session-runtime.mjs'
import { classifyHarnessFailure } from '../shared/failure-classifier.mjs'
import { cardInputFromStoredQuestion } from './cards.mjs'
import { MAX_LAST_ERROR_CHARS, clampText } from './diff-budget.mjs'
import { MERGE_PLACE_RE } from './merge-queue.mjs'
import { topicOwnsSession } from './outbox-helpers.mjs'
import { TODO_PHASES, canTransition, isTerminalPhase, transitionPhase } from './state-machine.mjs'
import { recoverTopicQueueHandoffs } from './topic-queue.mjs'
import { lastMergeMark, pendingMergeFailure } from './two-stage-gate.mjs'

export function createStartupRecovery({
  db, runtime, clock, setImmediate, emit, log, startupRecovery, drainOnStartup, isStopping, isDisposed, testAdmission,
  INTERRUPTIBLE_PHASES, RESTART_INTERRUPTION,
  activeTopicRuns, activeBuilds, activeReviews, activeGates, reservingBuilds, reservingReviews, cancellingTodos,
  inFlightMerges, stallWatch, settlingRuns, todoOutboxInFlight, parkedRuns,
  hasPendingTodoOutbox, acknowledgeAppliedOutbox, resolveTodoOutboxOwner, resolveTopicOutboxOwner, recordOutboxConflict,
  recordSupersededOutbox, pendingOutboxStop, retryAfterStop, serializeTodoSettlement,
  flushPendingTodoOutbox, flushPendingTopicOutbox, consumeTopicSettlementSync, consumeMergeSettlementSync,
  consumeBuildSettlement, consumeReviewSettlement, executeApprovedAutoMerge, mergeDetached, sweepMergeWorktrees, wakeManagingTopic, syncWorkJournal,
  nextDispatchId, reviewDispatchId, holdBuildForRetry, holdInvalidAssignment, requireAdhocAgent, forgetStall,
  drainTodoQueue, topicStopPending, settleTopicModelSelection,
  getAutonomy, scheduleRestartResume, reconcileAutonomyAtBoot,
  createQuestionCardSync, syncTodoPlanCardSync, syncTodoDeliveryCardWithSnapshot, buildHostDeliverySnapshotSync,
}) {
  function isTrackedRun(todoId) {
    return activeBuilds.has(todoId) || activeReviews.has(todoId) || activeGates.has(todoId)
      || reservingBuilds.has(todoId) || (reservingReviews.get(todoId) || 0) > 0
      || inFlightMerges.has(todoId) || stallWatch.has(String(todoId))
      || settlingRuns.has(todoId) || todoOutboxInFlight.has(todoId) || hasPendingTodoOutbox(todoId)
  }

  // A parked card is a deliberate wait, not a lost run. Both the in-memory marker (set by the rejection, cleared by
  // any later run dispatch) and the DB state must agree, so a stale marker or a stale `deliverable` alone never hides
  // a card. Restart drops the marker on purpose: startup reconciliation owns those cards.
  function isParkedForDeliverable(todo) {
    return parkedRuns.has(todo.id) && todo.phase === 'building' && todo.deliverable?.delivered === false
  }

  // #331 A merge interrupted inside its full gate never reached Git: the card returns to the merge gate with its
  // review intact instead of failing. resumeOwedMerges puts it back in the queue once the boot has settled.
  function releaseInterruptedMergeGate(cur, mark, reason) {
    inFlightMerges.delete(cur.id)
    const toPhase = transitionPhase(cur.phase, 'CANCEL')
    const updated = db.updateTodo(cur.id, {
      phase: toPhase,
      timeline: [...(cur.timeline || []), {
        ...mark, at: clock(), kind: 'merge.interrupted',
        event: `${reason}：合入前的全量测试门禁未跑完，主分支未改动，已退回待处理`,
      }],
    })
    emit('core.todo.interrupted', { todo: updated, previousPhase: cur.phase })
    return { todoId: cur.id, number: cur.number, fromPhase: cur.phase, toPhase, worktreePath: cur.worktreePath || '' }
  }

  // #365 Merges the previous process still owed: every card that waited in a merge queue or was inside its full gate.
  // They line up again by the time each drew its place. mergeBuild judges every precondition again, so this only picks
  // the cards. What goes back to the Chief instead: a merge without a valid review (the user has to confirm it again),
  // and a gate that keeps dying with the kernel (restartResumeMax tries).
  async function resumeOwedMerges() {
    await sweepMergeWorktrees()
    if (isStopping()) return
    const owed = []
    for (const { id } of db.listTodoRunStates({ phases: ['review', 'failed'] })) {
      const todo = db.getTodo(id)
      if (!todo) continue
      if (MERGE_PLACE_RE.test(todo.progress || '') || todo.progress?.startsWith('测试排队第 ')) db.setTodoProgress(id, { progress: '' })
      const mark = lastMergeMark(todo.timeline)
      if (todo.phase !== 'review' || (mark?.kind !== 'merge.queued' && mark?.kind !== 'merge.interrupted')) continue
      owed.push({ todo, mark, queuedAt: Number(mark.queuedAt || mark.at || 0) })
    }
    owed.sort((a, b) => a.queuedAt - b.queuedAt)
    const merges = []
    for (const { todo, mark, queuedAt } of owed) {
      const manual = mark.auto === false // a queue mark older than #365 does not say; it was an auto-merge
      const reviewed = todo.review?.verdict === 'APPROVED' && !todo.review.stale && String(mark.headSha || '') === String(todo.reviewSha || '')
      const confirmAgain = manual && (mark.unreviewed || !mark.caller)
      if (!reviewed && !confirmAgain) continue
      const project = db.getProject(todo.projectId)
      const interrupted = todo.timeline.filter(e => e.kind === 'merge.interrupted' && e.headSha === mark.headSha).length
      const giveUp = confirmAgain
        ? '合入被内核重启打断，主分支未改动，请重新合入'
        : !manual && !project?.autoMergeAfterReview
          ? '内核重启前排队的自动合入未执行，项目现已关闭自动合入，请确认后手动合入'
          : interrupted > getAutonomy().restartResumeMax
            ? `合入前的全量测试门禁已 ${interrupted} 次被内核重启打断，不再自动重试`
            : ''
      if (giveUp) {
        const stopped = db.appendTodoTimeline(todo.id, giveUp, { kind: 'merge.stopped' })
        try {
          const snapshot = buildHostDeliverySnapshotSync(stopped, { liveBinding: null, baseDrift: null })
          syncTodoDeliveryCardWithSnapshot(stopped, project, snapshot, { trigger: 'auto_merge_failed' })
        } catch (err) {
          log?.warn?.('[core] startup recovery: card for an unfinished merge skipped', { todoId: todo.id, error: String(err?.message || err) })
        }
        await wakeManagingTopic(stopped, 'review_approved', giveUp)
        continue
      }
      const { caller, commitMessage, acceptanceResults } = mark
      merges.push((manual
        ? mergeDetached({ todoId: todo.id, caller, commitMessage, acceptanceResults, queuedAt })
        : executeApprovedAutoMerge({ todoId: todo.id, project, approved: todo })
      ).catch(err => {
        log?.warn?.('[core] startup recovery: owed merge failed', { todoId: todo.id, error: String(err?.message || err) })
      }))
    }
    await Promise.all(merges)
  }

  // Move one interrupted card to `failed` (retryable via 继续重跑 / 全新重跑 / retry_merge) with an explicit error
  // code bound to lastError, and drop any residual run state. Worktree and branch are kept, never deleted.
  function interruptOrphanedRun(todo, { code, reason }) {
    const cur = db.getTodo(todo.id)
    if (!cur || !INTERRUPTIBLE_PHASES.includes(cur.phase)) return null
    // #130: a run with an unconfirmed stop is not orphaned: it keeps its card, worktree and slot until confirmation
    // (boot restores its owner first; the watchdog's orphan scan and any later caller land here).
    if ([cur.sessionId, cur.reviewSessionId].some(sid => sid && runtime?.pendingCancellation?.(sid))) return null
    const mergeMark = cur.phase === 'merging' ? lastMergeMark(cur.timeline) : null
    if (mergeMark?.kind === 'merge.gate') return releaseInterruptedMergeGate(cur, mergeMark, reason)
    const fromPhase = cur.phase
    const failEvent = fromPhase === 'merging' ? 'MERGE_FAILED' : 'BUILD_FAILED'
    const toPhase = canTransition(fromPhase, failEvent) ? transitionPhase(fromPhase, failEvent) : 'failed'
    const stage = fromPhase === 'reviewing' ? '独立审查' : (fromPhase === 'merging' ? '合入主分支' : '构建')
    // A building card whose deliverable had been rejected was waiting for message_todo, not mid-build: say so and
    // keep the original judgment reason instead of overwriting it.
    const rejectedDeliverable = fromPhase === 'building' && cur.deliverable?.delivered === false
    const rejectedNote = rejectedDeliverable
      ? `此前交付未通过：${cur.deliverable.reason || 'undelivered'}${cur.deliverable.hint ? `（${cur.deliverable.hint}）` : ''}`
      : ''
    const message = rejectedDeliverable ? `${reason}（${rejectedNote}）` : `${reason}（中断于${stage}阶段）`
    const failure = classifyHarnessFailure({ code, message })
    const storedError = clampText(message, MAX_LAST_ERROR_CHARS)
    const buildIntent = fromPhase === 'building' ? db.getBuildIntent(cur.id) : null
    if (fromPhase === 'building') holdBuildForRetry(cur, buildIntent)
    if (fromPhase === 'reviewing') {
      // An older nudge could change the dispatch ID. Never let pending instructions
      // bypass the interrupted review, even when its two recorded IDs disagree.
      const queued = db.getTodoQueueItem(cur.id)
      if (queued?.resume?.keepPhase) holdBuildForRetry(cur, { dispatchId: reviewDispatchId(cur) })
    }
    let interruptedAutoReview = false
    if (fromPhase === 'reviewing') {
      const tl = cur.timeline || []
      for (let i = tl.length - 1; i >= 0; i -= 1) {
        if (tl[i]?.kind === 'review.start') {
          interruptedAutoReview = Boolean(tl[i].autoReview)
          break
        }
      }
    }
    const interruptedAutoRework = fromPhase === 'building' && Boolean(buildIntent?.autoRework)
    const interruptedAutoReworkMeta = interruptedAutoRework ? (buildIntent?.autoReworkMeta || null) : null
    activeBuilds.delete(cur.id)
    activeReviews.delete(cur.id)
    inFlightMerges.delete(cur.id)
    settlingRuns.delete(cur.id)
    parkedRuns.delete(cur.id)
    forgetStall(cur.id)
    const at = clock()
    const timeline = [...(cur.timeline || []), {
      at,
      event: `${reason}：${rejectedDeliverable ? `交付未通过（${cur.deliverable.reason || 'undelivered'}），${code === RESTART_INTERRUPTION.code ? '内核重启后' : ''}退回失败` : `${stage}未完成，卡片已退回失败`}${failure.remedy ? `（建议处置：${failure.remedy}）` : ''}`,
      kind: 'run.failed',
      error: storedError,
      errorCode: failure.code,
      remedy: failure.remedy,
      matchedRuleId: failure.matchedRuleId,
      interruptedPhase: fromPhase,
      ...(interruptedAutoReview ? { autoReview: true } : {}),
      ...(interruptedAutoRework ? { autoRework: true, ...(interruptedAutoReworkMeta ? { autoReworkMeta: interruptedAutoReworkMeta } : {}) } : {}),
    }]
    if (cur.worktreePath || cur.branchName) {
      timeline.push({ at, event: `工作树与分支已保留，未删除：${[cur.worktreePath, cur.branchName].filter(Boolean).join(' / ')}` })
    }
    if (fromPhase === 'merging') {
      timeline.push({ at, event: '合入在途被中断：主仓可能残留未完成的合并或已产生合并提交，重试合入前请先核对 base 分支' })
    }
    const updated = db.updateTodo(cur.id, { phase: toPhase, lastError: storedError, timeline })
    emit('core.todo.interrupted', { todo: updated, previousPhase: fromPhase, errorCode: failure.code })
    return { todoId: cur.id, number: cur.number, fromPhase, toPhase, worktreePath: cur.worktreePath || '' }
  }

  function todoHasChatForRun(todo, runId) {
    const rid = String(runId || '').trim()
    if (!todo || !rid) return false
    return Array.isArray(todo.buildChat) && todo.buildChat.some(m => m && m.runId === rid)
  }

  // #256 (OPT-5 Slice 2): Synchronous boot inspection & replay for pending task-card outbox rows (build / review / merge).
  // Runs BEFORE reconcileInterruptedRunsAtBoot so committed merge terminals settle immediately and committed build/review
  // terminals (plus legacy pre-outbox completed runs) are held out of KERNEL_RESTART_INTERRUPTED and replayed in boot async phase.
  function replayPendingTodoOutboxAtBootSync(errors) {
    const replayed = []
    const conflicts = []
    const heldTodoIds = new Set()
    const heldRunIds = new Set()
    const asyncQueue = []
    if (!runtime || typeof runtime.listPendingOutbox !== 'function') {
      return { replayed, conflicts, heldTodoIds, heldRunIds, asyncQueue }
    }
    try { runtime.flushPendingCommits?.() } catch {}
    const pending = runtime.listPendingOutbox()
    for (const entry of pending) {
      if (!entry.todoId || entry.topicId) continue
      try {
        if (acknowledgeAppliedOutbox(entry)) continue
        const ownership = resolveTodoOutboxOwner(entry)
        if (ownership.conflict) {
          const conflictInfo = recordOutboxConflict(entry, ownership)
          conflicts.push(conflictInfo)
          heldRunIds.add(entry.runId)
          heldTodoIds.add(entry.todoId)
          for (const cid of conflictInfo.candidateTodoIds) heldTodoIds.add(cid)
          continue
        }
        if (ownership.missing) {
          try { runtime.markOutboxApplied?.(entry.runId, clock()) } catch {}
          continue
        }
        if (ownership.superseded) {
          const at = clock()
          recordSupersededOutbox(entry, ownership, at)
          continue
        }
        const owner = ownership.owner
        // #130 fail-closed: keep failed/stopped build/review outbox pending while an unconfirmed stop is held on this session.
        const pendingCancel = pendingOutboxStop(entry, ownership)
        if (pendingCancel) {
          heldTodoIds.add(owner.id)
          heldRunIds.add(entry.runId)
          retryAfterStop(entry, pendingCancel, () => flushPendingTodoOutbox({ todoId: owner.id }),
            '[core] deferred boot todo outbox after stop confirm failed')
          continue
        }
        if (ownership.stage === 'merge') {
          const res = consumeMergeSettlementSync({
            todoId: owner.id,
            runId: entry.runId,
            outbox: entry,
            fromBoot: true,
          })
          if (res?.applied) {
            replayed.push({
              runId: entry.runId,
              todoId: owner.id,
              stage: 'merge',
              terminalKind: res.terminalKind || entry.terminalKind,
              phase: res.todo?.phase || '',
            })
          } else if (res?.deferred) {
            heldTodoIds.add(owner.id)
            heldRunIds.add(entry.runId)
            errors.push({ todoId: owner.id, runId: entry.runId, error: res.error || 'todo merge outbox replay deferred' })
          }
          continue
        }
        // Build / review outbox: hold card out of KERNEL_RESTART_INTERRUPTED synchronously and replay in boot async phase.
        heldTodoIds.add(owner.id)
        heldRunIds.add(entry.runId)
        asyncQueue.push({
          entry,
          runId: entry.runId,
          ownerId: owner.id,
          sessionId: ownership.sessionId,
          stage: ownership.stage,
          legacy: false,
        })
      } catch (err) {
        errors.push({ todoId: entry.todoId, runId: entry.runId, error: String(err?.message || err) })
      }
    }

    // Legacy pre-outbox migration fallback: recover already-completed build/review runs from kernel.sqlite runs table
    // when no settlement_outbox row exists yet (pre-#256 DB), without misclassifying them as KERNEL_RESTART_INTERRUPTED.
    if (typeof runtime.getLatestRunForSession === 'function') {
      for (const t of db.listTodoRunStates({ phases: ['building', 'reviewing'] })) {
        if (heldTodoIds.has(t.id)) continue
        const stage = t.phase === 'reviewing' ? 'review' : 'build'
        const sid = stage === 'review' ? t.reviewSessionId : t.sessionId
        if (!sid || runtime?.pendingCancellation?.(sid)) continue
        try {
          const latestRun = runtime.getLatestRunForSession(sid)
          if (!latestRun || latestRun.status !== 'completed') continue
          if (latestRun.todoId && latestRun.todoId !== t.id) continue
          if (db.hasAppliedSettlement(latestRun.id)) continue
          const fullTodo = db.getTodo(t.id)
          if (!fullTodo || fullTodo.phase !== t.phase) continue
          if (stage === 'build' && fullTodo.deliverable?.delivered === false) continue
          if (todoHasChatForRun(fullTodo, latestRun.id)) continue
          if (Number(latestRun.endedAt || 0) < Number(fullTodo.updatedAt || 0) - 1000) continue
          heldTodoIds.add(t.id)
          heldRunIds.add(latestRun.id)
          asyncQueue.push({
            entry: null,
            runId: latestRun.id,
            ownerId: t.id,
            sessionId: sid,
            stage,
            legacy: true,
          })
        } catch (err) {
          errors.push({ todoId: t.id, error: String(err?.message || err) })
        }
      }
    }

    return { replayed, conflicts, heldTodoIds, heldRunIds, asyncQueue }
  }

  async function replayPendingTodoOutboxAtBootAsync(todoOutboxBoot, report) {
    if (!todoOutboxBoot?.asyncQueue?.length || isStopping() || isDisposed()) return
    for (const item of todoOutboxBoot.asyncQueue) {
      if (isStopping() || isDisposed()) break
      try {
        const res = await serializeTodoSettlement(item.ownerId, async () => {
          if (isStopping() || isDisposed()) return { skipped: true }
          todoOutboxInFlight.add(item.ownerId)
          try {
            if (item.stage === 'review') {
              // An approval leaves its merge.queued mark; resumeOwedMerges picks it up with the others.
              return await consumeReviewSettlement({
                todoId: item.ownerId,
                runId: item.runId,
                sessionId: item.sessionId,
                outbox: item.entry,
                liveEvent: item.legacy ? { __terminalKind: 'completed' } : null,
                fromBoot: true,
              })
            }
            return await consumeBuildSettlement({
              todoId: item.ownerId,
              runId: item.runId,
              sessionId: item.sessionId,
              outbox: item.entry,
              liveEvent: item.legacy ? { __terminalKind: 'completed' } : null,
              fromBoot: true,
            })
          } finally {
            todoOutboxInFlight.delete(item.ownerId)
          }
        })
        if (res?.applied) {
          const rec = {
            runId: item.runId,
            todoId: item.ownerId,
            stage: item.stage,
            terminalKind: res.terminalKind || item.entry?.terminalKind || 'completed',
            phase: res.todo?.phase || '',
            ...(item.legacy ? { legacy: true } : {}),
          }
          report.outboxReplayed.push(rec)
          report.todoOutboxReplayed.push(rec)
        } else if (res?.deferred) {
          report.errors.push({ todoId: item.ownerId, runId: item.runId, error: res.error || 'todo outbox replay deferred' })
        }
      } catch (err) {
        report.errors.push({ todoId: item.ownerId, runId: item.runId, error: String(err?.message || err) })
      }
    }
  }

  // Synchronous part of startup reconciliation; runs inside createOrchestrator before any timer can tick.
  function reconcileInterruptedRunsAtBoot(todoOutboxBoot = null) {
    const interrupted = []
    const requeued = []
    const errors = []
    // The previous process reserved these dispatches but never handed them to the
    // runtime. Recover the exact row before reconciling already accepted runs.
    for (const row of db.listTodoQueue('preparing')) {
      try {
        const todo = db.getTodo(row.todoId)
        if (!todo || isTerminalPhase(todo.phase)) {
          db.removeTodoFromQueue(row.todoId)
          continue
        }
        const error = holdInvalidAssignment(todo, row)
        if (error) {
          errors.push({ todoId: todo.id, error })
          continue
        }
        if (todo.phase !== 'queued') db.updateTodo(todo.id, { phase: 'queued' })
        db.enqueueTodoBuild({ ...row, status: 'queued' })
        requeued.push(todo.id)
      } catch (err) {
        errors.push({ todoId: row.todoId, error: String(err?.message || err) })
      }
    }
    // askUser can leave a running gateway prompt behind in confirm. Restore both
    // session owners before any dispatch or cleanup, independently of card phase.
    for (const t of db.listTodoRunStates({ phases: TODO_PHASES })) {
      try {
        for (const [owners, sessionId] of [[activeBuilds, t.sessionId], [activeReviews, t.reviewSessionId]]) {
          if (!sessionId || !runtime?.pendingCancellation?.(sessionId)) continue
          const dispatchId = owners === activeReviews ? reviewDispatchId(db.getTodo(t.id)) : db.getBuildIntent(t.id)?.dispatchId
          owners.set(t.id, { sessionId, dispatchId: dispatchId || nextDispatchId(), recoveringStop: true })
        }
        if (activeBuilds.has(t.id) || activeReviews.has(t.id) || todoOutboxBoot?.heldTodoIds?.has(t.id) || !INTERRUPTIBLE_PHASES.includes(t.phase)) continue
        const res = interruptOrphanedRun(t, RESTART_INTERRUPTION)
        if (res) interrupted.push(res)
      } catch (err) {
        errors.push({ todoId: t.id, error: String(err?.message || err) })
      }
    }
    // Repair legacy queued cards whose original row was already removed before admission.
    const queuedIds = new Set(db.listTodoQueue().map(q => q.todoId))
    for (const t of db.listTodos({ phase: 'queued' })) {
      if (queuedIds.has(t.id)) continue
      try {
        if (t.projectSystemKey === 'adhoc') requireAdhocAgent(t.agentId)
        // Older kernels could move a held rework to queued without releasing its row.
        const prior = db.getTodoQueueItem(t.id)
        if (prior?.status === 'held') {
          if (!(t.question?.answeredAt && t.question.answeredOptionId === 'continue' && t.review?.verdict === 'CHANGES_REQUESTED')) {
            db.updateTodo(t.id, { phase: 'review' })
            continue
          }
          db.enqueueTodoBuild({ ...prior, status: 'queued', dispatchId: nextDispatchId() })
        } else db.enqueueTodoBuild({ todoId: t.id, projectId: t.projectId })
        db.appendTodoTimeline(t.id, '内核重启对账：排队卡缺少队列记录，已重新入队')
        requeued.push(t.id)
      } catch (err) {
        errors.push({ todoId: t.id, error: String(err?.message || err) })
      }
    }
    return { at: clock(), interrupted, requeued, errors }
  }

  // #254 (OPT-5 Slice 1): Synchronous boot replay of unapplied kernel.sqlite settlement_outbox rows.
  // Runs BEFORE reconcileInterruptedTopicsAtBoot so committed replies, failed diagnoses, and stop-pause
  // intents are restored authoritatively (verified against runs.session_id) instead of being misclassified
  // as interrupted/stopped or attributed to a foreign pinned topic.
  function replayPendingTopicOutboxAtBoot(errors) {
    const replayed = []
    const conflicts = []
    const heldTopicIds = new Set()
    const heldRunIds = new Set()
    if (!runtime || typeof runtime.listPendingOutbox !== 'function') {
      return { replayed, conflicts, heldTopicIds, heldRunIds }
    }
    try { runtime.flushPendingCommits?.() } catch {}
    const pending = runtime.listPendingOutbox()
    for (const entry of pending) {
      if (!entry.topicId) continue
      try {
        if (acknowledgeAppliedOutbox(entry)) continue
        const ownership = resolveTopicOutboxOwner(entry)
        if (ownership.conflict) {
          const conflictInfo = recordOutboxConflict(entry, ownership)
          conflicts.push(conflictInfo)
          heldRunIds.add(entry.runId)
          if (entry.topicId) heldTopicIds.add(entry.topicId)
          for (const cid of conflictInfo.candidateTopicIds) heldTopicIds.add(cid)
          continue
        }
        if (ownership.missing) {
          try { runtime.markOutboxApplied?.(entry.runId, clock()) } catch {}
          continue
        }
        const owner = ownership.owner
        // #130 fail-closed: if the session still holds an unconfirmed stop after reboot, keep failed/stopped outbox
        // pending until user confirms via confirm-topic-stopped (while clearing stale running=1 so UI is not wedged).
        const pendingCancel = pendingOutboxStop(entry, ownership)
        if (pendingCancel) {
          heldTopicIds.add(owner.id)
          heldRunIds.add(entry.runId)
          if (owner.running) {
            try { db.updateTopic(owner.id, { running: false }) } catch {}
          }
          retryAfterStop(entry, pendingCancel, () => flushPendingTopicOutbox({ topicId: owner.id }),
            '[core] deferred boot outbox after stop confirm failed')
          continue
        }
        const res = consumeTopicSettlementSync({
          topicId: owner.id,
          runId: entry.runId,
          sessionId: ownership.sessionId,
          outbox: entry,
          fromBoot: true,
        })
        if (res?.applied || res?.stopApplied) {
          replayed.push({
            runId: entry.runId,
            topicId: owner.id,
            sessionId: ownership.sessionId,
            terminalKind: res.terminalKind || entry.terminalKind,
            stopIntent: Boolean(entry.payload?.stopIntent),
          })
        } else if (res?.deferred) {
          heldTopicIds.add(owner.id)
          heldRunIds.add(entry.runId)
          errors.push({ topicId: owner.id, runId: entry.runId, error: res.error || 'outbox replay deferred' })
        }
      } catch (err) {
        errors.push({ topicId: entry.topicId, runId: entry.runId, error: String(err?.message || err) })
      }
    }
    return { replayed, conflicts, heldTopicIds, heldRunIds }
  }

  // #63: topic side of the same boot reconciliation. `topics.running` / `active_run_id` are DB columns but the run
  // behind them lives only in activeTopicRuns (memory). A residual running=1 makes sendTopicMessage queue every new
  // message forever (nothing in a fresh process ever drains it), so the topic goes silently dead. Runs inside the
  // synchronous boot phase, before the RPC/HTTP layer can deliver any message; a topic this process already tracks
  // is never touched. Queued messages are left in place (not auto-launched); the system message reports how many.
  function reconcileInterruptedTopicsAtBoot(errors, outboxBoot = null) {
    const reset = []
    for (const topic of db.listTopics({ includeArchived: true })) {
      if (activeTopicRuns.has(topic.id)) continue
      if (outboxBoot?.heldTopicIds?.has(topic.id)) continue
      if (!topic.running && !topic.activeRunId) continue
      try {
        // #254: consult kernel.sqlite authoritative runs table before attributing topic.activeRunId.
        if (topic.activeRunId && runtime?.getRun) {
          const authRun = runtime.getRun(topic.activeRunId)
          if (authRun?.sessionId && !topicOwnsSession(topic, authRun.sessionId)) {
            // Foreign run reference (cross-session duplicate): clear stale pointer without emitting a second terminal for authRun.id.
            settleTopicModelSelection(topic.id, { running: false, activeRunId: '' })
            log?.warn?.('[core] cleared foreign activeRunId at boot', {
              topicId: topic.id, activeRunId: topic.activeRunId, runSessionId: authRun.sessionId, topicSessionId: topic.sessionId,
            })
            continue
          }
          if (db.hasAppliedSettlement(topic.activeRunId)) {
            // Already settled idempotently (e.g. via outbox replay or prior boot): clear residual flag without duplicate message.
            settleTopicModelSelection(topic.id, { running: false, activeRunId: '' })
            continue
          }
          if (authRun && authRun.status === 'completed' && topicOwnsSession(topic, authRun.sessionId)) {
            // Legacy/pre-outbox fallback: runtime already committed completed — restore reply instead of marking interrupted.
            consumeTopicSettlementSync({
              topicId: topic.id,
              runId: authRun.id,
              sessionId: authRun.sessionId,
              liveEvent: { __terminalKind: 'completed' },
              fromBoot: true,
            })
            continue
          }
        }
        const wasRunning = Boolean(topic.running)
        settleTopicModelSelection(topic.id, { running: false, activeRunId: '' }) // #68 promote a pending model choice
        const pendingQueue = db.listTopicQueue(topic.id).length
        if (wasRunning) {
          // #130: a turn this kernel cannot confirm stopped (its in-flight record became an unconfirmed stop) keeps the
          // topic holding: new messages only queue until the user confirms. Say so instead of "ready to send".
          const stopUnconfirmed = topicStopPending(topic)
          const queueNote = pendingQueue > 0
            ? `队列中仍有 ${pendingQueue} 条待处理消息，${stopUnconfirmed ? '确认后按序发送' : '下一轮结束后按序继续'}。`
            : ''
          db.appendTopicMessage(topic.id, {
            role: 'system',
            content: stopUnconfirmed
              ? `上次运行已随内核中断（未正常收尾），原回合的停止仍待确认：新消息只进队列，请先在话题中「确认已停止」。${queueNote}`
              : `上次运行已随内核中断（未正常收尾），话题已恢复为可发送状态。${queueNote}`,
            meta: { kind: 'run_interrupted', reason: 'kernel_restart', previousRunId: topic.activeRunId || '', pendingQueue, stopUnconfirmed },
          })
        }
        reset.push({ topicId: topic.id, wasRunning, previousRunId: topic.activeRunId || '', pendingQueue })
      } catch (err) {
        errors.push({ topicId: topic.id, error: String(err?.message || err) })
      }
    }
    return reset
  }

  // #346 Older kernels could leave something waiting for the user without a card: a question (rework limit, `waiting`
  // written by the page), or a plan or delivery that was parked before those kinds had cards. The page counts and
  // answers cards only. A question gets one unless it has an active card. A plan or delivery gets one only if it never
  // had any: declining such a card leaves its task as it was, and a restart must not bring the declined card back. So a
  // second boot adds nothing. No events: nobody is connected yet, and these were announced when they were asked.
  // The stored question stays as it is and only learns its card. `truncated` names what the card could not hold.
  function backfillCardsAtBoot(errors) {
    const created = []
    const backfill = (target, kind, make) => {
      const has = kind === 'decision'
        ? db.findActiveCard({ ...target, kind })
        : db.listCards({ ...target, kind, includeClosed: true, includeArchived: true, limit: 1 }).cards.length
      if (has) return
      try {
        db.withTransaction('card_backfill', () => {
          const made = make()
          if (made?.card) created.push({ ...target, kind, cardId: made.card.id, ...(made.truncated?.length ? { truncated: made.truncated } : {}) })
        })
      } catch (err) {
        errors.push({ ...target, error: String(err?.message || err) })
      }
    }
    const ask = (target, scope, record) => backfill(target, 'decision', () => {
      // `waiting` used to take any value the page sent, also a bare text.
      const bare = typeof record !== 'object' || Array.isArray(record)
      const stored = bare ? { waitingOnYou: typeof record === 'string' ? record : JSON.stringify(record) } : record
      const { input, truncated } = cardInputFromStoredQuestion(stored)
      const { card } = createQuestionCardSync(input, { ...scope, ...target, original: record })
      const { id: cardId, lifecycleId, offerId, revision } = card
      // What the page reads, where the record has none.
      const shown = { title: input.title, why: input.why, recommendation: input.recommendation, askedAt: clock() }
      const added = Object.fromEntries(Object.entries(shown).filter(([key, value]) => value && !stored[key]))
      db.linkStoredQuestion(target, { ...(bare ? stored : {}), ...added, cardId, lifecycleId, offerId, revision })
      return { card, truncated }
    })
    const open = question => Boolean(question && !question.answeredAt)
    for (const row of db.listChiefTodos()) {
      const todo = db.getTodo(row.id)
      const target = { todoId: todo.id }
      if (todo.phase === 'confirm' && open(todo.question)) {
        ask(target, { projectId: todo.projectId, topicId: todo.topicId || '' }, todo.question)
      } else if (todo.phase === 'confirm' && todo.plan) {
        backfill(target, 'plan', () => syncTodoPlanCardSync(todo.id, { trigger: 'boot_backfill', eventsToEmit: [] }))
      }
      if (todo.unreviewedMergeAskSha || (todo.kind === 'deploy' && !todo.deployApprovedAt) || pendingMergeFailure(todo)) {
        backfill(target, 'delivery', () => {
          const snapshot = buildHostDeliverySnapshotSync(todo, { liveBinding: null, baseDrift: null })
          return syncTodoDeliveryCardWithSnapshot(todo, db.getProject(todo.projectId), snapshot, { trigger: 'boot_backfill', eventsToEmit: [] })
        })
      }
    }
    for (const topic of db.listTopics()) {
      if (open(topic.waiting)) {
        ask({ topicId: topic.id }, { projectId: topic.projectId || '' }, topic.waiting)
      }
    }
    return created
  }

  let bootRecoveryReport = null

  async function confirmInterruptedStops(now, a, report = null) {
    const checks = []
    for (const owners of [activeBuilds, activeReviews]) {
      for (const [todoId, owner] of owners) {
        if (!owner.recoveringStop || owner.nextCheck > now || cancellingTodos.has(todoId)) continue
        owner.nextCheck = now + a.restartResumeBaseMs
        checks.push((async () => {
          const confirmed = await runtime.waitForStop(owner.sessionId)
          if (isStopping() || owners.get(todoId) !== owner || cancellingTodos.has(todoId)) return
          if (!confirmed) {
            if (!owner.observingStop) {
              const pending = runtime.pendingCancellation(owner.sessionId)
              if (pending) {
                owner.observingStop = true
                pending.then(async () => {
                  if (isStopping() || owners.get(todoId) !== owner || cancellingTodos.has(todoId)) return
                  if (hasPendingTodoOutbox(todoId)) {
                    owners.delete(todoId)
                    await flushPendingTodoOutbox({ todoId })
                    return
                  }
                  releaseInterruptedStop(owners, todoId, getAutonomy(), clock())
                  return drainTodoQueue()
                }).catch(err => log?.warn?.('[core] stop recovery failed', err))
              }
            }
            if (report) {
              const status = runtime.stopStatus?.(owner.sessionId)
              db.appendTodoTimeline(todoId, `内核重启后无法确认原回合已结束，保留任务和工作树，暂停自动续跑${status?.held?.length ? `：${unconfirmedStopText(status)}` : ''}。${UNCONFIRMED_STOP_HINT}`)
            }
            return
          }
          releaseInterruptedStop(owners, todoId, a, now, report)
        })())
      }
    }
    await Promise.all(checks)
  }

  function releaseInterruptedStop(owners, todoId, a, now, report) {
    owners.delete(todoId)
    if (activeBuilds.has(todoId) || activeReviews.has(todoId)) return
    const interrupted = interruptOrphanedRun({ id: todoId }, RESTART_INTERRUPTION)
    if (!interrupted) return
    report?.interrupted.push(interrupted)
    if (a.enabled && a.restartResume) {
      const result = scheduleRestartResume(db.getTodo(todoId), a, now)
      if (report?.autonomy && result === 'scheduled') report.autonomy.resumesScheduled++
    }
  }

  function runStartupRecovery() {
    if (startupRecovery === false) {
      bootRecoveryReport = { skipped: true }
      return Promise.resolve({ skipped: true, interrupted: [], requeued: [], topicsReset: [], outboxReplayed: [], todoOutboxReplayed: [], outboxConflicts: [], errors: [], drained: 'skipped' })
    }
    // #256 (OPT-5 Slice 2): inspect/replay pending task-card outbox rows BEFORE reconcileInterruptedRunsAtBoot
    // so committed merge/build/review results are never misclassified as KERNEL_RESTART_INTERRUPTED.
    const preBootErrors = []
    // Reconcile dead tickets and detached groups before replay can ask for another run. A live
    // group (or an unreadable record) still owns the machine, even if its kernel has gone.
    if (testAdmission?.status().reason === 'unknown') log?.warn?.('[core] 测试预算状态未知，暂停新测试')
    let todoOutboxBoot = { replayed: [], conflicts: [], heldTodoIds: new Set(), heldRunIds: new Set(), asyncQueue: [] }
    try {
      todoOutboxBoot = replayPendingTodoOutboxAtBootSync(preBootErrors)
    } catch (err) {
      preBootErrors.push({ error: String(err?.message || err) })
    }
    let report
    try {
      report = reconcileInterruptedRunsAtBoot(todoOutboxBoot)
    } catch (err) {
      report = { at: clock(), interrupted: [], requeued: [], errors: [{ error: String(err?.message || err) }] }
    }
    if (preBootErrors.length) report.errors.unshift(...preBootErrors)
    try {
      syncWorkJournal()
    } catch (err) {
      report.errors.push({ error: String(err?.message || err) })
    }
    // Restore accepted user input before its reply or interruption notice. This does not settle
    // the run, claim its session, or dispatch any queue items (including unaccepted reservations).
    try {
      recoverTopicQueueHandoffs(db, runtime, report.errors)
    } catch (err) {
      report.errors.push({ error: String(err?.message || err) })
    }
    // #254 (OPT-5 Slice 1): replay pending topic outbox rows first (runs.session_id ownership verified).
    let outboxBoot = { replayed: [], conflicts: [], heldTopicIds: new Set(), heldRunIds: new Set() }
    try {
      outboxBoot = replayPendingTopicOutboxAtBoot(report.errors)
      report.outboxReplayed = [...outboxBoot.replayed, ...todoOutboxBoot.replayed]
      report.todoOutboxReplayed = [...todoOutboxBoot.replayed]
      report.outboxConflicts = [...outboxBoot.conflicts, ...todoOutboxBoot.conflicts]
    } catch (err) {
      report.outboxReplayed = [...todoOutboxBoot.replayed]
      report.todoOutboxReplayed = [...todoOutboxBoot.replayed]
      report.outboxConflicts = [...todoOutboxBoot.conflicts]
      report.errors.push({ error: String(err?.message || err) })
    }
    // #63: topics reconcile in their own guard so a topic-side failure never discards the card report (and vice versa).
    try {
      report.topicsReset = reconcileInterruptedTopicsAtBoot(report.errors, outboxBoot)
    } catch (err) {
      report.topicsReset = []
      report.errors.push({ error: String(err?.message || err) })
    }
    try {
      report.cardsBackfilled = backfillCardsAtBoot(report.errors)
    } catch (err) {
      report.cardsBackfilled = []
      report.errors.push({ error: String(err?.message || err) })
    }
    // #64: autonomy side of the same boot (own guard): wakes whose carrying turn died go back to pending, cards
    // failed by KERNEL_RESTART_INTERRUPTED get a backed-off automatic retry_continue scheduled. null = switch off.
    try {
      report.autonomy = reconcileAutonomyAtBoot()
    } catch (err) {
      report.autonomy = null
      report.errors.push({ error: String(err?.message || err) })
    }
    bootRecoveryReport = report
    const cut = report.cardsBackfilled.filter(c => c.truncated)
    if (cut.length) log?.warn?.('[core] startup recovery: cards made for stored questions could not hold all of them; the full text is in the record', { cards: cut })
    if (report.interrupted.length || report.requeued.length || report.topicsReset.length || report.errors.length) {
      log?.warn?.('[core] startup recovery: reconciled cards/topics left by the previous process', {
        interrupted: report.interrupted.map(x => `#${x.number} ${x.fromPhase}->${x.toPhase}`),
        requeued: report.requeued.length,
        topicsReset: report.topicsReset.length,
        errors: report.errors.length,
      })
    }
    // Never rejects (#48: no dropped rejection). Deferred one macrotask so the caller finishes wiring
    // the engine (main.mjs assigns `core` before runtime events of the drained builds can arrive).
    return (async () => {
      if (todoOutboxBoot.asyncQueue.length > 0) {
        await new Promise(r => setImmediate(r))
        if (!isStopping() && !isDisposed()) {
          await replayPendingTodoOutboxAtBootAsync(todoOutboxBoot, report)
          bootRecoveryReport = report
        }
      }
      if (!drainOnStartup) return { ...report, drained: 'skipped' }
      if (todoOutboxBoot.asyncQueue.length === 0) await new Promise(r => setImmediate(r))
      if (isStopping()) return { ...report, drained: 'skipped' }
      try {
        await confirmInterruptedStops(clock(), getAutonomy(), report)
        if (isStopping()) return { ...report, drained: 'skipped' }
        const started = await drainTodoQueue()
        if (!isStopping()) await resumeOwedMerges()
        return { ...report, drained: started.length }
      } catch (err) {
        log?.warn?.('[core] startup recovery: drainTodoQueue failed', { error: String(err?.message || err) })
        return { ...report, drained: 0, drainError: String(err?.message || err) }
      }
    })()
  }

  return {
    isTrackedRun, isParkedForDeliverable, interruptOrphanedRun, confirmInterruptedStops, releaseInterruptedStop,
    runStartupRecovery,
    getBootRecoveryReport: () => bootRecoveryReport,
  }
}
