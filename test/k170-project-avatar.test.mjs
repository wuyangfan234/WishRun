// @tier render @area projects
// #170 项目自定义头像：单源校验/魔数/大小与尺寸上限/鉴权与项目存在性/替换与重置及删项目清理/重启持久化/
// 破图回退默认色块/前后端全处展示一致性与响应式真渲染（1440 / 390 / 360，中英 × 明暗）。
// IC_K170_EVIDENCE=1 node --test test/k170-project-avatar.test.mjs 输出前后截图与测量报告到 evidence/k170-project-avatar/。
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { deflateSync } from 'node:zlib'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { setPasswordInDb } from '../src/auth.mjs'
import {
  MAX_PROJECT_AVATAR_BYTES,
  MAX_PROJECT_AVATAR_DIMENSION,
  MAX_PROJECT_AVATAR_MB,
  PROJECT_AVATAR_FILE_RE,
  inspectProjectAvatarBuffer,
  loadProjectAvatar,
} from '../src/project-avatars.mjs'
import * as sharedTypes from '../src/shared/attachment-types.mjs'
import * as avatarLib from '../frontend/src/lib/project-avatar.js'
import { evidenceOut } from './helpers/evidence-out.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot, tempDir } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const quietLog = () => ({ info() {}, warn() {}, error() {}, debug() {} })

// ---- Synthetic valid raster image builders (zero external deps) --------------------------------------------
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

/** Valid patterned RGBA PNG (distinct geometric emblem so screenshots visibly confirm image rendering & cover crop). */
function makePng(width, height, [r, g, b, a] = [19, 111, 98, 255]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const cx = (width - 1) / 2
  const cy = (height - 1) / 2
  const radius = Math.min(width, height) * 0.34
  const rows = []
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 4)
    row[0] = 0
    for (let x = 0; x < width; x++) {
      const dx = x - cx
      const dy = y - cy
      const dist = Math.hypot(dx, dy)
      let pr = r; let pg = g; let pb = b; let pa = a
      if (dist <= radius * 0.55) {
        pr = 255; pg = 250; pb = 235; pa = 255
      } else if (dist <= radius) {
        pr = 242; pg = 179; pb = 65; pa = 255
      } else if (Math.abs(dx) < Math.max(1, width * 0.04) || Math.abs(dy) < Math.max(1, height * 0.06)) {
        pr = Math.min(255, r + 40); pg = Math.min(255, g + 45); pb = Math.min(255, b + 40); pa = 255
      }
      row[1 + x * 4] = pr
      row[2 + x * 4] = pg
      row[3 + x * 4] = pb
      row[4 + x * 4] = pa
    }
    rows.push(row)
  }
  const idat = deflateSync(Buffer.concat(rows))
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

/** Small synthetic PNG header claiming huge dimensions (decompression bomb test, tiny byte footprint). */
function makePngHeaderBomb(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 0]))), pngChunk('IEND', Buffer.alloc(0))])
}

/** Valid solid-color GIF89a (renders cleanly in Chromium). */
function makeGif(width, height, [r, g, b] = [196, 62, 58]) {
  // 2-color palette (index 0 = [r,g,b], index 1 = white), LZW min code size = 2, clear+0+end for tiny stream,
  // or explicit uncompressed LZW sub-blocks for any width*height <= 64*64.
  const pixels = width * height
  // Simple bit-packing LZW encoder emitting clear(4) + pixel(0) codes + EOI(5) with 3-bit codes (reset before table grows past 7)
  const bits = []
  const pushBits = (val, n) => { for (let i = 0; i < n; i++) bits.push((val >> i) & 1) }
  pushBits(4, 3) // clear
  let count = 0
  for (let i = 0; i < pixels; i++) {
    pushBits(0, 3)
    count += 1
    if (count === 2) { pushBits(4, 3); count = 0 } // keep code width pinned at 3 bits
  }
  pushBits(5, 3) // EOI
  const bytes = []
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0
    for (let k = 0; k < 8 && i + k < bits.length; k++) v |= bits[i + k] << k
    bytes.push(v)
  }
  const blocks = []
  for (let i = 0; i < bytes.length; i += 255) {
    const chunk = bytes.slice(i, i + 255)
    blocks.push(Buffer.from([chunk.length, ...chunk]))
  }
  const head = Buffer.alloc(19)
  head.write('GIF89a', 0, 6, 'ascii')
  head.writeUInt16LE(width, 6)
  head.writeUInt16LE(height, 8)
  head[10] = 0x80 // GCT flag, 2 colors
  head[11] = 0
  head[12] = 0
  head[13] = r; head[14] = g; head[15] = b
  head[16] = 255; head[17] = 255; head[18] = 255
  const img = Buffer.alloc(11)
  img[0] = 0x2c
  img.writeUInt16LE(0, 1)
  img.writeUInt16LE(0, 3)
  img.writeUInt16LE(width, 5)
  img.writeUInt16LE(height, 7)
  img[9] = 0
  img[10] = 2 // LZW min code size
  return Buffer.concat([head, img, ...blocks, Buffer.from([0x00, 0x3b])])
}

/** Valid minimal JPEG (SOI + SOF0 4x4 + EOI — accepted by parseJpeg). */
function makeMinimalJpeg(width = 4, height = 4) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ])
}

/** Valid minimal lossless WebP (RIFF/WEBP/VP8L 8x8). */
function makeMinimalWebp(width = 8, height = 8) {
  const w = width - 1
  const h = height - 1
  const b0 = w & 0xff
  const b1 = ((w >> 8) & 0x3f) | ((h & 0x03) << 6)
  const b2 = (h >> 2) & 0xff
  const b3 = (h >> 10) & 0x0f
  const payload = Buffer.from([0x2f, b0, b1, b2, b3, 0x00, 0x00, 0x00])
  const chunk = Buffer.alloc(8 + payload.length)
  chunk.write('VP8L', 0, 4, 'ascii')
  chunk.writeUInt32LE(payload.length, 4)
  payload.copy(chunk, 8)
  const out = Buffer.alloc(12 + chunk.length)
  out.write('RIFF', 0, 4, 'ascii')
  out.writeUInt32LE(4 + chunk.length, 4)
  out.write('WEBP', 8, 4, 'ascii')
  chunk.copy(out, 12)
  return out
}

function multipartFile(boundary, { filename, mime, data, fieldName = 'file' }) {
  return Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
}

