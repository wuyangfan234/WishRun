// @tier integration @area ops
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from './helpers/temp-dir.mjs'

const cli = fileURLToPath(new URL('../scripts/test-affected.mjs', import.meta.url))
const direct = 'test/direct.test.mjs'
const contract = 'test/contracts/indirect.test.mjs'
const other = 'test/unrelated.test.mjs'
const all = [direct, other, contract]

function fixture(t) {
  const { root } = tempDir(t, 'ic-k319-affected-')
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(NODE_TEST_CONTEXT$|IC_RENDER_|GIT_)/.test(key)))
  const options = { cwd: root, env, encoding: 'utf8', timeout: 30_000 }
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args,
  ], options).trim()
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  const run = (code, ...args) => {
    const child = spawnSync(process.execPath, [cli, ...args], options)
    assert.ifError(child.error)
    assert.equal(child.status, code, `${args.join(' ')}\n${child.stdout}\n${child.stderr}`)
    return child
  }
  const report = (...args) => JSON.parse(run(0, '--json', ...args).stdout)
  git('init', '-q', '-b', 'main')
  write('package.json', '{}')
  write('.gitignore', '*.ignored\n')
  write('src/leaf.mjs', 'export const leaf = 1')
  write('src/entry.mjs', "export * from './leaf.mjs'")
  write('test/helpers/load.mjs', "import '../../src/entry.mjs'")
  write('test/contracts/helpers.mjs', "import '../helpers/load.mjs'")
  write(direct, "import '../src/leaf.mjs'\nconsole.log('owner', process.env.IC_RENDER_SHARED_OWNER_PID)")
  write(contract, "import './helpers.mjs'")
  write(other, "throw Error('unrelated-failure')")
  git('add', '.')
  git('commit', '-qm', 'initial')
  return { root, write, git, run, report }
}

test('#319 默认 merge-base 排除 main 新提交，保留本分支提交、暂存、未暂存和未跟踪文件', t => {
  const { write, git, run, report } = fixture(t)
  const base = git('rev-parse', 'HEAD')
  git('checkout', '-qb', 'feature')
  write('src/leaf.mjs', "import './entry.mjs'\nexport const leaf = 2")
  git('commit', '-qam', 'cycle')
  git('checkout', '-q', 'main')
  write('main-only.txt', 'new')
  git('add', '.')
  git('commit', '-qm', 'parallel')
  git('checkout', '-q', 'feature')
  const selected = report()
  assert.equal(selected.base, base)
  assert.deepEqual(selected.changed, ['src/leaf.mjs'])
  assert.deepEqual(selected.files, [direct, contract])
  assert.equal(selected.fallback, false)
  assert.equal(selected.total, 3)
  assert.equal(run(0, '--list').stdout, [direct, contract, ''].join('\n'))
  assert.equal(run(0, '--json').stdout, run(0, '--list', '--json', '--base', base).stdout)

  write('test/contracts/helpers.mjs', "export * from '../helpers/load.mjs'")
  git('add', 'test/contracts/helpers.mjs')
  assert.deepEqual(report('--base', 'HEAD').files, [contract])
  write(direct, "import '../src/entry.mjs'")
  write('test/新增 test.test.mjs', 'export {}')
  write('log.ignored', 'ignored')
  const local = report('--base=HEAD')
  assert.deepEqual(local.changed, ['test/contracts/helpers.mjs', direct, 'test/新增 test.test.mjs'])
  assert.deepEqual(local.files, [direct, 'test/新增 test.test.mjs', contract])
  assert.equal(local.fallback, false)
})

test('#319 源码经 helpers 传递依赖、字符串路径、分段路径与动态 import 都能命中', t => {
  const { write, git, report } = fixture(t)
  write(direct, [
    "const file = new URL('../src/entry.mjs', import.meta.url)",
    "await import(file)",
    "readFileSync(join(root, 'scripts', 'check.mjs'), 'utf8')",
    "readFileSync(`${root}/frontend/src/view.jsx`)",
  ].join('\n'))
  write('scripts/check.mjs', "import './utility.mjs'")
  write('scripts/utility.mjs', '')
  write('frontend/src/view.jsx', "import './style.css'")
  write('frontend/src/style.css', '')
  git('add', '.')
  git('commit', '-qm', 'paths')
  write('scripts/utility.mjs', 'export {}')
  assert.deepEqual(report().files, [direct])
  write('scripts/utility.mjs', '')
  write('frontend/src/style.css', 'html{}')
  assert.deepEqual(report().files, [direct])
  write('frontend/src/style.css', '')
  write('src/entry.mjs', 'export {}')
  assert.deepEqual(report().files, [direct, contract])
})

