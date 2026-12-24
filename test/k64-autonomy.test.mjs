// @tier integration @area todos topics
// #64 autonomy loops: wake ledger (pending → delivered → settled / dropped, wake_key dedupe, resend after restart),
// gate resweep + stall resweep (time buckets, per-gate limit), heal reopen after the stall watchdog's hard heal,
// automatic retry_continue after KERNEL_RESTART_INTERRUPTED (N × base backoff, limit), detached launch (a drain pass
// whose 120 s handle ended leaves rows queued, the next tick starts them under a new handle), quota gate first,
// master switch off = previous behaviour.
//
// K64_OFF=<loop> turns one loop off before every test (mutation check: that loop's positive tests must go red).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCoreEngine } from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const MIN = 60 * 1000
// Resweep wake keys are bucketed by floor(now / ms) and the fake clock starts at the real Date.now() (card stamps
// use real time, so it cannot be shifted). A "same bucket" re-tick at now + 1-2 s therefore crossed a 10-min edge
// whenever now sat in the last seconds of a bucket (#96: CI node 22 at 09:28:59 → now1 + 2 s = 09:40:01, Chief
// woken twice). Clamp the re-tick inside now's bucket.
const sameBucket = (now, deltaMs, bucketMs = 10 * MIN) => now + Math.min(deltaMs, bucketMs - 1 - (now % bucketMs))
const FORCED_OFF = process.env.K64_OFF || ''

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd }, (err, stdout, stderr) => (err ? reject(new Error(`${args.join(' ')}: ${stderr}`)) : resolve(String(stdout))))
  })
}

async function initRepo(root) {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'k64@example.invalid'])
  await git(repo, ['config', 'user.name', 'k64'])
  writeFileSync(join(repo, 'README.md'), '# k64\n')
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '-m', 'init'])
  return repo
}

// In-memory runtime shared across "restarts" (sessions persist like the kernel's sessions table). Every run stays
// running until the test settles it with a run.completed event.
function makeRuntime(clockRef) {
  let seq = 0
  return {
    sessions: new Map(),
    runs: [],
    active: new Set(),
    stops: [],
    createSession({ title, agent, cwd }) {
      seq += 1
      const id = `sess-${seq}`
      this.sessions.set(id, { id, title, agent, cwd, is_running: true, last_activity_at: clockRef.now, open_tools: 0 })
      if (clockRef.onCreateSession) clockRef.onCreateSession(id)
      return this.sessions.get(id)
    },
    getSession(id) { return this.sessions.get(id) || null },
    isRunning(id) { return this.active.has(id) },
    setSessionModelConfig() {},
    run(id, prompt) {
      seq += 1
      const runId = `run-${seq}`
      this.runs.push({ sessionId: id, prompt: String(prompt), runId })
      this.active.add(id)
      const s = this.sessions.get(id)
      if (s) { s.last_activity_at = clockRef.now; s.is_running = true }
      return { status: 'accepted', session_id: id, run_id: runId }
    },
    async stop(id) {
      const s = this.sessions.get(id)
      if (s) s.is_running = false
      this.active.delete(id)
      this.stops.push(id)
      return { ok: true, stopped: true }
    },
    messages() { return { messages: [] } },
  }
}

function openEngine({ dataDir, workspaceDir, runtime, clockRef, autonomy = null }) {
  const engine = createCoreEngine({ dataDir, workspaceDir, runtime, log: quiet, clock: () => clockRef.now })
  if (autonomy) engine.orchestrator.saveAutonomy(autonomy)
  if (FORCED_OFF) engine.orchestrator.saveAutonomy({ [FORCED_OFF]: false })
  return engine
}

