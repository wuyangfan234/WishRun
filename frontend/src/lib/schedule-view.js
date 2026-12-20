import { t as translate } from './i18n/index.js'
import { topicCode } from './topic-locator.js'
import { formatShanghaiTime } from './api.js'
import { parseScheduleRunAt } from './board-scheduled.js'
// #61 Pure view helpers for the schedules page (target names, retry policy, last result, audit trail).
// No React here so `node --test` can exercise them directly.

export const SCHEDULE_TARGET_OPTIONS = [
  { id: 'card', get label() { return translate('common.card') } },
  { id: 'topic', get label() { return translate('common.topic') } },
]

export const RETRY_MODES = [
  { id: '', get label() { return translate('schedule.noRetry') } },
  { id: 'quota-recovered', get label() { return translate('schedule.retryAfterQuotaCheckConfirmsRecovery') } },
  { id: 'time', get label() { return translate('schedule.retryQuotaOrRateLimitsAt') } },
]

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

/** Form state → retryAfter field ('' | 'quota-recovered' | 'HH:mm'). Throws on a bad time so the form can say so. */
export function retryAfterFromForm(mode, time) {
  if (!mode) return ''
  if (mode === 'quota-recovered') return 'quota-recovered'
  const t = String(time || '').trim()
  if (!HHMM_RE.test(t)) throw new Error(translate('schedule.enterRetryTimeAsHhMm'))
  return t
}

/** retryAfter field → { mode, time } for the edit form. */
export function retryFormFromValue(retryAfter) {
  const v = String(retryAfter || '')
  if (!v) return { mode: '', time: '06:00' }
  if (v === 'quota-recovered') return { mode: 'quota-recovered', time: '06:00' }
  return { mode: 'time', time: v }
}

export function retryPolicyLabel(retryAfter) {
  const v = String(retryAfter || '')
  if (!v) return translate('schedule.noRetry')
  if (v === 'quota-recovered') return translate('schedule.retryWhenQuotaRecovers')
  return translate('schedule.retryQuotaOrRateLimitsAfter', { value: v })
}

/** Display name of the schedule's target; the backend joins the title (targetName) and liveness (targetState). */
export function scheduleTargetView(s, { todos = [], topics = [] } = {}) {
  const isTopic = s?.target === 'topic'
  const kind = isTopic ? translate('common.topic') : translate('common.card')
  let name = s?.targetName || ''
  if (!name) {
    if (isTopic) name = topics.find(t => t.id === s.topicId)?.title || ''
    else {
      const td = todos.find(t => t.id === s.todoId)
      name = td ? `#${td.number} ${td.title}` : ''
    }
  }
  // A topic target is named 「T-70 title」 when the topic is loaded and has a number; otherwise as before.
  const code = isTopic ? topicCode(topics.find(t => t.id === s?.topicId)) : ''
  if (code && name && !name.startsWith(`${code} `)) name = `${code} ${name}`
  const state = s?.targetState || (name ? 'ok' : 'missing')
  const warning = state === 'archived'
    ? translate('schedule.topicArchived')
    : state === 'missing'
      ? (isTopic ? translate('schedule.topicDeleted') : translate('schedule.cardDeleted'))
      : ''
  return { kind, isTopic, name: name || (isTopic ? s?.topicId : s?.todoId) || '—', state, warning, topicWarning: cardTopicWarning(s) }
}

const RESULT_LABELS = {
  get started() { return translate('schedule.buildStarted') },
  get queued() { return translate('schedule.queued') },
  get 'quota-paused'() { return translate('schedule.pausedForQuotaQueued') },
  get 'already-running'() { return translate('schedule.alreadyRunning') },
  get delivered() { return translate('schedule.leadNotified') },
  get 'queued-behind-run'() { return translate('schedule.queuedAfterThisTurn') },
  get 'quota-wait'() { return translate('schedule.quotaPendingAwaitingRetry') },
  get duplicate() { return translate('schedule.duplicateWakeSkipped') },
  get disabled() { return translate('schedule.disabledAutomatically') },
  get 'failed-disabled'() { return translate('schedule.failedAndDisabled') },
  get failed() { return translate('common.failed') },
  get succeeded() { return translate('common.done') },
  get dropped() { return translate('schedule.stoppedOrAbandoned') },
  get gone() { return translate('schedule.targetMissing') },
  get unknown() { return translate('schedule.timeoutResultUnknown') },
  get ready() { return translate('schedule.quotaRecovered') },
  get denied() { return translate('schedule.quotaStillUnavailable') },
}

const KIND_LABELS = {
  get trigger() { return translate('schedule.scheduledTrigger') },
  get retry() { return translate('schedule.quotaRetry') },
  get probe() { return translate('schedule.quotaCheck') },
  get outcome() { return translate('schedule.runResult') },
  get sweep() { return translate('schedule.targetInactive') },
}

export function runResultLabel(result) {
  return RESULT_LABELS[result] || result || '—'
}

export function runKindLabel(kind) {
  return KIND_LABELS[kind] || kind || '—'
}

export function formatScheduleTime(ms, options = {}) {
  return formatShanghaiTime(ms, { year: 'auto', ...options })
}

// The board and the schedule form share Beijing wall time unless an explicit offset is present.
export function formatScheduleRunAt(runAtIso, options) {
  const value = String(runAtIso || '').trim()
  if (!value) return '—'
  const ms = parseScheduleRunAt(value)
  return ms ? formatScheduleTime(ms, options) : value.replace(/(\d)T(\d)/, '$1 $2')
}

