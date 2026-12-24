// Model failure classification and ordered fallback-chain cooldown manager for infinite-code.
import { randomUUID } from 'node:crypto'
import { MODEL_CONFIG_LIMITS, assertMaxLength, clampText } from './diff-budget.mjs'
import { automaticQuotaProviders, kimiRowProvider, parseUsageTimestamp } from './quota-engine.mjs'
import { HARNESS_FAILURE_RULES } from '../shared/failure-classifier.mjs'
import { formatEffortLabel } from '../shared/reasoning-effort.mjs'
import { ERRORS } from '../shared/errors.mjs'

export const CONFIG_COOLDOWN_MS = 60 * 60 * 1000
export const MAX_MODEL_CONFIGS = 8
export const DEFAULT_MODEL_COOLDOWN_MINUTES = 60
export const MAX_MODEL_COOLDOWN_MINUTES = 43200
export const DEFAULT_QUOTA_COOLDOWN_MINUTES = 360
export const DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS = 30 * 60 * 1000
export const QUOTA_COOLDOWN_CATEGORY = 'quota_spent'
export const VALID_AUTH_MODES = Object.freeze(['isolated', 'native', 'custom'])

export function formatShanghaiTime(ms = Date.now()) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  try {
    const fmt = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    return fmt.format(new Date(n))
  } catch {
    return new Date(n).toISOString()
  }
}

export function normalizeAuthMode(raw, fallback = 'native') {
  const val = String(raw || '').trim().toLowerCase()
  if (VALID_AUTH_MODES.includes(val)) return val
  return VALID_AUTH_MODES.includes(fallback) ? fallback : 'native'
}

export function normalizeCooldownMinutes(raw, fallback = DEFAULT_MODEL_COOLDOWN_MINUTES) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(MAX_MODEL_COOLDOWN_MINUTES, Math.round(n)))
}

export function normalizeQuotaCooldownMinutes(raw, fallback = DEFAULT_QUOTA_COOLDOWN_MINUTES) {
  return normalizeCooldownMinutes(raw, fallback)
}

export function agentCooldownMs(agent) {
  return normalizeCooldownMinutes(agent?.modelCooldownMinutes) * 60 * 1000
}

export function agentQuotaCooldownMs(agent, cooldownMs = agentCooldownMs(agent)) {
  const minutes = normalizeQuotaCooldownMinutes(agent?.quotaCooldownMinutes)
  return minutes === 0 ? cooldownMs : minutes * 60 * 1000
}

export function cooldownWindowMs(cd, cooldownMs = CONFIG_COOLDOWN_MS, quotaCooldownMs = cooldownMs) {
  return cd && cd.category === QUOTA_COOLDOWN_CATEGORY ? quotaCooldownMs : cooldownMs
}

export function coolingConfigIds(cooldowns = [], nowMs = Date.now(), cooldownMs = CONFIG_COOLDOWN_MS, quotaCooldownMs = cooldownMs) {
  const ids = new Set()
  for (const cd of Array.isArray(cooldowns) ? cooldowns : []) {
    if (!cd || !cd.configId) continue
    const windowMs = cooldownWindowMs(cd, cooldownMs, quotaCooldownMs)
    if (windowMs > 0 && (nowMs - Number(cd.failedAt || 0)) < windowMs) ids.add(cd.configId)
  }
  return ids
}

export function annotateCooldowns(cooldowns = [], agent = {}) {
  const cooldownMs = agentCooldownMs(agent)
  const quotaCooldownMs = agentQuotaCooldownMs(agent, cooldownMs)
  return (Array.isArray(cooldowns) ? cooldowns : []).map(cd => {
    const windowMs = cooldownWindowMs(cd, cooldownMs, quotaCooldownMs)
    return {
      ...cd,
      windowMs,
      untilMs: Number(cd?.failedAt || 0) + windowMs,
    }
  })
}

const NON_SWITCHABLE_PATTERNS = [
  /\b(abort(ed)?|cancel(led|ed)?|stopped by user|manually stopped|user stopped)\b/i,
  /\b(merge conflict|uncommitted changes|not a git repository|directory does not exist|worktree)\b/i,
  /\b(test gate|exit code|rc=[1-9])\b/i,
  /^\s*(执行|审查)会话异常结束[\s。.!！]*$/,
]

const EMPTY_OUTPUT = { category: 'empty_output', label: '模型返回空响应' }

const SHORT_WINDOW_RATE_LIMIT_RE = /\b(per[- ]?minute|requests? per|tokens? per|rpm|tpm|retry[- ]?after)\b/i
const HARD_QUOTA_EXHAUSTION_RE = /\b(insufficient[_ ]quota|insufficient[_ ]balance|insufficient[_ ]funds|billing[_ ]hard[_ ]limit|monthly[_ ](?:request[_ ]count|quota)|quota[_ ](?:exhausted|exceeded)|out of credits|credit(s)?\s*(?:are\s+)?(?:exhausted|depleted|empty)|spend cap breached)\b|余额不足|预扣费额度失败|配额用尽/i

