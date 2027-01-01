import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { CheckCircle2, ChevronRight, ChevronsDownUp, ChevronsUpDown } from 'lucide-react'
import { toolCaption, ToolGlyph } from './ToolVisual.jsx'
import '../styles/chief-task-card.css'
import { TASK_MOTION, completionDelay, followList, taskCollapsed, taskMotionStyle, taskProgress } from '../lib/chief-task-card.js'
import { AgentAvatar } from './AgentAvatar.jsx'
import CopyMark, { useCopied } from './CopyMark.jsx'
import { copyText } from '../lib/api.js'
import { ActivityBar, ActivityTime } from './affectui/agent-task-card.tsx'
import { IconButton } from './affectui/icon-button-clean.tsx'
import { AnswerLinks } from './affectui/ai-answer-clean.tsx'
import Swap from './Swap.jsx'
import {
  MESSAGE_CLAMP_PX,
  MESSAGE_CLAMP_SLACK_PX,
  formatDuration,
  shortToolName,
  summarizeLiveRun,
} from '../lib/chat-stream.js'
import { formatToolPayload, toolArgSummary } from '../lib/context-ring.js'
import { initialMotion, isMotionRunning, motionBounds, nextMotion, parseCssDurationMs } from '../lib/expand-motion.js'
import { isReducedMotion } from '../lib/motion.js'
import { createPhaseRoll } from '../lib/phase-roll.js'

const rafOr = fn => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 0))

// Keep observing the natural content height even while its outer scroll
// range is reserved for the reply being read.
export function ChatHistory({ historyRef, children }) {
  return (
    <div style={{ flex: 'none', gap: 'inherit' }}>
      <div className="ic-chat-history" ref={historyRef}>{children}</div>
    </div>
  )
}

/**
 * #68 Height transition for a one-shot expand / collapse box. CSS cannot interpolate max-height to/from `none`, so
 * the start is the box's current rendered height and the end the measured `scrollHeight` (open) or `collapsedPx`
 * (closed); once settled an open box drops back to `max-height: none` so later content (streaming, images) is not
 * cut. A second toggle mid-animation re-targets from the current height; the stale end is ignored by token
 * (lib/expand-motion.js). Reduced motion = instant switch. Style and `data-motion` are written on the element
 * directly (React does not manage them), so a re-render during the animation cannot reset it.
 * `appear` (#462): a box that mounts open grows from `collapsedPx` instead of standing there at full height.
 */
function useHeightMotion(ref, { open, active = true, collapsedPx = 0, appear = false, onSettled = null }) {
  const stateRef = useRef(null)
  const prevRef = useRef(null)
  const pendingRef = useRef(null)
  const settledRef = useRef(onSettled)
  settledRef.current = onSettled
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const appearing = appear && !prevRef.current
    const prev = appearing ? { open: false, active, collapsedPx } : prevRef.current
    prevRef.current = { open, active, collapsedPx }
    pendingRef.current?.()
    pendingRef.current = null
    const settle = isOpen => {
      el.style.maxHeight = isOpen ? '' : `${collapsedPx}px`
      el.dataset.motion = 'idle'
    }
    if (!active) {
      el.style.maxHeight = ''
      el.dataset.motion = 'idle'
      stateRef.current = initialMotion(true)
      return
    }
    const animate = prev && prev.active && prev.open !== open && prev.collapsedPx === collapsedPx
    if (!animate || isReducedMotion()) {
      stateRef.current = nextMotion(stateRef.current || initialMotion(open), { type: 'instant', open })
      settle(open)
      if (animate) settledRef.current?.(open)
      return
    }
    const next = nextMotion(stateRef.current || initialMotion(prev.open), { type: 'toggle', open })
    stateRef.current = next
    const { token } = next
    if (appearing) el.style.maxHeight = `${collapsedPx}px`
    const { from, to } = motionBounds({ open, currentPx: el.getBoundingClientRect().height, naturalPx: el.scrollHeight, collapsedPx })
    el.dataset.motion = open ? 'expanding' : 'collapsing'
    el.dataset.motionToken = String(token)
    // No `transition: none` here: from `none` the jump to `from` is discrete anyway, mid-animation `from` is the
    // current value, and disabling transitions would also kill the opacity fade committed in the same frame.
    el.style.maxHeight = `${from}px`
    void el.offsetHeight // commit the start height before the transition target
    el.style.maxHeight = `${to}px`
    const ms = parseCssDurationMs(typeof getComputedStyle === 'function' ? getComputedStyle(el).transitionDuration : '', 200)
    let timer = null
    const finish = () => {
      const cur = stateRef.current
      if (!cur || cur.token !== token || !isMotionRunning(cur)) return
      stateRef.current = nextMotion(cur, { type: 'end', token })
      cleanup()
      settle(open)
      settledRef.current?.(open)
    }
    const onEnd = e => { if (e.target === el && e.propertyName === 'max-height') finish() }
    const cleanup = () => {
      el.removeEventListener('transitionend', onEnd)
      if (timer) clearTimeout(timer)
      timer = null
    }
    el.addEventListener('transitionend', onEnd)
    // transitionend never fires when from === to or the box is hidden; the timer settles it anyway.
    timer = setTimeout(finish, ms + 80)
    pendingRef.current = cleanup
  }, [open, active, collapsedPx])
  useEffect(() => () => pendingRef.current?.(), [])
}

