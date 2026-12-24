// @tier integration @area ops merge
// #367 测试结果缓存（scripts/test-cache.mjs）。重点是什么时候绝不能沿用：输入变了、结果不是真正通过、读了键里没有的东西。
// 夹具是一个小仓库，带着真实的运行器。每个测试文件跑一次就在仓外记一笔，`ran` 是一次运行里真正执行过的文件。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import nodeModule from 'node:module'
import { dirname, join } from 'node:path'
import { CACHE_TTL_MS, openTestCache, prune, sample } from '../scripts/test-cache.mjs'
import { TestRunArgError, planTestRun } from '../scripts/run-tests.mjs'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import { copyWithImports } from './helpers/fake-worktree.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const skip = nodeModule.registerHooks ? false : '缓存需要 Node 22.15 或更高版本，低版本自动停用'

const suite = (tier, name, body, head = '') => `// @tier ${tier}
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
${head}
fs.appendFileSync(process.env.K367_LOG, '${name}\\n')
test('${name}', async t => { ${body} })
`
const FILES = {
  'package.json': '{"type":"module"}\n',
  'src/add.mjs': "export { add } from './deep.mjs'\n",
  'src/deep.mjs': 'export const add = (a, b) => a + b\n',
  'src/other.mjs': 'export const other = 1\n',
  'data/table.json': '[1, 2, 3]\n',
  'data/hidden.txt': 'hidden\n',
  'data/edited.txt': '',
  'test/pure.test.mjs': suite('unit', 'pure',
    "assert.equal(add(...JSON.parse(fs.readFileSync(new URL('../data/table.json', import.meta.url), 'utf8')).slice(0, 2)), 3)",
    "import { add } from '../src/add.mjs'"),
  // 结果由仓外的状态决定，用来制造「同样的输入，这次不过」。
  'test/flaky.test.mjs': suite('integration', 'flaky', "assert.equal(fs.existsSync(process.env.K367_LOG + '.fail'), false)"),
  'test/skipped.test.mjs': suite('unit', 'skipped', "t.skip('not here')"),
  'test/hidden.test.mjs': suite('unit', 'hidden', "fs.readFileSync(['data', 'hidden.txt'].join('/'))"),
  'test/lists.test.mjs': suite('unit', 'lists', "fs.readdirSync(['.', 'src'].join('/'))"),
  'test/loads.test.mjs': suite('unit', 'loads', "await import(['..', 'src', 'other.mjs'].join('/'))"),
  'test/machine.test.mjs': suite('unit', 'machine', "fs.readFileSync('/etc/hosts')"),
  'test/child.test.mjs': suite('integration', 'child', "execFileSync(process.execPath, ['-e', ''])", "import { execFileSync } from 'node:child_process'"),
  'test/edits.test.mjs': suite('unit', 'edits', "fs.writeFileSync(new URL('../data/edited.txt', import.meta.url), String(process.hrtime.bigint()))"),
  'test/drawn.test.mjs': suite('render', 'drawn', ''),
}
const ALL = Object.keys(FILES).flatMap(file => /^test\/(\w+)\.test\.mjs$/.exec(file)?.[1] ?? []).sort()
const CACHEABLE = ['flaky', 'pure']

