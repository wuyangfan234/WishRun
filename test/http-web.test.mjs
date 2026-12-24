// @tier integration @area server engine
// Tests for pure HTTP Origin/Host & LAN guards (src/http.mjs), MCP Origin/protocolVersion guards (G18),
// standalone server HTTP/SSE/session endpoints (src/server.mjs), and main.mjs CLI loopback/LAN binding (G19).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DEFAULT_HOST } from '../src/config.mjs'
import {
  MIME,
  formatHostForUrl,
  isAllowedHost,
  isAllowedOrigin,
  isLanHostname,
  isLoopbackBindHost,
  isLoopbackHost,
  isLoopbackOrigin,
  listLanUrls,
  parseAllowedHosts,
  safeJoin,
} from '../src/http.mjs'
import {
  createMcpBridge,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
} from '../src/mcp-bridge.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quietLog = () => ({ info() {}, warn() {}, error() {} })
const tempDir = () => makeTempRoot('ic-http-web-')

const waitFor = async (fn, { timeoutMs = 5000, label = 'condition' } = {}) => {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(r => setTimeout(r, 15))
  }
}

function makeFakeAdapter() {
  const listeners = new Set()
  let release = null
  let cancelled = 0
  return {
    id: 'fake',
    agentInfo: { name: 'fake-harness', version: '1.0.0' },
    models: [{ id: 'fake-model', provider: 'fake' }],
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(sessionId, event) { for (const fn of listeners) fn({ ...event, sessionId }) },
    async createSession({ sessionId }) { return { sessionId, models: this.models } },
    async prompt(sessionId, text) {
      this.emit(sessionId, { type: 'text.delta', text: `echo:${text}:` })
      this.emit(sessionId, { type: 'tool.started', callId: 'call-1', name: 'demo_tool', input: { q: text } })
      this.emit(sessionId, { type: 'tool.completed', callId: 'call-1', result: { ok: true } })
      await new Promise(resolve => { release = resolve })
      this.emit(sessionId, { type: 'text.delta', text: 'done' })
      return { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4 } }
    },
    release() { const r = release; release = null; r?.() },
    async cancel() { cancelled++; this.release() },
    get cancelledCount() { return cancelled },
    async dispose() {},
  }
}

function rawRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

function openSse({ port, path, headers = {} }) {
  return new Promise((resolve, reject) => {
    const events = []
    let buf = ''
    const req = httpRequest({ hostname: '127.0.0.1', port, method: 'GET', path, headers }, res => {
      res.setEncoding('utf8')
      res.on('data', chunk => {
        buf += chunk
        let idx
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) {
              try { events.push(JSON.parse(line.slice(6))) } catch {}
            }
          }
        }
      })
      resolve({ status: res.statusCode, headers: res.headers, events, close: () => req.destroy() })
    })
    req.on('error', err => { if (err.code !== 'ECONNRESET') reject(err) })
    req.end()
  })
}

test('src/http.mjs: pure Origin/Host/LAN guards, MIME table, and safeJoin', () => {
  assert.equal(DEFAULT_HOST, '127.0.0.1')
  assert.equal(MIME['.svg'], 'image/svg+xml')
  assert.equal(MIME['.css'], 'text/css; charset=utf-8')
  const dist = resolve('root', 'dist')
  assert.equal(safeJoin(dist, 'app.js'), join(dist, 'app.js'))
  assert.equal(safeJoin(dist, 'assets/app.js'), join(dist, 'assets', 'app.js'))
  assert.equal(safeJoin(dist, '../secret.txt'), null)
  assert.equal(safeJoin(dist, join('..', 'dist-other', 'secret.txt')), null)

  assert.equal(isLoopbackBindHost('127.0.0.1'), true)
  assert.equal(isLoopbackBindHost('localhost'), true)
  assert.equal(isLoopbackBindHost('::1'), true)
  assert.equal(isLoopbackBindHost('0.0.0.0'), false)
  assert.equal(isLoopbackBindHost('192.168.0.10'), false)

  assert.equal(isLoopbackHost('127.0.0.1:47100'), true)
  assert.equal(isLoopbackHost('localhost:47100'), true)
  assert.equal(isLoopbackHost('evil.example:47100'), false)

  assert.equal(isLoopbackOrigin('http://127.0.0.1:47100'), true)
  assert.equal(isLoopbackOrigin('http://localhost:3000'), true)
  assert.equal(isLoopbackOrigin('https://evil.example'), false)

  assert.equal(isLanHostname('192.168.0.151'), true)
  assert.equal(isLanHostname('10.0.0.5'), true)
  assert.equal(isLanHostname('172.16.0.1'), true)
  assert.equal(isLanHostname('macmini.local'), true)
  assert.equal(isLanHostname('mybox'), true)
  assert.equal(isLanHostname('8.8.8.8'), false)
  assert.equal(isLanHostname('evil.example'), false)

  const allow = parseAllowedHosts('workstation.corp.internal:47100, fd00::10')
  assert.equal(allow.has('workstation.corp.internal'), true)
  assert.equal(allow.has('[fd00::10]'), true)

  assert.equal(isAllowedHost('192.168.0.151:47100', { allowLan: false }), false)
  assert.equal(isAllowedHost('192.168.0.151:47100', { allowLan: true }), true)
  assert.equal(isAllowedHost('evil.example:47100', { allowLan: true }), false)
  assert.equal(isAllowedHost('workstation.corp.internal:47100', { allowedHosts: allow }), true)

  assert.equal(isAllowedOrigin('http://192.168.0.151:47100', '192.168.0.151:47100', { allowLan: true }), true)
  assert.equal(isAllowedOrigin('http://192.168.0.152:47100', '192.168.0.151:47100', { allowLan: true }), false)
  assert.equal(isAllowedOrigin('https://evil.example', '192.168.0.151:47100', { allowLan: true }), false)

  assert.equal(formatHostForUrl('::1'), '[::1]')
  assert.equal(formatHostForUrl('127.0.0.1'), '127.0.0.1')
  const urls = listLanUrls({
    address: '0.0.0.0',
    port: 47100,
    interfaces: {
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      en0: [{ address: '192.168.0.151', family: 'IPv4', internal: false }],
    },
  })
  assert.deepEqual(urls, ['http://192.168.0.151:47100'])
})

