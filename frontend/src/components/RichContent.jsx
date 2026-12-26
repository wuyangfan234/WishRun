import { kernelText } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileDown,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Link2,
  Music,
  RefreshCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { copyImage, copyImageLink, copyText } from '../lib/api.js'
import { isShortInlineCode, parseBlocks, parseInlineTokens, resolveImageSrc, resolveLinkTarget } from '../lib/markdown.js'
import { parseDocumentHref } from '../lib/doc-ref.js'
import { fileBasename, normalizeKernelApiUrl } from '../../../src/shared/local-file-kinds.mjs'
import DocRefCard from './DocRefCard.jsx'
import FilePreviewDrawer from './FilePreviewDrawer.jsx'
import VisualBlock from './VisualBlock.jsx'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'

function compactDisplayUrl(url, maxLen = 110) {
  const s = String(url || '')
  if (s.length <= maxLen) return s
  return `${s.slice(0, Math.floor(maxLen * 0.65))}…${s.slice(-Math.floor(maxLen * 0.25))}`
}

function deriveDownloadUrl(src, explicit = '', external = false) {
  if (explicit) return explicit
  if (external) return ''
  const s = String(src || '')
  if (!s.startsWith('/api/')) return ''
  if (s.includes('download=1')) return s
  return `${s}${s.includes('?') ? '&' : '?'}download=1`
}

function FileLinkIcon({ kind }) {
  if (kind === 'image') return <ImageIcon size={12} aria-hidden="true" />
  if (kind === 'markdown' || kind === 'pdf' || kind === 'csv') return <FileText size={12} aria-hidden="true" />
  if (kind === 'html') return <Globe size={12} aria-hidden="true" />
  if (kind === 'video') return <Film size={12} aria-hidden="true" />
  if (kind === 'audio') return <Music size={12} aria-hidden="true" />
  if (kind === 'text') return <FileCode2 size={12} aria-hidden="true" />
  return <FileDown size={12} aria-hidden="true" />
}

/**
 * Image lightbox rendered via Portal so enclosing drawers never trap it. #71: optional `gallery`
 * ({ index, count, onPrev, onNext }) pages through the other images of the same message with ←/→.
 */
