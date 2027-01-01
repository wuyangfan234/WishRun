// Native multi-provider quota, balance, credential probe & token usage engine for infinite-code.
// Zero third-party runtime dependencies: uses Node built-ins (fetch / https / fs / child_process).
// Never exposes raw API keys or tokens in returned snapshots.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { buildAugmentedEnv, resolveBinary } from './git-engine.mjs'
import {
  credentialCandidates,
  discoverHermesCredential,
  discoverHermesKimiCredential,
  expandHomePath,
  kimiKeyRegion,
  readDotEnvFirst,
  readJsonFirst,
  readTomlKey,
  readTomlKeyWithBaseUrl,
  selectedHermesProfile,
  usesMacKeychain,
} from './credential-paths.mjs'

const execFileAsync = promisify(execFile)

// Only engines with a native quota/credential reader. Never execute a CLI (including npx)
// or read a credential to decide whether to offer it.
const LOCAL_AGENTS = [
  ['codex', 'Codex', 'codex-acp', 'codex'],
  ['hermes', 'Hermes Agent', 'hermes-acp', 'hermes'],
  ['claude', 'Claude Code', 'claude-acp', 'claude'],
  ['kimi', 'Kimi Code', 'kimi-acp', 'kimi'],
  ['antigravity', 'Antigravity', 'antigravity-cli', 'agy'],
  ['gemini', 'Gemini CLI', '', 'gemini'],
  ['grok', 'Grok CLI', '', 'grok'],
  ['deepseek', 'DeepSeek Harness', 'dsh-acp', 'dsh'],
]

// #74 Compliance notice, not a filter: Google has not authorized third-party quota reads with the
// local Gemini OAuth login, so automated checks may breach its terms. The source stays listed and
// addable; the UI resolves textKey in a closed table (frontend/src/lib/quota-view.js quotaPolicyNotice).
// Gemini CLI rows sharing the same credential files get no notice.
const POLICY_NOTICES = Object.freeze({
  antigravity: Object.freeze({ level: 'warning', risk: 'policy', textKey: 'quota.antigravityPolicyWarning' }),
})

function pathHint(file) {
  // The filename is fixed by the catalog. Never echo arbitrary PATH / *_HOME components.
  const parts = file.split(/[\\/]/)
  const name = parts.pop()
  const parent = parts.pop()
  return /^(?:\.?bin|\.?(?:codex|hermes|claude|kimi|grok|gemini|xai)|credentials)$/i.test(parent)
    ? `…/${parent}/${name}` : `…/${name}`
}

// #133 hermesProfile: the { home, name } selected for model discovery (undefined = resolve from env/home).
export function listDetectedQuotaSources({ env = buildAugmentedEnv(), home = homedir(), platform = process.platform, hermesProfile } = {}) {
  const sources = []
  const suffixes = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const [provider, label, harness, binary] of LOCAL_AGENTS) {
    const cli = suffixes.map(ext => resolveBinary(binary + ext, env)).find(Boolean)
    // The two clients share Gemini OAuth files. Only attribute them to Antigravity if agy exists.
    if (provider === 'antigravity' && !cli) continue
    if (provider === 'gemini' && !cli && sources.some(s => s.provider === 'antigravity')) continue
    const files = credentialCandidates(provider, { env, home, platform, hermesProfile })
    if (provider === 'kimi') files.push(...credentialCandidates('kimi-config', { env, home, platform }))
    const credential = files.find(file => {
      try { return statSync(file, { throwIfNoEntry: false })?.isFile() } catch { return false }
    })
    if (!cli && !credential) continue
    sources.push({
      provider, label, harness,
      evidence: cli && credential ? 'both' : cli ? 'binary' : 'credential',
      ...(cli && { cliPath: pathHint(cli) }),
      ...(credential && { credentialHint: pathHint(credential) }),
      ...(POLICY_NOTICES[provider] && { notice: { ...POLICY_NOTICES[provider] } }),
    })
  }
  return sources
}

export const DEFAULT_QUOTA_PROVIDERS = Object.freeze([
  {
    id: 'qp-kimi',
    provider: 'kimi',
    label: 'Kimi 订阅',
    harness: '',
    authMode: 'native',
    baseUrl: 'https://api.kimi.com/coding/v1/usages',
    enabled: true,
  },
  {
    id: 'qp-grok',
    provider: 'grok',
    label: 'Grok 订阅',
    harness: '',
    authMode: 'native',
    baseUrl: 'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
    enabled: true,
  },
  {
    id: 'qp-deepseek',
    provider: 'deepseek',
    label: 'DeepSeek 余额',
    harness: '',
    authMode: 'native',
    baseUrl: 'https://api.deepseek.com/user/balance',
    enabled: true,
  },
  {
    id: 'qp-antigravity',
    provider: 'antigravity',
    label: '谷歌反重力',
    harness: 'antigravity-cli',
    authMode: 'native',
    baseUrl: 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
    enabled: true,
  },
  {
    id: 'qp-codex',
    provider: 'codex',
    label: 'Codex 订阅',
    harness: 'codex-acp',
    authMode: 'native',
    baseUrl: 'https://chatgpt.com/backend-api/wham/usage',
    enabled: false,
  },
  {
    id: 'qp-claude',
    provider: 'claude',
    label: 'Claude 订阅',
    harness: 'claude-acp',
    authMode: 'native',
    baseUrl: 'https://api.anthropic.com/api/oauth/usage',
    enabled: false,
  },
  {
    id: 'qp-openrouter',
    provider: 'openrouter',
    label: 'OpenRouter 余额',
    harness: '',
    authMode: 'custom',
    baseUrl: 'https://openrouter.ai/api/v1/credits',
    enabled: false,
  },
])

export const BUILTIN_QUOTA_PROVIDER_IDS = Object.freeze(new Set([
  ...DEFAULT_QUOTA_PROVIDERS.map(p => p.id),
  'qp-hermes',
  'qp-gemini',
  'kimi',
  'grok',
  'deepseek',
  'antigravity',
  'codex',
  'claude',
  'openrouter',
]))

// Extra request headers can contain secrets. Keep them with the key, never in the
// status snapshot, URL or detection results. Legacy single keys stay as-is.
const HEADER_PREFIX = 'ic-quota-headers-v1:'

function quotaCredentials(raw) {
  const apiKey = String(raw || '').trim()
  if (apiKey.startsWith(HEADER_PREFIX)) {
    try {
      const value = JSON.parse(apiKey.slice(HEADER_PREFIX.length))
      if (typeof value.apiKey === 'string' && value.headers) return value
    } catch {}
  }
  return { apiKey }
}

export function quotaCredentialFlags(raw) {
  const { apiKey, headers } = quotaCredentials(raw)
  return {
    hasApiKey: Boolean(apiKey),
    hasExtraHeaders: Boolean(headers),
    apiKeyMask: apiKey ? maskSecret(raw) : '',
  }
}

function parseQuotaHeaders(text) {
  const headers = Object.create(null)
  for (const line of String(text).trim().split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z0-9-]*):[ \t]*([\x20-\x7e]+)$/.exec(line.trim())
    if (!match || /^(host|connection|content-length|transfer-encoding)$/i.test(match[1])) {
      throw Object.assign(new Error('Invalid quota request header'), { status: 400 })
    }
    headers[match[1].toLowerCase()] = match[2]
  }
  return headers
}

const MANUAL_PREFIX = 'qp-manual-'
const isManualMonitor = row => String(row.id || '').startsWith(MANUAL_PREFIX)

// #75 and #91 select the automatic catalog before matching the agent. Manual
// monitors never replace defaults, even after the user has checked them once.
export function automaticQuotaProviders(providers, defaults = DEFAULT_QUOTA_PROVIDERS) {
  const stored = Array.isArray(providers) ? providers.filter(p => p && !isManualMonitor(p)) : []
  return stored.length ? stored : defaults
}

/** Workbench save-quota-provider. Create just the selected monitor, without materializing
 * all seven fallback presets. Keep normal edits and legacy saves on the core RPC. */
export function saveQuotaMonitor(core, input) {
  const { manualOnly, detected, extraHeaders, ...payload } = input
  if (!payload.clearApiKey && (extraHeaders || (payload.apiKey && payload.id))) {
    const previous = payload.id && core.db.getQuotaProvider(payload.id)
    const stored = quotaCredentials(previous?.apiKey)
    const headers = extraHeaders ? parseQuotaHeaders(extraHeaders) : stored.headers
    if (headers) {
      const apiKey = String(payload.apiKey || '').trim() || stored.apiKey
      payload.apiKey = HEADER_PREFIX + JSON.stringify({ apiKey, headers })
    }
  }
  if (!manualOnly || payload.id) return core.dispatchRpc('save-quota-provider', payload)
  const { label, harness, authMode, credentialPath, baseUrl, apiKey } = payload
  const provider = String(payload.provider || 'custom').trim()
  if (detected && core.db.listQuotaProviders().some(p => p.provider.trim().toLowerCase() === provider.toLowerCase())) {
    throw Object.assign(new Error('Quota provider already added'), { status: 409 })
  }
  const row = core.db.saveQuotaProvider({
    id: MANUAL_PREFIX + randomUUID(), provider, label, harness, authMode, enabled: true,
    credentialPath, baseUrl, apiKey,
  })
  return { provider: { ...row, apiKey: '', ...quotaCredentialFlags(row.apiKey) } }
}

export function maskSecret(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s.startsWith(HEADER_PREFIX)) return '••••'
  if (s.length <= 8) return `${s.slice(0, 2)}****`
  return `${s.slice(0, 4)}…${s.slice(-4)}`
}

export function maskAccountHint(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const at = s.indexOf('@')
  if (at > 1) {
    const local = s.slice(0, at)
    const domain = s.slice(at + 1)
    const head = local.length <= 2 ? local[0] : local.slice(0, 2)
    return `${head}***@${domain}`
  }
  return maskSecret(s)
}

export function parseUsageTimestamp(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim()
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s)
      if (Number.isFinite(n) && n > 0) return n > 1e12 ? Math.round(n) : Math.round(n * 1000)
      return 0
    }
    const ms = Date.parse(s)
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  return 0
}

function clampPct(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10))
}

function formatWindowNameZh(name, minutes) {
  const raw = String(name || '').trim()
  const lower = raw.toLowerCase()
  if (lower.includes('gemini') && (lower.includes('5') || minutes === 300)) return 'Gemini · 5 小时'
  if (lower.includes('gemini') && (lower.includes('week') || lower.includes('7') || minutes === 10080)) return 'Gemini · 7 天'
  if ((lower.includes('claude') || lower.includes('3p') || lower.includes('gpt')) && (lower.includes('5') || minutes === 300)) return 'Claude/GPT · 5 小时'
  if ((lower.includes('claude') || lower.includes('3p') || lower.includes('gpt')) && (lower.includes('week') || lower.includes('7') || minutes === 10080)) return 'Claude/GPT · 7 天'
  if (lower === '5 hours' || lower === '5h' || lower === 'five_hour' || minutes === 300) return '5 小时窗口'
  if (lower === '7 days' || lower === '7d' || lower === 'weekly' || lower === 'seven_day' || minutes === 10080) return '7 天窗口'
  if (lower === 'month' || lower === 'monthly' || lower === '30 days' || minutes === 43200) return '月度窗口'
  if (lower === 'daily' || lower === '24 hours' || minutes === 1440) return '24 小时窗口'
  return raw || (minutes ? `${Math.round(minutes / 60)} 小时窗口` : '配额窗口')
}

export function computeCyclePaceSummary({ used = 0, limit = 0, cycleStartMs = 0, cycleEndMs = 0, nowMs = Date.now() } = {}) {
  const safeUsed = Math.max(0, Number(used) || 0)
  const safeLimit = Math.max(0, Number(limit) || 0)
  const usedRatio = safeLimit > 0 ? Math.min(1, safeUsed / safeLimit) : 0
  const remaining = safeLimit > 0 ? Math.max(0, safeLimit - safeUsed) : null
  let elapsedRatio = null
  let status = 'ok'
  if (cycleStartMs >= 0 && cycleEndMs > cycleStartMs && cycleEndMs > 0) {
    elapsedRatio = Math.max(0, Math.min(1, (nowMs - cycleStartMs) / (cycleEndMs - cycleStartMs)))
    if (usedRatio >= 0.95) status = 'exhausted'
    else if (usedRatio > elapsedRatio + 0.15) status = 'ahead_of_pace'
    else status = 'on_pace'
  } else if (usedRatio >= 0.95) {
    status = 'exhausted'
  } else if (usedRatio >= 0.8) {
    status = 'warning'
  }
  return {
    used: safeUsed,
    limit: safeLimit,
    remaining,
    usedPercent: Math.round(usedRatio * 1000) / 10,
    elapsedPercent: elapsedRatio !== null ? Math.round(elapsedRatio * 1000) / 10 : null,
    status,
  }
}

