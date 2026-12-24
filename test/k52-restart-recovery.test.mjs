// @tier integration @area todos merge ops
// #52 P1: kernel restart must not leave building/reviewing/merging cards stuck forever, and the build queue must
// drain after a restart. Covers: startup reconciliation (once, at engine init), the stall watchdog's DB orphan
// scan (cross-restart / in-process orphans), no harm to live in-process runs, and coexistence with the G22
// single-instance dataDir lock (real main.mjs processes).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { cleanKernelEnv, spawnTestKernel, stopTestKernel } from './helpers/spawn-env.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import { createFileGate } from './helpers/deterministic.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const MAIN_PATH = join(HERE, '..', 'main.mjs')
const RESTART_NOTE = '内核重启，运行已中断'
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd }, (err, stdout, stderr) => (err ? reject(new Error(`${args.join(' ')}: ${stderr}`)) : resolve(String(stdout))))
  })
}

async function initRepo(root) {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'k52@example.invalid'])
  await git(repo, ['config', 'user.name', 'k52'])
  writeFileSync(join(repo, 'README.md'), '# k52\n')
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '-m', 'init'])
  return repo
}

// Minimal in-memory runtime: every created session stays "running" with fresh activity unless told otherwise.
function makeRuntime(clockRef) {
  return {
    sessions: new Map(),
    runs: [],
    createSession({ title, agent, cwd }) {
      const id = `sess-${Math.random().toString(36).slice(2, 10)}`
      this.sessions.set(id, { id, title, agent, cwd, is_running: true, last_activity_at: clockRef.now, open_tools: 0 })
      return this.sessions.get(id)
    },
    getSession(id) { return this.sessions.get(id) || null },
    active: new Set(),
    isRunning(id) { return this.active.has(id) },
    setSessionModelConfig() {},
    run(id) {
      this.runs.push(id)
      this.active.add(id)
      return { status: 'accepted', session_id: id, run_id: `run-${id}-${this.runs.length}` }
    },
    async stop(id) {
      const s = this.sessions.get(id)
      if (s) s.is_running = false
      this.active.delete(id)
      return { ok: true, stopped: true }
    },
    messages() { return { messages: [] } },
  }
}

function timelineText(todo) {
  return (todo?.timeline || []).map(e => (typeof e === 'string' ? e : String(e?.event || '')))
}

async function setupBoard(engine, repoDir, { maxConcurrentBuilds = 1 } = {}) {
  engine.db.updateSettings({ maxConcurrentBuilds, buildStallWatchdog: true })
  const builder = engine.db.saveAgent({ id: 'ag-k52', name: 'K52主程', role: 'builder', harness: 'hermes-acp' })
  const { project } = await engine.dispatchRpc('add-project', { name: 'p-k52', repoPath: repoDir, ownerAgentId: builder.id })
  return { builder, project }
}

function snapshotOf(engine, ids) {
  const snap = engine.orchestrator.getStateSnapshot()
  return {
    phases: ids.map(id => engine.db.getTodo(id).phase),
    queue: engine.db.listTodoQueue().length,
    activeBuilds: snap.activeBuilds?.length ?? snap.runtime?.activeBuilds ?? null,
  }
}

