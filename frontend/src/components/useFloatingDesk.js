import { useLayoutEffect, useRef } from 'react'
import { isReducedMotion } from '../lib/motion.js'

// Change the reading surface only. The decision controls, keyboard focus and
// scroll container stay in place even when someone pages through cards quickly.
export function useDeskTurn(stageRef, cardId, phone, pane) {
  const last = useRef(null)
  useLayoutEffect(() => {
    const from = last.current
    last.current = cardId ? { cardId, pane, phone } : null
    const stage = stageRef.current
    if (!from || !cardId || !stage?.animate || phone !== from.phone || isReducedMotion()) return
    const slide = phone && pane !== from.pane
    if (!slide && (from.cardId === cardId || (phone && pane === 'list'))) return
    const entering = pane === 'detail'
    // Slide only the content inside the padding. Translating the full-width
    // sections would make the phone's scroll surface wider during the turn.
    const selector = !slide ? '.ic-deck-card-title, .ic-deck-card-sections'
      : entering ? '.ic-deck-card-title, .ic-deck-card-sections > *'
        : '.ic-deck-list > .ic-deck-group'
    const nodes = stage.querySelectorAll(selector)
    const offset = slide ? `translateX(${entering ? 6 : -5}px)` : 'translateY(5px)'
    const players = Array.from(nodes, (node, index) => node.animate([
      { transform: offset, opacity: .38 }, { transform: 'none', opacity: 1 },
    ], { duration: 205, easing: 'cubic-bezier(.22, 1, .36, 1)', delay: Math.min(index, 2) * 24, fill: 'backwards' }))
    return () => players.forEach(player => player.cancel())
  }, [cardId, phone, pane, stageRef])
}

// The stage is always centred by flex. Keep drag offsets separate from the
// entry/exit transform and re-clamp them if either the window or stage resizes.
export function useFloatingDesk(stageRef, mounted, phone) {
  const drag = useRef(null)
  const position = useRef({ x: 0, y: 0 })
  const moved = useRef(false)

  function place(x, y) {
    const el = stageRef.current
    if (!el) return
    const clamp = (value, room) => {
      const edge = Math.max(0, Math.floor(room / 2) - 10)
      return Math.round(Math.max(-edge, Math.min(edge, value)))
    }
    const host = el.parentElement
    x = clamp(x, host.clientWidth - el.offsetWidth)
    y = clamp(y, host.clientHeight - el.offsetHeight)
    position.current = { x, y }
    el.style.translate = x || y ? `${x}px ${y}px` : ''
  }

  useLayoutEffect(() => {
    if (!mounted || phone) return
    const el = stageRef.current
    const resize = () => place(position.current.x, position.current.y)
    const observer = new ResizeObserver(resize)
    observer.observe(el)
    observer.observe(el.parentElement)
    return () => {
      observer.disconnect()
      drag.current = null
      position.current = { x: 0, y: 0 }
      el.style.translate = ''
      delete el.dataset.dragging
    }
  }, [mounted, phone, stageRef])

  function end(event) {
    if (drag.current?.id !== event.pointerId) return
    drag.current = null
    delete stageRef.current.dataset.dragging
  }

  return {
    header: {
      onPointerDown(event) {
        if (phone || event.button !== 0 || !event.isPrimary || event.target.closest('button:not(.ic-deck-grip), [role="tablist"]')) return
        moved.current = false
        drag.current = { id: event.pointerId, startX: event.clientX, startY: event.clientY, ...position.current }
        const handle = event.target.closest('.ic-deck-grip') || event.currentTarget
        handle.setPointerCapture(event.pointerId)
      },
      onPointerMove(event) {
        const d = drag.current
        if (!d || d.id !== event.pointerId) return
        const dx = event.clientX - d.startX
        const dy = event.clientY - d.startY
        if (!moved.current && Math.hypot(dx, dy) < 3) return
        moved.current = true
        stageRef.current.dataset.dragging = 'true'
        place(d.x + dx, d.y + dy)
      },
      onPointerUp: end,
      onPointerCancel: end,
      onLostPointerCapture: end,
    },
    recenter: event => {
      if (!event.detail || !moved.current) place(0, 0)
    },
  }
}
