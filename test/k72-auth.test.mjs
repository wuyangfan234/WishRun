// @tier integration @area server
// #72: username/password login — scrypt hash, signed session cookie, per ip|username rate limit, settings
// edits applied per request, static shell public / every /api/* data entry gated, off by default.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  AUTH_COOKIE_NAME,
  INVALID_CREDENTIALS_MESSAGE,
  LOGIN_RATE_LIMIT,
  SCRYPT_DEFAULTS,
  constantTimeEqual,
  createAuthGate,
  createLoginLimiter,
  hashPassword,
  parsePasswordHash,
  setPasswordInDb,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from '../src/auth.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { authDraftFrom, buildAuthPatch, hasAuthDraftChanges } from '../frontend/src/lib/auth-settings.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const quietLog = () => ({ info() {}, warn() {}, error() {} })
const tempDir = prefix => makeTempRoot(prefix)
const AUTH_COLUMNS = ['auth_enabled', 'auth_username', 'auth_password_hash', 'auth_session_days', 'auth_secret']
const PASSWORD = 'k72-unit-Pass-9911'

function rawHttp({ port, method = 'GET', path, headers = {}, body }) {
  return new Promise((ok, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, res => {
      if (String(res.headers['content-type'] || '').startsWith('text/event-stream')) {
        // SSE never ends; status + headers are the answer.
        res.destroy()
        return ok({ status: res.statusCode, headers: res.headers, text: '' })
      }
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        ok({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', fail)
    if (body !== undefined) req.end(typeof body === 'string' ? body : JSON.stringify(body))
    else req.end()
  })
}

const jsonHeaders = (port, extra = {}) => ({ 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, ...extra })
const cookieOf = res => {
  const sc = [].concat(res.headers['set-cookie'] || [])
  const hit = sc.find(c => c.startsWith(`${AUTH_COOKIE_NAME}=`))
  return hit ? hit.split(';')[0] : ''
}

async function startServer(t, { trustProxy = false } = {}) {
  const dataDir = tempDir('ic-k72-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  const srv = createStandaloneServer({ core, log: quietLog(), trustProxy })
  const { port } = await srv.listen(0)
  t.after(async () => {
    await srv.close()
    await core.dispose?.()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return { core, port, dataDir }
}

async function enableLogin(core, { username = 'admin', password = PASSWORD } = {}) {
  await setPasswordInDb(core.db, { username, password, enable: true })
}

async function loginOk(port, password = PASSWORD, username = 'admin') {
  const res = await rawHttp({ port, method: 'POST', path: '/api/login', headers: jsonHeaders(port), body: { username, password } })
  assert.equal(res.status, 200, res.text)
  return { res, cookie: cookieOf(res) }
}

// ---------------------------------------------------------------- migration

test('#72 five auth columns are added idempotently with the right defaults (pre-#72 database upgraded in place)', () => {
  const dataDir = tempDir('ic-k72-mig-')
  try {
    let db = openCoreDb({ dataDir })
    const path = db.dbPath
    db.updateSettings({ charter: 'keep me' })
    db.close()
    // Simulate a pre-#72 database: drop the five columns, then reopen twice.
    const raw = new DatabaseSync(path)
    for (const c of AUTH_COLUMNS) raw.exec(`ALTER TABLE settings DROP COLUMN ${c}`)
    assert.deepEqual(raw.prepare('PRAGMA table_info(settings)').all().filter(r => AUTH_COLUMNS.includes(r.name)), [])
    raw.close()
    for (let round = 0; round < 2; round++) {
      db = openCoreDb({ dataDir })
      const cols = Object.fromEntries(db.db.prepare('PRAGMA table_info(settings)').all().map(r => [r.name, r]))
      for (const c of AUTH_COLUMNS) assert.ok(cols[c], `${c} present (round ${round})`)
      assert.equal(cols.auth_enabled.dflt_value, '0')
      assert.equal(cols.auth_session_days.dflt_value, '7')
      assert.equal(cols.auth_username.dflt_value, "''")
      assert.deepEqual(db.getAuthConfig(), { enabled: false, username: '', passwordHash: '', sessionDays: 7, secret: '' })
      assert.equal(db.getSettings().charter, 'keep me', 'existing settings untouched')
      db.close()
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('#72 auth columns never appear in getSettings / get-state, and save-settings cannot write them', async () => {
  const dataDir = tempDir('ic-k72-iso-')
  const core = createCoreEngine({ dataDir, log: quietLog() })
  try {
    await enableLogin(core)
    const cfg = core.db.getAuthConfig()
    const settings = core.db.getSettings()
    for (const k of Object.keys(settings)) assert.equal(/auth/i.test(k), false, `settings key ${k}`)
    const state = JSON.stringify(await core.dispatchRpc('get-state', {}))
    assert.equal(state.includes(cfg.passwordHash), false)
    assert.equal(state.includes(cfg.secret), false)
    assert.equal(state.includes('scrypt$'), false)
    await core.dispatchRpc('save-settings', { authEnabled: false, auth_enabled: 0, enabled: false, passwordHash: '', authSecret: '' })
    assert.deepEqual(core.db.getAuthConfig(), cfg, 'generic settings RPC leaves the auth row alone')
  } finally {
    await core.dispose?.()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- primitives

test('#72 scrypt hash: params in the string, random salt, verify right/wrong/malformed', async () => {
  const a = await hashPassword(PASSWORD)
  const b = await hashPassword(PASSWORD)
  assert.match(a, /^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$/)
  assert.notEqual(a, b, 'random salt → different hashes for the same password')
  assert.equal(a.includes(PASSWORD), false)
  const parsed = parsePasswordHash(a)
  assert.deepEqual([parsed.N, parsed.r, parsed.p, parsed.salt.length, parsed.hash.length], [SCRYPT_DEFAULTS.N, 8, 1, 16, 64])
  assert.equal(await verifyPassword(PASSWORD, a), true)
  assert.equal(await verifyPassword(PASSWORD + 'x', a), false)
  assert.equal(await verifyPassword('', a), false)
  assert.equal(await verifyPassword(PASSWORD, ''), false, 'no hash stored → false (dummy scrypt still runs)')
  for (const bad of ['plain', 'scrypt$1000$8$1$aaaa$bbbb', 'scrypt$32768$8$1$', `scrypt$${2 ** 21}$8$1$${'a'.repeat(22)}$${'b'.repeat(86)}`, 'bcrypt$x']) {
    assert.equal(parsePasswordHash(bad), null, bad)
    assert.equal(await verifyPassword(PASSWORD, bad), false)
  }
  // Older/lower parameters stay verifiable because they live in the string.
  const low = await hashPassword(PASSWORD, { N: 1024 })
  assert.match(low, /^scrypt\$1024\$/)
  assert.equal(await verifyPassword(PASSWORD, low), true)
})

test('#72 timingSafeEqual is used for the password compare, the username compare and the cookie signature', () => {
  const src = readFileSync(join(repoRoot, 'src/auth.mjs'), 'utf8')
  assert.equal((src.match(/timingSafeEqual\(/g) || []).length, 3)
  assert.ok(/const same = timingSafeEqual\(derived, target\.hash\)/.test(src), 'password')
  assert.ok(/return timingSafeEqual\(da, db\)/.test(src), 'username (sha256 both sides first)')
  assert.ok(/timingSafeEqual\(given, expected\)/.test(src), 'cookie HMAC')
  assert.equal(constantTimeEqual('admin', 'admin'), true)
  assert.equal(constantTimeEqual('admin', 'admin2'), false, 'different lengths do not throw')
  assert.equal(/(username|password)\s*===|===\s*(cfg\.)?(username|password)/.test(src.replace(/typeof [^)]+/g, '')), false, 'no plain === on secrets')
})

test('#72 session token: signature, tamper, wrong secret, expiry', () => {
  const secret = 'unit-secret'
  const now = Date.now()
  const tok = signSessionToken({ u: 'admin', exp: now + 60000 }, secret)
  assert.deepEqual(verifySessionToken(tok, secret, now), { u: 'admin', exp: now + 60000 })
  assert.equal(verifySessionToken(tok, 'other-secret', now), null)
  assert.equal(verifySessionToken(tok, secret, now + 60000), null, 'expired at exp')
  const [p, s] = tok.split('.')
  const forged = Buffer.from(JSON.stringify({ u: 'admin', exp: now + 10 ** 9 })).toString('base64url')
  assert.equal(verifySessionToken(`${forged}.${s}`, secret, now), null, 'payload swap breaks the HMAC')
  assert.equal(verifySessionToken(`${p}.${s}x`, secret, now), null)
  assert.equal(verifySessionToken(`${p}`, secret, now), null)
  assert.equal(verifySessionToken(`${p}.${s}.x`, secret, now), null)
  assert.equal(verifySessionToken(tok, '', now), null, 'empty secret never verifies')
})

test('#72 limiter: 5 failures lock 60 s, locked check needs no attempt, lock expiry resets, success clears, cap evicts oldest', () => {
  let t = 1_000_000
  const lim = createLoginLimiter({ now: () => t })
  const key = '10.0.0.2|admin'
  for (let i = 1; i <= LOGIN_RATE_LIMIT.maxFails; i++) {
    assert.equal(lim.check(key).locked, false, `attempt ${i} allowed`)
    lim.begin(key)
    const st = lim.fail(key)
    assert.equal(st.locked, i === LOGIN_RATE_LIMIT.maxFails)
  }
  const locked = lim.check(key)
  assert.equal(locked.locked, true, '6th is refused')
  assert.equal(locked.retryAfterMs, 60000)
  assert.equal(lim.check('10.0.0.3|admin').locked, false, 'other ip unaffected')
  assert.equal(lim.check('10.0.0.2|other').locked, false, 'other username unaffected')
  t += 59_999
  assert.equal(lim.check(key).locked, true)
  t += 1
  assert.equal(lim.check(key).locked, false, 'unlocked after 60 s')
  lim.begin(key); lim.fail(key)
  assert.equal(lim.check(key).locked, false, 'counter restarted after the lock (1 failure)')
  lim.begin(key); lim.succeed(key)
  assert.equal(lim.has(key), false, 'success clears the entry')

  // In-flight attempts count: 5 parallel begins exhaust the budget before any result is known.
  const k2 = '10.0.0.9|admin'
  for (let i = 0; i < 5; i++) { assert.equal(lim.check(k2).locked, false); lim.begin(k2) }
  assert.equal(lim.check(k2).locked, true)

  const small = createLoginLimiter({ maxEntries: 3, now: () => t })
  for (const k of ['a', 'b', 'c', 'd']) { small.begin(k); small.fail(k) }
  assert.equal(small.size(), 3)
  assert.deepEqual(['a', 'b', 'c', 'd'].map(k => small.has(k)), [false, true, true, true], 'oldest insertion evicted')
  const big = createLoginLimiter({ now: () => t })
  for (let i = 0; i < 1500; i++) { big.begin(`ip${i}|u`); big.fail(`ip${i}|u`) }
  assert.equal(big.size(), LOGIN_RATE_LIMIT.maxEntries, 'default cap 1000')
})

// ---------------------------------------------------------------- gate unit (scrypt counting)

function fakeReq({ method = 'POST', cookie, ip = '127.0.0.1', headers = {} } = {}) {
  return { method, headers: { ...(cookie ? { cookie } : {}), ...headers }, socket: { remoteAddress: ip } }
}
function fakeRes() {
  const h = {}
  return { headers: h, setHeader: (k, v) => { h[k.toLowerCase()] = v } }
}

test('#72 the 6th failed login is refused before scrypt runs (verify call count stays at 5)', async () => {
  const dataDir = tempDir('ic-k72-gate-')
  const db = openCoreDb({ dataDir })
  try {
    await setPasswordInDb(db, { username: 'admin', password: PASSWORD, enable: true })
    let scryptRuns = 0
    const gate = createAuthGate({ db, verifyPasswordFn: async (...a) => { scryptRuns++; return verifyPassword(...a) } })
    const sent = []
    const io = { readJsonBody: async req => req.body, sendJson: (_res, status, body) => sent.push({ status, body }) }
    const attempt = async password => {
      const req = { ...fakeReq(), body: { username: 'admin', password } }
      const cfg = gate.check(req, '/api/login')
      await gate.handle(req, fakeRes(), '/api/login', cfg, io)
      return sent.at(-1)
    }
    for (let i = 1; i <= 5; i++) {
      const r = await attempt(`wrong-${i}`)
      assert.equal(r.status, 401)
      assert.equal(r.body.error, INVALID_CREDENTIALS_MESSAGE)
    }
    assert.equal(scryptRuns, 5)
    const sixth = await attempt(PASSWORD)
    assert.equal(sixth.status, 429)
    assert.equal(sixth.body.code, 'AUTH_RATE_LIMITED')
    assert.equal(scryptRuns, 5, 'locked → no scrypt, even with the right password')

    // Unknown username: same message, scrypt still runs (no timing/enumeration shortcut).
    const before = scryptRuns
    const req = { ...fakeReq({ ip: '10.0.0.11' }), body: { username: 'nobody', password: PASSWORD } }
    await gate.handle(req, fakeRes(), '/api/login', gate.check(req, '/api/login'), io)
    assert.equal(sent.at(-1).status, 401)
    assert.equal(sent.at(-1).body.error, INVALID_CREDENTIALS_MESSAGE)
    assert.equal(scryptRuns, before + 1)
  } finally {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- real HTTP server

const DATA_ENTRIES = [
  { method: 'POST', path: '/api/rpc/get-state', body: { input: {} } },
  { method: 'GET', path: '/api/system/info' },
  { method: 'GET', path: '/api/attachments/att-aaaa11112222' },
  { method: 'POST', path: '/api/attachments', body: 'x' },
  { method: 'DELETE', path: '/api/attachments/att-aaaa11112222' },
  { method: 'GET', path: '/api/documents/doc-x' },
  { method: 'GET', path: '/api/repo-asset?projectId=p&path=a.png' },
  { method: 'GET', path: '/api/fs/list' },
  { method: 'GET', path: '/api/messages' },
  { method: 'GET', path: '/api/sessions' },
  { method: 'POST', path: '/api/auth/settings', body: { enabled: false } },
  { method: 'POST', path: '/api/auth/logout-all', body: {} },
  { method: 'GET', path: '/api/nope' },
  { method: 'POST', path: '/%61pi/rpc/get-state', body: { input: {} } },
  { method: 'GET', path: '/api/login' },
]

test('#72 login off (default): no request is gated, no cookie is set, no secret is generated', async t => {
  const { core, port } = await startServer(t)
  assert.deepEqual(core.db.getAuthConfig(), { enabled: false, username: '', passwordHash: '', sessionDays: 7, secret: '' })
  const expected = {
    '/api/rpc/get-state': 200,
    '/api/system/info': 200,
    '/api/fs/list': 200,
    '/api/messages': 200,
    '/api/documents/doc-x': 404,
    '/api/nope': 404,
    '/%61pi/rpc/get-state': 200,
  }
  for (const e of DATA_ENTRIES) {
    const res = await rawHttp({ port, method: e.method, path: e.path, headers: jsonHeaders(port), body: e.body })
    assert.notEqual(res.status, 401, `${e.method} ${e.path} not gated`)
    assert.equal(res.headers['set-cookie'], undefined, `${e.method} ${e.path} sets no cookie`)
    if (expected[e.path] !== undefined && !(e.path === '/api/auth/settings')) assert.equal(res.status, expected[e.path], `${e.method} ${e.path}`)
  }
  // get-state over HTTP is exactly the dispatcher result (nothing injected by the auth layer).
  const viaHttp = await rawHttp({ port, method: 'POST', path: '/api/rpc/get-state', headers: jsonHeaders(port), body: { input: {} } })
  assert.deepEqual(Object.keys(viaHttp.json), ['ok', 'result'])
  const st = await rawHttp({ port, path: '/api/auth/state' })
  assert.deepEqual(st.json, { ok: true, enabled: false, authenticated: false, username: '', expiresAt: null, sessionDays: 7, hasPassword: false })
  // The two data-gating checks above never created a signing secret (auth/settings with enabled:false is a no-op).
  assert.equal(core.db.getAuthConfig().secret, '')
  assert.equal(core.db.getAuthConfig().enabled, false)
})

test('#72 login on: every /api data entry is 401 AUTH_REQUIRED; static shell stays public', async t => {
  const { core, port } = await startServer(t)
  await enableLogin(core)
  for (const e of DATA_ENTRIES) {
    const res = await rawHttp({ port, method: e.method, path: e.path, headers: jsonHeaders(port), body: e.body })
    assert.equal(res.status, 401, `${e.method} ${e.path}`)
    assert.equal(res.json.code, 'AUTH_REQUIRED', `${e.method} ${e.path}`)
  }
  for (const p of ['/', '/index.html', '/dist/app.js', '/dist/app.css', '/web/logo.svg', '/favicon.ico']) {
    const res = await rawHttp({ port, path: p })
    assert.equal(res.status, 200, p)
  }
  const st = await rawHttp({ port, path: '/api/auth/state' })
  assert.equal(st.status, 200)
  assert.deepEqual(st.json, { ok: true, enabled: true, authenticated: false, username: '', expiresAt: null, sessionDays: 7, hasPassword: false },
    'logged-out state does not reveal the account name or whether a password exists')
  // Host/Origin guard still runs first and independently.
  const cross = await rawHttp({ port, method: 'POST', path: '/api/login', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: { username: 'admin', password: PASSWORD } })
  assert.equal(cross.status, 403)
  assert.equal(cross.json.code, 'HTTP_ORIGIN_FORBIDDEN')
})

test('#72 wrong password / unknown user 401 with one message; right password → HttpOnly SameSite=Strict cookie, reusable; 6th failure 429', async t => {
  const { core, port } = await startServer(t)
  await enableLogin(core)
  const wrong = await rawHttp({ port, method: 'POST', path: '/api/login', headers: jsonHeaders(port), body: { username: 'admin', password: 'nope-nope' } })
  const ghost = await rawHttp({ port, method: 'POST', path: '/api/login', headers: jsonHeaders(port), body: { username: 'ghost', password: 'nope-nope' } })
  for (const r of [wrong, ghost]) {
    assert.equal(r.status, 401)
    assert.deepEqual(r.json, { ok: false, error: '用户名或密码错误', code: 'AUTH_INVALID_CREDENTIALS' })
    assert.equal(r.headers['set-cookie'], undefined)
  }
  const { res, cookie } = await loginOk(port)
  const sc = [].concat(res.headers['set-cookie'])[0]
  assert.match(sc, /^ic_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=604800$/, 'no Secure over plain http')
  assert.ok(res.json.expiresAt > Date.now() + 6.9 * 86400000 && res.json.expiresAt <= Date.now() + 7 * 86400000)
  for (let i = 0; i < 2; i++) {
    const r = await rawHttp({ port, method: 'POST', path: '/api/rpc/get-state', headers: jsonHeaders(port, { cookie }), body: { input: {} } })
    assert.equal(r.status, 200, `reuse ${i}`)
  }
  const info = await rawHttp({ port, path: '/api/system/info', headers: { cookie } })
  assert.equal(info.status, 200)
  const st = await rawHttp({ port, path: '/api/auth/state', headers: { cookie } })
  assert.deepEqual(Object.keys(st.json).sort(), ['authenticated', 'enabled', 'expiresAt', 'hasPassword', 'ok', 'sessionDays', 'username'])
  assert.equal(st.json.authenticated, true)
  assert.equal(st.json.username, 'admin')
  const cfg = core.db.getAuthConfig()
  assert.equal(st.text.includes(cfg.passwordHash) || st.text.includes(cfg.secret) || st.text.includes('scrypt'), false)

  // The successful login cleared the counter: five fresh failures for admin@127.0.0.1, then the 6th — even
  // with the right password — is 429.
  for (let i = 0; i < 4; i++) {
    const r = await rawHttp({ port, method: 'POST', path: '/api/login', headers: jsonHeaders(port), body: { username: 'admin', password: `bad-${i}-xx` } })
    assert.equal(r.status, 401)
  }
  const fifth = await rawHttp({ port, method: 'POST', path: '/api/login', headers: jsonHeaders(port), body: { username: 'admin', password: 'bad-5-xx' } })
  assert.equal(fifth.status, 401)
  const sixth = await rawHttp({ port, method: 'POST', path: '/api/login', headers: jsonHeaders(port), body: { username: 'admin', password: PASSWORD } })
  assert.equal(sixth.status, 429)
  assert.equal(sixth.json.code, 'AUTH_RATE_LIMITED')
  assert.equal(sixth.headers['retry-after'], '60')
  // An existing session is unaffected by the lock.
  const still = await rawHttp({ port, path: '/api/system/info', headers: { cookie } })
  assert.equal(still.status, 200)
})

test('#72 expired / forged / old-username cookies are 401; logout clears; logout-all rotates the secret', async t => {
  const { core, port } = await startServer(t)
  await enableLogin(core)
  const { cookie } = await loginOk(port)
  const secret = core.db.getAuthConfig().secret
  const expired = `${AUTH_COOKIE_NAME}=${signSessionToken({ u: 'admin', exp: Date.now() - 1 }, secret)}`
  const forged = `${AUTH_COOKIE_NAME}=${signSessionToken({ u: 'admin', exp: Date.now() + 86400000 }, 'guessed-secret')}`
  const otherUser = `${AUTH_COOKIE_NAME}=${signSessionToken({ u: 'root', exp: Date.now() + 86400000 }, secret)}`
  for (const c of [expired, forged, otherUser, `${AUTH_COOKIE_NAME}=garbage`, `${AUTH_COOKIE_NAME}=`]) {
    const r = await rawHttp({ port, path: '/api/system/info', headers: { cookie: c } })
    assert.equal(r.status, 401, c.slice(0, 40))
  }
  const out = await rawHttp({ port, method: 'POST', path: '/api/logout', headers: jsonHeaders(port, { cookie }), body: {} })
  assert.equal(out.status, 200)
  assert.match([].concat(out.headers['set-cookie'])[0], /^ic_session=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0$/)

  const second = (await loginOk(port)).cookie
  const all = await rawHttp({ port, method: 'POST', path: '/api/auth/logout-all', headers: jsonHeaders(port, { cookie: second }), body: {} })
  assert.equal(all.status, 200)
  assert.notEqual(core.db.getAuthConfig().secret, secret, 'secret rotated')
  for (const c of [cookie, second]) {
    const r = await rawHttp({ port, path: '/api/system/info', headers: { cookie: c } })
    assert.equal(r.status, 401, 'old cookie dead after rotation')
  }
  const third = (await loginOk(port)).cookie
  assert.equal((await rawHttp({ port, path: '/api/system/info', headers: { cookie: third } })).status, 200)
})

test('#72 Secure flag: HTTPS via trusted proxy only; X-Forwarded-Proto ignored without trustProxy', async t => {
  const plain = await startServer(t)
  await enableLogin(plain.core)
  const r1 = await rawHttp({ port: plain.port, method: 'POST', path: '/api/login', headers: jsonHeaders(plain.port, { 'x-forwarded-proto': 'https' }), body: { username: 'admin', password: PASSWORD } })
  assert.equal(/;\s*Secure/.test([].concat(r1.headers['set-cookie'])[0]), false)
  const proxied = await startServer(t, { trustProxy: true })
  await enableLogin(proxied.core)
  const r2 = await rawHttp({ port: proxied.port, method: 'POST', path: '/api/login', headers: jsonHeaders(proxied.port, { 'x-forwarded-proto': 'https' }), body: { username: 'admin', password: PASSWORD } })
  assert.match([].concat(r2.headers['set-cookie'])[0], /; Secure$/)
  const r3 = await rawHttp({ port: proxied.port, method: 'POST', path: '/api/login', headers: jsonHeaders(proxied.port, { 'x-forwarded-proto': 'http' }), body: { username: 'admin', password: PASSWORD } })
  assert.equal(/;\s*Secure/.test([].concat(r3.headers['set-cookie'])[0]), false)
})

test('#72 settings edits apply on the next request (no restart): enable, change password, session days, disable', async t => {
  const { core, port } = await startServer(t)
  const post = (path, body, cookie) => rawHttp({ port, method: 'POST', path, headers: jsonHeaders(port, cookie ? { cookie } : {}), body })

  // Turn on from the settings page with no password yet → refused.
  let r = await post('/api/auth/settings', { enabled: true })
  assert.equal(r.status, 400)
  assert.equal(core.db.getAuthConfig().enabled, false)
  // Username + password + enable in one go → on at once, this browser keeps a session.
  r = await post('/api/auth/settings', { enabled: true, username: 'wu', newPassword: PASSWORD })
  assert.equal(r.status, 200, r.text)
  assert.deepEqual(r.json.changed.sort(), ['enabled', 'password', 'username'])
  assert.equal(r.json.authenticated, true)
  let cookie = cookieOf(r)
  assert.ok(cookie)
  assert.equal((await rawHttp({ port, path: '/api/system/info' })).status, 401, 'gate active on the very next request')
  assert.equal((await rawHttp({ port, path: '/api/system/info', headers: { cookie } })).status, 200)
  const cfg = core.db.getAuthConfig()
  assert.equal(r.text.includes(cfg.passwordHash) || r.text.includes(PASSWORD) || r.text.includes(cfg.secret), false, 'nothing secret echoed')

  // Another browser logs in; then this browser changes the password.
  const other = (await loginOk(port, PASSWORD, 'wu')).cookie
  r = await post('/api/auth/settings', { newPassword: 'second-Pass-42', currentPassword: 'not-it' }, cookie)
  assert.equal(r.status, 401, 'wrong current password refused')
  assert.equal(await verifyPassword(PASSWORD, core.db.getAuthConfig().passwordHash), true, 'unchanged')
  r = await post('/api/auth/settings', { newPassword: 'second-Pass-42' }, cookie)
  assert.equal(r.status, 401, 'missing current password refused')
  r = await post('/api/auth/settings', { newPassword: 'second-Pass-42', currentPassword: PASSWORD }, cookie)
  assert.equal(r.status, 200, r.text)
  const fresh = cookieOf(r)
  assert.ok(fresh && fresh !== cookie, 'this browser got a fresh cookie')
  assert.equal((await rawHttp({ port, path: '/api/system/info', headers: { cookie: fresh } })).status, 200, 'current session kept')
  assert.equal((await rawHttp({ port, path: '/api/system/info', headers: { cookie: other } })).status, 401, 'other sessions dropped')
  assert.equal((await rawHttp({ port, path: '/api/system/info', headers: { cookie } })).status, 401, 'pre-change cookie dropped')
  const oldPw = await rawHttp({ port, method: 'POST', path: '/api/login', headers: jsonHeaders(port), body: { username: 'wu', password: PASSWORD } })
  assert.equal(oldPw.status, 401, 'old password no longer works')
  cookie = fresh

  // Session days: new cookie Max-Age follows at once.
  r = await post('/api/auth/settings', { sessionDays: 30 }, cookie)
  assert.equal(r.status, 200)
  assert.match([].concat(r.headers['set-cookie'])[0], /Max-Age=2592000/)
  assert.equal((await post('/api/auth/settings', { sessionDays: 0 }, cookieOf(r))).status, 400)
  assert.equal((await post('/api/auth/settings', { username: '' }, cookieOf(r))).status, 400)
  assert.equal((await post('/api/auth/settings', { newPassword: 'short' }, cookieOf(r))).status, 400)
  cookie = cookieOf(r)

  // Turning it off needs the current password, then everything is open on the next request.
  r = await post('/api/auth/settings', { enabled: false, currentPassword: 'second-Pass-42' }, cookie)
  assert.equal(r.status, 200, r.text)
  assert.equal((await rawHttp({ port, path: '/api/system/info' })).status, 200)
})

// ---------------------------------------------------------------- CLI

function runCli(args, { env = {}, input } = {}) {
  return new Promise(ok => {
    const child = spawn(process.execPath, [join(repoRoot, 'main.mjs'), ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('close', exitStatus => ok({ exitStatus, out, err }))
    child.stdin.end(input ?? '')
  })
}

test('#72 CLI --set-password: IC_PASSWORD or stdin, never argv; --disable-auth recovers a lock-out', async () => {
  const dataDir = tempDir('ic-k72-cli-')
  const home = tempDir('ic-k72-cli-home-')
  const env = { INFINITE_CODE_HOME: home, IC_PASSWORD: '' }
  try {
    const argv = await runCli(['--set-password', PASSWORD, '--data-dir', dataDir], { env })
    assert.equal(argv.exitStatus, 2)
    assert.match(argv.err, /不要在命令行参数里写密码/)

    const viaEnv = await runCli(['--set-password', '--username', 'admin', '--enable-auth', '--data-dir', dataDir], { env: { ...env, IC_PASSWORD: PASSWORD } })
    assert.equal(viaEnv.exitStatus, 0, viaEnv.err)
    assert.match(viaEnv.out, /scrypt N=32768 r=8 p=1/)
    assert.equal((viaEnv.out + viaEnv.err).includes(PASSWORD), false, 'password never printed')
    let db = openCoreDb({ dataDir })
    let cfg = db.getAuthConfig()
    assert.equal(cfg.enabled, true)
    assert.equal(cfg.username, 'admin')
    assert.equal(await verifyPassword(PASSWORD, cfg.passwordHash), true)
    const secret1 = cfg.secret
    db.close()

    const viaStdin = await runCli(['--set-password', '--data-dir', dataDir], { env, input: 'stdin-Pass-123\nignored second line\n' })
    assert.equal(viaStdin.exitStatus, 0, viaStdin.err)
    db = openCoreDb({ dataDir })
    cfg = db.getAuthConfig()
    assert.equal(await verifyPassword('stdin-Pass-123', cfg.passwordHash), true)
    assert.equal(cfg.username, 'admin', 'username kept when not given')
    assert.notEqual(cfg.secret, secret1, 'password change rotates the secret')
    db.close()

    const tooShort = await runCli(['--set-password', '--data-dir', dataDir], { env, input: 'short\n' })
    assert.equal(tooShort.exitStatus, 1)

    const off = await runCli(['--disable-auth', '--data-dir', dataDir], { env })
    assert.equal(off.exitStatus, 0, off.err)
    db = openCoreDb({ dataDir })
    assert.equal(db.getAuthConfig().enabled, false)
    assert.equal(await verifyPassword('stdin-Pass-123', db.getAuthConfig().passwordHash), true, 'hash kept for re-enable')
    db.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- frontend

test('#72 settings form logic: two-entry password, current password for credential changes, enable needs credentials', () => {
  const off = { enabled: false, username: '', sessionDays: 7, hasPassword: false }
  assert.deepEqual(authDraftFrom({ username: 'a', sessionDays: 3 }), { username: 'a', newPassword: '', confirmPassword: '', currentPassword: '', sessionDays: '3' })
  assert.match(buildAuthPatch({ ...authDraftFrom(off) }, off, { enabled: true }).error, /开启登录前/)
  assert.match(buildAuthPatch({ ...authDraftFrom(off), username: 'wu', newPassword: 'aaaaaaaa', confirmPassword: 'aaaaaaab' }, off).error, /不一致/)
  assert.match(buildAuthPatch({ ...authDraftFrom(off), username: 'wu', newPassword: 'short', confirmPassword: 'short' }, off).error, /至少 8/)
  const ok = buildAuthPatch({ ...authDraftFrom(off), username: 'wu', newPassword: 'aaaaaaaa', confirmPassword: 'aaaaaaaa' }, off, { enabled: true })
  assert.deepEqual(ok.patch, { username: 'wu', newPassword: 'aaaaaaaa', enabled: true })
  const on = { enabled: true, username: 'wu', sessionDays: 7, hasPassword: true }
  assert.match(buildAuthPatch({ ...authDraftFrom(on), newPassword: 'bbbbbbbb', confirmPassword: 'bbbbbbbb' }, on).error, /当前密码/)
  assert.deepEqual(buildAuthPatch({ ...authDraftFrom(on), sessionDays: '14' }, on).patch, { sessionDays: 14 }, 'days alone need no current password')
  assert.deepEqual(buildAuthPatch({ ...authDraftFrom(on), currentPassword: 'cur-pass-1' }, on, { enabled: false }).patch, { enabled: false, currentPassword: 'cur-pass-1' })
  assert.equal(hasAuthDraftChanges(authDraftFrom(on), on), false)
  assert.equal(hasAuthDraftChanges({ ...authDraftFrom(on), newPassword: 'x' }, on), true)
})

test('#72 auth CSS uses tokens only and sits before the #81 block', () => {
  const css = readFileSync(join(repoRoot, 'frontend/src/styles/app.css'), 'utf8')
  const start = css.indexOf('#72 Login card')
  const end = css.indexOf('#81 Mobile touch targets')
  assert.ok(start > 0 && end > start)
  const block = css.slice(start, end)
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(block), false, 'no colour literals')
  for (const f of ['frontend/src/components/LoginView.jsx', 'frontend/src/lib/auth-settings.js']) {
    assert.equal(/#[0-9a-fA-F]{6}\b|rgba?\(/.test(readFileSync(join(repoRoot, f), 'utf8')), false, f)
  }
})

test('#72 real React SSR: the gate paints booting (no workbench) before auth state; login card renders the form', async t => {
  const frontendDir = join(repoRoot, 'frontend')
  if (!existsSync(join(frontendDir, 'node_modules/esbuild'))) {
    t.skip('frontend/node_modules not installed')
    return
  }
  const req = createRequire(join(frontendDir, 'package.json'))
  const esbuild = req('esbuild')
  const tmp = tempDir('ic-k72-ssr-')
  try {
    const outFile = join(tmp, 'auth-ssr.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToString } from 'react-dom/server'",
          "import App from './src/App.jsx'",
          "import LoginView from './src/components/LoginView.jsx'",
          "import { writeLocale } from './src/lib/i18n/index.js'",
          'export const renderApp = () => renderToString(React.createElement(App))',
          'export const renderLogin = locale => {',
          '  writeLocale(locale)',
          '  return renderToString(React.createElement(LoginView, {}))',
          '}',
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
      loader: { '.css': 'empty' },
      outfile: outFile,
      logLevel: 'silent',
    })
    const mod = createRequire(import.meta.url)(outFile)
    const app = mod.renderApp()
    assert.match(app, /data-ic-ready="booting"/)
    assert.equal(/ic-topbar|ic-sidebar|ic-kanban|工作台/.test(app), false, 'first paint contains no workbench')
    const login = mod.renderLogin('zh').replaceAll('<!-- -->', '')
    assert.match(login, /<form[^>]*aria-labelledby="ic-login-title"/)
    assert.match(login, /<svg[^>]*role="img"[^>]*aria-label="WishRun"/)
    assert.match(login, /<h1[^>]*id="ic-login-title"[^>]*>WishRun<\/h1>/)
    assert.match(login, /念起，即行。/)
    assert.match(login, />用户名<\/span><input[^>]*autocomplete="username"[^>]*data-testid="login-username"/i)
    assert.match(login, />密码<\/span><input[^>]*type="password"[^>]*autocomplete="current-password"[^>]*data-testid="login-password"/i)
    assert.match(login, /<button[^>]*type="submit"[^>]*data-testid="login-submit"[^>]*>.*<span>登录<\/span>/)
    assert.match(login, /忘记密码：在内核所在电脑运行 <code[^>]*>node main\.mjs --set-password<\/code> 重设。/)
    assert.doesNotMatch(login, /从想法到项目|许愿式入口|AI 创业者|个人开发者|专业维护者|使用设置中配置的用户名和密码/)

    const english = mod.renderLogin('en').replaceAll('<!-- -->', '')
    assert.match(english, /Wish it\. Run it\./)
    assert.match(english, /Forgot your password\? Run <code[^>]*>node main\.mjs --set-password<\/code> on the kernel host to reset it\./)
    assert.doesNotMatch(english, /From idea to project|Wish-first entry|AI founders|Solo developers|Maintainers:|Sign in with the credentials configured/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