test('#52 restart: building/reviewing/merging cards are failed with a restart note and the queue drains on the new engine', async () => {
  const root = makeTempRoot('ic-k52-restart-')
  const dataDir = join(root, 'data')
  const clockRef = { now: Date.now() }
  let a = null
  let b = null
  try {
    const repoDir = await initRepo(root)
    a = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: makeRuntime(clockRef), log: quiet })
    const { builder, project } = await setupBoard(a, repoDir, { maxConcurrentBuilds: 1 })
    const mk = async title => (await a.orchestrator.createTodo({ projectId: project.id, title, kind: 'code', agentId: builder.id })).todo
    const tBuild = await mk('构建中卡')
    const tQueued = await mk('排队卡')
    const tReview = await mk('审查中卡')
    const tMerge = await mk('合入中卡')

    const started = await a.orchestrator.startBuild({ todoId: tBuild.id })
    assert.equal(started.queued, false)
    const queued = await a.orchestrator.startBuild({ todoId: tQueued.id })
    assert.equal(queued.queued, true)
    // Reviewing / merging cards as the previous process left them in the database.
    a.db.updateTodo(tReview.id, { phase: 'reviewing', reviewSessionId: 'sess-dead-review' })
    a.db.updateTodo(tMerge.id, { phase: 'merging' })

    const ids = [tBuild.id, tQueued.id, tReview.id, tMerge.id]
    const before = snapshotOf(a, ids)
    console.log('k52.beforeRestart', JSON.stringify(before))
    assert.deepEqual(before.phases, ['building', 'queued', 'reviewing', 'merging'])
    assert.equal(before.queue, 1)
    assert.equal(before.activeBuilds, 1)
    const worktreeBefore = a.db.getTodo(tBuild.id).worktreePath
    assert.ok(worktreeBefore && existsSync(worktreeBefore), 'building card owns a real worktree before restart')
    a.dispose()
    a = null

    // "Restart": a brand-new engine instance on the same dataDir with a fresh runtime.
    const runtimeB = makeRuntime(clockRef)
    b = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: runtimeB, log: quiet })
    const report = await b.startupRecovery
    const after = snapshotOf(b, ids)
    console.log('k52.afterRestart', JSON.stringify({ ...after, report }))

    const rb = b.db.getTodo(tBuild.id)
    assert.equal(rb.phase, 'failed', 'interrupted building card must be failed (retryable), not left building')
    assert.ok(timelineText(rb).some(t => t.includes(RESTART_NOTE)), 'timeline records the restart interruption')
    assert.match(rb.lastError, /内核重启/)
    const entry = rb.timeline.findLast(e => e && e.kind === 'run.failed')
    assert.equal(entry?.errorCode, 'KERNEL_RESTART_INTERRUPTED')
    assert.equal(entry?.error, rb.lastError, 'remedy lookup binds to this exact lastError')
    assert.equal(rb.worktreePath, worktreeBefore, 'worktree path is kept')
    assert.ok(existsSync(worktreeBefore), 'worktree directory is NOT deleted')
    assert.ok(timelineText(rb).some(t => t.includes('工作树') && t.includes('保留')), 'timeline tells the user the worktree is kept')

    for (const id of [tReview.id, tMerge.id]) {
      const t = b.db.getTodo(id)
      assert.equal(t.phase, 'failed', `${t.title} must leave its running phase`)
      assert.ok(timelineText(t).some(x => x.includes(RESTART_NOTE)))
    }
    assert.ok(timelineText(b.db.getTodo(tReview.id)).some(x => x.includes('独立审查')))
    assert.ok(timelineText(b.db.getTodo(tMerge.id)).some(x => x.includes('合入')))

    // Queue: the queued card is drained by the new engine (it now owns the only build slot).
    const rq = b.db.getTodo(tQueued.id)
    assert.equal(rq.phase, 'building', 'queued card leaves the queue after restart')
    assert.equal(after.queue, 0)
    assert.equal(after.activeBuilds, 1)
    assert.equal(runtimeB.runs.length, 1, 'exactly one build was started by the startup drain')
    assert.ok(!timelineText(rq).some(x => x.includes(RESTART_NOTE)), 'queued card is not marked as interrupted')

    assert.deepEqual(report.interrupted.map(x => x.todoId).sort(), [tBuild.id, tReview.id, tMerge.id].sort())
    assert.equal(report.drained, 1)

    // One-click retry works from the interrupted state and keeps the same worktree.
    b.db.updateSettings({ maxConcurrentBuilds: 2 })
    const retry = await b.dispatchRpc('todo-action', { todoId: tBuild.id, action: 'retry_continue' })
    assert.ok(retry)
    const retried = b.db.getTodo(tBuild.id)
    assert.equal(retried.phase, 'building')
    assert.equal(retried.worktreePath, worktreeBefore)
  } finally {
    try { a?.dispose() } catch {}
    try { b?.dispose() } catch {}
    rmSync(root, { recursive: true, force: true })
  }
})

test('#52 restart: queued card without its queue row (crash between shift and start) is re-enqueued and drained', async () => {
  const root = makeTempRoot('ic-k52-requeue-')
  const dataDir = join(root, 'data')
  const clockRef = { now: Date.now() }
  let a = null
  let b = null
  try {
    const repoDir = await initRepo(root)
    a = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: makeRuntime(clockRef), log: quiet })
    const { builder, project } = await setupBoard(a, repoDir, { maxConcurrentBuilds: 2 })
    const { todo } = await a.orchestrator.createTodo({ projectId: project.id, title: '丢了队列行的卡', kind: 'code', agentId: builder.id })
    a.db.updateTodo(todo.id, { phase: 'queued' })
    assert.equal(a.db.listTodoQueue().length, 0)
    a.dispose()
    a = null

    const runtimeB = makeRuntime(clockRef)
    b = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: runtimeB, log: quiet })
    const report = await b.startupRecovery
    assert.deepEqual(report.requeued, [todo.id])
    assert.equal(b.db.getTodo(todo.id).phase, 'building')
    assert.equal(b.db.listTodoQueue().length, 0)
  } finally {
    try { a?.dispose() } catch {}
    try { b?.dispose() } catch {}
    rmSync(root, { recursive: true, force: true })
  }
})