export function ImageLightbox({ open, src = '', alt = '', metaText = '', downloadUrl = '', external = false, onClose, notify, gallery = null }) {
  const isOpen = open !== undefined ? Boolean(open && src) : Boolean(src)
  const { mounted, closing, onAnimationEnd } = usePresence(isOpen, 150, 'ic-modal-exit')
  const shown = useRetainedValue({ src, alt, metaText, downloadUrl, external, gallery }, isOpen)
  useBackLayer(isOpen, LAYER.dialog, () => onClose?.())
  const [zoom, setZoom] = useState(1)
  const [copyState, setCopyState] = useState('')
  const [linkCopied, setLinkCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const [retryKey, setRetryKey] = useState(0)

  const activeSrc = shown?.src || ''
  const activeAlt = shown?.alt || ''
  const activeMeta = shown?.metaText || ''
  const activeDownload = shown?.downloadUrl || ''
  const activeExternal = Boolean(shown?.external)
  const activeGallery = shown?.gallery || null
  const canPage = Boolean(activeGallery && activeGallery.count > 1)
  const dlUrl = deriveDownloadUrl(activeSrc, activeDownload, activeExternal)

  useEffect(() => {
    if (!isOpen) return
    setFailed(false)
    setZoom(1)
    setRetryKey(0)
  }, [isOpen, src])

  useEffect(() => {
    if (!isOpen) return undefined
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        onClose?.()
      } else if (e.key === 'ArrowLeft' && canPage) { e.preventDefault(); activeGallery.onPrev?.() }
      else if (e.key === 'ArrowRight' && canPage) { e.preventDefault(); activeGallery.onNext?.() }
      else if (e.key === '+' || e.key === '=') setZoom(z => Math.min(3, +(z + 0.25).toFixed(2)))
      else if (e.key === '-') setZoom(z => Math.max(0.5, +(z - 0.25).toFixed(2)))
      else if (e.key === '0') setZoom(1)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [isOpen, onClose, canPage, activeGallery])

  if (!mounted || !activeSrc) return null

  const shownSrc = retryKey > 0 && !String(activeSrc).startsWith('data:') && !String(activeSrc).startsWith('blob:')
    ? `${activeSrc}${String(activeSrc).includes('?') ? '&' : '?'}retry=${retryKey}`
    : activeSrc

  const handleCopyImg = async () => {
    const res = await copyImage(activeSrc)
    if (res.ok) {
      setCopyState(res.mode === 'image' ? translate('content.imageCopied') : translate('content.linkCopied'))
      notify?.(res.message, 'success')
      setTimeout(() => setCopyState(''), 2200)
    } else {
      notify?.(res.message || translate('content.cannotCopyImage'), 'error')
    }
  }

  const handleCopyLink = async () => {
    const res = await copyImageLink(activeSrc)
    if (res.ok) {
      setLinkCopied(true)
      notify?.(res.message, 'success')
      setTimeout(() => setLinkCopied(false), 1800)
    } else {
      notify?.(res.message || translate('content.cannotCopyLink'), 'error')
    }
  }

  const node = (
    <div
      className={`ic-lightbox-backdrop${closing ? ' is-closing' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={activeAlt || translate('content.imagePreview')}
      data-testid="image-lightbox"
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={onClose}
    >
      <div
        className={`ic-lightbox-frame${closing ? ' is-closing' : ''}`}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        <div className="ic-lightbox-bar">
          <div style={{ minWidth: 0, flex: 1 }}>
            <span className="ic-lightbox-caption" title={activeAlt || activeSrc}>{activeAlt || translate('content.imagePreview')}</span>
            {(activeMeta || canPage) && (
              <div className="ic-hint ic-mono">
                {canPage && <span data-testid="lightbox-counter">{activeGallery.index + 1} / {activeGallery.count}</span>}
                {canPage && activeMeta ? ' · ' : ''}
                {activeMeta}
              </div>
            )}
          </div>
          <div className="ic-row" style={{ flexWrap: 'wrap' }}>
            <button
              type="button"
              className="ic-btn sm"
              onClick={() => setZoom(z => Math.max(0.5, +(z - 0.25).toFixed(2)))}
              aria-label={translate('content.zoomOut')}
              title={translate('content.zoomOut2')}
            >
              <ZoomOut size={14} />
            </button>
            <button
              type="button"
              className="ic-lightbox-zoom"
              onClick={() => setZoom(1)}
              title={translate('content.resetTo1000')}
              aria-label={translate('content.resetZoom')}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              className="ic-btn sm"
              onClick={() => setZoom(z => Math.min(3, +(z + 0.25).toFixed(2)))}
              aria-label={translate('content.zoomIn')}
              title={translate('content.zoomIn2')}
            >
              <ZoomIn size={14} />
            </button>
            <button type="button" className="ic-btn sm" onClick={handleCopyLink} title={translate('content.copyImageLink')}>
              {linkCopied ? <Check size={14} /> : <Link2 size={14} />}
              {linkCopied ? translate('content.linkCopied') : translate('content.copyLink')}
            </button>
            {dlUrl && (
              <a className="ic-btn sm" href={dlUrl} download={activeAlt || fileBasename(activeMeta || activeSrc)} title={translate('content.downloadOriginal')}>
                <Download size={14} />
                {translate('preview.download')}
              </a>
            )}
            <button type="button" className="ic-btn sm primary" onClick={handleCopyImg}>
              {copyState ? <Check size={14} /> : <Copy size={14} />}
              {copyState || translate('content.copyImage')}
            </button>
            {activeExternal && (
              <a
                href={activeSrc}
                target="_blank"
                rel="noopener noreferrer"
                className="ic-btn sm"
                title={translate('content.openOriginalInNewWindow')}
              >
                <ExternalLink size={14} />
              </a>
            )}
            <span className="ic-lightbox-divider" aria-hidden="true" />
            <button type="button" className="ic-btn icon sm" onClick={onClose} aria-label={translate('content.closeViewer')}>
              <X size={15} />
            </button>
          </div>
        </div>
        <div className="ic-lightbox-stage">
          {canPage && (
            <button
              type="button"
              className="ic-lightbox-nav is-prev"
              onClick={() => activeGallery.onPrev?.()}
              aria-label={translate('content.previousImage')}
              title={translate('content.previousImage2')}
              data-testid="lightbox-prev"
            >
              <ChevronLeft size={20} />
            </button>
          )}
          {canPage && (
            <button
              type="button"
              className="ic-lightbox-nav is-next"
              onClick={() => activeGallery.onNext?.()}
              aria-label={translate('content.nextImage')}
              title={translate('content.nextImage2')}
              data-testid="lightbox-next"
            >
              <ChevronRight size={20} />
            </button>
          )}
          {failed ? (
            <div className="ic-media-broken">
              <ImageIcon size={22} />
              <div className="ic-media-broken-text">
                <strong>{translate('content.fullImageFailedToLoad')}</strong>
                <span className="ic-hint ic-mono ic-break-url" title={activeMeta || activeSrc}>{compactDisplayUrl(activeMeta || activeSrc)}</span>
              </div>
              <button
                type="button"
                className="ic-btn sm"
                onClick={() => {
                  setFailed(false)
                  setRetryKey(k => k + 1)
                }}
              >
                <RefreshCw size={13} />
                {translate('preview.retry')}
              </button>
            </div>
          ) : (
            <img
              key={`${activeSrc}#${retryKey}`}
              src={shownSrc}
              alt={activeAlt || translate('content.previewImage')}
              referrerPolicy={activeExternal ? 'no-referrer' : undefined}
              className={`ic-lightbox-img ${/\.svg(?:[?#]|$)/i.test(activeSrc) || /\.svg(?:[?#]|$)/i.test(activeMeta) || activeSrc.includes('image/svg') ? 'is-svg' : ''}`}
              style={{ transform: `scale(${zoom})` }}
              onError={() => setFailed(true)}
            />
          )}
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node
}

export function MediaImage({ src, alt = '', projectId = '', baseDir = '', repoBaseDir = '', metaText = '', notify }) {
  const [failed, setFailed] = useState(false)
  const [failDetail, setFailDetail] = useState({ message: '', reason: '' })
  const [retryKey, setRetryKey] = useState(0)
  const [lightbox, setLightbox] = useState(false)
  const [copied, setCopied] = useState(false)
  const [linkCopied, setLinkCopied] = useState(false)
  const diagCtrlRef = useRef(null)

  const resolved = useMemo(
    () => resolveImageSrc(src, { projectId, baseDir, repoBaseDir }),
    [src, projectId, baseDir, repoBaseDir],
  )

  useEffect(() => {
    setFailed(false)
    setFailDetail({ message: '', reason: '' })
    return () => { diagCtrlRef.current?.abort?.() }
  }, [resolved.src])

  const handleImgError = useCallback(() => {
    setFailed(true)
    if (!resolved.metaUrl || typeof fetch !== 'function') return
    diagCtrlRef.current?.abort?.()
    const ctrl = new AbortController()
    diagCtrlRef.current = ctrl
    fetch(resolved.metaUrl, { credentials: 'same-origin', signal: ctrl.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (ctrl.signal.aborted) return
        if (res.status === 401) setFailDetail({ message: translate('preview.sessionExpiredReloadToSignIn'), reason: 'auth' })
        else if (body?.error) setFailDetail({ message: String(body.error), reason: String(body.reason || '') })
        else if (res.status === 404) setFailDetail({ message: translate('content.imageMissingItsTemporaryFolderOr'), reason: 'not_found' })
        else if (res.status === 403) setFailDetail({ message: translate('content.webAccessDeniedForThisPath'), reason: 'sensitive' })
      })
      .catch(() => {})
  }, [resolved.metaUrl])

  if (!resolved.ok) {
    if (resolved.reason === 'missing_project') {
      return (
        <span className="ic-media-broken" role="group" aria-label={alt || translate('content.repositoryImage')}>
          <ImageIcon size={18} />
          <span className="ic-media-broken-text">
            <strong>{translate('content.linkAProjectToViewRelative')}</strong>
            <span className="ic-hint ic-mono ic-break-url" title={resolved.originalUrl}>
              {compactDisplayUrl(resolved.originalUrl)}
            </span>
          </span>
        </span>
      )
    }
    return (
      <span className="ic-badge warn" title={translate('content.unsafeImageUrlBlocked')}>
        {translate('content.imageLinkBlocked')}
      </span>
    )
  }

  const effectiveSrc = retryKey > 0 && !resolved.src.startsWith('data:')
    ? `${resolved.src}${resolved.src.includes('?') ? '&' : '?'}retry=${retryKey}`
    : resolved.src
  const dlUrl = deriveDownloadUrl(resolved.src, resolved.downloadUrl, resolved.external)
  const canRetry = failDetail.reason !== 'sensitive' && failDetail.reason !== 'outside_root'

  const handleCopy = async e => {
    e.stopPropagation()
    const res = await copyImage(resolved.src)
    if (res.ok) {
      setCopied(true)
      notify?.(res.message, 'success')
      setTimeout(() => setCopied(false), 1800)
    } else {
      notify?.(res.message || translate('content.copyFailed'), 'error')
    }
  }

  const handleCopyLink = async e => {
    e.stopPropagation()
    const res = failed && resolved.localPath
      ? { ok: await copyText(resolved.localPath), message: translate('preview.pathCopied') }
      : await copyImageLink(resolved.src)
    if (res.ok) {
      setLinkCopied(true)
      notify?.(res.message, 'success')
      setTimeout(() => setLinkCopied(false), 1800)
    } else {
      notify?.(res.message || translate('content.copyFailed'), 'error')
    }
  }

  return (
    <>
      <span className="ic-media-figure" role="group" aria-label={alt || translate('content.attachedImage')}>
        {failed ? (
          <span className="ic-media-broken" data-testid="media-image-broken" data-reason={failDetail.reason || 'error'}>
            <ImageIcon size={20} />
            <span className="ic-media-broken-text">
              <strong>
                {failDetail.reason === 'not_found'
                  ? translate('content.imageNoLongerExists')
                  : failDetail.reason === 'sensitive' || failDetail.reason === 'outside_root'
                    ? translate('content.imageAccessBlocked')
                    : translate('messageAttachments.cannotLoadImage')}
              </strong>
              {failDetail.message && <span className="ic-hint">{kernelText(failDetail.message)}</span>}
              <span className="ic-hint ic-mono ic-break-url" title={resolved.localPath || resolved.originalUrl}>
                {compactDisplayUrl(alt ? `${alt} · ${resolved.localPath || resolved.originalUrl}` : (resolved.localPath || resolved.originalUrl))}
              </span>
            </span>
            <span className="ic-row" style={{ gap: '6px' }}>
              <button type="button" className="ic-btn sm" onClick={handleCopyLink} title={resolved.localPath ? translate('content.copyFilePath') : translate('content.copyImageLink')}>
                {linkCopied ? <Check size={13} /> : <Link2 size={13} />}
                {linkCopied ? translate('common.copied') : (resolved.localPath ? translate('preview.copyPath2') : translate('content.copyLink'))}
              </button>
              {canRetry && (
                <button
                  type="button"
                  className="ic-btn sm"
                  onClick={() => {
                    setFailed(false)
                    setFailDetail({ message: '', reason: '' })
                    setRetryKey(k => k + 1)
                  }}
                >
                  <RefreshCw size={13} />
                  {translate('preview.retry')}
                </button>
              )}
            </span>
          </span>
        ) : (
          <span className="ic-media-wrap">
            <img
              key={retryKey}
              src={effectiveSrc}
              alt={alt || translate('content.imagePreview')}
              loading="lazy"
              referrerPolicy={resolved.external ? 'no-referrer' : undefined}
              className="ic-media-img"
              onClick={() => setLightbox(true)}
              onError={handleImgError}
            />
            <span className="ic-media-actions">
              <button type="button" className="ic-btn sm" onClick={() => setLightbox(true)} title={translate('content.viewFullSize')}>
                <ZoomIn size={13} />
                {translate('content.fullSize')}
              </button>
              <button type="button" className="ic-btn sm" onClick={handleCopy} title={translate('content.copyImageToClipboard')}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
                {copied ? translate('common.copied') : translate('content.copyImage')}
              </button>
              <button type="button" className="ic-btn sm" onClick={handleCopyLink} title={translate('content.copyImageLink')}>
                {linkCopied ? <Check size={13} /> : <Link2 size={13} />}
                {linkCopied ? translate('common.copied') : translate('content.copyLink')}
              </button>
              {dlUrl && (
                <a
                  href={dlUrl}
                  download={alt || fileBasename(resolved.localPath || resolved.src)}
                  className="ic-btn sm ghost"
                  title={translate('content.downloadOriginal')}
                  onClick={e => e.stopPropagation()}
                >
                  <Download size={12} />
                </a>
              )}
              {resolved.external && (
                <a
                  href={resolved.src}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ic-btn sm ghost"
                  title={translate('content.openExternalImageInNewWindow')}
                  onClick={e => e.stopPropagation()}
                >
                  <ExternalLink size={12} />
                </a>
              )}
            </span>
          </span>
        )}
        {(alt || metaText) && (
          <span className="ic-media-caption">
            {alt}
            {alt && metaText ? ' · ' : ''}
            {metaText && <span className="ic-mono">{metaText}</span>}
          </span>
        )}
      </span>
      <ImageLightbox
        open={lightbox}
        src={resolved.src}
        alt={alt}
        metaText={metaText || resolved.localPath || ''}
        downloadUrl={dlUrl}
        external={resolved.external}
        onClose={() => setLightbox(false)}
        notify={notify}
      />
    </>
  )
}

function CodeBlock({ lang, code, notify }) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    const ok = await copyText(code)
    if (ok) {
      setCopied(true)
      notify?.(translate('content.codeBlockCopied'), 'success')
      setTimeout(() => setCopied(false), 1800)
    } else {
      notify?.(translate('docRefCard.copyFailedSelectTheTextAnd'), 'error')
    }
  }

  return (
    <div className="ic-md-codeblock">
      <div className="ic-md-codeblock-head">
        <span className="ic-mono">{lang || 'code'}</span>
        <button type="button" className="ic-btn sm ghost" onClick={handleCopy}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? translate('common.copied') : translate('common.copy')}
        </button>
      </div>
      <pre className="ic-code-pre ic-md-codeblock-pre">
        <code>{code}</code>
      </pre>
    </div>
  )
}

