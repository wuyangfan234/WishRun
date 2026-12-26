// @tier integration @area schedules
// create_schedule / update_schedule MCP tools: target card | topic, topic_id, retry_after. The scheduler and the
// orchestrator already support topic schedules; these cases lock the MCP layer forwarding them, the explicit
// missing-ID errors, the archived-topic guard reached through MCP, and that old todo_id-only calls are unchanged.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { RETRY_AFTER_QUOTA } from '../src/core/schedule-engine.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

async function setup() {
  const root = makeTempRoot('ic-mcp-sched-')
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), log: quiet })
  const { project } = await engine.dispatchRpc('add-project', { name: 'mcp-sched', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  const db = engine.db
  const tools = registerNativeMcpTools(engine.orchestrator)
  const call = (name, args) => tools.get(name).execute(args, {})
  return {
    db,
    project,
    call,
    tools,
    topic(title) { return db.createTopic({ title, autopilot: true, projectId: project.id }) },
    async card(title) { return (await engine.orchestrator.createTodo({ projectId: project.id, title, kind: 'research', spec: title })).todo },
    close() { try { engine.dispose() } catch {} rmSync(root, { recursive: true, force: true }) },
  }
}

test('create_schedule / update_schedule schemas expose target, topic_id and retry_after; todo_id is no longer required', async () => {
  const ctx = await setup()
  try {
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53, 'native MCP tool count stays 53')
    assert.equal(ctx.tools.size, 53)
    const create = ctx.tools.get('create_schedule').inputSchema
    assert.deepEqual(create.required, ['frequency'])
    assert.deepEqual(create.properties.target.enum, ['card', 'topic'])
    for (const key of ['todo_id', 'topic_id', 'retry_after']) assert.equal(create.properties[key].type, 'string', `create_schedule.${key}`)
    const update = ctx.tools.get('update_schedule').inputSchema
    assert.deepEqual(update.required, ['schedule_id'])
    assert.deepEqual(update.properties.target.enum, ['card', 'topic'])
    for (const key of ['todo_id', 'topic_id', 'retry_after']) assert.equal(update.properties[key].type, 'string', `update_schedule.${key}`)
  } finally {
    ctx.close()
  }
})

test('create_schedule target=topic binds the topic (no card, no agent) and stores retry_after', async () => {
  const ctx = await setup()
  try {
    const topic = ctx.topic('nightly sync')
    const res = await ctx.call('create_schedule', {
      target: 'topic', topic_id: topic.id, todo_id: 'td-ignored', agent_id: 'agent-builder',
      frequency: 'daily', hour: 7, minute: 30, timezone: 'UTC', retry_after: RETRY_AFTER_QUOTA,
    })
    assert.equal(res.ok, true, res.error)
    const sch = res.data.schedule
    assert.equal(sch.target, 'topic')
    assert.equal(sch.topicId, topic.id)
    assert.equal(sch.todoId, '', 'a topic rule is not bound to a card')
    assert.equal(sch.agentId, '', 'a topic rule carries no executor agent')
    assert.equal(sch.projectId, ctx.project.id, 'project comes from the topic')
    assert.equal(sch.retryAfter, RETRY_AFTER_QUOTA)
    assert.equal(sch.enabled, true)
    assert.ok(sch.nextRunAt > 0)
    assert.equal(ctx.db.getSchedule(sch.id).topicId, topic.id, 'persisted')

    const hhmm = await ctx.call('create_schedule', { target: 'topic', topic_id: topic.id, frequency: 'hourly', retry_after: '6:05' })
    assert.equal(hhmm.ok, true, hhmm.error)
    assert.equal(hhmm.data.schedule.retryAfter, '06:05', 'HH:mm is normalized by the existing scheduler rules')
  } finally {
    ctx.close()
  }
})

