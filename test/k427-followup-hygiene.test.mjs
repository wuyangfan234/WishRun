// @tier integration @area todos knowledge
// #427 A rework that goes to the session which already holds the full hygiene rules carries the redlines only. Every
// other prompt (first turns, reviews, new, restored or doubtful sessions, queued reworks) keeps the full rules.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import {
  COMPACT_FOLLOWUP_HYGIENE_ENV as SWITCH, buildFollowUpPrompt, buildResourceHygieneReminder, buildResourceHygieneRules,
  buildReviewPrompt, buildWorkerPrompt, compactFollowUpHygieneEnabled, createCoreEngine, followUpSessionContext,
} from '../src/core/index.mjs'
import { AUTO_FRESH_KIND } from '../src/core/context-overflow.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const todo = { id: 'td-hygiene', number: 427, title: '提示词瘦身', kind: 'code', worktreePath: '/srv/wt', branchName: 'b' }
const repo = { id: 'proj-demo', name: 'demo', mode: 'repo', repoPath: '/srv/repo', testCommand: 'npm test', requireUiConfirm: true }
const folder = { id: 'proj-ws', name: 'ws', mode: 'workspace', repoPath: '/srv/plain' }
const CHECKLIST_KINDS = ['code', 'feature', 'bug', 'ops', 'deploy', 'research']

