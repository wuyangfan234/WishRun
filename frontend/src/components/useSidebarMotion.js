import { useLayoutEffect, useRef, useState } from 'react'
import { isReducedMotion } from '../lib/motion.js'
import {
  SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MIN, clampSidebarWidth, readSidebarWidth, sidebarWidthBounds, writeSidebarWidth,
} from '../lib/pane-resize.js'
import { SIDEBAR_RAIL_WIDTH } from '../lib/sidebar.js'
import { dragFrame, readSidebarStyle, sidebarFrame, writeSidebarStyle } from '../lib/sidebar-motion.js'

// Keep navigation labels at their measured width while the panel clips them. Its flex
// footprint always ends at the handle, so the workspace reflows without stretching text.
function bindLayers(body) {
  const side = body.querySelector('.ic-sidebar')
  const edge = body.querySelector('.ic-sidebar-resize')
  const boxes = [...side.querySelectorAll(':scope > :not(.ic-skip-link)')]
  const labels = [
    side.querySelector('.ic-sb-head-title'), side.querySelector('.ic-sb-top .ic-sb-label'),
    ...side.querySelectorAll('.ic-sb-section'), ...side.querySelectorAll('.ic-sb-foot .ic-sb-label'),
  ]
  const rail = side.querySelector('.ic-sb-railmid')
  const caret = side.querySelector('.ic-sb-new-caret')
  return {
    draw({ width, inner, hidden }, slide, { base = inner, fadeOnly = false } = {}) {
      const mode = fadeOnly ? 'fade' : 'move'
      if (body.dataset.sidebarMotion !== mode) body.dataset.sidebarMotion = mode
      // Scope the preview to the two consumers. App owns the persisted width on .ic-body.
      const size = fadeOnly ? '' : `${base}px`
      side.style.setProperty('--sidebar-w', size)
      edge.style.setProperty('--sidebar-w', size)
      const scale = !fadeOnly && width !== base
      // Trim both the flex slot and the button surfaces. The lists keep their
      // measured width, while a rounded button never runs under the divider.
      side.style.setProperty('--sidebar-trim', scale ? `${base - width}px` : '')
      side.style.transform = scale ? `scaleX(${width / base})` : ''
      for (const box of boxes) box.style.transform = scale ? `scaleX(${base / width})` : ''
      edge.style.transform = scale ? `translateX(${width - base}px)` : ''
      for (const [i, label] of labels.entries()) {
        const q = hidden[Math.min(i, 9)]
        // The list and its two icon buttons share the same pixels. Hand the
        // last eighth of their fade to the icons instead of overprinting them.
        const list = i === 2 || i === 3
        label.style.opacity = list ? Math.max(0, 1 - q / 0.875) : 1 - q
        const x = slide ? `translateX(${-10 * q}px)` : ''
        if (list) label.style.setProperty('--label-shift', x)
        else label.style.transform = x
      }
      rail.style.opacity = Math.max(0, Math.min(hidden[2], hidden[3]) * 8 - 7)
      caret.style.opacity = 0.75 * (1 - hidden[1])
    },
    clear() {
      delete body.dataset.sidebarMotion
      side.style.removeProperty('--sidebar-w')
      edge.style.removeProperty('--sidebar-w')
      side.style.removeProperty('--sidebar-trim')
      for (const node of [side, edge, ...boxes, ...labels, rail, caret]) {
        node.style.removeProperty('transform')
        node.style.removeProperty('opacity')
        node.style.removeProperty('--label-shift')
      }
    },
  }
}