test('missing or invalid IDs are rejected with an explicit error and nothing is written', async () => {
  const ctx = await setup()
  try {
    const card = await ctx.card('card rule')
    const topic = ctx.topic('topic rule')
    const cases = [
      [{ target: 'topic', frequency: 'daily' }, /target=topic 时必须传 topic_id/],
      [{ target: 'topic', topic_id: '   ', frequency: 'daily' }, /target=topic 时必须传 topic_id/],
      [{ frequency: 'daily' }, /target=card（默认）时必须传 todo_id/],
      [{ target: 'card', topic_id: topic.id, frequency: 'daily' }, /target=card（默认）时必须传 todo_id/],
      [{ target: 'project', todo_id: card.id, frequency: 'daily' }, /target 只能是 card（任务卡）或 topic（话题）/],
      [{ target: 'topic', topic_id: 'tp-missing', frequency: 'daily' }, /Topic not found/],
      [{ target: 'topic', topic_id: topic.id, frequency: 'daily', retry_after: 'always' }, /重试策略只能是/],
    ]
    for (const [args, pattern] of cases) {
      const res = await ctx.call('create_schedule', args)
      assert.equal(res.ok, false, JSON.stringify(args))
      assert.match(res.error, pattern, JSON.stringify(args))
    }
    assert.equal(ctx.db.listSchedules({ withRuns: false }).length, 0, 'no rule was created by a rejected call')

    const created = await ctx.call('create_schedule', { todo_id: card.id, frequency: 'daily' })
    assert.equal(created.ok, true, created.error)
    const id = created.data.schedule.id
    const before = ctx.db.getSchedule(id)
    const updateCases = [
      [{ schedule_id: id, target: 'topic' }, /改成话题定时（target=topic）时必须同时传 topic_id/],
      [{ schedule_id: id, topic_id: topic.id }, /任务卡定时（target=card）不能传 topic_id/],
      [{ schedule_id: id, target: 'topic', topic_id: topic.id, todo_id: card.id }, /话题定时（target=topic）不能传 todo_id/],
      [{ schedule_id: id, target: 'nope' }, /target 只能是 card（任务卡）或 topic（话题）/],
      [{ schedule_id: 'sch-missing', target: 'topic', topic_id: topic.id }, /定时规则不存在/],
    ]
    for (const [args, pattern] of updateCases) {
      const res = await ctx.call('update_schedule', args)
      assert.equal(res.ok, false, JSON.stringify(args))
      assert.match(res.error, pattern, JSON.stringify(args))
    }
    assert.deepEqual(ctx.db.getSchedule(id), before, 'rejected updates leave the rule untouched')
    assert.ok(!ctx.db.getSchedule('sch-missing'), 'an update to an unknown id does not create a rule')

    const topicCreated = await ctx.call('create_schedule', { target: 'topic', topic_id: topic.id, frequency: 'daily' })
    assert.equal(topicCreated.ok, true, topicCreated.error)
    const tid = topicCreated.data.schedule.id
    const topicBefore = ctx.db.getSchedule(tid)
    const topicUpdateCases = [
      [{ schedule_id: tid, target: 'card' }, /改成任务卡定时（target=card）时必须同时传 todo_id/],
      [{ schedule_id: tid, todo_id: card.id }, /话题定时（target=topic）不能传 todo_id/],
    ]
    for (const [args, pattern] of topicUpdateCases) {
      const res = await ctx.call('update_schedule', args)
      assert.equal(res.ok, false, JSON.stringify(args))
      assert.match(res.error, pattern, JSON.stringify(args))
    }
    assert.deepEqual(ctx.db.getSchedule(tid), topicBefore, 'rejected topic-rule updates leave the rule untouched')
  } finally {
    ctx.close()
  }
})

test('an enabled rule cannot target an archived topic through MCP (existing scheduler guard)', async () => {
  const ctx = await setup()
  try {
    const archived = ctx.topic('archived')
    ctx.db.updateTopic(archived.id, { archived: true })
    const created = await ctx.call('create_schedule', { target: 'topic', topic_id: archived.id, frequency: 'daily' })
    assert.equal(created.ok, false)
    assert.match(created.error, /目标话题已归档/)

    const live = ctx.topic('live')
    const ok = await ctx.call('create_schedule', { target: 'topic', topic_id: live.id, frequency: 'daily' })
    assert.equal(ok.ok, true, ok.error)
    const moved = await ctx.call('update_schedule', { schedule_id: ok.data.schedule.id, topic_id: archived.id })
    assert.equal(moved.ok, false)
    assert.match(moved.error, /目标话题已归档/)
    const movedDisabled = await ctx.call('update_schedule', { schedule_id: ok.data.schedule.id, topic_id: archived.id, enabled: false })
    assert.equal(movedDisabled.ok, false)
    assert.match(movedDisabled.error, /目标话题已归档/)
    assert.equal(ctx.db.getSchedule(ok.data.schedule.id).topicId, live.id, 'still bound to the live topic')
    assert.equal(ctx.db.listSchedules({ withRuns: false }).length, 1)
  } finally {
    ctx.close()
  }
})

