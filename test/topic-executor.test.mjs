// @tier render @area topics
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { ensureTopicWorkspace, topicWorkspace } from '../src/core/project-setup.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { resolveSafeLocalFile } from '../src/local-files.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, tempDir } from './helpers/temp-dir.mjs'

function paths(t) {
  const { root, defer } = tempDir(t, 'ic-executor-')
  return { dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), defer }
}

test('话题目录直接使用完整话题 ID，旧双前缀目录的文件保留在原处', t => {
  const { workspaceDir } = paths(t)
  const legacy = join(workspaceDir, 'adhoc', 'topic-topic-00000000')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, '报告.md'), '旧文件')

  const dir = ensureTopicWorkspace(workspaceDir, 'topic-00000000')
  assert.equal(dir, join(workspaceDir, 'adhoc', 'topic-00000000'))
  assert.ok(existsSync(dir))
  assert.ok(!existsSync(join(dir, '报告.md')))
  assert.equal(readFileSync(join(legacy, '报告.md'), 'utf8'), '旧文件')
})

test('话题目录拒绝路径穿越', t => {
  const { workspaceDir } = paths(t)
  assert.throws(() => topicWorkspace(workspaceDir, '../../etc'), /话题工作区或话题编号无效/)
})

test('新话题始终交给大总管，即使请求带上了前一个话题的 Codex 执行者', t => {
  const opts = paths(t)
  const db = openCoreDb(opts)
  opts.defer(() => db.close())
  const agent = db.saveAgent({ name: 'Codex', harness: 'codex-acp' })
  const first = db.createTopic()
  db.setTopicExecutor(first.id, agent.id)
  const second = db.createTopic({ executorAgentId: agent.id })
  assert.equal(db.getTopic(second.id).executorAgentId, '')
  assert.equal(db.getTopic(first.id).executorAgentId, agent.id)
})

test('旧话题补齐两列，升级幂等且保留两种会话', t => {
  const opts = paths(t)
  const old = openCoreDb(opts)
  const { id } = old.createTopic({ title: '旧话题', sessionId: 'original' })
  old.db.exec('ALTER TABLE topics DROP COLUMN executor_agent_id; ALTER TABLE topics DROP COLUMN executor_sessions_json')
  old.close()
  const upgraded = openCoreDb(opts)
  const cols = upgraded.db.prepare('PRAGMA table_info(topics)').all().filter(c => c.name.startsWith('executor_'))
  assert.deepEqual(cols.map(c => [c.name, c.type, c.notnull, c.dflt_value]), [
    ['executor_agent_id', 'TEXT', 1, "''"], ['executor_sessions_json', 'TEXT', 1, "'{}'"],
  ])
  assert.equal(upgraded.getTopic(id).executorAgentId, '')
  assert.deepEqual(upgraded.getTopic(id).executorSessions, {})
  upgraded.setTopicExecutor(id, 'agent-builder')
  upgraded.startExecutorTurn(id, 'agent-builder', 'separate')
  upgraded.close()
  const reopened = openCoreDb(opts)
  opts.defer(() => reopened.close())
  const topic = reopened.getTopic(id)
  assert.equal(topic.sessionId, 'original')
  assert.equal(topic.executorAgentId, 'agent-builder')
  assert.deepEqual(topic.executorSessions, { 'agent-builder': 'separate' })
})

// The adapter reads the actual cwd in a child process. Session-runtime owns the queue,
// prompt persistence, streaming snapshot, cancellation and terminal events.
function boot(opts) {
  const turns = []
  const listeners = new Set()
  const sessions = new Map()
  const stopped = []
  const log = { info() {}, warn() {}, error() {} }
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession(input) { sessions.set(input.sessionId, input) },
    async prompt(sessionId, prompt) {
      const { cwd, sessionRole } = sessions.get(sessionId)
      const { stdout } = await promisify(execFile)(process.execPath, ['-p', 'process.cwd()'], { cwd })
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: stdout })
      const { promise, resolve } = Promise.withResolvers()
      turns.push({ sessionId, prompt, sessionRole, finish: resolve })
      return promise
    },
    async cancel(sid) { turns.findLast(x => x.sessionId === sid)?.finish() },
  }
  const runtime = createSessionRuntime({
    ...opts, adapter, log, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
  })
  const core = createCoreEngine({
    ...opts, runtime, log, emitEvent: (type, data) => { if (type === 'core.topic.run.stopped') stopped.push(data) },
  })
  const { db, dispatchRpc: rpc } = core
  const topicId = 'testing'
  const topic = () => db.getTopic(topicId)
  const send = (content, extra) => rpc('send-topic-message', { topicId, content, ...extra })
  const select = agentId => rpc('set-topic-executor', { topicId, agentId })
  const turn = async i => { await waitFor(() => turns[i], '等待执行'); return turns[i] }
  const idle = () => waitFor(() => !topic().running, '等待话题收尾')
  const close = async () => { await core.dispose(); runtime.close() }
  return { core, db, rpc, topic, runtime, stopped, select, send, turn, idle, close, topicId }
}

