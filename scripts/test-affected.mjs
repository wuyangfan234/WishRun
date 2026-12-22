#!/usr/bin/env node
// #319 只负责选文件。预览不构建、不执行测试，实际运行沿用 #317 的共享浏览器与清理路径。
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { ensureWebDist } from './ensure-web-dist.mjs'
import { collectDefaultTestFiles, runTestSuite } from './run-tests.mjs'

const USAGE = [
  'npm run test:affected -- [--base <ref>] [--all] [--list] [--json]',
  '默认比较 HEAD 与 main 的共同祖先和当前工作树，含未跟踪文件。--base 直接指定基准提交。',
  '--list 只列文件。--json 只输出选择报告。--all 强制全量。未知影响面自动回退全量。',
  '预览成功返回 0。参数错误或空清单未执行返回 2。运行时沿用 npm test 的退出码。',
].join('\n')

const GLOBAL_FILES = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc', '.nvmrc', '.node-version', '.gitignore',
  'scripts/run-tests.mjs', 'scripts/test-affected.mjs', 'scripts/ensure-web-dist.mjs', 'scripts/run-with-temp.mjs',
  'frontend/build.mjs', 'frontend/package.json', 'frontend/package-lock.json',
  // runner 自身加载的进程、锁和临时目录管理，影响每次运行。
  'src/harness/cli-process.mjs', 'src/lock.mjs', 'src/shared/safe-remove.mjs', 'src/shared/temp-registry.mjs',
])

function isGlobal(file) {
  return GLOBAL_FILES.has(file) || file.startsWith('test/helpers/') || file.startsWith('.github/workflows/')
    || /^(?:test\/(?:config|setup|hooks?|bootstrap)|(?:node|test|vitest|jest|playwright)\.config)(?:[./-]|$)/.test(file)
}

function git(root, ...args) {
  return execFileSync('git', args, {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
  })
}

function gitFiles(root, ...args) {
  return git(root, ...args).split('\0').filter(Boolean)
}

