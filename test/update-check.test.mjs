// @tier integration @area ops
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { join } from 'node:path'
import { setPasswordInDb } from '../src/auth.mjs'
import { createCoreEngine, DB_FILENAME, openCoreDb, readUpdateCheckEnabled } from '../src/core/index.mjs'
import { compareSemver, createUpdateChecker } from '../src/core/update-check.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { VERSION } from '../src/shared/version.mjs'
import { BRAND_NAME } from '../src/shared/brand.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { fetchBounded, freePorts, sleep, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const api = 'https://api.github.com/repos/wuyangfan234/WishRun'
const releases = 'https://github.com/wuyangfan234/WishRun/releases/'
const release = {
  tag_name: 'v99.10.0', name: 'Stable', published_at: '2026-01-01T12:00:00Z',
  html_url: releases + 'tag/v99.10.0',
}
const day = 86_400_000

function sandbox(t) {
  const dir = makeTempRoot('ic-updates-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeClock() {
  let time = 0
  let elapsed = 0
  const timers = new Map()
  return {
    now: () => time,
    manualClock: () => ({ boot: 'test', ms: elapsed }),
    clock: {
      setTimeout(fn, ms) { timers.set(fn, time + ms); return fn },
      clearTimeout(fn) { timers.delete(fn) },
    },
    async advance(ms) {
      time += ms
      elapsed += Math.max(0, ms)
      for (const [fn, due] of timers) {
        if (due > time) continue
        timers.delete(fn)
        await fn()
      }
    },
  }
}

test('compareSemver compares stable numeric components, ignores build metadata and skips prereleases', () => {
  for (const v of ['0.2.5', 'v0.10.0', '1.0.0', '10000000000000000000.1.0']) {
    assert.equal(compareSemver('v0.2.4', v), -1)
    assert.equal(compareSemver(v, '0.2.4'), 1)
  }
  assert.equal(compareSemver('v1.0.0+build.2', '1.0.0'), 0)
  for (const v of [null, {}, '', '0.2', '01.2.3', 'v1.0.0-rc.1', '1.2.3.4', 'latest']) {
    assert.equal(compareSemver(v, '0.2.4'), null)
  }
})

test('public release request has no credentials, coalesces callers and caches the exact status', async t => {
  const dataDir = sandbox(t)
  const calls = []
  const fetchImpl = async (...args) => { calls.push(args); return Response.json(release) }
  const time = fakeClock()
  const checker = createUpdateChecker({ dataDir, ...time, fetchImpl })
  const [status, concurrent] = await Promise.all([checker.checkNow(), checker.checkNow({ force: true })])
  assert.deepEqual(status, {
    currentVersion: VERSION, latestVersion: '99.10.0', latestTag: release.tag_name,
    releaseName: release.name, releaseUrl: release.html_url, publishedAt: release.published_at,
    updateAvailable: true, checkedAt: 0, lastError: null, enabled: true,
  })
  assert.deepEqual(concurrent, status)
  assert.equal(calls.length, 1)
  const [[url, options]] = calls
  assert.equal(url, api + '/releases/latest')
  assert.deepEqual(options.headers, { Accept: 'application/vnd.github+json', 'User-Agent': BRAND_NAME + '/' + VERSION })
  assert.equal(options.credentials, 'omit')
  assert.equal(options.redirect, 'error')
  assert.equal(options.method, 'GET')
  assert.deepEqual(readdirSync(dataDir), ['update-check.json'])
  const restarted = createUpdateChecker({ dataDir, ...time, fetchImpl })
  assert.deepEqual(await restarted.checkNow(), status)
  assert.equal(calls.length, 1)
  await restarted.checkNow({ force: true })
  assert.equal(calls.length, 2, 'first manual check bypasses the daily cache')
  await time.advance(29_999)
  await checker.checkNow({ force: true })
  await createUpdateChecker({ dataDir, ...time, fetchImpl }).checkNow({ force: true })
  await restarted.checkNow({ force: true })
  await restarted.checkNow()
  assert.equal(calls.length, 2)
  await time.advance(1)
  await restarted.checkNow({ force: true })
  assert.equal(calls.length, 3)
})

test('startup waits 10s, restarts use the remaining TTL, disabled checks stay offline', async t => {
  const time = fakeClock()
  let count = 0
  const options = { dataDir: sandbox(t), ...time, fetchImpl: async () => {
    count++
    return Response.json({ tag_name: VERSION })
  } }
  const checker = createUpdateChecker(options)
  checker.start()
  await time.advance(9999)
  assert.equal(count, 0)
  await time.advance(1)
  assert.equal(count, 1)
  assert.equal(checker.getStatus().updateAvailable, false)
  checker.stop()
  await time.advance(day / 2)
  const next = createUpdateChecker(options)
  next.start()
  await time.advance(day / 2 - 1)
  assert.equal(count, 1)
  await time.advance(1)
  assert.equal(count, 2)
  await time.advance(day)
  assert.equal(count, 3)
  next.setEnabled(false)
  await time.advance(day)
  assert.equal((await next.checkNow({ force: true })).enabled, false)
  assert.equal(count, 3)
  next.setEnabled(true)
  await time.advance(10_000)
  assert.equal(count, 4)
  next.stop()
  await time.advance(day)
  assert.equal(count, 4)
})

test('cache ignores stale comparison flags, expired or damaged records and unsafe release links', async t => {
  const dataDir = sandbox(t)
  const file = join(dataDir, 'update-check.json')
  let calls = 0
  const options = { dataDir, now: () => day, fetchImpl: async () => { calls++; return Response.json(release) } }
  writeFileSync(file, JSON.stringify({
    checkedAt: 100, currentVersion: '0.0.0', latestTag: 'v' + VERSION, updateAvailable: true,
    latestVersion: VERSION, releaseName: null, releaseUrl: 'javascript:alert(1)', publishedAt: null, lastError: null,
  }))
  const status = await createUpdateChecker(options).checkNow()
  assert.equal(status.updateAvailable, false)
  assert.equal(status.currentVersion, VERSION)
  assert.equal(status.releaseUrl, releases + 'latest')
  assert.equal(calls, 0)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  const invalid = ['{', '{"checkedAt":0}', '{"checkedAt":9999999999}', '{"checkedAt":100}',
    ...[{ checkedAt: 0 }, { latestTag: null }, { latestVersion: 'invalid' }, { releaseUrl: 5 },
      { lastError: {} }, { lastManualAt: 'yesterday' }, { lastManualAt: day + 1 },
      { checkedAt: day + 1 }].map(patch => JSON.stringify({ ...saved, ...patch }))]
  for (const content of invalid) {
    writeFileSync(file, content)
    assert.equal((await createUpdateChecker(options).checkNow()).updateAvailable, true)
  }
  assert.equal(calls, invalid.length)
})

test('late success or failure cannot overwrite a newer result from another checker', async t => {
  for (const fail of [false, true]) {
    const time = fakeClock()
    const dataDir = sandbox(t)
    const slow = Promise.withResolvers()
    const resident = createUpdateChecker({ dataDir, ...time, fetchImpl: () => slow.promise })
    const pending = resident.checkNow()
    await time.advance(1000)
    const cli = createUpdateChecker({ dataDir, ...time, fetchImpl: async () => Response.json(release) })
    const newer = await cli.checkNow({ force: true })
    // Also exercise publishing without any intervening status read.
    if (!fail) assert.deepEqual(resident.getStatus(), newer)
    await time.advance(1000)
    if (fail) slow.reject(new Error('offline'))
    else slow.resolve(Response.json({ tag_name: 'v0.2.5' }))
    assert.deepEqual(await pending, newer)
    assert.deepEqual(createUpdateChecker({ dataDir, ...time }).getStatus(), newer)
  }
})

test('concurrent manual checkers use one request and return the same result', async t => {
  const dataDir = sandbox(t)
  const reply = Promise.withResolvers()
  let calls = 0
  const options = { dataDir, fetchImpl: async () => { calls++; return reply.promise } }
  const a = createUpdateChecker(options).checkNow({ force: true })
  const b = createUpdateChecker(options).checkNow({ force: true })
  reply.resolve(Response.json(release))
  const [first, second] = await Promise.all([a, b])
  assert.equal(calls, 1)
  assert.equal(first.latestTag, release.tag_name)
  assert.deepEqual(second, first)
  assert.deepEqual(readdirSync(dataDir), ['update-check.json'])
})

test('a slow automatic check cannot replace another record with the same timestamp', async t => {
  const time = fakeClock()
  const dataDir = sandbox(t)
  const file = join(dataDir, 'update-check.json')
  const slow = Promise.withResolvers()
  const resident = createUpdateChecker({ dataDir, ...time, fetchImpl: () => slow.promise })
  const cli = createUpdateChecker({ dataDir, ...time, fetchImpl: async () => Response.json(release) })
  const first = await cli.checkNow()
  const original = JSON.parse(readFileSync(file, 'utf8'))
  await time.advance(day)
  const pending = resident.checkNow()
  await time.advance(-day)
  const manual = await cli.checkNow({ force: true })
  assert.equal(manual.checkedAt, first.checkedAt)
  const replaced = readFileSync(file, 'utf8')
  await time.advance(day)
  slow.resolve(Response.json({ tag_name: 'v0.2.5' }))
  assert.deepEqual(await pending, manual)
  assert.equal(readFileSync(file, 'utf8'), replaced)
  assert.notEqual(JSON.parse(replaced).rev, original.rev)
})

test('an unwritable cache still keeps the last result and the manual throttle in memory', async t => {
  const dataDir = join(sandbox(t), 'not-a-directory')
  writeFileSync(dataDir, '')
  let requests = 0
  const checker = createUpdateChecker({ dataDir, ...fakeClock(), fetchImpl: async () => {
    requests++
    return Response.json(release)
  } })
  const first = await checker.checkNow({ force: true })
  assert.equal(first.latestTag, release.tag_name)
  assert.deepEqual(checker.getStatus(), first)
  assert.deepEqual(await checker.checkNow({ force: true }), first)
  assert.equal(requests, 1)
})

test('a persisted opt-out between releases and tags prevents the fallback request', async t => {
  let calls = 0
  const core = createCoreEngine({ dataDir: sandbox(t), updateFetch: async () => {
    calls++
    core.db.updateSettings({ updateCheckEnabled: false })
    return new Response(null, { status: 404 })
  } })
  t.after(() => core.dispose())
  const status = await core.updateChecker.checkNow({ force: true })
  assert.equal(status.enabled, false)
  assert.equal(status.checkedAt, null)
  await core.updateChecker.checkNow({ force: true })
  assert.equal(calls, 1)
})

test('a shared cache written during startup moves the next automatic check to its own expiry', async t => {
  const time = fakeClock()
  const dataDir = sandbox(t)
  let calls = 0
  const options = { dataDir, ...time, fetchImpl: async () => { calls++; return Response.json(release) } }
  const resident = createUpdateChecker(options)
  resident.start()
  await time.advance(4000)
  const fresh = await createUpdateChecker(options).checkNow({ force: true })
  await time.advance(6000)
  assert.equal(calls, 1)
  assert.deepEqual(resident.getStatus(), fresh)
  await time.advance(day - 6001)
  assert.equal(calls, 1)
  await time.advance(1)
  assert.equal(calls, 2)
  resident.stop()
})

test('clock rollback discards future state, adopts the CLI cache and preserves the new manual window', async t => {
  const time = fakeClock()
  await time.advance(120_000)
  let calls = 0
  const options = { dataDir: sandbox(t), ...time, fetchImpl: async () =>
    Response.json({ tag_name: ++calls === 1 ? 'v0.2.5' : 'v0.2.8' }) }
  const resident = createUpdateChecker(options)
  resident.start()
  assert.equal((await resident.checkNow({ force: true })).latestTag, 'v0.2.5')
  await time.advance(-60_000)
  const cli = createUpdateChecker(options)
  const fresh = await cli.checkNow({ force: true })
  assert.equal(fresh.latestTag, 'v0.2.8')
  assert.equal(fresh.checkedAt, 60_000)
  assert.deepEqual(resident.getStatus(), fresh)
  assert.deepEqual(await resident.checkNow({ force: true }), fresh)
  for (let i = 0; i < 4; i++) await time.advance(1000)
  assert.equal(calls, 2, 'no automatic retry loop after rollback')
  await time.advance(25_999)
  await resident.checkNow({ force: true })
  assert.equal(calls, 2)
  await time.advance(1)
  await resident.checkNow({ force: true })
  assert.equal(calls, 3)
  await cli.checkNow({ force: true })
  assert.equal(calls, 3)
  resident.stop()
})

test('first read after the clock catches up adopts the CLI record and its 30s manual window', async t => {
  const time = fakeClock()
  const dataDir = sandbox(t)
  let requests = 0
  const resident = createUpdateChecker({ dataDir, ...time, fetchImpl: async () =>
    Response.json({ tag_name: ++requests === 1 ? 'v0.2.5' : 'v0.2.6' }) })
  await time.advance(120_000)
  const original = await resident.checkNow()
  await time.advance(-3000)
  const cli = createUpdateChecker({ dataDir, ...time, fetchImpl: async () => Response.json({ tag_name: 'v0.2.8' }) })
  const fresh = await cli.checkNow({ force: true })
  assert.ok(fresh.checkedAt < original.checkedAt)
  // No resident reads between rollback and catch-up.
  await time.advance(3306)
  assert.deepEqual(resident.getStatus(), fresh)
  assert.deepEqual(await resident.checkNow({ force: true }), fresh)
  await time.advance(30_000 - 3306 - 1)
  assert.deepEqual(await resident.checkNow({ force: true }), fresh)
  assert.equal(requests, 1)
  await time.advance(1)
  assert.equal((await resident.checkNow({ force: true })).latestTag, 'v0.2.6')
  assert.equal(requests, 2)
})

test('manual throttle follows elapsed time across a large wall-clock correction, with a wall fallback on reboot', async t => {
  const dataDir = sandbox(t)
  const file = join(dataDir, 'update-check.json')
  let wall = 100_000
  let ms = 5000
  let boot = 'first'
  let calls = 0
  const check = () => createUpdateChecker({
    dataDir, now: () => wall, manualClock: () => ({ boot, ms }),
    fetchImpl: async () => Response.json({ tag_name: 'v0.2.' + ++calls }),
  }).checkNow({ force: true })
  const fresh = await check()
  const original = readFileSync(file, 'utf8')
  wall += 60_000
  ms += 29_999
  assert.deepEqual(await check(), fresh)
  assert.equal(readFileSync(file, 'utf8'), original)
  ms++
  await check()
  assert.equal(calls, 2)
  // An unrelated boot can have nearly identical uptime.
  boot = 'second'
  wall += 31_000
  ms++
  await check()
  assert.equal(calls, 3)
  // Older kernels persist only lastManualAt.
  const legacy = JSON.parse(readFileSync(file, 'utf8'))
  delete legacy.lastManualClock
  writeFileSync(file, JSON.stringify(legacy))
  ms += 60_000
  wall += 29_999
  await check()
  assert.equal(calls, 3)
  wall++
  await check()
  assert.equal(calls, 4)
  // An unreadable marker alone does not establish a reboot. A reset counter does.
  boot = null
  wall += 60_000
  ms += 29_999
  await check()
  assert.equal(calls, 4)
  ms = 1
  await check()
  assert.equal(calls, 5)
})

test('rollback during a refresh cannot publish a future manual time or start a one-second loop', async t => {
  const time = fakeClock()
  await time.advance(120_000)
  let calls = 0
  const options = { dataDir: sandbox(t), ...time, fetchImpl: async () => {
    if (++calls === 2) await time.advance(-60_000)
    return Response.json(release)
  } }
  const resident = createUpdateChecker(options)
  resident.start()
  await resident.checkNow()
  const fresh = await resident.checkNow({ force: true })
  for (let i = 0; i < 5; i++) await time.advance(1000)
  assert.equal(calls, 2)
  assert.equal(fresh.checkedAt, 60_000)
  assert.deepEqual(await createUpdateChecker(options).checkNow({ force: true }), fresh)
  assert.equal(calls, 2)
  resident.stop()
})

test('refresh after a clock rollback replaces future cache times without automatic polling', async t => {
  const time = fakeClock()
  await time.advance(120_000)
  let calls = 0
  const checker = createUpdateChecker({ dataDir: sandbox(t), ...time, fetchImpl: async () => {
    calls++
    return Response.json(release)
  } })
  checker.start()
  await checker.checkNow({ force: true })
  await time.advance(-60_000)
  const result = await checker.checkNow({ force: true })
  for (let i = 0; i < 4; i++) await time.advance(1000)
  assert.equal(calls, 2, 'only the two explicit checks may fetch')
  assert.equal(result.checkedAt, 60_000)
  checker.stop()
})

test('404 alone falls back to a stable v tag, without using commit or archive URLs', async t => {
  for (const [name, expected] of [['v99.10.0', '99.10.0'], ['99.10.0', null], ['v2.0.0-rc1', null], ['vbad', null]]) {
    const calls = []
    const checker = createUpdateChecker({ dataDir: sandbox(t), fetchImpl: async url => {
      calls.push(url)
      if (calls.length === 1) return new Response(null, { status: 404 })
      return Response.json([{ name }])
    } })
    const result = await checker.checkNow()
    assert.deepEqual(calls, [api + '/releases/latest', api + '/tags?per_page=30'])
    assert.equal(result.latestVersion, expected)
    assert.equal(result.updateAvailable, Boolean(expected))
    assert.equal(result.releaseUrl, releases + 'latest')
    assert.equal(result.lastError, null)
  }
})

test('tags fallback picks the highest stable semver regardless of order', async t => {
  const tags = [{ name: 'v0.2.9-rc.1' }, { name: 'v0.2.8' }, { name: 'v0.2.7' },
    { name: 'v1.0.0', draft: true }, { name: 'v9.0.0', prerelease: true }, { name: '2.0.0' }, null]
  for (const [items, expected] of [[tags, 'v0.2.8'], [[...tags, { name: 'v0.10.0' }, { name: 'v0.9.1' }], 'v0.10.0']]) {
    const checker = createUpdateChecker({ dataDir: sandbox(t), fetchImpl: async url =>
      url.endsWith('/latest') ? new Response(null, { status: 404 }) : Response.json(items) })
    assert.equal((await checker.checkNow()).latestTag, expected)
  }
})

test('unpublished and invalid releases stay quiet, unsafe or missing links use the public fallback', async t => {
  for (const patch of [{ draft: true }, { prerelease: true }, { tag_name: 'v99.0.0-rc.2' }, { tag_name: 'dev' }]) {
    const checker = createUpdateChecker({ dataDir: sandbox(t), fetchImpl: async () => Response.json({ ...release, ...patch }) })
    const status = await checker.checkNow()
    assert.equal(status.latestVersion, null)
    assert.equal(status.updateAvailable, false)
  }
  for (const html_url of [undefined, 'javascript:alert(1)', 'https://example.com/']) {
    const status = await createUpdateChecker({ dataDir: sandbox(t), fetchImpl: async () => Response.json({ ...release, html_url }) }).checkNow()
    assert.equal(status.releaseUrl, releases + 'latest')
  }
})

test('HTTP, invalid JSON and network failures are sanitized and persist without a startup retry', async t => {
  for (const fail of [
    () => new Response('private details', { status: 403 }),
    () => new Response('private details'),
    () => { throw new Error('private details') },
  ]) {
    const dataDir = sandbox(t)
    let calls = 0
    const options = { dataDir, fetchImpl: async () => { calls++; return fail() } }
    const status = await createUpdateChecker(options).checkNow()
    assert.equal(status.updateAvailable, false)
    assert.ok(status.lastError)
    assert.doesNotMatch(readFileSync(join(dataDir, 'update-check.json'), 'utf8'), /private details|\bat .*\.mjs/)
    assert.deepEqual(await createUpdateChecker(options).checkNow(), status)
    assert.equal(calls, 1)
  }
})

test('5s timeout aborts the request and disabling cancels an in-flight check without caching it', async t => {
  for (const disable of [true, false]) {
    const time = fakeClock()
    let signal
    const checker = createUpdateChecker({ dataDir: sandbox(t), ...time, fetchImpl: (_, options) => {
      signal = options.signal
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    } })
    const pending = checker.checkNow()
    await time.advance(4999)
    assert.equal(signal.aborted, false)
    if (disable) checker.setEnabled(false)
    else await time.advance(1)
    const status = await pending
    assert.equal(signal.aborted, true)
    assert.equal(status.lastError, disable ? null : 'Timeout')
    assert.equal(status.checkedAt, disable ? null : 5000)
    assert.equal(status.updateAvailable, false)
  }
})

test('one deadline covers the release and tags even if a fetch implementation ignores abort', async t => {
  const time = fakeClock()
  let tagSignal
  const checker = createUpdateChecker({ dataDir: sandbox(t), ...time, fetchImpl: async (url, { signal }) => {
    if (url.endsWith('/latest')) {
      await time.advance(4000)
      return new Response(null, { status: 404 })
    }
    tagSignal = signal
    return new Promise(() => {})
  } })
  const pending = checker.checkNow()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tagSignal.aborted, false)
  await time.advance(1000)
  assert.equal(tagSignal.aborted, true)
  assert.equal((await pending).lastError, 'Timeout')
})