export function formatCyclePaceSummary(usedPct, resetsAtIso, windowMinutes, nowMs = Date.now()) {
  if (!resetsAtIso || !windowMinutes || windowMinutes <= 0) return ''
  const resetMs = parseUsageTimestamp(resetsAtIso)
  if (!resetMs) return ''
  const totalMs = windowMinutes * 60 * 1000
  const remainingMs = resetMs - nowMs
  if (remainingMs <= 0 || remainingMs > totalMs * 1.15) return ''
  const elapsedFraction = Math.max(0, Math.min(1, (totalMs - remainingMs) / totalMs))
  const expectedUsed = Math.round(elapsedFraction * 100)
  const delta = Math.round(Number(usedPct || 0) - expectedUsed)
  if (delta <= -8) return `节奏结余 ${Math.abs(delta)}% · 预计够用到重置`
  if (delta >= 12) return `消耗超前 ${delta}% · 注意周期余量`
  return `进度平稳 · 周期已过 ${expectedUsed}%`
}

function makeWindow({ id, name, usedPct, remainingPct, resetsAt = '', windowMinutes = 0, display = '', usageReported = true }) {
  const safeUsed = clampPct(usedPct)
  const safeRem = remainingPct !== undefined && remainingPct !== null ? clampPct(remainingPct) : clampPct(100 - safeUsed)
  const resetAt = parseUsageTimestamp(resetsAt)
  return {
    id: String(id || 'win'),
    name: String(name || '配额窗口'),
    usedPct: safeUsed,
    remainingPct: safeRem,
    resetsAt: typeof resetsAt === 'string' ? resetsAt : (resetAt ? new Date(resetAt).toISOString() : ''),
    resetAt,
    windowMinutes: Number(windowMinutes || 0),
    display: display || `${safeRem}% 剩余`,
    ...(usageReported === false ? { usageReported: false } : {}),
  }
}

/* ---------- Pure Vendor Payload Parsers (Unit-Tested & Backward Compatible) ---------- */

export function parseKimiUsagePayload(payload = {}) {
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length === 0) {
    return { provider: 'kimi', windows: [], plan: '', available: 0, used: 0, limit: 0, unit: 'CNY', pace: computeCyclePaceSummary(), empty: true }
  }
  const windows = []
  const byKey = new Map()

  if (payload.usage && typeof payload.usage === 'object') {
    const lim = Number(payload.usage.limit)
    const usedRaw = payload.usage.used !== undefined
      ? Number(payload.usage.used)
      : (payload.usage.remaining !== undefined ? lim - Number(payload.usage.remaining) : NaN)
    if (Number.isFinite(lim) && lim > 0 && Number.isFinite(usedRaw)) {
      const usedPct = clampPct((usedRaw / lim) * 100)
      byKey.set('7d', makeWindow({
        id: 'kimi-7d',
        name: '7 天窗口',
        usedPct,
        resetsAt: payload.usage.resetTime || payload.usage.reset_time || '',
        windowMinutes: 10080,
        display: `${Math.max(0, Math.round(usedRaw))} / ${Math.round(lim)}`,
      }))
    }
  }
  if (Array.isArray(payload.limits)) {
    for (const item of payload.limits) {
      const d = item?.detail || {}
      const lim = Number(d.limit)
      const usedRaw = d.used !== undefined
        ? Number(d.used)
        : (d.remaining !== undefined ? lim - Number(d.remaining) : NaN)
      if (!Number.isFinite(lim) || lim <= 0 || !Number.isFinite(usedRaw)) continue
      const dur = Number(item?.window?.duration || 0)
      const unit = String(item?.window?.timeUnit || '')
      const mins = unit.includes('HOUR') ? dur * 60 : dur
      const key = mins === 300 ? '5h' : `w-${mins || byKey.size}`
      const usedPct = clampPct((usedRaw / lim) * 100)
      byKey.set(key, makeWindow({
        id: `kimi-${key}`,
        name: formatWindowNameZh('', mins),
        usedPct,
        resetsAt: d.resetTime || d.reset_time || '',
        windowMinutes: mins || 300,
        display: `${Math.max(0, Math.round(usedRaw))} / ${Math.round(lim)}`,
      }))
    }
  }

  const uObj = payload.usages && typeof payload.usages === 'object' ? payload.usages : null
  if (uObj) {
    const specs = [
      ['limit_5h', '5h', '5 小时窗口', 300],
      ['limit_7d', '7d', '7 天窗口', 10080],
      ['limit_month_total', 'month', '月度总额', 43200],
    ]
    for (const [field, key, label, mins] of specs) {
      const w = uObj[field]
      if (!w || typeof w !== 'object') continue
      const ratio = Number(w.used_ratio)
      if (!Number.isFinite(ratio)) continue
      const usedPct = clampPct(ratio <= 1 ? ratio * 100 : ratio)
      if (byKey.has(key) && usedPct === 0 && byKey.get(key).usedPct > 0) continue
      byKey.set(key, makeWindow({
        id: `kimi-${key}`,
        name: label,
        usedPct,
        resetsAt: w.reset_time || w.resetTime || '',
        windowMinutes: mins,
        display: `${usedPct}% 已用`,
      }))
    }
  }

  for (const k of ['5h', '7d', 'month']) {
    if (byKey.has(k)) windows.push(byKey.get(k))
  }
  for (const [k, v] of byKey.entries()) {
    if (!['5h', '7d', 'month'].includes(k)) windows.push(v)
  }

  // Legacy / Moonshot Open Platform balance payload support
  const data = payload?.data || payload || {}
  const hasBalanceFields = data.available_balance !== undefined || data.cash_balance !== undefined || data.balance !== undefined
  const balanceNum = Number(data.available_balance ?? data.cash_balance ?? data.balance ?? 0)
  const used = Number(data.used ?? data.consumed ?? 0)
  const limit = Number(data.limit ?? data.total ?? (balanceNum + used))
  const level = payload.user?.membership?.level || payload.plan || ''
  return {
    provider: 'kimi',
    windows,
    plan: String(level || '').replace(/^LEVEL_/i, ''),
    available: Number.isFinite(balanceNum) ? balanceNum : 0,
    used: Number.isFinite(used) ? used : 0,
    limit: Number.isFinite(limit) ? limit : 0,
    unit: String(data.currency || 'CNY'),
    pace: computeCyclePaceSummary({ used, limit }),
    empty: windows.length === 0 && !hasBalanceFields,
  }
}

export function parseAntigravityQuotaSummary(summaryPayload, userStatusPayload = null) {
  const groups = Array.isArray(summaryPayload?.response?.groups)
    ? summaryPayload.response.groups
    : (Array.isArray(summaryPayload?.groups) ? summaryPayload.groups : [])

  const windows = []
  for (const g of groups) {
    const gName = String(g?.displayName || '').trim()
    const buckets = Array.isArray(g?.buckets) ? g.buckets : []
    const sorted = [...buckets].sort((a, b) => {
      const wa = String(a?.window || a?.bucketId || '').includes('5h') ? 0 : 1
      const wb = String(b?.window || b?.bucketId || '').includes('5h') ? 0 : 1
      return wa - wb
    })
    for (const b of sorted) {
      if (b?.remainingFraction === undefined || b?.remainingFraction === null) continue
      const remPct = clampPct(Number(b.remainingFraction) * 100)
      const usedPct = clampPct(100 - remPct)
      const key = `${gName} ${b.bucketId || b.window || ''}`
      const mins = String(b.window || b.bucketId || '').includes('5h')
        ? 300
        : String(b.window || b.bucketId || '').includes('week') ? 10080 : 0
      windows.push(makeWindow({
        id: String(b.bucketId || `ag-${windows.length}`),
        name: formatWindowNameZh(key, mins),
        usedPct,
        remainingPct: remPct,
        resetsAt: String(b.resetTime || ''),
        windowMinutes: mins,
        display: `${remPct}% 剩余`,
      }))
    }
  }

  const us = userStatusPayload?.userStatus || userStatusPayload || {}
  if (windows.length === 0 && Array.isArray(us?.cascadeModelConfigData?.clientModelConfigs)) {
    const seen = new Set()
    for (const cfg of us.cascadeModelConfigData.clientModelConfigs) {
      const qi = cfg?.quotaInfo
      if (!qi || qi.remainingFraction === undefined) continue
      const lbl = String(cfg.label || cfg.modelId || '').trim()
      if (!lbl || seen.has(lbl)) continue
      seen.add(lbl)
      const remPct = clampPct(Number(qi.remainingFraction) * 100)
      windows.push(makeWindow({
        id: String(cfg.modelId || `ag-m-${windows.length}`),
        name: lbl,
        usedPct: clampPct(100 - remPct),
        remainingPct: remPct,
        resetsAt: String(qi.resetTime || ''),
        display: `${remPct}% 剩余`,
      }))
      if (windows.length >= 4) break
    }
  }

  const plan = String(
    us?.userTier?.name || us?.planStatus?.planInfo?.planName || '',
  ).trim()
  const email = String(us?.email || '').trim()

  return {
    provider: 'antigravity',
    windows,
    plan,
    accountHint: maskAccountHint(email),
    empty: windows.length === 0,
  }
}

export function parseGrokBillingPayload(creditsPayload = {}, legacyBillingPayload = null, userPayload = null) {
  const data = creditsPayload?.data || creditsPayload || {}
  // Legacy credits-count shape (unit test compatibility)
  const hasLegacyCredits = data.remainingCredits !== undefined || data.usedCredits !== undefined || data.totalCredits !== undefined || data.remaining_balance !== undefined
  const remaining = Number(data.remainingCredits ?? data.remaining_balance ?? data.balance ?? 0)
  const usedLegacy = Number(data.usedCredits ?? data.used ?? 0)
  const limitLegacy = Number(data.totalCredits ?? data.limit ?? (remaining + usedLegacy))
  const legacyPace = computeCyclePaceSummary({ used: usedLegacy, limit: limitLegacy })

  const cfg = creditsPayload?.config || creditsPayload || {}
  const period = cfg?.currentPeriod && typeof cfg.currentPeriod === 'object' ? cfg.currentPeriod : null
  const legacyCfg = legacyBillingPayload?.config || {}

  const resetsAt = String(
    period?.end || cfg?.billingPeriodEnd || legacyCfg?.billingPeriodEnd || '',
  ).trim()

  const pType = String(period?.type || '').toUpperCase()
  const windowMinutes = pType.includes('WEEK')
    ? 10080
    : pType.includes('DAY')
      ? 1440
      : pType.includes('MONTH')
        ? 43200
        : (period ? 10080 : 0)

  const readVal = v => (v && typeof v === 'object' && v.val !== undefined ? Number(v.val) : Number(v))
  const finitePct = v => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? clampPct(v) : null)

  let usedPct = null
  let display = ''
  let usageReported = true
  if (finitePct(period?.usedPercent) !== null) {
    usedPct = finitePct(period.usedPercent)
  } else if (finitePct(cfg?.creditUsagePercent) !== null) {
    usedPct = finitePct(cfg.creditUsagePercent)
  } else if (finitePct(cfg?.usedPercent) !== null) {
    usedPct = finitePct(cfg.usedPercent)
  } else if (period?.usedRatio !== undefined && Number.isFinite(Number(period.usedRatio))) {
    const r = Number(period.usedRatio)
    usedPct = clampPct(r <= 1 ? r * 100 : r)
  } else {
    const used = readVal(period?.used ?? period?.includedUsed ?? cfg?.used ?? legacyCfg?.used)
    const limit = readVal(period?.limit ?? period?.includedLimit ?? cfg?.limit ?? legacyCfg?.monthlyLimit)
    if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
      usedPct = clampPct((used / limit) * 100)
      display = `${used} / ${limit}`
    } else if (cfg?.isUnifiedBillingUser === true && period?.start && period?.end) {
      usedPct = 0
      usageReported = false
      display = '官方未返回已用量'
    }
  }

  const windows = []
  const mainId = pType.includes('MONTH') ? 'grok-month' : 'grok-7d'
  const mainMinutes = windowMinutes || 10080
  const periodName = formatWindowNameZh(pType.includes('MONTH') ? 'monthly' : '7d', mainMinutes)
  if (usedPct !== null) {
    windows.push(makeWindow({
      id: mainId,
      name: periodName,
      usedPct,
      resetsAt,
      windowMinutes: mainMinutes,
      display: display || `${clampPct(100 - usedPct)}% 剩余`,
      usageReported,
    }))
  }

  const products = Array.isArray(cfg?.productUsage) ? cfg.productUsage : []
  const seenProducts = new Set()
  for (const item of products) {
    const pct = finitePct(item?.usagePercent ?? item?.usedPercent)
    const product = String(item?.product || item?.name || '').trim().slice(0, 60)
    if (pct === null || !product || seenProducts.has(product)) continue
    seenProducts.add(product)
    windows.push(makeWindow({
      id: `${mainId}-${product}`,
      name: `${product} · ${periodName.replace(/窗口$/, '').trim()}`,
      usedPct: pct,
      resetsAt,
      windowMinutes: mainMinutes,
      display: `${clampPct(100 - pct)}% 剩余`,
    }))
  }

  const odCap = readVal(cfg?.onDemandCap)
  const odUsed = readVal(cfg?.onDemandUsed)
  if (Number.isFinite(odCap) && odCap > 0 && Number.isFinite(odUsed)) {
    const pct = clampPct((odUsed / odCap) * 100)
    windows.push(makeWindow({
      id: 'grok-on-demand',
      name: '按需额度',
      usedPct: pct,
      resetsAt,
      windowMinutes: mainMinutes,
      display: `$${(odUsed / 100).toFixed(2)} / $${(odCap / 100).toFixed(2)}`,
    }))
  }

  const prepaid = readVal(cfg?.prepaidBalance)
  const balance = Number.isFinite(prepaid) && prepaid > 0 ? `$${(prepaid / 100).toFixed(2)}` : ''

  const note = windows.length === 0
    ? ''
    : usageReported
      ? '官方仅返回周期配额，不含本地对话统计'
      : '官方仅返回重置周期，未返回已用量'

  const plan = String(
    userPayload?.teamName
      || cfg?.planName
      || (userPayload?.hasGrokCodeAccess ? 'Grok 订阅' : (cfg?.isUnifiedBillingUser ? 'Grok 订阅' : '')),
  ).trim()

  return {
    provider: 'grok',
    windows,
    plan,
    balance,
    note,
    accountHint: maskAccountHint(userPayload?.email || ''),
    available: Number.isFinite(remaining) ? remaining : 0,
    used: Number.isFinite(usedLegacy) ? usedLegacy : 0,
    limit: Number.isFinite(limitLegacy) ? limitLegacy : 0,
    unit: String(data.currency || 'USD'),
    pace: legacyPace,
    empty: windows.length === 0 && !balance && !hasLegacyCredits,
  }
}