function renderInline(text, keyPrefix, ctx) {
  return renderInlineTokens(parseInlineTokens(text), keyPrefix, ctx)
}

// Bold / italic / strike / mark render their parsed children (inline code, links, nested emphasis); parseInlineTokens caps
// the nesting depth, so this recursion is bounded too.
function renderInlineTokens(tokens, keyPrefix, ctx) {
  const { notify, projectId, baseDir, repoBaseDir, onOpenFile, onOpenImage } = ctx
  if (!tokens.length) return null
  const inner = (tok, key) => (Array.isArray(tok.children) ? renderInlineTokens(tok.children, key, ctx) : tok.value)
  return tokens.map((tok, idx) => {
    const key = `${keyPrefix}-${idx}`
    if (tok.type === 'text') return <React.Fragment key={key}>{tok.value}</React.Fragment>
    if (tok.type === 'code') return <code key={key} className={`ic-md-inline-code${isShortInlineCode(tok.value) ? ' is-short' : ''}`}>{tok.value}</code>
    if (tok.type === 'bold') return <strong key={key}>{inner(tok, key)}</strong>
    if (tok.type === 'italic') return <em key={key}>{inner(tok, key)}</em>
    if (tok.type === 'strike') return <del key={key}>{inner(tok, key)}</del>
    if (tok.type === 'mark') return <mark key={key} className="ic-md-mark">{inner(tok, key)}</mark>
    if (tok.type === 'link') {
      const normalizedHref = normalizeKernelApiUrl(tok.href)
      const docId = parseDocumentHref(normalizedHref)
      if (docId) {
        return <DocRefCard key={key} docId={docId} label={tok.label} linkTitle={tok.title} notify={notify} projectId={projectId} />
      }
      const target = resolveLinkTarget(tok.href, { projectId, baseDir, repoBaseDir })
      if (target.kind === 'local-file' || target.kind === 'attachment') {
        const displayKind = target.kind === 'local-file' ? target.fileKind : 'text'
        const lineTag = target.lineStart > 0 && !String(tok.label || '').includes(`:${target.lineStart}`) && !String(tok.label || '').includes(`#L${target.lineStart}`)
          ? `:${target.lineStart}${target.lineEnd > target.lineStart ? `-${target.lineEnd}` : ''}`
          : ''
        return (
          <button
            key={key}
            type="button"
            className={`ic-md-file-link is-${displayKind}`}
            title={tok.title || target.localPath || target.url}
            data-testid="md-file-link"
            data-file-kind={displayKind}
            onClick={() => {
              if (target.kind === 'local-file' && target.fileKind === 'image' && onOpenImage) {
                onOpenImage({ src: target.url, alt: tok.label || target.name, metaText: target.localPath, downloadUrl: target.downloadUrl })
              } else {
                onOpenFile?.(target)
              }
            }}
          >
            <FileLinkIcon kind={displayKind} />
            <span>{tok.label}{lineTag}</span>
          </button>
        )
      }
      if (target.kind === 'hash') {
        return (
          <a key={key} href={target.href} title={tok.title || undefined} className="ic-md-link">
            <span>{tok.label}</span>
          </a>
        )
      }
      if (target.kind === 'external') {
        return (
          <a
            key={key}
            href={target.href}
            title={tok.title || undefined}
            target="_blank"
            rel="noopener noreferrer"
            className="ic-md-link"
          >
            <span>{tok.label}</span>
            <ExternalLink size={11} />
          </a>
        )
      }
      return <span key={key}>{tok.label}</span>
    }
    if (tok.type === 'image') {
      return <MediaImage key={key} src={tok.src} alt={tok.alt} projectId={projectId} baseDir={baseDir} repoBaseDir={repoBaseDir} notify={notify} />
    }
    return null
  })
}

