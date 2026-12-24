// @tier integration @area ops
// #391 What the end of a failed run says: every failure under the file it belongs to, a crashed process only where one
// crashed, and the reason of each failure as the last output, which is all a gate keeps.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import profileReporter from '../scripts/test-profile-reporter.mjs'
import { RENDER_MARKER } from '../scripts/test-tiers.mjs'
import { detailLines, problemLines, readTrack, trackProblems } from '../scripts/test-tracks.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const url = path => JSON.stringify(new URL(path, import.meta.url).href)
const TEST = "import { test } from 'node:test'\n"
const GATE_TAIL = 3000

/** Runs the files as the test files of a repository of their own. `said` has the runner's lines on stdout. */
function run(t, files, args = []) {
  const { root } = tempDir(t, 'ic-k391-run-')
  for (const dir of ['test/contracts', 'test/helpers']) mkdirSync(join(root, dir), { recursive: true })
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text)
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && !key.startsWith('IC_')))
  const code = `import { runTestSuite } from ${url('../scripts/run-tests.mjs')}
process.exitCode = await runTestSuite(process.argv.slice(2), { repoRoot: process.argv[1] })`
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code, root, ...args], {
    // Locks of its own: a render test in here must not queue behind those of the running gate.
    cwd: root, env: { ...clean, IC_RENDER_GLOBAL_DIR: root, IC_RENDER_LOCK_KEY: root }, encoding: 'utf8', timeout: 60_000,
  })
  const said = stdout.trimEnd().split('\n').filter(line => line.startsWith('[run-tests] ')).map(line => line.slice(12))
  return { status, stdout, said, output: `${stdout}\n${stderr}` }
}

test('#391 a failure inside a render test belongs to the test file that registered it, not to the helper and not to a crash', t => {
  const { status, stdout, said, output } = run(t, {
    'test/page.test.mjs': `// @tier render
import assert from 'node:assert/strict'
import { renderTest, waitFor } from ${url('./helpers/real-render.mjs')}
${RENDER_MARKER}'heading is right', {}, async () => {
  assert.equal('Wish', 'Run')
})
const both = name => ${RENDER_MARKER}name, {}, async (_, t) => {
  await t.test('inner', () => waitFor(() => false, 50, 'menu closed'))
})
both('menu closes')
`,
  }, ['--test-reporter=tap'])
  assert.equal(status, 1, output)
  assert.deepEqual(said.filter(line => line.startsWith('失败 ')), [
    '失败 test/page.test.mjs：heading is right',
    '失败 test/page.test.mjs：inner',
  ], output)
  assert.doesNotMatch(output, /测试进程异常退出|失败 test\/helpers/)
  // Also in the report of Node itself, down to the column.
  assert.match(stdout, /location: '.*\/test\/page\.test\.mjs:4:1'/)
  assert.match(stdout, /location: '.*\/test\/page\.test\.mjs:7:22'/)
})

