// @tier integration @area merge todos
// #50 P0 fixes.
// P0-1 cancel_build { discard: true } used removeWorktree without allowedRoot and with deleteBranch:true (-D):
//      it deleted other tools' worktrees (with uncommitted work) and force-deleted unmerged branches, even
//      for a `done` card that has no build to cancel. Now: done/closed/merging cards are refused, the removal
//      goes through the same boundary as deleting a card (allowedRoot: worktreesRoot, deleteBranch:'merged').
// P0-2 nextTodoNumber trusted todo_counters only; a counter behind MAX(number) handed out an existing number.
// Every test below fails on the pre-#50 code.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine, gitExec } from '../src/core/index.mjs'
import { isWorktreeRegistered } from './helpers/git-worktree.mjs'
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

// A real git worktree on a new branch carrying one commit that main does not have (unmerged), plus an
// uncommitted file.
async function addUnmergedWorktree(repoDir, wtPath, branch) {
  await gitExec(['worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repoDir })
  writeFileSync(join(wtPath, 'feature.mjs'), 'export const f = 1\n')
  await gitExec(['add', '-A'], { cwd: wtPath })
  await gitExec(['commit', '-m', 'unmerged work'], { cwd: wtPath })
  writeFileSync(join(wtPath, 'uncommitted.txt'), 'work in progress\n')
}

async function snapshot(repoDir, wtPath, branch) {
  return {
    dir: existsSync(wtPath),
    file: existsSync(join(wtPath, 'uncommitted.txt')),
    branch: (await gitExec(['branch', '--list', branch], { cwd: repoDir })).stdout.includes(branch),
    registered: await isWorktreeRegistered(repoDir, wtPath),
  }
}

async function withMcp(fn) {
  const root = realpathSync.native(makeTempRoot('ic-k50-'))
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
    const url = bridge.urlFor(bridge.issueToken({ sessionId: 'chief-k50', userId: 1, profile: 'default' }))
    let id = 0
    const cancelBuild = async args => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'cancel_build', arguments: args } }),
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      return { isError: body.result.isError, text: body.result.content[0].text }
    }
    const { project } = await engine.dispatchRpc('add-project', { name: 'k50', repoPath: repoDir, defaultBranch: 'main' })
    await fn({ root, dataDir, repoDir, engine, db: engine.db, project, cancelBuild })
  } finally {
    if (bridge) await bridge.close()
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

test('#50 discard on a done/closed/merging card is refused over MCP: external worktree, uncommitted file, unmerged branch all kept', async () => {
  await withMcp(async ({ root, repoDir, db, engine, project, cancelBuild }) => {
    const cases = [
      { phase: 'done', reason: /已完成/ },
      { phase: 'closed', reason: /已关闭/ },
      { phase: 'merging', reason: /合入/ },
    ]
    for (const [i, c] of cases.entries()) {
      const wt = join(root, 'other-tool', 'worktrees', `proj-x-${i}`)
      const branch = `other-tool/card-${i}`
      await addUnmergedWorktree(repoDir, wt, branch)
      const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: `migrated ${c.phase}` })
      db.updateTodo(todo.id, { phase: c.phase, worktreePath: wt, branchName: branch })
      const before = await snapshot(repoDir, wt, branch)
      assert.deepEqual(before, { dir: true, file: true, branch: true, registered: true })

      const res = await cancelBuild({ todo_id: todo.id, discard: true })
      console.log(`k50.discard.${c.phase}`, JSON.stringify({ before, res, after: await snapshot(repoDir, wt, branch) }))
      assert.equal(res.isError, true, `${c.phase}: discard refused`)
      assert.match(res.text, c.reason)
      assert.match(res.text, /未删除任何工作树或分支/)
      assert.deepEqual(await snapshot(repoDir, wt, branch), before, `${c.phase}: nothing removed`)
      const cur = db.getTodo(todo.id)
      assert.equal(cur.phase, c.phase, 'phase untouched')
      assert.equal(cur.worktreePath, wt, 'record still points at the worktree')
      assert.equal(cur.branchName, branch)
    }
  })
})