test('#52 startup drain is skipped when asked (no-engine/rpc): queued card and its queue row stay intact', async () => {
  const root = makeTempRoot('ic-k52-nodrain-')
  const dataDir = join(root, 'data')
  const clockRef = { now: Date.now() }
  let a = null
  let b = null
  try {
    const repoDir = await initRepo(root)
    a = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: makeRuntime(clockRef), log: quiet })
    const { builder, project } = await setupBoard(a, repoDir, { maxConcurrentBuilds: 1 })
    const t1 = (await a.orchestrator.createTodo({ projectId: project.id, title: 'b', kind: 'code', agentId: builder.id })).todo
    const t2 = (await a.orchestrator.createTodo({ projectId: project.id, title: 'q', kind: 'code', agentId: builder.id })).todo
    await a.orchestrator.startBuild({ todoId: t1.id })
    await a.orchestrator.startBuild({ todoId: t2.id })
    a.dispose()
    a = null

    const runtimeB = makeRuntime(clockRef)
    b = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: runtimeB, log: quiet, drainOnStartup: false })
    const report = await b.startupRecovery
    assert.equal(b.db.getTodo(t1.id).phase, 'failed', 'reconciliation still runs without an engine')
    assert.equal(b.db.getTodo(t2.id).phase, 'queued', 'queued card waits for an engine instead of failing')
    assert.equal(b.db.listTodoQueue().length, 1)
    assert.equal(runtimeB.runs.length, 0)
    assert.equal(report.drained, 'skipped')
  } finally {
    try { a?.dispose() } catch {}
    try { b?.dispose() } catch {}
    rmSync(root, { recursive: true, force: true })
  }
})

