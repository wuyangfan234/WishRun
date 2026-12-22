// #317 test suites and test:profile.
// Guards: unit ∪ render == the default `npm test` file list with an empty intersection (no file lost or run twice),
// conservative classification of new / unreadable / missing files, clear --suite errors, unchanged argument pass-through,
// unchanged shared-Chromium owner + render-lock sweep for suite runs, and the per-file profile report.
// This file belongs to the unit suite: it never spells the render marker literally, it builds it from RENDER_SUITE_MARKER.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  REPO_ROOT, RENDER_SUITE_MARKER, TEST_SUITES, TestRunArgError, buildNodeTestArgs, classifyTestFile,
  collectDefaultTestFiles, collectSuiteTestFiles, extractSuiteArg, partitionTestFiles, planTestRun, runTestSuite,
} from '../scripts/run-tests.mjs'
import {
  PROFILE_REPORTER_URL, aggregateProfile, buildProfileRunArgs, defaultProfileOutPath, formatProfileTable, parseProfileArgs,
  runProfile,
} from '../scripts/test-profile.mjs'
import { profileLine } from '../scripts/test-profile-reporter.mjs'
import { readTempRegistry } from '../src/shared/temp-registry.mjs'
import { renderLockDir } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const SELF = 'test/k317-run-tests-suites.test.mjs'
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid

/** Every problem that makes {unit, render} not an exact partition of `all`: missing, duplicate or extra files. */
function partitionProblems(all, { unit, render }) {
  const problems = []
  const seen = new Map()
  for (const [suite, list] of [['unit', unit], ['render', render]]) {
    for (const file of list) seen.set(file, [...(seen.get(file) || []), suite])
  }
  for (const file of all) if (!seen.has(file)) problems.push(`missing ${file}`)
  const wanted = new Set(all)
  for (const [file, suites] of seen) {
    if (suites.length > 1) problems.push(`duplicate ${file} in ${suites.join('+')}`)
    if (!wanted.has(file)) problems.push(`extra ${file}`)
  }
  return problems
}

/** Child env for nested runners: no inherited test-runner / render-lock context from the outer `npm test`. */
function nestedEnv(extra = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k === 'NODE_TEST_CONTEXT' || k.startsWith('IC_RENDER_')) continue
    env[k] = v
  }
  return { ...env, ...extra }
}

function write(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), text)
}

/** Minimal repository root: test/ + test/contracts/ with one unit file and one render-marker file. */
function fakeRepo(t, prefix = 'ic-k317-repo-') {
  const root = makeTempRoot(prefix)
  t.after(() => removeTempRoot(root))
  write(root, 'test/a-unit.test.mjs', "import { test } from 'node:test'\ntest('a passes', () => {})\n")
  write(root, 'test/contracts/b-render.test.mjs', `import { test } from 'node:test'\n// calls ${RENDER_SUITE_MARKER}...) in a real render file\ntest('b passes', () => {})\n`)
  return root
}

// ── 1. Partition guard on the real repository ────────────────────────────────────────────────────────────────