test('#391 a process that ends before its tests do is reported as such, also after an ordinary failure', t => {
  const { status, said, output } = run(t, {
    'test/exits.test.mjs': `// @tier integration\n${TEST}test('ok', () => {})\ntest('exits', () => { process.exit(1) })\n`,
    'test/killed.test.mjs': `// @tier integration\n${TEST}test('killed', () => { process.kill(process.pid, 'SIGKILL') })\n`,
    'test/both.test.mjs': `// @tier integration\n${TEST}test('breaks', () => { throw new Error('first') })
test('killed', async () => { await new Promise(done => setTimeout(done, 50)); process.kill(process.pid, 'SIGKILL') })\n`,
    'test/import.test.mjs': "// @tier integration\nimport './nowhere.mjs'\n",
    'test/late.test.mjs': `// @tier integration\n${TEST}test('ok', () => {})\nprocess.on('exit', () => { process.exitCode = 3 })\n`,
    'test/helpers/register.mjs': `${TEST}export const check = name => test(name, () => { throw new Error('from a helper') })\n`,
    'test/shared.test.mjs': "// @tier integration\nimport { check } from './helpers/register.mjs'\ncheck('shared check')\n",
    'test/fine.test.mjs': `// @tier integration\n${TEST}test('ok', () => {})\n`,
  }, process.platform === 'win32' ? ['test/exits.test.mjs', 'test/late.test.mjs'] : [])
  assert.equal(status, 1, output)
  const failed = said.filter(line => line.startsWith('失败 ')).map(line => line.slice(3))
  const about = file => failed.filter(line => line.startsWith(`test/${file}`)).map(line => line.split('：').slice(1).join('：'))
  assert.deepEqual(about('exits'), ['测试进程异常退出（退出码 1）'], output)
  assert.deepEqual(about('late'), ['用例都已通过，但测试进程没有正常结束（退出码 3）'])
  if (process.platform === 'win32') return
  assert.deepEqual(about('killed'), ['测试进程异常退出（信号 SIGKILL）'])
  assert.deepEqual(about('both'), ['breaks', '测试进程异常退出（信号 SIGKILL）'], 'the rest of the file did not run')
  assert.deepEqual(about('import'), ['测试进程异常退出（退出码 1）'])
  // A test that some other helper registers is still found, without calling its file a crash.
  assert.deepEqual(about('helpers/register.mjs'), ['shared check'])
  assert.deepEqual(about('shared'), ['1 条失败用例登记在 test/helpers/register.mjs 名下'])
  assert.deepEqual(about('fine'), [])
  // What only stderr said about a crash is in the details.
  assert.match(said.find(line => line.includes('test/import.test.mjs :: ')), /退出码 1） \| Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module/)
})

test('#391 the last output of a failed run is the reason of the failure, however much was printed since', t => {
  const { status, stdout, said, output } = run(t, {
    'test/a.test.mjs': `// @tier integration\nimport { eventually } from './helpers/wait.mjs'\n${TEST}test('early failure', async () => {\n  await eventually('slot 1')\n})\n`,
    'test/helpers/wait.mjs': "export async function eventually(what) {\n  await null\n  throw new Error('timed out after 25000ms\\n  waiting for ' + what)\n}\n",
    'test/b.test.mjs': `// @tier integration\n${TEST}for (let i = 0; i < 300; i++) test('passes ' + i, () => {})\n`,
  }, ['--test-reporter=tap'])
  assert.equal(status, 1, output)
  assert.ok(stdout.lastIndexOf('not ok') < stdout.length - GATE_TAIL, 'the report of the failure itself is out of reach')
  assert.deepEqual(stdout.slice(-GATE_TAIL).trimEnd().split('\n').slice(-2), [
    '[run-tests] 失败详情（1 条）：',
    '[run-tests]   test/a.test.mjs:5:3 :: early failure | timed out after 25000ms waiting for slot 1 | 经由 test/helpers/wait.mjs:3:9',
  ])
  assert.match(said.at(-3), /^共 2 个文件.*301 项测试，失败 1，/)

  // A file outside the repository, passed through a link.
  const { root: elsewhere } = tempDir(t, 'ic-k391-elsewhere-')
  mkdirSync(join(elsewhere, 'real'))
  writeFileSync(join(elsewhere, 'real/out.test.mjs'), `// @tier integration\n${TEST}test('breaks', () => { throw new Error('out there') })\n`)
  symlinkSync(join(elsewhere, 'real'), join(elsewhere, 'link'), 'junction')
  const linked = run(t, {}, [join(elsewhere, 'link/out.test.mjs')])
  const path = realpathSync(join(elsewhere, 'real/out.test.mjs'))
  assert.deepEqual(linked.said.filter(line => line.startsWith('失败 ')), [`失败 ${path}：breaks`], linked.output)

  const passed = run(t, { 'test/b.test.mjs': `// @tier integration\n${TEST}test('ok', () => {})\n` })
  assert.equal(passed.status, 0, passed.output)
  assert.match(passed.said.at(-1), /^共 1 个文件.*失败 0/)
  assert.doesNotMatch(passed.output, /失败详情/)
})

