// Ordered harness failure classifier (zero external deps, pure function).
//
// Borrowed from the ordered-specificity taxonomy of @todos-dev/cli (specific harness/provider traps precede
// generic 401/403/5xx/network/HTML fallbacks) and tailored to infinite-code's three harnesses
// (hermes, codex, claude-code) plus its registered kernel error codes in src/shared/errors.mjs.
//
// Rule ordering contract:
//   - HARNESS_FAILURE_RULES is evaluated top-to-bottom; first match wins.
//   - Specific rules (e.g. codex_signed_out, codex_provider_mismatch, claude_code_signed_out,
//     provider_region_unsupported) MUST appear before generic 401/403/5xx rules so they are never
//     misclassified as "replace API key" or "upstream 5xx".
//   - Every remedy string is non-empty and <= MAX_REMEDY_LENGTH (80 chars).
import { ERRORS, FALLBACK_MANUAL_REMEDY, MAX_REMEDY_LENGTH, getErrorEntry } from './errors.mjs'

export const UNKNOWN_FAILURE_RULE_ID = 'R99_unknown'
export const UNKNOWN_FAILURE_CODE = 'unknown'
export const UNKNOWN_FAILURE_REMEDY = FALLBACK_MANUAL_REMEDY

// Wrapper internal kernel error codes whose message body may contain a more specific provider/harness failure
// (e.g. ACP_EXIT carrying stderr "workspace routing discovery unauthorized"). All `kind === 'jsonrpc'` codes
// are also treated as wrappers because an agent's JSON-RPC numeric error.code reflects peer semantics rather
// than kernel-originated codes. For wrappers/jsonrpc, ordered text rules run first and the registry entry is
// only used as fallback if no text rule matches.
// #65: HARNESS_STREAM_ERROR is the stream-json family's ACP_EXIT (exit code + stderr tail + the CLI's result error).
// #358: HARNESS_RPC_EXIT and HARNESS_RPC_ERROR are the pi-rpc family's (stderr tail; Pi's own error text).
const WRAPPER_INTERNAL_CODES = new Set(['ACP_EXIT', 'RPC_INTERNAL_ERROR', 'HARNESS_STREAM_ERROR', 'HARNESS_RPC_EXIT', 'HARNESS_RPC_ERROR'])

// Non-wrapper internal kernel codes that may appear verbatim in plain error strings (e.g. "HARNESS_NOT_INSTALLED: ...").
const INTERNAL_REGISTRY_ENTRIES = Object.freeze(
  ERRORS.filter(e => e.kind === 'internal' && typeof e.code === 'string'),
)

