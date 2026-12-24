// @tier integration @area files topics
// Unit & integration tests for Todo #30:
// - Zero-dependency image attachment upload/retrieval, validation, dedupe, traversal/SVG guards
// - Read-only project repo image asset serving & symlink containment
// - Topic message attachment persistence & Agent-readable localPath/URL delivery
// - Zero-dependency Markdown parser, image resolution, and XSS escaping
// - Copy & copyImage non-secure context fallback behavior
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { request as httpRequest } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { MAX_ATTACHMENT_BYTES } from '../src/attachments.mjs'
import { ERROR_CODES } from '../src/shared/errors.mjs'
import {
  escapeHtml,
  isSafeLink,
  parseBlocks,
  parseInlineTokens,
  renderMarkdownToSafeHtml,
  resolveImageSrc,
} from '../frontend/src/lib/markdown.js'
import * as frontendApi from '../frontend/src/lib/api.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'
const { copyImage, copyImageLink, copyTextSafe, resolveAbsoluteUrl } = frontendApi

const quietLog = () => ({ info() {}, warn() {}, error() {} })
const makeTempDir = prefix => makeTempRoot(prefix)

// Minimal valid 1x1 PNG generator (real CRC + zlib IDAT + IEND)
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function makeValidPng(width = 4, height = 3, rgb = [103, 185, 112]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const rowSize = 1 + width * 3
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0
    for (let x = 0; x < width; x++) {
      raw[y * rowSize + 1 + x * 3] = rgb[0]
      raw[y * rowSize + 2 + x * 3] = rgb[1]
      raw[y * rowSize + 3 + x * 3] = rgb[2]
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

function makeValidGif(width = 2, height = 2) {
  // Minimal valid GIF89a header + logical screen descriptor + trailer
  const buf = Buffer.alloc(14)
  buf.write('GIF89a', 0, 'ascii')
  buf.writeUInt16LE(width, 6)
  buf.writeUInt16LE(height, 8)
  buf[13] = 0x3b
  return buf
}

function makeValidJpegHeader(width = 16, height = 12) {
  // Minimal valid JPEG SOI + SOF0 + EOI
  const sof = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])])
}

