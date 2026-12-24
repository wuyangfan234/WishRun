// @tier integration @area todos quota
// #251 D4A 模型路由与审查选型：起跑前额度避让 + 跨家族审查软偏好 + 增量审查交接
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS,
  describeStartPick,
  detectModelFamily,
  evaluateConfigQuota,
  formatShanghaiTime,
  matchQuotaProvidersForConfig,
  normalizeModelConfigs,
  pickStartConfig,
  selectNextFallbackConfig,
} from '../src/core/failover.mjs'
import { inspectIncrementalReviewHandoff } from '../src/core/git-engine.mjs'
import {
  REVIEW_HANDOFF_COMMITS_CHARS,
  REVIEW_HANDOFF_RANGE_DIFF_CHARS,
  REVIEW_HANDOFF_STAT_CHARS,
  buildReviewPrompt,
} from '../src/core/prompts.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const execFileAsync = promisify(execFile)
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], { cwd })
  return String(stdout || '').trim()
}

async function initRepo(dir) {
  mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-b', 'main'])
  await git(dir, ['config', 'user.name', 'WishRun Test'])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  writeFileSync(join(dir, 'app.mjs'), 'export const version = 1\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-m', 'chore: initial'])
  return git(dir, ['rev-parse', 'HEAD'])
}

