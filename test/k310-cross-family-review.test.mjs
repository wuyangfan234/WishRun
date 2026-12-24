// @tier integration @area todos merge
// #310 Reviewer cross-family switch and review routing notice.
//  - failover: the switch (default on) keeps the #251 soft preference; off → configured order on every path
//    (start, cooling, quota, failover); an explicit pin wins either way; agents without the field read as on
//  - db: agents.cross_family_review migration, default on, save/keep round trip, MCP configure_agent / list_agents
//  - orchestrator: review start, failover and kernel re-dispatch obey the switch; the `review.start` timeline entry
//    and `review.routing` carry stable facts the UI reads; builders are untouched
//  - frontend/src/lib/review-routing.js: one short notice per routing record, zh and en
//  - the model the engine reports wins over the configured one in every notice, with the family read from the report;
//    the timeline labels the plan (review.start) and the actual result (review.model) apart; the pick is unchanged
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { createCoreEngine } from '../src/core/index.mjs'
import { buildReviewRecord } from '../src/core/review-settlement.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import {
  crossFamilyReviewEnabled,
  describeStartPick,
  normalizeModelConfigs,
  pickStartConfig,
  selectNextFallbackConfig,
} from '../src/core/failover.mjs'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import {
  activeReviewRouting,
  describeReviewRouting,
  describeActualReview,
  latestReviewStartRouting,
  reviewRoutingSentence,
  reviewTimelineNotices,
  verdictReviewRouting,
} from '../frontend/src/lib/review-routing.js'
import { tempDir } from './helpers/temp-dir.mjs'

const execFileAsync = promisify(execFile)
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const NOW = 1_760_000_000_000

const REVIEW_CONFIGS = [
  { id: 'rev-codex', label: '审查 Codex', harness: 'codex-acp', model: 'gpt-6.3-astra' },
  { id: 'rev-codex-mini', label: '审查 Codex Mini', harness: 'codex-acp', model: 'gpt-6.3-mini' },
  { id: 'rev-claude', label: '审查 Claude', harness: 'claude-acp', model: 'claude-opus-5.5' },
]
const reviewerAgent = extra => ({
  harness: 'codex-acp',
  modelCooldownMinutes: 60,
  quotaCooldownMinutes: 360,
  modelConfigs: normalizeModelConfigs(REVIEW_CONFIGS),
  ...extra,
})

// ── failover ────────────────────────────────────────────────────────────────────────────────────

test('#310 failover：开关缺省/开启保持 #251 跨家族软偏好，关闭后同家族也按配置首选', () => {
  assert.equal(crossFamilyReviewEnabled({}), true, '旧数据缺字段视为开启')
  assert.equal(crossFamilyReviewEnabled(null), true)
  assert.equal(crossFamilyReviewEnabled({ crossFamilyReview: true }), true)
  assert.equal(crossFamilyReviewEnabled({ crossFamilyReview: false }), false)

  for (const agent of [reviewerAgent(), reviewerAgent({ crossFamilyReview: true })]) {
    const pick = pickStartConfig({ agent, avoidFamily: 'openai', nowMs: NOW })
    assert.equal(pick.config.id, 'rev-claude')
    assert.equal(pick.reason, 'cross-family')
    assert.deepEqual(pick.crossFamily, { status: 'selected', buildFamily: 'openai', preferredFamily: 'openai', selectedFamily: 'anthropic' })
  }

  const off = reviewerAgent({ crossFamilyReview: false })
  const pick = pickStartConfig({ agent: off, avoidFamily: 'openai', nowMs: NOW })
  assert.equal(pick.config.id, 'rev-codex', '关闭后构建与首选同属 openai 仍用首选')
  assert.equal(pick.reason, '', '按首选起跑，不写路由说明')
  assert.deepEqual(pick.crossFamily, { status: 'disabled', buildFamily: 'openai', preferredFamily: 'openai', selectedFamily: 'openai' })
  assert.equal(describeStartPick(pick, 3600_000), '')

  // No build family known: the switch changes nothing and adds nothing.
  assert.deepEqual(
    pickStartConfig({ agent: off, nowMs: NOW }),
    pickStartConfig({ agent: reviewerAgent(), nowMs: NOW }),
  )
  assert.equal(pickStartConfig({ agent: off, nowMs: NOW }).crossFamily, undefined)
})