function fixture(t) {
  const dir = makeTempRoot('ic-k367-cache-')
  t.after(() => removeTempRoot(dir))
  const root = join(dir, 'repo')
  copyWithImports(root, 'scripts/run-tests.mjs', 'scripts/test-profile.mjs', 'scripts/test-profile-reporter.mjs', 'test/helpers/tier-guard.mjs')
  const write = (path, text, at = root) => { mkdirSync(dirname(join(at, path)), { recursive: true }); writeFileSync(join(at, path), text) }
  for (const [path, text] of Object.entries(FILES)) write(path, text)
  write('test/contracts/README.md', '')
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q', '-b', 'main')
  git('add', '-A')
  git('commit', '-qm', 'base')

  const log = join(dir, 'ran.log')
  const store = join(dir, 'store')
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:NODE_TEST|IC_)/.test(name))),
    K367_LOG: log, IC_TEST_CACHE_DIR: store, IC_RENDER_GLOBAL_DIR: join(dir, 'quota'),
  }
  const ranNow = () => { const names = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).sort() : []; rmSync(log, { force: true }); return names }
  // Without arguments: the whole suite with the cache, no hit is run again.
  const run = (args = ['--cache', '--verify-hits', '0'], { cwd = root, script = 'run-tests', ...extra } = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [`scripts/${script}.mjs`, ...args], { cwd, encoding: 'utf8', env: { ...env, ...extra } })
    return { rc: status, out: stdout + stderr, ran: ranNow() }
  }
  const entries = () => (existsSync(store) ? readdirSync(store, { recursive: true }) : []).filter(name => name.endsWith('.json')).map(name => join(store, name))
  return { dir, root, store, env, log, write, git, run, ranNow, entries }
}
const without = (...names) => ALL.filter(name => !names.includes(name))

test('#367 默认关闭；打开后只沿用真正通过且读过的东西全在键里的结果，其余每次实跑，并写明各有多少', { skip }, async t => {
  const f = fixture(t)
  for (const args of [[], []]) assert.deepEqual(f.run(args).ran, ALL)
  assert.deepEqual(f.entries(), [], '没有打开就不读也不写')

  const cold = f.run()
  assert.deepEqual([cold.rc, cold.ran], [0, ALL])
  assert.equal(f.entries().length, CACHEABLE.length)
  const warm = f.run()
  assert.deepEqual([warm.rc, warm.ran], [0, without(...CACHEABLE)])
  assert.match(warm.out, /命中 2 个文件，抽检实跑 0 个，其余 2 个沿用/)
  assert.match(warm.out, /共 10 个文件（单元 7，集成 2，渲染 1），实跑 8，沿用缓存 2，8 项测试，失败 0，跳过 1，用时/)
  const reasons = /结果不入缓存的非渲染测试 6 个，每次实跑：(.+)/.exec(warm.out)[1]
  for (const reason of ['子进程或线程 1 个', '依赖闭包以外的仓库文件 3 个', '仓库和临时目录以外的文件 1 个', '运行期间输入有变化 1 个']) assert.ok(reasons.includes(reason), reasons)

  // 命令行优先于环境变量，耗时画像从不使用缓存。
  assert.deepEqual(f.run(['--verify-hits', '0'], { IC_TEST_CACHE: '1' }).ran, without(...CACHEABLE))
  assert.deepEqual(f.run(['--no-cache'], { IC_TEST_CACHE: '1' }).ran, ALL)
  assert.deepEqual(f.run(['--out', join(f.dir, 'profile.json')], { IC_TEST_CACHE: '1', script: 'test-profile' }).ran, ALL)
  assert.deepEqual(f.run(undefined, { IC_TEST_TRACKS: '0' }).ran, ALL)
  // 整轨都沿用时那一轨不启动，空清单不能让 node --test 自己去找文件。
  const pure = f.run(['--cache', '--verify-hits=0', 'test/pure.test.mjs'])
  assert.deepEqual([pure.rc, pure.ran], [0, []])
  assert.match(pure.out, /共 1 个文件（单元 1），实跑 0，沿用缓存 1，0 项测试/)

  // 门禁记录写明实跑和沿用各多少。范围仍由命令决定。
  const gate = await runDeterministicTestGate({ command: 'node scripts/run-tests.mjs', cwd: f.root, env: { ...f.env, IC_TEST_CACHE: '1' } })
  assert.equal(gate.exitCode, 0, gate.outputTail)
  assert.deepEqual(gate.testFiles, { executed: 10, cacheHits: 0, uncachedRuns: 9 }, '抽检默认 3 个，两个命中都实跑了；flaky 读的状态不在门禁自己的临时目录里')
  const plain = await runDeterministicTestGate({ command: 'node scripts/run-tests.mjs', cwd: f.root, env: f.env })
  assert.deepEqual(plain.testFiles, { executed: 10, cacheHits: 0, uncachedRuns: 10 })
  const taken = await runDeterministicTestGate({ command: 'node scripts/run-tests.mjs --cache --verify-hits 0', cwd: f.root, env: f.env })
  assert.deepEqual(taken.testFiles, { executed: 8, cacheHits: 2, uncachedRuns: 8 })
  assert.match(taken.summary, /实跑 8，沿用缓存 2/)
  const forged = await runDeterministicTestGate({ command: 'echo \'{"executed":-1,"cacheHits":"all"}\' > "$IC_GATE_COVERAGE_FILE"', cwd: f.root, env: f.env })
  assert.equal('testFiles' in forged, false)
})

