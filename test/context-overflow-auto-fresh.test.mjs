// @tier integration @area todos
// #415 After a build failed because the context overflowed, the next start that does not name a session opens a fresh
// one on the same worktree, once per streak. Everything else (other failures, an explicit fresh, a review that
// overflowed) starts exactly as before.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { MAX_REMEDY_LENGTH } from '../src/shared/errors.mjs'
import { AUTO_FRESH_KIND, CONTEXT_OVERFLOW_CODE, CONTEXT_OVERFLOW_REPEAT_REMEDY } from '../src/core/context-overflow.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const OVERFLOW = 'prompt is too long: 214000 tokens > 200000 maximum'
const NETWORK = 'request failed: read ECONNRESET'

function fakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  return {
    runs,
    down: false,
    createSession({ agent, cwd } = {}) {
      if (this.down) throw new Error('引擎未启动')
      const id = `s-${++seq}`
      sessions.set(id, { id, agent, cwd, running: false, messages: [] })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    getSessionContext: () => null,
    listSessions: () => [...sessions.values()],
    isRunning: id => Boolean(sessions.get(id)?.running),
    run(sessionId) {
      const session = sessions.get(sessionId)
      session.running = true
      const run = { sessionId, runId: `r-${++seq}`, cwd: session.cwd }
      runs.push(run)
      return { run_id: run.runId }
    },
    async stop(id) { sessions.get(id).running = false; return { ok: true } },
    settle(id, text = '') {
      const session = sessions.get(id)
      session.running = false
      if (text) session.messages.push({ role: 'assistant', content: text })
    },
    messages: id => ({ messages: sessions.get(id)?.messages || [], total: 0 }),
  }
}

async function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k415-')
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath)
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  // In the repository, not per command: the kernel commits here as well, and a CI machine has no identity of its own.
  git('config', 'user.name', 't')
  git('config', 'user.email', 't@example.com')
  writeFileSync(join(repoPath, 'a.txt'), 'base\n')
  git('add', '.')
  git('commit', '-q', '-m', 'base')
  writeFileSync(join(root, 'errors.log'), '') // the host's engine log must not influence the classification
  const runtime = fakeRuntime()
  const logs = []
  const last = () => runtime.runs.at(-1)
  const ctx = { runtime, logs, last }
  const open = () => {
    ctx.core = createCoreEngine({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp',
      hermesErrorLogPath: join(root, 'errors.log'),
      log: { info: (msg, data) => logs.push([msg, data]), warn() {}, error() {}, debug() {} },
    })
    ctx.db = ctx.core.db
    ctx.o = ctx.core.orchestrator
  }
  open()
  defer(() => ctx.core.dispose())
  ctx.db.updateSettings({ maxConcurrentBuilds: 4 })
  const { project } = await ctx.core.dispatchRpc('add-project', { name: 'demo', repoPath, defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  Object.assign(ctx, {
    // The kernel goes away under a running build; the next boot puts the card back to `failed`.
    restart: async () => {
      await ctx.core.dispose()
      runtime.settle(last().sessionId)
      open()
    },
    card: async title => (await ctx.o.createTodo({ projectId: project.id, title, kind: 'code', spec: title })).todo.id,
    get: id => ctx.db.getTodo(id),
    detail: async id => (await ctx.core.dispatchRpc('get-todo-detail', { todoId: id })).todo,
    fail: async (error, run = last()) => {
      runtime.settle(run.sessionId)
      await ctx.core.handleRuntimeEvent({ type: 'run.failed', data: { sessionId: run.sessionId, runId: run.runId, error } })
    },
    complete: async (run = last()) => {
      runtime.settle(run.sessionId, '改动已完成并自测通过')
      await ctx.core.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run.sessionId, runId: run.runId } })
    },
    abort: async (run = last()) => {
      runtime.settle(run.sessionId)
      await ctx.core.handleRuntimeEvent({ type: 'abort.completed', data: { sessionId: run.sessionId, runId: run.runId } })
    },
    // What the Chief's tool sends when it does not mention `fresh`.
    runBuild: async (id, args = {}) => {
      const res = await ctx.core.tools.get('run_build').execute({ todo_id: id, ...args })
      assert.equal(res.ok, true, JSON.stringify(res))
      return res
    },
    switches: id => ctx.db.getTodo(id).timeline.filter(e => e.kind === AUTO_FRESH_KIND),
  })
  ctx.overflowed = async title => {
    const id = await ctx.card(title)
    await ctx.o.startBuild({ todoId: id })
    await ctx.fail(OVERFLOW)
    return id
  }
  return ctx
}