test('old settings migrate to enabled, opt-out survives later saves and a reopen', t => {
  const dataDir = sandbox(t)
  let db = openCoreDb({ dataDir })
  db.db.exec('ALTER TABLE settings DROP COLUMN update_check_enabled')
  db.close()
  assert.equal(readUpdateCheckEnabled(dataDir), true)
  db = openCoreDb({ dataDir })
  assert.equal(db.getSettings().updateCheckEnabled, true)
  db.updateSettings({ updateCheckEnabled: false })
  db.updateSettings({ retentionDays: 16 })
  db.close()
  db = openCoreDb({ dataDir })
  assert.equal(db.getSettings().updateCheckEnabled, false)
  db.close()
})

test('GET reads only, POST refresh obeys login and Origin, save-settings applies immediately', async t => {
  const dataDir = sandbox(t)
  let requests = 0
  const core = createCoreEngine({
    dataDir, updateFetch: async () => Response.json(++requests === 1 ? { tag_name: VERSION } : release),
  })
  const server = createStandaloneServer({ core })
  t.after(async () => { await server.close(); await core.dispose() })
  const { port } = await server.listen(0)
  const base = 'http://127.0.0.1:' + port
  const url = base + '/api/update-check'
  const refresh = (origin = base) => fetch(url + '/refresh', { method: 'POST', headers: { origin } })
  // Simulate a settings row committed before the wall clock moved backwards.
  let revision = Date.now() + 60_000
  core.db.db.prepare('UPDATE settings SET updated_at = ? WHERE id = 1').run(revision)
  const res = await fetch(url)
  assert.equal(res.status, 200)
  assert.equal(Number(res.headers.get('x-settings-updated-at')), revision)
  const before = await res.json()
  assert.equal(before.ok, true)
  assert.equal(before.checkedAt, null)
  assert.equal(before.latestVersion, null)
  assert.equal(before.enabled, true)
  assert.equal((await refresh('https://example.org')).status, 403)
  const save = async enabled => {
    const saved = await fetch(base + '/api/rpc/save-settings', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ input: { updateCheckEnabled: enabled } }),
    })
    const { settings, state } = (await saved.json()).result
    assert.equal(state.settings.updateCheckEnabled, enabled)
    assert.ok(settings.updatedAt > revision)
    revision = settings.updatedAt
    assert.equal(state.settings.updatedAt, revision)
    assert.equal((await core.dispatchRpc('get-state')).settings.updateCheckEnabled, enabled)
  }
  await save(false)
  assert.equal((await (await refresh()).json()).enabled, false)
  assert.equal(requests, 0)
  await save(true)
  const cached = await core.updateChecker.checkNow()
  assert.equal(cached.latestVersion, VERSION)
  assert.equal(cached.updateAvailable, false)
  assert.deepEqual(await (await fetch(url)).json(), { ok: true, ...cached })
  assert.equal(requests, 1)
  const checked = await refresh()
  assert.equal(checked.status, 200)
  assert.equal(Number(checked.headers.get('x-settings-updated-at')), revision)
  const result = await checked.json()
  assert.equal(result.latestTag, release.tag_name)
  assert.equal(result.updateAvailable, true)
  assert.deepEqual(await (await fetch(url)).json(), result)
  assert.equal(requests, 2)
  await setPasswordInDb(core.db, { username: 'admin', password: 'local example only', enable: true })
  assert.equal((await fetch(url)).status, 401)
  assert.equal((await refresh()).status, 401)
  assert.equal(requests, 2)
})

