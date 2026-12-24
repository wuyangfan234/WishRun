// @tier integration @area knowledge
// #62 记忆治理：SQL 过滤 + 注入预算与截断告知 + 归档（不注入、可恢复、不破坏待审队列）+ 合并保留来源 + 旧 query 兼容。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { formatMemoryIndex } from '../src/core/prompts.mjs'
import { countBuckets, memorySection, seedK62Memories } from './helpers/k62-seed.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function fakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  const ensure = id => { if (!sessions.has(id)) sessions.set(id, { id, running: false, messages: [] }); return sessions.get(id) }
  return {
    runs,
    createSession() { seq += 1; const id = `sess-${seq}`; ensure(id); return { id } },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) { ensure(sessionId).running = true; seq += 1; runs.push({ sessionId, prompt: String(prompt) }); return { run_id: `run-${seq}` } },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()],
  }
}

async function withEngine(fn) {
  const root = makeTempRoot('ic-k62-')
  const runtime = fakeRuntime()
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet })
  try {
    engine.db.updateSettings({ maxConcurrentBuilds: 10 })
    const mk = async name => {
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      return (await engine.dispatchRpc('add-project', { name, repoPath: dir, ownerAgentId: 'agent-builder' })).project
    }
    const p1 = await mk('this-project')
    const p2 = await mk('other-project')
    await fn({ engine, runtime, p1, p2 })
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

async function buildPrompt(engine, runtime, project, title = 'K62 card') {
  const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title, kind: 'code', spec: title })
  await engine.orchestrator.startBuild({ todoId: todo.id })
  return runtime.runs.at(-1).prompt
}

test('#62 200 memories: budget cuts to 40, tells the prompt how many were left out, other project/agent = 0', async () => {
  await withEngine(async ({ engine, runtime, p1, p2 }) => {
    seedK62Memories(engine.db, { projectId: p1.id, otherProjectId: p2.id, agentId: 'agent-builder', otherAgentId: 'agent-reviewer' })
    assert.equal(engine.db.listMemories({ archived: 'include' }).length, 200)
    const prompt = await buildPrompt(engine, runtime, p1)
    const section = memorySection(prompt)
    const counts = countBuckets(section)
    assert.equal(counts.OTHER, 0, 'other project memories are never injected')
    assert.equal(counts.OTHERAGENT, 0, 'other agent memories are never injected')
    const injected = counts.THIS + counts.GLOBAL + counts.AGENT
    assert.equal(injected, 40, `default budget = 40 entries (got ${JSON.stringify(counts)})`)
    assert.ok(section.includes('另有 80 条记忆因预算未注入'), 'truncation is announced with the exact remainder')
    assert.ok(section.includes('已注入 40 / 总 120'))
    assert.ok(/list_memories/.test(section) && /get_memory/.test(section), 'the notice says how to look the rest up')
    const lines = section.split('\n').filter(l => l.startsWith('- ['))
    assert.equal(lines.length, 41, '40 memories + 1 notice line')
    assert.ok(section.length <= 12000 + 600, 'index stays within the char budget (+ the notice line)')
  })
})

test('#62 priority: pitfall first, then convention…, newest first inside a category', async () => {
  await withEngine(async ({ engine, p1 }) => {
    const mk = (id, category, t) => {
      engine.db.saveMemory({ id, scope: 'project', scopeId: p1.id, category, title: id, content: 'c', status: 'approved' })
      engine.db.db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(t, id)
    }
    mk('m-general-new', 'general', 9000)
    mk('m-pitfall-old', 'pitfall', 1000)
    mk('m-pitfall-new', 'pitfall', 5000)
    mk('m-conv', 'convention', 8000)
    const { memories, stats } = engine.db.selectMemoriesForInjection({ projectId: p1.id, budget: { maxItems: 3 } })
    assert.deepEqual(memories.slice(0, 3).map(m => m.id), ['m-pitfall-new', 'm-pitfall-old', 'm-conv'])
    assert.equal(memories[3].title, '另有 1 条记忆因预算未注入')
    assert.equal(stats.injected, 3)
    assert.equal(stats.total, 4)
  })
})

