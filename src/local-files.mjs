// Safe read-only local file proxy (same-origin across localhost, LAN, Tailscale, and HTTPS tunnels)
// plus write-time materialization of local images referenced by Markdown documents / replies into
// permanent content-addressed attachments (/api/attachments/<id>).
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  ALLOWED_ATTACHMENT_MIMES,
  MAX_ATTACHMENT_BYTES,
  sanitizeOriginalName,
  storeAttachment,
} from './attachments.mjs'
import { ADHOC_WORKSPACE_KEY_RE } from './core/project-setup.mjs'
import { ERROR_CODES } from './shared/errors.mjs'
import {
  classifyLocalFile,
  isHostLocalRef,
  splitLocalRef,
} from './shared/local-file-kinds.mjs'

const MAX_BYTES_BY_KIND = Object.freeze({
  image: 25 * 1024 * 1024,    // 25 MiB
  markdown: MAX_ATTACHMENT_BYTES, // #75: same as the upload limit (50 MiB) so an uploadable .md also previews
  csv: 15 * 1024 * 1024,      // 15 MiB
  text: 15 * 1024 * 1024,     // 15 MiB
  html: 15 * 1024 * 1024,     // 15 MiB
  pdf: 64 * 1024 * 1024,      // 64 MiB
  audio: 128 * 1024 * 1024,   // 128 MiB
  video: 512 * 1024 * 1024,   // 512 MiB
  binary: 200 * 1024 * 1024,  // 200 MiB
})

export const MAX_META_PREVIEW_BYTES = 512 * 1024 // 512 KiB UTF-8 inline text preview

const SENSITIVE_HOME_SUBDIRS = Object.freeze([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.claude',
  '.gemini',
  '.codex',
  '.config/gh',
  '.config/gcloud',
  'Library/Keychains',
])

/**
 * Machine-local additions to the sensitive list (e.g. a private gateway's credential directory under ~/.config).
 * Read from `INFINITE_CODE_EXTRA_SENSITIVE_DIRS` (PATH-delimited) and from `$INFINITE_CODE_HOME/sensitive-dirs`
 * (default `~/.infinite-code/sensitive-dirs`; one path per line, `#` comments). Each entry is relative to the home
 * directory, or absolute, or `~/`-prefixed. Default: empty. Read once per process per source; restart to pick up edits.
 */