function makeFakeRuntime({ clock }) {
  let seq = 0
  const sessions = new Map()
  const runs = []
  return {
    sessions,
    runs,
    createSession({ title, agent, cwd, modelConfig, role } = {}) {
      const id = `sess-${++seq}`
      sessions.set(id, {
        id,
        title,
        agent,
        cwd,
        modelConfig,
        role,
        running: false,
        lastActivityAt: clock(),
        messages: [],
      })
      return { id }
    },
    getSession(id) {
      const s = sessions.get(id)
      if (!s) return null
      return {
        id: s.id,
        title: s.title,
        agent: s.agent,
        cwd: s.cwd,
        role: s.role,
        is_running: s.running,
        has_output: true,
        last_activity_at: s.lastActivityAt,
        open_tools: 0,
      }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    hasLiveSession: id => sessions.has(id),
    setSessionModelConfig(id, cfg) {
      const s = sessions.get(id)
      if (s) s.modelConfig = cfg
    },
    run(sessionId, prompt, opts = {}) {
      const s = sessions.get(sessionId)
      if (!s) throw new Error(`missing session ${sessionId}`)
      s.running = true
      s.lastActivityAt = clock()
      const run_id = `run-${++seq}`
      runs.push({
        sessionId,
        run_id,
        role: s.role,
        agent: s.agent,
        configId: opts?.modelConfig?.id || s.modelConfig?.id || '',
        modelConfig: opts?.modelConfig || s.modelConfig || null,
        prompt,
      })
      return { run_id }
    },
    async stop(id) {
      const s = sessions.get(id)
      if (s) s.running = false
      return { ok: true }
    },
    complete(id, text) {
      const s = sessions.get(id)
      if (s) {
        s.running = false
        s.messages.push({ role: 'assistant', content: text })
      }
    },
    fail(id) {
      const s = sessions.get(id)
      if (s) s.running = false
    },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

// ── Part 1: Pre-start Quota Avoidance ──────────────────────────────────────────────────────────

test('#251 Part 1 (unit): 新鲜 exhausted 快照平滑跳过首选，不改动配置顺序，保留重置时间说明', () => {
  const now = 1_760_000_000_000
  const resetAt = now + 2 * 3600 * 1000
  const originalConfigs = [
    { id: 'cfg-codex', label: '主力 Codex', harness: 'codex-acp', model: 'gpt-5.4' },
    { id: 'cfg-claude', label: '备选 Claude', harness: 'claude-acp', model: 'claude-sonnet-4-5' },
    { id: 'cfg-kimi', label: '备选 Kimi', harness: 'kimi-acp', model: 'kimi-k2' },
  ]
  const agent = {
    harness: 'codex-acp',
    modelCooldownMinutes: 60,
    quotaCooldownMinutes: 360,
    modelConfigs: normalizeModelConfigs(originalConfigs),
  }
  const orderBefore = agent.modelConfigs.map(c => c.id)

  const snapshots = [
    {
      id: 'qp-codex',
      provider: 'codex',
      label: 'Codex 订阅',
      harness: 'codex-acp',
      enabled: true,
      lastCheckedAt: now - 5 * 60 * 1000,
      status: {
        status: 'ok',
        exhausted: true,
        checkedAt: now - 5 * 60 * 1000,
        windows: [{ id: 'codex-5h', name: '5 小时窗口', usedPct: 100, remainingPct: 0, resetAt }],
      },
    },
    {
      id: 'qp-claude',
      provider: 'claude',
      label: 'Claude 订阅',
      harness: 'claude-acp',
      enabled: true,
      lastCheckedAt: now - 5 * 60 * 1000,
      status: {
        status: 'ok',
        exhausted: false,
        checkedAt: now - 5 * 60 * 1000,
        windows: [{ id: 'claude-5h', name: '5 小时窗口', usedPct: 25, remainingPct: 75, resetAt: now + 3600_000 }],
      },
    },
  ]

  const pick = pickStartConfig({ agent, quotaSnapshots: snapshots, nowMs: now })
  assert.equal(pick.config.id, 'cfg-claude')
  assert.equal(pick.index, 1)
  assert.equal(pick.reason, 'quota-exhausted-skipped')
  assert.equal(pick.quota?.state, 'exhausted')
  assert.equal(pick.quota?.resetAt, resetAt)
  assert.deepEqual(agent.modelConfigs.map(c => c.id), orderBefore, '绝不修改用户配置顺序')

  const note = describeStartPick(pick, 60 * 60 * 1000)
  assert.match(note, /Codex 订阅/)
  assert.match(note, /已耗尽/)
  assert.ok(note.includes(formatShanghaiTime(resetAt)), `note should include Shanghai reset time: ${note}`)
  assert.match(note, /备选 #1/)

  // Fallback with NO quota snapshot (unknown quota != exhausted) is still eligible; exhausted fallback #1 is skipped to #2.
  const bothPrimaryAndFirstExhausted = [
    snapshots[0],
    {
      ...snapshots[1],
      status: { status: 'ok', pace: { status: 'exhausted' }, exhausted: false, checkedAt: now - 2 * 60 * 1000, windows: [] },
    },
  ]
  const pickSecond = pickStartConfig({ agent, quotaSnapshots: bothPrimaryAndFirstExhausted, nowMs: now })
  assert.equal(pickSecond.config.id, 'cfg-kimi', 'pace=exhausted 的备选 #1 也跳过，未知额度的备选 #2 可承接')
  assert.equal(pickSecond.index, 2)
  assert.equal(pickSecond.reason, 'quota-exhausted-skipped')
})

test('#251 Part 1 (fail-safe): 未知/非 ok/禁用/过期/已过重置时间/explicit 均绝对不盲切；无健康备选保持原顺序', () => {
  const now = 1_760_000_000_000
  const agent = {
    harness: 'codex-acp',
    modelCooldownMinutes: 60,
    quotaCooldownMinutes: 360,
    modelConfigs: normalizeModelConfigs([
      { id: 'cfg-codex', label: '主力 Codex', harness: 'codex-acp', model: 'gpt-5.4' },
      { id: 'cfg-claude', label: '备选 Claude', harness: 'claude-acp', model: 'claude-sonnet-4-5' },
    ]),
  }
  const freshExhausted = {
    id: 'qp-codex',
    provider: 'codex',
    label: 'Codex 订阅',
    harness: 'codex-acp',
    enabled: true,
    lastCheckedAt: now - 60_000,
    status: {
      status: 'ok',
      exhausted: true,
      checkedAt: now - 60_000,
      windows: [{ id: 'codex-5h', usedPct: 100, remainingPct: 0, resetAt: now + 3600_000 }],
    },
  }

  // 1) Unknown / non-ok statuses: ready, error, empty, unconfigured, missing checkedAt, disabled
  for (const bad of [
    { ...freshExhausted, status: { status: 'ready', exhausted: true, checkedAt: now - 1000 } },
    { ...freshExhausted, status: { status: 'error', exhausted: true, checkedAt: now - 1000 } },
    { ...freshExhausted, status: { status: 'empty', exhausted: true, checkedAt: now - 1000 } },
    { ...freshExhausted, status: { status: 'unconfigured', exhausted: true, checkedAt: now - 1000 } },
    { ...freshExhausted, lastCheckedAt: 0, status: { status: 'ok', exhausted: true, checkedAt: 0 } },
    { ...freshExhausted, enabled: false },
  ]) {
    assert.equal(evaluateConfigQuota(agent.modelConfigs[0], [bad], { nowMs: now }).state, 'unknown')
    const p = pickStartConfig({ agent, quotaSnapshots: [bad], nowMs: now })
    assert.equal(p.config.id, 'cfg-codex')
    assert.equal(p.reason, '')
  }

  // 2) Stale / expired / future-skewed / past-reset snapshots
  const staleCases = [
    // Exact expiry + 1ms
    { ...freshExhausted, lastCheckedAt: now - DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS - 1, status: { ...freshExhausted.status, checkedAt: now - DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS - 1 } },
    // Explicitly marked stale by mergeQuotaProbeResult
    { ...freshExhausted, status: { ...freshExhausted.status, stale: true } },
    // Future skewed timestamp beyond 60s tolerance
    { ...freshExhausted, lastCheckedAt: now + 120_000, status: { ...freshExhausted.status, checkedAt: now + 120_000 } },
    // Exhausted window already past its resetAt
    { ...freshExhausted, status: { status: 'ok', exhausted: true, checkedAt: now - 60_000, windows: [{ id: 'w5', usedPct: 100, remainingPct: 0, resetAt: now - 1000 }] } },
  ]
  for (const stale of staleCases) {
    assert.equal(evaluateConfigQuota(agent.modelConfigs[0], [stale], { nowMs: now }).state, 'stale')
    const p = pickStartConfig({ agent, quotaSnapshots: [stale], nowMs: now })
    assert.equal(p.config.id, 'cfg-codex', '过期/陈旧/已过重置窗口的读数绝不盲切')
    assert.equal(p.reason, '')
  }

  // Exact boundary (age === maxAgeMs) is still fresh, while non-positive quotaMaxAgeMs fails safe.
  const exactEdge = { ...freshExhausted, lastCheckedAt: now - DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS, status: { ...freshExhausted.status, checkedAt: now - DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS } }
  assert.equal(evaluateConfigQuota(agent.modelConfigs[0], [exactEdge], { nowMs: now }).state, 'exhausted')
  assert.equal(evaluateConfigQuota(agent.modelConfigs[0], [freshExhausted], { nowMs: now, maxAgeMs: 0 }).state, 'stale')

  // Balance-zero exhaustion (no windows) stays exhausted.
  const zeroBalance = {
    id: 'qp-deepseek',
    provider: 'deepseek',
    label: 'DeepSeek 余额',
    harness: '',
    enabled: true,
    status: { status: 'ok', exhausted: true, isAvailable: false, numericBalance: 0, windows: [], checkedAt: now - 1000 },
  }
  assert.equal(evaluateConfigQuota({ harness: 'hermes-acp', model: 'deepseek/deepseek-r1' }, [zeroBalance], { nowMs: now }).state, 'exhausted')

  // 3) Explicit pin MUST be respected even when freshly exhausted
  const explicitPick = pickStartConfig({
    agent,
    preferredConfigId: 'cfg-codex',
    explicit: true,
    quotaSnapshots: [freshExhausted],
    nowMs: now,
  })
  assert.equal(explicitPick.config.id, 'cfg-codex')
  assert.equal(explicitPick.reason, 'explicit-quota-exhausted')
  assert.match(describeStartPick(explicitPick, 60 * 60 * 1000), /本卡指定的配置，仍按指定配置起跑/)

  // 4) No healthy fallback -> keep preferred config and original order
  const allExhausted = [
    freshExhausted,
    {
      id: 'qp-claude',
      provider: 'claude',
      label: 'Claude 订阅',
      harness: 'claude-acp',
      enabled: true,
      status: { status: 'ok', exhausted: true, checkedAt: now - 30_000, windows: [] },
    },
  ]
  const keepOriginal = pickStartConfig({ agent, quotaSnapshots: allExhausted, nowMs: now })
  assert.equal(keepOriginal.config.id, 'cfg-codex')
  assert.equal(keepOriginal.reason, 'all-quota-exhausted')
  assert.match(describeStartPick(keepOriginal, 60 * 60 * 1000), /无健康备选，保持原顺序/)

  // Cooling fallback also disqualifies fallback -> keep preferred
  const coolingFallback = [{ configId: 'cfg-claude', category: 'upstream_fault', failedAt: now - 60_000 }]
  const noFreeFallback = pickStartConfig({ agent, cooldowns: coolingFallback, quotaSnapshots: [freshExhausted], nowMs: now })
  assert.equal(noFreeFallback.config.id, 'cfg-codex')
  assert.equal(noFreeFallback.reason, 'all-quota-exhausted')

  // Primary cooling + fallback #1 freshly exhausted + fallback #2 healthy -> skips both to #2;
  // when only fallback #1 is non-cooling, still prefers non-cooling #1 over cooling primary.
  const threeAgent = {
    harness: 'codex-acp',
    modelCooldownMinutes: 60,
    quotaCooldownMinutes: 360,
    modelConfigs: normalizeModelConfigs([
      { id: 'cfg-codex', harness: 'codex-acp', model: 'gpt-5.4' },
      { id: 'cfg-claude', harness: 'claude-acp', model: 'claude-sonnet-4-5' },
      { id: 'cfg-kimi', harness: 'kimi-acp', model: 'kimi-k2' },
    ]),
  }
  const primaryCooling = [{ configId: 'cfg-codex', category: 'upstream_fault', failedAt: now - 60_000 }]
  const claudeExhausted = {
    id: 'qp-claude',
    provider: 'claude',
    label: 'Claude 订阅',
    harness: 'claude-acp',
    enabled: true,
    status: { status: 'ok', exhausted: true, checkedAt: now - 30_000, windows: [] },
  }
  const skipBoth = pickStartConfig({ agent: threeAgent, cooldowns: primaryCooling, quotaSnapshots: [claudeExhausted], nowMs: now })
  assert.equal(skipBoth.config.id, 'cfg-kimi')
  assert.equal(skipBoth.reason, 'skipped')

  const twoOnlyNonCooling = pickStartConfig({ agent, cooldowns: primaryCooling, quotaSnapshots: [claudeExhausted], nowMs: now })
  assert.equal(twoOnlyNonCooling.config.id, 'cfg-claude')
  assert.equal(twoOnlyNonCooling.reason, 'skipped')

  // 5) Regional Kimi & harness scoping isolation
  const kimiCnCfg = { id: 'c-cn', harness: 'hermes-acp', provider: 'kimi-coding-cn', model: 'kimi-k2' }
  const kimiIntlRow = { id: 'qp-kimi-intl', provider: 'kimi-coding', harness: '', status: { status: 'ok', exhausted: true, checkedAt: now - 1000 } }
  assert.deepEqual(matchQuotaProvidersForConfig(kimiCnCfg, [kimiIntlRow]), [])
  assert.equal(evaluateConfigQuota(kimiCnCfg, [kimiIntlRow], { nowMs: now }).state, 'unknown')
})

// ── Part 2: Cross-Family Review Soft Preference ────────────────────────────────────────────────

test('#251 Part 2 (unit): 模型家族识别与跨家族软偏好/冷却回退/显式 pin 保护', () => {
  assert.equal(detectModelFamily({ harness: 'codex-acp', model: 'gpt-5.4' }), 'openai')
  assert.equal(detectModelFamily({ harness: 'codex-acp', model: '' }), 'openai')
  assert.equal(detectModelFamily({ harness: 'claude-acp', model: 'claude-sonnet-4-5' }), 'anthropic')
  assert.equal(detectModelFamily({ harness: 'antigravity-cli', model: 'claude-opus-4-6' }), 'anthropic')
  assert.equal(detectModelFamily({ harness: 'antigravity-cli', model: 'gemini-2.5-pro' }), 'google')
  assert.equal(detectModelFamily({ harness: 'antigravity-cli', model: '' }), 'google')
  assert.equal(detectModelFamily({ harness: 'hermes-acp', provider: 'custom:demo', model: 'custom:demo:qwen3-coder' }), 'qwen')
  assert.equal(detectModelFamily({ harness: 'hermes-acp', provider: 'openrouter', model: 'deepseek/deepseek-r1' }), 'deepseek')
  assert.equal(detectModelFamily({ harness: 'hermes-acp', provider: 'kimi-coding-cn', model: 'kimi-k2' }), 'moonshot')
  assert.equal(detectModelFamily({ harness: 'hermes-acp', model: 'glm5' }), 'zhipu')
  assert.equal(detectModelFamily({ harness: 'hermes-acp', model: 'gpt4o' }), 'openai')
  assert.equal(detectModelFamily({ harness: 'hermes-acp', model: 'o3-mini' }), 'openai')
  assert.equal(detectModelFamily({ harness: 'hermes-acp', model: 'm-1' }), '')

  const now = 1_760_000_000_000
  const reviewer = {
    harness: 'codex-acp',
    modelCooldownMinutes: 60,
    quotaCooldownMinutes: 360,
    modelConfigs: normalizeModelConfigs([
      { id: 'rev-openai', label: '审查 Codex', harness: 'codex-acp', model: 'gpt-5.4' },
      { id: 'rev-claude', label: '审查 Claude', harness: 'claude-acp', model: 'claude-sonnet-4-5' },
      { id: 'rev-gemini', label: '审查 Gemini', harness: 'antigravity-cli', model: 'gemini-2.5-pro' },
    ]),
  }

  // 1) Builder used openai -> soft preference picks rev-claude (anthropic)
  const crossPick = pickStartConfig({ agent: reviewer, avoidFamily: 'openai', nowMs: now })
  assert.equal(crossPick.config.id, 'rev-claude')
  assert.equal(crossPick.index, 1)
  assert.equal(crossPick.reason, 'cross-family')
  assert.equal(crossPick.crossFamily?.status, 'selected')
  assert.equal(crossPick.crossFamily?.buildFamily, 'openai')
  assert.equal(crossPick.crossFamily?.selectedFamily, 'anthropic')
  assert.match(describeStartPick(crossPick, 3600_000), /跨家族审查软偏好/)

  // 2) Preferred already cross-family (builder used deepseek) -> stays on preferred with matched status
  const naturalCross = pickStartConfig({ agent: reviewer, avoidFamily: 'deepseek', nowMs: now })
  assert.equal(naturalCross.config.id, 'rev-openai')
  assert.equal(naturalCross.reason, '')
  assert.equal(naturalCross.crossFamily?.status, 'matched')

  // 3) First cross-family (claude) cooling -> skips to second cross-family (gemini)
  const claudeCooling = [{ configId: 'rev-claude', category: 'rate_limited', failedAt: now - 60_000 }]
  const secondCross = pickStartConfig({ agent: reviewer, avoidFamily: 'openai', cooldowns: claudeCooling, nowMs: now })
  assert.equal(secondCross.config.id, 'rev-gemini')
  assert.equal(secondCross.reason, 'cross-family')
  assert.equal(secondCross.crossFamily?.selectedFamily, 'google')

  // 4) ALL cross-family configs unavailable (claude cooling + gemini freshly exhausted) -> falls back to rev-openai with clear reason
  const geminiExhausted = [{
    id: 'qp-ag',
    provider: 'antigravity',
    label: '谷歌反重力',
    harness: 'antigravity-cli',
    enabled: true,
    status: { status: 'ok', exhausted: true, checkedAt: now - 60_000, windows: [] },
  }]
  const fallbackSame = pickStartConfig({
    agent: reviewer,
    avoidFamily: 'openai',
    cooldowns: claudeCooling,
    quotaSnapshots: geminiExhausted,
    nowMs: now,
  })
  assert.equal(fallbackSame.config.id, 'rev-openai')
  assert.equal(fallbackSame.reason, 'cross-family-fallback')
  assert.equal(fallbackSame.crossFamily?.status, 'fallback')
  assert.equal(fallbackSame.crossFamily?.coolingCount, 1)
  assert.equal(fallbackSame.crossFamily?.exhaustedCount, 1)
  const fallbackNote = describeStartPick(fallbackSame, 3600_000)
  assert.match(fallbackNote, /处于冷却期/)
  assert.match(fallbackNote, /额度已耗尽/)
  assert.match(fallbackNote, /自动回退/)

  // 5) Explicit pin to same-family config is NEVER overridden by cross-family preference
  const explicitSame = pickStartConfig({
    agent: reviewer,
    preferredConfigId: 'rev-openai',
    explicit: true,
    avoidFamily: 'openai',
    nowMs: now,
  })
  assert.equal(explicitSame.config.id, 'rev-openai')
  assert.equal(explicitSame.reason, '')

  // 5b) No cross-family candidate in chain -> explicit no-candidate fallback reason
  const sameOnlyReviewer = {
    harness: 'codex-acp',
    modelConfigs: normalizeModelConfigs([{ id: 'rev-only-openai', harness: 'codex-acp', model: 'gpt-5.4' }]),
  }
  const noCross = pickStartConfig({ agent: sameOnlyReviewer, avoidFamily: 'openai', nowMs: now })
  assert.equal(noCross.config.id, 'rev-only-openai')
  assert.equal(noCross.reason, 'cross-family-fallback')
  assert.equal(noCross.crossFamily?.status, 'no-candidate')
  assert.match(describeStartPick(noCross, 3600_000), /无异家族模型配置/)

  // 6) selectNextFallbackConfig prefers untried cross-family and still terminates cleanly (no ping-pong)
  const fb1 = selectNextFallbackConfig({
    agent: { ...reviewer, modelCooldownMinutes: 0 },
    failedConfigId: 'rev-claude',
    avoidFamily: 'openai',
    excludeConfigIds: ['rev-claude'],
    nowMs: now,
  })
  assert.equal(fb1?.config.id, 'rev-gemini', '先挑剩余未试过的异家族配置')
  const fb2 = selectNextFallbackConfig({
    agent: { ...reviewer, modelCooldownMinutes: 0 },
    failedConfigId: 'rev-gemini',
    avoidFamily: 'openai',
    excludeConfigIds: ['rev-claude', 'rev-gemini'],
    nowMs: now,
  })
  assert.equal(fb2?.config.id, 'rev-openai', '异家族用完后回退同家族')
  const fb3 = selectNextFallbackConfig({
    agent: { ...reviewer, modelCooldownMinutes: 0 },
    failedConfigId: 'rev-openai',
    avoidFamily: 'openai',
    excludeConfigIds: ['rev-claude', 'rev-gemini', 'rev-openai'],
    nowMs: now,
  })
  assert.equal(fb3, null, '全部试过后终止，无 ping-pong')

  // 7) selectNextFallbackConfig with quotaSnapshots: skips exhausted cross-family and picks healthy cross-family before same-family
  const claudeExhausted = {
    id: 'qp-claude',
    provider: 'claude',
    label: 'Claude 订阅',
    harness: 'claude-acp',
    enabled: true,
    status: { status: 'ok', exhausted: true, checkedAt: now - 30_000, windows: [] },
  }
  const fbQuotaCross = selectNextFallbackConfig({
    agent: { ...reviewer, modelCooldownMinutes: 0 },
    failedConfigId: 'rev-claude',
    avoidFamily: 'openai',
    quotaSnapshots: [claudeExhausted],
    excludeConfigIds: [],
    nowMs: now,
  })
  assert.equal(fbQuotaCross?.config.id, 'rev-gemini', '带额度快照故障转移时仍优先选健康的异家族而非同家族 rev-openai')
})

// ── Part 3: Incremental Review Handoff (Git + Prompt) ──────────────────────────────────────────

test('#251 Part 3 (git + prompt): 线性返工增量、分支重写 range-diff、不可达 SHA 兜底与提示词前置', async t => {
  const { root } = tempDir(t, 'ic-k251-git-')
  const repoDir = join(root, 'repo')
  const baseSha = await initRepo(repoDir)

  // Branch commit C1 (round 1 reviewed commit)
  await git(repoDir, ['checkout', '-b', 'feat/k251-demo'])
  writeFileSync(join(repoDir, 'a.mjs'), 'export const a = 1\n')
  await git(repoDir, ['add', '-A'])
  await git(repoDir, ['commit', '-m', 'feat: round 1 implementation'])
  const sha1 = await git(repoDir, ['rev-parse', 'HEAD'])

  // Identical SHA -> unchanged
  const unchanged = await inspectIncrementalReviewHandoff({ worktreePath: repoDir, prevHeadSha: sha1, headSha: sha1, baseSha })
  assert.equal(unchanged.available, true)
  assert.equal(unchanged.status, 'unchanged')
  assert.equal(unchanged.commitCount, 0)

  // Linear rework commits C2, C3
  writeFileSync(join(repoDir, 'a.mjs'), 'export const a = 2\nexport const guard = true\n')
  await git(repoDir, ['add', '-A'])
  await git(repoDir, ['commit', '-m', 'fix: address round 1 boundary check'])
  writeFileSync(join(repoDir, 'b.mjs'), 'export const b = 3\n')
  await git(repoDir, ['add', '-A'])
  await git(repoDir, ['commit', '-m', 'test: add regression coverage'])
  const sha3 = await git(repoDir, ['rev-parse', 'HEAD'])

  const inc = await inspectIncrementalReviewHandoff({ worktreePath: repoDir, prevHeadSha: sha1, headSha: sha3, baseSha })
  assert.equal(inc.available, true)
  assert.equal(inc.status, 'incremental')
  assert.equal(inc.rewritten, false)
  assert.equal(inc.commitCount, 2)
  assert.match(inc.commits, /fix: address round 1 boundary check/)
  assert.match(inc.commits, /test: add regression coverage/)
  assert.match(inc.diffStat, /a\.mjs/)
  assert.match(inc.diffStat, /b\.mjs/)

  // Prompt places incremental handoff BEFORE spec and full diff summary while keeping full diff & verdict rules
  const prompt = buildReviewPrompt({
    todo: { id: 'td-1', number: 251, title: 'demo', kind: 'code', spec: 'SPEC_BODY', worktreePath: repoDir, baseSha },
    project: { id: 'p-1', name: 'demo', defaultBranch: 'main' },
    headSha: sha3,
    diffSummary: 'A a.mjs (+2/-0)\nA b.mjs (+1/-0)',
    routingNote: '跨家族软偏好说明',
    reviewHandoff: {
      previousHeadSha: sha1,
      previousVerdict: 'CHANGES_REQUESTED',
      previousChangesRequestedSummary: '1. a.mjs 缺少 guard 边界检查。',
      git: inc,
    },
  })
  const idxHandoff = prompt.indexOf('## 增量审查交接')
  const idxSpec = prompt.indexOf('## 任务规格')
  const idxFullDiff = prompt.indexOf('## 变更摘要')
  assert.ok(idxHandoff > 0, 'prompt contains incremental handoff heading')
  assert.ok(idxHandoff < idxSpec && idxSpec < idxFullDiff, 'incremental handoff is prepended before spec and full diff summary')
  assert.match(prompt, /审查模型选型: 跨家族软偏好说明/)
  assert.match(prompt, /1\. a\.mjs 缺少 guard 边界检查。/)
  assert.match(prompt, /git log --oneline/)
  assert.match(prompt, /git diff --stat/)
  assert.match(prompt, /全量只读核对能力/)
  assert.match(prompt, /VERDICT: APPROVED/)

  // First round prompt (reviewHandoff=null) omits incremental handoff completely
  const round1Prompt = buildReviewPrompt({
    todo: { id: 'td-1', number: 251, title: 'demo', kind: 'code', spec: 'SPEC_BODY', worktreePath: repoDir, baseSha },
    project: { id: 'p-1', name: 'demo', defaultBranch: 'main' },
    headSha: sha1,
    diffSummary: 'A a.mjs (+1/-0)',
  })
  assert.equal(round1Prompt.includes('## 增量审查交接'), false)

  // Branch rewrite via git commit --amend -> rewritten + range-diff
  writeFileSync(join(repoDir, 'b.mjs'), 'export const b = 4\n')
  await git(repoDir, ['add', '-A'])
  await git(repoDir, ['commit', '--amend', '-m', 'test: rewritten regression coverage'])
  const shaRewritten = await git(repoDir, ['rev-parse', 'HEAD'])

  const rw = await inspectIncrementalReviewHandoff({ worktreePath: repoDir, prevHeadSha: sha3, headSha: shaRewritten, baseSha })
  assert.equal(rw.available, true)
  assert.equal(rw.status, 'rewritten')
  assert.equal(rw.rewritten, true)
  assert.equal(rw.rangeDiffAvailable, true)
  assert.match(rw.rangeDiff, /rewritten regression coverage/)
  assert.match(rw.diffStat, /b\.mjs/)

  const rwPrompt = buildReviewPrompt({
    todo: { id: 'td-1', number: 251, title: 'demo', kind: 'code', worktreePath: repoDir, baseSha },
    project: { id: 'p-1', name: 'demo', defaultBranch: 'main' },
    headSha: shaRewritten,
    diffSummary: 'A a.mjs (+2/-0)\nA b.mjs (+1/-0)',
    reviewHandoff: {
      previousHeadSha: sha3,
      previousVerdict: 'CHANGES_REQUESTED',
      previousChangesRequestedSummary: '请修正 b.mjs 常量。',
      git: rw,
    },
  })
  assert.match(rwPrompt, /分支重写对照（`git range-diff`）/)
  assert.match(rwPrompt, /rewritten regression coverage/)

  // Missing / unreachable prevHeadSha & flag-like injection are handled safely
  const missing = await inspectIncrementalReviewHandoff({
    worktreePath: repoDir,
    prevHeadSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    headSha: shaRewritten,
    baseSha,
  })
  assert.equal(missing.available, true)
  assert.equal(missing.status, 'missing_prev')
  assert.equal(missing.rewritten, true)
  assert.match(missing.note, /已不可达/)

  const badRef = await inspectIncrementalReviewHandoff({
    worktreePath: repoDir,
    prevHeadSha: '--exec=evil',
    headSha: shaRewritten,
    baseSha,
  })
  assert.equal(badRef.status, 'missing_prev')

  // Truncation disclosures (#186) & legacy review without SHA
  const longPrompt = buildReviewPrompt({
    todo: { id: 'td-1', number: 251, title: 'demo', kind: 'code', worktreePath: repoDir, baseSha },
    project: { id: 'p-1', name: 'demo', defaultBranch: 'main' },
    headSha: shaRewritten,
    reviewHandoff: {
      previousHeadSha: sha1,
      previousVerdict: 'CHANGES_REQUESTED',
      previousChangesRequestedSummary: 'legacy',
      git: {
        available: true,
        status: 'rewritten',
        prevHeadSha: sha1,
        headSha: shaRewritten,
        commits: 'c'.repeat(REVIEW_HANDOFF_COMMITS_CHARS + 50),
        diffStat: 's'.repeat(REVIEW_HANDOFF_STAT_CHARS + 50),
        rangeDiff: 'r'.repeat(REVIEW_HANDOFF_RANGE_DIFF_CHARS + 50),
        rangeDiffAvailable: true,
        rewritten: true,
        note: 'rewritten',
      },
    },
  })
  assert.match(longPrompt, /增量提交列表已截断/)
  assert.match(longPrompt, /增量统计已截断/)
  assert.match(longPrompt, /range-diff 已截断/)

  const legacyPrompt = buildReviewPrompt({
    todo: { id: 'td-legacy', number: 99, title: 'legacy', kind: 'code', worktreePath: repoDir, baseSha },
    project: { id: 'p-1', name: 'demo', defaultBranch: 'main' },
    headSha: shaRewritten,
    reviewHandoff: {
      previousHeadSha: '',
      previousVerdict: 'CHANGES_REQUESTED',
      previousChangesRequestedSummary: '旧审查记录里的退回意见',
      git: null,
    },
  })
  assert.match(legacyPrompt, /兼容旧审查记录/)
  assert.match(legacyPrompt, /旧审查记录里的退回意见/)

  // Rewritten branch without range-diff produces explicit fallback note
  const rwNoRdPrompt = buildReviewPrompt({
    todo: { id: 'td-rw', number: 100, title: 'rw', kind: 'code', worktreePath: repoDir, baseSha },
    project: { id: 'p-1', name: 'demo', defaultBranch: 'main' },
    headSha: shaRewritten,
    reviewHandoff: {
      previousHeadSha: sha3,
      previousVerdict: 'CHANGES_REQUESTED',
      previousChangesRequestedSummary: 'rewrite note',
      git: {
        available: true,
        status: 'rewritten',
        prevHeadSha: sha3,
        headSha: shaRewritten,
        commits: '',
        diffStat: 'b.mjs | 2 +-',
        rangeDiff: '',
        rangeDiffAvailable: false,
        rewritten: true,
        note: 'range-diff 不可用',
      },
    },
  })
  assert.match(rwNoRdPrompt, /分支重写兜底说明/)

  // Rebase onto advanced main -> range-diff compares old baseSha..prev against new diffBaseSha..HEAD
  await git(repoDir, ['checkout', 'main'])
  writeFileSync(join(repoDir, 'main-only.mjs'), 'export const m = 1\n')
  await git(repoDir, ['add', '-A'])
  await git(repoDir, ['commit', '-m', 'chore: main advanced'])
  const newMainSha = await git(repoDir, ['rev-parse', 'HEAD'])
  await git(repoDir, ['checkout', 'feat/k251-demo'])
  await git(repoDir, ['rebase', 'main'])
  const rebasedHead = await git(repoDir, ['rev-parse', 'HEAD'])

  const rebased = await inspectIncrementalReviewHandoff({
    worktreePath: repoDir,
    prevHeadSha: shaRewritten,
    headSha: rebasedHead,
    baseSha,
    diffBaseSha: newMainSha,
  })
  assert.equal(rebased.available, true)
  assert.equal(rebased.status, 'rewritten')
  assert.equal(rebased.rangeDiffAvailable, true)
  assert.match(rebased.rangeDiff, /rewritten regression coverage/)
})

// ── End-to-End Orchestrator Integration ────────────────────────────────────────────────────────

async function setupOrchestrator(t, { withGitRepo = true } = {}) {
  const { root, defer } = tempDir(t, 'ic-k251-e2e-')
  let now = 1_760_000_000_000
  const clock = () => now
  const runtime = makeFakeRuntime({ clock })
  const repoPath = join(root, 'repo')
  if (withGitRepo) await initRepo(repoPath)

  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    adapters: new Map(),
    defaultHarness: 'codex-acp',
    clock,
    log: quiet,
    quotaExhaustionProbe: async () => ({ exhausted: false, detail: 'stub' }),
  })
  defer(() => engine.dispose())
  const db = engine.db
  db.updateSettings({ maxConcurrentBuilds: 4 })

  const builderConfigs = [
    { id: 'bld-codex', label: '主程 Codex', harness: 'codex-acp', model: 'gpt-5.4' },
    { id: 'bld-claude', label: '主程 Claude', harness: 'claude-acp', model: 'claude-sonnet-4-5' },
  ]
  const reviewerConfigs = [
    { id: 'rev-codex', label: '审查 Codex', harness: 'codex-acp', model: 'gpt-5.4' },
    { id: 'rev-claude', label: '审查 Claude', harness: 'claude-acp', model: 'claude-sonnet-4-5' },
  ]
  db.saveAgent({ ...db.getAgent('agent-builder'), harness: 'codex-acp', modelConfigs: builderConfigs, autoFallback: true })
  db.saveAgent({ ...db.getAgent('agent-reviewer'), harness: 'codex-acp', modelConfigs: reviewerConfigs, autoFallback: true })

  const { project } = await engine.dispatchRpc('add-project', {
    name: 'k251-e2e',
    repoPath: withGitRepo ? repoPath : '',
    defaultBranch: 'main',
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
    testCommand: '',
    autoMergeAfterReview: false,
  })
  const completeLast = async text => {
    const run = runtime.runs.at(-1)
    runtime.complete(run.sessionId, text)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run.sessionId, runId: run.run_id, model: run.modelConfig?.model || '' } })
  }
  const setNow = v => { now = v }
  return { engine, db, o: engine.orchestrator, runtime, project, repoPath, completeLast, clock, setNow }
}