test('#317 unit ∪ render is exactly the default npm test file list and the suites do not overlap', () => {
  const all = collectDefaultTestFiles()
  // 别让三套清单一起漏掉同一个文件或目录时仍然通过。
  const expected = ['test', 'test/contracts'].flatMap(dir =>
    readdirSync(join(REPO_ROOT, dir)).filter(name => name.endsWith('.test.mjs')).sort().map(name => `${dir}/${name}`))
  assert.deepEqual(all, expected)
  assert.equal(RENDER_SUITE_MARKER, 'renderTest' + '(')
  const unit = collectSuiteTestFiles('unit')
  const render = collectSuiteTestFiles('render')
  assert.deepEqual(partitionProblems(all, { unit, render }), [])
  assert.equal(unit.length + render.length, all.length)
  assert.ok(unit.length > 0 && render.length > 0, `both suites non-empty (unit ${unit.length}, render ${render.length})`)
  assert.deepEqual([...unit, ...render].sort(), [...all].sort())
  // Each suite keeps the default order, so a suite run is the full run minus the other suite.
  assert.deepEqual(unit, all.filter(f => unit.includes(f)))
  assert.deepEqual(render, all.filter(f => render.includes(f)))
  // Static rule, checked independently of classifyTestFile: render files contain the marker, unit files do not.
  for (const file of render) assert.ok(readFileSync(join(REPO_ROOT, file), 'utf8').includes(RENDER_SUITE_MARKER), `${file} has the marker`)
  for (const file of unit) assert.ok(!readFileSync(join(REPO_ROOT, file), 'utf8').includes(RENDER_SUITE_MARKER), `${file} has no marker`)
  assert.ok(unit.includes(SELF), 'this guard runs in the unit suite')
  // The argument lists npm run test:unit / test:render hand to node --test are those suites.
  assert.deepEqual(planTestRun(['--suite', 'unit']).nodeArgs, ['--test', ...unit])
  assert.deepEqual(planTestRun(['--suite', 'render']).nodeArgs, ['--test', ...render])
})

test('#317 npm test (no --suite, or --suite all) runs the unchanged full default list', () => {
  const all = collectDefaultTestFiles()
  assert.deepEqual(collectSuiteTestFiles('all'), all)
  assert.deepEqual(collectSuiteTestFiles(), all)
  assert.deepEqual(buildNodeTestArgs([]), ['--test', ...all])
  assert.deepEqual(buildNodeTestArgs(['--suite', 'all']), ['--test', ...all])
  assert.deepEqual(buildNodeTestArgs(['--suite=all']), ['--test', ...all])
  const plan = planTestRun([])
  assert.equal(plan.suite, 'all')
  assert.deepEqual(plan.files, all)
  assert.deepEqual(plan.excluded, [])

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs')
  assert.equal(pkg.scripts['test:unit'], 'node scripts/run-tests.mjs --suite unit')
  assert.equal(pkg.scripts['test:render'], 'node scripts/run-tests.mjs --suite render')
  assert.equal(pkg.scripts['test:profile'], 'node scripts/test-profile.mjs')
  for (const name of ['pretest', 'pretest:unit', 'pretest:render', 'pretest:profile']) {
    assert.equal(pkg.scripts[name], 'node scripts/ensure-web-dist.mjs --quiet', `${name} builds web/dist like npm test`)
  }
})

test('#317 the partition check itself goes red on a missing, duplicated or extra file', () => {
  const all = ['test/a.test.mjs', 'test/b.test.mjs', 'test/contracts/c.test.mjs']
  assert.deepEqual(partitionProblems(all, { unit: ['test/a.test.mjs'], render: ['test/b.test.mjs', 'test/contracts/c.test.mjs'] }), [])
  assert.deepEqual(partitionProblems(all, { unit: ['test/a.test.mjs'], render: ['test/b.test.mjs'] }), ['missing test/contracts/c.test.mjs'])
  assert.deepEqual(partitionProblems(all, { unit: ['test/a.test.mjs', 'test/b.test.mjs'], render: ['test/b.test.mjs', 'test/contracts/c.test.mjs'] }),
    ['duplicate test/b.test.mjs in unit+render'])
  assert.deepEqual(partitionProblems(all, { unit: ['test/a.test.mjs', 'test/x.test.mjs'], render: ['test/b.test.mjs', 'test/contracts/c.test.mjs'] }),
    ['extra test/x.test.mjs'])
})

// ── 2. Classification of new, unreadable and missing files ───────────────────────────────────────────────────

