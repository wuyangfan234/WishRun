// @tier integration
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  applyFileEditsToText,
  buildSlices,
  lintManifest,
  locateStuckTest,
  MANIFEST_SCHEMA,
  parseTapOutput,
  runMutateCli,
  runMutations,
  validateManifest,
} from '../scripts/mutate-runner.mjs'
import { listAgentTools, listWorktreeSkills } from '../src/core/skill-ledger.mjs'
import { isProcessAlive, readTempRegistry } from '../src/shared/temp-registry.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TOOL_BIN = fileURLToPath(new URL('../.agents/tools/mutate', import.meta.url))
const SCRIPT_BIN = fileURLToPath(new URL('../scripts/mutate-runner.mjs', import.meta.url))

const sha256 = s => createHash('sha256').update(s).digest('hex')

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function waitUntil(predicate, timeoutMs = 10_000, stepMs = 40) {
  return new Promise(resolvePromise => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      if (predicate()) { resolvePromise(true); return }
      if (Date.now() >= deadline) { resolvePromise(false); return }
      setTimeout(tick, stepMs)
    }
    tick()
  })
}

/**
 * Create a self-contained fixture repository with:
 * - src/guards.mjs: covered guard, line-range guard, uncovered guard, hang guard (spawns grandchild), defense-in-depth pair A
 * - src/mirror.mjs: defense-in-depth pair B
 * - frontend/node_modules/demo-dep/index.mjs: verifies symlink preservation in isolated copies
 * - test/core.test.mjs & test/nested.test.mjs: fast node:test suites
 */
