import { kernelText } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Download,
  Eye,
  File as FileIcon,
  FileArchive,
  FileCode,
  FileSpreadsheet,
  FileText,
  ImageOff,
  Presentation,
  RefreshCw,
  X,
} from 'lucide-react'
import { formatFileSize } from '../lib/api.js'
import {
  attachmentHref,
  attachmentTypeInfo,
  clipPreviewText,
  splitAttachments,
  stepGalleryIndex,
} from '../lib/attachments.js'
import RichContent, { ImageLightbox } from './RichContent.jsx'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'

const DOC_ICONS = {
  text: FileText,
  code: FileCode,
  sheet: FileSpreadsheet,
  archive: FileArchive,
  slides: Presentation,
  pdf: FileText,
  doc: FileText,
  file: FileIcon,
}

export function AttachmentTypeIcon({ icon, size = 18 }) {
  const Icon = DOC_ICONS[icon] || FileIcon
  return <Icon size={size} aria-hidden="true" />
}

function imageMeta(att) {
  const isSvg = /^image\/svg(?:\+xml)?(?:[;\s]|$)/i.test(String(att?.mime || '').trim())
    || /\.svg(?:[?#]|$)/i.test(String(att?.originalName || ''))
  const dims = !isSvg && att.width && att.height ? `${att.width}×${att.height}` : ''
  return [dims, att.size ? formatFileSize(att.size) : ''].filter(Boolean).join(' · ')
}

/** Inline thumbnail (≤160px tall, object-fit: cover, lazy). A failed load shows a placeholder with 重试. */
function AttachmentThumb({ att, onOpen }) {
  const href = attachmentHref(att)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const src = retry > 0 ? `${href}?retry=${retry}` : href
  const name = att.originalName || att.id
  if (failed) {
    return (
      <div className="ic-att-thumb is-broken" data-testid="attachment-thumb-broken" role="group" aria-label={translate('messageAttachments.couldNotLoad', { name })}>
        <ImageOff size={18} aria-hidden="true" />
        <span className="ic-att-thumb-broken-name" title={name}>{name}</span>
        <span className="ic-att-thumb-broken-hint">{translate('messageAttachments.cannotLoadImage')}</span>
        <button
          type="button"
          className="ic-btn sm"
          data-testid="attachment-thumb-retry"
          onClick={() => {
            setFailed(false)
            setRetry(n => n + 1)
          }}
        >
          <RefreshCw size={13} />
          {translate('preview.retry')}
        </button>
      </div>
    )
  }
  return (
    <button
      type="button"
      className="ic-att-thumb"
      onClick={onOpen}
      title={translate('messageAttachments.viewFullSize', { name, second: imageMeta(att) ? ` · ${imageMeta(att)}` : '' })}
      aria-label={translate('messageAttachments.viewFullSize2', { name })}
      data-testid="attachment-thumb"
    >
      <img
        key={retry}
        src={src}
        alt={name}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
      />
    </button>
  )
}

/** Right-side drawer previewing a text / Markdown attachment fetched from its same-origin relative URL. */
export function AttachmentPreviewDrawer({ open, att, onClose, notify }) {
  const isOpen = open !== undefined ? Boolean(open && att) : Boolean(att)
  const { mounted, closing, onAnimationEnd } = usePresence(isOpen, 170, 'ic-drawer-exit')
  const shownAtt = useRetainedValue(att, isOpen)
  useBackLayer(isOpen, LAYER.dialog, () => onClose?.())
  const href = shownAtt ? attachmentHref(shownAtt) : ''
  const info = shownAtt ? attachmentTypeInfo(shownAtt) : { icon: 'text', label: '', markdown: false }
  const name = shownAtt ? (shownAtt.originalName || shownAtt.id) : ''
  const [state, setState] = useState({ status: 'loading', text: '', truncated: false, error: '' })
  const shownState = useRetainedValue(state, isOpen)
  const [reload, setReload] = useState(0)
  const closeRef = useRef(null)
  const drawerRef = useRef(null)
  useDialogFocus(drawerRef, { open: isOpen })

  useEffect(() => {
    if (!isOpen || !href) return undefined
    let alive = true
    setState({ status: 'loading', text: '', truncated: false, error: '' })
    fetch(href, { credentials: 'same-origin' })
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const { text, truncated } = clipPreviewText(await res.text())
        if (alive) setState({ status: 'ready', text, truncated, error: '' })
      })
      .catch(err => {
        if (alive) setState({ status: 'error', text: '', truncated: false, error: String(err?.message || err) })
      })
    return () => { alive = false }
  }, [isOpen, href, reload])

  // The listener stays registered while the drawer is open: the parent passes a new onClose on every render, and React
  // can render between two window keydown listeners; re-adding this one at that moment would drop the Esc (#328, #329).
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    if (!isOpen) return undefined
    const onKey = e => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // A dialog or lightbox opened after the drawer takes Esc first.
      if (document.querySelector('.ic-backdrop, .ic-lightbox-backdrop:not(.is-closing), [role="alertdialog"]')) return
      e.stopPropagation()
      onCloseRef.current?.()
    }
    window.addEventListener('keydown', onKey)
    closeRef.current?.focus?.()
    return () => window.removeEventListener('keydown', onKey)
  }, [isOpen])

  if (!mounted || !shownAtt || typeof document === 'undefined') return null

  const drawerNode = (
    <div
      className={`ic-drawer-backdrop ic-att-preview-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={onClose}
    >
      <aside
        ref={drawerRef}
        className={`ic-att-preview${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={translate('messageAttachments.preview', { name })}
        data-testid="attachment-preview"
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        <header className="ic-att-preview-head">
          <span className="ic-att-doc-icon" aria-hidden="true"><AttachmentTypeIcon icon={info.icon} /></span>
          <div className="ic-att-preview-title">
            <strong title={name}>{name}</strong>
            <span className="ic-hint ic-mono">{[kernelText(info.label), shownAtt.size ? formatFileSize(shownAtt.size) : ''].filter(Boolean).join(' · ')}</span>
          </div>
          <a className="ic-btn sm" href={href} download={name} title={translate('preview.downloadOriginal')}>
            <Download size={13} />
            {translate('preview.download')}
          </a>
          <button ref={closeRef} type="button" className="ic-btn icon sm" onClick={onClose} aria-label={translate('messageAttachments.closePreview')}>
            <X size={15} />
          </button>
        </header>
        <div className="ic-att-preview-body">
          {shownState.status === 'loading' && <div className="ic-hint">{translate('messageAttachments.reading')}</div>}
          {shownState.status === 'error' && (
            <div className="ic-att-preview-error" data-testid="attachment-preview-error">
              <span>{translate('messageAttachments.previewFailed')}{shownState.error}{translate('punctuation.close')}</span>
              <button type="button" className="ic-btn sm" onClick={() => setReload(n => n + 1)}>
                <RefreshCw size={13} />
                {translate('preview.retry')}
              </button>
            </div>
          )}
          {shownState.status === 'ready' && (
            <>
              {shownState.truncated && <div className="ic-hint">{translate('messageAttachments.largeFileShowingTheFirst')} {Math.round(shownState.text.length / 1000)}{translate('messageAttachments.kCharactersDownloadForFullText')}</div>}
              {info.markdown
                ? <RichContent content={shownState.text} notify={notify} className="ic-att-preview-md" />
                : <pre className="ic-code-pre ic-att-preview-pre" data-testid="attachment-preview-text">{shownState.text || translate('preview.emptyFile')}</pre>}
            </>
          )}
        </div>
      </aside>
    </div>
  )
  return createPortal(drawerNode, document.body)
}

/**
 * Non-image attachment: type icon + name + size, preview (text) or an explicit "download to view" hint.
 * #87: the name owns the whole first row next to the icon; the icon-only actions share the second row with the
 * meta, and the no-preview hint gets its own row, so buttons never take width from the name.
 */
function AttachmentDocCard({ att, onPreview }) {
  const href = attachmentHref(att)
  const info = attachmentTypeInfo(att)
  const name = att.originalName || att.id
  const previewable = info.kind === 'text'
  return (
    <div className="ic-att-doc" data-testid="attachment-doc" data-kind={info.kind}>
      <span className="ic-att-doc-icon" aria-hidden="true"><AttachmentTypeIcon icon={info.icon} /></span>
      <div className="ic-att-doc-body">
        <span className="ic-att-doc-name" title={name}>{name}</span>
        <div className="ic-att-doc-sub">
          <span className="ic-att-doc-meta">
            {[kernelText(info.label), att.size ? formatFileSize(att.size) : ''].filter(Boolean).join(' · ')}
          </span>
          <div className="ic-att-doc-actions">
            {previewable && (
              <button
                type="button"
                className="ic-btn icon sm"
                onClick={() => onPreview(att)}
                aria-label={translate('messageAttachments.preview2', { name })}
                title={translate('preview.preview')}
                data-testid="attachment-doc-preview"
              >
                <Eye size={14} />
              </button>
            )}
            <a
              className="ic-btn icon sm"
              href={href}
              download={name}
              aria-label={translate('messageAttachments.download', { name })}
              title={translate('preview.download')}
              data-testid="attachment-doc-download"
            >
              <Download size={14} />
            </a>
          </div>
        </div>
        {!previewable && <span className="ic-att-doc-note" data-testid="attachment-doc-nopreview">{translate('messageAttachments.previewUnavailableClickToDownload')}</span>}
      </div>
    </div>
  )
}

/**
 * #71: the one renderer for a message's attachments. Used for both the just-sent echo and history loaded from
 * `get-state` / `list-topic-messages` (both read `msg.meta.attachments`), so the two can never diverge.
 */
export default function MessageAttachments({ attachments, notify }) {
  const { images, documents } = useMemo(() => splitAttachments(attachments), [attachments])
  const [lightboxIndex, setLightboxIndex] = useState(-1)
  const [previewing, setPreviewing] = useState(null)

  const closeLightbox = useCallback(() => setLightboxIndex(-1), [])
  const gallery = useMemo(() => (lightboxIndex >= 0 ? {
    index: lightboxIndex,
    count: images.length,
    onPrev: () => setLightboxIndex(i => stepGalleryIndex(i, -1, images.length)),
    onNext: () => setLightboxIndex(i => stepGalleryIndex(i, 1, images.length)),
  } : null), [lightboxIndex, images.length])

  if (!images.length && !documents.length) return null
  const current = lightboxIndex >= 0 ? images[lightboxIndex] : null

  return (
    <div className="ic-msg-attachments" data-testid="message-attachments">
      {images.length > 0 && (
        <div className="ic-att-grid" data-count={images.length}>
          {images.map((att, i) => (
            <AttachmentThumb key={att.id} att={att} onOpen={() => setLightboxIndex(i)} />
          ))}
        </div>
      )}
      {documents.length > 0 && (
        <div className="ic-att-docs">
          {documents.map(att => <AttachmentDocCard key={att.id} att={att} onPreview={setPreviewing} />)}
        </div>
      )}
      {/* Portaled to <body> inside ImageLightbox / AttachmentPreviewDrawer: overlays never inherit
          user-bubble colors and stay mounted through their smooth exit transition. */}
      <ImageLightbox
        open={Boolean(current)}
        src={current ? attachmentHref(current) : ''}
        alt={current ? (current.originalName || current.id) : ''}
        metaText={current ? imageMeta(current) : ''}
        mime={current?.mime || ''}
        onClose={closeLightbox}
        notify={notify}
        gallery={gallery}
      />
      <AttachmentPreviewDrawer
        open={Boolean(previewing)}
        att={previewing}
        onClose={() => setPreviewing(null)}
        notify={notify}
      />
    </div>
  )
}
