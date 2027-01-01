// Runtime event settlement helpers (#304), moved out of handleRuntimeEvent unchanged. The orchestrator keeps the
// order of the steps and settles topic turns itself; this module classifies events, records activity, model and
// usage metadata, holds terminal events behind an unconfirmed stop, and settles read-only plan critiques.
import { evaluateContextThreshold, parseContextUsed, parseContextWindow, resolveModelContextWindow } from '../shared/context-window.mjs'
import { extractProviderErrorExcerpt } from '../shared/failure-classifier.mjs'
import { effortFailure, formatEffortLabel } from '../shared/reasoning-effort.mjs'
import { USAGE_SCOPES, extractBillableUsage, prepareUsageCycleState, reconcileRunUsage, resolveUsageScope } from '../shared/usage-accounting.mjs'
import { UNCONFIRMED_STOP_HINT, UNCONFIRMED_TOPIC_STOP_HINT, unconfirmedStopText } from '../session-runtime.mjs'
import { appendPlanCritiqueSection } from './cards.mjs'
import { clampText } from './diff-budget.mjs'
import { actualReviewModelFacts } from './failover.mjs'
import { isSqliteLockError } from './outbox-helpers.mjs'

export function isUserAbortedFailure(data, errText) {
  const code = String(data?.error_code || data?.errorCode || data?.reason || '').toLowerCase()
  if (code === 'stopped' || code === 'abandoned' || code === 'user_stopped' || code === 'cancelled') return true
  return /^\s*(?:aborted by user|cancelled by user|runtime restarted)\b/i.test(String(errText || ''))
}

// The terminal kind a settlement consumes: a failure the user caused settles like a stop.
export function liveTerminalEvent(data, { isCompleted = false, isFailed = false, isStopped = false } = {}) {
  const userAborted = isStopped || (isFailed && isUserAbortedFailure(data, data.error))
  const liveEvent = { ...data, __terminalKind: isCompleted ? 'completed' : (userAborted ? 'stopped' : 'failed') }
  return { userAborted, liveEvent }
}

// First owner (insertion order) of this session whose run id matches when both sides know one.
export function findRunBySession(owners, sessionId, runId) {
  for (const [id, active] of owners.entries()) {
    if (active.sessionId !== sessionId) continue
    if (active.runId && runId && active.runId !== runId) continue
    return { id, active }
  }
  return null
}

// A wrapper error (JSON-RPC Internal error, ACP exit, stream error) gains the provider excerpt of the turn tail.
export function withProviderTail(rawErrText, turnTail) {
  const tailExcerpt = extractProviderErrorExcerpt(turnTail)
  return (tailExcerpt && !rawErrText.includes(tailExcerpt.slice(0, 40)) && /^(?:Internal error|ACP process exited|HARNESS_STREAM_ERROR)/i.test(rawErrText.trim()))
    ? clampText(`${rawErrText} — ${tailExcerpt}`, 2000)
    : rawErrText
}

export function extractToolCommand(data) {
  if (!data || typeof data !== 'object') return ''
  const input = data.input && typeof data.input === 'object' ? data.input : (data.args && typeof data.args === 'object' ? data.args : null)
  const raw = data.command
    || input?.command
    || input?.cmd
    || input?.path
    || input?.file_path
    || input?.filePath
    || input?.query
    || input?.pattern
    || data.title
    || ''
  return clampText(String(raw || '').replace(/\s+/g, ' ').trim(), 120)
}