/** `scale` is the display scale (lib/ui-scale.js): the rail and a sidebar that was never dragged follow it. */
export default function useSidebarMotion(bodyRef, isMobile, rail, onRail, scale = 1) {
  const railWidth = SIDEBAR_RAIL_WIDTH * scale
  const defaultWidth = SIDEBAR_WIDTH_DEFAULT * scale
  const [pref, setPref] = useState(readSidebarWidth)
  const [style, setStyle] = useState(readSidebarStyle)
  const active = useRef(null)
  const gesture = useRef(null)
  const expanded = () => clampSidebarWidth(pref ?? defaultWidth, window.innerWidth)
  const width = () => rail ? railWidth : expanded()

  function clear() {
    const run = active.current
    if (!run) return
    cancelAnimationFrame(run.raf)
    run.layers.clear()
    active.current = null
  }

  useLayoutEffect(() => {
    const cancel = () => {
      gesture.current = null
      clear()
    }
    window.addEventListener('resize', cancel)
    return () => {
      window.removeEventListener('resize', cancel)
      cancel()
    }
  }, [isMobile])

  function takeOver() {
    if (!active.current) {
      active.current = {
        layers: bindLayers(bodyRef.current),
        frame: dragFrame(width(), style),
        rail,
      }
    }
    cancelAnimationFrame(active.current.raf)
    return active.current
  }

  function paint(run, frame, reduced, layout) {
    run.frame = frame
    run.layers.draw(frame, !reduced && style === 'cascade', layout)
  }

  function animate(next, options) {
    const run = takeOver()
    const from = run.frame
    const target = next ? railWidth : expanded()
    const reduced = isReducedMotion()
    const layout = { base: options?.release || options?.detach ? from.inner : expanded(), fadeOnly: reduced }
    const start = performance.now()
    run.rail = next
    onRail(next)
    function tick(now) {
      const frame = sidebarFrame(from, target, Math.max(0, now - start), style, { ...options, reduced })
      if (frame.done) return clear()
      paint(run, frame, reduced, layout)
      run.raf = requestAnimationFrame(tick)
    }
    tick(start)
  }

  function resize(next) {
    gesture.current = null
    clear()
    onRail(false)
    setPref(writeSidebarWidth(next))
  }

  function toggle() {
    gesture.current = null
    animate(!(active.current?.rail ?? rail))
  }

  function preview(w, { initial } = {}) {
    if (initial) {
      gesture.current = { expanded: w >= SIDEBAR_WIDTH_MIN, interrupted: active.current && takeOver().frame }
      return
    }
    const drag = gesture.current
    if (!drag) return
    // Pulling the rail past the minimum locks only the rows' minimum width.
    if (w >= SIDEBAR_WIDTH_MIN) drag.expanded = true
    const run = takeOver()
    const frame = dragFrame(w, style, { expanded: drag.expanded })
    const reduced = isReducedMotion()
    if (!drag.interrupted) return paint(run, frame, reduced)
    // The button can still be hiding labels above 160px. Keep the edge under the pointer
    // immediately and blend the current labels back onto the drag curve.
    drag.started ??= performance.now()
    function resume(now) {
      const t = Math.max(0, (now - drag.started) / 100)
      if (t >= 1) {
        drag.interrupted = null
        return paint(run, frame, reduced)
      }
      const blend = (to, from) => to * t + from * (1 - t)
      const hidden = frame.hidden.map((q, i) => blend(q, drag.interrupted.hidden[i]))
      paint(run, { ...frame, hidden }, reduced)
      run.raf = requestAnimationFrame(resume)
    }
    resume(performance.now())
  }

  return {
    width: !isMobile && pref != null ? clampSidebarWidth(pref) : null,
    toggle,
    settings: {
      style,
      isDefault: !rail && (pref == null || pref === Math.round(defaultWidth)),
      select(value) {
        setStyle(value)
        writeSidebarStyle(value)
      },
      reset: () => resize(null),
    },
    handle: {
      valueNow: width(),
      valueMin: railWidth,
      valueMax: sidebarWidthBounds(window.innerWidth).max,
      getStart: () => active.current?.frame.width ?? width(),
      clamp: w => Math.max(railWidth, Math.min(w, sidebarWidthBounds(window.innerWidth).max)),
      onPreview: preview,
      onCommit(w) {
        const drag = gesture.current
        gesture.current = null
        if (!drag) return
        if (w < SIDEBAR_WIDTH_MIN) animate(true, style === 'ease' ? { detach: true } : { release: true })
        else resize(clampSidebarWidth(w, window.innerWidth))
      },
      onCancel() {
        if (gesture.current && active.current) animate(active.current.rail)
        gesture.current = null
      },
      onStep(delta) {
        if (rail) {
          if (delta > 0) animate(false)
        } else if (width() + delta < SIDEBAR_WIDTH_MIN) animate(true)
        else resize(clampSidebarWidth(width() + delta, window.innerWidth))
      },
      onReset: () => resize(null),
    },
  }
}