export function scheduleStatusLabel(status) {
  const value = String(status || '').trim()
  if (value === 'triggered') return translate('schedule.statusTriggered')
  if (Object.hasOwn(RESULT_LABELS, value)) return RESULT_LABELS[value]
  const match = /^(error|disabled)\s*:\s*(.*)$/s.exec(value)
  if (!match) return value || '—'
  const [, kind, detail] = match
  if (kind === 'disabled') return detail ? translate('schedule.statusDisabledWithReason', { detail }) : RESULT_LABELS.disabled
  return detail ? translate('schedule.statusFailedWithReason', { detail }) : RESULT_LABELS.failed
}

/** Last result line for the table: tone + text + failure reason + remedy (all optional). */
export function scheduleResultView(s) {
  const status = String(s?.lastStatus || '').trim()
  const last = (s?.recentRuns || [])[0] || null
  let tone = 'muted'
  let text = translate('schedule.neverRun')
  if (last) {
    text = translate('common.labelValue', { label: runKindLabel(last.kind), value: runResultLabel(last.result) })
    if (/fail|disabled|gone|denied/.test(last.result)) tone = 'danger'
    else if (/quota|queued|wait/.test(last.result)) tone = 'warn'
    else tone = 'ok'
  } else if (status) {
    text = scheduleStatusLabel(status)
    tone = /^(error|disabled)/.test(status) ? 'danger' : /quota|queued|wait/.test(status) ? 'warn' : 'ok'
  }
  return {
    tone,
    text,
    error: s?.lastError || '',
    code: s?.lastErrorCode || '',
    remedy: s?.lastRemedy || '',
    disabledReason: !s?.enabled ? (s?.disabledReason || '') : '',
  }
}

/** Newest audit rows across schedules (each schedule carries its newest runs), with the target name attached. */
export function collectRecentRuns(schedules = [], limit = 20, ctx = {}) {
  const rows = []
  for (const s of schedules) {
    const target = scheduleTargetView(s, ctx)
    for (const r of s.recentRuns || []) rows.push({ ...r, targetKind: target.kind, targetName: target.name })
  }
  rows.sort((a, b) => (b.at - a.at) || String(b.id).localeCompare(String(a.id)))
  return rows.slice(0, Math.max(1, limit))
}

// ---- edit-form target selection (no fake selection of a stale target) ----

// Card rule whose managing topic is archived (backend listSchedules targetTopicArchived / targetTopicName). Older
// kernels do not send these fields → '' (no warning, no placeholder text).
function cardTopicWarning(s) {
  if (!s || s.target === 'topic' || s.targetTopicArchived !== true) return ''
  const name = String(s.targetTopicName || '').trim()
  return name ? translate('schedule.cardTopicArchivedNamed', { name }) : translate('schedule.cardTopicArchived')
}

const hasId = (list, id) => Boolean(id) && (list || []).some(x => x?.id === id)

/**
 * Edit form initial target ids. The <select> only lists live topics / current cards; a stored id that is not an option
 * would make the browser show option 1 while React state keeps the dead id (saving then posts the archived id, and
 * picking option 1 fires no onChange). So a dead target id becomes '' + `stale`, and the select renders a disabled
 * placeholder <option value="">. A target the backend still reports alive (targetState 'ok') but that is outside the
 * loaded page is kept and returned as an extra option instead.
 */
export function resolveScheduleEditSelection(sch, { topics = [], todos = [] } = {}) {
  const isTopic = sch?.target === 'topic'
  const out = {
    target: isTopic ? 'topic' : 'card',
    topicId: topics[0]?.id || '',
    todoId: todos[0]?.id || '',
    stale: { topic: false, card: false },
    extra: { topic: null, card: null },
    previousName: '',
  }
  const id = String((isTopic ? sch?.topicId : sch?.todoId) || '')
  const list = isTopic ? topics : todos
  const side = isTopic ? 'topic' : 'card'
  const key = isTopic ? 'topicId' : 'todoId'
  if (hasId(list, id)) {
    out[key] = id
  } else if (id && sch?.targetState === 'ok' && sch?.targetName) {
    out[key] = id
    out.extra[side] = { id, optionLabel: String(sch.targetName) }
  } else {
    out[key] = ''
    out.stale[side] = true
    out.previousName = String(sch?.targetName || id || '')
  }
  return out
}

/** Render view of one target <select>: the value React should bind and whether the disabled placeholder is shown. */
export function scheduleSelectView(value, options = [], { stale = false, extra = null } = {}) {
  const all = extra && !hasId(options, extra.id) ? [extra, ...options] : options
  const valid = hasId(all, value)
  return { value: valid ? value : '', valid, placeholder: all.length > 0 && (stale || !valid), options: all }
}

/** Ids after switching the target kind (or on submit): an id that is not a current option is blanked, never kept. */
export function normalizeScheduleTargetIds({ topicId = '', todoId = '' } = {}, { topics = [], todos = [], extra = {} } = {}) {
  const ok = (list, x, id) => hasId(list, id) || (Boolean(x) && x.id === id)
  return {
    topicId: ok(topics, extra?.topic, topicId) ? topicId : '',
    todoId: ok(todos, extra?.card, todoId) ? todoId : '',
  }
}

/** Submit guard: '' when the chosen target is a live option, else the reason ('empty' | 'invalid'). */
export function scheduleTargetProblem({ target, topicId = '', todoId = '' } = {}, ctx = {}) {
  const id = target === 'topic' ? topicId : todoId
  if (!id) return 'empty'
  const norm = normalizeScheduleTargetIds({ topicId, todoId }, ctx)
  return (target === 'topic' ? norm.topicId : norm.todoId) ? '' : 'invalid'
}

/** "Save and re-enable" is offered only when editing a rule that was switched off because its target went away. */
export function scheduleNeedsReenableOffer(sch, ctx = {}) {
  if (!sch || sch.enabled) return false
  return Boolean(sch.disabledReason) || scheduleTargetView(sch, ctx).state !== 'ok'
}
