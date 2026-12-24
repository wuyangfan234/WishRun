// #359 Publish and read interactive artifacts: a directory with an index.html, copied into
// <dataDir>/artifacts/<id>/<version>/{files/,archive.zip}. Versions never change after publishing.
//
// The ZIP is written while publishing, not on download: a version is immutable, so the work is done once, a download
// is a plain file stream, and the archive always holds exactly the previewed bytes. The price is disk space for a
// second, compressed copy.
import { randomBytes } from 'node:crypto'
import { constants, readdirSync, realpathSync, renameSync, mkdirSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { isSensitiveLocalPath } from '../local-files.mjs'
import { classifyLocalFile } from '../shared/local-file-kinds.mjs'
import { within } from '../shared/safe-remove.mjs'
import { createZipWriter } from '../shared/zip.mjs'

export const ARTIFACT_LIMITS = Object.freeze({ maxFiles: 5000, maxBytes: 100 * 1024 * 1024 })
export const ARTIFACT_ENTRY = 'index.html'
export const ARTIFACT_ID_RE = /^art-[0-9a-f]{8}$/
const ARTIFACTS_DIR = 'artifacts'
const STAGING_DIR = '.staging'
const STAGING_MAX_AGE_MS = 60 * 60 * 1000
const SKIPPED_NAMES = new Set(['.git', 'node_modules', '.DS_Store'])
// Backslashes and control characters are separators or line breaks on some system that opens the ZIP.
const UNSAFE_NAME_RE = /[\\\x00-\x1f\x7f]/
const MAX_READ_BYTES = 64 * 1024
const MAX_REPORTED_REFS = 5
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)

const invalid = message => Object.assign(new Error(message), { status: 400, code: 'ARTIFACT_INVALID' })
const formatMiB = bytes => `${Math.round(bytes / 1024 / 1024 * 10) / 10} MiB`

/**
 * Resolve the directory to publish. It must lie inside `root`, the working directory of the calling session, and no
 * component below `root` may be a symlink. Returns the real path.
 */
export function resolveSourceDir(root, input) {
  if (!root) throw invalid('当前会话没有可发布的工作目录')
  const wanted = String(input || '').trim()
  if (!wanted) throw invalid('publish_artifact 需要 dir：包含 index.html 的目录')
  let realRoot
  try { realRoot = realpathSync(root) } catch { throw invalid(`会话工作目录不存在：${root}`) }
  const target = resolve(realRoot, wanted)
  const base = within(target, realRoot) ? realRoot : resolve(root)
  if (!within(target, base)) throw invalid(`只能发布会话工作目录内的目录：${root}`)
  const expected = join(realRoot, relative(base, target))
  let real
  try { real = realpathSync(expected) } catch { throw invalid(`目录不存在：${wanted}`) }
  if (real !== expected) throw invalid(`目录路径含符号链接，不能发布：${wanted}`)
  return real
}

/** List the files to publish, without following symlinks. Throws on the first thing that cannot be published. */
export async function scanSource(root, { limits = ARTIFACT_LIMITS, dataDir = '' } = {}) {
  if (!(await lstat(root)).isDirectory()) throw invalid('dir 必须是目录')
  if (dataDir && within(resolve(dataDir, ARTIFACTS_DIR), root)) throw invalid('不能发布包含内核数据的目录')
  const files = []
  const dirs = []
  let totalBytes = 0
  const walk = async parent => {
    for (const name of (await readdir(join(root, parent))).sort()) {
      if (SKIPPED_NAMES.has(name)) continue
      const path = parent ? `${parent}/${name}` : name
      const abs = join(root, path)
      const st = await lstat(abs)
      if (st.isSymbolicLink()) throw invalid(`不支持符号链接：${path}。请换成实际文件后再发布`)
      if (UNSAFE_NAME_RE.test(name)) throw invalid(`文件名含反斜杠或控制字符：${JSON.stringify(path)}`)
      if (st.isDirectory()) {
        dirs.push(path)
        if (dirs.length > limits.maxFiles) throw invalid(`目录数超过上限 ${limits.maxFiles}`)
        await walk(path)
        continue
      }
      if (!st.isFile()) throw invalid(`不是普通文件：${path}`)
      if (isSensitiveLocalPath(abs, { dataDir })) throw invalid(`疑似凭据文件，不能发布：${path}`)
      files.push({ path, size: st.size, dev: st.dev, ino: st.ino })
      totalBytes += st.size
      if (files.length > limits.maxFiles) throw invalid(`文件数超过上限 ${limits.maxFiles}`)
      if (totalBytes > limits.maxBytes) throw invalid(`总大小超过上限 ${formatMiB(limits.maxBytes)}`)
    }
  }
  await walk('')
  if (!files.some(f => f.path === ARTIFACT_ENTRY)) throw invalid(`目录根下必须有 ${ARTIFACT_ENTRY}`)
  return { files, dirs, totalBytes }
}