test('#52 watchdog: DB orphans (no in-memory run) are recovered once stale beyond healMs; fresh or live ones are untouched', async () => {
  const root = makeTempRoot('ic-k52-watchdog-')
  const dataDir = join(root, 'data')
  const clockRef = { now: Date.now() }
  let a = null
  let b = null
  try {
    const repoDir = await initRepo(root)
    a = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: makeRuntime(clockRef), log: quiet })
    const { builder, project } = await setupBoard(a, repoDir, { maxConcurrentBuilds: 2 })
    const leftover = (await a.orchestrator.createTodo({ projectId: project.id, title: '重启前遗留', kind: 'code', agentId: builder.id })).todo
    a.db.updateTodo(leftover.id, { phase: 'building', sessionId: 'sess-from-dead-process' })
    a.dispose()
    a = null

    // Engine without startup reconciliation: only the watchdog can find the leftover card now.
    const runtimeB = makeRuntime(clockRef)
    b = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: runtimeB, log: quiet, startupRecovery: false, clock: () => clockRef.now })
    b.db.updateSettings({ buildStallWarnMs: 60_000, buildStallHealMs: 180_000, buildStallCooldownMs: 120_000 })
    assert.equal(b.db.getTodo(leftover.id).phase, 'building')

    // Below heal threshold: not an orphan yet (could be a start in progress).
    const early = await b.tickWatchdog(Date.now() + 10_000)
    assert.equal(b.db.getTodo(leftover.id).phase, 'building')
    assert.deepEqual(early.orphaned, [])

    // Clock 24h in the future: the leftover card is processed (checked > 0) and failed.
    const later = await b.tickWatchdog(Date.now() + 24 * 3600_000)
    console.log('k52.watchdog24h', JSON.stringify({ checked: later.checked, orphaned: later.orphaned, healed: later.healed }))
    assert.ok(later.checked >= 1, 'watchdog must see DB cards, not only the in-memory table')
    assert.deepEqual(later.orphaned, [leftover.id])
    const lt = b.db.getTodo(leftover.id)
    assert.equal(lt.phase, 'failed')
    assert.equal(lt.timeline.findLast(e => e?.kind === 'run.failed')?.errorCode, 'RUN_ORPHANED')
    assert.ok(timelineText(lt).some(x => x.includes('停滞看门狗') && x.includes('孤儿')))

    // Pre-dispatch launch failure rolls the card back immediately to `failed` instead of stranding an orphan in `building`.
    const t2 = (await b.orchestrator.createTodo({ projectId: project.id, title: '进程内孤儿', kind: 'code', agentId: builder.id })).todo
    const realRun = runtimeB.run
    runtimeB.run = () => { throw new Error('boom: run failed to dispatch') }
    await assert.rejects(b.orchestrator.startBuild({ todoId: t2.id }), /boom/)
    runtimeB.run = realRun
    assert.equal(b.db.getTodo(t2.id).phase, 'failed')

    // A live, tracked card with a 24h-old updatedAt must never be taken for an orphan.
    const t3 = (await b.orchestrator.createTodo({ projectId: project.id, title: '真在跑', kind: 'code', agentId: builder.id })).todo
    const live = await b.orchestrator.startBuild({ todoId: t3.id })
    const future = Date.now() + 24 * 3600_000
    clockRef.now = future
    runtimeB.sessions.get(live.sessionId).last_activity_at = future // session keeps working
    const w = await b.tickWatchdog(future)
    assert.deepEqual(w.orphaned, [], 't2 already rolled back to failed synchronously at launch')
    assert.equal(b.db.getTodo(t2.id).phase, 'failed')
    assert.equal(b.db.getTodo(t3.id).phase, 'building', 'tracked live build is untouched')
    assert.ok(!timelineText(b.db.getTodo(t3.id)).some(x => x.includes('孤儿') || x.includes(RESTART_NOTE)))
    assert.deepEqual(w.healed, [])
    // Even when the runtime cannot vouch for the session, a run this process tracks is never an orphan.
    runtimeB.active.delete(live.sessionId)
    const w2 = await b.tickWatchdog(future)
    assert.deepEqual(w2.orphaned, [])
    assert.equal(b.db.getTodo(t3.id).phase, 'building', 'tracked build stays building without runtime confirmation')
  } finally {
    try { a?.dispose() } catch {}
    try { b?.dispose() } catch {}
    rmSync(root, { recursive: true, force: true })
  }
})

test('#52 startup reconciliation runs exactly once per engine: live in-process runs are never reset by later activity', async () => {
  const root = makeTempRoot('ic-k52-once-')
  const dataDir = join(root, 'data')
  const clockRef = { now: Date.now() }
  let a = null
  try {
    const repoDir = await initRepo(root)
    const runtime = makeRuntime(clockRef)
    a = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, log: quiet, clock: () => clockRef.now })
    const boot = await a.startupRecovery
    assert.deepEqual(boot.interrupted, [], 'empty board: nothing to reconcile at boot')
    const { builder, project } = await setupBoard(a, repoDir, { maxConcurrentBuilds: 1 })
    const t1 = (await a.orchestrator.createTodo({ projectId: project.id, title: '在跑', kind: 'code', agentId: builder.id })).todo
    const t2 = (await a.orchestrator.createTodo({ projectId: project.id, title: '排队', kind: 'code', agentId: builder.id })).todo
    const live = await a.orchestrator.startBuild({ todoId: t1.id })
    await a.orchestrator.startBuild({ todoId: t2.id })

    // Everything that runs periodically or on demand after boot.
    for (let i = 0; i < 3; i += 1) {
      clockRef.now += 60_000
      runtime.sessions.get(live.sessionId).last_activity_at = clockRef.now
      await a.tickWatchdog(clockRef.now)
      await a.tickSchedules?.()
      await a.orchestrator.drainTodoQueue()
      await a.dispatchRpc('get-state', {})
    }
    assert.equal(await a.startupRecovery, boot, 'the boot report is a single settled promise, not re-run')
    assert.equal(a.db.getTodo(t1.id).phase, 'building')
    assert.equal(a.db.getTodo(t2.id).phase, 'queued')
    assert.ok(!timelineText(a.db.getTodo(t1.id)).some(x => x.includes(RESTART_NOTE)))
    assert.equal(typeof a.orchestrator.recoverInterruptedRuns, 'undefined', 'no public entry point can re-run boot reconciliation')
  } finally {
    try { a?.dispose() } catch {}
    rmSync(root, { recursive: true, force: true })
  }
})

