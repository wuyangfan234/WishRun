// One focus hook shared by the form modals and the approval inbox popover.
//   useDialogFocus(ref, { open, onEscape, trap, cycleTab, restoreFocus, bodySelector, behind, fallback })
//   - on open, focus moves into the dialog: an element that already holds focus inside it (React autoFocus) is kept,
//     otherwise [data-autofocus] / the first body field / the first tabbable / the container itself;
//   - trap=true keeps Tab / Shift+Tab cycling inside the dialog (only the topmost hooked dialog reacts);
//   - cycleTab=true moves to each control, even on systems that skip buttons during native Tab navigation;
//   - onEscape (optional) is called for Esc on the topmost dialog; IME composition and handled events are ignored.
//     Dialogs that already own their Esc handling simply leave it out;
//   - on close, focus returns to whatever had it before the dialog opened (the trigger), when it would otherwise be
//     lost. Everything is keyed to `open`, not to the presence state: while a dialog plays its exit animation it is
//     `inert`, holds no listeners and is never focused again; a reopen mid-exit starts over cleanly;
//   - behind (optional, #457) selects the page parts the dialog covers. They are `inert` exactly while it is open. The
//     hook sets this itself because the trigger lies in them: it has to be remembered before and focused after;
//   - fallback (optional) names the element that gets focus when the trigger is gone by then.
// Listeners sit on document in the bubble phase, so the capture-phase Esc of ConfirmDialog / DirectoryPickerModal
// (stopImmediatePropagation) still wins when one of those is stacked on top.
import { useEffect, useRef } from 'react'
import useAboveKeyboard from './useAboveKeyboard.js'
import { focusableWithin, initialFocusTarget, isTopDialog, pushDialog, shouldRestoreFocus, wrapFocusTarget } from '../lib/dialog-focus.js'

export default function useDialogFocus(ref, {
  open,
  onEscape = null,
  trap = true,
  cycleTab = false,
  restoreFocus = true,
  bodySelector = '.ic-modal-body',
  behind = '',
  fallback = null,
} = {}) {
  // Only dialogs directly inside .ic-backdrop share its phone keyboard layout. Drawers own their sizing.
  useAboveKeyboard(ref, open, { backdrop: true })
  const escRef = useRef(onEscape)
  escRef.current = onEscape
  const fallbackRef = useRef(fallback)
  fallbackRef.current = fallback

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const token = {}
    const popStack = pushDialog(token)
    const trigger = document.activeElement
    const covered = behind ? [...document.querySelectorAll(behind)].filter(el => !el.inert) : []
    for (const el of covered) el.inert = true
    let pointerOutside = false
    const focusIn = () => {
      // A discard confirmation can already own focus by the time the form's first frame runs.
      if (!isTopDialog(token)) return
      const root = ref.current
      if (!root || !root.isConnected || root.closest('[inert]')) return
      if (root.contains(document.activeElement) && document.activeElement !== root) return
      const target = initialFocusTarget(root, bodySelector) || root
      if (target === root && !root.hasAttribute('tabindex')) root.setAttribute('tabindex', '-1')
      target.focus?.({ preventScroll: true })
    }
    // After paint: lets React autoFocus and conditional first fields mount before choosing.
    const useRaf = typeof requestAnimationFrame === 'function'
    const focusHandle = useRaf ? requestAnimationFrame(focusIn) : setTimeout(focusIn, 0)

    const onKeyDown = e => {
      if (!isTopDialog(token)) return
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        if (!escRef.current || e.defaultPrevented) return
        e.preventDefault()
        e.stopPropagation()
        escRef.current(e)
        return
      }
      if (e.key !== 'Tab' || !trap || e.defaultPrevented || e.ctrlKey || e.metaKey) return
      const root = ref.current
      if (!root) return
      const active = document.activeElement
      // A confirm stacked on top that does not use this hook owns its own Tab order.
      const other = active?.closest?.('[aria-modal="true"],[role="alertdialog"]')
      if (other && other !== root && !root.contains(other)) return
      const target = wrapFocusTarget(focusableWithin(root), root.contains(active) ? active : null, e.shiftKey, cycleTab)
      if (target === 'container') {
        e.preventDefault()
        if (!root.hasAttribute('tabindex')) root.setAttribute('tabindex', '-1')
        root.focus()
      } else if (target) {
        e.preventDefault()
        target.focus()
      }
    }
    const onPointerDown = e => {
      const root = ref.current
      if (root) pointerOutside = !root.contains(e.target)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      if (useRaf) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(focusHandle)
      } else {
        clearTimeout(focusHandle)
      }
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown, true)
      popStack()
      for (const el of covered) el.inert = false
      if (!restoreFocus) return
      const lost = { active: document.activeElement, root: ref.current, body: document.body, modal: trap, pointerOutside }
      const target = [trigger, fallbackRef.current?.()].find(el => shouldRestoreFocus({ ...lost, trigger: el }))
      target?.focus({ preventScroll: true })
    }
  }, [open, trap, cycleTab, restoreFocus, bodySelector, behind, ref])
}
