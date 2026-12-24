// @tier integration @area files
// #359 Published artifacts end to end without a browser: MCP tools over the real bridge, files on disk, the preview
// and download routes of the real server. test/k359-artifacts-render.test.mjs covers what a published page can do.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { dirname, join } from 'node:path'
import { ARTIFACT_LIMITS, createArtifactService } from '../src/core/artifacts.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { setPasswordInDb } from '../src/auth.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createPreviewSigner, previewUrls } from '../src/shared/preview-token.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const CSP = "sandbox allow-scripts allow-forms allow-modals allow-downloads; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; form-action 'none'; base-uri 'self'"

function writeTree(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}
const site = (root, body = 'v1') => writeTree(root, {
  'index.html': `<!doctype html><link rel="stylesheet" href="css/a.css"><p>${body}</p>`,
  'css/a.css': 'p{color:red}', 'data/数据 1.json': '{"ok":true}', 'app.mjs': 'export default 1',
})

function kernel(t) {
  const { root, defer } = tempDir(t, 'ic-k359-')
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  const runtime = createSessionRuntime({
    dataDir, log: quiet, adapter: { createSession() {}, onUpdate() { return () => {} }, async prompt() {} },
  })
  defer(() => runtime.close())
  const events = []
  const engine = createCoreEngine({ dataDir, workspaceDir, runtime, log: quiet, emitEvent: (type, data) => events.push({ type, data }) })
  defer(() => engine.dispose())
  const tools = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
  defer(() => tools.close())
  const listening = tools.listen(0)
  /** One tool call over the HTTP bridge, as the engine of `sessionId` makes it. */
  async function call(sessionId, name, args = {}) {
    await listening
    const res = await fetch(tools.urlFor(tools.issueToken({ sessionId })), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const { result } = await res.json()
    const [{ text }] = result.content
    return result.isError ? { error: text } : JSON.parse(text)
  }
  /** A card with a live build session whose worktree is `<root>/<name>`. */
  function card(name, projectId, topicId = '') {
    const { id } = engine.db.createTodo({ projectId, topicId, title: name, kind: 'code', agentId: 'agent-builder' })
    const worktreePath = join(root, name)
    mkdirSync(worktreePath)
    engine.db.updateTodo(id, { sessionId: `s-${name}`, reviewSessionId: `r-${name}`, worktreePath, phase: 'building' })
    return { id, worktreePath, sid: `s-${name}`, reviewer: `r-${name}` }
  }
  return { root, defer, dataDir, workspaceDir, runtime, engine, db: engine.db, events, call, card }
}

/** Raw request: fetch() would normalize `..` and set the Sec-Fetch headers itself. */
function http(port, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    }).on('error', reject).end()
  })
}

