import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { AlertTriangle, X } from 'lucide-react'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'

/**
 * Shared confirmation dialog for irreversible actions (delete card / schedule / topic …).
 * Controlled: render with `open`, get `onConfirm` / `onCancel`. Focus starts on 取消 so a stray Enter
 * never confirms; Esc and the backdrop cancel. Sits above drawers (z-index via .ic-confirm-backdrop).
 */
export default function ConfirmDialog({
  open,
  title = translate('confirmDialog.confirmAction'),
  message = '',
  detail = '',
  confirmLabel = translate('common.confirmDelete'),
  cancelLabel = translate('common.cancel'),
  tone = 'danger',
  busy = false,
  onConfirm,
  onCancel,
  testId = 'confirm-dialog',
}) {
  const cancelRef = useRef(null)
  const titleId = useId()
  const descId = useId()
  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')
  const display = useRetainedValue(
    { title, message, detail, confirmLabel, cancelLabel, tone, testId },
    Boolean(open),
  )
  useBackLayer(open, LAYER.dialog, () => { if (!busy) onCancel?.() })

  useEffect(() => {
    if (!open) return undefined
    const prev = document.activeElement
    cancelRef.current?.focus()
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (!busy) onCancel?.()
      }
    }
    // Capture phase so the drawer / page Esc handlers underneath do not also fire.
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      if (prev && typeof prev.focus === 'function') prev.focus()
    }
  }, [open, busy, onCancel])

  if (!mounted) return null
  return (
    <div
      className={`ic-backdrop ic-confirm-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={e => {
        // Stop here: the dialog may be rendered inside a drawer backdrop that closes on click.
        e.stopPropagation()
        if (!busy) onCancel?.()
      }}
    >
      <div
        className={`ic-modal ic-confirm${closing ? ' is-closing' : ''}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid={display.testId}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onClick={e => e.stopPropagation()}
      >
        <div className="ic-confirm-body">
          <span className={`ic-confirm-icon ${display.tone}`} aria-hidden="true">
            <AlertTriangle size={18} strokeWidth={1.8} />
          </span>
          <div className="ic-confirm-text">
            <div className="ic-confirm-title" id={titleId}>{display.title}</div>
            <div className="ic-confirm-message" id={descId}>
              {display.message}
              {display.detail && <div className="ic-confirm-detail">{display.detail}</div>}
            </div>
          </div>
          <button type="button" className="ic-btn icon ghost sm" onClick={() => !busy && onCancel?.()} aria-label={translate('common.close')}>
            <X size={14} />
          </button>
        </div>
        <div className="ic-modal-foot">
          <button type="button" ref={cancelRef} className="ic-btn" disabled={busy} onClick={onCancel} data-testid={`${display.testId}-cancel`}>
            {display.cancelLabel}
          </button>
          <button
            type="button"
            className={`ic-btn ${display.tone === 'danger' ? 'danger' : 'primary'}`}
            disabled={busy}
            onClick={onConfirm}
            data-testid={`${display.testId}-confirm`}
          >
            {busy ? translate('confirmDialog.working') : display.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * Promise-style helper: `const { confirm, dialog } = useConfirm()`; render `{dialog}` once, then
 * `if (await confirm({ title, message })) doDelete()`.
 */
export function useConfirm() {
  const [req, setReq] = useState(null)
  const settle = useCallback(value => {
    setReq(cur => {
      cur?.resolve(value)
      return null
    })
  }, [])
  const confirm = useCallback(opts => new Promise(resolve => {
    setReq(cur => {
      cur?.resolve(false)
      return { ...opts, resolve }
    })
  }), [])
  const onCancel = useCallback(() => settle(false), [settle])
  const onConfirm = useCallback(() => settle(true), [settle])
  const dialog = (
    <ConfirmDialog
      open={Boolean(req)}
      title={req?.title}
      message={req?.message}
      detail={req?.detail}
      confirmLabel={req?.confirmLabel || translate('common.confirmDelete')}
      tone={req?.tone || 'danger'}
      testId={req?.testId || 'confirm-dialog'}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  )
  return { confirm, dialog }
}