// ── #52 review round 2: cards that legitimately sit in `building` with no in-memory run ──────────────────────
// (a) the terminal-event settle window (auto-commit + snapshot + test gate, up to testGateTimeoutMs) and
// (b) a non-code card whose deliverable was rejected and that waits in `building` for message_todo.
// Both must survive DB orphan scans at any clock, including a user-lowered buildStallHealMs.

const DAY = 24 * 3600_000

async function boardWithGate(engine, repoDir, { testCommand = '', reviewer = true, healMs = 180_000 } = {}) {
  engine.db.updateSettings({ maxConcurrentBuilds: 2, buildStallWatchdog: true, buildStallWarnMs: 1000, buildStallHealMs: healMs, buildStallCooldownMs: 1000 })
  const builder = engine.db.saveAgent({ id: 'ag-k52b', name: 'K52主程', role: 'builder', harness: 'hermes-acp' })
  if (reviewer) engine.db.saveAgent({ id: 'ag-k52r', name: 'K52审查', role: 'reviewer', harness: 'hermes-acp' })
  const { project } = await engine.dispatchRpc('add-project', { name: 'p-k52b', repoPath: repoDir, ownerAgentId: builder.id, testCommand, ...(reviewer ? { reviewerAgentId: 'ag-k52r' } : {}) })
  return { builder, project }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

for (const healMs of [180_000, 1000]) {
  test(`#52 (a) settle window: empty reply + slow test gate is never an orphan (buildStallHealMs=${healMs})`, async () => {
    const root = makeTempRoot('ic-k52-gate-')
    const dataDir = join(root, 'data')
    const clockRef = { now: Date.now() }
    let e = null
    const gateHold = createFileGate(root, 'k52-gate')
    try {
      const repoDir = await initRepo(root)
      const runtime = makeRuntime(clockRef)
      e = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, log: quiet })
      const testCommand = gateHold.nodeWaitCommand({ exitCode: 0 })
      const { builder, project } = await boardWithGate(e, repoDir, { testCommand, healMs })
      const { todo } = await e.orchestrator.createTodo({ projectId: project.id, title: '门禁慢', kind: 'code', agentId: builder.id })
      const run = await e.orchestrator.startBuild({ todoId: todo.id })
      runtime.active.delete(run.sessionId) // the run finished: runtime no longer reports it as running

      const settle = e.handleRuntimeEvent({ type: 'run.completed', data: { session_id: run.sessionId, run_id: run.runId } })
      // Wait until the gate is really running (card still `building`, no in-memory run left).
      await gateHold.waitReady({ timeoutMs: 10_000, label: 'the gate process started' })
      assert.equal(e.db.getTodo(todo.id).phase, 'building', 'gate window: card is still building')
      const during = await e.tickWatchdog(Date.now() + DAY)
      console.log('k52.a.tickDuringGate', JSON.stringify({ healMs, orphaned: during.orphaned, phase: e.db.getTodo(todo.id).phase }))
      assert.deepEqual(during.orphaned, [], 'a settling build must not be taken for an orphan')
      gateHold.release()
      await settle // must not throw (old bug: "Transition START_REVIEW is not allowed from phase \"failed\"")

      const final = e.db.getTodo(todo.id)
      console.log('k52.a.final', JSON.stringify({ phase: final.phase, gate: final.testGate?.summary?.slice(0, 40), lastError: final.lastError }))
      assert.ok(['reviewing', 'review'].includes(final.phase), `expected reviewing/review, got ${final.phase}`)
      assert.equal(final.testGate?.exitCode, 0)
      assert.ok(!timelineText(final).some(x => x.includes('孤儿')))
      // After the settle window the card is tracked again (review run) -> still never an orphan.
      const after = await e.tickWatchdog(Date.now() + DAY)
      assert.deepEqual(after.orphaned, [])
    } finally {
      gateHold.release()
      try { e?.dispose() } catch {}
      rmSync(root, { recursive: true, force: true })
    }
  })

  test(`#52 (b) deliverable rejected parks visibly in review (delivered=false) and is never overwritten by the orphan scan (buildStallHealMs=${healMs})`, async () => {
    const root = makeTempRoot('ic-k52-parked-')
    const dataDir = join(root, 'data')
    const clockRef = { now: Date.now() }
    let e = null
    try {
      const repoDir = await initRepo(root)
      const runtime = makeRuntime(clockRef)
      e = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, log: quiet })
      const { builder, project } = await boardWithGate(e, repoDir, { reviewer: false, healMs })
      const { todo } = await e.orchestrator.createTodo({ projectId: project.id, title: '调研卡', kind: 'research', agentId: builder.id })
      const run = await e.orchestrator.startBuild({ todoId: todo.id })
      runtime.active.delete(run.sessionId)
      await e.handleRuntimeEvent({ type: 'run.completed', data: { session_id: run.sessionId, run_id: run.runId } })
      const rejected = e.db.getTodo(todo.id)
      console.log('k52.b.afterReject', rejected.phase, rejected.deliverable?.delivered, rejected.deliverable?.reason)
      assert.equal(rejected.phase, 'review')
      assert.equal(rejected.deliverable?.delivered, false)
      const reason = rejected.deliverable.reason
      const lastError = rejected.lastError

      const w = await e.tickWatchdog(Date.now() + DAY)
      const cur = e.db.getTodo(todo.id)
      console.log('k52.b.after24hTick', JSON.stringify({ healMs, orphaned: w.orphaned, phase: cur.phase, reason: cur.deliverable?.reason, lastError: cur.lastError }))
      assert.deepEqual(w.orphaned, [])
      assert.equal(cur.phase, 'review', 'rejected deliverable card stays cleanly in review waiting for message_todo')
      assert.equal(cur.deliverable?.delivered, false)
      assert.equal(cur.deliverable?.reason, reason, 'deliverable reason is not overwritten')
      assert.equal(cur.lastError, lastError, 'lastError is not rewritten to an orphan message')
      assert.ok(!timelineText(cur).some(x => x.includes('孤儿')))
      assert.ok(!e.db.listWakeLog(50).some(x => x.todoId === todo.id && x.trigger === 'stall_healed'), 'chief is not told the card was healed')

      // message_todo restarts it: tracked again, and completes normally afterwards.
      await e.orchestrator.messageTodo({ todoId: todo.id, note: '请补全交付' })
      assert.deepEqual((await e.tickWatchdog(Date.now() + DAY)).orphaned, [])
    } finally {
      try { e?.dispose() } catch {}
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('#52 (a+) settle handler that throws rolls card immediately to failed and cleans settlingRuns (never stuck in building)', async () => {
  const root = makeTempRoot('ic-k52-gate-throw-')
  const dataDir = join(root, 'data')
  const clockRef = { now: Date.now() }
  let e = null
  try {
    const repoDir = await initRepo(root)
    const runtime = makeRuntime(clockRef)
    e = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, log: quiet })
    const { builder, project } = await boardWithGate(e, repoDir, { testCommand: 'node --version' })
    const { todo } = await e.orchestrator.createTodo({ projectId: project.id, title: '收尾抛错', kind: 'code', agentId: builder.id })
    const run = await e.orchestrator.startBuild({ todoId: todo.id })
    runtime.active.delete(run.sessionId)
    // Force an unexpected throw inside settleBuildRun (e.g. db.getProject throws unexpectedly).
    const origGetProject = e.db.getProject
    let threwOnce = false
    e.db.getProject = (...args) => {
      if (!threwOnce) { threwOnce = true; throw new Error('boom: settle project lookup failure') }
      return origGetProject.apply(e.db, args)
    }
    await e.handleRuntimeEvent({ type: 'run.completed', data: { session_id: run.sessionId, run_id: run.runId } })
    e.db.getProject = origGetProject
    const cur = e.db.getTodo(todo.id)
    assert.equal(cur.phase, 'failed', 'unexpected settle throw immediately rolls card out of building to failed')
    assert.match(cur.lastError, /boom/)
    const w = await e.tickWatchdog(Date.now() + DAY)
    assert.deepEqual(w.orphaned, [], 'already rolled back cleanly; never left orphaned')
  } finally {
    try { e?.dispose() } catch {}
    rmSync(root, { recursive: true, force: true })
  }
})