export const HARNESS_FAILURE_RULES = Object.freeze([
  // --- Tier 1: Harness-specific sign-in / session / region traps (MUST precede generic 401/403/5xx) ---
  Object.freeze({
    id: 'R01_codex_signed_out',
    code: 'codex_signed_out',
    pattern: /workspace routing discovery unauthorized|refresh token was revoked/i,
    remedy: '在终端执行 codex login 重新登录 Codex，勿仅替换 API Key',
  }),
  Object.freeze({
    id: 'R02_codex_chatgpt_unreachable',
    code: 'codex_chatgpt_unreachable',
    pattern: /workspace routing discovery (?:failed|timed out)/i,
    remedy: '检查本机到 chatgpt.com 的网络与代理连通性后重试 Codex 会话',
  }),
  Object.freeze({
    id: 'R03_codex_provider_mismatch',
    code: 'codex_provider_mismatch',
    pattern: /This chat uses .+, but your current provider is /i,
    remedy: '当前会话与 Codex 活跃 provider 不一致，请切回原 provider 或新建会话重跑',
  }),
  Object.freeze({
    id: 'R04_claude_code_signed_out',
    code: 'claude_code_signed_out',
    pattern: /OAuth (?:access )?token (?:has |is )?(?:expired|invalid|been revoked)|Please run \/login/i,
    remedy: '在终端运行 claude 并执行 /login 刷新 OAuth 登录态后重试',
  }),
  Object.freeze({
    id: 'R05_provider_region_unsupported',
    code: 'provider_region_unsupported',
    pattern: /User location is not supported|unsupported_country_region_territory|Country, region, or territory not supported|Request blocked before it reached/i,
    remedy: '当前出口地区不受模型服务商支持，请切换合规代理节点后重试',
  }),
  Object.freeze({
    id: 'R06_runtime_signed_out',
    code: 'runtime_signed_out',
    pattern: /is not signed in on this machine|has no working sign-in|No access token available|UNAUTHENTICATED \(code 401\)/i,
    remedy: '在终端完成对应引擎 CLI 的本机登录认证后重试',
  }),

  // --- Tier 2: Subscription, Git, Model, Quota, Rate-limit, Overload, Context, Client fingerprint ---
  Object.freeze({
    id: 'R07_subscription_ineligible',
    code: 'provider_subscription_ineligible',
    pattern: /do not have an active [\w\s]{0,24}subscription|not supported when using Codex with a ChatGPT account|Model unavailable on \w+/i,
    remedy: '当前订阅套餐不支持该模型，请在 Agent 设置改选可用模型或改用 API Key',
  }),
  Object.freeze({
    id: 'R08_subscription_inactive',
    code: 'provider_subscription_inactive',
    pattern: /an active [\w\s]{0,24}subscription is required|subscription (?:has )?(?:expired|lapsed)/i,
    remedy: '当前订阅已失效，请续费或为 Agent 切换其他有效模型配置',
  }),
  Object.freeze({
    id: 'R09_git_auth_failed',
    code: 'git_auth_failed',
    pattern: /Permission denied \(publickey\)|fatal: Authentication failed|could not read Username/i,
    remedy: '检查本机 Git SSH 密钥或 HTTPS 凭据权限后重试',
  }),
  Object.freeze({
    id: 'R10_git_repo_not_found',
    code: 'git_repo_not_found',
    pattern: /remote: Repository not found|fatal: repository '[^']*' not found/i,
    remedy: '核对项目仓库地址与访问权限，确认远程仓库存在后重试',
  }),
  Object.freeze({
    id: 'R11_git_proxy_down',
    code: 'git_proxy_down',
    pattern: /Failed to connect to (?:127(?:\.\d+){3}|localhost|\[?::1\]?) port \d+/i,
    remedy: '本机 Git 代理未启动，请拉起本地代理或清理 git http.proxy 后重试',
  }),
  Object.freeze({
    id: 'R12_model_not_found',
    code: 'model_not_found',
    pattern: /model not (?:found|exist)|no such model|unknown model|invalid model|unsupported model|knows no model\b|HTTP 404\b[^.\n]{0,80}\bmodel\b|NotFoundError[^.\n]{0,80}\bmodel\b|model.{0,40}does not exist|is not available under provider|Model unavailable:|Cannot use this model|model_disabled|Model "[^"]+" is not supported|\bModelRejected\b|模型切换(?:失败|被拒|回读不一致)/i,
    remedy: '在 Agent 模型设置中核对模型名与 provider，更换为服务商支持的模型',
  }),
  Object.freeze({
    id: 'R13_provider_quota_exceeded',
    code: 'provider_quota_exceeded',
    pattern: /usage limit|hit your [\w-]+ limit|usage exhausted|monthly[_ ]request[_ ]count|insufficient[\w ]{0,24}(?:balance|quota|funds|credit)|quota (?:exceeded|reached|exhausted|has been exhausted)|exceeded the [\w -]{0,24}quota|quota_exhausted|spend cap breached|out of credits|credits are depleted|Free trial limit|余额不足|预扣费额度失败|配额用尽|使用限额|用量上限/i,
    remedy: '当前账号额度或余额已耗尽，请充值、等待周期重置或更换 Agent 模型配置',
  }),
  Object.freeze({
    id: 'R14_provider_rate_limited',
    code: 'provider_rate_limited',
    pattern: /^429\b|\(429\)|API Error: 429\b|\bHTTP 429\b|rate[ _-]?limit|Too Many Requests|Concurrency limit exceeded|Server requested \d+s retry delay/i,
    remedy: '触发服务商限流或并发上限，请稍后重试或降低并发并切换备选模型',
  }),
  Object.freeze({
    id: 'R15_provider_overloaded',
    code: 'provider_overloaded',
    pattern: /^529\b|\(529\)|API Error: 529\b|at capacity|No capacity available|overloaded|high demand|high traffic/i,
    remedy: '目标模型当前过载拥堵，请稍后重试或在 Agent 设置改用其他模型',
  }),
  Object.freeze({
    id: 'R16_provider_context_overflow',
    code: 'provider_context_overflow',
    pattern: /maximum prompt length|prompt is too long|too many tokens|exceeds? the (?:maximum )?context|context (?:length|window)[^.\n]{0,40}\b(?:exceeded|too long|overflow(?:ed)?|limit exceeded)\b|\b(?:exceeded|overflow(?:ed)?)\b[^.\n]{0,40}context (?:length|window)/i,
    remedy: '上下文超出模型窗口上限，请精简输入或新建干净会话重试',
  }),
  Object.freeze({
    id: 'R17_provider_client_rejected',
    code: 'provider_client_rejected',
    pattern: /detected an anomal\w* in your client|standard Claude Code client|检测到[^，。]{0,16}客户端[^，。]{0,8}异常|使用标准\s*Claude\s?Code\s*客户端|非标准(?:的)?客户端/i,
    remedy: '中转网关拒绝当前客户端指纹，请检查 Base URL 配置或更换兼容网关',
  }),

  // --- Tier 3: Generic HTTP 401/403/5xx, credential encoding, timeout, stream, network, HTML ---
  Object.freeze({
    id: 'R18_provider_auth_invalid',
    code: 'provider_auth_invalid',
    pattern: /^401\b|\(401\)|API Error: 401\b|invalid[_ ]api[_ ]key|Incorrect API key|API Key 无效|authentication token has expired|\bUnauthorized\b|Authentication Fail(?:s|ed)\b|api key:? \S{0,40} is invalid/i,
    remedy: '检查对应 provider 的 API Key 与 Base URL 配置，更新有效密钥后重试',
  }),
  Object.freeze({
    id: 'R19_provider_account_refused',
    code: 'provider_account_refused',
    pattern: /^403\b|\(403\)|API Error: 403\b|account is on hold|disabled in this account|account can't receive replies|restricted this account|account suspended|access to this model is restricted|safety filter refused|native_stop_reason\s*=\s*refusal|finish_reason\s*=\s*content_filter/i,
    remedy: '当前账号或所选模型被服务商拒绝/受限，请核查状态或切换备选模型',
  }),
  Object.freeze({
    id: 'R20_provider_upstream_error',
    code: 'provider_upstream_error',
    pattern: /^50[0234]\b|\(50[0234]\)|API Error: 50[0234]\b|upstream_error|upstream (?:access|server|request|provider|reported)|Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error/i,
    remedy: '上游模型服务或网关返回 5xx 故障，请稍后重试或切换其他模型源',
  }),
  Object.freeze({
    id: 'R21_provider_credential_not_ascii',
    code: 'provider_credential_not_ascii',
    pattern: /Cannot convert argument to a ByteString/i,
    remedy: 'API Key 含非 ASCII 字符或换行，请在配置中重新粘贴纯 ASCII 密钥',
  }),
  Object.freeze({
    id: 'R22_model_timeout',
    code: 'model_timeout',
    pattern: /Request timed out|ETIMEDOUT|stream stalled: no provider progress|stream idle timeout|first[- ]response timeout|零首字超时|no first response/i,
    remedy: '模型请求超时无响应，请检查网络代理延迟或切换备选模型重试',
  }),
  Object.freeze({
    id: 'R23_provider_stream_dropped',
    code: 'provider_stream_dropped',
    pattern: /stream disconnected before completion|TLS close_notify|connection lost mid-reply|The stream was interrupted|Stream error: error decoding|Stream ended without finish_reason|provider stream ended without content/i,
    remedy: '上游响应流中途断开，请检查网络与网关稳定性后重试',
  }),
  Object.freeze({
    id: 'R24_provider_unreachable',
    code: 'provider_unreachable',
    pattern: /\bfetch failed\b|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network error|request failed: (?:Post|Get) "https?:|Connection refused|^Connection error\.?$/i,
    remedy: '无法连接到模型服务商接口，请检查网络、DNS、代理及 Base URL 配置',
  }),
  Object.freeze({
    id: 'R25_provider_html_response',
    code: 'provider_html_response',
    pattern: /<!doctype\s+html|<html[\s>]/i,
    remedy: '接口返回了网页而非 API JSON，请检查 Base URL 路径与中转站是否过期',
  }),
  Object.freeze({
    id: 'R26_auto_mode_classifier_unavailable',
    code: 'auto_mode_classifier_unavailable',
    pattern: /auto mode could not evaluate this action|\bclassifier unavailable\b|auto mode got no usable answer from\b|\bauto_mode_stop_no_(?:verdict|result_for_calls)\b|temporarily unavailable\s*\([^)]{1,40}\),?\s*so auto mode cannot determine the safety of/i,
    remedy: '上游自动模式分类器瞬时无法评估且已拦截，请稍后原样重试或检查分类器模型线路',
  }),
  // #339: Kimi ACP refuses a prompt while a turn of its own runs (-32600, data.code turn.agent_busy). Last on purpose:
  // no earlier rule matches this text, and a failure that names a provider cause keeps that cause.
  Object.freeze({
    id: 'R27_agent_busy',
    code: 'agent_busy',
    pattern: /\bturn\.agent_busy\b|another turn is already in progress/i,
    remedy: '会话仍有未结束回合，将等待空闲后自动重试；持续出现可稍后再试',
  }),
])

