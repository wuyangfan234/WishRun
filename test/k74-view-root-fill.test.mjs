// @tier unit
// #74 View roots must fill .ic-content (a row flex container). Before #74 the Agent page root had no flex-grow,
// shrank to its content width (1176px) and left 492px / 1132px blank on the right at 1920 / 2560.
// These are source-level guards; the rendered geometry is locked by evidence/k74/render-probe.py.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../frontend/src/styles/app.css', import.meta.url), 'utf8')
const built = readFileSync(new URL('../web/dist/app.css', import.meta.url), 'utf8')

function block(selector, source = css) {
  const at = source.indexOf(selector + ' {')
  assert.ok(at >= 0, `missing rule ${selector}`)
  return source.slice(at, source.indexOf('}', at))
}

test('#74 one shared rule makes every direct child of .ic-content grow to fill it', () => {
  const rule = block(':where(.ic-content) > *')
  assert.match(rule, /flex:\s*1 1 0%/)
  assert.match(rule, /min-width:\s*0/)
  assert.match(rule, /min-height:\s*0/)
})

test('#74 the shared rule has zero specificity so a view can still override it', () => {
  // A plain `.ic-content > *` (0,1,0) would beat the views' own single-class rules declared earlier/later in
  // unpredictable ways; :where() keeps it at (0,0,0).
  assert.doesNotMatch(css, /(^|\n)\.ic-content\s*>\s*\*\s*\{/)
})

test('#74 the fixed-width onboarding dock opts out of growing', () => {
  assert.match(block('.ic-guide-dock'), /flex:\s*0 0 auto/)
})

test('#74 the Agent page root carries no flex rule of its own that would undo the fill', () => {
  assert.doesNotMatch(block('.ic-agents-page'), /flex:\s*(0|none)/)
})

test('#74 web/dist/app.css ships the shared rule', () => {
  assert.match(built, /:where\(\.ic-content\)\s*>\s*\*\s*\{[^}]*flex:\s*1 1 0%/)
})
