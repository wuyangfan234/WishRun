// @tier unit
// Orbital Saturn BrandMark (方案 A · 星环母星): verify planet ink (`--illust-ink`) and orbital ring / moon
// (`--brand-core`) contrast against `--brand-plate` across every palette × light/dark cell in tokens.css.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { effectiveTokens, parseTokens, toRgb } from './helpers/k49-palette-contrast.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

const lum = rgb => {
  const [r, g, b] = rgb.map(c => c / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)

function resolve(tokens, name, seen = new Set()) {
  assert.ok(!seen.has(name), `var() cycle at --${name}`)
  const nextSeen = new Set([...seen, name])
  const v = tokens[name]
  assert.ok(v !== undefined, `--${name} is not defined`)
  const m = v.match(/^var\(\s*--([a-z0-9-]+)\s*\)$/i)
  if (m) return resolve(tokens, m[1], nextSeen)
  return v
}

function resolveRgb(tokens, expr, seen = new Set()) {
  const s = String(expr || '').trim()
  const v = s.match(/^var\(\s*--([a-z0-9-]+)\s*\)$/i)
  if (v) {
    assert.ok(!seen.has(v[1]), `var() cycle at --${v[1]}`)
    const raw = tokens[v[1]]
    assert.ok(raw !== undefined, `--${v[1]} is not defined`)
    return resolveRgb(tokens, raw, new Set([...seen, v[1]]))
  }
  const mix = s.match(/^color-mix\(\s*in\s+srgb\s*,\s*(var\(--[a-z0-9-]+\))\s+(\d+(?:\.\d+)?)%\s*,\s*(var\(--[a-z0-9-]+\))\s*\)$/i)
  if (mix) {
    const w = Number(mix[2]) / 100
    assert.ok(w >= 0 && w <= 1, `out-of-range color-mix weight in ${s}`)
    const a = resolveRgb(tokens, mix[1], seen)
    const b = resolveRgb(tokens, mix[3], seen)
    return a.map((ch, idx) => Math.round(ch * w + b[idx] * (1 - w)))
  }
  return toRgb(s).rgb
}

export function brandTokens(jsx) {
  const start = jsx.indexOf('export function BrandMark')
  const end = jsx.indexOf('export function', start + 1)
  const body = jsx.slice(start, end < 0 ? undefined : end)
  const colour = body.slice(body.lastIndexOf('return ('))
  const plate = colour.match(/<rect[\s\S]*?fill="var\(--([a-z0-9-]+)\)"/)
  const ink = colour.match(/<circle[\s\S]*?r="13\.4"[\s\S]*?stroke="var\(--([a-z0-9-]+)\)"/)
  const core = colour.match(/<path d=\{SATURN_RING_FRONT\} stroke="var\(--([a-z0-9-]+)\)" strokeWidth=\{ringWidth\}/)
  assert.ok(plate && ink && core, 'colour variant paints plate, planet rim ink, and orbital ring through CSS variables')
  for (const tok of ['brand-planet-dark', 'brand-planet-mid', 'brand-planet-lit', 'brand-planet-spec']) {
    assert.ok(colour.includes(`var(--${tok})`), `BrandMark gradient uses --${tok}`)
  }
  return { plate: plate[1], ink: ink[1], core: core[1] }
}

const CSS = read('frontend/src/styles/tokens.css')
const JSX = read('frontend/src/components/BrandIllustrations.jsx')

test('Orbital Saturn BrandMark: planet ink >= 4.5:1 and orbital ring core >= 3.0:1 against plate across all palette × mode cells', () => {
  const { plate, ink, core } = brandTokens(JSX)
  assert.deepEqual({ plate, ink, core }, { plate: 'brand-plate', ink: 'illust-ink', core: 'brand-core' })
  const parsed = parseTokens(CSS)
  const failures = []
  for (const { id } of PALETTES) {
    for (const mode of ['light', 'dark']) {
      const t = effectiveTokens(parsed, id, mode)
      for (const tok of ['brand-planet-dark', 'brand-planet-mid', 'brand-planet-lit', 'brand-planet-spec']) {
        const rgb = resolveRgb(t, `var(--${tok})`)
        assert.equal(rgb.length, 3, `failed to resolve --${tok} for ${id}/${mode}`)
      }
      const p = toRgb(resolve(t, plate)).rgb
      const i = toRgb(resolve(t, ink)).rgb
      const c = toRgb(resolve(t, core)).rgb
      const spec = resolveRgb(t, 'var(--brand-planet-spec)')
      const dark = resolveRgb(t, 'var(--brand-planet-dark)')
      const inkRatio = Number(ratio(i, p).toFixed(2))
      const coreRatio = Number(ratio(c, p).toFixed(2))
      const limbRatio = Number(ratio(spec, dark).toFixed(2))
      if (inkRatio < 4.5) failures.push({ id, mode, pair: 'ink:plate', ratio: inkRatio })
      if (coreRatio < 3.0) failures.push({ id, mode, pair: 'core:plate', ratio: coreRatio })
      if (limbRatio < 4.5) failures.push({ id, mode, pair: 'planet-spec:planet-dark', ratio: limbRatio })
    }
  }
  assert.deepEqual(failures, [], `BrandMark contrast failures: ${JSON.stringify(failures)}`)
})

test('web/logo.svg and web/logo-mono.svg carry the Orbital Saturn tilted ring and moon geometry', () => {
  const colorSvg = read('web/logo.svg')
  const monoSvg = read('web/logo-mono.svg')
  assert.match(colorSvg, /M55\.5 32 A23\.5 7\.8 0 0 1 8\.5 32/)
  assert.match(colorSvg, /rotate\(-24 32 32\)/)
  assert.match(colorSvg, /<circle[^>]*cx="49\.5"[^>]*cy="20\.5"/)
  assert.match(monoSvg, /ic-logo-mono-cut/)
  assert.match(monoSvg, /M55\.5 32 A23\.5 7\.8 0 0 1 8\.5 32/)
  assert.match(monoSvg, /<circle[^>]*cx="50"[^>]*cy="20\.8"/)
})
