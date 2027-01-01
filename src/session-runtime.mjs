// Session runtime: one serial queue per session, terminal states emitted exactly once, messages persisted so the
// orchestrator and web UI can read them back through runtime.messages.
//
// Contract notes (why each rule exists):
//   • Serial queue — two concurrent prompts in one session would interleave agent context.
//   • Terminal event once — the orchestrator settles a run on it (writes the card, runs the test gate, dispatches
//     the next turn). A duplicate would settle twice.
//   • is_running on getSession() and `resumed` on connect() — liveness probes are fail-closed: with neither, the
//     workbench would assume a dead run is still working and the pipeline would stall silently.
import { randomUUID } from 'node:crypto'
import { mkdirSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_TIMEOUTS, isReadOnlySession, modelMatchesTarget, normalizeModelTarget } from './harness/acp/adapter.mjs'
import { CONVERSATION_BUDGET, PAGE_OVERHEAD, jsonBytes, takeMessages, truncationNotice } from './shared/conversation-budget.mjs'
import {
  collectModelWindowsMap,
  parseContextUsed,
  parseContextWindow,
  resolveModelContextWindow,
} from './shared/context-window.mjs'
import { effortFailure } from './shared/reasoning-effort.mjs'
import { judgeSpeed, normalizeSpeedMode, speedFailure } from './shared/speed-mode.mjs'
import { classifyHarnessFailure } from './shared/failure-classifier.mjs'
import { WAL_SIZE_LIMIT_BYTES } from './shared/limits.mjs'
import { iterateRows, runInBatches } from './shared/sqlite-rows.mjs'
import {
  USAGE_SCOPES,
  extractTokenCounts,
  hasAnyTokenCount,
  normalizeUsagePayload,
  prepareUsageCycleState,
  reconcileRunUsage,
  resolveUsageScope,
  sanitizeUsageCycleState,
} from './shared/usage-accounting.mjs'
import { assertNoPendingRestore } from './core/restore-marker.mjs'
import { openSupportedDatabase } from './core/database-failure.mjs'
export const RUN_STATUS = Object.freeze({ queued: 'queued', running: 'running', completed: 'completed', failed: 'failed', stopped: 'stopped' })

/**
 * Canonical runtime event names consumed by the standalone orchestrator and web SSE streams:
 *   connect stream (session live SSE)
 *     stopped → `abort.completed` (terminal set: run.completed / run.failed / abort.completed)
 *     usage   → `usage.updated`
 *   business events (orchestrator handleRuntimeEvent)
 *     terminal → chat.run.completed / chat.run.failed / chat.run.stopped
 *     usage    → chat.usage.updated
 */
export const CONNECT_EVENTS = Object.freeze({
  resumed: 'resumed', queued: 'run.queued', started: 'run.started', completed: 'run.completed', failed: 'run.failed',
  stopped: 'abort.completed', usage: 'usage.updated',
})
export const PLUGIN_EVENTS = Object.freeze({
  queued: 'chat.run.queued', started: 'chat.run.started', completed: 'chat.run.completed', failed: 'chat.run.failed',
  stopped: 'chat.run.stopped', usage: 'chat.usage.updated', messageCreated: 'chat.message.created',
  modelApplied: 'chat.model.applied', sessionReplaced: 'chat.session.replaced',
})
export const TERMINAL_PLUGIN_EVENTS = Object.freeze([PLUGIN_EVENTS.completed, PLUGIN_EVENTS.failed, PLUGIN_EVENTS.stopped])
export const TERMINAL_CONNECT_EVENTS = Object.freeze([CONNECT_EVENTS.completed, CONNECT_EVENTS.failed, CONNECT_EVENTS.stopped])

// These are prompt outcomes, not provider outages. Keep them out of model fallback and quota retries.
const STOP_FAILURES = new Map([
  ['refusal', { message: '模型拒绝回答，本次提示及其后内容不会进入下一轮上下文', remedy: '请检查并修改请求，重新提供必要的上下文' }],
  ['max_tokens', { message: '已达到输出 token 上限，回复被截断', remedy: '请检查已完成的部分，拆分任务后继续' }],
  ['max_turn_requests', { message: '已达到本轮模型请求次数上限，任务未完成', remedy: '请检查本轮进度并缩小下一轮任务范围' }],
])

// Why a stop stays unconfirmed (stopStatus().held[].reason) and what the user can do about it. Shown in errors and
// timelines; the board renders its own localized text from the reason codes.
export const UNCONFIRMED_STOP_REASONS = Object.freeze({
  'kernel-restart': '内核重启前原回合未确认结束，新内核取不到该回合的终态',
  'kernel-crash': '内核在原回合运行中退出（未经关停），新内核取不到该回合的终态',
  'process-exited': '引擎进程已退出，原回合可能仍在网关中运行或排队，重连成功不代表已停止',
  'prompt-abandoned': '本地已放弃该回合（请求超时或写入失败，如 /compact 超时），未收到原回合的终态应答',
  'reply-unverified': '原回合的回包不能证明它已结束（没有有效的 stopReason，或是连接丢失、结果未知等错误），可能仍在网关中运行或排队',
  'cancel-unanswered': '两个取消宽限期内都没有收到原回合的终态应答',
})
export const UNCONFIRMED_STOP_HINT = '请先在引擎侧确认该会话已没有运行或排队的回合，再在任务卡上点「确认已停止」；确认前不会续跑、重派或清理工作树。'
export const UNCONFIRMED_TOPIC_STOP_HINT = '请先在引擎侧确认该会话已没有运行或排队的回合，再在话题里点「确认已停止」；确认前不会发送新消息、切换备用模型或改用新会话。'

export function unconfirmedStopText({ held = [] } = {}) {
  const why = [...new Set(held.map(h => UNCONFIRMED_STOP_REASONS[h.reason] || h.reason))].join('；')
  const ids = held.map(h => h.acpSessionId).filter(Boolean).join('、')
  return `${why}${ids ? `（引擎会话 ${ids}）` : ''}`
}

export function acpStopFailure(reason) {
  const failure = STOP_FAILURES.get(reason)
  if (!failure) return null
  return {
    code: `acp_${reason}`, stopReason: reason, matchedRuleId: 'acp_stop_reason',
    message: `${failure.message}（${reason}）`, remedy: failure.remedy,
  }
}

/** Normalize harness usage (inputTokens/outputTokens/isEstimated required). Never invents counts. */
export function normalizeUsage(u) {
  return normalizeUsagePayload(u)
}

/** `run()` input → plain text (accepts a string or content block array). */
export function inputToText(input) {
  if (typeof input === 'string') return input
  if (Array.isArray(input)) {
    return input.map(part => (typeof part === 'string' ? part : part?.type === 'text' ? String(part.text || '') : '')).filter(Boolean).join('\n')
  }
  if (input && typeof input === 'object') {
    if (typeof input.text === 'string') return input.text
    if (Array.isArray(input.content)) return inputToText(input.content)
  }
  return ''
}

// #482 The speed part of a model state. The tier is always the session's own reading, never the requested mode.
const speedState = (requestedSpeedMode, { status, tier, reason }) => ({
  requestedSpeedMode, currentSpeedTier: tier, speedStatus: status, speedReason: reason,
})

/**
 * Apply a picked agent model config ({ provider, model, effort, speedMode, baseUrl, customModel }) to a live ACP adapter session.
 * Never fakes success: unsupported harnesses return `{ applied: false, unsupported: true, reason }`;
 * rejected / mismatched switches return `{ applied: false, unsupported: false, rejected: true, reason }` so
 * callers treat them as switchable model failures.
 */
export async function applyModelConfig(adapter, sessionId, config) {
  const cfg = config && typeof config === 'object' ? config : null
  const existingMeta = typeof adapter?.getSessionModel === 'function' ? adapter.getSessionModel(sessionId) : null
  const existingModels = Array.isArray(existingMeta?.models)
    ? existingMeta.models
    : (Array.isArray(adapter?.models) ? adapter.models : [])
  // #132 The session's advertised models decide which colon is a provider delimiter: `ollama` + `demo:7b` stays so.
  const norm = normalizeModelTarget({ provider: cfg?.provider, model: cfg?.model }, { choices: existingModels })
  const provider = norm.provider
  const model = norm.model
  const effort = String(cfg?.effort || '').trim()
  const speedMode = normalizeSpeedMode(cfg?.speedMode)
  const speedNow = judgeSpeed(speedMode, existingMeta?.speed)
  const requestedModel = norm.displayId
  // #132 Requested vs session-confirmed vs sent effort. The level a provider is actually sent is not observable
  // through ACP (an engine may route it, e.g. Hermes maps Kimi K3 medium to high), so it is reported unknown.
  const effortValues = (confirmed, asked = effort) => (asked ? { confirmedEffort: confirmed, wireEffortStatus: 'unknown' } : {})
  const windowForModel = (modelId, explicitWindow) => {
    const direct = parseContextWindow(explicitWindow)
    if (direct !== undefined) return direct
    if (modelId) {
      const matched = resolveModelContextWindow(existingModels, modelId)
      if (matched !== undefined) return matched
    }
    return null
  }

  // Only the adapter knows whether this ACP session carries an override it can give back.
  const wantsDefault = effort.toLowerCase() === 'default'
  const resetEffort = (!effort || wantsDefault) && existingMeta?.effortPin === 'set'
  if (!model && !effort && !resetEffort && speedNow.status !== 'pending') {
    const actualModelId = existingMeta?.currentModelId || ''
    return {
      ok: true,
      applied: false,
      skipped: true,
      unsupported: false,
      rejected: false,
      reason: '',
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort: existingMeta?.currentEffort || '',
      contextWindow: windowForModel(actualModelId, existingMeta?.contextWindow),
      effortStatus: 'skipped',
      effortReason: '',
      ...speedState(speedMode, speedNow),
    }
  }

  // Skip redundant setModel round-trip when live session is already confirmed on the exact requested model & effort,
  // with no speed option left to set.
  // The session's currentEffort is an engine readback (the ACP adapter never stores a requested level as current).
  // Never skip when the adapter's live connection is marked catalog-stale (#199).
  const adapterStale = Boolean(adapter?.catalogStale || existingMeta?.stale)
  const alreadyModelOk = !model || Boolean(existingMeta?.currentModelId && modelMatchesTarget(existingMeta.currentModelId, { provider, model }, { choices: existingModels }))
  const alreadyEffortOk = !resetEffort && (!effort || existingMeta?.currentEffort?.toLowerCase() === effort.toLowerCase()
    || (wantsDefault && existingMeta?.effortPin === 'default'))
  if (!adapterStale && existingMeta && (model || effort) && alreadyModelOk && alreadyEffortOk && speedNow.status !== 'pending' && (model ? Boolean(existingMeta.currentModelId) : true)) {
    const actualModelId = existingMeta.currentModelId || ''
    return {
      ok: true,
      applied: true,
      skipped: true,
      unsupported: false,
      rejected: false,
      reason: '',
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort: existingMeta.currentEffort || '',
      contextWindow: windowForModel(actualModelId, existingMeta.contextWindow),
      effortStatus: effort ? 'applied' : 'skipped',
      effortReason: '',
      ...effortValues(existingMeta.currentEffort || ''),
      ...speedState(speedMode, speedNow),
    }
  }

  if (typeof adapter?.setModel !== 'function') {
    const adapterName = String(adapter?.id || 'adapter')
    const actualModelId = existingMeta?.currentModelId || ''
    return {
      ok: false,
      applied: false,
      skipped: false,
      unsupported: true,
      rejected: false,
      reason: `${adapterName} 未实现运行时模型切换（setModel）`,
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort: existingMeta?.currentEffort || '',
      contextWindow: actualModelId ? windowForModel(actualModelId, existingMeta?.contextWindow) : null,
      effortStatus: effort ? 'unsupported' : 'skipped',
      effortReason: effort ? effortFailure(effort, `${adapterName} 未提供 reasoning_effort 控制面`) : '',
      ...effortValues(''),
      ...speedState(speedMode, speedNow),
    }
  }

  const res = await adapter.setModel(sessionId, {
    ...(resetEffort && alreadyModelOk && !adapterStale ? { provider: '', model: '' } : { provider, model }),
    effort,
    ...(speedMode !== 'inherit' ? { speedMode } : {}),
    baseUrl: String(cfg?.baseUrl || '').trim(),
    customModel: Boolean(cfg?.customModel),
  })
  const afterMeta = typeof adapter?.getSessionModel === 'function' ? adapter.getSessionModel(sessionId) : null
  const afterModels = Array.isArray(afterMeta?.models) && afterMeta.models.length ? afterMeta.models : existingModels
  const actualModelId = String(res?.currentModelId || afterMeta?.currentModelId || existingMeta?.currentModelId || '')
  // #132 A requested level is current only as the adapter read it back after this call: an unconfirmed set leaves it
  // empty, and the level from before the call must not stand in for it.
  const askedEffort = effort || (res?.effort?.reset ? 'default' : '')
  const currentEffort = askedEffort
    ? String(res?.currentEffort ?? res?.effort?.value ?? '')
    : String(res?.currentEffort || res?.effort?.value || afterMeta?.currentEffort || existingMeta?.currentEffort || '')
  const contextWindow = actualModelId
    ? (parseContextWindow(res?.contextWindow)
      ?? resolveModelContextWindow(afterModels, actualModelId)
      ?? windowForModel(actualModelId, actualModelId === existingMeta?.currentModelId ? existingMeta?.contextWindow : undefined))
    : (parseContextWindow(res?.contextWindow) ?? null)
  const effortRes = res?.effort || null
  // #132 A requested level the adapter never set (the model switch failed first) is not applied either.
  const effortUntried = Boolean(askedEffort && effortRes?.skipped)
  const effortStatus = !askedEffort
    ? 'skipped'
    : (effortRes?.ok && !effortUntried ? 'applied' : (effortRes?.unsupported ? 'unsupported' : 'failed'))
  const effortReason = effortUntried ? effortFailure(askedEffort, '模型切换未生效，未设置推理档位') : String(effortRes?.reason || '')
  const effortFields = {
    ...effortValues(effortStatus === 'applied' ? currentEffort : '', askedEffort),
    ...(askedEffort && effortRes?.readback ? { effortReadback: String(effortRes.readback) } : {}),
  }
  // `inherit` has no speed result and reads the tier the picked model left. Any other mode without one means that the
  // setup broke off: the model switch failed first, or a call timed out and took the session (and its reading) with it.
  const speedBroken = Boolean(speedMode !== 'inherit' && !res?.speed && (afterMeta?.speed || existingMeta?.speed))
  const speedFields = speedState(speedMode, speedBroken
    ? { status: 'rejected', tier: afterMeta?.speed?.tier || '', reason: speedFailure(speedMode, '模型配置未生效，速度档未确认') }
    : (res?.speed || judgeSpeed(speedMode, afterMeta?.speed)))

  if (res?.rejected) {
    return {
      ok: false,
      applied: false,
      skipped: false,
      unsupported: false,
      rejected: true,
      reason: String(res.reason || 'ModelRejected'),
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort,
      contextWindow,
      effortStatus,
      effortReason,
      ...effortFields,
      ...speedFields,
    }
  }
  if (res?.unsupported) {
    const status = askedEffort ? (effortStatus === 'applied' ? 'applied' : (!effortRes || effortRes.unsupported ? 'unsupported' : 'failed')) : 'skipped'
    return {
      ok: false,
      applied: false,
      skipped: false,
      unsupported: true,
      rejected: false,
      reason: String(res.reason || 'harness does not support runtime model switching'),
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort,
      contextWindow,
      effortStatus: status,
      effortReason: effortReason || (askedEffort && status !== 'applied' ? String(res.reason || '') : ''),
      ...effortFields,
      ...speedFields,
    }
  }
  return {
    ok: Boolean(res?.ok !== false),
    applied: model
      ? Boolean(res?.model?.ok ?? res?.ok !== false) && (!askedEffort || effortStatus === 'applied')
      : (askedEffort ? effortStatus : speedFields.speedStatus) === 'applied',
    skipped: false,
    unsupported: false,
    rejected: false,
    reason: String(res?.reason || ''),
    requestedProvider: provider,
    requestedModel,
    requestedEffort: effort,
    actualModelId,
    currentEffort,
    contextWindow,
    effortStatus,
    effortReason,
    ...effortFields,
    ...speedFields,
  }
}

function ensureSessionColumn(db, columnName, columnDef) {
  const cols = db.prepare('PRAGMA table_info(sessions)').all()
  if (!cols.some(c => c.name === columnName)) {
    db.exec(`ALTER TABLE sessions ADD COLUMN ${columnName} ${columnDef};`)
  }
}

function ensureRunColumn(db, columnName, columnDef) {
  const cols = db.prepare('PRAGMA table_info(runs)').all()
  if (!cols.some(c => c.name === columnName)) {
    db.exec(`ALTER TABLE runs ADD COLUMN ${columnName} ${columnDef};`)
  }
}

function isSqliteLockError(err) {
  const msg = String(err?.message || err || '')
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
}

function withKernelTx(db, fn, { noWait = false } = {}) {
  // A deferred queue write already waited out busy_timeout. Probe only the writer
  // reservation without waiting again, restoring the connection before any callbacks.
  if (noWait) {
    const { timeout } = db.prepare('PRAGMA busy_timeout').get()
    try { db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE') }
    finally { db.exec(`PRAGMA busy_timeout = ${timeout}`) }
  } else db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw err
  }
}

function toolText(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) || '' } catch { return '' }
}

// 最多看 400 个 UTF-16 单元就能取满前 200 个码点，避免把大参数整个展开为数组。
function toolPreview(value) {
  return Array.from(toolText(value).slice(0, 400)).slice(0, 200).join('')
}

