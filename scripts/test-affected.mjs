#!/usr/bin/env node
// #319 选出一次改动该跑的测试。预览不构建、不执行测试，实际运行沿用 scripts/run-tests.mjs 的分轨与清理路径。
//
// #367 选择分四步，报告里的 strategy 写明走到了哪一步：
//   affected    按依赖图直接选。改动到达枢纽（scripts/test-areas.mjs）后不再往外扩散，只选枢纽后面声明了同一子系统的测试。
//   wide        改动牵连的测试过多，精选已没有意义：保留受影响的非渲染测试，渲染只留关系最近的若干个和冒烟。
//   non-render  改动的是测试运行器或全局配置，依赖图说明不了问题：跑全部非渲染测试和渲染冒烟。
//   full        看不懂的改动：未知文件、删除、重命名、Git 或依赖图异常。一律全量。
// 前三种都附带冒烟集，也都不是全量。合入前对合并结果的全量测试不受这里影响。
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { ensureWebDist } from './ensure-web-dist.mjs'
import { collectDefaultTestFiles, runTestSuite } from './run-tests.mjs'
import { HUB_CONTRACTS, HUBS, callersOf, changedNames, fileAreas, hubAreas, namesAreas, wordOf } from './test-areas.mjs'
import { BUNDLE_ENTRY, dependencyGraph } from './test-graph.mjs'
import { SMOKE_TESTS, TIERS, parseTierMarker, tierOfSource } from './test-tiers.mjs'

const USAGE = [
  'npm run test:affected -- [--base <ref>] [--all] [--list] [--json]',
  '默认比较 HEAD 与 main 的共同祖先和当前工作树，含未跟踪文件。--base 直接指定基准提交。',
  '--list 只列文件。--json 只输出选择报告。--all 强制全量。未知影响面自动回退全量。',
  '牵连过多的改动改跑受影响的非渲染测试加渲染冒烟，运行器和全局配置的改动改跑全部非渲染测试加渲染冒烟。',
  '证据和叙述文档改为运行扫描它们的测试，不因无人引用回退全量。被点名引用的仍按依赖图选。改动已有截图仍回退。',
  '预览成功返回 0。参数错误或空清单未执行返回 2。运行时沿用 npm test 的退出码。',
].join('\n')

// 决定测试怎么启动、怎么挑选、页面怎么打包的文件。它们坏了，依赖图选出的子集不可信。
const GLOBAL_FILES = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc', '.nvmrc', '.node-version', '.gitignore',
  'scripts/run-tests.mjs', 'scripts/test-tracks.mjs', 'scripts/test-tiers.mjs', 'scripts/test-cache.mjs',
  'scripts/test-cache-trace.mjs', 'scripts/test-affected.mjs', 'scripts/test-areas.mjs', 'scripts/test-graph.mjs',
  'scripts/ensure-web-dist.mjs', 'scripts/run-with-temp.mjs', 'test/helpers/tier-guard.mjs',
  BUNDLE_ENTRY, 'frontend/package.json', 'frontend/package-lock.json',
])
// 共享浏览器夹具：渲染测试都经过它，改它就该把渲染测试都跑一遍。
const BROWSER_FIXTURE = 'test/helpers/real-render.mjs'

function isGlobal(file) {
  return GLOBAL_FILES.has(file) || file.startsWith('.github/workflows/')
    || /^(?:test\/(?:config|setup|hooks?|bootstrap)|(?:node|test|vitest|jest|playwright)\.config)(?:[./-]|$)/.test(file)
}

// 宽共享阈值：一次改动牵连的测试达到这个数量和比例，就不再当作精选子集。
// 按最近 45 张合入卡回放校准，见 evidence/k367-test-tiers/。
export const WIDE_MIN_FILES = 25
export const WIDE_RATIO = 0.35
// wide 时最多保留这么多渲染测试，按与改动的关系远近取。渲染轨与集成轨同时跑，这个数量不会拖长整场。
const WIDE_RENDER_LIMIT = 24
// 直接引用改动文件的测试排在只是同属一个子系统的前面。
const DIRECT_SCORE = 2
// 改动只经由调用者牵连到的子系统。
const CALLER_SCORE = 0.5

