// @tier integration @area todos
// #431 A rework (or any other instruction) whose turn overflowed the context goes with the card into the fresh session
// #415 opens. Its text sat only in the session that was given up, so the new one started on the bare task.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildFollowUpPrompt, buildResourceHygieneRules, createCoreEngine } from '../src/core/index.mjs'
import { AUTO_FRESH_KIND, CONTEXT_OVERFLOW_CODE, overflowedInstructions } from '../src/core/context-overflow.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const OVERFLOW = 'prompt is too long: 214000 tokens > 200000 maximum'
const NETWORK = 'request failed: read ECONNRESET'
const count = (text, part) => text.split(part).length - 1

// A real kernel, session runtime and git repository; the engine is fake and holds every turn until the test ends it.
async function boot(t) {
  const { root, defer } = tempDir(t, 'ic-k431-')
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath)
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 't')
  git('config', 'user.email', 't@example.com')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n')
  git('add', '.')
  git('commit', '-q', '-m', 'base')
  writeFileSync(join(root, 'errors.log'), '') // the host's engine log must not influence the classification
  const turns = []
  const open = new Set()
  const listeners = new Set()
  let core = null
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { open.add(sessionId); return { sessionId } },
    hasSession: id => open.has(id),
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
  const settled = (id, phase) => waitUntil(() => db.getTodo(id).phase === phase, { label: `未进入 ${phase}` })
  const k = {
    core, db, o, runtime, turns, project,
    // The turn that comes next; `act` is what starts it.
    async next(act) {
      const n = turns.length + 1
      await act()
      await waitUntil(() => turns.length === n, { label: `第 ${n} 轮未送达` })
      return turns[n - 1]
    },
    card: async title => (await o.createTodo({ projectId: project.id, title, kind: 'code', spec: `任务书：${title}` })).todo.id,
    start: (id, args = {}) => k.next(() => o.startBuild({ todoId: id, ...args })),
    rework: (id, note) => k.next(() => o.requestChanges({ todoId: id, note })),
    fail: async (id, turn, error = OVERFLOW) => { turn.fail(error); await settled(id, 'failed') },
    done: async (id, turn) => { turn.finish(); await settled(id, 'review') },
    // A card whose first turn is done.
    async built(title) {
      const id = await k.card(title)
      await k.done(id, await k.start(id))
      return id
    },
    switches: id => db.getTodo(id).timeline.filter(e => e.kind === AUTO_FRESH_KIND).length,
    // The prompt of a new session: the task and the full rules exactly once.
    assertFresh(id, turn, before) {
      assert.notEqual(turn.sessionId, before)
      assert.equal(count(turn.text, `任务书：${db.getTodo(id).title}`), 1)
      assert.equal(count(turn.text, buildResourceHygieneRules({ todo: db.getTodo(id) })), 1)
      assert.doesNotMatch(turn.text, /资源卫生红线（完整纪律已在本会话此前的提示词中给出/)
      assert.equal(count(turn.text, '请基于以上反馈修复问题'), 0, '返工提示词的固定结尾不再重复')
    },
  }
  return k
}

test('#431 返工轮上下文超限后换新会话重跑：新会话收到原返工意见、失败门禁和审查意见，任务书与纪律各一份', async t => {
  const k = await boot(t)
  const id = await k.built('返工超限')
  const before = k.db.getTodo(id).sessionId
  k.db.updateTodo(id, {
    review: { verdict: 'CHANGES_REQUESTED', summary: '审查意见：缺少空列表的回归用例' },
    testGate: { executed: true, exitCode: 1, summary: '1 项失败', failures: ['a.test.mjs › 空列表'] },
  })
  const rework = await k.rework(id, '把第 2 步的边界条件补上')
  assert.equal(rework.sessionId, before)
  assert.match(rework.text, /资源卫生红线（完整纪律已在本会话此前的提示词中给出/) // #427: what assertFresh rules out
  await k.fail(id, rework)

  const fresh = await k.start(id)
  k.assertFresh(id, fresh, before)
  for (const part of ['## WishRun 续跑指令（返工）', '把第 2 步的边界条件补上', '审查意见：缺少空列表的回归用例', 'a.test.mjs › 空列表']) {
    assert.equal(count(fresh.text, part), 1, part)
  }
  assert.ok(fresh.text.indexOf('任务书：返工超限') < fresh.text.indexOf('[换新会话]'))
  assert.ok(fresh.text.indexOf('[换新会话]') < fresh.text.indexOf('## WishRun 续跑指令（返工）'))
  assert.equal(k.switches(id), 1)

  // The next rework continues the new session; nothing of the old one is left to carry.
  await k.done(id, fresh)
  const again = await k.rework(id, '第二次意见')
  assert.equal(again.sessionId, fresh.sessionId)
  assert.doesNotMatch(again.text, /第 2 步的边界条件|\[换新会话\]/)
})

test('#431 首轮超限换新会话：提示词与首轮一致，没有多出的指令', async t => {
  const k = await boot(t)
  const id = await k.card('首轮超限')
  const first = await k.start(id)
  await k.fail(id, first)
  const fresh = await k.start(id)
  k.assertFresh(id, fresh, first.sessionId)
  const plain = text => text.replace(/mct\.\S+/g, '<token>')
  assert.equal(plain(fresh.text), plain(first.text))
})

