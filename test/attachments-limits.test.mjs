// @tier integration @area files
// #75: the per-file upload limit is one constant (50 MiB) shared by kernel and frontend; 413 boundaries hold for
// the validator, the Content-Length fast path and the streamed (chunked) path. 60 MB bodies only ever live in
// memory / on the wire: the kernel rejects them before anything is written to disk.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import * as kernelAttachments from '../src/attachments.mjs'
import * as shared from '../src/shared/attachment-types.mjs'
import * as frontendApi from '../frontend/src/lib/api.js'
import { attachmentRejection } from '../frontend/src/lib/attachments.js'
import { kernelText } from '../frontend/src/lib/i18n/kernel.js'
import { t, writeLocale } from '../frontend/src/lib/i18n/index.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const MiB = 1024 * 1024
const quietLog = () => ({ info() {}, warn() {}, error() {}, debug() {} })
const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

function localStore() {
  const m = new Map()
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }
}

/** POST a body; `chunked` omits Content-Length so the kernel must count bytes itself. EPIPE after 413 is tolerated. */
function post(port, { body, headers = {}, chunked = false }) {
  return new Promise((resolve, reject) => {
    const h = { ...headers }
    if (!chunked) h['content-length'] = String(body.length)
    const req = httpRequest({ hostname: '127.0.0.1', port, method: 'POST', path: '/api/attachments', headers: h }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, json: text ? JSON.parse(text) : {} })
      })
    })
    req.on('error', err => (err.code === 'EPIPE' || err.code === 'ECONNRESET' ? null : reject(err)))
    if (chunked) {
      const step = 4 * MiB
      for (let i = 0; i < body.length; i += step) req.write(body.subarray(i, i + step))
    } else {
      req.write(body)
    }
    req.end()
  })
}

function multipart(boundary, { filename, mime, data }) {
  return Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="scope"\r\n\r\nmessage\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
}

function countStoredFiles(dataDir) {
  const root = join(dataDir, 'attachments')
  if (!existsSync(root)) return 0
  return readdirSync(root, { recursive: true }).filter(f => /\.[a-z0-9]+$/i.test(String(f)) && !String(f).endsWith('.tmp')).length
}

test('#75 one 50 MiB constant: shared module, kernel re-export and frontend api.js are the same value', () => {
  assert.equal(shared.MAX_ATTACHMENT_MB, 50)
  assert.equal(shared.MAX_ATTACHMENT_BYTES, 50 * MiB)
  assert.equal(kernelAttachments.MAX_ATTACHMENT_BYTES, shared.MAX_ATTACHMENT_BYTES)
  assert.equal(frontendApi.MAX_ATTACHMENT_BYTES, shared.MAX_ATTACHMENT_BYTES)
  assert.equal(shared.formatAttachmentLimit(), '50 MB')
  // No second copy anywhere in the frontend source or the kernel.
  const frontendFiles = readdirSync(new URL('../frontend/src/', import.meta.url), { recursive: true })
    .filter(f => /\.(?:m?js|jsx)$/.test(String(f)))
  for (const f of frontendFiles) {
    assert.doesNotMatch(read(`frontend/src/${f}`), /MAX_ATTACHMENT_BYTES\s*=/, `frontend/src/${f} must import the limit`)
  }
  for (const f of ['src/attachments.mjs', 'src/server.mjs', 'src/local-files.mjs']) {
    assert.doesNotMatch(read(f), /MAX_ATTACHMENT_BYTES\s*=/, f)
    assert.doesNotMatch(read(f), /10 MB|10 MiB/, `${f} still hard-codes the old limit`)
  }
  // Request-body cap stays derived from the constant (MAX + multipart overhead), not a literal.
  assert.match(read('src/server.mjs'), /MAX_ATTACHMENT_BYTES \+ MAX_MULTIPART_OVERHEAD : MAX_ATTACHMENT_BYTES/)
  // Local Markdown preview limit follows the upload limit.
  assert.match(read('src/local-files.mjs'), /markdown: MAX_ATTACHMENT_BYTES,/)
})

test('#75 validator boundary: exactly 50 MiB accepted, +1 byte is 413 ATTACHMENT_TOO_LARGE naming 50 MB', () => {
  const atLimit = Buffer.alloc(shared.MAX_ATTACHMENT_BYTES, 0x41)
  const ok = kernelAttachments.inspectAttachmentBuffer(atLimit, { originalName: 'big.dat', claimedMime: 'application/octet-stream' })
  assert.equal(ok.kind, 'other')
  const over = Buffer.alloc(shared.MAX_ATTACHMENT_BYTES + 1, 0x41)
  assert.throws(
    () => kernelAttachments.inspectAttachmentBuffer(over, { originalName: 'big.dat' }),
    err => err.status === 413 && err.code === 'ATTACHMENT_TOO_LARGE' && /超过上限 50 MB$/.test(err.message),
  )
  assert.throws(
    () => kernelAttachments.inspectImageBuffer(over, { claimedMime: 'image/png' }),
    err => err.status === 413 && /超过上限 50 MB$/.test(err.message),
  )
})

