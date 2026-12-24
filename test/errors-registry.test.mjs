// @tier integration @area server
// E2/E3 locks (#240): the error-code registry (src/shared/errors.mjs) matches docs/errors.md and every code
// literal in src/ via line-independent symbol anchors (`src/<path>.mjs#<symbol>`), and the kernel's version
// comes from package.json only (src/shared/version.mjs) and reaches the wire.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ERRORS, ERROR_CODES, MAX_REMEDY_LENGTH } from '../src/shared/errors.mjs'
import { VERSION } from '../src/shared/version.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createAcpClient } from '../src/acp/client.mjs'
import {
  ANCHOR_RE,
  LEGACY_LINE_ANCHOR_RE,
  parseAnchor,
  parseDocTable,
  scanSourceFile,
  scanSourceTree,
  syncErrorRegistry,
  validateErrorRegistry,
} from '../scripts/errors-registry.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const root = new URL('../', import.meta.url)
const repoRoot = fileURLToPath(root)
const cliScript = fileURLToPath(new URL('../scripts/errors-registry.mjs', import.meta.url))
const read = rel => readFileSync(new URL(rel, root), 'utf8')
const pkg = JSON.parse(read('package.json'))
const key = e => JSON.stringify([e.name, String(e.code), e.kind, e.meaning, e.remedy, e.firstSeen])