test('#310 failover：关闭后冷却/额度跳过按配置顺序，开启仍优先异家族；显式 pin 两种状态都不被覆盖', () => {
  const on = reviewerAgent()
  const off = reviewerAgent({ crossFamilyReview: false })
  const codexCooling = [{ configId: 'rev-codex', category: 'rate_limited', failedAt: NOW - 60_000 }]

  const coolOff = pickStartConfig({ agent: off, avoidFamily: 'openai', cooldowns: codexCooling, nowMs: NOW })
  assert.equal(coolOff.config.id, 'rev-codex-mini', '关闭：首选冷却时按顺序取下一条（同家族也可）')
  assert.equal(coolOff.reason, 'skipped')
  assert.equal(coolOff.crossFamily?.status, 'disabled')
  assert.equal(coolOff.crossFamily?.selectedFamily, 'openai')
  assert.match(describeStartPick(coolOff, 3600_000), /跨家族审查已关闭，按配置顺序/)

  const coolOn = pickStartConfig({ agent: on, avoidFamily: 'openai', cooldowns: codexCooling, nowMs: NOW })
  assert.equal(coolOn.config.id, 'rev-claude', '开启：首选冷却时仍优先异家族')
  assert.equal(coolOn.crossFamily?.status, 'selected')

  const exhausted = [{
    id: 'qp-codex', provider: 'codex', label: 'Codex 订阅', harness: 'codex-acp', enabled: true,
    status: { status: 'ok', exhausted: true, checkedAt: NOW - 60_000, windows: [] },
  }]
  const quotaOff = pickStartConfig({ agent: reviewerAgent({ crossFamilyReview: false, modelConfigs: normalizeModelConfigs([REVIEW_CONFIGS[0], REVIEW_CONFIGS[2], { id: 'rev-ds', harness: 'hermes-acp', provider: 'deepseek', model: 'deepseek-v4' }]) }), avoidFamily: 'openai', quotaSnapshots: exhausted, nowMs: NOW })
  assert.equal(quotaOff.config.id, 'rev-claude', '关闭：首选额度耗尽按顺序取下一条健康线路')
  assert.equal(quotaOff.reason, 'quota-exhausted-skipped')
  assert.equal(quotaOff.crossFamily?.status, 'disabled')

  for (const agent of [on, off]) {
    const pinned = pickStartConfig({ agent, preferredConfigId: 'rev-codex', explicit: true, avoidFamily: 'openai', nowMs: NOW })
    assert.equal(pinned.config.id, 'rev-codex', '显式 pin 优先')
    assert.equal(pinned.reason, '')
    assert.equal(pinned.crossFamily, undefined)
  }
})

test('#310 failover：故障转移 selectNextFallbackConfig 同样遵守开关', () => {
  const on = selectNextFallbackConfig({ agent: reviewerAgent(), failedConfigId: 'rev-codex', avoidFamily: 'openai', nowMs: NOW })
  assert.equal(on.config.id, 'rev-claude', '开启：故障后优先异家族')
  const off = selectNextFallbackConfig({ agent: reviewerAgent({ crossFamilyReview: false }), failedConfigId: 'rev-codex', avoidFamily: 'openai', nowMs: NOW })
  assert.equal(off.config.id, 'rev-codex-mini', '关闭：故障后按配置顺序')
  const offTried = selectNextFallbackConfig({ agent: reviewerAgent({ crossFamilyReview: false }), failedConfigId: 'rev-codex-mini', avoidFamily: 'openai', excludeConfigIds: ['rev-codex'], nowMs: NOW })
  assert.equal(offTried.config.id, 'rev-claude')
})

// ── db ──────────────────────────────────────────────────────────────────────────────────────────

test('#310 db：cross_family_review 幂等加列，旧库缺列视为开启，保存关闭可持久、无关保存保留原值', t => {
  const { root } = tempDir(t, 'ic-k310-db-')
  const dataDir = join(root, 'data')
  let db = openCoreDb({ dataDir, workspaceDir: join(root, 'ws') })
  assert.equal(db.getAgent('agent-reviewer').crossFamilyReview, true, '内置审查官默认开启')
  const custom = db.saveAgent({ name: '新审查官', role: 'reviewer', harness: 'codex-acp' })
  assert.equal(custom.crossFamilyReview, true, '新建 Agent 默认开启')
  db.close()

  // An older database: the column does not exist yet.
  const raw = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
  raw.exec('ALTER TABLE agents DROP COLUMN cross_family_review')
  assert.equal(raw.prepare('PRAGMA table_info(agents)').all().some(c => c.name === 'cross_family_review'), false)
  raw.close()

  db = openCoreDb({ dataDir, workspaceDir: join(root, 'ws') })
  try {
    assert.equal(db.getAgent('agent-reviewer').crossFamilyReview, true, '迁移后旧行读作开启')
    assert.equal(db.getAgent(custom.id).crossFamilyReview, true)
    const off = db.saveAgent({ ...db.getAgent('agent-reviewer'), crossFamilyReview: false })
    assert.equal(off.crossFamilyReview, false)
    assert.equal(db.getAgent('agent-reviewer').crossFamilyReview, false)
    const renamed = db.saveAgent({ id: 'agent-reviewer', name: '改名审查官' })
    assert.equal(renamed.crossFamilyReview, false, '不带字段的保存保留原值')
    assert.equal(db.saveAgent({ id: 'agent-reviewer', crossFamilyReview: null }).crossFamilyReview, false, 'null 视为未传')
    assert.equal(db.saveAgent({ id: 'agent-reviewer', crossFamilyReview: true }).crossFamilyReview, true)
    assert.equal(db.listAgents().find(a => a.id === 'agent-reviewer').crossFamilyReview, true)
  } finally {
    db.close()
  }
  // Reopening is idempotent.
  db = openCoreDb({ dataDir, workspaceDir: join(root, 'ws') })
  try {
    assert.equal(db.getAgent('agent-reviewer').crossFamilyReview, true)
  } finally {
    db.close()
  }
})

// ── orchestrator ────────────────────────────────────────────────────────────────────────────────

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], { cwd })
  return String(stdout || '').trim()
}

