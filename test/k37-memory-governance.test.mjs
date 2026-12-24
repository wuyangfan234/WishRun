// @tier integration @area knowledge
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, buildChiefInstructions, buildReviewPrompt, buildWorkerPrompt } from '../src/core/index.mjs'
import { buildKnownMemoryMap, computeMemoryDelta } from '../src/core/memory-ops.mjs'
import { memoryConflictMap } from '../frontend/src/lib/knowledge-view.js'
import { buildMemoryHome } from '../src/core/memory-home.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { freePorts, startKernel, stop, waitFor, rpc, fetchBounded } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {} }
const rule = { category: 'convention', title: '发布规范', content: '发布前执行项目门禁 cedar-36' }
const pref = { scope: 'global', category: 'preference', title: '语言', content: '使用简体中文回复' }

function setup(t) {
  const root = makeTempRoot('ic-memory-')
  const received = []
  const adapter = {
    createSession() {}, onUpdate() { return () => {} },
    async prompt(id, input) { received.push({ id, input }) },
  }
  const runtime = createSessionRuntime({ dataDir: root, adapter, log: quiet })
  const engine = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, log: quiet })
  t.after(() => {
    engine.dispose()
    runtime.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { db, tools } = engine
  const p = db.createProject({ name: 'alpha', defaultBranch: 'dev', testCommand: 'npm test', ownerAgentId: 'agent-builder' })
  const q = db.createProject({ name: 'other' })
  const topic = db.createTopic({ projectId: p.id, title: 'chief' })
  db.updateTopic(topic.id, { sessionId: 'chief' })
  const card = db.createTodo({ projectId: p.id, topicId: topic.id, title: 'work', agentId: 'agent-builder', reviewerAgentId: 'agent-reviewer' })
  db.updateTodo(card.id, { sessionId: 'builder', reviewSessionId: 'reviewer' })
  const call = (sessionId, name, args) => tools.get(name).execute(args, { identity: { sessionId } })
  return { db, engine, p, q, call, runtime, received }
}

test('#36 cold home derives rules without a card and preserves manual edits, archives and source hashes', t => {
  const { db, q } = setup(t)
  const projectId = q.id
  db.updateProject(projectId, { defaultBranch: 'trunk', testCommand: 'npm test', ownerAgentId: 'owner-1' })
  db.saveMemory(pref)
  db.saveMemory({ ...pref, status: 'pending', content: 'pending-sentinel' })
  db.saveMemory({ ...rule, scope: 'project', scopeId: 'unrelated', content: 'foreign-sentinel' })
  const first = db.selectMemoryHome({ projectId })
  assert.match(first.text, /trunk.*人工放行.*owner-1.*npm test/)
  assert.match(first.text, /使用简体中文回复/)
  assert.doesNotMatch(first.text, /sentinel/)
  const draft = first.memories[0]
  assert.equal(draft.authorRole, 'system')
  assert.equal(draft.scopeId, projectId)
  assert.equal(draft.category, 'convention')
  const known = buildKnownMemoryMap(first.memories)
  const again = db.selectMemoryHome({ projectId, chief: true })
  assert.notEqual(first.text, again.text)
  assert.equal(computeMemoryDelta({ previousKnown: known, injected: again.memories }).changed, false)
  assert.equal(db.listMemories({ scopeId: projectId }).length, 1)
  db.updateProject(projectId, { testCommand: 'node --test' })
  assert.match(db.getMemory(draft.id).content, /node --test/)
  assert.equal(db.getMemory(draft.id).scopeId, projectId)
  db.saveMemory({ id: draft.id, content: '人工修订' })
  db.updateProject(projectId, { defaultBranch: 'next' })
  assert.match(db.selectMemoryHome({ projectId }).text, /人工修订/)
  db.setMemoryArchived(draft.id)
  assert.doesNotMatch(db.selectMemoryHome({ projectId }).text, /人工修订|next/)
})

test('#36 all prompt builders and custom runtime receive scoped context, only once on first turn', async t => {
  const { db, runtime, received, p, call } = setup(t)
  const scoped = db.saveMemory({ scope: 'project', scopeId: p.id, ...rule })
  const memories = [db.saveMemory(pref), scoped]
  for (const build of [buildChiefInstructions, buildWorkerPrompt, buildReviewPrompt]) {
    const text = build({ todo: { id: 'card', title: 'demo', number: 2 }, project: p, memories })
    assert.match(text, /记忆首页/)
    assert.match(text, /cedar-36.*\n.*偏好[\s\S]*使用简体中文回复/)
  }
  const agent = db.saveAgent({ name: 'Architect', role: 'custom' })
  const { id } = runtime.createSession({ role: 'custom', projectId: p.id, agentId: agent.id })
  await runtime.run(id, 'hello', { wait: true })
  await runtime.run(id, 'again', { wait: true })
  assert.match(received[0].input, /cedar-36/)
  assert.equal(received[1].input, 'again')
  assert.equal((await call(id, 'configure_agent', { agent_id: agent.id, system_prompt: 'blocked' })).ok, false)
  assert.equal((await call(id, 'manage_memory', { action: 'delete', memory_id: scoped.id })).ok, false)
  assert.equal((await call(id, 'propose_memory', rule)).data.memory.authorRole, 'custom')
  db.updateSettings({ memoryEnabled: false })
  await runtime.run(runtime.createSession({ role: 'custom', projectId: p.id }).id, 'disabled', { wait: true })
  assert.equal(received[2].input, 'disabled')
})

test('#36 hard cap includes wrappers and omission notice, priority wins over recency; hashes use full text', () => {
  const rows = Array.from({ length: 90 }, (_, i) => ({
    ...pref, id: 'mem-' + i, updatedAt: i, content: '内容'.repeat(1900) + i,
    category: ['convention', 'pitfall', 'decision'][i] || 'preference',
  }))
  const home = buildMemoryHome(rows, { env: {} })
  assert.equal(home.stats.budget.maxChars, 4000)
  assert.ok(home.text.length <= 4000)
  assert.equal(home.stats.injectedChars, home.text.length)
  assert.match(home.text, /另有 50 条.*list_memories.*get_memory/)
  const small = buildMemoryHome(rows, { env: { INFINITE_CODE_MEMORY_MAX_CHARS: '500' } })
  assert.ok(small.text.length <= 500)
  assert.match(small.text, /条正文已截断/)
  assert.deepEqual(small.stats.injectedIds.slice(0, 3), ['mem-0', 'mem-1', 'mem-2'])
  assert.ok(small.stats.omitted > 50)
  const known = buildKnownMemoryMap(home.memories)
  const delta = computeMemoryDelta({ previousKnown: known, injected: small.memories, allActiveIds: rows.map(m => m.id) })
  assert.deepEqual(delta.nextKnown, known)
  assert.equal(delta.changed, false)
  assert.notEqual(buildKnownMemoryMap([{ ...rows[0], content: rows[0].content + '!' }])['mem-0'], known['mem-0'])
})

test('#36 MCP identity, review boundary, legacy token containment and authorship', async t => {
  const { db, p, q, call } = setup(t)
  const project = (await call('builder', 'propose_memory', rule)).data.memory
  assert.equal(project.status, 'approved')
  assert.equal(project.scopeId, p.id)
  assert.equal(project.authorAgentId, 'agent-builder')
  assert.equal(project.authorRole, 'builder')
  const global = (await call('reviewer', 'propose_memory', pref)).data.memory
  assert.equal(global.status, 'pending')
  assert.equal(global.authorRole, 'reviewer')
  assert.equal(global.authorAgentId, 'agent-reviewer')
  assert.deepEqual((await call('chief', 'list_memories', { status: 'pending', scope: 'global' })).data.memories, [global])
  assert.doesNotMatch(db.selectMemoryHome({ projectId: p.id }).text, /简体中文/)
  for (const extra of [{ scope_id: q.id }, { scope: 'agent' }, { category: 'prompt' }, { type: 'system_prompt' },
    { scope: 'global', status: 'approved' }, { author_role: 'chief' }, { memory_id: global.id }]) {
    assert.equal((await call('builder', 'propose_memory', { ...rule, ...extra })).ok, false)
  }
  const token = db.issueMemoryToken({ projectId: q.id, agentId: 'agent-builder', todoId: 'another' })
  for (const args of [{ action: 'create', ...pref }, { action: 'update', memory_id: global.id }, { action: 'delete', memory_id: global.id },
    { action: 'approve', memory_id: global.id }, { action: 'create', ...rule, memory_token: token },
    { action: 'create', scope: 'agent', ...rule, category: 'system_prompt' }]) {
    assert.equal((await call('builder', 'manage_memory', args)).ok, false)
  }
  for (const sid of ['builder', 'reviewer', 'unbound', '']) assert.equal((await call(sid, 'curate_memories', {})).ok, false)
  assert.equal((await call('unbound', 'manage_memory', { action: 'approve', memory_id: global.id })).ok, false)
  const approved = (await call('chief', 'manage_memory', { action: 'approve', memory_id: global.id })).data.memory
  assert.equal(approved.status, 'approved')
  assert.equal(approved.authorAgentId, global.authorAgentId)
  assert.equal(approved.authorRole, global.authorRole)
  assert.match(db.selectMemoryHome({ projectId: p.id }).text, /简体中文/)
  assert.deepEqual((await call('chief', 'list_memories', { scope: 'global', status: 'active' })).data.memories, [approved])
  const removed = await call('chief', 'manage_memory', { action: 'delete', memory_id: global.id })
  assert.ok(removed.data.memory.archivedAt)
  assert.equal(db.getMemory(global.id).content, pref.content)
  assert.doesNotMatch(db.selectMemoryHome({ projectId: p.id }).text, /简体中文/)
  assert.equal((await call('chief', 'manage_memory', { action: 'restore', memory_id: global.id })).data.memory.archivedAt, 0)
})

test('#36 real MCP bridge preserves a long project convention and never trusts caller-supplied status', async t => {
  const { db, p, engine } = setup(t)
  const bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log: quiet })
  await bridge.listen(0)
  try {
    const url = bridge.urlFor(bridge.issueToken({ sessionId: 'builder', userId: 1, profile: 'default' }))
    async function invoke(name, args) {
      const response = await fetchBounded(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      return (await response.json()).result
    }
    const content = rule.content + '必要约定'.repeat(1800) + '末段'
    const res = await invoke('propose_memory', { ...rule, content })
    assert.equal(res.isError, false)
    const { memory } = JSON.parse(res.content[0].text)
    const home = db.selectMemoryHome({ projectId: p.id, env: {} })
    assert.ok(home.text.length <= 4000 && home.text.includes(memory.id))
    assert.ok(!home.text.includes('末段') && home.text.includes('get_memory'))
    assert.equal(home.stats.clipped, 1)
    const full = await invoke('get_memory', { memory_id: memory.id })
    assert.equal(JSON.parse(full.content[0].text).memory.content, content)
    assert.equal((await invoke('propose_memory', { ...pref, status: 'active' })).isError, true)
    assert.equal((await invoke('curate_memories', { archive_ids: [memory.id] })).isError, true)
    assert.equal(db.getMemory(memory.id).archivedAt, 0)
  } finally {
    await bridge.close()
  }
})

