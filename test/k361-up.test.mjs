// @tier integration @area server
// #361 GET /up of the real server: reachable without a login, says nothing private, and opens no way around the guards of
// /api (Host and Origin, #359 cross-site, #72 login).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { setPasswordInDb } from '../src/auth.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { RELEASE_META, runningCommit } from '../src/release-meta.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

test('#361 /up 免登录可达，/api 的登录、跨站、Host 与 Origin 守卫不回退', async t => {
  const { root, defer } = tempDir(t, 'ic-k361-')
  const sha = 'c'.repeat(40)
  process.env.INFINITE_CODE_RELEASE_SHA = sha
  defer(() => { delete process.env.INFINITE_CODE_RELEASE_SHA })
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), log: quiet })
  defer(() => core.dispose())
  const http = createStandaloneServer({ core, log: quiet })
  defer(() => http.close())
  const { port } = await http.listen(0, '127.0.0.1')
  // fetch() would set Host and the Sec-Fetch headers itself.
  const call = (path, headers = {}, method = 'GET') => new Promise((done, fail) => {
    request({ host: '127.0.0.1', port, path, method, headers }, res => {
      let body = ''
      res.on('data', c => { body += c })
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, body, code: (() => { try { return JSON.parse(body).code } catch {} })() }))
    }).on('error', fail).end()
  })
  await setPasswordInDb(core.db, { username: 'admin', password: 'k361-unit-Pass-1', enable: true })

  const up = await call('/up')
  assert.deepEqual([up.status, up.headers['cache-control'], up.headers['set-cookie']], [200, 'no-store', undefined])
  const { startedAt, ...rest } = JSON.parse(up.body)
  assert.deepEqual(rest, { ok: true, pid: process.pid, sha }, 'these four fields and no more')
  assert.ok(Math.abs(Date.parse(startedAt) - (Date.now() - process.uptime() * 1000)) < 5000, startedAt)
  assert.equal((await call('/up', { 'sec-fetch-site': 'cross-site' })).headers['access-control-allow-origin'], undefined, 'another site cannot read it')

  for (const path of ['/api/system/info', '/%61pi/system/info', '/api/up', '/api/../api/system/info', '/up/../api/system/info']) {
    assert.deepEqual(await call(path).then(r => [r.status, r.code]), [401, 'AUTH_REQUIRED'], path)
    assert.deepEqual(await call(path, { 'sec-fetch-site': 'cross-site' }).then(r => [r.status, r.code]), [403, 'HTTP_ORIGIN_FORBIDDEN'], path)
    assert.deepEqual(await call(path, { host: 'evil.example' }).then(r => [r.status, r.code]), [403, 'HTTP_ORIGIN_FORBIDDEN'], path)
    assert.deepEqual(await call(path, { origin: 'http://evil.example' }).then(r => [r.status, r.code]), [403, 'HTTP_ORIGIN_FORBIDDEN'], path)
  }
  for (const [path, method] of [['/up/', 'GET'], ['/up/api/system/info', 'GET'], ['/%75p', 'GET'], ['/up', 'POST']]) {
    assert.notEqual((await call(path, {}, method)).status, 200, `${method} ${path}`)
  }
})

test('#361 运行中的提交：发布目录的记录优先，其次环境变量，都不可用时为 null', t => {
  const { root } = tempDir(t, 'ic-k361-')
  const [built, named] = ['a', 'b'].map(c => c.repeat(40))
  const env = { INFINITE_CODE_RELEASE_SHA: named }
  assert.equal(runningCommit(root, {}), null)
  assert.equal(runningCommit(root, env), named)
  assert.equal(runningCommit(root, { INFINITE_CODE_RELEASE_SHA: '/private/path' }), null)
  for (const broken of ['', '{', 'null', '{}', '{"commitSha":"HEAD"}']) {
    writeFileSync(join(root, RELEASE_META), broken)
    assert.equal(runningCommit(root, {}), null, broken)
  }
  writeFileSync(join(root, RELEASE_META), JSON.stringify({ commitSha: built }))
  assert.equal(runningCommit(root, env), built)
})