/**
 * XSS-safe, zero-dependency Markdown + Image + CodeBlock + cross-network FilePreviewDrawer renderer.
 * Never uses dangerouslySetInnerHTML; renders pure React elements.
 */
export default function RichContent({ content, projectId = '', baseDir = '', repoBaseDir = '', onOpenFile = null, notify, className = '' }) {
  const blocks = useMemo(() => parseBlocks(content), [content])
  const [previewFile, setPreviewFile] = useState(null)
  const [previewImage, setPreviewImage] = useState(null)

  const handleOpenFile = useCallback(target => {
    if (onOpenFile) onOpenFile(target)
    else setPreviewFile(target)
  }, [onOpenFile])

  if (!content || !String(content).trim()) {
    return null
  }

  const inlineCtx = {
    notify,
    projectId,
    baseDir,
    repoBaseDir,
    onOpenFile: handleOpenFile,
    onOpenImage: onOpenFile ? null : setPreviewImage,
  }

  return (
    <>
      <div className={`ic-md ${className}`.trim()}>
        {blocks.map((block, idx) => {
          if (block.type === 'code') {
            const source = <CodeBlock key={idx} lang={block.lang} code={block.code} notify={notify} />
            return block.visual ? <VisualBlock key={idx} code={block.code}>{source}</VisualBlock> : source
          }
          if (block.type === 'image') {
            return <MediaImage key={idx} src={block.src} alt={block.alt} projectId={projectId} baseDir={baseDir} repoBaseDir={repoBaseDir} notify={notify} />
          }
          if (block.type === 'hr') {
            return <hr key={idx} className="ic-md-hr" />
          }
          if (block.type === 'heading') {
            const lv = Math.min(6, Math.max(1, block.level))
            const Tag = `h${lv}`
            return (
              <Tag key={idx} className={`ic-md-h ic-md-h${Math.min(4, lv)}`}>
                {renderInline(block.text, `h-${idx}`, inlineCtx)}
              </Tag>
            )
          }
          if (block.type === 'quote') {
            return (
              <blockquote key={idx} className="ic-md-quote">
                {renderInline(block.text, `q-${idx}`, inlineCtx)}
              </blockquote>
            )
          }
          if (block.type === 'table') {
            return (
              <div key={idx} className="ic-md-table-wrap">
                <table className="ic-table">
                  <thead>
                    <tr>
                      {block.headers.map((h, hi) => <th key={hi}>{renderInline(h, `th-${idx}-${hi}`, inlineCtx)}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, ri) => (
                      <tr key={ri}>
                        {row.map((cell, ci) => <td key={ci}>{renderInline(cell, `td-${idx}-${ri}-${ci}`, inlineCtx)}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
          if (block.type === 'ul') {
            return (
              <ul key={idx} className="ic-md-list">
                {block.items.map((item, ii) => (
                  <li key={ii} className={item.task ? 'ic-md-task' : ''}>
                    {item.task && <input type="checkbox" readOnly checked={item.checked} aria-label={translate('content.taskStatus')} />}
                    <span>{renderInline(item.text, `ul-${idx}-${ii}`, inlineCtx)}</span>
                  </li>
                ))}
              </ul>
            )
          }
          if (block.type === 'ol') {
            return (
              <ol key={idx} className="ic-md-list" start={block.start > 1 ? block.start : undefined}>
                {block.items.map((item, ii) => (
                  <li key={ii}>{renderInline(item, `ol-${idx}-${ii}`, inlineCtx)}</li>
                ))}
              </ol>
            )
          }
          return (
            <p key={idx} className="ic-md-p">
              {renderInline(block.text, `p-${idx}`, inlineCtx)}
            </p>
          )
        })}
      </div>
      <FilePreviewDrawer
        target={previewFile}
        onClose={() => setPreviewFile(null)}
        notify={notify}
        renderMarkdown={props => <RichContent {...props} notify={notify} />}
      />
      <ImageLightbox
        open={Boolean(previewImage)}
        src={previewImage?.src || ''}
        alt={previewImage?.alt || ''}
        metaText={previewImage?.metaText || ''}
        downloadUrl={previewImage?.downloadUrl || ''}
        onClose={() => setPreviewImage(null)}
        notify={notify}
      />
    </>
  )
}
