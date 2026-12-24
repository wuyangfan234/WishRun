// @tier unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  classifyModelFailure,
  describeStartPick,
  normalizeModelConfigs,
  pickStartConfig,
  selectNextFallbackConfig,
} from '../src/core/failover.mjs'
import {
  computeNextRunAt,
  formatScheduleRuleLabel,
  getZonedParts,
  normalizeScheduleInput,
  zonedWallClockToUtcMs,
} from '../src/core/schedule-engine.mjs'
import {
  DEFAULT_QUOTA_PROVIDERS,
  computeCyclePaceSummary,
  maskAccountHint,
  maskSecret,
  parseClaudeUsagePayload,
  parseCodexUsagePayload,
  parseGrokBillingPayload,
  parseKimiUsagePayload,
  probeSingleQuotaProvider,
  summarizeLocalTokenUsage,
} from '../src/core/quota-engine.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

test('failover: classifies switchable model faults vs non-switchable guards and enforces cooldown chains', () => {
  assert.equal(classifyModelFailure('insufficient_quota: plan limit reached').category, 'quota_spent')
  assert.equal(classifyModelFailure('HTTP 429 Too Many Requests').category, 'rate_limited')
  assert.equal(classifyModelFailure('HTTP 401 unauthorized invalid_api_key').category, 'auth_error')
  assert.equal(classifyModelFailure('response.output is empty').category, 'empty_output')
  assert.equal(classifyModelFailure('ACP_TIMEOUT: request timed out').category, 'timeout')
  assert.equal(classifyModelFailure('fetch failed: ECONNRESET').category, 'network')

  // Non-switchable guards
  assert.equal(classifyModelFailure('stopped by user').switchable, false)
  assert.equal(classifyModelFailure('merge conflict in src/app.mjs').switchable, false)
  assert.equal(classifyModelFailure('test gate failed rc=1').switchable, false)
  assert.equal(classifyModelFailure('执行会话异常结束').switchable, false)

  const agent = {
    harness: 'codex-acp',
    authMode: 'isolated',
    modelCooldownMinutes: 60,
    quotaCooldownMinutes: 10080,
    modelConfigs: normalizeModelConfigs([
      { id: 'cfg-1', label: '主用', harness: 'codex-acp', authMode: 'isolated', model: 'gpt-5' },
      { id: 'cfg-2', label: '备选A', harness: 'claude-acp', authMode: 'isolated', model: 'claude-sonnet' },
      { id: 'cfg-3', label: '备选B', harness: 'hermes-acp', authMode: 'native', model: 'glm-5' },
    ]),
  }

  const now = 1_700_000_000_000
  const cooldowns = [
    // cfg-1 failed 2 hours ago with quota_spent (7-day window -> still cooling!)
    { configId: 'cfg-1', category: 'quota_spent', failedAt: now - 2 * 3600 * 1000 },
    // cfg-2 failed 2 hours ago with rate_limited (1-hour window -> expired!)
    { configId: 'cfg-2', category: 'rate_limited', failedAt: now - 2 * 3600 * 1000 },
  ]

  const picked = pickStartConfig({ agent, cooldowns, nowMs: now })
  assert.equal(picked.config.id, 'cfg-2')
  assert.equal(picked.reason, 'skipped')
  assert.ok(describeStartPick(picked, 60 * 60 * 1000).includes('额度耗尽冷却期'))

  const explicitPick = pickStartConfig({ agent, preferredConfigId: 'cfg-1', explicit: true, cooldowns, nowMs: now })
  assert.equal(explicitPick.config.id, 'cfg-1')
  assert.equal(explicitPick.reason, 'explicit-cooling')

  const next = selectNextFallbackConfig({ agent, failedConfigId: 'cfg-2', cooldowns, nowMs: now })
  assert.equal(next?.config.id, 'cfg-3')
})

