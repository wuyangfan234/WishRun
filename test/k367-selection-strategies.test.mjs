// @tier integration @area ops
// #367 选测的四种策略：枢纽止步、宽共享、全局文件只跑非渲染、看不懂就全量。报告写明各轨数量、冒烟和预计用时。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { WIDE_MIN_FILES, WIDE_RATIO, selectAffectedTests } from '../scripts/test-affected.mjs'
import { SMOKE_TESTS } from '../scripts/test-tiers.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

// 夹具路径用 | 分隔，写入时再换成斜杠，否则选择器会把它们当成本文件的依赖。
const at = path => path.replaceAll('|', '/')
const hub = 'src|core|orchestrator.mjs'
const smoke = 'test|' + SMOKE_TESTS[0].slice('test/'.length)
const loads = (path, marker, body = '') => `// @tier ${marker}\nimport '${path}'\n${body}`
const named = (prefix, n) => `test|${prefix}-${String(n).padStart(2, '0')}.test.mjs`

function fixture(t, extra = {}) {
  const { root } = tempDir(t, 'ic-k367-select-')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args], { cwd: root, env, encoding: 'utf8' })
  const write = (file, text) => {
    mkdirSync(dirname(join(root, at(file))), { recursive: true })
    writeFileSync(join(root, at(file)), at(text))
  }
  const files = {
    'package.json': '{}',
    'test|contracts|README': '',
    [hub]: [
      "import '.|merge-queue.mjs'", "import '.|quota-engine.mjs'",
      'export function mergeBuild() {', "  return 'merging'", '}',
      'export function pickCooldown() {', "  return 'cooling'", '}',
      'export function zzz() {', "  return 'nothing known'", '}', '',
    ].join('\n'),
    'src|core|merge-queue.mjs': 'export const queue = 1',
    'src|core|quota-engine.mjs': 'export const quota = 1',
    'src|core|oddly-named.mjs': 'export const odd = 1',
    'src|shared|wide.mjs': 'export const wide = 1',
    'src|shared|lone.mjs': 'export const lone = 1',
    [smoke]: loads('..|src|shared|lone.mjs', 'unit'),
    'test|merge.test.mjs': loads('..|src|core|orchestrator.mjs', 'integration @area merge'),
    'test|merge-direct.test.mjs': loads('..|src|core|merge-queue.mjs', 'unit'),
    'test|quota.test.mjs': loads('..|src|core|orchestrator.mjs', 'integration @area quota'),
    'test|undeclared.test.mjs': loads('..|src|core|orchestrator.mjs', 'integration'),
    'test|words.test.mjs': `// @tier unit\nassert.match(text, /nothing known|x/)\nassert.equal(text, 'an unrelated sentence')`,
    ...extra,
  }
  for (const [file, text] of Object.entries(files)) write(file, text)
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-qm', 'initial')
  const select = changes => {
    git('reset', '-q', '--hard')
    git('clean', '-qfd')
    for (const [file, text] of Object.entries(changes)) {
      const before = files[file] ?? ''
      write(file, typeof text === 'function' ? text(before) : text)
    }
    return selectAffectedTests({ repoRoot: root, base: 'HEAD' })
  }
  return { select }
}

const picks = report => report.files.filter(file => file !== at(smoke))
const paths = files => files.map(at).sort()

test('#367 枢纽止步：枢纽后面只选声明了同一子系统的测试，没有声明的一律带上，每次都附带冒烟', t => {
  const { select } = fixture(t)
  const report = select({ 'src|core|merge-queue.mjs': 'export const queue = 2' })
  assert.deepEqual([report.strategy, report.fallback], ['affected', false], report.reason)
  assert.deepEqual(picks(report).sort(), paths(['test|merge.test.mjs', 'test|merge-direct.test.mjs', 'test|undeclared.test.mjs']))
  assert.equal(report.smoke, 1)
  assert.ok(report.files.includes(at(smoke)))
  assert.deepEqual(report.tiers, { unit: { files: 2, total: 3 }, integration: { files: 2, total: 3 }, render: { files: 0, total: 0 } })
  assert.ok(report.estimate.seconds <= report.estimate.fullSeconds)
})

