// One topic queue per orchestrator. The running turns, stop intents and completed turns
// are the same maps used by settlement and failover, including after an outbox flush.
import { randomUUID } from 'node:crypto'
import { MAX_QUEUED_TEXT_CHARS, MAX_TOPIC_MESSAGE_CHARS, clampText } from './diff-budget.mjs'
import { topicWorkspace } from './project-setup.mjs'
import { distillProvisionalTitle, isDefaultTopicTitle } from './title-generator.mjs'

const MAX_COALESCED_WAKE_CHARS = MAX_QUEUED_TEXT_CHARS

export function collectMetaWakeIds(meta) {
  if (!meta || typeof meta !== 'object') return []
  const out = []
  if (meta.wakeId) out.push(String(meta.wakeId))
  if (Array.isArray(meta.wakeIds)) {
    for (const id of meta.wakeIds) if (id) out.push(String(id))
  }
  return [...new Set(out)]
}

function extractWakeEntries(item) {
  const meta = item?.meta || {}
  if (Array.isArray(meta.entries) && meta.entries.length) {
    return meta.entries.map(e => ({
      text: String(e?.text || ''),
      todoId: String(e?.todoId || ''),
      expectedPhase: String(e?.expectedPhase || ''),
      trigger: String(e?.trigger || ''),
      originRunId: String(e?.originRunId || ''),
      wakeId: String(e?.wakeId || ''),
      wakeKey: String(e?.wakeKey || ''),
    }))
  }
  return [{
    text: String(item?.text || ''),
    todoId: String(meta.todoId || ''),
    expectedPhase: String(meta.expectedPhase || ''),
    trigger: String(meta.trigger || ''),
    originRunId: String(meta.originRunId || ''),
    wakeId: String(meta.wakeId || ''),
    wakeKey: String(meta.wakeKey || ''),
  }]
}

// Only unfinished manual launches need a reservation. The payload stays in topic_queue and the
// runtime stores messageId in the very INSERT that accepts a turn, even on a brand-new session.
const HANDOFFS = 'topic_queue_handoffs'

function forgetHandoff(db, id) {
  const pending = db.getKv(HANDOFFS, {})
  delete pending[id]
  if (Object.keys(pending).length) db.setKv(HANDOFFS, pending)
  else db.deleteKv(HANDOFFS)
}

function commitTopicQueueBatch(db, topicId, batch, message, notice = null) {
  return db.withTransaction('topic_queue_handoff', () => {
    for (const item of batch) db.cancelTopicQueueItem(item.id)
    if (!message) return null
    const logged = db.appendTopicMessage(topicId, message)
    if (notice) db.appendTopicMessage(topicId, notice)
    if (message.id) forgetHandoff(db, batch[0].id)
    return logged
  })
}

// A missing run leaves the original row (including its position) ready for a later drain.
// Abandoned and interrupted runs were both accepted. Neither may go back to the model.
function recoverTopicQueueMessage(db, runtime, item, messageId) {
  const run = runtime.findTopicRunByMessageId(item.topicId, messageId)
  if (!run) {
    forgetHandoff(db, item.id)
    return null
  }
  const meta = { ...item.meta }
  delete meta.deferredChatLog
  // A crash immediately after runs INSERT can precede the running flag. In that case #63
  // has no slot to reset. Leave registered turns and any stop receipt to normal boot recovery.
  let notice
  if (run.status === 'abandoned' && !db.getTopic(item.topicId).running
    && !db.hasAppliedSettlement(run.id) && !runtime.getOutboxEntry(run.id)) {
    notice = {
      role: 'system', content: '内核在发送前中断，上一条指令已保留，未自动重发。',
      meta: {
        kind: 'run_interrupted', reason: 'kernel_restart', previousRunId: run.id,
        ...(meta.role === 'executor' ? { role: 'executor', agentId: meta.agentId } : {}),
      },
    }
  }
  return commitTopicQueueBatch(db, item.topicId, [item], {
    id: messageId, runId: run.id, role: 'user', content: item.text, meta,
  }, notice)
}