function writeFiles(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(baseDir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
}

function makeFixtureRepo(t, { sources, entries, docRows = null }) {
  const { root: dir } = tempDir(t, 'ic-k240-errors-')
  const errorsJs = [
    'export const MAX_REMEDY_LENGTH = 80',
    'export const ERRORS = Object.freeze([',
    ...entries.map(e => `  Object.freeze({ name: ${JSON.stringify(e.name)}, code: ${JSON.stringify(e.code)}, kind: ${JSON.stringify(e.kind)}, meaning: ${JSON.stringify(e.meaning)}, remedy: ${JSON.stringify(e.remedy)}, firstSeen: ${JSON.stringify(e.firstSeen)} }),`),
    '])',
    'export const ERROR_CODES = Object.freeze(Object.fromEntries(ERRORS.map(e => [e.name, e.code])))',
    '',
  ].join('\n')
  const rows = docRows ?? entries
  const docMd = [
    '# 错误码登记表',
    '',
    '## 一、内核错误码登记表',
    '',
    '| 稳定名 | 数值 | 类别 | 含义 | 处置建议 | 首次出现 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map(r => `| ${r.name} | ${r.code} | ${r.kind} | ${r.meaning} | ${r.remedy} | ${r.firstSeen} |`),
    '',
    '## 二、其他说明',
    '',
    '| 非错误码表 | 说明 |',
    '| --- | --- |',
    '| foo | bar |',
    '',
  ].join('\n')
  writeFiles(dir, {
    ...sources,
    'src/shared/errors.mjs': errorsJs,
    'docs/errors.md': docMd,
  })
  return { dir, docMd }
}

function runCliProc(args) {
  try {
    const stdout = execFileSync(process.execPath, [cliScript, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, stdout, stderr: '' }
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    }
  }
}

test('E2: registry entries are well-formed, unique, and use stable symbol anchors', () => {
  assert.ok(ERRORS.length > 0)
  assert.equal(new Set(ERRORS.map(e => e.name)).size, ERRORS.length, 'names are unique')
  assert.equal(new Set(ERRORS.map(e => e.code)).size, ERRORS.length, 'values are unique')
  for (const e of ERRORS) {
    assert.match(e.name, /^[A-Z][A-Z0-9_]*$/, `${e.name}: stable name is UPPER_SNAKE`)
    assert.ok(e.kind === 'jsonrpc' ? Number.isInteger(e.code) : (e.kind === 'internal' && typeof e.code === 'string'), `${e.name}: kind matches value type`)
    assert.ok(e.meaning && !e.meaning.includes('|'), `${e.name}: meaning present and table-safe`)
    assert.equal(typeof e.remedy, 'string', `${e.name}: remedy is a string`)
    assert.ok(e.remedy.trim().length > 0 && !e.remedy.includes('|'), `${e.name}: remedy non-empty and table-safe`)
    assert.ok(e.remedy.length <= MAX_REMEDY_LENGTH, `${e.name}: remedy <= ${MAX_REMEDY_LENGTH} chars (got ${e.remedy.length})`)
    assert.match(e.firstSeen, ANCHOR_RE, `${e.name}: firstSeen uses src/<path>.mjs#<symbol>`)
    assert.doesNotMatch(e.firstSeen, LEGACY_LINE_ANCHOR_RE, `${e.name}: firstSeen must not use line numbers`)
    assert.equal(ERROR_CODES[e.name], e.code)
  }
})

test('E2: wire values the business layer branches on are pinned', () => {
  // Changing any of these breaks callers (e.g. runtime.test asserts -32001 for a rejected token).
  assert.deepEqual(
    Object.fromEntries(ERRORS.filter(e => e.kind === 'jsonrpc').map(e => [e.name, e.code])),
    { MCP_TOKEN_INVALID: -32001, ACP_SESSION_NOT_FOUND: -32002, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL_ERROR: -32603, PARSE_ERROR: -32700 },
  )
})

test('E2: ACP read-only lock failures retain their own code and stable symbol anchor', () => {
  const lock = ERRORS.find(e => e.name === 'HARNESS_READ_ONLY_LOCK_FAILED')
  assert.equal(lock?.code, 'HARNESS_READ_ONLY_LOCK_FAILED')
  assert.equal(lock.firstSeen, 'src/harness/acp/adapter.mjs#readOnlyLockFailed')
})

test('E2: manual and automatic compaction errors share the original compaction symbol anchor', () => {
  for (const code of ['COMPACT_FAILED', 'COMPACT_TIMEOUT']) {
    assert.equal(ERRORS.find(e => e.code === code)?.firstSeen, 'src/core/orchestrator.mjs#createOrchestrator.runTopicCompaction')
  }
})

test('E2: errors.mjs and docs/errors.md list the same entries, field for field, with no duplicates', () => {
  const doc = parseDocTable(read('docs/errors.md'))
  assert.equal(doc.length, ERRORS.length, 'same row count')
  assert.equal(new Set(doc.map(r => r.name)).size, doc.length, 'doc names are unique')
  assert.equal(new Set(doc.map(r => r.code)).size, doc.length, 'doc codes are unique')
  assert.deepEqual(new Set(doc.map(key)), new Set(ERRORS.map(key)))
})

test('E2: every code literal in src/ is registered, each entry is used, and firstSeen resolves to an unambiguous symbol anchor', () => {
  const result = validateErrorRegistry({
    repoRoot,
    errors: ERRORS,
    errorCodes: ERROR_CODES,
    maxRemedyLength: MAX_REMEDY_LENGTH,
    docText: read('docs/errors.md'),
  })
  assert.deepEqual(result.issues, [], result.issues.map(i => `[${i.kind}] ${i.message}`).join('\n'))
  assert.equal(result.ok, true)

  for (const e of ERRORS) {
    const parsed = parseAnchor(e.firstSeen)
    assert.ok(parsed, `${e.name}: anchor parses cleanly`)
    if (parsed.symbol !== '<module>') {
      const defs = result.scan.fileSymbols.get(parsed.file)?.get(parsed.symbol) || []
      assert.equal(defs.length, 1, `${e.name}: symbol ${e.firstSeen} is uniquely defined`)
    }
  }
})

test('E2 (#240): moving source lines above and inside symbols does not invalidate anchors or require recomputation', t => {
  const entries = [
    { name: 'TOP_ARROW', code: 'TOP_ARROW', kind: 'internal', meaning: 'top arrow error', remedy: 'check top', firstSeen: 'src/alpha.mjs#makeTopErr' },
    { name: 'NESTED_FN', code: 'NESTED_FN', kind: 'internal', meaning: 'nested fn error', remedy: 'check nested', firstSeen: 'src/alpha.mjs#createApp.handleRun' },
    { name: 'CONST_OBJ', code: 'CONST_OBJ', kind: 'internal', meaning: 'const error', remedy: 'check const', firstSeen: 'src/alpha.mjs#createApp.FAIL_SPEC' },
    { name: 'OBJ_METHOD', code: 'OBJ_METHOD', kind: 'internal', meaning: 'method error', remedy: 'check method', firstSeen: 'src/alpha.mjs#createApp.wire.onRequest' },
    { name: 'CLASS_METHOD', code: 'CLASS_METHOD', kind: 'internal', meaning: 'class error', remedy: 'check class', firstSeen: 'src/beta.mjs#Service.execute' },
    { name: 'RPC_CODE', code: -32001, kind: 'jsonrpc', meaning: 'rpc error', remedy: 'retry token', firstSeen: 'src/beta.mjs#Service.execute' },
  ]
  const baseAlpha = [
    'const makeTopErr = msg => Object.assign(new Error(msg), { code: \'TOP_ARROW\' })',
    'export function createApp() {',
    '  const FAIL_SPEC = Object.freeze({ code: \'CONST_OBJ\' })',
    '  function handleRun() {',
    '    throw Object.assign(new Error(\'bad\'), { code: \'NESTED_FN\' })',
    '  }',
    '  function wire() {',
    '    return { async onRequest() { throw Object.assign(new Error(\'no\'), { code: \'OBJ_METHOD\' }) } }',
    '  }',
    '  return { FAIL_SPEC, handleRun, wire, makeTopErr }',
    '}',
  ].join('\n')
  const baseBeta = [
    'export class Service {',
    '  execute() {',
    '    if (Math.random() < 0) return { code: -32001 }',
    '    throw Object.assign(new Error(\'boom\'), { code: \'CLASS_METHOD\' })',
    '  }',
    '}',
  ].join('\n')

  const { dir } = makeFixtureRepo(t, {
    sources: { 'src/alpha.mjs': baseAlpha, 'src/beta.mjs': baseBeta },
    entries,
  })

  // Baseline passes.
  assert.equal(runCliProc(['--repo', dir, '--check']).status, 0)

  // Shift lines aggressively: insert header comments, helper functions, blank lines, and multiline formatting.
  const shiftedAlpha = [
    '// inserted banner line 1',
    '// inserted banner line 2',
    'function unrelatedHelper(x) {',
    '  const note = `shifted ${x}`',
    '  return note',
    '}',
    '',
    '',
    'const makeTopErr = (msg) =>',
    '  Object.assign(',
    '    new Error(msg),',
    '    {',
    '      code:',
    '        \'TOP_ARROW\',',
    '    },',
    '  )',
    '',
    'export function createApp(opts = {}) {',
    '  const padding = unrelatedHelper(opts)',
    '  // 20 lines of extra code',
    '  const extra = [1, 2, 3].map(n => n * 2)',
    '  const FAIL_SPEC = Object.freeze({',
    '    reason: padding,',
    '    code: \'CONST_OBJ\',',
    '  })',
    '  function helperBefore() { return extra }',
    '  function handleRun() {',
    '    helperBefore()',
    '    const err = new Error(\'bad\')',
    '    err.code = \'NESTED_FN\'',
    '    throw err',
    '  }',
    '  function wire() {',
    '    return {',
    '      // comment inside object',
    '      async onRequest(req) {',
    '        if (req) {',
    '          throw Object.assign(new Error(\'no\'), { code: \'OBJ_METHOD\' })',
    '        }',
    '      },',
    '    }',
    '  }',
    '  return { FAIL_SPEC, handleRun, wire, makeTopErr }',
    '}',
  ].join('\n')
  const shiftedBeta = '\n\n\n// moved down\nfunction pad() {}\n' + baseBeta

  writeFiles(dir, { 'src/alpha.mjs': shiftedAlpha, 'src/beta.mjs': shiftedBeta })

  const checkAfterShift = runCliProc(['--repo', dir, '--check'])
  assert.equal(checkAfterShift.status, 0, checkAfterShift.stderr)
  const syncDryRun = runCliProc(['--repo', dir, '--sync', '--dry-run', '--json'])
  assert.equal(syncDryRun.status, 0)
  assert.deepEqual(JSON.parse(syncDryRun.stdout).changes, [])
})

test('E2 (#240): detects renamed symbol, deleted symbol, moved code, missing file, and non-first anchor with clear locators', t => {
  const baseEntries = [
    { name: 'ERR_ALPHA', code: 'ERR_ALPHA', kind: 'internal', meaning: 'alpha err', remedy: 'fix alpha', firstSeen: 'src/a.mjs#alphaFn' },
    { name: 'ERR_SHARED', code: 'ERR_SHARED', kind: 'internal', meaning: 'shared err', remedy: 'fix shared', firstSeen: 'src/a.mjs#firstHost' },
  ]
  const baseSources = {
    'src/a.mjs': [
      'export function alphaFn() { throw Object.assign(new Error(), { code: \'ERR_ALPHA\' }) }',
      'export function firstHost() { throw Object.assign(new Error(), { code: \'ERR_SHARED\' }) }',
      'export function secondHost() {}',
    ].join('\n'),
    'src/b.mjs': 'export function backupHost() { throw Object.assign(new Error(), { code: \'ERR_SHARED\' }) }\n',
  }

  // 1. Renamed symbol -> anchor_symbol_missing with old & actual anchor + line.
  {
    const { dir, docMd } = makeFixtureRepo(t, {
      sources: { ...baseSources, 'src/a.mjs': baseSources['src/a.mjs'].replace('function alphaFn', 'function renamedAlphaFn') },
      entries: baseEntries,
    })
    const res = validateErrorRegistry({ repoRoot: dir, errors: baseEntries, docText: docMd })
    assert.equal(res.ok, false)
    const issue = res.issues.find(i => i.kind === 'anchor_symbol_missing' && i.name === 'ERR_ALPHA')
    assert.ok(issue, `expected anchor_symbol_missing, got: ${JSON.stringify(res.issues)}`)
    assert.equal(issue.anchor, 'src/a.mjs#alphaFn')
    assert.equal(issue.actual, 'src/a.mjs#renamedAlphaFn')
    assert.equal(issue.line, 1)
    assert.match(issue.message, /alphaFn.*renamedAlphaFn/)
  }

  // 2. Deleted symbol (last remaining occurrence) -> unused_entry.
  {
    const { dir, docMd } = makeFixtureRepo(t, {
      sources: { ...baseSources, 'src/a.mjs': 'export function firstHost() { throw Object.assign(new Error(), { code: \'ERR_SHARED\' }) }\n' },
      entries: baseEntries,
    })
    const res = validateErrorRegistry({ repoRoot: dir, errors: baseEntries, docText: docMd })
    assert.equal(res.ok, false)
    assert.ok(res.issues.some(i => i.kind === 'unused_entry' && i.name === 'ERR_ALPHA'))
  }

  // 3. Deleted first symbol while another file still has the code -> anchor_symbol_missing pointing to backup file.
  {
    const { dir, docMd } = makeFixtureRepo(t, {
      sources: { ...baseSources, 'src/a.mjs': 'export function alphaFn() { throw Object.assign(new Error(), { code: \'ERR_ALPHA\' }) }\n' },
      entries: baseEntries,
    })
    const res = validateErrorRegistry({ repoRoot: dir, errors: baseEntries, docText: docMd })
    assert.equal(res.ok, false)
    const issue = res.issues.find(i => i.kind === 'anchor_symbol_missing' && i.name === 'ERR_SHARED')
    assert.ok(issue)
    assert.equal(issue.actual, 'src/b.mjs#backupHost')
  }

  // 4. Symbol kept intact, but error literal moved to another function in the same file -> anchor_code_missing.
  {
    const movedA = [
      'export function alphaFn() { return null }',
      'export function firstHost() { throw Object.assign(new Error(), { code: \'ERR_SHARED\' }) }',
      'export function secondHost() { throw Object.assign(new Error(), { code: \'ERR_ALPHA\' }) }',
    ].join('\n')
    const { dir, docMd } = makeFixtureRepo(t, { sources: { ...baseSources, 'src/a.mjs': movedA }, entries: baseEntries })
    const res = validateErrorRegistry({ repoRoot: dir, errors: baseEntries, docText: docMd })
    assert.equal(res.ok, false)
    const issue = res.issues.find(i => i.kind === 'anchor_code_missing' && i.name === 'ERR_ALPHA')
    assert.ok(issue)
    assert.equal(issue.actual, 'src/a.mjs#secondHost')
  }

  // 5. Anchor points at a missing file -> anchor_file_missing.
  {
    const badEntries = [
      { ...baseEntries[0], firstSeen: 'src/nonexistent.mjs#alphaFn' },
      baseEntries[1],
    ]
    const { dir, docMd } = makeFixtureRepo(t, { sources: baseSources, entries: badEntries })
    const res = validateErrorRegistry({ repoRoot: dir, errors: badEntries, docText: docMd })
    assert.equal(res.ok, false)
    const issue = res.issues.find(i => i.kind === 'anchor_file_missing' && i.name === 'ERR_ALPHA')
    assert.ok(issue)
    assert.equal(issue.actual, 'src/a.mjs#alphaFn')
  }

  // 6. Earlier file introduces the same code -> anchor_not_first.
  {
    const { dir, docMd } = makeFixtureRepo(t, {
      sources: {
        'src/00-early.mjs': 'export function earlyFn() { throw Object.assign(new Error(), { code: \'ERR_SHARED\' }) }\n',
        ...baseSources,
      },
      entries: baseEntries,
    })
    const res = validateErrorRegistry({ repoRoot: dir, errors: baseEntries, docText: docMd })
    assert.equal(res.ok, false)
    const issue = res.issues.find(i => i.kind === 'anchor_not_first' && i.name === 'ERR_SHARED')
    assert.ok(issue)
    assert.equal(issue.actual, 'src/00-early.mjs#earlyFn')
  }
})

test('E2 (#240): rejects missing/legacy anchors, duplicate codes/names/doc rows, ambiguous symbols, and unregistered codes', async t => {
  const source = 'export function fn() { throw Object.assign(new Error(), { code: \'ONLY_ERR\' }) }\n'

  // 1. Missing anchor & legacy file:line anchor & path traversal anchor.
  {
    const entries = [
      { name: 'ERR_EMPTY', code: 'ERR_EMPTY', kind: 'internal', meaning: 'm', remedy: 'r', firstSeen: '' },
      { name: 'ERR_LINE', code: 'ERR_LINE', kind: 'internal', meaning: 'm', remedy: 'r', firstSeen: 'src/a.mjs:1' },
      { name: 'ERR_TRAV', code: 'ERR_TRAV', kind: 'internal', meaning: 'm', remedy: 'r', firstSeen: 'src/../a.mjs#fn' },
    ]
    const { dir, docMd } = makeFixtureRepo(t, {
      sources: { 'src/a.mjs': 'export function fn() { return [{ code: \'ERR_EMPTY\' }, { code: \'ERR_LINE\' }, { code: \'ERR_TRAV\' }] }\n' },
      entries,
    })
    const res = validateErrorRegistry({ repoRoot: dir, errors: entries, docText: docMd })
    assert.equal(res.ok, false)
    assert.ok(res.issues.some(i => i.kind === 'missing_anchor' && i.name === 'ERR_EMPTY'))
    const lineIssue = res.issues.find(i => i.kind === 'invalid_anchor_format' && i.name === 'ERR_LINE')
    assert.ok(lineIssue)
    assert.match(lineIssue.message, /line-number anchor is disallowed/)
    assert.ok(res.issues.some(i => i.kind === 'invalid_anchor_format' && i.name === 'ERR_TRAV'))
  }

  // 2. Duplicate error name, duplicate error code, and duplicate rows in docs/errors.md.
  {
    const entries = [
      { name: 'ONLY_ERR', code: 'ONLY_ERR', kind: 'internal', meaning: 'm1', remedy: 'r1', firstSeen: 'src/a.mjs#fn' },
      { name: 'ONLY_ERR', code: 'OTHER_VAL', kind: 'internal', meaning: 'm2', remedy: 'r2', firstSeen: 'src/a.mjs#fn' },
      { name: 'ALIAS_ERR', code: 'ONLY_ERR', kind: 'internal', meaning: 'm3', remedy: 'r3', firstSeen: 'src/a.mjs#fn' },
    ]
    const docRows = [
      { name: 'ONLY_ERR', code: 'ONLY_ERR', kind: 'internal', meaning: 'm1', remedy: 'r1', firstSeen: 'src/a.mjs#fn' },
      { name: 'ONLY_ERR', code: 'ONLY_ERR', kind: 'internal', meaning: 'm1', remedy: 'r1', firstSeen: 'src/a.mjs#fn' },
    ]
    const { dir, docMd } = makeFixtureRepo(t, { sources: { 'src/a.mjs': source }, entries, docRows })
    const res = validateErrorRegistry({ repoRoot: dir, errors: entries, docText: docMd })
    assert.equal(res.ok, false)
    assert.ok(res.issues.some(i => i.kind === 'duplicate_name' && i.name === 'ONLY_ERR'))
    assert.ok(res.issues.some(i => i.kind === 'duplicate_code' && i.code === 'ONLY_ERR'))
    assert.ok(res.issues.some(i => i.kind === 'doc_duplicate_name' && i.name === 'ONLY_ERR'))
    assert.ok(res.issues.some(i => i.kind === 'doc_duplicate_code' && i.code === 'ONLY_ERR'))
    const syncDup = await syncErrorRegistry(dir, { write: false })
    assert.equal(syncDup.ok, false)
    assert.ok(syncDup.blockers.some(b => /duplicate error/.test(b)))
  }

  // 3. Ambiguous symbol definition (two identical symbol paths in one file) -> anchor_ambiguous + sync refused.
  {
    const ambigSource = [
      'export function outer(flag) {',
      '  if (flag) {',
      '    const helper = () => Object.assign(new Error(), { code: \'AMBIG_ERR\' })',
      '    return helper()',
      '  } else {',
      '    const helper = () => Object.assign(new Error(), { code: \'AMBIG_ERR\' })',
      '    return helper()',
      '  }',
      '}',
    ].join('\n')
    const entries = [
      { name: 'AMBIG_ERR', code: 'AMBIG_ERR', kind: 'internal', meaning: 'm', remedy: 'r', firstSeen: 'src/ambig.mjs#outer.helper' },
    ]
    const { dir, docMd } = makeFixtureRepo(t, { sources: { 'src/ambig.mjs': ambigSource }, entries })
    const res = validateErrorRegistry({ repoRoot: dir, errors: entries, docText: docMd })
    assert.equal(res.ok, false)
    const ambig = res.issues.find(i => i.kind === 'anchor_ambiguous')
    assert.ok(ambig)
    assert.match(ambig.message, /lines 3, 6/)

    const syncRes = await syncErrorRegistry(dir, { write: false })
    assert.equal(syncRes.ok, false)
    assert.ok(syncRes.blockers.some(b => /ambiguous symbol anchor/.test(b)))
  }

  // 4. Unregistered code literal (both string and bare JSON-RPC numeric) -> unregistered_code + sync refused.
  {
    const entries = [
      { name: 'ONLY_ERR', code: 'ONLY_ERR', kind: 'internal', meaning: 'm', remedy: 'r', firstSeen: 'src/a.mjs#fn' },
    ]
    const unregSource = [
      'export function fn() { throw Object.assign(new Error(), { code: \'ONLY_ERR\' }) }',
      'export function extra() {',
      '  if (Math.random() < 0) return -32099',
      '  throw Object.assign(new Error(), { code: \'UNREG_NEW\' })',
      '}',
    ].join('\n')
    const { dir, docMd } = makeFixtureRepo(t, { sources: { 'src/a.mjs': unregSource }, entries })
    const res = validateErrorRegistry({ repoRoot: dir, errors: entries, docText: docMd })
    assert.equal(res.ok, false)
    assert.ok(res.issues.some(i => i.kind === 'unregistered_code' && i.code === -32099 && i.anchor === 'src/a.mjs#extra'))
    assert.ok(res.issues.some(i => i.kind === 'unregistered_code' && i.code === 'UNREG_NEW' && i.anchor === 'src/a.mjs#extra'))

    const syncProc = runCliProc(['--repo', dir, '--sync'])
    assert.equal(syncProc.status, 1)
    assert.match(syncProc.stderr, /unregistered error code/)
  }
})

test('E2 (#240): scanner handles comments, templates, regexes, switch blocks, default exports, and module top-level accurately', () => {
  const sample = [
    '// code: \'COMMENT_LINE_FAKE\' and -32091 and function fakeOpen() {',
    '/* block comment with code: \'COMMENT_BLOCK_FAKE\' and } { */',
    'const topBare = { code: \'TOP_CONST_ERR\' }',
    'const a = 1, multiFn = () => ({ code: \'MULTI_DECL_ERR\' })',
    'export function tricky(s, err, x) {',
    '  const re = /foo\\{[a/b]}/g',
    '  const div = x / 2 / 3',
    '  const sub = x - 32092',
    '  const tern = re.test(s) ? err.code : 1',
    '  const cmp = err.code === \'NOT_ASSIGNED\'',
    '  const tpl = `nested ${ { k: `inner ${div + sub + tern + (cmp ? 1 : 0)} code: \'TPL_FAKE\'` } } end`',
    '  switch (s) {',
    '    case \'a\': {',
    '      if (/abc\\{def/.test(tpl)) throw Object.assign(new Error(), {',
    '        code:',
    '          \'SWITCH_CASE_ERR\',',
    '      })',
    '      break',
    '    }',
    '  }',
    '  const handlers = {',
    '    onFail: () => ({ code: \'PROP_ARROW_ERR\' }),',
    '  }',
    '  return { handlers, topBare, multiFn }',
    '}',
    'export default function() {',
    '  throw Object.assign(new Error(), { code: \'ANON_DEFAULT_ERR\' })',
    '}',
    'globalThis.__top = { code: \'MODULE_TOP_ERR\' }',
  ].join('\n')

  const { hits } = scanSourceFile('src/sample.mjs', sample)
  const byCode = new Map(hits.map(h => [h.code, h.anchor]))

  assert.equal(byCode.has('COMMENT_LINE_FAKE'), false)
  assert.equal(byCode.has('COMMENT_BLOCK_FAKE'), false)
  assert.equal(byCode.has(-32091), false)
  assert.equal(byCode.has(-32092), false)
  assert.equal(byCode.has('NOT_ASSIGNED'), false)
  assert.equal(byCode.has('TPL_FAKE'), false)

  assert.equal(byCode.get('TOP_CONST_ERR'), 'src/sample.mjs#topBare')
  assert.equal(byCode.get('MULTI_DECL_ERR'), 'src/sample.mjs#multiFn')
  assert.equal(byCode.get('SWITCH_CASE_ERR'), 'src/sample.mjs#tricky')
  assert.equal(byCode.get('PROP_ARROW_ERR'), 'src/sample.mjs#tricky.onFail')
  assert.equal(byCode.get('ANON_DEFAULT_ERR'), 'src/sample.mjs#default')
  assert.equal(byCode.get('MODULE_TOP_ERR'), 'src/sample.mjs#<module>')
})

test('E2 (#240): CLI --check and --sync end-to-end recover from symbol rename in an isolated repo', t => {
  const entries = [
    { name: 'CLI_DEMO_ERR', code: 'CLI_DEMO_ERR', kind: 'internal', meaning: 'demo err', remedy: 'fix demo', firstSeen: 'src/demo.mjs#oldHandler' },
  ]
  const { dir } = makeFixtureRepo(t, {
    sources: {
      'src/demo.mjs': 'export function newHandler() { throw Object.assign(new Error(), { code: \'CLI_DEMO_ERR\' }) }\n',
    },
    entries,
  })

  // --check fails with JSON locator pointing at renamed symbol.
  const bad = runCliProc(['--repo', dir, '--check', '--json'])
  assert.equal(bad.status, 1)
  const report = JSON.parse(bad.stdout)
  assert.equal(report.ok, false)
  assert.ok(report.issues.some(i => i.kind === 'anchor_symbol_missing' && i.actual === 'src/demo.mjs#newHandler'))

  // --sync --dry-run plans update without mutating files.
  const dry = runCliProc(['--repo', dir, '--sync', '--dry-run'])
  assert.equal(dry.status, 0)
  assert.match(dry.stdout, /CLI_DEMO_ERR: src\/demo\.mjs#oldHandler -> src\/demo\.mjs#newHandler/)
  assert.match(readFileSync(join(dir, 'src/shared/errors.mjs'), 'utf8'), /src\/demo\.mjs#oldHandler/)

  // --sync writes both files and subsequent --check succeeds.
  const synced = runCliProc(['--repo', dir, '--sync'])
  assert.equal(synced.status, 0, synced.stderr)
  assert.match(readFileSync(join(dir, 'src/shared/errors.mjs'), 'utf8'), /src\/demo\.mjs#newHandler/)
  assert.match(readFileSync(join(dir, 'docs/errors.md'), 'utf8'), /\| src\/demo\.mjs#newHandler \|/)

  const ok = runCliProc(['--repo', dir, '--check'])
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /OK/)
})

test('E2 (#240): scanSourceTree on live repo stays stable and excludes src/shared/errors.mjs', () => {
  const scan = scanSourceTree(repoRoot)
  assert.equal(scan.files.includes('src/shared/errors.mjs'), false)
  assert.equal(scan.firstByCode.size, ERRORS.length)
})

test('E3: VERSION comes from package.json and src/ has no hard-coded copy of it', () => {
  assert.equal(typeof pkg.version, 'string')
  assert.equal(VERSION, pkg.version)
  const files = readdirSync(new URL('src/', root), { recursive: true }).map(String).filter(f => f.endsWith('.mjs'))
  for (const f of files) {
    assert.ok(!read(`src/${f}`).includes(`'${pkg.version}'`), `src/${f} hard-codes the version string`)
  }
})

test('E3: MCP serverInfo.version on the wire equals package.json version', async () => {
  const bridge = createMcpBridge({ tools: new Map(), makeRun: identity => ({ identity }), log: { info() {}, warn() {}, error() {} } })
  const { port } = await bridge.listen(0)
  try {
    const token = bridge.issueToken({ sessionId: 's1' })
    for (const method of ['initialize', 'server/discover']) {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }) })
      const body = await res.json()
      assert.equal(body.result.serverInfo.version, pkg.version, `${method} reports the package version`)
    }
  } finally { await bridge.close() }
})

// A real child process that answers every request by echoing its params back.
const ECHO_AGENT = `
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', line => { const f = JSON.parse(line); if (f.id !== undefined && f.method) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: f.id, result: { echo: f.params } }) + '\\n') })
`

test('E3: ACP initialize sends clientInfo.version equal to package.json version (real child process)', async () => {
  const client = createAcpClient({ command: process.execPath, args: ['-e', ECHO_AGENT], log: { info() {}, warn() {}, error() {} } })
  try {
    await client.start()
    const result = await client.initialize()
    assert.deepEqual(result.echo.clientInfo, { name: 'infinite-code-kernel', version: pkg.version })
  } finally { await client.dispose() }
})
