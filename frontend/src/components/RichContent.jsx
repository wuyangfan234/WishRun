import { kernelText } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileCode2,
  FileDown,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Link2,
  Minimize2,
  Music,
  RefreshCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { copyImage, copyImageLink, copyText } from '../lib/api.js'
import { isShortInlineCode, parseBlocks, parseInlineTokens, resolveImageSrc, resolveLinkTarget } from '../lib/markdown.js'
import { parseDocumentHref } from '../lib/doc-ref.js'
import { ACTUAL, SVG_MIN_HEIGHT, fitScale, imageSize, isSvgSource, lightboxMetaLine, stepZoom, wheelZoom, zoomFactor } from '../lib/lightbox-zoom.js'
import { fileBasename, normalizeKernelApiUrl } from '../../../src/shared/local-file-kinds.mjs'
import CopyMark, { useCopied } from './CopyMark.jsx'
import { CodeBlock as AffectCodeBlock } from './affectui/code-block-clean.tsx'
import DocRefCard from './DocRefCard.jsx'
import FilePreviewDrawer from './FilePreviewDrawer.jsx'
import VisualBlock from './VisualBlock.jsx'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'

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

const shareOf = (at, start, length) => (length > 0 ? Math.min(1, Math.max(0, (at - start) / length)) : 0)

/**
 * Image lightbox rendered via Portal so enclosing drawers never trap it. #71: optional `gallery`
 * ({ index, count, onPrev, onNext }) pages through the other images of the same message with ←/→.
 * Zooming changes the layout size of the picture (lib/lightbox-zoom.js); `.ic-lightbox-scroll` scrolls it.
 */