const ambient = process.env[SWITCH]
beforeEach(() => { delete process.env[SWITCH] })
afterEach(() => { if (ambient === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = ambient })

test('#427 首轮、方案轮和审查提示词仍带各自的完整纪律，不出现精简摘要', () => {
  for (const project of [repo, folder]) {
    const workspace = project === folder
    for (const kind of [...CHECKLIST_KINDS, 'question', 'content']) {
      const card = { ...todo, kind }
      assert.ok(buildWorkerPrompt({ todo: card, project }).includes(buildResourceHygieneRules({ todo: card, workspace })), kind)
      assert.ok(buildWorkerPrompt({ todo: card, project, withPlan: true }).includes(buildResourceHygieneRules({ todo: card, workspace, withPlan: true })), kind)
      const review = buildReviewPrompt({ todo: card, project, headSha: 'abc' })
      assert.ok(review.includes(buildResourceHygieneRules({ todo: card, workspace, role: 'review' })), kind)
      assert.doesNotMatch(review + buildWorkerPrompt({ todo: card, project }), /资源卫生红线/)
    }
  }
})

test('#427 返工提示词默认发完整纪律；continued 只替换这一段，其余一字不变', () => {
  const input = {
    note: '第 2 步漏了边界', baseDrift: { notice: '基准分支已前进 3 个提交' },
    testGate: { executed: true, exitCode: 1, summary: '2 项失败', failures: ['a.test.mjs › 甲', 'b.test.mjs › 乙'] },
    review: { verdict: 'CHANGES_REQUESTED', summary: '缺少回归用例' },
  }
  for (const project of [repo, folder]) {
    for (const kind of CHECKLIST_KINDS) {
      const scope = { todo: { ...todo, kind }, workspace: project === folder }
      const rules = buildResourceHygieneRules(scope)
      const reminder = buildResourceHygieneReminder(scope)
      const build = extra => buildFollowUpPrompt({ todo: scope.todo, project, ...input, ...extra })
      assert.ok(build().includes(rules))
      // An unknown value is not a promise either.
      for (const sessionContext of [undefined, 'fresh', '', 'CONTINUED', true]) assert.equal(build({ sessionContext }), build())
      assert.equal(build({ sessionContext: 'continued' }), build().replace(rules, () => reminder))
      assert.ok(build({ sessionContext: 'continued' }).includes('第 2 步漏了边界'))
    }
  }
})

test('#427 精简摘要保留全部红线，不超过完整纪律的四分之一；问答和内容卡沿用原有的一条', () => {
  for (const workspace of [false, true]) {
    for (const kind of CHECKLIST_KINDS) {
      const scope = { todo: { ...todo, kind }, workspace }
      const text = buildResourceHygieneReminder(scope)
      assert.match(text, /^- 资源卫生红线（完整纪律已在本会话此前的提示词中给出，仍然有效）/)
      assert.match(text, /临时目录必须带本卡前缀 `ic-k427-\*` 并在退出时自删，禁止裸用 `mktemp -d`/)
      assert.match(text, /收尾停掉本卡启动的测试、服务和浏览器进程/)
      assert.match(text, /只清理已核实 PID 和归属的目标，严禁用 `pkill`、`killall` 按进程名批量清理/)
      assert.match(text, /误伤常驻内核、其他卡和用户的浏览器与应用。归属拿不准就不删/)
      assert.match(text, /大任务或真渲染前先看内存和并发负载，吃紧时先等待或降低并发/)
      assert.equal(text.includes('工作树'), !workspace && ['code', 'feature', 'bug'].includes(kind))
      assert.equal(text.split('\n').length, 1)
      assert.ok(text.length >= 200 && text.length <= 350, `${text.length}`)
      assert.ok(text.length <= buildResourceHygieneRules(scope).length * 0.25)
    }
    for (const kind of ['question', 'content']) {
      const scope = { todo: { ...todo, kind }, workspace }
      assert.equal(buildResourceHygieneReminder(scope), buildResourceHygieneRules(scope))
    }
  }
  assert.match(buildResourceHygieneReminder(), /`ic-k<N>-\*`/)
})

test('#427 回滚开关关闭后，continued 也发完整纪律', () => {
  const build = sessionContext => buildFollowUpPrompt({ todo, project: repo, note: '补测', sessionContext })
  for (const value of ['0', 'off', 'false', ' NO ']) {
    process.env[SWITCH] = value
    assert.equal(build('continued'), build('fresh'), value)
  }
  for (const value of ['', '1', 'on']) {
    assert.equal(compactFollowUpHygieneEnabled({ [SWITCH]: value }), true)
    process.env[SWITCH] = value
    assert.ok(build('continued').length < build('fresh').length)
  }
})

test('#427 只有证据齐全才算延续会话：缺一项或引文出自回复都按新会话处理', () => {
  const card = { ...todo, sessionId: 's' }
  const text = `任务正文\n${buildResourceHygieneRules({ todo })}`
  const context = ({ row = { role: 'user', content: text }, status = 'completed', live = true, ...input } = {}) => followUpSessionContext({
    todo: card, project: repo, direct: true, adapter: { hasSession() {} },
    runtime: {
      hasLiveSession: id => live && id === 's', getLatestRunForSession: () => ({ status }),
      messages: (id, page) => { assert.deepEqual(page, { limit: 1, offset: 1, tail: true }); return { messages: row ? [row] : [] } },
    },
    ...input,
  })
  assert.equal(context(), 'continued')
  assert.equal(context({ row: { role: 'user', content: buildResourceHygieneReminder({ todo }) } }), 'continued')
  for (const input of [
    { direct: false }, { direct: undefined }, { adapter: null }, { adapter: {} }, { runtime: null }, { runtime: {} }, { todo }, { live: false },
    { status: 'failed' }, { status: 'stopped' }, { status: 'running' }, { status: 'queued' }, { project: folder },
    { row: null }, { row: { role: 'assistant', content: text } }, { row: { role: 'user', content: '请继续' } },
    { row: { role: 'user', content: text.replaceAll('ic-k427-', 'ic-k42-') } }, // another card
  ]) assert.equal(context(input), 'fresh', JSON.stringify(input))
  assert.equal(followUpSessionContext(), 'fresh')
})

// A real kernel, session runtime and git repository. The engine is fake: it knows which sessions it has open, and every
// turn is held in `turns` until the test ends it.
async function boot(t, { keepsSessions = true } = {}) {
  const { root, defer } = tempDir(t, 'ic-k427-')
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath)
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 't')
  git('config', 'user.email', 't@example.com')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n')
  git('add', '.')
  git('commit', '-q', '-m', 'base')
  writeFileSync(join(root, 'errors.log'), '')
  const turns = []
  const open = new Set()
  const listeners = new Set()
  let core = null
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { open.add(sessionId); return { sessionId } },
    ...(keepsSessions ? { hasSession: id => open.has(id) } : {}),
    prompt: (sessionId, text) => new Promise((resolve, reject) => {
      turns.push({
        sessionId, text, fail: message => reject(new Error(message)),
        finish(stopReason = 'end_turn') {
          for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: '改动已完成并自测通过' })
          resolve({ stopReason })
        },
      })
    }),
    async cancel(sessionId) { turns.findLast(turn => turn.sessionId === sessionId)?.finish('cancelled'); return { ok: true } },
    async close() {},
  }
  const adapters = new Map([['codex', adapter]]) // the engine of the built-in builder
  const runtime = createSessionRuntime({
    dataDir: join(root, 'data'), log: quiet, adapters,
    emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters, defaultHarness: 'codex-acp', log: quiet,
    startupRecovery: false, drainOnStartup: false, hermesErrorLogPath: join(root, 'errors.log'),
  })
  defer(() => {
    for (const turn of turns) turn.finish()
    core.dispose()
    runtime.close()
  })
  const { db, orchestrator: o } = core
  db.updateSettings({ maxConcurrentBuilds: 4 })
  const { project } = await core.dispatchRpc('add-project', { name: 'demo', repoPath, defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  const scope = id => ({ todo: db.getTodo(id) })
  const turn = async n => { await waitUntil(() => turns.length === n, { label: `第 ${n} 轮未送达` }); return turns[n - 1] }
  const settled = (id, phase) => waitUntil(() => db.getTodo(id).phase === phase, { label: `未进入 ${phase}` })
  const k = {
    core, db, o, runtime, turns, engineLost: id => open.delete(db.getTodo(id).sessionId), turn, settled,
    card: async title => (await o.createTodo({ projectId: project.id, title, kind: 'code', spec: title })).todo.id,
    done: async (id, n) => { (await turn(n)).finish(); await settled(id, 'review') },
    rework: (id, note = '按意见修改') => o.requestChanges({ todoId: id, note }),
    // Which of the two texts a prompt carries.
    hygiene: (id, text) => [
      text.includes(buildResourceHygieneRules(scope(id))) && 'full',
      text.includes(buildResourceHygieneReminder(scope(id))) && 'reminder',
    ].filter(Boolean).join('+'),
  }
  // A card whose first turn is delivered: its session has the full rules.
  k.built = async title => {
    const id = await k.card(title)
    const n = turns.length + 1
    await o.startBuild({ todoId: id })
    assert.equal(k.hygiene(id, (await turn(n)).text), 'full')
    await k.done(id, n)
    return id
  }
  return k
}

test('#427 同一会话连续返工只带精简摘要；中间插过普通指令时恢复全文，之后再精简', async t => {
  const k = await boot(t)
  const id = await k.built('连续返工')
  const { sessionId } = k.db.getTodo(id)
  for (const n of [2, 3]) {
    await k.rework(id, `第 ${n} 轮意见`)
    const { text, sessionId: target } = await k.turn(n)
    assert.equal(target, sessionId)
    assert.equal(k.hygiene(id, text), 'reminder')
    assert.ok(text.includes(`第 ${n} 轮意见`))
    await k.done(id, n)
  }
  // The engine may have replaced the session under that instruction, and nothing in the core would show it.
  await k.o.messageTodo({ todoId: id, note: '顺便看下日志' })
  assert.equal(k.hygiene(id, (await k.turn(4)).text), '')
  await k.done(id, 4)
  await k.rework(id)
  assert.equal(k.hygiene(id, (await k.turn(5)).text), 'full')
  await k.done(id, 5)
  await k.rework(id)
  assert.equal(k.hygiene(id, (await k.turn(6)).text), 'reminder')
  assert.equal(k.db.getTodo(id).sessionId, sessionId)
})

test('#427 开关关闭时，同会话返工也发全文', async t => {
  const k = await boot(t)
  const id = await k.built('回滚')
  process.env[SWITCH] = '0'
  await k.rework(id)
  assert.equal(k.hygiene(id, (await k.turn(2)).text), 'full')
})

test('#427 引擎已关闭该会话、上一轮未正常完成、换新会话时都发全文', async t => {
  const k = await boot(t)
  const closed = await k.built('会话已关闭')
  k.engineLost(closed)
  await k.rework(closed)
  assert.equal(k.hygiene(closed, (await k.turn(2)).text), 'full')
  await k.done(closed, 2)

  const running = await k.built('打断后返工')
  await k.rework(running)
  assert.equal(k.hygiene(running, (await k.turn(4)).text), 'reminder')
  await k.rework(running, '改方向') // stops the turn that is running
  assert.equal(k.hygiene(running, (await k.turn(5)).text), 'full')
  await k.done(running, 5)

  // The card cannot go on in its session: it was deleted, or its builder may no longer write.
  const readOnly = [{ id: 'cfg-ro', harness: 'codex-acp', sandbox: 'read-only' }]
  let n = 5
  for (const leave of [
    id => k.runtime.remove(k.db.getTodo(id).sessionId),
    () => k.db.saveAgent({ ...k.db.getAgent('agent-builder'), modelConfigs: readOnly }),
  ]) {
    const gone = await k.built('换新会话')
    const before = k.db.getTodo(gone).sessionId
    leave(gone)
    await k.rework(gone, '在新会话里改')
    const { text, sessionId } = await k.turn(n += 2)
    assert.notEqual(sessionId, before)
    // The task comes with the full rules, and the rework does not count on it.
    assert.equal(k.hygiene(gone, text), 'full')
    assert.equal(k.hygiene(gone, text.slice(text.indexOf('## WishRun 续跑指令'))), 'full')
    await k.done(gone, n)
  }
})

test('#427 #415 返工时上下文超限：重跑自动换的新会话先收到全文，在新会话里返工才精简', async t => {
  const k = await boot(t)
  const id = await k.built('超限')
  const before = k.db.getTodo(id).sessionId
  await k.rework(id)
  const overflowing = await k.turn(2)
  assert.equal(k.hygiene(id, overflowing.text), 'reminder')
  overflowing.fail('prompt is too long: 214000 tokens > 200000 maximum')
  await k.settled(id, 'failed')

  await k.o.startBuild({ todoId: id })
  const fresh = await k.turn(3)
  assert.notEqual(fresh.sessionId, before)
  assert.equal(k.db.getTodo(id).timeline.filter(e => e.kind === AUTO_FRESH_KIND).length, 1)
  assert.equal(k.hygiene(id, fresh.text), 'full')
  await k.done(id, 3)
  await k.rework(id)
  const next = await k.turn(4)
  assert.equal(next.sessionId, fresh.sessionId)
  assert.equal(k.hygiene(id, next.text), 'reminder')
})

test('#427 排队的返工发全文：送达时引擎可能已经重启', async t => {
  const k = await boot(t)
  const id = await k.built('排队')
  k.db.updateSettings({ maxConcurrentBuilds: 1 })
  const other = await k.card('占位')
  await k.o.startBuild({ todoId: other })
  await k.turn(2)
  assert.equal((await k.rework(id)).queued, true)
  await k.done(other, 2)
  assert.equal(k.hygiene(id, (await k.turn(3)).text), 'full')
})

test('#427 每轮新开进程、只带摘要的引擎不算延续会话', async t => {
  const k = await boot(t, { keepsSessions: false })
  const id = await k.built('无会话恢复')
  await k.rework(id)
  assert.equal(k.hygiene(id, (await k.turn(2)).text), 'full')
})

test('#427 任务类型改变后，会话里的纪律不再对应，返工发全文', async t => {
  const k = await boot(t)
  const id = await k.built('改类型')
  await k.rework(id)
  await k.done(id, 2)
  k.db.updateTodo(id, { kind: 'research' })
  await k.rework(id)
  assert.equal(k.hygiene(id, (await k.turn(3)).text), 'full')
})

test('#427 注入诊断给出完整纪律与精简摘要的字数，固定计数防止膨胀', async t => {
  const k = await boot(t)
  const id = await k.built('诊断')
  k.db.updateTodo(id, { reviewSessionId: 'review' })
  const diagnose = async (sessionId, view) => (await k.core.dispatchRpc('get-injection-diagnostics', {}, view || { identity: { sessionId } })).resourceHygiene
  const size = text => ({ chars: text.length, utf8Bytes: Buffer.byteLength(text) })
  const card = k.db.getTodo(id)
  assert.equal(card.number, 1)
  const whole = {
    candidates: 1, selected: 1, omitted: 0, truncated: 0, truncations: {},
    overhead: { chars: 0, utf8Bytes: 0 }, budget: { maxChars: null, maxItems: null }, stopReason: 'all_selected',
  }
  const worker = await diagnose(card.sessionId)
  assert.deepEqual(worker, {
    ...whole, ...size(buildResourceHygieneRules({ todo: card })),
    reminder: size(buildResourceHygieneReminder({ todo: card })), compactFollowUp: true,
  })
  // Changing the wording on purpose means changing these numbers on purpose.
  assert.deepEqual([worker.chars, worker.utf8Bytes, worker.reminder.chars, worker.reminder.utf8Bytes], [1196, 2548, 243, 633])
  assert.deepEqual(await diagnose('review'), { ...whole, ...size(buildResourceHygieneRules({ todo: card, role: 'review' })) })

  process.env[SWITCH] = '0'
  assert.equal((await diagnose(card.sessionId)).compactFollowUp, false)
  const topic = k.db.createTopic({ title: 'topic' })
  k.db.updateTopic(topic.id, { sessionId: 'chief' })
  const none = { ...whole, candidates: 0, selected: 0, chars: 0, utf8Bytes: 0 }
  assert.deepEqual(await diagnose('chief'), { ...none, stopReason: 'not_applicable' })
  assert.deepEqual(await diagnose('', { view: { sessionId: card.sessionId } }), { ...none, stopReason: 'no_scope' })
})
