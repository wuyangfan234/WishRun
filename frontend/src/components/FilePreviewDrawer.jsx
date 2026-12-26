import { kernelText } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileDown,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Music,
  RefreshCw,
  Shield,
  X,
} from 'lucide-react'
import { copyText, formatFileSize } from '../lib/api.js'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import { parseDelimitedPreview } from '../../../src/shared/local-file-kinds.mjs'

function KindIcon({ kind, size = 16 }) {
  if (kind === 'image') return <ImageIcon size={size} aria-hidden="true" />
  if (kind === 'markdown' || kind === 'pdf' || kind === 'csv') return <FileText size={size} aria-hidden="true" />
  if (kind === 'html') return <Globe size={size} aria-hidden="true" />
  if (kind === 'video') return <Film size={size} aria-hidden="true" />
  if (kind === 'audio') return <Music size={size} aria-hidden="true" />
  if (kind === 'text') return <FileCode2 size={size} aria-hidden="true" />
  return <FileDown size={size} aria-hidden="true" />
}

function friendlyHttpError(status, serverMsg) {
  if (serverMsg) return serverMsg
  if (status === 401) return translate('preview.sessionExpiredReloadToSignIn')
  if (status === 403) return translate('preview.fileAccessDeniedByPolicy')
  if (status === 404) return translate('preview.fileNoLongerExistsItsTemporary')
  if (status === 413) return translate('preview.tooLargeToPreviewOpenThe')
  return translate('preview.cannotReadFileHttp', { status })
}

