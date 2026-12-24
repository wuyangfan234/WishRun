// @tier integration @area merge server schedules files todos
// Regression locks for the full-repo deep bug audit (B1–B18 and companion hardening checks).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fakeGhEnv } from './helpers/spawn-env.mjs'
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createAuthGate, hashPassword } from '../src/auth.mjs'
import { removeAttachment, storeAttachment } from '../src/attachments.mjs'
import { isLoopbackOrigin } from '../src/http.mjs'
import { acquireDataDirLock } from '../src/lock.mjs'
import { createDialect } from '../src/harness/stream-json/dialects.mjs'
import { listGithubRepos } from '../src/core/github-cli.mjs'
import { ensureWorkspaceBaseline, readWorkspaceBaseline } from '../src/core/project-setup.mjs'
import {
  captureWorktreeSnapshot,
  commitWorktreeChanges,
  mergeWorktreeBranch,
  readWorktreeState,
  removeWorktree,
} from '../src/core/git-engine.mjs'
import { createScheduleRunner } from '../src/core/schedule-engine.mjs'
import { guardRequestHandler } from '../src/shared/runtime-faults.mjs'
import { doneLaneMore } from '../frontend/src/lib/state-view.js'
import { isSafeLink } from '../frontend/src/lib/markdown.js'
import { AUTH_REQUIRED_EVENT, deleteAttachment as apiDeleteAttachment, listLocalDirectory, openSessionStream, saveAuthSettings } from '../frontend/src/lib/api.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const silentLog = { info() {}, warn() {}, error() {} }
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'audit-test',
  GIT_AUTHOR_EMAIL: 'audit@test.local',
  GIT_COMMITTER_NAME: 'audit-test',
  GIT_COMMITTER_EMAIL: 'audit@test.local',
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv }).toString().trim()
const initGitRepo = cwd => {
  git(cwd, 'init', '-b', 'main')
  git(cwd, 'config', 'user.name', 'audit-test')
  git(cwd, 'config', 'user.email', 'audit@test.local')
}

