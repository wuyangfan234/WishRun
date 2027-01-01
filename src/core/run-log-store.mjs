// #187 Run-log table: the run rows of a card (role 'run', src/shared/run-log.mjs) live in todo_run_log, one SQL row
// per entry, instead of inside todos.build_chat_json.
//
// Why: a card row carries its diff and conversation JSON (~55 KB in production) and SQLite rewrites the whole row on
// every change. The run log grew that row by up to 240 entries and was appended every 1.5 s while a card ran, so each
// flush rewrote ~100 KB. Here a flush inserts a few small rows and never touches the card row; every other card
// write (updateTodo, timeline, phase) rewrites a row that no longer contains the run log.
//
// Layout
//   todos.build_chat_json   the conversation rows only (role user / assistant / …), same JSON array as before
//   todo_run_log            (todo_id, pos) → entry_json, removed with the card (ON DELETE CASCADE). `pos` is the
//                           append order inside the card. A plain table with (todo_id, pos) as its unique index, not
//                           one clustered by card (WITHOUT ROWID): that form keeps at most ~1 KB of a row in the
//                           b-tree page and gives every longer row (a text row can reach 6 KB) a 4 KB overflow page
//                           of its own. Measured on the same rows with 5 % / 30 % / 100 % of them over 1 KB, the
//                           clustered file was 1.2× / 1.6× / 2.2× the size and a flush wrote 1.2× / 1.4× / 1.6× the
//                           WAL pages, while reading a card stayed within 10 % either way.
//     entry_json = '{…}'    one run row, byte for byte the JSON the row had inside build_chat_json. Kept whole
//                           rather than split into columns: a row distinguishes `ms: null` from a missing `ms`, and
//                           key order is part of the JSON the API returns; neither survives a column round trip.
//     entry_json IS NULL    marker: «a conversation row sits here». buildChat interleaves both kinds in append
//                           order (a note sent mid-run lands between run rows whose `at` is older), so the position
//                           is stored, not derived from timestamps. Markers pair with the conversation rows from the
//                           newest backwards; conversation rows older than the first run row need no marker.
//   seq / at / type / src / run_id / call_id / tool / status / text are VIRTUAL generated columns over entry_json:
//   queryable, never stored, cannot drift from the row. SQLite evaluates them when a row is written (about 1 µs a
//   row), so text that is not JSON is refused by the table itself.
//
// A card row that still holds run rows («not split»: a database from before #187, or a row an older build wrote
// after a rollback) is read as before and split by the migration at the next open, or by the first write that
// appends to it, whichever comes first. This build never adds table rows to such a card without splitting it, so
// table rows next to an unsplit row can only be older than the run rows in the row; mergeBuildChat relies on that.
//
// Reading (mergeBuildChat) returns exactly the list the single JSON array used to hold; the two caps
// (MAX_CHAT_ENTRIES / MAX_RUN_LOG_ENTRIES, clampBuildChat) are enforced on write as before, so the table holds at
// most 240 run rows + 24 markers per card.
import { RUN_LOG_ROLE } from '../shared/run-log.mjs'
import { MAX_CHAT_ENTRIES, MAX_RUN_LOG_ENTRIES } from './diff-budget.mjs'

export const RUN_LOG_TABLE = 'todo_run_log'
export const RUN_LOG_PENDING_INDEX = 'idx_todos_chat_unsplit'
// #615 Monotonic per-card seq floor persisted in kv_state when pruning removes the highest seq row of a card,
// preventing seq reuse (and client mergeRunLog dedupe drops) if the card is later reopened.
export const RUN_LOG_SEQ_KV_PREFIX = 'run_log_seq:'
export const runLogSeqKvKey = todoId => `${RUN_LOG_SEQ_KV_PREFIX}${String(todoId || '')}`