const SWITCHABLE_RULES = [
  {
    ...EMPTY_OUTPUT,
    pattern: /response\.output is empty|empty after stream backfill/i,
  },
  {
    category: 'quota_spent',
    label: '配额或余额耗尽',
    pattern: /\b(insufficient[_ ]quota|insufficient[_ ]balance|insufficient[_ ]funds|billing[_ ]hard[_ ]limit|credit(s)?\s*(?:are\s+)?(?:exhausted|depleted|empty)|out of credits|usage limit|monthly[_ ]request[_ ]count|plan limit|spending limit|spend cap breached|exceeded your current quota|quota[_ ](?:exceeded|exhausted|reached))\b|余额不足|预扣费额度失败|配额用尽|用量上限|使用限额/i,
  },
  {
    category: 'rate_limited',
    label: '触发限流或并发拥堵',
    pattern: /\b(429|529|rate[_ -]?limit|too many requests|overloaded|at capacity|throttl(ed|ing)|concurrency limit|capacity)\b/i,
  },
  {
    category: 'auth_error',
    label: '认证失效或密钥被拒',
    pattern: /\b(401|403|unauthorized|invalid[_ ]api[_ ]key|authentication|not signed in|sign[- ]?in lapsed|token expired|credential|forbidden|account suspended|access denied)\b/i,
  },
  {
    category: 'model_unavailable',
    label: '模型不可用或切换被拒',
    pattern: /\b(model[_ ]not[_ ]found|model[_ ]?rejected|model[_ ]resolution[_ ]failed|model[_ ]switch[_ ]cancelled|does not exist|cannot switch|knows no model|access to this model is restricted|model.*(disabled|retired|deprecated|unavailable|not supported|rejected|mismatch|not applied)|no provider|unknown model|404.*model)\b|模型切换(失败|被拒|回读不一致)/i,
  },
  {
    category: 'upstream_fault',
    label: '上游服务端异常',
    pattern: /\b(500|502|503|504|bad gateway|service unavailable|internal server error|gateway timeout|upstream|cloudflare|<!doctype html|<html)\b/i,
  },
  {
    category: 'timeout',
    label: '请求超时未响应',
    pattern: /\b(etimedout|timed out|timeout|deadline exceeded|acp_timeout|first[- ]response timeout|no first response)\b|零首字超时/i,
  },
  {
    category: 'network',
    label: '网络连接中断或不可达',
    pattern: /\b(econnrefused|econnreset|enotfound|fetch failed|network error|socket hang up|empty reply|stream.*(cut|closed|interrupted)|unreachable)\b/i,
  },
  {
    category: 'incompatible_request',
    label: '请求参数或 effort 不兼容',
    pattern: /\b(reasoning[_ ]effort|thinking.*not supported|developer role|invalid parameter|unsupported.*parameter|incompatible request)\b/i,
  },
  {
    ...EMPTY_OUTPUT,
    pattern: /\b(invalid api response|no content|no visible content|empty response|empty (output|message|completion)|reasoning-only response)\b|无输出|空响应/i,
  },
]

export function classifyModelFailure(errorText) {
  const text = String(errorText || '').trim()
  if (!text) return { switchable: false, category: 'unknown', label: '未知错误' }
  for (const re of NON_SWITCHABLE_PATTERNS) {
    if (re.test(text)) {
      return { switchable: false, category: 'non_model', label: '非模型服务异常' }
    }
  }
  for (const rule of SWITCHABLE_RULES) {
    if (rule.category === 'quota_spent' && SHORT_WINDOW_RATE_LIMIT_RE.test(text) && !HARD_QUOTA_EXHAUSTION_RE.test(text)) {
      continue
    }
    if (rule.pattern.test(text)) {
      return { switchable: true, category: rule.category, label: rule.label }
    }
  }
  return { switchable: false, category: 'unknown', label: '运行异常' }
}

export function clampModelConfigForView(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg
  let next = cfg
  for (const [key, max] of Object.entries(MODEL_CONFIG_LIMITS)) {
    if (typeof cfg[key] === 'string' && cfg[key].length > max) {
      if (next === cfg) next = { ...cfg }
      next[key] = clampText(cfg[key], max)
    }
  }
  return next
}

export function normalizeModelConfigs(inputConfigs, fallbackPrimary = {}, { enforceLimits = false } = {}) {
  const list = Array.isArray(inputConfigs) ? inputConfigs : []
  const cleaned = []
  const seenIds = new Set()

  const defaultHarness = String(fallbackPrimary.harness || 'hermes-acp').trim() || 'hermes-acp'
  const defaultAuthMode = normalizeAuthMode(fallbackPrimary.authMode, 'native')

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    if (cleaned.length >= MAX_MODEL_CONFIGS) break
    const harness = String(raw.harness || defaultHarness).trim() || defaultHarness
    const authMode = normalizeAuthMode(raw.authMode, defaultAuthMode)
    const profile = String(raw.profile ?? fallbackPrimary.profile ?? '').trim()
    const provider = String(raw.provider ?? '').trim()
    const model = String(raw.model ?? '').trim()
    const effort = String(raw.effort ?? raw.reasoningEffort ?? '').trim()
    const sandbox = String(raw.sandbox ?? raw.sandboxMode ?? fallbackPrimary.sandbox ?? '').trim()
    const baseUrl = String(raw.baseUrl ?? '').trim()
    const rawId = String(raw.id || '').trim()
    if (enforceLimits) {
      const checks = { id: rawId, harness, authMode, profile, provider, model, effort, sandbox, baseUrl }
      for (const [key, val] of Object.entries(checks)) {
        assertMaxLength(`modelConfigs[${cleaned.length}].${key}`, val, MODEL_CONFIG_LIMITS[key])
      }
    }
    let id = rawId
    if (!id || seenIds.has(id)) id = `cfg-${randomUUID().slice(0, 8)}`
    seenIds.add(id)
    cleaned.push({
      id,
      label: enforceLimits ? clampText(String(raw.label || '').trim(), MODEL_CONFIG_LIMITS.label) : String(raw.label || '').trim(),
      harness,
      authMode,
      profile,
      provider,
      model,
      effort,
      sandbox,
      baseUrl,
      customModel: Boolean(raw.customModel),
    })
  }

  if (!cleaned.length) {
    cleaned.push({
      id: String(fallbackPrimary.primaryConfigId || 'cfg-primary'),
      label: '首选配置',
      harness: defaultHarness,
      authMode: defaultAuthMode,
      profile: String(fallbackPrimary.profile || '').trim(),
      provider: String(fallbackPrimary.provider || '').trim(),
      model: String(fallbackPrimary.model || '').trim(),
      effort: String(fallbackPrimary.effort ?? fallbackPrimary.reasoningEffort ?? '').trim(),
      sandbox: String(fallbackPrimary.sandbox ?? fallbackPrimary.sandboxMode ?? '').trim(),
      baseUrl: String(fallbackPrimary.baseUrl || '').trim(),
      customModel: Boolean(fallbackPrimary.customModel),
    })
  }

  return cleaned
}

export function resolveActiveConfig(agent, activeConfigId = '') {
  const configs = normalizeModelConfigs(agent?.modelConfigs, agent || {})
  if (activeConfigId) {
    const hit = configs.find(c => c.id === activeConfigId)
    if (hit) return { config: hit, index: configs.indexOf(hit), configs }
  }
  return { config: configs[0], index: 0, configs }
}

