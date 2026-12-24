// @tier integration @area quota
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_QUOTA_PROVIDERS,
  computeProbeExhausted,
  mergeQuotaProbeResult,
  parseAntigravityQuotaSummary,
  parseClaudeUsagePayload,
  parseCodexUsagePayload,
  parseDeepSeekBalancePayload,
  parseGrokBillingPayload,
  parseKimiUsagePayload,
  parseOpenRouterCreditsPayload,
  probeSingleQuotaProvider,
} from '../src/core/quota-engine.mjs'
import { expandHomePath } from '../src/core/credential-paths.mjs'
import { matchQuotaProvidersForAgent, quotaExhaustionFromProviders } from '../src/core/failover.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { describeQuotaProvider, isBuiltinQuotaProvider, quotaResetAt, toSavePayload } from '../frontend/src/lib/quota-view.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function jsonFetch(routes) {
  return async (url, init = {}) => {
    const key = String(url)
    for (const [match, handler] of Object.entries(routes)) {
      if (key.includes(match)) {
        const res = typeof handler === 'function' ? await handler(key, init) : handler
        return {
          ok: (res.status ?? 200) >= 200 && (res.status ?? 200) < 300,
          status: res.status ?? 200,
          async text() { return typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? {}) },
        }
      }
    }
    return { ok: false, status: 404, async text() { return '{"error":{"message":"not found"}}' } }
  }
}

test('phase3 parsers: Kimi, Grok, DeepSeek, Antigravity, Codex, Claude, OpenRouter real vendor shapes', () => {
  const kimi = parseKimiUsagePayload({
    user: { membership: { level: 'LEVEL_PRO' } },
    usage: { limit: 1000, used: 250, resetTime: '2026-12-19T00:00:00Z' },
    limits: [{ window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, detail: { limit: 100, remaining: 77, resetTime: '2026-12-12T20:00:00Z' } }],
  })
  assert.equal(kimi.plan, 'PRO')
  assert.equal(kimi.windows.length, 2)
  assert.equal(kimi.windows[0].id, 'kimi-5h')
  assert.equal(kimi.windows[0].remainingPct, 77)
  assert.ok(kimi.windows[0].resetAt > 0)
  assert.equal(kimi.windows[1].id, 'kimi-7d')
  assert.equal(kimi.windows[1].remainingPct, 75)

  const grok = parseGrokBillingPayload(
    {
      config: {
        isUnifiedBillingUser: true,
        creditUsagePercent: 18,
        currentPeriod: { type: 'WEEK', start: '2026-12-08T00:00:00Z', end: '2026-12-15T00:00:00Z' },
        prepaidBalance: 1250,
      },
    },
    null,
    { email: 'owner@example.com', hasGrokCodeAccess: true },
  )
  assert.equal(grok.windows[0].remainingPct, 82)
  assert.equal(grok.balance, '$12.50')
  assert.equal(grok.accountHint, 'ow***@example.com')

  const ds = parseDeepSeekBalancePayload({
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '42.50', topped_up_balance: '40.00', granted_balance: '2.50' }],
  })
  assert.equal(ds.balance, '¥42.50')
  assert.equal(ds.isAvailable, true)
  assert.equal(ds.numericBalance, 42.5)

  const ag = parseAntigravityQuotaSummary({
    response: {
      groups: [
        { displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.88, resetTime: '2026-12-12T21:00:00Z' }] },
      ],
    },
  }, { userStatus: { email: 'ag@example.com', userTier: { name: 'Ultra' } } })
  assert.equal(ag.plan, 'Ultra')
  assert.equal(ag.windows[0].remainingPct, 88)

  const codex = parseCodexUsagePayload({
    plan_type: 'pro',
    rate_limit: {
      primary_window: { used_percent: 15, limit_window_seconds: 18000, reset_at: 1797200000 },
      secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: 1797600000 },
    },
    credits: { has_credits: true, balance: 25 },
  })
  assert.equal(codex.windows.length, 2)
  assert.equal(codex.windows[0].remainingPct, 85)
  assert.equal(codex.balance, '$25.00')

  const claude = parseClaudeUsagePayload({
    five_hour: { utilization: 0.4, resets_at: '2026-12-12T22:00:00Z' },
    seven_day: { utilization: 0.25, resets_at: '2026-12-18T00:00:00Z' },
  })
  assert.equal(claude.windows[0].usedPct, 40)
  assert.equal(claude.windows[0].remainingPct, 60)

  const or = parseOpenRouterCreditsPayload({ data: { total_credits: 20, total_usage: 5.5 } })
  assert.equal(or.balance, '$14.50')
  assert.equal(or.windows[0].remainingPct, 72.5)
})