test('#317 classification is computed per run: new files land in exactly one suite, unreadable or missing ones count as render', t => {
  const root = fakeRepo(t)
  write(root, 'test/helper.mjs', `// ${RENDER_SUITE_MARKER} in a helper is not a test file\n`)
  mkdirSync(join(root, 'test/d-dir.test.mjs'))
  const all = collectDefaultTestFiles(root)
  assert.deepEqual(all, ['test/a-unit.test.mjs', 'test/d-dir.test.mjs', 'test/contracts/b-render.test.mjs'])
  assert.deepEqual(partitionTestFiles(all, root), {
    unit: ['test/a-unit.test.mjs'],
    render: ['test/d-dir.test.mjs', 'test/contracts/b-render.test.mjs'],
  })
  assert.equal(classifyTestFile('test/missing.test.mjs', root), 'render')
  assert.equal(classifyTestFile('test/d-dir.test.mjs', root), 'render')
  assert.equal(classifyTestFile('test/a-unit.test.mjs', root), 'unit')

  write(root, 'test/e-new.test.mjs', "import { test } from 'node:test'\ntest('e', () => {})\n")
  write(root, 'test/contracts/f-new.test.mjs', `// ${RENDER_SUITE_MARKER}\n`)
  const after = collectDefaultTestFiles(root)
  const suites = { unit: collectSuiteTestFiles('unit', root), render: collectSuiteTestFiles('render', root) }
  assert.deepEqual(partitionProblems(after, suites), [])
  assert.deepEqual(suites.unit, ['test/a-unit.test.mjs', 'test/e-new.test.mjs'])
  assert.deepEqual(suites.render, ['test/d-dir.test.mjs', 'test/contracts/b-render.test.mjs', 'test/contracts/f-new.test.mjs'])
})

// ── 3. --suite parsing and explicit files ────────────────────────────────────────────────────────────────────

test('#317 invalid --suite values fail with a clear TestRunArgError before anything runs', () => {
  const cases = [
    [['--suite', 'bogus'], /invalid --suite value "bogus": expected one of all, unit, render/],
    [['--suite=UNIT'], /invalid --suite value "UNIT"/],
    [['--suite='], /invalid --suite value ""/],
    [['--suite'], /missing value for --suite: expected one of all, unit, render/],
    [['--suite', 'unit', '--suite=render'], /--suite given more than once/],
  ]
  for (const [args, message] of cases) {
    assert.throws(() => planTestRun(args), err => err instanceof TestRunArgError && message.test(err.message), JSON.stringify(args))
  }
  assert.deepEqual(TEST_SUITES, ['all', 'unit', 'render'])
})

test('#317 CLI: an invalid --suite exits 2 with the message and starts no test run', () => {
  for (const script of ['scripts/run-tests.mjs', 'scripts/test-profile.mjs']) {
    const res = spawnSync(process.execPath, [script, '--suite', 'bogus'], { cwd: REPO_ROOT, env: nestedEnv(), encoding: 'utf8', timeout: 30_000 })
    assert.equal(res.status, 2, `${script}: ${res.stderr}`)
    assert.match(res.stderr, /invalid --suite value "bogus": expected one of all, unit, render/)
    assert.equal(res.stdout, '', `${script} ran nothing`)
  }
})