export function parseCodexUsagePayload(payload = {}) {
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length === 0) {
    return { provider: 'codex', plan: '', usedPercent: 0, remainingPercent: null, resetAt: 0, windows: [], balance: '', pace: computeCyclePaceSummary(), empty: true }
  }
  const rl = payload.rate_limit || payload.rateLimit || {}
  const windows = []
  const addWin = (w, fallbackId, fallbackMins) => {
    if (!w || typeof w !== 'object') return
    const rawPct = w.used_percent ?? w.usedPercent
    if (rawPct === undefined || rawPct === null || !Number.isFinite(Number(rawPct))) return
    const usedPct = clampPct(rawPct)
    const mins = Number(w.limit_window_seconds || 0) > 0
      ? Math.round(Number(w.limit_window_seconds) / 60)
      : fallbackMins
    let resetsAt = ''
    if (w.reset_at) {
      const ms = parseUsageTimestamp(w.reset_at)
      resetsAt = ms ? new Date(ms).toISOString() : String(w.reset_at)
    } else if (Number(w.reset_after_seconds || 0) > 0) {
      resetsAt = new Date(Date.now() + Number(w.reset_after_seconds) * 1000).toISOString()
    }
    windows.push(makeWindow({
      id: fallbackId,
      name: formatWindowNameZh('', mins),
      usedPct,
      resetsAt,
      windowMinutes: mins,
      display: `${clampPct(100 - usedPct)}% 剩余`,
    }))
  }
  addWin(rl.primary_window || rl.primaryWindow || payload.primary, 'codex-5h', 300)
  addWin(rl.secondary_window || rl.secondaryWindow || payload.secondary, 'codex-7d', 10080)

  let balance = ''
  const credits = payload.credits
  if (credits && credits.has_credits && credits.balance !== undefined && credits.balance !== null) {
    balance = `$${Number(credits.balance).toFixed(2)}`
  }
  const primary = rl.primary_window || rl.primaryWindow || payload.primary || {}
  const usedPercent = Number(primary.used_percent ?? primary.usedPercent ?? payload?.used_percent ?? 0)
  const resetAt = parseUsageTimestamp(primary.reset_at ?? payload?.reset_at ?? (windows[0]?.resetAt || 0))
  return {
    provider: 'codex',
    plan: String(payload.plan_type || payload.planType || payload.plan || '').trim(),
    usedPercent: Number.isFinite(usedPercent) ? usedPercent : 0,
    remainingPercent: Number.isFinite(usedPercent) ? Math.max(0, 100 - usedPercent) : null,
    resetAt,
    windows,
    balance,
    pace: computeCyclePaceSummary({ used: usedPercent, limit: 100 }),
    empty: windows.length === 0 && !balance,
  }
}

export const parseCodexWhamUsagePayload = parseCodexUsagePayload

export function parseClaudeUsagePayload(payload = {}) {
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length === 0) {
    return { provider: 'claude', fiveHourPercent: 0, sevenDayPercent: 0, resetAt: 0, windows: [], pace: computeCyclePaceSummary(), empty: true }
  }
  const windows = []
  const specs = [
    ['five_hour', 'claude-5h', '5 小时窗口', 300],
    ['seven_day', 'claude-7d', '7 天窗口', 10080],
    ['seven_day_sonnet', 'claude-sonnet-7d', 'Sonnet · 7 天', 10080],
  ]
  for (const [key, id, label, mins] of specs) {
    const w = payload[key]
    if (!w || typeof w !== 'object' || w.utilization === undefined || w.utilization === null) continue
    const raw = Number(w.utilization)
    if (!Number.isFinite(raw)) continue
    const usedPct = clampPct(raw < 1 && raw > 0 ? raw * 100 : raw)
    windows.push(makeWindow({
      id,
      name: label,
      usedPct,
      resetsAt: String(w.resets_at || w.resetsAt || ''),
      windowMinutes: mins,
      display: `${clampPct(100 - usedPct)}% 剩余`,
    }))
  }
  const fiveHour = payload?.five_hour || payload?.session || {}
  const sevenDay = payload?.seven_day || payload?.weekly || {}
  const raw5 = Number(fiveHour.utilization ?? 0)
  const raw7 = Number(sevenDay.utilization ?? 0)
  const util5h = Number.isFinite(raw5) ? (raw5 < 1 && raw5 > 0 ? clampPct(raw5 * 100) : raw5) : 0
  const util7d = Number.isFinite(raw7) ? (raw7 < 1 && raw7 > 0 ? clampPct(raw7 * 100) : raw7) : 0
  return {
    provider: 'claude',
    fiveHourPercent: util5h,
    sevenDayPercent: util7d,
    resetAt: parseUsageTimestamp(fiveHour.resets_at ?? fiveHour.resetsAt ?? sevenDay.resets_at ?? sevenDay.resetsAt ?? 0),
    windows,
    pace: computeCyclePaceSummary({ used: Math.max(util5h, util7d), limit: 100 }),
    empty: windows.length === 0,
  }
}

export const parseClaudeOAuthUsagePayload = parseClaudeUsagePayload

export function parseDeepSeekBalancePayload(payload = {}) {
  const infos = Array.isArray(payload?.balance_infos) ? payload.balance_infos : []
  if (infos.length === 0) {
    return { provider: 'deepseek', balance: '', balanceDetail: '', numericBalance: null, isAvailable: null, plan: '', empty: true }
  }
  const primary = infos.find(b => b.currency === 'CNY') || infos[0]
  const sym = primary.currency === 'CNY' ? '¥' : primary.currency === 'USD' ? '$' : `${primary.currency} `
  const totalStr = String(primary.total_balance ?? '0.00')
  const numericBalance = Number(primary.total_balance ?? 0)
  const breakdown = infos.map(b => {
    const s = b.currency === 'CNY' ? '¥' : b.currency === 'USD' ? '$' : `${b.currency} `
    return `${s}${b.total_balance}（充值 ${s}${b.topped_up_balance || 0} + 赠金 ${s}${b.granted_balance || 0}）`
  }).join(' · ')
  const isAvailable = payload?.is_available !== undefined ? Boolean(payload.is_available) : (Number.isFinite(numericBalance) && numericBalance > 0)
  return {
    provider: 'deepseek',
    balance: `${sym}${totalStr}`,
    balanceDetail: breakdown,
    numericBalance: Number.isFinite(numericBalance) ? numericBalance : 0,
    isAvailable,
    plan: isAvailable ? '可用' : '余额不足',
    empty: false,
  }
}

export function parseOpenRouterCreditsPayload(payload = {}) {
  const data = payload?.data || payload || {}
  if (data.total_credits === undefined && data.total_usage === undefined) {
    return { provider: 'openrouter', balance: '', balanceDetail: '', numericBalance: null, windows: [], empty: true }
  }
  const total = Number(data.total_credits ?? 0)
  const used = Number(data.total_usage ?? 0)
  const remaining = Math.max(0, total - used)
  const usedPct = total > 0 ? clampPct((used / total) * 100) : 0
  return {
    provider: 'openrouter',
    plan: 'Credits',
    balance: `$${remaining.toFixed(2)}`,
    balanceDetail: `已用 $${used.toFixed(2)} / 总额 $${total.toFixed(2)}`,
    numericBalance: remaining,
    windows: total > 0 ? [makeWindow({ id: 'or-credits', name: '充值额度', usedPct, display: `$${remaining.toFixed(2)} 剩余` })] : [],
    empty: false,
  }
}

export function parseGeminiUsagePayload(payload = {}) {
  const used = Number(payload?.used ?? payload?.requests_used ?? 0)
  const limit = Number(payload?.limit ?? payload?.requests_limit ?? 0)
  return {
    provider: 'gemini',
    used: Number.isFinite(used) ? used : 0,
    limit: Number.isFinite(limit) ? limit : 0,
    pace: computeCyclePaceSummary({ used, limit }),
  }
}

export function parseHermesUsagePayload(payload = {}) {
  const used = Number(payload?.used ?? payload?.total_tokens ?? 0)
  const limit = Number(payload?.limit ?? 0)
  return {
    provider: 'hermes',
    model: String(payload?.model || ''),
    used: Number.isFinite(used) ? used : 0,
    limit: Number.isFinite(limit) ? limit : 0,
    pace: computeCyclePaceSummary({ used, limit }),
  }
}

/* ---------- Network Helpers ---------- */

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 10000, fetchImpl = fetch) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { ...options, signal: controller.signal })
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = null }
    return { ok: res.ok, status: res.status, data, text }
  } finally {
    clearTimeout(timer)
  }
}

/* ---------- Exhaustion & Snapshot Merge Helpers ---------- */

export function computeProbeExhausted(res) {
  if (!res || res.status !== 'ok') return false
  if (res.isAvailable === false) return true
  const wins = Array.isArray(res.windows) ? res.windows : []
  if (wins.length > 0) {
    const reported = wins.filter(w => w && w.usageReported !== false)
    if (reported.length > 0 && reported.some(w => {
      const rem = w.remainingPct !== undefined && w.remainingPct !== null
        ? Number(w.remainingPct)
        : 100 - Number(w.usedPct ?? 0)
      return Number.isFinite(rem) && rem <= 0
    })) {
      return true
    }
  }
  if (wins.length === 0 && typeof res.numericBalance === 'number' && Number.isFinite(res.numericBalance) && res.numericBalance <= 0) {
    return true
  }
  return false
}

/**
 * Preserve the last valid balance / windows snapshot when a subsequent refresh hits a transient
 * network or HTTP error so the user never loses visibility of their real quota numbers.
 */
export function mergeQuotaProbeResult(prevStatus, nextProbe) {
  const prev = prevStatus && typeof prevStatus === 'object' ? prevStatus : null
  const next = nextProbe && typeof nextProbe === 'object' ? { ...nextProbe } : {}
  if (next.status === 'ok') {
    delete next.stale
    delete next.lastValidCheckedAt
    return next
  }
  // #133 A snapshot only stands in for the same credential source (e.g. never one Hermes profile's balance
  // under another profile's failing key). Rows written before #133 have no sourceRef and match only each other.
  const prevHasSnapshot = Boolean(
    prev
    && (prev.status === 'ok' || prev.stale === true)
    && (prev.balance || (Array.isArray(prev.windows) && prev.windows.length > 0))
    && String(prev.sourceRef || '') === String(next.sourceRef || ''),
  )
  if (next.status === 'error' && prevHasSnapshot) {
    return {
      ...next,
      stale: true,
      lastValidCheckedAt: Number(prev.lastValidCheckedAt || prev.checkedAt || 0),
      balance: next.balance || prev.balance || '',
      balanceDetail: next.balanceDetail || prev.balanceDetail || '',
      windows: (Array.isArray(next.windows) && next.windows.length > 0) ? next.windows : (prev.windows || []),
      plan: next.plan || prev.plan || '',
      accountHint: next.accountHint || prev.accountHint || '',
      paceSummary: next.paceSummary || prev.paceSummary || '',
    }
  }
  return next
}

/* ---------- Local Credential & Metadata Extraction ---------- */

function providerEnvVarNames(provider) {
  switch (String(provider || '').toLowerCase()) {
    case 'hermes': return ['HERMES_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY']
    case 'codex': return ['CODEX_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY']
    case 'claude': return ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']
    case 'gemini':
    case 'antigravity': return ['GEMINI_API_KEY', 'GOOGLE_API_KEY']
    case 'grok': return ['GROK_API_KEY', 'XAI_API_KEY']
    case 'kimi': return ['KIMI_CODE_API_KEY', 'KIMI_API_KEY', 'MOONSHOT_API_KEY']
    case 'deepseek': return ['DEEPSEEK_API_KEY']
    case 'openrouter': return ['OPENROUTER_API_KEY']
    default: return []
  }
}

function readSafeAccountMetadata(filePath) {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile() || stat.size > 512 * 1024) return { exists: stat.isFile(), size: stat.size }
    const raw = readFileSync(filePath, 'utf8')
    if (filePath.endsWith('.json')) {
      const parsed = JSON.parse(raw)
      const email = parsed?.email || parsed?.account?.email || parsed?.user?.email || ''
      const plan = parsed?.plan || parsed?.plan_type || parsed?.subscription || parsed?.claudeAiOauth?.subscriptionType || ''
      return {
        exists: true,
        format: 'json',
        data: parsed,
        accountHint: email ? maskAccountHint(email) : '',
        plan: String(plan || ''),
        updatedAt: Math.round(stat.mtimeMs),
      }
    }
    return { exists: true, format: 'text', accountHint: '', plan: '', updatedAt: Math.round(stat.mtimeMs) }
  } catch {
    return { exists: false }
  }
}

