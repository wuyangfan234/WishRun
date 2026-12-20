import { t as translate } from '../lib/i18n/index.js'
import { kernelText } from '../lib/i18n/kernel.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  ExternalLink,
  FileText,
  History,
  Layers,
  LayoutGrid,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react'
import { formatShanghaiTime, openWorkbenchStream, rpc } from '../lib/api.js'
import { imeGuardProps } from '../lib/ime.js'
import { usePresence } from '../lib/motion.js'
import useDialogFocus from './useDialogFocus.js'
import { AllClearIllustration } from './BrandIllustrations.jsx'
import RichContent, { ImageLightbox } from './RichContent.jsx'
import DocRefCard from './DocRefCard.jsx'
import { CardBeforeAfterCompare, CardHostFactsBar, CardRiskAssessment, CardStandaloneImages } from './CardDeckMedia.jsx'
import {
  activateCustomAnswer,
  buildCardThreadMessage,
  buildDecisionSubmitPayload,
  buildQuickDecidePayload,
  collectCardEvidence,
  createEmptyCardDraft,
  ensureCardDraft,
  evaluateDecisionDraft,
  filterCardThreadMessages,
  filterCardsByTab,
  hasOfferDrifted,
  isQuestionAnswered,
  isReadOnlySummaryCard,
  isStaleOfferError,
  readDeckViewMode,
  reconcileActiveCardId,
  resolveCardActionButtons,
  resolveDeckKeyAction,
  sanitizeDeclarativeCard,
  setQuestionCustomText,
  shouldCollapseCardBody,
  stepDeckCardId,
  toggleOptionSelection,
  writeDeckViewMode,
} from '../lib/card-deck.js'

const KIND_META = Object.freeze({
  decision: { key: 'deck.kindDecision', tone: 'warn' },
  delivery: { key: 'deck.kindDelivery', tone: 'accent' },
  plan: { key: 'deck.kindPlan', tone: 'info' },
  note: { key: 'deck.kindNote', tone: 'neutral' },
})

const STATUS_META = Object.freeze({
  open: { key: 'deck.statusOpen', tone: 'warn' },
  put_aside: { key: 'deck.statusPutAside', tone: 'info' },
  resolved: { key: 'deck.statusResolved', tone: 'success' },
  declined: { key: 'deck.statusDeclined', tone: 'danger' },
})

const ACTION_LABEL_KEY = Object.freeze({
  confirm_ui: 'deck.actionConfirmUi',
  approve_merge: 'deck.actionApproveMerge',
  approve_deploy: 'deck.actionApproveDeploy',
  confirm_plan: 'deck.actionConfirmPlan',
  complete: 'deck.actionComplete',
  request_changes: 'deck.actionRequestChanges',
  acknowledge: 'deck.actionAcknowledge',
})

const DELIVERY_REASON_BADGE = Object.freeze({
  deploy_redline: { key: 'deck.reasonDeployRedline', tone: 'danger' },
  unreviewed_merge: { key: 'deck.reasonUnreviewedMerge', tone: 'danger' },
  ui_confirmation: { key: 'deck.reasonUiConfirm', tone: 'warn' },
  manual_merge: { key: 'deck.reasonManualMerge', tone: 'accent' },
})

const AUDIT_EVENT_KEY = Object.freeze({
  offered: 'deck.auditOffered',
  revised: 'deck.auditRevised',
  put_aside: 'deck.auditPutAside',
  reopened: 'deck.auditReopened',
  resolved: 'deck.auditResolved',
  declined: 'deck.auditDeclined',
  stale_rejected: 'deck.auditStaleRejected',
  critique_requested: 'deck.auditCritiqueRequested',
  critique_completed: 'deck.auditCritiqueCompleted',
})

function hasNestedOverlay() {
  if (typeof document === 'undefined') return false
  return Boolean(document.querySelector(
    '.ic-lightbox-backdrop:not(.is-closing), .ic-file-preview-backdrop:not(.is-closing), .ic-drawer-backdrop:not(.is-closing), .ic-confirm-backdrop:not(.is-closing), [role="alertdialog"]',
  ))
}

function stripCardThreadPrefix(text) {
  return String(text || '').replace(/^\[card:[^\]]+\]\r?\n/, '')
}