async function setup({ autonomy = null, maxConcurrent = 2, repo = false } = {}) {
  const root = makeTempRoot('ic-k64-')
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  mkdirSync(workspaceDir, { recursive: true })
  const clockRef = { now: Date.now() }
  const runtime = makeRuntime(clockRef)
  const repoDir = repo ? await initRepo(root) : ''
  const engine = openEngine({ dataDir, workspaceDir, runtime, clockRef, autonomy })
  engine.db.updateSettings({ maxConcurrentBuilds: maxConcurrent, buildStallWatchdog: true })
  const { project } = await engine.dispatchRpc('add-project', { name: 'k64', defaultBranch: 'main', ownerAgentId: 'agent-builder', ...(repoDir ? { repoPath: repoDir } : {}) })
  const topic = engine.db.createTopic({ title: 'k64 总管话题', autopilot: true, projectId: project.id })
  const ctx = {
    root, dataDir, workspaceDir, clockRef, runtime, repoDir, engine, project, topic,
    get db() { return ctx.engine.db },
    get o() { return ctx.engine.orchestrator },
    async card(title, { kind = 'research' } = {}) {
      return (await ctx.o.createTodo({ projectId: project.id, topicId: topic.id, title, kind, spec: title })).todo
    },
    advance(ms) { clockRef.now += ms; return clockRef.now },
    chiefRuns() {
      const sid = ctx.db.getTopic(topic.id)?.sessionId
      return runtime.runs.filter(r => sid && r.sessionId === sid)
    },
    async finishChiefTurn() {
      const t = ctx.db.getTopic(topic.id)
      const last = runtime.runs.filter(r => r.sessionId === t.sessionId).at(-1)
      runtime.active.delete(t.sessionId)
      await ctx.engine.handleRuntimeEvent({ type: 'run.completed', data: { session_id: t.sessionId, run_id: last.runId } })
    },
    restart({ autonomy: next = null } = {}) {
      ctx.engine.dispose()
      ctx.engine = openEngine({ dataDir, workspaceDir, runtime, clockRef, autonomy: next })
      return ctx.engine
    },
    close() { try { ctx.engine.dispose() } catch {} rmSync(root, { recursive: true, force: true }) },
  }
  return ctx
}

const kinds = (todo, kind) => (todo?.timeline || []).filter(e => e && e.kind === kind)
const events = todo => (todo?.timeline || []).map(e => String(e?.event || ''))
const wakesOf = (db, todoId) => db.listWakeLog(200, { todoId })

function coolAllConfigs(db, agentId = 'agent-builder') {
  const agent = db.getAgent(agentId)
  const configs = agent.modelConfigs?.length ? agent.modelConfigs : [{ id: 'cfg-1', label: 'C1', harness: 'hermes-acp', model: 'm-1' }]
  if (!agent.modelConfigs?.length) db.saveAgent({ ...agent, modelConfigs: configs })
  for (const cfg of configs) db.recordConfigCooldown({ agentId, configId: cfg.id, category: 'quota_spent', reason: '余额不足', failedAt: Date.now() })
}

// ── wake ledger ──────────────────────────────────────────────────────────────────────────────────────────────

test('#64 wake ledger: an event wake goes pending → delivered (Chief turn launched) → settled (turn answered)', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('账本卡')
    ctx.db.updateTodo(t.id, { phase: 'review' })
    await ctx.o.askUser({ todoId: t.id, title: '需要决策' }) // any wakeManagingTopic caller
    const rows = wakesOf(ctx.db, t.id)
    assert.equal(rows.length, 1)
    const [row] = rows
    assert.ok(row.wakeKey.includes(`:ask_user:${t.id}:`), `event key: ${row.wakeKey}`)
    assert.equal(row.status, 'delivered', 'the launched Chief turn carries it')
    assert.equal(row.attempts, 1)
    assert.equal(ctx.chiefRuns().length, 1)
    await ctx.finishChiefTurn()
    const settled = ctx.db.getWakeLog(row.id)
    assert.equal(settled.status, 'settled')
    assert.ok(settled.settledAt > 0)
  } finally { ctx.close() }
})

test('#64 wake ledger: one unsettled row per wake_key (unique index), a settled key may be written again', async () => {
  const ctx = await setup()
  try {
    const a = ctx.db.appendWakeLog({ topicId: ctx.topic.id, todoId: 'td-x', trigger: 't', status: 'pending', wakeKey: 'k:1' })
    const b = ctx.db.appendWakeLog({ topicId: ctx.topic.id, todoId: 'td-x', trigger: 't', status: 'pending', wakeKey: 'k:1' })
    assert.equal(b.duplicate, true)
    assert.equal(b.id, a.id)
    assert.equal(ctx.db.listWakeLog(50, { todoId: 'td-x' }).length, 1)
    ctx.db.updateWakeLog(a.id, { status: 'settled' })
    const c = ctx.db.appendWakeLog({ topicId: ctx.topic.id, todoId: 'td-x', trigger: 't', status: 'pending', wakeKey: 'k:1' })
    assert.notEqual(c.id, a.id)
    assert.equal(c.duplicate, undefined)
    // Old notification rows (no key) are untouched by the index.
    ctx.db.appendWakeLog({ topicId: ctx.topic.id, todoId: 'td-x', trigger: 'legacy' })
    ctx.db.appendWakeLog({ topicId: ctx.topic.id, todoId: 'td-x', trigger: 'legacy' })
    assert.equal(ctx.db.listWakeLog(50, { todoId: 'td-x', status: 'sent' }).length, 2)
  } finally { ctx.close() }
})

