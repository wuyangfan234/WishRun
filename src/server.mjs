// Standalone HTTP/SSE/FS workbench server for infinite-code (zero third-party runtime dependencies).
// Serves prebuilt web/dist/ static bundle, core engine RPCs, real-time SSE event stream,
// read-only local directory browser, and direct session-runtime REST/SSE endpoints.
import { createServer } from 'node:http'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ATTACHMENT_ID_RE, attachmentDisposition,
  MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_MB,
  MAX_DIRECT_DELETE_AGE_MS,
  MAX_MULTIPART_OVERHEAD,
  loadAttachment,
  loadRepoImageAsset,
  parseMultipartFormData,
  removeAttachment,
  storeAttachment,
} from './attachments.mjs'
import {
  MIME,
  isAllowedHost,
  isAllowedOrigin,
  parseAllowedHosts,
  safeJoin,
} from './http.mjs'
import { createAuthGate } from './auth.mjs'
import { runningCommit } from './release-meta.mjs'
import { HOST_PAGE_CSP, createArtifactRoutes } from './artifact-routes.mjs'
import { VERSION } from './shared/version.mjs'; import { BRAND_NAME } from './shared/brand.mjs'
import { DOCUMENT_ID_RE } from './shared/reply-length.mjs'
import { guardRequestHandler } from './shared/runtime-faults.mjs'; import { MAX_META_PREVIEW_BYTES, serveLocalFileRequest } from './local-files.mjs'; import { classifyLocalFile } from './shared/local-file-kinds.mjs'; import { MAX_PROJECT_AVATAR_BYTES, MAX_PROJECT_AVATAR_MB, assertProjectAvatarMutable, isValidProjectIdSegment, loadProjectAvatar, resetProjectAvatar, saveProjectAvatar } from './project-avatars.mjs'

const WEB_DIR = resolve(fileURLToPath(new URL('../web/', import.meta.url)))
const DEFAULT_WEB_DIST_DIR = resolve(fileURLToPath(new URL('../web/dist/', import.meta.url)))
const MAX_BODY = 8 * 1024 * 1024
const SSE_HEARTBEAT_MS = 25000

const FS_SKIP_NAMES = new Set([
  '.git',
  'node_modules',
  '.Trash',
  '.DS_Store',
  '__pycache__',
  '.venv',
  '.cache',
  '.npm',
])

function toAllowedHostSet(allowedHosts) {
  if (allowedHosts instanceof Set) return allowedHosts
  return parseAllowedHosts(allowedHosts)
}

async function sendFile(res, file) {
  try {
    const body = await readFile(file)
    const ext = extname(file).toLowerCase()
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
      ...(ext === '.html' ? { 'content-security-policy': HOST_PAGE_CSP } : {}),
    })
    res.end(body)
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
  }
}

function sendJson(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

function readBody(req) {
  return new Promise((ok, fail) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) {
        fail(Object.assign(new Error('body too large'), { status: 413 }))
        req.destroy()
      } else {
        chunks.push(chunk)
      }
    })
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')))
    req.on('error', fail)
  })
}

function readBinaryBody(req, maxBytes = MAX_ATTACHMENT_BYTES + MAX_MULTIPART_OVERHEAD, limitMb = MAX_ATTACHMENT_MB) {
  return new Promise((ok, fail) => {
    const cl = Number(req.headers['content-length'] || 0)
    if (Number.isFinite(cl) && cl > maxBytes) {
      req.resume()
      fail(Object.assign(new Error(`上传文件超过 ${limitMb} MB 大小限制`), {
        status: 413,
        code: 'ATTACHMENT_TOO_LARGE',
      }))
      return
    }
    let size = 0
    let exceeded = false
    const chunks = []
    req.on('data', chunk => {
      if (exceeded) return
      size += chunk.length
      if (size > maxBytes) {
        exceeded = true
        chunks.length = 0
        fail(Object.assign(new Error(`上传文件超过 ${limitMb} MB 大小限制`), {
          status: 413,
          code: 'ATTACHMENT_TOO_LARGE',
        }))
      } else {
        chunks.push(chunk)
      }
    })
    req.on('end', () => {
      if (!exceeded) { const body = Buffer.concat(chunks, size); chunks.length = 0; ok(body) } // #75: drop the chunk list
    })
    req.on('error', err => {
      if (!exceeded) fail(err)
    })
  })
}