test('each workbench SSE subscription starts with the committed update switch and revision', async t => {
  const core = createCoreEngine({ dataDir: sandbox(t), updateFetch: async () => Response.json(release) })
  const server = createStandaloneServer({ core })
  t.after(async () => { await server.close(); await core.dispose() })
  const { port } = await server.listen(0)
  for (const updateCheckEnabled of [false, true]) {
    const { settings } = await core.dispatchRpc('save-settings', { updateCheckEnabled })
    const response = await new Promise((resolve, reject) => {
      httpGet({ host: '127.0.0.1', port, path: '/api/messages', agent: false, signal: AbortSignal.timeout(5000) },
        resolve).on('error', reject)
    })
    assert.equal(response.statusCode, 200)
    // A missing initial frame should expose this next event instead of waiting for a heartbeat.
    server.broadcast({ type: 'test.after-subscribe' })
    let text = ''
    let first
    for await (const chunk of response.setEncoding('utf8')) {
      text += chunk
      const match = /^data: (.+)\r?\n\r?\n/m.exec(text)
      if (match) { first = JSON.parse(match[1]); break }
    }
    assert.deepEqual(first, {
      type: 'core.settings.updated', data: { updateCheckEnabled, updatedAt: settings.updatedAt },
    })
  }
})

test('save-settings opt-out survives a failed state snapshot and blocks POST refresh', async t => {
  let requests = 0
  const events = []
  const core = createCoreEngine({
    dataDir: sandbox(t), updateFetch: async () => { requests++; return Response.json(release) },
    emitEvent: (type, data) => { if (type === 'core.settings.updated') events.push(data) },
  })
  const server = createStandaloneServer({ core })
  t.after(async () => { await server.close(); await core.dispose() })
  const { port } = await server.listen(0)
  const base = 'http://127.0.0.1:' + port
  const saved = await fetch(base + '/api/rpc/save-settings', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ input: { updateCheckEnabled: false }, view: { todoCursor: 'invalid-cursor' } }),
  })
  assert.equal(saved.status, 400)
  assert.equal(core.db.getSettings().updateCheckEnabled, false)
  assert.deepEqual(events, [{ updateCheckEnabled: false, updatedAt: core.db.getSettings().updatedAt }])
  await core.dispatchRpc('save-settings', { updateCheckEnabled: false, newTopicAutopilotDefault: false })
  assert.equal(events.length, 1, 'no switch event for an unchanged value')
  assert.equal((await core.dispatchRpc('get-state')).settings.updateCheckEnabled, false)
  const status = await (await fetch(base + '/api/update-check')).json()
  const refreshed = await (await fetch(base + '/api/update-check/refresh', {
    method: 'POST', headers: { origin: base },
  })).json()
  assert.equal(requests, 0)
  assert.equal(status.enabled, false)
  assert.equal(status.checkedAt, null)
  assert.deepEqual(refreshed, status)
})

