// @tier integration @area knowledge
// #326 SQLite without FTS5 (Node 22.13, the lowest supported version), covered on every Node: the #298 suite runs
// once more as on such a build, and a database that a build with FTS5 has indexed keeps working on one without.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { DB_FILENAME, openCoreDb } from '../src/core/index.mjs'
import { hasFts5 } from './helpers/fts5.mjs'
import { cleanKernelEnv } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const path = rel => fileURLToPath(new URL(rel, import.meta.url))

function withoutFts5(root, args) {
  const env = cleanKernelEnv({ TMPDIR: root })
  delete env.NODE_TEST_CONTEXT
  const child = spawnSync(process.execPath, ['--import', new URL('./helpers/no-fts5.mjs', import.meta.url).href, ...args], {
    cwd: path('..'), env, encoding: 'utf8', timeout: 60_000,
  })
  assert.equal(child.status, 0, child.stdout + child.stderr)
  return child.stdout
}

test('#326 the #298 suite passes in full on a build without FTS5', t => {
  const { root } = tempDir(t, 'ic-k326-suite-')
  const probe = `import { hasFts5 } from ${JSON.stringify(new URL('./helpers/fts5.mjs', import.meta.url).href)}; console.log(hasFts5())`
  assert.equal(withoutFts5(root, ['--input-type=module', '-e', probe]).trim(), 'false')
  const out = withoutFts5(root, ['--test-reporter=tap', path('./k298-memory-relevance.test.mjs')])
  const count = name => Number(out.match(new RegExp(`^# ${name} (\\d+)$`, 'm'))?.[1])
  assert.ok(count('pass') >= 19, out)
  assert.deepEqual([count('fail'), count('skipped'), count('cancelled')], [0, 0, 0])
})

// The tables a build with FTS5 leaves behind, written the way `sqlite3 .dump` restores a virtual table.
function writeIndexByHand(file) {
  const sql = new DatabaseSync(file)
  sql.exec(`
    CREATE TABLE memories_fts_docs (docid INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, title_len INTEGER NOT NULL, content_len INTEGER NOT NULL, CONSTRAINT infinite_code_memory_fts_v1 CHECK (title_len >= 0 AND content_len >= 0));
    CREATE TABLE 'memories_fts_data'(id INTEGER PRIMARY KEY, block BLOB);
    CREATE TABLE 'memories_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;
    CREATE TABLE 'memories_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB, origin INTEGER);
    CREATE TABLE 'memories_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID;
    INSERT INTO memories_fts_docs VALUES (1, 'mem-shot', 'digest', 1, 6);
    INSERT INTO memories_fts_docsize VALUES (1, x'0106', 0);
    PRAGMA writable_schema = ON;
  `)
  sql.prepare("INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('table', 'memories_fts', 'memories_fts', 0, ?)")
    .run(`CREATE VIRTUAL TABLE memories_fts USING fts5(title, content, content = '', contentless_delete = 1, tokenize = "ascii tokenchars '._/-'")`)
  sql.close()
}

test('#326 a database indexed by a build with FTS5 keeps its attachment scan, writes and ranking on one without', t => {
  const { root } = tempDir(t, 'ic-k326-moved-')
  let db = openCoreDb({ dataDir: root })
  db.saveMemory({ id: 'mem-shot', scope: 'global', category: 'pitfall', title: '截图', content: 'runExclusive 见 att-k326-kept。' })
  db.close()
  const file = join(root, DB_FILENAME)
  if (!hasFts5()) writeIndexByHand(file)

  const use = untracked => JSON.parse(withoutFts5(root, ['--input-type=module', '-e', `
    import { openCoreDb } from ${JSON.stringify(new URL('../src/core/index.mjs', import.meta.url).href)}
    const db = openCoreDb({ dataDir: ${JSON.stringify(root)} })
    const attempt = fn => { try { return fn() } catch (err) { return err.message } }
    if (${untracked}) db.db.exec("INSERT INTO memories_fts_docsize VALUES (900001, x'0101', 0)")
    const out = {
      rebuilt: db.rebuildMemoryFts(),
      scanned: attempt(() => db.listAttachmentReferenceColumns().map(target => target.table).filter(name => name.startsWith('memories'))),
      kept: attempt(() => db.isAttachmentReferenced('att-k326-kept')),
      gone: attempt(() => db.isAttachmentReferenced('att-k326-gone')),
      many: attempt(() => [...db.referencedAttachmentIds(['att-k326-kept', 'att-k326-gone'])]),
    }
    db.saveMemory({ id: 'mem-new', scope: 'global', category: 'pitfall', title: '新增', content: 'flushOnClose' })
    const home = db.selectMemoryHome({ agentId: 'builder', seed: false, env: {}, task: { title: 'flushOnClose', body: '' } })
    out.ranked = [home.stats.ordering, home.stats.taskInjected]
    db.close()
    console.log(JSON.stringify(out))
  `]))
  const unavailable = reason => ({ available: false, reason, documents: 0 })
  assert.deepEqual(use(false), {
    rebuilt: unavailable('no such module: fts5'),
    scanned: ['memories'], // the index only repeats words of memories already scanned, here as on any other build
    kept: true, gone: false, many: ['att-k326-kept'],
    ranked: ['task', 1],
  })

  // Back on a build with FTS5 the index catches up with what was written meanwhile.
  if (hasFts5()) {
    db = openCoreDb({ dataDir: root })
    assert.deepEqual(db.memoryFtsStatus(), { available: true, reason: '', documents: 2 })
    db.close()
  }

  // A row the bookkeeping does not know is still found through the storage table: not this index, so not skipped.
  // What cannot be read cannot be ruled out either, and no attachment is reported as unused.
  const foreign = use(true)
  assert.deepEqual(foreign.rebuilt, unavailable('memories_fts tables are not this index (it holds rows this index did not write)'))
  assert.deepEqual([foreign.gone, foreign.many], ['no such module: fts5', 'no such module: fts5'])
})
