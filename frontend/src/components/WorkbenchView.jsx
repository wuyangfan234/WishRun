import { kernelText, roleName } from '../lib/i18n/kernel.js'
import { countPendingCardsByTopic, isDecisionPutAside } from '../lib/card-deck.js'
import { cardMentions, topicCardIndex } from '../lib/topic-card-links.js'
import { IconButton } from './affectui/icon-button-clean.tsx'
import { ComposerBody, fitComposerDraft } from './affectui/chat-composer-clean.tsx'
import EngineLogo from './EngineLogo.jsx'
import CopyMark, { useCopied } from './CopyMark.jsx'
import DecisionNotice from './DecisionNotice.jsx'
import { isWaitingFolded, waitingInstanceKey, writeWaitingFolded } from '../lib/waiting-card.js'
import { localeTag, t as translate, tZh } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUpToLine,
  AtSign,
  Bell,
  Bug,
  Check,
  ChevronDown,
  ChevronUp,
  Folder,
  FolderGit2,
  GitCompare,
  ImagePlus,
  Layers,
  LifeBuoy,
  ListPlus,
  LoaderCircle,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  SquareKanban,
  Play,
  Plus,
  SlidersHorizontal,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { OrbitBoardIcon, SendLaunchIcon } from './Icons.jsx'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import { formatEffortLabel, formatHarnessLabel } from '../lib/agent-avatar.js'
import { stopReasonKey } from '../lib/stop-reasons.js'
import { harnessState } from '../lib/harness-matrix.js'
import { AgentAvatar } from './AgentAvatar.jsx'
import ExecutorPicker from './ExecutorPicker.jsx'
import KanbanBoard, { BoardFilterButton, BoardFilterChips, ProgressRing } from './KanbanBoard.jsx'
import BoardSummaryTab from './BoardSummary/index.jsx'
import PaneResizeHandle from './PaneResizeHandle.jsx'
import {
  PANE_DRAG_THRESHOLD,
  clampComposerHeight,
  composerHeightBounds,
  measureComposerAvailableHeight,
  readComposerHeight,
  resolveComposerHeight,
  writeComposerHeight,
} from '../lib/pane-resize.js'
import {
  MAX_ATTACHMENT_BYTES,
  PHASE_META,
  canDeletePendingAttachment,
  copyText,
  deleteAttachment,
  evaluateContextStatus,
  formatActiveModelLabel,
  formatFileSize,
  formatModelDisplayName,
  formatShanghaiTime,
  randomLocalId,
  refreshMissingEfforts,
  rpc,
  snapshotSubmittedAt,
  uploadAttachment,
  workbenchStreamDisconnected,
} from '../lib/api.js'
import { BrandHeroIllustration, NoCardsIllustration, NoTopicsIllustration } from './BrandIllustrations.jsx'
import { LoadFailed, LoadingState, UNKNOWN_COUNT } from './LoadState.jsx'

import RepoBrowser from './RepoBrowser.jsx'
import useLiveRefresh from './useLiveRefresh.js'
import RichContent, { ImageLightbox } from './RichContent.jsx'
import MessageAttachments, { AttachmentTypeIcon } from './MessageAttachments.jsx'
import { buildTopicDiagnostic } from '../lib/topic-locator.js'
import {
  ATTACHMENT_ACCEPT,
  attachmentCopyLine,
  attachmentTypeInfo,
  formatAttachmentLimit,
  isSupportedAttachmentFile,
  pendingFileKind,
} from '../lib/attachments.js'
import { AssistantMessage, ChatHistory, LiveRunBlock } from './ChatStream.jsx'
import ModelPicker from './ModelPicker.jsx'
import EffortSlider, { EffortMeter, UnlistedEffort } from './EffortSlider.jsx'
import { describeModelSwitch, effortChoicesForSelection, resolveTopicModelView } from '../lib/model-picker.js'
import useTopicStream from './useTopicStream.js'
import useHoldPage from './useHoldPage.js'
import useKeepPlace from './useKeepPlace.js'
import useTopicHistory from './useTopicHistory.js'
import useLocalSends from './useLocalSends.js'
import { acceptSend, addSend, createLocalSend, dropSend, expectsQueue, repliesAbove, rowIdOf, unsettledSends } from '../lib/local-sends.js'
import OlderMessagesLoader from './OlderMessagesLoader.jsx'
import { formatDuration, replyLengthInfo, resolveReplyDuration } from '../lib/chat-stream.js'
import { formatComposerContextLabel, groupTopicMessages, isAutomatedWakeMessage, summarizeAutomatedWake } from '../lib/workbench-ui.js'
import {
  MAX_DRAFT_TEXT_CHARS,
  buildComposedPrompt,
  clearComposerDraft,
  hasDraggedCardType,
  mergeReferencedCard,
  parseDraggedCard,
  readComposerDraft,
  readComposerDraftSnapshot,
  orderedTopicQueue,
  draftAfterReject,
  draftAfterSend,
  draftAfterWithdraw,
  writeComposerDraft,
} from '../lib/composer-draft.js'
import {
  contextRingModel,
  describeCompactError,
  matchesExpandComposerKey,
  matchesExpandedSendKey,
  ringDash,
  summarizeCompactResult,
} from '../lib/context-ring.js'
import {
  followAfterResize, followBehavior, hasPendingScroll, isNearBottom, jumpLabel,
  readingAnchors, releaseReplyRange, restoreMessageAnchor, survivingAnchor, visibleMessageAnchor,
} from '../lib/chat-scroll.js'
import { watchKeyboard } from '../lib/keyboard-viewport.js'
import { watchTouchScroll } from '../lib/touch-scroll.js'
import { doneLaneMore, serverProgress } from '../lib/state-view.js'
import { earliestSeq } from '../lib/topic-history.js'
import { boardTopics } from '../lib/topic-scope.js'
import { uiPx } from '../lib/ui-scale.js'
import {
  briefRows,
  briefStartsExpanded,
  briefTotalChars,
  pickBriefSummary,
  readBriefExpanded,
  truncateBriefField,
  writeBriefExpanded,
} from '../lib/topic-brief.js'
import {
  isRightPanelHidden,
  matchesRightPanelToggleKey,
  readWorkbenchLayout,
  toggleChatPanel,
  toggleRightPanel,
  writeWorkbenchLayout,
} from '../lib/workbench-layout.js'
import {
  BOARD_PANE_ID,
  DEFAULT_BOARD_FILTERS,
  SPLIT_CSS_VARS,
  SPLIT_KEY_STEP,
  applyBoardFilters,
  activeFilterChips,
  boardHeadCompact,
  boardHeadNarrow,
  boardLaneCounts,
  clampSplitChatWidth,
  filterBoardTodos,
  matchesBoardExpandKey,
  readSplitChatWidth,
  splitChatBounds,
  writeSplitChatWidth,
} from '../lib/board-view.js'
import { boardSingleLane } from '../lib/board-single-lane.js'

const PHONE_QUERY = '(max-width: 860px)'
const NO_MODEL_WINDOWS = {}
const BOARD_SCOPES = [
  { value: 'all', get label() { return translate('board.scope.all') }, icon: Layers },
  { value: 'project', get label() { return translate('board.scope.project') }, icon: Folder },
]

function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => {
    try { return Boolean(window.matchMedia?.(query).matches) } catch { return false }
  })
  useEffect(() => {
    let mql
    try { mql = window.matchMedia?.(query) } catch { mql = null }
    if (!mql) return undefined
    const onChange = () => setMatches(mql.matches)
    onChange()
    mql.addEventListener?.('change', onChange)
    return () => mql.removeEventListener?.('change', onChange)
  }, [query])
  return matches
}

/**
 * #56 SVG ring for the topic's context usage. `model` comes from contextRingModel(): the arc is the real percent,
 * an empty track when the window is known but usage is not, a dashed track when even the window is unknown.
 */
function ContextRing({ model, size = 16, stroke = 2.5 }) {
  const r = (size - stroke) / 2
  const { circumference, offset } = ringDash(model.fraction, r)
  return (
    <svg
      className={`ic-ctx-ring is-${model.mode}${model.warn ? ' is-warn' : ''}`}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
      data-testid="ctx-ring-svg"
    >
      <circle className="ic-ctx-ring-track" cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} />
      {model.mode === 'used' && (
        <circle
          className="ic-ctx-ring-arc"
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      )}
    </svg>
  )
}

const CONTEXT_PANEL_WIDTH = 340

// The mobile shell follows the visual viewport, which iOS can both pan and shrink.
// Measure the fixed panels from its edges, leaving an inset even when the draft fills the screen.
function composerPanelBounds(workbench, anchorTop, { minimum, gap = 8 }) {
  const shell = workbench?.closest('.ic-shell')?.getBoundingClientRect()
  const top = shell?.top ?? 0
  const bottom = shell?.bottom ?? window.innerHeight
  const height = bottom - top
  const maxHeight = Math.min(560, Math.max(0, height - 16), Math.max(minimum, anchorTop - top - gap - 8))
  return { maxHeight, bottom: Math.min(Math.max(8, bottom - anchorTop + gap), height - maxHeight - 8) }
}

const SLASH_COMMANDS = [
  { cmd: '/new-card', get desc() { return translate('workbench.openNewCardDialog') } },
  { cmd: '/brief', get desc() { return translate('workbench.showOrHideTheTopicBrief') } },
  { cmd: '/autopilot', get desc() { return translate('workbench.toggleAutopilotForThisTopic') } },
  { cmd: '/stop', get desc() { return translate('workbench.stopTheCurrentLeadTurn') } },
]

