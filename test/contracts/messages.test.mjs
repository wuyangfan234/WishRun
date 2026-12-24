// @tier integration @area runtime server
// Contract face 3/7 — host.sessions.messages pagination shape.
// Historical contract origin (archived / 历史契约来源（已归档），非现役依赖): legacy plugin docs/HOST_API.md:51 「messages(id,query?) … session、messages、total、offset、limit、hasMore」;
// docs/HOST_API.md:61 「普通历史消息 timestamp 使用 Unix 秒」; orchestrator.mjs:7262 calls it with { limit: 60 }.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeContractKernel, waitFor } from './helpers.mjs'

const PAGE_KEYS = ['session', 'messages', 'total', 'offset', 'limit', 'hasMore']

async function sessionWithTurns(k, n) {
  const { id } = await k.sessions.create({ title: 'history' })
  for (let i = 1; i <= n; i++) {
    const r = await k.sessions.run(id, `prompt ${i}`)
    await waitFor(() => k.adapter.heldCount === 1, { label: `turn ${i} held` })
    k.adapter.complete()
    await waitFor(() => k.of('chat.run.completed', r.run_id).length === 1, { label: `turn ${i} done` })
  }
  return id
}

test('messages: page has exactly {session,messages,total,offset,limit,hasMore} with the right types', async () => {
  const k = makeContractKernel()
  try {
    const id = await sessionWithTurns(k, 1)
    const page = await k.sessions.messages(id, { limit: 60 })
    for (const key of PAGE_KEYS) assert.ok(Object.hasOwn(page, key), `page.${key} present`)
    assert.deepEqual(Object.keys(page).sort(), [...PAGE_KEYS].sort(), 'no undocumented top-level keys')
    assert.equal(page.session.id, id)
    assert.ok(Array.isArray(page.messages))
    assert.equal(typeof page.total, 'number')
    assert.equal(typeof page.offset, 'number')
    assert.equal(typeof page.limit, 'number')
    assert.equal(typeof page.hasMore, 'boolean')
    assert.equal(page.total, 2)
    assert.deepEqual(page.messages.map(m => m.role), ['user', 'assistant'])
    assert.equal(page.messages[0].content, 'prompt 1')
    assert.equal(page.messages[1].finish_reason, 'stop')
    const nowSec = Date.now() / 1000
    for (const m of page.messages) {
      assert.ok(Number.isInteger(m.timestamp), 'timestamp is an integer')
      assert.ok(Math.abs(m.timestamp - nowSec) < 60, 'timestamp is Unix seconds, not milliseconds')
    }
  } finally { await k.close() }
})

test('messages: offset/limit page through the history; hasMore turns false on the last page', async () => {
  const k = makeContractKernel()
  try {
    const id = await sessionWithTurns(k, 3) // 6 messages
    const p1 = await k.sessions.messages(id, { limit: 4, offset: 0 })
    assert.deepEqual([p1.total, p1.offset, p1.limit, p1.hasMore, p1.messages.length], [6, 0, 4, true, 4])
    const p2 = await k.sessions.messages(id, { limit: 4, offset: 4 })
    assert.deepEqual([p2.total, p2.offset, p2.limit, p2.hasMore, p2.messages.length], [6, 4, 4, false, 2])
    const ids = [...p1.messages, ...p2.messages].map(m => m.id)
    assert.equal(new Set(ids).size, 6, 'pages do not overlap')
    assert.deepEqual([...p1.messages, ...p2.messages].map(m => m.content).filter((_, i) => i % 2 === 0), ['prompt 1', 'prompt 2', 'prompt 3'])
    const beyond = await k.sessions.messages(id, { limit: 4, offset: 10 })
    assert.deepEqual([beyond.messages.length, beyond.hasMore, beyond.total], [0, false, 6])
  } finally { await k.close() }
})

test('messages: defaults (no query) and an unknown session (404)', async () => {
  const k = makeContractKernel()
  try {
    const { id } = await k.sessions.create({ title: 'empty' })
    const page = await k.sessions.messages(id)
    assert.deepEqual([page.total, page.offset, page.hasMore, page.messages.length], [0, 0, false, 0])
    assert.ok(page.limit > 0)
    await assert.rejects(() => k.sessions.messages('kernel-missing'), err => err.status === 404)
  } finally { await k.close() }
})