test('#251 E2E: 起跑前额度避让（新鲜跳过 + 过期不切 + explicit 尊重 + 顺序不变）', async t => {
  const ctx = await setupOrchestrator(t, { withGitRepo: false })
  const now = ctx.clock()
  const resetAt = now + 90 * 60 * 1000

  ctx.db.saveQuotaProvider({
    id: 'qp-codex',
    provider: 'codex',
    label: 'Codex 订阅',
    harness: 'codex-acp',
    enabled: true,
    lastCheckedAt: now - 3 * 60 * 1000,
    status: {
      status: 'ok',
      exhausted: true,
      checkedAt: now - 3 * 60 * 1000,
      windows: [{ id: 'codex-5h', usedPct: 100, remainingPct: 0, resetAt }],
    },
  })

  // 1) Fresh exhausted primary -> startBuild smoothly skips to bld-claude and logs reason in timeline
  const c1 = (await ctx.o.createTodo({ projectId: ctx.project.id, title: 'quota skip build', kind: 'research', spec: 'spec 1' })).todo
  const start1 = await ctx.o.startBuild({ todoId: c1.id })
  assert.equal(start1.configId, 'bld-claude')
  assert.equal(start1.startPick?.reason, 'quota-exhausted-skipped')
  assert.equal(ctx.runtime.runs.at(-1).configId, 'bld-claude')
  const after1 = ctx.db.getTodo(c1.id)
  const routeEntry = (after1.timeline || []).find(e => e.kind === 'routing.pick')
  assert.ok(routeEntry, 'timeline records routing.pick entry')
  assert.equal(routeEntry.routingReason, 'quota-exhausted-skipped')
  assert.match(routeEntry.event, /Codex 订阅.*已耗尽/)
  assert.ok(routeEntry.event.includes(formatShanghaiTime(resetAt)))
  assert.deepEqual(ctx.db.getAgent('agent-builder').modelConfigs.map(c => c.id), ['bld-codex', 'bld-claude'], '用户配置顺序不被修改')

  // 2) Explicit configId -> respects bld-codex even while freshly exhausted
  const c2 = (await ctx.o.createTodo({ projectId: ctx.project.id, title: 'explicit pin build', kind: 'research', spec: 'spec 2' })).todo
  const start2 = await ctx.o.startBuild({ todoId: c2.id, configId: 'bld-codex', explicitConfig: true })
  assert.equal(start2.configId, 'bld-codex')
  assert.equal(start2.startPick?.reason, 'explicit-quota-exhausted')
  assert.equal(ctx.runtime.runs.at(-1).configId, 'bld-codex')

  // 3) Advance clock past DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS -> stale snapshot MUST NOT trigger skip
  ctx.setNow(now + DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS + 60_000)
  const c3 = (await ctx.o.createTodo({ projectId: ctx.project.id, title: 'expired snapshot build', kind: 'research', spec: 'spec 3' })).todo
  const start3 = await ctx.o.startBuild({ todoId: c3.id })
  assert.equal(start3.configId, 'bld-codex', '过期额度快照绝不盲切')
  assert.equal(start3.startPick, undefined)
})