// Config ids already tried in one failover round, deduplicated in first-tried order. A failover chain (review,
// build, topic) carries this list from run to run and hands it to selectNextFallbackConfig({ excludeConfigIds }).
export function mergeTriedConfigIds(prev = [], ...ids) {
  return [...new Set([...(Array.isArray(prev) ? prev : []), ...ids].map(id => String(id || '').trim()).filter(Boolean))]
}

// #310 The reviewer's cross-family switch (agents.cross_family_review, default on; absent on older rows = on).
// Off: the build family passed as avoidFamily is ignored and the configured order decides, even when the build
// and the preferred reviewer model share a family. An explicit pin is honoured either way.
export function crossFamilyReviewEnabled(agent) {
  return agent?.crossFamilyReview !== false
}

// #310 The model a review actually ran on (what the engine reported), with the family read from that model name
// alone. The routing facts recorded at start describe the plan; the UI shows these first when they are known.
export function actualReviewModelFacts(model) {
  const actualModel = String(model || '').trim()
  return actualModel ? { actualModel, actualFamily: detectModelFamily({ actualModelId: actualModel }) } : {}
}

export function selectNextFallbackConfig({
  agent,
  failedConfigId,
  cooldowns = [],
  quotaSnapshots = [],
  quotaMaxAgeMs = DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS,
  avoidFamily = '',
  nowMs = Date.now(),
  cooldownMs = agentCooldownMs(agent),
  quotaCooldownMs = agentQuotaCooldownMs(agent, cooldownMs),
  // Configs already tried in this failover round. With modelCooldownMinutes=0 a plain failure leaves no live
  // cooldown, so excluding only failedConfigId lets primary -> fallback -> primary repeat forever; excluding the
  // whole tried set gives every config at most one attempt per round.
  excludeConfigIds = [],
}) {
  const configs = normalizeModelConfigs(agent?.modelConfigs, agent || {})
  if (configs.length <= 1) return null

  const cooledIds = coolingConfigIds(cooldowns, nowMs, cooldownMs, quotaCooldownMs)
  if (failedConfigId) cooledIds.add(failedConfigId)
  for (const id of Array.isArray(excludeConfigIds) ? excludeConfigIds : []) {
    const trimmed = String(id || '').trim()
    if (trimmed) cooledIds.add(trimmed)
  }

  const candidates = []
  for (let i = 0; i < configs.length; i += 1) {
    if (!cooledIds.has(configs[i].id)) {
      candidates.push({ config: configs[i], index: i })
    }
  }
  if (!candidates.length) return null

  const normAvoid = crossFamilyReviewEnabled(agent) ? normalizeModelFamily(avoidFamily) : ''
  const hasQuota = Array.isArray(quotaSnapshots) && quotaSnapshots.length > 0
  const isExhausted = c => (hasQuota && evaluateConfigQuota(c, quotaSnapshots, { nowMs, maxAgeMs: quotaMaxAgeMs }).state === 'exhausted')
  const isCross = c => {
    if (!normAvoid) return false
    const f = detectModelFamily(c)
    return Boolean(f && f !== normAvoid)
  }

  if (normAvoid) {
    const crossHealthy = candidates.find(item => isCross(item.config) && !isExhausted(item.config))
    if (crossHealthy) return crossHealthy
  }
  if (hasQuota) {
    const healthy = candidates.find(item => !isExhausted(item.config))
    if (healthy) return healthy
  }
  if (normAvoid) {
    const crossAny = candidates.find(item => isCross(item.config))
    if (crossAny) return crossAny
  }
  return candidates[0]
}

