import { t as translate } from '../lib/i18n/index.js'
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CheckCheck, ChevronDown, ChevronRight, X } from 'lucide-react'
import { formatShanghaiTime } from '../lib/api.js'
import { listedTopics, topicTotals } from '../lib/state-view.js'
import { showsTopicErrorMark, topicLocatorRank } from '../lib/topic-locator.js'
import { EMPTY_TOPIC_STATS, isTopicRunning, isUnassignedTopic, scopeTopics, topicOwnership, topicStats } from '../lib/topic-scope.js'
import { OrbitPinIcon, OrbitSearchIcon, OrbitTopicIcon } from './Icons.jsx'
import ProjectAvatar from './ProjectAvatar.jsx'
import RunningTasksPill from './RunningTasksPill.jsx'

const UNASSIGNED = 'none'

// Today shows the clock, earlier days the date (Shanghai time, like every other time in the app).
function topicTime(ms) {
  if (!(Number(ms) > 0)) return ''
  const split = at => formatShanghaiTime(at, { year: 'auto' }).match(/^(.*?)[\s,]+(\d\d:\d\d)$/) || []
  const [, day, clock] = split(ms)
  return day === split(Date.now())[1] ? clock : day
}

/**
 * #372 / #423 The phone's topic page: a filter line, then every live topic. The filter runs on the topics already
 * loaded and says so when there are more. Pin, archive, delete and assign stay in the navigation drawer's topic rows.
 * `memory` outlives this component, which remounts with the view: filter and scroll position are still there when the
 * user comes back from a chat or another tab (`shown`).
 */