test('#52 (b+) rejected deliverable card whose follow-up start throws rolls back safely to review (never stuck in building)', async () => {
  const root = makeTempRoot('ic-k52-parked-orphan-')
  const dataDir = join(root, 'data')
  const clockRef = { now: Date.now() }
  let e = null
  try {
    const repoDir = await initRepo(root)
    const runtime = makeRuntime(clockRef)
    e = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, log: quiet })
    const { builder, project } = await boardWithGate(e, repoDir, { reviewer: false })
    const { todo } = await e.orchestrator.createTodo({ projectId: project.id, title: '调研卡2', kind: 'research', agentId: builder.id })
    const run = await e.orchestrator.startBuild({ todoId: todo.id })
    runtime.active.delete(run.sessionId)
    await e.handleRuntimeEvent({ type: 'run.completed', data: { session_id: run.sessionId, run_id: run.runId } })
    const reason = e.db.getTodo(todo.id).deliverable.reason
    assert.equal(e.db.getTodo(todo.id).phase, 'review')

    // The follow-up run is attempted but fails to dispatch: launchOrFallbackResume rolls phase back out of building immediately!
    const realRun = runtime.run
    runtime.run = () => { throw new Error('boom: dispatch failed') }
    await assert.rejects(e.orchestrator.messageTodo({ todoId: todo.id, note: '补全' }), /boom/)
    runtime.run = realRun

    const cur = e.db.getTodo(todo.id)
    assert.equal(cur.phase, 'review', 'failed follow-up rolls back to review instead of stranding in building')
    assert.equal(cur.deliverable?.reason, reason)
    assert.match(cur.lastError, /boom/)
  } finally {
    try { e?.dispose() } catch {}
    rmSync(root, { recursive: true, force: true })
  }
})

