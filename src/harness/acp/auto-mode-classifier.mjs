// #238: Bounded single automatic retry & observability for transient auto-mode classifier
// "unable to evaluate" blocks (originating in upstream Claude Code's internal Auto Mode classifier).
//
// Design invariants (fail-closed, zero external dependencies):
//   1. Strict positive allowlist of known transient evaluation-failure signatures ONLY.
//   2. Hard negative exclusions run FIRST: explicit safety/policy denials, deterministic classifier limits
//      (transcript too long, check disabled), auth/401/403, hard quota/usage limits, and kernel/cancel codes
//      NEVER qualify as transient.
//   3. Hard retry bound: AUTO_MODE_CLASSIFIER_MAX_RETRIES === 1 (at most one retry per adapter.prompt call).
//   4. Side-effect protection: prompt-error retries (re-sending original prompt) are REFUSED if any tool call
//      already completed, failed non-transiently, or remains in-flight in the turn. Premature end_turn retries
//      (in-session continuation after an unresolved transient tool block) send a surgical continuation prompt
//      that never duplicates the original prompt and explicitly instructs not to repeat completed work.
//   5. Still blocked / failing after the single retry stays strictly fail-closed with the original error/outcome.

export const AUTO_MODE_CLASSIFIER_MAX_RETRIES = 1
export const AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS = 1500
const MAX_RETRY_DELAY_MS = 10_000
const MAX_STOP_TEXT_CHARS = 1500
const MAX_REASON_CHARS = 240

const NON_RETRYABLE_ERROR_CODES = new Set([
  'ACP_EXIT',
  'ACP_TIMEOUT',
  'HARNESS_NOT_INSTALLED',
  'HARNESS_MANIFEST_INVALID',
  'HARNESS_MCP_UNSUPPORTED',
  'HARNESS_MCP_INVALID',
  'HARNESS_MCP_NOT_LISTED',
  'HERMES_PROFILE_INVALID',
  'UNSUPPORTED',
  'TOOL_TIMEOUT',
])

const NON_RETRYABLE_STOP_REASONS = new Set(['cancelled', 'refusal', 'max_tokens', 'max_turn_requests'])

// Hard exclusions checked BEFORE any positive transient signature.
const HARD_EXCLUSION_PATTERNS = Object.freeze([
  // Explicit safety / policy denials by classifier or rules (must stay fail-closed, never retry)
  /permission for this action was denied by the claude code auto mode classifier/i,
  /judged this action dangerous/i,
  /\boutside_reads_blocked\b/i,
  /\bblockWritesOutsideWorkingDirectories\b/i,
  /user refused permission/i,
  /denied by [^\n]{0,40}policy/i,
  // Deterministic auto-mode limitations (retrying unchanged will deterministically fail again)
  /\bclassifier_transcript_too_long\b/i,
  /auto mode classifier transcript exceeded context window/i,
  /\bauto_mode_stop_no_check_in_session\b/i,
  /auto mode (?:is )?disabled/i,
  /cannot set permission mode to auto/i,
  // Auth / credential / account refusal errors
  /authentication required/i,
  /(?:^|[\s(])40[13](?:[\s):]|$)|api error:\s*40[13]\b|\bhttp\s+40[13]\b/i,
  /\bunauthorized\b|oauth (?:access )?token (?:has |is )?(?:expired|invalid|been revoked)|please run \/login|invalid[_ ]api[_ ]key|account suspended|account is on hold/i,
  // Hard quota / usage exhaustion (e.g. 429 5-hour limit right after a classifier timeout)
  /hit your [\w-]+ limit|quota[_ ]?(?:exceeded|exhausted|reached)|insufficient[_ ](?:quota|balance|funds|credit)|usage limit|spend cap breached|out of credits|monthly[_ ]request[_ ]count|余额不足|配额用尽|用量上限/i,
  // Cancellation / user abort
  /\b(?:cancelled|canceled) by user\b|tool use aborted|prompt was cancelled/i,
])

