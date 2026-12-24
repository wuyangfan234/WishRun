// @tier unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createQuotaAutoRefresh, mergeQuotaRows } from '../frontend/src/lib/quota-auto-refresh.js'

const minute = 60_000
function harness(t, interval, refresh) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = new EventTarget()
  page.visibilityState = 'visible'
  const lock = { generation: 0, busy: false }
  const calls = []
  const results = []
  const errors = []
  let dispose
  function change(intervalMin) {
    dispose?.()
    dispose = createQuotaAutoRefresh({
      intervalMin, lock, page,
      refresh: () => {
        calls.push(intervalMin)
        return refresh?.() ?? intervalMin
      },
      onSuccess: result => results.push(result),
      onError: error => errors.push(error.message),
    })
  }
  change(interval)
  t.after(() => dispose?.())
  return {
    change, calls, results, errors, page,
    async tick(ms) { t.mock.timers.tick(ms); await Promise.resolve() },
    visibility(value) {
      page.visibilityState = value
      page.dispatchEvent(new Event('visibilitychange'))
    },
  }
}

test('#126 disabled and not yet loaded never schedule', async t => {
  const h = harness(t, undefined)
  for (const value of [0, 4, 31, '5']) {
    await h.tick(60 * minute)
    h.change(value)
  }
  await h.tick(60 * minute)
  assert.deepEqual(h.calls, [])
})

for (const n of [5, 30]) test(`#126 ${n} minute boundary repeats until disabled`, async t => {
  const h = harness(t, n)
  await h.tick(n * minute - 1)
  assert.deepEqual(h.calls, [])
  await h.tick(1)
  await h.tick(n * minute)
  h.change(0)
  await h.tick(60 * minute)
  assert.deepEqual(h.results, [n, n])
})

test('#126 hidden pauses and resume waits a full interval without catch-up', async t => {
  const h = harness(t, 5)
  await h.tick(4 * minute)
  h.visibility('hidden')
  await h.tick(90 * minute)
  h.visibility('visible')
  await h.tick(5 * minute - 1)
  assert.deepEqual(h.calls, [])
  await h.tick(1)
  assert.deepEqual(h.results, [5])
  h.page.visibilityState = 'hidden' // timer fires before visibilitychange delivery
  await h.tick(5 * minute)
  assert.deepEqual(h.calls, [5])
})

test('#126 one pending request across ticks and 15 to 5 change, stale success discarded', async t => {
  const pending = Promise.withResolvers()
  const h = harness(t, 15, () => pending.promise)
  await h.tick(15 * minute)
  await h.tick(15 * minute)
  h.change(5)
  await h.tick(5 * minute)
  assert.deepEqual(h.calls, [15])
  pending.resolve('done')
  await Promise.resolve()
  assert.deepEqual(h.results, [])
  await h.tick(5 * minute)
  assert.deepEqual(h.calls, [15, 5])
  assert.deepEqual(h.results, ['done'])
})

test('#126 disabling discards late error and next active failure releases lock', async t => {
  const pending = Promise.withResolvers()
  const h = harness(t, 5, () => pending.promise)
  await h.tick(5 * minute)
  h.change(0)
  pending.reject(Error('offline'))
  await Promise.resolve()
  assert.deepEqual(h.errors, [])
  h.change(5)
  await h.tick(5 * minute)
  await h.tick(5 * minute)
  assert.deepEqual(h.errors, ['offline', 'offline'])
})

const probe = checkedAt => ({ id: 'a', checkedAt, balance: String(checkedAt) })
const row = at => ({ id: 'a', lastCheckedAt: at, status: probe(at) })
test('#126 manual then automatic replaces old probe, stale snapshot keeps newer data', () => {
  const manual = mergeQuotaRows([row(1)], { probes: [probe(2)] })
  assert.deepEqual(manual, [row(2)])
  const automatic = mergeQuotaRows(manual, { providers: [row(2)], probes: [probe(3)] })
  assert.deepEqual(automatic, [row(3)])
  assert.deepEqual(mergeQuotaRows([row(1)], { providers: automatic }), automatic)
  assert.deepEqual(mergeQuotaRows(automatic, { providers: [row(4)], probes: [probe(2)] }), [row(4)])
})

for (const first of [2, 4]) test(`#126 interleaved manual and auto, manual timestamp ${first}`, async t => {
  const pending = Promise.withResolvers()
  const h = harness(t, 5, () => pending.promise)
  await h.tick(5 * minute)
  const manual = mergeQuotaRows([row(1)], { probes: [probe(first)] })
  pending.resolve({ probes: [probe(3)] })
  await Promise.resolve()
  assert.deepEqual(mergeQuotaRows(manual, h.results[0]), [row(Math.max(first, 3))])
})