test('#251 E2E: 跨家族审查软偏好 + 冷却回退 + 禁自审/只读/reviewSha 强绑定 + 多轮增量交接与分支重写', async t => {
  const ctx = await setupOrchestrator(t, { withGitRepo: true })
  const todo = (await ctx.o.createTodo({
    projectId: ctx.project.id,
    title: 'cross-family and incremental review',
    kind: 'code',
    spec: '实现功能并补全边界检查',
  })).todo

  // Build with bld-codex (openai family)
  const buildStart = await ctx.o.startBuild({ todoId: todo.id })
  assert.equal(buildStart.configId, 'bld-codex')
  const wt = ctx.db.getTodo(todo.id).worktreePath
  writeFileSync(join(wt, 'feature.mjs'), 'export function calc(x) { return x + 1 }\n')
  await ctx.completeLast('已完成初版 feature.mjs。')
  assert.equal(ctx.db.getTodo(todo.id).phase, 'review')

  // Guard check: Chief attempting self-review is strictly forbidden (both explicit non-reviewer & same-id reviewer)
  await assert.rejects(
    () => ctx.o.runIndependentReview({ todoId: todo.id, reviewerAgentId: 'agent-builder', caller: 'chief' }),
    err => err.code === 'AGENT_DISPATCH_FORBIDDEN' && err.status === 403,
  )
  const selfRevCard = (await ctx.o.createTodo({
    projectId: ctx.project.id,
    title: 'same-id reviewer guard',
    kind: 'research',
    spec: 'guard check',
    agentId: 'agent-reviewer',
  })).todo
  ctx.db.updateTodo(selfRevCard.id, { phase: 'review', agentId: 'agent-reviewer' })
  await assert.rejects(
    () => ctx.o.runIndependentReview({ todoId: selfRevCard.id, caller: 'chief' }),
    err => err.code === 'AGENT_DISPATCH_FORBIDDEN' && err.status === 403,
  )

  // Round 1 review: builder used openai -> reviewer softly picks rev-claude (anthropic)
  const rev1 = await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  const rev1Run = ctx.runtime.runs.at(-1)
  assert.equal(rev1Run.configId, 'rev-claude', '跨家族软偏好跳过同家族 rev-codex，优先选用 rev-claude')
  assert.equal(rev1Run.role, 'reviewer', '独立审查会话保持只读 reviewer 角色')
  assert.equal(rev1.startPick?.reason, 'cross-family')
  assert.equal(rev1.startPick?.crossFamily?.buildFamily, 'openai')
  assert.equal(rev1.startPick?.crossFamily?.selectedFamily, 'anthropic')
  assert.equal(rev1Run.prompt.includes('## 增量审查交接'), false, '首轮审查无增量交接段')
  assert.match(rev1Run.prompt, /跨家族审查软偏好/)
  const sha1 = rev1.headSha
  assert.ok(sha1)

  const round1Issues = '1. feature.mjs 未校验非数字输入，请补充 Number.isFinite 防护。\nVERDICT: CHANGES_REQUESTED'
  await ctx.completeLast(round1Issues)
  const afterRev1 = ctx.db.getTodo(todo.id)
  assert.equal(afterRev1.phase, 'review')
  assert.equal(afterRev1.reviewSha, '')
  assert.equal(afterRev1.review?.verdict, 'CHANGES_REQUESTED')
  assert.equal(afterRev1.review?.headSha, sha1)
  assert.equal(afterRev1.review?.routing?.reason, 'cross-family')
  assert.ok((afterRev1.timeline || []).some(e => e.kind === 'routing.pick' && e.routingReason === 'cross-family'))

  // Rework commit C2 on worktree
  writeFileSync(join(wt, 'feature.mjs'), 'export function calc(x) { if (!Number.isFinite(x)) throw new TypeError("x"); return x + 1 }\n')
  await git(wt, ['add', '-A'])
  await git(wt, ['commit', '-m', 'fix: validate finite input in feature.mjs'])
  const sha2 = await git(wt, ['rev-parse', 'HEAD'])

  // Cool down rev-claude so Round 2 must automatically fall back to rev-codex with clear explanation!
  ctx.db.recordConfigCooldown({ agentId: 'agent-reviewer', configId: 'rev-claude', category: 'rate_limited', reason: 'HTTP 429' })

  // Round 2 review: falls back to rev-codex + prepends incremental handoff (sha1..sha2 + round 1 CHANGES_REQUESTED summary)
  const rev2 = await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  const rev2Run = ctx.runtime.runs.at(-1)
  assert.equal(rev2Run.configId, 'rev-codex', '异家族冷却时自动回退至同家族 rev-codex')
  assert.equal(rev2.startPick?.reason, 'cross-family-fallback')
  assert.equal(rev2.startPick?.crossFamily?.status, 'fallback')
  assert.equal(rev2.handoff?.status, 'incremental')
  assert.equal(rev2.handoff?.previousHeadSha, sha1)
  assert.equal(rev2.handoff?.commitCount, 1)

  const idxHandoff = rev2Run.prompt.indexOf('## 增量审查交接')
  const idxFullDiff = rev2Run.prompt.indexOf('## 变更摘要')
  assert.ok(idxHandoff > 0 && idxHandoff < idxFullDiff, '重审提示前置增量交接段并保留全量变更摘要')
  assert.match(rev2Run.prompt, /feature\.mjs 未校验非数字输入/)
  assert.match(rev2Run.prompt, /fix: validate finite input in feature\.mjs/)
  assert.match(rev2Run.prompt, /git diff --stat/)
  assert.match(rev2Run.prompt, /跨家族审查回退/)

  // Settle Round 2 as APPROVED -> verify previousHeadSha, previousChangesRequestedSummary, and strong reviewSha binding
  await ctx.completeLast('边界防护已到位。\nVERDICT: APPROVED')
  const afterRev2 = ctx.db.getTodo(todo.id)
  assert.equal(afterRev2.phase, 'review')
  assert.equal(afterRev2.reviewSha, sha2, 'reviewSha 强绑定未弱化')
  assert.equal(afterRev2.review?.verdict, 'APPROVED')
  assert.equal(afterRev2.review?.headSha, sha2)
  assert.equal(afterRev2.review?.previousHeadSha, sha1)
  assert.match(afterRev2.review?.previousChangesRequestedSummary || '', /feature\.mjs 未校验非数字输入/)
  assert.equal(afterRev2.review?.handoff?.status, 'incremental')
  assert.equal(afterRev2.review?.routing?.reason, 'cross-family-fallback')
  assert.ok((afterRev2.timeline || []).some(e => e.kind === 'routing.pick' && e.routingReason === 'cross-family-fallback'))
  assert.ok((afterRev2.timeline || []).some(e => e.kind === 'review.handoff' && e.handoffStatus === 'incremental'))

  // Round 3: amend commit (branch history rewrite) + stale worktree check during review
  writeFileSync(join(wt, 'feature.mjs'), 'export function calc(x) { if (!Number.isFinite(x)) throw new RangeError("x"); return x + 1 }\n')
  await git(wt, ['add', '-A'])
  await git(wt, ['commit', '--amend', '-m', 'fix: amend input validation to RangeError'])
  const sha3 = await git(wt, ['rev-parse', 'HEAD'])

  const rev3 = await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  const rev3Run = ctx.runtime.runs.at(-1)
  assert.equal(rev3.handoff?.status, 'rewritten')
  assert.equal(rev3.handoff?.rewritten, true)
  assert.match(rev3Run.prompt, /分支重写对照（`git range-diff`）/)
  assert.match(rev3Run.prompt, /amend input validation to RangeError/)

  // Dirty worktree mid-review -> reviewSha binding MUST invalidate the review!
  writeFileSync(join(wt, 'stray.txt'), 'dirty\n')
  await ctx.completeLast('看起来可以。\nVERDICT: APPROVED')
  const afterStale = ctx.db.getTodo(todo.id)
  assert.equal(afterStale.phase, 'failed')
  assert.equal(afterStale.reviewSha, '', '审查期间脏工作树仍严格作废 reviewSha')
  assert.equal(afterStale.review?.stale, true)
  assert.equal(afterStale.review?.headSha, sha3)
})