function rawReq(port, { method = 'GET', path, headers = {}, body = null, chunked = false }) {
  return new Promise((resolve, reject) => {
    const h = { ...headers }
    if (body && !chunked) h['content-length'] = String(body.length)
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers: h }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        let json = null
        try { json = JSON.parse(buf.toString('utf8')) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buffer: buf, json })
      })
    })
    req.on('error', err => (err.code === 'EPIPE' || err.code === 'ECONNRESET' ? null : reject(err)))
    if (body) {
      if (chunked) {
        const step = 512 * 1024
        for (let i = 0; i < body.length; i += step) req.write(body.subarray(i, i + step))
      } else {
        req.write(body)
      }
    }
    req.end()
  })
}

function listAvatarFiles(dataDir) {
  const dir = join(dataDir, 'project-avatars')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(n => !n.endsWith('.tmp')).sort()
}

// ---- 1. Single-source constants & frontend model / URL safety ----------------------------------------------
test('#170 单源类型/上限常数一致、前端 URL 安全守卫与默认色块模型回退', () => {
  assert.deepEqual(sharedTypes.PROJECT_AVATAR_MIMES, ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
  assert.ok(!sharedTypes.PROJECT_AVATAR_MIMES.includes('image/svg+xml'), 'SVG excluded for project avatars')
  assert.equal(MAX_PROJECT_AVATAR_BYTES, sharedTypes.MAX_PROJECT_AVATAR_BYTES)
  assert.ok(MAX_PROJECT_AVATAR_BYTES <= sharedTypes.MAX_ATTACHMENT_BYTES)
  assert.equal(avatarLib.MAX_PROJECT_AVATAR_BYTES, sharedTypes.MAX_PROJECT_AVATAR_BYTES)
  assert.equal(avatarLib.formatProjectAvatarLimit(), `${MAX_PROJECT_AVATAR_MB} MB`)

  // Client pre-check mirrors backend allowlist / blocklist / size cap.
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'a.png', type: 'image/png', size: 1024 }), '')
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'a.jpg', type: 'image/jpeg', size: 1024 }), '')
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'a.webp', type: 'image/webp', size: 1024 }), '')
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'a.gif', type: 'image/gif', size: 1024 }), '')
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'a.png', type: 'image/png', size: 0 }), 'empty')
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'run.sh', type: 'application/x-sh', size: 100 }), 'blocked')
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'evil.exe', type: 'image/png', size: 100 }), 'blocked')
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'icon.svg', type: 'image/svg+xml', size: 100 }), 'unsupported')
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'doc.pdf', type: 'application/pdf', size: 100 }), 'unsupported')
  assert.equal(sharedTypes.projectAvatarRejection({ name: 'big.png', type: 'image/png', size: MAX_PROJECT_AVATAR_BYTES + 1 }), 'too_large')

  // Same-origin URL guard rejects external URLs, protocol-relative URLs, JS schemes, SVG data URLs and traversal.
  assert.equal(avatarLib.safeProjectAvatarUrl('/api/projects/proj-1/avatar?v=12345'), '/api/projects/proj-1/avatar?v=12345')
  assert.equal(avatarLib.safeProjectAvatarUrl('/api/projects/proj-1/avatar'), '/api/projects/proj-1/avatar')
  for (const bad of [
    '', 'https://example.com/a.png', '//example.com/a.png', 'javascript:alert(1)',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', '/api/projects/../etc/avatar', '/api/projects/a%2fb/avatar',
  ]) {
    assert.equal(avatarLib.safeProjectAvatarUrl(bad), '', `reject ${bad}`)
  }
  assert.equal(avatarLib.safeProjectAvatarPreviewUrl('blob:http://127.0.0.1:47100/abc'), 'blob:http://127.0.0.1:47100/abc')
  assert.equal(avatarLib.safeProjectAvatarPreviewUrl('data:image/svg+xml;base64,PHN2Zz4='), '')

  const withImg = avatarLib.projectAvatarModel({ name: 'Atlas', accent: '#67B970', avatarUrl: '/api/projects/atlas/avatar?v=1' }, 'sm')
  assert.equal(withImg.hasImage, true)
  assert.equal(withImg.imageUrl, '/api/projects/atlas/avatar?v=1')
  assert.equal(withImg.initial, 'A')
  const withoutImg = avatarLib.projectAvatarModel({ name: 'Atlas', accent: '#67B970', avatarUrl: '' }, 'sm')
  assert.equal(withoutImg.hasImage, false)
  assert.equal(withoutImg.imageUrl, '')
  assert.equal(withoutImg.background, '#67B970')
})

// ---- 2. Strict magic-byte & anti-spoofing validator --------------------------------------------------------
test('#170 魔数校验：合法 PNG/JPEG/WebP/GIF 通过，拒绝空文件/可执行/SVG/伪造魔数/MIME或扩展名不符/超限体积/超限尺寸', () => {
  const png = makePng(16, 12)
  const gif = makeGif(8, 8)
  const jpg = makeMinimalJpeg(10, 6)
  const webp = makeMinimalWebp(12, 12)

  assert.deepEqual(inspectProjectAvatarBuffer(png, { claimedMime: 'image/png', originalName: 'logo.png' }), { mime: 'image/png', ext: '.png', width: 16, height: 12 })
  assert.deepEqual(inspectProjectAvatarBuffer(gif, { claimedMime: 'image/gif', originalName: 'logo.gif' }), { mime: 'image/gif', ext: '.gif', width: 8, height: 8 })
  assert.deepEqual(inspectProjectAvatarBuffer(jpg, { claimedMime: 'image/jpeg', originalName: 'logo.jpeg' }), { mime: 'image/jpeg', ext: '.jpg', width: 10, height: 6 })
  assert.deepEqual(inspectProjectAvatarBuffer(webp, { claimedMime: 'image/webp', originalName: 'logo.webp' }), { mime: 'image/webp', ext: '.webp', width: 12, height: 12 })

  // Empty
  assert.throws(() => inspectProjectAvatarBuffer(Buffer.alloc(0), { claimedMime: 'image/png' }), e => e.status === 400 && e.code === 'ATTACHMENT_INVALID')
  // Oversized bytes
  assert.throws(
    () => inspectProjectAvatarBuffer(Buffer.alloc(MAX_PROJECT_AVATAR_BYTES + 1, 0x41), { claimedMime: 'image/png' }),
    e => e.status === 413 && e.code === 'ATTACHMENT_TOO_LARGE',
  )
  // Executable extensions & hidden control/zero-width tricks
  for (const name of ['payload.sh', 'setup.exe', 'evil.exe\0', 'evil.e\u200bxe', 'run.dmg']) {
    assert.throws(
      () => inspectProjectAvatarBuffer(png, { claimedMime: 'image/png', originalName: name }),
      e => e.status === 415 && e.code === 'ATTACHMENT_BLOCKED_TYPE',
      name,
    )
  }
  // SVG & non-image types
  const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><script>alert(1)</script></svg>')
  assert.throws(() => inspectProjectAvatarBuffer(svgBuf, { claimedMime: 'image/svg+xml', originalName: 'x.svg' }), e => e.status === 415 && e.code === 'ATTACHMENT_UNSUPPORTED_TYPE')
  assert.throws(() => inspectProjectAvatarBuffer(png, { claimedMime: 'image/png', originalName: 'x.svg' }), e => e.status === 415 && e.code === 'ATTACHMENT_UNSUPPORTED_TYPE')
  assert.throws(() => inspectProjectAvatarBuffer(Buffer.from('%PDF-1.7'), { claimedMime: 'application/pdf', originalName: 'a.pdf' }), e => e.status === 415 && e.code === 'ATTACHMENT_UNSUPPORTED_TYPE')
  // Forged non-image / SVG bytes masquerading as PNG
  assert.throws(() => inspectProjectAvatarBuffer(Buffer.from('<html><script>alert(1)</script></html>'), { claimedMime: 'image/png', originalName: 'fake.png' }), e => e.status === 400 && e.code === 'ATTACHMENT_INVALID')
  assert.throws(() => inspectProjectAvatarBuffer(svgBuf, { claimedMime: 'image/png', originalName: 'fake.png' }), e => e.status === 400 && e.code === 'ATTACHMENT_INVALID')
  // Spoofed MIME / mismatched extension against actual magic bytes (each guard independently tested)
  assert.throws(() => inspectProjectAvatarBuffer(png, { claimedMime: 'image/jpeg', originalName: '' }), e => e.status === 400 && e.code === 'ATTACHMENT_INVALID')
  assert.throws(() => inspectProjectAvatarBuffer(png, { claimedMime: 'image/jpeg', originalName: 'logo.png' }), e => e.status === 400 && e.code === 'ATTACHMENT_INVALID')
  assert.throws(() => inspectProjectAvatarBuffer(png, { claimedMime: 'application/octet-stream', originalName: 'logo.jpg' }), e => e.status === 400 && e.code === 'ATTACHMENT_INVALID')
  // Decompression-bomb dimensions > MAX_PROJECT_AVATAR_DIMENSION
  assert.throws(
    () => inspectProjectAvatarBuffer(makePngHeaderBomb(MAX_PROJECT_AVATAR_DIMENSION + 1, 64), { claimedMime: 'image/png', originalName: 'huge.png' }),
    e => e.status === 400 && e.code === 'ATTACHMENT_INVALID',
  )
})

