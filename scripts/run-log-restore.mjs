#!/usr/bin/env node
// #187 rollback helper for the core database: puts the run-log rows of todo_run_log back into
// todos.build_chat_json, the layout a build from before #187 reads and writes. Only needed before starting such a
// build; a build with #187 moves the rows out again at its next start (src/core/run-log-store.mjs).
//
//   node scripts/run-log-restore.mjs [--data-dir <dir>]            dry run: counts only, the database is opened read-only
//   node scripts/run-log-restore.mjs [--data-dir <dir>] --apply    merges the rows back; the kernel must be stopped
//   --json                                                         machine-readable result
//
// --apply holds the data dir's kernel.lock while it runs (a live kernel makes it refuse), changes the layout in one
// transaction (buildChat reads the same before and after, updated_at is not touched) and leaves the emptied table
// and its index in place: an older build ignores both.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_DATA_DIR, isInsideStudioPlugins } from '../src/config.mjs'
import { DB_FILENAME } from '../src/core/db.mjs'
import { assertNoPendingRestore } from '../src/core/restore-marker.mjs'
import { RUN_LOG_SCHEMA_SQL, RUN_LOG_TABLE, restoreRunLogRows } from '../src/core/run-log-store.mjs'
import { acquireDataDirLock } from '../src/lock.mjs'

const argv = process.argv.slice(2)
const flag = name => argv.includes(`--${name}`)
const value = name => {
  const eq = argv.find(a => a.startsWith(`--${name}=`))
  if (eq) return eq.slice(name.length + 3)
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : ''
}
const apply = flag('apply')
const json = flag('json')
const dataDir = resolve(value('data-dir') || DEFAULT_DATA_DIR)
const dbPath = join(dataDir, DB_FILENAME)

function finish(result, exitCode = 0) {
  if (json) console.log(JSON.stringify(result))
  else if (result.error) console.error(`[run-log-restore] ${result.error}`)
  else if (!result.applied) console.log(`[run-log-restore] 预览：${result.cards} 张卡的 ${result.rows} 条运行日志行在 ${RUN_LOG_TABLE} 表中${result.rows ? '；加 --apply 并回卡片行（先停内核）' : '，无需并回'}`)
  else console.log(`[run-log-restore] 已把 ${result.cards} 张卡的 ${result.rows} 条运行日志行并回 todos.build_chat_json，${RUN_LOG_TABLE} 现有 ${result.left} 行；现在可以启动 #187 之前的版本`)
  process.exit(exitCode)
}

const hasTable = db => Boolean(db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(RUN_LOG_TABLE))
const count = db => {
  const row = db.prepare(`SELECT COUNT(DISTINCT todo_id) AS cards, COUNT(entry_json) AS rows FROM ${RUN_LOG_TABLE}`).get()
  return { cards: Number(row.cards), rows: Number(row.rows) }
}

if (isInsideStudioPlugins(dataDir)) finish({ ok: false, dataDir, error: `拒绝操作 Studio 插件目录下的数据目录：${dataDir}` }, 1)
if (!existsSync(dbPath)) finish({ ok: false, dataDir, error: `找不到核心库：${dbPath}` }, 1)

if (!apply) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  let found
  try { found = hasTable(db) ? count(db) : { cards: 0, rows: 0 } } finally { db.close() }
  finish({ ok: true, applied: false, dataDir, ...found })
}

let lock
try {
  lock = acquireDataDirLock(dataDir)
} catch (err) {
  finish({ ok: false, dataDir, error: err?.code === 'KERNEL_DATADIR_LOCKED' ? `内核仍在运行（pid ${err.holderPid ?? '?'}），先停内核再执行 --apply` : String(err?.message || err) }, 1)
}
try {
  assertNoPendingRestore(dataDir)
} catch (err) {
  lock.release()
  finish({ ok: false, dataDir, error: err.message }, 1)
}
let result
let exitCode = 0
const db = new DatabaseSync(dbPath)
try {
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON')
  if (!hasTable(db)) {
    result = { ok: true, applied: true, dataDir, cards: 0, rows: 0, left: 0 }
  } else {
    db.exec(RUN_LOG_SCHEMA_SQL) // the pending index the statements name, should it have been dropped by hand
    const restored = restoreRunLogRows(db)
    const left = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${RUN_LOG_TABLE}`).get().n)
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    result = { ok: left === 0, applied: true, dataDir, ...restored, left }
    if (left) { result.error = `${RUN_LOG_TABLE} 仍有 ${left} 行`; exitCode = 1 }
  }
} catch (err) {
  result = { ok: false, dataDir, error: `并回失败，数据未改动：${String(err?.message || err)}` }
  exitCode = 1
} finally {
  db.close()
  lock.release()
}
finish(result, exitCode)