function extractSecretFromFile(filePath, provider) {
  if (!filePath || !existsSync(filePath)) return null
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.json')) {
    const meta = readSafeAccountMetadata(filePath)
    if (!meta.exists || !meta.data) return null
    const d = meta.data
    if (provider === 'grok') {
      const entries = Object.values(d).filter(v => v && typeof v === 'object' && v.key)
      if (entries.length > 0) {
        const entryMs = e => parseUsageTimestamp(e.expires_at) || parseUsageTimestamp(e.create_time)
        entries.sort((a, b) => entryMs(b) - entryMs(a))
        const pick = entries[0]
        const expiresMs = parseUsageTimestamp(pick.expires_at)
        return {
          secret: String(pick.key || '').trim(),
          email: String(pick.email || '').trim(),
          expired: expiresMs > 0 && expiresMs < Date.now(),
          file: filePath,
          meta,
        }
      }
    }
    const oauth = d.claudeAiOauth || d.tokens || d
    const token = String(
      oauth?.accessToken || oauth?.access_token || d.access_token || d.accessToken || d.token || d.api_key || d.apiKey || d.key || '',
    ).trim()
    return {
      secret: token,
      accountId: String(oauth?.account_id || d.account_id || '').trim(),
      email: String(d.email || d.account?.email || d.user?.email || '').trim(),
      plan: String(oauth?.subscriptionType || d.plan_type || d.plan || '').trim(),
      apiKeyOnly: Boolean(!token && d.OPENAI_API_KEY),
      file: filePath,
      meta,
    }
  }
  if (lower.endsWith('.toml')) {
    const tok = readTomlKey(filePath, ['api_key', 'kimi_api_key', 'KIMI_CODE_API_KEY', 'token'])
    if (tok) return { secret: tok, file: filePath }
  }
  const envKeys = providerEnvVarNames(provider)
  if (envKeys.length) {
    const tok = readDotEnvFirst([filePath], envKeys)
    if (tok) return { secret: tok, file: filePath }
  }
  const meta = readSafeAccountMetadata(filePath)
  return meta.exists ? { secret: '', file: filePath, meta } : null
}

// #133 A quota row may name a Hermes Kimi provider or one of its aliases (hermes_cli/auth.py _PROVIDER_ALIASES);
// it then only takes credentials of that provider. 'kimi' stays WishRun's generic monitor (any Kimi credential).
const KIMI_ROW_PROVIDERS = Object.freeze({
  kimi: '',
  'kimi-coding': 'kimi-coding', 'kimi-for-coding': 'kimi-coding', moonshot: 'kimi-coding',
  'kimi-coding-cn': 'kimi-coding-cn', 'kimi-cn': 'kimi-coding-cn', 'moonshot-cn': 'kimi-coding-cn',
})

/** '' for the generic Kimi monitor, the Hermes provider id for an alias row, undefined when not Kimi. */
export function kimiRowProvider(provider) {
  const key = String(provider || '').trim().toLowerCase()
  return Object.hasOwn(KIMI_ROW_PROVIDERS, key) ? KIMI_ROW_PROVIDERS[key] : undefined
}

// Process variables, in lookup order, with the Hermes provider each one feeds (hermes acp inherits this
// environment). KIMI_CODE_API_KEY and MOONSHOT_API_KEY feed no engine provider: their region is unknown.
const KIMI_ENV_SOURCES = Object.freeze([
  ['KIMI_CODE_API_KEY', '', 'unknown', ''],
  ['KIMI_API_KEY', 'kimi-coding', 'global', 'KIMI_BASE_URL'],
  ['KIMI_CODING_API_KEY', 'kimi-coding', 'global', 'KIMI_BASE_URL'],
  ['KIMI_CN_API_KEY', 'kimi-coding-cn', 'cn', ''],
  ['MOONSHOT_API_KEY', '', 'unknown', ''],
])

function discoverKimiLocalSecret(over, rowProvider = '') {
  const { env } = over
  const accept = id => !rowProvider || id === rowProvider
  for (const [k, providerId, region, baseUrlEnv] of KIMI_ENV_SOURCES) {
    if (!accept(providerId)) continue
    const v = String(env?.[k] || '').trim()
    if (v) {
      return {
        secret: v, envVar: k, region: kimiKeyRegion(v, region, baseUrlEnv ? env?.[baseUrlEnv] : ''),
        source: 'env_var', sourceLabel: '本机环境变量直连', ref: `env:${k}`,
      }
    }
  }
  // Native Kimi CLI accounts keep their own label and only feed the generic monitor.
  if (!rowProvider) {
    const cred = readJsonFirst(credentialCandidates('kimi', over))
    const tok = String(cred?.data?.access_token || cred?.data?.token || cred?.data?.api_key || '').trim()
    if (tok) {
      // credentials/kimi-code.json is the CLI's Kimi Code login; other files say nothing about the endpoint.
      const region = basename(cred.path) === 'kimi-code.json' ? 'code' : kimiKeyRegion(tok, 'unknown')
      return { secret: tok, file: cred.path, region, source: 'credential_file', sourceLabel: '本机 Kimi CLI 凭据直连', ref: 'native:kimi-cli' }
    }
    for (const cfg of credentialCandidates('kimi-config', over)) {
      const hit = readTomlKeyWithBaseUrl(cfg, ['api_key', 'kimi_api_key', 'KIMI_CODE_API_KEY'])
      if (hit) {
        return {
          secret: hit.key, file: cfg, region: kimiKeyRegion(hit.key, 'unknown', hit.baseUrl),
          source: 'credential_file', sourceLabel: '本机 Kimi 配置直连', ref: 'native:kimi-config',
        }
      }
    }
  }
  const hermes = discoverHermesKimiCredential({ ...over, accept })
  if (hermes) return { secret: hermes.secret, region: hermes.region, source: 'local', sourceLabel: hermes.sourceLabel, ref: hermes.ref }
  return null
}

function discoverDeepSeekLocalSecret(over) {
  const fromEnv = String(over.env?.DEEPSEEK_API_KEY || '').trim()
  if (fromEnv) return { secret: fromEnv, envVar: 'DEEPSEEK_API_KEY', source: 'env_var', sourceLabel: '本机环境变量直连', ref: 'env:DEEPSEEK_API_KEY' }
  const hermes = discoverHermesCredential('deepseek', over)
  if (hermes) return { secret: hermes.secret, source: 'local', sourceLabel: hermes.sourceLabel, ref: hermes.ref }
  return null
}

function discoverOpenRouterLocalSecret(over) {
  const fromEnv = String(over.env?.OPENROUTER_API_KEY || '').trim()
  if (fromEnv) return { secret: fromEnv, envVar: 'OPENROUTER_API_KEY', source: 'env_var', sourceLabel: '本机环境变量直连', ref: 'env:OPENROUTER_API_KEY' }
  const hermes = discoverHermesCredential('openrouter', over)
  if (hermes) return { secret: hermes.secret, source: 'local', sourceLabel: hermes.sourceLabel, ref: hermes.ref }
  return null
}

function discoverGrokLocalAuth(over) {
  const hit = readJsonFirst(credentialCandidates('grok', over))
  if (hit) {
    const parsed = hit.data
    const entries = Object.values(parsed || {}).filter(v => v && typeof v === 'object' && v.key)
    if (entries.length > 0) {
      const entryMs = e => parseUsageTimestamp(e.expires_at) || parseUsageTimestamp(e.create_time)
      entries.sort((a, b) => entryMs(b) - entryMs(a))
      const pick = entries[0]
      const expiresMs = parseUsageTimestamp(pick.expires_at)
      const expired = expiresMs > 0 && expiresMs < Date.now()
      return {
        secret: String(pick.key || '').trim(),
        email: String(pick.email || '').trim(),
        expired,
        file: hit.path,
        source: 'credential_file',
        sourceLabel: '本机 Grok 凭据直连',
        ref: 'native:grok',
      }
    }
    const directTok = String(parsed?.access_token || parsed?.token || parsed?.api_key || '').trim()
    if (directTok) {
      return { secret: directTok, email: String(parsed?.email || ''), expired: false, file: hit.path, source: 'credential_file', sourceLabel: '本机 Grok 凭据直连', ref: 'native:grok' }
    }
  }
  const hermes = discoverHermesCredential('grok', over)
  if (hermes) return { secret: hermes.secret, email: '', expired: false, file: hermes.file || '', source: 'local', sourceLabel: hermes.sourceLabel, ref: hermes.ref }
  for (const k of ['GROK_API_KEY', 'XAI_API_KEY']) {
    const v = String(over.env?.[k] || '').trim()
    if (v) return { secret: v, email: '', expired: false, envVar: k, source: 'env_var', sourceLabel: '本机环境变量直连', ref: `env:${k}` }
  }
  return null
}

function discoverCodexLocalAuth(over) {
  const hit = readJsonFirst(credentialCandidates('codex', over))
  if (hit) {
    const parsed = hit.data
    const tokens = parsed?.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : null
    const accessToken = String(tokens?.access_token || parsed?.access_token || '').trim()
    const accountId = String(tokens?.account_id || parsed?.account_id || '').trim()
    const email = String(parsed?.email || parsed?.account?.email || parsed?.user?.email || '').trim()
    const plan = String(parsed?.plan_type || parsed?.plan || '').trim()
    if (accessToken) {
      return { accessToken, accountId, email, plan, file: hit.path, apiKeyOnly: false, metadataOnly: false, source: 'credential_file', sourceLabel: '本机 Codex 凭据直连', ref: 'native:codex' }
    }
    if (parsed?.OPENAI_API_KEY) {
      return { accessToken: '', accountId: '', email, plan, file: hit.path, apiKeyOnly: true, metadataOnly: false, source: 'credential_file', ref: 'native:codex' }
    }
    if (email || plan) {
      return { accessToken: '', accountId: '', email, plan, file: hit.path, apiKeyOnly: false, metadataOnly: true, source: 'credential_file', ref: 'native:codex' }
    }
  }
  const hermes = discoverHermesCredential('codex', over)
  if (hermes) {
    return { accessToken: hermes.secret, accountId: hermes.accountId || '', email: '', plan: '', file: hermes.file || '', apiKeyOnly: false, metadataOnly: false, source: 'local', sourceLabel: hermes.sourceLabel, ref: hermes.ref }
  }
  return null
}

async function discoverClaudeLocalAuth(over, allowHostDiscovery) {
  const fromEnvOAuth = String(over.env?.CLAUDE_CODE_OAUTH_TOKEN || '').trim()
  if (fromEnvOAuth && fromEnvOAuth.startsWith('sk-ant-oat')) {
    return { token: fromEnvOAuth, plan: '', envVar: 'CLAUDE_CODE_OAUTH_TOKEN', source: 'env_var', sourceLabel: '本机环境变量直连', ref: 'env:CLAUDE_CODE_OAUTH_TOKEN' }
  }
  const hit = readJsonFirst(credentialCandidates('claude', over))
  if (hit) {
    const parsed = hit.data
    const oauth = parsed?.claudeAiOauth || parsed
    const token = String(oauth?.accessToken || oauth?.access_token || '').trim()
    if (token) {
      return {
        token,
        plan: String(oauth?.subscriptionType || parsed?.plan || '').trim(),
        email: String(parsed?.email || parsed?.oauthAccount?.emailAddress || '').trim(),
        file: hit.path,
        source: 'credential_file',
        sourceLabel: '本机 Claude 凭据直连',
        ref: 'native:claude',
      }
    }
  }
  if (allowHostDiscovery && usesMacKeychain(over)) {
    try {
      const { stdout } = await execFileAsync(
        'security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        { timeout: 2000, maxBuffer: 256 * 1024 },
      )
      const parsed = JSON.parse(String(stdout || '{}').trim())
      const oauth = parsed?.claudeAiOauth || parsed
      const token = String(oauth?.accessToken || oauth?.access_token || '').trim()
      if (token) {
        return {
          token,
          plan: String(oauth?.subscriptionType || '').trim(),
          source: 'local',
          sourceLabel: '本机钥匙串直连',
          ref: 'native:claude-keychain',
        }
      }
    } catch {
      // keychain item not present or locked
    }
  }
  const hermes = discoverHermesCredential('claude', over)
  if (hermes) {
    return { token: hermes.secret, plan: '', file: hermes.file || '', source: 'local', sourceLabel: hermes.sourceLabel, ref: hermes.ref }
  }
  if (hit) {
    const meta = readSafeAccountMetadata(hit.path)
    if (meta.exists) {
      return { token: '', metadataOnly: true, file: hit.path, accountHint: meta.accountHint, plan: meta.plan, source: 'credential_file', sourceLabel: '本机 Claude 凭据文件', ref: 'native:claude' }
    }
  }
  const apiKeyEnv = String(over.env?.ANTHROPIC_API_KEY || '').trim()
  if (apiKeyEnv) {
    return { token: '', metadataOnly: true, envVar: 'ANTHROPIC_API_KEY', source: 'env_var', sourceLabel: '本机环境变量', ref: 'env:ANTHROPIC_API_KEY' }
  }
  return null
}

