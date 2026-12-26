// The caller holds both finalization locks around the live Git operation. Replays
// consume only its durable outcome and never run Git or repeat worktree cleanup.
import { randomBytes } from 'node:crypto'
import { MAX_LAST_ERROR_CHARS, clampText } from './diff-budget.mjs'
import { MERGE_PLACE_RE } from './merge-queue.mjs'
import { isSqliteLockError } from './outbox-helpers.mjs'
import { isWorkspaceProject } from './project-setup.mjs'
import { skillsMergedTimelineText } from './skill-ledger.mjs'
import { canTransition, isTerminalPhase, transitionPhase } from './state-machine.mjs'

export function mergedDetail(merge, skillsLine) {
  return `已合入 ${merge.baseBranch} (${merge.mergeCommitSha.slice(0, 8)})${skillsLine ? `；${skillsLine}` : ''}`
}

// The commit the card's own gate record speaks for.
const testedSha = todo => (todo.testGate?.executed ? todo.testGate.headSha : '')

export function mergeReplayWake(result) {
  if (!result?.applied) return null
  if (result.terminalKind === 'merge_completed') {
    return { todo: result.todo, trigger: 'merged', detail: mergedDetail(result.merge, result.skillsLine) }
  }
  if (result.terminalKind === 'merge_failed') {
    return { todo: result.todo, trigger: 'merge_failed', detail: result.error, extra: { baseDrift: result.baseDrift } }
  }
  return null
}

