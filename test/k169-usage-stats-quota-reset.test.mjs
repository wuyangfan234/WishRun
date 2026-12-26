// @tier render @area quota
// #169: Token usage statistics accuracy (DB reconciliation, removal of unreliable cacheHitRate,
// rich verifiable metrics, unbounded RPC aggregation) + quota window reset relative countdown
// ("4h 18min 后重置" / "Resets in 4h 18min", live refresh, visibility correction, i18n, real render).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { createCoreEngine } from '../src/core/index.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { summarizeLocalTokenUsage } from '../src/core/quota-engine.mjs'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import * as quotaView from '../frontend/src/lib/quota-view.js'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, sleep, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(REPO, rel), 'utf8')

const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
// Fixed reference time: 2026-12-17 17:30:00 Asia/Shanghai (UTC+8) = 2026-12-17T09:30:00Z
const NOW_MS = Date.UTC(2026, 11, 17, 9, 30, 0)
const TODAY_START_SH = Date.UTC(2026, 11, 16, 16, 0, 0) // 2026-12-17 00:00:00 +08:00

function inLocale(loc, fn) {
  const data = new Map()
  const store = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) }
  writeLocale(loc, store)
  try { return fn() } finally { writeLocale('zh', store) }
}

test('#169 summarizeLocalTokenUsage removes unreliable cacheHitRate and reconciles multi-engine rows exactly against DB records', () => {
  // Real recorded shapes across engines:
  // 1) claude-acp (disjoint): input + output + cacheRead = total
  // 2) devin-acp (inclusive): input includes cacheRead, so input + output = total
  // 3) hermes-acp (cache_write omitted on ACP wire): total > input + output + cacheRead
  // 4) plain non-cache row (previous day in Asia/Shanghai, crossing UTC midnight)
  // 5) older row (15 days ago) with empty/unknown dimensions
  const records = [
    {
      sessionId: 'sess-a', topicId: 'top-1', todoId: '', projectId: 'proj-1', agentId: 'chief',
      harness: 'claude-acp', provider: 'anthropic', model: 'claude-opus-4-6',
      inputTokens: 857, outputTokens: 176, cacheReadTokens: 34816, cacheWriteTokens: 0, totalTokens: 35849,
      recordedAt: TODAY_START_SH + 9 * HOUR + 5 * MIN, // 12-17 09:05 +08
    },
    {
      sessionId: 'sess-b', topicId: '', todoId: 'td-1', projectId: 'proj-1', agentId: 'builder',
      harness: 'devin-acp', provider: 'openai', model: 'gpt-5.4',
      inputTokens: 27158, outputTokens: 32, cacheReadTokens: 27008, cacheWriteTokens: 0, totalTokens: 27190,
      recordedAt: TODAY_START_SH + 9 * HOUR + 40 * MIN, // 12-17 09:40 +08 (same hour bucket)
    },
    {
      sessionId: 'sess-a', topicId: 'top-1', todoId: '', projectId: 'proj-1', agentId: 'chief',
      harness: 'hermes-acp', provider: 'anthropic', model: 'claude-opus-4-6',
      inputTokens: 100, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0, totalTokens: 55300,
      recordedAt: TODAY_START_SH + 14 * HOUR + 15 * MIN, // 12-17 14:15 +08
    },
    {
      sessionId: 'sess-c', topicId: '', todoId: 'td-2', projectId: 'proj-2', agentId: 'reviewer',
      harness: 'codex-acp', provider: 'openai', model: 'gpt-5.4',
      inputTokens: 3000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 4000,
      // 2026-12-16 23:55 +08 (still yesterday in Shanghai, already 12-16 15:55 UTC)
      recordedAt: TODAY_START_SH - 5 * MIN,
    },
    {
      sessionId: '', topicId: '', todoId: '', projectId: '', agentId: '',
      harness: '', provider: '', model: '',
      inputTokens: 600, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
      isEstimated: true,
      recordedAt: TODAY_START_SH - 15 * DAY + 11 * HOUR,
    },
  ]

  // Today window (only first 3 rows)
  const today = summarizeLocalTokenUsage(records, { range: 'today', nowMs: NOW_MS })
  assert.equal('cacheHitRate' in today, false, 'cacheHitRate must be removed from summary')
  assert.equal(today.allTimeCount, 5)
  assert.equal(today.allTimeTotalTokens, 35849 + 27190 + 55300 + 4000 + 1000)
  assert.equal(today.allTimeLatestRecordedAt, TODAY_START_SH + 14 * HOUR + 15 * MIN)
  assert.equal(today.count, 3)
  assert.equal(today.totalTokens, 35849 + 27190 + 55300) // 118,339 (never double-counts devin cache!)
  assert.equal(today.inputTokens, 857 + 27158 + 100) // 28,115 exact DB sum
  assert.equal(today.outputTokens, 176 + 32 + 200) // 408 exact DB sum
  assert.equal(today.cacheReadTokens, 34816 + 27008 + 5000) // 66,824 exact DB sum
  assert.equal(today.cacheWriteTokens, 0)
  assert.equal(today.avgPerRun, Math.round(118339 / 3))
  assert.equal(today.latestRecordedAt, TODAY_START_SH + 14 * HOUR + 15 * MIN)
  assert.equal(today.sessionCount, 2) // sess-a, sess-b
  assert.equal(today.activeDays, 1)
  assert.equal(today.activeHours, 2) // 09:00 and 14:00
  assert.equal(today.topicCalls, 2)
  assert.equal(today.todoCalls, 1)
  assert.equal(today.cacheReportedCount, 3)
  assert.equal(today.estimatedCount, 0)
  assert.equal(today.ioExactSum, false)
  assert.deepEqual(today.peakBucket, { key: '2026-12-17T09', label: '09:00', totalTokens: 35849 + 27190, count: 2 })
  assert.equal(today.series.reduce((s, b) => s + b.totalTokens, 0), today.totalTokens)
  assert.equal(today.series.reduce((s, b) => s + b.count, 0), today.count)
  assert.deepEqual(today.byModel, { 'claude-opus-4-6': 35849 + 55300, 'gpt-5.4': 27190 })
  assert.deepEqual(today.breakdown.model['claude-opus-4-6'], {
    totalTokens: 35849 + 55300,
    inputTokens: 857 + 100,
    outputTokens: 176 + 200,
    cacheReadTokens: 34816 + 5000,
    cacheWriteTokens: 0,
    count: 2,
  })
  assert.deepEqual(today.breakdown.model['gpt-5.4'], {
    totalTokens: 27190,
    inputTokens: 27158,
    outputTokens: 32,
    cacheReadTokens: 27008,
    cacheWriteTokens: 0,
    count: 1,
  })

  // 7d window (includes yesterday 23:55 Shanghai row)
  const week = summarizeLocalTokenUsage(records, { range: '7d', nowMs: NOW_MS })
  assert.equal(week.count, 4)
  assert.equal(week.totalTokens, 118339 + 4000)
  assert.equal(week.activeDays, 2)
  assert.equal(week.sessionCount, 3)
  assert.equal(week.topicCalls, 2)
  assert.equal(week.todoCalls, 2)
  assert.equal(week.peakBucket.key, '2026-12-17')
  assert.equal(week.peakBucket.totalTokens, 118339)
  assert.equal(week.peakBucket.count, 3)

  // 30d window (includes 15d ago row with totalTokens=0 fallback to inp+out=1000 & isEstimated=true)
  const month = summarizeLocalTokenUsage(records, { range: '30d', nowMs: NOW_MS })
  assert.equal(month.count, 5)
  assert.equal(month.totalTokens, 118339 + 4000 + 1000)
  assert.equal(month.estimatedCount, 1)
  assert.equal(month.activeDays, 3)
  assert.equal(month.breakdown.model.default.count, 1)
  assert.equal(month.breakdown.model.default.totalTokens, 1000)
  assert.equal(month.breakdown.agent.unassigned.count, 1)
  assert.equal(month.breakdown.project.unassigned.count, 1)

  // Pure exact input + output dataset sets ioExactSum = true
  const pureIo = summarizeLocalTokenUsage([
    { inputTokens: 3000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 4000, recordedAt: TODAY_START_SH + HOUR },
    { inputTokens: 1500, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2000, recordedAt: TODAY_START_SH + 2 * HOUR },
  ], { range: 'today', nowMs: NOW_MS })
  assert.equal(pureIo.ioExactSum, true)
  assert.equal(pureIo.cacheReportedCount, 0)

  // Empty DB & empty range with history
  const empty = summarizeLocalTokenUsage([], { range: '7d', nowMs: NOW_MS })
  assert.equal('cacheHitRate' in empty, false)
  assert.equal(empty.allTimeCount, 0)
  assert.equal(empty.allTimeTotalTokens, 0)
  assert.equal(empty.allTimeLatestRecordedAt, 0)
  assert.equal(empty.count, 0)
  assert.equal(empty.totalTokens, 0)
  assert.equal(empty.latestRecordedAt, 0)
  assert.equal(empty.peakBucket, null)
  assert.equal(empty.heatmapMax, 0)
  assert.equal(empty.heatmapTotal, 0)

  const oldOnly = summarizeLocalTokenUsage([records[4]], { range: 'today', nowMs: NOW_MS })
  assert.equal(oldOnly.allTimeCount, 1)
  assert.equal(oldOnly.allTimeTotalTokens, 1000)
  assert.equal(oldOnly.allTimeLatestRecordedAt, records[4].recordedAt)
  assert.equal(oldOnly.count, 0)
  assert.equal(oldOnly.totalTokens, 0)
  assert.equal(oldOnly.latestRecordedAt, 0)
  assert.equal(oldOnly.peakBucket, null)
  assert.equal(oldOnly.heatmapTotal, 0)
})

