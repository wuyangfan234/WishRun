// @tier unit
// Quota page: when the kernel's cycle pace line says consumption runs ahead, the provider card must not keep a green
// "ok" badge next to it. The badge switches to the warn tone with a "pace ahead" label (bilingual), the pace line
// itself renders as a warning, and every other card state is unchanged. The pace text comes from the real kernel
// formatter, so a template change on either side breaks this test instead of silently dropping the warning.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatCyclePaceSummary } from '../src/core/quota-engine.mjs'
import { describeQuotaProvider, isPaceAhead } from '../frontend/src/lib/quota-view.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import en from '../frontend/src/lib/i18n/en.js'
import zh from '../frontend/src/lib/i18n/zh.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(REPO, rel), 'utf8')
const memoryStorage = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) } }

const NOW = Date.parse('2026-03-10T12:00:00Z')
const WEEK_MIN = 7 * 24 * 60
// A quarter of a weekly window has elapsed (expected use 25%).
const RESETS_AT = new Date(NOW + (WEEK_MIN * 3 / 4) * 60 * 1000).toISOString()
const pace = usedPct => formatCyclePaceSummary(usedPct, RESETS_AT, WEEK_MIN, NOW)

function provider(usedPct, extra = {}) {
  return {
    id: 'qp-demo',
    provider: 'claude',
    label: 'Demo provider',
    enabled: true,
    status: {
      status: 'ok',
      configured: true,
      checkedAt: NOW,
      windows: [{ id: 'week', name: 'Weekly', usedPct, remainingPct: 100 - usedPct, resetsAt: RESETS_AT, windowMinutes: WEEK_MIN }],
      paceSummary: pace(usedPct),
      ...extra,
    },
  }
}

test('isPaceAhead matches the kernel pace-ahead line only', () => {
  writeLocale('zh', memoryStorage())
  const ahead = pace(45)
  const steady = pace(27)
  const surplus = pace(10)
  assert.match(ahead, /^消耗超前 20%/, 'kernel formatter output used as the fixture')
  assert.equal(isPaceAhead(ahead), true)
  assert.equal(isPaceAhead(`  ${ahead}`), true)
  assert.equal(isPaceAhead(steady), false)
  assert.equal(isPaceAhead(surplus), false)
  for (const v of ['', null, undefined, 42, {}, 'ahead of pace', '消耗超前', `${ahead} (edited)`, '20% ahead of pace · Watch your remaining quota']) {
    assert.equal(isPaceAhead(v), false, String(v))
  }
})

test('an otherwise-ok card that runs ahead shows a warn "pace ahead" badge and a warning pace line', () => {
  writeLocale('zh', memoryStorage())
  const d = describeQuotaProvider(provider(45))
  assert.equal(d.paceAhead, true)
  assert.equal(d.tone, 'warn', 'no green badge next to a pace warning')
  assert.equal(d.statusLabel, '55% · 消耗偏快', 'badge keeps the remaining figure first')
  assert.match(d.paceSummary, /^消耗超前 20%/)
  assert.equal(d.problem, null)

  writeLocale('en', memoryStorage())
  try {
    const e = describeQuotaProvider(provider(45))
    assert.equal(e.paceAhead, true, 'detection works on the raw kernel text in any UI locale')
    assert.equal(e.statusLabel, '55% · pace ahead')
    assert.equal(e.paceSummary, '20% ahead of pace · Watch your remaining quota')
    assert.equal(e.tone, 'warn')
  } finally {
    writeLocale('zh', memoryStorage())
  }
})

test('on-pace, under-pace, low, failed and unchecked cards keep their existing badge', () => {
  writeLocale('zh', memoryStorage())
  const steady = describeQuotaProvider(provider(27))
  assert.deepEqual([steady.paceAhead, steady.tone, steady.statusLabel], [false, 'ok', '73%'])
  const surplus = describeQuotaProvider(provider(10))
  assert.deepEqual([surplus.paceAhead, surplus.tone, surplus.statusLabel], [false, 'ok', '90%'])

  // Already low (warn) / critical (danger): the badge stays the remaining figure, the pace line still warns.
  const low = describeQuotaProvider(provider(65))
  assert.deepEqual([low.paceAhead, low.tone, low.statusLabel], [true, 'warn', '35%'])
  const critical = describeQuotaProvider(provider(90))
  assert.deepEqual([critical.paceAhead, critical.tone, critical.statusLabel], [true, 'danger', '10%'])

  // A failed refresh or an error status wins over the pace line.
  const failed = describeQuotaProvider(provider(45), null, 'fetch failed')
  assert.deepEqual([failed.paceAhead, failed.tone, failed.statusLabel], [false, 'danger', '刷新失败'])
  const errored = describeQuotaProvider(provider(45, { status: 'error', error: 'HTTP 401 Unauthorized' }))
  assert.equal(errored.paceAhead, false)
  assert.doesNotMatch(errored.statusLabel, /消耗偏快/)

  const unchecked = describeQuotaProvider({ id: 'qp-x', provider: 'kimi' })
  assert.equal(unchecked.paceAhead, false)
  assert.equal(unchecked.tone, 'muted')
})

test('QuotaView renders the pace line as a warning and the style uses status tokens only', () => {
  const view = read('frontend/src/components/QuotaView.jsx')
  assert.match(view, /className=\{`ic-quota-pace\$\{d\.paceAhead \? ' is-warn' : ''\}`\}/)
  assert.match(view, /role=\{d\.paceAhead \? 'status' : undefined\}/)
  assert.match(view, /data-testid=\{`quota-provider-pace-\$\{d\.id\}`\}/)
  assert.match(view, /\{d\.paceAhead && <AlertTriangle size=\{13\} strokeWidth=\{1\.8\} aria-hidden="true" \/>\}/)
  assert.doesNotMatch(read('frontend/src/lib/quota-view.js'), /ui-copy/, 'no dependency on other UI-copy helpers')

  const css = read('frontend/src/styles/app.css')
  const block = css.match(/\.ic-quota-pace\.is-warn \{([^}]*)\}/)
  assert.ok(block, '.ic-quota-pace.is-warn rule exists')
  assert.match(block[1], /color: var\(--status-warn\);/)
  assert.match(block[1], /background: var\(--status-warn-bg\);/)
  assert.match(block[1], /border: 1px solid var\(--status-warn-border\);/)
  assert.doesNotMatch(block[1], /#[0-9a-f]{3,8}\b|rgba?\(/i, 'theme tokens only, no color literals')

  assert.equal(zh['quota.paceAheadBadge'], '{metric} · 消耗偏快')
  assert.equal(en['quota.paceAheadBadge'], '{metric} · pace ahead')
})