test('update_schedule re-binds card <-> topic, forwards retry_after and keeps omitted fields', async () => {
  const ctx = await setup()
  try {
    const card = await ctx.card('card A')
    const cardB = await ctx.card('card B')
    const topicA = ctx.topic('topic A')
    const topicB = ctx.topic('topic B')
    const created = await ctx.call('create_schedule', { todo_id: card.id, agent_id: 'agent-builder', frequency: 'weekly', weekday: 3, hour: 10, minute: 15, timezone: 'UTC', note: 'keep me' })
    assert.equal(created.ok, true, created.error)
    const id = created.data.schedule.id
    assert.equal(created.data.schedule.agentId, 'agent-builder')

    const toTopic = await ctx.call('update_schedule', { schedule_id: id, target: 'topic', topic_id: topicA.id, retry_after: '08:00' })
    assert.equal(toTopic.ok, true, toTopic.error)
    let sch = toTopic.data.schedule
    assert.equal(sch.target, 'topic')
    assert.equal(sch.topicId, topicA.id)
    assert.equal(sch.todoId, '')
    assert.equal(sch.agentId, '', 'switching to a topic clears the card executor agent')
    assert.equal(sch.retryAfter, '08:00')
    assert.deepEqual([sch.frequency, sch.weekday, sch.hour, sch.minute, sch.timezone, sch.note], ['weekly', 3, 10, 15, 'UTC', 'keep me'])

    const otherTopic = await ctx.call('update_schedule', { schedule_id: id, topic_id: topicB.id })
    assert.equal(otherTopic.ok, true, otherTopic.error)
    sch = otherTopic.data.schedule
    assert.equal(sch.topicId, topicB.id, 'topic_id alone re-binds an existing topic rule')
    assert.equal(sch.retryAfter, '08:00', 'retry_after omitted -> kept')

    const cleared = await ctx.call('update_schedule', { schedule_id: id, retry_after: '' })
    assert.equal(cleared.ok, true, cleared.error)
    assert.equal(cleared.data.schedule.retryAfter, '', "retry_after '' turns retries off")

    const toCard = await ctx.call('update_schedule', { schedule_id: id, target: 'card', todo_id: cardB.id })
    assert.equal(toCard.ok, true, toCard.error)
    sch = toCard.data.schedule
    assert.equal(sch.target, 'card')
    assert.equal(sch.todoId, cardB.id)
    assert.equal(sch.topicId, '')
    assert.equal(sch.agentId, '', 'no agent passed -> resolved from the card / project owner at run time, as for any card rule')
  } finally {
    ctx.close()
  }
})

test('old todo_id-only calls behave exactly as before (target defaults to card)', async () => {
  const ctx = await setup()
  try {
    const card = await ctx.card('legacy')
    const legacy = await ctx.call('create_schedule', { todo_id: card.id, frequency: 'daily', hour: 9, minute: 0, timezone: 'UTC', note: 'legacy' })
    assert.equal(legacy.ok, true, legacy.error)
    const sch = legacy.data.schedule
    assert.equal(sch.target, 'card')
    assert.equal(sch.todoId, card.id)
    assert.equal(sch.topicId, '')
    assert.equal(sch.retryAfter, '', 'no retry policy unless asked for')
    assert.equal(sch.projectId, ctx.project.id)
    assert.equal(sch.agentId, '', 'agent resolved at run time, as before')

    const explicit = await ctx.call('create_schedule', { target: 'card', todo_id: card.id, frequency: 'daily', hour: 9, minute: 0, timezone: 'UTC', note: 'legacy' })
    assert.equal(explicit.ok, true, explicit.error)
    const pick = s => ({ target: s.target, todoId: s.todoId, topicId: s.topicId, agentId: s.agentId, projectId: s.projectId, retryAfter: s.retryAfter, frequency: s.frequency, hour: s.hour, minute: s.minute, timezone: s.timezone, nextRunAt: s.nextRunAt })
    assert.deepEqual(pick(explicit.data.schedule), pick(sch), 'explicit target=card equals the legacy call')

    const upd = await ctx.call('update_schedule', { schedule_id: sch.id, hour: 11, enabled: false })
    assert.equal(upd.ok, true, upd.error)
    assert.equal(upd.data.schedule.target, 'card')
    assert.equal(upd.data.schedule.todoId, card.id)
    assert.equal(upd.data.schedule.hour, 11)
    assert.equal(upd.data.schedule.enabled, false)
    assert.equal(upd.data.schedule.retryAfter, '')
  } finally {
    ctx.close()
  }
})
