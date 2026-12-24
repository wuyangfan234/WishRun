// @tier integration @area projects todos
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, openCoreDb } from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const log = { info() {}, warn() {}, error() {} }
async function setup(t) {
  const root = realpathSync(makeTempRoot('ic-adhoc-'))
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: root, log })
  await core.startupRecovery
  const { db, tools } = core
  t.after(async () => {
    await core.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const topic = db.createTopic({ title: '总管' })
  db.updateTopic(topic.id, { sessionId: 'chief' })
  const call = (name, args, sessionId = 'chief') => tools.get(name).execute(args, { identity: { sessionId } })
  return { core, db, topic, call, root }
}

test('临时项目唯一且隐藏，显式派工，旧项目保持路由，卡片仍在看板上', async t => {
  const { core, db, topic, call, root } = await setup(t)
  const project = db.createProject({ name: '普通', ownerAgentId: 'agent-builder' })
  const specialist = db.saveAgent({ role: 'custom', name: '演示专家', description: '幻灯片排版' })
  const args = { kind: 'content', title: '做一份演示' }
  const missing = await call('create_todo', args)
  assert.equal(missing.ok, false)
  assert.match(missing.error, /agent_id.*演示专家.*幻灯片排版/)
  assert.doesNotMatch(missing.error, /agent-builder|agent-chief|agent-reviewer/)
  assert.equal(db.listTodos().length, 0)
  for (const agent_id of ['agent-builder', 'agent-chief', 'agent-reviewer', 'unknown']) {
    assert.equal((await call('create_todo', { ...args, agent_id, allow_agent_override: true, override_reason: '特殊借调' })).ok, false)
  }
  const made = await call('create_todo', { ...args, agent_id: specialist.id, tags: ['演示'] })
  assert.equal(made.ok, true, made.error)
  const { todo } = made.data
  const p = db.getProject(todo.projectId)
  assert.equal(p.systemKey, 'adhoc')
  assert.equal(p.name, '临时任务')
  assert.equal(p.mode, 'workspace')
  assert.equal(p.ownerAgentId + p.reviewerAgentId, '')
  assert.equal(p.autoDispatch, false)
  assert.equal(todo.topicId, topic.id)
  assert.equal(todo.agentId, specialist.id)
  assert.deepEqual(todo.tags, ['演示', '临时任务'])
  const other = openCoreDb({ dataDir: db.dataDir, workspaceDir: root })
  try {
    assert.deepEqual(other.db.prepare("SELECT id FROM projects WHERE system_key='adhoc'").all().map(x => x.id), [p.id])
  } finally { other.close() }
  assert.throws(() => db.updateProject(p.id, { ownerAgentId: 'agent-builder' }))
  await assert.rejects(core.dispatchRpc('delete-project', { id: p.id }))
  const state = await core.dispatchRpc('get-state', {})
  assert.deepEqual(state.projects.map(x => x.id), [project.id])
  assert.equal(state.todoCounts.byProject[p.id], undefined)
  assert.equal(state.todoCounts.total, 1)
  assert.equal(state.todos.find(x => x.id === todo.id).projectName, '临时任务')
  assert.deepEqual(state.todos.find(x => x.id === todo.id).tags, todo.tags)
  assert.deepEqual((await call('list_projects')).data.projects.map(x => x.id), [project.id])
  const normal = (await call('create_todo', { ...args, project_id: project.id })).data.todo
  assert.deepEqual(normal.tags, [])
  assert.equal(normal.agentId, 'agent-builder')
  db.updateTodo(todo.id, { agentId: '' })
  assert.match((await call('run_build', { todo_id: todo.id })).error, /agent_id.*演示专家.*幻灯片排版/)
  db.updateTodo(todo.id, { agentId: 'agent-builder' })
  assert.match((await call('run_build', { todo_id: todo.id })).error, /跨项目/)
  await assert.rejects(core.orchestrator.startBuild({ todoId: todo.id }), /跨项目/)
  db.updateTodo(todo.id, { agentId: specialist.id, dependsOn: [normal.id] })
  const queued = await call('run_build', { todo_id: todo.id })
  assert.equal(queued.data?.todo.phase, 'queued', queued.error)
  assert.equal(queued.data.todo.agentId, specialist.id)
  db.updateProject(project.id, { ownerAgentId: specialist.id })
  await assert.rejects(core.orchestrator.startBuild({ todoId: todo.id, auto: true }), /跨项目/)
  assert.match((await call('message_todo', { todo_id: todo.id, message: '补充' })).error, /跨项目/)
})

test('建临时卡即有按卡号分配的目录，删卡后原文件保留', async t => {
  const { core, db, call, root } = await setup(t)
  const args = { title: '纪要', kind: 'content', agent_id: 'agent-builder' }
  const { todo } = (await call('create_todo', args)).data
  const dir = join(root, 'adhoc', String(todo.number))
  assert.deepEqual(todo.deliverable, { workspaceDir: dir })
  assert.ok(statSync(dir).isDirectory())
  assert.ok(todo.timeline.some(e => e.event.includes(dir)))
  assert.equal((await call('get_todo_detail', { todo_id: todo.id })).data.todo.deliverable.workspaceDir, dir)
  assert.match(core.tools.get('create_todo').description, /临时任务默认存 .*workspace\/adhoc\/<卡号>\//)
  const local = join(dir, '会议纪要.md')
  writeFileSync(local, '# 本次会议')
  const { todo: next } = (await call('create_todo', args)).data
  assert.notEqual(next.deliverable.workspaceDir, dir)
  assert.equal(next.deliverable.workspaceDir, join(root, 'adhoc', String(next.number)))
  const project = db.createProject({ name: '普通' })
  const normal = (await call('create_todo', { ...args, project_id: project.id })).data.todo
  assert.equal(normal.deliverable, null)
  const done = await call('complete_todo', { todo_id: todo.id })
  assert.equal(done.data.todo.deliverable.workspaceDir, dir)
  const { todoDelete } = await core.dispatchRpc('todo-action', { action: 'delete', todoId: todo.id })
  assert.equal(todoDelete.workspaceDir, dir)
  assert.match(todoDelete.timeline.at(-1).event, /目录已保留/)
  assert.ok(db.listWorkJournal({ projectId: todo.projectId }).some(j =>
    j.todoNumber === todo.number && j.summary.includes('目录已保留') && j.summary.includes(dir)))
  assert.equal(readFileSync(local, 'utf8'), '# 本次会议')
  const third = (await call('create_todo', args)).data.todo
  assert.ok(third.number > next.number)
})

test('旧库临时卡补目录保留原交付，重复启动、目录预先存在均幂等', async t => {
  const { db, call, root } = await setup(t)
  const args = { title: '旧卡', kind: 'content', agent_id: 'agent-builder' }
  const { todo } = (await call('create_todo', args)).data
  const dir = join(root, 'adhoc', String(todo.number))
  const old = { delivered: true, text: '原交付' }
  db.db.prepare('UPDATE todos SET deliverable_json=?, timeline_json=? WHERE id=?')
    .run(JSON.stringify(old), JSON.stringify([{ at: 1, event: '旧记录' }]), todo.id)
  rmSync(dir, { recursive: true, force: true })
  for (let pass = 0; pass < 2; pass++) {
    const upgraded = openCoreDb({ dataDir: db.dataDir, workspaceDir: root })
    try {
      const card = upgraded.getTodo(todo.id)
      assert.deepEqual(card.deliverable, { ...old, workspaceDir: dir })
      assert.ok(statSync(dir).isDirectory())
      assert.equal(card.timeline[0].event, '旧记录')
      assert.equal(card.timeline.filter(e => e.event.includes(dir)).length, 1)
    } finally { upgraded.close() }
  }
  const nextDir = join(root, 'adhoc', String(todo.number + 1))
  mkdirSync(nextDir, { recursive: true })
  writeFileSync(join(nextDir, 'keep'), 'keep')
  assert.equal((await call('create_todo', args)).data.todo.deliverable.workspaceDir, nextDir)
  assert.equal(readFileSync(join(nextDir, 'keep'), 'utf8'), 'keep')
})

test('临时会话可提交自己的 NAS 目录记忆，不能跨角色或自行收口，交付判定失败不能收口', async t => {
  const { db, call } = await setup(t)
  const { todo } = (await call('create_todo', { kind: 'content', agent_id: 'agent-builder', title: '月报' })).data
  const todo_id = todo.id
  db.updateTodo(todo.id, { sessionId: 'worker', phase: 'review', deliverable: { delivered: false, text: '需补证据' } })
  const memory_token = db.issueMemoryToken({ todoId: todo.id, projectId: todo.projectId, agentId: todo.agentId, topicId: todo.topicId })
  const args = { action: 'create', scope: 'agent', title: '交付目录', content: '月报存到 NAS 指定目录', memory_token }
  const saved = await call('manage_memory', args, 'worker')
  assert.equal(saved.ok, true, saved.error)
  assert.equal(saved.data.memory.status, 'pending')
  assert.equal(saved.data.memory.scopeId, todo.agentId)
  assert.equal((await call('manage_memory', { ...args, scope_id: 'agent-chief' }, 'worker')).ok, false)
  for (const name of ['update_todo', 'complete_todo', 'merge_build']) {
    assert.match((await call(name, { todo_id }, 'worker')).error, /权限不足/)
  }
  assert.equal(db.getTodo(todo.id).deliverable.delivered, false)
  for (const name of ['complete_todo', 'merge_build']) {
    assert.equal((await call(name, { todo_id })).ok, false)
  }
  db.updateTodo(todo.id, { deliverable: { ...db.getTodo(todo.id).deliverable, delivered: true } })
  const done = await call('merge_build', { todo_id })
  assert.equal(done.data?.todo.phase, 'done', done.error)
})