export function pickStartConfig({
  agent,
  preferredConfigId = '',
  explicit = false,
  cooldowns = [],
  quotaSnapshots = [],
  quotaMaxAgeMs = DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS,
  avoidFamily = '',
  nowMs = Date.now(),
  cooldownMs = agentCooldownMs(agent),
  quotaCooldownMs = agentQuotaCooldownMs(agent, cooldownMs),
}) {
  const resolved = resolveActiveConfig(agent, preferredConfigId)
  const { configs } = resolved
  const preferredRecord = (Array.isArray(cooldowns) ? cooldowns : []).find(cd => cd && cd.configId === resolved.config.id)
  const base = {
    configs,
    preferred: resolved.config,
    preferredIndex: resolved.index,
    ...(preferredRecord?.category === QUOTA_COOLDOWN_CATEGORY ? { preferredQuotaMs: quotaCooldownMs } : {}),
  }
  const cooling = coolingConfigIds(cooldowns, nowMs, cooldownMs, quotaCooldownMs)
  const hasQuota = Array.isArray(quotaSnapshots) && quotaSnapshots.length > 0
  const quotaById = new Map()
  if (hasQuota) {
    for (const cfg of configs) {
      quotaById.set(cfg.id, evaluateConfigQuota(cfg, quotaSnapshots, { nowMs, maxAgeMs: quotaMaxAgeMs }))
    }
  }
  const isQuotaExhausted = id => quotaById.get(id)?.state === 'exhausted'
  const isAvailable = cfg => !cooling.has(cfg.id) && !isQuotaExhausted(cfg.id)

  const prefCooling = cooling.has(resolved.config.id)
  const prefQuota = quotaById.get(resolved.config.id) || null
  const prefExhausted = prefQuota?.state === 'exhausted'
  const hitExplicit = Boolean(explicit && preferredConfigId && configs.some(c => c.id === preferredConfigId))

  // Fail-safe #1: an explicitly pinned config is always respected, even when cooling or quota-exhausted.
  if (hitExplicit) {
    if (prefCooling) return { ...base, config: resolved.config, index: resolved.index, reason: 'explicit-cooling' }
    if (prefExhausted) {
      return { ...base, config: resolved.config, index: resolved.index, reason: 'explicit-quota-exhausted', quota: prefQuota }
    }
    return { ...base, config: resolved.config, index: resolved.index, reason: '' }
  }

  // Optional soft preference for cross-family independent review (never overrides explicit pin).
  // #310: with the reviewer's switch off the build family is only recorded (status 'disabled'), never avoided.
  const buildFamily = normalizeModelFamily(avoidFamily)
  const normAvoid = crossFamilyReviewEnabled(agent) ? buildFamily : ''
  const prefFamily = buildFamily ? detectModelFamily(resolved.config) : ''
  let crossFamily = buildFamily && !normAvoid
    ? { status: 'disabled', buildFamily, preferredFamily: prefFamily, selectedFamily: prefFamily }
    : null
  if (normAvoid) {
    const isCross = cfg => {
      const f = detectModelFamily(cfg)
      return Boolean(f && f !== normAvoid)
    }
    if (!prefCooling && !prefExhausted && isCross(resolved.config)) {
      crossFamily = {
        status: 'matched',
        buildFamily: normAvoid,
        preferredFamily: prefFamily,
        selectedFamily: prefFamily,
      }
      return { ...base, config: resolved.config, index: resolved.index, reason: '', crossFamily }
    }
    let crossTotal = 0
    let crossCooling = 0
    let crossExhausted = 0
    let pickedCross = null
    for (let i = 0; i < configs.length; i += 1) {
      const cfg = configs[i]
      if (!isCross(cfg)) continue
      crossTotal += 1
      if (cooling.has(cfg.id)) {
        crossCooling += 1
        continue
      }
      if (isQuotaExhausted(cfg.id)) {
        crossExhausted += 1
        continue
      }
      if (!pickedCross) pickedCross = { config: cfg, index: i, family: detectModelFamily(cfg) }
    }
    if (pickedCross) {
      crossFamily = {
        status: 'selected',
        buildFamily: normAvoid,
        preferredFamily: prefFamily,
        selectedFamily: pickedCross.family,
        ...(crossCooling + crossExhausted > 0 ? { skippedUnavailableCount: crossCooling + crossExhausted } : {}),
      }
      const reason = prefCooling
        ? 'skipped'
        : (prefExhausted ? 'quota-exhausted-skipped' : 'cross-family')
      return {
        ...base,
        config: pickedCross.config,
        index: pickedCross.index,
        reason,
        ...(prefExhausted ? { quota: prefQuota } : {}),
        crossFamily,
      }
    }
    const reasons = []
    if (crossCooling > 0) reasons.push(`${crossCooling} 个异家族配置处于冷却期`)
    if (crossExhausted > 0) reasons.push(`${crossExhausted} 个异家族配置额度已耗尽`)
    crossFamily = {
      status: crossTotal === 0 ? 'no-candidate' : 'fallback',
      buildFamily: normAvoid,
      preferredFamily: prefFamily,
      selectedFamily: prefFamily,
      unavailableCount: crossCooling + crossExhausted,
      coolingCount: crossCooling,
      exhaustedCount: crossExhausted,
      fallbackReason: crossTotal === 0
        ? '备选链中无异家族模型配置'
        : reasons.join('、'),
    }
  }

  // Standard availability selection (preserving user's configured order).
  if (!prefCooling && !prefExhausted) {
    if (crossFamily && (crossFamily.status === 'fallback' || crossFamily.status === 'no-candidate')) {
      return { ...base, config: resolved.config, index: resolved.index, reason: 'cross-family-fallback', crossFamily }
    }
    return { ...base, config: resolved.config, index: resolved.index, reason: '', ...(crossFamily ? { crossFamily } : {}) }
  }

  if (prefCooling) {
    // Prefer a config that is neither cooling nor freshly quota-exhausted; fall back to any non-cooling config.
    let firstNonCooling = null
    for (let i = 0; i < configs.length; i += 1) {
      const cfg = configs[i]
      if (cooling.has(cfg.id)) continue
      if (!firstNonCooling) firstNonCooling = { config: cfg, index: i }
      if (!isQuotaExhausted(cfg.id)) {
        const cf = crossFamily ? { ...crossFamily, selectedFamily: detectModelFamily(cfg) } : null
        return { ...base, config: cfg, index: i, reason: 'skipped', ...(cf ? { crossFamily: cf } : {}) }
      }
    }
    if (firstNonCooling) {
      const cf = crossFamily ? { ...crossFamily, selectedFamily: detectModelFamily(firstNonCooling.config) } : null
      return { ...base, config: firstNonCooling.config, index: firstNonCooling.index, reason: 'skipped', ...(cf ? { crossFamily: cf } : {}) }
    }
    return { ...base, config: resolved.config, index: resolved.index, reason: 'all-cooling', ...(crossFamily ? { crossFamily } : {}) }
  }

  // Primary is not cooling, but its fresh quota snapshot is explicitly exhausted.
  for (let i = 0; i < configs.length; i += 1) {
    const cfg = configs[i]
    if (cfg.id === resolved.config.id) continue
    if (isAvailable(cfg)) {
      const cf = crossFamily ? { ...crossFamily, selectedFamily: detectModelFamily(cfg) } : null
      return { ...base, config: cfg, index: i, reason: 'quota-exhausted-skipped', quota: prefQuota, ...(cf ? { crossFamily: cf } : {}) }
    }
  }
  return {
    ...base,
    config: resolved.config,
    index: resolved.index,
    reason: 'all-quota-exhausted',
    quota: prefQuota,
    ...(crossFamily ? { crossFamily } : {}),
  }
}