// The file may have been replaced since the scan. Reading through one handle, checked against the scanned inode,
// keeps a swapped-in symlink or a different file out of the artifact.
async function readScanned(root, file) {
  let handle
  try {
    handle = await open(join(root, file.path), READ_FLAGS)
    const st = await handle.stat()
    if (st.isFile() && st.dev === file.dev && st.ino === file.ino && st.size === file.size) {
      const data = await handle.readFile()
      if (data.length === file.size) return data
    }
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') throw invalid(`没有读取权限：${file.path}`)
  } finally { await handle?.close() }
  throw invalid(`发布期间文件发生变化：${file.path}。请等写入完成后重试`)
}

// Separate the tags of a page from the text inside its scripts and styles. A linear scan, not an HTML parser.
function splitHtml(html) {
  const parts = { markup: '', scripts: '', styles: '', importMaps: '' }
  const opener = /<!--|<(script|style)\b[^<>]*>/gi
  let at = 0
  for (let m = opener.exec(html); m; m = opener.exec(html)) {
    const start = opener.lastIndex
    parts.markup += html.slice(at, m.index)
    if (m[1]) {
      const closer = new RegExp(`</${m[1]}`, 'gi')
      closer.lastIndex = start
      const end = closer.exec(html)?.index ?? html.length
      parts.markup += m[0]
      const kind = m[1].toLowerCase() === 'style' ? 'styles' : /\bimportmap\b/i.test(m[0]) ? 'importMaps' : 'scripts'
      parts[kind] += `\n${html.slice(start, end)}`
      at = end
    } else {
      const end = html.indexOf('-->', start)
      at = end < 0 ? html.length : end + 3
    }
    opener.lastIndex = at
  }
  parts.markup += html.slice(at)
  return parts
}