// Closed allowlist of verified upstream transient auto-mode classifier evaluation failures.
export const TRANSIENT_CLASSIFIER_SIGNATURES = Object.freeze([
  Object.freeze({ kind: 'auto_mode_could_not_evaluate', pattern: /auto mode could not evaluate this action/i }),
  Object.freeze({ kind: 'classifier_unavailable', pattern: /\bclassifier unavailable\b/i }),
  Object.freeze({ kind: 'classifier_cannot_determine_safety', pattern: /temporarily unavailable\s*\([^)]{1,40}\),?\s*so auto mode cannot determine the safety of/i }),
  Object.freeze({ kind: 'auto_mode_no_usable_answer', pattern: /auto mode got no usable answer from\b/i }),
  Object.freeze({ kind: 'auto_mode_stop_no_verdict', pattern: /\bauto_mode_stop_no_(?:verdict|result_for_calls)\b/i }),
])

const STOP_NOTICE_EXTRA_RE = /自动模式[^\n]{0,30}(?:无法评估|分类器[^\n]{0,20}(?:不可用|阻断))|分类器[^\n]{0,20}(?:无法评估|暂时不可用)|auto mode[^\n]{0,40}(?:could not evaluate|got no usable answer|temporarily unavailable|cannot determine the safety)/i

