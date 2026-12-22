// Task relevance for the memory home (#298). SQLite FTS5 holds a pre-tokenized inverted index of every
// memory in force; ranking statistics are always computed inside the caller's injectable set. FTS5's own
// bm25() takes document frequencies and lengths from the whole table, which would let rows the caller
// cannot read move the order of the rows it can. Without FTS5 the same scorer is fed by in-process tokenizing.
import { createHash } from 'node:crypto'
import { memoryTextTokens } from './memory-ops.mjs'

export const MEMORY_RELEVANCE_ENV = 'INFINITE_CODE_MEMORY_RELEVANCE'
export const MEMORY_TASK_BODY_CHARS = 2000
export const MEMORY_TASK_MAX_TERMS = 96
// Bump when the token rules below change: every stored digest then mismatches and the rows are re-indexed.
const RULES = 'v1'
const MAX_TOKEN_CHARS = 64
const TITLE_WEIGHT = 3
// Chosen on the training tasks of test/fixtures/recall-memory.mjs and frozen before the held-out run.
export const MEMORY_RELEVANCE_MIN_TERMS = 2
export const MEMORY_RELEVANCE_CODE_WEIGHT = 3
const FTS_TABLE = 'memories_fts'
const DOCS_TABLE = 'memories_fts_docs'
const TERMS_TABLE = 'memories_fts_terms'
const TOUCH = 'memories_fts_touch'
// What this module creates, to the letter: tables under these names are this index only if they match.
const FTS_DDL = `CREATE VIRTUAL TABLE ${FTS_TABLE} USING fts5(title, content, content = '', contentless_delete = 1, tokenize = "ascii tokenchars '._/-'")`
// The named constraint identifies our bookkeeping table even if another database uses the same column names.
const DOCS_DDL = `CREATE TABLE ${DOCS_TABLE} (docid INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, title_len INTEGER NOT NULL, content_len INTEGER NOT NULL, CONSTRAINT infinite_code_memory_fts_v1 CHECK (title_len >= 0 AND content_len >= 0))`
// FTS5 keeps a table that stores no text in these four. A fifth, `_content`, would mean stored text: never ours.
const shadows = { data: 'id,block', idx: 'segid,term,pgno', docsize: 'id,sz,origin', config: 'k,v' }
const SHADOW_TABLES = Object.keys(shadows).map(part => `${FTS_TABLE}_${part}`)
const INDEX_TABLES = [FTS_TABLE, DOCS_TABLE, ...SHADOW_TABLES]
const IN_FORCE = "status = 'approved' AND archived_at = 0"
const DEAD_DOCS = `SELECT d.docid FROM main.${DOCS_TABLE} d LEFT JOIN main.memories m
  ON m.id = d.memory_id AND m.status = 'approved' AND m.archived_at = 0 WHERE m.id IS NULL`
class IndexConflict extends Error {}

/** `off` restores the category and recency order everywhere. Anything else keeps task relevance on. */
export function memoryRelevanceEnabled(env = process.env) {
  return !/^(off|0|false|no)$/i.test(String(env?.[MEMORY_RELEVANCE_ENV] ?? '').trim())
}

/**
 * The memory tokenizer (Han bigrams, Latin/digit identifiers and paths) plus the file name of a path,
 * so `db.mjs` finds `src/core/db.mjs`. A sentence-final dot is not part of an identifier.
 */
export function* relevanceTokens(text) {
  for (const raw of memoryTextTokens(text)) {
    const token = raw.replace(/\.+$/, '')
    if (!token || token.length > MAX_TOKEN_CHARS) continue
    yield token
    const slash = token.lastIndexOf('/')
    if (slash >= 0 && token.length - slash > 2) yield token.slice(slash + 1)
  }
}

/** Only the card's own title and specification, or the topic's own title, ever reach the query. */
export function memoryTaskContext({ todo = null, topic = null } = {}) {
  const title = String(todo?.title || topic?.title || '').trim()
  const body = String(todo?.spec || '').slice(0, MEMORY_TASK_BODY_CHARS).trim()
  return title || body ? { title, body } : null
}