function makeFakeRuntime() {
  let seq = 0
  const sessions = new Map()
  const runs = []
  return {
    runs,
    createSession({ title, agent, cwd, modelConfig, role } = {}) {
      const id = `sess-${++seq}`
      sessions.set(id, { id, title, agent, cwd, modelConfig, role, running: false, messages: [] })
      return { id }
    },
    getSession(id) {
      const s = sessions.get(id)
      return s ? { id: s.id, title: s.title, agent: s.agent, cwd: s.cwd, role: s.role, is_running: s.running, has_output: true, open_tools: 0 } : null
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    hasLiveSession: id => sessions.has(id),
    setSessionModelConfig(id, cfg) { const s = sessions.get(id); if (s) s.modelConfig = cfg },
    run(sessionId, prompt, opts = {}) {
      const s = sessions.get(sessionId)
      if (!s) throw new Error(`missing session ${sessionId}`)
      s.running = true
      const run_id = `run-${++seq}`
      runs.push({ sessionId, run_id, role: s.role, configId: opts?.modelConfig?.id || s.modelConfig?.id || '', modelConfig: opts?.modelConfig || s.modelConfig || null, prompt })
      return { run_id }
    },
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    complete(id, text) { const s = sessions.get(id); if (s) { s.running = false; s.messages.push({ role: 'assistant', content: text }) } },
    fail(id) { const s = sessions.get(id); if (s) s.running = false },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

async function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k310-e2e-')
  const now = NOW
  const runtime = makeFakeRuntime()
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath, { recursive: true })
  await git(repoPath, ['init', '-b', 'main'])
  await git(repoPath, ['config', 'user.name', 'WishRun Test'])
  await git(repoPath, ['config', 'user.email', 'test@example.com'])
  writeFileSync(join(repoPath, 'app.mjs'), 'export const version = 1\n')
  await git(repoPath, ['add', '-A'])
  await git(repoPath, ['commit', '-m', 'chore: initial'])

  const engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(),
    defaultHarness: 'codex-acp', clock: () => now, log: quiet,
    quotaExhaustionProbe: async () => ({ exhausted: false, detail: 'stub' }),
  })
  defer(() => engine.dispose())
  const { db } = engine
  db.updateSettings({ maxConcurrentBuilds: 4 })
  db.saveAgent({
    ...db.getAgent('agent-builder'), harness: 'codex-acp', autoFallback: true,
    modelConfigs: [{ id: 'bld-codex', label: '主程 Codex', harness: 'codex-acp', model: 'gpt-6.3-codex' }],
  })
  db.saveAgent({ ...db.getAgent('agent-reviewer'), harness: 'codex-acp', autoFallback: true, modelConfigs: REVIEW_CONFIGS })
  const { project } = await engine.dispatchRpc('add-project', {
    name: 'k310-e2e', repoPath, defaultBranch: 'main', ownerAgentId: 'agent-builder', reviewerAgentId: 'agent-reviewer',
    testCommand: '', autoMergeAfterReview: false,
  })
  const o = engine.orchestrator
  const completeLast = async text => {
    const run = runtime.runs.at(-1)
    runtime.complete(run.sessionId, text)
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run.sessionId, runId: run.run_id, model: run.modelConfig?.model || '' } })
  }
  const builtCard = async title => {
    const todo = (await o.createTodo({ projectId: project.id, title, kind: 'code', spec: '实现功能' })).todo
    const started = await o.startBuild({ todoId: todo.id })
    assert.equal(started.configId, 'bld-codex', '构建模型属 openai 家族')
    writeFileSync(join(db.getTodo(todo.id).worktreePath, `${todo.id}.mjs`), 'export const v = 1\n')
    await completeLast('已完成。')
    assert.equal(db.getTodo(todo.id).phase, 'review')
    return todo
  }
  const startEntry = todoId => (db.getTodo(todoId).timeline || []).filter(e => e?.kind === 'review.start').at(-1)
  return { engine, db, o, runtime, completeLast, builtCard, startEntry }
}

test('#310 E2E：开关默认开启时跨家族审查行为不变，路由事实写入 review.start 与审查结论', async t => {
  const ctx = await setup(t)
  const todo = await ctx.builtCard('default on')
  const rev = await ctx.o.runIndependentReview({ todoId: todo.id, caller: 'chief' })
  assert.equal(ctx.runtime.runs.at(-1).configId, 'rev-claude')
  assert.equal(rev.startPick?.reason, 'cross-family')

  const entry = ctx.startEntry(todo.id)
  assert.ok(entry, '启动独立审查条目带 kind=review.start')
  assert.match(entry.event, /^启动独立审查：/, '原有时间线文案不变')
  assert.equal(entry.routing.note, undefined, '时间线条目不重复长说明')
  assert.deepEqual(
    { ...entry.routing, crossFamily: entry.routing.crossFamily?.status },
    {
      reason: 'cross-family', configId: 'rev-claude', preferredConfigId: 'rev-codex', buildFamily: 'openai',
      reviewerFamily: 'anthropic', crossFamily: 'selected', crossFamilyReview: true, primaryConfigId: 'rev-codex',
      buildModel: 'gpt-6.3-codex', reviewerModel: 'claude-opus-5.5',
    },
  )
  assert.ok((ctx.db.getTodo(todo.id).timeline || []).some(e => e.kind === 'routing.pick' && e.routingReason === 'cross-family'), '#251 routing.pick 仍在')
  assert.deepEqual(activeReviewRouting(ctx.db.getTodo(todo.id)), entry.routing)

  await ctx.completeLast('没问题。\nVERDICT: APPROVED')
  const done = ctx.db.getTodo(todo.id)
  assert.equal(done.review?.verdict, 'APPROVED')
  assert.equal(done.review?.routing?.reason, 'cross-family')
  assert.equal(done.review?.routing?.crossFamilyReview, true)
  assert.equal(done.review?.routing?.primaryConfigId, 'rev-codex')
  assert.match(done.review?.routing?.note || '', /跨家族审查软偏好/)
  assert.equal(activeReviewRouting(done), null, '审查结束后不再当作进行中')
  assert.deepEqual(verdictReviewRouting(done), done.review.routing)
})