test('#50 discard on a cancellable card stays inside worktreesRoot: outside paths skipped with the reason, unmerged branches kept', async () => {
  await withMcp(async ({ root, dataDir, repoDir, db, engine, project, cancelBuild }) => {
    // a) failed card whose worktree belongs to another tool -> skipped, untouched, reason reported.
    const extWt = join(root, 'other-tool', 'worktrees', 'proj-x-9')
    const extBranch = 'other-tool/card-9'
    await addUnmergedWorktree(repoDir, extWt, extBranch)
    const { todo: ext } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'migrated failed' })
    db.updateTodo(ext.id, { phase: 'failed', worktreePath: extWt, branchName: extBranch })
    const extBefore = await snapshot(repoDir, extWt, extBranch)
    assert.equal(extBefore.registered, true)
    const r1 = await cancelBuild({ todo_id: ext.id, discard: true })
    console.log('k50.discard.outside', JSON.stringify({ before: extBefore, after: await snapshot(repoDir, extWt, extBranch) }))
    assert.equal(r1.isError, false)
    const d1 = JSON.parse(r1.text).discard
    assert.deepEqual(d1.skipped, [{ todoId: ext.id, path: extWt, reason: 'outside-allowed-root' }])
    assert.deepEqual(d1.keptBranches, [extBranch])
    assert.deepEqual(d1.removed, [])
    assert.deepEqual(await snapshot(repoDir, extWt, extBranch), extBefore)
    const extAfter = db.getTodo(ext.id)
    assert.equal(extAfter.worktreePath, extWt, 'a skipped worktree stays on the record')
    assert.equal(extAfter.branchName, extBranch)
    assert.ok(extAfter.timeline.at(-1).event.includes('跳过'), extAfter.timeline.at(-1).event)

    // b) failed card with this kernel's own worktree and an unmerged branch -> worktree removed, branch kept (-d).
    const ownWt = join(dataDir, 'worktrees', `${project.id}-own`)
    const ownBranch = `infinite-code/${project.id}-own`
    await addUnmergedWorktree(repoDir, ownWt, ownBranch)
    const { todo: own } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'own failed' })
    db.updateTodo(own.id, { phase: 'failed', worktreePath: ownWt, branchName: ownBranch })
    const r2 = await cancelBuild({ todo_id: own.id, discard: true })
    assert.equal(r2.isError, false)
    const d2 = JSON.parse(r2.text).discard
    assert.equal(d2.removed.length, 1)
    assert.equal(d2.removed[0].branchDeleted, false)
    assert.deepEqual(d2.keptBranches, [ownBranch])
    const own2 = await snapshot(repoDir, ownWt, ownBranch)
    assert.equal(own2.dir, false, 'own worktree removed')
    assert.equal(own2.registered, false, 'own worktree no longer registered')
    assert.equal(own2.branch, true, 'unmerged branch kept (git branch -d refuses it)')
    const ownAfter = db.getTodo(own.id)
    assert.equal(ownAfter.worktreePath, '')
    assert.equal(ownAfter.branchName, ownBranch, 'kept branch stays on the record')
  })
})

test('#50 nextTodoNumber never hands out an existing number when the counter is behind MAX(number)', () => {
  const root = makeTempRoot('ic-k50-num-')
  try {
    const core = openCoreDb({ dataDir: join(root, 'data') })
    try {
      const p = core.createProject({ name: 'num', repoPath: root })
      core.createTodo({ projectId: p.id, title: 'a' })
      core.createTodo({ projectId: p.id, title: 'b' })
      // Production state observed on a real project: counter 31, MAX(number) 32 -> here counter 2, max 2.
      core.db.prepare('UPDATE todo_counters SET next_number = 2 WHERE project_id = ?').run(p.id)
      const c = core.createTodo({ projectId: p.id, title: 'c' })
      const numbers = core.db.prepare('SELECT number FROM todos WHERE project_id = ? ORDER BY created_at, number').all(p.id).map(r => Number(r.number))
      console.log('k50.numbers', JSON.stringify({ numbers, created: c.number }))
      assert.equal(c.number, 3, 'MAX(number)+1')
      assert.deepEqual(numbers, [1, 2, 3])
      assert.equal(Number(core.db.prepare('SELECT next_number FROM todo_counters WHERE project_id = ?').get(p.id).next_number), 4)

      // Counter row missing while cards exist (e.g. counters not migrated): still MAX+1, not 1.
      core.db.prepare('DELETE FROM todo_counters WHERE project_id = ?').run(p.id)
      assert.equal(core.createTodo({ projectId: p.id, title: 'd' }).number, 4)
      // A counter ahead of MAX is respected (numbers of deleted cards are not reused).
      core.db.prepare('UPDATE todo_counters SET next_number = 10 WHERE project_id = ?').run(p.id)
      assert.equal(core.createTodo({ projectId: p.id, title: 'e' }).number, 10)
      const dups = core.db.prepare('SELECT number, COUNT(*) AS n FROM todos WHERE project_id = ? GROUP BY number HAVING n > 1').all(p.id)
      assert.equal(dups.length, 0)
    } finally { core.close() }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
