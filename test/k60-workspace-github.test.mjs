// @tier integration @area projects merge
// #60 新建项目丝滑化：projects.mode（repo | workspace）、文件夹 workspace 卡全程不碰 git、
// list-github-repos 复用本机 gh 登录态（未安装 / 未登录 / 超时降级为结构化错误码，token 不外泄）、
// repo 项目原有工作树 / 门禁 / 合并路径不变。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeGhEnv } from './helpers/spawn-env.mjs'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCoreEngine, gitExec, openCoreDb } from '../src/core/index.mjs'
import { NATIVE_MCP_TOOL_NAMES } from '../src/core/mcp-tools.mjs'
import {
  captureWorkspaceManifest,
  detectTestCommand,
  diffWorkspaceManifests,
  isWorkspaceProject,
  normalizeProjectMode,
} from '../src/core/project-setup.mjs'
import { clearGithubRepoCache, listGithubRepos, redactSecrets } from '../src/core/github-cli.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const FAKE_TOKEN = 'gho_' + 'Zk60FakeTokenValue0123456789abcd'

function makeLog() {
  const lines = []
  const rec = level => (...args) => lines.push(`${level} ${args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`)
  return { lines, info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug') }
}

function createFakeRuntime() {
  const sessions = new Map()
  const created = []
  const runs = []
  let seq = 0
  const ensure = (id, agent = 'hermes') => {
    if (!sessions.has(id)) sessions.set(id, { id, agent, running: false, messages: [] })
    return sessions.get(id)
  }
  return {
    created,
    runs,
    createSession(opts = {}) {
      seq += 1
      const id = `sess-k60-${seq}`
      ensure(id, opts.agent || 'hermes')
      created.push({ id, cwd: opts.cwd })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      ensure(sessionId).running = true
      seq += 1
      runs.push({ sessionId, prompt: String(prompt), runId: `run-${seq}` })
      return { run_id: `run-${seq}` }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    finish(id) { const s = sessions.get(id); if (s) s.running = false },
    setReply(id, text) { ensure(id).messages = [{ role: 'user', content: 'q' }, { role: 'assistant', content: text }] },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

async function initRepo(dir) {
  mkdirSync(dir, { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: dir })
  await gitExec(['config', 'user.email', 'ci@infinite-code.local'], { cwd: dir })
  await gitExec(['config', 'user.name', 'Infinite CI'], { cwd: dir })
  writeFileSync(join(dir, 'index.mjs'), 'export const value = 1\n')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'k60', scripts: { test: 'node -e "process.exit(0)"' } }))
  await gitExec(['add', '-A'], { cwd: dir })
  await gitExec(['commit', '-m', 'initial'], { cwd: dir })
  return dir
}

function setup() {
  const root = makeTempRoot('ic-k60-')
  const runtime = createFakeRuntime()
  const log = makeLog()
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log })
  return { root, runtime, log, engine, db: engine.db, o: engine.orchestrator }
}

async function finishRun(ctx, sessionId, reply = '已完成：写出 slides/outline.md，退出码 0。') {
  ctx.runtime.setReply(sessionId, reply)
  ctx.runtime.finish(sessionId)
  const last = [...ctx.runtime.runs].reverse().find(r => r.sessionId === sessionId)
  await ctx.engine.handleRuntimeEvent({ type: 'run.completed', data: { session_id: sessionId, run_id: last?.runId || '' } })
}

// ---- mode field ----

test('#60 mode: normalize / validate; default repo; workspace guard reads the stored mode only', () => {
  assert.equal(normalizeProjectMode(undefined), 'repo')
  assert.equal(normalizeProjectMode(''), 'repo')
  assert.equal(normalizeProjectMode('Workspace'), 'workspace')
  assert.throws(() => normalizeProjectMode('folder'), /无效的项目模式/)
  assert.equal(isWorkspaceProject({ mode: 'workspace' }), true)
  assert.equal(isWorkspaceProject({ mode: 'repo' }), false)
  assert.equal(isWorkspaceProject(null), false)
})