test('#319 目录与动态前缀补充已知依赖，普通插值不扩散，目录匹配不能掩盖未知文件', t => {
  const { write, git, report } = fixture(t)
  write(contract, "await import(`../../src/${name}.mjs`)")
  write(other, "console.log('/', `value ${result}`)")
  git('commit', '-qam', 'dynamic')
  write('src/leaf.mjs', 'export const leaf = 2')
  assert.deepEqual(report().files, [direct, contract])
  write('src/new.mjs', 'export {}')
  assert.equal(report().fallback, true)
})

test('#319 读 web/dist 的测试依赖前端构建入口，预览不执行构建或被扫描的代码', t => {
  const { write, git, report } = fixture(t)
  write('frontend/build.mjs', "resolve(HERE, 'src/main.jsx')\nthrow Error('build')")
  write('frontend/src/main.jsx', "import './view.jsx'")
  write('frontend/src/view.jsx', 'export {}')
  write(contract, "readFileSync('web/dist/app.js')")
  git('add', '.')
  git('commit', '-qm', 'bundle')
  write('frontend/src/view.jsx', "throw Error('view')")
  const result = report()
  assert.deepEqual(result.files, [contract])
  assert.equal(result.fallback, false)
})

test('#319 混入未知文件、重命名或基准不可用都跑全量，全局文件即使有精确引用也跑全部非渲染测试', t => {
  const { root, write, git, report } = fixture(t)
  const fallback = (...args) => {
    const result = report(...args)
    assert.equal(result.fallback, true)
    assert.deepEqual(result.files, all)
    assert.ok(result.reason)
  }
  fallback('--base', 'missing-ref')
  // 共用的测试辅助模块按依赖图选用到它的测试（#367），没人用的仍是未知文件。
  write('test/helpers/load.mjs', 'export {}')
  assert.deepEqual(report().files, [contract])
  write('test/helpers/load.mjs', "import '../../src/entry.mjs'")
  write('test/helpers/unused.mjs', 'export {}')
  fallback()
  renameSync(join(root, 'test/helpers/unused.mjs'), join(root, 'unused.ignored'))
  write(direct, "import '../package.json'\nimport '../scripts/run-tests.mjs'\nimport '../test/setup.mjs'")
  for (const file of ['package.json', 'scripts/run-tests.mjs', 'test/setup.mjs']) {
    write(file, '{}\n')
    const result = report()
    assert.deepEqual([result.strategy, result.fallback, result.files], ['non-render', false, all], file)
    if (file === 'package.json') write(file, '{}')
    else renameSync(join(root, file), join(root, file + '.ignored'))
  }
  write('src/unknown.mjs', 'export {}')
  fallback()
  renameSync(join(root, 'src/unknown.mjs'), join(root, 'unknown.ignored'))
  git('config', 'diff.renames', 'true')
  git('mv', other, 'test/renamed.test.mjs')
  const renamed = report()
  assert.equal(renamed.fallback, true)
  assert.ok(renamed.changed.includes(other))
  assert.deepEqual(renamed.files, [direct, 'test/renamed.test.mjs', contract])
})

test('#319 空差异只读预览，实际执行拒绝空清单，--all 强制全量', t => {
  const { run, report } = fixture(t)
  const empty = report()
  assert.deepEqual(empty.files, [])
  assert.equal(empty.fallback, false)
  assert.match(empty.reason, /无可映射测试/)
  assert.equal(run(0, '--list').stdout, '')
  const skipped = run(2)
  assert.match(skipped.stderr, /无可映射测试.*--all/)
  assert.equal(skipped.stdout, '')
  assert.deepEqual(report('--all').files, all)
  for (const flag of ['--bad', '--base']) assert.match(run(2, flag).stderr, /test-affected/)
})

test('#319 npm 入口使用原 runner 的共享属主，只运行选中文件并透传失败码', t => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  assert.equal(pkg.scripts['test:affected'], 'node scripts/test-affected.mjs')
  const { write, run } = fixture(t)
  write('src/leaf.mjs', 'export const leaf = 2')
  const result = run(0, '--base', 'HEAD')
  assert.ok(result.stdout.includes('owner ' + result.pid), result.stdout)
  assert.doesNotMatch(result.stdout, /unrelated-failure/)
  assert.match(run(1, '--all').stdout, /unrelated-failure/)
  write('src/leaf.mjs', "throw Error('selected-failure')")
  assert.match(run(1, '--base', 'HEAD').stdout, /selected-failure/)
})