export default function CardDeckStage({
  open,
  initialCardId = '',
  cards = [],
  counts = null,
  state = null,
  onCardsRefresh,
  onStateUpdated,
  onSelectTodo,
  onSelectTopic,
  onClose,
  notify,
}) {
  const { mounted, closing, onAnimationEnd } = usePresence(open, 160, 'ic-modal-exit')
  const stageRef = useRef(null)
  const noteInputRef = useRef(null)

  const [tab, setTab] = useState('open') // 'open' | 'put_aside' | 'closed'
  const [viewMode, setViewModeState] = useState(() => readDeckViewMode())
  const setViewMode = useCallback(next => setViewModeState(writeDeckViewMode(next)), [])

  const [closedCards, setClosedCards] = useState([])
  const [loadingClosed, setLoadingClosed] = useState(false)
  const [activeCardId, setActiveCardId] = useState('')
  const [arrivedCardIds, setArrivedCardIds] = useState([])
  const prevVisibleRef = useRef([])

  // Pinned viewed card snapshots keyed by cardId: protects against silent offer_id swaps mid-read.
  const [mountedByCardId, setMountedByCardId] = useState({})
  const [draftsByCardId, setDraftsByCardId] = useState({})
  const [missingByCardId, setMissingByCardId] = useState({})
  const [conflictByCardId, setConflictByCardId] = useState({})
  const [focusedQIdx, setFocusedQIdx] = useState(0)
  const [busyState, setBusyState] = useState(null) // { cardId, action } | null
  const [declineOpen, setDeclineOpen] = useState(false)
  const [declineReason, setDeclineReason] = useState('')

  // Live host details (observations + live delivery snapshot) & in-card thread state
  const [detailByCardId, setDetailByCardId] = useState({})
  const [threadOpen, setThreadOpen] = useState(false)
  const [threadSubtab, setThreadSubtab] = useState('chat') // 'chat' | 'audit'
  const [threadShowAll, setThreadShowAll] = useState(false)
  const [threadMessages, setThreadMessages] = useState([])
  const [threadTodoChat, setThreadTodoChat] = useState([])
  const [threadInput, setThreadInput] = useState('')
  const [threadSending, setThreadSending] = useState(false)
  const [threadError, setThreadError] = useState('')

  // Image lightbox & collapsible body state
  const [lightboxIndex, setLightboxIndex] = useState(-1)
  const [expandedBodyByCardId, setExpandedBodyByCardId] = useState({})

  const handleEscape = useCallback(() => {
    if (hasNestedOverlay()) return
    if (declineOpen) {
      setDeclineOpen(false)
      return
    }
    onClose?.()
  }, [declineOpen, onClose])

  useDialogFocus(stageRef, {
    open,
    onEscape: handleEscape,
    trap: true,
    restoreFocus: true,
    bodySelector: '.ic-deck-body',
  })

  // Sanitize incoming cards defensively so forbidden raw-markup keys never enter render tree.
  const safeActiveCards = useMemo(
    () => (Array.isArray(cards) ? cards.filter(Boolean).map(c => sanitizeDeclarativeCard(c)) : []),
    [cards],
  )
  const safeClosedCards = useMemo(
    () => (Array.isArray(closedCards) ? closedCards.filter(Boolean).map(c => sanitizeDeclarativeCard(c)) : []),
    [closedCards],
  )

  const tabCounts = useMemo(() => {
    const openN = safeActiveCards.filter(c => c.status === 'open').length
    const putAsideN = safeActiveCards.filter(c => c.status === 'put_aside').length
    const closedN = Number(counts?.resolved || 0) + Number(counts?.declined || 0)
    return { open: openN, putAside: putAsideN, closed: Math.max(closedN, safeClosedCards.length) }
  }, [safeActiveCards, counts, safeClosedCards.length])

  const visibleCards = useMemo(() => {
    if (tab === 'closed') return filterCardsByTab(safeClosedCards, 'closed')
    return filterCardsByTab(safeActiveCards, tab)
  }, [safeActiveCards, safeClosedCards, tab])

  const loadClosedCards = useCallback(async () => {
    setLoadingClosed(true)
    try {
      const res = await rpc('list-cards', { statuses: ['resolved', 'declined'], limit: 60 })
      setClosedCards(Array.isArray(res?.cards) ? res.cards : [])
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setLoadingClosed(false)
    }
  }, [notify])

  // On open: sync active cards, honor initialCardId if given (even when cards arrive asynchronously after mount), reset ephemeral prompts.
  const wasOpenRef = useRef(false)
  const pendingInitialCardIdRef = useRef('')
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setMountedByCardId({})
      setConflictByCardId({})
      setArrivedCardIds([])
      setDeclineOpen(false)
      setDeclineReason('')
      setLightboxIndex(-1)
      onCardsRefresh?.()
      if (initialCardId) {
        pendingInitialCardIdRef.current = initialCardId
        const target = safeActiveCards.find(c => c.id === initialCardId)
        if (target) {
          setTab(target.status === 'put_aside' ? 'put_aside' : 'open')
          setActiveCardId(target.id)
          setViewModeState('stack')
          pendingInitialCardIdRef.current = ''
        } else {
          setActiveCardId(initialCardId)
        }
      } else {
        pendingInitialCardIdRef.current = ''
      }
    } else if (!open) {
      pendingInitialCardIdRef.current = ''
    }
    wasOpenRef.current = open
  }, [open, initialCardId, safeActiveCards, onCardsRefresh])

  // Fulfill deep-link `?card=<id>` once active cards finish loading asynchronously on initial mount.
  useEffect(() => {
    if (!open || !pendingInitialCardIdRef.current) return
    const target = safeActiveCards.find(c => c.id === pendingInitialCardIdRef.current)
    if (!target) return
    setTab(target.status === 'put_aside' ? 'put_aside' : 'open')
    setActiveCardId(target.id)
    setViewModeState('stack')
    pendingInitialCardIdRef.current = ''
  }, [open, safeActiveCards])

  useEffect(() => {
    if (open && tab === 'closed') {
      loadClosedCards()
    }
  }, [open, tab, loadClosedCards])

  // Non-disruptive reconciliation: newly arrived cards NEVER steal focus from the card being read.
  useEffect(() => {
    if (!open) return
    if (pendingInitialCardIdRef.current) {
      if (visibleCards.length === 0) return
      if (visibleCards.some(c => c.id === pendingInitialCardIdRef.current)) return
      pendingInitialCardIdRef.current = ''
    }
    const { activeCardId: nextId, arrivedCardIds: arrived } = reconcileActiveCardId({
      currentCardId: activeCardId,
      nextCards: visibleCards,
      previousCards: prevVisibleRef.current,
    })
    prevVisibleRef.current = visibleCards
    if (nextId !== activeCardId) {
      setActiveCardId(nextId)
      setFocusedQIdx(0)
      setDeclineOpen(false)
      setDeclineReason('')
    }
    if (tab === 'open' && arrived.length > 0 && activeCardId && nextId === activeCardId) {
      setArrivedCardIds(prev => [...new Set([...prev, ...arrived])])
    }
  }, [open, tab, visibleCards, activeCardId])

  const latestActiveCard = useMemo(
    () => visibleCards.find(c => c.id === activeCardId) || null,
    [visibleCards, activeCardId],
  )

  // Pin the viewed snapshot when a card is first opened so backend revisions show a clear stale prompt
  // instead of silently swapping offerId underneath the user's cursor.
  // Sync whenever card status transitions (e.g. open <-> put_aside, -> resolved/declined) so action controls stay truthful.
  useEffect(() => {
    if (!latestActiveCard) return
    setMountedByCardId(prev => {
      const existing = prev[latestActiveCard.id]
      if (existing && existing.status === latestActiveCard.status) return prev
      return { ...prev, [latestActiveCard.id]: latestActiveCard }
    })
  }, [latestActiveCard])

  // Keep pinned snapshot synced when card lifecycle status changes (open <-> put_aside / resolved / declined),
  // while pinning same-status revisions so offerId drift stays visible.
  const mountedCard = useMemo(() => {
    if (!latestActiveCard) return null
    const pinned = mountedByCardId[latestActiveCard.id]
    if (!pinned) return latestActiveCard
    if (pinned.status !== latestActiveCard.status) return latestActiveCard
    return pinned
  }, [latestActiveCard, mountedByCardId])

  const activeIndex = useMemo(
    () => (latestActiveCard ? visibleCards.findIndex(c => c.id === latestActiveCard.id) : -1),
    [visibleCards, latestActiveCard],
  )

  const activeDraft = useMemo(
    () => (mountedCard ? ensureCardDraft(mountedCard, draftsByCardId[mountedCard.id]) : null),
    [mountedCard, draftsByCardId],
  )

  const activeDetail = mountedCard ? detailByCardId[mountedCard.id] || null : null
  const liveSnapshot = activeDetail?.deliverySnapshot || null
  const observations = activeDetail?.observations || []

  const driftInfo = useMemo(
    () => hasOfferDrifted(mountedCard, latestActiveCard, liveSnapshot),
    [mountedCard, latestActiveCard, liveSnapshot],
  )
  const conflictInfo = mountedCard ? conflictByCardId[mountedCard.id] || null : null

  const actionable = Boolean(mountedCard && (mountedCard.status === 'open' || mountedCard.status === 'put_aside'))
  const busyAction = mountedCard && busyState?.cardId === mountedCard.id ? busyState.action : ''
  const decisionEval = useMemo(
    () => (mountedCard?.kind === 'decision' ? evaluateDecisionDraft(mountedCard, activeDraft) : null),
    [mountedCard, activeDraft],
  )
  const cardActions = useMemo(
    () => (mountedCard && mountedCard.kind !== 'decision' ? resolveCardActionButtons(mountedCard, liveSnapshot) : []),
    [mountedCard, liveSnapshot],
  )
  const evidence = useMemo(
    () => (mountedCard ? collectCardEvidence(mountedCard, liveSnapshot) : { comparisons: [], standaloneImages: [], documents: [], redactedCount: 0 }),
    [mountedCard, liveSnapshot],
  )

  // All verified images on the active card for gallery lightbox navigation
  const galleryImages = useMemo(() => {
    const out = []
    const seen = new Set()
    const push = img => {
      if (!img?.src || seen.has(img.src)) return
      seen.add(img.src)
      out.push(img)
    }
    for (const c of evidence.comparisons) {
      if (c.before) push(c.before)
      if (c.after) push(c.after)
    }
    for (const img of evidence.standaloneImages) push(img)
    return out
  }, [evidence])

  const openLightboxFor = useCallback(item => {
    if (!item?.src) return
    const idx = galleryImages.findIndex(g => g.src === item.src)
    setLightboxIndex(idx >= 0 ? idx : 0)
  }, [galleryImages])

  // Fetch card detail (observations + live host facts when bound to a todo)
  const loadCardDetail = useCallback(async card => {
    if (!card?.id) return null
    try {
      const res = await rpc('get-card', {
        cardId: card.id,
        includeObservations: true,
        includeLiveFacts: Boolean(card.todoId),
      })
      if (res?.card) {
        setDetailByCardId(prev => ({
          ...prev,
          [card.id]: {
            card: sanitizeDeclarativeCard(res.card),
            observations: Array.isArray(res.observations) ? res.observations : [],
            deliverySnapshot: res.deliverySnapshot || null,
          },
        }))
      }
      return res
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    if (!open || !mountedCard?.id) return
    loadCardDetail(mountedCard)
  }, [open, mountedCard?.id, latestActiveCard?.revision, loadCardDetail])

  // Load in-card discussion thread messages (topic messages or todo buildChat)
  const loadThreadMessages = useCallback(async card => {
    if (!card?.id) return
    setThreadError('')
    try {
      if (card.topicId) {
        const res = await rpc('list-topic-messages', { topicId: card.topicId, limit: 80 })
        setThreadMessages(Array.isArray(res?.messages) ? res.messages : [])
      } else {
        setThreadMessages([])
      }
      if (card.todoId) {
        const res = await rpc('get-todo-detail', { todoId: card.todoId })
        setThreadTodoChat(Array.isArray(res?.todo?.buildChat) ? res.todo.buildChat : [])
      } else {
        setThreadTodoChat([])
      }
    } catch (err) {
      setThreadError(String(err?.message || err))
    }
  }, [])

  useEffect(() => {
    if (!open || !mountedCard?.id) return
    if (threadOpen || mountedCard.topicId) {
      loadThreadMessages(mountedCard)
    }
  }, [open, mountedCard?.id, mountedCard?.topicId, mountedCard?.todoId, threadOpen, loadThreadMessages])

  // Live SSE updates for the active card's in-card thread while stage is open
  useEffect(() => {
    if (!open || !mountedCard?.id) return undefined
    let timer = null
    const close = openWorkbenchStream(evt => {
      const type = String(evt?.type || '')
      if (type === 'core.topic.message' && mountedCard.topicId && evt?.data?.topicId === mountedCard.topicId) {
        clearTimeout(timer)
        timer = setTimeout(() => { loadThreadMessages(mountedCard) }, 160)
      } else if (type === 'core.card.revised' && evt?.data?.card?.id === mountedCard.id) {
        clearTimeout(timer)
        timer = setTimeout(() => { loadCardDetail(mountedCard) }, 160)
      }
    })
    return () => {
      clearTimeout(timer)
      close?.()
    }
  }, [open, mountedCard, loadThreadMessages, loadCardDetail])

  const filteredThreadMessages = useMemo(
    () => filterCardThreadMessages(threadMessages, mountedCard, { showAllTopic: threadShowAll }),
    [threadMessages, mountedCard, threadShowAll],
  )
  const cardTaggedMsgCount = useMemo(
    () => filterCardThreadMessages(threadMessages, mountedCard, { showAllTopic: false }).length,
    [threadMessages, mountedCard],
  )

  const updateDraft = useCallback((cardId, updater) => {
    setDraftsByCardId(prev => {
      const card = mountedByCardId[cardId] || visibleCards.find(c => c.id === cardId)
      const base = ensureCardDraft(card, prev[cardId])
      const next = typeof updater === 'function' ? updater(base) : updater
      return { ...prev, [cardId]: next }
    })
  }, [mountedByCardId, visibleCards])

  const handleReloadLatest = useCallback(async () => {
    if (!mountedCard?.id) return
    const res = await loadCardDetail(mountedCard)
    const freshCard = res?.card
      ? sanitizeDeclarativeCard(res.card)
      : (latestActiveCard || mountedCard)
    setMountedByCardId(prev => ({ ...prev, [freshCard.id]: freshCard }))
    setDraftsByCardId(prev => ({
      ...prev,
      [freshCard.id]: ensureCardDraft(freshCard, prev[freshCard.id]),
    }))
    setConflictByCardId(prev => {
      const copy = { ...prev }
      delete copy[freshCard.id]
      return copy
    })
    setMissingByCardId(prev => {
      const copy = { ...prev }
      delete copy[freshCard.id]
      return copy
    })
    await onCardsRefresh?.()
    notify?.(translate('deck.toastRefreshed', { revision: freshCard.revision || 1 }), 'info')
  }, [mountedCard, latestActiveCard, loadCardDetail, onCardsRefresh, notify])

  const handleCardError = useCallback(async (card, err) => {
    if (isStaleOfferError(err)) {
      setConflictByCardId(prev => ({
        ...prev,
        [card.id]: {
          message: kernelText(err?.message) || translate('deck.conflictBannerDesc'),
          at: Date.now(),
        },
      }))
      await loadCardDetail(card)
      await onCardsRefresh?.()
      return
    }
    notify?.(kernelText(err?.message) || String(err?.message || err), 'error')
  }, [loadCardDetail, onCardsRefresh, notify])

  const finishCardMutation = useCallback(async (res, cardId, { clearDraft = false } = {}) => {
    if (res?.state) onStateUpdated?.(res.state)
    setConflictByCardId(prev => {
      const copy = { ...prev }
      delete copy[cardId]
      return copy
    })
    setMountedByCardId(prev => {
      const copy = { ...prev }
      delete copy[cardId]
      return copy
    })
    if (clearDraft) {
      setDraftsByCardId(prev => {
        const copy = { ...prev }
        delete copy[cardId]
        return copy
      })
    }
    setDeclineOpen(false)
    setDeclineReason('')
    setBusyState(prev => (prev?.cardId === cardId ? null : prev))
    await onCardsRefresh?.()
    if (tab === 'closed') await loadClosedCards()
  }, [onStateUpdated, onCardsRefresh, tab, loadClosedCards])

  const handleSubmitDecision = useCallback(async (overridePayload = null) => {
    if (!mountedCard || !actionable || busyAction) return
    const result = overridePayload
      ? { ok: true, payload: overridePayload }
      : buildDecisionSubmitPayload(mountedCard, activeDraft, {
          offerId: mountedCard.offerId,
          note: activeDraft?.note || '',
          humanApproved: true,
        })
    if (!result.ok) {
      if (result.reason === 'incomplete') {
        setMissingByCardId(prev => ({ ...prev, [mountedCard.id]: result.missingQuestionIds }))
        notify?.(translate('deck.toastIncomplete', { count: result.missingQuestionIds.length }), 'error')
      }
      return
    }
    setBusyState({ cardId: mountedCard.id, action: 'resolve' })
    try {
      const res = await rpc('resolve-card', result.payload)
      await finishCardMutation(res, mountedCard.id, { clearDraft: true })
      notify?.(translate('deck.toastResolved', { title: mountedCard.title }), 'success')
    } catch (err) {
      await handleCardError(mountedCard, err)
    } finally {
      setBusyState(prev => (prev?.cardId === mountedCard.id ? null : prev))
    }
  }, [mountedCard, actionable, busyAction, activeDraft, finishCardMutation, notify, handleCardError])

  const handleDeliveryAction = useCallback(async actionBtn => {
    if (!mountedCard || !actionable || busyAction || !actionBtn || actionBtn.blocked) return
    const note = String(activeDraft?.note || '').trim()
    if (actionBtn.requiresNote && !note) {
      notify?.(translate('deck.toastNeedNoteForChanges'), 'error')
      noteInputRef.current?.focus?.()
      return
    }
    setBusyState({ cardId: mountedCard.id, action: actionBtn.id })
    try {
      const res = await rpc('resolve-card', {
        cardId: mountedCard.id,
        offerId: mountedCard.offerId,
        action: actionBtn.id,
        ...(note ? { note } : {}),
        humanApproved: true,
        ...(actionBtn.confirmUnreviewed ? { confirmUnreviewed: true } : {}),
      })
      await finishCardMutation(res, mountedCard.id, { clearDraft: true })
      notify?.(translate('deck.toastResolved', { title: mountedCard.title }), 'success')
    } catch (err) {
      await handleCardError(mountedCard, err)
    } finally {
      setBusyState(prev => (prev?.cardId === mountedCard.id ? null : prev))
    }
  }, [mountedCard, actionable, busyAction, activeDraft, finishCardMutation, notify, handleCardError])

  const handlePlanCritique = useCallback(async () => {
    if (!mountedCard || mountedCard.kind !== 'plan' || !actionable || busyAction) return
    const focus = String(activeDraft?.note || '').trim()
    setBusyState({ cardId: mountedCard.id, action: 'critique' })
    try {
      const res = await rpc('critique-card', {
        cardId: mountedCard.id,
        offerId: mountedCard.offerId,
        ...(focus ? { focus } : {}),
      })
      if (res?.state) onStateUpdated?.(res.state)
      if (focus) {
        updateDraft(mountedCard.id, prev => ({ ...prev, note: '' }))
      }
      setThreadOpen(true)
      setThreadSubtab('chat')
      await Promise.all([
        loadCardDetail(mountedCard),
        loadThreadMessages(mountedCard),
        onCardsRefresh?.(),
      ])
      notify?.(
        res?.mode === 'reviewer'
          ? translate('deck.toastCritiqueReviewerStarted', { reviewer: res.reviewerName || '' })
          : translate('deck.toastCritiqueStarted'),
        'success',
      )
    } catch (err) {
      await handleCardError(mountedCard, err)
    } finally {
      setBusyState(prev => (prev?.cardId === mountedCard.id ? null : prev))
    }
  }, [mountedCard, actionable, busyAction, activeDraft, onStateUpdated, updateDraft, loadCardDetail, loadThreadMessages, onCardsRefresh, notify, handleCardError])

  const handlePutAside = useCallback(async (targetCard = null) => {
    const card = targetCard || mountedCard
    if (!card || card.status !== 'open' || busyState?.cardId === card.id) return
    const note = String(draftsByCardId[card.id]?.note || '').trim()
    setBusyState({ cardId: card.id, action: 'put_aside' })
    try {
      const res = await rpc('put-aside-card', {
        cardId: card.id,
        offerId: card.offerId,
        ...(note ? { note } : {}),
      })
      // Put aside explicitly preserves the user's in-progress question draft!
      await finishCardMutation(res, card.id, { clearDraft: false })
      notify?.(translate('deck.toastPutAside', { title: card.title }), 'info')
    } catch (err) {
      await handleCardError(card, err)
    } finally {
      setBusyState(prev => (prev?.cardId === card.id ? null : prev))
    }
  }, [mountedCard, busyState, draftsByCardId, finishCardMutation, notify, handleCardError])

  const handleReopen = useCallback(async (targetCard = null) => {
    const card = targetCard || mountedCard
    if (!card || card.status !== 'put_aside' || busyState?.cardId === card.id) return
    setBusyState({ cardId: card.id, action: 'reopen' })
    try {
      const res = await rpc('reopen-card', {
        cardId: card.id,
        offerId: card.offerId,
      })
      await finishCardMutation(res, card.id, { clearDraft: false })
      notify?.(translate('deck.toastReopened', { title: card.title }), 'success')
    } catch (err) {
      await handleCardError(card, err)
    } finally {
      setBusyState(prev => (prev?.cardId === card.id ? null : prev))
    }
  }, [mountedCard, busyState, finishCardMutation, notify, handleCardError])

  const handleConfirmDecline = useCallback(async () => {
    if (!mountedCard || !actionable || busyAction) return
    const note = String(activeDraft?.note || '').trim()
    const reason = String(declineReason || note).trim()
    setBusyState({ cardId: mountedCard.id, action: 'decline' })
    try {
      const res = await rpc('decline-card', {
        cardId: mountedCard.id,
        offerId: mountedCard.offerId,
        ...(reason ? { reason } : {}),
        ...(note ? { note } : {}),
      })
      await finishCardMutation(res, mountedCard.id, { clearDraft: true })
      notify?.(translate('deck.toastDeclined', { title: mountedCard.title }), 'info')
    } catch (err) {
      await handleCardError(mountedCard, err)
    } finally {
      setBusyState(prev => (prev?.cardId === mountedCard.id ? null : prev))
    }
  }, [mountedCard, actionable, busyAction, activeDraft, declineReason, finishCardMutation, notify, handleCardError])

  const handleSendThreadQuestion = useCallback(async (textOverride = '') => {
    if (!mountedCard || threadSending) return
    const fromNote = !textOverride
    const raw = String(textOverride || activeDraft?.note || '').trim()
    if (!raw) {
      setThreadOpen(true)
      setThreadSubtab('chat')
      return
    }
    if (!mountedCard.topicId && !mountedCard.todoId) {
      setThreadOpen(true)
      setThreadSubtab('audit')
      return
    }
    setThreadOpen(true)
    setThreadSubtab('chat')
    setThreadSending(true)
    setThreadError('')
    try {
      if (mountedCard.topicId) {
        const boundTopic = (state?.topics || []).find(t => t.id === mountedCard.topicId)
        await rpc('send-topic-message', {
          topicId: mountedCard.topicId,
          content: buildCardThreadMessage(mountedCard, raw),
          meta: {
            cardId: mountedCard.id,
            cardKind: mountedCard.kind,
            cardOfferId: mountedCard.offerId,
            cardThread: true,
          },
          replyToWaiting: false,
          ...(boundTopic?.executorAgentId ? { executorAgentId: boundTopic.executorAgentId } : {}),
        })
      } else if (mountedCard.todoId) {
        const res = await rpc('todo-action', {
          todoId: mountedCard.todoId,
          action: 'message_todo',
          note: buildCardThreadMessage(mountedCard, raw),
          humanApproved: true,
        })
        if (res) onStateUpdated?.(res)
      }
      if (fromNote) {
        updateDraft(mountedCard.id, prev => ({ ...prev, note: '' }))
      } else {
        setThreadInput('')
      }
      await loadThreadMessages(mountedCard)
      notify?.(translate('deck.threadSent'), 'success')
    } catch (err) {
      const msg = kernelText(err?.message) || String(err?.message || err)
      setThreadError(msg)
      notify?.(msg, 'error')
    } finally {
      setThreadSending(false)
    }
  }, [mountedCard, threadSending, activeDraft, state?.topics, onStateUpdated, updateDraft, loadThreadMessages, notify])

  // Keyboard flow inside the Deck Stage: ⇧⌘[ / ] switch card, ⌘1–4 quick decide/pick, ⌘Enter submit.
  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = e => {
      const act = resolveDeckKeyAction(e, {
        open,
        viewMode,
        nestedOverlayOpen: hasNestedOverlay(),
        busy: Boolean(busyAction),
        actionable,
      })
      if (!act) return
      e.preventDefault()
      e.stopPropagation()

      if (act.type === 'prev') {
        const nextId = stepDeckCardId(visibleCards, activeCardId, -1)
        if (nextId) {
          setActiveCardId(nextId)
          setFocusedQIdx(0)
          setDeclineOpen(false)
        }
        return
      }
      if (act.type === 'next') {
        const nextId = stepDeckCardId(visibleCards, activeCardId, 1)
        if (nextId) {
          setActiveCardId(nextId)
          setFocusedQIdx(0)
          setDeclineOpen(false)
        }
        return
      }
      if (act.type === 'submit') {
        if (mountedCard?.kind === 'decision') {
          handleSubmitDecision()
        } else if (cardActions[0] && !cardActions[0].blocked) {
          handleDeliveryAction(cardActions[0])
        }
        return
      }
      if (act.type === 'quick-slot' && mountedCard) {
        if (mountedCard.kind === 'decision') {
          // Single-question single-select: ⌘1–4 resolves immediately!
          const quick = buildQuickDecidePayload(mountedCard, act.index, {
            offerId: mountedCard.offerId,
            note: activeDraft?.note || '',
            humanApproved: true,
          })
          if (quick.ok) {
            handleSubmitDecision(quick.payload)
            return
          }
          // Multi-question / multi-select: select option 1..4 on the focused question (never bypass unanswered questions).
          const qs = Array.isArray(mountedCard.questions) ? mountedCard.questions : []
          const q = qs[focusedQIdx] || qs[0]
          const opt = q?.options?.[act.index]
          if (q && opt) {
            updateDraft(mountedCard.id, prev => {
              const nextAns = toggleOptionSelection(q, prev.answers[q.id], opt.id)
              return { ...prev, answers: { ...prev.answers, [q.id]: nextAns } }
            })
            setMissingByCardId(prev => {
              const cur = prev[mountedCard.id]
              if (!cur?.length) return prev
              return { ...prev, [mountedCard.id]: cur.filter(id => id !== q.id) }
            })
            if (!q.multiSelect && qs.length > 1) {
              const nextUnanswered = qs.findIndex((other, idx) => idx > focusedQIdx && !isQuestionAnswered(activeDraft?.answers?.[other.id]))
              if (nextUnanswered >= 0) setFocusedQIdx(nextUnanswered)
            }
          }
        } else if (cardActions[act.index] && !cardActions[act.index].blocked) {
          handleDeliveryAction(cardActions[act.index])
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    open,
    viewMode,
    busyAction,
    actionable,
    visibleCards,
    activeCardId,
    mountedCard,
    activeDraft,
    cardActions,
    focusedQIdx,
    handleSubmitDecision,
    handleDeliveryAction,
    updateDraft,
  ])

  if (!mounted) return null

  const projectById = new Map((state?.projects || []).map(p => [p.id, p]))
  const todoById = new Map((state?.todos || []).map(t => [t.id, t]))
  const topicById = new Map((state?.topics || []).map(t => [t.id, t]))

  const renderCardBadges = card => {
    const km = KIND_META[card.kind] || KIND_META.decision
    const sm = STATUS_META[card.status] || STATUS_META.open
    const proj = card.projectId ? projectById.get(card.projectId) : null
    const linkedTodo = card.todoId ? todoById.get(card.todoId) : null
    const todoNum = linkedTodo?.number ?? card.facts?.todo?.number ?? 0
    const readonlySummary = isReadOnlySummaryCard(card)
    const deliveryReasons = card.kind === 'delivery' && Array.isArray(card.facts?.deliveryState?.reasons)
      ? card.facts.deliveryState.reasons.filter(r => Boolean(DELIVERY_REASON_BADGE[r]))
      : []
    return (
      <div className="ic-deck-card-badges">
        <span className={`ic-badge ${km.tone}`} data-testid={`deck-kind-${card.kind}`}>{translate(km.key)}</span>
        <span className={`ic-badge ${sm.tone}`}>{translate(sm.key)}</span>
        {readonlySummary && (
          <span className="ic-badge info" data-testid="deck-readonly-summary-badge">{translate('deck.readonlySummaryBadge')}</span>
        )}
        {deliveryReasons.map(r => (
          <span
            key={r}
            className={`ic-badge ${DELIVERY_REASON_BADGE[r].tone}`}
            data-testid={`deck-reason-${r}`}
          >
            {translate(DELIVERY_REASON_BADGE[r].key)}
          </span>
        ))}
        <span className="ic-badge ic-mono" data-testid="deck-card-revision">r{Number(card.revision || 1)}</span>
        {todoNum > 0 && <span className="ic-badge ic-mono">#{todoNum}</span>}
        {proj && <span className="ic-badge">{proj.displayName || proj.name}</span>}
      </div>
    )
  }

  const stackDepthClass = visibleCards.length >= 3 ? 'has-depth-2' : visibleCards.length === 2 ? 'has-depth-1' : ''
  const singleQuickEligible = Boolean(
    mountedCard?.kind === 'decision'
    && actionable
    && Array.isArray(mountedCard.questions)
    && mountedCard.questions.length === 1
    && !mountedCard.questions[0].multiSelect,
  )
  const missingSet = new Set(mountedCard ? (missingByCardId[mountedCard.id] || []) : [])
  const lightboxItem = lightboxIndex >= 0 ? galleryImages[lightboxIndex] : null

  return (
    <div
      className={`ic-backdrop ic-deck-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={e => {
        if (e.target === e.currentTarget) onClose?.()
      }}
      data-testid="card-deck-backdrop"
    >
      <div
        ref={stageRef}
        className={`ic-deck-stage${viewMode === 'list' ? ' is-list-mode' : ''}${threadOpen && viewMode === 'stack' ? ' has-thread' : ''}${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={translate('deck.stageAria')}
        tabIndex={-1}
        data-testid="card-deck-stage"
        data-view-mode={viewMode}
        data-deck-tab={tab}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        {/* Top Stage Header */}
        <header className="ic-deck-topbar">
          <div className="ic-deck-topbar-left">
            <div className="ic-deck-brand">
              <span className="ic-deck-brand-icon" aria-hidden="true">
                <Layers size={15} strokeWidth={1.8} />
              </span>
              <h2 className="ic-deck-title">{translate('deck.title')}</h2>
            </div>

            <div className="ic-deck-tabs" role="tablist" aria-label={translate('deck.title')}>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'open'}
                className={`ic-deck-tab-btn${tab === 'open' ? ' active' : ''}`}
                onClick={() => { setTab('open'); setArrivedCardIds([]) }}
                data-testid="deck-tab-open"
              >
                <span>{translate('deck.tabOpen')}</span>
                <span className={`ic-deck-tab-count${tabCounts.open > 0 ? ' is-warn' : ''}`} data-testid="deck-count-open">
                  {tabCounts.open}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'put_aside'}
                className={`ic-deck-tab-btn${tab === 'put_aside' ? ' active' : ''}`}
                onClick={() => setTab('put_aside')}
                data-testid="deck-tab-put-aside"
              >
                <span>{translate('deck.tabPutAside')}</span>
                <span className="ic-deck-tab-count" data-testid="deck-count-put-aside">{tabCounts.putAside}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'closed'}
                className={`ic-deck-tab-btn${tab === 'closed' ? ' active' : ''}`}
                onClick={() => setTab('closed')}
                data-testid="deck-tab-closed"
              >
                <span>{translate('deck.tabClosed')}</span>
                <span className="ic-deck-tab-count" data-testid="deck-count-closed">{tabCounts.closed}</span>
              </button>
            </div>
          </div>

          <div className="ic-deck-topbar-right">
            <div className="ic-deck-tabs" role="tablist" aria-label={translate('deck.viewModeAria')}>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'stack'}
                className={`ic-deck-tab-btn${viewMode === 'stack' ? ' active' : ''}`}
                onClick={() => setViewMode('stack')}
                data-testid="deck-mode-stack"
              >
                <Layers size={13} aria-hidden="true" />
                <span>{translate('deck.modeStack')}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'list'}
                className={`ic-deck-tab-btn${viewMode === 'list' ? ' active' : ''}`}
                onClick={() => setViewMode('list')}
                data-testid="deck-mode-list"
              >
                <LayoutGrid size={13} aria-hidden="true" />
                <span>{translate('deck.modeList')}</span>
              </button>
            </div>

            <button
              type="button"
              className="ic-btn icon sm ghost"
              onClick={() => {
                onCardsRefresh?.()
                if (tab === 'closed') loadClosedCards()
                if (mountedCard) loadCardDetail(mountedCard)
              }}
              aria-label={translate('deck.refresh')}
              title={translate('deck.refresh')}
              data-testid="deck-refresh-btn"
            >
              <RefreshCw size={14} />
            </button>

            <button
              type="button"
              className="ic-btn icon sm ghost"
              onClick={onClose}
              aria-label={translate('deck.close')}
              title={translate('deck.close')}
              data-testid="deck-close-btn"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {/* Non-disruptive new-card arrival strip */}
        {tab === 'open' && arrivedCardIds.length > 0 && (
          <div className="ic-deck-arrival-bar" role="status" aria-live="polite" data-testid="deck-new-arrival-pill">
            <span className="ic-deck-arrival-text">
              <Sparkles size={14} aria-hidden="true" />
              <span>{translate('deck.newArrivals', { count: arrivedCardIds.length })}</span>
            </span>
            <div className="ic-deck-arrival-actions">
              <button
                type="button"
                className="ic-btn sm"
                onClick={() => {
                  const target = arrivedCardIds.at(-1)
                  if (target && visibleCards.some(c => c.id === target)) {
                    setActiveCardId(target)
                    setViewMode('stack')
                  }
                  setArrivedCardIds([])
                }}
                data-testid="deck-arrival-jump"
              >
                {translate('deck.newArrivalsJump')}
              </button>
              <button
                type="button"
                className="ic-btn sm ghost"
                onClick={() => setArrivedCardIds([])}
                data-testid="deck-arrival-dismiss"
              >
                {translate('deck.newArrivalsDismiss')}
              </button>
            </div>
          </div>
        )}

        {/* Stage Content Body */}
        <div className="ic-deck-body">
          {tab === 'closed' && loadingClosed && visibleCards.length === 0 ? (
            <div className="ic-deck-empty">
              <span className="ic-hint">{translate('deck.loading')}</span>
            </div>
          ) : visibleCards.length === 0 ? (
            <div className="ic-deck-empty" data-testid="deck-empty-state">
              <AllClearIllustration size={76} />
              <h3 className="ic-deck-empty-title">
                {tab === 'open' ? translate('deck.emptyOpenTitle')
                  : tab === 'put_aside' ? translate('deck.emptyPutAsideTitle')
                    : translate('deck.emptyClosedTitle')}
              </h3>
              <p className="ic-deck-empty-desc">
                {tab === 'open' ? translate('deck.emptyOpenDesc')
                  : tab === 'put_aside' ? translate('deck.emptyPutAsideDesc')
                    : translate('deck.emptyClosedDesc')}
              </p>
              {tab === 'open' && tabCounts.putAside > 0 && (
                <button
                  type="button"
                  className="ic-btn sm"
                  onClick={() => setTab('put_aside')}
                  data-testid="deck-empty-view-put-aside"
                >
                  <Archive size={13} aria-hidden="true" />
                  <span>{translate('deck.viewPutAsideBtn', { count: tabCounts.putAside })}</span>
                </button>
              )}
            </div>
          ) : viewMode === 'list' ? (
            <div className="ic-deck-list-grid" data-testid="deck-list-view">
              {visibleCards.map(card => {
                const isSelected = card.id === activeCardId
                const qCount = Array.isArray(card.questions) ? card.questions.length : 0
                const evCount = (Array.isArray(card.evidence) ? card.evidence.length : 0)
                return (
                  <article
                    key={card.id}
                    className={`ic-deck-list-item${isSelected ? ' is-active' : ''}`}
                    data-testid={`deck-list-card-${card.id}`}
                  >
                    <div className="ic-deck-list-item-head">
                      {renderCardBadges(card)}
                      <span className="ic-hint ic-mono">{formatShanghaiTime(card.updatedAt || card.createdAt)}</span>
                    </div>
                    <h3 className="ic-deck-list-item-title">{card.title}</h3>
                    {card.summary && <p className="ic-deck-list-item-summary">{card.summary}</p>}
                    {card.putAsideNote && card.status === 'put_aside' && (
                      <div className="ic-hint">{translate('deck.listPutAsideNote', { note: card.putAsideNote })}</div>
                    )}
                    <div className="ic-deck-list-item-foot">
                      <div className="ic-row" style={{ gap: '6px' }}>
                        {qCount > 0 && <span className="ic-badge">{translate('deck.listQuestionCount', { count: qCount })}</span>}
                        {evCount > 0 && <span className="ic-badge">{translate('deck.listEvidenceCount', { count: evCount })}</span>}
                      </div>
                      <div className="ic-row" style={{ gap: '6px' }}>
                        {card.status === 'open' && (
                          <button
                            type="button"
                            className="ic-btn sm ghost"
                            disabled={Boolean(busyAction)}
                            onClick={() => handlePutAside(card)}
                            data-testid={`deck-list-put-aside-${card.id}`}
                          >
                            <Archive size={12} aria-hidden="true" />
                            <span>{translate('deck.putAside')}</span>
                          </button>
                        )}
                        {card.status === 'put_aside' && (
                          <button
                            type="button"
                            className="ic-btn sm ghost"
                            disabled={Boolean(busyAction)}
                            onClick={() => handleReopen(card)}
                            data-testid={`deck-list-reopen-${card.id}`}
                          >
                            <RotateCcw size={12} aria-hidden="true" />
                            <span>{translate('deck.reopen')}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="ic-btn sm primary"
                          onClick={() => {
                            setActiveCardId(card.id)
                            setFocusedQIdx(0)
                            setViewMode('stack')
                          }}
                          data-testid={`deck-list-open-${card.id}`}
                        >
                          {translate('deck.listOpenCard')}
                        </button>
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>
          ) : mountedCard ? (
            <>
              {/* Stack Pager Bar */}
              <div className="ic-deck-pager" data-testid="deck-stack-pager">
                <div className="ic-deck-pager-nav">
                  <button
                    type="button"
                    className="ic-btn sm ghost"
                    disabled={visibleCards.length <= 1}
                    onClick={() => {
                      const prevId = stepDeckCardId(visibleCards, activeCardId, -1)
                      if (prevId) { setActiveCardId(prevId); setFocusedQIdx(0); setDeclineOpen(false) }
                    }}
                    title={translate('deck.prevCard')}
                    aria-label={translate('deck.prevCard')}
                    data-testid="deck-prev-btn"
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <span className="ic-deck-pager-index" data-testid="deck-pager-index">
                    {translate('deck.cardIndex', { current: Math.max(1, activeIndex + 1), total: visibleCards.length })}
                  </span>
                  <button
                    type="button"
                    className="ic-btn sm ghost"
                    disabled={visibleCards.length <= 1}
                    onClick={() => {
                      const nextId = stepDeckCardId(visibleCards, activeCardId, 1)
                      if (nextId) { setActiveCardId(nextId); setFocusedQIdx(0); setDeclineOpen(false) }
                    }}
                    title={translate('deck.nextCard')}
                    aria-label={translate('deck.nextCard')}
                    data-testid="deck-next-btn"
                  >
                    <ChevronRight size={14} />
                  </button>
                </div>

                {visibleCards.length > 1 && (
                  <div className="ic-deck-pager-dots" role="tablist" aria-label={translate('deck.title')}>
                    {visibleCards.map((c, idx) => (
                      <button
                        key={c.id}
                        type="button"
                        role="tab"
                        aria-selected={c.id === activeCardId}
                        aria-label={`${idx + 1}. ${c.title}`}
                        title={`${idx + 1}. ${c.title}`}
                        className={`ic-deck-pager-dot${c.id === activeCardId ? ' is-active' : ''}`}
                        onClick={() => { setActiveCardId(c.id); setFocusedQIdx(0); setDeclineOpen(false) }}
                        data-testid={`deck-dot-${idx}`}
                      />
                    ))}
                  </div>
                )}
              </div>

              {/* Centered Active Card + Optional Docked Thread */}
              <div className={`ic-deck-stack-layout${threadOpen ? ' has-thread' : ''}`}>
                <div className={`ic-deck-stack-shell ${stackDepthClass}`}>
                  <article
                    className="ic-deck-card"
                    data-testid="deck-active-card"
                    data-card-id={mountedCard.id}
                    data-card-kind={mountedCard.kind}
                    data-card-offer={mountedCard.offerId}
                  >
                    {/* Card Header */}
                    <div className="ic-deck-card-head">
                      <div className="ic-deck-card-meta-row">
                        {renderCardBadges(mountedCard)}
                        <div className="ic-deck-card-links">
                          <span className="ic-hint ic-mono">
                            <Clock size={11} style={{ verticalAlign: '-1px', marginRight: '4px' }} aria-hidden="true" />
                            {formatShanghaiTime(mountedCard.updatedAt || mountedCard.createdAt)}
                          </span>
                          {mountedCard.todoId && onSelectTodo && (
                            <button
                              type="button"
                              className="ic-btn sm ghost"
                              onClick={() => {
                                onClose?.()
                                onSelectTodo(mountedCard.todoId)
                              }}
                              data-testid="deck-open-todo-btn"
                            >
                              <ExternalLink size={12} aria-hidden="true" />
                              <span>{translate('deck.openTaskDrawer')}</span>
                            </button>
                          )}
                          {mountedCard.topicId && topicById.has(mountedCard.topicId) && onSelectTopic && (
                            <button
                              type="button"
                              className="ic-btn sm ghost"
                              onClick={() => {
                                onClose?.()
                                onSelectTopic(mountedCard.topicId)
                              }}
                              data-testid="deck-open-topic-btn"
                            >
                              <MessageSquare size={12} aria-hidden="true" />
                              <span>{translate('deck.openTopic')}</span>
                            </button>
                          )}
                        </div>
                      </div>

                      <h3 className="ic-deck-card-title" data-testid="deck-card-title">{mountedCard.title}</h3>
                      {mountedCard.summary && (
                        <p className="ic-deck-card-summary" data-testid="deck-card-summary">{mountedCard.summary}</p>
                      )}
                    </div>

                    {/* Stale / Conflict Alert Banners */}
                    {conflictInfo ? (
                      <div className="ic-deck-alert is-danger" role="alert" data-testid="deck-conflict-banner">
                        <div className="ic-deck-alert-main">
                          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
                          <div>
                            <div className="ic-deck-alert-title">{translate('deck.conflictBannerTitle')}</div>
                            <div className="ic-deck-alert-desc">{conflictInfo.message || translate('deck.conflictBannerDesc')}</div>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="ic-btn sm primary"
                          onClick={handleReloadLatest}
                          data-testid="deck-btn-reload-latest"
                        >
                          <RefreshCw size={12} aria-hidden="true" />
                          <span>{translate('deck.reloadLatest')}</span>
                        </button>
                      </div>
                    ) : driftInfo.drifted ? (
                      <div className="ic-deck-alert" role="status" data-testid="deck-stale-banner">
                        <div className="ic-deck-alert-main">
                          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
                          <div>
                            <div className="ic-deck-alert-title">{translate('deck.staleBannerTitle', { revision: driftInfo.latestRevision })}</div>
                            <div className="ic-deck-alert-desc">{translate('deck.staleBannerDesc')}</div>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="ic-btn sm primary"
                          onClick={handleReloadLatest}
                          data-testid="deck-btn-reload-latest"
                        >
                          <RefreshCw size={12} aria-hidden="true" />
                          <span>{translate('deck.reloadLatest')}</span>
                        </button>
                      </div>
                    ) : null}

                    {/* Terminal State Banner */}
                    {mountedCard.status === 'resolved' && (
                      <div className="ic-deck-alert is-resolved" data-testid="deck-resolved-banner">
                        <div className="ic-deck-alert-main">
                          <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
                          <div>
                            <div className="ic-deck-alert-title">
                              {translate('deck.resolvedBanner', { time: formatShanghaiTime(mountedCard.resolvedAt || mountedCard.updatedAt) })}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                    {mountedCard.status === 'declined' && (
                      <div className="ic-deck-alert is-danger" data-testid="deck-declined-banner">
                        <div className="ic-deck-alert-main">
                          <XCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
                          <div>
                            <div className="ic-deck-alert-title">
                              {translate('deck.declinedBanner', { time: formatShanghaiTime(mountedCard.declinedAt || mountedCard.updatedAt) })}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Main Declarative Card Sections */}
                    {(() => {
                      const hasVisualEvidence = evidence.comparisons.length > 0 || evidence.standaloneImages.length > 0
                      const bodyCollapsible = shouldCollapseCardBody(mountedCard.body, { hasVisualEvidence })
                      const bodyExpanded = !bodyCollapsible || Boolean(expandedBodyByCardId[mountedCard.id])
                      return (
                    <div className="ic-deck-card-sections">
                      {/* Visual-first Evidence: Before/After Comparisons & Diagrams above the fold */}
                      {hasVisualEvidence && (
                        <section className="ic-deck-evidence is-visual-first" data-testid="deck-evidence-section">
                          <div className="ic-deck-section-head" style={{ marginBottom: 0 }}>
                            <h4 className="ic-deck-section-title">{translate('deck.evidenceHeading')}</h4>
                            <div className="ic-deck-evidence-counts">
                              {evidence.comparisons.length > 0 && (
                                <span className="ic-badge accent" data-testid="deck-evidence-pairs-badge">
                                  {translate('deck.evidencePairsBadge', { count: evidence.comparisons.length })}
                                </span>
                              )}
                              {evidence.standaloneImages.length > 0 && (
                                <span className="ic-badge" data-testid="deck-evidence-diagrams-badge">
                                  {translate('deck.evidenceDiagramsBadge', { count: evidence.standaloneImages.length })}
                                </span>
                              )}
                            </div>
                          </div>
                          {evidence.comparisons.map(comp => (
                            <CardBeforeAfterCompare key={comp.id} item={comp} onZoom={openLightboxFor} />
                          ))}
                          <CardStandaloneImages
                            images={evidence.standaloneImages}
                            redactedCount={evidence.redactedCount}
                            onZoom={openLightboxFor}
                            showHeading={false}
                          />
                        </section>
                      )}

                      {/* Markdown Body (pure React RichContent, zero innerHTML/iframe; collapsible when long/visual-first) */}
                      {mountedCard.body && (
                        <div
                          className={`ic-deck-markdown-body${bodyCollapsible ? ' is-collapsible' : ''}${!bodyExpanded ? ' is-collapsed' : ''}`}
                          data-testid="deck-card-body"
                          data-collapsed={bodyExpanded ? 'false' : 'true'}
                        >
                          {bodyCollapsible && (
                            <div className="ic-deck-body-bar">
                              <span className="ic-deck-section-title">{translate('deck.bodyDetailsHeading')}</span>
                              <button
                                type="button"
                                className="ic-btn sm ghost"
                                aria-expanded={bodyExpanded}
                                onClick={() => setExpandedBodyByCardId(prev => ({ ...prev, [mountedCard.id]: !bodyExpanded }))}
                                data-testid="deck-body-toggle"
                              >
                                {bodyExpanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                                <span>{bodyExpanded ? translate('deck.bodyCollapse') : translate('deck.bodyExpand')}</span>
                              </button>
                            </div>
                          )}
                          <div className={`ic-deck-markdown-body-inner${!bodyExpanded ? ' is-collapsed' : ''}`}>
                            <RichContent content={mountedCard.body} projectId={mountedCard.projectId || ''} notify={notify} />
                          </div>
                        </div>
                      )}

                      {/* Resolution Summary for closed cards */}
                      {(mountedCard.status === 'resolved' || mountedCard.status === 'declined') && mountedCard.resolution && (
                        <div className="ic-deck-resolution-box" data-testid="deck-resolution-summary">
                          {mountedCard.resolution.action && (
                            <div><strong>{translate('deck.resolutionAction')}</strong>{mountedCard.resolution.action}</div>
                          )}
                          {mountedCard.resolution.declinedReason && (
                            <div><strong>{translate('deck.resolutionReason')}</strong>{mountedCard.resolution.declinedReason}</div>
                          )}
                          {Array.isArray(mountedCard.resolution.answers) && mountedCard.resolution.answers.map(ans => (
                            <div key={ans.questionId}>
                              <strong>{ans.prompt}: </strong>
                              <span>{[...(ans.optionLabels || ans.optionIds || []), ans.customText ? `${translate('deck.resolutionCustom')}${ans.customText}` : ''].filter(Boolean).join(' · ')}</span>
                            </div>
                          ))}
                          {mountedCard.resolution.note && (
                            <div className="ic-hint"><strong>{translate('deck.resolutionNote')}</strong>{mountedCard.resolution.note}</div>
                          )}
                        </div>
                      )}

                      {/* Multi-Question Inline Form */}
                      {Array.isArray(mountedCard.questions) && mountedCard.questions.length > 0 && actionable && activeDraft && (
                        <section className="ic-deck-questions" data-testid="deck-questions-form">
                          <div className="ic-deck-section-head" style={{ marginBottom: 0 }}>
                            <span className="ic-hint">{translate('deck.noPreselectHint')}</span>
                            {decisionEval && mountedCard.questions.length > 1 && (
                              <span className="ic-badge" data-testid="deck-questions-progress">
                                {translate('deck.questionsProgress', { answered: decisionEval.answeredCount, total: decisionEval.totalCount })}
                              </span>
                            )}
                          </div>

                          {mountedCard.questions.map((q, qIdx) => {
                            const ans = activeDraft.answers[q.id] || { optionIds: [], customOpen: false, customText: '' }
                            const isMissing = missingSet.has(q.id)
                            const isFocused = qIdx === focusedQIdx
                            return (
                              <div
                                key={q.id}
                                className={`ic-deck-question-block${isFocused ? ' is-focused' : ''}${isMissing ? ' is-missing' : ''}`}
                                onClick={() => setFocusedQIdx(qIdx)}
                                data-testid={`deck-question-${q.id}`}
                              >
                                <div className="ic-deck-q-head">
                                  <div className="ic-deck-q-prompt-wrap">
                                    {mountedCard.questions.length > 1 && (
                                      <span className="ic-deck-q-num">Q{qIdx + 1}</span>
                                    )}
                                    <span className="ic-deck-q-prompt">{q.prompt}</span>
                                  </div>
                                  <span className="ic-badge">
                                    {q.multiSelect ? translate('deck.multiSelectBadge') : translate('deck.singleSelectBadge')}
                                  </span>
                                </div>

                                {q.why && <div className="ic-deck-q-why">{q.why}</div>}
                                {q.recommendation && (
                                  <div className="ic-deck-q-rec">
                                    <strong>{translate('deck.recommendationPrefix')}</strong>
                                    {q.recommendation}
                                  </div>
                                )}

                                <div
                                  className="ic-deck-options"
                                  role={q.multiSelect ? 'group' : 'radiogroup'}
                                  aria-label={q.prompt}
                                >
                                  {(Array.isArray(q.options) ? q.options : []).map((opt, optIdx) => {
                                    const selected = ans.optionIds.includes(opt.id)
                                    const showKbd = optIdx < 4 && (singleQuickEligible || isFocused)
                                    return (
                                      <button
                                        key={opt.id}
                                        type="button"
                                        role={q.multiSelect ? 'checkbox' : 'radio'}
                                        aria-checked={selected}
                                        disabled={Boolean(busyAction)}
                                        className={`ic-deck-option${selected ? ' is-selected' : ''}${opt.default ? ' is-default-marker' : ''}`}
                                        onClick={() => {
                                          setFocusedQIdx(qIdx)
                                          updateDraft(mountedCard.id, prev => ({
                                            ...prev,
                                            answers: {
                                              ...prev.answers,
                                              [q.id]: toggleOptionSelection(q, prev.answers[q.id], opt.id),
                                            },
                                          }))
                                          if (isMissing) {
                                            setMissingByCardId(prev => ({
                                              ...prev,
                                              [mountedCard.id]: (prev[mountedCard.id] || []).filter(id => id !== q.id),
                                            }))
                                          }
                                        }}
                                        data-testid={`deck-opt-${q.id}-${opt.id}`}
                                        data-selected={selected ? 'true' : 'false'}
                                      >
                                        <span className={`ic-deck-option-indicator${q.multiSelect ? ' is-checkbox' : ''}`} aria-hidden="true">
                                          {selected && <Check size={11} strokeWidth={2.5} />}
                                        </span>
                                        <span className="ic-deck-option-body">
                                          <span className="ic-deck-option-top">
                                            <span className="ic-deck-option-label">{opt.label}</span>
                                            <span className="ic-deck-option-markers">
                                              {opt.recommended && (
                                                <span className="ic-badge accent" data-testid={`deck-opt-recommended-${q.id}-${opt.id}`}>
                                                  {translate('deck.recommendedBadge')}
                                                </span>
                                              )}
                                              {opt.default && (
                                                <span className="ic-badge" data-testid={`deck-opt-default-${q.id}-${opt.id}`}>
                                                  {translate('deck.defaultBadge')}
                                                </span>
                                              )}
                                              {opt.asBuilt && (
                                                <span className="ic-badge info">{translate('deck.asBuiltBadge')}</span>
                                              )}
                                              {showKbd && <kbd className="ic-kbd">⌘{optIdx + 1}</kbd>}
                                            </span>
                                          </span>
                                          {opt.description && <span className="ic-deck-option-desc">{opt.description}</span>}
                                          {(opt.pro || opt.con) && (
                                            <span className="ic-deck-procon">
                                              {opt.pro && (
                                                <span className="ic-deck-pro" data-testid={`deck-opt-pro-${q.id}-${opt.id}`}>
                                                  <span className="ic-deck-procon-tag">+ {translate('deck.proLabel')}</span>
                                                  <span>{opt.pro}</span>
                                                </span>
                                              )}
                                              {opt.con && (
                                                <span className="ic-deck-con" data-testid={`deck-opt-con-${q.id}-${opt.id}`}>
                                                  <span className="ic-deck-procon-tag">− {translate('deck.conLabel')}</span>
                                                  <span>{opt.con}</span>
                                                </span>
                                              )}
                                            </span>
                                          )}
                                        </span>
                                      </button>
                                    )
                                  })}

                                  {/* Mandatory inline "Something else" handwritten fallback on EVERY question */}
                                  <div
                                    className={`ic-deck-custom-wrap${ans.customOpen || ans.customText.trim() ? ' is-active' : ''}`}
                                    data-testid={`deck-custom-wrap-${q.id}`}
                                  >
                                    <button
                                      type="button"
                                      className="ic-deck-custom-toggle"
                                      aria-expanded={Boolean(ans.customOpen || ans.customText.trim())}
                                      onClick={() => {
                                        setFocusedQIdx(qIdx)
                                        updateDraft(mountedCard.id, prev => ({
                                          ...prev,
                                          answers: {
                                            ...prev.answers,
                                            [q.id]: activateCustomAnswer(q, prev.answers[q.id]),
                                          },
                                        }))
                                      }}
                                      data-testid={`deck-q-${q.id}-other-toggle`}
                                    >
                                      <span className={`ic-deck-option-indicator${q.multiSelect ? ' is-checkbox' : ''}`} aria-hidden="true">
                                        {(ans.customOpen && ans.customText.trim()) ? <Check size={11} strokeWidth={2.5} /> : null}
                                      </span>
                                      <span>{translate('deck.somethingElse')}</span>
                                    </button>
                                    {(ans.customOpen || ans.customText.trim() || !q.options?.length) && (
                                      <textarea
                                        className="ic-textarea ic-deck-custom-input"
                                        rows={2}
                                        value={ans.customText}
                                        onFocus={() => setFocusedQIdx(qIdx)}
                                        onChange={e => {
                                          const val = e.target.value
                                          updateDraft(mountedCard.id, prev => ({
                                            ...prev,
                                            answers: {
                                              ...prev.answers,
                                              [q.id]: setQuestionCustomText(q, prev.answers[q.id], val),
                                            },
                                          }))
                                          if (isMissing && val.trim()) {
                                            setMissingByCardId(prev => ({
                                              ...prev,
                                              [mountedCard.id]: (prev[mountedCard.id] || []).filter(id => id !== q.id),
                                            }))
                                          }
                                        }}
                                        placeholder={q.customPlaceholder || translate('deck.somethingElsePlaceholder')}
                                        aria-label={q.customPlaceholder || translate('deck.somethingElse')}
                                        data-testid={`deck-q-${q.id}-custom-input`}
                                        {...imeGuardProps()}
                                      />
                                    )}
                                  </div>
                                </div>

                                {isMissing && (
                                  <div className="ic-deck-q-error" role="alert" data-testid={`deck-q-error-${q.id}`}>
                                    <AlertTriangle size={13} aria-hidden="true" />
                                    <span>{translate('deck.missingAnswerHint')}</span>
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </section>
                      )}

                      {/* Non-visual Evidence (Linked Documents & Redacted Notice when no visual evidence rendered above) */}
                      {(!hasVisualEvidence && (evidence.documents.length > 0 || evidence.redactedCount > 0)) && (
                        <section className="ic-deck-evidence" data-testid="deck-evidence-section">
                          <div className="ic-deck-section-head" style={{ marginBottom: 0 }}>
                            <h4 className="ic-deck-section-title">{translate('deck.evidenceHeading')}</h4>
                          </div>
                          <CardStandaloneImages
                            images={[]}
                            redactedCount={evidence.redactedCount}
                            onZoom={openLightboxFor}
                          />
                          {evidence.documents.length > 0 && (
                            <div className="ic-deck-docs-list" data-testid="deck-evidence-docs">
                              <div className="ic-deck-section-title">
                                <FileText size={13} aria-hidden="true" />
                                <span>{translate('deck.documentsHeading')}</span>
                              </div>
                              {evidence.documents.map(doc => (
                                <DocRefCard
                                  key={doc.documentId}
                                  docId={doc.documentId}
                                  label={doc.title}
                                  projectId={mountedCard.projectId || ''}
                                  notify={notify}
                                />
                              ))}
                            </div>
                          )}
                        </section>
                      )}
                      {hasVisualEvidence && evidence.documents.length > 0 && (
                        <div className="ic-deck-docs-list" data-testid="deck-evidence-docs">
                          <div className="ic-deck-section-title">
                            <FileText size={13} aria-hidden="true" />
                            <span>{translate('deck.documentsHeading')}</span>
                          </div>
                          {evidence.documents.map(doc => (
                            <DocRefCard
                              key={doc.documentId}
                              docId={doc.documentId}
                              label={doc.title}
                              projectId={mountedCard.projectId || ''}
                              notify={notify}
                            />
                          ))}
                        </div>
                      )}

                      {/* Optional 7-Dimension Risk Self-Assessment (no aggregate score) */}
                      {mountedCard.risk && <CardRiskAssessment risk={mountedCard.risk} />}

                      {/* After-merging manual steps */}
                      {Array.isArray(mountedCard.afterSteps) && mountedCard.afterSteps.length > 0 && (
                        <section className="ic-deck-after-steps" data-testid="deck-after-steps">
                          <div className="ic-deck-section-title">{translate('deck.afterStepsHeading')}</div>
                          <ol>
                            {mountedCard.afterSteps.map((step, i) => (
                              <li key={i}>{step}</li>
                            ))}
                          </ol>
                        </section>
                      )}
                    </div>
                      )
                    })()}

                    {/* Host-Authoritative Facts Bar (Read-only, Kernel-Verified) */}
                    {(mountedCard.kind === 'delivery' || mountedCard.kind === 'note') && (
                      <CardHostFactsBar card={mountedCard} liveSnapshot={liveSnapshot} />
                    )}

                    {/* Unified Bottom `anything to add?` + Action Bar */}
                    <footer className="ic-deck-footer">
                      {actionable && (
                        <div className="ic-deck-note-row">
                          <textarea
                            ref={noteInputRef}
                            className="ic-textarea ic-deck-note-input"
                            rows={2}
                            value={activeDraft?.note || ''}
                            onChange={e => updateDraft(mountedCard.id, prev => ({ ...prev, note: e.target.value }))}
                            placeholder={translate('deck.notePlaceholder')}
                            aria-label={translate('deck.noteLabel')}
                            data-testid="deck-note-input"
                            {...imeGuardProps()}
                          />
                          {(mountedCard.topicId || mountedCard.todoId) && (
                            <button
                              type="button"
                              className="ic-btn sm"
                              disabled={threadSending || !String(activeDraft?.note || '').trim()}
                              onClick={() => handleSendThreadQuestion('')}
                              title={translate('deck.threadAskBtn')}
                              data-testid="deck-thread-ask-from-note"
                            >
                              <Send size={13} aria-hidden="true" />
                              <span>{threadSending ? translate('deck.threadSending') : translate('deck.threadAskBtn')}</span>
                            </button>
                          )}
                        </div>
                      )}

                      {/* Lightweight inline confirmation for Decline */}
                      {declineOpen && actionable && (
                        <div className="ic-deck-decline-confirm" data-testid="deck-decline-confirm">
                          <div className="ic-deck-decline-confirm-title">{translate('deck.declineConfirmTitle')}</div>
                          <div className="ic-deck-decline-confirm-row">
                            <input
                              className="ic-input"
                              value={declineReason}
                              onChange={e => setDeclineReason(e.target.value)}
                              placeholder={translate('deck.declineReasonPlaceholder')}
                              aria-label={translate('deck.declineReasonPlaceholder')}
                              data-testid="deck-decline-reason-input"
                              {...imeGuardProps(() => handleConfirmDecline())}
                            />
                            <button
                              type="button"
                              className="ic-btn sm danger"
                              disabled={Boolean(busyAction)}
                              onClick={handleConfirmDecline}
                              data-testid="deck-btn-decline-confirm"
                            >
                              {translate('deck.declineConfirmBtn')}
                            </button>
                            <button
                              type="button"
                              className="ic-btn sm ghost"
                              onClick={() => setDeclineOpen(false)}
                              data-testid="deck-btn-decline-cancel"
                            >
                              {translate('deck.declineCancelBtn')}
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="ic-deck-actions-row">
                        <div className="ic-deck-actions-secondary">
                          <button
                            type="button"
                            className={`ic-btn sm${threadOpen ? ' primary' : ' ghost'}`}
                            aria-expanded={threadOpen}
                            onClick={() => setThreadOpen(v => !v)}
                            data-testid="deck-thread-toggle"
                          >
                            <MessageSquare size={13} aria-hidden="true" />
                            <span>
                              {cardTaggedMsgCount > 0
                                ? translate('deck.threadToggleCount', { count: cardTaggedMsgCount })
                                : translate('deck.threadToggle')}
                            </span>
                          </button>

                          {actionable && mountedCard.kind === 'plan' && (
                            <button
                              type="button"
                              className="ic-btn sm ic-deck-btn-critique"
                              disabled={Boolean(busyAction)}
                              onClick={handlePlanCritique}
                              title={translate('deck.critiqueTitle')}
                              data-testid="deck-btn-critique"
                            >
                              <Sparkles size={13} aria-hidden="true" />
                              <span>{busyAction === 'critique' ? translate('deck.critiqueRunning') : translate('deck.critiqueBtn')}</span>
                            </button>
                          )}

                          {mountedCard.status === 'open' && (
                            <button
                              type="button"
                              className="ic-btn sm"
                              disabled={Boolean(busyAction)}
                              onClick={() => handlePutAside(mountedCard)}
                              data-testid="deck-btn-put-aside"
                            >
                              <Archive size={13} aria-hidden="true" />
                              <span>{translate('deck.putAside')}</span>
                            </button>
                          )}

                          {mountedCard.status === 'put_aside' && (
                            <button
                              type="button"
                              className="ic-btn sm"
                              disabled={Boolean(busyAction)}
                              onClick={() => handleReopen(mountedCard)}
                              data-testid="deck-btn-reopen"
                            >
                              <RotateCcw size={13} aria-hidden="true" />
                              <span>{translate('deck.reopen')}</span>
                            </button>
                          )}

                          {actionable && !isReadOnlySummaryCard(mountedCard) && (
                            <button
                              type="button"
                              className="ic-btn sm ghost"
                              disabled={Boolean(busyAction)}
                              onClick={() => setDeclineOpen(v => !v)}
                              data-testid="deck-btn-decline"
                            >
                              <XCircle size={13} aria-hidden="true" />
                              <span>{translate('deck.decline')}</span>
                            </button>
                          )}
                        </div>

                        {actionable && (
                          <div className="ic-deck-actions-primary">
                            {mountedCard.kind === 'decision' ? (
                              <button
                                type="button"
                                className="ic-btn primary"
                                disabled={Boolean(busyAction)}
                                onClick={() => handleSubmitDecision()}
                                data-testid="deck-btn-submit"
                              >
                                <Check size={14} aria-hidden="true" />
                                <span>
                                  {decisionEval && decisionEval.totalCount > 1
                                    ? translate('deck.submitDecisionCount', { answered: decisionEval.answeredCount, total: decisionEval.totalCount })
                                    : translate('deck.submitDecision')}
                                </span>
                                <kbd className="ic-kbd">⌘↵</kbd>
                              </button>
                            ) : (
                              cardActions.map(actBtn => {
                                const defaultLabel = actBtn.confirmUnreviewed
                                  ? translate('deck.actionApproveMergeUnreviewed')
                                  : (ACTION_LABEL_KEY[actBtn.id] ? translate(ACTION_LABEL_KEY[actBtn.id]) : actBtn.id)
                                return (
                                  <button
                                    key={actBtn.id}
                                    type="button"
                                    className={`ic-btn${actBtn.tone === 'primary' ? ' primary' : ''}`}
                                    disabled={Boolean(busyAction) || Boolean(actBtn.blocked)}
                                    title={actBtn.blocked ? translate('deck.actionBlockedHint') : undefined}
                                    onClick={() => handleDeliveryAction(actBtn)}
                                    data-testid={`deck-action-${actBtn.id}`}
                                    data-blocked={actBtn.blocked ? 'true' : 'false'}
                                  >
                                    <span>{actBtn.label || defaultLabel}</span>
                                    {!actBtn.blocked && actBtn.shortcutIndex <= 4 && <kbd className="ic-kbd">⌘{actBtn.shortcutIndex}</kbd>}
                                  </button>
                                )
                              })
                            )}
                          </div>
                        )}
                      </div>

                      <div className="ic-deck-shortcut-foot">
                        <span>{translate('deck.shortcutHint')}</span>
                        <span className="ic-mono">{mountedCard.offerId}</span>
                      </div>
                    </footer>
                  </article>
                </div>

                {/* Docked In-Card Discussion Thread & Revision Audit Panel */}
                {threadOpen && (
                  <aside
                    className="ic-deck-thread-panel"
                    aria-label={translate('deck.threadTitle')}
                    data-testid="deck-thread-panel"
                  >
                    <div className="ic-deck-thread-head">
                      <span className="ic-deck-thread-title">
                        <MessageSquare size={14} aria-hidden="true" />
                        <span>{translate('deck.threadTitle')}</span>
                      </span>
                      <div className="ic-deck-tabs" role="tablist">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={threadSubtab === 'chat'}
                          className={`ic-deck-tab-btn${threadSubtab === 'chat' ? ' active' : ''}`}
                          onClick={() => setThreadSubtab('chat')}
                          data-testid="deck-thread-tab-chat"
                        >
                          {translate('deck.threadTabChat')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={threadSubtab === 'audit'}
                          className={`ic-deck-tab-btn${threadSubtab === 'audit' ? ' active' : ''}`}
                          onClick={() => setThreadSubtab('audit')}
                          data-testid="deck-thread-tab-audit"
                        >
                          <History size={11} aria-hidden="true" />
                          <span>{translate('deck.threadTabAudit')}</span>
                        </button>
                      </div>
                    </div>

                    {threadSubtab === 'chat' ? (
                      <>
                        {mountedCard.topicId && (
                          <div className="ic-deck-thread-head" style={{ paddingTop: '7px', paddingBottom: '7px' }}>
                            <div className="ic-deck-tabs" role="tablist">
                              <button
                                type="button"
                                role="tab"
                                aria-selected={!threadShowAll}
                                className={`ic-deck-tab-btn${!threadShowAll ? ' active' : ''}`}
                                onClick={() => setThreadShowAll(false)}
                                data-testid="deck-thread-filter-card"
                              >
                                {translate('deck.threadFilterCard')}
                              </button>
                              <button
                                type="button"
                                role="tab"
                                aria-selected={threadShowAll}
                                className={`ic-deck-tab-btn${threadShowAll ? ' active' : ''}`}
                                onClick={() => setThreadShowAll(true)}
                                data-testid="deck-thread-filter-all"
                              >
                                {translate('deck.threadFilterAll')}
                              </button>
                            </div>
                          </div>
                        )}

                        <div className="ic-deck-thread-body" data-testid="deck-thread-messages">
                          {threadError && (
                            <div className="ic-deck-q-error" role="alert">{threadError}</div>
                          )}
                          {!mountedCard.topicId && !mountedCard.todoId ? (
                            <div className="ic-hint">{translate('deck.threadNoBinding')}</div>
                          ) : mountedCard.topicId ? (
                            filteredThreadMessages.length === 0 ? (
                              <div className="ic-hint" data-testid="deck-thread-empty">{translate('deck.threadEmpty')}</div>
                            ) : (
                              filteredThreadMessages.map((msg, idx) => (
                                <div
                                  key={msg.id || idx}
                                  className={`ic-deck-thread-msg${msg.role === 'user' ? ' is-user' : ''}`}
                                  data-testid={`deck-thread-msg-${idx}`}
                                >
                                  <div className="ic-deck-thread-msg-head">
                                    <strong>{msg.role === 'user' ? translate('deck.threadYou') : translate('deck.threadAgent')}</strong>
                                    <span className="ic-mono">{formatShanghaiTime(msg.createdAt || msg.at)}</span>
                                  </div>
                                  <div className="ic-deck-thread-msg-body">{stripCardThreadPrefix(msg.content)}</div>
                                </div>
                              ))
                            )
                          ) : threadTodoChat.length === 0 ? (
                            <div className="ic-hint" data-testid="deck-thread-empty">{translate('deck.threadEmpty')}</div>
                          ) : (
                            threadTodoChat.slice(-30).map((msg, idx) => (
                              <div
                                key={msg.id || idx}
                                className={`ic-deck-thread-msg${msg.role === 'user' ? ' is-user' : ''}`}
                                data-testid={`deck-thread-msg-${idx}`}
                              >
                                <div className="ic-deck-thread-msg-head">
                                  <strong>{msg.role === 'user' ? translate('deck.threadYou') : translate('deck.threadAgent')}</strong>
                                  <span className="ic-mono">{formatShanghaiTime(msg.at)}</span>
                                </div>
                                <div className="ic-deck-thread-msg-body">{stripCardThreadPrefix(msg.text)}</div>
                              </div>
                            ))
                          )}
                        </div>

                        {(mountedCard.topicId || mountedCard.todoId) && (
                          <div className="ic-deck-thread-compose">
                            {!mountedCard.topicId && mountedCard.todoId && (
                              <div className="ic-hint">{translate('deck.threadTodoWarn')}</div>
                            )}
                            <div className="ic-deck-thread-compose-row">
                              <input
                                className="ic-input"
                                value={threadInput}
                                onChange={e => setThreadInput(e.target.value)}
                                placeholder={translate('deck.threadInputPlaceholder')}
                                aria-label={translate('deck.threadInputPlaceholder')}
                                data-testid="deck-thread-input"
                                {...imeGuardProps(() => handleSendThreadQuestion(threadInput))}
                              />
                              <button
                                type="button"
                                className="ic-btn sm primary"
                                disabled={threadSending || !threadInput.trim()}
                                onClick={() => handleSendThreadQuestion(threadInput)}
                                data-testid="deck-thread-send"
                              >
                                <Send size={12} aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="ic-deck-thread-body" data-testid="deck-audit-list">
                        {observations.length === 0 ? (
                          <div className="ic-hint">{translate('deck.auditEmpty')}</div>
                        ) : (
                          observations.map(obs => (
                            <div key={obs.id} className="ic-deck-audit-item" data-testid={`deck-audit-${obs.eventKind}`}>
                              <div>
                                <strong>{AUDIT_EVENT_KEY[obs.eventKind] ? translate(AUDIT_EVENT_KEY[obs.eventKind]) : obs.eventKind}</strong>
                                <div className="ic-hint ic-mono">{obs.offerId}</div>
                              </div>
                              <span className="ic-hint ic-mono">{formatShanghaiTime(obs.createdAt)}</span>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </aside>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>

      {/* Portal Image Lightbox with gallery navigation across all verified card images */}
      <ImageLightbox
        open={Boolean(lightboxItem)}
        src={lightboxItem?.src || ''}
        alt={lightboxItem?.label || ''}
        metaText={lightboxItem?.caption || ''}
        onClose={() => setLightboxIndex(-1)}
        notify={notify}
        gallery={galleryImages.length > 1 ? {
          index: Math.max(0, lightboxIndex),
          count: galleryImages.length,
          onPrev: () => setLightboxIndex(i => (i - 1 + galleryImages.length) % galleryImages.length),
          onNext: () => setLightboxIndex(i => (i + 1) % galleryImages.length),
        } : null}
      />
    </div>
  )
}