test('#60 migration: pre-#60 projects table gains mode=repo (backfilled), reopening is idempotent; mode is fixed after creation', () => {
  const root = makeTempRoot('ic-k60-mig-')
  try {
    const dataDir = join(root, 'data')
    const db1 = openCoreDb({ dataDir })
    db1.close?.()
    const file = join(dataDir, 'infinite-code.sqlite')
    const raw = new DatabaseSync(file)
    raw.exec('ALTER TABLE projects DROP COLUMN mode')
    raw.prepare("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj-old', 'old', 1, 1)").run()
    assert.equal(raw.prepare('PRAGMA table_info(projects)').all().some(c => c.name === 'mode'), false, 'simulated pre-#60 schema')
    raw.close()

    for (let i = 0; i < 2; i += 1) {
      const db = openCoreDb({ dataDir })
      assert.equal(db.getProject('proj-old').mode, 'repo', `open #${i + 1}: old row backfilled to repo`)
      db.close?.()
    }
    const check = new DatabaseSync(file, { readOnly: true })
    assert.equal(check.prepare('PRAGMA table_info(projects)').all().filter(c => c.name === 'mode').length, 1, 'one mode column after two opens')
    check.close()

    const db = openCoreDb({ dataDir })
    assert.throws(() => db.createProject({ name: 'bad', mode: 'folder' }), /无效的项目模式/)
    const ws = db.createProject({ name: 'w', repoPath: join(root, 'w'), mode: 'workspace' })
    assert.equal(ws.mode, 'workspace')
    assert.throws(() => db.updateProject(ws.id, { mode: 'repo' }), /项目模式创建后不可修改/)
    assert.equal(db.updateProject(ws.id, { mode: 'workspace', displayName: 'W2' }).displayName, 'W2', 'same mode passes')
    assert.equal(db.updateProject('proj-old', { displayName: 'Old' }).mode, 'repo', 'updates without mode keep it')
    db.close?.()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- workspace mode ----

test('#60 workspace import: creates the folder, never git-inits it, mode=workspace in get-state; duplicate path refused', async () => {
  const ctx = setup()
  try {
    const dir = join(ctx.root, 'ppt-folder')
    const res = await ctx.engine.dispatchRpc('import-github-project', { mode: 'workspace', repoPath: dir })
    assert.equal(res.project.mode, 'workspace')
    assert.equal(res.project.name, 'ppt-folder', 'name derived from folder')
    assert.equal(res.project.displayName, 'ppt-folder')
    assert.equal(res.repo.created, true)
    assert.equal(res.project.testCommand, '', 'empty folder: no gate detected')
    assert.ok(existsSync(dir))
    assert.equal(existsSync(join(dir, '.git')), false, 'test ! -d <dir>/.git')
    const state = await ctx.engine.dispatchRpc('get-state', {})
    const snap = state.state || state
    assert.equal(snap.projects.find(p => p.id === res.project.id).mode, 'workspace')
    await assert.rejects(ctx.engine.dispatchRpc('import-github-project', { mode: 'workspace', repoPath: dir }), /已是项目/)

    // Name-only: folder goes under <dataDir>/workspaces/<name>.
    const named = await ctx.engine.dispatchRpc('import-github-project', { mode: 'workspace', name: '季度汇报 PPT' })
    assert.equal(named.project.repoPath, join(ctx.root, 'data', 'workspaces', '季度汇报 PPT'))
    assert.equal(existsSync(join(named.project.repoPath, '.git')), false)
    await assert.rejects(ctx.engine.dispatchRpc('import-github-project', { mode: 'svn' }), /无效的导入方式/)
  } finally {
    await ctx.engine.dispose?.()
    rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('#60 workspace card: no worktree / branch / git diff / merge gate; file-manifest evidence; chief merge_build path and complete both reach done', async () => {
  const ctx = setup()
  try {
    const dir = join(ctx.root, 'deck')
    mkdirSync(dir)
    writeFileSync(join(dir, 'brief.txt'), 'old brief\n')
    writeFileSync(join(dir, 'drop.txt'), 'to delete\n')
    const { project } = await ctx.engine.dispatchRpc('import-github-project', { mode: 'workspace', repoPath: dir })

    const { todo } = await ctx.o.createTodo({ projectId: project.id, title: '做一份 PPT 大纲', kind: 'code', spec: 'outline' })
    const start = await ctx.o.startBuild({ todoId: todo.id })
    assert.equal(start.queued, false)
    const building = ctx.db.getTodo(todo.id)
    assert.equal(building.worktreePath, '', 'no worktree')
    assert.equal(building.branchName, '', 'no branch')
    assert.equal(ctx.runtime.created.at(-1).cwd, dir, 'engine session runs inside the folder')
    assert.ok(existsSync(join(ctx.root, 'data', 'workspace-manifests', `${todo.id}.json`)), 'baseline manifest stored')

    // The agent's work: add a file, modify one, delete one.
    mkdirSync(join(dir, 'slides'))
    writeFileSync(join(dir, 'slides', 'outline.md'), '# 大纲\n')
    writeFileSync(join(dir, 'brief.txt'), 'new brief, longer\n')
    rmSync(join(dir, 'drop.txt'))
    await finishRun(ctx, building.sessionId)

    const review = ctx.db.getTodo(todo.id)
    assert.equal(review.phase, 'review')
    assert.equal(review.diffStat.mode, 'workspace')
    assert.deepEqual(review.diffs.map(d => `${d.status} ${d.path}`), ['M brief.txt', 'D drop.txt', 'A slides/outline.md'])
    assert.ok(review.diffStat.capturedAt > 0 && review.diffStat.baselineAt > 0, 'timestamps on the evidence')
    assert.equal(review.testGate.executed, false)
    const events = review.timeline.map(e => e.event)
    assert.ok(events.some(e => /工作目录文件变更 3 项（新增 1 \/ 修改 1 \/ 删除 1/.test(e)), events.join('\n'))
    assert.ok(events.some(e => e.includes('未配置门禁')), 'no test command → 未配置门禁')
    assert.equal(events.some(e => /工作树|合入分支|独立审查/.test(e)), false, 'no git step on the timeline')

    const detail = await ctx.engine.dispatchRpc('get-todo-detail', { todoId: todo.id })
    assert.equal(detail.todo.projectMode, 'workspace', 'drawer learns the mode')
    const refreshed = await ctx.engine.dispatchRpc('get-todo-diffs', { todoId: todo.id })
    assert.equal(refreshed.diffStat.mode, 'workspace')

    // The Chief's merge_build takes the no-git completion path.
    const merged = await ctx.o.mergeBuild({ todoId: todo.id, caller: 'chief' })
    assert.equal(merged.todo.phase, 'done')
    assert.equal(merged.todo.mergeCommitSha, '')
    assert.ok(merged.todo.timeline.at(-1).event.includes('无 git 合入'))
    assert.equal(existsSync(join(dir, '.git')), false, 'test ! -d <dir>/.git after done')
    assert.equal(existsSync(join(ctx.root, 'data', 'worktrees')), false, 'no worktrees root created')

    // complete_todo is a valid exit too (#51 refusal is for repo code cards only).
    const { todo: t2 } = await ctx.o.createTodo({ projectId: project.id, title: '第二张', kind: 'code', spec: 'x' })
    await ctx.o.startBuild({ todoId: t2.id })
    await finishRun(ctx, ctx.db.getTodo(t2.id).sessionId)
    const done2 = await ctx.o.completeTodo({ todoId: t2.id, caller: 'chief' })
    assert.equal(done2.todo.phase, 'done')
  } finally {
    await ctx.engine.dispose?.()
    rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('#60 type guard: a workspace folder that contains .git still gets no worktree; a configured gate runs in the folder', async () => {
  const ctx = setup()
  try {
    const dir = await initRepo(join(ctx.root, 'has-git'))
    const { project } = await ctx.engine.dispatchRpc('import-github-project', { mode: 'workspace', repoPath: dir, testCommand: 'node -e "process.exit(3)"' })
    const { todo } = await ctx.o.createTodo({ projectId: project.id, title: 'guard', kind: 'code', spec: 'x' })
    await ctx.o.startBuild({ todoId: todo.id })
    const t = ctx.db.getTodo(todo.id)
    assert.equal(t.worktreePath, '')
    assert.equal(t.branchName, '')
    const list = await gitExec(['worktree', 'list', '--porcelain'], { cwd: dir })
    assert.equal(String(list.stdout || list).split('\n').filter(l => l.startsWith('worktree ')).length, 1, 'only the main worktree')
    const branches = await gitExec(['branch', '--format=%(refname:short)'], { cwd: dir })
    assert.deepEqual(String(branches.stdout || branches).trim().split('\n'), ['main'], 'no branch created')
    await finishRun(ctx, t.sessionId)
    const failed = ctx.db.getTodo(todo.id)
    assert.equal(failed.phase, 'failed', 'gate exit 3 fails the card')
    assert.equal(failed.testGate.exitCode, 3)

    // A workspace card carrying a stale worktree/branch record (e.g. migrated) still never enters the git merge path.
    const stale = ctx.db.updateTodo(todo.id, { phase: 'review', worktreePath: join(ctx.root, 'stale-wt'), branchName: 'infinite-code/stale', testGate: { executed: true, exitCode: 3, summary: 'fail' } })
    assert.equal(stale.branchName, 'infinite-code/stale')
    const merged = await ctx.o.mergeBuild({ todoId: todo.id, caller: 'chief' })
    assert.equal(merged.todo.phase, 'done', 'no git merge attempted (would refuse on the failed gate / missing branch)')
    assert.equal(merged.todo.mergeCommitSha, '')
    const branchesAfter = await gitExec(['branch', '--format=%(refname:short)'], { cwd: dir })
    assert.deepEqual(String(branchesAfter.stdout || branchesAfter).trim().split('\n'), ['main'])
  } finally {
    await ctx.engine.dispose?.()
    rmSync(ctx.root, { recursive: true, force: true })
  }
})

// ---- repo regression ----

test('#60 repo project unchanged: local import needs git, creates worktree + branch, auto-detects npm test, merges through git', async () => {
  const ctx = setup()
  try {
    const repo = await initRepo(join(ctx.root, 'repo'))
    await assert.rejects(
      ctx.engine.dispatchRpc('import-github-project', { mode: 'local', repoPath: join(ctx.root) }),
      /不是 Git 仓库.*文件夹 workspace/,
    )
    const { project } = await ctx.engine.dispatchRpc('import-github-project', { mode: 'local', repoPath: repo })
    assert.equal(project.mode, 'repo')
    assert.equal(project.name, 'repo')
    assert.equal(project.testCommand, 'npm test', 'detected from package.json scripts.test')
    const noDetect = await ctx.engine.dispatchRpc('import-github-project', { mode: 'local', repoPath: await initRepo(join(ctx.root, 'repo2')), detectTestCommand: false })
    assert.equal(noDetect.project.testCommand, '')

    ctx.db.updateProject(project.id, { testCommand: 'node -e "process.exit(0)"' })
    const { todo } = await ctx.o.createTodo({ projectId: project.id, title: 'repo card', kind: 'code', spec: 'x' })
    await ctx.o.startBuild({ todoId: todo.id })
    const b = ctx.db.getTodo(todo.id)
    assert.ok(b.worktreePath.startsWith(join(ctx.root, 'data', 'worktrees')), 'worktree under worktreesRoot as before')
    assert.equal(b.branchName, `infinite-code/${project.id}-${b.number}`)
    writeFileSync(join(b.worktreePath, 'feature.mjs'), 'export const f = 1\n')
    await finishRun(ctx, b.sessionId)
    const r = ctx.db.getTodo(todo.id)
    assert.equal(r.testGate.executed, true)
    assert.ok(r.diffs.some(d => d.path === 'feature.mjs'), 'git diff captured as before')
    assert.notEqual(r.diffStat.mode, 'workspace')
    await assert.rejects(ctx.o.completeTodo({ todoId: todo.id, caller: 'chief' }), /代码卡尚未合入主分支/, '#51 refusal intact')
    ctx.db.updateTodo(todo.id, { phase: 'review' })
    const merged = await ctx.o.mergeBuild({ todoId: todo.id, caller: 'user', confirmUnreviewed: true })
    assert.equal(merged.todo.phase, 'done')
    assert.match(merged.todo.mergeCommitSha, /^[0-9a-f]{40}$/, 'merged through git')
    assert.ok(existsSync(join(repo, 'feature.mjs')))
  } finally {
    await ctx.engine.dispose?.()
    rmSync(ctx.root, { recursive: true, force: true })
  }
})

test('#60 helpers: test-command detection and manifest diff', () => {
  const root = makeTempRoot('ic-k60-h-')
  try {
    assert.equal(detectTestCommand(root), '')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }))
    assert.equal(detectTestCommand(root), '', 'npm init default is not a gate')
    writeFileSync(join(root, 'go.mod'), 'module x\n')
    assert.equal(detectTestCommand(root), 'go test ./...')
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'HEAD'), 'x')
    const m = captureWorkspaceManifest(root)
    assert.equal(Object.keys(m.files).some(k => k.startsWith('.git')), false, '.git skipped')
    const d = diffWorkspaceManifests({ files: {} }, m)
    assert.equal(d.diffStat.added, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- GitHub list via gh ----

function ghEnv(root, bin) {
  // PATH 空目录也可能回落到本机 gh，必须把它的状态文件限制在用例临时目录内。
  const home = { HOME: root, XDG_STATE_HOME: join(root, 'state') }
  if (!bin) return { ...home, PATH: root }
  return { ...home, PATH: process.env.PATH, INFINITE_CODE_GH_BIN: bin }
}

test('#60 list-github-repos: logged-in gh → repos with search, pagination, short-TTL cache; only the 4 JSON fields leave', async () => {
  const root = makeTempRoot('ic-k60-gh-')
  clearGithubRepoCache()
  try {
    const counter = join(root, 'calls')
    const repos = [
      { nameWithOwner: 'alice/infinite-code', description: 'kernel', isPrivate: true, updatedAt: '2026-12-10T00:00:00Z', token: FAKE_TOKEN },
      { nameWithOwner: 'alice/ppt-kit', description: 'slides tool', isPrivate: false, updatedAt: '2026-12-09T00:00:00Z' },
      { nameWithOwner: 'alice/notes', description: '', isPrivate: false, updatedAt: '2026-12-08T00:00:00Z' },
    ]
    writeFileSync(join(root, 'repos.json'), JSON.stringify(repos))
    const env = fakeGhEnv(root, 'gh-ok', `
      const fs = require('node:fs')
      const path = require('node:path')
      const args = [path.basename(process.argv[1]), ...process.argv.slice(2)]
      fs.appendFileSync(path.join(__dirname, 'calls'), args.join(' ') + '\\n')
      fs.writeSync(1, fs.readFileSync(path.join(__dirname, 'repos.json')))
      process.exit(0)
    `)
    const all = await listGithubRepos({ env })
    assert.equal(all.ok, true)
    assert.equal(all.total, 3)
    assert.deepEqual(Object.keys(all.repos[0]).sort(), ['description', 'isPrivate', 'nameWithOwner', 'updatedAt'])
    assert.equal(JSON.stringify(all).includes('gho_'), false, 'stray fields never forwarded')
    const args = readFileSync(counter, 'utf8').trim()
    assert.equal(args, 'repo list --limit 200 --json nameWithOwner,description,isPrivate,updatedAt')

    const hit = await listGithubRepos({ env, query: 'SLIDES' })
    assert.deepEqual(hit.repos.map(r => r.nameWithOwner), ['alice/ppt-kit'], 'search hits description, case-insensitive')
    assert.equal(hit.cached, true, 'second call served from cache')
    const page = await listGithubRepos({ env, offset: 1, limit: 1 })
    assert.deepEqual(page.repos.map(r => r.nameWithOwner), ['alice/ppt-kit'])
    assert.equal(page.hasMore, true)
    assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 1, 'gh ran once inside the TTL')
    const fresh = await listGithubRepos({ env, refresh: true })
    assert.equal(fresh.cached, false)
    assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 2)
    const t0 = Date.now()
    const expired = await listGithubRepos({ env, now: () => t0 + 61_000 })
    assert.equal(expired.cached, false, 'TTL 60s')
  } finally {
    clearGithubRepoCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#60 list-github-repos degrades: not installed / not logged in / timeout → ok:false + GH_* code, no stack, token redacted, logs carry no gho_', async () => {
  const root = makeTempRoot('ic-k60-gh2-')
  clearGithubRepoCache()
  const log = makeLog()
  try {
    const missing = await listGithubRepos({ env: ghEnv(root, join(root, 'nope')), log })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'GH_NOT_INSTALLED')
    assert.match(missing.remedy, /gh auth login/)
    const emptyPath = await listGithubRepos({ env: ghEnv(root), log })
    assert.ok(['GH_NOT_INSTALLED', 'GH_NOT_LOGGED_IN', 'GH_FAILED', true].includes(emptyPath.code ?? emptyPath.ok), 'PATH miss falls back to Homebrew paths or reports not installed')

    const notLogged = fakeGhEnv(root, 'gh-nologin', `console.error('gh auth login (stale ${FAKE_TOKEN})'); process.exit(4)`)
    const res = await listGithubRepos({ env: notLogged, log })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'GH_NOT_LOGGED_IN')
    assert.equal(res.loginCommand, 'gh auth login')
    const wire = JSON.stringify(res)
    assert.equal(wire.includes(FAKE_TOKEN), false, 'full token never in the response')
    assert.ok(wire.includes('gho_****abcd'), 'only the last 4 survive')
    assert.equal(/stack|at .*\.mjs:\d+/.test(wire), false, 'no stack trace')

    const slow = fakeGhEnv(root, 'gh-slow', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)')
    const to = await listGithubRepos({ env: slow, timeoutMs: 300, log })
    assert.equal(to.code, 'GH_TIMEOUT')

    const junk = fakeGhEnv(root, 'gh-junk', `console.log('not json ${FAKE_TOKEN}'); process.exit(0)`)
    const bad = await listGithubRepos({ env: junk, log })
    assert.equal(bad.code, 'GH_FAILED')
    assert.equal(JSON.stringify(bad).includes('gho_'), false, 'stdout is never echoed')

    assert.ok(log.lines.length >= 3)
    assert.equal(log.lines.some(l => l.includes('gho_')), false, `logs carry no gho_: ${log.lines.join(' | ')}`)
    assert.equal(redactSecrets(`x ${FAKE_TOKEN} y github_pat_ABCDEFGHIJKL1234`), 'x gho_****abcd y github_pat_****1234')
  } finally {
    clearGithubRepoCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#60 RPC + MCP parity: list-github-repos is a dispatchRpc case; import_github_project accepts workspace; tool count unchanged', async () => {
  const ctx = setup()
  const env = ghEnv(ctx.root, join(ctx.root, 'missing-gh'))
  const prev = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  clearGithubRepoCache()
  try {
    Object.assign(process.env, env)
    const res = await ctx.engine.dispatchRpc('list-github-repos', { query: 'x' })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'GH_NOT_INSTALLED')
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53)
    const tool = ctx.engine.tools.get('import_github_project')
    assert.deepEqual(tool.inputSchema.properties.mode.enum, ['local', 'clone', 'workspace'])
    assert.deepEqual(tool.inputSchema.required, ['mode'])
    const out = await tool.execute({ mode: 'workspace', repo_path: join(ctx.root, 'mcp-ws'), display_name: 'MCP 工作区' }, {})
    const body = out.data
    assert.equal(body.project.mode, 'workspace')
    assert.equal(body.project.displayName, 'MCP 工作区')
    assert.equal(existsSync(join(ctx.root, 'mcp-ws', '.git')), false)
    assert.equal(ctx.log.lines.some(l => l.includes('gho_')), false)
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    clearGithubRepoCache()
    await ctx.engine.dispose?.()
    rmSync(ctx.root, { recursive: true, force: true })
  }
})