// #615 Bounded retention for todo_run_log on terminal (done/closed) cards.
// Default 14 days (aligns with #439 kernel retention), reinforced by a per-card cap on terminal cards,
// and an instant env rollback switch (`INFINITE_CODE_RUN_LOG_RETENTION=0|off|false|no`).
export const RUN_LOG_RETENTION_ENV = Object.freeze({
  enabled: 'INFINITE_CODE_RUN_LOG_RETENTION',
  days: 'INFINITE_CODE_RUN_LOG_RETENTION_DAYS',
  maxRowsPerCard: 'INFINITE_CODE_RUN_LOG_MAX_ROWS_PER_CARD',
  maxBytesPerCard: 'INFINITE_CODE_RUN_LOG_MAX_BYTES_PER_CARD',
  batchRows: 'INFINITE_CODE_RUN_LOG_CLEANUP_BATCH_ROWS',
  maxBatches: 'INFINITE_CODE_RUN_LOG_CLEANUP_MAX_BATCHES',
})
export const DEFAULT_RUN_LOG_RETENTION_DAYS = 14
export const MIN_RUN_LOG_RETENTION_DAYS = 1
export const MAX_RUN_LOG_RETENTION_DAYS = 365
export const DEFAULT_RUN_LOG_MAX_ROWS_PER_CARD = 80
export const DEFAULT_RUN_LOG_MAX_BYTES_PER_CARD = 64 * 1024
export const DEFAULT_RUN_LOG_CLEANUP_BATCH_ROWS = 500
export const DEFAULT_RUN_LOG_CLEANUP_MAX_BATCHES = 40
const MAX_RUN_LOG_CAP_ROWS = 10_000
const MAX_RUN_LOG_CAP_BYTES = 64 * 1024 * 1024
const MAX_RUN_LOG_BATCH_ROWS = 10_000
const MAX_RUN_LOG_MAX_BATCHES = 1_000
const DAY_MS = 24 * 60 * 60 * 1000

const parseEnabledFlag = raw => {
  if (typeof raw === 'boolean') return raw
  if (raw === 0) return false
  if (raw === 1) return true
  const text = String(raw ?? '').trim()
  if (!text) return null
  if (/^(0|off|false|no)$/i.test(text)) return false
  if (/^(1|on|true|yes)$/i.test(text)) return true
  return null
}

const parsePositiveInt = (raw, min, max) => {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return null
  if (typeof raw === 'string' && !/^\d+$/.test(raw.trim())) return null
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n) || n < 1) return null
  return Math.max(min, Math.min(max, n))
}

const parseNonNegativeInt = (raw, max) => {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return null
  if (typeof raw === 'string' && !/^\d+$/.test(raw.trim())) return null
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n) || n < 0) return null
  return Math.min(max, n)
}

/**
 * Resolves the effective todo_run_log retention policy from explicit options + environment variables.
 * Fail-closed on malformed/non-positive retention days (falls back to default instead of deleting all rows).
 */
export function resolveRunLogRetentionPolicy(options = {}, { env = process.env, fallbackDays = null } = {}) {
  const opts = options === false ? { enabled: false } : (options && typeof options === 'object' ? options : {})
  const explicitEnabled = parseEnabledFlag(opts.enabled)
  const envEnabled = parseEnabledFlag(env?.[RUN_LOG_RETENTION_ENV.enabled])
  const enabled = explicitEnabled !== null ? explicitEnabled : (envEnabled !== null ? envEnabled : true)

  const defaultDays = (() => {
    const fb = parsePositiveInt(fallbackDays, MIN_RUN_LOG_RETENTION_DAYS, MAX_RUN_LOG_RETENTION_DAYS)
    return fb !== null && fb < DEFAULT_RUN_LOG_RETENTION_DAYS ? fb : DEFAULT_RUN_LOG_RETENTION_DAYS
  })()
  const days = parsePositiveInt(opts.days ?? opts.retentionDays, MIN_RUN_LOG_RETENTION_DAYS, MAX_RUN_LOG_RETENTION_DAYS)
    ?? parsePositiveInt(env?.[RUN_LOG_RETENTION_ENV.days], MIN_RUN_LOG_RETENTION_DAYS, MAX_RUN_LOG_RETENTION_DAYS)
    ?? defaultDays

  const maxRowsPerCard = parseNonNegativeInt(opts.maxRowsPerCard, MAX_RUN_LOG_CAP_ROWS)
    ?? parseNonNegativeInt(env?.[RUN_LOG_RETENTION_ENV.maxRowsPerCard], MAX_RUN_LOG_CAP_ROWS)
    ?? DEFAULT_RUN_LOG_MAX_ROWS_PER_CARD

  const maxBytesPerCard = parseNonNegativeInt(opts.maxBytesPerCard, MAX_RUN_LOG_CAP_BYTES)
    ?? parseNonNegativeInt(env?.[RUN_LOG_RETENTION_ENV.maxBytesPerCard], MAX_RUN_LOG_CAP_BYTES)
    ?? DEFAULT_RUN_LOG_MAX_BYTES_PER_CARD

  const batchRows = parsePositiveInt(opts.batchRows, 1, MAX_RUN_LOG_BATCH_ROWS)
    ?? parsePositiveInt(env?.[RUN_LOG_RETENTION_ENV.batchRows], 1, MAX_RUN_LOG_BATCH_ROWS)
    ?? DEFAULT_RUN_LOG_CLEANUP_BATCH_ROWS

  const maxBatches = parsePositiveInt(opts.maxBatches, 1, MAX_RUN_LOG_MAX_BATCHES)
    ?? parsePositiveInt(env?.[RUN_LOG_RETENTION_ENV.maxBatches], 1, MAX_RUN_LOG_MAX_BATCHES)
    ?? DEFAULT_RUN_LOG_CLEANUP_MAX_BATCHES

  return { enabled, days, maxRowsPerCard, maxBytesPerCard, batchRows, maxBatches }
}