/** Nearest vertically scrollable ancestor (the chat stream), or null. */
function scrollParentOf(el) {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return null
}

/**
 * #462 A panel that grows out from under its head and shrinks back; toggled half-way it turns round where it is. The
 * parent holds three states per panel: absent, `true` (open) and `false` (closing). `onClosed` says when it can go.
 */
function Reveal({ open, onClosed, children }) {
  const ref = useRef(null)
  useHeightMotion(ref, { open, appear: true, onSettled: isOpen => { if (!isOpen) onClosed() } })
  return (
    <div ref={ref} className="ic-reveal" inert={open ? undefined : true} aria-hidden={open ? undefined : 'true'}>
      {children}
    </div>
  )
}

/** What the run is doing now. Every line stays long enough to be read (lib/phase-roll.js), then the newest rolls in. */
function LiveStatusText({ text }) {
  const [shown, setShown] = useState(text)
  const rollRef = useRef(null)
  if (!rollRef.current) rollRef.current = createPhaseRoll({ onShow: setShown })
  useLayoutEffect(() => { rollRef.current.push(text, { now: isReducedMotion() }) }, [text])
  useEffect(() => () => rollRef.current.dispose(), [])
  return <Swap value={shown} className="ic-live-status-text ic-roll" />
}

const TOOL_STATUS_LABEL = {
  get running() { return translate('common.running') },
  get done() { return translate('common.done') },
  get failed() { return translate('common.failed') },
  get unknown() { return translate('chat.taskMissing') },
}

// A stationary nine-point diamond. Only the brightness travels.
function TaskDots() {
  return (
    <span className="ic-task-dots" aria-hidden="true">
      {[0, 1, 2, 7, 8, 3, 6, 5, 4].map(i => <i key={i} style={{ '--point': i }} />)}
    </span>
  )
}

// A text delta or clock tick should not render every dot of every call.
const TaskMark = React.memo(function TaskMark({ status }) {
  return (
    <span className="ic-task-mark" aria-hidden="true">
      <Swap value={status} className="ic-icon-swap" draw={state => {
        if (state === 'running') return <TaskDots />
        if (state !== 'done') return <b>{state === 'failed' ? '!' : '?'}</b>
        return (
          <span className="ic-task-disc">
            <span className="ic-task-tick">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4.5 9.3 7.5 12.3 13.5 5.9" pathLength="1" />
              </svg>
            </span>
          </span>
        )
      }} />
    </span>
  )
})

