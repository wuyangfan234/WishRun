import { Choice, agentOption } from './FormChoice.jsx'
import { gateSummary, kernelText } from '../lib/i18n/kernel.js'
import { localeTag, t as translate, useI18n } from '../lib/i18n/index.js'
import React, { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronLeft, ChevronRight, Clock, ListFilter, Loader2, MessageSquare, Plus, Wrench, X } from 'lucide-react'
import { OrbitSearchIcon, OrbitThinkingIcon } from './Icons.jsx'
import { usePresence } from '../lib/motion.js'
import { watchTouchScroll } from '../lib/touch-scroll.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import { AgentAvatar } from './AgentAvatar.jsx'
import ProjectAvatar from './ProjectAvatar.jsx'
import ProjectGithubBadge from './ProjectGithubBadge.jsx'
import { imeGuardProps } from '../lib/ime.js'
import {
  KANBAN_COLUMNS,
  PHASE_META,
  TODO_KIND_META,
  formatActiveModelLabel,
  formatShanghaiTime,
  isCodeKind,
} from '../lib/api.js'
import {
  DEFAULT_BOARD_FILTERS,
  DONE_LANE_PAGE_SIZE,
  STAGE_FILTER_OPTIONS,
  activeFilterChips,
  agentFilterOptions,
  computeProgressRingSegments,
  doneLaneWindow,
  formatCardLiveActivity,
  formatCardProgressSummary,
  formatDoneAge,
  formatCardModelName,
  kindFilterOptions,
  laneEmptyText,
  laneGridTemplate,
  lanesInOrder,
  readDoneWindow,
  readLaneFolds,
  resolveLaneModes,
  sortLaneCards,
  writeDoneWindow,
  writeLaneFolds,
} from '../lib/board-view.js'
import { CARD_DRAG_MIME, serializeDraggedCard } from '../lib/composer-draft.js'
import { buildPlanTrack, landedSteps } from '../lib/plan-track.js'
import { resolveCardTopic } from '../lib/topic-scope.js'
import {
  FADE_MS, FLIP_MS, advanceSeen, completionKey, detectCompletions, pickFxCards, planLaneMove,
} from '../lib/card-motion.js'
import { CONFETTI_MAX_PARTICLES, burstAt, prefersReducedMotion, shouldCelebrate } from '../lib/confetti.js'
import { buildTodoScheduledView, formatScheduleCompact, readScheduledCollapsed, scheduledEntryTooltip, writeScheduledCollapsed } from '../lib/board-scheduled.js'
import { boardSingleLane, resolveSingleLane } from '../lib/board-single-lane.js'
import { confirmedSpeedTier } from '../../../src/shared/speed-mode.mjs'

const LANE_IDS = KANBAN_COLUMNS.map(c => c.id)

// The same four silhouettes identify a lane on the board, the folded rail and the narrow switcher.
function LaneMark({ lane, running = false }) {
  return (
    <svg className={`ic-lane-dot lane-${lane}${running ? ' is-pulsing' : ''}`} viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {lane === 'todo' && <circle cx="8" cy="8" r="6.25" strokeDasharray="2.65 2.26" />}
      {lane === 'active' && <>
        <circle cx="8" cy="8" r="6.25" />
        <path d="M8 4a4 4 0 0 1 0 8Z" fill="currentColor" stroke="none" />
      </>}
      {lane === 'review' && <>
        <path d="M1.5 8S4 3.75 8 3.75 14.5 8 14.5 8 12 12.25 8 12.25 1.5 8 1.5 8Z" />
        <circle cx="8" cy="8" r="1.25" />
      </>}
      {lane === 'done' && <>
        <circle cx="8" cy="8" r="6.25" />
        <path d="m5.1 8 2 2 3.9-4" />
      </>}
    </svg>
  )
}

/**
 * #600 A node per step on one line: filled, in hand (the tide runs up to it and back) or still open. A step that gets
 * done while the card is on the board lands: the line fills up to its node, which hops and sends out a ring. With the
 * last one a hop runs along the whole line. Nothing lands on first sight, only on a change.
 */
function PlanBar({ plan }) {
  const { steps, done, total } = plan
  const [seen, setSeen] = useState({ plan, landed: [] })
  if (seen.plan.steps.join() !== steps.join()) setSeen({ plan, landed: landedSteps(seen.plan, plan) })
  const { landed } = seen
  const finishing = landed.length > 0 && done === total
  const delay = i => landed.includes(i) ? landed.indexOf(i) * 90 : finishing ? Math.round(300 + i / total * 480) : 0
  // Dropped once played, or it would all play again when a hidden board is shown.
  const settle = e => {
    const running = e.currentTarget.getAnimations({ subtree: true }).some(a => a.playState !== 'finished' && a.effect.getComputedTiming().iterations === 1)
    if (landed.length && !running) setSeen({ plan, landed: [] })
  }
  return (
    <span className={`ic-plan-bar${finishing ? ' is-finishing' : ''}`} aria-hidden="true" style={{ '--plan-steps': total }} onAnimationEnd={settle}>
      {steps.map((state, i) => (
        <span key={i} className={`ic-plan-step is-${state}${landed.includes(i) ? ' is-landed' : ''}`} style={landed.length ? { '--plan-delay': `${delay(i)}ms` } : undefined}>
          <span className="ic-plan-node" />
        </span>
      ))}
    </span>
  )
}

/** #467 The plan of a building card: its nodes, the real count, the step in hand. Read out as one sentence. */
function PlanTrack({ plan, cardId }) {
  const { done, total, current, next } = plan
  const item = current || next
  const step = item && translate(current ? 'board.planDoing' : 'board.planNext', { step: item.content })
  return (
    <div
      className="ic-card-live-strip ic-plan-track"
      role="img"
      aria-label={step ? translate('board.planSummaryAria', { done, total, step }) : translate('board.planProgress', { done, total })}
      data-testid={`todo-card-plan-${cardId}`}
    >
      <PlanBar plan={plan} />
      <span className="ic-plan-count ic-mono" style={{ minWidth: `${String(total).length * 2 + 1}ch` }}>{done}/{total}</span>
      {step && <span className="ic-plan-title" title={item.content}>{step}</span>}
    </div>
  )
}

/**
 * #55 Run effect, top-right of a running card: ring progress when a real fraction is known (0–1), otherwise an
 * indeterminate rotating arc + pulsing core. Cards carry no progress field today, so it is the pulse.
 */
function ProgressOrb({ progress = null }) {
  const known = typeof progress === 'number' && Number.isFinite(progress)
  const pct = known ? Math.max(0, Math.min(100, Math.round(progress * 100))) : 28
  return (
    <span className={`ic-card-orb ${known ? 'is-known' : 'is-pulse'}`} role="img" aria-label={known ? translate('board.running', { pct }) : translate('common.running')} title={known ? translate('board.running', { pct }) : translate('common.running')} data-testid="card-orb">
      <svg className="ic-card-orb-ring" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
        <circle className="ic-card-orb-track" cx="10" cy="10" r="7.5" />
        <circle className="ic-card-orb-arc" cx="10" cy="10" r="7.5" pathLength="100" strokeDasharray={`${pct} 100`} transform="rotate(-90 10 10)" />
      </svg>
      <span className="ic-card-orb-core" aria-hidden="true" />
    </span>
  )
}

/** Intersect the lane scroller with the grid, the phone's scrolling board pane and the viewport. */
function visiblePart(rect, grid, body) {
  let left = 0, top = 0, right = window.innerWidth, bottom = window.innerHeight
  for (const el of [grid, grid.closest('.ic-board-pane'), body]) {
    if (!el) continue
    const r = el.getBoundingClientRect()
    left = Math.max(left, r.left)
    top = Math.max(top, r.top)
    right = Math.min(right, r.right)
    bottom = Math.min(bottom, r.bottom)
  }
  left = Math.max(left, rect.left)
  top = Math.max(top, rect.top)
  right = Math.min(right, rect.right)
  bottom = Math.min(bottom, rect.bottom)
  return right > left && bottom > top ? { left, top, width: right - left, height: bottom - top } : null
}

