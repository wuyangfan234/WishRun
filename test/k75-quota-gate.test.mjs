// @tier integration @area quota todos
// #75 额度耗尽暂停闸门：某 Agent 的全部 modelConfigs 都处于额度冷却（quota_spent）时，startBuild / 出队 / 续跑
// 不再强行起跑，卡保持 queued 并写时间线；get-state / get-diagnostics 透出暂停；单卡额度类失败到上限标 quota_blocked；
// 手动「继续」清冷却并立即出队；可选的额度探测自动解除；冷却到期自动解除。三种解除都写进 quota_pauses 审计。
// 旧实现（main）在全冷时按首选配置强行起跑：第一条用例 runtime.runs.length === 1 而非 0，必然变红。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { createCoreEngine } from '../src/core/index.mjs'
import { formatPauseEta, quotaPauseLines, resumedByLabel } from '../frontend/src/lib/quota-pause.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const QUOTA_ERR = '预扣费额度失败：余额不足'
const DAY = 24 * 60 * 60 * 1000

function createFakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  const ensure = (id, agent = 'hermes') => {
    if (!sessions.has(id)) sessions.set(id, { id, agent, running: false, messages: [] })
    return sessions.get(id)
  }
  return {
    runs,
    ensure,
    createSession({ agent = 'hermes' } = {}) {
      seq += 1
      const id = `sess-new-${seq}`
      ensure(id, agent)
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt, opts = {}) {
      const s = ensure(sessionId)
      s.running = true
      seq += 1
      const run = { sessionId, prompt: String(prompt), run_id: `run-${seq}`, configId: opts?.modelConfig?.id || '' }
      runs.push(run)
      return { run_id: run.run_id }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    finish(id) { const s = sessions.get(id); if (s) s.running = false },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

async function setup({ configs = 2, autoFallback = true, maxConcurrent = 2, quotaProbe = null } = {}) {
  const root = makeTempRoot('ic-k75-')
  const runtime = createFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    adapters: new Map(),
    defaultHarness: 'hermes-acp',
    log: quiet,
    quotaProbe,
  })
  const db = engine.db
  db.updateSettings({ maxConcurrentBuilds: maxConcurrent })
  const builder = db.getAgent('agent-builder')
  const modelConfigs = Array.from({ length: configs }, (_, i) => ({ id: `cfg-${i + 1}`, label: `C${i + 1}`, harness: 'hermes-acp', model: `m-${i + 1}` }))
  db.saveAgent({ ...builder, modelConfigs, autoFallback })
  const { project } = await engine.dispatchRpc('add-project', { name: 'k75', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  const card = async title => (await engine.orchestrator.createTodo({ projectId: project.id, title, kind: 'research', spec: title })).todo
  const coolAll = (category = 'quota_spent', failedAt = Date.now()) => {
    for (const cfg of db.getAgent('agent-builder').modelConfigs) {
      db.recordConfigCooldown({ agentId: 'agent-builder', configId: cfg.id, category, reason: QUOTA_ERR, failedAt })
    }
  }
  const close = () => { engine.dispose(); rmSync(root, { recursive: true, force: true }) }
  return { root, runtime, engine, db, o: engine.orchestrator, project, card, coolAll, close }
}

const events = t => (t.timeline || []).map(e => e.event)
const hasEvent = (t, needle) => events(t).some(e => e.includes(needle))

test('#75 全部配置额度冷却：startBuild 不起跑，卡保持 queued，时间线写暂停，get-state / 诊断透出暂停', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('A 全冷')
    ctx.coolAll()
    const res = await ctx.o.startBuild({ todoId: t.id })
    assert.equal(ctx.runtime.runs.length, 0, '全冷时不得起跑（旧实现会按首选配置强行起跑）')
    assert.equal(res.queued, true)
    assert.equal(res.quotaPaused, true)
    const cur = ctx.db.getTodo(t.id)
    assert.equal(cur.phase, 'queued', '被拦的卡保持 queued，不改成 failed')
    assert.ok(ctx.db.getTodoQueueItem(t.id), '卡留在 todo_queue')
    assert.ok(hasEvent(cur, '额度耗尽，暂停派发（等待恢复）'), `时间线有暂停记录：${events(cur).join(' | ')}`)

    // Re-gating the same card (drain / second start) does not duplicate the line.
    await ctx.o.startBuild({ todoId: t.id })
    const lines = events(ctx.db.getTodo(t.id)).filter(e => e.includes('额度耗尽，暂停派发'))
    assert.equal(lines.length, 1)

    const state = await ctx.engine.dispatchRpc('get-state', {})
    const snap = state.state || state
    assert.equal(snap.quotaPauses.length, 1)
    const p = snap.quotaPauses[0]
    assert.equal(p.agentId, 'agent-builder')
    assert.ok(p.reason.includes('余额不足'))
    assert.ok(p.untilMs > Date.now() + 5 * 3600_000 && p.untilMs <= Date.now() + 7 * 3600_000, '预计恢复时间 = 额度冷却到期（默认 6 小时）')
    assert.equal(p.queuedCount, 1)
    assert.equal(p.configCount, 2)

    const diag = await ctx.o.getDiagnostics()
    assert.equal(diag.quotaGate.paused, true)
    assert.equal(diag.quotaGate.queuedCount, 1)
    assert.equal(diag.quotaGate.history.length, 1)
    assert.equal(diag.quotaGate.history[0].resumedAt, 0)
  } finally { ctx.close() }
})

