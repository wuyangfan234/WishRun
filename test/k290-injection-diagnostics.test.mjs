// @tier integration @area knowledge
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildWorkerPrompt, createCoreEngine, createSkillLibrary, formatGlobalSkillIndex, formatSkillIndex, listWorktreeSkills,
} from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createDeferredGate } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const rpc = 'get-injection-diagnostics'
const hidden = { reason: 'not_visible_or_missing' }
const limits = ['INFINITE_CODE_MEMORY_MAX_CHARS', 'INFINITE_CODE_MEMORY_MAX_ITEMS',
  'INFINITE_CODE_DOC_INDEX_MAX_CHARS', 'INFINITE_CODE_DOC_INDEX_MAX_ITEMS']

function setup(t, prompt = async () => {}) {
  const { root, defer } = tempDir(t, 'ic-k290-injection-')
  for (const key of limits) {
    const before = process.env[key]
    delete process.env[key]
    defer(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before })
  }
  const logs = []
  const record = (...args) => logs.push(args)
  const log = { info: record, warn: record, error: record }
  const adapter = { createSession() {}, onUpdate() { return () => {} }, prompt }
  const runtime = createSessionRuntime({ dataDir: root, adapter, log })
  defer(() => runtime.close())
  const core = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, log, startupRecovery: false, drainOnStartup: false })
  defer(() => core.dispose())
  const { db } = core
  const project = db.createProject({ name: 'north', repoPath: join(root, 'repo'), testCommand: 'npm test' })
  const other = db.createProject({ name: 'south' })
  const topic = db.createTopic({ projectId: project.id, title: 'topic' })
  db.updateTopic(topic.id, { sessionId: 'chief', knownMemory: { existing: 'm' }, knownDocuments: { existing: 'd' } })
  const card = db.createTodo({ title: 'task', projectId: project.id, topicId: topic.id, agentId: 'builder-a', reviewerAgentId: 'reviewer-a' })
  const todo = db.updateTodo(card.id, { sessionId: 'worker', reviewSessionId: 'review', worktreePath: join(root, 'card') })
  const diagnose = (sessionId, input = {}) => core.dispatchRpc(rpc, input, { identity: { sessionId } })
  const memory = (id, extra = {}) => db.saveMemory({
    id, scope: 'project', scopeId: project.id, category: 'convention', title: 'private-title', content: 'private-body', ...extra,
  })
  const doc = (id, extra = {}) => db.saveDocument({ id, projectId: project.id, title: 't', content: 'private-doc', ...extra })
  return { root, logs, core, runtime, db, project, other, topic, todo, diagnose, memory, doc }
}

function checkUsage(section, text) {
  assert.equal(section.chars, text.length)
  assert.equal(section.utf8Bytes, Buffer.byteLength(text))
  assert.ok(section.chars <= section.budget.maxChars)
  assert.equal(section.candidates, section.selected + section.omitted)
}

