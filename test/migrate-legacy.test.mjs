// @tier integration @area ops knowledge
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DB_FILENAME, openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  DIFF_JSON_BUDGET,
  MAX_CHAT_ENTRIES,
  MAX_CHAT_ENTRY_CHARS,
  MAX_TIMELINE_ENTRIES,
  MAX_TIMELINE_EVENT_CHARS,
  MAX_TOPIC_MESSAGE_CHARS,
} from '../src/core/diff-budget.mjs'
import {
  ACCENT_HEX_MAP,
  formatHumanReport,
  inferQuotaHarness,
  mapAccentToHex,
  mapEngineToHarness,
  mapTopicMessageKindToRole,
  migrateFromLegacy,
  parseMigrateArgs,
  sha256File,
} from '../scripts/migrate-from-legacy.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const MIGRATE_SCRIPT = join(REPO_ROOT, 'scripts', 'migrate-from-legacy.mjs')
const MAIN_SCRIPT = join(REPO_ROOT, 'main.mjs')

const TEST_SECRET_KEY = 'sk-test-synthetic-migration-fixture-key'
const TEST_GITHUB_PAT = 'ghp_test_never_leak_pat_1234567890'

function createSyntheticLegacyDb(dbPath) {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE settings (
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      max_concurrent_builds INTEGER NOT NULL DEFAULT 2,
      chief_agent_id TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      chief_authority_json TEXT NOT NULL DEFAULT '{}',
      default_clone_root TEXT NOT NULL DEFAULT '',
      charter TEXT NOT NULL DEFAULT '',
      onboarding_completed INTEGER NOT NULL DEFAULT 0,
      team_preset TEXT NOT NULL DEFAULT '',
      github_pat TEXT NOT NULL DEFAULT '',
      github_token_user TEXT NOT NULL DEFAULT '',
      session_isolation_mode TEXT NOT NULL DEFAULT 'hidden',
      session_category_name TEXT NOT NULL DEFAULT 'Legacy Plugin',
      chief_strict_orchestration INTEGER NOT NULL DEFAULT 1,
      notify_popup INTEGER NOT NULL DEFAULT 1,
      notify_sound INTEGER NOT NULL DEFAULT 1,
      notify_browser INTEGER NOT NULL DEFAULT 1,
      quota_auto_refresh_min INTEGER NOT NULL DEFAULT 15,
      chief_effort_cap TEXT NOT NULL DEFAULT '',
      chief_investigation_limit INTEGER NOT NULL DEFAULT 8,
      build_stall_watchdog INTEGER NOT NULL DEFAULT 1,
      build_stall_warn_ms INTEGER NOT NULL DEFAULT 600000,
      build_stall_heal_ms INTEGER NOT NULL DEFAULT 1800000,
      build_stall_cooldown_ms INTEGER NOT NULL DEFAULT 300000,
      confirm_unreviewed_merge INTEGER NOT NULL DEFAULT 1,
      chief_gate_stale_ms INTEGER NOT NULL DEFAULT 1200000,
      PRIMARY KEY (user_id, profile)
    );

    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      name TEXT NOT NULL,
      monogram TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      default_branch TEXT NOT NULL DEFAULT 'main',
      test_command TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      accent TEXT NOT NULL DEFAULT 'blue',
      owner_agent_id TEXT NOT NULL DEFAULT '',
      reviewer_agent_id TEXT NOT NULL DEFAULT '',
      auto_dispatch INTEGER NOT NULL DEFAULT 1,
      auto_answer_routine INTEGER NOT NULL DEFAULT 1,
      auto_merge_after_review INTEGER NOT NULL DEFAULT 0,
      require_human_for_deploy INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      github_repo TEXT NOT NULL DEFAULT '',
      remote_url TEXT NOT NULL DEFAULT '',
      source_type TEXT NOT NULL DEFAULT 'local',
      is_private INTEGER NOT NULL DEFAULT 0,
      display_name TEXT NOT NULL DEFAULT '',
      avatar TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE agents (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      engine TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'global',
      provider TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      reasoning_effort TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '',
      read_only INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      api_mode TEXT NOT NULL DEFAULT '',
      base_url TEXT NOT NULL DEFAULT '',
      custom_model INTEGER NOT NULL DEFAULT 0,
      approval_policy TEXT NOT NULL DEFAULT 'on-request',
      sandbox_mode TEXT NOT NULL DEFAULT 'workspace-write',
      memory_enabled INTEGER NOT NULL DEFAULT 1,
      max_turns INTEGER NOT NULL DEFAULT 24,
      model_configs_json TEXT NOT NULL DEFAULT '[]',
      auto_fallback INTEGER NOT NULL DEFAULT 1,
      role_label TEXT NOT NULL DEFAULT '',
      avatar TEXT NOT NULL DEFAULT '',
      model_cooldown_minutes INTEGER NOT NULL DEFAULT 60,
      quota_cooldown_minutes INTEGER NOT NULL DEFAULT 10080
    );

    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'chief',
      scope_id TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'convention',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'user',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'approved',
      source_todo_id TEXT NOT NULL DEFAULT '',
      promoted_from TEXT NOT NULL DEFAULT '',
      promote_reason TEXT NOT NULL DEFAULT '',
      promoted_by TEXT NOT NULL DEFAULT '',
      promoted_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE topics (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      project_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      autopilot INTEGER NOT NULL DEFAULT 1,
      chief_session_id TEXT NOT NULL DEFAULT '',
      active_run_id TEXT NOT NULL DEFAULT '',
      is_running INTEGER NOT NULL DEFAULT 0,
      last_digest_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      is_user_named INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      brief_json TEXT NOT NULL DEFAULT '{}',
      last_error TEXT NOT NULL DEFAULT '',
      active_config_id TEXT NOT NULL DEFAULT '',
      chief_idle_json TEXT NOT NULL DEFAULT '{}',
      chief_context_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE topic_messages (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      todo_id TEXT NOT NULL DEFAULT '',
      question_todo_id TEXT NOT NULL DEFAULT '',
      progress_notice TEXT NOT NULL DEFAULT '',
      tools_json TEXT NOT NULL DEFAULT '[]',
      host_message_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      client_nonce TEXT NOT NULL DEFAULT '',
      send_error TEXT NOT NULL DEFAULT '',
      seq INTEGER NOT NULL DEFAULT 0,
      pending_bind INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE todos (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      project_id TEXT NOT NULL,
      topic_id TEXT NOT NULL DEFAULT '',
      number INTEGER NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'feature',
      phase TEXT NOT NULL DEFAULT 'todo',
      gate_owner TEXT NOT NULL DEFAULT 'none',
      gate_kind TEXT NOT NULL DEFAULT 'none',
      with_plan INTEGER NOT NULL DEFAULT 0,
      agent_id TEXT NOT NULL DEFAULT '',
      reviewer_id TEXT NOT NULL DEFAULT '',
      engine TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL DEFAULT '',
      worktree_path TEXT NOT NULL DEFAULT '',
      base_commit TEXT NOT NULL DEFAULT '',
      snapshot_sha TEXT NOT NULL DEFAULT '',
      build_session_id TEXT NOT NULL DEFAULT '',
      build_run_id TEXT NOT NULL DEFAULT '',
      review_session_id TEXT NOT NULL DEFAULT '',
      review_run_id TEXT NOT NULL DEFAULT '',
      spec TEXT NOT NULL DEFAULT '',
      plan TEXT NOT NULL DEFAULT '',
      evidence_json TEXT NOT NULL DEFAULT '{}',
      question_json TEXT NOT NULL DEFAULT '{}',
      diffs_json TEXT NOT NULL DEFAULT '[]',
      build_chat_json TEXT NOT NULL DEFAULT '[]',
      timeline_json TEXT NOT NULL DEFAULT '[]',
      last_error TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      active_config_id TEXT NOT NULL DEFAULT '',
      fallback_history_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT 'chief',
      tags_json TEXT NOT NULL DEFAULT '[]',
      reviewed_sha TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE todo_counters (
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      project_id TEXT NOT NULL,
      last_number INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, profile, project_id)
    );

    CREATE TABLE todo_watches (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      topic_id TEXT NOT NULL,
      todo_id TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      wake_on_json TEXT NOT NULL DEFAULT '["gate","done","failed"]',
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE documents (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      project_id TEXT NOT NULL DEFAULT '',
      todo_id TEXT NOT NULL DEFAULT '',
      agent_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      chars INTEGER NOT NULL DEFAULT 0,
      truncated INTEGER NOT NULL DEFAULT 0,
      base_dir TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE quota_providers (
      id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      profile TEXT NOT NULL,
      provider_type TEXT NOT NULL,
      name TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'subscription',
      accent TEXT NOT NULL DEFAULT 'blue',
      enabled INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 10,
      source_mode TEXT NOT NULL DEFAULT 'auto',
      endpoint TEXT NOT NULL DEFAULT '',
      secret_value TEXT NOT NULL DEFAULT '',
      credential_label TEXT NOT NULL DEFAULT '',
      credential_placeholder TEXT NOT NULL DEFAULT '',
      last_snapshot_json TEXT NOT NULL DEFAULT '{}',
      last_checked_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (id, user_id, profile)
    );

    CREATE TABLE config_cooldowns (
      agent_id TEXT NOT NULL,
      config_id TEXT NOT NULL,
      failed_at INTEGER NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      error_text TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (agent_id, config_id)
    );
  `)

  const t0 = 1796000000000

  db.prepare(`
    INSERT INTO settings (
      user_id, profile, max_concurrent_builds, chief_agent_id, updated_at,
      chief_authority_json, default_clone_root, charter, onboarding_completed, github_pat
    ) VALUES (1, 'default', 6, 'chief-a1', ?, '{"canConfigureAgents":true}', '/Users/demo/workspace', 'Work carefully', 1, ?)
  `).run(t0 + 100, TEST_GITHUB_PAT)
  db.exec('UPDATE settings SET quota_auto_refresh_min = 0')

  // Agents: antigravity (fallback + data URL avatar), hermes (with hermes/scoped cfg), codex, claude-code, grok (with grok+qwen cfgs)
  const insertAgent = db.prepare(`
    INSERT INTO agents (
      id, user_id, profile, name, role, engine, mode, provider, model, reasoning_effort,
      system_prompt, read_only, created_at, updated_at, description, api_mode, base_url,
      custom_model, approval_policy, sandbox_mode, memory_enabled, max_turns, model_configs_json,
      auto_fallback, role_label, avatar, model_cooldown_minutes, quota_cooldown_minutes
    ) VALUES (?,1,'default',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `)

  insertAgent.run(
    'chief-a1', '大总管', 'chief', 'antigravity', 'global', '', 'gemini-4-hydrogen-xhigh', 'xhigh',
    '你是大总管', 0, t0 + 1, t0 + 2, '统筹规划', 'anthropic_messages', '', 0,
    'on-request', 'full-access', 1, 24,
    JSON.stringify([
      { id: 'cfg-ag', label: '首选', engine: 'antigravity', mode: 'global', provider: '', model: 'gemini-4-hydrogen-xhigh', reasoningEffort: 'xhigh', apiMode: '', baseUrl: '', customModel: false },
      { id: 'cfg-hm', label: '备选', engine: 'hermes', mode: 'scoped', provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'max', apiMode: 'chat_completions', baseUrl: '', customModel: false },
    ]),
    1, '总管', 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 45, 7200,
  )
  insertAgent.run(
    'builder-h1', '主程', 'builder', 'hermes', 'scoped', 'custom:demo-gw', 'claude-opus-5.5', 'high',
    '主程提示词', 0, t0 + 3, t0 + 4, '写代码', 'anthropic_messages', 'https://example.invalid/v1', 1,
    'never', 'workspace-write', 1, 30,
    JSON.stringify([
      { id: 'cfg-p1', label: '主配置', engine: 'hermes/scoped', mode: 'scoped', provider: 'custom:demo-gw', model: 'claude-opus-5.5', reasoningEffort: 'high', apiMode: 'anthropic_messages', baseUrl: 'https://example.invalid/v1', customModel: true },
    ]),
    1, '主程', 'notion:builder-1', 60, 10080,
  )
  insertAgent.run(
    'reviewer-c1', '审查官', 'reviewer', 'claude-code', 'scoped', 'anthropic', 'claude-sonnet', 'medium',
    '只读审查', 1, t0 + 5, t0 + 6, '代码审查', '', '', 0,
    'never', 'read-only', 1, 16, '[]', 0, '审查', 'preset:reviewer-shield', 30, 1440,
  )
  insertAgent.run(
    'builder-cx1', 'Codex 助手', 'builder', 'codex', 'global', 'openai', 'gpt-5-codex', 'high',
    '', 0, t0 + 7, t0 + 8, '', '', '', 0,
    'never', 'workspace-write', 1, 20, '[]', 1, 'Codex', '', 60, 10080,
  )
  insertAgent.run(
    'research-g1', '网络调研', 'custom', 'grok', 'scoped', 'xai', 'grok-4.7', '',
    '', 0, t0 + 9, t0 + 10, '调研', '', '', 0,
    'on-request', 'read-only', 1, 24,
    JSON.stringify([
      { id: 'cfg-g', label: 'Grok', engine: 'grok', mode: 'scoped', provider: 'xai', model: 'grok-4.7', reasoningEffort: '' },
      { id: 'cfg-q', label: 'Qwen', engine: 'qwen', mode: 'scoped', provider: 'qwen', model: 'qwen-3', reasoningEffort: '' },
    ]),
    1, '调研', 'notion:custom-1', 60, 10080,
  )

  // Projects: blue, teal, unknown accent, empty display_name
  const insertProj = db.prepare(`
    INSERT INTO projects (
      id, user_id, profile, name, monogram, repo_path, default_branch, test_command, description,
      accent, owner_agent_id, reviewer_agent_id, auto_dispatch, auto_answer_routine,
      auto_merge_after_review, require_human_for_deploy, created_at, updated_at,
      github_repo, remote_url, source_type, is_private, display_name, avatar
    ) VALUES (?,1,'default',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `)
  insertProj.run(
    'proj-1', 'alpha', 'AL', '/tmp/alpha', 'main', 'npm test', 'Alpha project',
    'teal', 'builder-h1', 'reviewer-c1', 1, 0, 1, 1, t0 + 10, t0 + 20,
    'org/alpha', 'https://github.com/org/alpha.git', 'github', 1, 'Alpha 工作台', 'data:image/png;base64,AA==',
  )
  insertProj.run(
    'proj-2', 'beta', 'BE', '/tmp/beta', 'develop', 'pytest', 'Beta project',
    'unknown-color', 'builder-cx1', 'reviewer-c1', 0, 1, 0, 1, t0 + 11, t0 + 21,
    '', '', 'local', 0, '', '',
  )

  // Memories
  const insertMem = db.prepare(`
    INSERT INTO memories (
      id, user_id, profile, scope, scope_id, category, title, content,
      pinned, enabled, source, created_at, updated_at, status, source_todo_id,
      promoted_from, promote_reason, promoted_by, promoted_at
    ) VALUES (?,1,'default',?,?,?,?,?,1,1,'chief',?,?,?,'td-1','old','good','chief',?)
  `)
  insertMem.run('mem-1', 'chief', '', 'convention', '总管铁律', '严禁伪造输出', t0 + 30, t0 + 31, 'approved', t0 + 31)
  insertMem.run('mem-2', 'project', 'proj-1', 'architecture', '项目架构', '零外部依赖', t0 + 32, t0 + 33, 'approved', t0 + 33)

  // Topics (1 active, 1 archived)
  const insertTopic = db.prepare(`
    INSERT INTO topics (
      id, user_id, profile, project_id, title, autopilot, chief_session_id, active_run_id,
      is_running, last_digest_at, created_at, updated_at, is_user_named, pinned, archived,
      brief_json, last_error, active_config_id, chief_idle_json, chief_context_json
    ) VALUES (?,1,'default',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `)
  insertTopic.run(
    'topic-1', 'proj-1', '主话题', 1, 'old-sess-1', 'old-run-1', 1, t0 + 40, t0 + 40, t0 + 50,
    1, 1, 0, JSON.stringify({ goal: 'g'.repeat(3000), progress: 'ok', next: 'ship', waitingOptions: [{ id: 'a', label: 'A' }] }),
    'stale error', 'cfg-ag', '{"idle":true}', '{"ctx":1}',
  )
  insertTopic.run(
    'topic-2', 'proj-2', '归档话题', 0, 'old-sess-2', '', 0, 0, t0 + 41, t0 + 51,
    0, 0, 1, '{}', '', '', '{}', '{}',
  )

  // Topic messages (out-of-order insertion to test chronological seq ordering + clamping + kind mapping)
  const insertMsg = db.prepare(`
    INSERT INTO topic_messages (
      id, topic_id, user_id, profile, kind, text, duration_ms, todo_id, question_todo_id,
      progress_notice, tools_json, host_message_id, created_at, attachments_json, client_nonce, send_error, seq, pending_bind
    ) VALUES (?, ?, 1, 'default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `)
  insertMsg.run('msg-2', 'topic-1', 'chief', 'B'.repeat(MAX_TOPIC_MESSAGE_CHARS + 500), 1234, 'td-1', '', 'done', '[{"name":"list_todos"}]', 'hm-2', t0 + 200, '[]', 'n2', '', 2)
  insertMsg.run('msg-1', 'topic-1', 'human', '你好，帮我建卡', 0, '', '', '', '[]', 'hm-1', t0 + 100, '[{"name":"a.txt"}]', 'n1', '', 1)
  insertMsg.run('msg-3', 'topic-1', 'mystery_kind', '未知类型消息', 0, '', 'td-2', '', '[]', '', t0 + 300, '[]', '', 'err1', 3)

  // Todos (with oversized diffs, build_chat, timeline, Markdown plan, evidence_json, question_json)
  const hugeDiffs = [
    { path: 'dist/bundle.min.js', additions: 1, deletions: 0, hunk: '+'.repeat(10000) },
    { path: 'src/big.mjs', additions: 500, deletions: 0, hunk: Array.from({ length: 600 }, (_, i) => `+line ${i} ${'x'.repeat(500)}`).join('\n') },
  ]
  const hugeChat = Array.from({ length: 40 }, (_, i) => ({
    role: 'builder',
    text: `entry-${i}:${'z'.repeat(MAX_CHAT_ENTRY_CHARS + 500)}`,
  }))
  const hugeTimeline = Array.from({ length: 120 }, (_, i) => ({
    time: t0 + i * 1000,
    event: `ev-${i}:${'t'.repeat(MAX_TIMELINE_EVENT_CHARS + 200)}`,
    actor: 'orchestrator',
  }))

  const insertTodo = db.prepare(`
    INSERT INTO todos (
      id, user_id, profile, project_id, topic_id, number, title, kind, phase,
      gate_owner, gate_kind, with_plan, agent_id, reviewer_id, engine, branch, worktree_path,
      base_commit, snapshot_sha, build_session_id, build_run_id, review_session_id, review_run_id,
      spec, plan, evidence_json, question_json, diffs_json, build_chat_json, timeline_json,
      last_error, revision, created_at, updated_at, active_config_id, fallback_history_json,
      created_by, tags_json, reviewed_sha
    ) VALUES (?,1,'default',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `)

  insertTodo.run(
    'td-1', 'proj-1', 'topic-1', 1, '超大载荷任务卡', 'feature', 'done',
    'chief', 'review', 1, 'builder-h1', 'reviewer-c1', 'hermes', 'legacy/proj-1-1', '/tmp/wt-1',
    'base111', 'snap111', 'old-bsess-1', 'old-brun-1', 'old-rsess-1', 'old-rrun-1',
    '实现迁移脚本', '## 方案\n- 第一步',
    JSON.stringify({
      commitSha: 'c111',
      mergedSha: 'm111',
      filesChanged: 2,
      additions: 501,
      deletions: 0,
      testCmd: 'npm test',
      testRc: 0,
      testSummary: 'Passed (rc=0)',
      testFailures: [],
      testFailureCount: 0,
      reviewVerdict: 'approved',
      reviewSummary: 'LGTM',
      acceptance: ['验收项1', '验收项2'],
      idleRetries: 2,
      workerReport: 'done report',
    }),
    JSON.stringify({ active: false, version: 0, title: '', why: '', options: [], answeredText: '' }),
    JSON.stringify(hugeDiffs),
    JSON.stringify(hugeChat),
    JSON.stringify(hugeTimeline),
    '', 3, t0 + 100, t0 + 500, 'cfg-p1', '[]', 'chief', '["migration","core"]', 'rev111',
  )

  insertTodo.run(
    'td-2', 'proj-2', 'topic-2', 1, '带已答问题的卡', 'bug', 'review',
    'none', 'none', 0, 'builder-cx1', 'reviewer-c1', 'codex', 'legacy/proj-2-1', '/tmp/wt-2',
    'base222', '', 'old-bsess-2', '', '', '',
    '修 bug', '',
    JSON.stringify({ reviewVerdict: 'none', reviewSummary: '' }),
    JSON.stringify({ active: false, version: 1, title: '选方案', why: '原因', options: [{ id: 'o1', label: '方案一' }], answeredText: '方案一' }),
    '[]', '[]', '[]', 'boom', 1, t0 + 150, t0 + 600, '', '[]', 'user', '[]', '',
  )

  // Todo counters
  db.prepare('INSERT INTO todo_counters (user_id, profile, project_id, last_number) VALUES (1, ?, ?, ?)').run('default', 'proj-1', 26)
  db.prepare('INSERT INTO todo_counters (user_id, profile, project_id, last_number) VALUES (1, ?, ?, ?)').run('default', 'proj-2', 5)

  // Todo watches: 1 active, 1 duplicate active for same todo_id (older), 1 inactive
  const insertWatch = db.prepare(`
    INSERT INTO todo_watches (id, user_id, profile, topic_id, todo_id, reason, wake_on_json, active, created_at)
    VALUES (?, 1, 'default', ?, ?, ?, '["gate","done","failed"]', ?, ?)
  `)
  insertWatch.run('w-1', 'topic-1', 'td-1', '跟踪最新构建', 1, t0 + 700)
  insertWatch.run('w-dup', 'topic-2', 'td-1', '旧重复 watch', 1, t0 + 650)
  insertWatch.run('w-inactive', 'topic-2', 'td-2', '历史已关闭 watch', 0, t0 + 600)

  // Documents
  db.prepare(`
    INSERT INTO documents (
      id, user_id, profile, project_id, todo_id, agent_id, agent_name, kind, title, text,
      chars, truncated, base_dir, created_at, updated_at
    ) VALUES (?,1,'default',?,?,?,?,?,?,?,?,?,?,?,?)
  `).run('doc-1', 'proj-1', 'td-1', 'reviewer-c1', '审查官', 'review', '审查报告', '# OK', 4, 0, '/tmp/alpha', t0 + 800, t0 + 801)

  // Quota providers (including one with a secret value!)
  const insertQuota = db.prepare(`
    INSERT INTO quota_providers (
      id, user_id, profile, provider_type, name, subtitle, kind, accent, enabled, pinned,
      sort_order, source_mode, endpoint, secret_value, credential_label, credential_placeholder,
      last_snapshot_json, last_checked_at, created_at, updated_at
    ) VALUES (?,1,'default',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `)
  insertQuota.run('deepseek', 'deepseek', 'DeepSeek 余额', 'API', 'balance', 'blue', 1, 1, 1, 'manual', 'https://api.deepseek.com/user/balance', TEST_SECRET_KEY, 'API Key', 'sk-...', '{"balance":12.5}', t0 + 900, t0 + 10, t0 + 900)
  insertQuota.run('codex', 'codex', 'Codex 订阅', 'CLI', 'subscription', 'teal', 1, 0, 2, 'auto', 'https://chatgpt.com/backend-api/wham/usage', '', '', '', '{}', 0, t0 + 11, t0 + 11)
  insertQuota.run('claude', 'claude', 'Claude 订阅', 'CLI', 'subscription', 'violet', 0, 0, 3, 'auto', 'https://api.anthropic.com/api/oauth/usage', '', '', '', '{}', 0, t0 + 12, t0 + 12)

  // Config cooldowns
  db.prepare(`
    INSERT INTO config_cooldowns (agent_id, config_id, failed_at, category, error_text)
    VALUES (?, ?, ?, ?, ?)
  `).run('builder-h1', 'cfg-p1', t0 + 950, 'empty_output', '空响应重试')

  db.close()
}

test('migrate helpers: accent, engine->harness, quota harness, message kind, and CLI args', () => {
  assert.equal(mapAccentToHex('blue'), ACCENT_HEX_MAP.blue)
  assert.equal(mapAccentToHex('TEAL'), '#14b8a6')
  assert.equal(mapAccentToHex('violet'), '#8b5cf6')
  assert.equal(mapAccentToHex('amber'), '#f59e0b')
  assert.equal(mapAccentToHex('#ABCDEF'), '#abcdef')
  assert.equal(mapAccentToHex('unknown-color'), '#3b82f6')

  assert.deepEqual(mapEngineToHarness('hermes'), { harness: 'hermes-acp', fallback: false, originalEngine: 'hermes' })
  assert.deepEqual(mapEngineToHarness('hermes/scoped'), { harness: 'hermes-acp', fallback: false, originalEngine: 'hermes/scoped' })
  assert.deepEqual(mapEngineToHarness('codex'), { harness: 'codex-acp', fallback: false, originalEngine: 'codex' })
  assert.deepEqual(mapEngineToHarness('claude-code'), { harness: 'claude-acp', fallback: false, originalEngine: 'claude-code' })
  assert.deepEqual(mapEngineToHarness('claude'), { harness: 'claude-acp', fallback: false, originalEngine: 'claude' })
  assert.deepEqual(mapEngineToHarness('antigravity'), { harness: 'hermes-acp', fallback: true, originalEngine: 'antigravity' })
  assert.deepEqual(mapEngineToHarness('grok'), { harness: 'hermes-acp', fallback: true, originalEngine: 'grok' })
  assert.deepEqual(mapEngineToHarness('qwen'), { harness: 'hermes-acp', fallback: true, originalEngine: 'qwen' })

  assert.equal(inferQuotaHarness('hermes'), 'hermes-acp')
  assert.equal(inferQuotaHarness('codex'), 'codex-acp')
  assert.equal(inferQuotaHarness('claude'), 'claude-acp')
  assert.equal(inferQuotaHarness('deepseek'), '')

  assert.equal(mapTopicMessageKindToRole('human'), 'user')
  assert.equal(mapTopicMessageKindToRole('chief'), 'chief')
  assert.equal(mapTopicMessageKindToRole('system'), 'system')
  assert.equal(mapTopicMessageKindToRole('unknown_val'), 'system')

  const parsed = parseMigrateArgs(['--src', '/tmp/a.sqlite', '--data-dir', '/tmp/d', '--dry-run', '--force', '--json', '--only', 'projects,agents', '--limit-todos', '10'])
  assert.equal(parsed.src, '/tmp/a.sqlite')
  assert.equal(parsed.dataDir, '/tmp/d')
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.force, true)
  assert.equal(parsed.json, true)
  assert.deepEqual(parsed.only, ['projects', 'agents'])
  assert.equal(parsed.limitTodos, 10)

  assert.throws(() => parseMigrateArgs(['--unknown']), /Unknown argument/)
  assert.throws(() => parseMigrateArgs(['--only', 'bogus_table']), /Unknown table/)
  assert.throws(() => parseMigrateArgs(['--limit-todos', '0']), /positive integer/)
  assert.throws(() => parseMigrateArgs(['--src']), /Missing value/)
  // No built-in source path: the legacy database location is never guessed from the home directory.
  assert.throws(() => migrateFromLegacy({ src: '', dataDir: '/tmp/d' }), /Source database not specified/)
})

test('migrate end-to-end: dry-run, full mapping, budget clamping, secret redaction, idempotency, and guardrails', () => {
  const dir = makeTempRoot('ic-mig-test-')
  try {
    const srcPath = join(dir, 'legacy-src.sqlite')
    const dataDir = join(dir, 'target-data')
    const fakeStudioRoot = join(dir, 'studio-plugins')
    createSyntheticLegacyDb(srcPath)
    const initialSha = sha256File(srcPath)

    // Guard: refuse writing inside studio plugins root
    assert.throws(
      () => migrateFromLegacy({ src: srcPath, dataDir: join(fakeStudioRoot, 'sub'), studioPluginsRoot: fakeStudioRoot }),
      /read-only Studio plugins directory/,
    )

    // 1. Dry-run creates nothing on disk and leaves source sha256 untouched
    const dryReport = migrateFromLegacy({ src: srcPath, dataDir, dryRun: true })
    assert.equal(dryReport.dryRun, true)
    assert.equal(existsSync(join(dataDir, DB_FILENAME)), false)
    assert.equal(dryReport.sourceSha256Before, initialSha)
    assert.equal(dryReport.sourceSha256After, initialSha)
    assert.equal(dryReport.sourceSha256Unchanged, true)
    assert.equal(dryReport.sourceRowCountsUnchanged, true)
    assert.equal(dryReport.tables.find(t => t.table === 'agents').inserted, 5)
    assert.equal(dryReport.tables.find(t => t.table === 'todo_watches').inserted, 1)
    assert.equal(dryReport.tables.find(t => t.table === 'todo_watches').skippedRows, 2)
    // #138 the dry-run already says where the legacy chief-scope memory will land
    assert.deepEqual(dryReport.memoryScopes, { chiefAgentId: 'chief-a1', sourceChiefId: 'chief-a1', chiefMappedToAgent: 1, chiefDeferred: 0, unknown: [] })
    assert.deepEqual(dryReport.warnings, [])

    // Secret must never leak into JSON or human report
    const dryJson = JSON.stringify(dryReport)
    const dryHuman = formatHumanReport(dryReport)
    assert.match(dryHuman, /^=== WishRun 数据迁移报告 \(DRY-RUN 演练\) ===/, '#81 report title uses the display brand')
    assert.match(dryHuman, /chief -> agent:chief-a1: 1 条 \(源库总管 chief-a1\)\n {2}- chief 暂留待内核修复: 0 条/)
    assert.match(dryHuman, /告警 \(warnings: 0\):\n {2}\(无\)/)
    assert.equal(dryJson.includes(TEST_SECRET_KEY), false)
    assert.equal(dryHuman.includes(TEST_SECRET_KEY), false)
    assert.equal(dryJson.includes(TEST_GITHUB_PAT), false)
    assert.equal(dryHuman.includes(TEST_GITHUB_PAT), false)

    // Put a sibling file in dataDir to confirm migration never deletes sibling files
    const siblingDir = mkdtempSync(join(dir, 'data-'))
    const siblingLegacy = join(siblingDir, 'legacy-plugin.sqlite')
    writeFileSync(siblingLegacy, 'legacy-keep-me')

    // 2. Real migration
    const report = migrateFromLegacy({ src: srcPath, dataDir: siblingDir })
    assert.equal(report.ok, true)
    assert.equal(report.dryRun, false)
    assert.equal(report.sourceReadOnly, true)
    assert.equal(report.sourceSha256Before, initialSha)
    assert.equal(report.sourceSha256After, initialSha)
    assert.equal(report.sourceSha256Unchanged, true)
    assert.equal(report.sourceRowCountsUnchanged, true)
    assert.ok(report.targetBytes > 0)
    assert.equal(existsSync(siblingLegacy), true)

    // Verify table counts match expected
    const byTable = Object.fromEntries(report.tables.map(t => [t.table, t]))
    assert.equal(byTable.agents.source, 5)
    assert.equal(byTable.agents.target, 5)
    assert.equal(byTable.settings.target, 1)
    assert.equal(byTable.projects.source, 2)
    assert.equal(byTable.projects.target, 2)
    assert.equal(byTable.memories.source, 2)
    assert.equal(byTable.memories.target, 2)
    assert.equal(byTable.topics.source, 2)
    assert.equal(byTable.topics.target, 2)
    assert.equal(byTable.topic_messages.source, 3)
    assert.equal(byTable.topic_messages.target, 3)
    assert.equal(byTable.todos.source, 2)
    assert.equal(byTable.todos.target, 2)
    assert.equal(byTable.todo_counters.source, 2)
    assert.equal(byTable.todo_counters.target, 2)
    assert.equal(byTable.todo_watches.source, 3)
    assert.equal(byTable.todo_watches.target, 1)
    assert.equal(byTable.todo_watches.skippedRows, 2)
    assert.equal(byTable.documents.source, 1)
    assert.equal(byTable.documents.target, 1)
    assert.equal(byTable.quota_providers.source, 3)
    assert.equal(byTable.quota_providers.target, 3)
    assert.equal(byTable.config_cooldowns.source, 1)
    assert.equal(byTable.config_cooldowns.target, 1)
    assert.deepEqual(report.memoryScopes, dryReport.memoryScopes, '#138 full migration: dry-run and real run name the same chief (the migrated one)')

    // Verify engineFallbacks list antigravity, grok, qwen
    const fallbackEngines = report.engineFallbacks.map(f => `${f.scope}:${f.agentId}:${f.originalEngine}`)
    assert.ok(fallbackEngines.includes('agent:chief-a1:antigravity'))
    assert.ok(fallbackEngines.includes('modelConfig:chief-a1:antigravity'))
    assert.ok(fallbackEngines.includes('agent:research-g1:grok'))
    assert.ok(fallbackEngines.includes('modelConfig:research-g1:grok'))
    assert.ok(fallbackEngines.includes('modelConfig:research-g1:qwen'))

    // Verify budget clamping shrunk oversized todo payloads
    assert.ok(report.budgetMetrics.diffsBytesAfter < report.budgetMetrics.diffsBytesBefore)
    assert.ok(report.budgetMetrics.buildChatBytesAfter < report.budgetMetrics.buildChatBytesBefore)
    assert.ok(report.budgetMetrics.timelineBytesAfter < report.budgetMetrics.timelineBytesBefore)

    // Verify skipped includes expected source-only and unmapped evidence fields
    const skippedKeys = new Set(report.skipped.map(s => `${s.table}.${s.field}`))
    for (const expected of [
      'projects.require_human_for_deploy',
      'agents.mode',
      'agents.api_mode',
      'agents.memory_enabled',
      'agents.max_turns',
      'agents.avatar(data-url)',
      'agents.model_configs_json[].mode',
      'agents.model_configs_json[].apiMode',
      'memories.pinned',
      'topics.chief_session_id',
      'todos.build_session_id',
      'todos.evidence_json.idleRetries',
      'todos.evidence_json.workerReport',
      'todo_watches.wake_on_json',
      'quota_providers.kind',
      'settings.chief_authority_json',
    ]) {
      assert.ok(skippedKeys.has(expected), `expected skipped entry ${expected}`)
    }

    // Open target DB via openCoreDb and inspect mapped data in detail
    const core = openCoreDb({ dataDir: siblingDir })
    try {
      const settings = core.getSettings()
      assert.equal(settings.chiefAgentId, 'chief-a1')
      assert.equal(settings.maxConcurrentBuilds, 6)
      assert.equal(settings.quotaAutoRefreshMin, 0)
      assert.equal(settings.defaultHarness, 'hermes-acp')
      assert.equal(settings.defaultCloneRoot, '/Users/demo/workspace')
      assert.equal(settings.charter, 'Work carefully')
      assert.equal(settings.onboardingCompleted, true)

      const p1 = core.getProject('proj-1')
      assert.equal(p1.displayName, 'Alpha 工作台')
      assert.equal(p1.accent, '#14b8a6')
      assert.equal(p1.autoMergeAfterReview, true)
      const p2 = core.getProject('proj-2')
      assert.equal(p2.displayName, 'beta')
      assert.equal(p2.accent, '#3b82f6')

      const chief = core.getAgent('chief-a1')
      assert.equal(chief.harness, 'hermes-acp')
      assert.equal(chief.authMode, 'native')
      assert.equal(chief.avatar, '') // data URL skipped
      assert.equal(chief.isBuiltin, true)
      assert.equal(chief.modelConfigs.length, 2)
      assert.equal(chief.modelConfigs[0].harness, 'hermes-acp')
      assert.equal(chief.modelConfigs[0].authMode, 'native')
      assert.equal(chief.modelConfigs[0].effort, 'xhigh')
      assert.equal('mode' in chief.modelConfigs[0], false)

      const builder = core.getAgent('builder-h1')
      assert.equal(builder.harness, 'hermes-acp')
      assert.equal(builder.avatar, 'notion:builder-1')
      assert.equal(builder.customModel, true)
      assert.equal(builder.cooldowns.length, 1)
      assert.equal(builder.cooldowns[0].reason, '空响应重试')

      const reviewer = core.getAgent('reviewer-c1')
      assert.equal(reviewer.harness, 'claude-acp')
      assert.equal(reviewer.authMode, 'native')
      assert.equal(reviewer.sandbox, 'read-only')

      const codex = core.getAgent('builder-cx1')
      assert.equal(codex.harness, 'codex-acp')

      // #138 memories: the legacy chief scope becomes the migrated chief's own memory, the project row is untouched
      const mem1 = core.getMemory('mem-1')
      assert.equal(mem1.scope, 'agent')
      assert.equal(mem1.scopeId, settings.chiefAgentId)
      assert.equal(mem1.status, 'approved')
      const mem2 = core.getMemory('mem-2')
      assert.equal(mem2.scope, 'project')
      assert.equal(mem2.scopeId, 'proj-1')
      assert.equal(core.memoryOverview().byScope.other, 0)
      assert.deepEqual(core.legacyChiefMemoryRepair, { repaired: 0, deferred: 0, chiefAgentId: '' }, 'nothing left for the open-time repair')
      assert.deepEqual(core.listInjectableMemories({ projectId: 'proj-1', agentId: 'chief-a1' }).map(m => m.id).sort(), ['mem-1', 'mem-2'])
      assert.deepEqual(core.listInjectableMemories({ projectId: 'proj-1', agentId: 'builder-h1' }).map(m => m.id), ['mem-2'])

      // Topics: runtime fields cleared, brief clamped
      const top1 = core.getTopic('topic-1')
      assert.equal(top1.chiefAgentId, 'chief-a1')
      assert.equal(top1.sessionId, '')
      assert.equal(top1.running, false)
      assert.equal(top1.activeRunId, '')
      assert.ok(top1.brief.goal.length <= 2000)

      // Topic messages: chronological seq order, kind->role, content clamped, meta preserved
      const msgs = core.listTopicMessages('topic-1', { limit: 10 }).messages
      assert.equal(msgs.length, 3)
      assert.deepEqual(msgs.map(m => m.id), ['msg-1', 'msg-2', 'msg-3'])
      assert.deepEqual(msgs.map(m => m.role), ['user', 'chief', 'system'])
      assert.ok(msgs[0].seq < msgs[1].seq && msgs[1].seq < msgs[2].seq)
      assert.equal(msgs[1].content.length, MAX_TOPIC_MESSAGE_CHARS)
      assert.equal(msgs[1].meta.durationMs, 1234)
      assert.equal(msgs[1].meta.todoId, 'td-1')
      assert.equal(msgs[2].meta.kind, 'mystery_kind')
      assert.equal(msgs[2].meta.sendError, 'err1')

      // Todos: budget clamped, evidence mapped, runtime sessions cleared
      const td1 = core.getTodo('td-1')
      assert.equal(td1.sessionId, '')
      assert.equal(td1.reviewSessionId, '')
      assert.equal(td1.reviewerAgentId, 'reviewer-c1')
      assert.equal(td1.branchName, 'legacy/proj-1-1')
      assert.equal(td1.baseSha, 'base111')
      assert.equal(td1.reviewSha, 'rev111')
      assert.equal(td1.mergeCommitSha, 'm111')
      assert.equal(td1.plan.text, '## 方案\n- 第一步')
      assert.equal(td1.question, null) // empty placeholder collapsed to null
      assert.equal(td1.diffs[0].generated, true)
      assert.equal(td1.diffs[0].hunk, '')
      assert.ok(Buffer.byteLength(JSON.stringify(td1.diffs), 'utf8') <= DIFF_JSON_BUDGET)
      assert.equal(td1.buildChat.length, MAX_CHAT_ENTRIES)
      assert.ok(td1.buildChat.every(c => c.text.length <= MAX_CHAT_ENTRY_CHARS))
      assert.equal(td1.timeline.length, MAX_TIMELINE_ENTRIES)
      assert.ok(td1.timeline.every(e => typeof e.at === 'number' && e.event.length <= MAX_TIMELINE_EVENT_CHARS))
      assert.equal(td1.testGate.executed, true)
      assert.equal(td1.testGate.exitCode, 0)
      assert.equal(td1.review.verdict, 'APPROVED')
      assert.deepEqual(td1.acceptance, ['验收项1', '验收项2'])

      const td2 = core.getTodo('td-2')
      assert.equal(td2.review, null) // reviewVerdict='none' + empty summary -> null
      assert.ok(td2.question && td2.question.answeredAt > 0)
      assert.equal(td2.baseBranch, 'develop')

      // Counters: last_number + 1
      const c1 = core.db.prepare('SELECT next_number FROM todo_counters WHERE project_id = ?').get('proj-1')
      assert.equal(c1.next_number, 27)

      // Watches: only active=1 and latest for duplicate todo_id
      const watches = core.listTodoWatches()
      assert.equal(watches.length, 1)
      assert.equal(watches[0].todoId, 'td-1')
      assert.equal(watches[0].topicId, 'topic-1')
      assert.equal(watches[0].reason, '跟踪最新构建')

      // Documents
      const doc1 = core.getDocument('doc-1')
      assert.equal(doc1.content, '# OK')
      assert.equal(doc1.topicId, '')
      assert.equal(doc1.meta.agentName, '审查官')
      assert.equal(doc1.meta.chars, 4)

      // Quota providers: secret copied into api_key, never in report
      const qDeep = core.getQuotaProvider('deepseek')
      assert.equal(qDeep.apiKey, TEST_SECRET_KEY)
      assert.equal(qDeep.authMode, 'native')
      assert.equal(qDeep.harness, '')
      assert.equal(core.getQuotaProvider('codex').harness, 'codex-acp')
      assert.equal(core.getQuotaProvider('claude').harness, 'claude-acp')
    } finally {
      core.close()
    }

    // 3. Guard: re-run without --force must fail and leave DB untouched
    assert.throws(
      () => migrateFromLegacy({ src: srcPath, dataDir: siblingDir }),
      /already exists.*--force/,
    )

    // 4. OS-level read-only source file + idempotency: re-run WITH --force yields 0 inserted, 0 updated, all unchanged
    const seqBefore = (() => {
      const c = openCoreDb({ dataDir: siblingDir })
      try { return c.listTopicMessages('topic-1', { limit: 10 }).messages.map(m => m.seq) } finally { c.close() }
    })()
    chmodSync(srcPath, 0o444)
    const rerun = migrateFromLegacy({ src: srcPath, dataDir: siblingDir, force: true })
    chmodSync(srcPath, 0o644)
    for (const t of rerun.tables) {
      assert.equal(t.inserted, 0, `${t.table} inserted on rerun should be 0`)
      assert.equal(t.updated, 0, `${t.table} updated on rerun should be 0`)
      assert.equal(t.unchanged, t.target, `${t.table} unchanged should equal target count`)
    }
    assert.equal(rerun.sourceSha256Unchanged, true)
    const seqAfter = (() => {
      const c = openCoreDb({ dataDir: siblingDir })
      try { return c.listTopicMessages('topic-1', { limit: 10 }).messages.map(m => m.seq) } finally { c.close() }
    })()
    assert.deepEqual(seqAfter, seqBefore)

    // 5. Incremental update: modify 1 project in source and re-run with --only projects --force
    const srcEdit = new DatabaseSync(srcPath)
    srcEdit.prepare('UPDATE projects SET description = ? WHERE id = ?').run('Alpha updated', 'proj-1')
    srcEdit.close()
    const updReport = migrateFromLegacy({ src: srcPath, dataDir: siblingDir, force: true, only: ['projects'] })
    assert.equal(updReport.tables.length, 1)
    assert.equal(updReport.tables[0].table, 'projects')
    assert.equal(updReport.tables[0].inserted, 0)
    assert.equal(updReport.tables[0].updated, 1)
    assert.equal(updReport.tables[0].unchanged, 1)
    const coreAfter = openCoreDb({ dataDir: siblingDir })
    try {
      assert.equal(coreAfter.getProject('proj-1').description, 'Alpha updated')
    } finally {
      coreAfter.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate resilience: skips missing target columns without aborting and lists them in skipped[]', () => {
  const dir = makeTempRoot('ic-mig-missingcol-')
  try {
    const srcPath = join(dir, 'src.sqlite')
    const dataDir = join(dir, 'data')
    createSyntheticLegacyDb(srcPath)

    // Initialize target DB then drop two non-PK columns to simulate older target schema
    const core = openCoreDb({ dataDir })
    core.db.exec('ALTER TABLE projects DROP COLUMN remote_url')
    core.db.exec('ALTER TABLE todos DROP COLUMN review_sha')
    core.close()

    const report = migrateFromLegacy({ src: srcPath, dataDir, force: true })
    assert.equal(report.ok, true)
    const skippedKeys = new Set(report.skipped.map(s => `${s.table}.${s.field}`))
    assert.ok(skippedKeys.has('projects.remote_url'))
    assert.ok(skippedKeys.has('todos.review_sha'))
    assert.equal(report.tables.find(t => t.table === 'projects').target, 2)
    assert.equal(report.tables.find(t => t.table === 'todos').target, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// #50 a --force re-run used to overwrite the counter with source last_number+1, dropping it below the
// target's own cards (native cards created after the first migration) -> the next card reused a number.
test('#50 migrate --force never lowers todo_counters below the target counter or MAX(number)+1', () => {
  const dir = makeTempRoot('ic-mig-k50-')
  try {
    const srcPath = join(dir, 'src.sqlite')
    const dataDir = join(dir, 'data')
    createSyntheticLegacyDb(srcPath) // proj-1 last_number 26, proj-2 last_number 5
    migrateFromLegacy({ src: srcPath, dataDir })

    const core = openCoreDb({ dataDir })
    try {
      // proj-1: target counter ran ahead (native cards #27..#30 created after the first migration).
      for (let i = 0; i < 4; i += 1) core.createTodo({ projectId: 'proj-1', title: `native ${i}` })
      // proj-2: native cards #6, #7, then the counter is left behind the target's max (an older migration).
      core.createTodo({ projectId: 'proj-2', title: 'native a' })
      core.createTodo({ projectId: 'proj-2', title: 'native b' })
      core.db.prepare("UPDATE todo_counters SET next_number = 3 WHERE project_id = 'proj-2'").run()
    } finally { core.close() }

    const dry = migrateFromLegacy({ src: srcPath, dataDir, force: true, dryRun: true })
    assert.equal(dry.ok, true)
    migrateFromLegacy({ src: srcPath, dataDir, force: true })

    const after = openCoreDb({ dataDir })
    try {
      const counter = pid => Number(after.db.prepare('SELECT next_number FROM todo_counters WHERE project_id = ?').get(pid).next_number)
      assert.equal(counter('proj-1'), 31, 'kept the target counter (31), not source last_number+1 (27)')
      assert.equal(counter('proj-2'), 8, 'max(source 5+1, target counter 3, target MAX 7 + 1)')
      const next = after.createTodo({ projectId: 'proj-1', title: 'after re-run' })
      assert.equal(next.number, 31)
      const dups = after.db.prepare('SELECT project_id, number, COUNT(*) AS n FROM todos GROUP BY project_id, number HAVING n > 1').all()
      assert.deepEqual(dups.map(r => ({ ...r })), [])
    } finally { after.close() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate CLI subprocess: --json, --only, --limit-todos, and main.mjs --no-engine --rpc get-state', () => {
  const dir = makeTempRoot('ic-mig-cli-')
  try {
    const srcPath = join(dir, 'src.sqlite')
    const dataDir = join(dir, 'data')
    const wsDir = join(dir, 'ws')
    createSyntheticLegacyDb(srcPath)

    // --help exits 0
    const helpRes = spawnSync(process.execPath, [MIGRATE_SCRIPT, '--help'], { encoding: 'utf8' })
    assert.equal(helpRes.status, 0)
    assert.match(helpRes.stdout, /--dry-run/)

    // --limit-todos 1 with --json
    const limitedDir = join(dir, 'limited')
    const limRes = spawnSync(
      process.execPath,
      [MIGRATE_SCRIPT, '--src', srcPath, '--data-dir', limitedDir, '--limit-todos', '1', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(limRes.status, 0, limRes.stderr)
    const limReport = JSON.parse(limRes.stdout)
    assert.equal(limReport.tables.find(t => t.table === 'todos').target, 1)
    assert.equal(limReport.tables.find(t => t.table === 'todos').skippedRows, 1)
    assert.equal(limRes.stdout.includes(TEST_SECRET_KEY), false)

    // Full migration via CLI
    const runRes = spawnSync(
      process.execPath,
      [MIGRATE_SCRIPT, '--src', srcPath, '--data-dir', dataDir, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(runRes.status, 0, runRes.stderr)
    const runReport = JSON.parse(runRes.stdout)
    assert.equal(runReport.sourceSha256Unchanged, true)

    // Verify independent workbench main.mjs can read migrated data via --no-engine --rpc get-state
    const stateRes = spawnSync(
      process.execPath,
      [MAIN_SCRIPT, '--data-dir', dataDir, '--workspace', wsDir, '--no-engine', '--rpc', 'get-state'],
      { encoding: 'utf8', env: { ...process.env, HERMES_HOME: join(dir, 'empty-hermes') } },
    )
    assert.equal(stateRes.status, 0, stateRes.stderr)
    const state = JSON.parse(stateRes.stdout)
    assert.equal(state.brand, 'WishRun')
    assert.equal(state.settings.chiefAgentId, 'chief-a1')
    assert.equal(state.projects.length, 2)
    assert.equal(state.agents.length, 5)
    assert.equal(state.topics.length, 1) // includeArchived defaults to false (1 active, 1 archived)
    assert.equal(state.todos.length, 2)
    assert.equal(state.quotaProviders.length, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- #138 legacy memory scope 'chief' ----
// The legacy host read scope='chief' memories in the chief session only. The target injects
// global / project / agent, so a row copied verbatim was visible in the knowledge page and read by nobody.

const quietLog = { info() {}, warn() {}, error() {}, debug() {} }

// Records every prompt handed to the engine; runs never finish on their own.
function recordingRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  const ensure = id => {
    if (!sessions.has(id)) sessions.set(id, { id, running: false, messages: [] })
    return sessions.get(id)
  }
  return {
    runs,
    createSession() { seq += 1; const id = `sess-${seq}`; ensure(id); return { id } },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) { ensure(sessionId).running = true; seq += 1; runs.push({ sessionId, prompt: String(prompt) }); return { run_id: `run-${seq}` } },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()],
  }
}

// Every column of every memory row, read through a connection of its own (never through openCoreDb).
function readMemoryRows(dataDir) {
  const raw = new DatabaseSync(join(dataDir, DB_FILENAME), { readOnly: true })
  try {
    return raw.prepare('SELECT * FROM memories ORDER BY id').all().map(r => ({ ...r }))
  } finally {
    raw.close()
  }
}

test('#138 migrate: chief-scope memories go to the migrated chief agent, global/project/agent stay, unknown scopes are reported', () => {
  const dir = makeTempRoot('ic-mig-k138-')
  try {
    const srcPath = join(dir, 'src.sqlite')
    const dataDir = join(dir, 'data')
    createSyntheticLegacyDb(srcPath) // mem-1 chief (approved), mem-2 project/proj-1
    const src = new DatabaseSync(srcPath)
    const add = src.prepare(`
      INSERT INTO memories (id, user_id, profile, scope, scope_id, category, title, content, created_at, updated_at, status)
      VALUES (?, 1, 'default', ?, ?, 'convention', ?, ?, ?, ?, ?)
    `)
    add.run('mem-3', 'global', '', '全局约定', '回复用简体中文', 10, 11, 'approved')
    add.run('mem-4', 'agent', 'builder-h1', '主程习惯', '先跑门禁再交付', 12, 13, 'approved')
    add.run('mem-5', 'chief', 'stale-owner', '待审总管记忆', '尚未批准', 14, 15, 'pending')
    add.run('mem-6', 'team', '', '团队口径 A', 'a', 16, 17, 'approved')
    add.run('mem-7', 'team', 'squad-1', '团队口径 B', 'b', 18, 19, 'approved')
    add.run('mem-8', ' Workspace ', '', '空间口径', 'c', 20, 21, 'approved')
    add.run('mem-9', '', '', '空作用域', 'd', 22, 23, 'approved')
    src.close()

    const expectedScopes = {
      chiefAgentId: 'chief-a1',
      sourceChiefId: 'chief-a1',
      chiefMappedToAgent: 2,
      chiefDeferred: 0,
      unknown: [{ scope: 'Workspace', count: 1 }, { scope: 'team', count: 2 }],
    }

    // Dry-run: same numbers, nothing written
    const dry = migrateFromLegacy({ src: srcPath, dataDir, dryRun: true })
    assert.equal(existsSync(join(dataDir, DB_FILENAME)), false)
    assert.deepEqual(dry.memoryScopes, expectedScopes)
    assert.deepEqual(dry.warnings.map(w => `${w.table}.${w.field}=${w.value} x${w.count}`), ['memories.scope=Workspace x1', 'memories.scope=team x2'])
    assert.ok(dry.warnings.every(w => /原值保留/.test(w.reason)))
    const human = formatHumanReport(dry)
    assert.match(human, /chief -> agent:chief-a1: 2 条/)
    assert.match(human, /未识别作用域: 3 条 \(2 种/)
    assert.match(human, /告警 \(warnings: 2\):/)
    assert.match(human, /memories\.scope=team x2: 未识别的记忆作用域/)

    const report = migrateFromLegacy({ src: srcPath, dataDir })
    assert.deepEqual(report.memoryScopes, expectedScopes)
    assert.equal(report.warnings.length, 2)
    assert.equal(report.tables.find(t => t.table === 'memories').target, 9, 'no memory row is dropped')

    const core = openCoreDb({ dataDir })
    try {
      const rows = core.db.prepare('SELECT id, scope, scope_id, status FROM memories ORDER BY id').all().map(r => ({ ...r }))
      assert.deepEqual(rows, [
        { id: 'mem-1', scope: 'agent', scope_id: 'chief-a1', status: 'approved' },
        { id: 'mem-2', scope: 'project', scope_id: 'proj-1', status: 'approved' },
        { id: 'mem-3', scope: 'global', scope_id: '', status: 'approved' },
        { id: 'mem-4', scope: 'agent', scope_id: 'builder-h1', status: 'approved' },
        { id: 'mem-5', scope: 'agent', scope_id: 'chief-a1', status: 'pending' },
        { id: 'mem-6', scope: 'team', scope_id: '', status: 'approved' },
        { id: 'mem-7', scope: 'team', scope_id: 'squad-1', status: 'approved' },
        { id: 'mem-8', scope: 'Workspace', scope_id: '', status: 'approved' },
        { id: 'mem-9', scope: 'global', scope_id: '', status: 'approved' },
      ])
      assert.equal(core.getSettings().chiefAgentId, 'chief-a1', 'the memories point at the chief the settings name')
      assert.deepEqual(core.legacyChiefMemoryRepair, { repaired: 0, deferred: 0, chiefAgentId: '' })
      const ids = filter => core.listInjectableMemories(filter).map(m => m.id).sort()
      assert.deepEqual(ids({ projectId: 'proj-1', agentId: 'chief-a1' }), ['mem-1', 'mem-2', 'mem-3', 'mem-9'], 'chief: its own approved row, never the pending one')
      assert.deepEqual(ids({ projectId: 'proj-1', agentId: 'builder-h1' }), ['mem-2', 'mem-3', 'mem-4', 'mem-9'], 'builder: unchanged scope range')
      assert.deepEqual(core.memoryOverview().byScope, { global: 2, project: 1, agent: 3, other: 3 })
    } finally {
      core.close()
    }

    // Idempotent: the same source again changes nothing and reports the same mapping
    const rerun = migrateFromLegacy({ src: srcPath, dataDir, force: true })
    const mem = rerun.tables.find(t => t.table === 'memories')
    assert.deepEqual([mem.inserted, mem.updated, mem.unchanged], [0, 0, 9])
    assert.deepEqual(rerun.memoryScopes, expectedScopes)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#138 already-migrated database: kernel start hands leftover chief-scope memories to the chief once, a restart changes nothing', async () => {
  const dir = makeTempRoot('ic-mig-k138-repair-')
  let engine = null
  try {
    const srcPath = join(dir, 'src.sqlite')
    const dataDir = join(dir, 'data')
    const wsDir = join(dir, 'ws')
    createSyntheticLegacyDb(srcPath)
    migrateFromLegacy({ src: srcPath, dataDir })

    // What the script wrote before #138: the scope copied verbatim with an empty scope_id.
    const stale = new DatabaseSync(join(dataDir, DB_FILENAME))
    stale.prepare("UPDATE memories SET scope = 'chief', scope_id = '' WHERE id = 'mem-1'").run()
    const add = stale.prepare(`
      INSERT INTO memories (id, scope, scope_id, category, title, content, status, created_at, updated_at)
      VALUES (?, ?, ?, 'convention', ?, ?, ?, ?, ?)
    `)
    add.run('mem-old-pending', 'chief', '', '待审总管记忆', '尚未批准的口径', 'pending', 40, 41)
    add.run('mem-global', 'global', '', '全局约定', '回复用简体中文', 'approved', 42, 43)
    add.run('mem-builder', 'agent', 'builder-h1', '主程习惯', '先跑门禁再交付', 'approved', 44, 45)
    add.run('mem-team', 'team', '', '团队口径', '未识别作用域保持原样', 'approved', 46, 47)
    stale.close()
    const before = readMemoryRows(dataDir)
    assert.deepEqual(before.filter(r => r.scope === 'chief').map(r => r.id), ['mem-1', 'mem-old-pending'])

    // 1. Real kernel entry (main.mjs) opens the database: the repair happens on the way in.
    const listRes = spawnSync(
      process.execPath,
      [MAIN_SCRIPT, '--data-dir', dataDir, '--workspace', wsDir, '--no-engine', '--rpc', 'list-memories'],
      { encoding: 'utf8', env: { ...process.env, HERMES_HOME: join(dir, 'empty-hermes') } },
    )
    assert.equal(listRes.status, 0, listRes.stderr)
    const listed = Object.fromEntries(JSON.parse(listRes.stdout).memories.map(m => [m.id, `${m.scope}:${m.scopeId}`]))
    assert.equal(listed['mem-1'], 'agent:chief-a1')
    assert.equal(listed['mem-old-pending'], 'agent:chief-a1')
    assert.equal(listed['mem-team'], 'team:')

    // Only scope / scope_id of the chief rows moved; every other column and every other row is byte-identical.
    const repaired = readMemoryRows(dataDir)
    assert.deepEqual(repaired, before.map(r => (r.scope === 'chief' ? { ...r, scope: 'agent', scope_id: 'chief-a1' } : r)))

    // 2. Restart (in-process kernel): nothing left to repair, nothing rewritten.
    const runtime = recordingRuntime()
    engine = createCoreEngine({ dataDir, workspaceDir: wsDir, runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quietLog })
    assert.deepEqual(engine.db.legacyChiefMemoryRepair, { repaired: 0, deferred: 0, chiefAgentId: '' })
    assert.deepEqual(readMemoryRows(dataDir), repaired)

    const overview = engine.db.memoryOverview()
    assert.deepEqual(overview.byScope, { global: 1, project: 1, agent: 3, other: 1 }, 'only the unrecognised team row is still counted as other')
    const ids = filter => engine.db.listInjectableMemories(filter).map(m => m.id).sort()
    assert.deepEqual(ids({ projectId: 'proj-1', agentId: 'chief-a1' }), ['mem-1', 'mem-2', 'mem-global'])
    assert.deepEqual(ids({ projectId: 'proj-1', agentId: 'builder-h1' }), ['mem-2', 'mem-builder', 'mem-global'], 'other agents never receive the chief memory')
    assert.deepEqual(ids({ projectId: 'proj-2', agentId: 'reviewer-c1' }), ['mem-global'])
    const builderHome = engine.db.selectMemoryHome({ projectId: 'proj-1', agentId: 'builder-h1', seed: false }).text
    assert.match(builderHome, /先跑门禁再交付/)
    assert.doesNotMatch(builderHome, /严禁伪造输出/)

    // The migrated chief topic gets the memory in its first prompt (memory home), without the pending / foreign rows.
    await engine.orchestrator.sendTopicMessage({ topicId: 'topic-1', content: '#138 第一轮' })
    const prompt = runtime.runs.at(-1).prompt
    assert.match(prompt, /记忆首页/)
    assert.ok(prompt.includes('mem-1') && prompt.includes('严禁伪造输出'), 'the legacy chief memory reaches the chief prompt')
    assert.ok(prompt.includes('零外部依赖') && prompt.includes('回复用简体中文'), 'project and global memories still injected')
    assert.equal(prompt.includes('尚未批准的口径'), false, 'pending stays in the review queue')
    assert.equal(prompt.includes('先跑门禁再交付'), false, 'another agent\'s memory stays out')
    assert.equal(prompt.includes('未识别作用域保持原样'), false, 'unknown scopes are not widened')

    // 3. Restart again: still a no-op, the table is exactly what the previous run left.
    const beforeRestart = readMemoryRows(dataDir)
    await engine.dispose()
    engine = createCoreEngine({ dataDir, workspaceDir: wsDir, runtime: recordingRuntime(), adapters: new Map(), defaultHarness: 'hermes-acp', log: quietLog })
    assert.deepEqual(engine.db.legacyChiefMemoryRepair, { repaired: 0, deferred: 0, chiefAgentId: '' })
    assert.deepEqual(readMemoryRows(dataDir), beforeRestart)
  } finally {
    await engine?.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#138 open-time repair uses the chief the kernel resolves, and waits when no chief exists', () => {
  const dir = makeTempRoot('ic-k138-chief-')
  try {
    // A kernel database (not a migration) that still carries one legacy chief-scope row.
    const seed = (name, prepare) => {
      const dataDir = join(dir, name)
      const core = openCoreDb({ dataDir })
      try { prepare?.(core) } finally { core.close() }
      const raw = new DatabaseSync(join(dataDir, DB_FILENAME))
      raw.prepare(`
        INSERT INTO memories (id, scope, scope_id, category, title, content, status, created_at, updated_at)
        VALUES ('legacy-chief', 'chief', '', 'convention', '旧总管约定', '总管专属口径', 'approved', 1, 2)
      `).run()
      raw.close()
      return dataDir
    }
    const open = (dataDir, then) => {
      const core = openCoreDb({ dataDir })
      try {
        then?.(core)
        const m = core.getMemory('legacy-chief')
        return { repair: core.legacyChiefMemoryRepair, owner: `${m.scope}:${m.scopeId}`, updatedAt: m.updatedAt, other: core.memoryOverview().byScope.other }
      } finally {
        core.close()
      }
    }

    // Built-in chief named by the settings
    const builtin = seed('builtin')
    assert.deepEqual(open(builtin), { repair: { repaired: 1, deferred: 0, chiefAgentId: 'agent-chief' }, owner: 'agent:agent-chief', updatedAt: 2, other: 0 })
    assert.deepEqual(open(builtin), { repair: { repaired: 0, deferred: 0, chiefAgentId: '' }, owner: 'agent:agent-chief', updatedAt: 2, other: 0 })

    // The settings name another chief: that one, not the built-in
    const configured = seed('configured', core => {
      core.saveAgent({ id: 'lead-1', name: '新总管', role: 'chief' })
      core.updateSettings({ chiefAgentId: 'lead-1' })
    })
    assert.deepEqual(open(configured).repair, { repaired: 1, deferred: 0, chiefAgentId: 'lead-1' })

    // The settings name an agent that no longer exists: fall back to the agent holding the chief role
    const dangling = seed('dangling', core => {
      core.db.prepare("UPDATE settings SET chief_agent_id = 'gone-chief' WHERE id = 1").run()
    })
    assert.deepEqual(open(dangling).repair, { repaired: 1, deferred: 0, chiefAgentId: 'agent-chief' })

    // A stale settings id that happens to be the *name* of a non-chief agent: matched by id only, so the
    // memory goes to the real chief, never to the builder called "old-chief"
    const staleName = seed('stale-name', core => {
      core.saveAgent({ id: 'helper-1', name: 'old-chief', role: 'builder' })
      core.db.prepare("UPDATE settings SET chief_agent_id = 'old-chief' WHERE id = 1").run()
    })
    assert.deepEqual(open(staleName), { repair: { repaired: 1, deferred: 0, chiefAgentId: 'agent-chief' }, owner: 'agent:agent-chief', updatedAt: 2, other: 0 })

    // No chief at all: the row is left as it is (still reported as other) until a chief exists
    const none = seed('no-chief', core => {
      core.db.prepare("UPDATE settings SET chief_agent_id = 'gone-chief' WHERE id = 1").run()
      core.db.prepare("DELETE FROM agents WHERE role = 'chief'").run()
    })
    assert.deepEqual(
      open(none, core => core.saveAgent({ id: 'late-chief', name: '后来的总管', role: 'chief' })),
      { repair: { repaired: 0, deferred: 1, chiefAgentId: '' }, owner: 'chief:', updatedAt: 2, other: 1 },
    )
    assert.deepEqual(open(none), { repair: { repaired: 1, deferred: 0, chiefAgentId: 'late-chief' }, owner: 'agent:late-chief', updatedAt: 2, other: 0 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- #138 partial migrations (--only): the chief-scope rows follow the chief the *target* resolves ----
// With --only the source agents / settings may never reach the target; writing the source chief id would bind
// the memory to an agent that does not exist there (and leave no 'chief' row for the open-time repair).

// mem-3 global, mem-4 another agent's memory: rows that must keep their scope whatever the chief turns out to be.
function addNonChiefSourceMemories(srcPath) {
  const src = new DatabaseSync(srcPath)
  const add = src.prepare(`
    INSERT INTO memories (id, user_id, profile, scope, scope_id, category, title, content, created_at, updated_at, status)
    VALUES (?, 1, 'default', ?, ?, 'convention', ?, ?, ?, ?, 'approved')
  `)
  add.run('mem-3', 'global', '', '全局约定', '回复用简体中文', 10, 11)
  add.run('mem-4', 'agent', 'builder-h1', '主程习惯', '先跑门禁再交付', 12, 13)
  src.close()
}

// The chief the kernel resolves (db.mjs repairLegacyChiefMemoryScope rule): settings id when that agent exists, else role=chief.
function kernelChiefId(core) {
  const configured = core.getSettings().chiefAgentId
  return core.getAgent(configured) ? configured : (core.listAgents().find(a => a.role === 'chief')?.id || '')
}

const memoryOwners = dataDir => readMemoryRows(dataDir).map(r => `${r.id}=${r.scope}:${r.scope_id}`)
const memCounts = report => {
  const m = report.tables.find(t => t.table === 'memories')
  return [m.inserted, m.updated, m.unchanged]
}

test('#138 --only into a new target: chief rows go to the chief the new target resolves, dry-run = real run = DB rows', async () => {
  const dir = makeTempRoot('ic-mig-k138-only-new-')
  let engine = null
  try {
    const srcPath = join(dir, 'src.sqlite')
    createSyntheticLegacyDb(srcPath) // source chief = chief-a1; mem-1 chief, mem-2 project/proj-1
    addNonChiefSourceMemories(srcPath)

    const cases = [
      // only memories: the new target keeps its seeded chief
      { only: ['memories'], chief: 'agent-chief' },
      // settings name chief-a1, but chief-a1 never arrives (agents not selected): the kernel falls back to agent-chief
      { only: ['settings', 'memories'], chief: 'agent-chief' },
      // agents arrive and the seeded built-ins are pruned: settings still say agent-chief (gone), role=chief = chief-a1
      { only: ['agents', 'memories'], chief: 'chief-a1' },
    ]
    for (const c of cases) {
      const label = c.only.join('+')
      const dataDir = join(dir, `data-${label}`)
      const dry = migrateFromLegacy({ src: srcPath, dataDir, only: c.only, dryRun: true })
      assert.equal(existsSync(join(dataDir, DB_FILENAME)), false, `${label}: dry-run writes nothing`)
      assert.deepEqual(dry.memoryScopes, { chiefAgentId: c.chief, sourceChiefId: 'chief-a1', chiefMappedToAgent: 1, chiefDeferred: 0, unknown: [] }, label)
      assert.match(formatHumanReport(dry), new RegExp(`chief -> agent:${c.chief}: 1 条 \\(源库总管 chief-a1\\)`), label)

      const real = migrateFromLegacy({ src: srcPath, dataDir, only: c.only })
      assert.deepEqual(real.memoryScopes, dry.memoryScopes, `${label}: dry-run and real run agree`)
      assert.deepEqual(memCounts(real), memCounts(dry), label)
      assert.deepEqual(memoryOwners(dataDir), [
        `mem-1=agent:${c.chief}`, 'mem-2=project:proj-1', 'mem-3=global:', 'mem-4=agent:builder-h1',
      ], `${label}: the written scope_id is the reported chief; non-chief rows keep their values`)

      const core = openCoreDb({ dataDir })
      try {
        assert.equal(kernelChiefId(core), real.memoryScopes.chiefAgentId, `${label}: the kernel resolves the same chief`)
        assert.deepEqual(core.legacyChiefMemoryRepair, { repaired: 0, deferred: 0, chiefAgentId: '' })
        assert.equal(core.memoryOverview().byScope.other, 0)
        assert.ok(core.listInjectableMemories({ agentId: c.chief }).some(m => m.id === 'mem-1'), `${label}: injectable for the chief`)
        assert.match(core.selectMemoryHome({ agentId: c.chief, chief: true, seed: false }).text, /严禁伪造输出/)
      } finally {
        core.close()
      }
    }

    // only memories: the source chief id is nowhere, and a real chief topic gets the memory in its first prompt
    const dataDir = join(dir, 'data-memories')
    assert.equal(readMemoryRows(dataDir).some(r => r.scope_id === 'chief-a1'), false, 'no dangling source chief id')
    const runtime = recordingRuntime()
    engine = createCoreEngine({ dataDir, workspaceDir: join(dir, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quietLog })
    assert.ok(!engine.db.getAgent('chief-a1'), 'agents were not migrated')
    assert.equal(engine.db.getSettings().chiefAgentId, 'agent-chief')
    const ids = agentId => engine.db.listInjectableMemories({ agentId }).map(m => m.id).sort()
    assert.deepEqual(ids('agent-chief'), ['mem-1', 'mem-3'])
    assert.deepEqual(ids('builder-h1'), ['mem-3', 'mem-4'], 'other agents: unchanged range, no chief memory')
    const topic = engine.db.createTopic({ title: '#138 only memories' })
    await engine.orchestrator.sendTopicMessage({ topicId: topic.id, content: '#138 第一轮' })
    const prompt = runtime.runs.at(-1).prompt
    assert.match(prompt, /记忆首页/)
    assert.ok(prompt.includes('mem-1') && prompt.includes('严禁伪造输出'), 'the legacy chief memory reaches the chief prompt')
    assert.ok(prompt.includes('回复用简体中文'))
    assert.equal(prompt.includes('先跑门禁再交付'), false)
  } finally {
    await engine?.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#138 --only memories --force into an existing target: chief rows go to the target\'s current chief, never the source chief id', () => {
  const dir = makeTempRoot('ic-mig-k138-only-existing-')
  try {
    const srcPath = join(dir, 'src.sqlite')
    createSyntheticLegacyDb(srcPath)
    addNonChiefSourceMemories(srcPath)

    const targets = [
      // The user runs another chief than the source did
      { name: 'configured', chief: 'lead-1', other: 'agent-chief', prepare: core => {
        core.saveAgent({ id: 'lead-1', name: '现任总管', role: 'chief' })
        core.updateSettings({ chiefAgentId: 'lead-1' })
      } },
      // Stale settings id = the *name* of a non-chief agent: matched by id only, the real chief gets the row
      { name: 'stale-name', chief: 'agent-chief', other: 'helper-1', prepare: core => {
        core.saveAgent({ id: 'helper-1', name: 'old-chief', role: 'builder' })
        core.db.prepare("UPDATE settings SET chief_agent_id = 'old-chief' WHERE id = 1").run()
      } },
    ]
    for (const t of targets) {
      const dataDir = join(dir, t.name)
      const seed = openCoreDb({ dataDir })
      try { t.prepare(seed) } finally { seed.close() }

      const dry = migrateFromLegacy({ src: srcPath, dataDir, only: ['memories'], force: true, dryRun: true })
      assert.deepEqual(dry.memoryScopes, { chiefAgentId: t.chief, sourceChiefId: 'chief-a1', chiefMappedToAgent: 1, chiefDeferred: 0, unknown: [] }, t.name)
      assert.deepEqual(memCounts(dry), [4, 0, 0], t.name)
      const real = migrateFromLegacy({ src: srcPath, dataDir, only: ['memories'], force: true })
      assert.deepEqual(real.memoryScopes, dry.memoryScopes, `${t.name}: dry-run and real run agree`)
      assert.deepEqual(memCounts(real), memCounts(dry), t.name)
      assert.deepEqual(memoryOwners(dataDir), [
        `mem-1=agent:${t.chief}`, 'mem-2=project:proj-1', 'mem-3=global:', 'mem-4=agent:builder-h1',
      ], t.name)

      const core = openCoreDb({ dataDir })
      try {
        assert.equal(kernelChiefId(core), t.chief, `${t.name}: the kernel resolves the reported chief`)
        assert.ok(!core.getAgent('chief-a1'), 'the source chief never reached this target')
        const ids = agentId => core.listInjectableMemories({ agentId }).map(m => m.id).sort()
        assert.deepEqual(ids(t.chief), ['mem-1', 'mem-3'], `${t.name}: the current chief gets the legacy chief memory`)
        assert.deepEqual(ids(t.other), ['mem-3'], `${t.name}: ${t.other} does not`)
        assert.match(core.selectMemoryHome({ agentId: t.chief, chief: true, seed: false }).text, /严禁伪造输出/)
        assert.equal(core.memoryOverview().byScope.other, 0)
      } finally {
        core.close()
      }

      // Re-run: nothing changes, same report
      const rerun = migrateFromLegacy({ src: srcPath, dataDir, only: ['memories'], force: true })
      assert.deepEqual(memCounts(rerun), [0, 0, 4], t.name)
      assert.deepEqual(rerun.memoryScopes, real.memoryScopes, t.name)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#138 --only memories into a target without any chief: rows stay "chief" for the open-time repair, never a dangling id', () => {
  const dir = makeTempRoot('ic-mig-k138-only-nochief-')
  try {
    const srcPath = join(dir, 'src.sqlite')
    const dataDir = join(dir, 'data')
    createSyntheticLegacyDb(srcPath)
    addNonChiefSourceMemories(srcPath)
    const seed = openCoreDb({ dataDir })
    try {
      seed.db.prepare("UPDATE settings SET chief_agent_id = 'gone-chief' WHERE id = 1").run()
      seed.db.prepare("DELETE FROM agents WHERE role = 'chief'").run()
    } finally { seed.close() }

    const expected = { chiefAgentId: '', sourceChiefId: 'chief-a1', chiefMappedToAgent: 0, chiefDeferred: 1, unknown: [] }
    const dry = migrateFromLegacy({ src: srcPath, dataDir, only: ['memories'], force: true, dryRun: true })
    assert.deepEqual(dry.memoryScopes, expected)
    assert.deepEqual(dry.warnings.map(w => `${w.table}.${w.field}=${w.value} x${w.count}`), ['memories.scope=chief x1'])
    assert.match(dry.warnings[0].reason, /不写入悬空的 Agent ID/)
    const human = formatHumanReport(dry)
    assert.match(human, /chief -> agent:\(无可用总管\): 0 条 \(源库总管 chief-a1\)/)
    assert.match(human, /chief 暂留待内核修复: 1 条/)

    const real = migrateFromLegacy({ src: srcPath, dataDir, only: ['memories'], force: true })
    assert.deepEqual(real.memoryScopes, expected)
    assert.deepEqual(real.warnings, dry.warnings)
    assert.deepEqual(memoryOwners(dataDir), ['mem-1=chief:', 'mem-2=project:proj-1', 'mem-3=global:', 'mem-4=agent:builder-h1'])

    // The open-time repair finds the row once a chief exists
    const first = openCoreDb({ dataDir })
    try {
      assert.deepEqual(first.legacyChiefMemoryRepair, { repaired: 0, deferred: 1, chiefAgentId: '' })
      assert.equal(first.memoryOverview().byScope.other, 1)
      first.saveAgent({ id: 'late-chief', name: '后来的总管', role: 'chief' })
    } finally { first.close() }
    const second = openCoreDb({ dataDir })
    try {
      assert.deepEqual(second.legacyChiefMemoryRepair, { repaired: 1, deferred: 0, chiefAgentId: 'late-chief' })
      assert.deepEqual(second.listInjectableMemories({ agentId: 'late-chief' }).map(m => m.id).sort(), ['mem-1', 'mem-3'])
      assert.equal(second.memoryOverview().byScope.other, 0)
    } finally { second.close() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