function withTempDir(fn) {
  return async () => {
    const dir = makeTempRoot('ic-audit-fix-')
    try {
      await fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

test('B1: worker session cannot self-approve memories, mutate foreign docs/cards, or invoke chief write tools', withTempDir(async dir => {
  const core = createCoreEngine({ dataDir: dir, log: silentLog })
  try {
    const p = core.db.createProject({ name: 'p', repoPath: dir })
    const td1 = core.db.createTodo({ projectId: p.id, title: 'worker-card', kind: 'code' })
    const td2 = core.db.createTodo({ projectId: p.id, title: 'other-card', kind: 'code' })
    core.db.updateTodo(td1.id, { sessionId: 'sess-worker-1' })

    const workerRun = { identity: { sessionId: 'sess-worker-1' } }
    const chiefRun = { identity: { sessionId: 'sess-chief-1' } }
    const chiefTopic = core.db.createTopic({ projectId: p.id })
    core.db.updateTopic(chiefTopic.id, { sessionId: chiefRun.identity.sessionId })

    // Worker can submit pending memory, but cannot approve/delete/update it; Chief still can approve.
    const memTool = core.tools.get('manage_memory')
    const created = await memTool.execute({ action: 'create', title: 'rule', content: 'body' }, workerRun)
    assert.equal(created.ok, true)
    const memId = created.data.memory.id
    assert.equal(created.data.memory.status, 'pending')

    const selfApprove = await memTool.execute({ action: 'approve', memory_id: memId }, workerRun)
    assert.equal(selfApprove.ok, false)
    assert.equal(core.db.getMemory(memId).status, 'pending')

    const chiefApprove = await memTool.execute({ action: 'approve', memory_id: memId }, chiefRun)
    assert.equal(chiefApprove.ok, true)
    assert.equal(core.db.getMemory(memId).status, 'approved')

    // Worker cannot call chief-only mutating tools.
    const mergeTool = core.tools.get('merge_build')
    const mergeRes = await mergeTool.execute({ todo_id: td1.id }, workerRun)
    assert.equal(mergeRes.ok, false)

    // Worker cannot call ask_user targeting another card.
    const askTool = core.tools.get('ask_user')
    const crossAsk = await askTool.execute({ title: '确认方案', why: '需要拍板', todo_id: td2.id }, workerRun)
    assert.equal(crossAsk.ok, false)

    // Invalid/expired memory_token must fail closed even outside an active worker session row.
    const badTokenRes = await memTool.execute({ action: 'approve', memory_id: memId, memory_token: 'mem_invalid_expired_token' }, chiefRun)
    assert.equal(badTokenRes.ok, false)

    // Worker can update own document but cannot create or re-bind docs across cards/topics/projects.
    const otherProj = core.db.createProject({ name: 'p-other', repoPath: dir })
    const otherTopic = core.db.createTopic({ projectId: otherProj.id, title: 'tp-other' })
    const foreignDoc = core.db.saveDocument({ projectId: p.id, todoId: td2.id, title: 'foreign', content: 'v1' })
    const docTool = core.tools.get('save_document')
    const foreignUpdate = await docTool.execute({ document_id: foreignDoc.id, title: 'foreign', content: 'hijack' }, workerRun)
    assert.equal(foreignUpdate.ok, false)
    assert.equal(core.db.getDocument(foreignDoc.id).content, 'v1')

    assert.equal((await docTool.execute({ project_id: otherProj.id, title: 'x', content: 'v1' }, workerRun)).ok, false)
    assert.equal((await docTool.execute({ topic_id: otherTopic.id, title: 'x', content: 'v1' }, workerRun)).ok, false)
    assert.equal((await docTool.execute({ todo_id: td2.id, title: 'x', content: 'v1' }, workerRun)).ok, false)

    const ownDoc = await docTool.execute({ project_id: p.id, title: 'own', content: 'v1' }, workerRun)
    assert.equal(ownDoc.ok, true)
    assert.equal((await docTool.execute({ document_id: ownDoc.data.id, todo_id: td2.id, title: 'own', content: 'v2' }, workerRun)).ok, false)
    assert.equal((await docTool.execute({ document_id: ownDoc.data.id, topic_id: otherTopic.id, title: 'own', content: 'v2' }, workerRun)).ok, false)
    assert.equal((await docTool.execute({ document_id: ownDoc.data.id, project_id: otherProj.id, title: 'own', content: 'v2' }, workerRun)).ok, false)

    // Deleted card retires its worker session so it cannot escalate to chief tools or write docs afterwards.
    await core.orchestrator.deleteTodoSafely({ todoId: td1.id })
    assert.equal((await mergeTool.execute({ todo_id: td2.id }, workerRun)).ok, false)
    assert.equal((await docTool.execute({ project_id: p.id, title: 'ghost', content: 'v1' }, workerRun)).ok, false)
  } finally {
    core.dispose()
  }
}))

test('B2: mergeBuild enforces merge requirement for unmerged code cards and non-code cards with worktree/branch', withTempDir(async dir => {
  const repo = join(dir, 'repo')
  const wsDir = join(dir, 'ws')
  mkdirSync(repo, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  const core = createCoreEngine({ dataDir: join(dir, 'data'), log: silentLog })
  try {
    const p = core.db.createProject({ name: 'p', repoPath: repo, mode: 'repo', testCommand: 'npm test' })
    const codeNoWt = core.db.createTodo({ projectId: p.id, title: 'code-no-wt', kind: 'code' })
    const resWithWt = core.db.createTodo({ projectId: p.id, title: 'research-with-wt', kind: 'research' })
    core.db.updateTodo(resWithWt.id, { worktreePath: join(dir, 'wt'), branchName: 'feat/x' })

    await assert.rejects(
      () => core.orchestrator.mergeBuild({ todoId: codeNoWt.id, caller: 'chief' }),
      err => err.code === 'COMPLETE_REFUSED' && err.status === 409,
    )
    await assert.rejects(
      () => core.orchestrator.mergeBuild({ todoId: codeNoWt.id, caller: 'user' }),
      err => err.code === 'COMPLETE_REFUSED' && err.status === 409,
    )
    // Non-code card carrying worktree + branch enters the real merge gate instead of completing directly.
    await assert.rejects(
      () => core.orchestrator.mergeBuild({ todoId: resWithWt.id, caller: 'chief' }),
      /测试门禁/,
    )

    // Explicit user force still works.
    const forced = await core.orchestrator.mergeBuild({ todoId: codeNoWt.id, caller: 'user', force: true })
    assert.equal(forced.todo.phase, 'done')

    // Workspace project cards still complete cleanly without git merge.
    const wsProj = core.db.createProject({ name: 'ws', repoPath: wsDir, mode: 'workspace' })
    const wsTodo = core.db.createTodo({ projectId: wsProj.id, title: 'ws-card', kind: 'code' })
    const wsDone = await core.orchestrator.mergeBuild({ todoId: wsTodo.id, caller: 'chief' })
    assert.equal(wsDone.todo.phase, 'done')
  } finally {
    core.dispose()
  }
}))

test('B3: requestChanges during reviewing stops reviewer and ignores late stale review settlement', withTempDir(async dir => {
  let runSeq = 0
  const stoppedSids = []
  const fakeRuntime = {
    createSession: ({ title }) => ({ id: `s-${++runSeq}-${title}` }),
    run: sid => ({ run_id: `r-${++runSeq}`, status: 'accepted', session_id: sid }),
    stop: async sid => { stoppedSids.push(sid); return { ok: true } },
    messages: () => ({ messages: [{ role: 'assistant', content: 'VERDICT: APPROVED' }] }),
    setSessionModelConfig() {},
  }
  const core = createCoreEngine({ dataDir: dir, runtime: fakeRuntime, log: silentLog })
  try {
    const p = core.db.createProject({ name: 'p', repoPath: dir, mode: 'workspace' })
    const td = core.db.createTodo({ projectId: p.id, title: 't', kind: 'research' })
    core.db.updateTodo(td.id, { sessionId: 's-builder', phase: 'review' })
    await core.orchestrator.runIndependentReview({ todoId: td.id })
    const revSid = core.db.getTodo(td.id).reviewSessionId
    assert.equal(core.db.getTodo(td.id).phase, 'reviewing')

    await core.orchestrator.requestChanges({ todoId: td.id, note: 'redo please' })
    assert.ok(stoppedSids.includes(revSid), 'reviewer session must be stopped')
    assert.equal(core.db.getTodo(td.id).phase, 'building')

    await core.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: revSid, run_id: '' } })
    const after = core.db.getTodo(td.id)
    assert.equal(after.phase, 'building')
    assert.notEqual(after.review?.verdict, 'APPROVED')
  } finally {
    core.dispose()
  }
}))

test('B4: concurrent mergeBuild rejects a duplicate same-card call with 409 and queues another card of the same repo', withTempDir(async dir => {
  const repo = join(dir, 'repo')
  const wt1 = join(dir, 'wt-1')
  const wt2 = join(dir, 'wt-2')
  mkdirSync(repo, { recursive: true })
  initGitRepo(repo)
  writeFileSync(join(repo, 'a.txt'), 'init\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'init')

  git(repo, 'worktree', 'add', '-b', 'feat-1', wt1, 'main')
  writeFileSync(join(wt1, 'b.txt'), 'feat1\n')
  git(wt1, 'add', '-A')
  git(wt1, 'commit', '-m', 'feat1')
  const sha1 = git(wt1, 'rev-parse', 'HEAD')

  git(repo, 'worktree', 'add', '-b', 'feat-2', wt2, 'main')
  writeFileSync(join(wt2, 'c.txt'), 'feat2\n')
  git(wt2, 'add', '-A')
  git(wt2, 'commit', '-m', 'feat2')
  const sha2 = git(wt2, 'rev-parse', 'HEAD')

  const core = createCoreEngine({ dataDir: join(dir, 'data'), log: silentLog })
  try {
    const p = core.db.createProject({ name: 'p', repoPath: repo, defaultBranch: 'main' })
    const td1 = core.db.createTodo({ projectId: p.id, title: 't1', kind: 'code' })
    const td2 = core.db.createTodo({ projectId: p.id, title: 't2', kind: 'code' })
    core.db.updateTodo(td1.id, { phase: 'review', worktreePath: wt1, branchName: 'feat-1', reviewSha: sha1, review: { verdict: 'APPROVED' } })
    core.db.updateTodo(td2.id, { phase: 'review', worktreePath: wt2, branchName: 'feat-2', reviewSha: sha2, review: { verdict: 'APPROVED' } })

    const [same1, same2, sameRepo] = await Promise.allSettled([
      core.orchestrator.mergeBuild({ todoId: td1.id, caller: 'user' }),
      core.orchestrator.mergeBuild({ todoId: td1.id, caller: 'user' }),
      core.orchestrator.mergeBuild({ todoId: td2.id, caller: 'user' }),
    ])
    assert.equal(same1.status, 'fulfilled')
    assert.equal(same2.status, 'rejected')
    assert.equal(same2.reason?.status, 409)
    // #365: the other card waits for its turn instead of being sent away.
    assert.equal(sameRepo.status, 'fulfilled', sameRepo.reason?.message)

    const after1 = core.db.getTodo(td1.id)
    assert.equal(after1.phase, 'done')
    assert.equal((after1.timeline || []).filter(e => String(e.event).includes('开始合入分支')).length, 1)
    const after2 = core.db.getTodo(td2.id)
    assert.equal(after2.phase, 'done')
    // Serial: td2 landed on a main that already contained td1.
    assert.equal(git(repo, 'merge-base', '--is-ancestor', sha1, 'main'), '')
    assert.deepEqual(git(repo, 'log', '--first-parent', '--format=%P', '-2', 'main').split('\n').map(line => line.split(' ')[1]), [sha2, sha1])
  } finally {
    core.dispose()
  }
}))

test('B5: reviewer model.applied and usage.updated do not overwrite builder state or misattribute usage', withTempDir(async dir => {
  const core = createCoreEngine({ dataDir: dir, log: silentLog })
  try {
    const builder = core.db.saveAgent({ name: 'BuilderA', role: 'builder', harness: 'codex-acp', model: 'gpt-5' })
    const reviewer = core.db.saveAgent({ name: 'ReviewerB', role: 'reviewer', harness: 'claude-acp', model: 'claude-opus' })
    const p = core.db.createProject({ name: 'p', repoPath: dir, ownerAgentId: builder.id, reviewerAgentId: reviewer.id })
    const td = core.db.createTodo({ projectId: p.id, title: 't', agentId: builder.id })
    core.db.updateTodo(td.id, {
      sessionId: 'sess-build',
      reviewSessionId: 'sess-review',
      modelState: { actualModelId: 'gpt-5', contextUsed: 1200 },
    })

    await core.handleRuntimeEvent({
      type: 'chat.model.applied',
      data: { session_id: 'sess-review', model_state: { ok: true, applied: true, actualModelId: 'claude-opus' } },
    })
    await core.handleRuntimeEvent({
      type: 'chat.usage.updated',
      data: { session_id: 'sess-review', run_id: 'r1', model: 'claude-opus', usage: { inputTokens: 100, outputTokens: 50, contextUsed: 9999 } },
    })

    const after = core.db.getTodo(td.id)
    assert.equal(after.modelState?.actualModelId, 'gpt-5')
    assert.equal(after.modelState?.contextUsed, 1200)
    assert.ok((after.timeline || []).some(e => String(e.event).startsWith('审查会话 — ')))

    const usage = core.db.listUsageRecords({ limit: 5 })[0]
    assert.equal(usage?.agentId, reviewer.id)
    assert.equal(usage?.harness, 'claude-acp')
    assert.equal(usage?.model, 'claude-opus')
  } finally {
    core.dispose()
  }
}))

test('B6 & attachment safety: non-ASCII SVG serves with private cache and encoded disposition; symlink delete rejected before DB removal', withTempDir(async dir => {
  const repo = join(dir, 'repo')
  const dataDir = join(dir, 'data')
  mkdirSync(repo, { recursive: true })
  const svgBody = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'
  writeFileSync(join(repo, '架构图.svg'), svgBody)
  const core = createCoreEngine({ dataDir, log: silentLog })
  const srv = createStandaloneServer({ core, log: silentLog })
  const addr = await srv.listen(0, '127.0.0.1')
  try {
    const p = core.db.createProject({ name: 'p', repoPath: repo })
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/repo-asset?projectId=${p.id}&path=${encodeURIComponent('架构图.svg')}`)
    assert.equal(res.status, 200)
    assert.equal(await res.text(), svgBody)
    assert.equal(res.headers.get('cache-control'), 'no-cache')
    assert.match(res.headers.get('content-disposition') || '', /filename\*=UTF-8''/i)

    // Store valid PNG, verify immutable attachment cache-control is private (not public), then swap file for symlink.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const stored = storeAttachment({ db: core.db, dataDir, buffer: png, originalName: 'dot.png', claimedMime: 'image/png' })
    const attRes = await fetch(`http://127.0.0.1:${addr.port}/api/attachments/${stored.attachment.id}`)
    assert.equal(attRes.status, 200)
    assert.match(attRes.headers.get('cache-control') || '', /^private,/)
    const decoy = join(dir, 'decoy.png')
    writeFileSync(decoy, png)
    rmSync(stored.attachment.localPath)
    symlinkSync(decoy, stored.attachment.localPath)
    assert.throws(() => removeAttachment({ db: core.db, dataDir, id: stored.attachment.id }), err => err.status === 403)
    assert.ok(core.db.getAttachment(stored.attachment.id))
  } finally {
    await srv.close()
    core.dispose()
  }
}))

test('B7: logout-all closes existing SSE stream immediately', withTempDir(async dir => {
  const core = createCoreEngine({ dataDir: dir, log: silentLog })
  core.db.updateAuthConfig({ enabled: true, username: 'admin', passwordHash: await hashPassword('secret-pass-1'), secret: 'initial-secret' })
  const srv = createStandaloneServer({ core, log: silentLog })
  const addr = await srv.listen(0, '127.0.0.1')
  const ac = new AbortController()
  try {
    const loginRes = await fetch(`http://127.0.0.1:${addr.port}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'secret-pass-1' }),
    })
    const cookie = loginRes.headers.get('set-cookie').split(';')[0]
    const sseRes = await fetch(`http://127.0.0.1:${addr.port}/api/messages`, { headers: { cookie }, signal: ac.signal })
    const reader = sseRes.body.getReader()
    await reader.read()

    await fetch(`http://127.0.0.1:${addr.port}/api/auth/logout-all`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{}',
    })
    const afterHttp = await fetch(`http://127.0.0.1:${addr.port}/api/system/info`, { headers: { cookie } })
    assert.equal(afterHttp.status, 401)
    srv.broadcast({ type: 'post.revoke.ping' })
    const next = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('SSE stream stayed open after logout-all')), 1000)),
    ])
    assert.equal(next.done, true)
  } finally {
    ac.abort()
    await srv.close()
    core.dispose()
  }
}))