const LOADING_TAG_RE = /<(script|link|base|img|image|use|source|video|audio|track|iframe|embed|object|input)\b([^<>]*)>/gi
const URL_ATTR_RE = /(?:^|[\s"'])(src|href|xlink:href|srcset|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi
const LOADING_REL_RE = /\brel\s*=\s*["']?[^"'>]*\b(?:stylesheet|preload|modulepreload)\b/i
const REMOTE_URL_RE = /^(?:https?:)?\/\//i
const REMOTE_IMPORT_RE = /@import\s+(?:url\(\s*)?["']?((?:https?:)?\/\/[^"')\s;]+)/gi
const REMOTE_MODULE_RE = /(?:(?:^|[;}])[ \t]*import\b[^;"'()]*|\bimport\(\s*)["']((?:https?:)?\/\/[^"']+)/gim
const REMOTE_MAPPING_RE = /:\s*"((?:https?:)?\/\/[^"\s]+)"/gi

/**
 * Resources a page would try to load from another site (`remote`) or from the root of this host (`rooted`). The
 * preview CSP blocks the first, and the second miss the artifact directory, so both would show a broken page.
 */
export function findUnbundledRefs(html) {
  const remote = new Set()
  const rooted = new Set()
  const { markup, scripts, styles, importMaps } = splitHtml(html)
  for (const [, tag, attrs] of markup.matchAll(LOADING_TAG_RE)) {
    if (tag.toLowerCase() === 'link' && !LOADING_REL_RE.test(attrs)) continue
    for (const [, name, a, b, c] of attrs.matchAll(URL_ATTR_RE)) {
      const value = (a ?? b ?? c ?? '').trim()
      const urls = name.toLowerCase() === 'srcset' ? value.split(',').map(s => s.trim().split(/\s+/)[0]) : [value]
      for (const url of urls) {
        if (REMOTE_URL_RE.test(url)) remote.add(url)
        else if (url.startsWith('/')) rooted.add(url)
      }
    }
  }
  for (const [, url] of styles.matchAll(REMOTE_IMPORT_RE)) remote.add(url)
  for (const [, url] of scripts.matchAll(REMOTE_MODULE_RE)) remote.add(url)
  for (const [, url] of importMaps.matchAll(REMOTE_MAPPING_RE)) remote.add(url)
  return { remote: [...remote], rooted: [...rooted] }
}

function assertSelfContained(path, data) {
  const { remote, rooted } = /\.html?$/i.test(path)
    ? findUnbundledRefs(data.toString('utf8'))
    : { remote: [...data.toString('utf8').matchAll(REMOTE_IMPORT_RE)].map(m => m[1]), rooted: [] }
  const list = refs => refs.slice(0, MAX_REPORTED_REFS).map(ref => ref.slice(0, 160)).join('、') + (refs.length > MAX_REPORTED_REFS ? ` 等 ${refs.length} 处` : '')
  if (remote.length) {
    throw invalid(`产物须自包含，不支持 CDN 外链。${path} 引用了外站资源：${list(remote)}。请下载到目录内，改用相对路径`)
  }
  if (rooted.length) {
    throw invalid(`${path} 使用了以 / 开头的资源路径：${list(rooted)}。预览地址不在根路径，请改用相对路径（Vite 可设 base: './'）`)
  }
}

export function createArtifactService({ db, dataDir, limits = ARTIFACT_LIMITS, now = Date.now }) {
  const rows = db?.artifacts
  const root = resolve(dataDir, ARTIFACTS_DIR)
  const staging = join(root, STAGING_DIR)
  let tail = Promise.resolve()

  // Leftovers of a kernel that died while publishing. Their names were never handed out.
  async function sweepStaging() {
    for (const name of await readdir(staging).catch(() => [])) {
      const path = join(staging, name)
      const st = await lstat(path).catch(() => null)
      if (st && now() - st.mtimeMs > STAGING_MAX_AGE_MS) await rm(path, { recursive: true, force: true })
    }
  }

  // A database restored from an older backup can lag behind the files. Skip numbers already on disk, never overwrite.
  function versionFloor(id) {
    let names = []
    try { names = readdirSync(join(root, id)) } catch {}
    return Math.max(0, ...names.filter(name => /^[1-9]\d{0,8}$/.test(name)).map(Number))
  }

  async function publishNow({ sourceDir, title, artifactId = '', signal, ...origin }) {
    const scan = await scanSource(sourceDir, { limits, dataDir })
    const at = now()
    await sweepStaging()
    const stage = join(staging, `${at}-${randomBytes(6).toString('hex')}`)
    let placed = ''
    try {
      const filesDir = join(stage, 'files')
      await mkdir(filesDir, { recursive: true })
      const archive = await open(join(stage, 'archive.zip'), 'wx')
      let archiveBytes
      try {
        const zip = createZipWriter(chunk => archive.appendFile(chunk), { mtimeMs: at })
        for (const dir of scan.dirs) {
          await mkdir(join(filesDir, dir), { recursive: true })
          await zip.addDirectory(dir)
        }
        for (const file of scan.files) {
          signal?.throwIfAborted()
          const data = await readScanned(sourceDir, file)
          if (/\.(?:html?|css)$/i.test(file.path)) assertSelfContained(file.path, data)
          await writeFile(join(filesDir, file.path), data, { flag: 'wx' })
          await zip.add(file.path, data)
        }
        archiveBytes = await zip.finish()
      } finally { await archive.close() }
      signal?.throwIfAborted()
      return rows.addVersion({
        ...origin, artifactId, title, at, archiveBytes, totalBytes: scan.totalBytes, versionFloor,
        files: scan.files.map(({ path, size }) => ({ path, size })),
        place(dir) {
          const target = join(root, dir)
          mkdirSync(dirname(target), { recursive: true })
          renameSync(stage, target)
          placed = target
        },
      })
    } catch (err) {
      await rm(placed || stage, { recursive: true, force: true })
      if (placed) await rmdir(dirname(placed)).catch(() => {}) // only when this was the first version
      throw err
    }
  }

  return {
    /** One at a time: a second publish waits, so its version number and disk use follow the first. */
    publish(input) {
      const run = tail.then(() => publishNow(input))
      tail = run.catch(() => {})
      return run
    },
    list: rows.list,
    topics: rows.topics,
    get: rows.get,
    versions: rows.versions,
    getVersion: rows.getVersion,
    files: rows.files,

    /** First 64 KiB of a published text file, or null when the version has no such file. */
    async readText(artifactId, version, path) {
      const file = rows.files(artifactId, version).find(f => f.path === path)
      if (!file) return null
      const { kind } = classifyLocalFile(path)
      if (['image', 'pdf', 'audio', 'video', 'binary'].includes(kind) && !/\.svg$/i.test(path)) return { ...file, binary: true }
      const data = await readFile(join(root, artifactId, String(version), 'files', path))
      return { ...file, text: data.subarray(0, MAX_READ_BYTES).toString('utf8'), truncated: data.length > MAX_READ_BYTES }
    },

    /** Absolute path and stat of a file of one version, or null. `segments` come decoded from a URL. */
    async pageFile(artifactId, version, segments) {
      if (!ARTIFACT_ID_RE.test(artifactId) || !Number.isSafeInteger(version)) return null
      if (segments.some(s => !s || s === '.' || s === '..' || s.includes('/') || UNSAFE_NAME_RE.test(s))) return null
      const path = join(root, artifactId, String(version), 'files', ...segments)
      const st = await lstat(path).catch(() => null)
      return st && (st.isFile() || st.isDirectory()) ? { path, size: st.size, directory: st.isDirectory() } : null
    },

    async archiveFile(artifactId, version) {
      if (!rows.getVersion(artifactId, version)) return null
      const path = join(root, artifactId, String(version), 'archive.zip')
      const st = await stat(path).catch(() => null)
      return st?.isFile() ? { path, size: st.size } : null
    },
  }
}
