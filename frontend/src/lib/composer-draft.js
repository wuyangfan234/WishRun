import { t as translate, tZh } from './i18n/index.js'
// Pure helpers for Chief composer draft persistence, Kanban card -> composer drag-and-drop,
// and compact queue summarization (no JSX / DOM coupling so `node --test` can import directly).
import { isAutomatedWakeMessage, summarizeAutomatedWake } from './workbench-ui.js'
import { attachmentHref, pendingFileKind } from './attachments.js'

export const COMPOSER_DRAFT_STORAGE_KEY = 'infinite-code:composer-drafts:v1'
export const CARD_DRAG_MIME = 'application/x-ic-todo-card'
export const MAX_DRAFT_TOPICS = 40
export const MAX_DRAFT_TEXT_CHARS = 48_000
export const MAX_REFERENCED_CARDS = 12

function resolveStore(s) {
  if (s) return s
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

function readAllDrafts(storage) {
  try {
    const raw = resolveStore(storage)?.getItem(COMPOSER_DRAFT_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeAllDrafts(map, storage) {
  const s = resolveStore(storage)
  if (!s) return
  try {
    const entries = Object.entries(map || {})
      .filter(([k, v]) => k && v && typeof v === 'object')
      .sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0))
      .slice(0, MAX_DRAFT_TOPICS)
    if (entries.length === 0) {
      s.removeItem(COMPOSER_DRAFT_STORAGE_KEY)
      return
    }
    s.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    // Private browsing or localStorage quota exceeded: degrade gracefully without throwing.
  }
}

export function normalizeCardRef(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  if (!id) return null
  const num = Number(raw.number)
  return {
    id,
    number: Number.isFinite(num) && num > 0 ? Math.round(num) : 0,
    title: String(raw.title || '').trim().slice(0, 140),
    phase: String(raw.phase || '').trim(),
    projectId: String(raw.projectId || '').trim(),
  }
}

function sanitizeDraftAttachments(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const it of list) {
    if (!it || it.status !== 'ready' || !it.attachment?.id) continue
    out.push({
      localId: String(it.localId || `att-${it.attachment.id}`),
      name: String(it.name || it.attachment.originalName || translate('common.attachments')),
      size: Number(it.size || it.attachment.size || 0),
      kind: it.kind === 'document' ? 'document' : 'image',
      status: 'ready',
      progress: 100,
      previewUrl: '',
      attachment: it.attachment,
      deduplicated: Boolean(it.deduplicated),
    })
    if (out.length >= 16) break
  }
  return out
}

export function emptyComposerDraft() {
  return { text: '', cards: [], attachments: [] }
}

export function readComposerDraft(topicId, storage) {
  const tid = String(topicId || '').trim()
  if (!tid) return emptyComposerDraft()
  const all = readAllDrafts(storage)
  const entry = all[tid]
  if (!entry || typeof entry !== 'object') return emptyComposerDraft()
  return {
    text: typeof entry.text === 'string' ? entry.text.slice(0, MAX_DRAFT_TEXT_CHARS) : '',
    cards: Array.isArray(entry.cards) ? entry.cards.map(normalizeCardRef).filter(Boolean).slice(0, MAX_REFERENCED_CARDS) : [],
    attachments: sanitizeDraftAttachments(entry.attachments),
  }
}

export function writeComposerDraft(topicId, draft, storage) {
  const tid = String(topicId || '').trim()
  if (!tid) return
  const text = typeof draft?.text === 'string' ? draft.text.slice(0, MAX_DRAFT_TEXT_CHARS) : ''
  const cards = Array.isArray(draft?.cards) ? draft.cards.map(normalizeCardRef).filter(Boolean).slice(0, MAX_REFERENCED_CARDS) : []
  const attachments = sanitizeDraftAttachments(draft?.attachments)
  const all = readAllDrafts(storage)
  if (!text && cards.length === 0 && attachments.length === 0) {
    if (Object.hasOwn(all, tid)) {
      delete all[tid]
      writeAllDrafts(all, storage)
    }
    return
  }
  all[tid] = { text, cards, attachments, updatedAt: Date.now() }
  writeAllDrafts(all, storage)
}

// Scope a successful send to the text and items actually submitted, even after a topic switch.
export function draftAfterSend(current, sent) {
  return {
    text: current.text === sent.text ? '' : current.text,
    cards: current.cards.filter(card => !sent.cards.some(c => c.id === card.id)),
    attachments: current.attachments.filter(file => !sent.attachments.some(a => a.localId === file.localId)),
  }
}

/**
 * #349 A refused send goes back in front of whatever was typed since. The newer text, cards and files all stay;
 * in front, because the caret and the unfinished sentence are at the end.
 */
export function draftAfterReject(current, sent) {
  const kept = file => current.attachments.some(it => it.localId === file.localId
    || Boolean(file.attachment?.id && it.attachment?.id === file.attachment.id))
  return {
    text: [sent.text, current.text].filter(Boolean).join('\n'),
    cards: sent.cards.reduce(mergeReferencedCard, current.cards),
    attachments: [...sent.attachments.filter(file => !kept(file)), ...current.attachments],
  }
}

export function clearComposerDraft(topicId, storage) {
  const tid = String(topicId || '').trim()
  if (!tid) return
  const all = readAllDrafts(storage)
  if (Object.hasOwn(all, tid)) {
    delete all[tid]
    writeAllDrafts(all, storage)
  }
}

/* ---------- Card -> Composer Drag-and-Drop ---------- */

export function serializeDraggedCard(card) {
  const norm = normalizeCardRef(card)
  return norm ? JSON.stringify(norm) : ''
}

export function hasDraggedCardType(dataTransfer) {
  if (!dataTransfer) return false
  try {
    return Array.from(dataTransfer.types || []).includes(CARD_DRAG_MIME)
  } catch {
    return false
  }
}

export function parseDraggedCard(dataTransfer) {
  if (!dataTransfer || typeof dataTransfer.getData !== 'function') return null
  try {
    const raw = dataTransfer.getData(CARD_DRAG_MIME)
    if (!raw) return null
    return normalizeCardRef(JSON.parse(raw))
  } catch {
    return null
  }
}

export function mergeReferencedCard(cards = [], card) {
  const norm = normalizeCardRef(card)
  if (!norm) return Array.isArray(cards) ? cards : []
  const list = Array.isArray(cards) ? cards : []
  if (list.some(c => c.id === norm.id)) return list
  return [...list, norm].slice(0, MAX_REFERENCED_CARDS)
}

export function formatReferencedCardsPrefix(cards = []) {
  const list = (Array.isArray(cards) ? cards : []).map(normalizeCardRef).filter(Boolean)
  if (list.length === 0) return ''
  return list
    .map(c => tZh('composer.reference', { first: c.number ? `#${c.number} ` : '', id: c.id, title: c.title || tZh('approvals.untitledTask') }))
    .join('\n')
}

export function buildComposedPrompt(text = '', cards = []) {
  const trimmed = String(text || '').trim()
  const prefix = formatReferencedCardsPrefix(cards)
  if (!prefix) return trimmed
  if (!trimmed) return tZh('composer.askProgress', { prefix })
  return `${prefix}\n\n${trimmed}`
}

export function draftAfterWithdraw(current, item) {
  const { meta } = item
  const refs = meta?.referencedCards ?? meta?.cards
  const incoming = Array.isArray(refs) ? refs.map(normalizeCardRef).filter(Boolean) : []
  const cards = incoming.reduce(mergeReferencedCard, current.cards)
  let text = typeof item.text === 'string' ? item.text : ''
  // Strip only a prefix we can rebuild from the tray. Older messages carry references as text only.
  const prefix = formatReferencedCardsPrefix(incoming)
  if (prefix && text.startsWith(prefix + '\n\n') && incoming.every(ref => cards.some(c => c.id === ref.id))) {
    text = text.slice(prefix.length + 2)
  }

  const attachments = [...current.attachments]
  for (const file of Array.isArray(meta?.attachments) ? meta.attachments : []) {
    const attachment = typeof file === 'string' ? { id: file } : file
    if (!attachment?.id || attachments.some(it => it.attachment?.id === attachment.id)) continue
    const { id, originalName, mime, size, width, height } = attachment
    attachments.push({
      localId: `att-${id}`, name: originalName || id, size, kind: pendingFileKind({ name: originalName, type: mime }),
      status: 'ready', progress: 100, deduplicated: true,
      attachment: { id, originalName, mime, size, width, height, url: attachmentHref(attachment) },
    })
  }
  return { text: [current.text, text].filter(Boolean).join('\n'), cards, attachments }
}

/* ---------- Topic Queue Presentation (10-Card Wake Flood Protection) ---------- */

/**
 * Separate user-authored queued messages (always visible & individually controllable) from automated
 * wake rows, and compute a concise 1-line summary when multiple automated wakes pile up.
 */
export function summarizeTopicQueue(queue = [], todosById = null) {
  const list = Array.isArray(queue) ? queue : []
  const userItems = []
  const wakeItems = []
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    if (!item) continue
    if (isAutomatedWakeMessage(item)) {
      wakeItems.push({ item, index: i, summary: summarizeAutomatedWake(item, todosById) })
    } else {
      userItems.push({ item, index: i })
    }
  }
  const wakeCardTags = []
  const seenTags = new Set()
  for (const w of wakeItems) {
    for (const tag of w.summary.cardTags || []) {
      if (!seenTags.has(tag)) {
        seenTags.add(tag)
        wakeCardTags.push(tag)
      }
    }
  }
  const wakeCount = wakeItems.reduce((n, w) => n + Math.max(1, Number(w.summary.count || 1)), 0)
  let collapsedWakeLabel = ''
  if (wakeItems.length > 0) {
    if (wakeItems.length === 1 && wakeCount === 1) {
      collapsedWakeLabel = wakeItems[0].summary.text
    } else if (wakeCardTags.length > 0) {
      const head = wakeCardTags.slice(0, 4).join(translate('punctuation.list'))
      const more = wakeCardTags.length > 4 ? translate('composerDraft.cardsTotal', { count: wakeCardTags.length }) : ''
      collapsedWakeLabel = translate('composerDraft.reminderPendingForTheLead', { head, more, wakeCount })
    } else {
      collapsedWakeLabel = translate('composerDraft.reminderWakesPendingForTheLead', { wakeCount })
    }
  }
  return {
    total: list.length,
    userItems,
    wakeItems,
    wakeCount,
    collapsedWakeLabel,
  }
}

// Group only neighbouring wake rows. A user turn is a hard boundary both on screen and at dispatch.
export function orderedTopicQueue(queue, todosById) {
  const rows = []
  for (let i = 0; i < queue.length;) {
    const index = i
    const item = queue[i++]
    if (!isAutomatedWakeMessage(item)) {
      rows.push({ item, index })
      continue
    }
    while (i < queue.length && isAutomatedWakeMessage(queue[i])) i++
    rows.push({ item, index, wakes: summarizeTopicQueue(queue.slice(index, i), todosById) })
  }
  return rows
}
