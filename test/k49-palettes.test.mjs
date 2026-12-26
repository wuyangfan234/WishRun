// @tier unit
// Palette registry, paired light/dark override blocks, official-scale provenance, WCAG AA+ matrix (zero exemptions), swatch sync.
import { zhSource } from './helpers/zh-source.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_PALETTE,
  LEGACY_PALETTE_ALIASES,
  PALETTES,
  PALETTE_STORAGE_KEY,
  applyPalette,
  normalizePalette,
  readStoredPalette,
} from '../frontend/src/lib/theme.js'
import { CONTROL_PAIRS, LANE_BACKGROUNDS, LANE_TOKENS, PAIRS, accentMatrix, contrastMatrix, controlContrastMatrix, hoverMatrix, laneRingContrastMatrix, effectiveTokens, parseTokens, toRgb } from './helpers/k49-palette-contrast.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => zhSource(readFileSync(join(ROOT, rel), 'utf8'))

// Verbatim official scales (@radix-ui/colors@3.0.0, tailwindcss@3.4.17) proving color provenance.
const OFFICIAL = {
  slate: '#fcfcfd #f9f9fb #f0f0f3 #e8e8ec #e0e1e6 #d9d9e0 #cdced6 #b9bbc6 #8b8d98 #80838d #60646c #1c2024 #111113 #18191b #212225 #272a2d #2e3135 #363a3f #43484e #5a6169 #696e77 #777b84 #b0b4ba #edeef0',
  iris: '#fdfdff #f8f8ff #f0f1fe #e6e7ff #dadcff #cbcdff #b8baf8 #9b9ef0 #5b5bd6 #5151cd #5753c6 #272962 #13131e #171625 #202248 #262a65 #303374 #3d3e82 #4a4a95 #5958b1 #5b5bd6 #6e6ade #b1a9ff #e0dffe',
  sand: '#fdfdfc #f9f9f8 #f1f0ef #e9e8e6 #e2e1de #dad9d6 #cfceca #bcbbb5 #8d8d86 #82827c #63635e #21201c #111110 #191918 #222221 #2a2a28 #31312e #3b3a37 #494844 #62605b #6f6d66 #7c7b74 #b5b3ad #eeeeec',
  brown: '#fefdfc #fcf9f6 #f6eee7 #f0e4d9 #ebdaca #e4cdb7 #dcbc9f #cea37e #ad7f58 #a07553 #815e46 #3e332e #12110f #1c1816 #28211d #322922 #3e3128 #4d3c2f #614a39 #7c5f46 #ad7f58 #b88c67 #dbb594 #f2e1ca',
  zinc: '#fafafa #f4f4f5 #e4e4e7 #d4d4d8 #a1a1aa #71717a #52525b #3f3f46 #27272a #18181b #09090b',
  sage: '#fbfdfc #f7f9f8 #eef1f0 #e6e9e8 #dfe2e0 #d7dad9 #cbcfcd #b8bcba #868e8b #7c8481 #5f6563 #1a211e #101211 #171918 #202221 #272a29 #2e3130 #373b39 #444947 #5b625f #63706b #717d79 #adb5b2 #eceeed',
  jade: '#fbfefd #f4fbf7 #e6f7ed #d6f1e3 #c3e9d7 #acdec8 #8bceb6 #56ba9f #29a383 #26997b #208368 #1d3b31 #0d1512 #121c18 #0f2e22 #0b3b2c #114837 #1b5745 #246854 #2a7e68 #29a383 #27b08b #1fd8a4 #adf0d4',
}
const SOURCES = {
  iris: { source: 'Radix Colors', scales: ['slate', 'iris'] },
  clay: { source: 'Radix Colors', scales: ['sand', 'brown'] },
  graphite: { source: 'Tailwind CSS', scales: ['zinc'] },
}

const REQUIRED = [
  'surface-base', 'surface-canvas', 'surface-panel', 'surface-raised', 'surface-row', 'surface-control',
  'surface-control-hover', 'surface-code', 'surface-header-band',
  'accent-block', 'accent-block-hover', 'accent-block-active', 'accent-block-deep', 'accent-soft', 'accent-inset', 'accent-border',
  'text-primary', 'text-heading', 'text-accent', 'text-accent-large', 'text-secondary', 'text-muted', 'text-on-accent',
  'border-subtle', 'border-default', 'border-strong', 'border-empty',
  'action-primary', 'action-primary-hover', 'action-primary-text', 'action-secondary', 'action-secondary-hover',
  'status-current', 'status-current-bg', 'status-current-border', 'status-todo', 'status-todo-bg', 'status-todo-border',
  'illust-leaf', 'illust-deep', 'illust-cream', 'illust-ink', 'illust-tint',
  'scrim', 'focus-ring',
].sort()
const OPTIONAL = new Set(['brand-ink', 'mark-bg'])
const required = decls => Object.keys(decls).filter(k => !OPTIONAL.has(k)).sort()

