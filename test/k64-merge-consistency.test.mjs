// @tier integration @area merge
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, mergeWorktreeBranch, runDeterministicTestGate } from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const head = dir => git(dir, 'rev-parse', 'HEAD')
const branch = 'card/64'
const command = 'node check.mjs'

async function setup(t) {
  const root = makeTempRoot('ic-merge-64-')
  const dataDir = join(root, 'data')
  const repo = join(root, 'repo')
  const wt = join(dataDir, 'worktrees', 'card')
  let core
  t.after(() => {
    core?.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.org')
  git(repo, 'commit', '--allow-empty', '-m', 'v1')
  const v1 = head(repo)
  git(repo, 'worktree', 'add', '-b', branch, wt)
  writeFileSync(join(wt, 'check.mjs'), "console.log('v2')\n")
  git(wt, 'add', 'check.mjs')
  git(wt, 'commit', '-m', 'v2')
  const v2 = head(wt)
  const gate = await runDeterministicTestGate({ command, cwd: wt })
  assert.equal(gate.exitCode, 0)
  const restart = () => {
    core?.dispose()
    core = createCoreEngine({ dataDir, workspaceDir: root, log: { info() {}, warn() {}, error() {} } })
    return core
  }
  const { db, orchestrator: o } = restart()
  const project = db.createProject({ name: 'repo', repoPath: repo, testCommand: command })
  const { id } = db.createTodo({ projectId: project.id, title: 'feature', kind: 'code' })
  db.updateTodo(id, {
    phase: 'review', branchName: branch, worktreePath: wt,
    testGate: { ...gate, headSha: v2 }, reviewSha: v2, review: { verdict: 'APPROVED' },
  })
  const advance = () => {
    writeFileSync(join(wt, 'check.mjs'), "console.log('v3')\nprocess.exit(7)\n")
    git(wt, 'commit', '-am', 'v3')
    return head(wt)
  }
  return { db, o, repo, wt, id, project, v1, v2, gate, advance, restart }
}

test('#64 已审工作树停在 v2，登记分支指向 v3，不得合入', async t => {
  const { o, repo, wt, id, v1, v2, advance } = await setup(t)
  const v3 = advance()
  git(wt, 'checkout', '--detach', v2)
  await assert.rejects(o.mergeBuild({ todoId: id }), err => {
    assert.match(err.message, /分支.*HEAD.*门禁.*审查/)
    assert.ok(err.message.includes(v2.slice(0, 8)) && err.message.includes(v3.slice(0, 8)))
    return true
  })
  assert.equal(head(repo), v1)
  assert.equal(head(wt), v2)
  assert.equal(git(repo, 'rev-parse', branch), v3)
})

test('#64 核对后分支移动，Git 只合入已验证的 SHA，保留后来提交', async t => {
  const { repo, wt, v2, advance } = await setup(t)
  const v3 = advance()
  git(wt, 'checkout', '--detach', v2)
  git(repo, 'branch', '-f', branch, v2)
  const hooks = join(repo, '.git', 'hooks')
  git(repo, 'config', 'core.hooksPath', hooks)
  writeFileSync(join(hooks, 'post-checkout'), `#!/bin/sh\ngit update-ref refs/heads/${branch} ${v3} ${v2}\n`, { mode: 0o755 })
  await mergeWorktreeBranch({
    repoPath: repo, branchName: branch, worktreePath: wt, expectedReviewSha: v2, expectedGateSha: v2,
    deleteBranchAfterMerge: true,
  })
  assert.equal(git(repo, 'rev-parse', 'main^2'), v2)
  assert.equal(git(repo, 'rev-parse', branch), v3)
  assert.ok(existsSync(wt))
})

// #331：旧门禁失效后不再直接拒绝，而是对新提交重跑全量。v3 的门禁退出码是 7，所以仍不能合入。
test('#64 已有门禁 SHA 与新提交不一致，强制合入也不能复用', async t => {
  const { db, id, o, repo, advance, v1 } = await setup(t)
  const v3 = advance()
  db.updateTodo(id, { reviewSha: v3 })
  await assert.rejects(o.mergeBuild({ todoId: id, caller: 'user', force: true }), /测试门禁未通过.*7/)
  const after = db.getTodo(id)
  assert.ok(after.timeline.some(e => /门禁.*不一致/.test(e.event)))
  assert.equal(after.testGate.headSha, v3)
  assert.equal(head(repo), v1)
})

test('#64 审查 SHA 落后于门禁和分支时，强制合入也不能复用', async t => {
  const { db, id, o, repo, v1 } = await setup(t)
  db.updateTodo(id, { reviewSha: v1 })
  await assert.rejects(o.mergeBuild({ todoId: id, caller: 'user', force: true }), /审查.*不一致/)
  assert.equal(head(repo), v1)
})

test('#64 旧库只有 rc=0，新提交必须实际重跑，失败时保留新凭证和工作树', async t => {
  const { db, id, o, wt, repo, advance, v1, gate } = await setup(t)
  const v3 = advance()
  db.updateTodo(id, { testGate: gate, reviewSha: v3 })
  await assert.rejects(o.mergeBuild({ todoId: id }), /测试门禁未通过.*7/)
  const after = db.getTodo(id)
  assert.equal(after.testGate.headSha, v3)
  assert.equal(after.testGate.exitCode, 7)
  assert.match(after.testGate.outputTail, /v3/)
  assert.equal(head(repo), v1)
  assert.equal(head(wt), v3)
  assert.equal(after.mergeCommitSha, '')
})

test('#64 旧凭证重跑通过后绑定 SHA，允许合入', async t => {
  const { db, id, o, v2, gate } = await setup(t)
  db.updateTodo(id, { testGate: gate })
  const { todo, merge } = await o.mergeBuild({ todoId: id })
  assert.equal(todo.testGate.headSha, v2)
  assert.equal(merge.branchHead, v2)
  assert.ok(todo.timeline.some(e => /开始运行测试门禁/.test(e.event)))
})

test('#64 完全没有门禁记录时也要重跑，显式未审确认仍受门禁约束', async t => {
  const { db, id, o, repo, advance, v1 } = await setup(t)
  const v3 = advance()
  db.updateTodo(id, { testGate: null, review: null, reviewSha: '' })
  await assert.rejects(o.mergeBuild({ todoId: id, caller: 'user', confirmUnreviewed: true }), /测试门禁未通过.*7/)
  assert.equal(db.getTodo(id).testGate.headSha, v3)
  assert.equal(head(repo), v1)
})

test('#64 重跑命令移动 HEAD 即使退出 0 也不能给新提交签发凭证', async t => {
  const { db, id, o, repo, project, v1, gate } = await setup(t)
  db.updateProject(project.id, { testCommand: 'git commit --allow-empty -m changed' })
  db.updateTodo(id, { testGate: gate })
  await assert.rejects(o.mergeBuild({ todoId: id }), /门禁.*HEAD/)
  assert.equal(head(repo), v1)
  assert.ok(!db.getTodo(id).testGate.headSha)
})

for (const first of ['merge', 'complete']) {
  test(`#64 强制完成与合入竞争（${first} 先到），只有一个终态和一条流水`, async t => {
    const { db, id, o, repo, v1 } = await setup(t)
    const merge = () => o.mergeBuild({ todoId: id })
    const complete = () => o.completeTodo({ todoId: id, force: true, caller: 'user' })
    const [won, lost] = await Promise.allSettled(first === 'merge' ? [merge(), complete()] : [complete(), merge()])
    assert.equal(won.status, 'fulfilled', won.reason?.message)
    assert.equal(lost.status, 'rejected')
    assert.equal(lost.reason.status, 409)
    const done = db.getTodo(id)
    assert.equal(done.phase, 'done')
    assert.equal(head(repo), first === 'merge' ? done.mergeCommitSha : v1)
    assert.deepEqual(db.listWorkJournal({ todoId: id }).map(j => j.eventKind), [first === 'merge' ? 'merged' : 'completed'])
  })
}

function breakJournal(db) {
  db.db.exec(`CREATE TRIGGER reject_work_journal BEFORE INSERT ON work_journal
    BEGIN SELECT RAISE(ABORT, 'work_journal unavailable'); END`)
}

test('#64 合入后流水写失败，重试只补流水，不再操作 Git 或退回 failed', async t => {
  const { db, id, o, repo } = await setup(t)
  breakJournal(db)
  const result = await o.mergeBuild({ todoId: id })
  const sha = head(repo)
  assert.equal(result.todo.mergeCommitSha, sha)
  assert.equal(db.getTodo(id).phase, 'done')
  assert.equal(db.listWorkJournal({ todoId: id }).length, 0)
  assert.match(result.todo.timeline.at(-1).event, /流水.*待同步/)
  assert.equal((await o.getTodoDetail({ todoId: id })).todo.journalPending, true)
  await assert.rejects(o.retryMerge({ todoId: id }), /流水仍待同步/)
  assert.equal(db.getTodo(id).phase, 'done')
  db.db.exec('DROP TRIGGER reject_work_journal')
  // The insert succeeds but the acknowledgement fails. Replaying this receipt must deduplicate it.
  db.db.exec(`CREATE TRIGGER reject_ack BEFORE DELETE ON work_journal_pending
    BEGIN SELECT RAISE(ABORT, 'ack unavailable'); END`)
  await assert.rejects(o.retryMerge({ todoId: id }), /流水仍待同步/)
  assert.equal(db.listWorkJournal({ todoId: id }).length, 1)
  db.db.exec('DROP TRIGGER reject_ack')
  const retry = await o.retryMerge({ todoId: id })
  assert.equal(retry.todo.phase, 'done')
  assert.equal(head(repo), sha)
  assert.equal((await o.getTodoDetail({ todoId: id })).todo.journalPending, false)
  assert.deepEqual(db.listWorkJournal({ todoId: id }).map(j => j.idempotencyKey), [`${id}:merged:${sha}`])
  assert.equal(db.getTodo(id).timeline.filter(e => e.event.includes('已合入 main')).length, 1)
})

test('#64 强制完成后流水失败，重启补写一次，保留原操作者、完成时间和原因', async t => {
  const { db, id, o, restart } = await setup(t)
  breakJournal(db)
  const { todo } = await o.completeTodo({ todoId: id, force: true, caller: 'user' })
  assert.equal(todo.phase, 'done')
  assert.match(todo.timeline.at(-1).event, /流水.*待同步/)
  db.db.exec('DROP TRIGGER reject_work_journal')
  await restart().startupRecovery
  const next = restart()
  await next.startupRecovery
  const rows = next.db.listWorkJournal({ todoId: id })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].eventKind, 'completed')
  assert.equal(rows[0].actor, 'user')
  assert.match(rows[0].summary, /未合入/)
  assert.equal(rows[0].createdAt, Number(rows[0].idempotencyKey.split(':').at(-1)))
  assert.equal(next.db.getTodo(id).phase, 'done')
})