test('#290 scope before counting, ranking and lookup, including reviewer, chief and executor', async t => {
  const { core, db, runtime, other, topic, todo, diagnose, memory, doc } = setup(t)
  memory('mem-project')
  memory('mem-shared', { scope: 'global', scopeId: '' })
  memory('mem-worker', { scope: 'agent', scopeId: todo.agentId })
  doc('doc-project')
  doc('doc-unbound-card', { projectId: '', todoId: todo.id })
  const before = await diagnose('worker', { memoryId: 'unknown', documentId: 'unknown' })
  assert.equal(before.memory.candidates, 3)
  assert.equal(before.documents.candidates, 2)
  assert.deepEqual(before.memory.target, hidden)
  assert.deepEqual(before.documents.target, hidden)

  memory('mem-other', { scopeId: other.id, title: 'hidden-title' })
  memory('mem-review', { scope: 'agent', scopeId: todo.reviewerAgentId })
  doc('doc-other', { projectId: other.id, todoId: todo.id, title: 'hidden-title' })
  doc('doc-workspace', { projectId: '' })
  doc('doc-artifact', { projectId: '', topicId: topic.id, kind: 'artifact' })
  doc('doc-another-topic', { projectId: '', topicId: 'other-topic', kind: 'artifact' })
  const attack = {
    memoryId: 'mem-other', documentId: 'doc-other', query: 'private-query', projectId: other.id,
    identity: { sessionId: 'chief' }, sessionId: 'chief', role: 'chief', chief: true, agentId: todo.reviewerAgentId,
    budget: { maxItems: 1 }, worktreePath: 'elsewhere', seed: true,
  }
  assert.deepEqual(await diagnose('worker', attack), before)
  assert.deepEqual((await diagnose('worker', { memoryId: 'mem-review' })).memory.target, hidden)
  const review = await diagnose('review', { memoryId: 'mem-worker', documentId: 'doc-other' })
  assert.deepEqual(review.memory.target, hidden)
  assert.equal(review.memory.candidates, 3)
  assert.deepEqual(review.documents.target, hidden)
  assert.equal((await diagnose('review', { memoryId: 'mem-review' })).memory.target.reason, 'selected')
  assert.equal(review.worktreeSkills.stopReason, 'not_applicable')
  const chief = await diagnose('chief', attack)
  assert.equal(chief.memory.target.reason, 'outside_injection_scope')
  assert.equal(chief.documents.target.reason, 'outside_injection_scope')
  assert.equal(chief.documents.candidates, 3)
  const exec = runtime.createSession({ role: 'executor', agentId: todo.agentId }).id
  db.startExecutorTurn(topic.id, todo.agentId, exec)
  const executor = await diagnose(exec, { memoryId: 'mem-project', documentId: 'doc-another-topic' })
  assert.equal(executor.memory.candidates, 2)
  assert.deepEqual(executor.memory.target, hidden)
  assert.equal(executor.documents.candidates, 1)
  assert.deepEqual(executor.documents.target, hidden)
  assert.equal((await diagnose(exec, { documentId: 'doc-artifact' })).documents.target.reason, 'selected')
  assert.doesNotMatch(JSON.stringify([before, review, chief, executor]), /private-|hidden-|mem-other|doc-other|doc-another-topic/)

  const denied = await core.dispatchRpc(rpc, attack, { view: attack })
  for (const section of Object.values(denied)) {
    assert.equal(section.stopReason, 'no_scope')
    assert.equal(section.candidates, 0)
  }
  assert.deepEqual(await diagnose('unknown-session', attack), denied)
  t.mock.method(core.orchestrator, 'isRetiredCardSession', sid => sid === 'worker')
  assert.deepEqual(await diagnose('worker', attack), denied)
})