test('#64 wake ledger: after a restart an unanswered wake is resent once (>120 s), never twice, dropped at the attempt limit', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('重启补发卡')
    ctx.db.updateTodo(t.id, { phase: 'review' })
    await ctx.o.askUser({ todoId: t.id, title: '需要决策' })
    const [row] = wakesOf(ctx.db, t.id)
    assert.equal(row.status, 'delivered')
    assert.equal(ctx.runtime.runs.length, 1)

    // Kernel dies with the Chief turn in flight → the new process requeues the row (topic reconcile frees the topic).
    ctx.restart()
    const report = await ctx.engine.startupRecovery
    assert.equal(report.autonomy.wakesRequeued, 1)
    assert.equal(ctx.db.getWakeLog(row.id).status, 'pending')

    await ctx.o.tickAutonomy(ctx.clockRef.now + 60 * 1000)
    assert.equal(ctx.runtime.runs.length, 1, 'not within 120 s of the last attempt')
    await ctx.o.tickAutonomy(ctx.advance(121 * 1000))
    assert.equal(ctx.runtime.runs.length, 2, 'resent once')
    const resent = ctx.db.getWakeLog(row.id)
    assert.equal(resent.status, 'delivered')
    assert.equal(resent.attempts, 2)
    assert.equal(kinds(ctx.db.getTodo(t.id), 'autonomy.wake.resent').length, 1)
    await ctx.o.tickAutonomy(ctx.advance(10 * MIN))
    assert.equal(ctx.runtime.runs.length, 2, 'delivered row is not resent again')

    // Two more restarts: third delivery, then the limit (3) drops it with one timeline line.
    ctx.restart(); await ctx.engine.startupRecovery
    await ctx.o.tickAutonomy(ctx.advance(121 * 1000))
    assert.equal(ctx.runtime.runs.length, 3)
    assert.equal(ctx.db.getWakeLog(row.id).attempts, 3)
    ctx.restart(); await ctx.engine.startupRecovery
    await ctx.o.tickAutonomy(ctx.advance(121 * 1000))
    await ctx.o.tickAutonomy(ctx.advance(121 * 1000))
    assert.equal(ctx.runtime.runs.length, 3, 'no fourth delivery')
    assert.equal(ctx.db.getWakeLog(row.id).status, 'dropped')
    assert.equal(kinds(ctx.db.getTodo(t.id), 'autonomy.wake.dropped').length, 1)
  } finally { ctx.close() }
})

test('#130 wake ledger: while the Chief turn is unconfirmed stopped, no resend (attempts, topic queue and runs stay), resent once after confirmation', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('未确认停止卡')
    ctx.db.updateTodo(t.id, { phase: 'review' })
    await ctx.o.askUser({ todoId: t.id, title: '需要决策' })
    const [row] = wakesOf(ctx.db, t.id)
    ctx.restart()
    await ctx.engine.startupRecovery
    assert.equal(ctx.db.getWakeLog(row.id).status, 'pending')
    // The Chief's previous turn could not be confirmed stopped (as after a kernel crash): its messages only queue.
    const chiefSid = ctx.db.getTopic(ctx.topic.id).sessionId
    let held = true
    ctx.runtime.pendingCancellation = sid => (held && sid === chiefSid ? new Promise(() => {}) : null)
    const look = () => ({ attempts: ctx.db.getWakeLog(row.id).attempts, queue: ctx.db.listTopicQueue(ctx.topic.id).length, runs: ctx.runtime.runs.length })
    const before = look()
    for (let i = 0; i < 4; i += 1) await ctx.o.tickAutonomy(ctx.advance(121 * 1000))
    assert.deepEqual(look(), before, 'no attempt used, nothing queued, nothing sent')
    assert.equal(ctx.db.getWakeLog(row.id).status, 'pending')
    held = false
    await ctx.o.tickAutonomy(ctx.advance(121 * 1000))
    assert.deepEqual(look(), { ...before, attempts: before.attempts + 1, runs: before.runs + 1 }, 'resent once after confirmation')
    assert.equal(ctx.db.getWakeLog(row.id).status, 'delivered')
  } finally { ctx.close() }
})

