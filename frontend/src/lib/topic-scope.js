import { t as translate } from './i18n/index.js'
/**
 * #80 Topic / project / card ownership, pure helpers (unit-tested by test/k80-topic-scope.test.mjs).
 *
 * The topic list is independent of the selected project (the legacy plugin v0.9.12 rule): picking a project only
 * filters the board. The sidebar offers an explicit 「全部 / 本项目」 switch; in project scope the
 * unassigned topics stay visible at the end of the list so nothing disappears into a black box.
 */

export const TOPIC_SCOPE_KEY = 'infinite-code:topic-scope'
export const TOPIC_SCOPES = ['all', 'project']
export const DEFAULT_TOPIC_SCOPE = 'all'

export const TOPIC_ACTIVE_PHASES = ['building', 'reviewing', 'merging']

export function normalizeTopicScope(value) {
  return TOPIC_SCOPES.includes(value) ? value : DEFAULT_TOPIC_SCOPE
}

export function readTopicScope(storage = globalThis.localStorage) {
  try {
    return normalizeTopicScope(storage?.getItem(TOPIC_SCOPE_KEY))
  } catch {
    return DEFAULT_TOPIC_SCOPE
  }
}

export function writeTopicScope(value, storage = globalThis.localStorage) {
  const next = normalizeTopicScope(value)
  try {
    storage?.setItem(TOPIC_SCOPE_KEY, next)
  } catch {
    // Private mode / quota: the choice still applies for this page.
  }
  return next
}

/** A topic with no projectId, or one pointing at a project that no longer exists. */
export function isUnassignedTopic(topic, projectIds) {
  const pid = String(topic?.projectId || '')
  if (!pid) return true
  return projectIds ? !projectIds.has(pid) : false
}

/**
 * #77 Pinned topics first, everything else keeps its incoming (server: most recent activity) order.
 * Stable partition, not a re-sort, so the server order inside each group is preserved.
 */
export function pinnedFirst(topics) {
  const list = topics || []
  return [...list.filter(t => t?.pinned), ...list.filter(t => !t?.pinned)]
}

/**
 * Rows for the sidebar topic list.
 * - scope 'all' (or no active project): every live topic, pinned first, then server order.
 * - scope 'project': pinned topics (this project's or unassigned) first, then the active project's
 *   topics, then the remaining unassigned topics (flag `unassignedTail`). A pinned unassigned topic is
 *   lifted above the 「未归属」 group (it keeps its `unassigned` badge) so a pin always means "on top".
 * Each row is `{ topic, unassigned, unassignedTail }`.
 */
export function scopeTopics(topics, { scope = DEFAULT_TOPIC_SCOPE, activeProjectId = '', projects = null } = {}) {
  const live = pinnedFirst((topics || []).filter(t => t && !t.archived))
  const projectIds = projects ? new Set(projects.map(p => p.id)) : null
  const row = (topic, tail = false) => ({ topic, unassigned: isUnassignedTopic(topic, projectIds), unassignedTail: tail })
  if (normalizeTopicScope(scope) !== 'project' || !activeProjectId) return live.map(t => row(t))
  const inScope = t => String(t.projectId || '') === activeProjectId || isUnassignedTopic(t, projectIds)
  const pinned = live.filter(t => t.pinned && inScope(t))
  const mine = live.filter(t => !t.pinned && String(t.projectId || '') === activeProjectId)
  const loose = live.filter(t => !t.pinned && isUnassignedTopic(t, projectIds))
  return [...pinned.map(t => row(t)), ...mine.map(t => row(t)), ...loose.map(t => row(t, true))]
}

/** Count of live topics bound to the project (the 「本项目 N」 label). */
export function projectTopicCount(topics, projectId) {
  if (!projectId) return 0
  return (topics || []).filter(t => t && !t.archived && String(t.projectId || '') === projectId).length
}