function reserveTopicQueueMessage(db, runtime, item) {
  const pending = db.getKv(HANDOFFS, {})
  const prior = pending[item.id]
  if (prior) {
    // A core write may also have rolled back without a restart. Never dispatch that turn again.
    const recovered = recoverTopicQueueMessage(db, runtime, item, prior.messageId)
    if (recovered) return { recovered }
  }
  const messageId = `tmsg-${randomUUID()}`
  pending[item.id] = { topicId: item.topicId, messageId }
  db.setKv(HANDOFFS, pending)
  return { messageId }
}

export function recoverTopicQueueHandoffs(db, runtime, errors) {
  if (!runtime?.findTopicRunByMessageId) return
  for (const [id, { topicId, messageId }] of Object.entries(db.getKv(HANDOFFS, {}))) {
    try {
      const item = db.listTopicQueue(topicId).find(row => row.id === id)
      if (item) recoverTopicQueueMessage(db, runtime, item, messageId)
      else forgetHandoff(db, id)
    } catch (err) {
      errors.push({ topicId, error: String(err?.message || err) })
    }
  }
}

export function createTopicQueue({
  db, runtime, workspaceDir, emit, isStopping,
  activeTopicRuns, stoppingTopics, lastCompletedTopicRunId,
  hasPendingTopicOutbox, flushPendingTopicOutbox, topicCompacting, topicStopPending, assertTopicStopConfirmed,
  assertNonChiefTopicExecutor, requireTopicExecutor, resolveMessageAttachments, launchTopicTurn, recordTopicFault,
}) {
  function wakeCarrier(wakeId) {
    for (const [topicId, run] of activeTopicRuns) {
      if (run.wakeId === wakeId || (Array.isArray(run.wakeIds) && run.wakeIds.includes(wakeId))) return topicId
    }
    return ''
  }

  // Carried wakes settle on completion, return to pending on failure, or drop on a manual stop.
  function releaseTopicRun(topicId, outcome) {
    const run = activeTopicRuns.get(topicId)
    activeTopicRuns.delete(topicId)
    const ids = collectMetaWakeIds(run)
    if (!ids.length) return
    const from = outcome === 'pending' ? ['delivered'] : ['pending', 'delivered']
    for (const wid of ids) db.updateWakeLog(wid, { status: outcome }, { from })
  }

  // A resend replaces a single queued copy. A coalesced row may still carry other live wakes.
  function cancelQueuedWakeCopy(topicId, wakeId) {
    for (const q of db.listTopicQueue(topicId)) {
      const qWakeIds = collectMetaWakeIds(q.meta)
      if (qWakeIds.length === 1 && qWakeIds[0] === wakeId) db.cancelTopicQueueItem(q.id)
    }
  }

  // A queued copy may outlive its ledger entry. Older notifications have no ledger ID.
  function matchesPendingWake(entry, topicId) {
    if (!entry.wakeId) return !entry.wakeKey
    const row = db.getWakeLog(entry.wakeId)
    if (row?.status !== 'pending' || row.topicId !== topicId) return false
    if (entry.wakeKey && row.wakeKey !== entry.wakeKey) return false
    if (entry.expectedPhase && row.phase !== entry.expectedPhase) return false
    // A minimal queue record may have only the topic and key, with no card or trigger fields.
    if (!row.todoId && !row.trigger && !row.phase) return true
    return row.todoId === (entry.todoId || '') && (!entry.trigger || row.trigger === entry.trigger)
  }

  function isObsoleteWakeEntry(entry, topicId) {
    if (!entry?.todoId) return false
    const curTodo = db.getTodo(entry.todoId)
    if (!curTodo) return true
    if (entry.expectedPhase && curTodo.phase !== entry.expectedPhase) return true
    if (entry.trigger === 'merged' && entry.originRunId && entry.originRunId === lastCompletedTopicRunId.get(topicId)) {
      return true
    }
    return false
  }

  function filterLiveWakeItem(item, topicId) {
    const meta = item?.meta
    if (!meta?.automatedWake) return item
    if (Array.isArray(meta.entries) && meta.entries.length) {
      const allEntries = extractWakeEntries(item)
      const live = []
      for (const e of allEntries) {
        if (!matchesPendingWake(e, topicId)) continue
        if (isObsoleteWakeEntry(e, topicId)) {
          if (e.wakeId) db.updateWakeLog(e.wakeId, { status: 'settled' }, { from: 'pending' })
        } else {
          live.push(e)
        }
      }
      if (!live.length) return null
      const liveWakeIds = [...new Set(live.map(e => e.wakeId).filter(Boolean))]
      const nextMeta = {
        ...meta,
        entries: live,
        coalescedCount: live.length,
        coalescedTodoIds: [...new Set(live.map(e => e.todoId).filter(Boolean))],
      }
      if (liveWakeIds.length) {
        nextMeta.wakeId = liveWakeIds[0]
        nextMeta.wakeIds = liveWakeIds
      } else {
        delete nextMeta.wakeId
        delete nextMeta.wakeIds
      }
      delete nextMeta.todoId
      delete nextMeta.expectedPhase
      delete nextMeta.trigger
      delete nextMeta.originRunId
      return {
        ...item,
        text: live.map(e => e.text).join('\n\n---\n').slice(0, MAX_COALESCED_WAKE_CHARS),
        meta: nextMeta,
      }
    }
    return matchesPendingWake(meta, topicId) && !isObsoleteWakeEntry(meta, topicId) ? item : null
  }

  function finishQueuedWakes(item, status) {
    for (const entry of extractWakeEntries(item)) {
      if (entry.wakeId && matchesPendingWake(entry, item.topicId)) db.updateWakeLog(entry.wakeId, { status }, { from: 'pending' })
    }
  }

  function dropAutomatedQueue(topicId) {
    const cleared = db.clearTopicQueue(topicId, { automatedOnly: true })
    for (const item of cleared.removed) finishQueuedWakes(item, 'dropped')
    return cleared
  }

  function updateTopicSettings(topicId, patch) {
    const topic = db.updateTopic(topicId, patch)
    if (topic && patch.autopilot !== undefined && !topic.autopilot) {
      const { remaining } = dropAutomatedQueue(topic.id)
      if (!remaining.length && topic.queuePaused) db.updateTopic(topic.id, { queuePaused: false })
    }
    emit('core.topic.updated', { topicId })
    return db.getTopic(topicId)
  }

  async function drainTopicQueue(topicId) {
    if (isStopping()) return null
    const stopState = stoppingTopics.get(topicId)
    if (stopState?.waiting) return null
    if (hasPendingTopicOutbox(topicId)) {
      await flushPendingTopicOutbox({ topicId, drainAfter: false })
      if (hasPendingTopicOutbox(topicId)) return null
    }
    if (isStopping() || activeTopicRuns.has(topicId) || stoppingTopics.has(topicId)) return null
    const topic = db.getTopic(topicId)
    if (!topic || topic.running || topic.queuePaused || topic.archived || topicCompacting(topic)) return null
    // #130: queued messages wait for an unconfirmed stop instead of going out on a fresh session.
    if (topicStopPending(topic)) return null
    // Peek first. An unavailable engine must leave the exact same rows, IDs and order for manual retry.
    const batch = []
    let messageId
    let size = 0
    for (const next of db.listTopicQueue(topicId)) {
      if (batch.length && !next.meta?.automatedWake) break
      if (next.meta?.automatedWake && !topic.autopilot) {
        finishQueuedWakes(next, 'dropped')
        db.cancelTopicQueueItem(next.id)
        continue
      }
      const live = filterLiveWakeItem(next, topicId)
      if (!live) {
        finishQueuedWakes(next, 'settled')
        db.cancelTopicQueueItem(next.id)
        continue
      }
      const added = live.text.length + (batch.length ? 6 : 0)
      if (batch.length && size + added > MAX_COALESCED_WAKE_CHARS) break
      // Manual turns occupy one row. Wakes have their own delivery ledger and can be filtered/combined.
      if (!live.meta?.automatedWake && live.meta?.deferredChatLog && runtime?.findTopicRunByMessageId) {
        const reserved = reserveTopicQueueMessage(db, runtime, live)
        if (reserved.recovered) {
          emit('core.topic.message', { topicId, message: reserved.recovered })
          continue
        }
        messageId = reserved.messageId
      }
      batch.push(live)
      size += added
      if (!live.meta?.automatedWake) break
    }
    if (!batch.length) return null
    const combinedText = batch.map(item => item.text).join('\n\n---\n')
    const combinedMeta = { ...batch[0].meta }
    const deferred = batch.some(item => item.meta?.deferredChatLog)
    delete combinedMeta.deferredChatLog
    if (batch.length > 1) {
      const entries = batch.flatMap(extractWakeEntries)
      const wakeIds = [...new Set(batch.flatMap(item => collectMetaWakeIds(item.meta)))]
      Object.assign(combinedMeta, {
        entries, coalesced: true, coalescedCount: entries.length,
        coalescedTodoIds: [...new Set(entries.map(e => e.todoId).filter(Boolean))],
        ...(wakeIds.length ? { wakeId: wakeIds[0], wakeIds } : {}),
      })
      delete combinedMeta.todoId
      delete combinedMeta.expectedPhase
      delete combinedMeta.trigger
      delete combinedMeta.originRunId
    }
    let launched
    try {
      launched = launchTopicTurn(topic, combinedText, { meta: combinedMeta, logged: !deferred, messageId })
    } catch (err) {
      if (messageId) {
        const accepted = recoverTopicQueueMessage(db, runtime, batch[0], messageId)
        if (accepted) {
          emit('core.topic.message', { topicId, message: accepted })
          return null
        }
      }
      db.updateTopic(topicId, { queuePaused: true })
      const reason = clampText(String(err?.message || err), 300)
      const message = db.appendTopicMessage(topicId, {
        role: 'system', content: `队列启动失败，待发消息已保留。请检查引擎后点击「继续发送」。${reason}`,
        meta: { kind: 'queue_launch_failed', ...(combinedMeta.role === 'executor' ? { role: 'executor', agentId: combinedMeta.agentId } : {}) },
      })
      recordTopicFault(topicId, { error: reason, errorCode: 'queue_launch_failed', messageId: message?.id })
      emit('core.topic.message', { topicId, message })
      return null
    }
    const message = commitTopicQueueBatch(db, topicId, batch, deferred ? {
      role: 'user', content: combinedText, meta: combinedMeta,
      ...(messageId ? { id: messageId, runId: launched.runId } : {}),
    } : null)
    if (message) {
      const liveRun = activeTopicRuns.get(topicId)
      if (liveRun && liveRun.messageId !== message.id) {
        liveRun.messageId = message.id
        runtime?.updateRunSettlementMeta?.(liveRun.runId, { messageId: message.id })
      }
      emit('core.topic.message', { topicId, message })
    }
    return launched
  }

  async function sendTopicMessage({ topicId, content, attachments = [], meta = {}, role = 'user', replyToWaiting = false, executorAgentId }, prepareWake) {
    const topic = db.getTopic(topicId)
    if (!topic) throw new Error(`Topic not found: ${topicId}`)
    const text = String(content || '').trim()
    const baseMeta = meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...meta } : {}
    const rawAttachments = Array.isArray(attachments) && attachments.length > 0
      ? attachments
      : (Array.isArray(baseMeta.attachments) ? baseMeta.attachments : [])
    // Strip any client-supplied meta.attachments before merging so forged paths/URLs never persist or reach Agent prompts
    delete baseMeta.attachments
    delete baseMeta.role
    delete baseMeta.agentId
    delete baseMeta.agentName
    delete baseMeta.baseDir
    delete baseMeta.stopReason
    delete baseMeta.provisionalTitle
    const ordinary = role === 'user' && (!meta?.role || meta.role === 'user') && !replyToWaiting
      && !baseMeta.automatedWake && !baseMeta.trigger && !baseMeta.scheduleId && !collectMetaWakeIds(baseMeta).length
    // An explicit chief executor is a bad request (400), checked before the executor-changed conflict (409).
    if (ordinary && executorAgentId) assertNonChiefTopicExecutor(db.getAgent(executorAgentId), topic)
    if (ordinary && executorAgentId !== undefined && executorAgentId !== topic.executorAgentId) {
      throw Object.assign(new Error('执行对象已变化，请确认后重新发送'), { status: 409 })
    }
    if (ordinary && topic.executorAgentId) {
      const agent = requireTopicExecutor(topic.executorAgentId, topic)
      Object.assign(baseMeta, { role: 'executor', agentId: agent.id, agentName: agent.name, baseDir: topicWorkspace(workspaceDir, topic.id) })
    }
    const resolvedAttachments = resolveMessageAttachments(rawAttachments)
    if (!text && resolvedAttachments.length === 0) throw new Error('消息内容不能为空')

    const mergedMeta = {
      ...baseMeta,
      ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
    }

    // #254: flush any previously lock-deferred settlement before deciding whether this send may launch or must queue.
    if (hasPendingTopicOutbox(topic.id)) {
      await flushPendingTopicOutbox({ topicId: topic.id, drainAfter: false })
    }
    const current = db.getTopic(topic.id)
    // Ledger attempts commit only after drift and outbox waits. No await before launch or enqueue below.
    if (prepareWake) {
      if (!current?.autopilot || current.archived || !matchesPendingWake(mergedMeta, topic.id)) return null
      if (!prepareWake()) return null
    }
    const freshTopic = current || topic
    // #130 + #254: with an unconfirmed stop or unapplied outbox on any of the topic's sessions a message queues.
    const mustQueue = activeTopicRuns.has(freshTopic.id) || freshTopic.running || freshTopic.queuePaused || stoppingTopics.has(freshTopic.id)
      || topicCompacting(freshTopic)
      || topicStopPending(freshTopic)
      || hasPendingTopicOutbox(freshTopic.id)
    if (mustQueue && !mergedMeta.automatedWake && text.length > MAX_TOPIC_MESSAGE_CHARS) {
      throw Object.assign(new Error(`排队消息超过 ${MAX_TOPIC_MESSAGE_CHARS} 字符，请分段发送或添加文档附件`), { status: 400 })
    }
    // A rejected send stays in the draft. Only accepted instructions may enter the cold-start history.
    const launched = mustQueue ? null : launchTopicTurn(freshTopic, text, { meta: mergedMeta, logged: false })

    // Local distill of the person's own typed words only (never wakes/schedules/replies), executor topics included: no Chief turn there renames them, and the Chief sees this title but no executor turn.
    if (ordinary && !mergedMeta.automatedWake && !freshTopic.isUserNamed && isDefaultTopicTitle(freshTopic.title)) {
      const provisional = distillProvisionalTitle(text)
      if (provisional && provisional !== freshTopic.title) {
        const renamed = db.updateTopic(topic.id, { title: provisional, isUserNamed: false })
        if (renamed) {
          // Persist provenance with this message, including when its delivery is queued.
          mergedMeta.provisionalTitle = { previous: freshTopic.title, generated: renamed.title }
          freshTopic.title = renamed.title
          emit('core.topic.updated', { topicId: topic.id, title: renamed.title })
        }
      }
    }

    if (mustQueue) {
      // Coalesce consecutive automated wakes (including ledgered wakes) strictly at the queue tail
      // without exceeding MAX_COALESCED_WAKE_CHARS and without leapfrogging any queued human turn.
      if (mergedMeta.automatedWake) {
        const queuedMeta = { ...mergedMeta, deferredChatLog: true }
        const pendingQueue = db.listTopicQueue(topic.id)
        const targetWake = pendingQueue.at(-1)
        const projectedLen = targetWake ? (String(targetWake.text || '').length + 6 + text.length) : Infinity
        if (targetWake && targetWake.meta?.automatedWake && projectedLen <= MAX_COALESCED_WAKE_CHARS) {
          const entries = [
            ...extractWakeEntries(targetWake),
            {
              text,
              todoId: String(queuedMeta.todoId || ''),
              expectedPhase: String(queuedMeta.expectedPhase || ''),
              trigger: String(queuedMeta.trigger || ''),
              originRunId: String(queuedMeta.originRunId || ''),
              wakeId: String(queuedMeta.wakeId || ''),
              wakeKey: String(queuedMeta.wakeKey || ''),
            },
          ]
          const nextIds = [...new Set(entries.map(e => e.todoId).filter(Boolean))]
          const nextWakeIds = [...new Set([...collectMetaWakeIds(targetWake.meta), ...collectMetaWakeIds(queuedMeta)])]
          const combinedText = entries.map(e => e.text).join('\n\n---\n')
          const combinedMeta = {
            ...targetWake.meta,
            automatedWake: true,
            deferredChatLog: true,
            entries,
            coalesced: true,
            coalescedCount: entries.length,
            coalescedTodoIds: nextIds,
            ...(nextWakeIds.length ? { wakeId: nextWakeIds[0], wakeIds: nextWakeIds } : {}),
          }
          delete combinedMeta.todoId
          delete combinedMeta.expectedPhase
          delete combinedMeta.trigger
          delete combinedMeta.originRunId
          db.db.prepare('UPDATE topic_queue SET text = ?, meta_json = ? WHERE id = ?').run(combinedText, JSON.stringify(combinedMeta), targetWake.id)
          return { queued: true, coalesced: true, queuePaused: Boolean(freshTopic.queuePaused), message: null, queueItem: { ...targetWake, text: combinedText, meta: combinedMeta }, topic: db.getTopic(topic.id) }
        }
        const queueItem = db.enqueueTopicMessage(topic.id, text, queuedMeta)
        return { queued: true, queuePaused: Boolean(freshTopic.queuePaused), message: null, queueItem, topic: db.getTopic(topic.id) }
      }
      const queueItem = db.enqueueTopicMessage(topic.id, text, { ...mergedMeta, deferredChatLog: true })
      emit('core.topic.updated', { topicId: topic.id })
      return { queued: true, queuePaused: Boolean(freshTopic.queuePaused), message: null, queueItem, topic: db.getTopic(topic.id) }
    }
    const message = db.appendTopicMessage(topic.id, { role: 'user', content: text, meta: mergedMeta })
    const liveRun = activeTopicRuns.get(topic.id)
    if (liveRun) {
      liveRun.messageId = message.id
      runtime?.updateRunSettlementMeta?.(liveRun.runId, { messageId: message.id })
    }
    emit('core.topic.message', { topicId: topic.id, message })
    return { queued: false, message, ...launched, topic: db.getTopic(topic.id) }
  }

  async function resumeTopicQueue(topicId) {
    const topic = db.getTopic(topicId)
    if (!topic) throw new Error(`Topic not found: ${topicId}`)
    if (hasPendingTopicOutbox(topicId)) {
      await flushPendingTopicOutbox({ topicId, drainAfter: false })
      if (hasPendingTopicOutbox(topicId)) {
        throw Object.assign(new Error('话题仍有待同步的回合结算，请稍后再继续发送'), { status: 409 })
      }
    }
    const fresh = db.getTopic(topicId) || topic
    if (stoppingTopics.has(topicId) || fresh.running || fresh.archived) {
      throw Object.assign(new Error('请先等待话题空闲或恢复归档话题'), { status: 409 })
    }
    assertTopicStopConfirmed(fresh)
    const updated = db.updateTopic(fresh.id, { queuePaused: false })
    emit('core.topic.queue.resumed', { topicId: fresh.id, topic: updated })
    const launched = await drainTopicQueue(fresh.id)
    return { ok: true, topic: db.getTopic(fresh.id), launched: Boolean(launched) }
  }

  async function clearTopicQueue(topicId) {
    const topic = db.getTopic(topicId)
    if (!topic) throw new Error(`Topic not found: ${topicId}`)
    const cleared = db.clearTopicQueue(topic.id, { automatedOnly: false })
    for (const item of cleared.removed) finishQueuedWakes(item, 'dropped')
    const updated = db.updateTopic(topic.id, { queuePaused: false })
    emit('core.topic.queue.cleared', { topicId: topic.id, cleared, topic: updated })
    return { ok: true, cleared, topic: updated }
  }

  function cancelTopicQueueItem(id) {
    const res = db.cancelTopicQueueItem(id)
    if (res.deleted && res.item) {
      finishQueuedWakes(res.item, 'dropped')
      const remaining = db.listTopicQueue(res.item.topicId)
      const topic = db.getTopic(res.item.topicId)
      if (topic?.queuePaused && remaining.length === 0) {
        const updated = db.updateTopic(topic.id, { queuePaused: false })
        emit('core.topic.queue.resumed', { topicId: topic.id, topic: updated, reason: 'queue_emptied' })
        return { ...res, queuePaused: false, topic: updated }
      }
      if (topic) emit('core.topic.updated', { topicId: topic.id })
    }
    return res
  }

  function promoteTopicQueueItem(topicId, id) {
    const queue = db.promoteTopicQueueItem(topicId, id)
    emit('core.topic.updated', { topicId })
    return { queue }
  }

  return {
    sendTopicMessage, drainTopicQueue, resumeTopicQueue, clearTopicQueue, cancelTopicQueueItem, promoteTopicQueueItem,
    updateTopicSettings, dropAutomatedQueue, wakeCarrier, releaseTopicRun, cancelQueuedWakeCopy,
  }
}
