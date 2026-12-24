// @tier integration @area topics
// #76 话题自动命名：执行 Agent 直连话题同样按首条人类消息蒸馏标题；自动唤醒、系统消息、纯附件与用户已命名的话题不参与。
// 断言打真实入口：createCoreEngine.dispatchRpc（与前端同一 RPC 名）+ 真附件存储，运行时用内存假引擎。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { storeAttachment } from '../src/attachments.mjs'
import { distillProvisionalTitle, isDefaultTopicTitle } from '../src/core/title-generator.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function makeFakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  return {
    runs,
    createSession({ agent = 'hermes', title = '', cwd = '', role = '', agentId = '' } = {}) {
      seq += 1
      const id = `sess-k76-${seq}`
      sessions.set(id, { id, agent, title, cwd, role, agentId, is_running: false, messages: [] })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    getSessionContext: id => {
      const s = sessions.get(id)
      return s ? { sessionId: id, role: s.role, agentId: s.agentId, projectId: '' } : null
    },
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      seq += 1
      const runId = `run-k76-${seq}`
      const s = sessions.get(sessionId)
      if (s) s.is_running = true
      runs.push({ sessionId, prompt: String(prompt), runId })
      return { status: 'accepted', session_id: sessionId, run_id: runId }
    },
    isRunning: id => Boolean(sessions.get(id)?.is_running),
    async stop(id) {
      const s = sessions.get(id)
      if (s) s.is_running = false
      return { ok: true, stopped: true }
    },
    messages: () => ({ messages: [], total: 0, limit: 50, offset: 0, hasMore: false }),
    listSessions: () => [...sessions.values()],
  }
}

