// Build step for the stylesheets (see build.mjs): lengths written in px follow the display scale.
//
// The source says `height: 32px`, the way it is at 100%, and the built stylesheet says `height: calc(32px*var(--ui-scale))`.
// A new rule, or a new file in styles/, needs nothing to take part. At 100% and on phones the factor is 1 and every length
// is what the source says. The sizes of tokens.css are scaled where app.css sets --ui-scale, not here.
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'

// Room around things, and their height: with the interface.
const SPACE = /^(?:(?:row-|column-)?gap|(?:padding|margin|scroll-margin)(?:-.+)?|(?:min-|max-)?height|top|right|bottom|left|inset|border-radius|transform|--(?!lane-|ic-drawer-w$).+)$/
// Room for a line of text, or for an icon beside it: with the type, which shrinks less than the rest.
const TYPE = /^(?:(?:min-|max-)?width|flex|flex-basis|grid-template(?:-columns|-rows)?|line-height)$/
/** Narrower than this it is a dot or a square button, and goes with its height. */
const TEXT_FROM = 48
/** A square up to this size is the place of an icon, unless it is laid over something else, like the knob of a switch. */
const ICON_TO = 18
/** Hairlines and the bars that mark an active row stay as thin as they are. */
const HAIRLINE = 3
/** Room this small is as tight as it gets. An offset is not room: it keeps a thing in the middle of another. */
const SNUG = 2

/** Rules that keep their pixels, by a class in the selector. Every entry has to match a rule (test/ui-scale.test.mjs). */
export const UNSCALED = [
  // Pictures: a smaller interface must not draw them smaller.
  'ic-media-img', 'ic-att-grid', 'ic-att-thumb', 'ic-attach-thumb-btn', 'ic-deck-shot-img', 'ic-deck-slider-stage', 'ic-deck-slider-layer',
  'ic-deck-thumb-grid', 'ic-lightbox-frame', 'ic-lightbox-stage', 'ic-lightbox-img', 'ic-file-preview-drawer', 'ic-file-preview-frame', 'ic-file-preview-media-stage', 'ic-att-preview',
  // The windows that show them get no smaller either.
  'ic-deck-stage',
  // Panes a person drags, and lanes: JavaScript has the same numbers (board-view.js, pane-resize.js).
  'ic-workbench', 'ic-split-handle', 'ic-pane-resize', 'ic-sidebar-resize', 'ic-composer-resize', 'ic-drawer', 'ic-kanban-rail',
]
const unscaled = new RegExp(`\\.(?:${UNSCALED.join('|')})(?![\\w-])[^\\s>+~]*$`)

/** Phones have no display scale, and frames of an animation are relative to where things already are. */
const SKIPPED_BLOCK = /^@(?:keyframes|media[^{]*\(max-width:\s*(?:[1-7]\d\d|8[0-5]\d|860)px\))/

const px = (value, factor) => value.replace(/(?<![\w.-])(-?)(\d*\.?\d+)px\b/g, (whole, sign, digits) => {
  const by = factor(Number(digits))
  return by ? `calc(${sign}${digits}px*var(${by}))` : whole
})

function scaleRule(selector, body) {
  if (selector.split(',').every(one => unscaled.test(one.trim()))) return body
  if (selector.includes('::-webkit-scrollbar')) return body // as wide as a pointer needs it
  const size = prop => new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([\\d.]+px)\\s*(?=;|$)`).exec(body)?.[1]
  const square = size('width') && size('width') === size('height')
  const icon = square && parseFloat(size('width')) <= ICON_TO && !/(?:^|[;\s])(?:top|right|bottom|left|inset)\s*:/.test(body)
  return body.replace(/([\w-]+)(\s*:\s*)([^;]+)/g, (whole, prop, colon, value) => {
    if (value.includes('--ui-scale')) return whole // the source has done it itself
    if (icon && /^(?:width|height)$/.test(prop)) return prop + colon + px(value, n => (n <= HAIRLINE ? '' : '--ui-scale-type'))
    const least = /height$/.test(prop) ? HAIRLINE : /^(?:padding|margin|.*gap$)/.test(prop) ? SNUG : 1
    if (SPACE.test(prop)) return prop + colon + px(value, n => (n > least ? '--ui-scale' : ''))
    if (TYPE.test(prop)) return prop + colon + px(value, n => (n <= HAIRLINE ? '' : prop === 'line-height' || (n >= TEXT_FROM && !square) ? '--ui-scale-type' : '--ui-scale'))
    return whole
  })
}

/** A stylesheet with its lengths tied to --ui-scale. Expects plain nested CSS without braces in strings, as ours are. */
export function scaleCss(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ''))
  const skipped = [] // one entry per open block
  return source.replace(/([^{};]*)\{(?:([^{}]*)\})?|\}/g, (whole, head, body) => {
    if (head === undefined) { skipped.pop(); return whole }
    const skip = Boolean(skipped.at(-1)) || SKIPPED_BLOCK.test(head.trim())
    if (body === undefined) { skipped.push(skip); return whole }
    return skip || head.trim().startsWith('@') ? whole : `${head}{${scaleRule(head.trim(), body)}}`
  })
}

/** Icons are drawings with a size in their attributes. :where() leaves every rule of the stylesheets stronger. */
export function drawingSizes() {
  const sizes = Array.from({ length: 137 }, (_, i) => i + 8)
  return sizes.map(n => {
    const size = `calc(${n}px*var(${n <= 24 ? '--ui-scale-type' : '--ui-scale'}))`
    return `:where(svg[viewBox][width="${n}"][height="${n}"]){width:${size};height:${size}}`
  }).join('\n')
}

/** esbuild plugin for build.mjs. */
export const uiScaleCss = {
  name: 'ui-scale-css',
  setup(build) {
    build.onLoad({ filter: /[\\/]styles[\\/][\w-]+\.css$/ }, async ({ path }) => {
      const file = basename(path)
      if (file === 'tokens.css') return undefined
      const css = scaleCss(await readFile(path, 'utf8'))
      return { contents: file === 'app.css' ? `${css}\n${drawingSizes()}` : css, loader: 'css' }
    })
  },
}
