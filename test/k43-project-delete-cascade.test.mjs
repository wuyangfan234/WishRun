// @tier integration @area projects todos
// #43 项目删除级联：停构建 + 清 worktree + 8 张 project_id 表级联删除。
// Must fail on the old single-table implementation (DELETE FROM projects WHERE id = ?).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine, gitExec } from '../src/core/index.mjs'
import { removeWorktree } from '../src/core/git-engine.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const PROJECT_TABLES = ['topics', 'todos', 'todo_queue', 'documents', 'schedules', 'usage_records', 'todo_counters', 'memory_tokens']

function createHangingAdapter(id, { hang = false } = {}) {
  const listeners = new Set()
  const pending = new Map()
  return {
    id,
    models: [{ id: `${id}-default`, harness: `${id}-acp` }],
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId) {
      if (!hang) {
        for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: 'ok' })
        return { stopReason: 'end_turn' }
      }
      // A build that only ends when it is cancelled (real runtime.stop -> adapter.cancel).
      await new Promise(resolve => pending.set(sessionId, resolve))
      return { stopReason: 'cancelled' }
    },
    async cancel(sessionId) {
      const fn = pending.get(sessionId)
      pending.delete(sessionId)
      if (fn) fn()
    },
    pendingCount: () => pending.size,
  }
}

async function waitFor(predicate, timeoutMs = 8000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, stepMs))
  }
  throw new Error('waitFor timed out')
}

async function initRepo(dir) {
  mkdirSync(dir, { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: dir })
  await gitExec(['config', 'user.email', 'ci@infinite-code.local'], { cwd: dir })
  await gitExec(['config', 'user.name', 'Infinite CI'], { cwd: dir })
  writeFileSync(join(dir, 'index.mjs'), 'export const value = 1\n')
  await gitExec(['add', '-A'], { cwd: dir })
  await gitExec(['commit', '-m', 'initial'], { cwd: dir })
  return dir
}