function discoverGeminiLocalOAuth(over) {
  const hit = readJsonFirst(credentialCandidates('gemini', over))
  if (hit) {
    const parsed = hit.data
    const token = String(parsed?.access_token || '').trim()
    const expiry = Number(parsed?.expiry_date || 0)
    if (token) {
      const expired = expiry > 0 && expiry < Date.now() - 30_000
      return { token: expired ? '' : token, expired, file: hit.path, source: 'credential_file', sourceLabel: '本机 Gemini 凭据直连', ref: 'native:gemini' }
    }
  }
  const hermes = discoverHermesCredential('antigravity', over)
  if (hermes) return { token: hermes.secret, expired: false, file: hermes.file || '', source: 'local', sourceLabel: hermes.sourceLabel, ref: hermes.ref }
  return null
}

/* ---------- Official Vendor HTTP Probes ---------- */

async function probeDeepSeekDirect(secret, endpoint, opts) {
  const { source = 'direct', sourceLabel = 'DeepSeek 官方直连', fetchImpl = fetch, timeoutMs = 10000 } = opts
  const checkedAt = Date.now()
  if (!secret) {
    return { configured: false, status: 'unconfigured', source: 'none', sourceLabel: 'DeepSeek 官方接口', windows: [], balance: '', exhausted: false, error: '未检测到 DeepSeek API Key：请配置 DEEPSEEK_API_KEY 或点击编辑填入', checkedAt }
  }
  const url = endpoint || 'https://api.deepseek.com/user/balance'
  try {
    const res = await fetchJsonWithTimeout(url, {
      headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json' },
    }, timeoutMs, fetchImpl)
    if (!res.ok) {
      const msg = res.data?.error?.message || res.data?.message || `HTTP ${res.status}`
      return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `认证失败：${msg}`, checkedAt }
    }
    const parsed = parseDeepSeekBalancePayload(res.data)
    if (parsed.empty) {
      return { configured: true, status: 'empty', source, sourceLabel, windows: [], balance: '', exhausted: false, error: '认证成功，未读到余额明细', checkedAt }
    }
    const out = {
      configured: true,
      status: 'ok',
      source,
      sourceLabel,
      plan: parsed.plan,
      balance: parsed.balance,
      balanceDetail: parsed.balanceDetail,
      numericBalance: parsed.numericBalance,
      isAvailable: parsed.isAvailable,
      windows: [],
      error: '',
      checkedAt,
    }
    out.exhausted = computeProbeExhausted(out)
    return out
  } catch (err) {
    return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `请求失败：${err?.message || err}`, checkedAt }
  }
}

const KIMI_CODE_USAGES_URL = 'https://api.kimi.com/coding/v1/usages'
const KIMI_QUOTA_URLS = Object.freeze({
  code: KIMI_CODE_USAGES_URL,
  cn: 'https://api.moonshot.cn/v1/users/me/balance',
  global: 'https://api.moonshot.ai/v1/users/me/balance',
})

/**
 * #133 Quota URL for a Kimi credential. An explicitly configured endpoint wins; the preset Kimi Code URL counts as
 * automatic. Otherwise the region the credential is served from decides ('code' | 'cn' | 'global'); an unknown
 * region yields '' and nothing is requested — never a guessed endpoint.
 */
export function kimiQuotaUrl(endpoint, region) {
  const explicit = String(endpoint || '').trim()
  if (explicit && explicit !== KIMI_CODE_USAGES_URL) return explicit
  return Object.hasOwn(KIMI_QUOTA_URLS, region) ? KIMI_QUOTA_URLS[region] : ''
}

async function probeKimiDirect(secret, endpoint, opts) {
  const { source = 'direct', sourceLabel = 'Kimi 官方直连', fetchImpl = fetch, timeoutMs = 10000, region = 'unknown' } = opts
  const checkedAt = Date.now()
  if (!secret) {
    return { configured: false, status: 'unconfigured', source: 'none', sourceLabel: 'Kimi 官方接口', windows: [], balance: '', exhausted: false, error: '未检测到本机 Kimi 凭据，请登录 Kimi CLI 或点击编辑填入 Key', checkedAt }
  }
  const url = kimiQuotaUrl(endpoint, region)
  if (!url) {
    // A found credential is not a balance: stay 'ready' (credential only), report no numbers, request nothing.
    return {
      configured: true, status: 'ready', source, sourceLabel, windows: [], balance: '', exhausted: false, error: '',
      note: '无法确定该 Kimi 凭据对应的地区或额度接口，未发起查询；可在编辑中填写额度接口', checkedAt,
    }
  }
  try {
    const res = await fetchJsonWithTimeout(url, {
      headers: {
        Authorization: `Bearer ${secret}`,
        Accept: 'application/json',
        'User-Agent': 'kimi-cli/1.0',
      },
    }, timeoutMs, fetchImpl)
    if (!res.ok) {
      const msg = res.data?.error?.message || res.data?.message || `HTTP ${res.status}`
      return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `认证失败：${msg}`, checkedAt }
    }
    if (url.includes('/balance')) {
      const avail = res.data?.data?.available_balance ?? res.data?.available_balance
      if (avail !== undefined && avail !== null) {
        const numVal = Number(avail)
        // The international platform (api.moonshot.ai) bills in USD, the China platform in CNY.
        const currency = new URL(url).hostname.toLowerCase() === 'api.moonshot.ai' ? '$' : '¥'
        const out = {
          configured: true,
          status: 'ok',
          source,
          sourceLabel: 'Moonshot 官方直连',
          plan: 'Open Platform',
          balance: `${currency}${numVal.toFixed(2)}`,
          numericBalance: numVal,
          windows: [],
          error: '',
          checkedAt,
        }
        out.exhausted = computeProbeExhausted(out)
        return out
      }
    }
    const parsed = parseKimiUsagePayload(res.data)
    if (parsed.empty) {
      return { configured: true, status: 'empty', source, sourceLabel, plan: parsed.plan, windows: [], balance: '', exhausted: false, error: '认证成功，未读到额度周期', checkedAt }
    }
    const wMain = parsed.windows.find(w => w.windowMinutes === 10080) || parsed.windows[0]
    const paceSummary = wMain ? formatCyclePaceSummary(wMain.usedPct, wMain.resetsAt, wMain.windowMinutes) : ''
    const out = {
      configured: true,
      status: 'ok',
      source,
      sourceLabel,
      plan: parsed.plan || 'Kimi Code',
      windows: parsed.windows,
      paceSummary,
      balance: '',
      error: '',
      checkedAt,
    }
    out.exhausted = computeProbeExhausted(out)
    return out
  } catch (err) {
    return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `请求失败：${err?.message || err}`, checkedAt }
  }
}

async function probeAntigravityDirect(secret, endpoint, opts) {
  const { source = 'direct', sourceLabel = 'Antigravity 官方直连', fetchImpl = fetch, timeoutMs = 10000 } = opts
  const checkedAt = Date.now()
  if (!secret) {
    return { configured: false, status: 'unconfigured', source: 'none', sourceLabel: 'Antigravity 检测', windows: [], balance: '', exhausted: false, error: '未检测到有效的 Google OAuth 登录态，请重新登录 Gemini CLI 或点击编辑填入 OAuth Token', checkedAt }
  }
  const url = endpoint || 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels'
  try {
    const res = await fetchJsonWithTimeout(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'User-Agent': 'antigravity',
      },
      body: '{}',
    }, timeoutMs, fetchImpl)
    if (!res.ok) {
      return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `HTTP ${res.status}: Token 无效或已过期`, checkedAt }
    }
    const models = res.data?.models && typeof res.data.models === 'object' ? Object.values(res.data.models) : []
    const windows = []
    for (const m of models) {
      const qi = m?.quotaInfo
      if (!qi || qi.remainingFraction === undefined) continue
      const remPct = clampPct(Number(qi.remainingFraction) * 100)
      windows.push(makeWindow({
        id: m.model || m.displayName || `ag-${windows.length}`,
        name: String(m.displayName || m.model || '模型配额'),
        usedPct: clampPct(100 - remPct),
        remainingPct: remPct,
        resetsAt: qi.resetTime || '',
        display: `${remPct}% 剩余`,
      }))
    }
    if (windows.length === 0) {
      return { configured: true, status: 'empty', source, sourceLabel, windows: [], balance: '', exhausted: false, error: '连接成功，未读到模型额度', checkedAt }
    }
    const out = {
      configured: true,
      status: 'ok',
      source,
      sourceLabel,
      plan: 'Cloud Code',
      windows: windows.slice(0, 6),
      balance: '',
      error: '',
      checkedAt,
    }
    out.exhausted = computeProbeExhausted(out)
    return out
  } catch (err) {
    return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `请求失败：${err?.message || err}`, checkedAt }
  }
}

async function probeGrokWithToken(secret, endpoint, opts) {
  const { emailHint = '', source = 'direct', sourceLabel = 'Grok 官方直连', fetchImpl = fetch, timeoutMs = 8000 } = opts
  const checkedAt = Date.now()
  if (!secret) {
    return { configured: false, status: 'unconfigured', source: 'none', sourceLabel: 'Grok 检测', windows: [], balance: '', exhausted: false, error: '未检测到本机 Grok CLI 或 Hermes xAI 登录态，请先登录或填入 Token', checkedAt }
  }
  const isCookie = secret.includes('=') && !secret.startsWith('eyJ')
  if (!isCookie && (!endpoint || endpoint.includes('cli-chat-proxy.grok.com') || endpoint.includes('grok.com/rest/rate-limits'))) {
    const base = 'https://cli-chat-proxy.grok.com'
    const headers = {
      Authorization: `Bearer ${secret}`,
      Accept: 'application/json',
      'User-Agent': 'grok-cli/1.0',
    }
    try {
      const [creditsRes, legacyRes, userRes] = await Promise.all([
        fetchJsonWithTimeout(`${base}/v1/billing?format=credits`, { headers }, timeoutMs, fetchImpl),
        fetchJsonWithTimeout(`${base}/v1/billing`, { headers }, timeoutMs, fetchImpl).catch(() => ({ ok: false, data: null })),
        fetchJsonWithTimeout(`${base}/v1/user`, { headers }, timeoutMs, fetchImpl).catch(() => ({ ok: false, data: null })),
      ])
      if (!creditsRes.ok && !legacyRes.ok) {
        return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `HTTP ${creditsRes.status}: 凭据无效或已过期`, checkedAt }
      }
      const parsed = parseGrokBillingPayload(
        creditsRes.ok ? creditsRes.data : null,
        legacyRes.ok ? legacyRes.data : null,
        userRes.ok ? userRes.data : (emailHint ? { email: emailHint } : null),
      )
      if (parsed.empty) {
        return { configured: true, status: 'empty', source, sourceLabel, windows: [], balance: '', exhausted: false, error: '认证成功，未读到额度信息', checkedAt }
      }
      const wMain = parsed.windows[0]
      const out = {
        configured: true,
        status: 'ok',
        source,
        sourceLabel,
        plan: parsed.plan || 'Grok 订阅',
        accountHint: parsed.accountHint || maskAccountHint(emailHint),
        windows: parsed.windows,
        paceSummary: wMain && wMain.usageReported !== false ? formatCyclePaceSummary(wMain.usedPct, wMain.resetsAt, wMain.windowMinutes) : '',
        balance: parsed.balance,
        ...(parsed.note ? { note: parsed.note } : {}),
        error: '',
        checkedAt,
      }
      out.exhausted = computeProbeExhausted(out)
      return out
    } catch (err) {
      return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `请求失败：${err?.message || err}`, checkedAt }
    }
  }

  const url = endpoint || 'https://grok.com/rest/rate-limits'
  try {
    const res = await fetchJsonWithTimeout(url, {
      headers: {
        ...(isCookie ? { Cookie: secret } : { Authorization: `Bearer ${secret}` }),
        Accept: 'application/json',
        'User-Agent': 'grok-cli/1.0',
      },
    }, timeoutMs, fetchImpl)
    if (!res.ok) {
      return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `HTTP ${res.status}: 凭据无效或已过期`, checkedAt }
    }
    const rem = Number(res.data?.remainingQueries ?? res.data?.remaining)
    const tot = Number(res.data?.totalQueries ?? res.data?.total ?? res.data?.limit)
    if (Number.isFinite(rem) && Number.isFinite(tot) && tot > 0) {
      const remPct = clampPct((rem / tot) * 100)
      const out = {
        configured: true,
        status: 'ok',
        source,
        sourceLabel,
        plan: String(res.data?.billingTier || 'SuperGrok'),
        windows: [makeWindow({ id: 'grok-rate', name: '配额窗口', usedPct: clampPct(100 - remPct), remainingPct: remPct, resetsAt: res.data?.windowResetAt || '', display: `${rem} / ${tot}` })],
        balance: '',
        error: '',
        checkedAt,
      }
      out.exhausted = computeProbeExhausted(out)
      return out
    }
    return { configured: true, status: 'empty', source, sourceLabel, windows: [], balance: '', exhausted: false, error: '认证成功，未读到额度信息', checkedAt }
  } catch (err) {
    return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `请求失败：${err?.message || err}`, checkedAt }
  }
}