const extraSensitiveCache = new Map()
export function localSensitiveDirs(env = process.env) {
  const file = join(String(env.INFINITE_CODE_HOME || '').trim() || join(homedir(), '.infinite-code'), 'sensitive-dirs')
  const fromEnv = String(env.INFINITE_CODE_EXTRA_SENSITIVE_DIRS || '')
  const key = `${fromEnv}\0${file}`
  if (extraSensitiveCache.has(key)) return extraSensitiveCache.get(key)
  const entries = fromEnv.split(delimiter)
  try {
    if (existsSync(file)) entries.push(...readFileSync(file, 'utf8').split(/\r?\n/).map(l => l.replace(/#.*$/, '')))
  } catch {}
  const list = Object.freeze([...new Set(entries.map(e => e.trim()).filter(Boolean))])
  extraSensitiveCache.set(key, list)
  return list
}

/**
 * Machine-local additions to the default read roots (e.g. a NAS mount under the home directory).
 * Read from `$INFINITE_CODE_HOME/read-roots` (default `~/.infinite-code/read-roots`; one path per line, `#` comments).
 * Each entry is relative to the home directory, or absolute, or `~/`-prefixed. Default: empty. Read once per process;
 * restart to pick up edits. `INFINITE_CODE_EXTRA_FILE_ROOTS` (PATH-delimited, absolute or `~/`) is the env-var entry.
 */
const extraReadRootsCache = new Map()
export function localReadRoots(env = process.env) {
  const file = join(String(env.INFINITE_CODE_HOME || '').trim() || join(homedir(), '.infinite-code'), 'read-roots')
  if (extraReadRootsCache.has(file)) return extraReadRootsCache.get(file)
  let entries = []
  try {
    if (existsSync(file)) entries = readFileSync(file, 'utf8').split(/\r?\n/).map(l => l.replace(/#.*$/, ''))
  } catch {}
  const list = Object.freeze([...new Set(entries.map(e => e.trim()).filter(Boolean))])
  extraReadRootsCache.set(file, list)
  return list
}

const SENSITIVE_ABS_PREFIXES = Object.freeze([
  ...(process.platform === 'win32' ? [process.env.SystemRoot || 'C:\\Windows'] : []),
  '/etc',
  '/private/etc',
  '/System',
  '/proc',
])

const SENSITIVE_EXACT_NAMES = new Set([
  '.env',
  '.envrc',
  '.dev.vars',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  'oauth_creds.json',
  'auth.json',
  'auth-state.json',
  'credentials.json',
  'master.key',
  'shadow',
  'sudoers',
])

const SENSITIVE_ENV_ALLOW_RE = /^\.env\.(?:example|sample|template|dist)$/i
const SENSITIVE_NAME_RE = /(?:^|[._-])(?:credentials?|oauth[_-]?creds?|secrets?|keystore|private[_-]?key)(?:[._-]|$)/i
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|kdbx|mobileprovision)$/i
const SSH_KEY_RE = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-][a-z0-9._-]+)?$/i
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

function normFs(p) {
  return CASE_INSENSITIVE_FS ? String(p || '').toLowerCase() : String(p || '')
}

function makeFileError(message, { status = 400, code = ERROR_CODES.ATTACHMENT_INVALID, reason = 'invalid' } = {}) {
  return Object.assign(new Error(message), { status, code, reason })
}

function isInsideRoot(target, root) {
  if (!target || !root) return false
  const t = normFs(target)
  const r = normFs(root)
  if (r.endsWith(sep)) return t.startsWith(r)
  return t === r || t.startsWith(r + sep)
}

function tryRealpath(p) {
  try {
    const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync
    return fn(resolve(p))
  } catch {
    return ''
  }
}

function canonicalizeMissingPath(targetPath) {
  const abs = resolve(targetPath)
  const tail = []
  let cur = abs
  while (true) {
    const real = tryRealpath(cur)
    if (real) return tail.length ? join(real, ...tail.reverse()) : real
    const parent = dirname(cur)
    if (parent === cur) return abs
    tail.push(basename(cur))
    cur = parent
  }
}

export function isSensitiveLocalPath(realPath, { homeDir = homedir(), dataDir = '' } = {}) {
  const target = resolve(String(realPath || ''))
  const canonTarget = canonicalizeMissingPath(target)
  const targets = canonTarget && normFs(canonTarget) !== normFs(target) ? [target, canonTarget] : [target]
  const matchesRoot = root => targets.some(t => isInsideRoot(t, root))
  for (const prefix of SENSITIVE_ABS_PREFIXES) {
    if (matchesRoot(resolve(prefix))) return true
  }
  const realHome = tryRealpath(homeDir) || resolve(homeDir)
  for (const rel of [...SENSITIVE_HOME_SUBDIRS, ...localSensitiveDirs()]) {
    const abs = resolve(realHome, expandTilde(rel, realHome))
    if (matchesRoot(abs)) return true
    const realSub = tryRealpath(abs)
    if (realSub && matchesRoot(realSub)) return true
  }
  if (dataDir) {
    const realData = tryRealpath(dataDir) || resolve(dataDir)
    const dbBase = normFs(join(realData, 'infinite-code.sqlite'))
    if (targets.some(t => { const nt = normFs(t); return nt === dbBase || nt.startsWith(`${dbBase}-`) })) return true
    for (const dirPath of [join(realData, 'auth'), join(realData, '.migration'), join(realData, 'backups'), resolve(realData, '..', 'backups')]) {
      if (matchesRoot(dirPath)) return true
      const realDir = tryRealpath(dirPath)
      if (realDir && matchesRoot(realDir)) return true
    }
  }
  for (const t of targets) {
    const name = basename(t)
    const lower = name.toLowerCase()
    if (/^infinite-code\.sqlite(?:-(?:wal|shm|journal))?$/i.test(name)) return true
    if (SENSITIVE_EXACT_NAMES.has(lower)) return true
    if (lower.startsWith('.env.') && !SENSITIVE_ENV_ALLOW_RE.test(lower)) return true
    if (SENSITIVE_EXT_RE.test(lower)) return true
    if (SSH_KEY_RE.test(lower)) return true
    if (SENSITIVE_NAME_RE.test(lower) && /\.(?:json|ya?ml|toml|ini|conf|cfg|txt|env|plist)$/i.test(lower)) return true
  }
  return false
}

export function resolveAllowedReadRoots({
  db = null,
  dataDir = '',
  workspaceDir = '',
  homeDir = homedir(),
  extraRoots = null,
} = {}) {
  const candidates = []
  const seen = new Set()
  const addReal = real => {
    const key = normFs(real)
    if (real && !seen.has(key)) {
      seen.add(key)
      candidates.push(real)
    }
  }
  const push = p => {
    const s = String(p || '').trim()
    if (s) addReal(tryRealpath(expandTilde(s, homeDir)))
  }

  if (db?.listProjects) {
    try {
      for (const proj of db.listProjects()) {
        if (proj?.repoPath) push(proj.repoPath)
      }
    } catch {}
  }
  if (workspaceDir) push(workspaceDir)
  if (dataDir) {
    push(join(dataDir, 'worktrees'))
    push(join(dataDir, 'attachments'))
    push(join(dataDir, 'logs'))
    push(resolve(dataDir, '..', 'logs'))
  }

  // Only infer literal, direct child directories. Check the entry before following any link.
  const dataParent = dataDir && resolve(dataDir, '..')
  const kernelHome = expandTilde(process.env.INFINITE_CODE_HOME || '', homeDir)
  const dataBase = dataParent && tryRealpath(dataParent)
  const homeBase = kernelHome && tryRealpath(kernelHome)
  const realData = dataDir && canonicalizeMissingPath(dataDir)
  const realHome = homeDir && canonicalizeMissingPath(homeDir)
  const reserved = [realData, realHome, dataBase, homeBase].filter(Boolean)
  const pushDeliveryRoot = (parent, base, name) => {
    if (!base) return
    const candidate = join(parent, name)
    try {
      if (!lstatSync(candidate).isDirectory()) return
    } catch {
      return
    }
    const real = tryRealpath(candidate)
    if (!real || normFs(dirname(real)) !== normFs(base) || normFs(basename(real)) !== name) return

    // A workspace may live under its own base and the user's home, but must never
    // contain a reserved directory or be inside data or a different kernel base.
    if (reserved.some(dir => isInsideRoot(dir, real))) return
    if (isInsideRoot(real, realData)) return
    if ([dataBase, homeBase].some(dir => normFs(dir) !== normFs(base) && isInsideRoot(real, dir))) return
    addReal(real)
  }
  pushDeliveryRoot(dataParent, dataBase, 'workspace')
  pushDeliveryRoot(dataParent, dataBase, 'chief-workspace')
  pushDeliveryRoot(kernelHome, homeBase, 'workspace')

  const defaultHomeDirs = [
    'projects',
    '.hermes/cache',
    '.hermes/workspace',
    '.hermes/skills',
    '.hermes-web-ui/plugins/global/plugin-data',
    'Documents',
    'Desktop',
    'Downloads',
    'Pictures',
  ]
  for (const rel of defaultHomeDirs) push(join(homeDir, rel))
  for (const rel of localReadRoots()) push(isAbsolute(rel) || rel === '~' || rel.startsWith('~/') || rel.startsWith('~' + sep) ? rel : join(homeDir, rel))
  push(tmpdir())
  if (process.platform !== 'win32') {
    push('/tmp')
    push('/private/tmp')
  }

  const envExtra = String(process.env.INFINITE_CODE_EXTRA_FILE_ROOTS || '')
    .split(delimiter)
    .map(s => s.trim())
    .filter(Boolean)
  for (const p of envExtra) push(p)
  if (Array.isArray(extraRoots)) {
    for (const p of extraRoots) push(p)
  }
  return candidates
}

function expandTilde(p, homeDir) {
  if (p === '~') return homeDir
  if (p.startsWith('~/') || p.startsWith('~' + sep)) return join(homeDir, p.slice(2))
  return p
}

// Use one separator for traversal checks. file:///C:/… yields /C:/… from URL.pathname.
// Reject UNC/device namespaces, drive-relative paths, alternate data streams and Win32 filename aliases.
export function localRequestPath(value, platform = process.platform) {
  if (!value || value.includes('\0')) return ''
  if (platform !== 'win32') return value.includes('\\') ? '' : value
  const path = value.replaceAll('\\', '/').replace(/^\/(?=[a-z]:\/)/i, '')
  if (path.startsWith('//') || path.replace(/^[a-z]:\//i, '').includes(':')) return ''
  if (path.split('/').some(seg => seg !== '.' && seg !== '..' && (/[. ]$/.test(seg) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(seg)))) return ''
  return path
}

function contentDisposition(disposition, filename, fallbackExt) {
  const safe = sanitizeOriginalName(filename, fallbackExt || '.bin')
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || `file${fallbackExt || ''}`
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/**
 * Validate and resolve a local (or project/base-relative) file request down to an atomic, non-symlink real path.
 * Always enforces `realpathSync` containment under allowed roots AND blocks sensitive credential/system files.
 */
export function resolveSafeLocalFile({
  rawPath,
  literal = false,
  base = '',
  projectId = '',
  db = null,
  dataDir = '',
  workspaceDir = '',
  homeDir = homedir(),
  extraRoots = null,
  allowedRoots = null,
} = {}) {
  // A directory listing supplies a literal relative filename, including any '#' or '?'.
  const split = literal && base && rawPath?.startsWith('./') ? { path: rawPath } : splitLocalRef(rawPath)
  if (!split || !split.path) {
    throw makeFileError('缺少或非法的文件路径', { status: 400, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'invalid' })
  }
  const reqPath = localRequestPath(split.path)
  if (!reqPath) {
    throw makeFileError('文件路径包含非法字符', { status: 400, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'invalid' })
  }

  const roots = Array.isArray(allowedRoots)
    ? allowedRoots
    : resolveAllowedReadRoots({ db, dataDir, workspaceDir, homeDir, extraRoots })

  let candidate = ''
  let pinnedProjectRoot = ''

  if (reqPath.startsWith('~/') || reqPath === '~' || isAbsolute(reqPath)) {
    candidate = resolve(expandTilde(reqPath, homeDir))
  } else if (base) {
    const basePath = localRequestPath(splitLocalRef(base)?.path)
    if (!basePath) {
      throw makeFileError('基准目录路径非法', { status: 400, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'invalid' })
    }
    const baseExpanded = resolve(expandTilde(basePath, homeDir))
    const baseReal = tryRealpath(baseExpanded)
    if (!baseReal || !roots.some(r => isInsideRoot(baseReal, r))) {
      throw makeFileError('基准目录不在允许只读访问的工作目录内', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'outside_root' })
    }
    let baseDirReal = baseReal
    try {
      const bst = fstatPathNoFollow(baseReal)
      if (bst && !bst.isDirectory()) baseDirReal = dirname(baseReal)
    } catch {}
    // Keep relative links in nested Markdown previews inside the original card or topic
    // (both admin `<workspace>/adhoc/<key>` and per-account `<workspace>/accounts/<accountId>/adhoc/<key>`).
    const workspace = workspaceDir || db?.getAdhocProject?.()?.repoPath
    const root = workspace && tryRealpath(workspace)
    let adhocScope = null
    if (workspace) {
      const normBase = normFs(baseExpanded)
      for (const dir of [workspace, root].filter(Boolean)) {
        const direct = resolve(dir, 'adhoc')
        if (normBase.startsWith(normFs(direct) + sep)) {
          adhocScope = { base: direct, prefix: ['adhoc'] }
          break
        }
        const accountsDir = resolve(dir, 'accounts')
        if (normBase.startsWith(normFs(accountsDir) + sep)) {
          const rest = relative(accountsDir, baseExpanded).split(sep)
          if (rest.length >= 3 && ADHOC_WORKSPACE_KEY_RE.test(rest[0]) && rest[1] === 'adhoc') {
            adhocScope = { base: resolve(accountsDir, rest[0], 'adhoc'), prefix: ['accounts', rest[0], 'adhoc'] }
            break
          }
        }
      }
    }
    const subdir = adhocScope && relative(adhocScope.base, baseExpanded)
    const key = subdir && subdir.split(sep)[0]
    if (key && ADHOC_WORKSPACE_KEY_RE.test(key)) {
      if (!root || normFs(baseReal) !== normFs(join(root, ...adhocScope.prefix, subdir)) || baseDirReal !== baseReal || reqPath.split('/').includes('..')) {
        throw makeFileError('临时任务相对路径越界或目录无效', { status: 403, reason: 'outside_root' })
      }
      pinnedProjectRoot = join(root, ...adhocScope.prefix, key)
    }
    candidate = resolve(baseDirReal, reqPath)
  } else if (projectId) {
    const project = db?.getProject?.(String(projectId).trim())
    if (!project?.repoPath) {
      throw makeFileError('关联项目不存在或未绑定本地仓库路径', { status: 404, code: ERROR_CODES.ATTACHMENT_NOT_FOUND, reason: 'not_found' })
    }
    pinnedProjectRoot = tryRealpath(expandTilde(String(project.repoPath).trim(), homeDir))
    if (!pinnedProjectRoot) {
      throw makeFileError('项目仓库目录不可访问', { status: 404, code: ERROR_CODES.ATTACHMENT_NOT_FOUND, reason: 'not_found' })
    }
    if (reqPath.split('/').some(seg => seg === '..')) {
      throw makeFileError('相对仓库路径不允许向上越界', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'outside_root' })
    }
    candidate = resolve(pinnedProjectRoot, reqPath)
  } else {
    throw makeFileError('相对路径文件需要关联项目或基准文档目录', { status: 400, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'missing_base' })
  }

  // Reject sensitive paths even before checking existence so callers cannot probe whether a secret file exists.
  if (isSensitiveLocalPath(candidate, { homeDir, dataDir })) {
    throw makeFileError('出于安全策略，禁止通过网页读取凭据或敏感系统文件', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'sensitive' })
  }

  const realPath = tryRealpath(candidate)
  if (!realPath) {
    let cur = resolve(candidate)
    while (!tryRealpath(cur)) {
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          throw makeFileError('目标符号链接无效或越界，已拒绝读取', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'outside_root' })
        }
      } catch (err) {
        if (err?.status === 403) throw err
        if (err?.code === 'ELOOP') {
          throw makeFileError('目标符号链接无效或越界，已拒绝读取', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'outside_root' })
        }
      }
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    const logicalReal = canonicalizeMissingPath(candidate)
    if (isSensitiveLocalPath(logicalReal, { homeDir, dataDir })) {
      throw makeFileError('出于安全策略，禁止通过网页读取凭据或敏感系统文件', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'sensitive' })
    }
    if (pinnedProjectRoot ? !isInsideRoot(logicalReal, pinnedProjectRoot) : !roots.some(r => isInsideRoot(logicalReal, r))) {
      throw makeFileError('文件路径不在允许只读访问的工作目录内', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'outside_root' })
    }
    throw makeFileError('原文件已不存在，可能随临时目录或 worktree 被清理', { status: 404, code: ERROR_CODES.ATTACHMENT_NOT_FOUND, reason: 'not_found' })
  }

  if (isSensitiveLocalPath(realPath, { homeDir, dataDir })) {
    throw makeFileError('出于安全策略，禁止通过网页读取凭据或敏感系统文件', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'sensitive' })
  }
  if (pinnedProjectRoot) {
    if (base && normFs(realPath) !== normFs(candidate)) {
      throw makeFileError('临时任务相对路径不允许通过软链读取', { status: 403, reason: 'outside_root' })
    }
    if (!isInsideRoot(realPath, pinnedProjectRoot)) {
      throw makeFileError('目标文件软链超出项目仓库目录，已拒绝读取', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'outside_root' })
    }
  } else if (!roots.some(r => isInsideRoot(realPath, r))) {
    throw makeFileError('文件路径不在允许只读访问的工作目录内', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'outside_root' })
  }

  const info = classifyLocalFile(basename(realPath))
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0)
  let fd = -1
  let stat
  try {
    fd = openSync(realPath, flags)
    stat = fstatSync(fd)
  } catch (err) {
    if (fd >= 0) { try { closeSync(fd) } catch {} }
    if (err?.code === 'ELOOP') {
      throw makeFileError('检测到并发符号链接变更，已拒绝读取', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'outside_root' })
    }
    if (err?.code === 'ENXIO') {
      throw makeFileError('目标路径是目录或非普通文件，无法直接预览', { status: 400, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'not_file' })
    }
    if (err?.code === 'ENOENT') {
      throw makeFileError('原文件已不存在，可能随临时目录或 worktree 被清理', { status: 404, code: ERROR_CODES.ATTACHMENT_NOT_FOUND, reason: 'not_found' })
    }
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      throw makeFileError('当前服务进程无权读取该文件', { status: 403, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'permission' })
    }
    throw makeFileError(`读取文件失败: ${err?.message || err}`, { status: 500, code: ERROR_CODES.RPC_INTERNAL_ERROR, reason: 'io' })
  }

  if (!stat.isFile()) {
    try { closeSync(fd) } catch {}
    throw makeFileError('目标路径是目录或非普通文件，无法直接预览', { status: 400, code: ERROR_CODES.ATTACHMENT_INVALID, reason: 'not_file' })
  }

  const maxBytes = MAX_BYTES_BY_KIND[info.kind] || MAX_BYTES_BY_KIND.binary
  if (stat.size > maxBytes) {
    try { closeSync(fd) } catch {}
    const mb = Math.round(maxBytes / (1024 * 1024))
    throw makeFileError(`文件超过 ${mb} MB 在线传输上限`, { status: 413, code: ERROR_CODES.ATTACHMENT_TOO_LARGE, reason: 'too_large' })
  }

  const name = basename(realPath)
  const realHome = homeDir ? (tryRealpath(homeDir) || resolve(homeDir)) : ''
  const displayPath = realHome && isInsideRoot(realPath, realHome) && realPath.length >= realHome.length
    ? `~${realPath.slice(realHome.length)}`
    : realPath
  const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`

  return {
    fd,
    realPath,
    dirPath: dirname(realPath),
    displayPath,
    name,
    ext: info.ext || extname(name).toLowerCase(),
    kind: info.kind,
    mime: info.mime,
    label: info.label,
    materializable: Boolean(info.materializable),
    size: stat.size,
    mtimeMs: Math.trunc(stat.mtimeMs),
    etag,
  }
}

function fstatPathNoFollow(realPath) {
  // Use lstatSync so symlinks are never dereferenced and FIFOs/devices can never block the event loop.
  return lstatSync(realPath)
}

function buildLocalFileHeaders(entry, { download = false } = {}) {
  const isUtf8Text = entry.kind === 'markdown' || entry.kind === 'csv' || entry.kind === 'text' || entry.kind === 'html'
  // Never serve script/stylesheet/XML code files as executable MIME types (blocks classic cross-site <script> XSSI).
  const safeTextMime = entry.kind === 'text'
    ? (entry.mime === 'application/json' ? 'application/json' : 'text/plain')
    : entry.mime
  const headers = {
    'content-type': isUtf8Text ? `${safeTextMime}; charset=utf-8` : entry.mime,
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'private, no-cache',
    etag: entry.etag,
    'accept-ranges': 'bytes',
  }
  if (download || entry.kind === 'binary') {
    headers['content-disposition'] = contentDisposition('attachment', entry.name, entry.ext)
    headers['content-security-policy'] = "sandbox; default-src 'none'"
    return headers
  }
  if (entry.mime === 'image/svg+xml') {
    headers['content-disposition'] = contentDisposition('inline', entry.name, '.svg')
    headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
    return headers
  }
  if (entry.kind === 'html') {
    // Opaque sandbox guarantees an arbitrary local HTML file can never run JS against infinite-code's origin.
    headers['content-disposition'] = contentDisposition('inline', entry.name, '.html')
    headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:"
    return headers
  }
  if (entry.kind === 'pdf') {
    headers['content-disposition'] = contentDisposition('inline', entry.name, '.pdf')
    headers['content-security-policy'] = "default-src 'none'; object-src 'self'"
    return headers
  }
  if (entry.kind === 'image' || entry.kind === 'video' || entry.kind === 'audio') {
    headers['content-disposition'] = contentDisposition('inline', entry.name, entry.ext)
    return headers
  }
  // Plain text / markdown / code / csv fetched inline by the preview drawer or viewed raw safely
  headers['content-disposition'] = contentDisposition('inline', entry.name, entry.ext || '.txt')
  headers['content-security-policy'] = "sandbox; default-src 'none'"
  return headers
}

/** Parse a single HTTP byte range header. Returns `{ start, end }`, `'unsatisfiable'`, or `null` (ignore range). */
export function parseByteRange(rangeHeader, totalSize) {
  const raw = String(rangeHeader || '').trim()
  if (!raw || !/^bytes=/i.test(raw)) return null
  const spec = raw.slice(6).trim()
  if (!spec || spec.includes(',')) return null
  const m = /^(\d*)-(\d*)$/.exec(spec)
  if (!m) return null
  if (m[1] === '' && m[2] === '') return null
  if (totalSize <= 0) return 'unsatisfiable'
  let start
  let end
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? totalSize - 1 : Math.min(totalSize - 1, Number(m[2]))
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
      return 'unsatisfiable'
    }
  }
  return { start, end }
}

function readPreviewText(fd, totalSize) {
  const toRead = Math.min(totalSize, MAX_META_PREVIEW_BYTES)
  if (toRead <= 0) return { text: '', truncated: false, isBinaryContent: false }
  const buf = Buffer.allocUnsafe(toRead)
  let offset = 0
  while (offset < toRead) {
    const n = readSync(fd, buf, offset, toRead - offset, offset)
    if (n <= 0) break
    offset += n
  }
  const slice = buf.subarray(0, offset)
  const probeLen = Math.min(slice.length, 4096)
  for (let i = 0; i < probeLen; i += 1) {
    if (slice[i] === 0) return { text: '', truncated: false, isBinaryContent: true }
  }
  return {
    text: slice.toString('utf8'),
    truncated: totalSize > offset,
    isBinaryContent: false,
  }
}

export function serveLocalFileRequest(req, res, url, { db, dataDir = '', workspaceDir = '', homeDir = homedir(), extraRoots = null, sendJson }) {
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    return sendJson(res, 403, {
      ok: false,
      error: '禁止跨站请求读取本地文件',
      code: ERROR_CODES.HTTP_ORIGIN_FORBIDDEN,
      reason: 'cross_site',
    })
  }
  let entry
  try {
    entry = resolveSafeLocalFile({
      rawPath: url.searchParams.get('path'),
      literal: url.searchParams.get('literal') === '1',
      base: url.searchParams.get('base') || '',
      projectId: url.searchParams.get('projectId') || '',
      db,
      dataDir,
      workspaceDir,
      homeDir,
      extraRoots,
    })
  } catch (err) {
    const status = err?.status || 400
    return sendJson(res, status, {
      ok: false,
      error: String(err?.message || err),
      code: typeof err?.code === 'string' && err.code ? err.code : ERROR_CODES.ATTACHMENT_INVALID,
      reason: err?.reason || 'error',
    })
  }

  const wantsMeta = url.searchParams.get('meta') === '1'
  if (wantsMeta) {
    try {
      const payload = {
        ok: true,
        name: entry.name,
        ext: entry.ext,
        kind: entry.kind,
        mime: entry.mime,
        label: entry.label,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        displayPath: entry.displayPath,
        dirPath: entry.dirPath,
      }
      if (entry.kind === 'markdown' || entry.kind === 'csv' || entry.kind === 'text' || entry.kind === 'html') {
        const preview = readPreviewText(entry.fd, entry.size)
        if (preview.isBinaryContent) {
          payload.kind = 'binary'
        } else {
          payload.text = preview.text
          payload.truncated = preview.truncated
        }
      }
      return sendJson(res, 200, payload)
    } finally {
      try { closeSync(entry.fd) } catch {}
    }
  }

  const download = url.searchParams.get('download') === '1'
  const headers = buildLocalFileHeaders(entry, { download })
  const inm = String(req.headers['if-none-match'] || '').trim()
  if (inm && inm === entry.etag && !req.headers.range) {
    try { closeSync(entry.fd) } catch {}
    res.writeHead(304, headers)
    res.end()
    return
  }

  const parsedRange = !download ? parseByteRange(req.headers.range, entry.size) : null
  if (parsedRange === 'unsatisfiable') {
    try { closeSync(entry.fd) } catch {}
    res.writeHead(416, {
      ...headers,
      'content-range': `bytes */${entry.size}`,
      'content-length': '0',
    })
    res.end()
    return
  }

  const isPartial = Boolean(parsedRange)
  const start = isPartial ? parsedRange.start : 0
  const end = isPartial ? parsedRange.end : Math.max(0, entry.size - 1)
  const contentLength = entry.size === 0 ? 0 : (end - start + 1)
  const statusCode = isPartial ? 206 : 200
  const outHeaders = {
    ...headers,
    'content-length': String(contentLength),
    ...(isPartial ? { 'content-range': `bytes ${start}-${end}/${entry.size}` } : {}),
  }

  if (req.method === 'HEAD' || contentLength === 0) {
    try { closeSync(entry.fd) } catch {}
    res.writeHead(statusCode, outHeaders)
    res.end()
    return
  }

  let stream
  try {
    stream = createReadStream(null, { fd: entry.fd, start, end, autoClose: true })
  } catch (err) {
    try { closeSync(entry.fd) } catch {}
    return sendJson(res, 500, { ok: false, error: `打开文件流失败: ${err?.message || err}`, code: ERROR_CODES.RPC_INTERNAL_ERROR })
  }

  res.writeHead(statusCode, outHeaders)
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy()
  })
  stream.on('error', () => {
    if (!res.destroyed) res.destroy()
  })
  stream.pipe(res)
}

function readBalancedParens(text, openIdx) {
  if (text[openIdx] !== '(') return null
  let depth = 0
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) { i += 1; continue }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return { raw: text.slice(openIdx + 1, i), endIdx: i + 1 }
    }
  }
  return null
}

function splitDestAndTitle(raw) {
  const s = String(raw || '').trim()
  if (!s) return { url: '', titleSuffix: '' }
  if (s.startsWith('<')) {
    const close = s.indexOf('>')
    if (close > 1) return { url: s.slice(1, close).trim(), titleSuffix: s.slice(close + 1) }
  }
  const tm = /^(.+?)\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.exec(s)
  if (tm) return { url: tm[1].trim(), titleSuffix: ` ${tm[2]}` }
  return { url: s, titleSuffix: '' }
}

function readBoundedFd(fd, maxBytes) {
  const chunks = []
  let total = 0
  const chunkSize = 64 * 1024
  while (true) {
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, maxBytes - total + 1))
    const n = readSync(fd, buf, 0, buf.length, total)
    if (n <= 0) break
    total += n
    if (total > maxBytes) return null
    chunks.push(buf.subarray(0, n))
  }
  return total > 0 ? Buffer.concat(chunks, total) : null
}

/**
 * Snapshot existing local images referenced inside Markdown (`![alt](local)` and `[label](local.png)`)
 * into content-addressed `/api/attachments/<id>` records at write time, leaving fenced code blocks,
 * inline code spans, external URLs, missing files, and sensitive paths completely untouched.
 */
export function materializeLocalImagesInMarkdown(markdown, {
  db = null,
  dataDir = '',
  projectId = '',
  baseDir = '',
  workspaceDir = '',
  homeDir = undefined,
  extraRoots = null,
  scope = 'document',
  maxImages = 32,
} = {}) {
  const input = typeof markdown === 'string' ? markdown : ''
  if (!input || !db || !dataDir || (!input.includes(']('))) return input
  try {
    const resolvedHome = homeDir ?? homedir()
    return materializeLocalImagesInner(input, { db, dataDir, projectId, baseDir, workspaceDir, homeDir: resolvedHome, extraRoots, scope, maxImages })
  } catch {
    return input
  }
}

function materializeLocalImagesInner(input, { db, dataDir, projectId, baseDir, workspaceDir, homeDir, extraRoots, scope, maxImages }) {
  const allowedRoots = resolveAllowedReadRoots({ db, dataDir, workspaceDir, homeDir, extraRoots })
  const cache = new Map() // realPath -> '/api/attachments/<id>' | ''
  let storedCount = 0

  const resolveReplacement = rawUrl => {
    const target = String(rawUrl || '').trim()
    if (!target) return ''
    if (/^(?:https?:\/\/|data:|blob:|attachment:\/\/|\/api\/|\/web\/|\/dist\/|#)/i.test(target)) return ''
    const localAbs = isHostLocalRef(target) || (process.platform === 'win32' && /^[a-z]:[\\/]/i.test(target))
    if (!localAbs && !projectId && !baseDir) return ''
    const kindInfo = classifyLocalFile(target)
    if (!kindInfo.materializable) return ''
    if (!ALLOWED_ATTACHMENT_MIMES[kindInfo.mime]) return ''

    let entry
    try {
      entry = resolveSafeLocalFile({
        rawPath: target,
        base: localAbs ? '' : baseDir,
        projectId: localAbs ? '' : projectId,
        db,
        dataDir,
        workspaceDir,
        homeDir,
        allowedRoots,
      })
    } catch {
      return ''
    }

    if (cache.has(entry.realPath)) {
      try { closeSync(entry.fd) } catch {}
      return cache.get(entry.realPath)
    }
    if (storedCount >= maxImages) {
      try { closeSync(entry.fd) } catch {}
      return ''
    }

    let buffer = null
    try {
      if (entry.size <= 0 || entry.size > MAX_ATTACHMENT_BYTES) {
        cache.set(entry.realPath, '')
        return ''
      }
      buffer = readBoundedFd(entry.fd, MAX_ATTACHMENT_BYTES)
      if (!buffer) {
        cache.set(entry.realPath, '')
        return ''
      }
    } catch {
      cache.set(entry.realPath, '')
      return ''
    } finally {
      try { closeSync(entry.fd) } catch {}
    }

    try {
      const stored = storeAttachment({
        db,
        dataDir,
        buffer,
        originalName: entry.name,
        claimedMime: entry.mime,
        scope,
      })
      const href = `/api/attachments/${encodeURIComponent(stored.attachment.id)}`
      cache.set(entry.realPath, href)
      storedCount += 1
      return href
    } catch {
      cache.set(entry.realPath, '')
      return ''
    }
  }

  const rewriteLine = line => {
    if (!line.includes('](')) return line
    let out = ''
    let i = 0
    while (i < line.length) {
      if (line[i] === '`') {
        let ticks = 1
        while (line[i + ticks] === '`') ticks += 1
        const close = line.indexOf('`'.repeat(ticks), i + ticks)
        if (close !== -1) {
          out += line.slice(i, close + ticks)
          i = close + ticks
          continue
        }
      }
      const isImg = line[i] === '!' && line[i + 1] === '['
      const isLink = line[i] === '['
      if (isImg || isLink) {
        const labelStart = isImg ? i + 2 : i + 1
        const closeBracket = line.indexOf(']', labelStart)
        if (closeBracket !== -1 && line[closeBracket + 1] === '(') {
          const dest = readBalancedParens(line, closeBracket + 1)
          if (dest) {
            const { url, titleSuffix } = splitDestAndTitle(dest.raw)
            const replacement = resolveReplacement(url)
            if (replacement) {
              out += `${line.slice(i, closeBracket + 1)}(${replacement}${titleSuffix})`
              i = dest.endIdx
              continue
            }
          }
        }
      }
      out += line[i]
      i += 1
    }
    return out
  }

  const lines = input.split('\n')
  let activeFence = ''
  let changed = false
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]
    const fm = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fm) {
      const marker = fm[1]
      const rest = line.slice(fm[0].length)
      if (!activeFence) {
        // CommonMark §4.5: backtick fence info strings cannot contain backticks (so ```foo``` on one line is inline code).
        if (!(marker[0] === '`' && rest.includes('`'))) {
          activeFence = marker[0].repeat(marker.length)
          continue
        }
      } else if (marker[0] === activeFence[0] && marker.length >= activeFence.length && /^\s*$/.test(rest)) {
        activeFence = ''
        continue
      } else {
        continue
      }
    }
    if (activeFence) continue
    const next = rewriteLine(line)
    if (next !== line) {
      lines[idx] = next
      changed = true
    }
  }
  return changed ? lines.join('\n') : input
}