function countRows(db, projectId) {
  const out = {}
  for (const t of PROJECT_TABLES) out[t] = Number(db.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id = ?`).get(projectId).n)
  return out
}

test('#43 delete-project stops running builds, removes worktrees and cascades all 8 project_id tables', async () => {
  const root = makeTempRoot('ic-k43-')
  const dataDir = join(root, 'data')
  const repoDir = await initRepo(join(root, 'repo'))
  const otherRepo = await initRepo(join(root, 'other'))
  const codex = createHangingAdapter('codex', { hang: true })
  const adapters = new Map([
    ['hermes', createHangingAdapter('hermes')],
    ['codex', codex],
    ['claude', createHangingAdapter('claude')],
  ])
  let engine = null
  let runtime = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      mcpServerName: 'infinite-code',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: { info() {}, warn() {}, error() {} },
    })
    engine = createCoreEngine({
      dataDir,
      workspaceDir: join(root, 'ws'),
      runtime,
      adapters,
      defaultHarness: 'hermes-acp',
      log: { info() {}, warn() {}, error() {} },
    })
    const db = engine.db
    db.updateSettings({ maxConcurrentBuilds: 1 })

    const { project } = await engine.dispatchRpc('add-project', {
      name: 'doomed', repoPath: repoDir, defaultBranch: 'main', testCommand: '', ownerAgentId: 'agent-builder',
    })
    const { project: keep } = await engine.dispatchRpc('add-project', { name: 'keeper', repoPath: otherRepo, defaultBranch: 'main' })
    const pid = project.id

    // Every one of the 8 project_id tables gets at least one row for the doomed project.
    const topic = db.createTopic({ title: 'doomed topic', projectId: pid })
    db.appendTopicMessage(topic.id, { role: 'user', content: 'hello' })
    db.enqueueTopicMessage(topic.id, 'queued follow-up')
    const { todo: running } = await engine.orchestrator.createTodo({ projectId: pid, topicId: topic.id, title: 'running card', spec: 'hang' })
    const { todo: waiting } = await engine.orchestrator.createTodo({ projectId: pid, title: 'queued card', spec: 'wait' })
    const { todo: idle } = await engine.orchestrator.createTodo({ projectId: pid, title: 'idle card', spec: 'idle' })
    db.setTodoWatch({ todoId: idle.id, topicId: topic.id })
    db.saveDocument({ projectId: pid, title: 'doomed doc', content: 'x' })
    db.saveSchedule({ projectId: pid, todoId: idle.id, frequency: 'daily', enabled: false, nextRunAt: Date.now() + 864e5 })
    db.recordUsage({ projectId: pid, todoId: idle.id, sessionId: 's-1', inputTokens: 10, outputTokens: 5 })
    db.issueMemoryToken({ projectId: pid, todoId: idle.id })
    // The other project keeps its rows.
    const keepTopic = db.createTopic({ title: 'keeper topic', projectId: keep.id })
    const { todo: keepTodo } = await engine.orchestrator.createTodo({ projectId: keep.id, title: 'keeper card' })

    await engine.orchestrator.startBuild({ todoId: running.id })
    const live = await waitFor(() => {
      const t = db.getTodo(running.id)
      return t.phase === 'building' && t.sessionId && runtime.isRunning(t.sessionId) && t.worktreePath && existsSync(t.worktreePath) ? t : null
    })
    await engine.orchestrator.startBuild({ todoId: waiting.id })
    assert.equal(db.getTodo(waiting.id).phase, 'queued', 'second card waits in the queue (max 1 concurrent build)')

    const before = countRows(db, pid)
    for (const t of PROJECT_TABLES) assert.ok(before[t] > 0, `fixture seeds ${t}`)

    // Preview: exact counts, nothing stopped or deleted.
    const preview = await engine.dispatchRpc('delete-project', { id: pid, dryRun: true })
    assert.equal(preview.deleted, false)
    assert.deepEqual(preview.preview.cascade, before)
    assert.equal(preview.preview.running, 1, 'one building card')
    assert.equal(preview.preview.queued, 1, 'one queued card')
    assert.equal(preview.preview.children.topic_messages, 1)
    assert.ok(db.getProject(pid), 'dry run keeps the project')
    assert.ok(runtime.isRunning(live.sessionId), 'dry run keeps the build running')

    // Record every todo write so the stop reason is observable after the rows are gone.
    const writes = []
    const origUpdate = db.updateTodo
    db.updateTodo = (id, patch) => { writes.push({ id, patch }); return origUpdate(id, patch) }

    const res = await engine.dispatchRpc('delete-project', { id: pid })
    db.updateTodo = origUpdate

    assert.equal(res.deleted, true)
    assert.deepEqual(res.preview.cascade, before, 'pre-delete counts reported')
    // The queue row is already gone when the transaction runs: cancelBuild removes it while stopping the card.
    assert.equal(res.cascade.todo_queue, 0)
    assert.deepEqual({ ...res.cascade, todo_queue: before.todo_queue }, before, 'per-table affected rows reported')
    assert.deepEqual(res.children, preview.preview.children, 'child rows deleted = previewed')
    for (const t of ['topic_messages', 'topic_queue', 'todo_watches']) assert.ok(res.children[t] >= 1, `child rows of ${t} deleted`)

    // Running + queued cards were stopped through the cancel chain, with the reason on the timeline.
    const stoppedIds = res.stopped.filter(s => s.ok).map(s => s.todoId).sort()
    assert.deepEqual(stoppedIds, [running.id, waiting.id].sort())
    assert.equal(res.stopped.find(s => s.todoId === running.id).fromPhase, 'building')
    assert.equal(res.stopped.find(s => s.todoId === running.id).toPhase, 'todo')
    for (const id of [running.id, waiting.id]) {
      const w = writes.find(x => x.id === id && Array.isArray(x.patch.timeline))
      assert.ok(w, `timeline written for ${id}`)
      assert.equal(w.patch.timeline.at(-1).event, '项目被移除，构建已停止')
    }
    await waitFor(() => !runtime.isRunning(live.sessionId))
    assert.equal(codex.pendingCount(), 0, 'engine prompt was cancelled')

    // Worktree removed from disk; the repository itself is untouched.
    assert.equal(existsSync(live.worktreePath), false, 'worktree directory removed')
    assert.ok(res.worktrees.removed.some(w => w.todoId === running.id))
    assert.deepEqual(res.worktrees.failed, [])
    assert.ok(existsSync(join(repoDir, 'index.mjs')), 'repo on disk kept')
    const wtList = (await gitExec(['worktree', 'list', '--porcelain'], { cwd: repoDir })).stdout
    assert.ok(!wtList.includes(live.worktreePath.replaceAll('\\', '/')), 'git no longer lists the worktree')

    // All 8 tables: zero rows for the project; child rows gone; nothing left that throws Project not found.
    assert.deepEqual(countRows(db, pid), Object.fromEntries(PROJECT_TABLES.map(t => [t, 0])))
    assert.ok(!db.getProject(pid), "project row gone")
    assert.equal(Number(db.db.prepare('SELECT COUNT(*) AS n FROM topic_messages WHERE topic_id = ?').get(topic.id).n), 0)
    assert.equal(Number(db.db.prepare('SELECT COUNT(*) AS n FROM topic_queue WHERE topic_id = ?').get(topic.id).n), 0)
    assert.equal(Number(db.db.prepare('SELECT COUNT(*) AS n FROM todo_watches WHERE topic_id = ?').get(topic.id).n), 0)
    assert.ok(!res.state.todos.some(t => t.projectId === pid), 'state has no orphan cards')
    assert.ok(!res.state.topics.some(t => t.projectId === pid), 'state has no orphan topics')

    // Other project untouched.
    assert.ok(db.getProject(keep.id))
    assert.ok(db.getTopic(keepTopic.id))
    assert.ok(db.getTodo(keepTodo.id))
  } finally {
    if (runtime) runtime.close()
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#43 plain delete-project (no preview) leaves zero rows in all 8 project_id tables', async () => {
  const root = makeTempRoot('ic-k43-plain-')
  let engine = null
  try {
    engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), adapters: new Map(), log: { info() {}, warn() {}, error() {} } })
    const db = engine.db
    const { project } = await engine.dispatchRpc('add-project', { name: 'plain', repoPath: root })
    const pid = project.id
    const topic = db.createTopic({ title: 't', projectId: pid })
    db.appendTopicMessage(topic.id, { role: 'user', content: 'hi' })
    const { todo } = await engine.orchestrator.createTodo({ projectId: pid, topicId: topic.id, title: 'c' })
    db.enqueueTodoBuild({ todoId: todo.id, projectId: pid })
    db.saveDocument({ projectId: pid, title: 'd', content: 'x' })
    db.saveSchedule({ projectId: pid, todoId: todo.id, enabled: false })
    db.recordUsage({ projectId: pid, todoId: todo.id, inputTokens: 1 })
    db.issueMemoryToken({ projectId: pid, todoId: todo.id })
    for (const [t, n] of Object.entries(countRows(db, pid))) assert.ok(n > 0, `fixture seeds ${t}`)

    const res = await engine.dispatchRpc('delete-project', { id: pid })
    assert.equal(res.deleted, true)
    assert.deepEqual(countRows(db, pid), Object.fromEntries(PROJECT_TABLES.map(t => [t, 0])), 'no orphan rows')
    assert.equal(Number(db.db.prepare('SELECT COUNT(*) AS n FROM topic_messages WHERE topic_id = ?').get(topic.id).n), 0)
  } finally {
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#43 deleteProjectCascade is one transaction: a failure rolls every table back', async () => {
  const root = makeTempRoot('ic-k43-tx-')
  let engine = null
  try {
    engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), adapters: new Map(), log: { info() {}, warn() {}, error() {} } })
    const db = engine.db
    const p = db.createProject({ name: 'tx', repoPath: root })
    db.createTopic({ title: 't', projectId: p.id })
    await engine.orchestrator.createTodo({ projectId: p.id, title: 'c' })
    const before = countRows(db, p.id)
    // Make the last step (projects row) fail inside the transaction.
    db.db.exec("CREATE TRIGGER k43_block BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'blocked'); END")
    assert.throws(() => db.deleteProjectCascade(p.id), /blocked/)
    assert.deepEqual(countRows(db, p.id), before, 'nothing deleted when the transaction aborts')
    db.db.exec('DROP TRIGGER k43_block')
    const res = db.deleteProjectCascade(p.id)
    assert.equal(res.deleted, true)
    assert.equal(res.cascade.todos, 1)
    assert.equal(res.cascade.topics, 1)
    assert.equal(res.cascade.todo_counters, 1)
  } finally {
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#43 delete-project only removes worktrees under its own worktreesRoot; foreign worktrees and their branches are left untouched', async () => {
  const root = makeTempRoot('ic-k43-own-')
  const dataDir = join(root, 'data')
  let engine = null
  try {
    const repoDir = await initRepo(join(root, 'repo'))
    engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), adapters: new Map(), log: { info() {}, warn() {}, error() {} } })
    const db = engine.db
    const { project } = await engine.dispatchRpc('add-project', { name: 'own', repoPath: repoDir, defaultBranch: 'main' })
    const pid = project.id
    const branchExists = async b => (await gitExec(['branch', '--list', b], { cwd: repoDir })).stdout.trim().length > 0

    // A: another tool's real git worktree outside worktreesRoot (like migrated the legacy plugin cards), with an
    //    uncommitted file. Its branch is fully merged, so `git branch -d` would succeed if it were attempted.
    const foreignWt = join(root, 'other-tool', 'worktrees', 'proj-x-1')
    await gitExec(['worktree', 'add', '-b', 'other-tool/card-1', foreignWt, 'main'], { cwd: repoDir })
    writeFileSync(join(foreignWt, 'uncommitted.txt'), 'work in progress\n')
    // B: a plain directory (not a worktree) outside worktreesRoot.
    const plainDir = join(root, 'plain-dir')
    mkdirSync(plainDir, { recursive: true })
    writeFileSync(join(plainDir, 'keep.txt'), 'keep me\n')
    // C: this kernel's own worktree under worktreesRoot: must still be cleaned.
    const ownWt = join(dataDir, 'worktrees', `${pid}-3-abc`)
    await gitExec(['worktree', 'add', '-b', 'infinite-code/own-3', ownWt, 'main'], { cwd: repoDir })

    const mk = async (title, worktreePath, branchName) => {
      const { todo } = await engine.orchestrator.createTodo({ projectId: pid, title })
      db.updateTodo(todo.id, { phase: 'done', worktreePath, branchName })
      return todo.id
    }
    const idA = await mk('foreign worktree card', foreignWt, 'other-tool/card-1')
    const idB = await mk('plain dir card', plainDir, '')
    const idC = await mk('own worktree card', ownWt, 'infinite-code/own-3')

    const res = await engine.dispatchRpc('delete-project', { id: pid })
    assert.equal(res.deleted, true)

    // Foreign paths: untouched on disk, branch kept, reported as skipped and never as removed.
    assert.ok(existsSync(join(foreignWt, 'uncommitted.txt')), 'foreign worktree and its uncommitted file kept')
    assert.ok(existsSync(join(plainDir, 'keep.txt')), 'plain directory and its file kept')
    assert.ok(await branchExists('other-tool/card-1'), 'foreign branch not deleted')
    assert.ok((await gitExec(['worktree', 'list', '--porcelain'], { cwd: repoDir })).stdout.includes('other-tool/card-1'), 'foreign worktree still registered')
    const skipped = res.worktrees.skipped || []
    assert.deepEqual(skipped.map(s => s.todoId).sort(), [idA, idB].sort())
    for (const s of skipped) assert.equal(s.reason, 'outside-allowed-root')
    assert.ok(!res.worktrees.removed.some(w => w.todoId === idA || w.todoId === idB), 'skipped items not in removed')
    assert.ok(res.worktrees.keptBranches.includes('other-tool/card-1'))
    assert.deepEqual(res.worktrees.failed, [])

    // Own worktree under worktreesRoot: still removed, merged branch deleted.
    assert.equal(existsSync(ownWt), false, 'own worktree removed')
    const own = res.worktrees.removed.find(w => w.todoId === idC)
    assert.ok(own, 'own worktree reported as removed')
    assert.equal(own.branchDeleted, true)
    assert.equal(await branchExists('infinite-code/own-3'), false, 'own merged branch deleted')
  } finally {
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#43 removeWorktree rmSync fallback only hits a registered worktree inside allowedRoot', async () => {
  const root = makeTempRoot('ic-k43-rm-')
  try {
    const repoDir = await initRepo(join(root, 'repo'))
    const allowedRoot = join(root, 'wt-root')
    // Inside allowedRoot but NOT a registered worktree: `git worktree remove` fails, and rmSync must not run.
    const strayInRoot = join(allowedRoot, 'stray')
    mkdirSync(strayInRoot, { recursive: true })
    writeFileSync(join(strayInRoot, 'f.txt'), 'x')
    const r1 = await removeWorktree({ repoPath: repoDir, worktreePath: strayInRoot, allowedRoot })
    assert.equal(r1.worktreeRemoved, false)
    assert.ok(existsSync(join(strayInRoot, 'f.txt')), 'unregistered dir inside allowedRoot kept')
    // No allowedRoot (legacy callers): an unregistered directory is still never force-deleted.
    const plain = join(root, 'plain')
    mkdirSync(plain)
    writeFileSync(join(plain, 'f.txt'), 'x')
    const r2 = await removeWorktree({ repoPath: repoDir, worktreePath: plain })
    assert.equal(r2.worktreeRemoved, false)
    assert.ok(existsSync(join(plain, 'f.txt')), 'unregistered dir kept without allowedRoot')
    // The repository itself is never removed.
    await removeWorktree({ repoPath: repoDir, worktreePath: repoDir, allowedRoot: root })
    assert.ok(existsSync(join(repoDir, 'index.mjs')), 'repo itself kept')
    // Outside allowedRoot: skipped with the documented shape, nothing on disk touched.
    const r3 = await removeWorktree({ repoPath: repoDir, worktreePath: plain, branchName: 'main', deleteBranch: true, allowedRoot })
    assert.deepEqual(
      { ok: r3.ok, skipped: r3.skipped, reason: r3.reason, worktreeRemoved: r3.worktreeRemoved, branchDeleted: r3.branchDeleted },
      { ok: true, skipped: true, reason: 'outside-allowed-root', worktreeRemoved: false, branchDeleted: false },
    )
    assert.ok((await gitExec(['branch', '--list', 'main'], { cwd: repoDir })).stdout.includes('main'), 'branch of a skipped worktree kept')
    // A registered worktree inside allowedRoot is removed normally.
    const own = join(allowedRoot, 'own')
    await gitExec(['worktree', 'add', '-b', 'own-b', own, 'main'], { cwd: repoDir })
    const r4 = await removeWorktree({ repoPath: repoDir, worktreePath: own, branchName: 'own-b', deleteBranch: 'merged', allowedRoot })
    assert.equal(r4.worktreeRemoved, true)
    assert.equal(r4.branchDeleted, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
