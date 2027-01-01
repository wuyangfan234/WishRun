import { formatEffortLabel } from '../lib/agent-avatar.js'
import { cardErrorText, decisionTitle, gateSummary, kernelText } from '../lib/i18n/kernel.js'
import { localeTag, t as translate, tZh } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { drawerDependencies } from '../lib/drawer-dependencies.js'
import PaneResizeHandle, { useDrawerWidth } from './PaneResizeHandle.jsx'
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  FileDiff,
  GitBranch,
  GitMerge,
  Layers,
  MessageSquare,
  Play,
  RefreshCw,
  RotateCcw,
  Route,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  WrapText,
  X,
} from 'lucide-react'
import {
  PHASE_META,
  TODO_KIND_META,
  copyText,
  evaluateContextStatus,
  formatActiveModelLabel,
  formatShanghaiTime,
  isCodeKind,
  openWorkbenchStream,
  rpc,
} from '../lib/api.js'
import { buildTodoMarkdown, canExportTodo, downloadMarkdown, exportFilename } from '../lib/markdown-export.js'
import { imeGuardProps } from '../lib/ime.js'
import { NoCardsIllustration, NoDiffIllustration, NoTimelineIllustration } from './BrandIllustrations.jsx'
import { AgentAvatar } from './AgentAvatar.jsx'
import AgentTodoList from './AgentTodoList.jsx'
import ConfirmDialog, { useConfirm } from './ConfirmDialog.jsx'
import CopyMark, { useCopied } from './CopyMark.jsx'
import DrawerMoreMenu from './DrawerMoreMenu.jsx'
import useAboveKeyboard from './useAboveKeyboard.js'
import useBackLayer from './useBackLayer.js'
import { LAYER } from '../lib/phone-nav.js'
import useDialogFocus from './useDialogFocus.js'
import { BOARD_PANE_ID } from '../lib/board-view.js'
import { LoadFailed, LoadingState } from './LoadState.jsx'
import DecisionNotice from './DecisionNotice.jsx'
import { summarizeTodoDelete, todoDeleteConfirmLines, todoDeleteTone } from '../lib/todo-delete.js'
import { formatModelDisplayName } from '../lib/workbench-ui.js'
import RichContent from './RichContent.jsx'
import { deliverableBaseDir } from '../../../src/shared/local-file-kinds.mjs'
import RunLogPanel from './RunLogPanel.jsx'
import useHoldPage from './useHoldPage.js'
import useKeepPlace from './useKeepPlace.js'
import useLiveRefresh from './useLiveRefresh.js'
import { stopReasonKey } from '../lib/stop-reasons.js'
import { usePresence } from '../lib/motion.js'
import DiffLines from './DiffLines.jsx'
import { readDiffWrap, writeDiffWrap } from '../lib/diff-view.js'
import {
  activeReviewRouting,
  describeReviewRouting,
  reviewRoutingSentence,
  reviewTimelineNotices,
  verdictReviewRouting,
} from '../lib/review-routing.js'

// #350 What the task waits for the user with. The drawer only names it; the Wish Desk card decides it. A question has its
// own notice with the same way there.
const GATE_LABEL_KEY = Object.freeze({
  plan: 'card.gatePlan',
  deploy: 'card.gateDeploy',
  unreviewed_merge: 'card.gateUnreviewedMerge',
  ui: 'card.gateUi',
  merge: 'card.gateMerge',
  merge_failed: 'card.gateMergeFailed',
  complete: 'card.gateComplete',
})

// #310 One short line saying which model reviews and why (cross-family / configured first choice / pinned / failover).
// The model box and verdict name the model the engine reported; timeline lines are labelled plan or actual result.
function ReviewRoutingNote({ notice, testId }) {
  if (!notice) return null
  const sentence = reviewRoutingSentence(notice)
  return (
    <div className="ic-review-routing" data-kind={notice.kind} data-testid={testId} title={sentence}>
      <Route size={12} aria-hidden="true" className="ic-review-routing-icon" />
      <span className="ic-review-routing-text">
        <span className="ic-sr-only">{translate('card.reviewRouting')} · </span>
        {notice.stage && <span className="ic-review-routing-stage">{notice.stage} · </span>}
        {notice.text}
        {notice.detail && <span className="ic-review-routing-detail"> · {notice.detail}</span>}
      </span>
    </div>
  )
}

const TABS = ['overview', 'run', 'diffs', 'timeline']

function DiffFileCard({ file, defaultExpanded = true, expandSignal = null, wrap = true, notify }) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [copied, markCopied] = useCopied()
  useEffect(() => {
    if (expandSignal && typeof expandSignal.open === 'boolean') {
      setExpanded(expandSignal.open)
    }
  }, [expandSignal])

  const handleCopyDiff = async e => {
    e.stopPropagation()
    const ok = await copyText(file.hunk || '')
    if (ok) {
      markCopied()
      notify?.(translate('repo.copiedDiffFor', { path: file.path }), 'success')
    } else {
      notify?.(translate('card.cannotCopyDiffForSelectAnd', { path: file.path }), 'error')
    }
  }

  return (
    <div className="ic-diff-file">
      <div className="ic-diff-file-head" onClick={() => setExpanded(v => !v)}>
        {/* The whole head toggles for a pointer; the button is what a keyboard reaches. Its click bubbles to the head. */}
        <button type="button" className="ic-diff-file-path-wrap" aria-expanded={expanded}>
          {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
          <span className="ic-diff-file-path" title={file.path}>{file.path}</span>
          {file.status && <span className="ic-badge">{file.status}</span>}
        </button>
        <span className="ic-diff-file-stats">
          <span style={{ color: 'var(--ic-success)' }}>+{Number(file.additions || 0)}</span>
          <span style={{ color: 'var(--ic-danger)' }}>-{Number(file.deletions || 0)}</span>
          {file.hunk && (
            <button type="button" className="ic-btn sm ghost" onClick={handleCopyDiff} title={translate('repo.copyFileDiff')}>
              <CopyMark copied={copied} />
            </button>
          )}
        </span>
      </div>
      {expanded && (
        file.generated ? (
          <div className="ic-hint" style={{ padding: '10px 12px' }}>{kernelText(file.note) || translate('card.generatedOrMinifiedFileDiffOmitted')}</div>
        ) : !file.hunk ? (
          <div className="ic-hint" style={{ padding: '10px 12px' }}>{file.truncated ? translate('card.diffTruncatedToFitLimit') : translate('card.noLineChanges')}</div>
        ) : (
          <DiffLines hunk={file.hunk} wrap={wrap} />
        )
      )}
    </div>
  )
}

// #456 What an action did, in words. An action that is not listed gets the general sentence, never its internal name.
const ACTION_DONE_KEY = Object.freeze({
  start_build: 'card.doneStartBuild',
  retry_continue: 'card.doneRetryContinue',
  retry_fresh: 'card.doneRetryFresh',
  cancel_build: 'card.doneCancelBuild',
  request_review: 'card.doneRequestReview',
  request_changes: 'card.doneRequestChanges',
  message_todo: 'card.doneMessage',
  reopen: 'card.doneReopen',
  close: 'card.doneClose',
  confirm_stopped: 'card.doneConfirmStopped',
})

