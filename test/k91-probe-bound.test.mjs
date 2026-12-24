// @tier integration @area quota
// #91 兜底额度探测：只在包装类错误码（-32603 / RPC_INTERNAL_ERROR / ACP_EXIT / HARNESS_STREAM_ERROR）且尚未归为
// 额度类时触发；同一 Agent 10 分钟窗口最多 3 次（第 4 次不探测、按原错误处理并留痕）；探测报「未耗尽」/ 抛错 / 超时
// 一律保持原错误，只有 exhausted === true 才改记 provider_quota_exceeded。旧代码没有这些导出与接线，整文件红。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  WRAPPED_FAILURE_PROBE_LIMIT,
  WRAPPED_FAILURE_PROBE_WINDOW_MS,
  createWrappedFailureProbeLimiter,
  isWrapperFailureCode,
  probeWrappedFailure,
  quotaExhaustionFromProviders,
} from '../src/core/failover.mjs'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const agent = { id: 'agent-x', modelConfigs: [{ id: 'c1', harness: 'hermes-acp' }] }
const wrapped = () => classifyHarnessFailure({ message: 'Internal error', code: -32603 })

test('#91 默认数值：3 次 / 10 分钟；包装类码集合', () => {
  assert.equal(WRAPPED_FAILURE_PROBE_LIMIT, 3)
  assert.equal(WRAPPED_FAILURE_PROBE_WINDOW_MS, 10 * 60 * 1000)
  assert.equal(wrapped().code, '-32603')
  for (const c of ['-32603', -32603, 'RPC_INTERNAL_ERROR', 'ACP_EXIT', 'HARNESS_STREAM_ERROR']) assert.equal(isWrapperFailureCode(c), true, String(c))
  for (const c of ['provider_quota_exceeded', 'provider_rate_limited', 'provider_auth_invalid', 'unknown', '-32602', 'ACP_TIMEOUT']) assert.equal(isWrapperFailureCode(c), false, c)
})

test('#91 有界：同一 Agent 连打 4 次，第 4 次不再探测（skipped-limit），窗口过后恢复；不同 Agent 独立计数', async () => {
  let now = 1_000_000
  const limiter = createWrappedFailureProbeLimiter({ clock: () => now })
  let calls = 0
  const probe = async () => { calls += 1; return { exhausted: false, detail: 'ok' } }
  const outcomes = []
  for (let i = 0; i < 4; i += 1) {
    const r = await probeWrappedFailure({ failure: wrapped(), agent, limiter, probe, now })
    outcomes.push(r.probe.outcome)
    assert.equal(r.failure.code, '-32603', '原错误不变')
    now += 1000
  }
  assert.deepEqual(outcomes, ['not-exhausted', 'not-exhausted', 'not-exhausted', 'skipped-limit'])
  assert.equal(calls, 3, '第 4 次没调用探测器')
  const other = await probeWrappedFailure({ failure: wrapped(), agent: { id: 'agent-y' }, limiter, probe, now })
  assert.equal(other.probe.outcome, 'not-exhausted', '另一个 Agent 不受影响')
  now += WRAPPED_FAILURE_PROBE_WINDOW_MS
  const later = await probeWrappedFailure({ failure: wrapped(), agent, limiter, probe, now })
  assert.equal(later.probe.outcome, 'not-exhausted', '窗口滑过后重新允许')
  assert.equal(calls, 5)
})

test('#91 触发条件：非包装类、已是额度类、无 Agent 一律不探测', async () => {
  const limiter = createWrappedFailureProbeLimiter()
  let calls = 0
  const probe = async () => { calls += 1; return { exhausted: true } }
  for (const failure of [
    classifyHarnessFailure('401 Unauthorized: Incorrect API key provided'),
    classifyHarnessFailure({ message: 'Internal error', code: -32603, data: { message: '429 Too Many Requests' } }),
    classifyHarnessFailure('余额不足'),
    classifyHarnessFailure({ code: 'ACP_TIMEOUT', message: 'ACP session/prompt timed out after 5 ms' }),
  ]) {
    const r = await probeWrappedFailure({ failure, agent, limiter, probe })
    assert.equal(r.probe, null, failure.code)
    assert.equal(r.failure, failure, '原对象原样返回')
  }
  assert.equal((await probeWrappedFailure({ failure: wrapped(), agent: null, limiter, probe })).probe, null)
  assert.equal(calls, 0)
})