test('B8: login rejects when passwordHash rotates while password verification is awaiting', async () => {
  let cfg = { enabled: true, username: 'admin', passwordHash: 'scrypt$old', secret: 'secret-v1', sessionDays: 7 }
  const db = {
    getAuthConfig: () => ({ ...cfg }),
    updateAuthConfig: patch => { cfg = { ...cfg, ...patch }; return { ...cfg } },
  }
  let releaseVerify
  const gate = createAuthGate({
    db,
    verifyPasswordFn: () => new Promise(res => { releaseVerify = res }),
  })
  const req = { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } }
  const headers = {}
  let reply = null
  const res = { setHeader: (k, v) => { headers[k.toLowerCase()] = v } }
  const check = gate.check(req, '/api/login')
  const pending = gate.handle(req, res, '/api/login', check, {
    readJsonBody: async () => ({ username: 'admin', password: 'old-password' }),
    sendJson: (_r, status, body) => { reply = { status, body } },
  })
  while (!releaseVerify) await new Promise(r => setImmediate(r))
  cfg = { ...cfg, passwordHash: 'scrypt$new', secret: 'secret-v2' }
  releaseVerify(true)
  await pending
  assert.equal(reply.status, 401)
  assert.equal(headers['set-cookie'], undefined)
})

test('B9: captureWorktreeSnapshot keeps unescaped non-ASCII filenames under core.quotepath=true', withTempDir(async repo => {
  initGitRepo(repo)
  git(repo, 'config', 'core.quotepath', 'true')
  writeFileSync(join(repo, '中文说明.md'), 'line1\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'init')
  writeFileSync(join(repo, '中文说明.md'), 'line1\nline2\n')
  writeFileSync(join(repo, '新建文档.md'), 'hello\n')

  const snap = await captureWorktreeSnapshot({ repoPath: repo, worktreePath: repo, baseBranch: 'main' })
  assert.equal(snap.diffs.length, 2)
  const byPath = Object.fromEntries(snap.diffs.map(d => [d.path, d]))
  assert.equal(byPath['中文说明.md']?.status, 'M')
  assert.equal(byPath['中文说明.md']?.additions, 1)
  assert.ok(byPath['中文说明.md']?.hunk.length > 0)
  assert.equal(byPath['新建文档.md']?.status, 'A')
}))

test('B10: git-engine helpers never resolve empty path arguments to process.cwd()', withTempDir(async dir => {
  const repo = join(dir, 'repo')
  const bystander = join(dir, 'bystander-cwd')
  mkdirSync(repo, { recursive: true })
  mkdirSync(bystander, { recursive: true })
  initGitRepo(repo)
  writeFileSync(join(repo, 'a.txt'), '1\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'init')
  git(repo, 'checkout', '-b', 'feat')
  writeFileSync(join(repo, 'b.txt'), '2\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'feat')
  git(repo, 'checkout', 'main')

  initGitRepo(bystander)
  writeFileSync(join(bystander, 'note.txt'), 'v1\n')
  git(bystander, 'add', '-A')
  git(bystander, 'commit', '-m', 'bystander-init')
  writeFileSync(join(bystander, 'wip.txt'), 'dirty\n')

  const origCwd = process.cwd()
  process.chdir(bystander)
  try {
    await mergeWorktreeBranch({ repoPath: repo, worktreePath: '', branchName: 'feat', baseBranch: 'main' })
    assert.equal(Number(git(bystander, 'rev-list', '--count', 'HEAD')), 1)
    assert.equal(git(bystander, 'log', '-1', '--pretty=%s'), 'bystander-init')

    const st = await readWorktreeState('')
    assert.equal(st.exists, false)
    const snap = await captureWorktreeSnapshot({ worktreePath: '' })
    assert.deepEqual(snap.diffs, [])
    await assert.rejects(() => commitWorktreeChanges('', 'should fail'), /工作树不存在/)
    const rmRes = await removeWorktree({ repoPath: '', worktreePath: '' })
    assert.equal(rmRes.skipped, true)
    assert.equal(existsSync(join(bystander, 'wip.txt')), true)
  } finally {
    process.chdir(origCwd)
  }
}))

test('B11: schedule checkOutcomes keeps disabled daily schedule off with retryAt cleared, while keeping active once retry alive', withTempDir(async dir => {
  const core = createCoreEngine({ dataDir: dir, log: silentLog })
  try {
    const p = core.db.createProject({ name: 'p', repoPath: dir })
    const td = core.db.createTodo({ projectId: p.id, title: 't' })
    core.db.updateTodo(td.id, { phase: 'failed', lastError: 'insufficient_quota' })
    const now = Date.now() + 1000
    const daily = core.db.saveSchedule({
      projectId: p.id, todoId: td.id, frequency: 'daily', retryAfter: '06:00', enabled: false, checkAt: 1,
    })
    const pastIso = new Date(now - 24 * 3600_000).toISOString()
    const once = core.db.saveSchedule({
      projectId: p.id, todoId: td.id, frequency: 'once', runAtIso: pastIso, retryAfter: '06:00', enabled: false, checkAt: 1,
    })
    const runner = createScheduleRunner({ db: core.db, startBuild: async () => ({}), sendTopicMessage: async () => ({}) })
    runner.checkOutcomes(now)
    const afterDaily = core.db.getSchedule(daily.id)
    assert.equal(afterDaily.enabled, false)
    assert.equal(afterDaily.retryAt, 0)
    const afterOnce = core.db.getSchedule(once.id)
    assert.equal(afterOnce.enabled, true)
    assert.ok(afterOnce.retryAt > 0)
  } finally {
    core.dispose()
  }
}))

test('B12 & workspace baseline: cascade deletes leave no schedule_runs, wake_log, topic_archive_log, or baseline file orphans', withTempDir(async dir => {
  const dataDir = join(dir, 'data')
  const wsDir = join(dir, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const core = createCoreEngine({ dataDir, log: silentLog })
  try {
    const p1 = core.db.createProject({ name: 'p1', repoPath: wsDir, mode: 'workspace' })
    const td1 = core.db.createTodo({ projectId: p1.id, title: 'td1' })
    ensureWorkspaceBaseline({ dataDir, todoId: td1.id, dir: wsDir })
    assert.ok(readWorkspaceBaseline({ dataDir, todoId: td1.id }))
    const s1 = core.db.saveSchedule({ projectId: p1.id, todoId: td1.id, frequency: 'daily' })
    core.db.appendScheduleRun({ scheduleId: s1.id, target: 'card', targetId: td1.id, at: Date.now(), kind: 'trigger', result: 'started' })
    const todoDel = await core.orchestrator.deleteTodoSafely({ todoId: td1.id })
    assert.equal(todoDel.cascade.schedule_runs, 1)
    assert.equal(core.db.db.prepare('SELECT COUNT(*) AS n FROM schedule_runs WHERE schedule_id = ?').get(s1.id).n, 0)
    assert.equal(readWorkspaceBaseline({ dataDir, todoId: td1.id }), null)

    const p2 = core.db.createProject({ name: 'p2', repoPath: wsDir, mode: 'workspace' })
    const tp2 = core.db.createTopic({ projectId: p2.id, title: 'tp2' })
    core.db.setTopicArchived(tp2.id, true)
    const td2 = core.db.createTodo({ projectId: p2.id, title: 'td2' })
    ensureWorkspaceBaseline({ dataDir, todoId: td2.id, dir: wsDir })
    const s2 = core.db.saveSchedule({ projectId: p2.id, todoId: td2.id, frequency: 'daily' })
    core.db.appendScheduleRun({ scheduleId: s2.id, target: 'card', targetId: td2.id, at: Date.now(), kind: 'trigger', result: 'started' })
    core.db.appendWakeLog({ topicId: tp2.id, todoId: td2.id, trigger: 'schedule', status: 'pending', summary: 'x', wakeKey: 'k1', at: Date.now() })
    const preview = core.db.countProjectCascade(p2.id)
    const projDel = await core.dispatchRpc('delete-project', { projectId: p2.id })
    assert.deepEqual(projDel.children, preview.children)
    assert.equal(core.db.db.prepare('SELECT COUNT(*) AS n FROM schedule_runs WHERE schedule_id = ?').get(s2.id).n, 0)
    assert.equal(core.db.db.prepare('SELECT COUNT(*) AS n FROM wake_log WHERE topic_id = ? OR todo_id = ?').get(tp2.id, td2.id).n, 0)
    assert.equal(core.db.db.prepare('SELECT COUNT(*) AS n FROM topic_archive_log WHERE topic_id = ?').get(tp2.id).n, 0)
    assert.equal(readWorkspaceBaseline({ dataDir, todoId: td2.id }), null)
  } finally {
    core.dispose()
  }
}))

test('B13 & runtime hardening: same-tick double run queues cleanly, limit clamps, bad tool_calls survives, wait/remove clean up', withTempDir(async dir => {
  let releasePrompt = null
  let cancelledSid = ''
  const listeners = new Set()
  const fakeAdapter = {
    id: 'fake',
    onUpdate: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createSession: async () => ({ sessionId: 'ext-1', models: [] }),
    prompt: async ({ sessionId }) => {
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: 'partial' })
      await new Promise(res => { releasePrompt = res })
      return { stopReason: 'end_turn' }
    },
    cancel: async sid => { cancelledSid = sid; releasePrompt?.() },
  }
  const rt = createSessionRuntime({ dataDir: dir, adapter: fakeAdapter, log: silentLog })
  try {
    const s1 = rt.createSession({ title: 's1' })
    const s2 = rt.createSession({ title: 's2' })
    const events = []
    const conn = rt.connect(s1.id, e => events.push(e.event))
    const r1 = rt.run(s1.id, 'A')
    const r2 = rt.run(s1.id, 'B')
    assert.equal(r1.status, 'accepted')
    assert.equal(r2.status, 'queued')
    assert.equal(r2.queue_id, r2.run_id)
    assert.equal(events.filter(e => e === 'run.queued').length, 1)
    assert.equal(rt.listSessions({ limit: -1 }).length, 1)
    conn.close()

    // Malformed tool_calls JSON must not crash messages().
    rt.db.prepare('INSERT INTO messages (id, session_id, role, content, tool_calls, timestamp) VALUES (?,?,?,?,?,?)')
      .run('m-bad', s2.id, 'assistant', 'ok', '{bad-json', Date.now())
    const listed = rt.messages(s2.id)
    assert.equal(listed.messages.length, 1)
    assert.equal(listed.messages[0].tool_calls, undefined)

    // Removing a session during an active prompt cancels it and inserts no orphan assistant message.
    while (!releasePrompt) await new Promise(r => setImmediate(r))
    rt.remove(s1.id)
    for (let i = 0; i < 100 && rt.isRunning(s1.id); i++) {
      await new Promise(r => setTimeout(r, 10))
    }
    await new Promise(r => setImmediate(r))
    assert.equal(cancelledSid, s1.id)
    assert.equal(rt.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(s1.id).n, 0)

    // run({ wait: true }) resolves when runtime.close() is invoked.
    releasePrompt = null
    const waiter = rt.run(s2.id, 'C', { wait: true })
    rt.close()
    const waitRes = await waiter
    assert.equal(waitRes.status, 'stopped')
  } finally {
    rt.close()
  }
}))

test('B14 & B15: doneLaneMore aggregates all projects and isSafeLink rejects control chars statelessly', () => {
  const state = {
    page: { todos: { hasMore: true } },
    todoCounts: { byProject: { p1: { total: 300, done: 300, closed: 0 }, p2: { total: 257, done: 250, closed: 7 } } },
  }
  const loaded = Array.from({ length: 200 }, (_, i) => ({ id: `t${i}`, projectId: 'p1', phase: 'done' }))
  assert.deepEqual(doneLaneMore(state, '', loaded), { hasMore: true, remaining: 357 })
  assert.deepEqual(doneLaneMore(state, 'p1', loaded), { hasMore: true, remaining: 100 })

  assert.equal(isSafeLink('https://a.com/12345678\u0001'), false)
  assert.equal(isSafeLink('https://a.com/\u0001'), false)
  assert.equal(isSafeLink('https://a.com/ok'), true)
})

test('B16: guardRequestHandler redacts tokens in logged url, error, and stack', async () => {
  let logged = null
  const fakeToken = 'mcp_0123456789abcdef0123456789abcdef0123'
  const handler = guardRequestHandler(async () => { throw new Error(`boom ${fakeToken}`) }, {
    log: { error: (_m, data) => { logged = data } },
    label: '[mcp]',
  })
  handler({ url: `/mcp/${fakeToken}` }, { headersSent: false, writeHead() {}, end() {} })
  await new Promise(r => setImmediate(r))
  assert.equal(logged.url.includes(fakeToken), false)
  assert.equal(logged.error.includes(fakeToken), false)
  assert.equal(logged.stack.includes(fakeToken), false)
})

test('B17: delete-topic blocks running topics with 409 and cleans dependent rows and runtime session when idle', withTempDir(async dir => {
  const removed = []
  const fakeRuntime = { remove: sid => { removed.push(sid); return { ok: true } } }
  const core = createCoreEngine({ dataDir: dir, runtime: fakeRuntime, log: silentLog })
  try {
    const tp = core.db.createTopic({ title: 'live' })
    core.db.updateTopic(tp.id, { running: true, sessionId: 'sess-topic-1' })
    await assert.rejects(() => core.dispatchRpc('delete-topic', { topicId: tp.id }), err => err.status === 409)

    const sch = core.db.saveSchedule({ target: 'topic', topicId: tp.id, frequency: 'daily' })
    core.db.appendScheduleRun({ scheduleId: sch.id, target: 'topic', targetId: tp.id, at: Date.now(), kind: 'trigger', result: 'started' })
    core.db.appendWakeLog({ topicId: tp.id, trigger: 'schedule', status: 'sent', summary: 'hi', wakeKey: 'wk-topic', at: Date.now() })
    core.db.updateTopic(tp.id, { running: false })
    core.db.setTopicArchived(tp.id, true)

    const del = await core.dispatchRpc('delete-topic', { topicId: tp.id })
    assert.equal(del.deleted, true)
    assert.deepEqual(removed, ['sess-topic-1'])
    // #61 contract: topic-targeted schedules remain so sweepTopicTargets disables them with targetState='missing'.
    assert.equal(core.db.listSchedules().find(s => s.id === sch.id)?.targetState, 'missing')
    assert.equal(core.db.db.prepare('SELECT COUNT(*) AS n FROM wake_log WHERE topic_id = ?').get(tp.id).n, 0)
    assert.equal(core.db.db.prepare('SELECT COUNT(*) AS n FROM topic_archive_log WHERE topic_id = ?').get(tp.id).n, 0)
  } finally {
    core.dispose()
  }
}))

test('B18: saveSchedule preserves nextRunAt=0 on once schedule when editing non-schedule fields', withTempDir(async dir => {
  const core = createCoreEngine({ dataDir: dir, log: silentLog })
  try {
    const p = core.db.createProject({ name: 'p', repoPath: dir })
    const td = core.db.createTodo({ projectId: p.id, title: 't' })
    const pastIso = new Date(Date.now() - 24 * 3600_000).toISOString()
    const sch = core.db.saveSchedule({ projectId: p.id, todoId: td.id, frequency: 'once', runAtIso: pastIso, enabled: true, nextRunAt: 0, retryAt: Date.now() + 3600_000 })
    const patched = core.orchestrator.saveSchedule({ id: sch.id, note: 'renamed' })
    assert.equal(patched.nextRunAt, 0)
    const fullForm = core.orchestrator.saveSchedule({ id: sch.id, frequency: 'once', runAtIso: patched.runAtIso, note: 'renamed-2' })
    assert.equal(fullForm.nextRunAt, 0)
    const futureIso = new Date(Date.now() + 30 * 24 * 3600_000).toISOString()
    const rescheduled = core.orchestrator.saveSchedule({ id: sch.id, runAtIso: futureIso })
    assert.ok(rescheduled.nextRunAt > Date.now())
  } finally {
    core.dispose()
  }
}))

test('Companion fixes: Origin whitespace, atomic lock publish, dialect numeric tool ids, gh env forwarding, api 401 dispatch', withTempDir(async dir => {
  assert.equal(isLoopbackOrigin('http://127.0.0.1:47100 extra'), false)
  assert.equal(isLoopbackOrigin('http://127.0.0.1\t:47100'), false)
  assert.equal(isLoopbackOrigin('http://127.0.0.1:47100'), true)

  const lockDir = join(dir, 'lock')
  const lock = acquireDataDirLock(lockDir)
  assert.deepEqual(readdirSync(lockDir).filter(f => f.endsWith('.tmp')), [])
  lock.release()

  const claude = createDialect('claude')
  const c1 = claude.handle({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 42, name: 'read', input: {} }] } })
  const c2 = claude.handle({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 42, name: 'read', input: {} }] } })
  assert.equal(c1.filter(o => o.kind === 'event' && o.event.type === 'tool.started').length, 1)
  assert.equal(c2.filter(o => o.kind === 'event' && o.event.type === 'tool.started').length, 0)

  const codex = createDialect('codex')
  const x1 = codex.handle({ type: 'item.started', item: { id: 7, type: 'command_execution', command: 'ls' } })
  const x2 = codex.handle({ type: 'item.started', item: { id: 7, type: 'command_execution', command: 'ls' } })
  assert.equal(x1.filter(o => o.kind === 'event' && o.event.type === 'tool.started').length, 1)
  assert.equal(x2.filter(o => o.kind === 'event' && o.event.type === 'tool.started').length, 0)

  // listGithubRepos passes caller env into the spawned gh binary.
  const gh = fakeGhEnv(dir, 'fake-gh', `
    console.log(JSON.stringify([{ nameWithOwner: 'o/' + process.env.AUDIT_GH_MARKER }]))
    process.exit(0)
  `)
  const ghRes = await listGithubRepos({
    refresh: true,
    env: { ...process.env, ...gh, AUDIT_GH_MARKER: 'env-ok' },
  })
  assert.equal(ghRes.ok, true)
  assert.equal(ghRes.repos[0]?.nameWithOwner, 'o/env-ok')

  // listLocalDirectory and deleteAttachment fire AUTH_REQUIRED_EVENT on 401 AUTH_REQUIRED.
  const origWindow = globalThis.window
  const origFetch = globalThis.fetch
  const origCustomEvent = globalThis.CustomEvent
  const fired = []
  globalThis.window = { dispatchEvent: ev => fired.push(ev.type) }
  globalThis.CustomEvent = class { constructor(type) { this.type = type } }
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ ok: false, code: 'AUTH_REQUIRED', error: 'unauthorized' }),
  })
  try {
    await assert.rejects(() => listLocalDirectory('/tmp'))
    await assert.rejects(() => apiDeleteAttachment('att-1234'))
    assert.deepEqual(fired, [AUTH_REQUIRED_EVENT, AUTH_REQUIRED_EVENT])

    // saveAuthSettings suppresses stream auth probes fired while saving/rotating cookies.
    let esInstance = null
    class FakeES {
      constructor() { esInstance = this }
      close() {}
    }
    const stopStream = openSessionStream('sess-probe', () => {}, { EventSourceImpl: FakeES, retryMs: [60_000] })
    globalThis.fetch = async url => {
      if (url === '/api/auth/settings') {
        esInstance.onerror?.()
        return { ok: true, status: 200, json: async () => ({ ok: true, enabled: true, authenticated: true }) }
      }
      return { ok: true, status: 200, json: async () => ({ enabled: true, authenticated: false }) }
    }
    await saveAuthSettings({ newPassword: 'next-password-123' })
    esInstance.onerror?.()
    await new Promise(r => setImmediate(r))
    stopStream()
    assert.equal(fired.length, 2)
  } finally {
    globalThis.window = origWindow
    globalThis.fetch = origFetch
    globalThis.CustomEvent = origCustomEvent
  }
}))