test('#52 restart of a deliverable-rejected card in review preserves its review state and deliverable reason cleanly', async () => {
  const root = makeTempRoot('ic-k52-parked-restart-')
  const dataDir = join(root, 'data')
  const clockRef = { now: Date.now() }
  let a = null
  let b = null
  try {
    const repoDir = await initRepo(root)
    const runtime = makeRuntime(clockRef)
    a = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime, log: quiet })
    const { builder, project } = await boardWithGate(a, repoDir, { reviewer: false })
    const { todo } = await a.orchestrator.createTodo({ projectId: project.id, title: '调研卡3', kind: 'research', agentId: builder.id })
    const run = await a.orchestrator.startBuild({ todoId: todo.id })
    await a.handleRuntimeEvent({ type: 'run.completed', data: { session_id: run.sessionId, run_id: run.runId } })
    const reason = a.db.getTodo(todo.id).deliverable.reason
    assert.equal(a.db.getTodo(todo.id).phase, 'review')
    a.dispose()
    a = null

    b = createCoreEngine({ dataDir, workspaceDir: repoDir, runtime: makeRuntime(clockRef), log: quiet })
    await b.startupRecovery
    const cur = b.db.getTodo(todo.id)
    assert.equal(cur.phase, 'review', 'review card is not mistakenly failed on restart')
    assert.equal(cur.deliverable?.delivered, false)
    assert.equal(cur.deliverable?.reason, reason)
  } finally {
    try { a?.dispose() } catch {}
    try { b?.dispose() } catch {}
    rmSync(root, { recursive: true, force: true })
  }
})

// ── Real processes: G22 lock + reconciliation in --no-engine and --rpc modes ─────────────────────────────────

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

function runCli(args, env) {
  return new Promise(resolve => {
    execFile(process.execPath, [MAIN_PATH, ...args], { env, timeout: 20000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

function waitForOutput(child, pattern, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => { done(); reject(new Error(`timed out waiting for ${pattern}; output:\n${buf}`)) }, timeoutMs)
    const onData = chunk => { buf += String(chunk); if (pattern.test(buf)) { done(); resolve(buf) } }
    const onExit = code => { done(); reject(new Error(`exited early (code=${code}); output:\n${buf}`)) }
    const done = () => { clearTimeout(timer); child.stdout?.off('data', onData); child.stderr?.off('data', onData); child.off('exit', onExit) }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('exit', onExit)
  })
}

function waitForExit(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) return resolve(child.exitCode)
    const timer = setTimeout(() => reject(new Error('timed out waiting for exit')), timeoutMs)
    child.once('exit', code => { clearTimeout(timer); resolve(code) })
  })
}

function readPhases(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare('SELECT id, phase, timeline_json FROM todos ORDER BY number').all()
    const queue = db.prepare(`SELECT COUNT(*) AS n FROM todo_queue WHERE status = 'queued'`).get().n
    return { rows, queue: Number(queue) }
  } finally {
    db.close()
  }
}

function setPhaseRaw(dbPath, id, phase) {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.prepare('UPDATE todos SET phase = ? WHERE id = ?').run(phase, id)
  } finally {
    db.close()
  }
}

