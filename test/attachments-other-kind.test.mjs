// @tier integration @area files
// #75 "其它文件" fallback: types outside the image / document tables are stored as `other` (octet-stream, forced
// download, CSP sandbox, never previewed); executables / installers are refused with 415 ATTACHMENT_BLOCKED_TYPE;
// extension-less names land in `other` (or image when the bytes are an image) and never 500.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { deflateSync } from 'node:zlib'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { ERROR_CODES, ERRORS } from '../src/shared/errors.mjs'
import {
  ATTACHMENT_ACCEPT,
  BLOCKED_ATTACHMENT_EXTENSIONS,
  attachmentExtension,
  attachmentKind,
  attachmentTypeInfo,
  isBlockedAttachment,
} from '../src/shared/attachment-types.mjs'
import {
  attachmentCopyLine,
  attachmentRejection,
  isSupportedAttachmentFile,
  splitAttachments,
} from '../frontend/src/lib/attachments.js'
import { kernelText } from '../frontend/src/lib/i18n/kernel.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quietLog = () => ({ info() {}, warn() {}, error() {}, debug() {} })
const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

function rawHttp({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') })
      })
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

async function upload(port, { filename, mime = 'application/octet-stream', data }) {
  const boundary = '----k75OtherBoundary'
  const disp = filename === null ? 'form-data; name="file"' : `form-data; name="file"; filename="${filename}"`
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: ${disp}\r\nContent-Type: ${mime}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const res = await rawHttp({ port, method: 'POST', path: '/api/attachments', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body })
  return { ...res, json: JSON.parse(res.text) }
}

function makePng() {
  const crc = b => { let x = ~0; for (const v of b) { x ^= v; for (let k = 0; k < 8; k++) x = (x >>> 1) ^ (0xedb88320 & -(x & 1)) } return ~x >>> 0 }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const t = Buffer.from(type); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data])))
    return Buffer.concat([len, t, data, c])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, 1, 2, 3, 4, 5, 6, 0, 7, 8, 9, 10, 11, 12]))), chunk('IEND', Buffer.alloc(0))])
}

