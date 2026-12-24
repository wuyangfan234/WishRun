// @tier unit
import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizeLocalTokenUsage } from '../src/core/quota-engine.mjs'
import {
  TOKEN_DIMENSIONS,
  TOKEN_RANGES,
  buildDonutSegments,
  buildNiceAxisTicks,
  formatCompactTokens,
  formatPercent,
  heatLevel,
} from '../frontend/src/lib/quota-view.js'

const HOUR = 3_600_000
const DAY = 86_400_000
// 2026-12-11 16:30:00 Asia/Shanghai (UTC+8) = 2026-12-11T08:30:00Z
const NOW_MS = Date.UTC(2026, 11, 11, 8, 30, 0)
const TODAY_START_SH = Date.UTC(2026, 11, 10, 16, 0, 0)

test('summarizeLocalTokenUsage buckets today/7d/30d/all in Asia/Shanghai with byAgent, byProject, heatmap and omits unreliable cacheHitRate', () => {
  const records = [
    { agentId: 'chief', projectId: 'p1', harness: 'hermes-acp', provider: 'anthropic', model: 'claude-opus-4-6', inputTokens: 2000, outputTokens: 1000, cacheReadTokens: 7000, cacheWriteTokens: 1000, totalTokens: 11000, recordedAt: TODAY_START_SH + 9 * HOUR + 120_000 },
    { agentId: 'builder', projectId: 'p1', harness: 'codex-acp', provider: 'openai', model: 'gpt-5.4', inputTokens: 3000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 5000, recordedAt: TODAY_START_SH + 14 * HOUR },
    { agentId: 'builder', projectId: 'p2', harness: 'dsh-acp', provider: 'deepseek', model: '["deepseek","v4"]', inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2500, cacheWriteTokens: 500, totalTokens: 4500, recordedAt: TODAY_START_SH - 3 * DAY + 20 * HOUR },
    { agentId: '', projectId: '', harness: '', provider: '', model: '', inputTokens: 500, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1000, recordedAt: TODAY_START_SH - 18 * DAY + 10 * HOUR },
  ]

  const today = summarizeLocalTokenUsage(records, { range: 'today', nowMs: NOW_MS })
  assert.equal(today.range, 'today')
  assert.equal(today.allTimeCount, 4)
  assert.equal(today.allTimeTotalTokens, 21500)
  assert.equal(today.count, 2)
  assert.equal(today.totalTokens, 16000)
  assert.equal(today.avgPerRun, 8000)
  assert.equal(today.series.length, 24)
  assert.equal(today.series[9].totalTokens, 11000)
  assert.equal(today.series[14].totalTokens, 5000)
  assert.equal(today.peakBucket.label, '09:00')
  assert.equal(today.peakBucket.count, 1)
  assert.equal('cacheHitRate' in today, false)
  assert.equal(today.cacheReadTokens, 7000)
  assert.equal(today.cacheWriteTokens, 1000)
  assert.deepEqual(today.byAgent, { chief: 11000, builder: 5000 })
  assert.deepEqual(today.byProject, { p1: 16000 })
  assert.equal(today.breakdown.agent.chief.count, 1)
  assert.equal(today.breakdown.project.p1.count, 2)
  // Heatmap stays 7 days x 24 hours covering recent history
  assert.equal(today.heatmap.length, 7)
  assert.equal(today.heatmap[6].hours[9], 11000)
  assert.equal(today.heatmap[3].hours[20], 4500)
  assert.equal(today.heatmapMax, 11000)

  const week = summarizeLocalTokenUsage(records, { range: '7d', nowMs: NOW_MS })
  assert.equal(week.count, 3)
  assert.equal(week.series.length, 7)
  assert.equal(week.totalTokens, 20500)

  const month = summarizeLocalTokenUsage(records, { range: '30d', nowMs: NOW_MS })
  assert.equal(month.count, 4)
  assert.equal(month.series.length, 30)
  assert.equal(month.byAgent.unassigned, 1000)
  assert.equal(month.byProject.unassigned, 1000)

  // Long span (>45 days) under 'all' aggregates into weekly buckets cleanly
  const wide = summarizeLocalTokenUsage([
    { totalTokens: 100, inputTokens: 100, recordedAt: TODAY_START_SH - 70 * DAY },
    { totalTokens: 200, inputTokens: 200, recordedAt: TODAY_START_SH },
  ], { range: 'all', nowMs: NOW_MS })
  assert.ok(wide.series.length >= 10 && wide.series.length <= 13)
  assert.equal(wide.series.reduce((s, b) => s + b.totalTokens, 0), 300)
  // Extreme/poison timestamps must stay bounded, sorted chronologically, and keep Jan 1-4 1970 week anchors
  const extreme = summarizeLocalTokenUsage([
    { totalTokens: 50, inputTokens: 50, model: 'constructor', provider: '__proto__', recordedAt: Infinity },
    { totalTokens: 75, inputTokens: 75, recordedAt: Date.UTC(1970, 0, 2) },
    { totalTokens: 125, inputTokens: 125, recordedAt: Date.UTC(9999, 5, 1) },
    { totalTokens: 300, inputTokens: 300, recordedAt: TODAY_START_SH },
  ], { range: 'all', nowMs: NOW_MS })
  assert.ok(extreme.series.length > 0 && extreme.series.length <= 156)
  assert.deepEqual(extreme.series.map(b => b.key), ['1969-12-29', '2026-12-07', '9999-05-31'])
  assert.equal(extreme.series.reduce((s, b) => s + b.totalTokens, 0), 500)
  assert.equal(extreme.byModel.constructor, 50)
  assert.equal(Object.getOwnPropertyDescriptor(extreme.byProvider, '__proto__')?.value, 50)

  // Sparse weekly mode truncates to the latest 156 buckets
  const manyWeeks = Array.from({ length: 170 }, (_, i) => ({
    totalTokens: 10,
    inputTokens: 10,
    recordedAt: Date.UTC(2015, 0, 5) + i * 7 * DAY,
  }))
  assert.equal(summarizeLocalTokenUsage(manyWeeks, { range: 'all', nowMs: NOW_MS }).series.length, 156)
  assert.equal(summarizeLocalTokenUsage(records, { windowMs: DAY, nowMs: NOW_MS }).range, 'window')

  // Future-dated records past tomorrow Shanghai midnight are excluded from fixed ranges
  const withFuture = summarizeLocalTokenUsage([
    { totalTokens: 100, inputTokens: 100, recordedAt: TODAY_START_SH + HOUR },
    { totalTokens: 999, inputTokens: 999, recordedAt: TODAY_START_SH + 2 * DAY },
  ], { range: 'today', nowMs: NOW_MS })
  assert.equal(withFuture.count, 1)
  assert.equal(withFuture.totalTokens, 100)
})

