// @tier integration @area knowledge
// #140 记忆读取范围：list_memories / get_memory 按调用会话绑定的项目与 Agent 过滤，readOnly 不构成访问授权。
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { fetchBounded } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {} }

// Two projects, each with its own builder, reviewer, chief topic and card. Every memory body names its side, so a
// leak shows up as the other side's word anywhere in a response.
function setup(t) {
  const root = makeTempRoot('ic-k140-')
  const adapter = { createSession() {}, onUpdate() { return () => {} }, async prompt() {} }
  const runtime = createSessionRuntime({ dataDir: root, adapter, log: quiet })
  const engine = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, log: quiet })
  t.after(() => {
    engine.dispose()
    runtime.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { db, tools } = engine
  const save = (scope, scopeId, label, extra = {}) => db.saveMemory({
    scope, scopeId, category: 'pitfall', title: `${label} title`, content: `${label} body`, ...extra,
  }).id
  const side = name => {
    const builder = db.saveAgent({ name: `${name} builder`, role: 'builder' }).id
    const reviewer = db.saveAgent({ name: `${name} reviewer`, role: 'reviewer' }).id
    const project = db.createProject({ name: `${name}-project`, ownerAgentId: builder, reviewerAgentId: reviewer })
    const topic = db.createTopic({ projectId: project.id, title: `${name} chief` })
    db.updateTopic(topic.id, { sessionId: `chief-${name}` })
    const card = db.createTodo({
      projectId: project.id, topicId: topic.id, title: `${name} card`, agentId: builder, reviewerAgentId: reviewer,
    })
    db.updateTodo(card.id, { sessionId: `build-${name}`, reviewSessionId: `review-${name}` })
    return {
      builder, reviewer, projectId: project.id,
      mem: {
        project: save('project', project.id, `${name} project`),
        builder: save('agent', builder, `${name} builder`),
        reviewer: save('agent', reviewer, `${name} reviewer`),
      },
    }
  }
  const shared = save('global', '', 'shared')
  const north = side('north')
  const south = side('south')
  const call = (sessionId, name, args = {}) => tools.get(name).execute(args, { identity: { sessionId } })
  const list = async (sessionId, args) => {
    const res = await call(sessionId, 'list_memories', args)
    assert.equal(res.ok, true)
    return res
  }
  const ids = async (sessionId, args) => (await list(sessionId, args)).data.memories.map(m => m.id).sort()
  const everything = [shared, ...Object.values(north.mem), ...Object.values(south.mem)].sort()
  return { db, engine, runtime, tools, save, shared, north, south, call, list, ids, everything }
}

const sorted = (...list) => [...list].sort()

test('#140 card builder and reviewer list only global + own project + own agent, whatever scope they pass', async t => {
  const { db, save, shared, north, south, list, ids } = setup(t)
  const builderView = sorted(shared, north.mem.project, north.mem.builder)
  const reviewerView = sorted(shared, north.mem.project, north.mem.reviewer)
  assert.deepEqual(await ids('build-north'), builderView)
  assert.deepEqual(await ids('review-north'), reviewerView)
  // The mirror card proves the rule is per caller, not a fixed list.
  assert.deepEqual(await ids('build-south'), sorted(shared, south.mem.project, south.mem.builder))
  assert.ok(!JSON.stringify(await list('build-north')).includes('south'))
  assert.ok(!JSON.stringify(await list('review-north')).includes('south'))

  // In-scope filters still narrow.
  assert.deepEqual(await ids('build-north', { scope: 'global' }), [shared])
  assert.deepEqual(await ids('build-north', { scope: 'project' }), [north.mem.project])
  assert.deepEqual(await ids('build-north', { scope: 'project', scope_id: north.projectId }), [north.mem.project])
  assert.deepEqual(await ids('build-north', { scope: 'agent' }), [north.mem.builder])
  assert.deepEqual(await ids('review-north', { scope: 'agent' }), [north.mem.reviewer])
  assert.deepEqual(await ids('build-north', { query: 'north project' }), [north.mem.project])

  // Out-of-scope filters return nothing: another project, another agent, the same card's other role.
  for (const args of [
    { scope: 'project', scope_id: south.projectId }, { scope_id: south.projectId },
    { scope: 'agent', scope_id: south.builder }, { scope_id: south.builder },
    { scope: 'agent', scope_id: south.reviewer }, { scope: 'agent', scope_id: north.reviewer },
    { scope_id: north.reviewer }, { query: 'south' }, { category: 'pitfall', query: 'south project body' },
  ]) {
    assert.deepEqual(await ids('build-north', args), [], JSON.stringify(args))
  }
  assert.deepEqual(await ids('review-north', { scope: 'agent', scope_id: north.builder }), [])
  assert.deepEqual(await ids('review-north', { scope: 'project', scope_id: south.projectId }), [])

  // The status filters follow the same scope: pending and archived rows of the other project stay hidden.
  const pendingNorth = save('project', north.projectId, 'north pending', { status: 'pending' })
  save('project', south.projectId, 'south pending', { status: 'pending' })
  const archivedNorth = save('project', north.projectId, 'north archived')
  const archivedSouth = save('project', south.projectId, 'south archived')
  db.setMemoryArchived(archivedNorth)
  db.setMemoryArchived(archivedSouth)
  assert.deepEqual(await ids('build-north', { status: 'pending' }), [pendingNorth])
  assert.deepEqual(await ids('build-north', { status: 'archived' }), [archivedNorth])
  assert.deepEqual(await ids('build-north'), sorted(...builderView, pendingNorth))
})

test('#140 get_memory outside the caller scope answers exactly like a missing id and returns no body', async t => {
  const { shared, north, south, call } = setup(t)
  const missing = await call('build-north', 'get_memory', { memory_id: 'mem-missing' })
  assert.deepEqual(missing, { ok: false, error: 'Memory not found: mem-missing' })
  const denied = async (sessionId, id) => {
    const res = await call(sessionId, 'get_memory', { memory_id: id })
    assert.deepEqual(res, { ok: false, error: `Memory not found: ${id}` }, `${sessionId} ${id}`)
  }
  for (const id of [south.mem.project, south.mem.builder, south.mem.reviewer, north.mem.reviewer]) {
    await denied('build-north', id)
  }
  for (const id of [south.mem.project, south.mem.builder, south.mem.reviewer, north.mem.builder]) {
    await denied('review-north', id)
  }
  const read = async (sessionId, id) => (await call(sessionId, 'get_memory', { memory_id: id })).data?.memory?.content
  assert.equal(await read('build-north', shared), 'shared body')
  assert.equal(await read('build-north', north.mem.project), 'north project body')
  assert.equal(await read('build-north', north.mem.builder), 'north builder body')
  assert.equal(await read('review-north', north.mem.project), 'north project body')
  assert.equal(await read('review-north', north.mem.reviewer), 'north reviewer body')
})

test('#140 chief sessions keep reading everything', async t => {
  const { runtime, north, south, call, ids, everything } = setup(t)
  // A topic-bound chief, and a chief session that no topic points at any more.
  const detached = runtime.createSession({ role: 'chief' }).id
  for (const sid of ['chief-north', 'chief-south', detached]) {
    assert.deepEqual(await ids(sid), everything, sid)
    assert.deepEqual(await ids(sid, { scope: 'project', scope_id: south.projectId }), [south.mem.project], sid)
    assert.deepEqual(await ids(sid, { scope: 'agent', scope_id: north.reviewer }), [north.mem.reviewer], sid)
    for (const id of everything) {
      assert.equal((await call(sid, 'get_memory', { memory_id: id })).data.memory.id, id, `${sid} ${id}`)
    }
  }
  assert.equal((await call('chief-north', 'get_memory', { memory_id: 'mem-missing' })).ok, false)
})

test('#140 sessions without a card follow their own binding, unbound and unidentified callers read global only', async t => {
  const { runtime, tools, shared, north, south, call, ids } = setup(t)
  const executor = runtime.createSession({ role: 'executor', agentId: north.builder }).id
  const custom = runtime.createSession({ role: 'custom', projectId: north.projectId, agentId: north.reviewer }).id
  assert.deepEqual(await ids(executor), sorted(shared, north.mem.builder))
  assert.deepEqual(await ids(custom), sorted(shared, north.mem.project, north.mem.reviewer))
  // A worker session whose card has moved on, a session with no role, an unknown id, no id at all.
  const leftover = runtime.createSession({ role: 'builder' }).id
  const plain = runtime.createSession({}).id
  for (const sid of [leftover, plain, 'ghost', '']) {
    assert.deepEqual(await ids(sid), [shared], `session ${JSON.stringify(sid)}`)
    assert.deepEqual(await ids(sid, { scope: 'project', scope_id: south.projectId }), [])
  }
  assert.deepEqual((await tools.get('list_memories').execute({})).data.memories.map(m => m.id), [shared])
  for (const sid of [executor, custom, leftover, plain, 'ghost', '']) {
    for (const id of [south.mem.project, south.mem.builder]) {
      assert.deepEqual(await call(sid, 'get_memory', { memory_id: id }), { ok: false, error: `Memory not found: ${id}` })
    }
    assert.equal((await call(sid, 'get_memory', { memory_id: shared })).data.memory.content, 'shared body')
  }
  assert.equal((await call(executor, 'get_memory', { memory_id: north.mem.project })).ok, false)
  assert.equal((await tools.get('get_memory').execute({ memory_id: north.mem.project })).ok, false)
})

test('#140 real MCP bridge: a card token cannot list or read the other project, a chief token can', async t => {
  const { engine, shared, north, south, everything } = setup(t)
  const bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
  await bridge.listen(0)
  try {
    const client = sessionId => {
      const url = bridge.urlFor(bridge.issueToken({ sessionId, userId: 1, profile: 'default' }))
      return async (name, args) => {
        const response = await fetchBounded(url, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        return (await response.json()).result
      }
    }
    const listed = res => JSON.parse(res.content[0].text).memories.map(m => m.id).sort()

    const builder = client('build-north')
    const all = await builder('list_memories', {})
    assert.equal(all.isError, false)
    assert.deepEqual(listed(all), sorted(shared, north.mem.project, north.mem.builder))
    assert.ok(!all.content[0].text.includes('south'))
    assert.deepEqual(listed(await builder('list_memories', { scope: 'project', scope_id: south.projectId })), [])
    const denied = await builder('get_memory', { memory_id: south.mem.project })
    const missing = await builder('get_memory', { memory_id: 'mem-missing' })
    assert.equal(denied.isError, true)
    assert.equal(denied.content[0].text, `Memory not found: ${south.mem.project}`)
    assert.equal(denied.content[0].text.replace(south.mem.project, 'mem-missing'), missing.content[0].text)
    const own = await builder('get_memory', { memory_id: north.mem.project })
    assert.equal(JSON.parse(own.content[0].text).memory.content, 'north project body')

    const chief = client('chief-north')
    assert.deepEqual(listed(await chief('list_memories', {})), everything)
    const other = await chief('get_memory', { memory_id: south.mem.project })
    assert.equal(JSON.parse(other.content[0].text).memory.content, 'south project body')
  } finally {
    await bridge.close()
  }
})
