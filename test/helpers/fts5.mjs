// Whether this Node's bundled SQLite has FTS5. Node 22.13 ships SQLite 3.47.2 without it, newer Node 22 builds
// compile it in. Tests that read the index ask here first and check the in-process fallback otherwise.
import { DatabaseSync } from 'node:sqlite'

let supported

/** Probes by creating an FTS5 table in a private in-memory database. */
export function hasFts5() {
  if (supported !== undefined) return supported
  const sql = new DatabaseSync(':memory:')
  try {
    sql.exec('CREATE VIRTUAL TABLE probe USING fts5(body)')
    supported = true
  } catch (err) {
    if (!/no such module: fts5/.test(String(err?.message))) throw err
    supported = false
  } finally {
    sql.close()
  }
  return supported
}