/**
 * Pure prefix-pruning planner for one terminal card's todo_run_log rows (ordered by pos ASC).
 * Always deletes a contiguous prefix (`pos < keepFromPos`, or all rows when `keepFromPos === null`),
 * so remaining `pos` stay strictly ascending without holes and markers after the earliest kept run row stay aligned.
 */
export function planCardRunLogPrune(rows, { cardUpdatedAt = 0, cutoff = 0, maxRowsPerCard = 0, maxBytesPerCard = 0 } = {}) {
  if (!Array.isArray(rows) || !rows.length) return { toDelete: 0, keepFromPos: null, ageKeepFromPos: null }
  const fallbackAt = Number.isFinite(Number(cardUpdatedAt)) && Number(cardUpdatedAt) > 0 ? Number(cardUpdatedAt) : 0

  let runCount = 0
  let sawExpiredRun = false
  let ageKeepFromPos = null
  for (const row of rows) {
    if (!row.is_run) continue
    runCount += 1
    const rawAt = row.at
    const effAt = (rawAt !== null && rawAt !== undefined && Number.isFinite(Number(rawAt)) && Number(rawAt) > 0)
      ? Number(rawAt)
      : fallbackAt
    // Fail-closed: unknown/non-positive timestamps (or non-positive cutoff) are never treated as expired.
    if (effAt <= 0 || cutoff <= 0 || effAt >= cutoff) {
      ageKeepFromPos = sawExpiredRun ? Number(row.pos) : Number(rows[0].pos)
      break
    }
    sawExpiredRun = true
  }

  // Only orphan markers exist in todo_run_log for this card: reclaim once the card itself is past cutoff.
  if (runCount === 0) {
    if (cutoff > 0 && fallbackAt > 0 && fallbackAt < cutoff) {
      return { toDelete: rows.length, keepFromPos: null, ageKeepFromPos: null }
    }
    return { toDelete: 0, keepFromPos: null, ageKeepFromPos: null }
  }

  // Every run row is past cutoff: remove all rows (run rows + markers) of this card.
  if (ageKeepFromPos === null) {
    return { toDelete: rows.length, keepFromPos: null, ageKeepFromPos: null }
  }

  // Optional per-card cap over the surviving fresh suffix (always keeps at least the newest 1 run row).
  let keepFromPos = ageKeepFromPos
  if (maxRowsPerCard > 0 || maxBytesPerCard > 0) {
    let keptRuns = 0
    let keptBytes = 0
    let capKeepFromPos = null
    let capExceeded = false
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i]
      const pos = Number(row.pos)
      if (pos < ageKeepFromPos) break
      if (!row.is_run) continue
      const rowBytes = Number(row.bytes || 0)
      if (maxRowsPerCard > 0 && keptRuns + 1 > maxRowsPerCard) { capExceeded = true; break }
      if (maxBytesPerCard > 0 && keptRuns > 0 && keptBytes + rowBytes > maxBytesPerCard) { capExceeded = true; break }
      keptRuns += 1
      keptBytes += rowBytes
      capKeepFromPos = pos
    }
    if (capExceeded && capKeepFromPos !== null && capKeepFromPos > keepFromPos) {
      keepFromPos = capKeepFromPos
    }
  }

  let toDelete = 0
  for (const row of rows) {
    if (Number(row.pos) < keepFromPos) toDelete += 1
    else break
  }
  return { toDelete, keepFromPos, ageKeepFromPos }
}

