// @tier integration @area topics projects
// set_topic_project (MCP) and orchestrator.setTopicProject: both IDs are validated before any write, an unchanged
// binding is a no-op, a real change is pushed as core.topic.updated, and the tool result carries a summary of the
// target project so the chief knows what it just switched to.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

async function setup() {
  const root = makeTempRoot('ic-topic-proj-')
  const events = []
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: quiet,
  })
  const db = engine.db
  const { project: alpha } = await engine.dispatchRpc('add-project', { name: 'alpha', defaultBranch: 'main', ownerAgentId: 'agent-builder', testCommand: 'npm test' })
  const { project: beta } = await engine.dispatchRpc('add-project', { name: 'beta', defaultBranch: 'trunk' })
  const tools = registerNativeMcpTools(engine.orchestrator)
  const call = args => tools.get('set_topic_project').execute(args, {})
  const topicEvents = id => events
    .filter(e => e.type === 'core.topic.updated' && e.payload?.topicId === id)
    .map(({ type, payload: { timestamp: _ts, ...payload } }) => ({ type, payload }))
  return {
    engine, db, alpha, beta, call, events, topicEvents, tools,
    close() { try { engine.dispose() } catch {} rmSync(root, { recursive: true, force: true }) },
  }
}

test('binding a topic writes the project, pushes core.topic.updated and returns the target project summary', async () => {
  const ctx = await setup()
  try {
    const topic = ctx.db.createTopic({ title: 'unbound', projectId: '', autopilot: true })
    const res = await ctx.call({ topic_id: topic.id, project_id: ctx.alpha.id, reason: 'focus on alpha' })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.data.topic.projectId, ctx.alpha.id)
    assert.equal(ctx.db.getTopic(topic.id).projectId, ctx.alpha.id, 'persisted')
    assert.equal(res.data.changed, true)
    assert.equal(res.data.previousProjectId, '')
    assert.equal(res.data.reason, 'focus on alpha')

    const owner = ctx.db.getAgent('agent-builder')
    assert.deepEqual(res.data.project, {
      id: ctx.alpha.id,
      name: 'alpha',
      displayName: 'alpha',
      mode: ctx.alpha.mode,
      defaultBranch: 'main',
      ownerAgentId: 'agent-builder',
      ownerAgentName: owner.name,
      reviewerAgentId: ctx.alpha.reviewerAgentId,
      reviewerAgentName: ctx.alpha.reviewerAgentId ? ctx.db.getAgent(ctx.alpha.reviewerAgentId).name : '',
      testCommand: 'npm test',
      autoDispatch: ctx.alpha.autoDispatch,
      autoMergeAfterReview: ctx.alpha.autoMergeAfterReview,
      requireHumanForDeploy: ctx.alpha.requireHumanForDeploy,
      requireUiConfirm: ctx.alpha.requireUiConfirm,
    })
    assert.equal(Object.hasOwn(res.data.project, 'repoPath'), false, 'no local filesystem path in the summary')
    assert.equal(Object.hasOwn(res.data.project, 'remoteUrl'), false, 'no remote URL or credentials in the summary')

    const pushed = ctx.topicEvents(topic.id)
    assert.equal(pushed.length, 1)
    assert.deepEqual(pushed[0].payload, { topicId: topic.id, projectId: ctx.alpha.id, previousProjectId: '' })

    const moved = await ctx.call({ topic_id: topic.id, project_id: ctx.beta.id })
    assert.equal(moved.ok, true, moved.error)
    assert.equal(moved.data.changed, true)
    assert.equal(moved.data.previousProjectId, ctx.alpha.id)
    assert.equal(moved.data.project.id, ctx.beta.id)
    assert.equal(moved.data.project.defaultBranch, 'trunk')
    assert.equal(moved.data.project.ownerAgentName, '')
    assert.equal(ctx.topicEvents(topic.id).length, 2)
  } finally {
    ctx.close()
  }
})