test('#290 real budgets, ranked omissions, body and summary clipping, exact UTF-8 usage', async t => {
  const { db, project, diagnose, memory, doc } = setup(t)
  memory('mem-top', { content: '中文🌲'.repeat(3000) })
  for (let i = 0; i < 10; ++i) memory('mem-' + i, { category: 'general', content: '末'.repeat(150) })
  for (let i = 0; i < 4; ++i) doc('doc-' + i, { content: '句'.repeat(120) })
  db.db.exec('UPDATE documents SET updated_at = 1, created_at = 1; UPDATE memories SET updated_at = 1')
  const first = await diagnose('worker', { memoryId: 'mem-top', documentId: 'doc-0' })
  assert.deepEqual(first.memory.budget, { maxItems: 40, maxChars: 4000 })
  assert.deepEqual(first.documents.budget, { maxItems: 14, maxChars: 2000 })
  assert.equal(first.memory.target.rank, 1)
  assert.deepEqual(first.memory.target.truncations, ['body_budget'])
  assert.deepEqual(first.documents.target.truncations, ['summary_limit'])
  assert.equal(first.documents.truncated, 4)
  assert.equal(first.documents.stopReason, 'all_selected')
  const home = db.selectMemoryHome({ projectId: project.id, seed: false })
  checkUsage(first.memory, home.text)
  assert.equal(first.memory.truncated, home.stats.clipped)
  assert.ok(first.memory.utf8Bytes > first.memory.chars)
  assert.ok(first.memory.overhead.chars > 0)
  const index = () => db.selectDocumentIndex({ projectId: project.id })
  checkUsage(first.documents, index().text)

  process.env.INFINITE_CODE_MEMORY_MAX_CHARS = '500'
  process.env.INFINITE_CODE_DOC_INDEX_MAX_CHARS = '460'
  const small = await diagnose('worker', { memoryId: 'mem-9', documentId: 'doc-1' })
  assert.equal(small.memory.stopReason, 'max_chars')
  assert.deepEqual(small.memory.target, { rank: 11, reason: 'max_chars' })
  assert.equal(small.documents.stopReason, 'max_chars')
  assert.equal(small.documents.selected, 2)
  assert.equal(small.documents.truncated, 2)
  assert.deepEqual(small.documents.target.truncations, ['summary_limit', 'summary_budget'])
  assert.match(index().text, /句{23}…/)
  checkUsage(small.documents, index().text)
  process.env.INFINITE_CODE_DOC_INDEX_MAX_CHARS = '420'
  const bare = (await diagnose('worker', { documentId: 'doc-1' })).documents
  assert.deepEqual(bare.target.truncations, ['summary_limit', 'summary_omitted'])
  assert.doesNotMatch(index().text.split('\n').find(line => line.includes('doc-1')), /句/)
  assert.deepEqual((await diagnose('worker', { documentId: 'doc-2' })).documents.target, { rank: 3, reason: 'max_chars' })
  process.env.INFINITE_CODE_MEMORY_MAX_ITEMS = '1'
  process.env.INFINITE_CODE_DOC_INDEX_MAX_ITEMS = '1'
  const capped = await diagnose('worker', { memoryId: 'mem-0', documentId: 'doc-1' })
  for (const section of [capped.memory, capped.documents]) {
    assert.equal(section.stopReason, 'max_items')
    assert.deepEqual(section.target, { rank: 2, reason: 'max_items' })
  }
})

test('#290 no candidates, disabled memories, inactive records and normalized document text', async t => {
  const { db, runtime, project, diagnose, memory, doc } = setup(t)
  const custom = runtime.createSession({ role: 'custom', projectId: project.id }).id
  db.setMemoryArchived(memory('mem-settings-' + project.id).id)
  memory('mem-pending', { status: 'pending' })
  const empty = await diagnose(custom, { memoryId: 'mem-pending' })
  assert.equal(empty.memory.stopReason, 'no_candidates')
  assert.equal(empty.memory.target.reason, 'not_approved')
  assert.equal(empty.documents.stopReason, 'no_candidates')
  assert.equal((await diagnose(custom, { memoryId: 'mem-settings-' + project.id })).memory.target.reason, 'archived')
  db.updateSettings({ memoryEnabled: false })
  memory('mem-ready')
  doc('doc-short', { title: '原有…', content: 'a' + ' '.repeat(120) + 'b…' })
  doc('doc-long-title', { title: '长'.repeat(90) })
  const result = await diagnose(custom, { memoryId: 'mem-ready', documentId: 'doc-short' })
  assert.equal(result.memory.stopReason, 'disabled')
  assert.equal(result.memory.target.reason, 'disabled')
  checkUsage(result.memory, '')
  assert.equal(result.documents.target.reason, 'selected')
  assert.deepEqual(result.documents.truncations, { title_limit: 1 })
})

