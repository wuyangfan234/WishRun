// Zero-dependency attachment validation (images + #71 documents), multipart/form-data parsing, safe disk storage,
// and read-only project image asset serving for infinite-code.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { safeJoin } from './http.mjs'
import {
  BLOCKED_ATTACHMENT_EXTENSIONS,
  DOCUMENT_ATTACHMENT_TYPES,
  IMAGE_ATTACHMENT_MIMES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_MB,
  OTHER_ATTACHMENT_MIME,
  attachmentExtension,
  cleanAttachmentName,
  documentTypeForName,
  isBlockedAttachment,
  isDocumentMime,
} from './shared/attachment-types.mjs'

// #75: the limit lives in src/shared/attachment-types.mjs (one source for kernel + frontend); re-exported here
// for existing importers. The request-body cap in server.mjs is MAX_ATTACHMENT_BYTES + MAX_MULTIPART_OVERHEAD.
export { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_MB }
export const MAX_MULTIPART_OVERHEAD = 256 * 1024
export const MAX_DIRECT_DELETE_AGE_MS = 60 * 60 * 1000 // 1 hour window for direct HTTP DELETE
export const ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/

export const ALLOWED_ATTACHMENT_MIMES = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
})

export const IMAGE_EXT_TO_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
})

export const RASTER_IMAGE_EXT_TO_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
})

export const WORKTREE_ASSET_ALLOWED_ROOTS = Object.freeze([
  'evidence',
  'docs',
  'assets',
  'shots',
  'screenshots',
])

const SAFE_TODO_ID_RE = /^[A-Za-z0-9_-]{3,80}$/

export function isAllowedWorktreeAssetPath(rawRel) {
  const norm = String(rawRel || '').trim().replace(/^\.\//, '')
  if (!norm || norm.length > 400 || norm.includes('\0') || norm.includes('\\') || norm.includes(':')) return false
  if (norm.startsWith('/')) return false
  const parts = norm.split('/')
  if (parts.length < 2 || parts.some(seg => !seg || seg === '.' || seg === '..')) return false
  if (!WORKTREE_ASSET_ALLOWED_ROOTS.includes(parts[0])) return false
  if (parts[0] === 'evidence' && parts[1] === 'tmp') return false
  const ext = extname(norm).toLowerCase()
  return Boolean(RASTER_IMAGE_EXT_TO_MIME[ext])
}

export const VALID_ATTACHMENT_SCOPES = new Set(['message', 'document', 'todo', 'general'])

const MAX_DIMENSION = 32768

function makeAttachmentError(message, { code, status }) {
  return Object.assign(new Error(message), { code, status })
}

export function normalizeAttachmentMime(rawMime) {
  const base = String(rawMime || '').split(';')[0].trim().toLowerCase()
  if (base === 'image/jpg') return 'image/jpeg'
  return base
}

export function normalizeAttachmentScope(rawScope) {
  const s = String(rawScope || '').trim().toLowerCase()
  return VALID_ATTACHMENT_SCOPES.has(s) ? s : 'general'
}

export function sanitizeOriginalName(rawName, fallbackExt = '.png') {
  const cleaned = cleanAttachmentName(rawName) // #75: same rule as the type check (controls + format chars)
    .replace(/[\\/]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 160)
  return cleaned || `image${fallbackExt}`
}

function parsePng(buf) {
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (buf.length < 33) return null
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47
    || buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) return null
  const ihdrLen = buf.readUInt32BE(8)
  const ihdrType = buf.subarray(12, 16).toString('ascii')
  if (ihdrLen !== 13 || ihdrType !== 'IHDR') return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION) return null

  // Walk chunk lengths to detect truncated or corrupted PNG streams
  let pos = 8
  let sawIdat = false
  let sawIend = false
  while (pos + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(pos)
    const chunkType = buf.subarray(pos + 4, pos + 8).toString('ascii')
    if (!/^[A-Za-z]{4}$/.test(chunkType)) return null
    const nextPos = pos + 12 + chunkLen
    if (nextPos > buf.length) return null
    if (chunkType === 'IDAT') sawIdat = true
    if (chunkType === 'IEND') {
      sawIend = true
      break
    }
    pos = nextPos
  }
  if (!sawIdat || !sawIend) return null
  return { mime: 'image/png', ext: '.png', width, height }
}

