// @tier unit
// #81 Mobile UI: touch targets >= 40px, uncrowded composer, schedules table without sideways overflow.
// Source-level guards only; rendered sizes / hit areas / overflow are locked by evidence/k81/render-probe.py.
import { zhSource } from './helpers/zh-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../frontend/src/styles/app.css', import.meta.url), 'utf8')
const built = readFileSync(new URL('../web/dist/app.css', import.meta.url), 'utf8')
const schedules = zhSource(readFileSync(new URL('../frontend/src/components/SchedulesView.jsx', import.meta.url), 'utf8'))

const MARK = '#81 Mobile touch targets'

/** Body of the first `@media (max-width: 860px) { ... }` after the #81 marker (brace-matched). */
function k81Media() {
  const at = css.indexOf(MARK)
  assert.ok(at >= 0, 'missing #81 block')
  const open = css.indexOf('@media (max-width: 860px) {', at)
  assert.ok(open > at, '#81 rules must live in the 860px media query')
  let depth = 0
  for (let i = css.indexOf('{', open); i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}' && --depth === 0) return { body: css.slice(open, i + 1), end: i + 1 }
  }
  throw new Error('unbalanced #81 media block')
}

function rule(body, selectorLine) {
  const at = body.indexOf(selectorLine)
  assert.ok(at >= 0, `missing selector ${selectorLine}`)
  return body.slice(at, body.indexOf('}', at))
}

test('#81 every #81 rule sits inside the 860px media query (desktop untouched)', () => {
  const { end } = k81Media()
  // Nothing after the #81 media block (it is the last rule of app.css), so no #81 rule leaks to desktop.
  assert.equal(css.slice(end).trim(), '')
})

test('#81 the six measured control classes get a 40px floor', () => {
  const { body } = k81Media()
  const floor = body.slice(0, body.indexOf('min-height: 40px;'))
  for (const sel of ['.ic-send-btn', '.ic-composer-tool-btn', '.ic-quota-lead', '.ic-quota-more', '.ic-quota-action-btn', '.ic-btn.sm', '.ic-btn.icon.sm', '.ic-tab-btn']) {
    assert.ok(floor.includes(sel), `${sel} not in the min-height: 40px list`)
  }
  assert.match(rule(body, '.ic-sidebar {'), /--sidebar-row-h:\s*40px/)
})

test('#81 bordered pills keep their drawn size and get a transparent 40px ::after hit area', () => {
  const { body } = k81Media()
  const hit = rule(body, '.ic-auto-pill::after,')
  assert.match(hit, /\.ic-quota-chip::after/)
  assert.match(hit, /position:\s*absolute/)
  assert.match(hit, /height:\s*40px/)
  assert.doesNotMatch(hit, /background/)
  // The pill itself is not resized.
  assert.doesNotMatch(body, /\.ic-auto-pill\s*\{[^}]*(min-)?height/)
})

test('#81 composer: slim top model strip, spaced single-row bottom bar when idle, wrapped when running', () => {
  const { body } = k81Media()
  assert.match(rule(body, '.ic-composer-top {'), /gap:\s*8px/)
  assert.match(rule(body, '.ic-composer-tools {'), /column-gap:\s*8px/)
  assert.match(rule(body, '.ic-composer-actions {'), /gap:\s*8px/)
  assert.match(rule(body, '.ic-composer-bar.is-running {'), /column-gap:\s*8px/)
  assert.match(rule(body, '.ic-composer-bar.is-running .ic-composer-break {'), /display:\s*none/)
  assert.match(rule(body, '.ic-composer-bar.is-running .ic-composer-tools::before {'), /flex:\s*0 0 100%/)
  assert.match(rule(body, '.ic-composer-bar.is-running .ic-composer-tools > .ic-auto-pill {'), /order:\s*98/)
  assert.match(rule(body, '.ic-composer-bar.is-running .ic-composer-meta {'), /order:\s*99/)
})

test('#81 drawer respects safe-area insets', () => {
  const { body } = k81Media()
  const sb = rule(body, '.ic-sidebar {')
  assert.match(sb, /env\(safe-area-inset-top/)
  assert.match(sb, /env\(safe-area-inset-bottom/)
})

test('#81 schedules table stacks on phones and every cell carries its column label', () => {
  const { body } = k81Media()
  assert.match(rule(body, '.ic-sched-table td::before {'), /content:\s*attr\(data-label\)/)
  assert.match(schedules, /className="ic-table ic-sched-table"/)
  const labels = [...schedules.matchAll(/<td[^>]*data-label="([^"]+)"/g)].map(m => m[1])
  // #61: first column is the target (card or topic); the audit-trail table below stacks the same way.
  assert.deepEqual(labels, ['目标', '周期', '下次执行', '最近执行', '状态', '操作', '时间', '目标', '类型', '结果', '额度退避', '说明'])
})

test('#81 block uses tokens only (no colour literals)', () => {
  const { body } = k81Media()
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/)
})

test('#81 web/dist/app.css ships the rules', () => {
  // esbuild minifies ::after to :after
  assert.match(built, /\.ic-auto-pill::?after/)
  assert.match(built, /\.ic-sched-table td::?before\s*\{[^}]*attr\(data-label\)/)
  assert.match(built, /--sidebar-row-h:\s*40px/)
})