test('#290 shared adhoc project cannot expose other card documents or recreate a missing workspace', async t => {
  const { db, topic, doc, diagnose } = setup(t)
  const projectId = db.getAdhocProject().id
  const card = db.createTodo({ projectId, topicId: topic.id, title: 'temporary', agentId: 'builder-a' })
  db.updateTodo(card.id, { sessionId: 'temporary' })
  doc('doc-local', { projectId, todoId: card.id })
  const before = await diagnose('temporary', { documentId: 'missing' })
  assert.equal(before.documents.candidates, 1)
  doc('doc-other-card', { projectId, todoId: 'td-another' })
  const dir = card.deliverable.workspaceDir
  renameSync(dir, dir + '-moved')
  const after = await diagnose('temporary', { documentId: 'doc-other-card' })
  assert.deepEqual(after, before)
  assert.equal(existsSync(dir), false)
})

test('#290 preview leaves both SQLite connections, settings, known hashes, logs and real first prompt unchanged', async t => {
  const gate = createDeferredGate()
  const received = []
  const { core, db, runtime, project, topic, logs, diagnose, doc } = setup(t, async (id, text) => {
    received.push(text)
    await gate.enter()
    return { finishReason: 'stop' }
  })
  const projectId = project.id
  const memoryId = 'mem-settings-' + projectId
  const documentId = doc('doc-live').id
  const custom = runtime.createSession({ role: 'custom', projectId }).id
  const connections = [db.db, runtime.db]
  const snapshot = () => ({
    changes: connections.map(sql => sql.prepare('SELECT total_changes() AS n').get().n),
    settings: db.getSettings(), topic: db.getTopic(topic.id), revision: db.getMemoryRevision(), logCount: logs.length,
  })
  const cleanup = t.mock.method(db, 'runRetentionCleanup', () => assert.fail('preview must not clean up'))
  const before = snapshot()
  const preview = db.selectMemoryHome({ projectId, seed: false, preview: true })
  const docs = db.selectDocumentIndex({ projectId })
  assert.equal(preview.stats.total, 1)
  assert.ok(!db.getMemory(memoryId))
  for (const sql of connections) sql.exec('PRAGMA query_only=ON')
  try {
    const report = await diagnose(custom, { memoryId, documentId })
    assert.equal(report.memory.projectConventionPreview, true)
    assert.equal(report.memory.target.preview, true)
    assert.equal(report.memory.target.chars + report.memory.overhead.chars, preview.text.length)
    assert.equal(report.documents.target.utf8Bytes + report.documents.overhead.utf8Bytes, Buffer.byteLength(docs.text))
    checkUsage(report.memory, preview.text)
    checkUsage(report.documents, docs.text)
    const chief = await core.dispatchRpc(rpc, { memoryId, documentId }, { identity: { sessionId: 'chief' }, view: { sessionId: 'worker' } })
    checkUsage(chief.memory, db.selectMemoryHome({ projectId, chief: true, seed: false, preview: true }).text)
    assert.deepEqual(snapshot(), before)
    assert.ok(!db.getMemory(memoryId))
    assert.equal(cleanup.mock.callCount(), 0)
  } finally {
    for (const sql of connections) sql.exec('PRAGMA query_only=OFF')
  }

  // Only the actual cold turn may persist the convention. Observe the input while it is in flight.
  const run = runtime.run(custom, 'hello', { wait: true })
  try {
    await gate.waitEntered()
    assert.equal(received[0], [preview.text, docs.text, 'hello'].join('\n\n'))
    assert.ok(db.getMemory(memoryId))
    const active = snapshot()
    const again = await diagnose(custom, { memoryId, documentId })
    assert.equal(again.memory.projectConventionPreview, undefined)
    checkUsage(again.memory, preview.text)
    assert.deepEqual(snapshot(), active)
  } finally {
    gate.release()
    await run
  }
  await runtime.run(custom, 'again', { wait: true })
  assert.deepEqual(received.slice(1), ['again'])
})

