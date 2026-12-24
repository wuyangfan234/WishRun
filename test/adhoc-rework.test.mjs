// @tier integration @area todos projects schedules
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, openCoreDb } from '../src/core/index.mjs'
import { ensureWorkspaceBaseline, readWorkspaceBaseline } from '../src/core/project-setup.mjs'
import { buildAutomatedWakePrompt, buildFollowUpPrompt, buildReviewPrompt, buildWorkerPrompt } from '../src/core/prompts.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

async function fixture(t, withRuntime = false) {
  const root = realpathSync(makeTempRoot('ic-adhoc-rework-'))
  const dataDir = join(root, 'data')
  const log = { info() {}, warn() {}, error() {} }
  // Exercise the real session store with a local, no-output test adapter. Do not launch an external agent.
  const adapters = new Map([['hermes', {
    id: 'hermes', onUpdate() { return () => {} },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt() { return { stopReason: 'end_turn' } },
  }]])
  const runtime = withRuntime ? createSessionRuntime({ dataDir, adapters, defaultAgent: 'hermes', log }) : null
  const core = createCoreEngine({ dataDir, workspaceDir: join(root, 'workspace'), runtime, adapters, log })
  t.after(async () => {
    await core.dispose()
    runtime?.close()
    rmSync(root, { recursive: true, force: true })
  })
  await core.startupRecovery
  const { db, tools, orchestrator } = core
  const project = db.createProject({ name: '普通' })
  const topic = db.createTopic({ title: '总管', projectId: project.id })
  db.updateTopic(topic.id, { sessionId: 'chief', activeConfigId: 'chief-cfg' })
  const call = (name, args) => tools.get(name).execute(args, { identity: { sessionId: 'chief' } })
  const worker = name => db.saveAgent({ name, role: 'custom', harness: 'hermes-acp', model: 'local' })
  const first = worker('甲')
  const second = worker('乙')
  const { todo } = (await call('create_todo', { title: '资料', kind: 'content', agent_id: first.id })).data
  return { core, db, tools, orchestrator, todo, topic, runtime, first, second, call }
}

test('临时派工会话的实际工作目录和首轮提示都指向本卡目录', async t => {
  const { db, todo, runtime, call } = await fixture(t, true)
  const sent = await call('run_build', { todo_id: todo.id })
  assert.ok(sent.ok, sent.error)
  const card = db.getTodo(todo.id)
  const expected = join(db.getAdhocProject().repoPath, 'adhoc', String(todo.number))
  assert.equal(runtime.getSession(card.sessionId).cwd, expected)
  await new Promise(resolve => setImmediate(resolve)) // session-runtime pumps accepted runs on the next turn
  const prompt = runtime.messages(card.sessionId).messages.find(msg => msg.role === 'user').content
  assert.ok(prompt.includes(expected))
  assert.match(prompt, /临时任务默认存/)
  assert.equal(card.deliverable.workspaceDir, expected)
})

test('临时任务改派被拒且绑定不变', async t => {
  const { core, db, todo, topic, runtime, first, second, call } = await fixture(t, true)
  const session = runtime.createSession({ role: 'builder', agent: 'hermes', cwd: todo.deliverable.workspaceDir })
  const before = db.updateTodo(todo.id, {
    sessionId: session.id, activeConfigId: 'original', modelState: { configId: 'original' },
  })
  const manager = db.getTopic(topic.id)
  const error = '临时任务暂不支持改派，请新建任务卡指定新执行者'
  for (const input of [
    { agent_id: second.id }, { agent_id: '' }, { agentId: second.id }, { agentId: '' }, { agentId: null },
    { agent_id: first.id, agentId: second.id }, { agent_id: second.id, agentId: first.id },
  ]) {
    for (const name of ['update_todo', 'run_build']) {
      const result = await call(name, { todo_id: todo.id, ...input, title: '不可部分写入' })
      assert.equal(result.ok, false, name)
      assert.equal(result.error, error)
      assert.deepEqual(db.getTodo(todo.id), before)
      assert.equal(db.getTodoQueueItem(todo.id), null)
    }
  }
  const build = await call('run_build', { todo_id: todo.id, agent_id: second.id, allow_agent_override: true })
  assert.equal(build.error, error)
  for (const input of [{ agentId: second.id }, { agent_id: second.id }, { agentId: '' }]) {
    await assert.rejects(core.dispatchRpc('todo-action', { action: 'start_build', todoId: todo.id, ...input }), { message: error })
  }
  assert.deepEqual(db.getTodo(todo.id), before)
  assert.deepEqual(db.getTopic(topic.id), manager)
  assert.ok(runtime.getSession(session.id))
  assert.equal(db.getTodoQueueItem(todo.id), null)
  const same = await call('update_todo', { todo_id: todo.id, agent_id: first.id, title: '更新标题' })
  assert.equal(same.data.todo.title, '更新标题')
  assert.equal(same.data.todo.sessionId, session.id)
})

