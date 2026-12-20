// Board "To do" lane: a separate "Scheduled" section for active schedules, pinned to the top of the lane.
// Pure functions without JSX or DOM so `node --test` can import them directly.
//
// What goes into the section (mixed, ordered by the next trigger time):
//   - card entries: a todo-lane card with phase === 'todo', no alert, and >= 1 enabled card-level schedule
//     (target 'card' or empty, todoId === card.id; hourly / daily / weekly / once);
//   - topic entries: enabled topic-level schedules whose target topic is alive (not archived / missing), inside the
//     board's project scope (the topic's own projectId wins over a stale schedule.projectId), and not hidden by
//     card-only filters.
// Times are shown on the Asia/Shanghai wall clock, the same clock the schedules page uses.
import { localeTag, t as translate } from './i18n/index.js'

/** localStorage key (client only). `'1'` = collapsed; anything else (default) = expanded. */
export const BOARD_TODO_SCHEDULED_COLLAPSED_KEY = 'infinite-code:board-todo-scheduled-collapsed'
/** Topic headline cap; CSS ellipsis trims it further on narrow lanes. */
export const SCHEDULE_HEADLINE_MAX = 60
/** Tooltip note cap (the kernel caps notes; older rows may be longer). */
export const SCHEDULE_NOTE_TIP_MAX = 300

