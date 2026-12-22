// Schedule writes and polling share a lazy runner per kernel. The orchestrator owns the poll timer.
import { assertScheduleTarget, computeNextRunAt, createScheduleRunner, MAX_SCHEDULES, normalizeScheduleInput } from './schedule-engine.mjs'

export function createScheduleService({
  db, wallClock, isStopping, assertAdhocAgentUnchanged, validateChiefAgentDispatch,
  startBuild, sendTopicMessage, emit, chiefAgentFor, builderAgentFor, quotaPaused, probeQuota, canAutoRun,
}) {
  function saveSchedule(input = {}, { caller = 'user' } = {}) {
    const existing = input.id ? db.getSchedule(input.id) : null
    if (!existing && db.listSchedules({ withRuns: false }).length >= MAX_SCHEDULES) {
      throw new Error(`定时规则数量已达上限（${MAX_SCHEDULES}）`)
    }
    const normalized = normalizeScheduleInput(input, existing)
    // #61: card target → the card must exist; topic target → the topic must exist and not be archived. An archived topic
    // is never (re)saved as the target, projectId follows a retarget, and a stale "target gone" auto-disable reason is cleared.
    const { projectId, todo, targetFix } = assertScheduleTarget(normalized, { getTodo: db.getTodo, getTopic: db.getTopic }, { existing, input })
    let scheduleOverrideNote = ''
    const cardProject = todo && normalized.agentId ? db.getProject(todo.projectId) : null
    if (cardProject?.systemKey === 'adhoc') {
      assertAdhocAgentUnchanged(todo, normalized.agentId)
      validateChiefAgentDispatch({ project: cardProject, requestedAgentId: todo.agentId, caller })
    } else if (caller === 'chief' && normalized.target === 'card' && normalized.agentId) {
      const schProj = projectId ? db.getProject(projectId) : null
      const explicitAgentInput = input.agentId !== undefined && String(input.agentId).trim() !== ''
      const resolvedInput = explicitAgentInput ? db.findAgentByRef(String(input.agentId).trim()) : null
      const resolvedInputId = resolvedInput ? resolvedInput.id : String(input.agentId || '').trim()
      const agentChanged = !existing || (explicitAgentInput && resolvedInputId !== existing.agentId)
      const check = validateChiefAgentDispatch({
        project: schProj,
        requestedAgentId: normalized.agentId,
        caller: 'chief',
        allowAgentOverride: Boolean(input.allowAgentOverride),
        overrideReason: String(input.overrideReason || ''),
        enforceOwnership: agentChanged,
      })
      normalized.agentId = check.agentId
      if (agentChanged && check.overrideNote) scheduleOverrideNote = check.overrideNote
    }
    const isReenabling = Boolean(existing && !existing.enabled && normalized.enabled)
    const keepCompletedOnce = Boolean(
      existing
      && existing.frequency === 'once'
      && normalized.frequency === 'once'
      && Number(existing.nextRunAt || 0) === 0
      && normalized.runAtIso === existing.runAtIso
      && normalized.timezone === existing.timezone
      && !isReenabling,
    )
    const nextRunAt = keepCompletedOnce ? 0 : computeNextRunAt(normalized, wallClock())
    // A user (re-)enable clears the auto-disable reason and the failure counters; a disable stops pending retries.
    const lifecycle = normalized.enabled
      ? (existing && !existing.enabled ? { disabledReason: '', failCount: 0, probeChecks: 0, retryAt: 0 } : {})
      : { retryAt: 0, checkAt: 0 }
    const savedSchedule = db.saveSchedule({
      ...(existing ? { id: existing.id } : {}),
      ...normalized,
      projectId,
      nextRunAt,
      ...lifecycle,
      ...targetFix,
    })
    if (scheduleOverrideNote && normalized.todoId) {
      db.appendTodoTimeline(normalized.todoId, `定时调度${scheduleOverrideNote}`)
    }
    return savedSchedule
  }

  // #61: trigger / tick policy lives in schedule-engine.createScheduleRunner (card → startBuild exactly as before,
  // topic → ledgered wake message, quota retry with probe + backoff + limits). Built on first use.
  let scheduleRunner = null
  function getScheduleRunner() {
    if (scheduleRunner) return scheduleRunner
    scheduleRunner = createScheduleRunner({
      db, startBuild, sendTopicMessage, emit,
      chiefAgentFor, builderAgentFor, quotaPaused, probeQuota, canAutoRun, isStopping,
    })
    return scheduleRunner
  }

  async function triggerSchedule(scheduleId, now = wallClock()) {
    return getScheduleRunner().trigger(scheduleId, now, { mode: 'manual' })
  }

  let scheduleTickInFlight = false
  async function tickSchedules(now = wallClock()) {
    if (isStopping() || scheduleTickInFlight) return []
    scheduleTickInFlight = true
    try {
      return await getScheduleRunner().tick(now)
    } finally {
      scheduleTickInFlight = false
    }
  }

  return { saveSchedule, triggerSchedule, tickSchedules }
}
