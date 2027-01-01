// Never open a supplied DB through the application, or use its DDL to build
// the live schema. Even the export side projects into two brand new files.
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { iterateRows } from '../../shared/sqlite-rows.mjs'
import { createSessionRuntime } from '../../session-runtime.mjs'
import { openCoreDb } from '../db.mjs'
import { ATTACHMENT_REF_TABLES, inspectAttachmentRefIndex } from '../attachment-refs.mjs'
import { ACCOUNT_COLUMNS, handOver } from '../accounts.mjs'
import { TIDY_TABLES } from '../memory-tidy-store.mjs'
import { BACKUP_DATABASES } from '../backup.mjs'
import { settlementReport } from '../backup-restore.mjs'
import { MAX_USER_VERSION } from '../database-failure.mjs'
import { check, digest } from './archive.mjs'

const tables = [
  'sessions messages runs settlement_outbox',
  'settings accounts projects agents memories memory_history memory_digests topics topic_messages topic_archive_log todos todo_run_log todo_counters cards card_observations documents attachments artifacts artifact_versions work_journal work_journal_pending applied_settlements schedules schedule_runs notification_deliveries usage_records wake_log quota_providers remote_access kv_state todo_queue topic_queue todo_watches quota_pauses config_cooldowns memory_tokens external_waits',
].map(s => s.split(' '))
tables[1].push(...TIDY_TABLES)
const derived = /^memories_fts(?:_data|_idx|_docsize|_config|_docs)?$/
const readSchema = db => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all()
export const schemaHash = db => digest(JSON.stringify(readSchema(db)))
// #578 Archives written before accounts existed have neither the table nor these columns. '' means the administrator.
const ACCOUNT_INDEXES = ACCOUNT_COLUMNS.map(t => `idx_${t}_account`)
const withoutAccounts = schema => schema
  .filter(t => t.tbl_name !== 'accounts' && !ACCOUNT_INDEXES.includes(t.name))
  .map(t => (t.type === 'table' && ACCOUNT_COLUMNS.includes(t.name) ? { ...t, sql: t.sql.replace(", account_id TEXT NOT NULL DEFAULT ''", '') } : t))
const names = (db, table) => db.prepare('PRAGMA table_info("' + table + '")').all().map(c => c.name)
const count = (db, key) => db.prepare('SELECT count(*) AS n FROM "' + key + '"').get().n
export function counts(db) {
  return Object.fromEntries(['agents','projects','topics','topic_messages','todos','memories','documents','attachments','artifacts','schedules'].map(k => [k, count(db, k)]))
}

function emptyStores(dir) {
  mkdirSync(dir, { mode: 0o700 })
  createSessionRuntime({ dataDir: dir, adapters: {} }).close()
  const core = openCoreDb({ dataDir: dir })
  core.close()
  const db = new DatabaseSync(join(dir, BACKUP_DATABASES[1]))
  try {
    if (!names(db,'notification_deliveries').includes('detail')) db.exec("ALTER TABLE notification_deliveries ADD COLUMN detail TEXT NOT NULL DEFAULT ''")
    db.exec('DROP TABLE IF EXISTS memories_fts; DROP TABLE IF EXISTS memories_fts_docs; DROP TABLE IF EXISTS attachment_owner_refs; DROP TABLE IF EXISTS attachment_owner_refs_dirty; DROP TABLE IF EXISTS attachment_owner_refs_state')
    db.exec('CREATE TABLE IF NOT EXISTS remote_access (id INTEGER PRIMARY KEY CHECK (id=1), config TEXT NOT NULL)')
  } finally { db.close() }
}

function validate(db, target, index, entry) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cell_size_check=ON')
  check(db.prepare('PRAGMA user_version').get().user_version === MAX_USER_VERSION, 'version')
  const known = readSchema(target)
  const allowed = tables[index]
  for (const t of known) check(allowed.includes(t.tbl_name), 'version')
  // Canonical files from this writer contain no FTS shadows or lazy tables.
  const schema = readSchema(db)
  // A pre-audit archive must match the complete prior schema, with all three new tables absent.
  const beforeTidy = index && !schema.some(t => TIDY_TABLES.includes(t.tbl_name))
  const beforeAccounts = index && !schema.some(t => t.tbl_name === 'accounts')
  const audited = beforeTidy ? known.filter(t => !TIDY_TABLES.includes(t.tbl_name)) : known
  const expectedSchema = beforeAccounts ? withoutAccounts(audited) : audited
  if (entry) check(schemaHash(db) === entry.schema && digest(JSON.stringify(expectedSchema)) === entry.schema, 'version')
  const ownedAttachmentRefTables = (!entry && index && inspectAttachmentRefIndex(db).owned)
    ? new Set(ATTACHMENT_REF_TABLES)
    : null
  for (const t of schema) {
    check(t.type === 'table' || t.type === 'index')
    if (!entry && index && (derived.test(t.tbl_name) || ownedAttachmentRefTables?.has(t.tbl_name))) continue
    check(allowed.includes(t.tbl_name) && !/\bvirtual\s+table\b/i.test(t.sql), 'version')
  }
  for (const table of allowed) {
    if (beforeTidy && TIDY_TABLES.includes(table)) continue
    if (beforeAccounts && table === 'accounts') continue
    if (!entry && table === 'remote_access' && !schema.some(t => t.name === table)) continue
    const cols = names(db, table)
    if (!entry && table === 'notification_deliveries' && !cols.includes('detail')) cols.push('detail')
    if (beforeAccounts && ACCOUNT_COLUMNS.includes(table)) cols.push('account_id')
    const expected = names(target, table)
    check(cols.length === expected.length && expected.every(c => cols.includes(c)), 'version')
  }
  check(db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok')
  check(!db.prepare('PRAGMA foreign_key_check').get())
}