// Linux 的门禁临时目录就在 /tmp 里。那里其余的文件不是这个测试自己的，读了就不能入库，和 macOS 一样。
test('#381 临时目录在 /tmp 里面时，/tmp 的其余文件算外部状态', { skip: skip || (process.platform === 'win32' && '没有 /tmp') }, t => {
  const outer = makeTempRoot('ic-k381-trace-', { base: '/tmp' })
  t.after(() => removeTempRoot(outer))
  const [own, traces] = ['own', 'traces'].map(name => join(outer, name))
  for (const dir of [own, traces]) mkdirSync(dir)
  const script = join(own, 'reads.mjs')
  writeFileSync(script, `import * as fs from 'node:fs'\nfor (const path of process.argv.slice(2)) fs.existsSync(path)\n`)
  const outside = tmp => {
    const { status, stderr } = spawnSync(process.execPath, ['--import', new URL('../scripts/test-cache-trace.mjs', import.meta.url).href, script, join(own, 'mine'), join(outer, 'state')], {
      cwd: own, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_TEST_CONTEXT: 'child', IC_TEST_TRACE_DIR: traces, TMPDIR: tmp },
    })
    assert.equal(status, 0, stderr)
    const [name, ...rest] = readdirSync(traces)
    assert.deepEqual(rest, [])
    const { elsewhere } = JSON.parse(readFileSync(join(traces, name), 'utf8'))
    rmSync(join(traces, name))
    return elsewhere
  }
  assert.deepEqual(outside(own), [join(outer, 'state')])
  assert.deepEqual(outside('/tmp'), [], '临时目录就是 /tmp 时，里面都算自己的')
})

test('#367 任何一项输入变了都重跑：间接依赖、数据文件、未跟踪的新文件、可执行位、环境变量、参数、运行器、安装的依赖', { skip }, t => {
  const f = fixture(t)
  f.run()
  const pureRuns = (what, args, options) => {
    const { rc, ran } = f.run(args, options)
    assert.deepEqual([rc, ran.includes('pure')], [0, true], `${what}应当重跑`)
    assert.equal(f.run(args, options).ran.includes('pure'), false, `${what}之后同样的输入可以沿用`)
  }
  f.write('src/other.mjs', 'export const other = 2\n')
  assert.deepEqual(f.run().ran, without(...CACHEABLE), '闭包以外的文件变了不影响')
  f.write('src/deep.mjs', 'export const add = (a, b) => b + a\n')
  pureRuns('间接依赖改动后')
  f.write('data/table.json', '[2, 1, 3]\n')
  pureRuns('数据文件改动后')
  chmodSync(join(f.root, 'data/table.json'), 0o755)
  pureRuns('可执行位改动后')
  // 未跟踪的文件抢在原来的解析结果前面：测试引用的目录多了一个文件。
  f.write('test/pure.test.mjs', FILES['test/pure.test.mjs'].replace("from '../src/add.mjs'", "from '../src/add.mjs'\nimport './helpers/new.mjs'"))
  f.write('test/helpers/new.mjs', 'export const version = 1\n')
  pureRuns('引入未跟踪的辅助模块后')
  f.write('test/helpers/new.mjs', 'export const version = 2\n')
  pureRuns('未跟踪的辅助模块改动后')
  f.git('add', '-A')
  f.git('commit', '-qm', 'same content, now tracked')
  assert.equal(f.run().ran.includes('pure'), false, '提交与否不影响，只看内容')
  pureRuns('时区变了', undefined, { TZ: 'Asia/Tokyo' })
  pureRuns('产品开关变了', undefined, { INFINITE_CODE_ANYTHING: '1' })
  pureRuns('参数变了', ['--cache', '--verify-hits', '0', '--test-name-pattern', 'pure'])
  f.write('test/helpers/tier-guard.mjs', readFileSync(join(f.root, 'test/helpers/tier-guard.mjs'), 'utf8') + '\n// changed\n')
  pureRuns('分轨守卫改动后')
  assert.deepEqual(f.run(undefined, { TMPDIR: f.dir, SHLVL: '7', IC_GATE_ANYTHING: 'x' }).ran.includes('pure'), false, '每次都不同又不影响结果的变量不进键')

  // 安装的包不入库，靠 npm 的安装清单识别版本。没有清单就不沿用。
  f.write('packages/lib/index.js', 'module.exports = 1\n', f.dir)
  mkdirSync(join(f.root, 'frontend'))
  symlinkSync(join(f.dir, 'packages'), join(f.root, 'frontend/node_modules'))
  f.write('.gitignore', 'frontend/node_modules\n')
  f.write('test/pure.test.mjs', suite('unit', 'pure', '', "import '../frontend/node_modules/lib/index.js'"))
  for (let i = 0; i < 2; i++) assert.ok(f.run().ran.includes('pure'), '没有安装清单')
  f.write('packages/.package-lock.json', '{"lib":"1.0.0"}', f.dir)
  pureRuns('有了安装清单后')
  f.write('packages/.package-lock.json', '{"lib":"1.0.1"}', f.dir)
  pureRuns('包升级后')
})