test('#317 --suite unit|render keeps only that suite of explicit files and refuses what it cannot classify', t => {
  const root = fakeRepo(t)
  const unitFile = 'test/a-unit.test.mjs'
  const renderFile = 'test/contracts/b-render.test.mjs'

  const unitPlan = planTestRun(['--suite', 'unit', '--test-name-pattern', 'x', unitFile, renderFile], root)
  assert.deepEqual(unitPlan.nodeArgs, ['--test', '--test-name-pattern', 'x', unitFile])
  assert.deepEqual(unitPlan.files, [unitFile])
  assert.deepEqual(unitPlan.excluded, [renderFile])

  const renderPlan = planTestRun(['--suite=render', `./${unitFile}`, `./${renderFile}`], root)
  assert.deepEqual(renderPlan.nodeArgs, ['--test', `./${renderFile}`], 'the argument is passed on as given')
  assert.deepEqual(renderPlan.files, [renderFile], 'files are reported repo-relative')

  const refuse = (args, message) => assert.throws(() => planTestRun(args, root),
    err => err instanceof TestRunArgError && message.test(err.message), JSON.stringify(args))
  refuse(['--suite', 'render', unitFile], /none of the given test files belong to --suite render/)
  refuse(['--suite', 'unit', 'test/missing.test.mjs'], /--suite unit cannot classify "test\/missing.test.mjs": not an existing test file/)
  refuse(['--suite', 'unit', 'test/*.test.mjs'], /cannot classify "test\/\*\.test\.mjs"/)
  refuse(['--suite', 'unit', 'test'], /cannot classify "test"/)
  refuse(['--suite', 'unit', '--', 'test/missing.test.mjs'], /cannot classify/)

  // --suite all passes explicit arguments, globs included, through unchanged (node --test expands them).
  assert.deepEqual(planTestRun(['test/*.test.mjs'], root).nodeArgs, ['--test', 'test/*.test.mjs'])
  assert.equal(planTestRun(['test/*.test.mjs'], root).files, null)
  assert.deepEqual(planTestRun(['--suite', 'all', unitFile, renderFile], root).files, [unitFile, renderFile])
})

test('#317 an empty suite cannot fall back to node --test auto-discovery', t => {
  const root = fakeRepo(t)
  for (const suite of ['render', 'unit']) {
    for (const file of collectDefaultTestFiles(root)) {
      write(root, file, suite === 'render' ? '// unit' : `// ${RENDER_SUITE_MARKER}`)
    }
    assert.deepEqual(collectSuiteTestFiles(suite, root), [])
    assert.throws(() => planTestRun(['--suite', suite], root),
      err => err instanceof TestRunArgError && err.message.includes(`no test files for --suite ${suite}`))
  }
})

test('#317 node --test arguments still pass through unchanged and --suite never reaches node', () => {
  const all = collectDefaultTestFiles()
  const unit = collectSuiteTestFiles('unit')
  const render = collectSuiteTestFiles('render')
  assert.deepEqual(buildNodeTestArgs(['--test-concurrency', '4', '--test-timeout=60000', '--test-name-pattern', '#317']),
    ['--test', '--test-concurrency', '4', '--test-timeout=60000', '--test-name-pattern', '#317', ...all])
  assert.deepEqual(buildNodeTestArgs(['--test-name-pattern', 'x', 'test/readme.test.mjs']), ['--test', '--test-name-pattern', 'x', 'test/readme.test.mjs'])
  assert.deepEqual(buildNodeTestArgs(['--', 'test/readme.test.mjs']), ['--test', '--', 'test/readme.test.mjs'])
  assert.deepEqual(buildNodeTestArgs(['--test-concurrency=4', '--suite', 'unit', '--test-timeout', '60000']),
    ['--test', '--test-concurrency=4', '--test-timeout', '60000', ...unit])
  assert.deepEqual(buildNodeTestArgs(['--suite=render', '--test-reporter', 'tap']), ['--test', '--test-reporter', 'tap', ...render])
  for (const args of [['--suite', 'unit'], ['--suite=render', '--test-concurrency=2']]) {
    assert.ok(!buildNodeTestArgs(args).some(a => a.startsWith('--suite')), JSON.stringify(args))
  }
  // A flag value that looks like --suite stays that flag's value; nothing after `--` is parsed.
  assert.deepEqual(extractSuiteArg(['--test-name-pattern', '--suite']), { suite: 'all', args: ['--test-name-pattern', '--suite'] })
  assert.deepEqual(extractSuiteArg(['--', '--suite', 'unit']), { suite: 'all', args: ['--', '--suite', 'unit'] })
})

// ── 4. Suite runs keep the shared-Chromium owner and lock cleanup of runTestSuite ─────────────────────────────