test('#75 部分冷不暂停：一个额度冷却 → 换到未冷配置起跑；额度 + 故障混合全冷 → 不暂停（沿用原起跑）', async () => {
  const ctx = await setup()
  try {
    ctx.db.recordConfigCooldown({ agentId: 'agent-builder', configId: 'cfg-1', category: 'quota_spent', reason: QUOTA_ERR })
    const a = await ctx.card('B 部分冷')
    const res = await ctx.o.startBuild({ todoId: a.id })
    assert.equal(res.queued, false)
    assert.equal(ctx.runtime.runs.length, 1)
    assert.equal(ctx.runtime.runs[0].configId, 'cfg-2', '换到未冷的 cfg-2')
    assert.equal(ctx.db.getTodo(a.id).phase, 'building')
    assert.equal(ctx.db.listActiveQuotaPauses().length, 0)

    ctx.db.recordConfigCooldown({ agentId: 'agent-builder', configId: 'cfg-2', category: 'rate_limited', reason: '429 Too Many Requests' })
    const b = await ctx.card('B2 混合全冷')
    const resB = await ctx.o.startBuild({ todoId: b.id })
    assert.equal(resB.queued, false, '只有额度类全冷才暂停')
    assert.equal(ctx.db.listActiveQuotaPauses().length, 0)
  } finally { ctx.close() }
})

test('#75 手动继续：清额度冷却 + 解除暂停 + 立即出队真的跑起来；审计记 resumed_by=user', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('C 继续')
    ctx.coolAll()
    // A non-quota cooldown row of the same agent must survive (only quota cooldowns are cleared).
    ctx.db.recordConfigCooldown({ agentId: 'agent-builder', configId: 'cfg-x', category: 'upstream_fault', reason: '502' })
    await ctx.o.startBuild({ todoId: t.id })
    assert.equal(ctx.runtime.runs.length, 0)

    const out = await ctx.engine.dispatchRpc('resume-quota-pause', { agentId: 'agent-builder' })
    assert.equal(out.resumed.length, 1)
    assert.equal(out.resumed[0].clearedCooldowns, 2)
    assert.equal(out.started, 1)
    assert.equal(ctx.runtime.runs.length, 1, '继续后真的起跑')
    const cur = ctx.db.getTodo(t.id)
    assert.equal(cur.phase, 'building')
    assert.ok(hasEvent(cur, '用户手动继续'))
    const left = ctx.db.listCooldownsForAgent('agent-builder')
    assert.deepEqual(left.map(c => c.category), ['upstream_fault'], '只清额度冷却')
    const [h] = ctx.db.listQuotaPauseHistory(5)
    assert.equal(h.resumedBy, 'user')
    assert.ok(h.resumedAt > 0)
    const diag = await ctx.o.getDiagnostics()
    assert.equal(diag.quotaGate.paused, false)
    assert.equal(diag.quotaGate.lastResume.by, 'user')
  } finally { ctx.close() }
})