test('#64 wake ledger: a pending wake whose card already left that phase is settled, not resent', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('已过关卡')
    ctx.db.updateTodo(t.id, { phase: 'review' })
    await ctx.o.askUser({ todoId: t.id, title: 'x' })
    const [row] = wakesOf(ctx.db, t.id)
    ctx.restart(); await ctx.engine.startupRecovery
    ctx.db.updateTodo(t.id, { phase: 'done' })
    await ctx.o.tickAutonomy(ctx.advance(121 * 1000))
    assert.equal(ctx.db.getWakeLog(row.id).status, 'settled')
    assert.equal(ctx.runtime.runs.length, 1)
  } finally { ctx.close() }
})

// ── gate resweep ─────────────────────────────────────────────────────────────────────────────────────────────

test('#64 gate resweep: idle Chief + card unchanged at its gate → one wake per time bucket, at most gateResweepMax, then stop note', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('关口卡')
    ctx.db.updateTodo(t.id, { phase: 'review' })
    const t0 = ctx.clockRef.now
    await ctx.o.tickAutonomy(t0 + 5 * MIN)
    assert.equal(ctx.runtime.runs.length, 0, 'not before gateResweepMs (10 min)')

    const now1 = ctx.advance(11 * MIN)
    await ctx.o.tickAutonomy(now1)
    assert.equal(ctx.runtime.runs.length, 1, 'first resweep')
    const key1 = `review:chiefresweep:${t.id}:${Math.floor(now1 / (10 * MIN))}`
    assert.ok(ctx.db.hasWakeKey(key1), `bucketed key ${key1}`)
    await ctx.finishChiefTurn() // the Chief answered but left the card where it was
    await ctx.o.tickAutonomy(sameBucket(now1, 1000))
    assert.equal(ctx.runtime.runs.length, 1, 'same bucket: no second wake even after the first one settled')

    await ctx.o.tickAutonomy(ctx.advance(10 * MIN))
    assert.equal(ctx.runtime.runs.length, 2, 'next bucket: second resweep')
    await ctx.finishChiefTurn()
    await ctx.o.tickAutonomy(ctx.advance(10 * MIN))
    await ctx.o.tickAutonomy(ctx.advance(10 * MIN))
    assert.equal(ctx.runtime.runs.length, 2, 'limit 2 per gate')
    const cur = ctx.db.getTodo(t.id)
    assert.equal(kinds(cur, 'autonomy.chiefresweep').length, 2)
    assert.equal(kinds(cur, 'autonomy.chiefresweep.limit').length, 1, 'one stop line')
    assert.ok(events(cur).some(e => e.includes('需人工介入')))

    // The card moves (new activity) → a new gate episode with its own count.
    ctx.db.appendTodoTimeline(t.id, '用户补充说明', { at: ctx.clockRef.now })
    await ctx.o.tickAutonomy(ctx.advance(11 * MIN))
    assert.equal(ctx.runtime.runs.length, 3)
  } finally { ctx.close() }
})

test('#64 gate resweep: no wake while the Chief is busy, the topic is not AUTO, or a user question is open', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('不该扫的卡')
    ctx.db.updateTodo(t.id, { phase: 'review' })
    ctx.db.updateTopic(ctx.topic.id, { running: true })
    await ctx.o.tickAutonomy(ctx.advance(11 * MIN))
    assert.equal(ctx.runtime.runs.length, 0, 'Chief busy')
    ctx.db.updateTopic(ctx.topic.id, { running: false, autopilot: false })
    await ctx.o.tickAutonomy(ctx.advance(11 * MIN))
    assert.equal(ctx.runtime.runs.length, 0, 'topic not AUTO')
    ctx.db.updateTopic(ctx.topic.id, { autopilot: true })
    ctx.db.updateTodo(t.id, { phase: 'confirm', question: { title: 'q', askedAt: 1, answeredAt: 0 } })
    await ctx.o.tickAutonomy(ctx.advance(11 * MIN))
    assert.equal(ctx.runtime.runs.length, 0, 'waiting for the user, not the Chief')
  } finally { ctx.close() }
})

// ── stall resweep ────────────────────────────────────────────────────────────────────────────────────────────