function makeFixtureRepo(t, { withGit = true } = {}) {
  const { root } = tempDir(t, 'ic-k241-fix-')
  const repo = join(root, 'repo')
  const tmp = join(root, 'tmp')
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'test'), { recursive: true })
  mkdirSync(join(repo, 'frontend', 'node_modules', 'demo-dep'), { recursive: true })
  mkdirSync(tmp, { recursive: true })

  writeFileSync(join(repo, 'frontend', 'node_modules', 'demo-dep', 'index.mjs'), 'export const DEP_VALUE = 42\n')

  const guardsSrc = [
    'import { spawn } from \'node:child_process\'',
    'import { writeFileSync } from \'node:fs\'',
    'import { layerB } from \'./mirror.mjs\'',
    '',
    'export function positiveOnly(n) {',
    '  if (n <= 0) throw new RangeError(\'must be positive\')',
    '  return n * 2',
    '}',
    '',
    'export function clampLimit(n) {',
    '  const cap = 10',
    '  if (n > cap) return cap',
    '  return n',
    '}',
    '',
    'export function uncoveredTag(flag) {',
    '  if (flag) return \'tagged\'',
    '  return \'plain\'',
    '}',
    '',
    'export function waitGuard(doneImmediately = true, pidFile = \'\') {',
    '  if (doneImmediately) return Promise.resolve(\'ok\')',
    '  return new Promise(() => {',
    '    const child = spawn(process.execPath, [\'-e\', \'setTimeout(() => {}, 60000)\'], { stdio: \'ignore\' })',
    '    if (pidFile && child.pid) writeFileSync(pidFile, String(child.pid))',
    '  })',
    '}',
    '',
    'export function doubleGuard(x) {',
    '  if (!x) return \'blocked-a\'',
    '  return layerB(x)',
    '}',
    '',
  ].join('\n')

  const mirrorSrc = [
    'export function layerB(x) {',
    '  if (!x) return \'blocked-b\'',
    '  return `ok:${x}`',
    '}',
    '',
  ].join('\n')

  const coreTestSrc = [
    'import assert from \'node:assert/strict\'',
    'import { existsSync, readFileSync, writeFileSync } from \'node:fs\'',
    'import { test } from \'node:test\'',
    'import { DEP_VALUE } from \'../frontend/node_modules/demo-dep/index.mjs\'',
    'import { clampLimit, doubleGuard, positiveOnly, uncoveredTag, waitGuard } from \'../src/guards.mjs\'',
    '',
    'test(\'#241 dep symlink works\', () => {',
    '  assert.equal(DEP_VALUE, 42)',
    '  const counterFile = process.env.FIX_FAIL_AFTER_FILE',
    '  if (counterFile) {',
    '    const n = existsSync(counterFile) ? Number(readFileSync(counterFile, \'utf8\')) : 0',
    '    writeFileSync(counterFile, String(n + 1))',
    '    if (n >= 1) assert.fail(\'simulated trailing baseline regression\')',
    '  }',
    '  if (process.env.FIX_FAIL_BASELINE === \'1\') assert.fail(\'forced baseline failure\')',
    '})',
    '',
    'test(\'#241 positiveOnly rejects non-positive\', () => {',
    '  assert.throws(() => positiveOnly(0), /must be positive/)',
    '  assert.equal(positiveOnly(3), 6)',
    '})',
    '',
    'test(\'#241 clampLimit caps above ten\', () => {',
    '  assert.equal(clampLimit(99), 10)',
    '  assert.equal(clampLimit(4), 4)',
    '})',
    '',
    'test(\'#241 waitGuard settles promptly\', async () => {',
    '  const res = await waitGuard(true, process.env.FIX_HANG_PID_FILE || \'\')',
    '  assert.equal(res, \'ok\')',
    '})',
    '',
    'test(\'#241 doubleGuard blocks falsy input\', () => {',
    '  assert.ok(doubleGuard(\'\').startsWith(\'blocked-\'))',
    '  assert.equal(doubleGuard(\'hi\'), \'ok:hi\')',
    '  assert.equal(uncoveredTag(false), \'plain\')',
    '})',
    '',
  ].join('\n')

  const nestedTestSrc = [
    'import assert from \'node:assert/strict\'',
    'import { describe, it } from \'node:test\'',
    'import { waitGuard } from \'../src/guards.mjs\'',
    '',
    'describe(\'nested suite\', () => {',
    '  it(\'inner fast check\', () => {',
    '    assert.equal(1 + 1, 2)',
    '  })',
    '  it(\'inner wait check\', async () => {',
    '    assert.equal(await waitGuard(true), \'ok\')',
    '  })',
    '})',
    '',
  ].join('\n')

  writeFileSync(join(repo, 'src', 'guards.mjs'), guardsSrc)
  writeFileSync(join(repo, 'src', 'mirror.mjs'), mirrorSrc)
  writeFileSync(join(repo, 'test', 'core.test.mjs'), coreTestSrc)
  writeFileSync(join(repo, 'test', 'nested.test.mjs'), nestedTestSrc)
  writeFileSync(join(repo, '.gitignore'), 'frontend/node_modules/\n')

  if (withGit) {
    git(repo, 'init', '-q')
    git(repo, 'add', '.gitignore', 'src', 'test')
    git(repo, 'commit', '-q', '-m', 'init fixture')
  }

  return {
    root,
    repo,
    tmp,
    hashes: () => ({
      guards: sha256(readFileSync(join(repo, 'src', 'guards.mjs'), 'utf8')),
      mirror: sha256(readFileSync(join(repo, 'src', 'mirror.mjs'), 'utf8')),
    }),
  }
}