function store(s) {
  if (s) return s
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function readScheduledCollapsed(s) {
  try {
    return store(s)?.getItem(BOARD_TODO_SCHEDULED_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeScheduledCollapsed(collapsed, s) {
  const value = Boolean(collapsed)
  try {
    store(s)?.setItem(BOARD_TODO_SCHEDULED_COLLAPSED_KEY, value ? '1' : '0')
  } catch {
    // Private mode / quota: the toggle still works for this page session.
  }
  return value
}

export const isScheduleEnabled = s => Boolean(s && s.enabled)
export const isCardSchedule = s => Boolean(s) && s.target !== 'topic'

/** Enabled card-level rules of one card (disabled rules never count). */
export function cardScheduleRules(cardId, schedules = []) {
  if (!cardId || !Array.isArray(schedules)) return []
  return schedules.filter(s => isScheduleEnabled(s) && isCardSchedule(s) && s.todoId === cardId)
}

const validMs = v => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

const RUN_AT_OFFSET_RE = /[zZ]$|[+-]\d{2}:?\d{2}$/
const RUN_AT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/

/** runAtIso → ms. Z / ±HH:mm = absolute instant, otherwise an Asia/Shanghai wall-clock time. */
export function parseScheduleRunAt(runAtIso) {
  const v = String(runAtIso || '').trim()
  if (!v) return 0
  if (RUN_AT_OFFSET_RE.test(v)) return validMs(Date.parse(v))
  const m = RUN_AT_ISO_RE.exec(v)
  if (!m) return 0
  return validMs(Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4] || '00'}:${m[5] || '00'}:00+08:00`))
}

/** Next trigger: nextRunAt, or (once rules from an old snapshot) the parsed runAtIso. */
export function scheduleNextRunMs(s) {
  if (!s) return 0
  return validMs(s.nextRunAt) || (s.frequency === 'once' ? parseScheduleRunAt(s.runAtIso) : 0)
}

/** Primary rule = earliest future trigger (nextRunAt > 0), else the first rule. */
export function pickPrimarySchedule(rules = []) {
  const list = Array.isArray(rules) ? rules.filter(Boolean) : []
  let primary = list[0] || null
  let best = 0
  for (const r of list) {
    const ms = scheduleNextRunMs(r)
    if (ms > 0 && (best === 0 || ms < best)) { best = ms; primary = r }
  }
  return { primary, count: list.length }
}

/** Same alert set as the board card (deploy gate, stall, failed delivery check, open question). */
export function cardHasScheduleAlert(card) {
  if (!card) return false
  if (card.kind === 'deploy' && card.gateOwner === 'human' && !card.deployApprovedAt) return true
  if (card.stall?.suspicious) return true
  if (card.deliverable && card.deliverable.delivered === false) return true
  if (card.hasQuestion) return true
  return false
}

/** Card-level entry or null (queued / confirm / alert cards stay in the regular list). */
export function cardScheduledEntry(card, schedules = []) {
  if (!card || card.phase !== 'todo' || cardHasScheduleAlert(card)) return null
  const rules = cardScheduleRules(card.id, schedules)
  if (rules.length === 0) return null
  const { primary, count } = pickPrimarySchedule(rules)
  return { kind: 'card', key: `card:${card.id}`, card, schedule: primary, rules, scheduleCount: count, nextRunAt: scheduleNextRunMs(primary) }
}

/** First non-empty line of the note, cut at the first CJK sentence stop (or a title-ending full-width colon), whitespace collapsed, capped. */
export function scheduleNoteHeadline(note, max = SCHEDULE_HEADLINE_MAX) {
  const line = String(note || '').split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).find(Boolean) || ''
  if (!line) return ''
  const stop = line.search(/[\u3002\uff01\uff1f\uff1b]/) // full-width . ! ? ;
  let text = stop > 0 ? line.slice(0, stop).trim() || line : line
  // A full-width colon after a real title (>= 6 chars) starts the instructions: keep the title part only.
  const colon = text.indexOf('\uff1a')
  if (colon >= 6) text = text.slice(0, colon).trim()
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

/** Whole note for tooltips: lines joined with ' / ', whitespace collapsed, capped. */
export function scheduleNoteText(note, max = SCHEDULE_NOTE_TIP_MAX) {
  const text = String(note || '').split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ')
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

const normalizeQuery = q => String(q || '').trim().toLowerCase().replace(/\s+/g, ' ')
const filterOn = v => v !== undefined && v !== null && v !== '' && v !== 'all'

/** Card-only filters (type / Agent / a stage other than "To do") hide topic entries. */
export function topicSchedulesHiddenByFilters(filters) {
  const f = filters || {}
  if (filterOn(f.kind) || filterOn(f.agentId)) return true
  return filterOn(f.stage) && f.stage !== 'todo'
}

// Keep this module i18n-only. Tests compare this formatter with topic-locator and the kernel.
export function scheduledTopicCode(topic) {
  const n = Number(topic?.number)
  return Number.isSafeInteger(n) && n > 0 ? `T-${n < 10 ? `0${n}` : n}` : ''
}

function topicEntryMatchesQuery(entry, query) {
  const q = normalizeQuery(query)
  if (!q) return true
  const hay = [entry.schedule.note, entry.topicTitle, entry.schedule.topicId].filter(Boolean).join(' ').toLowerCase()
  return q.split(' ').every(term => {
    // Number terms are exact even when a note mentions another topic or the id contains digits.
    const code = /^t-?0*(\d{1,9})$/.exec(term)
    if (code) return Number(code[1]) > 0 && Number(code[1]) === Number(entry.topic?.number)
    if (/^#?\d+$/.test(term)) return false
    return hay.includes(term)
  })
}

/**
 * Topic-level entries for the board scope. `topicsById` is the snapshot's Map (may be partial: paged topics);
 * a topic missing from a non-empty map is only kept when the kernel says the target is alive (targetState 'ok').
 */
export function topicScheduleEntries(schedules = [], { topicsById = null, boardScope = 'all', activeProjectId = '', filters = null } = {}) {
  if (!Array.isArray(schedules)) return []
  if (topicSchedulesHiddenByFilters(filters)) return []
  const map = topicsById instanceof Map ? topicsById : null
  const out = []
  for (const s of schedules) {
    if (!isScheduleEnabled(s) || s.target !== 'topic' || !s.topicId) continue
    if (s.targetState === 'archived' || s.targetState === 'missing') continue
    const topic = map?.get(s.topicId) || null
    if (topic && topic.archived) continue
    if (!topic && map && map.size > 0 && s.targetState !== 'ok') continue
    // A topic found in the snapshot is authoritative (an unowned topic stays '' instead of falling back to a stale
    // schedule.projectId); only a topic outside the snapshot falls back to the schedule's projectId.
    const projectId = topic ? (topic.projectId || '') : (s.projectId || '')
    if (boardScope !== 'all' && activeProjectId && projectId !== activeProjectId) continue
    const topicTitle = topic?.title || s.targetName || s.topicId
    const headline = scheduleNoteHeadline(s.note)
    const entry = {
      kind: 'topic', key: `topic:${s.id}`, schedule: s, topic, projectId, topicTitle, topicCode: scheduledTopicCode(topic),
      title: headline || topicTitle, hasNote: Boolean(headline), nextRunAt: scheduleNextRunMs(s),
    }
    if (filters && !topicEntryMatchesQuery(entry, filters.search)) continue
    out.push(entry)
  }
  return out
}

/** Stable: valid nextRunAt first and earliest first; entries without one keep their relative order at the end. */
export function sortScheduledEntries(entries = []) {
  return entries
    .map((e, i) => ({ e, i, ms: validMs(e?.nextRunAt) }))
    .sort((a, b) => {
      if (a.ms && b.ms && a.ms !== b.ms) return a.ms - b.ms
      if (a.ms && !b.ms) return -1
      if (!a.ms && b.ms) return 1
      return a.i - b.i
    })
    .map(x => x.e)
}

/**
 * Split the (already scoped + filtered, lane-sorted) todo-lane cards. Returns the regular cards (order kept),
 * the mixed scheduled entries (sorted) and the topic entries (for the lane count).
 */
export function buildTodoScheduledView({ cards = [], schedules = [], topicsById = null, boardScope = 'all', activeProjectId = '', filters = null } = {}) {
  const list = Array.isArray(schedules) ? schedules : []
  const regular = []
  const cardEntries = []
  for (const card of Array.isArray(cards) ? cards : []) {
    const entry = cardScheduledEntry(card, list)
    if (entry) cardEntries.push(entry)
    else regular.push(card)
  }
  const topicEntries = topicScheduleEntries(list, { topicsById, boardScope, activeProjectId, filters })
  const items = sortScheduledEntries([...cardEntries, ...topicEntries])
  return { regular, items, cardEntries, topicEntries, scheduledIds: new Set(cardEntries.map(e => e.card.id)) }
}

const pad2 = n => String(n).padStart(2, '0')
const clampInt = (v, lo, hi, fallback) => {
  const n = Number(v)
  return Number.isInteger(n) && n >= lo && n <= hi ? n : fallback
}

/** Asia/Shanghai calendar parts of an instant (host timezone may differ). */
export function shanghaiParts(ms) {
  const n = validMs(ms)
  if (!n) return null
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(n))
    const get = type => parts.find(p => p.type === type)?.value || ''
    return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute') }
  } catch {
    return null
  }
}

/** `MM/DD HH:mm`, or `YYYY/MM/DD HH:mm` when not in the current Shanghai year. Never an ISO `T`. */
export function formatScheduleMoment(ms, { nowMs = Date.now(), year = 'auto' } = {}) {
  const p = shanghaiParts(ms)
  if (!p) return ''
  const withYear = year === 'always' || (year !== 'never' && p.year !== shanghaiParts(nowMs)?.year)
  return `${withYear ? `${p.year}/` : ''}${p.month}/${p.day} ${p.hour}:${p.minute}`
}

/** Localized short weekday for 0 = Sunday … 6 = Saturday. */
export function scheduleWeekdayLabel(weekday) {
  const wd = clampInt(weekday, 0, 6, 1)
  try {
    return new Intl.DateTimeFormat(localeTag(), { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 7 + wd)))
  } catch {
    return String(wd)
  }
}

/** Compact frequency / next-trigger text for the second row of an entry. */
export function formatScheduleCompact(s, { nowMs = Date.now() } = {}) {
  if (!s) return ''
  const time = `${pad2(clampInt(s.hour, 0, 23, 9))}:${pad2(clampInt(s.minute, 0, 59, 0))}`
  switch (s.frequency) {
    case 'hourly': return translate('boardScheduled.hourly', { minute: pad2(clampInt(s.minute, 0, 59, 0)) })
    case 'daily': return translate('boardScheduled.daily', { time })
    case 'weekly': return translate('boardScheduled.weekly', { weekday: scheduleWeekdayLabel(s.weekday), time })
    case 'once': {
      const at = formatScheduleMoment(scheduleNextRunMs(s), { nowMs })
      return at ? translate('boardScheduled.once', { time: at }) : translate('boardScheduled.onceUnset')
    }
    default: {
      const at = formatScheduleMoment(scheduleNextRunMs(s), { nowMs })
      return at ? translate('boardScheduled.once', { time: at }) : String(s.frequency || '')
    }
  }
}

/** Full Asia/Shanghai time for tooltips: `YYYY/MM/DD HH:mm`. */
const fullMoment = ms => formatScheduleMoment(ms, { year: 'always' })

/** Hover text: title / note, topic, frequency, next trigger (+ retry), and every rule when there are several. */
export function scheduledEntryTooltip(entry, { nowMs = Date.now() } = {}) {
  if (!entry?.schedule) return ''
  const s = entry.schedule
  const lines = []
  const fullNote = scheduleNoteText(s.note)
  if (entry.kind === 'card') {
    const card = entry.card || {}
    lines.push(`#${card.number ?? ''} ${card.title || ''}`.trim())
    if (fullNote) lines.push(translate('boardScheduled.tipNote', { note: fullNote }))
  } else {
    const headline = scheduleNoteHeadline(s.note, 200)
    lines.push(headline || entry.topicTitle)
    if (fullNote && fullNote !== headline) lines.push(translate('boardScheduled.tipNote', { note: fullNote }))
    lines.push(translate('boardScheduled.tipTopic', { title: [entry.topicCode, entry.topicTitle].filter(Boolean).join(' ') }))
  }
  const next = scheduleNextRunMs(s)
  // A timed once-rule says "Once" here: the next line already carries the moment, so it is not repeated.
  const frequency = s.frequency === 'once' && next ? translate('boardScheduled.onceLabel') : formatScheduleCompact(s, { nowMs })
  lines.push(translate('boardScheduled.tipFrequency', { label: frequency }))
  if (next) lines.push(translate('boardScheduled.tipNext', { time: fullMoment(next) }))
  if (validMs(s.retryAt)) lines.push(translate('boardScheduled.tipRetry', { time: fullMoment(s.retryAt) }))
  if (entry.kind === 'card' && entry.scheduleCount > 1) {
    lines.push(translate('boardScheduled.tipRules', { count: entry.scheduleCount }))
    for (const r of sortScheduledEntries(entry.rules.map(rule => ({ rule, nextRunAt: scheduleNextRunMs(rule) })))) {
      const note = scheduleNoteHeadline(r.rule.note, 40)
      lines.push(`· ${formatScheduleCompact(r.rule, { nowMs })}${note ? ` · ${note}` : ''}`)
    }
  }
  return lines.filter(Boolean).join('\n')
}
