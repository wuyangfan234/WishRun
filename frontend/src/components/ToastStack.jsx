// #464 The messages in the corner of the page: how they come, how they leave and how the others close the gap.
import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { isReducedMotion } from '../lib/motion.js'

export const TOAST_MS = 4200
const MAX_TOASTS = 5
const EXIT = 'ic-toast-exit'
/** `--motion-exit` plus slack. Only for a page that is not drawn, where `animationend` does not come. */
const EXIT_END_MS = 200
/** `--motion-normal` and `--ease-standard`: the others move into the gap. */
const CLOSE_GAP = Object.freeze({ id: 'ic-toast-shift', duration: 200, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', composite: 'add' })

/** Tells apart the toasts of one millisecond. */
let toastSeq = 0

const leave = (toasts, which) => (toasts.some(t => !t.leaving && which(t))
  ? toasts.map(t => (!t.leaving && which(t) ? { ...t, leaving: true } : t))
  : toasts)

/**
 * `dismiss(id or predicate)` is the only way out, for the close button, the clock and the app alike. It marks the toast;
 * ToastStack plays the exit and then calls `drop`.
 */
export function useToasts(phone = false) {
  const [toasts, setToasts] = useState([])
  const dismiss = useCallback(which => setToasts(prev => leave(prev, typeof which === 'function' ? which : t => t.id === which)), [])
  const drop = useCallback(id => setToasts(prev => prev.filter(t => t.id !== id)), [])
  // Keep notify stable for live subscriptions. A desktop stack can also become a phone stack on rotation.
  const phoneRef = useRef(phone)
  useLayoutEffect(() => {
    if (phone && !phoneRef.current) {
      const latest = toasts.findLast(t => !t.leaving)
      dismiss(t => t !== latest)
    }
    phoneRef.current = phone
  }, [phone, toasts, dismiss])
  const notify = useCallback((message, tone = 'info', event) => {
    const id = `${Date.now()}-${++toastSeq}`
    const questionId = event?.gate === 'question' ? event.todoId : ''
    // A toast about a failed topic, a gate or a decision carries its event, so 「Open」 leads to the topic or the card.
    const openEvent = (event?.kind === 'topic-error' && event.topicId) || event?.gate || event?.cardId || event?.kind === 'failed' ? event : null
    if (phoneRef.current) dismiss(() => true)
    setToasts(prev => {
      const live = prev.filter(t => !t.leaving)
      const tooMany = live.slice(0, Math.max(0, live.length - MAX_TOASTS + 1))
      return [...leave(prev, t => tooMany.includes(t)), { id, message, tone, questionId, openEvent }]
    })
  }, [dismiss])
  return { toasts, notify, dismiss, drop }
}

function Toast({ toast: t, onDismiss, onGone, onOpen }) {
  const { id, leaving = false } = t
  const ref = useRef(null)
  const seen = useRef(false)

  // One timer per toast, for the phase it is in. A toast closed by hand takes its clock with it.
  useEffect(() => {
    const timer = setTimeout(() => (leaving ? onGone : onDismiss)(id), leaving ? EXIT_END_MS : TOAST_MS)
    return () => clearTimeout(timer)
  }, [id, leaving, onDismiss, onGone])

  // No exit to wait for: reduced motion, a toast the open desk keeps hidden, or one of a burst that was never drawn.
  useLayoutEffect(() => {
    if (!leaving) seen.current = true
    else if (!seen.current || !ref.current.getAnimations().some(a => a.animationName === EXIT)) onGone(id)
  }, [id, leaving, onGone])

  return (
    <div
      ref={ref}
      className={`ic-toast ${t.tone}${leaving ? ' is-leaving' : ''}`}
      inert={leaving ? true : undefined}
      aria-hidden={leaving ? 'true' : undefined}
      onAnimationEnd={e => { if (e.target === e.currentTarget && e.animationName === EXIT) onGone(id) }}
    >
      <span className="ic-toast-text" title={typeof t.message === 'string' ? t.message : undefined}>{t.message}</span>
      {t.openEvent && (
        <button
          type="button"
          className="ic-btn sm ghost ic-toast-open"
          data-testid={t.openEvent.kind === 'topic-error' ? 'toast-open-topic' : 'toast-open-card'}
          onClick={() => {
            onDismiss(id)
            onOpen(t.openEvent)
          }}
        >
          {translate('topicLocator.appToastOpen')}
        </button>
      )}
      <button type="button" className="ic-btn icon sm ghost" onClick={() => onDismiss(id)} aria-label={translate('app.dismissNotification')}>
        <X size={13} />
      </button>
    </div>
  )
}

/** The live region stays on the page while it is empty: a screen reader misses a region that arrives with its text. */
export default function ToastStack({ toasts, phone = false, deskOpen = false, onDismiss, onDrop, onOpen }) {
  const ref = useRef(null)
  const beforeRef = useRef(null)

  // The page can change or gain a banner while the same toast is still up. The desk measures its own header.
  useLayoutEffect(() => {
    if (!phone || deskOpen || !toasts.length) return
    const stack = ref.current
    const shell = stack.closest('.ic-shell')
    const heads = shell.querySelectorAll('.ic-topbar, .ic-chat-header, .ic-quota-pause, .ic-quota-strip, .ic-board-pane > .ic-subtabs, .ic-lane-switch, .ic-modal:has(#ic-card-kind) > .ic-modal-head, .ic-settings-nav-dock, .ic-adv-nav')
    const advanced = shell.querySelector('.ic-adv-scroll')
    const place = () => {
      const origin = shell.getBoundingClientRect().top
      const end = Math.ceil(Math.max(0, ...Array.from(heads, el => el.getBoundingClientRect().bottom - origin)))
      const value = `${end}px`
      if (stack.style.getPropertyValue('--phone-head-end') !== value) stack.style.setProperty('--phone-head-end', value)
      // Only animate the return from the desk when it cannot cross the header.
      if (stack.getBoundingClientRect().top < origin + end) {
        for (const a of stack.getAnimations()) if (a.transitionProperty === 'top') a.finish()
      }
    }
    place()
    const sizes = new ResizeObserver(place)
    for (const el of heads) sizes.observe(el)
    // The advanced section links scroll up to the top before sticking there.
    advanced?.addEventListener('scroll', place, { passive: true })
    return () => {
      sizes.disconnect()
      advanced?.removeEventListener('scroll', place)
    }
  })

  const handleGone = useCallback(id => {
    beforeRef.current = new Map([...ref.current.children].map(el => [el, el.getBoundingClientRect()]))
    onDrop(id)
  }, [onDrop])

  // Where a toast stood before the other one went, it starts from. A second gap takes over from wherever it is by then.
  useLayoutEffect(() => {
    const before = beforeRef.current
    beforeRef.current = null
    if (!before || isReducedMotion()) return
    for (const el of ref.current.children) {
      const from = before.get(el)
      for (const a of el.getAnimations()) if (a.id === CLOSE_GAP.id) a.cancel()
      const to = el.getBoundingClientRect()
      if (!from?.height || !to.height || Math.abs(from.top - to.top) < 1) continue
      el.animate([{ transform: `translateY(${from.top - to.top}px)` }, { transform: 'translateY(0)' }], CLOSE_GAP)
    }
  }, [toasts])

  return (
    <div ref={ref} className="ic-toasts" data-desk-open={deskOpen || undefined} role="status" aria-live="polite">
      {toasts.map(t => <Toast key={t.id} toast={t} onDismiss={onDismiss} onGone={handleGone} onOpen={onOpen} />)}
    </div>
  )
}