test('#241 schema validation: accepts valid shapes and rejects every invalid manifest shape', () => {
  const valid = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'valid-sample',
    source: { mode: 'git-archive', ref: 'HEAD', symlinks: ['frontend/node_modules'] },
    test: { mode: 'node-test-files', files: ['test/core.test.mjs'], nodeArgs: ['--test-name-pattern=#241'] },
    execution: {
      parallel: 2,
      slices: [{ from: 1, to: 1 }, { ids: ['M2', 'M3'] }],
      timeoutMs: 5000,
      baseline: { before: true, after: true, expectPassCount: 5 },
    },
    mutations: [
      { id: 'M1', name: 'text edit', file: 'src/a.mjs', from: 'a', to: 'b', expectRed: ['case 1'] },
      { id: 'M2', name: 'line edit', file: 'src/a.mjs', lines: [2, 3], expect: 'x', to: 'y' },
      {
        id: 'M3',
        name: 'eq edit',
        edits: [{ file: 'src/a.mjs', from: 'c', to: '' }],
        equivalent: { reason: 'backed by M1', pairedWith: 'M1' },
      },
    ],
  })
  assert.equal(valid.ok, true, valid.errors.join('; '))
  assert.equal(valid.manifest.mutations.length, 3)

  const badCases = [
    ['wrong schema', { schema: 'other', name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y' }] }],
    ['path traversal in file', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: '../secret.mjs', from: 'x', to: 'y' }] }],
    ['absolute path in symlink', { schema: MANIFEST_SCHEMA, name: 'x', source: { symlinks: ['/etc/passwd'] }, test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y' }] }],
    ['git ref starting with dash', { schema: MANIFEST_SCHEMA, name: 'x', source: { ref: '--exec=bad' }, test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y' }] }],
    ['duplicate mutation IDs', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y' }, { id: 'M1', name: 'b', file: 'a.mjs', from: 'x', to: 'y' }] }],
    ['both from and lines', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', lines: [1, 1], to: 'y' }] }],
    ['reversed lines', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', lines: [5, 2], to: 'y' }] }],
    ['overlapping lines on same file', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', edits: [{ file: 'a.mjs', lines: [2, 4], to: 'x' }, { file: 'a.mjs', lines: [4, 6], to: 'y' }] }] }],
    ['bare equivalent: true', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y', equivalent: true }] }],
    ['equivalent missing pairedWith or reason-only', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y', equivalent: { reason: 'why' } }] }],
    ['equivalent pairedWith self', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y', equivalent: { reason: 'why', pairedWith: 'M1' } }] }],
    ['equivalent pairedWith unknown', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y', equivalent: { reason: 'why', pairedWith: 'M99' } }] }],
    ['uncovered slice', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, execution: { slices: [{ from: 1, to: 1 }] }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y' }, { id: 'M2', name: 'b', file: 'a.mjs', from: 'z', to: 'w' }] }],
    ['timeout below 100ms', { schema: MANIFEST_SCHEMA, name: 'x', test: { command: 'true' }, execution: { timeoutMs: 10 }, mutations: [{ id: 'M1', name: 'a', file: 'a.mjs', from: 'x', to: 'y' }] }],
  ]
  for (const [label, candidate] of badCases) {
    const r = validateManifest(candidate)
    assert.equal(r.ok, false, `expected invalid manifest for: ${label}`)
    assert.ok(r.errors.length > 0, `expected errors for: ${label}`)
  }
})

test('#241 edits, TAP parser & lint: line ranges, multi-occurrence, symlink rejection, STALE and NOOP', t => {
  // Line-range replacement preserves EOL cleanly for deletion, single-line replace, and multi-line replace.
  const src = 'line1\nline2\nline3\n'
  assert.deepEqual(applyFileEditsToText(src, [{ kind: 'lines', file: 'f.mjs', lines: [2, 2], to: '' }]), { ok: true, text: 'line1\nline3\n' })
  assert.deepEqual(applyFileEditsToText(src, [{ kind: 'lines', file: 'f.mjs', lines: [2, 2], expect: 'line2', to: 'NEW2' }]), { ok: true, text: 'line1\nNEW2\nline3\n' })
  assert.equal(applyFileEditsToText(src, [{ kind: 'lines', file: 'f.mjs', lines: [2, 2], expect: 'wrong', to: 'NEW2' }]).status, 'STALE')
  assert.equal(applyFileEditsToText(src, [{ kind: 'lines', file: 'f.mjs', lines: [1, 9], to: 'x' }]).status, 'STALE')
  assert.deepEqual(applyFileEditsToText('a\na\n', [{ kind: 'text', file: 'f.mjs', from: 'a', to: 'b', occurrence: 2 }]), { ok: true, text: 'a\nb\n' })
  assert.deepEqual(applyFileEditsToText('a\na\n', [{ kind: 'text', file: 'f.mjs', from: 'a', to: 'b', occurrence: 'all' }]), { ok: true, text: 'b\nb\n' })
  assert.equal(applyFileEditsToText('a\na\n', [{ kind: 'text', file: 'f.mjs', from: 'a', to: 'b', occurrence: 'unique' }]).status, 'STALE')

  // Nested TAP parser & hang locator.
  const baseTap = parseTapOutput([
    'TAP version 13',
    '# Subtest: suiteA',
    '    # Subtest: first \\#1',
    '    ok 1 - first \\#1',
    '    # Subtest: second hang',
    '    ok 2 - second hang',
    '    1..2',
    'ok 1 - suiteA',
    '1..1',
    '# tests 2',
    '# pass 2',
    '# fail 0',
  ].join('\n'))
  assert.equal(baseTap.done, true)
  assert.equal(baseTap.summary.pass, 2)
  assert.deepEqual(baseTap.order, ['suiteA > first #1', 'suiteA > second hang', 'suiteA'])
  const partialTap = parseTapOutput('TAP version 13\n# Subtest: suiteA\n    # Subtest: first \\#1\n    ok 1 - first \\#1\n')
  assert.equal(locateStuckTest(partialTap, baseTap.order, '(fallback)'), 'suiteA > second hang')

  // Lint detects OK, STALE, NOOP, MISSING_TEST, and symlink escape refusal.
  const fix = makeFixtureRepo(t, { withGit: false })
  const outside = join(fix.root, 'outside.mjs')
  writeFileSync(outside, 'export const secret = 1\n')
  symlinkSync(outside, join(fix.repo, 'src', 'linked.mjs'))
  const m = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'lint-check',
    source: { mode: 'copy' },
    test: { mode: 'node-test-files', files: ['test/core.test.mjs', 'test/missing.test.mjs'] },
    mutations: [
      { id: 'OK1', name: 'ok', file: 'src/guards.mjs', from: 'if (n <= 0)', to: 'if (false)' },
      { id: 'STALE1', name: 'missing pattern', file: 'src/guards.mjs', from: 'does_not_exist', to: 'x' },
      { id: 'NOOP1', name: 'noop', file: 'src/guards.mjs', from: 'const cap = 10', to: 'const cap = 10' },
      { id: 'LINK1', name: 'symlink target', file: 'src/linked.mjs', from: 'secret = 1', to: 'secret = 2' },
    ],
  }).manifest
  const lint = lintManifest(m, { sourceRoot: fix.repo })
  assert.equal(lint.ok, false)
  const issueMap = new Map(lint.issues.map(i => [i.id || i.file, i.status]))
  assert.equal(issueMap.get('test/missing.test.mjs'), 'MISSING_TEST')
  assert.equal(issueMap.get('STALE1'), 'STALE')
  assert.equal(issueMap.get('NOOP1'), 'NOOP')
  assert.equal(issueMap.get('LINK1'), 'STALE')
  assert.match(lint.issues.find(i => i.id === 'LINK1').reason, /symlink/i)
})

test('#241 fixture e2e (git-archive, parallel=2): RED text + line-range + multi-edit + cross-slice EQUIVALENT + symlinks + cleanup + source untouched', async t => {
  const fix = makeFixtureRepo(t, { withGit: true })
  const beforeHashes = fix.hashes()
  const manifest = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'fixture-green-suite',
    source: { mode: 'git-archive', ref: 'HEAD', symlinks: [{ path: 'frontend/node_modules', required: true }] },
    test: { mode: 'node-test-files', files: ['test/core.test.mjs'], nodeArgs: ['--test-name-pattern=#241'] },
    execution: {
      parallel: 2,
      slices: [
        { name: 'S1', ids: ['M1', 'M2', 'M_EQ'] },
        { name: 'S2', ids: ['M_PAIR'] },
      ],
      timeoutMs: 15_000,
      baseline: { before: true, after: true, expectPassCount: 5 },
    },
    mutations: [
      {
        id: 'M1',
        name: 'text single-edit guard removal',
        file: 'src/guards.mjs',
        from: '  if (n <= 0) throw new RangeError(\'must be positive\')\n',
        to: '',
        expectRed: ['positiveOnly rejects non-positive'],
      },
      {
        id: 'M2',
        name: 'line-range edit with expect check',
        file: 'src/guards.mjs',
        lines: [12, 12],
        expect: '  if (n > cap) return cap',
        to: '  if (false) return cap',
        expectRed: ['clampLimit caps above ten'],
      },
      {
        id: 'M_EQ',
        name: 'defense-in-depth single guard A (equivalent alone)',
        file: 'src/guards.mjs',
        from: '  if (!x) return \'blocked-a\'\n',
        to: '',
        equivalent: { reason: 'layerB still blocks falsy input; M_PAIR removes both', pairedWith: 'M_PAIR' },
      },
      {
        id: 'M_PAIR',
        name: 'multi-edit removing both layer A and layer B',
        edits: [
          { file: 'src/guards.mjs', from: '  if (!x) return \'blocked-a\'\n', to: '' },
          { file: 'src/mirror.mjs', from: '  if (!x) return \'blocked-b\'\n', to: '' },
        ],
        expectRed: ['doubleGuard blocks falsy input'],
      },
    ],
  }).manifest

  const report = await runMutations(manifest, {
    sourceRoot: fix.repo,
    tempBase: fix.tmp,
    card: '241',
    env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' },
  })
  assert.equal(report.ok, true, JSON.stringify(report, null, 2))
  assert.equal(report.exitCode, 0)
  assert.equal(report.counts.red, 3)
  assert.equal(report.counts.equivalent, 1)
  assert.equal(report.counts.survived, 0)
  assert.equal(report.counts.baselinesChecked, 4)
  assert.equal(report.counts.baselinesFailed, 0)
  assert.equal(report.cleanup.removed, true)
  const eq = report.mutations.find(m => m.id === 'M_EQ')
  assert.equal(eq.verdict, 'EQUIVALENT')
  assert.equal(eq.equivalent.verified, true)
  for (const s of report.slices) {
    assert.deepEqual(s.symlinks, [{ path: 'frontend/node_modules', linked: true }])
  }
  // Source repository must remain completely untouched, and temp root must be cleaned & unregistered.
  assert.deepEqual(fix.hashes(), beforeHashes)
  assert.equal(git(fix.repo, 'status', '--porcelain'), '')
  assert.deepEqual(readdirSync(fix.tmp).filter(n => !n.startsWith('infinite-code-temp-registry-')), [])
  assert.deepEqual(readTempRegistry(fix.tmp), [])
})

test('#241 verdicts: SURVIVED, UNEXPECTED_RED, EQUIVALENT_KILLED, EQUIVALENT_UNVERIFIED (failed pair & partial slice)', async t => {
  const fix = makeFixtureRepo(t, { withGit: false })
  const manifest = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'fixture-verdicts',
    source: { mode: 'copy', symlinks: ['frontend/node_modules'] },
    test: { mode: 'node-test-files', files: ['test/core.test.mjs'] },
    execution: { parallel: 1, timeoutMs: 15_000, baseline: { before: true, after: true } },
    mutations: [
      { id: 'M_SURV', name: 'uncovered guard', file: 'src/guards.mjs', from: '  if (flag) return \'tagged\'\n', to: '' },
      { id: 'M_UNEXP', name: 'wrong expectRed', file: 'src/guards.mjs', from: '  if (n <= 0) throw new RangeError(\'must be positive\')\n', to: '', expectRed: ['nonexistent test title'] },
      { id: 'M_EQ_KILLED', name: 'false equivalent', file: 'src/guards.mjs', from: '  if (n > cap) return cap\n', to: '', equivalent: { reason: 'wrong claim', verify: 'reason-only' } },
      { id: 'M_EQ_BADPAIR', name: 'equivalent whose pair survived', file: 'src/guards.mjs', from: '  if (!x) return \'blocked-a\'\n', to: '', equivalent: { reason: 'paired with M_SURV', pairedWith: 'M_SURV' } },
    ],
  }).manifest

  const report = await runMutations(manifest, {
    sourceRoot: fix.repo,
    tempBase: fix.tmp,
    card: '241',
    env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' },
  })
  assert.equal(report.ok, false)
  assert.equal(report.exitCode, 1)
  const v = Object.fromEntries(report.mutations.map(m => [m.id, m.verdict]))
  assert.deepEqual(v, {
    M_SURV: 'SURVIVED',
    M_UNEXP: 'UNEXPECTED_RED',
    M_EQ_KILLED: 'EQUIVALENT_KILLED',
    M_EQ_BADPAIR: 'EQUIVALENT_UNVERIFIED',
  })
  assert.equal(report.cleanup.removed, true)
  assert.deepEqual(readTempRegistry(fix.tmp), [])

  // Partial slice excluding pairedWith: fails by default, passes with verifyPaired=false.
  const eqManifest = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'fixture-partial-eq',
    source: { mode: 'copy', symlinks: ['frontend/node_modules'] },
    test: { mode: 'node-test-files', files: ['test/core.test.mjs'] },
    execution: { parallel: 1, timeoutMs: 15_000, baseline: { before: true, after: false } },
    mutations: [
      { id: 'M_EQ', name: 'eq', file: 'src/guards.mjs', from: '  if (!x) return \'blocked-a\'\n', to: '', equivalent: { reason: 'paired', pairedWith: 'M_P' } },
      { id: 'M_P', name: 'pair', edits: [{ file: 'src/guards.mjs', from: '  if (!x) return \'blocked-a\'\n', to: '' }, { file: 'src/mirror.mjs', from: '  if (!x) return \'blocked-b\'\n', to: '' }] },
    ],
  }).manifest
  const strictPartial = await runMutations(eqManifest, { sourceRoot: fix.repo, tempBase: fix.tmp, only: ['M_EQ'], verifyPaired: true })
  assert.equal(strictPartial.exitCode, 1)
  assert.equal(strictPartial.mutations[0].verdict, 'EQUIVALENT_UNVERIFIED')

  const relaxedPartial = await runMutations(eqManifest, { sourceRoot: fix.repo, tempBase: fix.tmp, only: ['M_EQ'], verifyPaired: false })
  assert.equal(relaxedPartial.exitCode, 0)
  assert.equal(relaxedPartial.mutations[0].verdict, 'EQUIVALENT')
  assert.equal(relaxedPartial.mutations[0].equivalent.verified, false)
})

test('#241 timeout & hang localization: kills entire process group (including grandchild) and pinpoints flat & nested stuck tests', async t => {
  const fix = makeFixtureRepo(t, { withGit: false })
  const pidFile = join(fix.root, 'grandchild.pid')
  const manifest = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'fixture-hang',
    source: { mode: 'copy', symlinks: ['frontend/node_modules'] },
    test: {
      mode: 'node-test-files',
      files: ['test/core.test.mjs', 'test/nested.test.mjs'],
      env: { FIX_HANG_PID_FILE: pidFile },
    },
    execution: { parallel: 1, timeoutMs: 1200, killGraceMs: 200, baseline: { before: true, after: true } },
    mutations: [
      {
        id: 'M_HANG',
        name: 'waitGuard never resolves',
        file: 'src/guards.mjs',
        from: '  if (doneImmediately) return Promise.resolve(\'ok\')\n',
        to: '',
      },
    ],
  }).manifest

  const report = await runMutations(manifest, {
    sourceRoot: fix.repo,
    tempBase: fix.tmp,
    card: '241',
    env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' },
  })
  assert.equal(report.ok, true, JSON.stringify(report, null, 2))
  assert.equal(report.exitCode, 0)
  assert.equal(report.counts.redTimeout, 1)
  const mut = report.mutations[0]
  assert.equal(mut.verdict, 'RED_TIMEOUT')
  assert.equal(mut.rc, 'timeout')
  assert.ok(mut.stuck.includes('#241 waitGuard settles promptly'), `expected flat stuck test, got: ${JSON.stringify(mut.stuck)}`)
  assert.ok(mut.stuck.includes('nested suite > inner wait check'), `expected nested stuck test, got: ${JSON.stringify(mut.stuck)}`)
  assert.equal(report.cleanup.removed, true)
  assert.deepEqual(readTempRegistry(fix.tmp), [])

  // Confirm the spawned grandchild inside the killed process group is actually gone.
  if (existsSync(pidFile)) {
    const gpid = Number(readFileSync(pidFile, 'utf8').trim())
    t.after(() => { try { if (gpid > 0) process.kill(gpid, 'SIGKILL') } catch {} })
    assert.ok(Number.isInteger(gpid) && gpid > 0)
    assert.ok(await waitUntil(() => !isProcessAlive(gpid), 3000), `grandchild pid ${gpid} should be dead after process-group kill`)
  }
})

