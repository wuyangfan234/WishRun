import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Copy, Download, ExternalLink, FileText, X } from 'lucide-react'
import { copyText, formatShanghaiTime, rpc } from '../lib/api.js'
import { downloadMarkdown } from '../lib/markdown-export.js'
import {
  countReplyChars,
  documentFilename,
  documentUrl,
  formatCharCount,
  loadDocument,
  parseCharCountTitle,
} from '../lib/doc-ref.js'
import RichContent from './RichContent.jsx'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'

/**
 * #73: a document reference inside chat Markdown (`[标题](/api/documents/<id> "N 字")`), rendered as a
 * card: title + character count + 「打开」. The card is still a real link to the raw Markdown, so
 * middle-click / copy-link keep working; a plain click opens the preview drawer instead.
 */
export default function DocRefCard({ docId, label = '', linkTitle = '', notify, projectId = '' }) {
  const [doc, setDoc] = useState(null)
  const [missing, setMissing] = useState(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    let alive = true
    loadDocument(docId, rpc)
      .then(d => {
        if (!alive) return
        setDoc(d)
        setMissing(!d)
      })
      .catch(() => { if (alive) setMissing(false) })
    return () => { alive = false }
  }, [docId])

  const title = doc?.title || label || translate('knowledge.document')
  const count = doc ? countReplyChars(doc.content) : parseCharCountTitle(linkTitle)
  const href = documentUrl(docId)

  const openDrawer = e => {
    if (e && (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1)) return
    e?.preventDefault()
    setOpen(true)
    loadDocument(docId, rpc, { refresh: true })
      .then(d => { setDoc(d); setMissing(!d) })
      .catch(err => notify?.(translate('docRefCard.failedToLoadDocument', { message: err?.message || err }), 'error'))
  }

  return (
    <>
      <a
        href={href}
        className={`ic-docref${missing ? ' is-missing' : ''}`}
        onClick={openDrawer}
        data-testid="doc-ref-card"
        data-doc-id={docId}
        title={`${title}${count != null ? ` · ${formatCharCount(count)}` : ''}`}
      >
        <span className="ic-docref-icon" aria-hidden="true"><FileText size={16} /></span>
        <span className="ic-docref-text">
          <span className="ic-docref-title">{title}</span>
          <span className="ic-docref-meta" data-testid="doc-ref-meta">
            {missing ? translate('docRefCard.documentMissingOrDeleted') : translate('docRefCard.markdownDocument', { value: formatCharCount(count) })}
          </span>
        </span>
        <span className="ic-docref-open">{translate('docRefCard.open')}</span>
      </a>
      <DocPreviewDrawer
        open={open}
        doc={doc}
        docId={docId}
        fallbackTitle={title}
        missing={missing}
        projectId={projectId}
        notify={notify}
        onClose={() => setOpen(false)}
      />
    </>
  )
}

function DocPreviewDrawer({ open, doc, docId, fallbackTitle, missing, projectId, notify, onClose }) {
  const { mounted, closing, onAnimationEnd } = usePresence(open, 170, 'ic-drawer-exit')
  useBackLayer(open, LAYER.dialog, onClose)
  useEffect(() => {
    if (!open) return undefined
    const onKey = e => {
      if (e.key !== 'Escape') return
      e.stopImmediatePropagation()
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open, onClose])

  const handleCopy = useCallback(async () => {
    const ok = await copyText(doc?.content || '')
    notify?.(ok ? translate('docRefCard.documentTextCopied') : translate('docRefCard.copyFailedSelectTheTextAnd'), ok ? 'success' : 'error')
  }, [doc, notify])

  const handleDownload = useCallback(() => {
    if (!doc) return
    const ok = downloadMarkdown(documentFilename(doc), doc.content || '')
    if (!ok) notify?.(translate('docRefCard.downloadsAreUnavailableUseCopyInstead'), 'error')
  }, [doc, notify])

  if (!mounted) return null

  const body = (
    <div
      className={`ic-drawer-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={e => { e.stopPropagation(); onClose() }}
    >
      <aside
        className={`ic-drawer ic-kb-drawer ic-docref-drawer${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={translate('docRefCard.documentPreview')}
        data-testid="doc-ref-drawer"
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        <div className="ic-modal-head">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="ic-row" style={{ marginBottom: '6px', gap: '6px' }}>
              <span className="ic-badge">{translate('knowledge.document')}</span>
              {doc && <span className="ic-badge" data-testid="doc-ref-drawer-count">{formatCharCount(countReplyChars(doc.content))}</span>}
            </div>
            <h2 className="ic-doc-title">{doc?.title || fallbackTitle}</h2>
            {doc && <div className="ic-hint">{translate('docRefCard.updated')} {formatShanghaiTime(doc.updatedAt)}</div>}
          </div>
          <button type="button" className="ic-btn icon ghost" onClick={onClose} aria-label={translate('docRefCard.closeDocumentPreview')}>
            <X size={16} />
          </button>
        </div>
        <div className="ic-kb-actions">
          <button type="button" className="ic-btn sm" onClick={handleCopy} disabled={!doc} data-testid="doc-ref-copy">
            <Copy size={13} />
            {translate('docRefCard.copyText')}
          </button>
          <button type="button" className="ic-btn sm" onClick={handleDownload} disabled={!doc} data-testid="doc-ref-download">
            <Download size={13} />
            {translate('docRefCard.downloadMd')}
          </button>
          <span style={{ flex: 1 }} />
          <a className="ic-btn sm ghost" href={documentUrl(docId)} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={13} />
            {translate('docRefCard.original')}
          </a>
        </div>
        <div className="ic-modal-body">
          <div className="ic-kb-reader" data-testid="doc-ref-drawer-body">
            {doc ? (
              <RichContent content={doc.content} projectId={doc.projectId || projectId} baseDir={doc.baseDir || ''} notify={notify} />
            ) : (
              <div className="ic-hint">{missing ? translate('docRefCard.documentMissingOrDeleted2') : translate('common.loading')}</div>
            )}
          </div>
        </div>
      </aside>
    </div>
  )
  return typeof document !== 'undefined' ? createPortal(body, document.body) : body
}
