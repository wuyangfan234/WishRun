// @tier integration
// #340 证据与叙述文档不再一刀切回退全量：按 CONTENT_SCANS 映射到扫描它们的测试，其余未知路径照旧回退。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { collectDefaultTestFiles } from '../scripts/run-tests.mjs'
import { CONTENT_SCANS } from '../scripts/test-affected.mjs'
import { selectAffectedTests as stageOne } from '../src/core/two-stage-gate.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const cli = join(ROOT, 'scripts/test-affected.mjs')
const redaction = 'test/evidence-redaction.test.mjs'
const mute = 'test/browser-launch-mute-audio.test.mjs'
const readme = 'test/readme.test.mjs'
const privacy = 'test/privacy-scan.test.mjs'

// 夹具路径用 | 分隔，写入时再换成斜杠。写成真路径会被选择器当成本文件的依赖：
// 仓库里日后出现同名文件时，本该回退全量的改动会被误判为已映射。
const at = path => path.replaceAll('|', '/')
const foo = 'test|foo.test.mjs'
const k9 = 'test|k9.test.mjs'
const k89 = 'test|contracts|k89.test.mjs'
const code = 'src|core|foo.mjs'
const shot = 'evidence|k1|a.png'

// 缩小版的本仓：产品代码按路径规则提到整个 evidence 目录，第三方脚本提到整个 docs 目录，两者都不读仓库文件。
const FILES = {
  'package.json': JSON.stringify({ scripts: { 'test:affected': `node ${JSON.stringify(cli)}` } }),
  [code]: 'export const foo = 1',
  'src|core|cards.mjs': "import '.|tone.mjs'\nexport const dir = (root, name) => join(root, 'evidence|', name)",
  'src|core|tone.mjs': "export const page = (root, name) => join(root, 'docs|', name)",
  'test|helpers|load.mjs': 'export {}',
  [foo]: "import '..|src|core|foo.mjs'",
  'test|cards.test.mjs': "import '..|src|core|cards.mjs'",
  [k9]: "readFileSync(new URL('..|evidence|k9|data.json', import.meta.url))\nreadFileSync('evidence|k9|cited.png')\nreadFileSync('docs|hygiene.md')",
  [k89]: "readdirSync(join(ROOT, 'evidence|k89'))",
  [redaction]: 'export {}',
  [mute]: 'export {}',
  [readme]: 'export {}',
  [privacy]: 'export {}',
  'evidence|k9|data.json': '{}',
  'evidence|k9|cited.png': 'png',
  'evidence|k9|old.png': 'png',
  'evidence|k89|old.png': 'png',
  'docs|hygiene.md': '# hygiene',
  'docs|old.md': '# old',
}

function fixture(t) {
  const { root } = tempDir(t, 'ic-k340-affected-')
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(NODE_TEST_CONTEXT$|IC_RENDER_|GIT_)/.test(key)))
  const options = { cwd: root, env, encoding: 'utf8', timeout: 30_000 }
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args.map(at),
  ], options).trim()
  const write = (file, text = 'changed') => {
    const target = join(root, at(file))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, at(text))
  }
  for (const [file, text] of Object.entries(FILES)) write(file, text)
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-qm', 'initial')
  git('checkout', '-qb', 'feature')
  const base = git('rev-parse', 'HEAD')
  const reset = () => {
    git('reset', '-q', '--hard', base)
    git('clean', '-qfd')
  }
  // 从干净的基线出发，改动给定文件后取一次选择报告。
  const select = (...files) => {
    reset()
    for (const file of files) write(file)
    return report()
  }
  const report = () => {
    const child = spawnSync(process.execPath, [cli, '--json'], options)
    assert.equal(child.status, 0, child.stderr)
    return JSON.parse(child.stdout)
  }
  return { root, base, git, write, reset, select, report }
}

function subset(report, files, label) {
  assert.equal(report.fallback, false, `${label}: ${report.reason}`)
  assert.deepEqual([...report.files].sort(), files.map(at).sort(), label)
  assert.ok(report.files.length > 0 && report.files.length < report.total, label)
}

function fallback(report, reason, label = String(reason)) {
  assert.equal(report.fallback, true, label)
  assert.equal(report.files.length, report.total, label)
  assert.match(report.reason, reason, label)
}