test('schedule-engine: hourly/daily/weekly/once, DST-safe wall clock, and no backfill on missed cycles', () => {
  // Asia/Shanghai daily 09:30
  const baseMs = zonedWallClockToUtcMs({ year: 2026, month: 6, day: 15, hour: 9, minute: 35, second: 0 }, 'Asia/Shanghai')
  const nextDaily = computeNextRunAt({ enabled: true, frequency: 'daily', hour: 9, minute: 30, timezone: 'Asia/Shanghai' }, baseMs)
  const parts = getZonedParts(nextDaily, 'Asia/Shanghai')
  assert.equal(parts.day, 16)
  assert.equal(parts.hour, 9)
  assert.equal(parts.minute, 30)

  // Hourly advances to next hour without backfilling missed hours
  const nextHourly = computeNextRunAt({ enabled: true, frequency: 'hourly', minute: 15, timezone: 'Asia/Shanghai' }, baseMs)
  const hParts = getZonedParts(nextHourly, 'Asia/Shanghai')
  assert.equal(hParts.hour, 10)
  assert.equal(hParts.minute, 15)

  // Weekly Tuesday (weekday=2) from Monday 2026-06-15
  const nextWeekly = computeNextRunAt({ enabled: true, frequency: 'weekly', weekday: 2, hour: 8, minute: 0, timezone: 'Asia/Shanghai' }, baseMs)
  const wParts = getZonedParts(nextWeekly, 'Asia/Shanghai')
  assert.equal(wParts.weekday, 2)
  assert.equal(wParts.day, 16)

  // DST spring forward in America/New_York (2026-03-08 02:00 jumps to 03:00; 09:00 local stays 09:00 EDT = UTC-4)
  const beforeDst = zonedWallClockToUtcMs({ year: 2026, month: 3, day: 7, hour: 10, minute: 0, second: 0 }, 'America/New_York')
  const afterDst = computeNextRunAt({ enabled: true, frequency: 'daily', hour: 9, minute: 0, timezone: 'America/New_York' }, beforeDst)
  const dstParts = getZonedParts(afterDst, 'America/New_York')
  assert.equal(dstParts.month, 3)
  assert.equal(dstParts.day, 8)
  assert.equal(dstParts.hour, 9)
  // 23 hours elapsed between 09:00 EST (Mar 7) and 09:00 EDT (Mar 8)
  const mar7Nine = zonedWallClockToUtcMs({ year: 2026, month: 3, day: 7, hour: 9, minute: 0, second: 0 }, 'America/New_York')
  assert.equal((afterDst - mar7Nine) / (3600 * 1000), 23)

  // Once validation & label formatting
  assert.throws(() => normalizeScheduleInput({ frequency: 'once' }), /单次定时必须指定/)
  const onceRule = normalizeScheduleInput({ todoId: 'td-1', frequency: 'once', runAtIso: '2026-12-31T20:00', timezone: 'Asia/Shanghai' })
  assert.ok(computeNextRunAt(onceRule) > 0)
  assert.ok(formatScheduleRuleLabel(onceRule).includes('单次 2026-12-31 20:00'))
})

test('quota-engine: secret masking, payload parsing, credential probing, and token usage rollup', async () => {
  assert.equal(maskSecret('sk-1234567890abcdef'), 'sk-1…cdef')
  assert.equal(maskAccountHint('alice@example.com'), 'al***@example.com')
  assert.equal(DEFAULT_QUOTA_PROVIDERS.length, 7)

  const kimi = parseKimiUsagePayload({ data: { available_balance: 80, used: 20 } })
  assert.equal(kimi.available, 80)
  assert.equal(kimi.pace.usedPercent, 20)

  const grok = parseGrokBillingPayload({ remainingCredits: 5, usedCredits: 95 })
  assert.equal(grok.pace.status, 'exhausted')

  const codex = parseCodexUsagePayload({ plan_type: 'pro', rate_limit: { primary_window: { used_percent: 40 } } })
  assert.equal(codex.remainingPercent, 60)

  const claude = parseClaudeUsagePayload({ five_hour: { utilization: 35 }, seven_day: { utilization: 20 } })
  assert.equal(claude.fiveHourPercent, 35)

  const pace = computeCyclePaceSummary({ used: 50, limit: 100, cycleStartMs: 0, cycleEndMs: 100, nowMs: 50 })
  assert.equal(pace.status, 'on_pace')

  // Probe credential file inside isolated fake home
  const fakeHome = makeTempRoot('ic-quota-home-')
  try {
    mkdirSync(join(fakeHome, '.codex'), { recursive: true })
    writeFileSync(join(fakeHome, '.codex', 'auth.json'), JSON.stringify({ email: 'dev@infinite-code.dev', plan_type: 'plus' }))
    const probed = await probeSingleQuotaProvider({ provider: 'codex', label: 'Codex' }, { home: fakeHome, env: {} })
    assert.equal(probed.configured, true)
    assert.equal(probed.source, 'credential_file')
    assert.equal(probed.accountHint, 'de***@infinite-code.dev')
    assert.equal(probed.plan, 'plus')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }

  const rollup = summarizeLocalTokenUsage([
    { provider: 'openai', harness: 'codex-acp', model: 'gpt-5', inputTokens: 100, outputTokens: 50, recordedAt: 1000 },
    { provider: 'anthropic', harness: 'claude-acp', model: 'claude-sonnet', inputTokens: 200, outputTokens: 100, recordedAt: 2000 },
  ])
  assert.equal(rollup.totalTokens, 450)
  assert.equal(rollup.byHarness['codex-acp'], 150)
  assert.equal(rollup.byHarness['claude-acp'], 300)
})