// One moving window across both strings. The inner copy travels back the
// same distance, leaving the glyphs still. Icons and edges stay outside it.
const TaskInk = React.memo(function TaskInk({ status, label, arg, tool = false }) {
  const words = light => (
    <>
      <span className={tool ? 'ic-task-tool' : 'ic-task-phase'}>
        {tool && !light && <ToolGlyph name={tool} />}
        <span className={tool ? 'ic-tool-name' : 'ic-thinking-label'}>{label}</span>
      </span>
      {arg && <span className="ic-tool-arg" data-testid={tool && !light ? 'tool-pill-arg' : undefined}>{arg}</span>}
    </>
  )
  return (
    <span className="ic-task-ink">
      <span className="ic-task-words">{words(false)}</span>
      {status === 'running' && (
        <span className="ic-task-beam" aria-hidden="true">
          <span className="ic-task-words">{words(true)}</span>
        </span>
      )}
    </span>
  )
})

/** Details row of one call (#56): full name, status, arguments and result / error (as far as the stream sent them). */
function ToolDetail({ tool, detail }) {
  const [copied, markCopied] = useCopied()
  const [failed, setFailed] = useState(false)
  const status = tool.status
  const input = formatToolPayload(detail?.input)
  const output = status === 'failed' ? formatToolPayload(detail?.error) : formatToolPayload(detail?.result)
  const copyDetail = async () => {
    // Copy just what this view disclosed, respecting payload truncation.
    const text = [
      tool.name + ' · ' + TOOL_STATUS_LABEL[status],
      input && translate('chat.toolInput') + '\n' + input,
      output && translate(status === 'failed' ? 'chat.toolError' : 'chat.toolResult') + '\n' + output,
    ].filter(Boolean).join('\n\n')
    const ok = await copyText(text)
    setFailed(!ok)
    if (ok) markCopied()
  }
  return (
    <div className={`ic-tool-detail is-${status}`} data-testid="tool-detail" data-tool-id={tool.id}>
      <div className="ic-tool-detail-head">
        <ToolGlyph name={tool.name} />
        <span className="ic-tool-detail-name ic-mono" title={tool.name}>{tool.name}</span>
        <span className="ic-tool-detail-status">{TOOL_STATUS_LABEL[status]}</span>
        {(input || output) && (
          <IconButton
            size="sm" className={`ic-tool-detail-copy${copied ? ' is-done' : ''}`}
            data-testid="tool-detail-copy"
            label={translate('chat.copyToolDetail')}
            title={copied ? translate('common.copied') : translate('chat.copyToolDetail')}
            icon={<CopyMark copied={copied} size={13} />}
            onClick={copyDetail}
          />
        )}
        <span className="ic-sr-only" role="status">{copied && !failed ? translate('common.copied') : ''}</span>
      </div>
      {failed && <div className="ic-tool-detail-empty" role="alert">{translate('workbench.copyFailedSelectAndCopyManually')}</div>}
      {input ? (
        <>
          <span className="ic-tool-section">{translate('chat.toolInput')}</span>
          <pre className="ic-tool-detail-pre ic-mono" data-testid="tool-detail-input">{input}</pre>
        </>
      ) : <div className="ic-tool-detail-empty">{translate('chat.argumentsUnavailableAfterReconnectOnlyThe')}</div>}
      {output && (
        <>
          <span className="ic-tool-section">{translate(status === 'failed' ? 'chat.toolError' : 'chat.toolResult')}</span>
          <pre className={`ic-tool-detail-pre ic-mono is-output${status === 'failed' ? ' is-error' : ''}`} data-testid="tool-detail-output">
            {output}
          </pre>
        </>
      )}
    </div>
  )
}