test('话题串行队列按发送时身份投递，自动唤醒与用户决策留在总管，重启后只带回自己的历史', async t => {
  const opts = paths(t)
  let f = boot(opts)
  opts.defer(() => f.close())
  const { db, rpc, select, send, turn, topic, topicId, runtime } = f
  const a = db.saveAgent({ name: '未绑定', harness: 'codex-acp', systemPrompt: '独立角色指令' })
  const b = db.saveAgent({ name: '项目专属', harness: 'antigravity-cli' })
  const project = db.createProject({ name: '测试', ownerAgentId: b.id })
  // Explicit title: the first message would otherwise become the title the Chief sees (#76).
  db.createTopic({ id: topicId, projectId: project.id, autopilot: true, title: '执行者隔离' })
  const dir = join(opts.workspaceDir, 'adhoc', topicId)
  assert.ok(!existsSync(dir))
  await assert.rejects(select(a.name), /不存在/)
  await select(a.id)
  assert.ok(existsSync(dir))
  const first = await send('甲方暗号')
  assert.equal(first.queued, false)
  assert.equal(topic().sessionId, '')
  assert.equal(topic().activeRunId, '')
  assert.equal(first.message.meta.agentName, a.name)
  assert.equal(runtime.getSession(first.sessionId).cwd, dir)
  assert.deepEqual(runtime.getSessionContext(first.sessionId), {
    sessionId: first.sessionId, role: 'executor', agentId: a.id, projectId: '',
  })
  const one = await turn(0)
  assert.match(one.prompt, /独立角色指令/)
  assert.equal(runtime.getSession(first.sessionId).live.text.trim(), dir)
  await select(b.id)
  assert.equal((await send('乙方暗号')).queued, true)
  await send('唤醒总管', { meta: { automatedWake: true, role: 'executor', agentId: a.id } })
  await send('总管决策', { replyToWaiting: true })
  await select('')
  await send('总管暗号')
  await select(a.id)
  assert.equal((await rpc('get-state')).topics[0].executorRun.runId, first.runId)
  one.finish()
  const two = await turn(1)
  assert.equal(two.sessionRole, 'executor')
  assert.equal(runtime.getSessionContext(two.sessionId).agentId, b.id)
  assert.doesNotMatch(two.prompt, /甲方暗号/)
  two.finish()
  for (const [i, content] of ['唤醒总管', '总管决策', '总管暗号'].entries()) {
    const next = await turn(i + 2)
    assert.equal(next.sessionRole, 'chief')
    assert.equal(topic().sessionId, next.sessionId)
    assert.ok(topic().activeRunId)
    assert.ok(next.prompt.includes(content))
    assert.doesNotMatch(next.prompt, /甲方暗号|乙方暗号|独立角色指令/)
    next.finish()
  }
  await f.idle()
  const chief = topic().sessionId
  const history = db.listTopicMessages(topicId).messages
  assert.equal(history.length, 10)
  assert.equal(history[1].meta.role, 'executor')
  assert.equal(history[1].meta.agentName, a.name)
  assert.equal(history[3].meta.agentName, b.name)
  assert.equal(history[5].meta.agentId, undefined)
  assert.equal(db.listTodos().length, 0)
  await f.close()
  f = boot(opts)
  const resumed = await f.send('继续')
  assert.equal(resumed.sessionId, first.sessionId)
  assert.equal(f.topic().sessionId, chief)
  const cold = await f.turn(0)
  assert.match(cold.prompt, /甲方暗号/)
  assert.doesNotMatch(cold.prompt, /乙方暗号|总管暗号|总管决策|唤醒总管/)
  await f.select('')
  await f.send('暂存')
  const stop = await f.rpc('stop-topic-run', { topicId })
  assert.equal(stop.queuePaused, true)
  assert.deepEqual(f.stopped.map(e => e.sessionId), [first.sessionId])
  await f.rpc('resume-topic-queue', { topicId })
  const last = await f.turn(1)
  assert.equal(last.sessionId, chief)
  assert.match(last.prompt, /总管暗号/)
  assert.doesNotMatch(last.prompt, /甲方暗号|乙方暗号/)
  last.finish()
  await f.idle()
})

