import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { CheckCircle2, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, LoaderCircle, Wrench, XCircle } from 'lucide-react'
import { OrbitThinkingIcon } from './Icons.jsx'
import { AgentAvatar } from './AgentAvatar.jsx'
import {
  MESSAGE_CLAMP_PX,
  MESSAGE_CLAMP_SLACK_PX,
  TOOL_STRIP_LIMIT,
  fitToolStrip,
  formatDuration,
  shortToolName,
  splitToolStrip,
  summarizeLiveRun,
} from '../lib/chat-stream.js'
import { formatToolPayload, toolArgSummary } from '../lib/context-ring.js'
import { initialMotion, isMotionRunning, motionBounds, nextMotion, parseCssDurationMs } from '../lib/expand-motion.js'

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

function prefersReducedMotion() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * #68 Height transition for a one-shot expand / collapse box. CSS cannot interpolate max-height to/from `none`, so
 * the start is the box's current rendered height and the end the measured `scrollHeight` (open) or `collapsedPx`
 * (closed); once settled an open box drops back to `max-height: none` so later content (streaming, images) is not
 * cut. A second toggle mid-animation re-targets from the current height; the stale end is ignored by token
 * (lib/expand-motion.js). Reduced motion = instant switch. Style and `data-motion` are written on the element
 * directly (React does not manage them), so a re-render during the animation cannot reset it.
 */
