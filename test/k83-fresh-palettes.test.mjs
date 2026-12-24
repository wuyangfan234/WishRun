// @tier unit
// Hue separation and dark-mode accent lift invariants across workbench palettes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { accentMatrix, contrastMatrix, effectiveTokens, hoverMatrix, parseTokens } from './helpers/k49-palette-contrast.mjs'
import { deltaE2000, hueDistance, hueTable } from './helpers/k83-hue.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TOKENS = readFileSync(join(ROOT, 'frontend/src/styles/tokens.css'), 'utf8')
const RADIX_CHROMATIC = ['iris', 'clay']

test('registry exposes the 5 palettes in curated order', () => {
  assert.deepEqual(
    PALETTES.map(p => [p.id, p.label, p.source]),
    [
      ['moon', '月青', 'WishRun'],
      ['iris', '星岚', 'Radix Colors'],
      ['clay', '素笺', 'Radix Colors'],
      ['graphite', '玄墨', 'Tailwind CSS'],
      ['tide', '晴蓝', 'WishRun'],
    ],
  )
})

test('hue separation: Radix chromatic accents stay >= 60° apart, and tide stays clearly distinct from moon', () => {
  const rows = hueTable(TOKENS)
  assert.equal(rows.length, PALETTES.length)
  const hue = Object.fromEntries(rows.map(r => [r.id, r.hue]))
  const accent = Object.fromEntries(rows.map(r => [r.id, r.accent]))
  for (let i = 0; i < RADIX_CHROMATIC.length; i++) {
    for (let j = i + 1; j < RADIX_CHROMATIC.length; j++) {
      const a = RADIX_CHROMATIC[i]
      const b = RADIX_CHROMATIC[j]
      const d = hueDistance(hue[a], hue[b])
      assert.ok(d >= 60, `${a} (${hue[a]}°) vs ${b} (${hue[b]}°) only ${d}° apart`)
    }
  }
  // Tide (晴蓝) replaced Pine (雾松) specifically to separate clearly from Moon (月青).
  const lightDist = hueDistance(hue.moon, hue.tide)
  assert.ok(lightDist >= 24, `moon (${hue.moon}°) vs tide (${hue.tide}°) light hue distance ${lightDist}° < 24°`)
  const darkRows = hueTable(TOKENS, 'dark')
  const darkHue = Object.fromEntries(darkRows.map(r => [r.id, r.hue]))
  const darkDist = hueDistance(darkHue.moon, darkHue.tide)
  assert.ok(darkDist >= 35, `moon (${darkHue.moon}°) vs tide (${darkHue.tide}°) dark hue distance ${darkDist}° < 35°`)
  const de = deltaE2000(accent.moon, accent.tide)
  assert.ok(de >= 18, `moon vs tide ΔE2000 ${de} too close`)
})

test('matrix sizes & zero exemptions: 60 text cells >= 4.5, 10 accent fills >= 3.0, 20 hover cells >= 4.5', () => {
  const text = contrastMatrix(TOKENS)
  const accent = accentMatrix(TOKENS)
  const hover = hoverMatrix(TOKENS)
  assert.equal(text.length, 60)
  assert.equal(accent.length, 10)
  assert.equal(hover.length, 20)
  const mins = {
    text: Math.min(...text.map(r => r.ratio)),
    accent: Math.min(...accent.map(r => r.ratio)),
    hover: Math.min(...hover.map(r => r.ratio)),
  }
  assert.ok(mins.text >= 4.5 && mins.accent >= 3 && mins.hover >= 4.5, JSON.stringify(mins))
})

test('dark mode never darkens the accent fill relative to light mode', () => {
  const parsed = parseTokens(TOKENS)
  const lum = h => {
    const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  for (const { id } of PALETTES) {
    const l = effectiveTokens(parsed, id, 'light')['accent-block']
    const d = effectiveTokens(parsed, id, 'dark')['accent-block']
    assert.ok(lum(d) >= lum(l), `${id}: dark accent ${d} should be >= light accent ${l}`)
  }
})
