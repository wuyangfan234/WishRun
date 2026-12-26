// @tier integration @area todos topics
// #431 A card whose managing topic does not exist. create_todo stored whatever topic_id it was given, in the card and in
// its watch, so a project id there silenced every wake of the card (#427). Now a value that names no topic is never
// written, a wake that cannot reach the bound topic goes to a live one and says so, and no wake disappears unrecorded.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCoreEngine } from '../src/core/index.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const MIN = 60 * 1000

// Every run stays running until the test ends it.
function fakeRuntime(clock) {
  let seq = 0
  const sessions = new Map()
  const running = new Set()
  const runs = []
  return {
    runs,
    createSession({ title, agent, cwd }) {
      const id = `s-${++seq}`
      sessions.set(id, { id, title, agent, cwd, last_activity_at: clock.now, open_tools: 0 })
      return sessions.get(id)
    },
    getSession: id => sessions.get(id) || null,
    isRunning: id => running.has(id),
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      const runId = `r-${++seq}`
      runs.push({ sessionId, runId, prompt: String(prompt) })
      running.add(sessionId)
      return { status: 'accepted', session_id: sessionId, run_id: runId }
    },
    async stop(id) { running.delete(id); return { ok: true, stopped: true } },
    end: id => running.delete(id),
    messages: () => ({ messages: [] }),
  }
}

async function boot(t) {
  const { root, defer } = tempDir(t, 'ic-k431-')
  mkdirSync(join(root, 'ws'))
  const clock = { now: Date.now() }
  const runtime = fakeRuntime(clock)
  const warnings = []
  const log = { info() {}, error() {}, debug() {}, warn: (msg, data) => warnings.push([msg, data]) }
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, log, clock: () => clock.now })
  defer(() => core.dispose())
  const { db, orchestrator: o } = core
  const add = async name => (await core.dispatchRpc('add-project', { name, defaultBranch: 'main', ownerAgentId: 'agent-builder' })).project
  const project = await add('alpha')
  let at = clock.now - 60 * MIN
  const k = {
    core, db, o, runtime, clock, warnings, project, add,
    // Topics are created from the oldest to the most recently active.
    topic(title, input = {}) {
      const { id } = db.createTopic({ title, projectId: project.id, autopilot: true, ...input })
      return db.updateTopic(id, { sessionId: `chief-${title}`, lastMessageAt: (at += MIN) })
    },
    // What the kernel stored before #431, or what is left once a topic is gone.
    bind(todoId, { card, watch }) {
      if (card !== undefined) db.db.prepare('UPDATE todos SET topic_id = ? WHERE id = ?').run(card, todoId)
      if (watch === null) db.removeTodoWatch(todoId)
      else if (watch !== undefined) db.setTodoWatch({ todoId, topicId: watch, takeOver: true })
    },
    card: async (title, topicId) => (await o.createTodo({ projectId: project.id, topicId, title, kind: 'content', spec: title })).todo,
    create: (args, sessionId = '') => core.tools.get('create_todo').execute({ project_id: project.id, title: '卡', kind: 'content', ...args }, { identity: { sessionId } }),
    // A real build that finishes: the kernel wakes the managing topic with build_completed.
    async finish(id) {
      await o.startBuild({ todoId: id })
      const run = runtime.runs.at(-1)
      runtime.end(run.sessionId)
      runtime.messages = sid => ({ messages: sid === run.sessionId ? [{ role: 'assistant', content: '本周完成了三项改动，读者可以直接阅读下文。'.repeat(10) }] : [] })
      await core.handleRuntimeEvent({ type: 'run.completed', data: { session_id: run.sessionId, run_id: run.runId } })
    },
    wakes: todoId => db.listWakeLog(200, { todoId }).reverse(), // oldest first
    texts: topicId => [...db.listTopicMessages(topicId).messages.map(m => m.content), ...db.listTopicQueue(topicId).map(q => q.text)],
    lines: (todoId, pattern) => db.getTodo(todoId).timeline.map(e => e.event).filter(e => pattern.test(e)),
  }
  return k
}