export function mergeAppliedModelState(prevModelState, normalizedMs, sessionId = '') {
  const prev = prevModelState && typeof prevModelState === 'object' ? prevModelState : {}
  const prevActual = String(prev.actualModelId || '').trim()
  const nextActual = String(normalizedMs?.actualModelId || '').trim()
  const prevSid = String(prev.sessionId || '').trim()
  const nextSid = String(sessionId || normalizedMs?.sessionId || '').trim()
  const prevCfg = String(prev.configId || '').trim()
  const nextCfg = String(normalizedMs?.configId || '').trim()
  const modelChanged = Boolean(prevActual && nextActual && prevActual !== nextActual)
  const sessionChanged = Boolean(prevSid && nextSid && prevSid !== nextSid)
  const configChanged = Boolean(prevCfg && nextCfg && prevCfg !== nextCfg)
  const base = (modelChanged || sessionChanged || configChanged)
    ? (({ contextUsed: _u, contextUsedSource: _s, contextUpdatedAt: _t, ...rest }) => rest)(prev)
    : prev
  const incoming = (modelChanged || sessionChanged || configChanged)
    ? (({ contextUsed: _u, contextUsedSource: _s, contextUpdatedAt: _t, ...rest }) => rest)(normalizedMs)
    : normalizedMs
  return {
    ...base,
    ...incoming,
    ...(nextSid ? { sessionId: nextSid } : {}),
  }
}

export function formatModelStateTimeline(ms) {
  if (!ms || typeof ms !== 'object') return ''
  const parts = []
  if (ms.unsupported && ms.requestedModel) {
    parts.push(`模型切换未生效（引擎不支持）：${ms.reason || ms.requestedModel}`)
    if (ms.actualModelId) parts.push(`当前模型：${ms.actualModelId}`)
  } else if (ms.actualModelId) {
    parts.push(`本轮实际模型：${ms.actualModelId}`)
  } else if (ms.requestedModel) {
    parts.push(`配置模型：${ms.requestedModel}`)
  }
  if (ms.effortStatus === 'unsupported' || ms.effortStatus === 'failed') {
    parts.push(effortFailure(ms.requestedEffort, ms.effortReason || (ms.effortStatus === 'unsupported' ? '引擎不支持' : '设置失败')))
  } else if (ms.effortStatus === 'applied' || ms.effortStatus === 'skipped') {
    parts.push(`effort ${formatEffortLabel(ms.requestedEffort && (ms.currentEffort || ms.requestedEffort))}`)
  }
  return parts.join('；')
}