test('#359 发布：版本递增且旧版本不变，来源可追溯，.git 与 node_modules 不收录，ZIP 可由 unzip 校验', async t => {
  const k = kernel(t)
  const project = k.db.createProject({ name: '甲', autoDispatch: false })
  const topic = k.db.createTopic({ title: '话题', projectId: project.id })
  const card = k.card('wt-a', project.id, topic.id)
  site(join(card.worktreePath, 'dist'))
  writeTree(join(card.worktreePath, 'dist'), { '.git/config': 'x', 'node_modules/a/index.js': 'x', 'sub/node_modules/b.js': 'x' })

  const first = await k.call(card.sid, 'publish_artifact', { dir: 'dist', title: '数据看板' })
  assert.match(first.artifactId, /^art-[0-9a-f]{8}$/)
  assert.deepEqual([first.version, first.fileCount], [1, 4])
  assert.match(first.previewUrl, new RegExp(`^/artifact/${first.artifactId}/1\\.\\d{13}\\.[\\w-]{43}$`))
  site(join(card.worktreePath, 'dist'), 'v2')
  const second = await k.call(card.sid, 'publish_artifact', { dir: join(card.worktreePath, 'dist'), title: '数据看板 改', artifact_id: first.artifactId })
  assert.deepEqual([second.artifactId, second.version], [first.artifactId, 2])

  const info = await k.call(card.sid, 'read_artifact', { artifact_id: first.artifactId, version: 1, path: 'index.html' })
  assert.match(info.file.text, /<p>v1<\/p>/, 'version 1 keeps its bytes')
  assert.deepEqual(info.versions, [2, 1])
  assert.deepEqual(info.files.map(f => f.path), ['app.mjs', 'css/a.css', 'data/数据 1.json', 'index.html'])
  assert.deepEqual([info.title, info.current.title], ['数据看板 改', '数据看板'])
  assert.equal(JSON.stringify(info).includes(card.sid), false, 'session ids stay internal')
  const row = k.db.artifacts.getVersion(first.artifactId, 2)
  assert.deepEqual([row.topicId, row.todoId, row.agentId, row.sessionId, row.dir],
    [topic.id, card.id, 'agent-builder', card.sid, `${first.artifactId}/2`])
  assert.deepEqual(k.events.filter(e => e.type === 'core.artifact.published').map(e => e.data.version), [1, 2])
  assert.throws(() => k.db.db.prepare('INSERT INTO artifact_versions SELECT * FROM artifact_versions WHERE version = 1').run(), /UNIQUE/)

  const dir = join(k.dataDir, 'artifacts', first.artifactId)
  assert.deepEqual(readdirSync(dir).sort(), ['1', '2'])
  assert.deepEqual(readdirSync(join(k.dataDir, 'artifacts', '.staging')), [])
  const zip = join(dir, '2', 'archive.zip')
  assert.match(execFileSync('unzip', ['-t', zip], { encoding: 'utf8' }), /No errors detected/)
  const listed = execFileSync('unzip', ['-l', zip], { encoding: 'utf8' })
  for (const name of ['index.html', 'css/a.css', 'app.mjs']) assert.ok(listed.includes(name), listed)
  assert.ok(!/node_modules|\.git/.test(listed), listed)
  assert.equal(execFileSync('unzip', ['-p', zip, 'index.html'], { encoding: 'utf8' }), readFileSync(join(dir, '2/files/index.html'), 'utf8'))
})