test('#169 M1: summarizeLocalTokenUsage excludes all-zero unreported rows from all metrics while tracking unreportedCount', () => {
  const cleanRecords = [
    {
      sessionId: 'sess-1', topicId: 'top-1', todoId: '', projectId: 'proj-1', agentId: 'chief',
      harness: 'hermes-acp', provider: 'anthropic', model: 'claude-opus-4-6',
      inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120_000,
      recordedAt: TODAY_START_SH + 9 * HOUR,
    },
    {
      sessionId: 'sess-2', topicId: '', todoId: 'td-1', projectId: 'proj-1', agentId: 'builder',
      harness: 'codex-acp', provider: 'openai', model: 'gpt-5.4',
      inputTokens: 300_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 400_000,
      recordedAt: TODAY_START_SH + 9 * HOUR + 20 * MIN,
    },
    {
      sessionId: 'sess-1', topicId: 'top-1', todoId: '', projectId: 'proj-2', agentId: 'chief',
      harness: 'hermes-acp', provider: 'anthropic', model: 'claude-opus-4-6',
      inputTokens: 80_000, outputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 100_000,
      recordedAt: TODAY_START_SH - 2 * DAY + 15 * HOUR,
    },
  ]

  // Mix in legacy all-zero rows (e.g. pre-#134 dsh-acp rows with no reported tokens):
  // - 3 in today (including one with a newer timestamp and a distinct session)
  // - 1 on an otherwise inactive day within 7d
  // - 1 far in the past (100 days ago, which must NOT stretch 'all' series into weekly buckets)
  const zeroRows = [
    {
      sessionId: 'sess-zero-a', topicId: '', todoId: 'td-z1', projectId: 'proj-z', agentId: 'builder',
      harness: 'dsh-acp', provider: 'deepseek', model: 'deepseek-flash',
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
      recordedAt: TODAY_START_SH + 9 * HOUR + 30 * MIN,
    },
    {
      sessionId: 'sess-zero-b', topicId: 'top-z', todoId: '', projectId: 'proj-z', agentId: 'chief',
      harness: 'dsh-acp', provider: 'deepseek', model: 'deepseek-flash',
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
      recordedAt: TODAY_START_SH + 16 * HOUR, // newer than latest billable row!
    },
    {
      sessionId: 'sess-1', topicId: 'top-1', todoId: '', projectId: 'proj-1', agentId: 'chief',
      harness: 'dsh-acp', provider: 'deepseek', model: 'deepseek-flash',
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
      recordedAt: TODAY_START_SH + 9 * HOUR + 45 * MIN,
    },
    {
      sessionId: 'sess-zero-c', topicId: '', todoId: 'td-z2', projectId: 'proj-z', agentId: 'reviewer',
      harness: 'dsh-acp', provider: 'deepseek', model: 'deepseek-flash',
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
      recordedAt: TODAY_START_SH - 4 * DAY + 10 * HOUR,
    },
    {
      sessionId: 'sess-zero-old', topicId: '', todoId: 'td-z3', projectId: 'proj-z', agentId: 'reviewer',
      harness: 'dsh-acp', provider: 'deepseek', model: 'deepseek-flash',
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
      recordedAt: TODAY_START_SH - 100 * DAY + 10 * HOUR,
    },
  ]

  const mixedRecords = [...cleanRecords, ...zeroRows]
  const expectedUnreported = { today: 3, '7d': 4, '30d': 4, all: 5 }

  for (const r of ['today', '7d', '30d', 'all']) {
    const clean = summarizeLocalTokenUsage(cleanRecords, { range: r, nowMs: NOW_MS })
    const mixed = summarizeLocalTokenUsage(mixedRecords, { range: r, nowMs: NOW_MS })

    assert.equal(mixed.count, clean.count, `[${r}] count must ignore all-zero rows`)
    assert.equal(mixed.avgPerRun, clean.avgPerRun, `[${r}] avgPerRun must not be diluted by all-zero rows`)
    assert.equal(mixed.totalTokens, clean.totalTokens, `[${r}] totalTokens`)
    assert.equal(mixed.sessionCount, clean.sessionCount, `[${r}] sessionCount`)
    assert.equal(mixed.activeDays, clean.activeDays, `[${r}] activeDays`)
    assert.equal(mixed.activeHours, clean.activeHours, `[${r}] activeHours`)
    assert.equal(mixed.topicCalls, clean.topicCalls, `[${r}] topicCalls`)
    assert.equal(mixed.todoCalls, clean.todoCalls, `[${r}] todoCalls`)
    assert.equal(mixed.latestRecordedAt, clean.latestRecordedAt, `[${r}] latestRecordedAt`)
    assert.equal(mixed.allTimeCount, clean.allTimeCount, `[${r}] allTimeCount`)
    assert.equal(mixed.allTimeTotalTokens, clean.allTimeTotalTokens, `[${r}] allTimeTotalTokens`)
    assert.equal(mixed.allTimeLatestRecordedAt, clean.allTimeLatestRecordedAt, `[${r}] allTimeLatestRecordedAt`)
    assert.equal(mixed.ioExactSum, clean.ioExactSum, `[${r}] ioExactSum`)
    assert.deepEqual(mixed.peakBucket, clean.peakBucket, `[${r}] peakBucket (incl. count)`)
    assert.deepEqual(mixed.series, clean.series, `[${r}] series buckets and counts`)
    assert.equal(mixed.series.reduce((s, b) => s + b.count, 0), clean.count, `[${r}] series count sum`)
    assert.deepEqual(mixed.byModel, clean.byModel, `[${r}] byModel`)
    assert.deepEqual(mixed.byHarness, clean.byHarness, `[${r}] byHarness`)
    assert.deepEqual(mixed.breakdown, clean.breakdown, `[${r}] breakdown.*.count & totals`)
    assert.deepEqual(mixed.heatmap, clean.heatmap, `[${r}] heatmap`)
    assert.equal(mixed.heatmapMax, clean.heatmapMax, `[${r}] heatmapMax`)
    assert.equal(mixed.heatmapTotal, clean.heatmapTotal, `[${r}] heatmapTotal`)
    assert.equal(mixed.unreportedCount, expectedUnreported[r], `[${r}] unreportedCount`)
    assert.equal(mixed.allTimeUnreportedCount, 5, `[${r}] allTimeUnreportedCount`)
  }

  // Dataset containing ONLY all-zero rows behaves as empty billable history with unreported counts tracked
  const onlyZeros = summarizeLocalTokenUsage(zeroRows, { range: 'today', nowMs: NOW_MS })
  assert.equal(onlyZeros.count, 0)
  assert.equal(onlyZeros.allTimeCount, 0)
  assert.equal(onlyZeros.allTimeTotalTokens, 0)
  assert.equal(onlyZeros.allTimeLatestRecordedAt, 0)
  assert.equal(onlyZeros.latestRecordedAt, 0)
  assert.equal(onlyZeros.avgPerRun, 0)
  assert.equal(onlyZeros.sessionCount, 0)
  assert.equal(onlyZeros.activeDays, 0)
  assert.equal(onlyZeros.peakBucket, null)
  assert.equal(onlyZeros.unreportedCount, 3)
  assert.equal(onlyZeros.allTimeUnreportedCount, 5)
})