export function createRuntimeEventHandlers({
  db, runtime, clock, emit, log, isDisposed, isStallHeartbeat,
  stallWatch, topicStallWatch, sessionActivity, emitLiveActivityThrottled,
  activeTopicRuns, activeBuilds, activeReviews, activePlanCritiques, watchdogStoppingRuns, rawCumulativeUsageStates,
  collectKnownModelWindows, readLastAssistantReply, buildHostDeliverySnapshotForTodo, enrichCardForRead, redeliver,
}) {
  function observeSessionActivity(type, data, sessionId) {
    // Track real activity for stall watchdog (heartbeat events do NOT refresh silence timer)
    if (sessionId && !isStallHeartbeat(type)) {
      for (const [watchTodoId, entry] of stallWatch.entries()) {
        if (entry.sessionId !== sessionId) continue
        const wasSuspicious = Boolean(entry.suspicious)
        const nowTs = clock()
        entry.lastActivityAt = nowTs
        entry.suspicious = false
        entry.unknownSince = 0
        if (entry.toolProbe) entry.toolProbe.lastProgressAt = Math.max(entry.toolProbe.lastProgressAt || 0, nowTs)
        if (type === 'chat.tool.started' || type === 'tool.started') {
          if (entry.openTools === 0) {
            entry.toolWindowStartedAt = nowTs
            entry.toolProbe = null
          }
          entry.openTools += 1
          const toolName = String(data.tool || data.name || data.toolName || '').trim()
          if (toolName) {
            if (!Array.isArray(entry.activeTools)) entry.activeTools = []
            entry.activeTools.push(toolName)
            if (entry.activeTools.length > 10) entry.activeTools.shift()
          }
        } else if (type === 'chat.tool.completed' || type === 'chat.tool.failed' || type === 'tool.completed' || type === 'tool.failed') {
          entry.openTools = Math.max(0, entry.openTools - 1)
          if (entry.openTools === 0) {
            entry.toolWindowStartedAt = null
            entry.toolProbe = null
          }
          if (Array.isArray(entry.activeTools) && entry.activeTools.length) {
            const toolName = String(data.tool || data.name || data.toolName || '').trim()
            const idx = toolName ? entry.activeTools.lastIndexOf(toolName) : -1
            if (idx >= 0) entry.activeTools.splice(idx, 1)
            else entry.activeTools.shift()
          }
        }
        if (wasSuspicious) {
          emit('core.todo.stall.cleared', { todoId: watchTodoId, sessionId, phase: entry.phase })
        }
      }
      for (const tEntry of topicStallWatch.values()) {
        if (tEntry.sessionId !== sessionId) continue
        tEntry.lastActivityAt = clock()
        tEntry.suspicious = false
      }
    }

    // In-memory live execution telemetry for Kanban cards (zero SQLite writes; throttled SSE patch).
    if (sessionId) {
      for (const [actTodoId, act] of sessionActivity.entries()) {
        if (act.sessionId !== sessionId) continue
        const nowTs = clock()
        if (type === 'chat.tool.started' || type === 'tool.started') {
          act.toolCalls += 1
          const toolName = String(data.tool || data.name || data.toolName || '').trim() || 'tool'
          act.activeTool = toolName
          act.lastTool = toolName
          act.currentCommand = extractToolCommand(data)
          act.thinking = false
          act.updatedAt = nowTs
          emitLiveActivityThrottled(actTodoId, { force: true })
        } else if (type === 'chat.tool.completed' || type === 'chat.tool.failed' || type === 'tool.completed' || type === 'tool.failed') {
          const st = stallWatch.get(actTodoId)
          const finishedName = String(data.tool || data.name || data.toolName || act.activeTool || '').trim()
          if (finishedName) act.lastTool = finishedName
          act.activeTool = Array.isArray(st?.activeTools) && st.activeTools.length ? st.activeTools[st.activeTools.length - 1] : ''
          act.currentCommand = ''
          act.updatedAt = nowTs
          emitLiveActivityThrottled(actTodoId, { force: true })
        } else if (type === 'chat.thinking.delta' || type === 'thinking.delta' || type === 'reasoning.delta' || type === 'chat.reasoning.delta') {
          act.thinking = true
          act.updatedAt = nowTs
          emitLiveActivityThrottled(actTodoId)
        } else if (type === 'chat.message.delta' || type === 'message.delta' || type === 'text.delta') {
          if (act.thinking) {
            act.thinking = false
            act.updatedAt = nowTs
            emitLiveActivityThrottled(actTodoId)
          }
        }
      }
    }
  }

  // Record applied model / effort state on active topic, build, or review
  function recordModelApplied(data, sessionId) {
    try {
      if (data.model_windows && typeof data.model_windows === 'object') {
        db.recordModelWindows(data.model_windows)
      }
      const ms = data.model_state && typeof data.model_state === 'object' ? data.model_state : null
      if (ms && sessionId) {
        const knownWindows = collectKnownModelWindows()
        const resolvedWindow = parseContextWindow(ms.contextWindow)
          ?? (ms.actualModelId ? resolveModelContextWindow(knownWindows, ms.actualModelId) : undefined)
          ?? null
        if (ms.actualModelId && resolvedWindow !== null) {
          db.recordModelWindows({ [ms.actualModelId]: resolvedWindow })
        }
        const normalizedMs = { ...ms, contextWindow: resolvedWindow }
        const line = formatModelStateTimeline(normalizedMs)
        // #310 A review session's model line is the actual result of the review pick: mark it and carry the model.
        const reviewModelEntry = () => {
          const facts = actualReviewModelFacts(normalizedMs.actualModelId)
          return { at: clock(), event: `审查会话 — ${line}`, ...(facts.actualModel ? { kind: 'review.model', ...facts } : {}) }
        }
        const topic = db.getTopicBySessionId(sessionId)
        if (topic) {
          const merged = mergeAppliedModelState(topic.modelState, normalizedMs, sessionId)
          db.updateTopic(topic.id, { modelState: merged })
          emit('core.topic.model.applied', { topicId: topic.id, sessionId, modelState: merged })
        }
        const todo = db.getTodoBySessionId(sessionId)
        const isReviewSession = Boolean(todo && todo.reviewSessionId === sessionId && todo.sessionId !== sessionId)
        if (todo && !isReviewSession) {
          const merged = mergeAppliedModelState(todo.modelState, normalizedMs, sessionId)
          const nextTimeline = line ? [...(todo.timeline || []), { at: clock(), event: line }] : todo.timeline
          db.updateTodo(todo.id, { modelState: merged, timeline: nextTimeline })
          emit('core.todo.model.applied', { todoId: todo.id, sessionId, role: 'build', modelState: merged })
        } else if (todo && isReviewSession) {
          const mergedReview = mergeAppliedModelState(todo.reviewModelState, normalizedMs, sessionId)
          const nextTimeline = line ? [...(todo.timeline || []), reviewModelEntry()] : todo.timeline
          db.updateTodo(todo.id, { reviewModelState: mergedReview, timeline: nextTimeline })
          emit('core.todo.model.applied', { todoId: todo.id, sessionId, role: 'review', reviewModelState: mergedReview })
        } else {
          for (const [revTodoId, rev] of activeReviews.entries()) {
            if (rev.sessionId === sessionId) {
              const revTodo = db.getTodo(revTodoId)
              if (revTodo) {
                const mergedReview = mergeAppliedModelState(revTodo.reviewModelState, normalizedMs, sessionId)
                const nextTimeline = line ? [...(revTodo.timeline || []), reviewModelEntry()] : revTodo.timeline
                db.updateTodo(revTodoId, { reviewModelState: mergedReview, timeline: nextTimeline })
                emit('core.todo.model.applied', { todoId: revTodoId, sessionId, role: 'review', reviewModelState: mergedReview })
              }
            }
          }
        }
      }
    } catch (err) {
      if (isDisposed()) return
      if (isSqliteLockError(err)) {
        log?.warn?.('[core] model.applied metadata skipped (database locked)', { sessionId, error: String(err?.message || err) })
        return
      }
      throw err
    }
  }

  // Record usage events immediately
  function recordUsageUpdated(data, sessionId, runId) {
    try {
      const u = data.usage
      if (u && typeof u === 'object') {
        const topic = db.getTopicBySessionId(sessionId)
        const todo = topic ? null : db.getTodoBySessionId(sessionId)
        const executor = !topic && !todo && db.getExecutorTopic(sessionId)
        const executorId = executor && Object.keys(executor.executorSessions).find(id => executor.executorSessions[id] === sessionId)
        const isReviewSession = Boolean(todo && todo.reviewSessionId === sessionId && todo.sessionId !== sessionId)
        const revAgentId = isReviewSession
          ? (activeReviews.get(todo.id)?.agentId || todo.reviewerAgentId || db.getProject(todo.projectId)?.reviewerAgentId || '')
          : ''
        const agent = executorId ? db.getAgent(executorId) : topic
          ? db.getAgent(topic.chiefAgentId)
          : (isReviewSession ? (revAgentId ? db.getAgent(revAgentId) : null) : (todo ? db.getAgent(todo.agentId) : null))
        const actualModel = String(
          data.model
          || topic?.modelState?.actualModelId
          || (isReviewSession ? todo?.reviewModelState?.actualModelId : todo?.modelState?.actualModelId)
          || agent?.model
          || '',
        )
        let accountedUsage = u
        const alreadyRecordedRun = Boolean(sessionId && runId && db.hasUsageForRun?.(sessionId, runId))
        if (!alreadyRecordedRun && !u.usageAccounting && resolveUsageScope(u) === USAGE_SCOPES.sessionCumulative) {
          const cid = String(u.usageCycleId || u.cycleId || '').trim()
          const stateKey = sessionId || cid || '__default__'
          const prepared = prepareUsageCycleState(rawCumulativeUsageStates.get(stateKey) || null, {
            scope: USAGE_SCOPES.sessionCumulative,
            cycleId: cid,
            sessionOpened: u.sessionOpened || '',
            baselineKnown: u.usageBaselineKnown,
            now: clock(),
          })
          const reconciled = reconcileRunUsage({
            rawUsage: u,
            scope: USAGE_SCOPES.sessionCumulative,
            cycleState: prepared,
            cycleId: cid,
            now: clock(),
          })
          if (reconciled.nextState) rawCumulativeUsageStates.set(stateKey, reconciled.nextState)
          accountedUsage = reconciled.usage || u
        }
        const billable = alreadyRecordedRun ? null : extractBillableUsage(accountedUsage)
        if (billable) {
          db.recordUsage({
            sessionId,
            runId,
            topicId: topic?.id || executor?.id || '',
            todoId: todo?.id || '',
            projectId: topic?.projectId || executor?.projectId || todo?.projectId || '',
            agentId: agent?.id || '',
            harness: agent?.harness || '',
            provider: agent?.provider || '',
            model: actualModel,
            inputTokens: billable.inputTokens,
            outputTokens: billable.outputTokens,
            cacheReadTokens: billable.cacheReadTokens,
            cacheWriteTokens: billable.cacheWriteTokens,
            totalTokens: billable.totalTokens,
            isEstimated: billable.isEstimated,
          })
        }
        const ctxEvent = data.context_usage && typeof data.context_usage === 'object' ? data.context_usage : null
        const used = parseContextUsed(ctxEvent?.contextUsed) ?? parseContextUsed(u.contextUsed)
        const reportedWindow = parseContextWindow(ctxEvent?.contextSize) ?? parseContextWindow(u.contextSize) ?? null
        const reportedModel = String(data.model || '')
        if (reportedWindow !== null && actualModel) {
          db.recordModelWindows({ [actualModel]: reportedWindow })
        }
        const target = topic || todo
        if (target && (used !== null || reportedWindow !== null)) {
          const prevMs = topic
            ? (topic.modelState && typeof topic.modelState === 'object' ? topic.modelState : {})
            : (isReviewSession
                ? (todo.reviewModelState && typeof todo.reviewModelState === 'object' ? todo.reviewModelState : {})
                : (todo.modelState && typeof todo.modelState === 'object' ? todo.modelState : {}))
          const knownWindows = collectKnownModelWindows()
          const lookupModel = prevMs.unsupported ? reportedModel : actualModel
          const resolvedWindow = parseContextWindow(prevMs.contextWindow)
            ?? (lookupModel ? resolveModelContextWindow(knownWindows, lookupModel) : undefined)
            ?? reportedWindow
            ?? null
          const nextMs = {
            ...prevMs,
            ...(reportedModel && !prevMs.actualModelId && !prevMs.unsupported ? { actualModelId: reportedModel } : {}),
            contextWindow: resolvedWindow,
            ...(used !== null
              ? {
                  contextUsed: used,
                  contextUsedSource: 'usage_update',
                  contextUpdatedAt: clock(),
                }
              : {}),
          }
          if (topic) db.updateTopic(topic.id, { modelState: nextMs })
          else if (todo && isReviewSession) db.updateTodo(todo.id, { reviewModelState: nextMs })
          else if (todo) db.updateTodo(todo.id, { modelState: nextMs })
          const threshold = evaluateContextThreshold({
            contextUsed: used,
            contextWindow: resolvedWindow,
            warnPercent: db.getSettings().contextWarnPercent,
          })
          if (threshold.shouldWarn) {
            emit('core.context.threshold.warn', {
              sessionId,
              topicId: topic?.id || '',
              todoId: todo?.id || '',
              model: actualModel,
              ...threshold,
            })
          }
        }
      }
    } catch (err) {
      if (isDisposed()) return
      if (isSqliteLockError(err)) {
        log?.warn?.('[core] usage.updated metadata skipped (database locked)', { sessionId, error: String(err?.message || err) })
        return
      }
      throw err
    }
  }

  // A local stop completes the caller, not necessarily the engine. Retain the same owner,
  // slot and run id until the adapter confirms the stop, even after a bounded wait fails.
  // #130: the same holds for a local failure that left an unconfirmed stop behind (the viewing process died under a
  // running gateway turn, a turn given up locally): the owner of a card's build/review run or of a topic's chief or
  // executor turn, its worktree, slot and queue stay until the original turn's reply or the user's acknowledgement,
  // then this very event settles once. Until then nothing fails over, wakes, drains a queue or opens a fresh session.
  // A failure the original turn answered itself (max_tokens, refusal, a JSON-RPC error; for Hermes only its terminal
  // admitted_turn_failed) has no held stop and settles as before. A Hermes answer that does not prove the turn ended
  // (no valid stopReason, a lost link, an unknown outcome) leaves a held stop (reply-unverified) and is held here.
  // Returns true when the event is held (or is a stop that must not settle yet).
  function holdForUnconfirmedStop(event, { isFailed, isStopped }, sessionId, runId) {
    const heldFailure = isFailed && sessionId && Boolean(runtime?.stopStatus?.(sessionId)?.held?.length)
    const pending = (isStopped || heldFailure) && sessionId && runtime?.pendingCancellation?.(sessionId)
    if (!pending) return false
    for (const owners of [activeTopicRuns, activeBuilds, activeReviews]) {
      for (const [id, active] of owners) {
        if (active.sessionId !== sessionId || (active.runId && runId && active.runId !== runId)) continue
        const { dispatchId } = active
        if (heldFailure && !active.heldFailureNoted) {
          active.heldFailureNoted = true
          const status = runtime.stopStatus(sessionId)
          if (owners === activeTopicRuns) {
            const message = db.appendTopicMessage(id, {
              role: 'system',
              content: `会话异常结束，但原回合未确认结束，保留本轮与待发消息，暂停切换备用模型、自动唤醒和队列发送：${unconfirmedStopText(status)}。${UNCONFIRMED_TOPIC_STOP_HINT}`,
              meta: { ...active.executor, kind: 'stop_unconfirmed' },
            })
            emit('core.topic.message', { topicId: id, message })
          } else {
            db.appendTodoTimeline(id, `${owners === activeReviews ? '独立审查' : '构建'}会话异常结束，但原回合未确认结束，保留任务、工作树与并发名额，暂停结算、续跑与重派：${unconfirmedStopText(status)}。${UNCONFIRMED_STOP_HINT}`)
          }
        }
        pending.then(() => {
          if (owners.get(id)?.dispatchId === dispatchId) return redeliver(event)
        }).catch(err => log?.warn?.('[core] deferred stop failed', err))
        return true
      }
    }
    return Boolean(isStopped)
  }

  // A stop the watchdog started for the run it still owns: the watchdog settles that run itself.
  function watchdogOwnsStop(sessionId) {
    const wd = watchdogStoppingRuns.get(sessionId)
    if (!wd) return false
    return (wd.kind === 'topic' && activeTopicRuns.get(wd.entityId)?.dispatchId === wd.dispatchId)
      || (wd.kind === 'build' && activeBuilds.get(wd.entityId)?.dispatchId === wd.dispatchId)
      || (wd.kind === 'review' && activeReviews.get(wd.entityId)?.dispatchId === wd.dispatchId)
  }

  // The independent read-only plan critique run (#255 OPT-1 Slice 3) this terminal event belongs to, or null. Checked
  // synchronously: any other terminal event must reach its build, review or topic settlement without yielding first.
  function ownedPlanCritique(sessionId, runId) {
    if (!sessionId || !activePlanCritiques.has(sessionId)) return null
    const critique = activePlanCritiques.get(sessionId)
    return (!critique.runId || !runId || critique.runId === runId) ? critique : null
  }

  // Settle a plan critique run that ownedPlanCritique returned for this event.
  async function settlePlanCritique({ critique, sessionId, runId, data, isCompleted, isStopped }) {
    activePlanCritiques.delete(sessionId)
    try {
      if (isCompleted) {
        const rawReply = readLastAssistantReply(sessionId)
        const critiqueText = String(rawReply || '').trim() || '独立方案批判已完成（未输出正文）。'
        const now = clock()
        const card = db.getCard(critique.cardId)
        const todo = db.getTodo(critique.todoId)
        const header = `【独立方案批判 · ${critique.reviewerName}】\n${critiqueText}`
        if (todo) {
          db.appendTodoChat(todo.id, { role: 'assistant', text: header, src: 'critique', runId })
          db.appendTodoTimeline(todo.id, `独立方案批判（Critique · ${critique.reviewerName}）已完成`)
        }
        if (critique.topicId && card) {
          const msg = db.appendTopicMessage(critique.topicId, {
            role: 'assistant',
            content: `[card:${card.id} r${Number(card.revision || 1)} · ${card.title}]\n${header}`,
            meta: {
              cardId: card.id,
              cardKind: 'plan',
              cardThread: true,
              cardCritique: true,
              critiqueReviewer: critique.reviewerName,
            },
          })
          emit('core.topic.message', { topicId: critique.topicId, message: msg })
        }
        if (card && (card.status === 'open' || card.status === 'put_aside')) {
          const nextBody = appendPlanCritiqueSection(card.body, critiqueText, critique.reviewerName)
          const liveFacts = todo ? await buildHostDeliverySnapshotForTodo(todo) : card.facts
          const revised = db.reviseCard(
            card.id,
            { body: nextBody, facts: liveFacts },
            { actor: 'reviewer', reason: 'plan_critique', reopenIfPutAside: false, now },
          )
          db.recordCardObservation({
            cardId: revised.id,
            eventKind: 'critique_completed',
            actor: 'reviewer',
            payload: { reviewerAgentId: critique.reviewerAgentId, reviewerName: critique.reviewerName, chars: critiqueText.length },
            at: now,
          })
          emit('core.card.revised', { card: enrichCardForRead(revised), trigger: 'plan_critique' })
        }
      } else {
        const errNote = isStopped ? '独立方案批判已中止' : `独立方案批判失败：${String(data.error || '审查会话异常结束')}`
        if (critique.todoId && db.getTodo(critique.todoId)) {
          db.appendTodoTimeline(critique.todoId, errNote)
        }
        const card = db.getCard(critique.cardId)
        if (critique.topicId && card) {
          const msg = db.appendTopicMessage(critique.topicId, {
            role: 'system',
            content: `[card:${card.id} r${Number(card.revision || 1)} · ${card.title}]\n${errNote}`,
            meta: { cardId: card.id, cardKind: 'plan', cardThread: true, cardCritique: true },
          })
          emit('core.topic.message', { topicId: critique.topicId, message: msg })
        }
      }
    } catch (err) {
      log?.warn?.('[core] plan critique settlement failed', { cardId: critique.cardId, error: String(err?.message || err) })
    } finally {
      try { runtime?.remove?.(sessionId) } catch {}
    }
  }

  return {
    observeSessionActivity, recordModelApplied, recordUsageUpdated, holdForUnconfirmedStop, watchdogOwnsStop,
    ownedPlanCritique, settlePlanCritique,
  }
}