test('#36 similarity on create/update, atomic batches, digest history, merge provenance and restoration', async t => {
  const { db, p, q, call, engine } = setup(t)
  const create = args => call('builder', 'propose_memory', args).then(r => r.data)
  const first = await create(rule)
  const second = await create({ ...rule, title: '另一个标题' })
  assert.match(second.warnings[0].message, /已有相似条目 mem-.*合并/)
  const a = first.memory.id, b = second.memory.id
  const other = await engine.dispatchRpc('save-memory', { ...rule, scope: 'project', scopeId: q.id })
  assert.equal(other.warnings.length, 0)
  assert.equal((await call('chief', 'manage_memory', { action: 'update', memory_id: b, title: rule.title })).data.warnings[0].id, a)
  const merge = { source_ids: [a, b], keep_id: a }
  const failed = await call('chief', 'curate_memories', { merges: [merge, { source_ids: [a, other.memory.id], keep_id: a }] })
  assert.equal(failed.ok, false)
  assert.equal(db.getMemory(b).archivedAt, 0)
  assert.deepEqual(db.getMemory(a).mergedFrom, [])
  assert.deepEqual(db.memoryGovernance().history, [])
  const c = (await create({ ...rule, title: 'x', content: 'x' })).memory.id
  const d = (await create({ ...rule, title: 'y', content: 'y' })).memory.id
  const { digest } = (await call('chief', 'curate_memories', { merges: [merge, { source_ids: [c, d], keep_id: c }] })).data
  assert.equal(digest.added.count, 5)
  assert.deepEqual(digest.merged.ids, [a, c])
  assert.deepEqual(digest.archived.ids, [b, d])
  assert.deepEqual(JSON.parse(db.db.prepare('SELECT merged_from_json FROM memories WHERE id=?').get(a).merged_from_json), [b])
  assert.ok(db.getMemory(b).archivedAt)
  assert.deepEqual((await engine.dispatchRpc('get-memory-governance')).history[0], digest)
  assert.equal((await engine.dispatchRpc('save-memory', { id: b, archived: false })).memory.archivedAt, 0)
  const exact = (await engine.dispatchRpc('curate-memories', { exact: true })).digest
  assert.equal(exact.added.count, 0)
  assert.equal(exact.merged.count, 1)
  assert.equal(db.memoryGovernance().history.length, 2)
})