export default function TodoDetailDrawer({
  todoId,
  todos = [],
  onSelectTodo,
  snapshot,
  missingFromSnapshot,
  onRemoved,
  agents = [],
  modelWindows = {},
  contextWarnPercent = 80,
  onReferenceCard,
  onClose,
  deckCards = [],
  onOpenDeck,
  onStateUpdated,
  onRefreshState,
  notify,
  phone = false,
}) {
  const [detail, setTodo] = useState(null)
  // Keep the exit animation, but never render one card's controls under another card's id.
  const todo = !todoId || detail?.id === todoId ? detail : null
  const [tab, setTab] = useState('overview')
  const placeRef = useRef(useKeepPlace('drawer', () => (todoId ? { todoId, tab } : null)))
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState(null) // { todoId, missing, message }: the last read gave no card
  const [busyAction, setBusyAction] = useState('')
  const [note, setNote] = useState('')
  useHoldPage(`drawer-note:${todoId}`, Boolean(todoId && note.trim()), '[data-testid="drawer-note"]')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const { confirm, confirmDiscard, dialog: confirmDialog } = useConfirm()
  const [diffExpandSignal, setDiffExpandSignal] = useState(null)
  const [diffWrap, setDiffWrap] = useState(() => readDiffWrap())
  // Dragged drawer width (desktop only). Kept outside the presence state: the exit animation and the next open
  // use the same width.
  const drawerSize = useDrawerWidth()

  const detailSeqRef = useRef(0)
  const isOpen = Boolean(todoId)
  const { mounted, closing, onAnimationEnd } = usePresence(isOpen, 180, 'ic-drawer-exit')
  const tabTrackRef = useRef({ todoId, tab, switched: false })
  if (tabTrackRef.current.todoId !== todoId) {
    tabTrackRef.current = { todoId, tab: 'overview', switched: false }
  } else if (tabTrackRef.current.tab !== tab) {
    tabTrackRef.current = { todoId, tab, switched: true }
  }
  const drawerTabAnim = tabTrackRef.current.switched
  // Object identity distinguishes A → B → A and a second opening of A. An old callback must
  // check its own opening *before* taking a new detail sequence number.
  const opening = useMemo(() => ({ todoId }), [todoId])
  const openedRef = useRef(null)
  const isCurrent = useCallback(() => Boolean(opening.todoId) && openedRef.current === opening, [opening])
  const refreshTimer = useRef(null)
  const lastTodoRef = useRef(null)
  if (todo && todo.id === todoId) lastTodoRef.current = todo

  const loadDetail = useCallback(async ({ quiet = false } = {}) => {
    if (!isCurrent()) return
    clearTimeout(refreshTimer.current)
    const seq = ++detailSeqRef.current
    const latest = () => isCurrent() && seq === detailSeqRef.current
    if (!quiet) setLoading(true)
    try {
      const res = await rpc('get-todo-detail', { todoId })
      if (!latest() || (res.todo && res.todo.id !== todoId)) return
      setTodo(res.todo || null)
      setFailure(res.todo ? null : { todoId, missing: true })
    } catch (err) {
      if (!latest()) return
      // The kernel names the card it does not have. Every other failure says nothing about whether the card exists.
      const missing = err?.status === 404 || err?.message === `Todo not found: ${todoId}`
      if (missing && lastTodoRef.current?.id === todoId) onRemoved?.(todoId)
      // A refresh nobody asked for that got no answer: the top bar says that the page is reconnecting, and reads again.
      else if (!quiet || err?.status) setFailure({ todoId, missing, message: String(err?.message || err) })
    } finally {
      if (latest()) setLoading(false)
    }
  }, [todoId, onRemoved, isCurrent])

  useLayoutEffect(() => {
    openedRef.current = opening
    // #481 The page loaded a new frontend by itself with this drawer open: the tab it was on, this once.
    const place = placeRef.current
    placeRef.current = null
    setTab(place && place.todoId === todoId && TABS.includes(place.tab) ? place.tab : 'overview')
    setNote('')
    setBusyAction('')
    setConfirmDelete(false)
    setDiffExpandSignal(null)
    if (todoId) {
      setFailure(null)
      setTodo(null)
      loadDetail()
    }
    return () => { openedRef.current = null }
  }, [todoId, opening, loadDetail])

  // A snapshot can omit archived or paginated cards. Confirm disappearance with the detail RPC.
  const previouslyMissing = useRef(missingFromSnapshot)
  useEffect(() => {
    if (missingFromSnapshot && !previouslyMissing.current) loadDetail()
    previouslyMissing.current = missingFromSnapshot
  }, [missingFromSnapshot, loadDetail])

  // The board may learn of a change only through a snapshot triggered by an unrelated event.
  // Compare this card's values, not snapshot identity. A direct read can be ahead of the board.
  const { phase: snapshotPhase, updatedAt: snapshotAt = 0, hasQuestion } = snapshot || {}
  const detailHasQuestion = Boolean(todo?.phase === 'confirm' && todo.question && !todo.question.answeredAt)
  const phaseChanged = Boolean(todo && snapshotPhase && snapshotAt >= todo.updatedAt && snapshotPhase !== todo.phase)
  const behind = Boolean(todo && (snapshotAt > todo.updatedAt || phaseChanged ||
    (snapshotAt === todo.updatedAt && hasQuestion !== undefined && hasQuestion !== detailHasQuestion)))
  const openQuestion = todo?.id === todoId && hasQuestion !== false && detailHasQuestion && !behind ? todo.question : null
  useEffect(() => {
    if (behind && !busyAction) loadDetail({ quiet: true })
  }, [behind, snapshotPhase, snapshotAt, hasQuestion, busyAction, loadDetail])

  // Keep drawer overview (stall banner, review model, gate progress, phase) live via workbench SSE.
  useEffect(() => {
    if (!todoId) return undefined
    const close = openWorkbenchStream(evt => {
      if (!isCurrent()) return
      const t = String(evt?.type || '')
      if (t === 'core.todo.activity') {
        if (evt?.data?.todoId === todoId) {
          setTodo(prev => (prev && prev.id === todoId ? { ...prev, liveActivity: evt.data.liveActivity ?? evt.data.activity ?? null } : prev))
        }
        return
      }
      if (t === 'core.todo.progress') {
        if (evt?.data?.todoId === todoId) {
          setTodo(prev => (prev && prev.id === todoId ? {
            ...prev,
            progress: String(evt.data.progress || ''),
            progressUpdatedAt: Number(evt.data.progressUpdatedAt || 0),
            ...(Array.isArray(evt.data.agentTodos) ? { agentTodos: evt.data.agentTodos } : {}),
          } : prev))
        }
        return
      }
      if (!/^core\.(card|todo\.(build|review|merge|model|stall|gate|deploy|plan|ui))\./.test(t) && t !== 'core.todo.merged' && t !== 'core.todo.completed' && t !== 'core.todo.question') return
      const id = evt?.data?.todo?.id || evt?.data?.todoId || evt?.data?.card?.todoId
      if (id !== todoId) return
      clearTimeout(refreshTimer.current)
      refreshTimer.current = setTimeout(() => { loadDetail() }, 180)
    })
    return () => {
      clearTimeout(refreshTimer.current)
      close?.()
    }
  }, [todoId, loadDetail, isCurrent])

  // #481 Events that never arrived: the card is read again in place, tab, scroll position and note stay.
  useLiveRefresh(() => loadDetail({ quiet: true }), isOpen)

  const requestClose = async () => {
    if (note.trim() && !await confirmDiscard(translate('card.discardInstruction'))) return
    if (isCurrent()) onClose?.()
  }
  useBackLayer(isOpen, LAYER.card, requestClose)

  // #457 Esc closes the drawer only while nothing lies above it: every dialog that can is on the same stack. The hook's
  // listener stays registered while the drawer is open, whatever onClose App passes on a render (#328).
  // The card may have moved to another lane meanwhile, which makes it a new button; without one the board takes focus.
  useDialogFocus(drawerSize.ref, {
    open: isOpen,
    onEscape: requestClose,
    behind: '.ic-shell > :is(.ic-topbar, .ic-body, .ic-tabbar)',
    fallback: () => {
      // A deep link can open above the phone's topic list. The hidden board
      // and its card are still mounted, but neither can accept focus.
      const card = document.querySelector(`[data-testid="todo-card-${lastTodoRef.current?.id}"]`)
      if (card?.getClientRects().length) return card
      const board = document.getElementById(BOARD_PANE_ID)
      if (board?.getClientRects().length) return board
      return document.querySelector('.ic-tabbar [aria-current="page"]')
    },
  })
  useAboveKeyboard(drawerSize.ref, phone && isOpen)

  if (!mounted) return null

  const runAction = async (action, extra = {}) => {
    if (!isCurrent() || todo?.id !== todoId) return
    setBusyAction(action)
    try {
      let state
      if (action === 'refresh_diff_direct') {
        await rpc('get-todo-diffs', { todoId })
        if (!isCurrent()) return
        await loadDetail()
        if (isCurrent()) notify?.(translate('card.worktreeDiffRefreshed'), 'success')
        return
      } else {
        state = await rpc('todo-action', { todoId, action, ...extra })
      }
      if (!isCurrent()) {
        // Close/reopen may emit no event. Let the board read its current view, never apply the old view.
        onRefreshState?.()
        return
      }
      if (action === 'delete') {
        const { todoDelete, ...nextState } = state || {}
        if (state) onStateUpdated?.(nextState)
        setConfirmDelete(false)
        notify?.(summarizeTodoDelete(todoDelete), todoDeleteTone(todoDelete))
        onClose?.()
        return
      }
      if (state) onStateUpdated?.(state)
      setNote(text => text === note ? '' : text)
      await loadDetail()
      if (isCurrent()) notify?.(translate(ACTION_DONE_KEY[action] || 'card.actionComplete'), 'success')
    } catch (err) {
      if (!isCurrent()) return
      // #346 An instruction to a card that still waits for an answer gives that decision up: only on an explicit yes.
      if (err?.code === 'CARD_DECISION_PENDING' && err.cardId) {
        const title = deckCards.find(c => c.id === err.cardId)?.title || todo?.question?.title || ''
        const agreed = await confirm({
          title: translate('card.instructionClosesDecisionTitle'),
          message: translate('card.instructionClosesDecision', { title: decisionTitle(title) }),
          confirmLabel: translate('card.sendAndCloseDecision'),
          testId: 'confirm-close-decision',
        })
        if (agreed) await runAction(action, { ...extra, closeCardIds: [...(extra.closeCardIds || []), err.cardId] })
        return
      }
      // #350 A card was written for this gate after the drawer was drawn: it decides, not this button.
      if (err?.code === 'CARD_GATE_PENDING' && err.cardId) {
        onOpenDeck?.(err.cardId)
        return
      }
      notify?.(String(err?.message || err), 'error')
      // A refused stop leaves the card held; show why and the confirm_stopped entry without reopening.
      if (action === 'cancel_build' || action === 'confirm_stopped') await loadDetail()
    } finally {
      if (isCurrent()) setBusyAction('')
    }
  }

  // #459 Reopening puts a card back to the start, so closing one that got further is asked about first.
  const closeCard = async () => {
    const agreed = todo.phase === 'todo' || await confirm({
      title: translate('card.closeCardTitle', { number: todo.number }),
      message: translate('card.closeCardMessage', { phase: phaseMeta.label }),
      confirmLabel: translate('card.closeCard'),
      testId: 'confirm-close-todo',
    })
    if (agreed) await runAction('close')
  }

  // The card is written on the first click, or reused, so a gate that nobody was asked about still has a way through.
  const openGate = async () => {
    if (!isCurrent() || todo?.id !== todoId) return
    setBusyAction('open_gate')
    try {
      const { card } = await rpc('open-gate-card', { todoId })
      if (!isCurrent()) return
      if (card) onOpenDeck?.(card.id)
      else {
        notify?.(translate('card.gateGone'), 'info')
        await loadDetail()
      }
    } catch (err) {
      if (isCurrent()) notify?.(String(err?.message || err), 'error')
    } finally {
      if (isCurrent()) setBusyAction('')
    }
  }

  // While the drawer closes (no todoId) it keeps what it showed.
  const problem = failure && (!todoId || failure.todoId === todoId) ? failure : null
  const phaseMeta = PHASE_META[todo?.phase] || { label: todo?.phase || '', tone: 'neutral' }
  const kindMeta = TODO_KIND_META[todo?.kind] || { label: todo?.kind || 'code', tone: 'neutral' }
  // #60: a folder-workspace project's card has no git (no branch, merge or review snapshot); it completes like a text card.
  const markdownProps = { projectId: todo?.projectId || '', baseDir: deliverableBaseDir(todo), notify }
  const workspaceCard = todo?.projectMode === 'workspace'
  const codeCard = isCodeKind(todo?.kind) && !workspaceCard
  const builder = agents.find(a => a.id === todo?.agentId)
  const isReviewing = todo?.phase === 'reviewing'
  // The progress line belongs to the run and goes when the task ends. The plan stays (#364).
  const progressText = ['done', 'closed'].includes(todo?.phase) ? '' : String(todo?.progress || '').trim()
  const agentTodos = Array.isArray(todo?.agentTodos) ? todo.agentTodos : []
  const reviewerId = isReviewing
    ? (todo?.reviewerAgentId || todo?.review?.reviewerAgentId)
    : (todo?.review?.reviewerAgentId || todo?.reviewerAgentId)
  const reviewer = agents.find(a => a.id === reviewerId)
  const buildModelInfo = formatActiveModelLabel(
    todo?.modelState,
    builder,
    todo?.activeConfigId,
    { modelWindows, warnPercent: contextWarnPercent },
  )
  const reviewModelInfo = formatActiveModelLabel(
    todo?.reviewModelState,
    reviewer,
    todo?.reviewActiveConfigId,
    { modelWindows, warnPercent: contextWarnPercent },
  )
  const activeModelState = isReviewing ? todo?.reviewModelState : todo?.modelState
  const timelineRoutingNotices = reviewTimelineNotices(todo?.timeline)
  const modelInfo = isReviewing ? reviewModelInfo : buildModelInfo
  const logModelLabel = info => info ? [info.displayName || info.fullModel, info.effortLabel].filter(Boolean).join(' · ') : ''
  const todoContextStatus = modelInfo?.contextStatus || evaluateContextStatus({
    contextWindow: activeModelState?.contextWindow ?? null,
    contextUsed: activeModelState?.contextUsed ?? null,
    warnPercent: contextWarnPercent,
  })
  const isRunning = ['building', 'reviewing', 'merging'].includes(todo?.phase)

  const gateLabelKey = GATE_LABEL_KEY[todo?.userGate]
  const needsDeployApproval = todo?.userGate === 'deploy'
  const isUnreviewedCode = codeCard && todo?.phase === 'review' && (todo?.review?.verdict !== 'APPROVED' || Boolean(todo?.review?.stale))
  const exportable = canExportTodo(todo)
  const handleExport = () => {
    if (!todo) return
    const md = buildTodoMarkdown(todo, {
      builderName: builder?.name || '',
      reviewerName: reviewer?.name || '',
    })
    const name = exportFilename(todo)
    if (downloadMarkdown(name, md)) notify?.(translate('card.exported', { name }), 'success')
    else notify?.(translate('docRefCard.downloadsAreUnavailableUseCopyInstead'), 'error')
  }
  // Compact commit / worktree fact for the overview strip ('' = nothing worth showing).
  const commitFact = todo?.mergeCommitSha
    ? { label: translate('card.merge'), value: todo.mergeCommitSha.slice(0, 8), title: todo.mergeCommitSha }
    : todo?.reviewSha
      ? { label: translate('board.review'), value: todo.reviewSha.slice(0, 8), title: todo.reviewSha }
      : todo?.worktreePath
        ? { label: 'Worktree', value: String(todo.worktreePath).split('/').filter(Boolean).pop() || todo.worktreePath, title: todo.worktreePath }
        : null

  // #459 A phone keeps the title and the tabs in place. The rest of the head scrolls with the card, on top of every tab.
  const flow = phone && Boolean(todo || !problem)
  const title = todo?.title || translate(problem ? 'card.cardDetails' : 'common.loading')
  const badges = (
    <div className="ic-row" style={flow ? undefined : { marginBottom: '4px' }}>
      {(todo || !problem) && <span className="ic-badge ic-mono">#{todo?.number || '…'}</span>}
      {(todo || !problem) && <span className={`ic-badge ${phaseMeta.tone}`}>{phaseMeta.label}</span>}
      {todo?.kind && (
        <span className={`ic-badge ${kindMeta.tone}`} title={codeCard ? translate('card.codeCard') : translate('card.nonCodeCard')}>
          {kindMeta.label}
        </span>
      )}
      {workspaceCard && (
        <span className="ic-badge info" title={translate('app.folderWorkspaceWithoutGitWorktreesBranches')} data-testid="badge-workspace">
          {translate('project.folderWorkspace')}
        </span>
      )}
      {todo?.branchName && (
        <span className="ic-badge ic-mono ic-drawer-branch" title={todo.branchName}>
          <GitBranch size={11} />
          {todo.branchName}
        </span>
      )}
    </div>
  )
  const tools = (
    <>
      {todo && onReferenceCard && (
        <button
          type="button"
          className="ic-btn sm ghost"
          onClick={() => {
            onReferenceCard({ id: todo.id, number: todo.number, title: todo.title, phase: todo.phase, projectId: todo.projectId })
            onClose?.()
          }}
          title={translate('card.referenceThisCardInChatTo')}
          data-testid="btn-drawer-reference-card"
        >
          <MessageSquare size={13} />
          <span>{translate('card.askLead')}</span>
        </button>
      )}
      {todo && exportable && (
        <button
          type="button"
          className="ic-btn icon ghost"
          onClick={handleExport}
          title={translate('card.exportReplyDeliveryAsMarkdown')}
          aria-label={translate('card.exportMarkdown')}
          data-testid="btn-export-markdown"
        >
          <Download size={15} />
        </button>
      )}
      <button type="button" className="ic-btn icon ghost" onClick={loadDetail} title={translate('card.refreshDetails')} aria-label={translate('card.refreshDetails')}>
        <RefreshCw size={15} />
      </button>
    </>
  )
  const deleteLabel = isRunning ? translate('card.deleteCardAndStopItsRun') : translate('card.deleteCard')
  const actions = todo && (!phaseChanged || busyAction) && (
    <>
      {gateLabelKey && (
        <button
          type="button"
          className="ic-btn primary sm is-long"
          disabled={Boolean(busyAction)}
          onClick={openGate}
          data-testid="drawer-open-gate"
          data-gate={todo.userGate}
        >
          <Layers size={13} />
          {translate('card.gateAtDesk', { gate: translate(gateLabelKey) })}
        </button>
      )}
      {(todo.phase === 'todo' || todo.phase === 'queued') && !needsDeployApproval && (
        <button
          type="button"
          className="ic-btn primary sm"
          disabled={Boolean(busyAction)}
          onClick={() => runAction('start_build')}
        >
          <Play size={13} />
          {translate('card.startBuild')}
        </button>
      )}
      {todo.phase === 'failed' && !needsDeployApproval && (
        <>
          <button type="button" className={`ic-btn sm${gateLabelKey ? '' : ' primary'}`} disabled={Boolean(busyAction)} onClick={() => runAction('retry_continue')}>
            <RotateCcw size={13} />
            {translate('card.resumeRun')}
          </button>
          <button type="button" className="ic-btn sm" disabled={Boolean(busyAction)} onClick={() => runAction('retry_fresh')}>
            {translate('card.startFresh')}
          </button>
        </>
      )}
      {isRunning && (
        <button type="button" className="ic-btn danger sm" disabled={Boolean(busyAction)} onClick={() => runAction('cancel_build')}>
          <Square size={13} />
          {translate('card.cancelRun')}
        </button>
      )}
      {todo.phase === 'review' && (
        <>
          {codeCard && (
            <button type="button" className="ic-btn sm" disabled={Boolean(busyAction)} onClick={() => runAction('request_review')}>
              <ShieldCheck size={13} />
              {translate('card.independentReview')}
            </button>
          )}
          {workspaceCard && (
            <div className="ic-hint" style={{ flexBasis: '100%' }} data-testid="workspace-git-hint">
              {translate('card.folderWorkspacesUseNoGitBranches')}
            </div>
          )}
        </>
      )}
      {['done', 'closed'].includes(todo.phase) ? (
        <button type="button" className="ic-btn sm" disabled={Boolean(busyAction)} onClick={() => runAction('reopen')}>
          {translate('card.reopen')}
        </button>
      ) : (
        <button type="button" className="ic-btn sm" disabled={Boolean(busyAction)} onClick={closeCard} data-testid="btn-close-todo">
          {translate('card.closeCard')}
        </button>
      )}
      {!phone && (
        <button
          type="button"
          className="ic-btn ghost sm"
          disabled={Boolean(busyAction)}
          onClick={() => setConfirmDelete(true)}
          title={deleteLabel}
          aria-label={translate('card.deleteCard')}
          data-testid="btn-delete-todo"
        >
          <Trash2 size={13} style={{ color: 'var(--ic-danger)' }} />
        </button>
      )}
    </>
  )

  return (
    <div
      className={`ic-drawer-backdrop ic-todo-drawer-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={requestClose}
    >
      <aside
        ref={drawerSize.ref}
        className={`ic-drawer${drawerSize.className}${closing ? ' is-closing' : ''}`}
        style={drawerSize.style}
        role="dialog"
        aria-modal="true"
        aria-label={translate('card.cardDetails')}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        {/* Left-edge handle on the drawer frame itself, never inside the animated tab body. */}
        {drawerSize.enabled && (
          <PaneResizeHandle
            className="ic-drawer-resize"
            testId="drawer-resize-handle"
            label={translate('paneResize.cardDrawerLabel')}
            title={translate('paneResize.cardDrawerTitle')}
            {...drawerSize.handleProps}
          />
        )}
        <div className="ic-modal-head">
          <div className="ic-drawer-head-main">
            {!flow && badges}
            {phone ? <PhoneTitle key={todo?.id} text={title} /> : (
              <div className="ic-modal-title" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</div>
            )}
          </div>
          <div className="ic-row ic-drawer-head-actions">
            {!flow && tools}
            <button type="button" className="ic-btn icon ghost" onClick={requestClose} aria-label={translate('card.closeDrawer')} data-autofocus data-testid="drawer-close">
              <X size={16} />
            </button>
          </div>
        </div>

        {problem && !problem.missing && (
          <div style={{ padding: '12px 16px' }}>
            <LoadFailed title={translate('card.loadFailed')} error={problem.message} stale={Boolean(todo)}
              busy={loading} onRetry={loadDetail} testId="drawer-load-failed" />
          </div>
        )}

        {!todo && !problem ? (
          <LoadingState variant="detail" label={translate('card.loading')} testId="drawer-loading" />
        ) : !todo ? problem.missing && (
          <div className="ic-empty ic-empty-stage" style={{ flex: 1 }}>
            <NoCardsIllustration size={72} />
            <div className="ic-empty-title">{translate('card.cardNotFound')}</div>
          </div>
        ) : (
          <>
            {/* Action toolbar */}
            <div className="ic-subtabs">
              <div className="ic-tab-group">
                <button type="button" className={`ic-tab-btn ${tab === 'overview' ? 'active' : ''}`} onClick={() => setTab('overview')}>
                  {translate('card.overviewChecks')}
                </button>
                <button
                  type="button"
                  className={`ic-tab-btn ${tab === 'run' ? 'active' : ''}`}
                  onClick={() => setTab('run')}
                  data-testid="drawer-tab-run"
                  title={translate('card.liveBuildAndReviewSessionsWith')}
                >
                  <Activity size={13} />
                  {translate('card.runs')}{isRunning ? <span className="ic-runlog-tab-dot" aria-label={translate('common.running')} /> : null}
                </button>
                <button type="button" className={`ic-tab-btn ${tab === 'diffs' ? 'active' : ''}`} onClick={() => setTab('diffs')}>
                  <FileDiff size={13} />
                  {translate('card.diff')}{todo.diffs?.length || 0})
                </button>
                <button type="button" className={`ic-tab-btn ${tab === 'timeline' ? 'active' : ''}`} onClick={() => setTab('timeline')}>
                  <Clock size={13} />
                  {translate('card.timeline')}{todo.timeline?.length || 0})
                </button>
              </div>

              {!phone && <div className="ic-row">{actions}</div>}
            </div>

            <div
              className={`ic-modal-body ic-drawer-tab-body${drawerTabAnim ? ' ic-drawer-tab-anim' : ''}`}
              data-drawer-tab={tab}
              style={{ flex: 1 }}
            >
              {phone && (
                <PhoneActions key={`${todo.id}:${tab}`} compact={tab === 'diffs' || tab === 'run'}>
                  {badges}
                  <div className="ic-row">
                    {actions}
                    <div className="ic-drawer-tools">
                      {tools}
                      <DrawerMoreMenu disabled={Boolean(busyAction)} deleteLabel={deleteLabel} onDelete={() => setConfirmDelete(true)} />
                    </div>
                  </div>
                </PhoneActions>
              )}

              {/* Pending Question Card */}
              {openQuestion && (
                <DecisionNotice
                  question={openQuestion}
                  cards={deckCards}
                  heading={translate('card.decisionNeeded')}
                  fallbackTitle={translate('card.confirmNextSteps')}
                  className="ic-card ic-question-card"
                  data-drawer-pinned="true"
                  onOpenDeck={onOpenDeck}
                />
              )}
              {openQuestion && todo.gateOwner === 'human' && !todo.deployApprovedAt && (
                <div className="ic-hint" data-drawer-pinned="true" data-testid="drawer-desk-deploy"
                  style={{ fontSize: 'var(--fs-sm)', color: 'var(--ic-warn)', fontWeight: 600 }}>
                  {translate('card.deskDeployNote')}
                </div>
              )}

              {/* Plan confirmation Card */}
              {todo.phase === 'confirm' && todo.plan && !openQuestion && (
                <div className="ic-card ic-plan-card" data-drawer-pinned="true" style={{ borderColor: 'var(--ic-accent-border)' }}>
                  <div className="ic-card-head">
                    <div className="ic-card-title">{translate('card.planAwaitingApproval')}</div>
                    <button
                      type="button"
                      className="ic-btn sm ghost"
                      onClick={async () => {
                        const text = typeof todo.plan === 'string' ? todo.plan : JSON.stringify(todo.plan, null, 2)
                        const ok = await copyText(text)
                        if (ok) notify?.(translate('card.planCopied'), 'success')
                        else notify?.(translate('card.cannotCopyPlan'), 'error')
                      }}
                    >
                      <Copy size={12} />
                      {translate('common.copy')}
                    </button>
                  </div>
                  {typeof todo.plan === 'string' ? (
                    <div style={{ maxHeight: '240px', overflowY: 'auto' }}>
                      <RichContent content={todo.plan} {...markdownProps} />
                    </div>
                  ) : (
                    <pre className="ic-code-pre" style={{ maxHeight: '220px', whiteSpace: 'pre-wrap' }}>
                      {JSON.stringify(todo.plan, null, 2)}
                    </pre>
                  )}
                </div>
              )}

              {todo.stopUnconfirmed && (
                <div className="ic-card" data-drawer-pinned="true" data-testid="todo-stop-unconfirmed" style={{ borderColor: 'var(--ic-warn-border)', background: 'var(--ic-warn-soft)' }}>
                  <div className="ic-between" style={{ gap: '8px', alignItems: 'flex-start' }}>
                    <div className="ic-card-title" style={{ color: 'var(--ic-warn)', minWidth: 0 }}>{translate('card.stopUnconfirmedTitle')}</div>
                    <button
                      type="button"
                      className="ic-btn primary sm"
                      style={{ flexShrink: 0 }}
                      data-testid="todo-confirm-stopped"
                      disabled={Boolean(busyAction) || !todo.stopUnconfirmed.acknowledgeable}
                      onClick={() => runAction('confirm_stopped')}
                    >
                      <CheckCircle2 size={13} />
                      {translate('card.confirmStopped')}
                    </button>
                  </div>
                  <ul className="ic-hint" style={{ margin: '6px 0', paddingLeft: '18px' }}>
                    {(todo.stopUnconfirmed.sessions || []).flatMap(s => (s.held || []).map(h => (
                      <li key={`${s.sessionId}:${h.acpSessionId}`} data-testid="todo-stop-unconfirmed-session">
                        {translate(stopReasonKey(h.reason))}
                        {' · '}
                        {translate(s.role === 'review' ? 'card.stopUnconfirmedReview' : 'card.stopUnconfirmedBuild')}
                        {' '}
                        <span className="ic-mono">{h.acpSessionId}</span>
                      </li>
                    )))}
                  </ul>
                  <div className="ic-hint">
                    {translate(todo.stopUnconfirmed.acknowledgeable ? 'card.stopUnconfirmedHint' : 'card.stopUnconfirmedPending')}
                  </div>
                </div>
              )}

              {todo.lastError && (
                <div className="ic-card ic-error-block" data-drawer-pinned="true" data-testid="todo-error-block">
                  <div className="ic-card-head">
                    <div className="ic-row" style={{ gap: '8px', minWidth: 0, flexWrap: 'wrap' }}>
                      <div className="ic-card-title" style={{ color: 'var(--ic-danger)' }}>{translate('card.latestError')}</div>
                      {todo.lastErrorCode && (
                        <span className="ic-badge danger ic-mono" data-testid="todo-error-code">{todo.lastErrorCode}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="ic-btn sm ghost"
                      onClick={async () => {
                        const ok = await copyText(cardErrorText(todo))
                        if (ok) notify?.(translate('card.errorCopied'), 'success')
                        else notify?.(translate('card.cannotCopyError'), 'error')
                      }}
                    >
                      <Copy size={12} />
                      {translate('common.copy')}
                    </button>
                  </div>
                  <div className="ic-mono ic-error-raw">{todo.lastError}</div>
                  {todo.lastErrorRemedy && (
                    <div className="ic-error-remedy" data-testid="todo-error-remedy">
                      <span className="ic-error-remedy-label">{translate('card.suggestedAction')}</span>
                      <span className="ic-error-remedy-text">{kernelText(todo.lastErrorRemedy)}</span>
                    </div>
                  )}
                </div>
              )}

              {tab === 'overview' && (
                <>
                  <DrawerDependencies todo={todo} todos={todos} onSelect={onSelectTodo} />
                  {needsDeployApproval && (
                    <div className="ic-card" style={{ borderColor: 'var(--ic-warn-border)', background: 'var(--ic-warn-soft)' }}>
                      <div className="ic-card-title" style={{ color: 'var(--ic-warn)' }}>{translate('card.deploymentRequiresManualApprovalGateownerHuman')}</div>
                      <div className="ic-hint">{translate('card.theLeadCannotDispatchOrClose')}</div>
                    </div>
                  )}

                  {isUnreviewedCode && (
                    <div className="ic-card" style={{ borderColor: 'var(--ic-warn-border)', background: 'var(--ic-warn-soft)' }}>
                      <div className="ic-between">
                        <div className="ic-card-title" style={{ color: 'var(--ic-warn)' }}>{translate('card.missingIndependentApprovalApproved')}</div>
                        <button type="button" className="ic-btn sm" disabled={Boolean(busyAction)} onClick={() => runAction('request_review')}>
                          {translate('card.startIndependentReview')}
                        </button>
                      </div>
                      <div className="ic-hint">{translate('card.withConfirmunreviewedmergeEnabledTheLeadNeeds')}</div>
                    </div>
                  )}

                  {todo.stall?.suspicious && (
                    <div className="ic-card" data-testid="todo-stall-alert" style={{ borderColor: 'var(--ic-danger-border)', background: 'var(--ic-danger-soft)' }}>
                      <div className="ic-card-title" style={{ color: 'var(--ic-danger)' }}>
                        {translate('card.stallWarningIdleForAbout')} {Math.max(1, Math.round((todo.stall.silentMs || 0) / 60000))} {translate('settings.min')}
                        {Array.isArray(todo.stall.activeTools) && todo.stall.activeTools.length > 0
                          ? translate('card.waitingFor', { value: todo.stall.activeTools.slice(-2).join(translate('punctuation.list')) })
                          : ''}
                      </div>
                      <div className="ic-hint">{translate('card.afterTheHardLimitAndA')}</div>
                    </div>
                  )}

                  <div className="ic-grid-2">
                    <div className="ic-stat-box">
                      <span className="ic-stat-label">{translate('card.developerReviewer')}</span>
                      <div className="ic-drawer-assignees" data-testid="drawer-assignees">
                        <span className={`ic-drawer-assignee-chip ${todo.phase === 'building' ? 'is-active' : ''}`} data-testid="drawer-builder-chip">
                          <AgentAvatar
                            agent={builder}
                            id={todo.agentId || 'agent-builder'}
                            role="builder"
                            size={20}
                            testId="drawer-builder-avatar"
                          />
                          <span>{builder?.name || todo.agentId || translate('card.defaultDeveloper')}</span>
                          <span className="ic-drawer-assignee-role">{todo.phase === 'building' ? translate('phase.building') : translate('card.developer')}</span>
                        </span>
                        <span className={`ic-drawer-assignee-chip ${isReviewing ? 'is-active' : ''}`} data-testid="drawer-reviewer-chip">
                          <AgentAvatar
                            agent={reviewer}
                            id={todo.reviewerAgentId || 'agent-reviewer'}
                            role="reviewer"
                            size={20}
                            testId="drawer-reviewer-avatar"
                          />
                          <span>{reviewer?.name || todo.reviewerAgentId || translate('card.defaultReviewer')}</span>
                          <span className="ic-drawer-assignee-role">{isReviewing ? translate('phase.reviewing') : translate('card.reviewerRole')}</span>
                        </span>
                      </div>
                      {(todo.gateOwner === 'human' || commitFact) && (
                        <span className="ic-drawer-facts" data-testid="drawer-facts">
                          {todo.gateOwner === 'human' && (
                            <span className={`ic-badge ${todo.deployApprovedAt ? 'success' : 'warn'}`}>
                              {todo.deployApprovedAt ? translate('card.deploymentApproved') : translate('board.approvalRequired')}
                            </span>
                          )}
                          {commitFact && (
                            <span className="ic-drawer-fact ic-mono" title={commitFact.title} data-testid="drawer-commit-fact">
                              <GitMerge size={12} aria-hidden="true" />
                              <span className="ic-drawer-fact-label">{commitFact.label}</span>
                              <span className="ic-drawer-fact-value">{commitFact.value}</span>
                            </span>
                          )}
                        </span>
                      )}
                    </div>
                    <div className="ic-stat-box" data-testid="drawer-model-box" data-model-role={isReviewing ? 'review' : 'build'}>
                      <span className="ic-stat-label">
                        {isReviewing
                          ? (todoContextStatus.known ? translate('card.reviewModelAndContextWindow') : translate('board.reviewModel'))
                          : (todoContextStatus.known ? translate('card.actualModelAndContextWindowThis') : translate('card.actualModelThisTurn'))}
                      </span>
                      <span className="ic-mono" style={{ fontSize: 'var(--fs-xs)', wordBreak: 'break-all' }} data-testid="drawer-active-model">
                        {modelInfo?.fullModel || translate('models.engineDefaultModel')}
                      </span>
                      <span className="ic-hint">
                        {translate('card.reasoning')}{modelInfo?.effortLabel || formatEffortLabel('')}
                        {todoContextStatus.known && (
                          <>
                            {translate('card.contextWindow')}
                            <strong
                              className="ic-mono"
                              data-testid="todo-context-window"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {todoContextStatus.windowLabel}
                            </strong>
                          </>
                        )}
                        {todoContextStatus.known && todoContextStatus.contextUsed != null ? (
                          <span style={{ whiteSpace: 'nowrap', marginLeft: '4px', color: todoContextStatus.shouldWarn ? 'var(--status-warn)' : 'inherit', fontWeight: todoContextStatus.shouldWarn ? 600 : 400 }}>
                            {translate('card.used')} {todoContextStatus.usedLabel} · {todoContextStatus.percent}{translate('card.threshold')} {todoContextStatus.thresholdPercent}{translate('card.percentEnd')}
                          </span>
                        ) : (
                          todoContextStatus.known ? translate('card.threshold2', { thresholdPercent: todoContextStatus.thresholdPercent }) : ''
                        )}
                        {activeModelState?.unsupported ? translate('card.modelChangeNotApplied', { reason: kernelText(activeModelState.reason) || translate('card.unsupportedByEngine') }) : ''}
                        {['unsupported', 'failed'].includes(activeModelState?.effortStatus) && (
                          <> · {kernelText(activeModelState.effortReason) || translate('card.effortNotApplied', { effort: formatEffortLabel(activeModelState.requestedEffort) })}</>
                        )}
                      </span>
                      {isReviewing && buildModelInfo?.fullModel && (
                        <span className="ic-hint ic-mono" style={{ fontSize: 'var(--fs-xs)', overflowWrap: 'anywhere' }}>
                          {translate('card.buildModel')}{buildModelInfo.fullModel}
                        </span>
                      )}
                      {isReviewing && (
                        <ReviewRoutingNote
                          notice={describeReviewRouting(activeReviewRouting(todo), {
                            buildModel: buildModelInfo?.fullModel || '',
                            reviewModel: todo?.reviewModelState?.actualModelId || '',
                          })}
                          testId="drawer-review-routing"
                        />
                      )}
                      {todoContextStatus.known && todoContextStatus.percent != null && (
                        <div className="ic-context-bar" aria-hidden="true">
                          <div
                            className={`ic-context-bar-fill ${todoContextStatus.shouldWarn ? 'is-warn' : ''}`}
                            style={{ width: `${Math.min(100, Math.max(2, todoContextStatus.percent))}%` }}
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  {todoContextStatus.shouldWarn && (
                    <div className="ic-context-alert-card" role="alert" data-testid="todo-context-alert">
                      <div className="ic-row" style={{ gap: '6px' }}>
                        <AlertTriangle size={14} style={{ color: 'var(--status-warn)', flexShrink: 0 }} />
                        <span className="ic-context-alert-title">
                          {translate('card.contextWarningUsed')} {todoContextStatus.percent}{translate('card.percentStart')}{todoContextStatus.usedLabel} / {todoContextStatus.windowLabel}{translate('card.threshold3')} {todoContextStatus.thresholdPercent}{translate('card.percentEnd')}
                        </span>
                      </div>
                      <div>{translate('card.sendCompactOrCompressManuallySwitch')}</div>
                    </div>
                  )}

                  {(progressText || agentTodos.length > 0) && (
                    <div className="ic-card ic-todo-progress-card" data-testid="todo-progress-card">
                      <div className="ic-card-head">
                        <div className="ic-card-title">
                          {translate('card.workerProgress')}
                          {agentTodos.length > 0 && (
                            <span className="ic-agent-todo-count" data-testid="agent-todo-count">
                              {translate('card.agentTodosDone', { done: agentTodos.filter(item => item.status === 'completed').length, total: agentTodos.length })}
                            </span>
                          )}
                        </div>
                        {progressText && Number(todo.progressUpdatedAt || 0) > 0 && (
                          <span className="ic-todo-progress-time ic-mono" data-testid="todo-progress-time">
                            {translate('card.progressUpdatedAt', { time: formatShanghaiTime(todo.progressUpdatedAt) })}
                          </span>
                        )}
                      </div>
                      {progressText && <div className="ic-todo-progress-text" data-testid="todo-progress-text">{kernelText(progressText)}</div>}
                      {agentTodos.length > 0 && <AgentTodoList todos={agentTodos} />}
                    </div>
                  )}

                  {typeof todo.deliverable?.delivered === 'boolean' && (
                    <div className="ic-card">
                      <div className="ic-card-head">
                        <div className="ic-card-title">{translate('card.nonCodeDeliveryCheck')}</div>
                        <div className="ic-row">
                          <span className={`ic-badge ${todo.deliverable.delivered ? 'success' : 'warn'}`}>
                            {todo.deliverable.delivered ? translate('card.deliveryVerified') : translate('card.undelivered', { reason: kernelText(todo.deliverable.reason) || 'rejected' })}
                          </span>
                          {todo.deliverable.text && (
                            <>
                              <button
                                type="button"
                                className="ic-btn sm"
                                onClick={async () => {
                                  const ok = await copyText(todo.deliverable.text)
                                  if (ok) notify?.(translate('card.fullDeliveryCopied'), 'success')
                                  else notify?.(translate('card.cannotCopyDelivery'), 'error')
                                }}
                              >
                                <Copy size={12} />
                                {translate('common.copy')}
                              </button>
                              <button type="button" className="ic-btn sm" onClick={handleExport} data-testid="btn-export-deliverable">
                                <Download size={12} />
                                {translate('card.exportMd')}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      {todo.deliverable.hint && <div className="ic-hint" style={{ color: 'var(--ic-warn)' }}>{kernelText(todo.deliverable.hint)}</div>}
                      {todo.deliverable.text && (
                        <RichContent content={todo.deliverable.text} {...markdownProps} />
                      )}
                    </div>
                  )}

                  {todo.spec && (
                    <div className="ic-card">
                      <div className="ic-card-head">
                        <div className="ic-card-title">{translate('card.taskSpecification')}</div>
                        <button
                          type="button"
                          className="ic-btn sm ghost"
                          onClick={async () => {
                            const ok = await copyText(todo.spec)
                            if (ok) notify?.(translate('card.specCopied'), 'success')
                            else notify?.(translate('card.cannotCopySpec'), 'error')
                          }}
                        >
                          <Copy size={12} />
                          {translate('common.copy')}
                        </button>
                      </div>
                      <RichContent content={todo.spec} {...markdownProps} />
                    </div>
                  )}

                  {Array.isArray(todo.acceptance) && todo.acceptance.length > 0 && (
                    <div className="ic-card">
                      <div className="ic-card-title">{translate('card.checklist')}{todo.acceptance.length})</div>
                      <ul className="ic-drawer-checklist">
                        {todo.acceptance.map((item, idx) => (
                          <li key={idx}>{typeof item === 'string' ? item : (item.text || JSON.stringify(item))}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {todo.review && (() => {
                    const isStale = Boolean(todo.review.stale)
                    const isInconclusive = todo.review.verdict === 'INCONCLUSIVE'
                    const badgeTone = isStale ? 'danger' : (todo.review.verdict === 'APPROVED' ? 'success' : 'warn')
                    const badgeLabel = isStale
                      ? translate('card.expired', { verdict: todo.review.verdict || 'STALE' })
                      : (todo.review.verdict || 'PENDING')
                    const dirtyFiles = Array.isArray(todo.review.dirtyFiles) ? todo.review.dirtyFiles : []
                    return (
                    <div
                      className="ic-card"
                      data-testid="todo-review-card"
                      style={isStale ? { borderColor: 'var(--ic-danger-border)', background: 'var(--ic-danger-soft)' } : undefined}
                    >
                      <div className="ic-card-head">
                        <div className="ic-card-title" style={isStale ? { color: 'var(--ic-danger)' } : undefined}>
                          <ShieldCheck size={15} />
                          {translate('card.independentReviewVerdict')}
                        </div>
                        <div className="ic-row" style={{ gap: '6px' }}>
                          <span className={`ic-badge ${badgeTone}`} data-testid="todo-review-badge">
                            {badgeLabel}
                          </span>
                          {todo.review.summary && (
                            <button
                              type="button"
                              className="ic-btn sm ghost"
                              onClick={async () => {
                                const ok = await copyText(todo.review.summary)
                                if (ok) notify?.(translate('card.reviewCopied'), 'success')
                                else notify?.(translate('card.cannotCopyReview'), 'error')
                              }}
                            >
                              <Copy size={12} />
                              {translate('common.copy')}
                            </button>
                          )}
                        </div>
                      </div>
                      {isStale && (
                        <div className="ic-hint" data-testid="todo-review-stale-reason" style={{ color: 'var(--ic-danger)' }}>
                          {translate('card.reviewExpired')}{kernelText(todo.review.staleReason) || translate('card.theBranchHasChangedSinceReview')}
                          {dirtyFiles.length > 0 && !String(todo.review.staleReason || '').includes(tZh('card.uncommitted')) ? translate('card.uncommittedFiles', { first: dirtyFiles.slice(0, 6).join(translate('punctuation.list')), second: dirtyFiles.length > 6 ? translate('card.total', { count: dirtyFiles.length }) : '' }) : ''}
                        </div>
                      )}
                      {!isStale && isInconclusive && (
                        <div className="ic-hint" style={{ color: 'var(--ic-warn)' }}>
                          {translate('card.noExplicitVerdictApprovedChangesRequested')}
                        </div>
                      )}
                      <RichContent content={todo.review.summary || translate('card.noSummary')} {...markdownProps} />
                      <div className="ic-hint">
                        {reviewer?.name ? translate('card.reviewer', { name: reviewer.name }) : ''}
                        {(todo.review.reviewerModel || reviewModelInfo?.fullModel) ? translate('card.model', { reviewerModel: todo.review.reviewerModel || reviewModelInfo.fullModel }) : ''}
                        {translate('card.reviewedAt')}{formatShanghaiTime(todo.review.reviewedAt, { includeSeconds: true })}
                        {todo.review.headSha ? translate('card.boundSha', { value: todo.review.headSha.slice(0, 8) }) : ''}
                      </div>
                      <ReviewRoutingNote
                        notice={describeReviewRouting(verdictReviewRouting(todo), {
                          buildModel: buildModelInfo?.fullModel || '',
                          reviewModel: todo.review.reviewerModel || '',
                        })}
                        testId="todo-review-routing"
                      />
                    </div>
                    )
                  })()}

                  {todo.testGate && (() => {
                    const gateOutput = todo.testGate.outputTail
                      || [todo.testGate.stdout, todo.testGate.stderr].filter(Boolean).join('\n--- stderr ---\n')
                    const gateFailures = Array.isArray(todo.testGate.failures) ? todo.testGate.failures : []
                    return (
                    <div className="ic-card" data-testid="todo-test-gate-card">
                      <div className="ic-card-head">
                        <div className="ic-card-title">
                          <Terminal size={15} />
                          {translate('card.testGate')}
                        </div>
                        <div className="ic-row">
                          <span className={`ic-badge ${todo.testGate.exitCode === 0 ? 'success' : 'danger'}`}>
                            exit={todo.testGate.exitCode ?? '—'}
                          </span>
                          {gateOutput && (
                            <button
                              type="button"
                              className="ic-btn sm ghost"
                              onClick={async () => {
                                const ok = await copyText(gateOutput)
                                if (ok) notify?.(translate('card.testOutputCopied'), 'success')
                                else notify?.(translate('card.couldNotCopyTestOutput'), 'error')
                              }}
                            >
                              <Copy size={12} />
                              {translate('card.copyOutput')}
                            </button>
                          )}
                        </div>
                      </div>
                      {todo.testGate.summary && <div>{gateSummary(todo.testGate.summary)}</div>}
                      {gateFailures.length > 0 && (
                        <ul className="ic-gate-failures" data-testid="todo-test-gate-failures">
                          {gateFailures.slice(0, 12).map((f, i) => (
                            <li key={i} className="ic-mono">{typeof f === 'string' ? f : (f?.name || f?.message || JSON.stringify(f))}</li>
                          ))}
                        </ul>
                      )}
                      {gateOutput && (
                        <pre className="ic-code-pre" data-testid="todo-test-gate-output" style={{ maxHeight: '220px' }}>
                          {gateOutput}
                        </pre>
                      )}
                    </div>
                    )
                  })()}

                  {/* Follow-up / Request changes composer */}
                  <div className="ic-card">
                    <div className="ic-card-title">
                      <MessageSquare size={15} />
                      {translate('card.followUpRequestChanges')}
                    </div>
                    <textarea
                      className="ic-textarea"
                      rows={2}
                      value={note}
                      onChange={e => setNote(e.target.value)}
                      placeholder={todo.phase === 'building'
                        ? translate('card.interruptToRedirectThisBuildNow')
                        : translate('card.addInstructionsOrRequestChanges')}
                      data-testid="drawer-note"
                      {...imeGuardProps()}
                    />
                    <div className="ic-row ic-drawer-note-actions" style={{ justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="ic-btn sm"
                        disabled={!note.trim() || Boolean(busyAction)}
                        onClick={() => runAction('request_changes', { note: note.trim() })}
                      >
                        {translate('card.requestChanges')}
                      </button>
                      {todo.phase === 'building' && (
                        <button
                          type="button"
                          className="ic-btn sm"
                          disabled={!note.trim() || Boolean(busyAction)}
                          title={translate('card.stopThisBuildTurnAndImmediately')}
                          data-testid="btn-drawer-interrupt-steer"
                          onClick={() => runAction('message_todo', { note: note.trim(), interrupt: true })}
                        >
                          {translate('card.interruptRedirect')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="ic-btn primary sm"
                        disabled={!note.trim() || Boolean(busyAction)}
                        onClick={() => runAction('message_todo', { note: note.trim() })}
                      >
                        {translate('card.sendInstructions')}
                      </button>
                    </div>
                  </div>
                </>
              )}

              {tab === 'run' && (
                <RunLogPanel
                  todo={todo}
                  running={isRunning}
                  builder={builder}
                  reviewer={reviewer}
                  activeModelLabel={logModelLabel(modelInfo)}
                  buildModelLabel={logModelLabel(buildModelInfo)}
                  reviewModelLabel={logModelLabel(reviewModelInfo) || formatModelDisplayName(todo?.review?.reviewerModel) || ''}
                  onReload={loadDetail}
                  notify={notify}
                />
              )}

              {tab === 'diffs' && (
                <>
                  <div className="ic-between">
                    <div className="ic-hint">
                      {translate('diagnostics.total2')} {todo.diffs?.length || 0} {translate('card.filesChanged')}
                      {workspaceCard
                        ? translate('card.folderSnapshotAddedChangedRemoved', { added: todo.diffStat?.added || 0, modified: todo.diffStat?.modified || 0, deleted: todo.diffStat?.deleted || 0, fourth: todo.diffStat?.capturedAt ? translate('punctuation.suffix', { text: new Date(todo.diffStat.capturedAt).toLocaleString(localeTag(), { timeZone: 'Asia/Shanghai', hourCycle: 'h23' }) }) : '' })
                        : (todo.diffStat?.additions !== undefined ? translate('card.lineDiff', { additions: todo.diffStat.additions, deletions: todo.diffStat.deletions || 0 }) : '')}
                    </div>
                    <div className="ic-row" style={{ gap: '6px' }}>
                      {todo.diffs?.length > 0 && (
                        <button
                          type="button"
                          className={`ic-btn sm ghost ic-diff-wrap-toggle${diffWrap ? ' is-on' : ''}`}
                          aria-pressed={diffWrap}
                          title={translate('card.diffWrapHint')}
                          onClick={() => setDiffWrap(prev => writeDiffWrap(!prev))}
                          data-testid="btn-diff-wrap"
                        >
                          <WrapText size={13} />
                          {translate('card.diffWrapLines')}
                        </button>
                      )}
                      {todo.diffs?.length > 1 && (
                        <button
                          type="button"
                          className="ic-btn sm ghost"
                          onClick={() => setDiffExpandSignal(prev => ({ open: !(prev?.open ?? (todo.diffs.length <= 4)), seq: (prev?.seq || 0) + 1 }))}
                          data-testid="btn-diff-toggle-all"
                        >
                          {(diffExpandSignal?.open ?? (todo.diffs.length <= 4)) ? translate('card.collapseAll') : translate('chat.expandAll')}
                        </button>
                      )}
                      {todo.diffs?.length > 0 && (
                        <button
                          type="button"
                          className="ic-btn sm"
                          disabled={Boolean(busyAction)}
                          onClick={() => runAction('refresh_diff_direct')}
                        >
                          <RefreshCw size={13} />
                          {translate('card.refreshDiff')}
                        </button>
                      )}
                    </div>
                  </div>
                  {!todo.diffs?.length ? (
                    <div className="ic-dashed-card ic-empty-state" data-testid="todo-diff-empty">
                      <NoDiffIllustration size={84} />
                      <div className="ic-dashed-title">{translate('card.noChangesCaptured')}</div>
                      <p className="ic-dashed-desc">{translate('card.afterTheAgentEditsTheIsolated')}</p>
                      <div className="ic-empty-actions">
                        <button
                          type="button"
                          className="ic-btn sm"
                          disabled={Boolean(busyAction)}
                          onClick={() => runAction('refresh_diff_direct')}
                          data-testid="btn-diff-empty-refresh"
                        >
                          <RefreshCw size={13} />
                          {translate('card.refreshDiff')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    todo.diffs.map((file, idx) => (
                      <DiffFileCard
                        key={`${file.path}-${idx}`}
                        file={file}
                        defaultExpanded={todo.diffs.length <= 4 || idx < 4}
                        expandSignal={diffExpandSignal}
                        wrap={diffWrap}
                        notify={notify}
                      />
                    ))
                  )}
                </>
              )}

              {tab === 'timeline' && (
                <div className="ic-card">
                  <div className="ic-card-title">{translate('card.timeline2')}</div>
                  {!todo.timeline?.length ? (
                    <div className="ic-dashed-card compact ic-empty-state" data-testid="todo-timeline-empty">
                      <NoTimelineIllustration size={60} />
                      <p className="ic-dashed-desc">{translate('card.noEventsYet')}</p>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {todo.timeline.map((item, idx) => {
                        const rawText = typeof item === 'string'
                          ? item
                          : (item.event || item.message || JSON.stringify(item))
                        const remedy = typeof item === 'object' && item?.remedy ? String(item.remedy) : ''
                        const errorCode = typeof item === 'object' && item?.errorCode ? String(item.errorCode) : ''
                        const suffix = remedy ? tZh('card.suggestedAction2', { remedy }) : ''
                        const text = suffix && rawText.endsWith(suffix)
                          ? rawText.slice(0, -suffix.length)
                          : rawText
                        return (
                          <div
                            key={idx}
                            className={`ic-queue-item${remedy ? ' ic-timeline-failed' : ''}`}
                            style={{ alignItems: remedy ? 'stretch' : 'flex-start' }}
                            data-testid={remedy ? 'timeline-failed-item' : undefined}
                          >
                            {remedy ? (
                              <>
                                <div className="ic-between" style={{ alignItems: 'flex-start', gap: '8px' }}>
                                  <div className="ic-row" style={{ gap: '6px', flexWrap: 'wrap', alignItems: 'flex-start', minWidth: 0, flex: 1 }}>
                                    {errorCode && (
                                      <span className="ic-badge danger ic-mono" style={{ flexShrink: 0 }} title={errorCode}>{errorCode}</span>
                                    )}
                                    <div style={{ minWidth: 0, flex: '1 1 160px' }}>
                                      <RichContent content={text} {...markdownProps} />
                                    </div>
                                  </div>
                                  <span className="ic-hint ic-mono" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                                    {formatShanghaiTime(item.at, { includeSeconds: true })}
                                  </span>
                                </div>
                                <div className="ic-error-remedy compact" data-testid="timeline-error-remedy">
                                  <span className="ic-error-remedy-label">{translate('card.suggestedAction')}</span>
                                  <span className="ic-error-remedy-text">{kernelText(remedy)}</span>
                                </div>
                              </>
                            ) : (
                              <>
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <RichContent content={text} {...markdownProps} />
                                  <ReviewRoutingNote
                                    notice={timelineRoutingNotices[idx]}
                                    testId={item?.kind === 'review.model' ? 'timeline-review-actual' : 'timeline-review-routing'}
                                  />
                                </div>
                                <span className="ic-hint ic-mono" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                                  {formatShanghaiTime(item.at, { includeSeconds: true })}
                                </span>
                              </>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </aside>
      <ConfirmDialog
        open={confirmDelete && Boolean(todo)}
        title={translate('card.deleteCard2', { number: todo?.number ?? '' })}
        message={translate('card.permanentlyDeleteIncludingItsTimelineConversations', { title: todo?.title || '' })}
        detail={todo ? (
          <>
            {todoDeleteConfirmLines(todo).map(line => <div key={line}>{line}</div>)}
            {todo.worktreePath ? <div><span className="ic-confirm-label">{translate('card.worktree')}</span><code className="ic-mono ic-confirm-code">{todo.worktreePath}</code></div> : null}
            {todo.branchName ? <div><span className="ic-confirm-label">{translate('card.branch')}</span><code className="ic-mono ic-confirm-code">{todo.branchName}</code></div> : null}
          </>
        ) : ''}
        confirmLabel={translate('card.deleteCard')}
        busy={busyAction === 'delete'}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => runAction('delete')}
        testId="confirm-delete-todo"
      />
      {confirmDialog}
    </div>
  )
}

// Keyed by card and tab so returning to the overview always restores all the actions.
function PhoneActions({ compact, children }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="ic-drawer-flow" data-drawer-pinned="true" data-testid="drawer-flow">
      {compact && (
        <button type="button" className="ic-btn sm ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? translate('card.collapseActions') : translate('card.expandActions')}
        </button>
      )}
      {(!compact || expanded) && children}
    </div>
  )
}

/** Two lines of the card's title stay on a phone's screen; a longer one opens on a tap (#459). */
function PhoneTitle({ text }) {
  const ref = useRef(null)
  const [long, setLong] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    if (open) return undefined
    const watch = new ResizeObserver(() => setLong(ref.current?.scrollHeight > ref.current?.clientHeight + 1))
    watch.observe(ref.current)
    return () => watch.disconnect()
  }, [text, long, open])
  const lines = <span ref={ref} className={`ic-drawer-title-text${open ? ' is-open' : ''}`}>{text}</span>
  return (
    <div className="ic-modal-title">
      {long
        ? <button type="button" className="ic-drawer-title-btn" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="drawer-title-toggle">{lines}</button>
        : lines}
    </div>
  )
}

function DependencyButton({ card, direction, onSelect }) {
  // A completed prerequisite outside the current page has only an ID (it is no longer in blockedBy).
  const [extra, setExtra] = useState(null)
  useEffect(() => {
    if (card.number) return
    let cancelled = false
    rpc('get-todo-detail', { todoId: card.id }).then(({ todo }) => {
      if (!cancelled) setExtra({ number: todo.number, title: todo.title })
    }).catch(() => {}) // The ID remains navigable if the lookup fails.
    return () => { cancelled = true }
  }, [card.id, card.number])
  const { number, title } = card.number ? card : extra || card
  const label = number ? '#' + number : card.id
  return (
    <button
      type="button"
      className="ic-drawer-dependency-chip"
      data-dependency-id={card.id}
      title={title}
      aria-label={[direction, label, title].filter(Boolean).join(' ')}
      onClick={() => onSelect(card.id)}
    >
      {label}
    </button>
  )
}

function DrawerDependencies({ todo, todos, onSelect }) {
  const chain = useMemo(() => drawerDependencies(todos, todo), [todos, todo])
  if (!chain) return null
  const { before, after, step, total, waiting } = chain
  const group = (cards, direction) => (
    <span className="ic-drawer-dependency-group">
      {direction}
      {cards.map(card => (
        <DependencyButton key={card.id} card={card} direction={direction} onSelect={onSelect} />
      ))}
    </span>
  )
  return (
    <div className="ic-drawer-dependencies">
      <div className="ic-drawer-dependency-path">
        {before.length > 0 && <>{group(before, translate('card.dependencyBefore'))}<ArrowRight size={14} aria-hidden="true" /></>}
        <span className="ic-drawer-dependency-chip" aria-current="step">{translate('card.dependencyCurrent')} #{todo.number}</span>
        {after.length > 0 && <><ArrowRight size={14} aria-hidden="true" />{group(after, translate('card.dependencyNext'))}</>}
      </div>
      <span className="ic-drawer-dependency-step">{translate('card.dependencyStep', { step, total })}</span>
      {waiting.length > 0 && (
        <div className="ic-drawer-dependency-wait">
          <Clock size={14} aria-hidden="true" />
          {translate('card.dependencyWaiting', { cards: new Intl.ListFormat(localeTag()).format(waiting.map(c => '#' + c.number)) })}
        </div>
      )}
    </div>
  )
}
