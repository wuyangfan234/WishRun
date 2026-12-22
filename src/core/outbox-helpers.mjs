// Terminal settlement helpers shared by live events, explicit flushes and startup replay.
// The orchestrator owns the running tables, serialization chains and retry timer.
import { isTerminalPhase } from './state-machine.mjs'

export function isSqliteLockError(err) {
  const msg = String(err?.message || err || '')
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
}

export function topicOwnsSession(topic, sessionId) {
  const sid = String(sessionId || '').trim()
  if (!topic || !sid) return false
  if (topic.sessionId === sid) return true
  const execSessions = topic.executorSessions && typeof topic.executorSessions === 'object' ? topic.executorSessions : {}
  return Object.values(execSessions).includes(sid)
}

function inferTodoOutboxStage(entry) {
  const explicit = String(entry?.payload?.stage || '').trim()
  if (explicit === 'build' || explicit === 'review' || explicit === 'merge') return explicit
  const kind = String(entry?.terminalKind || '')
  if (kind === 'merge_completed' || kind === 'merge_failed' || kind === 'complete_completed') return 'merge'
  return 'build'
}

export function createOutboxHelpers({
  db, runtime, clock, emit, log, scheduleOutboxRetry,
  activeTopicRuns, stoppingTopics, sessionEventChains, settledRuns, outboxConflicts, outboxHeldByStop,
  pendingBuildGateCache, pendingReviewNudges,
}) {
  function serializeSessionEvent(key, fn) {
    const k = String(key || '__global__')
    const prev = sessionEventChains.get(k) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    const tracked = next.then(() => {}, () => {}).finally(() => {
      if (sessionEventChains.get(k) === tracked) sessionEventChains.delete(k)
    })
    sessionEventChains.set(k, tracked)
    return next
  }

  function serializeTodoSettlement(todoId, fn) {
    return serializeSessionEvent(`todo:${String(todoId || '__global__')}`, fn)
  }

  // A buffered terminal is not yet durable in kernel.sqlite. Never apply it to the core DB.
  function readDurableOutbox(rid, outbox) {
    let authOutbox = outbox || (rid ? runtime?.getOutboxEntry?.(rid) : null)
    if (authOutbox?.buffered && rid) {
      try { runtime?.flushPendingCommits?.() } catch {}
      authOutbox = runtime?.getOutboxEntry?.(rid) || authOutbox
      if (authOutbox?.buffered) {
        settledRuns.delete(rid)
        scheduleOutboxRetry()
        return { deferred: true, locked: true, terminalKind: authOutbox.terminalKind, error: 'kernel commit pending (database is locked)' }
      }
    }
    return { authOutbox }
  }

  function readRunSettlement(rid, { sessionId, outbox, active, liveEvent }) {
    const source = readDurableOutbox(rid, outbox)
    if (source.deferred) return source
    const { authOutbox } = source
    const authRun = rid ? runtime?.getRun?.(rid) : null
    const payload = authOutbox?.payload && typeof authOutbox.payload === 'object' ? authOutbox.payload : {}
    const sid = String(authRun?.sessionId || sessionId || authOutbox?.sessionId || active?.sessionId || '')

    // Authoritative terminal kind: never downgrade a kernel-committed `completed` to failed/stopped.
    let terminalKind = String(authOutbox?.terminalKind || '')
    if (!terminalKind) {
      if (authRun?.status === 'completed' || liveEvent?.__terminalKind === 'completed') terminalKind = 'completed'
      else if (authRun?.status === 'stopped' || liveEvent?.__terminalKind === 'stopped') terminalKind = 'stopped'
      else if (authRun?.status === 'failed' || liveEvent?.__terminalKind === 'failed') terminalKind = 'failed'
    }
    if (authRun?.status === 'completed' || authOutbox?.terminalKind === 'completed') {
      terminalKind = 'completed'
    }
    if (!terminalKind) return { skipped: true }
    return { authOutbox, authRun, payload, sid, terminalKind }
  }

  function hasTopicStopIntent(topicId, { stopIntentOverride, active, payload, authRun, liveEvent }) {
    return Boolean(
      stopIntentOverride
      || payload.stopIntent
      || authRun?.stopIntent
      || liveEvent?.stop_intent
      || (active && stoppingTopics.get(topicId)?.dispatchId === active.dispatchId),
    )
  }

  // A late topic stop still needs its queue pause committed, even after the reply was applied.
  function acknowledgeAppliedOutbox(entry) {
    const already = db.getAppliedSettlement(entry.runId)
    if (!already || (entry.topicId && entry.payload?.stopIntent && !already.result?.stopIntentApplied)) return null
    try { runtime.markOutboxApplied?.(entry.runId, already.appliedAt) } catch {}
    return already
  }

  function recordOutboxConflict(entry, ownership) {
    const conflictInfo = entry.topicId
      ? {
          runId: entry.runId,
          sessionId: ownership.sessionId || entry.sessionId,
          reason: ownership.reason,
          candidateTopicIds: ownership.candidateTopicIds || [],
          detectedAt: clock(),
        }
      : {
          runId: entry.runId,
          sessionId: ownership.sessionId || entry.sessionId || '',
          todoId: entry.todoId,
          stage: ownership.stage,
          reason: ownership.reason,
          candidateTodoIds: ownership.candidateTodoIds || [entry.todoId],
          detectedAt: clock(),
        }
    outboxConflicts.set(entry.runId, conflictInfo)
    return conflictInfo
  }

  function recordSupersededOutbox(entry, ownership, at) {
    db.recordAppliedSettlement({
      runId: entry.runId,
      sessionId: ownership.sessionId || '',
      topicId: ownership.owner?.topicId || '',
      todoId: entry.todoId,
      terminalKind: entry.terminalKind,
      result: { stage: ownership.stage, superseded: true, reason: ownership.reason },
      appliedAt: at,
    })
    settledRuns.add(entry.runId)
    try { runtime.markOutboxApplied?.(entry.runId, at) } catch {}
  }

  function pendingOutboxStop(entry, ownership) {
    if (!entry.topicId) {
      if (ownership.stage !== 'build' && ownership.stage !== 'review') return false
      if (!ownership.sessionId) return false
    }
    return (entry.terminalKind === 'stopped' || entry.terminalKind === 'failed')
      && runtime?.pendingCancellation?.(ownership.sessionId)
  }

  // One continuation per run, even when a live retry races the boot-time stop listener.
  function retryAfterStop(entry, pendingCancel, replay, warning) {
    if (outboxHeldByStop.has(entry.runId)) return
    outboxHeldByStop.add(entry.runId)
    pendingCancel.then(() => {
      outboxHeldByStop.delete(entry.runId)
      return replay()
    }).catch(err => log?.warn?.(warning, err))
  }

  // Read the receipt inside the same synchronous transaction as all writes. Only a lock
  // failure is retryable here. Acknowledgement and event delivery stay outside the transaction.
  function withSettlementTransaction(name, context, apply) {
    const { runId, terminalKind } = context
    try {
      return db.withTransaction(name, () => apply(runId ? db.getAppliedSettlement(runId) : null))
    } catch (err) {
      if (!isSqliteLockError(err)) throw err
      if (runId) settledRuns.delete(runId)
      const label = name === 'topic_settlement' ? 'topic' : 'todo merge'
      log?.warn?.(`[core] ${label} settlement deferred (database locked)`, { ...context, error: String(err?.message || err) })
      scheduleOutboxRetry()
      return { deferred: true, locked: true, terminalKind, error: String(err?.message || err) }
    }
  }

  function rememberSettledRun(rid) {
    settledRuns.add(rid)
    if (settledRuns.size > 5000) settledRuns.delete(settledRuns.values().next().value)
  }

  function stampSettlement(rid, appliedAt, stage) {
    if (!rid) return
    outboxConflicts.delete(rid)
    outboxHeldByStop.delete(rid)
    if (stage === 'review') pendingReviewNudges.delete(rid)
    rememberSettledRun(rid)
    if (stage === 'build') pendingBuildGateCache.delete(rid)
    try {
      runtime?.markOutboxApplied?.(rid, appliedAt)
    } catch (err) {
      const suffix = stage === 'topic' ? '' : ` (${stage})`
      log?.warn?.(`[core] markOutboxApplied deferred${suffix}`, { runId: rid, error: String(err?.message || err) })
      scheduleOutboxRetry()
    }
  }

  function emitCollectedEvents(eventsToEmit) {
    for (const ev of eventsToEmit) {
      if (ev.afterCommit) {
        try { ev.afterCommit() } catch {}
      }
      if (ev.type) emit(ev.type, ev.payload)
    }
  }

  function recordSupersededCardRun(run, todoId, extraResult = {}) {
    const rid = String(run?.runId || '').trim()
    if (!rid) return false
    const at = clock()
    try {
      db.recordAppliedSettlement({
        runId: rid,
        sessionId: String(run?.sessionId || ''),
        topicId: '',
        todoId: String(todoId || ''),
        terminalKind: 'stopped',
        result: { superseded: true, ...extraResult },
        appliedAt: at,
      })
      rememberSettledRun(rid)
      try { runtime?.markOutboxApplied?.(rid, at) } catch {}
      return true
    } catch {
      return false
    }
  }

  function hasPendingTopicOutbox(topicId = '', sessionId = '') {
    if (!runtime || typeof runtime.listPendingOutbox !== 'function') return false
    const tid = String(topicId || '')
    const sid = String(sessionId || '')
    const pending = runtime.listPendingOutbox({ ...(tid ? { topicId: tid } : {}), ...(sid ? { sessionId: sid } : {}) })
    for (const entry of pending) {
      if (!entry.topicId && !tid) continue
      const targetTopicId = tid || entry.topicId
      // Live in-flight runs that are still awaiting #130 confirmation or diagnosis are tracked by activeTopicRuns.
      const live = targetTopicId ? activeTopicRuns.get(targetTopicId) : null
      if (live && live.runId === entry.runId && !entry.payload?.stopIntent) continue
      return true
    }
    return false
  }

  function hasPendingTodoOutbox(todoId = '', sessionId = '') {
    if (!runtime || typeof runtime.listPendingOutbox !== 'function') return false
    const tdId = String(todoId || '').trim()
    const sid = String(sessionId || '').trim()
    const pending = runtime.listPendingOutbox({ ...(tdId ? { todoId: tdId } : {}), ...(sid ? { sessionId: sid } : {}) })
    for (const entry of pending) {
      if (!entry.todoId || entry.topicId) continue
      if (tdId && entry.todoId !== tdId) continue
      try {
        if (db.hasAppliedSettlement(entry.runId)) continue
      } catch {}
      return true
    }
    return false
  }

  // Verify outbox ownership strictly against kernel.sqlite runs.session_id, topic_id, diagnosis & stop markers.
  // Cross-session references (e.g. a pinned topic pointing to another session's runId) are rejected; ambiguous
  // same-session duplicate references are held in outboxConflicts until resolved.
  function resolveTopicOutboxOwner(entry) {
    const authRun = runtime?.getRun?.(entry.runId) || null
    if (authRun?.sessionId && entry.sessionId && authRun.sessionId !== entry.sessionId) {
      return {
        conflict: true,
        reason: 'session_id_mismatch',
        runId: entry.runId,
        sessionId: authRun.sessionId,
        outboxSessionId: entry.sessionId,
        candidateTopicIds: entry.topicId ? [entry.topicId] : [],
      }
    }
    const authSessionId = String(authRun?.sessionId || entry.sessionId || '').trim()
    const allTopics = db.listTopics({ includeArchived: true })
    const sessionOwners = authSessionId ? allTopics.filter(t => topicOwnsSession(t, authSessionId)) : []
    const foreignRefs = allTopics.filter(t => t.activeRunId === entry.runId && !topicOwnsSession(t, authSessionId))

    if (sessionOwners.length === 0) {
      if (entry.topicId && !db.getTopic(entry.topicId)) {
        return { missing: true, topicId: entry.topicId, sessionId: authSessionId, foreignRefs }
      }
      return {
        conflict: true,
        reason: 'no_matching_session_owner',
        runId: entry.runId,
        sessionId: authSessionId,
        candidateTopicIds: entry.topicId ? [entry.topicId] : [],
      }
    }
    if (sessionOwners.length === 1) {
      const owner = sessionOwners[0]
      if (entry.topicId && entry.topicId !== owner.id) {
        return {
          conflict: true,
          reason: 'topic_session_mismatch',
          runId: entry.runId,
          sessionId: authSessionId,
          candidateTopicIds: [entry.topicId, owner.id],
        }
      }
      return { owner, sessionId: authSessionId, foreignRefs }
    }
    // Same-session duplicate reference: multiple topics share authSessionId.
    // Hold whenever ownership is ambiguous (multiple active claims, missing/disputed topicId, or pause/diagnosis conflict).
    const activeClaimants = sessionOwners.filter(t => t.activeRunId === entry.runId || t.running)
    const explicitOwner = entry.topicId ? sessionOwners.find(t => t.id === entry.topicId) : null
    const hasCompetingClaim = activeClaimants.some(t => !explicitOwner || t.id !== explicitOwner.id)
    const hasStopOrPauseRisk = Boolean(entry.payload?.stopIntent || entry.payload?.diagnosing || sessionOwners.some(t => t.queuePaused))
    if (!explicitOwner || hasCompetingClaim || hasStopOrPauseRisk) {
      return {
        conflict: true,
        reason: 'duplicate_session_owners',
        runId: entry.runId,
        sessionId: authSessionId,
        candidateTopicIds: sessionOwners.map(t => t.id),
      }
    }
    return { owner: explicitOwner, sessionId: authSessionId, foreignRefs }
  }

  // Verify task-card outbox ownership strictly against kernel.sqlite runs.session_id/todo_id and current card bindings.
  function resolveTodoOutboxOwner(entry) {
    const stage = inferTodoOutboxStage(entry)
    const entryTodoId = String(entry?.todoId || '').trim()
    if (!entryTodoId) {
      return { conflict: true, reason: 'missing_todo_id', runId: entry.runId, sessionId: entry.sessionId || '', stage }
    }

    if (stage === 'merge') {
      const payloadTodoId = String(entry.payload?.todoId || '').trim()
      if (payloadTodoId && payloadTodoId !== entryTodoId) {
        return {
          conflict: true,
          reason: 'todo_id_mismatch',
          runId: entry.runId,
          sessionId: '',
          stage,
          candidateTodoIds: [entryTodoId, payloadTodoId],
        }
      }
      const todo = db.getTodo(entryTodoId)
      if (!todo) return { missing: true, todoId: entryTodoId, sessionId: '', stage }
      if (
        entry.terminalKind === 'merge_completed'
        && todo.mergeCommitSha
        && entry.payload?.mergeCommitSha
        && todo.mergeCommitSha !== entry.payload.mergeCommitSha
      ) {
        return {
          conflict: true,
          reason: 'merge_sha_mismatch',
          runId: entry.runId,
          sessionId: '',
          stage,
          candidateTodoIds: [todo.id],
        }
      }
      if (entry.terminalKind === 'merge_failed' && isTerminalPhase(todo.phase)) {
        return { superseded: true, reason: `todo_already_terminal:${todo.phase}`, owner: todo, sessionId: '', stage }
      }
      return { owner: todo, sessionId: '', stage }
    }

    const authRun = runtime?.getRun?.(entry.runId) || null
    if (authRun?.sessionId && entry.sessionId && authRun.sessionId !== entry.sessionId) {
      return {
        conflict: true,
        reason: 'session_id_mismatch',
        runId: entry.runId,
        sessionId: authRun.sessionId,
        outboxSessionId: entry.sessionId,
        stage,
        candidateTodoIds: [entryTodoId],
      }
    }
    if (authRun?.todoId && authRun.todoId !== entryTodoId) {
      return {
        conflict: true,
        reason: 'todo_id_mismatch',
        runId: entry.runId,
        sessionId: authRun.sessionId || entry.sessionId || '',
        stage,
        candidateTodoIds: [entryTodoId, authRun.todoId],
      }
    }
    const authSessionId = String(authRun?.sessionId || entry.sessionId || '').trim()
    const authTodoId = String(authRun?.todoId || entryTodoId).trim()
    const sessionOwners = authSessionId ? db.listTodosBySessionId(authSessionId) : []
    const foreignTodoOwners = sessionOwners.filter(t => t.id !== authTodoId)
    if (foreignTodoOwners.length > 0) {
      return {
        conflict: true,
        reason: 'cross_todo_session_mismatch',
        runId: entry.runId,
        sessionId: authSessionId,
        stage,
        candidateTodoIds: [...new Set([authTodoId, ...foreignTodoOwners.map(t => t.id)].filter(Boolean))],
      }
    }

    const todo = db.getTodo(authTodoId)
    if (!todo) return { missing: true, todoId: authTodoId, sessionId: authSessionId, stage }

    if (stage === 'review') {
      if (todo.reviewSessionId && authSessionId && todo.reviewSessionId !== authSessionId) {
        return { superseded: true, reason: 'review_session_replaced', owner: todo, sessionId: authSessionId, stage }
      }
      if (!todo.reviewSessionId && todo.phase === 'reviewing' && authSessionId) {
        return {
          conflict: true,
          reason: 'review_session_mismatch',
          runId: entry.runId,
          sessionId: authSessionId,
          stage,
          candidateTodoIds: [todo.id],
        }
      }
      if (todo.phase !== 'reviewing') {
        return { superseded: true, reason: `phase_changed:${todo.phase}`, owner: todo, sessionId: authSessionId, stage }
      }
      return { owner: todo, sessionId: authSessionId, stage }
    }

    // stage === 'build'
    if (todo.sessionId && authSessionId && todo.sessionId !== authSessionId) {
      return { superseded: true, reason: 'session_replaced', owner: todo, sessionId: authSessionId, stage }
    }
    if (!todo.sessionId && todo.phase === 'building' && authSessionId) {
      return {
        conflict: true,
        reason: 'build_session_mismatch',
        runId: entry.runId,
        sessionId: authSessionId,
        stage,
        candidateTodoIds: [todo.id],
      }
    }
    if (todo.phase !== 'building') {
      return { superseded: true, reason: `phase_changed:${todo.phase}`, owner: todo, sessionId: authSessionId, stage }
    }
    return { owner: todo, sessionId: authSessionId, stage }
  }

  // Authoritative terminal read: kernel.sqlite (outbox / runs) wins over stale topic-DB flags.
  function getTopicRunStatus(runId) {
    const rid = String(runId || '').trim()
    if (!rid) return null
    const authoritative = runtime?.getAuthoritativeRunState?.(rid) || null
    const applied = db.getAppliedSettlement(rid)
    const conflict = outboxConflicts.get(rid) || null
    if (!authoritative && !applied && !conflict) return null
    return {
      runId: rid,
      sessionId: authoritative?.sessionId || applied?.sessionId || conflict?.sessionId || '',
      topicId: authoritative?.topicId || applied?.topicId || '',
      status: authoritative?.status || applied?.terminalKind || '',
      terminalKind: authoritative?.terminalKind || applied?.terminalKind || '',
      stopIntent: Boolean(authoritative?.stopIntent || applied?.result?.stopIntentApplied),
      reply: authoritative?.reply || '',
      outboxPending: Boolean(authoritative?.outboxPending),
      applied: Boolean(applied),
      appliedAt: applied?.appliedAt || authoritative?.appliedAt || null,
      conflict,
      source: authoritative?.source || 'applied_settlements',
    }
  }

  // Authoritative terminal read for task-card runs (build / review / merge): kernel.sqlite wins over stale core-DB flags.
  function getTodoRunStatus(runId) {
    const rid = String(runId || '').trim()
    if (!rid) return null
    const authoritative = runtime?.getAuthoritativeRunState?.(rid) || null
    const applied = db.getAppliedSettlement(rid)
    const conflict = outboxConflicts.get(rid) || null
    if (!authoritative && !applied && !conflict) return null
    return {
      runId: rid,
      sessionId: authoritative?.sessionId || applied?.sessionId || conflict?.sessionId || '',
      todoId: authoritative?.todoId || applied?.todoId || conflict?.todoId || '',
      stage: authoritative?.stage || applied?.result?.stage || conflict?.stage || '',
      status: authoritative?.status || applied?.terminalKind || '',
      terminalKind: authoritative?.terminalKind || applied?.terminalKind || '',
      reply: authoritative?.reply || '',
      ...(authoritative?.mergeCommitSha || applied?.result?.mergeCommitSha
        ? { mergeCommitSha: authoritative?.mergeCommitSha || applied?.result?.mergeCommitSha }
        : {}),
      outboxPending: Boolean(authoritative?.outboxPending),
      applied: Boolean(applied),
      appliedAt: applied?.appliedAt || authoritative?.appliedAt || null,
      result: applied?.result || null,
      conflict,
      source: authoritative?.source || 'applied_settlements',
    }
  }

  return {
    serializeSessionEvent, serializeTodoSettlement, readDurableOutbox, readRunSettlement, hasTopicStopIntent,
    acknowledgeAppliedOutbox, pendingOutboxStop, retryAfterStop, withSettlementTransaction, stampSettlement,
    emitCollectedEvents, recordSupersededCardRun, recordOutboxConflict, recordSupersededOutbox,
    hasPendingTopicOutbox, hasPendingTodoOutbox,
    resolveTopicOutboxOwner, resolveTodoOutboxOwner, getTopicRunStatus, getTodoRunStatus,
  }
}