// All calls stay in order in the six-row viewport. Details open under the
// triggering row, without moving the head of that row.
function ToolStrip({ tools, details, current }) {
  const [panels, setPanels] = useState(() => new Map())
  const isOpen = id => panels.get(id) === true
  const toggleOne = id => setPanels(prev => new Map(prev).set(id, !prev.get(id)))
  const dropClosed = id => setPanels(prev => {
    if (prev.get(id) !== false) return prev
    const next = new Map(prev)
    next.delete(id)
    return next
  })
  const allOpen = tools.every(t => isOpen(t.id))
  const toggleAll = () => setPanels(new Map(tools.map(t => [t.id, !allOpen])))
  return (
    <div className="ic-tool-strip" data-testid="tool-strip">
      {tools.map((tool, index) => {
        const { id, name, status } = tool
        const detail = details?.[id]
        const arg = toolArgSummary(detail?.input, 48)
        const open = isOpen(id)
        const caption = toolCaption(name)
        const title = [name, TOOL_STATUS_LABEL[status], arg].filter(Boolean).join(' · ')
        const error = status === 'failed' ? formatToolPayload(detail?.error, 240) || translate('chat.taskErrorUnknown') : ''
        return (
          <div className="ic-task-row" data-status={status} data-secondary={status === 'running' && id !== current || undefined} key={id}>
            <div className="ic-task-line">
              <button
                type="button"
                className={`ic-task-action ic-tool-pill-btn is-${status}`}
                title={title + (open ? translate('chat.collapseDetails') : translate('chat.expandDetails'))}
                aria-label={caption === name ? title : caption + ' · ' + title}
                aria-expanded={open}
                onClick={() => toggleOne(id)}
                data-testid="tool-pill"
                data-status={status}
              >
                <TaskMark status={status} />
                <TaskInk status={status} label={caption} arg={arg} tool={name} />
                <ChevronRight size={13} aria-hidden="true" />
              </button>
              {index === 0 && tools.length > 1 && (
                <button
                  type="button"
                  className="ic-tool-all-btn"
                  onClick={toggleAll}
                  aria-pressed={allOpen}
                  title={allOpen ? translate('chat.collapseAll') : translate('chat.showAllToolCallsWithArguments', { count: tools.length })}
                  data-testid="tool-strip-all"
                >
                  {allOpen ? <ChevronsDownUp size={15} aria-hidden="true" /> : <ChevronsUpDown size={15} aria-hidden="true" />}
                  <span className="ic-sr-only">{allOpen ? translate('chat.collapseAll') : translate('chat.expandAll')}</span>
                </button>
              )}
            </div>
            {(error || status === 'unknown') && <div className="ic-task-reason">{error || TOOL_STATUS_LABEL.unknown}</div>}
            {panels.has(id) && (
              <Reveal open={open} onClosed={() => dropClosed(id)}>
                <ToolDetail tool={tool} detail={detail} />
              </Reveal>
            )}
          </div>
        )
      })}
    </div>
  )
}

function TaskList({ progress, activity, statusLine }) {
  const { thinking, calls, reply, total, failed, unknown } = progress
  const current = !reply && calls.findLast(call => call.status === 'running')
  const [panel, setPanel] = useState(null)
  const viewport = useRef(null)
  const place = useRef({ following: true, top: 0, height: 0 })
  useLayoutEffect(() => {
    const el = viewport.current
    // An entering row is still clipped to zero on its first frame. Follow
    // just that growth, never an opened panel or a reader scrolling back.
    // Thinking enters above the calls, and calls enter above the reply.
    const follow = () => {
      place.current = followList(place.current, el)
      if (!place.current.following) return
      el.scrollTop = el.scrollHeight
      place.current.top = el.scrollTop
    }
    follow()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(follow)
    for (const line of el.querySelectorAll('.ic-task-line')) observer.observe(line)
    return () => observer.disconnect()
  }, [total, failed, unknown])
  return (
    <div
      className="ic-task-list" ref={viewport}
      onScroll={e => { place.current = followList(place.current, e.currentTarget) }}
    >
      {thinking && (
        <div className="ic-task-row ic-thinking-box" data-status={thinking} data-secondary={current ? true : undefined} data-testid="live-thinking-box">
          <div className="ic-task-line">
            <button type="button" className="ic-task-action ic-thinking-trigger" onClick={() => setPanel(v => !v)}
              title={panel ? translate('common.collapse') : translate('common.expand')}
              aria-expanded={panel === true} data-testid="live-thinking-toggle">
              <TaskMark status={thinking} />
              <TaskInk status={thinking} label={thinking === 'running' ? translate('chat.thinking') : translate('chat.reasoning')}
                arg={`${activity.reasoning.length} ${translate('chat.chars')}`} />
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </div>
          {panel !== null && (
            <Reveal open={panel} onClosed={() => setPanel(v => v === false ? null : v)}>
              <pre className="ic-thinking-pre" data-testid="live-thinking-content">{activity.reasoning}</pre>
            </Reveal>
          )}
        </div>
      )}
      {calls.length > 0 && <ToolStrip tools={calls} details={activity.toolDetails} current={current?.id} />}
      {reply && (
        <div className="ic-task-row ic-task-reply" data-status={reply} data-testid="live-reply-task">
          <div className="ic-task-line">
            <div className="ic-task-action">
              <TaskMark status={reply} />
              <TaskInk status={reply} label={translate('chat.taskReply')} />
            </div>
          </div>
        </div>
      )}
      {!total && statusLine && <span className="ic-task-wait">{statusLine}</span>}
    </div>
  )
}