test('#367 改枢纽按改动行所在的函数归类；归不了类就带上枢纽后面的全部测试', t => {
  const { select } = fixture(t)
  const edit = (from, to) => select({ [hub]: text => text.replace(from, to) })
  assert.deepEqual(picks(edit("'merging'", "'merged'")).sort(), paths(['test|merge.test.mjs', 'test|undeclared.test.mjs']))
  assert.deepEqual(picks(edit("'cooling'", "'cooled'")).sort(), paths(['test|quota.test.mjs', 'test|undeclared.test.mjs']))
  const behind = ['test|merge.test.mjs', 'test|quota.test.mjs', 'test|undeclared.test.mjs']
  assert.deepEqual(picks(edit('  return \'nothing known\'\n', '  return \'nothing known\'\n  void 0\n')).sort(), paths(behind))
  // 断言了被改掉的文案的测试也算受影响，哪怕它不引用这个文件。
  assert.deepEqual(picks(edit("'nothing known'", "'renamed'")).sort(), paths([...behind, 'test|words.test.mjs']))
})

test('#367 改内核函数时往上看两层调用者：点名用到其中任何一个的测试都选中，调用者的子系统也算', t => {
  const { select } = fixture(t, {
    [hub]: ["import '.|merge-queue.mjs'",
      'function readMergeRow() {', "  return 'row'", '}',
      'export function mergeQueueHead() {', '  return readMergeRow()', '}',
      'export function mergeReport() {', '  return mergeQueueHead()', '}',
      'export function mergeFrontPage() {', '  return mergeReport()', '}', ''].join('\n'),
    'src|core|merge-queue.mjs': ['export function saveNotes() {', "  return 'saved'", '}', ''].join('\n'),
    'src|core|index.mjs': ["import '.|orchestrator.mjs'", "import '.|merge-queue.mjs'", 'export function cooldownProbe() {', '  return saveNotes()', '}', ''].join('\n'),
    'test|index.test.mjs': loads('..|src|core|index.mjs', 'integration @area quota'),
    'test|index-other.test.mjs': loads('..|src|core|index.mjs', 'integration @area notify'),
    'test|calls-it.test.mjs': loads('..|src|core|orchestrator.mjs', 'integration @area quota', 'core.readMergeRow()'),
    'test|calls-the-caller.test.mjs': loads('..|src|core|orchestrator.mjs', 'integration @area quota', 'core.mergeQueueHead()'),
    'test|two-steps-away.test.mjs': loads('..|src|core|orchestrator.mjs', 'integration @area quota', 'core.mergeReport()'),
    'test|three-steps-away.test.mjs': loads('..|src|core|orchestrator.mjs', 'integration @area quota', 'core.mergeFrontPage()'),
    'test|similar-name.test.mjs': loads('..|src|core|orchestrator.mjs', 'integration @area quota', 'core.readMergeRows()'),
  })
  const report = select({ [hub]: text => text.replace("'row'", "'line'") })
  assert.equal(report.strategy, 'affected', report.reason)
  const quota = picks(report).filter(file => !['merge', 'undeclared'].some(name => file.endsWith(`${name}.test.mjs`)))
  assert.deepEqual(quota.sort(), paths(['test|calls-it.test.mjs', 'test|calls-the-caller.test.mjs', 'test|two-steps-away.test.mjs']))
  // 改动的模块归合入，调用它的函数归额度：两边的测试都要跑。
  const stored = select({ 'src|core|merge-queue.mjs': text => text.replace("'saved'", "'kept'") })
  assert.equal(stored.strategy, 'affected', stored.reason)
  assert.deepEqual(['index', 'index-other'].map(name => stored.files.includes(`test/${name}.test.mjs`)), [true, false])
})

