// @tier integration @area todos
// #45 任务卡删除安全化：停运行 + 清 worktree 与分支 + 8 张 todo_id 表级联（+ attachments 按归属）。
// #47 documents 改 detach（todo_id 置空、文档保留），与 the legacy plugin deleteTodoCascade 不碰 documents 对齐。
// Must fail on the old single-table implementation (`case 'delete': db.deleteTodo(todoId)`).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine, gitExec } from '../src/core/index.mjs'
import { isWorktreeRegistered } from './helpers/git-worktree.mjs'
import { summarizeTodoDelete, todoDeleteConfirmLines, todoDeleteTone } from '../frontend/src/lib/todo-delete.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

// Every table carrying the card id (`memories` keys it as source_todo_id).
const TODO_TABLES = {
  memories: 'source_todo_id',
  todo_watches: 'todo_id',
  todo_queue: 'todo_id',
  documents: 'todo_id',
  schedules: 'todo_id',
  usage_records: 'todo_id',
  wake_log: 'todo_id',
  memory_tokens: 'todo_id',
  work_journal: 'todo_id',
  work_journal_pending: 'todo_id',
  artifacts: 'todo_id',
  artifact_versions: 'todo_id',
  external_waits: 'todo_id',
}
const quiet = { info() {}, warn() {}, error() {} }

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