test('G18 MCP bridge: protocolVersion negotiation, Origin/Host loopback guard, and MCP-Protocol-Version header check', async () => {
  assert.equal(negotiateProtocolVersion('2025-03-26'), '2025-03-26')
  assert.equal(negotiateProtocolVersion('1999-01-01'), LATEST_PROTOCOL_VERSION)
  assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes(LATEST_PROTOCOL_VERSION))

  const bridge = createMcpBridge({
    tools: new Map(),
    makeRun: identity => ({ identity }),
    log: quietLog(),
  })
  const { port } = await bridge.listen(0, '127.0.0.1')
  try {
    const token = bridge.issueToken({ sessionId: 's-g18' })
    const path = `/mcp/${token}`

    const ok = await rawRequest({
      port,
      method: 'POST',
      path,
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1:47100',
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    })
    assert.equal(ok.status, 200)
    const okJson = JSON.parse(ok.text)
    assert.equal(okJson.result.serverInfo.name, 'infinite-code')
    assert.equal(okJson.result.protocolVersion, '2025-06-18')

    const badOrigin = await rawRequest({
      port,
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: '{}',
    })
    assert.equal(badOrigin.status, 403)
    assert.equal(JSON.parse(badOrigin.text).code, 'HTTP_ORIGIN_FORBIDDEN')

    const badHost = await rawRequest({
      port,
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json', host: 'evil.example:47101' },
      body: '{}',
    })
    assert.equal(badHost.status, 403)
    assert.equal(JSON.parse(badHost.text).code, 'HTTP_ORIGIN_FORBIDDEN')

    const badProto = await rawRequest({
      port,
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json', 'mcp-protocol-version': '1999-01-01' },
      body: '{}',
    })
    assert.equal(badProto.status, 400)
    assert.equal(JSON.parse(badProto.text).code, 'MCP_PROTOCOL_VERSION_UNSUPPORTED')

    const getRes = await rawRequest({ port, method: 'GET', path })
    assert.equal(getRes.status, 405)
  } finally {
    await bridge.close()
  }
})

