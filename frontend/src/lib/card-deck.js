// Pure state, validation, sorting, media-safety, host-facts, and keyboard helpers for the
// centered "Deck of Cards" stage (#252 OPT-1 Slice 2). Plain ES module without JSX/React so
// `node --test` and mutation runners import and verify every guard directly.

export const RISK_DIMENSION_ORDER = Object.freeze([
  'blastRadius',
  'behavior',
  'undo',
  'evidence',
  'sensitivity',
  'novelty',
  'dependencies',
])

const SAFE_ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/
const SAFE_DOCUMENT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/
const SAFE_PROJECT_ID_RE = /^[A-Za-z0-9_-]{2,80}$/
const SAFE_TODO_ID_RE = /^[A-Za-z0-9_-]{3,80}$/
const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i
const CANONICAL_ATTACHMENT_URL_RE = /^\/api\/attachments\/([A-Za-z0-9_-]{4,64})$/
const LEGACY_PROJECT_IMAGE_URL_RE = /^\/api\/projects\/([A-Za-z0-9_-]{2,80})\/image\?path=([^&#\s]+)$/
const REPO_ASSET_URL_RE = /^\/api\/repo-asset\?(.+)$/

// Defensive frontend mirror of src/core/cards.mjs FORBIDDEN_MARKUP_KEYS.
export const FORBIDDEN_CARD_MARKUP_KEYS = Object.freeze(new Set([
  'html',
  'rawhtml',
  'innerhtml',
  'outerhtml',
  'iframe',
  'srcdoc',
  'script',
  'scripts',
  'js',
  'javascript',
  'css',
  'style',
  'styles',
  'stylesheet',
  'component',
  'components',
  'render',
  'template',
  'customhtml',
  'unsafehtml',
  'dangerouslysetinnerhtml',
  'jsx',
  'tsx',
  'eval',
  'onload',
  'onclick',
  'onerror',
]))

const RESOLVE_DELIVERY_ACTIONS = Object.freeze(new Set([
  'confirm_ui',
  'approve_deploy',
  'approve_merge',
  'complete',
  'request_changes',
  'acknowledge',
]))

/** Returns true when a card is a non-blocking read-only auto-merge / auto-completion result summary note. */
export function isReadOnlySummaryCard(card) {
  if (!card || typeof card !== 'object' || card.kind !== 'note') return false
  const ds = card.facts?.deliveryState
  return Boolean(card.facts?.todo?.mergeCommitSha || ds?.reasons?.includes('completed'))
}

const RESOLVE_PLAN_ACTIONS = Object.freeze(new Set([
  'confirm_plan',
  'request_changes',
  'acknowledge',
]))

function normalizeKey(key) {
  return String(key || '').trim().toLowerCase().replace(/[_-]/g, '')
}

/**
 * Recursively strips any forbidden executable/raw-markup keys so the frontend stays strictly
 * declarative even if unexpected fields ever appear in card payloads.
 */
export function sanitizeDeclarativeCard(value, depth = 0) {
  if (depth > 10 || value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map(item => sanitizeDeclarativeCard(item, depth + 1))
  if (typeof value !== 'object') return value
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_CARD_MARKUP_KEYS.has(normalizeKey(k))) continue
    out[k] = sanitizeDeclarativeCard(v, depth + 1)
  }
  return out
}

/** The card asks to merge code that no reviewer has approved. */
export function isUnreviewedMergeCard(card) {
  const ds = card?.facts?.deliveryState
  if (!ds) return false
  if (ds.unreviewedMergePending) return true
  return Boolean(
    card.kind === 'delivery'
    && ds.requiresMerge
    && card.facts.review
    && !card.facts.review.approved
    && Array.isArray(card.actions)
    && card.actions.some(a => a?.id === 'approve_merge'),
  )
}

const REASON_IDS = Object.freeze(['deploy_redline', 'unreviewed_merge', 'ui_confirmation', 'merge_failed', 'manual_merge'])

/** Why a delivery card waits for the user, in a fixed order. */
export function cardReasonIds(card) {
  if (card?.kind !== 'delivery') return []
  const ds = card.facts?.deliveryState
  const reasons = new Set(Array.isArray(ds?.reasons) ? ds.reasons : [])
  if (isUnreviewedMergeCard(card)) reasons.add('unreviewed_merge')
  if (ds?.mergeFailure) reasons.add('merge_failed')
  return REASON_IDS.filter(id => reasons.has(id))
}

/**
 * Urgency rank for open cards: deploy/unreviewed-merge redlines > decision > delivery > plan > note. The kernel pages the
 * desk in this order too (CARD_DESK_ORDER in src/core/db.mjs), so a change here needs the same change there.
 */
export function cardUrgencyRank(card) {
  if (!card || typeof card !== 'object') return 99
  // Whatever its facts say, a note is only read: it never sits among the cards that are counted as pending.
  if (card.kind === 'note') return 4
  if (card.facts?.deliveryState?.deployPending || isUnreviewedMergeCard(card)) return 0
  if (card.kind === 'decision') return 1
  if (card.kind === 'delivery') return 2
  if (card.kind === 'plan') return 3
  return 9
}

/** Deterministic deck ordering: open cards by urgency -> oldest createdAt first; others by updatedAt desc. */
export function sortDeckCards(cards = [], { tab = 'open' } = {}) {
  const list = Array.isArray(cards) ? cards.filter(c => c && typeof c === 'object' && c.id) : []
  const copy = [...list]
  if (tab === 'open') {
    copy.sort((a, b) => {
      const rankDiff = cardUrgencyRank(a) - cardUrgencyRank(b)
      if (rankDiff !== 0) return rankDiff
      const createdDiff = Number(a.createdAt || 0) - Number(b.createdAt || 0)
      if (createdDiff !== 0) return createdDiff
      return String(a.id).localeCompare(String(b.id))
    })
    return copy
  }
  copy.sort((a, b) => {
    const updDiff = Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0)
    if (updDiff !== 0) return updDiff
    return String(b.id).localeCompare(String(a.id))
  })
  return copy
}

export function filterCardsByTab(cards = [], tab = 'open') {
  const list = Array.isArray(cards) ? cards.filter(Boolean) : []
  if (tab === 'open') return sortDeckCards(list.filter(c => c.status === 'open'), { tab })
  if (tab === 'put_aside') return sortDeckCards(list.filter(c => c.status === 'put_aside'), { tab })
  if (tab === 'closed') {
    // Read notes last: a whole page of them can close at once, and the decisions stay on top.
    const closed = sortDeckCards(list.filter(c => c.status === 'resolved' || c.status === 'declined'), { tab })
    return [...closed.filter(c => !isReadNote(c)), ...closed.filter(isReadNote)]
  }
  return sortDeckCards(list, { tab: 'open' })
}

/** A note the user has marked read, alone or with 「全部已读」. */
export function isReadNote(card) {
  return card?.kind === 'note' && card.status === 'resolved'
}

const DECK_GROUPS = Object.freeze(['redline', 'decision', 'delivery', 'plan', 'note'])

