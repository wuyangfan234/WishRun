import { SIDEBAR_WIDTH_MIN } from './pane-resize.js'

// The ten visual stops are workspace, new, projects, topics and six navigation rows.
// A section shares a stop across its dynamic list, so loading more topics never delays Settings.
export const SIDEBAR_STYLES = ['ease', 'cascade', 'scrub']
const STYLE_KEY = 'infinite-code:sidebar-motion'
export function readSidebarStyle() {
  try {
    const value = window.localStorage.getItem(STYLE_KEY)
    if (SIDEBAR_STYLES.includes(value)) return value
  } catch { /* storage unavailable */ }
  return 'cascade'
}

export function writeSidebarStyle(style) {
  try {
    window.localStorage.setItem(STYLE_KEY, style)
  } catch { /* page-local selection still works */ }
}

const unit = v => Math.max(0, Math.min(1, v))
const mix = (a, b, t) => a + (b - a) * t
const out = t => 1 - (1 - unit(t)) ** 3
const smooth = t => t * t * (3 - 2 * t)
const cascade = (p, i) => unit(p * 2.2 - i * 0.133)
const rows = fn => Array.from({ length: 10 }, (_, i) => fn(i))

// cubic-bezier(x1, 0, x2, 1), fitted to the panel edge in the clip.
function curve(time, x1, x2) {
  if (time <= 0 || time >= 1) return unit(time)
  let low = 0, high = 1
  for (let i = 0; i < 12; i++) {
    const t = (low + high) / 2
    const x = 3 * t * (1 - t) * mix(x1, x2, t) + t ** 3
    if (x < time) low = t
    else high = t
  }
  return smooth((low + high) / 2)
}

// Only freeze the navigation rows below their minimum. The outer edge is shared with
// the workspace, including while the button is held. A row value of 1 means hidden.
export function dragFrame(pointer, style, { expanded = false } = {}) {
  const inner = expanded ? Math.max(SIDEBAR_WIDTH_MIN, pointer) : pointer
  const p = unit((SIDEBAR_WIDTH_MIN - pointer) / 70)
  const fade = style === 'ease' ? out(p) : p
  return { width: pointer, inner, hidden: rows(i => style === 'cascade' ? cascade(p, i) : fade) }
}

// Sample from the last painted frame, including partial rows when the direction reverses.
// The button has its own clock. Cascade gives the labels a head start before the edge accelerates.
export function sidebarFrame(from, target, ms, style, { reduced = false, release = false, detach = false } = {}) {
  const closing = target < SIDEBAR_WIDTH_MIN
  const duration = reduced ? 100 : release ? 180 : closing ? 400 : style === 'cascade' ? 450 : 400
  const t = unit(ms / duration)
  let progress
  if (reduced) progress = 1
  else if (release) progress = out(t)
  else if (style === 'cascade') progress = closing ? curve((ms - 150) / 250, 0.42, 0.92) : curve(ms / 300, 0.28, 0.48)
  else if (style === 'scrub') progress = 1 - (1 - t) ** 5
  else progress = curve(t, closing ? (detach ? 0.32 : 0.36) : 0.26, 0.14)
  const width = mix(from.width, target, progress)
  const inner = mix(from.inner, target, progress)
  const hidden = rows(i => {
    const start = from.hidden[i]
    if (reduced) return mix(start, Number(closing), t)
    if (release) return mix(start, Number(closing), progress)
    if (style === 'cascade') {
      return closing ? mix(start, 1, cascade(t, i)) : start * (1 - smooth(unit((ms - 35 * i) / 135)))
    }
    if (closing) return mix(start, 1, 1 - (1 - unit(ms / (detach ? 160 : 130))) ** 2)
    return start * (1 - unit((ms - (style === 'ease' ? 100 : 0)) / 100))
  })
  return { width, inner, hidden, done: t === 1 }
}