/** Per-topic card stats: in flight (building/reviewing/merging) / waiting on you (gateOwner=human) / done. */
export function topicCardStats(todos) {
  const map = new Map()
  for (const td of todos || []) {
    const tid = String(td?.topicId || '')
    if (!tid) continue
    let s = map.get(tid)
    if (!s) {
      s = { active: 0, human: 0, done: 0, total: 0 }
      map.set(tid, s)
    }
    s.total++
    if (TOPIC_ACTIVE_PHASES.includes(td.phase)) s.active++
    if (td.gateOwner === 'human' && td.phase !== 'done' && td.phase !== 'closed') s.human++
    if (td.phase === 'done') s.done++
  }
  return map
}

/**
 * topicCardStats() with the kernel's per-topic counts on top: done / closed cards may be paged out of `todos`, so
 * the total and the done count come from `todoCounts.byTopic` when it was sent.
 */
export function topicStats(todos, byTopic) {
  const map = topicCardStats(todos)
  for (const [tid, c] of Object.entries(byTopic || {})) {
    const cur = map.get(tid) || { active: 0, human: 0, done: 0, total: 0 }
    map.set(tid, { ...cur, done: Number(c.done || 0), total: Math.max(cur.total, Number(c.total || 0)) })
  }
  return map
}

export const EMPTY_TOPIC_STATS = Object.freeze({ active: 0, human: 0, done: 0, total: 0 })

export function topicStatsTitle(stats) {
  const s = stats || EMPTY_TOPIC_STATS
  return translate('topicScope.activePendingDone', { active: s.active, human: s.human, done: s.done })
}

/** A topic is "running" when its chief session runs or any of its cards is building/reviewing/merging. */
export function isTopicRunning(topic, stats) {
  return Boolean(topic?.running) || Number(stats?.active || 0) > 0
}

/** Ownership badge for a topic row. */
export function topicOwnership(topic, projects) {
  const pid = String(topic?.projectId || '')
  if (!pid) return { kind: 'unassigned', label: translate('sidebar.unassigned'), title: translate('topicScope.noProjectClickToAssign') }
  const p = (projects || []).find(x => x.id === pid)
  if (!p) return { kind: 'missing', label: translate('sidebar.unassigned'), title: translate('topicScope.previousProjectMissingClickToReassign') }
  const name = p.displayName || p.name || pid
  return { kind: 'project', label: name, title: translate('topicScope.projectClickToChange', { name }), projectId: pid }
}

/** Payload for the existing `update-topic` RPC (no new RPC: projectId '' = remove ownership). */
export function assignTopicPayload(topicId, projectId) {
  return { id: String(topicId || ''), projectId: String(projectId || '') }
}

/** Card → topic badge. null = card was not created from a topic; ok:false = topic gone / archived. */
export function resolveCardTopic(card, topicsById) {
  const tid = String(card?.topicId || '')
  if (!tid) return null
  const tp = topicsById?.get ? topicsById.get(tid) : null
  if (!tp || tp.archived) return { ok: false, topicId: tid, label: translate('topicScope.topicUnavailable'), title: translate('topicScope.topicUnavailableDeletedOrArchived') }
  const title = String(tp.title || '').trim() || translate('app.untitledTopic')
  return { ok: true, topicId: tid, label: title, title: translate('topicScope.topic', { title }) }
}

const BOARD_TOPIC_FIELDS = ['number', 'title', 'projectId', 'archived']

/**
 * The topics as the board reads them: Map id → { number, title, projectId, archived }. A message, a run or a queue
 * change replaces the topic row in the snapshot but nothing here, so `prev` comes back and the cards stay as they are.
 */
export function boardTopics(topics, prev = null) {
  const list = (Array.isArray(topics) ? topics : []).filter(t => t?.id)
  const same = prev?.size === list.length
    && list.every(t => prev.has(t.id) && BOARD_TOPIC_FIELDS.every(key => prev.get(t.id)[key] === t[key]))
  return same ? prev : new Map(list.map(t => [t.id, Object.fromEntries(BOARD_TOPIC_FIELDS.map(key => [key, t[key]]))]))
}
