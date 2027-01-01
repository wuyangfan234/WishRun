// Keep the two impacts in step with sweepTopicTargets and wakeManagingTopic.
import { t as translate } from './i18n/index.js'
import {
  SCHEDULE_HEADLINE_MAX, formatScheduleCompact, isCardSchedule, isScheduleEnabled,
  scheduleNextRunMs, scheduleNoteHeadline, scheduleNoteText, sortScheduledEntries,
} from './board-scheduled.js'

export const ARCHIVE_SCHEDULES_SHOWN = 3

const list = value => Array.isArray(value) ? value : []
const dueFirst = rules => sortScheduledEntries(rules.map(rule => ({
  rule, nextRunAt: scheduleNextRunMs(rule),
}))).map(entry => entry.rule)

/** Enabled rules for this topic and its cards. Missing targetTopicId means an older snapshot, '' means unbound. */
export function topicArchiveSchedules(topicId, schedules, todos) {
  const topic = [], card = []
  if (!topicId) return { topic, card }
  let topicByCard
  for (const rule of list(schedules)) {
    if (!isScheduleEnabled(rule)) continue
    if (!isCardSchedule(rule)) {
      if (rule.topicId === topicId) topic.push(rule)
      continue
    }
    let owner = rule.targetTopicId
    if (owner == null && rule.todoId) {
      topicByCard ??= new Map(list(todos).filter(Boolean).map(todo => [todo.id, todo.topicId]))
      owner = topicByCard.get(rule.todoId)
    }
    if (owner === topicId) card.push(rule)
  }
  return { topic: dueFirst(topic), card: dueFirst(card) }
}

function scheduleLine(rule, todos) {
  const time = formatScheduleCompact(rule)
  const note = scheduleNoteHeadline(rule.note)
  if (!isCardSchedule(rule)) return [translate('topicArchive.topicSchedule'), time, note].filter(Boolean).join(' · ')
  const todo = !rule.targetName && list(todos).find(item => item?.id === rule.todoId)
  const name = rule.targetName || [todo?.number && `#${todo.number}`, todo?.title].filter(Boolean).join(' ')
  return [translate('topicArchive.cardSchedule'), time, scheduleNoteText(name, SCHEDULE_HEADLINE_MAX) || note].filter(Boolean).join(' · ')
}

export function topicArchiveConfirm(topic, schedules, todos) {
  if (!topic?.id || topic.archived) return null
  const hit = topicArchiveSchedules(topic.id, schedules, todos)
  const all = [...hit.topic, ...hit.card]
  const count = all.length
  if (!count) return null
  const title = String(topic.title || '').trim() || topic.id
  const lines = all.slice(0, ARCHIVE_SCHEDULES_SHOWN).map(rule => scheduleLine(rule, todos))
  if (count > lines.length) lines.push(translate('topicArchive.more', { count }))
  return {
    title: translate('topicArchive.title'),
    message: !hit.card.length ? translate('topicArchive.topicOnly', { title, count })
      : !hit.topic.length ? translate('topicArchive.cardOnly', { title, count })
        : translate('topicArchive.both', { title, count, topicCount: hit.topic.length, cardCount: hit.card.length }),
    lines,
    confirmLabel: translate('topicArchive.archiveAnyway'),
    tone: 'primary',
    testId: 'confirm-archive-topic-schedules',
  }
}