// #75 quota gate. An agent is quota-paused only when EVERY one of its model configs sits in a still-running
// quota cooldown (category QUOTA_COOLDOWN_CATEGORY). A config cooling for any other reason (rate limit, upstream,
// timeout …) or not cooling at all keeps the agent dispatchable: pickStartConfig then skips to the free config,
// or (all cooling, mixed reasons) keeps the old "start from the preferred one" behaviour.
// untilMs = the earliest moment one config leaves its quota cooldown, i.e. when the gate would open by itself.
export function quotaGateStatus({
  agent,
  cooldowns = [],
  nowMs = Date.now(),
  cooldownMs = agentCooldownMs(agent),
  quotaCooldownMs = agentQuotaCooldownMs(agent, cooldownMs),
} = {}) {
  const configs = normalizeModelConfigs(agent?.modelConfigs, agent || {})
  const byConfig = new Map()
  for (const cd of Array.isArray(cooldowns) ? cooldowns : []) {
    if (cd && cd.configId && !byConfig.has(cd.configId)) byConfig.set(cd.configId, cd)
  }
  const cooled = []
  for (const cfg of configs) {
    const cd = byConfig.get(cfg.id)
    if (!cd || cd.category !== QUOTA_COOLDOWN_CATEGORY) return { paused: false, configCount: configs.length }
    const untilMs = Number(cd.failedAt || 0) + quotaCooldownMs
    if (!(quotaCooldownMs > 0) || untilMs <= nowMs) return { paused: false, configCount: configs.length }
    cooled.push({ configId: cfg.id, label: formatConfigLabel(cfg, configs.indexOf(cfg)), failedAt: Number(cd.failedAt || 0), untilMs, reason: cd.reason || '' })
  }
  if (!cooled.length) return { paused: false, configCount: 0 }
  const latest = cooled.reduce((a, b) => (b.failedAt > a.failedAt ? b : a))
  return {
    paused: true,
    configCount: configs.length,
    untilMs: Math.min(...cooled.map(c => c.untilMs)),
    reason: latest.reason,
    configs: cooled,
  }
}

export function describeStartPick(pick, cooldownMs) {
  if (!pick || !pick.reason) return ''
  const minutes = Math.round(Number(cooldownMs || 0) / 60000)
  const from = formatConfigLabel(pick.preferred, pick.preferredIndex)
  const to = formatConfigLabel(pick.config, pick.index)
  const span = pick.preferredQuotaMs !== undefined
    ? `额度耗尽冷却期（${Math.round(Number(pick.preferredQuotaMs || 0) / 60000)} 分钟）`
    : `故障冷却期（${minutes} 分钟）`
  const quotaLabel = pick.quota?.label || pick.quota?.providerName || '额度监控源'
  const resetText = pick.quota?.resetAt
    ? `，预计 ${formatShanghaiTime(pick.quota.resetAt)}（北京时间）重置`
    : ''
  const crossSuffix = pick.crossFamily?.status === 'selected'
    ? `（同时满足跨家族审查软偏好：构建 ${pick.crossFamily.buildFamily} → 审查 ${pick.crossFamily.selectedFamily}）`
    : ((pick.crossFamily?.status === 'fallback' || pick.crossFamily?.status === 'no-candidate')
        ? `（异家族审查不可用：${pick.crossFamily.fallbackReason}，自动回退）`
        : (pick.crossFamily?.status === 'disabled' ? '（跨家族审查已关闭，按配置顺序）' : ''))

  if (pick.reason === 'skipped') {
    return `${from} 处于${span}，直接从 ${to} 起跑${crossSuffix}`
  }
  if (pick.reason === 'quota-exhausted-skipped') {
    return `${from} 匹配额度源「${quotaLabel}」已耗尽${resetText}，起跑前平滑切换至 ${to}${crossSuffix}`
  }
  if (pick.reason === 'cross-family') {
    return `${from} 与构建模型同属 ${pick.crossFamily?.buildFamily || '同'} 家族，按跨家族审查软偏好优先选用 ${to}（${pick.crossFamily?.selectedFamily || '异'} 家族）`
  }
  if (pick.reason === 'cross-family-fallback') {
    const why = pick.crossFamily?.fallbackReason || '异家族配置不可用'
    return `跨家族审查回退（构建模型 ${pick.crossFamily?.buildFamily || '同'} 家族；${why}），自动回退使用 ${to}`
  }
  if (pick.reason === 'explicit-cooling') {
    return `${from} 处于${span}，但它是本卡指定的配置，仍按指定配置起跑`
  }
  if (pick.reason === 'explicit-quota-exhausted') {
    return `${from} 匹配额度源「${quotaLabel}」已耗尽${resetText}，但它是本卡指定的配置，仍按指定配置起跑`
  }
  if (pick.reason === 'all-quota-exhausted') {
    return `全部可用配置均处于冷却或额度耗尽（${from} 额度源「${quotaLabel}」已耗尽${resetText}），无健康备选，保持原顺序从 ${from} 起跑${crossSuffix}`
  }
  return `全部配置都处于故障冷却期（${minutes} 分钟），按原顺序从 ${from} 起跑${crossSuffix}`
}

// ---- #91 bounded quota probe for wrapped failures ----
// A run that fails with a wrapper code (agent JSON-RPC INTERNAL_ERROR, kernel ACP_EXIT …) and no quota-class diagnosis may
// still be an exhausted account whose words never reached the kernel. A quota probe is then asked once, as ground
// truth: only an explicit `exhausted === true` turns the failure into provider_quota_exceeded; "not exhausted",
// a probe error or a timeout keep the original failure untouched. Per agent at most `limit` probes in a sliding
// `windowMs`; over budget the original failure stands and the skip is reported (trace.outcome 'skipped-limit').
// The JSON-RPC internal-error code comes from the registry (src/shared/errors.mjs INTERNAL_ERROR), not a literal.
export const WRAPPER_FAILURE_CODES = Object.freeze([String(ERRORS.find(e => e.name === 'INTERNAL_ERROR').code), 'RPC_INTERNAL_ERROR', 'ACP_EXIT', 'HARNESS_STREAM_ERROR', 'HARNESS_RPC_EXIT', 'HARNESS_RPC_ERROR'])
export const QUOTA_CLASS_FAILURE_CODES = Object.freeze(['provider_quota_exceeded', 'provider_rate_limited', 'QUOTA_BLOCKED'])
export const WRAPPED_FAILURE_PROBE_LIMIT = 3
export const WRAPPED_FAILURE_PROBE_WINDOW_MS = 10 * 60 * 1000
export const WRAPPED_FAILURE_PROBE_TIMEOUT_MS = 10 * 1000
export const WRAPPED_FAILURE_PROBE_RULE_ID = 'K91_quota_probe'
const PROBE_TIMED_OUT = Symbol('wrapped-failure-probe-timeout')
const PROBE_QUOTA_REMEDY = HARNESS_FAILURE_RULES.find(r => r.code === 'provider_quota_exceeded').remedy

export function isWrapperFailureCode(code) {
  return WRAPPER_FAILURE_CODES.includes(String(code ?? ''))
}