test('#415 a) 上下文超限后不带 fresh 的重跑换新会话，工作树、分支和未提交改动都在，时间线与日志各记一次', async t => {
  const ctx = await setup(t)
  const id = await ctx.card('超限')
  await ctx.o.startBuild({ todoId: id })
  const before = ctx.get(id)
  writeFileSync(join(before.worktreePath, 'draft.txt'), '未提交的半成品')
  await ctx.fail(OVERFLOW)
  const failed = await ctx.detail(id)
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.lastErrorCode, CONTEXT_OVERFLOW_CODE)
  assert.notEqual(failed.lastErrorRemedy, CONTEXT_OVERFLOW_REPEAT_REMEDY, '第一次超限不能说已经换过')

  await ctx.runBuild(id)
  const after = ctx.get(id)
  assert.equal(after.phase, 'building')
  assert.notEqual(after.sessionId, before.sessionId)
  assert.equal(ctx.last().sessionId, after.sessionId)
  assert.equal(ctx.last().cwd, before.worktreePath)
  assert.deepEqual([after.worktreePath, after.branchName, after.baseSha], [before.worktreePath, before.branchName, before.baseSha])
  assert.equal(readFileSync(join(after.worktreePath, 'draft.txt'), 'utf8'), '未提交的半成品')
  assert.deepEqual(ctx.switches(id).map(e => e.event), ['检测到上次因上下文超限失败，本次重跑自动使用新会话（保留工作树）'])
  const logged = ctx.logs.filter(([msg]) => msg.includes('context overflow'))
  assert.equal(logged.length, 1)
  assert.deepEqual([logged[0][1].todoId, logged[0][1].errorCode, logged[0][1].previousSessionId], [id, CONTEXT_OVERFLOW_CODE, before.sessionId])
})

test('#415 看板按钮和定时任务这类不带 fresh 的入口同样自动换新会话', async t => {
  const ctx = await setup(t)
  const viaRpc = await ctx.overflowed('看板')
  const first = ctx.get(viaRpc).sessionId
  await ctx.core.dispatchRpc('todo-action', { todoId: viaRpc, action: 'start_build' })
  assert.notEqual(ctx.get(viaRpc).sessionId, first)
  const viaKernel = await ctx.overflowed('定时')
  const second = ctx.get(viaKernel).sessionId
  await ctx.o.startBuild({ todoId: viaKernel, auto: true })
  assert.notEqual(ctx.get(viaKernel).sessionId, second)
  assert.deepEqual([ctx.switches(viaRpc).length, ctx.switches(viaKernel).length], [1, 1])
})

test('#415 b) 非超限失败的重跑仍沿用原会话，不写自动换会话记录', async t => {
  const ctx = await setup(t)
  const id = await ctx.card('断网')
  await ctx.o.startBuild({ todoId: id })
  const { sessionId } = ctx.get(id)
  await ctx.fail(NETWORK)
  assert.equal((await ctx.detail(id)).lastErrorCode, 'provider_unreachable')
  await ctx.runBuild(id)
  assert.equal(ctx.get(id).phase, 'building')
  assert.equal(ctx.get(id).sessionId, sessionId)
  assert.equal(ctx.switches(id).length, 0)
})

test('#415 显式 fresh 以调用方为准：false 沿用原会话，true 换新会话，都不算自动换', async t => {
  const ctx = await setup(t)
  const id = await ctx.overflowed('显式')
  const { sessionId } = ctx.get(id)
  await ctx.runBuild(id, { fresh: false })
  assert.equal(ctx.get(id).sessionId, sessionId)
  await ctx.fail(OVERFLOW)
  await ctx.core.dispatchRpc('todo-action', { todoId: id, action: 'retry_continue' })
  assert.equal(ctx.get(id).sessionId, sessionId)
  await ctx.fail(OVERFLOW)
  await ctx.runBuild(id, { fresh: true })
  const manual = ctx.get(id).sessionId
  assert.notEqual(manual, sessionId)
  assert.equal(ctx.switches(id).length, 0)
  await ctx.fail(OVERFLOW)
  assert.notEqual((await ctx.detail(id)).lastErrorRemedy, CONTEXT_OVERFLOW_REPEAT_REMEDY, '手动换过不等于自动换过')
  await ctx.runBuild(id)
  assert.notEqual(ctx.get(id).sessionId, manual)
  assert.equal(ctx.switches(id).length, 1, '自动那一次仍可用')
})