test('#367 失败绝不沿用；抽检发现同样输入这次不过，整场不过并删掉记录；损坏、冒名和过期的记录不算数', { skip }, t => {
  const f = fixture(t)
  writeFileSync(`${f.log}.fail`, '')
  for (let i = 0; i < 2; i++) {
    const { rc, ran } = f.run()
    assert.deepEqual([rc, ran.includes('flaky')], [1, true], '失败的结果不入库')
  }
  rmSync(`${f.log}.fail`)
  assert.deepEqual([f.run().rc, f.run().ran.includes('flaky')], [0, false])

  writeFileSync(`${f.log}.fail`, '')
  const trusting = f.run()
  assert.deepEqual([trusting.rc, trusting.ran.includes('flaky')], [0, false], '仓外状态不在键里，不抽检就看不出来')
  const checked = f.run(['--cache', '--verify-hits', '2'])
  assert.deepEqual([checked.rc, checked.ran], [1, ALL])
  assert.match(checked.out, /命中 2 个文件，抽检实跑 2 个，其余 0 个沿用/)
  assert.match(checked.out, /缓存抽检不符 test\/flaky\.test\.mjs/)
  assert.deepEqual([f.run().rc, f.entries().length], [1, 1], '记录已删，不会再被沿用')
  rmSync(`${f.log}.fail`)
  f.run()

  const tamper = change => {
    for (const path of f.entries()) {
      const entry = JSON.parse(readFileSync(path, 'utf8'))
      if (entry.file === 'test/pure.test.mjs') writeFileSync(path, change(entry))
    }
    assert.ok(f.run().ran.includes('pure'))
    assert.equal(f.run().ran.includes('pure'), false)
  }
  tamper(() => '{"file":')
  tamper(entry => JSON.stringify({ ...entry, file: 'test/flaky.test.mjs' }))
  tamper(entry => JSON.stringify({ ...entry, passed: false }))
  tamper(entry => JSON.stringify({ ...entry, tests: 0 }))
  tamper(entry => JSON.stringify({ ...entry, ranAt: entry.ranAt - CACHE_TTL_MS }))
  tamper(entry => JSON.stringify({ ...entry, ranAt: entry.ranAt + 60_000 * 60 }))
})

