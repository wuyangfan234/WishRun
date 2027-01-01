import { kernelText } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Check, Folder, FolderGit2, RefreshCw, X } from 'lucide-react'
import { listLocalDirectory } from '../lib/api.js'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'
import useBackdropDismiss from './useBackdropDismiss.js'

export default function DirectoryPickerModal({
  open,
  title = translate('directory.chooseLocalFolder'),
  initialPath = '',
  requireGitRepo = false,
  onSelect,
  onClose,
}) {
  const [data, setData] = useState(null)
  const [pathInput, setPathInput] = useState(initialPath || '')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const requestSeq = useRef(0)

  const loadDir = async target => {
    const seq = ++requestSeq.current
    setLoading(true)
    setError('')
    try {
      const res = await listLocalDirectory(target || '')
      if (seq !== requestSeq.current) return
      setData({ ...res, seq })
      setPathInput(res.currentPath)
    } catch (err) {
      if (seq === requestSeq.current) setError(String(err?.message || err))
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }

  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')
  const shownTitle = useRetainedValue(title, Boolean(open))
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  // Focus in on open, Tab trap, focus back to the trigger (e.g. the browse button of the project dialog) on close.
  const dialogRef = useRef(null)
  useDialogFocus(dialogRef, { open, cycleTab: true })
  const backdrop = useBackdropDismiss(onClose)
  useBackLayer(open, LAYER.dialog, () => onClose?.())

  // Directory loading is strictly keyed to [open, initialPath]: parent SSE re-renders that recreate
  // inline `onClose` callbacks must never re-fetch `/api/fs/list` or clobber the user's typed path.
  useLayoutEffect(() => {
    if (!open) return undefined
    setData(null)
    setPathInput(initialPath || '')
    loadDir(initialPath || '')
    return () => { requestSeq.current += 1 }
  }, [open, initialPath])

  // Escape dismissal is managed independently so updating `onClose` never triggers a directory reload.
  useEffect(() => {
    if (!open) return undefined
    const onKey = e => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopImmediatePropagation()
      onCloseRef.current?.()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open])

  if (!mounted) return null

  const canSelect = open && !loading && Boolean(data?.currentPath) && pathInput === data.currentPath && data.seq === requestSeq.current

  return (
    <div
      className={`ic-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      {...backdrop}
    >
      <div
        ref={dialogRef}
        className={`ic-modal${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={shownTitle}
        data-testid="directory-picker-modal"
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
      >
        <div className="ic-modal-head">
          <div className="ic-modal-title">
            <Folder size={17} />
            <span>{shownTitle}</span>
          </div>
          <button type="button" className="ic-btn icon ghost" onClick={onClose} aria-label={translate('common.close')}>
            <X size={16} />
          </button>
        </div>

        <div className="ic-modal-body">
          <form
            className="ic-input-row"
            onSubmit={e => {
              e.preventDefault()
              loadDir(pathInput)
            }}
          >
            <input
              className="ic-input ic-mono"
              value={pathInput}
              onChange={e => setPathInput(e.target.value)}
              placeholder="/Users/example/projects"
              aria-label={translate('directory.path')}
            />
            <button type="submit" className="ic-btn" disabled={loading}>
              <RefreshCw size={14} />
              {translate('directory.go')}
            </button>
            <button
              type="button"
              className="ic-btn"
              disabled={loading || !data?.parentPath}
              onClick={() => data?.parentPath && loadDir(data.parentPath)}
              title={translate('directory.parentDirectory')}
            >
              <ArrowUp size={14} />
              {translate('directory.up')}
            </button>
          </form>

          {data?.quickRoots?.length > 0 && (
            <div className="ic-row">
              {data.quickRoots.map(r => (
                <button
                  key={r.path}
                  type="button"
                  className={`ic-btn sm ${data.currentPath === r.path ? 'primary' : ''}`}
                  onClick={() => loadDir(r.path)}
                >
                  {kernelText(r.label)}
                </button>
              ))}
            </div>
          )}

          {error && <div className="ic-badge danger">{error}</div>}

          <div className="ic-dir-list">
            {loading ? (
              <div className="ic-empty">{translate('directory.readingLocalFolder')}</div>
            ) : !data?.entries?.length ? (
              <div className="ic-empty">{translate('directory.noSubfolders')}</div>
            ) : (
              data.entries.map(entry => (
                <div key={entry.path} className="ic-dir-row">
                  <button
                    type="button"
                    className="ic-btn ghost sm"
                    style={{ justifyContent: 'flex-start', flex: 1, minWidth: 0 }}
                    onClick={() => loadDir(entry.path)}
                  >
                    {entry.isGitRepo ? <FolderGit2 size={15} style={{ color: 'var(--ic-accent)', flexShrink: 0 }} /> : <Folder size={15} style={{ flexShrink: 0 }} />}
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{entry.name}</span>
                    {entry.isGitRepo && <span className="ic-badge accent">Git</span>}
                  </button>
                  <button
                    type="button"
                    className="ic-btn sm"
                    disabled={requireGitRepo && !entry.isGitRepo}
                    onClick={() => {
                      onSelect?.(entry.path, entry)
                      onClose?.()
                    }}
                  >
                    {translate('directory.select')}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="ic-modal-foot">
          <div className="ic-hint ic-mono" style={{ marginRight: 'auto', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {data?.currentPath || ''}
          </div>
          <button type="button" className="ic-btn" onClick={onClose}>{translate('common.cancel')}</button>
          <button
            type="button"
            className="ic-btn primary"
            disabled={!canSelect}
            onClick={() => {
              if (!canSelect || data.seq !== requestSeq.current) return
              onSelect?.(data.currentPath, { path: data.currentPath, isGitRepo: false })
              onClose?.()
            }}
          >
            <Check size={14} />
            {translate('directory.useThisFolder')}
          </button>
        </div>
      </div>
    </div>
  )
}