function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize)
  if (!value || typeof value !== 'object') return value
  const clean = {}
  for (const [name, item] of Object.entries(value)) {
    if (/^(?:__proto__|constructor|prototype|.*(?:secret|token|api[_-]?key|password|authorization|headers?|credential[_-]?path|sendkey)|webhook|boardOrigin)$/i.test(name)) continue
    clean[name] = /^(?:url|base_?url|remote_?url)$/i.test(name) ? '' : sanitize(item)
  }
  return clean
}

function projectRow(table, row, scope) {
  if (table === 'memory_tokens') return null
  if (table === 'sessions') Object.assign(row, { pending_acp_stop: null, inflight_acp_prompt: null })
  if (table === 'settings') row.auth_secret = ''
  if (table === 'accounts') row.secret = '' // the kernel makes a new one when it opens the database
  if (scope === 'full') return row
  if (table === 'remote_access' || table === 'kv_state') return null
  if (table === 'settings') Object.assign(row, { auth_enabled: 0, auth_username: '', auth_password_hash: '', notifications_json: '{}', allowed_hosts: '' })
  if (table === 'quota_providers') Object.assign(row, { api_key: '', credential_path: '', base_url: '', status_json: '{}', config_version: '', enabled: 0 })
  if (table === 'projects') row.remote_url = ''
  if (table === 'agents') row.base_url = ''
  for (const [col, value] of Object.entries(row)) {
    if (!value || !col.endsWith('_json')) continue
    row[col] = JSON.stringify(sanitize(JSON.parse(value)))
  }
  return row
}

// #578 A redacted archive holds no logins, the names included. What the other accounts own arrives as the
// administrator's, exactly like when an account is removed.
function mergeAccounts(db) {
  const chiefAgentId = db.prepare('SELECT chief_agent_id AS id FROM settings').get()?.id || 'agent-chief'
  const owners = ACCOUNT_COLUMNS.map(t => `SELECT account_id FROM "${t}" WHERE account_id <> ''`).join(' UNION ')
  const ids = db.prepare(`SELECT id FROM accounts UNION ${owners}`).all()
  for (const [i, { id }] of ids.entries()) handOver(db, id, { chiefAgentId, label: `账号 ${i + 1}` })
  db.exec('DELETE FROM accounts')
}