test('#367 另一个工作树里内容相同就能沿用；冲突未解决、不是 Git 仓库、依赖不是普通文件时全部实跑', { skip }, t => {
  const f = fixture(t)
  f.run()
  const second = join(f.dir, 'second')
  f.git('worktree', 'add', '-q', '--detach', second)
  assert.deepEqual(f.run(undefined, { cwd: second }).ran, without(...CACHEABLE))

  const refused = (cwd, message) => {
    const { rc, ran, out } = f.run(undefined, { cwd })
    assert.deepEqual([rc, ran], [0, ALL])
    assert.match(out, message)
  }
  // 索引里有未合并的条目，磁盘上的内容可能还带着冲突标记。
  const blob = f.git('rev-parse', 'HEAD:src/add.mjs')
  execFileSync('git', ['update-index', '--index-info'], { cwd: second, input: [1, 2, 3].map(stage => `100644 ${blob} ${stage}\tsrc/add.mjs\n`).join('') })
  refused(second, /本次不用结果缓存，全部实跑：无法确定测试的输入（工作树有未解决的冲突）/)
  const plain = join(f.dir, 'plain')
  cpSync(f.root, plain, { recursive: true, filter: path => !path.endsWith('.git') })
  refused(plain, /本次不用结果缓存/)
  rmSync(join(f.root, 'src/deep.mjs'))
  f.write('elsewhere.mjs', FILES['src/deep.mjs'], f.dir)
  symlinkSync(join(f.dir, 'elsewhere.mjs'), join(f.root, 'src/deep.mjs'))
  refused(f.root, /本次不用结果缓存/)
})

test('#367 参数：数量必须是数字，--no-cache 优先；清理只删过期和超量的，每天一次；抽样不重复', () => {
  const cacheOf = (...args) => planTestRun([...args, 'test/readme.test.mjs']).cache
  assert.equal(cacheOf(), null)
  assert.deepEqual(cacheOf('--cache'), { enabled: true, verify: 3 })
  assert.deepEqual(cacheOf('--verify-hits=5'), { enabled: true, verify: 5 })
  assert.deepEqual(cacheOf('--cache', '--verify-hits', '0', '--no-cache'), { enabled: false, verify: 0 })
  assert.deepEqual(planTestRun(['--test-name-pattern', '--cache', 'test/readme.test.mjs']).cache, null, '别的参数的值不算')
  for (const bad of [['--verify-hits', 'all'], ['--verify-hits=-1'], ['--verify-hits=']]) assert.throws(() => cacheOf(...bad), TestRunArgError, bad.join(' '))

  assert.deepEqual(sample(['a', 'b', 'c'], 5).sort(), ['a', 'b', 'c'])
  assert.deepEqual([sample(['a'], 0), sample([], 3), new Set(sample([1, 2, 3, 4], 3)).size], [[], [], 3])
  if (!nodeModule.registerHooks) assert.match(openTestCache({ repoRoot: '.', files: [] }).refused, /22\.15/)

  const root = makeTempRoot('ic-k367-prune-')
  try {
    const now = Date.now()
    const put = (name, ageMs) => {
      mkdirSync(join(root, 'v1/aa'), { recursive: true })
      writeFileSync(join(root, 'v1/aa', name), '{}')
      utimesSync(join(root, 'v1/aa', name), (now - ageMs) / 1000, (now - ageMs) / 1000)
    }
    for (const [name, age] of [['new.json', 1000], ['mid.json', 60_000], ['old.json', 120_000], ['dead.json', CACHE_TTL_MS + 1000], ['draft.tmp', CACHE_TTL_MS + 1000]]) put(name, age)
    const left = () => readdirSync(join(root, 'v1/aa')).sort()
    prune(root, now, { maxEntries: 2 })
    assert.deepEqual(left(), ['mid.json', 'new.json'])
    put('late.json', CACHE_TTL_MS * 2)
    prune(root, now + 60_000)
    assert.ok(left().includes('late.json'), '一天内不重复清理')
    prune(root, now + 25 * 60 * 60_000)
    assert.deepEqual(left(), ['mid.json', 'new.json'])
  } finally { removeTempRoot(root) }
})