test('#317 a --suite run sets the shared-Chromium owner to the runner and sweeps dead render-lock metadata', async t => {
  const root = fakeRepo(t)
  const out = join(root, 'owner.txt')
  write(root, 'test/contracts/b-render.test.mjs', [
    "import { writeFileSync } from 'node:fs'",
    "import { test } from 'node:test'",
    `// ${RENDER_SUITE_MARKER} marker only`,
    "test('records owner', () => { writeFileSync(process.env.K317_OWNER_OUT, String(process.env.IC_RENDER_SHARED_OWNER_PID ?? '')) })",
    '',
  ].join('\n'))
  write(root, 'test/a-unit.test.mjs', [
    "import { writeFileSync } from 'node:fs'",
    "import { test } from 'node:test'",
    "test('unit must not run', () => { writeFileSync(process.env.K317_OWNER_OUT + '.unit', 'ran') })",
    '',
  ].join('\n'))
  const locks = makeTempRoot('ic-k317-locks-')
  t.after(() => removeTempRoot(locks))
  const lockDir = renderLockDir({ identity: 'k317-suite', root: locks })
  const prefix = basename(lockDir).replace(/[0-9a-f]{12}\.lock$/, '')
  const dead = deadPid()
  const deadMeta = join(locks, `${prefix}111111111111.lock.browser.json`)
  writeFileSync(deadMeta, `${JSON.stringify({ v: 1, brokerPid: dead, browserPid: dead, ownerPid: dead })}\n`)

  const code = await runTestSuite(['--suite', 'render'], {
    repoRoot: root, env: nestedEnv({ K317_OWNER_OUT: out }), stdio: 'ignore', lockDir,
  })
  assert.equal(code, 0)
  assert.equal(readFileSync(out, 'utf8'), String(process.pid), 'the runner process owns the shared Chromium scope')
  assert.equal(existsSync(`${out}.unit`), false, 'the unit file is not part of the render suite')
  assert.equal(existsSync(deadMeta), false, 'dead .browser.json swept on exit, as for npm test')

  await assert.rejects(runTestSuite(['--suite', 'nope'], { repoRoot: root, env: nestedEnv(), stdio: 'ignore', lockDir }), TestRunArgError)
})

// ── 5. test:profile ──────────────────────────────────────────────────────────────────────────────────────────

test('#317 profile reporter emits only file-level lines: file wrapper, per-file summary and run total', () => {
  const abs = join(REPO_ROOT, 'test/x.test.mjs')
  const wrapper = { type: 'test:complete', data: { nesting: 0, line: 1, column: 1, name: 'test/x.test.mjs', file: abs, details: { duration_ms: 12.5, passed: true } } }
  assert.deepEqual(profileLine(wrapper), { type: 'file', file: abs, name: 'test/x.test.mjs', durationMs: 12.5, passed: true })
  assert.deepEqual(profileLine({ ...wrapper, data: { ...wrapper.data, name: abs } })?.type, 'file', 'absolute names too')
  assert.equal(profileLine({ ...wrapper, data: { ...wrapper.data, name: 'a test at 1:1' } }), null)
  assert.equal(profileLine({ ...wrapper, data: { ...wrapper.data, nesting: 1 } }), null)
  assert.equal(profileLine({ ...wrapper, type: 'test:pass' }), null)
  const counts = { tests: 3, passed: 2, failed: 1, skipped: 0, todo: 0, cancelled: 0 }
  assert.deepEqual(profileLine({ type: 'test:summary', data: { file: abs, counts, duration_ms: 9, success: false } }),
    { type: 'summary', file: abs, counts, durationMs: 9, success: false })
  assert.deepEqual(profileLine({ type: 'test:summary', data: { counts, duration_ms: 20, success: false } }),
    { type: 'total', counts, durationMs: 20, success: false })
})

