// Display scale of the desktop interface (no JSX, so node --test and build.mjs can import it).
//
// Zooming out in the browser shrinks everything, pictures included: at 80% a screenshot is drawn with fewer pixels than it
// has. This setting shrinks the interface alone. The browser stays at 100%, app.css scales type, spacing and controls by
// --ui-scale, and pictures keep their size. It belongs to this browser on this device, and a phone layout ignores it.
import { t as translate } from './i18n/index.js'

export const UI_SCALE_STORAGE_KEY = 'infinite-code:ui-scale'
/** Shows one page load at another scale and stores nothing: `?uiScale=80`. */
export const UI_SCALE_PARAM = 'uiScale'
export const UI_SCALE_DEFAULT = 100
export const UI_SCALE_MIN = 75
export const UI_SCALE_MAX = 125
export const UI_SCALE_STEP = 5

export const UI_SCALE_PRESETS = [
  { value: 80, get label() { return translate('uiScale.dense') } },
  { value: 90, get label() { return translate('uiScale.compact') } },
  { value: 100, get label() { return translate('uiScale.standard') } },
  { value: 110, get label() { return translate('uiScale.comfortable') } },
]

/** The nearest scale on offer, in whole percent. Anything that is not a number is the default. */
export function normalizeUiScale(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) return UI_SCALE_DEFAULT
  return Math.max(UI_SCALE_MIN, Math.min(UI_SCALE_MAX, Math.round(n / UI_SCALE_STEP) * UI_SCALE_STEP))
}

/** The scale an address asks for, or null. Unlike a stored value it has to be exact: a mistyped one changes nothing. */
export function uiScaleFromSearch(search) {
  const raw = new URLSearchParams(search || '').get(UI_SCALE_PARAM) || ''
  return /^[1-9]\d{1,2}$/.test(raw) && normalizeUiScale(raw) === Number(raw) ? Number(raw) : null
}

export function readUiScale({ storage, search } = {}) {
  try {
    const asked = uiScaleFromSearch(search ?? window.location.search)
    if (asked !== null) return asked
    return normalizeUiScale((storage || window.localStorage).getItem(UI_SCALE_STORAGE_KEY))
  } catch {
    return UI_SCALE_DEFAULT
  }
}

/** Puts a scale on the page, the way the first-paint script in build.mjs does. */
export function showUiScale(value, { root } = {}) {
  const scale = normalizeUiScale(value)
  const el = root || document.documentElement
  el.dataset.uiScale = String(scale)
  el.style.setProperty('--ui-scale-pref', String(scale / 100))
  return scale
}

/** Stores a chosen scale and shows it. The default leaves nothing behind. */
export function applyUiScale(value, { root, storage } = {}) {
  const scale = normalizeUiScale(value)
  try {
    const store = storage || window.localStorage
    if (scale === UI_SCALE_DEFAULT) store.removeItem(UI_SCALE_STORAGE_KEY)
    else store.setItem(UI_SCALE_STORAGE_KEY, String(scale))
  } catch {
    // Storage blocked: the scale still applies to this page view.
  }
  return showUiScale(scale, { root })
}

/** The room a text of `length` px at 100% needs on the page as it is now, for the few menus that are placed from JavaScript. */
export function uiPx(length) {
  const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')) || 1
  return Math.round(length * Math.max(scale, 11 / 12)) // --ui-scale-type in app.css
}