test('#391 the details fit into what a gate keeps: long messages are cut, lines get shorter as failures get more', () => {
  const failure = i => ({
    file: 'test/some-rather-long-name-render.test.mjs', what: `case ${i} ${'n'.repeat(300)}`, message: `reason ${i}\n${'m'.repeat(5000)}`,
    at: 'test/some-rather-long-name-render.test.mjs:1200:3',
    frames: ['test/helpers/deterministic.mjs:58:9', 'test/helpers/k253-slots-probe.mjs:413:3', 'test/some-rather-long-name-render.test.mjs:1234:5'],
  })
  const many = Array.from({ length: 45 }, (_, i) => failure(i))
  for (const count of [1, 2, 7, 20, 45]) {
    const [heading, ...lines] = detailLines(many.slice(0, count))
    assert.equal(heading, count > 20 ? '失败详情（45 条，列出前 20 条）：' : `失败详情（${count} 条）：`)
    assert.equal(lines.length, Math.min(count, 20))
    lines.forEach((line, i) => assert.match(line, new RegExp(`^  test/some-rather-long-name-render\\.test\\.mjs:1234:5 :: case ${i} n+… \\| reason ${i} m+…`)))
    const printed = [heading, ...lines].map(line => `[run-tests] ${line}\n`).join('').length
    assert.ok(printed < GATE_TAIL - 200, `${count} failures take ${printed} characters`)
  }
  assert.match(detailLines(many.slice(0, 1))[1], / \| 经由 test\/helpers\/k253-slots-probe\.mjs:413:3 → test\/helpers\/deterministic\.mjs:58:9$/)
  // An error without a line of the test file, such as a lock timeout: where the test was registered has to do.
  assert.match(detailLines([{ ...failure(0), frames: [] }])[1], /^ {2}test\/some-rather-long-name-render\.test\.mjs:1200:3 :: /)
  assert.deepEqual(detailLines([]), [])
  assert.deepEqual(detailLines([{ file: 'test/x.test.mjs', what: '没有运行结果' }]), ['失败详情（1 条）：', '  test/x.test.mjs :: 没有运行结果'])
})

test('#391 events: what was thrown, where from, and the stderr of a file that broke without a failed test', async t => {
  const { root } = tempDir(t, 'ic-k391-events-')
  const file = join(root, 'test/a b.test.mjs')
  const crashed = join(root, 'test/crashed.test.mjs')
  const stack = `Error: gone\n    at helper (${new URL('file:///repo/x%20y.mjs').href}:4:2)\n    at async Promise.all (index 1)\n    at async Test.run (node:internal/test_runner/test:1054:7)\n    at ${file}:9:1`
  const fail = cause => ({ type: 'test:fail', data: { nesting: 0, line: 3, column: 1, name: 'case', file, details: { error: { message: 'wrapped', failureType: 'testCodeFailure', cause } } } })
  const ended = (path, error) => ({ type: 'test:complete', data: { nesting: 0, line: 1, column: 1, name: path, file: path, details: { duration_ms: 1, passed: !error, error } } })
  const events = [
    fail({ message: 'gone', stack }), fail('just text'), fail({ message: '', name: 'AggregateError' }), fail({ code: 7 }),
    { type: 'test:stderr', data: { file, message: 'noise\n' } },
    { type: 'test:summary', data: { file, counts: { tests: 4, failed: 4, cancelled: 0 }, success: false } },
    ended(file, { exitCode: 1, signal: null, message: 'test failed' }),
    ended(crashed, { exitCode: null, signal: 'SIGABRT', message: 'test failed' }),
    // Node hands on the stderr of a file that had to wait for its turn after the result.
    { type: 'test:stderr', data: { file: crashed, message: 'TypeError: no such display\n' } },
    { type: 'test:stderr', data: { file: crashed, message: '    at x (/y.mjs:1:1)\n' } },
  ]
  let text = ''
  for await (const line of profileReporter(events)) text += line
  const lines = text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.filter(({ type }) => type === 'fail').map(({ message, frames }) => [message, frames]), [
    ['gone', ['/repo/x y.mjs:4:2', `${file}:9:1`]], ['just text', []], ['AggregateError', []], ['{ code: 7 }', []],
  ])
  assert.deepEqual(lines.filter(({ type }) => type === 'stderr'), [
    { type: 'stderr', file: crashed, text: 'TypeError: no such display\n    at x (/y.mjs:1:1)\n' },
  ])

  const path = join(root, 'events.jsonl')
  writeFileSync(path, text)
  const files = ['test/a b.test.mjs', 'test/crashed.test.mjs', 'test/silent.test.mjs']
  const done = { track: { tier: 'integration', files }, exit: { code: 1, signal: null }, seen: readTrack(path, { files, roots: [root] }) }
  assert.deepEqual(problemLines(done), [
    ...Array(4).fill('失败 test/a b.test.mjs：case'), '失败 test/crashed.test.mjs：测试进程异常退出（信号 SIGABRT）', '失败 test/silent.test.mjs：没有运行结果',
  ])
  assert.deepEqual(problemLines({ ...done, exit: { code: 0, signal: null } }), [])
})