test('#310 E2E：关闭后同家族按首选；故障转移、内核重派与显式 pin 都遵守开关；构建不受影响', async t => {
  const ctx = await setup(t)
  ctx.db.saveAgent({ ...ctx.db.getAgent('agent-reviewer'), crossFamilyReview: false })
  ctx.db.saveAgent({ ...ctx.db.getAgent('agent-builder'), crossFamilyReview: false })

  // Start: same family as the build, still the first choice.
  const a = await ctx.builtCard('switch off')
  const revA = await ctx.o.runIndependentReview({ todoId: a.id, caller: 'chief' })
  assert.equal(ctx.runtime.runs.at(-1).configId, 'rev-codex')
  assert.equal(revA.startPick?.reason, '')
  assert.equal(revA.startPick?.crossFamily?.status, 'disabled')
  const entryA = ctx.startEntry(a.id)
  assert.equal(entryA.routing.crossFamilyReview, false)
  assert.equal(entryA.routing.crossFamily?.status, 'disabled')
  assert.equal(entryA.routing.configId, 'rev-codex')
  assert.equal((ctx.db.getTodo(a.id).timeline || []).some(e => e.kind === 'routing.pick'), false, '按首选起跑不写 routing.pick')

  // Failover: HTTP 503 on the first choice → next config in order (same family), marked as failover.
  const failRun = ctx.runtime.runs.at(-1)
  ctx.runtime.fail(failRun.sessionId)
  await ctx.engine.handleRuntimeEvent({ type: 'run.failed', data: { sessionId: failRun.sessionId, runId: failRun.run_id, error: 'HTTP 503 Service Unavailable' } })
  assert.equal(ctx.runtime.runs.at(-1).configId, 'rev-codex-mini', '关闭：故障转移按配置顺序')
  const failoverEntry = ctx.startEntry(a.id)
  assert.equal(failoverEntry.routing.failover, true)
  assert.equal(failoverEntry.routing.explicit, true)
  assert.equal(failoverEntry.routing.configId, 'rev-codex-mini')
  await ctx.completeLast('需要补测试。\nVERDICT: CHANGES_REQUESTED')
  assert.equal(ctx.db.getTodo(a.id).review?.routing?.failover, true)

  // Kernel re-dispatch (restart resume uses this path) with the first choice cooling: configured order again.
  const b = await ctx.builtCard('kernel resume')
  await ctx.o.runIndependentReview({ todoId: b.id, caller: 'kernel' })
  assert.equal(ctx.runtime.runs.at(-1).configId, 'rev-codex-mini', 'rev-codex 冷却中，关闭时按顺序取 rev-codex-mini')
  assert.equal(ctx.startEntry(b.id).routing.reason, 'skipped')
  assert.equal(ctx.startEntry(b.id).routing.crossFamily?.status, 'disabled')
  await ctx.completeLast('VERDICT: APPROVED')

  // Switch back on: same card, cross-family again (the cooling first choice is skipped either way).
  ctx.db.saveAgent({ id: 'agent-reviewer', crossFamilyReview: true })
  await ctx.o.runIndependentReview({ todoId: b.id, caller: 'kernel' })
  assert.equal(ctx.runtime.runs.at(-1).configId, 'rev-claude')
  assert.equal(ctx.startEntry(b.id).routing.crossFamilyReview, true)
  await ctx.completeLast('VERDICT: APPROVED')

  // Explicit pin wins while on.
  const c = await ctx.builtCard('explicit pin')
  await ctx.o.runIndependentReview({ todoId: c.id, caller: 'chief', configId: 'rev-codex-mini', explicitConfig: true })
  assert.equal(ctx.runtime.runs.at(-1).configId, 'rev-codex-mini')
  assert.equal(ctx.startEntry(c.id).routing.explicit, true)
  assert.equal(ctx.startEntry(c.id).routing.failover, undefined)
})

