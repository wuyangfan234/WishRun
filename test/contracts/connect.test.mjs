// @tier integration @area runtime server
// Contract face 5/7 — host.sessions.connect: first frame, handle shape, live stream names.
// Historical contract origin (archived / 历史契约来源（已归档），非现役依赖): legacy plugin src/server/orchestrator.mjs:1327-1356 (liveness probe resolves on the first `resumed` and reads
// isWorking/runStartedAt/queueLength), src/client/App.jsx:880-912 (resumed, message.created, terminal set),
// src/client/stream-events.js:377,451 (message.delta reads delta|text; usage.updated / run.usage.updated);
// docs/STUDIO_RETURNS.md 「HostSession：sessionId、run、stop、resume、queue、interactions、close」.
// Locks G1 (abort.completed) and G3 (usage.updated with isEstimated) on the connect stream.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connectRecorder, makeContractKernel, waitFor } from './helpers.mjs'

test('connect: the first frame is `resumed` with isWorking:false, delivered before connect() returns', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'idle connect' })
    const frames = []
    const handle = await k.sessions.connect(id, evt => frames.push(evt))
    assert.ok(frames.length >= 1, 'resumed is delivered synchronously, the 1.8 s probe never has to wait')
    const [first] = frames
    assert.equal(first.event, 'resumed')
    assert.equal(first.session_id, id)
    assert.equal(first.isWorking, false)
    assert.equal(first.runStartedAt, 0)
    assert.equal(first.queueLength, 0)
    handle.close()
  } finally { await k.close() }
})

test('connect mid-run: resumed reports isWorking:true, runStartedAt and queueLength', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'busy connect' })
    await k.sessions.run(id, 'a')
    await waitFor(() => k.adapter.heldCount === 1)
    await k.sessions.run(id, 'b')
    const rec = await connectRecorder(k.sessions, id)
    const [first] = rec.frames
    assert.equal(first.event, 'resumed')
    assert.equal(first.isWorking, true)
    assert.ok(first.runStartedAt > 0 && first.runStartedAt <= Date.now())
    assert.equal(first.queueLength, 1)
    rec.handle.close()
    await k.sessions.stop(id)
  } finally { await k.close() }
})

test('connect handle: has sessionId/run/stop/resume/queue/interactions/close; close() ends delivery only', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'handle' })
    const rec = await connectRecorder(k.sessions, id)
    const h = rec.handle
    assert.equal(h.sessionId, id)
    for (const fn of ['run', 'stop', 'resume', 'close']) assert.equal(typeof h[fn], 'function', `handle.${fn}`)
    assert.equal(typeof h.queue.insert, 'function')
    assert.equal(typeof h.queue.cancel, 'function')
    assert.equal(typeof h.interactions.approve, 'function')
    assert.equal(typeof h.interactions.clarify, 'function')

    await h.run('via handle')
    await waitFor(() => rec.names().includes('run.started'), { label: 'run.started via handle' })
    h.close()
    h.close() // idempotent
    const seen = rec.frames.length
    k.adapter.complete()
    await waitFor(async () => !(await k.sessions.get(id)).is_running, { label: 'run ended' })
    assert.equal(rec.frames.length, seen, 'no frame after close()')
    assert.equal(k.of('chat.run.completed').length, 1, 'closing the subscription does not stop the run')
  } finally { await k.close() }
})

test('connect stream of a completed run: names the plugin page consumes, usage.updated carries isEstimated (G3)', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'stream' })
    const rec = await connectRecorder(k.sessions, id)
    const r = await k.sessions.run(id, 'go')
    await waitFor(() => k.adapter.heldCount === 1)
    k.adapter.complete()
    await waitFor(() => rec.names().includes('run.completed'))
    const forRun = rec.frames.filter(f => f.run_id === r.run_id)
    assert.deepEqual(forRun.map(f => f.event), ['run.started', 'message.start', 'message.delta', 'message.completed', 'usage.updated', 'run.completed'])
    for (const f of rec.frames) assert.equal(f.session_id, id, `${f.event} carries session_id`)
    assert.ok(!rec.names().includes('run.usage'), 'run.usage is not read by stream-events.js:451')
    const usage = forRun.find(f => f.event === 'usage.updated').usage
    assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.isEstimated], [10, 2, false])
    const delta = forRun.find(f => f.event === 'message.delta')
    assert.equal(typeof delta.text, 'string')
    assert.deepEqual([delta.turn_id, delta.segment, delta.offset], [r.run_id, 0, 0])
    assert.equal(rec.names().filter(n => n === 'run.completed').length, 1, 'connect terminal once')
    rec.handle.close()
  } finally { await k.close() }
})

test('connect stream of a failed run: exactly one run.failed with the error text', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'stream fail' })
    const rec = await connectRecorder(k.sessions, id)
    const r = await k.sessions.run(id, 'go')
    await waitFor(() => k.adapter.heldCount === 1)
    k.adapter.fail(id, 'kaput')
    await waitFor(() => rec.names().includes('run.failed'))
    const failed = rec.frames.filter(f => f.event === 'run.failed' && f.run_id === r.run_id)
    assert.equal(failed.length, 1)
    assert.match(failed[0].error, /kaput/)
    assert.ok(!rec.names().includes('run.completed'))
    rec.handle.close()
  } finally { await k.close() }
})