const TOKENS = read('frontend/src/styles/tokens.css')

test('registry: 5 palettes, unique ids, default moon, legacy aliases + storage round-trip', () => {
  assert.equal(PALETTES.length, 5)
  assert.deepEqual(PALETTES.map(p => p.id), ['moon', 'iris', 'clay', 'graphite', 'tide'])
  assert.equal(new Set(PALETTES.map(p => p.id)).size, PALETTES.length)
  assert.equal(DEFAULT_PALETTE, 'moon')
  assert.equal(PALETTE_STORAGE_KEY, 'infinite-code:palette')
  for (const p of PALETTES) {
    assert.ok(p.label && p.source && p.note, `${p.id} has label/source/note`)
    assert.equal(p.swatches.length, 3)
    assert.equal(p.source, (p.id === 'moon' || p.id === 'tide') ? 'WishRun' : SOURCES[p.id].source)
  }
  assert.equal(normalizePalette('nope'), 'moon')
  assert.equal(normalizePalette(undefined), 'moon')
  assert.equal(normalizePalette('pine'), 'tide')
  assert.equal(normalizePalette('oasis'), 'tide')
  assert.equal(normalizePalette('orange'), 'clay')
  assert.equal(normalizePalette('carbon'), 'iris')
  assert.equal(LEGACY_PALETTE_ALIASES.pine, 'tide')
  assert.equal(LEGACY_PALETTE_ALIASES.oasis, 'tide')

  const mem = new Map()
  const storage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) }
  const root = { dataset: {} }
  assert.equal(readStoredPalette(storage), 'moon', 'never chose → moon')
  assert.equal(readStoredPalette({ getItem() { throw Error('blocked') } }), 'moon')
  for (const { id } of PALETTES) {
    applyPalette(id, { root, storage })
    assert.equal(readStoredPalette(storage), id)
    assert.equal(root.dataset.palette, id)
  }
  assert.equal(normalizePalette('iris'), 'iris', 'preserve an existing iris selection')
  assert.equal(applyPalette('clay', { root, storage }), 'clay')
  assert.equal(root.dataset.palette, 'clay')
  assert.equal(mem.get('infinite-code:palette'), 'clay')
  assert.equal(readStoredPalette(storage), 'clay', 'survives reload')
  applyPalette('pine', { root, storage })
  assert.equal(root.dataset.palette, 'tide', 'legacy pine maps smoothly to tide')
  applyPalette('oasis', { root, storage })
  assert.equal(root.dataset.palette, 'tide', 'legacy oasis maps smoothly to tide')
  applyPalette('<script>', { root, storage })
  assert.equal(root.dataset.palette, 'moon')
})

test('tokens.css: each palette other than the base iris has exactly one light and one dark block with the same required token set', () => {
  const parsed = parseTokens(TOKENS)
  assert.equal(parsed.baseLight.length, 1)
  assert.equal(parsed.baseDark.length, 1)
  assert.deepEqual(Object.keys(parsed.palettes).sort(), PALETTES.filter(p => p.id !== 'iris').map(p => p.id).sort())
  assert.equal(parsed.palettes.iris, undefined, 'iris lives in base :root blocks')
  const lastBase = Math.max(parsed.baseLight[0].index, parsed.baseDark[0].index)
  for (const [id, { light, dark }] of Object.entries(parsed.palettes)) {
    assert.ok(light && dark, `${id} must have both light and dark blocks`)
    assert.deepEqual(required(light.decls), REQUIRED, `${id} light overrides exactly the required color tokens`)
    assert.deepEqual(required(dark.decls), REQUIRED, `${id} dark overrides exactly the required color tokens`)
    assert.ok(dark.selector.includes(`:root[data-palette="${id}"][data-theme="dark"]`) && dark.selector.includes(`:root[data-palette="${id}"].dark`))
    assert.ok(light.index > lastBase && dark.index > light.index, `${id} blocks follow base blocks`)
    for (const k of REQUIRED) assert.ok(k in parsed.baseLight[0].decls, `--${k} exists in base theme`)
    for (const k of Object.keys(light.decls)) assert.doesNotMatch(k, /^(avatar|shadow|space|radius|font|fs|status-(warn|info|danger)|diff)/)
  }
})