// ---- 3. Backend HTTP API, security, auth, lifecycle, cleanup & restart persistence -------------------------
test('#170 HTTP 全链路：上传/读取/ETag/非法拒绝保旧/鉴权与同源守卫/替换清理/重置/删项目清理/回滚保文件/重启持久化/缺失回退', async t => {
  const { root: dataDir, defer } = tempDir(t, 'ic-k170-api-')
  let core = createCoreEngine({ dataDir, workspaceDir: join(dataDir, 'ws'), log: quietLog() })
  let srv = createStandaloneServer({ core, log: quietLog() })
  let { port } = await srv.listen(0)
  defer(async () => {
    await srv?.close()
    await core?.dispose?.()
  })

  const { project: pA } = await core.dispatchRpc('add-project', { name: 'atlas', displayName: '星图工坊', accent: '#67B970' })
  const { project: pB } = await core.dispatchRpc('add-project', { name: 'nova', displayName: '极光观测', accent: '#245232' })
  const adhoc = core.db.getAdhocProject()

  const pngA = makePng(32, 24, [19, 111, 98, 255])
  const gifA = makeGif(24, 24, [196, 62, 58])
  const pngB = makePng(20, 20, [91, 91, 214, 255])
  const boundary = '----k170AvatarBoundary'

  // Unset avatar returns 404 cleanly.
  const initGet = await rawReq(port, { path: `/api/projects/${pA.id}/avatar` })
  assert.equal(initGet.status, 404)
  assert.equal(initGet.json.code, 'ATTACHMENT_NOT_FOUND')

  // Upload valid PNG via multipart with dangerous filename (filename must NEVER reach disk path).
  const up1 = await rawReq(port, {
    method: 'POST',
    path: `/api/projects/${pA.id}/avatar`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: multipartFile(boundary, { filename: '../../etc/passwd.png', mime: 'image/png', data: pngA }),
  })
  assert.equal(up1.status, 200)
  assert.equal(up1.json.ok, true)
  assert.match(up1.json.project.avatarUrl, new RegExp(`^/api/projects/${pA.id}/avatar\\?v=\\d+$`))
  assert.ok(up1.json.project.avatarUpdatedAt > 0)
  // Zero private filesystem path leakage in JSON response.
  const up1Text = JSON.stringify(up1.json)
  assert.ok(!up1Text.includes(dataDir), 'response must never leak dataDir')
  assert.ok(!up1Text.includes('project-avatars'), 'response must never leak internal storage dir')
  assert.ok(!up1Text.includes('pav-'), 'response must never expose raw disk filename')

  const filesAfter1 = listAvatarFiles(dataDir)
  assert.equal(filesAfter1.length, 1)
  assert.match(filesAfter1[0], PROJECT_AVATAR_FILE_RE)
  const firstFile = filesAfter1[0]

  // GET versioned URL returns exact bytes, security headers, immutable cache and supports ETag 304.
  const got1 = await rawReq(port, { path: up1.json.project.avatarUrl })
  assert.equal(got1.status, 200)
  assert.equal(got1.headers['content-type'], 'image/png')
  assert.equal(got1.headers['x-content-type-options'], 'nosniff')
  assert.match(String(got1.headers['content-security-policy'] || ''), /default-src 'none'/)
  assert.match(String(got1.headers['cache-control'] || ''), /immutable/)
  assert.ok(got1.buffer.equals(pngA))
  const got304 = await rawReq(port, { path: up1.json.project.avatarUrl, headers: { 'if-none-match': got1.headers.etag } })
  assert.equal(got304.status, 304)
  // Unversioned GET uses no-cache so direct callers revalidate after replacement.
  const gotUnversioned = await rawReq(port, { path: `/api/projects/${pA.id}/avatar` })
  assert.equal(gotUnversioned.status, 200)
  assert.equal(gotUnversioned.headers['cache-control'], 'private, no-cache')

  // Reject invalid / forged / oversized / executable / traversal / nonexistent / system-project writes WITHOUT breaking existing avatar.
  const badCases = [
    ['forged png text', `/api/projects/${pA.id}/avatar`, multipartFile(boundary, { filename: 'fake.png', mime: 'image/png', data: Buffer.from('<script>alert(1)</script>') }), `multipart/form-data; boundary=${boundary}`, false, 400, 'ATTACHMENT_INVALID'],
    ['spoofed mime', `/api/projects/${pA.id}/avatar`, multipartFile(boundary, { filename: 'x.jpg', mime: 'image/jpeg', data: pngA }), `multipart/form-data; boundary=${boundary}`, false, 400, 'ATTACHMENT_INVALID'],
    ['svg rejected', `/api/projects/${pA.id}/avatar`, multipartFile(boundary, { filename: 'x.svg', mime: 'image/svg+xml', data: Buffer.from('<svg></svg>') }), `multipart/form-data; boundary=${boundary}`, false, 415, 'ATTACHMENT_UNSUPPORTED_TYPE'],
    ['exe blocked', `/api/projects/${pA.id}/avatar`, multipartFile(boundary, { filename: 'x.sh', mime: 'application/x-sh', data: Buffer.from('#!/bin/sh\n') }), `multipart/form-data; boundary=${boundary}`, false, 415, 'ATTACHMENT_BLOCKED_TYPE'],
    ['oversize content-length', `/api/projects/${pA.id}/avatar`, Buffer.alloc(MAX_PROJECT_AVATAR_BYTES + 1024, 0x41), 'image/png', false, 413, 'ATTACHMENT_TOO_LARGE'],
    ['oversize chunked', `/api/projects/${pA.id}/avatar`, Buffer.alloc(MAX_PROJECT_AVATAR_BYTES + 1024, 0x41), 'image/png', true, 413, 'ATTACHMENT_TOO_LARGE'],
    ['dimension bomb', `/api/projects/${pA.id}/avatar`, makePngHeaderBomb(5000, 5000), 'image/png', false, 400, 'ATTACHMENT_INVALID'],
    ['missing project', '/api/projects/proj-nonexistent/avatar', pngA, 'image/png', false, 404, 'ATTACHMENT_NOT_FOUND'],
    ['traversal id', '/api/projects/..%2Fetc/avatar', pngA, 'image/png', false, 400, 'ATTACHMENT_INVALID'],
    ['system project', `/api/projects/${adhoc.id}/avatar`, pngA, 'image/png', false, 403, 'ATTACHMENT_INVALID'],
  ]
  for (const [label, path, body, ct, chunked, wantStatus, wantCode] of badCases) {
    const r = await rawReq(port, { method: 'POST', path, headers: { 'content-type': ct }, body, chunked })
    assert.equal(r.status, wantStatus, `${label}: status ${r.status}`)
    assert.equal(r.json?.code, wantCode, `${label}: code ${r.json?.code}`)
    assert.ok(!JSON.stringify(r.json).includes(dataDir), `${label}: error must not leak dataDir`)
  }
  // Old avatar untouched on disk & DB after all rejections.
  assert.deepEqual(listAvatarFiles(dataDir), [firstFile])
  assert.equal(core.db.getProject(pA.id).avatarUrl, up1.json.project.avatarUrl)
  assert.ok((await rawReq(port, { path: up1.json.project.avatarUrl })).buffer.equals(pngA))

  // Replace avatar -> old file deleted, new file stored, update-project preserves it.
  const up2 = await rawReq(port, {
    method: 'POST',
    path: `/api/projects/${pA.id}/avatar`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: multipartFile(boundary, { filename: 'badge.gif', mime: 'image/gif', data: gifA }),
  })
  assert.equal(up2.status, 200)
  assert.ok(up2.json.project.avatarUpdatedAt > up1.json.project.avatarUpdatedAt)
  const filesAfter2 = listAvatarFiles(dataDir)
  assert.equal(filesAfter2.length, 1, 'old avatar file removed on replacement (zero orphan)')
  assert.notEqual(filesAfter2[0], firstFile)
  const got2 = await rawReq(port, { path: up2.json.project.avatarUrl })
  assert.equal(got2.status, 200)
  assert.equal(got2.headers['content-type'], 'image/gif')
  assert.ok(got2.buffer.equals(gifA))

  // Editing other project fields preserves custom avatar.
  const updated = await core.dispatchRpc('update-project', { id: pA.id, displayName: '星图工坊 v2' })
  assert.equal(updated.project.avatarUrl, up2.json.project.avatarUrl)

  // Cross-origin rejection (403 HTTP_ORIGIN_FORBIDDEN).
  const cross = await rawReq(port, {
    method: 'POST',
    path: `/api/projects/${pA.id}/avatar`,
    headers: { 'content-type': 'image/png', origin: 'https://evil.example' },
    body: pngA,
  })
  assert.equal(cross.status, 403)
  assert.equal(cross.json.code, 'HTTP_ORIGIN_FORBIDDEN')

  // Auth gate: when login enabled, unauthenticated GET/POST/DELETE -> 401; authenticated cookie -> 200.
  await setPasswordInDb(core.db, { username: 'alice', password: 'correct-horse-battery', enable: true })
  for (const method of ['GET', 'POST', 'DELETE']) {
    const unauth = await rawReq(port, {
      method,
      path: `/api/projects/${pA.id}/avatar`,
      headers: method === 'POST' ? { 'content-type': 'image/png' } : {},
      body: method === 'POST' ? pngA : null,
    })
    assert.equal(unauth.status, 401, `unauth ${method} blocked`)
    assert.equal(unauth.json.code, 'AUTH_REQUIRED')
  }
  const loginRes = await rawReq(port, {
    method: 'POST',
    path: '/api/login',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ username: 'alice', password: 'correct-horse-battery' })),
  })
  assert.equal(loginRes.status, 200)
  const cookie = String(loginRes.headers['set-cookie']?.[0] || '').split(';')[0]
  assert.ok(cookie.startsWith('ic_session='))
  const authGet = await rawReq(port, { path: up2.json.project.avatarUrl, headers: { cookie } })
  assert.equal(authGet.status, 200)
  assert.ok(authGet.buffer.equals(gifA))
  core.db.updateAuthConfig({ enabled: false })

  // Restart persistence: close server & engine, reopen on same dataDir, avatar URL & bytes still intact.
  await srv.close()
  await core.dispose()
  core = createCoreEngine({ dataDir, workspaceDir: join(dataDir, 'ws'), log: quietLog() })
  srv = createStandaloneServer({ core, log: quietLog() })
  ;({ port } = await srv.listen(0))
  const stateAfterRestart = await core.dispatchRpc('get-state', {})
  const projAfterRestart = stateAfterRestart.projects.find(p => p.id === pA.id)
  assert.equal(projAfterRestart.avatarUrl, up2.json.project.avatarUrl)
  const gotAfterRestart = await rawReq(port, { path: projAfterRestart.avatarUrl })
  assert.equal(gotAfterRestart.status, 200)
  assert.ok(gotAfterRestart.buffer.equals(gifA))

  // Reset avatar -> DB cleared, file deleted, GET returns 404, second DELETE is idempotent.
  const del1 = await rawReq(port, { method: 'DELETE', path: `/api/projects/${pA.id}/avatar` })
  assert.equal(del1.status, 200)
  assert.equal(del1.json.removed, true)
  assert.equal(del1.json.fileDeleted, true)
  assert.equal(del1.json.project.avatarUrl, '')
  assert.deepEqual(listAvatarFiles(dataDir), [])
  assert.equal((await rawReq(port, { path: `/api/projects/${pA.id}/avatar` })).status, 404)
  const del2 = await rawReq(port, { method: 'DELETE', path: `/api/projects/${pA.id}/avatar` })
  assert.equal(del2.status, 200)
  assert.equal(del2.json.removed, false)
  assert.equal((await rawReq(port, { method: 'DELETE', path: '/api/projects/proj-nonexistent/avatar' })).status, 404)
  assert.equal((await rawReq(port, { method: 'DELETE', path: `/api/projects/${adhoc.id}/avatar` })).status, 403)

  // Delete project cleans up avatar file; a rolled-back cascade preserves it; sibling project's avatar stays intact.
  const upA = await rawReq(port, { method: 'POST', path: `/api/projects/${pA.id}/avatar`, headers: { 'content-type': 'image/png' }, body: pngA })
  const upB = await rawReq(port, { method: 'POST', path: `/api/projects/${pB.id}/avatar`, headers: { 'content-type': 'image/png' }, body: pngB })
  assert.equal(upA.status, 200)
  assert.equal(upB.status, 200)
  assert.equal(listAvatarFiles(dataDir).length, 2)
  const fileA = core.db.getProjectAvatarMeta(pA.id).avatarFile
  const fileB = core.db.getProjectAvatarMeta(pB.id).avatarFile

  core.db.db.exec("CREATE TRIGGER k170_block_del BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'blocked'); END")
  assert.throws(() => core.db.deleteProjectCascade(pA.id), /blocked/)
  assert.ok(existsSync(join(dataDir, 'project-avatars', fileA)), 'rolled-back delete keeps avatar file')
  core.db.db.exec('DROP TRIGGER k170_block_del')

  const delProj = await core.dispatchRpc('delete-project', { id: pA.id })
  assert.equal(delProj.deleted, true)
  assert.equal(existsSync(join(dataDir, 'project-avatars', fileA)), false, 'deleted project avatar file removed')
  assert.deepEqual(listAvatarFiles(dataDir), [fileB], 'sibling project avatar preserved')

  // Symlink planted in project-avatars is refused (403); missing file returns 404 cleanly.
  const targetOutside = join(dataDir, 'outside.txt')
  writeFileSync(targetOutside, 'secret')
  unlinkSync(join(dataDir, 'project-avatars', fileB))
  const missingRes = await rawReq(port, { path: upB.json.project.avatarUrl })
  assert.equal(missingRes.status, 404)
  symlinkSync(targetOutside, join(dataDir, 'project-avatars', fileB))
  assert.throws(() => loadProjectAvatar({ db: core.db, dataDir, projectId: pB.id }), e => e.status === 403 && e.code === 'ATTACHMENT_INVALID')
  unlinkSync(join(dataDir, 'project-avatars', fileB))
})