test('#310 E2E：引擎实际回报的模型与配置不同（不支持切换 / 默认模型），展示以实际为准、家族按实际判定，计划与选模不变', async t => {
  const ctx = await setup(t)
  const reportApplied = async modelState => {
    const run = ctx.runtime.runs.at(-1)
    await ctx.engine.handleRuntimeEvent({ type: 'chat.model.applied', data: { session_id: run.sessionId, run_id: run.run_id, model_state: modelState } })
  }
  const completeAs = async (text, model) => {
    const run = ctx.runtime.runs.at(-1)
    ctx.runtime.complete(run.sessionId, text)
    await ctx.engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run.sessionId, runId: run.run_id, model } })
  }
  const staged = timeline => reviewTimelineNotices(timeline).filter(Boolean).map(n => [n.stage, n.text, n.detail])

  // 1. Fallback route configured as claude-opus-5.5; the engine cannot switch and keeps claude-sonnet-4-6.
  const a = await ctx.builtCard('engine kept sonnet')
  await ctx.o.runIndependentReview({ todoId: a.id, caller: 'chief' })
  assert.equal(ctx.runtime.runs.at(-1).configId, 'rev-claude', '选模策略不变：仍跨家族选 rev-claude')
  await reportApplied({ ok: true, applied: false, unsupported: true, requestedModel: 'claude-opus-5.5', actualModelId: 'claude-sonnet-4-6', reason: '引擎不支持切换模型' })
  const reviewingA = ctx.db.getTodo(a.id)
  const planA = ctx.startEntry(a.id).routing
  assert.equal(planA.reviewerModel, 'claude-opus-5.5', 'review.start 保留启动时的计划模型')
  assert.equal(planA.reviewerFamily, 'anthropic')
  assert.equal(planA.reason, 'cross-family', '保留启动时的选路原因')
  const actualA = reviewingA.timeline.filter(e => e?.kind === 'review.model').at(-1)
  assert.match(actualA.event, /^审查会话 — 模型切换未生效（引擎不支持）/, '原有时间线文案不变')
  assert.equal(actualA.actualModel, 'claude-sonnet-4-6')
  assert.equal(actualA.actualFamily, 'anthropic')
  assert.equal(reviewingA.reviewModelState?.actualModelId, 'claude-sonnet-4-6', '当前模型显示 Sonnet')
  const crossSonnet = '跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 claude-sonnet-4-6（anthropic，来自备选线路）'
  const plannedOpus = '原计划 claude-opus-5.5（anthropic），以引擎实际回报为准'
  assert.deepEqual(
    describeReviewRouting(activeReviewRouting(reviewingA), { reviewModel: reviewingA.reviewModelState.actualModelId }),
    { kind: 'cross', stage: '', text: crossSonnet, detail: plannedOpus },
    '审查模型框：以实际回报的 Sonnet 为准，并点出原计划',
  )
  assert.deepEqual(staged(reviewingA.timeline), [
    ['计划选模', '跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 claude-opus-5.5（anthropic，来自备选线路）', ''],
    ['实际生效', '审查 claude-sonnet-4-6（anthropic）', plannedOpus],
  ], '时间线区分计划选模与实际生效')
  await completeAs('没问题。\nVERDICT: APPROVED', 'claude-sonnet-4-6')
  const doneA = ctx.db.getTodo(a.id)
  assert.equal(doneA.review.reviewerModel, 'claude-sonnet-4-6')
  assert.equal(doneA.review.routing.reviewerModel, 'claude-opus-5.5', '结论里的路由仍是计划')
  assert.equal(doneA.review.routing.reason, 'cross-family')
  assert.equal(doneA.review.routing.actualModel, 'claude-sonnet-4-6')
  assert.equal(doneA.review.routing.actualFamily, 'anthropic')
  assert.deepEqual(
    describeReviewRouting(verdictReviewRouting(doneA), { reviewModel: doneA.review.reviewerModel }),
    { kind: 'cross', stage: '', text: crossSonnet, detail: plannedOpus },
  )

  // 2. Default model (no name) on a harness read as google; the engine actually runs Claude → anthropic, never google.
  ctx.db.saveAgent({
    ...ctx.db.getAgent('agent-reviewer'),
    modelConfigs: [REVIEW_CONFIGS[0], { id: 'rev-default', label: '审查 默认模型', harness: 'antigravity-cli', model: '' }],
  })
  const b = await ctx.builtCard('default model')
  await ctx.o.runIndependentReview({ todoId: b.id, caller: 'chief' })
  assert.equal(ctx.runtime.runs.at(-1).configId, 'rev-default')
  const planB = ctx.startEntry(b.id).routing
  assert.equal(planB.reviewerModel, '')
  assert.equal(planB.reviewerFamily, 'google', '启动时只能按引擎猜家族')
  await reportApplied({ ok: true, applied: false, skipped: true, actualModelId: 'claude-sonnet-4-6' })
  const reviewingB = ctx.db.getTodo(b.id)
  assert.equal(reviewingB.timeline.filter(e => e?.kind === 'review.model').at(-1).actualFamily, 'anthropic')
  const crossDefault = '跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 claude-sonnet-4-6（anthropic，来自备选线路）'
  assert.deepEqual(
    describeReviewRouting(activeReviewRouting(reviewingB), { reviewModel: reviewingB.reviewModelState?.actualModelId }),
    { kind: 'cross', stage: '', text: crossDefault, detail: '' },
  )
  assert.deepEqual(staged(reviewingB.timeline), [
    ['计划选模', '跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 引擎默认模型（google，来自备选线路）', ''],
    ['实际生效', '审查 claude-sonnet-4-6（anthropic）', ''],
  ])
  await completeAs('VERDICT: APPROVED', 'claude-sonnet-4-6')
  const doneB = ctx.db.getTodo(b.id)
  assert.equal(doneB.review.routing.reviewerFamily, 'google', '计划家族原样保留')
  assert.equal(doneB.review.routing.actualFamily, 'anthropic')
  const verdictB = describeReviewRouting(verdictReviewRouting(doneB), { reviewModel: doneB.review.reviewerModel })
  assert.equal(verdictB.text, crossDefault)
  assert.doesNotMatch(reviewRoutingSentence(verdictB), /google/)
})