function buildMultipartBody({ boundary, filename, mime, data, scope = 'message' }) {
  const parts = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="scope"\r\n\r\n${scope}\r\n`),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]
  return Buffer.concat(parts)
}

function rawHttp({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, method, path, headers },
      res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          const buf = Buffer.concat(chunks)
          resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') })
        })
      },
    )
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

test('Attachments API: upload, dedupe, SQLite metadata, SVG sandbox, validation, traversal, and 404/200/304', async () => {
  const dataDir = makeTempDir('ic-att-data-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  const srv = createStandaloneServer({ core, allowLan: true, log: quietLog() })
  const { port } = await srv.listen(0)

  try {
    const png = makeValidPng(8, 6)
    const boundary = '----ICTestBoundary30'
    const mpBody = buildMultipartBody({
      boundary,
      filename: '../../evil/shot.png',
      mime: 'image/png',
      data: png,
      scope: 'message',
    })

    // 1. Multipart upload succeeds (201) & sanitizes path
    const up1 = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(mpBody.length),
      },
      body: mpBody,
    })
    assert.equal(up1.status, 201)
    const j1 = JSON.parse(up1.text)
    assert.equal(j1.ok, true)
    assert.equal(j1.deduplicated, false)
    assert.equal(j1.attachment.mime, 'image/png')
    assert.equal(j1.attachment.width, 8)
    assert.equal(j1.attachment.height, 6)
    assert.equal(j1.attachment.size, png.length)
    assert.equal(j1.attachment.scope, 'message')
    assert.ok(j1.attachment.localPath.startsWith(join(dataDir, 'attachments')))
    assert.ok(!j1.attachment.localPath.includes('..'))
    assert.ok(existsSync(j1.attachment.localPath))

    // 2. Duplicate upload deduplicates by sha256 (200)
    const up2 = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(mpBody.length),
      },
      body: mpBody,
    })
    assert.equal(up2.status, 200)
    const j2 = JSON.parse(up2.text)
    assert.equal(j2.deduplicated, true)
    assert.equal(j2.attachment.id, j1.attachment.id)
    assert.equal(core.db.listAttachments().length, 1)

    // 3. GET /api/attachments/:id returns 200 with exact bytes & headers, and 304 on ETag
    const got = await rawHttp({ port, path: j1.attachment.url })
    assert.equal(got.status, 200)
    assert.equal(got.headers['content-type'], 'image/png')
    assert.equal(got.headers['x-content-type-options'], 'nosniff')
    assert.ok(String(got.headers['cache-control']).includes('immutable'))
    assert.deepEqual(got.buf, png)

    const notMod = await rawHttp({
      port,
      path: j1.attachment.url,
      headers: { 'if-none-match': got.headers.etag },
    })
    assert.equal(notMod.status, 304)

    // 4. Raw binary upload (GIF & JPEG & SVG with CSP sandbox + attachment disposition)
    const gif = makeValidGif(10, 5)
    const upGif = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments?scope=document',
      headers: {
        'content-type': 'image/gif',
        'x-attachment-filename': encodeURIComponent('动画.gif'),
      },
      body: gif,
    })
    assert.equal(upGif.status, 201)
    assert.equal(JSON.parse(upGif.text).attachment.width, 10)

    const jpg = makeValidJpegHeader(32, 24)
    const upJpg = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: {
        'content-type': 'application/octet-stream',
        'x-attachment-filename': 'photo.jpg',
        'x-attachment-scope': 'todo',
      },
      body: jpg,
    })
    assert.equal(upJpg.status, 201)
    assert.equal(JSON.parse(upJpg.text).attachment.mime, 'image/jpeg')
    assert.equal(JSON.parse(upJpg.text).attachment.width, 32)

    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48"/></svg>')
    const upSvg = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: {
        'content-type': 'image/svg+xml',
        'x-attachment-filename': 'diagram.svg',
      },
      body: svgBuf,
    })
    assert.equal(upSvg.status, 201)
    const svgId = JSON.parse(upSvg.text).attachment.id
    const gotSvg = await rawHttp({ port, path: `/api/attachments/${svgId}` })
    assert.equal(gotSvg.status, 200)
    assert.equal(gotSvg.headers['content-type'], 'image/svg+xml')
    assert.ok(String(gotSvg.headers['content-security-policy']).includes('sandbox'))
    assert.ok(String(gotSvg.headers['content-disposition']).includes('attachment'))

    // 5. Missing ID -> 404 ATTACHMENT_NOT_FOUND
    const missing = await rawHttp({ port, path: '/api/attachments/att-doesnotexist' })
    assert.equal(missing.status, 404)
    assert.equal(JSON.parse(missing.text).code, ERROR_CODES.ATTACHMENT_NOT_FOUND)

    // 6. Path traversal attempts -> 400 ATTACHMENT_INVALID (never leaks files)
    const trav1 = await rawHttp({ port, path: '/api/attachments/..%2F..%2Fpackage.json' })
    assert.equal(trav1.status, 400)
    assert.equal(JSON.parse(trav1.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    const trav2 = await rawHttp({ port, path: '/api/attachments/sub/path' })
    assert.equal(trav2.status, 400)
    assert.equal(JSON.parse(trav2.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    // 7. Empty file rejected (400)
    const emptyBody = buildMultipartBody({
      boundary,
      filename: 'empty.png',
      mime: 'image/png',
      data: Buffer.alloc(0),
    })
    const emptyRes = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: emptyBody,
    })
    assert.equal(emptyRes.status, 400)
    assert.equal(JSON.parse(emptyRes.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    // 8. Blocked type rejected (415). #71 accepts documents and #75 stores any other file as a download-only
    // `other`, so the refused probe is an executable (stable code ATTACHMENT_BLOCKED_TYPE).
    const htmlBody = buildMultipartBody({
      boundary,
      filename: 'install.sh',
      mime: 'application/x-sh',
      data: Buffer.from('#!/bin/sh\necho pwned\n'),
    })
    const htmlRes = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: htmlBody,
    })
    assert.equal(htmlRes.status, 415)
    assert.equal(JSON.parse(htmlRes.text).code, ERROR_CODES.ATTACHMENT_BLOCKED_TYPE)

    // 9. Corrupted PNG, truncated GIF, and truncated JPEG rejected (400)
    const corruptBody = buildMultipartBody({
      boundary,
      filename: 'corrupt.png',
      mime: 'image/png',
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]),
    })
    const corruptRes = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: corruptBody,
    })
    assert.equal(corruptRes.status, 400)
    assert.equal(JSON.parse(corruptRes.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    // 9b. Truncated GIF (missing 0x3B trailer) rejected (400)
    const truncGifData = makeValidGif(4, 4)
    truncGifData[truncGifData.length - 1] = 0x00
    const truncGifRes = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: buildMultipartBody({
        boundary,
        filename: 'truncated.gif',
        mime: 'image/gif',
        data: truncGifData,
      }),
    })
    assert.equal(truncGifRes.status, 400)
    assert.equal(JSON.parse(truncGifRes.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    // 9c. Truncated JPEG (missing FF D9 EOI) rejected (400)
    const truncJpgData = makeValidJpegHeader(16, 12).subarray(0, -2)
    const truncJpgRes = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: buildMultipartBody({
        boundary,
        filename: 'truncated.jpg',
        mime: 'image/jpeg',
        data: truncJpgData,
      }),
    })
    assert.equal(truncJpgRes.status, 400)
    assert.equal(JSON.parse(truncJpgRes.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    // 10. Oversized payload (> MAX_ATTACHMENT_BYTES, 50 MiB since #75) rejected (413)
    const bigBuf = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1024, 0x41)
    const bigRes = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: {
        'content-type': 'image/png',
        'content-length': String(bigBuf.length),
      },
      body: bigBuf,
    })
    assert.equal(bigRes.status, 413)
    assert.equal(JSON.parse(bigRes.text).code, ERROR_CODES.ATTACHMENT_TOO_LARGE)

    // 11. LAN HTTP upload allowed, cross-site origin blocked (403)
    const lanUpload = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: {
        host: `192.168.0.88:${port}`,
        origin: `http://192.168.0.88:${port}`,
        'content-type': 'image/png',
      },
      body: makeValidPng(5, 5, [20, 40, 60]),
    })
    assert.equal(lanUpload.status, 201)

    const evilOrigin = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments',
      headers: {
        host: `192.168.0.88:${port}`,
        origin: 'https://evil.example',
        'content-type': 'image/png',
      },
      body: png,
    })
    assert.equal(evilOrigin.status, 403)
    assert.equal(JSON.parse(evilOrigin.text).code, ERROR_CODES.HTTP_ORIGIN_FORBIDDEN)
  } finally {
    await srv.close()
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Repo asset endpoint serves relative project images and blocks traversal, escaping links, and non-images', async () => {
  const dataDir = makeTempDir('ic-repo-asset-data-')
  const repoDir = makeTempDir('ic-repo-asset-repo-')
  // A sibling with the same prefix must still be outside the repository after realpath.
  const outsideDir = mkdtempSync(repoDir + '-other-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  const srv = createStandaloneServer({ core, log: quietLog() })
  const { port } = await srv.listen(0)

  try {
    mkdirSync(join(repoDir, 'docs'), { recursive: true })
    const png = makeValidPng(6, 4)
    writeFileSync(join(repoDir, 'docs', 'arch.png'), png)
    writeFileSync(join(repoDir, 'secret.txt'), 'nope')
    writeFileSync(join(outsideDir, 'leak.png'), png)
    symlinkSync(join(outsideDir, 'leak.png'), join(repoDir, 'docs', 'escape.png'))
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(join(repoDir, 'docs'), join(repoDir, 'internal'), linkType)
    symlinkSync(outsideDir, join(repoDir, 'external'), linkType)

    const proj = core.db.createProject({ name: 'asset-demo', repoPath: repoDir })

    const getAsset = rel => rawHttp({
      port,
      path: `/api/repo-asset?projectId=${encodeURIComponent(proj.id)}&path=${encodeURIComponent(rel)}`,
    })
    const okRes = await getAsset('docs/arch.png')
    assert.equal(okRes.status, 200)
    assert.equal(okRes.headers['content-type'], 'image/png')
    assert.deepEqual(okRes.buf, png)

    const internal = await getAsset('internal/arch.png')
    assert.equal(internal.status, 200)
    assert.deepEqual(internal.buf, png)
    const external = await getAsset('external/leak.png')
    assert.equal(external.status, 403)
    assert.equal(JSON.parse(external.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    const travRes = await getAsset('../outside.png')
    assert.equal(travRes.status, 403)
    assert.equal(JSON.parse(travRes.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    const symRes = await getAsset('docs/escape.png')
    assert.equal(symRes.status, 403)
    assert.equal(JSON.parse(symRes.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    const txtRes = await getAsset('secret.txt')
    assert.equal(txtRes.status, 415)
    assert.equal(JSON.parse(txtRes.text).code, ERROR_CODES.ATTACHMENT_UNSUPPORTED_TYPE)
  } finally {
    await srv.close()
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('Topic message attachments persist in meta_json and deliver readable localPath + URL to Agent prompt', async () => {
  const dataDir = makeTempDir('ic-msg-att-data-')
  const promptsSeen = []
  const listeners = new Set()
  const fakeAdapter = {
    id: 'fake-chief',
    agentInfo: { name: 'fake-chief', version: '1.0.0' },
    models: [{ id: 'm1', provider: 'fake' }],
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId, models: this.models } },
    async prompt(sessionId, text) {
      promptsSeen.push(text)
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: '收到图片' })
      return { stopReason: 'end_turn' }
    },
    async cancel() {},
    async dispose() {},
  }

  let core = null
  const runtime = createSessionRuntime({
    dataDir,
    adapters: new Map([['fake', fakeAdapter]]),
    defaultAgent: 'fake',
    log: quietLog(),
    emitPluginEvent: (type, data) => { core?.handleRuntimeEvent?.({ type, data }) },
  })
  core = createCoreEngine({ dataDir, runtime, defaultHarness: 'fake', log: quietLog() })
  const srv = createStandaloneServer({ core, runtime, log: quietLog() })
  const { port } = await srv.listen(0)

  try {
    const png = makeValidPng(12, 9)
    const up = await rawHttp({
      port,
      method: 'POST',
      path: '/api/attachments?scope=message',
      headers: { 'content-type': 'image/png', 'x-attachment-filename': 'ui-bug.png' },
      body: png,
    })
    assert.equal(up.status, 201)
    const att = JSON.parse(up.text).attachment

    const topic = core.db.createTopic({ title: '图片话题' })
    const sent = await core.dispatchRpc('send-topic-message', {
      topicId: topic.id,
      content: '',
      attachments: [att.id],
    })
    assert.equal(sent.message.meta.attachments.length, 1)
    assert.equal(sent.message.meta.attachments[0].id, att.id)
    assert.equal(sent.message.meta.attachments[0].localPath, att.localPath)
    assert.equal(sent.message.meta.attachments[0].url, `/api/attachments/${att.id}`)

    // Wait briefly for prompt to be invoked
    const deadline = Date.now() + 2000
    while (promptsSeen.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(promptsSeen.length, 1)
    assert.ok(promptsSeen[0].includes('[附带图片附件]'))
    assert.ok(promptsSeen[0].includes(att.localPath))
    assert.ok(promptsSeen[0].includes(`/api/attachments/${att.id}`))
    assert.ok(promptsSeen[0].includes('12x9'))

    // Client-forged meta.attachments with invalid ID must be stripped (never persisted or sent to Agent)
    const topic2 = core.db.createTopic({ title: 'Forged meta topic' })
    const forgedRes = await core.dispatchRpc('send-topic-message', {
      topicId: topic2.id,
      content: '普通消息带伪造meta',
      meta: {
        customTag: 'keep-me',
        attachments: [{ id: 'att-forged000', localPath: '/etc/passwd', url: 'https://evil.example/a.png' }],
      },
    })
    assert.equal(forgedRes.message.meta?.customTag, 'keep-me')
    assert.equal(forgedRes.message.meta?.attachments, undefined, 'forged meta.attachments must be stripped')

    const deadline2 = Date.now() + 2000
    while (promptsSeen.length < 2 && Date.now() < deadline2) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(promptsSeen.length, 2)
    assert.equal(promptsSeen[1].includes('/etc/passwd'), false, 'forged localPath must never enter Agent prompt')
    assert.equal(promptsSeen[1].includes('att-forged000'), false, 'forged attachment id must never enter Agent prompt')
    assert.equal(promptsSeen[1].includes('[附带图片附件]'), false)
  } finally {
    await srv.close()
    core.dispose()
    runtime.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Markdown engine parses all constructs, resolves attachment/repo/external images, and blocks XSS', () => {
  const md = [
    '# Title One',
    '##### Heading Five',
    '',
    '> Quote with **bold**, *italic*, ~~strike~~, `code`',
    '',
    '- [x] Done task',
    '- [ ] Open task',
    '',
    '1. First',
    '2. Second',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| v1 | v2 |',
    '',
    '```js',
    'const x = "<script>alert(1)</script>"',
    '```',
    '',
    '---',
    '',
    '![att](attachment://att-abcdef123456)',
    '![repo](./docs/arch.png)',
    '![](https://example.com/no-alt.png)',
    `![long](https://example.com/${'a'.repeat(240)}.png)`,
    '',
    'Raw XSS: <script>alert(1)</script> <img src=x onerror=alert(1)>',
    'Bad link: [click](javascript:alert(1)) and [tab](java\tscript:alert(2))',
    'Bad img: ![evil](javascript:alert(1)) ![html](data:text/html;base64,PHNjcmlwdD4=)',
    'Trav img: ![trav](../../etc/passwd.png)',
  ].join('\n')

  const blocks = parseBlocks(md)
  const types = blocks.map(b => b.type)
  assert.ok(types.includes('heading'))
  assert.ok(types.includes('quote'))
  assert.ok(types.includes('ul'))
  assert.ok(types.includes('ol'))
  assert.ok(types.includes('table'))
  assert.ok(types.includes('code'))
  assert.ok(types.includes('hr'))
  assert.ok(types.includes('image'))

  assert.equal(resolveImageSrc('attachment://att-abcdef123456').src, '/api/attachments/att-abcdef123456')
  assert.equal(
    resolveImageSrc('./docs/arch.png', { projectId: 'proj-1' }).src,
    '/api/repo-asset?projectId=proj-1&path=docs%2Farch.png',
  )
  assert.equal(resolveImageSrc('./docs/arch.png').reason, 'missing_project')
  assert.equal(resolveImageSrc('javascript:alert(1)').ok, false)
  assert.equal(resolveImageSrc('../../etc/passwd.png').ok, false)
  assert.equal(isSafeLink('javascript:alert(1)'), false)
  assert.equal(isSafeLink('java\tscript:alert(1)'), false)
  assert.equal(isSafeLink('https://example.com'), true)
  // Backslash protocol-relative URLs (/\host) must NOT be treated as local same-origin paths
  assert.equal(isSafeLink('/\\evil.com'), false, '/\\evil.com must be rejected as unsafe link')
  assert.equal(resolveImageSrc('/\\evil.com/a.png').ok, false, '/\\evil.com/a.png must not resolve as local image')
  const backslashHtml = renderMarkdownToSafeHtml('[x](/\\evil.com) ![](/\\evil.com/a.png)')
  assert.equal(backslashHtml.includes('<a '), false, '[x](/\\evil.com) must not render an anchor tag')
  assert.equal(backslashHtml.includes('<img '), false, '![](/\\evil.com/a.png) must not render an img tag')

  const html = renderMarkdownToSafeHtml(md, { projectId: 'proj-1' })
  assert.equal(html.includes('<script>'), false, 'raw <script> must be escaped')
  assert.equal(html.includes('<img src=x'), false, 'raw <img> tag must be escaped')
  assert.equal(/<[^>]+onerror=/i.test(html), false, 'no HTML tag may ever contain an onerror= attribute')
  assert.equal(html.includes('javascript:'), false, 'javascript: links/images must be stripped')
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(html.includes('/api/attachments/att-abcdef123456'))
  assert.ok(html.includes('/api/repo-asset?projectId=proj-1&amp;path=docs%2Farch.png'))
  assert.ok(html.includes('referrerpolicy="no-referrer"'))
  assert.equal(escapeHtml('<a "x">'), '&lt;a &quot;x&quot;&gt;')
  assert.ok(parseInlineTokens('![paren](https://example.com/a_(1).png)').some(t => t.type === 'image' && t.src === 'https://example.com/a_(1).png'))
})

test('Copy helpers fall back cleanly in non-secure context (HTTP LAN) and report failure explicitly', async () => {
  const prevWindow = globalThis.window
  const prevNavigator = globalThis.navigator
  const prevDocument = globalThis.document

  try {
    let copiedBuffer = ''
    let execReturn = true
    const fakeBody = {
      appendChild(el) { this._el = el },
      removeChild() { this._el = null },
    }
    globalThis.window = {
      isSecureContext: false,
      location: { origin: 'http://192.168.0.20:47100' },
    }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {},
    })
    globalThis.document = {
      body: fakeBody,
      createElement() {
        return {
          value: '',
          style: {},
          setAttribute() {},
          focus() {},
          select() { copiedBuffer = this.value },
          setSelectionRange() {},
        }
      },
      execCommand(cmd) {
        return cmd === 'copy' ? execReturn : false
      },
    }

    assert.equal(resolveAbsoluteUrl('attachment://att-123456'), 'http://192.168.0.20:47100/api/attachments/att-123456')

    const textOk = await copyTextSafe('hello-lan')
    assert.equal(textOk, true)
    assert.equal(copiedBuffer, 'hello-lan')

    const imgFallback = await copyImage('/api/attachments/att-123456')
    assert.equal(imgFallback.ok, true)
    assert.equal(imgFallback.mode, 'url')
    assert.equal(copiedBuffer, 'http://192.168.0.20:47100/api/attachments/att-123456')
    assert.ok(imgFallback.message.includes('非安全上下文'))

    const linkRes = await copyImageLink('attachment://att-123456')
    assert.equal(linkRes.ok, true)
    assert.equal(linkRes.url, 'http://192.168.0.20:47100/api/attachments/att-123456')

    // When execCommand fails, must return ok:false (never fail silently)
    execReturn = false
    const imgFail = await copyImage('/api/attachments/att-123456')
    assert.equal(imgFail.ok, false)
    assert.equal(imgFail.mode, 'failed')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNavigator })
    }
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
})

test('Attachments lifecycle: DELETE enforces reference guard and retention cleanup purges expired orphans', async () => {
  const dataDir = makeTempDir('ic-att-lifecycle-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  const srv = createStandaloneServer({ core, log: quietLog() })
  const { port } = await srv.listen(0, '127.0.0.1')

  try {
    const boundary = '----icLifecycle999'
    const uploadPng = async (filename, rgb, scope = 'message') => {
      const body = buildMultipartBody({
        boundary,
        filename,
        mime: 'image/png',
        data: makeValidPng(6, 5, rgb),
        scope,
      })
      const res = await rawHttp({
        port,
        method: 'POST',
        path: '/api/attachments',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body,
      })
      assert.equal(res.status, 201)
      return JSON.parse(res.text).attachment
    }

    const attReferenced = await uploadPng('referenced.png', [10, 120, 80], 'message')
    const attOrphan = await uploadPng('orphan.png', [200, 90, 40], 'message')
    const attDeleteNow = await uploadPng('delete-now.png', [70, 80, 210], 'general')
    const attDocRef = await uploadPng('doc-ref.png', [140, 60, 170], 'document')

    // Reference attReferenced in topic_messages.meta_json and attDocRef in documents.content
    const topic = core.db.createTopic({ title: 'Retention Test Topic' })
    core.db.appendTopicMessage(topic.id, {
      role: 'user',
      content: 'has image',
      meta: { attachments: [{ id: attReferenced.id, url: attReferenced.url, localPath: attReferenced.localPath }] },
    })
    core.db.saveDocument({
      title: 'Doc with attachment',
      kind: 'note',
      content: `![doc](attachment://${attDocRef.id})`,
    })

    // 1. DELETE on referenced attachment -> 409 ATTACHMENT_IN_USE, file & DB row preserved
    const delRefRes = await rawHttp({ port, method: 'DELETE', path: `/api/attachments/${attReferenced.id}` })
    assert.equal(delRefRes.status, 409)
    assert.equal(JSON.parse(delRefRes.text).code, ERROR_CODES.ATTACHMENT_IN_USE)
    assert.ok(core.db.getAttachment(attReferenced.id))
    assert.equal(existsSync(attReferenced.localPath), true)

    // 2. DELETE on unreferenced attachment -> 200 and disk file + DB row removed
    const delUnrefRes = await rawHttp({ port, method: 'DELETE', path: `/api/attachments/${attDeleteNow.id}` })
    assert.equal(delUnrefRes.status, 200)
    const delUnrefJson = JSON.parse(delUnrefRes.text)
    assert.equal(delUnrefJson.ok, true)
    assert.equal(delUnrefJson.removed, true)
    assert.equal(delUnrefJson.fileDeleted, true)
    assert.equal(existsSync(attDeleteNow.localPath), false, 'deleted attachment file must be removed from disk')
    assert.equal(core.db.getAttachment(attDeleteNow.id), null)
    const afterGet = await rawHttp({ port, path: `/api/attachments/${attDeleteNow.id}` })
    assert.equal(afterGet.status, 404)

    // 3. DELETE traversal & missing ID guards
    const delTrav = await rawHttp({ port, method: 'DELETE', path: '/api/attachments/..%2Fsecret' })
    assert.equal(delTrav.status, 400)
    assert.equal(JSON.parse(delTrav.text).code, ERROR_CODES.ATTACHMENT_INVALID)

    const delMissing = await rawHttp({ port, method: 'DELETE', path: '/api/attachments/att-doesnotexist' })
    assert.equal(delMissing.status, 404)
    assert.equal(JSON.parse(delMissing.text).code, ERROR_CODES.ATTACHMENT_NOT_FOUND)

    // 4. Retention cleanup after 60 days (retentionDays = 30):
    //    - referenced attachment (topic_messages.meta_json) AND document-referenced attachment stay intact
    //    - unreferenced expired orphan attachment is removed from both disk and SQLite (attachmentsDeleted === 1)
    const futureNow = Date.now() + 60 * 24 * 60 * 60 * 1000
    const cleanup = core.db.runRetentionCleanup({ retentionDays: 30, now: futureNow })
    assert.equal(cleanup.attachmentsDeleted, 1)
    assert.ok(core.db.getAttachment(attReferenced.id), 'referenced attachment row must survive retention cleanup')
    assert.equal(existsSync(attReferenced.localPath), true, 'referenced attachment file must survive retention cleanup')
    assert.ok(core.db.getAttachment(attDocRef.id), 'document-referenced attachment row must survive retention cleanup')
    assert.equal(existsSync(attDocRef.localPath), true, 'document-referenced attachment file must survive retention cleanup')
    assert.equal(core.db.getAttachment(attOrphan.id), null, 'expired orphan attachment row must be deleted')
    assert.equal(existsSync(attOrphan.localPath), false, 'expired orphan attachment file must be deleted from disk')
  } finally {
    await srv.close()
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('RichContent real React SSR (react-dom/server renderToString) blocks XSS and unsafe URLs', async t => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const frontendDir = join(repoRoot, 'frontend')
  if (!existsSync(join(frontendDir, 'node_modules/esbuild'))) {
    t.skip('frontend/node_modules not installed')
    return
  }

  const req = createRequire(join(frontendDir, 'package.json'))
  const esbuild = req('esbuild')
  const tmpDir = makeTempDir('ic-rich-ssr-')
  try {
    const outFile = join(tmpDir, 'rich-ssr.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToString } from 'react-dom/server'",
          "import RichContent from './src/components/RichContent.jsx'",
          'export function renderRich(props) { return renderToString(React.createElement(RichContent, props)) }',
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
      outfile: outFile,
    })

    const { renderRich } = createRequire(import.meta.url)(outFile)
    const xssPayload = [
      '# Safe Heading',
      '',
      'Raw script: <script>window.__pwn = 1</script>',
      'Raw img event: <img src=x onerror="alert(1)">',
      'JS link: [click me](javascript:alert(1))',
      'Backslash link: [sneaky](/\\evil.com)',
      'Backslash image: ![](/\\evil.com/a.png)',
      'Valid attachment: ![shot](attachment://att-abcdef123456)',
    ].join('\n')

    const html = renderRich({ content: xssPayload, projectId: 'proj-1' })
    assert.equal(html.includes('<script>'), false, 'SSR RichContent must never output raw <script> tag')
    assert.equal(/<[^>]+onerror=/i.test(html), false, 'SSR RichContent must never output onerror= attribute')
    assert.equal(html.includes('javascript:'), false, 'SSR RichContent must strip javascript: hrefs')
    assert.equal(html.includes('href="/\\evil.com"'), false, 'SSR RichContent must not render /\\evil.com as link')
    assert.equal(html.includes('src="/\\evil.com/a.png"'), false, 'SSR RichContent must not render /\\evil.com as image')
    assert.ok(html.includes('&lt;script&gt;window.__pwn = 1&lt;/script&gt;'), 'script text must be HTML-escaped')
    assert.ok(html.includes('&lt;img src=x onerror='), 'raw img tag must be HTML-escaped')
    assert.ok(html.includes('/api/attachments/att-abcdef123456'), 'valid attachment image must render')
    assert.ok(html.includes('[已拦截图片链接]'), 'blocked image must show placeholder')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Schema-driven attachment reference scan protects every DB text column & dynamic table, while deleting true orphans', async () => {
  const dataDir = makeTempDir('ic-att-schema-scan-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  const srv = createStandaloneServer({ core, log: quietLog() })
  const { port } = await srv.listen(0, '127.0.0.1')

  try {
    const boundary = '----icSchemaScan777'
    const uploadPng = async (filename, rgb, scope = 'message') => {
      const res = await rawHttp({
        port,
        method: 'POST',
        path: '/api/attachments',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: buildMultipartBody({
          boundary,
          filename,
          mime: 'image/png',
          data: makeValidPng(6, 5, rgb),
          scope,
        }),
      })
      assert.equal(res.status, 201)
      return JSON.parse(res.text).attachment
    }

    const att = await uploadPng('shared-ref.png', [33, 144, 88], 'message')
    const project = core.db.createProject({ name: 'Scan Project', repoPath: dataDir })
    const topic = core.db.createTopic({ title: 'Scan Topic', projectId: project.id })
    const todo = core.db.createTodo({ projectId: project.id, topicId: topic.id, title: 'Scan Todo' })
    const futureNow = Date.now() + 60 * 24 * 60 * 60 * 1000

    let tmpDocId = ''
    let tmpMemId = ''
    let tmpQueueId = ''
    let tmpMsgId = ''

    const cases = [
      {
        label: 'todos.spec',
        write: id => core.db.updateTodo(todo.id, { spec: `规格截图 ![x](attachment://${id})` }),
        clear: () => core.db.updateTodo(todo.id, { spec: '' }),
      },
      {
        label: 'todos.deliverable_json.text',
        write: id => core.db.updateTodo(todo.id, { deliverable: { kind: 'text', text: `交付图 ![d](attachment://${id})` } }),
        clear: () => core.db.updateTodo(todo.id, { deliverable: null }),
      },
      {
        label: 'todos.timeline_json[].event',
        write: id => core.db.appendTodoTimeline(todo.id, `时间线附图 /api/attachments/${id}`),
        clear: () => core.db.updateTodo(todo.id, { timeline: [] }),
      },
      {
        label: 'todos.review_json.summary',
        write: id => core.db.updateTodo(todo.id, { review: { verdict: 'APPROVE', summary: `审查附图 ![r](attachment://${id})` } }),
        clear: () => core.db.updateTodo(todo.id, { review: null }),
      },
      {
        label: 'todos.plan_json.text',
        write: id => core.db.updateTodo(todo.id, { plan: { text: `计划图示 /api/attachments/${id}` } }),
        clear: () => core.db.updateTodo(todo.id, { plan: null }),
      },
      {
        label: 'todos.build_chat_json[].text',
        write: id => core.db.appendTodoChat(todo.id, { role: 'assistant', text: `构建输出 attachment://${id}` }),
        clear: () => core.db.updateTodo(todo.id, { buildChat: [] }),
      },
      {
        label: 'todos.acceptance_json',
        write: id => core.db.updateTodo(todo.id, { acceptance: [`验收截图 attachment://${id}`] }),
        clear: () => core.db.updateTodo(todo.id, { acceptance: [] }),
      },
      {
        label: 'todos.question_json',
        write: id => core.db.updateTodo(todo.id, { phase: 'confirm', question: { text: `追问截图 /api/attachments/${id}` } }),
        clear: () => core.db.updateTodo(todo.id, { phase: todo.phase, question: null }),
      },
      {
        label: 'todos.test_gate_json',
        write: id => core.db.updateTodo(todo.id, { testGate: { ok: true, output: `产物 /api/attachments/${id}` } }),
        clear: () => core.db.updateTodo(todo.id, { testGate: null }),
      },
      {
        label: 'todos.diff_stat_json',
        write: id => core.db.updateTodo(todo.id, { diffStat: { files: 1, note: `图 attachment://${id}` } }),
        clear: () => core.db.updateTodo(todo.id, { diffStat: {} }),
      },
      {
        label: 'topics.brief_json.progress',
        write: id => core.db.updateTopic(topic.id, { brief: { progress: `进展附图 ![p](attachment://${id})` } }),
        clear: () => core.db.updateTopic(topic.id, { brief: {} }),
      },
      {
        label: 'topics.waiting_json',
        write: id => core.db.updateTopic(topic.id, { waiting: { reason: `等待确认 /api/attachments/${id}` } }),
        clear: () => core.db.updateTopic(topic.id, { waiting: null }),
      },
      {
        label: 'topic_messages.content',
        write: id => {
          const msg = core.db.appendTopicMessage(topic.id, {
            role: 'assistant',
            content: `纯文本引用图片：/api/attachments/${id}`,
            meta: {},
          })
          tmpMsgId = msg.id
        },
        clear: () => {
          core.db.db.prepare('DELETE FROM topic_messages WHERE id = ?').run(tmpMsgId)
        },
      },
      {
        label: 'documents.content',
        write: id => {
          const doc = core.db.saveDocument({
            projectId: project.id,
            title: 'Ref Doc',
            kind: 'note',
            content: `![doc](attachment://${id})`,
          })
          tmpDocId = doc.id
        },
        clear: () => core.db.deleteDocument(tmpDocId),
      },
      {
        label: 'memories.content',
        write: id => {
          const mem = core.db.saveMemory({
            scope: 'project',
            scopeId: project.id,
            category: 'architecture',
            title: 'Ref Memory',
            content: `参考截图 /api/attachments/${id}`,
          })
          tmpMemId = mem.id
        },
        // #73: memory_history is scanned too (an undo restores the link), so clearing the reference purges its history rows.
        clear: () => {
          core.db.deleteMemory(tmpMemId, { skipHistory: true })
          core.db.db.prepare('DELETE FROM memory_history WHERE memory_id = ?').run(tmpMemId)
        },
      },
      {
        label: 'topic_queue.text',
        write: id => {
          const item = core.db.enqueueTopicMessage(topic.id, `排队消息附图 /api/attachments/${id}`, {})
          tmpQueueId = item.id
        },
        clear: () => {
          core.db.db.prepare('DELETE FROM topic_queue WHERE id = ?').run(tmpQueueId)
        },
      },
      {
        label: 'dynamic_table.body (schema-discovered)',
        write: id => {
          core.db.db.exec('CREATE TABLE IF NOT EXISTS custom_future_notes (id TEXT PRIMARY KEY, body TEXT)')
          core.db.db.prepare('INSERT OR REPLACE INTO custom_future_notes (id, body) VALUES (?, ?)').run('n1', `动态表引用 attachment://${id}`)
        },
        clear: () => {
          core.db.db.exec('DROP TABLE IF EXISTS custom_future_notes')
        },
      },
    ]

    for (const item of cases) {
      item.write(att.id)
      const delRes = await rawHttp({ port, method: 'DELETE', path: `/api/attachments/${att.id}` })
      assert.equal(delRes.status, 409, `[${item.label}] DELETE must return 409 ATTACHMENT_IN_USE`)
      assert.equal(JSON.parse(delRes.text).code, ERROR_CODES.ATTACHMENT_IN_USE, `[${item.label}] error code`)
      assert.equal(existsSync(att.localPath), true, `[${item.label}] file must remain on disk after DELETE`)
      assert.ok(core.db.getAttachment(att.id), `[${item.label}] DB row must remain after DELETE`)

      const cleanup = core.db.runRetentionCleanup({ retentionDays: 30, now: futureNow })
      assert.equal(cleanup.attachmentsDeleted, 0, `[${item.label}] retention cleanup must not delete referenced attachment`)
      assert.equal(existsSync(att.localPath), true, `[${item.label}] file must remain on disk after retention cleanup`)
      assert.ok(core.db.getAttachment(att.id), `[${item.label}] DB row must remain after retention cleanup`)

      item.clear()
    }

    // Optional { tables } filter injection check
    core.db.updateTodo(todo.id, { spec: `attachment://${att.id}` })
    assert.equal(core.db.isAttachmentReferenced(att.id, { tables: ['documents'] }), false)
    assert.equal(core.db.isAttachmentReferenced(att.id, { tables: ['todos'] }), true)
    assert.equal(core.db.isAttachmentReferenced(att.id), true)
    core.db.updateTodo(todo.id, { spec: '' })

    // Boundary check: substring with trailing word chars must not false-match
    const boundaryDoc = core.db.saveDocument({
      projectId: project.id,
      title: 'Boundary Check',
      kind: 'note',
      content: `not-a-match: ${att.id}extra`,
    })
    assert.equal(core.db.isAttachmentReferenced(att.id), false)
    core.db.deleteDocument(boundaryDoc.id)

    // Bidirectional control: two brand-new never-referenced orphans
    const orphanDelete = await uploadPng('orphan-delete.png', [201, 44, 55], 'message')
    const orphanRetention = await uploadPng('orphan-retention.png', [55, 88, 222], 'message')

    const delOrphanRes = await rawHttp({ port, method: 'DELETE', path: `/api/attachments/${orphanDelete.id}` })
    assert.equal(delOrphanRes.status, 200)
    const delOrphanJson = JSON.parse(delOrphanRes.text)
    assert.equal(delOrphanJson.removed, true)
    assert.equal(delOrphanJson.fileDeleted, true)
    assert.equal(existsSync(orphanDelete.localPath), false)
    assert.equal(core.db.getAttachment(orphanDelete.id), null)

    // Remove the shared-ref image after clearing all references so only orphanRetention remains for retention=1 check
    const delClearedRes = await rawHttp({ port, method: 'DELETE', path: `/api/attachments/${att.id}` })
    assert.equal(delClearedRes.status, 200)
    assert.equal(existsSync(att.localPath), false)

    const retentionRes = core.db.runRetentionCleanup({ retentionDays: 30, now: futureNow })
    assert.equal(retentionRes.attachmentsDeleted, 1)
    assert.equal(existsSync(orphanRetention.localPath), false)
    assert.equal(core.db.getAttachment(orphanRetention.id), null)
  } finally {
    await srv.close()
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Pending tray delete guard protects unsaved deduplicated images and >1h attachments', async () => {
  const dataDir = makeTempDir('ic-att-guard-count-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  const srv = createStandaloneServer({ core, log: quietLog() })
  const { port } = await srv.listen(0, '127.0.0.1')

  try {
    const boundary = '----icGuardCount505'
    const uploadRaw = async (filename, data, scope, expectStatus = 201) => {
      const res = await rawHttp({
        port,
        method: 'POST',
        path: '/api/attachments',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: buildMultipartBody({ boundary, filename, mime: 'image/png', data, scope }),
      })
      assert.equal(res.status, expectStatus)
      return JSON.parse(res.text)
    }

    // 1. Exact unsaved-doc scenario: first upload in chat, second upload (deduplicated) in doc editor (unsaved)
    const sharedPng = makeValidPng(8, 8, [90, 175, 110])
    const firstUpload = await uploadRaw('chat-paste.png', sharedPng, 'message', 201)
    assert.equal(firstUpload.deduplicated, false)
    const secondUpload = await uploadRaw('doc-insert.png', sharedPng, 'document', 200)
    assert.equal(secondUpload.deduplicated, true)
    assert.equal(secondUpload.attachment.id, firstUpload.attachment.id)

    // Even before the document is saved, DELETE must be blocked (409 ATTACHMENT_IN_USE) so the unsaved doc never breaks
    const delReused = await rawHttp({ port, method: 'DELETE', path: `/api/attachments/${firstUpload.attachment.id}` })
    assert.equal(delReused.status, 409, 'reused/deduplicated attachment must not be deleted by pending tray')
    assert.equal(JSON.parse(delReused.text).code, ERROR_CODES.ATTACHMENT_IN_USE)
    assert.equal(existsSync(firstUpload.attachment.localPath), true)

    // 2. Direct DELETE age window (> 1 hour old -> 409 ATTACHMENT_IN_USE)
    const agedUpload = await uploadRaw('aged-unsent.png', makeValidPng(7, 7, [120, 60, 180]), 'message')
    const oldTs = Date.now() - 65 * 60 * 1000
    core.db.db.prepare('UPDATE attachments SET created_at = ? WHERE id = ?').run(oldTs, agedUpload.attachment.id)
    const delAged = await rawHttp({ port, method: 'DELETE', path: `/api/attachments/${agedUpload.attachment.id}` })
    assert.equal(delAged.status, 409, 'attachment older than 1h must not be directly deleted')
    assert.equal(JSON.parse(delAged.text).code, ERROR_CODES.ATTACHMENT_IN_USE)
    assert.equal(existsSync(agedUpload.attachment.localPath), true)

    // 3. Frontend tab-level upload tracker prevents issuing DELETE once an attachment has been deduplicated in the tab
    assert.equal(typeof frontendApi.resetAttachmentUploadTracker, 'function')
    assert.equal(typeof frontendApi.recordAttachmentUpload, 'function')
    assert.equal(typeof frontendApi.canDeletePendingAttachment, 'function')
    frontendApi.resetAttachmentUploadTracker()
    assert.equal(frontendApi.canDeletePendingAttachment('att-unknown1'), false)
    frontendApi.recordAttachmentUpload('att-fresh001', false)
    assert.equal(frontendApi.canDeletePendingAttachment('att-fresh001'), true)
    // Same attachment deduplicated later (e.g. inserted in unsaved document editor)
    frontendApi.recordAttachmentUpload('att-fresh001', true)
    assert.equal(frontendApi.canDeletePendingAttachment('att-fresh001'), false)
    // Attachment that was deduplicated on first upload in this tab
    frontendApi.recordAttachmentUpload('att-dedup002', true)
    assert.equal(frontendApi.canDeletePendingAttachment('att-dedup002'), false)
  } finally {
    await srv.close()
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('countAttachments and get-retention-status do not cap at 500', async () => {
  const dataDir = makeTempDir('ic-att-count-505-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  try {
    const insertStmt = core.db.db.prepare(`
      INSERT INTO attachments (id, original_name, mime, size, sha256, width, height, rel_path, scope, created_at)
      VALUES (?, ?, 'image/png', 64, ?, 1, 1, ?, 'general', ?)
    `)
    const now = Date.now()
    core.db.db.exec('BEGIN')
    try {
      for (let i = 0; i < 505; i++) {
        const id = `att-bulk${String(i).padStart(4, '0')}`
        insertStmt.run(id, `b${i}.png`, `sha-${id}`, `2026-12/${id}.png`, now)
      }
      core.db.db.exec('COMMIT')
    } catch (err) {
      core.db.db.exec('ROLLBACK')
      throw err
    }
    const status = await core.dispatchRpc('get-retention-status', {})
    assert.equal(status.attachmentCount, 505, 'get-retention-status attachmentCount must not cap at 500')
    assert.equal(typeof core.db.countAttachments, 'function')
    assert.equal(core.db.countAttachments(), 505)
  } finally {
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