test('话题产物按目录隔离，限制跨会话写入，删除话题保留文件', async t => {
  const opts = paths(t)
  const f = boot(opts)
  opts.defer(f.close)
  const { db, topicId, core, rpc } = f
  db.createTopic({ id: topicId })
  db.createTopic({ id: 'other' })
  await f.select('agent-builder')
  const { sessionId } = await f.send('生成文件')
  const identity = { sessionId }
  const call = (name, input) => core.tools.get(name).execute(input, { identity })
  const input = { title: '知识库成果', content: '[报告](./报告.md)' }
  const result = await call('save_document', input)
  assert.ok(result.ok, result.error)
  assert.equal(result.data.topicId, topicId)
  assert.equal(result.data.projectId, '')
  assert.equal((await call('save_document', { ...input, topic_id: 'other' })).ok, false)
  assert.equal((await call('create_todo', { title: '拒绝建卡' })).ok, false)
  const other = db.saveDocument({ ...input, topicId: 'other', kind: 'artifact' })
  assert.equal((await call('save_document', { ...input, document_id: other.id })).ok, false)
  db.saveDocument({ ...input, topicId, kind: 'note' })
  const base = f.runtime.getSession(sessionId).cwd
  mkdirSync(join(base, 'nested'))
  writeFileSync(join(opts.workspaceDir, '报告.md'), '根目录')
  writeFileSync(join(base, '报告.md'), '话题目录')
  writeFileSync(join(base, '.env'), '不可见')
  writeFileSync(join(base, 'nested', '数据.xlsx'), '下载')
  symlinkSync(join(opts.workspaceDir, '报告.md'), join(base, 'nested', '错误.md'))
  const { groups } = await rpc('list-artifacts')
  assert.equal(groups.length, 2)
  const group = groups.find(g => g.topicId === topicId)
  assert.deepEqual(group.files.map(x => x.path).sort(), ['nested/数据.xlsx', '报告.md'])
  assert.deepEqual(group.documents.map(d => [d.id, d.kind, d.baseDir]), [[result.data.id, 'artifact', base]])
  const file = resolveSafeLocalFile({ ...opts, base, rawPath: '报告.md' })
  try { assert.equal(readFileSync(file.fd, 'utf8'), '话题目录') } finally { closeSync(file.fd) }
  for (const rawPath of ['错误.md', '../../../报告.md']) {
    assert.throws(() => resolveSafeLocalFile({ ...opts, base: join(base, 'nested'), rawPath }), { status: 403 })
  }
  const running = await f.turn(0)
  running.finish()
  await f.idle()
  await rpc('delete-topic', { topicId })
  assert.equal(readFileSync(join(base, '报告.md'), 'utf8'), '话题目录')
})