test('#310 结论记录：#310 路由补写实际模型与家族，计划原样保留；#310 之前的路由记录不变', () => {
  const parsed = { verdict: 'APPROVED', explicit: true, summary: 'ok', summaryFullChars: 2, summaryTruncated: false }
  const plan = { reason: 'cross-family', configId: 'rev-claude', primaryConfigId: 'rev-codex', reviewerModel: 'claude-opus-5.5', reviewerFamily: 'anthropic' }
  const record = routing => buildReviewRecord({
    parsed, active: { agentId: 'rev', handoff: null, routing }, reviewerModel: 'claude-sonnet-4-6', headSha: 'a'.repeat(40), reviewedAt: 1, stale: false, binding: {},
  })
  assert.deepEqual(record(plan).routing, { ...plan, actualModel: 'claude-sonnet-4-6', actualFamily: 'anthropic' })
  assert.deepEqual(record({ primaryConfigId: 'rev-codex', reviewerModel: '' }).routing, { primaryConfigId: 'rev-codex', reviewerModel: '', actualModel: 'claude-sonnet-4-6', actualFamily: 'anthropic' }, '按首选起跑也记录')
  assert.deepEqual(record({ reason: 'cross-family', crossFamily: { status: 'selected' } }).routing, { reason: 'cross-family', crossFamily: { status: 'selected' } }, '#251 时代记录不变')
  assert.equal(record(null).routing, undefined)
  const unreported = buildReviewRecord({ parsed, active: { agentId: 'rev', routing: plan }, reviewerModel: '', headSha: '', reviewedAt: 1, stale: false, binding: {} })
  assert.deepEqual(unreported.routing, plan, '没有回报时不臆造实际模型')
})

test('#310 MCP：configure_agent 可写 cross_family_review，list_agents 返回 crossFamilyReview', async t => {
  const ctx = await setup(t)
  const tool = name => ctx.engine.tools.get(name)
  assert.equal(tool('configure_agent').inputSchema.properties.cross_family_review.type, 'boolean')
  const out = await tool('configure_agent').execute({ agent_id: 'agent-reviewer', cross_family_review: false })
  assert.equal(out.ok, true)
  assert.equal(out.data.agent.crossFamilyReview, false)
  const { agents } = (await tool('list_agents').execute({})).data
  assert.equal(agents.find(a => a.id === 'agent-reviewer').crossFamilyReview, false)
  assert.equal(agents.find(a => a.id === 'agent-builder').crossFamilyReview, true)
  await tool('configure_agent').execute({ agent_id: 'agent-reviewer', name: '审查官' })
  assert.equal(ctx.db.getAgent('agent-reviewer').crossFamilyReview, false, '不带参数不改开关')
})

// ── frontend notice ─────────────────────────────────────────────────────────────────────────────

const storage = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) } }

test('#310 前端：路由说明逐类生成简短中英文案，旧记录不臆测', () => {
  const store = storage()
  const cross = { reason: 'cross-family', configId: 'rev-claude', preferredConfigId: 'rev-codex', primaryConfigId: 'rev-codex', buildFamily: 'openai', reviewerFamily: 'anthropic', crossFamily: { status: 'selected', buildFamily: 'openai', selectedFamily: 'anthropic' }, crossFamilyReview: true, buildModel: 'gpt-6.3-codex', reviewerModel: 'custom:demo:claude-opus-5.5' }
  const preferredOff = { reason: '', configId: 'rev-codex', preferredConfigId: 'rev-codex', primaryConfigId: 'rev-codex', buildFamily: 'openai', reviewerFamily: 'openai', crossFamily: { status: 'disabled' }, crossFamilyReview: false, reviewerModel: 'gpt-6.3-astra' }
  try {
    writeLocale('zh', store)
    assert.deepEqual(describeReviewRouting(cross), {
      kind: 'cross', stage: '', text: '跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 claude-opus-5.5（anthropic，来自备选线路）', detail: '',
    })
    const off = describeReviewRouting(preferredOff)
    assert.deepEqual(off, { kind: 'disabled', stage: '', text: '按配置首选审查模型：gpt-6.3-astra', detail: '跨家族审查已关闭' })
    assert.equal(reviewRoutingSentence(off), '按配置首选审查模型：gpt-6.3-astra（跨家族审查已关闭）')
    assert.equal(describeReviewRouting({ configId: 'a', primaryConfigId: 'a', crossFamilyReview: true }, { reviewModel: 'x-model' }).text, '按配置首选审查模型：x-model')
    assert.equal(describeReviewRouting({ configId: 'a', primaryConfigId: 'a' }).text, '按配置首选审查模型：引擎默认模型')
    assert.deepEqual(describeReviewRouting({ ...preferredOff, crossFamily: { status: 'matched' }, crossFamilyReview: true, buildFamily: 'deepseek' }), { kind: 'preferred', stage: '', text: '按配置首选审查模型：gpt-6.3-astra', detail: '已与构建模型（deepseek）异家族' })
    assert.equal(describeReviewRouting({ ...preferredOff, reason: 'cross-family-fallback', crossFamily: { status: 'fallback', unavailableCount: 2 }, crossFamilyReview: true }).detail, '2 条异家族备选冷却中或额度耗尽')
    assert.equal(describeReviewRouting({ ...preferredOff, reason: 'cross-family-fallback', crossFamily: { status: 'no-candidate' }, crossFamilyReview: true }).detail, '备选链中无异家族模型')
    assert.deepEqual(describeReviewRouting({ ...preferredOff, reason: 'skipped', configId: 'rev-codex-mini', reviewerModel: 'gpt-6.3-mini' }), { kind: 'disabled', stage: '', text: '首选审查线路冷却中，改用备选 gpt-6.3-mini', detail: '跨家族审查已关闭' })
    assert.equal(describeReviewRouting({ ...preferredOff, reason: 'quota-exhausted-skipped', configId: 'x', crossFamily: null }).text, '首选审查线路额度耗尽，改用备选 gpt-6.3-astra')
    assert.deepEqual(describeReviewRouting({ ...preferredOff, explicit: true, failover: true, configId: 'rev-claude', reviewerModel: 'claude-opus-5.5', reviewerFamily: 'anthropic' }), { kind: 'failover', stage: '', text: '故障转移：审查改用 claude-opus-5.5（anthropic）', detail: '' })
    assert.deepEqual(describeReviewRouting({ ...preferredOff, explicit: true }), { kind: 'pinned', stage: '', text: '按指定审查模型：gpt-6.3-astra', detail: '显式指定，不受跨家族开关影响' })
    // #251-era record (no #310 facts) still reads correctly; no record → nothing claimed.
    assert.equal(describeReviewRouting({ reason: 'cross-family', configId: 'b', preferredConfigId: 'a', buildFamily: 'openai', reviewerFamily: 'anthropic', crossFamily: { status: 'selected' } }, { buildModel: 'gpt-x', reviewModel: 'claude-y' }).text, '跨家族审查：构建模型 gpt-x（openai）→ 审查 claude-y（anthropic，来自备选线路）')
    assert.equal(describeReviewRouting(null), null)
    assert.equal(describeReviewRouting('x'), null)
    assert.equal(reviewRoutingSentence(null), '')

    writeLocale('en', store)
    assert.equal(describeReviewRouting(cross).text, 'Cross-family review: build model gpt-6.3-codex (openai) → review claude-opus-5.5 (anthropic, from a fallback route)')
    assert.equal(reviewRoutingSentence(describeReviewRouting(preferredOff)), 'Configured first-choice review model: gpt-6.3-astra (cross-family review is off)')
  } finally {
    writeLocale('zh', store)
  }
})