test('#75 单卡额度类失败达上限 3 次：标 quota_blocked，不再自动重派；用户手动重跑解除', async () => {
  const ctx = await setup({ configs: 1 })
  try {
    const t = await ctx.card('D 三次')
    const fail = async () => {
      const run = ctx.runtime.runs.at(-1)
      ctx.runtime.finish(run.sessionId)
      await ctx.engine.handleRuntimeEvent({ type: 'run.failed', data: { sessionId: run.sessionId, runId: run.run_id, error: QUOTA_ERR } })
    }
    await ctx.o.startBuild({ todoId: t.id })
    for (let i = 1; i <= 2; i += 1) {
      await fail()
      const cur = ctx.db.getTodo(t.id)
      assert.equal(cur.quotaFailCount, i)
      assert.equal(cur.phase, 'queued', `第 ${i} 次：唯一配置进入额度冷却 → 卡回队列等恢复（不判 failed）`)
      assert.equal(ctx.db.listActiveQuotaPauses().length, 1)
      const runsBefore = ctx.runtime.runs.length
      await ctx.engine.dispatchRpc('resume-quota-pause', { agentId: 'agent-builder' })
      assert.equal(ctx.runtime.runs.length, runsBefore + 1, '继续后重跑')
    }
    await fail()
    const blocked = ctx.db.getTodo(t.id)
    assert.equal(blocked.quotaFailCount, 3)
    assert.ok(blocked.quotaBlockedAt > 0, '第 3 次标 quota_blocked')
    assert.equal(blocked.phase, 'failed')
    assert.equal(ctx.db.getTodoQueueItem(t.id), null, '不再回队列')
    assert.ok(hasEvent(blocked, '标记 quota_blocked'))

    // Automatic paths refuse; continuing the pause does not re-dispatch it.
    const runsBefore = ctx.runtime.runs.length
    await ctx.engine.dispatchRpc('resume-quota-pause', { agentId: 'agent-builder' })
    await assert.rejects(() => ctx.o.startBuild({ todoId: t.id, auto: true }), e => e.code === 'QUOTA_BLOCKED')
    await assert.rejects(() => ctx.o.startBuild({ todoId: t.id, caller: 'chief' }), e => e.code === 'QUOTA_BLOCKED')
    await assert.rejects(() => ctx.o.messageTodo({ todoId: t.id, note: '继续', caller: 'chief' }), e => e.code === 'QUOTA_BLOCKED')
    assert.equal(ctx.runtime.runs.length, runsBefore, '自动路径一次也没起跑')
    const diag = await ctx.o.getDiagnostics()
    assert.deepEqual(diag.quotaGate.blockedTodos.map(b => b.id), [t.id])

    // A user start lifts the mark.
    await ctx.o.startBuild({ todoId: t.id, caller: 'user' })
    const lifted = ctx.db.getTodo(t.id)
    assert.equal(lifted.quotaBlockedAt, 0)
    assert.equal(lifted.quotaFailCount, 0)
    assert.equal(ctx.runtime.runs.length, runsBefore + 1)
  } finally { ctx.close() }
})

