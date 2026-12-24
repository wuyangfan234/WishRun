// #359 HTTP side of published artifacts.
//   /preview/<id>/<token>/<file>   the published files, sandboxed by CSP, for use inside an iframe
//   /artifact/<id>/<token>         the page behind "open in new tab": only a sandboxed iframe around /preview
//   /api/artifacts…                list, preview links and ZIP download for the logged-in workbench
//
// Two layers stop a published script from sending data elsewhere, and both are needed (measured in #354): the CSP on
// the files blocks fetch, images and beacons, and `frame-src 'self'` on the page that embeds the frame blocks the
// frame from navigating itself to another site. A preview opened as a top-level page would lose the second layer.
import { createReadStream } from 'node:fs'
import { extname } from 'node:path'
import { pipeline } from 'node:stream'
import { attachmentDisposition } from './attachments.mjs'
import { ARTIFACT_ENTRY, ARTIFACT_ID_RE, createArtifactService } from './core/artifacts.mjs'
import { LOCAL_FILE_TYPES } from './shared/local-file-kinds.mjs'
import { createPreviewSigner, previewUrls } from './shared/preview-token.mjs'

/** On every HTML page of the workbench itself: its frames may only show this host. */
export const HOST_PAGE_CSP = "frame-src 'self'"
const SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads'
export const ARTIFACT_CSP = `sandbox ${SANDBOX}; default-src 'none'; script-src 'self' 'unsafe-inline'; `
  + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; "
  + "connect-src 'self'; form-action 'none'; base-uri 'self'"
const SHELL_CSP = "default-src 'none'; frame-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const BASE_HEADERS = {
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
}
const FILE_HEADERS = {
  ...BASE_HEADERS,
  'content-security-policy': ARTIFACT_CSP,
  // The sandbox gives the page an opaque origin, so even its own JSON, fonts and module scripts are CORS requests.
  // The secret in the path is the access control. Cookies are never involved.
  'access-control-allow-origin': '*',
}
const WEB_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
}
const LIST_LIMIT = 200
const NOT_FOUND_TEXT = '预览链接无效或已过期。请在知识库的「产物中心」重新打开。'

function contentType(path) {
  const ext = extname(path).toLowerCase()
  if (WEB_TYPES[ext]) return WEB_TYPES[ext]
  const mime = LOCAL_FILE_TYPES[ext]?.mime || 'application/octet-stream'
  return mime.startsWith('text/') ? `${mime}; charset=utf-8` : mime
}

const escapeHtml = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

function streamFile(res, path) {
  pipeline(createReadStream(path), res, () => {}) // a client that disconnects is not an error
}

export function createArtifactRoutes({ db, dataDir, sendJson }) {
  const artifacts = createArtifactService({ db, dataDir })
  const signer = createPreviewSigner({ dataDir })

  // One answer for a bad signature, an expired link, another version's link and a missing file.
  function notFound(res) {
    res.writeHead(404, { ...FILE_HEADERS, 'content-type': 'text/plain; charset=utf-8' }).end(NOT_FOUND_TEXT)
  }

  function redirect(res, location) {
    res.writeHead(302, { ...FILE_HEADERS, location }).end()
  }

  async function servePage(req, res, artifactId, token, rest) {
    const version = signer.verify(artifactId, token)
    if (!version) return notFound(res)
    const segments = rest.map(part => decodeURIComponent(part)) // cannot throw, the server has decoded the whole path
    if (!segments.length) return redirect(res, previewUrls(artifactId, token).frameUrl)
    if (segments.at(-1) === '') segments[segments.length - 1] = ARTIFACT_ENTRY
    const file = await artifacts.pageFile(artifactId, version, segments)
    if (!file) return notFound(res)
    if (file.directory) return redirect(res, `/preview/${artifactId}/${token}/${rest.join('/')}/`)
    const type = contentType(file.path)
    // Pasted into the address bar, a page would run without the surrounding frame-src. Show it inside the shell.
    // Browsers send this header only to HTTPS and localhost.
    if (type.startsWith('text/html') && req.headers['sec-fetch-dest'] === 'document') {
      return redirect(res, previewUrls(artifactId, token).viewUrl)
    }
    res.writeHead(200, { ...FILE_HEADERS, 'content-type': type, 'content-length': file.size })
    if (req.method === 'HEAD') return res.end()
    streamFile(res, file.path)
  }

  function serveShell(req, res, artifactId, token) {
    const version = signer.verify(artifactId, token)
    const row = version && artifacts.getVersion(artifactId, version)
    if (!row) return notFound(res)
    const title = escapeHtml(`${row.title} · v${version}`)
    const { frameUrl } = previewUrls(artifactId, token)
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>html,body{height:100%;margin:0}iframe{display:block;width:100%;height:100%;border:0}</style>
</head>
<body><iframe sandbox="${SANDBOX}" referrerpolicy="no-referrer" src="${frameUrl}" title="${title}"></iframe></body>
</html>
`
    res.writeHead(200, {
      ...BASE_HEADERS, 'content-security-policy': SHELL_CSP,
      'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html),
    })
    res.end(req.method === 'HEAD' ? undefined : html)
  }

  return {
    /** /preview and /artifact. Returns false for any other path. */
    async servePublic(req, res, rawPath) {
      const [, area, artifactId, token, ...rest] = rawPath.split('/')
      if (area !== 'preview' && area !== 'artifact') return false
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...BASE_HEADERS, allow: 'GET, HEAD' }).end()
      } else if (!ARTIFACT_ID_RE.test(artifactId || '')) notFound(res)
      else if (area === 'preview') await servePage(req, res, artifactId, token, rest)
      else if (rest.length) notFound(res)
      else serveShell(req, res, artifactId, token)
      return true
    },

    /** /api/artifacts…, already behind the Host, Origin and login checks. Returns false for any other path. */
    async serveApi(req, res, rawPath, query) {
      if (rawPath === '/api/artifacts' && req.method === 'GET') {
        const projectId = query.get('projectId') || ''
        const found = artifacts.list({ projectId, topicId: query.get('topicId') || '', limit: LIST_LIMIT })
        sendJson(res, 200, { ok: true, ...found, topics: artifacts.topics(projectId) })
        return true
      }
      const [, id, number, action] = /^\/api\/artifacts\/([^/]+)\/versions\/([1-9]\d{0,8})\/(preview|archive)$/.exec(rawPath) || []
      if (!action || req.method !== (action === 'preview' ? 'POST' : 'GET')) return false
      const version = Number(number)
      const row = ARTIFACT_ID_RE.test(id) && artifacts.getVersion(id, version)
      const archive = row && await artifacts.archiveFile(id, version)
      if (!archive) {
        sendJson(res, 404, { ok: false, error: '产物版本不存在，或文件已被移除', code: 'ARTIFACT_NOT_FOUND' })
      } else if (action === 'preview') {
        const { token, expiresAt } = signer.sign(id, version)
        sendJson(res, 200, { ok: true, ...previewUrls(id, token), expiresAt })
      } else {
        res.writeHead(200, {
          ...BASE_HEADERS, 'content-type': 'application/zip', 'content-length': archive.size,
          'content-disposition': attachmentDisposition(`${[...row.title].slice(0, 70).join('')}-v${version}.zip`, '.zip'),
        })
        streamFile(res, archive.path)
      }
      return true
    },
  }
}
