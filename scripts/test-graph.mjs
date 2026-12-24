// #367 静态依赖图：从测试文件出发，记录每个仓库文件被谁引用。不执行源码。
// 选测（scripts/test-affected.mjs）和结果缓存（scripts/test-cache.mjs）共用，松紧不同：
//   test-affected  产品源码和下面登记的清单文件里，只认真正加载或读取文件的写法。只是提到一个路径不算依赖，否则改动
//                  任何一个被列出的文件都会牵连所有用到这份清单的测试。
//   test-cache     任何看起来像路径的字符串都算。多算只会少命中，漏算会把过期结果当成有效。
// 测试、测试辅助模块和其余脚本两边都从宽：它们常把路径写成普通字符串再读取。
import { lstatSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'

const LITERAL = /(['"\x60])([^'"\x60\r\n]+)\1/g
const EXTENSIONS = ['.mjs', '.js', '.jsx', '.cjs', '.ts', '.tsx', '.json']
export const BUNDLE_ENTRY = 'frontend/build.mjs'

// 同时覆盖 import/export、new URL、readFile、传给 import(path) 的字符串及子进程脚本。
// 字符串出现在注释或断言里也可多选，不能因此漏掉运行时才加载的文件。
function* references(source) {
  const scans = /\breaddir(?:Sync)?\s*\(/.test(source)
  for (const [, , path] of source.matchAll(LITERAL)) {
    if (!/^\.{1,2}\/?$/.test(path)) yield path
  }
  if (scans) {
    for (const [, dir] of source.matchAll(/\b(?:URL|readdirSync|readdir)\(\s*['"]([^'"\r\n]+)['"]/g)) {
      if (!posix.extname(dir)) yield dir + '/'
    }
  }
  yield* joined(source, scans)
}

// join(root, 'src', 'core', 'index.mjs') 等分段相对路径。
function* joined(source, scans) {
  for (const [, args] of source.matchAll(/\b(?:join|resolve)\s*\(([^;()]*?(?:\(\)[^;()]*)?)\)/g)) {
    const parts = Array.from(args.matchAll(LITERAL), match => match[2])
    const path = parts.join('/')
    if (parts.length > 1) yield path
    // join(root, 'src', file) 只能定位目录。
    if ((scans || /,\s*[\w$.]+\s*$/.test(args)) && path && path !== '.' && !posix.extname(path)) yield path + '/'
  }
}

// 只认加载或读取：import / export from、import()、new URL()，以及直接写进读文件、起进程或拼路径调用里的字符串。
const LOADS = [
  /\b(?:import|export)\b[^'"\x60;]*?\bfrom\s*(['"])([^'"\r\n]+)\1/g,
  /\bimport\s*\(?\s*(['"\x60])([^'"\x60\r\n]+)\1/g,
  /\b(?:URL|require|(?:join|resolve)|(?:read|readdir|stat|lstat|exists|copy|cp|open|spawn|exec|fork)\w*)\s*\([^'"\x60;()]*(['"\x60])([^'"\x60\r\n]+)\1/g,
  /\bargs\s*:\s*\[[^'"\x60\]]*(['"\x60])([^'"\x60\r\n]+)\1/g,
]
function* loads(source) {
  for (const rule of LOADS) for (const match of source.matchAll(rule)) if (!/^\.{1,2}\/?$/.test(match[2])) yield match[2]
  yield* joined(source, /\breaddir(?:Sync)?\s*\(/.test(source))
}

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
    if (/^web\/dist(?:\/|$)/.test(target)) yield BUNDLE_ENTRY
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

// 列着大量仓库路径但不读取它们的脚本。
const PATH_LISTS = new Set([
  'scripts/export-public-tree.mjs', 'scripts/test-affected.mjs', 'scripts/test-areas.mjs', 'scripts/test-cache.mjs', 'scripts/test-tiers.mjs',
])
const onlyLoads = file => PATH_LISTS.has(file) || (/^(?:src|frontend\/src)\/|^main\.mjs$/.test(file) && /\.(?:[cm]?[jt]sx?)$/.test(file))

/**
 * 从测试清单出发，每个可达文件只读一次。`known` 是仓库现有文件的集合。
 *   links      文件 → 它引用的仓库文件
 *   consumers  文件或目录（以 / 结尾）→ 引用者
 *   sources    文件 → 内容
 */
export function dependencyGraph(root, tests, known, { strict = false } = {}) {
  const links = new Map()
  const consumers = new Map()
  const sources = new Map()
  const reachable = new Set(tests)
  const link = (dependency, file) => {
    if (!consumers.has(dependency)) consumers.set(dependency, new Set())
    consumers.get(dependency).add(file)
  }
  for (const file of reachable) {
    links.set(file, new Set())
    if (!/\.(?:[cm]?[jt]sx?|css|html|sh|py)$/.test(file)) continue
    const absolute = join(root, file)
    if (!lstatSync(absolute).isFile()) throw new Error('无法静态读取依赖')
    const source = readFileSync(absolute, 'utf8')
    sources.set(file, source)
    for (const raw of strict && onlyLoads(file) ? loads(source) : references(source)) {
      for (const target of pathCandidates(file, raw)) {
        if (target.endsWith('/')) {
          link(target, file)
          links.get(file).add(target)
        }
        if (known.has(target) && target !== file) {
          link(target, file)
          links.get(file).add(target)
          reachable.add(target)
        }
      }
    }
  }
  return { reachable, links, consumers, sources }
}