/** All that the width of a lane can change in a card (see "Cards follow the width of their lane" in app.css). */
const LANE_STYLES = ['padding', 'gap', 'fontSize', 'lineHeight', 'webkitLineClamp', 'whiteSpace', 'display']

function makeGhost(el, to) {
  const ghost = el.cloneNode(true)
  ghost.removeAttribute('data-testid')
  ghost.removeAttribute('data-flip-id')
  ghost.dataset.ghostOf = el.dataset.flipId
  for (const n of ghost.querySelectorAll('[data-testid]')) n.removeAttribute('data-testid')
  ghost.classList.add('ic-flip-ghost')
  ghost.setAttribute('aria-hidden', 'true')
  ghost.inert = true
  // The body is outside the containers of the board and its lanes, so the copy is given what the card took from them.
  const copies = [ghost, ...ghost.querySelectorAll('*')]
  for (const [i, src] of [el, ...el.querySelectorAll('*')].entries()) {
    const css = getComputedStyle(src)
    for (const prop of LANE_STYLES) copies[i].style[prop] = css[prop]
    // Clamped text reads back as flow-root in Chromium, and is only clamped as a -webkit-box.
    if (css.webkitLineClamp !== 'none' && css.display !== 'none') copies[i].style.display = '-webkit-box'
  }
  Object.assign(ghost.style, { left: `${to.left}px`, top: `${to.top}px`, width: `${to.width}px`, height: `${to.height}px` })
  return ghost
}

function flyCard(el, ghost, from, to, { dx, dy }) {
  document.body.appendChild(ghost)
  const scale = from ? `scale(${from.width / to.width}, ${from.height / to.height})` : 'scale(1)'
  const anim = ghost.animate([
    { transform: `translate(${dx}px, ${dy}px) ${scale}` },
    { transform: 'translate(0px, 0px) scale(1)' },
  ], { duration: FLIP_MS, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' })
  el.style.visibility = 'hidden'
  return anim
}

/**
 * React's pre-mutation snapshot sees the actual scrolled source, even when this commit swaps two
 * rails. Only read geometry for moving cards. componentDidUpdate runs before the board's layout
 * effect so a completion can wait on the same animation.
 */
class LaneMotion extends React.Component {
  flights = new Map()

  getSnapshotBeforeUpdate(prev) {
    const { signature, gridRef, lanes } = this.props
    if (signature === prev.signature) return null
    if (document.documentElement.dataset.cardDragging) return []
    const grid = gridRef.current
    const old = new Map(prev.todos.map(c => [c.id, c.phase]))
    const moves = []
    for (const { col, visible } of lanes) {
      for (const { id } of visible) {
        const phase = old.get(id)
        if (!phase || col.phases.includes(phase)) continue
        const lane = KANBAN_COLUMNS.find(c => c.phases.includes(phase))?.id
        if (!lane) continue
        const selector = `[data-flip-id="${CSS.escape(id)}"]`
        const el = grid.querySelector(selector)
        const ghost = this.flights.get(id)?.ghost
        let from = (ghost || el)?.getBoundingClientRect()
        let laneRect
        if (!ghost && (!from || !visiblePart(from, grid, el.closest('.ic-kanban-col-body') || el.parentElement))) {
          from = null
          const anchor = grid.querySelector(`[data-testid="lane-rail-${lane}"], [data-testid="lane-${lane}"] .ic-kanban-col-head`)
          if (anchor) laneRect = visiblePart(anchor.getBoundingClientRect(), grid)
        }
        moves.push({ id, selector, from, laneRect })
      }
    }
    return moves
  }

  componentDidUpdate(prev, state, moves) {
    if (!moves) return
    const grid = this.props.gridRef.current
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    const reduced = prefersReducedMotion()
    const plans = []
    for (const { id, selector, from, laneRect } of moves) {
      const el = grid.querySelector(selector)
      if (!el) continue
      const to = el.getBoundingClientRect()
      if (!visiblePart(to, grid, el.closest('.ic-kanban-col-body') || el.parentElement)) continue
      const plan = planLaneMove(from, to, { laneRect, viewport })
      if (plan.mode === 'none' && !reduced) continue
      const ghost = !reduced && plan.mode === 'flip' ? makeGhost(el, to) : null
      plans.push({ id, el, from, to, plan, ghost })
    }
    this.followTargets()
    for (const { id, el, from, to, plan, ghost } of plans) {
      const anim = ghost
        ? flyCard(el, ghost, from, to, plan)
        : el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: reduced ? 160 : FADE_MS, easing: 'ease-out' })
      const done = () => {
        if (this.flights.get(id)?.anim !== anim) return
        if (ghost) {
          ghost.remove()
          el.style.visibility = ''
        }
        this.flights.delete(id)
      }
      this.flights.set(id, { el, ghost, anim, to, cancel: () => { anim.cancel(); done() } })
      anim.finished.then(done, done)
    }
  }

  // A fixed ghost lives outside all scrollers. Follow a scrolling destination, or release it
  // synchronously if the target was folded, filtered out, moved again or scrolled out of view.
  // #475 A phone scrolls its board without waiting for this script: the ghost would always be a frame behind, over the
  // text that slides past. The flight ends there, and the card is in its place.
  followTargets = event => {
    if (!this.flights.size) return
    if (event?.type === 'scroll' && this.props.phone) {
      for (const flight of [...this.flights.values()]) flight.cancel()
      return
    }
    const updates = []
    for (const flight of this.flights.values()) {
      const { el, ghost, to, cancel } = flight
      if (!el.isConnected) { updates.push(cancel); continue }
      if (!ghost) continue
      const rect = el.getBoundingClientRect()
      if (!visiblePart(rect, this.props.gridRef.current, el.closest('.ic-kanban-col-body') || el.parentElement)) updates.push(cancel)
      else updates.push(() => { ghost.style.translate = `${rect.left - to.left}px ${rect.top - to.top}px` })
    }
    for (const update of updates) update()
  }

  componentDidMount() {
    window.addEventListener('scroll', this.followTargets, true)
    window.addEventListener('resize', this.followTargets)
  }

  componentWillUnmount() {
    window.removeEventListener('scroll', this.followTargets, true)
    window.removeEventListener('resize', this.followTargets)
    for (const flight of this.flights.values()) flight.cancel()
  }

  render() { return null }
}

/** Multi-segment board progress ring coloured by unfinished lanes (active / review / todo); excludes done. */
export function ProgressRing({ done = 0, total = 0, counts = null, size = 16 }) {
  const model = computeProgressRingSegments({ counts, done, total })
  const r = (size - 3) / 2
  const c = size / 2
  const byId = Object.fromEntries(model.segments.map(s => [s.id, s]))
  const ringParams = {
    active: byId.active.count,
    activePct: byId.active.pct,
    review: byId.review.count,
    reviewPct: byId.review.pct,
    todo: byId.todo.count,
    todoPct: byId.todo.pct,
    total: model.total,
  }
  const ariaLabel = model.total > 0
    ? (model.done > 0
      ? translate('board.ringLabelWithDone', { ...ringParams, done: model.done })
      : translate('board.ringLabel', ringParams))
    : model.done > 0
      ? translate('board.ringAllDone', { done: model.done })
      : translate('board.ringEmpty')
  return (
    <svg
      className={`ic-progress-ring is-${model.state}`}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={ariaLabel}
      data-testid="board-progress-ring"
      data-ring-total={model.total}
      data-ring-done={model.done}
      data-ring-state={model.state}
    >
      <title>{ariaLabel}</title>
      <circle cx={c} cy={c} r={r} fill="none" className="ic-progress-ring-track" strokeWidth="2.1" />
      {model.segments.map(seg => (
        <circle
          key={seg.id}
          cx={c}
          cy={c}
          r={r}
          fill="none"
          className={`ic-progress-ring-seg is-${seg.id}${seg.count === 0 ? ' is-empty' : ''}`}
          strokeWidth="2.2"
          pathLength="100"
          strokeDasharray={`${seg.length} ${Math.max(0, 100 - seg.length)}`}
          strokeDashoffset={seg.start > 0 ? -seg.start : 0}
          strokeLinecap={seg.length > 98 ? 'butt' : 'round'}
          transform={`rotate(-90 ${c} ${c})`}
          data-segment={seg.id}
          data-count={seg.count}
          data-pct={seg.pct}
        />
      ))}
    </svg>
  )
}