test('Review follow-up: settings TOCTOU rejected, revoke runs after Set-Cookie finish (and skipped on disable)', async () => {
  const events = []
  let cfg = { enabled: true, username: 'admin', passwordHash: 'scrypt$old', secret: 'secret-v1', sessionDays: 7 }
  const db = {
    getAuthConfig: () => ({ ...cfg }),
    updateAuthConfig: patch => { cfg = { ...cfg, ...patch }; return { ...cfg } },
  }
  let releaseVerify = null
  const gate = createAuthGate({
    db,
    verifyPasswordFn: () => new Promise(res => { releaseVerify = res }),
    onSessionsRevoked: () => events.push('revoked'),
  })
  const makeRes = () => {
    const headers = {}
    const listeners = {}
    return {
      headers,
      setHeader: (k, v) => { headers[k.toLowerCase()] = v },
      once: (ev, fn) => { listeners[ev] = fn },
      emitFinish: () => listeners.finish?.(),
    }
  }
  const waitForVerify = async label => {
    for (let i = 0; i < 200 && !releaseVerify; i++) await new Promise(r => setImmediate(r))
    assert.ok(releaseVerify, `${label}: verifyPasswordFn was not invoked`)
  }
  // 1) Concurrent rotation mid-scrypt must reject with 401 and preserve newer passwordHash.
  const req1 = { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } }
  const res1 = makeRes()
  let reply1 = null
  const p1 = gate.handle(req1, res1, '/api/auth/settings', { allowed: true, cfg: { ...cfg }, session: { username: 'admin' } }, {
    readJsonBody: async () => ({ currentPassword: 'old', newPassword: 'attacker-password-1' }),
    sendJson: (_r, status, body) => { reply1 = { status, body } },
  })
  await waitForVerify('p1')
  cfg = { ...cfg, passwordHash: 'scrypt$rotated', secret: 'secret-v2' }
  releaseVerify(true)
  await p1
  assert.equal(reply1.status, 401)
  assert.equal(cfg.passwordHash, 'scrypt$rotated')
  assert.deepEqual(events, [])

  // 2) Normal rotation writes Set-Cookie and 200 before invoking onSessionsRevoked asynchronously after finish.
  releaseVerify = null
  const req2 = { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } }
  const res2 = makeRes()
  const p2 = gate.handle(req2, res2, '/api/auth/settings', { allowed: true, cfg: { ...cfg }, session: { username: 'admin' } }, {
    readJsonBody: async () => ({ currentPassword: 'cur', newPassword: 'brand-new-password-1' }),
    sendJson: (_r, status, body) => { events.push(res2.headers['set-cookie'] ? `sent-${status}-with-cookie` : `sent-${status}-no-cookie:${body?.error || ''}`) },
  })
  await waitForVerify('p2')
  releaseVerify(true)
  await p2
  assert.deepEqual(events, ['sent-200-with-cookie'])
  res2.emitFinish()
  await new Promise(r => setImmediate(r))
  assert.deepEqual(events, ['sent-200-with-cookie', 'revoked'])

  // 3) Disabling login does not revoke open streams.
  releaseVerify = null
  events.length = 0
  const req3 = { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } }
  const res3 = makeRes()
  const p3 = gate.handle(req3, res3, '/api/auth/settings', { allowed: true, cfg: { ...cfg }, session: { username: 'admin' } }, {
    readJsonBody: async () => ({ currentPassword: 'cur', enabled: false }),
    sendJson: () => { events.push('disabled') },
  })
  await waitForVerify('p3')
  releaseVerify(true)
  await p3
  res3.emitFinish()
  await new Promise(r => setImmediate(r))
  assert.deepEqual(events, ['disabled'])
})