const binary = findChromium()
renderTest('执行者按话题保存，新话题默认大总管，产物中心按话题预览同名文件并仅下载二进制', {
  skip: !binary && '未找到 Chromium 或 Chrome',
}, async signal => {
  const root = realpathSync(makeTempRoot('ic-topic-files-'))
  const workspaceDir = join(root, 'ws')
  const [port, mcpPort, debugPort] = await freePorts(3)
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const db = openCoreDb({ dataDir: join(root, 'data'), workspaceDir })
    db.updateSettings({ onboardingCompleted: true })
    const { id: topicId } = db.createTopic({ title: '话题目录' })
    const agent = db.saveAgent({ name: 'Codex', harness: 'codex-acp' })
    db.saveDocument({ kind: 'artifact', topicId, title: '已存文档', content: '[预览](./报告.md)' })
    db.close()
    kernel = startKernel({ repo: fileURLToPath(new URL('../', import.meta.url)), root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, '内核')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const until = expr => waitFor(() => page.evaluate(expr), expr)
    const click = async selector => {
      const el = 'document.querySelector(' + JSON.stringify(selector) + ')'
      await until('!!' + el)
      await page.evaluate(el + '.click()')
    }
    await page.send('Page.navigate', { url: kernel.base })
    const sel = 'document.querySelector("[data-testid=topic-executor]")'
    const checkPicker = async (id, name, chiefName = '大总管') => {
      const picker = await page.evaluate(`(() => {
        const s = ${sel}
        return [s.value, s.parentElement.querySelector('.ic-badge-ellipsis').innerText, s.options[0].text]
      })()`)
      assert.deepEqual(picker, [id, name, chiefName])
    }
    await until(sel + '?.options.length >= 5')
    assert.equal(await page.evaluate(sel + '.options[0].value'), '')
    await checkPicker('', '大总管')
    await page.evaluate(`(() => { const s = ${sel}; s.value = "${agent.id}"; s.dispatchEvent(new Event("change", { bubbles: true })) })()`)
    await until(`${sel}.value === "${agent.id}" && !${sel}.disabled`)
    const dir = join(workspaceDir, 'adhoc', topicId)
    writeFileSync(join(workspaceDir, '报告.md'), '根目录')
    writeFileSync(join(dir, '报告.md'), '话题内文件')
    writeFileSync(join(dir, '数据.xlsx'), 'Office')
    writeFileSync(join(dir, '附件.bin'), 'binary')
    await page.send('Page.reload')
    await until(`${sel}?.value === "${agent.id}"`)
    await checkPicker(agent.id, agent.name)
    await click('[data-testid=sidebar-new-btn]')
    await click('[data-testid=new-menu-topic]')
    await until(`!!document.querySelector('.ic-topic-row.active:not([data-testid="topic-row-${topicId}"])')`)
    await checkPicker('', '大总管')
    const { result } = await rpc(kernel.base, 'get-state', {})
    const next = result.topics.find(t => t.id !== topicId)
    assert.equal(next.executorAgentId, '')
    await click(`[data-testid="topic-row-${topicId}"]`)
    await until(`${sel}.value === "${agent.id}"`)
    await checkPicker(agent.id, agent.name)
    await rpc(kernel.base, 'save-agent', { id: next.chiefAgentId, name: '星河总管' })
    await page.send('Page.navigate', { url: kernel.base + '/?topic=' + next.id })
    await until(sel + '?.options.length >= 5 && ' + sel + '.value === ""')
    await checkPicker('', '星河总管', '星河总管')
    await click('.ic-sb-row[aria-label="知识库"]')
    await click('[data-testid=kb-artifacts]')
    await until('document.querySelectorAll(".ic-artifact-row").length === 4')
    assert.equal(await page.evaluate('document.querySelectorAll(".ic-artifact-section").length'), 1)
    for (const [name, body] of [['数据.xlsx', 'Office'], ['附件.bin', 'binary'], ['报告.md', '话题内文件'], ['已存文档', '[预览](./报告.md)']]) {
      const row = `[...document.querySelectorAll('.ic-artifact-row')].find(el => el.innerText.includes('${name}'))`
      const url = await page.evaluate(row + '.querySelector("a").href')
      const download = await fetchBounded(url)
      assert.match(download.headers.get('content-disposition'), /attachment/)
      assert.equal(await download.text(), body)
      await page.evaluate(row + '.querySelector("button").click()')
      if (name === '已存文档') await click('[data-testid=md-file-link]')
      if (body === 'Office' || body === 'binary') {
        await until('document.querySelector("[data-testid=file-preview-drawer]")?.innerText.includes("不支持内置预览")')
        const meta = await (await fetchBounded(url + '&meta=1')).json()
        assert.equal(meta.kind, 'binary')
        assert.equal(meta.text, undefined)
      } else {
        await until('document.querySelector("[data-testid=file-preview-markdown]")?.innerText.trim() === "话题内文件"')
      }
      await click('[data-testid=btn-file-preview-close]')
    }
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