test('#64 stall resweep: a worker the watchdog marked suspicious wakes the idle Chief once per bucket, bounded', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('静默构建卡')
    await ctx.o.startBuild({ todoId: t.id })
    assert.equal(ctx.db.getTodo(t.id).phase, 'building')
    const buildRuns = ctx.runtime.runs.length
    // Watchdog verdict first (soft warn at 10 min); the resweep only reads it.
    await ctx.o.tickAutonomy(ctx.clockRef.now + 11 * MIN)
    assert.equal(ctx.runtime.runs.length, buildRuns, 'no verdict yet → no resweep')
    const now1 = ctx.advance(11 * MIN)
    await ctx.o.tickWatchdog(now1)
    await ctx.o.tickAutonomy(now1)
    assert.equal(ctx.chiefRuns().length, 1, 'Chief woken')
    assert.ok(ctx.db.hasWakeKey(`building:resweep:${t.id}:${Math.floor(now1 / (10 * MIN))}`))
    await ctx.finishChiefTurn()
    await ctx.o.tickAutonomy(sameBucket(now1, 2000))
    assert.equal(ctx.chiefRuns().length, 1, 'same bucket')
    const now2 = ctx.advance(10 * MIN)
    await ctx.o.tickAutonomy(now2)
    assert.equal(ctx.chiefRuns().length, 2)
    await ctx.finishChiefTurn()
    await ctx.o.tickAutonomy(ctx.advance(5 * MIN)) // 26 min silent: still below the 30 min hard heal
    assert.equal(ctx.chiefRuns().length, 2, 'limit 2')
    assert.equal(kinds(ctx.db.getTodo(t.id), 'autonomy.resweep.limit').length, 1)
  } finally { ctx.close() }
})

// ── heal reopen ──────────────────────────────────────────────────────────────────────────────────────────────

test('#64 heal reopen: after the hard heal the card is started again under a new handle (continue, then fresh), with a limit', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('自愈重开卡')
    await ctx.o.startBuild({ todoId: t.id })
    const firstSession = ctx.db.getTodo(t.id).sessionId
    const heal = async () => {
      const now = ctx.advance(31 * MIN)
      const res = await ctx.o.tickWatchdog(now)
      assert.deepEqual(res.healed, [t.id])
      assert.equal(ctx.db.getTodo(t.id).phase, 'todo', 'watchdog heal itself is unchanged: back to todo')
      return now
    }
    let now = await heal()
    await ctx.o.tickAutonomy(now)
    let cur = ctx.db.getTodo(t.id)
    assert.equal(cur.phase, 'building', 'reopened')
    assert.equal(cur.sessionId, firstSession, 'first reopen continues the session')
    assert.equal(kinds(cur, 'autonomy.heal_reopen').length, 1)
    assert.match(kinds(cur, 'autonomy.heal_reopen')[0].handleId, /^lh-/)

    now = await heal()
    await ctx.o.tickAutonomy(now)
    cur = ctx.db.getTodo(t.id)
    assert.equal(cur.phase, 'building')
    assert.notEqual(cur.sessionId, firstSession, 'second reopen uses a fresh session')

    now = await heal()
    await ctx.o.tickAutonomy(now)
    cur = ctx.db.getTodo(t.id)
    assert.equal(cur.phase, 'todo', 'limit 2: stays for a person')
    assert.equal(kinds(cur, 'autonomy.heal_reopen').length, 2)
    assert.equal(kinds(cur, 'autonomy.heal_reopen.limit').length, 1)
    assert.ok(events(cur).some(e => e.includes('已达自动重试上限，需人工介入')))
  } finally { ctx.close() }
})

test('#64 heal reopen: not while the builder is quota-paused (no failure spam), reopens once the pause is lifted', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('额度冷却卡')
    await ctx.o.startBuild({ todoId: t.id })
    const now = ctx.advance(31 * MIN)
    await ctx.o.tickWatchdog(now)
    coolAllConfigs(ctx.db)
    const runs = ctx.runtime.runs.length
    await ctx.o.tickAutonomy(now)
    await ctx.o.tickAutonomy(ctx.advance(10 * MIN))
    let cur = ctx.db.getTodo(t.id)
    assert.equal(ctx.runtime.runs.length, runs, 'no start during the quota pause')
    assert.equal(cur.phase, 'todo')
    assert.equal(kinds(cur, 'autonomy.heal_reopen').length, 0, 'attempt not consumed')
    assert.equal(kinds(cur, 'autonomy.heal_reopen.quota').length, 1, 'one note')
    assert.equal(cur.failedCount || 0, 0)
    ctx.db.clearQuotaCooldowns('agent-builder')
    await ctx.o.tickAutonomy(ctx.advance(1000))
    cur = ctx.db.getTodo(t.id)
    assert.equal(cur.phase, 'building')
  } finally { ctx.close() }
})