// Title terms first, then identifiers, then the bigrams the specification repeats most.
export function taskTerms(task) {
  const context = typeof task === 'string' ? { title: '', body: task } : task || {}
  const terms = new Map()
  let seq = 0
  const add = (text, title) => {
    for (const token of relevanceTokens(text)) {
      const entry = terms.get(token) || { token, title: false, count: 0, seq: seq++ }
      entry.title ||= title
      entry.count++
      terms.set(token, entry)
    }
  }
  add(context.title, true)
  add(context.body, false)
  const identifier = entry => /^[a-z0-9]/.test(entry.token)
  return [...terms.values()]
    .sort((a, b) => b.title - a.title || identifier(b) - identifier(a) || b.count - a.count || a.seq - b.seq)
    .slice(0, MEMORY_TASK_MAX_TERMS)
    .map(entry => entry.token)
}

function fieldCounts(text, wanted) {
  const tf = new Map()
  let length = 0
  for (const token of relevanceTokens(text)) {
    length++
    if (wanted.has(token)) tf.set(token, (tf.get(token) || 0) + 1)
  }
  return { tf, length }
}

/** In-process statistics. Also the reference the FTS5 path must reproduce exactly. */
export function tokenizedStats(rows, terms) {
  const wanted = new Set(terms)
  return rows.map(row => ({ id: row.id, title: fieldCounts(row.title, wanted), content: fieldCounts(row.content, wanted) }))
}

function bm25(tf, length, average, n, df) {
  const k1 = 1.2
  const b = 0.75
  return Math.log1p((n - df + 0.5) / (df + 0.5)) * tf * (k1 + 1) / (tf + k1 * (1 - b + b * length / (average || 1)))
}

// A code identifier or path names one thing. A Han bigram is half a word and needs company.
const isCode = term => /^[a-z0-9]/.test(term) && /[a-z]/.test(term)

/**
 * BM25 over exactly the given statistics: collection size, document frequency and average field
 * lengths all come from `stats`, one entry per injectable row. A row counts as matching the task when
 * it shares a code identifier with it or at least `minTerms` distinct terms; one shared bigram is
 * noise. Contributions are added in the order of `terms`, so both statistics sources give identical
 * floats. Returns Map id -> score for matching rows only.
 */
export function scoreMemories(stats, terms, { minTerms = MEMORY_RELEVANCE_MIN_TERMS, codeWeight = MEMORY_RELEVANCE_CODE_WEIGHT } = {}) {
  const n = stats.length
  const position = new Map(terms.map((term, i) => [term, i]))
  const weight = new Map(terms.map(term => [term, isCode(term) ? codeWeight : 1]))
  const df = new Map()
  let titleLength = 0
  let contentLength = 0
  for (const row of stats) {
    titleLength += row.title.length
    contentLength += row.content.length
    for (const term of new Set([...row.title.tf.keys(), ...row.content.tf.keys()])) df.set(term, (df.get(term) || 0) + 1)
  }
  const scores = new Map()
  for (const row of stats) {
    const matched = new Set([...row.title.tf.keys(), ...row.content.tf.keys()])
    if (matched.size < minTerms && ![...matched].some(isCode)) continue
    const parts = []
    for (const [term, tf] of row.title.tf) {
      parts.push([position.get(term) * 2, weight.get(term) * TITLE_WEIGHT * bm25(tf, row.title.length, titleLength / n, n, df.get(term))])
    }
    for (const [term, tf] of row.content.tf) {
      parts.push([position.get(term) * 2 + 1, weight.get(term) * bm25(tf, row.content.length, contentLength / n, n, df.get(term))])
    }
    let score = 0
    for (const [, value] of parts.sort((a, b) => a[0] - b[0])) score += value
    scores.set(row.id, score)
  }
  return scores
}

const digest = row => createHash('sha1').update(`${RULES}\0${row.title}\0${row.content}`).digest('base64')
const joined = text => [...relevanceTokens(text)]
const squash = sql => String(sql || '').replace(/\s+/g, ' ').trim()

const hasModule = db => Boolean(db.prepare("SELECT 1 AS hit FROM pragma_module_list WHERE name = 'fts5'").get())

