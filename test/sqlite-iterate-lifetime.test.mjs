// @tier integration @area ops
// #384: on Node 22.13–22.15 a node:sqlite iterator does not keep its statement alive. When the garbage collector takes
// the statement mid-loop, the next row throws «statement has been finalized» or crashes the process. src/ therefore
// streams rows only through iterateRows() (src/shared/sqlite-rows.mjs). Two locks:
//   1. a source scan, red on every Node version when a direct .iterate() comes back;
//   2. child processes with --expose-gc that collect garbage while the real functions read their rows. These can only
//      turn red on an affected Node (CI runs 22.13); on newer versions they still check the rows.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('../', import.meta.url))
const HELPER = 'src/shared/sqlite-rows.mjs'

// ── 1. Source scan ─────────────────────────────────────────────────────────────────────────────────────────────

// Line numbers of every `.iterate` access. The receiver does not matter: a local variable is not enough either, since
// optimised code drops a local that is not read again. Only whole comment lines are skipped, so a call split over
// several lines (or with a comment in between) is still found.
function directIterates(source) {
  const code = source.replace(/^[ \t]*(?:\/\/|\/\*|\*).*$/gm, '')
  return [...code.matchAll(/\.\s*iterate\b/g)].map(m => code.slice(0, m.index).split('\n').length)
}