test('quota-view pure chart helpers format figures, build clean axis ticks, group donut overflow, and quantize heatmap levels', () => {
  assert.deepEqual(TOKEN_RANGES.map(r => r.id), ['today', '7d', '30d', 'all'])
  assert.deepEqual(TOKEN_DIMENSIONS.map(d => d.id), ['model', 'agent', 'project', 'provider', 'harness'])
  assert.equal(formatCompactTokens(0), '0')
  assert.equal(formatCompactTokens(840), '840')
  assert.equal(formatCompactTokens(12400), '12.4K')
  assert.equal(formatCompactTokens(3280000), '3.28M')
  assert.equal(formatPercent(0), '0%')
  assert.equal(formatPercent(0.6842), '68.4%')
  assert.equal(formatPercent(1), '100%')

  const axis = buildNiceAxisTicks(73_400, 4)
  assert.ok(axis.max >= 73_400)
  assert.equal(axis.ticks[0], 0)
  assert.equal(axis.ticks.at(-1), axis.max)
  // Small integer maxima never emit duplicate tick values
  for (const small of [1, 2, 3, 5]) {
    const a = buildNiceAxisTicks(small, 4)
    assert.equal(new Set(a.ticks).size, a.ticks.length, `unique ticks for max=${small}`)
    assert.ok(a.max >= small)
  }

  const rows = [
    ['m1', 50], ['m2', 20], ['m3', 10], ['m4', 8], ['m5', 6], ['m6', 4], ['m7', 2],
  ]
  const donut = buildDonutSegments(rows, { maxSlices: 5, radius: 50 })
  assert.equal(donut.total, 100)
  assert.equal(donut.segments.length, 6)
  assert.equal(donut.segments[5].isOther, true)
  assert.equal(donut.segments[5].value, 6)
  assert.equal(donut.segments[5].tone, 'other')

  assert.equal(heatLevel(0, 100), 0)
  assert.equal(heatLevel(10, 100), 1)
  assert.equal(heatLevel(40, 100), 2)
  assert.equal(heatLevel(70, 100), 3)
  assert.equal(heatLevel(100, 100), 4)
})
