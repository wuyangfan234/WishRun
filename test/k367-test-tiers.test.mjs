// @tier integration @area ops
// #367 三轨分类、冒烟层与分轨运行。
// 分类写在每个测试文件的第一行。这里核对全仓的声明，漏写或写错时直接说明该改成什么。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { AREAS, FILE_AREAS, HUB_CONTRACTS, HUBS, NAME_AREAS } from '../scripts/test-areas.mjs'
import {
  REPO_ROOT, classifyTestFile, collectDefaultTestFiles, collectSuiteTestFiles, isFullRun, planTestRun,
} from '../scripts/run-tests.mjs'
import { RENDER_MARKER, SMOKE_TESTS, TIERS, auditTiers, parseTierMarker, tierOfSource } from '../scripts/test-tiers.mjs'
import { fullRunRenderSlots, planTracks, trackConcurrency } from '../scripts/test-tracks.mjs'
import { isInstalledBrowser } from './helpers/tier-guard.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const RUNNER = new URL('../scripts/run-tests.mjs', import.meta.url).href
const TEST = "import { test } from 'node:test'\n"

function fakeRepo(t, files) {
  const { root } = tempDir(t, 'ic-k367-tiers-')
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  mkdirSync(join(root, 'test/contracts'), { recursive: true })
  return root
}

function run(root, { args = [], env = {} } = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && !key.startsWith('IC_')))
  const code = `import { runTestSuite } from ${JSON.stringify(RUNNER)}
process.exitCode = await runTestSuite(process.argv.slice(2), { repoRoot: process.argv[1] })`
  return spawnSync(process.execPath, ['--input-type=module', '-e', code, root, ...args], {
    cwd: root, env: { ...clean, IC_RENDER_GLOBAL_DIR: root, ...env }, encoding: 'utf8', timeout: 60_000,
  })
}

test('#367 每个测试文件的第一行都声明了正确的分轨，触及枢纽的都写明了子系统', () => {
  const problems = auditTiers(REPO_ROOT, collectDefaultTestFiles())
  assert.deepEqual(problems, [], `\n${problems.join('\n')}\n`)
})

