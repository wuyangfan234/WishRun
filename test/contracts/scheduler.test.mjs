// @tier integration @area schedules
// Contract face 7/7 — native core engine wall-clock schedule polling & 120 s handle budget.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../../src/core/index.mjs'
import { computeNextRunAt, normalizeScheduleInput } from '../../src/core/schedule-engine.mjs'
import { RUN_TIMEOUT_MS } from '../../src/shared/limits.mjs'
import { silentLog, waitFor } from './helpers.mjs'
import { makeTempRoot } from '../helpers/temp-dir.mjs'

test('scheduler: RUN_TIMEOUT_MS is pinned at the 120 s structural handle budget', () => {
  assert.equal(RUN_TIMEOUT_MS, 120000)
})

test('scheduler: normalizeScheduleInput & computeNextRunAt compute valid wall-clock timestamps', () => {
  const daily = normalizeScheduleInput({
    title: 'daily-brief',
    frequency: 'daily',
    hour: 9,
    minute: 30,
    timezone: 'Asia/Shanghai',
    prompt: 'Summarize open todos',
  })
  assert.equal(daily.frequency, 'daily')
  assert.equal(daily.hour, 9)
  assert.equal(daily.minute, 30)
  const now = Date.now()
  const next = computeNextRunAt(daily, now)
  assert.ok(Number.isFinite(next) && next > now, 'daily nextRunAt must be in the future')

  const hourly = normalizeScheduleInput({
    title: 'hourly-check',
    frequency: 'hourly',
    minute: 15,
    timezone: 'Asia/Shanghai',
    prompt: 'Check build queue',
  })
  const nextHourly = computeNextRunAt(hourly, now)
  assert.ok(Number.isFinite(nextHourly) && nextHourly > now, 'hourly nextRunAt must be in the future')
})

test('scheduler: core engine schedulePollMs ticks due schedules without overlap and dispose stops polling', async () => {
  const dir = makeTempRoot('ic-sched-contract-')
  const events = []
  const core = createCoreEngine({
    dataDir: dir,
    workspaceDir: dir,
    log: silentLog(),
    schedulePollMs: 100,
    emitEvent: (type, data) => events.push({ type, data }),
  })
  try {
    const topic = core.db.createTopic({ title: 'Scheduled Topic' })
    const created = core.db.saveSchedule({
      title: 'due-now',
      topicId: topic.id,
      frequency: 'hourly',
      minute: 0,
      timezone: 'Asia/Shanghai',
      prompt: 'Ping topic',
      enabled: true,
      nextRunAt: Date.now() - 1000,
    })
    assert.equal(created.enabled, true)

    await waitFor(
      () => core.db.getSchedule(created.id)?.nextRunAt > Date.now(),
      { timeoutMs: 3000, label: 'due schedule executed and nextRunAt advanced by poll loop' },
    )
    const afterTick = core.db.getSchedule(created.id)
    assert.ok(afterTick.lastRunAt > 0, 'lastRunAt recorded on schedule')
    assert.ok(afterTick.nextRunAt > Date.now(), 'nextRunAt advanced after tick so it will not re-fire immediately')

    const eventsBeforeDispose = events.length
    core.dispose()
    await new Promise(r => setTimeout(r, 250))
    assert.equal(events.length, eventsBeforeDispose, 'dispose stops schedule poll timer')
  } finally {
    try { core.dispose() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})