function sourceFiles() {
  const inDir = dir => readdirSync(join(REPO, dir), { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && /\.[cm]?js$/.test(e.name))
    .map(e => join(e.parentPath, e.name).slice(REPO.length).replaceAll('\\', '/'))
  return ['main.mjs', ...inDir('src'), ...inDir('harnesses')]
}

test('#384 scan: rejects direct .iterate() calls, accepts a statement passed to iterateRows()', () => {
  const rejected = {
    'chained on one line': ['for (const row of db.prepare(sql).iterate(id)) use(row)', [1]],
    'chained across lines': ['return db.prepare(`SELECT a\n  FROM t WHERE id = ?`)\n  .iterate(id)', [3]],
    'comment inside the chain': ['db.prepare(sql)\n  // newest first\n  .iterate(id)', [3]],
    'dot at the end of the line': ['db.prepare(sql).\n  iterate(id)', [1]],
    'optional call': ['db.prepare(sql)?.iterate?.(id)', [1]],
    'local variable only': ['const rows = db.prepare(sql)\nfor (const row of rows.iterate(id)) use(row)', [2]],
  }
  for (const [name, [source, lines]] of Object.entries(rejected)) assert.deepEqual(directIterates(source), lines, name)

  const accepted = {
    'variable first, then the helper': 'const rows = db.prepare(sql)\nfor (const row of iterateRows(rows, id)) use(row)',
    'helper around prepare': 'for (const row of iterateRows(db.prepare(sql), id)) use(row)',
    'materialised rows': 'for (const row of db.prepare(sql).all(id)) use(row)',
    'mentioned in a comment': '// never call db.prepare(sql).iterate() directly\n/* rows.iterate() */\nuse(row)',
  }
  for (const [name, source] of Object.entries(accepted)) assert.deepEqual(directIterates(source), [], name)
})

test('#384 scan: src/, harnesses/ and main.mjs stream SQLite rows only through iterateRows()', () => {
  const files = sourceFiles()
  for (const known of ['src/core/db.mjs', 'src/session-runtime.mjs']) assert.ok(files.includes(known), `${known} was scanned`)
  const found = files.filter(file => file !== HELPER)
    .flatMap(file => directIterates(readFileSync(join(REPO, file), 'utf8')).map(line => `${file}:${line}`))
  assert.deepEqual(found, [], `use iterateRows() from ${HELPER} instead of calling .iterate() directly`)
  assert.ok(existsSync(join(REPO, HELPER)), HELPER)
  assert.equal(directIterates(readFileSync(join(REPO, HELPER), 'utf8')).length, 1, 'the helper holds the only call')
})

// ── 2. Garbage collection while the real functions read ────────────────────────────────────────────────────────

// Runs in the child: written to a temp file as source text, so it can only use its arguments and dynamic imports.
async function readUnderGc() {
  const [repo, dataDir] = process.argv.slice(2)
  const [N, gcEvery, warmUp, rounds] = process.argv.slice(4).map(Number)
  const assert = (await import('node:assert/strict')).default
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { DatabaseSync, StatementSync } = await import('node:sqlite')
  const load = rel => import(pathToFileURL(join(repo, rel)).href)

  // Collect before the iterator's own next()/return() runs. The patch must never reference the statement itself.
  let collecting = false
  let collections = 0
  const collect = () => { for (let k = 0; k < 5; k++) globalThis.gc(); collections++ }
  const patch = rows => {
    const { next, return: finish } = rows
    let calls = 0
    rows.next = function () {
      if (collecting && (calls < 3 || calls >= N - 1 || calls % gcEvery === 0)) collect()
      calls++
      return next.call(this)
    }
    rows.return = function () {
      if (collecting) collect()
      return finish.call(this)
    }
    return rows
  }
  const nativeIterate = StatementSync.prototype.iterate
  StatementSync.prototype.iterate = function (...params) { return patch(nativeIterate.apply(this, params)) }

  const { openCoreDb } = await load('src/core/db.mjs')
  const { createSessionRuntime } = await load('src/session-runtime.mjs')
  const db = openCoreDb({ dataDir: join(dataDir, 'core') })
  const connection = new DatabaseSync(join(dataDir, 'kernel.sqlite'))
  const runtime = createSessionRuntime({
    dataDir, connection, adapter: {}, log: { info() {}, warn() {}, error() {}, debug() {} },
  })
  const range = [...Array(N).keys()]

  // One attachment id per table, so each query in getAttachmentOwnerScopes is the only one that returns rows.
  const owner = i => ({ projectId: `p${i}`, topicId: `tp${i}`, todoId: `td${i}` })
  db.db.exec('BEGIN')
  for (const i of range) {
    db.saveDocument({ ...owner(i), id: `doc-scan-${i}`, title: `needle ${i}`, content: `needle ![](att-documents) doc-scan-${i}${i === N - 1 ? ' doc-kept' : ''}` })
    db.createTodo({ id: `td${i}`, projectId: `p${i}`, topicId: `tp${i}`, title: `t${i}`, spec: 'att-todos' })
    db.createTopic({ id: `tp${i}`, projectId: `p${i}`, title: `t${i}`, brief: { goal: 'att-topics' } })
    db.appendTopicMessage(`tp${i}`, { content: `att-messages${i === 0 ? ' att-scan-first' : ''}${i === N - 1 ? ' att-scan-last' : ' att-scan-other'}` })
    db.createCard({ ...owner(i), id: `card-${i}`, title: `c${i}`, summary: 'att-cards' })
    db.saveMemory({ scope: 'project', scopeId: `p${i}`, title: `m${i}`, content: 'att-memories', sourceTopicId: `tp${i}`, sourceTodoId: `td${i}` })
  }
  const session = runtime.createSession({ title: 'gc' })
  const addMessage = connection.prepare('INSERT INTO messages (id, session_id, role, content, tool_calls, timestamp) VALUES (?,?,?,?,?,?)')
  for (const i of range) addMessage.run(`m${i}`, session.id, 'assistant', `reply ${i}`, i % 2 ? '[{},{}]' : null, 1000 * i)
  db.db.exec('COMMIT')

  const byProject = refs => [...refs].sort((a, b) => Number(a.projectId.slice(1)) - Number(b.projectId.slice(1)))
  const scopes = (id, want, opts) => () => assert.deepEqual(byProject(db.getAttachmentOwnerScopes([id], opts).get(id)), want)
  const withoutTodo = range.map(i => ({ ...owner(i), todoId: '' }))
  const page = tail => () => assert.deepEqual(
    runtime.messages(session.id, { limit: N, tail }).messages.map(m => [m.id, m.content]), range.map(i => [`m${i}`, `reply ${i}`]))
  const longAgo = Date.now() - 400 * 24 * 3600 * 1000

  const paths = {
    'getAttachmentOwnerScopes: documents': scopes('att-documents', range.map(owner)),
    'getAttachmentOwnerScopes: todos': scopes('att-todos', range.map(owner)),
    'getAttachmentOwnerScopes: topics': scopes('att-topics', withoutTodo),
    'getAttachmentOwnerScopes: topic_messages': scopes('att-messages', withoutTodo),
    'getAttachmentOwnerScopes: cards': scopes('att-cards', range.slice(1).map(owner), { excludeCardId: 'card-0' }),
    'getAttachmentOwnerScopes: memories': scopes('att-memories', range.map(owner)),
    'referencedAttachmentIds': () => assert.deepEqual(
      [...db.referencedAttachmentIds(['att-scan-first', 'att-scan-last', 'att-scan-unused'], { tables: ['topic_messages'] })].sort(),
      ['att-scan-first', 'att-scan-last']),
    'runRetentionCleanup: referenced documents': () => {
      for (const id of ['doc-kept', 'doc-gone']) {
        db.saveDocument({ id, title: 'old', kind: 'report', content: 'old' })
        db.db.prepare('UPDATE documents SET updated_at = ? WHERE id = ?').run(longAgo, id)
      }
      assert.equal(db.runRetentionCleanup({ retentionDays: 30 }).documentsDeleted, 1)
      assert.deepEqual([Boolean(db.getDocument('doc-kept')), Boolean(db.getDocument('doc-gone'))], [true, false])
      db.deleteDocument('doc-kept')
    },
    'listDocumentsPage: ranked search': () => {
      const { documents, total } = db.listDocumentsPage({ query: 'needle', ranking: 'bm25', limit: 1000 })
      assert.equal(total, N)
      assert.deepEqual(new Set(documents.map(d => d.id)), new Set(range.map(i => `doc-scan-${i}`)))
    },
    'settlementMessages: read to the end': () => assert.deepEqual(
      [...runtime.settlementMessages(session.id, N)].map(m => [m.role, m.content, m.toolCallsCount]),
      range.map(i => ['assistant', `reply ${i}`, i % 2 ? 2 : 0]).reverse()),
    'settlementMessages: stopped early': () => {
      const seen = []
      for (const m of runtime.settlementMessages(session.id, N)) if (seen.push(m.content) === 5) break
      assert.deepEqual(seen, range.slice(-5).map(i => `reply ${i}`).reverse())
    },
    'messages: oldest first': page(false),
    'messages: newest first': page(true),
    // The helper itself, with a statement no iterator knows about: catches a lost reference on every Node version.
    'iterateRows keeps its statement': async () => {
      const { iterateRows } = await load('src/shared/sqlite-rows.mjs')
      const make = () => {
        const statement = { iterate: (...params) => params[Symbol.iterator]() }
        return { rows: iterateRows(statement, 1, 2, 3), ref: new WeakRef(statement) }
      }
      const { rows, ref } = make()
      await new Promise(resolve => setImmediate(resolve)) // a WeakRef target survives the job that created it
      collect()
      assert.ok(ref.deref(), 'the statement was collected while its iterator was still in use')
      assert.deepEqual([...rows], [1, 2, 3])
    },
  }

  const failures = {}
  for (const [name, run] of Object.entries(paths)) {
    for (let round = 0; round < warmUp + rounds; round++) {
      collecting = round >= warmUp
      try { await run() } catch (err) { failures[name] ??= `round ${round + 1}: ${err.stack}` } finally { collecting = false }
    }
  }
  runtime.close()
  db.close()
  console.log(JSON.stringify({ paths: Object.keys(paths), failures, collections }))
}

// Optimised code drops a local variable earlier than interpreted code does, so a statement held only by a local fails
// after a warm-up and not before. The warm-up runs without forced collections, which could discard that code again.
for (const [code, warmUp] of [['cold', 0], ['hot', 60]]) {
  test(`#384 gc: every streaming read returns all rows while garbage is collected (${code} code)`, t => {
    const { root } = tempDir(t, 'ic-sqlite-iterate-')
    const script = join(root, 'read-under-gc.mjs')
    writeFileSync(script, `${readUnderGc}\nawait readUnderGc()\n`)
    const args = [REPO, join(root, 'data'), 200, 20, warmUp, 2].map(String)
    const child = spawnSync(process.execPath, ['--no-warnings', '--expose-gc', script, ...args], { encoding: 'utf8', timeout: 120_000 })
    // An affected Node may also crash (SIGSEGV / SIGBUS) instead of throwing.
    assert.equal(child.signal, null, `child was killed\n${child.stderr}`)
    assert.equal(child.status, 0, child.stderr)
    const report = JSON.parse(child.stdout.trim().split('\n').at(-1))
    assert.deepEqual(report.failures, {})
    assert.equal(report.paths.length, 14)
    assert.ok(report.collections > 14 * 2, `garbage was collected ${report.collections} times`)
  })
}