function decodeHeaderFilename(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

async function readJsonBody(req) {
  const raw = await readBody(req)
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch (err) {
    throw Object.assign(new Error(`invalid JSON body: ${err?.message || err}`), {
      status: 400,
      code: 'RPC_BAD_INPUT',
    })
  }
}

function parsePageQuery(searchParams) {
  const query = {}
  if (searchParams.has('limit')) query.limit = Number(searchParams.get('limit'))
  if (searchParams.has('offset')) query.offset = Number(searchParams.get('offset'))
  if (searchParams.has('tail')) {
    const t = String(searchParams.get('tail') || '').trim().toLowerCase()
    query.tail = t === '1' || t === 'true'
  }
  return query
}

function sendSessionError(res, err) {
  const status = err?.status || 500
  const error = String(err?.message || err)
  if (typeof err?.code === 'string' && err.code) {
    return sendJson(res, status, { ok: false, error, code: err.code })
  }
  if (status === 404) return sendJson(res, 404, { ok: false, error, code: 'RUNTIME_SESSION_NOT_FOUND' })
  if (status === 400) return sendJson(res, 400, { ok: false, error, code: 'RPC_BAD_INPUT' })
  return sendJson(res, status, { ok: false, error, code: 'RPC_INTERNAL_ERROR' })
}

function resolveSessionAdapter(runtime) {
  if (!runtime) return null
  return {
    async list(query) {
      if (typeof runtime.list === 'function') return runtime.list(query)
      if (typeof runtime.listSessions === 'function') {
        const sessions = await runtime.listSessions(query)
        return Array.isArray(sessions) ? { sessions } : sessions
      }
      throw Object.assign(new Error('session runtime list not available'), { status: 500 })
    },
    async get(id) {
      if (typeof runtime.get === 'function') return runtime.get(id)
      if (typeof runtime.getSession === 'function') {
        const s = await runtime.getSession(id)
        if (!s) {
          throw Object.assign(new Error(`session not found: ${id}`), {
            status: 404,
            code: 'RUNTIME_SESSION_NOT_FOUND',
          })
        }
        return s
      }
      throw Object.assign(new Error('session runtime get not available'), { status: 500 })
    },
    async messages(id, query) {
      return runtime.messages(id, query)
    },
    async run(id, input, options) {
      return runtime.run(id, input, options)
    },
    async stop(id) {
      return runtime.stop(id)
    },
    async connect(id, listener) {
      return runtime.connect(id, listener)
    },
  }
}

function buildQuickRoots(core) {
  const home = homedir()
  const candidates = [
    { label: '主目录', path: home },
    { label: 'projects', path: join(home, 'projects') },
    { label: 'workspace', path: join(home, 'workspace') },
    { label: 'Desktop', path: join(home, 'Desktop') },
    { label: 'Documents', path: join(home, 'Documents') },
  ]
  const cloneRoot = String(core?.db?.getSettings?.()?.defaultCloneRoot || '').trim()
  if (cloneRoot) {
    candidates.splice(1, 0, { label: '默认克隆目录', path: resolve(cloneRoot) })
  }
  const seen = new Set()
  const roots = []
  for (const item of candidates) {
    const abs = resolve(item.path)
    if (seen.has(abs)) continue
    try {
      if (statSync(abs).isDirectory()) {
        seen.add(abs)
        roots.push({ label: item.label, path: abs })
      }
    } catch {}
  }
  return roots
}

export function listLocalDirectory(rawTargetPath, { core = null } = {}) {
  const raw = rawTargetPath === undefined || rawTargetPath === null ? '' : String(rawTargetPath)
  if (raw.includes('\0')) {
    throw Object.assign(new Error('invalid path: null byte rejected'), {
      status: 400,
      code: 'RPC_BAD_INPUT',
    })
  }
  const trimmed = raw.trim()
  const expanded = trimmed === '~'
    ? homedir()
    : trimmed.startsWith('~/')
      ? join(homedir(), trimmed.slice(2))
      : trimmed
  const currentPath = resolve(expanded || homedir())

  let st
  try {
    st = statSync(currentPath)
  } catch {
    throw Object.assign(new Error(`directory not found: ${currentPath}`), {
      status: 404,
      code: 'RPC_BAD_INPUT',
    })
  }
  if (!st.isDirectory()) {
    throw Object.assign(new Error(`path is not a directory: ${currentPath}`), {
      status: 400,
      code: 'RPC_BAD_INPUT',
    })
  }

  let dirents = []
  try {
    dirents = readdirSync(currentPath, { withFileTypes: true })
  } catch (err) {
    throw Object.assign(new Error(`unable to read directory: ${err?.message || err}`), {
      status: 403,
      code: 'RPC_BAD_INPUT',
    })
  }

  const entries = []
  for (const ent of dirents) {
    if (!ent?.name || FS_SKIP_NAMES.has(ent.name)) continue
    const full = join(currentPath, ent.name)
    let isDir = ent.isDirectory()
    if (!isDir && ent.isSymbolicLink()) {
      try {
        isDir = statSync(full).isDirectory()
      } catch {
        isDir = false
      }
    }
    if (!isDir) continue
    let isGitRepo = false
    try {
      isGitRepo = existsSync(join(full, '.git'))
    } catch {}
    entries.push({
      name: ent.name,
      path: full,
      isGitRepo,
    })
  }

  entries.sort((a, b) => {
    const aHidden = a.name.startsWith('.') ? 1 : 0
    const bHidden = b.name.startsWith('.') ? 1 : 0
    if (aHidden !== bHidden) return aHidden - bHidden
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1
    return a.name.localeCompare(b.name)
  })

  const parent = dirname(currentPath)
  return {
    ok: true,
    currentPath,
    parentPath: parent !== currentPath ? parent : null,
    quickRoots: buildQuickRoots(core),
    entries,
  }
}

/**
 * Create the standalone HTTP/SSE/FS workbench server for infinite-code.
 * @param {{
 *   core: object,
 *   runtime?: object|null,
 *   log?: object,
 *   allowLan?: boolean,
 *   allowedHosts?: string[]|string|Set<string>,
 *   hostSources?: { cli?: string[], settings?: string[] },
 *   webDistDir?: string,
 *   trustProxy?: boolean,  // #72: honour X-Forwarded-Proto/-For (cookie Secure flag, rate-limit IP) behind a proxy
 * }} opts
 */
export function createStandaloneServer({
  core, quotaDetection,
  runtime = null,
  log = console,
  allowLan = false,
  allowedHosts = [],
  hostSources = null,
  webDistDir = DEFAULT_WEB_DIST_DIR,
  trustProxy = false,
} = {}) {
  if (!core || typeof core.dispatchRpc !== 'function') {
    throw new Error('createStandaloneServer: core with dispatchRpc is required')
  }

  const distRoot = resolve(webDistDir || DEFAULT_WEB_DIST_DIR)
  const dataDir = core.dataDir || core.db?.dataDir || (core.db?.dbPath ? dirname(core.db.dbPath) : '')
  const sessions = resolveSessionAdapter(runtime)
  const guardPolicy = { allowLan: Boolean(allowLan), allowedHosts: toAllowedHostSet(allowedHosts) }
  const sseClients = new Set() // Set<{ res, cleanup }>
  const sessionStreams = new Set() // Set<cleanup>
  const closeAllStreams = () => {
    for (const cleanup of [...sessionStreams]) { try { cleanup() } catch {} }
    sessionStreams.clear()
    for (const client of [...sseClients]) { try { client.cleanup() } catch {} }
    sseClients.clear()
  }
  // #361 Read once: what this process runs cannot change under it.
  const up = { ok: true, pid: process.pid, sha: runningCommit(), startedAt: new Date(performance.timeOrigin).toISOString() }
  const artifactRoutes = createArtifactRoutes({ db: core.db, dataDir, sendJson })
  const auth = createAuthGate({ db: core.db, trustProxy: Boolean(trustProxy), log, onSessionsRevoked: closeAllStreams })

  const broadcast = evt => {
    const line = `data: ${JSON.stringify(evt)}\n\n`
    for (const client of [...sseClients]) {
      try {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.write(line)
        } else {
          client.cleanup()
        }
      } catch {
        client.cleanup()
      }
    }
  }

  const server = createServer(guardRequestHandler(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const rawPath = url.pathname
    let path
    try {
      path = decodeURIComponent(rawPath)
    } catch {
      return sendJson(res, 400, { ok: false, error: 'invalid URL path', code: 'RPC_BAD_INPUT' })
    }

    try {
      // Protect all /api/* endpoints (checking both decoded and raw path to block %61pi bypasses)
      if (path.startsWith('/api/') || rawPath.startsWith('/api/') || path === '/api' || rawPath === '/api') {
        const rawHost = req.headers.host !== undefined ? String(req.headers.host) : undefined
        if (req.headers.origin !== undefined && !isAllowedOrigin(String(req.headers.origin), rawHost, guardPolicy)) {
          return sendJson(res, 403, { ok: false, error: 'forbidden origin', code: 'HTTP_ORIGIN_FORBIDDEN' })
        }
        if (rawHost !== undefined && !isAllowedHost(rawHost, guardPolicy)) {
          return sendJson(res, 403, { ok: false, error: 'forbidden host', code: 'HTTP_ORIGIN_FORBIDDEN' })
        }
        // #359 A no-cors GET from another site, or from a sandboxed artifact, carries no Origin header. Browsers mark
        // it here instead (on HTTPS and localhost only, so this adds to the checks above and replaces none).
        if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
          res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
          return sendJson(res, 403, { ok: false, error: 'forbidden cross-site request', code: 'HTTP_ORIGIN_FORBIDDEN' })
        }
        // #72: identity check, independent of (and after) the Host/Origin guard. Config is read per request, so
        // turning login on/off or changing the password applies at once. Disabled → nothing is gated.
        const authCheck = auth.check(req, path)
        if (!authCheck.allowed) {
          return sendJson(res, 401, { ok: false, error: '需要登录', code: 'AUTH_REQUIRED' })
        }
        if (await auth.handle(req, res, path, authCheck, { readJsonBody, sendJson })) return
      }

      // #361 Liveness for scripts/deploy-watchdog.mjs, which has no login cookie. Outside the /api guard on purpose, so it
      // says nothing but this. main.mjs listens only once both databases passed their checks and migrations.
      if (req.method === 'GET' && rawPath === '/up') return sendJson(res, 200, up)

      // #359 Published artifacts. Previews sit outside the /api guard and carry their own signed credential.
      if (rawPath.startsWith('/api/artifacts')) {
        if (await artifactRoutes.serveApi(req, res, rawPath, url.searchParams)) return
      } else if (await artifactRoutes.servePublic(req, res, rawPath)) return

      // Static SPA & brand assets
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        return await sendFile(res, join(distRoot, 'index.html'))
      }
      if (req.method === 'GET' && (path === '/favicon.ico' || path === '/web/logo.svg')) {
        return await sendFile(res, join(WEB_DIR, 'logo.svg'))
      }
      if (req.method === 'GET' && path.startsWith('/dist/')) {
        const filePath = safeJoin(distRoot, path.slice('/dist/'.length))
        return filePath ? await sendFile(res, filePath) : sendJson(res, 403, { ok: false, error: 'forbidden' })
      }

      // System info
      if (req.method === 'GET' && path === '/api/system/info') {
        let harnesses = []
        try {
          const catalog = await core.dispatchRpc('get-model-catalog', {})
          if (Array.isArray(catalog?.harnesses)) harnesses = catalog.harnesses
        } catch {}
        return sendJson(res, 200, {
          ok: true,
          brand: BRAND_NAME,
          version: VERSION,
          dbPath: core.db?.dbPath || '',
          mcpToolsCount: core.tools?.size || 0,
          harnesses,
          // #71: the Host allowlist this process actually enforces (settings edits apply after a restart).
          access: {
            allowLan: guardPolicy.allowLan,
            allowedHosts: [...guardPolicy.allowedHosts],
            fromSettings: Array.isArray(hostSources?.settings) ? [...hostSources.settings] : [],
            fromCli: Array.isArray(hostSources?.cli) ? [...hostSources.cli] : [],
          },
        })
      }

      // Read-only local directory browser
      if (req.method === 'GET' && path === '/api/fs/list') {
        try {
          const listing = listLocalDirectory(url.searchParams.get('path'), { core })
          return sendJson(res, 200, listing)
        } catch (err) {
          const status = err?.status || 400
          return sendJson(res, status, {
            ok: false,
            error: String(err?.message || err),
            code: typeof err?.code === 'string' && err.code ? err.code : 'RPC_BAD_INPUT',
          })
        }
      }

      // Image attachment upload (multipart/form-data or raw binary with headers)
      if (req.method === 'POST' && path === '/api/attachments') {
        try {
          const contentType = String(req.headers['content-type'] || '')
          const isMultipart = contentType.toLowerCase().includes('multipart/form-data')
          const rawBuf = await readBinaryBody(
            req,
            isMultipart ? MAX_ATTACHMENT_BYTES + MAX_MULTIPART_OVERHEAD : MAX_ATTACHMENT_BYTES,
          )
          let fileBuf = rawBuf
          let originalName = decodeHeaderFilename(req.headers['x-attachment-filename'])
          let claimedMime = String(req.headers['x-attachment-mime'] || contentType || '').split(';')[0].trim()
          let scope = String(req.headers['x-attachment-scope'] || url.searchParams.get('scope') || 'general')

          if (isMultipart) {
            const parsed = parseMultipartFormData(rawBuf, contentType)
            if (!parsed.file) {
              throw Object.assign(new Error('未找到上传文件字段 (file)'), {
                status: 400,
                code: 'ATTACHMENT_INVALID',
              })
            }
            fileBuf = parsed.file.buffer
            originalName = parsed.fields.filename || parsed.file.originalName || originalName
            claimedMime = parsed.file.mime || claimedMime
            scope = parsed.fields.scope || scope
          }

          const stored = storeAttachment({
            db: core.db,
            dataDir,
            buffer: fileBuf,
            originalName,
            claimedMime,
            scope,
          })
          return sendJson(res, stored.deduplicated ? 200 : 201, {
            ok: true,
            deduplicated: stored.deduplicated,
            attachment: stored.attachment,
          })
        } catch (err) {
          const status = err?.status || 400
          return sendJson(res, status, {
            ok: false,
            error: String(err?.message || err),
            code: typeof err?.code === 'string' && err.code ? err.code : 'ATTACHMENT_INVALID',
          })
        }
      }

      // Attachment retrieval (by ID only, safeJoin + MIME + immutable cache + SVG sandbox)
      if (req.method === 'GET' && (path.startsWith('/api/attachments/') || rawPath.startsWith('/api/attachments/'))) {
        try {
          const rawSeg = rawPath.startsWith('/api/attachments/')
            ? rawPath.slice('/api/attachments/'.length)
            : path.slice('/api/attachments/'.length)
          const decodedSeg = path.startsWith('/api/attachments/')
            ? path.slice('/api/attachments/'.length)
            : rawSeg
          // Reject any path traversal or extra segments in either raw or decoded path
          if (rawSeg !== decodedSeg || rawSeg.includes('/') || rawSeg.includes('\\') || rawSeg.includes('..')) {
            throw Object.assign(new Error('非法附件路径'), {
              status: 400,
              code: 'ATTACHMENT_INVALID',
            })
          }
          const loaded = loadAttachment({ db: core.db, dataDir, id: decodedSeg })
          if (url.searchParams.get('meta') === '1') { const rawInfo = classifyLocalFile(loaded.record.originalName || ''); const relInfo = ((!rawInfo.ext || rawInfo.kind === 'binary') && loaded.record.relPath) ? classifyLocalFile(loaded.record.relPath) : rawInfo; const mimeStr = String(loaded.record.mime || ''); const isImg = mimeStr.startsWith('image/'); const isInlineTxt = !isImg && mimeStr !== 'application/octet-stream' && (relInfo.kind === 'markdown' || relInfo.kind === 'csv' || relInfo.kind === 'text' || (relInfo.kind === 'binary' && mimeStr.startsWith('text/'))); const kind = isImg ? 'image' : isInlineTxt ? (relInfo.kind === 'binary' ? 'text' : relInfo.kind) : 'binary'; const slice = isInlineTxt ? loaded.buffer.subarray(0, MAX_META_PREVIEW_BYTES) : null; return sendJson(res, 200, { ok: true, id: loaded.record.id, name: loaded.record.originalName || loaded.record.id, ext: relInfo.ext, kind, mime: mimeStr, label: relInfo.label, size: loaded.buffer.length, displayPath: `/api/attachments/${loaded.record.id}`, ...(slice ? { text: slice.toString('utf8'), truncated: loaded.buffer.length > slice.length } : {}) }) }
          const dlExt = extname(loaded.record.relPath || '') || (loaded.record.mime === 'image/png' ? '.png' : loaded.record.mime === 'image/jpeg' ? '.jpg' : loaded.record.mime === 'image/webp' ? '.webp' : loaded.record.mime === 'image/gif' ? '.gif' : '')
          const dlHeaders = url.searchParams.get('download') === '1' ? { ...loaded.headers, 'content-disposition': loaded.headers['content-disposition'] ? String(loaded.headers['content-disposition']).replace(/^inline;/i, 'attachment;') : attachmentDisposition(loaded.record.originalName || `${loaded.record.id}${dlExt}`, dlExt || '.bin') } : loaded.headers
          if (req.headers['if-none-match'] && req.headers['if-none-match'] === loaded.headers.etag) {
            res.writeHead(304, dlHeaders)
            res.end()
            return
          }
          res.writeHead(200, { ...dlHeaders, 'content-length': String(loaded.buffer.length) })
          res.end(loaded.buffer)
          return
        } catch (err) {
          const status = err?.status || 404
          return sendJson(res, status, {
            ok: false,
            error: String(err?.message || err),
            code: typeof err?.code === 'string' && err.code ? err.code : 'ATTACHMENT_NOT_FOUND',
          })
        }
      }

      // Attachment deletion (by ID only; blocks deletion when referenced by messages/queue/docs/memories)
      if (req.method === 'DELETE' && (path.startsWith('/api/attachments/') || rawPath.startsWith('/api/attachments/'))) {
        try {
          const rawSeg = rawPath.startsWith('/api/attachments/')
            ? rawPath.slice('/api/attachments/'.length)
            : path.slice('/api/attachments/'.length)
          const decodedSeg = path.startsWith('/api/attachments/')
            ? path.slice('/api/attachments/'.length)
            : rawSeg
          if (
            rawSeg !== decodedSeg
            || rawSeg.includes('/')
            || rawSeg.includes('\\')
            || rawSeg.includes('..')
            || !ATTACHMENT_ID_RE.test(decodedSeg)
          ) {
            throw Object.assign(new Error('非法附件路径'), {
              status: 400,
              code: 'ATTACHMENT_INVALID',
            })
          }
          const record = core.db.getAttachment(decodedSeg)
          if (!record) {
            throw Object.assign(new Error(`附件不存在: ${decodedSeg}`), {
              status: 404,
              code: 'ATTACHMENT_NOT_FOUND',
            })
          }
          if (core.db.isAttachmentReferenced(record.id)) {
            throw Object.assign(new Error(`附件正在被引用，无法删除: ${record.id}`), {
              status: 409,
              code: 'ATTACHMENT_IN_USE',
            })
          }
          if (Number(record.reuseCount || 0) > 0) {
            throw Object.assign(new Error(`附件已被复用，暂不允许直接删除: ${record.id}`), {
              status: 409,
              code: 'ATTACHMENT_IN_USE',
            })
          }
          if (Date.now() - Number(record.createdAt || 0) > MAX_DIRECT_DELETE_AGE_MS) {
            throw Object.assign(new Error(`附件创建时间超过 1 小时，暂不允许直接删除: ${record.id}`), {
              status: 409,
              code: 'ATTACHMENT_IN_USE',
            })
          }
          const result = removeAttachment({ db: core.db, dataDir, id: record.id })
          return sendJson(res, 200, {
            ok: true,
            id: record.id,
            removed: result.removed,
            fileDeleted: result.fileDeleted,
          })
        } catch (err) {
          const status = err?.status || 400
          return sendJson(res, status, {
            ok: false,
            error: String(err?.message || err),
            code: typeof err?.code === 'string' && err.code ? err.code : 'ATTACHMENT_INVALID',
          })
        }
      }

      // #73: a saved document as raw Markdown (the target of `[标题](/api/documents/<id>)` references).
      if (req.method === 'GET' && (path.startsWith('/api/documents/') || rawPath.startsWith('/api/documents/'))) {
        const seg = (rawPath.startsWith('/api/documents/') ? rawPath : path).slice('/api/documents/'.length).replace(/\.md$/i, '')
        const doc = DOCUMENT_ID_RE.test(seg) ? core.db?.getDocument?.(seg) : null
        if (!doc) {
          return sendJson(res, 404, { ok: false, error: `文档不存在: ${seg}`, code: 'DOCUMENT_NOT_FOUND' })
        }
        const body = Buffer.from(String(doc.content || ''), 'utf8')
        const asDownload = url.searchParams.get('download') === '1'
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-length': String(body.length),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...(asDownload
            ? { 'content-disposition': `attachment; filename="${doc.id}.md"; filename*=UTF-8''${encodeURIComponent(`${doc.title}.md`)}` }
            : {}),
        })
        res.end(body)
        return
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && path === '/api/local-file') return serveLocalFileRequest(req, res, url, { db: core.db, dataDir, workspaceDir: core.workspaceDir || '', sendJson }) // same-origin cross-network local file proxy
      // Read-only project repository relative image asset (for Markdown docs/specs)
      if (req.method === 'GET' && path === '/api/repo-asset') {
        try {
          const loaded = loadRepoImageAsset({
            db: core.db,
            projectId: url.searchParams.get('projectId'),
            relPath: url.searchParams.get('path'),
            todoId: url.searchParams.get('todoId') || '',
          })
          res.writeHead(200, {
            ...loaded.headers,
            'content-length': String(loaded.buffer.length),
          })
          res.end(loaded.buffer)
          return
        } catch (err) {
          const status = err?.status || 404
          return sendJson(res, status, {
            ok: false,
            error: String(err?.message || err),
            code: typeof err?.code === 'string' && err.code ? err.code : 'ATTACHMENT_NOT_FOUND',
          })
        }
      }

      // Global workbench SSE event stream
      if (req.method === 'GET' && path === '/api/messages') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.flushHeaders?.()
        res.write(initialWorkbenchFrame(core))

        let closed = false
        const heartbeat = setInterval(() => {
          if (closed || res.writableEnded || res.destroyed) return
          try { res.write(': ping\n\n') } catch { cleanup() }
        }, SSE_HEARTBEAT_MS)
        heartbeat.unref?.()

        const client = { res, cleanup: null }
        const cleanup = () => {
          if (closed) return
          closed = true
          clearInterval(heartbeat)
          sseClients.delete(client)
          if (!res.writableEnded) { try { res.end() } catch {} }
        }
        client.cleanup = cleanup
        sseClients.add(client)
        req.on('close', cleanup)
        res.on('close', cleanup)
        return
      }

      // Direct session-runtime REST & SSE endpoints
      if (sessions && (rawPath === '/api/sessions' || rawPath.startsWith('/api/sessions/'))) {
        if (rawPath === '/api/sessions' && req.method === 'GET') {
          try {
            return sendJson(res, 200, await sessions.list(parsePageQuery(url.searchParams)))
          } catch (err) {
            return sendSessionError(res, err)
          }
        }
        const streamMatch = /^\/api\/sessions\/([^/]+)\/stream$/.exec(rawPath)
        if (streamMatch && req.method === 'GET') {
          const sid = decodeURIComponent(streamMatch[1])
          try {
            await sessions.get(sid)
          } catch (err) {
            return sendSessionError(res, err)
          }
          if (!auth.check(req, path).allowed) {
            return sendJson(res, 401, { ok: false, error: '需要登录', code: 'AUTH_REQUIRED' })
          }
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          })
          res.flushHeaders?.()
          res.write(': connected\n\n')

          let closed = false
          let handle = null
          const heartbeat = setInterval(() => {
            if (closed || res.writableEnded || res.destroyed) return
            try { res.write(': ping\n\n') } catch { cleanup() }
          }, SSE_HEARTBEAT_MS)
          heartbeat.unref?.()

          const cleanup = () => {
            if (closed) return
            closed = true
            clearInterval(heartbeat)
            sessionStreams.delete(cleanup)
            const h = handle
            handle = null
            try { h?.close?.() } catch {}
            if (!res.writableEnded) { try { res.end() } catch {} }
          }

          sessionStreams.add(cleanup)
          req.on('close', cleanup)
          res.on('close', cleanup)

          const sendEvent = evt => {
            if (closed || res.writableEnded || res.destroyed) return
            try { res.write(`data: ${JSON.stringify(evt)}\n\n`) } catch { cleanup() }
          }

          try {
            const h = await sessions.connect(sid, sendEvent)
            if (closed) {
              try { h?.close?.() } catch {}
            } else {
              handle = h
            }
          } catch (err) {
            log?.warn?.(`[server] session stream ${sid} failed`, { error: String(err?.message || err).slice(0, 300) })
            cleanup()
          }
          return
        }
        const messagesMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(rawPath)
        if (messagesMatch && req.method === 'GET') {
          try {
            return sendJson(res, 200, await sessions.messages(decodeURIComponent(messagesMatch[1]), parsePageQuery(url.searchParams)))
          } catch (err) {
            return sendSessionError(res, err)
          }
        }
        const runMatch = /^\/api\/sessions\/([^/]+)\/run$/.exec(rawPath)
        if (runMatch && req.method === 'POST') {
          try {
            const body = await readJsonBody(req)
            const input = body && typeof body === 'object' && !Array.isArray(body)
              ? ('input' in body ? body.input : ('text' in body ? body.text : ''))
              : body
            const options = body && typeof body === 'object' && !Array.isArray(body) && body.options && typeof body.options === 'object'
              ? body.options
              : {}
            return sendJson(res, 200, await sessions.run(decodeURIComponent(runMatch[1]), input, options))
          } catch (err) {
            return sendSessionError(res, err)
          }
        }
        const stopMatch = /^\/api\/sessions\/([^/]+)\/stop$/.exec(rawPath)
        if (stopMatch && req.method === 'POST') {
          try {
            return sendJson(res, 200, await sessions.stop(decodeURIComponent(stopMatch[1])))
          } catch (err) {
            return sendSessionError(res, err)
          }
        }
        const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(rawPath)
        if (sessionMatch && req.method === 'GET') {
          try {
            return sendJson(res, 200, await sessions.get(decodeURIComponent(sessionMatch[1])))
          } catch (err) {
            return sendSessionError(res, err)
          }
        }
      }

      // Workbench RPC dispatcher
      const rpcMatch = /^\/api\/rpc\/([A-Za-z0-9._-]+)$/.exec(path)
      if (rpcMatch && req.method === 'POST') {
        let body
        try {
          body = await readJsonBody(req)
        } catch (err) {
          return sendJson(res, err?.status || 400, {
            ok: false,
            error: rpcMatch[1].includes('notification') ? 'Invalid notification request' : String(err?.message || err),
            code: 'RPC_BAD_INPUT',
          })
        }
        const started = Date.now()
        try {
          // #59: optional client view (active topic / page sizes) for any `state` snapshot the RPC returns.
          const out = await dispatchWorkbenchRpc(core, rpcMatch[1], body, quotaDetection)
          return sendJson(res, 200, { ok: true, result: out === undefined ? null : out })
        } catch (err) {
          const status = err?.status || (err?.code === 'RPC_NOT_FOUND' ? 404 : 500)
          const error = String(err?.message || err)
          log?.warn?.(`[server] rpc ${rpcMatch[1]} failed after ${Date.now() - started}ms`, { error: error.slice(0, 300) })
          if (typeof err?.code === 'string' && err.code) {
            return sendJson(res, status, { ok: false, error, code: err.code, ...(err.cardId ? { cardId: err.cardId } : {}) })
          }
          if (status === 404) return sendJson(res, 404, { ok: false, error, code: 'RPC_NOT_FOUND' })
          if (status === 400) return sendJson(res, 400, { ok: false, error, code: 'RPC_BAD_INPUT' })
          return sendJson(res, status, { ok: false, error, code: 'RPC_INTERNAL_ERROR' })
        }
      }

      if (req.method === 'GET' && path === '/api/notifications') {
        res.setHeader('Cache-Control', 'no-store')
        return sendJson(res, 200, { ok: true, ...await core.dispatchRpc('get-notifications') })
      }

      const refreshUpdate = req.method === 'POST' && path === '/api/update-check/refresh'
      if (refreshUpdate || (req.method === 'GET' && path === '/api/update-check')) {
        const status = refreshUpdate ? await core.updateChecker.checkNow({ force: true }) : core.updateChecker.getStatus()
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Settings-Updated-At', core.db.getSettings().updatedAt)
        return sendJson(res, 200, { ok: true, ...status })
      }

      // #170 Project custom avatar (GET / HEAD / POST / DELETE under /api/* Host/Origin + auth gate)
      const projectAvatarMatch = /^\/api\/projects\/([^/]+)\/avatar$/.exec(rawPath)
      if (projectAvatarMatch && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST' || req.method === 'DELETE')) {
        let projectId = ''
        try {
          projectId = decodeURIComponent(projectAvatarMatch[1])
        } catch {
          req.resume()
          return sendJson(res, 400, { ok: false, error: '非法项目 ID', code: 'ATTACHMENT_INVALID' })
        }
        if (!isValidProjectIdSegment(projectId) || path !== `/api/projects/${projectId}/avatar`) {
          req.resume()
          return sendJson(res, 400, { ok: false, error: '非法项目 ID', code: 'ATTACHMENT_INVALID' })
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          try {
            const loaded = loadProjectAvatar({
              db: core.db,
              dataDir,
              projectId,
              version: url.searchParams.get('v') || '',
            })
            if (req.headers['if-none-match'] && req.headers['if-none-match'] === loaded.headers.etag) {
              res.writeHead(304, loaded.headers)
              res.end()
              return
            }
            res.writeHead(200, { ...loaded.headers, 'content-length': String(loaded.buffer.length) })
            res.end(req.method === 'HEAD' ? undefined : loaded.buffer)
            return
          } catch (err) {
            const status = err?.status || 404
            return sendJson(res, status, {
              ok: false,
              error: String(err?.message || err),
              code: typeof err?.code === 'string' && err.code ? err.code : 'ATTACHMENT_NOT_FOUND',
            })
          }
        }
        if (req.method === 'POST') {
          try {
            assertProjectAvatarMutable(core.db, projectId)
            const contentType = String(req.headers['content-type'] || '')
            const isMultipart = contentType.toLowerCase().includes('multipart/form-data')
            const rawBuf = await readBinaryBody(
              req,
              isMultipart ? MAX_PROJECT_AVATAR_BYTES + MAX_MULTIPART_OVERHEAD : MAX_PROJECT_AVATAR_BYTES,
              MAX_PROJECT_AVATAR_MB,
            )
            let fileBuf = rawBuf
            let originalName = decodeHeaderFilename(req.headers['x-attachment-filename'])
            let claimedMime = String(req.headers['x-attachment-mime'] || contentType || '').split(';')[0].trim()
            if (isMultipart) {
              const parsed = parseMultipartFormData(rawBuf, contentType)
              if (!parsed.file) {
                throw Object.assign(new Error('未找到上传文件字段 (file)'), {
                  status: 400,
                  code: 'ATTACHMENT_INVALID',
                })
              }
              fileBuf = parsed.file.buffer
              originalName = parsed.fields.filename || parsed.file.originalName || originalName
              claimedMime = parsed.file.mime || claimedMime
            }
            const saved = saveProjectAvatar({
              db: core.db,
              dataDir,
              projectId,
              buffer: fileBuf,
              originalName,
              claimedMime,
            })
            broadcast({ type: 'core.project.updated', data: { projectId: saved.project.id, avatarUpdatedAt: saved.project.avatarUpdatedAt } })
            return sendJson(res, 200, { ok: true, project: saved.project })
          } catch (err) {
            req.resume()
            const status = err?.status || 400
            return sendJson(res, status, {
              ok: false,
              error: String(err?.message || err),
              code: typeof err?.code === 'string' && err.code ? err.code : 'ATTACHMENT_INVALID',
            })
          }
        }
        if (req.method === 'DELETE') {
          try {
            const cleared = resetProjectAvatar({ db: core.db, dataDir, projectId })
            broadcast({ type: 'core.project.updated', data: { projectId: cleared.project.id, avatarUpdatedAt: 0 } })
            return sendJson(res, 200, {
              ok: true,
              project: cleared.project,
              removed: cleared.removed,
              fileDeleted: cleared.fileDeleted,
            })
          } catch (err) {
            const status = err?.status || 400
            return sendJson(res, status, {
              ok: false,
              error: String(err?.message || err),
              code: typeof err?.code === 'string' && err.code ? err.code : 'ATTACHMENT_INVALID',
            })
          }
        }
      }

      sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      if (res.headersSent) { try { res.end() } catch {} return }
      const status = err?.status || 500
      const error = String(err?.message || err)
      if (typeof err?.code === 'string' && err.code) {
        return sendJson(res, status, { ok: false, error, code: err.code })
      }
      sendJson(res, status, { ok: false, error, code: 'RPC_INTERNAL_ERROR' })
    }
  }, { log, label: '[server]' }))

  return {
    server,
    broadcast,
    listen(port, host = '127.0.0.1') {
      return new Promise((ok, fail) => {
        server.once('error', fail)
        server.listen(port, host, () => {
          server.off('error', fail)
          core.orchestrator?.setNotificationOrigin?.(`http://127.0.0.1:${server.address().port}`)
          core.selfUpdater?.setPort(server.address().port)
          ok(server.address())
        })
      })
    },
    close() {
      closeAllStreams()
      return new Promise(ok => server.close(() => ok()))
    },
  }
}