test('#359 发布校验：越限、符号链接、缺入口、外链、凭据文件均拒绝，不留下文件或记录', async t => {
  const { root, defer } = tempDir(t, 'ic-k359-limits-')
  const db = openCoreDb({ dataDir: join(root, 'data') })
  defer(() => db.close())
  const service = limits => createArtifactService({ db, dataDir: join(root, 'data'), limits: { ...ARTIFACT_LIMITS, ...limits } })
  assert.deepEqual({ ...ARTIFACT_LIMITS }, { maxFiles: 5000, maxBytes: 100 * 1024 * 1024 })
  let n = 0
  const dirWith = (files, prepare) => {
    const dir = writeTree(join(root, `src-${++n}`), { 'index.html': '<p>ok</p>', ...files })
    prepare?.(dir)
    return dir
  }
  const outside = writeTree(join(root, 'outside'), { 'secret.txt': 'secret' })
  const link = (target, name) => dir => symlinkSync(target, join(dir, name))
  for (const [dir, message, limits] of [
    [dirWith({ 'a.txt': 'a', 'b.txt': 'b' }), /文件数超过上限 2/, { maxFiles: 2 }],
    [dirWith({ 'big.bin': Buffer.alloc(2048) }), /总大小超过上限/, { maxBytes: 2048 }],
    [dirWith({}, link(join(outside, 'secret.txt'), 'a.txt')), /不支持符号链接：a\.txt/],
    [dirWith({}, link(outside, 'linked')), /不支持符号链接：linked/],
    [dirWith({}, link('index.html', 'inside.html')), /不支持符号链接/],
    [writeTree(join(root, 'no-entry'), { 'sub/index.html': 'x' }), /目录根下必须有 index\.html/],
    [dirWith({ '.env': 'TOKEN=1' }), /疑似凭据文件/],
    [dirWith({ 'about.html': '<script src="https://cdn.example/x.js"></script>' }), /产物须自包含，不支持 CDN 外链.*about\.html.*cdn\.example/],
    [dirWith({ 'a.css': '@import "//cdn.example/x.css";' }), /不支持 CDN 外链/],
    [dirWith({ 'index.html': '<script src="/assets/x.js"></script>' }), /以 \/ 开头的资源路径/],
    [join(root, 'data'), /内核数据/],
  ]) {
    await assert.rejects(service(limits).publish({ sourceDir: dir, title: 't' }), err => {
      assert.match(err.message, message)
      assert.deepEqual([err.code, err.status], ['ARTIFACT_INVALID', 400])
      return true
    })
  }
  await assert.rejects(service().publish({ sourceDir: dirWith({}), title: 't', signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(db.artifacts.list().total, 0)
  const store = join(root, 'data', 'artifacts')
  assert.deepEqual(readdirSync(store), ['.staging'])
  assert.deepEqual(readdirSync(join(store, '.staging')), [])

  // Exactly at the limits is fine. Parallel publishes queue up instead of racing for a version number.
  const at = service({ maxFiles: 2, maxBytes: 9 + 5 })
  const { id } = await at.publish({ sourceDir: dirWith({ 'a.txt': '12345' }), title: 't' })
  const more = await Promise.all([1, 2, 3].map(() => at.publish({ sourceDir: dirWith({}), title: 't', artifactId: id })))
  assert.deepEqual(more.map(a => a.version.version), [2, 3, 4])

  // A directory the database does not know (restored backup) is skipped, never overwritten.
  writeTree(join(store, id, '7'), { 'files/index.html': 'kept' })
  assert.equal((await at.publish({ sourceDir: dirWith({}), title: 't', artifactId: id })).version.version, 8)
  assert.equal(readFileSync(join(store, id, '7/files/index.html'), 'utf8'), 'kept')

  // Leftovers of a crashed publish go after an hour, a running one stays.
  for (const name of ['old', 'new']) mkdirSync(join(store, '.staging', name))
  const past = new Date(Date.now() - 2 * 60 * 60 * 1000)
  utimesSync(join(store, '.staging', 'old'), past, past)
  await at.publish({ sourceDir: dirWith({}), title: 't', artifactId: id })
  assert.deepEqual(readdirSync(join(store, '.staging')), ['new'])

  // The row and the files appear together: a failed rename rolls the row back.
  const before = db.artifacts.versions(id).length
  assert.throws(() => db.artifacts.addVersion({
    artifactId: id, title: 'x', files: [], totalBytes: 0, archiveBytes: 0, at: 1, versionFloor: () => 0, place() { throw new Error('disk full') },
  }), /disk full/)
  assert.equal(db.artifacts.versions(id).length, before)
})

test('#359 权限：只能发布本会话工作目录内的目录，跨卡、跨项目、跨话题不可更新也不可见', async t => {
  const k = kernel(t)
  const [a, b] = ['甲', '乙'].map(name => k.db.createProject({ name, autoDispatch: false }))
  const chiefSid = k.runtime.createSession({ role: 'chief' }).id
  const topic = k.db.createTopic({ title: '总管', projectId: a.id })
  k.db.updateTopic(topic.id, { sessionId: chiefSid })
  const [a1, a2, b1] = [k.card('a1', a.id, topic.id), k.card('a2', a.id, topic.id), k.card('b1', b.id)]
  for (const c of [a1, a2, b1]) site(join(c.worktreePath, 'dist'))
  symlinkSync(join(a2.worktreePath, 'dist'), join(a1.worktreePath, 'link'))
  const publish = (sid, dir, args) => k.call(sid, 'publish_artifact', { dir, title: 't', ...args })

  for (const dir of ['../a2/dist', join(a2.worktreePath, 'dist'), '/', 'link', 'dist/../../a2/dist', 'missing', '']) {
    assert.match((await publish(a1.sid, dir)).error, /只能发布会话工作目录内|含符号链接|目录不存在|需要 dir/, dir)
  }
  const mine = await publish(a1.sid, 'dist')
  const theirs = await publish(b1.sid, 'dist')
  assert.match((await publish(a2.sid, 'dist', { artifact_id: mine.artifactId })).error, /只能为本卡或本话题的产物发布新版本/)
  assert.match((await publish(a2.sid, 'dist', { artifact_id: theirs.artifactId })).error, /Artifact not found/)

  // Same project: readable. Another project: exactly the answer for an id that does not exist.
  assert.equal((await k.call(a2.sid, 'read_artifact', { artifact_id: mine.artifactId })).current.version, 1)
  const hidden = await k.call(a1.sid, 'read_artifact', { artifact_id: theirs.artifactId })
  const missing = await k.call(a1.sid, 'read_artifact', { artifact_id: 'art-00000000' })
  assert.equal(hidden.error.replace(theirs.artifactId, 'ID'), missing.error.replace('art-00000000', 'ID'))
  const ids = async (sid, args) => (await k.call(sid, 'list_artifacts', args)).artifacts.map(x => x.id).sort()
  assert.deepEqual(await ids(a1.sid), [mine.artifactId])
  assert.deepEqual(await ids(a1.sid, { project_id: b.id }), [])
  assert.deepEqual(await ids(chiefSid), [mine.artifactId, theirs.artifactId].sort())

  // Reviewers read, but do not publish. Unknown sessions do neither.
  assert.deepEqual(await ids(a1.reviewer), [mine.artifactId])
  assert.match((await publish(a1.reviewer, 'dist')).error, /权限不足/)
  assert.match((await publish('ghost', 'dist')).error, /权限不足/)
  assert.deepEqual(await ids('ghost'), [])

  // Topic executors work in their own topic folder and see only that topic.
  const executor = title => {
    const { id } = k.db.createTopic({ title, projectId: '' })
    const sid = k.runtime.createSession({ role: 'executor', agentId: 'agent-builder', projectId: '' }).id
    k.db.startExecutorTurn(id, 'agent-builder', sid)
    site(join(k.workspaceDir, 'adhoc', id, 'page'))
    return { id, sid }
  }
  const [e1, e2] = [executor('执行一'), executor('执行二')]
  const page = await publish(e1.sid, 'page')
  assert.equal(page.version, 1)
  assert.equal((await publish(e1.sid, 'page', { artifact_id: page.artifactId })).version, 2)
  assert.match((await publish(e1.sid, `../${e2.id}/page`)).error, /只能发布会话工作目录内/)
  assert.match((await publish(e2.sid, 'page', { artifact_id: page.artifactId })).error, /Artifact not found/)
  assert.deepEqual([await ids(e1.sid), await ids(e2.sid)], [[page.artifactId], []])
  k.db.updateTopic(e1.id, { projectId: a.id })
  assert.deepEqual(await ids(chiefSid, { project_id: a.id }), [mine.artifactId, page.artifactId].sort(), 'the project of the topic counts as the owner')
  assert.match((await k.call(e1.sid, 'create_todo', { project_id: a.id, title: 'x' })).error, /执行会话仅可写入本话题产物/)
})

test('#359 预览与下载路由：响应头逐字一致，无效令牌统一 404，/api 拒绝跨站并受登录保护', async t => {
  const k = kernel(t)
  const project = k.db.createProject({ name: '甲', autoDispatch: false })
  const card = k.card('wt', project.id)
  site(join(card.worktreePath, 'dist'))
  writeTree(join(card.worktreePath, 'dist'), { 'docs/index.html': '<p>docs</p>', '.hidden': 'x' })
  const { artifactId, previewUrl } = await k.call(card.sid, 'publish_artifact', { dir: 'dist', title: '看板 <b>"1"</b>' })
  const web = createStandaloneServer({ core: k.engine, runtime: k.runtime, log: quiet })
  k.defer(() => web.close())
  const { port } = await web.listen(0)
  const get = (path, options) => http(port, path, options)
  const token = previewUrl.split('/').at(-1)
  const frame = previewUrls(artifactId, token).frameUrl

  const page = await get(frame)
  assert.deepEqual([page.status, page.headers['content-type']], [200, 'text/html; charset=utf-8'])
  assert.equal(page.headers['content-security-policy'], CSP)
  assert.equal(page.headers['referrer-policy'], 'no-referrer')
  assert.equal(page.headers['x-content-type-options'], 'nosniff')
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.equal(page.headers['set-cookie'], undefined)
  for (const [path, type] of [
    ['css/a.css', 'text/css; charset=utf-8'], ['app.mjs', 'text/javascript; charset=utf-8'],
    ['data/%E6%95%B0%E6%8D%AE%201.json', 'application/json; charset=utf-8'], ['docs/', 'text/html; charset=utf-8'],
  ]) {
    const res = await get(frame + path)
    assert.deepEqual([res.status, res.headers['content-type'], res.headers['content-security-policy']], [200, type, CSP], path)
  }
  assert.equal((await get(`${frame}docs`)).headers.location, `${frame}docs/`)
  assert.equal((await get(frame.slice(0, -1))).headers.location, frame)
  assert.equal((await get(frame, { method: 'HEAD' })).body.length, 0)
  assert.equal((await get(frame, { method: 'POST' })).status, 405)
  assert.equal((await get(frame, { headers: { 'sec-fetch-dest': 'document' } })).headers.location, previewUrl, 'a page opened directly goes to the shell')

  assert.equal((await get(`${frame}%zz`)).status, 400)

  const [version, expiry, mac] = token.split('.')
  const expired = createPreviewSigner({ dataDir: k.dataDir, now: () => Date.now() - 2 * 60 * 60 * 1000 }).sign(artifactId, 1).token
  const wrongVersion = createPreviewSigner({ dataDir: k.dataDir }).sign(artifactId, 2).token
  const bad = await Promise.all([
    `/preview/${artifactId}/${version}.${expiry}.${mac.slice(1)}A/`, `/preview/${artifactId}/2.${expiry}.${mac}/`,
    `/preview/${artifactId}/${expired}/`, `/preview/${artifactId}/${wrongVersion}/`, `/preview/art-ffffffff/${token}/`,
    `/preview/${artifactId}/`, '/preview/', '/preview/..%2f..%2fetc/x/', `${frame}missing.js`,
    `${frame}../archive.zip`, `${frame}..%2farchive.zip`, `${frame}%2e%2e/archive.zip`, `${frame}css/%2e%2e%2f..%2farchive.zip`,
    `${frame}..%5carchive.zip`, `${frame}%00`, `/artifact/${artifactId}/${expired}`, `/artifact/${artifactId}/${token}/x`,
  ].map(async path => [path, await get(path)]))
  for (const [path, res] of bad) {
    assert.equal(res.status, 404, path)
    assert.equal(res.body.toString(), bad[0][1].body.toString(), path)
  }

  const shell = await get(previewUrl)
  const html = shell.body.toString()
  assert.equal(shell.status, 200)
  assert.match(shell.headers['content-security-policy'], /(^|; )frame-src 'self'(;|$)/)
  assert.ok(html.includes(`<iframe sandbox="allow-scripts allow-forms allow-modals allow-downloads" referrerpolicy="no-referrer" src="${frame}"`), html)
  assert.ok(!html.includes('<b>') && !html.includes('<script'), 'the title is escaped')
  assert.equal((await get('/')).headers['content-security-policy'], "frame-src 'self'")

  const listed = JSON.parse((await get(`/api/artifacts?projectId=${project.id}`)).body)
  assert.deepEqual([listed.total, listed.artifacts[0].id, listed.artifacts[0].versions.length], [1, artifactId, 1])
  assert.equal(JSON.parse((await get('/api/artifacts?projectId=other')).body).total, 0)
  const versionUrl = `/api/artifacts/${artifactId}/versions/1`
  const minted = JSON.parse((await get(`${versionUrl}/preview`, { method: 'POST' })).body)
  assert.equal((await get(minted.frameUrl)).status, 200)
  assert.ok(minted.expiresAt > Date.now() + 59 * 60 * 1000)
  const zip = await get(`${versionUrl}/archive`)
  assert.deepEqual([zip.status, zip.headers['content-type']], [200, 'application/zip'])
  assert.match(zip.headers['content-disposition'], /^attachment; .*filename\*=UTF-8''/)
  assert.deepEqual(zip.body, readFileSync(join(k.dataDir, 'artifacts', artifactId, '1', 'archive.zip')))
  for (const path of [`/api/artifacts/${artifactId}/versions/2/archive`, '/api/artifacts/art-ffffffff/versions/1/archive', '/api/artifacts/..%2f/versions/1/archive']) {
    const res = await get(path)
    assert.deepEqual([res.status, JSON.parse(res.body).code], [404, 'ARTIFACT_NOT_FOUND'], path)
  }

  // Cross-site requests without an Origin header (images, no-cors GET) are refused on every /api path.
  for (const path of ['/api/artifacts', `${versionUrl}/archive`, '/api/system/info', '/%61pi/artifacts']) {
    const res = await get(path, { headers: { 'sec-fetch-site': 'cross-site' } })
    assert.deepEqual([res.status, JSON.parse(res.body).code], [403, 'HTTP_ORIGIN_FORBIDDEN'], path)
  }
  for (const value of ['same-origin', 'same-site', 'none']) {
    assert.equal((await get('/api/artifacts', { headers: { 'sec-fetch-site': value } })).status, 200, value)
  }

  // With login on, the API needs a session. A signed link keeps working: it is the credential.
  await setPasswordInDb(k.db, { username: 'admin', password: 'k359-unit-Pass', enable: true })
  for (const [path, method] of [['/api/artifacts', 'GET'], [`${versionUrl}/preview`, 'POST'], [`${versionUrl}/archive`, 'GET']]) {
    assert.equal((await get(path, { method })).status, 401, path)
  }
  assert.equal((await get(frame)).status, 200)
})

test('#359 删除任务卡或项目只解绑产物，文件与预览保留', async t => {
  const k = kernel(t)
  const project = k.db.createProject({ name: '甲', autoDispatch: false })
  const card = k.card('wt', project.id)
  site(join(card.worktreePath, 'dist'))
  const { artifactId } = await k.call(card.sid, 'publish_artifact', { dir: 'dist', title: 't' })
  k.db.updateTodo(card.id, { worktreePath: '', phase: 'done' })
  const report = k.db.deleteTodoCascade(card.id)
  assert.deepEqual([report.detached.artifacts, report.detached.artifact_versions], [1, 1])
  k.db.deleteProjectCascade(project.id)
  const artifact = k.db.artifacts.get(artifactId)
  assert.deepEqual([artifact.projectId, artifact.todoId, k.db.artifacts.getVersion(artifactId, 1).todoId], ['', '', ''])
  assert.ok(existsSync(join(k.dataDir, 'artifacts', artifactId, '1/files/index.html')))
  rmSync(join(k.dataDir, 'artifacts', artifactId), { recursive: true })
  assert.equal(await createArtifactService({ db: k.db, dataDir: k.dataDir }).archiveFile(artifactId, 1), null, 'files removed by hand are reported, not a crash')
})