test('#415 c) 换过一次仍超限：提示精简输入，之后的重跑不再自动换，手动换新会话后仍如此', async t => {
  const ctx = await setup(t)
  assert.ok(CONTEXT_OVERFLOW_REPEAT_REMEDY.length <= MAX_REMEDY_LENGTH)
  const id = await ctx.overflowed('仍超限')
  await ctx.runBuild(id)
  const second = ctx.get(id).sessionId
  for (let round = 0; round < 3; round += 1) {
    await ctx.fail(OVERFLOW)
    const detail = await ctx.detail(id)
    assert.equal(detail.phase, 'failed')
    assert.equal(detail.lastErrorCode, CONTEXT_OVERFLOW_CODE)
    assert.equal(detail.lastErrorRemedy, CONTEXT_OVERFLOW_REPEAT_REMEDY)
    assert.ok(detail.timeline.at(-1).event.includes(CONTEXT_OVERFLOW_REPEAT_REMEDY))
    const stub = (await ctx.core.dispatchRpc('get-state', {})).todos.find(x => x.id === id)
    assert.equal(stub.lastErrorRemedy, CONTEXT_OVERFLOW_REPEAT_REMEDY)
    await ctx.runBuild(id)
    assert.equal(ctx.get(id).sessionId, second, '不再自动换新会话')
  }
  await ctx.fail(OVERFLOW)
  await ctx.runBuild(id, { fresh: true })
  const manual = ctx.get(id).sessionId
  await ctx.fail(OVERFLOW)
  await ctx.runBuild(id)
  assert.equal(ctx.get(id).sessionId, manual)
  assert.equal(ctx.switches(id).length, 1)
})

test('#415 c) 换出来的会话被取消或中止不算恢复：续跑沿用它，再超限也不会第二次自动换', async t => {
  const ctx = await setup(t)
  for (const [title, stop] of [['取消', id => ctx.o.cancelBuild({ todoId: id })], ['中止', () => ctx.abort()]]) {
    const id = await ctx.overflowed(title)
    await ctx.runBuild(id)
    const second = ctx.get(id).sessionId
    await stop(id)
    assert.equal(ctx.get(id).phase, 'todo', title)
    await ctx.runBuild(id)
    assert.equal(ctx.get(id).sessionId, second, `${title}：上次不是超限失败`)
    await ctx.fail(OVERFLOW)
    assert.equal((await ctx.detail(id)).lastErrorRemedy, CONTEXT_OVERFLOW_REPEAT_REMEDY, title)
    await ctx.runBuild(id)
    assert.equal(ctx.get(id).sessionId, second, title)
    assert.equal(ctx.switches(id).length, 1, title)
  }
})

test('#415 内核重启打断的运行按重启处理：不因更早的超限再换会话', async t => {
  const ctx = await setup(t)
  const interrupted = async id => {
    await ctx.restart()
    assert.equal((await ctx.detail(id)).lastErrorCode, 'KERNEL_RESTART_INTERRUPTED')
    const { sessionId } = ctx.get(id)
    await ctx.runBuild(id)
    assert.equal(ctx.get(id).sessionId, sessionId)
    await ctx.o.cancelBuild({ todoId: id })
  }
  const switched = await ctx.overflowed('换过后重启')
  await ctx.runBuild(switched)
  await interrupted(switched)
  assert.equal(ctx.switches(switched).length, 1)
  const chatted = await ctx.overflowed('续聊时重启')
  await ctx.o.messageTodo({ todoId: chatted, note: '只改 a.txt' })
  await interrupted(chatted)
  assert.equal(ctx.switches(chatted).length, 0)
})

test('#415 d) 中间出现别的失败或成功完工后，再次超限重新算一次', async t => {
  const ctx = await setup(t)
  const id = await ctx.overflowed('隔断')
  await ctx.runBuild(id)
  const second = ctx.get(id).sessionId
  await ctx.fail(NETWORK)
  await ctx.runBuild(id)
  assert.equal(ctx.get(id).sessionId, second, '断网后沿用换出来的会话')
  assert.equal(ctx.switches(id).length, 1)
  await ctx.fail(OVERFLOW)
  assert.notEqual((await ctx.detail(id)).lastErrorRemedy, CONTEXT_OVERFLOW_REPEAT_REMEDY)
  await ctx.runBuild(id)
  const third = ctx.get(id).sessionId
  assert.notEqual(third, second)
  assert.equal(ctx.switches(id).length, 2)

  writeFileSync(join(ctx.get(id).worktreePath, 'done.txt'), 'done')
  await ctx.complete()
  assert.equal(ctx.get(id).phase, 'review')
  await ctx.runBuild(id)
  assert.equal(ctx.get(id).sessionId, third, '完工后的重跑沿用会话')
  await ctx.fail(OVERFLOW)
  await ctx.runBuild(id)
  assert.notEqual(ctx.get(id).sessionId, third)
  assert.equal(ctx.switches(id).length, 3)
})