// A save may have landed after the client's GET but before it subscribed.
// Send only this switch and its revision, synchronously with client registration.
function initialWorkbenchFrame(core) {
  const hello = ': connected\n\n'
  const { updateCheckEnabled, updatedAt } = core.db?.getSettings?.() ?? {}
  if (typeof updateCheckEnabled !== 'boolean') return hello
  const event = { type: 'core.settings.updated', data: { updateCheckEnabled, updatedAt } }
  return hello + `data: ${JSON.stringify(event)}\n\n`
}

import { listDetectedQuotaSources, refreshQuotaMonitors, saveQuotaMonitor } from './core/quota-engine.mjs'

// User actions only. Local detection takes no caller-supplied paths or environment.
function dispatchWorkbenchRpc(core, name, body, quotaDetection) {
  switch (name) {
    case 'list-detected-quota-sources':
      // #133 Without a test override, detect Hermes credentials in the profile the model catalog reads.
      return { sources: listDetectedQuotaSources(quotaDetection || { hermesProfile: core.orchestrator?.hermesProfile?.() }) }
    case 'save-quota-provider':
      return saveQuotaMonitor(core, body?.input || {})
    case 'refresh-all-quotas':
      return refreshQuotaMonitors(core)
    default:
      return core.dispatchRpc(name, body?.input, body?.view && typeof body.view === 'object' ? { view: body.view } : undefined)
  }
}