test('#91 探测失败 / 超时 / 未耗尽：保持原错误，不改判、不吞错；只有 exhausted === true 才改记额度耗尽', async () => {
  const limiter = createWrappedFailureProbeLimiter({ limit: 10 })
  const orig = wrapped()
  const err = await probeWrappedFailure({ failure: orig, agent, limiter, probe: async () => { throw new Error('probe exploded') } })
  assert.equal(err.probe.outcome, 'error')
  assert.equal(err.failure, orig)
  assert.match(err.probe.detail, /probe exploded/)
  const t0 = Date.now()
  const slow = await probeWrappedFailure({ failure: orig, agent, limiter, timeoutMs: 50, probe: () => new Promise(() => {}) })
  assert.equal(slow.probe.outcome, 'timeout')
  assert.equal(slow.failure, orig)
  assert.ok(Date.now() - t0 < 2000, '超时有界')
  for (const res of [{ exhausted: false }, { exhausted: 'true' }, { recovered: false }, null, { status: 'ready' }]) {
    const r = await probeWrappedFailure({ failure: orig, agent, limiter, probe: async () => res })
    assert.equal(r.probe.outcome, 'not-exhausted', JSON.stringify(res))
    assert.equal(r.failure, orig)
  }
  const dry = await probeWrappedFailure({ failure: orig, agent, limiter, probe: async () => ({ exhausted: true, detail: 'balance 0' }) })
  assert.equal(dry.probe.outcome, 'exhausted')
  assert.equal(dry.failure.code, 'provider_quota_exceeded')
  assert.equal(dry.failure.originalCode, '-32603', '原始码留痕')
  assert.equal(dry.failure.matchedRuleId, 'K91_quota_probe')
  assert.ok(dry.failure.remedy)
})

test('#91 默认探测源：凭据就绪（ready）不是余额，不算耗尽；只有显式 exhausted / pace exhausted 才算', async () => {
  const providers = [{ id: 'qp-h', provider: 'hermes', harness: 'hermes-acp', label: 'Hermes' }]
  const ready = await quotaExhaustionFromProviders({ agent, providers, probeAll: async () => [{ id: 'qp-h', provider: 'hermes', status: 'ready' }] })
  assert.equal(ready.exhausted, false)
  const dry = await quotaExhaustionFromProviders({ agent, providers, probeAll: async () => [{ id: 'qp-h', provider: 'hermes', status: 'ready', exhausted: true }] })
  assert.equal(dry.exhausted, true)
  const none = await quotaExhaustionFromProviders({ agent: { id: 'a', modelConfigs: [{ id: 'c', harness: 'codex-acp' }] }, providers, probeAll: async () => [{ id: 'qp-h', status: 'ready', exhausted: true }] })
  assert.equal(none.exhausted, false, '与 Agent 引擎不对应的源不算')
})

// ── 接线：orchestrator 的构建失败路径 ──────────────────────────────────────────────────────────────────────────────
function fakeRuntime() {
  const runs = []
  let seq = 0
  return {
    runs,
    createSession() { seq += 1; return { id: `s-${seq}` } },
    getSession: id => ({ id }),
    setSessionModelConfig() {},
    run(sessionId) { seq += 1; const r = { sessionId, run_id: `r-${seq}` }; runs.push(r); return { run_id: r.run_id } },
    isRunning: () => false,
    async stop() { return { ok: true } },
    messages: () => ({ messages: [] }),
    listSessions: () => [],
  }
}