test('#310 前端：实际模型优先且家族按实际判定；跨家族命中仍点出首选冷却/额度；计划与实际分开标注', () => {
  const store = storage()
  const plan = {
    reason: 'cross-family', configId: 'rev-claude', preferredConfigId: 'rev-codex', primaryConfigId: 'rev-codex', buildFamily: 'openai',
    reviewerFamily: 'anthropic', crossFamily: { status: 'selected', buildFamily: 'openai', selectedFamily: 'anthropic' }, crossFamilyReview: true,
    buildModel: 'gpt-6.3-codex', reviewerModel: 'claude-opus-5.5',
  }
  try {
    writeLocale('zh', store)
    // Cooling / out-of-quota first choice behind a cross-family hit: the reason the routing.pick line carries.
    assert.deepEqual(describeReviewRouting({ ...plan, reason: 'skipped' }), {
      kind: 'cross', stage: '', text: '跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 claude-opus-5.5（anthropic，来自备选线路）', detail: '首选审查线路冷却中',
    })
    assert.equal(describeReviewRouting({ ...plan, reason: 'quota-exhausted-skipped' }).detail, '首选审查线路额度耗尽')
    assert.equal(
      describeReviewRouting({ ...plan, reason: 'skipped', actualModel: 'claude-sonnet-4-6', actualFamily: 'anthropic' }).detail,
      '首选审查线路冷却中；原计划 claude-opus-5.5（anthropic），以引擎实际回报为准',
    )
    // The report lands in the build's family: the cross-family claim is withdrawn, not repeated.
    const missed = describeReviewRouting({ ...plan, actualModel: 'gpt-6.3-astra', actualFamily: 'openai' })
    assert.deepEqual(missed, {
      kind: 'cross-missed', stage: '',
      text: '跨家族审查未生效：构建模型 gpt-6.3-codex（openai）→ 实际审查 gpt-6.3-astra（openai），同一家族',
      detail: '原计划 claude-opus-5.5（anthropic），以引擎实际回报为准',
    })
    assert.deepEqual(describeActualReview({ kind: 'review.model', actualModel: 'gpt-6.3-astra', actualFamily: 'openai' }, plan), {
      kind: 'cross-missed', stage: '实际生效', text: '审查 gpt-6.3-astra（openai）',
      detail: '与构建模型同属 openai，跨家族审查未生效；原计划 claude-opus-5.5（anthropic），以引擎实际回报为准',
    })
    assert.equal(
      describeReviewRouting({ ...plan, crossFamily: { status: 'matched' }, reason: '', configId: 'rev-codex', reviewerModel: 'claude-opus-5.5', actualModel: 'gpt-6.3-astra', actualFamily: 'openai' }).detail,
      '原计划 claude-opus-5.5（anthropic），以引擎实际回报为准',
      '实际与构建同家族时不再声称「已异家族」',
    )
    // Same model in another spelling is not a difference.
    for (const same of ['claude-opus-5-5', 'anthropic/claude-opus-5.5-20261101', 'custom:demo:CLAUDE_OPUS_5.5']) {
      assert.equal(describeReviewRouting({ ...plan, actualModel: same, actualFamily: 'anthropic' }).detail, '', same)
    }
    // A report known only to the caller (no family recorded): name it, keep no planned family that may be wrong.
    assert.deepEqual(describeReviewRouting(plan, { reviewModel: 'mystery-model' }), {
      kind: 'cross', stage: '', text: '跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 mystery-model',
      detail: '原计划 claude-opus-5.5（anthropic），以引擎实际回报为准',
    })
    assert.equal(describeReviewRouting(plan, { reviewModel: 'claude-opus-5.5' }).detail, '', '与计划同名时沿用计划家族')
    assert.match(describeReviewRouting(plan, { reviewModel: 'claude-opus-5.5' }).text, /claude-opus-5\.5（anthropic，/)
    // Failover / pinned name the report too.
    assert.equal(
      describeReviewRouting({ ...plan, explicit: true, failover: true, actualModel: 'claude-sonnet-4-6', actualFamily: 'anthropic' }).text,
      '故障转移：审查改用 claude-sonnet-4-6（anthropic）',
    )
    assert.equal(describeReviewRouting({ ...plan, explicit: true }, { reviewModel: 'claude-sonnet-4-6' }).text, '按指定审查模型：claude-sonnet-4-6')
    // Plan mode ignores any report; timeline pairing takes the nearest review.start before each review.model.
    assert.equal(describeReviewRouting({ ...plan, actualModel: 'x' }, { reviewModel: 'y', planned: true }).text, describeReviewRouting(plan).text)
    const timeline = [
      { kind: 'review.start', routing: plan },
      { kind: 'review.model', actualModel: 'claude-sonnet-4-6', actualFamily: 'anthropic', event: '审查会话 — 本轮实际模型：claude-sonnet-4-6' },
      { event: '独立审查通过' },
      { kind: 'review.start', routing: { ...plan, reviewerModel: 'claude-sonnet-4-6' } },
      { kind: 'review.model', actualModel: 'claude-sonnet-4-6', actualFamily: 'anthropic' },
      { kind: 'review.model' },
    ]
    const notices = reviewTimelineNotices(timeline)
    assert.deepEqual(notices.map(n => n?.stage || null), ['计划选模', '实际生效', null, '计划选模', '实际生效', null])
    assert.equal(notices[1].detail, '原计划 claude-opus-5.5（anthropic），以引擎实际回报为准')
    assert.equal(notices[4].detail, '', '第二轮计划即 Sonnet，与实际一致')
    assert.equal(reviewRoutingSentence(notices[1]), '实际生效 · 审查 claude-sonnet-4-6（anthropic）（原计划 claude-opus-5.5（anthropic），以引擎实际回报为准）')
    assert.equal(describeActualReview({ kind: 'review.model', actualModel: 'claude-sonnet-4-6' }, null).text, '审查 claude-sonnet-4-6')
    assert.equal(describeActualReview({ kind: 'review.model' }, plan), null)
    assert.deepEqual(reviewTimelineNotices(null), [])
    // Running review: the latest report after the latest start joins its plan; reports of earlier rounds do not.
    assert.equal(activeReviewRouting({ phase: 'reviewing', timeline: timeline.slice(0, 2) }).actualModel, 'claude-sonnet-4-6')
    assert.equal(activeReviewRouting({ phase: 'reviewing', timeline: timeline.slice(0, 4) }).actualModel, undefined)

    writeLocale('en', store)
    assert.deepEqual(describeReviewRouting({ ...plan, reason: 'skipped', actualModel: 'claude-sonnet-4-6', actualFamily: 'anthropic' }), {
      kind: 'cross', stage: '',
      text: 'Cross-family review: build model gpt-6.3-codex (openai) → review claude-sonnet-4-6 (anthropic, from a fallback route)',
      detail: 'first-choice review route is cooling down; planned claude-opus-5.5 (anthropic); showing the model the engine reported',
    })
    assert.equal(reviewRoutingSentence(reviewTimelineNotices(timeline)[0]), 'Planned · Cross-family review: build model gpt-6.3-codex (openai) → review claude-opus-5.5 (anthropic, from a fallback route)')
    assert.equal(reviewTimelineNotices(timeline)[1].text, 'Reviewing with claude-sonnet-4-6 (anthropic)')
    assert.match(describeReviewRouting({ ...plan, actualModel: 'gpt-6.3-astra', actualFamily: 'openai' }).text, /^Cross-family review did not take effect:/)
  } finally {
    writeLocale('zh', store)
  }
})