export function createMergeSettlement({
  db, runtime, clock, emit, log, mergeWorktreeBranches, worktreesRoot, cardOver,
  scheduleOutboxRetry, readDurableOutbox, withSettlementTransaction, stampSettlement, emitCollectedEvents,
  settleSupersededCardsForTodo, createAutoMergedSummaryCardSync,
}) {
  function syncWorkJournal(todoId = '', retry = true) {
    for (const entry of db.listPendingWorkJournal(todoId)) {
      try {
        // The original key survives a crash between the insert and acknowledgement.
        if (!db.appendWorkJournal(entry)) throw new Error('未找到写入的完工流水')
        db.acknowledgeWorkJournal(entry.idempotencyKey)
      } catch (err) {
        log?.warn?.('[core] work_journal pending', { todoId: entry.todoId, error: String(err?.message || err) })
        continue
      }
      if (retry && entry.todoId) db.appendTodoTimeline(entry.todoId, '完工流水已补写')
    }
    // Counted in the table: a row the list skipped as damaged is still waiting.
    return db.countPendingWorkJournal(todoId)
  }

  function unlockDependentTodos(completedTodo, eventsToEmit = null) {
    if (!completedTodo?.id || completedTodo.phase !== 'done') return []
    const unlocked = []
    for (const dep of db.listDependentTodos(completedTodo.id)) {
      if (isTerminalPhase(dep.phase)) continue
      const remaining = db.getUnmetDependencies(dep)
      if (remaining.length > 0) continue
      const updated = db.appendTodoTimeline(dep.id, `前置任务 #${completedTodo.number} 已完成，全部依赖已解锁`)
      const evPayload = { todo: updated || dep, unlockedBy: completedTodo.id }
      if (eventsToEmit) eventsToEmit.push({ type: 'core.todo.unblocked', payload: evPayload })
      else emit('core.todo.unblocked', evPayload)
      unlocked.push(updated || dep)
    }
    return unlocked
  }

  function recordMergeStart({ todo, baseBranch, notes = [], preMergeDrift }) {
    const curBeforeMerge = db.getTodo(todo.id) || todo
    const mergingPhase = curBeforeMerge.phase === 'merging' ? 'merging' : transitionPhase(curBeforeMerge.phase, 'START_MERGE')
    db.updateTodo(todo.id, {
      phase: mergingPhase,
      unreviewedMergeAskSha: '',
      ...(MERGE_PLACE_RE.test(curBeforeMerge.progress || '') ? { progress: '' } : {}),
      timeline: [
        ...(curBeforeMerge.timeline || []),
        ...notes.filter(Boolean).map(event => ({ at: clock(), event })),
        {
          at: clock(),
          kind: 'merge.start',
          event: `开始合入分支 ${todo.branchName} -> ${baseBranch}${preMergeDrift?.behind > 0 && !preMergeDrift.alreadyMerged ? `（合入前基准分支 ${baseBranch} 已前进 ${preMergeDrift.behind} 提交）` : ''}`,
        },
      ],
    })
  }

  // Every card in `cars` lands, or none. `candidate` is its merge commit, `confirmedHeadSha` the commit the user let in
  // without a review.
  function landBranches({ project, baseBranch, cars }) {
    return mergeWorktreeBranches({
      repoPath: project.repoPath,
      baseBranch,
      deleteBranchAfterMerge: true,
      allowedRoot: worktreesRoot,
      landings: cars.map(({ todo, candidate, confirmedHeadSha }) => ({
        worktreePath: todo.worktreePath,
        branchName: todo.branchName,
        candidate,
        expectedGateSha: testedSha(todo),
        expectedReviewSha: todo.reviewSha,
        confirmedHeadSha,
      })),
    })
  }

  // Persist the external outcome first. A buffered commit cannot be applied inline.
  function commitMergeOutcome(runId, todoId, terminalKind, payload) {
    const kernelOut = runtime?.commitExternalOutbox?.({ runId, sessionId: '', todoId, terminalKind, payload })
    if (kernelOut?.buffered) {
      scheduleOutboxRetry()
      return { deferred: true }
    }
    return consumeMergeSettlementSync({
      todoId, runId, outbox: kernelOut?.outboxEntry || null, inlinePayload: payload, fromBoot: false,
    })
  }

  function settleMergedBranch({ todo, mergeRes, mergedSkills, acceptanceResults, caller, callerSessionId, autoMerged }) {
    const skillsLine = skillsMergedTimelineText(mergeRes.baseBranch, mergedSkills)
    const mergeRunId = `merge:${todo.id}:${mergeRes.mergeCommitSha}`
    const mergePayload = {
      version: 1,
      stage: 'merge',
      outcome: 'completed',
      todoId: todo.id,
      baseBranch: mergeRes.baseBranch,
      branchName: mergeRes.branchName,
      branchHead: mergeRes.branchHead,
      mergeCommitSha: mergeRes.mergeCommitSha,
      worktreeRemoved: Boolean(mergeRes.worktreeRemoved),
      branchDeleted: Boolean(mergeRes.branchDeleted),
      mergedSkills,
      skillsLine,
      acceptanceResults,
      caller,
      callerSessionId,
      autoMerged: Boolean(autoMerged),
      reviewSha: todo.reviewSha || '',
      expectedGateSha: testedSha(todo),
      endedAt: clock(),
    }
    const settled = commitMergeOutcome(mergeRunId, todo.id, 'merge_completed', mergePayload)
    return { settled, skillsLine }
  }

  function settleMergeFailure({ err, todo, mergeOpId, baseBranch, preMergeDrift, caller }) {
    const errMsg = String(err?.message || err)
    const errCode = String(err?.outcome || err?.code || '')
    const failRunId = `merge-fail:${todo.id}:${mergeOpId}`
    const failPayload = {
      version: 1,
      stage: 'merge',
      outcome: 'failed',
      todoId: todo.id,
      error: errMsg,
      errorCode: errCode,
      baseBranch,
      branchName: todo.branchName,
      baseDrift: preMergeDrift || null,
      caller,
      endedAt: clock(),
    }
    const settledFail = commitMergeOutcome(failRunId, todo.id, 'merge_failed', failPayload)
    return { settledFail, errMsg }
  }

  function settleNonGitCompletion({ todo, project, acceptanceResults, caller, autoMerged }) {
    const completeRunId = `merge-complete:${todo.id}:${randomBytes(6).toString('hex')}`
    const completePayload = {
      version: 1,
      stage: 'merge',
      outcome: 'completed',
      nonGitComplete: true,
      todoId: todo.id,
      isWorkspaceProject: isWorkspaceProject(project),
      acceptanceResults,
      caller,
      autoMerged: Boolean(autoMerged),
      endedAt: clock(),
    }
    const settledComp = commitMergeOutcome(completeRunId, todo.id, 'complete_completed', completePayload)
    if (settledComp?.deferred) {
      return { ok: true, deferred: true, settlementPending: true, todo: db.getTodo(todo.id) || todo }
    }
    return { ok: true, todo: settledComp?.todo || db.getTodo(todo.id) }
  }

  // Apply one merge/completion outbox settlement atomically to infinite-code.sqlite with run_id idempotency.
  function consumeMergeSettlementSync({
    todoId,
    runId = '',
    outbox = null,
    inlinePayload = null,
    fromBoot = false,
  }) {
    const rid = String(runId || outbox?.runId || '').trim()
    const source = readDurableOutbox(rid, outbox)
    if (source.deferred) return source
    const { authOutbox } = source
    const payload = (authOutbox?.payload && typeof authOutbox.payload === 'object')
      ? authOutbox.payload
      : (inlinePayload && typeof inlinePayload === 'object' ? inlinePayload : {})
    const terminalKind = String(
      authOutbox?.terminalKind
      || (payload.outcome === 'failed' ? 'merge_failed' : (payload.nonGitComplete ? 'complete_completed' : 'merge_completed')),
    )
    const appliedAt = clock()
    const eventsToEmit = []
    const txResult = withSettlementTransaction(
      'todo_merge_settlement', { todoId, runId: rid, terminalKind },
      existing => {
        if (existing) {
          return {
            alreadyApplied: true,
            existing,
            terminalKind: existing.terminalKind || terminalKind,
            todo: db.getTodo(todoId),
            appliedAt: existing.appliedAt,
          }
        }
        const cur = db.getTodo(todoId)
        if (!cur) {
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: '', topicId: '', todoId: String(todoId || ''), terminalKind,
              result: { stage: 'merge', missing: true }, appliedAt,
            })
          }
          return { missing: true, terminalKind, appliedAt }
        }

        if (terminalKind === 'merge_completed') {
          const mergeSha = String(payload.mergeCommitSha || '')
          const baseBranch = String(payload.baseBranch || cur.baseBranch || 'main')
          const mergeResView = {
            ok: true,
            outcome: 'merged',
            baseBranch,
            branchName: String(payload.branchName || cur.branchName || ''),
            branchHead: String(payload.branchHead || ''),
            mergeCommitSha: mergeSha,
            worktreeRemoved: Boolean(payload.worktreeRemoved),
            branchDeleted: Boolean(payload.branchDeleted),
          }
          if (cur.phase === 'done' && mergeSha && cur.mergeCommitSha === mergeSha) {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: '', topicId: cur.topicId || '', todoId: cur.id, terminalKind: 'merge_completed',
                result: { stage: 'merge', alreadyDone: true, mergeCommitSha: mergeSha }, appliedAt,
              })
            }
            return { alreadyApplied: true, terminalKind: 'merge_completed', todo: cur, merge: mergeResView, appliedAt }
          }
          const donePhase = cur.phase === 'done'
            ? 'done'
            : (canTransition(cur.phase, 'MERGE_COMPLETED')
                ? transitionPhase(cur.phase, 'MERGE_COMPLETED')
                : (canTransition(cur.phase, 'APPROVE_MERGE') ? transitionPhase(cur.phase, 'APPROVE_MERGE') : 'done'))
          const cleanupSuffix = payload.worktreeRemoved && payload.branchDeleted
            ? '（已自动清理工作树与分支）'
            : (payload.worktreeRemoved ? '（已自动清理工作树）' : '')
          const skillsLine = String(payload.skillsLine || '')
          const mergedSkills = Array.isArray(payload.mergedSkills) ? payload.mergedSkills : []
          const acceptanceResults = Array.isArray(payload.acceptanceResults) ? payload.acceptanceResults : []
          const caller = String(payload.caller || 'chief')
          const finished = db.finishTodoWithPendingJournal(cur.id, {
            phase: donePhase,
            mergeCommitSha: mergeSha,
            ...(payload.worktreeRemoved ? { worktreePath: '' } : {}),
            lastError: '',
            ...(acceptanceResults.length ? { acceptance: acceptanceResults } : {}),
            timeline: [
              ...(cur.timeline || []),
              { at: appliedAt, event: `已合入 ${baseBranch}（${mergeSha.slice(0, 8)}）${cleanupSuffix}` },
              ...(skillsLine ? [{ at: appliedAt, event: skillsLine }] : []),
            ],
          }, {
            eventKind: 'merged',
            summary: `合入 ${baseBranch} (${mergeSha.slice(0, 8)})`,
            actor: caller,
          })
          unlockDependentTodos(finished, eventsToEmit)
          settleSupersededCardsForTodo(finished.id, { kinds: ['delivery', 'plan', 'decision'], via: 'todo_merged', actor: caller, eventsToEmit })
          if (payload.autoMerged) {
            try {
              createAutoMergedSummaryCardSync(finished.id, { mergeRes: mergeResView, eventsToEmit })
            } catch (summaryErr) {
              if (isSqliteLockError(summaryErr)) throw summaryErr
              log?.warn?.('[core] auto-merged summary card skipped', { todoId: finished.id, error: String(summaryErr?.message || summaryErr) })
            }
          }
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid,
              sessionId: '',
              topicId: finished.topicId || '',
              todoId: finished.id,
              terminalKind: 'merge_completed',
              result: {
                stage: 'merge',
                phase: donePhase,
                mergeCommitSha: mergeSha,
                autoMerged: Boolean(payload.autoMerged),
              },
              appliedAt,
            })
          }
          eventsToEmit.push({ type: 'core.todo.merged', payload: { todo: finished, merge: mergeResView, mergedSkills } })
          return {
            applied: true,
            terminalKind: 'merge_completed',
            todo: finished,
            previousTodo: cur,
            merge: mergeResView,
            mergedSkills,
            skillsLine,
            callerSessionId: String(payload.callerSessionId || ''),
            appliedAt,
          }
        }

        if (terminalKind === 'complete_completed') {
          if (cur.phase === 'done') {
            if (rid) {
              db.recordAppliedSettlement({
                runId: rid, sessionId: '', topicId: cur.topicId || '', todoId: cur.id, terminalKind: 'complete_completed',
                result: { stage: 'merge', alreadyDone: true }, appliedAt,
              })
            }
            return { alreadyApplied: true, terminalKind: 'complete_completed', todo: cur, appliedAt }
          }
          const donePhase = canTransition(cur.phase, 'APPROVE_MERGE')
            ? transitionPhase(cur.phase, 'APPROVE_MERGE')
            : (canTransition(cur.phase, 'COMPLETE') ? transitionPhase(cur.phase, 'COMPLETE') : 'done')
          const acceptanceResults = Array.isArray(payload.acceptanceResults) ? payload.acceptanceResults : []
          const caller = String(payload.caller || 'chief')
          const isWs = Boolean(payload.isWorkspaceProject)
          const finished = db.finishTodoWithPendingJournal(cur.id, {
            phase: donePhase,
            ...(acceptanceResults.length ? { acceptance: acceptanceResults } : {}),
            timeline: [
              ...(cur.timeline || []),
              { at: appliedAt, event: isWs ? '已完成并关闭验收（文件夹 workspace 项目：无 git 合入）' : '已完成并关闭验收' },
            ],
          }, {
            eventKind: 'completed',
            summary: isWs ? 'workspace 项目验收完成' : '非代码卡验收完成',
            actor: caller,
          })
          unlockDependentTodos(finished, eventsToEmit)
          settleSupersededCardsForTodo(finished.id, { kinds: ['delivery', 'plan', 'decision'], via: 'todo_completed', actor: caller, eventsToEmit })
          if (payload.autoMerged) {
            try {
              createAutoMergedSummaryCardSync(finished.id, { mergeRes: null, eventsToEmit })
            } catch (summaryErr) {
              if (isSqliteLockError(summaryErr)) throw summaryErr
              log?.warn?.('[core] auto-completed summary card skipped', { todoId: finished.id, error: String(summaryErr?.message || summaryErr) })
            }
          }
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid,
              sessionId: '',
              topicId: finished.topicId || '',
              todoId: finished.id,
              terminalKind: 'complete_completed',
              result: { stage: 'merge', phase: donePhase, autoMerged: Boolean(payload.autoMerged) },
              appliedAt,
            })
          }
          eventsToEmit.push({ type: 'core.todo.completed', payload: { todo: finished } })
          return {
            applied: true,
            terminalKind: 'complete_completed',
            todo: finished,
            previousTodo: cur,
            appliedAt,
          }
        }

        // terminalKind === 'merge_failed'
        if (isTerminalPhase(cur.phase)) {
          if (rid) {
            db.recordAppliedSettlement({
              runId: rid, sessionId: '', topicId: cur.topicId || '', todoId: cur.id, terminalKind: 'merge_failed',
              result: { stage: 'merge', superseded: true, currentPhase: cur.phase }, appliedAt,
            })
          }
          return { superseded: true, terminalKind: 'merge_failed', todo: cur, appliedAt }
        }
        const errMsg = String(payload.error || '合入主分支失败')
        const errCode = String(payload.errorCode || '')
        const failedPhase = cur.phase === 'failed'
          ? 'failed'
          : (canTransition(cur.phase, 'MERGE_FAILED') ? transitionPhase(cur.phase, 'MERGE_FAILED') : 'failed')
        const failed = db.updateTodo(cur.id, {
          phase: failedPhase,
          lastError: errMsg,
          timeline: [...(cur.timeline || []), {
            at: appliedAt, kind: 'merge.failed', error: clampText(errMsg, MAX_LAST_ERROR_CHARS), event: `合入失败：${errMsg}`,
          }],
        })
        if (rid) {
          db.recordAppliedSettlement({
            runId: rid,
            sessionId: '',
            topicId: cur.topicId || '',
            todoId: cur.id,
            terminalKind: 'merge_failed',
            result: { stage: 'merge', phase: failedPhase, errorCode: errCode },
            appliedAt,
          })
        }
        eventsToEmit.push({ type: 'core.todo.merge.failed', payload: { todo: failed, error: errMsg, errorCode: errCode || undefined } })
        return {
          applied: true,
          terminalKind: 'merge_failed',
          todo: failed,
          error: errMsg,
          baseDrift: payload.baseDrift || null,
          appliedAt,
        }
      },
    )
    if (txResult.deferred) return txResult
    stampSettlement(rid, txResult.appliedAt || appliedAt, 'merge')

    if (txResult.applied && (terminalKind === 'merge_completed' || terminalKind === 'complete_completed')) {
      const targetTodo = txResult.todo
      let finalTodo = targetTodo
      try {
        if (syncWorkJournal(targetTodo.id, false)) {
          finalTodo = { ...db.appendTodoTimeline(targetTodo.id, '完工流水待同步，可使用 retry_merge 补写'), journalPending: true }
        }
      } catch (journalErr) {
        log?.warn?.('[core] post-merge syncWorkJournal deferred', { todoId: targetTodo.id, error: String(journalErr?.message || journalErr) })
      }
      txResult.todo = finalTodo
      try {
        cardOver(txResult.previousTodo || targetTodo, terminalKind === 'merge_completed' ? 'merged' : 'completed')
      } catch {}
    }

    if (!fromBoot) emitCollectedEvents(eventsToEmit)
    return txResult
  }

  return {
    recordMergeStart, landBranches, settleMergedBranch, settleMergeFailure, settleNonGitCompletion,
    consumeMergeSettlementSync, unlockDependentTodos, syncWorkJournal,
  }
}
