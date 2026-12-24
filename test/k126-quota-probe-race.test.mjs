// @tier integration @area quota
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { refreshQuotaMonitors } from '../src/core/quota-engine.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const id = 'meter'
const config = { id, provider: 'custom', label: 'Meter', baseUrl: 'https://quota.invalid/balance' }
const single = core => core.dispatchRpc('refresh-quota-provider', { id })
const bulk = core => core.dispatchRpc('refresh-all-quotas')

// Only the remote transport and clock are simulated. Seed one row directly so
// the empty-catalog defaults never trigger local discovery or external requests.
function setup(t, seed = {}) {
  const dataDir = makeTempRoot('ic-q-race-')
  const core = createOrchestrator({ dataDir, workspaceDir: dataDir, startupRecovery: false, drainOnStartup: false })
  t.after(() => {
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  core.db.saveQuotaProvider({ ...config, ...seed })
  const queue = []
  t.mock.method(globalThis, 'fetch', url => {
    assert.equal(url, config.baseUrl)
    const deferred = Promise.withResolvers()
    queue.push(deferred)
    return deferred.promise
  })
  function start(call) {
    const result = call(core)
    const request = queue.shift()
    assert.ok(request, 'probe must reach transport without waiting for the other probe')
    return (balance, status = 200) => {
      request.resolve(Response.json({ balance }, { status }))
      return result
    }
  }
  return { core, dataDir, start, requests: queue }
}

for (const [name, call] of [['core bulk', bulk], ['workbench bulk', refreshQuotaMonitors]]) {
  test(`#126 ${name} returning after manual refresh keeps ¥20 across SQLite reopen`, async t => {
    const { core, dataDir, start } = setup(t)
    const automatic = start(call)
    t.mock.timers.tick(10)
    const manual = await start(single)('¥20')
    assert.equal(manual.probe.balance, '¥20')
    assert.equal(manual.probe.checkedAt, 1010)
    const late = await automatic('¥10')
    assert.deepEqual(late.probes, [manual.probe])
    assert.deepEqual(late.providers, [manual.provider])
    assert.equal('configVersion' in manual.provider, false)
    const stored = core.db.getQuotaProvider(id)
    assert.deepEqual(stored.status, manual.probe)
    assert.equal(stored.lastCheckedAt, 1010)
    core.dispose()
    const reopened = openCoreDb({ dataDir })
    try {
      assert.deepEqual(reopened.getQuotaProvider(id), stored)
    } finally { reopened.close() }
  })
}

for (const [name, call] of [['single', single], ['bulk', bulk], ['workbench', refreshQuotaMonitors]]) {
  test(`#126 ${name} ignores deletion and same-ID recreation in the same millisecond`, async t => {
    const { core, start } = setup(t)
    const pending = start(call)
    await core.dispatchRpc('delete-quota-provider', { id })
    const deleted = await pending('¥10')
    assert.equal(core.db.getQuotaProvider(id), undefined)
    if (call === single) assert.deepEqual(deleted, { probe: null })
    else assert.deepEqual(deleted.probes, [])

    const before = core.db.saveQuotaProvider(config)
    const stale = start(call)
    await core.dispatchRpc('delete-quota-provider', { id })
    const after = core.db.saveQuotaProvider(config)
    assert.equal(before.createdAt, after.createdAt)
    const result = await stale('¥5')
    assert.deepEqual(core.db.getQuotaProvider(id), after)
    assert.ok(!JSON.stringify(result).includes('¥5'))
  })
}

test('#126 workbench bulk reports the committed snapshot even when another monitor finishes later', async t => {
  const { core, requests } = setup(t)
  t.mock.timers.tick(1)
  core.db.saveQuotaProvider({ ...config, id: 'slow' })
  const pending = refreshQuotaMonitors(core)
  assert.equal(requests.length, 2)
  requests[0].resolve(Response.json({ balance: '¥10' }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(core.db.getQuotaProvider(id).status.balance, '¥10')
  t.mock.timers.tick(10)
  const manual = single(core)
  requests[2].resolve(Response.json({ balance: '¥20' }))
  const latest = await manual
  requests[1].resolve(Response.json({ balance: '¥30' }))
  const batch = await pending
  assert.deepEqual(batch.probes.find(p => p.id === id), latest.probe)
  assert.deepEqual(batch.providers.find(p => p.id === id), latest.provider)
})

test('#126 error merges the latest committed balance, then a fresh result clears stale', async t => {
  const { core, start } = setup(t)
  const older = start(bulk)
  t.mock.timers.tick(10)
  const newer = start(single)
  await older('¥20')
  const failed = await newer('', 503)
  assert.equal(failed.probe.status, 'error')
  assert.equal(failed.probe.stale, true)
  assert.equal(failed.probe.balance, '¥20')
  assert.equal(failed.probe.lastValidCheckedAt, 1000)
  assert.deepEqual(failed.probe, core.db.getQuotaProvider(id).status)
  t.mock.timers.tick(10)
  const recovered = await start(single)('¥30')
  assert.equal(recovered.probe.balance, '¥30')
  assert.equal(recovered.probe.stale, undefined)
})

for (const [checkedAt, lastCheckedAt] of [[1010, 1], [1, 1010], [1000, 1000]]) {
  test(`#126 protects checkedAt=${checkedAt} and lastCheckedAt=${lastCheckedAt}`, async t => {
    const { core, start } = setup(t, { status: { id, status: 'ok', balance: '¥20', checkedAt }, lastCheckedAt })
    const stored = core.db.getQuotaProvider(id)
    const result = await start(single)('¥10')
    assert.deepEqual(result.probe, stored.status)
    assert.deepEqual(core.db.getQuotaProvider(id), stored)
  })
}