const SHORT_WINDOW_RATE_LIMIT_RE = /\b(per[- ]?minute|requests? per|tokens? per|rpm|tpm|retry[- ]?after)\b/i
const HARD_QUOTA_SIGNAL_RE = /\b(insufficient[_ ]quota|insufficient[_ ]balance|insufficient[_ ]funds|billing[_ ]hard[_ ]limit|monthly[_ ](?:request[_ ]count|quota)|quota[_ ](?:exhausted|exceeded)|out of credits|credits are depleted|spend cap breached)\b|余额不足|预扣费额度失败|配额用尽/i
const TURN_TAIL_PROVIDER_ERROR_RE = /(?:Provider said:|API Error:|HTTP [45]\d\d\b|Error code:|status(?:_code)?\s*[:=]\s*[45]\d\d|rate_limit_error|insufficient_quota|monthly[_ ]request[_ ]count|quota_exhausted|knows no model|access to this model is restricted|didn't answer after \d+ attempts|余额不足|预扣费额度失败|用量上限)/i

export function extractProviderErrorExcerpt(turnTail = '') {
  const raw = String(turnTail || '').trim()
  if (!raw || !TURN_TAIL_PROVIDER_ERROR_RE.test(raw)) return ''
  const idx = raw.search(/Provider said:|API Error:|HTTP [45]\d\d\b/i)
  const slice = idx >= 0 ? raw.slice(idx) : raw
  return slice.replace(/\s+/g, ' ').trim().slice(0, 240)
}

function extractFailureInput(input) {
  if (input === null || input === undefined) {
    return { rawCode: null, text: '', turnTail: '' }
  }
  if (typeof input === 'string') {
    return { rawCode: null, text: input.trim(), turnTail: '' }
  }
  if (input instanceof Error || typeof input === 'object') {
    const rawCode = input.code !== undefined && input.code !== null ? input.code : null
    const parts = []
    // #91: `raw` = verbatim upstream text some callers carry next to a wrapped message.
    for (const key of ['message', 'error', 'stderr', 'detail', 'raw']) {
      if (typeof input[key] === 'string' && input[key].trim()) {
        parts.push(input[key].trim())
      }
    }
    if (typeof input.data === 'string' && input.data.trim()) {
      parts.push(input.data.trim())
    } else if (input.data && typeof input.data === 'object') {
      // #339: only this value. Reading every string data.code would reclassify errors that other rules or the registry
      // fallback already settle.
      if (input.data.code === 'turn.agent_busy') parts.push(input.data.code)
      // #91: `details` is what the ACP Python SDK (RequestError.internal_error({"details": str(exc)})) and the
      // claude/codex/auggie ACP agents put the real reason under; before #91 only the singular `detail` was read.
      for (const key of ['message', 'error', 'detail', 'details', 'stderr', 'reason', 'cause']) {
        const v = input.data[key]
        if (typeof v === 'string' && v.trim()) {
          parts.push(v.trim())
        } else if (v && typeof v === 'object' && typeof v.message === 'string' && v.message.trim()) {
          parts.push(v.message.trim())
        }
      }
    }
    // #91: keep `turnTail` separated from primary error text so normal agent prose mentioning "quota"/"使用限额"
    // never overrides primary errors or triggers false quota lockouts; fallback scans turnTail only when primary
    // text did not match AND turnTail carries an explicit provider/HTTP error marker.
    const turnTail = typeof input.turnTail === 'string' ? input.turnTail.trim() : ''
    if (parts.length === 0 && input instanceof Error) {
      parts.push(String(input))
    }
    return { rawCode, text: parts.join('\n').trim(), turnTail }
  }
  return { rawCode: null, text: String(input).trim(), turnTail: '' }
}

function matchFailureRules(text) {
  if (!text) return null
  for (const rule of HARNESS_FAILURE_RULES) {
    if (rule.id === 'R13_provider_quota_exceeded' && SHORT_WINDOW_RATE_LIMIT_RE.test(text) && !HARD_QUOTA_SIGNAL_RE.test(text)) {
      continue
    }
    if (rule.pattern.test(text)) {
      return {
        code: rule.code,
        remedy: rule.remedy,
        matchedRuleId: rule.id,
      }
    }
  }
  return null
}

function matchKernelCodeInText(text, { includeWrappers = true } = {}) {
  if (!text) return null
  for (const entry of INTERNAL_REGISTRY_ENTRIES) {
    if (!includeWrappers && WRAPPER_INTERNAL_CODES.has(entry.code)) continue
    const re = new RegExp(`(?:^|[^A-Z0-9_])${entry.code}(?:$|[^A-Z0-9_])`)
    if (re.test(text)) return entry
  }
  if (!includeWrappers && /\bACP \S+ timed out after \d+ ms\b/i.test(text)) {
    return getErrorEntry('ACP_TIMEOUT')
  }
  if (includeWrappers && /\bACP process exited \(code=/i.test(text)) {
    return getErrorEntry('ACP_EXIT')
  }
  return null
}

/**
 * Pure classifier: maps a harness failure text or Error into `{ code, remedy, matchedRuleId }`.
 *
 * Resolution priority:
 *   1. Exact non-wrapper `internal` registered kernel error code on `input.code`
 *      (e.g. HARNESS_NOT_INSTALLED, ACP_TIMEOUT). All `kind === 'jsonrpc'` codes and wrapper
 *      internal codes (ACP_EXIT, RPC_INTERNAL_ERROR) skip this step because agent-returned
 *      JSON-RPC numeric codes reflect peer semantics rather than kernel-originated codes.
 *   2. Ordered HARNESS_FAILURE_RULES (top-to-bottom; specific harness/provider rules override generic 401/403/5xx).
 *   3. Exact wrapper or `jsonrpc` registered kernel error code on `input.code` when Step 2 matched nothing. Not
 *      INVALID_REQUEST (-32600): it only says that some request was refused, so Steps 4 and 5 decide (#339).
 *   4. Registered `internal` kernel error code token/signature mentioned in text
 *      (non-wrapper internal codes first, then wrapper internal codes such as ACP_EXIT).
 *   5. Deterministic unknown fallback (`code: 'unknown'`, `matchedRuleId: 'R99_unknown'`).
 */
export function classifyHarnessFailure(input) {
  const { rawCode, text, turnTail } = extractFailureInput(input)

  const exactEntry = rawCode !== null ? getErrorEntry(rawCode) : null
  if (exactEntry && exactEntry.kind === 'internal' && !WRAPPER_INTERNAL_CODES.has(exactEntry.code)) {
    return {
      code: String(exactEntry.code),
      remedy: exactEntry.remedy,
      matchedRuleId: `K_${exactEntry.name}`,
    }
  }

  const primaryHit = matchFailureRules(text)
  if (primaryHit) return primaryHit

  if (turnTail && TURN_TAIL_PROVIDER_ERROR_RE.test(turnTail)) {
    const tailHit = matchFailureRules(turnTail)
    if (tailHit) return tailHit
  }

  if (exactEntry && exactEntry.name !== 'INVALID_REQUEST') {
    return {
      code: String(exactEntry.code),
      remedy: exactEntry.remedy,
      matchedRuleId: `K_${exactEntry.name}`,
    }
  }

  if (text) {
    const specificKernelInText = matchKernelCodeInText(text, { includeWrappers: false })
    if (specificKernelInText) {
      return {
        code: String(specificKernelInText.code),
        remedy: specificKernelInText.remedy,
        matchedRuleId: `K_${specificKernelInText.name}`,
      }
    }

    const wrapperKernelInText = matchKernelCodeInText(text, { includeWrappers: true })
    if (wrapperKernelInText) {
      return {
        code: String(wrapperKernelInText.code),
        remedy: wrapperKernelInText.remedy,
        matchedRuleId: `K_${wrapperKernelInText.name}`,
      }
    }
  }

  return {
    code: UNKNOWN_FAILURE_CODE,
    remedy: UNKNOWN_FAILURE_REMEDY,
    matchedRuleId: UNKNOWN_FAILURE_RULE_ID,
  }
}

export { MAX_REMEDY_LENGTH }