export function ImageLightbox({ open, src = '', alt = '', metaText = '', mime = '', downloadUrl = '', external = false, onClose, notify, gallery = null }) {
  const isOpen = open !== undefined ? Boolean(open && src) : Boolean(src)
  const { mounted, closing, onAnimationEnd } = usePresence(isOpen, 150, 'ic-modal-exit')
  const shown = useRetainedValue({ src, alt, metaText, mime, downloadUrl, external, gallery }, isOpen)
  useBackLayer(isOpen, LAYER.dialog, () => onClose?.())
  const dialogRef = useRef(null)
  useDialogFocus(dialogRef, { open: isOpen, bodySelector: '' })
  const [zoom, setZoom] = useState(1)
  const [imgCopied, markImgCopied] = useCopied()
  const [linkCopied, markLinkCopied] = useCopied()
  const [failed, setFailed] = useState(false)
  const [retryKey, setRetryKey] = useState(0)
  const [loaded, setLoaded] = useState(null)
  const [room, setRoom] = useState(null)
  const frameRef = useRef(null)
  const barRef = useRef(null)
  const stageRef = useRef(null)
  const viewRef = useRef(null)
  const imgRef = useRef(null)
  const holdRef = useRef(null)
  const panRef = useRef(null)
  const pannedRef = useRef(false)
  const controlRef = useRef(null)

  const activeSrc = shown?.src || ''
  const activeAlt = shown?.alt || ''
  const activeMeta = shown?.metaText || ''
  const activeMime = shown?.mime || ''
  const activeDownload = shown?.downloadUrl || ''
  const activeExternal = Boolean(shown?.external)
  const activeGallery = shown?.gallery || null
  const canPage = Boolean(activeGallery && activeGallery.count > 1)
  const dlUrl = deriveDownloadUrl(activeSrc, activeDownload, activeExternal)

  const isSvg = isSvgSource(activeSrc, activeMeta, activeMime)
  // Keyed by source: while the next picture of a gallery loads, it must not take the size of the last one.
  const natural = !failed && loaded?.src === activeSrc ? loaded : null
  const fit = natural && room ? fitScale(natural, room, isSvg ? SVG_MIN_HEIGHT : 0) : 1
  const size = natural && room ? imageSize(natural, fit, zoom) : null
  const actual = Boolean(size) && zoom === ACTUAL
  const pannable = Boolean(size) && (size.width > room.width || size.height > room.height)
  const metaLine = lightboxMetaLine({ natural, isSvg, metaText: activeMeta })

  // Room for the picture. The height comes from the limit of the frame, not from the stage: on phones the stage is only
  // as tall as the picture, and measuring it would feed the result back into itself.
  const measure = useCallback(() => {
    const frame = frameRef.current, stage = stageRef.current, view = viewRef.current
    if (!frame || !stage || !view) return
    const pad = getComputedStyle(view)
    const sides = stage.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight)
    const chrome = frame.offsetHeight - stage.offsetHeight + parseFloat(pad.paddingTop) + parseFloat(pad.paddingBottom)
    const width = Math.max(1, Math.floor(sides))
    const height = Math.max(1, Math.floor(parseFloat(getComputedStyle(frame).maxHeight) - chrome))
    setRoom(prev => (prev?.width === width && prev?.height === height ? prev : { width, height }))
  }, [])

  // The toolbar can gain a line when the picture has loaded, so measure again before that frame is painted.
  useLayoutEffect(measure, [measure, mounted, natural])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!mounted || !dialog) return undefined
    const sizes = new ResizeObserver(measure)
    sizes.observe(dialog)
    if (barRef.current) sizes.observe(barRef.current)
    // React listens for wheel passively. Ctrl/Cmd + wheel, which is also what a trackpad pinch sends, must not zoom the page.
    const onWheel = e => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      controlRef.current.wheel(e)
    }
    dialog.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      sizes.disconnect()
      dialog.removeEventListener('wheel', onWheel)
    }
  }, [mounted, measure])

  // Zooming keeps one point of the picture where it is: the one under the pointer, or the middle of the view.
  const zoomTo = (next, point) => {
    const view = viewRef.current?.getBoundingClientRect()
    const img = imgRef.current?.getBoundingClientRect()
    if (view && img) {
      const x = point?.x ?? view.x + view.width / 2
      const y = point?.y ?? view.y + view.height / 2
      holdRef.current = { x, y, fit, across: shareOf(x, img.x, img.width), down: shareOf(y, img.y, img.height) }
    }
    setZoom(next)
  }
  const step = direction => zoomTo(z => stepZoom(z, fit, direction))
  controlRef.current = {
    step,
    actual: () => { if (!failed) zoomTo(ACTUAL) },
    fit: () => zoomTo(1),
    wheel: e => zoomTo(z => wheelZoom(z, fit, e), { x: e.clientX, y: e.clientY }),
  }

  useLayoutEffect(() => {
    const hold = holdRef.current, view = viewRef.current, img = imgRef.current?.getBoundingClientRect()
    holdRef.current = null
    // A zoom that is at its limit changes nothing and leaves its point behind. The next change of size is then one of the window.
    if (!hold || hold.fit !== fit || !view || !img) return
    view.scrollLeft += img.x + hold.across * img.width - hold.x
    view.scrollTop += img.y + hold.down * img.height - hold.y
  }, [size?.width, size?.height])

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
      else if (e.key === '+' || e.key === '=') controlRef.current.step(1)
      else if (e.key === '-') controlRef.current.step(-1)
      else if (e.key === '0') controlRef.current.fit()
      else if (e.key === '1' && !e.ctrlKey && !e.metaKey && !e.altKey) controlRef.current.actual()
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
      markImgCopied()
      notify?.(res.message, 'success')
    } else {
      notify?.(res.message || translate('content.cannotCopyImage'), 'error')
    }
  }

  const handleCopyLink = async () => {
    const res = await copyImageLink(activeSrc)
    if (res.ok) {
      markLinkCopied()
      notify?.(res.message, 'success')
    } else {
      notify?.(res.message || translate('content.cannotCopyLink'), 'error')
    }
  }

  // Mouse only: touch already scrolls the view natively. The capture keeps a drag that leaves the frame on the picture.
  const startPan = e => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || !pannable) return
    const { scrollLeft, scrollTop } = viewRef.current
    panRef.current = { x: e.clientX, y: e.clientY, scrollLeft, scrollTop }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const movePan = e => {
    const from = panRef.current
    if (!from || !(e.buttons & 1)) return
    const dx = e.clientX - from.x, dy = e.clientY - from.y
    if (Math.abs(dx) + Math.abs(dy) > 3) pannedRef.current = true
    viewRef.current.scrollLeft = from.scrollLeft - dx
    viewRef.current.scrollTop = from.scrollTop - dy
  }
  // The end of a drag is not a click on what lies under the pointer.
  const closeUnlessPanned = () => { if (!pannedRef.current) onClose?.() }

  const node = (
    <div
      ref={dialogRef}
      className={`ic-lightbox-backdrop${closing ? ' is-closing' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={activeAlt || translate('content.imagePreview')}
      data-testid="image-lightbox"
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onPointerDownCapture={() => { pannedRef.current = false }}
      onClick={closeUnlessPanned}
    >
      <div
        ref={frameRef}
        className={`ic-lightbox-frame${closing ? ' is-closing' : ''}`}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        <div ref={barRef} className="ic-lightbox-bar">
          <div style={{ minWidth: 0, flex: 1 }}>
            <span className="ic-lightbox-caption" title={activeAlt || activeSrc}>{activeAlt || translate('content.imagePreview')}</span>
            {(metaLine || canPage) && (
              <div className="ic-hint ic-mono">
                {canPage && <span data-testid="lightbox-counter">{activeGallery.index + 1} / {activeGallery.count}</span>}
                {canPage && metaLine ? ' · ' : ''}
                {metaLine}
              </div>
            )}
          </div>
          <div className="ic-row" style={{ flexWrap: 'wrap' }}>
            <button
              type="button"
              className="ic-btn sm"
              onClick={() => step(-1)}
              aria-label={translate('content.zoomOut')}
              title={translate('content.zoomOut2')}
            >
              <ZoomOut size={14} />
            </button>
            <button
              type="button"
              className="ic-lightbox-zoom"
              onClick={() => zoomTo(1)}
              title={translate('content.resetTo1000')}
              aria-label={translate('content.resetZoom')}
            >
              {Math.round(zoomFactor(zoom, fit) * 100)}%
            </button>
            <button
              type="button"
              className="ic-btn sm"
              onClick={() => step(1)}
              aria-label={translate('content.zoomIn')}
              title={translate('content.zoomIn2')}
            >
              <ZoomIn size={14} />
            </button>
            <button
              type="button"
              className="ic-btn sm ic-lightbox-fit"
              onClick={() => zoomTo(actual ? 1 : ACTUAL)}
              disabled={failed}
              aria-label={translate(actual ? 'content.fitToWindow' : 'content.actualPixels')}
              title={translate(actual ? 'content.fitToWindow2' : 'content.actualPixels2')}
              data-testid="lightbox-fit"
            >
              {actual ? <><Minimize2 size={14} /><span>{translate('content.fitToWindow')}</span></> : '1:1'}
            </button>
            <button type="button" className="ic-btn sm" onClick={handleCopyLink} title={translate('content.copyImageLink')}>
              <CopyMark copied={linkCopied} size={14} icon={Link2} label={translate('content.copyLink')} />
            </button>
            {dlUrl && (
              <a className="ic-btn sm" href={dlUrl} download={activeAlt || fileBasename(activeMeta || activeSrc)} title={translate('content.downloadOriginal')}>
                <Download size={14} />
                {translate('preview.download')}
              </a>
            )}
            <button type="button" className="ic-btn sm primary" onClick={handleCopyImg}>
              <CopyMark copied={imgCopied} size={14} label={translate('content.copyImage')} />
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
            <button type="button" className="ic-btn icon sm ic-lightbox-close" data-autofocus onClick={onClose} aria-label={translate('content.closeViewer')}>
              <X size={15} />
            </button>
          </div>
        </div>
        <div ref={stageRef} className="ic-lightbox-stage">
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
          {/* The empty part of the stage closes the viewer like the backdrop, which the large frame leaves little of. */}
          <div
            ref={viewRef}
            className="ic-lightbox-scroll"
            onClick={e => { if (e.target === e.currentTarget && !window.matchMedia('(max-width: 860px)').matches) closeUnlessPanned() }}
          >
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
                ref={imgRef}
                key={`${activeSrc}#${retryKey}`}
                src={shownSrc}
                alt={activeAlt || translate('content.previewImage')}
                referrerPolicy={activeExternal ? 'no-referrer' : undefined}
                className={`ic-lightbox-img${isSvg ? ' is-svg' : ''}${size ? ' is-sized' : ''}${pannable ? ' is-pannable' : ''}`}
                style={size || undefined}
                draggable={false}
                onLoad={e => {
                  const { naturalWidth, naturalHeight, offsetWidth, offsetHeight } = e.currentTarget
                  // An SVG without a size of its own can report 0.
                  setLoaded({ src: activeSrc, width: naturalWidth || offsetWidth || 1, height: naturalHeight || offsetHeight || 1 })
                }}
                onError={() => setFailed(true)}
                onPointerDown={startPan}
                onPointerMove={movePan}
                onLostPointerCapture={() => { panRef.current = null }}
              />
            )}
          </div>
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
  const [copied, markCopied] = useCopied()
  const [linkCopied, markLinkCopied] = useCopied()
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
      markCopied()
      notify?.(res.message, 'success')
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
      markLinkCopied()
      notify?.(res.message, 'success')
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
                <CopyMark copied={linkCopied} size={13} icon={Link2} label={resolved.localPath ? translate('preview.copyPath2') : translate('content.copyLink')} />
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
                <CopyMark copied={copied} size={13} label={translate('content.copyImage')} />
              </button>
              <button type="button" className="ic-btn sm" onClick={handleCopyLink} title={translate('content.copyImageLink')}>
                <CopyMark copied={linkCopied} size={13} icon={Link2} label={translate('content.copyLink')} />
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

