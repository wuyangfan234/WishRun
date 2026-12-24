import { t as translate } from '../lib/i18n/index.js'
import React, { useMemo } from 'react'
import { ChevronRight } from 'lucide-react'
import { KANBAN_COLUMNS, formatShanghaiTime } from '../lib/api.js'
import { listedTopics, topicTotals } from '../lib/state-view.js'
import { EMPTY_TOPIC_STATS, isTopicRunning, scopeTopics, topicOwnership, topicStats } from '../lib/topic-scope.js'
import { isTopicUnread, latestTopicReply, newerReply } from '../lib/topic-unread.js'
import { OrbitPinIcon, OrbitPlusIcon, OrbitTopicIcon } from './Icons.jsx'
import ProjectAvatar from './ProjectAvatar.jsx'

const ACTIVE_LANE = KANBAN_COLUMNS.find(c => c.id === 'active')

// Today shows the clock, earlier days the date (Shanghai time, like every other time in the app).
function topicTime(ms) {
  if (!(Number(ms) > 0)) return ''
  const split = at => formatShanghaiTime(at, { year: 'auto' }).match(/^(.*?)[\s,]+(\d\d:\d\d)$/) || []
  const [, day, clock] = split(ms)
  return day === split(Date.now())[1] ? clock : day
}

/**
 * #372 Phone workbench, first screen: what waits / runs / is done across all projects, then every live topic.
 * All numbers come from the state snapshot; without the kernel's counts the summary card is left out.
 * Pin, archive, delete and assign stay in the navigation drawer's topic rows.
 */
export default function MobileHome({
  projects, topics, todos, topicPage = null, todoCounts = null, pendingCount = 0, pendingByTopic = null,
  readCursors = null, topicReplies = null,
  onSelectTopic, onCreateTopic, onOpenBoard, onOpenDeck, onLoadMoreTopics,
}) {
  const live = useMemo(() => scopeTopics(listedTopics(topics)).map(r => r.topic), [topics])
  const stats = useMemo(() => topicStats(todos, todoCounts?.byTopic), [todos, todoCounts])
  const totals = topicPage ? topicTotals({ topics, page: { topics: topicPage } }) : topicTotals({ topics })
  const liveTotal = Math.max(totals.live, live.length)
  const byPhase = todoCounts?.byPhase
  const summary = byPhase && [
    { id: 'pending', label: translate('approvalInbox.pending'), count: pendingCount, onClick: onOpenDeck, tone: pendingCount > 0 ? ' is-warn' : '' },
    { id: 'active', label: ACTIVE_LANE.title, count: ACTIVE_LANE.phases.reduce((n, p) => n + Number(byPhase[p] || 0), 0), onClick: onOpenBoard, tone: '' },
    { id: 'done', label: translate('phase.completed'), count: Number(byPhase.done || 0), onClick: onOpenBoard, tone: '' },
  ]

  return (
    <section className="ic-phone-home" aria-label={translate('sidebar.leadTopics')} data-testid="mobile-home">
      {summary && (
        <>
          <div className="ic-phone-sec">
            <h2>{translate('mobile.overview')}</h2>
            <span className="ic-phone-sec-note">{translate('board.scope.all')}</span>
          </div>
          <div className="ic-phone-card ic-phone-stats" data-testid="mobile-stats">
            {summary.map(s => (
              <button key={s.id} type="button" className={`ic-phone-stat${s.tone}`} onClick={s.onClick} data-testid={`mobile-stat-${s.id}`}>
                <strong>{s.count}</strong>
                <span>{s.label}</span>
              </button>
            ))}
          </div>
        </>
      )}

      <div className="ic-phone-sec">
        <h2>{translate('sidebar.leadTopics2', { liveTotal })}</h2>
        <button type="button" className="ic-phone-sec-act" onClick={onCreateTopic} data-testid="mobile-new-topic">
          <OrbitPlusIcon size={14} strokeWidth={2} />
          {translate('sidebar.newTopic')}
        </button>
      </div>
      {live.length === 0 ? (
        <div className="ic-phone-card ic-phone-empty">{translate('sidebar.noTopics')}</div>
      ) : (
        <div className="ic-phone-card" data-testid="mobile-topic-list">
          {live.map(tp => {
            const s = stats.get(tp.id) || EMPTY_TOPIC_STATS
            const running = isTopicRunning(tp, s)
            const waiting = Boolean(pendingByTopic?.get(tp.id))
            const reply = newerReply(topicReplies?.[tp.id], latestTopicReply(tp))
            const unread = isTopicUnread(tp, readCursors, { running, reply })
            const own = topicOwnership(tp, projects)
            const project = own.projectId && projects.find(p => p.id === own.projectId)
            const activity = s.active > 0 ? translate('sidebar.activeCards', { active: s.active })
              : running ? translate('sidebar.leadSessionRunning') : ''
            return (
              <button key={tp.id} type="button" className="ic-phone-row" onClick={() => onSelectTopic(tp)} data-testid={`mobile-topic-${tp.id}`}>
                <span className="ic-phone-row-icon">
                  {project ? <ProjectAvatar project={project} size={36} /> : <span className="ic-phone-row-glyph"><OrbitTopicIcon size={19} /></span>}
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
