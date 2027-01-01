// #610: Indexed attachment owner-scope lookup across the 6 scoped tables
// (documents, todos, topics, topic_messages, cards, memories).
// Replaces per-ID full-table `instr(col, ?) > 0` scans with an indexed derived table kept
// incrementally in sync via connection-local TEMP triggers + savepoint-safe dirty-row flushing
// and startup diff-reconciliation (catching offline in-place updates with zero writes when clean).
import { iterateRows } from '../shared/sqlite-rows.mjs'

export const ATTACHMENT_REF_SCOPED_TABLES = Object.freeze([
  'documents',
  'todos',
  'topics',
  'topic_messages',
  'cards',
  'memories',
])

const REFS_TABLE = 'attachment_owner_refs'
const DIRTY_TABLE = 'attachment_owner_refs_dirty'
const STATE_TABLE = 'attachment_owner_refs_state'
const SOURCE_INDEX = 'idx_attachment_owner_refs_source'
const TOPIC_MSG_INDEX = 'idx_attachment_owner_refs_topic_msg'
const CATALOG_DIRTY_TABLE = '_ic_att_catalog_dirty'
const SYNC_META_TABLE = '_ic_att_sync_meta'
const LEGACY_IDS_TABLE = '_ic_att_legacy_ids'

export const ATTACHMENT_REF_TABLES = Object.freeze([REFS_TABLE, DIRTY_TABLE, STATE_TABLE])

const INDEX_VERSION = 3
const MAX_INDEXED_ID_LEN = 512