// Run fn inside a short write transaction (BEGIN IMMEDIATE ... COMMIT), or a nested SAVEPOINT if already inside one.
function withShortWriteTx(db, name, fn) {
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
// Cards whose build_chat_json still holds run rows (a database from before #187, or one an older build wrote to
// after a rollback). The partial index is empty once they are moved, so the check at every open costs nothing, and
// SQLite keeps it current whichever build writes the row. Must stay textually identical in the index and the query.
const PENDING_WHERE = `instr(build_chat_json, '"role":"${RUN_LOG_ROLE}"') > 0`

const virtual = (name, type, path) => `${name} ${type} GENERATED ALWAYS AS (json_extract(entry_json, '$.${path}')) VIRTUAL`
export const RUN_LOG_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ${RUN_LOG_TABLE} (
    todo_id TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
    pos INTEGER NOT NULL,
    entry_json TEXT,
    ${virtual('seq', 'INTEGER', 'seq')},
    ${virtual('at', 'INTEGER', 'at')},
    ${virtual('type', 'TEXT', 'type')},
    ${virtual('src', 'TEXT', 'src')},
    ${virtual('run_id', 'TEXT', 'runId')},
    ${virtual('call_id', 'TEXT', 'callId')},
    ${virtual('tool', 'TEXT', 'name')},
    ${virtual('status', 'TEXT', 'status')},
    ${virtual('text', 'TEXT', 'text')},
    PRIMARY KEY (todo_id, pos)
  );
  CREATE INDEX IF NOT EXISTS ${RUN_LOG_PENDING_INDEX} ON todos(id) WHERE ${PENDING_WHERE};
`

/** Same test clampBuildChat uses to tell the two budgets apart. */
export const isRunRow = entry => entry?.role === RUN_LOG_ROLE

const EMPTY = Object.freeze([])

/**
 * buildChat as stored before #187: the rows of todos.build_chat_json (`stored`) and the table rows of the card
 * (`slots`, in pos order; null = marker) interleaved in append order. Without table rows it is `stored` itself.
 * `stored` is the conversation rows; if the row was not split yet, everything from its first run row on was
 * appended after the table rows and follows them.
 */
export function mergeBuildChat(stored, slots) {
  if (!slots || !slots.length) return stored
  const all = Array.isArray(stored) ? stored : []
  const cut = all.findIndex(isRunRow)
  if (cut >= 0) return [...mergeBuildChat(all.slice(0, cut), slots), ...all.slice(cut)]
  const list = all
  let marks = 0
  for (const slot of slots) if (slot === null) marks += 1
  // Markers pair with the newest conversation rows. More markers than rows (the row list was cut from outside):
  // the oldest markers have nothing left to place.
  const lead = Math.max(0, list.length - marks)
  let stale = Math.max(0, marks - list.length)
  const out = list.slice(0, lead)
  let next = lead
  for (const slot of slots) {
    if (slot !== null) out.push(slot)
    else if (stale > 0) stale -= 1
    else out.push(list[next++])
  }
  return out
}

// "3,4,7" strictly ascending?
function ascending(csv) {
  let prev = -1
  let cur = 0
  for (let i = 0; i <= csv.length; i += 1) {
    const c = i < csv.length ? csv.charCodeAt(i) : 44
    if (c === 44) {
      if (cur <= prev) return false
      prev = cur
      cur = 0
    } else {
      cur = cur * 10 + (c - 48)
    }
  }
  return true
}

/** Statements over todo_run_log for one connection. The table must exist (RUN_LOG_SCHEMA_SQL). */
export function createRunLogStore(db) {
  // One result row per card: SQLite concatenates the entries and JS parses once, as it did with the single JSON
  // column. The range scan on the primary-key index yields pos order; `p` proves it (an aggregate without ORDER BY
  // promises no order, and its ORDER BY form sorts through a temp b-tree on every read).
  const AGG = "group_concat(pos, ',') AS p, group_concat(COALESCE(entry_json, 'null'), ',') AS j"
  const readOne = db.prepare(`SELECT ${AGG} FROM ${RUN_LOG_TABLE} WHERE todo_id = ?`)
  const readMany = db.prepare(`SELECT todo_id, ${AGG} FROM ${RUN_LOG_TABLE} WHERE todo_id IN (SELECT value FROM json_each(?)) GROUP BY todo_id`)
  const readRows = db.prepare(`SELECT entry_json FROM ${RUN_LOG_TABLE} WHERE todo_id = ? ORDER BY pos`)
  const topPos = db.prepare(`SELECT MAX(pos) AS top FROM ${RUN_LOG_TABLE} WHERE todo_id = ?`)
  const insert = db.prepare(`INSERT INTO ${RUN_LOG_TABLE} (todo_id, pos, entry_json) VALUES (?, ?, ?)`)
  // First statement of a flush: takes the write lock, places the row after the card's last one and inserts nothing
  // when the card is gone.
  const insertNext = db.prepare(`
    INSERT INTO ${RUN_LOG_TABLE} (todo_id, pos, entry_json)
    SELECT t.id, COALESCE((SELECT MAX(pos) FROM ${RUN_LOG_TABLE} WHERE todo_id = t.id), 0) + 1, ? FROM todos t WHERE t.id = ?
    RETURNING pos
  `)
  const clear = db.prepare(`DELETE FROM ${RUN_LOG_TABLE} WHERE todo_id = ?`)
  // Answered from the partial index alone (empty once every card is split); the card row is not read.
  const unsplit = db.prepare(`SELECT 1 AS hit FROM todos INDEXED BY ${RUN_LOG_PENDING_INDEX} WHERE id = ? AND ${PENDING_WHERE}`)
  // Keep the newest N rows of one kind: delete from the row N places behind the newest on down.
  const evict = kind => db.prepare(`
    DELETE FROM ${RUN_LOG_TABLE} WHERE todo_id = ? AND entry_json ${kind} AND pos <= (
      SELECT pos FROM ${RUN_LOG_TABLE} WHERE todo_id = ? AND entry_json ${kind} ORDER BY pos DESC LIMIT 1 OFFSET ?)
  `)
  const evictRuns = evict('IS NOT NULL')
  const evictMarkers = evict('IS NULL')
  const hasKvState = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kv_state'").get())
  const readSeqFloorStmt = hasKvState ? db.prepare('SELECT value_json FROM kv_state WHERE key = ?') : null

  function parse(todoId, row) {
    if (!row || row.j === null || row.j === undefined) return EMPTY
    if (ascending(String(row.p))) {
      try { return JSON.parse(`[${row.j}]`) } catch {}
    }
    // Out of order or one unreadable row: read row by row; a row that does not parse is left out.
    const out = []
    for (const r of readRows.all(todoId)) {
      if (r.entry_json === null) { out.push(null); continue }
      try { out.push(JSON.parse(r.entry_json)) } catch {}
    }
    return out
  }

  /** Table rows of one card in pos order (run row objects, null = marker). */
  function slots(todoId) {
    return parse(todoId, readOne.get(todoId))
  }

  /** The same for many cards in one query: Map(todoId → slots), cards without rows are absent. */
  function slotsOf(todoIds) {
    const out = new Map()
    if (!todoIds.length) return out
    for (const row of readMany.all(JSON.stringify(todoIds))) out.set(row.todo_id, parse(row.todo_id, row))
    return out
  }

  /**
   * Writes `entries` (buildChat rows in order, both kinds) behind the card's existing table rows, or as its only
   * rows with `replace`. A run row becomes a table row; a conversation row becomes a marker, unless the card has no
   * table row yet (then it simply precedes them all). The caller stores the conversation rows themselves and runs
   * inside its own transaction.
   */
  function write(todoId, entries, { replace = false } = {}) {
    if (replace) clear.run(todoId)
    let top = replace ? 0 : Number(topPos.get(todoId)?.top || 0)
    for (const entry of entries) {
      if (isRunRow(entry)) insert.run(todoId, top += 1, JSON.stringify(entry))
      else if (top > 0) insert.run(todoId, top += 1, null)
    }
  }

  /** Both caps after an append (clampBuildChat keeps the newest rows of each kind; so does this). */
  function trim(todoId) {
    evictRuns.run(todoId, todoId, MAX_RUN_LOG_ENTRIES)
    evictMarkers.run(todoId, todoId, MAX_CHAT_ENTRIES)
  }

  /** Does the card row still hold run rows (see «not split» above)? */
  function pending(todoId) {
    return Boolean(unsplit.get(todoId))
  }

  /**
   * Appends run rows only; false when the card does not exist. Atomic, safe inside an open transaction. The first
   * statement is the insert, so the write lock is taken before anything is read. Not for a pending card.
   */
  function appendRuns(todoId, rows) {
    db.exec('SAVEPOINT run_log_append')
    try {
      let stored = true
      let top = 0
      for (const row of rows) {
        if (top > 0) { insert.run(todoId, top += 1, JSON.stringify(row)); continue }
        const first = insertNext.get(JSON.stringify(row), todoId)
        if (!first) { stored = false; break }
        top = Number(first.pos)
      }
      if (stored && top > 0) evictRuns.run(todoId, todoId, MAX_RUN_LOG_ENTRIES)
      db.exec('RELEASE run_log_append')
      return stored
    } catch (err) {
      try { db.exec('ROLLBACK TO run_log_append; RELEASE run_log_append') } catch {}
      throw err
    }
  }

  /** Persisted monotonic seq floor for a card whose old run rows were pruned (0 when none). */
  function seqFloor(todoId) {
    if (!readSeqFloorStmt) return 0
    const row = readSeqFloorStmt.get(runLogSeqKvKey(todoId))
    const n = Math.floor(Number(row?.value_json))
    return Number.isSafeInteger(n) && n > 0 ? n : 0
  }

  /** Run rows + markers of one card as stored (pos, entry_json), for backups. */
  function rawRows(todoId) {
    return db.prepare(`SELECT todo_id, pos, entry_json FROM ${RUN_LOG_TABLE} WHERE todo_id = ? ORDER BY pos`).all(todoId)
  }

  // Lazily prepared statements for #615 retention pruning (zero startup cost for connections that never prune).
  let pruneStmts = null
  function ensurePruneStmts() {
    if (pruneStmts) return pruneStmts
    pruneStmts = {
      listCandidates: db.prepare(`
        SELECT t.id, t.updated_at
        FROM todos t
        WHERE t.phase IN ('done', 'closed')
          AND EXISTS (SELECT 1 FROM ${RUN_LOG_TABLE} r WHERE r.todo_id = t.id)
          AND t.id NOT IN (SELECT id FROM todos INDEXED BY ${RUN_LOG_PENDING_INDEX} WHERE ${PENDING_WHERE})
        ORDER BY t.updated_at ASC, t.id ASC
      `),
      readCardStatus: db.prepare('SELECT phase, updated_at FROM todos WHERE id = ?'),
      readCardMeta: db.prepare(`
        SELECT pos,
               entry_json IS NOT NULL AS is_run,
               CASE WHEN entry_json IS NULL THEN 0 ELSE length(CAST(entry_json AS BLOB)) END AS bytes,
               CASE WHEN entry_json IS NOT NULL AND typeof(at) IN ('integer', 'real') THEN at ELSE NULL END AS at
        FROM ${RUN_LOG_TABLE}
        WHERE todo_id = ?
        ORDER BY pos ASC
      `),
      deletePrefix: db.prepare(`
        DELETE FROM ${RUN_LOG_TABLE}
        WHERE todo_id = ?
          AND pos IN (
            SELECT pos FROM ${RUN_LOG_TABLE}
            WHERE todo_id = ?
              AND (? IS NULL OR pos < ?)
            ORDER BY pos ASC
            LIMIT ?
          )
        RETURNING pos,
                  entry_json IS NOT NULL AS is_run,
                  CASE WHEN entry_json IS NULL THEN 0 ELSE length(CAST(entry_json AS BLOB)) END AS bytes,
                  CASE WHEN entry_json IS NOT NULL AND typeof(seq) IN ('integer', 'real') THEN CAST(seq AS INTEGER) ELSE 0 END AS seq
      `),
      readRemainingSeq: db.prepare(`
        SELECT COUNT(*) AS run_count,
               COALESCE(MAX(CASE WHEN typeof(seq) IN ('integer', 'real') THEN CAST(seq AS INTEGER) ELSE 0 END), 0) AS max_seq
        FROM ${RUN_LOG_TABLE}
        WHERE todo_id = ? AND entry_json IS NOT NULL
      `),
      upsertSeqFloor: hasKvState
        ? db.prepare(`
            INSERT INTO kv_state (key, value_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET
              value_json = CASE
                WHEN CAST(excluded.value_json AS INTEGER) > CAST(kv_state.value_json AS INTEGER)
                  THEN excluded.value_json
                ELSE kv_state.value_json
              END,
              updated_at = CASE
                WHEN CAST(excluded.value_json AS INTEGER) > CAST(kv_state.value_json AS INTEGER)
                  THEN excluded.updated_at
                ELSE kv_state.updated_at
              END
          `)
        : null,
    }
    return pruneStmts
  }

  /**
   * #615 Bounded, batched retention cleanup over todo_run_log for terminal (done/closed) cards.
   * - Never modifies non-terminal (active) cards or unsplit legacy cards.
   * - Inspects candidates read-only before opening a short write transaction (`batchRows` rows per commit,
   *   at most `maxBatches` commits per call), so a clean database takes zero write locks and large backlogs
   *   drain across short non-blocking batches.
   * - Always deletes strictly in ascending `pos` prefix order (`pos < keepFromPos`), keeping `pos` ascending,
   *   markers aligned with conversation rows, and `MAX(pos)`/`lastRunLogSeq` intact even if capped mid-card.
   */
  function prune({ now = Date.now(), env = process.env, fallbackDays = null, ...opts } = {}) {
    const policy = resolveRunLogRetentionPolicy(opts, { env, fallbackDays })
    const nowTs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
    const cutoff = nowTs - policy.days * DAY_MS
    const report = {
      enabled: policy.enabled,
      retentionDays: policy.days,
      cutoff,
      maxRowsPerCard: policy.maxRowsPerCard,
      maxBytesPerCard: policy.maxBytesPerCard,
      batchRows: policy.batchRows,
      maxBatches: policy.maxBatches,
      batches: 0,
      cardsScanned: 0,
      cardsPruned: 0,
      cardsEmptied: 0,
      rowsDeleted: 0,
      runRowsDeleted: 0,
      markersDeleted: 0,
      rowsDeletedByAge: 0,
      rowsDeletedByCap: 0,
      bytesFreed: 0,
      capped: false,
    }
    if (!policy.enabled) return { ...report, skipped: 'disabled' }

    const stmts = ensurePruneStmts()
    const candidates = stmts.listCandidates.all()
    if (!candidates.length) return report

    const scannedIds = new Set()
    const prunedIds = new Set()
    const planOpts = updatedAt => ({
      cardUpdatedAt: Number(updatedAt || 0),
      cutoff,
      maxRowsPerCard: policy.maxRowsPerCard,
      maxBytesPerCard: policy.maxBytesPerCard,
    })
    const inspect = (todoId, updatedAt) => planCardRunLogPrune(stmts.readCardMeta.all(todoId), planOpts(updatedAt))

    let cardIdx = 0
    for (let batch = 0; batch < policy.maxBatches && cardIdx < candidates.length; batch += 1) {
      // Read-only planning pass: gather up to batchRows of work without taking a write lock.
      const batchTargets = []
      let plannedRows = 0
      let scanIdx = cardIdx
      while (scanIdx < candidates.length && plannedRows < policy.batchRows) {
        const cand = candidates[scanIdx]
        scannedIds.add(cand.id)
        const plan = inspect(cand.id, cand.updated_at)
        scanIdx += 1
        if (plan.toDelete > 0) {
          batchTargets.push({ id: cand.id, idx: scanIdx - 1 })
          plannedRows += plan.toDelete
        }
      }
      if (!batchTargets.length) {
        cardIdx = scanIdx
        break
      }

      // Short write transaction: re-verify terminal status & plan inside the write lock (TOCTOU-safe).
      const outcome = withShortWriteTx(db, 'run_log_prune', () => {
        let budget = policy.batchRows
        let firstUnfinishedIdx = -1
        let txDeleted = 0
        let txRunDeleted = 0
        let txMarkersDeleted = 0
        let txAgeDeleted = 0
        let txCapDeleted = 0
        let txBytesFreed = 0
        let txEmptied = 0
        const txPrunedIds = []

        for (const target of batchTargets) {
          if (budget <= 0) {
            if (firstUnfinishedIdx < 0) firstUnfinishedIdx = target.idx
            break
          }
          const card = stmts.readCardStatus.get(target.id)
          if (!card || (card.phase !== 'done' && card.phase !== 'closed') || pending(target.id)) continue
          const plan = inspect(target.id, card.updated_at)
          if (!plan.toDelete) continue

          const deleted = stmts.deletePrefix.all(target.id, target.id, plan.keepFromPos, plan.keepFromPos, budget)
          if (!deleted.length) continue

          txPrunedIds.push(target.id)
          let maxDeletedSeq = 0
          for (const row of deleted) {
            txDeleted += 1
            if (row.is_run) {
              txRunDeleted += 1
              const rowSeq = Number(row.seq || 0)
              if (Number.isSafeInteger(rowSeq) && rowSeq > maxDeletedSeq) maxDeletedSeq = rowSeq
            } else {
              txMarkersDeleted += 1
            }
            txBytesFreed += Number(row.bytes || 0)
            if (plan.ageKeepFromPos === null || Number(row.pos) < plan.ageKeepFromPos) txAgeDeleted += 1
            else txCapDeleted += 1
          }
          // Persist the card's highest deleted seq atomically in the same transaction whenever the last run row
          // (or a row with higher seq than any remaining row) is removed, so reopening never reuses old seqs.
          if (maxDeletedSeq > 0 && stmts.upsertSeqFloor) {
            const remain = stmts.readRemainingSeq.get(target.id)
            if (Number(remain?.run_count || 0) === 0 || maxDeletedSeq > Number(remain?.max_seq || 0)) {
              stmts.upsertSeqFloor.run(runLogSeqKvKey(target.id), String(maxDeletedSeq), nowTs)
            }
          }
          budget -= deleted.length

          if (deleted.length < plan.toDelete) {
            if (firstUnfinishedIdx < 0) firstUnfinishedIdx = target.idx
            break
          }
          if (plan.keepFromPos === null) txEmptied += 1
        }

        return {
          firstUnfinishedIdx,
          txDeleted,
          txRunDeleted,
          txMarkersDeleted,
          txAgeDeleted,
          txCapDeleted,
          txBytesFreed,
          txEmptied,
          txPrunedIds,
        }
      })

      if (outcome.txDeleted > 0) {
        report.batches += 1
        report.rowsDeleted += outcome.txDeleted
        report.runRowsDeleted += outcome.txRunDeleted
        report.markersDeleted += outcome.txMarkersDeleted
        report.rowsDeletedByAge += outcome.txAgeDeleted
        report.rowsDeletedByCap += outcome.txCapDeleted
        report.bytesFreed += outcome.txBytesFreed
        report.cardsEmptied += outcome.txEmptied
        for (const id of outcome.txPrunedIds) prunedIds.add(id)
      }
      cardIdx = outcome.firstUnfinishedIdx >= 0 ? outcome.firstUnfinishedIdx : scanIdx
    }

    // Check accurately whether eligible work remains after hitting maxBatches.
    if (cardIdx < candidates.length) {
      for (let i = cardIdx; i < candidates.length; i += 1) {
        const cand = candidates[i]
        const card = stmts.readCardStatus.get(cand.id)
        if (!card || (card.phase !== 'done' && card.phase !== 'closed') || pending(cand.id)) continue
        if (inspect(cand.id, card.updated_at).toDelete > 0) {
          report.capped = true
          break
        }
      }
    }

    report.cardsScanned = scannedIds.size
    report.cardsPruned = prunedIds.size
    return report
  }

  return { slots, slotsOf, write, trim, pending, appendRuns, rawRows, seqFloor, prune }
}

/** Standalone helper for reading a card's persisted pruned seq floor (0 when none). */
export function getRunLogSeqFloor(db, todoId, store = createRunLogStore(db)) {
  return store.seqFloor(todoId)
}

/** Standalone helper for pruning todo_run_log on an existing SQLite handle. */
export function pruneRunLogs(db, options = {}, store = createRunLogStore(db)) {
  return store.prune(options)
}

const parseList = raw => { try { const v = JSON.parse(raw); return Array.isArray(v) ? v : null } catch { return null } }

/**
 * Moves the run rows still inside todos.build_chat_json into todo_run_log. Runs at every open of the core
 * database; after the first pass the pending index is empty and nothing is read.
 *  - One transaction: either every pending card is moved or none is; a failure leaves the rows where they were.
 *  - Layout only: buildChat reads the same before and after (nothing is clamped, updated_at is not touched).
 *  - Repeatable: a moved card no longer matches. Run rows an older build appended to build_chat_json after a
 *    rollback are moved behind the card's table rows on the next open.
 *  - Not required for the kernel to work: an unsplit card reads the same, and the first append splits it
 *    (db.mjs writeTodo), so a failed pass only postpones the move.
 * Returns { cards, rows } actually moved.
 */
export function migrateRunLogRows(db, store = createRunLogStore(db)) {
  const pending = db.prepare(`SELECT id FROM todos WHERE ${PENDING_WHERE}`).all().map(r => r.id)
  const moved = { cards: 0, rows: 0 }
  if (!pending.length) return moved
  const read = db.prepare('SELECT build_chat_json FROM todos WHERE id = ?')
  const setConv = db.prepare('UPDATE todos SET build_chat_json = ? WHERE id = ?')
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of pending) {
      const stored = parseList(read.get(id)?.build_chat_json)
      if (!stored || !stored.some(isRunRow)) continue // the text only looks like a run row (nested value); nothing to move
      const chat = mergeBuildChat(stored, store.slots(id))
      // The card row first: its freed pages are reused by the table rows written next.
      setConv.run(JSON.stringify(chat.filter(entry => !isRunRow(entry))), id)
      store.write(id, chat, { replace: true })
      moved.cards += 1
      moved.rows += chat.reduce((n, entry) => n + (isRunRow(entry) ? 1 : 0), 0)
    }
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw err
  }
  return moved
}

/**
 * The reverse layout change, for rolling back to a build from before #187: every card's table rows go back into
 * build_chat_json (the list buildChat returns) and the table is emptied. One transaction. A build with this module
 * moves them out again at its next open. Returns { cards, rows }.
 */
export function restoreRunLogRows(db, store = createRunLogStore(db)) {
  const ids = db.prepare(`SELECT DISTINCT todo_id AS id FROM ${RUN_LOG_TABLE}`).all().map(r => r.id)
  const restored = { cards: 0, rows: 0 }
  if (!ids.length) return restored
  const read = db.prepare('SELECT build_chat_json FROM todos WHERE id = ?')
  const setChat = db.prepare('UPDATE todos SET build_chat_json = ? WHERE id = ?')
  const clear = db.prepare(`DELETE FROM ${RUN_LOG_TABLE} WHERE todo_id = ?`)
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of ids) {
      const row = read.get(id)
      const slots = store.slots(id)
      if (row) {
        setChat.run(JSON.stringify(mergeBuildChat(parseList(row.build_chat_json) || [], slots)), id)
        restored.cards += 1
        restored.rows += slots.reduce((n, slot) => n + (slot === null ? 0 : 1), 0)
      }
      clear.run(id)
    }
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw err
  }
  return restored
}
