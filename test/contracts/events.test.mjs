// @tier integration @area runtime server
// Contract face 6/7 — business events on the runtime event bus ('chat.*') and native orchestrator consumption.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { makeContractKernel, readHostEventFields, waitFor } from './helpers.mjs'
import { CONNECT_EVENTS, PLUGIN_EVENTS, TERMINAL_CONNECT_EVENTS, TERMINAL_PLUGIN_EVENTS } from '../../src/session-runtime.mjs'

test('events: every chat.* event has the Event shape and data.session_id of its own session', async () => {
  const k = makeContractKernel()
  try {
    const a = await k.sessions.create({ title: 'A' })
    const b = await k.sessions.create({ title: 'B' })
    const ra = await k.sessions.run(a.id, 'for A')
    const rb = await k.sessions.run(b.id, 'for B')
    await waitFor(() => k.adapter.heldCount === 2, { label: 'both sessions running' })
    k.adapter.complete(b.id)
    k.adapter.complete(a.id)
    await waitFor(() => k.of('chat.run.completed').length === 2)
    const runSession = new Map([[ra.run_id, a.id], [rb.run_id, b.id]])
    assert.ok(k.events.length >= 8)
    for (const { event, run } of k.events) {
      assert.equal(event.channel, 'business')
      assert.match(event.id, /\S/)
      assert.match(event.type, /^chat\./)
      assert.equal(typeof event.timestamp, 'number')
      assert.ok(event.timestamp > 1e12, 'event.timestamp is milliseconds')
      assert.equal(event.identity.userId, 1)
      assert.equal(event.data.session_id, runSession.get(event.data.run_id), `${event.type} → session of its run`)
      if (event.payload) assert.equal(event.payload.session_id, event.data.session_id)
      assert.equal(readHostEventFields(event).sessionId, event.data.session_id, 'orchestrator resolves the same session')
      assert.ok(run?.signal instanceof AbortSignal, 'each delivery gets a RunContext signal')
    }
  } finally { await k.close() }
})

test('events: chat.run.completed / failed / stopped — exactly one per run_id, never two kinds for one run', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'terminals' })
    const done = await k.sessions.run(id, 'ok')
    await waitFor(() => k.adapter.heldCount === 1)
    k.adapter.complete()
    await waitFor(() => k.of('chat.run.completed', done.run_id).length === 1)

    const bad = await k.sessions.run(id, 'bad')
    await waitFor(() => k.adapter.heldCount === 1)
    k.adapter.fail(id)
    await waitFor(() => k.of('chat.run.failed', bad.run_id).length === 1)

    const cut = await k.sessions.run(id, 'cut')
    await waitFor(() => k.adapter.heldCount === 1)
    const queued = await k.sessions.run(id, 'never runs')
    await k.sessions.stop(id)
    await waitFor(() => k.of('chat.run.stopped').length === 2)
    await new Promise(r => setTimeout(r, 100))

    const terminals = k.events.map(e => e.event).filter(e => TERMINAL_PLUGIN_EVENTS.includes(e.type))
    const byRun = new Map()
    for (const e of terminals) byRun.set(e.data.run_id, [...(byRun.get(e.data.run_id) || []), e.type])
    assert.deepEqual(Object.fromEntries(byRun), {
      [done.run_id]: ['chat.run.completed'],
      [bad.run_id]: ['chat.run.failed'],
      [cut.run_id]: ['chat.run.stopped'],
      [queued.run_id]: ['chat.run.stopped'],
    })
    for (const runId of [done.run_id, bad.run_id, cut.run_id]) {
      const types = k.events.map(e => e.event).filter(e => e.data.run_id === runId).map(e => e.type)
      assert.ok(types.indexOf('chat.run.started') < types.findIndex(t => TERMINAL_PLUGIN_EVENTS.includes(t)), `${runId}: started first`)
    }
    const doneTypes = k.of('chat.message.created', done.run_id)
    assert.equal(doneTypes.length, 1)
  } finally { await k.close() }
})

test('events: usage goes out as chat.usage.updated with data.usage.{inputTokens,outputTokens,isEstimated} (G3)', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'usage' })
    const r = await k.sessions.run(id, 'count me')
    await waitFor(() => k.adapter.heldCount === 1)
    k.adapter.complete()
    await waitFor(() => k.of('chat.run.completed', r.run_id).length === 1)
    const [u] = k.of('chat.usage.updated', r.run_id)
    assert.ok(u, 'chat.usage.updated emitted')
    assert.equal(u.data.session_id, id)
    assert.deepEqual([u.data.usage.inputTokens, u.data.usage.outputTokens, u.data.usage.isEstimated], [10, 2, false])
    assert.equal(k.of('chat.run.usage').length, 0, 'chat.run.usage is not a name the orchestrator reads')
    assert.equal(k.of('chat.run.completed', r.run_id)[0].data.usage.inputTokens, 10, 'the terminal also carries usage')
  } finally { await k.close() }
})

test('events: a harness that reports no usage gets no invented usage event', async () => {
  const k = makeContractKernel({ usage: null })
  try {
    const { id } = await k.sessions.create({ title: 'no usage' })
    const r = await k.sessions.run(id, 'x')
    await waitFor(() => k.adapter.heldCount === 1)
    k.adapter.complete()
    await waitFor(() => k.of('chat.run.completed', r.run_id).length === 1)
    assert.equal(k.of('chat.usage.updated').length, 0)
    assert.equal(k.of('chat.run.completed', r.run_id)[0].data.usage, null)
  } finally { await k.close() }
})

test('events: native core orchestrator handles every runtime terminal and usage event name', () => {
  const orch = readFileSync(new URL('../../src/core/orchestrator.mjs', import.meta.url), 'utf8')
  for (const name of TERMINAL_PLUGIN_EVENTS) {
    assert.ok(orch.includes(`'${name}'`), `src/core/orchestrator.mjs handles ${name}`)
  }
  for (const name of TERMINAL_CONNECT_EVENTS) {
    assert.ok(orch.includes(`'${name}'`), `src/core/orchestrator.mjs handles connect terminal ${name}`)
  }
  assert.ok(orch.includes(`'${PLUGIN_EVENTS.usage}'`), `src/core/orchestrator.mjs handles ${PLUGIN_EVENTS.usage}`)
  assert.ok(orch.includes(`'${CONNECT_EVENTS.usage}'`), `src/core/orchestrator.mjs handles ${CONNECT_EVENTS.usage}`)
})