test('#340 代码加新截图只选代码的测试，加文本或脚本证据时带上扫描它们的测试', t => {
  const { select } = fixture(t)
  subset(select(code), [foo], '只改代码')
  subset(select(code, 'evidence|k1|纯截图.png', 'evidence|top.JPG', 'evidence|k1|a|b.webp'), [foo], '截图不增加测试')
  for (const file of ['mutations.json', 'report.md', 'run.log', 'frames.jsonl', 'page.html']) {
    subset(select(code, 'evidence|k1|' + file), [foo, redaction], file)
  }
  for (const file of ['probe.mjs', 'probe.py', 'run.sh']) subset(select(code, 'evidence|k1|' + file), [foo, redaction, mute], file)
  subset(select(code, 'docs|new.md', '.|CHANGELOG.md'), [foo, readme, privacy], '叙述文档')
})

test('#340 只改证据或文档时选出非空的小集合', t => {
  const { select } = fixture(t)
  subset(select(shot), [redaction], '只有截图也不能是空清单')
  subset(select(shot, 'evidence|k1|mutations.json'), [redaction], '截图和数据')
  subset(select('evidence|k1|probe.mjs'), [redaction, mute], '取证脚本')
  subset(select('docs|archive|a.md'), [readme, privacy], '归档文档')
  subset(select('docs|old.md'), [readme, privacy], '修改已有文档')
  subset(select('.|CHANGELOG.md'), [readme, privacy], 'CHANGELOG')
  subset(select('docs|new.md', shot), [readme, privacy], '文档和截图')
})

test('#340 被点名引用或按子目录扫描的证据与文档仍选中对应测试', t => {
  const { select } = fixture(t)
  subset(select('evidence|k9|data.json'), [k9, redaction], '点名引用的证据')
  subset(select('docs|hygiene.md'), [k9, readme, privacy], '点名引用的文档')
  subset(select('evidence|k89|new.png'), [k89, redaction], '按子目录扫描的截图')
  subset(select(code, 'evidence|k89|new.png'), [foo, k89], '代码加按子目录扫描的截图')
})

test('#340 截图只豁免新增的，改动已有截图回退全量，除非有测试点名引用', t => {
  const { git, write, select, report, reset } = fixture(t)
  const stale = /^无法映射 evidence\/k9\/old\.png$/
  const old = 'evidence|k9|old.png'
  fallback(select(code, old), stale, '代码加已有截图')
  fallback(select(old), stale, '只改已有截图')
  fallback(select(code, shot, old), stale, '新旧截图混在一起')
  // 目录引用只追加测试，不能当成已映射（#319）。
  fallback(select('evidence|k89|old.png'), /^无法映射 evidence\/k89\/old\.png$/, '按子目录扫描的已有截图')
  subset(select(code, 'evidence|k9|cited.png'), [foo, k9], '点名引用的已有截图')
  // 同样的改动，暂存或提交后结论不变。
  for (const save of [() => {}, () => git('commit', '-qm', 'work')]) {
    reset()
    for (const file of [code, shot]) write(file)
    git('add', '.')
    save()
    subset(report(), [foo], '新截图已暂存或提交')
    write(shot, 'again')
    subset(report(), [foo], '新截图提交后再改，相对基线仍是新增')
    write(old)
    git('add', '.')
    save()
    fallback(report(), stale, '已有截图已暂存或提交')
  }
  reset()
  git('rm', '-q', '--cached', old)
  write(old)
  fallback(report(), stale, '移出索引但仍在磁盘的已有截图不算新增')
})

