// @tier integration @area quota
// #91 配额错误判不出：hermes acp 把上游 429 包成 JSON-RPC -32603 "Internal error"（data.details "admitted_turn_failed"），
// 上游原文只出现在同一轮最后一条 agent_message_chunk 里（evidence/k91/wire/frames.jsonl，真实 hermes acp 写出）。
// 本文件只 import 修复前就存在的模块，所以在旧代码上能逐条看到红 / 绿：
//   - 「replay」「details」「data.details/raw/turnTail 读取」「卡片额度路径」在旧代码上红（旧代码判成 -32603）；
//   - 「bare」「internal」「R13/R14 规则」是对照，新旧都绿（无原文时仍是 -32603；真内部错误不被改判）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createSessionRuntime, TERMINAL_PLUGIN_EVENTS } from '../src/session-runtime.mjs'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const AGENT = fileURLToPath(new URL('./fixtures/k91-replay-acp-agent.mjs', import.meta.url))
const tempDir = p => makeTempRoot(p)
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const QUOTA_CODES = ['provider_quota_exceeded', 'provider_rate_limited']

function manifest() {
  return {
    id: 'k91-replay', name: 'k91 replay', launch: { command: process.execPath, args: [AGENT] },
    _meta: { 'infinite-code': { protocol: 'acp', acpProtocolVersion: 1, mcp: { transport: 'http', ignoreAdvertisedCapability: true }, permission: 'allow', capabilities: { loadSession: false, resumeSession: false, usage: true, http_mcp: false } } },
  }
}