// ── restart resume ───────────────────────────────────────────────────────────────────────────────────────────

test('#64 restart resume: KERNEL_RESTART_INTERRUPTED card is continued after N × base (same session / worktree / branch), up to the limit', async () => {
  const ctx = await setup({ repo: true })
  try {
    const t = await ctx.card('重启续跑卡', { kind: 'code' })
    await ctx.o.startBuild({ todoId: t.id })
    const before = ctx.db.getTodo(t.id)
    assert.ok(before.worktreePath && before.branchName && before.sessionId)

    const crash = async () => {
      ctx.restart()
      const report = await ctx.engine.startupRecovery
      const cur = ctx.db.getTodo(t.id)
      assert.equal(cur.phase, 'failed')
      assert.equal(cur.timeline.findLast(e => e.kind === 'run.failed').errorCode, 'KERNEL_RESTART_INTERRUPTED')
      return report
    }
    for (let n = 1; n <= 3; n += 1) {
      const report = await crash()
      assert.equal(report.autonomy.resumesScheduled, 1, `restart ${n}: scheduled`)
      const diag = await ctx.o.getDiagnostics()
      assert.equal(diag.startupRecovery.autonomy.resumesScheduled, 1, 'reported beside the #52/#63 counts')
      assert.equal(diag.autonomy.loops.restartResume.scheduled[0].attempt, n)
      const bootAt = ctx.clockRef.now
      await ctx.o.tickAutonomy(bootAt + n * MIN - 1000)
      assert.equal(ctx.db.getTodo(t.id).phase, 'failed', `restart ${n}: waits ${n} × base`)
      await ctx.o.tickAutonomy(ctx.advance(n * MIN))
      const cur = ctx.db.getTodo(t.id)
      assert.equal(cur.phase, 'building', `restart ${n}: retry_continue`)
      assert.equal(cur.sessionId, before.sessionId, 'same session')
      assert.equal(cur.worktreePath, before.worktreePath, 'same worktree')
      assert.equal(cur.branchName, before.branchName, 'same branch')
      assert.equal(kinds(cur, 'autonomy.restart_resume').length, n)
      assert.ok(ctx.runtime.runs.at(-1).prompt.includes('[自动续跑]'))
    }
    const report = await crash()
    assert.equal(report.autonomy.resumesScheduled, 0)
    assert.equal(report.autonomy.resumeLimitReached, 1)
    await ctx.o.tickAutonomy(ctx.advance(60 * MIN))
    const cur = ctx.db.getTodo(t.id)
    assert.equal(cur.phase, 'failed', 'stays failed after the limit')
    assert.equal(kinds(cur, 'autonomy.restart_resume.limit').length, 1)
  } finally { ctx.close() }
})

test('#64 restart resume: quota gate first — a quota-paused builder gets no automatic retry_continue', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('重启但额度冷却')
    await ctx.o.startBuild({ todoId: t.id })
    ctx.restart()
    await ctx.engine.startupRecovery
    coolAllConfigs(ctx.db)
    const runs = ctx.runtime.runs.length
    await ctx.o.tickAutonomy(ctx.advance(5 * MIN))
    const cur = ctx.db.getTodo(t.id)
    assert.equal(cur.phase, 'failed')
    assert.equal(ctx.runtime.runs.length, runs)
    assert.equal(kinds(cur, 'autonomy.restart_resume').length, 0)
    assert.equal(kinds(cur, 'autonomy.restart_resume.quota').length, 1)
  } finally { ctx.close() }
})

test('#64 restart resume: a card failed for another reason, or by a merge cut, is never resumed automatically', async () => {
  const ctx = await setup()
  try {
    const a = await ctx.card('人工失败卡')
    ctx.db.updateTodo(a.id, { phase: 'failed', lastError: '测试门禁失败' })
    const m = await ctx.card('合入中断卡')
    ctx.db.updateTodo(m.id, { phase: 'merging' })
    ctx.restart()
    const report = await ctx.engine.startupRecovery
    assert.equal(ctx.db.getTodo(m.id).phase, 'failed')
    assert.equal(report.autonomy.resumesScheduled, 0)
    await ctx.o.tickAutonomy(ctx.advance(60 * MIN))
    assert.equal(ctx.db.getTodo(a.id).phase, 'failed')
    assert.equal(ctx.db.getTodo(m.id).phase, 'failed')
  } finally { ctx.close() }
})

