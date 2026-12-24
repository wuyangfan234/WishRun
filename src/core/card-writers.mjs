// Create and revise declarative cards. Settlement callers supply eventsToEmit for delivery after commit.
import {
  buildAutoDeliveryCardSpec,
  buildAutoMergedSummaryCardSpec,
  buildAutoPlanCardSpec,
  buildCompatQuestionFromCard,
  cardForbiddenError,
  cardNotFoundError,
  cardSchemaError,
  mergeAutoVisualEvidence,
  normalizeCardEvidence,
  normalizeCardInput,
} from './cards.mjs'
import { isTerminalPhase } from './state-machine.mjs'

export function createCardWriters({
  db,
  clock,
  emit,
  assertCardEvidenceScope,
  discoverCardAutoVisualImages,
  enrichCardForRead,
  buildHostDeliverySnapshotSync,
  buildHostDeliverySnapshotForTodo,
}) {
  const CARD_CREATOR_ROLES = Object.freeze(new Set(['user', 'chief', 'system', 'worker']))

  async function createCard({
    cardId = '',
    lifecycleId = '',
    kind = 'decision',
    projectId = '',
    topicId = '',
    todoId = '',
    title = '',
    summary = '',
    why = '',
    body = '',
    recommendation = '',
    options = undefined,
    questions = undefined,
    evidence = undefined,
    risk = undefined,
    actions = undefined,
    afterSteps = undefined,
    after_steps = undefined,
    facts = undefined,
    caller = '',
    callerAgentId = '',
    callerSessionId = '',
    reason = '',
    ...rest
  } = {}) {
    const role = String(caller || '').trim().toLowerCase()
    if (!CARD_CREATOR_ROLES.has(role)) {
      throw cardForbiddenError(`权限不足：角色 "${role || 'unknown'}" 无权创建或修订声明式卡片`)
    }
    const rawTodoId = String(todoId || '').trim()
    const rawTopicId = String(topicId || '').trim()
    const rawProjectId = String(projectId || '').trim()

    let resolvedTodo = null
    let resolvedTopic = null
    let resolvedProjectId = rawProjectId
    let resolvedTopicId = rawTopicId
    let resolvedTodoId = rawTodoId

    if (rawTodoId) {
      resolvedTodo = db.getTodo(rawTodoId)
      if (!resolvedTodo) throw Object.assign(new Error(`Todo not found: ${rawTodoId}`), { status: 404 })
      if (rawProjectId && rawProjectId !== resolvedTodo.projectId) {
        throw cardForbiddenError('卡片 projectId 与目标任务卡所属项目不一致')
      }
      resolvedProjectId = resolvedTodo.projectId
      if (rawTopicId && resolvedTodo.topicId && rawTopicId !== resolvedTodo.topicId) {
        throw cardForbiddenError('卡片 topicId 与目标任务卡所属话题不一致')
      }
      resolvedTopicId = rawTopicId || resolvedTodo.topicId || ''
    } else if (rawTopicId) {
      resolvedTopic = db.getTopic(rawTopicId)
      if (!resolvedTopic) throw Object.assign(new Error(`Topic not found: ${rawTopicId}`), { status: 404 })
      if (rawProjectId && resolvedTopic.projectId && rawProjectId !== resolvedTopic.projectId) {
        throw cardForbiddenError('卡片 projectId 与目标话题所属项目不一致')
      }
      resolvedProjectId = resolvedTopic.projectId || rawProjectId
    } else if (rawProjectId) {
      const proj = db.getProject(rawProjectId)
      if (!proj) throw Object.assign(new Error(`Project not found: ${rawProjectId}`), { status: 404 })
    } else {
      throw cardSchemaError('创建声明式卡片必须绑定 todoId、topicId 或 projectId 之一')
    }

    const normalized = normalizeCardInput({
      kind,
      title,
      summary,
      why,
      body,
      recommendation,
      options,
      questions,
      evidence,
      risk,
      actions,
      afterSteps: afterSteps ?? after_steps,
      facts,
      ...rest,
    }, { defaultProjectId: resolvedProjectId, defaultTodoId: resolvedTodoId, rejectCallerFacts: true })

    if (role === 'worker' && (normalized.kind !== 'decision' || !resolvedTodo)) {
      throw cardForbiddenError('权限不足：任务卡执行会话仅可为本卡发起 decision 卡片')
    }
    if ((normalized.kind === 'delivery' || normalized.kind === 'plan') && !resolvedTodo) {
      throw cardSchemaError(`${normalized.kind} 卡片必须绑定已存在的 todoId`)
    }

    const targetCardId = String(cardId || '').trim()
    const targetLifecycleId = String(lifecycleId || '').trim()
    if (normalized.questions[0]?.options.some(o => o.confirmUi)) {
      throw cardForbiddenError('confirm_ui 仅允许主程在本卡构建中通过 ask_user 发起')
    }
    let existing = null
    if (targetCardId || targetLifecycleId) {
      const byCard = targetCardId ? db.getCard(targetCardId) : null
      const byLifecycle = targetLifecycleId ? db.getCardByLifecycleId(targetLifecycleId) : null
      if (targetCardId && !byCard) throw cardNotFoundError(targetCardId)
      if (targetLifecycleId && !byLifecycle) throw cardNotFoundError(targetLifecycleId)
      if (byCard && byLifecycle && byCard.id !== byLifecycle.id) {
        throw cardSchemaError('cardId 与 lifecycleId 指向不同卡片')
      }
      existing = byCard || byLifecycle
      if (String(existing.todoId || '') !== resolvedTodoId) {
        throw cardForbiddenError('禁止跨任务卡或跨目标修订已有卡片')
      }
      if (String(existing.topicId || '') !== resolvedTopicId) {
        throw cardForbiddenError('禁止跨话题或跨目标修订已有卡片')
      }
      if (String(existing.projectId || '') !== resolvedProjectId) {
        throw cardForbiddenError('禁止跨项目修订已有卡片')
      }
      if (existing.kind !== normalized.kind) {
        throw cardForbiddenError(`卡片类型不可修改（当前 ${existing.kind}）`)
      }
    }

    assertCardEvidenceScope(
      normalized.evidence,
      { projectId: resolvedProjectId, topicId: resolvedTopicId, todoId: resolvedTodoId },
      { excludeCardId: existing?.id || '' },
    )

    if (normalized.kind === 'decision' || normalized.kind === 'plan' || normalized.kind === 'delivery') {
      const resolvedProj = resolvedProjectId ? db.getProject(resolvedProjectId) : null
      const discovered = discoverCardAutoVisualImages({
        todo: resolvedTodo,
        project: resolvedProj,
        evidence: normalized.evidence,
        scope: { projectId: resolvedProjectId, topicId: resolvedTopicId, todoId: resolvedTodoId },
        excludeCardId: existing?.id || '',
      })
      if (discovered.length > 0) {
        const merged = mergeAutoVisualEvidence(normalized.evidence, discovered)
        if (merged.length !== normalized.evidence.length) {
          normalized.evidence = normalizeCardEvidence(merged, {
            defaultProjectId: resolvedProjectId,
            defaultTodoId: resolvedTodoId,
          })
        }
      }
    }

    let hostFacts = null
    if (resolvedTodo && (normalized.kind === 'delivery' || normalized.kind === 'plan' || normalized.kind === 'note')) {
      const pendingCard = !existing && normalized.evidence.length > 0
        ? [{ id: '__pending__', projectId: resolvedProjectId, evidence: normalized.evidence }]
        : []
      hostFacts = await buildHostDeliverySnapshotForTodo(resolvedTodo, { extraCards: pendingCard })
    }

    const saved = existing
      ? db.reviseCard(existing.id, { ...normalized, facts: hostFacts }, { actor: role, reason })
      : db.createCard({
          ...normalized,
          projectId: resolvedProjectId,
          topicId: resolvedTopicId,
          todoId: resolvedTodoId,
          authorRole: role,
          authorAgentId: String(callerAgentId || ''),
          authorSessionId: String(callerSessionId || ''),
          facts: hostFacts,
        })

    const enriched = enrichCardForRead(saved)
    emit(existing ? 'core.card.revised' : 'core.card.created', { card: enriched })
    return { ok: true, card: enriched, revised: Boolean(existing) }
  }

  /**
   * #346 The Wish Desk is the only place that submits an answer, so a question without a card can never be answered.
   * Writes the decision card of a kernel question (rework limit) or of one left by an older kernel, and returns it with
   * its `todo.question` / `topic.waiting` projection. Synchronous: a settlement runs it inside its own transaction.
   * `original` is the stored record a card was made from; the audit trail keeps it.
   */
  function createQuestionCardSync({ title, why, recommendation, body, options, questions, askedAt }, { projectId = '', topicId = '', todoId = '', original = null } = {}) {
    const card = db.createCard({
      ...normalizeCardInput({ kind: 'decision', title, why, recommendation, body, options, questions }, { defaultProjectId: projectId, defaultTodoId: todoId }),
      projectId,
      topicId,
      todoId,
      authorRole: 'system',
      original,
    })
    return {
      card: enrichCardForRead(card),
      question: buildCompatQuestionFromCard(card, { askedAt: Number(askedAt) || clock() }),
    }
  }

  function syncTodoDeliveryCardWithSnapshot(todo, project, snap, { trigger = 'sync', liveBinding = null, baseDrift = null, eventsToEmit = null, onDemand = false } = {}) {
    if (!todo || isTerminalPhase(todo.phase) || !snap) return null
    const existing = db.findActiveCard({ todoId: todo.id, kind: 'delivery' })
    // A card the kernel already put on the desk follows its gate, also one made on demand.
    const spec = buildAutoDeliveryCardSpec({ todo, project, snapshot: snap, onDemand: onDemand || existing?.authorRole === 'system' })
    if (!spec) return null

    const normalized = normalizeCardInput(spec, {
      defaultProjectId: todo.projectId || '',
      defaultTodoId: todo.id || '',
      rejectCallerFacts: true,
    })
    const nowTs = clock()

    if (existing) {
      const sameFacts = existing.facts?.snapshotOfferId === snap.snapshotOfferId
      const sameTitle = existing.title === normalized.title
      const sameActions = JSON.stringify(existing.actions || []) === JSON.stringify(normalized.actions || [])
      const sameEvidence = JSON.stringify(existing.evidence || []) === JSON.stringify(normalized.evidence || [])
      if (sameFacts && sameTitle && sameActions && sameEvidence) {
        return { ok: true, card: enrichCardForRead(existing), unchanged: true, revised: false }
      }
      const nextFacts = normalized.evidence.length > 0
        ? buildHostDeliverySnapshotSync(todo, {
            extraCards: [{ id: existing.id, projectId: todo.projectId || '', evidence: normalized.evidence }],
            liveBinding,
            baseDrift,
          })
        : snap
      const revised = db.reviseCard(
        existing.id,
        { ...normalized, facts: nextFacts },
        { actor: 'system', reason: trigger, reopenIfPutAside: true, now: nowTs },
      )
      const enriched = enrichCardForRead(revised)
      if (eventsToEmit) eventsToEmit.push({ type: 'core.card.revised', payload: { card: enriched, trigger } })
      else emit('core.card.revised', { card: enriched, trigger })
      return { ok: true, card: enriched, unchanged: false, revised: true }
    }

    const finalFacts = normalized.evidence.length > 0
      ? buildHostDeliverySnapshotSync(todo, {
          extraCards: [{ id: '__auto_delivery__', projectId: todo.projectId || '', evidence: normalized.evidence }],
          liveBinding,
          baseDrift,
        })
      : snap
    const created = db.createCard({
      ...normalized,
      projectId: todo.projectId || '',
      topicId: todo.topicId || '',
      todoId: todo.id,
      authorRole: 'system',
      facts: finalFacts,
      createdAt: nowTs,
    })
    const enriched = enrichCardForRead(created)
    if (eventsToEmit) eventsToEmit.push({ type: 'core.card.created', payload: { card: enriched, trigger } })
    else emit('core.card.created', { card: enriched, trigger })
    return { ok: true, card: enriched, unchanged: false, revised: false }
  }

  /**
   * #255 (OPT-1 Slice 3 + D3A): Automatically synthesizes or revises a pending-approval `delivery` card
   * for tasks requiring human sign-off (UI confirmation, manual merge / confirmUnreviewedMerge, or deploy redline).
   */
  async function syncTodoDeliveryCard(todoId, { trigger = 'sync', snapshot = null, liveBinding = undefined, baseDrift = undefined, onDemand = false } = {}) {
    const tid = String(todoId || '').trim()
    if (!tid) return null
    const todo = db.getTodo(tid)
    if (!todo || isTerminalPhase(todo.phase)) return null
    const project = db.getProject(todo.projectId)
    const snap = snapshot || await buildHostDeliverySnapshotForTodo(todo, { liveBinding, baseDrift })
    const resolvedBinding = liveBinding !== undefined ? liveBinding : (snap.diff?.headSha ? { headSha: snap.diff.headSha, clean: snap.diff.worktreeClean !== false, dirtyFiles: snap.diff.dirtyFiles || [] } : null)
    const resolvedDrift = baseDrift !== undefined ? baseDrift : (snap.diff?.baseDrift || null)
    return syncTodoDeliveryCardWithSnapshot(todo, project, snap, { trigger, liveBinding: resolvedBinding, baseDrift: resolvedDrift, onDemand })
  }

  /**
   * #255 (OPT-1 Slice 3 + D3A): Generates a non-blocking read-only `note` result summary card
   * after `autoMergeAfterReview` merges/completes a backend (or already UI-confirmed) card.
   */
  function createAutoMergedSummaryCardSync(todoId, { mergeRes = null, eventsToEmit = null } = {}) {
    const tid = String(todoId || '').trim()
    if (!tid) return null
    const todo = db.getTodo(tid)
    if (!todo || todo.phase !== 'done') return null
    const project = db.getProject(todo.projectId)
    const mergeSha = String(mergeRes?.mergeCommitSha || todo.mergeCommitSha || '')
    const existingNotes = db.listCards({ todoId: todo.id, kind: 'note', includeClosed: true, includeArchived: true, limit: 20 }).cards
    const dup = existingNotes.find(c => {
      if (mergeSha) return String(c.facts?.todo?.mergeCommitSha || '') === mergeSha
      return c.facts?.deliveryState?.reasons?.includes('completed') && Number(c.createdAt || 0) >= Number(todo.updatedAt || 0) - 5000
    })
    if (dup) return { ok: true, card: enrichCardForRead(dup), unchanged: true }

    const snap = buildHostDeliverySnapshotSync(todo, { liveBinding: null, baseDrift: null })
    const spec = buildAutoMergedSummaryCardSpec({ todo, project, snapshot: snap, mergeRes })
    if (!spec) return null
    const normalized = normalizeCardInput(spec, {
      defaultProjectId: todo.projectId || '',
      defaultTodoId: todo.id || '',
      rejectCallerFacts: true,
    })
    const created = db.createCard({
      ...normalized,
      projectId: todo.projectId || '',
      topicId: todo.topicId || '',
      todoId: todo.id,
      authorRole: 'system',
      facts: snap,
      createdAt: clock(),
    })
    const enriched = enrichCardForRead(created)
    if (eventsToEmit) eventsToEmit.push({ type: 'core.card.created', payload: { card: enriched, trigger: 'auto_merged_summary' } })
    else emit('core.card.created', { card: enriched, trigger: 'auto_merged_summary' })
    return { ok: true, card: enriched, unchanged: false }
  }

  async function createAutoMergedSummaryCard(todoId, { mergeRes = null } = {}) {
    return createAutoMergedSummaryCardSync(todoId, { mergeRes })
  }

  /**
   * #255 (OPT-1 Slice 3): Automatically synthesizes or revises a `plan` card on the deck when `PLAN_READY` fires.
   */
  function syncTodoPlanCardSync(todoId, { trigger = 'plan_ready', liveBinding = null, baseDrift = null, eventsToEmit = null } = {}) {
    const tid = String(todoId || '').trim()
    if (!tid) return null
    const todo = db.getTodo(tid)
    if (!todo || todo.phase !== 'confirm' || !todo.plan) return null
    const project = db.getProject(todo.projectId)
    const snap = buildHostDeliverySnapshotSync(todo, { liveBinding, baseDrift })
    const spec = buildAutoPlanCardSpec({ todo, project, snapshot: snap })
    if (!spec) return null
    const normalized = normalizeCardInput(spec, {
      defaultProjectId: todo.projectId || '',
      defaultTodoId: todo.id || '',
      rejectCallerFacts: true,
    })
    const existing = db.findActiveCard({ todoId: todo.id, kind: 'plan' })
    const nowTs = clock()

    if (existing) {
      const sameFacts = existing.facts?.snapshotOfferId === snap.snapshotOfferId
      const sameTitle = existing.title === normalized.title
      const sameBody = existing.body === normalized.body
      const sameActions = JSON.stringify(existing.actions || []) === JSON.stringify(normalized.actions || [])
      const sameEvidence = JSON.stringify(existing.evidence || []) === JSON.stringify(normalized.evidence || [])
      if (trigger === 'document_saved' && sameTitle && sameBody && sameActions && sameEvidence) {
        return { ok: true, card: enrichCardForRead(existing), unchanged: true, revised: false }
      }
      const nextFacts = normalized.evidence.length > 0
        ? buildHostDeliverySnapshotSync(todo, {
            extraCards: [{ id: existing.id, projectId: todo.projectId || '', evidence: normalized.evidence }],
            liveBinding,
            baseDrift,
          })
        : snap
      const revised = db.reviseCard(
        existing.id,
        { ...normalized, facts: nextFacts },
        { actor: 'system', reason: trigger, reopenIfPutAside: true, now: nowTs },
      )
      const enriched = enrichCardForRead(revised)
      if (eventsToEmit) eventsToEmit.push({ type: 'core.card.revised', payload: { card: enriched, trigger } })
      else emit('core.card.revised', { card: enriched, trigger })
      return { ok: true, card: enriched, unchanged: false, revised: true }
    }

    const finalFacts = normalized.evidence.length > 0
      ? buildHostDeliverySnapshotSync(todo, {
          extraCards: [{ id: '__auto_plan__', projectId: todo.projectId || '', evidence: normalized.evidence }],
          liveBinding,
          baseDrift,
        })
      : snap
    const created = db.createCard({
      ...normalized,
      projectId: todo.projectId || '',
      topicId: todo.topicId || '',
      todoId: todo.id,
      authorRole: 'system',
      facts: finalFacts,
      createdAt: nowTs,
    })
    const enriched = enrichCardForRead(created)
    if (eventsToEmit) eventsToEmit.push({ type: 'core.card.created', payload: { card: enriched, trigger } })
    else emit('core.card.created', { card: enriched, trigger })
    return { ok: true, card: enriched, unchanged: false, revised: false }
  }

  async function syncTodoPlanCard(todoId, { trigger = 'plan_ready' } = {}) {
    return syncTodoPlanCardSync(todoId, { trigger })
  }

  return {
    createCard,
    createQuestionCardSync,
    syncTodoDeliveryCardWithSnapshot,
    syncTodoDeliveryCard,
    createAutoMergedSummaryCardSync,
    createAutoMergedSummaryCard,
    syncTodoPlanCardSync,
    syncTodoPlanCard,
  }
}