function parseGif(buf) {
  if (buf.length < 14) return null
  const header = buf.subarray(0, 6).toString('ascii')
  if (header !== 'GIF87a' && header !== 'GIF89a') return null
  // Require GIF trailer byte (0x3B) at end to reject truncated streams
  if (buf[buf.length - 1] !== 0x3b) return null
  const width = buf.readUInt16LE(6)
  const height = buf.readUInt16LE(8)
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION) return null
  return { mime: 'image/gif', ext: '.gif', width, height }
}

const JPEG_EOI = Buffer.from([0xff, 0xd9])

function parseJpeg(buf) {
  if (buf.length < 16 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null
  let pos = 2
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) return null
    while (pos < buf.length && buf[pos] === 0xff) pos++
    if (pos >= buf.length) return null
    const marker = buf[pos]
    pos++
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd9 || marker === 0xda) break
    if (pos + 2 > buf.length) return null
    const segLen = buf.readUInt16BE(pos)
    if (segLen < 2 || pos + segLen > buf.length) return null
    const isSof = (
      (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf)
    )
    if (isSof) {
      if (segLen < 7) return null
      const height = buf.readUInt16BE(pos + 3)
      const width = buf.readUInt16BE(pos + 5)
      if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION) return null
      // Require EOI marker (FF D9) after SOF to reject truncated JPEG streams
      if (buf.indexOf(JPEG_EOI, pos + segLen) === -1) return null
      return { mime: 'image/jpeg', ext: '.jpg', width, height }
    }
    pos += segLen
  }
  return null
}

function parseWebp(buf) {
  if (buf.length < 20) return null
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF') return null
  if (buf.subarray(8, 12).toString('ascii') !== 'WEBP') return null
  const riffSize = buf.readUInt32LE(4)
  if (riffSize + 8 > buf.length + 1) return null
  const chunk = buf.subarray(12, 16).toString('ascii')
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
    if (width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
      return { mime: 'image/webp', ext: '.webp', width, height }
    }
  } else if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const b0 = buf[21]
    const b1 = buf[22]
    const b2 = buf[23]
    const b3 = buf[24]
    const width = 1 + (b0 | ((b1 & 0x3f) << 8))
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10))
    if (width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
      return { mime: 'image/webp', ext: '.webp', width, height }
    }
  } else if (chunk === 'VP8 ' && buf.length >= 30) {
    if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff
      const height = buf.readUInt16LE(28) & 0x3fff
      if (width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
        return { mime: 'image/webp', ext: '.webp', width, height }
      }
    }
  }
  return null
}

function parseSvg(buf) {
  if (buf.length < 10 || buf.includes(0x00)) return null
  const text = buf.toString('utf8').trim()
  if (!/<svg[\s>]/i.test(text) || !/<\/svg\s*>/i.test(text)) return null
  const tagMatch = /<svg\b([^>]*)>/i.exec(text)
  const attrs = tagMatch ? tagMatch[1] : ''
  let width = null
  let height = null
  const wMatch = /\bwidth\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i.exec(attrs)
  const hMatch = /\bheight\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i.exec(attrs)
  if (wMatch) width = Math.round(Number(wMatch[1]))
  if (hMatch) height = Math.round(Number(hMatch[1]))
  if (!width || !height) {
    const vbMatch = /\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*["']/i.exec(attrs)
    if (vbMatch) {
      if (!width) width = Math.round(Number(vbMatch[1]))
      if (!height) height = Math.round(Number(vbMatch[2]))
    }
  }
  return {
    mime: 'image/svg+xml',
    ext: '.svg',
    width: width && width > 0 && width <= MAX_DIMENSION ? width : null,
    height: height && height > 0 && height <= MAX_DIMENSION ? height : null,
  }
}

const ZIP_MAGICS = [Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from([0x50, 0x4b, 0x05, 0x06])]
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const PDF_MAGIC = Buffer.from('%PDF-', 'ascii')
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true })

function documentMatchesMagic(buf, magic) {
  if (magic === 'pdf') return buf.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)
  if (magic === 'zip') return ZIP_MAGICS.some(m => buf.subarray(0, 4).equals(m))
  if (magic === 'ole') return buf.subarray(0, OLE_MAGIC.length).equals(OLE_MAGIC)
  return false
}