test('Review follow-up: rerun review retires previous reviewer session and ignores completion after reviewSessionId swaps mid-await', withTempDir(async dir => {
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  initGitRepo(repo)
  writeFileSync(join(repo, 'a.txt'), 'init\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'init')
  const sha = git(repo, 'rev-parse', 'HEAD')

  let seq = 0
  const removed = []
  const fakeRuntime = {
    createSession: ({ title }) => ({ id: `s-${++seq}-${title}` }),
    run: sid => ({ run_id: `r-${++seq}`, status: 'accepted', session_id: sid }),
    stop: async () => ({ ok: true }),
    remove: sid => { removed.push(sid); return { ok: true } },
    messages: () => ({ messages: [{ role: 'assistant', content: 'VERDICT: APPROVED' }] }),
    setSessionModelConfig() {},
  }
  const core = createCoreEngine({ dataDir: join(dir, 'data'), runtime: fakeRuntime, log: silentLog })
  try {
    const p = core.db.createProject({ name: 'p', repoPath: repo, defaultBranch: 'main' })
    const td = core.db.createTodo({ projectId: p.id, title: 't', kind: 'code' })
    core.db.updateTodo(td.id, { sessionId: 's-builder', worktreePath: repo, branchName: 'main', phase: 'review', baseSha: sha })
    await core.orchestrator.runIndependentReview({ todoId: td.id })
    const rev1 = core.db.getTodo(td.id).reviewSessionId
    // Trigger settlement of rev1 and immediately replace reviewSessionId while readReviewBinding awaits git.
    const settling = core.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: rev1, run_id: '' } })
    core.db.updateTodo(td.id, { reviewSessionId: 's-rev-newer', phase: 'reviewing' })
    await settling
    assert.equal(core.db.getTodo(td.id).phase, 'reviewing')
    assert.notEqual(core.db.getTodo(td.id).review?.verdict, 'APPROVED')

    // Re-running independent review retires the previous reviewer session.
    await core.orchestrator.runIndependentReview({ todoId: td.id })
    assert.ok(removed.includes('s-rev-newer'))
    assert.equal(core.orchestrator.isRetiredCardSession('s-rev-newer'), true)
  } finally {
    core.dispose()
  }
}))

