import { t as translate } from './i18n/index.js'
// The first-paint script and React share the same default. Existing choices take precedence.
// Iris uses the base light/dark tokens. Each other palette has matching overrides in tokens.css.

export const PALETTE_STORAGE_KEY = 'infinite-code:palette'
export const DEFAULT_PALETTE = 'moon'

export const LEGACY_PALETTE_ALIASES = Object.freeze({
  pine: 'tide',
  oasis: 'tide',
  sage: 'tide',
  lime: 'tide',
  orange: 'clay',
  pink: 'clay',
  cyan: 'iris',
  carbon: 'iris',
})

// swatches = light-mode [--surface-base, --accent-block, --text-primary] of that palette (test-locked to tokens.css).
export const PALETTES = [
  { id: 'moon', get label() { return translate('theme.moon') }, get source() { return translate('brand.name') }, get note() { return translate('theme.silverInkTeal') }, swatches: ['#f6faf7', '#176349', '#172a21'] },
  { id: 'iris', get label() { return translate('theme.iris') }, source: 'Radix Colors', get note() { return translate('theme.slateIris') }, swatches: ['#fefcfe', '#8145b5', '#211f26'] },
  { id: 'clay', get label() { return translate('theme.clay') }, source: 'Radix Colors', get note() { return translate('theme.sandBrown') }, swatches: ['#fcf9f6', '#815e46', '#3e332e'] },
  { id: 'graphite', get label() { return translate('theme.graphite') }, source: 'Tailwind CSS', get note() { return translate('theme.zincMinimalGraphite') }, swatches: ['#f5f5f5', '#171717', '#262626'] },
  { id: 'tide', get label() { return translate('theme.tide') }, get source() { return translate('brand.name') }, get note() { return translate('theme.skyCharcoalBlue') }, swatches: ['#fffefb', '#00668c', '#1d1c1c'] },
]

const PALETTE_IDS = new Set(PALETTES.map(p => p.id))

export function normalizePalette(id) {
  if (PALETTE_IDS.has(id)) return id
  if (typeof id === 'string' && Object.hasOwn(LEGACY_PALETTE_ALIASES, id)) {
    return LEGACY_PALETTE_ALIASES[id]
  }
  return DEFAULT_PALETTE
}

export function readStoredPalette(storage) {
  try {
    const store = storage || window.localStorage
    return normalizePalette(store.getItem(PALETTE_STORAGE_KEY))
  } catch {
    return DEFAULT_PALETTE
  }
}

export function applyPalette(id, { root, storage } = {}) {
  const safe = normalizePalette(id)
  try {
    ;(storage || window.localStorage).setItem(PALETTE_STORAGE_KEY, safe)
  } catch {}
  try {
    const el = root || document.documentElement
    el.dataset.palette = safe
  } catch {}
  return safe
}