export function createWrappedFailureProbeLimiter({
  limit = WRAPPED_FAILURE_PROBE_LIMIT,
  windowMs = WRAPPED_FAILURE_PROBE_WINDOW_MS,
  clock = () => Date.now(),
} = {}) {
  const hits = new Map() // agentId -> probe start times (ms) inside the window
  const live = (agentId, now) => {
    const list = (hits.get(agentId) || []).filter(t => now - t < windowMs)
    if (list.length) hits.set(agentId, list)
    else hits.delete(agentId)
    return list
  }
  return {
    limit,
    windowMs,
    take(agentId, now = clock()) {
      const id = String(agentId || '')
      const list = live(id, now)
      if (list.length >= limit) return { allowed: false, used: list.length, limit, windowMs, retryInMs: windowMs - (now - list[0]) }
      list.push(now)
      hits.set(id, list)
      return { allowed: true, used: list.length, limit, windowMs }
    },
    used(agentId, now = clock()) { return live(String(agentId || ''), now).length },
  }
}

export async function probeWrappedFailure({
  failure,
  agent,
  limiter,
  probe,
  timeoutMs = WRAPPED_FAILURE_PROBE_TIMEOUT_MS,
  now = Date.now(),
} = {}) {
  if (!failure || !agent?.id || typeof probe !== 'function' || !limiter) return { failure, probe: null }
  if (!isWrapperFailureCode(failure.code) || QUOTA_CLASS_FAILURE_CODES.includes(String(failure.code))) return { failure, probe: null }
  const slot = limiter.take(agent.id, now)
  const base = { agentId: agent.id, originalCode: String(failure.code), used: slot.used, limit: slot.limit, windowMs: slot.windowMs }
  if (!slot.allowed) {
    return { failure, probe: { ...base, outcome: 'skipped-limit', detail: `冷却窗口 ${Math.round(slot.windowMs / 60000)} 分钟内已探测 ${slot.used}/${slot.limit} 次，按原错误处理` } }
  }
  let timer = null
  let res
  try {
    res = await Promise.race([
      Promise.resolve().then(() => probe({ agent, failure })),
      new Promise((_, reject) => { timer = setTimeout(() => reject(PROBE_TIMED_OUT), timeoutMs) }),
    ])
  } catch (err) {
    if (err === PROBE_TIMED_OUT) return { failure, probe: { ...base, outcome: 'timeout', detail: `额度探测超时（${timeoutMs} ms）` } }
    return { failure, probe: { ...base, outcome: 'error', detail: clampText(String(err?.message || err), 200) } }
  } finally {
    if (timer) clearTimeout(timer)
  }
  const detail = clampText(String(res?.detail || ''), 200)
  if (res?.exhausted !== true) return { failure, probe: { ...base, outcome: 'not-exhausted', detail } }
  return {
    failure: {
      code: 'provider_quota_exceeded',
      remedy: PROBE_QUOTA_REMEDY,
      matchedRuleId: WRAPPED_FAILURE_PROBE_RULE_ID,
      originalCode: String(failure.code),
      originalMatchedRuleId: String(failure.matchedRuleId || ''),
    },
    probe: { ...base, outcome: 'exhausted', detail },
  }
}

// One limiter + one probe per kernel. opts: { probe, limit, windowMs, timeoutMs, clock }.
export function createWrappedFailureProber({ probe, limit, windowMs, timeoutMs, clock = () => Date.now() } = {}) {
  const limiter = createWrappedFailureProbeLimiter({
    ...(limit ? { limit } : {}),
    ...(windowMs ? { windowMs } : {}),
    clock,
  })
  return {
    limiter,
    run: ({ failure, agent }) => probeWrappedFailure({ failure, agent, limiter, probe, ...(timeoutMs ? { timeoutMs } : {}), now: clock() }),
  }
}

const QUOTA_PROVIDER_ALIASES = Object.freeze({
  kimi: ['kimi', 'moonshot'],
  // #133 Hermes Kimi providers with their aliases (hermes_cli/auth.py _PROVIDER_ALIASES), matched as whole
  // hyphenated words so a kimi-coding row never claims a kimi-coding-cn agent or the reverse.
  'kimi-coding': ['kimi-coding', 'kimi-for-coding', 'kimi', 'moonshot'],
  'kimi-coding-cn': ['kimi-coding-cn', 'kimi-cn', 'moonshot-cn'],
  grok: ['grok', 'xai'],
  deepseek: ['deepseek'],
  openrouter: ['openrouter'],
  antigravity: ['antigravity', 'gemini'],
  codex: ['codex', 'openai'],
  claude: ['claude', 'anthropic'],
})

const HARNESS_DEFAULT_QUOTA_PROVIDER = Object.freeze({
  'codex-acp': 'codex',
  'claude-acp': 'claude',
  'kimi-acp': 'kimi',
  'grok-acp': 'grok',
  'dsh-acp': 'deepseek',
  'antigravity-cli': 'antigravity',
})

const MAX_QUOTA_FUTURE_SKEW_MS = 60_000

const GENERIC_MODEL_PROVIDER_RE = /^(?:openrouter|custom(?::.*)?|native|default|local|ollama|gateway|proxy|direct|auto|unknown|models?)$/i

