// @tier integration @area runtime server
// Contract face 1/7 — host.sessions.create / get / list.
// Historical contract origin (archived / 历史契约来源（已归档），非现役依赖): legacy plugin docs/HOST_API.md (sessions table, `create` and `get` rows) and orchestrator.mjs:1367-1373,
// which reads `is_running` off sessions.get and is fail-closed without it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeContractKernel } from './helpers.mjs'

test('create: returns {session, id} for an idle, empty session; no run starts, no event fires', async () => {
  const k = makeContractKernel()
  try {
    const res = await k.sessions.create({ title: 'contract create', agent: 'hermes', cwd: k.dir })
    assert.equal(typeof res.id, 'string')
    assert.ok(res.id.length > 0)
    assert.equal(res.session.id, res.id, 'result id and session.id are the same session')
    assert.equal(res.session.title, 'contract create')
    assert.equal(res.session.agent, 'hermes')
    assert.equal(res.session.cwd, k.dir)
    assert.equal(res.session.is_running, false)
    assert.equal(k.adapter.prompts.length, 0, 'create must not start a model run')
    assert.equal(k.events.length, 0, 'create emits no chat.run.* event')
    const page = await k.sessions.messages(res.id)
    assert.equal(page.total, 0)
  } finally { await k.close() }
})

test('create: title is capped at 500 characters (HOST_API.md: title? 字符串最多 500)', async () => {
  const k = makeContractKernel()
  try {
    const { session } = await k.sessions.create({ title: 'x'.repeat(800) })
    assert.equal(session.title.length, 500)
  } finally { await k.close() }
})

test('get/list: a created session is readable back with is_running:boolean; unknown id rejects with 404', async () => {
  const k = makeContractKernel()
  try {
    const a = await k.sessions.create({ title: 'a' })
    const b = await k.sessions.create({ title: 'b' })
    const got = await k.sessions.get(a.id)
    assert.equal(got.id, a.id)
    assert.equal(typeof got.is_running, 'boolean', 'orchestrator probeSessionWorking reads detail.is_running')
    assert.equal(got.is_running, false)
    assert.equal(got.session.is_running, false, 'nested session.is_running is the second field the probe reads')
    const list = await k.sessions.list()
    assert.deepEqual(new Set(list.sessions.map(s => s.id)), new Set([a.id, b.id]))
    assert.equal(list.total, 2)
    await assert.rejects(() => k.sessions.get('kernel-missing'), err => err.status === 404)
  } finally { await k.close() }
})
