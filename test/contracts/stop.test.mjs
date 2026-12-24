// @tier integration @area runtime server
// Contract face 4/7 — host.sessions.stop: every affected run_id gets exactly one terminal, on both channels.
// Historical contract origin (archived / 历史契约来源（已归档），非现役依赖): legacy plugin src/server/run-end-queue.mjs:13 (RUN_END_TYPES = chat.run.completed/failed/stopped) settles a run on
// its business terminal; src/client/App.jsx:912 ends the live view on run.completed/run.failed/abort.completed/abort.
// Locks G1 (stopped → abort.completed on the connect stream) and G5 (queued runs dropped by stop get a terminal).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connectRecorder, makeContractKernel, waitFor } from './helpers.mjs'
import { TERMINAL_CONNECT_EVENTS, TERMINAL_PLUGIN_EVENTS } from '../../src/session-runtime.mjs'

const terminalsOf = (k, runId) => k.events.map(e => e.event).filter(e => TERMINAL_PLUGIN_EVENTS.includes(e.type) && e.data.run_id === runId)
const connectTerminalsOf = (frames, runId) => frames.filter(f => TERMINAL_CONNECT_EVENTS.includes(f.event) && f.run_id === runId)

test('stop (active run): one chat.run.stopped, one abort.completed on connect, no completed, no run.stopped (G1)', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'stop active' })
    const rec = await connectRecorder(k.sessions, id)
    const r = await k.sessions.run(id, 'long')
    await waitFor(() => k.adapter.heldCount === 1)
    const res = await k.sessions.stop(id)
    assert.equal(res.ok, true)
    assert.equal(res.stopped, true)
    await waitFor(() => terminalsOf(k, r.run_id).length === 1, { label: 'stopped' })
    await new Promise(r2 => setTimeout(r2, 50))
    assert.deepEqual(terminalsOf(k, r.run_id).map(e => e.type), ['chat.run.stopped'])
    assert.deepEqual(connectTerminalsOf(rec.frames, r.run_id).map(f => f.event), ['abort.completed'])
    assert.ok(!rec.names().includes('run.stopped'), 'run.stopped is not a terminal the plugin page knows (App.jsx:912)')
    assert.equal((await k.sessions.get(id)).is_running, false)
    rec.handle.close()
  } finally { await k.close() }
})

test('stop (queued runs): each queued run_id gets exactly one chat.run.stopped and one abort.completed (G5)', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'stop queued' })
    const rec = await connectRecorder(k.sessions, id)
    const active = await k.sessions.run(id, 'a')
    await waitFor(() => k.adapter.heldCount === 1)
    const q1 = await k.sessions.run(id, 'q1')
    const q2 = await k.sessions.run(id, 'q2')
    assert.deepEqual([q1.status, q2.status], ['queued', 'queued'])
    assert.equal((await k.sessions.get(id)).queue_length, 2)

    await k.sessions.stop(id)
    for (const r of [active, q1, q2]) {
      await waitFor(() => terminalsOf(k, r.run_id).length >= 1, { label: `terminal for ${r.run_id}` })
    }
    await new Promise(r2 => setTimeout(r2, 100))
    for (const r of [active, q1, q2]) {
      assert.deepEqual(terminalsOf(k, r.run_id).map(e => e.type), ['chat.run.stopped'], `exactly one business terminal for ${r.run_id}`)
      assert.deepEqual(connectTerminalsOf(rec.frames, r.run_id).map(f => f.event), ['abort.completed'], `exactly one connect terminal for ${r.run_id}`)
      assert.equal(terminalsOf(k, r.run_id)[0].data.session_id, id)
    }
    assert.equal(k.adapter.prompts.length, 1, 'queued runs never reach the harness after stop')
    assert.equal((await k.sessions.get(id)).queue_length, 0)

    // A second stop finds nothing left and emits nothing more.
    const again = await k.sessions.stop(id)
    assert.equal(again.stopped, false)
    await new Promise(r2 => setTimeout(r2, 50))
    for (const r of [active, q1, q2]) assert.equal(terminalsOf(k, r.run_id).length, 1)
    rec.handle.close()
  } finally { await k.close() }
})

test('stop: a queued wait:true caller resolves with status stopped instead of waiting forever (G5)', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'stop wait' })
    await k.sessions.run(id, 'a')
    await waitFor(() => k.adapter.heldCount === 1)
    const waiting = k.sessions.run(id, 'queued and waited on', { wait: true })
    await waitFor(() => k.of('chat.run.queued').length === 1)
    await k.sessions.stop(id)
    const res = await waiting
    assert.equal(res.status, 'stopped')
    assert.equal(res.session_id, id)
  } finally { await k.close() }
})

test('stop: the session accepts and runs new work afterwards', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'stop then run' })
    await k.sessions.run(id, 'a')
    await waitFor(() => k.adapter.heldCount === 1)
    await k.sessions.stop(id)
    await waitFor(async () => !(await k.sessions.get(id)).is_running)
    const next = await k.sessions.run(id, 'b')
    assert.equal(next.status, 'accepted')
    await waitFor(() => k.adapter.heldCount === 1)
    k.adapter.complete()
    await waitFor(() => k.of('chat.run.completed', next.run_id).length === 1)
  } finally { await k.close() }
})