const MODEL_FAMILY_RULES = Object.freeze([
  ['anthropic', /(?:^|[/:_ -])(?:anthropic|claude|sonnet|opus|haiku)(?=$|[/:_ .-]|[0-9])/i],
  ['openai', /(?:^|[/:_ -])(?:(?:openai|gpt|chatgpt|codex)(?=$|[/:_ .-]|[0-9])|o[134](?:[-.]?(?:mini|pro|preview|high|low|medium))?(?=$|[/:_ .-]))/i],
  ['google', /(?:^|[/:_ -])(?:google|gemini|gemma|palm|vertex)(?=$|[/:_ .-]|[0-9])/i],
  ['deepseek', /(?:^|[/:_ -])(?:deepseek(?=$|[/:_ .-]|[0-9])|dsh(?=$|[/:_ .-]))/i],
  ['moonshot', /(?:^|[/:_ -])(?:kimi|moonshot)(?=$|[/:_ .-]|[0-9])/i],
  ['qwen', /(?:^|[/:_ -])(?:qwen|qwq|tongyi|dashscope|alibaba)(?=$|[/:_ .-]|[0-9])/i],
  ['zhipu', /(?:^|[/:_ -])(?:(?:glm|chatglm|zhipu|bigmodel)(?=$|[/:_ .-]|[0-9])|zai(?=$|[/:_ .-]))/i],
  ['xai', /(?:^|[/:_ -])(?:grok(?=$|[/:_ .-]|[0-9])|xai(?=$|[/:_ .-]))/i],
  ['minimax', /(?:^|[/:_ -])(?:minimax|abab)(?=$|[/:_ .-]|[0-9])/i],
  ['mistral', /(?:^|[/:_ -])(?:mistral|mixtral|codestral|devstral|pixtral)(?=$|[/:_ .-]|[0-9])/i],
  ['meta', /(?:^|[/:_ -])(?:llama|meta-llama)(?=$|[/:_ .-]|[0-9])/i],
  ['bytedance', /(?:^|[/:_ -])(?:doubao|bytedance)(?=$|[/:_ .-]|[0-9])/i],
])

const HARNESS_MODEL_FAMILY = Object.freeze({
  'codex-acp': 'openai',
  'claude-acp': 'anthropic',
  'kimi-acp': 'moonshot',
  'grok-acp': 'xai',
  'dsh-acp': 'deepseek',
  'qwen-acp': 'qwen',
  'antigravity-cli': 'google',
})

export function normalizeModelFamily(raw) {
  const text = String(raw || '').trim().toLowerCase()
  if (!text) return ''
  const stripped = text.replace(/^custom:[^:]+:/i, '')
  for (const [family, re] of MODEL_FAMILY_RULES) {
    if (re.test(stripped)) return family
  }
  if (!GENERIC_MODEL_PROVIDER_RE.test(stripped) && /^[a-z0-9][a-z0-9_-]{1,31}$/.test(stripped)) {
    return stripped
  }
  return ''
}

export function detectModelFamily(input = {}) {
  if (typeof input === 'string') return normalizeModelFamily(input)
  if (!input || typeof input !== 'object') return ''
  const rawModel = String(input.actualModelId || input.model || input.requestedModel || '').trim()
  const strippedModel = rawModel.replace(/^custom:[^:]+:/i, '')
  if (strippedModel) {
    for (const [family, re] of MODEL_FAMILY_RULES) {
      if (re.test(strippedModel)) return family
    }
    const slash = strippedModel.indexOf('/')
    if (slash > 0) {
      const prefix = strippedModel.slice(0, slash).trim().toLowerCase()
      if (prefix && !GENERIC_MODEL_PROVIDER_RE.test(prefix) && /^[a-z0-9][a-z0-9_-]{1,31}$/.test(prefix)) {
        for (const [family, re] of MODEL_FAMILY_RULES) {
          if (re.test(prefix)) return family
        }
        return prefix
      }
    }
  }
  const rawProvider = String(input.provider || '').trim().toLowerCase()
  if (rawProvider && !GENERIC_MODEL_PROVIDER_RE.test(rawProvider)) {
    const fromProvider = normalizeModelFamily(rawProvider)
    if (fromProvider) return fromProvider
  }
  const harness = String(input.harness || '').trim().toLowerCase()
  if (harness && Object.hasOwn(HARNESS_MODEL_FAMILY, harness)) {
    return HARNESS_MODEL_FAMILY[harness]
  }
  return ''
}

export function matchQuotaProvidersForConfig(config, providers = []) {
  if (!config || typeof config !== 'object') return []
  const harness = String(config.harness || '').trim()
  const configProvider = String(config.provider || '').trim()
  const hintText = `${configProvider} ${config.model || ''}`.toLowerCase()
  return (Array.isArray(providers) ? providers : []).filter(p => {
    if (!p || typeof p !== 'object') return false
    const h = String(p.harness || '').trim()
    if (h) return Boolean(harness && harness === h)
    const raw = String(p.provider || '').trim().toLowerCase()
    const regional = kimiRowProvider(raw)
    const key = regional || raw
    const tokens = QUOTA_PROVIDER_ALIASES[key] || (key ? [key] : [])
    if (!tokens.length) return false
    const edge = regional ? '[^a-z0-9-]' : '[^a-z0-9]'
    const textHit = tokens.some(tok => {
      const escaped = String(tok).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`(?:^|${edge})${escaped}(?:$|${edge})`).test(hintText)
    })
    if (textHit) return true
    if (!regional && !configProvider && harness && HARNESS_DEFAULT_QUOTA_PROVIDER[harness] === key) {
      return true
    }
    return false
  })
}

function extractQuotaSnapshotEnvelope(entry) {
  if (!entry || typeof entry !== 'object') return null
  if (entry.status && typeof entry.status === 'object') return entry.status
  if (typeof entry.status === 'string') return entry
  return null
}

function quotaWindowRemainingPct(w) {
  if (!w || typeof w !== 'object') return NaN
  if (w.remainingPct !== undefined && w.remainingPct !== null) return Number(w.remainingPct)
  if (w.usedPct !== undefined && w.usedPct !== null) return 100 - Number(w.usedPct)
  return NaN
}

function quotaWindowResetAtMs(w) {
  if (!w || typeof w !== 'object') return 0
  const direct = Number(w.resetAt || 0)
  if (Number.isFinite(direct) && direct > 0) return direct
  return parseUsageTimestamp(w.resetsAt || w.resetTime || w.reset_time || '')
}

