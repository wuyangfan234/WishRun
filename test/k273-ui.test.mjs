// @tier unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatShanghaiTime, shanghaiYear } from '../frontend/src/lib/api.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { formatScheduleRunAt, formatScheduleTime, scheduleResultView, scheduleStatusLabel } from '../frontend/src/lib/schedule-view.js'

test('#273 the year switches at Shanghai midnight and is opt-in outside schedules', () => {
  const midnight = Date.UTC(2026, 11, 31, 16)
  const nowMs = midnight - 1
  assert.equal(shanghaiYear(midnight), 2027)
  assert.ok(Number.isNaN(shanghaiYear(NaN)))
  assert.equal(formatShanghaiTime(midnight, { nowMs }), '01/01 00:00')
  assert.equal(formatShanghaiTime(midnight, { nowMs, year: 'never' }), '01/01 00:00')
  assert.equal(formatShanghaiTime(midnight, { nowMs, year: 'auto' }), '2027/01/01 00:00')
  assert.equal(formatShanghaiTime(nowMs, { nowMs, year: 'always' }), '2026/12/31 23:59')
  assert.equal(formatShanghaiTime(midnight, { dateOnly: true }), '2027/01/01')
  assert.equal(formatScheduleTime(nowMs, { nowMs: midnight, includeSeconds: true }), '2026/12/31 23:59:59')
  assert.equal(formatScheduleTime(0), '—')
  assert.equal(formatScheduleRunAt('2026-12-31T22:09', { nowMs }), '12/31 22:09')
  for (const iso of ['2027-01-01T00:00', '2026-12-31T16:00Z', '2026-12-31T18:00+02:00']) {
    assert.equal(formatScheduleRunAt(iso, { nowMs }), '2027/01/01 00:00')
  }
  assert.equal(formatScheduleRunAt('2027-13-44T26:00'), '2027-13-44 26:00')
  assert.equal(formatScheduleRunAt('next Tuesday'), 'next Tuesday')
  assert.equal(formatScheduleRunAt(''), '—')
})

test('#273 lastStatus is a localized fallback when there is no run history', t => {
  t.after(() => writeLocale('zh'))
  const result = lastStatus => scheduleResultView({ lastStatus })
  assert.equal(result('triggered').text, '已触发')
  assert.equal(result('error: timeout').text, '失败：timeout')
  assert.equal(result('disabled: quota').text, '已停用：quota')
  for (const [status, tone] of Object.entries({
    triggered: 'ok', 'quota-wait': 'warn', queued: 'warn', duplicate: 'ok', 'error: x': 'danger', 'disabled: y': 'danger',
  })) assert.equal(result(status).tone, tone, status)
  assert.equal(scheduleResultView({ lastStatus: 'triggered', recentRuns: [{ kind: 'trigger', result: 'failed' }] }).tone, 'danger')
  assert.equal(scheduleStatusLabel('error:'), '失败')
  for (const key of ['new-status', '__proto__', 'constructor']) assert.equal(scheduleStatusLabel(key), key)
  writeLocale('en')
  assert.equal(result('triggered').text, 'Triggered')
  assert.equal(result('disabled: quota').text, 'Disabled: quota')
  assert.equal(result('error: timeout').text, 'Failed: timeout')
  assert.equal(formatScheduleRunAt('2027-03-09T01:00Z', { nowMs: Date.UTC(2026, 5, 1) }), '03/09/2027, 09:00')
})