function boot(t) {
  const root = makeTempRoot('ic-k76-')
  const dataDir = join(root, 'data')
  const events = []
  const runtime = makeFakeRuntime()
  const engine = createCoreEngine({
    dataDir,
    workspaceDir: join(root, 'ws'),
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: quiet,
  })
  t.after(async () => {
    await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const rpc = (name, input) => engine.dispatchRpc(name, input)
  const newTopic = async (input = {}) => (await rpc('create-topic', input)).topic
  const title = id => engine.db.getTopic(id).title
  const renamedEvents = id => events.filter(e => e.type === 'core.topic.updated' && e.payload.topicId === id && e.payload.title)
  const assistant = engine.db.saveAgent({ id: 'agent-k76-daily', name: '日常助理', role: 'custom', harness: 'hermes-acp' })
  return { engine, runtime, dataDir, rpc, newTopic, title, renamedEvents, assistant }
}

test('#76 执行 Agent 直连话题：首条人类消息蒸馏标题，后续消息不再改名', async t => {
  const f = boot(t)
  const topic = await f.newTopic()
  assert.equal(topic.title, '新话题')
  assert.equal(topic.isUserNamed, false)
  await f.rpc('set-topic-executor', { topicId: topic.id, agentId: f.assistant.id })

  const sent = await f.rpc('send-topic-message', {
    topicId: topic.id, content: '帮我写一份 HAHA 漫展企划材料', executorAgentId: f.assistant.id,
  })
  // The turn really went to the executor: the persisted message carries the executor identity.
  assert.equal(sent.queued, false)
  assert.equal(sent.message.meta.role, 'executor')
  assert.equal(sent.message.meta.agentId, f.assistant.id)
  assert.equal(f.runtime.getSessionContext(sent.sessionId).role, 'executor')

  const named = f.engine.db.getTopic(topic.id)
  assert.equal(named.title, distillProvisionalTitle('帮我写一份 HAHA 漫展企划材料'))
  assert.equal(named.title, '写一份 HAHA 漫展企划材料')
  assert.equal(named.isUserNamed, false, '自动蒸馏的暂定标题不锁定，总管 rename_topic 仍可改')
  assert.equal(f.renamedEvents(topic.id).at(-1).payload.title, named.title)

  // Second human message (queued behind the running executor turn) leaves the provisional title alone.
  const second = await f.rpc('send-topic-message', {
    topicId: topic.id, content: '再补一版预算表', executorAgentId: f.assistant.id,
  })
  assert.equal(second.queued, true)
  assert.equal(f.title(topic.id), named.title)
})

test('#76 自动唤醒（含带执行者身份的伪造 meta）、定时、系统消息与等待回复都不参与命名', async t => {
  const f = boot(t)
  const wakeTopic = await f.newTopic()
  await f.rpc('set-topic-executor', { topicId: wakeTopic.id, agentId: f.assistant.id })

  // Kernel-style wake, as wakeManagingTopic sends it.
  await f.engine.orchestrator.sendTopicMessage({
    topicId: wakeTopic.id, content: '[infinite-code 自动唤醒] 任务卡完成，请核验', meta: { automatedWake: true, trigger: 'build_completed', todoId: 'td-x' },
  })
  assert.equal(f.title(wakeTopic.id), '新话题')
  // Wake that tries to look like an executor turn (role/agentId are stripped, automatedWake still wins).
  await f.rpc('send-topic-message', {
    topicId: wakeTopic.id, content: '执行者自发复跑的输出', meta: { automatedWake: true, role: 'executor', agentId: f.assistant.id },
  })
  assert.equal(f.title(wakeTopic.id), '新话题')
  // Schedule wake, waiting-reply and non-user roles.
  await f.engine.orchestrator.sendTopicMessage({ topicId: wakeTopic.id, content: '定时巡检', meta: { trigger: 'schedule', scheduleId: 'sch-1' } })
  await f.engine.orchestrator.sendTopicMessage({ topicId: wakeTopic.id, content: '系统提示文本', role: 'system' })
  await f.engine.orchestrator.sendTopicMessage({ topicId: wakeTopic.id, content: '卡内事件文本', meta: { role: 'executor' } })
  await f.rpc('send-topic-message', { topicId: wakeTopic.id, content: '同意方案 A', replyToWaiting: true })
  assert.equal(f.title(wakeTopic.id), '新话题')
  assert.equal(f.renamedEvents(wakeTopic.id).length, 0)
})

test('#76 用户已命名的话题绝不被覆盖（含手动改成「新话题 N」形态的旧话题）', async t => {
  const f = boot(t)
  const named = await f.newTopic({ title: '我定的名字' })
  assert.equal(named.isUserNamed, true)
  await f.rpc('set-topic-executor', { topicId: named.id, agentId: f.assistant.id })
  await f.rpc('send-topic-message', { topicId: named.id, content: '帮我整理会议纪要', executorAgentId: f.assistant.id })
  assert.equal(f.title(named.id), '我定的名字')

  // A topic the user renamed by hand to a default-looking title stays locked (isUserNamed=true).
  const legacy = await f.newTopic()
  await f.rpc('update-topic', { id: legacy.id, title: '新话题 3' })
  assert.equal(f.engine.db.getTopic(legacy.id).isUserNamed, true)
  await f.rpc('send-topic-message', { topicId: legacy.id, content: '排查登录态超时' })
  assert.equal(f.title(legacy.id), '新话题 3')

  // Same for a chief topic with a custom title.
  const chief = await f.newTopic({ title: '总管专题' })
  await f.rpc('send-topic-message', { topicId: chief.id, content: '优化任务中心性能' })
  assert.equal(f.title(chief.id), '总管专题')
})

test('#76 纯附件或只含附件引用的消息不命名，不会把标题写成空白或 /api/attachments/...', async t => {
  const f = boot(t)
  const att = storeAttachment({
    db: f.engine.db, dataDir: f.dataDir, buffer: Buffer.from('会展排期\n'), originalName: '排期.txt', claimedMime: 'text/plain',
  }).attachment
  assert.match(att.id, /^att-[0-9a-f]{12}$/)

  const onlyFile = await f.newTopic()
  await f.rpc('set-topic-executor', { topicId: onlyFile.id, agentId: f.assistant.id })
  const sent = await f.rpc('send-topic-message', { topicId: onlyFile.id, content: '', attachments: [att.id], executorAgentId: f.assistant.id })
  assert.equal(sent.message.meta.attachments[0].id, att.id)
  assert.equal(f.title(onlyFile.id), '新话题')

  for (const content of [`/api/attachments/${att.id}`, `attachment://${att.id}`, `![排期](/api/attachments/${att.id})`, att.id]) {
    assert.equal(distillProvisionalTitle(content), '', `附件引用不得蒸馏出标题: ${content}`)
    const tp = await f.newTopic()
    await f.rpc('set-topic-executor', { topicId: tp.id, agentId: f.assistant.id })
    await f.rpc('send-topic-message', { topicId: tp.id, content, attachments: [att.id], executorAgentId: f.assistant.id })
    assert.equal(f.title(tp.id), '新话题', `附件引用消息不得命名: ${content}`)
  }

  // Words around an attachment reference still name the topic, without the reference.
  const mixed = await f.newTopic()
  await f.rpc('set-topic-executor', { topicId: mixed.id, agentId: f.assistant.id })
  await f.rpc('send-topic-message', { topicId: mixed.id, content: `/api/attachments/${att.id} 按这份排期出周报`, attachments: [att.id], executorAgentId: f.assistant.id })
  assert.equal(f.title(mixed.id), '按这份排期出周报')
  assert.doesNotMatch(f.title(mixed.id), /att-|attachments/)
})

test('#76 带数字后缀的「新话题 2」同样算默认名并被蒸馏；总管话题命名照旧', async t => {
  assert.equal(isDefaultTopicTitle('新话题 2'), true)
  assert.equal(isDefaultTopicTitle('新话题 2026规划'), false)
  const f = boot(t)
  const numbered = await f.newTopic({ title: '新话题 2' })
  assert.equal(numbered.isUserNamed, false)
  await f.rpc('set-topic-executor', { topicId: numbered.id, agentId: f.assistant.id })
  await f.rpc('send-topic-message', { topicId: numbered.id, content: '请帮我整理 OA 电竞周报', executorAgentId: f.assistant.id })
  assert.equal(f.title(numbered.id), '整理 OA 电竞周报')

  const chief = await f.newTopic({ title: '新话题 5' })
  await f.rpc('send-topic-message', { topicId: chief.id, content: '能不能优化一下北辰台任务中心的性能？' })
  assert.equal(f.title(chief.id), '优化一下北辰台任务中心的性能')
})