/** A tab's list in its sections, in display order; empty sections are left out. Only the section '' has no heading. */
export function groupDeckCards(cards = [], tab = 'open') {
  if (tab !== 'open') {
    const list = filterCardsByTab(cards, tab)
    return [{ id: '', cards: list.filter(c => !isReadNote(c)) }, { id: 'read', cards: list.filter(isReadNote) }].filter(g => g.cards.length > 0)
  }
  const groups = new Map()
  for (const card of filterCardsByTab(cards, 'open')) {
    const id = DECK_GROUPS[cardUrgencyRank(card)] || 'delivery'
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(card)
  }
  return DECK_GROUPS.filter(id => groups.has(id)).map(id => ({ id, cards: groups.get(id) }))
}

/**
 * Reconciles the currently viewed card ID when the deck list refreshes.
 * INVARIANT: A newly arrived card NEVER displaces the card the user is currently reading.
 * Only when `currentCardId` disappears from `nextCards` do we move on: to the next card in the list, or to the first
 * one after the last. With `notesApart` (the open list) a handled card is followed by the next card that waits for the
 * user and a read note by the next note; '' means nothing is left to decide, even when notes remain. The lists are one
 * page of the desk each; what has arrived on another page is not this function's business.
 */
export function reconcileActiveCardId({
  currentCardId = '',
  nextCards = [],
  previousCards = [],
  notesApart = false,
} = {}) {
  const nextList = Array.isArray(nextCards) ? nextCards.filter(c => c?.id) : []
  const prevList = Array.isArray(previousCards) ? previousCards.filter(c => c?.id) : []

  if (currentCardId && nextList.some(c => c.id === currentCardId)) return { activeCardId: currentCardId }

  const oldIdx = currentCardId ? prevList.findIndex(c => c.id === currentCardId) : -1
  const wasNote = oldIdx >= 0 && prevList[oldIdx].kind === 'note'
  const pending = notesApart ? nextList.filter(c => c.kind !== 'note') : nextList
  const queue = notesApart && wasNote ? nextList.filter(c => c.kind === 'note') : pending
  const queueIds = new Set(queue.map(c => c.id))
  const following = oldIdx >= 0 ? prevList.slice(oldIdx + 1).find(c => queueIds.has(c.id)) : null
  return { activeCardId: (following || queue[0] || pending[0])?.id || '' }
}

/** Cycles previous/next card ID through the list (⇧⌘[ / ⇧⌘]). */
export function stepDeckCardId(cards = [], currentCardId = '', delta = 1) {
  const list = Array.isArray(cards) ? cards.filter(c => c?.id) : []
  if (list.length === 0) return ''
  if (list.length === 1) return list[0].id
  const curIdx = list.findIndex(c => c.id === currentCardId)
  const baseIdx = curIdx >= 0 ? curIdx : 0
  const nextIdx = (baseIdx + delta + list.length) % list.length
  return list[nextIdx].id
}

// Cards per page of the desk; the first is the default. The kernel serves up to 200.
export const DECK_PAGE_SIZES = Object.freeze([50, 100])

// What the handled tab can show. Only handled cards are ever archived.
export const DECK_ARCHIVE_FILTERS = Object.freeze(['active', 'archived', 'all'])

/** The `list-cards` request for what the desk shows. `locateCardId` asks for the page that card is on. */
export function deckPageQuery({ tab = 'open', archive = 'active', page = 1, pageSize = DECK_PAGE_SIZES[0], locateCardId = '' } = {}) {
  return {
    statuses: tab === 'closed' ? ['resolved', 'declined'] : [tab],
    order: 'desk',
    page,
    pageSize,
    ...(tab === 'closed' && archive === 'archived' ? { archivedOnly: true } : {}),
    ...(tab === 'closed' && archive === 'all' ? { includeArchived: true } : {}),
    ...(locateCardId ? { locateCardId } : {}),
  }
}

/**
 * Whether an event changes cards. `ask_user` writes its card without a card event: the card comes with the question.
 * Deleting a task, a topic or a project takes its cards along.
 */
export function changesDeckCards(type = '') {
  return /^core\.(card\.\w+|todo\.question|topic\.waiting|(todo|topic|project)\.deleted)$/.test(type)
}

/** Whether a card belongs to what the desk shows. */
export function isInDeckView(card, { tab = 'open', archive = 'active' } = {}) {
  if (tab !== 'closed') return card.status === tab
  if (card.status !== 'resolved' && card.status !== 'declined') return false
  return archive === 'all' || Boolean(card.archivedAt) === (archive === 'archived')
}

/** A card changed while its page is on screen: show the new version, or take it off the page it has left. */
export function applyCardToPage(page, card) {
  const held = page.cards.find(c => c.id === card.id)
  if (!held || Number(held.updatedAt || 0) > Number(card.updatedAt || 0)) return page
  if (isInDeckView(card, page.view)) return { ...page, cards: page.cards.map(c => (c.id === card.id ? card : c)) }
  return { ...page, total: page.total - 1, cards: page.cards.filter(c => c.id !== card.id) }
}

/** Page numbers for the pager: first, last, and the current one with its neighbours. 0 stands for a gap. */
export function deckPagerItems(page = 1, totalPages = 1) {
  const shown = [...new Set([1, page - 1, page, page + 1, totalPages])].filter(n => n >= 1 && n <= totalPages).sort((a, b) => a - b)
  return shown.flatMap((n, i) => {
    const skipped = i > 0 ? n - shown[i - 1] - 1 : 0
    // A gap of one page takes as much room as its number.
    return skipped === 0 ? [n] : [skipped === 1 ? n - 1 : 0, n]
  })
}

/**
 * What 「全部已读」 left unread, from the open notes read back afterwards (the newest of `total`). `changed` was on the
 * page that was sent and rewritten in between, `arrived` came after that page was read (`seenAt`, the kernel's clock),
 * and `elsewhere` was on another page all along.
 */
export function countNotesLeft(sent = [], openNotes = [], { total = openNotes.length, seenAt = 0 } = {}) {
  const sentIds = new Set(sent.map(c => c.id))
  const changed = openNotes.filter(c => sentIds.has(c.id)).length
  const arrived = openNotes.filter(c => !sentIds.has(c.id) && c.createdAt >= seenAt).length
  return { arrived, changed, elsewhere: total - changed - arrived }
}

// Kinds that wait for a person. Notes are only read: listed on the desk, never counted as pending.
export const PENDING_CARD_KINDS = Object.freeze(['decision', 'delivery', 'plan'])

/** What still waits for the user. The topbar badge and the desk tab both show the length of this list. */
export function listPendingCards(cards = []) {
  return filterCardsByTab(cards, 'open').filter(c => c.kind !== 'note')
}

/** The same list counted per topic. A task's card carries the topic of its task. */
export function countPendingCardsByTopic(cards = []) {
  const counts = new Map()
  for (const card of listPendingCards(cards)) {
    if (card.topicId) counts.set(card.topicId, (counts.get(card.topicId) || 0) + 1)
  }
  return counts
}

