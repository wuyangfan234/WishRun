// @tier integration @area files
// #71: in-conversation image/document attachments + configurable Host allowlist (public domain no longer 403).
// - Host allowlist matching (with/without port, invalid values), settings persistence + strict validation
// - Real main.mjs start: settings.allowedHosts is merged into the guard; empty setting = today's behaviour
// - Document attachments: accepted types, signature/UTF-8 validation, download headers
// - Frontend helpers: relative attachment URLs only, image vs document branch, gallery paging
// - Real React SSR of MessageAttachments (image thumbnails lazy + document card branches)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { isAllowedHost, isAllowedOrigin, normalizeAllowedHostsInput, parseAllowedHosts } from '../src/http.mjs'
import { attachmentKind, attachmentHref } from '../src/shared/attachment-types.mjs'
import { makeTempRoot, tempDir as managedTempDir } from './helpers/temp-dir.mjs'
import {
  attachmentCopyLine,
  isSupportedAttachmentFile,
  splitAttachments,
  stepGalleryIndex,
} from '../frontend/src/lib/attachments.js'
import { allowedHostsNeedRestart, buildSettingsPatch, draftsFromSettings, DRAFT_SAVE_KEYS } from '../frontend/src/lib/settings-view.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const quietLog = () => ({ info() {}, warn() {}, error() {} })
const tempDir = prefix => makeTempRoot(prefix)

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crc])
}
function makePng(w = 4, h = 3) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((1 + w * 3) * h, 0x67)
  for (let y = 0; y < h; y++) raw[y * (1 + w * 3)] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function multipart({ filename, mime, data }) {
  const boundary = 'k71boundary'
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="scope"\r\n\r\nmessage\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

function rawHttp({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolvePromise({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') })
      })
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

async function upload(port, { filename, mime, data, headers = {} }) {
  const mp = multipart({ filename, mime, data })
  const res = await rawHttp({ port, method: 'POST', path: '/api/attachments', headers: { 'content-type': mp.contentType, ...headers }, body: mp.body })
  return { ...res, json: JSON.parse(res.text) }
}

const rpcBody = input => JSON.stringify({ input })

test('#71 Host allowlist entries: ports, schemes, IPv6 and invalid values', () => {
  assert.deepEqual(normalizeAllowedHostsInput('ic.example.com'), { hosts: ['ic.example.com'], invalid: [] })
  // With / without port and a pasted origin collapse to the same hostname (the guard matches any port).
  assert.deepEqual(
    normalizeAllowedHostsInput('IC.Example.com:443, ic.example.com\nhttps://ic.example.com/  ic.example.net:8443').hosts,
    ['ic.example.com', 'ic.example.net'],
  )
  assert.deepEqual(normalizeAllowedHostsInput('1.2.3.4:8080').hosts, ['1.2.3.4'])
  assert.deepEqual(normalizeAllowedHostsInput('2001:db8::1, [::1]:47100').hosts, ['[2001:db8::1]', '[::1]'])
  assert.deepEqual(normalizeAllowedHostsInput('例子.com').hosts, ['xn--fsqu00a.com'])
  assert.deepEqual(normalizeAllowedHostsInput('').hosts, [])
  for (const bad of ['*.example.com', 'http://x.com/path', 'user@x.com', 'x..com', '-bad.com', 'x.com:99999', '1.2.3', 'x.123', 'a%2fb.com']) {
    const r = normalizeAllowedHostsInput(bad)
    assert.deepEqual(r.hosts, [], `${bad} must not be accepted`)
    assert.deepEqual(r.invalid, [bad], `${bad} must be reported invalid`)
  }
})

test('#71 isAllowedHost / isAllowedOrigin: allowlisted domain on any port; empty list = loopback-only (unchanged)', () => {
  const policy = { allowLan: false, allowedHosts: parseAllowedHosts('ic.example.com') }
  assert.equal(isAllowedHost('ic.example.com', policy), true)
  assert.equal(isAllowedHost('ic.example.com:443', policy), true)
  assert.equal(isAllowedHost('IC.EXAMPLE.COM:8443', policy), true)
  assert.equal(isAllowedHost('127.0.0.1:47100', policy), true, 'loopback stays allowed')
  assert.equal(isAllowedHost('evil.example.com', policy), false)
  assert.equal(isAllowedHost('ic.example.com.evil.net', policy), false)
  assert.equal(isAllowedHost('192.168.0.5:47100', policy), false, 'allowlist does not open LAN when bound to loopback')
  assert.equal(isAllowedHost('ic.example.com:abc', policy), false, 'malformed Host header')

  const empty = { allowLan: false, allowedHosts: new Set() }
  assert.equal(isAllowedHost('ic.example.com', empty), false)
  assert.equal(isAllowedHost('127.0.0.1:47100', empty), true)
  const lan = { allowLan: true, allowedHosts: new Set() }
  assert.equal(isAllowedHost('192.168.0.5:47100', lan), true)
  assert.equal(isAllowedHost('ic.example.com', lan), false)

  // Same-origin browser POST from the public domain.
  assert.equal(isAllowedOrigin('https://ic.example.com', 'ic.example.com', policy), true)
  // Reverse proxy that rewrites Host to the upstream (nginx default) still accepts the allowlisted origin.
  assert.equal(isAllowedOrigin('https://ic.example.com', '127.0.0.1:47100', policy), true)
  assert.equal(isAllowedOrigin('https://evil.example.com', 'ic.example.com', policy), false)
  assert.equal(isAllowedOrigin('https://ic.example.com', 'ic.example.com', empty), false, 'empty list: origin check unchanged')
})

test('#71 settings.allowedHosts: idempotent column, canonical storage, strict 400 on bad entries, untouched by other saves', () => {
  const dataDir = tempDir('ic-k71-settings-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  try {
    assert.equal(core.db.getSettings().allowedHosts, '', 'default is empty (= today’s behaviour)')
    const saved = core.db.updateSettings({ allowedHosts: ' IC.example.com:443 , ic.example.net ' })
    assert.equal(saved.allowedHosts, 'ic.example.com,ic.example.net')
    assert.throws(() => core.db.updateSettings({ allowedHosts: 'ok.example.com, *.bad.com' }), err => err.status === 400 && /\*\.bad\.com/.test(err.message))
    assert.equal(core.db.getSettings().allowedHosts, 'ic.example.com,ic.example.net', 'rejected save leaves the stored value')
    core.db.updateSettings({ retentionDays: 9 })
    assert.equal(core.db.getSettings().allowedHosts, 'ic.example.com,ic.example.net', 'saving another setting keeps the allowlist')
    assert.equal(core.db.updateSettings({ allowedHosts: '' }).allowedHosts, '')
  } finally {
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
  // Frontend save-bar wiring.
  assert.ok(DRAFT_SAVE_KEYS.includes('allowedHosts'))
  assert.equal(draftsFromSettings({ allowedHosts: 'a.com' }).allowedHosts, 'a.com')
  assert.deepEqual(buildSettingsPatch({ allowedHosts: '  a.com  ' }, ['allowedHosts']), { allowedHosts: 'a.com' })
  assert.equal(allowedHostsNeedRestart('a.com,b.com', ['b.com', 'a.com']), false)
  assert.equal(allowedHostsNeedRestart('a.com', []), true)
  assert.equal(allowedHostsNeedRestart('', []), false)
  assert.equal(allowedHostsNeedRestart('a.com', null), false, 'unknown active list: no false alarm')
})

test('#71 real main.mjs: settings allowlist reaches the guard at start; /api/rpc + attachments 200 for it, 403 otherwise', { timeout: 60000 }, async () => {
  const mainPath = join(repoRoot, 'main.mjs')
  const home = tempDir('ic-k71-main-')
  const dataDir = join(home, 'data')
  const workspace = join(home, 'ws')
  const env = { ...process.env, INFINITE_CODE_HOME: home }
  delete env.INFINITE_CODE_HOST
  delete env.INFINITE_CODE_ALLOWED_HOSTS

  const runRpc = (name, input) => new Promise((res, rej) => {
    const child = spawn(process.execPath, [mainPath, '--data-dir', dataDir, '--workspace', workspace, '--no-engine', '--rpc', name, '--input', JSON.stringify(input)], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', c => { out += c })
    child.once('error', rej)
    child.once('exit', code => (code === 0 ? res(out) : rej(new Error(`rpc ${name} exit ${code}`))))
  })

  const startKernel = () => new Promise((res, rej) => {
    const child = spawn(process.execPath, [mainPath, '--port', '0', '--mcp-port', '0', '--data-dir', dataDir, '--workspace', workspace, '--no-engine'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let logs = ''
    const onData = c => {
      logs += c
      const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(logs)
      if (m) res({ child, port: Number(m[1]), logs: () => logs })
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', code => rej(new Error(`kernel exited early (${code}):\n${logs}`)))
  })
  const stopKernel = async child => {
    child.kill('SIGTERM')
    await new Promise(r => (child.exitCode !== null ? r() : child.once('exit', r)))
  }

  const probe = async (port, attId) => {
    const out = {}
    for (const [label, host] of [['public', 'ic.example.com'], ['publicPort', 'ic.example.com:443'], ['other', 'evil.example.com'], ['loopback', `127.0.0.1:${port}`]]) {
      const state = await rawHttp({ port, method: 'POST', path: '/api/rpc/get-state', headers: { host, 'content-type': 'application/json' }, body: rpcBody({}) })
      const att = await rawHttp({ port, path: `/api/attachments/${attId}`, headers: { host } })
      out[label] = { state: state.status, attachment: att.status }
    }
    return out
  }

  let kernel = null
  try {
    // 1) Empty setting: behaviour identical to today (public Host → 403, loopback → 200).
    kernel = await startKernel()
    const png = makePng(6, 4)
    const up = await upload(kernel.port, { filename: 'shot.png', mime: 'image/png', data: png })
    assert.equal(up.status, 201)
    const attId = up.json.attachment.id
    assert.equal(up.json.attachment.url, `/api/attachments/${attId}`, 'stored URL is relative')
    const before = await probe(kernel.port, attId)
    assert.deepEqual(before.public, { state: 403, attachment: 403 })
    assert.deepEqual(before.other, { state: 403, attachment: 403 })
    assert.deepEqual(before.loopback, { state: 200, attachment: 200 })
    await stopKernel(kernel.child)
    kernel = null

    // 2) Save the allowlist (as the settings page does) and restart: the public Host now passes, others still 403.
    const saved = JSON.parse(await runRpc('save-settings', { allowedHosts: 'ic.example.com' }))
    assert.equal(saved.settings.allowedHosts, 'ic.example.com')
    kernel = await startKernel()
    const after = await probe(kernel.port, attId)
    assert.deepEqual(after.public, { state: 200, attachment: 200 })
    assert.deepEqual(after.publicPort, { state: 200, attachment: 200 })
    assert.deepEqual(after.other, { state: 403, attachment: 403 })
    assert.deepEqual(after.loopback, { state: 200, attachment: 200 })
    const img = await rawHttp({ port: kernel.port, path: `/api/attachments/${attId}`, headers: { host: 'ic.example.com' } })
    assert.deepEqual(img.buf, png, 'public Host gets the same image bytes')
    const info = JSON.parse((await rawHttp({ port: kernel.port, path: '/api/system/info', headers: { host: 'ic.example.com' } })).text)
    assert.deepEqual(info.access.fromSettings, ['ic.example.com'])
    assert.ok(info.access.allowedHosts.includes('ic.example.com'))
    assert.match(kernel.logs(), /extra allowed hosts: ic\.example\.com/)
  } finally {
    if (kernel) await stopKernel(kernel.child)
    rmSync(home, { recursive: true, force: true })
  }
})

test('#71 document attachments: accepted types, validation, download headers; images unchanged', async t => {
  const { root: dataDir, defer } = managedTempDir(t, 'ic-k71-docs-')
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
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: '收到' })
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
  defer(() => runtime.close())
  core = createCoreEngine({ dataDir, runtime, defaultHarness: 'fake', log: quietLog() })
  defer(() => core.dispose())
  const srv = createStandaloneServer({ core, runtime, log: quietLog() })
  try {
    const { port } = await srv.listen(0)
    const md = await upload(port, { filename: '方案 说明.md', mime: 'text/markdown', data: Buffer.from('# 标题\n\n- 一\n- 二\n') })
    assert.equal(md.status, 201)
    assert.equal(md.json.attachment.mime, 'text/markdown')
    assert.equal(md.json.attachment.originalName, '方案 说明.md')
    assert.equal(md.json.attachment.width, null)
    const mdGet = await rawHttp({ port, path: `/api/attachments/${md.json.attachment.id}` })
    assert.equal(mdGet.status, 200)
    assert.equal(mdGet.headers['content-type'], 'text/markdown; charset=utf-8')
    assert.equal(mdGet.headers['x-content-type-options'], 'nosniff')
    assert.match(mdGet.headers['content-security-policy'], /^sandbox/)
    assert.match(mdGet.headers['content-disposition'], /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''%E6%96%B9%E6%A1%88%20%E8%AF%B4%E6%98%8E\.md$/)
    assert.equal(mdGet.text, '# 标题\n\n- 一\n- 二\n')

    // Text without an extension is typed from the claimed MIME.
    const txt = await upload(port, { filename: 'notes', mime: 'text/plain', data: Buffer.from('hello') })
    assert.equal(txt.status, 201)
    assert.equal(txt.json.attachment.mime, 'text/plain')

    const pdf = await upload(port, { filename: 'report.pdf', mime: 'application/pdf', data: Buffer.from('%PDF-1.7\n1 0 obj\n') })
    assert.equal(pdf.status, 201)
    const pdfGet = await rawHttp({ port, path: `/api/attachments/${pdf.json.attachment.id}` })
    assert.equal(pdfGet.headers['content-type'], 'application/pdf')
    assert.match(pdfGet.headers['content-disposition'], /^attachment; filename="report\.pdf"/)

    const docx = await upload(port, { filename: 'plan.docx', mime: 'application/octet-stream', data: Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]) })
    assert.equal(docx.status, 201)
    assert.equal(docx.json.attachment.mime, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')

    // Validation: signature mismatch, broken UTF-8, unsupported types.
    assert.equal((await upload(port, { filename: 'fake.pdf', mime: 'application/pdf', data: Buffer.from('not a pdf') })).status, 400)
    assert.equal((await upload(port, { filename: 'bad.txt', mime: 'text/plain', data: Buffer.from([0x68, 0x00, 0xff, 0xfe]) })).status, 400)
    // #75: HTML is outside the type tables → stored as an `other` download (octet-stream + sandbox), never inline.
    const html = await upload(port, { filename: 'page.html', mime: 'text/html', data: Buffer.from('<p>x</p>') })
    assert.equal(html.status, 201)
    assert.equal(html.json.attachment.mime, 'application/octet-stream')
    const htmlGet = await rawHttp({ port, path: `/api/attachments/${html.json.attachment.id}` })
    assert.equal(htmlGet.headers['content-type'], 'application/octet-stream')
    assert.match(htmlGet.headers['content-security-policy'], /^sandbox/)
    assert.match(htmlGet.headers['content-disposition'], /^attachment;/)
    const exe = await upload(port, { filename: 'run.exe', mime: 'application/x-msdownload', data: Buffer.from('MZ..') })
    assert.equal(exe.status, 415)
    assert.equal(exe.json.code, 'ATTACHMENT_BLOCKED_TYPE')
    assert.equal((await upload(port, { filename: 'x.txt', mime: 'image/png', data: Buffer.from('hello') })).status, 400, 'image claim stays on the image path')

    // Images keep their inline headers (no forced download).
    const png = await upload(port, { filename: 'a.png', mime: 'image/png', data: makePng() })
    const pngGet = await rawHttp({ port, path: `/api/attachments/${png.json.attachment.id}` })
    assert.equal(pngGet.headers['content-type'], 'image/png')
    assert.equal(pngGet.headers['content-disposition'], undefined)

    // Message attachments are resolved server-side and keep relative URLs: the send echo and the history row
    // (list-topic-messages, i.e. what a refresh shows) carry the same attachment list.
    const topic = core.db.createTopic({ title: 'k71 附件' })
    const ids = [png.json.attachment.id, md.json.attachment.id, pdf.json.attachment.id]
    const sent = await core.dispatchRpc('send-topic-message', { topicId: topic.id, content: '看附件', attachments: ids })
    const echo = sent.message.meta.attachments
    assert.deepEqual(echo.map(a => a.url), ids.map(id => `/api/attachments/${id}`))
    assert.deepEqual(echo.map(a => attachmentKind(a)), ['image', 'text', 'binary'])
    const deadline = Date.now() + 2000
    while (promptsSeen.length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 15))
    assert.ok(promptsSeen[0]?.includes('[附带附件（图片 / 文档）]'), 'agent prompt lists documents too')
    assert.ok(promptsSeen[0]?.includes(md.json.attachment.localPath))
    const listed = core.dispatchRpc('list-topic-messages', { topicId: topic.id })
    const rows = Array.isArray(await listed) ? await listed : ((await listed)?.messages || [])
    const hist = rows.find(m => m.id === sent.message.id)
    assert.ok(hist, 'history row exists')
    const pick = list => list.map(a => ({ id: a.id, url: a.url, mime: a.mime, originalName: a.originalName, size: a.size }))
    assert.deepEqual(pick(hist.meta.attachments), pick(echo), 'echo and history render from identical attachment data')
  } finally {
    await srv.close()
  }
})

test('#71 frontend helpers: relative URLs only, image/document split, gallery paging, composer pre-check', () => {
  const img = { id: 'att-aaaa11112222', mime: 'image/png', originalName: 'a.png', url: 'http://192.168.0.5:47100/api/attachments/att-aaaa11112222' }
  const md = { id: 'att-bbbb11112222', mime: 'text/markdown', originalName: '说明.md' }
  const pdf = { id: 'att-cccc11112222', mime: 'application/pdf', originalName: 'r.pdf' }
  // Even when a stored record carries an absolute URL, the rendered href is same-origin relative.
  assert.equal(attachmentHref(img), '/api/attachments/att-aaaa11112222')
  assert.equal(attachmentHref({ id: '../etc/passwd' }), '')
  const { images, documents } = splitAttachments([img, md, pdf, { id: 'x' }])
  assert.deepEqual(images.map(a => a.id), [img.id])
  assert.deepEqual(documents.map(a => a.id), [md.id, pdf.id])
  assert.equal(attachmentCopyLine(img), '![a.png](/api/attachments/att-aaaa11112222)')
  assert.equal(attachmentCopyLine(md), '[说明.md](/api/attachments/att-bbbb11112222)')
  assert.equal(stepGalleryIndex(0, -1, 3), 2)
  assert.equal(stepGalleryIndex(2, 1, 3), 0)
  assert.equal(stepGalleryIndex(1, 1, 3), 2)
  assert.equal(stepGalleryIndex(0, 1, 0), 0)
  assert.equal(isSupportedAttachmentFile({ name: 'a.png', type: 'image/png' }), true)
  assert.equal(isSupportedAttachmentFile({ name: 'notes.md', type: '' }), true)
  assert.equal(isSupportedAttachmentFile({ name: '方案.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), true)
  // #75: unknown types are accepted as `other`; only executables / installers are refused before upload.
  assert.equal(isSupportedAttachmentFile({ name: 'page.html', type: 'text/html' }), true)
  assert.equal(isSupportedAttachmentFile({ name: 'run.exe', type: 'application/x-msdownload' }), false)

  // Source guards: the message list renders through the one component; no hard-coded host in attachment URLs.
  const wb = readFileSync(join(repoRoot, 'frontend/src/components/WorkbenchView.jsx'), 'utf8')
  assert.match(wb, /<MessageAttachments attachments=\{msgAttachments\}/)
  assert.equal((wb.match(/<MessageAttachments\b/g) || []).length, 1, 'one renderer for echo + history')
  const comp = readFileSync(join(repoRoot, 'frontend/src/components/MessageAttachments.jsx'), 'utf8')
  assert.equal(/https?:\/\//.test(comp), false, 'no absolute URLs in the attachment renderer')
  assert.match(comp, /loading="lazy"/)
  // Colour literals stay in tokens.css: the #71 CSS block uses var(--…) only.
  const css = readFileSync(join(repoRoot, 'frontend/src/styles/app.css'), 'utf8')
  const start = css.indexOf('/* #71 lightbox paging')
  const end = css.indexOf('.ic-att-preview-error')
  assert.ok(start > 0 && end > start)
  const block = css.slice(start, css.indexOf('}', end) + 1)
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(block), false, '#71 CSS has no colour literals')
})

test('#71 MessageAttachments real React SSR: lazy relative thumbnails, document branches (preview vs download-only)', async t => {
  const frontendDir = join(repoRoot, 'frontend')
  if (!existsSync(join(frontendDir, 'node_modules/esbuild'))) {
    t.skip('frontend/node_modules not installed')
    return
  }
  const req = createRequire(join(frontendDir, 'package.json'))
  const esbuild = req('esbuild')
  const tmp = tempDir('ic-k71-ssr-')
  try {
    const outFile = join(tmp, 'att-ssr.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToString } from 'react-dom/server'",
          "import MessageAttachments from './src/components/MessageAttachments.jsx'",
          'export function render(props) { return renderToString(React.createElement(MessageAttachments, props)) }',
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
      outfile: outFile,
      logLevel: 'silent',
    })
    const { render } = createRequire(import.meta.url)(outFile)
    const html = render({
      attachments: [
        { id: 'att-aaaa11112222', mime: 'image/png', originalName: 'one.png', size: 2048, width: 8, height: 6, url: 'http://lan.example:47100/api/attachments/att-aaaa11112222' },
        { id: 'att-dddd11112222', mime: 'image/jpeg', originalName: 'two.jpg', size: 4096 },
        { id: 'att-bbbb11112222', mime: 'text/markdown', originalName: '说明.md', size: 1536 },
        { id: 'att-cccc11112222', mime: 'application/pdf', originalName: '报告.pdf', size: 3 * 1024 * 1024 },
      ],
    })
    assert.equal((html.match(/data-testid="attachment-thumb"/g) || []).length, 2)
    assert.equal((html.match(/loading="lazy"/g) || []).length, 2)
    assert.ok(html.includes('src="/api/attachments/att-aaaa11112222"'), 'thumbnail uses the relative URL, not the stored absolute one')
    assert.equal(html.includes('lan.example'), false)
    assert.equal((html.match(/data-testid="attachment-doc"/g) || []).length, 2)
    assert.ok(/data-kind="text"[\s\S]*attachment-doc-preview/.test(html), 'markdown doc offers preview')
    assert.ok(html.includes('data-testid="attachment-doc-nopreview"'), 'pdf states it cannot be previewed')
    assert.ok(html.includes('点击下载查看'))
    assert.ok(html.includes('download="报告.pdf"'))
    assert.ok(html.includes('3.00 MB'))
    assert.equal(render({ attachments: [] }), '', 'no attachments, no markup')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
