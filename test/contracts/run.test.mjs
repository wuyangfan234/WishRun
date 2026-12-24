// @tier integration @area runtime server
// Contract face 2/7 — host.sessions.run (wait:false / wait:true) and the per-session serial queue.
// Historical contract origin (archived / 历史契约来源（已归档），非现役依赖): legacy plugin docs/HOST_API.md:44 「默认 wait=false，返回 accepted/queued 的 session_id、可用 run_id/queue_id；
// wait=true 返回终态结果」; orchestrator.mjs:3546,7114 read `launched.run_id || launched.queue_id`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeContractKernel, waitFor } from './helpers.mjs'

const TERMINAL = new Set(['completed', 'failed', 'stopped'])

test('run wait:false on an idle session → status accepted + session_id + run_id, before any event lands', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'accepted' })
    const res = await k.sessions.run(id, 'hello', { wait: false })
    assert.equal(res.status, 'accepted')
    assert.equal(res.session_id, id)
    assert.match(res.run_id, /\S/)
    assert.equal(k.events.length, 0, 'the caller gets its answer before chat.run.started is emitted')
    await waitFor(() => k.of('chat.run.started', res.run_id).length === 1, { label: 'started' })
    k.adapter.complete()
    await waitFor(() => k.of('chat.run.completed', res.run_id).length === 1, { label: 'completed' })
  } finally { await k.close() }
})

test('run wait:false on a busy session → status queued + session_id + run_id + queue_id; chat.run.queued carries the same ids', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'queued' })
    const first = await k.sessions.run(id, 'one')
    await waitFor(async () => (await k.sessions.get(id)).is_running, { label: 'first running' })
    const second = await k.sessions.run(id, 'two', { wait: false })
    assert.equal(second.status, 'queued')
    assert.equal(second.session_id, id)
    assert.match(second.run_id, /\S/)
    assert.match(second.queue_id, /\S/)
    assert.notEqual(second.run_id, first.run_id)
    const [queued] = k.of('chat.run.queued', second.run_id)
    assert.ok(queued, 'chat.run.queued emitted for the queued run')
    assert.equal(queued.data.session_id, id)
    assert.equal(queued.data.queue_id, second.queue_id)
    k.adapter.complete()
    await waitFor(() => k.adapter.prompts.length === 2, { label: 'second picked up' })
    k.adapter.complete()
    await waitFor(() => k.of('chat.run.completed', second.run_id).length === 1, { label: 'second completed' })
  } finally { await k.close() }
})

test('run: one session never has two prompts in flight; runs execute in submission order', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'serial' })
    const ids = []
    ids.push((await k.sessions.run(id, 'p1')).run_id)
    await waitFor(() => k.adapter.prompts.length === 1)
    ids.push((await k.sessions.run(id, 'p2')).run_id)
    ids.push((await k.sessions.run(id, 'p3')).run_id)
    for (let i = 0; i < 3; i++) {
      await waitFor(() => k.adapter.heldCount === 1, { label: `prompt ${i + 1} held` })
      k.adapter.complete()
      await waitFor(() => k.of('chat.run.completed', ids[i]).length === 1, { label: `run ${i + 1} completed` })
    }
    assert.equal(k.adapter.maxInFlight, 1, 'serial queue: at most one prompt in flight per session')
    assert.deepEqual(k.adapter.prompts.map(p => p.text), ['p1', 'p2', 'p3'])
    const order = k.events.map(e => e.event).filter(e => e.type === 'chat.run.completed').map(e => e.data.run_id)
    assert.deepEqual(order, ids)
  } finally { await k.close() }
})

test('run wait:true → resolves only with a terminal result (completed, with usage)', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'wait' })
    let settled = false
    const pending = k.sessions.run(id, 'wait for me', { wait: true }).then(r => { settled = true; return r })
    await waitFor(() => k.adapter.heldCount === 1, { label: 'prompt held' })
    await new Promise(r => setTimeout(r, 300))
    assert.equal(settled, false, 'wait:true must not resolve while the run is still going')
    k.adapter.complete()
    const res = await pending
    assert.ok(TERMINAL.has(res.status))
    assert.equal(res.status, 'completed')
    assert.equal(res.session_id, id)
    assert.match(res.run_id, /\S/)
    assert.equal(res.usage.inputTokens, 10)
    assert.equal(res.usage.isEstimated, false)
  } finally { await k.close() }
})

test('run wait:true → a harness error resolves as status failed with the error text', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'wait fail' })
    const pending = k.sessions.run(id, 'boom', { wait: true })
    await waitFor(() => k.adapter.heldCount === 1)
    k.adapter.fail(id, 'harness exploded')
    const res = await pending
    assert.equal(res.status, 'failed')
    assert.match(res.error, /harness exploded/)
    assert.equal(k.of('chat.run.failed', res.run_id).length, 1)
  } finally { await k.close() }
})

test('run: unknown session rejects with 404 and records nothing', async () => {
  const k = makeContractKernel()
  try {
    assert.throws(() => k.kernel.runtime.run('kernel-missing', 'x'), err => err.status === 404)
    await assert.rejects(() => k.sessions.run('kernel-missing', 'x'), err => err.status === 404)
    assert.equal(k.events.length, 0)
  } finally { await k.close() }
})