test('#395 events: the stderr of a broken file is found however Node spells the path', async t => {
  const { root } = tempDir(t, 'ic-k395-spelling-')
  const real = join(realpathSync(root), 'real')
  const link = join(root, 'link')
  mkdirSync(real)
  symlinkSync(real, link, 'junction')
  const names = ['a.test.mjs', 'b.test.mjs', 'c.test.mjs']
  for (const name of names) writeFileSync(join(real, name), '')
  const said = (file, message) => ({ type: 'test:stderr', data: { file, message } })
  const ended = file => ({ type: 'test:complete', data: { nesting: 0, line: 1, column: 1, name: file, file, details: { duration_ms: 1, passed: false, error: { exitCode: 1, signal: null, message: 'test failed' } } } })
  const events = [
    // Through a link first, then relative to the working directory: one file, one text.
    said(join(link, 'a.test.mjs'), 'noise\n'), said(relative(process.cwd(), join(real, 'a.test.mjs')), 'Error: a is broken\n'), ended(join(real, 'a.test.mjs')),
    // The other way round.
    ended(join(link, 'b.test.mjs')), said(join(real, 'b.test.mjs'), 'Error: b is broken\n'),
    // A failed test says why. Its summary is spelled differently, too.
    said(join(link, 'c.test.mjs'), 'noise\n'), ended(join(real, 'c.test.mjs')),
    { type: 'test:summary', data: { file: join(link, 'c.test.mjs'), counts: { tests: 1, failed: 1, cancelled: 0 }, success: false } },
  ]
  let text = ''
  for await (const line of profileReporter(events)) text += line
  assert.deepEqual(text.trim().split('\n').map(line => JSON.parse(line)).filter(({ type }) => type === 'stderr'), [
    { type: 'stderr', file: join(real, 'a.test.mjs'), text: 'noise\nError: a is broken\n' },
    { type: 'stderr', file: join(link, 'b.test.mjs'), text: 'Error: b is broken\n' },
  ])
  // Under the same path as the result of the file, so that the reader puts the two together.
  const path = join(root, 'events.jsonl')
  writeFileSync(path, text)
  const seen = readTrack(path, { files: names.slice(0, 2).map(name => join(link, name)), roots: [join(root, 'repo')] })
  assert.deepEqual(trackProblems({ exit: { code: 1 }, seen }).slice(0, 2), names.slice(0, 2).map(name => (
    { file: join(real, name), what: '测试进程异常退出（退出码 1）', message: `Error: ${name[0]} is broken` }
  )))
})