/** The pending card of a task, if it has one: where a notification or a task button should lead. */
export function findPendingCardForTodo(cards = [], todoId = '') {
  return (todoId && listPendingCards(cards).find(c => c.todoId === todoId)) || null
}

/**
 * Every active card that waits for a person, however many requests that takes: the topbar, the topic list and the chat
 * count and look up these, whatever page the desk is on. Of the notes and the handled cards only the numbers.
 */
export async function fetchDeckCards(rpc) {
  const pending = async () => {
    const cards = []
    let page = null
    do {
      page = await rpc('list-cards', { kinds: [...PENDING_CARD_KINDS], limit: 200, ...(page ? { cursor: page.nextCursor } : {}) })
      cards.push(...page.cards)
    } while (page.nextCursor)
    return { cards, counts: page.counts }
  }
  const [{ cards, counts }, { counts: notes }] = await Promise.all([pending(), rpc('list-cards', { kind: 'note', limit: 1 })])
  return {
    cards,
    counts: {
      notes: notes.open,
      notesPutAside: notes.putAside,
      closed: counts.resolved + counts.declined + notes.resolved + notes.declined,
    },
  }
}

/** The card behind `todo.question` / `topic.waiting` was set aside: unanswered, but not asking for attention. */
export function isDecisionPutAside(question, cards = []) {
  return Boolean(question?.cardId && cards.some(c => c.id === question.cardId && c.status === 'put_aside'))
}

/**
 * Creates a clean empty draft for a card.
 * INVARIANT: NEVER pre-selects any option marked `recommended`, `default`, or `asBuilt`.
 */
export function createEmptyQuestionAnswer(question = null) {
  const opts = Array.isArray(question?.options) ? question.options : []
  return {
    optionIds: [],
    customOpen: opts.length === 0,
    customText: '',
  }
}

export function createEmptyCardDraft(card) {
  const questions = Array.isArray(card?.questions) ? card.questions : []
  const answers = {}
  for (const q of questions) {
    if (!q?.id) continue
    answers[q.id] = createEmptyQuestionAnswer(q)
  }
  return {
    answers,
    note: '',
  }
}

function labelsOf(question, optionIds) {
  return Object.fromEntries((question.options || []).filter(o => optionIds.includes(o.id)).map(o => [o.id, o.label]))
}

export function ensureCardDraft(card, existingDraft = null) {
  const base = createEmptyCardDraft(card)
  if (!existingDraft || typeof existingDraft !== 'object') return base
  const questions = Array.isArray(card?.questions) ? card.questions : []
  const answers = {}
  for (const q of questions) {
    if (!q?.id) continue
    const prev = existingDraft.answers?.[q.id]
    if (!prev || typeof prev !== 'object') {
      answers[q.id] = base.answers[q.id]
      continue
    }
    // Generated ids (`opt-1`) repeat across revisions with another meaning: a choice survives only while its text does.
    const labels = new Map((Array.isArray(q.options) ? q.options : []).map(o => [o.id, o.label]))
    const rawChosen = Array.isArray(prev.optionIds)
      ? prev.optionIds.filter(id => labels.has(id) && labels.get(id) === prev.optionLabels?.[id])
      : []
    const optionIds = q.multiSelect ? [...new Set(rawChosen)] : (rawChosen.length ? [rawChosen[0]] : [])
    const customText = String(prev.customText || '')
    const customOpen = Boolean(prev.customOpen) || Boolean(customText.trim()) || (Array.isArray(q.options) && q.options.length === 0)
    answers[q.id] = { optionIds, optionLabels: labelsOf(q, optionIds), customOpen, customText }
  }
  return {
    answers,
    note: String(existingDraft.note || ''),
  }
}

export function toggleOptionSelection(question, answer, optionId) {
  const cur = answer || createEmptyQuestionAnswer(question)
  const opts = Array.isArray(question?.options) ? question.options : []
  const target = String(optionId || '').trim()
  if (!target || !opts.some(o => o.id === target)) return cur

  if (question?.multiSelect) {
    const prevSet = new Set(Array.isArray(cur.optionIds) ? cur.optionIds : [])
    if (prevSet.has(target)) prevSet.delete(target)
    else prevSet.add(target)
    const ordered = opts.map(o => o.id).filter(id => prevSet.has(id))
    return { ...cur, optionIds: ordered, optionLabels: labelsOf(question, ordered) }
  }

  // Single-select: selecting a preset option makes it the active choice and closes inline "Something else".
  return {
    ...cur,
    optionIds: [target],
    optionLabels: labelsOf(question, [target]),
    customOpen: false,
  }
}

export function activateCustomAnswer(question, answer) {
  const cur = answer || createEmptyQuestionAnswer(question)
  if (question?.multiSelect) {
    return { ...cur, customOpen: true }
  }
  return {
    ...cur,
    optionIds: [],
    customOpen: true,
  }
}

export function setQuestionCustomText(question, answer, text) {
  const cur = answer || createEmptyQuestionAnswer(question)
  const nextText = String(text ?? '')
  if (!question?.multiSelect && nextText.trim()) {
    return {
      ...cur,
      optionIds: [],
      customOpen: true,
      customText: nextText,
    }
  }
  return {
    ...cur,
    customOpen: cur.customOpen || Boolean(nextText.trim()),
    customText: nextText,
  }
}

export function isQuestionAnswered(answer) {
  if (!answer || typeof answer !== 'object') return false
  const hasOption = Array.isArray(answer.optionIds) && answer.optionIds.length > 0
  const hasCustom = Boolean(String(answer.customText || '').trim())
  return hasOption || hasCustom
}

/**
 * Evaluates whether all questions in a decision card have explicit user answers.
 * Never treats `recommended` or `default` markers as implicit selections.
 */
export function evaluateDecisionDraft(card, draft) {
  const questions = Array.isArray(card?.questions) ? card.questions : []
  if (questions.length === 0) {
    const hasNote = Boolean(String(draft?.note || '').trim())
    return { complete: hasNote, answeredCount: hasNote ? 1 : 0, totalCount: 1, missingQuestionIds: hasNote ? [] : ['__note__'] }
  }
  const missingQuestionIds = []
  let answeredCount = 0
  for (const q of questions) {
    const ans = draft?.answers?.[q.id]
    if (isQuestionAnswered(ans)) answeredCount += 1
    else missingQuestionIds.push(q.id)
  }
  return {
    complete: missingQuestionIds.length === 0,
    answeredCount,
    totalCount: questions.length,
    missingQuestionIds,
  }
}

