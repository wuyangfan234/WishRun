import React, { useMemo } from 'react'
import { localeTag, t as translate } from '../lib/i18n/index.js'
import { buildRunningTasks } from '../lib/running-tasks.js'
import { RunningNow } from './affectui/running-now-clean.tsx'

/**
 * Live background tasks capsule (desktop topbar & mobile home strip) powered by affectUI RunningNow (Clean).
 * Renders nothing when no builds or reviews are active so idle screens remain completely quiet.
 */
export default function RunningTasksPill({
  activeBuilds = [],
  activeReviews = [],
  todos = [],
  projects = [],
  align = 'end',
  compact = false,
  triggerTestId = 'topbar-running-now',
  panelTestId = 'running-now-panel',
  onOpenTodo,
  onOpenBoard,
  className = '',
}) {
  const locale = localeTag()
  const model = useMemo(() => {
    const labels = {
      building: translate('runningNow.building'),
      reviewing: translate('runningNow.reviewing'),
      stageThinking: translate('runningNow.stageThinking'),
      stageGate: cmd => translate('runningNow.stageGate', { cmd: cmd ? ` · ${cmd}` : '' }),
      stageTool: (tool, cmd) => translate('runningNow.stageTool', { tool, cmd: cmd ? ` · ${cmd}` : '' }),
      untitledCard: translate('runningNow.untitledCard'),
      backgroundTask: kind => translate(kind === 'review' ? 'runningNow.backgroundReview' : 'runningNow.backgroundBuild'),
    }
    return buildRunningTasks({ activeBuilds, activeReviews, todos, projects, labels })
  }, [activeBuilds, activeReviews, todos, projects, locale])

  if (!model.totalCount) return null

  const parts = []
  if (model.buildCount > 0) parts.push(`${translate('runningNow.building')} ${model.buildCount}`)
  if (model.reviewCount > 0) parts.push(`${translate('runningNow.reviewing')} ${model.reviewCount}`)
  const summaryText = parts.join(' · ')

  const triggerSummary = (
    <span className="ic-running-summary">
      {model.buildCount > 0 && (
        <span className="ic-running-chip" data-kind="build">
          <span className="ic-running-word">{translate('runningNow.building')}</span>
          <span className="ui-rnc__n">{model.buildCount}</span>
        </span>
      )}
      {model.buildCount > 0 && model.reviewCount > 0 && (
        <span className="ui-rnc__sep" aria-hidden="true">·</span>
      )}
      {model.reviewCount > 0 && (
        <span className="ic-running-chip" data-kind="review">
          <span className="ic-running-word">{translate('runningNow.reviewing')}</span>
          <span className="ui-rnc__n">{model.reviewCount}</span>
        </span>
      )}
    </span>
  )

  const handleOpen = id => {
    const task = model.tasks.find(item => item.id === id)
    if (task?.todoId) onOpenTodo?.(task.todoId)
    else onOpenBoard?.()
  }

  return (
    <RunningNow
      className={['ic-running-now', compact ? 'is-mobile' : '', className].filter(Boolean).join(' ')}
      tasks={model.tasks}
      align={align}
      locale={locale}
      triggerSummary={triggerSummary}
      triggerAriaLabel={summaryText}
      triggerTitle={summaryText}
      triggerTestId={triggerTestId}
      panelTestId={panelTestId}
      onOpen={handleOpen}
      onOpenAll={onOpenBoard}
      labels={{
        title: translate('runningNow.title'),
        running: translate('runningNow.running'),
        needsYou: translate('runningNow.needsYou'),
        needsYouOne: translate('runningNow.needsYou'),
        needsYouBadge: translate('runningNow.needsYouBadge'),
        paused: translate('runningNow.paused'),
        pausedCount: translate('runningNow.paused'),
        done: translate('runningNow.done'),
        pause: translate('runningNow.pause'),
        resume: translate('runningNow.resume'),
        open: translate('runningNow.open'),
        openAll: translate('runningNow.openBoard'),
        empty: translate('runningNow.empty'),
        idle: translate('runningNow.idle'),
        rowSteps: (done, total) => translate('runningNow.rowSteps', { done, total }),
      }}
    />
  )
}