test('#36 manual and exact merges share a transaction and match only remaining active rows', t => {
  const { db } = setup(t)
  const [a, b, c] = Array.from({ length: 3 }, () => db.saveMemory(pref).id)
  // Keep c newest so exact matching has a deterministic survivor even in the same millisecond.
  db.db.prepare('UPDATE memories SET updated_at=1 WHERE id IN (?, ?)').run(a, b)
  const batch = { merges: [{ sourceIds: [a, b], keepId: a }], exact: true }
  const before = db.listMemories()
  const revision = db.getMemoryRevision()
  assert.throws(() => db.curateMemories({ ...batch, archiveIds: ['missing'] }), /missing/)
  assert.deepEqual(db.listMemories({ archived: 'include' }), before)
  assert.equal(db.getMemoryRevision(), revision)
  assert.deepEqual(db.memoryGovernance().history, [])

  const { digest } = db.curateMemories(batch)
  assert.equal(digest.added.count, 3)
  assert.deepEqual(digest.merged, { count: 2, ids: [a, c] })
  assert.deepEqual(digest.archived, { count: 2, ids: [b, a] })
  assert.deepEqual(db.listMemories().map(m => m.id), [c])
  assert.deepEqual(db.getMemory(c).mergedFrom, [a])
  assert.deepEqual(db.getMemory(a).mergedFrom, [b])
  assert.deepEqual(db.memoryGovernance().history, [digest])
})

