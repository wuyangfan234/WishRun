import { localeTag, t as translate } from '../lib/i18n/index.js'
import { kernelText, reviewCard } from '../lib/i18n/kernel.js'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  FileText,
  History,
  GripHorizontal,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react'
import { formatShanghaiTime, openWorkbenchStream, rpc } from '../lib/api.js'
import { imeGuardProps, isImeComposing } from '../lib/ime.js'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useHoldPage from './useHoldPage.js'
import useLiveRefresh from './useLiveRefresh.js'
import useDialogFocus from './useDialogFocus.js'
import useBackdropDismiss from './useBackdropDismiss.js'
import useDeckPage from './useDeckPage.js'
import { useConfirm } from './ConfirmDialog.jsx'
import CardDeckList, { KIND_LABEL_KEY, REASON_LABEL_KEY } from './CardDeckList.jsx'
import { DeckSendButton, useDeckReceipts } from './CardDeckSend.jsx'
import { AllClearIllustration, BrandMark } from './BrandIllustrations.jsx'
import { useDeskTurn, useFloatingDesk } from './useFloatingDesk.js'
import { useSelectionGlide } from './useSelectionGlide.js'
import { LoadFailed, UNKNOWN_COUNT } from './LoadState.jsx'
import RichContent, { ImageLightbox } from './RichContent.jsx'
import DocRefCard from './DocRefCard.jsx'
import { CardBeforeAfterCompare, CardHostFactsBar, CardRiskAssessment, CardStandaloneImages } from './CardDeckMedia.jsx'
import {
  activateCustomAnswer,
  buildCardThreadMessage,
  buildDecisionSubmitPayload,
  buildQuickDecidePayload,
  cardReasonIds,
  collectCardEvidence,
  countNotesLeft,
  ensureCardDraft,
  evaluateDecisionDraft,
  filterCardThreadMessages,
  filterCardsByTab,
  groupDeckCards,
  hasOfferDrifted,
  isQuestionAnswered,
  isReadNote,
  isReadOnlySummaryCard,
  isStaleOfferError,
  keepsPinnedCard,
  listPendingCards,
  reconcileActiveCardId,
  resolveCardActionButtons,
  resolveDeckKeyAction,
  sanitizeDeclarativeCard,
  setQuestionCustomText,
  shouldCollapseCardBody,
  stepDeckCardId,
  toggleOptionSelection,
} from '../lib/card-deck.js'

const KIND_TONE = Object.freeze({ decision: 'warn', delivery: 'accent', plan: 'info', note: 'neutral' })

const STATUS_META = Object.freeze({
  open: { key: 'deck.statusOpen', tone: 'warn' },
  put_aside: { key: 'deck.statusPutAside', tone: 'info' },
  resolved: { key: 'deck.statusResolved', tone: 'success' },
  declined: { key: 'deck.statusDeclined', tone: 'danger' },
})

// A note is read, not decided.
const READ_META = Object.freeze({ key: 'deck.statusRead', tone: 'success' })

const ACTION_LABEL_KEY = Object.freeze({
  confirm_ui: 'deck.actionConfirmUi',
  approve_merge: 'deck.actionApproveMerge',
  approve_deploy: 'deck.actionApproveDeploy',
  confirm_plan: 'deck.actionConfirmPlan',
  complete: 'deck.actionComplete',
  request_changes: 'deck.actionRequestChanges',
  acknowledge: 'deck.actionAcknowledge',
})

const REASON_TONE = Object.freeze({
  deploy_redline: 'danger',
  unreviewed_merge: 'danger',
  ui_confirmation: 'warn',
  merge_failed: 'warn',
  manual_merge: 'accent',
})

// After a card is handled the next one takes its place under the pointer. For this long its buttons do nothing, so a
// double click cannot answer a card nobody has read.
const NEXT_CARD_GUARD_MS = 400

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
  reply_delivered: 'deck.auditReplyDelivered',
  reply_failed: 'deck.auditReplyFailed',
  archived: 'deck.auditArchived',
  unarchived: 'deck.auditUnarchived',
})

export function hasNestedOverlay() {
  if (typeof document === 'undefined') return false
  // Only the task drawer sits under the desk. Other dialogs (including ModelSelectModal) own their shortcuts,
  // even when mounted inside the drawer or the desk. Exclude just those two dialog roots, not their children.
  return Boolean(document.querySelector(
    '.ic-model-select-backdrop:not(.is-closing) [role="dialog"], ' +
    '.ic-lightbox-backdrop:not(.is-closing), .ic-file-preview-backdrop:not(.is-closing), ' +
    '.ic-drawer-backdrop:not(.ic-todo-drawer-backdrop):not(.is-closing), .ic-confirm-backdrop:not(.is-closing), [role="alertdialog"], ' +
    '.ic-modal-backdrop:not(.is-closing), .ic-backdrop:not(.ic-deck-backdrop):not(.is-closing), ' +
    '[role="dialog"]:not(.ic-deck-stage, .ic-todo-drawer-backdrop > .ic-drawer, .is-closing, .is-closing *, [inert] *)',
  ))
}

// What 「全部已读」 did, in counts that were read back: a note that is still unread is never passed over in silence.
function readAllMessage({ read, already, changed }, left) {
  const parts = []
  const rewritten = left ? left.changed : changed.length
  if (read.length > 0) parts.push(translate('deck.readAllDone', { count: read.length }))
  else if (already.length > 0 || !rewritten) parts.push(translate('deck.readAllAlready'))
  if (left?.arrived) parts.push(translate('deck.readAllArrived', { count: left.arrived }))
  if (rewritten) parts.push(translate('deck.readAllChanged', { count: rewritten }))
  if (left?.elsewhere) parts.push(translate('deck.readAllElsewhere', { count: left.elsewhere }))
  return parts.join(localeTag() === 'en' ? ' ' : '')
}

function stripCardThreadPrefix(text) {
  return String(text || '').replace(/^\[card:[^\]]+\]\r?\n/, '')
}