test('#340 红线不变：删除、重命名和表外路径混入证据后仍回退全量，全局文件至少跑全部非渲染测试', t => {
  const { root, git, write, select, report, reset } = fixture(t)
  // #367 起全局文件不再拉上全部渲染测试，夹具里没有渲染测试，所以仍是全部文件。共用的测试辅助模块按依赖图选。
  for (const file of ['package.json', 'scripts|test-affected.mjs', 'scripts|run-tests.mjs', '.github|workflows|ci.yml']) {
    const report = select(shot, file)
    assert.deepEqual([report.strategy, report.files.length], ['non-render', report.total], file)
    assert.match(report.reason, /^全局文件变更 /, file)
  }
  for (const file of [
    'src|core|new.mjs', 'src|core|evidence|a.png', 'scripts|new.mjs', '.agents|skills|x|run.bin', '.|notes.md', 'test|helpers|new.mjs',
    'docs|assets|new.png', 'docs|data.json', 'docs|deep|er|a.md', 'evidence|k1|.DS_Store', 'evidence|k1|._a.png', 'evidence|.hidden|a.png',
    'evidence|k1|a.png~', 'evidence|k1|dump.bin', 'evidence|k1|noext', 'docs|.draft.md', 'frontend|docs|a.md',
  ]) fallback(select(shot, file), /^无法映射 /, file)
  for (const file of ['evidence|k9|old.png', 'docs|old.md']) {
    reset()
    rmSync(join(root, at(file)))
    fallback(report(), /^文件已删除、重命名或类型不明 /, '删除 ' + file)
    reset()
    git('mv', file, file.replace('old', 'moved'))
    fallback(report(), /^文件已删除、重命名或类型不明 /, '重命名 ' + file)
  }
  reset()
  git('checkout', '-q', 'main')
  git('rm', '-q', redaction)
  git('commit', '-qm', 'drop scanner')
  write('evidence|k1|a.md')
  fallback(report(), /^证据或文档的扫描测试不存在 /)
})

test('#340 扩展名不区分大小写，目录名区分', t => {
  const { git, write, report } = fixture(t)
  // 先删掉小写目录，不区分大小写的文件系统才会按大写名建目录。
  git('checkout', '-q', 'main')
  git('rm', '-rq', 'evidence|')
  git('commit', '-qm', 'drop evidence')
  write(code)
  write('EVIDENCE|k1|a.png')
  fallback(report(), /^无法映射 EVIDENCE\/k1\/a\.png$/)
})

test('#340 与 #331 联调：审查前门禁接受证据子集，回退和空清单仍改跑全量', async t => {
  const { root, base, write, reset } = fixture(t)
  const total = Object.keys(FILES).filter(file => file.endsWith('.test.mjs')).length
  const gate = async (...files) => {
    reset()
    for (const file of files) write(file)
    return stageOne({ cwd: root, base, timeoutMs: 60_000 })
  }
  const command = `npm run --silent test:affected -- --base ${base}`
  // #367 起报告附带策略与各轨数量，夹具的测试都没有分轨声明，按集成测试算。
  const picked = files => ({
    command, files, total, base, strategy: 'affected',
    tiers: { unit: { files: 0, total: 0 }, integration: { files, total }, render: { files: 0, total: 0 } },
  })
  assert.deepEqual(await gate(code, shot), picked(1))
  assert.deepEqual(await gate(shot), picked(1))
  assert.deepEqual(await gate('docs|new.md'), picked(2))
  assert.match((await gate(shot, 'src|core|new.mjs')).reason, /无法映射 src\/core\/new\.mjs/)
  assert.match((await gate(code, 'evidence|k9|old.png')).reason, /无法映射 evidence\/k9\/old\.png/)
  assert.match((await gate()).reason, /清单为空/)
})

test('#340 登记的扫描测试都存在，整目录扫描 evidence 或 docs 的测试都已登记', () => {
  const tests = collectDefaultTestFiles(ROOT)
  const listed = new Set(CONTENT_SCANS.flatMap(scan => scan.tests))
  for (const file of listed) assert.ok(tests.includes(file), 'CONTENT_SCANS 登记的测试不存在 ' + file)
  // 只遍历自己建的临时目录。k359 命中的是断言里的预览网址，它不读仓库的文档目录。
  const fixtures = new Set(['test/k150-hygiene.test.mjs', 'test/k359-artifacts.test.mjs'])
  const scanning = tests.filter(file => {
    const source = readFileSync(join(ROOT, file), 'utf8')
    return /\breaddir(?:Sync)?\s*\(/.test(source) && /(['"`])(?:\.\.\/)*(?:evidence|docs)\/?\1/.test(source)
  })
  assert.ok(scanning.includes(readme) && scanning.includes(mute), '核对规则应能认出已知的扫描测试')
  assert.deepEqual(scanning.filter(file => !listed.has(file) && !fixtures.has(file)), [],
    '新增了整目录扫描 evidence 或 docs 的测试，请登记到 scripts/test-affected.mjs 的 CONTENT_SCANS')
})