// Strict mode accepts no caller-controlled strings or identifiers. Use only
// locally registered engine IDs, finite enums and bounded numeric settings.
function skeleton(source, target, registry) {
  const roles = new Set(['chief', 'builder', 'reviewer', 'assistant', 'custom'])
  const ids = new Map()
  let i = 0
  for (const row of iterateRows(source.prepare('SELECT * FROM agents ORDER BY created_at,id'))) {
    if (row.account_id) continue
    const role = roles.has(row.role) ? row.role : 'custom'
    const builtin = row.is_builtin && row.id === 'agent-' + role && role !== 'custom'
    const id = builtin ? 'agent-' + role : 'agent-' + randomUUID().slice(0,8)
    const harness = registry?.get(row.harness)?.id || ''
    ids.set(row.id, id)
    target.prepare('INSERT INTO agents (id,name,role,harness,is_builtin,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, 'Agent ' + ++i, role, harness, Number(builtin), i, i)
  }
  const settings = source.prepare('SELECT chief_agent_id,max_concurrent_builds FROM settings').get()
  const slots = settings.max_concurrent_builds
  target.prepare('INSERT INTO settings (id,chief_agent_id,max_concurrent_builds,updated_at) VALUES(1,?,?,0)')
    .run(ids.get(settings.chief_agent_id) || 'agent-chief', Number.isInteger(slots) && slots >= 1 && slots <= 16 ? slots : 1)
  let n = 0
  for (const row of iterateRows(source.prepare("SELECT * FROM projects WHERE system_key IS NULL"))) {
    if (row.account_id) continue
    target.prepare('INSERT INTO projects (id,name,mode,owner_agent_id,reviewer_agent_id,created_at,updated_at) VALUES(?,?,?,?,?,0,0)')
      .run('proj-' + randomUUID().slice(0,8), 'Project ' + ++n, row.mode === 'workspace' ? 'workspace' : 'git', ids.get(row.owner_agent_id) || '', ids.get(row.reviewer_agent_id) || '')
  }
}

// Catalog ids and provider tool-call ids are opaque, never filesystem components.
const opaqueIds = new Set(['active_config_id', 'review_active_config_id', 'config_id', 'tool_call_id'])
const identifier = key => key === 'id' || key.endsWith('_id')

function copyTable(from, to, t, scope) {
  if ((t === 'remote_access' || t === 'accounts' || TIDY_TABLES.includes(t)) && !from.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(t)) return
  const cols = names(to,t)
  const present = names(from,t)
  const columns = cols.map(c => '"' + c + '"').join(',')
  const insert = to.prepare('INSERT INTO "' + t + '" (' + columns + ') VALUES (' + cols.map(() => '?').join(',') + ')')
  // Detect embedded NUL before node:sqlite can truncate text at the C string boundary.
  const nul = cols.filter(c => identifier(c) && present.includes(c)).map(c => 'instr("' + c + '",char(0))').join(' OR ') || '0'
  // validate() lets only notification_deliveries.detail and the account_id columns be absent. Both default to ''.
  const fields = cols.map(c => (present.includes(c) ? '"' + c + '"' : "'' AS " + c)).join(',')
  const scan = from.prepare('SELECT ' + fields + ', (' + nul + ') AS hasNul FROM "' + t + '" NOT INDEXED')
  for (const row of iterateRows(scan)) {
    check(!row.hasNul)
    for (const [key, value] of Object.entries(row)) {
      check(value === null || typeof value === 'string' || Number.isFinite(value))
      if (typeof value === 'string') {
        check(value.length <= 32 * 1024 * 1024, 'limit')
        if (identifier(key)) {
          check(value.length <= 512 && !value.includes('\0'))
          if (!opaqueIds.has(key)) check(!/[\\/]/.test(value) && !['.', '..'].includes(value))
        }
        if (key.endsWith('_json') && value) JSON.parse(value)
      }
    }
    const record = projectRow(t, row, scope)
    if (record) insert.run(...cols.map(c => record[c]))
  }
}

export function projectDatabases({ dir, files, entries, registry, scope }) {
  emptyStores(dir)
  const info = []
  for (const [i, name] of BACKUP_DATABASES.entries()) {
    const path = join(dir, name)
    chmodSync(path, 0o600)
    const db = new DatabaseSync(path)
    const source = new DatabaseSync(files[i], { readOnly: true, allowExtension: false })
    try {
      validate(source, db, i, entries?.[i])
      db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE')
      for (const t of tables[i]) db.exec('DELETE FROM "' + t + '"')
      db.exec('DELETE FROM sqlite_sequence')
      if (scope === 'strict') {
        if (i) skeleton(source, db, registry)
      } else {
        for (const t of tables[i]) copyTable(source, db, t, scope)
        if (i && scope !== 'full') mergeAccounts(db)
        // Preserve high-water marks even after retention has removed older rows.
        for (const seq of source.prepare('SELECT name,seq FROM sqlite_sequence').all()) {
          if (!tables[i].includes(seq.name)) continue
          check(Number.isSafeInteger(seq.seq) && seq.seq >= 0)
          const updated = db.prepare('UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name=?').run(seq.seq, seq.name)
          if (!updated.changes) db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)').run(seq.name,seq.seq)
        }
      }
      if (i) {
        check(count(db, 'settings') === 1 && count(db, 'agents') > 0)
        check(!db.prepare('SELECT 1 FROM todos t LEFT JOIN projects p ON p.id=t.project_id WHERE p.id IS NULL LIMIT 1').get())
        check(!db.prepare('SELECT 1 FROM topic_messages m LEFT JOIN topics t ON t.id=m.topic_id WHERE t.id IS NULL LIMIT 1').get())
        for (const { model_configs_json } of iterateRows(db.prepare('SELECT model_configs_json FROM agents'))) {
          check(Array.isArray(JSON.parse(model_configs_json || '[]')))
        }
      }
      check(!db.prepare('PRAGMA foreign_key_check').get())
      db.exec('COMMIT; PRAGMA foreign_keys=ON; VACUUM; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE')
      check(db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok')
      info.push({ name, schema: schemaHash(db), userVersion: MAX_USER_VERSION })
    } finally { source.close(); db.close() }
  }
  check(!settlementReport(dir).orphaned.length, 'settlements')
  return info
}