test('#62 char budget: stops at the first entry that would overflow; env override is honoured', async () => {
  await withEngine(async ({ engine, p1 }) => {
    for (let i = 0; i < 10; i += 1) {
      engine.db.saveMemory({ id: `m-${i}`, scope: 'global', category: 'general', title: `T${i}`, content: 'y'.repeat(400), status: 'approved' })
    }
    const one = formatMemoryIndex([engine.db.getMemory('m-0')]).length
    const r = engine.db.selectMemoriesForInjection({ projectId: p1.id, budget: { maxChars: one * 3 + 2 } })
    assert.equal(r.stats.injected, 3)
    assert.equal(r.stats.omitted, 7)
    assert.ok(r.stats.injectedChars <= one * 3 + 2)
    assert.equal(formatMemoryIndex(r.memories.slice(0, 3)).length, r.stats.injectedChars, 'char count = exactly what formatMemoryIndex emits')
    const viaEnv = engine.db.selectMemoriesForInjection({ projectId: p1.id, env: { INFINITE_CODE_MEMORY_MAX_ITEMS: '2' } })
    assert.equal(viaEnv.stats.injected, 2)
    const none = engine.db.selectMemoriesForInjection({ projectId: p1.id, budget: { maxItems: 40 } })
    assert.equal(none.stats.omitted, 0)
    assert.ok(!none.memories.some(m => m.notice), 'no notice when nothing was cut')
  })
})

test('#62 injection reads SQL-filtered rows, never the whole table', async () => {
  await withEngine(async ({ engine, runtime, p1, p2 }) => {
    engine.db.saveMemory({ scope: 'project', scopeId: p1.id, category: 'pitfall', title: 'K62 mine', content: 'a', status: 'approved' })
    engine.db.saveMemory({ scope: 'project', scopeId: p2.id, category: 'pitfall', title: 'K62 theirs', content: 'b', status: 'approved' })
    const original = engine.db.listMemories
    engine.db.listMemories = () => { throw new Error('full-table listMemories must not be used for injection') }
    try {
      const prompt = await buildPrompt(engine, runtime, p1)
      assert.ok(prompt.includes('K62 mine'))
      assert.ok(!prompt.includes('K62 theirs'))
    } finally {
      engine.db.listMemories = original
    }
    const rows = engine.db.listInjectableMemories({ projectId: p1.id })
    assert.deepEqual(rows.map(m => m.title).sort(), ['K62 mine', '项目开发规范（来自项目设置）'])
    assert.ok(rows.every(m => m.scopeId === p1.id))
  })
})

test('#62 archive: not injected, hidden by default (MCP list_memories too), restorable, pending refused', async () => {
  await withEngine(async ({ engine, runtime, p1 }) => {
    const a = engine.db.saveMemory({ scope: 'project', scopeId: p1.id, category: 'pitfall', title: 'K62 archived one', content: 'a', status: 'approved' })
    const p = engine.db.saveMemory({ scope: 'project', scopeId: p1.id, category: 'pitfall', title: 'K62 pending one', content: 'p', status: 'pending' })
    const before = engine.db.getMemory(a.id).updatedAt
    // Archive through the existing save-memory RPC (no new RPC case).
    const res = await engine.dispatchRpc('save-memory', { id: a.id, archived: true })
    assert.ok(res.memory.archivedAt > 0)
    assert.equal(res.memory.status, 'approved', 'review status untouched')
    assert.equal(engine.db.getMemory(a.id).updatedAt, before, 'archiving is not an edit')
    assert.ok(!(await buildPrompt(engine, runtime, p1, 'after archive')).includes('K62 archived one'))
    const def = await engine.dispatchRpc('list-memories', {})
    assert.ok(!def.memories.some(m => m.id === a.id), 'default list hides archived')
    const only = await engine.dispatchRpc('list-memories', { archived: 'only' })
    assert.deepEqual(only.memories.map(m => m.id), [a.id])
    // #140: read as a p1 card session, so the row is hidden by the archive rule and not by the read scope.
    const reader = engine.db.createTodo({ projectId: p1.id, title: 'K62 reader' })
    engine.db.updateTodo(reader.id, { sessionId: 'build-k62' })
    const shown = engine.db.saveMemory({ scope: 'project', scopeId: p1.id, category: 'pitfall', title: 'K62 shown one', content: 's', status: 'approved' })
    const mcp = await engine.orchestrator.tools.get('list_memories').execute(
      { scope: 'project', scope_id: p1.id }, { identity: { sessionId: 'build-k62' } })
    assert.ok(mcp.data.memories.some(m => m.id === shown.id), 'positive control: the card sees its project rows')
    assert.ok(!mcp.data.memories.some(m => m.id === a.id), 'workers do not see archived rows')
    // pending queue intact; pending cannot be archived
    assert.deepEqual(engine.db.listMemories({ status: 'pending' }).map(m => m.id), [p.id])
    await assert.rejects(engine.dispatchRpc('save-memory', { id: p.id, archived: true }), /待审核的记忆不能归档/)
    // restore
    const back = await engine.dispatchRpc('save-memory', { id: a.id, archived: false })
    assert.equal(back.memory.archivedAt, 0)
    assert.ok((await buildPrompt(engine, runtime, p1, 'after restore')).includes('K62 archived one'))
    // MCP approve/update keeps the archive flag (orthogonal column)
    await engine.dispatchRpc('save-memory', { id: a.id, archived: true })
    const topic = engine.db.createTopic({ projectId: p1.id })
    engine.db.updateTopic(topic.id, { sessionId: 'chief-k62' })
    const rejected = await engine.orchestrator.tools.get('manage_memory').execute(
      { action: 'reject', memory_id: a.id, reason: 'x' }, { identity: { sessionId: 'chief-k62' } })
    assert.equal(rejected.data.memory.status, 'rejected')
    assert.ok(engine.db.getMemory(a.id).archivedAt > 0)
    const ov = engine.db.memoryOverview()
    assert.equal(ov.archived, 1)
    assert.equal(ov.byStatus.pending, 1)
  })
})

