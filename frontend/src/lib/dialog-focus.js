// Shared dialog focus helpers (pure, no React) so node --test can import them directly:
// focusable discovery, the Tab wrap-around target, the first control to focus on open, and a module-level stack so
// only the topmost dialog reacts to Tab / Esc (a nested picker handles keys before the dialog underneath it).
export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function isVisible(el) {
  if (!el || typeof el.getClientRects !== 'function') return true
  if (el.hidden) return false
  if (el.closest && el.closest('[hidden],[inert]')) return false
  if (el.checkVisibility?.({ visibilityProperty: true }) === false) return false
  return el.getClientRects().length > 0
}

/** Tabbable descendants of `root` in DOM order (no positive tabindex is used, so DOM order is the Tab order). */
export function focusableWithin(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  return Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)).filter(el => el.tabIndex !== -1 && isVisible(el))
}

/**
 * Where Tab / Shift+Tab should land. `null` = let the browser move focus (it stays inside the dialog);
 * 'container' = nothing tabbable, keep focus on the dialog itself. Button-heavy
 * pickers can explicitly cycle through every stop: WebKit's default Tab order
 * can skip all buttons after the last text field and leave the dialog.
 */
export function wrapFocusTarget(items, active, shift, cycle = false) {
  if (!items || items.length === 0) return 'container'
  const first = items[0]
  const last = items[items.length - 1]
  const idx = items.indexOf(active)
  if (idx === -1) return shift ? last : first
  if (shift && idx === 0) return last
  if (!shift && idx === items.length - 1) return first
  return cycle ? items[idx + (shift ? -1 : 1)] : null
}

/**
 * First control to focus when a dialog opens: an explicit [data-autofocus] / [autofocus] wins, then the first field
 * inside the body (form controls before the header's close button), then any tabbable element, then the container.
 */
export function initialFocusTarget(root, bodySelector = '.ic-modal-body') {
  if (!root || typeof root.querySelector !== 'function') return null
  const explicit = root.querySelector('[data-autofocus]:not([disabled]),[autofocus]:not([disabled])')
  if (explicit && isVisible(explicit)) return explicit
  const body = bodySelector ? root.querySelector(bodySelector) : null
  const inBody = focusableWithin(body)
  if (inBody.length) return inBody[0]
  const any = focusableWithin(root)
  return any[0] || root
}

// Topmost-dialog stack shared by every useDialogFocus() user.
const dialogStack = []

/** Registers an open dialog; returns the function that unregisters it (safe to call out of order). */
export function pushDialog(token) {
  dialogStack.push(token)
  return () => {
    const i = dialogStack.lastIndexOf(token)
    if (i !== -1) dialogStack.splice(i, 1)
  }
}

export function isTopDialog(token) {
  return dialogStack.length > 0 && dialogStack[dialogStack.length - 1] === token
}

export function dialogDepth() {
  return dialogStack.length
}

/**
 * Should closing a dialog hand focus back to the element that opened it? Only when focus would otherwise be lost
 * (it sits on <body>, or still inside the closing dialog — which turns `inert` during its exit animation), the
 * trigger can still take focus, and — for a non-modal popover — the dialog was not dismissed by a pointer press
 * outside it (that press already chose where the user is going).
 */
export function shouldRestoreFocus({ trigger, active, root, body, modal = true, pointerOutside = false }) {
  if (!trigger || trigger === body || trigger.isConnected === false || typeof trigger.focus !== 'function') return false
  if (root && typeof root.contains === 'function' && root.contains(trigger)) return false
  if (typeof trigger.closest === 'function' && trigger.closest('[inert]')) return false
  if (!modal && pointerOutside) return false
  return !active || active === body || Boolean(root && typeof root.contains === 'function' && root.contains(active))
}