// Limit the permission difference to the boot probe in each isolated child.
function mockBootProbe(canRead) {
  if (canRead === undefined) return ''
  return `
    import fs from 'node:fs'
    import cp from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    const probe = () => {
      if (!${canRead}) throw new Error('boot marker unavailable')
      return 'test-boot'
    }
    const read = fs.readFileSync
    fs.readFileSync = (path, ...args) =>
      path === '/proc/sys/kernel/random/boot_id' ? probe() : read(path, ...args)
    const exec = cp.execFileSync
    cp.execFileSync = (path, args, ...rest) =>
      path === '/usr/sbin/sysctl' && args?.includes('kern.bootsessionuuid') ? probe() : exec(path, args, ...rest)
    syncBuiltinESMExports()
  `
}

async function withUpdateProcesses(t, exercise, kernelCanReadBoot) {
  const root = sandbox(t)
  const dataDir = join(root, 'data')
  const attempts = join(root, 'kernel-fetch')
  const rollback = join(root, 'rollback')
  const [port, mcp] = await freePorts(2)
  const base = 'http://127.0.0.1:' + port
  const env = {
    ...process.env, INFINITE_CODE_HOME: root, HERMES_HOME: join(root, 'hermes'),
    INFINITE_CODE_SKIP_WEB_BUILD: '1', NODE_TEST_CONTEXT: undefined,
  }
  const args = ['main.mjs', '--data-dir', dataDir]
  // Only these child processes see the clock change. Their real timers keep running.
  const mock = (source, canReadBoot) => 'data:text/javascript,' + encodeURIComponent(`
    import { existsSync, readFileSync } from 'node:fs'
    ${mockBootProbe(canReadBoot)}
    const wallTime = Date.now
    const clockFile = ${JSON.stringify(rollback)}
    Date.now = () => {
      if (!existsSync(clockFile)) return wallTime()
      const fixed = readFileSync(clockFile, 'utf8')
      return fixed ? Number(fixed) : wallTime() - 60_000
    }
    ${source}
  `)
  const offline = mock(`
    import { writeFileSync } from 'node:fs'
    globalThis.fetch = async () => {
      writeFileSync(${JSON.stringify(attempts)}, 'unexpected fetch')
      throw new Error('offline')
    }
  `, kernelCanReadBoot)
  const cwd = new URL('../', import.meta.url)
  const kernel = spawn(process.execPath, ['--import', offline, ...args, '--no-engine', '--workspace', join(root, 'ws'),
    '--host', '127.0.0.1', '--port', String(port), '--mcp-port', String(mcp)], { cwd, env, stdio: 'ignore' })
  function cli(tag) {
    const stub = mock(`
      let calls = 0
      globalThis.fetch = async () => {
        if (++calls > 1 || !${Boolean(tag)}) process.exit(42)
        return Response.json({ tag_name: ${JSON.stringify(tag)} })
      }
    `, kernelCanReadBoot === undefined ? undefined : !kernelCanReadBoot)
    const run = spawnSync(process.execPath, ['--import', stub, ...args, '--check-update', '--json'],
      { cwd, env, encoding: 'utf8', timeout: 10000 })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout)
  }
  const status = async () => (await fetchBounded(base + '/api/update-check')).json()
  try {
    await waitFor(async () => (await status()).enabled, 'kernel ready')
    await exercise({ dataDir, attempts, rollback, base, cli, status })
  } finally {
    await stop(kernel)
  }
}