export function buildDecisionSubmitPayload(card, draft, { offerId = '', note = undefined, humanApproved = true } = {}) {
  const cleanOffer = String(offerId || '').trim()
  if (!card?.id || !cleanOffer) {
    return { ok: false, reason: 'missing_offer', missingQuestionIds: [] }
  }
  const safeDraft = ensureCardDraft(card, draft)
  const finalNote = String(note !== undefined ? note : safeDraft.note).trim()
  const status = evaluateDecisionDraft(card, { ...safeDraft, note: finalNote })
  if (!status.complete) {
    return { ok: false, reason: 'incomplete', missingQuestionIds: status.missingQuestionIds }
  }
  const questions = Array.isArray(card.questions) ? card.questions : []
  const answers = questions.map(q => {
    const ans = safeDraft.answers[q.id] || createEmptyQuestionAnswer(q)
    const cleanCustom = String(ans.customText || '').trim()
    const out = { questionId: q.id }
    if (q.multiSelect) {
      if (ans.optionIds.length > 0) out.optionIds = [...ans.optionIds]
    } else if (ans.optionIds[0]) {
      out.optionId = ans.optionIds[0]
    }
    if (cleanCustom) out.customText = cleanCustom
    return out
  })
  return {
    ok: true,
    payload: {
      cardId: card.id,
      offerId: cleanOffer,
      ...(answers.length > 0 ? { answers } : {}),
      ...(finalNote ? { note: finalNote } : {}),
      humanApproved: Boolean(humanApproved),
    },
  }
}

/**
 * Single-keystroke ⌘1–4 quick-decide payload builder for single-question single-select decision cards.
 */
export function buildQuickDecidePayload(card, optionIndex, { offerId = '', note = '', humanApproved = true } = {}) {
  const cleanOffer = String(offerId || '').trim()
  if (!card?.id || !cleanOffer || card.kind !== 'decision') return { ok: false, reason: 'not_eligible' }
  if (card.status !== 'open' && card.status !== 'put_aside') return { ok: false, reason: 'closed' }
  const questions = Array.isArray(card.questions) ? card.questions : []
  if (questions.length !== 1 || questions[0].multiSelect) return { ok: false, reason: 'multi_question' }
  const options = Array.isArray(questions[0].options) ? questions[0].options : []
  if (optionIndex < 0 || optionIndex >= Math.min(4, options.length)) return { ok: false, reason: 'out_of_range' }
  const chosen = options[optionIndex]
  const cleanNote = String(note || '').trim()
  return {
    ok: true,
    option: chosen,
    payload: {
      cardId: card.id,
      offerId: cleanOffer,
      answers: [{ questionId: questions[0].id, optionId: chosen.id }],
      ...(cleanNote ? { note: cleanNote } : {}),
      humanApproved: Boolean(humanApproved),
    },
  }
}

/**
 * Resolves declarative action buttons for delivery / plan / note cards strictly within backend
 * resolveCard capabilities.
 */
export function resolveCardActionButtons(card, liveSnapshot = null) {
  if (!card || (card.status !== 'open' && card.status !== 'put_aside')) return []
  const facts = liveSnapshot || card.facts || null

  if (card.kind === 'note') {
    return [{
      id: 'acknowledge',
      label: card.actions?.find(a => a.id === 'acknowledge')?.label || '',
      tone: 'primary',
      shortcutIndex: 1,
      requiresNote: false,
      confirmUnreviewed: false,
      blocked: false,
    }]
  }

  if (card.kind === 'plan') {
    const raw = Array.isArray(card.actions) && card.actions.length > 0
      ? card.actions.filter(a => RESOLVE_PLAN_ACTIONS.has(a?.id))
      : [{ id: 'confirm_plan' }, { id: 'request_changes' }]
    const list = raw.length > 0 ? raw : [{ id: 'confirm_plan' }]
    return list.slice(0, 4).map((a, idx) => ({
      id: a.id,
      label: String(a.label || ''),
      tone: idx === 0 && a.id !== 'request_changes' ? 'primary' : 'secondary',
      shortcutIndex: idx + 1,
      requiresNote: a.id === 'request_changes',
      confirmUnreviewed: false,
      blocked: false,
    }))
  }

  if (card.kind === 'delivery') {
    const ds = facts?.deliveryState || null
    const rawCardActions = Array.isArray(card.actions)
      ? card.actions.filter(a => RESOLVE_DELIVERY_ACTIONS.has(a?.id))
      : []
    let derived = rawCardActions
    if (derived.length === 0) {
      const avail = Array.isArray(facts?.availableActions)
        ? facts.availableActions.filter(id => RESOLVE_DELIVERY_ACTIONS.has(id))
        : []
      derived = avail.length > 0 ? avail.map(id => ({ id })) : [{ id: 'acknowledge' }]
    }
    return derived.slice(0, 4).map((a, idx) => {
      const isMerge = a.id === 'approve_merge'
      const isConfirmUi = a.id === 'confirm_ui'
      const isComplete = a.id === 'complete'
      const deployBlocked = Boolean(ds?.deployPending && (isMerge || isComplete || isConfirmUi))
      // #350 Merging again after a failed merge runs every check again, so the old results do not lock the button.
      const mergeAgain = isMerge && ds?.mergeFailure?.stage === 'failed'
      const gateNotReady = Boolean(
        !mergeAgain
        && ds?.requiresMerge
        && (
          (facts?.testGate?.configured && !facts.testGate.passed)
          || facts?.testGate?.headMatchesCurrent === false
          || facts?.diff?.worktreeClean === false
        ),
      )
      const unreviewed = Boolean(
        isMerge
        && !deployBlocked
        && !gateNotReady
        && ds
        && (ds.unreviewedMergePending || (ds.requiresMerge && facts?.review && !facts.review.approved)),
      )
      const blocked = Boolean(
        deployBlocked
        || (isConfirmUi && gateNotReady)
        || (isMerge && ds && !ds.readyToMerge && !unreviewed && !mergeAgain)
        || (isComplete && ds?.readyToComplete === false),
      )
      return {
        id: a.id,
        label: String(a.label || ''),
        tone: a.id === 'request_changes' ? 'secondary' : (idx === 0 ? 'primary' : 'secondary'),
        shortcutIndex: idx + 1,
        requiresNote: a.id === 'request_changes',
        confirmUnreviewed: unreviewed,
        blocked,
      }
    })
  }

  return []
}

/**
 * Pure read-only normalization of host-authoritative delivery facts (ONLY from kernel snapshot).
 * INVARIANT: `testGate` is `'passed'` ONLY when `executed === true && exitCode === 0` (Skipped NEVER passes!).
 * INVARIANT: `review` is `'approved'` ONLY when `approved === true && verdict === 'APPROVED' && reviewSha && !stale && headMatchesCurrent !== false`.
 */