// ---- 4. Static CSS & SSR guard for ProjectAvatar image & fallback ------------------------------------------
test('#170 CSS 规则位于 #81 之前、无硬编码色值且已打入 web/dist；ProjectAvatar SSR 正确输出自定义图与回退色块', async () => {
  const css = readFileSync(join(repo, 'frontend/src/styles/app.css'), 'utf8')
  const distCss = readFileSync(join(repo, 'web/dist/app.css'), 'utf8')
  const i170 = css.indexOf(' * k170 Project custom avatar')
  const i81 = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(i170 > 0 && i81 > i170, 'k170 CSS block sits before #81')
  const block = css.slice(i170, i81)
  assert.doesNotMatch(block.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'token colors only')
  assert.match(block, /\.ic-project-avatar-img\s*\{[^}]*object-fit:\s*cover/)
  assert.match(distCss, /\.ic-project-avatar-img\{[^}]*object-fit:cover/)
  assert.match(distCss, /\.ic-project-avatar-picker\{/)

  const esbuildPath = join(repo, 'frontend/node_modules/esbuild/lib/main.js')
  if (!existsSync(esbuildPath) || !existsSync(join(repo, 'frontend/node_modules/react-dom/server.js'))) return
  const esbuild = await import(pathToFileURL(esbuildPath).href)
  const dir = makeTempRoot('ic-k170-ssr-')
  try {
    const entry = join(dir, 'entry.jsx')
    writeFileSync(entry, `
      import React from 'react'
      import { renderToStaticMarkup } from 'react-dom/server'
      import ProjectAvatar from ${JSON.stringify(join(repo, 'frontend/src/components/ProjectAvatar.jsx'))}
      export const out = [
        renderToStaticMarkup(<ProjectAvatar project={{ id: 'atlas', name: 'Atlas', accent: '#67B970', avatarUrl: '/api/projects/atlas/avatar?v=42' }} size="sm" />),
        renderToStaticMarkup(<ProjectAvatar project={{ id: 'atlas', name: 'Atlas', accent: '#67B970', avatarUrl: '/api/projects/atlas/avatar?v=42' }} size={48} decorative={false} />),
        renderToStaticMarkup(<ProjectAvatar project={{ id: 'atlas', name: 'Atlas', accent: '#67B970', avatarUrl: 'https://evil.example/a.png' }} size="sm" />),
      ]
    `)
    const outfile = join(dir, 'out.mjs')
    await esbuild.build({
      entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile, jsx: 'automatic', logLevel: 'silent',
      nodePaths: [join(repo, 'frontend/node_modules')],
      banner: { js: "import { createRequire as __k170cr } from 'node:module'; const require = __k170cr(import.meta.url);" },
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    const { out } = await import(pathToFileURL(outfile).href)
    assert.match(out[0], /data-avatar-kind="image"/)
    assert.match(out[0], /<img class="ic-project-avatar-img" src="\/api\/projects\/atlas\/avatar\?v=42" alt=""/)
    assert.match(out[1], /<img class="ic-project-avatar-img" src="\/api\/projects\/atlas\/avatar\?v=42" alt="Atlas"/)
    assert.match(out[2], /data-avatar-kind="color"/, 'external URL rejected → falls back to color block')
    assert.match(out[2], /<span class="ic-project-avatar-glyph">A<\/span>/)
  } finally {
    removeTempRoot(dir)
  }
})

// ---- 5. Real render in Chromium (--no-engine kernel + CDP, 1440 / 390 / 360, zh/en, light/dark) ------------
const binary = findChromium()
const evidence = process.env.IC_K170_EVIDENCE === '1' && evidenceOut('k170-project-avatar')

function seedRenderDb(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: 'atlas', displayName: '星图工坊', accent: '#67B970', defaultBranch: 'main', autoDispatch: false })
    db.createProject({ id: 'nova', name: 'nova', displayName: '极光观测', accent: '#245232', defaultBranch: 'main', autoDispatch: false })
    // Pin deterministic ordering (listProjects sorts by updated_at DESC, created_at DESC) so atlas is always projects[0].
    const now = Date.now()
    db.db.prepare('UPDATE projects SET created_at = ?, updated_at = ? WHERE id = ?').run(now - 10_000, now - 10_000, 'nova')
    db.db.prepare('UPDATE projects SET created_at = ?, updated_at = ? WHERE id = ?').run(now, now, 'atlas')
    db.createTopic({ id: 'topic-atlas', title: '星图工坊规划', projectId: 'atlas' })
    db.createTodo({ id: 'card-atlas', projectId: 'atlas', topicId: 'topic-atlas', title: '看板头像展示验证卡片', phase: 'todo', kind: 'code' })
  } finally {
    db.close()
  }
}