test('#75 resume 后排队卡按原优先级出队：续跑行（优先级 1）先于启动行，同级 FIFO', async t => {
  const ctx = await setup({ maxConcurrent: 3 })
  try {
    const a = await ctx.card('E1 启动行')
    const b = await ctx.card('E2 启动行')
    const c = ctx.db.updateTodo((await ctx.card('E3 续聊')).id, { phase: 'review', sessionId: 'sess-c', agentId: 'agent-builder' })
    ctx.runtime.ensure('sess-c')
    ctx.coolAll()
    // 让 C 明确最后入队，只有续跑优先级才能让它先于 A、B 出队。
    let now = Date.now()
    const clock = t.mock.method(Date, 'now', () => now)
    await ctx.o.startBuild({ todoId: a.id })
    assert.deepEqual(ctx.db.listTodoQueue().map(q => q.todoId), [a.id])
    now += 1
    await ctx.o.startBuild({ todoId: b.id })
    assert.deepEqual(ctx.db.listTodoQueue().map(q => q.todoId), [a.id, b.id])
    now += 1
    await ctx.o.messageTodo({ todoId: c.id, note: 'CHAT-C 暂停期间的续聊' })
    clock.mock.restore()
    const queue = ctx.db.listTodoQueue()
    assert.deepEqual(queue.map(q => q.todoId), [c.id, a.id, b.id])
    assert.deepEqual(queue.map(q => q.priority), [1, 0, 0])
    assert.equal(ctx.runtime.runs.length, 0, '暂停期间续聊也只入队')
    assert.equal(ctx.db.getTodo(c.id).phase, 'queued')
    assert.ok(hasEvent(ctx.db.getTodo(c.id), '额度耗尽，暂停派发'))

    await ctx.engine.dispatchRpc('resume-quota-pause', {})
    // 提示词包含随机临时目录，其路径也可能带有 E1。按卡片实际绑定的会话识别出队次序。
    const bySession = new Map([
      ['sess-c', 'C'],
      [ctx.db.getTodo(a.id).sessionId, 'A'],
      [ctx.db.getTodo(b.id).sessionId, 'B'],
    ])
    assert.deepEqual(ctx.runtime.runs.map(r => bySession.get(r.sessionId)), ['C', 'A', 'B'])
    assert.ok(ctx.runtime.runs[0].prompt.includes('CHAT-C'))
    assert.ok(ctx.runtime.runs[1].prompt.includes(a.title))
    assert.ok(ctx.runtime.runs[2].prompt.includes(b.title))
  } finally { ctx.close() }
})

test('#75 自动解除：默认关不探测；开启后探测恢复 → 解除（resumed_by=auto_probe）；冷却到期 → 解除（cooldown_expired）', async () => {
  const calls = []
  let recovered = false
  const ctx = await setup({ quotaProbe: async ({ agent }) => { calls.push(agent.id); return { recovered, detail: recovered ? 'Hermes CLI:ready' : 'still empty' } } })
  try {
    const t = await ctx.card('F 自动')
    ctx.coolAll()
    await ctx.o.startBuild({ todoId: t.id })
    const pausedAt = ctx.db.listActiveQuotaPauses()[0].pausedAt

    await ctx.engine.tickQuotaGate(pausedAt + DAY)
    assert.equal(calls.length, 0, '默认关：不探测')

    ctx.db.updateSettings({ quotaAutoResume: true, quotaProbeIntervalMs: 60_000 })
    await ctx.engine.tickQuotaGate(pausedAt + 30_000)
    assert.equal(calls.length, 0, '未到探测间隔')
    let r = await ctx.engine.tickQuotaGate(pausedAt + 61_000)
    assert.equal(calls.length, 1)
    assert.deepEqual(r.resumed, [], '探测未恢复则保持暂停')
    assert.equal(ctx.runtime.runs.length, 0)
    recovered = true
    r = await ctx.engine.tickQuotaGate(pausedAt + 122_000)
    assert.deepEqual(r.resumed, ['agent-builder'])
    assert.equal(ctx.runtime.runs.length, 1, '自动解除后出队起跑')
    assert.equal(ctx.db.listQuotaPauseHistory(1)[0].resumedBy, 'auto_probe')
    assert.ok(hasEvent(ctx.db.getTodo(t.id), '额度探测显示已恢复'))

    // Cooldown expiry: a new pause whose cooldowns ran out is closed by the tick.
    const t2 = await ctx.card('F2 到期')
    ctx.db.updateSettings({ quotaAutoResume: false })
    ctx.coolAll()
    ctx.runtime.finish(ctx.runtime.runs[0].sessionId)
    await ctx.o.cancelBuild({ todoId: t.id, drain: false })
    await ctx.o.startBuild({ todoId: t2.id })
    assert.equal(ctx.db.getTodo(t2.id).phase, 'queued')
    ctx.db.db.prepare('UPDATE config_cooldowns SET failed_at = ? WHERE agent_id = ?').run(Date.now() - 8 * DAY, 'agent-builder')
    r = await ctx.engine.tickQuotaGate()
    assert.deepEqual(r.expired, ['agent-builder'])
    assert.equal(ctx.db.listQuotaPauseHistory(1)[0].resumedBy, 'cooldown_expired')
    assert.equal(ctx.db.getTodo(t2.id).phase, 'building')
  } finally { ctx.close() }
})

