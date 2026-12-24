// @tier integration @area merge todos
// #51 P1: complete_todo bypassed the test gate, the independent review and the merge check.
// Audit probe C (#46): the same code card (phase review, test gate failed, not merged) was refused by
// merge_build, yet complete_todo marked it done with an empty mergeCommitSha.
// Now completeTodo refuses an unmerged code card (kind code/feature/bug, OR a worktreePath / branchName on
// record) unless the user passes an explicit `force: true`; the Chief (MCP, caller 'chief') can never force it.
// Text cards and merged code cards complete as before.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createCoreEngine, gitExec } from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {} }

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

// A real worktree on its own branch with one commit main does not have.
async function addUnmergedWorktree(repoDir, wtPath, branch) {
  await gitExec(['worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repoDir })
  writeFileSync(join(wtPath, 'feature.mjs'), 'export const f = 1\n')
  await gitExec(['add', '-A'], { cwd: wtPath })
  await gitExec(['commit', '-m', 'unmerged work'], { cwd: wtPath })
}

async function withEngine(fn) {
  const root = makeTempRoot('ic-k51-')
  const dataDir = join(root, 'data')
  let engine = null
  let bridge = null
  try {
    const repoDir = await initRepo(join(root, 'repo'))
    engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), adapters: new Map(), log: quiet })
    bridge = createMcpBridge({
      tools: engine.tools,
      makeRun: identity => ({ identity, signal: new AbortController().signal }),
      serverName: engine.mcpServerName,
      log: quiet,
    })
    await bridge.listen(0)
    const url = bridge.urlFor(bridge.issueToken({ sessionId: 'chief-k51', userId: 1, profile: 'default' }))
    let id = 0
    const callTool = async (name, args) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      return { isError: body.result.isError, text: body.result.content[0].text }
    }
    const { project } = await engine.dispatchRpc('add-project', {
      name: 'k51',
      repoPath: repoDir,
      defaultBranch: 'main',
      testCommand: 'node -e "process.exit(1)"',
    })
    await fn({ root, dataDir, repoDir, engine, db: engine.db, project, callTool })
  } finally {
    if (bridge) await bridge.close()
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

// Probe C's card: code kind, review phase, real worktree with an unmerged commit, failed test gate.
async function probeCCard({ engine, db, project, dataDir, repoDir }, n, phase = 'review') {
  const wt = join(dataDir, 'worktrees', `${project.id}-${n}-k51`)
  const branch = `infinite-code/${project.id}-${n}`
  await addUnmergedWorktree(repoDir, wt, branch)
  const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: `probe C #${n}` })
  db.updateTodo(todo.id, {
    phase,
    worktreePath: wt,
    branchName: branch,
    baseBranch: 'main',
    testGate: { executed: true, exitCode: 1, summary: 'fail', headSha: (await gitExec(['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim() },
  })
  return db.getTodo(todo.id)
}

test('#51 probe C: merge_build refuses AND complete_todo refuses the same unmerged code card; phase unchanged', async () => {
  await withEngine(async ctx => {
    const { db, callTool } = ctx
    const card = await probeCCard(ctx, 1)
    assert.equal(card.kind, 'code')
    assert.equal(card.mergeCommitSha, '')

    const merge = await callTool('merge_build', { todo_id: card.id })
    const complete = await callTool('complete_todo', { todo_id: card.id })
    const after = db.getTodo(card.id)
    console.log('k51.C.mergeBuildAsChief', JSON.stringify({ isError: merge.isError, text: merge.text }))
    console.log('k51.C.completeTodoAsChief', JSON.stringify({ isError: complete.isError, text: complete.text, phase: after.phase, mergeCommitSha: after.mergeCommitSha }))

    assert.equal(merge.isError, true)
    assert.match(merge.text, /测试门禁未通过（exitCode=1），拒绝合入/)
    assert.equal(complete.isError, true, 'complete_todo must refuse an unmerged code card')
    assert.match(complete.text, /代码卡尚未合入主分支，不能用完成代替合入；请用 merge_build/)
    assert.equal(after.phase, 'review', 'phase unchanged')
    assert.equal(after.mergeCommitSha, '')
    assert.equal(after.timeline.some(e => e.event === '已标记任务完成'), false, 'nothing written')
  })
})

test('#51 failed-phase unmerged code card is refused too (state machine allows failed→COMPLETE)', async () => {
  await withEngine(async ctx => {
    const card = await probeCCard(ctx, 2, 'failed')
    const res = await ctx.callTool('complete_todo', { todo_id: card.id })
    assert.equal(res.isError, true)
    assert.match(res.text, /请用 merge_build/)
    assert.equal(ctx.db.getTodo(card.id).phase, 'failed')
  })
})

test('#51 code card judged by kind OR worktree trace: migrated non-code kind with a branch, and code kind with no worktree, both refused', async () => {
  await withEngine(async ({ engine, db, project, callTool }) => {
    // Migrated card: kind says question, but a branch is on record (old cards' kind may be wrong).
    const { todo: q } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'migrated', kind: 'question' })
    db.updateTodo(q.id, { phase: 'review', branchName: `infinite-code/${project.id}-77` })
    const r1 = await callTool('complete_todo', { todo_id: q.id })
    assert.equal(r1.isError, true, 'branchName alone marks a code card')
    assert.match(r1.text, /请用 merge_build/)
    assert.equal(db.getTodo(q.id).phase, 'review')

    // Migrated card: worktreePath only.
    const { todo: w } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'migrated wt', kind: 'content' })
    db.updateTodo(w.id, { phase: 'review', worktreePath: '/nonexistent/k51/wt' })
    const r2 = await callTool('complete_todo', { todo_id: w.id })
    assert.equal(r2.isError, true, 'worktreePath alone marks a code card')
    assert.equal(db.getTodo(w.id).phase, 'review')

    // Code kind (legacy alias feature) without worktree traces.
    const { todo: f } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'feature', kind: 'feature' })
    db.updateTodo(f.id, { phase: 'review' })
    const r3 = await callTool('complete_todo', { todo_id: f.id })
    assert.equal(r3.isError, true, 'code kind alone marks a code card')
    assert.equal(db.getTodo(f.id).phase, 'review')
  })
})