function countRows(db, todoId) {
  const out = { todos: Number(db.db.prepare('SELECT COUNT(*) AS n FROM todos WHERE id = ?').get(todoId).n) }
  for (const [t, col] of Object.entries(TODO_TABLES)) {
    out[t] = Number(db.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?`).get(todoId).n)
  }
  return out
}

function zeroRows() {
  return Object.fromEntries(['todos', ...Object.keys(TODO_TABLES)].map(t => [t, 0]))
}

// A stored attachment: db row + real file under <dataDir>/attachments/<relPath>.
function seedAttachment(db, dataDir, id, { reuseCount = 0 } = {}) {
  const relPath = `2026-12/${id}.png`
  const abs = join(dataDir, 'attachments', relPath)
  mkdirSync(join(dataDir, 'attachments', '2026-12'), { recursive: true })
  writeFileSync(abs, `png-${id}`)
  db.createAttachment({ id, mime: 'image/png', size: 8, sha256: createHash('sha256').update(id).digest('hex'), relPath, createdAt: Date.now() - 2 * 3600e3 })
  if (reuseCount) db.db.prepare('UPDATE attachments SET reuse_count = ? WHERE id = ?').run(reuseCount, id)
  return abs
}

// Rows in every table carrying the card id.
function seedTodoRows(db, { projectId, todoId, topicId }) {
  db.setTodoWatch({ todoId, topicId })
  db.saveDocument({ projectId, todoId, title: 'card doc', content: 'report' })
  db.saveSchedule({ projectId, todoId, frequency: 'daily', enabled: true, nextRunAt: Date.now() + 864e5 })
  db.recordUsage({ projectId, todoId, sessionId: 's-k45', inputTokens: 10, outputTokens: 5 })
  db.appendWakeLog({ topicId, todoId, trigger: 'merged', summary: 'done' })
  db.appendWorkJournal({ projectId, todoId, topicId, eventKind: 'merged', finalStatus: 'done', title: 'card done', summary: 'merged' })
  db.db.prepare('INSERT INTO work_journal_pending (idempotency_key, todo_id, entry_json) VALUES (?, ?, ?)')
    .run(`${todoId}:completed:1`, todoId, JSON.stringify({ projectId, topicId, eventKind: 'completed', finalStatus: 'done' }))
  db.issueMemoryToken({ projectId, todoId })
  db.db.prepare(`INSERT INTO external_waits (id, topic_id, todo_id, kind, params_json, dedupe_key, next_check_at, deadline_at, created_at, updated_at)
    VALUES (?, ?, ?, 'github_ci', '{}', ?, 1, 1, 1, 1)`).run(`wait-${todoId}`, topicId, todoId, todoId)
  db.artifacts.addVersion({ title: 'card page', projectId, todoId, topicId, files: [], totalBytes: 0, archiveBytes: 0, at: Date.now(), versionFloor: () => 0, place() {} })
  db.saveMemory({ scope: 'project', scopeId: projectId, title: 'pending', content: 'waits for review', status: 'pending', sourceTodoId: todoId })
  return db.saveMemory({ scope: 'project', scopeId: projectId, title: 'approved', content: 'project knowledge', status: 'approved', sourceTodoId: todoId })
}

test('#45 deleting a running card stops it, removes its worktree + merged branch and leaves no row with its id', async () => {
  const root = realpathSync.native(makeTempRoot('ic-k45-'))
  const dataDir = join(root, 'data')
  const repoDir = await initRepo(join(root, 'repo'))
  const codex = createHangingAdapter('codex', { hang: true })
  const adapters = new Map([['hermes', createHangingAdapter('hermes')], ['codex', codex], ['claude', createHangingAdapter('claude')]])
  let engine = null
  let runtime = null
  try {
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: 'hermes',
      mcpServerName: 'infinite-code',
      emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
      log: quiet,
    })
    engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), runtime, adapters, defaultHarness: 'hermes-acp', log: quiet })
    const db = engine.db
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'k45', repoPath: repoDir, defaultBranch: 'main', testCommand: '', ownerAgentId: 'agent-builder',
    })
    const pid = project.id
    const topic = db.createTopic({ title: 'chief', projectId: pid })

    const attOwned = 'att-0000000000a1'
    const attShared = 'att-0000000000b2'
    const attReused = 'att-0000000000c3'
    const ownedFile = seedAttachment(db, dataDir, attOwned)
    const sharedFile = seedAttachment(db, dataDir, attShared)
    const reusedFile = seedAttachment(db, dataDir, attReused, { reuseCount: 1 })
    const { todo: card } = await engine.orchestrator.createTodo({
      projectId: pid, topicId: topic.id, title: 'running card',
      spec: `hang\n![a](/api/attachments/${attOwned}) ![b](/api/attachments/${attShared}) ![c](/api/attachments/${attReused})`,
    })
    const { todo: other } = await engine.orchestrator.createTodo({ projectId: pid, title: 'other card', spec: `keeps ![b](/api/attachments/${attShared})` })
    const approved = seedTodoRows(db, { projectId: pid, todoId: card.id, topicId: topic.id })
    seedTodoRows(db, { projectId: pid, todoId: other.id, topicId: topic.id })
    // #47: a document the card produced, with an image only that document uses. Documents are knowledge, not
    // card property: they must survive the delete (todo_id cleared) and so must the image they embed.
    const attDoc = 'att-0000000000d4'
    const docFile = seedAttachment(db, dataDir, attDoc)
    const cardDoc = db.saveDocument({ projectId: pid, todoId: card.id, title: 'card report', kind: 'report', content: `findings ![d](/api/attachments/${attDoc})` })
    const cardDocs = db.db.prepare('SELECT * FROM documents WHERE todo_id = ? ORDER BY id').all(card.id)
    const docsTotalBefore = Number(db.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n)

    await engine.orchestrator.startBuild({ todoId: card.id })
    const live = await waitFor(() => {
      const t = db.getTodo(card.id)
      return t.phase === 'building' && t.sessionId && runtime.isRunning(t.sessionId) && t.worktreePath && existsSync(t.worktreePath) ? t : null
    })
    // The queue row: put the card back in the queue table so todo_queue is seeded too.
    db.enqueueTodoBuild({ todoId: card.id, projectId: pid })
    const before = countRows(db, card.id)
    for (const t of Object.keys(TODO_TABLES)) assert.ok(before[t] > 0, `fixture seeds ${t}`)
    const otherBefore = countRows(db, other.id)

    const writes = []
    const origUpdate = db.updateTodo
    db.updateTodo = (id, patch) => { writes.push({ id, patch }); return origUpdate(id, patch) }
    const res = await engine.dispatchRpc('todo-action', { todoId: card.id, action: 'delete' })
    db.updateTodo = origUpdate

    // Observable behaviour first (independent of the report shape), so the old single-table delete fails here.
    assert.deepEqual(countRows(db, card.id), zeroRows(), 'no remaining reference to the deleted card')
    assert.equal(existsSync(live.worktreePath), false, 'worktree directory removed')
    await waitFor(() => !runtime.isRunning(live.sessionId), 2000).catch(() => {})
    assert.equal(runtime.isRunning(live.sessionId), false, 'engine session no longer running')

    const report = res.todoDelete
    assert.ok(report, 'delete report returned beside the state snapshot')
    assert.ok(Array.isArray(res.todos), 'response body is still the state snapshot')
    assert.equal(report.deleted, true)

    // 1) The run was stopped through the cancel chain, terminal phase + timeline reason, engine prompt cancelled.
    assert.equal(report.stopped.length, 1)
    assert.equal(report.stopped[0].ok, true)
    assert.equal(report.stopped[0].fromPhase, 'building')
    assert.equal(report.stopped[0].toPhase, 'todo')
    const w = writes.find(x => x.id === card.id && Array.isArray(x.patch.timeline))
    assert.ok(w, 'timeline written before the row went away')
    assert.equal(w.patch.timeline.at(-1).event, '任务卡被删除，运行已停止')
    assert.equal(runtime.isRunning(live.sessionId), false, 'engine session no longer running')
    assert.equal(codex.pendingCount(), 0, 'engine prompt was cancelled')

    // 2) Worktree gone from disk and from git; the (merged) branch deleted; repo itself untouched.
    assert.equal(existsSync(live.worktreePath), false, 'worktree directory removed')
    assert.deepEqual(report.worktrees.removed.map(x => x.todoId), [card.id])
    assert.equal(report.worktrees.removed[0].branchDeleted, true)
    assert.deepEqual(report.worktrees.failed, [])
    assert.deepEqual(report.worktrees.skipped, [])
    assert.equal(await isWorktreeRegistered(repoDir, live.worktreePath), false)
    assert.equal((await gitExec(['branch', '--list', live.branchName], { cwd: repoDir })).stdout.trim(), '', 'branch deleted')
    assert.ok(existsSync(join(repoDir, 'index.mjs')), 'repo on disk kept')

    // 3) No row anywhere still carries the card id; knowledge / accounting rows outlive it detached.
    assert.deepEqual(countRows(db, card.id), zeroRows())
    assert.deepEqual(db.countTodoReferences(card.id), zeroRows())
    assert.equal(report.cascade.memories, 1, 'pending memory of the card deleted')
    assert.equal(report.detached.memories, 1, 'approved memory kept, source cleared')
    assert.equal(db.getMemory(approved.id).sourceTodoId, '')
    assert.equal(report.detached.usage_records, 1, 'usage kept for the quota views, card id cleared')
    assert.equal(report.detached.work_journal, 1, 'work journal kept as history, card id cleared')
    assert.equal(report.detached.work_journal_pending, 1, 'pending journal entries also survive detached')
    assert.deepEqual([report.detached.artifacts, report.detached.artifact_versions], [1, 1], 'published pages are kept, card id cleared')
    assert.equal(report.detached.external_waits, 1, 'the topic keeps waiting, card id cleared')
    for (const t of ['todo_watches', 'schedules', 'wake_log', 'memory_tokens']) assert.equal(report.cascade[t], before[t], `${t} rows deleted`)
    // #47: documents are detached, never deleted (the legacy plugin's deleteTodoCascade does not touch documents).
    assert.equal(before.documents, 2, 'fixture: the card has two documents')
    assert.equal(report.cascade.documents, 0, 'no document deleted')
    assert.equal(report.detached.documents, before.documents, 'detach count = documents the card had')
    assert.equal(Number(db.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n), docsTotalBefore, 'document count unchanged')
    for (const doc of cardDocs) {
      const after = db.db.prepare('SELECT * FROM documents WHERE id = ?').get(doc.id)
      assert.ok(after, `document ${doc.id} still exists`)
      assert.deepEqual({ ...after }, { ...doc, todo_id: '' }, 'only todo_id is cleared; title, content, project and timestamps kept')
    }
    assert.equal(db.getDocument(cardDoc.id).todoId, '')
    assert.ok(db.getAttachment(attDoc) && existsSync(docFile), 'image embedded only in a kept document is kept')
    assert.ok(!report.attachments.removed.some(r => r.id === attDoc))
    // Attachments: only the card's own one goes (row + file); a shared or re-uploaded one stays.
    assert.equal(report.cascade.attachments, 1)
    assert.deepEqual(report.attachments.removed, [{ id: attOwned, fileDeleted: true }])
    assert.equal(db.getAttachment(attOwned), null)
    assert.equal(existsSync(ownedFile), false, 'owned attachment file unlinked')
    assert.deepEqual(report.attachments.kept.map(k => `${k.id}:${k.reason}`).sort(), [`${attShared}:still-referenced`, `${attReused}:reused`].sort())
    assert.ok(db.getAttachment(attShared) && existsSync(sharedFile))
    assert.ok(db.getAttachment(attReused) && existsSync(reusedFile))
    assert.ok(!res.todos.some(t => t.id === card.id), 'state has no deleted card')

    // The other card is untouched.
    assert.deepEqual(countRows(db, other.id), otherBefore)
  } finally {
    if (runtime) runtime.close()
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#45 a worktree outside worktreesRoot is skipped: directory, uncommitted file and branch are kept', async () => {
  const root = realpathSync.native(makeTempRoot('ic-k45-ext-'))
  const dataDir = join(root, 'data')
  let engine = null
  try {
    const repoDir = await initRepo(join(root, 'repo'))
    engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), adapters: new Map(), log: quiet })
    const db = engine.db
    const { project } = await engine.dispatchRpc('add-project', { name: 'ext', repoPath: repoDir, defaultBranch: 'main' })
    // Another tool's real git worktree (like cards migrated from the legacy plugin), with work in progress. Its branch
    // is fully merged, so `git branch -d` would succeed if it were attempted.
    const foreignWt = join(root, 'other-tool', 'worktrees', 'proj-x-9')
    await gitExec(['worktree', 'add', '-b', 'other-tool/card-9', foreignWt, 'main'], { cwd: repoDir })
    writeFileSync(join(foreignWt, 'uncommitted.txt'), 'work in progress\n')
    const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'migrated card' })
    db.updateTodo(todo.id, { phase: 'done', worktreePath: foreignWt, branchName: 'other-tool/card-9' })

    const { todoDelete: report } = await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'delete' })
    assert.equal(report.deleted, true)
    assert.deepEqual(report.stopped, [], 'a done card has nothing to stop')
    assert.ok(existsSync(join(foreignWt, 'uncommitted.txt')), 'foreign worktree and its uncommitted file kept')
    assert.ok((await gitExec(['branch', '--list', 'other-tool/card-9'], { cwd: repoDir })).stdout.includes('other-tool/card-9'), 'branch not deleted')
    assert.equal(await isWorktreeRegistered(repoDir, foreignWt), true, 'still registered in git')
    assert.deepEqual(report.worktrees.skipped, [{ todoId: todo.id, path: foreignWt, reason: 'outside-allowed-root' }])
    assert.deepEqual(report.worktrees.keptBranches, ['other-tool/card-9'])
    assert.deepEqual(report.worktrees.removed, [])
    assert.deepEqual(report.worktrees.failed, [])
    assert.deepEqual(countRows(db, todo.id), zeroRows())
  } finally {
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#45 deleteTodoCascade is one transaction; a stale merging card (no merge in flight) is stopped and deleted', async () => {
  const root = makeTempRoot('ic-k45-tx-')
  let engine = null
  try {
    engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), adapters: new Map(), log: quiet })
    const db = engine.db
    const p = db.createProject({ name: 'tx', repoPath: root })
    const topic = db.createTopic({ title: 't', projectId: p.id })
    const { todo } = await engine.orchestrator.createTodo({ projectId: p.id, title: 'c' })
    seedTodoRows(db, { projectId: p.id, todoId: todo.id, topicId: topic.id })
    db.enqueueTodoBuild({ todoId: todo.id, projectId: p.id })
    const before = countRows(db, todo.id)
    db.db.exec("CREATE TRIGGER k45_block BEFORE DELETE ON todos BEGIN SELECT RAISE(ABORT, 'blocked'); END")
    assert.throws(() => db.deleteTodoCascade(todo.id), /blocked/)
    assert.deepEqual(countRows(db, todo.id), before, 'nothing deleted or detached when the transaction aborts')
    db.db.exec('DROP TRIGGER k45_block')

    // Left in `merging` by a restart: no merge is in flight, so deletion stops it (merging -> review) and goes on.
    db.updateTodo(todo.id, { phase: 'merging' })
    const { todoDelete: report } = await engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'delete' })
    assert.equal(report.deleted, true)
    assert.equal(report.stopped[0].fromPhase, 'merging')
    assert.equal(report.stopped[0].toPhase, 'review')
    assert.deepEqual(countRows(db, todo.id), zeroRows())
    await assert.rejects(engine.dispatchRpc('todo-action', { todoId: todo.id, action: 'delete' }), /Todo not found/)
  } finally {
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#45 drawer wording follows the new delete semantics (stop + own worktree + cascade), running cards are deletable', () => {
  const running = todoDeleteConfirmLines({ phase: 'building', worktreePath: '/x/wt', branchName: 'b' }).join('\n')
  assert.match(running, /先停止运行/)
  assert.match(running, /本工作台创建的隔离工作树会被删除/)
  assert.match(running, /原样保留/)
  assert.match(running, /定时规则、总管订阅/)
  assert.doesNotMatch(running, /不会被自动清理/)
  // #47: documents are kept, only unlinked from the card; no line may claim they are deleted.
  for (const lines of [running, todoDeleteConfirmLines({ phase: 'done' }).join('\n')]) {
    assert.match(lines, /文档会保留，仅解除与卡片的关联/)
    assert.doesNotMatch(lines, /删除[^。；]*文档/)
  }
  const idle = todoDeleteConfirmLines({ phase: 'done' }).join('\n')
  assert.doesNotMatch(idle, /停止运行|工作树/, 'no stop / worktree line for an idle card without a worktree')
  assert.match(todoDeleteConfirmLines({ phase: 'merging' }).join('\n'), /合入正在执行会拒绝删除/)

  const report = {
    stopped: [{ ok: true }],
    worktrees: { removed: [{ branchDeleted: true }], skipped: [{}], keptBranches: ['other/b'], failed: [] },
    cascade: { schedules: 1, wake_log: 2, attachments: 1 },
  }
  assert.equal(summarizeTodoDelete(report), '任务卡已删除：已停止运行 1 个，清理工作树 1 个，删除分支 1 个，1 个外部工作树已保留，保留分支 other/b，清理关联记录 4 条')
  // detached rows are not "cleaned"; kept documents are reported separately
  assert.equal(
    summarizeTodoDelete({ cascade: { documents: 0, schedules: 1 }, detached: { documents: 2, memories: 1 } }),
    '任务卡已删除：清理关联记录 1 条，文档 2 篇已保留（仅解除与卡片的关联）',
  )
  assert.equal(todoDeleteTone(report), 'success')
  assert.equal(todoDeleteTone({ ...report, worktrees: { failed: [{}] } }), 'info')
  assert.equal(summarizeTodoDelete(undefined), '任务卡已删除')

  const drawer = readFileSync(new URL('../frontend/src/components/TodoDetailDrawer.jsx', import.meta.url), 'utf8')
  assert.doesNotMatch(drawer, /disabled=\{Boolean\(busyAction\) \|\| isRunning\}/, 'delete button no longer disabled while running')
  assert.doesNotMatch(drawer, /不会被自动清理/)
  assert.match(drawer, /todoDeleteConfirmLines\(todo\)/)
  assert.match(drawer, /notify\?\.\(summarizeTodoDelete\(todoDelete\), todoDeleteTone\(todoDelete\)\)/)
})