export default function CardDeckStage({
  open,
  phone = false,
  overDrawer = false,
  initialCardId = '',
  focusRequest = 0,
  cards = [],
  counts = null,
  cardsError = '',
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
  const backdrop = useBackdropDismiss(onClose)
  const floating = useFloatingDesk(stageRef, mounted, phone)
  const noteInputRef = useRef(null)
  const titleRef = useRef(null)
  const cardRef = useRef(null)
  const sectionsRef = useRef(null)
  const threadRef = useRef(null)
  const { confirm, dialog: confirmDialog } = useConfirm()

  const { view, data, loading, failure, load, ensureLoaded, reset, arrivedCardIds, setArrivedCardIds } = useDeckPage({ open, cards })
  const { tab, archive } = view // tab: 'open' | 'put_aside' | 'closed'
  const tabInk = useSelectionGlide(mounted ? tab : null)
  const answered = data?.view.tab === tab && data.view.archive === archive ? data : null
  const [pane, setPane] = useState('list') // phones show one at a time: 'list' | 'detail'
  const [metaOpen, setMetaOpen] = useState(false)

  const [activeCardId, setActiveCardId] = useState('')
  useDeskTurn(stageRef, open ? activeCardId : '', phone, pane)
  const prevVisibleRef = useRef([])
  const turnedRef = useRef(false) // the user asked for another page
  const wantedRef = useRef(null) // { id, locating }: a card to open, with the page it is on still to come

  // Pinned viewed card snapshots keyed by cardId: protects against silent offer_id swaps mid-read.
  const [mountedByCardId, setMountedByCardId] = useState({})
  const [draftsByCardId, setDraftsByCardId] = useState({})
  const [threadDrafts, setThreadDrafts] = useState({})
  // #481 They live here only, also those of cards that are not on screen: the page must not reload itself over them.
  const hasDrafts = useMemo(() => Object.values(threadDrafts).some(text => String(text || '').trim())
    || Object.values(draftsByCardId).some(draft => String(draft?.note || '').trim()
      || Object.values(draft?.answers || {}).some(a => a.optionIds?.length || String(a.customText || '').trim())), [draftsByCardId, threadDrafts])
  const [missingByCardId, setMissingByCardId] = useState({})
  const [conflictByCardId, setConflictByCardId] = useState({})
  const [focusedQIdx, setFocusedQIdx] = useState(0)
  const [busyState, setBusyState] = useState(null) // { cardId, action } | null
  const [settling, setSettling] = useState(false)
  const { receipts, held, send, holdLeft, release, forget } = useDeckReceipts()
  const [leftToDecide, setLeftToDecide] = useState(0) // after the last answer, for the screen reader
  const cardsRef = useRef(cards)
  cardsRef.current = cards
  const advancedRef = useRef(false)
  const emptiedRef = useRef(false) // the last card was handled: the focus belongs to the title of the empty state
  const rowReadRef = useRef('')
  const rowNextRef = useRef(null) // { id, next }: a note that is being read on its row, and the row below it
  const [declineOpen, setDeclineOpen] = useState(false)
  const [declineReason, setDeclineReason] = useState('')
  useHoldPage('deck-drafts', hasDrafts || (open && Boolean(declineReason.trim())))

  // Live host details (observations + live delivery snapshot) & in-card thread state
  const [detailByCardId, setDetailByCardId] = useState({})
  const detailReadsRef = useRef({ asked: 0, shown: {} }) // reads are numbered; `shown` has the number on screen per card
  const [threadOpen, setThreadOpen] = useState(false)
  const [threadSubtab, setThreadSubtab] = useState('chat') // 'chat' | 'audit'
  const [threadShowAll, setThreadShowAll] = useState(false)
  const [threadMessages, setThreadMessages] = useState([])
  const [threadTodoChat, setThreadTodoChat] = useState([])
  const threadCardRef = useRef('')
  const threadInput = threadDrafts[activeCardId] || ''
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

  // At equal rank the last layer opened closes first: detail → list → task drawer. Dialogs still outrank all three.
  const deskLayer = overDrawer ? LAYER.card : LAYER.desk
  useBackLayer(open, deskLayer, handleEscape)
  const backToList = useCallback(() => {
    release()
    setPane('list')
  }, [release])
  useBackLayer(open && pane === 'detail', deskLayer, backToList) // phones: from the card to the list first
  useDialogFocus(stageRef, {
    open,
    onEscape: handleEscape,
    trap: true,
    restoreFocus: true,
    cycleTab: true,
    bodySelector: '.ic-deck-body',
  })

  // `cards` is every pending card there is, so these numbers hold on any page. Notes and handled cards are counted by the
  // kernel. The length of the page on screen is no count of anything. While the handled cards are listed, their tab says the
  // same total as the pager. null: not known, because the cards were never read (`counts` comes with them).
  const tabCounts = useMemo(() => {
    const notes = counts?.notes || 0
    return {
      open: counts && listPendingCards(cards).length,
      notes,
      putAside: counts && cards.filter(c => c.status === 'put_aside').length + counts.notesPutAside,
      closed: tab === 'closed' && archive === 'active' && answered ? answered.total : counts && counts.closed,
      groups: { ...Object.fromEntries(groupDeckCards(cards, 'open').map(g => [g.id, g.cards.length])), note: notes },
    }
  }, [cards, counts, tab, archive, answered])

  // Sanitized defensively, so forbidden raw-markup keys never enter the render tree.
  const visibleCards = useMemo(() => {
    let source = answered?.cards
    if (!source) {
      // The answer is on its way. The pending cards come first in the kernel's order too, so their part of the page is known.
      const pending = filterCardsByTab(cards, tab)
      const at = view.locateCardId ? Math.max(0, pending.findIndex(c => c.id === view.locateCardId)) : (view.page - 1) * view.pageSize
      const from = at - (at % view.pageSize)
      source = pending.slice(from, from + view.pageSize)
    }
    return filterCardsByTab(source.map(c => reviewCard(sanitizeDeclarativeCard(c))), tab)
  }, [localeTag(), answered, cards, tab, view])

  // #456 Cards that could not be read are not 「nothing waits for you」, and a 0 from before is no count to rely on.
  const loadError = failure?.message || cardsError
  const countText = n => (n === null || (loadError && n === 0) ? UNKNOWN_COUNT : n)

  const selectCard = useCallback(id => {
    wantedRef.current = null
    emptiedRef.current = false
    release()
    setActiveCardId(id)
    setFocusedQIdx(0)
    setDeclineOpen(false)
    setDeclineReason('')
  }, [release])

  const switchTab = useCallback(next => {
    prevVisibleRef.current = []
    turnedRef.current = false
    emptiedRef.current = false
    release()
    setPane('list')
    setArrivedCardIds([])
    void load({ tab: next, archive: 'active', page: 1 })
  }, [load, release, setArrivedCardIds])

  // Another page, page size or archive filter. A new page size keeps the card on screen.
  const turnPage = useCallback(patch => {
    turnedRef.current = true
    void load({ page: 1, ...patch, ...(patch.pageSize ? { locateCardId: activeCardId } : {}) })
  }, [load, activeCardId])

  const retryLoad = () => {
    onCardsRefresh?.()
    turnedRef.current = Boolean(failure)
    void load(failure?.asked)
  }

  /**
   * Opens one card wherever it is: any tab, any page, archived or not. An answer that comes after the card is on screen
   * already, or after the user went on to another one, moves nothing; the desk still needs its page of cards (#468).
   */
  const showCard = useCallback(async (id, known = cards.find(c => c.id === id)) => {
    prevVisibleRef.current = []
    turnedRef.current = false
    selectCard(id)
    setPane('detail')
    const wanted = { id, locating: false }
    wantedRef.current = wanted
    let card = known
    if (!card) {
      try {
        card = (await rpc('get-card', { cardId: id })).card
      } catch (err) {
        if (wantedRef.current !== wanted) return ensureLoaded()
        notify?.(kernelText(err?.message) || String(err?.message || err), 'error')
        selectCard('')
        setPane('list')
        void load({ tab: 'open', archive: 'active', page: 1 })
        return
      }
      if (wantedRef.current !== wanted) return ensureLoaded()
    }
    wanted.locating = true
    const active = card.status === 'open' || card.status === 'put_aside'
    await load({ tab: active ? card.status : 'closed', archive: card.archivedAt ? 'archived' : 'active', page: 1, locateCardId: id })
  }, [cards, load, ensureLoaded, selectCard, notify])

  // On open: start on the first page, or on the card that was asked for (`?card=<id>`, a notification, a task's button).
  // A later request while the desk is open only moves to its card.
  const wasOpenRef = useRef(false)
  const focusRequestRef = useRef(focusRequest)
  useEffect(() => {
    const opening = open && !wasOpenRef.current
    if (opening) {
      reset()
      prevVisibleRef.current = []
      turnedRef.current = false
      setMountedByCardId({})
      setConflictByCardId({})
      setDeclineOpen(false)
      setDeclineReason('')
      setLightboxIndex(-1)
      setSettling(false)
      setLeftToDecide(0)
      onCardsRefresh?.()
    }
    if (open && initialCardId && (opening || focusRequest !== focusRequestRef.current)) {
      void showCard(initialCardId)
    } else if (opening) {
      wantedRef.current = null
      setPane('list')
      void load()
    }
    focusRequestRef.current = focusRequest
    wasOpenRef.current = open
  }, [open, initialCardId, focusRequest, onCardsRefresh, reset, load, showCard])

  // Non-disruptive reconciliation: newly arrived cards NEVER steal focus from the card being read.
  // Before paint, so the empty state does not flash between a handled card and the next one.
  useLayoutEffect(() => {
    if (!open) {
      prevVisibleRef.current = []
      emptiedRef.current = false
      release()
      return
    }
    // A phone shows the tick on the card itself, so the card stays until that has been seen.
    if (held?.id === activeCardId && !visibleCards.some(c => c.id === held.id)) {
      holdLeft()
      return
    }
    const wanted = wantedRef.current
    if (wanted) {
      if (!visibleCards.some(c => c.id === wanted.id) && (loading || !wanted.locating)) return
      wantedRef.current = null
    }
    if (loading && (turnedRef.current || (answered && answered.view !== view))) return // another page is on its way
    if (turnedRef.current) {
      turnedRef.current = false
      prevVisibleRef.current = visibleCards
      if (!visibleCards.some(c => c.id === activeCardId)) selectCard(visibleCards[0]?.id || '')
      return
    }
    // This page has just emptied and there are others: the one to step back to is being read.
    if (visibleCards.length === 0 && answered?.total > 0) return
    const { activeCardId: nextId } = reconcileActiveCardId({
      currentCardId: activeCardId,
      nextCards: visibleCards,
      previousCards: prevVisibleRef.current,
      notesApart: tab === 'open',
    })
    const leftList = prevVisibleRef.current.some(c => c.id === activeCardId)
    if (!nextId && leftList && tab === 'open' && view.page > 1 && tabCounts.open > 0) {
      // Only notes are left on this page, but something still waits on the first one: go on there.
      void load({ page: 1 })
      return
    }
    prevVisibleRef.current = visibleCards
    if (nextId === activeCardId) return
    // The card on screen was handled, here or elsewhere, and the next one came up by itself. Decided here and not when
    // the answer returns: the pushed refresh can be faster, and by then the user may have opened another card.
    const handled = leftList && activeCardId !== rowReadRef.current
    advancedRef.current = handled
    selectCard(nextId)
    if (nextId) return
    emptiedRef.current = handled
    setPane('list')
  }, [open, tab, view, loading, answered, visibleCards, activeCardId, held, tabCounts.open, selectCard, load, holdLeft, release])

  // A note was read on its row and the row is gone, with the button that was pressed: go on with the row below it.
  useLayoutEffect(() => {
    const read = rowNextRef.current
    if (!read || visibleCards.some(c => c.id === read.id)) return
    rowNextRef.current = null
    const row = read.next && stageRef.current?.querySelector(`[data-row-id="${read.next}"]`)
    ;(row || stageRef.current)?.focus({ preventScroll: !row })
  }, [visibleCards])

  // Only news while another card is being read. One that was read or decided since then has left the list already.
  const newArrivals = activeCardId ? arrivedCardIds.filter(id => id !== activeCardId) : []

  const latestActiveCard = useMemo(
    () => visibleCards.find(c => c.id === activeCardId) || (held?.id === activeCardId ? held : null),
    [visibleCards, activeCardId, held],
  )

  // Pin the viewed snapshot when a card is first opened so backend revisions show a clear stale prompt
  // instead of silently swapping offerId underneath the user's cursor.
  // Sync whenever something happened to the card itself (status, archive, answer delivered) so what is said and offered
  // about it stays truthful.
  useEffect(() => {
    if (!latestActiveCard) return
    setMountedByCardId(prev => {
      const existing = prev[latestActiveCard.id]
      if (existing && keepsPinnedCard(existing, latestActiveCard)) return prev
      return { ...prev, [latestActiveCard.id]: latestActiveCard }
    })
  }, [latestActiveCard])

  // The same rule while rendering, so the pinned version is never shown for a frame after the card has moved on.
  const mountedCard = useMemo(() => {
    if (!latestActiveCard) return null
    const pinned = mountedByCardId[latestActiveCard.id]
    return pinned && keepsPinnedCard(pinned, latestActiveCard) ? pinned : latestActiveCard
  }, [latestActiveCard, mountedByCardId])

  // #464 On a phone the toasts lie over the desk. This tells them where to start: below the bars at the top and, while a
  // card is up, below 「back to list」. Bars come and go, which changes the height of the body.
  const hasCard = Boolean(mountedCard)
  useLayoutEffect(() => {
    const body = open && stageRef.current?.querySelector('.ic-deck-body')
    if (!body) return undefined
    const shell = body.closest('.ic-shell')
    if (!shell) return undefined
    const tell = () => {
      const back = body.querySelector('.ic-deck-back')
      let end = back?.offsetHeight || 0
      // offsetTop starts at the padding edge. Include the floating frame's
      // border, but never the temporary transform of the entry animation.
      for (let el = end ? back : body; el; el = el.offsetParent) {
        end += el.offsetTop + (el.offsetParent?.clientTop || 0)
      }
      shell.style.setProperty('--deck-head-end', `${end}px`)
    }
    tell()
    const sizes = new ResizeObserver(tell)
    sizes.observe(body)
    sizes.observe(stageRef.current.parentElement)
    return () => {
      sizes.disconnect()
      shell.style.removeProperty('--deck-head-end')
    }
  }, [open, pane, hasCard])

  const openCard = useCallback(id => {
    // Coming from the list with nothing filled in: show the card as it is now, not the version pinned earlier.
    if (pane === 'list' && !draftsByCardId[id]) {
      setMountedByCardId(prev => {
        const copy = { ...prev }
        delete copy[id]
        return copy
      })
    }
    selectCard(id)
    setPane('detail')
  }, [pane, draftsByCardId, selectCard])

  // Another card: read it from the top. When handling the last one brought it up, the focus goes to its title.
  useLayoutEffect(() => {
    threadCardRef.current = open ? activeCardId : ''
    setMetaOpen(false)
    setThreadOpen(false)
    setThreadShowAll(false)
    setThreadSubtab('chat')
    setThreadError('')
    setThreadMessages([])
    setThreadTodoChat([])
    if (!open) return undefined
    if (cardRef.current) cardRef.current.scrollTop = 0
    if (sectionsRef.current) sectionsRef.current.scrollTop = 0
    stageRef.current?.querySelector('[data-row-id][aria-current]')?.scrollIntoView({ block: 'nearest' })
    if (!advancedRef.current) return undefined
    advancedRef.current = false
    if (!activeCardId) return undefined
    titleRef.current?.focus({ preventScroll: true })
    setSettling(true)
    const timer = setTimeout(() => setSettling(false), NEXT_CARD_GUARD_MS)
    return () => {
      clearTimeout(timer)
      setSettling(false)
    }
  }, [open, activeCardId])

  // The last card was handled. The pressed button has gone with it, and nothing follows: the title of the empty state
  // says so. That title comes and goes while the page is read again.
  useLayoutEffect(() => {
    if (!open || !emptiedRef.current || (document.activeElement && document.activeElement !== document.body)) return
    titleRef.current?.focus({ preventScroll: true })
  })

  // On a phone the other pane has just been hidden together with the focused control.
  useEffect(() => {
    const active = document.activeElement
    if (!open || emptiedRef.current || (active && active !== document.body && active.getClientRects().length > 0)) return
    const target = pane === 'detail' ? titleRef.current : stageRef.current?.querySelector('[data-row-id][tabindex="0"]')
    target?.focus({ preventScroll: true })
  }, [open, pane])

  useEffect(() => {
    if (threadOpen) threadRef.current?.scrollIntoView({ block: 'start' })
  }, [threadOpen])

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
  const locked = Boolean(busyAction) || settling
  // The button that was pressed: a spinner until the kernel has answered, a tick once it has said yes.
  const phaseOf = action => (busyAction !== action ? '' : receipts[mountedCard.id] === 'done' ? 'done' : 'busy')
  // Until the next card may be answered its buttons are `disabled`; the focus is on its title. While an answer is on its
  // way they only refuse to act, so whatever was pressed keeps the focus.
  const lockProps = { disabled: settling, 'aria-disabled': Boolean(busyAction) || undefined }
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

  // Fetch card detail (observations + live host facts when bound to a todo). An answer that arrives after one to a later
  // request does not replace it.
  const loadCardDetail = useCallback(async card => {
    if (!card?.id) return null
    const reads = detailReadsRef.current
    const asked = ++reads.asked
    try {
      const res = await rpc('get-card', {
        cardId: card.id,
        includeObservations: true,
        includeLiveFacts: Boolean(card.todoId),
      })
      if (res?.card && asked > (reads.shown[card.id] || 0)) {
        reads.shown[card.id] = asked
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
    if (!card?.id || card.id !== threadCardRef.current) return
    setThreadError('')
    try {
      if (card.topicId) {
        const res = await rpc('list-topic-messages', { topicId: card.topicId, limit: 80 })
        if (card.id !== threadCardRef.current) return
        setThreadMessages(Array.isArray(res?.messages) ? res.messages : [])
      } else {
        setThreadMessages([])
      }
      if (card.todoId) {
        const res = await rpc('get-todo-detail', { todoId: card.todoId })
        if (card.id !== threadCardRef.current) return
        setThreadTodoChat(Array.isArray(res?.todo?.buildChat) ? res.todo.buildChat : [])
      } else {
        setThreadTodoChat([])
      }
    } catch (err) {
      if (card.id === threadCardRef.current) setThreadError(String(err?.message || err))
    }
  }, [])

  useEffect(() => {
    if (!open || !mountedCard?.id) return
    if (threadOpen || mountedCard.topicId) {
      loadThreadMessages(mountedCard)
    }
  }, [open, mountedCard?.id, mountedCard?.topicId, mountedCard?.todoId, threadOpen, loadThreadMessages])

  // #481 The card on screen and its thread. The page of cards is read again by useDeckPage, drafts are kept by card.
  useLiveRefresh(() => {
    loadCardDetail(mountedCard)
    if (threadOpen || mountedCard.topicId) loadThreadMessages(mountedCard)
  }, Boolean(open && mountedCard?.id))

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

  const threadLabel = phone
    ? (cardTaggedMsgCount ? translate('deck.threadShortCount', { count: cardTaggedMsgCount }) : translate('deck.threadTabChat'))
    : (cardTaggedMsgCount ? translate('deck.threadToggleCount', { count: cardTaggedMsgCount }) : translate('deck.threadToggle'))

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
      ? reviewCard(sanitizeDeclarativeCard(res.card))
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

  // Only what belongs to the handled cards: the user may be on another one by now.
  const finishCardMutation = useCallback(async (res, cardIds, { clearDraft = false, locateCardId = '' } = {}) => {
    if (res?.state) onStateUpdated?.(res.state)
    const forget = prev => {
      const copy = { ...prev }
      for (const id of [cardIds].flat()) delete copy[id]
      return copy
    }
    setConflictByCardId(forget)
    setMountedByCardId(forget)
    if (clearDraft) setDraftsByCardId(forget)
    await Promise.all([onCardsRefresh?.(), load(locateCardId ? { locateCardId } : null)])
  }, [onStateUpdated, onCardsRefresh, load])

  const endBusy = useCallback(cardId => {
    setBusyState(prev => (prev?.cardId === cardId ? null : prev))
    forget(cardId)
  }, [forget])

  /** Sends what takes `card` off the list it is on. Without that list on screen the pressed button shows the tick. */
  const sendCard = useCallback((card, name, payload) => send(card, name, payload, {
    keep: !stageRef.current?.querySelector('[data-testid="deck-list"]')?.getClientRects().length,
  }), [send])

  // The toast says what was done, the focus is on the next card. This says how much is left.
  const announceLeft = useCallback(cardId => {
    setLeftToDecide(listPendingCards(cardsRef.current).filter(c => c.id !== cardId).length)
  }, [])

  const handleSubmitDecision = useCallback(async (overridePayload = null) => {
    if (!mountedCard || !actionable || locked) return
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
        const first = (mountedCard.questions || []).findIndex(q => q.id === result.missingQuestionIds[0])
        if (first >= 0) {
          setFocusedQIdx(first)
          sectionsRef.current?.querySelectorAll('.ic-deck-question-block')[first]?.scrollIntoView({ block: 'nearest' })
        }
      }
      return
    }
    setBusyState({ cardId: mountedCard.id, action: 'resolve' })
    try {
      const res = await sendCard(mountedCard, 'resolve-card', result.payload)
      await finishCardMutation(res, mountedCard.id, { clearDraft: true })
      announceLeft(mountedCard.id)
      if (res.replyDelivered === false) {
        // The decision stands; only its message to the topic is missing. Show the closed card, which offers it again.
        await showCard(mountedCard.id, res.card)
        notify?.(translate('deck.replyUndelivered'), 'error')
        return
      }
      notify?.(translate('deck.toastResolved', { title: mountedCard.title }), 'success')
    } catch (err) {
      await handleCardError(mountedCard, err)
    } finally {
      endBusy(mountedCard.id)
    }
  }, [mountedCard, actionable, locked, activeDraft, sendCard, finishCardMutation, announceLeft, showCard, notify, handleCardError, endBusy])

  const handleResendReply = useCallback(async () => {
    if (!mountedCard || busyAction) return
    setBusyState({ cardId: mountedCard.id, action: 'resend' })
    try {
      const res = await rpc('resend-card-reply', { cardId: mountedCard.id })
      // Sending it again puts the card first in the list: go there with it.
      await Promise.all([finishCardMutation(res, mountedCard.id, { locateCardId: mountedCard.id }), loadCardDetail(mountedCard)])
      if (res.replyDelivered) notify?.(translate('deck.toastReplyResent'), 'success')
      else notify?.(translate('deck.toastReplyFailedAgain', { error: kernelText(res.replyError) || res.replyError }), 'error')
    } catch (err) {
      await handleCardError(mountedCard, err)
    } finally {
      endBusy(mountedCard.id)
    }
  }, [mountedCard, busyAction, finishCardMutation, loadCardDetail, notify, handleCardError, endBusy])

  const handleDeliveryAction = useCallback(async actionBtn => {
    if (!mountedCard || !actionable || locked || !actionBtn || actionBtn.blocked) return
    const note = String(activeDraft?.note || '').trim()
    if (actionBtn.requiresNote && !note) {
      notify?.(translate('deck.toastNeedNoteForChanges'), 'error')
      noteInputRef.current?.focus?.()
      return
    }
    if (actionBtn.confirmUnreviewed && !await confirm({
      title: translate('deck.confirmUnreviewedTitle'),
      message: translate('deck.confirmUnreviewedMessage', { title: mountedCard.title }),
      confirmLabel: translate('deck.actionApproveMergeUnreviewed'),
      testId: 'deck-confirm-unreviewed',
    })) return
    setBusyState({ cardId: mountedCard.id, action: actionBtn.id })
    try {
      const res = await sendCard(mountedCard, 'resolve-card', {
        cardId: mountedCard.id,
        offerId: mountedCard.offerId,
        action: actionBtn.id,
        ...(note ? { note } : {}),
        humanApproved: true,
        ...(actionBtn.confirmUnreviewed ? { confirmUnreviewed: true } : {}),
      })
      await finishCardMutation(res, mountedCard.id, { clearDraft: true })
      announceLeft(mountedCard.id)
      notify?.(translate(mountedCard.kind === 'note' ? 'deck.toastRead' : 'deck.toastResolved', { title: mountedCard.title }), 'success')
    } catch (err) {
      await handleCardError(mountedCard, err)
    } finally {
      endBusy(mountedCard.id)
    }
  }, [mountedCard, actionable, locked, activeDraft, confirm, sendCard, finishCardMutation, announceLeft, notify, handleCardError, endBusy])

  // 「已读」 on a note's row, without opening it. The focus moves on to the row that takes its place.
  const handleReadNote = useCallback(async card => {
    if (busyState || settling) return
    const rows = visibleCards.filter(c => c.id !== card.id)
    const neighbour = rows[Math.min(visibleCards.findIndex(c => c.id === card.id), rows.length - 1)]
    rowReadRef.current = card.id
    rowNextRef.current = { id: card.id, next: neighbour?.id || '' }
    setBusyState({ cardId: card.id, action: 'acknowledge' })
    try {
      const res = await sendCard(card, 'resolve-card', { cardId: card.id, offerId: card.offerId, action: 'acknowledge', humanApproved: true })
      await finishCardMutation(res, card.id, { clearDraft: true })
      notify?.(translate('deck.toastRead', { title: card.title }), 'success')
    } catch (err) {
      rowNextRef.current = null
      await handleCardError(card, err)
    } finally {
      setBusyState(null)
      forget(card.id)
    }
  }, [busyState, settling, visibleCards, sendCard, finishCardMutation, notify, handleCardError, forget])

  // 「全部已读」: the notes on this page at this moment, in the versions listed. One that arrives or is rewritten after the
  // click stays unread, and so does every note on another page: the message says how many.
  const handleReadAll = useCallback(async () => {
    if (busyState || settling) return
    const sent = visibleCards.filter(c => c.kind === 'note')
    const seenAt = data?.capturedAt || 0
    // The notes leave the list one by one. Step off an open one first, or the detail would follow them and load each.
    if (mountedCard?.kind === 'note') selectCard(listPendingCards(visibleCards)[0]?.id || '')
    // The button is disabled now and goes away with its notes: the keyboard stays inside the desk.
    stageRef.current?.focus({ preventScroll: true })
    setBusyState({ cardId: '', action: 'read_all' })
    try {
      const res = await rpc('acknowledge-cards', { items: sent.map(c => ({ cardId: c.id, offerId: c.offerId })) })
      const [left] = await Promise.all([
        rpc('list-cards', { kind: 'note', status: 'open', page: 1, pageSize: 200 })
          .then(({ cards: open, total }) => countNotesLeft(sent, open, { total, seenAt }), () => null),
        finishCardMutation(res, res.read, { clearDraft: true }),
      ])
      notify?.(readAllMessage(res, left), res.read.length > 0 ? 'success' : 'info')
    } catch (err) {
      await onCardsRefresh?.()
      notify?.(kernelText(err?.message) || String(err?.message || err), 'error')
    } finally {
      setBusyState(prev => (prev?.action === 'read_all' ? null : prev))
    }
  }, [busyState, settling, visibleCards, data, mountedCard, selectCard, finishCardMutation, onCardsRefresh, notify])

  // Files a handled card away, or brings it back. Reversible, so it asks nothing.
  const handleArchive = useCallback(async () => {
    const card = mountedCard
    if (!card || actionable || locked) return
    setBusyState({ cardId: card.id, action: 'archive' })
    try {
      const res = await sendCard(card, card.archivedAt ? 'unarchive-card' : 'archive-card', { cardId: card.id })
      await finishCardMutation(res, card.id)
      if (archive === 'all') await loadCardDetail(card) // it stays in this list, with one more line in its history
      notify?.(translate(card.archivedAt ? 'deck.toastUnarchived' : 'deck.toastArchived', { title: card.title }), 'success')
    } catch (err) {
      await handleCardError(card, err)
    } finally {
      endBusy(card.id)
    }
  }, [mountedCard, actionable, locked, archive, sendCard, finishCardMutation, loadCardDetail, notify, handleCardError, endBusy])

  const handlePlanCritique = useCallback(async () => {
    if (!mountedCard || mountedCard.kind !== 'plan' || !actionable || locked) return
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
      endBusy(mountedCard.id)
    }
  }, [mountedCard, actionable, locked, activeDraft, onStateUpdated, updateDraft, loadCardDetail, loadThreadMessages, onCardsRefresh, notify, handleCardError, endBusy])

  const handlePutAside = useCallback(async () => {
    const card = mountedCard
    if (!card || card.status !== 'open' || locked) return
    const note = String(draftsByCardId[card.id]?.note || '').trim()
    setBusyState({ cardId: card.id, action: 'put_aside' })
    try {
      const res = await sendCard(card, 'put-aside-card', {
        cardId: card.id,
        offerId: card.offerId,
        ...(note ? { note } : {}),
      })
      // Put aside explicitly preserves the user's in-progress question draft!
      await finishCardMutation(res, card.id, { clearDraft: false })
      announceLeft(card.id)
      notify?.(translate('deck.toastPutAside', { title: card.title }), 'info')
    } catch (err) {
      await handleCardError(card, err)
    } finally {
      endBusy(card.id)
    }
  }, [mountedCard, locked, draftsByCardId, sendCard, finishCardMutation, announceLeft, notify, handleCardError, endBusy])

  const handleReopen = useCallback(async () => {
    const card = mountedCard
    if (!card || card.status !== 'put_aside' || locked) return
    setBusyState({ cardId: card.id, action: 'reopen' })
    try {
      const res = await sendCard(card, 'reopen-card', {
        cardId: card.id,
        offerId: card.offerId,
      })
      await finishCardMutation(res, card.id, { clearDraft: false })
      notify?.(translate('deck.toastReopened', { title: card.title }), 'success')
    } catch (err) {
      await handleCardError(card, err)
    } finally {
      endBusy(card.id)
    }
  }, [mountedCard, locked, sendCard, finishCardMutation, notify, handleCardError, endBusy])

  const handleConfirmDecline = useCallback(async () => {
    if (!mountedCard || !actionable || locked) return
    const note = String(activeDraft?.note || '').trim()
    const reason = String(declineReason || note).trim()
    setBusyState({ cardId: mountedCard.id, action: 'decline' })
    try {
      const res = await sendCard(mountedCard, 'decline-card', {
        cardId: mountedCard.id,
        offerId: mountedCard.offerId,
        ...(reason ? { reason } : {}),
        ...(note ? { note } : {}),
      })
      await finishCardMutation(res, mountedCard.id, { clearDraft: true })
      announceLeft(mountedCard.id)
      notify?.(translate('deck.toastDeclined', { title: mountedCard.title }), 'info')
    } catch (err) {
      await handleCardError(mountedCard, err)
    } finally {
      endBusy(mountedCard.id)
    }
  }, [mountedCard, actionable, locked, activeDraft, declineReason, sendCard, finishCardMutation, announceLeft, notify, handleCardError, endBusy])

  const handleSendThreadQuestion = useCallback(async (textOverride = '') => {
    // A card without a topic has nobody to ask: a message to its task is an instruction, and that closes the card.
    if (!mountedCard?.topicId || threadSending) return
    const fromNote = !textOverride
    const raw = String(textOverride || activeDraft?.note || '').trim()
    if (!raw) {
      setThreadOpen(true)
      setThreadSubtab('chat')
      return
    }
    setThreadOpen(true)
    setThreadSubtab('chat')
    setThreadSending(true)
    setThreadError('')
    try {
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
      if (fromNote) {
        updateDraft(mountedCard.id, prev => ({ ...prev, note: '' }))
      } else {
        setThreadDrafts(prev => prev[mountedCard.id] === textOverride ? { ...prev, [mountedCard.id]: '' } : prev)
      }
      await loadThreadMessages(mountedCard)
      notify?.(translate('deck.threadSent'), 'success')
    } catch (err) {
      const msg = kernelText(err?.message) || String(err?.message || err)
      if (threadCardRef.current === mountedCard.id) setThreadError(msg)
      notify?.(msg, 'error')
    } finally {
      setThreadSending(false)
    }
  }, [mountedCard, threadSending, activeDraft, state?.topics, updateDraft, loadThreadMessages, notify])

  // Keyboard flow inside the Deck Stage: ⇧⌘[ / ] switch card, ⌘1–4 quick decide/pick, ⌘Enter submit.
  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = e => {
      // A shortcut cannot decide a card whose details are hidden behind the mobile list.
      if (!titleRef.current?.getClientRects().length || isImeComposing({ nativeEvent: e, currentTarget: e.target })) return
      const act = resolveDeckKeyAction(e, {
        open,
        nestedOverlayOpen: hasNestedOverlay(),
        busy: locked,
        actionable,
      })
      if (!act) return
      e.preventDefault()
      e.stopPropagation()

      if (act.type === 'prev' || act.type === 'next') {
        const nextId = stepDeckCardId(visibleCards, activeCardId, act.type === 'next' ? 1 : -1)
        if (nextId) selectCard(nextId)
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
    locked,
    actionable,
    visibleCards,
    activeCardId,
    mountedCard,
    activeDraft,
    cardActions,
    focusedQIdx,
    handleSubmitDecision,
    handleDeliveryAction,
    selectCard,
    updateDraft,
  ])

  if (!mounted) return null

  const projectById = new Map((state?.projects || []).map(p => [p.id, p]))
  const todoById = new Map((state?.todos || []).map(t => [t.id, t]))
  const topicById = new Map((state?.topics || []).map(t => [t.id, t]))

  const renderCardBadges = card => {
    const sm = isReadNote(card) ? READ_META : STATUS_META[card.status] || STATUS_META.open
    const proj = card.projectId ? projectById.get(card.projectId) : null
    const linkedTodo = card.todoId ? todoById.get(card.todoId) : null
    const todoNum = linkedTodo?.number ?? card.facts?.todo?.number ?? 0
    const readonlySummary = isReadOnlySummaryCard(card)
    return (
      <div className="ic-deck-card-badges">
        <span className={`ic-badge ${KIND_TONE[card.kind] || KIND_TONE.decision}`} data-testid={`deck-kind-${card.kind}`}>{translate(KIND_LABEL_KEY[card.kind] || KIND_LABEL_KEY.decision)}</span>
        <span className={`ic-badge ${sm.tone}`}>{translate(sm.key)}</span>
        {readonlySummary && (
          <span className="ic-badge info" data-testid="deck-readonly-summary-badge">{translate('deck.readonlySummaryBadge')}</span>
        )}
        {card.archivedAt > 0 && <span className="ic-badge" data-testid="deck-archived-badge">{translate('deck.archivedBadge')}</span>}
        {cardReasonIds(card).map(r => (
          <span
            key={r}
            className={`ic-badge ${REASON_TONE[r]}`}
            data-testid={`deck-reason-${r}`}
          >
            {translate(REASON_LABEL_KEY[r])}
          </span>
        ))}
        <span className="ic-badge ic-mono" title={card.offerId} data-testid="deck-card-revision">r{Number(card.revision || 1)}</span>
        {todoNum > 0 && <span className="ic-badge ic-mono">#{todoNum}</span>}
        {proj && <span className="ic-badge">{proj.displayName || proj.name}</span>}
      </div>
    )
  }

  const singleQuickEligible = Boolean(
    mountedCard?.kind === 'decision'
    && actionable
    && Array.isArray(mountedCard.questions)
    && mountedCard.questions.length === 1
    && !mountedCard.questions[0].multiSelect,
  )
  const missingSet = new Set(mountedCard ? (missingByCardId[mountedCard.id] || []) : [])
  const lightboxItem = lightboxIndex >= 0 ? galleryImages[lightboxIndex] : null
  const empty = {
    open: tabCounts.open > 0 ? { title: 'deck.emptyPageTitle', desc: 'deck.emptyPageDesc' }
      : { title: 'deck.emptyOpenTitle', desc: tabCounts.notes > 0 ? 'deck.emptyOpenNotesDesc' : 'deck.emptyOpenDesc' },
    put_aside: { title: 'deck.emptyPutAsideTitle', desc: 'deck.emptyPutAsideDesc' },
    closed: archive === 'archived' ? { title: 'deck.emptyArchivedTitle', desc: 'deck.emptyArchivedDesc' }
      : { title: 'deck.emptyClosedTitle', desc: 'deck.emptyClosedDesc' },
  }[tab]

  const renderLoadFailed = stale => (
    <LoadFailed title={translate('deck.loadFailed')} error={loadError} stale={stale} busy={loading} onRetry={retryLoad} testId="deck-load-failed" />
  )

  return (
    <div
      className={`ic-backdrop ic-deck-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      {...backdrop}
      data-testid="card-deck-backdrop"
    >
      <div
        ref={stageRef}
        className={`ic-deck-stage${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={translate('deck.stageAria')}
        tabIndex={-1}
        data-testid="card-deck-stage"
        data-quiet={tab === 'open' && tabCounts.open === 0 && tabCounts.notes === 0 && !mountedCard && !activeCardId && !visibleCards.length && !settling || undefined}
        data-deck-tab={tab}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
      >
        {/* Top Stage Header */}
        <header className="ic-deck-topbar" {...floating.header}>
          <div className="ic-deck-topbar-left">
            <div className="ic-deck-brand">
              <span className="ic-deck-brand-icon" aria-hidden="true">
                <BrandMark size={30} />
              </span>
              <h2 className="ic-deck-title">{translate('deck.title')}</h2>
            </div>

            {/* With large text the row scrolls on a phone: a tab that is tapped comes into view whole. */}
            <div
              className="ic-deck-tabs"
              role="tablist"
              aria-label={translate('deck.title')}
              onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || event.metaKey || event.ctrlKey || event.altKey) return
                const tabs = [...event.currentTarget.querySelectorAll('[role="tab"]')]
                const index = tabs.indexOf(event.target)
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                  : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
                event.preventDefault()
                tabs[next].focus()
                tabs[next].click()
              }}
              onClick={event => event.target.closest('[role="tab"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })}
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'open'}
                className={`ic-deck-tab-btn${tab === 'open' ? ' active' : ''}`}
                onClick={() => switchTab('open')}
                data-testid="deck-tab-open"
              >
                {tab === 'open' && <span className="ic-active-surface" ref={tabInk} aria-hidden="true" />}
                <span>{translate('deck.tabOpen')}</span>
                <span className={`ic-deck-tab-count${tabCounts.open > 0 ? ' is-warn' : ''}`} data-testid="deck-count-open">
                  {countText(tabCounts.open)}
                </span>
                {tabCounts.notes > 0 && (
                  <span className="ic-deck-tab-notes" data-testid="deck-count-notes">{translate('deck.tabNotes', { count: tabCounts.notes })}</span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'put_aside'}
                className={`ic-deck-tab-btn${tab === 'put_aside' ? ' active' : ''}`}
                onClick={() => switchTab('put_aside')}
                data-testid="deck-tab-put-aside"
              >
                {tab === 'put_aside' && <span className="ic-active-surface" ref={tabInk} aria-hidden="true" />}
                <span>{translate('deck.tabPutAside')}</span>
                <span className="ic-deck-tab-count" data-testid="deck-count-put-aside">{countText(tabCounts.putAside)}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'closed'}
                className={`ic-deck-tab-btn${tab === 'closed' ? ' active' : ''}`}
                onClick={() => switchTab('closed')}
                data-testid="deck-tab-closed"
              >
                {tab === 'closed' && <span className="ic-active-surface" ref={tabInk} aria-hidden="true" />}
                <span>{translate('deck.tabClosed')}</span>
                <span className="ic-deck-tab-count" data-testid="deck-count-closed">{countText(tabCounts.closed)}</span>
              </button>
            </div>
          </div>

          <button type="button" className="ic-deck-grip" aria-label={translate('deck.move')}
            title={translate('deck.move')} onClick={floating.recenter}>
            <GripHorizontal size={18} aria-hidden="true" />
          </button>
          <div className="ic-deck-topbar-right">
            <button
              type="button"
              className="ic-btn icon sm ghost"
              onClick={() => {
                onCardsRefresh?.()
                void load()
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
        {tab === 'open' && newArrivals.length > 0 && (
          <div className="ic-deck-arrival-bar" role="status" aria-live="polite" data-testid="deck-new-arrival-pill">
            <span className="ic-deck-arrival-text">
              <Sparkles size={14} aria-hidden="true" />
              <span>{translate('deck.newArrivals', { count: newArrivals.length })}</span>
            </span>
            <div className="ic-deck-arrival-actions">
              <button
                type="button"
                className="ic-btn sm"
                onClick={() => {
                  const id = newArrivals.at(-1)
                  if (visibleCards.some(c => c.id === id)) openCard(id)
                  else void showCard(id)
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

        {loadError && visibleCards.length > 0 && <div style={{ padding: '8px 18px' }}>{renderLoadFailed(true)}</div>}

        <span className="ic-sr-only" role="status" data-testid="deck-announcement">
          {leftToDecide > 0 && leftToDecide === tabCounts.open ? translate('deck.announceLeft', { count: leftToDecide }) : ''}
        </span>

        {/* The list on the left, the selected card on the right; a phone shows one of them (data-pane). */}
        <div className="ic-deck-body" data-pane={pane} data-testid="deck-body">
          <CardDeckList
            tab={tab}
            archive={archive}
            cards={visibleCards}
            page={answered}
            empty={visibleCards.length === 0 && tab !== 'closed' && !(answered?.total > 0)}
            groupCounts={tabCounts.groups}
            activeCardId={activeCardId}
            state={state}
            locked={Boolean(busyState) || settling}
            receipts={receipts}
            onTurn={turnPage}
            onSelect={selectCard}
            onOpen={openCard}
            onRead={handleReadNote}
            onReadAll={handleReadAll}
          />
          <section className={`ic-deck-detail${mountedCard ? '' : ' is-empty'}`} aria-label={translate('deck.detailAria')} data-testid="deck-detail">
          {!mountedCard && loadError && visibleCards.length === 0 ? (
            <div className="ic-deck-empty">{renderLoadFailed(false)}</div>
          ) : !mountedCard && (activeCardId || !answered || (loading && visibleCards.length === 0)) ? (
            <div className="ic-deck-empty" data-testid="deck-loading">
              <span className="ic-hint">{translate('deck.loading')}</span>
            </div>
          ) : !mountedCard ? (
            <div className="ic-deck-empty" data-testid="deck-empty-state">
              <AllClearIllustration size={76} />
              <h3 className="ic-deck-empty-title" ref={titleRef} tabIndex={-1}>{translate(empty.title)}</h3>
              <p className="ic-deck-empty-desc">{translate(empty.desc, { count: tabCounts.open })}</p>
              {tab === 'open' && tabCounts.open > 0 && (
                <button type="button" className="ic-btn sm" onClick={() => switchTab('open')} data-testid="deck-empty-go-pending">
                  <span>{translate('deck.goPending')}</span>
                </button>
              )}
              {tab === 'open' && tabCounts.putAside > 0 && (
                <button
                  type="button"
                  className="ic-btn sm"
                  onClick={() => switchTab('put_aside')}
                  data-testid="deck-empty-view-put-aside"
                >
                  <Archive size={13} aria-hidden="true" />
                  <span>{translate('deck.viewPutAsideBtn', { count: tabCounts.putAside })}</span>
                </button>
              )}
            </div>
          ) : (
                  <article
                    ref={cardRef}
                    className="ic-deck-card"
                    data-testid="deck-active-card"
                    data-card-id={mountedCard.id}
                    data-card-kind={mountedCard.kind}
                    data-card-offer={mountedCard.offerId}
                  >
                    {/* Card Header */}
                    <div className={`ic-deck-card-head${metaOpen ? ' is-open' : ''}`}>
                      <div className="ic-deck-card-meta-row">
                        <button type="button" className="ic-btn sm ghost ic-deck-back" onClick={backToList} data-testid="deck-back-to-list" aria-label={translate('deck.backToList')}>
                          <ArrowLeft size={18} aria-hidden="true" />
                        </button>
                        <button type="button" className="ic-btn sm ghost ic-deck-meta-toggle" data-testid="deck-meta-toggle"
                          aria-expanded={metaOpen} onClick={() => setMetaOpen(v => !v)}>
                          <span>{translate('deck.cardDetails')}</span>
                          {metaOpen ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                        </button>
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
                              title={translate('deck.openTaskDrawer')}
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

                      <h3 className="ic-deck-card-title" ref={titleRef} tabIndex={-1} data-testid="deck-card-title">{mountedCard.title}</h3>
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
                              {translate(isReadNote(mountedCard) ? 'deck.readBanner' : 'deck.resolvedBanner', { time: formatShanghaiTime(mountedCard.resolvedAt || mountedCard.updatedAt) })}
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

                    {/* Everything that can grow scrolls here; the title above and the actions below stay put. */}
                    <div className="ic-deck-card-sections" ref={sectionsRef} data-testid="deck-card-sections">
                    {mountedCard.summary && (
                      <p className="ic-deck-card-summary" data-testid="deck-card-summary">{mountedCard.summary}</p>
                    )}
                    {(() => {
                      const hasVisualEvidence = evidence.comparisons.length > 0 || evidence.standaloneImages.length > 0
                      const bodyCollapsible = shouldCollapseCardBody(mountedCard.body, { hasVisualEvidence })
                      const bodyExpanded = !bodyCollapsible || Boolean(expandedBodyByCardId[mountedCard.id])
                      return (
                    <>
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
                      {(mountedCard.status === 'resolved' || mountedCard.status === 'declined') && mountedCard.resolution && (!isReadNote(mountedCard) || mountedCard.resolution.note) && (
                        <div className="ic-deck-resolution-box" data-testid="deck-resolution-summary">
                          {mountedCard.resolution.replyDelivered === false && (
                            <div className="ic-deck-reply-undelivered" role="alert" data-testid="deck-reply-undelivered">
                              <span>{translate('deck.replyUndelivered')}</span>
                              <button
                                type="button"
                                className="ic-btn sm primary"
                                disabled={locked}
                                onClick={handleResendReply}
                                data-testid="deck-reply-resend"
                              >
                                <RotateCcw size={13} aria-hidden="true" />
                                <span>{translate('deck.replyResend')}</span>
                              </button>
                            </div>
                          )}
                          {mountedCard.resolution.action && !isReadNote(mountedCard) && (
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
                        <section className={`ic-deck-questions${mountedCard.questions.length === 1 ? ' is-single' : ''}`} data-testid="deck-questions-form">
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
                                onFocus={() => setFocusedQIdx(qIdx)}
                                onPointerDown={() => setFocusedQIdx(qIdx)}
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
                                        {...lockProps}
                                        className={`ic-deck-option${selected ? ' is-selected' : ''}${opt.default ? ' is-default-marker' : ''}`}
                                        onClick={() => {
                                          if (locked) return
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
                    </>
                      )
                    })()}

                    {/* In-card discussion and version history */}
                    {threadOpen && (
                      <aside
                        className="ic-deck-thread-panel"
                        ref={threadRef}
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
                                <div className="ic-hint" data-testid="deck-thread-empty">{translate('deck.threadTodoEmpty')}</div>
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

                            {mountedCard.topicId && (
                              <div className="ic-deck-thread-compose">
                                <div className="ic-deck-thread-compose-row">
                                  <input
                                    className="ic-input"
                                    value={threadInput}
                                    onChange={e => {
                                      const text = e.target.value
                                      setThreadDrafts(prev => ({ ...prev, [mountedCard.id]: text }))
                                    }}
                                    placeholder={translate('deck.threadInputPlaceholder')}
                                    aria-label={translate('deck.threadInputPlaceholder')}
                                    data-testid="deck-thread-input"
                                    {...imeGuardProps(e => { if (e.key === 'Enter') handleSendThreadQuestion(threadInput) })}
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
                                    <strong>{mountedCard.kind === 'note' && obs.eventKind === 'resolved' ? translate('deck.statusRead') : AUDIT_EVENT_KEY[obs.eventKind] ? translate(AUDIT_EVENT_KEY[obs.eventKind]) : obs.eventKind}</strong>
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
                            placeholder={translate(mountedCard.topicId ? 'deck.notePlaceholder' : 'deck.notePlaceholderNoTopic')}
                            aria-label={translate(mountedCard.topicId ? 'deck.noteLabel' : 'deck.noteLabelNoTopic')}
                            data-testid="deck-note-input"
                            {...imeGuardProps()}
                          />
                          {mountedCard.topicId && (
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
                              placeholder={phone ? translate('deck.declineReasonShort') : translate('deck.declineReasonPlaceholder')}
                              aria-label={translate('deck.declineReasonPlaceholder')}
                              data-testid="deck-decline-reason-input"
                              {...imeGuardProps(e => { if (e.key === 'Enter') handleConfirmDecline() })}
                            />
                            <DeckSendButton
                              className="sm danger"
                              phase={phaseOf('decline')}
                              locked={Boolean(busyAction)}
                              disabled={settling}
                              onClick={handleConfirmDecline}
                              data-testid="deck-btn-decline-confirm"
                            >
                              {translate('deck.declineConfirmBtn')}
                            </DeckSendButton>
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
                            className={`ic-btn sm${threadOpen ? '' : ' ghost'}`}
                            aria-expanded={threadOpen}
                            onClick={() => setThreadOpen(v => !v)}
                            data-testid="deck-thread-toggle"
                          >
                            <MessageSquare size={13} aria-hidden="true" />
                            <span>{threadLabel}</span>
                          </button>

                          {actionable && mountedCard.kind === 'plan' && (
                            <DeckSendButton
                              icon={Sparkles}
                              className="sm ic-deck-btn-critique"
                              phase={phaseOf('critique')}
                              locked={Boolean(busyAction)}
                              disabled={settling}
                              onClick={handlePlanCritique}
                              title={translate('deck.critiqueTitle')}
                              data-testid="deck-btn-critique"
                            >
                              {busyAction === 'critique' ? translate('deck.critiqueRunning') : phone ? translate('deck.critiqueShort') : translate('deck.critiqueBtn')}
                            </DeckSendButton>
                          )}

                          {mountedCard.status === 'open' && (
                            <DeckSendButton
                              icon={Archive}
                              className="sm"
                              phase={phaseOf('put_aside')}
                              locked={Boolean(busyAction)}
                              disabled={settling}
                              onClick={handlePutAside}
                              data-testid="deck-btn-put-aside"
                            >
                              {translate('deck.putAside')}
                            </DeckSendButton>
                          )}

                          {mountedCard.status === 'put_aside' && (
                            <DeckSendButton
                              icon={RotateCcw}
                              className="sm"
                              phase={phaseOf('reopen')}
                              locked={Boolean(busyAction)}
                              disabled={settling}
                              onClick={handleReopen}
                              data-testid="deck-btn-reopen"
                            >
                              {translate('deck.reopen')}
                            </DeckSendButton>
                          )}

                          {!actionable && (
                            <DeckSendButton
                              icon={mountedCard.archivedAt ? ArchiveRestore : Archive}
                              className="sm"
                              phase={phaseOf('archive')}
                              locked={Boolean(busyAction)}
                              disabled={settling}
                              onClick={handleArchive}
                              title={translate(mountedCard.archivedAt ? 'deck.unarchiveTitle' : 'deck.archiveTitle')}
                              data-testid={mountedCard.archivedAt ? 'deck-btn-unarchive' : 'deck-btn-archive'}
                            >
                              {translate(mountedCard.archivedAt ? 'deck.unarchive' : 'deck.archive')}
                            </DeckSendButton>
                          )}

                          {actionable && !isReadOnlySummaryCard(mountedCard) && (
                            <button
                              type="button"
                              className="ic-btn sm ghost"
                              {...lockProps}
                              onClick={() => { if (!locked) setDeclineOpen(v => !v) }}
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
                              <DeckSendButton
                                icon={Check}
                                iconSize={14}
                                className="primary"
                                phase={phaseOf('resolve')}
                                locked={Boolean(busyAction)}
                                disabled={settling}
                                onClick={() => handleSubmitDecision()}
                                after={<kbd className="ic-kbd">⌘↵</kbd>}
                                data-testid="deck-btn-submit"
                              >
                                {mountedCard.questions?.length > 0 && decisionEval?.missingQuestionIds.length > 0
                                  ? translate('deck.submitRemaining', { count: decisionEval.missingQuestionIds.length })
                                  : translate('deck.submitDecision')}
                              </DeckSendButton>
                            ) : (
                              cardActions.map(actBtn => {
                                const defaultLabel = actBtn.confirmUnreviewed
                                  ? translate('deck.actionApproveMergeUnreviewed')
                                  : (ACTION_LABEL_KEY[actBtn.id] ? translate(ACTION_LABEL_KEY[actBtn.id]) : actBtn.id)
                                return (
                                  <DeckSendButton
                                    key={actBtn.id}
                                    className={actBtn.tone === 'primary' ? 'primary' : ''}
                                    phase={phaseOf(actBtn.id)}
                                    locked={Boolean(busyAction)}
                                    disabled={settling || Boolean(actBtn.blocked)}
                                    title={actBtn.blocked ? translate('deck.actionBlockedHint') : undefined}
                                    onClick={() => handleDeliveryAction(actBtn)}
                                    after={!actBtn.blocked && actBtn.shortcutIndex <= 4 && <kbd className="ic-kbd">⌘{actBtn.shortcutIndex}</kbd>}
                                    data-testid={`deck-action-${actBtn.id}`}
                                    data-blocked={actBtn.blocked ? 'true' : 'false'}
                                  >
                                    {actBtn.label || defaultLabel}
                                  </DeckSendButton>
                                )
                              })
                            )}
                          </div>
                        )}
                      </div>

                      <div className="ic-deck-shortcut-foot">
                        <span>{translate('deck.shortcutHint')}</span>
                      </div>
                    </footer>
                  </article>
          )}
          </section>
        </div>
      </div>
      {confirmDialog}

      {/* Portal Image Lightbox with gallery navigation across all verified card images */}
      <ImageLightbox
        open={Boolean(lightboxItem)}
        src={lightboxItem?.src || ''}
        alt={lightboxItem?.label || ''}
        metaText={lightboxItem?.caption || ''}
        mime={lightboxItem?.mime || ''}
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