// Require the exact table definitions, FTS5 storage layout and a tracked docid for every posting.
function inspect(db) {
  const names = [...INDEX_TABLES, `${FTS_TABLE}_content`]
  const found = db.prepare(`
    SELECT type, name, sql FROM main.sqlite_master WHERE name COLLATE NOCASE IN (${names.map(() => '?').join(',')})
  `).all(...names)
  if (!found.length) return { owned: false, conflict: '' }
  const conflict = detail => ({ owned: false, conflict: `${FTS_TABLE} tables are not this index (${detail})` })
  const expected = new Map([[FTS_TABLE, FTS_DDL], [DOCS_TABLE, DOCS_DDL], ...SHADOW_TABLES.map(name => [name, ''])])
  const wrong = [...expected].filter(([name, ddl]) => !found.some(row => row.type === 'table' && row.name === name && (!ddl || squash(row.sql) === ddl)))
  const extra = found.filter(row => !expected.has(row.name))
  if (wrong.length || extra.length) {
    return conflict(`missing or different: ${[...wrong.map(([name]) => name), ...extra.map(row => row.name)].join(', ')}`)
  }
  // A build without FTS5 (Node 22.13) can open a database another build indexed. It cannot read the virtual table
  // and lists the storage tables as ordinary ones, but the declaration, their layout and the row ids in `_docsize`
  // are still there to check.
  const readable = hasModule(db)
  const derived = new Set(db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow'").all().map(r => r.name))
  for (const [suffix, columns] of Object.entries(shadows)) {
    const name = `${FTS_TABLE}_${suffix}`
    if ((readable && !derived.has(name)) || db.prepare(`PRAGMA main.table_info(${name})`).all().map(c => c.name).join(',') !== columns) {
      return conflict(`missing or different: ${name}`)
    }
  }
  const postings = readable ? `SELECT rowid AS docid FROM main.${FTS_TABLE}` : `SELECT id AS docid FROM main.${FTS_TABLE}_docsize`
  const { untracked } = db.prepare(`
    SELECT EXISTS(SELECT 1 FROM (${postings}) WHERE docid NOT IN (SELECT docid FROM main.${DOCS_TABLE})) AS untracked
  `).get()
  return untracked ? conflict('it holds rows this index did not write') : { owned: true, conflict: '' }
}

/** The tables an attachment scan may skip as derived data: this index's own, and only while they verifiably are. */
export function memoryFtsTables(db) {
  try {
    return inspect(db).owned ? [...INDEX_TABLES] : []
  } catch {
    return []
  }
}

/**
 * TEMP triggers are connection-local. Imports through this connection and ordinary memory writes update
 * the index in the same transaction, including rollbacks. Other clients never need our JS functions or
 * FTS5 to write memories. Startup reconciles their changes, and ranking checks the caller's rows again.
 */
export function createMemoryFts(db, { log } = {}) {
  let state = ''
  let statements
  let schemaVersion
  let dataVersion
  const vocab = new Map()

  function fail(err) {
    // SQLite errors (including those from an unrelated trigger) may contain private data.
    const reason = String(err?.message || '')
    state = err instanceof IndexConflict || /^no such module: fts5(vocab)?$/.test(reason)
      ? reason : 'index_unavailable'
    statements = null
    vocab.clear()
    log?.warn?.('[core] memory FTS5 index unavailable, ranking continues in process', { error: state })
  }

  /**
   * Take the index into use. `create: false` only adopts an index that already exists, so a process
   * with relevance switched off still keeps one up to date but never creates one.
   */
  function open({ create = true, compare = true } = {}) {
    if (state) return state === 'ready'
    try {
      const found = inspect(db)
      if (found.conflict) throw new IndexConflict(found.conflict)
      if (found.owned && !hasModule(db)) throw new Error('no such module: fts5')
      if (!found.owned) {
        if (!create) return false
        atomically(() => db.exec(`${FTS_DDL}; ${DOCS_DDL}`))
      }
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.${TERMS_TABLE} USING fts5vocab(main, ${FTS_TABLE}, instance)`)
      db.function(TOUCH, syncWrite)
      db.exec(`
        CREATE TEMP TRIGGER IF NOT EXISTS ${FTS_TABLE}_insert AFTER INSERT ON main.memories
          BEGIN SELECT ${TOUCH}(NEW.id); END;
        CREATE TEMP TRIGGER IF NOT EXISTS ${FTS_TABLE}_update AFTER UPDATE OF id, title, content, status, archived_at ON main.memories
          BEGIN SELECT ${TOUCH}(OLD.id) WHERE OLD.id <> NEW.id; SELECT ${TOUCH}(NEW.id); END;
        CREATE TEMP TRIGGER IF NOT EXISTS ${FTS_TABLE}_delete AFTER DELETE ON main.memories
          BEGIN SELECT ${TOUCH}(OLD.id); END;
      `)
      statements = {
        schemaVersion: db.prepare('PRAGMA main.schema_version'),
        dataVersion: db.prepare('PRAGMA main.data_version'),
        count: db.prepare(`SELECT COUNT(*) AS n FROM main.${DOCS_TABLE}`),
        docs: db.prepare(`SELECT docid, memory_id AS id, digest FROM main.${DOCS_TABLE}`),
        doc: db.prepare(`SELECT docid, digest FROM main.${DOCS_TABLE} WHERE memory_id = ?`),
        // Only the entries of the ids handed in (a JSON array): the caller's rows.
        scoped: db.prepare(`
          SELECT d.docid, d.memory_id AS id, d.digest, d.title_len AS titleLength, d.content_len AS contentLength
          FROM json_each(?) AS wanted CROSS JOIN main.${DOCS_TABLE} d ON d.memory_id = wanted.value
        `),
        live: db.prepare(`SELECT id, title, content FROM main.memories WHERE id = ? AND ${IN_FORCE}`),
        same: db.prepare(`SELECT 1 AS hit FROM main.memories
          WHERE id = ? AND scope = ? AND scope_id = ? AND title = ? AND content = ? AND ${IN_FORCE}`),
        all: db.prepare(`SELECT id, title, content FROM main.memories WHERE ${IN_FORCE}`),
        lost: db.prepare(`SELECT EXISTS(SELECT 1 FROM main.${DOCS_TABLE} WHERE docid NOT IN (SELECT rowid FROM main.${FTS_TABLE})) AS hit`),
        dropDoc: db.prepare(`DELETE FROM main.${DOCS_TABLE} WHERE docid = ?`),
        dropText: db.prepare(`DELETE FROM main.${FTS_TABLE} WHERE rowid = ?`),
        addDoc: db.prepare(`INSERT INTO main.${DOCS_TABLE} (memory_id, digest, title_len, content_len) VALUES (?, ?, ?, ?)`),
        addText: db.prepare(`INSERT INTO main.${FTS_TABLE} (rowid, title, content) VALUES (?, ?, ?)`),
      }
      schemaVersion = statements.schemaVersion.get().schema_version
      dataVersion = statements.dataVersion.get().data_version
      if (compare) atomically(reconcile)
      state = 'ready'
    } catch (err) {
      fail(err)
    }
    return state === 'ready'
  }

  function atomically(fn) {
    db.exec('SAVEPOINT memory_fts')
    try {
      const result = fn()
      db.exec('RELEASE memory_fts')
      return result
    } catch (err) {
      try { db.exec('ROLLBACK TO memory_fts; RELEASE memory_fts') } catch {}
      throw err
    }
  }

  function remove(docid) {
    statements.dropText.run(docid)
    statements.dropDoc.run(docid)
  }

  function store(row, hash) {
    const title = joined(row.title)
    const content = joined(row.content)
    const docid = Number(statements.addDoc.run(row.id, hash, title.length, content.length).lastInsertRowid)
    statements.addText.run(docid, title.join(' '), content.join(' '))
    return { docid, id: row.id, digest: hash, titleLength: title.length, contentLength: content.length }
  }

  // Entries whose memory was deleted, archived or is not approved. No row of them is read: they are only deleted.
  function sweep() {
    db.exec(`
      DELETE FROM main.${FTS_TABLE} WHERE rowid IN (${DEAD_DOCS});
      DELETE FROM main.${DOCS_TABLE} WHERE docid IN (${DEAD_DOCS});
    `)
  }

  // Compare every entry with the table. Repeating it changes nothing.
  function reconcile() {
    if (statements.lost.get().hit) db.exec(`DELETE FROM main.${DOCS_TABLE} WHERE docid NOT IN (SELECT rowid FROM main.${FTS_TABLE})`)
    sweep()
    const docs = new Map(statements.docs.all().map(doc => [doc.id, doc]))
    for (const row of statements.all.all()) {
      const hash = digest(row)
      const doc = docs.get(row.id)
      if (doc?.digest === hash) continue
      if (doc) remove(doc.docid)
      store(row, hash)
    }
  }

  // Do not keep writing through statements SQLite would silently recompile against a replacement table.
  function checkSchema() {
    const version = statements.schemaVersion.get().schema_version
    if (schemaVersion === version) return
    const found = inspect(db)
    if (!found.owned) throw new IndexConflict(found.conflict || 'missing index')
    schemaVersion = version
  }

  // Called by the AFTER trigger, within the parent statement. Only the derived tables are written.
  function syncWrite(id) {
    if (state !== 'ready') return null
    try {
      checkSchema()
      const row = statements.live.get(id)
      const doc = statements.doc.get(id)
      const hash = row && digest(row)
      if (doc?.digest !== hash) {
        if (doc) remove(doc.docid)
        if (row) store(row, hash)
      }
    } catch (err) {
      fail(err)
    }
    return null
  }

  function indexedStats(rows, terms) {
    const docs = new Map(statements.scoped.all(JSON.stringify(rows.map(row => row.id))).map(doc => [doc.id, doc]))
    const stale = rows.map(row => [row, digest(row)]).filter(([row, hash]) => docs.get(row.id)?.digest !== hash)
    // Rows another connection wrote since this one last compared them.
    if (stale.length) {
      atomically(() => {
        for (const [row, hash] of stale) {
          // Only repair the already authorized version. Never fetch a replacement row from another scope.
          if (!statements.same.get(row.id, row.scope, row.scopeId, row.title, row.content)) {
            docs.delete(row.id)
            continue
          }
          if (docs.has(row.id)) remove(docs.get(row.id).docid)
          docs.set(row.id, store(row, hash))
        }
      })
    }
    const byDoc = new Map()
    const stats = []
    const missing = []
    for (const row of rows) {
      const doc = docs.get(row.id)
      if (!doc) { missing.push(row); continue }
      const entry = { id: row.id, title: { tf: new Map(), length: doc.titleLength }, content: { tf: new Map(), length: doc.contentLength } }
      byDoc.set(doc.docid, entry)
      stats.push(entry)
    }
    // The caller's entries (a JSON array of their ids) limit the postings before anything is counted:
    // no row of the result, and no count in it, comes from a memory outside the caller's list.
    if (!vocab.has(terms.length)) {
      vocab.set(terms.length, db.prepare(`
        WITH allowed(docid) AS MATERIALIZED (SELECT value FROM json_each(?))
        SELECT doc, term, col, COUNT(*) AS tf FROM temp.${TERMS_TABLE}
        JOIN allowed ON allowed.docid = doc
        WHERE term IN (${terms.map(() => '?').join(',')})
        GROUP BY doc, term, col
      `))
    }
    for (const hit of vocab.get(terms.length).all(JSON.stringify([...byDoc.keys()]), ...terms)) {
      byDoc.get(hit.doc)[hit.col].tf.set(hit.term, Number(hit.tf))
    }
    return missing.length ? [...stats, ...tokenizedStats(missing, terms)] : stats
  }

  /**
   * Score `rows` (already limited to what the caller may inject) against the task. `readOnly` never
   * touches the index, as required by previews that must not write. Result: Map id -> score.
   */
  function rank(rows, task, { readOnly = false } = {}) {
    const terms = taskTerms(task)
    const wanted = terms.length > 0 && rows.length > 0
    let stats
    if (!readOnly && open({ compare: false })) {
      try {
        checkSchema()
        const version = statements.dataVersion.get().data_version
        if (version !== dataVersion) {
          // A different connection may have removed even the last candidate. No ids or counts returned.
          atomically(sweep)
          dataVersion = version
        }
        if (wanted) stats = indexedStats(rows, terms)
      } catch (err) {
        fail(err)
      }
    }
    return wanted ? scoreMemories(stats || tokenizedStats(rows, terms), terms) : new Map()
  }

  /** Check again that the tables are this index, then drop every entry and refill it. Safe to repeat. */
  function rebuild() {
    state = ''
    vocab.clear()
    try {
      atomically(() => {
        if (!open({ compare: false })) return
        db.exec(`DELETE FROM main.${DOCS_TABLE}; INSERT INTO main.${FTS_TABLE}(${FTS_TABLE}) VALUES ('delete-all')`)
        for (const row of statements.all.all()) store(row, digest(row))
      })
    } catch (err) {
      fail(err)
    }
    return status()
  }

  function status() {
    if (state !== 'ready') return { available: false, reason: state || 'not_initialized', documents: 0 }
    try {
      checkSchema()
      return { available: true, reason: '', documents: Number(statements.count.get().n) }
    } catch (err) {
      fail(err)
      return status()
    }
  }

  return { start: ({ create = true } = {}) => open({ create }), rank, rebuild, status }
}