// 每轨每个文件平均占用的墙钟秒数，已含并发，10 核机器实测，只用来在报告里估算。选测用 2 个渲染槽，全量用 3 个。
const SECONDS_PER_FILE = { unit: 0.07, integration: 0.9, render: 4.5 }
const FULL_SECONDS_PER_FILE = { ...SECONDS_PER_FILE, render: 3.8 }

// #340 证据和叙述文档很少被测试点名引用，但有测试整目录扫描它们。下表按审计结果登记哪类文件由谁读取。
// 命中的文件不再因无法映射而回退全量，改为带上这些测试。点名引用和子目录引用仍走依赖图。
// 截图没有测试可带，只豁免新增的。改动已有截图且没有测试点名引用时，照旧回退。
// 表外的类型照旧回退，包括 docs 里的图片，以及以 . 或 ~ 开头的文件名（k89 用例检查这类垃圾文件）。
// 新增整目录扫描的测试时在这里登记，test/k340-test-affected-selector.test.mjs 会核对。
const REDACTION_TEST = 'test/evidence-redaction.test.mjs'
// 目录名区分大小写，只有扩展名不区分。
const EVIDENCE = /^evidence\/(?:[^/.~][^/]*\/)*[^/.~][^/]*$/
export const CONTENT_SCANS = [
  // 截图：脱敏、静音和隐私扫描都跳过图片，没有测试读取内容。
  { path: EVIDENCE, ext: /\.(?:png|jpe?g|gif|webp)$/i, tests: [] },
  // 报告、日志和数据：scripts/redact-evidence.mjs 读取 evidence/ 下全部非图片文件。
  { path: EVIDENCE, ext: /\.(?:md|txt|log|jsonl?|tsv|html|tap|out|err)$/i, tests: [REDACTION_TEST] },
  // 取证脚本：同上，另受浏览器静音启动守卫检查。
  { path: EVIDENCE, ext: /\.(?:[cm]?js|jsx|tsx?|py|sh)$/i, tests: [REDACTION_TEST, 'test/browser-launch-mute-audio.test.mjs'] },
  // 技能与工具说明：不进公开树，没有测试读取内容。被点名的（tone-ui）另有依赖图。
  { path: /^\.agents\/(?:[^/.~][^/]*\/)+[^/.~][^/]*\.md$/, ext: /\.md$/, tests: ['test/export-public-tree.test.mjs'] },
  // 无扩展名的工具：临时目录登记检查和浏览器静音守卫会遍历它们。
  { path: /^\.agents\/tools\/[^/.~]+$/, ext: /[^/.]$/, tests: ['test/k150-hygiene.test.mjs', 'test/browser-launch-mute-audio.test.mjs'] },
  // 叙述文档：README 检查读取 docs/ 与 docs/archive/ 的全部 .md，隐私扫描读取整个公开树。
  { path: /^(?:CHANGELOG|docs\/(?:archive\/)?[^/.~][^/]*)\.md$/, ext: /\.md$/, tests: ['test/readme.test.mjs', 'test/privacy-scan.test.mjs'] },
]

function contentTests(file) {
  return CONTENT_SCANS.find(scan => scan.path.test(file) && scan.ext.test(file))?.tests
}

function git(root, ...args) {
  return execFileSync('git', args, {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
  })
}

function gitFiles(root, ...args) {
  return git(root, ...args).split('\0').filter(Boolean)
}