async function withRuntime(fn) {
  const dataDir = tempDir('ic-k91-rt-')
  const adapter = createAcpAdapter({ manifest: manifest(), log: quiet })
  const events = []
  const runtime = createSessionRuntime({ dataDir, adapter, log: quiet, emitPluginEvent: (type, data) => events.push({ type, ...data }), mcpUrlFor: sid => `http://127.0.0.1:9/mcp/tok-${sid}` })
  const session = runtime.createSession({ title: 'k91', cwd: dataDir })
  const runAndWait = async text => {
    const res = runtime.run(session.id, text)
    const started = Date.now()
    for (;;) {
      const ev = events.find(e => e.run_id === res.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
      if (ev) return ev
      if (Date.now() - started > 15000) throw new Error(`no terminal event for ${text}`)
      await new Promise(r => setTimeout(r, 20))
    }
  }
  try { return await fn({ adapter, runtime, session, runAndWait }) } finally {
    await adapter.dispose(); runtime.close(); rmSync(dataDir, { recursive: true, force: true })
  }
}

// ── 分类器：字段读取（旧代码只读 message/error/stderr/detail 与 data.message/error/detail/stderr）──────────────────
test('#91 分类器对照：裸 -32603 / hermes 的 admitted_turn_failed 无原文时不猜；data.message 现役已读', () => {
  assert.equal(classifyHarnessFailure({ message: 'Internal error', code: -32603 }).code, '-32603', '没有任何原文时不猜')
  assert.equal(classifyHarnessFailure({ message: 'Internal error', code: -32603, data: { details: 'admitted_turn_failed' } }).code, '-32603', 'hermes 的 details 本身不是额度信号')
  assert.equal(classifyHarnessFailure({ message: 'Internal error', code: -32603, data: { message: '429 Too Many Requests' } }).code, 'provider_rate_limited', 'data.message 现役已读（对照）')
})

test('#91 分类器：data.details / raw / turnTail 里的原文能读到（旧代码红）', () => {
  const details = classifyHarnessFailure({ message: 'Internal error', code: -32603, data: { details: 'API Error: 429 rate limit exceeded' } })
  assert.equal(details.code, 'provider_rate_limited', 'ACP Python SDK / claude / codex / auggie 把原因放在 data.details')
  const raw = classifyHarnessFailure({ message: 'Internal error', code: -32603, raw: 'API Error: 429 rate limit exceeded' })
  assert.equal(raw.code, 'provider_rate_limited', 'raw 字段被读')
  const tail = classifyHarnessFailure({ message: 'Internal error', code: -32603, data: { details: 'admitted_turn_failed' }, turnTail: 'custom rate-limited every one of 3 attempts.\n\nProvider said: HTTP 429: 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)' })
  assert.equal(tail.code, 'provider_quota_exceeded', 'turnTail（同一轮收尾消息）被读，「用量上限」归 R13')
  assert.equal(tail.matchedRuleId, 'R13_provider_quota_exceeded')
})

test('#91 分类器：R13 / R14 现役命中不变（对照）', () => {
  assert.equal(classifyHarnessFailure({ message: 'API Error: 429 rate limit exceeded' }).matchedRuleId, 'R14_provider_rate_limited')
  assert.equal(classifyHarnessFailure({ message: 'You have hit your usage limit' }).matchedRuleId, 'R13_provider_quota_exceeded')
  assert.equal(classifyHarnessFailure({ message: '余额不足' }).matchedRuleId, 'R13_provider_quota_exceeded')
  assert.equal(classifyHarnessFailure({ message: 'Internal error', code: -32603, data: { message: '429 Too Many Requests' } }).matchedRuleId, 'R14_provider_rate_limited')
  assert.equal(classifyHarnessFailure('503 Service Unavailable: rate limit exceeded').code, 'provider_rate_limited')
  assert.equal(classifyHarnessFailure('502 Bad Gateway').code, 'provider_upstream_error')
})

// ── 真 ACP 适配器 + 真 session runtime，回放 hermes acp 真实帧 ───────────────────────────────────────────────────
test('#91 回放真实 hermes 429 帧：错误对象原样保留，附上同轮收尾消息，run.failed 判成额度类（旧代码红：-32603）', async () => {
  await withRuntime(async ({ adapter, runtime, session, runAndWait }) => {
    // Adapter level: the error itself is untouched; only turnTail is added.
    await adapter.createSession({ sessionId: 'direct-1', cwd: process.cwd(), mcpServers: [] })
    let err = null
    try { await adapter.prompt('direct-1', 'replay') } catch (e) { err = e }
    assert.ok(err, 'prompt rejects')
    assert.equal(err.code, -32603)
    assert.equal(err.message, 'Internal error')
    assert.deepEqual(err.data, { details: 'admitted_turn_failed' }, 'data 原样')
    assert.match(String(err.turnTail || ''), /Provider said: HTTP 429: 已达到 Token Plan 用量上限/, '同轮收尾消息附在 turnTail')

    // Runtime level: the business event carries the quota diagnosis (what orchestrator / #61 read).
    const ev = await runAndWait('replay')
    assert.equal(ev.type, 'chat.run.failed')
    assert.equal(ev.error, 'Internal error', '可见错误文本不改写')
    assert.ok(QUOTA_CODES.includes(ev.error_code), `error_code=${ev.error_code}`)
    assert.equal(ev.error_code, 'provider_quota_exceeded')
    assert.equal(ev.matched_rule_id, 'R13_provider_quota_exceeded')
    void runtime; void session
  })
})

test('#91 data.details 里的原文（无流式文本）经真链路也能判出（旧代码红）', async () => {
  await withRuntime(async ({ runAndWait }) => {
    const details = await runAndWait('details')
    assert.equal(details.error_code, 'provider_rate_limited')
  })
})

test('#91 对照：裸 -32603 保持包装码；真内部错误（说过 429 后调工具崩掉）不被改判；正常轮次不受影响', async () => {
  await withRuntime(async ({ runAndWait }) => {
    const bare = await runAndWait('bare')
    assert.equal(bare.error_code, '-32603', '没有原文：保持包装码')
    const internal = await runAndWait('internal')
    assert.equal(internal.error_code, '-32603', '先说过 429 再调工具崩掉：工具调用之后的错误不被前面的文本改判')
    const ok = await runAndWait('hello')
    assert.equal(ok.type, 'chat.run.completed', '正常轮次不受影响')
  })
})

// ── 卡片构建失败走 #75 额度路径（事件来自上面同一条真链路）──────────────────────────────────────────────────────
function fakeRuntime() {
  const runs = []
  let seq = 0
  const sessions = new Map()
  return {
    runs,
    createSession() { seq += 1; const id = `s-${seq}`; sessions.set(id, { running: false }); return { id } },
    getSession: id => (sessions.has(id) ? { id } : null),
    setSessionModelConfig() {},
    run(sessionId) { seq += 1; const r = { sessionId, run_id: `r-${seq}` }; runs.push(r); return { run_id: r.run_id } },
    isRunning: () => false,
    async stop() { return { ok: true } },
    messages: () => ({ messages: [] }),
    listSessions: () => [],
  }
}

async function orchestratorFixture(opts = {}) {
  const root = tempDir('ic-k91-o-')
  const runtime = fakeRuntime()
  const o = createOrchestrator({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet, ...opts })
  const db = o.db
  const builder = db.getAgent('agent-builder')
  db.saveAgent({ ...builder, modelConfigs: [{ id: 'cfg-1', label: 'C1', harness: 'hermes-acp', model: 'm-1' }], autoFallback: true })
  const { project } = await o.dispatchRpc('add-project', { name: 'k91', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  const card = async title => (await o.createTodo({ projectId: project.id, title, kind: 'research', spec: title })).todo
  const failLast = async data => {
    const run = runtime.runs.at(-1)
    await o.handleRuntimeEvent({ type: 'chat.run.failed', data: { sessionId: run.sessionId, runId: run.run_id, ...data } })
  }
  const close = () => { o.dispose(); rmSync(root, { recursive: true, force: true }) }
  return { o, db, runtime, card, failLast, close }
}

test('#91 端到端（卡片）：真链路产出的 -32603 失败事件 → 计入额度失败、记额度冷却、卡回队列等恢复（旧代码红：判普通失败）', async () => {
  const ev = await withRuntime(({ runAndWait }) => runAndWait('replay'))
  const ctx = await orchestratorFixture()
  try {
    const t = await ctx.card('k91 replay')
    await ctx.o.startBuild({ todoId: t.id })
    await ctx.failLast({ error: ev.error, error_code: ev.error_code, remedy: ev.remedy, matched_rule_id: ev.matched_rule_id })
    const cur = ctx.db.getTodo(t.id)
    const failed = (cur.timeline || []).filter(e => e.kind === 'run.failed').at(-1)
    assert.equal(failed?.errorCode, 'provider_quota_exceeded', `timeline errorCode=${failed?.errorCode}`)
    assert.equal(cur.quotaFailCount, 1, '计入 #75 单卡额度失败')
    const cds = ctx.db.listCooldownsForAgent('agent-builder')
    assert.deepEqual(cds.map(c => c.category), ['quota_spent'], '唯一配置记额度冷却')
    assert.equal(cur.phase, 'queued', '全部配置额度冷却 → 卡回队列等额度恢复，不判 failed')
    assert.equal(ctx.db.listActiveQuotaPauses().length, 1, '#75 暂停闸门打开')
  } finally { ctx.close() }
})
