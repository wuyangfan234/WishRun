// #38 Sidebar shape helpers (no JSX, so node --test can import them).
// Geometry mirrors the legacy plugin: 252px expanded sidebar, 68px icon rail. Every row keeps its icon on the
// same x in both states: 16px aside padding + 10px row padding = 26px from the aside's left edge.

export const SIDEBAR_WIDTH = 252
export const SIDEBAR_RAIL_WIDTH = 68
export const SIDEBAR_PAD_LEFT = 16
export const SIDEBAR_ROW_PAD = 10
export const SIDEBAR_ICON_X = SIDEBAR_PAD_LEFT + SIDEBAR_ROW_PAD
export const SIDEBAR_ROW_HEIGHT = 32

export const SIDEBAR_RAIL_STORAGE_KEY = 'infinite-code:sidebar-rail'
export const SIDEBAR_PROJECTS_COLLAPSED_KEY = 'infinite-code:sidebar-projects-collapsed'

function storage(store) {
  if (store) return store
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

/** Folded state survives reloads. Anything other than the literal '1' means expanded. */
export function readSidebarRail(store) {
  try {
    return storage(store)?.getItem(SIDEBAR_RAIL_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function writeSidebarRail(rail, store) {
  try {
    storage(store)?.setItem(SIDEBAR_RAIL_STORAGE_KEY, rail ? '1' : '0')
  } catch {
    // Private mode / quota: the toggle still works for this page view.
  }
}

/** Desktop projects section collapse state survives reloads. Anything other than literal '1' means expanded. */
export function readSidebarProjectsCollapsed(store) {
  try {
    return storage(store)?.getItem(SIDEBAR_PROJECTS_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeSidebarProjectsCollapsed(collapsed, store) {
  try {
    storage(store)?.setItem(SIDEBAR_PROJECTS_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {
    // Private mode / quota: the toggle still works for this page view.
  }
}

/**
 * Place a rail tooltip / flyout to the right of the aside (never over the rail itself),
 * vertically aligned to the trigger and clamped inside the viewport.
 */
export function railFlyoutPosition(asideRect, triggerRect, viewportHeight, { gap = 8, height = 0, margin = 8, align = 'center' } = {}) {
  const left = Math.round((asideRect?.right ?? SIDEBAR_RAIL_WIDTH) + gap)
  const tTop = triggerRect?.top ?? 0
  const tHeight = triggerRect?.height ?? 0
  let top = align === 'center' ? tTop + tHeight / 2 - height / 2 : tTop
  const vh = Number.isFinite(viewportHeight) ? viewportHeight : Infinity
  if (top + height > vh - margin) top = vh - margin - height
  if (top < margin) top = margin
  return { left, top: Math.round(top) }
}