// 同时覆盖 import/export、new URL、readFile、传给 import(path) 的字符串及子进程脚本。
// 不执行源码。字符串出现在注释或断言里也可多选，不能因此漏掉运行时才加载的文件。
function* references(source) {
  const literal = /(['"\x60])([^'"\x60\r\n]+)\1/g
  const scans = /\breaddir(?:Sync)?\s*\(/.test(source)
  for (const [, , path] of source.matchAll(literal)) {
    if (!/^\.{1,2}\/?$/.test(path)) yield path
  }
  if (scans) {
    for (const [, dir] of source.matchAll(/\b(?:URL|readdirSync|readdir)\(\s*['"]([^'"\r\n]+)['"]/g)) {
      if (!posix.extname(dir)) yield dir + '/'
    }
  }
  // join(root, 'src', 'core', 'index.mjs') 等分段相对路径。
  for (const [, args] of source.matchAll(/\b(?:join|resolve)\s*\(([^;()]*?(?:\(\)[^;()]*)?)\)/g)) {
    const parts = Array.from(args.matchAll(literal), match => match[2])
    const path = parts.join('/')
    if (parts.length > 1) yield path
    // join(root, 'src', file) 只能定位目录。
    if ((scans || /,\s*[\w$.]+\s*$/.test(args)) && path && path !== '.' && !posix.extname(path)) yield path + '/'
  }
}

const EXTENSIONS = ['.mjs', '.js', '.jsx', '.cjs', '.ts', '.tsx', '.json']

function* pathCandidates(file, raw) {
  // 支持模板开头的仓库根和 import 的查询参数。firstSeen 等 src/x.mjs#symbol 是符号锚点。
  const ref = raw.replace(/^\$\{[^}]+\}\//, '').split('?', 1)[0]
  if (!ref || ref.startsWith('/') || ref.includes('\\')) return
  const variable = ref.indexOf('${')
  const prefix = variable < 0 ? ref : ref.slice(0, variable)
  // 普通插值消息没有目录前缀，不能把它当作对整个同级目录的读取。
  if (variable >= 0 && !prefix.includes('/')) return
  const path = variable < 0 ? ref : prefix.slice(0, prefix.lastIndexOf('/') + 1)
  const dir = posix.dirname(file)
  for (let target of [posix.join(dir, path), posix.normalize(path)]) {
    if (target.startsWith('../') || target.startsWith('/')) continue
    target = target.replace(/\/$/, '')
    // web/dist 不入库。服务端、真渲染与直接读产物的测试依赖构建入口及其源码图。
    if (/^web\/dist(?:\/|$)/.test(target)) yield 'frontend/build.mjs'
    if (path.endsWith('/')) {
      yield target + '/'
      continue
    }
    yield target
    if (!posix.extname(target) && ref.includes('/')) {
      for (const ext of EXTENSIONS) {
        yield target + ext
        yield target + '/index' + ext
      }
    }
  }
}

// 从 runner 清单出发，每个可达模块只读一次，记录「依赖文件 → 引用者」。
// 目录扫描只用于追加测试，不能靠一个目录名把未知变更当成已映射。
function dependencyGraph(root, tests, known) {
  const reachable = new Set(tests)
  const consumers = new Map()
  function link(dependency, file) {
    if (!consumers.has(dependency)) consumers.set(dependency, new Set())
    consumers.get(dependency).add(file)
  }
  for (const file of reachable) {
    if (!/\.(?:[cm]?[jt]sx?|css|html|sh)$/.test(file)) continue
    const absolute = join(root, file)
    if (!lstatSync(absolute).isFile()) throw new Error('无法静态读取依赖')
    const source = readFileSync(absolute, 'utf8')
    for (const raw of references(source)) {
      for (const target of pathCandidates(file, raw)) {
        if (target.endsWith('/')) link(target, file)
        if (known.has(target)) {
          link(target, file)
          reachable.add(target)
        }
      }
    }
  }
  return { reachable, consumers }
}

function impactedTests(tests, changed, consumers) {
  const affected = new Set(changed)
  for (const file of affected) {
    for (const user of consumers.get(file) || []) affected.add(user)
    for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) {
      for (const user of consumers.get(dir + '/') || []) affected.add(user)
    }
  }
  return tests.filter(file => affected.has(file))
}

export function selectAffectedTests({ repoRoot = process.cwd(), base, all = false } = {}) {
  const tests = collectDefaultTestFiles(repoRoot)
  const report = { base: null, changed: [], total: tests.length, files: tests, fallback: false, reason: '' }
  const fallback = reason => ({ ...report, fallback: true, reason })
  if (all) return { ...report, reason: '--all 强制全量' }
  try {
    report.base = base
      ? git(repoRoot, 'rev-parse', '--verify', '--end-of-options', base + '^{commit}').trim()
      : git(repoRoot, 'merge-base', '--all', 'HEAD', 'refs/heads/main').trim()
    if (!report.base || report.base.includes('\n')) return fallback('无法确定唯一基准提交')
    // 单端 diff 包含提交、暂存区和工作区的净变化。重命名拆成删除与新增，保留旧依赖失效的信号。
    const tracked = gitFiles(repoRoot, 'diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', report.base, '--')
    const added = gitFiles(repoRoot, 'ls-files', '--others', '--exclude-standard', '-z')
    report.changed = [...new Set([...tracked, ...added])].sort()
    const global = report.changed.find(isGlobal)
    if (global) return fallback('全局文件变更 ' + global)
    if (!report.changed.length) return { ...report, files: [], reason: '无可映射测试，未检测到变更。可用 --all 或 npm test 运行全量' }

    const known = new Set([...gitFiles(repoRoot, 'ls-files', '--cached', '-z'), ...added])
    const missing = report.changed.find(file => !known.has(file) || !lstatSync(join(repoRoot, file), { throwIfNoEntry: false })?.isFile())
    if (missing) return fallback('文件已删除、重命名或类型不明 ' + missing)
    const { reachable, consumers } = dependencyGraph(repoRoot, tests, known)
    const unknown = report.changed.find(file => !reachable.has(file))
    if (unknown) return fallback('无法映射 ' + unknown)
    const files = impactedTests(tests, report.changed, consumers)
    return files.length ? { ...report, files, reason: '按依赖图选择' } : fallback('变更未关联到可执行测试')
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
  const { files, total, fallback, reason } = report
  const hint = files.length ? '' : '。未执行测试'
  process.stderr.write('[test-affected] ' + (fallback ? '回退全量，' : '') + reason + hint + ' (' + files.length + '/' + total + ')\n')
  if (options.list) {
    for (const file of files) process.stdout.write(file + '\n')
    return 0
  }
  // 空数组传给 runTestSuite 会触发默认全量。未运行也不能作为门禁通过。
  if (!files.length) return 2
  const repoRoot = process.cwd()
  if (existsSync(join(repoRoot, 'frontend/build.mjs')) && ensureWebDist({ repoRoot, quiet: true }).action === 'failed') return 1
  return runTestSuite(files, { repoRoot })
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