function isUtf8Text(buf) {
  if (buf.includes(0x00)) return false
  try {
    UTF8_FATAL.decode(buf)
    return true
  } catch {
    return false
  }
}

/** #71: pick the document type of an upload from its file extension, falling back to the claimed MIME. */
function resolveDocumentType(originalName, normalizedClaim) {
  const ext = attachmentExtension(originalName)
  const byName = documentTypeForName(originalName)
  if (byName) return { ext, type: byName }
  if (!ext && isDocumentMime(normalizedClaim)) {
    for (const [e, t] of Object.entries(DOCUMENT_ATTACHMENT_TYPES)) {
      if (t.mime === normalizedClaim) return { ext: e, type: t }
    }
    if (normalizedClaim.startsWith('text/')) return { ext: '.txt', type: DOCUMENT_ATTACHMENT_TYPES['.txt'] }
  }
  return null
}

function inspectDocumentBuffer(buf, { ext, type }) {
  if (type.kind === 'text') {
    if (!isUtf8Text(buf)) {
      throw makeAttachmentError(`${type.label} 文件不是有效的 UTF-8 文本`, { code: 'ATTACHMENT_INVALID', status: 400 })
    }
  } else if (!documentMatchesMagic(buf, type.magic)) {
    throw makeAttachmentError(`${type.label} 文件已损坏或内容与扩展名 ${ext} 不符`, { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  return { mime: type.mime, ext, width: null, height: null, kind: type.kind }
}

const SUPPORTED_TYPES_TEXT = 'PNG / JPEG / WebP / GIF / SVG 图片，或 TXT / Markdown / CSV / JSON / LOG / YAML / XML / PDF / Word / Excel / PowerPoint / ZIP 文档'

/** #75: true when the bytes are a supported raster image or an SVG (used for extension-less / generic uploads). */
function looksLikeImage(buf) {
  return Boolean(parsePng(buf) || parseJpeg(buf) || parseGif(buf) || parseWebp(buf) || parseSvg(buf))
}

/**
 * Validate an upload. Order (#75):
 *   1. executable / installer extension or MIME → 415 ATTACHMENT_BLOCKED_TYPE (never stored);
 *   2. image MIME / image extension → images by byte signature (unchanged, corrupt images stay 400);
 *   3. #71 documents by extension (or document MIME without extension) → signature / UTF-8 check;
 *   4. extension-less generic upload whose bytes are an image → image (screenshots pasted without a name);
 *   5. anything else → `other`: stored as application/octet-stream, served only as a sandboxed download.
 * Returns `{ mime, ext, width, height, kind? }`.
 */
export function inspectAttachmentBuffer(buf, { claimedMime = '', originalName = '' } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw makeAttachmentError('上传文件为空，拒绝保存', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw makeAttachmentError(
      `附件体积 ${(buf.length / (1024 * 1024)).toFixed(2)} MB 超过上限 ${MAX_ATTACHMENT_MB} MB`,
      { code: 'ATTACHMENT_TOO_LARGE', status: 413 },
    )
  }
  const normalizedClaim = normalizeAttachmentMime(claimedMime)
  // #75: judge the name that will be stored and downloaded (sanitizeOriginalName strips controls / format chars
  // and truncates to 160 chars), never the raw one: otherwise "evil.exe\0" or a long "….exe.txt" passes as
  // `other` / text and is then saved as "evil.exe".
  const name = String(originalName || '') ? sanitizeOriginalName(originalName, '') : ''
  const ext = attachmentExtension(name)
  if (isBlockedAttachment(name, normalizedClaim)) {
    const what = BLOCKED_ATTACHMENT_EXTENSIONS.includes(ext) ? ext : normalizedClaim
    throw makeAttachmentError(
      `不能上传可执行或安装程序文件 (${what})，可上传图片、常用文档（Markdown / PDF / Word / Excel / PowerPoint / JSON 等）及其它普通文件`,
      { code: 'ATTACHMENT_BLOCKED_TYPE', status: 415 },
    )
  }
  if (IMAGE_ATTACHMENT_MIMES.includes(normalizedClaim)) return inspectImageBuffer(buf, { claimedMime, originalName: name })
  // A known image extension is always validated as an image (claim kept: corrupt → 400, odd claim → 415, never `other`).
  if (Object.hasOwn(IMAGE_EXT_TO_MIME, ext)) return inspectImageBuffer(buf, { claimedMime, originalName: name })
  const doc = resolveDocumentType(name, normalizedClaim)
  if (doc) return inspectDocumentBuffer(buf, doc)
  const generic = !normalizedClaim || normalizedClaim === 'application/octet-stream'
  if (!ext && generic && looksLikeImage(buf)) return inspectImageBuffer(buf, { claimedMime: '', originalName: name })
  return { mime: OTHER_ATTACHMENT_MIME, ext: ext || '.bin', width: null, height: null, kind: 'other' }
}

export function inspectImageBuffer(buf, { claimedMime = '', originalName = '' } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw makeAttachmentError('上传文件为空，拒绝保存', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw makeAttachmentError(
      `图片体积 ${(buf.length / (1024 * 1024)).toFixed(2)} MB 超过上限 ${MAX_ATTACHMENT_MB} MB`,
      { code: 'ATTACHMENT_TOO_LARGE', status: 413 },
    )
  }

  const normalizedClaim = normalizeAttachmentMime(claimedMime)
  const extFromName = extname(String(originalName || '')).toLowerCase()

  if (
    normalizedClaim
    && normalizedClaim !== 'application/octet-stream'
    && !Object.hasOwn(ALLOWED_ATTACHMENT_MIMES, normalizedClaim)
  ) {
    throw makeAttachmentError(
      `不支持的文件类型 (${normalizedClaim})，仅允许 ${SUPPORTED_TYPES_TEXT}`,
      { code: 'ATTACHMENT_UNSUPPORTED_TYPE', status: 415 },
    )
  }

  const detected = parsePng(buf) || parseJpeg(buf) || parseGif(buf) || parseWebp(buf)
  if (detected) {
    if (normalizedClaim === 'image/svg+xml') {
      throw makeAttachmentError('文件内容与声明的 SVG 类型不匹配', { code: 'ATTACHMENT_INVALID', status: 400 })
    }
    return detected
  }

  if (
    normalizedClaim === 'image/svg+xml'
    || (!normalizedClaim && extFromName === '.svg')
    || (normalizedClaim === 'application/octet-stream' && extFromName === '.svg')
  ) {
    const svg = parseSvg(buf)
    if (svg) return svg
    throw makeAttachmentError('SVG 文件格式无效或已损坏', { code: 'ATTACHMENT_INVALID', status: 400 })
  }

  if (!normalizedClaim || normalizedClaim === 'application/octet-stream') {
    const maybeSvg = parseSvg(buf)
    if (maybeSvg) return maybeSvg
    if (extFromName && !Object.hasOwn(IMAGE_EXT_TO_MIME, extFromName)) {
      throw makeAttachmentError(
        `不支持的文件扩展名 (${extFromName})，仅允许 ${SUPPORTED_TYPES_TEXT}`,
        { code: 'ATTACHMENT_UNSUPPORTED_TYPE', status: 415 },
      )
    }
  }

  throw makeAttachmentError('图片文件已损坏或不是有效的受支持图片格式', { code: 'ATTACHMENT_INVALID', status: 400 })
}

function parseContentDisposition(headerValue) {
  const out = { name: '', filename: '' }
  const str = String(headerValue || '')
  const nameMatch = /;\s*name="([^"]*)"/i.exec(str)
  if (nameMatch) out.name = nameMatch[1]
  const fnStarMatch = /;\s*filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(str)
  if (fnStarMatch) {
    try {
      out.filename = decodeURIComponent(fnStarMatch[1].trim().replace(/^"|"$/g, ''))
      return out
    } catch {}
  }
  const fnMatch = /;\s*filename="([^"]*)"/i.exec(str)
  if (fnMatch) out.filename = fnMatch[1]
  return out
}