test('#51 not over-blocking: text cards (question/content, no worktree) and merged code cards still complete via complete_todo', async () => {
  await withEngine(async ctx => {
    const { engine, db, project, callTool } = ctx
    for (const kind of ['question', 'content']) {
      const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: `text ${kind}`, kind })
      db.updateTodo(todo.id, { phase: 'review', deliverable: { delivered: true, text: 'ok' } })
      const res = await callTool('complete_todo', { todo_id: todo.id })
      assert.equal(res.isError, false, `${kind}: ${res.text}`)
      assert.equal(db.getTodo(todo.id).phase, 'done')
    }
    // Merged code card (mergeCommitSha on record) in review.
    const card = await probeCCard(ctx, 3)
    db.updateTodo(card.id, { mergeCommitSha: 'a'.repeat(40) })
    const res = await callTool('complete_todo', { todo_id: card.id })
    assert.equal(res.isError, false, res.text)
    assert.equal(db.getTodo(card.id).phase, 'done')
  })
})

test('#51 user caller: refused without explicit force (the UI has no confirm step), explicit force:true completes; Chief cannot force', async () => {
  await withEngine(async ctx => {
    const { engine, db, project } = ctx
    const card = await probeCCard(ctx, 4)

    // Board RPC (caller 'user') without force -> refused with the registered code, phase unchanged.
    let caught = null
    try {
      await engine.dispatchRpc('todo-action', { todoId: card.id, action: 'complete' })
    } catch (err) { caught = err }
    assert.ok(caught, 'user complete without force refused')
    assert.equal(caught.code, 'COMPLETE_REFUSED')
    assert.match(caught.message, /请用 merge_build/)
    assert.equal(db.getTodo(card.id).phase, 'review')

    // Chief path with force:true is still refused: force is honoured only for the user.
    await assert.rejects(
      () => engine.orchestrator.completeTodo({ todoId: card.id, caller: 'chief', force: true }),
      err => err.code === 'COMPLETE_REFUSED',
    )
    assert.equal(db.getTodo(card.id).phase, 'review')

    // Explicit user force -> done, and the timeline says it was forced without a merge.
    await engine.dispatchRpc('todo-action', { todoId: card.id, action: 'complete', force: true })
    const done = db.getTodo(card.id)
    assert.equal(done.phase, 'done')
    assert.ok(done.timeline.some(e => /未合入/.test(e.event)), 'timeline records the forced completion')

    // User completing a text card still works without force.
    const { todo: q } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'user text', kind: 'question' })
    db.updateTodo(q.id, { phase: 'review', deliverable: { delivered: true, text: 'ok' } })
    await engine.dispatchRpc('todo-action', { todoId: q.id, action: 'complete' })
    assert.equal(db.getTodo(q.id).phase, 'done')
  })
})