for (const change of ['绑定其他项目', '变更卡片执行者', '目录变为普通文件', '目录变为软链']) {
  test('临时卡异步准备结束后复核派工资格 · ' + change, async t => {
    const { db, runtime, todo, first, second, orchestrator } = await fixture(t, true)
    const run = t.mock.method(runtime, 'run')
    const create = t.mock.method(runtime, 'createSession')
    const pending = orchestrator.startBuild({ todoId: todo.id })
    // startBuild has reserved a slot and yielded to asynchronous skill discovery.
    assert.notEqual(db.getTodo(todo.id).phase, 'building')
    const cwd = todo.deliverable.workspaceDir
    if (change === '绑定其他项目') db.createProject({ name: '其他项目', ownerAgentId: first.id })
    if (change === '变更卡片执行者') db.updateTodo(todo.id, { agentId: second.id })
    if (change.startsWith('目录')) {
      // Git holds cwd on Windows during skill discovery. Replace it at the first
      // post-discovery re-read, after Git exits and before the launch check.
      const getTodo = db.getTodo
      t.mock.method(db, 'getTodo', id => {
        assert.equal(id, todo.id)
        rmSync(cwd, { recursive: true, maxRetries: 3 })
        if (change.endsWith('软链')) symlinkSync(db.dataDir, cwd, process.platform === 'win32' ? 'junction' : 'dir')
        else writeFileSync(cwd, '占位')
        return getTodo(id)
      }, { times: 1 })
    }
    const expected = change.startsWith('目录') ? /临时任务目录/ : /禁止跨项目派单|执行者/
    await assert.rejects(pending, expected)
    const current = db.getTodo(todo.id)
    assert.notEqual(current.phase, 'building')
    assert.match(current.lastError, expected)
    assert.equal(current.agentId, change === '变更卡片执行者' ? second.id : first.id)
    assert.equal(create.mock.callCount(), 0)
    assert.equal(run.mock.callCount(), 0)
  })
}

test('临时卡续跑最后复核执行者归属，失败回滚确认阶段', async t => {
  const { db, runtime, todo, first, orchestrator } = await fixture(t, true)
  const session = runtime.createSession({ role: 'builder', agent: 'hermes', cwd: todo.deliverable.workspaceDir })
  db.updateTodo(todo.id, { sessionId: session.id, phase: 'confirm' })
  const run = t.mock.method(runtime, 'run')
  const setConfig = runtime.setSessionModelConfig
  t.mock.method(runtime, 'setSessionModelConfig', (...args) => {
    setConfig(...args)
    db.createProject({ name: '其他项目', ownerAgentId: first.id })
  })
  await assert.rejects(orchestrator.confirmPlan({ todoId: todo.id }), /禁止跨项目派单/)
  assert.equal(db.getTodo(todo.id).phase, 'confirm')
  assert.equal(run.mock.callCount(), 0)
})

for (const route of ['直接启动', '依赖排队', '确认方案续跑']) {
  test('原执行者已删除时拒绝同名替代 · ' + route, async t => {
    const { db, todo, runtime, first, second, call } = await fixture(t, true)
    if (route === '依赖排队') {
      const dep = db.createTodo({ projectId: todo.projectId, title: '前置', agentId: second.id })
      db.updateTodo(todo.id, { dependsOn: [dep.id] })
    }
    if (route === '确认方案续跑') {
      const session = runtime.createSession({ role: 'builder', agent: 'hermes', cwd: todo.deliverable.workspaceDir })
      db.updateTodo(todo.id, { phase: 'confirm', sessionId: session.id })
    }
    const before = db.getTodo(todo.id)
    db.deleteAgent(first.id)
    const other = db.saveAgent({ name: first.id, role: 'custom', harness: 'hermes-acp', model: 'local' })
    assert.equal(db.findAgentByRef(first.id).id, other.id)
    const res = await call(route === '确认方案续跑' ? 'confirm_plan' : 'run_build', { todo_id: todo.id })
    assert.equal(res.ok, false)
    assert.match(res.error, /执行者.*不存在.*新建任务卡/)
    assert.deepEqual(db.getTodo(todo.id), before)
    assert.equal(db.getTodoQueueItem(todo.id), null)
  })
}