test('#75 按 Agent 暂停：被暂停 Agent 的排队卡留在原位，不挡住其他 Agent 的排队卡出队', async () => {
  const ctx = await setup({ maxConcurrent: 1 })
  try {
    ctx.db.saveAgent({ id: 'agent-b2', name: '二号主程', role: 'builder', harness: 'hermes-acp', autoFallback: true, modelConfigs: [{ id: 'cfg-z', harness: 'hermes-acp' }] })
    const mk = async (title, agentId) => (await ctx.o.createTodo({ projectId: ctx.project.id, title, kind: 'research', spec: title, agentId })).todo
    const x = await mk('X 占位（二号）', 'agent-b2')
    await ctx.o.startBuild({ todoId: x.id })
    assert.equal(ctx.runtime.runs.length, 1)
    const p = await mk('P 暂停 Agent 的卡（先排）', 'agent-builder')
    await ctx.o.startBuild({ todoId: p.id }) // slot full → queued (start row)
    await new Promise(r => setTimeout(r, 5))
    const q = await mk('Q 二号的卡（后排）', 'agent-b2')
    await ctx.o.startBuild({ todoId: q.id })
    ctx.coolAll() // agent-builder now paused; agent-b2 untouched
    assert.deepEqual(ctx.db.listTodoQueue().map(r => r.todoId), [p.id, q.id])

    const run = ctx.runtime.runs[0]
    ctx.runtime.finish(run.sessionId)
    await ctx.engine.handleRuntimeEvent({ type: 'run.failed', data: { sessionId: run.sessionId, runId: run.run_id, error: 'merge conflict in worktree' } })
    assert.equal(ctx.runtime.runs.length, 2, '名额释放后二号主程的 Q 出队起跑')
    assert.equal(ctx.db.getTodo(q.id).phase, 'building')
    assert.equal(ctx.db.getTodo(p.id).phase, 'queued')
    assert.deepEqual(ctx.db.listTodoQueue().map(r => r.todoId), [p.id], 'P 留在队列原位')
    assert.ok(hasEvent(ctx.db.getTodo(p.id), '额度耗尽，暂停派发'))
  } finally { ctx.close() }
})

test('#75 前端横幅文案：每个暂停 Agent 一行，北京时间 24 小时制 ETA；无暂停时不渲染；横幅样式只用 token', () => {
  assert.deepEqual(quotaPauseLines([]), [])
  assert.deepEqual(quotaPauseLines([{ agentId: 'a', resumedAt: 5 }]), [], '已解除的不显示')
  const untilMs = Date.UTC(2026, 11, 18, 16, 5) // 2026-12-19 00:05 Asia/Shanghai
  const [line] = quotaPauseLines([{ agentId: 'agent-builder', agentName: '主程', queuedCount: 4, untilMs, reason: QUOTA_ERR }])
  assert.equal(line.title, '主程 额度耗尽，已暂停派发')
  assert.equal(line.queuedText, '4 张卡排队中')
  assert.equal(formatPauseEta(untilMs), '12/19 00:05')
  assert.equal(line.etaText, '预计 12/19 00:05 自动恢复')
  assert.equal(resumedByLabel('user'), '用户手动继续')
  assert.equal(resumedByLabel('auto_probe'), '额度探测自动解除')
  assert.equal(resumedByLabel('cooldown_expired'), '冷却到期自动解除')

  const css = readFileSync(new URL('../frontend/src/styles/app.css', import.meta.url), 'utf8')
  const start = css.indexOf('/* #75 Quota pause warning banner')
  const end = css.indexOf('/* #39 Slim single-row workbench quota strip')
  assert.ok(start >= 0 && end > start)
  const block = css.slice(start, end)
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(block), false, '横幅样式不得写死颜色字面量')
  assert.ok(block.includes('var(--status-warn-bg)') && block.includes('var(--status-warn)'))
})
