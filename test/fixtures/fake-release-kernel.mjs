// #361 Stand-in for main.mjs in the releases of test/helpers/release-sandbox.mjs. mode.txt of the commit says how it behaves.
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const here = name => readFileSync(new URL(name, import.meta.url), 'utf8')
const mode = here('./mode.txt').trim()
const { commitSha } = JSON.parse(here('./.release-meta.json'))
const { FAKE_PORT, FAKE_DATA_DIR } = process.env

// As main.mjs does (#357): one JSON line, last on stderr, and the exit code of the category.
function databaseFailure(code, category, exitCode) {
  process.stderr.write(JSON.stringify({ ok: false, code, category, database: 'infinite-code.sqlite', message: category, remedy: '', sha: commitSha }) + '\n')
  process.exit(exitCode)
}

const db = new DatabaseSync(join(FAKE_DATA_DIR, 'infinite-code.sqlite'))
db.exec('PRAGMA busy_timeout = 5000')
if (mode !== 'irreversible' && db.prepare('PRAGMA user_version').get().user_version > 0) databaseFailure('DB_SCHEMA_NEWER', 'schema_newer', 24)
db.prepare('INSERT INTO written VALUES (?)').run(mode)
if (mode === 'irreversible') db.exec('PRAGMA user_version = 1')
if (mode === 'irreversible' || mode === 'migration') databaseFailure('DB_MIGRATION_FAILED', 'migration_failed', 22)
db.close()

const server = createServer((req, res) => {
  if (mode === 'crash') res.on('finish', () => process.exit(1))
  res.end(JSON.stringify({ ok: true, pid: process.pid, sha: commitSha, startedAt: '' }))
})
if (mode === 'silent') setInterval(() => {}, 1000)
else server.listen(Number(FAKE_PORT), '127.0.0.1')