async function setup(probe) {
  const root = makeTempRoot('ic-k91-p-')
  const runtime = fakeRuntime()
  const events = []
  const o = createOrchestrator({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet,
    emitEvent: (type, payload) => events.push({ type, payload }),
    quotaExhaustionProbe: probe,
  })
  const builder = o.db.getAgent('agent-builder')
  o.db.saveAgent({ ...builder, modelConfigs: [{ id: 'cfg-1', label: 'C1', harness: 'hermes-acp', model: 'm-1' }], autoFallback: false })
  const { project } = await o.dispatchRpc('add-project', { name: 'k91p', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  const card = async title => (await o.createTodo({ projectId: project.id, title, kind: 'research', spec: title })).todo
  const buildAndFail = async (title, data) => {
    const t = await card(title)
    await o.startBuild({ todoId: t.id })
    const run = runtime.runs.at(-1)
    await o.handleRuntimeEvent({ type: 'chat.run.failed', data: { sessionId: run.sessionId, runId: run.run_id, ...data } })
    return o.db.getTodo(t.id)
  }
  const close = () => { o.dispose(); rmSync(root, { recursive: true, force: true }) }
  return { o, events, buildAndFail, close }
}

const BARE = { error: 'Internal error', error_code: '-32603', remedy: '查看内核 stderr 日志定位未捕获异常，修复对应工具处理器后重试', matched_rule_id: 'K_INTERNAL_ERROR' }
const lastFailed = t => (t.timeline || []).filter(e => e.kind === 'run.failed').at(-1)
const probeLines = t => (t.timeline || []).map(e => String(e.event || '')).filter(e => e.startsWith('失败兜底额度探测'))

test('#91 接线：连续 4 张卡同一 Agent 裸 -32603 失败 → 探测 3 次、第 4 次留痕不探测；未耗尽时原错误不变', async () => {
  let calls = 0
  const ctx = await setup(async () => { calls += 1; return { exhausted: false, detail: 'Hermes:ready' } })
  try {
    const cards = []
    for (let i = 1; i <= 4; i += 1) cards.push(await ctx.buildAndFail(`k91 bare ${i}`, BARE))
    assert.equal(calls, 3, '探测器只被调 3 次')
    cards.forEach((t, i) => {
      assert.equal(lastFailed(t)?.errorCode, '-32603', `#${i + 1} 保持原错误`)
      assert.equal(t.quotaFailCount || 0, 0, `#${i + 1} 不计额度失败`)
      assert.equal(t.phase, 'failed')
      assert.equal(probeLines(t).length, 1, `#${i + 1} 时间线留一条探测记录`)
    })
    assert.match(probeLines(cards[0])[0], /1\/3 次 · 10 分钟窗口）：not-exhausted，保持原错误 -32603/)
    assert.match(probeLines(cards[3])[0], /skipped-limit，未探测（超出探测上限）/)
    const evs = ctx.events.filter(e => e.type === 'core.failure.quota_probe').map(e => e.payload.outcome)
    assert.deepEqual(evs, ['not-exhausted', 'not-exhausted', 'not-exhausted', 'skipped-limit'])
  } finally { ctx.close() }
})

test('#91 接线：探测报告耗尽 → 改记 provider_quota_exceeded，走 #75 额度路径（计数 + 额度冷却 + 回队列）', async () => {
  const ctx = await setup(async () => ({ exhausted: true, detail: 'balance 0' }))
  try {
    const t = await ctx.buildAndFail('k91 dry', BARE)
    assert.equal(lastFailed(t)?.errorCode, 'provider_quota_exceeded')
    assert.equal(lastFailed(t)?.matchedRuleId, 'K91_quota_probe')
    assert.equal(t.quotaFailCount, 1)
    assert.equal(t.phase, 'queued')
    assert.deepEqual(ctx.o.db.listCooldownsForAgent('agent-builder').map(c => c.category), ['quota_spent'])
  } finally { ctx.close() }
})

test('#91 接线：真内部错误 + 探测抛错 → 原错误、原阶段；已判额度类的失败不触发探测', async () => {
  let calls = 0
  const ctx = await setup(async () => { calls += 1; throw new Error('probe down') })
  try {
    const t = await ctx.buildAndFail('k91 internal', BARE)
    assert.equal(lastFailed(t)?.errorCode, '-32603')
    assert.equal(t.phase, 'failed')
    assert.match(probeLines(t)[0], /：error，保持原错误 -32603；probe down/)
    const q = await ctx.buildAndFail('k91 r13', { error: '预扣费额度失败：余额不足', error_code: 'provider_quota_exceeded', remedy: 'x', matched_rule_id: 'R13_provider_quota_exceeded' })
    assert.equal(lastFailed(q)?.errorCode, 'provider_quota_exceeded', 'R13 命中行为不变')
    assert.equal(probeLines(q).length, 0)
    assert.equal(calls, 1, '额度类不探测')
  } finally { ctx.close() }
})