/** 一个已修改文件的改动行：{ lines, index }，两侧都有。lines 是所在一侧的整份内容。 */
function changedLines(root, base, file) {
  const before = git(root, 'show', `${base}:${file}`).split('\n')
  const after = readFileSync(join(root, file), 'utf8').split('\n')
  const diff = git(root, 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', base, '--', file)
  const removed = []
  const added = []
  for (const [, from, dropped = '1', to, inserted = '1'] of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let i = 0; i < Number(dropped); i++) removed.push({ lines: before, index: Number(from) - 1 + i })
    for (let i = 0; i < Number(inserted); i++) added.push({ lines: after, index: Number(to) - 1 + i })
  }
  return { removed, added, after: after.join('\n') }
}

const QUOTED = /(['"\x60])((?:\\.|(?!\1)[^\\\r\n])+)\1/g
const PATTERN = /[(,=:]\s*\/((?:\\.|\[[^\]\r\n]*\]|[^\\/\r\n[])+)\/[a-z]*/g

/** 测试源码里足以认出一段文案的片段：引号内的字符串，以及正则里连续的普通文字。 */
function assertedTexts(source) {
  const texts = new Set()
  const keep = text => {
    if (text.trim().length >= (/[\u4e00-\u9fff]/.test(text) ? 5 : 12)) texts.add(text)
  }
  for (const [, , text] of source.matchAll(QUOTED)) for (const part of text.split(/\$\{[^}]*\}/)) keep(part)
  for (const [, pattern] of source.matchAll(PATTERN)) {
    for (const part of pattern.replace(/\\([^\w\s])/g, '$1\x01').split(/\\\w|[[\]()|?*+{}^$]|(?<!\x01)\.(?!\x01)|\x01/)) keep(part)
  }
  return texts
}

/**
 * 每个改动文件该带上哪些测试，连同关系远近的分数。直接依赖一路选到底；到达枢纽就停，改由枢纽后面声明了同一子系统的测试代表。
 * 断言了被删掉或改掉的文案的测试也算受影响：它们与改动之间往往只隔着一个枢纽。
 */
function impactOf({ root, base, tests, status, graph }) {
  const { consumers, sources } = graph
  const isTest = new Set(tests)
  const marks = new Map(tests.map(file => [file, parseTierMarker(sources.get(file) ?? '')]))
  const renders = new Set(tests.filter(file => tierOfSource(sources.get(file) ?? '') === 'render'))
  // 内核能送出页面，但只有渲染测试会去看它。页面源码的改动不经内核传给其余测试。
  const servesPage = (dependency, user) => dependency === BUNDLE_ENTRY && !user.startsWith('test/')
  const usersOf = file => {
    const users = [...(consumers.get(file) || [])]
    const scanned = contentTests(file)
    for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) {
      // 对整个 evidence 或 docs 目录的引用来自产品的路径规则和第三方脚本，不读本仓文件。真正的扫描以 CONTENT_SCANS 为准。
      if (scanned && !dir.includes('/')) continue
      users.push(...(consumers.get(dir + '/') || []))
    }
    return users
  }
  const spread = (start, stopAtHubs) => {
    const seen = new Set([start])
    const hubs = new Set(HUBS.has(start) ? [start] : [])
    let page = false
    if (stopAtHubs && hubs.size) return { seen, hubs }
    for (const file of seen) {
      for (const user of usersOf(file)) {
        if (servesPage(file, user)) page = true
        else if (stopAtHubs && HUBS.has(user)) hubs.add(user)
        else seen.add(user)
      }
    }
    if (page) for (const server of consumers.get(BUNDLE_ENTRY)) if (servesPage(BUNDLE_ENTRY, server)) for (const file of behind(server)) if (renders.has(file)) seen.add(file)
    return { seen, hubs }
  }
  const reached = new Map()
  function behind(file) {
    if (!reached.has(file)) {
      reached.set(file, new Set())
      reached.set(file, new Set([...spread(file, false).seen].filter(test => isTest.has(test))))
    }
    return reached.get(file)
  }
  const pageSources = [...sources].filter(([file]) => /^frontend\/src\/.*\.jsx?$/.test(file) && !file.includes('/i18n/'))
  const kernelSources = [...sources].filter(([file]) => /^(?:src\/.*\.mjs|main\.mjs)$/.test(file)).map(([, source]) => source)
  const usersOfToken = token => {
    const word = new RegExp(`(?<![\\w-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`)
    return pageSources.filter(([, source]) => word.test(source)).map(([file]) => file)
  }
  const asserted = new Map()
  const textsOf = file => {
    if (!asserted.has(file)) asserted.set(file, assertedTexts(sources.get(file) ?? ''))
    return asserted.get(file)
  }

  return file => {
    if (isTest.has(file)) return new Map([[file, Infinity]])
    const { seen, hubs } = spread(file, true)
    const picked = new Map([...seen].filter(test => isTest.has(test)).map(test => [test, consumers.get(file)?.has(test) ? DIRECT_SCORE : 1]))
    const pick = (test, score) => picked.set(test, Math.max(score, picked.get(test) ?? 0))
    const modified = status(file) === 'M' ? changedLines(root, base, file) : null
    if (hubs.size) {
      const changed = modified ? [...modified.removed, ...modified.added] : []
      const areas = HUBS.has(file) ? modified && hubAreas(file, changed, usersOfToken) : fileAreas(file)
      // 内核函数还牵连往上两层的调用者：点名用到其中任何一个的测试，以及调用者所属的子系统。
      const names = /^(?:src\/.*\.mjs|main\.mjs)$/.test(file) ? changedNames(changed) : new Set()
      const callers = callersOf(names, kernelSources)
      for (const name of callersOf(callers, kernelSources)) callers.add(name)
      if (areas) for (const area of namesAreas(callers)) if (!areas.has(area)) areas.set(area, CALLER_SCORE)
      const named = names.size ? wordOf([...names, ...callers]) : null
      for (const hub of hubs) {
        for (const test of behind(hub)) {
          const { areas: about = [] } = marks.get(test)
          const shared = about.filter(area => areas?.has(area))
          // 主题越集中在这次改动上，关系越近。
          if (named?.test(sources.get(test) ?? '')) pick(test, DIRECT_SCORE)
          if (shared.length) pick(test, shared.reduce((sum, area) => sum + areas.get(area), 0) - 0.1 * (about.length - shared.length))
          else if (!areas || !about.length) pick(test, 0)
        }
      }
      for (const test of HUB_CONTRACTS[file] || []) if (isTest.has(test)) pick(test, 1)
    }
    if (modified && !contentTests(file)) {
      const gone = modified.removed.map(({ lines, index }) => lines[index]).join('\n')
      for (const test of gone ? tests : []) {
        if (picked.has(test)) continue
        for (const text of textsOf(test)) if (gone.includes(text) && !modified.after.includes(text)) { pick(test, 1); break }
      }
    }
    return picked
  }
}

export function selectAffectedTests({ repoRoot = process.cwd(), base, all = false } = {}) {
  const tests = collectDefaultTestFiles(repoRoot)
  const tierOf = new Map(tests.map(file => {
    try { return [file, tierOfSource(readFileSync(join(repoRoot, file), 'utf8'))] } catch { return [file, 'render'] }
  }))
  const isRender = file => tierOf.get(file) === 'render'
  const report = { base: null, changed: [], total: tests.length, strategy: 'full', fallback: false, reason: '' }
  // 每份报告都写明各轨选中多少、预计用时和它占全量的比例。预计只看最慢的一轨，三轨同时跑。
  const finish = (fields, files) => {
    const tiers = Object.fromEntries(TIERS.map(tier => [tier, {
      files: files.filter(file => tierOf.get(file) === tier).length, total: tests.filter(file => tierOf.get(file) === tier).length,
    }]))
    const seconds = (key, rates) => Math.round(Math.max(...TIERS.map(tier => tiers[tier][key] * rates[tier])))
    const full = seconds('total', FULL_SECONDS_PER_FILE)
    return {
      ...report, ...fields, files, tiers,
      smoke: files.filter(file => SMOKE_TESTS.includes(file)).length,
      estimate: { seconds: files.length === tests.length ? full : seconds('files', SECONDS_PER_FILE), fullSeconds: full },
    }
  }
  const fallback = reason => finish({ strategy: 'full', fallback: true, reason }, tests)
  const withSmoke = picked => tests.filter(file => picked.has(file) || SMOKE_TESTS.includes(file))
  if (all) return finish({ reason: '--all 强制全量' }, tests)
  try {
    report.base = base
      ? git(repoRoot, 'rev-parse', '--verify', '--end-of-options', base + '^{commit}').trim()
      : git(repoRoot, 'merge-base', '--all', 'HEAD', 'refs/heads/main').trim()
    if (!report.base || report.base.includes('\n')) return fallback('无法确定唯一基准提交')
    // 单端 diff 包含提交、暂存区和工作区的净变化。重命名拆成删除与新增，保留旧依赖失效的信号。
    const diff = gitFiles(repoRoot, 'diff', '--name-status', '--no-renames', '--no-ext-diff', '-z', report.base, '--')
    const tracked = new Map() // 路径 → 状态，-z 输出两者交替
    for (let i = 0; i < diff.length; i += 2) tracked.set(diff[i + 1], diff[i])
    const untracked = gitFiles(repoRoot, 'ls-files', '--others', '--exclude-standard', '-z')
    report.changed = [...new Set([...tracked.keys(), ...untracked])].sort()
    // 未跟踪文件算新增。移出索引但还在磁盘上的旧文件同时报删除和未跟踪，以 diff 的状态为准，不算新增。
    const status = file => tracked.get(file) ?? 'A'
    if (!report.changed.length) return finish({ strategy: 'none', reason: '无可映射测试，未检测到变更。可用 --all 或 npm test 运行全量' }, [])

    const known = new Set([...gitFiles(repoRoot, 'ls-files', '--cached', '-z'), ...untracked])
    const missing = report.changed.find(file => !known.has(file) || !lstatSync(join(repoRoot, file), { throwIfNoEntry: false })?.isFile())
    if (missing) return fallback('文件已删除、重命名或类型不明 ' + missing)
    const graph = dependencyGraph(repoRoot, tests, known, { strict: true })
    const exempt = file => contentTests(file)?.length > 0 || (contentTests(file) && status(file) === 'A')
    // 子系统表登记过的文件不靠引用也能归类，例如运行时按目录加载的引擎清单。
    const unknown = report.changed.find(file => !isGlobal(file) && !graph.reachable.has(file) && !fileAreas(file) && !exempt(file))
    if (unknown) return fallback('无法映射 ' + unknown)

    const impact = impactOf({ root: repoRoot, base: report.base, tests, status, graph })
    const picked = new Map() // 测试 → 与各改动文件的关系分数之和
    const add = (test, score) => picked.set(test, score + (picked.get(test) ?? 0))
    const wide = []
    const isWide = count => count >= WIDE_MIN_FILES && count >= tests.length * WIDE_RATIO
    for (const file of report.changed) {
      const found = isGlobal(file) ? new Map() : impact(file)
      for (const [test, score] of found) add(test, file === BROWSER_FIXTURE ? Infinity : score)
      for (const test of contentTests(file) || []) add(test, 0)
      if (isWide(found.size)) wide.push({ file, tests: found.size })
    }
    const contentOnly = report.changed.every(file => contentTests(file))
    // 只改截图时选不出测试，而空清单会让审查前回退全量（#331）。脱敏检查遍历 evidence/ 的每个文件，用它兜底。
    if (contentOnly && !report.changed.some(file => contentTests(file).length)) add(REDACTION_TEST, 0)
    const lost = [...picked.keys()].find(file => !tests.includes(file))
    if (lost) return fallback('证据或文档的扫描测试不存在 ' + lost)

    // 改过的渲染测试和共享浏览器夹具牵连的分数是无穷大，不受数量限制。
    const renders = [...picked].filter(([file, score]) => isRender(file) && score > 0).sort((a, b) => b[1] - a[1])
    const near = new Set(renders.filter(([, score], i) => score === Infinity || i < WIDE_RENDER_LIMIT).map(([file]) => file))
    const global = report.changed.find(isGlobal)
    if (global) {
      const files = withSmoke(new Set(tests.filter(file => !isRender(file) || near.has(file))))
      return finish({ strategy: 'non-render', reason: `全局文件变更 ${global}，跑全部非渲染测试、关系最近的 ${near.size} 个渲染测试和冒烟` }, files)
    }
    if (!picked.size) return fallback('变更未关联到可执行测试')
    if (contentOnly) return finish({ strategy: 'affected', reason: '只改了证据或文档，跑扫描它们的测试' }, tests.filter(file => picked.has(file)))
    if (wide.length || isWide(picked.size)) {
      const kept = new Set([...picked.keys()].filter(file => !isRender(file) || near.has(file)))
      const cause = wide.length ? `${wide[0].file} 等共享模块牵连 ${wide[0].tests} 个测试` : `合计牵连 ${picked.size} 个测试`
      return finish({ strategy: 'wide', wide, reason: `${cause}，改跑受影响的非渲染测试、关系最近的 ${near.size} 个渲染测试和冒烟` }, withSmoke(kept))
    }
    return finish({ strategy: 'affected', reason: '按依赖图和子系统选择，附带冒烟' }, withSmoke(picked))
  } catch (err) {
    // Git 失败、读取异常都不能等价于空差异，也不把含绝对路径的子进程输出写进报告。
    return fallback('无法确定基准、差异或依赖图 (' + (err.code || 'git') + ')')
  }
}

async function main() {
  let options
  try {
    const flag = { type: 'boolean' }
    options = parseArgs({ options: {
      base: { type: 'string' }, all: flag, list: flag, json: flag, help: { ...flag, short: 'h' },
    } }).values
    if (options.base === '') throw new Error('--base 需要指定提交或分支')
  } catch (err) {
    process.stderr.write('[test-affected] ' + err.message + '\n' + USAGE + '\n')
    return 2
  }
  if (options.help) {
    process.stdout.write(USAGE + '\n')
    return 0
  }
  const report = selectAffectedTests(options)
  if (options.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    return 0
  }
  const { files, total, fallback, reason, tiers, estimate } = report
  const hint = files.length
    ? `，单元 ${tiers.unit.files}、集成 ${tiers.integration.files}、渲染 ${tiers.render.files}，预计 ${estimate.seconds} 秒（全量约 ${estimate.fullSeconds} 秒）`
    : '。未执行测试'
  process.stderr.write('[test-affected] ' + (fallback ? '回退全量，' : '') + reason + hint + ' (' + files.length + '/' + total + ')\n')
  if (options.list) {
    for (const file of files) process.stdout.write(file + '\n')
    return 0
  }
  // 空数组传给 runTestSuite 会触发默认全量。未运行也不能作为门禁通过。
  if (!files.length) return 2
  const repoRoot = process.cwd()
  if (existsSync(join(repoRoot, BUNDLE_ENTRY)) && ensureWebDist({ repoRoot, quiet: true }).action === 'failed') return 1
  // 全量运行自带 300 秒等渲染锁，选测没有。多卡并行时等锁常超过默认的 90 秒，用例还没开始就失败（#349）。
  return runTestSuite(files, { repoRoot, env: { IC_RENDER_LOCK_WAIT_MS: '300000', ...process.env } })
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