export default function WorkbenchView({
  state,
  activeProject,
  boardProjectId,
  onChangeBoardScope,
  activeTopic: topicSnapshot,
  catalogRevision = 0,
  incomingCardRef = null,
  onConsumeIncomingCard,
  boardRevealRequest = 0,
  onConsumeBoardReveal,
  onSelectTodo,
  onSelectTopic,
  onOpenCreateTodo,
  onCreateTopic,
  onStateUpdated,
  onRefreshState,
  onLoadMoreTodos,
  notify,
  onAssignTopic,
  deckCards = [],
  onOpenDeck,
  // #372 Phones only: the panel on screen ('topics' | 'board' | 'chat', owned by App) and what App puts into it.
  phonePanel = 'topics',
  phoneHome = null,
  phoneBack = null,
  phoneActions = null,
  streamStatus = 'connected',
  streamLabel = '',
}) {
  const WORKBENCH_SLOGAN = translate('brand.slogan')
  const [rightTab, setRightTab] = useState('board')
  const isPhone = useMediaQuery(PHONE_QUERY)
  const hasHover = useMediaQuery('(hover: hover) and (pointer: fine)')
  const [desktopMode, setLayoutModeState] = useState(() => readWorkbenchLayout())
  const layoutMode = isPhone ? 'split' : desktopMode
  const setLayoutMode = useCallback(next => {
    setLayoutModeState(prev => {
      const resolved = typeof next === 'function' ? next(prev) : next
      return writeWorkbenchLayout(resolved)
    })
  }, [])
  const handleToggleRightPanel = useCallback(() => {
    setLayoutMode(prev => toggleRightPanel(prev))
  }, [setLayoutMode])
  const rightHidden = isRightPanelHidden(layoutMode)
  const handleToggleBoardExpand = useCallback(() => {
    setLayoutMode(prev => toggleChatPanel(prev))
  }, [setLayoutMode])
  useEffect(() => {
    if (!boardRevealRequest) return
    if (!isPhone) setLayoutMode(prev => (prev === 'chat' ? 'split' : prev))
    setRightTab('board')
    onConsumeBoardReveal?.()
  }, [boardRevealRequest, isPhone, setLayoutMode, onConsumeBoardReveal])
  // #80 Card topic badge → open that topic's chat; a board-only layout brings the chat back first.
  const handleCardTopic = useCallback(topicId => {
    if (!topicId) return
    onSelectTopic?.(topicId)
    if (!isPhone) setLayoutMode(prev => (prev === 'board' ? 'split' : prev))
  }, [onSelectTopic, setLayoutMode, isPhone])
  const workbenchRef = useRef(null)
  const chatPaneRef = useRef(null)
  const [boardPaneEl, setBoardPaneEl] = useState(null)
  const [chatWidth, setChatWidth] = useState(() => readSplitChatWidth())
  const [splitDragging, setSplitDragging] = useState(false)
  const [splitSize, setSplitSize] = useState({ total: 0, chat: 0 })
  const dragCleanupRef = useRef(null)
  const [boardWidth, setBoardWidth] = useState(0)
  const headNarrowRef = useRef(false)
  const headCompactRef = useRef(false)
  const [boardFilters, setBoardFilters] = useState(() => ({ ...DEFAULT_BOARD_FILTERS }))
  // #349 Reserve places in the history window for the open topic's chat echoes only. The session cursor below
  // consumes the untouched snapshot: a local press is not a new report of which run is active.
  const { sends, sendsRef, updateSends } = useLocalSends({
    topics: state?.topics, snapshotAt: state?.[snapshotSubmittedAt], topicId: topicSnapshot?.id, refresh: onRefreshState,
  })
  const topicSends = useMemo(() => sends.filter(s => s.topicId === topicSnapshot?.id), [sends, topicSnapshot?.id])
  const queueEchoes = topicSends.filter(s => s.queued).map(s => s.row)
  const chatEchoes = useMemo(() => topicSends.filter(s => !s.queued && !s.offline), [topicSends])
  const outbox = topicSends.filter(s => !s.queued && s.offline)
  const sending = topicSends.some(s => !s.acceptedAt)
  const activeTopic = useMemo(() => chatEchoes.length
    ? { ...topicSnapshot, arriving: chatEchoes.length } : topicSnapshot, [topicSnapshot, chatEchoes.length])
  // #69: the brief card is folded to one summary line by default; a pending decision always opens it.
  const [showBrief, setShowBrief] = useState(() => briefStartsExpanded({
    waitingOnYou: activeTopic?.brief?.waitingOnYou,
    stored: readBriefExpanded(),
  }))
  const [expandedBriefFields, setExpandedBriefFields] = useState(() => new Set())
  const currentDraftRef = useRef(null)
  if (!currentDraftRef.current) currentDraftRef.current = readComposerDraftSnapshot(activeTopic?.id)
  const [input, setInput] = useState(() => currentDraftRef.current.draft.text)
  const [referencedCards, setReferencedCards] = useState(() => currentDraftRef.current.draft.cards)
  const [sendPress, setSendPress] = useState('idle') // 'idle' | 'pressing' | 'rebounding'
  const sendPressRef = useRef('idle')
  const sendPressTimerRef = useRef(0)
  const setSendPressMode = useCallback(mode => {
    sendPressRef.current = mode
    setSendPress(mode)
  }, [])
  const clearSendPressTimer = useCallback(() => {
    if (sendPressTimerRef.current) {
      clearTimeout(sendPressTimerRef.current)
      sendPressTimerRef.current = 0
    }
  }, [])
  const triggerSendRebound = useCallback(() => {
    clearSendPressTimer()
    setSendPressMode('rebounding')
    sendPressTimerRef.current = setTimeout(() => {
      sendPressTimerRef.current = 0
      setSendPressMode('idle')
    }, 260)
  }, [clearSendPressTimer, setSendPressMode])
  const pulseSendButton = useCallback(() => {
    clearSendPressTimer()
    setSendPressMode('pressing')
    sendPressTimerRef.current = setTimeout(() => {
      triggerSendRebound()
    }, 85)
  }, [clearSendPressTimer, setSendPressMode, triggerSendRebound])
  useEffect(() => clearSendPressTimer, [clearSendPressTimer])
  const [stopping, setStopping] = useState(false)
  const [queueActionBusy, setQueueActionBusy] = useState(false)
  const pendingWithdrawals = useRef(Promise.resolve())
  // A withdrawal may precede the send response. The first source to reveal the real queue id wins, including
  // the topic snapshot when the HTTP response is delayed or lost.
  const queueAnswers = useRef(new Map())
  useLayoutEffect(() => {
    for (const [id, pending] of queueAnswers.current) {
      // Keep the answer available for clicks on the pending row until React commits its replacement.
      if (sends.some(s => s.id === id && !s.acceptedAt)) continue
      const topic = state?.topics?.find(t => t.id === pending.topicId)
      const matches = row => row.meta?.clientSendId === id
      const queued = topic?.queue?.find(matches)
      if (queued) pending.resolve(queued.id)
      else if (topic?.messages?.some(matches)) pending.resolve('')
      else pending.resolve(null)
      queueAnswers.current.delete(id)
    }
  }, [state?.topics, sends])
  const withdrawing = useRef(new Set())
  const [expandedWakes, setExpandedWakes] = useState('')
  const hasQueue = activeTopic?.queue?.length > 0 || queueEchoes.length > 0
  const [queueCollapsed, setQueueCollapsed] = useState(isPhone)
  const [archive, setArchive] = useState(null) // the last list that was read: { projectId, todos }
  const [archiveFailure, setArchiveFailure] = useState(null) // { projectId, message }
  const [archiveLoading, setArchiveLoading] = useState(false)
  const archiveSeqRef = useRef(0)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [copiedMsgId, markCopied] = useCopied()
  const [pendingAttachments, setPendingAttachments] = useState(() => currentDraftRef.current.draft.attachments)
  const [dragActive, setDragActive] = useState(false)
  const [cardDragOver, setCardDragOver] = useState(false)
  const draftTopicIdRef = useRef(activeTopic?.id || '')
  const [previewAttachment, setPreviewAttachment] = useState(null)
  const [expandedFailureGroups, setExpandedFailureGroups] = useState(() => new Set())
  // #56 context ring panel + manual compaction + long-text editor.
  const [ctxPanel, setCtxPanel] = useState(null) // null | { left, bottom, width }
  const lastCtxPanelRef = useRef(null)
  if (ctxPanel) lastCtxPanelRef.current = ctxPanel
  const ctxPanelPresence = usePresence(Boolean(ctxPanel && activeTopic), 130, 'ic-pop-exit')
  const shownCtxPanel = ctxPanel || lastCtxPanelRef.current
  const [compactInfo, setCompactInfo] = useState(null) // dry-run capability of compact-topic-session
  const [compactState, setCompactState] = useState({ busy: false, startedAt: 0, result: null, error: null })
  const [compactTick, setCompactTick] = useState(0)
  const [composerExpanded, setComposerExpanded] = useState(false)
  // Dragged composer height (desktop only; the expanded editor still wins while it is open). The message list keeps
  // its floor at render time too: the stored height is re-clamped against the measured chat budget on every render.
  const [composerHeightPref, setComposerHeightPref] = useState(() => readComposerHeight())
  const [composerAvailableHeight, setComposerAvailableHeight] = useState(null)
  const [composerDragging, setComposerDragging] = useState(false)
  const composerHeight = !isPhone && !composerExpanded
    ? resolveComposerHeight(composerHeightPref, window.innerHeight, { availableHeight: composerAvailableHeight })
    : null
  const messagesWrapRef = useRef(null)
  const composerFormRef = useRef(null)
  const composerBoxRef = useRef(null)
  const composerDragInlineRef = useRef(null)
  const [phoneOptions, setPhoneOptions] = useState(false)
  const phonePressRef = useRef(false)
  const optionsOpen = isPhone && (phoneOptions || composerExpanded)
  const [hintsDismissedInput, setHintsDismissedInput] = useState('')
  const ctxButtonRef = useRef(null)
  const ctxPanelRef = useRef(null)
  // #68 composer model picker
  const [modelPicker, setModelPicker] = useState(false)
  const modelPickerPresence = usePresence(Boolean(modelPicker && activeTopic), 150, 'ic-modal-exit')
  const [effortMenu, setEffortMenu] = useState(false)
  const [modelCatalog, setModelCatalog] = useState(null)
  const catalogRetryAfter = useRef(0)
  const [catalogRefreshing, setCatalogRefreshing] = useState(false)
  const [modelSwitchBusy, setModelSwitchBusy] = useState('')
  const [composerFocused, setComposerFocused] = useState(false)
  const previewDraft = isPhone && !optionsOpen && !composerFocused
  const modelButtonRef = useRef(null)
  const modelPickerRef = useRef(null)
  const effortButtonRef = useRef(null)
  const effortMenuRef = useRef(null)
  const dragDepthRef = useRef(0)
  const cardDragDepthRef = useRef(0)
  const fileInputRef = useRef(null)
  const textareaRef = useRef(null)
  const composingRef = useRef(false)
  const titleComposingRef = useRef(false)
  const pendingRef = useRef([])
  const historyRef = useRef(null)
  const messagesRef = useRef(null)

  useEffect(() => {
    pendingRef.current = pendingAttachments
  }, [pendingAttachments])

  useEffect(() => () => {
    for (const item of pendingRef.current) {
      item.abort?.()
      if (item.previewUrl) {
        try { URL.revokeObjectURL(item.previewUrl) } catch {}
      }
    }
  }, [])

  // #481 The board alone takes the chat off the screen. These two stay here only: a name that could not be saved, and
  // what the stored draft leaves out (files on their way, the end of a very long text).
  useHoldPage(`topic-title:${activeTopic?.id}`, editingTitle && Boolean(titleDraft.trim()) && titleDraft !== activeTopic?.title)
  useHoldPage(`composer:${activeTopic?.id}`, input.length > MAX_DRAFT_TEXT_CHARS || pendingAttachments.some(it => it.status !== 'ready'))

  // Persist only the draft rendered for this topic. On switches this runs before changing the owner ref.
  useLayoutEffect(() => {
    const tid = activeTopic?.id || ''
    if (!tid || draftTopicIdRef.current !== tid) return
    const { draft: previous, stored } = currentDraftRef.current
    // Restoring on mount or topic switch must not give a shared draft a new timestamp.
    if (previous.text === input && previous.cards === referencedCards && previous.attachments === pendingAttachments) return
    const draft = { text: input, cards: referencedCards, attachments: pendingAttachments }
    if (input || referencedCards.length || pendingAttachments.some(file => file.status === 'ready' && file.attachment?.id)) {
      currentDraftRef.current = { draft, stored: writeComposerDraft(tid, draft) }
    } else {
      // Sending frees this input immediately. Another tab may already own the shared draft.
      if (stored) clearComposerDraft(tid, undefined, stored)
      currentDraftRef.current = { draft, stored: null }
    }
  }, [activeTopic?.id, input, referencedCards, pendingAttachments])

  useLayoutEffect(() => {
    const nextTopicId = activeTopic?.id || ''
    if (draftTopicIdRef.current === nextTopicId) return
    for (const item of pendingRef.current) {
      if (item.status === 'uploading') item.abort?.()
      if (item.previewUrl) {
        try { URL.revokeObjectURL(item.previewUrl) } catch {}
      }
    }
    const restored = readComposerDraftSnapshot(nextTopicId)
    draftTopicIdRef.current = nextTopicId
    currentDraftRef.current = restored
    setInput(restored.draft.text)
    setReferencedCards(restored.draft.cards)
    setPendingAttachments(restored.draft.attachments)
    setExpandedWakes('')
    setEditingTitle(false)
  }, [activeTopic?.id])

  // Accept one-tap "发到总管" card references triggered from TodoDetailDrawer (mobile & desktop friendly).
  useEffect(() => {
    if (!incomingCardRef?.card) return
    setReferencedCards(prev => mergeReferencedCard(prev, incomingCardRef.card))
    if (!isPhone) setLayoutMode(prev => (prev === 'board' ? 'split' : prev))
    onConsumeIncomingCard?.()
    requestAnimationFrame(() => textareaRef.current?.focus())
  }, [incomingCardRef, onConsumeIncomingCard, setLayoutMode, isPhone])

  const agents = state?.agents || []
  const [switchingExecutor, setSwitchingExecutor] = useState(false)
  const chiefAgent = agents.find(a => a.id === activeTopic?.chiefAgentId) || agents.find(a => a.role === 'chief')
  // Older and fresh databases both seed the built-in chief with the short name.
  const chiefName = !chiefAgent?.name || (chiefAgent.isBuiltin && chiefAgent.name === tZh('agents.leadShort'))
    ? translate('workbench.chiefName') : chiefAgent.name
  const executorId = activeTopic?.executorAgentId || ''
  const selectedExecutor = agents.find(a => a.id === executorId)
  const executorName = executorId ? selectedExecutor?.name || executorId : chiefName
  // The chief is only offered as the leading value="" option (orchestration mode); it is never listed again as an
  // independent executor (the backend rejects that too).
  const globalChiefId = state?.settings?.chiefAgentId || ''
  const isChiefExecutorOption = agent => agent?.role === 'chief'
    || Boolean(chiefAgent && agent?.id === chiefAgent.id)
    || Boolean(globalChiefId && agent?.id === globalChiefId)
  const changeExecutor = async agentId => {
    if (switchingExecutor || sending || agentId === executorId) return
    setSwitchingExecutor(true)
    setModelPicker(false)
    setEffortMenu(false)
    setCtxPanel(null)
    try {
      const res = await rpc('set-topic-executor', { topicId: activeTopic.id, agentId })
      onStateUpdated?.(res.state)
      notify?.(translate('workbench.executorNotice'), 'info')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setSwitchingExecutor(false)
    }
  }
  // During a turn the active run wins over the selector, which may already target the next turn.
  const streamTopic = useMemo(() => {
    if (topicSnapshot?.executorRun) {
      const { sessionId, runId } = topicSnapshot.executorRun
      return { ...topicSnapshot, sessionId, activeRunId: runId }
    }
    if (!topicSnapshot?.running && executorId) {
      return { ...topicSnapshot, sessionId: topicSnapshot.executorSessions?.[executorId] || '' }
    }
    return topicSnapshot
  }, [topicSnapshot, executorId])
  const allTodos = state?.todos || []
  const todosById = useMemo(() => new Map(allTodos.map(t => [t.id, t])), [allTodos])
  const replyCards = useMemo(() => topicCardIndex(allTodos, activeTopic), [allTodos, activeTopic?.id, activeTopic?.projectId])
  const renderReplyText = useCallback(text => {
    if (!onSelectTodo) return text
    const hits = cardMentions(text, replyCards)
    if (!hits.length) return text
    const parts = []
    let cursor = 0
    for (const { start, end, card } of hits) {
      const label = translate('workbench.openReplyTask', { number: card.number, title: card.title })
      parts.push(text.slice(cursor, start),
        <button key={start} type="button" className="ic-reply-card-link" title={label} aria-label={label}
          onClick={() => onSelectTodo(card.id)}>
          <SquareKanban size={13} aria-hidden="true" />
          {text.slice(start, end)}
        </button>)
      cursor = end
    }
    return [...parts, text.slice(cursor)]
  }, [onSelectTodo, replyCards])
  const boardScope = boardProjectId ? 'project' : 'all'
  const projectTodos = useMemo(() => filterBoardTodos(allTodos, boardProjectId), [allTodos, boardProjectId])
  const visibleTodos = useMemo(() => applyBoardFilters(projectTodos, boardFilters, agents), [projectTodos, boardFilters, agents])
  const boardFiltered = activeFilterChips(boardFilters, { todos: projectTodos, agents }).length > 0
  // #59: done/closed cards arrive a page at a time, so progress and 「加载更多」 read the kernel's counts.
  const progress = serverProgress(state, boardProjectId, projectTodos)
  const ringCounts = useMemo(
    () => boardLaneCounts({ todos: visibleTodos, progress, filtered: boardFiltered }),
    [visibleTodos, progress, boardFiltered],
  )
  // #349 The board is memoized: everything handed to it keeps its identity while what the board shows is unchanged.
  const { hasMore: doneHasMore, remaining: doneRemaining } = doneLaneMore(state, boardProjectId, projectTodos)
  const doneMore = useMemo(() => ({ hasMore: doneHasMore, remaining: doneRemaining }), [doneHasMore, doneRemaining])
  const clearBoardFilters = useCallback(() => setBoardFilters({ ...DEFAULT_BOARD_FILTERS }), [])
  // #80 Cards name the topic they came from; resolved against every live topic in get-state.
  const boardTopicsRef = useRef(null)
  const topicsById = useMemo(() => boardTopics(state?.topics, boardTopicsRef.current), [state?.topics])
  boardTopicsRef.current = topicsById

  const stickRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const bottomTargetRef = useRef(0)
  const [atBottom, setAtBottom] = useState(true)
  const liveBlockRef = useRef(null)
  const anchor = useRef(null)
  const [readingReplyId, setReadingReplyId] = useState('')
  const [handoffs, setHandoffs] = useState(() => new Map())
  const [sentExecutor, setSentExecutor] = useState(null)
  const lastRun = useRef(null)
  const holdReply = useCallback((previous, at) => {
    const box = messagesRef.current
    const block = liveBlockRef.current
    if (!box?.clientHeight || !previous.runId || block?.dataset.chatId !== previous.runId) return
    const moving = hasPendingScroll(box, lastScrollTopRef.current)
    if (stickRef.current && moving && !followAfterResize(lastScrollTopRef.current, bottomTargetRef.current, box)) {
      stickRef.current = false
      setAtBottom(false)
    }
    // The terminal frame retires the live cursor before get-state returns. A
    // follower needs the text too, just not the reader's reserved scroll range.
    const meta = lastRun.current
    const showLabel = Boolean(block.querySelector('.ic-reply-name'))
    if (stickRef.current) {
      if (previous.text || previous.tools.length || previous.reasoning) {
        setHandoffs(prev => new Map(prev).set(previous.runId, { activity: previous, at, meta, showLabel }))
      }
      return
    }
    // Both A → placeholder and A → B pass here before setLive. Capture the
    // outgoing message, retaining its pre-layout offset if the queue already shifted.
    const measured = visibleMessageAnchor(box)
    const reading = moving ? measured : anchor.current ?? measured
    if (reading?.msgId === previous.runId) {
      anchor.current = { ...reading, holding: true }
      // A pending upward scroll has now been sampled against A. Its delayed
      // event must not sample the same movement again against the taller A+B.
      if (moving && box.scrollTop < lastScrollTopRef.current) lastScrollTopRef.current = box.scrollTop
      setReadingReplyId(previous.runId)
    }
    const height = block.getBoundingClientRect().height
    if (height) setHandoffs(prev => new Map(prev).set(previous.runId, { activity: previous, height, at, meta, showLabel }))
  }, [])
  const { live, liveRunning, liveSynced, runTimings, toolDetails, refreshState, cursor, connectSent } =
    useTopicStream(streamTopic, state?.[snapshotSubmittedAt], onStateUpdated, holdReply)
  // The direct send result can connect the stream before the next topic snapshot arrives.
  const liveExecutor = activeTopic?.executorRun || (live.runId && sentExecutor?.runId === live.runId ? sentExecutor : null)
  useLayoutEffect(() => { lastRun.current = liveExecutor }, [liveExecutor])

  useEffect(() => {
    const onKeyDown = e => {
      if (matchesRightPanelToggleKey(e) && !window.matchMedia?.(PHONE_QUERY).matches) {
        e.preventDefault()
        handleToggleRightPanel()
      } else if (matchesBoardExpandKey(e) && !window.matchMedia?.(PHONE_QUERY).matches) {
        e.preventDefault()
        handleToggleBoardExpand()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleToggleRightPanel, handleToggleBoardExpand])

  // Board pane width drives lane auto-fold and the compact board head (measured, so dragging the divider counts).
  useEffect(() => {
    const el = boardPaneEl
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(entries => {
      const w = Math.round(entries[0]?.contentRect?.width || 0)
      setBoardWidth(prev => (prev === w ? prev : w))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [boardPaneEl])

  // What the divider reports is what the page shows. A window that shrinks narrows the chat and leaves the stored width alone.
  useLayoutEffect(() => {
    const workbench = workbenchRef.current
    const chat = chatPaneRef.current
    if (isPhone || layoutMode !== 'split' || !workbench || !chat || typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(() => {
      const next = { total: workbench.clientWidth, chat: Math.round(chat.getBoundingClientRect().width) }
      setSplitSize(prev => (prev.total === next.total && prev.chat === next.chat ? prev : next))
    })
    ro.observe(workbench)
    ro.observe(chat)
    return () => ro.disconnect()
  }, [isPhone, layoutMode])

  useEffect(() => () => dragCleanupRef.current?.(), [])

  // Height the message list and the textarea share. It does not depend on the textarea height, so there is no
  // feedback loop; re-measured whenever the pane, the list or any block around them (header, brief, decision card,
  // queue, trays) changes size, which covers window resize, layout switches and blocks appearing or leaving.
  const measureComposerBudget = useCallback(() => measureComposerAvailableHeight({
    pane: chatPaneRef.current,
    messagesWrap: messagesWrapRef.current,
    messages: messagesRef.current,
    composer: composerFormRef.current,
    textarea: textareaRef.current,
  }), [])
  useLayoutEffect(() => {
    const pane = chatPaneRef.current
    // The compact phone row has a CSS cap. With tools open the extra rows can wrap, so measure them too.
    if ((isPhone && !optionsOpen) || !pane || typeof ResizeObserver === 'undefined') {
      setComposerAvailableHeight(null)
      return undefined
    }
    const sync = () => {
      const available = measureComposerBudget()
      const next = isPhone && available
        ? Math.max(44, available - Math.ceil(parseFloat(getComputedStyle(messagesWrapRef.current).minHeight)))
        : available
      setComposerAvailableHeight(prev => (prev === next ? prev : next))
    }
    const ro = new ResizeObserver(sync)
    const observeAll = () => {
      ro.disconnect()
      ro.observe(pane)
      for (const child of pane.children) ro.observe(child)
      if (messagesRef.current) ro.observe(messagesRef.current)
      sync()
    }
    observeAll()
    const mo = new MutationObserver(observeAll)
    mo.observe(pane, { childList: true })
    return () => {
      ro.disconnect()
      mo.disconnect()
    }
  }, [isPhone, optionsOpen, layoutMode, activeTopic?.id, measureComposerBudget])

  const commitChatWidth = useCallback(next => {
    setChatWidth(writeSplitChatWidth(next))
  }, [])

  const startSplitResize = e => {
    if (e.button !== undefined && e.button !== 0) return
    e.preventDefault()
    dragCleanupRef.current?.()
    const wb = workbenchRef.current
    const startX = e.clientX
    const startW = chatPaneRef.current?.getBoundingClientRect().width || chatWidth || 400
    let next = startW
    let moved = false
    let raf = 0
    const apply = () => {
      raf = 0
      wb?.style.setProperty('--ic-chat-w', `${next}px`)
    }
    const onMove = ev => {
      if (!moved && Math.abs(ev.clientX - startX) < PANE_DRAG_THRESHOLD) return
      moved = true
      next = clampSplitChatWidth(startW + (ev.clientX - startX), wb?.clientWidth || 0)
      if (!raf) raf = requestAnimationFrame(apply)
    }
    const detach = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      dragCleanupRef.current = null
    }
    function onUp() {
      detach()
      // A press without a drag keeps the stored width, which can be larger than what this window has room for.
      if (moved) {
        apply()
        commitChatWidth(next)
      }
      setSplitDragging(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = detach
    setSplitDragging(true)
  }

  const handleSplitKeyDown = e => {
    const total = workbenchRef.current?.clientWidth || 0
    // From the chosen width, as far as it fits. The one on screen may be a step behind while a key is held: with reduced
    // motion every style change is a 0.01ms transition, so it only shows in the next frame (#576).
    const current = chatWidth ? clampSplitChatWidth(chatWidth, total) : chatPaneRef.current?.getBoundingClientRect().width || 400
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      const delta = (e.key === 'ArrowLeft' ? -1 : 1) * SPLIT_KEY_STEP * (e.shiftKey ? 4 : 1)
      commitChatWidth(clampSplitChatWidth(current + delta, total))
    } else if (e.key === 'Home' || e.key === 'Escape') {
      e.preventDefault()
      commitChatWidth(null)
    }
  }

  useEffect(() => {
    setExpandedFailureGroups(new Set())
  }, [activeTopic?.id])

  // #69: on topic switch (or when a decision arrives) re-derive the fold: stored choice, waitingOnYou wins.
  const briefWaiting = Boolean(String(activeTopic?.brief?.waitingOnYou || '').trim())
  useEffect(() => {
    setShowBrief(briefStartsExpanded({ waitingOnYou: briefWaiting ? 'y' : '', stored: readBriefExpanded() }))
    setExpandedBriefFields(new Set())
  }, [activeTopic?.id, briefWaiting])

  const toggleBrief = useCallback(() => {
    setShowBrief(v => writeBriefExpanded(!v))
  }, [])

  const toggleBriefField = useCallback(key => {
    setExpandedBriefFields(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  useLayoutEffect(() => {
    setQueueCollapsed(isPhone)
  }, [activeTopic?.id, isPhone, isPhone && hasQueue])

  useLayoutEffect(() => {
    setPhoneOptions(false)
    if (isPhone) setComposerExpanded(false)
  }, [activeTopic?.id, isPhone, phonePanel])

  const closePhoneOptions = useCallback(() => {
    setPhoneOptions(false)
    setComposerExpanded(false)
    setModelPicker(false)
    setEffortMenu(false)
    setCtxPanel(null)
  }, [])

  // The model dialog has its own layer above this sheet.
  useBackLayer(isPhone && phonePanel === 'chat' && (optionsOpen || effortMenu || ctxPanel), LAYER.sheet, closePhoneOptions)

  // Until click, preserve both the options and the compact layout used during
  // typing. Either the options closing or a blur can move the chat header by a
  // full quota strip between pointerdown and mouseup.
  useEffect(() => {
    if (!isPhone || phonePanel !== 'chat') return
    let resetTimer
    let held
    const resetPointer = () => {
      clearTimeout(resetTimer)
      phonePressRef.current = false
      held?.removeAttribute('data-hold-typing')
      held = null
    }
    const startPress = e => {
      if (e.button !== 0 || e.isPrimary === false) return
      if (e.type === 'pointerdown') resetPointer()
      else clearTimeout(resetTimer)
      phonePressRef.current = true
      held ||= document.activeElement?.closest('.ic-composer-textarea, .ic-composer-actions')
      held?.setAttribute('data-hold-typing', '')
    }
    const releasePointer = e => {
      // A compatibility mousedown can arrive well after touchend on iOS.
      // Release after click, with a fallback for gestures without a click.
      clearTimeout(resetTimer)
      resetTimer = setTimeout(resetPointer, e.type === 'pointerup' && e.pointerType === 'touch' ? 450 : 0)
    }
    const dismissOutside = e => {
      if (e.type === 'click') releasePointer(e)
      else if (phonePressRef.current) return
      if (!optionsOpen || !(e.target instanceof Element)) return
      const inside = Boolean(e.target.closest('.ic-composer, .ic-quota-strip')) ||
        [modelPickerRef, effortMenuRef, ctxPanelRef].some(ref => ref.current?.contains(e.target))
      if (!inside) closePhoneOptions()
    }
    document.addEventListener('pointerdown', startPress, true)
    document.addEventListener('mousedown', startPress, true)
    document.addEventListener('pointerup', releasePointer, true)
    document.addEventListener('mouseup', releasePointer, true)
    document.addEventListener('pointercancel', resetPointer, true)
    document.addEventListener('click', dismissOutside, true)
    document.addEventListener('focusin', dismissOutside)
    window.addEventListener('blur', resetPointer)
    return () => {
      resetPointer()
      document.removeEventListener('pointerdown', startPress, true)
      document.removeEventListener('mousedown', startPress, true)
      document.removeEventListener('pointerup', releasePointer, true)
      document.removeEventListener('mouseup', releasePointer, true)
      document.removeEventListener('pointercancel', resetPointer, true)
      document.removeEventListener('click', dismissOutside, true)
      document.removeEventListener('focusin', dismissOutside)
      window.removeEventListener('blur', resetPointer)
    }
  }, [isPhone, phonePanel, optionsOpen, closePhoneOptions])

  useLayoutEffect(() => {
    const ta = textareaRef.current
    if (ta) fitComposerDraft(ta, previewDraft, Boolean(composerExpanded || composerHeight))
  }, [input, composerExpanded, composerHeight, activeTopic?.id, layoutMode, phonePanel, previewDraft, optionsOpen])

  // iOS can pan and shrink the visual viewport without resizing the layout viewport. Without a keyboard the shell keeps
  // its 100dvh from the stylesheet (#475).
  useLayoutEffect(() => {
    if (!isPhone || phonePanel !== 'chat') return
    const shell = workbenchRef.current?.closest('.ic-shell')
    if (!window.visualViewport || !shell) return
    return watchKeyboard(left => {
      for (const side of ['height', 'top']) {
        if (left) shell.style.setProperty(`--chat-viewport-${side}`, `${left[side]}px`)
        else shell.style.removeProperty(`--chat-viewport-${side}`)
      }
      shell.toggleAttribute('data-keyboard', Boolean(left))
    })
  }, [isPhone, phonePanel])

  const toggleFailureGroup = useCallback(groupId => {
    setExpandedFailureGroups(prev => {
      const next = new Set(prev)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }, [])

  const handleTriggerMention = useCallback(() => {
    if (!activeTopic) return
    setInput(prev => {
      if (/(?:^|\s)@[^\s@]*$/.test(prev)) return prev
      return prev && !/\s$/.test(prev) ? `${prev} @` : `${prev}@`
    })
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 0)
    raf(() => {
      const ta = textareaRef.current
      if (!ta) return
      ta.focus()
      const end = ta.value.length
      try { ta.setSelectionRange(end, end) } catch {}
    })
  }, [activeTopic])

  // #70 auto-scroll. `stickRef` = "the reader is at the bottom, follow new content". While a run streams we
  // follow instantly (scrollTop = scrollHeight); a smooth scroll per delta would be restarted by the next one and
  // never arrive. Once the run has ended, new content follows smoothly. Scrolled up → no follow, show the
  // "回到底部" button with the count of items that arrived meanwhile.
  const [unread, setUnread] = useState(0)
  const followCountsRef = useRef({ topicId: '', messages: 0, tools: 0 })
  // #297: the snapshot window plus the earlier pages the reader asked for. `messageCount` stays the kernel's
  // total, so paging back is never counted as new content.
  const prependRef = useRef(null)
  const notePrepend = useCallback(() => {
    const el = messagesRef.current
    prependRef.current = el?.clientHeight ? { height: el.scrollHeight, top: el.scrollTop, reading: readingAnchors(el) } : null
  }, [])
  const history = useTopicHistory(activeTopic, { onBeforePrepend: notePrepend })
  const topicMessages = history.messages
  // An echo counts like the message it stands for, so the kernel's row taking over is not new content.
  const messageCount = Number(activeTopic?.messagesOmitted || 0) + (activeTopic?.messages?.length || 0) + chatEchoes.length + outbox.length
  const showLiveBlock = Boolean(activeTopic && (liveRunning || live.tools.length > 0 || live.text || live.reasoning))
  const hasHistory = Boolean(topicMessages.length || chatEchoes.length || outbox.length || showLiveBlock || handoffs.size)

  // #475 Under a finger, and while the list glides on from it, new content does not move the list. What has grown is
  // caught up on when it stands still. Asking for the end (`resumeFollowing`) takes over at once.
  const touchRef = useRef(null)
  const arrivingRef = useRef(false)
  const scrollToBottom = useCallback(behavior => {
    const el = messagesRef.current
    if (!el || touchRef.current?.busy()) return
    bottomTargetRef.current = el.scrollHeight - el.clientHeight
    if (behavior === 'smooth' && typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    else el.scrollTop = el.scrollHeight
    lastScrollTopRef.current = el.scrollTop
  }, [])

  const follow = useCallback(() => {
    anchor.current = null
    setReadingReplyId('')
    releaseReplyRange(historyRef.current)
    stickRef.current = true
    arrivingRef.current = false
    setAtBottom(true)
    setUnread(0)
  }, [])

  const resumeFollowing = useCallback(behavior => {
    follow()
    touchRef.current?.release()
    scrollToBottom(behavior)
  }, [follow, scrollToBottom])

  const handleMessagesScroll = useCallback(event => {
    const el = messagesRef.current
    if (!event.isTrusted || !el?.clientHeight || el.scrollTop === lastScrollTopRef.current) return
    if (stickRef.current) {
      // Ignore the scrollTop reduction the browser imposes when the box shrinks.
      const still = el.scrollTop >= lastScrollTopRef.current || followAfterResize(lastScrollTopRef.current, bottomTargetRef.current, el)
      lastScrollTopRef.current = el.scrollTop
      if (still) return
      stickRef.current = false
      setAtBottom(false)
    } else if (el.scrollTop < lastScrollTopRef.current) {
      arrivingRef.current = false
    } else if (isNearBottom(el)) {
      if (!touchRef.current?.busy()) return resumeFollowing('auto')
      // #475 The rest of the way belongs to the glide: it slows down to the end, or stops a little short of it. The
      // list follows again from there, at rest: redrawing the page for it now would cost the glide a frame.
      arrivingRef.current = true
      bottomTargetRef.current = el.scrollHeight - el.clientHeight
    }
    anchor.current = visibleMessageAnchor(el)
    if (anchor.current && handoffs.has(anchor.current.msgId)) anchor.current.holding = true
    else releaseReplyRange(historyRef.current)
    lastScrollTopRef.current = el.scrollTop
  }, [handoffs, resumeFollowing])

  useLayoutEffect(() => {
    prependRef.current = null
    setHandoffs(prev => prev.size ? new Map() : prev)
    resumeFollowing('auto')
  }, [activeTopic?.id, layoutMode, phonePanel, resumeFollowing])

  // A queued turn may start while its predecessor is still being persisted.
  const snapshotAt = state?.[snapshotSubmittedAt]
  const settled = activeTopic?.running === false && !activeTopic.pendingSettle && !activeTopic.diagnosing
    && activeTopic.messagesWindow === 'full'
  const holdingReplies = useMemo(() => {
    if (!handoffs.size) return handoffs
    const pending = new Map(handoffs)
    for (const msg of topicMessages) {
      if (msg.role === 'assistant') pending.delete(msg.runId)
    }
    for (const [id, entry] of pending) {
      if (id === live.runId || (settled && snapshotAt >= entry.at)) pending.delete(id)
    }
    return pending
  }, [handoffs, topicMessages, live.runId, settled, snapshotAt])

  // #349 An echo sits where the kernel's message will: at the end of the list, so that message takes over its DOM
  // node. Replies that were already drawn below the list when it was sent (held or live) stay above it; the reply to
  // the echo itself never does, so nothing moves when that reply ends.
  const tailRuns = useMemo(() => [
    ...holdingReplies.keys(), ...(showLiveBlock && live.runId ? [live.runId] : []),
  ], [holdingReplies, showLiveBlock, live.runId])
  const echoesUnder = useMemo(() => {
    const rows = Array.from({ length: tailRuns.length + 1 }, () => [])
    for (const send of chatEchoes) rows[repliesAbove(send, tailRuns)].push(send.row)
    return rows
  }, [chatEchoes, tailRuns])
  const shownMessages = useMemo(() => {
    const inline = echoesUnder[0]
    return inline.length ? [...topicMessages, ...inline] : topicMessages
  }, [topicMessages, echoesUnder])
  const lastShownId = outbox.at(-1)?.id || (shownMessages.length ? rowIdOf(shownMessages.at(-1)) : '')

  const restoreReading = useCallback(() => {
    const el = messagesRef.current
    if (stickRef.current || !el?.clientHeight) return
    // A render or ResizeObserver can beat onScroll. Don't undo a pending
    // reader movement or mark that scrollTop as our own layout correction.
    if (hasPendingScroll(el, lastScrollTopRef.current)) return
    restoreMessageAnchor(el, anchor.current, historyRef.current)
    lastScrollTopRef.current = el.scrollTop
  }, [])

  // #297: a page of earlier messages was put above the reader. Hold a message they had on screen where it was,
  // and keep holding that same message afterwards: the page is still settling (a long reply folds right after it
  // mounts), and what just landed above must never become the thing we keep still. Scrolling the reader did
  // while the page was on its way stays theirs. If regrouping took away every message that was on screen, move
  // by what the list grew instead. A reader following the bottom is left to the follow logic.
  useLayoutEffect(() => {
    const before = prependRef.current
    prependRef.current = null
    const el = messagesRef.current
    if (!before || stickRef.current || !el?.clientHeight) return
    const kept = anchor.current?.holding ? null : survivingAnchor(el, before.reading)
    if (!kept) {
      const grown = el.scrollHeight - before.height
      if (!grown) return
      el.scrollTop += grown
      lastScrollTopRef.current += grown
      if (!anchor.current?.holding && !hasPendingScroll(el, lastScrollTopRef.current)) anchor.current = visibleMessageAnchor(el)
      return
    }
    const reading = { ...kept, top: kept.top - (el.scrollTop - before.top) }
    const hold = () => {
      if (messagesRef.current !== el || anchor.current !== reading) return
      const from = el.scrollTop
      restoreMessageAnchor(el, reading)
      // Shift, don't overwrite: a scroll of the reader's that has not been delivered yet must still look pending.
      lastScrollTopRef.current += el.scrollTop - from
    }
    anchor.current = reading
    hold()
    // Again once this commit's own re-layout is done, before the next scroll event can re-sample the anchor.
    queueMicrotask(hold)
  }, [history.pages])

  useLayoutEffect(() => {
    // Restore after mounting the successor and again when the saved reply
    // replaces the placeholder, before either change reaches the screen.
    restoreReading()
    if (holdingReplies.size !== handoffs.size) setHandoffs(holdingReplies)
  }, [live.runId, Boolean(live.text), topicMessages, handoffs, holdingReplies, restoreReading])

  // New content: follow when stuck, otherwise count it for the button.
  useLayoutEffect(() => {
    const counts = followCountsRef.current
    const topicId = activeTopic?.id || ''
    const toolCount = live.tools.length
    const added = counts.topicId === topicId
      ? Math.max(0, messageCount - counts.messages) + Math.max(0, toolCount - counts.tools)
      : 0
    followCountsRef.current = { topicId, messages: messageCount, tools: toolCount }
    if (stickRef.current) {
      // #349 A message of one's own lands at the end at once. Its turn is about to stream, and the browser would add
      // what is left of a smooth scroll to the reader's next one.
      scrollToBottom(followBehavior({ streaming: liveRunning || handoffs.size > 0 || topicSends.length > 0 }))
    } else if (added > 0) {
      setUnread(prev => prev + added)
    }
  }, [activeTopic?.id, layoutMode, phonePanel, messageCount, lastShownId, live.text, live.reasoning, live.tools.length, liveRunning, scrollToBottom])

  // The viewport and its contents resize independently (composer, images, tools, code).
  // Don't interrupt a smooth follow already aimed at the same bottom.
  useLayoutEffect(() => {
    const el = messagesRef.current
    if (!el) return undefined
    const keepBottom = () => {
      if (!el.clientHeight) return
      if (!stickRef.current) return restoreReading()
      if (bottomTargetRef.current === el.scrollHeight - el.clientHeight) return
      scrollToBottom('auto')
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(keepBottom)
    observer?.observe(el)
    if (historyRef.current) observer?.observe(historyRef.current)
    el.addEventListener('load', keepBottom, true)
    const touch = touchRef.current = watchTouchScroll(el)
    touch.onRest(() => {
      if (arrivingRef.current) follow()
      keepBottom()
    })
    return () => {
      touch.stop()
      touchRef.current = null
      observer?.disconnect()
      el.removeEventListener('load', keepBottom, true)
    }
  }, [activeTopic?.id, layoutMode, phonePanel, hasHistory, restoreReading, follow, scrollToBottom])

  // #481 The page loaded a new frontend by itself while the reader was up in the conversation: back to the message they
  // had on screen, through the earlier pages they had opened. Over once they scroll, or another topic is on screen.
  const readingPlaceRef = useRef(useKeepPlace('chat', () => {
    const el = messagesRef.current
    if (!activeTopic?.id || stickRef.current || !el?.clientHeight) return null
    return { topicId: activeTopic.id, from: earliestSeq(topicMessages), reading: readingAnchors(el) }
  }))
  useLayoutEffect(() => {
    const place = readingPlaceRef.current
    const el = messagesRef.current
    if (!place || !activeTopic?.id) return
    const over = place.topicId !== activeTopic.id || !stickRef.current
    if (!over && (activeTopic.messagesWindow !== 'full' || !el?.clientHeight || history.loading)) return
    const reading = over ? null : survivingAnchor(el, place.reading)
    if (!over && !reading && history.hasMore && !history.failed && earliestSeq(topicMessages) > place.from) {
      history.loadOlder()
      return
    }
    readingPlaceRef.current = null
    if (!reading) return
    stickRef.current = false
    setAtBottom(false)
    anchor.current = reading
    restoreMessageAnchor(el, reading)
    lastScrollTopRef.current = el.scrollTop
  })

  const streamDown = isPhone && streamStatus !== 'connected'
  const archiveProjectId = activeProject?.id || ''
  const loadArchive = useCallback(async () => {
    const seq = ++archiveSeqRef.current
    setArchiveLoading(true)
    try {
      const res = await rpc('list-archived-todos', { projectId: archiveProjectId })
      if (seq !== archiveSeqRef.current) return
      setArchive({ projectId: archiveProjectId, todos: res.todos || [] })
      setArchiveFailure(null)
    } catch (err) {
      if (seq === archiveSeqRef.current) setArchiveFailure({ projectId: archiveProjectId, message: String(err?.message || err) })
    } finally {
      if (seq === archiveSeqRef.current) setArchiveLoading(false)
    }
  }, [archiveProjectId])
  useEffect(() => {
    if (rightTab === 'archived') loadArchive()
  }, [rightTab, loadArchive])
  useLiveRefresh(loadArchive, rightTab === 'archived')
  // What was read for another project is not this project's archive.
  const archivedTodos = archive?.projectId === archiveProjectId ? archive.todos : null
  const archiveError = archiveFailure?.projectId === archiveProjectId ? archiveFailure.message : ''

  const hintsSuppressed = Boolean(hintsDismissedInput) && hintsDismissedInput === input
  const mentionMatch = !hintsSuppressed ? /(?:^|\s)@([^\s@]*)$/.exec(input) : null
  const slashMode = !hintsSuppressed && input.startsWith('/') && !input.includes(' ')
  const filteredAgents = mentionMatch
    ? agents.filter(a => a.name.toLowerCase().includes(mentionMatch[1].toLowerCase()) || a.id.toLowerCase().includes(mentionMatch[1].toLowerCase()))
    : []
  const filteredCommands = slashMode
    ? SLASH_COMMANDS.filter(c => c.cmd.startsWith(input.toLowerCase()))
    : []
  const hasComposerHints = filteredAgents.length > 0 || filteredCommands.length > 0
  useEffect(() => {
    if (hintsDismissedInput && input !== hintsDismissedInput) setHintsDismissedInput('')
  }, [input, hintsDismissedInput])

  const removePendingAttachment = localId => {
    const target = pendingAttachments.find(it => it.localId === localId)
    if (!target) return
    target.abort?.()
    if (target.previewUrl) {
      try { URL.revokeObjectURL(target.previewUrl) } catch {}
    }
    const remaining = pendingAttachments.filter(it => it.localId !== localId)
    setPendingAttachments(remaining)

    const attId = target.status === 'ready' ? target.attachment?.id : ''
    const stillReferencedInTray = Boolean(attId && remaining.some(it => it.attachment?.id === attId))
    if (attId && !target.deduplicated && !stillReferencedInTray && canDeletePendingAttachment(attId)) {
      deleteAttachment(attId).catch(err => {
        if (err?.status === 409 || err?.code === 'ATTACHMENT_IN_USE') {
          notify?.(translate('workbench.removedFromDraftsTheOriginalImage'), 'info')
        } else if (err?.status !== 404) {
          notify?.(translate('workbench.removedFromDraftsButCouldNot', { message: err?.message || err }), 'info')
        }
      })
    }
  }

  const enqueueImageFiles = rawFiles => {
    if (!activeTopic) {
      notify?.(translate('workbench.createOrSelectATopicBefore'), 'error')
      return
    }
    const files = Array.from(rawFiles || []).filter(Boolean)
    if (!files.length) return

    for (const file of files) {
      const name = file.name || `screenshot-${Date.now()}.png`
      if (file.size === 0) {
        notify?.(translate('knowledge.isEmpty', { name }), 'error')
        continue
      }
      if (!isSupportedAttachmentFile(file)) {
        notify?.(translate('common.attachmentBlocked', { name }), 'error')
        continue
      }
      const kind = pendingFileKind(file)
      if (file.size > MAX_ATTACHMENT_BYTES) {
        notify?.(translate('common.attachmentTooLarge', { name, second: formatFileSize(file.size), size: formatAttachmentLimit() }), 'error')
        continue
      }

      const localId = randomLocalId('up')
      let previewUrl = ''
      if (kind === 'image') {
        try {
          previewUrl = URL.createObjectURL(file)
        } catch {}
      }

      const task = uploadAttachment(file, {
        scope: 'message',
        filename: name,
        onProgress: pct => {
          setPendingAttachments(prev => prev.map(it => (it.localId === localId ? { ...it, progress: pct } : it)))
        },
      })

      setPendingAttachments(prev => [
        ...prev,
        {
          localId,
          name,
          size: file.size,
          kind,
          status: 'uploading',
          progress: 5,
          previewUrl,
          attachment: null,
          deduplicated: false,
          abort: task.abort,
        },
      ])

      task.promise
        .then(res => {
          setPendingAttachments(prev => prev.map(it => (
            it.localId === localId
              ? {
                  ...it,
                  status: 'ready',
                  progress: 100,
                  attachment: res.attachment,
                  deduplicated: Boolean(res.deduplicated),
                  abort: null,
                }
              : it
          )))
          if (res.deduplicated) {
            notify?.(translate('workbench.reusedAttachment', { originalName: res.attachment.originalName || name }), 'info')
          }
        })
        .catch(err => {
          setPendingAttachments(prev => {
            const target = prev.find(it => it.localId === localId)
            if (target?.previewUrl) {
              try { URL.revokeObjectURL(target.previewUrl) } catch {}
            }
            return prev.filter(it => it.localId !== localId)
          })
          if (err?.aborted) {
            notify?.(translate('workbench.canceledUploadOf', { name }), 'info')
          } else {
            notify?.(String(err?.message || translate('workbench.uploadFailed', { name })), 'error')
          }
        })
    }
  }

  const handlePaste = e => {
    const dt = e.clipboardData
    if (!dt) return
    const files = []
    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile()
          if (f) files.push(f)
        }
      }
    }
    if (files.length === 0 && dt.files && dt.files.length > 0) {
      files.push(...Array.from(dt.files))
    }
    if (files.length > 0) {
      e.preventDefault()
      enqueueImageFiles(files)
    }
  }

  const handleDragEnter = e => {
    if (hasDraggedCardType(e.dataTransfer)) {
      e.preventDefault()
      cardDragDepthRef.current += 1
      setCardDragOver(true)
      return
    }
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return
    e.preventDefault()
    dragDepthRef.current += 1
    setDragActive(true)
  }

  const handleDragOver = e => {
    if (hasDraggedCardType(e.dataTransfer)) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      return
    }
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }

  const handleDragLeave = e => {
    if (hasDraggedCardType(e.dataTransfer)) {
      e.preventDefault()
      cardDragDepthRef.current = Math.max(0, cardDragDepthRef.current - 1)
      if (cardDragDepthRef.current === 0) setCardDragOver(false)
      return
    }
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragActive(false)
  }

  const handleDrop = e => {
    e.preventDefault()
    dragDepthRef.current = 0
    cardDragDepthRef.current = 0
    setDragActive(false)
    setCardDragOver(false)
    if (typeof document !== 'undefined') delete document.documentElement.dataset.cardDragging
    const droppedCard = parseDraggedCard(e.dataTransfer)
    if (droppedCard) {
      if (!activeTopic) {
        notify?.(translate('workbench.createOrSelectATopicTo'), 'error')
        return
      }
      setReferencedCards(prev => mergeReferencedCard(prev, droppedCard))
      notify?.(translate('workbench.referencedCard', { first: droppedCard.number ? `#${droppedCard.number} ` : '', title: droppedCard.title }), 'info')
      requestAnimationFrame(() => textareaRef.current?.focus())
      return
    }
    const files = e.dataTransfer?.files
    if (files && files.length > 0) {
      enqueueImageFiles(files)
    }
  }

  const uploadingCount = pendingAttachments.filter(it => it.status === 'uploading').length
  const readyAttachments = pendingAttachments.filter(it => it.status === 'ready' && it.attachment)

  const clearSubmittedText = () => {
    setInput(current => current === input ? '' : current)
    setComposerExpanded(false)
    setPhoneOptions(false)
  }

  const handleSend = async e => {
    e?.preventDefault()
    if (switchingExecutor) return
    const trimmed = input.trim()
    if (!trimmed && readyAttachments.length === 0 && referencedCards.length === 0) return
    if (uploadingCount > 0) {
      notify?.(translate('workbench.waitForUploadsToFinishOr'), 'info')
      return
    }
    if (compactState.busy) {
      notify?.(translate('workbench.contextIsBeingCompactedYourDraft'), 'info')
      return
    }
    // Keep a valid button/keyboard press rebound playing smoothly even after submit sets sending/disabled.
    if (sendPressRef.current === 'pressing' && !sendPressTimerRef.current) {
      triggerSendRebound()
    } else if (sendPressRef.current === 'idle') {
      pulseSendButton()
    }

    const plainSlash = readyAttachments.length === 0 && referencedCards.length === 0
    if (plainSlash && trimmed === '/new-card') {
      clearSubmittedText()
      onOpenCreateTodo?.()
      return
    }
    if (plainSlash && trimmed === '/brief') {
      clearSubmittedText()
      if (hasBriefContent) toggleBrief()
      else notify?.(translate('workbench.noProgressBriefForThisTopic'), 'info')
      return
    }
    if (plainSlash && activeTopic && trimmed === '/autopilot') {
      clearSubmittedText()
      await handleToggleAutopilot()
      return
    }
    if (plainSlash && activeTopic && trimmed === '/stop') {
      clearSubmittedText()
      await handleStopRun()
      return
    }

    if (!activeTopic) {
      notify?.(translate('workbench.createOrSelectATopicOn'), 'error')
      return
    }
    const topicId = activeTopic.id
    // One request per topic at a time: a message must not overtake one that may still be refused.
    if (sendsRef.current.some(s => s.topicId === topicId && !s.acceptedAt)) return
    const id = randomLocalId('send')
    const sent = { text: input, cards: referencedCards, attachments: readyAttachments }
    const content = buildComposedPrompt(trimmed, referencedCards)
    const send = createLocalSend({
      id, topicId, content,
      cards: referencedCards,
      attachments: readyAttachments.map(it => it.attachment),
      executor: executorId ? { id: executorId, name: executorName } : null,
      // Until the session stream has spoken, the snapshot is the only word on whether a turn is running.
      queued: expectsQueue({ topic: activeTopic, liveRunning: liveRunning || (activeTopic.running && !liveSynced), sends: sendsRef.current }),
      offline: workbenchStreamDisconnected(),
      afterRuns: tailRuns,
      at: performance.now(),
      createdAt: Date.now(),
    })
    // #349 On screen before the request leaves; the draft is free for the next message.
    if (send.queued) {
      let resolve
      const promise = new Promise(done => { resolve = done })
      queueAnswers.current.set(id, { topicId, promise, resolve })
    }
    updateSends(list => addSend(list, send))
    const rest = draftAfterSend(currentDraftRef.current.draft, sent)
    clearSubmittedText()
    setReferencedCards(rest.cards)
    setPendingAttachments(rest.attachments)
    resumeFollowing('auto')

    const inView = () => Boolean(workbenchRef.current) && draftTopicIdRef.current === topicId
    const releasePreviews = () => {
      for (const file of sent.attachments) {
        if (file.previewUrl) URL.revokeObjectURL(file.previewUrl)
      }
    }
    try {
      const sentRes = await rpc('send-topic-message', {
        topicId,
        content,
        executorAgentId: executorId,
        meta: { clientSendId: id, ...(sent.cards.length > 0 ? { referencedCards: sent.cards } : {}) },
        ...(sent.attachments.length > 0 ? { attachments: sent.attachments.map(it => it.attachment.id) } : {}),
      })
      // The event streams bring the message; a full refresh follows only if they do not (useLocalSends).
      updateSends(list => acceptSend(list, id, {
        queued: sentRes?.queued, row: sentRes?.queueItem || sentRes?.message, at: performance.now(),
      }))
      queueAnswers.current.get(id)?.resolve(sentRes?.queueItem?.meta?.clientSendId === id ? sentRes.queueItem.id : '')
      releasePreviews()
      if (sentRes?.restored) notify?.(translate('workbench.restoredAutomatically', { title: activeTopic.title }), 'success') // #59
      if (sentRes?.queuePaused) notify?.(translate('workbench.addedToThePausedQueueSelect'), 'info')
      if (inView()) {
        if (sentRes?.executor) setSentExecutor({ ...sentRes.executor, runId: sentRes.runId })
        connectSent(sentRes?.sessionId)
      }
    } catch (err) {
      const shown = () => !sendsRef.current.some(s => s.id === id)
      let delivered = shown()
      if (!delivered && !err?.status) {
        // No HTTP status: the answer got lost, which is not a refusal. Look for the message before taking it back.
        const next = await rpc('get-state', { activeTopicId: topicId }).catch(() => null)
        delivered = shown() || Boolean(next && !unsettledSends([send], next.topics).length)
        const queued = next?.topics?.find(t => t.id === topicId)?.queue?.find(item => item.meta?.clientSendId === id)
        if (queued) queueAnswers.current.get(id)?.resolve(queued.id)
        if (next && inView()) onStateUpdated?.(next)
      }
      if (delivered) {
        updateSends(list => acceptSend(list, id, { at: performance.now() }))
        releasePreviews()
        return
      }
      if (!inView()) releasePreviews()
      changeDraft(topicId, draft => draftAfterReject(draft, sent))
      updateSends(list => dropSend(list, id)) // #481 after the text is back in the draft: this releases the page
      notify?.(String(err?.message || err), 'error')
    } finally {
      queueAnswers.current.get(id)?.resolve(null)
    }
  }

  const handleStopRun = async () => {
    if (!activeTopic || stopping) return
    const stoppingRunId = cursor.getRunId()
    setStopping(true)
    try {
      const res = await rpc('stop-topic-run', { topicId: activeTopic.id })
      if (draftTopicIdRef.current === activeTopic.id) cursor.stop(stoppingRunId)
      if (res?.state) onStateUpdated?.(res.state)
      else await refreshState()
      notify?.(res?.queuePaused ? translate('workbench.stoppedQueuedUserMessagesArePaused') : translate('workbench.runStopped'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setStopping(false)
    }
  }

  // #130: the user's confirmation that the engine turns behind this topic's unconfirmed stop have ended.
  const handleConfirmTopicStopped = async () => {
    if (!activeTopic || queueActionBusy) return
    setQueueActionBusy(true)
    try {
      const res = await rpc('confirm-topic-stopped', { topicId: activeTopic.id })
      if (res?.state) onStateUpdated?.(res.state)
      else await refreshState()
      notify?.(translate('workbench.topicStopConfirmed'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setQueueActionBusy(false)
    }
  }

  const handleResumeTopicQueue = async () => {
    if (!activeTopic || queueActionBusy) return
    setQueueActionBusy(true)
    try {
      const res = await rpc('resume-topic-queue', { topicId: activeTopic.id })
      if (res?.state) onStateUpdated?.(res.state)
      else await refreshState()
      if (res?.topic?.queuePaused) notify?.(translate('workbench.couldNotStartPendingMessagesRemain'), 'error')
      else notify?.(res?.launched ? translate('workbench.resumedSendingInOrder') : translate('workbench.queueResumed'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setQueueActionBusy(false)
    }
  }

  const handleClearTopicQueue = async () => {
    if (!activeTopic || queueActionBusy) return
    setQueueActionBusy(true)
    try {
      const res = await rpc('clear-topic-queue', { topicId: activeTopic.id })
      if (res?.state) onStateUpdated?.(res.state)
      else await refreshState()
      notify?.(translate('workbench.queueCleared'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setQueueActionBusy(false)
    }
  }

  const handleToggleAutopilot = async () => {
    if (!activeTopic) return
    try {
      const res = await rpc('set-topic-autopilot', {
        topicId: activeTopic.id,
        autopilot: !activeTopic.autopilot,
      })
      if (res.state) onStateUpdated?.(res.state)
      notify?.(!activeTopic.autopilot ? translate('workbench.autoEnabled') : translate('workbench.autoDisabled'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  const handleRenameTopic = async () => {
    if (!activeTopic || !titleDraft.trim()) {
      setEditingTitle(false)
      return
    }
    try {
      const res = await rpc('update-topic', { id: activeTopic.id, title: titleDraft.trim() })
      if (res.state) onStateUpdated?.(res.state)
      setEditingTitle(false)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  const handlePromoteQueue = async itemId => {
    if (!activeTopic) return
    try {
      await rpc('promote-topic-queue-item', { topicId: activeTopic.id, id: itemId })
      await refreshState()
      notify?.(translate('workbench.movedMessageToFront'), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    }
  }

  // Change a topic's draft, on screen or stored. A caret in the text keeps its distance from the end, so whatever is
  // put in front of it does not move the reader's place.
  const changeDraft = (topicId, change) => {
    if (!workbenchRef.current || draftTopicIdRef.current !== topicId) {
      writeComposerDraft(topicId, change(readComposerDraft(topicId)))
      return false
    }
    const draft = change(currentDraftRef.current.draft)
    const ta = textareaRef.current
    const caret = ta && document.activeElement === ta
      ? [ta.selectionStart, ta.selectionEnd].map(at => ta.value.length - at) : null
    // Commit the textarea and its height before moving the caret or applying the next change.
    flushSync(() => {
      setInput(draft.text)
      setReferencedCards(draft.cards)
      setPendingAttachments(draft.attachments)
    })
    if (caret) ta.setSelectionRange(...caret.map(fromEnd => Math.max(0, ta.value.length - fromEnd)))
    return true
  }

  const restoreQueuedMessage = (topicId, item) => {
    if (!changeDraft(topicId, draft => draftAfterWithdraw(draft, item))) return
    const ta = textareaRef.current
    if (ta) {
      ta.focus()
      ta.setSelectionRange(ta.value.length, ta.value.length)
      ta.scrollTop = ta.scrollHeight
    }
  }

  const handleCancelQueue = item => {
    const topicId = activeTopic.id
    const key = rowIdOf(item)
    if (withdrawing.current.has(key)) return
    withdrawing.current.add(key)
    const onError = err => { notify?.(String(err?.message || err), 'error') }
    // Cancel immediately so a later item cannot start while we wait. Apply replies in click order.
    const cancel = async () => {
      // Only the server's row id is cancellable. A refusal already restored the draft, and a direct send is
      // no longer a queue item. Neither should interrupt a running turn.
      const id = item.sending ? await queueAnswers.current.get(key)?.promise : item.id
      if (id == null) return
      if (!id) return { deleted: false }
      return rpc('cancel-topic-queue-item', { id })
    }
    const request = cancel().catch(onError)
    pendingWithdrawals.current = pendingWithdrawals.current.then(async () => {
      const res = await request
      if (!res) return
      if (!res.deleted || !res.item) {
        notify?.(translate('workbench.queueItemGone'), 'error')
      } else if (isAutomatedWakeMessage(res.item)) {
        notify?.(translate('workbench.queuedMessageCanceled'), 'success')
      } else {
        restoreQueuedMessage(topicId, res.item)
        notify?.(translate('workbench.queuedMessageRestored'), 'success')
      }
      if (res.deleted && res.item?.meta?.clientSendId === key) updateSends(list => dropSend(list, key))
      refreshState()
    }).catch(onError).finally(() => withdrawing.current.delete(key))
  }

  const showQueueSend = liveRunning && Boolean(input.trim() || readyAttachments.length || referencedCards.length)
  const phonePlaceholder = activeTopic?.queuePaused ? translate('workbench.queuePaused')
    : liveRunning ? translate('composer.phoneQueuePlaceholder') : translate('composer.phonePlaceholder')
  const lastUserMessage = [...shownMessages].reverse().find(m => m.role === 'user')
  const liveFallbackStart = liveRunning ? Number(lastUserMessage?.createdAt || 0) : 0
  const brief = activeTopic?.brief || {}
  const briefFieldRows = briefRows(brief)
  const hasBriefContent = briefFieldRows.length > 0
  const pending = useMemo(() => countPendingCardsByTopic(deckCards).get(activeTopic?.id) || 0, [deckCards, activeTopic?.id])
  const topicStatus = useMemo(() => {
    const cards = allTodos.filter(t => activeTopic?.id && t.topicId === activeTopic.id && !t.archived)
    const count = phases => cards.filter(t => phases.includes(t.phase)).length
    const active = count(['building', 'reviewing', 'merging'])
    const queued = count(['queued'])
    return [
      activeTopic?.queuePaused ? translate('workbench.queuePaused') : liveRunning ? translate('workbench.running') : '',
      active ? translate('workbench.running2', { active }) : '',
      queued ? translate('workbench.queued', { queued }) : '',
      pending ? translate('workbench.pending', { pending }) : '',
    ].filter(Boolean).join(' · ')
  }, [localeTag(), allTodos, pending, activeTopic?.id, activeTopic?.queuePaused, liveRunning])
  const briefSummary = pickBriefSummary(brief)
  const question = activeTopic?.waiting
  const waiting = question && !question.answeredAt && (!question.cardId || deckCards.some(c =>
    c.id === question.cardId && (c.status === 'open' || c.status === 'put_aside')
  )) ? question : null
  // Only this tab remembers a fold. A new decision or revision gets its own key, even on a live update.
  const waitingKey = useMemo(() => waitingInstanceKey(activeTopic?.id, waiting), [activeTopic?.id, waiting])
  const [waitingFoldTick, setWaitingFoldTick] = useState(0)
  const waitingFolded = useMemo(() => isWaitingFolded(waitingKey), [waitingKey, waitingFoldTick])
  const toggleWaitingFold = useCallback(() => {
    writeWaitingFolded(waitingKey, !isWaitingFolded(waitingKey))
    setWaitingFoldTick(n => n + 1)
  }, [waitingKey])
  const senderOf = meta => meta?.role === 'executor'
    ? { ...agents.find(a => a.id === meta.agentId), id: meta.agentId, name: meta.agentName }
    : chiefAgent
  const activeSender = liveExecutor ? senderOf(liveExecutor)
    : activeTopic?.running || !executorId ? chiefAgent : selectedExecutor
  const replyLocation = meta => meta?.role === 'executor'
    ? { baseDir: meta.baseDir }
    : { projectId: activeTopic?.projectId || activeProject?.id || '' }
  const modelWindows = state?.modelWindows || NO_MODEL_WINDOWS
  const contextWarnPercent = state?.settings?.contextWarnPercent ?? 80
  const topicModelBadge = formatActiveModelLabel(
    activeTopic?.modelState,
    chiefAgent,
    activeTopic?.activeConfigId,
    { modelWindows, warnPercent: contextWarnPercent },
  )
  const topicContextStatus = topicModelBadge?.contextStatus || evaluateContextStatus({
    contextWindow: activeTopic?.modelState?.contextWindow ?? null,
    contextUsed: activeTopic?.modelState?.contextUsed ?? null,
    warnPercent: contextWarnPercent,
  })
  const composerContextInfo = formatComposerContextLabel(topicContextStatus)
  // #68: capsule text = the model of the config modelState is on (same source as the picker's check mark).
  const topicModelView = resolveTopicModelView({ agent: chiefAgent, topic: activeTopic, catalogModels: modelCatalog?.models })
  const modelCapsuleLabel = topicModelView.label || topicModelBadge?.displayName || topicModelBadge?.model || ''
  const modelCapsuleTitle = topicModelBadge
    ? [
        topicModelBadge.fullModel || modelCapsuleLabel || translate('workbench.defaultModel'),
        translate('board.reasoning', { effort: topicModelBadge.effortLabel }),
        kernelText(topicModelBadge.reason) || '',
      ].filter(Boolean).join(' · ')
    : (modelCapsuleLabel || translate('workbench.defaultModel'))
  const groupedMessages = useMemo(() => groupTopicMessages(shownMessages), [localeTag(), shownMessages])

  // ── #68 composer model picker (set-topic-model) ─────────────────────────────────────────────────────────────
  // Running topics may switch too: the backend keeps the in-flight run and the choice applies to the next turn,
  // which the capsule title, the picker banner and the toast all say. A pending choice is shown whenever it differs
  // from the current config, not only while running (the backend promotes it when the run ends).
  const pendingSelection = topicModelView.pendingConfigId ? activeTopic?.modelState?.pendingSelection || null : null
  const pickerCurrentConfigId = topicModelView.currentConfigId
  const pendingConfig = topicModelView.pendingConfig
  const pendingShort = topicModelView.pendingShort
    ? `${topicModelView.pendingShort} · ${formatEffortLabel(pendingConfig?.effort)}` : ''
  const modelButtonTitle = [
    modelCapsuleTitle,
    pendingShort ? translate('workbench.nextTurn', { pendingShort }) : '',
    liveRunning ? translate('workbench.leadRunningChangesApplyNextTurn') : '',
    translate('workbench.changeModelForThisTopic'),
  ].filter(Boolean).join(' · ')
  const modelTopicId = activeTopic?.id || ''
  const availableHarnesses = useMemo(
    () => (modelCatalog?.harnesses?.length ? modelCatalog.harnesses : (state?.harnesses || [])),
    [modelCatalog?.harnesses, state?.harnesses],
  )
  const activeHarnessId = (pendingConfig || topicModelView.currentConfig)?.harness || chiefAgent?.harness || ''
  const activeHarnessEntry = useMemo(
    () => availableHarnesses.find(h => h && h.id === activeHarnessId) || null,
    [availableHarnesses, activeHarnessId],
  )
  const activeHarnessState = activeHarnessEntry?.status ? harnessState(activeHarnessEntry) : ''
  const effortChoices = useMemo(
    () => effortChoicesForSelection({
      currentConfig: pendingConfig || topicModelView.currentConfig,
      reportedModel: pendingConfig ? '' : topicModelView.reportedModel,
      catalogModels: modelCatalog?.models || [],
    }),
    [localeTag(), pendingConfig, topicModelView.currentConfig, topicModelView.reportedModel, modelCatalog?.models],
  )
  useEffect(() => {
    if (!modelTopicId && catalogRevision === 0) return undefined
    let alive = true
    rpc('get-model-catalog', {}).then(res => {
      if (alive) setModelCatalog(res || { harnesses: [], models: [] })
    }).catch(() => { if (alive) setModelCatalog({ harnesses: [], models: [] }) })
    return () => { alive = false }
  }, [Boolean(modelTopicId), catalogRevision])
  const hasCatalogModels = Boolean(modelCatalog?.models?.length)
  useEffect(() => {
    if ((!modelPicker && !effortMenu) || !modelCatalog || catalogRefreshing) return
    const refresh = async () => {
      // Retry a cheap read even when no model is selected. A recovered catalog
      // recomputes effortChoices before we decide whether to launch a CLI.
      if (!hasCatalogModels) {
        if (Date.now() < catalogRetryAfter.current) return
        catalogRetryAfter.current = Infinity
        try {
          const catalog = await rpc('get-model-catalog', {})
          if (catalog?.models?.length) {
            setModelCatalog(current => current?.models?.length ? current : catalog)
            return
          }
        } catch { return } finally {
          catalogRetryAfter.current = Date.now() + 10_000
        }
      }
      if (!effortChoices) return
      const full = await refreshMissingEfforts(effortChoices.harness, effortChoices.levels, rpc, availableHarnesses)
      if (full) setModelCatalog(full)
    }
    void refresh()
  }, [Boolean(modelPicker), Boolean(effortMenu), Boolean(modelCatalog), hasCatalogModels, effortChoices?.harness, effortChoices?.targetModel, effortChoices?.levels.length])
  const handleRefreshCatalog = async () => {
    if (catalogRefreshing) return
    setCatalogRefreshing(true)
    try {
      const res = await rpc('refresh-harnesses', { force: true })
      if (res) setModelCatalog({ harnesses: res.harnesses || [], models: res.models || [], modelWindows: res.modelWindows || {} })
      if (res?.state) onStateUpdated?.(res.state)
      notify?.(translate('workbench.refreshedCatalogModels', { value: Array.isArray(res?.models) ? res.models.length : 0 }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setCatalogRefreshing(false)
    }
  }
  const toggleEffortMenu = () => {
    if (effortMenu) { setEffortMenu(false); return }
    setModelPicker(false)
    setCtxPanel(null)
    setEffortMenu(true)
  }
  useEffect(() => { setEffortMenu(false) }, [modelTopicId, executorId, isPhone])
  useEffect(() => {
    if (!effortMenu) return undefined
    effortMenuRef.current?.querySelector('[role="slider"]')?.focus({ preventScroll: true })
    const onDown = e => {
      if (effortMenuRef.current?.contains(e.target) || effortButtonRef.current?.contains(e.target)) return
      setEffortMenu(false)
    }
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setEffortMenu(false)
        effortButtonRef.current?.focus?.()
      }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('focusin', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('focusin', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [effortMenu])
  const handleSelectEffort = async nextEffort => {
    if (!modelTopicId || !effortChoices || modelSwitchBusy) return
    if (nextEffort === effortChoices.currentEffort) return
    setModelSwitchBusy(`effort:${nextEffort}`)
    try {
      const res = await rpc('set-topic-model', {
        topicId: modelTopicId,
        source: 'catalog',
        harness: effortChoices.harness,
        model: effortChoices.targetModel,
        provider: effortChoices.provider,
        effort: nextEffort,
      })
      if (res?.state) onStateUpdated?.(res.state)
      notify?.(describeModelSwitch(res, {
        short: formatModelDisplayName(effortChoices.targetModel),
        effort: nextEffort,
      }), 'success')
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setModelSwitchBusy('')
    }
  }
  const closeModelPicker = useCallback(refocus => {
    setModelPicker(false)
    if (refocus) modelButtonRef.current?.focus?.()
  }, [])
  const toggleModelPicker = () => {
    if (modelPicker) { setModelPicker(false); return }
    setEffortMenu(false)
    setCtxPanel(null)
    setModelPicker(true)
  }
  const handleSelectModel = async item => {
    if (!modelTopicId || !item || modelSwitchBusy) return
    if (item.isCurrent && !pendingSelection) { closeModelPicker(true); return }
    setModelSwitchBusy(item.id)
    try {
      const res = item.source === 'catalog'
        ? await rpc('set-topic-model', {
            topicId: modelTopicId,
            source: 'catalog',
            harness: item.harness,
            model: item.fullModel,
            provider: item.provider || '',
            effort: item.effort,
          })
        : await rpc('set-topic-model', { topicId: modelTopicId, configId: item.id })
      if (res?.state) onStateUpdated?.(res.state)
      notify?.(describeModelSwitch(res, item), 'success')
      closeModelPicker(true)
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setModelSwitchBusy('')
    }
  }
  useEffect(() => { setModelPicker(false) }, [modelTopicId])

  // ── #56 context ring panel + manual compaction ──────────────────────────────────────────────────────────────
  const ringModel = contextRingModel(topicContextStatus)
  const lastCompaction = activeTopic?.modelState?.lastCompaction || null
  const activeTopicId = activeTopic?.id || ''
  const placeCtxPanel = useCallback(() => {
    const btn = ctxButtonRef.current
    if (!btn) return null
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth || document.documentElement.clientWidth || 0
    const width = Math.min(uiPx(CONTEXT_PANEL_WIDTH), Math.max(240, vw - 16))
    // Keep the panel over the chat column when it fits there (it opens from the composer), else the viewport.
    const pane = chatPaneRef.current?.getBoundingClientRect?.()
    const lo = pane && pane.width >= width + 16 ? pane.left + 8 : 8
    const hi = pane && pane.width >= width + 16 ? pane.right - width - 8 : vw - width - 8
    const boxRect = btn.closest('[data-testid=chat-composer-box]')?.getBoundingClientRect?.()
    const anchorRight = boxRect?.right ?? rect.right
    const anchorTop = boxRect?.top ?? rect.top
    const left = vw <= 520 ? Math.max(8, (vw - width) / 2) : Math.min(Math.max(lo, anchorRight - width), Math.max(lo, hi))
    return { left, width, ...composerPanelBounds(workbenchRef.current, anchorTop, { minimum: 160 }) }
  }, [])
  const loadCompactInfo = useCallback(async topicId => {
    if (!topicId) return
    try {
      const info = await rpc('compact-topic-session', { topicId, dryRun: true })
      setCompactInfo(info && info.topicId === topicId ? info : null)
    } catch (err) {
      setCompactInfo({ topicId, supported: false, reason: String(err?.message || err), compactMs: null, hasSession: false })
    }
  }, [])
  const closeCtxPanel = useCallback(() => setCtxPanel(null), [])
  const toggleCtxPanel = () => {
    if (ctxPanel) { setCtxPanel(null); return }
    setModelPicker(false)
    setEffortMenu(false)
    setCtxPanel(placeCtxPanel())
    loadCompactInfo(activeTopicId)
  }
  useEffect(() => {
    setCtxPanel(null)
    setCompactInfo(null)
    setCompactState({ busy: false, startedAt: 0, result: null, error: null })
  }, [activeTopicId])
  useEffect(() => {
    if (!ctxPanel) return undefined
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); setCtxPanel(null); ctxButtonRef.current?.focus?.() }
    }
    const onDown = e => {
      if (ctxPanelRef.current?.contains(e.target) || ctxButtonRef.current?.contains(e.target)) return
      setCtxPanel(null)
    }
    const onResize = () => setCtxPanel(prev => (prev ? placeCtxPanel() || prev : prev))
    window.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    window.addEventListener('resize', onResize)
    window.visualViewport?.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('resize', onResize)
      window.visualViewport?.removeEventListener('resize', onResize)
    }
  }, [Boolean(ctxPanel), placeCtxPanel])
  useEffect(() => {
    if (!compactState.busy) return undefined
    const id = setInterval(() => setCompactTick(t => t + 1), 1000)
    return () => clearInterval(id)
  }, [compactState.busy])
  const handleCompact = async () => {
    if (!activeTopicId || compactState.busy) return
    const topicId = activeTopicId
    setCompactState({ busy: true, startedAt: Date.now(), result: null, error: null })
    try {
      const res = await rpc('compact-topic-session', { topicId })
      setCompactState({ busy: false, startedAt: 0, result: res, error: null })
      if (res?.state) onStateUpdated?.(res.state)
      else await refreshState()
      notify?.(summarizeCompactResult(res), 'success')
    } catch (err) {
      const d = describeCompactError(err)
      setCompactState({ busy: false, startedAt: 0, result: null, error: d })
      notify?.(translate('common.labelValue', { label: d.headline, value: d.detail }), 'error')
    } finally {
      loadCompactInfo(topicId)
    }
  }
  const compactInfoReady = Boolean(compactInfo && compactInfo.topicId === activeTopicId)
  const compactMsText = compactInfoReady && compactInfo.compactMs ? translate('workbench.sec', { value: Math.round(compactInfo.compactMs / 1000) }) : translate('workbench.manifestCompactms')
  const compactDisabledReason = !activeTopic
    ? translate('workbench.chooseATopicFirst')
    : !compactInfoReady
      ? translate('workbench.checkingCompactionSupport')
      : !compactInfo.supported
        ? kernelText(compactInfo.reason) || translate('workbench.engineDoesNotSupportCompaction')
        : !compactInfo.hasSession
          ? translate('workbench.noSessionYetStartChattingBefore')
          : liveRunning
            ? translate('workbench.waitForTheLeadToFinish')
            : compactInfo.compacting && !compactState.busy
              ? translate('workbench.compactionAlreadyInProgress')
              : ''
  const compactElapsed = compactState.busy && compactState.startedAt
    ? formatDuration(Date.now() - compactState.startedAt + compactTick * 0)
    : ''

  // ── #56 inline long-text expand (⌘⇧E toggles composer height in place; Esc collapses, draft & caret stay) ──
  const focusComposerCaret = useCallback(() => {
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 0)
    raf(() => {
      const ta = textareaRef.current
      if (!ta) return
      ta.focus()
    })
  }, [])
  const openComposerExpanded = useCallback(() => {
    if (!activeTopicId) return
    setComposerExpanded(true)
    focusComposerCaret()
  }, [activeTopicId, focusComposerCaret])
  const closeComposerExpanded = useCallback(() => {
    setComposerExpanded(false)
    focusComposerCaret()
  }, [focusComposerCaret])
  const toggleComposerExpanded = useCallback(() => {
    if (composerExpanded) closeComposerExpanded()
    else openComposerExpanded()
  }, [composerExpanded, openComposerExpanded, closeComposerExpanded])
  useEffect(() => {
    const onKey = e => {
      if (!matchesExpandComposerKey(e)) return
      if (!activeTopicId) return
      e.preventDefault()
      toggleComposerExpanded()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activeTopicId, toggleComposerExpanded])
  useEffect(() => {
    if (!hasComposerHints && !composerExpanded) return undefined
    const onEsc = e => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (e.isComposing || composingRef.current || e.keyCode === 229) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return
      const target = e.target
      if (
        target
        && target !== textareaRef.current
        && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      ) {
        return
      }
      e.preventDefault()
      if (hasComposerHints) {
        setHintsDismissedInput(input)
      } else if (composerExpanded) {
        closeComposerExpanded()
      }
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [hasComposerHints, composerExpanded, input, closeComposerExpanded])
  useEffect(() => {
    setHintsDismissedInput('')
    if (!activeTopicId) setComposerExpanded(false)
  }, [activeTopicId])

  const sendingLabel = (
    <span className="ic-send-pending" data-testid="send-pending">
      <LoaderCircle size={11} className="ic-spin" aria-hidden="true" />
      {translate('workbench.sending')}
    </span>
  )

  const renderTopicMessage = (msg, msgIndex, syncing = false) => {
    const msgAttachments = Array.isArray(msg.meta?.attachments) ? msg.meta.attachments : []
    const msgRemedy = msg.role === 'system' && msg.meta?.remedy ? String(msg.meta.remedy) : ''
    const msgErrorCode = msg.role === 'system' && msg.meta?.errorCode ? String(msg.meta.errorCode) : ''
    const remedyTail = msgRemedy ? tZh('workbench.remedySuffix', { msgRemedy }) : ''
    const displayContent = remedyTail && String(msg.content || '').endsWith(remedyTail)
      ? String(msg.content).slice(0, -remedyTail.length)
      : (msg.content || '')
    const copyPayload = [
      msg.content || '',
      ...msgAttachments.map(attachmentCopyLine),
    ].filter(Boolean).join('\n')
    const handleCopyMsg = async () => {
      const ok = await copyText(copyPayload)
      if (ok) {
        markCopied(msg.id)
        notify?.(translate('workbench.messageCopied'), 'success')
      } else {
        notify?.(translate('workbench.copyFailedSelectAndCopyManually'), 'error')
      }
    }
    // #71: one component for the just-sent echo and for history (both read msg.meta.attachments).
    const attachmentList = msgAttachments.length > 0 && (
      <MessageAttachments attachments={msgAttachments} notify={notify} />
    )
    if (isAutomatedWakeMessage(msg)) {
      const wake = summarizeAutomatedWake(msg, todosById)
      const clock = msg.createdAt ? formatShanghaiTime(msg.createdAt) : ''
      return (
        <div
          key={msg.id}
          data-chat-id={msg.id}
          className={`ic-wake-notice is-${wake.tone}`}
          data-testid="topic-wake-notice"
          data-wake-trigger={wake.trigger}
          role="status"
          aria-label={clock ? translate('common.pair', { first: wake.text, second: clock }) : wake.text}
        >
          <span className="ic-wake-notice-line" aria-hidden="true" />
          <span className="ic-wake-notice-pill">
            <Bell size={11} className="ic-wake-notice-icon" aria-hidden="true" />
            <span className="ic-wake-notice-text">{wake.text}</span>
            {clock && <span className="ic-wake-notice-time ic-mono">{clock}</span>}
          </span>
          <span className="ic-wake-notice-line" aria-hidden="true" />
        </div>
      )
    }
    if (msg.role === 'assistant') {
      // A global refresh may contain the reply before the terminal SSE arrives.
      if (msg.runId && msg.runId === live.runId) return null
      const duration = resolveReplyDuration(shownMessages, msgIndex, runTimings)
      const durationStr = duration ? formatDuration(duration.ms) : ''
      const clock = formatShanghaiTime(msg.createdAt)
      const statusLabel = durationStr ? translate('workbench.done', { durationStr, clock }) : translate('workbench.done2', { clock })
      const statusTitle = duration?.source === 'estimated'
        ? translate('workbench.estimatedFromThePrecedingUserMessage', { clock })
        : clock
      return (
        <LiveRunBlock
          key={msg.runId || msg.id}
          chatId={msg.runId || msg.id}
          latest={msgIndex === shownMessages.length - 1 && !live.runId}
          lastActivity={handoffs.get(msg.runId)?.activity}
          reading={Boolean(readingReplyId && readingReplyId === msg.runId)}
          showLabel={shownMessages[msgIndex - 1]?.role !== 'assistant' || shownMessages[msgIndex - 1]?.meta?.agentId !== msg.meta?.agentId}
          sender={senderOf(msg.meta)}
        >
          <AssistantMessage
            content={displayContent}
            initiallyExpanded={handoffs.has(msg.runId) || Boolean(readingReplyId && readingReplyId === msg.runId)}
            statusLabel={statusLabel}
            statusTitle={statusTitle}
            copied={copiedMsgId === msg.id}
            onCopy={handleCopyMsg}
            footer={attachmentList}
            lengthInfo={replyLengthInfo(msg.meta)}
          >
            {displayContent && (
              <RichContent content={displayContent} {...replyLocation(msg.meta)} notify={notify} renderText={renderReplyText} />
            )}
          </AssistantMessage>
        </LiveRunBlock>
      )
    }
    const isErrorMsg = Boolean(msgRemedy || msgErrorCode || msg.meta?.kind === 'run_failed' || msg.meta?.error)
    return (
      <div
        key={rowIdOf(msg)}
        data-chat-id={rowIdOf(msg)}
        data-sending={msg.sending || msg.awaitingSnapshot || undefined}
        className={`ic-msg ${msg.role}${isErrorMsg ? ' error' : ''}`}
        data-testid={isErrorMsg ? 'topic-error-message' : undefined}
      >
        <div className="ic-msg-meta">
          <span>{msg.role === 'user' ? translate('workbench.you') : (msg.role === 'system' ? translate('workbench.system') : translate('agents.leadShort'))}</span>
          {msg.meta?.role === 'executor' && <span>→ {msg.meta.agentName}</span>}
          {msgErrorCode && <span className="ic-badge danger ic-mono">{msgErrorCode}</span>}
          {msg.sending ? sendingLabel : <span>{syncing ? translate('workbench.syncingMessage') : formatShanghaiTime(msg.createdAt)}</span>}
          <IconButton
            size="sm"
            className={`ic-msg-meta-copy ${copiedMsgId === msg.id ? 'is-done' : ''}`}
            label={translate('chat.copyMessage')}
            title={copiedMsgId === msg.id ? translate('common.copied') : translate('chat.copyMessage')}
            onClick={handleCopyMsg}
            icon={<CopyMark copied={copiedMsgId === msg.id} size={12} />}
          />
          {/* One-click diagnostics: [T-xx] title | topicId | errorCode | runId | sessionId | time | summary. */}
          {isErrorMsg && msg.role === 'system' && (
            <button
              type="button"
              className="ic-btn sm ghost ic-copy-diagnostic"
              title={translate('topicLocator.workbenchCopyDiagnosticHint')}
              data-testid="topic-error-copy-diagnostic"
              onClick={async () => {
                const text = buildTopicDiagnostic({ topic: activeTopic, message: msg, timeText: formatShanghaiTime(msg.createdAt) })
                const ok = await copyText(text)
                notify?.(ok ? translate('topicLocator.workbenchDiagnosticCopied') : translate('workbench.copyFailedSelectAndCopyManually'), ok ? 'success' : 'error')
              }}
            >
              <LifeBuoy size={11} aria-hidden="true" />
              <span>{translate('topicLocator.workbenchCopyDiagnostic')}</span>
            </button>
          )}
        </div>
        <div className="ic-msg-bubble">
          {displayContent && (
            <RichContent content={displayContent} {...replyLocation(msg.meta)} notify={notify} />
          )}
          {msgRemedy && (
            <div className="ic-error-remedy compact" data-testid="topic-error-remedy">
              <span className="ic-error-remedy-label">{translate('card.suggestedAction')}</span>
              <span className="ic-error-remedy-text">{kernelText(msgRemedy)}</span>
            </div>
          )}
          {attachmentList}
        </div>
      </div>
    )
  }

  // #352 The history is drawn when something its rows show has changed, not on every key press or streamed delta.
  // The list below names everything renderTopicMessage and the failure groups read; a missing entry leaves old content
  // on screen. #349 echoes come in through `shownMessages`, every text (`sendingLabel` too) through `localeTag()`.
  const historyRows = useMemo(() => groupedMessages.map(entry => {
    if (entry.type === 'message') {
      return renderTopicMessage(entry.msg, entry.index)
    }
    const isExpanded = expandedFailureGroups.has(entry.id)
    const count = entry.items.length
    const latestSnippet = String(entry.latestMsg?.meta?.error || entry.latestMsg?.content || '').split('\n')[0].trim()
    return (
      <div
        key={entry.id}
        data-chat-id={entry.id}
        className={`ic-failure-group ${isExpanded ? 'is-expanded' : ''}`}
        data-testid="failure-group"
        data-count={count}
        data-expanded={isExpanded ? 'true' : 'false'}
      >
        <button
          type="button"
          className="ic-failure-group-bar"
          onClick={() => toggleFailureGroup(entry.id)}
          aria-expanded={isExpanded}
          title={latestSnippet || translate('workbench.consecutiveSystemFailures', { count })}
          data-testid="failure-group-toggle"
        >
          <span className="ic-failure-group-left">
            <AlertTriangle size={13} className="ic-failure-group-icon" aria-hidden="true" />
            <span className="ic-failure-group-label">
              {isExpanded ? translate('workbench.showingFailures', { count }) : translate('workbench.hidingFailures', { count })}
            </span>
            {entry.latestErrorCode && (
              <span className="ic-badge danger ic-mono">{entry.latestErrorCode}</span>
            )}
          </span>
          <span className="ic-failure-group-action">
            {isExpanded ? translate('common.collapse') : translate('workbench.view')}
          </span>
        </button>
        {isExpanded && (
          <div className="ic-failure-group-list" data-testid="failure-group-list">
            {entry.items.map(it => renderTopicMessage(it.msg, it.index))}
          </div>
        )}
      </div>
    )
  }), [
    localeTag(), groupedMessages, shownMessages, expandedFailureGroups, toggleFailureGroup, copiedMsgId, todosById, renderReplyText,
    live.runId, runTimings, handoffs, readingReplyId, agents, chiefAgent, activeTopic, activeProject?.id, notify,
  ])

  // A key only identifies siblings in the same array. Keep the memoized
  // history, pending replies, local echoes and the running turn at one level.
  const chatRows = [...historyRows]
  let tailIndex = 1
  for (const [runId, entry] of holdingReplies) {
    chatRows.push(
      <LiveRunBlock key={runId} chatId={runId} holding={entry} showLabel={entry.showLabel} sender={senderOf(entry.meta)}>
        {entry.activity.text && (
          <AssistantMessage pending initiallyExpanded>
            <RichContent content={entry.activity.text} {...replyLocation(entry.meta)} notify={notify} />
          </AssistantMessage>
        )}
      </LiveRunBlock>,
      ...echoesUnder[tailIndex++].map(row => renderTopicMessage(row)),
    )
  }
  if (showLiveBlock) {
    chatRows.push(
      <LiveRunBlock
        key={live.runId || 'live'}
        chatId={live.runId || undefined}
        blockRef={liveBlockRef}
        live={live}
        effortLabel={liveExecutor ? '' : topicModelBadge?.effortLabel}
        running={liveRunning}
        synced={liveSynced || !streamTopic?.sessionId}
        fallbackStartedAt={liveFallbackStart}
        showLabel={shownMessages[shownMessages.length - 1]?.role !== 'assistant'}
        sender={activeSender}
        toolDetails={toolDetails}
      >
        {live.text && (
          <AssistantMessage pending initiallyExpanded>
            <RichContent content={live.text} {...replyLocation(liveExecutor)} notify={notify} />
          </AssistantMessage>
        )}
      </LiveRunBlock>,
    )
    for (const row of echoesUnder[tailIndex] || []) chatRows.push(renderTopicMessage(row))
  }

  // On a phone the pane is as wide as the screen, so the toolbar has its final form before the pane is measured.
  const headWidth = boardWidth || (isPhone ? window.innerWidth : 0)
  const headNarrow = boardHeadNarrow(headNarrowRef.current, headWidth)
  headNarrowRef.current = headNarrow
  const headCompact = boardHeadCompact(headCompactRef.current, headWidth)
  headCompactRef.current = headCompact
  // As wide as one lane: a phone, or a desktop split dragged that narrow (#576).
  const oneLane = boardSingleLane(headWidth, isPhone)
  // There the toolbar has two-letter tabs (#472), their full names stay on the buttons.
  const headShort = oneLane && headCompact
  const boardExpanded = layoutMode === 'board'
  const splitBounds = splitChatBounds(splitSize.total)

  return (
    <div
      ref={workbenchRef}
      data-phone-panel={isPhone ? phonePanel : undefined}
      className={`ic-workbench ${layoutMode === 'board' ? 'board-only' : layoutMode === 'chat' ? 'chat-only' : 'is-split'} ${splitDragging ? 'is-resizing' : ''}`}
      style={layoutMode === 'split' ? { ...SPLIT_CSS_VARS, ...(chatWidth && { '--ic-chat-w': `${chatWidth}px` }) } : undefined}
    >
      {/* Stays mounted behind the chat, so the list keeps its scroll position. */}
      {isPhone && phoneHome}
      {/* Left/Main: Chief Conversation Stream */}
      {layoutMode !== 'board' && (
        <section
          ref={chatPaneRef}
          className={`ic-chat-pane ${dragActive ? 'is-drag-over' : ''} ${cardDragOver ? 'is-card-drag-over' : ''}`}
          aria-label={translate('workbench.leadChat')}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {dragActive && (
            <div className="ic-drop-overlay" aria-live="polite">
              <div className="ic-drop-overlay-card">
                <Upload size={26} />
                <strong>{translate('workbench.dropImagesOrDocumentsIntoThis')}</strong>
                <span className="ic-hint">{translate('workbench.attachmentHint', { size: formatAttachmentLimit() })}</span>
              </div>
            </div>
          )}
          {cardDragOver && !dragActive && (
            <div className="ic-drop-overlay is-card" aria-live="polite" data-testid="card-drop-overlay">
              <div className="ic-drop-overlay-card">
                <OrbitBoardIcon size={26} />
                <strong>{translate('workbench.dropToReferenceThisCardIn')}</strong>
                <span className="ic-hint">{translate('workbench.includeTheCardNumberAndTitle')}</span>
              </div>
            </div>
          )}
          <div className="ic-chat-header" data-testid="chat-header">
            {isPhone && phoneBack}
            <div className="ic-chat-title-wrap">
              <AgentAvatar
                agent={activeSender}
                role="chief"
                size={28}
                className="ic-chat-chief-avatar"
                testId="chat-header-chief-avatar"
              />

              {editingTitle ? (
                <input
                  className="ic-input ic-chat-title-input"
                  value={titleDraft}
                  onChange={e => setTitleDraft(e.target.value)}
                  onBlur={handleRenameTopic}
                  onCompositionStart={() => { titleComposingRef.current = true }}
                  onCompositionEnd={() => { titleComposingRef.current = false }}
                  onKeyDown={e => {
                    if (e.nativeEvent?.isComposing || titleComposingRef.current) return
                    if (e.key === 'Enter') handleRenameTopic()
                    else if (e.key === 'Escape') setEditingTitle(false)
                  }}
                  autoFocus
                />
              ) : (
                <button
                  type="button"
                  className="ic-btn ghost sm ic-chat-title-btn"
                  onClick={() => {
                    if (!activeTopic) return
                    setTitleDraft(activeTopic.title || '')
                    setEditingTitle(true)
                  }}
                  title={activeTopic?.title ? translate('workbench.rename', { title: activeTopic.title }) : translate('workbench.renameTopic')}
                >
                  <span className="ic-chat-title-text">{activeTopic?.title || translate('workbench.noTopicSelected')}</span>
                  {activeTopic && (
                    <span className="ic-chat-topic-status" title={topicStatus}>
                      {/* A phone's chat has no top bar with the live-stream dot: say here that nothing new arrives. */}
                      {streamDown && <><span className={`ic-sse-dot ${streamStatus}`} /> {streamLabel} · </>}
                      {liveRunning && <span className="ic-pulse-dot" />}
                      {activeSender?.name || translate('agents.lead')}{topicStatus && ` · ${topicStatus}`}
                    </span>
                  )}
                </button>
              )}
              {isPhone && <span className="ic-sr-only" role="status" data-testid="chat-stream-status">{streamDown ? streamLabel : ''}</span>}
            </div>

            <div className="ic-chat-header-actions">
              {activeTopic && hasBriefContent && (
                <button
                  type="button"
                  className={`ic-btn sm ${showBrief && hasBriefContent ? 'ic-btn-soft-active' : 'ghost'}`}
                  onClick={toggleBrief}
                  aria-expanded={showBrief}
                  title={translate('workbench.toggleTopicBriefBrief')}
                  data-testid="btn-toggle-brief"
                >
                  <span>{translate('workbench.brief')}</span>
                  {pending > 0 && brief.waitingOnYou && <span className="ic-brief-dot" aria-hidden="true" />}
                  {showBrief ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
              )}
              {layoutMode === 'chat' && (
                <div className="ic-tab-group" aria-label={translate('workbench.workspaceView')}>
                  <button type="button" className="ic-tab-btn" onClick={() => setLayoutMode('split')}>{translate('workbench.split')}</button>
                  <button type="button" className="ic-tab-btn" onClick={() => setLayoutMode('board')}>{translate('workbench.boardOnly')}</button>
                  <button type="button" className="ic-tab-btn active" onClick={() => setLayoutMode('chat')}>{translate('workbench.chatOnly')}</button>
                </div>
              )}
              <button
                type="button"
                className={`ic-btn icon sm ${rightHidden ? 'ic-panel-restore-btn' : 'ghost'} ic-panel-toggle-btn`}
                onClick={handleToggleRightPanel}
                title={rightHidden ? translate('workbench.showRightPanelB') : translate('workbench.hideRightPanelB')}
                aria-label={rightHidden ? translate('workbench.showRightPanel') : translate('workbench.hideRightPanel')}
                aria-expanded={!rightHidden}
                data-testid="btn-toggle-right-panel"
              >
                {rightHidden ? <PanelRightOpen size={14} aria-hidden="true" /> : <PanelRightClose size={14} aria-hidden="true" />}
                <span className="ic-sr-only">{rightHidden ? translate('workbench.showPanel') : translate('workbench.hidePanel')}</span>
              </button>
              {isPhone && phoneActions}
            </div>
          </div>

          {/* Context Threshold Warning Banner (advisory only; no auto-compaction) */}
          {activeTopic && topicContextStatus.shouldWarn && (
            <div className="ic-context-alert-banner" role="alert" data-testid="topic-context-alert">
              <AlertTriangle size={15} className="ic-context-alert-banner-icon" />
              <div className="ic-context-alert-banner-body">
                <div className="ic-context-alert-title">
                  {translate('workbench.contextUsageReached')} {topicContextStatus.percent}{translate('card.percentStart')}{topicContextStatus.usedLabel} / {topicContextStatus.windowLabel}{translate('card.threshold3')} {topicContextStatus.thresholdPercent}{translate('card.percentEnd')}
                </div>
                <div>{translate('card.sendCompactOrCompressManuallySwitch')}</div>
              </div>
            </div>
          )}

          {/* Collapsible Topic Brief Ledger (#69: one-line summary by default, capped height, per-field heads) */}
          {activeTopic && hasBriefContent && (
            <div
              className={`ic-brief-card${showBrief ? ' is-expanded' : ' is-collapsed'}`}
              data-testid="topic-brief"
              data-brief-state={showBrief ? 'expanded' : 'collapsed'}
            >
              <button
                type="button"
                className="ic-brief-head"
                onClick={toggleBrief}
                aria-expanded={showBrief}
                aria-controls="ic-brief-body"
                title={showBrief ? translate('workbench.hideTopicBriefBrief') : translate('workbench.showTopicBriefBrief')}
                data-testid="brief-summary-row"
              >
                {showBrief ? (
                  <span className="ic-brief-head-title">{translate('workbench.topicBrief')}</span>
                ) : (
                  <>
                    <span className={`ic-brief-head-label${briefSummary?.tone ? ` tone-${briefSummary.tone}` : ''}`}>
                      {briefSummary?.label}
                    </span>
                    <span className="ic-brief-head-text" data-brief-summary-key={briefSummary?.key}>
                      {briefSummary?.summary}
                    </span>
                  </>
                )}
                {!showBrief && <span className="ic-brief-head-count" title={translate('workbench.totalCharactersInBrief')}>{translate('diagnostics.total2')} {briefTotalChars(brief)} {translate('chat.chars')}</span>}
                {showBrief ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
              </button>
              {showBrief && (
                <div className="ic-brief-body" id="ic-brief-body" data-testid="brief-body">
                  {briefFieldRows.map(row => {
                    const cut = truncateBriefField(row.text)
                    const fullShown = expandedBriefFields.has(row.key)
                    return (
                      <div
                        key={row.key}
                        className={`ic-brief-field${row.tone ? ` tone-${row.tone}` : ''}`}
                        data-brief-field={row.key}
                        data-truncated={cut.truncated && !fullShown ? 'true' : 'false'}
                      >
                        <span className="ic-brief-field-label">{row.label}</span>
                        <div className="ic-brief-field-body">
                          <RichContent
                            content={cut.truncated && !fullShown ? cut.head : row.text}
                            projectId={activeTopic?.projectId || ''}
                            notify={notify}
                            className="ic-brief-md"
                          />
                          {cut.truncated && (
                            <button
                              type="button"
                              className="ic-brief-more"
                              onClick={() => toggleBriefField(row.key)}
                              aria-expanded={fullShown}
                              data-testid="brief-field-more"
                            >
                              {fullShown ? translate('common.collapse') : translate('workbench.showFullTextChars', { total: cut.total })}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Waiting Decision Card */}
          {waiting && (
            <DecisionNotice
              question={waiting}
              cards={deckCards}
              heading={translate('workbench.decisionNeeded')}
              fallbackTitle={translate('workbench.leadIsWaitingForInstructions')}
              className="ic-waiting-card"
              onOpenDeck={onOpenDeck}
              folded={waitingFolded}
              onToggleFold={toggleWaitingFold}
            />
          )}

          {/* Messages */}
          <div className="ic-chat-messages-wrap" ref={messagesWrapRef}>
          <div
            className="ic-chief-aurora"
            data-state={waiting && !isDecisionPutAside(waiting, deckCards) ? 'waiting' : (showLiveBlock ? 'running' : 'idle')}
            aria-hidden="true"
          />
          <div
            className="ic-chat-messages"
            ref={messagesRef}
            style={{ overflowAnchor: 'none' }}
            onScroll={handleMessagesScroll}
            data-testid="chat-messages"
          >
            {!activeTopic ? (
              <div className="ic-dashed-card ic-empty-state" style={{ margin: 'auto 0' }}>
                <NoTopicsIllustration size={76} />
                <div className="ic-dashed-title">{translate('workbench.selectOrCreateALeadTopic')}</div>
                <p className="ic-dashed-desc">{translate('workbench.describeYourRequestToTheLead')}</p>
                {onCreateTopic && (
                  <div className="ic-empty-actions">
                    <button type="button" className="ic-btn primary sm" onClick={onCreateTopic}>
                      <Plus size={14} />
                      {translate('app.newLeadTopic')}
                    </button>
                  </div>
                )}
              </div>
            ) : !hasHistory ? (
              <div className="ic-hero-stage" data-testid="chief-empty-hero">
                <BrandHeroIllustration size={126} boosted={composerFocused} />
                <h2 className="ic-hero-title">{WORKBENCH_SLOGAN}</h2>
                <p className="ic-hero-sub">{executorId ? translate('workbench.executorIntro', { name: executorName }) : translate('workbench.tellMeYourGoalIllCoordinate')}</p>
                {!executorId && <div className="ic-hero-starters" role="list" aria-label={translate('workbench.quickPrompts')}>
                  {[
                    [translate('workbench.checkTheRepoForCleanup'), FolderGit2],
                    [translate('workbench.investigateFailedCards'), Bug],
                    [translate('workbench.planTasksAndAcceptanceCriteria'), ListPlus],
                    [translate('workbench.summarizeUnmergedChanges'), GitCompare],
                  ].map(([prompt, Icon]) => (
                    <button
                      key={prompt}
                      type="button"
                      className="ic-hero-chip"
                      onClick={() => {
                        setInput(prompt)
                        requestAnimationFrame(() => textareaRef.current?.focus())
                      }}
                    >
                      <Icon aria-hidden="true" size={16} strokeWidth={1.7} />
                      <span>{prompt}</span>
                    </button>
                  ))}
                </div>}
                <div className="ic-hero-footnote">
                  {translate('workbench.use')} <code className="ic-md-inline-code">@Agent</code> {translate('workbench.mentions')}<code className="ic-md-inline-code">/</code> {translate('workbench.commandsAndPastedImages')}
                </div>
              </div>
            ) : (
              <ChatHistory historyRef={historyRef}>
                <OlderMessagesLoader history={history} />
                {chatRows}
              </ChatHistory>
            )}
            <div aria-hidden="true" />
          </div>
          {/* Without workbench events the session can be ahead of the history. Keep unsynced sends visible by
              the composer, even during a long reply. The first matching snapshot moves them into history. */}
          {outbox.length > 0 && (
            <div className="ic-chat-outbox" role="status">
              {outbox.map(send => renderTopicMessage(send.row, undefined, true))}
            </div>
          )}
          {activeTopic && !atBottom && (
            <button
              type="button"
              className={`ic-jump-bottom ${unread > 0 ? 'has-unread' : ''}`}
              onClick={() => resumeFollowing(followBehavior({ streaming: liveRunning }))}
              aria-label={jumpLabel(unread)}
              title={jumpLabel(unread)}
              data-testid="jump-to-bottom"
            >
              <ArrowDown size={14} strokeWidth={1.8} />
              <span>{translate('workbench.jumpToBottom')}</span>
              {unread > 0 && <span className="ic-jump-bottom-count" data-testid="jump-to-bottom-count">{unread > 99 ? '99+' : unread}</span>}
            </button>
          )}
          </div>

          {/* #130: a topic session holds an unconfirmed stop; nothing is sent until the user confirms it ended. */}
          {activeTopic?.stopUnconfirmed && (
            <div className="ic-card" data-testid="topic-stop-unconfirmed" role="status"
              style={{ borderColor: 'var(--ic-warn-border)', background: 'var(--ic-warn-soft)', margin: '0 12px 8px' }}>
              <div className="ic-between" style={{ gap: '8px', alignItems: 'flex-start', flexWrap: 'wrap' }}>
                <div className="ic-card-title" style={{ color: 'var(--ic-warn)', minWidth: 0 }}>{translate('workbench.topicStopUnconfirmedTitle')}</div>
                <button
                  type="button"
                  className="ic-btn primary sm"
                  style={{ flexShrink: 0 }}
                  data-testid="topic-confirm-stopped"
                  disabled={queueActionBusy || !activeTopic.stopUnconfirmed.acknowledgeable}
                  onClick={handleConfirmTopicStopped}
                >
                  <Check size={13} />
                  {translate('workbench.topicConfirmStopped')}
                </button>
              </div>
              <ul className="ic-hint" style={{ margin: '6px 0', paddingLeft: '18px' }}>
                {(activeTopic.stopUnconfirmed.sessions || []).flatMap(s => (s.held || []).map(h => (
                  <li key={`${s.sessionId}:${h.acpSessionId}`} data-testid="topic-stop-unconfirmed-session">
                    {translate(stopReasonKey(h.reason))}
                    {' · '}
                    {translate(s.role === 'executor' ? 'workbench.topicStopExecutor' : 'workbench.topicStopChief')}
                    {' '}
                    <span className="ic-mono" style={{ display: 'inline-block', maxWidth: '100%', overflowWrap: 'anywhere' }}>{h.acpSessionId}</span>
                  </li>
                )))}
              </ul>
              <div className="ic-hint">
                {translate(activeTopic.stopUnconfirmed.acknowledgeable ? 'workbench.topicStopUnconfirmedHint' : 'workbench.topicStopUnconfirmedPending')}
              </div>
            </div>
          )}

          {/* Serial Steering Queue Strip (height-capped, wake-collapsed, pause/resume/clear controls) */}
          {(hasQueue || (!isPhone && activeTopic?.queuePaused)) && (() => {
            const queueList = [...(Array.isArray(activeTopic.queue) ? activeTopic.queue : []), ...queueEchoes]
            const groups = orderedTopicQueue(queueList, todosById)
            const queueCount = (activeTopic.queueCount ?? queueList.length - queueEchoes.length) + queueEchoes.length
            const isPaused = Boolean(activeTopic.queuePaused)
            return (
              <div
                className={`ic-queue-strip ic-steer-queue ${isPaused ? 'is-paused' : ''}`}
                role="region"
                aria-label={translate('workbench.pendingInstructions')}
                data-testid="topic-queue-strip"
                data-queue-paused={isPaused ? 'true' : 'false'}
              >
                <div className="ic-steer-queue-head">
                  <button type="button" className="ic-steer-queue-title" aria-expanded={!queueCollapsed}
                    onClick={() => setQueueCollapsed(prev => !prev)} data-testid="toggle-queue">
                    <span className={`ic-steer-queue-dot ${isPaused ? 'is-paused' : ''}`} aria-hidden="true" />
                    {isPhone
                      ? translate('workbench.phoneQueue', { count: queueCount })
                      : <>{isPaused ? translate('workbench.paused') : translate('workbench.pending2')} <strong className="ic-mono">{queueCount}</strong></>}
                    {queueCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                  </button>
                  {liveRunning && !isPaused && (!isPhone || !queueCollapsed) && <span className="ic-hint">{translate('workbench.sentInOrderAfterThisTurn')}</span>}
                  {!liveRunning && !activeTopic.archived && (!isPhone || !queueCollapsed) && (
                    <span className="ic-steer-queue-head-acts">
                      <button
                        type="button"
                        className="ic-btn sm primary"
                        disabled={queueActionBusy || Boolean(activeTopic.stopUnconfirmed)}
                        onClick={handleResumeTopicQueue}
                        data-testid="btn-resume-topic-queue"
                      >
                        <Play size={11} />
                        <span>{queueList.length > 0 ? translate('workbench.resumeSending') : translate('workbench.resume')}</span>
                      </button>
                      {queueList.length > 0 && (
                        <button
                          type="button"
                          className="ic-btn sm ghost"
                          disabled={queueActionBusy}
                          onClick={handleClearTopicQueue}
                          data-testid="btn-clear-topic-queue"
                        >
                          <Trash2 size={11} />
                          <span>{translate('workbench.clear')}</span>
                        </button>
                      )}
                    </span>
                  )}
                </div>
                {!queueCollapsed && queueList.length > 0 && (
                  <div className="ic-steer-queue-list">
                  {groups.map(({ item, index: idx, wakes: qSum }) => !qSum ? (
                    <div key={rowIdOf(item)} className="ic-queue-item ic-steer-queue-item" data-testid={`queue-item-${item.id}`} data-sending={item.sending || item.awaitingSnapshot || undefined}>
                      {/* A new message goes behind the ones the snapshot leaves out of its list. */}
                      <span className="ic-steer-queue-index ic-mono">{idx + 1 + (queueEchoes.includes(item) ? queueCount - queueList.length : 0)}</span>
                      <span className="ic-steer-queue-text" title={item.text || translate('workbench.attachment')}>
                        {item.meta?.role === 'executor' && <span className="ic-badge">{item.meta.agentName}</span>} {item.text || translate('workbench.attachment')}
                        {Array.isArray(item.meta?.attachments) && item.meta.attachments.length > 0 && (
                          <span className="ic-badge" style={{ marginLeft: '6px' }}>
                            {item.meta.attachments.length} {translate('common.attachments')}
                          </span>
                        )}
                      </span>
                      {item.sending && sendingLabel}
                      <div className="ic-row" style={{ gap: '2px', flexShrink: 0 }}>
                        {idx > 0 && !item.sending && (
                          <button
                            type="button"
                            className="ic-btn icon sm ghost"
                            title={translate('workbench.moveToFront')}
                            aria-label={translate('workbench.moveToFront')}
                            onClick={() => handlePromoteQueue(item.id)}
                          >
                            <ArrowUpToLine size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="ic-btn icon sm ghost"
                          title={translate('workbench.withdrawQueuedMessage')}
                          aria-label={translate('workbench.withdrawQueuedMessage')}
                          onClick={() => handleCancelQueue(item)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div key={item.id} className="ic-steer-queue-wake-group" data-testid="queue-wake-summary">
                      <div className="ic-queue-item ic-steer-queue-item is-wake">
                        <span className="ic-steer-queue-index ic-mono">{idx + 1}</span>
                        <Bell size={12} className="ic-steer-queue-wake-icon" aria-hidden="true" />
                        <span className="ic-steer-queue-text" title={qSum.collapsedWakeLabel}>
                          {qSum.collapsedWakeLabel}
                        </span>
                        {qSum.wakeItems.length > 1 && (
                          <button
                            type="button"
                            className="ic-btn sm ghost"
                            aria-expanded={expandedWakes === item.id}
                            onClick={() => setExpandedWakes(v => v === item.id ? '' : item.id)}
                            data-testid="btn-toggle-queue-wakes"
                          >
                            {expandedWakes === item.id ? translate('common.collapse') : translate('workbench.expand', { count: qSum.wakeItems.length })}
                          </button>
                        )}
                        {qSum.wakeItems.length === 1 && (
                          <button
                            type="button"
                            className="ic-btn icon sm ghost"
                            title={translate('workbench.dismissReminder')}
                            aria-label={translate('workbench.dismissReminder')}
                            onClick={() => handleCancelQueue(qSum.wakeItems[0].item)}
                          >
                            <X size={12} />
                          </button>
                        )}
                      </div>
                      {expandedWakes === item.id && qSum.wakeItems.length > 1 && qSum.wakeItems.map(({ item, summary }) => (
                        <div key={item.id} className="ic-queue-item ic-steer-queue-item is-wake-sub" data-testid={`queue-item-${item.id}`}>
                          <span className="ic-steer-queue-text" title={summary.text}>{summary.text}</span>
                          <button
                            type="button"
                            className="ic-btn icon sm ghost"
                            title={translate('workbench.dismissReminder')}
                            aria-label={translate('workbench.dismissReminder')}
                            onClick={() => handleCancelQueue(item)}
                          >
                            <X size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  ))}
                  {queueCount > queueList.length && <span className="ic-hint">{translate('workbench.plus')} {queueCount - queueList.length} {translate('workbench.moreShownAsEarlierMessagesAre')}</span>}
                  </div>
                )}
              </div>
            )
          })()}

          {/* #59: archived topic → say up front that sending restores it (the kernel does so, audited). */}
          {activeTopic?.archived && (
            <div className="ic-archived-composer-note" role="note" data-testid="archived-composer-note">
              <Archive size={13} aria-hidden="true" />
              <span>{translate('workbench.sendingAMessageRestoresThisArchived')}</span>
            </div>
          )}

          {/* Composer */}
          <form className="ic-composer" ref={composerFormRef} onSubmit={handleSend}>
            {!isPhone && activeTopic && (
              <PaneResizeHandle
                orientation="horizontal"
                className="ic-composer-resize"
                testId="composer-resize-handle"
                label={translate('paneResize.composerLabel')}
                title={translate('paneResize.composerTitle')}
                valueNow={composerHeight || undefined}
                valueMin={composerHeightBounds().min}
                valueMax={composerHeightBounds({ viewportHeight: window.innerHeight, availableHeight: composerAvailableHeight }).max}
                sign={-1}
                getStart={() => textareaRef.current?.getBoundingClientRect().height || 44}
                clamp={h => clampComposerHeight(h, {
                  viewportHeight: window.innerHeight,
                  availableHeight: measureComposerBudget() ?? composerAvailableHeight,
                })}
                onPreview={h => {
                  const box = composerBoxRef.current
                  if (!box) return
                  // Auto-grow leaves an inline height on a typed draft that would beat the CSS variable and freeze
                  // the drag: park it for the gesture and put it back if the press turns out to be a plain click.
                  const ta = textareaRef.current
                  if (composerDragInlineRef.current === null) {
                    composerDragInlineRef.current = {
                      height: ta?.style.height || '',
                      manual: box.classList.contains('has-manual-height'),
                      value: box.style.getPropertyValue('--ic-composer-h'),
                    }
                  }
                  if (ta) ta.style.height = ''
                  box.classList.add('has-manual-height')
                  box.style.setProperty('--ic-composer-h', `${h}px`)
                }}
                onCommit={h => {
                  composerDragInlineRef.current = null
                  if (composerExpanded) setComposerExpanded(false)
                  setComposerHeightPref(writeComposerHeight(h))
                }}
                onCancel={() => {
                  const saved = composerDragInlineRef.current
                  composerDragInlineRef.current = null
                  const box = composerBoxRef.current
                  if (!saved || !box) return
                  if (!saved.manual) box.classList.remove('has-manual-height')
                  if (saved.value) box.style.setProperty('--ic-composer-h', saved.value)
                  else box.style.removeProperty('--ic-composer-h')
                  if (textareaRef.current) textareaRef.current.style.height = saved.height
                }}
                onReset={() => {
                  composerDragInlineRef.current = null
                  composerBoxRef.current?.classList.remove('has-manual-height')
                  composerBoxRef.current?.style.removeProperty('--ic-composer-h')
                  setComposerHeightPref(writeComposerHeight(null))
                }}
                onDragChange={setComposerDragging}
              />
            )}
            {(filteredAgents.length > 0 || filteredCommands.length > 0) && (
              <div className="ic-composer-hints">
                {filteredAgents.map(a => (
                  <button
                    key={a.id}
                    type="button"
                    className="ic-nav-item"
                    onClick={() => {
                      setInput(prev => prev.replace(/@([^\s@]*)$/, `@${a.name} `))
                    }}
                  >
                    <span className="ic-nav-item-left">
                      <AgentAvatar agent={a} size={20} testId={`mention-avatar-${a.id}`} />
                      <span>@{a.name}</span>
                    </span>
                    <span className="ic-hint">{roleName(a) || formatHarnessLabel(a.harness)}</span>
                  </button>
                ))}
                {filteredCommands.map(c => (
                  <button
                    key={c.cmd}
                    type="button"
                    className="ic-nav-item"
                    onClick={() => setInput(c.cmd)}
                  >
                    <span className="ic-mono" style={{ fontWeight: 600 }}>{c.cmd}</span>
                    <span className="ic-hint">{c.desc}</span>
                  </button>
                ))}
              </div>
            )}

            {referencedCards.length > 0 && (
              <div className="ic-ref-card-tray" aria-label={translate('workbench.referencedCards')} data-testid="composer-ref-cards">
                {referencedCards.map(c => (
                  <span key={c.id} className="ic-ref-card-chip" data-testid={`composer-ref-card-${c.id}`}>
                    <OrbitBoardIcon size={12} aria-hidden="true" />
                    <span className="ic-mono">{c.number ? `#${c.number}` : c.id}</span>
                    <span className="ic-ref-card-chip-title" title={c.title}>{c.title}</span>
                    <button
                      type="button"
                      className="ic-ref-card-chip-x"
                      aria-label={translate('workbench.removeReferenceTo', { value: c.number ? `#${c.number}` : c.title })}
                      onClick={() => setReferencedCards(prev => prev.filter(x => x.id !== c.id))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {pendingAttachments.length > 0 && (
              <div className="ic-attach-tray" aria-label={translate('workbench.pendingAttachments')}>
                {pendingAttachments.map(item => {
                  const isDoc = item.kind === 'document'
                  const thumbSrc = isDoc ? '' : (item.attachment?.url || item.previewUrl)
                  const docInfo = isDoc ? attachmentTypeInfo({ originalName: item.name, mime: item.attachment?.mime }) : null
                  const dims = item.attachment?.width && item.attachment?.height
                    ? `${item.attachment.width}×${item.attachment.height}`
                    : ''
                  return (
                    <div key={item.localId} className={`ic-attach-chip ${item.status}`}>
                      {thumbSrc && (
                        <button
                          type="button"
                          className="ic-attach-thumb-btn"
                          title={translate('workbench.previewFullSize')}
                          onClick={() => setPreviewAttachment({
                            src: thumbSrc,
                            alt: item.attachment?.originalName || item.name,
                            metaText: [dims, formatFileSize(item.attachment?.size || item.size)].filter(Boolean).join(' · '),
                            mime: item.attachment?.mime || item.mime || item.file?.type || '',
                          })}
                        >
                          <img src={thumbSrc} alt={item.name} className="ic-attach-thumb" />
                        </button>
                      )}
                      {isDoc && (
                        <span className="ic-attach-doc-icon" aria-hidden="true">
                          <AttachmentTypeIcon icon={docInfo.icon} size={18} />
                        </span>
                      )}
                      <div className="ic-attach-info">
                        <span className="ic-attach-name" title={item.name}>{item.attachment?.originalName || item.name}</span>
                        {item.status === 'uploading' ? (
                          <div className="ic-attach-progress-wrap">
                            <div className="ic-attach-progress">
                              <div className="ic-attach-progress-fill" style={{ width: `${item.progress}%` }} />
                            </div>
                            <span className="ic-hint ic-mono">{item.progress}%</span>
                          </div>
                        ) : (
                          <span className="ic-attach-meta">
                            <span className="ic-hint ic-mono">
                              {[isDoc ? docInfo.label : dims, formatFileSize(item.attachment?.size || item.size)].filter(Boolean).join(' · ')}
                            </span>
                            {item.deduplicated && <span className="ic-badge">{translate('workbench.reused')}</span>}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="ic-btn icon sm ghost"
                        title={item.status === 'uploading' ? translate('workbench.cancelUpload') : translate('workbench.removeAttachment')}
                        aria-label={item.status === 'uploading' ? translate('workbench.cancelUpload') : translate('workbench.removeAttachment')}
                        onClick={() => removePendingAttachment(item.localId)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  )
                })}
              </div>
            )}

            <ComposerBody
              compact={isPhone && !optionsOpen}
              draft={input}
              ref={composerBoxRef}
              className={`ic-composer-box ${!activeTopic ? 'is-disabled' : ''} ${composerExpanded ? 'is-expanded' : ''}${optionsOpen ? ' has-options' : ''}${composerHeight || composerDragging ? ' has-manual-height' : ''}${composerDragging ? ' is-resizing' : ''}`}
              style={composerHeight ? { '--ic-composer-h': `${composerHeight}px` } : undefined}
              data-expanded={composerExpanded ? 'true' : 'false'}
              data-testid="chat-composer-box"
            >
              {effortMenu && activeTopic && !executorId && effortChoices && (
                <div
                  ref={effortMenuRef}
                  className="ic-field ic-composer-effort"
                  id="composer-effort-menu"
                  role="group"
                  aria-label={translate('workbench.changeReasoningEffort')}
                  data-testid="composer-effort-menu"
                  data-presence="open"
                >
                  <EffortSlider
                    key={JSON.stringify([modelTopicId, effortChoices.harness, effortChoices.provider, effortChoices.targetModel])}
                    id="composer-effort-slider"
                    testId="composer-effort-slider"
                    label={translate('agents.reasoningEffort')}
                    options={effortChoices.levels}
                    value={effortChoices.currentEffort}
                    disabled={Boolean(modelSwitchBusy)}
                    onCommit={handleSelectEffort}
                  />
                  {effortChoices.levels.length === 1 && <div className="ic-hint">{translate('models.effortUnreported')}</div>}
                  {!effortChoices.levels.some(lv => lv.value === effortChoices.currentEffort) && (
                    <UnlistedEffort
                      effort={formatEffortLabel(effortChoices.currentEffort)}
                      disabled={Boolean(modelSwitchBusy)}
                      onReset={() => handleSelectEffort('')}
                    />
                  )}
                </div>
              )}
              {(activeTopic || isPhone) && (
                <div className="ic-composer-top" data-testid="chat-composer-top">
                  {isPhone && (
                    <IconButton
                      className={`ic-composer-tool-btn ic-composer-options${optionsOpen ? ' is-active' : ''}`}
                      disabled={!activeTopic}
                      aria-expanded={optionsOpen}
                      label={translate('workbench.composerOptions')}
                      title={translate('workbench.composerOptions')}
                      data-testid="composer-options"
                      onClick={() => {
                        if (optionsOpen) closePhoneOptions()
                        else setPhoneOptions(true)
                      }}
                      icon={<SlidersHorizontal size={18} />}
                    />
                  )}
                  {activeTopic && (
                    <ExecutorPicker
                      key={activeTopic.id}
                      value={executorId}
                      label={executorName}
                      chief={chiefAgent}
                      chiefName={chiefName}
                      leadModel={modelCapsuleLabel}
                      leadHarness={topicModelView.currentConfig?.harness}
                      agents={agents.filter(agent => !isChiefExecutorOption(agent))}
                      phone={isPhone}
                      visible={!isPhone || (optionsOpen && phonePanel === 'chat')}
                      disabled={switchingExecutor || sending}
                      onOpen={() => { setModelPicker(false); setEffortMenu(false); setCtxPanel(null) }}
                      onPick={changeExecutor}
                    >
                      <select
                        aria-label={translate('workbench.executor')}
                        data-testid="topic-executor"
                        value={executorId}
                        disabled={switchingExecutor || sending}
                        onChange={e => changeExecutor(e.target.value)}
                      >
                        <option value="">{chiefName}</option>
                        {/* A stale value (the chief itself, or a deleted agent) keeps a disabled placeholder so React does not
                            silently show the first option as selected; picking the first option really switches back to ''. */}
                        {executorId && (!selectedExecutor || isChiefExecutorOption(selectedExecutor)) && (
                          <option disabled value={executorId}>
                            {selectedExecutor ? translate('workbench.executorChiefInvalid', { name: selectedExecutor.name || executorId }) : executorId}
                          </option>
                        )}
                        {agents.map(agent => isChiefExecutorOption(agent) ? null : (
                          <option key={agent.id} value={agent.id}>{agent.name} · {agent.harness}</option>
                        ))}
                      </select>
                    </ExecutorPicker>
                  )}
                  {activeTopic && !executorId && (modelCapsuleLabel || chiefAgent) && (
                    <button
                      type="button"
                      ref={modelButtonRef}
                      className={`ic-composer-capsule ic-composer-model ic-model-capsule-btn ${topicModelBadge?.unsupported ? 'is-warn' : ''}${modelPicker ? ' is-open' : ''}${pendingShort ? ' is-pending' : ''}`}
                      title={modelButtonTitle}
                      aria-haspopup="dialog"
                      aria-expanded={Boolean(modelPicker)}
                      aria-label={translate('workbench.currentModelClickToChange', { modelCapsuleLabel: modelCapsuleLabel || translate('workbench.defaultModel'), second: topicModelBadge?.unsupported ? translate('workbench.notApplied') : '', third: pendingShort ? translate('workbench.nextTurn2', { pendingShort }) : '' })}
                      onClick={toggleModelPicker}
                      data-testid="topic-model-capsule"
                    >
                      {topicModelView.currentConfig?.harness && (
                        <span className="ic-composer-model-logo" aria-hidden="true">
                          <EngineLogo harnessId={topicModelView.currentConfig.harness} size={16} testId="composer-model-logo" />
                        </span>
                      )}
                      {activeHarnessState && (
                        <span
                          className={`ic-engine-dot is-${activeHarnessState}${activeHarnessEntry?.status?.probing ? ' is-probing' : ''}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="ic-badge-ellipsis">
                        {modelCapsuleLabel || translate('workbench.defaultModel')}
                        {topicModelBadge?.unsupported ? translate('workbench.notApplied2') : ''}
                      </span>
                      {pendingShort && <span className="ic-model-capsule-next" data-testid="topic-model-next">→ {pendingShort}</span>}
                      <ChevronDown size={11} className="ic-model-capsule-caret" aria-hidden="true" />
                    </button>
                  )}
                  {activeTopic && !executorId && effortChoices && (() => {
                    const fullText = formatEffortLabel(effortChoices.currentEffort)
                    return (
                      <button
                        type="button"
                        ref={effortButtonRef}
                        disabled={Boolean(modelSwitchBusy)}
                        className={`ic-composer-capsule ic-effort-pill${effortMenu ? ' is-open' : ''}`}
                        aria-controls={effortMenu ? 'composer-effort-menu' : undefined}
                        aria-expanded={Boolean(effortMenu)}
                        aria-label={translate('workbench.reasoningClickToChange', { fullText })}
                        title={translate('workbench.reasoningClickToChange2', { fullText })}
                        onClick={toggleEffortMenu}
                        data-testid="composer-effort-btn"
                      >
                        <EffortMeter options={effortChoices.levels} value={effortChoices.currentEffort} />
                        <span className="ic-badge-ellipsis">{fullText}</span>
                        <ChevronDown size={10} className="ic-model-capsule-caret" aria-hidden="true" />
                      </button>
                    )
                  })()}
                  {activeTopic && (
                    <IconButton
                      className={`ic-composer-tool-btn ic-composer-expand-btn ${composerExpanded ? 'is-active' : ''}`}
                      title={composerExpanded ? translate('workbench.collapseEditorEOrEsc') : translate('workbench.expandEditorForLongerMessagesE')}
                      label={composerExpanded ? translate('workbench.collapseEditor') : translate('workbench.expandEditor')}
                      aria-expanded={composerExpanded}
                      aria-keyshortcuts="Meta+Shift+E Control+Shift+E"
                      data-testid="btn-composer-expand"
                      onClick={toggleComposerExpanded}
                      icon={composerExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                    />
                  )}
                </div>
              )}
              {optionsOpen && activeTopic?.queuePaused && !hasQueue && !liveRunning && !activeTopic.archived && (
                <button type="button" className="ic-btn sm" disabled={queueActionBusy}
                  onClick={handleResumeTopicQueue} data-testid="btn-resume-topic-queue">
                  <Play size={12} />{translate('workbench.resume')}
                </button>
              )}
              {composerExpanded && activeTopic && (
                <div className="ic-composer-expand-strip" data-testid="composer-expand">
                  <span className="ic-composer-expand-hint ic-composer-expand-hint--desktop">
                    {liveRunning ? translate('workbench.queueShortcut') : translate('workbench.sendShortcut')}
                  </span>
                  <span className="ic-composer-expand-hint ic-composer-expand-hint--mobile">
                    {translate('workbench.expandedEnterForNewline')}
                  </span>
                  <span className="ic-composer-expand-count ic-mono" data-testid="composer-expand-count">
                    {input.length} {translate('chat.chars')}
                  </span>
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept={ATTACHMENT_ACCEPT}
                multiple
                style={{ display: 'none' }}
                onChange={e => {
                  const files = e.target.files
                  if (files && files.length > 0) enqueueImageFiles(files)
                  e.target.value = ''
                }}
              />
              <textarea
                ref={textareaRef}
                className="ic-composer-textarea"
                style={optionsOpen && composerAvailableHeight ? { maxHeight: composerAvailableHeight } : undefined}
                rows={composerExpanded ? 10 : 2}
                value={input}
                onChange={e => setInput(e.target.value)}
                onFocus={() => setComposerFocused(true)}
                onBlur={e => {
                  setComposerFocused(false)
                  if (optionsOpen && !e.relatedTarget && !phonePressRef.current) {
                    requestAnimationFrame(() => {
                      if (document.activeElement?.closest(
                        '.ic-composer, .ic-quota-strip, [data-testid=model-picker], [data-testid=composer-effort-menu], [data-testid=ctx-panel]'
                      )) return
                      closePhoneOptions()
                    })
                  }
                }}
                onPaste={handlePaste}
                onCompositionStart={() => { composingRef.current = true }}
                onCompositionEnd={() => { composingRef.current = false }}
                onKeyDown={e => {
                  if (e.nativeEvent?.isComposing || composingRef.current || e.nativeEvent?.keyCode === 229) return
                  if (e.key === 'Escape') {
                    if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return
                    if (hasComposerHints) {
                      e.preventDefault()
                      e.stopPropagation()
                      setHintsDismissedInput(input)
                      return
                    }
                    if (composerExpanded) {
                      e.preventDefault()
                      e.stopPropagation()
                      closeComposerExpanded()
                      return
                    }
                  }
                  if (composerExpanded) {
                    if (matchesExpandedSendKey(e)) {
                      e.preventDefault()
                      if (!liveRunning && !switchingExecutor && !sending && !compactState.busy && uploadingCount === 0 && activeTopic && (input.trim() || readyAttachments.length > 0 || referencedCards.length > 0)) {
                        pulseSendButton()
                      }
                      handleSend()
                    }
                    return
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    if (!liveRunning && !switchingExecutor && !sending && !compactState.busy && uploadingCount === 0 && activeTopic && (input.trim() || readyAttachments.length > 0 || referencedCards.length > 0)) {
                      pulseSendButton()
                    }
                    handleSend()
                  }
                }}
                placeholder={activeTopic
                  ? executorId ? translate('workbench.messageExecutor', { name: executorName })
                    : (isPhone && !optionsOpen ? phonePlaceholder
                    : composerExpanded ? translate('workbench.writeYourInstructionsThenClickSend')
                      : activeTopic.queuePaused ? translate('workbench.queuePausedNewInstructionsGoTo')
                        : liveRunning ? translate('workbench.addInstructionsToSendAfterThis')
                          : translate('composer.placeholder'))
                  : translate('workbench.createOrSelectATopicFirst')}
                aria-label={translate('workbench.messageExecutor', { name: executorName })}
                disabled={!activeTopic}
                data-testid="chat-composer-input"
              />
              <div className={`ic-composer-bar ${showQueueSend ? 'is-running' : ''}`} data-testid="chat-composer-bar">
                <div className="ic-composer-tools">
                  <IconButton
                    className="ic-composer-tool-btn"
                    title={translate('workbench.uploadImagesOrDocumentsPasteScreenshots', { size: formatAttachmentLimit() })}
                    label={translate('workbench.uploadAttachment')}
                    data-testid="btn-chat-upload"
                    disabled={!activeTopic}
                    onClick={() => fileInputRef.current?.click()}
                    icon={<ImagePlus size={16} />}
                  />
                  <IconButton
                    className={`ic-composer-tool-btn ic-composer-mention ${mentionMatch ? 'is-active' : ''}`}
                    title={translate('workbench.mentionAgent')}
                    label={translate('workbench.mentionAgent')}
                    data-testid="btn-chat-mention"
                    disabled={!activeTopic}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => { setHintsDismissedInput(''); handleTriggerMention() }}
                    icon={<AtSign size={15} />}
                  />
                  <span className="ic-composer-break" aria-hidden="true" />
                  <button
                    type="button"
                    className={`ic-auto-pill ${activeTopic?.autopilot ? 'is-on' : ''}`}
                    onClick={handleToggleAutopilot}
                    disabled={!activeTopic}
                    aria-pressed={Boolean(activeTopic?.autopilot)}
                    title={activeTopic?.autopilot ? translate('workbench.autoOnWakeTheLeadWhen') : translate('workbench.autoOffAdvanceManuallyAutopilotTo')}
                    data-testid="btn-toggle-auto"
                  >
                    <span>{activeTopic?.autopilot ? translate('workbench.autoOn') : translate('workbench.autoOff')}</span>
                  </button>
                  {activeTopic && !executorId && (
                    <div className="ic-composer-meta">
                      <button
                        type="button"
                        ref={ctxButtonRef}
                        className={`ic-composer-capsule ic-composer-ctx ic-ctx-ring-btn ${ringModel.warn ? 'is-warn' : ''}${ctxPanel ? ' is-open' : ''}`}
                        data-testid="topic-context-window"
                        data-ctx-mode="ring"
                        data-ring-mode={ringModel.mode}
                        data-ring-warn={ringModel.warn ? 'true' : 'false'}
                        title={ringModel.title || composerContextInfo.title}
                        aria-label={ringModel.title || composerContextInfo.title || translate('workbench.contextDetails')}
                        aria-haspopup="dialog"
                        aria-expanded={Boolean(ctxPanel)}
                        onClick={toggleCtxPanel}
                      >
                        <ContextRing model={ringModel} />
                      </button>
                    </div>
                  )}
                </div>

                <div className="ic-composer-actions">
                  {liveRunning ? (
                    <>
                      {showQueueSend && (
                        <button
                          type="submit"
                          className="ic-btn sm ic-queue-send-btn"
                          aria-label={translate('workbench.queue')}
                          disabled={switchingExecutor || sending || uploadingCount > 0}
                          title={translate('workbench.addToTheQueueToRun')}
                          data-testid="btn-queue-send-chat"
                        >
                          <ListPlus size={13} />
                          <span>{translate('workbench.queue')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="ic-btn danger sm"
                        aria-label={stopping ? translate('workbench.stopping') : translate('workbench.stop')}
                        disabled={stopping}
                        onClick={handleStopRun}
                        title={translate('workbench.stopCurrentRunStop')}
                        data-testid="btn-stop-chat"
                      >
                        {stopping ? <LoaderCircle size={12} className="ic-spin" /> : <Square size={12} />}
                        <span>{stopping ? translate('workbench.stopping') : translate('workbench.stop')}</span>
                      </button>
                    </>
                  ) : (() => {
                    const sendReady = Boolean(activeTopic && (input.trim() || readyAttachments.length > 0 || referencedCards.length > 0))
                    const sendDisabled = switchingExecutor || sending || compactState.busy || uploadingCount > 0 || !sendReady
                    const pressCls = sendPress === 'pressing'
                      ? ' is-pressing'
                      : sendPress === 'rebounding'
                        ? ' is-rebounding'
                        : ''
                    const pressDataState = sendPress !== 'idle' ? sendPress : (sendDisabled ? 'disabled' : 'idle')
                    return (
                      <button
                        type="submit"
                        className={`ic-send-btn ${sendReady ? 'is-ready' : ''}${pressCls}`}
                        aria-busy={sending}
                        disabled={sendDisabled}
                        aria-label={translate('workbench.send')}
                        title={executorId ? translate('workbench.messageExecutor', { name: executorName }) : translate('workbench.sendToLeadEnter')}
                        data-testid="btn-send-chat"
                        data-press-state={pressDataState}
                        onPointerDown={() => {
                          if (sendDisabled) return
                          clearSendPressTimer()
                          setSendPressMode('pressing')
                        }}
                        onPointerUp={() => {
                          if (sendPressRef.current === 'pressing') triggerSendRebound()
                        }}
                        onPointerCancel={() => {
                          if (sendPressRef.current === 'pressing' && !sendPressTimerRef.current) setSendPressMode('idle')
                        }}
                        onPointerLeave={() => {
                          if (sendPressRef.current === 'pressing' && !sendPressTimerRef.current) setSendPressMode('idle')
                        }}
                        onKeyDown={ev => {
                          if (sendDisabled || ev.repeat || ev.nativeEvent?.isComposing) return
                          if (ev.key === ' ' || ev.key === 'Enter') {
                            clearSendPressTimer()
                            setSendPressMode('pressing')
                          }
                        }}
                        onKeyUp={ev => {
                          if ((ev.key === ' ' || ev.key === 'Enter') && sendPressRef.current === 'pressing') {
                            triggerSendRebound()
                          }
                        }}
                        onBlur={() => {
                          if (sendPressRef.current === 'pressing' && !sendPressTimerRef.current) setSendPressMode('idle')
                        }}
                      >
                        <span className="ic-send-btn-glyph" aria-hidden="true">
                          {sending ? <LoaderCircle size={15} className="ic-spin" /> : <SendLaunchIcon size={15} />}
                        </span>
                      </button>
                    )
                  })()}
                </div>
              </div>
            </ComposerBody>
          </form>
          {modelPickerPresence.mounted && activeTopic && chiefAgent && (
            <ModelPicker
              overlayRef={modelPickerRef}
              agent={chiefAgent}
              activeConfigId={pickerCurrentConfigId}
              pendingConfigId={pendingSelection?.configId || ''}
              harnesses={availableHarnesses}
              catalogModels={modelCatalog?.models || []}
              refreshing={catalogRefreshing}
              onRefresh={handleRefreshCatalog}
              running={liveRunning}
              unsupported={topicModelBadge?.unsupported ? { reason: kernelText(topicModelBadge.reason) || '' } : null}
              busyId={modelSwitchBusy}
              onSelect={handleSelectModel}
              onClose={closeModelPicker}
              closing={modelPickerPresence.closing}
              onAnimationEnd={modelPickerPresence.onAnimationEnd}
            />
          )}
          {ctxPanelPresence.mounted && shownCtxPanel && activeTopic && (
            <div
              ref={ctxPanelRef}
              className={`ic-ctx-panel${ctxPanelPresence.closing ? ' is-closing' : ''}`}
              role="dialog"
              aria-label={translate('workbench.contextCompaction')}
              data-testid="ctx-panel"
              data-presence={ctxPanelPresence.closing ? 'closing' : 'open'}
              inert={ctxPanelPresence.closing ? true : undefined}
              onAnimationEnd={ctxPanelPresence.onAnimationEnd}
              style={{ left: `${shownCtxPanel.left}px`, bottom: `${shownCtxPanel.bottom}px`, width: `${shownCtxPanel.width}px`, maxHeight: `${shownCtxPanel.maxHeight}px` }}
            >
              <div className="ic-ctx-panel-head">
                <ContextRing model={ringModel} size={44} stroke={5} />
                <div className="ic-ctx-panel-head-text">
                  <div className={`ic-ctx-panel-pct${ringModel.warn ? ' is-warn' : ''}`} data-testid="ctx-panel-percent">
                    {ringModel.mode === 'used' ? ringModel.percentText : ringModel.mode === 'window' ? translate('workbench.usageUnknown') : translate('workbench.windowUnknown')}
                  </div>
                  <div className="ic-hint">
                    {ringModel.mode === 'used'
                      ? (ringModel.warn ? translate('workbench.thresholdReachedConsiderCompacting', { thresholdPercent: ringModel.thresholdPercent }) : translate('workbench.threshold', { thresholdPercent: ringModel.thresholdPercent }))
                      : translate('workbench.waitingForEngineUsage')}
                  </div>
                </div>
                <button type="button" className="ic-btn icon sm ghost" onClick={closeCtxPanel} aria-label={translate('common.close')} title={translate('models.closeEsc')}>
                  <X size={13} />
                </button>
              </div>
              <dl className="ic-ctx-panel-rows" data-testid="ctx-panel-rows">
                <div><dt>{translate('common.window')}</dt><dd>{topicContextStatus.known ? `${Number(topicContextStatus.contextWindow).toLocaleString()} tokens` : translate('common.unknown')}</dd></div>
                <div><dt>{translate('workbench.used')}</dt><dd>{topicContextStatus.known && topicContextStatus.contextUsed != null ? translate('workbench.tokens', { first: Number(topicContextStatus.contextUsed).toLocaleString(), percent: topicContextStatus.percent }) : translate('common.unknown')}</dd></div>
                <div><dt>{translate('workbench.warningThreshold')}</dt><dd>{ringModel.thresholdPercent}%</dd></div>
                <div><dt>{translate('workbench.currentModel')}</dt><dd className="ic-ctx-panel-model" title={topicModelBadge?.fullModel || ''}>{topicModelBadge?.fullModel || modelCapsuleLabel || translate('workbench.defaultModel')}</dd></div>
                <div><dt>{translate('workbench.reasoningEffort')}</dt><dd>{topicModelBadge?.effortLabel || formatEffortLabel('')}</dd></div>
                <div><dt>{translate('guide.engine')}</dt><dd>{compactInfoReady ? `${compactInfo.harness || compactInfo.engine || '—'}${compactInfo.supported ? '' : translate('workbench.unavailable')}` : translate('harnessMatrix.checking')}</dd></div>
                {lastCompaction?.at ? (
                  <div><dt>{translate('workbench.lastCompaction')}</dt><dd>{formatShanghaiTime(lastCompaction.at)} · {formatDuration(lastCompaction.durationMs) || '—'}</dd></div>
                ) : null}
              </dl>
              {compactState.result && (
                <div className="ic-ctx-panel-result" role="status" data-testid="ctx-compact-result">
                  {summarizeCompactResult(compactState.result)}
                </div>
              )}
              {compactState.error && (
                <div className="ic-ctx-panel-error" role="alert" data-testid="ctx-compact-error" data-code={compactState.error.code}>
                  <strong>{compactState.error.headline}</strong>
                  <span>{compactState.error.detail}</span>
                  {compactState.error.code && <span className="ic-mono ic-hint">{compactState.error.code}</span>}
                </div>
              )}
              {compactDisabledReason && !compactState.busy && (
                <div className="ic-hint ic-ctx-panel-reason" data-testid="ctx-compact-reason">{compactDisabledReason}</div>
              )}
              <div className="ic-ctx-panel-actions">
                <button
                  type="button"
                  className={`ic-btn sm ${ringModel.warn ? 'primary' : ''}`}
                  onClick={handleCompact}
                  disabled={Boolean(compactDisabledReason) || compactState.busy}
                  title={compactDisabledReason || translate('workbench.sendToSummarizeHistoryUpTo', { first: compactInfoReady && compactInfo.engine === 'hermes' ? '/compress' : '/compact', compactMsText })}
                  data-testid="btn-compact-now"
                >
                  {compactState.busy ? <LoaderCircle size={13} className="ic-spin" aria-hidden="true" /> : null}
                  <span>{compactState.busy ? translate('workbench.compacting', { compactElapsed }) : translate('workbench.compactNow')}</span>
                </button>
                {onCreateTopic && (
                  <button
                    type="button"
                    className="ic-btn sm ghost"
                    onClick={() => { setCtxPanel(null); onCreateTopic() }}
                    title={translate('workbench.startAFreshSessionWithEmpty')}
                    data-testid="btn-ctx-new-topic"
                  >
                    <MessageSquarePlus size={13} aria-hidden="true" />
                    <span>{translate('workbench.newTopic')}</span>
                  </button>
                )}
              </div>
            </div>
          )}
          <ImageLightbox
            open={Boolean(previewAttachment)}
            src={previewAttachment?.src || ''}
            alt={previewAttachment?.alt || ''}
            metaText={previewAttachment?.metaText || ''}
            mime={previewAttachment?.mime || ''}
            onClose={() => setPreviewAttachment(null)}
            notify={notify}
          />
        </section>
      )}

      {layoutMode === 'split' && (
        <div
          className="ic-split-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={translate('workbench.resizeChatAndBoard')}
          aria-valuemin={splitBounds.min}
          aria-valuemax={splitSize.total ? splitBounds.max : undefined}
          aria-valuenow={splitSize.chat || undefined}
          tabIndex={0}
          title={translate('workbench.dragToResizeChatAndBoard')}
          onPointerDown={startSplitResize}
          onDoubleClick={() => commitChatWidth(null)}
          onKeyDown={handleSplitKeyDown}
          data-testid="workbench-split-handle"
        />
      )}

      {/* Right Pane: 4-Column Kanban / Archive / Read-Only Repo Browser */}
      {layoutMode !== 'chat' && (
        <section
          ref={setBoardPaneEl}
          id={BOARD_PANE_ID}
          tabIndex={-1}
          className={`ic-board-pane ${headCompact ? 'is-compact' : ''} ${headNarrow ? 'is-narrow' : ''} ${oneLane ? 'is-one-lane' : ''}`}
          aria-label={translate('workbench.boardRepository')}
          data-board-width={boardWidth}
        >
          <div className="ic-subtabs">
            <div className="ic-tab-group">
              <BoardSummaryTab
                active={rightTab === 'board'}
                onSelect={() => setRightTab('board')}
                title={translate('workbench.boardOfDone', { done: progress.done, total: progress.total })}
                tapMode={isPhone || !hasHover}
                short={headShort}
                state={state}
                projectId={boardProjectId}
                todos={visibleTodos}
                progress={progress}
                filtered={boardFiltered}
                cards={deckCards}
              >
                <OrbitBoardIcon size={14} />
                <span>{translate('workbench.board')}</span>
                <ProgressRing done={progress.done} total={progress.total} counts={ringCounts} size={14} />
              </BoardSummaryTab>
              <button
                type="button"
                className={`ic-tab-btn ${rightTab === 'archived' ? 'active' : ''}`}
                onClick={() => setRightTab('archived')}
                title={headShort ? translate('common.archived') : undefined}
                aria-label={headShort ? translate('common.archived') : undefined}
              >
                <Archive size={14} />
                {headShort ? <span>{translate('workbench.archiveShort')}</span> : translate('common.archived')}
              </button>
              <button
                type="button"
                className={`ic-tab-btn ${rightTab === 'repo' ? 'active' : ''}`}
                onClick={() => setRightTab('repo')}
                title={headShort ? translate('workbench.repositoryReadOnly') : undefined}
                aria-label={headShort ? translate('workbench.repositoryReadOnly') : undefined}
              >
                <FolderGit2 size={14} />
                {headShort ? <span>{translate('workbench.repoShort')}</span> : translate('workbench.repositoryReadOnly')}
              </button>
            </div>

            <div className="ic-subtabs-actions">
              {rightTab === 'board' && (
                <>
                  <div className="ic-tab-group ic-board-scope" role="group" aria-label={translate('board.scope.label')}>
                    {BOARD_SCOPES.map(({ value, label, icon: Icon }) => (
                      <button
                        key={value}
                        type="button"
                        className={`ic-tab-btn ${boardScope === value ? 'active' : ''}`}
                        aria-pressed={boardScope === value}
                        aria-label={label}
                        title={value === 'all' ? translate('board.scope.allHint') : activeProject ? translate('board.scope.projectHint', { displayName: activeProject.displayName || activeProject.name }) : translate('sidebar.noProjectSelected')}
                        disabled={value === 'project' && !activeProject}
                        onClick={() => onChangeBoardScope(value)}
                        data-testid={`board-scope-${value}`}
                      >
                        {headNarrow ? <Icon size={15} /> : label}
                      </button>
                    ))}
                  </div>
                  <BoardFilterButton
                    filters={boardFilters}
                    onChange={setBoardFilters}
                    todos={projectTodos}
                    agents={agents}
                    compact={headNarrow}
                  />
                </>
              )}
              <button
                type="button"
                className={`ic-btn primary sm ${headNarrow ? 'icon' : ''}`}
                onClick={onOpenCreateTodo}
                title={translate('board.newCard')}
                aria-label={translate('board.newCard')}
                data-testid="btn-board-new"
              >
                <Plus size={14} />
                {!headNarrow && <span>{translate('board.newCard')}</span>}
              </button>
              {!isPhone && !headCompact && (
                <div className="ic-tab-group ic-view-switch" aria-label={translate('workbench.workspaceView')}>
                  <button type="button" className={`ic-tab-btn ${layoutMode === 'split' ? 'active' : ''}`} onClick={() => setLayoutMode('split')}>{translate('workbench.split')}</button>
                  <button type="button" className={`ic-tab-btn ${layoutMode === 'board' ? 'active' : ''}`} onClick={() => setLayoutMode('board')}>{translate('workbench.boardOnly')}</button>
                  <button type="button" className={`ic-tab-btn ${layoutMode === 'chat' ? 'active' : ''}`} onClick={() => setLayoutMode('chat')}>{translate('workbench.chatOnly')}</button>
                </div>
              )}
              <button
                type="button"
                className={`ic-btn icon sm ic-desktop-only ${boardExpanded ? 'ic-btn-soft-active' : ''}`}
                onClick={handleToggleBoardExpand}
                title={boardExpanded ? translate('workbench.restoreSplitView') : translate('workbench.fullBoard')}
                aria-label={boardExpanded ? translate('workbench.restoreSplitView2') : translate('workbench.fullBoard2')}
                aria-pressed={boardExpanded}
                data-testid="btn-board-expand"
              >
                {boardExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
              {layoutMode === 'board' ? (
                <button
                  type="button"
                  className={`ic-btn sm ic-panel-restore-btn ic-panel-toggle-btn ${headNarrow ? 'icon' : ''}`}
                  onClick={() => setLayoutMode('split')}
                  title={translate('workbench.restoreSplitViewWithChat')}
                  aria-label={translate('workbench.showChatPanel')}
                  data-testid="btn-board-show-chat"
                >
                  <PanelLeftOpen size={14} />
                  {!headNarrow && <span>{translate('workbench.showChat')}</span>}
                </button>
              ) : (
                <button
                  type="button"
                  className="ic-btn icon sm ic-panel-toggle-btn"
                  onClick={handleToggleRightPanel}
                  title={translate('workbench.hideRightPanelB')}
                  aria-label={translate('workbench.hideRightPanel')}
                  data-testid="btn-board-hide-panel"
                >
                  <PanelRightClose size={14} />
                  <span className="ic-sr-only">{translate('workbench.hidePanel')}</span>
                </button>
              )}
            </div>
          </div>

          {rightTab === 'board' && (
            <>
              <BoardFilterChips filters={boardFilters} onChange={setBoardFilters} todos={projectTodos} agents={agents} />
              <KanbanBoard
                todos={visibleTodos}
                boardScope={boardScope}
                activeProjectId={activeProject?.id}
                filters={boardFilters}
                projects={state.projects}
                filtered={boardFiltered}
                agents={agents}
                modelWindows={modelWindows}
                contextWarnPercent={contextWarnPercent}
                boardWidth={boardWidth}
                phone={isPhone}
                onSelectTodo={onSelectTodo}
                topicsById={topicsById}
                activeTopicId={activeTopic?.id || ''}
                onSelectTopic={handleCardTopic}
                schedules={state?.schedules}
                onOpenCreateTodo={onOpenCreateTodo}
                onClearFilters={clearBoardFilters}
                doneMore={doneMore}
                onLoadMoreDone={onLoadMoreTodos}
              />
            </>
          )}

          {rightTab === 'archived' && (
            <div className="ic-page-scroll">
              <div className="ic-card">
                <div className="ic-card-title">{translate('workbench.archivedCards')}{archivedTodos?.length || (archivedTodos && !archiveError ? 0 : UNKNOWN_COUNT)})</div>
                {archiveError && (
                  <LoadFailed title={translate('workbench.archiveLoadFailed')} error={archiveError} stale={archivedTodos?.length > 0}
                    busy={archiveLoading} onRetry={loadArchive} testId="archive-load-failed" />
                )}
                {!archivedTodos?.length && archiveError ? null : !archivedTodos ? <LoadingState testId="archive-loading" /> : archivedTodos.length === 0 ? (
                  <div className="ic-dashed-card ic-empty-state">
                    <NoCardsIllustration size={76} />
                    <div className="ic-dashed-title">{translate('workbench.noArchivedCards')}</div>
                    <p className="ic-dashed-desc">{translate('workbench.completedCardsAppearHereAfterThe')}</p>
                  </div>
                ) : (
                  <table className="ic-table">
                    <thead>
                      <tr>
                        <th>{translate('workbench.id')}</th>
                        <th>{translate('knowledge.title')}</th>
                        <th>{translate('common.status')}</th>
                        <th>{translate('workbench.updated')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {archivedTodos.map(t => (
                        <tr key={t.id} style={{ cursor: 'pointer' }} onClick={() => onSelectTodo?.(t.id)}>
                          <td className="ic-mono">#{t.number}</td>
                          {/* The row is the pointer's target, the button the keyboard's; its click bubbles to the row. */}
                          <td><button type="button" className="ic-cell-btn">{t.title}</button></td>
                          <td><span className="ic-badge">{PHASE_META[t.phase]?.label || t.phase}</span></td>
                          <td className="ic-mono">{formatShanghaiTime(t.updatedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {rightTab === 'repo' && (
            <RepoBrowser project={activeProject} notify={notify} short={headShort} />
          )}
        </section>
      )}
    </div>
  )
}