// Matches standard WishRun attachment IDs (`att-<hex>`) and test fixture IDs (`att-...`),
// plus explicit URL/protocol/JSON references of legacy non-`att-` attachment IDs.
export const INDEXED_ATTACHMENT_ID_RE = /^att-[A-Za-z0-9_-]{1,508}$/
const EXTRACT_ATT_ID_RE = /(?<![A-Za-z0-9_-])(att-[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g
const EXTRACT_API_URL_RE = /\/api\/attachments\/([A-Za-z0-9_-]{1,512})(?![A-Za-z0-9_-])/g
const EXTRACT_PROTO_URL_RE = /attachment:\/\/([A-Za-z0-9_-]{1,512})(?![A-Za-z0-9_-])/g
const EXTRACT_JSON_ID_RE = /"(?:attachmentId|attachment_id)"\s*:\s*"([A-Za-z0-9_-]{1,512})"/g

// Case-sensitive SQLite predicate matching any attachment ID that `EXTRACT_ATT_ID_RE` will NOT
// automatically extract (e.g. uppercase `ATT-Legacy`, bare `att-`, dotted `att-v1.2`, `legacy_1`).
const isNonStandardAttIdSql = expr =>
  `NOT (substr(${expr}, 1, 4) = 'att-' AND length(${expr}) BETWEEN 5 AND ${MAX_INDEXED_ID_LEN} AND substr(${expr}, 5) NOT GLOB '*[^A-Za-z0-9_-]*')`

const TABLE_MARKERS = Object.freeze({
  [REFS_TABLE]: 'infinite_code_attachment_refs_v1',
  [DIRTY_TABLE]: 'infinite_code_attachment_refs_dirty_v1',
  [STATE_TABLE]: 'infinite_code_attachment_refs_state_v1',
})

const REFS_DDL = `CREATE TABLE ${REFS_TABLE} ( attachment_id TEXT NOT NULL, source_table TEXT NOT NULL, source_id TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '', topic_id TEXT NOT NULL DEFAULT '', todo_id TEXT NOT NULL DEFAULT '', PRIMARY KEY (attachment_id, source_table, source_id), CONSTRAINT ${TABLE_MARKERS[REFS_TABLE]} CHECK (source_table IN ('documents', 'todos', 'topics', 'topic_messages', 'cards', 'memories')) ) WITHOUT ROWID`
const DIRTY_DDL = `CREATE TABLE ${DIRTY_TABLE} ( source_table TEXT NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY (source_table, source_id), CONSTRAINT ${TABLE_MARKERS[DIRTY_TABLE]} CHECK (source_table IN ('documents', 'todos', 'topics', 'topic_messages', 'cards', 'memories')) ) WITHOUT ROWID`
const STATE_DDL = `CREATE TABLE ${STATE_TABLE} ( id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL DEFAULT 0, stamp_json TEXT NOT NULL DEFAULT '{}', CONSTRAINT ${TABLE_MARKERS[STATE_TABLE]} CHECK (version >= 0) )`
const SOURCE_INDEX_DDL = `CREATE INDEX ${SOURCE_INDEX} ON ${REFS_TABLE}(source_table, source_id)`
const TOPIC_MSG_INDEX_DDL = `CREATE INDEX ${TOPIC_MSG_INDEX} ON ${REFS_TABLE}(topic_id) WHERE source_table = 'topic_messages'`

const SCHEMA_SQL = `
  ${REFS_DDL};
  ${SOURCE_INDEX_DDL};
  ${TOPIC_MSG_INDEX_DDL};
  ${DIRTY_DDL};
  ${STATE_DDL};
`

const EXPECTED_SCHEMA = Object.freeze(new Map([
  [REFS_TABLE, { type: 'table', tblName: REFS_TABLE, sql: REFS_DDL }],
  [DIRTY_TABLE, { type: 'table', tblName: DIRTY_TABLE, sql: DIRTY_DDL }],
  [STATE_TABLE, { type: 'table', tblName: STATE_TABLE, sql: STATE_DDL }],
  [SOURCE_INDEX, { type: 'index', tblName: REFS_TABLE, sql: SOURCE_INDEX_DDL }],
  [TOPIC_MSG_INDEX, { type: 'index', tblName: REFS_TABLE, sql: TOPIC_MSG_INDEX_DDL }],
]))

const TABLE_PK = Object.freeze({
  documents: 'id',
  todos: 'id',
  topics: 'id',
  topic_messages: 'seq',
  cards: 'id',
  memories: 'id',
})

const squashSql = sql => String(sql || '').replace(/\s+/g, ' ').trim()
const escapeRegex = text => String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Inspect whether all derived tables/indexes under our reserved names are absent, verifiably
 * owned by this index (exact table/index definitions and named constraints), or in conflict
 * with external/foreign schema objects. Never creates or mutates any schema object.
 */
export function inspectAttachmentRefIndex(db) {
  const names = [...EXPECTED_SCHEMA.keys()]
  const tableNames = [...ATTACHMENT_REF_TABLES]
  const found = db.prepare(`
    SELECT type, name, tbl_name, sql FROM main.sqlite_master
    WHERE name NOT LIKE 'sqlite_%'
      AND (
        name COLLATE NOCASE IN (${names.map(() => '?').join(',')})
        OR tbl_name COLLATE NOCASE IN (${tableNames.map(() => '?').join(',')})
      )
  `).all(...names, ...tableNames)
  if (!found.length) return { status: 'absent', owned: false, conflict: '' }
  const foundByName = new Map()
  const extra = []
  for (const row of found) {
    const name = String(row.name || '')
    if (!EXPECTED_SCHEMA.has(name) || foundByName.has(name)) {
      extra.push(name)
      continue
    }
    foundByName.set(name, row)
  }
  const wrong = []
  for (const [name, exp] of EXPECTED_SCHEMA.entries()) {
    const row = foundByName.get(name)
    if (!row
      || String(row.type || '') !== exp.type
      || String(row.tbl_name || '') !== exp.tblName
      || squashSql(row.sql) !== squashSql(exp.sql)) {
      wrong.push(name)
    }
  }
  if (wrong.length || extra.length) {
    return {
      status: 'conflict',
      owned: false,
      conflict: `attachment_owner_refs schema conflict (${[...wrong, ...extra].join(', ')})`,
    }
  }
  return { status: 'owned', owned: true, conflict: '' }
}

function buildLegacyMatchers(legacyIds = []) {
  return legacyIds.map(id => [
    id,
    new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(id)}(?![A-Za-z0-9_-])`),
  ])
}

/**
 * Extract every distinct attachment ID referenced across a row's text columns:
 * - all `att-...` tokens matching exact word boundaries;
 * - all explicit `/api/attachments/<id>`, `attachment://<id>`, and JSON `attachmentId`/`attachment_id` refs;
 * - any known legacy non-`att-` attachment ID from `attachments` matching exact word boundaries.
 */
export function extractIndexedAttachmentIds(row, columns, legacyMatchers = []) {
  const found = new Set()
  if (!row || !columns?.length) return found
  const scanRegex = (val, re) => {
    re.lastIndex = 0
    let m
    while ((m = re.exec(val)) !== null) {
      const id = m[1]
      if (id && id.length <= MAX_INDEXED_ID_LEN) found.add(id)
    }
  }
  for (const col of columns) {
    const val = row[col]
    if (typeof val !== 'string' || !val) continue
    if (val.includes('att-')) scanRegex(val, EXTRACT_ATT_ID_RE)
    if (val.includes('/api/attachments/')) scanRegex(val, EXTRACT_API_URL_RE)
    if (val.includes('attachment://')) scanRegex(val, EXTRACT_PROTO_URL_RE)
    if (val.includes('attachmentId') || val.includes('attachment_id')) scanRegex(val, EXTRACT_JSON_ID_RE)
    if (legacyMatchers.length) {
      for (const [id, re] of legacyMatchers) {
        if (!found.has(id) && val.includes(id) && re.test(val)) found.add(id)
      }
    }
  }
  return found
}

/**
 * The tables an attachment scan may skip as derived data: only while the entire index
 * verifiably matches our exact schema and named constraints.
 */
export function attachmentRefTables(db) {
  try {
    return inspectAttachmentRefIndex(db).owned ? [...ATTACHMENT_REF_TABLES] : []
  } catch {
    return []
  }
}

function withSavepoint(db, name, fn) {
  db.exec(`SAVEPOINT ${name}`)
  try {
    const res = fn()
    db.exec(`RELEASE ${name}`)
    return res
  } catch (err) {
    try { db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`) } catch {}
    throw err
  }
}

function scopeOfRow(table, row) {
  if (!row) return null
  if (table === 'documents') {
    return { projectId: String(row._pid || ''), topicId: String(row._tid || ''), todoId: String(row._cid || '') }
  }
  if (table === 'todos') {
    return { projectId: String(row._pid || ''), topicId: String(row._tid || ''), todoId: String(row._cid || '') }
  }
  if (table === 'topics') {
    return { projectId: String(row._pid || ''), topicId: String(row._tid || ''), todoId: '' }
  }
  if (table === 'topic_messages') {
    // project_id is resolved dynamically via LEFT JOIN topics on read so set_topic_project stays fresh.
    return { projectId: '', topicId: String(row._tid || ''), todoId: '' }
  }
  if (table === 'cards') {
    return { projectId: String(row._pid || ''), topicId: String(row._tid || ''), todoId: String(row._cid || '') }
  }
  if (table === 'memories') {
    if (String(row._mscope || '') !== 'project' || !String(row._mscope_id || '')) return null
    return { projectId: String(row._mscope_id), topicId: String(row._tid || ''), todoId: String(row._cid || '') }
  }
  return null
}

function metaSelectFor(table) {
  if (table === 'documents') return 'id AS _sid, project_id AS _pid, topic_id AS _tid, todo_id AS _cid'
  if (table === 'todos') return 'id AS _sid, id AS _cid, project_id AS _pid, topic_id AS _tid'
  if (table === 'topics') return 'id AS _sid, id AS _tid, project_id AS _pid'
  if (table === 'topic_messages') return 'CAST(seq AS TEXT) AS _sid, topic_id AS _tid'
  if (table === 'cards') return 'id AS _sid, project_id AS _pid, topic_id AS _tid, todo_id AS _cid'
  if (table === 'memories') return 'id AS _sid, scope AS _mscope, scope_id AS _mscope_id, source_topic_id AS _tid, source_todo_id AS _cid'
  throw new Error(`Unknown scoped table: ${table}`)
}

const refKey = (attId, table, sourceId) => `${attId}\0${table}\0${sourceId}`

/**
 * Maintains `attachment_owner_refs` incrementally using connection-local TEMP triggers into
 * `attachment_owner_refs_dirty`, verifies ownership before any write, reconciles offline
 * edits on startup without writing to `main` when clean, and supports legacy non-`att-` IDs.
 *
 * Transactional single source of truth (no JS shadow state for correctness):
 * - Connection-local sync versions (`synced_sv`, `synced_dv`), indexed column signature
 *   (`schema_sig`), and non-repeating cache-invalidation `token` live in `temp._ic_att_sync_meta`.
 * - The reconciled legacy attachment ID catalog lives in `temp._ic_att_legacy_ids`.
 * - Both TEMP tables participate atomically in SQLite transactions and savepoints, so any
 *   `ROLLBACK` or `ROLLBACK TO` reverts them in exact lockstep with `main.attachment_owner_refs`.
 * - In-memory caches (`cachedMatchers`, `rowSelectCache`) are strictly performance accelerators
 *   invalidated by SQLite's transactional `token` / `schema_version`.
 */
export function createAttachmentRefIndex(db, { listAttachmentReferenceColumns, log = null } = {}) {
  let state = '' // '' | 'ready' | 'conflict'
  let conflictReason = ''
  let stmts = null
  // Monotonic generator for non-repeating cache-invalidation tokens written into SQLite
  // (`temp._ic_att_sync_meta.token`); never read as correctness state.
  let nextToken = 0
  // Pure acceleration caches driven strictly by SQLite's transactional `token` / `schema_version`.
  let cachedMatchersToken = 0
  let cachedMatchers = []
  let cachedRowSelectSv = -1
  const rowSelectCache = new Map() // `${table}:${colsKey}` -> StatementSync

  function dropTriggers() {
    const drops = []
    for (const table of ATTACHMENT_REF_SCOPED_TABLES) {
      drops.push(
        `DROP TRIGGER IF EXISTS temp._ic_att_${table}_ins;`,
        `DROP TRIGGER IF EXISTS temp._ic_att_${table}_upd;`,
        `DROP TRIGGER IF EXISTS temp._ic_att_${table}_del;`,
      )
    }
    drops.push(
      'DROP TRIGGER IF EXISTS temp._ic_att_attachments_ins;',
      'DROP TRIGGER IF EXISTS temp._ic_att_attachments_upd;',
      'DROP TRIGGER IF EXISTS temp._ic_att_attachments_del;',
    )
    try { db.exec(drops.join('\n')) } catch {}
  }

  function disable(reason) {
    dropTriggers()
    state = 'conflict'
    conflictReason = String(reason || 'index_unavailable')
    stmts = null
    cachedMatchersToken = 0
    cachedMatchers = []
    cachedRowSelectSv = -1
    rowSelectCache.clear()
    log?.warn?.('[core] attachment owner-ref index disabled, falling back to read-only scan', { reason: conflictReason })
  }

  function installTriggers() {
    const parts = [
      `CREATE TEMP TABLE IF NOT EXISTS ${CATALOG_DIRTY_TABLE} (id INTEGER PRIMARY KEY);`,
      `CREATE TEMP TABLE IF NOT EXISTS ${SYNC_META_TABLE} (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        synced_sv INTEGER NOT NULL,
        synced_dv INTEGER NOT NULL,
        schema_sig TEXT NOT NULL,
        token INTEGER NOT NULL
      );`,
      `CREATE TEMP TABLE IF NOT EXISTS ${LEGACY_IDS_TABLE} (id TEXT PRIMARY KEY) WITHOUT ROWID;`,
    ]
    for (const table of ATTACHMENT_REF_SCOPED_TABLES) {
      const pk = TABLE_PK[table]
      const extraDelete = table === 'topics'
        ? `INSERT INTO ${DIRTY_TABLE}(source_table, source_id)
             SELECT 'topic_messages', source_id FROM ${REFS_TABLE}
             WHERE source_table = 'topic_messages' AND topic_id = CAST(OLD.id AS TEXT)
             ON CONFLICT DO NOTHING;`
        : ''
      parts.push(`
        CREATE TEMP TRIGGER IF NOT EXISTS _ic_att_${table}_ins AFTER INSERT ON main."${table}" BEGIN
          INSERT INTO ${DIRTY_TABLE}(source_table, source_id) VALUES ('${table}', CAST(NEW."${pk}" AS TEXT)) ON CONFLICT DO NOTHING;
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS _ic_att_${table}_upd AFTER UPDATE ON main."${table}" BEGIN
          INSERT INTO ${DIRTY_TABLE}(source_table, source_id) VALUES ('${table}', CAST(NEW."${pk}" AS TEXT)) ON CONFLICT DO NOTHING;
          INSERT INTO ${DIRTY_TABLE}(source_table, source_id)
            SELECT '${table}', CAST(OLD."${pk}" AS TEXT) WHERE OLD."${pk}" IS NOT NEW."${pk}"
            ON CONFLICT DO NOTHING;
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS _ic_att_${table}_del AFTER DELETE ON main."${table}" BEGIN
          INSERT INTO ${DIRTY_TABLE}(source_table, source_id) VALUES ('${table}', CAST(OLD."${pk}" AS TEXT)) ON CONFLICT DO NOTHING;
          ${extraDelete}
        END;
      `)
    }
    // Track non-standard attachment IDs (case-sensitive: excludes only lowercase `att-[A-Za-z0-9_-]+`).
    parts.push(`
      CREATE TEMP TRIGGER IF NOT EXISTS _ic_att_attachments_ins AFTER INSERT ON main.attachments
        WHEN ${isNonStandardAttIdSql('NEW.id')} BEGIN
          INSERT INTO ${CATALOG_DIRTY_TABLE}(id) VALUES (1) ON CONFLICT DO NOTHING;
        END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ic_att_attachments_upd AFTER UPDATE OF id ON main.attachments
        WHEN ${isNonStandardAttIdSql('NEW.id')} OR ${isNonStandardAttIdSql('OLD.id')} BEGIN
          INSERT INTO ${CATALOG_DIRTY_TABLE}(id) VALUES (1) ON CONFLICT DO NOTHING;
        END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ic_att_attachments_del AFTER DELETE ON main.attachments
        WHEN ${isNonStandardAttIdSql('OLD.id')} BEGIN
          INSERT INTO ${CATALOG_DIRTY_TABLE}(id) VALUES (1) ON CONFLICT DO NOTHING;
        END;
    `)
    db.exec(parts.join('\n'))
  }

  function prepareStatements() {
    stmts = {
      versions: db.prepare('SELECT (SELECT schema_version FROM pragma_schema_version) AS sv, (SELECT data_version FROM pragma_data_version) AS dv'),
      syncStatus: db.prepare(`
        SELECT
          (SELECT schema_version FROM pragma_schema_version) AS sv,
          (SELECT data_version FROM pragma_data_version) AS dv,
          m.synced_sv AS synced_sv,
          m.synced_dv AS synced_dv,
          m.schema_sig AS schema_sig,
          m.token AS token,
          EXISTS(SELECT 1 FROM temp.${CATALOG_DIRTY_TABLE} LIMIT 1) AS catalog_dirty,
          EXISTS(SELECT 1 FROM main.${DIRTY_TABLE} LIMIT 1) AS has_dirty
        FROM temp.${SYNC_META_TABLE} m
        WHERE m.id = 1
      `),
      setSyncMeta: db.prepare(`
        INSERT OR REPLACE INTO temp.${SYNC_META_TABLE}
          (id, synced_sv, synced_dv, schema_sig, token)
        VALUES (1, ?, ?, ?, ?)
      `),
      selectSyncedLegacyIds: db.prepare(`SELECT id FROM temp.${LEGACY_IDS_TABLE} ORDER BY id ASC`),
      clearSyncedLegacyIds: db.prepare(`DELETE FROM temp.${LEGACY_IDS_TABLE}`),
      insertSyncedLegacyId: db.prepare(`INSERT INTO temp.${LEGACY_IDS_TABLE}(id) VALUES (?) ON CONFLICT DO NOTHING`),
      getState: db.prepare(`SELECT version, stamp_json FROM main.${STATE_TABLE} WHERE id = 1`),
      setState: db.prepare(`INSERT OR REPLACE INTO main.${STATE_TABLE} (id, version, stamp_json) VALUES (1, ?, ?)`),
      legacyIds: db.prepare(`SELECT id FROM main.attachments WHERE ${isNonStandardAttIdSql('id')} ORDER BY id ASC`),
      catalogDirty: db.prepare(`SELECT 1 AS hit FROM temp.${CATALOG_DIRTY_TABLE} LIMIT 1`),
      clearCatalogDirty: db.prepare(`DELETE FROM temp.${CATALOG_DIRTY_TABLE}`),
      selectDirty: db.prepare(`SELECT source_table, source_id FROM main.${DIRTY_TABLE}`),
      deleteDirtyOne: db.prepare(`DELETE FROM main.${DIRTY_TABLE} WHERE source_table = ? AND source_id = ?`),
      clearDirtyAll: db.prepare(`DELETE FROM main.${DIRTY_TABLE}`),
      selectAllRefs: db.prepare(`SELECT attachment_id, source_table, source_id, project_id, topic_id, todo_id FROM main.${REFS_TABLE}`),
      deleteRefOne: db.prepare(`DELETE FROM main.${REFS_TABLE} WHERE attachment_id = ? AND source_table = ? AND source_id = ?`),
      deleteRefsSource: db.prepare(`DELETE FROM main.${REFS_TABLE} WHERE source_table = ? AND source_id = ?`),
      upsertRef: db.prepare(`
        INSERT OR REPLACE INTO main.${REFS_TABLE}
          (attachment_id, source_table, source_id, project_id, topic_id, todo_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
      lookupScopes: db.prepare(`
        SELECT
          r.attachment_id AS _att,
          CASE WHEN r.source_table = 'topic_messages' THEN COALESCE(t.project_id, '') ELSE r.project_id END AS _pid,
          r.topic_id AS _tid,
          r.todo_id AS _cid
        FROM json_each(?) AS wanted
        JOIN main.${REFS_TABLE} r ON r.attachment_id = wanted.value
        LEFT JOIN main.topics t ON r.source_table = 'topic_messages' AND t.id = r.topic_id
        WHERE (? = '' OR r.source_table <> 'cards' OR r.source_id <> ?)
      `),
    }
  }

  function readLiveLegacyIds() {
    return stmts.legacyIds.all()
      .map(r => String(r.id || '').trim())
      .filter(id => id && id.length <= MAX_INDEXED_ID_LEN)
  }

  function readSyncedLegacyIds() {
    return stmts.selectSyncedLegacyIds.all().map(r => String(r.id || ''))
  }

  function getLegacyMatchers(token) {
    if (!token || cachedMatchersToken !== token) {
      const ids = readSyncedLegacyIds()
      cachedMatchers = buildLegacyMatchers(ids)
      cachedMatchersToken = token || 0
    }
    return cachedMatchers
  }

  function scopedTargets() {
    return listAttachmentReferenceColumns({ tables: [...ATTACHMENT_REF_SCOPED_TABLES] })
  }

  function schemaSignature(targets) {
    return JSON.stringify(
      targets
        .map(t => ({ table: t.table, columns: [...t.columns].sort() }))
        .sort((a, b) => a.table.localeCompare(b.table)),
    )
  }

  function statePayload(targets, legacyIds) {
    return JSON.stringify({
      schema: schemaSignature(targets),
      legacyIds,
    })
  }

  function rowSelectStmt(sv, table, columns) {
    if (cachedRowSelectSv !== sv) {
      rowSelectCache.clear()
      cachedRowSelectSv = sv
    }
    const key = `${table}:${columns.join(',')}`
    let stmt = rowSelectCache.get(key)
    if (!stmt) {
      const pk = TABLE_PK[table]
      const sel = columns.map(c => `"${c}"`).join(', ')
      stmt = db.prepare(`SELECT ${metaSelectFor(table)}, ${sel} FROM main."${table}" WHERE "${pk}" = ?`)
      rowSelectCache.set(key, stmt)
    }
    return stmt
  }

  function syncRow(sv, table, sourceId, columns, legacyMatchers) {
    stmts.deleteRefsSource.run(table, sourceId)
    if (!columns?.length) return
    let pkParam = sourceId
    if (table === 'topic_messages') {
      const n = Number(sourceId)
      if (!Number.isSafeInteger(n)) return
      pkParam = n
    }
    const row = rowSelectStmt(sv, table, columns).get(pkParam)
    const scope = scopeOfRow(table, row)
    if (!scope) return
    const ids = extractIndexedAttachmentIds(row, columns, legacyMatchers)
    for (const attId of ids) {
      stmts.upsertRef.run(attId, table, sourceId, scope.projectId, scope.topicId, scope.todoId)
    }
  }

  // Compute desired refs across all 6 scoped tables in one pass using SQL prefiltering.
  function scanDesiredRefs(activeTargets, legacyIds, legacyMatchers) {
    const desired = new Map()
    const byTable = new Map(activeTargets.map(t => [t.table, t.columns]))
    const useLegacySqlFilter = legacyIds.length <= 20
    const needles = useLegacySqlFilter ? ['att-', 'attachment', ...legacyIds] : null
    for (const table of ATTACHMENT_REF_SCOPED_TABLES) {
      const columns = byTable.get(table) || []
      if (!columns.length) continue
      const sel = columns.map(c => `"${c}"`).join(', ')
      let whereClause = ''
      const params = []
      if (needles) {
        const parts = []
        for (const col of columns) {
          for (const needle of needles) {
            parts.push(`instr("${col}", ?) > 0`)
            params.push(needle)
          }
        }
        const instrWhere = parts.join(' OR ')
        whereClause = table === 'memories'
          ? `WHERE scope = 'project' AND scope_id <> '' AND (${instrWhere})`
          : `WHERE ${instrWhere}`
      } else if (table === 'memories') {
        whereClause = "WHERE scope = 'project' AND scope_id <> ''"
      }
      const sql = `SELECT ${metaSelectFor(table)}, ${sel} FROM main."${table}" ${whereClause}`
      for (const row of iterateRows(db.prepare(sql), ...params)) {
        const scope = scopeOfRow(table, row)
        if (!scope) continue
        const sourceId = String(row._sid || '')
        if (!sourceId) continue
        const ids = extractIndexedAttachmentIds(row, columns, legacyMatchers)
        for (const attId of ids) {
          desired.set(refKey(attId, table, sourceId), {
            attId,
            table,
            sourceId,
            projectId: scope.projectId,
            topicId: scope.topicId,
            todoId: scope.todoId,
          })
        }
      }
    }
    return desired
  }

  // Reconcile the persistent index against the 6 tables by diffing:
  // writes NOTHING to `main.*` when already in sync, and always updates the connection-local
  // transactional `temp._ic_att_sync_meta` & `temp._ic_att_legacy_ids` in the same savepoint so
  // any outer transaction ROLLBACK reverts both `main.*` and sync metadata together.
  function reconcile({ targets = null, liveLegacy = null } = {}) {
    const legacyIds = liveLegacy || readLiveLegacyIds()
    const legacyMatchers = buildLegacyMatchers(legacyIds)
    const activeTargets = targets || scopedTargets()
    const desired = scanDesiredRefs(activeTargets, legacyIds, legacyMatchers)
    const existing = new Map()
    for (const row of iterateRows(stmts.selectAllRefs)) {
      existing.set(refKey(row.attachment_id, row.source_table, row.source_id), {
        attId: row.attachment_id,
        table: row.source_table,
        sourceId: row.source_id,
        projectId: String(row.project_id || ''),
        topicId: String(row.topic_id || ''),
        todoId: String(row.todo_id || ''),
      })
    }

    const toDelete = []
    const toUpsert = []
    for (const [k, cur] of existing.entries()) {
      if (!desired.has(k)) toDelete.push(cur)
    }
    for (const [k, want] of desired.entries()) {
      const cur = existing.get(k)
      if (!cur || cur.projectId !== want.projectId || cur.topicId !== want.topicId || cur.todoId !== want.todoId) {
        toUpsert.push(want)
      }
    }

    const nextSig = schemaSignature(activeTargets)
    const nextStateJson = statePayload(activeTargets, legacyIds)
    const saved = stmts.getState.get()
    const needsStateWrite = !saved
      || Number(saved.version || 0) !== INDEX_VERSION
      || String(saved.stamp_json || '') !== nextStateJson
    const hasDirty = stmts.selectDirty.all().length > 0
    const hasCatalogDirty = Boolean(stmts.catalogDirty.get())
    const needsMainWrite = Boolean(toDelete.length || toUpsert.length || hasDirty || needsStateWrite)
    const token = ++nextToken

    withSavepoint(db, 'ic_att_reconcile', () => {
      if (needsMainWrite) {
        for (const cur of toDelete) stmts.deleteRefOne.run(cur.attId, cur.table, cur.sourceId)
        for (const want of toUpsert) {
          stmts.upsertRef.run(want.attId, want.table, want.sourceId, want.projectId, want.topicId, want.todoId)
        }
        if (hasDirty) stmts.clearDirtyAll.run()
        if (needsStateWrite) stmts.setState.run(INDEX_VERSION, nextStateJson)
      }
      stmts.clearSyncedLegacyIds.run()
      for (const id of legacyIds) stmts.insertSyncedLegacyId.run(id)
      if (hasCatalogDirty) stmts.clearCatalogDirty.run()
      const { sv, dv } = stmts.versions.get()
      stmts.setSyncMeta.run(sv, dv, nextSig, token)
    })
    cachedMatchers = legacyMatchers
    cachedMatchersToken = token
    return { changed: needsMainWrite }
  }

  function verifyStillOwned() {
    const found = inspectAttachmentRefIndex(db)
    if (!found.owned) {
      disable(found.conflict || 'attachment_owner_refs missing')
      return false
    }
    return true
  }

  function readSyncStatus() {
    try {
      return { ok: true, status: stmts.syncStatus.get() }
    } catch (err) {
      if (!verifyStillOwned()) return { ok: false, status: null }
      throw err
    }
  }

  function flush({ updateState = false, status = null } = {}) {
    if (state !== 'ready') return 0
    let meta = status
    if (!meta) {
      const res = readSyncStatus()
      if (!res.ok) return 0
      meta = res.status
    }
    if (!meta) {
      reconcile()
      return 1
    }
    if (meta.sv !== meta.synced_sv && !verifyStillOwned()) return 0
    const dirtyRows = stmts.selectDirty.all()
    if (!dirtyRows.length) return 0
    const activeTargets = scopedTargets()
    const nextSig = schemaSignature(activeTargets)
    if (nextSig !== meta.schema_sig) {
      reconcile({ targets: activeTargets })
      return dirtyRows.length
    }
    const legacyMatchers = getLegacyMatchers(meta.token)
    const byTable = new Map(activeTargets.map(t => [t.table, t.columns]))
    withSavepoint(db, 'ic_att_flush', () => {
      for (const { source_table: table, source_id: sourceId } of dirtyRows) {
        syncRow(meta.sv, table, String(sourceId), byTable.get(table) || [], legacyMatchers)
        stmts.deleteDirtyOne.run(table, String(sourceId))
      }
      if (updateState) {
        const legacyIds = readSyncedLegacyIds()
        const nextStateJson = statePayload(activeTargets, legacyIds)
        const saved = stmts.getState.get()
        if (!saved || Number(saved.version || 0) !== INDEX_VERSION || String(saved.stamp_json || '') !== nextStateJson) {
          stmts.setState.run(INDEX_VERSION, nextStateJson)
        }
      }
    })
    return dirtyRows.length
  }

  function ensureSynced() {
    if (!state) start()
    if (state !== 'ready') return false
    const res = readSyncStatus()
    if (!res.ok) return false
    const status = res.status
    if (!status) {
      if (!verifyStillOwned()) return false
      installTriggers()
      reconcile()
      return true
    }
    if (status.sv === status.synced_sv
      && status.dv === status.synced_dv
      && !status.catalog_dirty
      && !status.has_dirty) {
      return true
    }
    if (status.sv !== status.synced_sv) {
      if (!verifyStillOwned()) return false
      rowSelectCache.clear()
      cachedRowSelectSv = -1
      installTriggers()
      const activeTargets = scopedTargets()
      const nextSig = schemaSignature(activeTargets)
      if (nextSig !== status.schema_sig || status.dv !== status.synced_dv || status.catalog_dirty) {
        reconcile({ targets: activeTargets })
        return true
      }
      // Unrelated DDL (scoped columns unchanged, no external commit, no legacy catalog change):
      // advance temp sync_meta transactionally without running a full 6-table reconcile.
      withSavepoint(db, 'ic_att_meta_sv', () => {
        const { sv, dv } = stmts.versions.get()
        stmts.setSyncMeta.run(sv, dv, nextSig, ++nextToken)
      })
      if (status.has_dirty) flush({ updateState: false })
      return true
    }
    if (status.dv !== status.synced_dv) {
      // Another SQLite connection committed: reconcile inside the current transaction/savepoint
      // so both `main.attachment_owner_refs` and `temp._ic_att_sync_meta` roll back together on abort.
      reconcile()
      return true
    }
    if (status.catalog_dirty) {
      const liveLegacy = readLiveLegacyIds()
      const syncedLegacy = readSyncedLegacyIds()
      const changed = liveLegacy.length !== syncedLegacy.length
        || liveLegacy.some((id, i) => id !== syncedLegacy[i])
      if (changed) {
        reconcile({ liveLegacy })
        return true
      }
      withSavepoint(db, 'ic_att_clear_cat', () => {
        stmts.clearCatalogDirty.run()
      })
      if (status.has_dirty) flush({ updateState: false, status })
      return true
    }
    if (status.has_dirty) {
      flush({ updateState: false, status })
    }
    return true
  }

  function start() {
    if (state) return state === 'ready'
    try {
      const found = inspectAttachmentRefIndex(db)
      if (found.status === 'conflict') {
        disable(found.conflict)
        return false
      }
      if (found.status === 'absent') {
        withSavepoint(db, 'ic_att_create', () => db.exec(SCHEMA_SQL))
      }
      installTriggers()
      prepareStatements()
      reconcile()
      state = 'ready'
      return true
    } catch (err) {
      disable(err?.message || 'start_failed')
      return false
    }
  }

  function lookupIndexedScopes(ids, out, { excludeCardId = '' } = {}) {
    if (!ids.length) return true
    if (!ensureSynced()) return false
    const skipCard = String(excludeCardId || '').trim()
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200)
      for (const row of iterateRows(stmts.lookupScopes, JSON.stringify(chunk), skipCard, skipCard)) {
        const bucket = out.get(row._att)
        if (bucket) {
          bucket.push({
            projectId: String(row._pid || ''),
            topicId: String(row._tid || ''),
            todoId: String(row._cid || ''),
          })
        }
      }
    }
    return true
  }

  function rebuild() {
    if (!state) {
      start()
      return
    }
    if (state !== 'ready') return
    if (!verifyStillOwned()) return
    rowSelectCache.clear()
    cachedRowSelectSv = -1
    installTriggers()
    reconcile()
  }

  return {
    start,
    flush,
    ensureSynced,
    lookupIndexedScopes,
    rebuild,
    isAvailable: () => state === 'ready',
    conflictReason: () => conflictReason,
  }
}