for (const mode of ['省略执行者', '同一执行者', '不同执行者']) {
  test('临时卡单次调度 · ' + mode, async t => {
    const { core, db, todo, first, second, call } = await fixture(t, true)
    const runAtIso = new Date(Date.now() + 60000).toISOString()
    const input = { todoId: todo.id, frequency: 'once', runAtIso }
    if (mode === '不同执行者') {
      await assert.rejects(core.dispatchRpc('save-schedule', { ...input, agentId: second.id }), /暂不支持改派/)
      const rejected = await call('create_schedule', { todo_id: todo.id, frequency: 'once', run_at: runAtIso, agent_id: second.id })
      assert.match(rejected.error, /暂不支持改派/)
      assert.equal(db.listSchedules().length, 0)
      const { schedule } = await core.dispatchRpc('save-schedule', input)
      await assert.rejects(core.dispatchRpc('save-schedule', { id: schedule.id, agentId: second.id }), /暂不支持改派/)
      assert.equal(db.getSchedule(schedule.id).agentId, '')
      assert.equal(db.getTodo(todo.id).phase, 'todo')
      return
    }
    if (mode === '同一执行者') input.agentId = first.id
    const { schedule } = await core.dispatchRpc('save-schedule', input)
    const [result] = await core.tickSchedules(schedule.nextRunAt)
    assert.equal(result.status, 'triggered')
    assert.equal(db.getSchedule(schedule.id).enabled, false)
    assert.equal(db.getTodo(todo.id).agentId, first.id)
    assert.equal(db.getTodo(todo.id).phase, 'building')
    await new Promise(resolve => setImmediate(resolve))
  })
}

test('项目话题的工具说明标明如何按 topic_id 查到临时卡', async t => {
  const { tools, topic, todo, call } = await fixture(t)
  assert.match(tools.get('list_todos').description, /临时卡.*显式传.*topic_id/)
  assert.deepEqual((await call('list_todos', {})).data.todos, [])
  assert.deepEqual((await call('list_todos', { topic_id: topic.id })).data.todos.map(x => x.id), [todo.id])
})

for (const [action, phase] of [['confirmPlan', 'confirm'], ['answerQuestion', 'confirm'], ['messageTodo', 'review'], ['drainTodoQueue', 'queued']]) {
  for (const obstacle of ['软链', '普通文件', '目录缺失']) {
    test('续跑前检查卡号目录 · ' + action + ' · ' + obstacle, async t => {
      const { db, todo, runtime, orchestrator } = await fixture(t, true)
      const cwd = todo.deliverable.workspaceDir
      const session = runtime.createSession({ role: 'builder', agent: 'hermes', cwd })
      db.updateTodo(todo.id, { sessionId: session.id, phase })
      const queued = phase === 'queued'
      const input = { todoId: todo.id, note: '继续' }
      if (action === 'answerQuestion') input.offerId = (await orchestrator.askUser({ todoId: todo.id, title: '继续？' })).card.offerId
      if (queued) db.upsertTodoQueueResume({ ...input, projectId: todo.projectId, resume: { prompt: '继续' } })
      rmSync(cwd, { recursive: true })
      if (obstacle === '软链') symlinkSync(db.dataDir, cwd, process.platform === 'win32' ? 'junction' : 'dir')
      if (obstacle === '普通文件') writeFileSync(cwd, '占位')
      const run = orchestrator[action](input)
      if (obstacle === '目录缺失') {
        await run
        assert.ok(statSync(cwd).isDirectory())
        assert.equal(db.getTodo(todo.id).phase, 'building')
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(runtime.messages(session.id).messages.length, 1)
      } else {
        if (queued) await run
        else await assert.rejects(run, /目录/)
        const stopped = db.getTodo(todo.id)
        assert.equal(stopped.phase, queued ? 'failed' : phase)
        assert.match(stopped.lastError, /目录/)
        assert.match(stopped.timeline.at(-1).event, /目录/)
        assert.equal(runtime.messages(session.id).messages.length, 0)
        assert.equal(db.getTodoQueueItem(todo.id), null)
      }
    })
  }
}