export function evaluateConfigQuota(
  config,
  quotaSnapshots = [],
  { nowMs = Date.now(), maxAgeMs = DEFAULT_QUOTA_SNAPSHOT_MAX_AGE_MS } = {},
) {
  const unknown = { state: 'unknown', provider: null, providerId: '', providerName: '', label: '', resetAt: 0, checkedAt: 0, detail: '' }
  if (!config || typeof config !== 'object' || !Array.isArray(quotaSnapshots) || !quotaSnapshots.length) {
    return unknown
  }
  const enabledRows = quotaSnapshots.filter(p => p && typeof p === 'object' && p.enabled !== false)
  const matched = matchQuotaProvidersForConfig(config, enabledRows)
  if (!matched.length) return unknown

  const safeNow = Number(nowMs)
  const safeMaxAge = Number(maxAgeMs)
  let healthyHit = null
  let staleHit = null

  for (const row of matched) {
    const snap = extractQuotaSnapshotEnvelope(row)
    if (!snap) continue
    const label = String(snap.label || row.label || row.provider || snap.provider || '').trim()
    const providerId = String(row.id || snap.id || '').trim()
    const providerName = String(row.provider || snap.provider || '').trim()

    // Fail-safe: stale cached snapshots or non-'ok' statuses ('ready', 'error', 'empty', 'unconfigured')
    // are never treated as exhausted.
    if (snap.stale === true) {
      if (!staleHit) {
        staleHit = { state: 'stale', provider: row, providerId, providerName, label: label || providerName, resetAt: 0, checkedAt: Number(snap.checkedAt || row.lastCheckedAt || 0), detail: `${label || providerName}:stale` }
      }
      continue
    }
    if (snap.status !== 'ok') continue

    const checkedAt = Number(snap.checkedAt || row.lastCheckedAt || 0)
    if (!Number.isFinite(checkedAt) || checkedAt <= 0) continue

    const ageMs = safeNow - checkedAt
    if (!Number.isFinite(safeNow) || !Number.isFinite(safeMaxAge) || safeMaxAge <= 0 || ageMs > safeMaxAge || ageMs < -MAX_QUOTA_FUTURE_SKEW_MS) {
      if (!staleHit) {
        staleHit = { state: 'stale', provider: row, providerId, providerName, label: label || providerName, resetAt: 0, checkedAt, detail: `${label || providerName}:expired` }
      }
      continue
    }

    const isExhaustedFlag = snap.exhausted === true || snap.pace?.status === 'exhausted'
    if (isExhaustedFlag) {
      const reportedWins = (Array.isArray(snap.windows) ? snap.windows : []).filter(w => w && w.usageReported !== false)
      const exhaustedWins = reportedWins.filter(w => {
        const rem = quotaWindowRemainingPct(w)
        return Number.isFinite(rem) && rem <= 0
      })
      const balanceZero = snap.isAvailable === false
        || (typeof snap.numericBalance === 'number' && Number.isFinite(snap.numericBalance) && snap.numericBalance <= 0)
      const resetTimes = exhaustedWins.map(quotaWindowResetAtMs)
      const allWindowsPassedReset = exhaustedWins.length > 0
        && !balanceZero
        && resetTimes.every(t => t > 0 && t <= safeNow)
      if (allWindowsPassedReset) {
        if (!staleHit) {
          staleHit = { state: 'stale', provider: row, providerId, providerName, label: label || providerName, resetAt: Math.max(...resetTimes), checkedAt, detail: `${label || providerName}:reset_passed` }
        }
        continue
      }
      const futureWinResets = resetTimes.filter(t => t > safeNow)
      const topReset = Number(snap.resetAt || 0) || parseUsageTimestamp(snap.resetsAt || '')
      const resetAt = futureWinResets.length
        ? Math.max(...futureWinResets)
        : (topReset > safeNow ? topReset : 0)
      return {
        state: 'exhausted',
        provider: row,
        providerId,
        providerName,
        label: label || providerName || providerId,
        resetAt,
        checkedAt,
        detail: `${label || providerName || providerId}:exhausted`,
      }
    }

    if (!healthyHit) {
      healthyHit = {
        state: 'healthy',
        provider: row,
        providerId,
        providerName,
        label: label || providerName || providerId,
        resetAt: 0,
        checkedAt,
        detail: `${label || providerName || providerId}:ok`,
      }
    }
  }

  if (healthyHit) return healthyHit
  if (staleHit) return staleHit
  return unknown
}

export function matchQuotaProvidersForAgent(agent, providers = []) {
  const configs = normalizeModelConfigs(agent?.modelConfigs, agent || {})
  return (Array.isArray(providers) ? providers : []).filter(p => (
    configs.some(cfg => matchQuotaProvidersForConfig(cfg, [p]).length > 0)
  ))
}

// Default ground truth: the quota providers matching the agent's harnesses/models (quota-engine probeAllQuotaProviders).
// Only an explicit exhaustion signal counts (`exhausted === true` or pace 'exhausted'). Credential presence
// ('ready') is not a balance, so credential-only probes answer "not exhausted" and the failure stands.
export async function quotaExhaustionFromProviders({ agent, providers = [], defaults = [], probeAll }) {
  const list = automaticQuotaProviders(providers, defaults)
  const matchedProviders = matchQuotaProvidersForAgent(agent, list)
  if (!matchedProviders.length) {
    const harnesses = [...new Set(normalizeModelConfigs(agent?.modelConfigs, agent || {}).map(c => c.harness))]
    return { exhausted: false, detail: `没有与 ${harnesses.join('/')} 对应的额度监控源` }
  }
  const matchedIds = new Set(matchedProviders.map(p => p.id))
  const probes = typeof probeAll === 'function' ? await probeAll(matchedProviders) : []
  const matched = probes.filter(p => matchedIds.has(p.id))
  if (!matched.length) {
    const harnesses = [...new Set(normalizeModelConfigs(agent?.modelConfigs, agent || {}).map(c => c.harness))]
    return { exhausted: false, detail: `没有与 ${harnesses.join('/')} 对应的额度监控源` }
  }
  const dry = p => p.exhausted === true || p.pace?.status === 'exhausted'
  return {
    exhausted: matched.some(dry),
    detail: matched.map(p => `${p.label || p.provider}:${dry(p) ? 'exhausted' : p.status}`).join('，'),
  }
}

export function formatConfigLabel(cfg, index = 0) {
  if (!cfg) return '默认配置'
  const prefix = index < 0 ? '目录直选' : (index === 0 ? '首选' : `备选 #${index}`)
  const modelPart = cfg.model ? cfg.model : `${cfg.harness} 默认`
  const effortPart = ` · effort ${formatEffortLabel(cfg.effort)}`
  return cfg.label ? `${prefix}（${cfg.label}：${modelPart}${effortPart}）` : `${prefix}（${cfg.harness} / ${modelPart}${effortPart}）`
}