test('resident kernel and real CLI share the startup cache, manual throttle and later updates', t =>
  withUpdateProcesses(t, async ({ dataDir, attempts, rollback, base, cli, status }) => {
    const first = cli('v0.2.6')
    assert.equal(first.latestTag, 'v0.2.6')
    await sleep(10_500)
    assert.equal(existsSync(attempts), false, 'startup must re-read the CLI cache without a prior GET')
    assert.deepEqual(await status(), { ok: true, ...first })
    assert.deepEqual(cli(), first, 'a second CLI must reuse the first manual result')
    const post = await fetchBounded(base + '/api/update-check/refresh', { method: 'POST', headers: { origin: base } })
    assert.deepEqual(await post.json(), { ok: true, ...first })
    assert.equal(existsSync(attempts), false)
    await sleep(Math.max(0, first.checkedAt + 30_100 - Date.now()))
    const next = cli('v0.2.8')
    assert.equal(next.latestTag, 'v0.2.8')
    assert.deepEqual(await status(), { ok: true, ...next })
    assert.equal(existsSync(attempts), false)
    writeFileSync(rollback, '')
    const afterRollback = cli('v0.2.9')
    assert.ok(afterRollback.checkedAt < next.checkedAt)
    assert.equal(afterRollback.latestTag, 'v0.2.9')
    assert.deepEqual(await status(), { ok: true, ...afterRollback })
    const refresh = await fetchBounded(base + '/api/update-check/refresh', { method: 'POST', headers: { origin: base } })
    assert.deepEqual(await refresh.json(), { ok: true, ...afterRollback })
    assert.deepEqual(cli(), afterRollback)
    await sleep(4100)
    assert.equal(existsSync(attempts), false, 'no kernel fetch during the shared manual window')
    assert.deepEqual(await status(), { ok: true, ...afterRollback })

    // Pin both instants so even a slow CLI startup cannot consume the 3s rollback.
    writeFileSync(rollback, String(afterRollback.checkedAt - 3000))
    const started = performance.now()
    const replacement = cli('v0.2.10')
    const readRev = () => JSON.parse(readFileSync(join(dataDir, 'update-check.json'), 'utf8')).rev
    const rev = readRev()
    assert.ok(rev)
    assert.equal(replacement.latestTag, 'v0.2.10')
    assert.equal(replacement.checkedAt, afterRollback.checkedAt - 3000)
    writeFileSync(rollback, String(replacement.checkedAt + 3310))
    assert.deepEqual(await status(), { ok: true, ...replacement }, 'first GET after catch-up')
    const again = await fetchBounded(base + '/api/update-check/refresh', { method: 'POST', headers: { origin: base } })
    assert.deepEqual(await again.json(), { ok: true, ...replacement })
    assert.deepEqual(cli(), replacement)
    assert.equal(existsSync(attempts), false, 'no kernel request after catch-up')

    // Correct the full minute immediately. Only the wall clock has advanced.
    writeFileSync(rollback, String(replacement.checkedAt + 60_100))
    assert.deepEqual(await status(), { ok: true, ...replacement })
    const corrected = await fetchBounded(base + '/api/update-check/refresh', { method: 'POST', headers: { origin: base } })
    assert.equal(existsSync(attempts), false, 'clock correction must not cause a kernel fetch')
    assert.deepEqual(await corrected.json(), { ok: true, ...replacement })
    assert.deepEqual(cli(), replacement)
    assert.ok(performance.now() - started < 30_000)
    assert.equal(readRev(), rev, 'neither process rewrote the shared record')
  }))

