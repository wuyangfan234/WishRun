import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { AlertTriangle, X } from 'lucide-react'
import { usePresence, useRetainedValue } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import BusyButton from './BusyButton.jsx'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'
import useBackdropDismiss from './useBackdropDismiss.js'

/**
 * Shared confirmation dialog for irreversible actions (delete card / schedule / topic …).
 * Controlled: render with `open`, get `onConfirm` / `onCancel`. Focus starts on 取消 so a stray Enter
 * never confirms; Esc and the backdrop cancel. Sits above drawers (z-index via .ic-confirm-backdrop).
 * A caller whose dialog stays open while the work runs passes `busy` all the time, also while it is false: the confirm
 * button then keeps room for its working label.
 */
export default function ConfirmDialog({
  open,
  title = translate('confirmDialog.confirmAction'),
  message = '',
  detail = '',
  confirmLabel = translate('common.confirmDelete'),
  cancelLabel = translate('common.cancel'),
  tone = 'danger',
  busy,
  onConfirm,
  onCancel,
  testId = 'confirm-dialog',
}) {
  const dialogRef = useRef(null)
  const cancelRef = useRef(null)
  const titleId = useId()
  const descId = useId()
  const { mounted, closing, onAnimationEnd } = usePresence(open, 150, 'ic-modal-exit')
  const display = useRetainedValue(
    { title, message, detail, confirmLabel, cancelLabel, tone, testId },
    Boolean(open),
  )
  const dismiss = () => { if (!busy) onCancel?.() }
  const dismissRef = useRef(dismiss)
  dismissRef.current = dismiss
  useBackLayer(open, LAYER.dialog, dismiss)

  useEffect(() => {
    if (!open) return undefined
    const prev = document.activeElement
    cancelRef.current?.focus()
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        dismissRef.current()
      }
    }
    // Capture phase so the drawer / page Esc handlers underneath do not also fire.
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      if (prev && typeof prev.focus === 'function') prev.focus()
    }
  }, [open]) // Only then: a parent that renders again or turns busy must not take the focus off the pressed button.
  // Tab stays in here and the dialog below keeps still. Focus in and out is the effect above.
  useDialogFocus(dialogRef, { open, restoreFocus: false, cycleTab: true })
  const backdrop = useBackdropDismiss(dismiss)

  if (!mounted) return null
  return (
    <div
      className={`ic-backdrop ic-confirm-backdrop${closing ? ' is-closing' : ''}`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      {...backdrop}
    >
      <div
        ref={dialogRef}
        className={`ic-modal ic-confirm${closing ? ' is-closing' : ''}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid={display.testId}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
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
          <button type="button" className="ic-btn icon ghost sm" onClick={dismiss} aria-label={translate('common.close')}>
            <X size={14} />
          </button>
        </div>
        <div className="ic-modal-foot">
          <button type="button" ref={cancelRef} className="ic-btn" disabled={busy} onClick={onCancel} data-testid={`${display.testId}-cancel`}>
            {display.cancelLabel}
          </button>
          <BusyButton
            className={display.tone === 'danger' ? 'danger' : 'primary'}
            busy={busy}
            label={display.confirmLabel}
            busyLabel={busy === undefined ? undefined : translate('confirmDialog.working')}
            onClick={onConfirm}
            data-testid={`${display.testId}-confirm`}
          />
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
  const confirmDiscard = (message = translate('confirmDialog.discardChanges')) => confirm({
    title: translate('confirmDialog.unsaved'),
    message,
    confirmLabel: translate('confirmDialog.discard'),
    testId: 'confirm-discard-changes',
  })
  return { confirm, confirmDiscard, dialog }
}