test('Review follow-up: stale review failure after phase leaves reviewing does not overwrite building or count quota failure', withTempDir(async dir => {
  let seq = 0
  let releaseProbe = null
  const fakeRuntime = {
    createSession: ({ title }) => ({ id: `s-${++seq}-${title}` }),
    run: sid => ({ run_id: `r-${++seq}`, status: 'accepted', session_id: sid }),
    stop: async () => ({ ok: true }),
    remove: () => ({ ok: true }),
    messages: () => ({ messages: [] }),
    setSessionModelConfig() {},
  }
  const core = createCoreEngine({
    dataDir: dir,
    runtime: fakeRuntime,
    quotaProbe: async () => new Promise(res => { releaseProbe = res }),
    log: silentLog,
  })
  try {
    const p = core.db.createProject({ name: 'p', repoPath: dir, mode: 'workspace' })
    const td = core.db.createTodo({ projectId: p.id, title: 't', kind: 'research' })
    core.db.updateTodo(td.id, { sessionId: 's-builder', phase: 'review' })
    await core.orchestrator.runIndependentReview({ todoId: td.id })
    const revSid = core.db.getTodo(td.id).reviewSessionId

    const failPromise = core.handleRuntimeEvent({ type: 'chat.run.failed', data: { session_id: revSid, run_id: '', error: 'insufficient_quota' } })
    await core.orchestrator.requestChanges({ todoId: td.id, note: 'switch to build' })
    releaseProbe?.({ ok: false })
    await failPromise

    const after = core.db.getTodo(td.id)
    assert.equal(after.phase, 'building')
    assert.equal(Number(after.quotaFailCount || 0), 0)
  } finally {
    core.dispose()
  }
}))