test('#431 早先已完成的返工不会混进之后的重跑；其他失败沿用原会话，也不补发意见', async t => {
  const k = await boot(t)
  const id = await k.built('旧意见')
  await k.done(id, await k.rework(id, '已经改完的意见'))
  const { sessionId } = k.db.getTodo(id)
  const rerun = await k.start(id)
  await k.fail(id, rerun)
  const fresh = await k.start(id)
  k.assertFresh(id, fresh, sessionId)
  assert.doesNotMatch(fresh.text, /已经改完的意见|\[换新会话\]/)
  await k.done(id, fresh)

  await k.fail(id, await k.rework(id, '断网那轮的意见'), NETWORK)
  const retry = await k.start(id)
  assert.equal(retry.sessionId, fresh.sessionId)
  assert.doesNotMatch(retry.text, /断网那轮的意见|\[换新会话\]/)
  await k.fail(id, retry, NETWORK)
  assert.doesNotMatch((await k.start(id, { fresh: true })).text, /断网那轮的意见|\[换新会话\]/)
  assert.equal(k.switches(id), 1)
})

test('#431 同一会话连续超限的指令按时间顺序都带上；手动换新会话同样带；自动换会话仍只有一次', async t => {
  const k = await boot(t)
  const id = await k.built('连续超限')
  const before = k.db.getTodo(id).sessionId
  await k.fail(id, await k.rework(id, '意见甲'))
  await k.fail(id, await k.start(id, { fresh: false }))
  await k.fail(id, await k.next(() => k.o.messageTodo({ todoId: id, note: '补充乙' })))
  const fresh = await k.start(id)
  k.assertFresh(id, fresh, before)
  assert.deepEqual(['意见甲', '补充乙'].map(part => count(fresh.text, part)), [1, 1])
  assert.ok(fresh.text.indexOf('意见甲') < fresh.text.indexOf('补充乙'))

  // The fresh session overflows as well: no second switch on its own, and it already has the instructions.
  await k.fail(id, fresh)
  const same = await k.start(id)
  assert.equal(same.sessionId, fresh.sessionId)
  assert.doesNotMatch(same.text, /意见甲|\[换新会话\]/)
  await k.fail(id, same)
  const manual = await k.start(id, { fresh: true })
  k.assertFresh(id, manual, fresh.sessionId)
  for (const part of ['意见甲', '补充乙', '[换新会话]']) assert.equal(count(manual.text, part), 1, part)
  assert.equal(k.switches(id), 1)
})

test('#431 重跑要排队时意见随之保留，重复发起不重复', async t => {
  const k = await boot(t)
  const id = await k.built('排队重跑')
  const before = k.db.getTodo(id).sessionId
  await k.fail(id, await k.rework(id, '排队也要带上的意见'))
  k.db.updateSettings({ maxConcurrentBuilds: 1 })
  const other = await k.card('占位')
  const blocker = await k.start(other)
  for (let i = 0; i < 2; i += 1) assert.equal((await k.o.startBuild({ todoId: id })).queued, true)
  const fresh = await k.next(() => k.done(other, blocker))
  k.assertFresh(id, fresh, before)
  for (const part of ['排队也要带上的意见', '[换新会话]']) assert.equal(count(fresh.text, part), 1, part)
})

test('#431 overflowedInstructions：只取最近一段连续超限、同一会话的指令，去掉固定结尾', () => {
  const run = (runId, extra = {}) => ({ runId, sessionId: 's', terminalKind: 'failed', result: { stage: 'build', errorCode: CONTEXT_OVERFLOW_CODE }, ...extra })
  const asked = { a: '甲', b: '乙\n\n结尾', c: '甲', d: '\n\n结尾', e: null }
  const pick = (...runs) => overflowedInstructions(runs, { instructionsOf: id => asked[id], closings: ['\n\n结尾'] })
  assert.equal(pick(), '')
  assert.equal(pick(run('b'), run('a')), '甲\n\n乙')
  assert.equal(pick(run('c'), run('d'), run('e'), run('b'), run('a')), '甲\n\n乙')
  assert.equal(pick(run('b'), run('a', { sessionId: 'older' })), '乙')
  assert.equal(pick(run('b'), run('x', { terminalKind: 'stopped', result: { stage: 'build' } }), run('a')), '甲\n\n乙')
  for (const other of [
    { terminalKind: 'completed', result: { stage: 'build' } }, { terminalKind: 'stopped', result: { stage: 'build' } },
    { result: { stage: 'review', errorCode: CONTEXT_OVERFLOW_CODE } }, { result: { stage: 'build', errorCode: 'provider_unreachable' } },
  ]) assert.equal(pick(run('b', other), run('a')), '', JSON.stringify(other))
})

test('#431 工作目录项目的返工提示词也有同样的固定结尾', () => {
  const todo = { id: 'td-1', number: 1, title: '标题', kind: 'research' }
  const project = { id: 'p', mode: 'workspace', repoPath: '/srv/plain' }
  const bare = buildFollowUpPrompt({ todo, project })
  const closing = bare.slice(bare.indexOf('\n\n'))
  assert.match(closing, /^\n\n请根据反馈在 \/srv\/plain 中修改交付文件/)
  assert.ok(buildFollowUpPrompt({ todo, project, note: '意见' }).endsWith(`### 反馈内容\n意见${closing}`))
})