async function withServer(fn) {
  const dataDir = makeTempRoot('ic-k75-other-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  const srv = createStandaloneServer({ core, allowLan: true, log: quietLog() })
  const { port } = await srv.listen(0)
  try {
    await fn({ port, core })
  } finally {
    await srv.close()
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

function assertOtherDownloadHeaders(headers, asciiName, utf8Name) {
  assert.equal(headers['content-type'], 'application/octet-stream')
  assert.equal(headers['x-content-type-options'], 'nosniff')
  assert.match(headers['content-security-policy'], /^sandbox; default-src 'none'$/)
  assert.equal(headers['content-disposition'], `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`)
}

test('#75 blocked list: every listed extension (any case / trailing dot) and executable MIME is refused before upload', () => {
  assert.deepEqual([...BLOCKED_ATTACHMENT_EXTENSIONS].sort(), [
    '.app', '.bat', '.cmd', '.com', '.deb', '.dll', '.dmg', '.dylib', '.exe', '.jar', '.msi', '.pkg', '.ps1', '.rpm', '.scr', '.sh', '.so',
  ])
  for (const ext of BLOCKED_ATTACHMENT_EXTENSIONS) {
    for (const name of [`tool${ext}`, `TOOL${ext.toUpperCase()}`, `tool${ext}.`, `tool${ext} `, `安装包${ext}`]) {
      assert.equal(isBlockedAttachment(name), true, name)
      assert.equal(isSupportedAttachmentFile({ name, type: '', size: 10 }), false, name)
      assert.equal(attachmentRejection({ name, type: '', size: 10 }), 'blocked', name)
    }
  }
  // Renamed executable caught by its claimed MIME.
  assert.equal(isBlockedAttachment('setup', 'application/x-msdownload'), true)
  assert.equal(isBlockedAttachment('notes.txt', 'application/x-sh'), true)
  // Look-alikes are not blocked.
  for (const name of ['shell.md', 'report.exe.pdf', 'data.json', 'archive.zip', 'deck.key', 'README', 'appendix.docx', 'x.sha256']) {
    assert.equal(isBlockedAttachment(name), false, name)
  }
  assert.equal(attachmentExtension('README'), '')
  assert.equal(attachmentExtension('a.tar.gz'), '.gz')

  const entry = ERRORS.find(e => e.code === 'ATTACHMENT_BLOCKED_TYPE')
  assert.ok(entry, 'ATTACHMENT_BLOCKED_TYPE is registered')
  assert.equal(ERROR_CODES.ATTACHMENT_BLOCKED_TYPE, 'ATTACHMENT_BLOCKED_TYPE')
})

test('#75 kernel: blocked types → 415 ATTACHMENT_BLOCKED_TYPE, nothing stored; message lists the uploadable types', async () => {
  await withServer(async ({ port, core }) => {
    const cases = [
      ['run.exe', 'application/x-msdownload'], ['setup.msi', 'application/x-msi'], ['go.bat', ''], ['go.cmd', 'text/plain'],
      ['install.sh', 'application/x-sh'], ['x.ps1', 'application/octet-stream'], ['Tool.app', ''], ['lib.jar', 'application/java-archive'],
      ['lib.dll', ''], ['img.dmg', ''], ['p.pkg', ''], ['p.deb', ''], ['p.rpm', ''], ['x.scr', ''], ['x.com', ''], ['x.so', ''], ['x.dylib', ''],
      ['RUN.EXE.', ''], ['disguised.png', 'application/x-msdownload'], ['noext', 'application/x-msdownload'],
    ]
    for (const [filename, mime] of cases) {
      const res = await upload(port, { filename, mime: mime || 'application/octet-stream', data: Buffer.from('MZ\x90\x00payload') })
      assert.equal(res.status, 415, filename)
      assert.equal(res.json.code, 'ATTACHMENT_BLOCKED_TYPE', filename)
      assert.match(res.json.error, /^不能上传可执行或安装程序文件 \(.+\)，可上传图片、常用文档（Markdown \/ PDF \/ Word \/ Excel \/ PowerPoint \/ JSON 等）及其它普通文件$/, filename)
    }
    assert.equal(core.db.countAttachments(), 0)

    const store = new Map()
    writeLocale('en', { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) })
    try {
      const res = await upload(port, { filename: 'run.exe', data: Buffer.from('MZ') })
      assert.match(kernelText(res.json.error), /^Executables and installers cannot be uploaded \(\.exe\)\./)
    } finally {
      writeLocale('zh', { getItem: () => null, setItem() {}, removeItem() {} })
    }
  })
})

// Review fix: the type check must judge the same name that is stored / downloaded. Control characters (and format
// characters such as U+200B) used to make "evil.exe\0" read as an unknown `other`, then sanitizeOriginalName stripped
// them and the file was stored and served as "evil.exe".
const CONTROL_CHAR_NAMES = ['evil.exe\u0000', 'evil.e\u0001xe', 'x.bat\u001f', 'x.ex\u200be', 'run.c\u007fmd', '\u0000setup.msi']

test('#75 kernel: control / format characters in the file name cannot smuggle a blocked type (raw header + multipart)', async () => {
  await withServer(async ({ port, core }) => {
    const pct = name => encodeURIComponent(name)
    for (const name of CONTROL_CHAR_NAMES) {
      // Entry 1: raw body + percent-encoded x-attachment-filename header.
      const raw = await rawHttp({
        port, method: 'POST', path: '/api/attachments',
        headers: { 'content-type': 'application/octet-stream', 'x-attachment-filename': pct(name) },
        body: Buffer.from('MZ\x90\x00payload'),
      })
      assert.equal(raw.status, 415, `header ${JSON.stringify(name)} → ${raw.text}`)
      assert.equal(JSON.parse(raw.text).code, 'ATTACHMENT_BLOCKED_TYPE', JSON.stringify(name))

      // Entry 2: multipart with RFC 5987 filename*=UTF-8''<percent-encoded>.
      const boundary = '----k75CtrlBoundary'
      const mp = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename*=UTF-8''${pct(name)}\r\nContent-Type: application/octet-stream\r\n\r\n`),
        Buffer.from('MZ\x90\x00payload'),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ])
      const star = await rawHttp({ port, method: 'POST', path: '/api/attachments', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: mp })
      assert.equal(star.status, 415, `filename* ${JSON.stringify(name)} → ${star.text}`)
      assert.equal(JSON.parse(star.text).code, 'ATTACHMENT_BLOCKED_TYPE', JSON.stringify(name))

      // Entry 3: legacy multipart filename="…" carrying the raw bytes (C0 controls cannot appear in a header line
      // except via the encoded forms above; format characters such as U+200B can).
      if (!/[\u0000-\u001f\u007f]/.test(name)) {
        const legacy = await upload(port, { filename: name, data: Buffer.from('MZ\x90\x00payload') })
        assert.equal(legacy.status, 415, `filename= ${JSON.stringify(name)}`)
        assert.equal(legacy.json.code, 'ATTACHMENT_BLOCKED_TYPE')
      }
    }
    assert.equal(core.db.countAttachments(), 0, 'nothing stored')

    // A long name whose 160-char stored form ends in ".exe" is judged on the stored form too.
    const long = `${'a'.repeat(156)}.exe.txt`
    const longRes = await upload(port, { filename: long, mime: 'text/plain', data: Buffer.from('hi') })
    assert.equal(longRes.status, 415)
    assert.equal(longRes.json.code, 'ATTACHMENT_BLOCKED_TYPE')
    assert.equal(core.db.countAttachments(), 0)

    // Stored name == judged name: a control character inside an allowed name is stripped consistently.
    const ok = await upload(port, { filename: 'notes\u200b.md', mime: 'text/markdown', data: Buffer.from('# hi\n') })
    assert.equal(ok.status, 201)
    assert.equal(ok.json.attachment.originalName, 'notes.md')
    assert.equal(ok.json.attachment.mime, 'text/markdown')
  })
})

test('#75 shared helpers: the frontend pre-check sees the cleaned name; legacy filename= never rejoins an extension', async () => {
  for (const name of CONTROL_CHAR_NAMES) {
    assert.equal(isBlockedAttachment(name), true, JSON.stringify(name))
    assert.equal(isSupportedAttachmentFile({ name, type: '' }), false, JSON.stringify(name))
  }
  const { attachmentDisposition } = await import('../src/attachments.mjs')
  // Non-ASCII inside the extension is replaced, not deleted: "x.ex中e" must not turn into filename="x.exe".
  assert.equal(attachmentDisposition('x.ex中e'), `attachment; filename="x.ex_e"; filename*=UTF-8''x.ex%E4%B8%ADe`)
  assert.equal(attachmentDisposition('报告.pdf'), `attachment; filename="__.pdf"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf`)
  // Format characters are gone from both parameters (no hidden RLO / zero-width in the saved name).
  assert.equal(attachmentDisposition('evil\u202eexe.txt'), `attachment; filename="evilexe.txt"; filename*=UTF-8''evilexe.txt`)
})

test('#75 kernel: unknown types and extension-less names are stored as `other` with download-only headers', async () => {
  await withServer(async ({ port }) => {
    const samples = [
      { filename: 'design.sketch', mime: 'application/octet-stream', data: Buffer.from([0, 1, 2, 3, 250, 251]) },
      { filename: '页面.html', mime: 'text/html', data: Buffer.from('<script>alert(1)</script>') },
      { filename: 'bundle.7z', mime: 'application/x-7z-compressed', data: Buffer.from('7z\xbc\xaf\x27\x1c') },
      { filename: 'photo.heic', mime: 'image/heic', data: Buffer.from('ftypheic') },
      { filename: 'LICENSE', mime: 'application/octet-stream', data: Buffer.from('Apache License, Version 2.0') },
      { filename: 'Makefile', mime: '', data: Buffer.from('all:\n\techo ok\n') },
    ]
    for (const s of samples) {
      const res = await upload(port, s)
      assert.equal(res.status, 201, s.filename)
      const att = res.json.attachment
      assert.equal(att.mime, 'application/octet-stream', s.filename)
      assert.equal(attachmentKind(att), 'other', s.filename)
      assert.equal(att.originalName, s.filename)

      const get = await rawHttp({ port, path: `/api/attachments/${att.id}` })
      assert.equal(get.status, 200)
      assert.ok(get.buf.equals(s.data), `${s.filename} bytes round-trip`)
      const ascii = s.filename.replace(/[^\x20-\x7e]/g, '_')
      const encoded = encodeURIComponent(s.filename)
      assertOtherDownloadHeaders(get.headers, ascii, encoded)
      // ?download=1 keeps the same opaque download.
      const dl = await rawHttp({ port, path: `/api/attachments/${att.id}?download=1` })
      assertOtherDownloadHeaders(dl.headers, ascii, encoded)
      // ?meta=1 never ships an inline text preview for `other`, even for text-looking bytes (.html, LICENSE).
      const meta = JSON.parse((await rawHttp({ port, path: `/api/attachments/${att.id}?meta=1` })).text)
      assert.equal(meta.kind, 'binary', s.filename)
      assert.equal(meta.text, undefined, s.filename)
      assert.equal(meta.mime, 'application/octet-stream')
    }

    // No filename at all: no 500, stored under a safe fallback name.
    const anon = await upload(port, { filename: null, mime: 'application/octet-stream', data: Buffer.from('anonymous bytes') })
    assert.equal(anon.status, 201)
    assert.equal(anon.json.attachment.mime, 'application/octet-stream')
    assert.equal(anon.json.attachment.originalName, 'file.bin')
    assert.match(anon.json.attachment.relPath || anon.json.attachment.localPath, /\.bin$/)
    const raw = await rawHttp({ port, method: 'POST', path: '/api/attachments', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from('raw no name') })
    assert.equal(raw.status, 201)
    assert.equal(JSON.parse(raw.text).attachment.mime, 'application/octet-stream')

    // Extension-less image bytes (pasted screenshot) still become an image, not `other`.
    const png = await upload(port, { filename: 'clipboard', mime: 'application/octet-stream', data: makePng() })
    assert.equal(png.status, 201)
    assert.equal(png.json.attachment.mime, 'image/png')

    // Regression: known images and documents keep their own validation and headers.
    assert.equal((await upload(port, { filename: 'broken.png', mime: 'application/octet-stream', data: Buffer.from('not a png') })).status, 400)
    assert.equal((await upload(port, { filename: 'fake.pdf', mime: 'application/pdf', data: Buffer.from('nope') })).status, 400)
    const md = await upload(port, { filename: 'notes.md', mime: 'text/markdown', data: Buffer.from('# hi\n') })
    assert.equal(md.json.attachment.mime, 'text/markdown')
    const pngGet = await rawHttp({ port, path: `/api/attachments/${png.json.attachment.id}` })
    assert.equal(pngGet.headers['content-disposition'], undefined, 'images stay inline')
  })
})

test('#75 frontend: attachmentKind `other` branch, file card + plain link, every picker uses ATTACHMENT_ACCEPT', () => {
  const other = { id: 'att-dddd11112222', mime: 'application/octet-stream', originalName: 'design.sketch', size: 12 }
  const disguised = { id: 'att-eeee11112222', mime: 'application/octet-stream', originalName: 'looks-like.md' }
  const noName = { id: 'att-ffff11112222', mime: 'application/octet-stream', originalName: '' }
  assert.equal(attachmentKind(other), 'other')
  assert.equal(attachmentKind(disguised), 'other', 'stored octet-stream is never upgraded to a previewable type by its name')
  assert.equal(attachmentKind(noName), 'other')
  assert.deepEqual(attachmentTypeInfo(other), { kind: 'other', label: 'SKETCH', icon: 'file', markdown: false })
  assert.deepEqual(attachmentTypeInfo(noName), { kind: 'other', label: '文件', icon: 'file', markdown: false })
  // Earlier kinds unchanged.
  assert.equal(attachmentKind({ mime: 'image/png', originalName: 'a.png' }), 'image')
  assert.equal(attachmentKind({ mime: 'text/markdown', originalName: 'a.md' }), 'text')
  assert.equal(attachmentKind({ mime: 'application/pdf', originalName: 'a.pdf' }), 'binary')

  const { images, documents } = splitAttachments([other, { id: 'att-aaaa11112222', mime: 'image/png', originalName: 'a.png' }])
  assert.deepEqual(images.map(a => a.id), ['att-aaaa11112222'])
  assert.deepEqual(documents.map(a => a.id), [other.id], '`other` renders in the file-card list, not the image gallery')
  assert.equal(attachmentCopyLine(other), '[design.sketch](/api/attachments/att-dddd11112222)')

  // Unknown types pass the pre-check; ATTACHMENT_ACCEPT does not filter the picker.
  assert.equal(isSupportedAttachmentFile({ name: 'design.sketch', type: '' }), true)
  assert.equal(isSupportedAttachmentFile({ name: 'LICENSE', type: '' }), true)
  assert.equal(ATTACHMENT_ACCEPT, '')
  const workbench = read('frontend/src/components/WorkbenchView.jsx')
  const docs = read('frontend/src/components/DocsMemoriesView.jsx')
  assert.match(workbench, /accept=\{ATTACHMENT_ACCEPT\}/)
  assert.match(docs, /accept=\{ATTACHMENT_ACCEPT\}/)
  assert.doesNotMatch(docs, /accept="image\//, 'knowledge-base picker no longer hard-codes images')
  // Knowledge base: only images are embedded with ![](); other files become a link (file card in RichContent).
  assert.match(docs, /attachmentKind\(res\.attachment\) === 'image'\s*\?\s*`\\n!\[\$\{alt\}\]\(attachment:\/\/\$\{res\.attachment\.id\}\)\\n`\s*:\s*`\\n\[\$\{alt\}\]\(attachment:\/\/\$\{res\.attachment\.id\}\)\\n`/)
  // MessageAttachments previews only `text`; `other` gets the download-only card.
  assert.match(read('frontend/src/components/MessageAttachments.jsx'), /const previewable = info\.kind === 'text'/)
})