function safeParseJson(raw) {
  if (!raw || typeof raw !== 'string') return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function safeParseModelConfig(raw) {
  const parsed = safeParseJson(raw)
  return parsed && typeof parsed === 'object' ? parsed : null
}

// #612 Kernel messages retention defaults & compaction markers.
export const DEFAULT_MESSAGE_RETENTION_DAYS = 7
export const COMPACTED_TOOL_CALLS_PREFIX = '[{"compacted":true,'
export const COMPACTED_REASONING_PREFIX = '[已按留存策略压缩思考过程'
export const COMPACTED_CONTENT_PREFIX = '\n\n[已按留存策略压缩正文，原 '
export const COMPACTED_CONTENT_SUFFIX_RE = /\n\n\[已按留存策略压缩正文，原 \d+ 字节\]$/
export const TOOL_CALLS_COMPACT_MIN_BYTES = 256
export const REASONING_COMPACT_MIN_BYTES = 512
export const CONTENT_COMPACT_MIN_BYTES = 4096
export const CONTENT_COMPACT_PREVIEW_BYTES = 1024
export const DEFAULT_VACUUM_MIN_FREELIST_BYTES = 4 * 1024 * 1024
export const DEFAULT_FULL_VACUUM_MIN_FREELIST_BYTES = 16 * 1024 * 1024
export const DEFAULT_INCREMENTAL_VACUUM_PAGES = 16384

/** UTF-8 byte-bounded prefix slice that never splits a UTF-16 surrogate pair. */
function sliceUtf8Bytes(text, maxBytes) {
  const s = String(text ?? '')
  if (maxBytes <= 0 || !s) return ''
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  let bytes = 0
  let end = 0
  while (end < s.length) {
    const cp = s.codePointAt(end)
    const step = cp > 0xffff ? 2 : 1
    const charBytes = cp <= 0x7f ? 1 : (cp <= 0x7ff ? 2 : (cp <= 0xffff ? 3 : 4))
    if (bytes + charBytes > maxBytes) break
    bytes += charBytes
    end += step
  }
  return s.slice(0, end)
}

/** Compact a raw messages.tool_calls JSON string into a fixed-size summary array; returns null if already compact. */
export function compactToolCallsJson(rawJson, { minBytes = TOOL_CALLS_COMPACT_MIN_BYTES } = {}) {
  if (typeof rawJson !== 'string' || !rawJson) return null
  if (rawJson.startsWith(COMPACTED_TOOL_CALLS_PREFIX)) return null
  const origBytes = Buffer.byteLength(rawJson, 'utf8')
  if (origBytes <= minBytes) return null
  const parsed = safeParseJson(rawJson)
  let summary
  if (Array.isArray(parsed)) {
    const nameCounts = new Map()
    let failed = 0
    let resultBytes = 0
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const name = String(item.name || item.tool || item.function?.name || 'tool').slice(0, 64)
      nameCounts.set(name, (nameCounts.get(name) || 0) + 1)
      if (item.error) failed += 1
      if (Number.isFinite(Number(item.resultBytes)) && Number(item.resultBytes) > 0) {
        resultBytes += Math.floor(Number(item.resultBytes))
      } else if (item.result !== undefined && item.result !== null) {
        resultBytes += Buffer.byteLength(toolText(item.result), 'utf8')
      }
    }
    const topNames = [...nameCounts.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 8)
      .map(([n]) => n)
    summary = [{
      compacted: true,
      count: parsed.length,
      names: topNames,
      ...(nameCounts.size > topNames.length ? { uniqueNames: nameCounts.size } : {}),
      ...(failed > 0 ? { failed } : {}),
      ...(resultBytes > 0 ? { resultBytes } : {}),
      originalBytes: origBytes,
    }]
  } else {
    summary = [{ compacted: true, count: 0, invalid: true, originalBytes: origBytes }]
  }
  const out = JSON.stringify(summary)
  return Buffer.byteLength(out, 'utf8') < origBytes ? out : null
}

/** Compact an oversized messages.reasoning string; returns null if already compact or under threshold. */
export function compactReasoningText(rawText, { minBytes = REASONING_COMPACT_MIN_BYTES } = {}) {
  if (typeof rawText !== 'string' || !rawText) return null
  if (rawText.startsWith(COMPACTED_REASONING_PREFIX)) return null
  const origBytes = Buffer.byteLength(rawText, 'utf8')
  if (origBytes <= minBytes) return null
  const out = `${COMPACTED_REASONING_PREFIX}，原 ${origBytes} 字节]`
  return Buffer.byteLength(out, 'utf8') < origBytes ? out : null
}

/** Compact an oversized messages.content string to a readable head preview + footer; returns null if under threshold. */
export function compactMessageContent(rawText, { minBytes = CONTENT_COMPACT_MIN_BYTES, previewBytes = CONTENT_COMPACT_PREVIEW_BYTES } = {}) {
  if (typeof rawText !== 'string' || !rawText) return null
  if (COMPACTED_CONTENT_SUFFIX_RE.test(rawText)) return null
  const origBytes = Buffer.byteLength(rawText, 'utf8')
  if (origBytes <= minBytes) return null
  const head = sliceUtf8Bytes(rawText, previewBytes).trimEnd()
  const out = `${head}\n\n[已按留存策略压缩正文，原 ${origBytes} 字节]`
  return Buffer.byteLength(out, 'utf8') < origBytes ? out : null
}

function openStore(dataDir, connection) {
  mkdirSync(dataDir, { recursive: true })
  assertNoPendingRestore(dataDir) // #355
  const db = connection ?? openSupportedDatabase(join(dataDir, 'kernel.sqlite'))
  // #612 New kernel databases start in INCREMENTAL auto_vacuum so future retention passes reclaim pages without full VACUUM.
  try {
    const existingTables = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()
    if (!existingTables) db.exec('PRAGMA auto_vacuum = INCREMENTAL;')
  } catch {}
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`)
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, agent TEXT NOT NULL, cwd TEXT NOT NULL,
      category_id INTEGER, created_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
      model_config_json TEXT,
      model_state_json TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '', reasoning TEXT, tool_calls TEXT, tool_call_id TEXT,
      finish_reason TEXT, timestamp INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL, input TEXT NOT NULL,
      error TEXT, started_at INTEGER, ended_at INTEGER, created_at INTEGER NOT NULL, usage TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_runs_queued ON runs(session_id, created_at) WHERE status = 'queued';
  `)
  ensureSessionColumn(db, 'model_config_json', 'TEXT')
  ensureSessionColumn(db, 'model_state_json', 'TEXT')
  ensureSessionColumn(db, 'project_id', "TEXT NOT NULL DEFAULT ''")
  ensureSessionColumn(db, 'agent_id', "TEXT NOT NULL DEFAULT ''")
  ensureSessionColumn(db, 'session_role', "TEXT NOT NULL DEFAULT ''")
  ensureSessionColumn(db, 'pending_acp_stop', 'TEXT')
  // #130: the ACP session of a Hermes turn whose session/prompt went out and whose own reply has not come back.
  ensureSessionColumn(db, 'inflight_acp_prompt', 'TEXT')
  // #134: persisted per-session cumulative usage cycle baseline (e.g. Hermes gateway session counters).
  ensureSessionColumn(db, 'usage_state_json', 'TEXT')
  // Session permissions are immutable. A different lock requires a new session, even on the same engine.
  ensureSessionColumn(db, 'read_only', 'INTEGER NOT NULL DEFAULT 0')
  // #254 (OPT-5 Slice 1): settlement metadata & stop intent on runs + durable settlement_outbox table.
  ensureRunColumn(db, 'topic_id', "TEXT NOT NULL DEFAULT ''")
  ensureRunColumn(db, 'todo_id', "TEXT NOT NULL DEFAULT ''")
  ensureRunColumn(db, 'stop_intent', 'INTEGER NOT NULL DEFAULT 0')
  ensureRunColumn(db, 'settlement_meta_json', 'TEXT')
  db.exec(`
    CREATE TABLE IF NOT EXISTS settlement_outbox (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      topic_id TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL DEFAULT '',
      terminal_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      applied_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_settlement_outbox_pending
      ON settlement_outbox(created_at ASC) WHERE applied_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_settlement_outbox_session
      ON settlement_outbox(session_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_settlement_outbox_topic
      ON settlement_outbox(topic_id, created_at ASC) WHERE topic_id <> '';
    CREATE INDEX IF NOT EXISTS idx_settlement_outbox_todo
      ON settlement_outbox(todo_id, created_at ASC) WHERE todo_id <> '';
  `)
  return db
}

/**
 * @param {{
 *   dataDir: string,
 *   connection?: import('node:sqlite').DatabaseSync,
 *   adapter?: object|null,
 *   adapters?: Map<string, object>|Record<string, object>|((engine: string) => object|null)|null,
 *   defaultAgent?: string,
 *   log?: object, defaultCwd?: string,
 *   mcpServerName?: string,
 *   emitPluginEvent?: (type: string, data: object) => void,
 *   mcpUrlFor?: (sessionId: string) => string,
 *   onSessionRemoved?: (sessionId: string) => void,
 * }} opts
 */