test('#290 worker skill indexes use separate budgets, shadowing and approved files only, never ingest the inbox', async t => {
  const { root, todo, project, db, diagnose, memory, doc } = setup(t)
  const projectId = project.id
  memory('mem-skill')
  doc('doc-skill')
  const initial = await diagnose('worker')
  const lib = createSkillLibrary({ dataDir: root })
  const title = '内部提示'.repeat(56)
  const addSkill = (name, dir = todo.worktreePath) => {
    const path = join(dir, '.agents', 'skills', name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'SKILL.md'), '---\nname: ' + name + '\ndescription: ' + title + '\n---\nprivate-skill-body')
  }
  addSkill('other-tree', project.repoPath)
  for (let i = 0; i < 10; ++i) {
    addSkill('local-' + i)
    const name = 'shared-' + i
    lib.writeGlobalSkill({ name, description: title, content: 'private-skill-body' })
    lib.reviewGlobalSkill({ name, status: 'approved' })
  }
  for (const name of ['local-9', 'pending', 'changed']) {
    const entry = lib.writeGlobalSkill({ name, description: 'hidden-desc', content: 'private' })
    if (name !== 'pending') lib.reviewGlobalSkill({ name, status: 'approved' })
    if (name === 'changed') writeFileSync(entry.path, 'edited')
  }
  const inbox = join(lib.inboxDirFor(todo.id), 'new-skill')
  mkdirSync(inbox, { recursive: true })
  const drop = join(inbox, 'SKILL.md')
  writeFileSync(drop, '---\nname: new-skill\ndescription: example\n---\nprivate')
  const skills = listWorktreeSkills(todo.worktreePath).skills
  const globalSkills = lib.listGlobalSkills({ status: 'approved' })
  const prompt = () => buildWorkerPrompt({
    todo, project, memoryHome: db.selectMemoryHome({ projectId, seed: false }).text,
    documentIndex: db.selectDocumentIndex({ projectId }).text, skills, globalSkills,
  })
  const before = prompt()
  const result = await diagnose('worker', { worktreeSkillDir: 'local-9', globalSkillName: 'local-9' })
  const { worktreeSkills, globalSkills: shared } = result
  assert.deepEqual(result.memory, initial.memory)
  assert.deepEqual(result.documents, initial.documents)
  assert.equal(worktreeSkills.budget.maxChars, 1600)
  assert.equal(shared.budget.maxChars, 1200)
  for (const section of [worktreeSkills, shared]) {
    assert.equal(section.candidates, 10)
    assert.equal(section.stopReason, 'max_chars')
    assert.ok(section.selected > 0)
    assert.equal(section.truncated, section.selected)
    assert.equal(section.truncations.description_limit, section.selected)
  }
  const repoText = formatSkillIndex(skills)
  const globalText = formatGlobalSkillIndex(globalSkills.filter(s => s.name !== 'local-9'))
  assert.ok(before.includes(repoText) && before.includes(globalText))
  checkUsage(worktreeSkills, repoText)
  checkUsage(shared, globalText)
  assert.deepEqual(worktreeSkills.target, { rank: 10, reason: 'max_chars' })
  assert.deepEqual(shared.target, { reason: 'shadowed' })
  for (const name of ['pending', 'changed', 'new-skill', 'missing']) {
    const report = await diagnose('worker', { globalSkillName: name, worktreeSkillDir: 'other-tree' })
    assert.deepEqual(report.globalSkills.target, hidden)
    assert.deepEqual(report.worktreeSkills.target, hidden)
  }
  assert.doesNotMatch(JSON.stringify(result), /private|内部提示|SKILL\.md|hidden-desc|local-9|shared-/)
  assert.equal((await diagnose('review')).globalSkills.candidates, 0)
  assert.equal((await diagnose('chief')).worktreeSkills.candidates, 0)
  assert.ok(existsSync(drop) && readFileSync(drop, 'utf8').includes('private'))
  assert.equal(lib.getGlobalSkill('new-skill'), null)
  assert.equal(prompt(), before)
})