const clip = (text, max = MAX_REASON_CHARS) => {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

export function normalizeAutoModeRetryDelayMs(value) {
  if (value === undefined || value === null) return AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return AUTO_MODE_CLASSIFIER_RETRY_DELAY_MS
  return Math.min(MAX_RETRY_DELAY_MS, Math.round(n))
}

function matchesHardExclusion(text) {
  if (!text) return false
  for (const re of HARD_EXCLUSION_PATTERNS) {
    if (re.test(text)) return true
  }
  return false
}

function matchTransientSignature(text) {
  if (!text) return null
  for (const sig of TRANSIENT_CLASSIFIER_SIGNATURES) {
    if (sig.pattern.test(text)) return sig.kind
  }
  return null
}

function extractUpdateContentText(update) {
  const parts = []
  if (Array.isArray(update?.content)) {
    for (const item of update.content) {
      const txt = item?.content?.text ?? item?.text
      if (typeof txt === 'string' && txt.trim()) parts.push(txt.trim())
    }
  } else if (typeof update?.content?.text === 'string' && update.content.text.trim()) {
    parts.push(update.content.text.trim())
  }
  if (typeof update?.rawOutput === 'string' && update.rawOutput.trim()) {
    parts.push(update.rawOutput.trim())
  }
  return parts.join('\n')
}

function extractErrorText(err) {
  if (!err) return ''
  if (typeof err === 'string') return err.trim()
  const parts = []
  for (const key of ['message', 'error', 'stderr', 'detail', 'raw', 'turnTail']) {
    if (typeof err[key] === 'string' && err[key].trim()) parts.push(err[key].trim())
  }
  if (typeof err.data === 'string' && err.data.trim()) {
    parts.push(err.data.trim())
  } else if (err.data && typeof err.data === 'object') {
    for (const key of ['message', 'error', 'detail', 'details', 'stderr', 'reason', 'cause']) {
      const v = err.data[key]
      if (typeof v === 'string' && v.trim()) parts.push(v.trim())
      else if (v && typeof v === 'object' && typeof v.message === 'string' && v.message.trim()) parts.push(v.message.trim())
    }
  }
  return parts.join('\n').trim()
}

/**
 * Classifies an ACP `tool_call_update` frame.
 * Distinguishes transient auto-mode classifier "unable to evaluate" blocks from real classifier policy denials
 * and ordinary tool failures.
 */
export function classifyAutoModeToolUpdate(update) {
  const empty = { transient: false, realDenial: false, kind: '', reason: '', toolName: '' }
  if (!update || typeof update !== 'object' || update.status !== 'failed') return empty

  const claudeMeta = update._meta?.claudeCode
  const toolName = String(claudeMeta?.toolName || update.title || '').trim()
  const toolResponse = claudeMeta?.toolResponse && typeof claudeMeta.toolResponse === 'object'
    ? claudeMeta.toolResponse
    : null
  const decisionReasonType = typeof toolResponse?.decisionReasonType === 'string'
    ? toolResponse.decisionReasonType.trim().toLowerCase()
    : ''
  // If structured metadata explicitly attributes this failure to a non-classifier decision (e.g. rule/hook/user),
  // never treat it as a transient auto-mode classifier failure.
  if (decisionReasonType && decisionReasonType !== 'classifier') {
    return { ...empty, toolName }
  }

  const decisionReason = typeof toolResponse?.decisionReason === 'string' ? toolResponse.decisionReason.trim() : ''
  const responseMessage = typeof toolResponse?.message === 'string' ? toolResponse.message.trim() : ''
  const contentText = extractUpdateContentText(update)
  const combined = [decisionReason, responseMessage, contentText].filter(Boolean).join('\n')
  if (!combined) return { ...empty, toolName }

  const primaryReason = clip(decisionReason || contentText || responseMessage)

  if (matchesHardExclusion(combined)) {
    const isRealDenial = decisionReasonType === 'classifier'
      || /permission for this action was denied by the claude code auto mode classifier/i.test(combined)
      || /judged this action dangerous/i.test(combined)
    return {
      transient: false,
      realDenial: isRealDenial,
      kind: isRealDenial ? 'policy_denial' : '',
      reason: isRealDenial ? primaryReason : '',
      toolName,
    }
  }

  const kind = matchTransientSignature(combined)
  if (kind) {
    return {
      transient: true,
      realDenial: false,
      kind,
      reason: primaryReason,
      toolName,
    }
  }

  // Any other failure explicitly attributed to `decisionReasonType === 'classifier'` is a real policy denial.
  if (decisionReasonType === 'classifier') {
    return {
      transient: false,
      realDenial: true,
      kind: 'policy_denial',
      reason: primaryReason,
      toolName,
    }
  }

  return { ...empty, toolName }
}

/**
 * Classifies a rejected `session/prompt` error (including JSON-RPC data and attached turnTail).
 */
export function classifyTransientAutoModeError(err) {
  const no = { transient: false, kind: '', reason: '' }
  if (!err) return no
  if (typeof err === 'object') {
    if (typeof err.code === 'string' && NON_RETRYABLE_ERROR_CODES.has(err.code)) return no
    if (typeof err.stopReason === 'string' && NON_RETRYABLE_STOP_REASONS.has(err.stopReason)) return no
  }
  const text = extractErrorText(err)
  if (!text) return no
  if (matchesHardExclusion(text)) return no
  const kind = matchTransientSignature(text)
  if (!kind) return no
  return { transient: true, kind, reason: clip(text) }
}

/**
 * Secondary confirmation for Path 2 (`end_turn` after an unresolved transient `tool_call_update` block):
 * returns true only when the closing text is empty or a short classifier-stop notice, never a long report or denial.
 */
export function isAutoModeTransientStopText(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return true
  if (trimmed.length > MAX_STOP_TEXT_CHARS) return false
  if (matchesHardExclusion(trimmed)) return false
  return Boolean(matchTransientSignature(trimmed) || STOP_NOTICE_EXTRA_RE.test(trimmed))
}

/**
 * Surgical continuation prompt sent at most once when an active ACP session prematurely ends (`end_turn`)
 * right after an unresolved transient auto-mode classifier block. Never duplicates the original task prompt.
 */
export function buildAutoModeContinuationPrompt({ toolName = '', reason = '' } = {}) {
  const subject = toolName ? `「${toolName}」工具调用` : '上一步工具调用'
  const detail = reason ? `（原因：${clip(reason, 160)}）` : ''
  return `上一轮中 ${subject} 因上游自动模式分类器瞬时「无法评估」被阻断${detail}，这并非安全拒绝。请仅按原样重试刚才被阻断的那一步并继续完成未竟工作，切勿重复已经执行过的操作或副作用；若分类器仍无法评估，请直接停止并向用户说明。`
}

/**
 * Per-attempt tracker attached to an active ACP session during one `session/prompt` call.
 * Tracks tool execution side effects and transient classifier blocks with strict fail-closed semantics.
 */
export function createAutoModeTurnTracker() {
  const inFlightToolIds = new Set()
  const resolvedToolIds = new Set()
  const transientBlocks = []
  let completedToolCount = 0
  let nonTransientFailedToolCount = 0
  let resolvedAfterLastTransient = true
  let hadRealDenial = false

  return {
    get transientBlockCount() { return transientBlocks.length },
    get completedToolCount() { return completedToolCount },
    get nonTransientFailedToolCount() { return nonTransientFailedToolCount },
    get inFlightCount() { return inFlightToolIds.size },
    get hadRealDenial() { return hadRealDenial },

    observeUpdate(kind, update) {
      if (!update || typeof update !== 'object') return null
      const callId = String(update.toolCallId || '')
      if (kind === 'tool_call') {
        if (callId && !resolvedToolIds.has(callId)) inFlightToolIds.add(callId)
        return null
      }
      if (kind !== 'tool_call_update') return null
      const status = String(update.status || '')
      if (status !== 'completed' && status !== 'failed') return null

      if (callId) {
        if (resolvedToolIds.has(callId)) return null
        resolvedToolIds.add(callId)
        inFlightToolIds.delete(callId)
      }

      if (status === 'completed') {
        completedToolCount += 1
        if (transientBlocks.length > 0) resolvedAfterLastTransient = true
        return null
      }

      const cls = classifyAutoModeToolUpdate(update)
      if (cls.transient) {
        const entry = { callId, toolName: cls.toolName, kind: cls.kind, reason: cls.reason, at: Date.now() }
        transientBlocks.push(entry)
        resolvedAfterLastTransient = false
        return { transient: true, realDenial: false, ...entry }
      }
      nonTransientFailedToolCount += 1
      if (cls.realDenial) {
        hadRealDenial = true
        return { transient: false, realDenial: true, callId, toolName: cls.toolName, kind: cls.kind, reason: cls.reason }
      }
      return null
    },

    canRetryOnPromptError(err) {
      const cls = classifyTransientAutoModeError(err)
      if (!cls.transient) return { retry: false, skipReason: 'not-transient' }
      if (hadRealDenial) return { retry: false, skipReason: 'real-denial-seen' }
      // Strict side-effect guard: only re-send the original prompt when zero tools executed or remained in-flight.
      if (completedToolCount > 0 || nonTransientFailedToolCount > 0 || inFlightToolIds.size > 0) {
        return { retry: false, skipReason: 'side-effects-present', kind: cls.kind, reason: cls.reason }
      }
      return { retry: true, kind: cls.kind, reason: cls.reason }
    },

    canRetryOnEndTurn({ stopReason = 'end_turn', tailText = '' } = {}) {
      if (stopReason && stopReason !== 'end_turn') return { retry: false, skipReason: 'abnormal-stop' }
      if (!transientBlocks.length) return { retry: false, skipReason: 'no-transient-block' }
      if (resolvedAfterLastTransient) return { retry: false, skipReason: 'already-recovered' }
      if (hadRealDenial) return { retry: false, skipReason: 'real-denial-seen' }
      if (inFlightToolIds.size > 0) return { retry: false, skipReason: 'tools-in-flight' }
      if (!isAutoModeTransientStopText(tailText)) return { retry: false, skipReason: 'not-stop-notice' }
      const last = transientBlocks[transientBlocks.length - 1]
      return { retry: true, kind: last.kind, reason: last.reason, toolName: last.toolName, callId: last.callId }
    },
  }
}

const ADDITIVE_USAGE_KEYS = Object.freeze([
  'inputTokens', 'outputTokens', 'totalTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens',
  'input_tokens', 'output_tokens', 'total_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
])

/**
 * Combines ACP PromptResponse.usage across attempt 1 and a bounded single retry.
 * Cumulative scopes (e.g. Hermes gateway) keep the latest reading; per-turn scopes sum additive token counters.
 */
export function mergeRetryPromptUsage(first, second, { cumulative = false } = {}) {
  if (!first || typeof first !== 'object') return second || null
  if (!second || typeof second !== 'object') return first
  if (cumulative) return second
  const merged = { ...first, ...second }
  for (const key of ADDITIVE_USAGE_KEYS) {
    if (typeof first[key] === 'number' && Number.isFinite(first[key])
      && typeof second[key] === 'number' && Number.isFinite(second[key])) {
      merged[key] = first[key] + second[key]
    }
  }
  if (first.cost && second.cost
    && typeof first.cost.amount === 'number' && typeof second.cost.amount === 'number'
    && first.cost.currency && first.cost.currency === second.cost.currency) {
    merged.cost = { ...second.cost, amount: first.cost.amount + second.cost.amount }
  }
  return merged
}

/**
 * Per-adapter observability counters & last-event audit snapshot.
 */
export function createAutoModeClassifierMetrics(now = Date.now) {
  const state = {
    transientBlocks: 0,
    realDenials: 0,
    retriesAttempted: 0,
    retriesSucceeded: 0,
    retriesFailed: 0,
    retriesSkippedSideEffects: 0,
    retriesSkippedCancelled: 0,
    lastEvent: null,
  }
  const stamp = (outcome, info = {}) => {
    state.lastEvent = {
      at: now(),
      outcome,
      kind: String(info.kind || ''),
      reason: clip(info.reason || ''),
      sessionId: String(info.sessionId || ''),
      toolName: String(info.toolName || ''),
      ...(info.attempt !== undefined ? { attempt: Number(info.attempt) } : {}),
      ...(info.path ? { path: String(info.path) } : {}),
    }
  }
  return {
    recordTransientBlock(info) { state.transientBlocks += 1; stamp('transient-block', info) },
    recordRealDenial(info) { state.realDenials += 1; stamp('real-denial', info) },
    recordRetryAttempt(info) { state.retriesAttempted += 1; stamp('retry-attempt', info) },
    recordRetrySucceeded(info) { state.retriesSucceeded += 1; stamp('retry-succeeded', info) },
    recordRetryFailed(info) { state.retriesFailed += 1; stamp('retry-failed', info) },
    recordSkippedSideEffects(info) { state.retriesSkippedSideEffects += 1; stamp('skipped-side-effects', info) },
    recordSkippedCancelled(info) { state.retriesSkippedCancelled += 1; stamp('skipped-cancelled', info) },
    snapshot() {
      return {
        ...state,
        lastEvent: state.lastEvent ? { ...state.lastEvent } : null,
      }
    },
  }
}

export function sumAutoModeClassifierMetrics(snapshots = []) {
  const total = {
    transientBlocks: 0,
    realDenials: 0,
    retriesAttempted: 0,
    retriesSucceeded: 0,
    retriesFailed: 0,
    retriesSkippedSideEffects: 0,
    retriesSkippedCancelled: 0,
    lastEvent: null,
  }
  for (const s of snapshots) {
    if (!s || typeof s !== 'object') continue
    total.transientBlocks += Number(s.transientBlocks || 0)
    total.realDenials += Number(s.realDenials || 0)
    total.retriesAttempted += Number(s.retriesAttempted || 0)
    total.retriesSucceeded += Number(s.retriesSucceeded || 0)
    total.retriesFailed += Number(s.retriesFailed || 0)
    total.retriesSkippedSideEffects += Number(s.retriesSkippedSideEffects || 0)
    total.retriesSkippedCancelled += Number(s.retriesSkippedCancelled || 0)
    if (s.lastEvent && (!total.lastEvent || Number(s.lastEvent.at || 0) >= Number(total.lastEvent.at || 0))) {
      total.lastEvent = { ...s.lastEvent }
    }
  }
  return total
}