export function summarizeHostFacts(card, liveSnapshot = null) {
  const facts = liveSnapshot && typeof liveSnapshot === 'object'
    ? liveSnapshot
    : (card?.facts && typeof card.facts === 'object' ? card.facts : null)
  if (!facts) return null

  const rawGate = facts.testGate && typeof facts.testGate === 'object' ? facts.testGate : null
  let gate = null
  if (rawGate) {
    const executed = rawGate.executed === true
    const exitCode = executed && typeof rawGate.exitCode === 'number' ? rawGate.exitCode : null
    const passed = executed && exitCode === 0
    const status = passed
      ? 'passed'
      : executed
        ? 'failed'
        : rawGate.configured
          ? 'skipped'
          : 'unconfigured'
    gate = {
      status,
      executed,
      passed,
      configured: Boolean(rawGate.configured),
      exitCode,
      durationMs: typeof rawGate.durationMs === 'number' ? rawGate.durationMs : null,
      headSha: String(rawGate.headSha || ''),
      headMatchesCurrent: rawGate.headMatchesCurrent === undefined ? null : rawGate.headMatchesCurrent,
      failureCount: Number(rawGate.failureCount || 0),
      failures: Array.isArray(rawGate.failures) ? rawGate.failures.slice(0, 6) : [],
      summary: String(rawGate.summary || ''),
      aborted: Boolean(rawGate.aborted),
      timedOut: Boolean(rawGate.timedOut),
    }
  }

  const rawRev = facts.review && typeof facts.review === 'object' ? facts.review : null
  let review = null
  if (rawRev) {
    const stale = Boolean(rawRev.stale) || rawRev.headMatchesCurrent === false
    const approved = Boolean(
      rawRev.approved === true
      && rawRev.verdict === 'APPROVED'
      && String(rawRev.reviewSha || '').trim()
      && !stale,
    )
    const status = stale
      ? 'stale'
      : approved
        ? 'approved'
        : rawRev.present
          ? (String(rawRev.verdict || '').toLowerCase() || 'pending')
          : 'pending'
    review = {
      status,
      present: Boolean(rawRev.present),
      approved,
      stale,
      staleReason: String(rawRev.staleReason || ''),
      verdict: String(rawRev.verdict || ''),
      reviewSha: String(rawRev.reviewSha || ''),
      reviewerAgentName: String(rawRev.reviewerAgentName || ''),
      reviewerModel: String(rawRev.reviewerModel || ''),
      reviewedAt: Number(rawRev.reviewedAt || 0),
      headMatchesCurrent: rawRev.headMatchesCurrent === undefined ? null : rawRev.headMatchesCurrent,
    }
  }

  const rawDiff = facts.diff && typeof facts.diff === 'object' ? facts.diff : null
  const diff = rawDiff
    ? {
        files: Number(rawDiff.files || 0),
        additions: Number(rawDiff.additions || 0),
        deletions: Number(rawDiff.deletions || 0),
        generatedFiles: Number(rawDiff.generatedFiles || 0),
        nonGeneratedFiles: Number(rawDiff.nonGeneratedFiles ?? rawDiff.files ?? 0),
        nonGeneratedAdditions: Number(rawDiff.nonGeneratedAdditions ?? rawDiff.additions ?? 0),
        nonGeneratedDeletions: Number(rawDiff.nonGeneratedDeletions ?? rawDiff.deletions ?? 0),
        headSha: String(rawDiff.headSha || ''),
        worktreeClean: rawDiff.worktreeClean === undefined ? null : rawDiff.worktreeClean,
        dirtyFiles: Array.isArray(rawDiff.dirtyFiles) ? rawDiff.dirtyFiles : [],
        baseDrift: rawDiff.baseDrift || null,
      }
    : null

  const ds = facts.deliveryState && typeof facts.deliveryState === 'object'
    ? {
        eligible: Boolean(facts.deliveryState.eligible),
        reasons: Array.isArray(facts.deliveryState.reasons) ? facts.deliveryState.reasons : [],
        autoMergeAfterReview: Boolean(facts.deliveryState.autoMergeAfterReview),
        deployPending: Boolean(facts.deliveryState.deployPending),
        unreviewedMergePending: Boolean(facts.deliveryState.unreviewedMergePending),
        requiresMerge: Boolean(facts.deliveryState.requiresMerge),
        hasVisualEvidence: Boolean(facts.deliveryState.hasVisualEvidence),
        hasUiChanges: Boolean(facts.deliveryState.hasUiChanges),
        uiChangedPaths: Array.isArray(facts.deliveryState.uiChangedPaths) ? facts.deliveryState.uiChangedPaths : [],
        uiConfirmedAt: Number(facts.deliveryState.uiConfirmedAt || 0),
        uiConfirmedSha: String(facts.deliveryState.uiConfirmedSha || ''),
        uiConfirmed: Boolean(facts.deliveryState.uiConfirmed),
        uiConfirmPending: Boolean(facts.deliveryState.uiConfirmPending),
        requireUiConfirm: Boolean(facts.deliveryState.requireUiConfirm),
        readyToMerge: Boolean(facts.deliveryState.readyToMerge),
        readyToComplete: Boolean(facts.deliveryState.readyToComplete),
        blockingReasons: Array.isArray(facts.deliveryState.blockingReasons) ? facts.deliveryState.blockingReasons : [],
      }
    : null

  return {
    snapshotOfferId: String(facts.snapshotOfferId || ''),
    capturedAt: Number(facts.capturedAt || 0),
    todo: facts.todo || null,
    gate,
    review,
    diff,
    deliveryState: ds,
  }
}

function coreDeliveryFactsSignature(facts) {
  if (!facts || typeof facts !== 'object') return ''
  return JSON.stringify({
    phase: String(facts.todo?.phase || ''),
    mergeCommitSha: String(facts.todo?.mergeCommitSha || ''),
    deployApprovedAt: Number(facts.deliveryState?.deployApprovedAt || facts.todo?.deployApprovedAt || 0),
    uiConfirmedAt: Number(facts.deliveryState?.uiConfirmedAt || facts.todo?.uiConfirmedAt || 0),
    uiConfirmedSha: String(facts.deliveryState?.uiConfirmedSha || facts.todo?.uiConfirmedSha || ''),
    uiConfirmPending: Boolean(facts.deliveryState?.uiConfirmPending),
    unreviewedMergePending: Boolean(facts.deliveryState?.unreviewedMergePending),
    headSha: String(facts.diff?.headSha || ''),
    worktreeClean: facts.diff?.worktreeClean ?? null,
    files: Number(facts.diff?.files || 0),
    additions: Number(facts.diff?.additions || 0),
    deletions: Number(facts.diff?.deletions || 0),
    gateExecuted: Boolean(facts.testGate?.executed),
    gateExitCode: facts.testGate?.executed ? (facts.testGate?.exitCode ?? null) : null,
    gateHeadSha: String(facts.testGate?.headSha || ''),
    reviewVerdict: String(facts.review?.verdict || ''),
    reviewSha: String(facts.review?.reviewSha || ''),
    reviewStale: Boolean(facts.review?.stale),
  })
}

/**
 * Whether the card on screen may stay the version it was opened in, now that `latest` is known. A revision keeps it: the
 * reader is told (`hasOfferDrifted`) and nothing changes under the pointer. What happened to the card itself is always
 * shown: it was handled or reopened, filed away or brought back, or its answer did or did not reach the topic.
 */
export function keepsPinnedCard(pinned, latest) {
  return pinned.status === latest.status
    && pinned.archivedAt === latest.archivedAt
    && pinned.resolution?.replyDelivered === latest.resolution?.replyDelivered
}