test('#241 baseline failures (before & after) and command mode', async t => {
  const fix = makeFixtureRepo(t, { withGit: false })

  // 1) Baseline before fails -> slice aborts, mutation skipped (never falsely RED).
  const beforeFailManifest = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'baseline-before-fail',
    source: { mode: 'copy', symlinks: ['frontend/node_modules'] },
    test: { mode: 'node-test-files', files: ['test/core.test.mjs'], env: { FIX_FAIL_BASELINE: '1' } },
    execution: { parallel: 1, timeoutMs: 10_000, baseline: { before: true, after: true } },
    mutations: [{ id: 'M1', name: 'guard', file: 'src/guards.mjs', from: 'if (n <= 0)', to: 'if (false)' }],
  }).manifest
  const rBefore = await runMutations(beforeFailManifest, { sourceRoot: fix.repo, tempBase: fix.tmp })
  assert.equal(rBefore.ok, false)
  assert.equal(rBefore.exitCode, 1)
  assert.equal(rBefore.slices[0].baselineBefore.status, 'BASELINE_FAIL')
  assert.equal(rBefore.mutations[0].verdict, 'SKIPPED_BASELINE')
  assert.equal(rBefore.cleanup.removed, true)

  // 2) Baseline after fails (passes before, mutation runs, trailing baseline fails) -> exit 1.
  const counterFile = join(fix.root, 'counter.txt')
  const afterFailManifest = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'baseline-after-fail',
    source: { mode: 'copy', symlinks: ['frontend/node_modules'] },
    test: { mode: 'node-test-files', files: ['test/core.test.mjs'], env: { FIX_FAIL_AFTER_FILE: counterFile } },
    execution: { parallel: 1, timeoutMs: 10_000, baseline: { before: true, after: true } },
    mutations: [{ id: 'M1', name: 'guard', file: 'src/guards.mjs', from: 'if (n <= 0)', to: 'if (false)' }],
  }).manifest
  const rAfter = await runMutations(afterFailManifest, { sourceRoot: fix.repo, tempBase: fix.tmp })
  assert.equal(rAfter.ok, false)
  assert.equal(rAfter.exitCode, 1)
  assert.equal(rAfter.slices[0].baselineBefore.status, 'PASS')
  assert.equal(rAfter.slices[0].baselineAfter.status, 'BASELINE_FAIL')
  assert.equal(rAfter.cleanup.removed, true)

  // 3) Command mode (argv array) works with TAP parsing.
  const cmdManifest = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'command-mode',
    source: { mode: 'copy', symlinks: ['frontend/node_modules'] },
    test: { mode: 'command', command: [process.execPath, '--test', '--test-reporter=tap', 'test/core.test.mjs'] },
    execution: { parallel: 1, timeoutMs: 15_000, baseline: { before: true, after: true, expectPassCount: 5 } },
    mutations: [{ id: 'M1', name: 'guard', file: 'src/guards.mjs', from: 'if (n <= 0)', to: 'if (false)' }],
  }).manifest
  const rCmd = await runMutations(cmdManifest, { sourceRoot: fix.repo, tempBase: fix.tmp })
  assert.equal(rCmd.ok, true, JSON.stringify(rCmd, null, 2))
  assert.equal(rCmd.mutations[0].verdict, 'RED')
  assert.equal(rCmd.cleanup.removed, true)
})