// ── detached launch ──────────────────────────────────────────────────────────────────────────────────────────

test('#64 detached launch: rows left when the drain handle ended stay queued, the next tick starts them under a new handle', async () => {
  const ctx = await setup({ maxConcurrent: 1 })
  try {
    const a = await ctx.card('A')
    const b = await ctx.card('B')
    const c = await ctx.card('C')
    await ctx.o.startBuild({ todoId: a.id })
    assert.equal((await ctx.o.startBuild({ todoId: b.id })).queued, true)
    assert.equal((await ctx.o.startBuild({ todoId: c.id })).queued, true)
    ctx.db.updateSettings({ maxConcurrentBuilds: 3 })

    // Handle already ended (its signal aborted): nothing launched, both stay queued with one line each.
    const ac = new AbortController(); ac.abort()
    const started = await ctx.o.drainTodoQueue({ handle: { id: 'lh-dead', deadline: Number.MAX_SAFE_INTEGER, signal: ac.signal } })
    assert.equal(started.length, 0)
    for (const id of [b.id, c.id]) {
      const cur = ctx.db.getTodo(id)
      assert.equal(cur.phase, 'queued')
      assert.ok(ctx.db.getTodoQueueItem(id))
      assert.equal(kinds(cur, 'autonomy.detached').length, 1)
    }
    const diag = await ctx.o.getDiagnostics()
    assert.equal(diag.autonomy.loops.detachedLaunch.waiting.length, 2)

    await ctx.o.tickAutonomy(ctx.advance(1000))
    assert.equal(ctx.db.getTodo(b.id).phase, 'building')
    assert.equal(ctx.db.getTodo(c.id).phase, 'building')
    assert.equal((await ctx.o.getDiagnostics()).autonomy.loops.detachedLaunch.waiting.length, 0)
  } finally { ctx.close() }
})

test('#64 detached launch: a pass that used up its 120 s budget stops mid-way; the rest waits for the next handle', async () => {
  const ctx = await setup({ maxConcurrent: 1 })
  try {
    const a = await ctx.card('A')
    const b = await ctx.card('B')
    const c = await ctx.card('C')
    await ctx.o.startBuild({ todoId: a.id })
    await ctx.o.startBuild({ todoId: b.id })
    await ctx.o.startBuild({ todoId: c.id })
    ctx.db.updateSettings({ maxConcurrentBuilds: 3 })
    // Each session start takes 121 s of the handle's budget.
    ctx.clockRef.onCreateSession = () => { ctx.clockRef.now += 121 * 1000 }
    const started = await ctx.o.drainTodoQueue()
    ctx.clockRef.onCreateSession = null
    assert.equal(started.length, 1, 'first row started, then the handle ended')
    assert.equal(ctx.db.getTodo(b.id).phase, 'building')
    assert.equal(ctx.db.getTodo(c.id).phase, 'queued')
    assert.equal(kinds(ctx.db.getTodo(c.id), 'autonomy.detached').length, 1)
    await ctx.o.tickAutonomy(ctx.advance(1000))
    assert.equal(ctx.db.getTodo(c.id).phase, 'building')
  } finally { ctx.close() }
})

// ── switches, diagnostics, off = previous behaviour ──────────────────────────────────────────────────────────

test('#64 diagnostics: each loop switch, limits and last result next to startupRecovery; switches are user-RPC only', async () => {
  const ctx = await setup()
  try {
    const diag = await ctx.o.getDiagnostics()
    assert.ok(diag.startupRecovery, 'startupRecovery still there')
    const loops = diag.autonomy.loops
    for (const k of ['wakeLedger', 'gateResweep', 'stallResweep', 'healReopen', 'restartResume', 'detachedLaunch']) {
      assert.equal(typeof loops[k].on, 'boolean', k)
      assert.ok('lastAt' in loops[k] && 'lastResult' in loops[k], k)
    }
    assert.equal(loops.wakeLedger.resendAfterMs, 120000)
    assert.equal(loops.gateResweep.maxPerGate, 2)
    const saved = await ctx.engine.dispatchRpc('save-autonomy-settings', { gateResweepMax: 99, restartResumeBaseMs: 5, unknownKey: 1 })
    assert.equal(saved.autonomy.gateResweepMax, 10, 'clamped')
    assert.equal(saved.autonomy.restartResumeBaseMs, 1000, 'clamped')
    assert.equal(saved.autonomy.unknownKey, undefined)
    assert.equal((await ctx.engine.dispatchRpc('get-autonomy-settings', {})).autonomy.gateResweepMax, 10)
    const toolNames = [...ctx.engine.tools.keys()]
    assert.equal(toolNames.length, 52, 'MCP tool count unchanged')
    assert.ok(!toolNames.some(n => /autonom/i.test(n)), 'no MCP tool touches the switches')
  } finally { ctx.close() }
})

