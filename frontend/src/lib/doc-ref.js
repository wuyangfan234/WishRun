import { localeTag, t as translate } from './i18n/index.js'
import { CHAR_COUNT_TITLE_RE } from './i18n/zh.js'
// #73 Document references inside chat Markdown: `[标题](/api/documents/<id> "N 字")` → card.
// The syntax helpers are shared with the kernel (src/shared/reply-length.mjs) so both sides agree.
import {
  countReplyChars,
  documentReference,
  documentUrl,
  extractDocumentRefs,
  parseDocumentHref,
} from '../../../src/shared/reply-length.mjs'
import { titleSlug } from './markdown-export.js'

export { countReplyChars, documentReference, documentUrl, extractDocumentRefs, parseDocumentHref }

/** "4012 字" (link title written by save_document) → 4012; anything else → null. */
export function parseCharCountTitle(title) {
  const m = CHAR_COUNT_TITLE_RE.exec(String(title || ''))
  return m ? Number(m[1]) : null
}

export function formatCharCount(n) {
  if (!Number.isFinite(Number(n))) return '—'
  return translate('docRef.chars', { value: Number(n).toLocaleString(localeTag()) })
}

/** Download filename for a document: keeps CJK, drops path/shell-hostile characters. */
export function documentFilename(doc) {
  return `${titleSlug(doc?.title || translate('knowledge.document'), 48)}.md`
}

// One in-flight / settled fetch per document id, shared by every card on the page.
const cache = new Map()

export function loadDocument(id, rpc, { refresh = false } = {}) {
  const key = String(id || '')
  if (!key) return Promise.resolve(null)
  if (!refresh && cache.has(key)) return cache.get(key)
  const p = Promise.resolve()
    .then(() => rpc('get-document', { id: key }))
    .then(res => res?.document || null)
    .catch(err => {
      if (cache.get(key) === p) cache.delete(key)
      throw err
    })
  cache.set(key, p)
  return p
}

export function resetDocumentCache(id) {
  if (id) cache.delete(String(id))
  else cache.clear()
}

// List refreshes can observe a newer save made by another tab or an MCP session.
export function checkDocumentVersions(documents) {
  for (const { id, updatedAt } of documents) {
    const cached = cache.get(id)
    cached?.then(doc => {
      if (cache.get(id) === cached && (!doc || doc.updatedAt < updatedAt)) cache.delete(id)
    }, () => {}) // loadDocument already evicts rejected requests.
  }
}