async function probeCodexDirect(token, accountId, endpoint, opts) {
  const { source = 'direct', sourceLabel = 'Codex 官方直连', fetchImpl = fetch, timeoutMs = 10000 } = opts
  const checkedAt = Date.now()
  if (!token) {
    return { configured: false, status: 'unconfigured', source: 'none', sourceLabel: 'Codex 检测', windows: [], balance: '', exhausted: false, error: '请运行 codex login 登录，或手动填入 OAuth Token', checkedAt }
  }
  const url = endpoint || 'https://chatgpt.com/backend-api/wham/usage'
  try {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'User-Agent': 'codex-cli/1.0',
    }
    if (accountId) headers['ChatGPT-Account-Id'] = accountId
    const res = await fetchJsonWithTimeout(url, { headers }, timeoutMs, fetchImpl)
    if (!res.ok) {
      return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `HTTP ${res.status}: Codex 登录态已过期，请重新执行 codex login`, checkedAt }
    }
    const parsed = parseCodexUsagePayload(res.data)
    if (parsed.empty) {
      return { configured: true, status: 'empty', source, sourceLabel, windows: [], balance: '', exhausted: false, error: '连接成功，未读到配额周期', checkedAt }
    }
    const wMain = parsed.windows.find(w => w.windowMinutes === 10080) || parsed.windows[0]
    const out = {
      configured: true,
      status: 'ok',
      source,
      sourceLabel,
      plan: parsed.plan || 'Codex',
      windows: parsed.windows,
      paceSummary: wMain ? formatCyclePaceSummary(wMain.usedPct, wMain.resetsAt, wMain.windowMinutes) : '',
      balance: parsed.balance,
      error: '',
      checkedAt,
    }
    out.exhausted = computeProbeExhausted(out)
    return out
  } catch (err) {
    return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `请求失败：${err?.message || err}`, checkedAt }
  }
}

async function probeClaudeDirect(token, endpoint, opts) {
  const { plan = '', source = 'direct', sourceLabel = 'Claude 官方直连', fetchImpl = fetch, timeoutMs = 10000 } = opts
  const checkedAt = Date.now()
  if (!token) {
    return { configured: false, status: 'unconfigured', source: 'none', sourceLabel: 'Claude 检测', windows: [], balance: '', exhausted: false, error: '未检测到本机 Claude OAuth 登录态，请先执行 claude login 或填入 OAuth Token', checkedAt }
  }
  const url = endpoint || 'https://api.anthropic.com/api/oauth/usage'
  try {
    const res = await fetchJsonWithTimeout(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'anthropic-beta': 'oauth-2025-04-20',
      },
    }, timeoutMs, fetchImpl)
    if (!res.ok) {
      return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `HTTP ${res.status}: 凭据无效或已过期`, checkedAt }
    }
    const parsed = parseClaudeUsagePayload(res.data)
    if (parsed.empty) {
      return { configured: true, status: 'empty', source, sourceLabel, windows: [], balance: '', exhausted: false, error: '连接成功，未读到额度周期', checkedAt }
    }
    const wMain = parsed.windows.find(w => w.windowMinutes === 10080) || parsed.windows[0]
    const out = {
      configured: true,
      status: 'ok',
      source,
      sourceLabel,
      plan: plan || 'Claude',
      windows: parsed.windows,
      paceSummary: wMain ? formatCyclePaceSummary(wMain.usedPct, wMain.resetsAt, wMain.windowMinutes) : '',
      balance: '',
      error: '',
      checkedAt,
    }
    out.exhausted = computeProbeExhausted(out)
    return out
  } catch (err) {
    return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `请求失败：${err?.message || err}`, checkedAt }
  }
}

async function probeOpenRouterDirect(secret, endpoint, opts) {
  const { source = 'direct', sourceLabel = 'OpenRouter 官方直连', fetchImpl = fetch, timeoutMs = 10000 } = opts
  const checkedAt = Date.now()
  if (!secret) {
    return { configured: false, status: 'unconfigured', source: 'none', sourceLabel: 'OpenRouter 官方接口', windows: [], balance: '', exhausted: false, error: '请填入 OpenRouter API Key 或配置 OPENROUTER_API_KEY', checkedAt }
  }
  const url = endpoint || 'https://openrouter.ai/api/v1/credits'
  try {
    const res = await fetchJsonWithTimeout(url, {
      headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json' },
    }, timeoutMs, fetchImpl)
    if (!res.ok) {
      return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `HTTP ${res.status}: ${res.data?.error?.message || '认证失败'}`, checkedAt }
    }
    const parsed = parseOpenRouterCreditsPayload(res.data)
    const out = {
      configured: true,
      status: parsed.empty ? 'empty' : 'ok',
      source,
      sourceLabel,
      plan: parsed.plan || 'Credits',
      balance: parsed.balance,
      balanceDetail: parsed.balanceDetail,
      numericBalance: parsed.numericBalance,
      windows: parsed.windows,
      error: parsed.empty ? '连接成功，未读到额度信息' : '',
      checkedAt,
    }
    out.exhausted = computeProbeExhausted(out)
    return out
  } catch (err) {
    return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `请求失败：${err?.message || err}`, checkedAt }
  }
}

async function probeCustomBalanceEndpoint(endpoint, secret, opts) {
  const { source = 'direct', sourceLabel = '自定义接口', fetchImpl = fetch, timeoutMs = 10000 } = opts
  const checkedAt = Date.now()
  const url = String(endpoint || '').trim()
  if (!url) {
    return { configured: false, status: 'unconfigured', source: 'none', sourceLabel, windows: [], balance: '', exhausted: false, error: '请填写接口 Base URL', checkedAt }
  }
  try {
    const headers = { Accept: 'application/json' }
    if (secret) headers.Authorization = `Bearer ${secret}`
    const res = await fetchJsonWithTimeout(url, { headers }, timeoutMs, fetchImpl)
    if (!res.ok) {
      return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `HTTP ${res.status}`, checkedAt }
    }
    const d = res.data || {}
    const bal = d.balance ?? d.total_balance ?? d.hard_limit_usd ?? d.data?.quota ?? d.data?.balance ?? d.remaining
    const numVal = bal !== undefined && bal !== null && Number.isFinite(Number(bal)) ? Number(bal) : null
    const out = {
      configured: true,
      status: bal !== undefined ? 'ok' : 'empty',
      source,
      sourceLabel,
      plan: String(d.plan || d.name || 'Custom API'),
      balance: bal !== undefined ? String(bal) : '',
      ...(numVal !== null ? { numericBalance: numVal } : {}),
      windows: [],
      error: bal !== undefined ? '' : '连接成功，未读到余额或额度信息',
      checkedAt,
    }
    out.exhausted = computeProbeExhausted(out)
    return out
  } catch (err) {
    return { configured: true, status: 'error', source, sourceLabel, windows: [], balance: '', exhausted: false, error: `连接失败：${err?.message || err}`, checkedAt }
  }
}

function finalizeProbeEnvelope(providerConfig, raw, extra = {}) {
  const provider = String(providerConfig.provider || providerConfig.providerType || '').toLowerCase()
  return {
    id: providerConfig.id || `qp-${provider || 'custom'}`,
    provider,
    label: providerConfig.label || providerConfig.name || provider || 'Provider',
    configured: Boolean(raw.configured),
    status: raw.status || (raw.configured ? 'ready' : 'unconfigured'),
    source: raw.source || 'none',
    sourceLabel: raw.sourceLabel || '',
    credentialFile: raw.credentialFile || extra.credentialFile || '',
    envVar: raw.envVar || extra.envVar || '',
    accountHint: raw.accountHint || extra.accountHint || '',
    plan: raw.plan || extra.plan || '',
    balance: raw.balance || '',
    balanceDetail: raw.balanceDetail || '',
    windows: Array.isArray(raw.windows) ? raw.windows : [],
    paceSummary: raw.paceSummary || '',
    note: raw.note || '',
    exhausted: Boolean(raw.exhausted),
    error: raw.error || '',
    checkedAt: Number(raw.checkedAt || Date.now()),
    // #133 Where the credential came from ('' when none was used): configured | credential-path | env:<VAR> |
    // native:<client> | hermes:<profile>[:<variable or provider id>]. For Kimi, also the region it is served from.
    sourceRef: raw.sourceRef || extra.sourceRef || '',
    ...(extra.kimiRegion ? { kimiRegion: extra.kimiRegion } : {}),
  }
}

/**
 * Probe a single quota provider using real vendor balance/usage APIs with 3-tier credential discovery:
 *   1. Explicitly configured apiKey / credentialPath on the provider row
 *   2. Local CLI credentials / macOS Keychain / Antigravity loopback RPC / environment variables
 *   3. The selected Hermes profile's auth.json / .env credentials
 *
 * #133 `hermesProfile` is the { home, name } the caller's model discovery selected (null = unknown, so no Hermes
 * source is read); when omitted the shared resolver selects it from env/home plus `hermesArgs` and `cwd`.
 * Every result carries `sourceRef` naming where its credential came from (never a secret, path or fingerprint).
 *
 * When `home` is overridden to a synthetic test directory (home !== homedir()), host-global discovery
 * (macOS Keychain & ps/lsof Antigravity process scan) is disabled unless `allowHostDiscovery: true`.
 */