test('#64 master switch off: wakes are plain sent rows, no resweep / reopen / resume / detach — the previous behaviour', async () => {
  const ctx = await setup({ autonomy: { enabled: false }, maxConcurrent: 1 })
  try {
    // Wake: legacy notification row, sent to the AUTO topic as before.
    const w = await ctx.card('关闭-唤醒')
    ctx.db.updateTodo(w.id, { phase: 'review' })
    await ctx.o.askUser({ todoId: w.id, title: 'x' })
    const rows = wakesOf(ctx.db, w.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'sent')
    assert.equal(rows[0].wakeKey, '')
    assert.equal(ctx.chiefRuns().length, 1)
    await ctx.finishChiefTurn()

    // Gate resweep: none, however long the card sits.
    await ctx.o.tickAutonomy(ctx.advance(60 * MIN))
    assert.equal(ctx.chiefRuns().length, 1)
    assert.equal((await ctx.o.tickAutonomy(ctx.clockRef.now)).ran, false)

    // Heal: back to todo and nothing restarts it.
    const h = await ctx.card('关闭-自愈')
    await ctx.o.startBuild({ todoId: h.id })
    const now = ctx.advance(31 * MIN)
    await ctx.o.tickWatchdog(now)
    await ctx.o.tickAutonomy(now)
    assert.equal(ctx.db.getTodo(h.id).phase, 'todo')
    assert.equal(kinds(ctx.db.getTodo(h.id), 'autonomy.heal_reopen').length, 0)

    // Detached: an aborted handle is ignored, the drain launches as before.
    const q1 = await ctx.card('关闭-排队')
    const blocker = await ctx.card('占位')
    await ctx.o.startBuild({ todoId: blocker.id })
    assert.equal((await ctx.o.startBuild({ todoId: q1.id })).queued, true)
    ctx.db.updateSettings({ maxConcurrentBuilds: 3 })
    const ac = new AbortController(); ac.abort()
    const started = await ctx.o.drainTodoQueue({ handle: { id: 'lh-x', deadline: 0, signal: ac.signal } })
    assert.equal(started.length, 1)
    assert.equal(kinds(ctx.db.getTodo(q1.id), 'autonomy.detached').length, 0)

    // Restart: interrupted card stays failed, no schedule, startupRecovery reports autonomy null.
    ctx.restart()
    const report = await ctx.engine.startupRecovery
    assert.equal(report.autonomy, null)
    await ctx.o.tickAutonomy(ctx.advance(60 * MIN))
    assert.equal(ctx.db.getTodo(q1.id).phase, 'failed')
    assert.equal(ctx.db.listWakeLog(200, { status: ['pending', 'delivered', 'settled', 'dropped'] }).length, 0, 'no ledger row was ever written')
  } finally { ctx.close() }
})

test('#64 migration: a wake_log created before #64 gains the ledger columns and keeps its rows', async () => {
  const root = makeTempRoot('ic-k64-mig-')
  try {
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    const raw = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
    raw.exec(`CREATE TABLE wake_log (id TEXT PRIMARY KEY, topic_id TEXT NOT NULL DEFAULT '', todo_id TEXT NOT NULL DEFAULT '',
      trigger TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'sent', summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
      INSERT INTO wake_log (id, topic_id, todo_id, trigger, status, summary, created_at) VALUES ('wake-old', 'tp', 'td', 'merged', 'sent', 'old', 1);`)
    raw.close()
    const clockRef = { now: Date.now() }
    const engine = createCoreEngine({ dataDir, workspaceDir: root, runtime: makeRuntime(clockRef), log: quiet })
    try {
      const cols = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'), { readOnly: true })
      const names = cols.prepare('PRAGMA table_info(wake_log)').all().map(c => c.name)
      cols.close()
      for (const c of ['wake_key', 'phase', 'attempts', 'attempted_at', 'settled_at']) assert.ok(names.includes(c), c)
      const old = engine.db.getWakeLog('wake-old')
      assert.equal(old.status, 'sent')
      assert.equal(old.wakeKey, '')
    } finally { engine.dispose() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