export default function MobileHome({
  projects, topics, todos, activeBuilds = [], activeReviews = [], topicPage = null, todoCounts = null, pendingByTopic = null,
  unreadTopics = null, onMarkAllTopicsRead, shown, memory,
  onSelectTopic, onSelectTodo, onOpenBoard, onLoadMoreTopics,
}) {
  const scrollerRef = useRef(null)
  const [query, setQuery] = useState(memory.query || '')
  const [project, setProject] = useState(memory.project || '')
  memory.query = query
  memory.project = project
  useLayoutEffect(() => {
    if (shown) scrollerRef.current.scrollTop = memory.scroll || 0
  }, [shown, memory])

  const live = useMemo(() => scopeTopics(listedTopics(topics)).map(r => r.topic), [topics])
  const stats = useMemo(() => topicStats(todos, todoCounts?.byTopic), [todos, todoCounts])
  const totals = topicPage ? topicTotals({ topics, page: { topics: topicPage } }) : topicTotals({ topics })
  const liveTotal = Math.max(totals.live, live.length)
  const projectIds = useMemo(() => new Set(projects.map(p => p.id)), [projects])
  const inProject = project === UNASSIGNED || projectIds.has(project) ? project : '' // a deleted project filters nothing
  const needle = query.trim().toLowerCase()
  const filtering = Boolean(needle || inProject)
  const rows = filtering ? live.filter(tp => {
    if (inProject === UNASSIGNED ? !isUnassignedTopic(tp, projectIds) : inProject && String(tp.projectId || '') !== inProject) return false
    return !needle || String(tp.title || '').toLowerCase().includes(needle) || topicLocatorRank(tp, needle) > 0
  }) : live
  const clearFilter = () => {
    setQuery('')
    setProject('')
  }
  const unreadCount = unreadTopics?.size || 0

  return (
    <section ref={scrollerRef} className="ic-phone-home" aria-label={translate('sidebar.leadTopics')} data-testid="mobile-home"
      onScroll={e => { if (shown) memory.scroll = e.currentTarget.scrollTop }}>
      <div className="ic-phone-filter" role="search">
        <label className="ic-phone-filter-text">
          <OrbitSearchIcon size={15} strokeWidth={1.7} />
          <input value={query} onChange={e => setQuery(e.target.value)} enterKeyHint="search" autoComplete="off"
            placeholder={translate('mobile.filterTopics')} aria-label={translate('mobile.filterTopics')} data-testid="mobile-topic-filter" />
          {query && (
            <button type="button" onClick={() => setQuery('')} aria-label={translate('mobile.clearFilter')}>
              <X size={15} strokeWidth={2} />
            </button>
          )}
        </label>
        {projects.length > 0 && (
          <label className="ic-phone-filter-project">
            <select value={inProject} onChange={e => setProject(e.target.value)} aria-label={translate('mobile.filterProject')} data-testid="mobile-topic-project">
              <option value="">{translate('board.scope.all')}</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.displayName || p.name}</option>)}
              <option value={UNASSIGNED}>{translate('sidebar.unassigned')}</option>
            </select>
            <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
          </label>
        )}
      </div>
      {(activeBuilds.length > 0 || activeReviews.length > 0) && (
        <div className="ic-phone-running-wrap">
          <RunningTasksPill
            activeBuilds={activeBuilds}
            activeReviews={activeReviews}
            todos={todos}
            projects={projects}
            align="start"
            compact
            triggerTestId="mobile-running-now"
            panelTestId="mobile-running-now-panel"
            onOpenTodo={onSelectTodo}
            onOpenBoard={onOpenBoard}
          />
        </div>
      )}
      {filtering && (
        <p className="ic-phone-filter-note" role="status">
          {translate(topicPage?.hasMore ? 'mobile.filterResultLoaded' : 'mobile.filterResult', { count: rows.length, loaded: live.length })}
        </p>
      )}
      {unreadCount > 0 && (
        <div className="ic-phone-unread-bar" data-testid="mobile-topic-unread-bar">
          <span className="ic-phone-unread-summary">
            <span className="ic-unread-dot" aria-hidden="true" />
            <span>{translate('topicUnread.unreadCount', { unread: unreadCount })}</span>
          </span>
          <button
            type="button"
            className="ic-phone-mark-read"
            aria-label={translate('topicUnread.markAllReadTitle', { unread: unreadCount })}
            title={translate('topicUnread.markAllReadTitle', { unread: unreadCount })}
            data-testid="mobile-topic-mark-all-read"
            onClick={onMarkAllTopicsRead}
          >
            <CheckCheck size={14} strokeWidth={2} aria-hidden="true" />
            <span>{translate('topicUnread.markAllRead')}</span>
          </button>
        </div>
      )}
      {rows.length === 0 ? (
        <div className="ic-phone-card ic-phone-empty">
          {filtering ? (
            <button type="button" className="ic-phone-more" onClick={clearFilter} data-testid="mobile-topic-filter-clear">{translate('mobile.clearFilter')}</button>
          ) : translate('sidebar.noTopics')}
        </div>
      ) : (
        <div className="ic-phone-card" data-testid="mobile-topic-list">
          {rows.map(tp => {
            const s = stats.get(tp.id) || EMPTY_TOPIC_STATS
            const running = isTopicRunning(tp, s)
            const waiting = Boolean(pendingByTopic?.get(tp.id))
            const unread = Boolean(unreadTopics?.has(tp.id))
            const own = topicOwnership(tp, projects)
            const owner = own.projectId && projects.find(p => p.id === own.projectId)
            const activity = s.active > 0 ? translate('sidebar.activeCards', { active: s.active })
              : running ? translate('sidebar.leadSessionRunning') : ''
            return (
              <button key={tp.id} type="button" className="ic-phone-row" onClick={() => onSelectTopic(tp)} data-testid={`mobile-topic-${tp.id}`}>
                <span className="ic-phone-row-icon">
                  {owner ? <ProjectAvatar project={owner} size={36} /> : <span className="ic-phone-row-glyph"><OrbitTopicIcon size={19} /></span>}
                  {running && <span className="ic-pulse-dot" />}
                </span>
                <span className="ic-phone-row-main">
                  <span className="ic-phone-row-title">
                    <span>{tp.title || translate('app.untitledTopic')}</span>
                    {tp.pinned && <OrbitPinIcon size={12} filled label={translate('sidebar.pinned2')} />}
                  </span>
                  <span className="ic-phone-row-sub">
                    {[own.label, topicTime(tp.lastMessageAt || tp.updatedAt), activity].filter(Boolean).join(' · ')}
                  </span>
                </span>
                {showsTopicErrorMark(tp, { running }) && <span className="ic-phone-pill ic-badge danger" style={{ border: 0 }}>{translate('mobile.topicFault')}</span>}
                {waiting && <span className="ic-phone-pill is-warn">{translate('sidebar.pending')}</span>}
                {unread && <span className="ic-unread-dot" role="img" aria-label={translate('topicUnread.unreadReply')} />}
                <ChevronRight className="ic-phone-row-go" size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )
          })}
        </div>
      )}
      {topicPage?.hasMore && (
        <button type="button" className="ic-phone-more" onClick={onLoadMoreTopics} data-testid="mobile-topic-load-more">
          {translate('sidebar.loadMore', { count: live.length, liveTotal })}
        </button>
      )}
    </section>
  )
}