export function createSessionRuntime({
  dataDir,
  connection,
  adapter = null,
  adapters = null,
  defaultAgent = 'hermes',
  log = console,
  defaultCwd = process.cwd(),
  mcpServerName = 'infinite-code',
  emitPluginEvent = () => {},
  mcpUrlFor = null,
  onSessionRemoved = null,
} = {}) {
  if (!dataDir) throw new Error('createSessionRuntime: dataDir is required')
  if (!adapter && !adapters) throw new Error('createSessionRuntime: adapter or adapters is required')
  const defaultEngine = String(defaultAgent || 'hermes')
  const resolvedMcpServerName = String(mcpServerName || 'infinite-code').trim() || 'infinite-code'
  const stopWatched = new WeakSet() // adapters whose stop records this runtime persists (watchStops)
  const lookupAdapter = engine => {
    const key = String(engine || defaultEngine)
    if (adapters) {
      if (typeof adapters === 'function') return adapters(key) || null
      if (adapters instanceof Map) return adapters.get(key) || null
      if (typeof adapters === 'object') return Object.hasOwn(adapters, key) ? adapters[key] || null : null
      return null
    }
    return adapter
  }
  const resolveAdapter = engine => {
    const target = lookupAdapter(engine)
    watchStops(target)
    return target
  }
  const db = openStore(dataDir, connection)
  // Reconcile orphaned running/queued runs left behind by a prior crash or restart so reused sessions
  // never replay stale pre-crash prompts ahead of new input or report phantom queue_length.
  // #254: if a topic run already recorded a user stop_intent before the crash, emit a durable outbox entry
  // in the same transaction so boot reconciliation preserves the pause intent instead of dropping it.
  const bootReconciledAt = Date.now()
  const { bootInterrupted, bootAbandoned } = withKernelTx(db, () => {
    const stoppingRuns = db.prepare(
      "SELECT id, session_id, topic_id, todo_id, status, settlement_meta_json FROM runs WHERE status IN ('running', 'queued') AND topic_id <> '' AND stop_intent = 1",
    ).all()
    const interrupted = Number(db.prepare(
      "UPDATE runs SET status = 'interrupted', error = COALESCE(NULLIF(error, ''), 'runtime restarted while running'), ended_at = ? WHERE status = 'running'",
    ).run(bootReconciledAt).changes || 0)
    const abandoned = Number(db.prepare(
      "UPDATE runs SET status = 'abandoned', error = COALESCE(NULLIF(error, ''), 'runtime restarted before dispatch'), ended_at = ? WHERE status = 'queued'",
    ).run(bootReconciledAt).changes || 0)
    for (const r of stoppingRuns) {
      const meta = safeParseJson(r.settlement_meta_json) || {}
      const payload = {
        version: 1,
        runId: r.id,
        sessionId: r.session_id,
        topicId: r.topic_id || '',
        todoId: r.todo_id || '',
        outcome: RUN_STATUS.stopped,
        stopIntent: true,
        bootRecoveredStop: true,
        reply: '',
        reasoning: '',
        assistantMessageId: '',
        error: r.status === 'running' ? 'runtime restarted while stopping' : 'runtime restarted before dispatch',
        failure: null,
        model: '',
        effort: '',
        endedAt: bootReconciledAt,
        agentId: String(meta.agentId || ''),
        configId: String(meta.configId || ''),
        executor: meta.executor || null,
        dispatchId: String(meta.dispatchId || ''),
        userMessageId: String(meta.messageId || ''),
        wakeIds: Array.isArray(meta.wakeIds) ? meta.wakeIds : [],
        triedConfigIds: Array.isArray(meta.triedConfigIds) ? meta.triedConfigIds : [],
        previousContext: meta.previousContext || null,
        diagnosing: false,
      }
      db.prepare(`
        INSERT INTO settlement_outbox (run_id, session_id, topic_id, todo_id, terminal_kind, payload_json, created_at, applied_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(run_id) DO NOTHING
      `).run(r.id, r.session_id, r.topic_id || '', r.todo_id || '', RUN_STATUS.stopped, JSON.stringify(payload), bootReconciledAt)
    }
    return { bootInterrupted: interrupted, bootAbandoned: abandoned }
  })
  const reconciledOnBoot = Object.freeze({ interrupted: bootInterrupted, abandoned: bootAbandoned })
  if (bootInterrupted || bootAbandoned) {
    log?.info?.(`[session-runtime] startup reconciliation: interrupted=${bootInterrupted} abandoned=${bootAbandoned}`)
  }
  const listeners = new Map() // sessionId -> Set<fn>
  let shuttingDown = false
  const active = new Map() // sessionId -> { runId, startedAt, promptStartedAt, lastActivityAt, openTools, cancelled, adapter }
  // A session/new response transfers ownership even if this turn never sends its first prompt.
  const ownedSessions = new Map() // sessionId -> adapter responsible for discard
  // #130: a Hermes turn still on record as in flight was never answered before the previous kernel ended (killed or
  // crashed, so not even shutdown() could turn it into a stop). It becomes an unconfirmed stop now, on record, before
  // anything can resume or dispatch; the in-flight record hands its identity over instead of being dropped.
  const crashedTurns = new Set(db.prepare('SELECT id FROM sessions WHERE inflight_acp_prompt IS NOT NULL AND pending_acp_stop IS NULL')
    .all().map(row => row.id))
  db.prepare('UPDATE sessions SET pending_acp_stop = COALESCE(pending_acp_stop, inflight_acp_prompt), inflight_acp_prompt = NULL WHERE inflight_acp_prompt IS NOT NULL').run()
  const restoredStops = new Map(db.prepare('SELECT id, pending_acp_stop FROM sessions WHERE pending_acp_stop IS NOT NULL')
    .all().map(row => [row.id, {
      acpId: row.pending_acp_stop, since: bootReconciledAt, confirmed: Promise.withResolvers(),
      reason: crashedTurns.has(row.id) ? 'kernel-crash' : 'kernel-restart',
    }]))
  const stopSessionIds = new Set() // kernel sessions an adapter reported a stop record for (pendingStopSessions)

  // #130: an unconfirmed stop is a persisted state from the moment the adapter records it (a cancel, a gateway turn
  // still in flight when its process died, shutdown), not from shutdown(): a kernel that dies without shutting down
  // must still restore it. The row mirrors the adapter's records plus the one restored at boot, and is cleared only
  // when those go: the original turn's own reply or the user's acknowledgement (acknowledgeStop). A reconnect, resume,
  // process exit or boot never clears it.
  function watchStops(target) {
    if (!target || typeof target.onStopChange !== 'function' || stopWatched.has(target)) return
    stopWatched.add(target)
    // The result goes back to the adapter: a Hermes turn whose in-flight record did not persist is not sent.
    target.onStopChange(({ sessionId }) => {
      if (!sessionId) return true
      stopSessionIds.add(String(sessionId))
      return syncStopRecord(String(sessionId), target)
    })
  }

  // Both records follow the adapter: pending_acp_stop its stop records (plus the one restored at boot),
  // inflight_acp_prompt its Hermes turns still waiting for their own reply. False when the write failed; a session
  // without a row here is not this runtime's to record (a harness probe keeps its own record in the core).
  function syncStopRecord(sid, target) {
    try {
      const row = db.prepare('SELECT pending_acp_stop, inflight_acp_prompt FROM sessions WHERE id = ?').get(sid)
      if (!row) return true
      const pick = (list, current, fallback = null) => (list.includes(current) ? current : (list[0] || fallback))
      const ids = list => list.filter(s => s.kernelId === sid).map(s => s.acpId).filter(Boolean)
      const current = row.pending_acp_stop ?? null
      const next = pick(ids(target?.unconfirmedGatewayStops?.() || []), current, restoredStops.get(sid)?.acpId || null)
      const inflight = row.inflight_acp_prompt ?? null
      const nextInflight = pick(ids(target?.inflightGatewayPrompts?.() || []), inflight)
      if (next !== current || nextInflight !== inflight) {
        db.prepare('UPDATE sessions SET pending_acp_stop = ?, inflight_acp_prompt = ? WHERE id = ?').run(next, nextInflight, sid)
      }
      return true
    } catch (err) {
      // The database is closed only after this runtime stopped owning its sessions (close()).
      log.warn?.('[runtime] persist stop record failed', { sessionId: sid, error: String(err?.message || err) })
      return false
    }
  }

  // Kernel sessions whose stop is not confirmed yet (still in its grace, held, or restored from the previous kernel).
  // The orchestrator keeps a card's build slot for these even when no in-memory owner is left.
  function pendingStopSessions() {
    const ids = new Set(restoredStops.keys())
    for (const sid of stopSessionIds) {
      if (pendingCancellation(sid)) ids.add(sid)
      else stopSessionIds.delete(sid)
    }
    return [...ids]
  }

  for (const target of adapters instanceof Map ? adapters.values() : (adapters && typeof adapters === 'object' ? Object.values(adapters) : [])) {
    watchStops(target)
  }
  watchStops(adapter)
  const hydratedSessions = new Set() // role, memory and history injected
  const toolsByRun = new Map() // runId -> [{ id, name, input, resultBytes, error }]
  const toolStatus = new WeakMap() // tool entry -> 'running' | 'done' | 'failed' (live snapshot only, never persisted)
  const assistantByRun = new Map() // runId -> string[]
  const reasoningByRun = new Map() // runId -> string[]
  const sessionModelConfigs = new Map() // sessionId -> modelConfig object
  const sessionModelStates = new Map() // sessionId -> last applyModelConfig result
  const sessionUsageStates = new Map() // sessionId -> persisted cumulative usage cycle baseline
  const runModelConfigs = new Map() // runId -> config captured at admission, including the engine default
  const runSettlementMeta = new Map() // runId -> settlement context passed at run() admission
  const pendingKernelCommits = new Map() // runId -> buffered terminal commit; a failed start also fences the queued row
  const pendingQueuedStops = new Map() // sessionId -> Map(runId, stopIntent), fenced until the stop transaction commits
  const pendingStopIntents = new Map() // sessionId -> { runId, topicId, at } buffered while kernel.sqlite is locked
  let lastFlushLockAt = 0
  const waiters = new Map() // runId -> resolve a waiting caller after the terminal write
  let runSequence = 0
  function settleWaiter(runId, status = RUN_STATUS.stopped, { error, usage } = {}) {
    const entry = waiters.get(runId)
    if (!entry) return
    waiters.delete(runId)
    entry.resolve({ status, session_id: entry.sid, run_id: runId, error: error || undefined, usage: usage || null })
  }

  const now = () => Date.now()

  const getSessionRow = id => db.prepare('SELECT * FROM sessions WHERE id = ?').get(String(id)) || null
  const publicSession = row => row && ({
    id: row.id, title: row.title, agent: row.agent, cwd: row.cwd, category_id: row.category_id ?? null,
    is_running: active.has(row.id), created_at: row.created_at, archived: Boolean(row.archived),
  })

  function emitConnect(sessionId, event, extra = {}) {
    for (const fn of listeners.get(String(sessionId)) || []) {
      try { fn({ event, session_id: String(sessionId), ...extra }) } catch (err) { log.warn?.('[runtime] connect listener failed', { error: String(err?.message || err) }) }
    }
  }
  function emitPlugin(type, data) {
    // #48: the business handler is usually async; a sync try/catch alone never sees its rejection.
    const failed = err => log.error?.('[runtime] plugin event failed', { type, error: String(err?.message || err), stack: String(err?.stack || '') })
    try {
      const out = emitPluginEvent(type, data)
      if (out && typeof out.then === 'function') Promise.resolve(out).catch(failed)
    } catch (err) { failed(err) }
  }
  // #48: pump() reads the DB and drives execute(); a throw there (e.g. the DB closed under it) must be logged,
  // not escape as an unhandledRejection.
  function pumpSafe(sessionId) {
    pump(sessionId).catch(err => log.error?.('[runtime] run pump failed', { sessionId: String(sessionId), error: String(err?.message || err), stack: String(err?.stack || '') }))
  }
  function appendMessage(sessionId, msg) {
    const id = String(msg.id || `msg-${randomUUID().slice(0, 12)}`)
    db.prepare(`INSERT INTO messages (id, session_id, role, content, reasoning, tool_calls, tool_call_id, finish_reason, timestamp)
                VALUES (?,?,?,?,?,?,?,?,?)`).run(
      id, String(sessionId), String(msg.role), String(msg.content ?? ''), msg.reasoning ? String(msg.reasoning) : null,
      msg.tool_calls ? JSON.stringify(msg.tool_calls) : null, msg.tool_call_id ? String(msg.tool_call_id) : null,
      msg.finish_reason ? String(msg.finish_reason) : null, Number(msg.timestamp || now()),
    )
    return id
  }

  function sanitizeSettlementMeta(raw) {
    if (!raw || typeof raw !== 'object') return null
    const topicId = String(raw.topicId || '').trim()
    const todoId = String(raw.todoId || '').trim()
    if (!topicId && !todoId) return null
    const stage = String(raw.stage || (todoId && !topicId ? 'build' : 'topic')).trim()
    return {
      stage,
      topicId,
      todoId,
      agentId: String(raw.agentId || ''),
      configId: String(raw.configId || ''),
      executor: raw.executor && typeof raw.executor === 'object' ? { ...raw.executor } : null,
      dispatchId: String(raw.dispatchId || ''),
      messageId: String(raw.messageId || ''),
      wakeIds: Array.isArray(raw.wakeIds) ? [...new Set(raw.wakeIds.map(String).filter(Boolean))] : [],
      triedConfigIds: Array.isArray(raw.triedConfigIds) ? [...new Set(raw.triedConfigIds.map(String).filter(Boolean))] : [],
      previousContext: raw.previousContext && typeof raw.previousContext === 'object' ? raw.previousContext : null,
      ...(raw.withPlan !== undefined ? { withPlan: Boolean(raw.withPlan) } : {}),
      ...(raw.instructions ? { instructions: String(raw.instructions) } : {}),
      ...(raw.targetHeadSha ? { targetHeadSha: String(raw.targetHeadSha) } : {}),
      ...(raw.routing && typeof raw.routing === 'object' ? { routing: raw.routing } : {}),
      ...(raw.handoff && typeof raw.handoff === 'object' ? { handoff: raw.handoff } : {}),
      ...(raw.verdictNudged !== undefined ? { verdictNudged: Boolean(raw.verdictNudged) } : {}),
      ...(raw.priorReviewSummary ? { priorReviewSummary: String(raw.priorReviewSummary) } : {}),
      ...(raw.priorReviewFullChars ? { priorReviewFullChars: Number(raw.priorReviewFullChars) || 0 } : {}),
      ...(raw.priorReviewTruncated !== undefined ? { priorReviewTruncated: Boolean(raw.priorReviewTruncated) } : {}),
    }
  }

  function mapRunRow(row) {
    if (!row) return null
    return {
      id: row.id,
      sessionId: row.session_id,
      status: row.status,
      error: row.error || '',
      startedAt: row.started_at ? Number(row.started_at) : 0,
      endedAt: row.ended_at ? Number(row.ended_at) : 0,
      createdAt: Number(row.created_at || 0),
      usage: safeParseJson(row.usage),
      topicId: row.topic_id || '',
      todoId: row.todo_id || '',
      stopIntent: Boolean(row.stop_intent),
      meta: safeParseJson(row.settlement_meta_json) || null,
    }
  }

  function mapOutboxRow(row, { buffered = false } = {}) {
    if (!row) return null
    const payload = typeof row.payload_json === 'string'
      ? (safeParseJson(row.payload_json) || {})
      : (row.payload && typeof row.payload === 'object' ? row.payload : {})
    return {
      runId: String(row.run_id || row.runId || ''),
      sessionId: String(row.session_id || row.sessionId || ''),
      topicId: String(row.topic_id || row.topicId || ''),
      todoId: String(row.todo_id || row.todoId || ''),
      terminalKind: String(row.terminal_kind || row.terminalKind || ''),
      payload,
      createdAt: Number(row.created_at || row.createdAt || 0),
      appliedAt: row.applied_at === null || row.applied_at === undefined ? null : Number(row.applied_at),
      buffered: Boolean(buffered),
    }
  }

  function buildOutboxPayload(record, { curRun = null, existingPayload = null, messageId = '', finalStatus, stopIntent }) {
    const storedMeta = safeParseJson(curRun?.settlement_meta_json) || {}
    const meta = { ...storedMeta, ...(record.meta || {}) }
    const effectiveTopicId = String(record.topicId || curRun?.topic_id || existingPayload?.topicId || '')
    const effectiveTodoId = String(record.todoId || curRun?.todo_id || existingPayload?.todoId || '')
    const stage = String(meta.stage || existingPayload?.stage || (effectiveTodoId && !effectiveTopicId ? 'build' : 'topic')).trim()
    const prevReply = typeof existingPayload?.reply === 'string' ? existingPayload.reply : ''
    const nextReply = finalStatus === RUN_STATUS.completed
      ? (record.assistantText || prevReply)
      : (prevReply || '')
    const nextReasoning = finalStatus === RUN_STATUS.completed
      ? (record.reasoningText || String(existingPayload?.reasoning || ''))
      : String(existingPayload?.reasoning || '')
    const toolCallsCount = Array.isArray(record.toolCalls) && record.toolCalls.length > 0
      ? record.toolCalls.length
      : Number(existingPayload?.toolCallsCount || 0)
    const stopReason = String(record.stopReason || record.failureInfo?.stopReason || existingPayload?.stopReason || '')
    return {
      version: 1,
      stage,
      runId: record.runId,
      sessionId: record.sessionId,
      topicId: effectiveTopicId,
      todoId: effectiveTodoId,
      outcome: finalStatus,
      stopIntent: Boolean(stopIntent),
      reply: nextReply,
      reasoning: nextReasoning,
      toolCallsCount,
      assistantMessageId: messageId || String(existingPayload?.assistantMessageId || ''),
      error: finalStatus === RUN_STATUS.completed ? '' : String(record.errorText || existingPayload?.error || ''),
      ...(stopReason ? { stopReason } : {}),
      failure: finalStatus === RUN_STATUS.failed
        ? (record.failureInfo
          ? {
              code: String(record.failureInfo.code || ''),
              remedy: String(record.failureInfo.remedy || ''),
              matchedRuleId: String(record.failureInfo.matchedRuleId || ''),
              ...(record.failureInfo.stopReason ? { stopReason: String(record.failureInfo.stopReason) } : {}),
            }
          : (existingPayload?.failure || null))
        : null,
      model: String(record.appliedModelId || existingPayload?.model || ''),
      effort: String(record.appliedEffort || existingPayload?.effort || ''),
      endedAt: Number(record.endedAt || existingPayload?.endedAt || now()),
      agentId: String(meta.agentId || existingPayload?.agentId || ''),
      configId: String(meta.configId || existingPayload?.configId || ''),
      executor: meta.executor || existingPayload?.executor || null,
      dispatchId: String(meta.dispatchId || existingPayload?.dispatchId || ''),
      userMessageId: String(meta.messageId || existingPayload?.userMessageId || ''),
      wakeIds: Array.isArray(meta.wakeIds) && meta.wakeIds.length
        ? meta.wakeIds
        : (Array.isArray(existingPayload?.wakeIds) ? existingPayload.wakeIds : []),
      triedConfigIds: Array.isArray(meta.triedConfigIds) && meta.triedConfigIds.length
        ? meta.triedConfigIds
        : (Array.isArray(existingPayload?.triedConfigIds) ? existingPayload.triedConfigIds : []),
      previousContext: meta.previousContext || existingPayload?.previousContext || null,
      diagnosing: Boolean(record.diagnosing ?? existingPayload?.diagnosing ?? false),
      ...(existingPayload?.diagnosedFailure ? { diagnosedFailure: existingPayload.diagnosedFailure } : {}),
      ...(meta.withPlan !== undefined || existingPayload?.withPlan !== undefined ? { withPlan: Boolean(meta.withPlan ?? existingPayload?.withPlan) } : {}),
      ...(meta.instructions || existingPayload?.instructions ? { instructions: String(meta.instructions || existingPayload?.instructions || '') } : {}),
      ...(meta.targetHeadSha || existingPayload?.targetHeadSha ? { targetHeadSha: String(meta.targetHeadSha || existingPayload?.targetHeadSha || '') } : {}),
      ...(meta.routing || existingPayload?.routing ? { routing: meta.routing || existingPayload?.routing } : {}),
      ...(meta.handoff || existingPayload?.handoff ? { handoff: meta.handoff || existingPayload?.handoff } : {}),
      ...(meta.verdictNudged !== undefined || existingPayload?.verdictNudged !== undefined ? { verdictNudged: Boolean(meta.verdictNudged ?? existingPayload?.verdictNudged) } : {}),
      ...(meta.priorReviewSummary || existingPayload?.priorReviewSummary ? { priorReviewSummary: String(meta.priorReviewSummary || existingPayload?.priorReviewSummary || '') } : {}),
      ...(meta.priorReviewFullChars || existingPayload?.priorReviewFullChars ? { priorReviewFullChars: Number(meta.priorReviewFullChars || existingPayload?.priorReviewFullChars || 0) } : {}),
      ...(meta.priorReviewTruncated !== undefined || existingPayload?.priorReviewTruncated !== undefined ? { priorReviewTruncated: Boolean(meta.priorReviewTruncated ?? existingPayload?.priorReviewTruncated) } : {}),
    }
  }

  // Single-transaction commit in kernel.sqlite: assistant message + runs terminal row + settlement_outbox.
  function commitTerminalInKernelTx(record) {
    return withKernelTx(db, () => {
      const curRun = db.prepare(
        'SELECT id, session_id, status, topic_id, todo_id, stop_intent, settlement_meta_json FROM runs WHERE id = ?',
      ).get(String(record.runId))
      const existingOutbox = db.prepare(
        'SELECT run_id, session_id, topic_id, todo_id, terminal_kind, payload_json, created_at, applied_at FROM settlement_outbox WHERE run_id = ?',
      ).get(String(record.runId))
      const existingPayload = safeParseJson(existingOutbox?.payload_json) || null

      let messageId = record.assistantMessageId || ''
      if (record.hasAssistantOutput && !messageId) {
        messageId = appendMessage(record.sessionId, {
          role: 'assistant',
          content: record.assistantText,
          reasoning: record.reasoningText || undefined,
          tool_calls: record.toolCalls.length ? record.toolCalls : undefined,
          finish_reason: record.outcome === RUN_STATUS.completed ? 'stop' : record.outcome === RUN_STATUS.stopped ? 'cancelled' : 'error',
          timestamp: record.endedAt,
        })
      }

      const pendingStop = pendingStopIntents.get(record.sessionId)
      const matchesPendingStop = Boolean(pendingStop && (!pendingStop.runId || pendingStop.runId === record.runId))
      const stopIntent = Boolean(
        record.stopIntent
        || matchesPendingStop
        || Number(curRun?.stop_intent || 0) === 1
        || existingPayload?.stopIntent,
      )
      // Never downgrade an already-committed completed run to failed/stopped.
      const finalStatus = (curRun?.status === RUN_STATUS.completed || existingOutbox?.terminal_kind === RUN_STATUS.completed)
        ? RUN_STATUS.completed
        : record.outcome
      const effectiveTopicId = String(record.topicId || curRun?.topic_id || existingOutbox?.topic_id || '')
      const effectiveTodoId = String(record.todoId || curRun?.todo_id || existingOutbox?.todo_id || '')

      db.prepare(`
        UPDATE runs
        SET status = ?, error = COALESCE(?, error), ended_at = COALESCE(?, ended_at),
            usage = COALESCE(?, usage), stop_intent = CASE WHEN ? = 1 THEN 1 ELSE stop_intent END
        WHERE id = ?
      `).run(
        finalStatus,
        finalStatus === RUN_STATUS.completed ? null : (record.errorText || null),
        record.endedAt,
        record.usage ? JSON.stringify(record.usage) : null,
        stopIntent ? 1 : 0,
        String(record.runId),
      )

      let outboxEntry = null
      const skipShutdownOutbox = Boolean(record.shutdownCancel && finalStatus === RUN_STATUS.stopped && !stopIntent && !existingOutbox)
      if ((effectiveTopicId || effectiveTodoId) && !skipShutdownOutbox) {
        const payload = buildOutboxPayload(record, { curRun, existingPayload, messageId, finalStatus, stopIntent })
        const payloadJson = JSON.stringify(payload)
        if (existingOutbox) {
          db.prepare(`
            UPDATE settlement_outbox
            SET topic_id = COALESCE(NULLIF(?, ''), topic_id),
                todo_id = COALESCE(NULLIF(?, ''), todo_id),
                terminal_kind = ?,
                payload_json = ?
            WHERE run_id = ?
          `).run(effectiveTopicId, effectiveTodoId, finalStatus, payloadJson, String(record.runId))
        } else {
          db.prepare(`
            INSERT INTO settlement_outbox (run_id, session_id, topic_id, todo_id, terminal_kind, payload_json, created_at, applied_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
          `).run(String(record.runId), String(record.sessionId), effectiveTopicId, effectiveTodoId, finalStatus, payloadJson, record.endedAt)
        }
        outboxEntry = mapOutboxRow(db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(String(record.runId)))
      }

      return { messageId, finalStatus, stopIntent, outboxEntry, matchesPendingStop }
    }, { noWait: record.queueWrite })
  }

  // #256 (OPT-5 Slice 2): Single-transaction commit in kernel.sqlite for non-run task card terminals (e.g. merge).
  function commitExternalOutboxInKernelTx(record) {
    return withKernelTx(db, () => {
      const rid = String(record.runId || '').trim()
      const sid = String(record.sessionId || '')
      const tid = String(record.topicId || '')
      const tdId = String(record.todoId || '')
      const kind = String(record.terminalKind || '').trim()
      const createdAt = Number(record.endedAt || now())
      const existing = db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(rid)
      if (existing) {
        // Never downgrade a committed merge/complete success or reopen an already-applied entry.
        if (existing.applied_at !== null && existing.applied_at !== undefined) {
          return { outboxEntry: mapOutboxRow(existing), alreadyExists: true }
        }
        if (existing.terminal_kind === 'merge_completed' || existing.terminal_kind === 'complete_completed') {
          return { outboxEntry: mapOutboxRow(existing), alreadyExists: true }
        }
        const mergedPayload = { ...(safeParseJson(existing.payload_json) || {}), ...(record.payload || {}) }
        db.prepare(`
          UPDATE settlement_outbox
          SET session_id = COALESCE(NULLIF(?, ''), session_id),
              topic_id = COALESCE(NULLIF(?, ''), topic_id),
              todo_id = COALESCE(NULLIF(?, ''), todo_id),
              terminal_kind = ?,
              payload_json = ?
          WHERE run_id = ?
        `).run(sid, tid, tdId, kind, JSON.stringify(mergedPayload), rid)
        return { outboxEntry: mapOutboxRow(db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(rid)), alreadyExists: true }
      }
      db.prepare(`
        INSERT INTO settlement_outbox (run_id, session_id, topic_id, todo_id, terminal_kind, payload_json, created_at, applied_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(rid, sid, tid, tdId, kind, JSON.stringify(record.payload || {}), createdAt)
      return { outboxEntry: mapOutboxRow(db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(rid)), alreadyExists: false }
    })
  }

  function commitExternalOutbox({ runId, sessionId = '', topicId = '', todoId = '', terminalKind, payload = {}, createdAt = now() } = {}) {
    const rid = String(runId || '').trim()
    const tid = String(topicId || '').trim()
    const tdId = String(todoId || '').trim()
    const kind = String(terminalKind || '').trim()
    if (!rid || !kind || (!tid && !tdId)) {
      throw new Error('commitExternalOutbox requires runId, terminalKind, and topicId or todoId')
    }
    const record = {
      external: true,
      runId: rid,
      sessionId: String(sessionId || ''),
      topicId: tid,
      todoId: tdId,
      terminalKind: kind,
      payload: payload && typeof payload === 'object' ? { ...payload } : {},
      endedAt: Number(createdAt || now()),
    }
    try {
      const res = commitExternalOutboxInKernelTx(record)
      pendingKernelCommits.delete(rid)
      return { committed: true, buffered: false, outboxEntry: res.outboxEntry, alreadyExists: res.alreadyExists }
    } catch (err) {
      if (isSqliteLockError(err)) {
        pendingKernelCommits.set(rid, record)
        log.warn?.('[runtime] external outbox commit deferred (locked)', {
          runId: rid, todoId: tdId, terminalKind: kind, error: String(err?.message || err),
        })
        return {
          committed: false,
          buffered: true,
          deferred: true,
          outboxEntry: bufferedToOutboxEntry(record),
          error: String(err?.message || err),
        }
      }
      throw err
    }
  }

  function persistStopIntentInKernel({ runId = '', sessionId = '', topicId = '' } = {}) {
    const sid = String(sessionId || '')
    const rid = String(runId || '')
    const tid = String(topicId || '')
    if (!sid && !rid) return false
    return withKernelTx(db, () => {
      const targetRun = rid
        ? db.prepare('SELECT * FROM runs WHERE id = ?').get(rid)
        : db.prepare('SELECT * FROM runs WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(sid)
      if (!targetRun) return false
      db.prepare('UPDATE runs SET stop_intent = 1 WHERE id = ?').run(targetRun.id)
      const effectiveTopicId = tid || targetRun.topic_id || ''
      const existingOutbox = db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(targetRun.id)
      if (existingOutbox) {
        const payload = safeParseJson(existingOutbox.payload_json) || {}
        if (!payload.stopIntent) {
          payload.stopIntent = true
          // If the run had already been applied without stopIntent, reopen applied_at=NULL only if caller needs replay;
          // keep applied_at null if not yet applied so consumer enforces queue pause atomically.
          db.prepare('UPDATE settlement_outbox SET payload_json = ? WHERE run_id = ?')
            .run(JSON.stringify(payload), targetRun.id)
        }
      } else if (effectiveTopicId && targetRun.status !== RUN_STATUS.running && targetRun.status !== RUN_STATUS.queued) {
        const meta = safeParseJson(targetRun.settlement_meta_json) || {}
        const terminalKind = targetRun.status === RUN_STATUS.completed ? RUN_STATUS.completed : RUN_STATUS.stopped
        const payload = {
          version: 1,
          runId: targetRun.id,
          sessionId: targetRun.session_id,
          topicId: effectiveTopicId,
          todoId: targetRun.todo_id || '',
          outcome: terminalKind,
          stopIntent: true,
          reply: '',
          reasoning: '',
          assistantMessageId: '',
          error: targetRun.error || '',
          failure: null,
          model: '',
          effort: '',
          endedAt: Number(targetRun.ended_at || now()),
          agentId: String(meta.agentId || ''),
          configId: String(meta.configId || ''),
          executor: meta.executor || null,
          dispatchId: String(meta.dispatchId || ''),
          userMessageId: String(meta.messageId || ''),
          wakeIds: Array.isArray(meta.wakeIds) ? meta.wakeIds : [],
          triedConfigIds: Array.isArray(meta.triedConfigIds) ? meta.triedConfigIds : [],
          previousContext: meta.previousContext || null,
          diagnosing: false,
        }
        db.prepare(`
          INSERT INTO settlement_outbox (run_id, session_id, topic_id, todo_id, terminal_kind, payload_json, created_at, applied_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(run_id) DO NOTHING
        `).run(targetRun.id, targetRun.session_id, effectiveTopicId, targetRun.todo_id || '', terminalKind, JSON.stringify(payload), now())
      }
      return true
    })
  }

  // A failed start still looks queued on disk, just like a stop that could not
  // commit. Retry only the writes, never the prompt. After the bounded retries,
  // the fences stay in place for the next pump, stop or normal outbox flush.
  let queueRetryTimer = null
  function hasQueueWrites(sid) {
    if (sid ? pendingQueuedStops.has(sid) : pendingQueuedStops.size) return true
    for (const record of pendingKernelCommits.values()) {
      if (record.queueWrite && (!sid || record.sessionId === sid)) return true
    }
    return false
  }

  function scheduleQueueRetry(attempt = 0) {
    if (queueRetryTimer || attempt >= 6) return
    queueRetryTimer = setTimeout(() => {
      queueRetryTimer = null
      flushPendingCommits({ queueOnly: true })
      if (hasQueueWrites()) scheduleQueueRetry(attempt + 1)
    }, 25 * 2 ** attempt)
  }

  function resumeQueue(sid) {
    if (!shuttingDown && !active.has(sid) && !hasQueueWrites(sid) && countQueued(sid)) setImmediate(() => pumpSafe(sid))
  }

  function flushPendingCommits({ force = true, queueOnly = false } = {}) {
    const remaining = () => pendingKernelCommits.size + pendingStopIntents.size + pendingQueuedStops.size
    if (!remaining()) {
      return { flushed: 0, remaining: 0 }
    }
    if (!force && lastFlushLockAt && (now() - lastFlushLockAt) < 100) {
      return { flushed: 0, remaining: remaining() }
    }
    let flushed = 0
    let hitLock = false
    for (const [rid, record] of [...pendingKernelCommits.entries()]) {
      if (queueOnly && !record.queueWrite) continue
      try {
        if (record.external) {
          commitExternalOutboxInKernelTx(record)
        } else {
          const res = commitTerminalInKernelTx(record)
          if (res?.messageId) record.assistantMessageId = res.messageId
          if (res?.matchesPendingStop) pendingStopIntents.delete(record.sessionId)
        }
        pendingKernelCommits.delete(rid)
        flushed += 1
        if (record.queueWrite) resumeQueue(record.sessionId)
      } catch (err) {
        if (isSqliteLockError(err)) {
          lastFlushLockAt = now()
          hitLock = true
          break
        }
        if (record.queueWrite) {
          log.warn?.('[runtime] queue terminal still awaiting commit', { runId: rid, error: String(err?.message || err) })
          continue
        }
        log.warn?.('[runtime] deferred kernel commit dropped on non-lock error', { runId: rid, error: String(err?.message || err) })
        pendingKernelCommits.delete(rid)
      }
    }
    if (!hitLock) {
      for (const sid of [...pendingQueuedStops.keys()]) {
        try {
          flushed += commitQueuedStops(sid, { noWait: true })
          resumeQueue(sid)
        } catch (err) {
          if (isSqliteLockError(err)) {
            lastFlushLockAt = now()
            hitLock = true
            break
          }
          log.warn?.('[runtime] queued stop still awaiting commit', { sessionId: sid, error: String(err?.message || err) })
        }
      }
    }
    if (!hitLock && !queueOnly) {
      for (const [sid, intent] of [...pendingStopIntents.entries()]) {
        // Do not delete an active run's in-memory stopIntent until it is persisted on runs/outbox.
        try {
          if (persistStopIntentInKernel(intent)) {
            pendingStopIntents.delete(sid)
            flushed += 1
          }
        } catch (err) {
          if (isSqliteLockError(err)) {
            lastFlushLockAt = now()
            break
          }
          pendingStopIntents.delete(sid)
        }
      }
    }
    if (!hitLock && flushed > 0) lastFlushLockAt = 0
    return { flushed, remaining: remaining() }
  }

  function safeGetRun(runId) {
    const rid = String(runId || '')
    if (!rid) return null
    const buffered = pendingKernelCommits.get(rid)
    let row = null
    try {
      row = mapRunRow(db.prepare('SELECT * FROM runs WHERE id = ?').get(rid))
    } catch {}
    if (!buffered) return row
    const pendingStop = pendingStopIntents.get(buffered.sessionId)
    const stopIntent = Boolean(buffered.stopIntent || row?.stopIntent || (pendingStop && (!pendingStop.runId || pendingStop.runId === rid)))
    const finalStatus = row?.status === RUN_STATUS.completed ? RUN_STATUS.completed : buffered.outcome
    return {
      id: rid,
      sessionId: buffered.sessionId,
      status: finalStatus,
      error: finalStatus === RUN_STATUS.completed ? '' : (buffered.errorText || row?.error || ''),
      startedAt: row?.startedAt || 0,
      endedAt: buffered.endedAt || row?.endedAt || 0,
      createdAt: row?.createdAt || buffered.endedAt || 0,
      usage: buffered.usage || row?.usage || null,
      topicId: buffered.topicId || row?.topicId || '',
      todoId: buffered.todoId || row?.todoId || '',
      stopIntent,
      meta: buffered.meta || row?.meta || null,
    }
  }

  function getRun(runId) {
    try { flushPendingCommits({ force: false }) } catch {}
    return safeGetRun(runId)
  }

  // Only unfinished queue handoffs need this lookup. A read failure must never mean "not accepted".
  function findTopicRunByMessageId(topicId, messageId) {
    if (!topicId || !messageId) return null
    const row = db.prepare(`SELECT id, status FROM runs WHERE topic_id = ? AND todo_id = ''
      AND CASE WHEN json_valid(settlement_meta_json) THEN json_extract(settlement_meta_json, '$.messageId') END = ?
      ORDER BY rowid DESC LIMIT 1`).get(topicId, messageId)
    return row || null
  }

  function bufferedToOutboxEntry(record) {
    if (!record || (!record.topicId && !record.todoId)) return null
    if (record.external) {
      return mapOutboxRow({
        run_id: record.runId,
        session_id: record.sessionId || '',
        topic_id: record.topicId || '',
        todo_id: record.todoId || '',
        terminal_kind: record.terminalKind,
        payload: record.payload || {},
        created_at: record.endedAt,
        applied_at: null,
      }, { buffered: true })
    }
    const pendingStop = pendingStopIntents.get(record.sessionId)
    const stopIntent = Boolean(record.stopIntent || (pendingStop && (!pendingStop.runId || pendingStop.runId === record.runId)))
    const payload = buildOutboxPayload(record, { messageId: record.assistantMessageId || '', finalStatus: record.outcome, stopIntent })
    return mapOutboxRow({
      run_id: record.runId,
      session_id: record.sessionId,
      topic_id: record.topicId || '',
      todo_id: record.todoId || '',
      terminal_kind: record.outcome,
      payload,
      created_at: record.endedAt,
      applied_at: null,
    }, { buffered: true })
  }

  function getOutboxEntry(runId) {
    const rid = String(runId || '')
    if (!rid) return null
    try { flushPendingCommits({ force: false }) } catch {}
    const buffered = pendingKernelCommits.get(rid)
    if (buffered) return bufferedToOutboxEntry(buffered)
    try {
      return mapOutboxRow(db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(rid))
    } catch {
      return null
    }
  }

  function listPendingOutbox({ topicId = '', todoId = '', sessionId = '' } = {}) {
    try { flushPendingCommits({ force: false }) } catch {}
    const tid = String(topicId || '')
    const tdId = String(todoId || '')
    const sid = String(sessionId || '')
    const byId = new Map()
    try {
      const clauses = ['applied_at IS NULL']
      const params = []
      if (tid) { clauses.push('topic_id = ?'); params.push(tid) }
      if (tdId) { clauses.push('todo_id = ?'); params.push(tdId) }
      if (sid) { clauses.push('session_id = ?'); params.push(sid) }
      const rows = db.prepare(`SELECT * FROM settlement_outbox WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`).all(...params)
      for (const r of rows) {
        const entry = mapOutboxRow(r)
        if (entry) byId.set(entry.runId, entry)
      }
    } catch {}
    for (const [rid, record] of pendingKernelCommits.entries()) {
      if (tid && record.topicId !== tid) continue
      if (tdId && record.todoId !== tdId) continue
      if (sid && record.sessionId !== sid) continue
      const entry = bufferedToOutboxEntry(record)
      if (entry) byId.set(rid, entry)
    }
    return [...byId.values()].sort((a, b) => (a.createdAt - b.createdAt) || a.runId.localeCompare(b.runId))
  }

  function hasPendingOutboxForRun(runId) {
    const rid = String(runId || '')
    if (!rid) return false
    if (pendingKernelCommits.has(rid)) {
      const rec = pendingKernelCommits.get(rid)
      return Boolean(rec?.topicId || rec?.todoId)
    }
    try {
      return Boolean(db.prepare('SELECT 1 FROM settlement_outbox WHERE run_id = ? AND applied_at IS NULL LIMIT 1').get(rid))
    } catch {
      return false
    }
  }

  function hasPendingOutboxForSession(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return false
    for (const rec of pendingKernelCommits.values()) {
      if (rec.sessionId === sid && (rec.topicId || rec.todoId)) return true
    }
    try {
      return Boolean(db.prepare('SELECT 1 FROM settlement_outbox WHERE session_id = ? AND applied_at IS NULL LIMIT 1').get(sid))
    } catch {
      return false
    }
  }

  function hasPendingOutboxForTodo(todoId) {
    const tdId = String(todoId || '')
    if (!tdId) return false
    for (const rec of pendingKernelCommits.values()) {
      if (rec.todoId === tdId && !rec.topicId) return true
    }
    try {
      return Boolean(db.prepare("SELECT 1 FROM settlement_outbox WHERE todo_id = ? AND topic_id = '' AND applied_at IS NULL LIMIT 1").get(tdId))
    } catch {
      return false
    }
  }

  function getLatestRunForSession(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return null
    try { flushPendingCommits({ force: false }) } catch {}
    let latestBuffered = null
    for (const rec of pendingKernelCommits.values()) {
      if (rec.external || rec.sessionId !== sid) continue
      if (!latestBuffered || Number(rec.endedAt || 0) >= Number(latestBuffered.endedAt || 0)) latestBuffered = rec
    }
    let row = null
    try {
      row = mapRunRow(db.prepare('SELECT * FROM runs WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(sid))
    } catch {}
    if (latestBuffered && (!row || row.id === latestBuffered.runId || Number(latestBuffered.endedAt || 0) >= Number(row.createdAt || 0))) {
      return safeGetRun(latestBuffered.runId) || row
    }
    return row
  }

  function removeTodoOutbox(todoId) {
    const tdId = String(todoId || '').trim()
    if (!tdId) return 0
    for (const [rid, rec] of [...pendingKernelCommits.entries()]) {
      if (rec.todoId === tdId && !rec.topicId) pendingKernelCommits.delete(rid)
    }
    try {
      const res = db.prepare("DELETE FROM settlement_outbox WHERE todo_id = ? AND topic_id = ''").run(tdId)
      return Number(res.changes || 0)
    } catch {
      return 0
    }
  }

  // #439 Daily retention, driven by createDailyMaintenance (src/core/entry-loops.mjs). Unlike the accessors above, these
  // three let every error through: the receipts of the other database may only go once this side is known to be done.

  // A started run has its prompt twice: here, read once at the start, and as the user message of its session. The copy
  // here goes, but only if that message is really there. A run cancelled in the queue has none and keeps its text.
  // The length check spares reading every long message of a long session (octet_length only looks at the row header).
  function clearOldRunInputs({ olderThanMs, now: at = now(), batchLimit } = {}) {
    return runInBatches(db.prepare(`
      UPDATE runs SET input = '' WHERE rowid IN (
        SELECT r.rowid FROM runs r
        WHERE r.status IN ('completed', 'failed', 'stopped') AND r.ended_at > 0 AND r.ended_at < ? AND r.input <> ''
          AND EXISTS (
            SELECT 1 FROM messages m WHERE m.session_id = r.session_id AND m.role = 'user'
              AND octet_length(m.content) = octet_length(r.input) AND m.content = r.input)
        LIMIT ?)
    `), [at - olderThanMs], batchLimit)
  }

  // The latest run of a session keeps its row however old it is: «stop» on an idle topic falls back to that run
  // (persistStopIntentInKernel, same order) and would write a new, unapplied row if it found none.
  function pruneAppliedOutbox({ olderThanMs, now: at = now(), batchLimit } = {}) {
    return runInBatches(db.prepare(`
      DELETE FROM settlement_outbox WHERE rowid IN (
        SELECT rowid FROM settlement_outbox
        WHERE applied_at IS NOT NULL AND applied_at < ?
          AND run_id NOT IN (SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS n FROM runs
          ) WHERE n = 1)
        LIMIT ?)
    `), [at - olderThanMs], batchLimit)
  }

  function listOutboxRunIds() {
    const ids = []
    for (const row of iterateRows(db.prepare('SELECT run_id FROM settlement_outbox'))) ids.push(row.run_id)
    return ids
  }

  // #612 Compact oversized fields (tool_calls / reasoning / large content) in messages of demonstrably terminal
  // sessions older than `olderThanMs`. Positive terminal evidence is required: a session is eligible ONLY when its id
  // is explicitly listed in `terminalSessionIds` (done/closed card or archived topic) OR `sessions.archived = 1`.
  // Unarchived custom/standalone/unreferenced sessions are preserved by default (fail-closed), and any session in
  // `protectedSessionIds`, in-memory `active`/`pendingKernelCommits`, with queued/running runs, pending outbox rows,
  // or unconfirmed ACP stops is strictly skipped. User prompts are never compacted while a run of the same session
  // still holds a non-empty `runs.input` (preserves #439 clearOldRunInputs matching).
  function compactOldMessages({
    olderThanMs,
    now: at = now(),
    terminalSessionIds,
    protectedSessionIds,
    batchLimit = 500,
    maxBatches = 20,
    minToolCallsBytes = TOOL_CALLS_COMPACT_MIN_BYTES,
    minReasoningBytes = REASONING_COMPACT_MIN_BYTES,
    minContentBytes = CONTENT_COMPACT_MIN_BYTES,
    previewBytes = CONTENT_COMPACT_PREVIEW_BYTES,
  } = {}) {
    if (!Array.isArray(terminalSessionIds)) {
      throw new TypeError('compactOldMessages: terminalSessionIds must be an array')
    }
    if (!Array.isArray(protectedSessionIds)) {
      throw new TypeError('compactOldMessages: protectedSessionIds must be an array')
    }
    const empty = { compacted: 0, toolCallsCompacted: 0, reasoningCompacted: 0, contentCompacted: 0, bytesFreed: 0 }
    if (!Number.isFinite(olderThanMs) || olderThanMs <= 0) return empty
    const cutoff = at - olderThanMs
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(Number(batchLimit) || 500)))
    const safeMaxBatches = Math.max(1, Math.min(100, Math.floor(Number(maxBatches) || 20)))
    const protectedSet = new Set(protectedSessionIds.map(String).filter(Boolean))
    for (const sid of active.keys()) protectedSet.add(String(sid))
    for (const rec of pendingKernelCommits.values()) {
      if (rec?.sessionId) protectedSet.add(String(rec.sessionId))
    }
    const terminalSet = new Set()
    for (const sid of terminalSessionIds) {
      const id = String(sid || '')
      if (id && !protectedSet.has(id)) terminalSet.add(id)
    }
    const terminalJson = JSON.stringify([...terminalSet])
    const protectedJson = JSON.stringify([...protectedSet])
    const selectBatch = db.prepare(`
      SELECT m.seq, m.session_id, m.role, m.content, m.reasoning, m.tool_calls,
        CASE
          WHEN m.role <> 'user'
            OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = m.session_id AND r.input <> '')
          THEN 1 ELSE 0
        END AS can_compact_content
      FROM messages m
      WHERE m.seq > ?
        AND m.timestamp > 0 AND m.timestamp < ?
        AND (
          m.session_id IN (SELECT value FROM json_each(?))
          OR EXISTS (SELECT 1 FROM sessions s WHERE s.id = m.session_id AND s.archived = 1)
        )
        AND m.session_id NOT IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (
          SELECT 1 FROM runs r WHERE r.session_id = m.session_id AND r.status IN ('running', 'queued')
        )
        AND NOT EXISTS (
          SELECT 1 FROM settlement_outbox o WHERE o.session_id = m.session_id AND o.applied_at IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM sessions s WHERE s.id = m.session_id
            AND (s.pending_acp_stop IS NOT NULL OR s.inflight_acp_prompt IS NOT NULL)
        )
        AND (
          (m.tool_calls IS NOT NULL AND octet_length(m.tool_calls) > ? AND substr(m.tool_calls, 1, ?) <> ?)
          OR (m.reasoning IS NOT NULL AND octet_length(m.reasoning) > ? AND substr(m.reasoning, 1, ?) <> ?)
          OR (
            octet_length(m.content) > ?
            AND instr(substr(m.content, -64), ?) = 0
            AND (
              m.role <> 'user'
              OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = m.session_id AND r.input <> '')
            )
          )
        )
      ORDER BY m.seq ASC
      LIMIT ?
    `)
    const updateMsg = db.prepare('UPDATE messages SET content = ?, reasoning = ?, tool_calls = ? WHERE seq = ?')
    let lastSeq = 0
    let compacted = 0
    let toolCallsCompacted = 0
    let reasoningCompacted = 0
    let contentCompacted = 0
    let bytesFreed = 0

    for (let batch = 0; batch < safeMaxBatches; batch += 1) {
      const rows = selectBatch.all(
        lastSeq,
        cutoff,
        terminalJson,
        protectedJson,
        minToolCallsBytes,
        COMPACTED_TOOL_CALLS_PREFIX.length,
        COMPACTED_TOOL_CALLS_PREFIX,
        minReasoningBytes,
        COMPACTED_REASONING_PREFIX.length,
        COMPACTED_REASONING_PREFIX,
        minContentBytes,
        COMPACTED_CONTENT_PREFIX,
        safeLimit,
      )
      if (!rows.length) break
      lastSeq = Number(rows[rows.length - 1].seq)
      const updates = []
      for (const row of rows) {
        let nextToolCalls = row.tool_calls
        let nextReasoning = row.reasoning
        let nextContent = row.content
        let changed = false
        let rowSaved = 0

        const compactedTools = compactToolCallsJson(row.tool_calls, { minBytes: minToolCallsBytes })
        if (compactedTools !== null) {
          rowSaved += Buffer.byteLength(row.tool_calls, 'utf8') - Buffer.byteLength(compactedTools, 'utf8')
          nextToolCalls = compactedTools
          toolCallsCompacted += 1
          changed = true
        }
        const compactedReason = compactReasoningText(row.reasoning, { minBytes: minReasoningBytes })
        if (compactedReason !== null) {
          rowSaved += Buffer.byteLength(row.reasoning, 'utf8') - Buffer.byteLength(compactedReason, 'utf8')
          nextReasoning = compactedReason
          reasoningCompacted += 1
          changed = true
        }
        const compactedBody = Number(row.can_compact_content) === 1
          ? compactMessageContent(row.content, { minBytes: minContentBytes, previewBytes })
          : null
        if (compactedBody !== null) {
          rowSaved += Buffer.byteLength(row.content, 'utf8') - Buffer.byteLength(compactedBody, 'utf8')
          nextContent = compactedBody
          contentCompacted += 1
          changed = true
        }
        if (changed) {
          updates.push([nextContent, nextReasoning, nextToolCalls, row.seq])
          bytesFreed += rowSaved
        }
      }
      if (updates.length) {
        withKernelTx(db, () => {
          for (const params of updates) updateMsg.run(...params)
        })
        compacted += updates.length
      }
      if (rows.length < safeLimit) break
    }
    return { compacted, toolCallsCompacted, reasoningCompacted, contentCompacted, bytesFreed }
  }

  // #612 Reclaim freed SQLite pages in kernel.sqlite.
  //   • auto_vacuum = 2 (INCREMENTAL): bounded `PRAGMA incremental_vacuum(N)` without rewriting the whole DB.
  //   • legacy auto_vacuum = 0 (NONE): when idle, freelist is large, and free disk space is sufficient, runs a one-time
  //     `PRAGMA auto_vacuum = INCREMENTAL; VACUUM;` upgrade so every future pass stays incremental.
  //   • mode = 'off' disables reclamation completely; 'incremental' never runs a full VACUUM.
  function reclaimSpace({
    mode = 'auto',
    minFreelistBytes = DEFAULT_VACUUM_MIN_FREELIST_BYTES,
    fullVacuumMinFreelistBytes = DEFAULT_FULL_VACUUM_MIN_FREELIST_BYTES,
    maxIncrementalPages = DEFAULT_INCREMENTAL_VACUUM_PAGES,
    minFreelistRatio = 0.25,
  } = {}) {
    const resolvedMode = String(mode || 'auto').toLowerCase()
    if (resolvedMode === 'off') {
      return { mode: 'off', pagesReclaimed: 0, bytesReclaimed: 0, autoVacuum: null, skipped: 'off' }
    }
    const readPragma = name => Number(Object.values(db.prepare(`PRAGMA ${name}`).get() || {})[0] || 0)
    const autoVacuum = readPragma('auto_vacuum')
    const pageSize = readPragma('page_size') || 4096
    const pageCountBefore = readPragma('page_count')
    const freelistBefore = readPragma('freelist_count')
    const freelistBytes = freelistBefore * pageSize
    if (freelistBefore <= 0 || freelistBytes < minFreelistBytes) {
      return {
        mode: 'none',
        pagesReclaimed: 0,
        bytesReclaimed: 0,
        autoVacuum,
        freelistBefore,
        freelistAfter: freelistBefore,
        freelistBytes,
        skipped: 'below-threshold',
      }
    }
    if (autoVacuum === 2 && resolvedMode !== 'full') {
      const budget = Math.max(1, Math.floor(Number(maxIncrementalPages) || DEFAULT_INCREMENTAL_VACUUM_PAGES))
      db.exec(`PRAGMA incremental_vacuum(${budget});`)
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE);') } catch {}
      const pageCountAfter = readPragma('page_count')
      const freelistAfter = readPragma('freelist_count')
      const pagesReclaimed = Math.max(0, pageCountBefore - pageCountAfter)
      return {
        mode: 'incremental',
        pagesReclaimed,
        bytesReclaimed: pagesReclaimed * pageSize,
        autoVacuum: 2,
        freelistBefore,
        freelistAfter,
      }
    }
    if (resolvedMode === 'incremental') {
      return {
        mode: 'incremental',
        pagesReclaimed: 0,
        bytesReclaimed: 0,
        autoVacuum,
        freelistBefore,
        freelistAfter: freelistBefore,
        freelistBytes,
        skipped: 'auto-vacuum-disabled',
      }
    }
    // Legacy auto_vacuum=0 upgrade (or explicit 'full'): require idle runtime, significant reclaimable space, and disk headroom.
    if (active.size > 0 || pendingKernelCommits.size > 0) {
      return {
        mode: 'vacuum-upgrade',
        pagesReclaimed: 0,
        bytesReclaimed: 0,
        autoVacuum,
        freelistBefore,
        freelistAfter: freelistBefore,
        skipped: 'active-runs',
      }
    }
    const ratio = pageCountBefore > 0 ? freelistBefore / pageCountBefore : 0
    if (resolvedMode === 'auto' && freelistBytes < fullVacuumMinFreelistBytes && ratio < minFreelistRatio) {
      return {
        mode: 'vacuum-upgrade',
        pagesReclaimed: 0,
        bytesReclaimed: 0,
        autoVacuum,
        freelistBefore,
        freelistAfter: freelistBefore,
        skipped: 'below-vacuum-threshold',
      }
    }
    const liveBytes = Math.max(0, pageCountBefore - freelistBefore) * pageSize
    try {
      const fsStat = statfsSync(dataDir)
      const avail = Number(fsStat.bavail) * Number(fsStat.bsize)
      const needed = Math.max(64 * 1024 * 1024, Math.ceil(liveBytes * 1.5))
      if (Number.isFinite(avail) && avail < needed) {
        return {
          mode: 'vacuum-upgrade',
          pagesReclaimed: 0,
          bytesReclaimed: 0,
          autoVacuum,
          freelistBefore,
          freelistAfter: freelistBefore,
          skipped: 'low-disk-space',
        }
      }
    } catch {}
    try {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM;')
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);') } catch {}
    } catch (err) {
      if (isSqliteLockError(err)) {
        return {
          mode: 'vacuum-upgrade',
          pagesReclaimed: 0,
          bytesReclaimed: 0,
          autoVacuum,
          freelistBefore,
          freelistAfter: freelistBefore,
          skipped: 'busy',
        }
      }
      throw err
    }
    const pageCountAfter = readPragma('page_count')
    const freelistAfter = readPragma('freelist_count')
    const nextAutoVacuum = readPragma('auto_vacuum')
    const pagesReclaimed = Math.max(0, pageCountBefore - pageCountAfter)
    return {
      mode: 'vacuum-upgrade',
      pagesReclaimed,
      bytesReclaimed: pagesReclaimed * pageSize,
      autoVacuum: nextAutoVacuum,
      freelistBefore,
      freelistAfter,
    }
  }

  function markOutboxApplied(runId, appliedAt = now()) {
    const rid = String(runId || '')
    if (!rid) return false
    try { flushPendingCommits() } catch {}
    if (pendingKernelCommits.has(rid)) return false
    const res = db.prepare('UPDATE settlement_outbox SET applied_at = ? WHERE run_id = ? AND applied_at IS NULL')
      .run(Number(appliedAt || now()), rid)
    return Number(res.changes || 0) > 0
  }

  function recordStopIntent({ runId = '', sessionId = '', topicId = '' } = {}) {
    const sid = String(sessionId || '')
    const state = sid ? active.get(sid) : null
    const effectiveRunId = String(runId || state?.runId || '')
    const tid = String(topicId || state?.settlement?.topicId || '')
    if (state && (!effectiveRunId || state.runId === effectiveRunId)) {
      state.stopIntent = true
    }
    if (effectiveRunId && pendingKernelCommits.has(effectiveRunId)) {
      pendingKernelCommits.get(effectiveRunId).stopIntent = true
    }
    if (sid) pendingStopIntents.set(sid, { runId: effectiveRunId, topicId: tid, at: now() })
    try {
      const persisted = persistStopIntentInKernel({ runId: effectiveRunId, sessionId: sid, topicId: tid })
      if (persisted && sid) pendingStopIntents.delete(sid)
      return { ok: true, persisted }
    } catch (err) {
      if (isSqliteLockError(err)) {
        log.warn?.('[runtime] recordStopIntent deferred (locked)', { sessionId: sid, runId: effectiveRunId })
        return { ok: false, deferred: true, error: String(err?.message || err) }
      }
      log.warn?.('[runtime] recordStopIntent failed', { sessionId: sid, runId: effectiveRunId, error: String(err?.message || err) })
      return { ok: false, error: String(err?.message || err) }
    }
  }

  function clearStopIntent({ runId = '', sessionId = '' } = {}) {
    const sid = String(sessionId || '')
    const rid = String(runId || '')
    const state = sid ? active.get(sid) : null
    // Guard: never clear stop intent once a run has ended or already recorded a stopped terminal / pending outbox.
    if (state && (!rid || state.runId === rid)) {
      if (state.terminalCommitted || state.terminalPending) return false
      state.stopIntent = false
    }
    if (rid && pendingKernelCommits.has(rid)) return false
    const bufferedStop = sid ? pendingStopIntents.get(sid) : null
    if (bufferedStop && (!rid || !bufferedStop.runId || bufferedStop.runId === rid)) {
      pendingStopIntents.delete(sid)
    }
    try {
      const targetId = rid || state?.runId || ''
      if (targetId) {
        const res = db.prepare("UPDATE runs SET stop_intent = 0 WHERE id = ? AND status IN ('running', 'queued')").run(targetId)
        return Number(res.changes || 0) > 0
      }
    } catch {}
    return true
  }

  function updateRunSettlementMeta(runId, patch = {}) {
    const rid = String(runId || '')
    if (!rid || !patch || typeof patch !== 'object') return false
    const curMem = runSettlementMeta.get(rid)
    if (curMem) Object.assign(curMem, patch)
    for (const state of active.values()) {
      if (state.runId === rid && state.settlement) Object.assign(state.settlement, patch)
    }
    if (pendingKernelCommits.has(rid)) {
      const rec = pendingKernelCommits.get(rid)
      rec.meta = { ...(rec.meta || {}), ...patch }
      if (patch.diagnosing !== undefined) rec.diagnosing = Boolean(patch.diagnosing)
    }
    try {
      return withKernelTx(db, () => {
        const runRow = db.prepare('SELECT settlement_meta_json FROM runs WHERE id = ?').get(rid)
        if (runRow) {
          const merged = { ...(safeParseJson(runRow.settlement_meta_json) || {}), ...patch }
          db.prepare('UPDATE runs SET settlement_meta_json = ? WHERE id = ?').run(JSON.stringify(merged), rid)
        }
        const outboxRow = db.prepare('SELECT payload_json FROM settlement_outbox WHERE run_id = ?').get(rid)
        if (outboxRow) {
          const payload = safeParseJson(outboxRow.payload_json) || {}
          if (patch.messageId) payload.userMessageId = String(patch.messageId)
          if (patch.diagnosing !== undefined) payload.diagnosing = Boolean(patch.diagnosing)
          if (patch.diagnosedFailure !== undefined) payload.diagnosedFailure = patch.diagnosedFailure
          db.prepare('UPDATE settlement_outbox SET payload_json = ? WHERE run_id = ?').run(JSON.stringify(payload), rid)
        }
        return Boolean(runRow || outboxRow)
      })
    } catch {
      return false
    }
  }

  function getAuthoritativeRunState(runId) {
    const rid = String(runId || '')
    if (!rid) return null
    try { flushPendingCommits({ force: false }) } catch {}
    const outbox = getOutboxEntry(rid)
    const runRow = safeGetRun(rid)
    if (!outbox && !runRow) return null
    const status = (outbox?.terminalKind === RUN_STATUS.completed || runRow?.status === RUN_STATUS.completed)
      ? RUN_STATUS.completed
      : (outbox?.terminalKind || runRow?.status || '')
    return {
      runId: rid,
      sessionId: runRow?.sessionId || outbox?.sessionId || '',
      topicId: outbox?.topicId || runRow?.topicId || '',
      todoId: outbox?.todoId || runRow?.todoId || '',
      stage: String(outbox?.payload?.stage || (outbox?.topicId ? 'topic' : (outbox?.todoId ? 'build' : ''))),
      status,
      terminalKind: outbox?.terminalKind || (status !== RUN_STATUS.running && status !== RUN_STATUS.queued ? status : ''),
      stopIntent: Boolean(outbox?.payload?.stopIntent || runRow?.stopIntent),
      reply: typeof outbox?.payload?.reply === 'string' ? outbox.payload.reply : '',
      ...(outbox?.payload?.mergeCommitSha ? { mergeCommitSha: String(outbox.payload.mergeCommitSha) } : {}),
      error: status === RUN_STATUS.completed || status === 'merge_completed' || status === 'complete_completed'
        ? ''
        : String(outbox?.payload?.error || runRow?.error || ''),
      failure: outbox?.payload?.failure || null,
      endedAt: Number(outbox?.payload?.endedAt || runRow?.endedAt || 0),
      outboxPending: Boolean(outbox && outbox.appliedAt === null),
      appliedAt: outbox ? outbox.appliedAt : null,
      buffered: Boolean(outbox?.buffered || pendingKernelCommits.has(rid)),
      source: outbox ? (outbox.buffered ? 'kernel_buffered' : 'settlement_outbox') : 'runs',
    }
  }

  function persistSessionModelConfig(sessionId, modelConfig) {
    const sid = String(sessionId)
    const serialized = modelConfig && typeof modelConfig === 'object' ? JSON.stringify(modelConfig) : null
    try {
      db.prepare('UPDATE sessions SET model_config_json = ? WHERE id = ?').run(serialized, sid)
    } catch (err) {
      log.warn?.('[runtime] persist model_config_json failed', { sessionId: sid, error: String(err?.message || err) })
    }
  }

  function persistSessionModelState(sessionId, modelState) {
    const sid = String(sessionId)
    const serialized = modelState && typeof modelState === 'object' ? JSON.stringify(modelState) : null
    try {
      db.prepare('UPDATE sessions SET model_state_json = ? WHERE id = ?').run(serialized, sid)
    } catch (err) {
      log.warn?.('[runtime] persist model_state_json failed', { sessionId: sid, error: String(err?.message || err) })
    }
  }

  function getSessionUsageState(sessionId) {
    const sid = String(sessionId)
    if (sessionUsageStates.has(sid)) return sessionUsageStates.get(sid)
    const row = getSessionRow(sid)
    const persisted = sanitizeUsageCycleState(safeParseJson(row?.usage_state_json))
    if (persisted) sessionUsageStates.set(sid, persisted)
    return persisted
  }

  function setSessionUsageState(sessionId, usageState) {
    const sid = String(sessionId)
    const clean = sanitizeUsageCycleState(usageState)
    if (clean) sessionUsageStates.set(sid, clean)
    else sessionUsageStates.delete(sid)
    try {
      db.prepare('UPDATE sessions SET usage_state_json = ? WHERE id = ?').run(clean ? JSON.stringify(clean) : null, sid)
    } catch (err) {
      log.warn?.('[runtime] persist usage_state_json failed', { sessionId: sid, error: String(err?.message || err) })
    }
  }

  // Core provides context for direct/custom sessions and cold card continuations.
  let migrationGuard = null
  let coldPromptProvider = null
  function getSessionContext(sid) {
    const row = getSessionRow(sid)
    return row && { sessionId: row.id, role: row.session_role, projectId: row.project_id, agentId: row.agent_id, ...(row.read_only ? { readOnly: true } : {}) }
  }

  function createSession({ title = 'Session', agent, projectId = '', agentId = '', cwd = defaultCwd, categoryId = null, modelConfig = null, role = '', readOnly = false } = {}) {
    const id = `kernel-${randomUUID().slice(0, 12)}`
    const serialized = modelConfig && typeof modelConfig === 'object' ? JSON.stringify(modelConfig) : null
    const cleanRole = String(role || '').trim()
    const locked = isReadOnlySession(cleanRole, modelConfig, readOnly)
    db.prepare('INSERT INTO sessions (id, title, agent, cwd, category_id, created_at, model_config_json, session_role, project_id, agent_id, read_only) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, String(title).slice(0, 500), String(agent || defaultEngine), String(cwd), categoryId, now(), serialized, cleanRole, String(projectId), String(agentId), locked ? 1 : 0)
    if (modelConfig && typeof modelConfig === 'object') {
      sessionModelConfigs.set(id, { ...modelConfig })
    }
    return publicSession(getSessionRow(id))
  }

  function setSessionModelConfig(sessionId, modelConfig) {
    const sid = String(sessionId)
    if (modelConfig && typeof modelConfig === 'object') {
      const copy = { ...modelConfig }
      sessionModelConfigs.set(sid, copy)
      persistSessionModelConfig(sid, copy)
    } else {
      sessionModelConfigs.delete(sid)
      persistSessionModelConfig(sid, null)
    }
  }

  function getSessionModelConfig(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return null
    if (sessionModelConfigs.has(sid)) return sessionModelConfigs.get(sid)
    const row = getSessionRow(sid)
    const persisted = safeParseModelConfig(row?.model_config_json)
    if (persisted) sessionModelConfigs.set(sid, persisted)
    return persisted
  }

  function getSessionModelState(sessionId) {
    const sid = String(sessionId)
    if (sessionModelStates.has(sid)) return sessionModelStates.get(sid)
    const row = getSessionRow(sid)
    const persisted = safeParseModelConfig(row?.model_state_json)
    if (persisted) sessionModelStates.set(sid, persisted)
    return persisted
  }

  function listSessions({ limit = 100, offset = 0 } = {}) {
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 100))
    const off = Math.max(0, Math.floor(Number(offset)) || 0)
    const rows = db.prepare('SELECT * FROM sessions ORDER BY created_at DESC LIMIT ? OFFSET ?').all(lim, off)
    return rows.map(publicSession)
  }

  // #70: what the in-flight run has produced so far, read from the same in-memory state the run writes
  // (toolsByRun / assistantByRun), so a page that (re)connects mid-run starts from the real progress instead
  // of 0. Empty snapshot when nothing runs. `textLength` matches the `offset` carried by `message.delta`, which
  // is how a client drops deltas it already has. Tool ids fall back to `<runId>:tool-<index>` when the engine
  // sent no call id (the web reducer derives the same id for such a `tool.started`).
  function liveSnapshot(sessionId) {
    const state = active.get(String(sessionId))
    if (!state) return { runId: '', running: false, startedAt: 0, text: '', textLength: 0, tools: [] }
    const text = (assistantByRun.get(state.runId) || []).join('')
    const reasoning = (reasoningByRun.get(state.runId) || []).join('')
    const tools = (toolsByRun.get(state.runId) || []).map((t, i) => ({
      id: t.id ? String(t.id) : `${state.runId}:tool-${i}`,
      name: String(t.name || 'tool'),
      status: toolStatus.get(t) || 'running',
    }))
    return {
      runId: state.runId,
      running: true,
      startedAt: state.startedAt,
      text,
      textLength: text.length,
      reasoning,
      reasoningLength: reasoning.length,
      tools,
    }
  }

  function getSession(id) {
    const row = getSessionRow(id)
    if (!row) return null
    const run = active.get(row.id)
    const adapterAct = run?.adapter?.getSessionLastActivity ? Number(run.adapter.getSessionLastActivity(row.id) || 0) : 0
    const modelState = getSessionModelState(row.id)
    const live = liveSnapshot(row.id)
    const hasOutput = Boolean(
      run
      && ((assistantByRun.get(run.runId)?.length || 0) > 0
        || (reasoningByRun.get(run.runId)?.length || 0) > 0
        || (toolsByRun.get(run.runId)?.length || 0) > 0),
    )
    return {
      ...publicSession(row),
      session: publicSession(row),
      run_started_at: run?.startedAt || 0,
      // When the run sent session/prompt (0 = not yet). Before that the run is still creating / resuming the engine
      // session and applying the model ('initializing'); those requests have their own timeouts (sessionNewMs …).
      prompt_started_at: run?.promptStartedAt || 0,
      run_phase: run ? (run.promptStartedAt ? 'prompting' : 'initializing') : 'idle',
      has_output: hasOutput,
      last_activity_at: run ? Math.max(run.lastActivityAt || 0, adapterAct) : 0,
      open_tools: run?.openTools || 0,
      queue_length: countQueued(row.id),
      live,
      ...(modelState ? { model_state: modelState } : {}),
    }
  }

  function getSessionProcessInfo(id) {
    const sid = String(id || '')
    if (!sid) return null
    const run = active.get(sid)
    if (!run?.adapter || typeof run.adapter.getSessionProcessInfo !== 'function') return null
    return run.adapter.getSessionProcessInfo(sid) || null
  }

  function countQueued(sessionId) {
    const row = db.prepare("SELECT COUNT(*) AS n FROM runs WHERE session_id = ? AND status = 'queued'").get(String(sessionId))
    return Number(row?.n || 0)
  }

  // 结算要读完整回复与真实调用数，不能从已裁剪的展示页推断。倒序迭代到最近的用户消息即停。
  function settlementMessages(sessionId, limit) {
    return iterateRows(db.prepare(`SELECT role, CASE WHEN role = 'assistant' THEN content END AS content,
      CASE WHEN json_valid(tool_calls) THEN json_array_length(tool_calls) ELSE 0 END AS toolCallsCount
      FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?`), String(sessionId), limit)
  }

  function* messageRows(sid, lim, off, tail) {
    const rows = db.prepare(tail
      ? 'SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ? OFFSET ?'
      : 'SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC LIMIT ? OFFSET ?')
    for (const r of iterateRows(rows, sid, lim, off)) {
      const toolCalls = r.tool_calls ? safeParseJson(r.tool_calls) : null
      yield {
        id: r.id, role: r.role, content: r.content,
        ...(r.reasoning ? { reasoning: r.reasoning } : {}),
        ...(toolCalls !== null ? { tool_calls: toolCalls } : {}),
        ...(r.tool_call_id ? { tool_call_id: r.tool_call_id } : {}),
        ...(r.finish_reason ? { finish_reason: r.finish_reason } : {}),
        timestamp: Math.floor(Number(r.timestamp) / 1000),
      }
    }
  }

  function messages(sessionId, { limit = 50, offset = 0, tail = false } = {}) {
    const sid = String(sessionId)
    const row = getSessionRow(sid)
    if (!row) { const err = new Error(`session not found: ${sid}`); err.status = 404; throw err }
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sid)?.n || 0)
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)))
    const off = Math.max(0, Math.floor(Number(offset) || 0))
    const requested = Math.max(0, Math.min(lim, total - off))
    let session = publicSession(row)
    let room = CONVERSATION_BUDGET - PAGE_OVERHEAD - jsonBytes(session)
    let omittedBytes = 0
    if (room < PAGE_OVERHEAD) {
      // 即使旧会话的 cwd 或 agent 异常长，也要能返回一条消息供翻页。
      session = { id: sid, truncated: true }
      if (jsonBytes(session) > PAGE_OVERHEAD) delete session.id
      const available = CONVERSATION_BUDGET - PAGE_OVERHEAD - jsonBytes(session)
      omittedBytes = available - room
      room = available
    }
    const page = takeMessages(messageRows(sid, lim, off, tail), room)
    const n = page.messages.length
    return {
      session, messages: tail ? page.messages.reverse() : page.messages,
      total, offset: tail ? Math.max(0, total - off - n) : off, limit: lim, hasMore: off + n < total,
      ...truncationNotice(requested - n, page.omittedBytes + omittedBytes),
    }
  }

  function mcpServersFor(sessionId, cfg) {
    if (!mcpUrlFor) return []
    if (cfg?.disableMcp) return []
    try {
      const url = mcpUrlFor(sessionId)
      if (!url) return []
      return [{ type: 'http', name: resolvedMcpServerName, url, headers: [] }]
    } catch (err) {
      log.warn?.('[runtime] no MCP url for session', { sessionId: String(sessionId), error: String(err?.message || err) })
      return []
    }
  }

  async function ensureAdapterSession(row, target, cfgForRun = null) {
    if (restoredStops.has(row.id) && !(await waitForStop(row.id))) throw new Error('上一回合尚未确认停止')
    const mcpServers = mcpServersFor(row.id, cfgForRun)
    const sessionRole = String(row?.session_role || '').trim() || 'chief'
    const created = await target.createSession({
      sessionId: row.id, cwd: row.cwd, mcpServers, sessionRole, modelConfig: cfgForRun,
      ...(row.read_only ? { readOnly: true } : {}),
    })
    if (shuttingDown) discardAdapterSession(target, row.id)
    else ownedSessions.set(row.id, target)
    if (created?.contextLost) emitPlugin(PLUGIN_EVENTS.sessionReplaced, { session_id: row.id })
    return { row, created: created && typeof created === 'object' ? created : null }
  }

  async function execute(runId) {
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(String(runId))
    if (!run || run.status !== RUN_STATUS.queued) return
    const sessionId = run.session_id
    const proposal = waiters.get(run.id)?.proposal
    const startedAt = now()
    const settlementMeta = runSettlementMeta.get(run.id) || sanitizeSettlementMeta({
      ...(safeParseJson(run.settlement_meta_json) || {}),
      topicId: run.topic_id || '',
      todoId: run.todo_id || '',
    })
    const state = {
      runId: run.id, startedAt, promptStartedAt: 0, lastActivityAt: startedAt, openTools: 0,
      cancelled: false, stopIntent: Boolean(run.stop_intent), terminalCommitted: false, terminalPending: false,
      settlement: settlementMeta, adapter: null,
      interrupt: Promise.withResolvers(), finished: Promise.withResolvers(),
    }
    const pendingStopAtStart = pendingStopIntents.get(sessionId)
    if (pendingStopAtStart && (!pendingStopAtStart.runId || pendingStopAtStart.runId === run.id)) {
      state.stopIntent = true
    }
    let offset = 0
    let reasoningOffset = 0
    let streamedUsage = null
    let streamedContext = null
    let streamedTokenUsage = null
    const toolsById = new Map()
    const anonymous = new Set()
    const onUpdate = event => {
      if (event.sessionId !== sessionId || state.removed) return
      // Private proposal I/O stays with the one waiting kernel caller, out of chat, SSE and replay logs.
      if (proposal && event.type !== 'usage') {
        state.lastActivityAt = now()
        if (event.type === 'text.delta') proposal.reply = (proposal.reply + event.text).slice(0, 8193)
        if (event.type?.startsWith('tool.')) proposal.toolCalls++
        return
      }
      if (event.type === 'text.delta') {
        state.lastActivityAt = now()
        assistantByRun.get(run.id)?.push(event.text)
        emitConnect(sessionId, 'message.delta', { run_id: run.id, turn_id: run.id, segment: 0, offset, text: event.text })
        offset += event.text.length
      } else if (event.type === 'reasoning.delta') {
        state.lastActivityAt = now()
        const chunk = String(event.text || '')
        if (chunk) {
          reasoningByRun.get(run.id)?.push(chunk)
          emitConnect(sessionId, 'reasoning.delta', { run_id: run.id, offset: reasoningOffset, text: chunk })
          emitPlugin('chat.thinking.delta', { session_id: sessionId, run_id: run.id })
          reasoningOffset += chunk.length
        }
      } else if (event.type === 'activity') {
        state.lastActivityAt = now()
      } else if (event.type === 'tool.started') {
        state.lastActivityAt = now()
        const list = toolsByRun.get(run.id)
        const callId = String(event.callId || `${run.id}:tool-${list.length}`)
        if (toolsById.has(callId)) return
        // 实时事件仍转发原值。回合缓冲区和待重试的终态事务只持有落库摘要。
        const entry = { id: callId, name: event.name || 'tool', input: toolPreview(event.input), resultBytes: 0, error: null }
        toolsById.set(callId, entry)
        if (!event.callId) anonymous.add(callId)
        state.openTools += 1
        toolStatus.set(entry, 'running')
        list.push(entry)
        emitConnect(sessionId, 'tool.started', { run_id: run.id, call_id: callId, name: event.name, input: event.input })
        emitPlugin('chat.tool.started', { session_id: sessionId, run_id: run.id, call_id: callId, name: event.name, input: event.input })
      } else if (event.type === 'tool.completed' || event.type === 'tool.failed') {
        state.lastActivityAt = now()
        // Match anonymous completions in start order. Replayed or orphan events must
        // never decrement the watchdog count of a different call.
        const callId = event.callId ? String(event.callId) : anonymous.values().next().value
        const hit = toolsById.get(callId)
        if (hit) {
          if (toolStatus.get(hit) !== 'running') return
          anonymous.delete(callId)
          state.openTools -= 1
          if (event.type === 'tool.completed') hit.resultBytes = Buffer.byteLength(toolText(event.result?.text ?? event.result))
          else hit.error = toolPreview(event.error || 'tool call failed')
          toolStatus.set(hit, event.type === 'tool.completed' ? 'done' : 'failed')
        }
        emitConnect(sessionId, event.type, { run_id: run.id, call_id: callId, [event.type === 'tool.completed' ? 'result' : 'error']: event.type === 'tool.completed' ? event.result : event.error })
        emitPlugin(event.type === 'tool.completed' ? 'chat.tool.completed' : 'chat.tool.failed', { session_id: sessionId, run_id: run.id, call_id: callId, name: hit?.name || event.name || '' })
      } else if (event.type === 'prompt.refused') {
        // #339 No model has the prompt yet: the zero-output fast-fail must not blame (and cool down) the route for the wait.
        state.promptStartedAt = now()
      } else if (event.type === 'prompt.held') {
        // #339 The engine is sending, but the adapter cannot show it before the reply: neither silent nor stalled.
        state.promptStartedAt = state.lastActivityAt = now()
      } else if (event.type === 'status') {
        emitConnect(sessionId, 'status.update', { run_id: run.id, kind: event.phase, text: event.message || '' })
      } else if (event.type === 'usage') {
        state.lastActivityAt = now()
        const normalized = normalizeUsage(event.usage)
        if (normalized) {
          // Avoid letting an interim 0-used heartbeat frame clobber an already observed positive reading in the same turn,
          // and keep context-only updates separate from streamed token counters so neither clobbers the other.
          const prevUsed = parseContextUsed(streamedContext?.contextUsed)
          const nextUsed = parseContextUsed(normalized.contextUsed)
          const nextSize = parseContextWindow(normalized.contextSize)
          if (nextUsed !== null || nextSize !== null || normalized.cost !== undefined) {
            const mergedUsed = (prevUsed !== null && prevUsed > 0 && nextUsed === 0)
              ? prevUsed
              : (nextUsed ?? prevUsed)
            const mergedSize = nextSize ?? parseContextWindow(streamedContext?.contextSize) ?? null
            streamedContext = {
              ...(streamedContext || {}),
              ...(mergedUsed !== null ? { contextUsed: mergedUsed } : {}),
              ...(mergedSize !== null ? { contextSize: mergedSize } : {}),
              ...(normalized.cost !== undefined ? { cost: normalized.cost } : {}),
            }
          }
          if (hasAnyTokenCount(extractTokenCounts(normalized))) {
            streamedTokenUsage = normalized
          }
          if (streamedUsage && prevUsed !== null && prevUsed > 0 && nextUsed === 0) {
            streamedUsage = {
              ...streamedUsage,
              ...normalized,
              contextUsed: prevUsed,
              contextSize: nextSize ?? streamedUsage.contextSize,
            }
          } else {
            streamedUsage = normalized
          }
        }
      }
    }

    let off = null
    let outcome = RUN_STATUS.completed
    let errorText = '', failureInfo = null
    let stopReason = ''
    let rawResultUsage = null
    let usage = null
    let usageCycleId = ''
    let usageSessionOpened = ''
    let usageCyclePrepared = false
    let appliedModelId = ''
    let appliedEffort = ''
    let started = false
    try {
      active.set(sessionId, state)
      const text = proposal?.prompt ?? String(run.input || '')
      started = withKernelTx(db, () => {
        const update = db.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'")
          .run(startedAt, run.id)
        if (!update.changes) return false
        if (!proposal) appendMessage(sessionId, { role: 'user', content: text, timestamp: startedAt })
        return true
      })
      if (!started) return
      toolsByRun.set(run.id, [])
      assistantByRun.set(run.id, [])
      reasoningByRun.set(run.id, [])
      emitConnect(sessionId, CONNECT_EVENTS.started, { run_id: run.id })
      emitConnect(sessionId, 'message.start', { run_id: run.id, turn_id: run.id, segment: 0, offset: 0 })
      emitPlugin(PLUGIN_EVENTS.started, { session_id: sessionId, run_id: run.id })

      const row = getSessionRow(sessionId)
      if (!row) throw new Error(`session not found: ${sessionId}`)
      const target = resolveAdapter(row.agent)
      if (!target) {
        throw Object.assign(
          new Error(`HARNESS_NOT_INSTALLED: no harness registered for engine "${row.agent}"`),
          { code: 'HARNESS_NOT_INSTALLED', engine: row.agent },
        )
      }
      state.adapter = target
      off = target.onUpdate(onUpdate)
      // A later turn may already have changed the session default. Never re-read it for an admitted run.
      const cfgForRun = runModelConfigs.has(run.id)
        ? runModelConfigs.get(run.id)
        : safeParseModelConfig(row.model_config_json)
      runModelConfigs.delete(run.id)
      if (proposal && (target.gatesAllTools !== true || !cfgForRun?.disableMcp || row.session_role !== 'memory-proposal')) {
        throw new Error('提案会话无法限制工具调用')
      }
      const hadContext = hasLiveSession(sessionId)
      const { created } = await Promise.race([ensureAdapterSession(row, target, cfgForRun), state.interrupt.promise])
      if (state.cancelled || state.removed || shuttingDown) throw new Error('session closed during initialization')
      const adapterUsageCtx = typeof target.getSessionUsageContext === 'function' ? target.getSessionUsageContext(sessionId) : null
      usageCycleId = String(
        created?.acpSessionId
        || adapterUsageCtx?.acpSessionId
        || (created?.sessionOpened && created.sessionOpened !== 'reused' ? created?.sessionId : '')
        || '',
      ).trim()
      usageSessionOpened = String(created?.sessionOpened || adapterUsageCtx?.sessionOpened || '').trim()
      const adapterUsageScope = resolveUsageScope(null, target)
      if (adapterUsageScope === USAGE_SCOPES.sessionCumulative) {
        const prepared = prepareUsageCycleState(getSessionUsageState(sessionId), {
          scope: adapterUsageScope,
          cycleId: usageCycleId,
          sessionOpened: usageSessionOpened,
          now: now(),
        })
        setSessionUsageState(sessionId, prepared)
        usageCyclePrepared = true
      }
      const sessionMeta = typeof target.getSessionModel === 'function' ? target.getSessionModel(sessionId) : null
      const sessionModels = Array.isArray(sessionMeta?.models) && sessionMeta.models.length
        ? sessionMeta.models
        : (Array.isArray(created?.models) && created.models.length
          ? created.models
          : (sessionMeta ? [] : (Array.isArray(target.models) ? target.models : [])))
      const modelWindows = collectModelWindowsMap(sessionModels)
      const hasModelWindows = Object.keys(modelWindows).length > 0
      const createdContextWindow = parseContextWindow(sessionMeta?.contextWindow)
        ?? parseContextWindow(created?.contextWindow)
        ?? resolveModelContextWindow(modelWindows, sessionMeta?.currentModelId || created?.currentModelId || '')
        ?? null
      if (cfgForRun) {
        const prevSessionMs = getSessionModelState(sessionId)
        const modelRes = await Promise.race([applyModelConfig(target, sessionId, cfgForRun), state.interrupt.promise])
        if (state.cancelled || state.removed || shuttingDown) throw new Error('session closed during model selection')
        const resolvedWindow = parseContextWindow(modelRes.contextWindow)
          ?? (modelRes.actualModelId ? resolveModelContextWindow(modelWindows, modelRes.actualModelId) : undefined)
          ?? (!modelRes.unsupported && !modelRes.rejected ? createdContextWindow : null)
          ?? null
        const sameModel = Boolean(prevSessionMs?.actualModelId && modelRes.actualModelId && prevSessionMs.actualModelId === modelRes.actualModelId)
        const prevUsed = sameModel ? parseContextUsed(prevSessionMs?.contextUsed) : null
        const stamped = {
          ...modelRes,
          contextWindow: resolvedWindow,
          ...(prevUsed !== null ? { contextUsed: prevUsed, ...(prevSessionMs?.contextUpdatedAt ? { contextUpdatedAt: prevSessionMs.contextUpdatedAt } : {}) } : {}),
          appliedAt: now(),
        }
        sessionModelStates.set(sessionId, stamped)
        persistSessionModelState(sessionId, stamped)
        appliedModelId = stamped.actualModelId || ''
        appliedEffort = stamped.currentEffort || ''
        if (!stamped.skipped || appliedModelId || stamped.contextWindow !== null || hasModelWindows) {
          const modelPayload = {
            run_id: run.id,
            model_state: stamped,
            ...(hasModelWindows ? { model_windows: modelWindows } : {}),
          }
          emitConnect(sessionId, 'model.applied', modelPayload)
          emitPlugin(PLUGIN_EVENTS.modelApplied, { session_id: sessionId, ...modelPayload })
        }
        if (stamped.rejected) {
          throw new Error(stamped.reason || 'ModelRejected')
        }
      } else {
        const prevSessionMs = getSessionModelState(sessionId)
        appliedModelId = String(sessionMeta?.currentModelId || created?.currentModelId || '')
        appliedEffort = String(sessionMeta?.currentEffort || created?.currentEffort || '')
        const resolvedWindow = parseContextWindow(createdContextWindow)
          ?? (appliedModelId ? resolveModelContextWindow(modelWindows, appliedModelId) : undefined)
          ?? null
        if (appliedModelId || appliedEffort || resolvedWindow !== null || hasModelWindows) {
          const sameModel = Boolean(prevSessionMs?.actualModelId && appliedModelId && prevSessionMs.actualModelId === appliedModelId)
          const prevUsed = sameModel ? parseContextUsed(prevSessionMs?.contextUsed) : null
          const stamped = {
            ok: true,
            applied: false,
            skipped: true,
            unsupported: false,
            rejected: false,
            reason: '',
            actualModelId: appliedModelId,
            currentEffort: appliedEffort,
            ...speedState('inherit', judgeSpeed('inherit', sessionMeta?.speed)),
            contextWindow: resolvedWindow,
            ...(prevUsed !== null ? { contextUsed: prevUsed, ...(prevSessionMs?.contextUpdatedAt ? { contextUpdatedAt: prevSessionMs.contextUpdatedAt } : {}) } : {}),
            appliedAt: now(),
          }
          sessionModelStates.set(sessionId, stamped)
          persistSessionModelState(sessionId, stamped)
          const modelPayload = {
            run_id: run.id,
            model_state: stamped,
            ...(hasModelWindows ? { model_windows: modelWindows } : {}),
          }
          emitConnect(sessionId, 'model.applied', modelPayload)
          emitPlugin(PLUGIN_EVENTS.modelApplied, { session_id: sessionId, ...modelPayload })
        }
      }
      if (state.cancelled) {
        outcome = RUN_STATUS.stopped
      } else {
        hydratedSessions.add(sessionId)
        state.promptStartedAt = now()
        state.prompt = target.prompt(sessionId, text)
        const result = await Promise.race([state.prompt, state.interrupt.promise])
        rawResultUsage = normalizeUsage(result?.usage)
        const reason = result?.stopReason
        stopReason = String(reason || '')
        const failure = acpStopFailure(reason)
        if (state.cancelled || reason === 'cancelled') outcome = RUN_STATUS.stopped
        else if (failure) {
          if (reason === 'refusal' && !hadContext) hydratedSessions.delete(sessionId)
          outcome = RUN_STATUS.failed
          errorText = failure.message
          failureInfo = failure
        }
      }
    } catch (err) {
      outcome = state.cancelled ? RUN_STATUS.stopped : RUN_STATUS.failed
      errorText = proposal ? 'Memory proposal failed' : String(err?.message || err).slice(0, 2000)
      if (outcome === RUN_STATUS.failed) {
        if (err?.code === 'ACP_EXIT' || err?.code === 'ACP_TIMEOUT') hydratedSessions.delete(sessionId)
        failureInfo = classifyHarnessFailure(err)
      }
    } finally {
      runModelConfigs.delete(run.id)
      runSettlementMeta.delete(run.id)
      try { off?.() } catch {}
      if (active.get(sessionId) === state) active.delete(sessionId)
      state.finished.resolve()
      if (state.removed) discardAdapterSession(state.adapter, sessionId)
    }

    const assistantText = (assistantByRun.get(run.id) || []).join('')
    const reasoningText = (reasoningByRun.get(run.id) || []).join('')
    const toolCalls = toolsByRun.get(run.id) || []
    assistantByRun.delete(run.id)
    reasoningByRun.delete(run.id)
    toolsByRun.delete(run.id)
    let sessionExists = false
    try {
      sessionExists = Boolean(getSessionRow(sessionId))
    } catch {
      return
    }
    if (!sessionExists) {
      if (outcome === RUN_STATUS.stopped) emitStopped(sessionId, run.id)
      else if (outcome === RUN_STATUS.failed) {
        emitPlugin(PLUGIN_EVENTS.failed, {
          session_id: sessionId,
          run_id: run.id,
          error: errorText || 'session removed',
          ...(failureInfo ? { error_code: failureInfo.code, remedy: failureInfo.remedy, matched_rule_id: failureInfo.matchedRuleId } : {}),
        })
      }
      return
    }

    // Reconcile streamed + prompt-result usage once per run (never double-counting a cumulative reading
    // carried by both streamed updates and PromptResponse.usage).
    const resultHasTokens = Boolean(rawResultUsage && hasAnyTokenCount(extractTokenCounts(rawResultUsage)))
    let rawTurnUsage = null
    if (resultHasTokens) {
      rawTurnUsage = rawResultUsage
      if (!rawTurnUsage.usageScope && streamedTokenUsage?.usageScope) {
        rawTurnUsage = { ...rawTurnUsage, usageScope: streamedTokenUsage.usageScope }
      }
      if (!rawTurnUsage.usageCycleId && !rawTurnUsage.cycleId && (streamedTokenUsage?.usageCycleId || streamedTokenUsage?.cycleId)) {
        rawTurnUsage = { ...rawTurnUsage, usageCycleId: streamedTokenUsage.usageCycleId || streamedTokenUsage.cycleId }
      }
    } else if (streamedTokenUsage) {
      rawTurnUsage = streamedContext
        ? { ...streamedTokenUsage, ...streamedContext }
        : streamedTokenUsage
    } else if (rawResultUsage) {
      rawTurnUsage = rawResultUsage
    } else if (streamedContext) {
      rawTurnUsage = normalizeUsage(streamedContext)
    } else if (streamedUsage) {
      rawTurnUsage = streamedUsage
    }

    if (rawTurnUsage) {
      const effectiveScope = resolveUsageScope(rawTurnUsage, state.adapter)
      const storedCycle = getSessionUsageState(sessionId)
      const effectiveCycleId = String(usageCycleId || rawTurnUsage.usageCycleId || rawTurnUsage.cycleId || '').trim()
      const needsPrepare = effectiveScope === USAGE_SCOPES.sessionCumulative && (
        !usageCyclePrepared
        || !storedCycle
        || storedCycle.cycleId !== effectiveCycleId
        || rawTurnUsage.usageBaselineKnown !== undefined
      )
      const cycleState = needsPrepare
        ? prepareUsageCycleState(storedCycle, {
            scope: effectiveScope,
            cycleId: effectiveCycleId,
            sessionOpened: usageSessionOpened || rawTurnUsage.sessionOpened || '',
            baselineKnown: rawTurnUsage.usageBaselineKnown,
            now: now(),
          })
        : storedCycle
      const reconciled = reconcileRunUsage({
        rawUsage: rawTurnUsage,
        scope: effectiveScope,
        cycleState,
        cycleId: effectiveCycleId,
        now: now(),
      })
      usage = reconciled.usage
      if (effectiveScope === USAGE_SCOPES.sessionCumulative && reconciled.nextState && reconciled.nextState !== storedCycle) {
        setSessionUsageState(sessionId, reconciled.nextState)
      }
    }

    if (usage) {
      const resultContext = rawResultUsage
        && (parseContextUsed(rawResultUsage.contextUsed) !== null || parseContextWindow(rawResultUsage.contextSize) !== null)
        ? rawResultUsage
        : null
      const ctxSource = streamedContext || resultContext || usage
      const ctxUsed = parseContextUsed(ctxSource?.contextUsed) ?? parseContextUsed(usage.contextUsed)
      const ctxSize = parseContextWindow(ctxSource?.contextSize) ?? parseContextWindow(usage.contextSize) ?? null
      if (ctxUsed !== null || ctxSize !== null) {
        const prevState = getSessionModelState(sessionId) || { actualModelId: appliedModelId, currentEffort: appliedEffort }
        const mergedState = {
          ...prevState,
          contextWindow: parseContextWindow(prevState.contextWindow) ?? ctxSize ?? null,
          ...(ctxUsed !== null ? { contextUsed: ctxUsed, contextUpdatedAt: now() } : {}),
        }
        sessionModelStates.set(sessionId, mergedState)
        persistSessionModelState(sessionId, mergedState)
      }
    }

    const endedAt = now()
    const hasAssistantOutput = Boolean(assistantText || reasoningText || toolCalls.length)
    const commitRecord = {
      runId: run.id,
      sessionId,
      topicId: String(state.settlement?.topicId || run.topic_id || ''),
      todoId: String(state.settlement?.todoId || run.todo_id || ''),
      meta: state.settlement || safeParseJson(run.settlement_meta_json) || null,
      outcome,
      stopIntent: Boolean(state.stopIntent),
      hasAssistantOutput,
      assistantText,
      reasoningText,
      toolCalls,
      assistantMessageId: '',
      errorText,
      failureInfo,
      stopReason,
      usage,
      appliedModelId,
      appliedEffort,
      endedAt,
      diagnosing: false,
      // Do not block a second time if the active prompt ends under the same
      // writer that just prevented its queued siblings from being stopped.
      queueWrite: !started || pendingQueuedStops.has(sessionId),
      shutdownCancel: Boolean(shuttingDown && outcome === RUN_STATUS.stopped),
    }

    let committed = null
    try {
      committed = commitTerminalInKernelTx(commitRecord)
      if (committed?.messageId) commitRecord.assistantMessageId = committed.messageId
      if (committed?.matchesPendingStop) pendingStopIntents.delete(sessionId)
      state.terminalCommitted = true
    } catch (err) {
      // If even the failure write is rejected, the row still says queued.
      // Keep ownership of its terminal so neither stop nor pump can claim it.
      const locked = isSqliteLockError(err)
      if (started && !locked) throw err
      pendingKernelCommits.set(run.id, commitRecord)
      state.terminalPending = true
      if (commitRecord.queueWrite) scheduleQueueRetry()
      log.warn?.(locked ? '[runtime] kernel terminal commit deferred (locked)' : '[runtime] failed start commit deferred', {
        sessionId, runId: run.id, outcome, error: String(err?.message || err),
      })
    }

    const finalOutcome = committed?.finalStatus || outcome
    const finalStopIntent = Boolean(committed?.stopIntent || commitRecord.stopIntent)
    settleWaiter(run.id, finalOutcome, { endedAt, error: errorText || null, usage })

    if (hasAssistantOutput && committed?.messageId) {
      emitConnect(sessionId, 'message.completed', { run_id: run.id, message_id: committed.messageId, content: assistantText, ...(reasoningText ? { reasoning: reasoningText } : {}) })
      emitPlugin(PLUGIN_EVENTS.messageCreated, { session_id: sessionId, run_id: run.id, message_id: committed.messageId, content: assistantText, ...(reasoningText ? { reasoning: reasoningText } : {}) })
    }
    if (usage) {
      emitConnect(sessionId, CONNECT_EVENTS.usage, { run_id: run.id, usage })
      emitPlugin(PLUGIN_EVENTS.usage, {
        session_id: sessionId,
        run_id: run.id,
        usage,
        ...(streamedContext ? { context_usage: { contextUsed: streamedContext.contextUsed, contextSize: streamedContext.contextSize } } : {}),
        model: appliedModelId,
      })
    }

    // Terminal event: exactly one per run id, and only after the message + outbox commit (or lock-buffered commit).
    if (finalOutcome === RUN_STATUS.completed) {
      emitConnect(sessionId, CONNECT_EVENTS.completed, { run_id: run.id, stop_reason: 'end_turn', model: appliedModelId, effort: appliedEffort })
      emitPlugin(PLUGIN_EVENTS.completed, {
        session_id: sessionId,
        run_id: run.id,
        usage,
        model: appliedModelId,
        effort: appliedEffort,
        ...(finalStopIntent ? { stop_intent: true } : {}),
      })
    } else if (finalOutcome === RUN_STATUS.stopped) {
      emitStopped(sessionId, run.id, { stopIntent: finalStopIntent })
    } else {
      const failureFields = {
        error_code: failureInfo.code, remedy: failureInfo.remedy, matched_rule_id: failureInfo.matchedRuleId,
        ...(failureInfo.stopReason ? { stop_reason: failureInfo.stopReason } : {}),
      }
      emitConnect(sessionId, CONNECT_EVENTS.failed, { run_id: run.id, error: errorText, ...failureFields })
      emitPlugin(PLUGIN_EVENTS.failed, {
        session_id: sessionId,
        run_id: run.id,
        error: errorText,
        ...failureFields,
        ...(finalStopIntent ? { stop_intent: true } : {}),
      })
    }

    pumpSafe(sessionId)
  }

  // G1: the connect stream says `abort.completed` (what the plugin page treats as terminal); the business event
  // stays chat.run.stopped. Used for the active run and, since G5, for every queued run a stop() drops.
  function emitStopped(sessionId, runId, { stopIntent = false } = {}) {
    emitConnect(sessionId, CONNECT_EVENTS.stopped, { run_id: runId })
    emitPlugin(PLUGIN_EVENTS.stopped, {
      session_id: String(sessionId),
      run_id: runId,
      ...(stopIntent ? { stop_intent: true } : {}),
    })
  }

  async function pump(sessionId) {
    const sid = String(sessionId)
    if (shuttingDown || active.has(sid)) return
    const next = db.prepare("SELECT id FROM runs WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1").get(sid)
    if (!next) return
    if (pendingQueuedStops.get(sid)?.has(next.id) || pendingKernelCommits.has(next.id)) {
      if (!queueRetryTimer) flushPendingCommits({ queueOnly: true })
      return
    }
    await execute(next.id)
  }

  const proposalTurn = Symbol('proposalTurn')
  function run(sessionId, input, options = {}) {
    if (shuttingDown) throw Object.assign(new Error('runtime shutting down'), { status: 503 })
    const sid = String(sessionId)
    // The writer may already be gone. Reconcile before computing busy and
    // deciding whether the next request needs a cold prompt.
    if (!active.has(sid) && hasQueueWrites(sid)) flushPendingCommits({ queueOnly: true })
    const row = getSessionRow(sid)
    if (!row) { const err = new Error(`session not found: ${sid}`); err.status = 404; throw err }
    if ((row.session_role === 'memory-proposal') !== Boolean(options[proposalTurn])
      || (options[proposalTurn] && (!options.modelConfig?.disableMcp || getLatestRunForSession(sid)))) {
      throw Object.assign(new Error('提案会话只接受内核的一次受限调用'), { status: 403 })
    }
    const runId = `run-${randomUUID().slice(0, 12)}`
    const busy = active.has(sid) || countQueued(sid) > 0
    const override = options.modelConfig && typeof options.modelConfig === 'object' ? { ...options.modelConfig } : null
    const config = override ?? sessionModelConfigs.get(sid) ?? safeParseModelConfig(row.model_config_json)
    migrationGuard?.(row, config, options)
    let text = inputToText(input)
    if (coldPromptProvider && !busy && !options.memoryIncluded && !hasLiveSession(sid)) {
      const home = coldPromptProvider(getSessionContext(sid))
      if (home) text = home + '\n\n' + text
    }
    const settlement = sanitizeSettlementMeta(options.settlement)
    db.prepare('INSERT INTO runs (id, session_id, status, input, created_at, topic_id, todo_id, stop_intent, settlement_meta_json) VALUES (?,?,?,?,?,?,?,0,?)')
      .run(
        runId,
        sid,
        RUN_STATUS.queued,
        options[proposalTurn] ? '' : text,
        now(),
        settlement?.topicId || '',
        settlement?.todoId || '',
        settlement ? JSON.stringify(settlement) : null,
      )
    runModelConfigs.set(runId, config)
    runSequence++
    if (settlement) runSettlementMeta.set(runId, settlement)
    if (override) setSessionModelConfig(sid, override)
    // Register before queued listeners run. A listener may synchronously stop or remove the session.
    const waiting = options.wait === true ? new Promise(resolve => waiters.set(runId, { sid, resolve, proposal: options[proposalTurn] })) : null
    if (busy) {
      emitConnect(sid, CONNECT_EVENTS.queued, { run_id: runId, queue_id: runId })
      emitPlugin(PLUGIN_EVENTS.queued, { session_id: sid, run_id: runId, queue_id: runId })
    }
    if (!active.has(sid)) {
      // Start on the next tick so callers get their accepted/queued answer before any event lands,
      // while also draining any leftover queued rows if no active run is currently pumping.
      setImmediate(() => { pumpSafe(sid) })
    }
    if (waiting) return waiting
    return { status: busy ? 'queued' : 'accepted', session_id: sid, run_id: runId, ...(busy ? { queue_id: runId } : {}) }
  }

  function fenceQueuedStops(sid, stopIntent = false) {
    const batch = pendingQueuedStops.get(sid) || new Map()
    const rows = db.prepare("SELECT id FROM runs WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC").all(sid)
    for (const { id } of rows) {
      // A buffered failed start already owns its one terminal event.
      if (!pendingKernelCommits.has(id)) batch.set(id, stopIntent || batch.get(id) || false)
    }
    if (batch.size) pendingQueuedStops.set(sid, batch)
    return batch
  }

  function commitQueuedStops(sid, { noWait = false } = {}) {
    const batch = pendingQueuedStops.get(sid)
    if (!batch) return 0
    const endedAt = now()
    const queued = withKernelTx(db, () => {
      const rows = db.prepare("SELECT id, session_id, topic_id, todo_id, stop_intent, settlement_meta_json FROM runs WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC").all(sid)
        .filter(r => batch.has(r.id))
      for (const r of rows) {
        const effectiveStopIntent = Boolean(batch.get(r.id) || r.stop_intent)
        db.prepare('UPDATE runs SET status = ?, ended_at = ?, stop_intent = CASE WHEN ? = 1 THEN 1 ELSE stop_intent END WHERE id = ?')
          .run(RUN_STATUS.stopped, endedAt, effectiveStopIntent ? 1 : 0, r.id)
        if ((r.topic_id || r.todo_id) && !(shuttingDown && !effectiveStopIntent)) {
          const meta = runSettlementMeta.get(r.id) || safeParseJson(r.settlement_meta_json) || {}
          const payload = buildOutboxPayload({
            runId: r.id,
            sessionId: sid,
            topicId: r.topic_id || '',
            todoId: r.todo_id || '',
            meta,
            outcome: RUN_STATUS.stopped,
            stopIntent: effectiveStopIntent,
            assistantText: '',
            reasoningText: '',
            errorText: '',
            failureInfo: null,
            appliedModelId: '',
            appliedEffort: '',
            endedAt,
          }, { curRun: r, finalStatus: RUN_STATUS.stopped, stopIntent: effectiveStopIntent })
          db.prepare(`
            INSERT INTO settlement_outbox (run_id, session_id, topic_id, todo_id, terminal_kind, payload_json, created_at, applied_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
            ON CONFLICT(run_id) DO UPDATE SET terminal_kind = excluded.terminal_kind, payload_json = excluded.payload_json
          `).run(r.id, sid, r.topic_id || '', r.todo_id || '', RUN_STATUS.stopped, JSON.stringify(payload), endedAt)
        }
      }
      return rows
    }, { noWait })
    // G5: a listener may stop again. Retire this batch before notifying either channel.
    pendingQueuedStops.delete(sid)
    for (const r of queued) {
      runModelConfigs.delete(r.id)
      runSettlementMeta.delete(r.id)
      settleWaiter(r.id, RUN_STATUS.stopped, { endedAt })
      emitStopped(sid, r.id, { stopIntent: Boolean(batch.get(r.id) || r.stop_intent) })
    }
    return queued.length
  }

  // #414 The user is ending this card: until the returned function is called, stopping its run also ends the commands
  // that run started in `worktreePath()`, the card's own ('' = it has none). Any other stop leaves them running.
  const endingCards = new Set()
  function endCard({ todoId, worktreePath }) {
    const mark = { todoId: String(todoId || ''), worktreePath }
    endingCards.add(mark)
    return () => endingCards.delete(mark)
  }

  // What stop() asks the adapter to clean up: a topic has no worktree, its leftovers are only logged.
  function reclaimOf(state) {
    const todoId = state?.settlement?.todoId
    const mark = todoId && [...endingCards].find(card => card.todoId === todoId)
    if (mark) return { worktreePath: mark.worktreePath() }
    return state?.stopIntent ? { worktreePath: '' } : null
  }

  async function stop(sessionId, options = {}) {
    const sid = String(sessionId)
    const wantStopIntent = Boolean(options?.stopIntent)
    const topicId = String(options?.topicId || '')
    const state = active.get(sid)
    const batch = fenceQueuedStops(sid, wantStopIntent)
    // Pin an idle session's intent to the last run in this snapshot. A delayed
    // write must not resolve "latest" against work submitted after this stop.
    const activeRunId = String(options?.runId || state?.runId || (wantStopIntent && [...batch.keys()].at(-1)) || '')
    if (state) {
      state.cancelled = true
      if (wantStopIntent) state.stopIntent = true
    }
    const intent = wantStopIntent && recordStopIntent({ runId: activeRunId, sessionId: sid, topicId })
    let deferred = null
    try {
      commitQueuedStops(sid, { noWait: intent?.deferred })
    } catch (err) {
      scheduleQueueRetry()
      if (!isSqliteLockError(err)) throw err
      deferred = { ok: false, stopped: false, deferred: true, error: String(err?.message || err) }
      log.warn?.('[runtime] stopQueued deferred (locked)', { sessionId: sid, error: deferred.error })
    }
    const pending = pendingCancellation(sid)
    if (state || pending) {
      const target = state?.adapter || ownedSessions.get(sid) || resolveAdapter(getSessionRow(sid)?.agent)
      if (target) {
        try {
          if (restoredStops.has(sid)) await waitForStop(sid)
          else {
            const reclaim = reclaimOf(state)
            await (reclaim ? target.cancel(sid, { reclaim }) : target.cancel(sid))
          }
        } catch (err) {
          const message = String(err?.message || err)
          // #254: distinguish an explicit cancel rejection (turn still running, no terminal/outbox/pending stop)
          // from a cancel receipt exception raised after cancel already ended the run or while DB was locked.
          const runRow = activeRunId ? safeGetRun(activeRunId) : null
          const runEnded = Boolean(
            state && (
              active.get(sid) !== state
              || state.terminalCommitted
              || state.terminalPending
            ),
          )
          const cancelEffective = Boolean(
            runEnded
            || runRow?.status === RUN_STATUS.stopped
            || runRow?.status === RUN_STATUS.completed
            || pendingCancellation(sid)
            || (activeRunId ? hasPendingOutboxForRun(activeRunId) : hasPendingOutboxForSession(sid)),
          )
          if (cancelEffective) {
            if (pendingQueuedStops.get(sid) === batch) return { ...deferred, cancelEffective: true, error: message }
            if (wantStopIntent) recordStopIntent({ runId: activeRunId, sessionId: sid, topicId })
            try { flushPendingCommits() } catch {}
            log.warn?.('[runtime] cancel threw after stop took effect; preserving stop intent', { sessionId: sid, runId: activeRunId, error: message })
            return { ok: false, error: message, stopped: true, cancelEffective: true }
          }
          if (state) state.cancelled = false
          if (wantStopIntent) clearStopIntent({ runId: activeRunId, sessionId: sid })
          log.warn?.('[runtime] cancel failed', { error: message })
          return { ...deferred, ok: false, error: message, stopped: false, rejected: true }
        }
      }
    }
    if (pendingQueuedStops.get(sid) === batch) return deferred
    try { flushPendingCommits() } catch {}
    return { ok: true, stopped: Boolean(state || pending) || batch.size > 0 }
  }

  // stop() acknowledges sending the cancellation. Card owners also wait for the
  // adapter's bounded wire cleanup and for the local run to leave the active map.
  async function waitForStop(sessionId) {
    const sid = String(sessionId)
    const state = active.get(sid)
    const target = state?.adapter || ownedSessions.get(sid) || resolveAdapter(getSessionRow(sid)?.agent)
    const previous = restoredStops.get(sid)
    if (previous) {
      // The turn the previous kernel could not confirm went with that kernel's prompt; nothing here can confirm
      // it (a reconnect or resume of the same id is not evidence). Only acknowledgeStop releases it.
      const row = getSessionRow(sid)
      if (row) target?.holdRestoredStop?.({
        sessionId: sid, acpSessionId: previous.acpId, cwd: row.cwd, reason: previous.reason,
        mcpServers: mcpServersFor(sid, safeParseModelConfig(row.model_config_json)),
      })
      return false
    }
    // Older non-ACP adapters have no cancellation deadline. Keep their existing watchdog fallback.
    if (!target?.waitForCancellation && !target?.manifest?.timeouts?.cancelMs) return null
    if (await target?.waitForCancellation?.(sid) === 'abandoned') return false
    if (!state || active.get(sid) !== state) return true
    const graceMs = target?.manifest?.timeouts?.cancelMs ?? DEFAULT_TIMEOUTS.cancelMs
    let timer
    try {
      await Promise.race([state.finished.promise, new Promise(resolve => { timer = setTimeout(resolve, graceMs) })])
      return active.get(sid) !== state
    } finally {
      clearTimeout(timer)
    }
  }

  // A local stopped event can precede the engine's acknowledgement by an arbitrary amount.
  function pendingCancellation(sessionId) {
    const sid = String(sessionId || '')
    return restoredStops.get(sid)?.confirmed.promise || ownedSessions.get(sid)?.pendingCancellation?.(sid) || null
  }

  function stopTarget(sid) {
    // Same adapter resolution as stop() and waitForStop().
    return active.get(sid)?.adapter || ownedSessions.get(sid) || resolveAdapter(getSessionRow(sid)?.agent)
  }

  // Why a stop is still unconfirmed and whether the user may acknowledge it. `held` lists the engine sessions to
  // check; empty while a stop is still inside its cancel grace (waiting can still confirm it).
  function stopStatus(sessionId) {
    const sid = String(sessionId || '')
    const restored = restoredStops.get(sid)
    const held = [
      ...(restored ? [{ acpSessionId: restored.acpId, reason: restored.reason, since: restored.since }] : []),
      ...(stopTarget(sid)?.heldStops?.(sid) || []).filter(s => !restored || s.acpSessionId !== restored.acpId),
    ]
    const pending = Boolean(pendingCancellation(sid))
    return { pending, running: active.has(sid), held, acknowledgeable: pending && held.length > 0 && !active.has(sid) }
  }

  // The user's explicit confirmation that the turns behind an unconfirmed stop have ended (checked on the engine
  // side). Releases the persisted and in-memory stop records; sends nothing to the engine and closes nothing there.
  function acknowledgeStop(sessionId, { acpSessionId = '' } = {}) {
    const sid = String(sessionId || '')
    const status = stopStatus(sid)
    if (status.running) return { ok: false, acknowledged: 0, error: '会话仍在本地运行，请先停止再确认' }
    if (!status.pending) return { ok: true, acknowledged: 0 }
    if (!status.acknowledgeable) return { ok: false, acknowledged: 0, error: '取消仍在等待原回合应答，请稍后再确认' }
    if (acpSessionId && !status.held.some(s => s.acpSessionId === acpSessionId)) {
      return { ok: false, acknowledged: 0, error: '引擎会话 ID 与待确认的停止不一致' }
    }
    let acknowledged = stopTarget(sid)?.acknowledgeStop?.(sid, { acpSessionId })?.acknowledged || 0
    const restored = restoredStops.get(sid)
    if (restored && (!acpSessionId || restored.acpId === acpSessionId)) {
      restoredStops.delete(sid)
      // The adapter's own records were released above; the row now follows whatever is left (normally nothing).
      syncStopRecord(sid, stopTarget(sid))
      restored.confirmed.resolve('acknowledged')
      acknowledged++
    }
    return { ok: true, acknowledged, pending: Boolean(pendingCancellation(sid)) }
  }

  // Only after the core has persisted a maintenance hold. As in shutdown, let execute settle
  // the local turn once, without releasing the adapter's stop records or removing the session.
  function interruptTidy(sessionId) {
    const state = active.get(sessionId)
    if (!state || !['tidy', 'memory-proposal'].includes(getSessionRow(sessionId)?.session_role)) return
    state.cancelled = true
    state.interrupt.resolve({})
  }

  // ACP also owns prompts outside run() (manual compaction, model selection and probes).
  // Cancel those together per adapter. Other adapters only expose per-session cancellation.
  async function shutdown() {
    shuttingDown = true
    const targets = new Set(adapters instanceof Map ? adapters.values() : Object.values(adapters || {}))
    if (adapter) targets.add(adapter)
    const waits = []
    for (const [sid, state] of active) {
      state.cancelled = true
      const target = state.adapter
      if (target?.cancelActivePrompts) targets.add(target)
      else if (target) waits.push(cancelRun(target, sid, state.prompt))
    }
    for (const target of targets) {
      if (target?.cancelActivePrompts) waits.push(target.cancelActivePrompts())
    }
    for (const row of db.prepare("SELECT DISTINCT session_id FROM runs WHERE status = 'queued'").all()) {
      fenceQueuedStops(row.session_id)
      commitQueuedStops(row.session_id)
    }
    await Promise.allSettled(waits)
    // Every stop record reached the database when the adapter created it (watchStops); only the gateway identity is
    // kept, a new kernel issues its own MCP endpoint. Reconcile once more for an adapter this runtime never resolved.
    for (const target of targets) {
      for (const { kernelId } of target?.unconfirmedGatewayStops?.() || []) syncStopRecord(kernelId, target)
    }
    // Opening a session or selecting a model may never complete. Unblock execute()
    // itself so the database, terminal event and HTTP waiter share one settlement.
    const remaining = [...active.values()]
    for (const state of remaining) state.interrupt.resolve({})
    await Promise.all(remaining.map(state => state.finished.promise))
  }

  async function cancelRun(target, sid, prompt) {
    let timer
    const graceMs = target.manifest?.timeouts?.cancelMs ?? DEFAULT_TIMEOUTS.cancelMs
    try {
      await Promise.race([
        Promise.allSettled([target.cancel(sid), prompt]),
        new Promise(resolve => { timer = setTimeout(resolve, graceMs) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  function connect(sessionId, listener) {
    const sid = String(sessionId)
    if (!listeners.has(sid)) listeners.set(sid, new Set())
    listeners.get(sid).add(listener)
    const state = active.get(sid)
    // First frame: the liveness probe in orchestrator.mjs reads exactly this. #70: it also carries the live
    // snapshot; listener registration and the snapshot happen in the same synchronous step, so no delta can fall
    // between them (every later frame is strictly after the snapshot).
    try {
      listener({ event: 'resumed', session_id: sid, isWorking: Boolean(state), runStartedAt: state?.startedAt || 0, queueLength: countQueued(sid), snapshot: liveSnapshot(sid) })
    } catch {}
    let closed = false
    return {
      sessionId: sid,
      run: async (input, options) => { run(sid, input, options) },
      stop: async () => { await stop(sid) },
      resume: async () => {},
      queue: { insert: async () => {}, cancel: async () => {} },
      interactions: { approve: async () => {}, clarify: async () => {} },
      close: () => {
        if (!closed) {
          closed = true
          const set = listeners.get(sid)
          if (set) {
            set.delete(listener)
            if (set.size === 0) listeners.delete(sid)
          }
        }
      },
    }
  }

  function discardAdapterSession(target, sid) {
    ownedSessions.delete(sid)
    try {
      Promise.resolve(target?.discardSession?.(sid)).catch(err => log.warn?.('[runtime] discard failed', { sid, error: String(err) }))
    } catch (err) {
      log.warn?.('[runtime] discard failed', { sid, error: String(err) })
    }
  }

  // #417 Open engine sessions that their engine can close and restore later.
  function parkableSessions() {
    return [...ownedSessions].filter(([sid, target]) => target.canPark?.(sid)).map(([sid]) => sid)
  }

  /** Close an engine session nothing has used for `idleMs`; its next run restores it. `busy()`: the caller's reasons not to. */
  async function parkSession(sessionId, { idleMs = 0, busy = () => false } = {}) {
    const sid = String(sessionId || '')
    const target = ownedSessions.get(sid)
    if (!target?.parkSession) return false
    return target.parkSession(sid, { idleMs, busy: () => active.has(sid) || busy() })
  }

  function remove(sessionId) {
    const sid = String(sessionId)
    // Deleting the session row would delete its stop or in-flight record with it; the session stays until the turn's
    // own reply or the user's confirmation.
    const stopOnRecord = () => {
      const row = restoredStops.has(sid) ? null : getSessionRow(sid)
      return restoredStops.has(sid) || Boolean(row?.pending_acp_stop || row?.inflight_acp_prompt)
    }
    const state = active.get(sid)
    // A running turn is cancelled first (below); anything else on record refuses straight away.
    if (state ? restoredStops.has(sid) || Boolean(getSessionRow(sid)?.pending_acp_stop) : stopOnRecord()) {
      throw new Error('上一回合尚未确认停止，已保留会话')
    }
    if (state) {
      state.cancelled = true
      // Wait for a racing session/new or a pending cancel to unwind before discarding.
      try { Promise.resolve(state.adapter?.cancel?.(sid)).catch(() => {}) } catch {}
      // The cancel just recorded a gateway stop (synchronously): keep the session and that record.
      if (stopOnRecord()) throw new Error('上一回合尚未确认停止，已保留会话')
      state.removed = true
    } else if (ownedSessions.has(sid)) {
      discardAdapterSession(ownedSessions.get(sid), sid)
    }
    const existingRuns = db.prepare("SELECT id FROM runs WHERE session_id = ? AND status IN ('running','queued')").all(sid)
    for (const r of existingRuns) {
      settleWaiter(r.id)
      runModelConfigs.delete(r.id)
      runSettlementMeta.delete(r.id)
      pendingKernelCommits.delete(r.id)
      assistantByRun.delete(r.id)
      reasoningByRun.delete(r.id)
      toolsByRun.delete(r.id)
    }
    for (const [rid, rec] of [...pendingKernelCommits.entries()]) {
      if (rec.sessionId === sid) pendingKernelCommits.delete(rid)
    }
    pendingStopIntents.delete(sid)
    withKernelTx(db, () => {
      db.prepare('DELETE FROM settlement_outbox WHERE session_id = ?').run(sid)
      db.prepare('DELETE FROM messages WHERE session_id = ?').run(sid)
      db.prepare('DELETE FROM runs WHERE session_id = ?').run(sid)
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sid)
    })
    pendingQueuedStops.delete(sid)
    listeners.delete(sid)
    hydratedSessions.delete(sid)
    sessionModelConfigs.delete(sid)
    sessionModelStates.delete(sid)
    sessionUsageStates.delete(sid)
    try {
      onSessionRemoved?.(sid)
    } catch (err) {
      log.warn?.('[runtime] onSessionRemoved failed', { sessionId: sid, error: String(err?.message || err) })
    }
    return { ok: true }
  }

  function rename(sessionId, title) {
    db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(String(title).slice(0, 500), String(sessionId))
    return { ok: true }
  }

  function archive(sessionId, archived = true) {
    db.prepare('UPDATE sessions SET archived = ? WHERE id = ?').run(archived ? 1 : 0, String(sessionId))
    return { ok: true }
  }

  function setWorkspace(sessionId, cwd) {
    db.prepare('UPDATE sessions SET cwd = ? WHERE id = ?').run(String(cwd), String(sessionId))
    return { ok: true }
  }

  function setCategory(sessionId, categoryId) {
    db.prepare('UPDATE sessions SET category_id = ? WHERE id = ?').run(categoryId ?? null, String(sessionId))
    return { ok: true }
  }

  function hasLiveSession(sessionId) {
    const sid = String(sessionId || '')
    if (!sid || !hydratedSessions.has(sid)) return false
    const row = getSessionRow(sid)
    if (!row) return false
    const target = resolveAdapter(row.agent)
    if (typeof target?.hasSession === 'function') return Boolean(target.hasSession(sid))
    return true
  }

  return {
    db,
    createSession, listSessions, getSession, getSessionProcessInfo, liveSnapshot, messages, settlementMessages, run, stop, endCard, waitForStop, pendingCancellation, connect,
    stopStatus, acknowledgeStop, pendingStopSessions, interruptTidy,
    getRun, findTopicRunByMessageId, getLatestRunForSession, getOutboxEntry, listPendingOutbox, markOutboxApplied,
    commitExternalOutbox, hasPendingOutboxForTodo, removeTodoOutbox,
    clearOldRunInputs, pruneAppliedOutbox, listOutboxRunIds, compactOldMessages, reclaimSpace,
    recordStopIntent, clearStopIntent, updateRunSettlementMeta,
    flushPendingCommits, getAuthoritativeRunState,
    remove, rename, archive, setWorkspace, setCategory,
    setSessionModelConfig, getSessionModelConfig, getSessionModelState, hasLiveSession, getSessionContext,
    parkableSessions, parkSession, isParked: sessionId => Boolean(ownedSessions.get(String(sessionId))?.isParked?.(String(sessionId))),
    setMigrationGuard(fn) { migrationGuard = fn },
    setColdPromptProvider(fn) { coldPromptProvider = fn },
    isRunning: sessionId => active.has(String(sessionId)),
    runSequence: () => runSequence,
    hasPendingRuns: () => active.size > 0 || Boolean(db.prepare("SELECT 1 FROM runs WHERE status IN ('queued','running') LIMIT 1").get()),
    async runProposal(sid, prompt, options) {
      const proposal = { prompt, reply: '', toolCalls: 0 }
      const result = await run(sid, prompt, { ...options, wait: true, [proposalTurn]: proposal })
      return { ...result, reply: proposal.reply, toolCalls: proposal.toolCalls }
    },
    canRunToolFree(engine) {
      const target = lookupAdapter(engine)
      return target?.gatesAllTools === true && !['needs-auth', 'not-installed', 'error'].includes(target.health?.()?.state)
    },
    reconciledOnBoot,
    pump, shutdown,
    close() {
      clearTimeout(queueRetryTimer)
      let flushed = false
      try { flushed = flushPendingCommits().remaining === 0 } catch {}
      for (const runId of waiters.keys()) settleWaiter(runId)
      try { db.close() } catch { return false }
      return flushed
    },
  }
}