test('HTTP standalone server: session REST + live SSE streaming + RPC error codes + Origin/Host guard (G19)', async () => {
  const dir = tempDir()
  const adapter = makeFakeAdapter()
  const runtime = createSessionRuntime({ dataDir: dir, adapter, log: quietLog(), defaultCwd: dir })
  const core = createCoreEngine({ dataDir: dir, workspaceDir: dir, runtime, log: quietLog() })
  const http = createStandaloneServer({ core, runtime, log: quietLog() })
  try {
    const { port } = await http.listen(0, '127.0.0.1')
    const base = `http://127.0.0.1:${port}`

    const sess = runtime.createSession({ title: 'stream-check', cwd: dir })
    const sse = await openSse({ port, path: `/api/sessions/${sess.id}/stream` })
    await waitFor(() => sse.events.some(e => e.event === 'resumed'), { label: 'resumed frame' })
    assert.equal(sse.events[0].isWorking, false)

    const runRes = await fetch(`${base}/api/sessions/${sess.id}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'hello stream' }),
    })
    assert.equal(runRes.status, 200)
    await waitFor(() => sse.events.some(e => e.event === 'tool.completed'), { label: 'tool.completed frame' })
    adapter.release()
    await waitFor(() => sse.events.some(e => e.event === 'run.completed'), { label: 'run.completed frame' })
    sse.close()

    const msgsRes = await fetch(`${base}/api/sessions/${sess.id}/messages`)
    assert.equal(msgsRes.status, 200)
    const msgsBody = await msgsRes.json()
    assert.equal(msgsBody.total, 2)

    // Invalid JSON -> 400 RPC_BAD_INPUT
    const badJson = await rawRequest({
      port,
      method: 'POST',
      path: '/api/rpc/get-state',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    })
    assert.equal(badJson.status, 400)
    assert.equal(JSON.parse(badJson.text).code, 'RPC_BAD_INPUT')

    // Unknown session -> 404 RUNTIME_SESSION_NOT_FOUND
    const missingSess = await rawRequest({ port, path: '/api/sessions/no-such-sid' })
    assert.equal(missingSess.status, 404)
    assert.equal(JSON.parse(missingSess.text).code, 'RUNTIME_SESSION_NOT_FOUND')

    // Bad Host -> 403 HTTP_ORIGIN_FORBIDDEN
    const badHost = await rawRequest({
      port,
      path: '/api/system/info',
      headers: { host: 'evil.example:47100' },
    })
    assert.equal(badHost.status, 403)
    assert.equal(JSON.parse(badHost.text).code, 'HTTP_ORIGIN_FORBIDDEN')
  } finally {
    await http.close()
    core.dispose()
    runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI main.mjs: default loopback 127.0.0.1 vs --host 0.0.0.0 / INFINITE_CODE_HOST=0.0.0.0 keeps MCP bridge on 127.0.0.1', async () => {
  const mainPath = fileURLToPath(new URL('../main.mjs', import.meta.url))
  const runCliCase = async ({ cliArgs = [], extraEnv = {}, expectLan = false }) => {
    const dataDir = tempDir()
    const workspaceDir = tempDir()
    const env = { ...process.env, INFINITE_CODE_HOME: dataDir }
    delete env.INFINITE_CODE_HOST
    delete env.INFINITE_CODE_ALLOWED_HOSTS
    Object.assign(env, extraEnv)

    const child = spawn(
      process.execPath,
      [
        mainPath,
        '--port', '0',
        '--mcp-port', '0',
        '--data-dir', dataDir,
        '--workspace', workspaceDir,
        ...cliArgs,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    )

    let logs = ''
    let exited = null
    child.stdout.on('data', chunk => { logs += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { logs += chunk.toString('utf8') })
    child.once('exit', (code, sig) => { exited = { code, sig } })

    try {
      await waitFor(() => {
        if (exited) throw new Error(`child exited early (${JSON.stringify(exited)}):\n${logs}`)
        return expectLan ? logs.includes('LAN access enabled') : logs.includes('listening on http://')
      }, { timeoutMs: 8000, label: expectLan ? 'LAN startup log' : 'default startup log' })

      const mcpMatch = /MCP bridge on http:\/\/127\.0\.0\.1:(\d+)\/mcp\//.exec(logs)
      assert.ok(mcpMatch, `MCP bridge must remain on 127.0.0.1; logs:\n${logs}`)

      if (expectLan) {
        const httpMatch = /listening on http:\/\/0\.0\.0\.0:(\d+)/.exec(logs)
        assert.ok(httpMatch, `HTTP must listen on 0.0.0.0; logs:\n${logs}`)
        assert.match(logs, /LAN access enabled \(no auth; MCP bridge remains 127\.0\.0\.1-only\): http:\/\//)
        const httpPort = Number(httpMatch[1])

        const okRes = await rawRequest({
          port: httpPort,
          method: 'GET',
          path: '/api/system/info',
          headers: { host: `192.168.0.151:${httpPort}`, origin: `http://192.168.0.151:${httpPort}` },
        })
        assert.equal(okRes.status, 200)
        assert.equal(JSON.parse(okRes.text).brand, 'WishRun')

        const badRes = await rawRequest({
          port: httpPort,
          method: 'GET',
          path: '/api/system/info',
          headers: { host: `evil.example:${httpPort}` },
        })
        assert.equal(badRes.status, 403)
        assert.equal(JSON.parse(badRes.text).code, 'HTTP_ORIGIN_FORBIDDEN')
      } else {
        const httpMatch = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(logs)
        assert.ok(httpMatch, `Default HTTP must listen on 127.0.0.1; logs:\n${logs}`)
        assert.ok(!logs.includes('LAN access enabled'), 'default startup must not enable LAN mode')
        const httpPort = Number(httpMatch[1])

        const lanBlocked = await rawRequest({
          port: httpPort,
          method: 'GET',
          path: '/api/system/info',
          headers: { host: `192.168.0.151:${httpPort}` },
        })
        assert.equal(lanBlocked.status, 403)
        assert.equal(JSON.parse(lanBlocked.text).code, 'HTTP_ORIGIN_FORBIDDEN')
      }
    } finally {
      child.kill('SIGTERM')
      await new Promise(resolve => {
        const t = setTimeout(() => { try { child.kill('SIGKILL') } catch {} resolve() }, 3000)
        child.once('exit', () => { clearTimeout(t); resolve() })
      })
      rmSync(dataDir, { recursive: true, force: true })
      rmSync(workspaceDir, { recursive: true, force: true })
    }
  }

  await runCliCase({ expectLan: false })
  await runCliCase({ cliArgs: ['--host', '0.0.0.0'], expectLan: true })
  await runCliCase({ extraEnv: { INFINITE_CODE_HOST: '0.0.0.0' }, expectLan: true })
})