test('phase3 probeSingleQuotaProvider: real HTTP probes, ~/ credentialPath expansion, exhausted detection & merge preservation', async () => {
  const fakeHome = makeTempRoot('ic-p3-home-')
  try {
    mkdirSync(join(fakeHome, '.hermes'), { recursive: true })
    writeFileSync(join(fakeHome, '.hermes', '.env'), 'DEEPSEEK_API_KEY=sk-ds-test-123456\nKIMI_CODE_API_KEY=sk-kimi-test-999999\n')
    mkdirSync(join(fakeHome, 'custom'), { recursive: true })
    writeFileSync(join(fakeHome, 'custom', 'or.json'), JSON.stringify({ api_key: 'sk-or-v1-test-7777' }))

    assert.equal(expandHomePath('~/custom/or.json', fakeHome), join(fakeHome, 'custom', 'or.json'))

    const mockFetch = jsonFetch({
      'api.deepseek.com/user/balance': {
        status: 200,
        body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '18.88', topped_up_balance: '18.88', granted_balance: '0.00' }] },
      },
      'api.kimi.com/coding/v1/usages': {
        status: 200,
        body: { limits: [{ window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, detail: { limit: 100, remaining: 0, resetTime: '2026-12-12T23:00:00Z' } }] },
      },
      'openrouter.ai/api/v1/credits': {
        status: 200,
        body: { data: { total_credits: 10, total_usage: 2.5 } },
      },
    })

    const ds = await probeSingleQuotaProvider({ id: 'qp-deepseek', provider: 'deepseek', label: 'DeepSeek' }, { home: fakeHome, env: {}, fetchImpl: mockFetch })
    assert.equal(ds.status, 'ok')
    assert.equal(ds.balance, '¥18.88')
    assert.equal(ds.exhausted, false)

    const kimi = await probeSingleQuotaProvider({ id: 'qp-kimi', provider: 'kimi', label: 'Kimi' }, { home: fakeHome, env: {}, fetchImpl: mockFetch })
    assert.equal(kimi.status, 'ok')
    assert.equal(kimi.windows[0].remainingPct, 0)
    assert.equal(kimi.exhausted, true)
    assert.equal(computeProbeExhausted(kimi), true)

    const or = await probeSingleQuotaProvider({ id: 'qp-openrouter', provider: 'openrouter', label: 'OpenRouter', credentialPath: '~/custom/or.json' }, { home: fakeHome, env: {}, fetchImpl: mockFetch })
    assert.equal(or.status, 'ok')
    assert.equal(or.balance, '$7.50')

    // Transient error merges & preserves previous valid balance instead of wiping it!
    const failedFetch = async () => { throw new Error('ETIMEDOUT') }
    const dsErr = await probeSingleQuotaProvider({ id: 'qp-deepseek', provider: 'deepseek', label: 'DeepSeek' }, { home: fakeHome, env: {}, fetchImpl: failedFetch })
    assert.equal(dsErr.status, 'error')
    const merged = mergeQuotaProbeResult(ds, dsErr)
    assert.equal(merged.status, 'error')
    assert.equal(merged.stale, true)
    assert.equal(merged.balance, '¥18.88')
    assert.equal(merged.lastValidCheckedAt, ds.checkedAt)
    // Subsequent ok clears stale
    const recovered = mergeQuotaProbeResult(merged, ds)
    assert.equal(recovered.status, 'ok')
    assert.equal(recovered.stale, undefined)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('phase3 orchestrator: redacts apiKey on UI RPCs, preserves stored key on edit, materializes defaults, exposes get-quota-gate', async () => {
  const root = makeTempRoot('ic-p3-orch-')
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime: {
      createSession: () => ({ id: 's-1' }),
      getSession: () => null,
      setSessionModelConfig() {},
      run: () => ({ run_id: 'r-1' }),
      isRunning: () => false,
      stop: async () => ({ ok: true }),
      messages: () => ({ messages: [] }),
      listSessions: () => [],
    },
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
  })
  try {
    // 1. Empty DB shows 7 defaults; editing 1 default materializes all 7 so the others don't vanish.
    const initList = await engine.dispatchRpc('list-quota-providers', {})
    assert.equal(initList.providers.length, DEFAULT_QUOTA_PROVIDERS.length)

    const saved = await engine.dispatchRpc('save-quota-provider', {
      id: 'qp-deepseek',
      provider: 'deepseek',
      label: 'DeepSeek 余额',
      apiKey: 'sk-secret-value-9999',
      enabled: true,
    })
    assert.equal(saved.provider.apiKey, '', 'raw apiKey must never leak in RPC response')
    assert.equal(saved.provider.hasApiKey, true)
    assert.equal(saved.provider.apiKeyMask, 'sk-s…9999')

    const afterList = await engine.dispatchRpc('list-quota-providers', {})
    assert.equal(afterList.providers.length, DEFAULT_QUOTA_PROVIDERS.length, 'saving 1 default must preserve all other defaults')
    assert.equal(afterList.providers.find(p => p.id === 'qp-deepseek').apiKey, '')
    assert.equal(engine.db.getQuotaProvider('qp-deepseek').apiKey, 'sk-secret-value-9999', 'raw secret stays stored internally in DB')

    // 2. Editing label without sending apiKey preserves stored secret; clearApiKey clears it.
    await engine.dispatchRpc('save-quota-provider', { id: 'qp-deepseek', label: 'DeepSeek 生产账户' })
    assert.equal(engine.db.getQuotaProvider('qp-deepseek').apiKey, 'sk-secret-value-9999')
    await engine.dispatchRpc('save-quota-provider', { id: 'qp-deepseek', clearApiKey: true })
    assert.equal(engine.db.getQuotaProvider('qp-deepseek').apiKey, '')

    // 3. get-state also strips apiKey
    await engine.dispatchRpc('save-quota-provider', { id: 'qp-kimi', apiKey: 'sk-kimi-hidden-1234' })
    const state = await engine.dispatchRpc('get-state', {})
    const kimiState = state.quotaProviders.find(p => p.id === 'qp-kimi')
    assert.equal(kimiState.apiKey, '')
    assert.equal(kimiState.hasApiKey, true)

    // 4. Lightweight get-quota-gate RPC works without calling heavy get-diagnostics
    const gateRes = await engine.dispatchRpc('get-quota-gate', {})
    assert.equal(gateRes.quotaGate.paused, false)
    assert.ok(gateRes.quotaGate.settings)
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('phase3 provider matching & frontend helpers: custom qp-xxxx deletable, ISO resetsAt parsed, model-name matching', async () => {
  assert.equal(isBuiltinQuotaProvider({ id: 'qp-kimi' }), true)
  assert.equal(isBuiltinQuotaProvider({ id: 'qp-deepseek' }), true)
  assert.equal(isBuiltinQuotaProvider({ id: 'qp-ffffffff' }), false, 'custom user-added qp-<hex> row must be deletable')

  const iso = '2026-12-19T12:00:00Z'
  const expectedMs = Date.parse(iso)
  assert.equal(quotaResetAt({ status: 'ok', windows: [{ name: '7 天窗口', remainingPct: 80, resetsAt: iso }] }), expectedMs)
  const desc = describeQuotaProvider({
    id: 'qp-kimi',
    provider: 'kimi',
    label: 'Kimi 订阅',
    status: {
      status: 'ok',
      sourceLabel: '本机 Kimi CLI 凭据直连',
      paceSummary: '进度平稳 · 周期已过 20%',
      windows: [{ id: 'kimi-5h', name: '5 小时窗口', remainingPct: 77, resetsAt: iso }],
    },
  })
  assert.equal(desc.resetAt, expectedMs)
  assert.equal(desc.windows.length, 1)
  assert.equal(desc.source, '本机 Kimi CLI 凭据直连')
  assert.equal(desc.paceSummary, '进度平稳 · 周期已过 20%')

  const payloadWithKey = toSavePayload({ id: 'qp-deepseek', provider: 'deepseek', label: 'DS', apiKey: 'sk-abc' })
  assert.equal(payloadWithKey.apiKey, 'sk-abc')
  const payloadClear = toSavePayload({ id: 'qp-deepseek', provider: 'deepseek', label: 'DS', clearApiKey: true })
  assert.equal(payloadClear.clearApiKey, true)
  assert.equal(payloadClear.apiKey, undefined)

  // Model-name matching for harness-less providers (e.g. deepseek / kimi on hermes-acp)
  const agent = { id: 'a1', modelConfigs: [{ id: 'c1', harness: 'hermes-acp', model: 'custom:acme:deepseek/deepseek-v4.1-flash' }] }
  const matched = matchQuotaProvidersForAgent(agent, DEFAULT_QUOTA_PROVIDERS)
  assert.deepEqual(matched.map(p => p.provider), ['deepseek'])
  const exh = await quotaExhaustionFromProviders({
    agent,
    providers: DEFAULT_QUOTA_PROVIDERS,
    probeAll: async () => [{ id: 'qp-deepseek', provider: 'deepseek', status: 'ok', exhausted: true }],
  })
  assert.equal(exh.exhausted, true)
})