test('#431 复现 #427：create_todo 的 topic_id 写成项目 ID，完工唤醒仍送达发起话题', async t => {
  const k = await boot(t)
  const chief = k.topic('chief')
  k.topic('newer') // the most recently active topic of the project is not the one that made the card
  const res = await k.create({ topic_id: k.project.id }, chief.sessionId)
  assert.equal(res.ok, true, JSON.stringify(res))
  const { todo } = res.data
  assert.equal(todo.topicId, chief.id)
  assert.equal(k.db.getTodo(todo.id).topicId, chief.id)
  assert.equal(k.db.getTodoWatch(todo.id).topicId, chief.id)
  assert.match(res.data.topicNotice, new RegExp(k.project.id))

  await k.finish(todo.id)
  const wakes = k.wakes(todo.id)
  assert.deepEqual(wakes.map(w => [w.topicId, w.trigger]), [[chief.id, 'build_completed']])
  assert.match(k.texts(chief.id).join('\n'), /自动唤醒 \| build_completed/)
})

test('#431 create_todo：没有可用话题时拒绝建卡；有效话题照常；看板建卡传无效话题时不写入', async t => {
  const k = await boot(t)
  const refused = await k.create({ topic_id: k.project.id }, 'unknown-session')
  assert.equal(refused.ok, false)
  assert.match(refused.error, /Topic not found/)
  assert.equal(k.db.listTodos({}).length, 0)

  const topic = k.topic('named')
  const caller = k.topic('caller')
  const named = await k.create({ topic_id: topic.id }, caller.sessionId)
  assert.equal(named.data.todo.topicId, topic.id)
  assert.equal('topicNotice' in named.data, false)
  assert.equal((await k.create({}, caller.sessionId)).data.todo.topicId, caller.id)

  const { todo } = await k.core.dispatchRpc('create-todo', { projectId: k.project.id, topicId: k.project.id, title: '看板', kind: 'content' })
  assert.equal(todo.topicId, '')
  await k.finish(todo.id)
  assert.deepEqual(k.wakes(todo.id).map(w => [w.topicId, w.trigger]), [[caller.id, 'build_completed']])
})

test('#431 updateTodo 拒绝不存在的话题 ID，保留原归属，其余字段照常写入', async t => {
  const k = await boot(t)
  const a = k.topic('a')
  const b = k.topic('b')
  const { id } = await k.card('写入防护', a.id)
  for (const topicId of [k.project.id, 'topic-gone', '', null]) {
    const updated = k.db.updateTodo(id, { topicId, title: `标题：${topicId}。` })
    assert.deepEqual([updated.topicId, updated.title], [a.id, `标题：${topicId}。`])
  }
  assert.deepEqual(k.warnings.filter(([msg]) => msg.includes('names no topic')).map(([, data]) => data), [
    { todoId: id, topicId: k.project.id }, { todoId: id, topicId: 'topic-gone' },
  ])
  assert.equal(k.db.updateTodo(id, { topicId: b.id }).topicId, b.id)
})

test('#431 卡片与绑定都指向不存在的话题：投递到本项目最近活跃的总管话题，唤醒日志和正文都写明原话题', async t => {
  const k = await boot(t)
  k.topic('older')
  const target = k.topic('target')
  const executor = k.topic('executor')
  k.db.setTopicExecutor(executor.id, 'agent-builder')
  const archived = k.topic('archived')
  k.db.setTopicArchived(archived.id, true, { actor: 'user' })
  const outside = k.topic('outside', { projectId: (await k.add('beta')).id })
  const { id } = await k.card('历史坏数据', target.id)
  k.bind(id, { card: k.project.id, watch: k.project.id })

  await k.finish(id)
  const [wake, ...rest] = k.wakes(id)
  assert.equal(rest.length, 0)
  assert.deepEqual([wake.topicId, wake.trigger, wake.status], [target.id, 'build_completed', 'delivered'])
  assert.ok(wake.wakeKey)
  assert.ok(wake.summary.startsWith(`[唤醒兜底] （注：卡片原绑定话题 ${k.project.id} 不存在`), wake.summary)
  const texts = k.texts(target.id)
  assert.equal(texts.length, 1)
  assert.match(texts[0], /^\[infinite-code 自动唤醒 \| build_completed\]/)
  assert.ok(texts[0].endsWith(`（注：卡片原绑定话题 ${k.project.id} 不存在，本次兜底投递到本话题；如需改绑请用 watch_todos）`))
  for (const other of [executor, archived, outside]) assert.deepEqual(k.texts(other.id), [], other.title)
  assert.equal(k.db.getTodo(id).topicId, k.project.id, '兜底不擅自改绑')
})

