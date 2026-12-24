import { kernelText, roleName } from '../lib/i18n/kernel.js'
import { countPendingCardsByTopic, isDecisionPutAside } from '../lib/card-deck.js'
import DecisionNotice from './DecisionNotice.jsx'
import { localeTag, t as translate, tZh } from '../lib/i18n/index.js'
import React, { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUpToLine,
  AtSign,
  Bell,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Folder,
  FolderGit2,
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
import { formatEffortLabel, formatHarnessLabel } from '../lib/agent-avatar.js'
import { stopReasonKey } from '../lib/stop-reasons.js'
import { harnessState } from '../lib/harness-matrix.js'
import { AgentAvatar } from './AgentAvatar.jsx'
import KanbanBoard, { BoardFilterButton, BoardFilterChips, ProgressRing } from './KanbanBoard.jsx'
import BoardSummaryTab from './BoardSummary/index.jsx'
import PaneResizeHandle from './PaneResizeHandle.jsx'
import {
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

import RepoBrowser from './RepoBrowser.jsx'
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
import { describeModelSwitch, effortChoicesForSelection, resolveTopicModelView } from '../lib/model-picker.js'
import useTopicStream from './useTopicStream.js'
import useTopicHistory from './useTopicHistory.js'
import useLocalSends from './useLocalSends.js'
import { acceptSend, addSend, createLocalSend, dropSend, expectsQueue, repliesAbove, rowIdOf, unsettledSends } from '../lib/local-sends.js'
import OlderMessagesLoader from './OlderMessagesLoader.jsx'
import { formatDuration, replyLengthInfo, resolveReplyDuration } from '../lib/chat-stream.js'
import { formatComposerContextLabel, groupTopicMessages, isAutomatedWakeMessage, summarizeAutomatedWake } from '../lib/workbench-ui.js'
import {
  buildComposedPrompt,
  clearComposerDraft,
  hasDraggedCardType,
  mergeReferencedCard,
  parseDraggedCard,
  readComposerDraft,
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
import { doneLaneMore, serverProgress } from '../lib/state-view.js'
import { boardTopics } from '../lib/topic-scope.js'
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
  DEFAULT_BOARD_FILTERS,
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
  writeSplitChatWidth,
} from '../lib/board-view.js'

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
function composerPanelBounds(workbench, anchorTop, { minimum, gap = 8, keyboardMinimum = minimum }) {
  const shell = workbench?.closest('.ic-shell')?.getBoundingClientRect()
  const top = shell?.top ?? 0
  const bottom = shell?.bottom ?? window.innerHeight
  const height = bottom - top
  const minHeight = height < window.innerHeight ? keyboardMinimum : minimum
  const maxHeight = Math.min(560, Math.max(0, height - 16), Math.max(minHeight, anchorTop - top - gap - 8))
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
  // #372 Phones only: the panel on screen ('home' | 'board' | 'chat', owned by App) and what App puts into it.
  phonePanel = 'home',
  onPhonePanel,
  phoneHome = null,
  phoneBack = null,
  phoneActions = null,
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
  const initialDraftRef = useRef(null)
  if (!initialDraftRef.current) initialDraftRef.current = readComposerDraft(activeTopic?.id)
  const currentDraftRef = useRef(initialDraftRef.current)
  const [input, setInput] = useState(() => initialDraftRef.current.text)
  const [referencedCards, setReferencedCards] = useState(() => initialDraftRef.current.cards)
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
  const [liveCollapsed, setLiveCollapsed] = useState(false)
  const [archivedTodos, setArchivedTodos] = useState([])
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [copiedMsgId, setCopiedMsgId] = useState('')
  const [pendingAttachments, setPendingAttachments] = useState(() => initialDraftRef.current.attachments)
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
  const pointerInsideComposerRef = useRef(false)
  const optionsOpen = isPhone && (phoneOptions || composerExpanded)
  const [hintsDismissedInput, setHintsDismissedInput] = useState('')
  const ctxButtonRef = useRef(null)
  const ctxPanelRef = useRef(null)
  // #68 composer model picker
  const [modelPicker, setModelPicker] = useState(null) // null | { left, bottom, width, maxHeight }
  const lastModelPickerRef = useRef(null)
  if (modelPicker) lastModelPickerRef.current = modelPicker
  const modelPickerPresence = usePresence(Boolean(modelPicker && activeTopic), 130, 'ic-pop-exit')
  const shownModelPicker = modelPicker || lastModelPickerRef.current
  const [effortMenu, setEffortMenu] = useState(null) // null | { left, bottom }
  const lastEffortMenuRef = useRef(null)
  if (effortMenu) lastEffortMenuRef.current = effortMenu
  const effortMenuPresence = usePresence(Boolean(effortMenu && activeTopic), 130, 'ic-pop-exit')
  const shownEffortMenu = effortMenu || lastEffortMenuRef.current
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

  // Persist only the draft rendered for this topic. On switches this runs before changing the owner ref.
  useLayoutEffect(() => {
    const tid = activeTopic?.id || ''
    if (!tid || draftTopicIdRef.current !== tid) return
    currentDraftRef.current = { text: input, cards: referencedCards, attachments: pendingAttachments }
    if (input || referencedCards.length || pendingAttachments.length) writeComposerDraft(tid, currentDraftRef.current)
    else clearComposerDraft(tid)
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
    const restored = readComposerDraft(nextTopicId)
    draftTopicIdRef.current = nextTopicId
    currentDraftRef.current = restored
    setInput(restored.text)
    setReferencedCards(restored.cards)
    setPendingAttachments(restored.attachments)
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
    setSwitchingExecutor(true)
    setModelPicker(null)
    setEffortMenu(null)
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
    if (stickRef.current) {
      if (!moving || followAfterResize(lastScrollTopRef.current, bottomTargetRef.current, box)) return
      stickRef.current = false
      setAtBottom(false)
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
    const meta = lastRun.current
    if (height) setHandoffs(prev => new Map(prev).set(previous.runId, { text: previous.text, height, at, meta }))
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
    if (isPhone || !pane || typeof ResizeObserver === 'undefined') {
      setComposerAvailableHeight(null)
      return undefined
    }
    const sync = () => {
      const next = measureComposerBudget()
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
  }, [isPhone, layoutMode, activeTopic?.id, measureComposerBudget])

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
    let raf = 0
    const apply = () => {
      raf = 0
      wb?.style.setProperty('--ic-chat-w', `${next}px`)
    }
    const onMove = ev => {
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
      apply()
      commitChatWidth(next)
      setSplitDragging(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = detach
    setSplitDragging(true)
  }

  const handleSplitKeyDown = e => {
    const current = chatPaneRef.current?.getBoundingClientRect().width || chatWidth || 400
    const total = workbenchRef.current?.clientWidth || 0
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
    setLiveCollapsed(false)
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
    setModelPicker(null)
    setEffortMenu(null)
    setCtxPanel(null)
  }, [])

  // Buttons may blur the textarea without taking focus. Keep the original pointer target
  // through click, including the quota strip and pickers that live outside the form.
  useEffect(() => {
    if (!optionsOpen) return
    let resetTimer
    const dismissOutside = e => {
      if (!(e.target instanceof Element)) return
      const inside = Boolean(e.target.closest('.ic-composer, .ic-quota-strip')) ||
        [modelPickerRef, effortMenuRef, ctxPanelRef].some(ref => ref.current?.contains(e.target))
      if (e.type === 'pointerdown' || e.type === 'mousedown') {
        clearTimeout(resetTimer)
        pointerInsideComposerRef.current = inside
      }
      if (!inside) closePhoneOptions()
    }
    const resetPointer = () => {
      clearTimeout(resetTimer)
      pointerInsideComposerRef.current = false
    }
    const releasePointer = e => {
      // Touch may deliver compatibility mouse events well after pointerup. Only a
      // gesture without a click needs the fallback; click resets after dispatch.
      clearTimeout(resetTimer)
      resetTimer = setTimeout(resetPointer, e.type === 'pointerup' && e.pointerType === 'touch' ? 450 : 0)
    }
    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('mousedown', dismissOutside, true)
    document.addEventListener('pointerup', releasePointer, true)
    document.addEventListener('pointercancel', resetPointer, true)
    document.addEventListener('click', releasePointer, true)
    document.addEventListener('focusin', dismissOutside)
    return () => {
      resetPointer()
      document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('mousedown', dismissOutside, true)
      document.removeEventListener('pointerup', releasePointer, true)
      document.removeEventListener('pointercancel', resetPointer, true)
      document.removeEventListener('click', releasePointer, true)
      document.removeEventListener('focusin', dismissOutside)
    }
  }, [optionsOpen, closePhoneOptions])

  useLayoutEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    // Empty drafts and the expanded editor are sized by CSS, even during a send/resize.
    ta.style.height = ''
    if (previewDraft) {
      ta.scrollTop = 0
      return
    }
    // A dragged height wins over auto-grow: CSS sizes the textarea from --ic-composer-h.
    if (!input || composerExpanded || composerHeight) return
    ta.style.height = `${Math.min(140, ta.scrollHeight)}px`
  }, [input, composerExpanded, composerHeight, activeTopic?.id, layoutMode, phonePanel, previewDraft, optionsOpen])

  // iOS can pan and shrink the visual viewport without resizing the layout viewport.
  useLayoutEffect(() => {
    if (!isPhone || phonePanel !== 'chat') return
    const viewport = window.visualViewport
    const shell = workbenchRef.current?.closest('.ic-shell')
    if (!viewport || !shell) return
    const sync = () => {
      if (viewport.scale !== 1) return
      shell.style.setProperty('--chat-viewport-height', `${viewport.height}px`)
      shell.style.setProperty('--chat-viewport-top', `${viewport.offsetTop}px`)
    }
    sync()
    viewport.addEventListener('resize', sync)
    viewport.addEventListener('scroll', sync)
    return () => {
      viewport.removeEventListener('resize', sync)
      viewport.removeEventListener('scroll', sync)
      shell.style.removeProperty('--chat-viewport-height')
      shell.style.removeProperty('--chat-viewport-top')
    }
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

  const scrollToBottom = useCallback(behavior => {
    const el = messagesRef.current
    if (!el) return
    bottomTargetRef.current = el.scrollHeight - el.clientHeight
    if (behavior === 'smooth' && typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    else el.scrollTop = el.scrollHeight
    lastScrollTopRef.current = el.scrollTop
  }, [])

  const resumeFollowing = useCallback(behavior => {
    anchor.current = null
    setReadingReplyId('')
    releaseReplyRange(historyRef.current)
    stickRef.current = true
    setAtBottom(true)
    setUnread(0)
    scrollToBottom(behavior)
  }, [scrollToBottom])

  const handleMessagesScroll = useCallback(event => {
    const el = messagesRef.current
    if (!event.isTrusted || !el?.clientHeight || el.scrollTop === lastScrollTopRef.current) return
    if (stickRef.current) {
      // Ignore the scrollTop reduction the browser imposes when the box shrinks.
      const follow = el.scrollTop >= lastScrollTopRef.current || followAfterResize(lastScrollTopRef.current, bottomTargetRef.current, el)
      lastScrollTopRef.current = el.scrollTop
      if (follow) return
      stickRef.current = false
      setAtBottom(false)
    } else if (el.scrollTop > lastScrollTopRef.current && isNearBottom(el)) {
      resumeFollowing('auto')
      return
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
  }, [live.runId, topicMessages, handoffs, holdingReplies, restoreReading])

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
      scrollToBottom(followBehavior({ streaming: liveRunning || topicSends.length > 0 }))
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
    return () => {
      observer?.disconnect()
      el.removeEventListener('load', keepBottom, true)
    }
  }, [activeTopic?.id, layoutMode, phonePanel, hasHistory, restoreReading, scrollToBottom])

  useEffect(() => {
    if (rightTab !== 'archived') return
    rpc('list-archived-todos', { projectId: activeProject?.id || '' })
      .then(res => setArchivedTodos(res.todos || []))
      .catch(() => setArchivedTodos([]))
  }, [rightTab, activeProject?.id])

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
    setInput('')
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
    const rest = draftAfterSend(currentDraftRef.current, sent)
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
      updateSends(list => dropSend(list, id))
      if (!inView()) releasePreviews()
      changeDraft(topicId, draft => draftAfterReject(draft, sent))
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
    const draft = change(currentDraftRef.current)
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
      if (res.deleted && res.item?.meta?.clientSendId === key) updateSends(list => dropSend(list, key))
      if (!res.deleted || !res.item) {
        notify?.(translate('workbench.queueItemGone'), 'error')
      } else if (isAutomatedWakeMessage(res.item)) {
        notify?.(translate('workbench.queuedMessageCanceled'), 'success')
      } else {
        restoreQueuedMessage(topicId, res.item)
        notify?.(translate('workbench.queuedMessageRestored'), 'success')
      }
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
  const placeEffortMenu = useCallback(() => {
    const btn = effortButtonRef.current
    if (!btn) return null
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth || document.documentElement.clientWidth || 0
    const width = Math.min(216, vw - 16)
    const left = Math.min(Math.max(8, rect.left), Math.max(8, vw - width - 8))
    const boxTop = btn.closest('[data-testid=chat-composer-box]')?.getBoundingClientRect?.().top ?? rect.top
    return { left, width, ...composerPanelBounds(workbenchRef.current, boxTop, { minimum: 160, gap: 6 }) }
  }, [])
  const toggleEffortMenu = () => {
    if (effortMenu) { setEffortMenu(null); return }
    setModelPicker(null)
    setCtxPanel(null)
    setEffortMenu(placeEffortMenu())
  }
  useEffect(() => { setEffortMenu(null) }, [modelTopicId])
  useEffect(() => {
    if (!effortMenu) return undefined
    const onDown = e => {
      if (effortMenuRef.current?.contains(e.target) || effortButtonRef.current?.contains(e.target)) return
      setEffortMenu(null)
    }
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setEffortMenu(null)
        effortButtonRef.current?.focus?.()
      }
    }
    const onResize = () => setEffortMenu(prev => (prev ? placeEffortMenu() || prev : prev))
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    window.visualViewport?.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
      window.visualViewport?.removeEventListener('resize', onResize)
    }
  }, [Boolean(effortMenu), placeEffortMenu])
  const handleSelectEffort = async nextEffort => {
    setEffortMenu(null)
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
  const placeModelPicker = useCallback(() => {
    const btn = modelButtonRef.current
    if (!btn) return null
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth || document.documentElement.clientWidth || 0
    const width = Math.min(CONTEXT_PANEL_WIDTH, Math.max(240, vw - 16))
    const pane = chatPaneRef.current?.getBoundingClientRect?.()
    const lo = pane && pane.width >= width + 16 ? pane.left + 8 : 8
    const hi = pane && pane.width >= width + 16 ? pane.right - width - 8 : vw - width - 8
    const left = vw <= 520 ? Math.max(8, (vw - width) / 2) : Math.min(Math.max(lo, rect.left), Math.max(lo, hi))
    // Open above the whole composer box, not just the capsule, so the draft in the text box stays visible.
    const boxTop = btn.closest('[data-testid=chat-composer-box]')?.getBoundingClientRect?.().top ?? rect.top
    // With the keyboard up, leave room for both the search field and scrollable results.
    return { left, width, ...composerPanelBounds(workbenchRef.current, boxTop, { minimum: 140, keyboardMinimum: 300 }) }
  }, [])
  const closeModelPicker = useCallback(refocus => {
    setModelPicker(null)
    if (refocus) modelButtonRef.current?.focus?.()
  }, [])
  const toggleModelPicker = () => {
    if (modelPicker) { setModelPicker(null); return }
    setEffortMenu(null)
    setCtxPanel(null)
    setModelPicker(placeModelPicker())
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
  useEffect(() => { setModelPicker(null) }, [modelTopicId])
  useEffect(() => {
    if (!modelPicker) return undefined
    const onDown = e => {
      if (modelPickerRef.current?.contains(e.target) || modelButtonRef.current?.contains(e.target)) return
      setModelPicker(null)
    }
    const onResize = () => setModelPicker(prev => (prev ? placeModelPicker() || prev : prev))
    document.addEventListener('mousedown', onDown)
    window.addEventListener('resize', onResize)
    window.visualViewport?.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('resize', onResize)
      window.visualViewport?.removeEventListener('resize', onResize)
    }
  }, [Boolean(modelPicker), placeModelPicker])

  // ── #56 context ring panel + manual compaction ──────────────────────────────────────────────────────────────
  const ringModel = contextRingModel(topicContextStatus)
  const lastCompaction = activeTopic?.modelState?.lastCompaction || null
  const activeTopicId = activeTopic?.id || ''
  const placeCtxPanel = useCallback(() => {
    const btn = ctxButtonRef.current
    if (!btn) return null
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth || document.documentElement.clientWidth || 0
    const width = Math.min(CONTEXT_PANEL_WIDTH, Math.max(240, vw - 16))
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
    setModelPicker(null)
    setEffortMenu(null)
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
        setCopiedMsgId(msg.id)
        notify?.(translate('workbench.messageCopied'), 'success')
        setTimeout(() => setCopiedMsgId(cur => (cur === msg.id ? '' : cur)), 1800)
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
        <AssistantMessage
          key={msg.id}
          chatId={msg.runId || msg.id}
          initiallyExpanded={handoffs.has(msg.runId) || Boolean(readingReplyId && readingReplyId === msg.runId)}
          showLabel={shownMessages[msgIndex - 1]?.role !== 'assistant' || shownMessages[msgIndex - 1]?.meta?.agentId !== msg.meta?.agentId}
          sender={senderOf(msg.meta)}
          statusLabel={statusLabel}
          statusTitle={statusTitle}
          copied={copiedMsgId === msg.id}
          onCopy={handleCopyMsg}
          footer={attachmentList}
          lengthInfo={replyLengthInfo(msg.meta)}
        >
          {displayContent && (
            <RichContent content={displayContent} {...replyLocation(msg.meta)} notify={notify} />
          )}
        </AssistantMessage>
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
          <button
            type="button"
            className="ic-btn icon sm ghost"
            title={translate('chat.copyMessage')}
            aria-label={translate('chat.copyMessage')}
            onClick={handleCopyMsg}
          >
            {copiedMsgId === msg.id ? <Check size={11} /> : <Copy size={11} />}
          </button>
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
    localeTag(), groupedMessages, shownMessages, expandedFailureGroups, toggleFailureGroup, copiedMsgId, todosById,
    live.runId, runTimings, handoffs, readingReplyId, agents, chiefAgent, activeTopic, activeProject?.id, notify,
  ])

  const headNarrow = boardHeadNarrow(headNarrowRef.current, boardWidth)
  headNarrowRef.current = headNarrow
  const headCompact = boardHeadCompact(headCompactRef.current, boardWidth)
  headCompactRef.current = headCompact
  const boardExpanded = layoutMode === 'board'

  return (
    <div
      ref={workbenchRef}
      data-phone-panel={isPhone ? phonePanel : undefined}
      className={`ic-workbench ${layoutMode === 'board' ? 'board-only' : layoutMode === 'chat' ? 'chat-only' : 'is-split'} ${splitDragging ? 'is-resizing' : ''}`}
      style={layoutMode === 'split' && chatWidth ? { '--ic-chat-w': `${chatWidth}px` } : undefined}
    >
      {isPhone && phonePanel !== 'chat' && (
        <nav className="ic-phone-panels" aria-label={translate('workbench.workspacePanels')}>
          <button type="button" aria-pressed={phonePanel === 'home'} onClick={() => onPhonePanel('home')} data-testid="phone-topics">
            {translate('mobile.topics')}
          </button>
          <button type="button" aria-pressed={phonePanel === 'board'} onClick={() => onPhonePanel('board')} data-testid="phone-board">
            {translate('workbench.taskBoard')}
            {progress.total > 0 && <span className="ic-mono">{progress.done}/{progress.total}</span>}
          </button>
        </nav>
      )}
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
                      {liveRunning && <span className="ic-pulse-dot" />}
                      {activeSender?.name || translate('agents.lead')}{topicStatus && ` · ${topicStatus}`}
                    </span>
                  )}
                </button>
              )}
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
                    translate('workbench.checkTheRepoForCleanup'),
                    translate('workbench.investigateFailedCards'),
                    translate('workbench.planTasksAndAcceptanceCriteria'),
                    translate('workbench.summarizeUnmergedChanges'),
                  ].map(prompt => (
                    <button
                      key={prompt}
                      type="button"
                      className="ic-hero-chip"
                      onClick={() => {
                        setInput(prompt)
                        requestAnimationFrame(() => textareaRef.current?.focus())
                      }}
                    >
                      {prompt}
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
                {historyRows}

                {[...holdingReplies].map(([runId, handoff], i) => (
                  <Fragment key={runId}>
                    <div data-chat-id={runId} className="ic-msg assistant" style={{ height: handoff.height, overflow: 'hidden' }}>
                      <div className="ic-msg-bubble">
                        <RichContent content={handoff.text} {...replyLocation(handoff.meta)} notify={notify} />
                      </div>
                    </div>
                    {echoesUnder[i + 1].map(row => renderTopicMessage(row))}
                  </Fragment>
                ))}
                {showLiveBlock && (
                  <LiveRunBlock
                    blockRef={liveBlockRef}
                    live={live}
                    effortLabel={liveExecutor ? '' : topicModelBadge?.effortLabel}
                    running={liveRunning}
                    synced={liveSynced || !streamTopic?.sessionId}
                    fallbackStartedAt={liveFallbackStart}
                    showLabel={shownMessages[shownMessages.length - 1]?.role !== 'assistant'}
                    sender={activeSender}
                    collapsed={liveCollapsed}
                    onToggle={() => setLiveCollapsed(v => !v)}
                    toolDetails={toolDetails}
                  >
                    {live.text && (
                      <div className="ic-msg-bubble">
                        <RichContent content={live.text} {...replyLocation(liveExecutor)} notify={notify} />
                      </div>
                    )}
                  </LiveRunBlock>
                )}
                {echoesUnder[holdingReplies.size + 1]?.map(row => renderTopicMessage(row))}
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

            <div
              ref={composerBoxRef}
              className={`ic-composer-box ${!activeTopic ? 'is-disabled' : ''} ${composerExpanded ? 'is-expanded' : ''}${optionsOpen ? ' has-options' : ''}${composerHeight || composerDragging ? ' has-manual-height' : ''}${composerDragging ? ' is-resizing' : ''}`}
              style={composerHeight ? { '--ic-composer-h': `${composerHeight}px` } : undefined}
              data-expanded={composerExpanded ? 'true' : 'false'}
              data-testid="chat-composer-box"
            >
              {(activeTopic || isPhone) && (
                <div className="ic-composer-top" data-testid="chat-composer-top">
                  {isPhone && (
                    <button
                      type="button"
                      className={`ic-composer-tool-btn ic-composer-options${optionsOpen ? ' is-active' : ''}`}
                      disabled={!activeTopic}
                      aria-expanded={optionsOpen}
                      aria-label={translate('workbench.composerOptions')}
                      title={translate('workbench.composerOptions')}
                      data-testid="composer-options"
                      onClick={() => {
                        if (optionsOpen) closePhoneOptions()
                        else setPhoneOptions(true)
                      }}
                    >
                      <SlidersHorizontal size={16} />
                    </button>
                  )}
                  {activeTopic && (
                    <label className={`ic-composer-capsule ic-executor-picker${executorId ? ' is-set' : ''}`}
                      title={translate('workbench.executorNotice')}>
                      <AgentAvatar agent={selectedExecutor || chiefAgent} size={18} />
                      <span className="ic-badge-ellipsis">{executorName}</span>
                      <ChevronDown size={11} aria-hidden="true" />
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
                    </label>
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
                        aria-haspopup="menu"
                        aria-expanded={Boolean(effortMenu)}
                        aria-label={translate('workbench.reasoningClickToChange', { fullText })}
                        title={translate('workbench.reasoningClickToChange2', { fullText })}
                        onClick={toggleEffortMenu}
                        data-testid="composer-effort-btn"
                      >
                        <span>{fullText}</span>
                        <ChevronDown size={10} className="ic-model-capsule-caret" aria-hidden="true" />
                      </button>
                    )
                  })()}
                  {activeTopic && (
                    <button
                      type="button"
                      className={`ic-composer-tool-btn ic-composer-expand-btn ${composerExpanded ? 'is-active' : ''}`}
                      title={composerExpanded ? translate('workbench.collapseEditorEOrEsc') : translate('workbench.expandEditorForLongerMessagesE')}
                      aria-label={composerExpanded ? translate('workbench.collapseEditor') : translate('workbench.expandEditor')}
                      aria-expanded={composerExpanded}
                      aria-keyshortcuts="Meta+Shift+E Control+Shift+E"
                      data-testid="btn-composer-expand"
                      onClick={toggleComposerExpanded}
                    >
                      {composerExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                    </button>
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
                rows={composerExpanded ? 10 : 2}
                value={input}
                onChange={e => setInput(e.target.value)}
                onFocus={() => setComposerFocused(true)}
                onBlur={e => {
                  setComposerFocused(false)
                  if (optionsOpen && !e.relatedTarget && !pointerInsideComposerRef.current) {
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
                disabled={!activeTopic}
                data-testid="chat-composer-input"
              />
              <div className={`ic-composer-bar ${showQueueSend ? 'is-running' : ''}`} data-testid="chat-composer-bar">
                <div className="ic-composer-tools">
                  <button
                    type="button"
                    className="ic-composer-tool-btn"
                    title={translate('workbench.uploadImagesOrDocumentsPasteScreenshots', { size: formatAttachmentLimit() })}
                    aria-label={translate('workbench.uploadAttachment')}
                    data-testid="btn-chat-upload"
                    disabled={!activeTopic}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <ImagePlus size={15} />
                  </button>
                  <button
                    type="button"
                    className={`ic-composer-tool-btn ic-composer-mention ${mentionMatch ? 'is-active' : ''}`}
                    title={translate('workbench.mentionAgent')}
                    aria-label={translate('workbench.mentionAgent')}
                    data-testid="btn-chat-mention"
                    disabled={!activeTopic}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => { setHintsDismissedInput(''); handleTriggerMention() }}
                  >
                    <AtSign size={15} />
                  </button>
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
            </div>
          </form>
          {effortMenuPresence.mounted && shownEffortMenu && activeTopic && effortChoices && (
            <div
              ref={effortMenuRef}
              className={`ic-effort-menu${effortMenuPresence.closing ? ' is-closing' : ''}`}
              role="menu"
              aria-label={translate('workbench.changeReasoningEffort')}
              style={{ left: `${shownEffortMenu.left}px`, bottom: `${shownEffortMenu.bottom}px`, width: shownEffortMenu.width, maxHeight: shownEffortMenu.maxHeight }}
              data-testid="composer-effort-menu"
              data-presence={effortMenuPresence.closing ? 'closing' : 'open'}
              inert={effortMenuPresence.closing ? true : undefined}
              onAnimationEnd={effortMenuPresence.onAnimationEnd}
            >
              <div className="ic-effort-menu-head">{translate('agents.reasoningEffort')}</div>
              {effortChoices.levels.length === 1 && <div className="ic-effort-menu-head">{translate('models.effortUnreported')}</div>}
              {effortChoices.levels.map(lv => {
                const active = effortChoices.currentEffort === lv.value
                return (
                  <button
                    key={lv.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={`ic-effort-menu-item${active ? ' is-active' : ''}`}
                    onClick={() => handleSelectEffort(lv.value)}
                    data-testid={`composer-effort-${lv.value || 'default'}`}
                  >
                    <span>{lv.optionText}</span>
                    {active && <Check size={12} aria-hidden="true" />}
                  </button>
                )
              })}
            </div>
          )}
          {modelPickerPresence.mounted && shownModelPicker && activeTopic && chiefAgent && (
            <ModelPicker
              place={shownModelPicker}
              panelRef={modelPickerRef}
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
          aria-valuemin={360}
          aria-valuenow={Math.round(chatPaneRef.current?.getBoundingClientRect().width || chatWidth || 0) || undefined}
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
          className={`ic-board-pane ${headCompact ? 'is-compact' : ''} ${headNarrow ? 'is-narrow' : ''}`}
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
              <button type="button" className={`ic-tab-btn ${rightTab === 'archived' ? 'active' : ''}`} onClick={() => setRightTab('archived')}>
                <Archive size={14} />
                {translate('common.archived')}
              </button>
              <button type="button" className={`ic-tab-btn ${rightTab === 'repo' ? 'active' : ''}`} onClick={() => setRightTab('repo')}>
                <FolderGit2 size={14} />
                {translate('workbench.repositoryReadOnly')}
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
                <div className="ic-card-title">{translate('workbench.archivedCards')}{archivedTodos.length})</div>
                {archivedTodos.length === 0 ? (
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
                          <td>{t.title}</td>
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
            <RepoBrowser project={activeProject} notify={notify} />
          )}
        </section>
      )}
    </div>
  )
}