test('#36 empty curation skips history but new entries still appear once', t => {
  const { db } = setup(t)
  const tidy = () => db.curateMemories({ exact: true }).digest
  assert.equal(tidy(), null)
  const { id } = db.saveMemory(pref)
  const digest = tidy()
  assert.deepEqual(digest.added, { count: 1, ids: [id] })
  assert.equal(tidy(), null)
  assert.deepEqual(db.memoryGovernance().history, [digest])
})

test('#36 chief curation syncs only its own changes to the calling topic, including a new merge target', async t => {
  const { db, p, call } = setup(t)
  const home = () => db.selectMemoryHome({ projectId: p.id, chief: true }).memories
  const a = db.saveMemory(pref)
  const b = db.saveMemory({ ...pref, title: '语言偏好' })
  const c = db.saveMemory({ ...pref, title: '过期' })
  const topic = db.getTopicBySessionId('chief')
  const knownMemory = buildKnownMemoryMap(home())
  db.updateTopic(topic.id, { knownMemory })
  const other = db.createTopic({ projectId: p.id, title: 'other' })
  db.updateTopic(other.id, { knownMemory })
  const getTopic = db.getTopicBySessionId
  t.mock.method(db, 'getTopicBySessionId', sid => ({ ...getTopic(sid), chiefAgentId: '' }))
  const { digest } = (await call('chief', 'curate_memories', {
    merges: [{ source_ids: [a.id, b.id], title: '答复语言', content: pref.content }],
    archive_ids: [c.id],
  })).data
  assert.equal(digest.actor, 'chief')
  const synced = db.getTopic(topic.id).knownMemory
  assert.ok(synced[digest.merged.ids[0]])
  assert.equal(computeMemoryDelta({ previousKnown: synced, injected: home() }).changed, false)
  assert.deepEqual(db.getTopic(other.id).knownMemory, knownMemory)

  const external = db.saveMemory({ ...pref, title: '其他会话的变更' })
  await call('chief', 'curate_memories', { exact: true })
  const delta = computeMemoryDelta({ previousKnown: db.getTopic(topic.id).knownMemory, injected: home() })
  assert.deepEqual(delta.added.map(m => m.id), [external.id])
  assert.equal((await call('chief', 'curate_memories', { exact: true })).data.digest, null)
})