test('#317 aggregateProfile sorts files slowest first, counts crashed files like node --test and lists unreported files', () => {
  const line = obj => JSON.stringify(obj)
  const abs = rel => join(REPO_ROOT, rel)
  const text = [
    line({ type: 'file', file: abs('test/fast.test.mjs'), name: 'test/fast.test.mjs', durationMs: 120.04, passed: true }),
    line({ type: 'summary', file: abs('test/fast.test.mjs'), counts: { tests: 3, passed: 2, failed: 0, skipped: 1, todo: 0, cancelled: 0 }, success: true }),
    'not json',
    line({ type: 'file', file: abs('test/crash.test.mjs'), name: 'test/crash.test.mjs', durationMs: 30, passed: false }),
    line({ type: 'summary', file: abs('test/slow.test.mjs'), counts: { tests: 2, passed: 1, failed: 1, skipped: 0, todo: 1, cancelled: 0 }, success: false }),
    line({ type: 'file', file: abs('test/slow.test.mjs'), name: 'test/slow.test.mjs', durationMs: 4500, passed: false }),
    line({ type: 'file', file: '/elsewhere/outside.test.mjs', name: '/elsewhere/outside.test.mjs', durationMs: 5, passed: true }),
    line({ type: 'total', counts: { tests: 7, passed: 4, failed: 2, skipped: 1, todo: 1, cancelled: 0 }, durationMs: 4600.4, success: false }),
  ].join('\n')
  const suiteOf = { 'test/slow.test.mjs': 'render' }
  const agg = aggregateProfile(text, {
    selectedFiles: ['test/fast.test.mjs', 'test/slow.test.mjs', 'test/crash.test.mjs', 'test/silent.test.mjs'],
    classify: file => suiteOf[file] || 'unit',
  })
  assert.deepEqual(agg.files.map(f => [f.file, f.durationMs, f.status, f.suite]), [
    ['test/slow.test.mjs', 4500, 'fail', 'render'],
    ['test/fast.test.mjs', 120, 'pass', 'unit'],
    ['test/crash.test.mjs', 30, 'fail', 'unit'],
    ['/elsewhere/outside.test.mjs', 5, 'pass', 'unit'],
  ])
  const crash = agg.files.find(f => f.file === 'test/crash.test.mjs')
  assert.deepEqual([crash.tests, crash.fail, crash.summary], [1, 1, false])
  assert.deepEqual(agg.totals, { files: 4, failedFiles: 2, fileMsSum: 4655, tests: 6, pass: 3, fail: 2, skipped: 1, todo: 1, cancelled: 0 })
  assert.deepEqual(agg.suites, { render: { files: 1, tests: 2, fileMsSum: 4500 }, unit: { files: 3, tests: 4, fileMsSum: 155 } })
  assert.deepEqual(agg.unreported, ['test/silent.test.mjs'])
  assert.deepEqual(agg.nodeTotals, { tests: 7, pass: 4, fail: 2, skipped: 1, todo: 1, cancelled: 0, durationMs: 4600 })

  const table = formatProfileTable({ suite: 'all', exitCode: 1, wallMs: 4700, ...agg }, { top: 2, outPath: '/tmp/p.json' })
  assert.match(table, /suite=all exit=1 wall=4\.70s files=4 tests=6 pass=3 fail=2 skipped=1 todo=1 cancelled=0 failedFiles=2/)
  assert.match(table, /top 2 of 4 files/)
  const rows = table.split('\n').filter(l => /^\s+\d+\s/.test(l))
  assert.equal(rows.length, 2)
  assert.match(rows[0], /^\s+1\s+4\.50\s+render\s+2\s+1\s+1\s+0\s+1\s+0\s+test\/slow\.test\.mjs {2}\[FAIL\]$/)
  assert.match(rows[1], /^\s+2\s+0\.12\s+unit\s+3\s+2\s+0\s+1\s+0\s+0\s+test\/fast\.test\.mjs$/)
  assert.match(table, /WARNING 1 selected file\(s\) reported nothing: test\/silent\.test\.mjs/)
  assert.match(table, /JSON report: \/tmp\/p\.json/)
})