export function parseMultipartFormData(bodyBuf, contentType) {
  const ct = String(contentType || '')
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(ct)
  const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]) : ''
  if (!boundary) {
    throw makeAttachmentError('multipart/form-data 缺少 boundary 参数', { code: 'ATTACHMENT_INVALID', status: 400 })
  }

  const delim = Buffer.from(`--${boundary}`)
  const sep = Buffer.from('\r\n\r\n')
  const fields = {}
  let file = null

  let pos = bodyBuf.indexOf(delim)
  if (pos === -1) {
    throw makeAttachmentError('multipart/form-data 内容格式非法', { code: 'ATTACHMENT_INVALID', status: 400 })
  }

  while (pos !== -1) {
    pos += delim.length
    // Closing boundary `--boundary--`
    if (bodyBuf[pos] === 0x2d && bodyBuf[pos + 1] === 0x2d) break
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2
    else if (bodyBuf[pos] === 0x0a) pos += 1

    const next = bodyBuf.indexOf(delim, pos)
    if (next === -1) break

    let partEnd = next
    if (partEnd >= 2 && bodyBuf[partEnd - 2] === 0x0d && bodyBuf[partEnd - 1] === 0x0a) {
      partEnd -= 2
    } else if (partEnd >= 1 && bodyBuf[partEnd - 1] === 0x0a) {
      partEnd -= 1
    }

    const headerEnd = bodyBuf.indexOf(sep, pos)
    if (headerEnd === -1 || headerEnd > partEnd) {
      pos = next
      continue
    }

    const headerText = bodyBuf.subarray(pos, headerEnd).toString('utf8')
    const dataBuf = bodyBuf.subarray(headerEnd + sep.length, partEnd)
    const headers = {}
    for (const line of headerText.split(/\r?\n/)) {
      const idx = line.indexOf(':')
      if (idx === -1) continue
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
    }

    const disp = parseContentDisposition(headers['content-disposition'])
    if (disp.filename || disp.name === 'file') {
      file = {
        fieldName: disp.name || 'file',
        originalName: disp.filename || '',
        mime: headers['content-type'] || '',
        buffer: dataBuf, // #75: a view into the request body, not a third 50 MiB copy
      }
    } else if (disp.name) {
      fields[disp.name] = dataBuf.toString('utf8').trim()
    }

    pos = next
  }

  return { fields, file }
}