test('#367 漏写、写错或与源码矛盾的分轨声明都会被点名，并给出应写的内容', t => {
  const render = `${RENDER_MARKER}'x', {}, () => {})\n`
  const files = {
    'src/core/orchestrator.mjs': 'export {}',
    'src/core/kernel-user.mjs': "import './orchestrator.mjs'",
    'test/helpers/real-render.mjs': 'export {}',
    'test/good.test.mjs': `// @tier unit\n${TEST}`,
    'test/good-render.test.mjs': `// @tier render @area cards\nimport './helpers/real-render.mjs'\n${render}`,
    'test/none.test.mjs': TEST,
    'test/none-render.test.mjs': `import './helpers/real-render.mjs'\n${render}`,
    'test/late.test.mjs': `\n// @tier unit\n${TEST}`,
    'test/typo.test.mjs': `// @tier units\n${TEST}`,
    'test/area.test.mjs': `// @tier unit @area mergers\n${TEST}`,
    'test/hidden-render.test.mjs': `// @tier integration @area cards\nimport './helpers/real-render.mjs'\n${render}`,
    'test/kernel.test.mjs': `// @tier unit\nimport '../src/core/kernel-user.mjs'\n`,
    'test/spawns.test.mjs': "// @tier unit\nimport { spawn } from 'node:child_process'\n",
    'test/listens.test.mjs': '// @tier unit\nserver.listen(0)\n',
    'test/not-render.test.mjs': `// @tier render\n${TEST}`,
    'test/no-area.test.mjs': "// @tier integration\nimport '../src/core/kernel-user.mjs'\n",
  }
  const root = fakeRepo(t, files)
  const problems = auditTiers(root, collectDefaultTestFiles(root))
  const about = name => problems.filter(text => text.startsWith(`test/${name}.test.mjs: `)).join('\n')
  for (const name of ['good', 'good-render']) assert.equal(about(name), '', name)
  assert.match(about('none'), /no tier\. First line must be "\/\/ @tier unit\|integration @area/)
  assert.match(about('none-render'), /First line must be "\/\/ @tier render @area/)
  assert.match(about('late'), /no tier/, 'only the first line counts')
  assert.match(about('typo'), /unknown tier units/)
  assert.match(about('area'), /unknown area mergers/)
  assert.match(about('hidden-render'), /its tier is render/)
  assert.match(about('kernel'), /imports src\/core\/orchestrator\.mjs, so its tier is integration/)
  assert.match(about('spawns'), /starts child processes/)
  assert.match(about('listens'), /listens on a port/)
  assert.match(about('not-render'), /its tier is not render/)
  assert.match(about('no-area'), /reaches src\/core\/orchestrator\.mjs: name the subsystems/)
})

test('#367 没有有效声明的文件照样会跑，按源码归入更宽的一轨，不会混进单元轨', () => {
  assert.equal(tierOfSource(TEST), 'integration')
  assert.equal(tierOfSource(`// @tier units\n${TEST}`), 'integration')
  assert.equal(tierOfSource(`// @tier unit\n${TEST}`), 'unit')
  for (const line of ['', '// @tier unit\n', '// @tier integration\n']) assert.equal(tierOfSource(`${line}${RENDER_MARKER}`), 'render')
  assert.deepEqual(parseTierMarker('// @tier render @area cards merge\nx'), { tier: 'render', areas: ['cards', 'merge'] })
  // 不调用 renderTest 也真的启动 Chromium。
  assert.equal(classifyTestFile('test/k253-render-slots.test.mjs'), 'render')
  assert.equal(classifyTestFile('test/k365-merge-queue.test.mjs'), 'integration')
})

test('#367 运行时守卫：单元测试起进程或监听端口、非渲染测试启动真浏览器都判失败，吞掉异常也不行', t => {
  const caught = body => `test('caught', () => { try { ${body} } catch {} })\n`
  const root = fakeRepo(t, {
    'test/ok.test.mjs': `// @tier integration\nimport { spawnSync } from 'node:child_process'\n${TEST}test('ok', () => { if (spawnSync(process.execPath, ['-e', '']).status) throw Error('x') })\n`,
    'test/spawn.test.mjs': `// @tier unit\nimport { spawnSync } from 'node:child_process'\n${TEST}${caught("spawnSync('ls')")}`,
    'test/listen.test.mjs': `// @tier unit\nimport { createServer } from 'node:http'\n${TEST}${caught('createServer().listen(0)')}`,
    'test/browser.test.mjs': `// @tier integration\nimport { spawnSync } from 'node:child_process'\n${TEST}${caught("spawnSync('/nowhere/Google Chrome', ['--version'])")}`,
  })
  const { status, stdout } = run(root)
  assert.equal(status, 1, stdout)
  for (const name of ['spawn', 'listen', 'browser']) assert.match(stdout, new RegExp(`失败 test/${name}\\.test\\.mjs：`), stdout)
  assert.doesNotMatch(stdout, /失败 test\/ok/)
  assert.match(stdout, /spawn\.test\.mjs declares tier unit but starts a child process \(spawnSync ls\)\. Change its first line to "\/\/ @tier integration"/)
  assert.match(stdout, /browser\.test\.mjs declares tier integration but starts a real browser \(Google Chrome\)/)
  for (const path of ['/usr/bin/google-chrome', 'chromium', 'C:\\chrome.exe'.split('\\').at(-1), '/A/Chromium.app/Contents/MacOS/Chromium']) {
    assert.equal(isInstalledBrowser(path), true, path)
  }
  for (const path of [process.execPath, 'git', '/x/chrome-notes.txt', undefined]) assert.equal(isInstalledBrowser(path), false, String(path))
})

test('#367 冒烟层：小而固定，覆盖约定的主链路，两到五个真渲染，永远不算全量', () => {
  const all = collectDefaultTestFiles()
  assert.deepEqual(SMOKE_TESTS.filter(file => !all.includes(file)), [], 'every smoke test exists')
  assert.equal(new Set(SMOKE_TESTS).size, SMOKE_TESTS.length)
  assert.ok(SMOKE_TESTS.length <= 20, `${SMOKE_TESTS.length} files are no smoke test any more`)
  const renders = SMOKE_TESTS.filter(file => classifyTestFile(file) === 'render')
  assert.ok(renders.length >= 2 && renders.length <= 5, `${renders.length} real renders`)
  const areas = new Set(SMOKE_TESTS.flatMap(file => parseTierMarker(readFileSync(join(REPO_ROOT, file), 'utf8')).areas))
  for (const area of ['merge', 'todos', 'ops', 'server', 'runtime', 'board', 'topics']) assert.ok(areas.has(area), `smoke covers ${area}`)
  const plan = planTestRun(['--suite', 'smoke'])
  assert.deepEqual([...plan.files].sort(), [...SMOKE_TESTS].sort())
  assert.equal(isFullRun(plan), false)
  assert.deepEqual(planTestRun(['--suite', 'smoke', SMOKE_TESTS[0], 'test/readme.test.mjs']).files, [SMOKE_TESTS[0]])
})

test('#367 分轨计划：三轨不重不漏，各有并发上限，渲染轨跟随槽数；描述单个进程的参数退回单进程', () => {
  const all = collectDefaultTestFiles()
  const env = { IC_RENDER_SLOTS: '3' }
  const plan = args => planTracks(planTestRun(args), classifyTestFile, { env, cores: 10 })
  const tracks = plan([])
  assert.deepEqual(tracks.map(({ tier }) => tier), TIERS)
  assert.deepEqual(tracks.flatMap(({ files }) => files).sort(), [...all].sort())
  const args = Object.fromEntries(tracks.map(track => [track.tier, track.args.join(' ')]))
  assert.match(args.render, /--test-concurrency=4$/)
  assert.doesNotMatch(args.render, /tier-guard/)
  for (const tier of ['unit', 'integration']) assert.match(args[tier], /--import file:.*\/test\/helpers\/tier-guard\.mjs/)
  assert.match(args.unit, /--test-timeout=\d+$/)
  assert.doesNotMatch(plan(['--suite', 'unit', '--test-timeout', '5'])[0].args.join(' '), /--test-timeout/)
  assert.equal(trackConcurrency('integration', { cores: 2, slots: 1 }), 1)
  // 全量比选测多一个渲染槽，同时给其他卡的门禁留一个机器级令牌。显式配置优先，小机器不变。
  const slotsOf = (cpus, gib, env = {}) => fullRunRenderSlots({ env, cpus, memBytes: gib * 2 ** 30 })
  assert.deepEqual([slotsOf(10, 24), slotsOf(4, 16), slotsOf(2, 8), slotsOf(4, 16, { CI: 'true' })], [3, 2, 1, 2])
  assert.deepEqual([slotsOf(10, 24, { IC_RENDER_SLOTS: '1' }), slotsOf(10, 24, { IC_RENDER_GLOBAL_SLOTS: 'off' })], [1, 2])
  for (const flags of [['--test-concurrency=1'], ['--test-shard=1/2'], ['--test-reporter=junit'], ['--experimental-test-coverage'],
    ['--test-reporter=tap', '--test-reporter-destination=/tmp/x.tap'], ['test/*.test.mjs']]) assert.equal(plan(flags), null, flags.join(' '))
  assert.equal(planTracks(planTestRun([]), classifyTestFile, { env: { IC_TEST_TRACKS: '0' } }), null, 'rollback switch')
})

test('#367 任何一轨失败整场就失败，结尾列出失败用例；各轨输出不交错', t => {
  const root = fakeRepo(t, {
    'test/a.test.mjs': `// @tier unit\n${TEST}test('unit breaks', () => { throw Error('x') })\n`,
    'test/b.test.mjs': `// @tier integration\n${TEST}test('integration passes', () => {})\n`,
    'test/c.test.mjs': `// @tier render\n${TEST}test('render passes', () => {})\n`,
  })
  const failed = run(root)
  assert.equal(failed.status, 1, failed.stdout)
  const lines = failed.stdout.trimEnd().split('\n')
  assert.deepEqual(lines.slice(-4).map(line => line.replace(/用时 .*/, '')), [
    '[run-tests] 失败 test/a.test.mjs：unit breaks', '[run-tests] 共 3 个文件（单元 1，集成 1，渲染 1），3 项测试，失败 1，跳过 0，',
    // #391 原因放在最后，见 k391-run-failures.test.mjs。
    '[run-tests] 失败详情（1 条）：', '[run-tests]   test/a.test.mjs:3:35 :: unit breaks | x',
  ])
  // 三份完整的 TAP，一份接一份。
  assert.equal(failed.stdout.match(/^TAP version 13$/gm).length, 3)
  assert.deepEqual(failed.stdout.match(/^(?:TAP version 13|# tests \d+)$/gm).map(line => line[0]), ['T', '#', 'T', '#', 'T', '#'])
  assert.match(failed.stderr, /单元轨未通过（rc=1）：1 个文件/)

  writeFileSync(join(root, 'test/a.test.mjs'), `// @tier unit\n${TEST}test('unit passes', () => {})\n`)
  const passed = run(root)
  assert.equal(passed.status, 0, passed.stdout)
  assert.match(passed.stdout.trimEnd().split('\n').at(-1), /3 项测试，失败 0/)
  const single = run(root, { env: { IC_TEST_TRACKS: '0' } })
  assert.equal(single.status, 0, single.stdout)
  assert.equal(single.stdout.match(/^TAP version 13$/gm).length, 1)
})

test('#367 子系统表只用已登记的名字，枢纽与合约测试都真实存在', () => {
  for (const [area] of [...FILE_AREAS, ...NAME_AREAS]) assert.ok(AREAS.includes(area), area)
  const all = collectDefaultTestFiles()
  for (const hub of HUBS) assert.ok(readFileSync(join(REPO_ROOT, hub), 'utf8'), hub)
  for (const [hub, tests] of Object.entries(HUB_CONTRACTS)) {
    assert.ok(HUBS.has(hub), hub)
    for (const file of tests) assert.ok(all.includes(file), `${hub} → ${file}`)
  }
  for (const [area, path] of FILE_AREAS) {
    assert.ok(collectSuiteTestFiles('all').some(file => parseTierMarker(readFileSync(join(REPO_ROOT, file), 'utf8')).areas.includes(area)), `${path}: no test is about ${area}`)
  }
})
