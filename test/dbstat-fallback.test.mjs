// @tier integration @area ops
// Permanent no-dbstat fallback coverage (simulating Node 22.13's SQLite 3.47.2 without ENABLE_DBSTAT_VTAB),
// unit checks for test/helpers/dbstat.mjs, and a lightweight static guard forbidding raw `FROM dbstat` queries
// anywhere under test/ outside test/helpers/dbstat.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { RUN_LOG_TABLE } from '../src/core/run-log-store.mjs'
import { dbstatTableBytes, hasDbstat } from './helpers/dbstat.mjs'
import { cleanKernelEnv } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const DBSTAT_HELPER_REL = 'test/helpers/dbstat.mjs'
const CODE_EXT = /\.(?:m?js|cjs)$/i
const RAW_DBSTAT_RE = /\b(?:from|join)\s+(?:["'`[\]]?main["'`[\]]?\s*\.\s*)?["'`[\]]?dbstat["'`[\]]?\b/gi
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'instanceof', 'yield', 'await', 'else', 'do',
])

// Strip JS comments while preserving newlines (so reported line numbers match source) and respecting
// single/double/template strings (including `${...}` expressions) and regex literals.
function stripJsComments(source) {
  let out = ''
  let i = 0
  const n = source.length
  let regexAllowed = true
  // Stack of template expression brace depths; when top hits 0 on `}`, resume scanning the enclosing template literal.
  const tplBraceStack = []

  const scanTemplateChunk = () => {
    while (i < n) {
      const ch = source[i]
      if (ch === '\\') {
        out += source.slice(i, i + 2)
        i += 2
        continue
      }
      if (ch === '`') {
        out += ch
        i += 1
        regexAllowed = false
        return
      }
      if (ch === '$' && source[i + 1] === '{') {
        out += '${'
        i += 2
        tplBraceStack.push(1)
        regexAllowed = true
        return
      }
      out += ch
      i += 1
    }
  }

  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i += 1
      continue
    }
    // Block comment (keep newlines intact)
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' '
        i += 1
      }
      if (i < n) {
        out += '  '
        i += 2
      }
      continue
    }
    // Single or double quoted string
    if (ch === '\'' || ch === '"') {
      const quote = ch
      out += ch
      i += 1
      while (i < n) {
        const c = source[i]
        if (c === '\\') {
          out += source.slice(i, i + 2)
          i += 2
          continue
        }
        out += c
        i += 1
        if (c === quote) break
      }
      regexAllowed = false
      continue
    }
    // Template literal
    if (ch === '`') {
      out += ch
      i += 1
      scanTemplateChunk()
      continue
    }
    // Regex literal vs division operator
    if (ch === '/' && regexAllowed) {
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < n && source[j] !== '\n') {
        const c = source[j]
        if (c === '\\') {
          j += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          closed = true
          j += 1
          break
        }
        j += 1
      }
      if (closed) {
        out += source.slice(i, j)
        i = j
        regexAllowed = false
        continue
      }
    }
    // Track braces inside template `${...}` expressions
    if (ch === '{') {
      if (tplBraceStack.length > 0) tplBraceStack[tplBraceStack.length - 1] += 1
      out += ch
      i += 1
      regexAllowed = true
      continue
    }
    if (ch === '}') {
      out += ch
      i += 1
      if (tplBraceStack.length > 0) {
        tplBraceStack[tplBraceStack.length - 1] -= 1
        if (tplBraceStack[tplBraceStack.length - 1] === 0) {
          tplBraceStack.pop()
          scanTemplateChunk()
          continue
        }
      }
      regexAllowed = true
      continue
    }
    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_$]/.test(source[j])) j += 1
      const word = source.slice(i, j)
      out += word
      i = j
      regexAllowed = REGEX_PREFIX_KEYWORDS.has(word)
      continue
    }
    // Number literal
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < n && /[0-9a-zA-Z_.]/.test(source[j])) j += 1
      out += source.slice(i, j)
      i = j
      regexAllowed = false
      continue
    }
    if (ch === ')' || ch === ']') {
      out += ch
      i += 1
      regexAllowed = false
      continue
    }
    if (!/\s/.test(ch)) {
      regexAllowed = true
    }
    out += ch
    i += 1
  }
  return out
}