test('provenance: every color in the Radix and Tailwind palettes is a verbatim step of its official scales', () => {
  const parsed = parseTokens(TOKENS)
  for (const [id, { scales }] of Object.entries(SOURCES)) {
    const allowed = new Set(scales.flatMap(s => OFFICIAL[s].split(' ')))
    const allowedRgb = new Set([...allowed].map(h => toRgb(h).rgb.join(',')))
    for (const mode of ['light', 'dark']) {
      const decls = id === 'iris'
        ? Object.fromEntries(REQUIRED.map(k => [k, effectiveTokens(parsed, id, mode)[k]]))
        : parsed.palettes[id][mode].decls
      for (const [k, v] of Object.entries(decls)) {
        const hexes = v.match(/#[0-9a-f]{6}\b/gi) || []
        const rgbas = [...v.matchAll(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/gi)].map(m => [m[1], m[2], m[3]].join(','))
        assert.ok(hexes.length + rgbas.length > 0, `${id} ${mode} --${k} has a color`)
        for (const h of hexes) assert.ok(allowed.has(h.toLowerCase()), `${id} ${mode} --${k} ${h} not in ${scales.join('+')}`)
        for (const c of rgbas) assert.ok(allowedRgb.has(c), `${id} ${mode} --${k} rgba(${c}) not in ${scales.join('+')}`)
      }
    }
  }
})

test('WCAG: 5 palettes x light/dark x key text pairs all >= 4.5:1 (zero exemptions)', () => {
  const rows = contrastMatrix(TOKENS)
  assert.equal(rows.length, PALETTES.length * 2 * PAIRS.length)
  const fails = rows.filter(r => r.ratio < 4.5)
  assert.deepEqual(fails, [], `contrast failures: ${JSON.stringify(fails)}`)
})

test('WCAG 1.4.11: all 5 palettes keep accent fill >= 3.0:1 against page base (zero exemptions)', () => {
  const rows = accentMatrix(TOKENS)
  assert.equal(rows.length, PALETTES.length * 2)
  const fails = rows.filter(r => r.ratio < 3)
  assert.deepEqual(fails, [], `accent fill too close to page: ${JSON.stringify(fails)}`)
})

test('WCAG hover: text on hovered accent and primary buttons >= 4.5:1 for all 5 palettes x light/dark', () => {
  const rows = hoverMatrix(TOKENS)
  assert.equal(rows.length, PALETTES.length * 2 * 2)
  const fails = rows.filter(r => r.ratio < 4.5)
  assert.deepEqual(fails, [], `hover contrast failures: ${JSON.stringify(fails)}`)
})

test('WCAG controls & hover surfaces: search pill, topbar badge, kbd & secondary buttons >= 4.5:1 across all 5 palettes x light/dark', () => {
  const rows = controlContrastMatrix(TOKENS)
  assert.equal(rows.length, PALETTES.length * 2 * CONTROL_PAIRS.length)
  const fails = rows.filter(r => r.ratio < 4.5)
  assert.deepEqual(fails, [], `control contrast failures: ${JSON.stringify(fails)}`)
})

test('WCAG 1.4.11 ProgressRing lanes: 5 palettes x light/dark x normal/selected tab backgrounds all >= 3.0:1 (+ negative control)', () => {
  const rows = laneRingContrastMatrix(TOKENS)
  assert.equal(rows.length, PALETTES.length * 2 * LANE_TOKENS.length * LANE_BACKGROUNDS.length)
  const fails = rows.filter(r => r.ratio < 3.0)
  assert.deepEqual(fails, [], `lane ring contrast failures: ${JSON.stringify(fails)}`)

  // Negative control: reverting --lane-active back to 50% drops graphite light selected tab below 3.0:1
  const degraded = TOKENS.replace(
    '--lane-active: color-mix(in srgb, var(--status-info) 54%, var(--status-info-border));',
    '--lane-active: color-mix(in srgb, var(--status-info) 50%, var(--status-info-border));',
  )
  assert.notEqual(degraded, TOKENS, 'negative control mutation applied')
  const degFails = laneRingContrastMatrix(degraded).filter(r => r.ratio < 3.0)
  assert.ok(degFails.some(r => r.id === 'graphite' && r.mode === 'light' && r.pair === 'lane-active/accent-soft'),
    `expected graphite light lane-active/accent-soft failure, got ${JSON.stringify(degFails)}`)
})

test('chrome surface separation: --surface-panel vs --surface-base >= 1.05:1 across all 10 cells', () => {
  const parsed = parseTokens(TOKENS)
  const lum = rgb => {
    const [r, g, b] = rgb.map(c => c / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const cr = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
  for (const { id } of PALETTES) {
    for (const mode of ['light', 'dark']) {
      const t = effectiveTokens(parsed, id, mode)
      const sep = Number(cr(toRgb(t['surface-panel']).rgb, toRgb(t['surface-base']).rgb).toFixed(2))
      assert.ok(sep >= 1.05, `${id} ${mode} sidebar/base separation ${sep} < 1.05`)
    }
  }
})

test('WCAG negative control: breaking one pair turns the matrix red', () => {
  const broken = TOKENS.replace(
    /(:root\[data-palette="clay"\] \{[^}]*--text-secondary:\s*)#[0-9a-f]{6}/i,
    '$1#dcbc9f',
  )
  assert.notEqual(broken, TOKENS, 'mutation applied')
  const fails = contrastMatrix(broken).filter(r => r.ratio < 4.5)
  assert.equal(fails.length, 1)
  assert.equal(fails[0].id, 'clay')
})

test('no pure white/black in tokens.css (except user-specified Tide dark text/ink #FFFFFF), app.css stays token-only', () => {
  const noComments = TOKENS.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(noComments, /#(?:000000|000)\b/i)
  assert.doesNotMatch(noComments, /rgba?\(\s*(?:255\s*,\s*255\s*,\s*255|0\s*,\s*0\s*,\s*0)\s*[,)]/)
  // Pure white is permitted ONLY on Tide dark's explicitly specified text/ink tokens (#FFFFFF);
  // every other palette and every surface/border/accent token stays strictly free of pure white.
  const TIDE_DARK_WHITE_ALLOW = new Set(['text-primary', 'text-heading', 'illust-ink'])
  const parsed = parseTokens(TOKENS)
  for (const block of parsed.blocks) {
    const isTideDark = /data-palette="tide"/.test(block.selector) && /data-theme="dark"|\.dark/.test(block.selector)
    for (const [k, v] of Object.entries(block.decls)) {
      if (/#(?:ffffff|fff)\b/i.test(v)) {
        assert.ok(isTideDark && TIDE_DARK_WHITE_ALLOW.has(k), `unexpected pure white on ${block.selector} --${k}: ${v}`)
      }
    }
  }
  const app = read('frontend/src/styles/app.css')
  assert.doesNotMatch(app, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(app, /\brgba?\s*\(/)
  assert.equal((TOKENS.match(/--avatar-bg-0:/g) || []).length, 2)
})

test('swatches in theme.js equal each palette light surface-base / accent-block / text-primary tokens', () => {
  const parsed = parseTokens(TOKENS)
  for (const p of PALETTES) {
    const t = effectiveTokens(parsed, p.id, 'light')
    assert.deepEqual(
      p.swatches.map(h => h.toLowerCase()),
      [t['surface-base'], t['accent-block'], t['text-primary']].map(h => h.toLowerCase()),
      `${p.id} preview swatches drift from tokens.css`,
    )
  }
})

test('first paint: index.html applies stored palette (with legacy alias fallback) before CSS; settings wires picker', () => {
  const html = read('web/dist/index.html')
  const ids = JSON.stringify(PALETTES.map(p => p.id))
  assert.ok(html.includes(`var palettes = ${ids};`), 'inline script carries the registry ids')
  assert.ok(html.includes(`var aliases = ${JSON.stringify(LEGACY_PALETTE_ALIASES)};`), 'inline script carries legacy aliases')
  assert.ok(html.includes('"infinite-code:palette"'))
  assert.ok(html.includes(`aliases[storedPalette] : "${DEFAULT_PALETTE}"`))
  assert.ok(html.includes(`document.documentElement.dataset.palette = "${DEFAULT_PALETTE}"`))
  assert.ok(html.indexOf('dataset.palette') < html.indexOf('/dist/app.css'), 'palette is set before stylesheet loads')
  const app = read('frontend/src/App.jsx')
  assert.match(app, /applyPalette\(readStoredPalette\(\)\)/)
  assert.match(app, /onChangePalette=\{handlePaletteChange\}/)
  const sv = read('frontend/src/components/SettingsView.jsx')
  assert.match(sv, /title="配色方案"/)
  assert.match(sv, /\$\{PALETTES\.length\} 套配色均支持明暗模式；切换明暗不会改变已选配色/)
  assert.doesNotMatch(sv, /\d+ 套配色均支持/)
  assert.match(sv, /data-testid=\{`palette-\$\{p\.id\}`\}/)
})
