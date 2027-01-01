import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, CircleDot, FileText, Loader2, MessageSquare, RefreshCw, X } from 'lucide-react'
import CopyMark, { useCopied } from './CopyMark.jsx'
import { OrbitThinkingIcon } from './Icons.jsx'
import { ToolGlyph } from './ToolVisual.jsx'
import { LoadingState } from './LoadState.jsx'
import { ThinkingLoader } from './affectui/thinking-loader-clean.tsx'
import { copyText, formatShanghaiTime, openWorkbenchStream, rpc } from '../lib/api.js'
import useLiveRefresh from './useLiveRefresh.js'
import { LoadingOrbitalIllustration, NoLogsIllustration } from './BrandIllustrations.jsx'
import RichContent from './RichContent.jsx'
import { deliverableBaseDir } from '../../../src/shared/local-file-kinds.mjs'
import {
  RUN_LOG_EVENT,
  aggregateRunLog,
  formatElapsed,
  mergeRunLog,
} from '../../../src/shared/run-log.mjs'

// #55 「运行」 tab: the build / review session's assistant text + tool calls, oldest first, live while the
// card runs. Purpose: tell at a glance what a run is doing. A repeated call looks like any other call (#404): an
// ordinary run repeats its tests and reads many times.

// Collapsed preview: Markdown markers stripped (the expanded view renders the Markdown).
const plainPreview = text => String(text || '')
  .replace(/```[\s\S]*?```/g, ' ')
  .replace(/[*_`#>]+/g, '')
  .replace(/\n{2,}/g, '\n')
  .trim()

function TextRow({ row, label, markdownProps, onOpenTranscript = null }) {
  const clipped = Number(row.chars || 0) > String(row.text || '').length
  const long = row.text.length > 180 || row.text.split('\n').length > 3 || clipped
  const [open, setOpen] = useState(false)
  return (
    <div className={`ic-runlog-row is-text ${row.kind === 'message' ? `is-${row.role}` : ''}`} data-testid="runlog-text">
      <span className="ic-runlog-icon" aria-hidden="true">
        {row.kind === 'message' ? <MessageSquare size={13} /> : <CircleDot size={12} />}
      </span>
      <div className="ic-runlog-main">
        {label && <span className="ic-runlog-label">{label}</span>}
        {open
          ? <div className="ic-runlog-rich"><RichContent content={row.text} {...markdownProps} /></div>
          : <div className={`ic-runlog-text ${long ? 'is-clamped' : ''}`}>{plainPreview(row.text)}</div>}
        {(long || clipped) && (
          <div className="ic-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
            {long && (
              <button type="button" className="ic-runlog-more" onClick={() => setOpen(v => !v)} aria-expanded={open}>
                {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                {open ? translate('common.collapse') : translate('run.expand', { value: clipped ? translate('run.summaryChars', { chars: row.chars }) : translate('run.fullText') })}
              </button>
            )}
            {clipped && onOpenTranscript && (
              <button
                type="button"
                className="ic-runlog-more is-link"
                onClick={onOpenTranscript}
                data-testid="btn-runlog-open-transcript"
              >
                <FileText size={11} aria-hidden="true" />
                {translate('run.viewOriginal')}{row.chars} {translate('run.chars')}
              </button>
            )}
          </div>
        )}
      </div>
      <span className="ic-runlog-time ic-mono">{formatShanghaiTime(row.at, { includeSeconds: true })}</span>
    </div>
  )
}

function TranscriptMessageCard({ msg, markdownProps }) {
  const { notify } = markdownProps
  const [thinkingOpen, setThinkingOpen] = useState(false)
  const [copied, markCopied] = useCopied()
  const isUser = msg.role === 'user'
  const content = String(msg.content || '')
  const reasoning = String(msg.reasoning || '')
  const ts = Number(msg.timestamp || 0)
  const tsMs = ts > 0 && ts < 1e12 ? ts * 1000 : ts

  const handleCopy = async () => {
    const ok = await copyText(content)
    if (ok) {
      markCopied()
      notify?.(translate('run.fullMessageCopied'), 'success')
    } else {
      notify?.(translate('docRefCard.copyFailedSelectTheTextAnd'), 'error')
    }
  }

  return (
    <div className={`ic-runlog-msg-card ${isUser ? 'is-user' : 'is-assistant'}`} data-testid="runlog-transcript-msg">
      <div className="ic-runlog-msg-head">
        <span className={`ic-badge ${isUser ? 'neutral' : 'current'}`}>{isUser ? translate('run.instructionsPrompt') : translate('run.fullAgentOutput')}</span>
        <span className="ic-hint ic-mono">{content.length} {translate('chat.chars')}</span>
        {tsMs > 0 && <span className="ic-hint ic-mono">{formatShanghaiTime(tsMs, { includeSeconds: true })}</span>}
        {content && (
          <button type="button" className="ic-btn sm ghost" style={{ marginLeft: 'auto' }} onClick={handleCopy}>
            <CopyMark copied={copied} size={11} label={translate('common.copy')} />
          </button>
        )}
      </div>
      {reasoning && (
        <div className={`ic-thinking-box ${thinkingOpen ? 'is-open' : ''}`}>
          <button type="button" className="ic-thinking-trigger" onClick={() => setThinkingOpen(v => !v)} aria-expanded={thinkingOpen}>
            <OrbitThinkingIcon size={12} className="ic-thinking-icon" aria-hidden="true" />
            <span className="ic-thinking-label">{translate('chat.reasoning')}</span>
            <span className="ic-thinking-meta ic-mono">{reasoning.length} {translate('chat.chars')}</span>
            <span className="ic-thinking-caret" aria-hidden="true">
              {thinkingOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </span>
          </button>
          {thinkingOpen && <pre className="ic-thinking-pre">{reasoning}</pre>}
        </div>
      )}
      {content
        ? <div className="ic-runlog-rich"><RichContent content={content} {...markdownProps} /></div>
        : <div className="ic-hint">{translate('run.toolCallsOnlyNoText')}</div>}
    </div>
  )
}

function ToolRow({ row, now, live }) {
  return (
    <div className="ic-runlog-row is-tool" data-testid="runlog-tool" data-status={row.status}>
      <span className={`ic-runlog-icon is-${row.status}`} aria-label={row.status === 'running' ? translate('common.running') : (row.status === 'failed' ? translate('common.failed') : translate('common.done'))}>
        {row.status === 'running' ? <Loader2 size={13} className="ic-runlog-spin" /> : row.status === 'failed' ? <X size={13} /> : <Check size={13} />}
      </span>
      <div className="ic-runlog-main">
        <div className="ic-runlog-tool-line">
          <ToolGlyph name={row.name} />
          <span className="ic-runlog-tool-name ic-mono" title={row.name}>{row.name}</span>
          {row.args && <span className="ic-runlog-tool-args ic-mono" title={row.args}>{row.args}</span>}
        </div>
        {row.out && <div className="ic-runlog-tool-out ic-mono" title={row.out}>{row.out}</div>}
      </div>
      <span className="ic-runlog-tail">
        <span className="ic-runlog-time ic-mono">
          {row.ms != null
            ? (row.ms < 1000 ? `${row.ms}ms` : formatElapsed(row.ms))
            : (row.status === 'running' && live ? `${formatElapsed(Math.max(0, now - row.at))}…` : formatShanghaiTime(row.at, { includeSeconds: true }))}
        </span>
      </span>
    </div>
  )
}

export default function RunLogPanel({ todo, running, builder = null, reviewer = null, activeModelLabel = '', buildModelLabel = '', reviewModelLabel = '', onReload, notify }) {
  const todoId = todo?.id || ''
  const markdownProps = { projectId: todo?.projectId || '', baseDir: deliverableBaseDir(todo), notify }
  const [entries, setEntries] = useState(() => (Array.isArray(todo?.buildChat) ? todo.buildChat : []))
  const [now, setNow] = useState(() => Date.now())
  const [viewMode, setViewMode] = useState('stream') // stream | transcript
  const [transcriptSrc, setTranscriptSrc] = useState(() => (todo?.phase === 'reviewing' || (!todo?.sessionId && todo?.reviewSessionId) ? 'review' : 'build'))
  const [transcript, setTranscript] = useState(null)
  const [transcriptLoading, setTranscriptLoading] = useState(false)
  const scrollRef = useRef(null)
  const stickRef = useRef(true)
  const reloadRef = useRef(onReload)
  reloadRef.current = onReload
  const transcriptSeqRef = useRef(0)

  // Detail reloads (drawer refresh / action) replace the base; live rows already merged are kept by seq.
  useEffect(() => {
    setEntries(prev => mergeRunLog(Array.isArray(todo?.buildChat) ? todo.buildChat : [], prev.filter(e => e?.role === 'run')))
  }, [todo?.buildChat])
  useEffect(() => {
    transcriptSeqRef.current += 1
    setEntries(Array.isArray(todo?.buildChat) ? todo.buildChat : [])
    setViewMode('stream')
    setTranscript(null)
    setTranscriptLoading(false)
    setTranscriptSrc(todo?.phase === 'reviewing' || (!todo?.sessionId && todo?.reviewSessionId) ? 'review' : 'build')
    return () => { transcriptSeqRef.current += 1 }
  }, [todoId]) // eslint-disable-line react-hooks/exhaustive-deps

  const loadTranscript = useCallback(async ({ quiet = false } = {}) => {
    if (!todoId) return
    const seq = ++transcriptSeqRef.current
    if (!quiet) setTranscriptLoading(true)
    try {
      const res = await rpc('get-todo-conversation', { todoId, limit: 200 })
      if (seq !== transcriptSeqRef.current) return
      setTranscript(res || null)
    } catch (err) {
      if (seq !== transcriptSeqRef.current) return
      if (!quiet) notify?.(String(err?.message || err), 'error')
    } finally {
      if (seq === transcriptSeqRef.current) setTranscriptLoading(false)
    }
  }, [todoId, notify])

  // The run stream itself comes with the card, which the drawer reads again.
  useLiveRefresh(() => loadTranscript({ quiet: true }), viewMode === 'transcript')

  const openTranscript = useCallback((preferredSrc = '') => {
    if (preferredSrc === 'build' || preferredSrc === 'review') setTranscriptSrc(preferredSrc)
    setViewMode('transcript')
    loadTranscript()
  }, [loadTranscript])

  // Increments: RUN_LOG_EVENT carries only the new rows of one card.
  useEffect(() => {
    if (!todoId) return undefined
    return openWorkbenchStream(evt => {
      // Run start / settle of this card: reload the detail so 「运行中」 and the phase stay true.
      if (/^core\.todo\.(build|review|merge)\./.test(String(evt?.type || '')) || evt?.type === 'core.todo.merged') {
        if ((evt?.data?.todo?.id || evt?.data?.todoId) === todoId) reloadRef.current?.()
        return
      }
      if (evt?.type !== RUN_LOG_EVENT || evt?.data?.todoId !== todoId) return
      const rows = Array.isArray(evt.data.entries) ? evt.data.entries : []
      if (rows.length) setEntries(prev => mergeRunLog(prev, rows))
    })
  }, [todoId])

  useEffect(() => {
    if (!running) return undefined
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [running])

  const agg = useMemo(() => aggregateRunLog(entries, { now, running }), [entries, now, running])
  // The final reply of a run repeats that run's trailing text rows; show the reply, drop the duplicates.
  const rows = useMemo(() => {
    const finalRuns = new Set(agg.rows.filter(r => r.kind === 'message' && r.role === 'assistant' && r.runId).map(r => r.runId))
    const out = []
    for (let i = 0; i < agg.rows.length; i += 1) {
      const r = agg.rows[i]
      if (r.kind === 'text' && finalRuns.has(r.runId)) {
        const laterTool = agg.rows.slice(i + 1).some(x => x.kind === 'tool' && x.runId === r.runId)
        if (!laterTool) continue
      }
      out.push(r)
    }
    return out
  }, [agg.rows])

  const onScroll = () => {
    const el = scrollRef.current
    if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
  }
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && stickRef.current) el.scrollTop = el.scrollHeight
  }, [rows.length])

  const { latest } = agg
  const isReviewMode = (running && todo?.phase === 'reviewing') || latest.src === 'review'
  const activeAgentName = isReviewMode
    ? (reviewer?.name || todo?.reviewerAgentId || '')
    : (builder?.name || todo?.agentId || '')
  const displayModelLabel = isReviewMode
    ? (reviewModelLabel || (todo?.phase === 'reviewing' ? activeModelLabel : ''))
    : (buildModelLabel || activeModelLabel)
  const canOpenTranscript = Boolean(todo?.sessionId || todo?.reviewSessionId)
  const activeTranscriptMessages = transcriptSrc === 'review'
    ? (transcript?.reviewMessages || [])
    : (transcript?.messages || [])
  const activeTranscriptLive = transcriptSrc === 'review'
    ? (transcript?.reviewLive || null)
    : (transcript?.live || null)

  const transcriptView = (
    <div className="ic-runlog-full-view" data-testid="runlog-transcript">
      <div className="ic-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
        <div className="ic-tab-group ic-runlog-mode-tabs">
          <button
            type="button"
            className={`ic-tab-btn ${transcriptSrc === 'build' ? 'active' : ''}`}
            disabled={!todo?.sessionId && !(transcript?.messages?.length)}
            onClick={() => setTranscriptSrc('build')}
          >
            {translate('run.buildSession')}{transcript ? ` (${transcript.messages?.length || 0})` : ''}
          </button>
          <button
            type="button"
            className={`ic-tab-btn ${transcriptSrc === 'review' ? 'active' : ''}`}
            disabled={!todo?.reviewSessionId && !(transcript?.reviewMessages?.length)}
            onClick={() => setTranscriptSrc('review')}
          >
            {translate('run.reviewSession')}{transcript ? ` (${transcript.reviewMessages?.length || 0})` : ''}
          </button>
        </div>
        <button type="button" className="ic-btn sm ghost" disabled={transcriptLoading} onClick={loadTranscript}>
          <RefreshCw size={12} className={transcriptLoading ? 'ic-runlog-spin' : ''} />
          {translate('run.reloadOriginal')}
        </button>
      </div>
      {transcriptLoading && !transcript ? (
        <LoadingState variant="transcript" label={translate('run.loadingCompleteSessionHistory')} />
      ) : !activeTranscriptMessages.length && !activeTranscriptLive?.text && !activeTranscriptLive?.reasoning ? (
        <div className="ic-runlog-empty">
          <NoLogsIllustration size={56} />
          <span>{translate('run.noMessagesSavedYetRefreshLater')}</span>
        </div>
      ) : (
        <div className="ic-runlog-transcript-list">
          {activeTranscriptMessages.map((m, idx) => (
            <TranscriptMessageCard key={m.id || idx} msg={m} markdownProps={markdownProps} />
          ))}
          {activeTranscriptLive?.running && (activeTranscriptLive.text || activeTranscriptLive.reasoning) && (
            <TranscriptMessageCard
              msg={{ role: 'assistant', content: activeTranscriptLive.text || '', reasoning: activeTranscriptLive.reasoning || '', timestamp: activeTranscriptLive.startedAt || Date.now() }}
              markdownProps={markdownProps}
            />
          )}
        </div>
      )}
    </div>
  )

  if (!agg.hasRunLog && viewMode === 'stream') {
    return (
      <div className="ic-card ic-runlog" data-testid="runlog-panel">
        <div className="ic-runlog-bar" data-testid="runlog-summary">
          <span className={`ic-badge ${running ? 'current' : 'neutral'}`}>{isReviewMode ? translate('run.reviewSession') : translate('run.buildSession')}</span>
          {activeAgentName && <span>{activeAgentName}</span>}
          {displayModelLabel && <span className="ic-badge neutral ic-mono">{displayModelLabel}</span>}
          {canOpenTranscript && (
            <button type="button" className="ic-btn sm ghost" style={{ marginLeft: 'auto' }} onClick={() => openTranscript(isReviewMode ? 'review' : 'build')} data-testid="btn-runlog-transcript">
              <FileText size={12} />
              {translate('run.fullTranscript')}
            </button>
          )}
        </div>
        <div className="ic-runlog-empty" data-testid="runlog-empty">
          {running ? <LoadingOrbitalIllustration size={48} /> : <NoLogsIllustration size={60} />}
          <span>
            {running
              ? translate('run.waitingForTheFirstEventResponses')
              : translate('run.thisCardPredatesSessionRecords55')}
          </span>
        </div>
        {rows.length > 0 && (
          <div className="ic-runlog-list">
            {rows.map((r, i) => <TextRow key={`m-${i}`} row={r} markdownProps={markdownProps} label={r.role === 'user' ? translate('run.followUp') : translate('run.reply')} onOpenTranscript={canOpenTranscript ? () => openTranscript() : null} />)}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="ic-card ic-runlog" data-testid="runlog-panel">
      <div className="ic-runlog-bar" data-testid="runlog-summary">
        <span className={`ic-badge ${running ? 'current' : 'neutral'}`}>{isReviewMode ? translate('run.reviewSession') : translate('run.buildSession')}</span>
        {activeAgentName && <span data-testid="runlog-active-agent">{activeAgentName}</span>}
        {displayModelLabel && <span className="ic-badge neutral ic-mono" data-testid="runlog-active-model">{displayModelLabel}</span>}
        <span>{running ? translate('run.elapsed') : translate('run.duration')} <strong className="ic-mono">{formatElapsed(latest.elapsedMs)}</strong></span>
        <span aria-hidden="true">·</span>
        <span className="ic-runlog-waiting">
          {translate('run.waitingFor')}<strong className="ic-mono" data-testid="runlog-waiting" title={running && latest.waiting ? latest.waiting.name : undefined}>{running && latest.waiting ? latest.waiting.name : '—'}</strong>
        </span>
        <span aria-hidden="true">·</span>
        <span>{translate('run.toolCalls')} <strong className="ic-mono" data-testid="runlog-toolcount">{translate('run.callCount', { count: latest.toolCalls })}</strong></span>
        {canOpenTranscript && (
          <div className="ic-tab-group ic-runlog-mode-tabs">
            <button
              type="button"
              className={`ic-tab-btn ${viewMode === 'stream' ? 'active' : ''}`}
              onClick={() => setViewMode('stream')}
              data-testid="btn-runlog-stream"
            >
              {translate('run.runStream')}
            </button>
            <button
              type="button"
              className={`ic-tab-btn ${viewMode === 'transcript' ? 'active' : ''}`}
              onClick={() => openTranscript(isReviewMode ? 'review' : 'build')}
              data-testid="btn-runlog-transcript"
            >
              {translate('run.fullTranscript')}
            </button>
          </div>
        )}
      </div>
      {viewMode === 'transcript' ? transcriptView : (
        <>
          {agg.truncated > 0 && (
            <div className="ic-hint" data-testid="runlog-truncated">{translate('run.truncated')} {agg.truncated} {translate('run.earlierEntries240MostRecentPer')}</div>
          )}
          <div className="ic-runlog-list" ref={scrollRef} onScroll={onScroll}>
            {(() => {
              let lastRunId = ''
              let buildRound = 0
              let reviewRound = 0
              const nodes = []
              for (const r of rows) {
                const rid = String(r.runId || '')
                if (rid && rid !== lastRunId) {
                  lastRunId = rid
                  const isRev = r.src === 'review'
                  if (isRev) reviewRound += 1
                  else buildRound += 1
                  const roundLabel = isRev
                    ? translate('run.independentReview', { reviewRound })
                    : (buildRound === 1 ? translate('run.initialBuild') : translate('run.reworkBuild', { buildRound }))
                  nodes.push(
                    <div key={`round-${rid}`} className={`ic-runlog-round-divider ${isRev ? 'is-review' : ''}`} data-testid="runlog-round-divider">
                      <span className="ic-runlog-round-line" aria-hidden="true" />
                      <span className="ic-runlog-round-pill">
                        <span>{roundLabel}</span>
                        {r.at > 0 && <span className="ic-mono">{formatShanghaiTime(r.at, { includeSeconds: true })}</span>}
                      </span>
                      <span className="ic-runlog-round-line" aria-hidden="true" />
                    </div>,
                  )
                }
                if (r.kind === 'tool') nodes.push(<ToolRow key={`s${r.seq}`} row={r} now={now} live={running} />)
                else if (r.kind === 'text') nodes.push(<TextRow key={`s${r.seq}`} row={r} markdownProps={markdownProps} onOpenTranscript={canOpenTranscript ? () => openTranscript(r.src === 'review' ? 'review' : 'build') : null} />)
                else nodes.push(<TextRow key={`m${r.at}-${r.role}`} row={r} markdownProps={markdownProps} label={r.role === 'user' ? translate('run.followUp') : (r.src === 'review' ? translate('run.reviewResponse') : translate('run.finalResponse'))} onOpenTranscript={canOpenTranscript ? () => openTranscript(r.src === 'review' ? 'review' : 'build') : null} />)
              }
              return nodes
            })()}
            {running && (() => {
              const act = todo?.liveActivity && typeof todo.liveActivity === 'object' ? todo.liveActivity : null
              const liveTool = String(act?.activeTool ?? act?.currentTool ?? '').trim()
              const liveCmd = String(act?.currentCommand ?? act?.toolTarget ?? '').trim()
              const liveStage = String(act?.stage ?? act?.status ?? '').trim()
              const liveThinking = Boolean(act?.thinking || liveStage === 'thinking')
              const liveText = liveStage === 'gate'
                ? translate('run.runningTests', { value: liveCmd ? ` · ${liveCmd}` : '' })
                : liveTool
                  ? translate('run.running', { liveTool, second: liveCmd ? ` · ${liveCmd}` : '' })
                  : liveThinking
                    ? translate('run.reasoning')
                    : translate('run.streaming')
              return (
                <div className="ic-runlog-live is-thinking-pill" data-testid="runlog-live-status">
                  <ThinkingLoader size="sm" variant="pill" phases={[liveText]} />
                </div>
              )
            })()}
          </div>
        </>
      )}
    </div>
  )
}