/** Detects stale offer / delivery fact drift between mounted card snapshot and latest kernel version. */
export function hasOfferDrifted(mountedCard, latestCard, liveSnapshot = null) {
  if (!mountedCard) return { drifted: false, reason: '' }
  if (latestCard && latestCard.id === mountedCard.id && mountedCard.offerId && latestCard.offerId && mountedCard.offerId !== latestCard.offerId) {
    return {
      drifted: true,
      reason: 'offer_rotated',
      mountedOfferId: mountedCard.offerId,
      latestOfferId: latestCard.offerId,
      mountedRevision: Number(mountedCard.revision || 1),
      latestRevision: Number(latestCard.revision || 1),
    }
  }
  if (
    (mountedCard.kind === 'delivery' || mountedCard.kind === 'note')
    && liveSnapshot?.snapshotOfferId
    && mountedCard.facts?.snapshotOfferId
    && liveSnapshot.snapshotOfferId !== mountedCard.facts.snapshotOfferId
    && coreDeliveryFactsSignature(liveSnapshot) !== coreDeliveryFactsSignature(mountedCard.facts)
  ) {
    return {
      drifted: true,
      reason: 'facts_drifted',
      mountedOfferId: mountedCard.facts.snapshotOfferId,
      latestOfferId: liveSnapshot.snapshotOfferId,
      mountedRevision: Number(mountedCard.revision || 1),
      latestRevision: Number(latestCard?.revision || mountedCard.revision || 1),
    }
  }
  return { drifted: false, reason: '' }
}

export function isStaleOfferError(err) {
  if (!err) return false
  if (err.code === 'CARD_STALE_OFFER') return true
  if (Number(err.status) === 409 && /offer_id|CARD_STALE_OFFER|stale/i.test(String(err.message || ''))) return true
  return false
}