test('#62 merge: new memory keeps source ids; sources stay unless explicitly archived/deleted', async () => {
  await withEngine(async ({ engine, p1 }) => {
    const a = engine.db.saveMemory({ scope: 'project', scopeId: p1.id, category: 'pitfall', title: 'A', content: 'aa', status: 'approved' })
    const b = engine.db.saveMemory({ scope: 'project', scopeId: p1.id, category: 'pitfall', title: 'B', content: 'bb', status: 'approved' })
    const merged = (await engine.dispatchRpc('save-memory', {
      scope: 'project', scopeId: p1.id, category: 'pitfall', title: 'A+B', content: 'aa\n\nbb', status: 'approved', mergedFrom: [a.id, b.id],
    })).memory
    assert.deepEqual(merged.mergedFrom, [a.id, b.id])
    assert.ok(engine.db.getMemory(a.id) && engine.db.getMemory(b.id), 'sources are not deleted automatically')
    await assert.rejects(engine.dispatchRpc('save-memory', { title: 'x', content: 'y', mergedFrom: ['mem-nope'] }), /合并来源记忆不存在/)
    await assert.rejects(engine.dispatchRpc('save-memory', { title: 'x', content: 'z'.repeat(4001), mergedFrom: [a.id] }), /超过 4000 字上限/)
  })
})

test('#62 old query shapes still work (positive control, green on old code too)', async () => {
  await withEngine(async ({ engine, p1 }) => {
    engine.db.saveMemory({ scope: 'global', category: 'general', title: 'G', content: 'g', status: 'approved' })
    engine.db.saveMemory({ scope: 'project', scopeId: p1.id, category: 'pitfall', title: 'P', content: 'p', status: 'pending' })
    assert.equal(engine.db.listMemories().length, 2)
    assert.deepEqual(engine.db.listMemories({ status: 'approved' }).map(m => m.title), ['G'])
    assert.deepEqual(engine.db.listMemories({ scope: 'project', scopeId: p1.id }).map(m => m.title), ['P'])
    assert.deepEqual(engine.db.listMemories({ query: 'G' }).map(m => m.title), ['G'])
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 52, 'expected native MCP tool count')
  })
})

test('#62 listMemoriesPage: SQL LIMIT/OFFSET with total; boundaries', async () => {
  await withEngine(async ({ engine }) => {
    for (let i = 0; i < 45; i += 1) engine.db.saveMemory({ id: `m-${String(i).padStart(2, '0')}`, scope: 'global', title: `t${i}`, content: 'c', status: 'approved' })
    const p1 = engine.db.listMemoriesPage({ limit: 20, offset: 0 })
    assert.equal(p1.total, 45)
    assert.equal(p1.memories.length, 20)
    assert.equal(engine.db.listMemoriesPage({ limit: 20, offset: 40 }).memories.length, 5)
    assert.equal(engine.db.listMemoriesPage({ limit: 20, offset: 60 }).memories.length, 0)
    assert.equal(engine.db.countMemories({ status: 'approved' }), 45)
  })
})
