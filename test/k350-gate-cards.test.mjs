// @tier integration @area cards merge
// #350 Every gate that waits for the user is decided on a Wish Desk card. Kernel side: the card is written when the user
// asks for it (ordinary cards in review do not flood the desk) or when an auto-merge gives up, a page cannot approve a
// gate past its open card, and the Chief's tools are not affected. Real Git and SQLite; only the engine is fake.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function fakeRuntime() {
  const sessions = new Map()
  let seq = 0
  return {
    runs: [],
    getSessionContext: () => null,
    listSessions: () => [],
    setSessionModelConfig() {},
    isRunning: () => false,
    createSession({ agent = 'hermes' } = {}) {
      const id = `s-${++seq}`
      sessions.set(id, { id, agent, messages: [] })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    run(sessionId, prompt) {
      this.runs.push({ sessionId, prompt: String(prompt) })
      return { run_id: `r-${++seq}` }
    },
    stop: async () => ({ ok: true }),
    messages: () => ({ messages: [], total: 0 }),
  }
}

async function fixture(t) {
  const { root, defer } = tempDir(t, 'ic-k350-')
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.org')
  writeFileSync(join(repo, 'shared.txt'), 'base\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'init')
  const ctx = { root, repo, runtime: fakeRuntime() }
  ctx.open = (opts = {}) => {
    ctx.core = createCoreEngine({
      dataDir: join(root, 'data'), workspaceDir: root, runtime: ctx.runtime, adapters: new Map(), log: quiet,
      emitEvent() {}, drainOnStartup: false, ...opts,
    })
    ctx.db = ctx.core.db
    return ctx.core.startupRecovery
  }
  ctx.reopen = async opts => {
    await ctx.core.dispose()
    return ctx.open(opts)
  }
  defer(() => ctx.core?.dispose())
  await ctx.open()
  ctx.rpc = (name, input) => ctx.core.dispatchRpc(name, input)
  ctx.act = (todoId, action, extra = {}) => ctx.rpc('todo-action', { todoId, action, ...extra })
  ctx.gate = todoId => ctx.rpc('open-gate-card', { todoId })
  ctx.click = (card, action, extra = {}) => ctx.rpc('resolve-card', { cardId: card.id, offerId: card.offerId, action, ...extra })
  ctx.active = todoId => ctx.db.listCards({ todoId, includeClosed: false }).cards
  ctx.todo = id => ctx.db.getTodo(id)
  ctx.project = patch => ctx.db.createProject({
    name: 'demo', repoPath: repo, defaultBranch: 'main', ownerAgentId: 'agent-builder', reviewerAgentId: 'agent-reviewer', ...patch,
  })
  let seq = 0
  // A code card with a committed branch, as the build leaves it in review.
  ctx.code = (projectId, { review = null, file = '', text = 'done\n', ...extra } = {}) => {
    const n = ++seq
    const worktreePath = join(root, `wt-${n}`)
    const branchName = `card-${n}`
    const baseSha = git(repo, 'rev-parse', 'main')
    git(repo, 'worktree', 'add', '-b', branchName, worktreePath)
    writeFileSync(join(worktreePath, file || `file-${n}.txt`), text)
    git(worktreePath, 'add', '-A')
    git(worktreePath, 'commit', '-m', branchName)
    const sha = git(worktreePath, 'rev-parse', 'HEAD')
    return ctx.db.createTodo({
      projectId, title: branchName, kind: 'code', phase: 'review', agentId: 'agent-builder', sessionId: ctx.runtime.createSession().id,
      worktreePath, branchName, baseSha, ...(review ? { review: { verdict: review, summary: '审查意见' }, reviewSha: sha } : {}), ...extra,
    })
  }
  return ctx
}

const refusedFor = card => err => err.code === 'CARD_GATE_PENDING' && err.status === 409 && err.cardId === card.id

// The gates of section 3.3, each with auto-merge on and off: how the task looks, the direct action a page used to have,
// and what deciding on the card leads to.
const GATES = {
  '代码已过审': {
    gate: 'merge', action: 'approve_merge', ends: 'done',
    make: (ctx, p) => ctx.code(p.id, { review: 'APPROVED' }),
  },
  '代码未审': {
    gate: 'unreviewed_merge', action: 'approve_merge', ends: 'done', unreviewed: true,
    make: (ctx, p) => ctx.code(p.id),
  },
  '代码审查未过': {
    gate: 'unreviewed_merge', action: 'approve_merge', ends: 'done', unreviewed: true, body: /要求修改/,
    make: (ctx, p) => ctx.code(p.id, { review: 'CHANGES_REQUESTED' }),
  },
  '调研待验收': {
    gate: 'complete', action: 'complete', ends: 'done',
    make: (ctx, p) => ctx.db.createTodo({ projectId: p.id, title: '调研', kind: 'research', phase: 'review' }),
  },
  '部署未放行': {
    gate: 'deploy', action: 'approve_deploy', ends: 'todo',
    make: (ctx, p) => ctx.db.createTodo({ projectId: p.id, title: '部署', kind: 'deploy' }),
  },
  '方案待确认': {
    gate: 'plan', action: 'confirm_plan', ends: 'building', kind: 'plan',
    make: (ctx, p) => ctx.db.createTodo({
      projectId: p.id, title: '方案', kind: 'research', phase: 'confirm', agentId: 'agent-builder',
      sessionId: ctx.runtime.createSession().id, plan: { text: '分两步迁移' },
    }),
  },
}

for (const autoMergeAfterReview of [true, false]) {
  test(`#350 六种关口（自动合入${autoMergeAfterReview ? '开' : '关'}）：点开才出卡且只有一张，绕过卡的写入 409 带 cardId，在卡上拍板生效`, async t => {
    const ctx = await fixture(t)
    const project = ctx.project({ autoMergeAfterReview })
    for (const [name, { gate, action, ends, make, kind = 'delivery', unreviewed = false, body }] of Object.entries(GATES)) {
      const { id } = make(ctx, project)
      assert.equal(ctx.active(id).length, 0, `${name}：不自动出卡`)
      assert.equal((await ctx.rpc('get-todo-detail', { todoId: id })).todo.userGate, gate, name)

      const [first, concurrent] = (await Promise.all([ctx.gate(id), ctx.gate(id)])).sort((a, b) => Number(b.created) - Number(a.created))
      assert.deepEqual([first.gate, first.created, first.card.kind, first.card.status], [gate, true, kind, 'open'], name)
      assert.deepEqual([concurrent.card.id, concurrent.created], [first.card.id, false], `${name}：并发点开也只创建一次`)
      assert.ok(first.card.actions.some(a => a.id === action), `${name}：卡上有这个动作`)
      if (body) assert.match(first.card.body, body, name)
      const again = await ctx.gate(id)
      assert.deepEqual([again.card.id, again.created], [first.card.id, false], `${name}：重复点复用同一张`)
      assert.equal(ctx.active(id).length, 1, name)

      const before = ctx.todo(id)
      for (const extra of [{}, { force: true, confirmUnreviewed: true }]) {
        await assert.rejects(ctx.act(id, action, extra), refusedFor(first.card), name)
      }
      if (gate === 'deploy') {
        for (const indirect of ['start_build', 'retry_continue', 'retry_fresh', 'confirm_plan', 'answer_question', 'message_todo', 'request_changes']) {
          await assert.rejects(ctx.act(id, indirect, { humanApproved: true }), refusedFor(first.card), indirect)
        }
      }
      assert.deepEqual([ctx.todo(id).phase, ctx.todo(id).updatedAt], [before.phase, before.updatedAt], `${name}：被拒的写入什么也没改`)
      // Set aside is not decided.
      await ctx.rpc('put-aside-card', { cardId: first.card.id, offerId: first.card.offerId })
      await assert.rejects(ctx.act(id, action), refusedFor(first.card), name)

      let { card } = await ctx.gate(id)
      assert.equal(card.id, first.card.id, `${name}：暂搁的卡也复用`)
      if (unreviewed) {
        await assert.rejects(ctx.click(card, action), /尚未通过独立审查.*再次确认/, `${name}：没有二次确认不合入`)
        await assert.rejects(ctx.click(card, action, { force: true }), /尚未通过独立审查.*再次确认/, `${name}：重复提交也不能免确认`)
        assert.equal(ctx.todo(id).phase, 'review', name)
        ;({ card } = await ctx.gate(id))
        assert.equal(card.id, first.card.id, name)
      }
      const res = await ctx.click(card, action, unreviewed ? { confirmUnreviewed: true } : {})
      assert.equal(res.card.status, 'resolved', name)
      assert.equal(ctx.todo(id).phase, ends, name)
      assert.equal(ctx.active(id).length, 0, name)
      if (gate === 'deploy') assert.ok(ctx.todo(id).deployApprovedAt > 0)
    }
  })
}

test('#350 自动合入失败自动出卡：冲突停在 failed、条件不满足停在 review，都能在卡上重新合入或退回修改', async t => {
  const ctx = await fixture(t)
  const auto = ctx.project({ autoMergeAfterReview: true })
  const queued = (projectId, extra) => {
    const todo = ctx.code(projectId, { review: 'APPROVED', ...extra })
    ctx.db.appendTodoTimeline(todo.id, '已排队自动合入', { kind: 'merge.queued', headSha: todo.reviewSha })
    return todo.id
  }
  const conflicts = [queued(auto.id, { file: 'shared.txt', text: 'mine\n' }), queued(auto.id, { file: 'shared.txt', text: 'mine too\n' })]
  // Its record was made under a testCommand the project no longer has: refused before Git is touched.
  const stopped = queued(auto.id, { testGate: { executed: true, exitCode: 0, summary: 'ok', headSha: '', scope: 'full', testCommandDigest: 'feedfacefeedface' } })
  writeFileSync(join(ctx.repo, 'shared.txt'), 'theirs\n')
  git(ctx.repo, 'commit', '-am', 'main moved')
  const tip = git(ctx.repo, 'rev-parse', 'main')

  await ctx.reopen({ drainOnStartup: true })
  for (const [id, phase, reason] of [...conflicts.map(id => [id, 'failed', /shared\.txt/]), [stopped, 'review', /testCommand 已变更/]]) {
    assert.equal(ctx.todo(id).phase, phase)
    const [card, ...rest] = ctx.active(id)
    assert.equal(rest.length, 0)
    assert.match(card.title, /^自动合入未完成/)
    assert.match(card.body, reason)
    assert.deepEqual(card.actions.map(a => a.id), ['approve_merge', 'request_changes'])
    const opened = await ctx.gate(id)
    assert.deepEqual([opened.gate, opened.card.id, opened.created], ['merge_failed', card.id, false])
    await assert.rejects(ctx.act(id, 'approve_merge'), refusedFor(card))
    await assert.rejects(ctx.rpc('retry-merge', { todoId: id }), refusedFor(card))
  }
  assert.equal(git(ctx.repo, 'rev-parse', 'main'), tip)

  const [first, second] = conflicts
  const [card] = ctx.active(first)
  await assert.rejects(ctx.click(card, 'approve_merge'), /shared\.txt/, '原因还在：再次失败')
  assert.equal(ctx.todo(first).phase, 'failed')
  assert.deepEqual(ctx.active(first).map(c => [c.id, c.status]), [[card.id, 'open']], '卡还在，等下一个决定')
  await ctx.click(ctx.active(second)[0], 'request_changes', { note: '解决冲突' })
  assert.equal(ctx.todo(second).phase, 'building')
  assert.equal(ctx.active(second).length, 0)
  assert.match(ctx.runtime.runs.at(-1).prompt, /解决冲突/)

  // The branch takes main in, and the same card merges it.
  const { worktreePath } = ctx.todo(first)
  git(worktreePath, 'reset', '--hard', 'main')
  writeFileSync(join(worktreePath, 'fixed.txt'), 'ok\n')
  git(worktreePath, 'add', '-A')
  git(worktreePath, 'commit', '-m', 'fixed')
  ctx.db.updateTodo(first, { reviewSha: git(worktreePath, 'rev-parse', 'HEAD') })
  const { card: renewed } = await ctx.gate(first)
  assert.equal(renewed.id, card.id)
  await ctx.click(renewed, 'approve_merge')
  assert.equal(ctx.todo(first).phase, 'done')
  assert.equal(ctx.active(first).length, 0)
})

test('#350 重启只补尚未出卡的自动合入失败，不给普通待审卡出卡，不复活已拒绝卡', async t => {
  const ctx = await fixture(t)
  const project = ctx.project({ autoMergeAfterReview: true })
  const ordinary = ctx.code(project.id)
  const old = ctx.code(project.id, { phase: 'failed', review: 'APPROVED', lastError: '冲突' })
  ctx.db.appendTodoTimeline(old.id, '开始合入分支', { kind: 'merge.start' })
  ctx.db.appendTodoTimeline(old.id, '合入失败：冲突')
  const rebuilt = ctx.code(project.id)
  ctx.db.appendTodoTimeline(rebuilt.id, '合入失败', { kind: 'merge.stopped' })
  ctx.db.appendTodoTimeline(rebuilt.id, '已重新构建', { kind: 'build.start' })
  const stopped = ctx.code(project.id, { review: 'APPROVED' })
  ctx.db.appendTodoTimeline(stopped.id, '工作树已变更', { kind: 'merge.stopped' })
  ctx.db.updateTodo(stopped.id, { review: { ...stopped.review, stale: true } })
  await ctx.reopen()
  assert.equal(ctx.active(ordinary.id).length, 0)
  assert.equal(ctx.active(rebuilt.id).length, 0)
  assert.match(ctx.active(old.id)[0].body, /冲突/)
  const [card] = ctx.active(stopped.id)
  assert.match(card.body, /工作树已变更/)
  await ctx.reopen()
  assert.deepEqual(ctx.active(stopped.id).map(c => c.id), [card.id])
  await ctx.rpc('decline-card', { cardId: card.id, offerId: card.offerId, reason: '先修复' })
  await ctx.reopen()
  assert.equal(ctx.active(stopped.id).length, 0)
})

test('#350 总管 MCP 与内核不受卡片拦截，关口过去后卡片随之关闭', async t => {
  const ctx = await fixture(t)
  const project = ctx.project({ autoMergeAfterReview: false })
  const tool = (name, args) => ctx.core.tools.get(name).execute(args, { identity: { sessionId: '' } })
  for (const [name, toolName, ends] of [['代码已过审', 'merge_build', 'done'], ['调研待验收', 'complete_todo', 'done'], ['方案待确认', 'confirm_plan', 'building']]) {
    const { id } = GATES[name].make(ctx, project)
    const { card } = await ctx.gate(id)
    const res = await tool(toolName, { todo_id: id })
    assert.equal(res.ok, true, `${name}：${res.error || ''}`)
    assert.equal(ctx.todo(id).phase, ends, name)
    assert.equal(ctx.db.getCard(card.id).status, 'resolved', name)
  }
})

test('#350 任务离开关口就收掉那张卡；部署红线与总管自建的卡留着', async t => {
  const ctx = await fixture(t)
  const project = ctx.project({ autoMergeAfterReview: false })
  const leave = {
    送审: id => ctx.act(id, 'request_review'),
    重新构建: id => ctx.act(id, 'start_build'),
    补充指令: id => ctx.act(id, 'message_todo', { note: '再改一处' }),
    退回修改: id => ctx.act(id, 'request_changes', { note: '再改一处' }),
  }
  for (const [name, go] of Object.entries(leave)) {
    const { id } = ctx.code(project.id)
    const { card } = await ctx.gate(id)
    await go(id)
    assert.ok(['building', 'reviewing', 'queued'].includes(ctx.todo(id).phase), `${name}：${ctx.todo(id).phase}`)
    assert.equal(ctx.db.getCard(card.id).status, 'resolved', name)
    assert.deepEqual(await ctx.gate(id), { ok: true, gate: '', card: null, created: false }, `${name}：现在没有要拍板的事`)
  }

  const { id } = ctx.code(project.id, { review: 'APPROVED' })
  const { card: own } = await ctx.core.orchestrator.createCard({
    kind: 'delivery', todoId: id, title: '总管的交付卡', actions: [{ id: 'approve_merge' }], caller: 'chief',
  })
  const opened = await ctx.gate(id)
  assert.deepEqual([opened.card.id, opened.created], [own.id, false], '总管自建的卡能决定这个关口就用它')
  assert.equal(opened.card.title, '总管的交付卡')
  await ctx.act(id, 'request_review')
  assert.equal(ctx.db.getCard(own.id).status, 'open')
})

test('#350 没有关口就不出卡；任务不存在返回 404', async t => {
  const ctx = await fixture(t)
  const project = ctx.project({ autoMergeAfterReview: true })
  for (const phase of ['todo', 'queued', 'building', 'failed', 'done', 'closed']) {
    const { id } = ctx.db.createTodo({ projectId: project.id, title: phase, kind: 'code', phase, lastError: phase === 'failed' ? '构建失败' : '' })
    assert.equal((await ctx.gate(id)).card, null, phase)
    assert.equal(ctx.active(id).length, 0, phase)
  }
  await assert.rejects(ctx.gate('td-none'), err => err.status === 404)
})