function isSafeRepoRelativeImagePath(rawPath) {
  const p = String(rawPath || '').trim().replace(/^\.\//, '')
  if (!p || p.length > 400) return ''
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0') || p.includes('..') || p.includes(':')) return ''
  if (!RASTER_IMAGE_EXT_RE.test(p)) return ''
  return p
}

const WORKTREE_ASSET_ALLOWED_ROOTS = Object.freeze(['evidence', 'docs', 'assets', 'shots', 'screenshots'])

function isAllowedWorktreeAssetPath(rawPath) {
  const safe = isSafeRepoRelativeImagePath(rawPath)
  if (!safe) return false
  const parts = safe.split('/')
  if (parts.length < 2 || parts.some(seg => !seg || seg === '.' || seg === '..')) return false
  if (!WORKTREE_ASSET_ALLOWED_ROOTS.includes(parts[0])) return false
  if (parts[0] === 'evidence' && parts[1] === 'tmp') return false
  return true
}

function buildSafeRepoAssetHref(pid, safePath, todoId = '') {
  const tid = String(todoId || '').trim()
  const allowTid = SAFE_TODO_ID_RE.test(tid) && isAllowedWorktreeAssetPath(safePath)
  return `/api/repo-asset?projectId=${encodeURIComponent(pid)}&path=${encodeURIComponent(safePath)}${allowTid ? `&todoId=${encodeURIComponent(tid)}` : ''}`
}

/**
 * Resolves a card image reference strictly through WishRun's existing safe channels:
 *   - `/api/attachments/<id>`
 *   - `/api/repo-asset?projectId=<pid>&path=<safeRelPath>[&todoId=<tid>]`
 * Rejects external URLs, javascript:/data:/blob:, path traversal, non-raster files, and redacted (`exists: false`) refs.
 */
export function resolveSafeCardImageUrl(ref, { fallbackProjectId = '', fallbackTodoId = '' } = {}) {
  if (!ref || typeof ref !== 'object') return ''
  if (ref.exists === false) return ''

  const kind = String(ref.kind || '').trim().toLowerCase()
  const rawUrl = String(ref.url || '').trim()

  if (kind === 'attachment' || (!kind && ref.attachmentId)) {
    const aid = String(ref.attachmentId || ref.attachment_id || '').trim()
    if (SAFE_ATTACHMENT_ID_RE.test(aid)) {
      return `/api/attachments/${encodeURIComponent(aid)}`
    }
    const m = CANONICAL_ATTACHMENT_URL_RE.exec(rawUrl)
    if (m) return `/api/attachments/${encodeURIComponent(m[1])}`
    return ''
  }

  if (kind === 'repo_image' || (!kind && ref.path)) {
    let pid = String(ref.projectId || ref.project_id || fallbackProjectId || '').trim()
    let relPath = String(ref.path || '').trim()
    let tid = String(ref.todoId || ref.todo_id || '').trim()
    if ((!pid || !relPath || !tid) && rawUrl) {
      const legacy = LEGACY_PROJECT_IMAGE_URL_RE.exec(rawUrl)
      if (legacy) {
        try {
          pid = pid || decodeURIComponent(legacy[1])
          relPath = relPath || decodeURIComponent(legacy[2])
        } catch {
          return ''
        }
      } else {
        const asset = REPO_ASSET_URL_RE.exec(rawUrl)
        if (asset) {
          const sp = new URLSearchParams(asset[1])
          pid = pid || String(sp.get('projectId') || '').trim()
          relPath = relPath || String(sp.get('path') || '').trim()
          tid = tid || String(sp.get('todoId') || '').trim()
        }
      }
    }
    tid = tid || String(fallbackTodoId || '').trim()
    const safePath = isSafeRepoRelativeImagePath(relPath)
    if (!SAFE_PROJECT_ID_RE.test(pid) || !safePath) return ''
    return buildSafeRepoAssetHref(pid, safePath, tid)
  }

  // Fallback when only a canonical internal URL was supplied (never external / script / data URLs).
  if (rawUrl) {
    const attM = CANONICAL_ATTACHMENT_URL_RE.exec(rawUrl)
    if (attM) return `/api/attachments/${encodeURIComponent(attM[1])}`
    const legacyM = LEGACY_PROJECT_IMAGE_URL_RE.exec(rawUrl)
    if (legacyM) {
      try {
        const pid = decodeURIComponent(legacyM[1])
        const safePath = isSafeRepoRelativeImagePath(decodeURIComponent(legacyM[2]))
        if (SAFE_PROJECT_ID_RE.test(pid) && safePath) {
          return buildSafeRepoAssetHref(pid, safePath, fallbackTodoId)
        }
      } catch {
        return ''
      }
    }
    const assetM = REPO_ASSET_URL_RE.exec(rawUrl)
    if (assetM) {
      try {
        const sp = new URLSearchParams(assetM[1])
        const pid = String(sp.get('projectId') || '').trim()
        const safePath = isSafeRepoRelativeImagePath(String(sp.get('path') || '').trim())
        const tid = String(sp.get('todoId') || fallbackTodoId || '').trim()
        if (SAFE_PROJECT_ID_RE.test(pid) && safePath) {
          return buildSafeRepoAssetHref(pid, safePath, tid)
        }
      } catch {
        return ''
      }
    }
  }
  return ''
}

function classifyFrontendBeforeAfter(img) {
  if (!img || !img.src) return null
  const rawPath = String(img.path || img.fileName || img.label || '').trim().replace(/\\/g, '/')
  const parts = rawPath.split('/').filter(Boolean)
  const baseName = parts.pop() || rawPath
  const stem = baseName.replace(/\.[^.]+$/, '')
  const explicitRole = String(img.role || '').trim().toLowerCase()
  const parentDirs = parts.map(p => p.toLowerCase())
  const hasDirBefore = parentDirs.some(p => p === 'before' || p === 'old' || p === 'baseline')
  const hasDirAfter = parentDirs.some(p => p === 'after' || p === 'new' || p === 'updated')

  const isStrongBefore = explicitRole === 'before' || hasDirBefore || /(^|[_\-.\s])(before|baseline)([_\-.\s]|$)|\u6539\u524d|\u65e7\u7248/i.test(stem)
  const isStrongAfter = explicitRole === 'after' || hasDirAfter || /(^|[_\-.\s])after([_\-.\s]|$)|\u6539\u540e|\u65b0\u7248/i.test(stem)
  const isSoftBefore = !isStrongBefore && !isStrongAfter && /(^|[_\-.\s])old([_\-.\s]|$)/i.test(stem)
  const isSoftAfter = !isStrongBefore && !isStrongAfter && /(^|[_\-.\s])new([_\-.\s]|$)/i.test(stem)

  let side = ''
  let soft = false
  if (isStrongBefore && !isStrongAfter) side = 'before'
  else if (isStrongAfter && !isStrongBefore) side = 'after'
  else if (isSoftBefore && !isSoftAfter) { side = 'before'; soft = true }
  else if (isSoftAfter && !isSoftBefore) { side = 'after'; soft = true }
  else return null

  let cleaned = stem.toLowerCase()
  if (side === 'before') {
    cleaned = cleaned.replace(/(^|[_\-.\s])(before|baseline|old)([_\-.\s]|$)/gi, '$1$3').replace(/\u6539\u524d|\u65e7\u7248/g, '')
  } else {
    cleaned = cleaned.replace(/(^|[_\-.\s])(after|new|updated)([_\-.\s]|$)/gi, '$1$3').replace(/\u6539\u540e|\u65b0\u7248/g, '')
  }
  const key = cleaned.replace(/[_\-.\s]+/g, '-').replace(/^-|-$/g, '') || '__default__'
  const baseKey = key.replace(/^\d+[-_.\s]+/, '').replace(/^-|-$/g, '') || key
  return { img, side, soft, key, baseKey }
}

function pairFrontendBeforeAfterImages(images = [], idOffset = 0) {
  const befores = []
  const afters = []
  for (let i = 0; i < images.length; i += 1) {
    const c = classifyFrontendBeforeAfter(images[i])
    if (!c) continue
    c.origIdx = i
    if (c.side === 'before') befores.push(c)
    else if (c.side === 'after') afters.push(c)
  }
  if (!befores.length || !afters.length) return { pairs: [], pairedSrcs: new Set() }

  const usedBefore = new Set()
  const usedAfter = new Set()
  const matched = []
  const runPass = matcher => {
    for (let ai = 0; ai < afters.length; ai += 1) {
      if (usedAfter.has(ai)) continue
      const afterItem = afters[ai]
      const bi = befores.findIndex((b, idx) => !usedBefore.has(idx) && (b.soft === afterItem.soft || (!b.soft && !afterItem.soft)) && matcher(b, afterItem))
      if (bi < 0) continue
      usedBefore.add(bi)
      usedAfter.add(ai)
      matched.push({ beforeItem: befores[bi], afterItem })
    }
  }
  runPass((b, a) => b.key === a.key)
  runPass((b, a) => b.baseKey !== '__default__' && b.baseKey === a.baseKey)
  const strongB = befores.filter(b => !b.soft)
  const strongA = afters.filter(a => !a.soft)
  if (matched.length === 0 && strongB.length === 1 && strongA.length === 1) {
    matched.push({ beforeItem: strongB[0], afterItem: strongA[0] })
  }
  matched.sort((a, b) => Math.min(a.beforeItem.origIdx, a.afterItem.origIdx) - Math.min(b.beforeItem.origIdx, b.afterItem.origIdx))

  const pairedSrcs = new Set()
  const pairs = matched.slice(0, 12).map(({ beforeItem, afterItem }, idx) => {
    pairedSrcs.add(beforeItem.img.src)
    pairedSrcs.add(afterItem.img.src)
    const fallbackLabel = afterItem.baseKey !== '__default__' ? afterItem.baseKey : (afterItem.key !== '__default__' ? afterItem.key : '')
    return {
      id: `ba-fact-${idOffset + idx}`,
      label: String(fallbackLabel || afterItem.img.label || beforeItem.img.label || ''),
      caption: String(afterItem.img.caption || beforeItem.img.caption || ''),
      before: { ...beforeItem.img, role: 'before' },
      after: { ...afterItem.img, role: 'after' },
      isNew: false,
    }
  })
  return { pairs, pairedSrcs }
}

/**
 * Decides whether a card's Markdown body should start collapsed to keep visual comparisons
 * immediately visible above the fold.
 */
export function shouldCollapseCardBody(body, { hasVisualEvidence = false } = {}) {
  const text = String(body || '').trim()
  if (!text) return false
  const lines = text.split('\n').filter(l => l.trim().length > 0).length
  if (hasVisualEvidence) return text.length > 220 || lines > 5
  return text.length > 1200 || lines > 22
}

/**
 * Collects and deduplicates all verified evidence items (Before/After pairs, standalone images, documents)
 * from `card.evidence[]` and host-authoritative `facts.evidence`.
 */
export function collectCardEvidence(card, liveSnapshot = null) {
  const projectId = String(card?.projectId || liveSnapshot?.todo?.projectId || card?.facts?.todo?.projectId || '').trim()
  const todoId = String(card?.todoId || liveSnapshot?.todo?.id || card?.facts?.todo?.id || '').trim()
  const rawEvidence = Array.isArray(card?.evidence) ? card.evidence : []
  const factsEvidence = (liveSnapshot || card?.facts)?.evidence || null

  const comparisons = []
  const standaloneImages = []
  const unpairedImages = []
  const documents = []
  const seenImages = new Set()
  const seenDocs = new Set()
  let redactedCount = 0

  const addImageItem = (ref, meta = {}) => {
    if (!ref || ref.exists === false) {
      redactedCount += 1
      return null
    }
    const src = resolveSafeCardImageUrl(ref, { fallbackProjectId: projectId, fallbackTodoId: todoId })
    if (!src) {
      redactedCount += 1
      return null
    }
    const rawPath = String(ref.path || '').trim()
    const fileName = String(ref.originalName || (rawPath ? rawPath.split('/').pop() : '') || '').trim()
    return {
      src,
      kind: ref.kind || 'attachment',
      path: rawPath,
      fileName,
      label: String(meta.label || ref.label || fileName || rawPath || ''),
      caption: String(meta.caption || ref.caption || ''),
      mime: String(ref.mime || ''),
      role: String(meta.role || ref.role || ''),
      width: ref.width ?? null,
      height: ref.height ?? null,
    }
  }

  for (let i = 0; i < rawEvidence.length; i += 1) {
    const ev = rawEvidence[i]
    if (!ev || typeof ev !== 'object') continue
    if (ev.kind === 'before_after') {
      const afterItem = ev.after ? addImageItem(ev.after, { label: ev.label, caption: ev.caption, role: 'after' }) : null
      const beforeItem = ev.before ? addImageItem(ev.before, { label: ev.label, caption: ev.caption, role: 'before' }) : null
      if (afterItem) seenImages.add(afterItem.src)
      if (beforeItem) seenImages.add(beforeItem.src)
      if (afterItem || beforeItem) {
        comparisons.push({
          id: `ba-${i}`,
          label: String(ev.label || afterItem?.label || beforeItem?.label || ''),
          caption: String(ev.caption || ''),
          before: beforeItem,
          after: afterItem,
          isNew: !ev.before || !beforeItem,
        })
      }
      continue
    }
    if (ev.kind === 'attachment' || ev.kind === 'repo_image') {
      const img = addImageItem(ev)
      if (img && !seenImages.has(img.src)) {
        seenImages.add(img.src)
        unpairedImages.push(img)
      }
      continue
    }
    if (ev.kind === 'document') {
      if (ev.exists === false) {
        redactedCount += 1
        continue
      }
      const did = String(ev.documentId || '').trim()
      if (SAFE_DOCUMENT_ID_RE.test(did) && !seenDocs.has(did)) {
        seenDocs.add(did)
        documents.push({
          documentId: did,
          title: String(ev.label || ev.title || ''),
          caption: String(ev.caption || ''),
          charCount: Number(ev.charCount || 0),
          docKind: String(ev.docKind || 'note'),
        })
      }
    }
  }

  // Pair standalone card and live-fact images together so every card kind gets the same comparison behavior.
  for (const imgRef of Array.isArray(factsEvidence?.images) ? factsEvidence.images : []) {
    const img = addImageItem(imgRef)
    if (img && !seenImages.has(img.src)) {
      seenImages.add(img.src)
      unpairedImages.push(img)
    }
  }
  if (unpairedImages.length > 0) {
    const { pairs, pairedSrcs } = pairFrontendBeforeAfterImages(unpairedImages, comparisons.length)
    for (const pair of pairs) comparisons.push(pair)
    for (const img of unpairedImages) {
      if (!pairedSrcs.has(img.src)) standaloneImages.push(img)
    }
  }
  for (const docRef of Array.isArray(factsEvidence?.documents) ? factsEvidence.documents : []) {
    const did = String(docRef?.documentId || '').trim()
    if (SAFE_DOCUMENT_ID_RE.test(did) && !seenDocs.has(did)) {
      seenDocs.add(did)
      documents.push({
        documentId: did,
        title: String(docRef.title || ''),
        caption: '',
        charCount: Number(docRef.charCount || 0),
        docKind: String(docRef.kind || 'note'),
      })
    }
  }

  return { comparisons, standaloneImages, documents, redactedCount }
}

/**
 * Structures a user question sent from inside a card into the bound topic thread so the
 * lead/author has full card context without closing the card.
 */
export function buildCardThreadMessage(card, text) {
  const clean = String(text || '').trim()
  if (!clean) return ''
  const title = String(card?.title || '').trim()
  const rev = Number(card?.revision || 1)
  const prefix = title ? `[card:${card.id} r${rev} · ${title}]` : `[card:${card?.id || ''}]`
  return `${prefix}\n${clean}`
}

/**
 * Filters a topic's messages to show the discussion relevant to a card (tagged with `meta.cardId`
 * plus the assistant replies directly following a card-tagged question), or all topic messages.
 */
export function filterCardThreadMessages(messages = [], card = null, { showAllTopic = false } = {}) {
  const list = Array.isArray(messages) ? messages.filter(Boolean) : []
  if (showAllTopic || !card?.id) return list.slice(-40)
  const out = []
  let insideCardWindow = false
  for (const msg of list) {
    const taggedId = String(msg?.meta?.cardId || '').trim()
    const mentionsCard = typeof msg?.content === 'string' && msg.content.includes(`[card:${card.id}`)
    if (taggedId === card.id || mentionsCard) {
      out.push(msg)
      insideCardWindow = true
      continue
    }
    if (insideCardWindow && msg.role !== 'user') {
      out.push(msg)
      continue
    }
    if (msg.role === 'user') {
      insideCardWindow = false
    }
  }
  return out
}

/** ⌘⇧D / Ctrl+Shift+D (no Alt) toggles the centered Card Deck Stage. */
export function matchesDeckToggleKey(e) {
  if (!e || e.isComposing || e.keyCode === 229) return false
  if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return false
  return e.code === 'KeyD' || String(e.key || '').toLowerCase() === 'd'
}

function readDigit1To4(e) {
  if (e.code === 'Digit1' || e.key === '1') return 1
  if (e.code === 'Digit2' || e.key === '2') return 2
  if (e.code === 'Digit3' || e.key === '3') return 3
  if (e.code === 'Digit4' || e.key === '4') return 4
  return 0
}

/**
 * Pure keyboard router for the Card Deck Stage:
 *   - ⇧⌘[ / Ctrl+Shift+[: previous card in the list
 *   - ⇧⌘] / Ctrl+Shift+]: next card in the list
 *   - ⌘1–4 / Ctrl+1–4: quick decide / select option / trigger action 1–4 on the card shown
 *   - ⌘Enter / Ctrl+Enter: submit current card decision/action
 */
export function resolveDeckKeyAction(e, {
  open = false,
  nestedOverlayOpen = false,
  busy = false,
  actionable = false,
} = {}) {
  if (!open || !e || e.defaultPrevented || nestedOverlayOpen) return null
  if (e.isComposing || e.keyCode === 229) return null

  const mod = Boolean(e.metaKey || e.ctrlKey)
  if (!mod || e.altKey) return null

  // ⇧⌘[ / ⇧⌘] — switch card
  if (e.shiftKey) {
    if (e.code === 'BracketLeft' || e.key === '[' || e.key === '{') return { type: 'prev' }
    if (e.code === 'BracketRight' || e.key === ']' || e.key === '}') return { type: 'next' }
    return null
  }

  // ⌘1–4 — quick decide / quick action
  const digit = readDigit1To4(e)
  if (digit > 0) {
    if (busy || !actionable) return null
    return { type: 'quick-slot', index: digit - 1 }
  }

  // ⌘Enter — submit current card
  if (e.key === 'Enter' && !busy && actionable) {
    return { type: 'submit' }
  }

  return null
}

/**
 * Formats 7-dimension risk entries in canonical order without computing any aggregate total score.
 */
export function orderedRiskDimensions(risk) {
  const dims = risk?.dimensions && typeof risk.dimensions === 'object' ? risk.dimensions : null
  if (!dims) return []
  const out = []
  for (const key of RISK_DIMENSION_ORDER) {
    const entry = dims[key]
    if (!entry || typeof entry !== 'object') continue
    const level = String(entry.level || '').toLowerCase()
    if (!['low', 'medium', 'high'].includes(level)) continue
    out.push({ key, level, reason: String(entry.reason || '').trim() })
  }
  return out
}