test('临时卡目录变更时重建基线，续跑和交付不跨目录比较', async t => {
  const { db, todo, orchestrator } = await fixture(t)
  const config = { dataDir: db.dataDir, todoId: todo.id, dir: todo.deliverable.workspaceDir }
  const old = { ...config, dir: db.getAdhocProject().repoPath }
  writeFileSync(join(old.dir, 'old.txt'), 'old')
  writeFileSync(join(config.dir, 'existing.txt'), 'existing')
  ensureWorkspaceBaseline(old)
  db.updateTodo(todo.id, { phase: 'confirm' })
  await orchestrator.confirmPlan({ todoId: todo.id })
  assert.equal(readWorkspaceBaseline(config).root, config.dir)
  ensureWorkspaceBaseline({ ...old, fresh: true })
  const refresh = () => orchestrator.refreshTodoDiff({ todoId: todo.id })
  assert.equal((await refresh()).diffStat.files, 0)
  assert.equal(readWorkspaceBaseline(config).root, config.dir)
  writeFileSync(join(config.dir, 'new.txt'), 'new')
  assert.equal((await refresh()).diffStat.added, 1)
})

test('临时卡刷新差异不补建丢失的目录，也不读取普通文件或软链占位', async t => {
  const { db, todo, orchestrator } = await fixture(t)
  const dir = todo.deliverable.workspaceDir
  const refresh = () => orchestrator.refreshTodoDiff({ todoId: todo.id })
  rmSync(dir, { recursive: true })
  await assert.rejects(refresh, /目录/)
  assert.throws(() => statSync(dir), { code: 'ENOENT' })
  writeFileSync(dir, '占位')
  await assert.rejects(refresh, /目录/)
  rmSync(dir)
  symlinkSync(db.dataDir, dir, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(refresh, /目录/)
})

test('普通 workspace 路径增删尾斜杠，刷新差异始终为 1/1/1', async t => {
  const { core, db } = await fixture(t)
  const dir = mkdtempSync(join(db.dataDir, 'folder-'))
  const project = db.createProject({ name: '文件夹', mode: 'workspace', repoPath: dir })
  const todo = db.createTodo({ title: '核对文件', projectId: project.id })
  const config = { dataDir: db.dataDir, todoId: todo.id, dir }
  const before = ensureWorkspaceBaseline(config)
  writeFileSync(join(dir, 'new.txt'), 'new')
  const counts = []
  for (const repoPath of [dir, dir + '/', dir]) {
    db.updateProject(project.id, { repoPath })
    const { diffStat } = await core.dispatchRpc('get-todo-diffs', { todoId: todo.id })
    counts.push(diffStat.added)
  }
  assert.deepEqual(counts, [1, 1, 1])
  assert.deepEqual(readWorkspaceBaseline(config), before)
})

test('临时卡排队返工搬迁后出队，提示只使用当前目录', async t => {
  const { db, runtime, orchestrator, todo, first } = await fixture(t, true)
  db.updateSettings({ maxConcurrentBuilds: 1 })
  const busy = db.createTodo({ title: '占用并发名额', projectId: todo.projectId, agentId: first.id, kind: 'content' })
  await orchestrator.startBuild({ todoId: busy.id })
  const cwd = todo.deliverable.workspaceDir
  const session = runtime.createSession({ role: 'builder', agent: 'hermes', cwd })
  db.updateTodo(todo.id, { phase: 'review', sessionId: session.id })
  await orchestrator.requestChanges({ todoId: todo.id, note: '保留这条修改意见' })
  assert.equal(db.getTodo(todo.id).phase, 'queued')
  assert.ok(db.getTodoQueueItem(todo.id).resume)

  const workspaceDir = join(db.dataDir, '..', 'moved')
  openCoreDb({ dataDir: db.dataDir, workspaceDir }).close()
  db.updateSettings({ maxConcurrentBuilds: 2 })
  await orchestrator.drainTodoQueue()
  await new Promise(resolve => setImmediate(resolve))
  const current = db.getTodo(todo.id)
  assert.equal(current.phase, 'building', current.lastError)
  const dir = join(workspaceDir, 'adhoc', String(todo.number))
  assert.equal(runtime.getSession(current.sessionId).cwd, dir)
  const prompt = runtime.messages(current.sessionId).messages.find(m => m.role === 'user').content
  assert.match(prompt, /保留这条修改意见/)
  assert.ok(prompt.includes(dir))
  assert.ok(!prompt.includes(cwd), '排队的返工指令仍携带旧目录')
})

test('返工唤醒仅推荐已注册的 MCP 工具', async t => {
  const { tools, db, todo } = await fixture(t)
  for (const project of [db.getAdhocProject(), { mode: 'repo' }]) {
    for (const reworkCount of [0, 2]) {
      const prompt = buildAutomatedWakePrompt({
        trigger: 'review_changes_requested', todo: { ...todo, phase: 'review', reworkCount }, project,
      })
      assert.match(prompt, /`message_todo`/)
      for (const [, name] of prompt.matchAll(/`([a-z]+_[a-z_]+)`/g)) assert.ok(tools.has(name), name)
    }
  }
})

test('临时卡返工、只读审查和验收唤醒使用卡号目录，仓库仍走 Git', async t => {
  const { db, runtime, orchestrator, todo } = await fixture(t, true)
  const cwd = todo.deliverable.workspaceDir
  const project = db.getAdhocProject()
  const session = runtime.createSession({ role: 'builder', agent: 'hermes', cwd })
  db.updateTodo(todo.id, { sessionId: session.id, phase: 'review' })
  await orchestrator.requestChanges({ todoId: todo.id, note: '补上说明' })
  await new Promise(resolve => setImmediate(resolve))
  const rework = runtime.messages(session.id).messages.at(-1).content
  const review = buildReviewPrompt({ todo, project })
  const wake = trigger => buildAutomatedWakePrompt({ trigger, todo, project })
  for (const prompt of [rework, review, wake('review_changes_requested'), wake('review_approved'), wake('build_completed')]) {
    assert.ok(prompt.includes(cwd), prompt)
    assert.doesNotMatch(prompt, /工作树|提交最新变更|当前提交 HEAD|reviewSha|merge_build|合入主分支/)
  }
  assert.match(review, /VERDICT: APPROVED/)
  assert.match(wake('review_approved'), /用户确认.*complete_todo/)
  const repo = { mode: 'repo' }
  assert.match(buildFollowUpPrompt({ todo, project: repo }), /提交最新变更/)
  assert.match(buildReviewPrompt({ todo, project: repo, headSha: 'abc' }), /当前提交 HEAD: abc/)
  assert.match(buildAutomatedWakePrompt({ trigger: 'review_approved', todo, project: repo }), /merge_build/)
})

for (const [kind, withPlan] of [['code', false], ['content', true]]) {
  test('按项目模式生成派工纪律 · ' + (withPlan ? 'content+plan' : '默认 code'), async t => {
    const { db, todo } = await fixture(t)
    const input = { todo: { ...todo, kind, worktreePath: '/old', branchName: 'old' }, withPlan }
    const adhoc = db.getAdhocProject()
    for (const project of [adhoc, { mode: 'workspace', repoPath: '/plain' }]) {
      const prompt = buildWorkerPrompt({ ...input, project })
      assert.ok(prompt.includes(project.systemKey ? todo.deliverable.workspaceDir : '/plain'))
      assert.doesNotMatch(prompt, /独立工作树|提交到当前分支|隔离分支|随本卡提交|合入基准分支|本卡没有可写|工作树清理后|运行项目测试命令|定向测试|全量测试/)
      assert.match(prompt, /目录.*产出/)
    }
    const repo = buildWorkerPrompt({ ...input, project: { mode: 'repo', repoPath: '/repo' } })
    assert.match(repo, /提交到当前分支/)
    assert.match(repo, /完工前必须运行与本次改动相关的定向测试.*如实汇报改动文件、执行命令与退出码/)
    assert.doesNotMatch(repo, /临时任务默认存/)
  })
}