function NumberedTextView({ text, lineStart = 0, lineEnd = 0 }) {
  const focusRef = useRef(null)
  const lines = useMemo(() => String(text ?? '').replace(/\r\n/g, '\n').split('\n'), [text])

  useEffect(() => {
    if (lineStart > 0 && focusRef.current?.scrollIntoView) {
      focusRef.current.scrollIntoView({ block: 'center' })
    }
  }, [lineStart, text])

  if (!text) return <div className="ic-hint">{translate('preview.emptyFile')}</div>
  return (
    <div className="ic-file-code-wrap" data-testid="file-preview-code">
      <table className="ic-file-code-table">
        <tbody>
          {lines.map((line, idx) => {
            const no = idx + 1
            const hit = lineStart > 0 && no >= lineStart && no <= (lineEnd || lineStart)
            return (
              <tr key={no} ref={no === lineStart ? focusRef : null} className={hit ? 'is-highlight' : ''}>
                <td className="ic-file-code-ln ic-mono">{no}</td>
                <td className="ic-file-code-src ic-mono">{line || ' '}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function CsvTableView({ text, ext }) {
  const parsed = useMemo(
    () => parseDelimitedPreview(text, { delimiter: ext === '.tsv' ? '\t' : ',', maxRows: 200, maxCols: 40 }),
    [text, ext],
  )
  if (!parsed.headers.length) return <div className="ic-hint">{translate('preview.emptyTable')}</div>
  return (
    <div className="ic-file-csv-wrap">
      {parsed.truncatedRows && (
        <div className="ic-hint" style={{ marginBottom: '8px' }}>{translate('preview.showingTheFirst200RowsDownload')}</div>
      )}
      <div className="ic-md-table-wrap">
        <table className="ic-table">
          <thead>
            <tr>
              {parsed.headers.map((h, i) => <th key={i}>{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {parsed.rows.map((r, ri) => (
              <tr key={ri}>
                {parsed.headers.map((_, ci) => <td key={ci}>{r[ci] ?? ''}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

/**
 * Same-origin cross-device file preview drawer rendered into document.body via Portal.
 * Supports Markdown (with recursive baseDir relative image/file navigation + back stack),
 * images, CSV/TSV tables, sandboxed HTML iframes, inline PDF, streaming Range video/audio,
 * numbered code/text with #L anchor highlight, and one-click download for binary documents.
 */
export default function FilePreviewDrawer({ target, onClose, notify, renderMarkdown }) {
  const [history, setHistory] = useState(() => (target ? [target] : []))
  const [state, setState] = useState({ status: 'loading', meta: null, error: '', reason: '' })
  const [viewMode, setViewMode] = useState('rendered') // 'rendered' | 'source'
  const [reloadTick, setReloadTick] = useState(0)
  const [copiedPath, setCopiedPath] = useState(false)
  const [copiedText, setCopiedText] = useState(false)
  const [mediaFailed, setMediaFailed] = useState(false)
  const closeRef = useRef(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const mountedRef = useRef(true)
  const pathTimerRef = useRef(null)
  const textTimerRef = useRef(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (pathTimerRef.current) clearTimeout(pathTimerRef.current)
      if (textTimerRef.current) clearTimeout(textTimerRef.current)
    }
  }, [])

  const targetKey = target ? `${target.url || ''}#${target.lineStart || 0}-${target.lineEnd || 0}` : ''
  useEffect(() => {
    setHistory(target ? [target] : [])
  }, [targetKey])

  const current = history[history.length - 1] || target

  useEffect(() => {
    if (!current?.metaUrl) return undefined
    const ctrl = new AbortController()
    setState({ status: 'loading', meta: null, error: '', reason: '' })
    setViewMode('rendered')
    setMediaFailed(false)

    fetch(current.metaUrl, { credentials: 'same-origin', signal: ctrl.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (ctrl.signal.aborted || !mountedRef.current) return
        if (!res.ok || !body?.ok) {
          const err = new Error(friendlyHttpError(res.status, body?.error))
          err.reason = body?.reason || ''
          throw err
        }
        setState({ status: 'ready', meta: body, error: '', reason: '' })
      })
      .catch(err => {
        if (ctrl.signal.aborted || err?.name === 'AbortError' || !mountedRef.current) return
        setState({ status: 'error', meta: null, error: String(err?.message || err), reason: err?.reason || '' })
      })

    return () => ctrl.abort()
  }, [current?.metaUrl, reloadTick])

  const isOpen = Boolean(current)
  const { mounted, closing, onAnimationEnd } = usePresence(isOpen, 170, 'ic-drawer-exit')
  const shownCurrent = useRetainedValue(current, isOpen)
  const shownState = useRetainedValue(state, isOpen)
  useBackLayer(isOpen, LAYER.dialog, () => onClose?.())

  useEffect(() => {
    if (!isOpen) return undefined
    closeRef.current?.focus?.()
    const onKey = e => {
      if (e.key !== 'Escape') return
      // Yield Escape to ImageLightbox (z-index 95) rendered above this drawer (z-index 82).
      if (typeof document !== 'undefined' && document.querySelector('.ic-lightbox-backdrop:not(.is-closing)')) return
      e.preventDefault()
      e.stopPropagation()
      onCloseRef.current?.()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [isOpen])

  if (!mounted || !shownCurrent || typeof document === 'undefined') return null

  const meta = shownState.meta
  const kind = meta?.kind || shownCurrent.fileKind || 'binary'
  const title = meta?.name || shownCurrent.name || translate('preview.filePreview')
  const displayPath = meta?.displayPath || shownCurrent.localPath || shownCurrent.url || ''
  const hasModeToggle = shownState.status === 'ready' && (kind === 'markdown' || kind === 'csv' || kind === 'html')
  const modeRenderedLabel = kind === 'csv' ? translate('preview.table') : kind === 'html' ? translate('preview.preview') : translate('preview.formatted')
  const canCopyText = shownState.status === 'ready' && typeof meta?.text === 'string' && meta.text.length > 0
  const canOpenTab = shownState.status === 'ready' && (kind === 'image' || kind === 'pdf' || kind === 'video' || kind === 'audio' || kind === 'text' || kind === 'markdown' || kind === 'csv')
  const effectiveUrl = reloadTick > 0
    ? `${shownCurrent.url}${shownCurrent.url.includes('?') ? '&' : '?'}retry=${reloadTick}`
    : shownCurrent.url

  const handleCopyPath = async () => {
    if (!displayPath) return
    const ok = await copyText(displayPath)
    if (!mountedRef.current) return
    if (ok) {
      setCopiedPath(true)
      notify?.(translate('preview.pathCopied'), 'success')
      if (pathTimerRef.current) clearTimeout(pathTimerRef.current)
      pathTimerRef.current = setTimeout(() => { if (mountedRef.current) setCopiedPath(false) }, 1800)
    } else {
      notify?.(translate('preview.couldNotCopyPath'), 'error')
    }
  }

  const handleCopyContent = async () => {
    if (!canCopyText) return
    const ok = await copyText(meta.text)
    if (!mountedRef.current) return
    if (ok) {
      setCopiedText(true)
      notify?.(translate('preview.fileContentsCopied'), 'success')
      if (textTimerRef.current) clearTimeout(textTimerRef.current)
      textTimerRef.current = setTimeout(() => { if (mountedRef.current) setCopiedText(false) }, 1800)
    } else {
      notify?.(translate('preview.couldNotCopyContents'), 'error')
    }
  }

  const pushNextFile = next => {
    if (!next?.metaUrl) return
    setHistory(prev => [...prev.slice(-19), next])
  }

  const node = (
    <div
      className={`ic-drawer-backdrop ic-file-preview-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={onClose}
    >
      <aside
        className={`ic-file-preview-drawer${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={translate('preview.filePreview2', { title })}
        data-testid="file-preview-drawer"
        data-file-kind={kind}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        <header className="ic-file-preview-head">
          <div className="ic-file-preview-head-main">
            {history.length > 1 && (
              <button
                type="button"
                className="ic-btn icon sm ghost"
                onClick={() => setHistory(prev => (prev.length > 1 ? prev.slice(0, -1) : prev))}
                aria-label={translate('preview.previousFile')}
                title={translate('preview.previousFile')}
                data-testid="btn-file-preview-back"
              >
                <ArrowLeft size={15} />
              </button>
            )}
            <span className="ic-file-preview-icon">
              <KindIcon kind={kind} size={17} />
            </span>
            <div className="ic-file-preview-title-col">
              <div className="ic-file-preview-title-row">
                <strong className="ic-file-preview-name" title={title}>{title}</strong>
                {(meta?.label || shownCurrent.fileLabel) && (
                  <span className="ic-badge">{kernelText(meta?.label || shownCurrent.fileLabel)}</span>
                )}
                {Number.isFinite(meta?.size) && (
                  <span className="ic-hint ic-mono">{formatFileSize(meta.size)}</span>
                )}
                {shownCurrent.lineStart > 0 && (
                  <span className="ic-badge ic-mono">
                    L{shownCurrent.lineStart}{shownCurrent.lineEnd > shownCurrent.lineStart ? `–${shownCurrent.lineEnd}` : ''}
                  </span>
                )}
              </div>
              {displayPath && (
                <button
                  type="button"
                  className="ic-file-preview-path ic-mono"
                  onClick={handleCopyPath}
                  title={translate('preview.copyPath', { displayPath })}
                >
                  <span>{displayPath}</span>
                  {copiedPath ? <Check size={11} /> : <Copy size={11} />}
                </button>
              )}
            </div>
          </div>

          <div className="ic-file-preview-acts">
            {hasModeToggle && (
              <div className="ic-tab-group ic-file-preview-mode" role="tablist" aria-label={translate('preview.previewMode')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'rendered'}
                  className={`ic-tab-btn ${viewMode === 'rendered' ? 'active' : ''}`}
                  onClick={() => setViewMode('rendered')}
                  data-testid="file-preview-mode-rendered"
                >
                  <Eye size={12} />
                  <span>{modeRenderedLabel}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'source'}
                  className={`ic-tab-btn ${viewMode === 'source' ? 'active' : ''}`}
                  onClick={() => setViewMode('source')}
                  data-testid="file-preview-mode-source"
                >
                  <Code2 size={12} />
                  <span>{translate('preview.source')}</span>
                </button>
              </div>
            )}
            {canCopyText && (
              <button type="button" className="ic-btn sm ghost" onClick={handleCopyContent} title={translate('preview.copyText')}>
                {copiedText ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedText ? translate('common.copied') : translate('common.copy')}</span>
              </button>
            )}
            {canOpenTab && (
              <a
                className="ic-btn sm ghost"
                href={shownCurrent.url}
                target="_blank"
                rel="noopener noreferrer"
                title={translate('preview.openInANewTabSame')}
              >
                <ExternalLink size={13} />
                <span>{translate('preview.newTab')}</span>
              </a>
            )}
            {shownState.status === 'ready' && shownCurrent.downloadUrl && (
              <a className="ic-btn sm" href={shownCurrent.downloadUrl} download={title} title={translate('preview.downloadOriginal')}>
                <Download size={13} />
                <span>{translate('preview.download')}</span>
              </a>
            )}
            <button
              ref={closeRef}
              type="button"
              className="ic-btn icon sm ic-file-preview-close"
              onClick={onClose}
              aria-label={translate('preview.closeFilePreview')}
              data-testid="btn-file-preview-close"
            >
              <X size={15} />
            </button>
          </div>
        </header>

        <div className={`ic-file-preview-body ${kind === 'pdf' || (kind === 'html' && viewMode === 'rendered') ? 'is-flush' : ''}`}>
          {shownState.status === 'loading' && (
            <div className="ic-file-preview-state">
              <span className="ic-hint">{translate('preview.loadingFileFromServer')}</span>
            </div>
          )}

          {shownState.status === 'error' && (
            <div className="ic-file-preview-state is-error" role="alert" data-testid="file-preview-error">
              <AlertTriangle size={22} aria-hidden="true" />
              <strong>{shownState.reason === 'sensitive' ? translate('preview.sensitiveFileBlocked') : shownState.reason === 'not_found' ? translate('preview.fileNoLongerExists') : translate('preview.cannotReadFile')}</strong>
              <p className="ic-hint">{kernelText(shownState.error)}</p>
              {displayPath && <code className="ic-code-pre ic-file-preview-err-path">{displayPath}</code>}
              <div className="ic-row" style={{ gap: '8px' }}>
                {displayPath && (
                  <button type="button" className="ic-btn sm" onClick={handleCopyPath}>
                    <Copy size={13} />
                    {translate('preview.copyPath2')}
                  </button>
                )}
                {shownState.reason !== 'sensitive' && shownState.reason !== 'outside_root' && (
                  <button type="button" className="ic-btn sm" onClick={() => setReloadTick(n => n + 1)}>
                    <RefreshCw size={13} />
                    {translate('preview.retry')}
                  </button>
                )}
              </div>
            </div>
          )}

          {shownState.status === 'ready' && (
            <>
              {meta?.truncated && (
                <div className="ic-file-preview-banner" role="note">
                  <span>{translate('preview.onlyTheFirst512KbAre')}</span>
                </div>
              )}

              {kind === 'image' && (
                <div className="ic-file-preview-media-stage">
                  {mediaFailed ? (
                    <div className="ic-hint">{translate('preview.imageFailedToRenderDownloadThe')}</div>
                  ) : (
                    <img
                      src={effectiveUrl}
                      alt={title}
                      className="ic-file-preview-img"
                      onError={() => setMediaFailed(true)}
                    />
                  )}
                </div>
              )}

              {kind === 'markdown' && (
                viewMode === 'rendered' && renderMarkdown ? (
                  <div className="ic-file-preview-md" data-testid="file-preview-markdown">
                    {renderMarkdown({
                      content: meta.text || '',
                      baseDir: meta.dirPath || '',
                      projectId: meta.dirPath ? '' : (shownCurrent.projectId || ''),
                      onOpenFile: pushNextFile,
                    })}
                  </div>
                ) : (
                  <NumberedTextView text={meta.text} lineStart={shownCurrent.lineStart} lineEnd={shownCurrent.lineEnd} />
                )
              )}

              {kind === 'csv' && (
                viewMode === 'rendered'
                  ? <CsvTableView text={meta.text} ext={meta.ext} />
                  : <NumberedTextView text={meta.text} lineStart={shownCurrent.lineStart} lineEnd={shownCurrent.lineEnd} />
              )}

              {kind === 'text' && (
                <NumberedTextView text={meta.text} lineStart={shownCurrent.lineStart} lineEnd={shownCurrent.lineEnd} />
              )}

              {kind === 'html' && (
                viewMode === 'rendered' ? (
                  <div className="ic-file-preview-frame-wrap">
                    <div className="ic-file-preview-banner">
                      <Shield size={13} aria-hidden="true" />
                      <span>{translate('preview.renderedInAReadOnlySandbox')}</span>
                    </div>
                    <iframe
                      className="ic-file-preview-frame"
                      sandbox=""
                      src={effectiveUrl}
                      title={title}
                      data-testid="file-preview-html-frame"
                    />
                  </div>
                ) : (
                  <NumberedTextView text={meta.text} lineStart={shownCurrent.lineStart} lineEnd={shownCurrent.lineEnd} />
                )
              )}

              {kind === 'pdf' && (
                <div className="ic-file-preview-frame-wrap">
                  <div className="ic-file-preview-banner">
                    <span>{translate('preview.onMobileUseNewTabOr')}</span>
                  </div>
                  <iframe
                    className="ic-file-preview-frame is-pdf"
                    src={effectiveUrl}
                    title={title}
                    data-testid="file-preview-pdf-frame"
                  />
                </div>
              )}

              {kind === 'video' && (
                <div className="ic-file-preview-media-stage">
                  <video
                    className="ic-file-preview-video"
                    src={effectiveUrl}
                    controls
                    playsInline
                    preload="metadata"
                  />
                </div>
              )}

              {kind === 'audio' && (
                <div className="ic-file-preview-media-stage">
                  <audio
                    className="ic-file-preview-audio"
                    src={effectiveUrl}
                    controls
                    preload="metadata"
                  />
                </div>
              )}

              {kind === 'binary' && (
                <div className="ic-file-preview-state">
                  <FileDown size={28} aria-hidden="true" />
                  <strong>{title}</strong>
                  <span className="ic-hint">
                    {[kernelText(meta?.label) || translate('preview.binaryFile'), Number.isFinite(meta?.size) ? formatFileSize(meta.size) : ''].filter(Boolean).join(' · ')} {translate('preview.formattedPreviewUnavailable')}
                  </span>
                  {shownCurrent.downloadUrl && (
                    <a className="ic-btn primary" href={shownCurrent.downloadUrl} download={title}>
                      <Download size={14} />
                      {translate('preview.downloadOriginal')}
                    </a>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  )

  return createPortal(node, document.body)
}
