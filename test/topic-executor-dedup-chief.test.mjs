// @tier render @area topics
// Topic executor picker: the chief is offered exactly once, as the leading value="" option (orchestration mode).
// Frontend: [data-testid=topic-executor] no longer lists the agent with role === 'chief' / the topic or global chiefAgentId again;
// other roles (builder / reviewer / custom / user-created) are listed as before. A stale executorAgentId that points at the
// chief renders a disabled placeholder (so React does not fake-select the first option), and picking the first option
// really switches back to ''.
// Backend: set-topic-executor / send-topic-message naming the chief (role === 'chief', or the topic / global chiefAgentId)
// → 400 AGENT_DISPATCH_FORBIDDEN (checked before 409 executor-changed); '' (back to the chief) is always accepted;
// ordinary executors are unchanged.
import assert from 'node:assert/strict'
import { realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc as httpRpc, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, tempDir } from './helpers/temp-dir.mjs'

const CHIEF_HINT = /总管为默认编排模式，不能作为独立执行 Agent；切回总管请留空/

function boot(t) {
  const { root, defer } = tempDir(t, 'ic-exec-dedup-')
  const opts = { dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') }
  const turns = []
  const listeners = new Set()
  const sessions = new Map()
  const log = { info() {}, warn() {}, error() {} }
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession(input) { sessions.set(input.sessionId, input) },
    async prompt(sessionId, prompt) {
      const { sessionRole } = sessions.get(sessionId)
      const { promise, resolve } = Promise.withResolvers()
      turns.push({ sessionId, prompt, sessionRole, finish: resolve })
      return promise
    },
    async cancel(sid) { turns.findLast(x => x.sessionId === sid)?.finish() },
  }
  const runtime = createSessionRuntime({ ...opts, adapter, log, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
  const core = createCoreEngine({ ...opts, runtime, log, emitEvent() {} })
  defer(async () => { await core.dispose(); runtime.close() })
  const { db, dispatchRpc: rpc } = core
  const topicId = 'dedup-chief'
  db.createTopic({ id: topicId, title: '执行者去重' })
  const topic = () => db.getTopic(topicId)
  const select = agentId => rpc('set-topic-executor', { topicId, agentId })
  const send = (content, extra) => rpc('send-topic-message', { topicId, content, ...extra })
  const turn = async i => { await waitFor(() => turns[i], 10_000, '等待执行'); return turns[i] }
  const idle = () => waitFor(() => !topic().running, 10_000, '等待话题收尾')
  return { db, rpc, topic, topicId, select, send, turn, idle, opts }
}

const forbidden = { status: 400, code: 'AGENT_DISPATCH_FORBIDDEN', message: CHIEF_HINT }

test('后端：set-topic-executor 拒绝把内置大总管（role=chief）设为执行 Agent，传空串切回总管始终放行', async t => {
  const { db, topic, select } = boot(t)
  const chief = db.listAgents().find(a => a.role === 'chief')
  assert.ok(chief, '新库应有内置总管')
  await assert.rejects(select(chief.id), forbidden)
  assert.equal(topic().executorAgentId, '')
  const res = await select('')
  assert.equal(res.topic.executorAgentId, '')
})

test('后端：话题 / 全局 chiefAgentId 指向的 Agent（即使 role 不是 chief）也不能作为执行 Agent', async t => {
  const { db, topicId, select, topic } = boot(t)
  const lead = db.saveAgent({ name: '自定义总管', harness: 'hermes-acp', role: 'custom' })
  db.updateTopic(topicId, { chiefAgentId: lead.id })
  await assert.rejects(select(lead.id), forbidden)
  const globalLead = db.saveAgent({ name: '全局总管', harness: 'hermes-acp', role: 'custom' })
  db.updateSettings({ chiefAgentId: globalLead.id })
  await assert.rejects(select(globalLead.id), forbidden)
  assert.equal(topic().executorAgentId, '')
})

test('后端：普通执行者（builder / reviewer / custom / 自建）照常切换并直接对话', async t => {
  const { db, select, send, turn, idle, topic } = boot(t)
  const codex = db.saveAgent({ name: 'Codex', harness: 'codex-acp' })
  for (const id of ['agent-builder', 'agent-reviewer', 'agent-assistant', codex.id]) {
    const res = await select(id)
    assert.equal(res.topic.executorAgentId, id)
  }
  const sent = await send('你好', { executorAgentId: codex.id })
  assert.equal(sent.message.meta.role, 'executor')
  assert.equal(sent.message.meta.agentId, codex.id)
  const one = await turn(0)
  assert.equal(one.sessionRole, 'executor')
  one.finish()
  await idle()
  assert.equal(topic().executorAgentId, codex.id)
})

test('后端：send-topic-message 显式指定总管为执行者被 400 拒绝（先于 409）；历史脏值指向总管时拒绝发送，切回空串后恢复总管模式', async t => {
  const { db, topicId, select, send, turn, idle, topic } = boot(t)
  const chief = db.listAgents().find(a => a.role === 'chief')
  // 当前话题 executorAgentId=''，显式传 chief.id 应先命中 400 而非 409。
  await assert.rejects(send('指定总管', { executorAgentId: chief.id }), forbidden)
  // 普通执行者不一致仍返回 409。
  await assert.rejects(send('普通冲突', { executorAgentId: 'agent-builder' }), { status: 409, message: /执行对象已变化/ })
  // 当前话题 executorAgentId='agent-builder'，显式传 chief.id 同样先命中 400 而非 409。
  await select('agent-builder')
  await assert.rejects(send('切换冲突但指向总管', { executorAgentId: chief.id }), forbidden)
  // 模拟旧版本已落库的脏数据：直接写库绕过 RPC 护栏。
  db.setTopicExecutor(topicId, chief.id)
  await assert.rejects(send('脏值发送'), forbidden)
  await assert.rejects(send('脏值发送', { executorAgentId: chief.id }), forbidden)
  assert.equal(db.listTopicMessages(topicId).messages.length, 0, '被拒的消息不落库')
  const back = await select('')
  assert.equal(back.topic.executorAgentId, '')
  const sent = await send('回到总管')
  assert.equal(sent.message.meta?.role, undefined)
  const one = await turn(0)
  assert.equal(one.sessionRole, 'chief')
  assert.equal(topic().sessionId, one.sessionId)
  one.finish()
  await idle()
})

const binary = findChromium()
renderTest('真实渲染：执行 Agent 下拉只有首位一个大总管，历史脏值显示禁用占位并可一键切回大总管', {
  skip: !binary && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async signal => {
  const root = realpathSync(makeTempRoot('ic-exec-dedup-render-'))
  const workspaceDir = join(root, 'ws')
  const [port, mcpPort, debugPort] = await freePorts(3)
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const db = openCoreDb({ dataDir: join(root, 'data'), workspaceDir })
    db.updateSettings({ onboardingCompleted: true })
    const chief = db.listAgents().find(a => a.role === 'chief')
    const codex = db.saveAgent({ name: 'Codex', harness: 'codex-acp' })
    const { id: dirtyId } = db.createTopic({ title: '历史脏值话题' })
    db.setTopicExecutor(dirtyId, chief.id)
    const { id: cleanId } = db.createTopic({ title: '干净话题' })
    db.close()
    kernel = startKernel({ repo: fileURLToPath(new URL('../', import.meta.url)), root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, undefined, '内核')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const until = expr => waitFor(() => page.evaluate(expr), undefined, expr)
    const click = async selector => {
      const el = 'document.querySelector(' + JSON.stringify(selector) + ')'
      await until('!!' + el)
      await page.evaluate(el + '.click()')
    }
    const sel = 'document.querySelector("[data-testid=topic-executor]")'
    const picker = () => page.evaluate(`(() => {
      const s = ${sel}
      return { value: s.value, index: s.selectedIndex, disabled: s.disabled,
        options: [...s.options].map(o => ({ value: o.value, text: o.text, disabled: o.disabled, selected: o.selected })) }
    })()`)
    await page.send('Page.navigate', { url: `${kernel.base}/?welcome=0` })

    // 干净话题：首位 value="" 大总管，下方不再有总管本体；其余角色与自建 Agent 都在（上游 options.length >= 5 仍成立）。
    await click(`[data-testid="topic-row-${cleanId}"]`)
    await until(sel + '?.options.length >= 5 && ' + sel + '.value === ""')
    let p = await picker()
    assert.equal(p.options[0].value, '')
    assert.equal(p.options[0].text, '大总管')
    assert.equal(p.options.filter(o => o.value === chief.id).length, 0, '选项里不应再有总管本体')
    assert.equal(p.options.filter(o => /总管/.test(o.text)).length, 1, '只应出现 1 个大总管')
    for (const id of ['agent-builder', 'agent-reviewer', 'agent-assistant', codex.id]) {
      assert.ok(p.options.some(o => o.value === id && !o.disabled), `应保留执行者 ${id}`)
    }
    assert.equal(p.options.length, 5)

    // HTTP 层护栏：把总管设为执行者或发送时显式指定总管 → 400 AGENT_DISPATCH_FORBIDDEN。
    const res = await fetchBounded(`${kernel.base}/api/rpc/set-topic-executor`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: kernel.base },
      body: JSON.stringify({ input: { topicId: cleanId, agentId: chief.id } }),
    })
    assert.equal(res.status, 400)
    assert.match(await res.text(), /AGENT_DISPATCH_FORBIDDEN|总管为默认编排模式/)
    const sendRes = await fetchBounded(`${kernel.base}/api/rpc/send-topic-message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: kernel.base },
      body: JSON.stringify({ input: { topicId: cleanId, content: '显式总管测试', executorAgentId: chief.id } }),
    })
    assert.equal(sendRes.status, 400)
    assert.match(await sendRes.text(), /AGENT_DISPATCH_FORBIDDEN|总管为默认编排模式/)

    // 历史脏值话题：选中的是禁用占位（value=chiefId），不是被 React 假选中的首项。
    await click(`[data-testid="topic-row-${dirtyId}"]`)
    await until(`${sel}?.value === ${JSON.stringify(chief.id)}`)
    p = await picker()
    const placeholder = p.options[p.index]
    assert.equal(placeholder.value, chief.id)
    assert.equal(placeholder.disabled, true)
    assert.match(placeholder.text, /总管不能作为执行 Agent/)
    assert.equal(p.options[0].selected, false, '首项不能被假选中')
    assert.equal(p.options.filter(o => o.value === chief.id).length, 1, '脏值只以占位出现一次')
    assert.equal(p.options.filter(o => o.value === chief.id && !o.disabled).length, 0)

    // 选首项「大总管」→ 真正触发 onChange('') 并落库。
    await page.evaluate(`(() => { const s = ${sel}; s.value = ""; s.dispatchEvent(new Event("change", { bubbles: true })) })()`)
    await waitFor(async () => {
      const r = await fetchBounded(`${kernel.base}/api/rpc/get-state`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: kernel.base }, body: JSON.stringify({ input: {} }),
      })
      const { result } = await r.json()
      return result.topics.find(x => x.id === dirtyId)?.executorAgentId === ''
    }, undefined, '脏值切回总管')
    await until(`${sel}.value === "" && !${sel}.disabled`)
    p = await picker()
    assert.equal(p.options.filter(o => o.value === chief.id).length, 0, '切回后占位消失')
    assert.equal(p.options[0].selected, true)

    // 全局 settings.chiefAgentId 指向自定义非 chief 角色 Agent 时，前端下拉同样过滤该 Agent（与后端口径一致）。
    const { result: savedLead } = await httpRpc(kernel.base, 'save-agent', { name: '全局领航', harness: 'hermes-acp', role: 'custom' })
    const { result: savedExtra } = await httpRpc(kernel.base, 'save-agent', { name: '普通协作者', harness: 'codex-acp', role: 'custom' })
    const globalLead = savedLead.agent
    const extraAgent = savedExtra.agent
    await httpRpc(kernel.base, 'save-settings', { chiefAgentId: globalLead.id })
    await page.send('Page.navigate', { url: `${kernel.base}/?welcome=0&topic=${cleanId}` })
    await until(`[...(${sel}?.options || [])].some(o => o.value === ${JSON.stringify(extraAgent.id)})`)
    p = await picker()
    assert.equal(p.options.filter(o => o.value === globalLead.id).length, 0, '全局 chiefAgentId 指向的自定义 Agent 不应出现在执行下拉中')
    assert.equal(p.options.filter(o => o.value === extraAgent.id && !o.disabled).length, 1, '同期新增的普通执行者应正常列出')
    assert.equal(p.options.length, 6)
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
