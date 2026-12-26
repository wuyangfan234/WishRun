// @tier integration @area todos
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, SNAPSHOT_BUDGET } from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

function fixture(t) {
  const root = makeTempRoot('ic-mcp-list-')
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'),
    startupRecovery: false, drainOnStartup: false,
  })
  t.after(async () => {
    await core.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const { db } = core
  const projectId = db.createProject({ name: 'sample' }).id
  const topicId = db.createTopic({ title: 'test', projectId }).id
  const identity = { sessionId: 'chief' }
  db.updateTopic(topicId, identity)
  const list = args => core.tools.get('list_todos').execute(args, { identity })
  return { core, db, projectId, topicId, identity, list }
}

test('#89 large project stays readable over HTTP before and after the bridge issues a new token', async t => {
  const { core, db, projectId, topicId, identity } = fixture(t)
  // The old list included all of this chat, exceeding Hermes' 10 MiB HTTP cap even before JSON escaping.
  const text = '测'.repeat(10_000)
  const buildChat = Array.from({ length: 12 }, () => ({ role: 'assistant', text }))
  for (let i = 0; i < 32; i++) {
    db.createTodo({ projectId, topicId, title: `card ${i}`, spec: 'detail only', buildChat, phase: 'done' })
  }
  assert.ok(Buffer.byteLength(text) * buildChat.length * 32 > 10 * 1024 * 1024)

  let previous
  for (let generation = 0; generation < 2; generation++) {
    const bridge = createMcpBridge({ tools: core.tools, makeRun: identity => ({ identity }) })
    await bridge.listen(0)
    try {
      const token = bridge.issueToken(identity)
      const post = async (method, params, pathToken = token) => {
        const res = await fetch(bridge.urlFor(pathToken), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        assert.equal(res.status, 200)
        const body = await res.text()
        assert.ok(Buffer.byteLength(body) < 10 * 1024 * 1024, 'entire JSON-RPC response fits Hermes HTTP transport')
        return JSON.parse(body)
      }
      const params = { name: 'list_todos', arguments: { project_id: projectId } }
      if (previous) {
        assert.notEqual(token, previous)
        assert.equal((await post('tools/call', params, previous)).error.code, -32001)
      }
      const init = await post('initialize', { protocolVersion: '2025-11-25' })
      assert.equal(init.result.protocolVersion, '2025-11-25')
      const get = await fetch(bridge.urlFor(token))
      assert.equal(get.status, 405)
      await get.text()
      const { tools } = (await post('tools/list')).result
      assert.equal(tools.length, 53)
      const result = (await post('tools/call', params)).result
      assert.equal(result.isError, false)
      const { todos } = JSON.parse(result.content[0].text)
      assert.equal(todos.length, 32)
      for (const key of ['buildChat', 'timeline', 'diffs', 'spec', 'plan']) assert.ok(!(key in todos[0]))
      const detail = async args => {
        const res = await post('tools/call', { name: 'get_todo_detail', arguments: { todo_id: todos[0].id, ...args } })
        return JSON.parse(res.result.content[0].text).todo
      }
      const brief = await detail({})
      assert.equal(brief.spec, 'detail only')
      assert.deepEqual([brief.buildChat.length, brief.buildChat[0].text.length, brief.buildChatCount], [2, 500, 12])
      for (const include of [['build_chat'], ['all']]) {
        const todo = await detail({ include })
        assert.equal(todo.spec, 'detail only')
        assert.deepEqual(todo.buildChat.map(entry => entry.text.length), buildChat.map(() => text.length))
      }
      previous = token
    } finally {
      await bridge.close()
    }
  }
})

test('#89 list_todos pages preserve scope, filters, annotations and ties without skipping cards', async t => {
  const { db, projectId, topicId, list } = fixture(t)
  const other = db.createProject({ name: 'other', repoPath: db.dataDir }).id
  const dep = db.createTodo({ projectId, title: 'pending' })
  const input = { projectId, topicId, phase: 'queued', dependsOn: [dep.id], reworkCount: 2 }
  const ids = Array.from({ length: 3 }, (_, i) => db.createTodo({ ...input, title: `queued ${i}` }).id)
  db.createTodo({ ...input, title: 'archived', archived: true })
  db.createTodo({ ...input, title: 'another project', projectId: other })
  db.db.exec('UPDATE todos SET updated_at = 1234')
  const { data } = await list({})
  assert.equal(data.todos.length, 4)
  assert.equal((await list({ all_projects: true })).data.todos.length, 5)
  assert.equal((await list({ topic_id: topicId })).data.todos.length, 4)
  const args = { project_id: projectId, topic_id: topicId, phase: 'queued', limit: 2 }
  const first = (await list(args)).data
  assert.equal(first.todos.length, 2)
  assert.equal(first.hasMore, true)
  assert.ok(first.nextCursor)
  const last = (await list({ ...args, cursor: first.nextCursor })).data
  assert.equal(last.hasMore, false)
  assert.equal(last.nextCursor, '')
  const rows = [...first.todos, ...last.todos]
  assert.deepEqual(rows.map(t => t.id), ids.sort().reverse())
  for (const row of rows) {
    assert.deepEqual(row.dependsOn, [dep.id])
    assert.deepEqual(row.blockedBy.map(t => t.id), [dep.id])
    assert.equal(row.reworkCount, 2)
    for (const key of ['queuePosition', 'stallSeconds', 'reworkLimit']) assert.equal(typeof row[key], 'number')
  }
  assert.equal((await list({ cursor: 'invalid' })).ok, false)
  for (const limit of [0, 1.5, 101]) assert.equal((await list({ limit })).ok, false)
})

test('#89 a dense dependency graph shrinks the page without losing the next card', async t => {
  const { db, projectId, list } = fixture(t)
  const dependsOn = Array.from({ length: 32 }, () => db.createTodo({ projectId, title: '前'.repeat(200) }).id)
  for (let i = 0; i < 100; i++) db.createTodo({ projectId, title: `dependent ${i}`, phase: 'queued', dependsOn })
  const first = (await list({})).data
  assert.equal(first.todos.length, 50)
  assert.ok(first.hasMore && first.nextCursor)
  const args = { phase: 'queued', limit: 100 }
  const page = await list(args)
  assert.ok(page.ok && page.data.hasMore && page.data.nextCursor)
  assert.ok(Buffer.byteLength(page.content) <= SNAPSHOT_BUDGET)
  const rest = await list({ ...args, cursor: page.data.nextCursor })
  assert.ok(rest.ok && !rest.data.hasMore)
  const all = [...page.data.todos, ...rest.data.todos]
  assert.equal(all.length, 100)
  assert.equal(new Set(all.map(t => t.id)).size, 100)
  assert.ok(all.every(t => t.blockedBy.length === dependsOn.length))
})