test('#431 绑定有效、卡片话题无效：唤醒时自动归正并只记一次，按正常唤醒投递', async t => {
  const k = await boot(t)
  const chief = k.topic('chief')
  k.topic('newer')
  const { id } = await k.card('自愈', chief.id)
  k.bind(id, { card: k.project.id })
  await k.finish(id)
  assert.equal(k.db.getTodo(id).topicId, chief.id)
  assert.deepEqual(k.wakes(id).map(w => w.topicId), [chief.id])
  assert.doesNotMatch(k.texts(chief.id).join('\n') + k.wakes(id)[0].summary, /兜底/)
  await k.o.requestChanges({ todoId: id, note: '再改一次' })
  await k.finish(id)
  assert.deepEqual(k.lines(id, /话题归属已自动校正/), [`卡片话题归属已自动校正：${k.project.id} 不是有效话题，已改为 ${chief.id}`])
})

test('#431 已完工的卡不再有唤醒，由周期检查归正；没有有效绑定的卡不动', async t => {
  const k = await boot(t)
  const chief = k.topic('chief')
  const [done, lost, unbound, good] = await Promise.all(['完工', '无效绑定', '未绑定', '正常'].map(title => k.card(title, chief.id)))
  k.db.updateTodo(done.id, { phase: 'done' })
  k.bind(done.id, { card: k.project.id })
  k.bind(lost.id, { card: k.project.id, watch: k.project.id })
  k.bind(unbound.id, { card: '' })
  const goodBefore = k.db.getTodo(good.id)
  await k.o.tickAutonomy()
  await k.o.tickAutonomy()
  assert.deepEqual([done, lost, unbound].map(x => k.db.getTodo(x.id).topicId), [chief.id, k.project.id, ''])
  assert.equal(k.db.getTodo(done.id).phase, 'done')
  assert.equal(k.lines(done.id, /话题归属已自动校正/).length, 1)
  assert.deepEqual(k.db.getTodo(good.id), goodBefore)
})

test('#431 绑定的话题已归档：转给同项目未归档话题；同项目没有时只记 skipped_archived，不外投', async t => {
  const k = await boot(t)
  const old = k.topic('old')
  const live = k.topic('live')
  k.db.setTopicArchived(old.id, true, { actor: 'user' })
  const { id } = await k.card('归档', old.id)
  await k.finish(id)
  assert.deepEqual(k.wakes(id).map(w => [w.topicId, w.status]).sort(), [[live.id, 'delivered'], [old.id, 'skipped_archived']].sort())
  assert.match(k.texts(live.id).join('\n'), new RegExp(`${old.id} 已归档`))
  assert.deepEqual(k.texts(old.id), [])

  const outside = k.topic('outside', { projectId: (await k.add('beta')).id })
  k.db.setTopicArchived(live.id, true, { actor: 'user' })
  const next = await k.card('全部归档', old.id)
  await k.finish(next.id)
  assert.deepEqual(k.wakes(next.id).map(w => [w.topicId, w.status]), [[old.id, 'skipped_archived']])
  assert.deepEqual(k.texts(outside.id), [])
  assert.equal(k.lines(next.id, /唤醒总管未送达（build_completed）.*已归档/).length, 1)
})

test('#431 绑定归档但卡片话题有效时用卡片话题', async t => {
  const k = await boot(t)
  const own = k.topic('own')
  const old = k.topic('old')
  k.topic('newer')
  const { id } = await k.card('次选', own.id)
  k.bind(id, { watch: old.id })
  k.db.setTopicArchived(old.id, true, { actor: 'user' })
  await k.finish(id)
  assert.deepEqual(k.wakes(id).filter(w => w.status === 'delivered').map(w => w.topicId), [own.id])
})