test('#52 real main.mjs: --no-engine boot reconciles, a locked second instance changes nothing, --rpc boot reconciles after the holder stops', async () => {
  const root = makeTempRoot('ic-k52-proc-')
  const home = join(root, 'home')
  const dataDir = join(home, 'data')
  const workspace = join(home, 'workspace')
  const env = cleanKernelEnv({ INFINITE_CODE_HOME: home, HERMES_HOME: join(root, 'hermes') })
  let child = null
  try {
    const repoDir = await initRepo(root)
    // Seed: one card left in building, one queued (with its queue row) by a "previous process".
    const seed = createCoreEngine({ dataDir, workspaceDir: workspace, runtime: makeRuntime({ now: Date.now() }), log: quiet })
    const { builder, project } = await setupBoard(seed, repoDir, { maxConcurrentBuilds: 1 })
    const tb = (await seed.orchestrator.createTodo({ projectId: project.id, title: 'proc-building', kind: 'code', agentId: builder.id })).todo
    const tq = (await seed.orchestrator.createTodo({ projectId: project.id, title: 'proc-queued', kind: 'code', agentId: builder.id })).todo
    const tl = (await seed.orchestrator.createTodo({ projectId: project.id, title: 'proc-live', kind: 'code', agentId: builder.id })).todo
    seed.db.updateTodo(tb.id, { phase: 'building', sessionId: 'sess-dead' })
    seed.db.updateTodo(tq.id, { phase: 'queued' })
    seed.db.enqueueTodoBuild({ todoId: tq.id, projectId: project.id })
    const dbPath = seed.db.dbPath
    seed.dispose()
    const phaseOf = (snap, id) => snap.rows.find(r => r.id === id)?.phase
    const before = readPhases(dbPath)
    console.log('k52.proc.before', JSON.stringify({ building: phaseOf(before, tb.id), queued: phaseOf(before, tq.id), queue: before.queue }))

    // Instance A: long-running --no-engine kernel.
    const port = await getFreePort()
    child = spawnTestKernel([MAIN_PATH, '--no-engine', '--port', String(port), '--data-dir', dataDir, '--workspace', workspace], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const boot = await waitForOutput(child, /listening on http:\/\/127\.0\.0\.1:/)
    assert.match(boot, /startup recovery/)
    const afterA = readPhases(dbPath)
    console.log('k52.proc.afterNoEngineBoot', JSON.stringify({ building: phaseOf(afterA, tb.id), queued: phaseOf(afterA, tq.id), queue: afterA.queue }))
    assert.equal(phaseOf(afterA, tb.id), 'failed')
    assert.ok(afterA.rows.find(r => r.id === tb.id).timeline_json.includes(RESTART_NOTE))
    assert.equal(phaseOf(afterA, tq.id), 'queued', '--no-engine keeps the queue for the next engine boot')
    assert.equal(afterA.queue, 1)

    // A card that A is (as far as the DB says) running right now.
    setPhaseRaw(dbPath, tl.id, 'building')
    const dup = await runCli(['--no-engine', '--data-dir', dataDir, '--workspace', workspace, '--rpc', 'get-diagnostics'], env)
    assert.equal(dup.exitCode, 2, `second instance must be refused by kernel.lock: ${dup.stderr}`)
    assert.match(dup.stderr, /KERNEL_DATADIR_LOCKED/)
    assert.equal(phaseOf(readPhases(dbPath), tl.id), 'building', 'refused instance must not reconcile the holder\'s live card')

    stopTestKernel(child)
    assert.equal(await waitForExit(child), 0)
    child = null

    // Holder gone: the next boot (here a one-shot --rpc) owns the dataDir and reconciles; rpc mode never drains.
    const rpc = await runCli(['--no-engine', '--data-dir', dataDir, '--workspace', workspace, '--rpc', 'get-diagnostics'], env)
    assert.equal(rpc.exitCode, 0, rpc.stderr)
    const afterRpc = readPhases(dbPath)
    console.log('k52.proc.afterRpcBoot', JSON.stringify({ live: phaseOf(afterRpc, tl.id), queued: phaseOf(afterRpc, tq.id), queue: afterRpc.queue }))
    assert.equal(phaseOf(afterRpc, tl.id), 'failed')
    assert.equal(phaseOf(afterRpc, tq.id), 'queued')
    assert.equal(afterRpc.queue, 1)
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGKILL')
      await waitForExit(child).catch(() => {})
    }
    rmSync(root, { recursive: true, force: true })
  }
})