test('#415 超限后经续聊完工，残留的旧错误不会让下一次重跑换会话', async t => {
  const ctx = await setup(t)
  const id = await ctx.overflowed('续聊')
  const { sessionId } = ctx.get(id)
  await ctx.o.messageTodo({ todoId: id, note: '只改 a.txt' })
  assert.equal(ctx.last().sessionId, sessionId)
  await ctx.complete()
  assert.equal(ctx.get(id).phase, 'review')
  await ctx.runBuild(id)
  assert.equal(ctx.get(id).sessionId, sessionId)
  assert.equal(ctx.switches(id).length, 0)
})

test('#415 审查会话超限不影响主程会话', async t => {
  const ctx = await setup(t)
  const id = await ctx.card('审查')
  await ctx.o.startBuild({ todoId: id })
  const { sessionId } = ctx.get(id)
  writeFileSync(join(ctx.get(id).worktreePath, 'done.txt'), 'done')
  await ctx.complete()
  await ctx.o.runIndependentReview({ todoId: id })
  assert.notEqual(ctx.last().sessionId, sessionId)
  await ctx.fail(OVERFLOW)
  assert.equal((await ctx.detail(id)).lastErrorCode, CONTEXT_OVERFLOW_CODE)
  await ctx.runBuild(id)
  assert.equal(ctx.get(id).sessionId, sessionId)
  assert.equal(ctx.switches(id).length, 0)
})

test('#415 排队等名额时保留换会话的决定，重复发起不会改回旧会话，也不会重复记录', async t => {
  const ctx = await setup(t)
  const id = await ctx.overflowed('排队')
  const { sessionId } = ctx.get(id)
  ctx.db.updateSettings({ maxConcurrentBuilds: 1 })
  const other = await ctx.card('占位')
  await ctx.o.startBuild({ todoId: other })
  const blocker = ctx.last()
  for (let i = 0; i < 2; i += 1) {
    await ctx.runBuild(id)
    assert.equal(ctx.get(id).phase, 'queued')
    assert.equal(ctx.db.getTodoQueueItem(id).fresh, true)
  }
  await ctx.complete(blocker)
  await ctx.o.drainTodoQueue()
  assert.equal(ctx.get(id).phase, 'building')
  assert.notEqual(ctx.get(id).sessionId, sessionId)
  assert.equal(ctx.switches(id).length, 1)
})

test('#415 换会话的那次启动没能拉起引擎：下次重跑仍换新会话，只记一次', async t => {
  const ctx = await setup(t)
  const id = await ctx.overflowed('拉起失败')
  const { sessionId, worktreePath } = ctx.get(id)
  ctx.runtime.down = true
  const refused = await ctx.core.tools.get('run_build').execute({ todo_id: id })
  assert.equal(refused.ok, false)
  assert.equal(ctx.get(id).sessionId, sessionId)
  ctx.runtime.down = false
  await ctx.runBuild(id)
  assert.notEqual(ctx.get(id).sessionId, sessionId)
  assert.ok(existsSync(worktreePath))
  assert.equal(ctx.switches(id).length, 1)
})

test('#415 决定换会话却没换成、又被显式续回旧会话：不能说已经换过，自动那一次仍可用', async t => {
  const ctx = await setup(t)
  const id = await ctx.overflowed('没换成')
  const { sessionId } = ctx.get(id)
  ctx.runtime.down = true
  assert.equal((await ctx.core.tools.get('run_build').execute({ todo_id: id })).ok, false)
  ctx.runtime.down = false
  await ctx.runBuild(id, { fresh: false })
  assert.equal(ctx.get(id).sessionId, sessionId)
  await ctx.fail(OVERFLOW)
  assert.notEqual((await ctx.detail(id)).lastErrorRemedy, CONTEXT_OVERFLOW_REPEAT_REMEDY)
  await ctx.runBuild(id)
  assert.notEqual(ctx.get(id).sessionId, sessionId)
  await ctx.fail(OVERFLOW)
  assert.equal((await ctx.detail(id)).lastErrorRemedy, CONTEXT_OVERFLOW_REPEAT_REMEDY)
})
