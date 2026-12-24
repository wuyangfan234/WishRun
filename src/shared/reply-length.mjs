// #73 Chief reply-length discipline: limit constants, character counting, and the Markdown
// document-reference syntax shared by the kernel (prompt, MCP save_document, message meta)
// and the web UI (document cards). Zero dependencies; safe to import from frontend/src.
import { splitVisualBlocks } from './visual-block.mjs'

export const DEFAULT_CHIEF_REPLY_MAX_CHARS = 1200
export const MIN_CHIEF_REPLY_MAX_CHARS = 400
export const MAX_CHIEF_REPLY_MAX_CHARS = 10000

/** Clamp the configurable per-reply character ceiling to [400, 10000]; bad input → fallback. */
export function normalizeChiefReplyMaxChars(raw, fallback = DEFAULT_CHIEF_REPLY_MAX_CHARS) {
  const fbNum = Math.floor(Number(fallback))
  const fb = Number.isFinite(fbNum)
    ? Math.max(MIN_CHIEF_REPLY_MAX_CHARS, Math.min(MAX_CHIEF_REPLY_MAX_CHARS, fbNum))
    : DEFAULT_CHIEF_REPLY_MAX_CHARS
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean' || typeof raw === 'object') return fb
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n)) return fb
  return Math.max(MIN_CHIEF_REPLY_MAX_CHARS, Math.min(MAX_CHIEF_REPLY_MAX_CHARS, n))
}

/** Characters as the user perceives them: Unicode code points (one CJK character = 1, emoji = 1). */
export function countReplyChars(text) {
  return Array.from(String(text ?? '')).length
}

// Document reference syntax: a plain Markdown link whose destination is the document's API path.
//   [标题](/api/documents/doc-xxx "4012 字")
// It reads as a normal link in the Markdown source and survives copy/paste anywhere; the web UI
// turns it into a card. The optional title carries the character count.
export const DOCUMENT_PATH_PREFIX = '/api/documents/'
export const DOCUMENT_ID_RE = /^[A-Za-z0-9_-]{4,80}$/
const DOC_HREF_RE = /^(?:https?:\/\/[^/\s]+)?\/api\/documents\/([A-Za-z0-9_-]{4,80})(?:\.md)?\/?$/i
const DOC_LINK_IN_TEXT_RE = /\]\(\s*<?((?:https?:\/\/[^/\s)]+)?\/api\/documents\/[A-Za-z0-9_-]{4,80}(?:\.md)?\/?)>?(?:\s+"[^"]*")?\s*\)/gi

export function documentUrl(id) {
  return `${DOCUMENT_PATH_PREFIX}${encodeURIComponent(String(id || ''))}`
}

/** Returns the document id when `href` points at a document (relative or same-path absolute URL), else ''. */
export function parseDocumentHref(href) {
  const m = DOC_HREF_RE.exec(String(href || '').trim())
  return m ? m[1] : ''
}

function cleanLinkLabel(title) {
  return String(title || '未命名文档').replace(/[[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() || '未命名文档'
}

/** The exact Markdown the Chief should paste into its reply to reference a saved document. */
export function documentReference({ id, title, charCount } = {}) {
  const n = Number(charCount)
  const tail = Number.isFinite(n) && n >= 0 ? ` "${Math.floor(n)} 字"` : ''
  return `[${cleanLinkLabel(title)}](${documentUrl(id)}${tail})`
}

/** Document ids referenced from a Markdown text, in order of appearance, de-duplicated. */
export function extractDocumentRefs(text) {
  const ids = []
  for (const m of String(text || '').matchAll(DOC_LINK_IN_TEXT_RE)) {
    const id = parseDocumentHref(m[1])
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * Meta recorded on every Chief reply: how long it was, against which limit, and whether it went over.
 * #333: the limit applies to prose only. `charCount` still counts the whole reply; `proseChars` leaves out closed
 * `wishrun-visual` fences, whose JSON the reader sees as a chart. Without such a block the two are equal.
 */
export function buildReplyLengthMeta(text, limit = DEFAULT_CHIEF_REPLY_MAX_CHARS) {
  const replyLimit = normalizeChiefReplyMaxChars(limit)
  const charCount = countReplyChars(text)
  const { prose, count: visualBlocks } = splitVisualBlocks(text)
  const proseChars = visualBlocks ? countReplyChars(prose) : charCount
  return {
    charCount,
    proseChars,
    visualBlocks,
    replyLimit,
    overLength: proseChars > replyLimit,
    docRefs: extractDocumentRefs(text),
  }
}