for (const kernelCanReadBoot of [true, false]) {
  test(`manual throttle after clock correction when only the ${kernelCanReadBoot ? 'kernel' : 'CLI'} can read the boot marker`, t =>
    withUpdateProcesses(t, async ({ dataDir, attempts, rollback, base, cli, status }) => {
      const cache = () => JSON.parse(readFileSync(join(dataDir, 'update-check.json'), 'utf8'))
      const wall = Date.now()
      writeFileSync(rollback, String(wall - 60_000))
      const started = performance.now()
      const fresh = cli('v0.2.8')
      const { rev, lastManualClock } = cache()
      assert.ok(rev)
      assert.equal(fresh.latestTag, 'v0.2.8')
      assert.equal(fresh.checkedAt, wall - 60_000)
      if (['darwin', 'linux'].includes(process.platform)) assert.equal(lastManualClock.boot === null, kernelCanReadBoot)
      writeFileSync(rollback, String(wall))
      assert.deepEqual(await status(), { ok: true, ...fresh })
      const post = await fetchBounded(base + '/api/update-check/refresh', { method: 'POST', headers: { origin: base } })
      assert.equal(existsSync(attempts), false, 'no kernel request during the CLI manual window')
      assert.deepEqual(await post.json(), { ok: true, ...fresh })
      assert.deepEqual(cli(), fresh)
      assert.ok(performance.now() - started < 30_000)
      assert.equal(cache().rev, rev, 'no rewrite after clock correction')
    }, kernelCanReadBoot))
}