test('#431 本项目没有话题：转给同一总管最近活跃的话题；一个都没有时记 failed_no_topic，时间线只提醒一次', async t => {
  const k = await boot(t)
  const beta = await k.add('beta')
  const outside = k.topic('outside', { projectId: beta.id })
  k.topic('other-chief', { projectId: beta.id, chiefAgentId: 'agent-other' })
  const { id } = await k.card('项目内无话题', outside.id)
  k.bind(id, { card: 'topic-gone', watch: null })
  await k.finish(id)
  assert.deepEqual(k.wakes(id).map(w => [w.topicId, w.status]), [[outside.id, 'delivered']])

  const next = await k.card('无处可投', outside.id)
  k.bind(next.id, { card: 'topic-gone', watch: null })
  k.db.setTopicArchived(outside.id, true, { actor: 'user' })
  await k.finish(next.id)
  await k.o.requestChanges({ todoId: next.id, note: '再来一轮' })
  await k.finish(next.id)
  assert.deepEqual(k.wakes(next.id).map(w => [w.topicId, w.trigger, w.status]), Array(2).fill(['topic-gone', 'build_completed', 'failed_no_topic']))
  assert.equal(k.lines(next.id, /唤醒总管未送达（build_completed）：卡片绑定的话题 topic-gone 不存在/).length, 1)
})

test('#431 没有管理话题的卡不唤醒任何话题，也不留记录', async t => {
  const k = await boot(t)
  const chief = k.topic('chief')
  const { id } = await k.card('未绑定', '')
  await k.finish(id)
  assert.deepEqual(k.wakes(id), [])
  assert.deepEqual(k.texts(chief.id), [])
  assert.deepEqual(k.lines(id, /唤醒总管/), [])
})

test('#431 补发时话题已不存在：同一唤醒键改投兜底话题；无处可投时放弃并只提醒一次；卡片已离开该阶段则结算', async t => {
  const k = await boot(t)
  const gone = k.topic('gone')
  const live = k.topic('live')
  const cards = {}
  for (const title of ['改投', '已推进', '无处可投']) cards[title] = (await k.card(title, gone.id)).id
  const pending = title => k.db.appendWakeLog({
    topicId: gone.id, todoId: cards[title], trigger: 'build_completed', status: 'pending', summary: '调研完成', phase: 'review', wakeKey: `review:build_completed:${title}`, at: k.clock.now,
  })
  for (const title of ['改投', '无处可投']) k.db.updateTodo(cards[title], { phase: 'review' })
  k.db.db.prepare('DELETE FROM topics WHERE id = ?').run(gone.id)
  const rows = [pending('改投'), pending('已推进')]
  k.clock.now += 3 * MIN
  assert.deepEqual((await k.o.tickAutonomy()).wakeLedger, { resent: 1, settled: 1, dropped: 0 })
  assert.deepEqual(rows.map(row => k.db.getWakeLog(row.id).status), ['dropped', 'settled'])
  const moved = k.wakes(cards['改投']).find(w => w.id !== rows[0].id)
  assert.deepEqual([moved.topicId, moved.wakeKey, moved.status, moved.attempts], [live.id, rows[0].wakeKey, 'delivered', 1])
  assert.match(k.texts(live.id).join('\n'), /调研完成/)

  k.db.setTopicArchived(live.id, true, { actor: 'user' })
  const last = pending('无处可投')
  k.clock.now += 3 * MIN
  assert.equal((await k.o.tickAutonomy()).wakeLedger.dropped, 1)
  assert.equal(k.db.getWakeLog(last.id).status, 'dropped')
  k.clock.now += 3 * MIN
  assert.equal((await k.o.tickAutonomy()).wakeLedger.dropped, 0)
  assert.equal(k.lines(cards['无处可投'], /唤醒总管未送达/).length, 1)
})