test('#317 profile arguments: --out/--top are profile-only, reporters pair with destinations', () => {
  assert.deepEqual(parseProfileArgs(['--top', '5', '--out=x.json', '--suite', 'unit', '--test-name-pattern', '--top', 'test/a.test.mjs']),
    { out: 'x.json', top: 5, help: false, rest: ['--suite', 'unit', '--test-name-pattern', '--top', 'test/a.test.mjs'] })
  assert.deepEqual(parseProfileArgs([]), { out: '', top: 20, help: false, rest: [] })
  assert.deepEqual(parseProfileArgs(['--', '--top', '3']).rest, ['--', '--top', '3'])
  for (const bad of [['--top', '0'], ['--top=abc'], ['--top'], ['--out'], ['--out='], ['--out', '--suite', 'unit']]) {
    assert.throws(() => parseProfileArgs(bad), TestRunArgError, JSON.stringify(bad))
  }

  assert.match(PROFILE_REPORTER_URL, /^file:.*\/scripts\/test-profile-reporter\.mjs$/)
  const own = [`--test-reporter=${PROFILE_REPORTER_URL}`, '--test-reporter-destination=/tmp/e.jsonl']
  assert.deepEqual(buildProfileRunArgs([], '/tmp/e.jsonl'), [...own, '--test-reporter=dot', '--test-reporter-destination=stdout'])
  assert.deepEqual(buildProfileRunArgs(['--test-reporter', 'tap', 'test/a.test.mjs'], '/tmp/e.jsonl'),
    [...own, '--test-reporter-destination=stdout', '--test-reporter', 'tap', 'test/a.test.mjs'])
  assert.deepEqual(buildProfileRunArgs(['--test-reporter=tap', '--test-reporter-destination=/tmp/t.tap'], '/tmp/e.jsonl'),
    [...own, '--test-reporter=tap', '--test-reporter-destination=/tmp/t.tap'])
  assert.throws(() => buildProfileRunArgs(['--test-reporter=tap', '--test-reporter=spec', '--test-reporter-destination=/tmp/t'], '/tmp/e.jsonl'),
    err => err instanceof TestRunArgError && /2 --test-reporter but 1 --test-reporter-destination/.test(err.message))
})

test('#317 profile counts file results reported by Node after filtering or a nonzero exit', async t => {
  const root = fakeRepo(t)
  const out = join(root, 'profile.json')
  const filtered = 'test/a-unit.test.mjs'
  const nonzero = 'test/nonzero.test.mjs'
  write(root, nonzero, "import { test } from 'node:test'\ntest('keep', () => { process.exitCode = 1 })\n")
  const code = await runProfile(['--suite=unit', '--out', out, '--test-name-pattern', 'keep',
    '--test-concurrency', '2', '--test-timeout', '30000', `./${filtered}`, nonzero], {
    repoRoot: root, tempBase: root, env: nestedEnv({ IC_RENDER_SHARED_OWNER_PID: String(process.pid) }),
    stdio: 'ignore', stdout: { write() {} },
  })
  assert.equal(code, 1)
  const { files, totals, nodeTotals, unreported } = JSON.parse(readFileSync(out, 'utf8'))
  assert.deepEqual(unreported, [])
  assert.deepEqual(files.map(f => f.file).sort(), [filtered, nonzero])
  for (const key of ['tests', 'pass', 'fail', 'skipped', 'todo', 'cancelled']) {
    assert.equal(totals[key], nodeTotals[key], key)
  }
  assert.equal(files.find(f => f.file === nonzero).fail, 1)
  assert.equal(totals.failedFiles, 1)
})