test('#251 E2E: 中间轮 INCONCLUSIVE 透传上轮 CHANGES_REQUESTED 基线，兼容无 headSha 旧审查记录', async t => {
  const ctx = await setupOrchestrator(t, { withGitRepo: true })
  const todo = (await ctx.o.createTodo({
    projectId: ctx.project.id,
    title: 'inconclusive carryover and legacy compat',
    kind: 'code',
    spec: 'spec',
  })).todo
  await ctx.o.startBuild({ todoId: todo.id })
  const wt = ctx.db.getTodo(todo.id).worktreePath
  writeFileSync(join(wt, 'x.mjs'), 'export const x = 1\n')
  await ctx.completeLast('done')

  // Round 1 -> CHANGES_REQUESTED at sha1
  const r1 = await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  const sha1 = r1.headSha
  await ctx.completeLast('x.mjs 需要导出 y。\nVERDICT: CHANGES_REQUESTED')

  // Rework commit -> sha2
  writeFileSync(join(wt, 'x.mjs'), 'export const x = 1\nexport const y = 2\n')
  await git(wt, ['add', '-A'])
  await git(wt, ['commit', '-m', 'feat: export y'])
  const sha2 = await git(wt, ['rev-parse', 'HEAD'])

  // Round 2 -> INCONCLUSIVE (turn 1 + auto-nudge turn 2 both missing VERDICT)
  await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  await ctx.completeLast('先看了一遍代码。')
  await ctx.completeLast('还是没有写裁决行。')
  const afterInc = ctx.db.getTodo(todo.id)
  assert.equal(afterInc.review?.verdict, 'INCONCLUSIVE')
  assert.equal(afterInc.review?.previousChangesRequestedHeadSha, sha1)

  // Round 3 -> still compares sha1..sha2 and shows Round 1 CHANGES_REQUESTED summary!
  const r3 = await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  const r3Run = ctx.runtime.runs.at(-1)
  assert.equal(r3.handoff?.previousHeadSha, sha1)
  assert.equal(r3.handoff?.status, 'incremental')
  assert.equal(r3.headSha, sha2)
  assert.match(r3Run.prompt, /x\.mjs 需要导出 y/)
  assert.match(r3Run.prompt, /feat: export y/)
  await ctx.completeLast('通过。\nVERDICT: APPROVED')

  // Legacy todo.review (no headSha, no new fields) -> runs cleanly without crashing and surfaces legacy summary
  ctx.db.updateTodo(todo.id, {
    phase: 'review',
    reviewSha: '',
    review: { verdict: 'CHANGES_REQUESTED', explicit: true, summary: '旧版无 SHA 审查问题说明', reviewedAt: ctx.clock() - 10_000 },
  })
  const legacyRun = await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  assert.equal(legacyRun.handoff?.status, 'legacy_no_sha')
  const legacyPrompt = ctx.runtime.runs.at(-1).prompt
  assert.match(legacyPrompt, /兼容旧审查记录/)
  assert.match(legacyPrompt, /旧版无 SHA 审查问题说明/)
  await ctx.completeLast('旧记录兼容通过。\nVERDICT: APPROVED')
  assert.equal(ctx.db.getTodo(todo.id).review?.verdict, 'APPROVED')
})

