// @tier integration @area files
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createServer as createNetServer } from 'node:net'
import { createServer, request as httpRequest } from 'node:http'
import { execFileSync } from 'node:child_process'
import { storeAttachment } from '../src/attachments.mjs'
import {
  classifyLocalFile,
  isHostLocalRef,
  normalizeKernelApiUrl,
  parseDelimitedPreview,
  splitLocalRef,
} from '../src/shared/local-file-kinds.mjs'
import {
  isSensitiveLocalPath,
  materializeLocalImagesInMarkdown,
  parseByteRange,
  resolveAllowedReadRoots,
  resolveSafeLocalFile,
  serveLocalFileRequest,
} from '../src/local-files.mjs'
import { isAllowedHost, isAllowedOrigin } from '../src/http.mjs'
import { resolveImageSrc, resolveLinkTarget, parseInlineTokens } from '../frontend/src/lib/markdown.js'
import { openCoreDb } from '../src/core/db.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

function makeValidPng1x1(blue = 214) {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
    return Buffer.concat([len, t, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const idat = deflateSync(Buffer.from([0, 91, 91, blue]))
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('临时卡交付物化卡号目录中的同名图片，拒绝越界与软链', t => {
  const root = realpathSync(makeTempRoot('ic-adhoc-img-'))
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  const db = openCoreDb({ dataDir, workspaceDir })
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const projectId = db.getAdhocProject().id
  const todo = db.createTodo({ title: '交付', projectId, agentId: 'agent-builder', kind: 'content' })
  const baseDir = todo.deliverable.workspaceDir
  const png = makeValidPng1x1(42)
  writeFileSync(join(workspaceDir, '图.png'), makeValidPng1x1())
  writeFileSync(join(baseDir, '图.png'), png)
  symlinkSync(join(workspaceDir, '图.png'), join(baseDir, '外链.png'))
  symlinkSync(join(baseDir, '图.png'), join(baseDir, '内链.png'))
  const options = { db, dataDir, workspaceDir, projectId, baseDir, scope: 'todo' }
  const output = materializeLocalImagesInMarkdown('![截图](./图.png)', options)
  const id = output.match(/\/api\/attachments\/([\w-]+)/)?.[1]
  assert.ok(id, output)
  assert.equal(db.getAttachment(id).sha256, createHash('sha256').update(png).digest('hex'))
  for (const rawPath of ['../../图.png', '外链.png', '内链.png']) {
    const markdown = '![拒绝](' + rawPath + ')'
    assert.equal(materializeLocalImagesInMarkdown(markdown, options), markdown)
    assert.throws(() => resolveSafeLocalFile({ ...options, rawPath, base: baseDir }), { status: 403 })
  }
})

const freePort = () => new Promise((resolve, reject) => {
  const s = createNetServer()
  s.once('error', reject)
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address()
    s.close(() => resolve(port))
  })
})

test('local-file-kinds classifies extensions, splits file:// URIs with spaces/lines, normalizes kernel LAN URLs, and parses CSV', () => {
  assert.equal(classifyLocalFile('/Users/alice/shot.png').kind, 'image')
  assert.equal(classifyLocalFile('/Users/alice/report.md').kind, 'markdown')
  assert.equal(classifyLocalFile('/Users/alice/data.csv').kind, 'csv')
  assert.equal(classifyLocalFile('/Users/alice/demo.html').kind, 'html')
  assert.equal(classifyLocalFile('/Users/alice/doc.pdf').kind, 'pdf')
  assert.equal(classifyLocalFile('/Users/alice/clip.mp4').kind, 'video')
  assert.equal(classifyLocalFile('/Users/alice/src/app.mjs').kind, 'text')
  assert.equal(classifyLocalFile('/Users/alice/README').kind, 'text')
  assert.equal(classifyLocalFile('/Users/alice/deck.docx').kind, 'binary')

  assert.equal(isHostLocalRef('/Users/alice/a.png'), true)
  assert.equal(isHostLocalRef('file:///Users/alice/a.md'), true)
  assert.equal(isHostLocalRef('~/docs/a.md'), true)
  assert.equal(isHostLocalRef('/api/attachments/att-1234'), false)
  assert.equal(isHostLocalRef('/web/logo.svg'), false)

  const sp = splitLocalRef('file:///Users/alice/2026%20%E5%B9%B4/report.md#L12-L24')
  assert.deepEqual(sp, { path: '/Users/alice/2026 年/report.md', lineStart: 12, lineEnd: 24 })
  assert.deepEqual(splitLocalRef('/Users/alice/app.mjs:42:7'), { path: '/Users/alice/app.mjs', lineStart: 42, lineEnd: 42 })
  assert.equal(splitLocalRef('file://evil.example/etc/passwd'), null)

  assert.equal(normalizeKernelApiUrl('http://127.0.0.1:47100/api/attachments/att-abcd'), '/api/attachments/att-abcd')
  assert.equal(normalizeKernelApiUrl('http://192.168.0.151:47100/api/local-file?path=%2Ftmp%2Fa.png'), '/api/local-file?path=%2Ftmp%2Fa.png')
  assert.equal(normalizeKernelApiUrl('http://100.64.0.34:47100/api/documents/doc-1'), '/api/documents/doc-1')
  assert.equal(normalizeKernelApiUrl('https://cdn.example.com/api/attachments/att-abcd'), 'https://cdn.example.com/api/attachments/att-abcd')

  // Tailscale RFC 6598 CGNAT range allowed in LAN mode
  assert.equal(isAllowedHost('100.88.0.5:47100', { allowLan: true }), true)
  assert.equal(isAllowedOrigin('http://100.88.0.5:47100', '100.88.0.5:47100', { allowLan: true }), true)
  assert.equal(isAllowedHost('203.0.113.9:47100', { allowLan: true }), false)

  const csv = parseDelimitedPreview('name,note\n"Alice","hi, ""world"""\nBob,ok\n')
  assert.deepEqual(csv.headers, ['name', 'note'])
  assert.deepEqual(csv.rows, [['Alice', 'hi, "world"'], ['Bob', 'ok']])
})

test('markdown resolveImageSrc & resolveLinkTarget route host local files and spaces to same-origin /api/local-file', () => {
  const img = resolveImageSrc('/Users/alice/shots/demo.png')
  assert.equal(img.ok, true)
  assert.equal(img.kind, 'local-file')
  assert.equal(img.src, '/api/local-file?path=%2FUsers%2Falice%2Fshots%2Fdemo.png')

  const fileImg = resolveImageSrc('file:///Users/alice/my%20shot.png')
  assert.equal(fileImg.ok, true)
  assert.equal(fileImg.src, '/api/local-file?path=%2FUsers%2Falice%2Fmy+shot.png')
  assert.equal(resolveImageSrc('file://evil.com/a.png').ok, false)

  const lanAtt = resolveImageSrc('http://192.168.0.151:47100/api/attachments/att-123456')
  assert.equal(lanAtt.ok, true)
  assert.equal(lanAtt.src, '/api/attachments/att-123456')
  assert.equal(lanAtt.external, false)

  const relBase = resolveImageSrc('../figs/chart.png', { baseDir: '/Users/alice/proj/docs/sub' })
  assert.equal(relBase.ok, true)
  assert.match(relBase.src, /^\/api\/local-file\?/)

  const repoRel = resolveImageSrc('../figs/chart.png', { projectId: 'p1', repoBaseDir: 'docs/sub' })
  assert.equal(repoRel.ok, true)
  assert.equal(repoRel.src, '/api/repo-asset?projectId=p1&path=docs%2Ffigs%2Fchart.png')
  assert.equal(resolveImageSrc('../../../etc/passwd.png', { projectId: 'p1', repoBaseDir: 'docs' }).ok, false)

  const toks = parseInlineTokens('[汇报](/Users/alice/2026 年/11 月/汇报.docx)')
  assert.equal(toks[0].type, 'link')
  assert.equal(toks[0].href, '/Users/alice/2026 年/11 月/汇报.docx')
  const resolvedLink = resolveLinkTarget(toks[0].href)
  assert.equal(resolvedLink.kind, 'local-file')
  assert.equal(resolvedLink.fileKind, 'binary')

  const fileLink = resolveLinkTarget('file:///Users/alice/proj/README.md#L5-L12')
  assert.equal(fileLink.kind, 'local-file')
  assert.equal(fileLink.fileKind, 'markdown')
  assert.equal(fileLink.lineStart, 5)
  assert.equal(fileLink.lineEnd, 12)
  assert.equal(resolveLinkTarget('javascript:alert(1)').kind, 'blocked')
})

test('local file security guard blocks credentials, database files, outside roots, and symlink escapes; parses byte ranges', () => {
  const root = makeTempRoot('ic-lf-sec-')
  const fakeHome = join(root, 'home')
  const allowedDir = join(fakeHome, 'projects', 'demo')
  const outsideDir = join(root, 'outside')
  const dataDir = join(fakeHome, '.infinite-code', 'data')
  mkdirSync(allowedDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  mkdirSync(join(fakeHome, '.ssh'), { recursive: true })
  mkdirSync(join(fakeHome, '.claude'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })

  try {
    const okFile = join(allowedDir, 'report.md')
    const envFile = join(allowedDir, '.env')
    const envExample = join(allowedDir, '.env.example')
    const keyFile = join(fakeHome, '.ssh', 'id_ed25519')
    const claudeCred = join(fakeHome, '.claude', '.credentials.json')
    const dbFile = join(dataDir, 'infinite-code.sqlite')
    const secretOutside = join(outsideDir, 'note.txt')
    const symOutside = join(allowedDir, 'escape.txt')
    const symEnv = join(allowedDir, 'alias.txt')

    for (const [p, body] of [
      [okFile, '# Hello'],
      [envFile, 'SECRET=1'],
      [envExample, 'PORT=47100'],
      [keyFile, 'KEY'],
      [claudeCred, '{}'],
      [dbFile, 'sqlite'],
      [secretOutside, 'outside'],
    ]) writeFileSync(p, body)
    symlinkSync(secretOutside, symOutside)
    symlinkSync(envFile, symEnv)

    // Match resolveAllowedReadRoots: only the native lookup expands Windows 8.3 aliases.
    const allowedRoots = [realpathSync.native(allowedDir)]
    const opts = { homeDir: fakeHome, dataDir, allowedRoots }

    const entry = resolveSafeLocalFile({ rawPath: okFile, ...opts })
    try { assert.equal(entry.realPath, realpathSync.native(okFile)) } finally { closeSync(entry.fd) }
    assert.equal(isSensitiveLocalPath(envExample, { homeDir: fakeHome, dataDir }), false)
    for (const blocked of [envFile, keyFile, claudeCred, dbFile, symOutside, symEnv, secretOutside]) {
      assert.throws(() => resolveSafeLocalFile({ rawPath: blocked, ...opts }), err => err.status === 403)
    }
    assert.throws(() => resolveSafeLocalFile({ rawPath: join(allowedDir, 'gone.png'), ...opts }), err => err.status === 404 && err.reason === 'not_found')
    const alias = join(root, 'alias')
    symlinkSync(allowedDir, alias, process.platform === 'win32' ? 'junction' : 'dir')
    assert.throws(() => resolveSafeLocalFile({ rawPath: join(alias, 'gone.png'), ...opts }), { status: 404, reason: 'not_found' })
    assert.throws(() => resolveSafeLocalFile({ rawPath: join(outsideDir, 'gone.png'), ...opts }), { status: 403, reason: 'outside_root' })

    assert.deepEqual(parseByteRange('bytes=0-3', 10), { start: 0, end: 3 })
    assert.deepEqual(parseByteRange('bytes=6-', 10), { start: 6, end: 9 })
    assert.deepEqual(parseByteRange('bytes=-4', 10), { start: 6, end: 9 })
    assert.equal(parseByteRange('bytes=10-12', 10), 'unsatisfiable')
    assert.equal(parseByteRange('bytes=0-1, 4-5', 10), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('local file proxy allows delivery workspaces without exposing their siblings, data, or credentials', () => {
  const fixture = realpathSync.native(makeTempRoot('ic-lf-workspaces-'))
  const root = join(fixture, 'kernel')
  const dataDir = join(root, 'data')
  const home = join(fixture, 'custom-home')
  const previousHome = process.env.INFINITE_CODE_HOME
  try {
    process.env.INFINITE_CODE_HOME = home
    const workspaces = [join(root, 'workspace'), join(root, 'chief-workspace'), join(home, 'workspace')]
    const privateDir = join(root, 'private')
    for (const dir of [...workspaces, privateDir, dataDir, home]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'x.html'), '<h1>Preview</h1>')
    }

    // tmpdir() is itself allowed. Exclude ancestors of the fixture so they cannot mask a missing root.
    const allowedRoots = resolveAllowedReadRoots({ dataDir, homeDir: fixture }).filter(p => !fixture.startsWith(p + sep))
    const open = rawPath => resolveSafeLocalFile({ rawPath, dataDir, homeDir: fixture, allowedRoots })
    for (const dir of workspaces) {
      const path = join(dir, 'x.html')
      const entry = open(path)
      closeSync(entry.fd)
      assert.equal(entry.realPath, path)
    }
    for (const dir of [privateDir, dataDir, home]) {
      assert.throws(() => open(join(dir, 'x.html')), { status: 403, reason: 'outside_root' })
    }
    for (const name of ['.env', 'id_ed25519']) {
      const path = join(root, 'workspace', name)
      writeFileSync(path, 'blocked')
      assert.throws(() => open(path), { status: 403, reason: 'sensitive' })
    }

    // The environment-derived workspace cannot grant an ancestor of a custom dataDir either.
    const nestedData = join(home, 'workspace', 'data')
    mkdirSync(nestedData)
    assert.ok(!resolveAllowedReadRoots({ dataDir: nestedData }).includes(join(home, 'workspace')))

    // A distinct kernel home inside the data parent cannot introduce a nested read root.
    process.env.INFINITE_CODE_HOME = join(root, 'custom-home')
    const nestedWorkspace = join(process.env.INFINITE_CODE_HOME, 'workspace')
    mkdirSync(nestedWorkspace, { recursive: true })
    assert.ok(!resolveAllowedReadRoots({ dataDir }).includes(nestedWorkspace))
  } finally {
    if (previousHome === undefined) delete process.env.INFINITE_CODE_HOME
    else process.env.INFINITE_CODE_HOME = previousHome
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('missing inferred directories are skipped without authorizing the parent', t => {
  const base = realpathSync.native(makeTempRoot('ic-lf-missing-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dataDir = join(base, 'data')
  mkdirSync(dataDir)
  mkdirSync(join(base, 'workspace'))
  const roots = resolveAllowedReadRoots({ dataDir })
  assert.ok(roots.includes(join(base, 'workspace')))
  assert.ok(!roots.includes(base))
})

test('GET /api/local-file confines inferred delivery roots without an explicit workspaceDir', async t => {
  const root = realpathSync(makeTempRoot('ic-lf-inferred-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // Hide only the ambient temporary roots. All fixture paths and symlinks use native realpath.
  const tempRoots = new Set([tmpdir(), '/tmp', '/private/tmp'].map(p => resolve(p)))
  const native = realpathSync.native
  const lookups = t.mock.method(realpathSync, 'native', p => tempRoots.has(p) ? '' : native(p))

  const base = join(root, 'kernel')
  const users = join(base, 'users')
  const homeDir = join(users, 'user')
  const sibling = join(root, 'other')
  const dataDir = join(base, 'data')
  const privateDir = join(base, 'private')
  const dataSub = join(dataDir, 'sub')
  const workspace = join(base, 'workspace')
  const chief = join(base, 'chief-workspace')
  for (const dir of [root, base, users, homeDir, dataDir, sibling, privateDir, dataSub]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'x.html'), 'private')
  }

  const options = {
    homeDir,
    sendJson: (res, status, body) => res.writeHead(status).end(JSON.stringify(body)),
  }
  const server = createServer((req, res) => serveLocalFileRequest(req, res, new URL(req.url, 'http://localhost'), options))
  await new Promise((ready, reject) => server.once('error', reject).listen(0, '127.0.0.1', ready))
  t.after(() => new Promise(done => server.close(done)))
  const get = path => fetch(`http://127.0.0.1:${server.address().port}/api/local-file?path=${encodeURIComponent(path)}`)
  const denied = async (path, reason = 'outside_root') => {
    const res = await get(path)
    assert.equal(res.status, 403, path)
    assert.equal((await res.json()).reason, reason)
  }
  const previousHome = process.env.INFINITE_CODE_HOME
  t.after(() => {
    if (previousHome === undefined) delete process.env.INFINITE_CODE_HOME
    else process.env.INFINITE_CODE_HOME = previousHome
  })
  delete process.env.INFINITE_CODE_HOME

  await t.test('real workspace needs the matching dataDir and still blocks sensitive files', async t => {
    mkdirSync(workspace)
    t.after(() => rmSync(workspace, { recursive: true, force: true }))
    const path = join(workspace, 'x.html')
    writeFileSync(path, '<h1>Preview</h1>')
    await denied(path)
    options.dataDir = dataDir
    const res = await get(path)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.match(res.headers.get('content-disposition'), /^inline;/)
    assert.equal(await res.text(), '<h1>Preview</h1>')
    writeFileSync(join(workspace, '.env'), 'blocked')
    await denied(join(workspace, '.env'), 'sensitive')
  })

  for (const [name, link, target] of [
    ['workspace -> private sibling', workspace, privateDir],
    ['chief-workspace -> dataDir/sub', chief, dataSub],
    ['workspace -> dataDir', workspace, dataDir],
    ['chief-workspace -> homeDir', chief, homeDir],
    ['chief-workspace -> ancestor of homeDir', chief, users],
    ['workspace -> parent of kernel', workspace, root],
    ['workspace -> kernel', workspace, base],
    ['workspace -> sibling of kernel', workspace, sibling],
  ]) {
    await t.test(name, async t => {
      options.dataDir = dataDir
      symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
      t.after(() => unlinkSync(link))
      lookups.mock.resetCalls()
      await denied(join(target, 'x.html'))
      assert.ok(!lookups.mock.calls.some(call => call.arguments[0] === link), 'must reject the link before realpath')
    })
  }

  await t.test('workspace replaced between lstat and realpath cannot redirect to a nested directory', async t => {
    options.dataDir = dataDir
    const nested = join(privateDir, 'workspace')
    mkdirSync(workspace)
    writeFileSync(join(workspace, 'x.html'), 'private')
    const lookup = realpathSync.native
    let replaced = false
    t.mock.method(realpathSync, 'native', p => {
      if (p === workspace && !replaced) {
        renameSync(workspace, nested)
        symlinkSync(nested, workspace, process.platform === 'win32' ? 'junction' : 'dir')
        replaced = true
      }
      return lookup(p)
    })
    t.after(() => unlinkSync(workspace))
    await denied(join(nested, 'x.html'))
    assert.equal(replaced, true)
  })

  await t.test('a delivery root cannot expose INFINITE_CODE_HOME or its data', async t => {
    options.dataDir = dataDir
    process.env.INFINITE_CODE_HOME = workspace
    t.after(() => {
      delete process.env.INFINITE_CODE_HOME
      rmSync(workspace, { recursive: true, force: true })
    })
    mkdirSync(join(workspace, 'data'), { recursive: true })
    const path = join(workspace, 'data', 'x.html')
    writeFileSync(path, 'private')
    await denied(path)
  })

  await t.test('a regular file cannot be an inferred root', async t => {
    options.dataDir = dataDir
    writeFileSync(workspace, 'private')
    t.after(() => unlinkSync(workspace))
    await denied(workspace)
  })

  await t.test('dataDir itself is named workspace', async () => {
    mkdirSync(workspace)
    options.dataDir = workspace
    writeFileSync(join(workspace, 'x.html'), 'private')
    await denied(join(workspace, 'x.html'))
  })
})

test('HTTP /api/local-file supports images, nested Markdown baseDir, sandboxed HTML/SVG, 206 Range, remote allowedHosts, and write-time image materialization', async () => {
  const root = makeTempRoot('ic-lf-http-')
  const dataDir = join(root, 'data')
  const wsDir = join(root, 'workspace')
  const docsDir = join(wsDir, 'reports')
  const subDir = join(docsDir, 'assets')
  mkdirSync(subDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })

  const pngBytes = makeValidPng1x1()
  const pngPath = join(subDir, '图表 1.png')
  const tempShotPath = join(wsDir, 'ephemeral-shot.png')
  const svgPath = join(subDir, 'badge.svg')
  const htmlPath = join(docsDir, 'preview.html')
  const mdPath = join(docsDir, 'summary.md')
  const mp4Path = join(docsDir, 'clip.mp4')
  const mp4Bytes = Buffer.from('0123456789abcdefghij')
  const envPath = join(wsDir, '.env.local')

  writeFileSync(pngPath, pngBytes)
  writeFileSync(tempShotPath, pngBytes)
  writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>')
  writeFileSync(htmlPath, '<!doctype html><html><body><script>alert(1)</script><h1>Safe</h1></body></html>')
  writeFileSync(mdPath, '# Summary\n\n![chart](./assets/图表 1.png)\n')
  writeFileSync(mp4Path, mp4Bytes)
  writeFileSync(envPath, 'TOKEN=nope')

  const db = openCoreDb({ dataDir })
  const core = createOrchestrator({ db, dataDir, workspaceDir: wsDir })
  const port = await freePort()
  const srv = createStandaloneServer({
    core,
    host: '127.0.0.1',
    port,
    allowLan: true,
    allowedHosts: ['ic.example.com'],
  })
  await new Promise(resolve => srv.server.listen(port, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${port}`

  try {
    // Direct local image with spaces + CJK + ETag 304 + download header, simulating real remote tunnel / Tailscale Host headers
    const rawGet = (pathAndQuery, headers = {}) => new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, path: pathAndQuery, method: 'GET', headers }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
      req.end()
    })
    const imgPathQuery = `/api/local-file?path=${encodeURIComponent(pngPath)}`
    const rImg = await rawGet(imgPathQuery, { Host: 'ic.example.com' })
    assert.equal(rImg.status, 200)
    assert.equal(rImg.headers['content-type'], 'image/png')
    assert.deepEqual(rImg.body, pngBytes)

    // Tailscale / RFC 6598 CGNAT Host accepted under allowLan
    const rTailscale = await rawGet(imgPathQuery, { Host: '100.88.0.34:47100' })
    assert.equal(rTailscale.status, 200)

    const etag = rImg.headers.etag
    assert.ok(etag)
    const r304 = await rawGet(imgPathQuery, { Host: 'ic.example.com', 'If-None-Match': etag })
    assert.equal(r304.status, 304)

    const rDl = await rawGet(`${imgPathQuery}&download=1`, { Host: 'ic.example.com' })
    assert.equal(rDl.status, 200)
    assert.match(String(rDl.headers['content-disposition'] || ''), /^attachment;/)

    // Unlisted remote Host stays strictly rejected (403)
    const rEvil = await rawGet(imgPathQuery, { Host: 'evil.example.net' })
    assert.equal(rEvil.status, 403)

    // SVG and HTML enforce opaque sandbox CSP
    const rSvg = await fetch(`${base}/api/local-file?path=${encodeURIComponent(svgPath)}`)
    assert.equal(rSvg.status, 200)
    assert.match(rSvg.headers.get('content-security-policy') || '', /sandbox;\s*default-src 'none'/)

    const rHtml = await fetch(`${base}/api/local-file?path=${encodeURIComponent(htmlPath)}`)
    assert.equal(rHtml.status, 200)
    assert.equal(rHtml.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.match(rHtml.headers.get('content-disposition') || '', /^inline;/)
    assert.match(rHtml.headers.get('content-security-policy') || '', /sandbox;\s*default-src 'none'/)

    // Markdown metadata + nested relative image resolution via `base`
    const rMeta = await fetch(`${base}/api/local-file?path=${encodeURIComponent(mdPath)}&meta=1`)
    const meta = await rMeta.json()
    assert.equal(rMeta.status, 200)
    assert.equal(meta.kind, 'markdown')
    assert.match(meta.text, /图表 1\.png/)
    const rNested = await fetch(`${base}/api/local-file?path=${encodeURIComponent('./assets/图表 1.png')}&base=${encodeURIComponent(meta.dirPath)}`)
    assert.equal(rNested.status, 200)
    assert.deepEqual(Buffer.from(await rNested.arrayBuffer()), pngBytes)

    // HTTP 206 Range streaming + 416 + HEAD
    const rRange = await fetch(`${base}/api/local-file?path=${encodeURIComponent(mp4Path)}`, { headers: { Range: 'bytes=2-9' } })
    assert.equal(rRange.status, 206)
    assert.equal(rRange.headers.get('content-range'), `bytes 2-9/${mp4Bytes.length}`)
    assert.equal(await rRange.text(), '23456789')
    const r416 = await fetch(`${base}/api/local-file?path=${encodeURIComponent(mp4Path)}`, { headers: { Range: 'bytes=999-' } })
    assert.equal(r416.status, 416)
    const rHead = await fetch(`${base}/api/local-file?path=${encodeURIComponent(mp4Path)}`, { method: 'HEAD' })
    assert.equal(rHead.status, 200)
    assert.equal(rHead.headers.get('content-length'), String(mp4Bytes.length))
    assert.equal((await rHead.arrayBuffer()).byteLength, 0)

    // Sensitive file blocked (403)
    const rEnv = await fetch(`${base}/api/local-file?path=${encodeURIComponent(envPath)}`)
    assert.equal(rEnv.status, 403)

    // Write-time image materialization preserves images after source temp file is deleted, while leaving code blocks untouched
    const rawMd = [
      '## Report',
      `![temp](${tempShotPath})`,
      `[temp link](${pathToFileURL(tempShotPath).href})`,
      '```md',
      `![code-sample](${tempShotPath})`,
      '```',
    ].join('\n')
    const saved = await core.dispatchRpc('save-document', { title: 'Snapshot Test', content: rawMd })
    const docContent = saved.document.content
    const matches = [...docContent.matchAll(/\/api\/attachments\/(att-[A-Za-z0-9_-]+)/g)]
    assert.equal(matches.length, 2, 'both image and image link materialize to permanent attachment IDs')
    assert.equal(matches[0][1], matches[1][1], 'identical bytes deduplicate to one attachment')
    assert.ok(docContent.includes(`![code-sample](${tempShotPath})`), 'fenced code block stays untouched')

    // Delete original temp file — saved report image STILL loads permanently over HTTP (including remote tunnel Host)
    unlinkSync(tempShotPath)
    const rAtt = await rawGet(`/api/attachments/${matches[0][1]}`, { Host: 'ic.example.com' })
    assert.equal(rAtt.status, 200)
    assert.deepEqual(rAtt.body, pngBytes)

    const rAttMeta = await fetch(`${base}/api/attachments/${matches[0][1]}?meta=1`)
    const attMeta = await rAttMeta.json()
    assert.equal(attMeta.ok, true)
    assert.equal(attMeta.kind, 'image')

    // Inline code backtick span also untouched by direct helper call
    const inlineOnly = `Example \`![x](${pngPath})\` stays literal.`
    assert.equal(materializeLocalImagesInMarkdown(inlineOnly, { db, dataDir, workspaceDir: wsDir }), inlineOnly)

    // Review follow-up #8: single-line triple-backtick code span at line start does not open a fence
    const afterInlineTriple = '```inline-code```\n' + `![after](${pngPath})\n`
    const matAfterTriple = materializeLocalImagesInMarkdown(afterInlineTriple, { db, dataDir, workspaceDir: wsDir })
    assert.match(matAfterTriple, /!\[after\]\(\/api\/attachments\/att-/)
    assert.ok(matAfterTriple.startsWith('```inline-code```\n'))

    // Cache reuse still applies once maxImages unique slots are filled
    const dupTwice = `![a](${pngPath})\n![b](${pngPath})\n`
    const matDup = materializeLocalImagesInMarkdown(dupTwice, { db, dataDir, workspaceDir: wsDir, maxImages: 1 })
    assert.equal([...matDup.matchAll(/\/api\/attachments\/att-/g)].length, 2)

    // Review follow-up #1: case-insensitive sensitive dirs on darwin/win32 + symlinked ~/.ssh
    const fakeHome = join(root, 'home')
    const realSshTarget = join(wsDir, 'relocated-ssh')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(realSshTarget, { recursive: true })
    symlinkSync(realSshTarget, join(fakeHome, '.ssh'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(isSensitiveLocalPath(join(realSshTarget, 'config'), { homeDir: fakeHome, dataDir }), true)
    if (process.platform === 'darwin' || process.platform === 'win32') {
      for (const p of [
        '/Private/Etc/passwd',
        '/SYSTEM/Library/foo',
        join(fakeHome, '.SSH', 'config'),
        join(fakeHome, '.AWS', 'credentials'),
        join(dataDir, 'AUTH', 'session.json'),
        join(dataDir, 'INFINITE-CODE.SQLITE-wal'),
        join(dataDir, '..', 'Backups', 'snap.db'),
      ]) {
        assert.equal(isSensitiveLocalPath(p, { homeDir: fakeHome, dataDir }), true, `expected sensitive: ${p}`)
      }
    }

    // Review follow-up #2: FIFO named pipe rejected non-blockingly (400 not_file) instead of hanging event loop
    if (process.platform !== 'win32') {
      const fifoPath = join(wsDir, 'pipe.fifo')
      execFileSync('mkfifo', [fifoPath])
      const rFifo = await rawGet(`/api/local-file?path=${encodeURIComponent(fifoPath)}`)
      assert.equal(rFifo.status, 400)
      assert.equal(JSON.parse(rFifo.body.toString('utf8')).reason, 'not_file')
      const rFifoBase = await rawGet(`/api/local-file?path=${encodeURIComponent('summary.md')}&base=${encodeURIComponent(fifoPath)}`)
      assert.equal(rFifoBase.status, 404)
    }

    // Dangling symlink (direct, intermediate segment, and loop) returns 403 (no 403/404 existence oracle)
    const envAlias = join(wsDir, 'readme-alias.txt')
    symlinkSync(envPath, envAlias)
    assert.equal(isSensitiveLocalPath(envAlias, { homeDir: fakeHome, dataDir }), true)
    const danglingLink = join(wsDir, 'dangling-outside')
    symlinkSync(join(fakeHome, 'ic-definitely-nonexistent-target'), danglingLink)
    const rDangling = await rawGet(`/api/local-file?path=${encodeURIComponent(danglingLink)}`)
    assert.equal(rDangling.status, 403)
    const rDanglingChild = await rawGet(`/api/local-file?path=${encodeURIComponent(`${danglingLink}/child.png`)}`)
    assert.equal(rDanglingChild.status, 403)
    const loopLink = join(wsDir, 'loop-link')
    symlinkSync(loopLink, loopLink)
    const rLoopChild = await rawGet(`/api/local-file?path=${encodeURIComponent(`${loopLink}/child.png`)}`)
    assert.equal(rLoopChild.status, 403)

    // Review follow-up #3: CORP same-origin, Sec-Fetch-Site: cross-site -> 403, script served as text/plain
    const jsPath = join(wsDir, 'module.mjs')
    writeFileSync(jsPath, 'export const secret = 42\n')
    const rJs = await rawGet(`/api/local-file?path=${encodeURIComponent(jsPath)}`)
    assert.equal(rJs.status, 200)
    assert.equal(rJs.headers['content-type'], 'text/plain; charset=utf-8')
    assert.equal(rJs.headers['cross-origin-resource-policy'], 'same-origin')
    const rCrossSite = await rawGet(imgPathQuery, { 'Sec-Fetch-Site': 'cross-site' })
    assert.equal(rCrossSite.status, 403)
    assert.equal(rCrossSite.headers['cross-origin-resource-policy'], 'same-origin')

    // Review follow-up #4: attachment ?download=1 handles non-ASCII ext and blocks Content-Disposition param injection
    const attNonAscii = storeAttachment({ db, dataDir, buffer: pngBytes, originalName: 'photo.图', claimedMime: 'image/png' }).attachment
    const rAttNonAscii = await rawGet(`/api/attachments/${attNonAscii.id}?download=1`)
    assert.equal(rAttNonAscii.status, 200)
    assert.match(String(rAttNonAscii.headers['content-disposition'] || ''), /^attachment;/)
    const attInject = storeAttachment({ db, dataDir, buffer: pngBytes, originalName: 'photo.png"; filename=evil', claimedMime: 'image/png' }).attachment
    const rAttInject = await rawGet(`/api/attachments/${attInject.id}?download=1`)
    assert.equal(rAttInject.status, 200)
    const cdInject = String(rAttInject.headers['content-disposition'] || '')
    assert.doesNotMatch(cdInject, /;\s*filename=evil/i)

    // Review follow-up #5: attachment ?meta=1 reports binary for PDF (matching attachment sandbox header) and text for extensionless text/plain
    const attPdf = storeAttachment({ db, dataDir, buffer: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'), originalName: 'spec.pdf', claimedMime: 'application/pdf' }).attachment
    const rAttPdfMeta = await rawGet(`/api/attachments/${attPdf.id}?meta=1`)
    assert.equal(rAttPdfMeta.status, 200)
    assert.equal(JSON.parse(rAttPdfMeta.body.toString('utf8')).kind, 'binary')
    const attPlain = storeAttachment({ db, dataDir, buffer: Buffer.from('hello plain text\n'), originalName: 'README', claimedMime: 'text/plain' }).attachment
    const rAttPlainMeta = await rawGet(`/api/attachments/${attPlain.id}?meta=1`)
    assert.equal(rAttPlainMeta.status, 200)
    const plainMeta = JSON.parse(rAttPlainMeta.body.toString('utf8'))
    assert.equal(plainMeta.kind, 'text')
    assert.equal(plainMeta.text, 'hello plain text\n')
  } finally {
    await new Promise(resolve => srv.server.close(resolve))
    core.dispose?.()
    db.close?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#70 sensitive dirs: built-in ~/.config entries unchanged; machine-local extras come only from env / local file, default empty', async () => {
  const { isSensitiveLocalPath: isSensitive, localSensitiveDirs } = await import('../src/local-files.mjs')
  const root = makeTempRoot('ic-sensitive-')
  try {
    const home = join(root, 'home')
    mkdirSync(join(home, '.config', 'gh'), { recursive: true })
    // Built-in list is the same as before #70: gh / gcloud blocked, the rest of ~/.config stays readable.
    assert.equal(isSensitive(join(home, '.config', 'gh', 'hosts.yml'), { homeDir: home }), true)
    assert.equal(isSensitive(join(home, '.config', 'gcloud', 'credentials.db'), { homeDir: home }), true)
    assert.equal(isSensitive(join(home, '.config', 'some-app', 'notes.md'), { homeDir: home }), false)
    // No env, no local file: nothing extra.
    const kernelHome = join(root, 'kernel-home')
    assert.deepEqual(localSensitiveDirs({ INFINITE_CODE_HOME: kernelHome }), [])
    // PATH-delimited env and the local file (one per line, comments) are merged and de-duplicated.
    mkdirSync(kernelHome, { recursive: true })
    writeFileSync(join(kernelHome, 'sensitive-dirs'), '# private gateway\n.config/demo-gw\n.config/file-only\n~/.config/demo-gw\n\n/abs/secret  # trailing\n')
    const extras = ['.config/other-gw', '.config/demo-gw', '', '.config/env-only', ''].join(delimiter)
    assert.deepEqual(
      localSensitiveDirs({ INFINITE_CODE_HOME: kernelHome, INFINITE_CODE_EXTRA_SENSITIVE_DIRS: extras }),
      ['.config/other-gw', '.config/demo-gw', '.config/env-only', '.config/file-only', '~/.config/demo-gw', '/abs/secret'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#70 sensitive dirs: INFINITE_CODE_EXTRA_SENSITIVE_DIRS blocks a machine-local directory in a fresh process', () => {
  const root = makeTempRoot('ic-sensitive-')
  try {
    const home = join(root, 'home')
    mkdirSync(join(home, '.config', 'demo-gw'), { recursive: true })
    const probe = `import { isSensitiveLocalPath } from ${JSON.stringify(new URL('../src/local-files.mjs', import.meta.url).href)}
      const h = ${JSON.stringify(home)}
      console.log(JSON.stringify([
        isSensitiveLocalPath(h + '/.config/demo-gw/key.json', { homeDir: h }),
        isSensitiveLocalPath(h + '/.config/other/key.json', { homeDir: h }),
      ]))`
    const run = env => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      encoding: 'utf8', env: { ...process.env, INFINITE_CODE_HOME: join(root, 'kh'), ...env },
    }))
    assert.deepEqual(run({ INFINITE_CODE_EXTRA_SENSITIVE_DIRS: '' }), [false, false], 'default: empty')
    assert.deepEqual(run({ INFINITE_CODE_EXTRA_SENSITIVE_DIRS: '.config/demo-gw' }), [true, false])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