function TaskCard({ activity, running, saved, reading, synced, effortLabel, statusLine }) {
  const bodyId = useId()
  const bodyRef = useRef(null)
  const metricsRef = useRef(null)
  const [manual, setManual] = useState(null)
  const [settled, setSettled] = useState(false)
  const { startedAt, endedAt, tools } = activity
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running || !startedAt) return undefined
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [running, startedAt])
  const elapsedMs = startedAt ? Math.max(0, (endedAt || now) - startedAt) : NaN
  const progress = taskProgress(activity, saved)
  const { total, complete, failed, unknown } = progress
  const reduced = isReducedMotion()
  useEffect(() => {
    if (!saved || reduced) {
      setSettled(false)
      return
    }
    const timer = setTimeout(() => setSettled(true), completionDelay(reduced))
    return () => clearTimeout(timer)
  }, [saved, reduced])
  // The saved reply ends the run. Only a run without failed or missing calls is completed.
  const ended = saved && (reduced || settled)
  const completed = ended && complete
  const collapsed = taskCollapsed({ manual, total, ended, reading })
  useLayoutEffect(() => {
    if (!ended || reduced) return
    // Slide the timing pill from the right edge as the badge appears.
    const metrics = metricsRef.current
    const badge = metrics.nextElementSibling
    const dx = badge.offsetLeft + badge.offsetWidth - metrics.offsetLeft - metrics.offsetWidth
    const motion = metrics.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }],
      { duration: TASK_MOTION.height.ms, easing: 'ease-out' })
    return () => motion.cancel()
  }, [ended, reduced])
  // The first incoming row grows itself. Measuring its height before that
  // transition starts would give a zero target for the outer reveal.
  useHeightMotion(bodyRef, { open: !collapsed, collapsedPx: 0, active: total > 0 })

  const missing = saved && unknown > 0 && translate('chat.taskNoResult', { count: unknown })
  const badge = ended && (completed ? translate('chat.taskComplete') : failed ? translate('chat.failed', { failed }) : missing)
  // The run summary already counts the failed calls.
  const summary = [summarizeLiveRun({ running, tools, elapsedMs, synced }), effortLabel, completed ? badge : missing].filter(Boolean).join(' · ')
  const metrics = [formatDuration(elapsedMs), !synced && !tools.length ? translate('chat.syncing') : translate('chat.taskTools', { count: tools.length })].filter(Boolean).join(' · ')
  const issue = saved && progress.calls.find(call => call.status !== 'done')
  const announcement = complete ? translate('chat.taskAnnouncement')
    : issue ? `${shortToolName(issue.name)} · ${TOOL_STATUS_LABEL[issue.status]}` : statusLine
  return (
    <div className="ic-task-card" style={taskMotionStyle} data-testid="chief-task-card" data-completed={completed}>
      <button
        type="button"
        className="ic-live-head"
        onClick={() => setManual(!collapsed)}
        aria-expanded={!collapsed}
        aria-controls={bodyId}
        title={`${collapsed ? translate('chat.expandLiveResponse') : translate('chat.collapseLiveResponse')} · ${summary}`}
        aria-label={translate('chat.liveResponse', { summary })}
        data-testid="live-run-toggle"
      >
        <ChevronRight size={15} aria-hidden="true" />
        <span className="ic-task-title">{translate('chat.taskHeading')}</span>
        <span className="ic-task-effort">{effortLabel}</span>
        <ActivityBar calls={progress.calls} />
        <span ref={metricsRef} className="ic-live-summary" data-testid="live-run-summary">
          <ActivityTime text={metrics} />
        </span>
        {badge && <span className={completed ? 'ic-task-completed' : 'ic-task-issue'} data-status={completed ? undefined : failed ? 'failed' : 'unknown'}>{badge}</span>}
      </button>
      <span className="ic-sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
      <div
        ref={bodyRef}
        className={`ic-live-body-wrap${collapsed ? ' is-collapsed' : ''}`}
        id={bodyId}
        inert={collapsed ? true : undefined}
        aria-hidden={collapsed ? 'true' : undefined}
        data-testid="live-run-body"
      >
        <TaskList progress={progress} activity={activity} statusLine={!collapsed && statusLine} />
      </div>
    </div>
  )
}