function findRawDbstatQueries(source) {
  const stripped = stripJsComments(source)
  const hits = []
  const lines = stripped.split('\n')
  // Check across lines as well (e.g. `SELECT *\nFROM dbstat` or `FROM\ndbstat`)
  RAW_DBSTAT_RE.lastIndex = 0
  let m
  while ((m = RAW_DBSTAT_RE.exec(stripped)) !== null) {
    const line = stripped.slice(0, m.index).split('\n').length
    hits.push({ line, match: m[0], text: (lines[line - 1] || '').trim() })
  }
  return hits
}

function collectTestCodeFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'fixtures') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectTestCodeFiles(full, out)
    else if (entry.isFile() && CODE_EXT.test(entry.name)) out.push(full)
  }
  return out
}

function runNoDbstatSubprocess({ dataDir, logDir }) {
  const dbUrl = new URL('../src/core/db.mjs', import.meta.url).href
  const helperUrl = new URL('./helpers/dbstat.mjs', import.meta.url).href
  const runLogUrl = new URL('../src/shared/run-log.mjs', import.meta.url).href

  const proxyModuleSrc = [
    "import * as real from 'node:sqlite'",
    "export * from 'node:sqlite'",
    'export const __blockedDbstatQueries = []',
    'const DBSTAT_SQL = /\\bdbstat\\b/i',
    'function rejectDbstat(sql) {',
    '  __blockedDbstatQueries.push(String(sql))',
    "  const err = new Error('no such table: dbstat')",
    "  err.code = 'ERR_SQLITE_ERROR'",
    '  err.errcode = 1',
    "  err.errstr = 'SQL logic error'",
    '  throw err',
    '}',
    'export function DatabaseSync(...args) {',
    '  const inner = new real.DatabaseSync(...args)',
    '  const rawPrepare = inner.prepare.bind(inner)',
    '  const rawExec = inner.exec.bind(inner)',
    '  inner.prepare = (sql, ...rest) => {',
    '    if (DBSTAT_SQL.test(String(sql ?? ""))) rejectDbstat(sql)',
    '    return rawPrepare(sql, ...rest)',
    '  }',
    '  inner.exec = (sql, ...rest) => {',
    '    if (DBSTAT_SQL.test(String(sql ?? ""))) rejectDbstat(sql)',
    '    return rawExec(sql, ...rest)',
    '  }',
    '  return inner',
    '}',
  ].join('\n')

  const proxyModuleUrl = 'data:text/javascript,' + encodeURIComponent(proxyModuleSrc)
  const hookSrc = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'node:sqlite' && !context.parentURL?.startsWith('data:')) {
        return { url: ${JSON.stringify(proxyModuleUrl)}, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    }
  `

  const workerCode = `
    import { mkdirSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { register } from 'node:module'
    register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hookSrc)}))
    const { __blockedDbstatQueries } = await import('node:sqlite')
    const { openCoreDb } = await import(${JSON.stringify(dbUrl)})
    const { hasDbstat } = await import(${JSON.stringify(helperUrl)})
    const { RUN_LOG_ROLE } = await import(${JSON.stringify(runLogUrl)})

    const dataDir = process.argv[1]
    const logDir = process.argv[2]
    const db = openCoreDb({ dataDir })
    try {
      const probeCore = hasDbstat(db)
      const probeRaw = hasDbstat(db.db)
      const blockedAfterProbe = __blockedDbstatQueries.length

      const project = db.createProject({ name: 'fallback-proj', autoDispatch: false })
      const liveTopic = db.createTopic({ projectId: project.id, title: 'live' })
      for (let i = 0; i < 3; i++) db.appendTopicMessage(liveTopic.id, { role: 'user', content: 'live-' + i })
      const archivedTopic = db.createTopic({ projectId: project.id, title: 'archived' })
      for (let i = 0; i < 2; i++) db.appendTopicMessage(archivedTopic.id, { role: 'assistant', content: 'arch-' + i })
      db.setTopicArchived(archivedTopic.id, true)

      const cardA = db.createTodo({ projectId: project.id, title: 'card-a', spec: 'spec payload A' })
      db.updateTodo(cardA.id, {
        phase: 'done',
        diffs: [{ path: 'a.txt', hunk: 'h'.repeat(120) }],
        timeline: [{ at: 1, event: 'done' }],
      })
      db.appendTodoChat(cardA.id, { at: 1, role: 'user', text: 'start' })
      db.appendTodoRunLog(cardA.id, [
        { at: 2, role: RUN_LOG_ROLE, seq: 1, type: 'text', text: 'run line 1' },
        { at: 3, role: RUN_LOG_ROLE, seq: 2, type: 'text', text: 'run line 2' },
      ])
      const cardB = db.createTodo({ projectId: project.id, title: 'card-b', spec: 'spec payload B' })
      db.appendTodoChat(cardB.id, { at: 4, role: 'assistant', text: 'short reply' })

      db.saveDocument({ projectId: project.id, todoId: cardA.id, kind: 'report', title: 'doc', content: 'body' })
      mkdirSync(join(dataDir, 'attachments'), { recursive: true })
      writeFileSync(join(dataDir, 'attachments', 'sample.txt'), 'attachment-bytes')
      mkdirSync(logDir, { recursive: true })
      writeFileSync(join(logDir, 'kernel.jsonl'), '{"ok":true}\\n')

      const chatLen = id => JSON.stringify(db.getTodo(id).buildChat).length
      const expectedBuildChatBytes = chatLen(cardA.id) + chatLen(cardB.id)
      const expectedMaxBuildChatBytes = Math.max(chatLen(cardA.id), chatLen(cardB.id))

      const blockedBeforeStats = __blockedDbstatQueries.length
      const stats = db.storageStats({ logDir })
      const blockedAfterStats = __blockedDbstatQueries.length

      process.stdout.write(JSON.stringify({
        probeCore,
        probeRaw,
        blockedAfterProbe,
        blockedBeforeStats,
        blockedAfterStats,
        blockedQueries: __blockedDbstatQueries,
        expectedBuildChatBytes,
        expectedMaxBuildChatBytes,
        stats,
      }) + '\\n')
    } finally {
      db.close()
    }
  `

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode, dataDir, logDir], {
      env: cleanKernelEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.once('error', reject)
    child.once('exit', code => {
      if (code !== 0) {
        reject(new Error(`no-dbstat subprocess exited ${code}: ${err || out}`))
        return
      }
      try {
        resolve(JSON.parse(out.trim()))
      } catch (parseErr) {
        reject(new Error(`failed to parse subprocess output (${parseErr.message}): ${out}\nstderr: ${err}`))
      }
    })
  })
}

test('hasDbstat helper: accepts both openCoreDb and DatabaseSync handles, returns false on dbstat SQL error, throws on invalid input', t => {
  const { root, defer } = tempDir(t, 'ic-dbstat-helper-')
  const db = openCoreDb({ dataDir: join(root, 'data') })
  defer(() => db.close())

  const viaCore = hasDbstat(db)
  const viaRaw = hasDbstat(db.db)
  assert.equal(typeof viaCore, 'boolean')
  assert.equal(viaCore, viaRaw, 'openCoreDb handle and raw DatabaseSync agree on dbstat availability')
  if (viaCore) {
    assert.ok(dbstatTableBytes(db, 'todos') > 0)
    assert.equal(dbstatTableBytes(db, ['todos']), dbstatTableBytes(db.db, 'todos'))
    assert.equal(dbstatTableBytes(db, []), 0)
  }

  const fakeMissing = {
    prepare() {
      const err = new Error('no such table: dbstat')
      err.code = 'ERR_SQLITE_ERROR'
      throw err
    },
  }
  assert.equal(hasDbstat(fakeMissing), false)
  assert.equal(hasDbstat({ db: fakeMissing }), false)
  assert.throws(() => hasDbstat(null), TypeError)
  assert.throws(() => hasDbstat({}), TypeError)
})

test('storageStats without dbstat (simulated Node 22.13): all table bytes are strictly null (never 0), rows and all other stats stay intact', async t => {
  const { root } = tempDir(t, 'ic-dbstat-fallback-')
  const res = await runNoDbstatSubprocess({
    dataDir: join(root, 'data'),
    logDir: join(root, 'logs'),
  })

  // Confirm the ESM sqlite proxy actually intercepted both hasDbstat() and storageStats()
  assert.equal(res.probeCore, false, 'hasDbstat(db) returns false when dbstat is unavailable')
  assert.equal(res.probeRaw, false, 'hasDbstat(db.db) returns false when dbstat is unavailable')
  assert.equal(res.blockedAfterProbe, 2, 'two hasDbstat probes intercepted')
  assert.ok(res.blockedAfterStats > res.blockedBeforeStats, 'storageStats() attempted dbstat query and hit the fallback')
  assert.ok(res.blockedQueries.some(sql => /dbstat/i.test(sql)))

  const { stats } = res
  assert.ok(Array.isArray(stats.tables) && stats.tables.length > 0, 'tables array populated')
  assert.equal(stats.tables.some(table => table.name === RUN_LOG_TABLE), false, 'run-log table stays merged under todos')

  // Core contract: every table (both populated and empty) MUST report bytes === null, strictly never 0
  for (const table of stats.tables) {
    assert.strictEqual(table.bytes, null, `no dbstat: ${table.name}.bytes must be null, got ${JSON.stringify(table.bytes)}`)
    assert.equal(typeof table.rows, 'number', `${table.name}.rows is a number`)
  }

  const byName = name => stats.tables.find(table => table.name === name)
  assert.equal(byName('topics')?.rows, 2)
  assert.equal(byName('topic_messages')?.rows, 5)
  assert.equal(byName('todos')?.rows, 2)
  assert.equal(byName('documents')?.rows, 1)
  assert.equal(byName('memories')?.rows, 0)
  assert.strictEqual(byName('memories')?.bytes, null, 'empty table still reports null (never 0) without dbstat')

  // Non-dbstat stats remain accurate
  assert.ok(typeof stats.at === 'number' && stats.at > 0)
  assert.ok(stats.dbFileBytes > 0)
  assert.ok(typeof stats.walFileBytes === 'number' && stats.walFileBytes >= 0)
  assert.equal(stats.todoColumns.buildChatBytes, res.expectedBuildChatBytes)
  assert.equal(stats.todoColumns.maxBuildChatBytes, res.expectedMaxBuildChatBytes)
  assert.ok(stats.todoColumns.diffsBytes > 0)
  assert.ok(stats.todoColumns.specBytes > 0)
  assert.ok(stats.todoColumns.timelineBytes > 0)
  assert.ok(stats.topicMessageTextBytes > 0)
  assert.deepEqual(stats.attachments, { files: 1, bytes: 'attachment-bytes'.length })
  assert.equal(stats.topics.total, 2)
  assert.equal(stats.topics.live, 1)
  assert.equal(stats.topics.archived, 1)
  assert.equal(stats.logs.files.length, 1)
  assert.equal(stats.logs.files[0].name, 'kernel.jsonl')
  assert.equal(stats.logs.totalBytes, '{"ok":true}\n'.length)
})

test('static guard: no test file outside test/helpers/dbstat.mjs queries dbstat directly (comments ignored)', () => {
  const j = (...parts) => parts.join('')

  // Self-checks for the comment stripper & matcher (fragments avoid matching this file itself)
  assert.deepEqual(findRawDbstatQueries(j('// SELECT 1 FR', 'OM dbstat LIMIT 1\nconst x = 1')), [], 'line comments ignored')
  assert.deepEqual(findRawDbstatQueries(j('/* SELECT *\n FR', 'OM dbstat\n JO', 'IN main.dbstat */ const y = 2')), [], 'block comments ignored')
  assert.deepEqual(findRawDbstatQueries("throw new Error('no such table: dbstat')"), [], 'error message without FROM/JOIN ignored')

  const hitSingle = findRawDbstatQueries(j("const a = 1\nconst q = 'SELECT 1 FR", "OM dbstat LIMIT 1'"))
  assert.equal(hitSingle.length, 1)
  assert.equal(hitSingle[0].line, 2)

  const hitTemplate = findRawDbstatQueries(j('// comment FR', 'OM dbstat\nconst q = `SELECT *\nFR', 'OM dbstat WHERE name = ${x}`'))
  assert.equal(hitTemplate.length, 1)
  assert.equal(hitTemplate[0].line, 3)

  const hitAfterRegex = findRawDbstatQueries(j('const r = /https?:\\/\\//\nconst q = "SELECT 1 JO', 'IN main.dbstat"'))
  assert.equal(hitAfterRegex.length, 1)
  assert.equal(hitAfterRegex[0].line, 2)

  // Scan the entire test/ tree except test/helpers/dbstat.mjs
  const violations = []
  for (const file of collectTestCodeFiles(TEST_DIR)) {
    const rel = relative(REPO_ROOT, file).replaceAll('\\', '/')
    if (rel === DBSTAT_HELPER_REL) continue
    const hits = findRawDbstatQueries(readFileSync(file, 'utf8'))
    for (const h of hits) violations.push(`${rel}:${h.line}: ${h.match} (${h.text})`)
  }
  assert.deepEqual(
    violations,
    [],
    `direct dbstat SQL found outside ${DBSTAT_HELPER_REL}; use test/helpers/dbstat.mjs:\n${violations.join('\n')}`,
  )
})