test('#36 conflict map keeps every peer in both directions without duplicates', () => {
  const map = memoryConflictMap([['a', 'b'], ['a', 'c'], ['b', 'a'], ['d', 'c']])
  assert.deepEqual(map, new Map([
    ['a', new Set(['b', 'c'])], ['b', new Set(['a'])],
    ['c', new Set(['a', 'd'])], ['d', new Set(['c'])],
  ]))
})

test('#36 title polarity ignores whitespace after removing direction words', t => {
  const { db } = setup(t)
  const a = db.saveMemory({ category: 'decision', title: '禁用 Redis', content: '改用进程缓存' })
  const b = db.saveMemory({ category: 'decision', title: '启用Redis', content: '复用共享缓存' })
  assert.deepEqual(db.memoryGovernance().conflicts, [[a.id, b.id].sort()])
})

test('#36 decisions and pitfalls only flag conflicts within the same owner and category; budget suggests stale rows', t => {
  const { db, p, q } = setup(t)
  const decision = { title: '自动部署', scope: 'project', scopeId: p.id, category: 'decision', content: '允许自动部署' }
  const a = db.saveMemory(decision)
  const b = db.saveMemory({ ...decision, content: '禁止自动部署' })
  db.saveMemory({ ...decision, scopeId: q.id })
  db.saveMemory({ ...decision, category: 'pitfall' })
  db.saveMemory({ ...decision, category: 'convention', content: '规范'.repeat(1800) })
  db.db.prepare('UPDATE memories SET updated_at=1 WHERE id=?').run(a.id)
  const view = db.memoryGovernance({ projectId: p.id })
  assert.equal(view.conflicts.length, 1)
  assert.deepEqual(view.conflicts.flat().sort(), [a.id, b.id].sort())
  assert.ok(view.warning)
  assert.deepEqual(view.staleIds, [a.id])
  db.curateMemories({ exact: true })
  assert.equal(db.getMemory(a.id).archivedAt, 0)
  db.setMemoryArchived(b.id)
  assert.equal(db.memoryGovernance().conflicts.length, 0)
})

test('#36 isolated --no-engine kernel persists the project rule in a brand-new agent’s first input', { timeout: 30000 }, async t => {
  const root = makeTempRoot('ic-memory-e2e-')
  const [port, mcpPort] = await freePorts(2)
  const { proc, base } = startKernel({ repo: process.cwd(), root, port, mcpPort })
  t.after(async () => { await stop(proc); rmSync(root, { recursive: true, force: true }) })
  await waitFor(async () => (await fetchBounded(base + '/api/system/info')).ok, 10000, 'temporary kernel')
  const request = async (key, input) => (await rpc(base, key, input)).result
  const repoPath = join(root, 'empty')
  mkdirSync(repoPath)
  const { project } = await request('add-project', { name: 'isolated', repoPath, mode: 'workspace' })
  const { memory } = await request('save-memory', { ...rule, scope: 'project', scopeId: project.id })
  await request('save-memory', pref)
  const { agent } = await request('save-agent', { name: 'Fresh', role: 'builder' })
  const { todo } = await request('create-todo', { projectId: project.id, agentId: agent.id, title: 'first turn', kind: 'research' })
  await request('todo-action', { action: 'start_build', todoId: todo.id })
  const first = await waitFor(async () => {
    const { sessions } = await (await fetchBounded(base + '/api/sessions')).json()
    if (!sessions.length) return null
    const { messages } = await (await fetchBounded(base + '/api/sessions/' + sessions[0].id + '/messages')).json()
    return messages[0]?.content
  }, 5000, 'first prompt')
  assert.ok(first.includes(memory.id) && first.includes(rule.content))
  assert.ok(first.includes(pref.content))
  assert.equal(first.split('记忆首页').length, 2)
  t.diagnostic(`--no-engine project=${project.id} agent=${agent.id} first input: ${memory.id} ${rule.content} + ${pref.content}`)
})