test('re-binding the same project is idempotent: no write, no event, same summary', async t => {
  const ctx = await setup()
  try {
    // A spurious updateTopic must change updatedAt even when both calls fit in one millisecond.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const topic = ctx.db.createTopic({ title: 'bound', projectId: ctx.alpha.id, autopilot: true })
    const before = ctx.db.getTopic(topic.id)
    t.mock.timers.tick(1)
    const res = await ctx.call({ topic_id: topic.id, project_id: `  ${ctx.alpha.id}  ` })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.data.changed, false)
    assert.equal(res.data.previousProjectId, ctx.alpha.id)
    assert.equal(res.data.project.id, ctx.alpha.id)
    assert.deepEqual(ctx.db.getTopic(topic.id), before, 'topic row untouched (updatedAt included)')
    assert.equal(ctx.topicEvents(topic.id).length, 0, 'no event for a no-op')

    const loose = ctx.db.createTopic({ title: 'loose', projectId: '', autopilot: true })
    const looseBefore = ctx.db.getTopic(loose.id)
    t.mock.timers.tick(1)
    const again = await ctx.call({ topic_id: loose.id, project_id: '' })
    assert.equal(again.ok, true, again.error)
    assert.equal(again.data.changed, false)
    assert.equal(again.data.project, null)
    assert.deepEqual(ctx.db.getTopic(loose.id), looseBefore, 'unbound topic row untouched (updatedAt included)')
    assert.equal(ctx.topicEvents(loose.id).length, 0)
  } finally {
    ctx.close()
  }
})

test("project_id '' explicitly unbinds the topic and pushes the change", async () => {
  const ctx = await setup()
  try {
    const topic = ctx.db.createTopic({ title: 'bound', projectId: ctx.beta.id, autopilot: true })
    const res = await ctx.call({ topic_id: topic.id, project_id: '' })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.data.changed, true)
    assert.equal(res.data.previousProjectId, ctx.beta.id)
    assert.equal(res.data.project, null)
    assert.equal(ctx.db.getTopic(topic.id).projectId, '')
    assert.deepEqual(ctx.topicEvents(topic.id).map(e => e.payload), [{ topicId: topic.id, projectId: '', previousProjectId: ctx.beta.id }])
  } finally {
    ctx.close()
  }
})

test('bad input fails with an explicit error and changes nothing', async t => {
  const ctx = await setup()
  try {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const topic = ctx.db.createTopic({ title: 'bound', projectId: ctx.alpha.id, autopilot: true })
    const before = ctx.db.getTopic(topic.id)
    t.mock.timers.tick(1)
    const cases = [
      [{ project_id: ctx.beta.id }, /需要 topic_id/],
      [{ topic_id: '   ', project_id: ctx.beta.id }, /需要 topic_id/],
      [{ topic_id: topic.id }, /需要 project_id/],
      [{ topic_id: topic.id, project_id: null }, /需要 project_id/],
      [{ topic_id: 'tp-missing', project_id: ctx.beta.id }, /Topic not found: tp-missing/],
      [{ topic_id: topic.id, project_id: 'proj-missing' }, /Project not found: proj-missing/],
    ]
    for (const [args, pattern] of cases) {
      const res = await ctx.call(args)
      assert.equal(res.ok, false, JSON.stringify(args))
      assert.match(res.error, pattern, JSON.stringify(args))
    }
    assert.deepEqual(ctx.db.getTopic(topic.id), before, 'a missing project_id no longer silently unbinds the topic')
    assert.equal(ctx.events.filter(e => e.type === 'core.topic.updated').length, 0)
  } finally {
    ctx.close()
  }
})

test('orchestrator.setTopicProject validates with HTTP-style statuses for other callers', async () => {
  const ctx = await setup()
  try {
    const o = ctx.engine.orchestrator
    const topic = ctx.db.createTopic({ title: 'direct', projectId: '', autopilot: true })
    assert.throws(() => o.setTopicProject({ projectId: ctx.alpha.id }), e => e.status === 400)
    assert.throws(() => o.setTopicProject({ topicId: topic.id }), e => e.status === 400)
    assert.throws(() => o.setTopicProject({ topicId: 'tp-missing', projectId: '' }), e => e.status === 404 && /Topic not found/.test(e.message))
    assert.throws(() => o.setTopicProject({ topicId: topic.id, projectId: 'proj-missing' }), e => e.status === 404 && /Project not found/.test(e.message))
    const res = o.setTopicProject({ topicId: topic.id, projectId: ctx.alpha.id })
    assert.equal(res.changed, true)
    assert.equal(res.project.id, ctx.alpha.id)
    assert.equal(res.topic.projectId, ctx.alpha.id)
  } finally {
    ctx.close()
  }
})