test('#75 HTTP: 30 MB upload succeeds (201), 60 MB is 413 via Content-Length and via streamed body; nothing written for 60 MB', async () => {
  const dataDir = makeTempRoot('ic-k75-limits-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  const srv = createStandaloneServer({ core, allowLan: true, log: quietLog() })
  const { port } = await srv.listen(0)
  const boundary = '----k75LimitBoundary'
  const ct = { 'content-type': `multipart/form-data; boundary=${boundary}` }
  try {
    const thirty = Buffer.alloc(30 * MiB, 0x5a)
    const okRes = await post(port, { headers: ct, body: multipart(boundary, { filename: '30mb.bin', mime: 'application/octet-stream', data: thirty }) })
    assert.equal(okRes.status, 201)
    assert.equal(okRes.json.attachment.size, 30 * MiB)
    assert.equal(countStoredFiles(dataDir), 1)

    const sixty = Buffer.alloc(60 * MiB, 0x41)
    const body60 = multipart(boundary, { filename: '60mb.bin', mime: 'application/octet-stream', data: sixty })
    const viaLength = await post(port, { headers: ct, body: body60 })
    assert.equal(viaLength.status, 413)
    assert.equal(viaLength.json.code, 'ATTACHMENT_TOO_LARGE')
    assert.equal(viaLength.json.error, '上传文件超过 50 MB 大小限制')

    const viaStream = await post(port, { headers: ct, body: body60, chunked: true })
    assert.equal(viaStream.status, 413)
    assert.equal(viaStream.json.code, 'ATTACHMENT_TOO_LARGE')

    // Raw (non-multipart) body is capped at exactly MAX: MAX + 1 byte → 413.
    const rawOver = await post(port, {
      headers: { 'content-type': 'application/octet-stream', 'x-attachment-filename': 'raw.bin' },
      body: Buffer.alloc(shared.MAX_ATTACHMENT_BYTES + 1, 0x42),
    })
    assert.equal(rawOver.status, 413)

    assert.equal(countStoredFiles(dataDir), 1, 'rejected uploads never reach the disk')
    assert.equal(core.db.countAttachments(), 1)
  } finally {
    await srv.close()
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('#75 frontend pre-check and i18n: limit text comes from the constant, both languages say 50 MB', () => {
  assert.equal(attachmentRejection({ name: 'big.pdf', type: 'application/pdf', size: 60 * MiB }), 'too_large')
  assert.equal(attachmentRejection({ name: 'ok.pdf', type: 'application/pdf', size: 30 * MiB }), '')
  assert.equal(attachmentRejection({ name: 'edge.bin', type: '', size: shared.MAX_ATTACHMENT_BYTES }), '')
  assert.equal(attachmentRejection({ name: 'edge.bin', type: '', size: shared.MAX_ATTACHMENT_BYTES + 1 }), 'too_large')

  // No dictionary entry hard-codes the old limit, and no upload-related entry hard-codes the new one (they take
  // {size} / {count}). Unrelated sizes (e.g. the 50 MB log-rotation note in settings) are not upload limits.
  const uploadRelated = /附件|上传|图片|attach|upload|image/i
  for (const [lang, dict] of [['zh', zh], ['en', en]]) {
    for (const [key, value] of Object.entries(dict)) {
      assert.doesNotMatch(value, /\b10 ?(?:MB|MiB)\b/, `${lang} ${key} still says 10 MB`)
      if (uploadRelated.test(value) || uploadRelated.test(key)) {
        assert.doesNotMatch(value, /\b50 ?(?:MB|MiB)\b/, `${lang} ${key} must interpolate the limit instead of 50 MB`)
      }
    }
    for (const key of ['common.attachmentTooLarge', 'workbench.attachmentHint', 'workbench.uploadImagesOrDocumentsPasteScreenshots', 'knowledge.markdownBodyPasteOrDropFiles']) {
      assert.match(dict[key], /\{size\}/, `${lang} ${key}`)
    }
    for (const key of ['kernelFormat.attachmentSize', 'kernelFormat.imageSize', 'kernelFormat.largeUpload', 'kernelFormat.largeImage']) {
      assert.match(dict[key], /\{count\}/, `${lang} ${key}`)
    }
  }
  const size = shared.formatAttachmentLimit()
  assert.equal(t('common.attachmentTooLarge', { name: 'a.pdf', second: '60.00 MB', size }), '「a.pdf」体积 60.00 MB 超过单文件上限 50 MB')
  assert.match(t('workbench.attachmentHint', { size }), /Markdown \/ PDF \/ Word \/ Excel \/ PowerPoint \/ JSON.*单文件上限 50 MB$/)
  const store = localStore()
  writeLocale('en', store)
  try {
    assert.equal(t('common.attachmentTooLarge', { name: 'a.pdf', second: '60.00 MB', size }), '“a.pdf” (60.00 MB) exceeds the 50 MB per-file limit')
    // Kernel 413 messages (built from the constant) still translate through the parameterized formats.
    assert.equal(kernelText('上传文件超过 50 MB 大小限制'), 'Upload exceeds 50 MB')
    assert.equal(kernelText('附件体积 60.00 MB 超过上限 50 MB'), 'Attachment size 60.00 MB exceeds 50 MB')
    assert.equal(kernelText('图片体积 60.00 MB 超过上限 50 MB'), 'Image size 60.00 MB exceeds 50 MB')
    assert.equal(kernelText('仓库图片超过 50 MB 大小限制'), 'Repository image exceeds 50 MB')
  } finally {
    writeLocale('zh', store)
  }

  // Both pre-checks use the shared constant and the shared, parameterized message.
  for (const view of ['WorkbenchView', 'DocsMemoriesView']) {
    const src = read(`frontend/src/components/${view}.jsx`)
    assert.match(src, /file\.size > MAX_ATTACHMENT_BYTES/, view)
    assert.match(src, /translate\('common\.attachmentTooLarge', \{ name, second: formatFileSize\(file\.size\), size: formatAttachmentLimit\(\) \}\)/, view)
  }
})