/** 筛选 button + popover: keyword, stage, kind and Agent. Values apply immediately. */
export function BoardFilterButton({ filters, onChange, todos, agents, compact = false }) {
  const [open, setOpen] = useState(false)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 130, 'ic-pop-exit')
  useBackLayer(open, LAYER.sheet, () => setOpen(false))
  const wrapRef = useRef(null)
  const searchRef = useRef(null)
  const chips = activeFilterChips(filters, { todos, agents })
  const kindOpts = useMemo(() => kindFilterOptions(todos), [localeTag(), todos])
  const agentOpts = useMemo(() => agentFilterOptions(todos, agents), [localeTag(), todos, agents])

  useEffect(() => {
    if (!open) return undefined
    const onDown = e => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false)
    }
    const onKey = e => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) {
        // Prevent native <input type="search"> from clearing the active filter while the popover plays its exit transition.
        e.preventDefault()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    const t = setTimeout(() => searchRef.current?.focus(), 0)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      clearTimeout(t)
    }
  }, [open])

  const set = (key, value) => onChange?.({ ...filters, [key]: value })

  return (
    <div className="ic-filter-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`ic-btn sm ${chips.length > 0 ? 'ic-btn-soft-active' : ''} ${compact ? 'icon' : ''}`}
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={translate('board.searchAndFilterCards')}
        aria-label={translate('board.searchFilter')}
        data-testid="btn-board-filter"
      >
        <ListFilter size={14} />
        {!compact && <span>{translate('board.filter')}</span>}
        {chips.length > 0 && <span className="ic-filter-count" data-testid="board-filter-count">{chips.length}</span>}
      </button>
      {mounted && (
        <div
          className={`ic-filter-pop${closing ? ' is-closing' : ''}`}
          role="dialog"
          aria-label={translate('board.searchFilter')}
          data-testid="board-filter-pop"
          data-presence={closing ? 'closing' : 'open'}
          inert={closing ? true : undefined}
          onAnimationEnd={onAnimationEnd}
        >
          <label className="ic-filter-search">
            <OrbitSearchIcon size={14} />
            <input
              ref={searchRef}
              type="search"
              className="ic-filter-search-input"
              placeholder={translate('board.searchIdTitleOrOwner')}
              value={filters.search}
              onChange={e => set('search', e.target.value)}
              data-testid="input-board-search"
              {...imeGuardProps()}
            />
          </label>
          <div className="ic-filter-row">
            <span className="ic-filter-label">{translate('board.stage')}</span>
            <Choice size="md" value={filters.stage} onChange={value => set('stage', value)}
              data-testid="select-filter-stage" aria-label={translate('board.stage')}
              options={STAGE_FILTER_OPTIONS.map(o => ({
                ...o, icon: PHASE_META[o.value] && <span className={`ic-choice-dot ${PHASE_META[o.value].tone}`} />,
              }))} />
          </div>
          <div className="ic-filter-row">
            <span className="ic-filter-label">{translate('board.type')}</span>
            <Choice size="md" disabled={kindOpts.length <= 1 && filters.kind === 'all'} value={filters.kind} onChange={value => set('kind', value)}
              data-testid="select-filter-kind" aria-label={translate('board.type')}
              options={kindOpts} />
          </div>
          <div className="ic-filter-row">
            <span className="ic-filter-label">Agent</span>
            <Choice size="md" disabled={agentOpts.length <= 1 && filters.agentId === 'all'} value={filters.agentId} onChange={value => set('agentId', value)}
              data-testid="select-filter-agent" aria-label="Agent"
              options={agentOpts.map(o => {
                const agent = agents.find(a => a.id === o.value)
                return agent ? { ...agentOption(agent), label: o.label, detail: '' } : o
              })} />
          </div>
          <div className="ic-filter-foot">
            <span className="ic-hint">{chips.length > 0 ? translate('board.filtersActive', { count: chips.length }) : translate('board.noFilters')}</span>
            <button
              type="button"
              className="ic-btn ghost sm"
              disabled={chips.length === 0}
              onClick={() => onChange?.({ ...DEFAULT_BOARD_FILTERS })}
              data-testid="btn-board-filter-reset"
            >
              {translate('common.clearFilters')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Active filter chips under the board head; each chip clears its own filter. */
export function BoardFilterChips({ filters, onChange, todos, agents }) {
  const chips = activeFilterChips(filters, { todos, agents })
  if (chips.length === 0) return null
  return (
    <div className="ic-board-chips" data-testid="board-filter-chips">
      {chips.map(ch => (
        <button
          key={ch.key}
          type="button"
          className="ic-board-chip"
          onClick={() => onChange?.({ ...filters, [ch.key]: DEFAULT_BOARD_FILTERS[ch.key] })}
          title={translate('board.clearFilter', { label: ch.label })}
        >
          <span>{ch.label}</span>
          <X size={11} />
        </button>
      ))}
      <button type="button" className="ic-board-chip is-reset" onClick={() => onChange?.({ ...DEFAULT_BOARD_FILTERS })}>
        {translate('board.clearAll')}
      </button>
    </div>
  )
}

// #352 Memoized: while a card runs, the board renders every second. The language is not a prop, so the card has to
// subscribe to it itself.
const TodoCard = memo(function TodoCard({ card, projectsById, laneId = '', fx = false, now = 0, liveNow = 0, agents, modelWindows, contextWarnPercent, onSelectTodo, topicsById, activeTopicId, onSelectTopic }) {
  useI18n()
  const project = projectsById?.get(card.projectId)
  const projectLabel = project?.displayName || project?.name || card.projectName || card.projectId || translate('board.noProject')
  const pm = PHASE_META[card.phase] || { label: card.phase, tone: 'neutral' }
  const km = TODO_KIND_META[card.kind] || null
  const isReviewing = card.phase === 'reviewing'
  const builderAg = agents.find(a => a.id === card.agentId)
  const reviewerAg = agents.find(a => a.id === card.reviewerAgentId)
  const ag = isReviewing ? (reviewerAg || builderAg) : builderAg
  const activeModelState = isReviewing ? (card.reviewModelState || null) : card.modelState
  const activeConfigId = isReviewing ? (card.reviewActiveConfigId || '') : card.activeConfigId
  const cardModel = formatActiveModelLabel(activeModelState, ag, activeConfigId, { modelWindows, warnPercent: contextWarnPercent })
  const modelShort = cardModel?.fullModel ? formatCardModelName(cardModel.fullModel) : ''
  // #482 Only a tier the session read back gets the badge. A requested tier that did not take effect is said in the tooltip.
  const speedTier = confirmedSpeedTier(activeModelState)
  const speedMissed = ['unsupported', 'rejected'].includes(activeModelState?.speedStatus)
    ? { fast: 'Fast', ultrafast: 'Ultrafast', off: translate('board.speedStandard') }[activeModelState.requestedSpeedMode]
    : ''
  const modelTitle = [
    isReviewing ? translate('board.reviewModel') : translate('board.buildModel'),
    cardModel?.fullModel,
    cardModel ? translate('board.reasoning', { effort: cardModel.effortLabel }) : '',
    speedMissed ? translate('board.speedNotApplied', { tier: speedMissed }) : '',
    kernelText(cardModel?.reason) || '',
  ]
    .filter(Boolean)
    .join(' · ')
  const modelEl = modelShort
    ? <span className="ic-todo-card-model" title={modelTitle} data-testid={`todo-card-model-${card.id}`}>{modelShort}</span>
    : null
  const running = ['building', 'reviewing', 'merging'].includes(card.phase)
  const liveTelemetry = running ? formatCardLiveActivity(card, liveNow) : null
  const plan = card.phase === 'building' ? buildPlanTrack(card.agentTodos) : null
  const reported = !['done', 'closed'].includes(card.phase) ? String(card.progress || '').trim() : ''
  // write_todos also stores the step in hand as the progress line. The plan row already says it.
  const progressText = reported === plan?.current?.content.trim() ? '' : reported
  const progressSummary = progressText ? formatCardProgressSummary(progressText) : ''
  const progressTitle = progressText
    ? (card.progressUpdatedAt > 0
        ? translate('board.progressTitleWithTime', { time: formatShanghaiTime(card.progressUpdatedAt), progress: progressText })
        : translate('board.progressTitle', { progress: progressText }))
    : ''
  // #80 Which topic the card came from (todoCardStub carries topicId). Own line at the bottom of the card so it
  // never takes width from avatar > owner > model (#54 order); a missing / archived topic says so instead of
  // rendering blank.
  const topicRef = resolveCardTopic(card, topicsById)
  // #147 Done cards: how long ago they completed, refreshed by the board's minute `now` tick. It sits at the right
  // end of the foot's last line (topic, else facts, else a line of its own) and wraps below rather than narrowing it.
  const doneAge = formatDoneAge(card, now)
  const doneAgeEl = doneAge && (
    <span
      className="ic-todo-card-done-age"
      title={doneAge.title}
      data-testid={`todo-card-done-age-${card.id}`}
      data-done-unit={doneAge.unit}
      data-done-n={doneAge.n}
    >
      {doneAge.label}
    </span>
  )
  const jumpTopic = e => {
    e.stopPropagation()
    e.preventDefault()
    if (topicRef?.ok) onSelectTopic?.(topicRef.topicId)
  }

  const draggingSelfRef = useRef(false)
  useEffect(() => () => {
    if (draggingSelfRef.current && typeof document !== 'undefined') {
      delete document.documentElement.dataset.cardDragging
    }
    draggingSelfRef.current = false
  }, [])

  const handleDragStart = e => {
    const serialized = serializeDraggedCard(card)
    if (!serialized || !e.dataTransfer) return
    e.dataTransfer.setData(CARD_DRAG_MIME, serialized)
    e.dataTransfer.effectAllowed = 'copy'
    draggingSelfRef.current = true
    if (typeof document !== 'undefined') document.documentElement.dataset.cardDragging = 'true'
  }
  const handleDragEnd = () => {
    draggingSelfRef.current = false
    if (typeof document !== 'undefined') delete document.documentElement.dataset.cardDragging
  }

  const alerts = []
  if (card.kind === 'deploy' && card.gateOwner === 'human' && !card.deployApprovedAt) alerts.push({ key: 'deploy', tone: 'warn', label: translate('board.approvalRequired') })
  if (card.stall?.suspicious) alerts.push({ key: 'stall', tone: 'danger', label: translate('board.possibleStall') })
  if (card.deliverable && card.deliverable.delivered === false) alerts.push({ key: 'deliv', tone: 'warn', label: translate('board.deliveryCheckFailed') })
  if (card.phase === 'confirm' && card.hasQuestion) alerts.push({ key: 'q', tone: 'warn', label: translate('board.awaitingReply') })

  const facts = []
  if (card.diffCount > 0) facts.push({ key: 'diff', tone: '', label: translate('board.files', { diffCount: card.diffCount }), title: translate('board.filesChanged', { diffCount: card.diffCount }) })
  if (card.review?.verdict || card.review?.stale) {
    const isStale = Boolean(card.review.stale)
    const isInconclusive = card.review.verdict === 'INCONCLUSIVE'
    const ok = !isStale && card.review.verdict === 'APPROVED'
    const reviewTitle = isStale
      ? translate('board.reviewExpired', { value: card.review.staleReason ? translate('common.detail', { detail: kernelText(card.review.staleReason) }) : '' })
      : isInconclusive
        ? translate('board.reviewPendingNoVerdict', { value: card.review.summary ? translate('common.detail', { detail: card.review.summary }) : '' })
        : `${ok ? translate('board.approved') : translate('board.changesRequested')}${card.review.summary ? translate('common.detail', { detail: card.review.summary }) : ''}`
    facts.push({
      key: 'review',
      tone: isStale ? 'danger' : (ok ? 'success' : 'warn'),
      ok: isStale ? false : (isInconclusive ? undefined : ok),
      srText: isStale ? translate('board.expired') : (isInconclusive ? translate('phase.confirm') : undefined),
      label: isStale ? translate('board.reviewExpired2') : (isInconclusive ? translate('board.reviewPending') : translate('board.review')),
      title: reviewTitle,
    })
  }
  if (card.testGate?.executed) {
    const ok = card.testGate.exitCode === 0
    facts.push({ key: 'gate', tone: ok ? 'success' : 'danger', ok, label: translate('board.checks'), title: `${ok ? translate('board.checksPassed') : translate('board.checksFailed')}${card.testGate.summary ? translate('common.detail', { detail: gateSummary(card.testGate.summary) }) : ''}` })
  }
  const doneAgeTail = !doneAge ? '' : topicRef ? 'topic' : facts.length > 0 ? 'facts' : 'own'
  const topicEl = topicRef && (
    <span
      className={`ic-todo-card-topic ${topicRef.ok ? '' : 'is-missing'} ${topicRef.ok && topicRef.topicId === activeTopicId ? 'is-current' : ''}`}
      role={topicRef.ok ? 'button' : undefined}
      tabIndex={topicRef.ok ? 0 : undefined}
      aria-disabled={topicRef.ok ? undefined : 'true'}
      title={topicRef.ok ? translate('board.goToTopic', { title: topicRef.title }) : topicRef.title}
      aria-label={topicRef.ok ? translate('board.goToTopic2', { title: topicRef.title }) : topicRef.title}
      data-testid={`todo-card-topic-${card.id}`}
      data-topic-id={topicRef.topicId}
      data-topic-ok={topicRef.ok ? 'true' : 'false'}
      onClick={topicRef.ok ? jumpTopic : e => e.stopPropagation()}
      onKeyDown={e => {
        if (topicRef.ok && (e.key === 'Enter' || e.key === ' ')) jumpTopic(e)
      }}
    >
      <MessageSquare size={11} strokeWidth={1.8} aria-hidden="true" />
      <span className="ic-todo-card-topic-text">{topicRef.label}</span>
    </span>
  )

  return (
    <button
      type="button"
      draggable
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      className={`ic-todo-card ${running ? 'is-running' : ''} ${running && fx ? 'has-fx' : ''}`}
      onClick={() => onSelectTodo?.(card.id)}
      title={translate('board.openDetailsOrDragIntoChat')}
      data-testid={`todo-card-${card.id}`}
      data-flip-id={card.id}
      data-lane={laneId}
    >
      {running && fx && <span className="ic-card-beam" aria-hidden="true" data-testid="card-beam" />}
      <div className="ic-todo-card-head">
        <span className="ic-todo-card-num">#{card.number}</span>
        {km && card.kind !== 'code' && (
          <span className={`ic-badge ${km.tone} ic-todo-card-kind`} title={isCodeKind(card.kind) ? translate('board.codeTask') : translate('board.nonCodeTask')}>
            {km.label}
          </span>
        )}
        <span className={`ic-badge ${pm.tone} ic-todo-card-phase`}>{pm.label}</span>
        {running && fx && <ProgressOrb />}
      </div>
      <div className="ic-todo-card-title" title={card.title}>{card.title}</div>
      {projectsById && (
        <span className="ic-badge ic-todo-card-project" title={projectLabel} data-testid="card-project">
          <ProjectAvatar project={project} size={15} />
          <span>{projectLabel}</span>
          {/* the card is a <button>: tooltip-only badge, never a link */}
          <ProjectGithubBadge project={project} interactive={false} />
        </span>
      )}
      {liveTelemetry && (
        <div className="ic-card-live-strip" title={liveTelemetry.title} data-testid={`todo-card-live-${card.id}`}>
          <span className={`ic-card-live-icon${liveTelemetry.icon === 'thinking' ? ' is-thinking' : ''}`} aria-hidden="true">
            {liveTelemetry.icon === 'thinking'
              ? <OrbitThinkingIcon size={12} strokeWidth={1.8} />
              : liveTelemetry.icon === 'tool'
                ? <Wrench size={11} strokeWidth={2} />
                : <Loader2 size={11} strokeWidth={2} className="ic-spin" />}
          </span>
          <span className="ic-card-live-text">{liveTelemetry.label}</span>
          {liveTelemetry.toolCountText && (
            <span className="ic-card-live-meta ic-mono">{liveTelemetry.toolCountText}</span>
          )}
          {liveTelemetry.elapsedText && (
            <span className="ic-card-live-elapsed ic-mono">
              <Clock size={10} aria-hidden="true" />
              {liveTelemetry.elapsedText}
            </span>
          )}
        </div>
      )}
      {plan && <PlanTrack plan={plan} cardId={card.id} />}
      {progressSummary && (
        <div
          className="ic-todo-card-progress"
          title={progressTitle}
          aria-label={progressTitle}
          data-testid={`todo-card-progress-${card.id}`}
        >
          {/* A wide lane has room for more than the summary; app.css shows one of the two. */}
          {progressSummary.endsWith('…') && <span className="ic-todo-card-progress-text is-full">{progressText}</span>}
          <span className="ic-todo-card-progress-text" data-testid={`todo-card-progress-text-${card.id}`}>{progressSummary}</span>
        </div>
      )}
      {alerts.length > 0 && (
        <div className="ic-todo-card-alerts">
          {alerts.map(a => <span key={a.key} className={`ic-badge ${a.tone}`} title={a.title || a.label}>{a.label}</span>)}
        </div>
      )}
      {card.phase === 'failed' && card.lastErrorRemedy && (
        <div className="ic-todo-card-remedy" title={kernelText(card.lastErrorRemedy)}>
          <span className="ic-todo-card-remedy-text">{translate('board.suggestedAction')}{kernelText(card.lastErrorRemedy)}</span>
        </div>
      )}
      {(ag || modelShort || facts.length > 0 || topicRef || doneAge) && (
        <div className="ic-todo-card-foot">
          {(ag || modelShort) && (
            <div className="ic-todo-card-foot-row">
              {ag && (
                <span
                  className="ic-todo-card-owner"
                  data-testid={`todo-card-assignee-${card.id}`}
                  data-assignee-role={isReviewing ? 'reviewer' : 'builder'}
                  title={translate('common.labelValue', { label: isReviewing ? translate('board.reviewer') : translate('board.owner'), value: ag.name })}
                >
                  <AgentAvatar agent={ag} role={isReviewing ? 'reviewer' : 'builder'} size={18} testId={`card-avatar-${card.id}`} />
                  <span className="ic-todo-card-owner-name">{ag.name}</span>
                </span>
              )}
              {speedTier && modelEl
                ? (
                  <span className="ic-todo-card-run">
                    {modelEl}
                    <span
                      className="ic-todo-card-speed"
                      title={translate(speedTier === 'fast' ? 'board.speedFast' : 'board.speedUltrafast')}
                      data-testid={`card-speed-badge-${card.id}`}
                    >
                      {speedTier === 'fast' ? 'Fast' : 'Ultra'}
                    </span>
                  </span>
                )
                : modelEl}
            </div>
          )}
          {facts.length > 0 && (
            <div className="ic-todo-card-facts">
              {facts.map(f => (
                <span key={f.key} className={`ic-fact ${f.tone}`} title={f.title || f.label}>
                  {f.ok === true && <Check size={11} strokeWidth={2.4} aria-hidden="true" />}
                  {f.ok === false && <X size={11} strokeWidth={2.4} aria-hidden="true" />}
                  <span>{f.label}</span>
                  {f.ok !== undefined && <span className="ic-sr-only">{f.srText || (f.ok ? translate('common.passed') : (f.key === 'review' ? translate('board.returned') : translate('common.failed')))}</span>}
                </span>
              ))}
              {doneAgeTail === 'facts' && doneAgeEl}
            </div>
          )}
          {doneAgeTail === 'topic' || doneAgeTail === 'own'
            ? <div className="ic-todo-card-foot-tail">{topicEl}{doneAgeEl}</div>
            : topicEl}
        </div>
      )}
    </button>
  )
})

// "To do" lane: compact two-row entries for active schedules (cards + topics), in a section pinned atop the lane.
// A card entry keeps the board card contract (detail drawer on click, drag into the composer, data-flip-id /
// data-lane for FLIP, .ic-todo-card-title for the drag ghost).
const NO_SCHEDULES = Object.freeze([])
// A cross-year time (`2027/03/09 09:00`) is the longest second row; narrow lanes drop the project tag / +N for it.
const WHEN_YEAR_RE = /\d{4}\//

function ScheduledProjectTag({ project, fallback = '' }) {
  const label = project?.displayName || project?.name || fallback
  if (!label) return null
  return (
    <span className="ic-todo-sched-project" title={label} data-testid="todo-sched-project">
      <ProjectAvatar project={project} size={14} />
      <span className="ic-todo-sched-project-name">{label}</span>
    </span>
  )
}

function ScheduledTodoCard({ entry, projectsById, laneId = '', nowMs = 0, onSelectTodo }) {
  const { card, schedule, scheduleCount } = entry
  const draggingSelfRef = useRef(false)
  useEffect(() => () => {
    if (draggingSelfRef.current && typeof document !== 'undefined') delete document.documentElement.dataset.cardDragging
    draggingSelfRef.current = false
  }, [])
  const handleDragStart = e => {
    const serialized = serializeDraggedCard(card)
    if (!serialized || !e.dataTransfer) return
    e.dataTransfer.setData(CARD_DRAG_MIME, serialized)
    e.dataTransfer.effectAllowed = 'copy'
    draggingSelfRef.current = true
    if (typeof document !== 'undefined') document.documentElement.dataset.cardDragging = 'true'
  }
  const handleDragEnd = () => {
    draggingSelfRef.current = false
    if (typeof document !== 'undefined') delete document.documentElement.dataset.cardDragging
  }
  const project = projectsById?.get(card.projectId)
  const when = formatScheduleCompact(schedule, { nowMs })
  return (
    <button
      type="button"
      draggable
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      className="ic-todo-card is-scheduled-compact"
      onClick={() => onSelectTodo?.(card.id)}
      title={scheduledEntryTooltip(entry, { nowMs })}
      data-testid={`todo-card-${card.id}`}
      data-flip-id={card.id}
      data-lane={laneId}
      data-scheduled-compact="true"
      data-scheduled-kind="card"
      data-schedule-id={schedule?.id || ''}
      data-when-year={WHEN_YEAR_RE.test(when) ? 'true' : undefined}
    >
      <span className="ic-todo-sched-row">
        <span className="ic-todo-card-num">#{card.number}</span>
        <span className="ic-todo-card-title">{card.title}</span>
      </span>
      <span className="ic-todo-sched-row is-meta">
        <Clock size={12} aria-hidden="true" className="ic-todo-sched-clock" />
        <span className="ic-todo-sched-when" data-testid={`todo-sched-when-${card.id}`}>{when}</span>
        {scheduleCount > 1 && (
          <span className="ic-todo-sched-more" title={translate('boardScheduledSection.moreRules', { count: scheduleCount - 1 })} data-testid={`todo-sched-more-${card.id}`}>+{scheduleCount - 1}</span>
        )}
        {projectsById && <ScheduledProjectTag project={project} fallback={card.projectName || card.projectId || ''} />}
      </span>
    </button>
  )
}

function ScheduledTopicItem({ entry, projectsById, activeTopicId = '', nowMs = 0, onSelectTopic }) {
  const { schedule, topicTitle } = entry
  const project = projectsById?.get(entry.projectId)
  const when = formatScheduleCompact(schedule, { nowMs })
  return (
    <button
      type="button"
      className={`ic-todo-card is-scheduled-compact is-scheduled-topic ${schedule.topicId === activeTopicId ? 'is-current' : ''}`}
      onClick={() => onSelectTopic?.(schedule.topicId)}
      title={scheduledEntryTooltip(entry, { nowMs })}
      aria-label={translate('boardScheduledSection.openTopic', { title: entry.title })}
      data-testid={`todo-schedule-topic-${schedule.id}`}
      data-topic-id={schedule.topicId}
      data-scheduled-compact="true"
      data-scheduled-kind="topic"
      data-when-year={WHEN_YEAR_RE.test(when) ? 'true' : undefined}
    >
      <span className="ic-todo-sched-row">
        <span className="ic-todo-sched-topic-badge">{translate('boardScheduledSection.topicBadge')}</span>
        <span className="ic-todo-card-title">{entry.title}</span>
      </span>
      <span className="ic-todo-sched-row is-meta">
        <Clock size={12} aria-hidden="true" className="ic-todo-sched-clock" />
        <span className="ic-todo-sched-when">{when}</span>
        <span className="ic-todo-sched-topic-name" data-testid={`todo-schedule-topic-name-${schedule.id}`}>
          <MessageSquare size={12} strokeWidth={1.8} aria-hidden="true" />
          <span>{[entry.topicCode, topicTitle].filter(Boolean).join(' ')}</span>
        </span>
        {projectsById && project && <ScheduledProjectTag project={project} />}
      </span>
    </button>
  )
}

function TodoScheduledSection({ items, expanded, onToggle, projectsById, laneId, nowMs, activeTopicId, onSelectTodo, onSelectTopic, hasRegularBelow = false }) {
  const count = items.length
  return (
    <section className={`ic-todo-sched ${expanded ? 'is-open' : 'is-folded'}${hasRegularBelow ? ' has-regular-below' : ''}`} data-testid="todo-scheduled-section" data-regular-below={hasRegularBelow ? 'true' : 'false'}>
      <button
        type="button"
        className="ic-todo-sched-toggle"
        aria-expanded={expanded}
        onClick={onToggle}
        title={translate('boardScheduledSection.hint')}
        aria-label={translate(expanded ? 'boardScheduledSection.collapse' : 'boardScheduledSection.expand', { count })}
        data-testid="todo-scheduled-toggle"
      >
        <Clock size={13} aria-hidden="true" />
        <span className="ic-todo-sched-toggle-title">{translate('boardScheduledSection.title')}</span>
        <span className="ic-count-pill" data-testid="todo-scheduled-count">{count}</span>
        <ChevronDown size={13} aria-hidden="true" className="ic-todo-sched-chevron" />
      </button>
      {expanded && (
        <div className="ic-todo-sched-list">
          {items.map(entry => (entry.kind === 'card'
            ? <ScheduledTodoCard key={entry.key} entry={entry} projectsById={projectsById} laneId={laneId} nowMs={nowMs} onSelectTodo={onSelectTodo} />
            : <ScheduledTopicItem key={entry.key} entry={entry} projectsById={projectsById} activeTopicId={activeTopicId} nowMs={nowMs} onSelectTopic={onSelectTopic} />))}
        </div>
      )}
    </section>
  )
}

/**
 * Four-lane board: each lane folds into a 44px rail (persisted), empty lanes fold automatically when the
 * pane is too narrow, and the done lane shows the last 7 days by default with a 「全部」 switch.
 */
const Lanes = memo(function Lanes({
  todos,
  boardScope,
  activeProjectId = '',
  filters = DEFAULT_BOARD_FILTERS,
  projects = [],
  filtered = false,
  agents = [],
  modelWindows = {},
  contextWarnPercent = 80,
  boardWidth = 0,
  phone = false,
  onSelectTodo,
  onOpenCreateTodo,
  onClearFilters,
  topicsById = null,
  activeTopicId = '',
  onSelectTopic,
  doneMore = null,
  onLoadMoreDone,
  schedules = NO_SCHEDULES,
  gridRef,
  touchRef,
}) {
  useI18n()
  const [userFolds, setUserFolds] = useState(() => readLaneFolds(LANE_IDS))
  const [doneWindow, setDoneWindowState] = useState(() => readDoneWindow())
  // Reset before rendering a different view, even when switching back. Live snapshots keep the same limit.
  const doneView = JSON.stringify([doneWindow, boardScope, activeProjectId, filters])
  const [donePage, setDonePage] = useState(null)
  const doneLimit = donePage?.view === doneView ? donePage.limit : DONE_LANE_PAGE_SIZE
  if (donePage && donePage.view !== doneView) setDonePage(null)
  const [now, setNow] = useState(() => Date.now())
  const [liveNow, setLiveNow] = useState(() => Date.now())
  const prevModesRef = useRef(null)
  const [pickedLane, setPickedLane] = useState('')
  const [edges, setEdges] = useState({ left: false, right: false })

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60 * 1000)
    return () => clearInterval(t)
  }, [])

  const projectsById = useMemo(() => boardScope === 'all' ? new Map(projects.map(p => [p.id, p])) : null, [boardScope, projects])
  const windows = useMemo(() => KANBAN_COLUMNS.map(col => {
    const all = sortLaneCards(todos.filter(t => col.phases.includes(t.phase)), col.id)
    if (col.id !== 'done') return { col, cards: all, total: all.length, olderCount: 0 }
    const win = doneLaneWindow(all, now, doneWindow)
    return { col, cards: win.shown, total: all.length, olderCount: win.older.length }
  }), [todos, now, doneWindow])
  // "Scheduled" section of the todo lane: card entries come out of the lane's cards, topic entries are extra lane
  // items (counted in the lane / rail pills, never in FLIP measurements).
  const todoSched = useMemo(() => buildTodoScheduledView({
    cards: windows.find(w => w.col.id === 'todo')?.cards || [], schedules, topicsById, boardScope, activeProjectId, filters,
  }), [windows, schedules, topicsById, boardScope, activeProjectId, filters])
  const [schedCollapsed, setSchedCollapsed] = useState(() => readScheduledCollapsed())
  const schedFilterView = JSON.stringify(filters)
  const [schedFilterFold, setSchedFilterFold] = useState(null)
  // A search / filter that hits the section opens it (no write); folding it by hand holds for that filter only.
  const schedExpanded = filtered && todoSched.items.length > 0
    ? (schedFilterFold?.view === schedFilterView ? schedFilterFold.open : true)
    : !schedCollapsed
  const toggleSched = () => {
    if (filtered && todoSched.items.length > 0) setSchedFilterFold({ view: schedFilterView, open: !schedExpanded })
    else setSchedCollapsed(writeScheduledCollapsed(!schedCollapsed))
  }

  // Keep the full window for counts and lane membership. Only visible cards enter JSX and FLIP measurements.
  const lanes = useMemo(() => lanesInOrder(windows, phone).map(lane => ({
    ...lane,
    visible: lane.col.id === 'done' ? lane.cards.slice(0, doneLimit) : lane.cards,
    ...(lane.col.id === 'todo' && todoSched.topicEntries.length > 0 ? { cards: [...lane.cards, ...todoSched.topicEntries] } : {}),
  })), [windows, phone, doneLimit, todoSched])
  // Regular todo cards rendered below the pinned "Scheduled" section (scheduled cards excluded).
  const todoRegular = useMemo(() => {
    const v = lanes.find(l => l.col.id === 'todo')?.visible || []
    return todoSched.items.length > 0 ? v.filter(c => !todoSched.scheduledIds.has(c.id)) : v
  }, [lanes, todoSched])

  const hasRunningCards = useMemo(() => (lanes.find(l => l.col.id === 'active')?.cards?.length || 0) > 0, [lanes])
  useEffect(() => {
    if (!hasRunningCards) return undefined
    setLiveNow(Date.now())
    const t = setInterval(() => { if (!touchRef.current?.busy()) setLiveNow(Date.now()) }, 1000)
    return () => clearInterval(t)
  }, [hasRunningCards])

  // Clear global card-drag attribute defensively if drag ends outside the card.
  useEffect(() => {
    const clear = () => { if (typeof document !== 'undefined') delete document.documentElement.dataset.cardDragging }
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    return () => {
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
      clear()
    }
  }, [])

  const fxIds = pickFxCards(lanes.find(l => l.col.id === 'active')?.cards) // #55 ≤6 animated run effects

  const counts = Object.fromEntries(lanes.map(l => [l.col.id, l.cards.length]))
  const singleLane = boardSingleLane(boardWidth, phone)
  const first = phone && counts.review ? 'review' : ''
  const shownLane = singleLane ? resolveSingleLane(pickedLane || first, counts, LANE_IDS) : ''
  const switchRef = useRef(null)
  useLayoutEffect(() => {
    if (!phone) return
    const bar = switchRef.current
    const tab = bar.querySelector('[aria-selected="true"]')
    // Only the strip scrolls sideways, even when the board is far down a long list.
    const reveal = () => {
      const start = tab.offsetLeft - bar.scrollLeft
      const end = start + tab.offsetWidth - bar.clientWidth
      if (start < 0 || end > 0) bar.scrollLeft += start < 0 ? start : end
    }
    const sizes = new ResizeObserver(reveal)
    sizes.observe(bar)
    sizes.observe(tab)
    return () => sizes.disconnect()
  }, [phone, shownLane])

  const pickLane = id => {
    if (phone && id !== shownLane) gridRef.current.closest('.ic-board-pane')?.scrollTo({ top: 0, behavior: 'instant' })
    setPickedLane(id)
  }

  // Leave both manual folds and the wide board's auto-rail hysteresis intact while switching lanes.
  const modes = singleLane
    ? Object.fromEntries(LANE_IDS.map(id => [id, 'open']))
    : resolveLaneModes({ laneIds: LANE_IDS, counts, userFolds, boardWidth, phone, prevModes: prevModesRef.current })
  if (!singleLane) prevModesRef.current = modes

  // Deterministic structural key so FLIP layout measurements NEVER fire on unrelated parent renders or 1s ticks.
  const lanesSignature = useMemo(() => {
    const modeSig = singleLane ? `single:${shownLane}` : LANE_IDS.map(id => `${id}:${modes[id]}`).join(',')
    const cardSig = lanes.map(l => `${l.col.id}[${l.visible.map(c => `${c.id}@${c.phase}:${c.updatedAt || 0}`).join('|')}]`).join(';')
    return `${modeSig}::${cardSig}`
  }, [lanes, modes, singleLane, shownLane])

  // #55 Burst once per observed completion, after its cross-lane flight.
  const motionRef = useRef(null)
  const seenRef = useRef(null)
  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!grid || typeof window === 'undefined') return
    const reduced = prefersReducedMotion()
    const prevSeen = seenRef.current
    const finished = detectCompletions(prevSeen, todos).filter(card => shouldCelebrate(completionKey(card)))
    // Several cards finishing in one snapshot share the global particle budget, each still gets its burst.
    const share = Math.max(12, Math.floor(CONFETTI_MAX_PARTICLES / Math.max(1, finished.length)))
    for (const card of finished) {
      const fire = () => requestAnimationFrame(() => {
        const el = grid.querySelector(`[data-flip-id="${CSS.escape(card.id)}"]`)
        if (!grid.isConnected || (el && el.dataset.lane !== 'done')) return
        const target = el || grid.querySelector('[data-testid="lane-rail-done"]')
        if (target) burstAt(target.getBoundingClientRect(), { el, reduced, count: share })
      })
      const anim = motionRef.current.flights.get(card.id)?.anim
      if (anim) anim.finished.then(fire, fire)
      else fire()
    }
    seenRef.current = advanceSeen(prevSeen, todos)
  }, [lanesSignature]) // eslint-disable-line react-hooks/exhaustive-deps

  // Lanes that do not fit scroll sideways inside the grid; fade the edge that still hides lanes.
  const updateEdges = () => {
    const el = gridRef.current
    if (!el || phone) return
    const left = el.scrollLeft > 2
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    setEdges(prev => (prev.left === left && prev.right === right ? prev : { left, right }))
  }
  useEffect(() => {
    updateEdges()
  }, [lanesSignature, boardWidth, phone])

  // Pause CSS animations on running cards scrolled outside the visible board viewport. #475 While a finger moves a
  // phone's board the switch waits: each one restyles a whole card and rebuilds its layers, in the middle of the glide.
  // A new list switches only what has changed. Clearing all of them first restyled every running card twice.
  useEffect(() => {
    const grid = gridRef.current
    if (!grid || typeof IntersectionObserver !== 'function') return undefined
    for (const el of grid.querySelectorAll('.ic-todo-card[data-offscreen]:not(.has-fx)')) delete el.dataset.offscreen
    const fxCards = grid.querySelectorAll('.ic-todo-card.has-fx')
    if (!fxCards.length) return undefined
    const touch = touchRef.current
    const due = new Map()
    const apply = () => {
      for (const [el, visible] of due) {
        if (visible) delete el.dataset.offscreen
        else if (!el.dataset.offscreen) el.dataset.offscreen = 'true'
      }
      due.clear()
    }
    const io = new IntersectionObserver(entries => {
      for (const entry of entries) due.set(entry.target, entry.isIntersecting)
      if (!touch?.busy()) apply()
    }, { root: null, threshold: 0.01 })
    for (const el of fxCards) io.observe(el)
    const off = touch?.onRest(apply)
    return () => {
      io.disconnect()
      off?.()
    }
  }, [lanesSignature, phone])

  const toggleLane = id => {
    setUserFolds(prev => writeLaneFolds({ ...prev, [id]: modes[id] !== 'rail' }))
  }
  const setDoneWindow = mode => setDoneWindowState(writeDoneWindow(mode))

  return (
    <div className={`ic-kanban-wrap ${edges.left ? 'has-more-left' : ''} ${edges.right ? 'has-more-right' : ''}${singleLane ? ' is-single-lane' : ''}`}>
    {singleLane && (
      <div ref={switchRef} className="ic-lane-switch" role="tablist" aria-label={translate('boardSingleLane.switchLabel')} data-testid="lane-switch">
        {lanes.map(({ col }) => (
          <button
            key={col.id}
            type="button"
            role="tab"
            aria-selected={col.id === shownLane}
            className={`ic-lane-switch-btn ${col.id === shownLane ? 'is-active' : ''}`}
            onClick={() => pickLane(col.id)}
            title={translate('common.labelValue', { label: col.title, value: col.hint || '' })}
            data-testid={`lane-switch-${col.id}`}
          >
            <LaneMark lane={col.id} />
            <span className="ic-lane-switch-title">{col.title}</span>
            <span className="ic-count-pill">{counts[col.id]}</span>
          </button>
        ))}
      </div>
    )}
    <div
      ref={gridRef}
      className="ic-kanban-grid"
      style={singleLane
        ? { gridTemplateColumns: 'minmax(0, 1fr)' }
        : !phone && LANE_IDS.some(id => modes[id] === 'rail')
          ? { gridTemplateColumns: laneGridTemplate(LANE_IDS, modes) }
          : undefined}
      onScroll={updateEdges}
      data-testid="kanban-grid"
    >
      <LaneMotion ref={motionRef} gridRef={gridRef} signature={lanesSignature} todos={todos} lanes={lanes} phone={phone} />
      {lanes.map(({ col, cards, visible, total, olderCount }) => {
        if (singleLane && col.id !== shownLane) return null
        const localRemaining = cards.length - visible.length
        const isActiveCol = col.id === 'active'
        const hasRunning = isActiveCol && cards.length > 0
        if (modes[col.id] === 'rail') {
          const label = col.id === 'done' && doneWindow === '7d'
            ? translate('board.in7DaysTotal', { title: col.title, count: cards.length, total })
            : translate('board.cards', { title: col.title, count: cards.length })
          return (
            <button
              key={col.id}
              type="button"
              className={`ic-kanban-rail ${hasRunning ? 'col-active' : ''}`}
              onClick={() => toggleLane(col.id)}
              title={translate('board.expand', { title: col.title, label })}
              aria-label={translate('board.expand2', { title: col.title, label })}
              data-testid={`lane-rail-${col.id}`}
            >
              <ChevronRight size={13} className="ic-kanban-rail-chevron" />
              <LaneMark lane={col.id} running={hasRunning} />
              <span className="ic-kanban-rail-title" aria-hidden="true">{col.title}</span>
              <span className={`ic-count-pill ${hasRunning ? 'accent-pill' : ''}`} aria-hidden="true">{cards.length}</span>
            </button>
          )
        }
        return (
          <div key={col.id} className={`ic-kanban-col ${hasRunning ? 'col-active' : ''}`} data-testid={`lane-${col.id}`}>
            <div className="ic-kanban-col-head">
              <span className="ic-kanban-col-title" title={translate('common.labelValue', { label: col.title, value: col.hint || '' })}>
                <LaneMark lane={col.id} running={hasRunning} />
                <span className="ic-kanban-col-title-text">{col.title}</span>
                <span className={`ic-count-pill ${hasRunning ? 'accent-pill' : ''}`} data-testid={`lane-count-${col.id}`}>{cards.length}</span>
              </span>
              <span className="ic-kanban-col-actions">
                {col.id === 'done' && (total > 0 || doneMore?.hasMore) && (
                  <button
                    type="button"
                    className={`ic-lane-window-btn ${doneWindow === 'all' ? 'is-all' : ''}`}
                    onClick={() => setDoneWindow(doneWindow === 'all' ? '7d' : 'all')}
                    aria-pressed={doneWindow === 'all'}
                    title={doneWindow === 'all'
                      ? translate('board.showingAllCardsClickForThe', { total })
                      : (olderCount > 0 ? translate('board.showing7DaysClickToInclude', { olderCount }) : translate('board.showing7DaysClickForAll'))}
                    data-testid="lane-done-window-toggle"
                  >
                    {doneWindow === 'all' ? translate('common.all') : translate('board.lastWeek')}
                  </button>
                )}
                {!phone && !singleLane && (
                  <button
                    type="button"
                    className="ic-lane-fold-btn"
                    onClick={() => toggleLane(col.id)}
                    aria-label={translate('board.collapse', { title: col.title })}
                    title={translate('board.collapse', { title: col.title })}
                    data-testid={`lane-fold-${col.id}`}
                  >
                    <ChevronLeft size={13} />
                  </button>
                )}
              </span>
            </div>
            <div className="ic-kanban-col-body">
              {cards.length === 0 ? (
                <div className="ic-kanban-empty-slot" data-testid={`lane-empty-${col.id}`}>
                  <span className="ic-kanban-empty-mark" aria-hidden="true" />
                  <span>
                    {translate('board.emptyScoped', {
                      scope: boardScope === 'all' ? translate('board.allProjects') : translate('board.scope.project'),
                      message: laneEmptyText(col.id, { filtered, olderCount: doneWindow === '7d' ? olderCount : 0 }),
                    })}
                  </span>
                  {filtered ? (
                    <span className="ic-kanban-empty-actions">
                      {col.id === 'done' && olderCount > 0 && doneWindow === '7d' && (
                        <button
                          type="button"
                          className="ic-btn ghost sm"
                          onClick={() => setDoneWindow('all')}
                          title={translate('board.showAllCompletedCardsWithCurrent')}
                          data-testid="lane-done-show-all"
                        >
                          {translate('board.viewAllCards', { count: olderCount })}
                        </button>
                      )}
                      <button type="button" className="ic-btn ghost sm" onClick={onClearFilters} data-testid="lane-clear-filters">{translate('common.clearFilters')}</button>
                    </span>
                  ) : col.id === 'todo' ? (
                    <button type="button" className="ic-btn ghost sm" onClick={onOpenCreateTodo}>
                      <Plus size={12} />
                      <span>{translate('board.newCard')}</span>
                    </button>
                  ) : col.id === 'done' && olderCount > 0 && doneWindow === '7d' ? (
                    <button type="button" className="ic-btn ghost sm" onClick={() => setDoneWindow('all')}>
                      {translate('board.showAllCards', { count: olderCount })}
                    </button>
                  ) : null}
                </div>
              ) : (
                <>
                {col.id === 'todo' && todoSched.items.length > 0 && (
                  <TodoScheduledSection
                    items={todoSched.items}
                    expanded={schedExpanded}
                    onToggle={toggleSched}
                    projectsById={projectsById}
                    laneId={col.id}
                    nowMs={now}
                    activeTopicId={activeTopicId}
                    onSelectTodo={onSelectTodo}
                    onSelectTopic={onSelectTopic}
                    hasRegularBelow={todoRegular.length > 0}
                  />
                )}
                {(col.id === 'todo' ? todoRegular : visible).map(card => (
                  <TodoCard
                    key={card.id}
                    card={card}
                    projectsById={projectsById}
                    laneId={col.id}
                    fx={fxIds.has(card.id)}
                    now={now}
                    liveNow={isActiveCol ? liveNow : 0}
                    agents={agents}
                    modelWindows={modelWindows}
                    contextWarnPercent={contextWarnPercent}
                    onSelectTodo={onSelectTodo}
                    topicsById={topicsById}
                    activeTopicId={activeTopicId}
                    onSelectTopic={onSelectTopic}
                  />
                ))}
                </>
              )}
              {col.id === 'done' && localRemaining > 0 && (
                <button
                  type="button"
                  className="ic-btn sm ic-lane-show-more"
                  onClick={() => setDonePage({ view: doneView, limit: doneLimit + DONE_LANE_PAGE_SIZE })}
                  data-testid="lane-done-show-more"
                >
                  <ChevronDown size={14} aria-hidden="true" />
                  {translate('board.showMoreLeft', { remaining: localRemaining })}
                </button>
              )}
              {/* #59 Keep the kernel's remaining count separate and exhaust local cards first. */}
              {col.id === 'done' && doneWindow === 'all' && doneMore?.hasMore && (
                <button
                  type="button"
                  className="ic-btn ghost sm ic-lane-load-more"
                  disabled={localRemaining > 0}
                  onClick={onLoadMoreDone}
                  data-testid="lane-done-load-more"
                  title={localRemaining > 0 ? translate('board.showLocalFirst') : translate('board.loadTheNextPageNewestFirst')}
                >
                  {doneMore.remaining > 0 ? translate('board.loadMoreLeft', { remaining: doneMore.remaining }) : translate('common.loadMore')}
                </button>
              )}
            </div>
          </div>
        )
      })}
    </div>
    </div>
  )
})

// What the user has picked. The rest of the board's props is what the kernel reports.
const PICKED = ['phone', 'boardScope', 'activeProjectId', 'filters', 'boardWidth', 'activeTopicId']

/**
 * #475 A phone's board stands still while a finger moves it. What arrives meanwhile (a progress line, a card that changes
 * lanes) is drawn once it has come to rest: a new list in the middle of a glide moved the text under the reader's eyes
 * and cost frames. A view the user picks is never kept waiting.
 */
const KanbanBoard = memo(function KanbanBoard(props) {
  const gridRef = useRef(null)
  const touchRef = useRef(null)
  const shown = useRef(props)
  const [, redraw] = useReducer(n => n + 1, 0)
  const { phone } = props
  useLayoutEffect(() => {
    if (!phone) return undefined
    const touch = touchRef.current = watchTouchScroll(gridRef.current.closest('.ic-board-pane') || gridRef.current)
    touch.onRest(redraw)
    return () => {
      touch.stop()
      touchRef.current = null
    }
  }, [phone])
  if (!touchRef.current?.busy() || PICKED.some(key => props[key] !== shown.current[key])) shown.current = props
  return <Lanes {...shown.current} gridRef={gridRef} touchRef={touchRef} />
})

export default KanbanBoard