test('#310 前端：进行中取最新 review.start，结论取 review.routing；词条中英齐全', () => {
  const timeline = [
    { at: 1, event: '启动独立审查：A', kind: 'review.start', routing: { configId: 'old' } },
    { at: 2, event: '其他', kind: 'routing.pick' },
    'plain string entry',
    { at: 3, event: '启动独立审查：B', kind: 'review.start', routing: { configId: 'new' } },
    { at: 4, event: '启动独立审查：C' },
  ]
  assert.equal(latestReviewStartRouting(timeline).configId, 'new')
  assert.equal(latestReviewStartRouting([{ kind: 'review.start' }]), null)
  assert.equal(latestReviewStartRouting(null), null)
  assert.equal(activeReviewRouting({ phase: 'reviewing', timeline }).configId, 'new')
  assert.equal(activeReviewRouting({ phase: 'review', timeline }), null)
  assert.equal(verdictReviewRouting({ review: { routing: { configId: 'v' } } }).configId, 'v')
  assert.equal(verdictReviewRouting({ review: {} }), null)
  for (const key of ['agents.crossFamilyReview', 'agents.crossFamilyReviewDefault', 'agents.crossFamilyReviewHint', 'card.reviewRouting', 'reviewRouting.cross', 'reviewRouting.preferred', 'reviewRouting.disabledDetail', 'reviewRouting.planStage', 'reviewRouting.actualStage', 'reviewRouting.actual', 'reviewRouting.plannedDetail', 'reviewRouting.crossMissed', 'reviewRouting.crossMissedDetail', 'reviewRouting.coolingDetail', 'reviewRouting.quotaDetail', 'reviewRouting.detailPair', 'reviewRouting.staged']) {
    assert.ok(zh[key] && en[key], key)
  }
  assert.match(zh['agents.crossFamilyReviewHint'], /同属一个家族.*异家族.*关闭后按配置顺序使用首选.*显式指定的模型不受影响/)
})