test('#241 CLI, --json/--out/--keep, SIGTERM cleanup, and repo tool/skill wiring', async t => {
  const fix = makeFixtureRepo(t, { withGit: true })
  const manifestPath = join(fix.root, 'manifest.json')
  const jsonOut = join(fix.root, 'report.json')
  const textOut = join(fix.root, 'report.txt')
  writeFileSync(manifestPath, JSON.stringify({
    schema: MANIFEST_SCHEMA,
    name: 'cli-test',
    source: { mode: 'git-archive', ref: 'HEAD', symlinks: ['frontend/node_modules'] },
    test: { mode: 'node-test-files', files: ['test/core.test.mjs'] },
    execution: { parallel: 1, timeoutMs: 15_000, baseline: { before: true, after: true } },
    mutations: [{ id: 'M1', name: 'guard', file: 'src/guards.mjs', from: 'if (n <= 0)', to: 'if (false)' }],
  }))

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INFINITE_CODE_') && k !== 'NODE_TEST_CONTEXT'))
  const env = { ...cleanEnv, TMPDIR: fix.tmp }

  // 1) --lint via .agents/tools/mutate
  const lintRes = spawnSync(process.execPath, [TOOL_BIN, manifestPath, '--repo', fix.repo, '--lint', '--json'], {
    cwd: fix.repo, env, encoding: 'utf8', timeout: 15_000,
  })
  assert.equal(lintRes.status, 0, lintRes.stderr)
  assert.equal(JSON.parse(lintRes.stdout).ok, true)

  // 2) Full run with --json --out --text-out --keep
  const runRes = spawnSync(process.execPath, [
    TOOL_BIN, manifestPath, '--repo', fix.repo, '--card', '241', '--json', '--out', jsonOut, '--text-out', textOut, '--keep', '--quiet',
  ], { cwd: fix.repo, env, encoding: 'utf8', timeout: 20_000 })
  assert.equal(runRes.status, 0, runRes.stderr)
  const parsed = JSON.parse(runRes.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.cleanup.kept, true)
  assert.match(basename(parsed.cleanup.path), /^ic-k241-mutate-[A-Za-z0-9]{6}$/)
  assert.ok(existsSync(parsed.cleanup.path), '--keep preserves isolated temp root')
  assert.deepEqual(readTempRegistry(fix.tmp), [], '--keep drops temp-registry entry per #150')
  assert.equal(JSON.parse(readFileSync(jsonOut, 'utf8')).ok, true)
  assert.match(readFileSync(textOut, 'utf8'), /# Mutation Report: cli-test/)
  rmSync(parsed.cleanup.path, { recursive: true, force: true })

  // 3) SIGTERM while a hanging mutation runs -> kills child process group, cleans temp dir, exits 143.
  if (process.platform !== 'win32') {
    const hangManifestPath = join(fix.root, 'hang.json')
    const pidFile = join(fix.root, 'sigterm-child.pid')
    writeFileSync(hangManifestPath, JSON.stringify({
      schema: MANIFEST_SCHEMA,
      name: 'cli-sigterm',
      source: { mode: 'copy', symlinks: ['frontend/node_modules'] },
      test: { mode: 'node-test-files', files: ['test/core.test.mjs'], env: { FIX_HANG_PID_FILE: pidFile } },
      execution: { parallel: 1, timeoutMs: 30_000, killGraceMs: 200, baseline: { before: false, after: false } },
      mutations: [{ id: 'M_HANG', name: 'hang', file: 'src/guards.mjs', from: '  if (doneImmediately) return Promise.resolve(\'ok\')\n', to: '' }],
    }))
    const proc = spawn(process.execPath, [SCRIPT_BIN, hangManifestPath, '--repo', fix.repo, '--card', '241', '--quiet'], {
      cwd: fix.repo, env, stdio: 'ignore',
    })
    t.after(() => { try { proc.kill('SIGKILL') } catch {} })
    const exited = new Promise(r => proc.once('exit', code => r(code)))
    assert.ok(await waitUntil(() => existsSync(pidFile), 10_000), 'hanging mutation child started')
    const gpid = Number(readFileSync(pidFile, 'utf8').trim())
    proc.kill('SIGTERM')
    const code = await exited
    assert.equal(code, 143)
    assert.ok(await waitUntil(() => !isProcessAlive(gpid), 3000), 'grandchild terminated on SIGTERM')
    assert.deepEqual(readdirSync(fix.tmp).filter(n => !n.startsWith('infinite-code-temp-registry-')), [])
    assert.deepEqual(readTempRegistry(fix.tmp), [])
  }

  // 4) Repo tool & skill index wiring.
  if (process.platform !== 'win32') {
    assert.ok((statSync(TOOL_BIN).mode & 0o111) !== 0, '.agents/tools/mutate must be executable')
  }
  const { tools } = listAgentTools(REPO_ROOT)
  assert.ok(tools.some(item => item.name === 'mutate' && item.executable && item.description.length > 0), 'mutate indexed by listAgentTools')
  const { skills } = listWorktreeSkills(REPO_ROOT)
  assert.ok(skills.some(item => item.name === 'mutation-verify' && item.description.length > 0), 'mutation-verify indexed by listWorktreeSkills')
})

test('#241 buildSlices: balances auto slices and respects manifest slices unless filtered', () => {
  const m = validateManifest({
    schema: MANIFEST_SCHEMA,
    name: 'slice-test',
    test: { command: 'true' },
    execution: { parallel: 2, slices: [{ name: 'A', from: 1, to: 1 }, { name: 'B', from: 2, to: 3 }] },
    mutations: [
      { id: 'M1', name: '1', file: 'a.mjs', from: '1', to: '2' },
      { id: 'M2', name: '2', file: 'a.mjs', from: '1', to: '2' },
      { id: 'M3', name: '3', file: 'a.mjs', from: '1', to: '2' },
    ],
  }).manifest
  const def = buildSlices(m, m.mutations, { filtered: false })
  assert.deepEqual(def.map(s => [s.name, s.mutations.map(x => x.id)]), [['A', ['M1']], ['B', ['M2', 'M3']]])
  const auto = buildSlices(m, m.mutations, { parallelOverride: 3, filtered: false })
  assert.equal(auto.length, 3)
  assert.deepEqual(auto.map(s => s.mutations.map(x => x.id)), [['M1'], ['M2'], ['M3']])
})