export function resolveAttachmentFilePath(dataDir, relPath) {
  if (!dataDir || !relPath) return null
  const root = resolve(dataDir, 'attachments')
  return safeJoin(root, String(relPath))
}

/** RFC 6266 `attachment` disposition with an ASCII fallback and a UTF-8 `filename*` (Chinese names survive). */
export function attachmentDisposition(filename, fallbackExt = '.bin') {
  const safe = sanitizeOriginalName(filename || `file${fallbackExt}`, fallbackExt)
  const ext = extname(safe)
  const asciiStem = safe.slice(0, safe.length - ext.length).replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_').trim() || 'file'
  // #75: replace (never delete) non-ASCII in the extension too, so "x.ex中e" cannot become "x.exe" for clients that
  // only read the legacy filename="…" parameter.
  const ascii = `${asciiStem}${ext.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_')}`
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

export function buildAttachmentResponseHeaders(mime, { sha256 = '', filename = '', immutable = true } = {}) {
  const isImage = IMAGE_ATTACHMENT_MIMES.includes(mime)
  const isText = !isImage && (mime.startsWith('text/') || /^application\/(json|x-ndjson|yaml|toml|xml)$/.test(mime))
  const headers = {
    'content-type': isText ? `${mime}; charset=utf-8` : mime,
    'x-content-type-options': 'nosniff',
    'cache-control': immutable ? 'private, max-age=31536000, immutable' : 'no-cache',
  }
  if (sha256) headers.etag = `"${sha256}"`
  if (!isImage) {
    // #71 documents: never rendered by the browser as a page (no inline HTML/PDF/script execution); the UI previews
    // text via fetch() and offers downloads with the original name.
    headers['content-security-policy'] = "sandbox; default-src 'none'"
    headers['content-disposition'] = attachmentDisposition(filename, extname(String(filename || '')) || '.bin')
  }
  if (mime === 'image/svg+xml') {
    headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
    headers['content-disposition'] = attachmentDisposition(filename || 'image.svg', '.svg')
  }
  return headers
}

function writeFileAtomic(absPath, buffer) {
  const tmpPath = `${absPath}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, buffer)
    renameSync(tmpPath, absPath)
  } catch (err) {
    try { unlinkSync(tmpPath) } catch {}
    throw err
  }
}

export function storeAttachment({
  db,
  dataDir,
  buffer,
  originalName = '',
  claimedMime = '',
  scope = 'general',
}) {
  if (!db || !dataDir) {
    throw makeAttachmentError('附件存储未初始化', { code: 'ATTACHMENT_INVALID', status: 500 })
  }
  const info = inspectAttachmentBuffer(buffer, { claimedMime, originalName })
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  const safeScope = normalizeAttachmentScope(scope)
  const safeName = sanitizeOriginalName(originalName || (info.kind === 'other' ? `file${info.ext}` : ''), info.ext)

  // Deduplicate by SHA-256 when disk blob is still intact
  const existing = db.getAttachmentBySha256(sha256)
  if (existing) {
    const absExisting = resolveAttachmentFilePath(dataDir, existing.relPath)
    if (absExisting && existsSync(absExisting)) {
      const updated = db.incrementAttachmentReuse?.(existing.id) || {
        ...existing,
        reuseCount: Number(existing.reuseCount || 0) + 1,
      }
      return {
        deduplicated: true,
        attachment: {
          ...updated,
          url: `/api/attachments/${updated.id}`,
          localPath: absExisting,
        },
      }
    }
    if (absExisting) {
      mkdirSync(dirname(absExisting), { recursive: true })
      writeFileAtomic(absExisting, buffer)
      const updated = db.incrementAttachmentReuse?.(existing.id) || {
        ...existing,
        reuseCount: Number(existing.reuseCount || 0) + 1,
      }
      return {
        deduplicated: true,
        attachment: {
          ...updated,
          url: `/api/attachments/${updated.id}`,
          localPath: absExisting,
        },
      }
    }
  }

  const id = `att-${randomBytes(6).toString('hex')}`
  const ym = new Date().toISOString().slice(0, 7)
  const relPath = `${ym}/${id}${info.ext}`
  const absPath = resolveAttachmentFilePath(dataDir, relPath)
  if (!absPath) {
    throw makeAttachmentError('附件存储路径校验失败', { code: 'ATTACHMENT_INVALID', status: 400 })
  }

  mkdirSync(dirname(absPath), { recursive: true })
  writeFileAtomic(absPath, buffer)

  const record = db.createAttachment({
    id,
    originalName: safeName,
    mime: info.mime,
    size: buffer.length,
    sha256,
    width: info.width,
    height: info.height,
    relPath,
    scope: safeScope,
  })

  return {
    deduplicated: false,
    attachment: {
      ...record,
      url: `/api/attachments/${record.id}`,
      localPath: absPath,
    },
  }
}

// What storeAttachment leaves on disk: <YYYY-MM>/<id><ext>, and <id><ext>.<8 hex>.tmp while the file is being written.
const STORED_MONTH_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/
const STORED_FILE_RE = /^(att-[0-9a-f]{12})\.[a-z0-9]{1,10}(?:\.[0-9a-f]{8}\.tmp)?$/

/**
 * #441 Stored files whose id is not in `knownIds`, last changed before `olderThan`, as [{ id, path }]. Read-only.
 * Only names storeAttachment gives, in the place it puts them. Symlinks are never followed, not even the attachments
 * directory itself: it may be shared with a data directory whose database knows these files.
 */
export function listUnknownAttachmentFiles({ dataDir, knownIds, olderThan }) {
  const root = resolve(dataDir, 'attachments')
  const lstat = path => { try { return lstatSync(path) } catch { return null } }
  const names = dir => { try { return lstat(dir)?.isDirectory() ? readdirSync(dir).sort() : [] } catch { return [] } }
  const files = []
  for (const month of names(root)) {
    if (!STORED_MONTH_RE.test(month)) continue
    for (const name of names(join(root, month))) {
      const id = STORED_FILE_RE.exec(name)?.[1]
      if (!id || knownIds.has(id)) continue
      const path = join(root, month, name)
      const st = lstat(path)
      if (st?.isFile() && st.mtimeMs < olderThan) files.push({ id, path })
    }
  }
  return files
}

export function loadAttachment({ db, dataDir, id }) {
  const rawId = String(id || '')
  if (!ATTACHMENT_ID_RE.test(rawId)) {
    throw makeAttachmentError('非法附件 ID', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  const record = db.getAttachment(rawId)
  if (!record) {
    throw makeAttachmentError(`附件不存在: ${rawId}`, { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
  }
  const absPath = resolveAttachmentFilePath(dataDir, record.relPath)
  if (!absPath) {
    throw makeAttachmentError('附件路径越界', { code: 'ATTACHMENT_INVALID', status: 403 })
  }
  let lst
  try {
    lst = lstatSync(absPath)
  } catch {
    throw makeAttachmentError(`附件文件缺失: ${rawId}`, { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
  }
  if (!lst.isFile() || lst.isSymbolicLink()) {
    throw makeAttachmentError('附件文件类型非法', { code: 'ATTACHMENT_INVALID', status: 403 })
  }
  const buffer = readFileSync(absPath)
  const storedExt = extname(record.relPath) || '.bin'
  const isImage = IMAGE_ATTACHMENT_MIMES.includes(record.mime)
  const headers = buildAttachmentResponseHeaders(record.mime, {
    sha256: record.sha256,
    // Images keep the id-based name (unchanged); documents download under their original name.
    filename: isImage ? `${record.id}${storedExt}` : sanitizeOriginalName(record.originalName || `${record.id}${storedExt}`, storedExt),
    immutable: true,
  })
  return { record, buffer, headers }
}

export function removeAttachment({ db, dataDir, id }) {
  if (!db || !dataDir) {
    throw makeAttachmentError('附件存储未初始化', { code: 'ATTACHMENT_INVALID', status: 500 })
  }
  const rawId = String(id || '')
  if (!ATTACHMENT_ID_RE.test(rawId)) {
    throw makeAttachmentError('非法附件 ID', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  const record = db.getAttachment(rawId)
  if (!record) {
    return { removed: false, fileDeleted: false }
  }
  const absPath = resolveAttachmentFilePath(dataDir, record.relPath)
  if (!absPath) {
    throw makeAttachmentError('附件路径越界', { code: 'ATTACHMENT_INVALID', status: 403 })
  }

  let fileDeleted = false
  let lst = null
  try {
    lst = lstatSync(absPath)
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (lst && (!lst.isFile() || lst.isSymbolicLink())) {
    throw makeAttachmentError('附件文件类型非法', { code: 'ATTACHMENT_INVALID', status: 403 })
  }

  const { deleted } = db.deleteAttachment(record.id)
  if (deleted && lst) {
    try {
      unlinkSync(absPath)
      fileDeleted = true
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
  }
  return { removed: Boolean(deleted), fileDeleted }
}

export function loadRepoImageAsset({ db, projectId, relPath, todoId = '' }) {
  const pid = String(projectId || '').trim()
  const rawRel = String(relPath || '').trim()
  const tid = String(todoId || '').trim()
  if (!pid || !rawRel || rawRel.includes('\0') || rawRel.includes('\\')) {
    throw makeAttachmentError('缺少项目或图片路径参数', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  if (rawRel.startsWith('/') || rawRel.split('/').some(seg => seg === '..')) {
    throw makeAttachmentError('仓库图片路径不允许越界或使用绝对路径', { code: 'ATTACHMENT_INVALID', status: 403 })
  }
  const normRel = rawRel.replace(/^\.\//, '')
  const ext = extname(normRel).toLowerCase()

  let mime = ''
  if (tid) {
    if (!SAFE_TODO_ID_RE.test(tid)) {
      throw makeAttachmentError('任务卡 ID 非法', { code: 'ATTACHMENT_INVALID', status: 400 })
    }
    mime = RASTER_IMAGE_EXT_TO_MIME[ext] || ''
    if (!mime) {
      throw makeAttachmentError(
        `不支持的工作树证据图片格式 (${ext || 'unknown'})`,
        { code: 'ATTACHMENT_UNSUPPORTED_TYPE', status: 415 },
      )
    }
    if (!isAllowedWorktreeAssetPath(normRel)) {
      throw makeAttachmentError('工作树图片路径不在允许的白名单目录内', { code: 'ATTACHMENT_INVALID', status: 403 })
    }
  } else {
    mime = IMAGE_EXT_TO_MIME[ext] || ''
    if (!mime) {
      throw makeAttachmentError(
        `不支持的仓库图片格式 (${ext || 'unknown'})`,
        { code: 'ATTACHMENT_UNSUPPORTED_TYPE', status: 415 },
      )
    }
  }

  const project = db.getProject(pid)
  if (!project || !project.repoPath) {
    throw makeAttachmentError('项目不存在或未绑定仓库路径', { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
  }

  let resolvedReal = ''
  if (tid) {
    const todo = db.getTodo(tid)
    if (!todo) {
      throw makeAttachmentError(`任务卡不存在: ${tid}`, { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
    }
    if (todo.projectId !== pid) {
      throw makeAttachmentError('任务卡不属于指定项目，已拒绝读取工作树图片', { code: 'ATTACHMENT_INVALID', status: 403 })
    }
    const resolveUnderRoot = rootPath => {
      if (!rootPath) return ''
      let realRoot
      try {
        realRoot = realpathSync(resolve(rootPath))
      } catch {
        return ''
      }
      const candidate = safeJoin(realRoot, normRel)
      if (!candidate) {
        throw makeAttachmentError('仓库图片路径越界', { code: 'ATTACHMENT_INVALID', status: 403 })
      }
      let lst
      try {
        lst = lstatSync(candidate)
      } catch {
        return ''
      }
      let realTarget
      try {
        realTarget = realpathSync(candidate)
      } catch {
        if (lst.isSymbolicLink()) {
          throw makeAttachmentError('仓库图片软链越界，已拒绝读取', { code: 'ATTACHMENT_INVALID', status: 403 })
        }
        return ''
      }
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
        throw makeAttachmentError('仓库图片软链越界，已拒绝读取', { code: 'ATTACHMENT_INVALID', status: 403 })
      }
      const realRel = relative(realRoot, realTarget).split(sep).join('/')
      if (!isAllowedWorktreeAssetPath(realRel)) {
        throw makeAttachmentError('工作树图片软链超出白名单目录，已拒绝读取', { code: 'ATTACHMENT_INVALID', status: 403 })
      }
      return realTarget
    }

    resolvedReal = todo.worktreePath ? resolveUnderRoot(todo.worktreePath) : ''
    if (!resolvedReal) {
      resolvedReal = resolveUnderRoot(project.repoPath)
    }
    if (!resolvedReal) {
      throw makeAttachmentError(`仓库图片不存在: ${normRel}`, { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
    }
  } else {
    let repoRoot
    try {
      repoRoot = realpathSync(resolve(project.repoPath))
    } catch {
      throw makeAttachmentError('项目仓库目录不可访问', { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
    }

    const candidate = safeJoin(repoRoot, normRel)
    if (!candidate) {
      throw makeAttachmentError('仓库图片路径越界', { code: 'ATTACHMENT_INVALID', status: 403 })
    }

    try {
      resolvedReal = realpathSync(candidate)
    } catch {
      throw makeAttachmentError(`仓库图片不存在: ${rawRel}`, { code: 'ATTACHMENT_NOT_FOUND', status: 404 })
    }

    if (resolvedReal !== repoRoot && !resolvedReal.startsWith(repoRoot + sep)) {
      throw makeAttachmentError('仓库图片软链越界，已拒绝读取', { code: 'ATTACHMENT_INVALID', status: 403 })
    }
  }

  const st = statSync(resolvedReal)
  if (!st.isFile()) {
    throw makeAttachmentError('目标路径不是文件', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  if (st.size === 0) {
    throw makeAttachmentError('仓库图片为空文件', { code: 'ATTACHMENT_INVALID', status: 400 })
  }
  if (st.size > MAX_ATTACHMENT_BYTES) {
    throw makeAttachmentError(`仓库图片超过 ${MAX_ATTACHMENT_MB} MB 大小限制`, { code: 'ATTACHMENT_TOO_LARGE', status: 413 })
  }

  const buffer = readFileSync(resolvedReal)
  const headers = buildAttachmentResponseHeaders(mime, {
    filename: sanitizeOriginalName(normRel.split('/').pop() || `asset${ext}`, ext),
    immutable: false,
  })
  return { mime, buffer, headers }
}

/** #170: magic-byte raster image parser shared with project avatars (PNG / JPEG / GIF / WebP). */
export function detectRasterImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null
  return parsePng(buf) || parseJpeg(buf) || parseGif(buf) || parseWebp(buf) || null
}