function useHeightMotion(ref, { open, active = true, collapsedPx = 0, onSettled = null }) {
  const stateRef = useRef(null)
  const prevRef = useRef(null)
  const pendingRef = useRef(null)
  const settledRef = useRef(onSettled)
  settledRef.current = onSettled
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const prev = prevRef.current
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
    if (!animate || prefersReducedMotion()) {
      stateRef.current = nextMotion(stateRef.current || initialMotion(open), { type: 'instant', open })
      settle(open)
      if (animate) settledRef.current?.(open)
      return
    }
    const next = nextMotion(stateRef.current || initialMotion(prev.open), { type: 'toggle', open })
    stateRef.current = next
    const { token } = next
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

function ToolStatusIcon({ status }) {
  if (status === 'running') return <LoaderCircle size={12} className="ic-spin" aria-hidden="true" />
  if (status === 'failed') return <XCircle size={12} aria-hidden="true" />
  return <CheckCircle2 size={12} aria-hidden="true" />
}

const TOOL_STATUS_LABEL = { get running() { return translate('common.running') }, get done() { return translate('common.done') }, get failed() { return translate('common.failed') } }

const toolStatusOf = tool => (tool.status === 'failed' ? 'failed' : tool.status === 'running' ? 'running' : 'done')

/**
 * One call's summary pill: status · name · first line of its arguments (#56). With `onToggle` it is a button that
 * opens / closes the call's details row below the strip; without it (hidden measuring row) a plain span.
 */
function ToolPill({ tool, detail = null, open = false, onToggle = null }) {
  const status = toolStatusOf(tool)
  const arg = toolArgSummary(detail?.input, 48)
  const title = `${tool.name} · ${TOOL_STATUS_LABEL[status]}${arg ? ` · ${arg}` : ''}${onToggle ? (open ? translate('chat.collapseDetails') : translate('chat.expandDetails')) : ''}`
  const body = (
    <>
      <ToolStatusIcon status={status} />
      <Wrench size={11} className="ic-tool-pill-kind" aria-hidden="true" />
      <span className="ic-tool-name">{shortToolName(tool.name)}</span>
      {arg && <span className="ic-tool-arg" data-testid="tool-pill-arg">{arg}</span>}
    </>
  )
  if (!onToggle) {
    return (
      <span className={`ic-tool-pill is-${status}`} title={title} data-testid="tool-pill" data-status={status}>
        {body}
      </span>
    )
  }
  return (
    <button
      type="button"
      className={`ic-tool-pill is-${status} ic-tool-pill-btn${open ? ' is-open' : ''}`}
      title={title}
      aria-expanded={open}
      onClick={() => onToggle(tool.id)}
      data-testid="tool-pill"
      data-status={status}
    >
      {body}
    </button>
  )
}

/** Details row of one call (#56): full name, status, arguments and result / error (as far as the stream sent them). */
function ToolDetail({ tool, detail }) {
  const status = toolStatusOf(tool)
  const input = formatToolPayload(detail?.input)
  const output = status === 'failed' ? formatToolPayload(detail?.error) : formatToolPayload(detail?.result)
  return (
    <div className={`ic-tool-detail is-${status}`} data-testid="tool-detail" data-tool-id={tool.id}>
      <div className="ic-tool-detail-head">
        <ToolStatusIcon status={status} />
        <span className="ic-tool-detail-name ic-mono" title={tool.name}>{tool.name}</span>
        <span className="ic-tool-detail-status">{TOOL_STATUS_LABEL[status]}</span>
      </div>
      {input
        ? <pre className="ic-tool-detail-pre ic-mono" data-testid="tool-detail-input">{input}</pre>
        : <div className="ic-tool-detail-empty">{translate('chat.argumentsUnavailableAfterReconnectOnlyThe')}</div>}
      {output && (
        <pre className={`ic-tool-detail-pre ic-mono is-output${status === 'failed' ? ' is-error' : ''}`} data-testid="tool-detail-output">
          {output}
        </pre>
      )}
    </div>
  )
}

const STRIP_GAP_PX = 5
const STRIP_MORE_PX = 40

/**
 * One row of tool pills: the newest of the last 6 calls that fit the row at full name width, then a
 * "+N" pill for the rest. "+N" expands the strip in place (wraps to every call); no popover, no
 * navigation. A hidden measuring row gives each pill's natural width so names are never squeezed.
 * #56: each pill is a summary (status · name · first argument line) and opens its details row on click; the
 * trailing「全部展开 / 全部折叠」 opens every call (all pills + all details) or folds everything back to one row.
 */
export function ToolStrip({ tools, details = null }) {
  const list = Array.isArray(tools) ? tools : []
  const detailMap = details && typeof details === 'object' ? details : {}
  const [expanded, setExpanded] = useState(false)
  const [openIds, setOpenIds] = useState(() => new Set())
  const [fit, setFit] = useState(TOOL_STRIP_LIMIT)
  const stripRef = useRef(null)
  const measureRef = useRef(null)
  const allRef = useRef(null)
  const expandedRef = useRef(null)
  const windowTools = splitToolStrip(list).visible
  const measureKey = windowTools.map(t => `${t.id}:${t.status}:${t.name}:${toolArgSummary(detailMap[t.id]?.input, 48)}`).join('|')

  useLayoutEffect(() => {
    if (expanded) return undefined
    const strip = stripRef.current
    const meas = measureRef.current
    if (!strip || !meas) return undefined
    const measure = () => {
      const widths = Array.from(meas.children).map(el => el.getBoundingClientRect().width)
      const allW = allRef.current ? allRef.current.getBoundingClientRect().width + STRIP_GAP_PX : 0
      const next = fitToolStrip(widths, strip.clientWidth - allW, { gap: STRIP_GAP_PX, moreWidth: STRIP_MORE_PX, total: list.length })
      setFit(prev => (prev === next ? prev : next))
    }
    measure()
    if (typeof ResizeObserver !== 'function') return undefined
    const ro = new ResizeObserver(measure)
    ro.observe(strip)
    return () => ro.disconnect()
  }, [expanded, measureKey, list.length])

  if (!list.length) return null

  const scrollIntoViewSoon = () => {
    // The wrapped list grows downward; keep its end (and the 收起 pill) on screen.
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 0)
    raf(() => expandedRef.current?.scrollIntoView?.({ block: 'nearest' }))
  }
  const expand = () => {
    setExpanded(true)
    scrollIntoViewSoon()
  }
  const toggleOne = id => {
    setOpenIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const allOpen = expanded && list.every(t => openIds.has(t.id))
  const toggleAll = () => {
    if (allOpen) {
      setOpenIds(new Set())
      setExpanded(false)
      return
    }
    setOpenIds(new Set(list.map(t => t.id)))
    setExpanded(true)
    scrollIntoViewSoon()
  }
  const allButton = (
    <button
      type="button"
      ref={allRef}
      className="ic-tool-all-btn"
      onClick={toggleAll}
      aria-pressed={allOpen}
      title={allOpen ? translate('chat.collapseAllCallsIntoASummary') : translate('chat.showAllToolCallsWithArguments', { count: list.length })}
      data-testid="tool-strip-all"
    >
      {allOpen ? <ChevronsDownUp size={12} aria-hidden="true" /> : <ChevronsUpDown size={12} aria-hidden="true" />}
      <span>{allOpen ? translate('chat.collapseAll') : translate('chat.expandAll')}</span>
    </button>
  )
  const openList = list.filter(t => openIds.has(t.id))
  const detailRows = openList.length > 0 && (
    <div className="ic-tool-details" data-testid="tool-details">
      {openList.map(t => <ToolDetail key={t.id} tool={t} detail={detailMap[t.id]} />)}
    </div>
  )

  if (expanded) {
    return (
      <div className="ic-tool-strip-wrap" ref={expandedRef}>
        <div className="ic-tool-strip is-expanded" data-testid="tool-strip">
          {list.map(t => <ToolPill key={t.id} tool={t} detail={detailMap[t.id]} open={openIds.has(t.id)} onToggle={toggleOne} />)}
          <button
            type="button"
            className="ic-tool-pill is-more"
            onClick={() => setExpanded(false)}
            data-testid="tool-strip-less"
          >
            {translate('common.collapse')}
          </button>
          {allButton}
        </div>
        {detailRows}
      </div>
    )
  }

  const count = Math.max(1, Math.min(fit, windowTools.length))
  const shown = windowTools.slice(-count)
  const hidden = list.slice(0, list.length - count)
  const hiddenFailed = hidden.some(t => t.status === 'failed')
  return (
    <div className="ic-tool-strip-wrap" ref={expandedRef}>
      <div className="ic-tool-strip" ref={stripRef} data-testid="tool-strip">
        {shown.map(t => <ToolPill key={t.id} tool={t} detail={detailMap[t.id]} open={openIds.has(t.id)} onToggle={toggleOne} />)}
        {hidden.length > 0 && (
          <button
            type="button"
            className="ic-tool-pill is-more"
            onClick={expand}
            title={translate('chat.earlierToolCallsClickToShow', { count: hidden.length, second: hiddenFailed ? translate('chat.includingFailures') : '' })}
            aria-label={translate('chat.showAllToolCalls', { count: list.length })}
            data-testid="tool-strip-more"
          >
            +{hidden.length}
            {hiddenFailed && <span className="ic-tool-more-failed" aria-hidden="true" data-testid="tool-strip-more-failed" />}
          </button>
        )}
        {allButton}
        <div className="ic-tool-strip-measure" ref={measureRef} aria-hidden="true">
          {windowTools.map(t => <ToolPill key={t.id} tool={t} detail={detailMap[t.id]} />)}
        </div>
      </div>
      {detailRows}
    </div>
  )
}

/**
 * The current sender's live output for the current run. Expanded by default; clicking the title row collapses
 * it to that single row, which carries the summary `正在运行 · N 个工具 · 已用 Xs`.
 */
export function LiveRunBlock({ blockRef, live, running, effortLabel = '', synced = true, fallbackStartedAt = 0, collapsed, onToggle, showLabel = true, sender = null, toolDetails = null, children }) {
  const bodyId = useId()
  const bodyRef = useRef(null)
  const rootElRef = useRef(null)
  const setBlockNode = node => {
    rootElRef.current = node
    if (typeof blockRef === 'function') blockRef(node)
    else if (blockRef && typeof blockRef === 'object') blockRef.current = node
  }
  useHeightMotion(bodyRef, { open: !collapsed, collapsedPx: 0 })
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
  const startedAt = live?.startedAt || fallbackStartedAt || 0
  const [now, setNow] = useState(() => Date.now())
  const [thinkingOpen, setThinkingOpen] = useState(false)
  useEffect(() => {
    setThinkingOpen(false)
  }, [live?.runId])
  useEffect(() => {
    if (!running || !startedAt) return undefined
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [running, startedAt])
  const tools = live?.tools || []
  const reasoning = String(live?.reasoning || '')
  const hasReasoning = Boolean(reasoning.trim())
  const elapsedMs = startedAt ? Math.max(0, now - startedAt) : NaN
  const summary = [summarizeLiveRun({ running, tools, elapsedMs, synced }), effortLabel].filter(Boolean).join(' · ')
  const runningTool = tools.slice().reverse().find(t => t.status === 'running')
  const name = sender?.name || translate('agents.leadShort')
  const statusLine = runningTool
    ? translate('chat.calling', { value: shortToolName(runningTool.name) })
    : live?.text
      ? translate('chat.leadIsResponding', { name })
      : hasReasoning
        ? translate('chat.leadIsPlanningTheWork', { name })
        : live?.status
          ? live.status
          : translate('chat.leadIsThinking', { name })

  return (
    <div ref={setBlockNode} data-chat-id={live.runId || undefined} className={`ic-msg assistant ic-live-run ${running ? 'is-running' : ''} ${collapsed ? 'is-collapsed' : ''}`} data-testid="live-run-block">
      {showLabel && (
        <div className="ic-msg-meta">
          <AgentAvatar agent={sender} role={sender?.role || "chief"} size={20} testId="live-run-avatar" />
          <span>{sender?.name || translate('agents.leadShort')}</span>
        </div>
      )}
      <button
        type="button"
        className="ic-live-head"
        onClick={onToggle}
        aria-expanded={!collapsed}
        aria-controls={bodyId}
        title={collapsed ? translate('chat.expandLiveResponse') : translate('chat.collapseLiveResponse')}
        aria-label={translate('chat.liveResponse', { summary })}
        data-testid="live-run-toggle"
      >
        {running ? <span className="ic-pulse-dot" aria-hidden="true" /> : <CheckCircle2 size={12} aria-hidden="true" />}
        <span className="ic-live-summary" data-testid="live-run-summary">
          {summary.split(' · ').map((part, i) => (
            <React.Fragment key={i}>
              {i > 0 && ' · '}
              {part.toLowerCase().includes(translate('common.failed').toLowerCase()) ? <span className="ic-live-summary-failed">{part}</span> : part}
            </React.Fragment>
          ))}
        </span>
        <span className="ic-live-head-hint" aria-hidden="true">{collapsed ? translate('common.expand') : translate('common.collapse')}</span>
        {collapsed ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
      </button>
      {/* #68: the body stays mounted (a removed node cannot transition); collapsed = max-height 0 + inert. */}
      <div
        ref={bodyRef}
        className={`ic-live-body-wrap${collapsed ? ' is-collapsed' : ''}`}
        id={bodyId}
        inert={collapsed ? true : undefined}
        aria-hidden={collapsed ? 'true' : undefined}
        data-testid="live-run-body"
      >
        <div className="ic-live-body">
          {hasReasoning && (
            <div className={`ic-thinking-box ${thinkingOpen ? 'is-open' : ''}${running && !live?.text ? ' is-thinking-live' : ''}`} data-testid="live-thinking-box">
              <button
                type="button"
                className="ic-thinking-trigger"
                onClick={() => setThinkingOpen(v => !v)}
                aria-expanded={thinkingOpen}
                data-testid="live-thinking-toggle"
              >
                <OrbitThinkingIcon size={13} className={`ic-thinking-icon${running && !live?.text ? ' is-active' : ''}`} />
                <span className="ic-thinking-label">{running && !live?.text ? translate('chat.thinking') : translate('chat.reasoning')}</span>
                <span className="ic-thinking-meta ic-mono">
                  {reasoning.length} {translate('chat.chars')}{Number.isFinite(elapsedMs) ? ` · ${formatDuration(elapsedMs)}` : ''}
                </span>
                <span className="ic-thinking-caret" aria-hidden="true">
                  {thinkingOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </span>
              </button>
              {thinkingOpen && (
                <pre className="ic-thinking-pre" data-testid="live-thinking-content">{reasoning}</pre>
              )}
            </div>
          )}
          <ToolStrip tools={tools} details={toolDetails} />
          {children}
          {running && (
            <div className="ic-live-status is-active" data-testid="live-run-status">
              <span className="ic-thinking-orbit" aria-hidden="true">
                <span className="ic-thinking-orbit-ring" />
                <span className="ic-thinking-orbit-core" />
              </span>
              <span className="ic-live-status-text">{statusLine}</span>
              <span className="ic-thinking-cadence" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * An assistant reply: optional "总管" label (only on the first of consecutive replies), the bubble
 * with a clamped body, and an action bar below the bubble (copy · 展开消息 · 完成 1m 9s · time).
 * The action bar sits outside the clamp, so a collapsed reply never covers it.
 */
export function AssistantMessage({ chatId, initiallyExpanded = false, showLabel = true, sender = null, statusLabel, statusTitle, copied, onCopy, footer, lengthInfo = null, children }) {
  const [expanded, setExpanded] = useState(initiallyExpanded)
  const [isLong, setIsLong] = useState(false)
  const actionsRef = useRef(null)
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
    <div className="ic-msg assistant" data-chat-id={chatId} data-testid="assistant-msg">
      {showLabel && (
        <div className="ic-msg-meta">
          <AgentAvatar agent={sender} role={sender?.role || "chief"} size={20} testId="assistant-msg-avatar" />
          <span>{sender?.name || translate('agents.leadShort')}</span>
        </div>
      )}
      <div className="ic-msg-bubble">
        <ClampedBody expanded={expanded} onLongChange={setIsLong} onMotionEnd={onClampSettled}>{children}</ClampedBody>
        {footer}
      </div>
      <div className="ic-msg-actions" ref={actionsRef} data-testid="msg-actionbar">
        <button
          type="button"
          className={`ic-msg-act-btn ${copied ? 'is-done' : ''}`}
          title={copied ? translate('common.copied') : translate('chat.copyMessage')}
          aria-label={translate('chat.copyMessage')}
          onClick={onCopy}
        >
          {copied ? <CheckCircle2 size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
        </button>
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
      </div>
    </div>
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