test('#317 runProfile writes a per-file JSON report from a real node --test run and leaves no temp behind', async t => {
  const root = fakeRepo(t)
  write(root, 'test/a-unit.test.mjs', [
    "import { test } from 'node:test'",
    "test('a1', () => {})",
    "test('a2', () => {})",
    "test('a3', { skip: 'k317 fixture' }, () => {})",
    '',
  ].join('\n'))
  write(root, 'test/contracts/c-fail.test.mjs', "import { test } from 'node:test'\ntest('c fails', () => { throw new Error('k317 expected failure') })\n")
  const tempBase = makeTempRoot('ic-k317-profile-')
  t.after(() => removeTempRoot(tempBase))
  // Non-owner mode: the fixture run never touches the real worktree's shared-Chromium scope.
  const env = nestedEnv({ IC_RENDER_SHARED_OWNER_PID: String(process.pid) })
  let printed = ''
  const stdout = { write: chunk => { printed += chunk; return true } }
  const out = join(tempBase, 'reports', 'all.json')

  const code = await runProfile(['--top', '2', '--out', out], { repoRoot: root, env, stdio: 'ignore', stdout, tempBase })
  assert.equal(code, 1, 'exit code of the test run (one failing file)')
  const report = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(report.schema, 'wishrun-test-profile@1')
  assert.equal(report.suite, 'all')
  assert.equal(report.exitCode, 1)
  assert.ok(report.wallMs > 0)
  const byFile = Object.fromEntries(report.files.map(f => [f.file, f]))
  assert.deepEqual(Object.keys(byFile).sort(), ['test/a-unit.test.mjs', 'test/contracts/b-render.test.mjs', 'test/contracts/c-fail.test.mjs'])
  assert.deepEqual(['status', 'suite', 'tests', 'pass', 'fail', 'skipped'].map(k => byFile['test/a-unit.test.mjs'][k]), ['pass', 'unit', 3, 2, 0, 1])
  assert.deepEqual(['status', 'suite', 'tests', 'pass'].map(k => byFile['test/contracts/b-render.test.mjs'][k]), ['pass', 'render', 1, 1])
  assert.deepEqual(['status', 'suite', 'tests', 'fail'].map(k => byFile['test/contracts/c-fail.test.mjs'][k]), ['fail', 'unit', 1, 1])
  for (const f of report.files) assert.ok(f.durationMs > 0 && f.summary === true, f.file)
  assert.deepEqual(report.files.map(f => f.durationMs), report.files.map(f => f.durationMs).sort((a, b) => b - a))
  assert.deepEqual([report.totals.files, report.totals.tests, report.totals.pass, report.totals.fail, report.totals.skipped, report.totals.failedFiles],
    [3, 5, 3, 1, 1, 1])
  assert.deepEqual(report.unreported, [])
  assert.equal(report.nodeTotals.tests, 5)
  assert.match(printed, /\[test-profile\] suite=all exit=1 .* files=3 tests=5 pass=3 fail=1 skipped=1/)
  assert.match(printed, /top 2 of 3 files/)
  assert.ok(printed.includes(`JSON report: ${out}`))

  // --suite render, default output location (under the OS temp dir, never the repository).
  printed = ''
  const code2 = await runProfile(['--suite', 'render'], { repoRoot: root, env, stdio: 'ignore', stdout, tempBase })
  assert.equal(code2, 0)
  const defaultOut = defaultProfileOutPath(root, tempBase)
  const report2 = JSON.parse(readFileSync(defaultOut, 'utf8'))
  assert.equal(report2.suite, 'render')
  assert.deepEqual(report2.files.map(f => f.file), ['test/contracts/b-render.test.mjs'])
  assert.ok(printed.includes(`JSON report: ${defaultOut}`))
  assert.ok(!readdirSync(root).includes('wishrun-test-profile'), 'nothing written into the repository root')

  // The working dir for the reporter's JSON lines is removed and unregistered after each run.
  assert.deepEqual(readdirSync(tempBase).filter(n => n.startsWith('ic-test-profile-')), [])
  assert.deepEqual(readTempRegistry(tempBase).filter(e => basename(e.entry?.path || '').startsWith('ic-test-profile-')), [])
})