test('#169 get-token-usage RPC reconciles 1:1 with SQLite usage_records and does not truncate past 5000 rows', async () => {
  const root = makeTempRoot('ic-k169-db-')
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  const core = createCoreEngine({
    dataDir,
    workspaceDir,
    clock: () => NOW_MS,
    startupRecovery: false,
    drainOnStartup: false,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  })
  try {
    const adhocId = core.db.getAdhocProject().id
    const proj = core.db.createProject({ name: 'alpha', displayName: 'Alpha' })
    // Seed 5,050 billable rows + 150 legacy all-zero rows (5,200 total) directly in SQLite
    // to prove get-token-usage neither silently caps at 5,000 nor counts all-zero rows
    const rawDb = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
    const ins = rawDb.prepare(`
      INSERT INTO usage_records (
        id, session_id, run_id, topic_id, todo_id, project_id, agent_id,
        harness, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        total_tokens, is_estimated, recorded_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `)
    rawDb.exec('BEGIN')
    for (let i = 0; i < 5050; i += 1) {
      const isToday = i < 10
      const ts = isToday
        ? TODAY_START_SH + (i % 10) * HOUR + 5 * MIN
        : TODAY_START_SH - (2 + (i % 20)) * DAY + 10 * HOUR
      const inp = 100 + (i % 7)
      const out = 20 + (i % 5)
      const cr = i % 3 === 0 ? 500 : 0
      const tot = inp + out + cr
      ins.run(
        `usg-bulk-${i}`,
        `sess-${i % 12}`,
        `run-${i}`,
        i % 2 === 0 ? `top-${i % 4}` : '',
        i % 2 === 1 ? `td-${i % 4}` : '',
        i % 2 === 0 ? proj.id : adhocId,
        i % 2 === 0 ? 'agent-chief' : 'agent-builder',
        i % 2 === 0 ? 'hermes-acp' : 'codex-acp',
        i % 2 === 0 ? 'anthropic' : 'openai',
        i % 2 === 0 ? 'claude-opus-4-6' : 'gpt-5.4',
        inp, out, cr, 0, tot, 0, ts,
      )
    }
    for (let z = 0; z < 150; z += 1) {
      const isToday = z < 15
      const ts = isToday
        ? TODAY_START_SH + (z % 12) * HOUR + 25 * MIN
        : TODAY_START_SH - (1 + (z % 18)) * DAY + 14 * HOUR
      ins.run(
        `usg-zero-${z}`,
        `sess-zero-${z}`,
        `run-zero-${z}`,
        '',
        `td-zero-${z}`,
        proj.id,
        'agent-builder',
        'dsh-acp',
        'deepseek',
        'deepseek-flash',
        0, 0, 0, 0, 0, 0, ts,
      )
    }
    rawDb.exec('COMMIT')

    const BILLABLE_WHERE = 'total_tokens > 0 OR input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0'
    const sqlAll = rawDb.prepare(`
      SELECT COUNT(*) AS cnt,
             SUM(input_tokens) AS inp,
             SUM(output_tokens) AS outp,
             SUM(cache_read_tokens) AS cr,
             SUM(cache_write_tokens) AS cw,
             SUM(total_tokens) AS tot,
             MAX(recorded_at) AS latest
      FROM usage_records
      WHERE ${BILLABLE_WHERE}
    `).get()
    const sqlToday = rawDb.prepare(`
      SELECT COUNT(*) AS cnt,
             SUM(input_tokens) AS inp,
             SUM(output_tokens) AS outp,
             SUM(cache_read_tokens) AS cr,
             SUM(total_tokens) AS tot
      FROM usage_records
      WHERE (${BILLABLE_WHERE}) AND recorded_at >= ? AND recorded_at < ?
    `).get(TODAY_START_SH, TODAY_START_SH + DAY)
    const sqlTodayZero = rawDb.prepare(`
      SELECT COUNT(*) AS cnt
      FROM usage_records
      WHERE NOT (${BILLABLE_WHERE}) AND recorded_at >= ? AND recorded_at < ?
    `).get(TODAY_START_SH, TODAY_START_SH + DAY)
    rawDb.close()

    const allRes = await core.dispatchRpc('get-token-usage', { range: 'all' })
    assert.equal(allRes.allTimeCount, 5050, 'must not silently truncate at 5000 rows or include all-zero rows')
    assert.equal(allRes.allTimeUnreportedCount, 150)
    assert.equal(allRes.unreportedCount, 150)
    assert.equal(allRes.count, sqlAll.cnt)
    assert.equal(allRes.totalTokens, sqlAll.tot)
    assert.equal(allRes.avgPerRun, Math.round(sqlAll.tot / sqlAll.cnt))
    assert.equal(allRes.inputTokens, sqlAll.inp)
    assert.equal(allRes.outputTokens, sqlAll.outp)
    assert.equal(allRes.cacheReadTokens, sqlAll.cr)
    assert.equal(allRes.cacheWriteTokens, sqlAll.cw)
    assert.equal(allRes.latestRecordedAt, sqlAll.latest)
    assert.equal('cacheHitRate' in allRes, false)
    assert.equal(Object.hasOwn(allRes.byProject, adhocId), false, 'adhoc project normalized to unassigned')
    assert.ok(allRes.byProject.unassigned > 0)

    const todayRes = await core.dispatchRpc('get-token-usage', { range: 'today' })
    assert.equal(todayRes.allTimeCount, 5050)
    assert.equal(todayRes.count, sqlToday.cnt)
    assert.equal(todayRes.avgPerRun, Math.round(sqlToday.tot / sqlToday.cnt))
    assert.equal(todayRes.unreportedCount, sqlTodayZero.cnt)
    assert.equal(todayRes.totalTokens, sqlToday.tot)
    assert.equal(todayRes.inputTokens, sqlToday.inp)
    assert.equal(todayRes.outputTokens, sqlToday.outp)
    assert.equal(todayRes.cacheReadTokens, sqlToday.cr)

    // Explicit limit is still honored when caller asks for it (15 today zero rows + 10 today billable rows in latest 25)
    const limited = await core.dispatchRpc('get-token-usage', { range: 'all', limit: 25 })
    assert.equal(limited.allTimeCount + limited.allTimeUnreportedCount, 25)
  } finally {
    core.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#169 formatResetCountdown handles >24h, >1h, <1h, imminent, exact reset, elapsed, unavailable, cross-timezone and i18n', () => {
  assert.equal(typeof quotaView.formatResetCountdown, 'function', 'formatResetCountdown must be exported')
  const { formatResetCountdown } = quotaView
  const base = Date.UTC(2026, 11, 17, 9, 30, 0) // 2026-12-17 17:30:00 +08:00

  // Missing / invalid -> unavailable (never fabricated)
  for (const bad of [0, null, undefined, '', -100, NaN, 'not-a-date']) {
    const r = formatResetCountdown(bad, base)
    assert.equal(r.status, 'unavailable')
    assert.equal(r.text, '暂不可用')
  }

  // >1h: exact example from user prompt ("4h 18min 后重置")
  const fourEighteen = base + (4 * 60 + 18) * MIN + 35_000
  assert.deepEqual(
    { status: formatResetCountdown(fourEighteen, base).status, text: formatResetCountdown(fourEighteen, base).text },
    { status: 'active', text: '4h 18min 后重置' },
  )
  // Exact whole hour omits 0min
  assert.equal(formatResetCountdown(base + 4 * HOUR, base).text, '4h 后重置')
  assert.equal(formatResetCountdown(base + 1 * HOUR, base).text, '1h 后重置')
  assert.equal(formatResetCountdown(base + 23 * HOUR + 59 * MIN, base).text, '23h 59min 后重置')

  // >=24h (7d/30d windows)
  assert.equal(formatResetCountdown(base + 24 * HOUR, base).text, '1d 后重置')
  assert.equal(formatResetCountdown(base + 3 * DAY + 5 * HOUR, base).text, '3d 5h 后重置')
  assert.equal(formatResetCountdown(base + 1 * DAY + 15 * MIN, base).text, '1d 15min 后重置')

  // <1h
  assert.equal(formatResetCountdown(base + 59 * MIN + 59_000, base).text, '59min 后重置')
  assert.equal(formatResetCountdown(base + 18 * MIN, base).text, '18min 后重置')
  assert.equal(formatResetCountdown(base + 1 * MIN, base).text, '1min 后重置')

  // Imminent (<1min)
  assert.equal(formatResetCountdown(base + 59_999, base).status, 'soon')
  assert.equal(formatResetCountdown(base + 59_999, base).text, '即将重置')
  assert.equal(formatResetCountdown(base + 1, base).text, '即将重置')

  // Exact reset moment (diff === 0) & past -> elapsed
  assert.equal(formatResetCountdown(base, base).status, 'elapsed')
  assert.equal(formatResetCountdown(base, base).text, '已重置')
  assert.equal(formatResetCountdown(base - 5 * MIN, base).status, 'elapsed')
  assert.equal(formatResetCountdown(base - 5 * MIN, base).text, '已重置')

  // Cross-timezone ISO strings & unix seconds produce identical relative countdown
  const targetUtcIso = new Date(base + (4 * 60 + 18) * MIN).toISOString() // 2026-12-17T13:48:00.000Z
  const targetShIso = '2026-12-17T21:48:00+08:00'
  const targetPstIso = '2026-12-17T05:48:00-08:00'
  const targetUnixSec = Math.floor((base + (4 * 60 + 18) * MIN) / 1000)
  for (const input of [targetUtcIso, targetShIso, targetPstIso, targetUnixSec]) {
    assert.equal(formatResetCountdown(input, base).text, '4h 18min 后重置', `cross-tz input=${input}`)
  }

  // English locale parity
  inLocale('en', () => {
    assert.equal(formatResetCountdown(fourEighteen, base).text, 'Resets in 4h 18min')
    assert.equal(formatResetCountdown(base + 18 * MIN, base).text, 'Resets in 18min')
    assert.equal(formatResetCountdown(base + 3 * DAY + 5 * HOUR, base).text, 'Resets in 3d 5h')
    assert.equal(formatResetCountdown(base + 30_000, base).text, 'Resets soon')
    assert.equal(formatResetCountdown(base - 1000, base).text, 'Already reset')
    assert.equal(formatResetCountdown(0, base).text, 'Unavailable')
  })

  // Advancing clock smoothly steps down without jumping backward
  const target = base + 61 * MIN
  assert.equal(formatResetCountdown(target, base).text, '1h 1min 后重置')
  assert.equal(formatResetCountdown(target, base + MIN).text, '1h 后重置')
  assert.equal(formatResetCountdown(target, base + 2 * MIN).text, '59min 后重置')
  assert.equal(formatResetCountdown(target, base + 60 * MIN + 30_000).text, '即将重置')
  assert.equal(formatResetCountdown(target, base + 61 * MIN).text, '已重置')
})

test('#169 static guards: cacheHitRate removed from dashboard & QuotaView refreshes countdown on timer and visibility', () => {
  const dash = read('frontend/src/components/TokenUsageDashboard.jsx')
  assert.doesNotMatch(dash, /cacheHitRate|usage\.cacheHitRate/, 'TokenUsageDashboard must not render unreliable cacheHitRate')
  const qv = read('frontend/src/components/QuotaView.jsx')
  assert.match(qv, /formatResetCountdown/, 'QuotaView must render reset time using formatResetCountdown')
  assert.match(qv, /addEventListener\(\s*'visibilitychange'/, 'QuotaView must register visibilitychange listener')
  assert.match(qv, /removeEventListener\(\s*'visibilitychange'/, 'QuotaView must clean up visibilitychange listener')
  assert.match(qv, /setInterval\(/, 'QuotaView must refresh countdown periodically')
  assert.match(qv, /clearInterval\(/, 'QuotaView must clean up countdown interval')
})

const CHROMIUM = findChromium()
const CAPTURE_DIR = process.env.IC_K169_EVIDENCE === '1' ? evidenceOut('k169-usage-stats-quota-reset') : ''

renderTest('#169 real render: DB-matched token usage dashboard, relative reset countdown live update, empty states & zero overflow (desktop/mobile/zh/en/light/dark)',
  { skip: CHROMIUM ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 120000 },
  async signal => {
    const root = makeTempRoot('ic-k169-render-')
    const [port, mcpPort] = await freePorts(2)
    const { proc: kernel, dataDir, base } = startKernel({ repo: REPO, root, port, mcpPort })
    let browser = null
    let page = null
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel])
    try {
      await waitFor(async () => (await fetchBounded(`${base}/api/system/info`, {}, 3000)).ok, 'kernel')
      await rpc(base, 'save-settings', { onboardingCompleted: true })

      // Seed quota providers with controlled future/soon/elapsed/unavailable reset times + known usage_records
      const now = Date.now()
      const db = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
      const insQp = db.prepare(`INSERT INTO quota_providers (id, provider, label, harness, auth_mode, credential_path, api_key, base_url, enabled, status_json, last_checked_at, created_at, updated_at)
        VALUES (?, ?, ?, '', 'native', '', '', '', 1, ?, ?, ?, ?)`)
      const reset4h18m = now + (4 * 60 + 18) * MIN + 30_000
      const reset3d5h = now + 3 * DAY + 5 * HOUR + 30_000
      const resetSoon = now + 40_000
      const resetElapsed = now - 5 * MIN
      const qRows = [
        ['qp-kimi', 'kimi', 'Kimi 订阅', {
          status: 'ok', plan: 'Pro', checkedAt: now,
          windows: [
            { id: 'kimi-5h', name: '5 小时窗口', remainingPct: 77, usedPct: 23, resetAt: reset4h18m, resetsAt: new Date(reset4h18m).toISOString(), display: '23 / 100' },
            { id: 'kimi-7d', name: '7 天窗口', remainingPct: 88, usedPct: 12, resetAt: reset3d5h, resetsAt: new Date(reset3d5h).toISOString(), display: '120 / 1000' },
          ],
        }],
        ['qp-claude', 'claude', 'Claude 订阅', {
          status: 'ok', plan: 'Max', checkedAt: now,
          windows: [{ id: 'claude-5h', name: '5 小时窗口', remainingPct: 45, usedPct: 55, resetAt: resetSoon, resetsAt: new Date(resetSoon).toISOString(), display: '45% 剩余' }],
        }],
        ['qp-codex', 'codex', 'Codex 订阅', {
          status: 'ok', plan: 'Plus', checkedAt: now,
          windows: [{ id: 'codex-5h', name: '5 小时窗口', remainingPct: 20, usedPct: 80, resetAt: resetElapsed, resetsAt: new Date(resetElapsed).toISOString(), display: '20% 剩余' }],
        }],
        ['qp-deepseek', 'deepseek', 'DeepSeek 余额', {
          status: 'ok', plan: '可用', balance: '¥42.50', balanceDetail: '充值 ¥40.00 + 赠金 ¥2.50', checkedAt: now, windows: [],
        }],
      ]
      qRows.forEach(([id, provider, label, st], i) => insQp.run(id, provider, label, JSON.stringify(st), now, now + i, now + i))

      // Seed usage_records: 2 records 2 days ago (in 7d, NOT in today), 1 record 12 days ago (in 30d)
      const insU = db.prepare(`INSERT INTO usage_records (
        id, session_id, run_id, topic_id, todo_id, project_id, agent_id,
        harness, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        total_tokens, is_estimated, recorded_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      const twoDaysAgo = now - 2 * DAY
      const twelveDaysAgo = now - 12 * DAY
      // Record 1: claude-acp disjoint (total = 857 + 176 + 34816 = 35849)
      insU.run('u1', 'sess-1', 'run-1', 'top-1', '', '', 'agent-chief', 'claude-acp', 'anthropic', 'claude-opus-4-6', 857, 176, 34816, 0, 35849, 0, twoDaysAgo)
      // Record 2: devin-acp inclusive (input=27158 includes cache=27008; total=27190)
      insU.run('u2', 'sess-2', 'run-2', '', 'td-1', '', 'agent-builder', 'devin-acp', 'openai', 'gpt-5.4', 27158, 32, 27008, 0, 27190, 0, twoDaysAgo + HOUR)
      // Record 3: older 12 days ago plain I/O (total = 10000)
      insU.run('u3', 'sess-3', 'run-3', 'top-2', '', '', 'agent-chief', 'hermes-acp', 'deepseek', 'deepseek-v4', 7500, 2500, 0, 0, 10000, 0, twelveDaysAgo)
      // Records 4 & 5: legacy all-zero dsh-acp rows in 7d (must be excluded from count/avg/sessions, shown as excluded notice)
      insU.run('u4-zero', 'sess-zero-1', 'run-z1', '', 'td-z1', '', 'agent-builder', 'dsh-acp', 'deepseek', 'deepseek-flash', 0, 0, 0, 0, 0, 0, twoDaysAgo + 2 * HOUR)
      insU.run('u5-zero', 'sess-zero-2', 'run-z2', '', 'td-z2', '', 'agent-builder', 'dsh-acp', 'deepseek', 'deepseek-flash', 0, 0, 0, 0, 0, 0, twoDaysAgo + 3 * HOUR)
      db.close()

      browser = await launchChromium({ binary: CHROMIUM, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)
      await page.send('Page.enable')
      // Controllable Date.now offset hook for verifying live countdown refresh + visibilitychange correction
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          window.__icClockOffset = 0;
          const __realNow = Date.now.bind(Date);
          Date.now = () => __realNow() + window.__icClockOffset;
        `,
      })

      const capture = async (name, scrollSelector = '') => {
        if (!CAPTURE_DIR) return
        mkdirSync(CAPTURE_DIR, { recursive: true })
        if (scrollSelector) {
          await page.evaluate(`(() => {
            const el = document.querySelector(${JSON.stringify(scrollSelector)})
            if (el) el.scrollIntoView({ block: 'start', behavior: 'instant' })
            return true
          })()`)
          await sleep(100)
        } else {
          await page.evaluate(`(() => {
            const sc = document.querySelector('[data-testid="quota-view"]')
            if (sc) sc.scrollTop = 0
            return true
          })()`)
          await sleep(80)
        }
        const shot = await page.send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(CAPTURE_DIR, `${name}.png`), Buffer.from(shot.data, 'base64'))
      }

      const auditLog = {}
      const checkNoOverflow = async label => {
        const res = await page.evaluate(`(() => {
          const doc = document.documentElement
          const rootOverflow = doc.scrollWidth > doc.clientWidth + 1
          const main = document.querySelector('[data-testid="quota-view"]')
          const mainRect = main ? main.getBoundingClientRect() : { right: doc.clientWidth }
          const offenders = []
          for (const sel of ['.ic-quota-provider', '.ic-usage-kpi', '.ic-usage-panel', '[data-testid^="quota-provider-reset-"]', '.ic-usage-range-tabs', '.ic-usage-dim-tabs']) {
            for (const el of document.querySelectorAll(sel)) {
              const r = el.getBoundingClientRect()
              if (r.width > 0 && r.right > mainRect.right + 2) {
                offenders.push({ sel, text: el.textContent?.slice(0, 40), right: Math.round(r.right), mainRight: Math.round(mainRect.right) })
              }
            }
          }
          return { rootOverflow, scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, offenders }
        })()`)
        auditLog[label] = res
        assert.equal(res.rootOverflow, false, `${label}: horizontal overflow ${res.scrollWidth} > ${res.clientWidth}`)
        assert.deepEqual(res.offenders, [], `${label}: elements clipped past right edge: ${JSON.stringify(res.offenders)}`)
      }

      const openQuotaPage = async ({ width, height, mobile = false, locale = 'zh', theme = 'light' }) => {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
        await page.send('Page.navigate', { url: `${base}/?welcome=0&k169=${width}-${locale}-${theme}` })
        await waitFor(() => page.evaluate(`document.querySelector('[data-ic-ready="true"]') !== null`), 'app ready')
        await page.evaluate(`
          localStorage.setItem('infinite-code:locale', ${JSON.stringify(locale)});
          localStorage.setItem('infinite-code:theme', ${JSON.stringify(theme)});
          true
        `)
        await page.send('Page.navigate', { url: `${base}/?welcome=0&k169=${width}-${locale}-${theme}-2` })
        // The desktop opens the page from the quota strip, a phone from its own tab (#423).
        const entry = mobile ? 'mobile-tab-quota' : 'quota-strip-open'
        await waitFor(() => page.evaluate(`document.querySelector('[data-testid="${entry}"]') !== null`), entry + ' ready')
        await page.evaluate(`document.querySelector('[data-testid="${entry}"]').click(), true`)
        await waitFor(() => page.evaluate(`
          !!document.querySelector('[data-testid="quota-view"]')
          && !!document.querySelector('[data-testid="quota-provider-reset-qp-kimi"]')
          && !!document.querySelector('[data-testid="token-kpi-total"]')
        `), `quota page rendered (${width} ${locale} ${theme})`)
        await sleep(120)
      }

      // 1) Desktop 1440 zh light: check exact DB figures (7d = 35849 + 27190 = 63,039 -> 63.0K, 2 calls) & countdowns
      await openQuotaPage({ width: 1440, height: 900, locale: 'zh', theme: 'light' })
      const domZh = await page.evaluate(`(() => {
        const bars = [...document.querySelectorAll('[data-testid="token-trend-chart"] [data-bar-idx]')].map(g => Number(g.getAttribute('data-total') || 0))
        return {
          usageCardText: document.querySelector('[data-testid="quota-usage-card"]').innerText,
          totalBadge: document.querySelector('[data-testid="quota-usage-total"]').innerText,
          kpiTotal: document.querySelector('[data-testid="token-kpi-total"]').innerText,
          kpiIo: document.querySelector('[data-testid="token-kpi-io"]').innerText,
          kpiCalls: document.querySelector('[data-testid="token-kpi-calls"]').innerText,
          kpiPeak: document.querySelector('[data-testid="token-kpi-peak"]').innerText,
          updatedText: document.querySelector('[data-testid="token-usage-updated"]')?.innerText || '',
          unreportedText: document.querySelector('[data-testid="token-usage-unreported"]')?.innerText || '',
          barSumTotal: bars.reduce((a, b) => a + b, 0),
          kimiReset: document.querySelector('[data-testid="quota-provider-reset-qp-kimi"]').innerText,
          kimiResetTitle: document.querySelector('[data-testid="quota-provider-reset-qp-kimi"]').getAttribute('title') || '',
          kimiWin5h: document.querySelector('[data-testid="quota-window-reset-qp-kimi-kimi-5h"]')?.innerText || '',
          kimiWin7d: document.querySelector('[data-testid="quota-window-reset-qp-kimi-kimi-7d"]')?.innerText || '',
          claudeReset: document.querySelector('[data-testid="quota-provider-reset-qp-claude"]').innerText,
          codexReset: document.querySelector('[data-testid="quota-provider-reset-qp-codex"]').innerText,
          deepseekReset: document.querySelector('[data-testid="quota-provider-reset-qp-deepseek"]').innerText,
        }
      })()`)
      auditLog.domZh = domZh
      assert.doesNotMatch(domZh.usageCardText, /缓存命中率/, 'cache hit rate must not appear in UI')
      assert.equal(domZh.barSumTotal, 35849 + 27190, 'trend bars must sum to exact DB totalTokens (never double-count inclusive cache)')
      assert.match(domZh.totalBadge, /63\.0K/)
      assert.match(domZh.kpiTotal, /63\.0K/)
      assert.match(domZh.kpiIo, /28\.0K/) // 857 + 27158 = 28,015 -> 28.0K
      assert.match(domZh.kpiIo, /208/) // 176 + 32 = 208
      assert.match(domZh.kpiIo, /61\.8K/) // observed cacheRead 34816 + 27008 = 61,824 -> 61.8K
      assert.match(domZh.kpiCalls, /\b2\b/)
      assert.match(domZh.kpiCalls, /2 会话/)
      assert.match(domZh.updatedText, /最近记录/)
      assert.match(domZh.unreportedText, /已排除 2 次未上报用量/)
      assert.match(domZh.kimiReset, /4h 18min 后重置/)
      assert.ok(domZh.kimiResetTitle.length >= 8, 'absolute time available in tooltip')
      assert.match(domZh.kimiWin5h, /4h 18min 后重置/)
      assert.match(domZh.kimiWin7d, /3d 5h 后重置/)
      assert.match(domZh.claudeReset, /即将重置/)
      assert.match(domZh.codexReset, /已重置/)
      assert.match(domZh.deepseekReset, /暂不可用/)
      await checkNoOverflow('desktop-1440-zh-light')
      await capture('desktop-1440-zh-light-quota')
      await capture('desktop-1440-zh-light-usage', '[data-testid="quota-usage-card"]')

      // Verify trend metric switcher updates bar data-totals cleanly (inputTokens = 28015, outputTokens = 208, count = 2)
      await page.evaluate(`document.querySelector('[data-testid="token-trend-metric-inputTokens"]').click(), true`)
      await waitFor(() => page.evaluate(`[...document.querySelectorAll('[data-testid="token-trend-chart"] [data-bar-idx]')].reduce((s, g) => s + Number(g.getAttribute('data-total') || 0), 0) === 28015`), 'inputTokens trend bars')
      await page.evaluate(`document.querySelector('[data-testid="token-trend-metric-count"]').click(), true`)
      await waitFor(() => page.evaluate(`[...document.querySelectorAll('[data-testid="token-trend-chart"] [data-bar-idx]')].reduce((s, g) => s + Number(g.getAttribute('data-total') || 0), 0) === 2`), 'count trend bars')
      await page.evaluate(`document.querySelector('[data-testid="token-trend-metric-totalTokens"]').click(), true`)

      // 2) Live countdown refresh via clock jump + visibilitychange / focus event
      await page.evaluate(`(() => {
        window.__icClockOffset = 10 * 60_000;
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
        return true;
      })()`)
      await waitFor(() => page.evaluate(`
        /4h 8min 后重置/.test(document.querySelector('[data-testid="quota-provider-reset-qp-kimi"]')?.innerText || '')
        && /已重置/.test(document.querySelector('[data-testid="quota-provider-reset-qp-claude"]')?.innerText || '')
      `), 'countdown updated after visibility/focus clock advance')
      // Reset clock offset for remaining checks
      await page.evaluate(`window.__icClockOffset = 0; window.dispatchEvent(new Event('focus')); true`)
      await waitFor(() => page.evaluate(`/4h 18min 后重置/.test(document.querySelector('[data-testid="quota-provider-reset-qp-kimi"]')?.innerText || '')`), 'clock restored')

      // 3) Range switch to 'today' (0 calls in today, 3 historical calls) -> empty-range callout, NO fake 0 KPI cards!
      await page.evaluate(`document.querySelector('[data-testid="token-range-today"]').click(), true`)
      await waitFor(() => page.evaluate(`!!document.querySelector('[data-testid="token-usage-range-empty"]')`), 'range-empty visible')
      assert.equal(await page.evaluate(`document.querySelector('[data-testid="token-kpi-grid"]') === null`), true, 'no fake-zero KPI grid on empty range')
      const rangeEmptyText = await page.evaluate(`document.querySelector('[data-testid="token-usage-range-empty"]').innerText`)
      assert.match(rangeEmptyText, /3/)
      assert.match(rangeEmptyText, /73\.0K/) // 63,039 + 10,000 = 73,039
      await capture('desktop-1440-zh-light-range-empty', '[data-testid="quota-usage-card"]')

      // Switch to 'all' -> 73.0K, 3 calls
      await page.evaluate(`document.querySelector('[data-testid="token-range-all"]').click(), true`)
      await waitFor(() => page.evaluate(`/73\\.0K/.test(document.querySelector('[data-testid="token-kpi-total"]')?.innerText || '')`), 'all range loaded')

      // 4) Desktop 1440 en dark
      await openQuotaPage({ width: 1440, height: 900, locale: 'en', theme: 'dark' })
      const domEn = await page.evaluate(`(() => ({
        usageCardText: document.querySelector('[data-testid="quota-usage-card"]').innerText,
        unreportedText: document.querySelector('[data-testid="token-usage-unreported"]')?.innerText || '',
        kimiReset: document.querySelector('[data-testid="quota-provider-reset-qp-kimi"]').innerText,
        claudeReset: document.querySelector('[data-testid="quota-provider-reset-qp-claude"]').innerText,
        codexReset: document.querySelector('[data-testid="quota-provider-reset-qp-codex"]').innerText,
        deepseekReset: document.querySelector('[data-testid="quota-provider-reset-qp-deepseek"]').innerText,
      }))()`)
      auditLog.domEn = domEn
      assert.doesNotMatch(domEn.usageCardText, /Cache hit rate/i)
      assert.match(domEn.unreportedText, /2 unreported calls excluded/)
      assert.match(domEn.kimiReset, /Resets in 4h 18min/)
      assert.match(domEn.claudeReset, /Resets soon/)
      assert.match(domEn.codexReset, /Already reset/)
      assert.match(domEn.deepseekReset, /Unavailable/)
      await checkNoOverflow('desktop-1440-en-dark')
      await capture('desktop-1440-en-dark-quota')
      await capture('desktop-1440-en-dark-usage', '[data-testid="quota-usage-card"]')

      // 5) Mobile 390 zh light
      await openQuotaPage({ width: 390, height: 844, mobile: true, locale: 'zh', theme: 'light' })
      await checkNoOverflow('mobile-390-zh-light')
      await capture('mobile-390-zh-light-quota')
      await capture('mobile-390-zh-light-usage', '[data-testid="quota-usage-card"]')

      // 6) Mobile 360 zh dark
      await openQuotaPage({ width: 360, height: 800, mobile: true, locale: 'zh', theme: 'dark' })
      await checkNoOverflow('mobile-360-zh-dark')
      await capture('mobile-360-zh-dark-quota')
      await capture('mobile-360-zh-dark-usage', '[data-testid="quota-usage-card"]')

      // 7) Empty DB state (delete all usage_records -> clean empty box, no fake 0s)
      const dbEmpty = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
      dbEmpty.exec('DELETE FROM usage_records')
      dbEmpty.close()
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await page.evaluate(`document.querySelector('[data-testid="quota-reload"]').click(), true`)
      await waitFor(() => page.evaluate(`!!document.querySelector('[data-testid="token-usage-empty"]')`), 'empty DB state rendered')
      assert.equal(await page.evaluate(`document.querySelector('[data-testid="token-kpi-grid"]') === null`), true)
      await capture('desktop-1440-zh-empty-db', '[data-testid="quota-usage-card"]')

      if (CAPTURE_DIR) {
        writeFileSync(join(CAPTURE_DIR, 'dom-audit.json'), JSON.stringify(auditLog, null, 2) + '\n')
      }
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stop(kernel, 'SIGTERM')
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
