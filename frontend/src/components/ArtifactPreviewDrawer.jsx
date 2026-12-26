import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, AppWindow, Copy, Download, ExternalLink, RefreshCw, Shield, X } from 'lucide-react'
import { artifactArchiveUrl, copyText, createArtifactPreview, formatFileSize, formatShanghaiTime, resolveAbsoluteUrl } from '../lib/api.js'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'

// A link lasts an hour. Renewing it while the drawer is open keeps "copy" and "new tab" fresh.
const LINK_REFRESH_MS = 5 * 60 * 1000
const NO_LINKS = Object.freeze({ frameUrl: '', viewUrl: '', expiresAt: 0, error: '' })

function usePreviewLinks(id, version) {
  const [links, setLinks] = useState(NO_LINKS)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!id) return undefined
    const ctrl = new AbortController()
    const renew = () => createArtifactPreview(id, version, ctrl.signal).then(
      // The frame keeps the link it was opened with, because a new one would restart the page.
      next => setLinks(prev => ({ ...next, frameUrl: prev.frameUrl || next.frameUrl, error: '' })),
      err => { if (!ctrl.signal.aborted) setLinks(prev => (prev.frameUrl ? prev : { ...NO_LINKS, error: String(err?.message || err) })) },
    )
    setLinks(NO_LINKS)
    renew()
    const timer = setInterval(renew, LINK_REFRESH_MS)
    return () => { ctrl.abort(); clearInterval(timer) }
  }, [id, version, attempt])
  return [links, () => setAttempt(n => n + 1)]
}

/**
 * One published page. It runs in a sandboxed frame without `allow-same-origin` and without `allow-popups`: the first
 * would hand it the workbench session, the second would let it carry data out through a new window.
 */
export default function ArtifactPreviewDrawer({ artifact, version, owner, onVersion, onClose, notify }) {
  const ref = useRef(null)
  const open = Boolean(artifact)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 170, 'ic-drawer-exit')
  const shown = useRetainedValue(artifact && { ...artifact, owner, version }, open)
  const [links, retry] = usePreviewLinks(artifact?.id || '', version)
  useDialogFocus(ref, { open, onEscape: onClose })
  useBackLayer(open, LAYER.dialog, onClose)

  if (!mounted || !shown) return null
  const current = shown.versions.find(v => v.version === shown.version)

  const copyLink = async () => {
    const ok = await copyText(resolveAbsoluteUrl(links.viewUrl))
    if (ok) notify(translate('artifacts.linkCopied', { time: formatShanghaiTime(links.expiresAt) }), 'success')
    else notify(translate('artifacts.copyFailed'), 'error')
  }

  return createPortal(
    <div
      className={`ic-drawer-backdrop ic-file-preview-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={onClose}
    >
      <aside
        ref={ref}
        className={`ic-file-preview-drawer ic-artifact-drawer${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={current.title}
        data-presence={closing ? 'closing' : 'open'}
        data-testid="artifact-drawer"
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        <header className="ic-file-preview-head">
          <div className="ic-file-preview-head-main">
            <span className="ic-file-preview-icon"><AppWindow size={17} /></span>
            <div className="ic-file-preview-title-col">
              <strong className="ic-file-preview-name" title={current.title}>{current.title}</strong>
              <span className="ic-hint">
                {[shown.owner, translate('artifacts.fileCount', { count: current.fileCount }), formatFileSize(current.totalBytes), formatShanghaiTime(current.createdAt)].filter(Boolean).join(' · ')}
              </span>
            </div>
          </div>
          <div className="ic-file-preview-acts">
            <select
              className="ic-select sm ic-artifact-version"
              value={current.version}
              onChange={e => onVersion(Number(e.target.value))}
              aria-label={translate('artifacts.version')}
              data-testid="artifact-version"
            >
              {shown.versions.map((v, i) => (
                <option key={v.version} value={v.version}>
                  {i === 0 ? translate('artifacts.latestVersion', { version: v.version }) : `v${v.version}`}
                </option>
              ))}
            </select>
            <button type="button" className="ic-btn sm ghost" onClick={copyLink} disabled={!links.viewUrl} title={translate('artifacts.copyLinkHint')} data-testid="artifact-copy">
              <Copy size={13} />
              <span>{translate('artifacts.copyLink')}</span>
            </button>
            <a className="ic-btn sm ghost" href={links.viewUrl || undefined} target="_blank" rel="noopener noreferrer" data-testid="artifact-new-tab">
              <ExternalLink size={13} />
              <span>{translate('artifacts.newTab')}</span>
            </a>
            <a className="ic-btn sm" href={artifactArchiveUrl(shown.id, current.version)} download data-testid="artifact-download">
              <Download size={13} />
              <span>{translate('artifacts.downloadZip')}</span>
            </a>
            <button type="button" className="ic-btn icon sm ic-file-preview-close" onClick={onClose} aria-label={translate('artifacts.close')} data-autofocus data-testid="artifact-close">
              <X size={15} />
            </button>
          </div>
        </header>
        <div className="ic-file-preview-body is-flush">
          {links.error ? (
            <div className="ic-file-preview-state is-error" role="alert">
              <AlertTriangle size={22} aria-hidden="true" />
              <strong>{translate('artifacts.previewFailed')}</strong>
              <p className="ic-hint">{links.error}</p>
              <button type="button" className="ic-btn sm" onClick={retry}>
                <RefreshCw size={13} />
                {translate('artifacts.retry')}
              </button>
            </div>
          ) : (
            <div className="ic-file-preview-frame-wrap">
              <div className="ic-file-preview-banner">
                <Shield size={13} aria-hidden="true" />
                <span>{translate('artifacts.sandboxNote')}</span>
              </div>
              {links.frameUrl && (
                <iframe
                  key={links.frameUrl}
                  className="ic-file-preview-frame ic-artifact-frame"
                  sandbox="allow-scripts allow-forms allow-modals allow-downloads"
                  referrerPolicy="no-referrer"
                  src={links.frameUrl}
                  title={current.title}
                  data-testid="artifact-frame"
                />
              )}
            </div>
          )}
        </div>
      </aside>
    </div>,
    document.body,
  )
}