test('#367 子系统表不认识的产品文件不缩小范围：能到枢纽就带上枢纽后面的全部测试，谁都不引用就全量', t => {
  const { select } = fixture(t, {
    'src|core|index.mjs': "import '.|oddly-named.mjs'",
    'test|index.test.mjs': loads('..|src|core|index.mjs', 'integration @area board'),
  })
  const report = select({ 'src|core|oddly-named.mjs': 'export const odd = 2' })
  assert.deepEqual([report.strategy, picks(report)], ['affected', [at('test|index.test.mjs')]])
  const unknown = select({ 'src|shared|unseen.mjs': 'export const unseen = 1' })
  assert.deepEqual([unknown.strategy, unknown.fallback, unknown.files.length], ['full', true, unknown.total])
  assert.match(unknown.reason, /^无法映射 /)
})

test('#367 宽共享模块不装精准：非渲染测试全部保留，渲染只留最近的一批，已改的渲染测试不受数量限制', t => {
  const many = {}
  const uses = "import { renderTest } from '.|helpers|real-render.mjs'\n"
  for (let i = 0; i < 40; i++) many[named('page', i)] = loads('..|src|shared|wide.mjs', 'render @area board', uses)
  for (let i = 0; i < WIDE_MIN_FILES; i++) many[named('core', i)] = loads('..|src|shared|wide.mjs', 'integration')
  const { select } = fixture(t, { ...many, 'test|helpers|real-render.mjs': 'export const renderTest = 1' })
  const report = select({ 'src|shared|wide.mjs': 'export const wide = 2' })
  assert.deepEqual([report.strategy, report.fallback], ['wide', false], report.reason)
  assert.deepEqual(report.wide, [{ file: at('src|shared|wide.mjs'), tests: 40 + WIDE_MIN_FILES }])
  assert.equal(report.tiers.integration.files, WIDE_MIN_FILES)
  assert.ok(report.tiers.render.files > 0 && report.tiers.render.files < 40, String(report.tiers.render.files))
  assert.ok(report.files.includes(at(smoke)))
  assert.match(report.reason, /共享模块牵连 65 个测试/)
  const cap = report.tiers.render.files
  const edited = Object.fromEntries(Array.from({ length: cap + 4 }, (_, i) => [named('page', i), text => text + '\n']))
  assert.equal(select({ 'src|shared|wide.mjs': 'export const wide = 3', ...edited }).tiers.render.files, cap + 4)
  // 共享浏览器夹具例外：它坏了每个渲染测试都坏。
  assert.equal(select({ 'test|helpers|real-render.mjs': 'export const renderTest = 2' }).tiers.render.files, 40)
  // 只到一个阈值不算宽共享。
  assert.equal(select({ 'src|shared|lone.mjs': 'export const lone = 2' }).strategy, 'affected')
  assert.ok(WIDE_RATIO > 0 && WIDE_RATIO < 0.5)
})

test('#367 全局文件跑全部非渲染测试，渲染只留冒烟和改动牵连的，绝不标成全量', t => {
  const { select } = fixture(t, {
    'test|page.test.mjs': loads('..|src|core|orchestrator.mjs', 'render @area quota'),
    'test|board.test.mjs': loads('..|src|core|orchestrator.mjs', 'render @area board'),
  })
  const report = select({ 'package.json': '{ }' })
  assert.deepEqual([report.strategy, report.fallback], ['non-render', false])
  assert.deepEqual([report.tiers.unit.files, report.tiers.integration.files, report.tiers.render.files], [report.tiers.unit.total, report.tiers.integration.total, 0])
  assert.ok(report.files.length < report.total)
  const both = select({ 'package.json': '{ }', 'src|core|quota-engine.mjs': 'export const quota = 2' })
  assert.deepEqual(both.files.filter(file => file.includes('page') || file.includes('board')), [at('test|page.test.mjs')])
})

test('#367 登记为全局的脚本都真实存在，改名后不会悄悄失效', () => {
  const source = readFileSync(new URL('../scripts/test-affected.mjs', import.meta.url), 'utf8')
  const list = /const GLOBAL_FILES = new Set\(\[([\s\S]*?)\]\)/.exec(source)[1]
  const paths = Array.from(list.matchAll(/'((?:scripts|test|frontend)\/[^']+)'/g), match => match[1]).filter(path => !path.endsWith('.json'))
  assert.ok(paths.length >= 9)
  for (const path of paths) assert.doesNotThrow(() => readFileSync(new URL('../' + path, import.meta.url)), path)
})