/**
 * One row for a run, including the interval between its last frame and its saved reply.
 * Keep the body at the same child position when the transient controls leave.
 */
export function LiveRunBlock(props) {
  const { live, holding, chatId, showLabel, sender, children } = props
  // Ordinary history needs neither the run clock nor the controls and their observers.
  const [startedHere] = useState(Boolean(live || holding || props.lastActivity))
  if (startedHere || live || holding) return <RunRow {...props} />
  return (
    <div className="ic-msg assistant" data-chat-id={chatId} data-testid="assistant-msg">
      {showLabel && (
        <div className="ic-msg-meta">
          <AgentAvatar agent={sender} role={sender?.role || "chief"} size={20} testId="assistant-msg-avatar" />
          <span>{sender?.name || translate('agents.leadShort')}</span>
        </div>
      )}
      {children}
    </div>
  )
}

function RunRow({ blockRef, chatId, live, running, holding, latest, reading, lastActivity, effortLabel = '', synced = true, fallbackStartedAt = 0, showLabel = true, sender = null, toolDetails = null, children }) {
  const rootElRef = useRef(null)
  const setBlockNode = node => {
    rootElRef.current = node
    if (typeof blockRef === 'function') blockRef(node)
    else if (blockRef && typeof blockRef === 'object') blockRef.current = node
  }
  useEffect(() => {
    const el = rootElRef.current
    if (!running || !el || typeof IntersectionObserver !== 'function') return undefined
    const io = new IntersectionObserver(entries => {
      const entry = entries[0]
      if (!entry) return
      if (entry.isIntersecting) delete el.dataset.offscreen
      else el.dataset.offscreen = 'true'
    }, { root: null, threshold: 0.01 })
    io.observe(el)
    return () => {
      io.disconnect()
      delete el.dataset.offscreen
    }
  }, [running])

  // Only a run observed on this page has a card. Keep its detail while
  // waiting for the saved reply and until the next turn. Never replay history.
  const retained = useRef(null)
  const activity = live ? { ...live, startedAt: live.startedAt || fallbackStartedAt, toolDetails, effortLabel, synced }
    : holding?.activity || ((latest || reading) ? lastActivity || retained.current : null)
  useLayoutEffect(() => {
    retained.current = activity
  }, [activity])
  const name = sender?.name || translate('agents.leadShort')
  const runningTool = live?.tools.findLast(t => t.status === 'running')
  const statusLine = running && (runningTool
    ? translate('chat.calling', { value: shortToolName(runningTool.name) })
    : live?.text
      ? translate('chat.leadIsResponding', { name })
      : live?.reasoning?.trim()
        ? translate('chat.leadIsPlanningTheWork', { name })
        : live?.status || translate('chat.leadIsThinking', { name }))

  return (
    <div
      ref={live ? setBlockNode : undefined}
      data-chat-id={chatId}
      data-has-activity={activity && !live ? true : undefined}
      className={live ? `ic-msg assistant ic-live-run ${running ? 'is-running' : ''}` : 'ic-msg assistant ic-reply-row'}
      data-testid={live ? 'live-run-block' : holding ? 'pending-reply' : 'assistant-msg'}
      style={holding?.height ? { height: holding.height, overflow: 'hidden' } : undefined}
    >
      {showLabel && (
        <div className="ic-msg-meta">
          {live
            ? <AgentAvatar agent={sender} role={sender?.role || "chief"} size={20} testId="live-run-avatar" />
            : <AgentAvatar agent={sender} role={sender?.role || "chief"} size={20} testId="assistant-msg-avatar" />}
          <span className="ic-reply-name" title={name}>{name}</span>
        </div>
      )}
      {activity && (
        <TaskCard activity={activity} running={running} saved={!live && !holding} reading={reading}
          effortLabel={activity.effortLabel} synced={activity.synced ?? true} statusLine={statusLine} />
      )}
      {/* The same bubble, selection and actions stay outside the inert subtree throughout the hand-off. */}
      <div className="ic-reply-body">
        {children}
        {holding && <div className="ic-live-status" role="status">{translate('chat.syncing')}</div>}
        {running && (
          <div className="ic-live-status is-active" data-testid="live-run-status" style={taskMotionStyle}>
            <TaskDots />
            <LiveStatusText text={statusLine} />
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * The bubble and, once the reply is saved, its actions. A reply the reader already
 * saw streaming stays expanded. Opening the topic afresh still folds long history.
 * The action bar sits outside the clamp, so a collapsed reply never covers it.
 */
export function AssistantMessage({ pending = false, content = '', initiallyExpanded = false, statusLabel, statusTitle, copied, onCopy, footer, lengthInfo = null, children }) {
  const [expanded, setExpanded] = useState(initiallyExpanded)
  const [isLong, setIsLong] = useState(false)
  const actionsRef = useRef(null)
  const bodyRef = useRef(null)
  const anchorRef = useRef(0) // #68: id of the running "keep the toggle under the pointer" loop; 0 = none
  // #68: while the clamp shrinks, the action bar would slide up with it (and could leave the viewport on a tall
  // reply); pin it at the height where it was clicked by scrolling the stream by the same amount every frame.
  const pinActionsDuringCollapse = () => {
    const bar = actionsRef.current
    const scroller = bar ? scrollParentOf(bar) : null
    if (!bar || !scroller) return
    // Pin where it was clicked, clamped into the stream's visible band (a toggle hit while an expand animation was
    // still pushing it down may already sit below the fold; it is then held at the bottom edge, never off screen).
    const view = scroller.getBoundingClientRect()
    const barH = bar.getBoundingClientRect().height
    const top0 = Math.min(Math.max(bar.getBoundingClientRect().top, view.top), Math.max(view.top, view.bottom - barH))
    const id = anchorRef.current + 1
    anchorRef.current = id
    const deadline = Date.now() + 1500
    const step = () => {
      if (anchorRef.current !== id) return
      const d = bar.getBoundingClientRect().top - top0
      if (Math.abs(d) > 0.5) scroller.scrollTop += d
      if (Date.now() < deadline) rafOr(step)
    }
    rafOr(step)
  }
  const onClampSettled = isOpen => {
    if (isOpen) return
    const id = anchorRef.current
    // One last correction after the final height, then stop the loop.
    rafOr(() => { if (anchorRef.current === id) anchorRef.current = id + 1 })
  }
  const toggle = () => {
    const collapsing = expanded
    setExpanded(v => !v)
    if (!collapsing) { anchorRef.current += 1; return }
    pinActionsDuringCollapse()
    // After collapsing, bring the toggle back under the reader instead of leaving the viewport
    // pointing at whatever slid up from below.
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 0)
    raf(() => actionsRef.current?.scrollIntoView?.({ block: 'nearest' }))
  }
  return (
    <>
      <div className="ic-msg-bubble" ref={bodyRef}>
        <ClampedBody expanded={expanded} onLongChange={setIsLong} onMotionEnd={onClampSettled}>{children}</ClampedBody>
        {footer}
      </div>
      {!pending && (
        <div className="ic-msg-actions" ref={actionsRef} data-testid="msg-actionbar">
          <IconButton
            size="sm"
            className={`ic-msg-act-btn ${copied ? 'is-done' : ''}`}
            title={copied ? translate('common.copied') : translate('chat.copyMessage')}
            label={translate('chat.copyMessage')}
            onClick={onCopy}
            icon={<CopyMark copied={copied} doneIcon={CheckCircle2} />}
          />
          {isLong && (
            <button
              type="button"
              className="ic-msg-expand-link"
              onClick={toggle}
              aria-expanded={expanded}
              data-testid="msg-expand-toggle"
            >
              {expanded ? translate('chat.collapseMessage') : translate('chat.expandMessage')}
            </button>
          )}
          <span className="ic-msg-act-sep" aria-hidden="true" />
          <span className="ic-msg-status" title={statusTitle} data-testid="msg-status">{statusLabel}</span>
          {lengthInfo && <span className="ic-msg-act-sep" aria-hidden="true" />}
          {lengthInfo && (
            <span
              className="ic-msg-len"
              title={lengthTitle(lengthInfo)}
              data-testid="msg-length"
              data-over={lengthInfo.overLength ? 'true' : 'false'}
            >
              {translate('chat.chars2', { charCount: lengthInfo.charCount })}
            </span>
          )}
          {/https?:\/\//i.test(content) && (
            <AnswerLinks body={bodyRef} content={content} label={translate('chat.replyLinks')} />
          )}
        </div>
      )}
    </>
  )
}

function lengthTitle({ charCount, replyLimit, visualBlocks }) {
  if (visualBlocks) return translate('chat.proseCharactersLimit', { charCount, replyLimit, visualBlocks })
  return translate('chat.charactersLimit', { charCount, replyLimit })
}

/**
 * Wraps a reply body. When its natural height exceeds the clamp it renders collapsed to
 * MESSAGE_CLAMP_PX with a fade; `onLongChange` tells the parent whether to show the toggle.
 * The toggle itself lives in the parent's action bar, outside this wrapper, so it is never covered.
 */
export function ClampedBody({ expanded, onLongChange, onMotionEnd = null, children }) {
  const boxRef = useRef(null)
  const innerRef = useRef(null)
  const [isLong, setIsLong] = useState(false)
  useLayoutEffect(() => {
    const el = innerRef.current
    if (!el) return undefined
    const measure = () => {
      const next = el.scrollHeight > MESSAGE_CLAMP_PX + MESSAGE_CLAMP_SLACK_PX
      setIsLong(prev => (prev === next ? prev : next))
    }
    measure()
    if (typeof ResizeObserver !== 'function') return undefined
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => { onLongChange?.(isLong) }, [isLong, onLongChange])
  const clamped = isLong && !expanded
  // #68: max-height is driven by useHeightMotion (measured start / end), never toggled between a px value and
  // `undefined` here, which CSS cannot interpolate. The fade stays mounted while the reply is long and only fades.
  useHeightMotion(boxRef, { open: expanded, active: isLong, collapsedPx: MESSAGE_CLAMP_PX, onSettled: onMotionEnd })
  return (
    <div
      ref={boxRef}
      className={`ic-msg-clamp ${clamped ? 'is-clamped' : ''}`}
      data-testid="msg-clamp"
      data-clamped={clamped ? 'true' : 'false'}
    >
      <div ref={innerRef} className="ic-msg-clamp-inner">{children}</div>
      {isLong && <div className={`ic-msg-fade${clamped ? '' : ' is-hidden'}`} aria-hidden="true" data-testid="msg-fade" />}
    </div>
  )
}
