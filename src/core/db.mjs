// Native SQLite storage engine for infinite-code (node:sqlite, zero external dependencies).
// Stores all workbench state in `<dataDir>/infinite-code.sqlite`.
import { DatabaseSync } from 'node:sqlite'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { logDirStats } from './log-retention.mjs'
import { dirname, join, resolve, sep } from 'node:path'
import {
  DEFAULT_CONTEXT_WARN_PERCENT,
  collectModelWindowsMap,
  normalizeContextWarnPercent,
  parseContextWindow,
} from '../shared/context-window.mjs'
import { buildReplyLengthMeta, countReplyChars, DEFAULT_CHIEF_REPLY_MAX_CHARS, normalizeChiefReplyMaxChars } from '../shared/reply-length.mjs'
import { parseTopicNumberQuery } from '../shared/topic-code.mjs'
import { redactText } from '../shared/redact.mjs'
import { iterateRows, runInBatches } from '../shared/sqlite-rows.mjs'
import { DEFAULT_TEST_GATE_TIMEOUT_SEC, WAL_SIZE_LIMIT_BYTES, clampTestGateTimeoutSec } from '../shared/limits.mjs'
import {
  MAX_BRIEF_TEXT_CHARS,
  MAX_CHARTER_CHARS,
  MAX_CLONE_ROOT_CHARS,
  MAX_DOCUMENT_CONTENT_CHARS,
  MAX_LAST_ERROR_CHARS,
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_TITLE_CHARS,
  MAX_QUEUED_TEXT_CHARS,
  MAX_SPEC_CHARS,
  MAX_SYSTEM_PROMPT_CHARS,
  MAX_TITLE_CHARS,
  MAX_TODO_PROGRESS_CHARS,
  MAX_TOPIC_MESSAGE_CHARS,
  MAX_TOPIC_TITLE_CHARS,
  PROJECT_TEXT_LIMITS,
  assertMaxLength,
  clampAgentTodos,
  clampBrief,
  clampBuildChat,
  clampDiffs,
  clampQuestion,
  clampTags,
  clampText,
  clampTimeline,
} from './diff-budget.mjs'
import { ARTIFACT_SCHEMA_SQL, createArtifactRows } from './artifact-store.mjs'
import { RUN_LOG_SCHEMA_SQL, RUN_LOG_SEQ_KV_PREFIX, RUN_LOG_TABLE, createRunLogStore, isRunRow, mergeBuildChat, migrateRunLogRows, runLogSeqKvKey } from './run-log-store.mjs'
import {
  CARD_SCHEMA_VERSION,
  CARD_TERMINAL_STATUSES,
  cardAlreadyClosedError,
  cardNotFoundError,
  cardSchemaError,
  cardStaleOfferError,
  generateCardId,
  generateCardObservationId,
  generateLifecycleId,
  generateOfferId,
  normalizeCardKind,
  normalizeCardStatus,
} from './cards.mjs'
import { duplicateGroups, memoryConflicts, similarMemories, staleCandidates, summarizeMemoryGovernance } from './memory-governance.mjs'
import { buildDocumentIndex, documentInReadScope, summarizeDocumentContent } from './document-index.mjs'
import { queryKnowledge } from './knowledge-search.mjs'
import { ACCOUNT_COLUMNS, ACCOUNT_SCHEMA_SQL, accountFilter, createAccountStore, onlyAccount } from './accounts.mjs'
import { createTidyStore } from './memory-tidy-store.mjs'
import { memoryInScope } from './knowledge-scope.mjs'
import { buildMemoryHome, projectConvention } from './memory-home.mjs'
import { createMemoryFts, memoryFtsTables, memoryRelevanceEnabled } from './memory-fts.mjs'
import {
  ATTACHMENT_REF_SCOPED_TABLES,
  attachmentRefTables,
  createAttachmentRefIndex,
} from './attachment-refs.mjs'
import { normalizeTodoKind } from './text-deliverable.mjs'
import { ensureAdhocWorkspace, normalizeProjectMode } from './project-setup.mjs'
import {
  READD_GUARD_WINDOW_MS,
  READD_SIMILARITY_THRESHOLD,
  READD_USER_COVERAGE_BYPASS,
  collapseText,
  escapeLike,
  memoryContentHash,
  memoryLineCoverage,
  memoryWordSimilarity,
  normalizeMemoryKey,
  redactMemoryFields,
  tidyText,
} from './memory-ops.mjs'
import {
  annotateCooldowns,
  normalizeAuthMode,
  normalizeCooldownMinutes,
  normalizeModelConfigs,
  normalizeQuotaCooldownMinutes,
  QUOTA_COOLDOWN_CATEGORY,
} from './failover.mjs'
import { TODO_PHASES } from './state-machine.mjs'
import { assertNoPendingRestore } from './restore-marker.mjs'
import { openSupportedDatabase } from './database-failure.mjs'
import { BACKUP_DATABASES } from './backup.mjs'
import { listUnknownAttachmentFiles, removeAttachment, resolveAttachmentFilePath } from '../attachments.mjs'
import { PROJECT_AVATAR_FILE_RE, buildProjectAvatarUrl, unlinkProjectAvatarFile } from '../project-avatars.mjs'
import { MAX_ALLOWED_HOSTS, MAX_ALLOWED_HOSTS_CHARS, normalizeAllowedHostsInput } from '../http.mjs'
import { applyMemoryBudget, budgetNoticeEntry, estimateIndexChars, memoryContentLimit, resolveMemoryBudget } from '../shared/memory-budget.mjs' // #62

export const DB_FILENAME = 'infinite-code.sqlite'

const DEFAULT_BUILTINS = Object.freeze([
  {
    id: 'agent-chief',
    name: '总管',
    role: 'chief',
    roleLabel: '工作台总管',
    avatar: 'chief',
    description: '统筹项目规划、拆卡派工、验收合入与全局记忆沉淀。',
    harness: 'hermes-acp',
    authMode: 'native',
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
  },
  {
    id: 'agent-builder',
    name: '主程',
    role: 'builder',
    roleLabel: '全栈开发主程',
    avatar: 'builder',
    description: '在独立 Git worktree 中实现功能、补齐测试并自验门禁。',
    harness: 'codex-acp',
    authMode: 'native',
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
  },
  {
    id: 'agent-reviewer',
    name: '审查官',
    role: 'reviewer',
    roleLabel: '独立代码审查',
    avatar: 'reviewer',
    description: '以只读视角独立复核代码变更、安全边界与测试实证，给出 VERDICT。',
    harness: 'claude-acp',
    authMode: 'native',
    sandbox: 'read-only',
    approvalPolicy: 'never',
  },
  {
    id: 'agent-assistant',
    name: '日常助理',
    role: 'custom',
    roleLabel: '日常杂务',
    avatar: 'assistant',
    description: '处理与项目无关的杂项：写文档、做 PPT、剪视频、资料调研。',
    harness: 'hermes-acp',
    followsDefaultHarness: true,
    authMode: 'native',
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
  },
])

// #71: stable ids of the agents seeded into an empty agents table (migration prunes these placeholders).
export const DEFAULT_BUILTIN_AGENT_IDS = Object.freeze(DEFAULT_BUILTINS.map(a => a.id))

function safeParseJson(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

// Normalize development-era deliveries on read without rewriting unrelated cards at startup.
function readDeliverable(raw) {
  const value = safeParseJson(raw, null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  delete value.artifacts
  return Object.keys(value).length ? value : null
}

function nowMs() {
  return Date.now()
}

function genId(prefix) {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}

const DEFAULT_STALL_WARN_MS = 10 * 60 * 1000
const DEFAULT_STALL_HEAL_MS = 30 * 60 * 1000
const DEFAULT_STALL_COOLDOWN_MS = 5 * 60 * 1000
export const DEFAULT_STALL_TOOL_NO_PROGRESS_MS = 15 * 60 * 1000
export const DEFAULT_STALL_TOOL_MAX_MS = 4 * 60 * 60 * 1000

export const DEFAULT_TOPIC_AUTO_ARCHIVE_DAYS = 30
const clampArchiveDays = (v, fallback = DEFAULT_TOPIC_AUTO_ARCHIVE_DAYS) => {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n >= 1 ? Math.min(365, n) : fallback
}
export const DEFAULT_QUOTA_FAIL_LIMIT = 3
export const DEFAULT_QUOTA_PROBE_INTERVAL_MS = 30 * 60 * 1000

function clampQuotaFailLimit(raw, fallback = DEFAULT_QUOTA_FAIL_LIMIT) {
  const n = Math.floor(Number(raw))
  return Number.isFinite(n) && n >= 1 ? Math.min(20, n) : fallback
}

function clampQuotaProbeMs(raw, fallback = DEFAULT_QUOTA_PROBE_INTERVAL_MS) {
  const n = Math.floor(Number(raw))
  return Number.isFinite(n) && n > 0 ? Math.max(60 * 1000, Math.min(24 * 60 * 60 * 1000, n)) : fallback
}

function ensureColumn(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all()
  if (!cols.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    return true
  }
  return false
}

// Run fn inside a savepoint: works on its own and nested in a caller's transaction; a throw rolls back all of it.
// Take a write lock up front (BEGIN IMMEDIATE) when not already inside a transaction so concurrent connections wait
// on busy_timeout instead of colliding on lock upgrade (works on Node >=22.13 without relying on db.isTransaction).
function withSavepoint(db, name, fn) {
  let startOuter = false
  try { db.exec('BEGIN IMMEDIATE'); startOuter = true } catch (err) {
    if (!/within a transaction/i.test(String(err?.message || err))) throw err
  }
  try {
    db.exec(`SAVEPOINT ${name}`)
    const out = fn()
    db.exec(`RELEASE ${name}`)
    if (startOuter) db.exec('COMMIT')
    return out
  } catch (err) {
    try { db.exec(`ROLLBACK TO ${name}`); db.exec(`RELEASE ${name}`) } catch {}
    if (startOuter) { try { db.exec('ROLLBACK') } catch {} }
    throw err
  }
}

// Topic numbers (T-01 …): permanent and never reused. A monotonic counter in kv_state hands them out; MAX(number)
// backs it up if the counter row is ever lost, and a partial unique index rules out duplicates.
export const TOPIC_NUMBER_COUNTER_KEY = 'topic_number_counter'

function topicNumberCounter(db) {
  const row = db.prepare('SELECT value_json FROM kv_state WHERE key = ?').get(TOPIC_NUMBER_COUNTER_KEY)
  const n = Math.floor(Number(safeParseJson(row?.value_json, 0)))
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

function setTopicNumberCounter(db, n) {
  db.prepare(`
    INSERT INTO kv_state (key, value_json, updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(TOPIC_NUMBER_COUNTER_KEY, JSON.stringify(n), nowMs())
}

function lastTopicNumber(db) {
  const max = Number(db.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM topics').get()?.n || 0)
  return Math.max(topicNumberCounter(db), max)
}

/** The next topic number; advances the counter. Call inside the savepoint of the write that uses it. */
function allocateTopicNumber(db) {
  const n = lastTopicNumber(db) + 1
  setTopicNumberCounter(db, n)
  return n
}

/**
 * Startup migration (idempotent): topics without a number (an older database, or a row written by another path) get
 * one in created_at ASC, id ASC order — archived ones included — after any number already handed out. Only `number`
 * is written: updated_at, messages and cards stay as they are, so list order does not change.
 */
function ensureTopicNumbers(db) {
  if (!db.prepare('SELECT 1 FROM topics WHERE number <= 0 LIMIT 1').get()) return 0
  return withSavepoint(db, 'topic_numbers', () => {
    const pending = db.prepare('SELECT id FROM topics WHERE number <= 0 ORDER BY created_at ASC, id ASC').all()
    if (!pending.length) return 0
    const assign = db.prepare('UPDATE topics SET number = ? WHERE id = ?')
    let n = lastTopicNumber(db)
    for (const row of pending) assign.run(++n, row.id)
    setTopicNumberCounter(db, n)
    return pending.length
  })
}

const MAX_TOPIC_ERROR_CHARS = 500

// The last unresolved run fault of a topic (topics.last_error_json): short redacted fields only, never a transcript.
function normalizeTopicLastError(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const str = (value, max) => clampText(redactText(String(value ?? '').trim()), max)
  const error = str(raw.error, MAX_TOPIC_ERROR_CHARS)
  const errorCode = str(raw.errorCode, 80)
  if (!error && !errorCode) return null
  return {
    error,
    errorCode,
    runId: str(raw.runId, 120),
    sessionId: str(raw.sessionId, 160),
    messageId: str(raw.messageId, 120),
    at: Math.max(0, Math.floor(Number(raw.at) || 0)),
  }
}

// #185 Page cache of the core database connection (per connection, not stored in the file). A card row carries its
// diff and conversation JSON in overflow pages (~70 KB per row in production), and the columns the board reads sit
// after them, so one board page walks ~10 MB of pages. SQLite's 2 MB default re-read those from the OS on every
// get-state; 32 MB keeps a board page in memory. Allocated lazily, so a small database never reaches it.
export const CORE_DB_CACHE_KIB = 32 * 1024

// #187 Durability of the core database connection: synchronous = NORMAL. A decision the user made (task #187,
// follow-up B of #185), not a default to revisit; the SQLite default it replaces is FULL. Per connection, not stored
// in the file.
//   FULL    every commit waits for an fsync of the WAL.
//   NORMAL  a commit is written to the WAL without an fsync; the WAL is synced when it is checkpointed.
// What NORMAL keeps (WAL mode): the database is never corrupted, and a crash or kill of this process loses nothing
// that was committed (the data is already with the operating system).
// What it gives up: after a power cut or an operating-system crash the last commits that were not yet synced can be
// missing. The database then reopens intact at a slightly earlier state, each transaction all or nothing (so the
// run-log migration is either done or not started). Card state may trail Git by those commits; Git itself is not
// affected. To go back, set this to 'FULL'; nothing else has to change.
export const CORE_DB_SYNCHRONOUS = 'NORMAL'

function initSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};
    PRAGMA synchronous = ${CORE_DB_SYNCHRONOUS};
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA cache_size = -${CORE_DB_CACHE_KIB};

    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      chief_agent_id TEXT NOT NULL DEFAULT 'agent-chief',
      max_concurrent_builds INTEGER NOT NULL DEFAULT 2,
      default_harness TEXT NOT NULL DEFAULT 'hermes-acp',
      default_clone_root TEXT NOT NULL DEFAULT '',
      charter TEXT NOT NULL DEFAULT '',
      memory_enabled INTEGER NOT NULL DEFAULT 1,
      onboarding_completed INTEGER NOT NULL DEFAULT 0,
      retention_days INTEGER NOT NULL DEFAULT 30,
      confirm_unreviewed_merge INTEGER NOT NULL DEFAULT 1,
      build_stall_watchdog INTEGER NOT NULL DEFAULT 1,
      build_stall_warn_ms INTEGER NOT NULL DEFAULT ${DEFAULT_STALL_WARN_MS},
      build_stall_heal_ms INTEGER NOT NULL DEFAULT ${DEFAULT_STALL_HEAL_MS},
      build_stall_cooldown_ms INTEGER NOT NULL DEFAULT ${DEFAULT_STALL_COOLDOWN_MS},
      context_warn_percent INTEGER NOT NULL DEFAULT ${DEFAULT_CONTEXT_WARN_PERCENT},
      chief_reply_max_chars INTEGER NOT NULL DEFAULT ${DEFAULT_CHIEF_REPLY_MAX_CHARS},
      updated_at INTEGER NOT NULL
    );

    -- Only delivery metadata lives here. Never persist request/response bodies or headers.
    CREATE TABLE IF NOT EXISTS notification_deliveries (
      id INTEGER PRIMARY KEY,
      channel TEXT NOT NULL,
      subject TEXT NOT NULL,
      event TEXT NOT NULL,
      group_key TEXT NOT NULL,
      failure_codes TEXT NOT NULL DEFAULT '[]',
      at INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 1,
      outcome TEXT NOT NULL DEFAULT 'queued',
      status INTEGER NOT NULL DEFAULT 0,
      elapsed_ms INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_notification_group ON notification_deliveries(channel, subject, group_key, at);

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      accent TEXT NOT NULL DEFAULT '#3b82f6',
      description TEXT NOT NULL DEFAULT '',
      repo_path TEXT NOT NULL DEFAULT '',
      github_repo TEXT NOT NULL DEFAULT '',
      remote_url TEXT NOT NULL DEFAULT '',
      default_branch TEXT NOT NULL DEFAULT 'main',
      test_command TEXT NOT NULL DEFAULT '',
      owner_agent_id TEXT NOT NULL DEFAULT '',
      reviewer_agent_id TEXT NOT NULL DEFAULT '',
      auto_dispatch INTEGER NOT NULL DEFAULT 1,
      auto_answer_routine INTEGER NOT NULL DEFAULT 0,
      auto_merge_after_review INTEGER NOT NULL DEFAULT 0,
      require_human_for_deploy INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'builder',
      role_label TEXT NOT NULL DEFAULT '',
      avatar TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      harness TEXT NOT NULL DEFAULT 'hermes-acp',
      auth_mode TEXT NOT NULL DEFAULT 'isolated' CHECK (auth_mode IN ('isolated', 'native', 'custom')),
      profile TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      effort TEXT NOT NULL DEFAULT '',
      sandbox TEXT NOT NULL DEFAULT 'workspace-write',
      approval_policy TEXT NOT NULL DEFAULT 'on-request',
      base_url TEXT NOT NULL DEFAULT '',
      custom_model INTEGER NOT NULL DEFAULT 0,
      system_prompt TEXT NOT NULL DEFAULT '',
      model_configs_json TEXT NOT NULL DEFAULT '[]',
      auto_fallback INTEGER NOT NULL DEFAULT 1,
      model_cooldown_minutes INTEGER NOT NULL DEFAULT 60,
      quota_cooldown_minutes INTEGER NOT NULL DEFAULT 360,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS config_cooldowns (
      agent_id TEXT NOT NULL,
      config_id TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'unknown',
      reason TEXT NOT NULL DEFAULT '',
      failed_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (agent_id, config_id),
      FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'global',
      scope_id TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'general',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'approved',
      source_todo_id TEXT NOT NULL DEFAULT '',
      source_topic_id TEXT NOT NULL DEFAULT '',
      author_agent_id TEXT NOT NULL DEFAULT '',
      review_note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, scope_id, status);

    CREATE TABLE IF NOT EXISTS topics (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      project_id TEXT NOT NULL DEFAULT '',
      chief_agent_id TEXT NOT NULL DEFAULT 'agent-chief',
      session_id TEXT NOT NULL DEFAULT '',
      executor_agent_id TEXT NOT NULL DEFAULT '',
      executor_sessions_json TEXT NOT NULL DEFAULT '{}',
      active_config_id TEXT NOT NULL DEFAULT '',
      autopilot INTEGER NOT NULL DEFAULT 0,
      brief_json TEXT NOT NULL DEFAULT '{}',
      waiting_json TEXT,
      running INTEGER NOT NULL DEFAULT 0,
      active_run_id TEXT NOT NULL DEFAULT '',
      last_message_at INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_topics_project ON topics(project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS topic_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      topic_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      run_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (topic_id) REFERENCES topics(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_topic_messages_topic ON topic_messages(topic_id, seq);

    CREATE TABLE IF NOT EXISTS topic_queue (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      text TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      position INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'queued',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (topic_id) REFERENCES topics(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_topic_queue_topic ON topic_queue(topic_id, position ASC, created_at ASC);

    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      number INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      spec TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'code',
      phase TEXT NOT NULL DEFAULT 'todo',
      topic_id TEXT NOT NULL DEFAULT '',
      agent_id TEXT NOT NULL DEFAULT '',
      reviewer_agent_id TEXT NOT NULL DEFAULT '',
      active_config_id TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      review_session_id TEXT NOT NULL DEFAULT '',
      worktree_path TEXT NOT NULL DEFAULT '',
      branch_name TEXT NOT NULL DEFAULT '',
      base_branch TEXT NOT NULL DEFAULT 'main',
      base_sha TEXT NOT NULL DEFAULT '',
      review_sha TEXT NOT NULL DEFAULT '',
      merge_commit_sha TEXT NOT NULL DEFAULT '',
      plan_json TEXT,
      acceptance_json TEXT NOT NULL DEFAULT '[]',
      question_json TEXT,
      diffs_json TEXT NOT NULL DEFAULT '[]',
      diff_stat_json TEXT NOT NULL DEFAULT '{}',
      test_gate_json TEXT,
      review_json TEXT,
      timeline_json TEXT NOT NULL DEFAULT '[]',
      build_chat_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      last_error TEXT NOT NULL DEFAULT '',
      rework_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_todos_project_phase ON todos(project_id, phase, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_todos_session ON todos(session_id);

    CREATE TABLE IF NOT EXISTS todo_watches (
      todo_id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (todo_id) REFERENCES todos(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_todo_watches_topic ON todo_watches(topic_id);

    CREATE TABLE IF NOT EXISTS todo_queue (
      id TEXT PRIMARY KEY,
      todo_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      config_id TEXT NOT NULL DEFAULT '',
      with_plan INTEGER NOT NULL DEFAULT 0,
      fresh INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'queued',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (todo_id) REFERENCES todos(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_todo_queue_order ON todo_queue(status, priority DESC, created_at ASC);

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL DEFAULT '',
      topic_id TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'note',
      content TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_documents_scope ON documents(project_id, topic_id, todo_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_documents_order ON documents(updated_at DESC, created_at DESC, id ASC);

    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL,
      frequency TEXT NOT NULL DEFAULT 'daily',
      hour INTEGER NOT NULL DEFAULT 9,
      minute INTEGER NOT NULL DEFAULT 0,
      weekday INTEGER NOT NULL DEFAULT 1,
      run_at_iso TEXT NOT NULL DEFAULT '',
      timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
      agent_id TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      note TEXT NOT NULL DEFAULT '',
      next_run_at INTEGER NOT NULL DEFAULT 0,
      last_run_at INTEGER NOT NULL DEFAULT 0,
      last_status TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run_at);

    CREATE TABLE IF NOT EXISTS quota_providers (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      harness TEXT NOT NULL DEFAULT '',
      auth_mode TEXT NOT NULL DEFAULT 'native',
      credential_path TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      base_url TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      status_json TEXT NOT NULL DEFAULT '{}',
      last_checked_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage_records (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL DEFAULT '',
      run_id TEXT NOT NULL DEFAULT '',
      topic_id TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_id TEXT NOT NULL DEFAULT '',
      harness TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      is_estimated INTEGER NOT NULL DEFAULT 0,
      recorded_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_usage_recorded_at ON usage_records(recorded_at DESC);

    CREATE TABLE IF NOT EXISTS wake_log (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL DEFAULT '',
      trigger TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'sent',
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wake_log_created ON wake_log(created_at DESC);

    CREATE TABLE IF NOT EXISTS kv_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- #75 quota pause ledger, one row per pause episode of one agent. resumed_at = 0 while the pause is active;
    -- resumed_by = user | auto_probe | cooldown_expired records how it was lifted (the audit trail).
    CREATE TABLE IF NOT EXISTS quota_pauses (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      paused_at INTEGER NOT NULL,
      until_ms INTEGER NOT NULL DEFAULT 0,
      config_count INTEGER NOT NULL DEFAULT 0,
      resumed_at INTEGER NOT NULL DEFAULT 0,
      resumed_by TEXT NOT NULL DEFAULT '',
      resume_note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_quota_pauses_agent ON quota_pauses(agent_id, resumed_at);
    CREATE INDEX IF NOT EXISTS idx_quota_pauses_paused ON quota_pauses(paused_at DESC);

    CREATE TABLE IF NOT EXISTS todo_counters (
      project_id TEXT PRIMARY KEY,
      next_number INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS memory_tokens (
      token TEXT PRIMARY KEY,
      todo_id TEXT NOT NULL DEFAULT '',
      topic_id TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_id TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      original_name TEXT NOT NULL DEFAULT '',
      mime TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL UNIQUE,
      width INTEGER,
      height INTEGER,
      rel_path TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'general',
      reuse_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_attachments_sha256 ON attachments(sha256);
    CREATE INDEX IF NOT EXISTS idx_attachments_created ON attachments(created_at DESC);
  `)

  // Backward-compatible migrations for pre-existing / migrated databases
  ensureColumn(db, 'settings', 'confirm_unreviewed_merge', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'settings', 'build_stall_watchdog', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'settings', 'build_stall_warn_ms', `INTEGER NOT NULL DEFAULT ${DEFAULT_STALL_WARN_MS}`)
  ensureColumn(db, 'settings', 'build_stall_heal_ms', `INTEGER NOT NULL DEFAULT ${DEFAULT_STALL_HEAL_MS}`)
  ensureColumn(db, 'settings', 'build_stall_cooldown_ms', `INTEGER NOT NULL DEFAULT ${DEFAULT_STALL_COOLDOWN_MS}`)
  ensureColumn(db, 'settings', 'context_warn_percent', `INTEGER NOT NULL DEFAULT ${DEFAULT_CONTEXT_WARN_PERCENT}`)
  ensureColumn(db, 'settings', 'chief_reply_max_chars', `INTEGER NOT NULL DEFAULT ${DEFAULT_CHIEF_REPLY_MAX_CHARS}`)
  ensureColumn(db, 'projects', 'require_human_for_deploy', 'INTEGER NOT NULL DEFAULT 1')
  // #60: project mode (repo = Git repository, workspace = plain folder, no git). ADD COLUMN … DEFAULT 'repo'
  // backfills every existing row; the UPDATE repairs any out-of-range value. Both are idempotent.
  ensureColumn(db, 'projects', 'mode', "TEXT NOT NULL DEFAULT 'repo'")
  ensureColumn(db, 'projects', 'system_key', 'TEXT')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_system_key ON projects(system_key)')
  db.exec("UPDATE projects SET mode = 'repo' WHERE mode IS NULL OR mode NOT IN ('repo', 'workspace')")
  ensureColumn(db, 'topics', 'model_state_json', 'TEXT')
  ensureColumn(db, 'topics', 'executor_agent_id', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'topics', 'executor_sessions_json', "TEXT NOT NULL DEFAULT '{}'")
  // #77: user-pinned topics sort first in every topic list. Index created after the column exists so
  // pre-#77 databases (column added just above) get it too.
  ensureColumn(db, 'topics', 'pinned', 'INTEGER NOT NULL DEFAULT 0')
  db.exec('CREATE INDEX IF NOT EXISTS idx_topics_pinned ON topics(archived, pinned DESC, updated_at DESC)')
  // #59 scale: the watchdog / boot reconciliation filter on phase alone; the (project_id, phase, …) index can't seek
  // on that, so every tick scanned the whole table. (The topic page reuses idx_topics_pinned.)
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_phase_updated ON todos(phase, updated_at DESC)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_counts ON todos(archived, project_id, topic_id, phase)')
  // #185 board page (listTodosPage without a project): filter and order come from this index alone, so only the
  // rows of the returned page are read. Without it the planner seeks idx_todos_counts on archived and fetches every
  // matching row (through its overflow pages) just to sort by updated_at.
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_board ON todos(archived, phase, updated_at DESC, id DESC)')
  // #187 run-log rows of a card, one SQL row each, out of todos.build_chat_json (layout: run-log-store.mjs).
  db.exec(RUN_LOG_SCHEMA_SQL)
  // #59 topic archive audit: who/when on the row, every archive/restore as one log row (never deleted).
  ensureColumn(db, 'topics', 'archived_at', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'topics', 'archived_by', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'topics', 'restored_at', 'INTEGER NOT NULL DEFAULT 0')
  db.exec(`
    CREATE TABLE IF NOT EXISTS topic_archive_log (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'user',
      reason TEXT NOT NULL DEFAULT '',
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_topic_archive_log_created ON topic_archive_log(created_at DESC);
  `)
  ensureColumn(db, 'settings', 'topic_auto_archive', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'settings', 'topic_auto_archive_days', 'INTEGER NOT NULL DEFAULT 30')
  ensureColumn(db, 'todos', 'model_state_json', 'TEXT')
  ensureColumn(db, 'todos', 'deliverable_json', 'TEXT')
  ensureColumn(db, 'todos', 'deploy_approved_at', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'todos', 'unreviewed_merge_ask_sha', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'attachments', 'reuse_count', 'INTEGER NOT NULL DEFAULT 0')
  // #53: why a card waits in the build queue, and the resume instruction to replay when a slot frees.
  ensureColumn(db, 'todo_queue', 'reason', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'todo_queue', 'resume_json', "TEXT NOT NULL DEFAULT ''")
  // Instructions that arrive while a start row (resume_json empty) waits; sent with that startBuild.
  ensureColumn(db, 'todo_queue', 'start_notes_json', "TEXT NOT NULL DEFAULT ''")
  // #75: quota gate settings and the per-card quota-failure guard.
  ensureColumn(db, 'settings', 'quota_fail_limit', `INTEGER NOT NULL DEFAULT ${DEFAULT_QUOTA_FAIL_LIMIT}`)
  ensureColumn(db, 'settings', 'quota_auto_resume', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'settings', 'quota_probe_interval_ms', `INTEGER NOT NULL DEFAULT ${DEFAULT_QUOTA_PROBE_INTERVAL_MS}`)
  ensureColumn(db, 'settings', 'quota_auto_refresh_min', 'INTEGER NOT NULL DEFAULT 15')
  ensureColumn(db, 'todos', 'quota_fail_count', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'todos', 'quota_blocked_at', 'INTEGER NOT NULL DEFAULT 0')
  // #79: AUTO (autopilot) default for newly created topics. Only new topics read it; existing
  // topics.autopilot values are never rewritten by this migration.
  ensureColumn(db, 'settings', 'new_topic_autopilot_default', 'INTEGER NOT NULL DEFAULT 1')
  // #334: the Chief may draw wishrun-visual blocks (bar / line / steps) in its replies.
  ensureColumn(db, 'settings', 'chief_visual_blocks_enabled', 'INTEGER NOT NULL DEFAULT 1')
  // #71: extra Host-header allowlist (comma-separated hostnames) for /api/*; '' = loopback/LAN behaviour unchanged.
  // Read once at kernel start (main.mjs) and merged with --allowed-hosts / INFINITE_CODE_ALLOWED_HOSTS.
  ensureColumn(db, 'settings', 'allowed_hosts', "TEXT NOT NULL DEFAULT ''")
  // #72: single-user login. Off by default (auth_enabled = 0 → no request is gated). These columns are never part
  // of mapSettings / get-state / save-settings: only src/auth.mjs reads them (getAuthConfig, per request) and only
  // the /api/auth/* routes write them (updateAuthConfig). auth_password_hash format: see src/auth.mjs header.
  ensureColumn(db, 'settings', 'auth_enabled', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'settings', 'auth_username', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'settings', 'auth_password_hash', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'settings', 'auth_session_days', 'INTEGER NOT NULL DEFAULT 7')
  ensureColumn(db, 'settings', 'auth_secret', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'settings', 'notify_popup', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'settings', 'notify_sound', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'settings', 'notify_browser', 'INTEGER NOT NULL DEFAULT 0')
  // Private channel credentials are intentionally excluded from mapSettings and state snapshots.
  ensureColumn(db, 'settings', 'notifications_json', "TEXT NOT NULL DEFAULT '{}'")
  // Orca-inspired soul/memory/scheduling schema additions (all additive & idempotent).
  ensureColumn(db, 'settings', 'max_auto_reworks', 'INTEGER NOT NULL DEFAULT 3')
  ensureColumn(db, 'settings', 'test_gate_timeout_sec', `INTEGER NOT NULL DEFAULT ${DEFAULT_TEST_GATE_TIMEOUT_SEC}`)
  ensureColumn(db, 'projects', 'test_timeout_sec', 'INTEGER NOT NULL DEFAULT 0')
  if (ensureColumn(db, 'topics', 'is_user_named', 'INTEGER NOT NULL DEFAULT 0')) {
    db.exec("UPDATE topics SET is_user_named = 1 WHERE TRIM(COALESCE(title, '')) != '' AND TRIM(title) != '新话题' AND NOT (TRIM(title) GLOB '新话题 [0-9]*' AND LTRIM(SUBSTR(TRIM(title), 5), '0123456789') = '')")
  }
  ensureColumn(db, 'topics', 'instructions_key', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'topics', 'known_memory_json', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'topics', 'active_work_key', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'topics', 'queue_paused', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'todos', 'depends_on_json', "TEXT NOT NULL DEFAULT '[]'")
  ensureColumn(db, 'todos', 'review_active_config_id', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'todos', 'review_model_state_json', 'TEXT')
  if (ensureColumn(db, 'todos', 'lane_entered_at', 'INTEGER NOT NULL DEFAULT 0')) {
    db.exec('UPDATE todos SET lane_entered_at = COALESCE(NULLIF(updated_at, 0), created_at, 0) WHERE lane_entered_at = 0')
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_history (
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      memory_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'global',
      scope_id TEXT NOT NULL DEFAULT '',
      norm_key TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      prev_json TEXT,
      next_json TEXT,
      actor TEXT NOT NULL DEFAULT 'system',
      actor_kind TEXT NOT NULL DEFAULT 'system',
      source TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      redacted INTEGER NOT NULL DEFAULT 0,
      undoable INTEGER NOT NULL DEFAULT 1,
      undone_by_revision INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_history_rev ON memory_history(revision DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_history_mem ON memory_history(memory_id, revision DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_history_key ON memory_history(norm_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_history_action_time ON memory_history(action, created_at DESC);

    CREATE TABLE IF NOT EXISTS work_journal (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL DEFAULT '',
      topic_id TEXT NOT NULL DEFAULT '',
      todo_number INTEGER NOT NULL DEFAULT 0,
      event_kind TEXT NOT NULL DEFAULT 'terminal',
      final_status TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT 'system',
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_work_journal_idem ON work_journal(idempotency_key) WHERE idempotency_key <> '';
    CREATE INDEX IF NOT EXISTS idx_work_journal_proj ON work_journal(project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_work_journal_todo ON work_journal(todo_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS work_journal_pending (
      idempotency_key TEXT PRIMARY KEY,
      todo_id TEXT NOT NULL,
      entry_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_work_journal_pending_todo ON work_journal_pending(todo_id);
  `)
  ensureColumn(db, 'settings', 'update_check_enabled', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'todos', 'build_intent_json', 'TEXT')
  ensureColumn(db, 'todo_queue', 'dispatch_id', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'projects', 'avatar_file', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'projects', 'avatar_updated_at', 'INTEGER NOT NULL DEFAULT 0')
  // Permanent topic numbers (T-01 …, see ensureTopicNumbers) and the last unresolved run fault of a topic.
  ensureColumn(db, 'topics', 'number', 'INTEGER NOT NULL DEFAULT 0')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_topics_number ON topics(number) WHERE number > 0')
  ensureColumn(db, 'topics', 'last_error_json', 'TEXT')
  // #235: worker-reported concise execution progress on a card (persisted & timestamped).
  ensureColumn(db, 'todos', 'progress', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'todos', 'progress_updated_at', 'INTEGER NOT NULL DEFAULT 0')
  // #248 (OPT-1 Slice 1): declarative decision/delivery/plan/note cards & append-only observations.
  db.exec(`
    CREATE TABLE IF NOT EXISTS cards (
      id TEXT PRIMARY KEY,
      lifecycle_id TEXT NOT NULL,
      offer_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      schema_version INTEGER NOT NULL DEFAULT 1,
      kind TEXT NOT NULL DEFAULT 'decision',
      status TEXT NOT NULL DEFAULT 'open',
      project_id TEXT NOT NULL DEFAULT '',
      topic_id TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL DEFAULT '',
      author_role TEXT NOT NULL DEFAULT 'system',
      author_agent_id TEXT NOT NULL DEFAULT '',
      author_session_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      recommendation TEXT NOT NULL DEFAULT '',
      questions_json TEXT NOT NULL DEFAULT '[]',
      evidence_json TEXT NOT NULL DEFAULT '[]',
      risk_json TEXT,
      facts_json TEXT,
      actions_json TEXT NOT NULL DEFAULT '[]',
      after_steps_json TEXT NOT NULL DEFAULT '[]',
      resolution_json TEXT,
      put_aside_at INTEGER NOT NULL DEFAULT 0,
      put_aside_note TEXT NOT NULL DEFAULT '',
      resolved_at INTEGER NOT NULL DEFAULT 0,
      declined_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_lifecycle ON cards(lifecycle_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_offer ON cards(offer_id);
    CREATE INDEX IF NOT EXISTS idx_cards_status_updated ON cards(status, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_cards_scope ON cards(project_id, topic_id, todo_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_cards_todo ON cards(todo_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_cards_topic ON cards(topic_id, status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS card_observations (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      card_id TEXT NOT NULL,
      lifecycle_id TEXT NOT NULL,
      offer_id TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'system',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_card_observations_card ON card_observations(card_id, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_card_observations_lifecycle ON card_observations(lifecycle_id, seq DESC);

    -- #254 (OPT-5 Slice 1): idempotent settlement inbox ledger keyed by run_id.
    CREATE TABLE IF NOT EXISTS applied_settlements (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL DEFAULT '',
      topic_id TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL DEFAULT '',
      terminal_kind TEXT NOT NULL DEFAULT '',
      result_json TEXT NOT NULL DEFAULT '{}',
      applied_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_applied_settlements_topic
      ON applied_settlements(topic_id, applied_at DESC) WHERE topic_id <> '';
    CREATE INDEX IF NOT EXISTS idx_applied_settlements_todo
      ON applied_settlements(todo_id, applied_at DESC) WHERE todo_id <> '';
  `)
  // #255 (OPT-1 Slice 3 + D3A): UI confirmation binding on task cards (appended at end of initSchema).
  ensureColumn(db, 'todos', 'ui_confirmed_at', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'todos', 'ui_confirmed_sha', "TEXT NOT NULL DEFAULT ''")
  // #262: Optional project-level opt-in UI confirmation policy (off by default; UI edits never block auto-merge unless enabled).
  ensureColumn(db, 'projects', 'require_ui_confirm', 'INTEGER NOT NULL DEFAULT 0')
  // #310: reviewer cross-family switch (default on; older rows read as on). Only role=reviewer agents use it.
  ensureColumn(db, 'agents', 'cross_family_review', 'INTEGER NOT NULL DEFAULT 1')
  // #370: when a closed card was filed away, 0 = it is not. Not a status: an archived card stays resolved or declined.
  ensureColumn(db, 'cards', 'archived_at', 'INTEGER NOT NULL DEFAULT 0')
  db.exec('CREATE INDEX IF NOT EXISTS idx_cards_archived ON cards(archived_at, status, updated_at DESC, id DESC)')
  // #364: the plan of the card's build session (write_todos), [{ content, status }]. NULL = none was written.
  ensureColumn(db, 'todos', 'agent_todos_json', 'TEXT')
  ensureTopicNumbers(db)
  db.exec(ARTIFACT_SCHEMA_SQL) // #359
  // #429 Waits for something outside the kernel (external-waits.mjs). A version without this table never reads it, so
  // going back needs no backup and user_version stays.
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_waits (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      todo_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      params_json TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'armed' CHECK (state IN ('armed', 'matched', 'failed', 'expired', 'cancelled')),
      reason TEXT NOT NULL DEFAULT '',
      error_streak INTEGER NOT NULL DEFAULT 0,
      retry_streak INTEGER NOT NULL DEFAULT 0,
      next_check_at INTEGER NOT NULL,
      deadline_at INTEGER NOT NULL,
      last_detail_json TEXT NOT NULL DEFAULT '{}',
      wake_state TEXT NOT NULL DEFAULT '',
      wake_attempts INTEGER NOT NULL DEFAULT 0,
      wake_started_at INTEGER NOT NULL DEFAULT 0,
      wake_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_external_waits_armed_key ON external_waits(topic_id, dedupe_key) WHERE state = 'armed';
    CREATE INDEX IF NOT EXISTS idx_external_waits_state ON external_waits(state, next_check_at);
    CREATE INDEX IF NOT EXISTS idx_external_waits_wake ON external_waits(next_check_at) WHERE wake_state = 'pending';
    CREATE INDEX IF NOT EXISTS idx_external_waits_topic ON external_waits(topic_id, created_at);
  `)
  // #578 '' = the administrator, so every existing row already has its owner. The partial indexes stay empty until a
  // second account exists.
  db.exec(ACCOUNT_SCHEMA_SQL)
  for (const table of ACCOUNT_COLUMNS) {
    ensureColumn(db, table, 'account_id', "TEXT NOT NULL DEFAULT ''")
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_account ON ${table}(account_id) WHERE account_id <> ''`)
  }
  // #613: long-running tool watchdog thresholds (appended at end of initSchema).
  ensureColumn(db, 'settings', 'build_stall_tool_no_progress_ms', `INTEGER NOT NULL DEFAULT ${DEFAULT_STALL_TOOL_NO_PROGRESS_MS}`)
  ensureColumn(db, 'settings', 'build_stall_tool_max_ms', `INTEGER NOT NULL DEFAULT ${DEFAULT_STALL_TOOL_MAX_MS}`)
  // #623: auto-review after S1 gate & auto-rework on CHANGES_REQUESTED (nullable so existing rows inherit auto_dispatch).
  ensureColumn(db, 'projects', 'auto_review_after_gate', 'INTEGER')
  ensureColumn(db, 'projects', 'auto_rework_on_changes_requested', 'INTEGER')
}

// Both DB-only boot and a kernel supplied with an already open DB need this cwd.
export function migrationWorkspace(root, job) {
  if (!root || !/^[a-f0-9-]{36}$/.test(job)) throw new Error('Invalid migration workspace')
  const dir = join(root,'migration-' + job)
  mkdirSync(dir, { recursive:true, mode:0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error('Invalid migration workspace')
  return dir
}

export function openCoreDb({ dataDir, workspaceDir = '', defaultHarness = 'hermes-acp', log = null, connection } = {}) {
  if (!dataDir) throw new Error('openCoreDb: dataDir is required')
  mkdirSync(dataDir, { recursive: true })
  assertNoPendingRestore(dataDir) // #355
  const dbPath = join(dataDir, DB_FILENAME)
  const db = connection ?? openSupportedDatabase(dbPath)
  initSchema(db)
  ensureColumn(db, 'quota_providers', 'config_version', "TEXT NOT NULL DEFAULT ''")
  // #187 Databases from before the run-log table: move the run rows out of build_chat_json (one transaction, nothing
  // to do once moved). A failure leaves every row where it was and is retried at the next open; such a card still
  // reads and writes correctly, its older run rows just stay in the card row until then.
  const runLog = createRunLogStore(db)
  const runLogMigration = { cards: 0, rows: 0, ms: 0, error: '' }
  {
    const startedAt = nowMs()
    try {
      Object.assign(runLogMigration, migrateRunLogRows(db, runLog))
    } catch (err) {
      runLogMigration.error = String(err?.message || err)
    }
    // A large first pass leaves a WAL of its size (about the run-log bytes moved); hand the space back now rather
    // than at the next clean shutdown.
    if (runLogMigration.cards) { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {} }
    runLogMigration.ms = nowMs() - startedAt
  }
  const ts = nowMs()
  const imported = db.prepare("SELECT value_json FROM kv_state WHERE key='migration:v1'").get()
  if (workspaceDir && imported) {
    const job = safeParseJson(imported.value_json, {})?.id
    try { workspaceDir = migrationWorkspace(workspaceDir,job) }
    catch (err) {
      if (!connection) db.close()
      throw err
    }
  }
  // A workspace can move between launches. DB-only clients do not override the kernel's workspace.
  const adhoc = db.prepare(`
    INSERT INTO projects (id, system_key, name, mode, repo_path, auto_dispatch, created_at, updated_at)
    VALUES (?, 'adhoc', '临时任务', 'workspace', ?, 0, ?, ?)
    ON CONFLICT(system_key) DO UPDATE SET mode='workspace', repo_path=COALESCE(NULLIF(excluded.repo_path, ''), projects.repo_path),
      name=excluded.name, auto_dispatch=0, owner_agent_id='', reviewer_agent_id=''
    RETURNING id, name, repo_path
  `).get(genId('proj'), workspaceDir ? resolve(workspaceDir) : '', ts, ts)
  const adhocRoot = adhoc.repo_path || resolve(dataDir, '..', 'workspace')
  // #578 Every other account has a system project of its own, so its cards without a project have their own numbers and
  // directories. projectId -> { accountId, name, root }
  const adhocs = new Map([[adhoc.id, { accountId: '', name: adhoc.name, root: adhocRoot }]])
  function addAdhocProject(accountId) {
    const root = join(adhocRoot, 'accounts', accountId)
    const row = db.prepare(`
      INSERT INTO projects (id, system_key, account_id, name, mode, repo_path, auto_dispatch, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'workspace', ?, 0, ?, ?)
      ON CONFLICT(system_key) DO UPDATE SET repo_path=excluded.repo_path RETURNING id, name
    `).get(genId('proj'), `adhoc:${accountId}`, accountId, adhoc.name, root, nowMs(), nowMs())
    adhocs.set(row.id, { accountId, name: row.name, root })
  }
  function forgetAdhocProject(accountId) {
    for (const [id, p] of adhocs) if (accountId && p.accountId === accountId) adhocs.delete(id)
  }
  for (const { id } of db.prepare('SELECT id FROM accounts').all()) addAdhocProject(id)
  const accounts = createAccountStore(db, {
    atomic: (name, fn) => withSavepoint(db, name, fn), now: nowMs, addAdhocProject, forgetAdhocProject,
    chiefAgentId: () => getSettings()?.chiefAgentId || DEFAULT_CHIEF_AGENT_ID,
  })
  // A migration archive carries accounts without their cookie secrets.
  for (const { id } of db.prepare("SELECT id FROM accounts WHERE secret = ''").all()) accounts.update(id, { rotate: true })
  // Backfill only when the kernel supplies its workspace. Preserve prior deliveries and card ordering.
  if (workspaceDir && !imported) {
    const legacyCards = db.prepare(`
      SELECT id, number, deliverable_json, timeline_json FROM todos WHERE project_id = ?
        AND CASE WHEN json_valid(deliverable_json) THEN json_extract(deliverable_json, '$.workspaceDir') END IS NOT (? || number)
    `).all(adhoc.id, join(adhocRoot, 'adhoc') + sep)
    for (const row of legacyCards) {
      const deliverable = safeParseJson(row.deliverable_json, {})
      const timeline = clampTimeline(safeParseJson(row.timeline_json, []))
      const dir = join(adhocRoot, 'adhoc', String(row.number))
      let event = `临时任务默认存放目录：${dir}`
      try {
        ensureAdhocWorkspace(adhocRoot, row.number)
      } catch (err) {
        // A blocked legacy directory must not prevent kernel startup. Dispatch checks it again.
        event = `临时任务目录暂不可用，派工时重试：${dir}（${err.message}）`
      }
      db.prepare('UPDATE todos SET deliverable_json=?, timeline_json=? WHERE id=?').run(
        JSON.stringify({ ...deliverable, workspaceDir: dir }),
        JSON.stringify(clampTimeline([...timeline, { at: ts, event }])), row.id,
      )
    }
  }
  // Seed singleton settings
  const hasSettings = db.prepare('SELECT id FROM settings WHERE id = 1').get()
  if (!hasSettings) {
    db.prepare(`
      INSERT INTO settings (id, chief_agent_id, max_concurrent_builds, default_harness, default_clone_root, charter, memory_enabled, onboarding_completed, retention_days, updated_at)
      VALUES (1, 'agent-chief', 2, ?, '', '', 1, 0, 30, ?)
    `).run(String(defaultHarness || 'hermes-acp'), ts)
  }

  // Seed default builtin agents if agents table is empty
  const agentCount = db.prepare('SELECT COUNT(*) AS n FROM agents').get()?.n || 0
  if (agentCount === 0) {
    const insertAgent = db.prepare(`
      INSERT INTO agents (
        id, name, role, role_label, avatar, description,
        harness, auth_mode, profile, provider, model, effort, sandbox, approval_policy, base_url, custom_model,
        system_prompt, model_configs_json, auto_fallback, model_cooldown_minutes, quota_cooldown_minutes, is_builtin,
        created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `)
    for (const def of DEFAULT_BUILTINS) {
      // The chief and the daily assistant both start on the kernel's default engine.
      const harness = def.role === 'chief' || def.followsDefaultHarness ? String(defaultHarness || def.harness) : def.harness
      const configs = normalizeModelConfigs([], { harness, authMode: def.authMode, sandbox: def.sandbox })
      insertAgent.run(
        def.id, def.name, def.role, def.roleLabel, def.avatar, def.description,
        harness, def.authMode, '', '', '', '', def.sandbox, def.approvalPolicy, '', 0,
        '', JSON.stringify(configs), 1, 60, 360, 1, ts, ts,
      )
    }
  }

  // ---- Row mappers ----
  const mapSettings = row => row && ({
    chiefAgentId: row.chief_agent_id,
    maxConcurrentBuilds: Number(row.max_concurrent_builds || 2),
    defaultHarness: row.default_harness || 'hermes-acp',
    defaultCloneRoot: row.default_clone_root || '',
    charter: row.charter || '',
    memoryEnabled: Boolean(row.memory_enabled),
    onboardingCompleted: Boolean(row.onboarding_completed),
    retentionDays: Number(row.retention_days || 30),
    confirmUnreviewedMerge: row.confirm_unreviewed_merge === undefined || row.confirm_unreviewed_merge === null
      ? true
      : Boolean(row.confirm_unreviewed_merge),
    buildStallWatchdog: row.build_stall_watchdog === undefined || row.build_stall_watchdog === null
      ? true
      : Boolean(row.build_stall_watchdog),
    buildStallWarnMs: Number(row.build_stall_warn_ms || DEFAULT_STALL_WARN_MS),
    buildStallHealMs: Number(row.build_stall_heal_ms || DEFAULT_STALL_HEAL_MS),
    buildStallCooldownMs: Number(row.build_stall_cooldown_ms || DEFAULT_STALL_COOLDOWN_MS),
    buildStallToolNoProgressMs: Number(row.build_stall_tool_no_progress_ms || DEFAULT_STALL_TOOL_NO_PROGRESS_MS),
    buildStallToolMaxMs: Number(row.build_stall_tool_max_ms || DEFAULT_STALL_TOOL_MAX_MS),
    contextWarnPercent: normalizeContextWarnPercent(row.context_warn_percent, DEFAULT_CONTEXT_WARN_PERCENT),
    chiefReplyMaxChars: normalizeChiefReplyMaxChars(row.chief_reply_max_chars, DEFAULT_CHIEF_REPLY_MAX_CHARS),
    quotaFailLimit: clampQuotaFailLimit(row.quota_fail_limit, DEFAULT_QUOTA_FAIL_LIMIT),
    quotaAutoResume: Boolean(row.quota_auto_resume),
    quotaProbeIntervalMs: clampQuotaProbeMs(row.quota_probe_interval_ms, DEFAULT_QUOTA_PROBE_INTERVAL_MS),
    quotaAutoRefreshMin: normalizeQuotaAutoRefreshMin(row.quota_auto_refresh_min),
    newTopicAutopilotDefault: Boolean(row.new_topic_autopilot_default ?? true),
    chiefVisualBlocksEnabled: Boolean(row.chief_visual_blocks_enabled ?? true),
    updateCheckEnabled: Boolean(row.update_check_enabled ?? true),
    allowedHosts: typeof row.allowed_hosts === 'string' ? row.allowed_hosts : '',
    // #67 notification switches: popup + sound default on, desktop notification default off.
    notifyPopup: row.notify_popup === undefined || row.notify_popup === null ? true : Boolean(row.notify_popup),
    notifySound: row.notify_sound === undefined || row.notify_sound === null ? true : Boolean(row.notify_sound),
    notifyBrowser: row.notify_browser === undefined || row.notify_browser === null ? false : Boolean(row.notify_browser),
    // #59 topic auto-archive: default on, idle threshold in days (1..365).
    topicAutoArchive: row.topic_auto_archive === undefined || row.topic_auto_archive === null ? true : Boolean(row.topic_auto_archive),
    topicAutoArchiveDays: clampArchiveDays(row.topic_auto_archive_days, DEFAULT_TOPIC_AUTO_ARCHIVE_DAYS),
    maxAutoReworks: row.max_auto_reworks === undefined || row.max_auto_reworks === null
      ? 3
      : Math.max(0, Math.min(10, Math.floor(Number(row.max_auto_reworks) || 0))),
    testGateTimeoutSec: clampTestGateTimeoutSec(row.test_gate_timeout_sec, DEFAULT_TEST_GATE_TIMEOUT_SEC),
    updatedAt: Number(row.updated_at || 0),
  })

  const clampProjectTimeoutSec = (raw, fallback = 0) => {
    if (raw === '' || raw === null || raw === undefined) return fallback
    const n = Math.floor(Number(raw))
    if (!Number.isFinite(n) || n <= 0) return 0
    return clampTestGateTimeoutSec(n, DEFAULT_TEST_GATE_TIMEOUT_SEC)
  }

  const mapProject = row => row && ({
    id: row.id,
    systemKey: String(row.system_key || '').split(':')[0], // #578 'adhoc:<account>' is the same kind of project
    accountId: row.account_id || '',
    name: row.name,
    displayName: row.display_name || row.name,
    accent: row.accent || '#3b82f6',
    avatarUrl: row.avatar_file && PROJECT_AVATAR_FILE_RE.test(String(row.avatar_file))
      ? buildProjectAvatarUrl(row.id, row.avatar_updated_at)
      : '',
    avatarUpdatedAt: row.avatar_file && PROJECT_AVATAR_FILE_RE.test(String(row.avatar_file))
      ? Number(row.avatar_updated_at || 0)
      : 0,
    description: row.description || '',
    repoPath: row.repo_path || '',
    githubRepo: row.github_repo || '',
    remoteUrl: row.remote_url || '',
    defaultBranch: row.default_branch || 'main',
    testCommand: row.test_command || '',
    testTimeoutSec: clampProjectTimeoutSec(row.test_timeout_sec, 0),
    mode: row.mode === 'workspace' ? 'workspace' : 'repo',
    ownerAgentId: row.owner_agent_id || '',
    reviewerAgentId: row.reviewer_agent_id || '',
    autoDispatch: Boolean(row.auto_dispatch),
    autoAnswerRoutine: Boolean(row.auto_answer_routine),
    autoReviewAfterGate: row.auto_review_after_gate === undefined || row.auto_review_after_gate === null
      ? Boolean(row.auto_dispatch)
      : Boolean(row.auto_review_after_gate),
    autoReworkOnChangesRequested: row.auto_rework_on_changes_requested === undefined || row.auto_rework_on_changes_requested === null
      ? Boolean(row.auto_dispatch)
      : Boolean(row.auto_rework_on_changes_requested),
    autoMergeAfterReview: Boolean(row.auto_merge_after_review),
    requireHumanForDeploy: row.require_human_for_deploy === undefined || row.require_human_for_deploy === null
      ? true
      : Boolean(row.require_human_for_deploy),
    requireUiConfirm: Boolean(row.require_ui_confirm),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  })

  const mapCooldown = row => row && ({
    agentId: row.agent_id,
    configId: row.config_id,
    category: row.category || 'unknown',
    reason: row.reason || '',
    failedAt: Number(row.failed_at || 0),
    updatedAt: Number(row.updated_at || 0),
  })

  function listCooldownsForAgent(agentId) {
    return db.prepare('SELECT * FROM config_cooldowns WHERE agent_id = ? ORDER BY failed_at DESC').all(String(agentId)).map(mapCooldown)
  }

  const mapAgent = row => {
    if (!row) return null
    const base = {
      id: row.id,
      name: row.name,
      role: row.role,
      roleLabel: row.role_label || '',
      avatar: row.avatar || '',
      description: row.description || '',
      harness: row.harness || 'hermes-acp',
      authMode: normalizeAuthMode(row.auth_mode, 'native'),
      profile: row.profile || '',
      provider: row.provider || '',
      model: row.model || '',
      effort: row.effort || '',
      sandbox: row.sandbox || 'workspace-write',
      approvalPolicy: row.approval_policy || 'on-request',
      baseUrl: row.base_url || '',
      customModel: Boolean(row.custom_model),
      systemPrompt: row.system_prompt || '',
      autoFallback: Boolean(row.auto_fallback),
      accountId: row.account_id || '',
      crossFamilyReview: row.cross_family_review === undefined || row.cross_family_review === null ? true : Boolean(row.cross_family_review),
      modelCooldownMinutes: normalizeCooldownMinutes(row.model_cooldown_minutes),
      quotaCooldownMinutes: normalizeQuotaCooldownMinutes(row.quota_cooldown_minutes),
      isBuiltin: Boolean(row.is_builtin),
      createdAt: Number(row.created_at || 0),
      updatedAt: Number(row.updated_at || 0),
    }
    const rawConfigs = safeParseJson(row.model_configs_json, [])
    base.modelConfigs = normalizeModelConfigs(rawConfigs, base)
    base.cooldowns = annotateCooldowns(listCooldownsForAgent(row.id), base)
    return base
  }

  const mapMemory = row => row && ({
    id: row.id,
    scope: row.scope,
    scopeId: row.scope_id || '',
    category: row.category || 'general',
    title: row.title,
    content: row.content,
    status: row.status || 'approved',
    sourceTodoId: row.source_todo_id || '',
    sourceTopicId: row.source_topic_id || '',
    authorAgentId: row.author_agent_id || '',
    authorRole: row.author_role || 'legacy',
    reviewNote: row.review_note || '',
    archivedAt: Number(row.archived_at || 0), // #62: 0 = not archived
    mergedFrom: parseMergedFrom(row.merged_from_json),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  })
  function parseMergedFrom(raw) {
    if (!raw) return []
    try {
      const v = JSON.parse(raw)
      return Array.isArray(v) ? v.map(String) : []
    } catch { return [] }
  }

  const mapTopicMessage = row => row && ({
    seq: Number(row.seq),
    id: row.id,
    topicId: row.topic_id,
    role: row.role,
    content: row.content || '',
    meta: safeParseJson(row.meta_json, {}),
    runId: row.run_id || '',
    createdAt: Number(row.created_at || 0),
  })

  const mapTopicQueueItem = row => row && ({
    id: row.id,
    topicId: row.topic_id,
    text: row.text,
    meta: safeParseJson(row.meta_json, {}),
    position: Number(row.position || 0),
    status: row.status || 'queued',
    createdAt: Number(row.created_at || 0),
  })

  const mapTopic = row => row && ({
    id: row.id,
    title: row.title,
    isUserNamed: Boolean(row.is_user_named),
    projectId: row.project_id || '',
    accountId: row.account_id || '',
    chiefAgentId: row.chief_agent_id || 'agent-chief',
    sessionId: row.session_id || '',
    executorAgentId: row.executor_agent_id || '',
    executorSessions: safeParseJson(row.executor_sessions_json, {}) || {},
    activeConfigId: row.active_config_id || '',
    modelState: safeParseJson(row.model_state_json, null),
    autopilot: Boolean(row.autopilot),
    brief: safeParseJson(row.brief_json, {}),
    waiting: safeParseJson(row.waiting_json, null),
    running: Boolean(row.running),
    activeRunId: row.active_run_id || '',
    lastMessageAt: Number(row.last_message_at || 0),
    archived: Boolean(row.archived),
    archivedAt: Number(row.archived_at || 0),
    archivedBy: row.archived_by || '',
    restoredAt: Number(row.restored_at || 0),
    pinned: Boolean(row.pinned),
    instructionsKey: row.instructions_key || '',
    knownMemory: safeParseJson(row.known_memory_json, null),
    knownDocuments: safeParseJson(row.known_documents_json, null),
    activeWorkKey: row.active_work_key || '',
    queuePaused: Boolean(row.queue_paused),
    number: Number(row.number) > 0 ? Number(row.number) : 0,
    lastError: normalizeTopicLastError(safeParseJson(row.last_error_json, null)),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  })

  function laneForPhase(phase) {
    if (phase === 'todo' || phase === 'queued') return 'todo'
    if (phase === 'building' || phase === 'reviewing' || phase === 'merging') return 'active'
    if (phase === 'confirm' || phase === 'review' || phase === 'failed') return 'review'
    return 'done'
  }

  const mapTodo = row => row && ({
    id: row.id,
    projectId: row.project_id,
    ...(adhocs.has(row.project_id) ? { projectName: adhocs.get(row.project_id).name, projectSystemKey: 'adhoc' } : {}),
    number: Number(row.number || 0),
    title: row.title,
    spec: row.spec || '',
    kind: row.kind || 'code',
    phase: row.phase || 'todo',
    topicId: row.topic_id || '',
    agentId: row.agent_id || '',
    reviewerAgentId: row.reviewer_agent_id || '',
    activeConfigId: row.active_config_id || '',
    reviewActiveConfigId: row.review_active_config_id || '',
    sessionId: row.session_id || '',
    reviewSessionId: row.review_session_id || '',
    worktreePath: row.worktree_path || '',
    branchName: row.branch_name || '',
    baseBranch: row.base_branch || 'main',
    baseSha: row.base_sha || '',
    reviewSha: row.review_sha || '',
    mergeCommitSha: row.merge_commit_sha || '',
    plan: safeParseJson(row.plan_json, null),
    acceptance: safeParseJson(row.acceptance_json, []),
    question: questionForPhase(row.phase, safeParseJson(row.question_json, null)),
    diffs: safeParseJson(row.diffs_json, []),
    diffStat: safeParseJson(row.diff_stat_json, {}),
    testGate: safeParseJson(row.test_gate_json, null),
    review: safeParseJson(row.review_json, null),
    modelState: safeParseJson(row.model_state_json, null),
    reviewModelState: safeParseJson(row.review_model_state_json, null),
    deliverable: readDeliverable(row.deliverable_json),
    deployApprovedAt: Number(row.deploy_approved_at || 0),
    uiConfirmedAt: Number(row.ui_confirmed_at || 0),
    uiConfirmedSha: row.ui_confirmed_sha || '',
    unreviewedMergeAskSha: row.unreviewed_merge_ask_sha || '',
    timeline: safeParseJson(row.timeline_json, []),
    buildChat: safeParseJson(row.build_chat_json, []),
    tags: safeParseJson(row.tags_json, []),
    dependsOn: (() => {
      const parsed = safeParseJson(row.depends_on_json, [])
      return Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string' && x.trim()) : []
    })(),
    lastError: row.last_error || '',
    progress: row.progress || '',
    progressUpdatedAt: Number(row.progress_updated_at || 0),
    agentTodos: clampAgentTodos(safeParseJson(row.agent_todos_json, [])),
    reworkCount: Number(row.rework_count || 0),
    failedCount: Number(row.failed_count || 0),
    quotaFailCount: Number(row.quota_fail_count || 0),
    quotaBlockedAt: Number(row.quota_blocked_at || 0),
    archived: Boolean(row.archived),
    laneEnteredAt: Number(row.lane_entered_at || row.created_at || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  })

  const mapWatch = row => row && ({
    todoId: row.todo_id,
    topicId: row.topic_id,
    reason: row.reason || '',
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  })

  const mapTodoQueueItem = row => row && ({
    id: row.id,
    dispatchId: row.dispatch_id || '',
    todoId: row.todo_id,
    projectId: row.project_id,
    priority: Number(row.priority || 0),
    configId: row.config_id || '',
    withPlan: Boolean(row.with_plan),
    fresh: Boolean(row.fresh),
    status: row.status || 'queued',
    reason: row.reason || '',
    resume: safeParseJson(row.resume_json, null),
    startNotes: safeParseJson(row.start_notes_json, []),
    createdAt: Number(row.created_at || 0),
  })

  const mapDocument = row => row && ({
    id: row.id,
    projectId: row.project_id || '',
    topicId: row.topic_id || '',
    todoId: row.todo_id || '',
    title: row.title,
    kind: row.kind || 'note',
    ...(row.content !== undefined && { content: row.content || '' }),
    ...(row.meta_json !== undefined && { meta: safeParseJson(row.meta_json, {}) }),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  })

  const mapSchedule = row => row && Object.defineProperty({
    id: row.id,
    projectId: row.project_id || '',
    todoId: row.todo_id,
    frequency: row.frequency,
    hour: Number(row.hour ?? 9),
    minute: Number(row.minute ?? 0),
    weekday: Number(row.weekday ?? 1),
    runAtIso: row.run_at_iso || '',
    timezone: row.timezone || 'Asia/Shanghai',
    agentId: row.agent_id || '',
    enabled: Boolean(row.enabled),
    note: row.note || '',
    nextRunAt: Number(row.next_run_at || 0),
    lastRunAt: Number(row.last_run_at || 0),
    lastStatus: row.last_status || '',
    // #61 target + retry policy + outcome tracking (columns added by ensureScheduleSchema; old rows = card, no retry).
    target: row.target === 'topic' ? 'topic' : 'card',
    topicId: row.topic_id || '',
    retryAfter: row.retry_after || '',
    failLimit: Number(row.fail_limit || 3),
    failCount: Number(row.fail_count || 0),
    probeChecks: Number(row.probe_checks || 0),
    retryAt: Number(row.retry_at || 0),
    checkAt: Number(row.check_at || 0),
    lastWakeId: row.last_wake_id || '',
    lastError: row.last_error || '',
    lastErrorCode: row.last_error_code || '',
    lastRemedy: row.last_remedy || '',
    disabledReason: row.disabled_reason || '',
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  }, 'revision', { value: row.revision })

  const mapQuotaProvider = row => row && Object.defineProperty({
    id: row.id,
    provider: row.provider,
    label: row.label || row.provider,
    harness: row.harness || '',
    authMode: normalizeAuthMode(row.auth_mode, 'native'),
    credentialPath: row.credential_path || '',
    apiKey: row.api_key || '',
    baseUrl: row.base_url || '',
    enabled: Boolean(row.enabled),
    status: safeParseJson(row.status_json, {}),
    lastCheckedAt: Number(row.last_checked_at || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  }, 'configVersion', { value: row.config_version })

  const mapUsage = row => row && ({
    id: row.id,
    sessionId: row.session_id || '',
    runId: row.run_id || '',
    topicId: row.topic_id || '',
    todoId: row.todo_id || '',
    projectId: row.project_id || '',
    agentId: row.agent_id || '',
    harness: row.harness || '',
    provider: row.provider || '',
    model: row.model || '',
    inputTokens: Number(row.input_tokens || 0),
    outputTokens: Number(row.output_tokens || 0),
    cacheReadTokens: Number(row.cache_read_tokens || 0),
    cacheWriteTokens: Number(row.cache_write_tokens || 0),
    totalTokens: Number(row.total_tokens || 0),
    isEstimated: Boolean(row.is_estimated),
    recordedAt: Number(row.recorded_at || 0),
  })

  const mapWake = row => row && ({
    id: row.id,
    topicId: row.topic_id || '',
    todoId: row.todo_id || '',
    trigger: row.trigger || '',
    status: row.status || 'sent',
    summary: row.summary || '',
    createdAt: Number(row.created_at || 0),
  })

  // ---- API Methods ----
  function getSettings() {
    return mapSettings(db.prepare('SELECT * FROM settings WHERE id = 1').get())
  }

  function clampWatchdogMs(raw, min, max, fallback) {
    const n = Math.floor(Number(raw))
    return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, n)) : fallback
  }

  /** #71: strict allowlist validation; a bad entry rejects the whole save (HTTP 400) instead of being dropped. */
  function normalizeAllowedHostsSetting(raw) {
    const text = Array.isArray(raw) ? raw.join(',') : String(raw ?? '')
    if (text.length > MAX_ALLOWED_HOSTS_CHARS) {
      throw Object.assign(new Error(`访问域名白名单过长（上限 ${MAX_ALLOWED_HOSTS_CHARS} 字符）`), { status: 400 })
    }
    const { hosts, invalid } = normalizeAllowedHostsInput(text)
    if (invalid.length) {
      throw Object.assign(new Error(`访问域名白名单含非法项：${invalid.slice(0, 5).join('、')}（只填域名或 IP，可带端口，不支持通配符与路径）`), { status: 400 })
    }
    if (hosts.length > MAX_ALLOWED_HOSTS) {
      throw Object.assign(new Error(`访问域名白名单最多 ${MAX_ALLOWED_HOSTS} 项`), { status: 400 })
    }
    return hosts.join(',')
  }

  function updateSettings(patch = {}) {
    const cur = getSettings()
    const nextWarn = patch.buildStallWarnMs !== undefined
      ? clampWatchdogMs(patch.buildStallWarnMs, 1000, 14400000, cur.buildStallWarnMs || DEFAULT_STALL_WARN_MS)
      : (cur.buildStallWarnMs || DEFAULT_STALL_WARN_MS)
    const nextHealRaw = patch.buildStallHealMs !== undefined
      ? clampWatchdogMs(patch.buildStallHealMs, 2000, 43200000, cur.buildStallHealMs || DEFAULT_STALL_HEAL_MS)
      : (cur.buildStallHealMs || DEFAULT_STALL_HEAL_MS)
    const nextHeal = Math.max(nextHealRaw, nextWarn + 1000)
    const nextToolNoProgress = patch.buildStallToolNoProgressMs !== undefined
      ? clampWatchdogMs(patch.buildStallToolNoProgressMs, 1000, 14400000, cur.buildStallToolNoProgressMs || DEFAULT_STALL_TOOL_NO_PROGRESS_MS)
      : (cur.buildStallToolNoProgressMs || DEFAULT_STALL_TOOL_NO_PROGRESS_MS)
    const nextToolMax = patch.buildStallToolMaxMs !== undefined
      ? clampWatchdogMs(patch.buildStallToolMaxMs, 2000, 86400000, cur.buildStallToolMaxMs || DEFAULT_STALL_TOOL_MAX_MS)
      : (cur.buildStallToolMaxMs || DEFAULT_STALL_TOOL_MAX_MS)
    const next = {
      chiefAgentId: patch.chiefAgentId !== undefined ? String(patch.chiefAgentId || 'agent-chief') : cur.chiefAgentId,
      maxConcurrentBuilds: patch.maxConcurrentBuilds !== undefined ? Math.max(1, Math.min(16, Number(patch.maxConcurrentBuilds) || 2)) : cur.maxConcurrentBuilds,
      defaultHarness: patch.defaultHarness !== undefined ? String(patch.defaultHarness || 'hermes-acp').trim() : cur.defaultHarness,
      defaultCloneRoot: patch.defaultCloneRoot !== undefined ? assertMaxLength('defaultCloneRoot', String(patch.defaultCloneRoot || '').trim(), MAX_CLONE_ROOT_CHARS) : cur.defaultCloneRoot,
      charter: patch.charter !== undefined
        ? (String(patch.charter ?? '') === cur.charter ? cur.charter : assertMaxLength('charter', String(patch.charter ?? ''), MAX_CHARTER_CHARS))
        : cur.charter,
      memoryEnabled: patch.memoryEnabled !== undefined ? Boolean(patch.memoryEnabled) : cur.memoryEnabled,
      onboardingCompleted: patch.onboardingCompleted !== undefined ? Boolean(patch.onboardingCompleted) : cur.onboardingCompleted,
      retentionDays: patch.retentionDays !== undefined ? Math.max(1, Math.min(365, Number(patch.retentionDays) || 30)) : cur.retentionDays,
      confirmUnreviewedMerge: patch.confirmUnreviewedMerge !== undefined ? Boolean(patch.confirmUnreviewedMerge) : cur.confirmUnreviewedMerge,
      buildStallWatchdog: patch.buildStallWatchdog !== undefined ? Boolean(patch.buildStallWatchdog) : cur.buildStallWatchdog,
      buildStallWarnMs: nextWarn,
      buildStallHealMs: nextHeal,
      buildStallCooldownMs: patch.buildStallCooldownMs !== undefined
        ? clampWatchdogMs(patch.buildStallCooldownMs, 1000, 3600000, cur.buildStallCooldownMs || 300000)
        : (cur.buildStallCooldownMs || 300000),
      buildStallToolNoProgressMs: nextToolNoProgress,
      buildStallToolMaxMs: nextToolMax,
      contextWarnPercent: patch.contextWarnPercent !== undefined
        ? normalizeContextWarnPercent(patch.contextWarnPercent, cur.contextWarnPercent || DEFAULT_CONTEXT_WARN_PERCENT)
        : (cur.contextWarnPercent || DEFAULT_CONTEXT_WARN_PERCENT),
      chiefReplyMaxChars: patch.chiefReplyMaxChars !== undefined
        ? normalizeChiefReplyMaxChars(patch.chiefReplyMaxChars, cur.chiefReplyMaxChars || DEFAULT_CHIEF_REPLY_MAX_CHARS)
        : (cur.chiefReplyMaxChars || DEFAULT_CHIEF_REPLY_MAX_CHARS),
      quotaFailLimit: patch.quotaFailLimit !== undefined ? clampQuotaFailLimit(patch.quotaFailLimit, cur.quotaFailLimit) : cur.quotaFailLimit,
      quotaAutoResume: patch.quotaAutoResume !== undefined ? Boolean(patch.quotaAutoResume) : cur.quotaAutoResume,
      quotaProbeIntervalMs: patch.quotaProbeIntervalMs !== undefined ? clampQuotaProbeMs(patch.quotaProbeIntervalMs, cur.quotaProbeIntervalMs) : cur.quotaProbeIntervalMs,
      quotaAutoRefreshMin: normalizeQuotaAutoRefreshMin(patch.quotaAutoRefreshMin, cur.quotaAutoRefreshMin),
      newTopicAutopilotDefault: patch.newTopicAutopilotDefault !== undefined ? Boolean(patch.newTopicAutopilotDefault) : cur.newTopicAutopilotDefault,
      chiefVisualBlocksEnabled: patch.chiefVisualBlocksEnabled !== undefined ? Boolean(patch.chiefVisualBlocksEnabled) : cur.chiefVisualBlocksEnabled,
      updateCheckEnabled: patch.updateCheckEnabled !== undefined ? Boolean(patch.updateCheckEnabled) : cur.updateCheckEnabled,
      allowedHosts: patch.allowedHosts !== undefined ? normalizeAllowedHostsSetting(patch.allowedHosts) : cur.allowedHosts,
      notifyPopup: patch.notifyPopup !== undefined ? Boolean(patch.notifyPopup) : cur.notifyPopup,
      notifySound: patch.notifySound !== undefined ? Boolean(patch.notifySound) : cur.notifySound,
      notifyBrowser: patch.notifyBrowser !== undefined ? Boolean(patch.notifyBrowser) : cur.notifyBrowser,
      topicAutoArchive: patch.topicAutoArchive !== undefined ? Boolean(patch.topicAutoArchive) : cur.topicAutoArchive,
      topicAutoArchiveDays: patch.topicAutoArchiveDays !== undefined ? clampArchiveDays(patch.topicAutoArchiveDays, cur.topicAutoArchiveDays) : cur.topicAutoArchiveDays,
      maxAutoReworks: patch.maxAutoReworks !== undefined
        ? Math.max(0, Math.min(10, Math.floor(Number.isFinite(Number(patch.maxAutoReworks)) ? Number(patch.maxAutoReworks) : 3)))
        : (cur.maxAutoReworks ?? 3),
      testGateTimeoutSec: patch.testGateTimeoutSec !== undefined
        ? clampTestGateTimeoutSec(patch.testGateTimeoutSec, cur.testGateTimeoutSec || DEFAULT_TEST_GATE_TIMEOUT_SEC)
        : (cur.testGateTimeoutSec || DEFAULT_TEST_GATE_TIMEOUT_SEC),
      updatedAt: Math.max(nowMs(), cur.updatedAt + 1), // Order settings confirmations even across same-ms saves and clock rollback.
    }
    db.prepare(`
      UPDATE settings SET chief_agent_id = ?, max_concurrent_builds = ?, default_harness = ?,
        default_clone_root = ?, charter = ?, memory_enabled = ?, onboarding_completed = ?, retention_days = ?,
        confirm_unreviewed_merge = ?, build_stall_watchdog = ?, build_stall_warn_ms = ?,
        build_stall_heal_ms = ?, build_stall_cooldown_ms = ?, build_stall_tool_no_progress_ms = ?, build_stall_tool_max_ms = ?,
        context_warn_percent = ?, chief_reply_max_chars = ?,
        quota_fail_limit = ?, quota_auto_resume = ?, quota_probe_interval_ms = ?, quota_auto_refresh_min = ?, new_topic_autopilot_default = ?, chief_visual_blocks_enabled = ?, update_check_enabled = ?, allowed_hosts = ?,
        notify_popup = ?, notify_sound = ?, notify_browser = ?, topic_auto_archive = ?, topic_auto_archive_days = ?, max_auto_reworks = ?, test_gate_timeout_sec = ?, updated_at = ?
      WHERE id = 1
    `).run(
      next.chiefAgentId, next.maxConcurrentBuilds, next.defaultHarness,
      next.defaultCloneRoot, next.charter, next.memoryEnabled ? 1 : 0,
      next.onboardingCompleted ? 1 : 0, next.retentionDays,
      next.confirmUnreviewedMerge ? 1 : 0, next.buildStallWatchdog ? 1 : 0,
      next.buildStallWarnMs, next.buildStallHealMs, next.buildStallCooldownMs,
      next.buildStallToolNoProgressMs, next.buildStallToolMaxMs,
      next.contextWarnPercent, next.chiefReplyMaxChars,
      next.quotaFailLimit, next.quotaAutoResume ? 1 : 0, next.quotaProbeIntervalMs, next.quotaAutoRefreshMin,
      next.newTopicAutopilotDefault ? 1 : 0, next.chiefVisualBlocksEnabled ? 1 : 0, next.updateCheckEnabled ? 1 : 0, next.allowedHosts,
      next.notifyPopup ? 1 : 0, next.notifySound ? 1 : 0, next.notifyBrowser ? 1 : 0,
      next.topicAutoArchive ? 1 : 0, next.topicAutoArchiveDays, next.maxAutoReworks, next.testGateTimeoutSec, next.updatedAt,
    )
    return getSettings()
  }
  // #72: auth columns, kept out of mapSettings so they never reach get-state / the browser.
  function getAuthConfig() {
    const row = db.prepare(`
      SELECT auth_enabled, auth_username, auth_password_hash, auth_session_days, auth_secret FROM settings WHERE id = 1
    `).get() || {}
    return {
      enabled: Number(row.auth_enabled || 0) === 1,
      username: String(row.auth_username || ''),
      passwordHash: String(row.auth_password_hash || ''),
      sessionDays: Number(row.auth_session_days || 7),
      secret: String(row.auth_secret || ''),
    }
  }

  /** Writes only the auth columns that are present in the patch (validation lives in src/auth.mjs). */
  function updateAuthConfig(patch = {}) {
    const cur = getAuthConfig()
    const next = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      username: patch.username !== undefined ? String(patch.username) : cur.username,
      passwordHash: patch.passwordHash !== undefined ? String(patch.passwordHash) : cur.passwordHash,
      sessionDays: patch.sessionDays !== undefined ? Number(patch.sessionDays) : cur.sessionDays,
      secret: patch.secret !== undefined ? String(patch.secret) : cur.secret,
    }
    db.prepare(`
      UPDATE settings SET auth_enabled = ?, auth_username = ?, auth_password_hash = ?, auth_session_days = ?, auth_secret = ?
      WHERE id = 1
    `).run(next.enabled ? 1 : 0, next.username, next.passwordHash, next.sessionDays, next.secret)
    return getAuthConfig()
  }

  // Projects
  function listProjects({ accountId } = {}) {
    const clauses = ['system_key IS NULL']
    const params = []
    onlyAccount(clauses, params, accountId, { own: 'account_id' })
    return db.prepare(`SELECT * FROM projects WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, created_at DESC`).all(...params).map(mapProject)
  }

  /** The system project for cards without a project. Every account has its own. */
  function getAdhocProject(accountId = '') {
    return getProject([...adhocs].find(([, p]) => p.accountId === accountId)?.[0] || adhoc.id)
  }

  /** `projectId` when it is a system project, else the administrator's: what document and attachment scopes compare with. */
  const adhocProjectId = projectId => (adhocs.has(projectId) ? projectId : adhoc.id)

  function getProject(id) {
    return mapProject(db.prepare('SELECT * FROM projects WHERE id = ?').get(String(id || '')))
  }

  function createProject(input = {}) {
    const id = String(input.id || genId('proj')).trim()
    const name = clampText(String(input.name || input.displayName || '').trim(), PROJECT_TEXT_LIMITS.name)
    if (!name) throw new Error('项目名称不能为空')
    const displayName = clampText(String(input.displayName || name).trim(), PROJECT_TEXT_LIMITS.displayName)
    const repoPath = assertMaxLength('repoPath', String(input.repoPath || '').trim(), PROJECT_TEXT_LIMITS.repoPath)
    const githubRepo = assertMaxLength('githubRepo', String(input.githubRepo || '').trim(), PROJECT_TEXT_LIMITS.githubRepo)
    const remoteUrl = assertMaxLength('remoteUrl', String(input.remoteUrl || '').trim(), PROJECT_TEXT_LIMITS.remoteUrl)
    const defaultBranch = assertMaxLength('defaultBranch', String(input.defaultBranch || 'main').trim() || 'main', PROJECT_TEXT_LIMITS.defaultBranch)
    const testCommand = assertMaxLength('testCommand', String(input.testCommand || '').trim(), PROJECT_TEXT_LIMITS.testCommand)
    const testTimeoutSec = clampProjectTimeoutSec(input.testTimeoutSec, 0)
    const description = clampText(String(input.description || '').trim(), PROJECT_TEXT_LIMITS.description)
    const mode = normalizeProjectMode(input.mode)
    const autoReviewAfterGate = input.autoReviewAfterGate !== undefined && input.autoReviewAfterGate !== null
      ? (input.autoReviewAfterGate ? 1 : 0)
      : null
    const autoReworkOnChangesRequested = input.autoReworkOnChangesRequested !== undefined && input.autoReworkOnChangesRequested !== null
      ? (input.autoReworkOnChangesRequested ? 1 : 0)
      : null
    const t = nowMs()
    db.prepare(`
      INSERT INTO projects (
        id, name, display_name, accent, description, repo_path, github_repo, remote_url,
        default_branch, test_command, test_timeout_sec, owner_agent_id, reviewer_agent_id,
        auto_dispatch, auto_answer_routine, auto_merge_after_review, require_human_for_deploy, require_ui_confirm,
        auto_review_after_gate, auto_rework_on_changes_requested, created_at, updated_at, mode, account_id
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, name, displayName, String(input.accent || '#3b82f6'), description, repoPath, githubRepo, remoteUrl,
      defaultBranch, testCommand, testTimeoutSec, String(input.ownerAgentId || ''), String(input.reviewerAgentId || ''),
      input.autoDispatch === false ? 0 : 1,
      input.autoAnswerRoutine ? 1 : 0,
      input.autoMergeAfterReview ? 1 : 0,
      input.requireHumanForDeploy === false ? 0 : 1,
      input.requireUiConfirm ? 1 : 0,
      autoReviewAfterGate,
      autoReworkOnChangesRequested,
      t, t, mode, String(input.accountId || ''),
    )
    return getProject(id)
  }

  function updateProject(id, patch = {}) {
    const cur = getProject(id)
    if (!cur) throw new Error(`Project not found: ${id}`)
    if (cur.systemKey) throw new Error('系统项目不可修改')
    // #60: the mode is fixed at creation. Switching a repo project with worktrees/branches on record to
    // workspace (or the reverse) would strand its cards between the two delivery paths.
    if (patch.mode !== undefined && normalizeProjectMode(patch.mode, cur.mode) !== cur.mode) {
      throw new Error(`项目模式创建后不可修改（当前为 ${cur.mode}）`)
    }
    const rawAuto = db.prepare('SELECT auto_review_after_gate, auto_rework_on_changes_requested FROM projects WHERE id = ?').get(cur.id)
    const nextAutoReviewCol = patch.autoReviewAfterGate !== undefined
      ? (patch.autoReviewAfterGate === null ? null : (patch.autoReviewAfterGate ? 1 : 0))
      : (rawAuto?.auto_review_after_gate ?? null)
    const nextAutoReworkCol = patch.autoReworkOnChangesRequested !== undefined
      ? (patch.autoReworkOnChangesRequested === null ? null : (patch.autoReworkOnChangesRequested ? 1 : 0))
      : (rawAuto?.auto_rework_on_changes_requested ?? null)
    const next = {
      name: patch.name !== undefined ? clampText(String(patch.name || '').trim() || cur.name, PROJECT_TEXT_LIMITS.name) : cur.name,
      displayName: patch.displayName !== undefined ? clampText(String(patch.displayName || '').trim() || cur.displayName, PROJECT_TEXT_LIMITS.displayName) : cur.displayName,
      accent: patch.accent !== undefined ? String(patch.accent || cur.accent) : cur.accent,
      description: patch.description !== undefined ? clampText(String(patch.description || ''), PROJECT_TEXT_LIMITS.description) : cur.description,
      repoPath: patch.repoPath !== undefined ? assertMaxLength('repoPath', String(patch.repoPath || '').trim(), PROJECT_TEXT_LIMITS.repoPath) : cur.repoPath,
      githubRepo: patch.githubRepo !== undefined ? assertMaxLength('githubRepo', String(patch.githubRepo || '').trim(), PROJECT_TEXT_LIMITS.githubRepo) : cur.githubRepo,
      remoteUrl: patch.remoteUrl !== undefined ? assertMaxLength('remoteUrl', String(patch.remoteUrl || '').trim(), PROJECT_TEXT_LIMITS.remoteUrl) : cur.remoteUrl,
      defaultBranch: patch.defaultBranch !== undefined ? assertMaxLength('defaultBranch', String(patch.defaultBranch || 'main').trim() || 'main', PROJECT_TEXT_LIMITS.defaultBranch) : cur.defaultBranch,
      testCommand: patch.testCommand !== undefined ? assertMaxLength('testCommand', String(patch.testCommand || '').trim(), PROJECT_TEXT_LIMITS.testCommand) : cur.testCommand,
      testTimeoutSec: patch.testTimeoutSec !== undefined ? clampProjectTimeoutSec(patch.testTimeoutSec, 0) : (cur.testTimeoutSec || 0),
      ownerAgentId: patch.ownerAgentId !== undefined ? String(patch.ownerAgentId || '') : cur.ownerAgentId,
      reviewerAgentId: patch.reviewerAgentId !== undefined ? String(patch.reviewerAgentId || '') : cur.reviewerAgentId,
      autoDispatch: patch.autoDispatch !== undefined ? Boolean(patch.autoDispatch) : cur.autoDispatch,
      autoAnswerRoutine: patch.autoAnswerRoutine !== undefined ? Boolean(patch.autoAnswerRoutine) : cur.autoAnswerRoutine,
      autoMergeAfterReview: patch.autoMergeAfterReview !== undefined ? Boolean(patch.autoMergeAfterReview) : cur.autoMergeAfterReview,
      requireHumanForDeploy: patch.requireHumanForDeploy !== undefined ? Boolean(patch.requireHumanForDeploy) : cur.requireHumanForDeploy,
      requireUiConfirm: patch.requireUiConfirm !== undefined ? Boolean(patch.requireUiConfirm) : Boolean(cur.requireUiConfirm),
      updatedAt: nowMs(),
    }
    db.prepare(`
      UPDATE projects SET name = ?, display_name = ?, accent = ?, description = ?, repo_path = ?, github_repo = ?,
        remote_url = ?, default_branch = ?, test_command = ?, test_timeout_sec = ?, owner_agent_id = ?, reviewer_agent_id = ?,
        auto_dispatch = ?, auto_answer_routine = ?, auto_merge_after_review = ?, require_human_for_deploy = ?, require_ui_confirm = ?,
        auto_review_after_gate = ?, auto_rework_on_changes_requested = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.name, next.displayName, next.accent, next.description, next.repoPath, next.githubRepo,
      next.remoteUrl, next.defaultBranch, next.testCommand, next.testTimeoutSec, next.ownerAgentId, next.reviewerAgentId,
      next.autoDispatch ? 1 : 0, next.autoAnswerRoutine ? 1 : 0, next.autoMergeAfterReview ? 1 : 0,
      next.requireHumanForDeploy ? 1 : 0, next.requireUiConfirm ? 1 : 0,
      nextAutoReviewCol, nextAutoReworkCol,
      next.updatedAt, cur.id,
    )
    // Follow settings only while this is still the untouched generated draft.
    const draft = getMemory(conventionId(cur.id))
    const original = projectConvention(cur)
    const updated = projectConvention({ ...next, id: cur.id })
    if (draft?.authorRole === 'system' && draft.scope === 'project' && draft.scopeId === cur.id
        && draft.status === 'approved' && !draft.archivedAt && draft.category === 'convention'
        && draft.title === original.title && draft.content === original.content && original.content !== updated.content) {
      saveMemory({ id: draft.id, ...updated }, { source: 'project-settings' })
    }
    return getProject(cur.id)
  }

  const artifacts = createArtifactRows(db)

  // Single-table delete of the project row only. Kept for internal/test use; the delete-project RPC goes
  // through deleteProjectCascade so no card, topic or document is left pointing at a missing project.
  function deleteProject(id) {
    const pid = String(id || '')
    const prevAvatar = db.prepare('SELECT avatar_file FROM projects WHERE id = ? AND system_key IS NULL').get(pid)?.avatar_file || ''
    const res = db.prepare('DELETE FROM projects WHERE id = ? AND system_key IS NULL').run(pid)
    const deleted = Number(res.changes || 0) > 0
    if (deleted && prevAvatar) {
      try { unlinkProjectAvatarFile(dataDir, prevAvatar) } catch {}
    }
    return { deleted }
  }

  // Every table carrying project_id (no REFERENCES on these, so nothing cascades by itself). Order = children
  // before parents: queue/counter/usage/token/schedule/document rows first, then todos, then topics.
  const PROJECT_CASCADE_TABLES = Object.freeze([
    'todo_queue', 'schedules', 'documents', 'usage_records', 'memory_tokens', 'todo_counters', 'todos', 'topics',
  ])
  // Rows keyed by a deleted todo/topic id (topic_messages / topic_queue / todo_watches). FOREIGN KEY … ON
  // DELETE CASCADE would drop most of them, but they are deleted explicitly so the counts are reported.
  const PROJECT_CHILD_SQL = Object.freeze({
    topic_messages: 'topic_id IN (SELECT id FROM topics WHERE project_id = ?)',
    topic_queue: 'topic_id IN (SELECT id FROM topics WHERE project_id = ?)',
    todo_watches: 'todo_id IN (SELECT id FROM todos WHERE project_id = ?) OR topic_id IN (SELECT id FROM topics WHERE project_id = ?)',
    schedule_runs: 'schedule_id IN (SELECT id FROM schedules WHERE project_id = ?)',
    wake_log: 'todo_id IN (SELECT id FROM todos WHERE project_id = ?) OR topic_id IN (SELECT id FROM topics WHERE project_id = ?)',
    topic_archive_log: 'topic_id IN (SELECT id FROM topics WHERE project_id = ?)',
    external_waits: 'topic_id IN (SELECT id FROM topics WHERE project_id = ?)',
    card_observations: 'card_id IN (SELECT id FROM cards WHERE project_id = ? OR todo_id IN (SELECT id FROM todos WHERE project_id = ?) OR topic_id IN (SELECT id FROM topics WHERE project_id = ?))',
    cards: 'project_id = ? OR todo_id IN (SELECT id FROM todos WHERE project_id = ?) OR topic_id IN (SELECT id FROM topics WHERE project_id = ?)',
    applied_settlements: 'topic_id IN (SELECT id FROM topics WHERE project_id = ?) OR todo_id IN (SELECT id FROM todos WHERE project_id = ?)',
  })

  function childParams(table, pid) {
    if (table === 'cards' || table === 'card_observations') return [pid, pid, pid]
    return table === 'todo_watches' || table === 'wake_log' || table === 'applied_settlements' ? [pid, pid] : [pid]
  }

  /** Read-only: how many rows deleteProjectCascade(projectId) would remove, per table. */
  function countProjectCascade(projectId) {
    const pid = String(projectId || '')
    const cascade = {}
    for (const t of PROJECT_CASCADE_TABLES) {
      cascade[t] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id = ?`).get(pid)?.n || 0)
    }
    const children = {}
    for (const [t, where] of Object.entries(PROJECT_CHILD_SQL)) {
      children[t] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`).get(...childParams(t, pid))?.n || 0)
    }
    const phaseCount = phases => Number(db.prepare(
      `SELECT COUNT(*) AS n FROM todos WHERE project_id = ? AND phase IN (${phases.map(() => '?').join(',')})`,
    ).get(pid, ...phases)?.n || 0)
    const running = phaseCount(['building', 'reviewing', 'merging'])
    const queued = phaseCount(['queued'])
    const exists = Boolean(db.prepare('SELECT 1 FROM projects WHERE id = ?').get(pid))
    return { projectId: pid, exists, running, queued, cascade, children }
  }

  /**
   * Delete one project and every row that belongs to it in a single transaction (all-or-nothing).
   * Returns the per-table affected row counts.
   */
  function deleteProjectCascade(projectId) {
    const pid = String(projectId || '')
    const curRow = db.prepare('SELECT system_key, avatar_file FROM projects WHERE id = ?').get(pid)
    if (curRow?.system_key) throw new Error('系统项目不可删除')
    const prevAvatar = curRow?.avatar_file || ''
    const cascade = {}
    const children = {}
    let deleted = false
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const [t, where] of Object.entries(PROJECT_CHILD_SQL)) {
        children[t] = Number(db.prepare(`DELETE FROM ${t} WHERE ${where}`).run(...childParams(t, pid)).changes || 0)
      }
      db.prepare('DELETE FROM kv_state WHERE key IN (SELECT ? || id FROM todos WHERE project_id = ?)').run(RUN_LOG_SEQ_KV_PREFIX, pid)
      for (const t of PROJECT_CASCADE_TABLES) {
        cascade[t] = Number(db.prepare(`DELETE FROM ${t} WHERE project_id = ?`).run(pid).changes || 0)
      }
      artifacts.detachProject(pid)
      deleted = Number(db.prepare('DELETE FROM projects WHERE id = ?').run(pid).changes || 0) > 0
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
    if (deleted && prevAvatar) {
      try { unlinkProjectAvatarFile(dataDir, prevAvatar) } catch {}
    }
    return { deleted, cascade, children }
  }

  // Agents
  function listAgents({ accountId } = {}) {
    const own = accountFilter(accountId, { own: 'account_id' })
    return db.prepare(`SELECT * FROM agents ${own ? `WHERE ${own.sql}` : ''} ORDER BY is_builtin DESC, created_at ASC`).all(...(own?.params || [])).map(mapAgent)
  }

  /** The Chief of an account: the configured one for the administrator, the chief of its own team for the others. */
  function getChiefAgentId(accountId = '') {
    const configured = getSettings()?.chiefAgentId || ''
    if (!accountId) return configured
    return db.prepare("SELECT id FROM agents WHERE account_id = ? AND role = 'chief' ORDER BY is_builtin DESC, created_at LIMIT 1").get(accountId)?.id || configured
  }

  /** The settings an account works with. The charter is the administrator's text, for the own team only. */
  function getAccountSettings(accountId = '') {
    const settings = getSettings()
    return accountId ? { ...settings, charter: '', chiefAgentId: getChiefAgentId(accountId) } : settings
  }

  function getAgent(id) {
    return mapAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(String(id || '')))
  }

  // Teams start as copies, so a name is only unique within one account. Without one the administrator's agent wins.
  function findAgentByRef(ref, accountId) {
    const q = String(ref || '').trim()
    if (!q) return null
    const own = accountFilter(accountId, { own: 'account_id' })
    return getAgent(q) || mapAgent(db.prepare(`SELECT * FROM agents WHERE lower(name) = lower(?) ${own ? `AND ${own.sql}` : ''}
      ORDER BY account_id <> '' LIMIT 1`).get(q, ...(own?.params || [])))
  }

  function saveAgent(input = {}) {
    const existing = input.id ? getAgent(input.id) : null
    const id = existing ? existing.id : String(input.id || genId('agent')).trim()
    const name = clampText(String(input.name ?? existing?.name ?? '').trim(), 80)
    if (!name) throw new Error('Agent 名称不能为空')
    const harness = String(input.harness ?? existing?.harness ?? getSettings().defaultHarness ?? 'hermes-acp').trim() || 'hermes-acp'
    const authMode = normalizeAuthMode(input.authMode ?? existing?.authMode, 'native')
    const profile = String(input.profile ?? existing?.profile ?? '').trim()
    const provider = String(input.provider ?? existing?.provider ?? '').trim()
    const model = String(input.model ?? existing?.model ?? '').trim()
    const effort = String(input.effort ?? input.reasoningEffort ?? existing?.effort ?? '').trim()
    const sandbox = String(input.sandbox ?? input.sandboxMode ?? existing?.sandbox ?? 'workspace-write').trim()
    const approvalPolicy = String(input.approvalPolicy ?? existing?.approvalPolicy ?? 'on-request').trim()
    const baseUrl = String(input.baseUrl ?? existing?.baseUrl ?? '').trim()
    const customModel = input.customModel !== undefined ? Boolean(input.customModel) : Boolean(existing?.customModel)
    const rawSystemPrompt = input.systemPrompt !== undefined ? String(input.systemPrompt ?? '') : String(existing?.systemPrompt ?? '')
    if (!existing || rawSystemPrompt !== String(existing.systemPrompt ?? '')) {
      assertMaxLength('systemPrompt', rawSystemPrompt, MAX_SYSTEM_PROMPT_CHARS)
    }
    const systemPrompt = rawSystemPrompt
    const modelCooldownMinutes = normalizeCooldownMinutes(input.modelCooldownMinutes ?? existing?.modelCooldownMinutes)
    const quotaCooldownMinutes = normalizeQuotaCooldownMinutes(input.quotaCooldownMinutes ?? existing?.quotaCooldownMinutes)
    const autoFallback = input.autoFallback !== undefined ? Boolean(input.autoFallback) : (existing ? existing.autoFallback : true)
    const crossFamilyReview = input.crossFamilyReview !== undefined && input.crossFamilyReview !== null
      ? Boolean(input.crossFamilyReview)
      : (existing ? existing.crossFamilyReview !== false : true)

    const fallbackPrimary = { harness, authMode, profile, provider, model, effort, sandbox, baseUrl, customModel }
    const sourceConfigs = input.modelConfigs !== undefined
      ? input.modelConfigs
      : (Array.isArray(existing?.modelConfigs) && existing.modelConfigs.length > 0 && input.profile !== undefined
        ? existing.modelConfigs.map((cfg, i) => (i === 0 ? { ...cfg, profile } : cfg))
        : existing?.modelConfigs)
    const modelConfigs = normalizeModelConfigs(
      sourceConfigs,
      fallbackPrimary,
      { enforceLimits: true },
    )
    // Keep primary fields in sync with modelConfigs[0] when caller provided modelConfigs directly
    const primary = modelConfigs[0]
    const t = nowMs()

    if (existing) {
      db.prepare(`
        UPDATE agents SET name = ?, role = ?, role_label = ?, avatar = ?, description = ?,
          harness = ?, auth_mode = ?, profile = ?, provider = ?, model = ?, effort = ?, sandbox = ?,
          approval_policy = ?, base_url = ?, custom_model = ?, system_prompt = ?, model_configs_json = ?,
          auto_fallback = ?, model_cooldown_minutes = ?, quota_cooldown_minutes = ?, cross_family_review = ?, updated_at = ?
        WHERE id = ?
      `).run(
        name,
        String(input.role ?? existing.role ?? 'builder'),
        String(input.roleLabel ?? existing.roleLabel ?? ''),
        String(input.avatar ?? existing.avatar ?? ''),
        clampText(String(input.description ?? existing.description ?? ''), 500),
        primary.harness, primary.authMode, primary.profile, primary.provider, primary.model,
        primary.effort, primary.sandbox || sandbox, approvalPolicy, primary.baseUrl, primary.customModel ? 1 : 0,
        systemPrompt, JSON.stringify(modelConfigs), autoFallback ? 1 : 0,
        modelCooldownMinutes, quotaCooldownMinutes, crossFamilyReview ? 1 : 0, t, id,
      )
    } else {
      db.prepare(`
        INSERT INTO agents (
          id, name, role, role_label, avatar, description,
          harness, auth_mode, profile, provider, model, effort, sandbox, approval_policy, base_url, custom_model,
          system_prompt, model_configs_json, auto_fallback, model_cooldown_minutes, quota_cooldown_minutes, is_builtin,
          cross_family_review, created_at, updated_at, account_id
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        id, name,
        String(input.role || 'builder'),
        String(input.roleLabel || ''),
        String(input.avatar || ''),
        clampText(String(input.description || ''), 500),
        primary.harness, primary.authMode, primary.profile, primary.provider, primary.model,
        primary.effort, primary.sandbox || sandbox, approvalPolicy, primary.baseUrl, primary.customModel ? 1 : 0,
        systemPrompt, JSON.stringify(modelConfigs), autoFallback ? 1 : 0,
        modelCooldownMinutes, quotaCooldownMinutes, input.isBuiltin ? 1 : 0, crossFamilyReview ? 1 : 0, t, t, String(input.accountId || ''),
      )
    }
    return getAgent(id)
  }

  function deleteAgent(id) {
    const ag = getAgent(id)
    if (!ag) return { deleted: false }
    if (ag.isBuiltin && ag.role === 'chief') throw new Error('无法删除内置总管角色')
    const res = db.prepare('DELETE FROM agents WHERE id = ?').run(ag.id)
    return { deleted: Number(res.changes || 0) > 0 }
  }

  // Cooldowns
  function recordConfigCooldown({ agentId, configId, category = 'unknown', reason = '', failedAt = nowMs() }) {
    const t = nowMs()
    db.prepare(`
      INSERT INTO config_cooldowns (agent_id, config_id, category, reason, failed_at, updated_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(agent_id, config_id) DO UPDATE SET
        category = excluded.category,
        reason = excluded.reason,
        failed_at = excluded.failed_at,
        updated_at = excluded.updated_at
    `).run(String(agentId), String(configId), String(category), clampText(reason, 500), Number(failedAt), t)
    return listCooldownsForAgent(agentId)
  }

  // #75: lift only the quota cooldowns of one agent (manual 继续); fault cooldowns keep running.
  function clearQuotaCooldowns(agentId) {
    db.prepare('DELETE FROM config_cooldowns WHERE agent_id = ? AND category = ?').run(String(agentId), QUOTA_COOLDOWN_CATEGORY)
    return listCooldownsForAgent(agentId)
  }

  // #75 quota pauses
  const mapQuotaPause = row => row && ({
    id: row.id,
    agentId: row.agent_id,
    reason: row.reason || '',
    pausedAt: Number(row.paused_at || 0),
    untilMs: Number(row.until_ms || 0),
    configCount: Number(row.config_count || 0),
    resumedAt: Number(row.resumed_at || 0),
    resumedBy: row.resumed_by || '',
    resumeNote: row.resume_note || '',
  })

  function getActiveQuotaPause(agentId) {
    return mapQuotaPause(db.prepare('SELECT * FROM quota_pauses WHERE agent_id = ? AND resumed_at = 0 ORDER BY paused_at DESC LIMIT 1').get(String(agentId || ''))) || null
  }

  function listActiveQuotaPauses() {
    return db.prepare('SELECT * FROM quota_pauses WHERE resumed_at = 0 ORDER BY paused_at ASC').all().map(mapQuotaPause)
  }

  function listQuotaPauseHistory(limit = 20) {
    const n = Math.max(1, Math.min(200, Number(limit) || 20))
    return db.prepare('SELECT * FROM quota_pauses ORDER BY paused_at DESC LIMIT ?').all(n).map(mapQuotaPause)
  }

  // At most one active pause per agent: an existing one is refreshed (reason / until), never duplicated.
  function openQuotaPause({ agentId, reason = '', untilMs = 0, configCount = 0, pausedAt = nowMs() }) {
    const existing = getActiveQuotaPause(agentId)
    if (existing) {
      db.prepare('UPDATE quota_pauses SET reason = ?, until_ms = ?, config_count = ? WHERE id = ?')
        .run(clampText(String(reason || existing.reason), 500), Number(untilMs || 0), Number(configCount || 0), existing.id)
      return { pause: getActiveQuotaPause(agentId), opened: false }
    }
    const id = genId('qpz')
    db.prepare(`
      INSERT INTO quota_pauses (id, agent_id, reason, paused_at, until_ms, config_count, resumed_at, resumed_by, resume_note)
      VALUES (?,?,?,?,?,?,0,'','')
    `).run(id, String(agentId), clampText(String(reason || ''), 500), Number(pausedAt), Number(untilMs || 0), Number(configCount || 0))
    return { pause: mapQuotaPause(db.prepare('SELECT * FROM quota_pauses WHERE id = ?').get(id)), opened: true }
  }

  function closeQuotaPause(agentId, { by = 'user', note = '', at = nowMs() } = {}) {
    const existing = getActiveQuotaPause(agentId)
    if (!existing) return null
    db.prepare('UPDATE quota_pauses SET resumed_at = ?, resumed_by = ?, resume_note = ? WHERE id = ?')
      .run(Number(at) || 1, String(by || 'user'), clampText(String(note || ''), 500), existing.id)
    return mapQuotaPause(db.prepare('SELECT * FROM quota_pauses WHERE id = ?').get(existing.id))
  }

  function clearConfigCooldowns(agentId, configId = '') {
    if (configId) {
      db.prepare('DELETE FROM config_cooldowns WHERE agent_id = ? AND config_id = ?').run(String(agentId), String(configId))
    } else {
      db.prepare('DELETE FROM config_cooldowns WHERE agent_id = ?').run(String(agentId))
    }
    return listCooldownsForAgent(agentId)
  }

  // Memories & memory tokens
  // #62 archive is a separate column, orthogonal to the review status (pending/approved/rejected keep their
  // meaning and the pending queue is untouched): archived_at > 0 = parked by a person, never injected, hidden from
  // default lists (MCP list_memories included), restorable by setting it back to 0. Only reviewed rows
  // (approved/rejected) can be archived, so a pending row always stays in the review queue.
  // merged_from_json = source ids of a memory created by merging (#62 C.6).
  function ensureMemoryGovernanceSchema() {
    // A curation interval can outlive the 1,000-row audit log.
    ensureColumn(db, 'memories', 'created_revision', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumn(db, 'memories', 'author_role', "TEXT NOT NULL DEFAULT 'legacy'")
    db.exec(`CREATE TABLE IF NOT EXISTS memory_digests (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, revision INTEGER NOT NULL,
      actor TEXT NOT NULL, created_at INTEGER NOT NULL, digest_json TEXT NOT NULL
    )`)
    ensureColumn(db, 'memories', 'archived_at', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumn(db, 'memories', 'merged_from_json', "TEXT NOT NULL DEFAULT ''")
    db.exec('CREATE INDEX IF NOT EXISTS idx_memories_inject ON memories(status, archived_at, scope, scope_id)')
  }
  ensureMemoryGovernanceSchema()

  const MEMORY_PAGE_MAX = 500
  function normalizeArchivedFilter(v) {
    if (v === true || v === 'only' || v === 'archived') return 'only'
    if (v === 'include' || v === 'all') return 'include'
    return 'exclude'
  }

  // Structured filters stay in SQL. Text relevance needs the entire readable set before LIMIT.
  function memoryWhere({ scope = '', scopeId = '', category = '', status = '', archived = 'exclude', accountId } = {}) {
    if (status === 'active') status = 'approved'
    const clauses = []
    const params = []
    if (scope) { clauses.push('scope = ?'); params.push(String(scope)) }
    if (scopeId) { clauses.push('scope_id = ?'); params.push(String(scopeId)) }
    if (category) { clauses.push('category = ?'); params.push(String(category)) }
    if (status) { clauses.push('status = ?'); params.push(String(status)) }
    const a = normalizeArchivedFilter(archived)
    if (a === 'exclude') clauses.push('archived_at = 0')
    else if (a === 'only') clauses.push('archived_at > 0')
    onlyAccount(clauses, params, accountId, { memory: 'memories.' })
    return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
  }

  function pageArgs({ limit, offset } = {}) {
    const l = Number(limit)
    if (!Number.isFinite(l) || l <= 0) return { sql: '', params: [], limit: 0, offset: 0 }
    const lim = Math.min(MEMORY_PAGE_MAX, Math.floor(l))
    const off = Math.max(0, Math.floor(Number(offset) || 0))
    return { sql: ' LIMIT ? OFFSET ?', params: [lim, off], limit: lim, offset: off }
  }

  function memoryRows(filters, page = pageArgs()) {
    const { where, params } = memoryWhere(filters || {})
    return db.prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC, created_at DESC${page.sql}`)
      .all(...params, ...page.params).map(mapMemory)
  }

  function searchMemories(filters, readScope) {
    const { limit, offset } = pageArgs(filters || {})
    return queryKnowledge(memoryRows(filters), {
      type: 'memory', query: filters?.query, ranking: filters?.ranking, readScope, getTodoNumber, limit, offset,
    })
  }

  /** Same shape as before #62 (an array); archived rows are excluded unless `archived: 'include' | 'only'`. */
  function listMemories(filters = {}, readScope) {
    if (readScope || String(filters?.query || '').trim()) return searchMemories(filters, readScope).rows
    return memoryRows(filters, pageArgs(filters || {}))
  }

  function countMemories(filters = {}, readScope) {
    if (readScope || String(filters?.query || '').trim()) return searchMemories(filters, readScope).total
    const { where, params } = memoryWhere(filters || {})
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM memories ${where}`).get(...params)?.n || 0)
  }

  /** Paged list with the total matching rows (before LIMIT). */
  function listMemoriesPage(filters = {}, readScope) {
    const page = pageArgs(filters || {})
    if (readScope || String(filters?.query || '').trim()) {
      const { rows, total } = searchMemories(filters, readScope)
      return { memories: rows, total, limit: page.limit, offset: page.offset }
    }
    return { memories: listMemories(filters), total: countMemories(filters), limit: page.limit, offset: page.offset }
  }

  // One SQLite snapshot. The owner predicate precedes both the counts and the scan budget.
  function tidyRows({ scope, scopeId, projectId }, readScope) {
    const legacy = scope === 'legacy'
    if (readScope && (legacy || !memoryInScope({ scope, scopeId }, readScope))) return []
    const where = legacy ? (projectId ? "WHERE m.scope='global' OR (m.scope='project' AND m.scope_id=?)" : '')
      : 'WHERE m.scope=? AND m.scope_id=?'
    const params = legacy ? (projectId ? [projectId] : []) : [scope, scopeId]
    const rows = db.prepare(`SELECT m.*,
      (SELECT max(revision) FROM memory_history WHERE memory_id=m.id) AS revision,
      (m.source_todo_id='' OR EXISTS (SELECT 1 FROM todos t WHERE t.id=m.source_todo_id
        AND (m.scope<>'project' OR t.project_id=m.scope_id))) AND
      (m.source_topic_id='' OR EXISTS (SELECT 1 FROM topics t WHERE t.id=m.source_topic_id
        AND (m.scope<>'project' OR t.project_id=m.scope_id))) AS source_valid
      FROM memories m ${where} ORDER BY m.updated_at DESC,m.created_at DESC,m.rowid`)
      .all(...params).map(row => ({ ...mapMemory(row), revision: row.revision || row.created_revision,
        sourceValid: Boolean(row.source_valid) }))
    const byId = new Map(rows.map(row => [row.id, row]))
    for (const m of rows) {
      m.sourceValid &&= m.mergedFrom.every(id => {
        const source = byId.get(id)
        return source && source.scope === m.scope && source.scopeId === m.scopeId
      })
    }
    return rows
  }

  /** Candidates for prompt injection: approved, not archived, global | this project | this agent (pure SQL). */
  function listInjectableMemories({ projectId = '', agentId = '', accountId = '' } = {}) {
    // #578 Shared memories of the account the project or agent belongs to; without either, of the account that asks.
    const account = projectId || agentId ? accounts.ownerOf({ projectId, agentId }) : accountId
    const ors = [`(scope = 'global' AND scope_id ${account ? '= ?' : 'NOT IN (SELECT id FROM accounts)'})`]
    const params = account ? [account] : []
    if (projectId) { ors.push("(scope = 'project' AND scope_id = ?)"); params.push(String(projectId)) }
    if (agentId) { ors.push("(scope = 'agent' AND scope_id = ?)"); params.push(String(agentId)) }
    return db.prepare(`
      SELECT * FROM memories
      WHERE status = 'approved' AND archived_at = 0 AND (${ors.join(' OR ')})
      ORDER BY updated_at DESC, created_at DESC
    `).all(...params).map(mapMemory)
  }

  /**
   * #62 budgeted injection: candidates → category priority / updated_at desc → cut at maxItems or maxChars.
   * When cut, a notice entry ("另有 N 条记忆因预算未注入") is appended so the prompt states what is missing.
   */
  function selectMemoriesForInjection({ projectId = '', agentId = '', budget = null, env = process.env } = {}) {
    const candidates = listInjectableMemories({ projectId, agentId })
    const res = applyMemoryBudget(candidates, resolveMemoryBudget(budget, env))
    const memories = res.truncated ? [...res.injected, budgetNoticeEntry(res)] : res.injected
    return {
      memories,
      stats: {
        projectId: String(projectId || ''),
        agentId: String(agentId || ''),
        total: res.total,
        injected: res.injectedCount,
        omitted: res.omittedCount,
        injectedChars: res.injectedChars,
        totalChars: res.totalChars,
        budget: res.budget,
        injectedIds: res.injected.map(m => m.id),
        omittedIds: res.omitted.map(m => m.id),
      },
    }
  }

  const conventionId = pid => `mem-settings-${pid}`

  function homeCandidates(projectId, agentId, { seed = true, preview = false, accountId } = {}) {
    const rows = listInjectableMemories({ projectId, agentId, accountId })
    let previewId = ''
    const project = projectId && (seed || preview) && getProject(projectId)
    const draft = project ? projectConvention(project) : null
    // An archived/rejected draft is an explicit choice. Never re-activate it on cold start.
    if (draft && !rows.some(m => m.scope === 'project' && m.category === 'convention')) {
      const id = conventionId(projectId)
      if (!getMemory(id)) {
        if (preview) previewId = id
        rows.push(preview
          ? { ...draft, id, updatedAt: nowMs(), status: 'approved' }
          : saveMemory({ id, ...draft }, { source: 'project-settings' }))
      }
    }
    return { rows, draft, previewId }
  }

  // #298: taken into use at the end of openCoreDb. A failure there only turns the index off.
  const memoryFts = createMemoryFts(db, { log })

  /**
   * `task` ({ title, body } of the caller's own card or topic) orders the rows after the conventions and
   * kept guardrails by relevance. Ranking sees only `rows`, the caller's injectable set, and a preview ranks
   * without writing. `ordering` says what decided the order: `task`, or why the previous order stands
   * (`disabled`, `no_task`, `no_match`, `no_room` = matches withheld so no convention or guardrail loses room).
   */
  function selectMemoryHome({ projectId = '', agentId = '', seed = true, preview = false, task = null, ...options } = {}) {
    const enabled = memoryRelevanceEnabled(options.env)
    if (enabled && !preview) memoryFts.start() // also handles switching on after an opt-out at startup
    const { rows, previewId } = homeCandidates(projectId, agentId, { seed, preview })
    const relevance = task && enabled ? memoryFts.rank(rows, task, { readOnly: preview }) : null
    const home = buildMemoryHome(rows, { projectId, agentId, ...options, relevance })
    const { taskMatched, taskWithheld } = home.stats
    home.stats.ordering = taskMatched ? 'task' : !enabled ? 'disabled' : !task ? 'no_task' : taskWithheld ? 'no_room' : 'no_match'
    return preview ? { ...home, previewId } : home
  }

  /** Overview counts straight from SQL (GROUP BY), plus the injectable index size. */
  function memoryOverview() {
    const rows = db.prepare(`
      SELECT scope, status, (archived_at > 0) AS archived, COUNT(*) AS n FROM memories GROUP BY scope, status, archived
    `).all()
    const out = {
      total: 0,
      archived: 0,
      byScope: { global: 0, project: 0, agent: 0, other: 0 },
      byStatus: { approved: 0, pending: 0, rejected: 0, other: 0 },
      byScopeId: [],
      injectable: 0,
      injectableChars: 0,
    }
    for (const r of rows) {
      const n = Number(r.n || 0)
      out.total += n
      const scope = ['global', 'project', 'agent'].includes(r.scope) ? r.scope : 'other'
      out.byScope[scope] += n
      const st = ['approved', 'pending', 'rejected'].includes(r.status) ? r.status : 'other'
      out.byStatus[st] += n
      if (Number(r.archived)) out.archived += n
    }
    out.byScopeId = db.prepare(`
      SELECT scope, scope_id AS scopeId, COUNT(*) AS n FROM memories WHERE scope IN ('project', 'agent')
      GROUP BY scope, scope_id ORDER BY n DESC
    `).all().map(r => ({ scope: r.scope, scopeId: r.scopeId || '', count: Number(r.n || 0) }))
    const injectable = db.prepare(`
      SELECT * FROM memories WHERE status = 'approved' AND archived_at = 0 AND scope IN ('global', 'project', 'agent')
    `).all().map(mapMemory)
    out.injectable = injectable.length
    out.injectableChars = estimateIndexChars(injectable)
    return out
  }

  const MEMORY_HISTORY_LIMIT = 1000

  function getMemoryRevision() {
    const row = db.prepare('SELECT COALESCE(MAX(revision), 0) AS rev FROM memory_history').get()
    return Number(row?.rev || 0)
  }

  function snapshotMemoryForHistory(mem) {
    if (!mem) return null
    const cleaned = redactMemoryFields({
      title: mem.title || '',
      content: mem.content || '',
      reviewNote: mem.reviewNote || '',
    })
    return {
      redacted: cleaned.redacted,
      data: {
        id: mem.id,
        scope: mem.scope || 'global',
        scopeId: mem.scopeId || '',
        category: mem.category || 'general',
        title: cleaned.title,
        content: cleaned.content,
        status: mem.status || 'approved',
        sourceTodoId: mem.sourceTodoId || '',
        sourceTopicId: mem.sourceTopicId || '',
        authorAgentId: mem.authorAgentId || '',
        authorRole: mem.authorRole || 'legacy',
        reviewNote: cleaned.reviewNote,
        archivedAt: Number(mem.archivedAt || 0),
        mergedFrom: Array.isArray(mem.mergedFrom) ? mem.mergedFrom : [],
        createdAt: Number(mem.createdAt || 0),
        updatedAt: Number(mem.updatedAt || 0),
      },
    }
  }

  const mapMemoryHistory = row => row && ({
    id: row.id,
    revision: Number(row.revision || 0),
    memoryId: row.memory_id,
    scope: row.scope || 'global',
    scopeId: row.scope_id || '',
    normKey: row.norm_key || '',
    action: row.action,
    prev: safeParseJson(row.prev_json, null),
    next: safeParseJson(row.next_json, null),
    actor: row.actor || 'system',
    actorKind: row.actor_kind || 'system',
    source: row.source || '',
    reason: row.reason || '',
    redacted: Boolean(row.redacted),
    undoable: Boolean(row.undoable) && !Number(row.undone_by_revision || 0),
    undoneByRevision: Number(row.undone_by_revision || 0),
    createdAt: Number(row.created_at || 0),
  })

  function recordMemoryHistory({ action, prev = null, next = null, actor = 'system', actorKind = 'system', source = '', reason = '', undoable = true } = {}) {
    const ref = next || prev
    if (!ref?.id) return null
    const rev = getMemoryRevision() + 1
    const prevSnap = snapshotMemoryForHistory(prev)
    const nextSnap = snapshotMemoryForHistory(next)
    const reasonClean = redactMemoryFields({ reason: String(reason || ''), source: String(source || '') })
    const wasRedacted = Boolean(prevSnap?.redacted || nextSnap?.redacted || reasonClean.redacted)
    const normKey = normalizeMemoryKey(ref.scope, ref.scopeId, (prev || next).title, (prev || next).content)
    const id = genId('mhist')
    const t = nowMs()
    db.prepare(`
      INSERT INTO memory_history (
        id, revision, memory_id, scope, scope_id, norm_key, action,
        prev_json, next_json, actor, actor_kind, source, reason,
        redacted, undoable, undone_by_revision, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)
    `).run(
      id, rev, ref.id, String(ref.scope || 'global'), String(ref.scopeId || ''), normKey, String(action || 'update'),
      prevSnap ? JSON.stringify(prevSnap.data) : null,
      nextSnap ? JSON.stringify(nextSnap.data) : null,
      String(actor || 'system').slice(0, 120),
      String(actorKind || 'system').slice(0, 40),
      String(reasonClean.source || '').slice(0, 160),
      String(reasonClean.reason || '').slice(0, 240),
      wasRedacted ? 1 : 0,
      undoable && !wasRedacted ? 1 : 0,
      t,
    )
    // Cap history size while keeping newest rows (matching Orca's 1,000-row cap).
    db.prepare(`
      DELETE FROM memory_history WHERE id IN (
        SELECT id FROM memory_history ORDER BY revision DESC LIMIT -1 OFFSET ?
      )
    `).run(MEMORY_HISTORY_LIMIT)
    return mapMemoryHistory(db.prepare('SELECT * FROM memory_history WHERE id = ?').get(id))
  }

  function listMemoryHistory({ memoryId = '', limit = 50, batchId = '', scope = '', scopeId = '', accountId } = {}, readScope) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 50))
    const filters = []
    const args = []
    if (memoryId) { filters.push('memory_id=?'); args.push(String(memoryId)) }
    if (batchId) { filters.push('id IN (SELECT history_id FROM memory_tidy_changes WHERE batch_id=?)'); args.push(String(batchId)) }
    if (scope) { filters.push('scope=? AND scope_id=?'); args.push(String(scope), String(scopeId)) }
    onlyAccount(filters, args, accountId, { memory: 'memory_history.' })
    const where = filters.length ? 'WHERE ' + filters.join(' AND ') : ''
    const rows = db.prepare(`SELECT * FROM memory_history ${where} ORDER BY revision DESC LIMIT ?`)
      .all(...args, readScope || scope ? MEMORY_HISTORY_LIMIT : lim).map(mapMemoryHistory)
    if (!readScope && !scope) return rows
    const allowed = m => (!readScope || memoryInScope(m, readScope)) && (!scope || (scope === m.scope && scopeId === m.scopeId))
    return rows.filter(h => [h, h.prev, h.next, getMemory(h.memoryId)].filter(Boolean).every(allowed)).slice(0, lim)
  }

  /**
   * Two-layer Orca readd-guard against ghost memory resurrection:
   *  1. Exact normalized-key tombstone for rows deleted/archived/rejected after `baselineRevision` (or within 14d).
   *  2. 14-day Jaccard word similarity >= 0.8 against rows retired by tidy-up or rejected in review.
   * Bypassed automatically when `userTurnText` covers >= 0.5 of the candidate memory's tokens.
   */
  function checkMemoryReaddGuard({ scope = 'global', scopeId = '', title = '', content = '', baselineRevision = 0, userTurnText = '' } = {}) {
    const candText = collapseText(`${title || ''} ${content || ''}`)
    if (!candText) return { blocked: false }
    if (userTurnText && memoryLineCoverage(candText, userTurnText) >= READD_USER_COVERAGE_BYPASS) {
      return { blocked: false, bypassedBy: 'user_turn_coverage' }
    }
    const cutoff = nowMs() - READD_GUARD_WINDOW_MS
    const normKey = normalizeMemoryKey(scope, scopeId, title, content)
    const minRev = Math.max(0, Number(baselineRevision || 0))
    const exact = minRev > 0
      ? db.prepare(`
          SELECT * FROM memory_history
          WHERE norm_key = ?
            AND action IN ('delete', 'archive', 'reject', 'retire', 'merge_archive')
            AND undone_by_revision = 0
            AND (revision > ? OR created_at >= ?)
          ORDER BY revision DESC LIMIT 1
        `).get(normKey, minRev, cutoff)
      : db.prepare(`
          SELECT * FROM memory_history
          WHERE norm_key = ?
            AND action IN ('delete', 'archive', 'reject', 'retire', 'merge_archive')
            AND undone_by_revision = 0
            AND created_at >= ?
          ORDER BY revision DESC LIMIT 1
        `).get(normKey, cutoff)
    if (exact && (minRev > 0
      ? Number(exact.revision) > minRev || exact.action === 'reject' || exact.action === 'retire' || exact.action === 'merge_archive' || exact.actor_kind === 'tidy-up'
      : exact.action === 'reject' || exact.action === 'delete' || exact.action === 'archive' || exact.action === 'retire' || exact.action === 'merge_archive' || exact.actor_kind === 'tidy-up')) {
      return {
        blocked: true,
        layer: 'exact_tombstone',
        historyId: exact.id,
        revision: Number(exact.revision),
        action: exact.action,
        reason: `该记忆与近期已${exact.action === 'reject' ? '拒绝' : (exact.action === 'delete' ? '删除' : '归档')}的条目完全一致（rev #${exact.revision}），已阻止复活；如确需恢复请撤销原记录或显式传 force=true`,
      }
    }
    const recent = db.prepare(`
      SELECT * FROM memory_history
      WHERE scope = ? AND scope_id = ?
        AND undone_by_revision = 0
        AND created_at >= ?
        AND (action = 'reject' OR actor_kind = 'tidy-up' OR action IN ('retire', 'merge_archive'))
      ORDER BY revision DESC LIMIT 120
    `).all(String(scope || 'global'), String(scopeId || ''), cutoff)
    for (const row of recent) {
      const prev = safeParseJson(row.prev_json, null)
      if (!prev) continue
      const prevText = collapseText(`${prev.title || ''} ${prev.content || ''}`)
      const sim = memoryWordSimilarity(candText, prevText)
      if (sim >= READD_SIMILARITY_THRESHOLD) {
        return {
          blocked: true,
          layer: 'similarity_14d',
          similarity: Number(sim.toFixed(2)),
          historyId: row.id,
          revision: Number(row.revision),
          action: row.action,
          matchedTitle: prev.title || '',
          reason: `该记忆与 14 天内已${row.action === 'reject' ? '拒绝' : '整理归档'}的「${prev.title || row.memory_id}」高度相似（${Math.round(sim * 100)}%），已阻止重复写入；如用户明确重提或确需写入请显式传 force=true`,
        }
      }
    }
    return { blocked: false }
  }

  /** Archive / restore without touching updated_at (archiving is not an edit). Pending rows are refused. */
  function setMemoryArchived(id, archived = true, audit = null) {
    const existing = getMemory(id)
    if (!existing) throw new Error(`记忆不存在：${id}`)
    if (archived && existing.status === 'pending') throw new Error('待审核的记忆不能归档，请先批准或拒绝')
    const want = Boolean(archived)
    const was = Boolean(existing.archivedAt)
    db.prepare('UPDATE memories SET archived_at = ? WHERE id = ?').run(want ? (existing.archivedAt || nowMs()) : 0, existing.id)
    const saved = getMemory(existing.id)
    if (want !== was && !audit?.skipHistory) {
      recordMemoryHistory({
        action: audit?.action || (want ? 'archive' : 'restore'),
        prev: existing,
        next: saved,
        actor: audit?.actor || 'system',
        actorKind: audit?.actorKind || 'system',
        source: audit?.source || '',
        reason: audit?.reason || '',
      })
    }
    return saved
  }

  function normalizeMergedFrom(value, selfId = '') {
    if (value === undefined || value === null) return null
    const ids = [...new Set((Array.isArray(value) ? value : [value]).map(v => String(v || '').trim()).filter(Boolean))]
    for (const id of ids) {
      if (id === selfId) throw new Error('合并来源不能包含自身')
      if (!getMemory(id)) throw new Error(`合并来源记忆不存在：${id}`)
    }
    return ids
  }

  function getMemory(id) {
    return mapMemory(db.prepare('SELECT * FROM memories WHERE id = ?').get(String(id || '')))
  }

  // `accountId` is who asks (#578). The server adds it once there is a second account; it changes nothing here.
  const ARCHIVE_ONLY_KEYS = new Set(['id', 'archived', 'accountId'])
  function saveMemory(input = {}, audit = null) {
    if (input.status === 'active') input = { ...input, status: 'approved' }
    if (input.id && input.archived !== undefined && Object.keys(input).every(k => ARCHIVE_ONLY_KEYS.has(k))) {
      return setMemoryArchived(input.id, Boolean(input.archived), audit)
    }
    const existing = input.id ? getMemory(input.id) : null
    const id = existing ? existing.id : String(input.id || genId('mem')).trim()
    const title = clampText(String(input.title ?? existing?.title ?? '').trim(), MAX_MEMORY_TITLE_CHARS)
    const limit = memoryContentLimit({ scope: input.scope ?? existing?.scope, category: input.category ?? existing?.category })
    const body = String(input.content ?? existing?.content ?? '').trim()
    if (body.length > limit && (limit > MAX_MEMORY_CONTENT_CHARS || existing?.content.length > limit)) {
      throw new Error(`记忆超过 ${limit} 字上限，请精简后保存`)
    }
    const content = clampText(body, limit)
    if (!title) throw new Error('记忆标题不能为空')
    if (!content) throw new Error('记忆内容不能为空')
    // #62 merge: only on create; sources must exist; an over-long merged body is refused instead of silently cut.
    const mergedFrom = existing ? null : normalizeMergedFrom(input.mergedFrom, id)
    if (mergedFrom?.length && String(input.content ?? '').trim().length > MAX_MEMORY_CONTENT_CHARS) {
      throw new Error(`合并后的记忆超过 ${MAX_MEMORY_CONTENT_CHARS} 字上限，请先精简草稿`)
    }
    const t = nowMs()
    if (existing) {
      db.prepare(`
        UPDATE memories SET scope = ?, scope_id = ?, category = ?, title = ?, content = ?,
          status = ?, review_note = ?, updated_at = ?
        WHERE id = ?
      `).run(
        String(input.scope ?? existing.scope),
        String(input.scopeId ?? existing.scopeId),
        String(input.category ?? existing.category),
        title, content,
        String(input.status ?? existing.status),
        String(input.reviewNote ?? existing.reviewNote),
        t, id,
      )
    } else {
      db.prepare(`
        INSERT INTO memories (
          id, scope, scope_id, category, title, content, status,
          source_todo_id, source_topic_id, author_agent_id, author_role, review_note, created_at, updated_at, created_revision
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        id,
        String(input.scope || 'global'),
        String(input.scopeId || ''),
        String(input.category || 'general'),
        title, content,
        String(input.status || 'approved'),
        String(input.sourceTodoId || ''),
        String(input.sourceTopicId || ''),
        String(input.authorAgentId || (audit?.actorKind === 'chief' ? audit.actor : '') || ''),
        String(audit?.authorRole || audit?.actorKind || 'system'),
        String(input.reviewNote || ''),
        t, t, getMemoryRevision() + 1,
      )
      if (mergedFrom?.length) db.prepare('UPDATE memories SET merged_from_json = ? WHERE id = ?').run(JSON.stringify(mergedFrom), id)
    }
    let saved = getMemory(id)
    // A row sent back to review (pending) re-enters the queue, so it can't stay archived.
    if (saved.status === 'pending' && saved.archivedAt) {
      saved = setMemoryArchived(id, false, { skipHistory: true })
    } else if (input.archived !== undefined && Boolean(input.archived) !== Boolean(saved.archivedAt)) {
      saved = setMemoryArchived(id, Boolean(input.archived), { skipHistory: true })
    }
    if (!audit?.skipHistory) {
      let action = audit?.action || (existing ? 'update' : 'create')
      if (!audit?.action && existing && existing.status !== saved.status) {
        if (saved.status === 'rejected') action = 'reject'
        else if (saved.status === 'approved') action = 'approve'
      }
      recordMemoryHistory({
        action,
        prev: existing,
        next: saved,
        actor: audit?.actor || saved.authorAgentId || 'system',
        actorKind: audit?.actorKind || 'system',
        source: audit?.source || saved.sourceTopicId || saved.sourceTodoId || '',
        reason: audit?.reason || saved.reviewNote || '',
      })
    }
    return saved
  }

  function saveMemoryWithFeedback(input, audit) {
    const memory = saveMemory(input, audit)
    const editing = input.title !== undefined || input.content !== undefined || input.category !== undefined
    const peers = editing ? db.prepare(`
      SELECT id, scope, scope_id AS scopeId, title, content FROM memories
      WHERE scope = ? AND scope_id = ? AND archived_at = 0 AND status IN ('approved','pending') AND id <> ?
    `).all(memory.scope, memory.scopeId, memory.id) : []
    return { memory, warnings: similarMemories(memory, peers) }
  }

  function deleteMemory(id, audit = null) {
    const existing = getMemory(id)
    const res = db.prepare('DELETE FROM memories WHERE id = ?').run(String(id || ''))
    const deleted = Number(res.changes || 0) > 0
    if (deleted && existing && !audit?.skipHistory) {
      recordMemoryHistory({
        action: audit?.action || 'delete',
        prev: existing,
        next: null,
        actor: audit?.actor || 'system',
        actorKind: audit?.actorKind || 'system',
        source: audit?.source || '',
        reason: audit?.reason || '',
      })
    }
    return { deleted }
  }

  /**
   * Atomically merge approved memories: either keep `keepId` verbatim (Orca subtractive merge) or create a new
   * memory carrying `mergedFrom`, archiving all superseded source rows first inside the same transaction.
   */
  function mergeMemories({ sourceIds = [], keepId = '', title = '', content = '', category = '', actor = 'system', actorKind = 'system', source = '', reason = 'merge' } = {}) {
    const ids = [...new Set((Array.isArray(sourceIds) ? sourceIds : []).map(x => String(x || '').trim()).filter(Boolean))]
    if (ids.length < 2) throw new Error('合并至少需要 2 条记忆 ID')
    db.exec('SAVEPOINT merge_memories')
    try {
      const rows = ids.map(mid => {
        const m = getMemory(mid)
        if (!m) throw new Error(`合并来源记忆不存在：${mid}`)
        if (m.status === 'pending') throw new Error(`待审核记忆不能参与合并：${mid}`)
        return m
      })
      const baseScope = rows[0].scope
      const baseScopeId = rows[0].scopeId
      if (rows.some(r => r.scope !== baseScope || r.scopeId !== baseScopeId)) {
        throw new Error('不能跨作用域合并记忆（scope / scopeId 必须一致）')
      }
      let kept
      let toArchive
      if (keepId) {
        kept = rows.find(r => r.id === String(keepId).trim())
        if (!kept) throw new Error(`保留目标记忆不在 sourceIds 中：${keepId}`)
        toArchive = rows.filter(r => r.id !== kept.id)
      } else {
        if (!String(title || '').trim() || !String(content || '').trim()) {
          throw new Error('未指定 keepId 时，必须提供合并后的 title 与 content')
        }
        toArchive = rows
        kept = saveMemory({
          scope: baseScope,
          scopeId: baseScopeId,
          category: category || rows[0].category || 'general',
          title,
          content,
          status: 'approved',
          mergedFrom: ids,
          reviewNote: reason,
        }, { action: 'merge_create', actor, actorKind, source, reason })
      }
      const archived = []
      const t = nowMs()
      for (const row of toArchive) {
        if (row.archivedAt) continue
        db.prepare('UPDATE memories SET archived_at = ? WHERE id = ?').run(t, row.id)
        const after = getMemory(row.id)
        recordMemoryHistory({
          action: 'merge_archive',
          prev: row,
          next: after,
          actor,
          actorKind,
          source,
          reason: `${reason} -> ${kept.id}`,
        })
        archived.push(after.id)
      }
      if (keepId) {
        const mergedFrom = [...new Set([...(Array.isArray(kept.mergedFrom) ? kept.mergedFrom : []), ...toArchive.map(r => r.id)])]
        db.prepare('UPDATE memories SET merged_from_json = ? WHERE id = ?').run(JSON.stringify(mergedFrom), kept.id)
        const prev = kept
        kept = getMemory(kept.id)
        recordMemoryHistory({ action: 'merge_keep', prev, next: kept, actor, actorKind, source, reason })
      }
      db.exec('RELEASE merge_memories')
      return { kept, archivedIds: archived, revision: getMemoryRevision() }
    } catch (err) {
      try { db.exec('ROLLBACK TO merge_memories; RELEASE merge_memories') } catch {}
      throw err
    }
  }

  function memoryGovernance({ projectId = '', agentId = '', accountId } = {}, readScope) {
    if (readScope) {
      projectId = readScope.projectId
      agentId = readScope.agentId
    }
    const memories = listMemories({ archived: 'include', accountId }, readScope)
    const { rows: candidates, draft } = homeCandidates(projectId, agentId, { preview: true, accountId: readScope ? readScope.accountId : accountId })
    const { stats } = buildMemoryHome(candidates, { projectId, agentId })
    const warning = stats.totalChars > stats.budget.maxChars * 0.85
    // Old digests can span projects and have no attributable per-owner totals.
    const history = readScope || accountId ? [] : db.prepare('SELECT * FROM memory_digests ORDER BY seq DESC LIMIT 50').all()
      .map(row => ({ id: row.seq, actor: row.actor, createdAt: row.created_at, ...safeParseJson(row.digest_json, {}) }))
    return {
      memories, conflicts: memoryConflicts(memories), history, stats, warning,
      staleIds: warning ? staleCandidates(candidates) : [],
      draft,
    }
  }

  function curateMemories({ merges = [], archiveIds = [], exact = false, accountId } = {}, audit = {}) {
    if (!Array.isArray(merges) || !Array.isArray(archiveIds)) throw new Error('合并和归档参数须为数组')
    db.exec('BEGIN IMMEDIATE')
    try {
      const last = db.prepare('SELECT revision FROM memory_digests ORDER BY seq DESC LIMIT 1').get()
      const added = db.prepare('SELECT id FROM memories WHERE created_revision > ? ORDER BY created_revision, id')
        .all(last?.revision ?? -1).map(m => m.id)
      const merged = []
      const archived = []
      const requireActive = id => {
        const m = getMemory(id)
        if (!m || m.archivedAt || m.status !== 'approved') throw new Error(`只能整理生效记忆 ${id}`)
      }
      const mergeGroup = ({ sourceIds, keepId, title, content, category }) => {
        if (!Array.isArray(sourceIds)) throw new Error('缺少合并来源')
        for (const id of sourceIds) requireActive(id)
        const result = mergeMemories({ sourceIds, keepId, title, content, category, ...audit })
        merged.push(result.kept.id)
        archived.push(...result.archivedIds)
      }
      for (const op of merges) mergeGroup(op)
      // Manual merges may both archive duplicates and create a new exact match.
      const groups = exact ? duplicateGroups(listMemories({ status: 'approved', accountId })) : []
      for (const group of groups) mergeGroup(group)
      for (const id of archiveIds) {
        requireActive(id)
        archived.push(setMemoryArchived(id, true, audit).id)
      }
      if (!added.length && !merged.length && !archived.length) {
        db.exec('COMMIT')
        return { digest: null }
      }
      const summary = ids => ({ count: ids.length, ids })
      const digest = { added: summary(added), merged: summary(merged), archived: summary(archived) }
      const createdAt = nowMs()
      const actor = audit.actor || 'system'
      const result = db.prepare('INSERT INTO memory_digests (revision, actor, created_at, digest_json) VALUES (?, ?, ?, ?)')
        .run(getMemoryRevision(), actor, createdAt, JSON.stringify(digest))
      db.exec('COMMIT')
      return { digest: { id: result.lastInsertRowid, actor, createdAt, ...digest } }
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  /**
   * Conflict-aware undo of a single `memory_history` row.
   * Refuses redacted entries (`undoable = 0`) and entries superseded by a newer edit on the same memory.
   */
  function memorySnapshotsEqual(a, b) {
    if (!a && !b) return true
    if (!a || !b) return false
    return (a.scope || 'global') === (b.scope || 'global')
      && (a.scopeId || '') === (b.scopeId || '')
      && (a.category || 'general') === (b.category || 'general')
      && String(a.title || '') === String(b.title || '')
      && String(a.content || '') === String(b.content || '')
      && (a.status || 'approved') === (b.status || 'approved')
      && String(a.reviewNote || '') === String(b.reviewNote || '')
      && Number(a.archivedAt || 0) === Number(b.archivedAt || 0)
      && JSON.stringify(Array.isArray(a.mergedFrom) ? a.mergedFrom : []) === JSON.stringify(Array.isArray(b.mergedFrom) ? b.mergedFrom : [])
  }

  function undoMemoryHistory(historyId, { actor = 'system', actorKind = 'system', source = '' } = {}) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = db.prepare('SELECT * FROM memory_history WHERE id = ?').get(String(historyId || ''))
      if (!row) throw new Error(`记忆历史记录不存在：${historyId}`)
      const entry = mapMemoryHistory(row)
      if (row.undone_by_revision) throw new Error(`历史记录 ${entry.id} 已被撤销`)
      if (!row.undoable) throw new Error(`历史记录 ${entry.id} 因包含脱敏内容或策略限制不可撤销`)
      const newer = db.prepare(`
        SELECT id, revision, action FROM memory_history
        WHERE memory_id = ? AND revision > ? AND action <> 'undo' AND undone_by_revision = 0
        ORDER BY revision DESC LIMIT 1
      `).get(entry.memoryId, entry.revision)
      if (newer) {
        const err = new Error(`记忆在更改 #${entry.revision} 后又有更新。请先撤销 #${newer.revision}（${newer.action}）。`)
        err.code = 'MEMORY_UNDO_CONFLICT'
        err.status = 409
        throw err
      }
      const current = getMemory(entry.memoryId)
      if (!memorySnapshotsEqual(current, entry.next)) {
        const err = new Error(`记忆内容与更改 #${entry.revision} 后不一致，请先撤销最新更改。`)
        err.code = 'MEMORY_UNDO_CONFLICT'
        err.status = 409
        throw err
      }
      const result = restoreHistoryEntry(entry, current, { actor, actorKind, source })
      db.exec('COMMIT')
      return result
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  function restoreHistoryEntry(entry, current, { actor, actorKind, source }) {
    if (entry.prev) {
      const p = entry.prev
      if (current) {
        db.prepare(`
          UPDATE memories SET scope = ?, scope_id = ?, category = ?, title = ?, content = ?,
            status = ?, source_todo_id = ?, source_topic_id = ?, author_agent_id = ?, author_role = ?,
            review_note = ?, archived_at = ?, merged_from_json = ?, updated_at = ?
          WHERE id = ?
        `).run(
          p.scope, p.scopeId || '', p.category || 'general', p.title, p.content,
          p.status || 'approved', p.sourceTodoId || '', p.sourceTopicId || '', p.authorAgentId || '', p.authorRole || 'legacy',
          p.reviewNote || '', Number(p.archivedAt || 0),
          Array.isArray(p.mergedFrom) && p.mergedFrom.length ? JSON.stringify(p.mergedFrom) : '',
          Number(p.updatedAt || nowMs()), entry.memoryId,
        )
      } else {
        db.prepare(`
          INSERT INTO memories (
            id, scope, scope_id, category, title, content, status,
            source_todo_id, source_topic_id, author_agent_id, author_role, review_note,
            archived_at, merged_from_json, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          entry.memoryId, p.scope, p.scopeId || '', p.category || 'general', p.title, p.content,
          p.status || 'approved', p.sourceTodoId || '', p.sourceTopicId || '', p.authorAgentId || '', p.authorRole || 'legacy',
          p.reviewNote || '', Number(p.archivedAt || 0),
          Array.isArray(p.mergedFrom) && p.mergedFrom.length ? JSON.stringify(p.mergedFrom) : '',
          Number(p.createdAt || nowMs()), Number(p.updatedAt || nowMs()),
        )
      }
    } else if (current) {
      db.prepare('DELETE FROM memories WHERE id = ?').run(entry.memoryId)
    }
    const restored = getMemory(entry.memoryId)
    const undoRec = recordMemoryHistory({
      action: 'undo',
      prev: current,
      next: restored,
      actor,
      actorKind,
      source,
      reason: `undo ${entry.id} (rev #${entry.revision})`,
      undoable: true,
    })
    db.prepare('UPDATE memory_history SET undone_by_revision = ? WHERE id = ?').run(undoRec.revision, entry.id)
    return { undone: entry, memory: restored, history: undoRec }
  }

  const tidyStore = createTidyStore(db, {
    atomic: fn => withSavepoint(db, 'tidy_audit', fn),
    getKv, setKv, getMemory, mapHistory: mapMemoryHistory, restore: restoreHistoryEntry,
  })
  const { list: listMemoryTidyRuns, record: recordMemoryTidyRun } = tidyStore

  /**
   * Apply validated subtractive tidy-up ops in one atomic transaction with live content-hash drift checks.
   * Archive + audit history happen atomically so retries never corrupt or invent facts.
   */
  function applyTidyUpOps(ops = [], { actor = 'chief', source = 'tidy-up', tidyRun = null, verify, verifyResult } = {}) {
    const list = Array.isArray(ops) ? ops : []
    const applied = []
    const drifted = []
    if (!list.length) return { applied, drifted, archivedCount: 0, revision: getMemoryRevision() }
    db.exec('BEGIN IMMEDIATE')
    try {
      verify?.()
      const t = nowMs()
      for (const op of list) {
        if (op.op === 'add' && tidyRun?.trigger === 'idle_proposal' && verify && verifyResult
          && actor === 'user' && tidyRun.confirmedBy === 'user') {
          if (getMemory(op.id) || op.fact.id !== op.id || op.fact.scope !== 'project'
            || op.fact.scopeId !== tidyRun.scopeId || !op.evidence?.sources.length) {
            throw Object.assign(new Error('新增事实来源或目标已变化'), { status: 409 })
          }
          const saved = saveMemory(op.fact, { actor, actorKind: 'user', authorRole: 'memory-proposal', source: 'memory-proposal' })
          const history = listMemoryHistory({ memoryId: op.id, limit: 1 })[0]
          if (!history?.undoable || saved.content !== op.fact.content || saved.title !== op.fact.title) {
            throw Object.assign(new Error('新增事实无法完整保留'), { status: 409 })
          }
          applied.push({ op: 'add', id: op.id, index: op.index, evidence: op.evidence, historyId: history.id })
        } else if (op.op === 'retire') {
          const cur = getMemory(op.id)
          if (!cur || cur.archivedAt || cur.status !== 'approved' || memoryContentHash(cur) !== op.hash) {
            drifted.push({ op: 'retire', id: op.id, reason: 'live_row_drifted' })
            continue
          }
          db.prepare('UPDATE memories SET archived_at = ? WHERE id = ?').run(t, cur.id)
          const after = getMemory(cur.id)
          const hist = recordMemoryHistory({
            action: 'retire',
            prev: cur,
            next: after,
            actor,
            actorKind: 'tidy-up',
            source,
            reason: op.reason || 'stale',
          })
          applied.push({ op: 'retire', id: cur.id, title: tidyText(cur.title), reason: op.reason, why: op.why,
            index: op.index, evidence: op.evidence, historyId: hist?.id })
        } else if (op.op === 'merge') {
          const keep = getMemory(op.keepId)
          if (!keep || keep.archivedAt || keep.status !== 'approved' || memoryContentHash(keep) !== op.keepHash) {
            drifted.push({ op: 'merge', keepId: op.keepId, reason: 'keep_row_drifted' })
            continue
          }
          const targets = (op.archiveIds || []).map(id => getMemory(id))
          if (targets.some(r => !r || r.archivedAt || r.status !== 'approved' || memoryContentHash(r) !== op.archiveHashes?.[r.id])) {
            drifted.push({ op: 'merge', keepId: op.keepId, archiveIds: op.archiveIds, reason: 'source_row_drifted' })
            continue
          }
          const histIds = []
          for (const row of targets) {
            db.prepare('UPDATE memories SET archived_at = ? WHERE id = ?').run(t, row.id)
            const after = getMemory(row.id)
            const hist = recordMemoryHistory({
              action: 'merge_archive',
              prev: row,
              next: after,
              actor,
              actorKind: 'tidy-up',
              source,
              reason: `${op.reason || 'duplicate'} -> ${keep.id}`,
            })
            if (hist?.id) histIds.push(hist.id)
          }
          const mergedFrom = [...new Set([...(Array.isArray(keep.mergedFrom) ? keep.mergedFrom : []), ...targets.map(r => r.id)])]
          db.prepare('UPDATE memories SET merged_from_json = ? WHERE id = ?').run(JSON.stringify(mergedFrom), keep.id)
          const keepHistory = recordMemoryHistory({ action: 'merge_keep', prev: keep, next: getMemory(keep.id),
            actor, actorKind: 'tidy-up', source, reason: op.reason })
          applied.push({
            op: 'merge', keepId: keep.id, keepTitle: tidyText(keep.title), archivedIds: targets.map(r => r.id),
            index: op.index, evidence: op.evidence, keepHistoryId: keepHistory.id,
            archiveTitles: targets.map(r => tidyText(r.title)), reason: op.reason, why: op.why, historyIds: histIds,
          })
        }
      }
      if (verify && drifted.length) throw Object.assign(new Error('记忆已变更，整批未应用，请重新预览'), { status: 409 })
      if (verifyResult) tidyRun.comparison = verifyResult()
      const archivedCount = applied.reduce((n, a) => n + (a.op === 'retire' ? 1 : (a.archivedIds?.length || 0)), 0)
      const record = tidyRun && recordMemoryTidyRun({
        ...tidyRun, outcome: 'applied', modified: applied.length > 0, archivedCount, driftedCount: drifted.length, operations: applied,
      })
      const revision = getMemoryRevision()
      db.exec('COMMIT')
      return { applied, drifted, archivedCount, revision, ...(record ? { record } : {}) }
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  // Deterministic zero-LLM completion journal (keeps transient execution outcomes out of long-term memories).
  const mapWorkJournal = row => row && ({
    id: row.id,
    idempotencyKey: row.idempotency_key || '',
    projectId: row.project_id || '',
    todoId: row.todo_id || '',
    topicId: row.topic_id || '',
    todoNumber: Number(row.todo_number || 0),
    eventKind: row.event_kind || 'terminal',
    finalStatus: row.final_status || '',
    title: row.title || '',
    summary: row.summary || '',
    actor: row.actor || 'system',
    createdAt: Number(row.created_at || 0),
  })

  function appendWorkJournal({
    idempotencyKey = '',
    projectId = '',
    todoId = '',
    topicId = '',
    todoNumber = 0,
    eventKind = 'terminal',
    finalStatus = '',
    title = '',
    summary = '',
    actor = 'system',
    createdAt = nowMs(),
  } = {}) {
    const idem = String(idempotencyKey || '').trim().slice(0, 180)
    const id = genId('wj')
    const clean = redactMemoryFields({
      title: String(title || '').replace(/\|/g, '/').trim().slice(0, 200),
      summary: String(summary || '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim().slice(0, 400),
    })
    const stmt = idem
      ? db.prepare(`
          INSERT OR IGNORE INTO work_journal (
            id, idempotency_key, project_id, todo_id, topic_id, todo_number,
            event_kind, final_status, title, summary, actor, created_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        `)
      : db.prepare(`
          INSERT INTO work_journal (
            id, idempotency_key, project_id, todo_id, topic_id, todo_number,
            event_kind, final_status, title, summary, actor, created_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        `)
    const res = stmt.run(
      id, idem, String(projectId || ''), String(todoId || ''), String(topicId || ''),
      Number(todoNumber || 0), String(eventKind || 'terminal').slice(0, 40),
      String(finalStatus || '').slice(0, 40), clean.title, clean.summary,
      String(actor || 'system').slice(0, 80), createdAt,
    )
    if (idem && Number(res.changes || 0) === 0) {
      return mapWorkJournal(db.prepare('SELECT * FROM work_journal WHERE idempotency_key = ?').get(idem))
    }
    return mapWorkJournal(db.prepare('SELECT * FROM work_journal WHERE id = ?').get(id))
  }

  // Commit the terminal state and its replayable receipt together. The actual journal
  // insert runs afterwards, so even a trigger rolling back that insert cannot undo done.
  function finishTodoWithPendingJournal(id, patch, { eventKind, summary, actor }) {
    return withSavepoint(db, 'finish_todo_journal', () => {
      const todo = updateTodo(id, patch)
      const key = `${todo.id}:${eventKind}:${eventKind === 'merged' ? todo.mergeCommitSha : todo.updatedAt}`
      const entry = {
        projectId: todo.projectId, topicId: todo.topicId, todoNumber: todo.number,
        eventKind, finalStatus: todo.phase, actor, createdAt: todo.updatedAt,
        ...redactMemoryFields({ title: todo.title, summary }),
      }
      db.prepare(`INSERT INTO work_journal_pending (idempotency_key, todo_id, entry_json)
        VALUES (?, ?, ?) ON CONFLICT(idempotency_key) DO NOTHING`).run(key, todo.id, JSON.stringify(entry))
      return todo
    })
  }

  // #441 A row that does not hold an entry is skipped and stays in the table, so it cannot hold up the others.
  // countPendingWorkJournal still counts it.
  function listPendingWorkJournal(todoId = '') {
    const entries = []
    const damaged = []
    for (const row of iterateRows(db.prepare("SELECT * FROM work_journal_pending WHERE ? IN ('', todo_id)"), todoId)) {
      const entry = safeParseJson(row.entry_json, null)
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { damaged.push(row.idempotency_key); continue }
      entries.push({ ...entry, todoId: row.todo_id, idempotencyKey: row.idempotency_key })
    }
    if (damaged.length) log?.warn?.(`[core] 跳过 ${damaged.length} 条损坏待补流水，首个 id=${damaged[0]}`)
    return entries
  }

  function countPendingWorkJournal(todoId = '') {
    return Number(db.prepare("SELECT COUNT(*) AS n FROM work_journal_pending WHERE ? IN ('', todo_id)").get(todoId).n)
  }

  function acknowledgeWorkJournal(key) {
    db.prepare('DELETE FROM work_journal_pending WHERE idempotency_key = ?').run(key)
  }

  function listWorkJournal({ projectId = '', todoId = '', topicId = '', limit = 12, accountId } = {}) {
    const clauses = []
    const params = []
    if (projectId) { clauses.push('project_id = ?'); params.push(String(projectId)) }
    if (todoId) { clauses.push('todo_id = ?'); params.push(String(todoId)) }
    if (topicId) { clauses.push('topic_id = ?'); params.push(String(topicId)) }
    onlyAccount(clauses, params, accountId, { project: 'project_id', topic: 'topic_id' })
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const lim = Math.max(1, Math.min(200, Number(limit) || 12))
    return db.prepare(`SELECT * FROM work_journal ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, lim).map(mapWorkJournal)
  }

  function issueMemoryToken({ todoId = '', topicId = '', projectId = '', agentId = '', ttlMs = 24 * 60 * 60 * 1000 } = {}) {
    const token = `mct.${todoId || topicId || 'global'}.${randomBytes(12).toString('hex')}`
    const t = nowMs()
    db.prepare(`
      INSERT INTO memory_tokens (token, todo_id, topic_id, project_id, agent_id, expires_at, created_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(token, String(todoId), String(topicId), String(projectId), String(agentId), t + Math.max(60_000, ttlMs), t)
    return token
  }

  function resolveMemoryToken(token) {
    if (!token) return null
    const row = db.prepare('SELECT * FROM memory_tokens WHERE token = ?').get(String(token))
    if (!row) return null
    if (Number(row.expires_at) < nowMs()) {
      db.prepare('DELETE FROM memory_tokens WHERE token = ?').run(String(token))
      return null
    }
    return {
      token: row.token,
      todoId: row.todo_id,
      topicId: row.topic_id,
      projectId: row.project_id,
      agentId: row.agent_id,
      expiresAt: Number(row.expires_at),
    }
  }

  // Topics & messages & queue
  function listTopics({ projectId = '', includeArchived = false, accountId } = {}) {
    const clauses = []
    const params = []
    if (projectId) { clauses.push('project_id = ?'); params.push(String(projectId)) }
    if (!includeArchived) clauses.push('archived = 0')
    onlyAccount(clauses, params, accountId, { own: 'account_id' })
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return db.prepare(`SELECT * FROM topics ${where} ORDER BY pinned DESC, updated_at DESC, created_at DESC`).all(...params).map(mapTopic)
  }

  /**
   * #77 Pin / unpin a topic (user preference). Writes only `pinned`: `updated_at` stays put so toggling
   * the pin never reshuffles the activity order, and updateTopic (which never lists `pinned`) cannot
   * overwrite it from automatic paths (archive, run state, brief, project binding).
   */
  function setTopicPinned(id, pinned) {
    const topicId = typeof id === 'string' ? id.trim() : ''
    if (!topicId) {
      const err = new Error('topicId is required')
      err.status = 400
      throw err
    }
    if (typeof pinned !== 'boolean') {
      const err = new Error('pinned must be a boolean')
      err.status = 400
      throw err
    }
    const res = db.prepare('UPDATE topics SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, topicId)
    if (!Number(res.changes || 0)) {
      const err = new Error(`Topic not found: ${topicId}`)
      err.status = 404
      throw err
    }
    return getTopic(topicId)
  }

  function getTopic(id) {
    return mapTopic(db.prepare('SELECT * FROM topics WHERE id = ?').get(String(id || '')))
  }

  function getTopicBySessionId(sessionId) {
    if (!sessionId) return null
    return mapTopic(db.prepare('SELECT * FROM topics WHERE session_id = ? LIMIT 1').get(String(sessionId)))
  }

  // Keep chief authorization (getTopicBySessionId) separate from executor identity.
  function getExecutorTopic(sessionId) {
    if (!sessionId) return null
    return mapTopic(db.prepare(`SELECT t.* FROM topics t, json_each(CASE WHEN json_valid(t.executor_sessions_json) THEN t.executor_sessions_json END) s
      WHERE s.value = ? LIMIT 1`).get(sessionId))
  }

  function setTopicExecutor(topicId, agentId) {
    db.prepare('UPDATE topics SET executor_agent_id = ?, updated_at = ? WHERE id = ?').run(agentId, nowMs(), topicId)
    return getTopic(topicId)
  }

  function startExecutorTurn(topicId, agentId, sessionId) {
    const sessions = { ...getTopic(topicId).executorSessions, [agentId]: sessionId }
    db.prepare('UPDATE topics SET executor_sessions_json = ?, running = 1 WHERE id = ?').run(JSON.stringify(sessions), topicId)
  }

  function createTopic(input = {}) {
    const id = String(input.id || genId('topic')).trim()
    const rawTitle = String(input.title || '').trim()
    const title = clampText(rawTitle || '新话题', MAX_TOPIC_TITLE_CHARS)
    const isUserNamed = input.isUserNamed !== undefined
      ? Boolean(input.isUserNamed)
      : Boolean(rawTitle && !/^新话题(?:\s+\d+)?$/.test(rawTitle))
    // #79: an explicit autopilot wins; when omitted (undefined/null) fall back to the
    // newTopicAutopilotDefault setting (default on).
    const settings = getSettings()
    const autopilot = input.autopilot === undefined || input.autopilot === null
      ? settings.newTopicAutopilotDefault !== false
      : Boolean(input.autopilot)
    const accountId = String(input.accountId ?? accounts.ownerOf({ projectId: input.projectId }))
    const t = nowMs()
    // The number is taken in the same savepoint as the row: a failed insert hands no number out.
    withSavepoint(db, 'create_topic', () => db.prepare(`
      INSERT INTO topics (
        id, title, is_user_named, project_id, chief_agent_id, executor_agent_id, session_id, active_config_id,
        autopilot, brief_json, waiting_json, running, active_run_id, last_message_at, archived, created_at, updated_at, number, account_id
      ) VALUES (?,?,?,?,?,'',?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, title, isUserNamed ? 1 : 0, String(input.projectId || ''), String(input.chiefAgentId || getChiefAgentId(accountId) || 'agent-chief'),
      String(input.sessionId || ''), String(input.activeConfigId || ''),
      autopilot ? 1 : 0, JSON.stringify(clampBrief(input.brief || {})),
      input.waiting ? JSON.stringify(clampQuestion(input.waiting)) : null,
      0, '', 0, 0, t, t, allocateTopicNumber(db), accountId,
    ))
    return getTopic(id)
  }

  function updateTopic(id, patch = {}) {
    const cur = getTopic(id)
    if (!cur) throw new Error(`Topic not found: ${id}`)
    const next = {
      title: patch.title !== undefined ? clampText(String(patch.title || '').trim() || cur.title, MAX_TOPIC_TITLE_CHARS) : cur.title,
      isUserNamed: patch.isUserNamed !== undefined ? Boolean(patch.isUserNamed) : cur.isUserNamed,
      projectId: patch.projectId !== undefined ? String(patch.projectId || '') : cur.projectId,
      chiefAgentId: patch.chiefAgentId !== undefined ? String(patch.chiefAgentId || cur.chiefAgentId) : cur.chiefAgentId,
      sessionId: patch.sessionId !== undefined ? String(patch.sessionId || '') : cur.sessionId,
      activeConfigId: patch.activeConfigId !== undefined ? String(patch.activeConfigId || '') : cur.activeConfigId,
      modelState: patch.modelState !== undefined ? (patch.modelState || null) : cur.modelState,
      autopilot: patch.autopilot !== undefined ? Boolean(patch.autopilot) : cur.autopilot,
      brief: patch.brief !== undefined ? clampBrief(patch.brief || {}) : cur.brief,
      waiting: patch.waiting !== undefined ? (patch.waiting ? clampQuestion(patch.waiting) : null) : cur.waiting,
      running: patch.running !== undefined ? Boolean(patch.running) : cur.running,
      activeRunId: patch.activeRunId !== undefined ? String(patch.activeRunId || '') : cur.activeRunId,
      lastMessageAt: patch.lastMessageAt !== undefined ? Number(patch.lastMessageAt || 0) : cur.lastMessageAt,
      instructionsKey: patch.instructionsKey !== undefined ? String(patch.instructionsKey || '') : cur.instructionsKey,
      knownMemory: patch.knownMemory !== undefined ? (patch.knownMemory || null) : cur.knownMemory,
      knownDocuments: patch.knownDocuments !== undefined ? (patch.knownDocuments || null) : cur.knownDocuments,
      activeWorkKey: patch.activeWorkKey !== undefined ? String(patch.activeWorkKey || '') : cur.activeWorkKey,
      queuePaused: patch.queuePaused !== undefined ? Boolean(patch.queuePaused) : Boolean(cur.queuePaused),
      // #59: an archive flip goes through setTopicArchived (audit row + archived_at/restored_at), not this UPDATE.
      archived: cur.archived,
      updatedAt: nowMs(),
    }
    const archiveFlip = patch.archived !== undefined && Boolean(patch.archived) !== cur.archived
    db.prepare(`
      UPDATE topics SET title = ?, is_user_named = ?, project_id = ?, chief_agent_id = ?, session_id = ?, active_config_id = ?,
        model_state_json = ?, autopilot = ?, brief_json = ?, waiting_json = ?, running = ?, active_run_id = ?,
        last_message_at = ?, instructions_key = ?, known_memory_json = ?, known_documents_json = ?, active_work_key = ?, queue_paused = ?, archived = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.title, next.isUserNamed ? 1 : 0, next.projectId, next.chiefAgentId, next.sessionId, next.activeConfigId,
      next.modelState ? JSON.stringify(next.modelState) : null,
      next.autopilot ? 1 : 0, JSON.stringify(next.brief), next.waiting ? JSON.stringify(next.waiting) : null,
      next.running ? 1 : 0, next.activeRunId, next.lastMessageAt,
      next.instructionsKey, next.knownMemory ? JSON.stringify(next.knownMemory) : '', next.knownDocuments ? JSON.stringify(next.knownDocuments) : '', next.activeWorkKey,
      next.queuePaused ? 1 : 0, next.archived ? 1 : 0, next.updatedAt, cur.id,
    )
    if (archiveFlip) setTopicArchived(cur.id, Boolean(patch.archived), { actor: patch.archiveActor === 'auto' ? 'auto' : 'user', reason: String(patch.archiveReason || 'update-topic') })
    return getTopic(cur.id)
  }

  // ---- #59 keyset pages + topic archive ----
  // Cursors are opaque base64url JSON tuples; a malformed one is a 400, never a silent first page.
  function encodeCursor(tuple) {
    return Buffer.from(JSON.stringify(tuple)).toString('base64url')
  }
  function decodeCursor(cursor, arity) {
    if (!cursor) return null
    let tuple
    try { tuple = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8')) } catch { tuple = null }
    if (!Array.isArray(tuple) || tuple.length !== arity) {
      throw Object.assign(new Error('invalid page cursor'), { status: 400 })
    }
    return tuple
  }
  const pageLimit = (v, def, max) => Math.max(1, Math.min(max, Math.floor(Number(v)) || def))

  /**
   * Topics ordered like listTopics (pinned DESC, updated_at DESC) with id as the tie-breaker, walked by keyset
   * (pinned, updated_at, id) < cursor. No OFFSET: a page costs the same at row 10 and row 10,000.
   */
  function listTopicsPage({ limit = 100, cursor = '', includeArchived = false, archivedOnly = false, accountId } = {}) {
    const lim = pageLimit(limit, 100, 1000)
    const clauses = []
    const params = []
    if (archivedOnly) clauses.push('archived = 1')
    else if (!includeArchived) clauses.push('archived = 0')
    onlyAccount(clauses, params, accountId, { own: 'account_id' })
    const after = decodeCursor(cursor, 3)
    if (after) {
      clauses.push('(pinned, updated_at, id) < (?, ?, ?)')
      params.push(Number(after[0]) ? 1 : 0, Number(after[1]) || 0, String(after[2]))
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = db.prepare(`SELECT * FROM topics ${where} ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ?`).all(...params, lim + 1)
    const hasMore = rows.length > lim
    const page = rows.slice(0, lim).map(mapTopic)
    const last = page[page.length - 1]
    return { topics: page, hasMore, nextCursor: hasMore && last ? encodeCursor([last.pinned ? 1 : 0, last.updatedAt, last.id]) : '' }
  }

  function countTopics({ accountId } = {}) {
    let total = 0
    let archived = 0
    const byProject = {}
    const own = accountFilter(accountId, { own: 'account_id' })
    for (const r of db.prepare(`SELECT project_id, archived, COUNT(*) AS n FROM topics ${own ? `WHERE ${own.sql}` : ''} GROUP BY project_id, archived`).all(...(own?.params || []))) {
      const n = Number(r.n || 0)
      total += n
      if (Number(r.archived)) archived += n
      else if (r.project_id && !adhocs.has(r.project_id)) byProject[r.project_id] = (byProject[r.project_id] || 0) + n
    }
    return { total, live: total - archived, archived, byProject }
  }

  function getTopicsByIds(ids = []) {
    const list = [...new Set((ids || []).map(x => String(x || '')).filter(Boolean))]
    if (!list.length) return []
    const out = []
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500)
      out.push(...db.prepare(`SELECT * FROM topics WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk).map(mapTopic))
    }
    return out
  }

  /** Newest message of each topic (one indexed seek per topic; used for the 1-message tail of non-active topics). */
  function lastTopicMessage(topicId) {
    return mapTopicMessage(db.prepare('SELECT * FROM topic_messages WHERE topic_id = ? ORDER BY seq DESC LIMIT 1').get(String(topicId)))
  }
  function countTopicMessages(topicId) {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM topic_messages WHERE topic_id = ?').get(String(topicId))?.n || 0)
  }

  /**
   * #185 lastTopicMessage + countTopicMessages + listTopicQueue for a page of topics in three statements per 500
   * ids (get-state used to run three per topic on every refresh). Map(topicId → { last, total, queue }); every
   * requested id has an entry, and each field equals what the per-topic function returns.
   */
  function listTopicTails(topicIds = []) {
    const ids = [...new Set((topicIds || []).map(x => String(x || '')).filter(Boolean))]
    const out = new Map(ids.map(id => [id, { last: null, total: 0, queue: [] }]))
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500)
      const marks = chunk.map(() => '?').join(',')
      // idx_topic_messages_topic (topic_id, seq) answers both aggregates without reading a message body.
      const agg = db.prepare(`SELECT topic_id, COUNT(*) AS n, MAX(seq) AS last_seq FROM topic_messages WHERE topic_id IN (${marks}) GROUP BY topic_id`).all(...chunk)
      for (const r of agg) out.get(r.topic_id).total = Number(r.n || 0)
      if (agg.length) {
        const rows = db.prepare(`SELECT * FROM topic_messages WHERE seq IN (${agg.map(() => '?').join(',')})`).all(...agg.map(r => r.last_seq))
        for (const row of rows) out.get(row.topic_id).last = mapTopicMessage(row)
      }
      // Index order (topic_id, position, created_at): the same order listTopicQueue reads each topic in.
      const queued = db.prepare(`SELECT * FROM topic_queue WHERE status = 'queued' AND topic_id IN (${marks}) ORDER BY topic_id, position ASC, created_at ASC`).all(...chunk)
      for (const row of queued) out.get(row.topic_id).queue.push(mapTopicQueueItem(row))
    }
    return out
  }

  /**
   * Archive / restore one topic and write the audit row in the same transaction. actor = user | auto.
   * Restoring stamps restored_at, which the auto-archive scan treats as fresh activity (no re-archive next day).
   */
  function setTopicArchived(id, archived, { actor = 'user', reason = '', detail = {}, now = nowMs() } = {}) {
    const cur = getTopic(id)
    if (!cur) throw Object.assign(new Error(`Topic not found: ${id}`), { status: 404 })
    const want = Boolean(archived)
    if (cur.archived === want) return { topic: cur, changed: false }
    const who = actor === 'auto' ? 'auto' : 'user'
    db.exec('BEGIN IMMEDIATE')
    try {
      if (want) {
        db.prepare('UPDATE topics SET archived = 1, archived_at = ?, archived_by = ? WHERE id = ?').run(now, who, cur.id)
      } else {
        // updated_at too: the topic page orders by (pinned, updated_at, id), and an archived topic has been idle for
        // weeks, so without it a restored topic lands far outside the first page and vanishes from the sidebar.
        db.prepare("UPDATE topics SET archived = 0, archived_at = 0, archived_by = '', restored_at = ?, updated_at = ? WHERE id = ?").run(now, now, cur.id)
      }
      db.prepare(`INSERT INTO topic_archive_log (id, topic_id, action, actor, reason, detail_json, created_at) VALUES (?,?,?,?,?,?,?)`)
        .run(genId('tarc'), cur.id, want ? 'archive' : 'restore', who, clampText(String(reason || ''), 300), JSON.stringify(detail || {}), now)
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
    return { topic: getTopic(cur.id), changed: true }
  }

  function listTopicArchiveLog({ limit = 50, topicId = '', accountId } = {}) {
    const lim = pageLimit(limit, 50, 500)
    const clauses = topicId ? ['topic_id = ?'] : []
    const params = topicId ? [String(topicId)] : []
    onlyAccount(clauses, params, accountId, { topic: 'topic_id' })
    const rows = db.prepare(`SELECT * FROM topic_archive_log ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, lim)
    return rows.map(r => ({
      id: r.id, topicId: r.topic_id, action: r.action, actor: r.actor, reason: r.reason,
      detail: safeParseJson(r.detail_json, {}), createdAt: Number(r.created_at || 0),
    }))
  }

  /**
   * Auto-archive candidates: live, idle (newest of last message / creation / restore older than the cutoff), and
   * nothing still pending on it — no unfinished card (any phase but done/closed, archived cards excluded), no
   * running chief turn, no queued message, no open decision, not pinned, no enabled schedule targeting it.
   */
  function selectTopicAutoArchiveCandidates({ days = DEFAULT_TOPIC_AUTO_ARCHIVE_DAYS, now = nowMs(), limit = 500 } = {}) {
    const cutoff = now - clampArchiveDays(days) * 24 * 60 * 60 * 1000
    const hasScheduleTopic = db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('schedules') WHERE name IN ('topic_id', 'target')").get()?.n === 2
    const scheduleClause = hasScheduleTopic
      ? "AND NOT EXISTS (SELECT 1 FROM schedules s WHERE s.target = 'topic' AND s.topic_id = t.id AND s.enabled = 1)"
      : ''
    return db.prepare(`
      SELECT t.id, t.title, t.last_message_at, t.created_at, t.restored_at FROM topics t
      WHERE t.archived = 0 AND t.pinned = 0 AND t.running = 0
        AND (t.waiting_json IS NULL OR COALESCE(json_extract(t.waiting_json, '$.answeredAt'), 0) > 0)
        AND MAX(t.last_message_at, t.created_at, t.restored_at) < ?
        AND NOT EXISTS (SELECT 1 FROM todos d WHERE d.topic_id = t.id AND d.archived = 0 AND d.phase NOT IN ('done', 'closed'))
        AND NOT EXISTS (SELECT 1 FROM topic_queue q WHERE q.topic_id = t.id)
        ${scheduleClause}
      ORDER BY t.last_message_at ASC, t.id ASC LIMIT ?
    `).all(cutoff, pageLimit(limit, 500, 5000)).map(r => ({
      id: r.id, title: r.title, lastMessageAt: Number(r.last_message_at || 0), createdAt: Number(r.created_at || 0),
      restoredAt: Number(r.restored_at || 0),
    }))
  }

  function deleteTopic(id) {
    const tid = String(id || '')
    let deleted = false
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('DELETE FROM todo_watches WHERE topic_id = ?').run(tid)
      db.prepare('DELETE FROM wake_log WHERE topic_id = ?').run(tid)
      db.prepare('DELETE FROM topic_archive_log WHERE topic_id = ?').run(tid)
      db.prepare('DELETE FROM external_waits WHERE topic_id = ?').run(tid)
      db.prepare("DELETE FROM card_observations WHERE card_id IN (SELECT id FROM cards WHERE topic_id = ? AND todo_id = '')").run(tid)
      db.prepare("DELETE FROM cards WHERE topic_id = ? AND todo_id = ''").run(tid)
      db.prepare('DELETE FROM applied_settlements WHERE topic_id = ?').run(tid)
      deleted = Number(db.prepare('DELETE FROM topics WHERE id = ?').run(tid).changes || 0) > 0
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
    return { deleted }
  }

  function appendTopicMessage(topicId, { id = genId('tmsg'), role = 'user', content = '', meta = {}, runId = '', createdAt = nowMs() }) {
    if (role === 'user' && meta?.automatedWake && meta.trigger === 'schedule' && meta.wakeId) {
      const original = findScheduleWakeMessage(topicId, meta)
      if (original) return original
    }
    const clean = clampText(String(content ?? ''), MAX_TOPIC_MESSAGE_CHARS)
    db.prepare(`
      INSERT INTO topic_messages (id, topic_id, role, content, meta_json, run_id, created_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(String(id), String(topicId), String(role), clean, JSON.stringify(meta || {}), String(runId || ''), Number(createdAt))
    db.prepare('UPDATE topics SET last_message_at = ?, updated_at = ? WHERE id = ?').run(Number(createdAt), Number(createdAt), String(topicId))
    return mapTopicMessage(db.prepare('SELECT * FROM topic_messages WHERE id = ?').get(String(id)))
  }

  function markTopicRefusal(topicId, messageId) {
    return mapTopicMessage(db.prepare(`UPDATE topic_messages SET meta_json = json_set(meta_json, '$.stopReason', 'refusal')
      WHERE topic_id = ? AND id = ? AND role = 'user' RETURNING *`).get(topicId, messageId))
  }

  // Keep refused turns visible in the transcript, but exclude them before the history limit.
  function topicHistory(topicId, agentId = '', limit = 10) {
    return db.prepare(`SELECT * FROM topic_messages WHERE topic_id = ? AND
      CASE WHEN NOT json_valid(meta_json) THEN NULL
        WHEN json_extract(meta_json, '$.stopReason') = 'refusal' THEN NULL
        WHEN json_extract(meta_json, '$.role') = 'executor'
        THEN json_extract(meta_json, '$.agentId') ELSE '' END = ?
      ORDER BY seq DESC LIMIT ?`).all(topicId, agentId, limit).reverse().map(mapTopicMessage)
  }

  function listTopicMessages(topicId, { limit = 50, beforeSeq = 0, afterSeq = 0 } = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 50))
    let rows
    if (beforeSeq > 0) {
      rows = db.prepare('SELECT * FROM topic_messages WHERE topic_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
        .all(String(topicId), Number(beforeSeq), lim).reverse()
    } else if (afterSeq > 0) {
      rows = db.prepare('SELECT * FROM topic_messages WHERE topic_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
        .all(String(topicId), Number(afterSeq), lim)
    } else {
      rows = db.prepare('SELECT * FROM topic_messages WHERE topic_id = ? ORDER BY seq DESC LIMIT ?')
        .all(String(topicId), lim).reverse()
    }
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM topic_messages WHERE topic_id = ?').get(String(topicId))?.n || 0)
    return { messages: rows.map(mapTopicMessage), total }
  }

  function listTopicMessagesPage(topicId, { limit = 50, beforeSeq = 0, afterSeq = 0, executorAgentId = '' } = {}) {
    const tid = String(topicId || '')
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 50))
    const execId = String(executorAgentId || '').trim()
    const channelClause = execId
      ? "AND json_valid(meta_json) AND json_extract(meta_json, '$.role') = 'executor' AND json_extract(meta_json, '$.agentId') = ?"
      : "AND (NOT json_valid(meta_json) OR json_extract(meta_json, '$.role') IS NOT 'executor')"
    const channelParams = execId ? [execId] : []
    let rows
    if (beforeSeq > 0) {
      rows = db.prepare(`SELECT * FROM topic_messages WHERE topic_id = ? ${channelClause} AND seq < ? ORDER BY seq DESC LIMIT ?`)
        .all(tid, ...channelParams, Number(beforeSeq), lim + 1)
    } else if (afterSeq > 0) {
      rows = db.prepare(`SELECT * FROM topic_messages WHERE topic_id = ? ${channelClause} AND seq > ? ORDER BY seq ASC LIMIT ?`)
        .all(tid, ...channelParams, Number(afterSeq), lim + 1)
    } else {
      rows = db.prepare(`SELECT * FROM topic_messages WHERE topic_id = ? ${channelClause} ORDER BY seq DESC LIMIT ?`)
        .all(tid, ...channelParams, lim + 1)
    }
    const hasMore = rows.length > lim
    const slice = rows.slice(0, lim)
    if (!(afterSeq > 0)) slice.reverse()
    const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM topic_messages WHERE topic_id = ? ${channelClause}`).get(tid, ...channelParams)?.n || 0)
    return { messages: slice.map(mapTopicMessage), total, hasMore }
  }

  // #73: length stats over the most recent Chief replies (assistant rows of topic_messages).
  // Rows written before #73 carry no charCount meta; they are counted from content and flagged `measured:false`.
  // #334: maxChars / avgChars use proseChars, the number the limit applies to. Rows from before #333 fall back to charCount.
  function chiefReplyStats({ limit = 50, replyLimit = DEFAULT_CHIEF_REPLY_MAX_CHARS } = {}) {
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 50))
    const threshold = normalizeChiefReplyMaxChars(replyLimit)
    const rows = db.prepare(`
      SELECT id, topic_id, content, meta_json, created_at FROM topic_messages
      WHERE role = 'assistant' AND CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.role') END IS NOT 'executor'
      ORDER BY seq DESC LIMIT ?
    `).all(lim)
    const recent = rows.map(row => {
      const meta = safeParseJson(row.meta_json, {}) || {}
      const measured = typeof meta.charCount === 'number' && Number.isFinite(meta.charCount)
      const length = measured ? meta : buildReplyLengthMeta(row.content || '', threshold)
      const charCount = Number(length.charCount)
      const proseChars = Number.isFinite(length.proseChars) ? length.proseChars : charCount
      const limitUsed = measured && Number(meta.replyLimit) > 0 ? Number(meta.replyLimit) : threshold
      return {
        id: row.id,
        topicId: row.topic_id,
        createdAt: Number(row.created_at || 0),
        charCount,
        proseChars,
        visualBlocks: Number(length.visualBlocks) || 0,
        replyLimit: limitUsed,
        overLength: Boolean(length.overLength),
        docRefs: Array.isArray(meta.docRefs) ? meta.docRefs.length : 0,
        measured,
      }
    })
    const counts = recent.map(r => r.proseChars)
    return {
      threshold,
      sampled: recent.length,
      overLengthCount: recent.filter(r => r.overLength).length,
      withDocRefs: recent.filter(r => r.docRefs > 0).length,
      maxChars: counts.length ? Math.max(...counts) : 0,
      avgChars: counts.length ? Math.round(counts.reduce((a, b) => a + b, 0) / counts.length) : 0,
      recent: recent.slice(0, 20),
    }
  }

  function enqueueTopicMessage(topicId, text, meta = {}) {
    const id = genId('tq')
    const maxPos = Number(db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM topic_queue WHERE topic_id = ?').get(String(topicId))?.p || 0)
    const t = nowMs()
    db.prepare(`
      INSERT INTO topic_queue (id, topic_id, text, meta_json, position, status, created_at)
      VALUES (?,?,?,?,?,'queued',?)
    `).run(id, String(topicId), clampText(String(text || ''), meta?.automatedWake ? MAX_QUEUED_TEXT_CHARS : MAX_TOPIC_MESSAGE_CHARS), JSON.stringify(meta || {}), maxPos + 1, t)
    return mapTopicQueueItem(db.prepare('SELECT * FROM topic_queue WHERE id = ?').get(id))
  }

  function listTopicQueue(topicId) {
    return db.prepare(`SELECT * FROM topic_queue WHERE topic_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC`).all(String(topicId)).map(mapTopicQueueItem)
  }

  function shiftTopicQueue(topicId) {
    const next = db.prepare(`SELECT * FROM topic_queue WHERE topic_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC LIMIT 1`).get(String(topicId))
    if (!next) return null
    db.prepare(`DELETE FROM topic_queue WHERE id = ?`).run(next.id)
    return mapTopicQueueItem(next)
  }

  function cancelTopicQueueItem(id) {
    const row = db.prepare('SELECT * FROM topic_queue WHERE id = ?').get(String(id || ''))
    if (!row) return { deleted: false, item: null }
    const res = db.prepare('DELETE FROM topic_queue WHERE id = ?').run(row.id)
    return { deleted: Number(res.changes || 0) > 0, item: mapTopicQueueItem(row) }
  }

  function promoteTopicQueueItem(topicId, id) {
    const minPos = Number(db.prepare('SELECT COALESCE(MIN(position), 1) AS p FROM topic_queue WHERE topic_id = ?').get(String(topicId))?.p ?? 1)
    db.prepare('UPDATE topic_queue SET position = ? WHERE id = ? AND topic_id = ?').run(minPos - 1, String(id), String(topicId))
    return listTopicQueue(topicId)
  }

  function clearTopicQueue(topicId, { automatedOnly = false } = {}) {
    const rows = listTopicQueue(topicId)
    const removed = []
    for (const row of rows) {
      if (automatedOnly && !row.meta?.automatedWake) continue
      db.prepare('DELETE FROM topic_queue WHERE id = ?').run(row.id)
      removed.push(row)
    }
    return { removed, remaining: listTopicQueue(topicId) }
  }

  // Todos
  // max(counter, MAX(number)+1): a counter left behind the project's cards (e.g. overwritten by a migration)
  // must not hand out a number that is already taken — todos has no (project_id, number) unique index.
  function nextTodoNumber(projectId) {
    const pid = String(projectId || 'default')
    const row = db.prepare('SELECT next_number FROM todo_counters WHERE project_id = ?').get(pid)
    const maxNumber = Number(db.prepare('SELECT COALESCE(MAX(number), 0) AS m FROM todos WHERE project_id = ?').get(pid)?.m || 0)
    const n = Math.max(Number(row?.next_number || 1), maxNumber + 1, 1)
    if (!row) db.prepare('INSERT INTO todo_counters (project_id, next_number) VALUES (?, ?)').run(pid, n + 1)
    else db.prepare('UPDATE todo_counters SET next_number = ? WHERE project_id = ?').run(n + 1, pid)
    return n
  }

  function listTodos({ projectId = '', topicId = '', phase = '', includeArchived = false, accountId } = {}) {
    const clauses = []
    const params = []
    if (projectId) { clauses.push('project_id = ?'); params.push(String(projectId)) }
    if (topicId) { clauses.push('topic_id = ?'); params.push(String(topicId)) }
    if (phase) { clauses.push('phase = ?'); params.push(String(phase)) }
    if (!includeArchived) clauses.push('archived = 0')
    onlyAccount(clauses, params, accountId, { project: 'project_id' })
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return withRunLogs(db.prepare(`SELECT * FROM todos ${where} ORDER BY updated_at DESC, created_at DESC`).all(...params).map(mapTodo))
  }

  // #445 Build and review session of every card of a project, archived ones included, without reading the whole rows.
  function listSessionIdsByProject(projectId) {
    return db.prepare('SELECT session_id, review_session_id FROM todos WHERE project_id = ?').all(String(projectId || ''))
      .map(row => ({ sessionId: row.session_id || '', reviewSessionId: row.review_session_id || '' }))
  }

  // #347 Cards the quota limit stopped, in listTodos order, from the narrow columns only: diagnostics must not load every
  // card's diffs, conversation and run log to find a handful of rows.
  function listQuotaBlockedTodos() {
    return db.prepare(`SELECT id, number, title, quota_fail_count, quota_blocked_at FROM todos
      WHERE archived = 0 AND quota_blocked_at > 0 ORDER BY updated_at DESC, created_at DESC`).all()
      .map(row => ({
        id: row.id, number: Number(row.number || 0), title: row.title,
        quotaFailCount: Number(row.quota_fail_count || 0), quotaBlockedAt: Number(row.quota_blocked_at || 0),
      }))
  }

  // The Chief reads this on every turn, including hot sessions. Seek the phase index and
  // never load archived cards, completed histories, diffs, specs, or conversation JSON.
  const openPhases = TODO_PHASES.filter(p => p !== 'done' && p !== 'closed')
  function listChiefTodos(projectId = '', accountId) {
    const own = accountFilter(accountId, { project: 'project_id' })
    const rows = db.prepare(`SELECT id, number, project_id, agent_id, title, phase, depends_on_json, rework_count, progress, progress_updated_at
      FROM todos WHERE archived = 0 AND phase IN (${openPhases.map(() => '?').join(',')})
      ${projectId ? 'AND project_id = ?' : ''} ${own ? `AND ${own.sql}` : ''} ORDER BY updated_at DESC, created_at DESC, id`)
      .all(...openPhases, ...(projectId ? [String(projectId)] : []), ...(own?.params || []))
    return rows.map(row => {
      const deps = safeParseJson(row.depends_on_json, [])
      return {
        id: row.id, projectId: row.project_id, number: Number(row.number), title: row.title,
        phase: row.phase, agentId: row.agent_id || '', reworkCount: Number(row.rework_count || 0),
        progress: row.progress || '', progressUpdatedAt: Number(row.progress_updated_at || 0),
        dependsOn: Array.isArray(deps) ? deps.filter(x => typeof x === 'string' && x.trim()) : [],
      }
    })
  }

  // #191 Narrow projection for buildChiefCarryPack on fresh/cold-resumed Chief sessions: non-archived cards
  // linked to this topic, open phases first then recently updated, avoiding large JSON columns.
  function listTopicCarryTodos(topicId) {
    const tid = String(topicId || '').trim()
    if (!tid) return []
    return db.prepare(`
      SELECT id, number, title, phase, agent_id, progress, progress_updated_at
      FROM todos
      WHERE archived = 0 AND topic_id = ?
      ORDER BY CASE WHEN phase IN ('done', 'closed') THEN 1 ELSE 0 END ASC, updated_at DESC, created_at DESC, id DESC
    `).all(tid).map(row => ({
      id: row.id,
      number: Number(row.number),
      title: row.title,
      phase: row.phase,
      agentId: row.agent_id || '',
      progress: row.progress || '',
      progressUpdatedAt: Number(row.progress_updated_at || 0),
    }))
  }

  // #59: run-state projection for the watchdog orphan scan / boot reconciliation. Seeks idx_todos_phase_updated
  // and reads none of the large JSON columns (diffs / build_chat / timeline / spec), so a tick costs O(running cards).
  const RUN_STATE_COLUMNS = 'id, project_id, number, phase, session_id, review_session_id, worktree_path, branch_name, archived, updated_at'
  function listTodoRunStates({ phases = [] } = {}) {
    const list = (phases || []).map(p => String(p)).filter(p => TODO_PHASES.includes(p))
    if (!list.length) return []
    return db.prepare(`SELECT ${RUN_STATE_COLUMNS} FROM todos WHERE phase IN (${list.map(() => '?').join(',')}) ORDER BY updated_at DESC`)
      .all(...list)
      .map(r => ({
        id: r.id,
        projectId: r.project_id,
        number: Number(r.number || 0),
        phase: r.phase,
        sessionId: r.session_id || '',
        reviewSessionId: r.review_session_id || '',
        worktreePath: r.worktree_path || '',
        branchName: r.branch_name || '',
        archived: Boolean(r.archived),
        updatedAt: Number(r.updated_at || 0),
      }))
  }

  /**
   * #59 keyset page of todos: ORDER BY updated_at DESC, id DESC; cursor = (updated_at, id) of the last row.
   * `phases` narrows to a phase set (indexed); projectId / includeArchived as in listTodos. No OFFSET.
   */
  // Card projection (#59): every column todoCardStub reads, without spec / diffs / build_chat / plan / acceptance;
  // timeline only for failed cards (the error-remedy lookup reads it); diffCount from diff_stat (files /
  // filesChanged), parsing diffs_json only when neither is recorded.
  const CARD_COLUMNS = `id, project_id, number, title, kind, phase, topic_id, agent_id, reviewer_agent_id, active_config_id, review_active_config_id,
    session_id, review_session_id, worktree_path, branch_name, base_branch, base_sha, review_sha, merge_commit_sha,
    question_json, test_gate_json, review_json, model_state_json, review_model_state_json, deliverable_json, deploy_approved_at,
    ui_confirmed_at, ui_confirmed_sha, unreviewed_merge_ask_sha, tags_json, depends_on_json, last_error, progress, progress_updated_at, agent_todos_json, rework_count, failed_count, quota_fail_count, quota_blocked_at,
    archived, lane_entered_at, created_at, updated_at, diff_stat_json,
    CASE WHEN phase = 'failed' THEN timeline_json ELSE '[]' END AS timeline_json,
    (plan_json IS NOT NULL AND plan_json NOT IN ('', 'null')) AS has_plan,
    COALESCE(json_extract(diff_stat_json, '$.files'), json_extract(diff_stat_json, '$.filesChanged'), json_array_length(diffs_json), 0) AS diff_count`
  const mapTodoCard = row => {
    if (!row) return row
    const t = mapTodo(row)
    delete t.diffs
    delete t.buildChat
    delete t.spec
    delete t.acceptance
    t.plan = Number(row.has_plan) ? { omitted: true } : null
    t.diffCount = Number(row.diff_count || 0)
    t.cardProjection = true
    return t
  }
  // list_todos needs routing and dependency state, never the accumulated contents of every card.
  const SUMMARY_COLUMNS = `id, project_id, number, title, kind, phase, topic_id, agent_id, reviewer_agent_id,
    tags_json, depends_on_json, last_error, progress, progress_updated_at, rework_count, failed_count, quota_blocked_at, created_at, updated_at`
  const mapTodoSummary = row => {
    const t = mapTodo(row)
    return {
      id: t.id, projectId: t.projectId, number: t.number, title: t.title, kind: t.kind, phase: t.phase,
      ...(t.projectName ? { projectName: t.projectName, projectSystemKey: t.projectSystemKey } : {}),
      topicId: t.topicId, agentId: t.agentId, reviewerAgentId: t.reviewerAgentId, tags: t.tags,
      dependsOn: t.dependsOn, lastError: clampText(t.lastError, 300),
      ...(t.progress ? { progress: t.progress, progressUpdatedAt: t.progressUpdatedAt } : {}),
      reworkCount: t.reworkCount,
      failedCount: t.failedCount, quotaBlockedAt: t.quotaBlockedAt, createdAt: t.createdAt, updatedAt: t.updatedAt,
    }
  }
  function listTodosPage({ projectId = '', topicId = '', phases = null, limit = 200, cursor = '', includeArchived = false, archivedOnly = false, projection = 'full', accountId } = {}) {
    const lim = pageLimit(limit, 200, 2000)
    const clauses = []
    const params = []
    if (projectId) { clauses.push('project_id = ?'); params.push(String(projectId)) }
    if (topicId) { clauses.push('topic_id = ?'); params.push(String(topicId)) }
    if (Array.isArray(phases)) {
      const list = phases.map(p => String(p)).filter(p => TODO_PHASES.includes(p))
      if (!list.length) return { todos: [], hasMore: false, nextCursor: '' }
      clauses.push(`phase IN (${list.map(() => '?').join(',')})`)
      params.push(...list)
    }
    if (archivedOnly) clauses.push('archived = 1')
    else if (!includeArchived) clauses.push('archived = 0')
    onlyAccount(clauses, params, accountId, { project: 'project_id' })
    const after = decodeCursor(cursor, 2)
    if (after) {
      clauses.push('(updated_at, id) < (?, ?)')
      params.push(Number(after[0]) || 0, String(after[1]))
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const [columns, mapRow] = projection === 'summary' ? [SUMMARY_COLUMNS, mapTodoSummary]
      : projection === 'card' ? [CARD_COLUMNS, mapTodoCard] : ['*', mapTodo]
    const rows = db.prepare(`SELECT ${columns} FROM todos ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`).all(...params, lim + 1)
    const hasMore = rows.length > lim
    const page = rows.slice(0, lim).map(mapRow)
    if (mapRow === mapTodo) withRunLogs(page) // the whole card: buildChat with its run-log rows (#187)
    const last = page[page.length - 1]
    return { todos: page, hasMore, nextCursor: hasMore && last ? encodeCursor([last.updatedAt, last.id]) : '' }
  }

  /** Per-topic / per-project / per-phase card counts (non-archived), from the narrow columns only. */
  function todoCounts({ accountId } = {}) {
    const own = accountFilter(accountId, { project: 'project_id' })
    const rows = db.prepare(`SELECT project_id, topic_id, phase, COUNT(*) AS n FROM todos WHERE archived = 0 ${own ? `AND ${own.sql}` : ''}
      GROUP BY project_id, topic_id, phase`).all(...(own?.params || []))
    const byTopic = {}
    const byProject = {}
    const byPhase = {}
    let total = 0
    for (const r of rows) {
      const n = Number(r.n || 0)
      total += n
      byPhase[r.phase] = (byPhase[r.phase] || 0) + n
      // The all-projects board sums every bucket. Keep these cards in the unassigned bucket.
      const p = (byProject[adhocs.has(r.project_id) ? '' : r.project_id] ||= { total: 0, done: 0, closed: 0 })
      p.total += n
      if (r.phase === 'done') p.done += n
      if (r.phase === 'closed') p.closed += n
      if (r.topic_id) {
        const t = (byTopic[r.topic_id] ||= { total: 0, done: 0 })
        t.total += n
        if (r.phase === 'done') t.done += n
      }
    }
    return { total, byPhase, byProject, byTopic }
  }

  // #187 A card row by itself: buildChat is only what the row stores, the conversation rows.
  function readTodoRow(id) {
    return mapTodo(db.prepare('SELECT * FROM todos WHERE id = ?').get(String(id || '')))
  }

  // buildChat as every reader gets it: conversation rows and run-log rows (todo_run_log) in append order.
  function withRunLog(todo) {
    if (todo) todo.buildChat = mergeBuildChat(todo.buildChat, runLog.slots(todo.id))
    return todo
  }

  function withRunLogs(todos) {
    if (!todos.length) return todos
    const slots = runLog.slotsOf(todos.map(todo => todo.id))
    if (slots.size) for (const todo of todos) todo.buildChat = mergeBuildChat(todo.buildChat, slots.get(todo.id))
    return todos
  }

  // Several statements as one unit, also inside a transaction the caller has open.
  function atomic(name, fn) {
    db.exec(`SAVEPOINT ${name}`)
    try {
      const out = fn()
      db.exec(`RELEASE ${name}`)
      return out
    } catch (err) {
      try { db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`) } catch {}
      throw err
    }
  }

  function getTodo(id) {
    return withRunLog(readTodoRow(id))
  }

  const linkedTodoNumber = db.prepare('SELECT number FROM todos WHERE id = ? AND project_id = ?')
  function getTodoNumber(id, projectId) {
    return linkedTodoNumber.get(id, projectId)?.number
  }

  function getTodoBySessionId(sessionId) {
    if (!sessionId) return null
    return withRunLog(mapTodo(db.prepare('SELECT * FROM todos WHERE session_id = ? OR review_session_id = ? LIMIT 1').get(String(sessionId), String(sessionId))))
  }

  function listTodosBySessionId(sessionId) {
    if (!sessionId) return []
    const sid = String(sessionId)
    return db.prepare('SELECT * FROM todos WHERE session_id = ? OR review_session_id = ?').all(sid, sid)
      .map(row => withRunLog(mapTodo(row)))
  }

  function normalizeDependsOn(raw, selfId = '') {
    if (!Array.isArray(raw)) return []
    const ids = [...new Set(raw.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 32)
    for (const depId of ids) {
      if (selfId && depId === selfId) {
        const err = new Error('任务卡不能依赖自身')
        err.code = 'DEPENDENCY_CYCLE'
        err.status = 400
        throw err
      }
      if (!db.prepare('SELECT id FROM todos WHERE id = ?').get(depId)) {
        const err = new Error(`前置依赖任务不存在：${depId}`)
        err.code = 'DEPENDENCY_NOT_FOUND'
        err.status = 400
        throw err
      }
    }
    if (selfId && ids.length) {
      // DFS from each proposed upstream dependency to ensure `selfId` is never reachable.
      const visited = new Set()
      const stack = [...ids]
      while (stack.length) {
        const cur = stack.pop()
        if (cur === selfId) {
          const err = new Error(`检测到循环依赖：无法将 ${ids.join(', ')} 设为 ${selfId} 的前置任务`)
          err.code = 'DEPENDENCY_CYCLE'
          err.status = 400
          throw err
        }
        if (visited.has(cur)) continue
        visited.add(cur)
        const row = db.prepare('SELECT depends_on_json FROM todos WHERE id = ?').get(cur)
        const upstream = safeParseJson(row?.depends_on_json, [])
        if (Array.isArray(upstream)) {
          for (const u of upstream) {
            if (typeof u === 'string' && u.trim()) stack.push(u.trim())
          }
        }
      }
    }
    return ids
  }

  function getUnmetDependencies(todoOrId) {
    const todo = typeof todoOrId === 'string' ? getTodo(todoOrId) : todoOrId
    if (!todo || !Array.isArray(todo.dependsOn) || !todo.dependsOn.length) return []
    const unmet = []
    const detail = db.prepare('SELECT id, number, title, phase FROM todos WHERE id = ?')
    for (const depId of todo.dependsOn) {
      const dep = detail.get(depId)
      if (!dep) continue
      if (dep.phase !== 'done') {
        unmet.push({ id: dep.id, number: dep.number, title: dep.title, phase: dep.phase })
      }
    }
    return unmet
  }

  function listDependentTodos(depTodoId) {
    const target = String(depTodoId || '').trim()
    if (!target) return []
    const rows = db.prepare("SELECT * FROM todos WHERE archived = 0 AND depends_on_json LIKE ? ESCAPE '\\'").all(`%${escapeLike(target)}%`)
    return withRunLogs(rows.map(mapTodo).filter(t => Array.isArray(t.dependsOn) && t.dependsOn.includes(target)))
  }

  function createTodo(input = {}) {
    const projectId = String(input.projectId || '').trim()
    if (!projectId) throw new Error('projectId 不能为空')
    const title = clampText(String(input.title || '').trim(), MAX_TITLE_CHARS)
    if (!title) throw new Error('任务标题不能为空')
    const spec = assertMaxLength('spec', String(input.spec || ''), MAX_SPEC_CHARS)
    const id = String(input.id || genId('td')).trim()
    const dependsOn = input.dependsOn !== undefined ? normalizeDependsOn(input.dependsOn, id) : []
    const number = nextTodoNumber(projectId)
    // Create before INSERT so a failed mkdir never publishes a card without a usable directory.
    const dir = adhocs.has(projectId) ? ensureAdhocWorkspace(adhocs.get(projectId).root, number) : ''
    const phase = TODO_PHASES.includes(input.phase) ? input.phase : 'todo'
    const t = nowMs()
    const timeline = Array.isArray(input.timeline) ? [...input.timeline] : [{ at: t, event: '创建任务卡' }]
    if (dir) timeline.push({ at: t, event: `临时任务默认存放目录：${dir}` })
    const chat = clampBuildChat(input.buildChat || [])
    const hasRunRows = chat.some(isRunRow)
    const insertCard = () => db.prepare(`
      INSERT INTO todos (
        id, project_id, number, title, spec, kind, phase, topic_id, agent_id, reviewer_agent_id,
        active_config_id, session_id, review_session_id, worktree_path, branch_name, base_branch,
        base_sha, review_sha, merge_commit_sha, plan_json, acceptance_json, question_json,
        diffs_json, diff_stat_json, test_gate_json, review_json, deliverable_json, timeline_json, build_chat_json,
        tags_json, depends_on_json, last_error, rework_count, failed_count, archived, lane_entered_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, projectId, number, title,
      spec,
      normalizeTodoKind(input.kind, 'code'),
      phase,
      knownTopicId(input.topicId, '', id),
      String(input.agentId || ''),
      String(input.reviewerAgentId || ''),
      String(input.activeConfigId || ''),
      String(input.sessionId || ''),
      String(input.reviewSessionId || ''),
      String(input.worktreePath || ''),
      String(input.branchName || ''),
      String(input.baseBranch || 'main'),
      String(input.baseSha || ''),
      String(input.reviewSha || ''),
      String(input.mergeCommitSha || ''),
      input.plan ? JSON.stringify(input.plan) : null,
      JSON.stringify(Array.isArray(input.acceptance) ? input.acceptance : []),
      serializeQuestion(phase, clampQuestion(input.question)),
      JSON.stringify(clampDiffs(input.diffs || [])),
      JSON.stringify(input.diffStat || {}),
      input.testGate ? JSON.stringify(input.testGate) : null,
      input.review ? JSON.stringify(input.review) : null,
      dir ? JSON.stringify({ workspaceDir: dir }) : null,
      JSON.stringify(clampTimeline(timeline)),
      JSON.stringify(hasRunRows ? chat.filter(entry => !isRunRow(entry)) : chat),
      JSON.stringify(clampTags(input.tags || [])),
      JSON.stringify(dependsOn),
      clampText(String(input.lastError || ''), MAX_LAST_ERROR_CHARS),
      Number(input.reworkCount || 0),
      Number(input.failedCount || 0),
      input.archived ? 1 : 0,
      t, t, t,
    )
    if (!hasRunRows) insertCard()
    else atomic('create_todo', () => { insertCard(); runLog.write(id, chat, { replace: true }) })
    return getTodo(id)
  }

  function updateTodo(id, patch = {}) {
    const cur = getTodo(id)
    if (!cur) throw new Error(`Todo not found: ${id}`)
    return writeTodo(cur, patch)
  }

  // #431 todos.topic_id only takes the id of a topic: with anything else (a project id) no wake of the card arrives.
  // Any other value leaves `current` as it is, an empty one too, since nothing in the kernel clears the field.
  function knownTopicId(value, current, todoId) {
    const id = String(value || '').trim()
    if (id && db.prepare('SELECT 1 FROM topics WHERE id = ?').get(id)) return id
    if (id) log?.warn?.('[core] ignored a card topic id that names no topic', { todoId, topicId: id })
    return current
  }

  // #431 Cards written before that check: the topic_id names no topic, but the card's watch does. The watch is what
  // the wakes follow, so the card takes its topic. `todoId` limits it to one card. Returns the cards it changed.
  function repairTodoTopics(todoId = '') {
    const rows = db.prepare(`
      SELECT d.id, d.topic_id AS wrong, w.topic_id AS topic FROM todo_watches w
      JOIN todos d ON d.id = w.todo_id JOIN topics t ON t.id = w.topic_id AND t.archived = 0
      WHERE (? = '' OR w.todo_id = ?) AND d.topic_id <> '' AND NOT EXISTS (SELECT 1 FROM topics x WHERE x.id = d.topic_id)
    `).all(String(todoId), String(todoId))
    return rows.map(row => updateTodo(row.id, {
      topicId: row.topic,
      timeline: [...getTodo(row.id).timeline, {
        at: nowMs(), kind: 'autonomy.topic.repaired', event: `卡片话题归属已自动校正：${row.wrong} 不是有效话题，已改为 ${row.topic}`,
      }],
    }))
  }

  const serializeAgentTodos = todos => {
    const plan = clampAgentTodos(todos)
    return plan.length ? JSON.stringify(plan) : null
  }

  // #235 Lightweight targeted write for worker-reported progress: touches only progress/progress_updated_at/updated_at
  // without reading or rewriting large JSON columns (diffs / build_chat / spec / timeline).
  // #364 With `agentTodos` the plan and the progress line drawn from it land in the same statement.
  function setTodoProgress(id, { progress = '', progressUpdatedAt = nowMs(), agentTodos } = {}) {
    const todoId = String(id || '').trim()
    if (!todoId) return null
    const text = clampText(String(progress || '').trim(), MAX_TODO_PROGRESS_CHARS)
    const at = text ? Math.max(0, Number(progressUpdatedAt || nowMs())) : 0
    const updatedAt = Math.max(nowMs(), at)
    const plan = agentTodos === undefined ? [] : [serializeAgentTodos(agentTodos)]
    const res = db.prepare(`UPDATE todos SET progress = ?, progress_updated_at = ?, updated_at = ?${plan.length ? ', agent_todos_json = ?' : ''} WHERE id = ?`)
      .run(text, at, updatedAt, ...plan, todoId)
    if (!res?.changes) return null
    const row = db.prepare('SELECT id, number, phase, progress, progress_updated_at, agent_todos_json, updated_at FROM todos WHERE id = ?').get(todoId)
    if (!row) return null
    return {
      id: row.id,
      number: Number(row.number || 0),
      phase: row.phase || 'todo',
      progress: row.progress || '',
      progressUpdatedAt: Number(row.progress_updated_at || 0),
      agentTodos: clampAgentTodos(safeParseJson(row.agent_todos_json, [])),
      updatedAt: Number(row.updated_at || 0),
    }
  }

  // `cur` must be the row as getTodo just returned it (same synchronous turn): the append helpers below read the
  // card once and hand it over instead of making updateTodo read and parse the whole row a second time (#185).
  // #187 buildChat is stored in two places (run-log-store.mjs): the conversation rows in the card row, the run rows
  // in todo_run_log.
  //  - patch.buildChat replaces the whole list: the row gets its conversation rows, the table is rewritten.
  //  - `appended` adds rows behind the list. `cur` then comes from readTodoRow, so cur.buildChat is what the row
  //    holds: the row gets the new conversation rows, the table only the new rows. A row that still holds run rows
  //    (from before #187) is written as a whole list once instead, which splits it.
  //  - With neither, the column keeps its value, the table is not touched and the returned card carries the list the
  //    caller read.
  function writeTodo(cur, patch, appended = null) {
    const nextSpec = patch.spec !== undefined
      ? (String(patch.spec ?? '') === cur.spec ? cur.spec : assertMaxLength('spec', String(patch.spec ?? ''), MAX_SPEC_CHARS))
      : cur.spec
    let replaceChat = patch.buildChat !== undefined
    let chatRows = replaceChat ? clampBuildChat(patch.buildChat || []) : (appended ? clampBuildChat(appended) : null)
    let conv = null
    if (chatRows) {
      const inRow = Array.isArray(cur.buildChat) ? cur.buildChat : []
      if (!replaceChat && inRow.some(isRunRow)) {
        chatRows = clampBuildChat([...mergeBuildChat(inRow, runLog.slots(cur.id)), ...appended])
        replaceChat = true
      }
      conv = chatRows.filter(entry => !isRunRow(entry))
      if (!replaceChat) conv = clampBuildChat([...inRow, ...conv])
    }
    const nextPhase = patch.phase !== undefined ? (TODO_PHASES.includes(patch.phase) ? patch.phase : cur.phase) : cur.phase
    const clearProgressOnPhase = patch.progress === undefined
      && (nextPhase === 'done' || nextPhase === 'closed' || (nextPhase === 'todo' && cur.phase !== 'todo'))
    const nextProgress = patch.progress !== undefined
      ? clampText(String(patch.progress || '').trim(), MAX_TODO_PROGRESS_CHARS)
      : (clearProgressOnPhase ? '' : String(cur.progress || ''))
    const nextProgressUpdatedAt = patch.progress !== undefined
      ? (nextProgress ? Math.max(0, Number(patch.progressUpdatedAt || nowMs())) : 0)
      : (clearProgressOnPhase
          ? 0
          : (patch.progressUpdatedAt !== undefined ? Math.max(0, Number(patch.progressUpdatedAt || 0)) : Number(cur.progressUpdatedAt || 0)))
    const next = {
      title: patch.title !== undefined ? clampText(String(patch.title || '').trim() || cur.title, MAX_TITLE_CHARS) : cur.title,
      spec: nextSpec,
      kind: patch.kind !== undefined ? normalizeTodoKind(patch.kind, cur.kind) : cur.kind,
      phase: nextPhase,
      topicId: patch.topicId !== undefined ? knownTopicId(patch.topicId, cur.topicId, cur.id) : cur.topicId,
      agentId: patch.agentId !== undefined ? String(patch.agentId || '') : cur.agentId,
      reviewerAgentId: patch.reviewerAgentId !== undefined ? String(patch.reviewerAgentId || '') : cur.reviewerAgentId,
      activeConfigId: patch.activeConfigId !== undefined ? String(patch.activeConfigId || '') : cur.activeConfigId,
      reviewActiveConfigId: patch.reviewActiveConfigId !== undefined ? String(patch.reviewActiveConfigId || '') : cur.reviewActiveConfigId,
      sessionId: patch.sessionId !== undefined ? String(patch.sessionId || '') : cur.sessionId,
      reviewSessionId: patch.reviewSessionId !== undefined ? String(patch.reviewSessionId || '') : cur.reviewSessionId,
      worktreePath: patch.worktreePath !== undefined ? String(patch.worktreePath || '') : cur.worktreePath,
      branchName: patch.branchName !== undefined ? String(patch.branchName || '') : cur.branchName,
      baseBranch: patch.baseBranch !== undefined ? String(patch.baseBranch || 'main') : cur.baseBranch,
      baseSha: patch.baseSha !== undefined ? String(patch.baseSha || '') : cur.baseSha,
      reviewSha: patch.reviewSha !== undefined ? String(patch.reviewSha || '') : cur.reviewSha,
      mergeCommitSha: patch.mergeCommitSha !== undefined ? String(patch.mergeCommitSha || '') : cur.mergeCommitSha,
      plan: patch.plan !== undefined ? patch.plan : cur.plan,
      acceptance: patch.acceptance !== undefined ? (Array.isArray(patch.acceptance) ? patch.acceptance : []) : cur.acceptance,
      question: patch.question !== undefined ? (patch.question ? clampQuestion(patch.question) : null) : cur.question,
      diffs: patch.diffs !== undefined ? clampDiffs(patch.diffs || []) : cur.diffs,
      diffStat: patch.diffStat !== undefined ? (patch.diffStat || {}) : cur.diffStat,
      testGate: patch.testGate !== undefined ? patch.testGate : cur.testGate,
      review: patch.review !== undefined ? patch.review : cur.review,
      modelState: patch.modelState !== undefined ? (patch.modelState || null) : cur.modelState,
      reviewModelState: patch.reviewModelState !== undefined ? (patch.reviewModelState || null) : cur.reviewModelState,
      deliverable: patch.deliverable !== undefined ? (patch.deliverable || null) : cur.deliverable,
      deployApprovedAt: patch.deployApprovedAt !== undefined ? Number(patch.deployApprovedAt || 0) : cur.deployApprovedAt,
      uiConfirmedAt: patch.uiConfirmedAt !== undefined ? Number(patch.uiConfirmedAt || 0) : cur.uiConfirmedAt,
      uiConfirmedSha: patch.uiConfirmedSha !== undefined ? String(patch.uiConfirmedSha || '') : cur.uiConfirmedSha,
      unreviewedMergeAskSha: patch.unreviewedMergeAskSha !== undefined ? String(patch.unreviewedMergeAskSha || '') : cur.unreviewedMergeAskSha,
      timeline: patch.timeline !== undefined ? clampTimeline(patch.timeline || []) : cur.timeline,
      tags: patch.tags !== undefined ? clampTags(patch.tags || []) : cur.tags,
      dependsOn: patch.dependsOn !== undefined ? normalizeDependsOn(patch.dependsOn, cur.id) : (cur.dependsOn || []),
      lastError: patch.lastError !== undefined ? clampText(String(patch.lastError || ''), MAX_LAST_ERROR_CHARS) : cur.lastError,
      progress: nextProgress,
      progressUpdatedAt: nextProgressUpdatedAt,
      agentTodos: patch.agentTodos !== undefined ? patch.agentTodos : cur.agentTodos, // #364 no phase clears it
      reworkCount: patch.reworkCount !== undefined ? Number(patch.reworkCount || 0) : cur.reworkCount,
      failedCount: patch.failedCount !== undefined ? Number(patch.failedCount || 0) : cur.failedCount,
      quotaFailCount: patch.quotaFailCount !== undefined ? Math.max(0, Number(patch.quotaFailCount || 0)) : cur.quotaFailCount,
      quotaBlockedAt: patch.quotaBlockedAt !== undefined ? Math.max(0, Number(patch.quotaBlockedAt || 0)) : cur.quotaBlockedAt,
      archived: patch.archived !== undefined ? Boolean(patch.archived) : cur.archived,
      laneEnteredAt: patch.laneEnteredAt !== undefined
        ? Number(patch.laneEnteredAt || 0)
        : (patch.phase !== undefined && laneForPhase(TODO_PHASES.includes(patch.phase) ? patch.phase : cur.phase) !== laneForPhase(cur.phase)
          ? nowMs()
          : Number(cur.laneEnteredAt || cur.createdAt || 0)),
      updatedAt: nowMs(),
    }
    // Text delivery checks replace the verdict, but the workspace belongs to the card for its lifetime.
    if (adhocs.has(cur.projectId) && cur.deliverable?.workspaceDir && patch.deliverable !== undefined) {
      next.deliverable = { ...next.deliverable, workspaceDir: cur.deliverable.workspaceDir }
    }
    const writeRow = () => db.prepare(`
      UPDATE todos SET
        build_intent_json = CASE WHEN ? = 'building' THEN build_intent_json END,
        title = ?, spec = ?, kind = ?, phase = ?, topic_id = ?, agent_id = ?, reviewer_agent_id = ?,
        active_config_id = ?, review_active_config_id = ?, session_id = ?, review_session_id = ?, worktree_path = ?, branch_name = ?,
        base_branch = ?, base_sha = ?, review_sha = ?, merge_commit_sha = ?, plan_json = ?, acceptance_json = ?,
        question_json = ?, diffs_json = ?, diff_stat_json = ?, test_gate_json = ?, review_json = ?,
        model_state_json = ?, review_model_state_json = ?, deliverable_json = ?, deploy_approved_at = ?, ui_confirmed_at = ?, ui_confirmed_sha = ?, unreviewed_merge_ask_sha = ?,
        timeline_json = ?, build_chat_json = COALESCE(?, build_chat_json), tags_json = ?, depends_on_json = ?, last_error = ?, progress = ?, progress_updated_at = ?, agent_todos_json = ?, rework_count = ?, failed_count = ?,
        quota_fail_count = ?, quota_blocked_at = ?, archived = ?, lane_entered_at = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.phase, next.title, next.spec, next.kind, next.phase, next.topicId, next.agentId, next.reviewerAgentId,
      next.activeConfigId, next.reviewActiveConfigId, next.sessionId, next.reviewSessionId, next.worktreePath, next.branchName,
      next.baseBranch, next.baseSha, next.reviewSha, next.mergeCommitSha,
      next.plan ? JSON.stringify(next.plan) : null,
      JSON.stringify(next.acceptance),
      serializeQuestion(next.phase, next.question),
      JSON.stringify(next.diffs),
      JSON.stringify(next.diffStat),
      next.testGate ? JSON.stringify(next.testGate) : null,
      next.review ? JSON.stringify(next.review) : null,
      next.modelState ? JSON.stringify(next.modelState) : null,
      next.reviewModelState ? JSON.stringify(next.reviewModelState) : null,
      next.deliverable ? JSON.stringify(next.deliverable) : null,
      next.deployApprovedAt,
      next.uiConfirmedAt,
      next.uiConfirmedSha,
      next.unreviewedMergeAskSha,
      JSON.stringify(next.timeline),
      conv ? JSON.stringify(conv) : null,
      JSON.stringify(next.tags),
      JSON.stringify(next.dependsOn),
      next.lastError, next.progress, next.progressUpdatedAt, serializeAgentTodos(next.agentTodos), next.reworkCount, next.failedCount, next.quotaFailCount, next.quotaBlockedAt,
      next.archived ? 1 : 0, next.laneEnteredAt, next.updatedAt, cur.id,
    )
    if (!chatRows) {
      writeRow()
      if (next.phase === 'closed' && cur.phase !== 'closed') pruneTerminalTodoWatchForTodo(cur.id)
      const row = readTodoRow(cur.id)
      if (row) row.buildChat = cur.buildChat
      return row
    }
    atomic('todo_chat', () => {
      writeRow()
      runLog.write(cur.id, chatRows, { replace: replaceChat })
      if (!replaceChat) runLog.trim(cur.id)
    })
    if (next.phase === 'closed' && cur.phase !== 'closed') pruneTerminalTodoWatchForTodo(cur.id)
    return getTodo(cur.id)
  }

  function appendTodoTimeline(todoId, event, extra = {}) {
    const cur = getTodo(todoId)
    if (!cur) return null
    const timeline = [...(cur.timeline || []), { at: nowMs(), event: String(event || ''), ...extra }]
    return writeTodo(cur, { timeline })
  }

  function appendTodoChat(todoId, entry) {
    return appendTodoChatEntries(todoId, [entry])
  }

  // #185 Several rows in one row write. The stored result equals appending the entries one by one: clampBuildChat
  // keeps the newest rows of each kind either way. #187: one write of the card row (its conversation rows) plus the
  // new table rows; the rows already in todo_run_log are not rewritten.
  function appendTodoChatEntries(todoId, entries) {
    const cur = readTodoRow(todoId)
    if (!cur) return null
    return writeTodo(cur, {}, (entries || []).map(entry => ({ at: nowMs(), ...entry })))
  }

  // #187 The run-log flush (run-log-tap.mjs): run rows only, appended to todo_run_log. The card row is neither read
  // nor written, so a flush costs a few small rows instead of the whole card row, and updated_at does not move.
  // Same caps and `at` default as appendTodoChatEntries. False when the card is gone.
  function appendTodoRunLog(todoId, rows) {
    const id = String(todoId || '')
    const stored = clampBuildChat((rows || []).map(row => ({ at: nowMs(), ...row })))
    if (!stored.every(isRunRow)) throw new Error('appendTodoRunLog: run-log rows only')
    if (!stored.length) return Boolean(db.prepare('SELECT 1 FROM todos WHERE id = ?').get(id))
    // A card whose row was not split yet (only after a failed migration pass): written the way it was before #187,
    // which splits it; every flush after that takes the fast path.
    if (runLog.pending(id)) return Boolean(appendTodoChatEntries(id, stored))
    return runLog.appendRuns(id, stored)
  }

  function getRunLogSeqFloor(todoId) {
    return runLog.seqFloor(String(todoId || ''))
  }

  // Single-table delete of the todo row only. Kept for internal/test use; the todo-action delete RPC goes
  // through deleteTodoCascade so no queue item, schedule, watch or token is left pointing at a missing card.
  function deleteTodo(id) {
    const tid = String(id || '')
    const deleted = atomic('delete_todo', () => {
      const res = db.prepare('DELETE FROM todos WHERE id = ?').run(tid)
      if (Number(res.changes || 0) > 0) db.prepare('DELETE FROM kv_state WHERE key = ?').run(runLogSeqKvKey(tid))
      return Number(res.changes || 0) > 0
    })
    return { deleted }
  }

  // Every table carrying the card id (no REFERENCES besides todo_watches / todo_queue, so nothing else cascades
  // by itself). `delete` rows belong to the card; `detach` rows outlive it with the card id cleared: approved or
  // rejected memories are project knowledge, documents are knowledge the card produced (the legacy
  // plugin's deleteTodoCascade never touches documents either), usage records are the token accounting of the quota views.
  const TODO_CASCADE_SQL = Object.freeze({
    memories: { col: 'source_todo_id', deleteWhere: "status = 'pending'", detachWhere: "status <> 'pending'" },
    todo_watches: { col: 'todo_id', deleteWhere: '1 = 1' },
    todo_queue: { col: 'todo_id', deleteWhere: '1 = 1' },
    documents: { col: 'todo_id', detachWhere: '1 = 1' },
    schedules: { col: 'todo_id', deleteWhere: '1 = 1' },
    usage_records: { col: 'todo_id', detachWhere: '1 = 1' },
    wake_log: { col: 'todo_id', deleteWhere: '1 = 1' },
    memory_tokens: { col: 'todo_id', deleteWhere: '1 = 1' },
    work_journal: { col: 'todo_id', detachWhere: '1 = 1' },
    work_journal_pending: { col: 'todo_id', detachWhere: '1 = 1' },
    artifacts: { col: 'todo_id', detachWhere: '1 = 1' },
    artifact_versions: { col: 'todo_id', detachWhere: '1 = 1' },
    external_waits: { col: 'todo_id', detachWhere: '1 = 1' }, // belongs to its topic, the card is a label
  })
  const TODO_CASCADE_TABLES = Object.freeze(Object.keys(TODO_CASCADE_SQL))

  function attachmentIdsIn(text) {
    const blob = String(text || '')
    if (!blob) return []
    const ids = []
    for (const { id } of db.prepare('SELECT id FROM attachments').all()) {
      const sid = String(id || '')
      if (!sid || !blob.includes(sid)) continue
      const esc = sid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])`).test(blob)) ids.push(sid)
    }
    return ids
  }

  /**
   * Delete one card and every row that belongs to it in a single transaction (all-or-nothing).
   * Attachments have no owner column: an attachment counts as the card's when its id appears in the rows being
   * deleted, and it is removed only when, after the delete, no text column anywhere still references it and it
   * was never re-uploaded (reuse_count = 0, so no unsent draft can hold it). The rows go inside the transaction;
   * the files are unlinked after COMMIT. Returns per-table affected row counts.
   */
  function deleteTodoCascade(todoId) {
    const tid = String(todoId || '')
    const cascade = {}
    const detached = {}
    const attachments = { removed: [], kept: [], failed: [] }
    const doomedFiles = []
    let retained
    let deleted = false
    db.exec('BEGIN IMMEDIATE')
    try {
      const owned = [db.prepare('SELECT * FROM todos WHERE id = ?').get(tid)]
      const card = adhocs.has(owned[0]?.project_id) && mapTodo(owned[0])
      if (card?.deliverable?.workspaceDir) {
        const dir = card.deliverable.workspaceDir
        const event = `临时任务目录已保留：${dir}`
        const entry = appendTodoTimeline(tid, event).timeline.at(-1)
        // The hard delete drops timeline_json. Keep the same notice in the receipt and detached journal.
        retained = { workspaceDir: dir, timeline: [entry] }
        appendWorkJournal({
          idempotencyKey: `${tid}:workspace_retained`, projectId: card.projectId, topicId: card.topicId,
          todoNumber: card.number, title: card.title, eventKind: 'workspace_retained', finalStatus: 'deleted', summary: event,
        })
      }
      for (const [t, spec] of Object.entries(TODO_CASCADE_SQL)) {
        if (spec.deleteWhere) owned.push(...db.prepare(`SELECT * FROM ${t} WHERE ${spec.col} = ? AND (${spec.deleteWhere})`).all(tid))
      }
      // #187 The card's run rows leave with the card row (ON DELETE CASCADE); they count as its text as before.
      owned.push(...db.prepare(`SELECT entry_json FROM ${RUN_LOG_TABLE} WHERE todo_id = ? AND entry_json IS NOT NULL`).all(tid))
      owned.push(...db.prepare('SELECT * FROM cards WHERE todo_id = ?').all(tid))
      const candidates = attachmentIdsIn(JSON.stringify(owned.filter(Boolean)))

      cascade.schedule_runs = Number(db.prepare('DELETE FROM schedule_runs WHERE schedule_id IN (SELECT id FROM schedules WHERE todo_id = ?)').run(tid).changes || 0)
      cascade.card_observations = Number(db.prepare('DELETE FROM card_observations WHERE card_id IN (SELECT id FROM cards WHERE todo_id = ?)').run(tid).changes || 0)
      cascade.cards = Number(db.prepare('DELETE FROM cards WHERE todo_id = ?').run(tid).changes || 0)
      db.prepare("UPDATE applied_settlements SET todo_id = '' WHERE todo_id = ?").run(tid)
      for (const [t, spec] of Object.entries(TODO_CASCADE_SQL)) {
        cascade[t] = spec.deleteWhere
          ? Number(db.prepare(`DELETE FROM ${t} WHERE ${spec.col} = ? AND (${spec.deleteWhere})`).run(tid).changes || 0)
          : 0
        if (spec.detachWhere) {
          detached[t] = Number(db.prepare(`UPDATE ${t} SET ${spec.col} = '' WHERE ${spec.col} = ? AND (${spec.detachWhere})`).run(tid).changes || 0)
        }
      }
      // Strip the deleted card from downstream todos' depends_on_json so no card is permanently deadlocked.
      for (const depRow of db.prepare("SELECT id, depends_on_json FROM todos WHERE depends_on_json LIKE ? ESCAPE '\\'").all(`%${escapeLike(tid)}%`)) {
        const list = safeParseJson(depRow.depends_on_json, [])
        if (Array.isArray(list) && list.includes(tid)) {
          db.prepare('UPDATE todos SET depends_on_json = ? WHERE id = ?').run(JSON.stringify(list.filter(x => x !== tid)), depRow.id)
        }
      }
      deleted = Number(db.prepare('DELETE FROM todos WHERE id = ?').run(tid).changes || 0) > 0
      if (deleted) db.prepare('DELETE FROM kv_state WHERE key = ?').run(runLogSeqKvKey(tid))

      cascade.attachments = 0
      for (const id of candidates) {
        const record = getAttachment(id)
        if (!record) continue
        if (isAttachmentReferenced(id)) { attachments.kept.push({ id, reason: 'still-referenced' }); continue }
        if (record.reuseCount > 0) { attachments.kept.push({ id, reason: 'reused' }); continue }
        cascade.attachments += Number(db.prepare('DELETE FROM attachments WHERE id = ?').run(id).changes || 0)
        doomedFiles.push(record)
      }
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
    for (const record of doomedFiles) {
      try {
        // The row is already gone; removeAttachment only validates and unlinks the file of this record.
        const res = removeAttachment({ db: { getAttachment: () => record, deleteAttachment: () => ({ deleted: true }) }, dataDir, id: record.id })
        attachments.removed.push({ id: record.id, fileDeleted: res.fileDeleted })
      } catch (err) {
        attachments.failed.push({ id: record.id, error: String(err?.message || err) })
      }
    }
    return { deleted, cascade, detached, attachments, ...retained }
  }

  /** Read-only: rows that still carry the card id, per table (all must be 0 after deleteTodoCascade). */
  function countTodoReferences(todoId) {
    const tid = String(todoId || '')
    const out = { todos: Number(db.prepare('SELECT COUNT(*) AS n FROM todos WHERE id = ?').get(tid)?.n || 0) }
    for (const [t, spec] of Object.entries(TODO_CASCADE_SQL)) {
      out[t] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${spec.col} = ?`).get(tid)?.n || 0)
    }
    return out
  }

  // Todo watches (single managing topic per card enforced by PRIMARY KEY(todo_id))
  function getTodoWatch(todoId) {
    return mapWatch(db.prepare('SELECT * FROM todo_watches WHERE todo_id = ?').get(String(todoId || '')))
  }

  function listTodoWatches(topicId = '', { accountId, activeOnly = false } = {}) {
    const activeGuard = activeOnly
      ? "EXISTS (SELECT 1 FROM todos d WHERE d.id = todo_watches.todo_id AND d.phase NOT IN ('done', 'closed'))"
      : ''
    if (topicId) {
      const where = activeGuard ? `WHERE topic_id = ? AND ${activeGuard}` : 'WHERE topic_id = ?'
      return db.prepare(`SELECT * FROM todo_watches ${where} ORDER BY updated_at DESC`).all(String(topicId)).map(mapWatch)
    }
    const own = accountFilter(accountId, { topic: 'topic_id' })
    const clauses = [own?.sql, activeGuard].filter(Boolean)
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return db.prepare(`SELECT * FROM todo_watches ${where} ORDER BY updated_at DESC`).all(...(own?.params || [])).map(mapWatch)
  }

  // #612 Clean up watches whose card is gone or already terminal (done / closed) with no unsettled wake pending delivery.
  function pruneTerminalTodoWatchForTodo(todoId) {
    const tid = String(todoId || '').trim()
    if (!tid) return 0
    const res = db.prepare(`
      DELETE FROM todo_watches
      WHERE todo_id = ?
        AND (
          NOT EXISTS (SELECT 1 FROM todos d WHERE d.id = todo_watches.todo_id)
          OR (
            EXISTS (SELECT 1 FROM todos d WHERE d.id = todo_watches.todo_id AND d.phase IN ('done', 'closed'))
            AND NOT EXISTS (
              SELECT 1 FROM wake_log w
              WHERE w.todo_id = todo_watches.todo_id AND w.status IN ('pending', 'delivered')
            )
          )
        )
    `).run(tid)
    return Number(res.changes || 0)
  }

  function pruneTerminalTodoWatches() {
    const res = db.prepare(`
      DELETE FROM todo_watches
      WHERE NOT EXISTS (SELECT 1 FROM todos d WHERE d.id = todo_watches.todo_id)
         OR (
           EXISTS (SELECT 1 FROM todos d WHERE d.id = todo_watches.todo_id AND d.phase IN ('done', 'closed'))
           AND NOT EXISTS (
             SELECT 1 FROM wake_log w
             WHERE w.todo_id = todo_watches.todo_id AND w.status IN ('pending', 'delivered')
           )
         )
    `).run()
    return Number(res.changes || 0)
  }

  // #612 Active (non-terminal) kernel session IDs protected from kernel.sqlite messages compaction:
  // all build/review sessions of non-terminal todos + all chief/executor sessions of non-archived topics.
  function listActiveSessionIds() {
    const ids = new Set()
    for (const row of iterateRows(db.prepare("SELECT session_id, review_session_id FROM todos WHERE phase NOT IN ('done', 'closed')"))) {
      if (row.session_id) ids.add(String(row.session_id))
      if (row.review_session_id) ids.add(String(row.review_session_id))
    }
    for (const row of iterateRows(db.prepare('SELECT session_id, executor_sessions_json FROM topics WHERE archived = 0'))) {
      if (row.session_id) ids.add(String(row.session_id))
      const execMap = safeParseJson(row.executor_sessions_json, null)
      if (execMap && typeof execMap === 'object') {
        for (const sid of Object.values(execMap)) {
          if (sid) ids.add(String(sid))
        }
      }
    }
    return [...ids]
  }

  // #612 Positive terminal session evidence in infinite-code.sqlite: build/review sessions of done/closed todos
  // and chief/executor sessions of archived topics, excluding any ID still referenced by an active todo or live topic.
  // Standalone/custom sessions without terminal evidence are never included here (fail-closed default keep).
  function listTerminalSessionIds() {
    const active = new Set(listActiveSessionIds())
    const terminal = new Set()
    for (const row of iterateRows(db.prepare("SELECT session_id, review_session_id FROM todos WHERE phase IN ('done', 'closed')"))) {
      if (row.session_id && !active.has(String(row.session_id))) terminal.add(String(row.session_id))
      if (row.review_session_id && !active.has(String(row.review_session_id))) terminal.add(String(row.review_session_id))
    }
    for (const row of iterateRows(db.prepare('SELECT session_id, executor_sessions_json FROM topics WHERE archived = 1'))) {
      if (row.session_id && !active.has(String(row.session_id))) terminal.add(String(row.session_id))
      const execMap = safeParseJson(row.executor_sessions_json, null)
      if (execMap && typeof execMap === 'object') {
        for (const sid of Object.values(execMap)) {
          if (sid && !active.has(String(sid))) terminal.add(String(sid))
        }
      }
    }
    return [...terminal]
  }

  function setTodoWatch({ todoId, topicId, reason = '', takeOver = false }) {
    const tid = String(todoId || '').trim()
    const topId = String(topicId || '').trim()
    if (!tid || !topId) throw new Error('todoId 和 topicId 均为必填')
    const existing = getTodoWatch(tid)
    if (existing && existing.topicId !== topId && !takeOver) {
      throw new Error(`任务卡 ${tid} 已由话题 ${existing.topicId} 绑定管理；如需接管请传 takeOver=true`)
    }
    const t = nowMs()
    db.prepare(`
      INSERT INTO todo_watches (todo_id, topic_id, reason, created_at, updated_at)
      VALUES (?,?,?,?,?)
      ON CONFLICT(todo_id) DO UPDATE SET topic_id = excluded.topic_id, reason = excluded.reason, updated_at = excluded.updated_at
    `).run(tid, topId, clampText(String(reason || ''), 300), t, t)
    return getTodoWatch(tid)
  }

  function removeTodoWatch(todoId) {
    const res = db.prepare('DELETE FROM todo_watches WHERE todo_id = ?').run(String(todoId || ''))
    return { deleted: Number(res.changes || 0) > 0 }
  }

  // Todo build queue
  function enqueueTodoBuild({ todoId, projectId, priority = 0, configId = '', withPlan = false, fresh = false,
    status = 'queued', dispatchId = '', startNotes = null }) {
    const id = genId('tdq')
    const t = nowMs()
    const notes = startNotes ?? getTodoQueueItem(todoId)?.startNotes ?? []
    db.prepare(`
      INSERT INTO todo_queue (id, todo_id, project_id, priority, config_id, with_plan, fresh, status, created_at, dispatch_id, start_notes_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(todo_id) DO UPDATE SET
        priority = CASE WHEN excluded.status = 'preparing' THEN todo_queue.priority ELSE excluded.priority END,
        config_id = excluded.config_id,
        with_plan = excluded.with_plan,
        fresh = excluded.fresh,
        status = excluded.status,
        dispatch_id = excluded.dispatch_id,
        start_notes_json = excluded.start_notes_json,
        created_at = CASE WHEN excluded.status = 'preparing' OR todo_queue.status = 'preparing' THEN todo_queue.created_at ELSE excluded.created_at END,
        reason = '',
        resume_json = ''
    `).run(id, String(todoId), String(projectId || ''), Number(priority || 0), String(configId || ''), withPlan ? 1 : 0, fresh ? 1 : 0,
      status, t, dispatchId, JSON.stringify(notes))
    return mapTodoQueueItem(db.prepare('SELECT * FROM todo_queue WHERE todo_id = ?').get(String(todoId)))
  }

  function getTodoQueueItem(todoId) {
    return mapTodoQueueItem(db.prepare('SELECT * FROM todo_queue WHERE todo_id = ?').get(String(todoId || ''))) || null
  }

  // #53: one queue row has one meaning, decided by resume_json: set = resume row (replay in the card's session),
  // empty = start row (startBuild with its fresh / with_plan / config_id). enqueueTodoBuild turns any row into a
  // start row; this function only writes resume rows and refuses to overwrite a start row (its fresh / plan intent
  // would be lost). Appending to an existing resume row keeps its place in line: created_at untouched, priority
  // raised to at least the resume level.
  function upsertTodoQueueResume({ todoId, projectId, priority = 0, reason = '', resume = null }) {
    const existing = getTodoQueueItem(todoId)
    if (existing && !existing.resume) {
      const err = new Error(`任务卡 ${todoId} 已作为新建启动排队（fresh=${existing.fresh ? 1 : 0}, withPlan=${existing.withPlan ? 1 : 0}），不能改写为续跑`)
      err.code = 'QUEUE_ROW_CONFLICT'
      throw err
    }
    if (!resume || !resume.prompt) throw new Error('upsertTodoQueueResume: resume.prompt is required')
    const t = nowMs()
    db.prepare(`
      INSERT INTO todo_queue (id, todo_id, project_id, priority, status, reason, resume_json, created_at, dispatch_id)
      VALUES (?,?,?,?,'queued',?,?,?,?)
      ON CONFLICT(todo_id) DO UPDATE SET
        priority = MAX(todo_queue.priority, excluded.priority),
        created_at = todo_queue.created_at,
        reason = excluded.reason,
        resume_json = excluded.resume_json,
        dispatch_id = excluded.dispatch_id,
        status = 'queued'
    `).run(genId('tdq'), String(todoId), String(projectId || ''), Number(priority || 0), clampText(String(reason || ''), 300),
      JSON.stringify(resume), t, resume.queuedDuringDispatchId || '')
    return getTodoQueueItem(todoId)
  }

  // #53: a later instruction for a card waiting as a start row; the row stays a start row.
  function appendTodoQueueStartNote(todoId, text, { dispatchId, reworkId } = {}) {
    const existing = getTodoQueueItem(todoId)
    if (!existing || existing.resume) return null
    if (dispatchId && existing.dispatchId !== dispatchId) throw new Error('任务派发已变更，请重新发送指令')
    const notes = [...existing.startNotes, String(text || '')]
    // Rework hands a held row to the next dispatch in the same write as its instruction.
    const release = existing.status === 'held' && reworkId
    db.prepare(`UPDATE todo_queue SET start_notes_json = ?, status = ?, dispatch_id = ?
      WHERE todo_id = ? AND resume_json = '' AND dispatch_id = ?`).run(
      JSON.stringify(notes), release ? 'queued' : existing.status, release || existing.dispatchId, String(todoId), existing.dispatchId)
    return getTodoQueueItem(todoId)
  }

  function listTodoQueue(status = 'queued', { accountId } = {}) {
    const own = accountFilter(accountId, { project: 'project_id' })
    return db.prepare(`SELECT * FROM todo_queue WHERE status = ? ${own ? `AND ${own.sql}` : ''} ORDER BY priority DESC, created_at ASC`)
      .all(status, ...(own?.params || [])).map(mapTodoQueueItem)
  }

  function shiftTodoQueue() {
    const row = db.prepare(`SELECT * FROM todo_queue WHERE status = 'queued' ORDER BY priority DESC, created_at ASC LIMIT 1`).get()
    if (!row) return null
    db.prepare('DELETE FROM todo_queue WHERE id = ?').run(row.id)
    return mapTodoQueueItem(row)
  }

  function removeTodoFromQueue(todoId) {
    db.prepare('DELETE FROM todo_queue WHERE todo_id = ?').run(String(todoId || ''))
  }

  // Documents
  ensureColumn(db, 'topics', 'known_documents_json', "TEXT NOT NULL DEFAULT ''")

  function countDocuments() {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM documents').get()?.n || 0)
  }

  // Keep the host's read scope separate from caller-supplied filters, including in COUNT and LIMIT.
  db.function('document_visible', { deterministic: true }, (id, projectId, topicId, todoId, kind, role, pid, tid, cid) =>
    Number(documentInReadScope({ id, projectId, topicId, todoId, kind },
      { role, projectId: pid, topicId: tid, todoId: cid }, { adhocProjectId: adhocProjectId(pid) })))
  db.function('document_lower', { deterministic: true }, text => text.toLowerCase())
  const visibleDocument = 'document_visible(id, project_id, topic_id, todo_id, kind, ?, ?, ?, ?)'
  const documentScopeArgs = scope => [scope.role || '', scope.projectId || '', scope.topicId || '', scope.todoId || '']

  const documentFields = 'id, project_id, topic_id, todo_id, title, kind, created_at, updated_at'
  // One character beyond the index's 600-character Markdown window preserves clipping diagnostics.
  const documentPreview = `${documentFields}, substr(content, 1, 601) AS head, length(content) AS char_count`

  function projectDocument({ content, ...doc }, charCount = countReplyChars(content)) {
    return { ...doc, length: charCount, charCount, summary: summarizeDocumentContent(content) }
  }

  // Keep scope, count, ranking and later ID lookups on the same snapshot even with another
  // SQLite connection writing. A read-only savepoint nests without requesting a write lock.
  function readDocuments(read) {
    db.exec('SAVEPOINT read_documents')
    try { return read() } finally { db.exec('RELEASE read_documents') }
  }

  function documentsById(ids) {
    if (!ids.length) return new Map()
    const rows = db.prepare(`SELECT ${documentFields}, content, meta_json FROM documents WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids))
    return new Map(rows.map(row => [row.id, mapDocument(row)]))
  }

  const DOCUMENT_OWNER = { own: 'account_id', project: 'project_id', topic: 'topic_id', todo: 'todo_id' }
  function listDocumentsPage(filters, readScope) {
    return readDocuments(() => readDocumentPage(filters, readScope))
  }

  function readDocumentPage({
    projectId = '', topicId = '', todoId = '', kind = '', query = '', ranking, sort, matchKind = false,
    limit = 20, offset = 0, page, includeContent = false, accountId,
  } = {}, readScope) {
    const clauses = []
    const params = []
    if (readScope) {
      clauses.push(visibleDocument)
      params.push(...documentScopeArgs(readScope))
    }
    onlyAccount(clauses, params, accountId, DOCUMENT_OWNER)
    if (kind) { clauses.push('kind = ?'); params.push(String(kind)) }
    if (projectId) { clauses.push('project_id = ?'); params.push(String(projectId)) }
    if (topicId) { clauses.push('topic_id = ?'); params.push(String(topicId)) }
    if (todoId) { clauses.push('todo_id = ?'); params.push(String(todoId)) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const count = () => db.prepare(`SELECT count(*) AS n FROM documents ${where}`).get(...params).n
    const q = String(query || '').trim()
    const order = `ORDER BY updated_at ${sort === 'updated-asc' ? 'ASC' : 'DESC'}, created_at DESC, id ASC`
    const lim = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(1000, Number(limit)) : 0
    const start = lim && Number.isSafeInteger(Number(offset)) ? Math.max(0, Number(offset)) : 0
    const numbered = lim && Number.isSafeInteger(Number(page)) && Number(page) > 0
    const requested = numbered ? Math.min(Number.MAX_SAFE_INTEGER, (Number(page) - 1) * lim) : start
    // Clamp numbered pages after deletions. An explicit offset beyond the end returns no rows.
    const offsetFor = total => numbered ? Math.min(requested, Math.max(0, Math.ceil(total / lim) - 1) * lim) : start
    const result = (documents, total) => ({
      documents, total, limit: lim, offset: offsetFor(total), documentCount: numbered && q ? count() : total,
    })
    if (q && ranking !== 'literal') {
      // #293 needs complete, *visible* fields for token frequencies. Never materialize the corpus.
      const source = db.prepare(`SELECT ${documentFields}, content FROM documents ${where} ${order}`)
      function* candidates() {
        for (const row of iterateRows(source, ...params)) yield mapDocument(row)
      }
      const { rows, total } = queryKnowledge(candidates(), {
        type: 'document', query: q, ranking, getTodoNumber, limit: lim, offsetFor, loadMatches: documentsById,
      })
      return result(includeContent ? rows : rows.map(doc => projectDocument(doc)), total)
    }

    const fields = includeContent ? `${documentFields}, content` : documentPreview
    const mapRow = row => {
      if (includeContent) return mapDocument(row)
      const doc = projectDocument(mapDocument({ ...row, content: row.head }), row.char_count)
      if (row.position > 0) doc.snippet = (row.position > 29 ? '…' : '') + summarizeDocumentContent(row.hit)
      return doc
    }
    const window = lim ? ' LIMIT ? OFFSET ?' : ''
    if (!q) {
      const total = count()
      const sql = `SELECT ${fields}, meta_json FROM documents ${where} ${order}${window}`
      const rows = db.prepare(sql).all(...params, ...(lim ? [lim, offsetFor(total)] : []))
      return result(rows.map(mapRow), total)
    }

    // LIKE folds ASCII. Preserve the UI's Unicode case folding and literal %, _ and backslashes.
    const nonAscii = q.replace(/[\x00-\x7f]/g, '')
    const unicode = matchKind && nonAscii.toLowerCase() !== nonAscii.toUpperCase()
    const lower = unicode ? 'document_lower' : 'lower'
    const needle = unicode ? q.toLowerCase() : q.replace(/[A-Z]/g, c => c.toLowerCase())
    const pattern = `%${escapeLike(q)}%`
    const like = !unicode && Buffer.byteLength(pattern) < 50_000
    const columns = matchKind ? ['title', 'content', 'kind'] : ['title', 'content']
    const predicate = columns.map(col => like ? `${col} LIKE ? ESCAPE '\\'` : `instr(${lower}(${col}), ?)`).join(' OR ')
    const matches = `FROM documents ${where} ${where ? 'AND' : 'WHERE'} (${predicate})`
    const args = [...params, ...columns.map(() => like ? pattern : needle)]
    // Count and select IDs in one pass. Only the requested page needs excerpts or metadata.
    const hits = db.prepare(`SELECT id, count(*) OVER () AS total ${matches} ${order}${window}`)
    const read = off => hits.all(...args, ...(lim ? [lim, off] : []))
    let pageHits = read(requested)
    const total = pageHits[0]?.total ?? (requested ? db.prepare(`SELECT count(*) AS n ${matches}`).get(...args).n : 0)
    if (total && offsetFor(total) !== requested) pageHits = read(offsetFor(total))
    if (!pageHits.length) return result([], total)
    const hit = `instr(${lower}(content), ?)`
    const snippet = matchKind ? `, ${hit} AS position, substr(content, max(1, ${hit} - 28), 76) AS hit` : ''
    const sql = `SELECT ${fields}, meta_json${snippet} FROM documents WHERE id IN (SELECT value FROM json_each(?)) ${order}`
    const rows = db.prepare(sql).all(...(matchKind ? [needle, needle] : []), JSON.stringify(pageHits.map(row => row.id)))
    return result(rows.map(mapRow), total)
  }

  // Internal callers such as delivery evidence need all rows for a specific card.
  function listDocuments(filters = {}, readScope) {
    return listDocumentsPage({ limit: 0, ...filters }, readScope).documents
  }

  // The artifact center groups all topics next to their file manifests. It needs no body or summary.
  function listArtifactDocuments(readScope, { accountId } = {}) {
    const scope = readScope ? ` AND ${visibleDocument}` : ''
    const own = accountFilter(accountId, DOCUMENT_OWNER)
    return db.prepare(`SELECT ${documentFields} FROM documents WHERE kind = 'artifact'${scope} ${own ? `AND ${own.sql}` : ''}
      ORDER BY updated_at DESC, created_at DESC, id ASC`)
      .all(...(readScope ? documentScopeArgs(readScope) : []), ...(own?.params || []))
      .map(mapDocument)
  }

  function selectDocumentIndex(options) {
    return readDocuments(() => readDocumentIndex(options))
  }

  function readDocumentIndex({
    projectId = '', topicId = '', todoId = '', chief = false, executor = false, budget = null, env = process.env,
    canRead, onEntry,
  } = {}) {
    const pid = String(projectId || '').trim()
    const tid = String(topicId || '').trim()
    const cid = String(todoId || '').trim()
    const preview = row => ({ ...mapDocument(row), content: row.head, charCount: row.char_count })
    let rows = []
    if (executor) {
      if (tid) {
        rows = db.prepare(`SELECT ${documentPreview} FROM documents WHERE project_id = '' AND todo_id = '' AND topic_id = ? AND kind = 'artifact' ORDER BY updated_at DESC, id ASC`)
          .all(tid).map(preview)
      }
    } else if (chief) {
      // #578 Loose documents belong to the account that wrote them.
      const parts = ["(project_id = '' AND topic_id = '' AND todo_id = '' AND account_id = ?)"]
      const params = [accounts.ownerOf({ projectId: pid, topicId: tid })]
      if (pid) { parts.push('project_id = ?'); params.push(pid) }
      if (tid) { parts.push("(project_id = '' AND topic_id = ?)"); params.push(tid) }
      if (cid) { parts.push("(project_id = '' AND todo_id = ?)"); params.push(cid) }
      rows = db.prepare(`SELECT ${documentPreview} FROM documents WHERE ${parts.join(' OR ')} ORDER BY updated_at DESC, id ASC`)
        .all(...params).map(preview)
    } else if (pid || cid) {
      const parts = []
      const params = []
      if (pid) { parts.push('project_id = ?'); params.push(pid) }
      if (cid) { parts.push("(project_id = '' AND todo_id = ?)"); params.push(cid) }
      rows = db.prepare(`SELECT ${documentPreview} FROM documents WHERE ${parts.join(' OR ')} ORDER BY updated_at DESC, id ASC`)
        .all(...params).map(preview)
    }
    if (canRead) rows = rows.filter(canRead)
    if (!chief && adhocs.has(pid)) {
      const scope = { role: 'card', projectId: pid, topicId: tid, todoId: cid }
      rows = rows.filter(doc => documentInReadScope(doc, scope, { adhocProjectId: pid }))
    }
    const index = buildDocumentIndex(rows, { projectId: pid, topicId: tid, todoId: cid, chief, executor, budget, env, onEntry })
    // Only the budget winners need full text for known-item fingerprints and delta notices.
    const full = documentsById(index.stats.injectedIds)
    index.documents = index.stats.injectedIds.map(id => full.get(id))
    return index
  }

  function getDocument(id, readScope) {
    const sql = 'SELECT * FROM documents WHERE id = ?' + (readScope ? ` AND ${visibleDocument}` : '')
    return mapDocument(db.prepare(sql).get(String(id || ''), ...(readScope ? documentScopeArgs(readScope) : [])))
  }

  function getLatestTodoReport(todoId, titleSuffix) {
    return mapDocument(db.prepare(`
      SELECT * FROM documents
      WHERE todo_id = ? AND kind = 'report' AND title LIKE ? ESCAPE '\\'
      ORDER BY updated_at DESC, rowid DESC LIMIT 1
    `).get(todoId, `%${escapeLike(titleSuffix)}`))
  }

  function saveDocument(input = {}) {
    const existing = input.id ? getDocument(input.id) : null
    const id = existing ? existing.id : String(input.id || genId('doc')).trim()
    const title = clampText(String(input.title ?? existing?.title ?? '未命名文档').trim() || '未命名文档', MAX_TITLE_CHARS)
    const content = clampText(String(input.content ?? existing?.content ?? ''), MAX_DOCUMENT_CONTENT_CHARS)
    // updatedAt doubles as the catalog version, including consecutive saves in one millisecond.
    const t = Math.max(nowMs(), (existing?.updatedAt || 0) + 1)
    if (existing) {
      db.prepare(`
        UPDATE documents SET project_id = ?, topic_id = ?, todo_id = ?, title = ?, kind = ?, content = ?, meta_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        String(input.projectId ?? existing.projectId),
        String(input.topicId ?? existing.topicId),
        String(input.todoId ?? existing.todoId),
        title,
        String(input.kind ?? existing.kind),
        content,
        JSON.stringify(input.meta ?? existing.meta ?? {}),
        t, id,
      )
    } else {
      db.prepare(`
        INSERT INTO documents (id, project_id, topic_id, todo_id, title, kind, content, meta_json, created_at, updated_at, account_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        id,
        String(input.projectId || ''),
        String(input.topicId || ''),
        String(input.todoId || ''),
        title,
        String(input.kind || 'note'),
        content,
        JSON.stringify(input.meta || {}),
        t, t, String(input.accountId ?? accounts.ownerOf(input)),
      )
    }
    return getDocument(id)
  }

  function deleteDocument(id) {
    const res = db.prepare('DELETE FROM documents WHERE id = ?').run(String(id || ''))
    return { deleted: Number(res.changes || 0) > 0 }
  }

  // Schedules
  // #61: target (card | topic), retry policy, outcome tracking and the schedule_runs audit trail. Idempotent:
  // ensureColumn only adds missing columns with defaults (old rows read back as card / no retry), so a binary
  // without #61 still runs the same rows. todo_id stays NOT NULL; a topic target stores '' there and its id in
  // topic_id (no table rebuild, nothing to migrate back).
  const SCHEDULE_COLUMNS = Object.freeze([
    ['target', "TEXT NOT NULL DEFAULT 'card'"],
    ['topic_id', "TEXT NOT NULL DEFAULT ''"],
    ['retry_after', "TEXT NOT NULL DEFAULT ''"],
    ['fail_limit', 'INTEGER NOT NULL DEFAULT 3'],
    ['fail_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['probe_checks', 'INTEGER NOT NULL DEFAULT 0'],
    ['retry_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['check_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_wake_id', "TEXT NOT NULL DEFAULT ''"],
    ['last_error', "TEXT NOT NULL DEFAULT ''"],
    ['last_error_code', "TEXT NOT NULL DEFAULT ''"],
    ['last_remedy', "TEXT NOT NULL DEFAULT ''"],
    ['disabled_reason', "TEXT NOT NULL DEFAULT ''"],
    ['revision', 'INTEGER NOT NULL DEFAULT 0'],
  ])
  function ensureScheduleSchema() {
    for (const [col, def] of SCHEDULE_COLUMNS) ensureColumn(db, 'schedules', col, def)
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_schedules_retry ON schedules(enabled, retry_at);
      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT 'card',
        target_id TEXT NOT NULL DEFAULT '',
        at INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'trigger',
        result TEXT NOT NULL DEFAULT '',
        quota_backoff INTEGER NOT NULL DEFAULT 0,
        error_code TEXT NOT NULL DEFAULT '',
        remedy TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched ON schedule_runs(schedule_id, at DESC);
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_at ON schedule_runs(at DESC);
    `)
    ensureColumn(db, 'schedule_runs', 'wake_id', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(db, 'schedule_runs', 'run_id', "TEXT NOT NULL DEFAULT ''")
    // launchTopicTurn sets active_run_id before marking each carried wake delivered, including
    // coalesced queue entries, resends and model switches. Capture that exact association here.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_wake ON schedule_runs(wake_id) WHERE wake_id <> '';
      CREATE TEMP TRIGGER IF NOT EXISTS schedule_wake_carrier AFTER UPDATE OF status ON main.wake_log
      WHEN NEW.trigger = 'schedule' AND NEW.status = 'delivered' AND OLD.status = 'pending'
      BEGIN
        UPDATE schedule_runs SET run_id = (SELECT active_run_id FROM topics WHERE id = NEW.topic_id),
          result = CASE WHEN result = 'pending' THEN 'delivered' ELSE result END
        WHERE wake_id <> '' AND wake_id = NEW.id AND target_id = NEW.topic_id
          AND EXISTS (SELECT 1 FROM topics WHERE id = NEW.topic_id AND active_run_id <> '');
      END;
    `)
  }
  ensureScheduleSchema()

  const mapScheduleRun = row => row && ({
    id: row.id,
    scheduleId: row.schedule_id,
    target: row.target,
    targetId: row.target_id || '',
    at: Number(row.at || 0),
    kind: row.kind,
    result: row.result || '',
    quotaBackoff: Boolean(row.quota_backoff),
    errorCode: row.error_code || '',
    remedy: row.remedy || '',
    detail: row.detail || '',
  })

  function listScheduleRuns({ scheduleId = '', limit = 20 } = {}) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 20))
    const rows = scheduleId
      ? db.prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY at DESC, rowid DESC LIMIT ?').all(String(scheduleId), lim)
      : db.prepare('SELECT * FROM schedule_runs ORDER BY at DESC, rowid DESC LIMIT ?').all(lim)
    return rows.map(mapScheduleRun)
  }

  // One audit row per trigger / retry / probe / outcome / sweep; each schedule keeps its newest 50.
  function appendScheduleRun({ scheduleId, target = 'card', targetId = '', wakeId = '', at = 0, kind = 'trigger', result = '', quotaBackoff = false, errorCode = '', remedy = '', detail = '' }) {
    const id = genId('schrun')
    db.prepare(`
      INSERT INTO schedule_runs (id, schedule_id, target, target_id, wake_id, at, kind, result, quota_backoff, error_code, remedy, detail)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, String(scheduleId), String(target), String(targetId || ''), wakeId, Number(at) > 0 ? Number(at) : nowMs(), String(kind), String(result || ''), quotaBackoff ? 1 : 0, String(errorCode || ''), clampText(String(remedy || ''), 200), clampText(String(detail || ''), 600))
    db.prepare(`
      DELETE FROM schedule_runs WHERE schedule_id = ? AND id NOT IN (
        SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY at DESC, rowid DESC LIMIT 50
      )
    `).run(String(scheduleId), String(scheduleId))
    // Rows of deleted schedules stay as history but the whole trail is capped.
    db.prepare('DELETE FROM schedule_runs WHERE id NOT IN (SELECT id FROM schedule_runs ORDER BY at DESC, rowid DESC LIMIT 2000)').run()
    return mapScheduleRun(db.prepare('SELECT * FROM schedule_runs WHERE id = ?').get(id))
  }

  function finishScheduleRun(id, { result, quotaBackoff, errorCode, remedy, detail }) {
    db.prepare(`UPDATE schedule_runs SET result = ?, quota_backoff = ?, error_code = ?, remedy = ?, detail = ?
      WHERE id = ? AND result = 'pending'`).run(result, quotaBackoff ? 1 : 0, errorCode, clampText(remedy, 200), clampText(detail, 600), id)
  }

  // Unlike manual clicks, a due slot cannot be reused even after the open-key index releases it.
  function getScheduleWake(topicId, wakeKey) {
    return mapWakeRow(db.prepare(`SELECT * FROM wake_log WHERE trigger = 'schedule' AND topic_id = ?
      AND wake_key <> '' AND wake_key = ? ORDER BY rowid DESC LIMIT 1`).get(topicId, wakeKey))
  }

  // The ledger's resend can carry an abandoned turn whose original user message is already visible.
  // Return that message (also for a member of a coalesced turn), so the new run references the same id.
  function findScheduleWakeMessage(topicId, { wakeId, wakeKey }) {
    const wake = getWakeLog(wakeId)
    if (!wake || wake.topicId !== topicId || wake.wakeKey !== wakeKey || wake.attempts < 2) return null
    return mapTopicMessage(db.prepare(`SELECT * FROM topic_messages
      WHERE topic_id = ? AND role = 'user' AND json_valid(meta_json)
        AND json_extract(meta_json, '$.automatedWake') = 1
        AND (json_extract(meta_json, '$.wakeId') = ? OR ? IN (SELECT value FROM json_each(meta_json, '$.wakeIds')))
      ORDER BY seq DESC LIMIT 1`).get(topicId, wakeId, wakeId))
  }

  function scheduleWakeFailure(sch) {
    const carrier = db.prepare(`SELECT run_id FROM schedule_runs
      WHERE schedule_id = ? AND target_id = ? AND wake_id = ? AND run_id <> ''`).get(sch.id, sch.topicId, sch.lastWakeId)
    if (!carrier) return null
    const receipt = getAppliedSettlement(carrier.run_id)
    if (receipt?.topicId !== sch.topicId || receipt.terminalKind !== 'failed' || !receipt.result.messageId) return null
    const msg = mapTopicMessage(db.prepare('SELECT * FROM topic_messages WHERE id = ? AND topic_id = ?')
      .get(receipt.result.messageId, sch.topicId))
    if (msg?.meta.kind !== 'run_failed' || msg.meta.runId !== carrier.run_id || msg.meta.role === 'executor') return null
    return { code: msg.meta.errorCode, error: msg.meta.error || msg.content }
  }

  // Before the general boot requeue, distinguish a run abandoned *before* dispatch (safe to
  // resend) from an interrupted engine call. Committed terminals belong to outbox replay.
  function reconcileScheduleWakes() {
    const open = db.prepare(`SELECT r.id, r.wake_id, r.run_id, r.target_id FROM schedule_runs r
      JOIN wake_log w ON w.id = r.wake_id AND w.topic_id = r.target_id
      WHERE r.wake_id <> '' AND r.run_id <> '' AND w.status IN ('pending', 'delivered')`).all()
    const file = join(dataDir, BACKUP_DATABASES[0])
    if (!open.length || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return
    const kernel = new DatabaseSync(file, { readOnly: true })
    try {
      const interrupted = kernel.prepare(`SELECT settlement_meta_json FROM runs WHERE id = ? AND topic_id = ?
        AND status = 'interrupted' AND NOT EXISTS (SELECT 1 FROM settlement_outbox WHERE run_id = runs.id)`)
      for (const row of open) {
        const run = interrupted.get(row.run_id, row.target_id)
        const ids = run && safeParseJson(run.settlement_meta_json, {})?.wakeIds
        if (!Array.isArray(ids) || !ids.includes(row.wake_id)) continue
        withTransaction('schedule_interrupted', () => {
          if (!updateWakeLog(row.wake_id, { status: 'dropped' }, { from: ['pending', 'delivered'] })) return
          db.prepare("UPDATE schedule_runs SET result = 'interrupted', detail = ? WHERE id = ?")
            .run('承载唤醒的回合运行中断，执行结果未知，未重复派发', row.id)
        })
      }
    } finally {
      kernel.close()
    }
  }

  // Target name / liveness ride along (LEFT JOIN, no extra round trips) plus the newest runs of each schedule.
  function listSchedules({ projectId = '', todoId = '', topicId = '', target = '', enabled = null, pendingCheck = false, withRuns = true, accountId } = {}) {
    const clauses = []
    const params = []
    if (projectId) { clauses.push('s.project_id = ?'); params.push(String(projectId)) }
    if (todoId) { clauses.push('s.todo_id = ?'); params.push(String(todoId)) }
    if (topicId) { clauses.push('s.topic_id = ?'); params.push(String(topicId)) }
    if (target) { clauses.push('s.target = ?'); params.push(String(target)) }
    if (enabled !== null && enabled !== undefined) { clauses.push('s.enabled = ?'); params.push(enabled ? 1 : 0) }
    if (pendingCheck) clauses.push('s.check_at > 0')
    onlyAccount(clauses, params, accountId, { project: 's.project_id', topic: 's.topic_id', todo: 's.todo_id' })
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = db.prepare(`
      SELECT s.*, tp.title AS j_topic_title, tp.archived AS j_topic_archived, td.title AS j_todo_title, td.number AS j_todo_number
        , td.topic_id AS j_todo_topic_id, tdp.title AS j_todo_topic_title, tdp.archived AS j_todo_topic_archived
      FROM schedules s
      LEFT JOIN topics tp ON s.target = 'topic' AND tp.id = s.topic_id
      LEFT JOIN todos td ON s.target <> 'topic' AND td.id = s.todo_id
      LEFT JOIN topics tdp ON s.target <> 'topic' AND tdp.id = td.topic_id -- card rule → its managing topic
      ${where} ORDER BY s.created_at DESC
    `).all(...params)
    const runsStmt = withRuns ? db.prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY at DESC, rowid DESC LIMIT 5') : null
    return rows.map(row => {
      const sch = mapSchedule(row)
      const isTopic = sch.target === 'topic'
      sch.targetName = isTopic ? (row.j_topic_title || '') : (row.j_todo_title ? `#${row.j_todo_number} ${row.j_todo_title}` : '')
      sch.targetState = isTopic
        ? (row.j_topic_title == null ? 'missing' : (Number(row.j_topic_archived) ? 'archived' : 'ok'))
        : (row.j_todo_title == null ? 'missing' : 'ok')
      // Card rules: read-only view of the card's managing topic (tdp join above) so the UI
      // can warn when that topic is archived. targetState keeps meaning "the card itself"; nothing is auto-disabled.
      if (!isTopic) {
        sch.targetTopicId = String(row.j_todo_topic_id || '')
        sch.targetTopicName = row.j_todo_topic_title == null ? '' : String(row.j_todo_topic_title)
        sch.targetTopicArchived = row.j_todo_topic_title != null && Boolean(Number(row.j_todo_topic_archived))
      }
      if (runsStmt) sch.recentRuns = runsStmt.all(sch.id).map(mapScheduleRun)
      return sch
    })
  }

  function getSchedule(id) {
    return mapSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(String(id || '')))
  }

  function saveSchedule(input = {}) {
    const existing = input.id ? getSchedule(input.id) : null
    const id = existing ? existing.id : String(input.id || genId('sch')).trim()
    const t = nowMs()
    const pick = (key, fallback) => (input[key] !== undefined ? input[key] : fallback)
    const target = String(pick('target', existing?.target || 'card')) === 'topic' ? 'topic' : 'card'
    const extra = [
      target,
      String(pick('topicId', existing?.topicId || '')),
      String(pick('retryAfter', existing?.retryAfter || '')),
      Math.max(1, Number(pick('failLimit', existing?.failLimit ?? 3)) || 3),
      Math.max(0, Number(pick('failCount', existing?.failCount ?? 0)) || 0),
      Math.max(0, Number(pick('probeChecks', existing?.probeChecks ?? 0)) || 0),
      Number(pick('retryAt', existing?.retryAt ?? 0)) || 0,
      Number(pick('checkAt', existing?.checkAt ?? 0)) || 0,
      String(pick('lastWakeId', existing?.lastWakeId || '')),
      clampText(String(pick('lastError', existing?.lastError || '')), 600),
      String(pick('lastErrorCode', existing?.lastErrorCode || '')),
      clampText(String(pick('lastRemedy', existing?.lastRemedy || '')), 200),
      clampText(String(pick('disabledReason', existing?.disabledReason || '')), 300),
    ]
    if (existing) {
      db.prepare(`
        UPDATE schedules SET project_id = ?, todo_id = ?, frequency = ?, hour = ?, minute = ?, weekday = ?,
          run_at_iso = ?, timezone = ?, agent_id = ?, enabled = ?, note = ?, next_run_at = ?,
          last_run_at = ?, last_status = ?, updated_at = ?, revision = revision + 1,
          target = ?, topic_id = ?, retry_after = ?, fail_limit = ?, fail_count = ?, probe_checks = ?, retry_at = ?,
          check_at = ?, last_wake_id = ?, last_error = ?, last_error_code = ?, last_remedy = ?, disabled_reason = ?
        WHERE id = ?
      `).run(
        String(input.projectId ?? existing.projectId),
        String(input.todoId ?? existing.todoId),
        String(input.frequency ?? existing.frequency),
        Number(input.hour ?? existing.hour),
        Number(input.minute ?? existing.minute),
        Number(input.weekday ?? existing.weekday),
        String(input.runAtIso ?? existing.runAtIso),
        String(input.timezone ?? existing.timezone),
        String(input.agentId ?? existing.agentId),
        (input.enabled !== undefined ? input.enabled : existing.enabled) ? 1 : 0,
        String(input.note ?? existing.note),
        Number(input.nextRunAt ?? existing.nextRunAt),
        Number(input.lastRunAt ?? existing.lastRunAt),
        String(input.lastStatus ?? existing.lastStatus),
        t,
        ...extra,
        id,
      )
    } else {
      db.prepare(`
        INSERT INTO schedules (
          id, project_id, todo_id, frequency, hour, minute, weekday, run_at_iso, timezone,
          agent_id, enabled, note, next_run_at, last_run_at, last_status, created_at, updated_at,
          target, topic_id, retry_after, fail_limit, fail_count, probe_checks, retry_at,
          check_at, last_wake_id, last_error, last_error_code, last_remedy, disabled_reason
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        id,
        String(input.projectId || ''),
        String(input.todoId || ''),
        String(input.frequency || 'daily'),
        Number(input.hour ?? 9),
        Number(input.minute ?? 0),
        Number(input.weekday ?? 1),
        String(input.runAtIso || ''),
        String(input.timezone || 'Asia/Shanghai'),
        String(input.agentId || ''),
        input.enabled === false ? 0 : 1,
        String(input.note || ''),
        Number(input.nextRunAt || 0),
        Number(input.lastRunAt || 0),
        String(input.lastStatus || ''),
        t, t,
        ...extra,
      )
    }
    return getSchedule(id)
  }

  // Runner writes never insert or replace a rule. A revision also distinguishes edits within one millisecond.
  function updateScheduleState(expected, patch) {
    const next = { ...expected, ...patch }
    return mapSchedule(db.prepare(`
      UPDATE schedules SET enabled = ?, next_run_at = ?, last_run_at = ?, last_status = ?, fail_count = ?,
        probe_checks = ?, retry_at = ?, check_at = ?, last_wake_id = ?, last_error = ?, last_error_code = ?,
        last_remedy = ?, disabled_reason = ?, updated_at = ?, revision = revision + 1
      WHERE id = ? AND revision = ? AND enabled = ? AND target = ? AND topic_id = ? AND todo_id = ?
        AND next_run_at = ? AND retry_at = ? RETURNING *
    `).get(
      next.enabled ? 1 : 0, next.nextRunAt, next.lastRunAt, next.lastStatus, next.failCount,
      next.probeChecks, next.retryAt, next.checkAt, next.lastWakeId, clampText(next.lastError, 600), next.lastErrorCode,
      clampText(next.lastRemedy, 200), clampText(next.disabledReason, 300), nowMs(),
      expected.id, expected.revision, expected.enabled ? 1 : 0, expected.target, expected.topicId, expected.todoId,
      expected.nextRunAt, expected.retryAt,
    ))
  }

  function deleteSchedule(id) {
    const res = db.prepare('DELETE FROM schedules WHERE id = ?').run(String(id || ''))
    db.prepare('DELETE FROM schedule_runs WHERE schedule_id = ?').run(String(id || ''))
    return { deleted: Number(res.changes || 0) > 0 }
  }

  // Due = the regular slot came, or (#61) a quota retry is due.
  function listDueSchedules(atMs = nowMs()) {
    const at = Number(atMs)
    return db.prepare(`
      SELECT * FROM schedules WHERE enabled = 1 AND (
        (next_run_at > 0 AND next_run_at <= ?) OR (retry_at > 0 AND retry_at <= ?)
      ) ORDER BY CASE WHEN next_run_at > 0 AND next_run_at <= ? THEN next_run_at ELSE retry_at END ASC
    `).all(at, at, at).map(mapSchedule)
  }

  // Quota providers
  function listQuotaProviders() {
    return db.prepare('SELECT * FROM quota_providers ORDER BY created_at ASC').all().map(mapQuotaProvider)
  }

  function getQuotaProvider(id) {
    return mapQuotaProvider(db.prepare('SELECT * FROM quota_providers WHERE id = ?').get(String(id || '')))
  }

  function saveQuotaProvider(input = {}) {
    const existing = input.id ? getQuotaProvider(input.id) : null
    const id = existing ? existing.id : String(input.id || genId('qp')).trim()
    const t = nowMs()
    if (existing) {
      db.prepare(`
        UPDATE quota_providers SET provider = ?, label = ?, harness = ?, auth_mode = ?, credential_path = ?,
          api_key = ?, base_url = ?, enabled = ?, status_json = ?, last_checked_at = ?, updated_at = ?,
          config_version = hex(randomblob(16))
        WHERE id = ?
      `).run(
        String(input.provider ?? existing.provider),
        String(input.label ?? existing.label),
        String(input.harness ?? existing.harness),
        normalizeAuthMode(input.authMode ?? existing.authMode, 'native'),
        String(input.credentialPath ?? existing.credentialPath),
        String(input.apiKey ?? existing.apiKey),
        String(input.baseUrl ?? existing.baseUrl),
        (input.enabled !== undefined ? input.enabled : existing.enabled) ? 1 : 0,
        JSON.stringify(input.status ?? existing.status ?? {}),
        Number(input.lastCheckedAt ?? existing.lastCheckedAt),
        t, id,
      )
    } else {
      db.prepare(`
        INSERT INTO quota_providers (
          id, provider, label, harness, auth_mode, credential_path, api_key, base_url,
          enabled, status_json, last_checked_at, created_at, updated_at, config_version
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,hex(randomblob(16)))
      `).run(
        id,
        String(input.provider || 'custom'),
        String(input.label || input.provider || 'Provider'),
        String(input.harness || ''),
        normalizeAuthMode(input.authMode, 'native'),
        String(input.credentialPath || ''),
        String(input.apiKey || ''),
        String(input.baseUrl || ''),
        input.enabled === false ? 0 : 1,
        JSON.stringify(input.status || {}),
        Number(input.lastCheckedAt || 0),
        t, t,
      )
    }
    return getQuotaProvider(id)
  }

  // Serialize only the read/merge/write, never the network request. Configuration
  // saves rotate the version even for a same-millisecond delete and recreation.
  function saveQuotaProbeResultIfCurrent(snapshot, probe, merge) {
    const checkedAt = probe.checkedAt
    db.exec('BEGIN IMMEDIATE')
    try {
      let current = getQuotaProvider(snapshot.id)
      if (current && current.configVersion === snapshot.configVersion
        && Number.isFinite(checkedAt) && checkedAt > current.lastCheckedAt
        && checkedAt > Number(current.status?.checkedAt || 0)) {
        const status = merge(current.status, probe)
        current = mapQuotaProvider(db.prepare(`
          UPDATE quota_providers SET status_json = ?, last_checked_at = ?, updated_at = ?
          WHERE id = ? AND config_version = ? RETURNING *
        `).get(JSON.stringify(status), checkedAt, nowMs(), snapshot.id, snapshot.configVersion))
      }
      db.exec('COMMIT')
      return current
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  function deleteQuotaProvider(id) {
    const res = db.prepare('DELETE FROM quota_providers WHERE id = ?').run(String(id || ''))
    return { deleted: Number(res.changes || 0) > 0 }
  }

  // Usage records (#134: deduplicate by (session_id, run_id) when both are non-empty so repeated events never double-bill).
  db.exec("CREATE INDEX IF NOT EXISTS idx_usage_session_run ON usage_records(session_id, run_id) WHERE session_id <> '' AND run_id <> '';")

  function hasUsageForRun(sessionId, runId) {
    const sid = String(sessionId || '')
    const rid = String(runId || '')
    if (!sid || !rid) return false
    return Boolean(db.prepare('SELECT 1 FROM usage_records WHERE session_id = ? AND run_id = ? LIMIT 1').get(sid, rid))
  }

  function recordUsage(input = {}) {
    const sessionId = String(input.sessionId || '')
    const runId = String(input.runId || '')
    if (sessionId && runId) {
      const existing = db.prepare('SELECT * FROM usage_records WHERE session_id = ? AND run_id = ? LIMIT 1').get(sessionId, runId)
      if (existing) return mapUsage(existing)
    }
    const id = String(input.id || genId('usg')).trim()
    const inputTokens = Math.max(0, Number(input.inputTokens || 0))
    const outputTokens = Math.max(0, Number(input.outputTokens || 0))
    const cacheReadTokens = Math.max(0, Number(input.cacheReadTokens || 0))
    const cacheWriteTokens = Math.max(0, Number(input.cacheWriteTokens || 0))
    const totalTokens = Math.max(0, Number(input.totalTokens || (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens)))
    const recordedAt = Number(input.recordedAt || nowMs())
    db.prepare(`
      INSERT INTO usage_records (
        id, session_id, run_id, topic_id, todo_id, project_id, agent_id,
        harness, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        total_tokens, is_estimated, recorded_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id,
      sessionId,
      runId,
      String(input.topicId || ''),
      String(input.todoId || ''),
      String(input.projectId || ''),
      String(input.agentId || ''),
      String(input.harness || ''),
      String(input.provider || ''),
      String(input.model || ''),
      inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens,
      input.isEstimated ? 1 : 0,
      recordedAt,
    )
    return mapUsage(db.prepare('SELECT * FROM usage_records WHERE id = ?').get(id))
  }

  function listUsageRecords({ sinceMs = 0, limit = 500, accountId } = {}) {
    const unbounded = limit === null || limit === Infinity
    const clauses = sinceMs > 0 ? ['recorded_at >= ?'] : []
    const params = sinceMs > 0 ? [Number(sinceMs)] : []
    onlyAccount(clauses, params, accountId, { project: 'project_id', topic: 'topic_id' })
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return db.prepare(`SELECT * FROM usage_records ${where} ORDER BY recorded_at DESC ${unbounded ? '' : 'LIMIT ?'}`)
      .all(...params, ...(unbounded ? [] : [Number(limit) || 500])).map(mapUsage)
  }

  function summarizeUsage({ sinceMs = 0 } = {}) {
    const rows = listUsageRecords({ sinceMs, limit: null })
    const summary = {
      recordCount: rows.length,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      byHarness: {},
      byModel: {},
    }
    for (const r of rows) {
      summary.inputTokens += r.inputTokens
      summary.outputTokens += r.outputTokens
      summary.cacheReadTokens += r.cacheReadTokens
      summary.cacheWriteTokens += r.cacheWriteTokens
      summary.totalTokens += r.totalTokens
      const hKey = r.harness || 'unknown'
      summary.byHarness[hKey] = (summary.byHarness[hKey] || 0) + r.totalTokens
      const mKey = r.model || 'default'
      summary.byModel[mKey] = (summary.byModel[mKey] || 0) + r.totalTokens
    }
    return summary
  }

  // Wake log
  // #64 wake ledger. A row without wake_key is the old notification log (status 'sent'). A row with wake_key is a
  // ledgered delivery to the Chief: pending (written before delivery) → delivered (a Chief turn carrying it was
  // launched) → settled (that turn answered, or the card left the phase the wake was about); dropped = given up
  // (attempt limit, the person took over, card/topic gone). At most one unsettled row per wake_key (unique index).
  const WAKE_LEDGER_STATUSES = Object.freeze(['pending', 'delivered', 'settled', 'dropped'])
  function ensureWakeLedgerSchema() {
    ensureColumn(db, 'wake_log', 'wake_key', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(db, 'wake_log', 'phase', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(db, 'wake_log', 'attempts', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumn(db, 'wake_log', 'attempted_at', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumn(db, 'wake_log', 'settled_at', 'INTEGER NOT NULL DEFAULT 0')
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_wake_log_open_key ON wake_log(wake_key)
        WHERE wake_key <> '' AND status IN ('pending', 'delivered');
      CREATE INDEX IF NOT EXISTS idx_wake_log_key ON wake_log(wake_key) WHERE wake_key <> '';
      CREATE INDEX IF NOT EXISTS idx_wake_log_status ON wake_log(status, attempted_at);
      CREATE INDEX IF NOT EXISTS idx_wake_log_scan ON wake_log(status, created_at DESC, id DESC);
    `)
  }
  ensureWakeLedgerSchema()

  const mapWakeRow = row => row && ({
    ...mapWake(row),
    wakeKey: row.wake_key || '',
    phase: row.phase || '',
    attempts: Number(row.attempts || 0),
    attemptedAt: Number(row.attempted_at || 0),
    settledAt: Number(row.settled_at || 0),
  })

  function appendWakeLog({ topicId = '', todoId = '', trigger = '', status = 'sent', summary = '', wakeKey = '', phase = '', at = 0 }) {
    const id = genId('wake')
    const t = Number(at) > 0 ? Number(at) : nowMs() // `at`: the caller's clock (the kernel's injected clock)
    const key = String(wakeKey || '')
    const res = db.prepare(`
      INSERT OR IGNORE INTO wake_log (id, topic_id, todo_id, trigger, status, summary, created_at, wake_key, phase, attempted_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(id, String(topicId), String(todoId), String(trigger), String(status), clampText(String(summary || ''), 500), t, key, String(phase || ''), key ? t : 0)
    if (key && Number(res.changes || 0) === 0) {
      // Same key still unsettled: the existing row is the one delivery of this wake.
      const open = db.prepare(`SELECT * FROM wake_log WHERE wake_key = ? AND status IN ('pending', 'delivered') LIMIT 1`).get(key)
      return { ...mapWakeRow(open), duplicate: true }
    }
    return mapWakeRow(db.prepare('SELECT * FROM wake_log WHERE id = ?').get(id))
  }

  function listWakeLog(limit = 50, { status = null, todoId = '', topicId = '', before = null } = {}) {
    const clauses = []
    const params = []
    const statuses = (Array.isArray(status) ? status : (status ? [status] : [])).map(String)
    if (statuses.length) { clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`); params.push(...statuses) }
    if (todoId) { clauses.push('todo_id = ?'); params.push(String(todoId)) }
    if (topicId) { clauses.push('topic_id = ?'); params.push(String(topicId)) }
    if (before) { clauses.push('(created_at, id) < (?, ?)'); params.push(before.createdAt, before.id) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return db.prepare(`SELECT * FROM wake_log ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params, Math.max(1, Math.min(500, Number(limit) || 50))).map(mapWakeRow)
  }

  function getWakeLog(id) {
    return mapWakeRow(db.prepare('SELECT * FROM wake_log WHERE id = ?').get(String(id || '')))
  }

  // Move one ledger row. `from` limits the transition to rows still in one of those statuses (no resurrection of a
  // settled / dropped row). Returns true when the row changed.
  function updateWakeLog(id, { status, attempts, attemptedAt, settledAt } = {}, { from = null } = {}) {
    const sets = []
    const params = []
    if (status !== undefined) {
      if (!WAKE_LEDGER_STATUSES.includes(String(status))) throw new Error(`invalid wake status: ${status}`)
      sets.push('status = ?'); params.push(String(status))
      if (settledAt === undefined && (status === 'settled' || status === 'dropped')) { sets.push('settled_at = ?'); params.push(nowMs()) }
    }
    if (attempts !== undefined) { sets.push('attempts = ?'); params.push(Math.max(0, Math.floor(Number(attempts) || 0))) }
    if (attemptedAt !== undefined) { sets.push('attempted_at = ?'); params.push(Number(attemptedAt) || 0) }
    if (settledAt !== undefined) { sets.push('settled_at = ?'); params.push(Number(settledAt) || 0) }
    if (!sets.length) return false
    const fromList = (Array.isArray(from) ? from : (from ? [from] : [])).map(String)
    const guard = fromList.length ? ` AND status IN (${fromList.map(() => '?').join(', ')})` : ''
    const res = db.prepare(`UPDATE wake_log SET ${sets.join(', ')} WHERE id = ?${guard}`).run(...params, String(id || ''), ...fromList)
    const changed = Number(res.changes || 0) > 0
    if (changed && (status === 'settled' || status === 'dropped')) {
      const wakeRow = db.prepare('SELECT todo_id FROM wake_log WHERE id = ?').get(String(id || ''))
      if (wakeRow?.todo_id) pruneTerminalTodoWatchForTodo(wakeRow.todo_id)
    }
    return changed
  }

  // Any row (any status) ever written with this key: a time-bucketed resweep key fires at most once.
  function hasWakeKey(wakeKey) {
    const key = String(wakeKey || '')
    return Boolean(key && db.prepare('SELECT 1 AS hit FROM wake_log WHERE wake_key = ? LIMIT 1').get(key))
  }

  function countWakeKeys(prefix, sinceMs = 0) {
    const p = String(prefix || '')
    if (!p) return 0
    return Number(db.prepare('SELECT COUNT(*) AS n FROM wake_log WHERE substr(wake_key, 1, ?) = ? AND created_at >= ?')
      .get(p.length, p, Number(sinceMs) || 0)?.n || 0)
  }

  function countWakeStatuses() {
    const out = { sent: 0, pending: 0, delivered: 0, settled: 0, dropped: 0 }
    for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM wake_log GROUP BY status').all()) out[r.status] = Number(r.n || 0)
    return out
  }

  // Boot: a delivered row whose carrying Chief turn died with the previous process goes back to pending (resent
  // once it is older than the resend threshold). Returns the number of rows moved.
  function requeueDeliveredWakes() {
    return Number(db.prepare(`UPDATE wake_log SET status = 'pending' WHERE status = 'delivered' AND wake_key <> ''`).run().changes || 0)
  }

  // KV state
  function getKv(key, fallback = null) {
    const row = db.prepare('SELECT value_json FROM kv_state WHERE key = ?').get(String(key))
    return row ? safeParseJson(row.value_json, fallback) : fallback
  }

  function setKv(key, value) {
    const t = nowMs()
    db.prepare(`
      INSERT INTO kv_state (key, value_json, updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(String(key), JSON.stringify(value ?? null), t)
    return value
  }

  function deleteKv(key) {
    db.prepare('DELETE FROM kv_state WHERE key = ?').run(String(key))
  }

  const MODEL_WINDOWS_KV_KEY = 'model_context_windows'
  const MAX_CACHED_MODEL_WINDOWS = 200

  function getModelWindows() {
    const raw = getKv(MODEL_WINDOWS_KV_KEY, {})
    return collectModelWindowsMap(raw)
  }

  function recordModelWindows(entries) {
    const incoming = collectModelWindowsMap(entries)
    const keys = Object.keys(incoming)
    if (!keys.length) return getModelWindows()
    const current = getModelWindows()
    let changed = false
    for (const id of keys) {
      const win = parseContextWindow(incoming[id])
      if (win === undefined) continue
      if (current[id] !== win) {
        current[id] = win
        changed = true
      }
    }
    if (!changed) return current
    const allKeys = Object.keys(current)
    const trimmed = allKeys.length > MAX_CACHED_MODEL_WINDOWS
      ? Object.fromEntries(allKeys.slice(-MAX_CACHED_MODEL_WINDOWS).map(k => [k, current[k]]))
      : current
    setKv(MODEL_WINDOWS_KV_KEY, trimmed)
    return trimmed
  }

  const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

  function isTextDeclaredType(rawType) {
    const t = String(rawType || '').trim().toUpperCase()
    if (!t) return true
    return /TEXT|CHAR|CLOB|JSON|STR|ANY/.test(t)
  }

  function isInTransaction(conn) {
    if (typeof conn.isTransaction === 'boolean') return conn.isTransaction
    try {
      conn.exec('BEGIN DEFERRED; ROLLBACK;')
      return false
    } catch {
      return true
    }
  }

  // Fresh, cache-free schema-driven discovery of every table/text column in SQLite
  // (excluding attachments itself; memory_history stays in: an undoable edit restores its image link).
  // Used directly by all safety/deletion paths (`isAttachmentReferenced`, `referencedAttachmentIds`,
  // cleanup previews, and cascade deletion) and whenever a transaction is active so JS-side cache
  // state can never diverge from SQLite across rollbacks or dynamic non-TEXT writes.
  function discoverAttachmentReferenceColumns({ tables = null } = {}) {
    // #298 + #610: skip verified derived index tables (memory FTS + attachment owner-ref index).
    const derived = new Set([...memoryFtsTables(db), ...attachmentRefTables(db)])
    const allTables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)
      .all()
      .map(r => String(r.name || ''))
      .filter(name => name !== 'attachments' && SAFE_SQL_IDENT_RE.test(name) && !derived.has(name))

    let targetTables = allTables
    if (Array.isArray(tables)) {
      const allowed = new Set(allTables)
      targetTables = tables
        .map(t => String(t || '').trim())
        .filter(t => SAFE_SQL_IDENT_RE.test(t) && allowed.has(t))
    }

    const discovered = []
    for (const table of targetTables) {
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all()
      const textCols = []
      const nonTextCols = []
      for (const col of cols) {
        const colName = String(col.name || '')
        if (!SAFE_SQL_IDENT_RE.test(colName)) continue
        if (isTextDeclaredType(col.type)) textCols.push(colName)
        else nonTextCols.push(colName)
      }
      if (nonTextCols.length > 0) {
        const anyWhere = nonTextCols.map(c => `typeof("${c}") = 'text'`).join(' OR ')
        if (db.prepare(`SELECT 1 AS hit FROM "${table}" WHERE ${anyWhere} LIMIT 1`).get()) {
          for (const colName of nonTextCols) {
            if (db.prepare(`SELECT 1 AS hit FROM "${table}" WHERE typeof("${colName}") = 'text' LIMIT 1`).get()) {
              textCols.push(colName)
            }
          }
        }
      }
      if (textCols.length > 0) {
        discovered.push({ table, columns: textCols })
      }
    }
    return discovered
  }

  // #610: Trigger-free, rollback-safe cache for `listAttachmentReferenceColumns`.
  // - Never reads or mutates shared cache inside an uncommitted transaction; after any observed
  //   transaction commits or rolls back, the next autocommit call forces a full re-check.
  // - Schema metadata (`sqlite_master` + `PRAGMA table_info`) is invalidated on schema_version /
  //   data_version changes; same-connection DML (`total_changes()`) invalidates dynamic non-TEXT
  //   probes and derived-table ownership checks while reusing declared table_info.
  const refColVersionStmt = db.prepare(`
    SELECT total_changes() AS tc,
           (SELECT schema_version FROM pragma_schema_version) AS sv,
           (SELECT data_version FROM pragma_data_version) AS dv
  `)
  let refColSv = -1
  let refColDv = -1
  let refColTc = -1
  let refColSawTx = false
  let refColAllTables = [] // string[]
  let refColDerived = new Set()
  const refColSchemaCache = new Map() // table -> { declaredText: string[], nonText: string[] }
  const refColResolvedCache = new Map() // table -> string[]

  function listAttachmentReferenceColumns({ tables = null } = {}) {
    if (isInTransaction(db)) {
      refColSawTx = true
      return discoverAttachmentReferenceColumns({ tables })
    }
    const { tc, sv, dv } = refColVersionStmt.get()
    if (refColSawTx || sv !== refColSv || dv !== refColDv) {
      refColSawTx = false
      refColSchemaCache.clear()
      refColResolvedCache.clear()
      refColAllTables = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)
        .all()
        .map(r => String(r.name || ''))
        .filter(name => name !== 'attachments' && SAFE_SQL_IDENT_RE.test(name))
      refColDerived = new Set([...memoryFtsTables(db), ...attachmentRefTables(db)])
      refColSv = sv
      refColDv = dv
      refColTc = tc
    } else if (tc !== refColTc) {
      refColDerived = new Set([...memoryFtsTables(db), ...attachmentRefTables(db)])
      refColResolvedCache.clear()
      refColTc = tc
    }

    const activeTables = refColAllTables.filter(name => !refColDerived.has(name))
    let targetTables = activeTables
    if (Array.isArray(tables)) {
      const allowed = new Set(activeTables)
      targetTables = tables
        .map(t => String(t || '').trim())
        .filter(t => SAFE_SQL_IDENT_RE.test(t) && allowed.has(t))
    }

    const discovered = []
    for (const table of targetTables) {
      let cols = refColResolvedCache.get(table)
      if (!cols) {
        let meta = refColSchemaCache.get(table)
        if (!meta) {
          const declaredText = []
          const nonText = []
          for (const col of db.prepare(`PRAGMA table_info("${table}")`).all()) {
            const colName = String(col.name || '')
            if (!SAFE_SQL_IDENT_RE.test(colName)) continue
            if (isTextDeclaredType(col.type)) declaredText.push(colName)
            else nonText.push(colName)
          }
          meta = { declaredText, nonText }
          refColSchemaCache.set(table, meta)
        }
        cols = [...meta.declaredText]
        if (meta.nonText.length > 0) {
          const anyWhere = meta.nonText.map(c => `typeof("${c}") = 'text'`).join(' OR ')
          if (db.prepare(`SELECT 1 AS hit FROM "${table}" WHERE ${anyWhere} LIMIT 1`).get()) {
            for (const colName of meta.nonText) {
              if (db.prepare(`SELECT 1 AS hit FROM "${table}" WHERE typeof("${colName}") = 'text' LIMIT 1`).get()) {
                cols.push(colName)
              }
            }
          }
        }
        refColResolvedCache.set(table, cols)
      }
      if (cols.length > 0) {
        discovered.push({ table, columns: [...cols] })
      }
    }
    return discovered
  }

  // Check whether an attachment ID is referenced anywhere across all freshly discovered DB text columns.
  // Safety path (deletion protection): intentionally bypasses JS column cache and total_changes inference.
  function isAttachmentReferenced(id, { tables = null } = {}) {
    const target = String(id || '').trim()
    if (!target) return false
    const esc = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const idRe = new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])`)

    const targets = discoverAttachmentReferenceColumns({ tables })
    for (const { table, columns } of targets) {
      const selectList = columns.map(c => `"${c}"`).join(', ')
      const whereClause = columns.map(c => `instr("${c}", ?) > 0`).join(' OR ')
      const params = columns.map(() => target)
      const rows = db.prepare(`SELECT ${selectList} FROM "${table}" WHERE ${whereClause}`).all(...params)
      for (const row of rows) {
        for (const col of columns) {
          const val = row[col]
          if (typeof val === 'string' && idRe.test(val)) return true
        }
      }
    }

    return false
  }

  // #59: the same reference test for many ids in one pass per chunk (one scan per 40 ids instead of one per id:
  // a 186 MB database took ~190 ms per expired attachment, i.e. ~19 s of blocked event loop for 100).
  // Safety path (cleanup preview & retention deletion): uses fresh column discovery directly.
  function referencedAttachmentIds(ids = [], { tables = null } = {}) {
    const list = [...new Set((ids || []).map(x => String(x || '').trim()).filter(Boolean))]
    const found = new Set()
    if (!list.length) return found
    const targets = discoverAttachmentReferenceColumns({ tables })
    for (let i = 0; i < list.length; i += 40) {
      const chunk = list.slice(i, i + 40).filter(id => !found.has(id))
      if (!chunk.length) continue
      // SQL prefilter on the chunk's common prefix (ids are att-<hex>); too short a prefix → the per-id test.
      let prefix = chunk[0]
      for (const id of chunk) while (!id.startsWith(prefix)) prefix = prefix.slice(0, -1)
      if (prefix.length < 3) {
        for (const id of chunk) if (isAttachmentReferenced(id, { tables })) found.add(id)
        continue
      }
      const res = chunk.map(id => [id, new RegExp(`(?<![A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`)])
      for (const { table, columns } of targets) {
        const selectList = columns.map(c => `"${c}"`).join(', ')
        const whereClause = columns.map(c => `instr("${c}", ?) > 0`).join(' OR ')
        const params = columns.map(() => prefix)
        for (const row of iterateRows(db.prepare(`SELECT ${selectList} FROM "${table}" WHERE ${whereClause}`), ...params)) {
          for (const col of columns) {
            const val = row[col]
            if (typeof val !== 'string') continue
            for (const [id, re] of res) if (!found.has(id) && val.includes(id) && re.test(val)) found.add(id)
          }
        }
      }
    }
    return found
  }

  function referencedDocumentIds(ids, { cutoff, protectedTopicIds, protectedDocIds }) {
    const unique = [...new Set((ids || []).map(x => String(x || '').trim()).filter(Boolean))]
    const found = new Set()
    if (!unique.length) return found
    const groups = new Map()
    for (const id of unique) {
      const prefix = id.startsWith('doc-') ? 'doc-' : id
      const list = groups.get(prefix) || []
      list.push(id)
      groups.set(prefix, list)
    }
    const scanSources = (sql, cols, prefix, baseParams, res) => {
      const whereInstr = cols.map(c => `instr("${c}", ?) > 0`).join(' OR ')
      const fullSql = sql.includes(' WHERE ') ? `${sql} AND (${whereInstr})` : `${sql} WHERE (${whereInstr})`
      const params = [...baseParams, ...cols.map(() => prefix)]
      for (const row of iterateRows(db.prepare(fullSql), ...params)) {
        for (const col of cols) {
          const val = row[col]
          if (typeof val !== 'string') continue
          for (const [id, re] of res) if (!found.has(id) && val.includes(id) && re.test(val)) found.add(id)
        }
        if (found.size === unique.length) return
      }
    }
    const activeTopicList = [...protectedTopicIds]
    const activeDocList = [...protectedDocIds]
    for (const [prefix, list] of groups.entries()) {
      for (let i = 0; i < list.length; i += 200) {
        const chunk = list.slice(i, i + 200)
        const res = chunk.map(id => [id, new RegExp(`(?<![A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`)])
        // 1. Active / unarchived todos
        scanSources(
          "SELECT spec, plan_json, deliverable_json, question_json, build_chat_json, timeline_json FROM todos WHERE (archived = 0 OR phase NOT IN ('done', 'closed'))",
          ['spec', 'plan_json', 'deliverable_json', 'question_json', 'build_chat_json', 'timeline_json'],
          prefix, [], res,
        )
        // #187 … and their run-log rows, which used to be part of build_chat_json
        scanSources(
          `SELECT entry_json FROM ${RUN_LOG_TABLE} WHERE todo_id IN (SELECT id FROM todos WHERE archived = 0 OR phase NOT IN ('done', 'closed'))`,
          ['entry_json'],
          prefix, [], res,
        )
        // #248 Open / put-aside declarative cards referencing documents as evidence
        scanSources(
          "SELECT summary, body, evidence_json, questions_json FROM cards WHERE status IN ('open', 'put_aside')",
          ['summary', 'body', 'evidence_json', 'questions_json'],
          prefix, [], res,
        )
        // 2. Active / approved memories
        scanSources(
          "SELECT title, content FROM memories WHERE archived_at = 0 AND status = 'approved'",
          ['title', 'content'],
          prefix, [], res,
        )
        // 3. Recent messages (within retention window)
        scanSources(
          'SELECT content, meta_json FROM topic_messages WHERE created_at >= ?',
          ['content', 'meta_json'],
          prefix, [cutoff], res,
        )
        // 4. Protected topics' briefs & messages
        for (let j = 0; j < activeTopicList.length; j += 200) {
          const tChunk = activeTopicList.slice(j, j + 200)
          const placeholders = tChunk.map(() => '?').join(',')
          scanSources(
            `SELECT brief_json FROM topics WHERE id IN (${placeholders})`,
            ['brief_json'],
            prefix, tChunk, res,
          )
          scanSources(
            `SELECT content, meta_json FROM topic_messages WHERE topic_id IN (${placeholders})`,
            ['content', 'meta_json'],
            prefix, tChunk, res,
          )
        }
        // 5. Non-expired documents (and directly protected expired documents)
        scanSources(
          'SELECT title, content, meta_json FROM documents WHERE updated_at >= ?',
          ['title', 'content', 'meta_json'],
          prefix, [cutoff], res,
        )
        for (let j = 0; j < activeDocList.length; j += 200) {
          const dChunk = activeDocList.slice(j, j + 200)
          const placeholders = dChunk.map(() => '?').join(',')
          scanSources(
            `SELECT title, content, meta_json FROM documents WHERE id IN (${placeholders})`,
            ['title', 'content', 'meta_json'],
            prefix, dChunk, res,
          )
        }
      }
    }
    return found
  }

  // Independent batches for eligible documents, attachments and orphan files. Protected items do not consume slots.
  const RETENTION_BATCH = 200
  function cleanupExpiredDocuments({ cutoff }) {
    const expired = db.prepare(`
      SELECT id, project_id, topic_id, todo_id, title, kind, content, meta_json, updated_at
      FROM documents
      WHERE updated_at > 0 AND updated_at < ?
      ORDER BY updated_at ASC, id ASC
    `).all(cutoff)
    const skippedReasons = {}
    const bumpSkip = reason => { skippedReasons[reason] = (skippedReasons[reason] || 0) + 1 }
    if (!expired.length) {
      return { documentsDeleted: 0, documentsBytesFreed: 0, documentsSkipped: 0, documentsSkippedReasons: skippedReasons }
    }
    const protectedTodoIds = new Set(
      db.prepare("SELECT id FROM todos WHERE archived = 0 OR phase NOT IN ('done', 'closed')").all().map(r => r.id),
    )
    const hasScheduleTopic = db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('schedules') WHERE name IN ('topic_id', 'target')").get()?.n === 2
    const scheduleClause = hasScheduleTopic
      ? "OR EXISTS (SELECT 1 FROM schedules s WHERE s.target = 'topic' AND s.topic_id = t.id AND s.enabled = 1)"
      : ''
    const protectedTopicIds = new Set(
      db.prepare(`
        SELECT t.id FROM topics t
        WHERE t.pinned = 1
           OR t.running = 1
           OR (t.waiting_json IS NOT NULL AND json_valid(t.waiting_json) AND json_type(t.waiting_json) = 'object' AND COALESCE(json_extract(t.waiting_json, '$.answeredAt'), 0) = 0)
           OR (t.archived = 0 AND MAX(t.last_message_at, t.created_at, t.restored_at) >= ?)
           OR EXISTS (SELECT 1 FROM topic_queue q WHERE q.topic_id = t.id)
           OR EXISTS (SELECT 1 FROM todos d WHERE d.topic_id = t.id AND (d.archived = 0 OR d.phase NOT IN ('done', 'closed')))
           ${scheduleClause}
      `).all(cutoff).map(r => r.id),
    )

    const AUTO_RETENTION_DOC_KINDS = new Set(['report', 'artifact', 'plan'])
    const directlyProtectedIds = new Set()
    const unchecked = []
    for (const row of expired) {
      const meta = safeParseJson(row.meta_json, null)
      if (meta === null) {
        bumpSkip('meta_unreadable')
        directlyProtectedIds.add(row.id)
        continue
      }
      if (meta.pinned === true) {
        bumpSkip('pinned')
        directlyProtectedIds.add(row.id)
        continue
      }
      if (!AUTO_RETENTION_DOC_KINDS.has(String(row.kind || 'note'))) {
        bumpSkip('manual_note')
        directlyProtectedIds.add(row.id)
        continue
      }
      if (row.todo_id && protectedTodoIds.has(row.todo_id)) {
        bumpSkip('active_todo')
        directlyProtectedIds.add(row.id)
        continue
      }
      if (row.topic_id && protectedTopicIds.has(row.topic_id)) {
        bumpSkip('active_topic')
        directlyProtectedIds.add(row.id)
        continue
      }
      unchecked.push(row)
    }

    const referenced = unchecked.length
      ? referencedDocumentIds(unchecked.map(r => r.id), { cutoff, protectedTopicIds, protectedDocIds: directlyProtectedIds })
      : new Set()

    const toDelete = []
    for (const row of unchecked) {
      if (referenced.has(row.id)) {
        bumpSkip('referenced')
        continue
      }
      if (toDelete.length >= RETENTION_BATCH) bumpSkip('batch_limit')
      else toDelete.push(row)
    }

    let documentsDeleted = 0
    let documentsBytesFreed = 0
    if (toDelete.length) {
      const delStmt = db.prepare('DELETE FROM documents WHERE id = ?')
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const row of toDelete) {
          const changes = Number(delStmt.run(row.id).changes || 0)
          if (changes > 0) {
            documentsDeleted += changes
            documentsBytesFreed += Buffer.byteLength(
              `${String(row.title || '')}${String(row.content || '')}${String(row.meta_json || '')}`,
              'utf8',
            )
          }
        }
        db.exec('COMMIT')
      } catch (err) {
        try { db.exec('ROLLBACK') } catch {}
        throw err
      }
    }
    const documentsSkipped = Object.values(skippedReasons).reduce((a, b) => a + b, 0)
    return { documentsDeleted, documentsBytesFreed, documentsSkipped, documentsSkippedReasons: skippedReasons }
  }

  // #441 Attachment files that no row owns. An upload writes the file before its row, a removal deletes the row before the
  // file, so a crash in between leaves the file behind. Deleted only when nothing in the database mentions the id either.
  // At most RETENTION_BATCH per run, the next one takes the rest. Reports a count, never names: the report is stored
  // in the database, and an id in it would count as a mention.
  const ORPHAN_FILE_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000
  function removeOrphanAttachmentFiles({ olderThan, dryRun, stats, skip }) {
    const knownIds = new Set()
    for (const row of iterateRows(db.prepare('SELECT id FROM attachments'))) knownIds.add(row.id)
    // No row at all looks like a database that was lost and started anew. A restored backup would still need the files.
    // The real pass has already removed expired rows. Simulate the same empty index in the estimate.
    if (!knownIds.size || (dryRun && knownIds.size === stats.attachmentsDeleted)) {
      stats.orphanScanSkipped = true
      return
    }
    const files = listUnknownAttachmentFiles({ dataDir, knownIds, olderThan })
    let removed = 0
    let checked = 0
    let failed = 0
    let firstError = ''
    // Files that are kept do not use up the limit, or they would block the ones after them on every run.
    for (let i = 0; i < files.length && removed < RETENTION_BATCH; i += RETENTION_BATCH) {
      const batch = files.slice(i, i + RETENTION_BATCH)
      const mentioned = referencedAttachmentIds(batch.map(file => file.id))
      for (const { id, path } of batch) {
        if (removed >= RETENTION_BATCH) break
        checked++
        if (mentioned.has(id)) { skip('referenced'); continue }
        try {
          const file = lstatSync(path)
          if (!file.isFile()) { skip('unsafe'); continue }
          if (!dryRun) unlinkSync(path)
          stats.attachmentsBytesFreed += file.size
          removed += 1
        } catch (err) {
          skip('failed')
          failed += 1
          firstError ||= String(err?.code || err)
        }
      }
    }
    if (failed) log?.warn?.('[core] orphan attachment files not removed', { failed, error: firstError })
    if (removed === RETENTION_BATCH) skip('batch_limit', files.length - checked)
    stats.orphanAttachmentFilesRemoved = removed
  }

  // Shared eligibility for the read-only space estimate and the actual run. Count disk bytes only for files
  // actually unlinked (a missing file can still have a row). Never walk a linked attachment root or month.
  function cleanupAttachments({ cutoff, now, dryRun = false }) {
    const stats = {
      attachmentsDeleted: 0, orphanAttachmentFilesRemoved: 0, attachmentsBytesFreed: 0,
      attachmentsSkipped: 0, attachmentsSkippedReasons: {},
    }
    const skip = (reason, n = 1) => {
      if (n <= 0) return
      stats.attachmentsSkipped += n
      stats.attachmentsSkippedReasons[reason] = (stats.attachmentsSkippedReasons[reason] || 0) + n
    }
    const expired = db.prepare('SELECT id, rel_path FROM attachments WHERE created_at < ? ORDER BY created_at ASC, id ASC').all(cutoff)
    const referenced = referencedAttachmentIds(expired.map(r => r.id))
    const root = resolve(dataDir, 'attachments')
    for (const row of expired) {
      if (referenced.has(row.id)) { skip('referenced'); continue }
      if (stats.attachmentsDeleted >= RETENTION_BATCH) { skip('batch_limit'); continue }
      try {
        const path = resolveAttachmentFilePath(dataDir, row.rel_path)
        const parent = path && dirname(path)
        if (!parent || (parent !== root && dirname(parent) !== root)
          || [root, parent].some(dir => {
            const st = lstatSync(dir, { throwIfNoEntry: false })
            return st && !st.isDirectory()
          })) { skip('unsafe'); continue }
        const file = lstatSync(path, { throwIfNoEntry: false })
        if (file && !file.isFile()) { skip('unsafe'); continue }
        if (dryRun) {
          stats.attachmentsDeleted++
          stats.attachmentsBytesFreed += file?.size || 0
          continue
        }
        const res = removeAttachment({ db: { getAttachment, deleteAttachment }, dataDir, id: row.id })
        if (res.removed) stats.attachmentsDeleted++
        if (res.fileDeleted) stats.attachmentsBytesFreed += file.size
      } catch {
        skip('failed')
      }
    }
    removeOrphanAttachmentFiles({ olderThan: Math.min(cutoff, now - ORPHAN_FILE_MIN_AGE_MS), dryRun, stats, skip })
    return stats
  }

  function previewAttachmentCleanup(now = nowMs()) {
    const cutoff = now - getSettings().retentionDays * 86400000
    return cleanupAttachments({ cutoff, now, dryRun: true })
  }

  // #615 Bounded, batched todo_run_log retention cleanup (terminal cards only; active cards untouched).
  function pruneRunLogs({ now = nowMs(), env = process.env, fallbackDays = null, ...opts } = {}) {
    const res = runLog.prune({ ...opts, now, env, fallbackDays })
    if (res.rowsDeleted > 0) sizesCache = null
    return res
  }

  // Retention cleanup
  function runRetentionCleanup({
    retentionDays = getSettings().retentionDays,
    now = nowMs(),
    runLogRetention,
    runLogRetentionEnabled,
    runLogRetentionDays,
    runLogMaxRowsPerCard,
    runLogMaxBytesPerCard,
    runLogBatchRows,
    runLogMaxBatches,
    env = process.env,
  } = {}) {
    const effectiveRetentionDays = Math.max(1, Number(retentionDays || 30))
    const cutoff = now - effectiveRetentionDays * 24 * 60 * 60 * 1000
    const wakeDeleted = Number(db.prepare('DELETE FROM wake_log WHERE created_at < ?').run(cutoff).changes || 0)
    db.prepare(`DELETE FROM notification_deliveries WHERE at < ?
      AND id NOT IN (SELECT id FROM notification_deliveries ORDER BY id DESC LIMIT 20)
      AND (group_key != 'failure' OR subject NOT IN (SELECT id FROM todos WHERE archived = 0))`).run(cutoff)
    const tokensDeleted = Number(db.prepare('DELETE FROM memory_tokens WHERE expires_at < ?').run(now).changes || 0)
    const archivedTodos = Number(db.prepare(`
      UPDATE todos SET archived = 1 WHERE archived = 0 AND phase IN ('done', 'closed') AND updated_at < ?
    `).run(cutoff).changes || 0)
    const watchesDeleted = pruneTerminalTodoWatches()
    const cardsArchived = archiveClosedCards({ cutoff, at: now })

    const {
      documentsDeleted,
      documentsBytesFreed,
      documentsSkipped,
      documentsSkippedReasons,
    } = cleanupExpiredDocuments({ cutoff })

    const runLogOpts = runLogRetention === false
      ? { enabled: false }
      : {
          ...(runLogRetention && typeof runLogRetention === 'object' ? runLogRetention : {}),
          ...(runLogRetentionEnabled !== undefined ? { enabled: runLogRetentionEnabled } : {}),
          ...(runLogRetentionDays !== undefined ? { days: runLogRetentionDays } : {}),
          ...(runLogMaxRowsPerCard !== undefined ? { maxRowsPerCard: runLogMaxRowsPerCard } : {}),
          ...(runLogMaxBytesPerCard !== undefined ? { maxBytesPerCard: runLogMaxBytesPerCard } : {}),
          ...(runLogBatchRows !== undefined ? { batchRows: runLogBatchRows } : {}),
          ...(runLogMaxBatches !== undefined ? { maxBatches: runLogMaxBatches } : {}),
        }
    const runLogResult = pruneRunLogs({ ...runLogOpts, now, env, fallbackDays: retentionDays })

    return {
      cutoff,
      wakeDeleted,
      tokensDeleted,
      archivedTodos,
      watchesDeleted,
      cardsArchived,
      documentsDeleted,
      documentsBytesFreed,
      documentsSkipped,
      documentsSkippedReasons,
      runLogRowsDeleted: runLogResult.rowsDeleted,
      runLogBytesFreed: runLogResult.bytesFreed,
      runLogCardsPruned: runLogResult.cardsPruned,
      runLogRetention: runLogResult,
      ...cleanupAttachments({ cutoff, now }),
    }
  }

  // #439 Receipts of runs settled long ago. A receipt stays while anything can still ask for it:
  //   - kernel.sqlite has the outbox row of its run. A row without a receipt counts as a lost result
  //     (backup-restore.mjs settlementReport), so the caller prunes that side first and names every row it still has.
  //     Not knowing them is an error, never an empty list;
  //   - its run is the active one of a topic;
  //   - its card is not archived and over: the card's receipts tell whether a rerun needs a fresh session (#415).
  //     A card that no longer exists proves nothing, its receipts stay too.
  function pruneAppliedSettlements({ olderThanMs, now = nowMs(), kernelOutboxRunIds, batchLimit } = {}) {
    if (!Array.isArray(kernelOutboxRunIds)) throw new TypeError('pruneAppliedSettlements: kernelOutboxRunIds must be an array')
    return runInBatches(db.prepare(`
      DELETE FROM applied_settlements WHERE rowid IN (
        SELECT rowid FROM applied_settlements
        WHERE applied_at < ?
          AND run_id NOT IN (SELECT value FROM json_each(?))
          AND run_id NOT IN (SELECT active_run_id FROM topics WHERE active_run_id <> '')
          AND (todo_id = '' OR todo_id IN (SELECT id FROM todos WHERE archived = 1 AND phase IN ('done', 'closed')))
        LIMIT ?)
    `), [now - olderThanMs, JSON.stringify(kernelOutboxRunIds)], batchLimit)
  }

  // #59 capacity view: rows + on-disk bytes (dbstat, table + its indexes) per table, the large JSON columns of
  // todos, the database / WAL file sizes (#441: of kernel.sqlite too, without opening it) and the attachment directory.
  // Read-only.
  const STORAGE_TABLES = Object.freeze([
    'todos', 'topic_messages', 'topics', 'documents', 'memories', 'attachments', 'wake_log', 'usage_records',
    'topic_queue', 'todo_queue', 'schedules', 'schedule_runs', 'memory_tokens', 'quota_pauses', 'topic_archive_log',
    'applied_settlements', 'cards', 'card_observations', 'work_journal', 'work_journal_pending', // #441
    'external_waits',
  ])
  // #347 Sizes mean reading the whole file: dbstat visits every page, the text lengths every row. The cost grows with the
  // database, so a caller that can live with older sizes says how old (`sizesMaxAgeMs`); 0, the default, measures now.
  // Row counts, file sizes and the rest are always read now.
  let sizesCache = null // { at, pageBytes: Map<table, bytes>|null, col, msg }
  function measureSizes(maxAgeMs = 0) {
    const age = sizesCache ? nowMs() - sizesCache.at : -1
    if (age >= 0 && age < maxAgeMs) return sizesCache
    let pageBytes = null
    try {
      pageBytes = new Map()
      const idx = new Map(db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'").all().map(r => [r.name, r.tbl_name]))
      for (const r of db.prepare('SELECT name, SUM(pgsize) AS b FROM dbstat GROUP BY name').all()) {
        // #187 the run-log table is card content that moved out of the card row: its pages stay under «todos»
        const table = idx.get(r.name) || r.name
        const owner = table === RUN_LOG_TABLE ? 'todos' : table
        pageBytes.set(owner, (pageBytes.get(owner) || 0) + Number(r.b || 0))
      }
    } catch {
      pageBytes = null // dbstat not compiled in: rows still reported, bytes null
    }
    // #187 buildChat bytes = the JSON length of the whole list, as when it was one column: the conversation rows
    // in the card row plus each run row and its separating comma (a list of run rows only has one comma less).
    const col = db.prepare(`
      WITH run AS (
        SELECT todo_id, SUM(length(entry_json)) + COUNT(entry_json) AS bytes FROM ${RUN_LOG_TABLE} WHERE entry_json IS NOT NULL GROUP BY todo_id
      ), chat AS (
        SELECT length(t.build_chat_json) + COALESCE(run.bytes - (t.build_chat_json = '[]'), 0) AS bytes
        FROM todos t LEFT JOIN run ON run.todo_id = t.id
      )
      SELECT COALESCE(SUM(length(diffs_json)), 0) AS diffs, (SELECT COALESCE(SUM(bytes), 0) FROM chat) AS chat,
        COALESCE(SUM(length(timeline_json)), 0) AS timeline, COALESCE(SUM(length(spec)), 0) AS spec,
        COALESCE(MAX(length(diffs_json)), 0) AS maxDiffs, (SELECT COALESCE(MAX(bytes), 0) FROM chat) AS maxChat,
        COALESCE(MAX(length(timeline_json)), 0) AS maxTimeline
      FROM todos
    `).get() || {}
    const msg = db.prepare('SELECT COALESCE(SUM(length(content) + length(meta_json)), 0) AS b FROM topic_messages').get() || {}
    sizesCache = { at: nowMs(), pageBytes, col, msg }
    return sizesCache
  }
  function storageStats({ logDir = '', sizesMaxAgeMs = 0 } = {}) {
    const existing = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name))
    const { pageBytes, col, msg } = measureSizes(sizesMaxAgeMs)
    const tables = []
    for (const name of STORAGE_TABLES) {
      if (!existing.has(name)) continue
      const rows = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get()?.n || 0)
      tables.push({ name, rows, bytes: pageBytes ? (pageBytes.get(name) || 0) : null })
    }
    const fileSize = p => { try { return statSync(p).size } catch { return 0 } }
    let attachmentFiles = 0
    let attachmentBytes = 0
    const walk = dir => {
      let entries = []
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const p = join(dir, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.isFile()) { attachmentFiles += 1; attachmentBytes += fileSize(p) }
      }
    }
    walk(join(dataDir, 'attachments'))
    const kernelDbPath = join(dataDir, BACKUP_DATABASES[0])
    return {
      at: nowMs(),
      dbFileBytes: fileSize(dbPath),
      walFileBytes: fileSize(`${dbPath}-wal`),
      kernel: { dbFileBytes: fileSize(kernelDbPath), walFileBytes: fileSize(`${kernelDbPath}-wal`) },
      tables,
      todoColumns: {
        diffsBytes: Number(col.diffs || 0), buildChatBytes: Number(col.chat || 0), timelineBytes: Number(col.timeline || 0),
        specBytes: Number(col.spec || 0), maxDiffsBytes: Number(col.maxDiffs || 0), maxBuildChatBytes: Number(col.maxChat || 0),
        maxTimelineBytes: Number(col.maxTimeline || 0),
      },
      topicMessageTextBytes: Number(msg.b || 0),
      attachments: { files: attachmentFiles, bytes: attachmentBytes },
      topics: countTopics(),
      logs: logDirStats(logDir),
    }
  }

  /**
   * #59 retention trim (explicit, never automatic). Two targets, both reversible from the backup file:
   *  - archived topics: messages older than the newest `keepMessages` of that topic;
   *  - archived todos: build_chat (conversation + run-log rows, #187) trimmed to the newest `keepChat` entries,
   *    diff hunks dropped (path/stat kept).
   * Timeline, review, test gate, deliverable, spec, plan and every audit table are never touched.
   * dryRun (default) only counts. A real run first writes every row it will change, in full, to
   * <dataDir>/backups/trim-<ts>.jsonl (one JSON object per line), then applies the changes in one transaction.
   */
  function trimStorage({ dryRun = true, keepMessages = 50, keepChat = 12, now = nowMs() } = {}) {
    const keepM = pageLimit(keepMessages, 50, 10_000)
    const keepC = pageLimit(keepChat, 12, 1000)
    const msgRows = db.prepare(`
      SELECT m.* FROM topic_messages m JOIN topics t ON t.id = m.topic_id
      WHERE t.archived = 1 AND m.seq < COALESCE((
        SELECT seq FROM topic_messages x WHERE x.topic_id = m.topic_id ORDER BY seq DESC LIMIT 1 OFFSET ?
      ), -1)
    `).all(keepM - 1)
    const todoRows = db.prepare('SELECT id, diffs_json, build_chat_json FROM todos WHERE archived = 1').all()
    const todoChanges = []
    const runSlots = runLog.slotsOf(todoRows.map(r => r.id))
    for (const r of todoRows) {
      const chat = mergeBuildChat(safeParseJson(r.build_chat_json, []), runSlots.get(r.id))
      const diffs = safeParseJson(r.diffs_json, [])
      const chatTrim = Array.isArray(chat) && chat.length > keepC
      const hunks = Array.isArray(diffs) && diffs.some(d => d && typeof d.hunk === 'string' && d.hunk.length > 0)
      if (!chatTrim && !hunks) continue
      todoChanges.push({
        row: r,
        chatBytes: runSlots.has(r.id) ? JSON.stringify(chat).length : String(r.build_chat_json).length,
        chatTrim,
        chat: chatTrim ? chat.slice(-keepC) : chat,
        diffs: hunks ? diffs.map(d => (d && typeof d === 'object' ? { ...d, hunk: '', truncated: true } : d)) : diffs,
      })
    }
    const before = (todoChanges.reduce((n, c) => n + String(c.row.diffs_json).length + c.chatBytes, 0))
      + msgRows.reduce((n, m) => n + String(m.content || '').length + String(m.meta_json || '').length, 0)
    const after = todoChanges.reduce((n, c) => n + JSON.stringify(c.diffs).length + JSON.stringify(c.chat).length, 0)
    const report = {
      dryRun: Boolean(dryRun),
      keepMessages: keepM,
      keepChat: keepC,
      archivedTopicMessages: msgRows.length,
      archivedTodos: todoChanges.length,
      bytesBefore: before,
      bytesAfter: after,
      backupPath: '',
    }
    if (dryRun || (!msgRows.length && !todoChanges.length)) return report
    const backupDir = join(dataDir, 'backups')
    mkdirSync(backupDir, { recursive: true })
    const backupPath = join(backupDir, `trim-${now}.jsonl`)
    const lines = [
      ...msgRows.map(m => JSON.stringify({ table: 'topic_messages', row: m })),
      ...todoChanges.map(c => JSON.stringify({ table: 'todos', row: c.row })),
      ...todoChanges.filter(c => c.chatTrim).flatMap(c => runLog.rawRows(c.row.id).map(row => JSON.stringify({ table: RUN_LOG_TABLE, row }))),
    ]
    writeFileSync(backupPath, lines.join('\n') + '\n')
    db.exec('BEGIN IMMEDIATE')
    try {
      const delMsg = db.prepare('DELETE FROM topic_messages WHERE seq = ?')
      for (const m of msgRows) delMsg.run(m.seq)
      const upd = db.prepare('UPDATE todos SET diffs_json = ?, build_chat_json = ? WHERE id = ?')
      const updDiffs = db.prepare('UPDATE todos SET diffs_json = ? WHERE id = ?')
      for (const c of todoChanges) {
        if (!c.chatTrim) { updDiffs.run(JSON.stringify(c.diffs), c.row.id); continue }
        upd.run(JSON.stringify(c.diffs), JSON.stringify(c.chat.filter(entry => !isRunRow(entry))), c.row.id)
        runLog.write(c.row.id, c.chat, { replace: true })
      }
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
    sizesCache = null
    return { ...report, backupPath }
  }

  // Workspace search across todos, topics, memories, documents
  function searchWorkspace(query, { projectId = '', limit = 20, ranking, accountId } = {}, { memoryReadScope, documentReadScope } = {}) {
    const q = String(query || '').trim()
    if (!q) return { todos: [], topics: [], memories: [], documents: [] }
    const like = `%${escapeLike(q)}%`
    const lim = Math.max(1, Math.min(100, Number(limit) || 20))
    const pid = String(projectId || '').trim()
    const narrow = columns => {
      const clauses = pid ? ['project_id = ?'] : []
      const params = pid ? [pid] : []
      onlyAccount(clauses, params, accountId, columns)
      return { and: clauses.map(c => `${c} AND `).join(''), params }
    }
    const mine = narrow({ project: 'project_id' })
    const todos = withRunLogs(db.prepare(`SELECT * FROM todos WHERE ${mine.and}(title LIKE ? ESCAPE '\\' OR spec LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT ?`)
      .all(...mine.params, like, like, lim).map(mapTodo))
    // A topic number (T-70 / #70 / 70 …) names one topic: that exact hit comes first, archived or in another
    // project included, then the title matches as before.
    const number = parseTopicNumberQuery(q)
    const own = accountFilter(accountId, { own: 'account_id' })
    const numbered = number ? db.prepare(`SELECT * FROM topics WHERE number = ? ${own ? `AND ${own.sql}` : ''}`).all(number, ...(own?.params || [])) : []
    const ownTopics = narrow({ own: 'account_id' })
    const titled = db.prepare(`SELECT * FROM topics WHERE ${ownTopics.and}title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?`).all(...ownTopics.params, like, lim)
    const topics = [...numbered, ...titled.filter(row => !numbered.some(hit => hit.id === row.id))].slice(0, lim).map(mapTopic)
    const scoped = memoryRows({ accountId }).filter(m => !pid || m.scope === 'global' || (m.scope === 'project' && m.scopeId === pid))
    const memories = queryKnowledge(scoped, { type: 'memory', query: q, ranking, readScope: memoryReadScope, getTodoNumber, limit: lim }).rows
    const documents = listDocuments({ projectId: pid, query: q, ranking, limit: lim, accountId }, documentReadScope)
    return { todos, topics, memories, documents }
  }

  function getTopicByNumber(number) {
    const n = Math.floor(Number(number))
    if (!Number.isSafeInteger(n) || n <= 0) return null
    return mapTopic(db.prepare('SELECT * FROM topics WHERE number = ?').get(n)) || null
  }

  // The last unresolved run fault of a topic. Set by the orchestrator when a turn fails, a queued turn cannot start or
  // the stall watchdog aborts a turn; cleared by the next successful reply. updated_at is left alone (the system
  // message that reports the fault already moved it).
  function setTopicLastError(topicId, input = {}) {
    const value = normalizeTopicLastError({ ...input, at: input.at || nowMs() })
    if (!value) return null
    db.prepare('UPDATE topics SET last_error_json = ? WHERE id = ?').run(JSON.stringify(value), String(topicId || ''))
    return value
  }

  function clearTopicLastError(topicId) {
    const res = db.prepare('UPDATE topics SET last_error_json = NULL WHERE id = ? AND last_error_json IS NOT NULL').run(String(topicId || ''))
    return Number(res.changes || 0) > 0
  }

  // Attachments
  const mapAttachment = row => (row ? {
    id: row.id,
    originalName: row.original_name || '',
    mime: row.mime,
    size: Number(row.size || 0),
    sha256: row.sha256,
    width: row.width === null || row.width === undefined ? null : Number(row.width),
    height: row.height === null || row.height === undefined ? null : Number(row.height),
    relPath: row.rel_path,
    scope: row.scope || 'general',
    reuseCount: Number(row.reuse_count || 0),
    createdAt: Number(row.created_at || 0),
  } : null)

  function createAttachment({
    id,
    originalName = '',
    mime,
    size = 0,
    sha256,
    width = null,
    height = null,
    relPath,
    scope = 'general',
    createdAt = nowMs(),
  }) {
    const existing = getAttachmentBySha256(sha256)
    if (existing) return existing
    db.prepare(`
      INSERT INTO attachments (id, original_name, mime, size, sha256, width, height, rel_path, scope, reuse_count, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,0,?)
    `).run(
      String(id),
      String(originalName || ''),
      String(mime),
      Number(size || 0),
      String(sha256),
      width === null || width === undefined ? null : Number(width),
      height === null || height === undefined ? null : Number(height),
      String(relPath),
      String(scope || 'general'),
      Number(createdAt),
    )
    return getAttachment(id)
  }

  function getAttachment(id) {
    return mapAttachment(db.prepare('SELECT * FROM attachments WHERE id = ?').get(String(id || '')))
  }

  function getAttachmentBySha256(sha256) {
    if (!sha256) return null
    return mapAttachment(db.prepare('SELECT * FROM attachments WHERE sha256 = ?').get(String(sha256)))
  }

  function incrementAttachmentReuse(id) {
    const cleanId = String(id || '')
    if (!cleanId) return null
    db.prepare('UPDATE attachments SET reuse_count = reuse_count + 1 WHERE id = ?').run(cleanId)
    return getAttachment(cleanId)
  }

  function countAttachments({ scope = '' } = {}) {
    if (scope) {
      return Number(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE scope = ?').get(String(scope))?.n || 0)
    }
    return Number(db.prepare('SELECT COUNT(*) AS n FROM attachments').get()?.n || 0)
  }

  function listAttachments({ scope = '', limit = 100 } = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 100))
    if (scope) {
      return db.prepare('SELECT * FROM attachments WHERE scope = ? ORDER BY created_at DESC LIMIT ?')
        .all(String(scope), lim)
        .map(mapAttachment)
    }
    return db.prepare('SELECT * FROM attachments ORDER BY created_at DESC LIMIT ?').all(lim).map(mapAttachment)
  }

  function deleteAttachment(id) {
    const res = db.prepare('DELETE FROM attachments WHERE id = ?').run(String(id || ''))
    return { deleted: Number(res.changes || 0) > 0 }
  }

  function getProjectAvatarMeta(id) {
    const row = db.prepare('SELECT id, system_key, avatar_file, avatar_updated_at FROM projects WHERE id = ?').get(String(id || ''))
    if (!row) return null
    return {
      id: row.id,
      systemKey: row.system_key || '',
      avatarFile: row.avatar_file || '',
      avatarUpdatedAt: Number(row.avatar_updated_at || 0),
    }
  }

  function setProjectAvatar(id, { avatarFile = '', avatarUpdatedAt = 0 } = {}) {
    const pid = String(id || '')
    const nextFile = String(avatarFile || '')
    const nextUpdatedAt = nextFile ? Math.max(1, Math.floor(Number(avatarUpdatedAt || nowMs()))) : 0
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = db.prepare('SELECT id, system_key, avatar_file FROM projects WHERE id = ?').get(pid)
      if (!row) {
        db.exec('ROLLBACK')
        return { found: false, system: false, updated: false, previousAvatarFile: '', project: null }
      }
      if (row.system_key) {
        db.exec('ROLLBACK')
        return { found: true, system: true, updated: false, previousAvatarFile: '', project: null }
      }
      const res = db.prepare(
        'UPDATE projects SET avatar_file = ?, avatar_updated_at = ?, updated_at = ? WHERE id = ? AND system_key IS NULL',
      ).run(nextFile, nextUpdatedAt, nowMs(), pid)
      db.exec('COMMIT')
      return {
        found: true,
        system: false,
        updated: Number(res.changes || 0) > 0,
        previousAvatarFile: row.avatar_file || '',
        project: getProject(pid),
      }
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  function listTables() {
    return db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`).all().map(r => r.name)
  }

  // A preparing row and its selected builder/configuration must survive the same restart.
  function prepareTodoBuild(row, assignment) {
    db.exec('SAVEPOINT prepare_build')
    try {
      enqueueTodoBuild({ ...row, status: 'preparing' })
      const todo = updateTodo(row.todoId, { ...assignment, activeConfigId: row.configId })
      db.exec('RELEASE prepare_build')
      return todo
    } catch (err) {
      db.exec('ROLLBACK TO prepare_build; RELEASE prepare_build')
      throw err
    }
  }

  // Consume the queue row only after runtime admission. Keep just the execution constraints
  // on the card, never the generated worker prompt, and leave the queue free for later notes.
  function acceptTodoBuild(todoId, { withPlan, instructions, dispatchId, autoRework = false, autoReworkMeta = null }, sourceId = dispatchId) {
    db.exec('SAVEPOINT accept_build')
    try {
      db.prepare('UPDATE todos SET build_intent_json = ? WHERE id = ?')
        .run(JSON.stringify({
          withPlan,
          instructions,
          dispatchId,
          ...(autoRework ? { autoRework: true } : {}),
          ...(autoRework && autoReworkMeta ? { autoReworkMeta } : {}),
        }), todoId)
      db.prepare('DELETE FROM todo_queue WHERE todo_id = ? AND dispatch_id = ?').run(todoId, sourceId)
      db.exec('RELEASE accept_build')
    } catch (err) {
      db.exec('ROLLBACK TO accept_build; RELEASE accept_build')
      throw err
    }
  }

  function getBuildIntent(todoId) {
    return safeParseJson(db.prepare('SELECT build_intent_json FROM todos WHERE id = ?').get(todoId)?.build_intent_json, null)
  }

  // #138: databases migrated before the scope mapping still hold memories with the legacy scope 'chief'.
  // No session reads that scope (listInjectableMemories knows global / project / agent only), so hand them
  // to the chief the kernel resolves today: the agent whose id (never its name) is settings.chiefAgentId,
  // else the agent holding the chief role. Writes memories.scope / scope_id of those rows only; a later open
  // finds none. Without any chief to own them the rows stay as they are (still shown as a legacy scope) and
  // the next open tries again, instead of binding them to an id no session will ever ask for.
  // scripts/migrate-from-legacy.mjs (resolveTargetChiefId) picks the chief by the same rule.
  function repairLegacyChiefMemoryScope() {
    const pending = Number(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE scope = 'chief'").get()?.n || 0)
    if (!pending) return { repaired: 0, deferred: 0, chiefAgentId: '' }
    const configured = String(getSettings()?.chiefAgentId || '').trim()
    const chief = (configured && getAgent(configured)) || listAgents().find(a => a.role === 'chief')
    if (!chief) return { repaired: 0, deferred: pending, chiefAgentId: '' }
    const res = db.prepare("UPDATE memories SET scope = 'agent', scope_id = ? WHERE scope = 'chief'").run(chief.id)
    return { repaired: Number(res.changes || 0), deferred: 0, chiefAgentId: chief.id }
  }
  const legacyChiefMemoryRepair = repairLegacyChiefMemoryScope()

  // #142: read-only memory governance statistics for daily maintenance (never mutates memories).
  function memoryGovernanceStats({ now = nowMs() } = {}) {
    return summarizeMemoryGovernance(listMemories({ archived: 'include' }), { now })
  }

  // #248 (OPT-1 Slice 1): declarative cards persistence & append-only observations.
  const mapCard = row => row && ({
    id: row.id,
    lifecycleId: row.lifecycle_id,
    offerId: row.offer_id,
    revision: Number(row.revision || 1),
    schemaVersion: Number(row.schema_version || CARD_SCHEMA_VERSION),
    kind: row.kind || 'decision',
    status: row.status || 'open',
    projectId: row.project_id || '',
    topicId: row.topic_id || '',
    todoId: row.todo_id || '',
    authorRole: row.author_role || 'system',
    authorAgentId: row.author_agent_id || '',
    authorSessionId: row.author_session_id || '',
    title: row.title || '',
    summary: row.summary || '',
    body: row.body || '',
    recommendation: row.recommendation || '',
    questions: safeParseJson(row.questions_json, []),
    evidence: safeParseJson(row.evidence_json, []),
    risk: safeParseJson(row.risk_json, null),
    facts: safeParseJson(row.facts_json, null),
    actions: safeParseJson(row.actions_json, []),
    afterSteps: safeParseJson(row.after_steps_json, []),
    resolution: safeParseJson(row.resolution_json, null),
    putAsideAt: Number(row.put_aside_at || 0),
    putAsideNote: row.put_aside_note || '',
    resolvedAt: Number(row.resolved_at || 0),
    declinedAt: Number(row.declined_at || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
    archivedAt: Number(row.archived_at || 0),
  })

  const mapCardObservation = row => row && ({
    seq: Number(row.seq),
    id: row.id,
    cardId: row.card_id,
    lifecycleId: row.lifecycle_id,
    offerId: row.offer_id,
    eventKind: row.event_kind,
    actor: row.actor || 'system',
    payload: safeParseJson(row.payload_json, {}),
    createdAt: Number(row.created_at || 0),
  })

  function insertCardObservationStmt({ cardId, lifecycleId, offerId, eventKind, actor = 'system', payload = {}, at = nowMs() }) {
    const id = generateCardObservationId()
    db.prepare(`
      INSERT INTO card_observations (id, card_id, lifecycle_id, offer_id, event_kind, actor, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, String(cardId), String(lifecycleId), String(offerId), String(eventKind), String(actor || 'system'), JSON.stringify(payload || {}), Number(at))
    return id
  }

  function getCard(id) {
    const cid = String(id || '').trim()
    if (!cid) return null
    return mapCard(db.prepare('SELECT * FROM cards WHERE id = ?').get(cid)) || null
  }

  function getCardByLifecycleId(lifecycleId) {
    const lid = String(lifecycleId || '').trim()
    if (!lid) return null
    return mapCard(db.prepare('SELECT * FROM cards WHERE lifecycle_id = ?').get(lid)) || null
  }

  function findActiveCard({ todoId = '', topicId = '', kind = 'decision' } = {}) {
    const k = normalizeCardKind(kind, 'decision')
    const td = String(todoId || '').trim()
    const tp = String(topicId || '').trim()
    if (td) {
      return mapCard(db.prepare(
        "SELECT * FROM cards WHERE todo_id = ? AND kind = ? AND status IN ('open', 'put_aside') ORDER BY updated_at DESC, id DESC LIMIT 1",
      ).get(td, k)) || null
    }
    if (tp) {
      return mapCard(db.prepare(
        "SELECT * FROM cards WHERE topic_id = ? AND todo_id = '' AND kind = ? AND status IN ('open', 'put_aside') ORDER BY updated_at DESC, id DESC LIMIT 1",
      ).get(tp, k)) || null
    }
    return null
  }

  function createCard(input = {}) {
    const id = String(input.id || generateCardId()).trim()
    const lifecycleId = String(input.lifecycleId || generateLifecycleId()).trim()
    const offerId = String(input.offerId || generateOfferId()).trim()
    const kind = normalizeCardKind(input.kind, 'decision')
    const status = normalizeCardStatus(input.status, 'open')
    const t = Number(input.createdAt || nowMs())
    withSavepoint(db, 'create_card', () => {
      db.prepare(`
        INSERT INTO cards (
          id, lifecycle_id, offer_id, revision, schema_version, kind, status,
          project_id, topic_id, todo_id,
          author_role, author_agent_id, author_session_id,
          title, summary, body, recommendation,
          questions_json, evidence_json, risk_json, facts_json, actions_json, after_steps_json,
          resolution_json, put_aside_at, put_aside_note, resolved_at, declined_at,
          created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        id, lifecycleId, offerId, 1, Number(input.schemaVersion || CARD_SCHEMA_VERSION), kind, status,
        String(input.projectId || ''), String(input.topicId || ''), String(input.todoId || ''),
        String(input.authorRole || 'system'), String(input.authorAgentId || ''), String(input.authorSessionId || ''),
        String(input.title || ''), String(input.summary || ''), String(input.body || ''), String(input.recommendation || ''),
        JSON.stringify(Array.isArray(input.questions) ? input.questions : []),
        JSON.stringify(Array.isArray(input.evidence) ? input.evidence : []),
        input.risk ? JSON.stringify(input.risk) : null,
        input.facts ? JSON.stringify(input.facts) : null,
        JSON.stringify(Array.isArray(input.actions) ? input.actions : []),
        JSON.stringify(Array.isArray(input.afterSteps) ? input.afterSteps : []),
        null, 0, '', 0, 0,
        t, t,
      )
      insertCardObservationStmt({
        cardId: id,
        lifecycleId,
        offerId,
        eventKind: 'offered',
        actor: String(input.authorRole || 'system'),
        payload: { revision: 1, kind, title: String(input.title || ''), ...(input.original ? { original: input.original } : {}) },
        at: t,
      })
    })
    return getCard(id)
  }

  function reviseCard(cardId, patch = {}, { actor = 'system', reason = '', reopenIfPutAside = true, now = null } = {}) {
    const cid = String(cardId || '').trim()
    const t = Number(now || nowMs())
    withSavepoint(db, 'revise_card', () => {
      const curRow = db.prepare('SELECT * FROM cards WHERE id = ?').get(cid)
      if (!curRow) throw cardNotFoundError(cid)
      const cur = mapCard(curRow)
      if (CARD_TERMINAL_STATUSES.includes(cur.status)) throw cardAlreadyClosedError(cur)
      // Immutable fields (`id`, `lifecycleId`, `kind`, `projectId`, `topicId`, `todoId`) never mutate on revision.
      if (patch.kind !== undefined && normalizeCardKind(patch.kind, cur.kind) !== cur.kind) {
        throw cardSchemaError(`卡片类型不可修改（当前 ${cur.kind}）`)
      }
      const nextOfferId = generateOfferId()
      const nextRevision = Number(cur.revision || 1) + 1
      const nextStatus = (reopenIfPutAside && cur.status === 'put_aside') ? 'open' : cur.status
      const nextTitle = patch.title !== undefined ? String(patch.title || '') : cur.title
      const nextSummary = patch.summary !== undefined ? String(patch.summary || '') : cur.summary
      const nextBody = patch.body !== undefined ? String(patch.body || '') : cur.body
      const nextRecommendation = patch.recommendation !== undefined ? String(patch.recommendation || '') : cur.recommendation
      const nextQuestions = patch.questions !== undefined ? (Array.isArray(patch.questions) ? patch.questions : []) : cur.questions
      const nextEvidence = patch.evidence !== undefined ? (Array.isArray(patch.evidence) ? patch.evidence : []) : cur.evidence
      const nextRisk = patch.risk !== undefined ? (patch.risk || null) : cur.risk
      const nextFacts = patch.facts !== undefined ? (patch.facts || null) : cur.facts
      const nextActions = patch.actions !== undefined ? (Array.isArray(patch.actions) ? patch.actions : []) : cur.actions
      const nextAfterSteps = patch.afterSteps !== undefined ? (Array.isArray(patch.afterSteps) ? patch.afterSteps : []) : cur.afterSteps
      db.prepare(`
        UPDATE cards SET
          offer_id = ?, revision = ?, status = ?,
          title = ?, summary = ?, body = ?, recommendation = ?,
          questions_json = ?, evidence_json = ?, risk_json = ?, facts_json = ?,
          actions_json = ?, after_steps_json = ?,
          put_aside_at = ?, updated_at = ?
        WHERE id = ? AND offer_id = ?
      `).run(
        nextOfferId, nextRevision, nextStatus,
        nextTitle, nextSummary, nextBody, nextRecommendation,
        JSON.stringify(nextQuestions), JSON.stringify(nextEvidence),
        nextRisk ? JSON.stringify(nextRisk) : null,
        nextFacts ? JSON.stringify(nextFacts) : null,
        JSON.stringify(nextActions), JSON.stringify(nextAfterSteps),
        nextStatus === 'open' ? 0 : cur.putAsideAt, t,
        cur.id, cur.offerId,
      )
      insertCardObservationStmt({
        cardId: cur.id,
        lifecycleId: cur.lifecycleId,
        offerId: nextOfferId,
        eventKind: 'revised',
        actor,
        payload: { previousOfferId: cur.offerId, revision: nextRevision, ...(reason ? { reason } : {}) },
        at: t,
      })
    })
    return getCard(cid)
  }

  function transitionCardStatus({
    cardId,
    expectedOfferId,
    fromStatuses = ['open', 'put_aside'],
    toStatus,
    actor = 'user',
    resolution = undefined,
    putAsideAt = undefined,
    putAsideNote = undefined,
    resolvedAt = undefined,
    declinedAt = undefined,
    eventKind = '',
    eventPayload = {},
    now = null,
  }) {
    const cid = String(cardId || '').trim()
    const offered = String(expectedOfferId || '').trim()
    const target = normalizeCardStatus(toStatus)
    if (!offered) {
      throw cardSchemaError('高危卡片状态变更必须提供当前 offerId（防陈旧误点）')
    }
    const t = Number(now || nowMs())
    let staleErr = null
    let result = null
    withSavepoint(db, 'transition_card', () => {
      const curRow = db.prepare('SELECT * FROM cards WHERE id = ?').get(cid)
      if (!curRow) throw cardNotFoundError(cid)
      const cur = mapCard(curRow)
      if (CARD_TERMINAL_STATUSES.includes(cur.status)) {
        throw cardAlreadyClosedError(cur)
      }
      if (cur.offerId !== offered) {
        insertCardObservationStmt({
          cardId: cur.id,
          lifecycleId: cur.lifecycleId,
          offerId: cur.offerId,
          eventKind: 'stale_rejected',
          actor,
          payload: { attemptedOfferId: offered, currentOfferId: cur.offerId, targetStatus: target, revision: cur.revision },
          at: t,
        })
        staleErr = cardStaleOfferError({
          cardId: cur.id,
          expectedOfferId: cur.offerId,
          providedOfferId: offered,
          revision: cur.revision,
        })
      } else if (!fromStatuses.includes(cur.status)) {
        if (cur.status === target) {
          result = { card: cur, unchanged: true }
        } else {
          throw cardAlreadyClosedError(cur)
        }
      } else {
        const nextResolution = resolution !== undefined ? resolution : cur.resolution
        const nextPutAsideAt = putAsideAt !== undefined ? Number(putAsideAt || 0) : cur.putAsideAt
        const nextPutAsideNote = putAsideNote !== undefined ? String(putAsideNote || '') : cur.putAsideNote
        const nextResolvedAt = resolvedAt !== undefined ? Number(resolvedAt || 0) : cur.resolvedAt
        const nextDeclinedAt = declinedAt !== undefined ? Number(declinedAt || 0) : cur.declinedAt
        const placeholders = fromStatuses.map(() => '?').join(', ')
        const upd = db.prepare(`
          UPDATE cards SET
            status = ?,
            resolution_json = ?,
            put_aside_at = ?,
            put_aside_note = ?,
            resolved_at = ?,
            declined_at = ?,
            updated_at = ?
          WHERE id = ? AND offer_id = ? AND status IN (${placeholders})
        `).run(
          target,
          nextResolution ? JSON.stringify(nextResolution) : null,
          nextPutAsideAt,
          nextPutAsideNote,
          nextResolvedAt,
          nextDeclinedAt,
          t,
          cur.id,
          offered,
          ...fromStatuses,
        )
        if (Number(upd.changes || 0) !== 1) {
          throw cardStaleOfferError({
            cardId: cur.id,
            expectedOfferId: cur.offerId,
            providedOfferId: offered,
            revision: cur.revision,
          })
        }
        insertCardObservationStmt({
          cardId: cur.id,
          lifecycleId: cur.lifecycleId,
          offerId: cur.offerId,
          eventKind: eventKind || target,
          actor,
          payload: eventPayload,
          at: t,
        })
        result = { card: getCard(cur.id), unchanged: false }
      }
    })
    if (staleErr) throw staleErr
    return result
  }

  // #370 One filter for the rows, their total and the counts, so a page and its numbers describe the same cards.
  // Archived cards are left out unless asked for. Only closed cards are ever archived, so `archivedOnly` needs no
  // `includeClosed`.
  function cardFilter({
    projectId = '',
    topicId = '',
    todoId = '',
    kind = '',
    kinds = null,
    status = '',
    statuses = null,
    includeClosed = false,
    includeArchived = false,
    archivedOnly = false,
    accountId,
  } = {}) {
    const where = []
    const params = []
    if (projectId) { where.push('project_id = ?'); params.push(String(projectId)) }
    if (topicId) { where.push('topic_id = ?'); params.push(String(topicId)) }
    if (todoId) { where.push('todo_id = ?'); params.push(String(todoId)) }
    if (Array.isArray(kinds) && kinds.length > 0) {
      const clean = [...new Set(kinds.map(k => normalizeCardKind(k)))]
      where.push(`kind IN (${clean.map(() => '?').join(', ')})`)
      params.push(...clean)
    } else if (kind) { where.push('kind = ?'); params.push(normalizeCardKind(kind)) }
    if (Array.isArray(statuses) && statuses.length > 0) {
      const clean = [...new Set(statuses.map(s => normalizeCardStatus(s)))]
      where.push(`status IN (${clean.map(() => '?').join(', ')})`)
      params.push(...clean)
    } else if (status) {
      where.push('status = ?')
      params.push(normalizeCardStatus(status))
    } else if (!includeClosed && !archivedOnly) {
      where.push("status IN ('open', 'put_aside')")
    }
    // The unary plus keeps this off the index: a list of one task or topic must go through that task's own index.
    const archivedAt = projectId || topicId || todoId ? '+archived_at' : 'archived_at'
    if (archivedOnly) where.push(`${archivedAt} > 0`)
    else if (!includeArchived) where.push(`${archivedAt} = 0`)
    onlyAccount(where, params, accountId, { project: 'project_id', topic: 'topic_id', todo: 'todo_id' })
    return { where, params }
  }

  // The order the Wish Desk shows, so that a page holds what the list has at that place: open cards by urgency and then
  // the longest wait, notes last; closed cards newest first, notes that were read after them. The same rules as
  // cardUrgencyRank and filterCardsByTab in frontend/src/lib/card-deck.js; test/k370-card-archive.test.mjs compares both.
  const CARD_FACTS = 'CASE WHEN json_valid(facts_json) THEN facts_json END' // an unreadable record sorts by its kind
  const CARD_DESK_ORDER = `
    CASE
      WHEN status = 'open' AND kind = 'note' THEN 4
      WHEN status = 'open' AND (
        json_extract(${CARD_FACTS}, '$.deliveryState.deployPending')
        OR json_extract(${CARD_FACTS}, '$.deliveryState.unreviewedMergePending')
        OR (kind = 'delivery' AND json_extract(${CARD_FACTS}, '$.deliveryState.requiresMerge')
          AND json_type(${CARD_FACTS}, '$.review') = 'object' AND NOT COALESCE(json_extract(${CARD_FACTS}, '$.review.approved'), 0)
          AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(actions_json) THEN actions_json END) a
            WHERE a.type = 'object' AND json_extract(a.value, '$.id') = 'approve_merge'))
      ) THEN 0
      WHEN status = 'open' AND kind = 'decision' THEN 1
      WHEN status = 'open' AND kind = 'delivery' THEN 2
      WHEN status = 'open' THEN 3
      WHEN status = 'resolved' AND kind = 'note' THEN 6
      ELSE 5
    END,
    CASE WHEN status = 'open' THEN created_at ELSE -updated_at END,
    CASE WHEN status = 'open' THEN id END,
    id DESC`

  /**
   * Two ways to read on. With `cursor` (or neither) the page starts after a card and says whether there is more. With
   * `page` it is that page by number, with the exact total; a page past the end is empty. `locateCardId` asks for the
   * page this card is on, and falls back to `page` when the filter leaves the card out.
   */
  function listCards({ limit = 50, cursor = '', page = undefined, pageSize = 50, order = '', locateCardId = '', ...filter } = {}) {
    const { where, params } = cardFilter(filter)
    if (page !== undefined && page !== null && page !== '') {
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const orderBy = order === 'desk' ? CARD_DESK_ORDER : 'updated_at DESC, id DESC'
      const size = Math.max(1, Math.min(200, Math.floor(Number(pageSize) || 50)))
      const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM cards ${clause}`).get(...params).n)
      const place = locateCardId
        ? db.prepare(`SELECT id FROM cards ${clause} ORDER BY ${orderBy}`).all(...params).findIndex(r => r.id === String(locateCardId))
        : -1
      const current = place >= 0 ? Math.floor(place / size) + 1 : Math.max(1, Math.min(1e9, Math.floor(Number(page) || 1)))
      const totalPages = Math.ceil(total / size)
      // The ids of the page first: sorting whole rows would drag every card's facts along, up to the last page.
      const rows = db.prepare(`
        SELECT * FROM cards WHERE id IN (SELECT id FROM cards ${clause} ORDER BY ${orderBy} LIMIT ? OFFSET ?) ORDER BY ${orderBy}
      `).all(...params, size, (current - 1) * size)
      return {
        cards: rows.map(mapCard),
        total,
        page: current,
        pageSize: size,
        totalPages,
        hasMore: current < totalPages,
        nextCursor: '',
      }
    }
    if (cursor) {
      const sepIdx = String(cursor).indexOf(':')
      const cTs = sepIdx > 0 ? Number(String(cursor).slice(0, sepIdx)) : 0
      const cId = sepIdx > 0 ? String(cursor).slice(sepIdx + 1) : ''
      if (Number.isFinite(cTs) && cTs > 0 && cId) {
        where.push('(updated_at < ? OR (updated_at = ? AND id < ?))')
        params.push(cTs, cTs, cId)
      }
    }
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)))
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const rows = db.prepare(`
      SELECT * FROM cards ${clause}
      ORDER BY updated_at DESC, id DESC
      LIMIT ?
    `).all(...params, lim + 1)
    const hasMore = rows.length > lim
    const sliced = hasMore ? rows.slice(0, lim) : rows
    const cards = sliced.map(mapCard)
    const last = cards.at(-1)
    return {
      cards,
      hasMore,
      nextCursor: hasMore && last ? `${last.updatedAt}:${last.id}` : '',
    }
  }

  /** Cards per status. `status` and `statuses` do not narrow it: the point is to see every status of the same filter. */
  function cardCounts(filter = {}) {
    const { where, params } = cardFilter({ ...filter, status: '', statuses: null, includeClosed: true })
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM cards ${clause} GROUP BY status`).all(...params)
    const out = { open: 0, putAside: 0, resolved: 0, declined: 0, total: 0 }
    for (const r of rows) {
      const n = Number(r.n || 0)
      out.total += n
      if (r.status === 'open') out.open = n
      else if (r.status === 'put_aside') out.putAside = n
      else if (r.status === 'resolved') out.resolved = n
      else if (r.status === 'declined') out.declined = n
    }
    return out
  }

  /**
   * #370 Files a closed card away, or brings it back. Only `archived_at` changes: not the answer, not even `updated_at`,
   * so the card keeps its place. A card that still waits for the user is refused, or it could be lost from sight.
   */
  function setCardArchived(cardId, archived, { actor = 'user', at = null } = {}) {
    const cid = String(cardId || '').trim()
    const t = Number(at || nowMs())
    return withSavepoint(db, 'archive_card', () => {
      const cur = getCard(cid)
      if (!cur) throw cardNotFoundError(cid)
      if (archived && !CARD_TERMINAL_STATUSES.includes(cur.status)) {
        throw cardSchemaError(`「${cur.title}」还没有处理，不能归档；请先拍板、标为已读或拒绝`, { cardId: cid, cardStatus: cur.status })
      }
      if (Boolean(cur.archivedAt) === Boolean(archived)) return { card: cur, unchanged: true }
      db.prepare('UPDATE cards SET archived_at = ? WHERE id = ?').run(archived ? t : 0, cid)
      insertCardObservationStmt({
        cardId: cur.id,
        lifecycleId: cur.lifecycleId,
        offerId: cur.offerId,
        eventKind: archived ? 'archived' : 'unarchived',
        actor,
        at: t,
      })
      return { card: getCard(cid), unchanged: false }
    })
  }

  // Closed cards nothing has touched since the cutoff. One the user brought back after it stays for another round.
  function archiveClosedCards({ cutoff, at }) {
    return withSavepoint(db, 'archive_cards', () => {
      const rows = db.prepare(`
        UPDATE cards SET archived_at = ?
        WHERE archived_at = 0 AND status IN ('resolved', 'declined') AND updated_at < ?
          AND NOT EXISTS (SELECT 1 FROM card_observations o WHERE o.card_id = cards.id AND o.event_kind = 'unarchived' AND o.created_at >= ?)
        RETURNING id, lifecycle_id, offer_id
      `).all(at, cutoff, cutoff)
      for (const row of rows) {
        insertCardObservationStmt({
          cardId: row.id, lifecycleId: row.lifecycle_id, offerId: row.offer_id, eventKind: 'archived', payload: { via: 'retention' }, at,
        })
      }
      return rows.length
    })
  }

  function listCardObservations(cardId, { limit = 50 } = {}) {
    const cid = String(cardId || '').trim()
    if (!cid) return []
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)))
    return db.prepare('SELECT * FROM card_observations WHERE card_id = ? ORDER BY seq ASC LIMIT ?').all(cid, lim).map(mapCardObservation)
  }

  /**
   * #346 Ties a question stored without a card to the card made from it. Adds keys and changes none: updateTodo and
   * updateTopic would cut a record that is longer than today's limits. A record that is no object has no keys to keep.
   */
  function linkStoredQuestion({ todoId = '', topicId = '' }, link) {
    const [table, column, id] = todoId ? ['todos', 'question_json', todoId] : ['topics', 'waiting_json', topicId]
    const stored = safeParseJson(db.prepare(`SELECT ${column} AS json FROM ${table} WHERE id = ?`).get(id)?.json, null)
    if (!stored) throw new Error(`No stored question: ${id}`)
    db.prepare(`UPDATE ${table} SET ${column} = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify({ ...(typeof stored === 'object' && !Array.isArray(stored) ? stored : {}), ...link }), nowMs(), id)
  }

  /** #346 Whether the stored answer of a resolved card reached its topic. The answer itself never changes here. */
  function setCardReplyDelivered(cardId, delivered, { error = '', at = null } = {}) {
    const cid = String(cardId || '').trim()
    const t = Number(at || nowMs())
    withSavepoint(db, 'card_reply', () => {
      const cur = getCard(cid)
      if (!cur) throw cardNotFoundError(cid)
      db.prepare('UPDATE cards SET resolution_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify({ ...cur.resolution, replyDelivered: Boolean(delivered) }), t, cid)
      insertCardObservationStmt({
        cardId: cur.id,
        lifecycleId: cur.lifecycleId,
        offerId: cur.offerId,
        eventKind: delivered ? 'reply_delivered' : 'reply_failed',
        payload: error ? { error } : {},
        at: t,
      })
    })
    return getCard(cid)
  }

  function recordCardObservation({ cardId, eventKind, actor = 'system', payload = {}, at = null } = {}) {
    const cid = String(cardId || '').trim()
    if (!cid) throw cardSchemaError('缺少 cardId')
    const cur = getCard(cid)
    if (!cur) throw cardNotFoundError(cid)
    const obsId = insertCardObservationStmt({
      cardId: cur.id,
      lifecycleId: cur.lifecycleId,
      offerId: cur.offerId,
      eventKind: String(eventKind || 'note'),
      actor: String(actor || 'system'),
      payload: payload && typeof payload === 'object' ? payload : {},
      at: Number(at || nowMs()),
    })
    return { id: obsId, cardId: cur.id, offerId: cur.offerId }
  }

  function getAttachmentsByIds(ids = []) {
    const unique = [...new Set((ids || []).map(x => String(x || '').trim()).filter(Boolean))]
    const out = new Map()
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200)
      const rows = db.prepare(`SELECT * FROM attachments WHERE id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk)
      for (const row of rows) {
        const mapped = mapAttachment(row)
        if (mapped) out.set(mapped.id, mapped)
      }
    }
    return out
  }

  // #610: Indexed owner-scope lookup across the 6 scoped tables (initialized at the end of openCoreDb).
  const attachmentRefs = createAttachmentRefIndex(db, { listAttachmentReferenceColumns, log })

  // #248 + #610: Discover project/topic/todo owner scopes that reference each attachment ID across all
  // scoped DB tables via the incrementally maintained index (covering both `att-...` and legacy IDs).
  // Falls back to a read-only scoped scan ONLY when the index is disabled due to a foreign table name conflict.
  function getAttachmentOwnerScopes(ids = [], { excludeCardId = '' } = {}) {
    const unique = [...new Set((ids || []).map(x => String(x || '').trim()).filter(Boolean))]
    const out = new Map(unique.map(id => [id, []]))
    if (!unique.length) return out
    const skipCard = String(excludeCardId || '').trim()

    if (attachmentRefs.lookupIndexedScopes(unique, out, { excludeCardId: skipCard })) {
      return out
    }

    const targets = listAttachmentReferenceColumns({ tables: [...ATTACHMENT_REF_SCOPED_TABLES] })
    const patterns = unique.map(id => [
      id,
      new RegExp(`(?<![A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`),
    ])

    const recordMatches = (row, cols, ref, targetId, targetRe) => {
      for (const col of cols) {
        const val = row[col]
        if (typeof val === 'string' && val.includes(targetId) && targetRe.test(val)) {
          out.get(targetId).push(ref)
          break
        }
      }
    }

    for (const [id, re] of patterns) {
      for (const { table, columns } of targets) {
        if (!columns.length) continue
        if (table === 'topic_messages') {
          const sel = columns.map(c => `tm."${c}"`).join(', ')
          const where = columns.map(c => `instr(tm."${c}", ?) > 0`).join(' OR ')
          const sql = `SELECT tm.topic_id AS _tid, COALESCE(t.project_id, '') AS _pid, ${sel} FROM "topic_messages" tm LEFT JOIN "topics" t ON t.id = tm.topic_id WHERE ${where}`
          for (const row of iterateRows(db.prepare(sql), ...columns.map(() => id))) {
            recordMatches(row, columns, { projectId: String(row._pid || ''), topicId: String(row._tid || ''), todoId: '' }, id, re)
          }
          continue
        }
        const sel = columns.map(c => `"${c}"`).join(', ')
        const where = columns.map(c => `instr("${c}", ?) > 0`).join(' OR ')
        const params = columns.map(() => id)
        if (table === 'documents') {
          for (const row of iterateRows(db.prepare(`SELECT project_id AS _pid, topic_id AS _tid, todo_id AS _cid, ${sel} FROM "documents" WHERE ${where}`), ...params)) {
            recordMatches(row, columns, { projectId: String(row._pid || ''), topicId: String(row._tid || ''), todoId: String(row._cid || '') }, id, re)
          }
        } else if (table === 'todos') {
          for (const row of iterateRows(db.prepare(`SELECT id AS _cid, project_id AS _pid, topic_id AS _tid, ${sel} FROM "todos" WHERE ${where}`), ...params)) {
            recordMatches(row, columns, { projectId: String(row._pid || ''), topicId: String(row._tid || ''), todoId: String(row._cid || '') }, id, re)
          }
        } else if (table === 'topics') {
          for (const row of iterateRows(db.prepare(`SELECT id AS _tid, project_id AS _pid, ${sel} FROM "topics" WHERE ${where}`), ...params)) {
            recordMatches(row, columns, { projectId: String(row._pid || ''), topicId: String(row._tid || ''), todoId: '' }, id, re)
          }
        } else if (table === 'cards') {
          const sql = skipCard
            ? `SELECT project_id AS _pid, topic_id AS _tid, todo_id AS _cid, ${sel} FROM "cards" WHERE id != ? AND (${where})`
            : `SELECT project_id AS _pid, topic_id AS _tid, todo_id AS _cid, ${sel} FROM "cards" WHERE ${where}`
          const cardParams = skipCard ? [skipCard, ...params] : params
          for (const row of iterateRows(db.prepare(sql), ...cardParams)) {
            recordMatches(row, columns, { projectId: String(row._pid || ''), topicId: String(row._tid || ''), todoId: String(row._cid || '') }, id, re)
          }
        } else if (table === 'memories') {
          for (const row of iterateRows(db.prepare(`SELECT scope AS _mscope, scope_id AS _mscope_id, source_topic_id AS _tid, source_todo_id AS _cid, ${sel} FROM "memories" WHERE ${where}`), ...params)) {
            if (String(row._mscope || '') === 'project' && String(row._mscope_id || '')) {
              recordMatches(row, columns, { projectId: String(row._mscope_id), topicId: String(row._tid || ''), todoId: String(row._cid || '') }, id, re)
            }
          }
        }
      }
    }
    return out
  }

  // #254 (OPT-5 Slice 1): atomic transaction wrapper + applied_settlements idempotency ledger.
  function withTransaction(name, fn) {
    const safeName = String(name || 'tx').replace(/[^A-Za-z0-9_]/g, '_') || 'tx'
    return withSavepoint(db, safeName, fn)
  }

  function mapAppliedSettlement(row) {
    if (!row) return null
    return {
      runId: row.run_id,
      sessionId: row.session_id || '',
      topicId: row.topic_id || '',
      todoId: row.todo_id || '',
      terminalKind: row.terminal_kind || '',
      result: safeParseJson(row.result_json, {}) || {},
      appliedAt: Number(row.applied_at || 0),
    }
  }

  function getAppliedSettlement(runId) {
    const rid = String(runId || '').trim()
    if (!rid) return null
    return mapAppliedSettlement(db.prepare('SELECT * FROM applied_settlements WHERE run_id = ?').get(rid))
  }

  function hasAppliedSettlement(runId) {
    const rid = String(runId || '').trim()
    if (!rid) return false
    return Boolean(db.prepare('SELECT 1 FROM applied_settlements WHERE run_id = ?').get(rid))
  }

  function recordAppliedSettlement({ runId, sessionId = '', topicId = '', todoId = '', terminalKind = '', result = {}, appliedAt = nowMs() } = {}) {
    const rid = String(runId || '').trim()
    if (!rid) return { inserted: false, record: null }
    const res = db.prepare(`
      INSERT OR IGNORE INTO applied_settlements (run_id, session_id, topic_id, todo_id, terminal_kind, result_json, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(rid, String(sessionId || ''), String(topicId || ''), String(todoId || ''), String(terminalKind || ''), JSON.stringify(result || {}), Number(appliedAt || nowMs()))
    return { inserted: Number(res.changes || 0) > 0, record: getAppliedSettlement(rid) }
  }

  function updateAppliedSettlementResult(runId, patch = {}) {
    const rid = String(runId || '').trim()
    if (!rid) return null
    const cur = getAppliedSettlement(rid)
    if (!cur) return null
    const merged = { ...(cur.result || {}), ...(patch && typeof patch === 'object' ? patch : {}) }
    db.prepare('UPDATE applied_settlements SET result_json = ? WHERE run_id = ?').run(JSON.stringify(merged), rid)
    return getAppliedSettlement(rid)
  }

  function listAppliedSettlements({ todoId = '', topicId = '', limit = 50 } = {}) {
    const clauses = []
    const params = []
    if (todoId) { clauses.push('todo_id = ?'); params.push(String(todoId)) }
    if (topicId) { clauses.push('topic_id = ?'); params.push(String(topicId)) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 50))
    // Append-only ledger: order by rowid DESC (not wall-clock applied_at) so a backward NTP/VM
    // clock step between two settlements cannot invert recency (#605); applied_at stays for display/retention.
    return db.prepare(`SELECT * FROM applied_settlements ${where} ORDER BY rowid DESC LIMIT ?`).all(...params, lim).map(mapAppliedSettlement)
  }

  // #298: every memory in force is in the index from here on (rows seeded, migrated or imported before this
  // open included). Switched off, an index that already exists is still kept up to date, none is created.
  memoryFts.start({ create: memoryRelevanceEnabled() })
  // #610: maintain indexed attachment owner-scopes across the 6 scoped tables.
  attachmentRefs.start()

  return {
    db,
    dbPath,
    legacyChiefMemoryRepair,
    dataDir: resolve(dataDir),
    listTables,
    withTransaction,
    getAppliedSettlement,
    hasAppliedSettlement,
    listAppliedSettlements,
    recordAppliedSettlement,
    updateAppliedSettlementResult,
    getSettings,
    updateSettings,
    getAuthConfig,
    updateAuthConfig,
    accounts,
    listProjects,
    getAdhocProject,
    adhocProjectId,
    getChiefAgentId,
    getProject,
    createProject,
    updateProject,
    deleteProject,
    countProjectCascade,
    deleteProjectCascade,
    listAgents,
    getAgent,
    findAgentByRef,
    saveAgent,
    deleteAgent,
    listCooldownsForAgent,
    recordConfigCooldown,
    clearConfigCooldowns,
    clearQuotaCooldowns,
    getActiveQuotaPause,
    listActiveQuotaPauses,
    listQuotaPauseHistory,
    openQuotaPause,
    closeQuotaPause,
    listMemories,
    countMemories,
    listMemoriesPage,
    tidyRows,
    listInjectableMemories,
    getAccountSettings,
    selectMemoriesForInjection,
    selectMemoryHome,
    memoryFtsStatus: () => memoryFts.status(),
    rebuildMemoryFts: () => memoryFts.rebuild(),
    memoryOverview,
    setMemoryArchived,
    getMemory,
    saveMemory,
    saveMemoryWithFeedback,
    memoryGovernance,
    memoryGovernanceStats,
    curateMemories,
    deleteMemory,
    issueMemoryToken,
    resolveMemoryToken,
    listTopics,
    setTopicPinned,
    getTopic,
    getTopicBySessionId,
    getExecutorTopic,
    setTopicExecutor,
    startExecutorTurn,
    topicHistory,
    markTopicRefusal,
    createTopic,
    updateTopic,
    deleteTopic,
    listTopicsPage,
    countTopics,
    getTopicsByIds,
    lastTopicMessage,
    countTopicMessages,
    listTopicTails,
    setTopicArchived,
    listTopicArchiveLog,
    selectTopicAutoArchiveCandidates,
    appendTopicMessage,
    chiefReplyStats,
    listTopicMessages,
    listTopicMessagesPage,
    enqueueTopicMessage,
    listTopicQueue,
    shiftTopicQueue,
    cancelTopicQueueItem,
    promoteTopicQueueItem,
    clearTopicQueue,
    listTodos,
    listSessionIdsByProject,
    listChiefTodos,
    listQuotaBlockedTodos,
    listTopicCarryTodos,
    getTodo,
    getTodoNumber,
    getTodoBySessionId,
    listTodosBySessionId,
    createTodo,
    updateTodo,
    repairTodoTopics,
    setTodoProgress,
    appendTodoTimeline,
    appendTodoChat,
    appendTodoChatEntries,
    appendTodoRunLog,
    getRunLogSeqFloor,
    runLogMigration,
    deleteTodo,
    deleteTodoCascade,
    countTodoReferences,
    TODO_CASCADE_TABLES,
    getTodoWatch,
    listTodoWatches,
    setTodoWatch,
    removeTodoWatch,
    pruneTerminalTodoWatches,
    listActiveSessionIds,
    listTerminalSessionIds,
    enqueueTodoBuild,
    prepareTodoBuild,
    acceptTodoBuild,
    getBuildIntent,
    getTodoQueueItem,
    upsertTodoQueueResume,
    appendTodoQueueStartNote,
    listTodoQueue,
    shiftTodoQueue,
    removeTodoFromQueue,
    countDocuments,
    listDocuments,
    listDocumentsPage,
    listArtifactDocuments,
    selectDocumentIndex,
    getDocument,
    getLatestTodoReport,
    saveDocument,
    deleteDocument,
    listSchedules,
    getSchedule,
    saveSchedule,
    updateScheduleState,
    finishScheduleRun,
    getScheduleWake,
    scheduleWakeFailure,
    reconcileScheduleWakes,
    deleteSchedule,
    listDueSchedules,
    appendScheduleRun,
    listScheduleRuns,
    listQuotaProviders,
    getQuotaProvider,
    saveQuotaProvider,
    saveQuotaProbeResultIfCurrent,
    deleteQuotaProvider,
    hasUsageForRun,
    recordUsage,
    listUsageRecords,
    summarizeUsage,
    appendWakeLog,
    listWakeLog,
    getWakeLog,
    updateWakeLog,
    hasWakeKey,
    countWakeKeys,
    countWakeStatuses,
    requeueDeliveredWakes,
    getKv,
    setKv,
    deleteKv,
    getModelWindows,
    recordModelWindows,
    createAttachment,
    getAttachment,
    getAttachmentsByIds,
    getAttachmentOwnerScopes,
    rebuildAttachmentOwnerRefs: () => attachmentRefs.rebuild(),
    getAttachmentBySha256,
    incrementAttachmentReuse,
    countAttachments,
    listAttachments,
    deleteAttachment,
    getProjectAvatarMeta,
    setProjectAvatar,
    listAttachmentReferenceColumns,
    isAttachmentReferenced,
    referencedAttachmentIds,
    runRetentionCleanup,
    pruneRunLogs,
    previewAttachmentCleanup,
    pruneAppliedSettlements,
    storageStats,
    trimStorage,
    listTodoRunStates,
    listTodosPage,
    todoCounts,
    getUnmetDependencies,
    listDependentTodos,
    getMemoryRevision,
    listMemoryHistory,
    checkMemoryReaddGuard,
    mergeMemories,
    undoMemoryHistory,
    applyTidyUpOps,
    tidyStore,
    listMemoryTidyRuns,
    recordMemoryTidyRun,
    appendWorkJournal,
    finishTodoWithPendingJournal,
    listPendingWorkJournal,
    countPendingWorkJournal,
    acknowledgeWorkJournal,
    listWorkJournal,
    searchWorkspace,
    getTopicByNumber,
    setTopicLastError,
    clearTopicLastError,
    getCard,
    getCardByLifecycleId,
    findActiveCard,
    createCard,
    reviseCard,
    transitionCardStatus,
    listCards,
    setCardArchived,
    linkStoredQuestion,
    setCardReplyDelivered,
    cardCounts,
    listCardObservations,
    recordCardObservation,
    artifacts,
    close() {
      try { if (attachmentRefs.isAvailable()) attachmentRefs.flush({ updateState: true }) } catch {}
      try { db.close(); return true } catch { return false }
    },
  }
}

// One-shot CLI checks must respect opt-out without migrating, seeding or recovering a live kernel.
export function readUpdateCheckEnabled(dataDir) {
  const file = join(dataDir, DB_FILENAME)
  if (!statSync(file, { throwIfNoEntry: false })) return true
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    if (!db.prepare('PRAGMA table_info(settings)').all().some(row => row.name === 'update_check_enabled')) return true
    return db.prepare('SELECT update_check_enabled FROM settings WHERE id = 1').get()?.update_check_enabled !== 0
  } finally {
    db.close()
  }
}

// A plan may later bring the card back to confirm. Never carry an old open question into that turn.
function questionForPhase(phase, question) {
  if (!question) return null
  if (phase === 'confirm') return question.answeredAt ? null : question
  return question.answeredAt ? question : null
}

function serializeQuestion(phase, question) {
  const kept = questionForPhase(phase, question)
  return kept ? JSON.stringify(kept) : null
}

export function normalizeQuotaAutoRefreshMin(value, fallback = 15) {
  return Number.isInteger(value) && (value === 0 || (value >= 5 && value <= 30)) ? value : fallback
}

// #138: the chief a brand-new database starts with (settings.chief_agent_id seed + the built-in chief agent).
// The migration script's dry-run uses it to predict the chief of a target openCoreDb has not created yet.
export const DEFAULT_CHIEF_AGENT_ID = DEFAULT_BUILTINS.find(a => a.role === 'chief').id
