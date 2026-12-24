// #357 Keep the operator-facing message independent of SQLite's message, which can contain arbitrary SQL or data.
import { DatabaseSync } from 'node:sqlite'
import { getErrorEntry } from '../shared/errors.mjs'

const DATABASE_FAILURES = Object.freeze({
  not_a_database: { code: 'DB_NOT_A_DATABASE', exitCode: 20 },
  corrupt: { code: 'DB_CORRUPT', exitCode: 21 },
  migration_failed: { code: 'DB_MIGRATION_FAILED', exitCode: 22 },
  disk: { code: 'DB_DISK', exitCode: 23 },
  schema_newer: { code: 'DB_SCHEMA_NEWER', exitCode: 24 },
  locked: { code: 'DB_LOCKED', exitCode: 25 },
})

export class DatabaseFailure extends Error {
  constructor(category, database) {
    const { code, exitCode } = DATABASE_FAILURES[category]
    const { meaning, remedy } = getErrorEntry(code)
    super(meaning)
    Object.assign(this, { code, exitCode, category, database, remedy })
  }
}

// node:sqlite uses ERR_SQLITE_ERROR and a numeric errcode. Extended codes keep the primary code in the low byte.
// Distinguish a bad magic string before opening. NOTADB *with* SQLite magic means a damaged SQLite file.
export function classifyDatabaseError(err) {
  if (err instanceof DatabaseFailure) return err.category
  if (Number.isInteger(err?.errcode)) {
    switch (err.errcode & 255) {
      case 5: case 6: return 'locked' // BUSY, LOCKED
      case 11: case 26: return 'corrupt' // CORRUPT, NOTADB
      case 3: case 8: case 10: case 13: case 14: return 'disk' // PERM, READONLY, IOERR, FULL, CANTOPEN
      default: return null
    }
  }
  if (/^(?:ENOSPC|EDQUOT|EACCES|EPERM|EROFS|EIO|EISDIR|ENOTDIR|EEXIST|EMFILE|ENFILE|ELOOP)$/.test(err?.code)) return 'disk'
  // Older bindings may provide only the symbolic code or the standard SQLite message.
  const detail = String(err?.code).startsWith('SQLITE_') ? err.code : String(err?.errstr || err?.message || '')
  if (/SQLITE_(?:BUSY|LOCKED)|database (?:table |schema )?is locked/i.test(detail)) return 'locked'
  if (/SQLITE_(?:CORRUPT|NOTADB)|database disk image is malformed|file is not a database/i.test(detail)) return 'corrupt'
  if (/SQLITE_(?:FULL|READONLY|IOERR|CANTOPEN|PERM)|database or disk is full|readonly database|disk I\/O error|unable to open database file/i.test(detail)) return 'disk'
  return null
}

// Both stores use idempotent DDL/column probes. Neither has ever set user_version. schema_version is SQLite's
// own DDL counter and varies across installations. Guard every writer before the first journal-mode change.
// #361 A migration that older versions cannot live with must raise it: after a failed deployment that is the only sign
// that going back takes the backup as well (scripts/deploy-watchdog.mjs).
export const MAX_USER_VERSION = 0

export function openSupportedDatabase(path) {
  const db = new DatabaseSync(path)
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version
    if ((version >>> 0) > MAX_USER_VERSION) throw new DatabaseFailure('schema_newer')
    return db
  } catch (err) {
    try { db.close() } catch {}
    throw err
  }
}