test('#251 E2E (故障注入): 审查失败注入依次按跨家族优先故障转移，并保留增量审查交接', async t => {
  const ctx = await setupOrchestrator(t, { withGitRepo: true })
  ctx.db.saveAgent({
    ...ctx.db.getAgent('agent-reviewer'),
    harness: 'codex-acp',
    autoFallback: true,
    modelCooldownMinutes: 60,
    modelConfigs: [
      { id: 'rev-codex', label: '审查 Codex', harness: 'codex-acp', model: 'gpt-5.4' },
      { id: 'rev-claude', label: '审查 Claude', harness: 'claude-acp', model: 'claude-sonnet-4-5' },
      { id: 'rev-gemini', label: '审查 Gemini', harness: 'antigravity-cli', model: 'gemini-2.5-pro' },
    ],
  })

  const todo = (await ctx.o.createTodo({
    projectId: ctx.project.id,
    title: 'failover with cross-family and handoff',
    kind: 'code',
    spec: 'spec',
  })).todo
  await ctx.o.startBuild({ todoId: todo.id })
  const wt = ctx.db.getTodo(todo.id).worktreePath
  writeFileSync(join(wt, 'mod.mjs'), 'export const v = 1\n')
  await ctx.completeLast('round 1 build')

  // Round 1 -> CHANGES_REQUESTED at sha1
  const r1 = await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  const sha1 = r1.headSha
  assert.equal(ctx.runtime.runs.at(-1).configId, 'rev-claude')
  await ctx.completeLast('mod.mjs 需要改 v=2。\nVERDICT: CHANGES_REQUESTED')

  // Rework -> sha2
  writeFileSync(join(wt, 'mod.mjs'), 'export const v = 2\n')
  await git(wt, ['add', '-A'])
  await git(wt, ['commit', '-m', 'fix: bump v to 2'])
  const sha2 = await git(wt, ['rev-parse', 'HEAD'])

  // Round 2 starts on rev-claude (cross-family), then inject HTTP 503 fault -> should fail over to rev-gemini (second cross-family!)
  await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  const failRun1 = ctx.runtime.runs.at(-1)
  assert.equal(failRun1.configId, 'rev-claude')
  ctx.runtime.fail(failRun1.sessionId)
  await ctx.engine.handleRuntimeEvent({
    type: 'run.failed',
    data: { sessionId: failRun1.sessionId, runId: failRun1.run_id, error: 'HTTP 503 Service Unavailable' },
  })

  const retryRun1 = ctx.runtime.runs.at(-1)
  assert.equal(retryRun1.configId, 'rev-gemini', '首异家族故障后优先切至第二个异家族 rev-gemini')
  assert.match(retryRun1.prompt, /mod\.mjs 需要改 v=2/, '故障转移重审保留上轮 CHANGES_REQUESTED 摘要')
  assert.match(retryRun1.prompt, /fix: bump v to 2/, '故障转移重审保留增量提交')

  // Inject HTTP 503 on rev-gemini too -> falls back to same-family rev-codex and preserves handoff
  ctx.runtime.fail(retryRun1.sessionId)
  await ctx.engine.handleRuntimeEvent({
    type: 'run.failed',
    data: { sessionId: retryRun1.sessionId, runId: retryRun1.run_id, error: 'HTTP 503 Service Unavailable' },
  })
  const retryRun2 = ctx.runtime.runs.at(-1)
  assert.equal(retryRun2.configId, 'rev-codex', '异家族全冷却后回退至同家族 rev-codex')
  assert.match(retryRun2.prompt, /mod\.mjs 需要改 v=2/)

  await ctx.completeLast('v=2 已修正。\nVERDICT: APPROVED')
  const done = ctx.db.getTodo(todo.id)
  assert.equal(done.reviewSha, sha2)
  assert.equal(done.review?.previousHeadSha, sha1)
  assert.match(done.review?.previousChangesRequestedSummary || '', /mod\.mjs 需要改 v=2/)
})
