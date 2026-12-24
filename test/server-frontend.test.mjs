// @tier integration @area server runtime
// Integration tests for standalone server (src/server.mjs) and prebuilt React 19 workbench (web/dist/).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { ERROR_CODES } from '../src/shared/errors.mjs'
import { VERSION } from '../src/shared/version.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO_ROOT = new URL('../', import.meta.url)
const quietLog = () => ({ info() {}, warn() {}, error() {} })
const makeTempDir = prefix => makeTempRoot(prefix)

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, method, path, headers },
      res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }))
      },
    )
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

function makeFakeAdapter() {
  const listeners = new Set()
  let release = null
  return {
    id: 'fake',
    agentInfo: { name: 'fake-harness', version: '1.0.0' },
    models: [{ id: 'fake-model', provider: 'fake' }],
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(sessionId, event) { for (const fn of listeners) fn({ ...event, sessionId }) },
    async createSession({ sessionId }) { return { sessionId, models: this.models } },
    async prompt(sessionId, text) {
      this.emit(sessionId, { type: 'text.delta', text: `ack:${text}` })
      await new Promise(resolve => { release = resolve })
      return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } }
    },
    release() { const r = release; release = null; r?.() },
    async cancel() { this.release() },
    async dispose() {},
  }
}

test('Part 2 build artifacts exist, zero root runtime dependencies, and zero legacy-platform coupling', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', REPO_ROOT), 'utf8'))
  assert.equal(pkg.dependencies, undefined, 'root package.json must have zero runtime dependencies')
  assert.ok(pkg.scripts['build:web'], 'root package.json must expose build:web script')

  const gitignore = readFileSync(new URL('.gitignore', REPO_ROOT), 'utf8')
  assert.ok(gitignore.includes('frontend/node_modules/'), '.gitignore must ignore frontend/node_modules/')

  const distFiles = ['web/dist/index.html', 'web/dist/app.js', 'web/dist/app.css']
  for (const rel of distFiles) {
    const fileUrl = new URL(rel, REPO_ROOT)
    assert.ok(existsSync(fileUrl), `${rel} must be prebuilt`)
    const content = readFileSync(fileUrl, 'utf8')
    assert.ok(content.length > 100, `${rel} must be non-empty`)

    const forbidden = [
      'ImmersiveToggle',
      'immersive-chrome',
      '隐藏宿主标题栏',
      '全屏切换',
      'Studio 托管',
      'Studio 代理',
      'CLI 原生',
      'session_isolation',
      'HostCapabilities',
      '与宿主的能力自检',
      '/api/' + 'stu' + 'dio/',
      '/api/hermes/memory',
      ['Ek', 'ko ToDo'].join(''),
      ['Ek', 'ko Stu', 'dio'].join(''),
    ]
    for (const term of forbidden) {
      assert.equal(content.includes(term), false, `${rel} must not contain forbidden term: ${term}`)
    }
  }

  const serverSrc = readFileSync(new URL('src/server.mjs', REPO_ROOT), 'utf8')
  for (const m of serverSrc.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
    const spec = m[1]
    assert.ok(
      spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
      `src/server.mjs must not import third-party package: ${spec}`,
    )
  }
})