export async function probeSingleQuotaProvider(
  providerConfig = {},
  { env = process.env, home = homedir(), platform = process.platform, fetchImpl = fetch, timeoutMs = 10000, hermesProfile, hermesArgs, cwd, allowHostDiscovery } = {},
) {
  const provider = String(providerConfig.provider || providerConfig.providerType || '').toLowerCase()
  const isRealHost = home === homedir()
  const hostDiscovery = allowHostDiscovery !== undefined ? Boolean(allowHostDiscovery) : isRealHost
  const over = { env, home, platform, hermesProfile, hermesArgs, cwd }
  const kimiRow = kimiRowProvider(provider)
  const { apiKey: configuredKey, headers } = quotaCredentials(providerConfig.apiKey || providerConfig.secretValue)
  const endpoint = String(providerConfig.baseUrl || providerConfig.endpoint || '').trim()
  const credPath = expandHomePath(providerConfig.credentialPath, home, platform)
  const netOpts = { fetchImpl, timeoutMs }
  if (headers && endpoint) {
    // Custom headers are scoped to the configured endpoint, including on redirects.
    netOpts.fetchImpl = (url, options) => {
      if (new URL(url).origin !== new URL(endpoint).origin) return fetchImpl(url, options)
      const merged = new Headers(options.headers)
      for (const [name, value] of Object.entries(headers)) merged.set(name, value)
      return fetchImpl(url, { ...options, headers: merged, redirect: 'error' })
    }
  }

  // Optional explicit credentialPath file takes priority right after explicit apiKey
  const fromCredPath = credPath ? extractSecretFromFile(credPath, provider) : null
  const explicitSecret = configuredKey || fromCredPath?.secret || ''
  const explicitSource = configuredKey ? 'configured_key' : (fromCredPath?.secret ? 'credential_file' : '')

  const explicitRef = configuredKey ? 'configured' : (fromCredPath?.secret ? 'credential-path' : '')
  const wrap = (res, extra = {}) => finalizeProbeEnvelope(providerConfig, res, {
    credentialFile: fromCredPath?.file || extra.credentialFile || '',
    accountHint: extra.accountHint || (configuredKey && !res.accountHint ? maskSecret(configuredKey) : ''),
    sourceRef: explicitSecret ? explicitRef : '',
    ...extra,
  })

  // A custom endpoint can have the same provider ID as a native client. Selecting
  // the URL alone must never forward credentials found automatically on this host.
  if (isManualMonitor(providerConfig) && endpoint && (!explicitSecret || provider === 'gemini')) {
    return wrap(await probeCustomBalanceEndpoint(endpoint, explicitSecret, { ...netOpts, source: explicitSource || 'direct' }))
  }

  switch (kimiRow !== undefined ? 'kimi' : provider) {
    case 'deepseek': {
      if (explicitSecret) {
        const res = await probeDeepSeekDirect(explicitSecret, endpoint, { ...netOpts, source: explicitSource, sourceLabel: configuredKey ? '配置密钥直连' : '凭据文件直连' })
        return wrap(res)
      }
      const found = discoverDeepSeekLocalSecret(over)
      if (!found) return wrap(await probeDeepSeekDirect('', endpoint, netOpts))
      const res = await probeDeepSeekDirect(found.secret, endpoint, { ...netOpts, source: found.source, sourceLabel: found.sourceLabel })
      return wrap(res, { envVar: found.envVar || '', sourceRef: found.ref })
    }

    case 'kimi': {
      if (explicitSecret) {
        // A row naming a Hermes Kimi provider fixes the default region; the generic row only knows sk-kimi- keys
        // (Kimi Code) or a credentials/kimi-code.json login.
        const rowRegion = kimiRow === 'kimi-coding-cn' ? 'cn' : (kimiRow === 'kimi-coding' ? 'global' : 'unknown')
        const region = !configuredKey && basename(credPath) === 'kimi-code.json' ? 'code' : kimiKeyRegion(explicitSecret, rowRegion)
        const res = await probeKimiDirect(explicitSecret, endpoint, { ...netOpts, region, source: explicitSource, sourceLabel: configuredKey ? '配置密钥直连' : '凭据文件直连' })
        return wrap(res, { kimiRegion: region })
      }
      const found = discoverKimiLocalSecret(over, kimiRow)
      if (!found) return wrap(await probeKimiDirect('', endpoint, netOpts))
      const res = await probeKimiDirect(found.secret, endpoint, { ...netOpts, region: found.region, source: found.source, sourceLabel: found.sourceLabel })
      return wrap(res, { credentialFile: found.file || '', envVar: found.envVar || '', sourceRef: found.ref, kimiRegion: found.region })
    }

    case 'openrouter': {
      if (explicitSecret) {
        const res = await probeOpenRouterDirect(explicitSecret, endpoint, { ...netOpts, source: explicitSource, sourceLabel: configuredKey ? '配置密钥直连' : '凭据文件直连' })
        return wrap(res)
      }
      const found = discoverOpenRouterLocalSecret(over)
      if (!found) return wrap(await probeOpenRouterDirect('', endpoint, netOpts))
      const res = await probeOpenRouterDirect(found.secret, endpoint, { ...netOpts, source: found.source, sourceLabel: found.sourceLabel })
      return wrap(res, { envVar: found.envVar || '', sourceRef: found.ref })
    }

    case 'grok': {
      if (explicitSecret) {
        const res = await probeGrokWithToken(explicitSecret, endpoint, {
          ...netOpts,
          emailHint: fromCredPath?.email || '',
          source: explicitSource,
          sourceLabel: configuredKey ? '配置密钥直连' : '凭据文件直连',
        })
        return wrap(res)
      }
      const auth = discoverGrokLocalAuth(over)
      if (!auth) return wrap(await probeGrokWithToken('', endpoint, netOpts))
      if (auth.expired) {
        return wrap({
          configured: true,
          status: 'error',
          source: auth.source,
          sourceLabel: '本机 Grok 登录态',
          accountHint: maskAccountHint(auth.email),
          error: '本机 Grok 登录态已过期，请重新运行 grok 登录',
          checkedAt: Date.now(),
        }, { credentialFile: auth.file || '', sourceRef: auth.ref })
      }
      const res = await probeGrokWithToken(auth.secret, endpoint, {
        ...netOpts,
        emailHint: auth.email,
        source: auth.source,
        sourceLabel: auth.sourceLabel,
      })
      return wrap(res, { credentialFile: auth.file || '', envVar: auth.envVar || '', sourceRef: auth.ref })
    }

    case 'antigravity': {
      if (explicitSecret) {
        const res = await probeAntigravityDirect(explicitSecret, endpoint, { ...netOpts, source: explicitSource, sourceLabel: configuredKey ? '配置 Token 直连' : '凭据文件直连' })
        return wrap(res)
      }
      const gem = discoverGeminiLocalOAuth(over)
      if (gem?.token) {
        const res = await probeAntigravityDirect(gem.token, endpoint, { ...netOpts, source: gem.source, sourceLabel: gem.sourceLabel })
        return wrap(res, { credentialFile: gem.file || '', sourceRef: gem.ref })
      }
      if (gem?.expired) {
        return wrap({
          configured: true,
          status: 'error',
          source: gem.source || 'credential_file',
          sourceLabel: '本机 Google OAuth 凭据',
          error: '本机 Google OAuth 凭据已过期，请重新登录 Gemini CLI 或点击编辑填入有效 Token',
          checkedAt: Date.now(),
        }, { credentialFile: gem.file || '', sourceRef: gem.ref })
      }
      return wrap(await probeAntigravityDirect('', endpoint, netOpts))
    }

    case 'codex': {
      if (explicitSecret) {
        const res = await probeCodexDirect(explicitSecret, fromCredPath?.accountId || '', endpoint, { ...netOpts, source: explicitSource, sourceLabel: configuredKey ? '配置 Token 直连' : '凭据文件直连' })
        return wrap(res, { accountHint: maskAccountHint(fromCredPath?.email || ''), plan: fromCredPath?.plan || '' })
      }
      const auth = discoverCodexLocalAuth(over)
      if (!auth) return wrap(await probeCodexDirect('', '', endpoint, netOpts))
      if (auth.metadataOnly) {
        return wrap({
          configured: true,
          status: 'ready',
          source: 'credential_file',
          sourceLabel: '本机 Codex 凭据文件',
          accountHint: maskAccountHint(auth.email),
          plan: auth.plan,
          checkedAt: Date.now(),
        }, { credentialFile: auth.file || '', sourceRef: auth.ref })
      }
      if (auth.apiKeyOnly) {
        return wrap({
          configured: true,
          status: 'ready',
          source: 'credential_file',
          sourceLabel: '本机 Codex API Key',
          accountHint: maskAccountHint(auth.email),
          plan: auth.plan,
          note: '本机仅配置了 Codex API Key。要查看订阅额度，请运行 codex login。',
          checkedAt: Date.now(),
        }, { credentialFile: auth.file || '', sourceRef: auth.ref })
      }
      const res = await probeCodexDirect(auth.accessToken, auth.accountId, endpoint, { ...netOpts, source: auth.source, sourceLabel: auth.sourceLabel })
      return wrap(res, { credentialFile: auth.file || '', accountHint: maskAccountHint(auth.email), sourceRef: auth.ref })
    }

    case 'claude': {
      if (explicitSecret) {
        if (!explicitSecret.startsWith('sk-ant-oat')) {
          return wrap({
            configured: true,
            status: 'ready',
            source: explicitSource,
            sourceLabel: 'Claude 凭据已配置',
            note: '查看 Claude 订阅额度需要 OAuth Token。普通 API Key 只能用于检查凭据。',
            checkedAt: Date.now(),
          })
        }
        const res = await probeClaudeDirect(explicitSecret, endpoint, { ...netOpts, plan: fromCredPath?.plan || '', source: explicitSource, sourceLabel: configuredKey ? '配置 Token 直连' : '凭据文件直连' })
        return wrap(res, { accountHint: maskAccountHint(fromCredPath?.email || '') })
      }
      const auth = await discoverClaudeLocalAuth(over, hostDiscovery)
      if (!auth) return wrap(await probeClaudeDirect('', endpoint, netOpts))
      if (auth.metadataOnly || !auth.token) {
        return wrap({
          configured: true,
          status: 'ready',
          source: auth.source || 'credential_file',
          sourceLabel: auth.sourceLabel || '本机 Claude 凭据',
          accountHint: auth.accountHint || '',
          plan: auth.plan || '',
          note: '已找到 Claude 凭据。要查看订阅额度，请在本机运行 claude login。',
          checkedAt: Date.now(),
        }, { credentialFile: auth.file || '', envVar: auth.envVar || '', sourceRef: auth.ref })
      }
      const res = await probeClaudeDirect(auth.token, endpoint, { ...netOpts, plan: auth.plan, source: auth.source, sourceLabel: auth.sourceLabel })
      return wrap(res, { credentialFile: auth.file || '', envVar: auth.envVar || '', accountHint: maskAccountHint(auth.email || ''), sourceRef: auth.ref })
    }

    case 'gemini': {
      const gem = discoverGeminiLocalOAuth(over)
      if (gem?.token) {
        const res = await probeAntigravityDirect(gem.token, endpoint, { ...netOpts, source: gem.source, sourceLabel: gem.sourceLabel })
        if (res.status === 'ok') return wrap(res, { credentialFile: gem.file || '', sourceRef: gem.ref })
      }
      // Fallback to safe credential check for Gemini CLI
      break
    }

    default: {
      if (endpoint) {
        const res = await probeCustomBalanceEndpoint(endpoint, explicitSecret, { ...netOpts, source: explicitSource || 'direct' })
        return wrap(res)
      }
      break
    }
  }

  // Fallback credential-file / env check (e.g. hermes, gemini without Cloud Code quota, or custom without baseUrl)
  const checkedAt = Date.now()
  const candidates = []
  if (credPath) candidates.push(credPath)
  candidates.push(...credentialCandidates(provider, over))

  let detectedFile = ''
  let metadata = null
  for (const filePath of candidates) {
    if (filePath && existsSync(filePath)) {
      const meta = readSafeAccountMetadata(filePath)
      if (meta.exists) {
        detectedFile = filePath
        metadata = meta
        break
      }
    }
  }

  let envMatch = ''
  for (const key of providerEnvVarNames(provider)) {
    if (env?.[key] && String(env[key]).trim()) {
      envMatch = key
      break
    }
  }

  const configured = Boolean(detectedFile || envMatch || configuredKey)
  const source = detectedFile ? 'credential_file' : (configuredKey ? 'configured_key' : (envMatch ? 'env_var' : 'none'))
  // #133 Hermes files come only from the selected profile. 'ready' here means configuration clues were found:
  // it carries no balance and says nothing about the route Hermes actually uses or whether it can serve.
  const selected = provider === 'hermes' ? selectedHermesProfile(over) : undefined
  const fileRef = detectedFile === credPath ? 'credential-path' : (selected ? `hermes:${selected.name}` : `native:${provider}`)
  let note = ''
  if (provider === 'hermes' && !selected) note = '指定的 Hermes 环境无效或不存在，未读取凭据。'
  else if (detectedFile && fileRef.startsWith('hermes:')) note = '已找到 Hermes 环境配置。未查询余额，实际使用的线路和可用性尚未确认。'
  return finalizeProbeEnvelope(providerConfig, {
    configured,
    status: configured ? 'ready' : 'unconfigured',
    source,
    sourceLabel: detectedFile ? '本机凭据文件' : (configuredKey ? '已配置密钥' : (envMatch ? '本机环境变量' : '')),
    credentialFile: detectedFile,
    envVar: envMatch,
    accountHint: metadata?.accountHint || (configuredKey ? maskSecret(configuredKey) : ''),
    plan: metadata?.plan || '',
    note,
    exhausted: false,
    checkedAt,
    sourceRef: detectedFile ? fileRef : (configuredKey ? 'configured' : (envMatch ? `env:${envMatch}` : '')),
  })
}

export async function probeAllQuotaProviders(providers = DEFAULT_QUOTA_PROVIDERS, opts = {}) {
  const list = Array.isArray(providers) && providers.length ? providers : DEFAULT_QUOTA_PROVIDERS
  // Also called by scheduled recovery and wrapped-failure diagnosis. New monitors
  // require a user action, even after the first successful check.
  const automatic = list.filter(p => !isManualMonitor(p))
  // defaultQuotaProbe would treat an empty array as "all healthy" and lift a pause.
  if (!automatic.length) throw new Error('仅有手动探测源，无法自动确认额度恢复')
  return Promise.all(automatic.map(p => probeSingleQuotaProvider(p, opts)))
}

export async function refreshQuotaMonitors(core) {
  const rows = core.db.listQuotaProviders()
  // Only an individual check can initiate the first probe of a new monitor.
  const eligible = (rows.length ? rows : DEFAULT_QUOTA_PROVIDERS).filter(row => !isManualMonitor(row) || row.lastCheckedAt)
  const results = await Promise.allSettled(eligible.map(async ({ id }) => core.dispatchRpc('refresh-quota-provider', { id })))
  // A faster monitor may have been refreshed again or removed while another was pending.
  const { providers } = await core.dispatchRpc('list-quota-providers')
  const current = new Map(providers.map(p => [p.id, p.status]))
  const probes = []
  const errors = []
  results.forEach((result, index) => {
    const { id } = eligible[index]
    if (result.status === 'rejected') errors.push({ id })
    else if (result.value.probe && current.get(id)?.checkedAt) probes.push(current.get(id))
  })
  return { providers, probes, errors }
}

/* ---------- Local Token Usage Aggregator (Preserved & Tested) ---------- */

const DAY_MS = 86_400_000
const MAX_SHIFTED_DATE_MS = 8.64e15 - DAY_MS
const MAX_DENSE_WEEK_BUCKETS = 156
const WEEKDAYS_ZH = ['日', '一', '二', '三', '四', '五', '六']

function pad2(n) {
  return String(n).padStart(2, '0')
}