// A CSS mask lets touches pass straight to the scrollport. Only change it at an edge.
// Observe the contents too, since a streaming reply can grow without resizing the bubble.
function watchRightEdge(el) {
  if (!el) return undefined
  const update = () => {
    const more = el.scrollWidth - el.clientWidth - el.scrollLeft > 1
    if (more !== el.hasAttribute('data-more-right')) el.toggleAttribute('data-more-right', more)
  }
  const sizes = new ResizeObserver(update)
  sizes.observe(el)
  if (el.firstElementChild) sizes.observe(el.firstElementChild)
  el.addEventListener('scroll', update, { passive: true })
  return () => {
    sizes.disconnect()
    el.removeEventListener('scroll', update)
  }
}

function CodeBlock({ lang, code, notify }) {
  const [copied, markCopied] = useCopied()
  const lineCount = useMemo(() => String(code || '').replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').length, [code])

  const handleCopy = async () => {
    const ok = await copyText(code)
    if (ok) {
      markCopied()
      notify?.(translate('content.codeBlockCopied'), 'success')
    } else {
      notify?.(translate('docRefCard.copyFailedSelectTheTextAnd'), 'error')
    }
  }

  return (
    <AffectCodeBlock
      code={code}
      language={lang}
      showLineNumbers={lineCount >= 3}
      className="ic-md-codeblock"
      headClassName="ic-md-codeblock-head"
      preClassName="ic-code-pre ic-md-codeblock-pre"
      preRef={watchRightEdge}
      labels={{
        codeFallback: translate('codeBlock.fallback'),
        codeRegion: label => translate('codeBlock.region', { label }),
      }}
      copySlot={(
        <button type="button" className="ic-btn sm ghost" onClick={handleCopy}>
          <CopyMark copied={copied} label={translate('common.copy')} />
        </button>
      )}
    />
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
    if (tok.type === 'text') return <React.Fragment key={key}>{ctx.renderText ? ctx.renderText(tok.value) : tok.value}</React.Fragment>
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
export default function RichContent({ content, projectId = '', baseDir = '', repoBaseDir = '', onOpenFile = null, notify, className = '', renderText }) {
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
    renderText,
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
              <div key={idx} ref={watchRightEdge} className="ic-md-table-wrap">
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
