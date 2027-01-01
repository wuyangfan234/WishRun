// Sizing rules of the image viewer (ImageLightbox). The picture is laid out at its real size instead of being painted
// with a transform, so the browser knows how far it reaches and every edge can be scrolled to.
//
// A zoom is either a factor of the fitted size (1 = fits the window) or ACTUAL: one image pixel per CSS pixel. ACTUAL is
// a state of its own, so that 1:1 stays 1:1 when the window changes size.
export const ACTUAL = 'actual'
const STEP = 0.25
const MIN = 0.5
const MAX = 3
/** Small SVGs are drawn at least this tall. They stay sharp at any size, unlike a small photo. */
export const SVG_MIN_HEIGHT = 220

/** Scale from the natural size to the fitted one. Only `minHeight` can raise it above 1. */
export function fitScale(natural, room, minHeight = 0) {
  const largest = Math.min(room.width / natural.width, room.height / natural.height)
  return Math.min(largest, Math.max(1, minHeight / natural.height))
}

/** The zoom as a factor of the fitted size, which is what the toolbar shows as a percentage. */
export const zoomFactor = (zoom, fit) => (zoom === ACTUAL ? 1 / fit : zoom)

/** 50% to 300%, and always as far as 1:1: a tall screenshot can need far more than 300% to become readable. */
export function clampZoom(factor, fit) {
  return Math.min(Math.max(MAX, 1 / fit), Math.max(Math.min(MIN, 1 / fit), factor))
}

/** One press of + (`direction` 1) or - (`direction` -1). */
export function stepZoom(zoom, fit, direction) {
  return clampZoom(+(zoomFactor(zoom, fit) + direction * STEP).toFixed(2), fit)
}

/** One wheel event. A mouse sends a few large steps and a trackpad pinch many small ones, so large ones are capped. */
export function wheelZoom(zoom, fit, { deltaY, deltaMode = 0 }) {
  const pixels = deltaMode === 2 ? deltaY * 800 : deltaMode === 1 ? deltaY * 16 : deltaY
  return clampZoom(zoomFactor(zoom, fit) * Math.exp(-Math.max(-25, Math.min(25, pixels)) / 100), fit)
}

/** Layout size in whole CSS pixels. */
export function imageSize(natural, fit, zoom) {
  const scale = zoom === ACTUAL ? 1 : fit * zoom
  return {
    width: Math.max(1, Math.round(natural.width * scale)),
    height: Math.max(1, Math.round(natural.height * scale)),
  }
}

/** Recognises SVG pictures by MIME type, URL or path metadata (attachments serve `/api/attachments/<id>` without `.svg`). */
export function isSvgSource(src = '', meta = '', mime = '') {
  const srcText = String(src || '')
  const metaText = String(meta || '')
  const mimeText = String(mime || '').trim()
  return /^image\/svg(?:\+xml)?(?:[;\s]|$)/i.test(mimeText)
    || /\.svg(?:[?#]|$)/i.test(srcText)
    || /\.svg(?:[?#]|$)/i.test(metaText)
    || srcText.includes('image/svg')
}

const PIXEL_DIMS = /^\d+\s*[×x]\s*\d+$/i

/** Toolbar metadata line: raster images include natural pixel dimensions once; SVGs drop pixel segments and keep file size/path. */
export function lightboxMetaLine({ natural = null, isSvg = false, metaText = '' } = {}) {
  const rawMeta = String(metaText || '').trim()
  if (isSvg) {
    return rawMeta
      .split(/\s*·\s*/)
      .map(part => part.trim())
      .filter(part => part && !PIXEL_DIMS.test(part))
      .join(' · ')
  }
  const pixels = natural ? `${natural.width}×${natural.height}` : ''
  return [pixels && !rawMeta.includes(pixels) ? pixels : '', rawMeta].filter(Boolean).join(' · ')
}