function safeNonNeg(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function isValidShiftedDateMs(ts, offsetMs) {
  return Number.isFinite(ts) && Math.abs(ts + offsetMs) <= MAX_SHIFTED_DATE_MS
}

function isValidTimestamp(ts, offsetMs) {
  return isValidShiftedDateMs(ts, offsetMs) && ts > 0
}

function addMapTotal(obj, key, delta) {
  const prev = Object.hasOwn(obj, key) ? obj[key] : 0
  Object.defineProperty(obj, key, {
    value: prev + delta,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function addBreakdownRow(obj, key, inp, out, cr, cw, tot) {
  const prev = Object.hasOwn(obj, key) ? obj[key] : null
  const next = prev
    ? {
        totalTokens: prev.totalTokens + tot,
        inputTokens: prev.inputTokens + inp,
        outputTokens: prev.outputTokens + out,
        cacheReadTokens: prev.cacheReadTokens + cr,
        cacheWriteTokens: prev.cacheWriteTokens + cw,
        count: prev.count + 1,
      }
    : {
        totalTokens: tot,
        inputTokens: inp,
        outputTokens: out,
        cacheReadTokens: cr,
        cacheWriteTokens: cw,
        count: 1,
      }
  Object.defineProperty(obj, key, {
    value: next,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function shiftedParts(ms, offsetMs) {
  const d = new Date(ms + offsetMs)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    weekday: d.getUTCDay(),
    dayStartMs: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - offsetMs,
  }
}

function dayKeyOf(p) {
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`
}

function dayLabelOf(p) {
  return `${pad2(p.month)}-${pad2(p.day)}`
}

function weekStartMsOf(parts) {
  const delta = (parts.weekday + 6) % 7 // Monday-anchored week
  return parts.dayStartMs - delta * DAY_MS
}

function emptyBucket(key, label) {
  return { key, label, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, count: 0 }
}

function addToBucket(bucket, inp, out, cr, cw, tot) {
  bucket.inputTokens += inp
  bucket.outputTokens += out
  bucket.cacheReadTokens += cr
  bucket.cacheWriteTokens += cw
  bucket.totalTokens += tot
  bucket.count += 1
}

export function summarizeLocalTokenUsage(records = [], { windowMs = 0, range = '', nowMs = Date.now(), tzOffsetMinutes = 480 } = {}) {
  const all = Array.isArray(records) ? records : []
  const offsetMs = Number.isFinite(Number(tzOffsetMinutes)) ? Number(tzOffsetMinutes) * 60_000 : 480 * 60_000
  const safeNow = isValidTimestamp(Number(nowMs), offsetMs) ? Number(nowMs) : Date.now()
  const normRange = ['today', '7d', '30d', 'all'].includes(String(range || '')) ? String(range) : ''
  const nowParts = shiftedParts(safeNow, offsetMs)
  const tomorrowStart = nowParts.dayStartMs + DAY_MS

  let cutoff = windowMs > 0 ? safeNow - windowMs : 0
  let upperCutoff = 0
  if (normRange === 'today') {
    cutoff = nowParts.dayStartMs
    upperCutoff = tomorrowStart
  } else if (normRange === '7d') {
    cutoff = nowParts.dayStartMs - 6 * DAY_MS
    upperCutoff = tomorrowStart
  } else if (normRange === '30d') {
    cutoff = nowParts.dayStartMs - 29 * DAY_MS
    upperCutoff = tomorrowStart
  } else if (normRange === 'all') {
    cutoff = 0
  }

  let allTimeCount = 0
  let allTimeTotalTokens = 0
  let allTimeLatestRecordedAt = 0
  let allTimeUnreportedCount = 0
  let unreportedCount = 0
  const filtered = []
  for (const r of all) {
    const inp = safeNonNeg(r?.inputTokens)
    const out = safeNonNeg(r?.outputTokens)
    const cr = safeNonNeg(r?.cacheReadTokens)
    const cw = safeNonNeg(r?.cacheWriteTokens)
    const tot = safeNonNeg(r?.totalTokens) || (inp + out + cr + cw)
    const ts = Number(r?.recordedAt || 0)
    const inRange = (!cutoff || (Number.isFinite(ts) && ts >= cutoff))
      && (!upperCutoff || (Number.isFinite(ts) && ts < upperCutoff))
    // Align with #134 extractBillableUsage: all-zero rows (e.g. legacy pre-#134 rows where an engine
    // reported no token counts) are non-billable and excluded from counts, averages, sessions, and series.
    if (inp <= 0 && out <= 0 && cr <= 0 && cw <= 0 && tot <= 0) {
      allTimeUnreportedCount += 1
      if (inRange) unreportedCount += 1
      continue
    }
    allTimeCount += 1
    allTimeTotalTokens += tot
    if (isValidTimestamp(ts, offsetMs) && ts > allTimeLatestRecordedAt) allTimeLatestRecordedAt = ts
    if (!inRange) continue
    filtered.push(r)
  }

  // Note: cacheHitRate is intentionally omitted. Across heterogeneous harnesses, SQLite usage_records stores 0
  // for both unreported and zero cache fields, Hermes ACP omits cache_write_tokens, and some harnesses include
  // cached reads inside inputTokens — making any cross-record cache hit ratio mathematically invalid.
  const totals = {
    range: normRange || (windowMs > 0 ? 'window' : 'all'),
    allTimeCount,
    allTimeTotalTokens,
    allTimeLatestRecordedAt,
    allTimeUnreportedCount,
    unreportedCount,
    count: filtered.length,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    avgPerRun: 0,
    latestRecordedAt: 0,
    sessionCount: 0,
    activeDays: 0,
    activeHours: 0,
    topicCalls: 0,
    todoCalls: 0,
    cacheReportedCount: 0,
    estimatedCount: 0,
    ioExactSum: false,
    peakBucket: null,
    byProvider: {},
    byHarness: {},
    byModel: {},
    byAgent: {},
    byProject: {},
    breakdown: {
      provider: {},
      harness: {},
      model: {},
      agent: {},
      project: {},
    },
    series: [],
    heatmap: [],
    heatmapMax: 0,
    heatmapTotal: 0,
  }

  const heatMapByDay = new Map()
  for (let i = 6; i >= 0; i -= 1) {
    const p = shiftedParts(nowParts.dayStartMs - i * DAY_MS, offsetMs)
    const key = dayKeyOf(p)
    const row = { key, label: dayLabelOf(p), weekday: `周${WEEKDAYS_ZH[p.weekday]}`, hours: new Array(24).fill(0), total: 0 }
    heatMapByDay.set(key, row)
    totals.heatmap.push(row)
  }
  const heatCutoff = nowParts.dayStartMs - 6 * DAY_MS
  for (const r of all) {
    const ts = Number(r?.recordedAt || 0)
    if (!isValidTimestamp(ts, offsetMs) || ts < heatCutoff || ts >= tomorrowStart) continue
    const inp = safeNonNeg(r?.inputTokens)
    const out = safeNonNeg(r?.outputTokens)
    const cr = safeNonNeg(r?.cacheReadTokens)
    const cw = safeNonNeg(r?.cacheWriteTokens)
    const tot = safeNonNeg(r?.totalTokens) || (inp + out + cr + cw)
    if (inp <= 0 && out <= 0 && cr <= 0 && cw <= 0 && tot <= 0) continue
    const p = shiftedParts(ts, offsetMs)
    const row = heatMapByDay.get(dayKeyOf(p))
    if (!row) continue
    row.hours[p.hour] += tot
    row.total += tot
    totals.heatmapTotal += tot
    if (row.hours[p.hour] > totals.heatmapMax) totals.heatmapMax = row.hours[p.hour]
  }

  const bucketMap = new Map()
  const sparseOrder = new Map()
  let bucketMode = 'day'
  let sparseWeekly = false
  if (normRange === 'today') {
    bucketMode = 'hour'
    const todayKey = dayKeyOf(nowParts)
    for (let h = 0; h < 24; h += 1) {
      const k = `${todayKey}T${pad2(h)}`
      const b = emptyBucket(k, `${pad2(h)}:00`)
      bucketMap.set(k, b)
      totals.series.push(b)
    }
  } else if (normRange === '7d' || normRange === '30d') {
    const days = normRange === '7d' ? 7 : 30
    for (let i = days - 1; i >= 0; i -= 1) {
      const p = shiftedParts(nowParts.dayStartMs - i * DAY_MS, offsetMs)
      const k = dayKeyOf(p)
      const b = emptyBucket(k, dayLabelOf(p))
      bucketMap.set(k, b)
      totals.series.push(b)
    }
  } else if (filtered.length > 0) {
    let minTs = Infinity
    let maxTs = -Infinity
    for (const r of filtered) {
      const ts = Number(r?.recordedAt || 0)
      if (isValidTimestamp(ts, offsetMs)) {
        if (ts < minTs) minTs = ts
        if (ts > maxTs) maxTs = ts
      }
    }
    if (Number.isFinite(minTs) && Number.isFinite(maxTs)) {
      const minStart = shiftedParts(minTs, offsetMs).dayStartMs
      const maxStart = Math.max(minStart, shiftedParts(maxTs, offsetMs).dayStartMs)
      const spanDays = Math.round((maxStart - minStart) / DAY_MS) + 1
      if (spanDays <= 45) {
        for (let t = minStart; t <= maxStart; t += DAY_MS) {
          const p = shiftedParts(t, offsetMs)
          const k = dayKeyOf(p)
          const b = emptyBucket(k, dayLabelOf(p))
          bucketMap.set(k, b)
          totals.series.push(b)
        }
      } else {
        bucketMode = 'week'
        const firstWeek = weekStartMsOf(shiftedParts(minStart, offsetMs))
        const lastWeek = weekStartMsOf(shiftedParts(maxStart, offsetMs))
        const weekCount = Math.floor((lastWeek - firstWeek) / (7 * DAY_MS)) + 1
        if (weekCount <= MAX_DENSE_WEEK_BUCKETS) {
          for (let t = firstWeek; t <= lastWeek; t += 7 * DAY_MS) {
            const p = shiftedParts(t, offsetMs)
            const k = dayKeyOf(p)
            const b = emptyBucket(k, `${dayLabelOf(p)}周`)
            bucketMap.set(k, b)
            totals.series.push(b)
          }
        } else {
          sparseWeekly = true
        }
      }
    }
  }

  const sessionsSeen = new Set()
  const daysSeen = new Set()
  const hoursSeen = new Set()
  let allRowsExactIo = filtered.length > 0

  for (const r of filtered) {
    const inp = safeNonNeg(r?.inputTokens)
    const out = safeNonNeg(r?.outputTokens)
    const cr = safeNonNeg(r?.cacheReadTokens)
    const cw = safeNonNeg(r?.cacheWriteTokens)
    const tot = safeNonNeg(r?.totalTokens) || (inp + out + cr + cw)
    totals.inputTokens += inp
    totals.outputTokens += out
    totals.cacheReadTokens += cr
    totals.cacheWriteTokens += cw
    totals.totalTokens += tot
    if (cr > 0 || cw > 0) totals.cacheReportedCount += 1
    if (r?.isEstimated) totals.estimatedCount += 1
    if (cr > 0 || cw > 0 || inp + out !== tot) allRowsExactIo = false

    const sid = String(r?.sessionId || '').trim()
    if (sid) sessionsSeen.add(sid)
    const hasTodo = Boolean(String(r?.todoId || '').trim())
    const hasTopic = Boolean(String(r?.topicId || '').trim())
    if (hasTodo) totals.todoCalls += 1
    else if (hasTopic) totals.topicCalls += 1

    const providerKey = String(r?.provider || 'unknown')
    const harnessKey = String(r?.harness || 'unknown')
    const modelKey = String(r?.model || 'default')
    const agentKey = String(r?.agentId || 'unassigned')
    const projectKey = String(r?.projectId || 'unassigned')

    addMapTotal(totals.byProvider, providerKey, tot)
    addMapTotal(totals.byHarness, harnessKey, tot)
    addMapTotal(totals.byModel, modelKey, tot)
    addMapTotal(totals.byAgent, agentKey, tot)
    addMapTotal(totals.byProject, projectKey, tot)

    addBreakdownRow(totals.breakdown.provider, providerKey, inp, out, cr, cw, tot)
    addBreakdownRow(totals.breakdown.harness, harnessKey, inp, out, cr, cw, tot)
    addBreakdownRow(totals.breakdown.model, modelKey, inp, out, cr, cw, tot)
    addBreakdownRow(totals.breakdown.agent, agentKey, inp, out, cr, cw, tot)
    addBreakdownRow(totals.breakdown.project, projectKey, inp, out, cr, cw, tot)

    const ts = Number(r?.recordedAt || 0)
    if (isValidTimestamp(ts, offsetMs)) {
      if (ts > totals.latestRecordedAt) totals.latestRecordedAt = ts
      const p = shiftedParts(ts, offsetMs)
      const dKey = dayKeyOf(p)
      daysSeen.add(dKey)
      hoursSeen.add(`${dKey}T${pad2(p.hour)}`)
      if (bucketMap.size > 0 || sparseWeekly) {
        let bKey = dKey
        let bucket = null
        if (bucketMode === 'hour') {
          bKey = `${bKey}T${pad2(p.hour)}`
          bucket = bucketMap.get(bKey) || null
        } else if (bucketMode === 'week') {
          const ws = weekStartMsOf(p)
          if (isValidShiftedDateMs(ws, offsetMs)) {
            const wp = shiftedParts(ws, offsetMs)
            bKey = dayKeyOf(wp)
            bucket = bucketMap.get(bKey) || null
            if (!bucket && sparseWeekly) {
              bucket = emptyBucket(bKey, `${wp.year}-${dayLabelOf(wp)}`)
              bucketMap.set(bKey, bucket)
              sparseOrder.set(bKey, ws)
            }
          }
        } else {
          bucket = bucketMap.get(bKey) || null
        }
        if (bucket) addToBucket(bucket, inp, out, cr, cw, tot)
      }
    }
  }

  if (sparseWeekly && bucketMap.size > 0) {
    totals.series = [...bucketMap.entries()]
      .sort((a, b) => (sparseOrder.get(a[0]) ?? 0) - (sparseOrder.get(b[0]) ?? 0))
      .slice(-MAX_DENSE_WEEK_BUCKETS)
      .map(([, b]) => b)
  }

  totals.sessionCount = sessionsSeen.size
  totals.activeDays = daysSeen.size
  totals.activeHours = hoursSeen.size
  totals.ioExactSum = Boolean(allRowsExactIo && totals.totalTokens > 0)
  totals.avgPerRun = totals.count > 0 ? Math.round(totals.totalTokens / totals.count) : 0
  for (const b of totals.series) {
    if (b.totalTokens > 0 && (!totals.peakBucket || b.totalTokens > totals.peakBucket.totalTokens)) {
      totals.peakBucket = { key: b.key, label: b.label, totalTokens: b.totalTokens, count: b.count }
    }
  }
  return totals
}