renderTest('#170 真渲染：项目库上传/预览/取消/保存/更换/破图回退/重置，全处展示一致（列表/侧栏/顶栏/看板/命令面板），1440/390/360 中英明暗零溢出', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 120_000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k170-render-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const dataDir = join(root, 'data')
    seedRenderDb(dataDir)
    // Wide 160x80 PNG (non-square to prove object-fit: cover crops without distortion) + 64x64 GIF + forged PNG.
    const widePngPath = join(root, 'atlas-banner.png')
    const replaceGifPath = join(root, 'atlas-badge.gif')
    const forgedPngPath = join(root, 'forged.png')
    writeFileSync(widePngPath, makePng(160, 80, [19, 111, 98, 255]))
    writeFileSync(replaceGifPath, makeGif(64, 64, [196, 62, 58]))
    writeFileSync(forgedPngPath, Buffer.from('not-a-real-png-payload'))

    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('DOM.enable')
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    if (evidence) mkdirSync(evidence, { recursive: true })

    const report = { browser: (await send('Browser.getVersion')).product, kernel: 'main.mjs --no-engine', steps: [], matrix: [] }
    const setViewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: width <= 860 ? 2 : 1, mobile: width <= 860,
    })
    const capture = async name => {
      if (!evidence) return
      await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const setFileInput = async (selector, filePath) => {
      const { root: docNode } = await send('DOM.getDocument', { depth: -1 })
      const { nodeId } = await send('DOM.querySelector', { nodeId: docNode.nodeId, selector })
      assert.ok(nodeId > 0, `file input found: ${selector}`)
      await send('DOM.setFileInputFiles', { nodeId, files: [filePath] })
    }
    const inspectAvatar = selector => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return null
      const r = el.getBoundingClientRect()
      const img = el.querySelector('img.ic-project-avatar-img')
      const glyph = el.querySelector('.ic-project-avatar-glyph')
      return {
        kind: el.dataset.avatarKind || '',
        w: Math.round(r.width * 10) / 10,
        h: Math.round(r.height * 10) / 10,
        img: img ? {
          src: img.getAttribute('src') || '',
          alt: img.getAttribute('alt'),
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          objectFit: getComputedStyle(img).objectFit,
        } : null,
        glyph: glyph ? glyph.textContent : '',
      }
    })()`)

    // 1. Before state: default color blocks in workbench (sidebar, topbar title, kanban all-projects card) & settings.
    await setViewport(1440, 900)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"topbar-project-avatar\"]')"), 'workbench ready')
    // Switch board scope to 'all' so the card-project badge is visible.
    await evaluate("document.querySelector('[data-testid=\"board-scope-all\"]')?.click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"card-project\"] .ic-project-avatar')"), 'card project badge')

    const beforeTopbar = await inspectAvatar('[data-testid="topbar-project-avatar"]')
    const beforeSidebar = await inspectAvatar('#sidebar-projects .ic-project-avatar')
    const beforeCard = await inspectAvatar('[data-testid="card-project"] .ic-project-avatar')
    assert.equal(beforeTopbar.kind, 'color')
    assert.equal(beforeTopbar.glyph, '星')
    assert.equal(beforeSidebar.kind, 'color')
    assert.equal(beforeCard.kind, 'color')
    await capture('before-workbench-1440-zh-light')

    // Open Settings -> Projects (项目库)
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"设置\"]')?.click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"settings-tab-projects\"]')"), 'settings tabs')
    await evaluate("document.querySelector('[data-testid=\"settings-tab-projects\"]').click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"settings-project-atlas\"]')"), 'projects tab')
    const beforeRow = await inspectAvatar('[data-testid="settings-project-atlas"] .ic-project-row-main > .ic-project-avatar')
    assert.equal(beforeRow.kind, 'color')
    await capture('before-projects-1440-zh-light')
    report.steps.push({ step: 'before', beforeTopbar, beforeSidebar, beforeCard, beforeRow })

    // 2. Open inline ProjectEditor in 项目库: test forged upload rejection, live preview + cancel, then save.
    await evaluate("document.querySelector('[data-testid=\"btn-edit-project-atlas\"]').click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"project-avatar-atlas\"]')"), 'avatar picker')

    // Accessibility check on picker controls
    const pickerA11y = await evaluate(`(() => {
      const inp = document.querySelector('[data-testid="project-avatar-atlas-input"]')
      const btn = document.querySelector('[data-testid="project-avatar-atlas-upload"]')
      return { inputAria: inp?.getAttribute('aria-label') || '', btnAria: btn?.getAttribute('aria-label') || '' }
    })()`)
    assert.ok(pickerA11y.inputAria.includes('星图工坊') && pickerA11y.btnAria.includes('星图工坊'), JSON.stringify(pickerA11y))

    // Forged PNG passes extension filter client-side, then kernel rejects by magic bytes (400) and keeps default avatar.
    await setFileInput('[data-testid="project-avatar-atlas-input"]', forgedPngPath)
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"project-avatar-atlas-pending\"]')"), 'forged staged')
    await evaluate("document.querySelector('[data-testid=\"btn-save-project-atlas\"]').click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"project-avatar-atlas-error\"]')"), 'forged error shown')
    assert.equal(listAvatarFiles(dataDir).length, 0, 'forged upload never stored')

    // Valid wide PNG -> live preview shows image -> Cancel discards cleanly.
    await setFileInput('[data-testid="project-avatar-atlas-input"]', widePngPath)
    const stagedPreview = await waitFor(async () => {
      const p = await inspectAvatar('[data-testid="project-avatar-atlas-preview"]')
      return p?.kind === 'image' && p.img?.complete && p.img?.naturalWidth === 160 ? p : null
    }, 'live preview loaded')
    assert.equal(stagedPreview.img.alt, '星图工坊')
    assert.equal(stagedPreview.img.objectFit, 'cover')
    await evaluate("document.querySelector('[data-testid=\"project-avatar-atlas\"]')?.scrollIntoView({ block: 'center' }); true")
    await capture('staged-preview-1440-zh-light')
    await evaluate("document.querySelector('[data-testid=\"project-avatar-atlas-cancel\"]').click(); true")
    await waitFor(() => evaluate("!document.querySelector('[data-testid=\"project-avatar-atlas-pending\"]')"), 'cancel cleared pending')
    assert.equal((await inspectAvatar('[data-testid="project-avatar-atlas-preview"]')).kind, 'color')
    assert.equal(listAvatarFiles(dataDir).length, 0)

    // Stage wide PNG again and Save.
    await setFileInput('[data-testid="project-avatar-atlas-input"]', widePngPath)
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"project-avatar-atlas-pending\"]')"), 're-staged')
    await evaluate("document.querySelector('[data-testid=\"btn-save-project-atlas\"]').click(); true")
    await waitFor(() => evaluate("!document.querySelector('[data-testid=\"project-editor-atlas\"]')"), 'editor closed after save')
    assert.equal(listAvatarFiles(dataDir).length, 1)

    // 3. Verify unified image display & non-distorted square cover crop across ALL major surfaces.
    const afterRow = await waitFor(async () => {
      const a = await inspectAvatar('[data-testid="settings-project-atlas"] .ic-project-row-main > .ic-project-avatar')
      return a?.kind === 'image' && a.img?.complete && a.img?.naturalWidth === 160 ? a : null
    }, 'settings row image')
    assert.equal(afterRow.w, 20)
    assert.equal(afterRow.h, 20)
    assert.equal(afterRow.img.naturalHeight, 80)
    assert.equal(afterRow.img.objectFit, 'cover')
    await capture('after-projects-1440-zh-light')

    // Switch back to Workbench: verify sidebar, topbar title, kanban all-projects card badge, and CommandPalette.
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"工作台\"]')?.click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"topbar-project-avatar\"] img.ic-project-avatar-img')"), 'topbar avatar img')
    const afterTopbar = await waitFor(async () => {
      const a = await inspectAvatar('[data-testid="topbar-project-avatar"]')
      return a?.img?.complete && a.img?.naturalWidth === 160 ? a : null
    }, 'topbar image loaded')
    const afterSidebar = await inspectAvatar('#sidebar-projects .ic-project-avatar')
    const afterCard = await inspectAvatar('[data-testid="card-project"] .ic-project-avatar')
    for (const [name, box, px] of [['topbar', afterTopbar, 22], ['sidebar', afterSidebar, 20], ['card', afterCard, 15]]) {
      assert.equal(box.kind, 'image', name)
      assert.equal(box.w, px, name)
      assert.equal(box.h, px, name)
      assert.equal(box.img.naturalWidth, 160, name)
      assert.equal(box.img.objectFit, 'cover', name)
    }
    await capture('after-workbench-1440-zh-light')

    // CommandPalette project switcher shows custom avatar too (project commands are searchOnly: true).
    await evaluate("document.querySelector('[data-testid=\"topbar-search-trigger\"]')?.click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"command-palette-input\"]')"), 'cmd palette open')
    await evaluate("document.querySelector('[data-testid=\"command-palette-input\"]').focus(); true")
    await send('Input.insertText', { text: '星图工坊' })
    const afterCmd = await waitFor(async () => {
      const a = await inspectAvatar('[data-testid="command-palette"] .ic-project-avatar')
      return a?.img?.complete && a.img?.naturalWidth === 160 ? a : null
    }, 'command palette project avatar')
    assert.equal(afterCmd.w, 16)
    assert.equal(afterCmd.h, 16)
    await evaluate("document.querySelector('[data-testid=\"command-palette\"] .ic-modal-head button')?.click(); true")
    await waitFor(() => evaluate("!document.querySelector('[data-testid=\"command-palette\"]')"), 'cmd palette closed')
    report.steps.push({ step: 'after-upload', afterRow, afterTopbar, afterSidebar, afterCard, afterCmd })

    // 4. Responsive & theme/locale layout matrix: 1440 / 390 / 360 × (zh/light, en/dark) + zh/dark & en/light.
    const matrixCases = [
      [1440, 900, 'zh', 'dark'],
      [1440, 900, 'en', 'light'],
      [390, 844, 'zh', 'light'],
      [390, 844, 'en', 'dark'],
      [360, 740, 'zh', 'dark'],
      [360, 740, 'en', 'light'],
    ]
    for (const [w, h, locale, theme] of matrixCases) {
      await setViewport(w, h)
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}'); true`)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
      await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}') && !!document.querySelector('.ic-shell[data-ic-ready="true"]')`), `ready ${w} ${locale} ${theme}`)
      // Navigate to Settings -> Projects and expand atlas editor.
      const settingsLabel = locale === 'zh' ? '设置' : 'Settings'
      if (w <= 860) {
        await evaluate("document.querySelector('.ic-mobile-menu-btn')?.click(); true")
        await waitFor(() => evaluate("!!document.querySelector('.ic-sidebar.open')"), 'mobile drawer open')
        // Verify mobile project toggle shows custom avatar too!
        const mobileToggleAv = await waitFor(async () => {
          const a = await inspectAvatar('.ic-sb-project-toggle .ic-project-avatar')
          return a?.img?.complete && a.img?.naturalWidth === 160 ? a : null
        }, `mobile toggle avatar ${w}`)
        assert.equal(mobileToggleAv.w, 16)
        assert.equal(mobileToggleAv.h, 16)
      }
      await evaluate(`document.querySelector('.ic-sb-foot [aria-label="${settingsLabel}"]')?.click(); true`)
      await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"settings-tab-projects\"]')"), 'settings tab')
      await evaluate("document.querySelector('[data-testid=\"settings-tab-projects\"]').click(); true")
      await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"btn-edit-project-atlas\"]')"), 'projects list')
      await evaluate("document.querySelector('[data-testid=\"btn-edit-project-atlas\"]').click(); true")
      await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"project-avatar-atlas-preview\"] img.ic-project-avatar-img')"), 'picker preview img')
      await evaluate("document.querySelector('[data-testid=\"project-avatar-atlas\"]')?.scrollIntoView({ block: 'center' }); true")

      const geom = await evaluate(`(() => {
        const picker = document.querySelector('[data-testid="project-avatar-atlas"]')
        const row = document.querySelector('[data-testid="settings-project-atlas"]')
        const pr = picker.getBoundingClientRect()
        const rr = row.getBoundingClientRect()
        const btns = [...picker.querySelectorAll('button')].map(b => {
          const r = b.getBoundingClientRect()
          return {
            testId: b.dataset.testid || '',
            aria: b.getAttribute('aria-label') || '',
            w: Math.round(r.width * 10) / 10,
            h: Math.round(r.height * 10) / 10,
            rightOverflow: Math.round((r.right - pr.right) * 10) / 10,
            clipped: b.scrollWidth > b.clientWidth,
          }
        })
        const av = picker.querySelector('[data-testid="project-avatar-atlas-preview"] img')
        const ar = av.getBoundingClientRect()
        return {
          vw: innerWidth,
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          rowOverflow: row.scrollWidth - row.clientWidth,
          pickerOverflow: picker.scrollWidth - picker.clientWidth,
          pickerRightOutside: Math.round((pr.right - rr.right) * 10) / 10,
          avatarSquare: Math.abs(ar.width - ar.height) <= 0.5 && ar.width === 48,
          avatarLoaded: av.complete && av.naturalWidth > 0,
          btns,
        }
      })()`)
      assert.equal(geom.docOverflow, 0, `${w} ${locale} ${theme}: doc overflow`)
      assert.equal(geom.rowOverflow, 0, `${w} ${locale} ${theme}: row overflow`)
      assert.equal(geom.pickerOverflow, 0, `${w} ${locale} ${theme}: picker overflow`)
      assert.ok(geom.pickerRightOutside <= 0.5, `${w} ${locale} ${theme}: picker exceeds row`)
      assert.equal(geom.avatarSquare, true, `${w} ${locale} ${theme}: preview square`)
      assert.equal(geom.avatarLoaded, true, `${w} ${locale} ${theme}: preview loaded`)
      for (const b of geom.btns) {
        assert.ok(b.aria.length > 0, `${w} ${locale} ${theme}: button aria-label`)
        assert.ok(b.rightOverflow <= 0.5, `${w} ${locale} ${theme}: button ${b.testId} exceeds picker`)
        assert.equal(b.clipped, false, `${w} ${locale} ${theme}: button ${b.testId} clipped`)
        if (w <= 860) assert.ok(b.h >= 40, `${w} ${locale} ${theme}: phone touch target ${b.testId} height ${b.h} < 40`)
      }
      await capture(`matrix-${w}-${locale}-${theme}`)
      report.matrix.push({ w, h, locale, theme, geom })
    }

    // 5. Replace avatar via ProjectModal + verify old file cleanup + reload persistence.
    await setViewport(1440, 900)
    await evaluate("localStorage.setItem('infinite-code:locale', 'zh'); true")
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"topbar-project-avatar\"]')"), 'workbench zh')
    await evaluate("document.querySelector('#sidebar-projects .ic-hover-action')?.click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"project-modal-avatar\"]')"), 'modal avatar picker')
    await setFileInput('[data-testid="project-modal-avatar-input"]', replaceGifPath)
    await waitFor(async () => {
      const p = await inspectAvatar('[data-testid="project-modal-avatar-preview"]')
      return p?.img?.complete && p.img?.naturalWidth === 64 ? p : null
    }, 'modal gif preview')
    await capture('modal-replace-1440-zh-light')
    await evaluate("document.querySelector('[data-testid=\"project-submit\"]').click(); true")
    await waitFor(() => evaluate("!document.querySelector('[data-testid=\"project-modal-avatar\"]')"), 'modal closed')
    assert.equal(listAvatarFiles(dataDir).length, 1, 'old PNG cleaned after modal replacement')
    assert.match(listAvatarFiles(dataDir)[0], /\.gif$/)

    // Full page reload confirms persistence.
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    const afterReplace = await waitFor(async () => {
      const a = await inspectAvatar('[data-testid="topbar-project-avatar"]')
      return a?.img?.complete && a.img?.naturalWidth === 64 ? a : null
    }, 'reloaded gif avatar')
    assert.equal(afterReplace.img.naturalHeight, 64)
    report.steps.push({ step: 'after-replace-reload', afterReplace })

    // 6. Broken image fallback: remove disk file + clear browser immutable HTTP cache -> reload -> falls back cleanly to accent color block.
    for (const f of listAvatarFiles(dataDir)) unlinkSync(join(dataDir, 'project-avatars', f))
    await send('Network.enable')
    await send('Network.clearBrowserCache')
    await send('Page.reload', { ignoreCache: true })
    const fallbackBox = await waitFor(async () => {
      const a = await inspectAvatar('[data-testid="topbar-project-avatar"]')
      return a?.kind === 'color' && a.glyph === '星' ? a : null
    }, 'broken image fallback to color block')
    assert.equal(fallbackBox.img, null)
    await capture('broken-fallback-1440-zh-light')
    report.steps.push({ step: 'broken-fallback', fallbackBox })

    // 7. Reset flow in Settings -> Projects: upload fresh PNG via API, then reset via UI & verify color block restored.
    const upAgain = await fetchBounded(`${kernel.base}/api/projects/atlas/avatar`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', origin: kernel.base },
      body: makePng(32, 32, [19, 111, 98, 255]),
    })
    assert.equal(upAgain.status, 200)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"topbar-project-avatar\"] img.ic-project-avatar-img')"), 're-uploaded img')
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"设置\"]')?.click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"settings-tab-projects\"]')"), 'settings')
    await evaluate("document.querySelector('[data-testid=\"settings-tab-projects\"]').click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"btn-edit-project-atlas\"]')"), 'projects tab reset')
    await evaluate("document.querySelector('[data-testid=\"btn-edit-project-atlas\"]').click(); true")
    await waitFor(() => evaluate("!!document.querySelector('[data-testid=\"project-avatar-atlas-reset\"]')"), 'reset button visible')
    await evaluate("document.querySelector('[data-testid=\"project-avatar-atlas-reset\"]').click(); true")
    await waitFor(async () => (await inspectAvatar('[data-testid="project-avatar-atlas-preview"]'))?.kind === 'color', 'reset preview color')
    await evaluate("document.querySelector('[data-testid=\"btn-save-project-atlas\"]').click(); true")
    await waitFor(() => evaluate("!document.querySelector('[data-testid=\"project-editor-atlas\"]')"), 'editor closed after reset')
    assert.equal(listAvatarFiles(dataDir).length, 0, 'disk file deleted on reset')
    const afterResetRow = await inspectAvatar('[data-testid="settings-project-atlas"] .ic-project-row-main > .ic-project-avatar')
    assert.equal(afterResetRow.kind, 'color')
    assert.equal(afterResetRow.glyph, '星')
    await capture('after-reset-1440-zh-light')
    report.steps.push({ step: 'after-reset', afterResetRow })

    if (evidence) writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