test('CLI uses the same checker, respects disabled settings and exits without starting the workbench', t => {
  // No web bundle, build scripts, engine manifests or dependencies are available in this copy.
  const root = sandbox(t)
  for (const file of ['main.mjs', 'package.json', 'src']) {
    cpSync(new URL('../' + file, import.meta.url), join(root, file), { recursive: true })
  }
  const dataDir = sandbox(t)
  function run(source, json = true, dir = dataDir) {
    const mock = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = async () => { ' + source + ' }')
    const args = ['--import', mock, 'main.mjs', '--data-dir', dir, '--check-update']
    if (json) args.push('--json')
    return spawnSync(process.execPath, args, {
      cwd: root, encoding: 'utf8', timeout: 10000, env: { ...process.env, INFINITE_CODE_HOME: dataDir },
    })
  }
  const ok = run('return Response.json(' + JSON.stringify(release) + ')')
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(JSON.parse(ok.stdout).updateAvailable, true)
  assert.equal(existsSync(join(dataDir, DB_FILENAME)), false)
  assert.equal(existsSync(join(dataDir, 'kernel.sqlite')), false)
  const human = run('return Response.json({tag_name: ' + JSON.stringify(VERSION) + '})', false, sandbox(t))
  assert.equal(human.status, 0)
  assert.match(human.stdout, /已是最新/)
  const bad = run('throw new Error("offline")', true, sandbox(t))
  assert.equal(bad.status, 1)
  assert.equal(JSON.parse(bad.stdout).lastError, 'Network error')
  const db = openCoreDb({ dataDir })
  db.updateSettings({ updateCheckEnabled: false })
  db.close()
  const disabled = run('process.exit(42)')
  assert.equal(JSON.parse(disabled.stdout).enabled, false)
  assert.equal(JSON.parse(disabled.stdout).lastError, null)
  assert.equal(disabled.status, 0)
  writeFileSync(join(dataDir, DB_FILENAME), 'unreadable setting')
  const unreadable = run('process.exit(42)')
  assert.equal(unreadable.status, 1, 'unknown preference must fail closed')
  assert.equal(JSON.parse(unreadable.stdout).enabled, false)
})

test('sidebar and settings include localized update actions, status and manual instructions', () => {
  for (const id of ['badge', 'title', 'automatic', 'refresh', 'available', 'current', 'unchecked', 'failed', 'release', 'instructions']) {
    for (const dictionary of [zh, en]) assert.ok(dictionary['updates.' + id]?.trim(), id)
  }
  for (const dictionary of [zh, en]) assert.match(dictionary['updates.instructions'], /git pull/)
})