test('Review follow-up 2: concurrent runIndependentReview retires superseded intermediate session', withTempDir(async dir => {
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  initGitRepo(repo)
  writeFileSync(join(repo, 'a.txt'), 'init\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'init')
  const sha = git(repo, 'rev-parse', 'HEAD')

  let seq = 0
  const created = []
  const removed = []
  const fakeRuntime = {
    createSession: ({ title }) => { const id = `s-rev-${++seq}-${title}`; created.push(id); return { id } },
    run: sid => ({ run_id: `r-${++seq}`, status: 'accepted', session_id: sid }),
    stop: async () => ({ ok: true }),
    remove: sid => { removed.push(sid); return { ok: true } },
    messages: () => ({ messages: [] }),
    setSessionModelConfig() {},
  }
  const core = createCoreEngine({ dataDir: join(dir, 'data'), runtime: fakeRuntime, log: silentLog })
  try {
    const p = core.db.createProject({ name: 'p', repoPath: repo, defaultBranch: 'main' })
    const td = core.db.createTodo({ projectId: p.id, title: 't', kind: 'code' })
    core.db.updateTodo(td.id, { sessionId: 's-builder', worktreePath: repo, branchName: 'main', phase: 'review', baseSha: sha })

    await Promise.all([
      core.orchestrator.runIndependentReview({ todoId: td.id }),
      core.orchestrator.runIndependentReview({ todoId: td.id }),
    ])
    assert.equal(created.length, 2)
    const winner = core.db.getTodo(td.id).reviewSessionId
    const loser = created.find(id => id !== winner)
    assert.ok(loser)
    assert.ok(removed.includes(loser), 'superseded concurrent review session must be removed')
    assert.equal(core.orchestrator.isRetiredCardSession(loser), true)
    const escalated = await core.tools.get('merge_build').execute({ todo_id: td.id }, { identity: { sessionId: loser } })
    assert.equal(escalated.ok, false)
  } finally {
    core.dispose()
  }
}))

test('Review follow-up 2: auth settings triggers revoke when socket destroyed early and rejects slow sessionDays across secret rotation', async () => {
  const events = []
  let cfg = { enabled: true, username: 'admin', passwordHash: 'scrypt$v1', secret: 'secret-v1', sessionDays: 7 }
  const db = {
    getAuthConfig: () => ({ ...cfg }),
    updateAuthConfig: patch => { cfg = { ...cfg, ...patch }; return { ...cfg } },
  }
  const gate = createAuthGate({
    db,
    verifyPasswordFn: async () => true,
    onSessionsRevoked: () => events.push('revoked'),
  })

  // 1) Slow readJsonBody sending sessionDays after secret rotated must fail 401 with no Set-Cookie.
  let releaseBody = null
  const headers1 = {}
  let reply1 = null
  const p1 = gate.handle(
    { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
    { setHeader: (k, v) => { headers1[k.toLowerCase()] = v } },
    '/api/auth/settings',
    { allowed: true, cfg: { ...cfg }, session: { username: 'admin' } },
    {
      readJsonBody: () => new Promise(res => { releaseBody = res }),
      sendJson: (_r, status, body) => { reply1 = { status, body } },
    },
  )
  cfg = { ...cfg, secret: 'secret-v2' }
  releaseBody({ sessionDays: 14 })
  await p1
  assert.equal(reply1.status, 401)
  assert.equal(headers1['set-cookie'], undefined)
  assert.equal(cfg.sessionDays, 7)

  // 2) Destroyed response still schedules onSessionsRevoked once without relying on 'finish'.
  const res2 = { destroyed: true, writableFinished: false, setHeader() {}, once() { throw new Error('should not register on destroyed res') } }
  await gate.handle(
    { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
    res2,
    '/api/auth/settings',
    { allowed: true, cfg: { ...cfg }, session: { username: 'admin' } },
    {
      readJsonBody: async () => ({ currentPassword: 'cur', newPassword: 'next-valid-password-1' }),
      sendJson: () => {},
    },
  )
  await new Promise(r => setImmediate(r))
  assert.deepEqual(events, ['revoked'])
})