test('Standalone server serves static bundle, system info, FS browser, RPCs, SSE, session streams, and Origin/Host guard', async () => {
  const dataDir = makeTempDir('ic-srv-data-')
  const fsDir = makeTempDir('ic-srv-fs-')
  const gitSub = join(fsDir, 'alpha-repo')
  const plainSub = join(fsDir, 'beta-folder')
  mkdirSync(gitSub, { recursive: true })
  mkdirSync(plainSub, { recursive: true })
  mkdirSync(join(fsDir, 'node_modules'), { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: gitSub, stdio: 'ignore' })
  writeFileSync(join(fsDir, 'ignore-file.txt'), 'not a dir')

  const adapter = makeFakeAdapter()
  let core = null
  const runtime = createSessionRuntime({
    dataDir: join(dataDir, 'runtime'),
    adapter,
    defaultAgent: 'fake',
    log: quietLog(),
    emitPluginEvent: (type, data) => {
      void core?.handleRuntimeEvent?.({ type, data })
    },
  })

  let srv = null
  core = createCoreEngine({
    dataDir,
    workspaceDir: fsDir,
    runtime,
    adapters: new Map([['fake', adapter]]),
    defaultHarness: 'fake',
    emitEvent: (type, payload) => srv?.broadcast({ type, ...payload }),
    doctorFn: async () => ({
      ok: true,
      checks: [{ id: 'node', title: 'Node.js', status: 'pass', summary: 'ok' }],
    }),
    log: quietLog(),
  })

  srv = createStandaloneServer({ core, runtime, log: quietLog() })
  const { port } = await srv.listen(0)

  try {
    // 1. Static SPA & assets
    const indexRes = await rawHttpRequest({ port, path: '/' })
    assert.equal(indexRes.status, 200)
    assert.match(indexRes.headers['content-type'], /text\/html/)
    assert.ok(indexRes.body.includes('/dist/app.js'))
    assert.ok(indexRes.body.includes('infinite-code:theme'))

    const jsRes = await rawHttpRequest({ port, path: '/dist/app.js' })
    assert.equal(jsRes.status, 200)
    assert.match(jsRes.headers['content-type'], /javascript/)

    const cssRes = await rawHttpRequest({ port, path: '/dist/app.css' })
    assert.equal(cssRes.status, 200)
    assert.match(cssRes.headers['content-type'], /text\/css/)

    const logoRes = await rawHttpRequest({ port, path: '/web/logo.svg' })
    assert.equal(logoRes.status, 200)
    assert.match(logoRes.headers['content-type'], /image\/svg\+xml/)

    const favRes = await rawHttpRequest({ port, path: '/favicon.ico' })
    assert.equal(favRes.status, 200)

    const travRes = await rawHttpRequest({ port, path: '/dist/%2e%2e/%2e%2e/package.json' })
    assert.ok(travRes.status === 403 || travRes.status === 404, `traversal blocked (got ${travRes.status})`)
    assert.equal(travRes.body.includes('"infinite-code"'), false)

    // 2. System info
    const infoRes = await rawHttpRequest({ port, path: '/api/system/info' })
    assert.equal(infoRes.status, 200)
    const info = JSON.parse(infoRes.body)
    assert.equal(info.ok, true)
    assert.equal(info.brand, 'WishRun')
    assert.equal(info.version, VERSION)
    assert.ok(info.dbPath.endsWith('infinite-code.sqlite'))
    assert.ok(info.mcpToolsCount > 0)
    assert.ok(Array.isArray(info.harnesses))

    // 3. Read-only FS browser
    const fsRes = await rawHttpRequest({ port, path: `/api/fs/list?path=${encodeURIComponent(fsDir)}` })
    assert.equal(fsRes.status, 200)
    const fsBody = JSON.parse(fsRes.body)
    assert.equal(fsBody.ok, true)
    assert.ok(fsBody.currentPath.endsWith(basename(fsDir)))
    assert.ok(Array.isArray(fsBody.quickRoots))
    assert.equal(fsBody.entries.some(e => e.name === 'alpha-repo' && e.isGitRepo === true), true)
    assert.equal(fsBody.entries.some(e => e.name === 'beta-folder' && e.isGitRepo === false), true)
    assert.equal(fsBody.entries.some(e => e.name === 'node_modules'), false, 'skips node_modules')
    assert.equal(fsBody.entries.some(e => e.name === 'ignore-file.txt'), false, 'lists directories only')

    const nullByteRes = await rawHttpRequest({ port, path: '/api/fs/list?path=%2Ftmp%00evil' })
    assert.equal(nullByteRes.status, 400)
    assert.equal(JSON.parse(nullByteRes.body).code, ERROR_CODES.RPC_BAD_INPUT)

    const missingDirRes = await rawHttpRequest({ port, path: `/api/fs/list?path=${encodeURIComponent(join(fsDir, 'does-not-exist'))}` })
    assert.equal(missingDirRes.status, 404)

    // 4. RPC endpoints
    const stateRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/rpc/get-state',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    })
    assert.equal(stateRes.status, 200)
    const stateJson = JSON.parse(stateRes.body)
    assert.equal(stateJson.ok, true)
    assert.equal(stateJson.result.brand, 'WishRun')
    assert.ok(stateJson.result.agents.length >= 3)

    const diagRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/rpc/get-diagnostics',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    })
    assert.equal(diagRes.status, 200)
    const diagJson = JSON.parse(diagRes.body)
    assert.equal(diagJson.ok, true)
    assert.equal(diagJson.result.doctor.ok, true)

    const unknownRpc = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/rpc/nonexistent-rpc',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    })
    assert.equal(unknownRpc.status, 404)
    assert.equal(JSON.parse(unknownRpc.body).code, ERROR_CODES.RPC_NOT_FOUND)

    const badJson = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/rpc/get-state',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json',
    })
    assert.equal(badJson.status, 400)
    assert.equal(JSON.parse(badJson.body).code, ERROR_CODES.RPC_BAD_INPUT)

    // 5. SSE /api/messages receives connected comment and broadcast events
    const sseResult = await new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, path: '/api/messages' }, res => {
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          buf += chunk
          if (buf.includes('test.ping')) {
            req.destroy()
            resolve({ status: res.statusCode, headers: res.headers, buf })
          }
        })
        setTimeout(() => srv.broadcast({ type: 'test.ping', ok: true }), 40)
      })
      req.on('error', err => {
        if (err.code !== 'ECONNRESET') reject(err)
      })
      req.end()
    })
    assert.equal(sseResult.status, 200)
    assert.match(sseResult.headers['content-type'], /text\/event-stream/)
    assert.ok(sseResult.buf.includes(': connected'))
    assert.ok(sseResult.buf.includes('"type":"test.ping"'))

    // 6. Session runtime endpoints
    const sess = runtime.createSession({ title: 'Demo Session', agent: 'fake', cwd: fsDir })
    const listSessRes = await rawHttpRequest({ port, path: '/api/sessions' })
    assert.equal(listSessRes.status, 200)
    assert.equal(JSON.parse(listSessRes.body).sessions.some(s => s.id === sess.id), true)

    const getSessRes = await rawHttpRequest({ port, path: `/api/sessions/${sess.id}` })
    assert.equal(getSessRes.status, 200)
    assert.equal(JSON.parse(getSessRes.body).id, sess.id)

    const missingSessRes = await rawHttpRequest({ port, path: '/api/sessions/nonexistent-id' })
    assert.equal(missingSessRes.status, 404)
    assert.equal(JSON.parse(missingSessRes.body).code, ERROR_CODES.RUNTIME_SESSION_NOT_FOUND)

    const runRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/api/sessions/${sess.id}/run`,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'hello' }),
    })
    assert.equal(runRes.status, 200)
    assert.equal(JSON.parse(runRes.body).status, 'accepted')

    const sessStreamBuf = await new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, path: `/api/sessions/${sess.id}/stream` }, res => {
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          buf += chunk
          if (buf.includes('"event":"resumed"')) {
            req.destroy()
            resolve(buf)
          }
        })
      })
      req.on('error', err => { if (err.code !== 'ECONNRESET') reject(err) })
      req.end()
    })
    assert.ok(sessStreamBuf.includes('"event":"resumed"'))

    const stopRes = await rawHttpRequest({ port, method: 'POST', path: `/api/sessions/${sess.id}/stop` })
    assert.equal(stopRes.status, 200)
    assert.equal(JSON.parse(stopRes.body).ok, true)

    // Wait until run settles before closing runtime SQLite
    const deadline = Date.now() + 2000
    while (runtime.isRunning(sess.id) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }

    const msgRes = await rawHttpRequest({ port, path: `/api/sessions/${sess.id}/messages` })
    assert.equal(msgRes.status, 200)
    assert.ok(Array.isArray(JSON.parse(msgRes.body).messages))

    // 7. Origin / Host / %61pi Security Guard
    const badOrigin = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/rpc/get-state',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(badOrigin.status, 403)
    assert.equal(JSON.parse(badOrigin.body).code, ERROR_CODES.HTTP_ORIGIN_FORBIDDEN)

    const badHost = await rawHttpRequest({
      port,
      path: '/api/system/info',
      headers: { host: 'evil.example:8080' },
    })
    assert.equal(badHost.status, 403)
    assert.equal(JSON.parse(badHost.body).code, ERROR_CODES.HTTP_ORIGIN_FORBIDDEN)

    const encodedApiBypass = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/%61pi/rpc/get-state',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(encodedApiBypass.status, 403)
    assert.equal(JSON.parse(encodedApiBypass.body).code, ERROR_CODES.HTTP_ORIGIN_FORBIDDEN)

    const badEncoding = await rawHttpRequest({ port, path: '/api/%E0%A4%A' })
    assert.equal(badEncoding.status, 400)
    assert.equal(JSON.parse(badEncoding.body).code, ERROR_CODES.RPC_BAD_INPUT)
  } finally {
    await srv.close()
    core.dispose()
    runtime.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(fsDir, { recursive: true, force: true })
  }
})

test('Standalone server LAN allowlist accepts private LAN origin/host and still blocks public hosts', async () => {
  const dataDir = makeTempDir('ic-srv-lan-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  const srv = createStandaloneServer({ core, allowLan: true, log: quietLog() })
  const { port } = await srv.listen(0)

  try {
    const lanOk = await rawHttpRequest({
      port,
      path: '/api/system/info',
      headers: {
        host: `192.168.0.50:${port}`,
        origin: `http://192.168.0.50:${port}`,
      },
    })
    assert.equal(lanOk.status, 200)

    const publicBlocked = await rawHttpRequest({
      port,
      path: '/api/system/info',
      headers: {
        host: `192.168.0.50:${port}`,
        origin: 'https://attacker.com',
      },
    })
    assert.equal(publicBlocked.status, 403)
    assert.equal(JSON.parse(publicBlocked.body).code, ERROR_CODES.HTTP_ORIGIN_FORBIDDEN)
  } finally {
    await srv.close()
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
