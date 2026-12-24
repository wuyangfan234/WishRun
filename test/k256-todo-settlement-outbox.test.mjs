// @tier integration @area todos runtime
// #256 (OPT-5 Slice 2): Dual-DB Outbox Settlement Transaction for Task Cards (build / review / merge + boot reconciliation)
// Covers:
//   T1. Build single-tx atomicity (kernel.sqlite + infinite-code.sqlite), lock rollback/buffer, durability invariant & pending-outbox 409/orphan guards
//   T2. Build failure/stop lock deferral, autoFallback failover-prep rollback & explicit cancelBuild idempotency
//   T3. Independent Review single-tx atomicity, reviewSha binding, dirty-worktree stale invalidation, concurrent replay & reworkCount no-duplication
//   T4. Merge terminal outbox (merge_completed / merge_failed / kernel-lock buffer), duplicate-merge refusal & concurrent same-repo autoMergeAfterReview
//   T5. Cross-todo ownership verification/conflict holding & #130 unconfirmed-stop fail-closed compatibility on reboot + confirmStopped
//   T6. Legacy pre-#254/pre-#256 DB migration compatibility & legacy completed build/review boot recovery
//   T7. Real child-process SIGKILL fault injection (build pre-commit, review APPROVED pre-commit & pre-stamp, merge pre-commit & pre-stamp)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createDeferredGate, createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function initGitRepo(root, name = 'repo') {
  const repoPath = join(root, name)
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, ['init', '-b', 'main'])
  git(repoPath, ['config', 'user.email', 'k256@example.invalid'])
  git(repoPath, ['config', 'user.name', 'k256'])
  writeFileSync(join(repoPath, 'README.md'), '# k256\n')
  writeFileSync(join(repoPath, 'index.txt'), 'base\n')
  git(repoPath, ['add', '-A'])
  git(repoPath, ['commit', '-m', 'init'])
  return repoPath
}

function makeProgrammableAdapter({ onPrompt = null, onCancel = null } = {}) {
  const listeners = new Set()
  const stopListeners = new Set()
  const prompts = []
  const activePrompts = new Map()
  const heldStops = new Map()
  return {
    id: 'fake-k256-acp',
    prompts,
    async waitPrompt(idx = 0) {
      await waitUntil(() => Boolean(prompts[idx]), { label: `prompt[${idx}] created` })
      await prompts[idx].gate.waitEntered()
      return prompts[idx]
    },
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    onStopChange(fn) { stopListeners.add(fn); return () => stopListeners.delete(fn) },
    emitText(sessionId, text) {
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text })
    },
    emitTool(sessionId, { callId = 'tool-1', name = 'read_file', input = {} } = {}) {
      for (const fn of listeners) fn({ sessionId, type: 'tool.started', callId, name, input })
      for (const fn of listeners) fn({ sessionId, type: 'tool.completed', callId, name, result: 'ok' })
    },
    async createSession({ sessionId, cwd }) { return { sessionId, cwd } },
    async prompt(sessionId, text) {
      const idx = prompts.length
      const gate = createDeferredGate()
      const entry = {
        idx,
        sessionId,
        text: String(text),
        gate,
        resolveResult: { stopReason: 'end_turn' },
        resolve(res = { stopReason: 'end_turn' }) {
          entry.resolveResult = res
          gate.release()
        },
        reject(err) {
          entry.rejectErr = err
          gate.release()
        },
      }
      prompts.push(entry)
      activePrompts.set(sessionId, entry)
      if (onPrompt) {
        const custom = await onPrompt({
          sessionId,
          text: String(text),
          entry,
          emitText: t => this.emitText(sessionId, t),
          emitTool: opts => this.emitTool(sessionId, opts),
        })
        if (custom !== undefined) {
          activePrompts.delete(sessionId)
          return custom
        }
      }
      await gate.enter()
      activePrompts.delete(sessionId)
      if (entry.rejectErr) throw entry.rejectErr
      return entry.resolveResult
    },
    async cancel(sessionId) {
      if (onCancel) {
        return await onCancel({ sessionId, activeEntry: activePrompts.get(sessionId) || null })
      }
      const entry = activePrompts.get(sessionId)
      if (entry) entry.resolve({ stopReason: 'cancelled' })
      return { ok: true }
    },
    holdStop(sessionId, acpSessionId = 'acp-k256-held-1', reason = 'process-exited') {
      const deferred = Promise.withResolvers()
      heldStops.set(sessionId, { acpSessionId, reason, since: Date.now(), deferred })
      for (const fn of stopListeners) fn({ sessionId })
      return deferred
    },
    unconfirmedGatewayStops() {
      return [...heldStops.entries()].map(([kernelId, h]) => ({ kernelId, acpId: h.acpSessionId }))
    },
    inflightGatewayPrompts() { return [] },
    pendingCancellation(sessionId) {
      return heldStops.get(sessionId)?.deferred.promise || null
    },
    heldStops(sessionId) {
      const h = heldStops.get(sessionId)
      return h ? [{ acpSessionId: h.acpSessionId, reason: h.reason, since: h.since }] : []
    },
    acknowledgeStop(sessionId) {
      const h = heldStops.get(sessionId)
      if (!h) return { acknowledged: 0 }
      heldStops.delete(sessionId)
      for (const fn of stopListeners) fn({ sessionId })
      h.deferred.resolve('acknowledged')
      return { acknowledged: 1 }
    },
    async close() {},
  }
}

function bootPair(root, adapter, { coreOptions = {}, emitEvent = null, log = null } = {}) {
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  mkdirSync(workspaceDir, { recursive: true })
  const events = []
  const warns = []
  const effectiveLog = log || {
    info() {},
    debug() {},
    error() {},
    warn(msg, meta) { warns.push({ msg: String(msg || ''), meta }) },
  }
  let core = null
  const runtime = createSessionRuntime({
    dataDir,
    adapter,
    log: effectiveLog,
    emitPluginEvent: (type, data) => {
      void core?.handleRuntimeEvent({ type, data })
    },
  })
  core = createCoreEngine({
    dataDir,
    workspaceDir,
    runtime,
    log: effectiveLog,
    drainOnStartup: false,
    wrappedFailureProbe: { probe: async () => null },
    emitEvent: (type, data) => {
      events.push({ type, data })
      emitEvent?.(type, data)
    },
    ...coreOptions,
  })
  return {
    dataDir,
    workspaceDir,
    runtime,
    core,
    db: core.db,
    o: core.orchestrator,
    events,
    warns,
    close() {
      core.dispose()
      runtime.close()
    },
  }
}

function seedProjectAndAgents(env, repoPath, {
  testCommand = `${process.execPath} -e "process.exit(0)"`,
  autoMergeAfterReview = false,
  builderConfigs = null,
  autoFallback = false,
} = {}) {
  const builder = env.db.saveAgent({
    id: 'ag-k256-builder',
    name: 'K256主程',
    role: 'builder',
    harness: 'hermes-acp',
    provider: 'acme',
    model: 'demo-builder-a',
    autoFallback,
    ...(builderConfigs ? { modelConfigs: builderConfigs } : {}),
  })
  const reviewer = env.db.saveAgent({
    id: 'ag-k256-reviewer',
    name: 'K256审查官',
    role: 'reviewer',
    harness: 'hermes-acp',
    provider: 'demo-gw',
    model: 'demo-reviewer-a',
  })
  const project = env.db.getProject('proj-00000000')
    ? env.db.updateProject('proj-00000000', {
        name: 'k256-proj',
        repoPath,
        defaultBranch: 'main',
        testCommand,
        ownerAgentId: builder.id,
        reviewerAgentId: reviewer.id,
        autoMergeAfterReview,
      })
    : env.db.createProject({
        id: 'proj-00000000',
        name: 'k256-proj',
        repoPath,
        defaultBranch: 'main',
        testCommand,
        ownerAgentId: builder.id,
        reviewerAgentId: reviewer.id,
        autoMergeAfterReview,
      })
  return { builder, reviewer, project }
}

function openExternalLock(dbPath) {
  const conn = new DatabaseSync(dbPath)
  conn.exec('PRAGMA busy_timeout = 5000;')
  conn.exec('BEGIN IMMEDIATE;')
  return {
    conn,
    release() {
      try { conn.exec('ROLLBACK;') } catch {}
      try { conn.close() } catch {}
    },
  }
}

// =============================================================================
// T1. Build single-transaction atomicity (kernel.sqlite + infinite-code.sqlite),
//     lock rollback/buffer, durability invariant, 409/orphan guards & flush replay
// =============================================================================
test('T1: build terminal commits atomically in kernel.sqlite & infinite-code.sqlite; lock rollbacks buffer cleanly and gate concurrent mutations', async t => {
  const { root, defer } = tempDir(t, 'ic-k256-t1-')
  const repoPath = initGitRepo(root)
  let turnCounter = 0
  const adapter = makeProgrammableAdapter({
    onPrompt({ sessionId, emitText }) {
      turnCounter += 1
      emitText(`构建完成总结-turn-${turnCounter}`)
    },
  })
  const env = bootPair(root, adapter)
  defer(() => env.close())
  await env.core.startupRecovery

  const { builder, project } = seedProjectAndAgents(env, repoPath)
  const { todo: t1 } = await env.o.createTodo({ projectId: project.id, title: 'T1正常构建', kind: 'code', agentId: builder.id })

  // 1A. Normal build: single-tx kernel outbox + core applied_settlements + testGate + build_chat reply.
  const s1 = await env.o.startBuild({ todoId: t1.id })
  await adapter.waitPrompt(0)
  writeFileSync(join(env.db.getTodo(t1.id).worktreePath, 'feature-a.txt'), 'hello a\n')
  adapter.prompts[0].resolve({ stopReason: 'end_turn' })

  await waitUntil(() => env.db.getTodo(t1.id).phase === 'review', { label: 'T1A build settled to review' })
  const outbox1 = env.runtime.db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(s1.runId)
  assert.ok(outbox1, 'build settlement_outbox row exists')
  assert.equal(outbox1.todo_id, t1.id)
  assert.equal(outbox1.topic_id, '')
  assert.equal(outbox1.terminal_kind, 'completed')
  assert.ok(Number(outbox1.applied_at) > 0, 'build outbox applied_at stamped')
  assert.equal(JSON.parse(outbox1.payload_json).stage, 'build')
  assert.equal(JSON.parse(outbox1.payload_json).reply, '构建完成总结-turn-1')
  assert.equal(env.db.getAppliedSettlement(s1.runId)?.todoId, t1.id)
  assert.equal(env.db.getTodo(t1.id).testGate?.exitCode, 0)
  assert.equal(env.db.getTodo(t1.id).buildChat.filter(m => m.role === 'assistant').length, 1)

  // 1B. Fault-inject rollback on settlement_outbox INSERT in kernel.sqlite:
  //     proves messages + runs + settlement_outbox share ONE tx AND durability invariant blocks consuming buffered commits.
  const { todo: t2 } = await env.o.createTodo({ projectId: project.id, title: 'T1B运行库事务回滚', kind: 'code', agentId: builder.id })
  const s2 = await env.o.startBuild({ todoId: t2.id })
  await adapter.waitPrompt(1)
  writeFileSync(join(env.db.getTodo(t2.id).worktreePath, 'feature-b.txt'), 'hello b\n')
  const msgCountBefore = env.runtime.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(s2.sessionId).n
  env.runtime.db.exec(`
    CREATE TRIGGER k256_block_build_outbox
    BEFORE INSERT ON settlement_outbox
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  adapter.prompts[1].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => !env.runtime.isRunning(s2.sessionId), { label: 'T1B runtime idle after buffered lock' })
  await new Promise(r => setImmediate(r))
  await new Promise(r => setImmediate(r))

  // Kernel tx rolled back atomically: runs.status still running, no assistant message row, no outbox row.
  assert.equal(env.runtime.db.prepare('SELECT status FROM runs WHERE id = ?').get(s2.runId).status, 'running')
  assert.equal(env.runtime.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(s2.sessionId).n, msgCountBefore)
  assert.equal(env.runtime.db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(s2.runId), undefined)
  // Authoritative read sees buffered completed, and core DB did NOT prematurely consume it!
  assert.equal(env.o.getTodoRunStatus(s2.runId).status, 'completed')
  assert.equal(env.db.getTodo(t2.id).phase, 'building')
  assert.equal(env.db.getTodo(t2.id).buildChat.filter(m => m.role === 'assistant').length, 0)
  // Pending outbox must refuse premature review / merge with 409.
  await assert.rejects(() => env.o.runIndependentReview({ todoId: t2.id }), /待同步的终态结算/)
  await assert.rejects(() => env.o.mergeBuild({ todoId: t2.id, caller: 'user', force: true }), /待同步的终态结算/)

  // Drop trigger and flush -> both DBs commit cleanly ONCE.
  env.runtime.db.exec('DROP TRIGGER k256_block_build_outbox;')
  const flushed2 = await env.o.flushPendingTodoOutbox({ todoId: t2.id })
  assert.equal(flushed2.applied.length, 1)
  assert.equal(env.db.getTodo(t2.id).phase, 'review')
  assert.equal(env.db.getTodo(t2.id).buildChat.filter(m => m.role === 'assistant').length, 1)
  assert.equal(env.db.getTodo(t2.id).testGate?.exitCode, 0)
  assert.ok(Number(env.runtime.db.prepare('SELECT applied_at FROM settlement_outbox WHERE run_id = ?').get(s2.runId).applied_at) > 0)

  // 1C. Fault-inject rollback on applied_settlements INSERT in infinite-code.sqlite:
  //     proves build_chat + cooldown clear + phase + testGate + applied_settlements share ONE tx, and watchdog orphan scan skips pending outbox.
  let fakeNow = Date.now()
  const { todo: t3 } = await env.o.createTodo({ projectId: project.id, title: 'T1C编排库单事务回滚', kind: 'code', agentId: builder.id })
  const s3 = await env.o.startBuild({ todoId: t3.id })
  await adapter.waitPrompt(2)
  writeFileSync(join(env.db.getTodo(t3.id).worktreePath, 'feature-c.txt'), 'hello c\n')
  env.db.recordConfigCooldown({ agentId: builder.id, configId: s3.configId, category: 'rate_limit', reason: 't1c cooldown test' })
  env.db.db.exec(`
    CREATE TRIGGER k256_block_core_applied
    BEFORE INSERT ON applied_settlements
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  adapter.prompts[2].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => env.runtime.getOutboxEntry(s3.runId)?.terminalKind === 'completed', { label: 'T1C outbox committed' })
  await waitUntil(() => env.events.filter(e => e.type === 'core.todo.gate.started' && e.data?.todoId === t3.id).length === 1, { label: 'T1C gate started' })
  // Wait deterministically for the core settlement tx to hit the lock trigger, roll back, and log deferral.
  await waitUntil(
    () => env.warns.some(w => w.msg.includes('todo build settlement deferred') && w.meta?.runId === s3.runId),
    { label: 'T1C deferred rollback logged' },
  )
  await waitUntil(() => !env.o.isCardBusy || !env.db.hasAppliedSettlement(s3.runId), { label: 'T1C rollback settled' })

  // Entire core tx rolled back: 0 assistant replies in build_chat, cooldown NOT cleared, phase still building!
  assert.equal(env.db.getTodo(t3.id).buildChat.filter(m => m.role === 'assistant').length, 0, 'build_chat rolled back atomically')
  assert.equal(env.db.listCooldownsForAgent(builder.id).length, 1, 'cooldown clear rolled back atomically')
  assert.equal(env.db.getTodo(t3.id).phase, 'building')
  assert.equal(env.runtime.getOutboxEntry(s3.runId).appliedAt, null)

  // Watchdog orphan scan far in the future MUST NOT mark a card with pending outbox as RUN_ORPHANED!
  const wdRes = await env.core.tickWatchdog(fakeNow + 24 * 60 * 60 * 1000)
  assert.deepEqual(wdRes.orphaned, [], 'pending todo outbox must protect card from watchdog orphan scan')
  assert.equal(env.db.getTodo(t3.id).phase, 'building')

  // Drop trigger and flush: commits atomically ONCE without re-running the test gate unnecessarily.
  env.db.db.exec('DROP TRIGGER k256_block_core_applied;')
  await env.o.flushPendingTodoOutbox({ todoId: t3.id })
  await waitUntil(() => env.db.getTodo(t3.id).phase === 'review', { label: 'T1C replayed to review' })
  assert.equal(env.db.getTodo(t3.id).buildChat.filter(m => m.role === 'assistant').length, 1)
  assert.equal(env.db.listCooldownsForAgent(builder.id).length, 0)
  assert.ok(Number(env.runtime.getOutboxEntry(s3.runId).appliedAt) > 0)
  assert.equal(env.events.filter(e => e.type === 'core.todo.build.completed' && e.data?.todo?.id === t3.id).length, 1)
  assert.equal(env.events.filter(e => e.type === 'core.todo.gate.started' && e.data?.todoId === t3.id).length, 1, 'cached gate artifact avoided re-running test gate')
})

// =============================================================================
// T2. Build failure/stop under write lock (autoFallback off & on) + cancelBuild idempotency
// =============================================================================
test('T2: build failed terminal under write lock defers and replays once (autoFallback off & on); cancelBuild supersedes cleanly', async t => {
  const { root, defer } = tempDir(t, 'ic-k256-t2-')
  const repoPath = initGitRepo(root)
  const adapter = makeProgrammableAdapter()
  const env = bootPair(root, adapter)
  defer(() => env.close())
  await env.core.startupRecovery

  // 2A: autoFallback=false + real external write lock on infinite-code.sqlite
  const { builder, project } = seedProjectAndAgents(env, repoPath, { autoFallback: false })
  env.db.db.exec('PRAGMA busy_timeout = 30;')
  const { todo: tFail } = await env.o.createTodo({ projectId: project.id, title: 'T2A失败写锁重放', kind: 'code', agentId: builder.id })
  const started = await env.o.startBuild({ todoId: tFail.id })
  await adapter.waitPrompt(0)

  const lock = openExternalLock(env.db.dbPath)
  defer(() => lock.release())
  adapter.prompts[0].reject(new Error('upstream 500 internal failure'))
  await waitUntil(() => env.runtime.getOutboxEntry(started.runId)?.terminalKind === 'failed', { label: 'T2A failed outbox written' })
  // Wait deterministically for live handler lock deferral (past 30ms busy_timeout)
  await waitUntil(
    () => env.warns.some(w => w.msg.includes('todo build failure settlement deferred') && w.meta?.runId === started.runId),
    { label: 'T2A failure deferred on lock' },
  )

  assert.equal(env.db.getTodo(tFail.id).phase, 'building', 'still building while locked')
  assert.equal(env.runtime.getOutboxEntry(started.runId).appliedAt, null)

  lock.release()
  await env.o.flushPendingTodoOutbox({ todoId: tFail.id })
  await waitUntil(() => env.db.getTodo(tFail.id).phase === 'failed', { label: 'T2A replayed to failed' })
  const afterFail = env.db.getTodo(tFail.id)
  assert.equal(afterFail.phase, 'failed')
  assert.equal(afterFail.failedCount, 1)
  assert.match(afterFail.lastError, /upstream 500/)
  assert.ok(Number(env.runtime.getOutboxEntry(started.runId).appliedAt) > 0)
  assert.equal(env.events.filter(e => e.type === 'core.todo.build.failed' && e.data?.todo?.id === tFail.id).length, 1)

  // Repeated concurrent flush is 0-op
  const [f1, f2] = await Promise.all([
    env.o.flushPendingTodoOutbox({ todoId: tFail.id }),
    env.o.flushPendingTodoOutbox({ todoId: tFail.id }),
  ])
  assert.equal(f1.applied.length + f2.applied.length, 0)
  assert.equal(env.db.getTodo(tFail.id).failedCount, 1)

  // 2B: autoFallback=true with two configs + lock on build_failover_prep (trigger on config_cooldowns)
  const fbBuilder = env.db.saveAgent({
    id: 'ag-k256-fb',
    name: 'K256双线主程',
    role: 'builder',
    harness: 'hermes-acp',
    autoFallback: true,
    modelConfigs: [
      { id: 'cfg-primary', label: 'Primary', harness: 'hermes-acp', provider: 'acme', model: 'm-1' },
      { id: 'cfg-backup', label: 'Backup', harness: 'hermes-acp', provider: 'acme', model: 'm-2' },
    ],
  })
  const { todo: tFb } = await env.o.createTodo({ projectId: project.id, title: 'T2B故障切线写锁回滚', kind: 'code', agentId: fbBuilder.id })
  const fbStart = await env.o.startBuild({ todoId: tFb.id, agentId: fbBuilder.id })
  await adapter.waitPrompt(1)
  env.db.db.exec(`
    CREATE TRIGGER k256_block_cooldown_insert
    BEFORE INSERT ON config_cooldowns
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  adapter.prompts[1].reject(new Error('429 rate limit exceeded'))
  await waitUntil(() => env.runtime.getOutboxEntry(fbStart.runId)?.terminalKind === 'failed', { label: 'T2B failed outbox' })
  await waitUntil(
    () => env.warns.some(w => w.msg.includes('build failover prep deferred') && w.meta?.runId === fbStart.runId),
    { label: 'T2B failover deferred on lock' },
  )
  // Locked during build_failover_prep: must NOT have launched backup yet and must NOT leave partial cooldown/phase.
  assert.equal(adapter.prompts.length, 2, 'backup not launched while failover prep rolled back')
  assert.equal(env.db.getTodo(tFb.id).phase, 'building')
  assert.equal(env.runtime.getOutboxEntry(fbStart.runId).appliedAt, null)

  env.db.db.exec('DROP TRIGGER k256_block_cooldown_insert;')
  await env.o.flushPendingTodoOutbox({ todoId: tFb.id })
  await adapter.waitPrompt(2)
  assert.equal(env.db.getTodo(tFb.id).activeConfigId, 'cfg-backup', 'failover switched to backup config cleanly once unlocked')
  assert.equal(env.db.getAppliedSettlement(fbStart.runId)?.result?.failover, true)
  assert.equal(env.db.getAppliedSettlement(fbStart.runId)?.result?.fallbackConfigId, 'cfg-backup')
  assert.equal(env.runtime.listPendingOutbox({ todoId: tFb.id }).length, 0)

  // 2C: Explicit cancelBuild records applied_settlements so late flush/reboot never corrupts cancelled card.
  const cancelled = await env.o.cancelBuild({ todoId: tFb.id, reason: '手动取消测试' })
  assert.equal(cancelled.ok, true)
  assert.equal(env.db.getTodo(tFb.id).phase, 'todo')
  const flushAfterCancel = await env.o.flushPendingTodoOutbox({ todoId: tFb.id })
  assert.equal(flushAfterCancel.applied.length, 0)
  assert.equal(env.db.getTodo(tFb.id).phase, 'todo')
})

// =============================================================================
// T3. Independent Review single-tx atomicity, reviewSha binding, dirty-worktree
//     invalidation, concurrent idempotency & reworkCount single-increment
// =============================================================================
test('T3: review outbox preserves reviewSha binding, invalidates dirty worktree on replay, and prevents duplicate conclusions/reworkCount', async t => {
  const { root, defer } = tempDir(t, 'ic-k256-t3-')
  const repoPath = initGitRepo(root)
  let nextReply = '构建完成'
  const adapter = makeProgrammableAdapter({
    onPrompt({ sessionId, emitText }) {
      emitText(nextReply)
    },
  })
  const env = bootPair(root, adapter)
  defer(() => env.close())
  await env.core.startupRecovery

  const { builder, reviewer, project } = seedProjectAndAgents(env, repoPath, { autoMergeAfterReview: false })

  // Helper to build a code card cleanly into `review`
  async function buildCard(title, fileName, content) {
    nextReply = `完成 ${title}`
    const { todo } = await env.o.createTodo({ projectId: project.id, title, kind: 'code', agentId: builder.id })
    const idx = adapter.prompts.length
    await env.o.startBuild({ todoId: todo.id })
    await adapter.waitPrompt(idx)
    writeFileSync(join(env.db.getTodo(todo.id).worktreePath, fileName), content)
    adapter.prompts[idx].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => env.db.getTodo(todo.id).phase === 'review', { label: `${title} built` })
    return env.db.getTodo(todo.id)
  }

  // 3A. APPROVED review under applied_settlements write-lock rollback -> concurrent replay -> single reviewSha + single reply.
  const cardA = await buildCard('T3A审查原子性', 'a.txt', 'alpha\n')
  nextReply = '代码核验无问题。\nVERDICT: APPROVED'
  const revIdxA = adapter.prompts.length
  const revA = await env.o.runIndependentReview({ todoId: cardA.id, reviewerAgentId: reviewer.id })
  await adapter.waitPrompt(revIdxA)

  env.db.db.exec(`
    CREATE TRIGGER k256_block_review_applied
    BEFORE INSERT ON applied_settlements
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  adapter.prompts[revIdxA].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => env.runtime.getOutboxEntry(revA.runId)?.terminalKind === 'completed', { label: 'T3A review outbox' })
  await waitUntil(
    () => env.warns.some(w => w.msg.includes('todo review settlement deferred') && w.meta?.runId === revA.runId),
    { label: 'T3A review deferred rollback logged' },
  )

  // Rolled back atomically: zero assistant review reply, no reviewSha, still reviewing!
  assert.equal(env.db.getTodo(cardA.id).phase, 'reviewing')
  assert.equal(env.db.getTodo(cardA.id).reviewSha, '')
  assert.equal(env.db.getTodo(cardA.id).buildChat.filter(m => m.role === 'assistant' && m.src === 'review').length, 0)
  assert.equal(env.runtime.getOutboxEntry(revA.runId).appliedAt, null)

  env.db.db.exec('DROP TRIGGER k256_block_review_applied;')
  // Fire 3 concurrent flushes + duplicate handleRuntimeEvent simultaneously.
  await Promise.all([
    env.o.flushPendingTodoOutbox({ todoId: cardA.id }),
    env.o.flushPendingTodoOutbox({ todoId: cardA.id }),
    env.o.flushPendingOutbox({ todoId: cardA.id }),
    env.o.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: revA.sessionId, run_id: revA.runId } }),
  ])
  await waitUntil(() => env.db.getTodo(cardA.id).phase === 'review', { label: 'T3A settled to review' })
  const settledA = env.db.getTodo(cardA.id)
  assert.equal(settledA.phase, 'review')
  assert.equal(settledA.review?.verdict, 'APPROVED')
  assert.equal(settledA.reviewSha, revA.headSha, 'reviewSha bound strictly to targetHeadSha')
  assert.equal(settledA.buildChat.filter(m => m.role === 'assistant' && m.src === 'review').length, 1, 'review reply written exactly once')
  assert.equal(env.events.filter(e => e.type === 'core.todo.review.approved' && e.data?.todo?.id === cardA.id).length, 1)
  assert.ok(Number(env.runtime.getOutboxEntry(revA.runId).appliedAt) > 0)

  // 3B. Dirty worktree created while review outbox is locked -> replay MUST mark review stale and clear reviewSha!
  const cardB = await buildCard('T3B脏工作树失效', 'b.txt', 'beta\n')
  nextReply = '全部通过。\nVERDICT: APPROVED'
  const revIdxB = adapter.prompts.length
  const revB = await env.o.runIndependentReview({ todoId: cardB.id, reviewerAgentId: reviewer.id })
  await adapter.waitPrompt(revIdxB)

  env.db.db.exec(`
    CREATE TRIGGER k256_block_review_b
    BEFORE INSERT ON applied_settlements
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  adapter.prompts[revIdxB].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => env.runtime.getOutboxEntry(revB.runId)?.terminalKind === 'completed', { label: 'T3B review outbox' })
  await waitUntil(
    () => env.warns.some(w => w.msg.includes('todo review settlement deferred') && w.meta?.runId === revB.runId),
    { label: 'T3B review deferred rollback logged' },
  )
  // Mutate worktree BEFORE lock clears!
  writeFileSync(join(cardB.worktreePath, 'tampered.txt'), 'dirty after review\n')
  env.db.db.exec('DROP TRIGGER k256_block_review_b;')
  await env.o.flushPendingTodoOutbox({ todoId: cardB.id })
  await waitUntil(() => env.db.getTodo(cardB.id).phase === 'failed', { label: 'T3B stale review applied' })
  const settledB = env.db.getTodo(cardB.id)
  assert.equal(settledB.phase, 'failed', 'dirty worktree invalidates review on replay')
  assert.equal(settledB.reviewSha, '', 'stale review must NOT bind reviewSha')
  assert.equal(settledB.review?.stale, true)

  // 3C. CHANGES_REQUESTED crash between infinite-code.sqlite commit and kernel.sqlite applied_at stamp:
  //     reboot MUST NOT increment reworkCount twice!
  const cardC = await buildCard('T3C返工计数防重', 'c.txt', 'gamma\n')
  nextReply = '存在缺陷需修改。\nVERDICT: CHANGES_REQUESTED'
  const revIdxC = adapter.prompts.length
  const revC = await env.o.runIndependentReview({ todoId: cardC.id, reviewerAgentId: reviewer.id })
  await adapter.waitPrompt(revIdxC)
  adapter.prompts[revIdxC].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => env.db.getTodo(cardC.id).phase === 'review' && env.db.getTodo(cardC.id).review?.verdict === 'CHANGES_REQUESTED', { label: 'T3C changes requested' })
  assert.equal(env.db.getTodo(cardC.id).reworkCount, 1)

  // Clear applied_at to simulate crash right before applied_at stamp, then reboot.
  env.runtime.db.prepare('UPDATE settlement_outbox SET applied_at = NULL WHERE run_id = ?').run(revC.runId)
  env.close()

  const rebooted = bootPair(root, makeProgrammableAdapter())
  defer(() => rebooted.close())
  const report = await rebooted.core.startupRecovery
  assert.equal(report.interrupted.length, 0)
  assert.equal(rebooted.db.getTodo(cardC.id).reworkCount, 1, 'reworkCount must stay 1 across reboot')
  assert.equal(rebooted.db.getTodo(cardC.id).buildChat.filter(m => m.role === 'assistant' && m.src === 'review').length, 1)
  assert.ok(Number(rebooted.runtime.getOutboxEntry(revC.runId).appliedAt) > 0, 'applied_at repaired idempotently at boot')
})

// =============================================================================
// T4. Merge terminal outbox (merge_completed / merge_failed / kernel-lock buffer),
//     duplicate-merge refusal & concurrent same-repo autoMergeAfterReview
// =============================================================================
test('T4: merge outbox recovers from core/kernel write locks without duplicate merge and serializes concurrent autoMergeAfterReview', async t => {
  const { root, defer } = tempDir(t, 'ic-k256-t4-')
  const repoPath = initGitRepo(root)
  let nextReply = '构建完成'
  const adapter = makeProgrammableAdapter({
    onPrompt({ emitText }) { emitText(nextReply) },
  })
  const env = bootPair(root, adapter)
  defer(() => env.close())
  await env.core.startupRecovery

  const { builder, reviewer, project } = seedProjectAndAgents(env, repoPath, { autoMergeAfterReview: false })

  async function buildAndApprove(title, fileName, content, { projectId = project.id } = {}) {
    nextReply = `完成 ${title}`
    const { todo } = await env.o.createTodo({ projectId, title, kind: 'code', agentId: builder.id })
    const bIdx = adapter.prompts.length
    await env.o.startBuild({ todoId: todo.id })
    await adapter.waitPrompt(bIdx)
    writeFileSync(join(env.db.getTodo(todo.id).worktreePath, fileName), content)
    adapter.prompts[bIdx].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => env.db.getTodo(todo.id).phase === 'review', { label: `${title} built` })

    nextReply = `审查通过 ${title}\nVERDICT: APPROVED`
    const rIdx = adapter.prompts.length
    await env.o.runIndependentReview({ todoId: todo.id, reviewerAgentId: reviewer.id })
    await adapter.waitPrompt(rIdx)
    adapter.prompts[rIdx].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => env.db.getTodo(todo.id).phase === 'review' && env.db.getTodo(todo.id).review?.verdict === 'APPROVED', { label: `${title} approved` })
    return env.db.getTodo(todo.id)
  }

  // 4A. Git merge succeeds, then infinite-code.sqlite applied_settlements trigger rolls back core tx!
  const cardA = await buildAndApprove('T4A合入写锁恢复', 'merged-a.txt', 'merge a\n')
  const { todo: depCard } = await env.o.createTodo({
    projectId: project.id,
    title: 'T4A下游依赖卡',
    kind: 'code',
    agentId: builder.id,
    dependsOn: [cardA.id],
  })
  env.db.db.exec(`
    CREATE TRIGGER k256_block_merge_applied
    BEFORE INSERT ON applied_settlements
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  const mergeDeferred = await env.o.mergeBuild({ todoId: cardA.id, caller: 'chief' })
  assert.equal(mergeDeferred.ok, true)
  assert.equal(mergeDeferred.deferred, true)
  assert.equal(mergeDeferred.settlementPending, true)
  const expectedSha = mergeDeferred.merge.mergeCommitSha
  const mergeRunId = `merge:${cardA.id}:${expectedSha}`

  // Git ALREADY merged into main, kernel.sqlite HAS durable merge_completed outbox, core DB rolled back cleanly!
  assert.equal(git(repoPath, ['rev-parse', 'main']), expectedSha)
  assert.equal(env.runtime.getOutboxEntry(mergeRunId)?.terminalKind, 'merge_completed')
  assert.equal(env.runtime.getOutboxEntry(mergeRunId)?.appliedAt, null)
  assert.equal(env.db.getTodo(cardA.id).phase, 'merging', 'core DB rolled back atomically to merging')
  assert.equal(env.db.listPendingWorkJournal(cardA.id).length, 0, 'work_journal_pending rolled back atomically')
  // Duplicate merge / retryMerge / cancelBuild(discard) MUST be blocked while merge outbox is pending!
  await assert.rejects(() => env.o.mergeBuild({ todoId: cardA.id, caller: 'chief' }), /待同步的终态结算/)
  await assert.rejects(() => env.o.retryMerge({ todoId: cardA.id }), /待同步的终态结算/)

  // Release lock and flush -> card moves to done ONCE, dependent card unlocked ONCE, duplicate merge gets 409!
  env.db.db.exec('DROP TRIGGER k256_block_merge_applied;')
  const flushedMerge = await env.o.flushPendingTodoOutbox({ todoId: cardA.id })
  assert.equal(flushedMerge.applied.length, 1)
  const doneA = env.db.getTodo(cardA.id)
  assert.equal(doneA.phase, 'done')
  assert.equal(doneA.mergeCommitSha, expectedSha)
  assert.ok(Number(env.runtime.getOutboxEntry(mergeRunId).appliedAt) > 0)
  assert.equal(env.db.listWorkJournal({ todoId: cardA.id }).filter(j => j.eventKind === 'merged').length, 1)
  assert.ok(env.db.getTodo(depCard.id).timeline.some(e => String(e.event || '').includes('全部依赖已解锁')))
  await assert.rejects(() => env.o.mergeBuild({ todoId: cardA.id, caller: 'chief' }), /已结束，请勿重复完成或合入/)

  // 4B. Git merge conflict (`merge_failed`) while infinite-code.sqlite is locked -> outbox preserves real conflict error!
  const cardConflict = await buildAndApprove('T4B冲突合入写锁', 'index.txt', 'branch version\n')
  // Advance main on the same file to force a deterministic Git merge conflict
  writeFileSync(join(repoPath, 'index.txt'), 'main conflicting version\n')
  git(repoPath, ['add', 'index.txt'])
  git(repoPath, ['commit', '-m', 'conflict on main'])

  env.db.db.exec(`
    CREATE TRIGGER k256_block_merge_fail
    BEFORE INSERT ON applied_settlements
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  await assert.rejects(() => env.o.mergeBuild({ todoId: cardConflict.id, caller: 'chief' }), /conflict|冲突|合并分支/)
  // Core DB rolled back to merging while kernel.sqlite recorded durable merge_failed outbox!
  assert.equal(env.db.getTodo(cardConflict.id).phase, 'merging')
  const failOutboxes = env.runtime.listPendingOutbox({ todoId: cardConflict.id })
  assert.equal(failOutboxes.length, 1)
  assert.equal(failOutboxes[0].terminalKind, 'merge_failed')

  env.db.db.exec('DROP TRIGGER k256_block_merge_fail;')
  const flushedFail = await env.o.flushPendingTodoOutbox({ todoId: cardConflict.id })
  assert.equal(flushedFail.applied.length, 1)
  const failedConflict = env.db.getTodo(cardConflict.id)
  assert.equal(failedConflict.phase, 'failed')
  assert.match(failedConflict.lastError, /conflict|冲突|合并分支/)
  assert.ok(Number(env.runtime.getOutboxEntry(failOutboxes[0].runId).appliedAt) > 0)

  // 4C. Kernel DB write lock during commitExternalOutbox right after Git merge succeeds -> durability invariant holds!
  const cardKLock = await buildAndApprove('T4C运行库写锁合入缓冲', 'klock.txt', 'klock\n')
  env.runtime.db.exec(`
    CREATE TRIGGER k256_block_kernel_merge
    BEFORE INSERT ON settlement_outbox
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  const kLockRes = await env.o.mergeBuild({ todoId: cardKLock.id, caller: 'chief' })
  assert.equal(kLockRes.ok, true)
  assert.equal(kLockRes.deferred, true)
  const kLockRunId = `merge:${cardKLock.id}:${kLockRes.merge.mergeCommitSha}`
  // Buffered in kernel -> authoritative entry preserves merge_completed + payload, and core DB MUST NOT consume while kernel.sqlite stays locked!
  const bufferedMergeEntry = env.runtime.getOutboxEntry(kLockRunId)
  assert.equal(bufferedMergeEntry?.buffered, true)
  assert.equal(bufferedMergeEntry?.terminalKind, 'merge_completed')
  assert.equal(bufferedMergeEntry?.payload?.mergeCommitSha, kLockRes.merge.mergeCommitSha)
  const flushWhileKernelLocked = await env.o.flushPendingTodoOutbox({ todoId: cardKLock.id })
  assert.equal(flushWhileKernelLocked.applied.length, 0)
  assert.equal(flushWhileKernelLocked.deferred.length, 1)
  assert.equal(env.db.getTodo(cardKLock.id).phase, 'merging')
  assert.equal(env.db.hasAppliedSettlement(kLockRunId), false)
  env.runtime.db.exec('DROP TRIGGER k256_block_kernel_merge;')
  const flushedKLock = await env.o.flushPendingTodoOutbox({ todoId: cardKLock.id })
  assert.equal(flushedKLock.applied.length, 1)
  assert.equal(env.db.getTodo(cardKLock.id).phase, 'done')
  assert.equal(env.db.getTodo(cardKLock.id).mergeCommitSha, kLockRes.merge.mergeCommitSha)

  // 4D. Two concurrent cards in the SAME repo with autoMergeAfterReview=true:
  //     the merge queue serializes both cleanly, 1 summary card each, zero duplicate merges!
  env.db.updateProject(project.id, { autoMergeAfterReview: true })
  const c1 = await (async () => {
    nextReply = '完成并发1'
    const { todo } = await env.o.createTodo({ projectId: project.id, title: 'T4D并发自动合入1', kind: 'code', agentId: builder.id })
    const i = adapter.prompts.length
    await env.o.startBuild({ todoId: todo.id })
    await adapter.waitPrompt(i)
    writeFileSync(join(env.db.getTodo(todo.id).worktreePath, 'auto1.txt'), 'auto 1\n')
    adapter.prompts[i].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => env.db.getTodo(todo.id).phase === 'review', { label: 'T4D c1 built' })
    return env.db.getTodo(todo.id)
  })()
  const c2 = await (async () => {
    nextReply = '完成并发2'
    const { todo } = await env.o.createTodo({ projectId: project.id, title: 'T4D并发自动合入2', kind: 'code', agentId: builder.id })
    const i = adapter.prompts.length
    await env.o.startBuild({ todoId: todo.id })
    await adapter.waitPrompt(i)
    writeFileSync(join(env.db.getTodo(todo.id).worktreePath, 'auto2.txt'), 'auto 2\n')
    adapter.prompts[i].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => env.db.getTodo(todo.id).phase === 'review', { label: 'T4D c2 built' })
    return env.db.getTodo(todo.id)
  })()

  nextReply = '并发自动合入通过。\nVERDICT: APPROVED'
  const rIdx1 = adapter.prompts.length
  await env.o.runIndependentReview({ todoId: c1.id, reviewerAgentId: reviewer.id })
  await adapter.waitPrompt(rIdx1)
  const rIdx2 = adapter.prompts.length
  await env.o.runIndependentReview({ todoId: c2.id, reviewerAgentId: reviewer.id })
  await adapter.waitPrompt(rIdx2)

  // Release BOTH reviews simultaneously to exercise the merge queue + merge outbox!
  adapter.prompts[rIdx1].resolve({ stopReason: 'end_turn' })
  adapter.prompts[rIdx2].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => env.db.getTodo(c1.id).phase === 'done' && env.db.getTodo(c2.id).phase === 'done', { label: 'T4D both auto-merged' })

  assert.ok(env.db.getTodo(c1.id).mergeCommitSha)
  assert.ok(env.db.getTodo(c2.id).mergeCommitSha)
  assert.notEqual(env.db.getTodo(c1.id).mergeCommitSha, env.db.getTodo(c2.id).mergeCommitSha)
  assert.equal(existsSync(join(repoPath, 'auto1.txt')), true)
  assert.equal(existsSync(join(repoPath, 'auto2.txt')), true)
  assert.equal(env.db.listCards({ todoId: c1.id, kind: 'note', includeClosed: true }).cards.length, 1)
  assert.equal(env.db.listCards({ todoId: c2.id, kind: 'note', includeClosed: true }).cards.length, 1)
  assert.equal((await env.o.flushPendingOutbox()).applied.length, 0)
})

// =============================================================================
// T5. Cross-todo ownership conflict holding & #130 unconfirmed stop fail-closed
// =============================================================================
test('T5: outbox verifies todo/session ownership (holds conflicts) and preserves #130 unconfirmed stop across reboot until confirmStopped', async t => {
  // 5A. Cross-todo session conflict holding
  {
    const { root, defer } = tempDir(t, 'ic-k256-t5a-')
    const repoPath = initGitRepo(root)
    const env = bootPair(root, makeProgrammableAdapter())
    defer(() => env.close())
    await env.core.startupRecovery
    const { builder, project } = seedProjectAndAgents(env, repoPath)
    const { todo: todoA } = await env.o.createTodo({ projectId: project.id, title: 'T5A卡A', kind: 'code', agentId: builder.id })
    const { todo: todoB } = await env.o.createTodo({ projectId: project.id, title: 'T5A卡B', kind: 'code', agentId: builder.id })
    const sess = env.runtime.createSession({ title: 'shared-bad', role: 'builder' })
    // Corrupt core DB so BOTH todoA and todoB reference the same sessionId, plus a pending outbox row for todoA.
    env.db.updateTodo(todoA.id, { phase: 'building', sessionId: sess.id })
    env.db.updateTodo(todoB.id, { phase: 'building', sessionId: sess.id })
    const runId = 'run-k256-conflict'
    const now = Date.now()
    env.runtime.db.prepare('INSERT INTO runs (id, session_id, status, input, ended_at, created_at, topic_id, todo_id) VALUES (?,?,?,?,?,?,?,?)')
      .run(runId, sess.id, 'completed', 'hi', now, now, '', todoA.id)
    env.runtime.db.prepare('INSERT INTO settlement_outbox (run_id, session_id, topic_id, todo_id, terminal_kind, payload_json, created_at, applied_at) VALUES (?,?,?,?,?,?,?,NULL)')
      .run(runId, sess.id, '', todoA.id, 'completed', JSON.stringify({ version: 1, stage: 'build', todoId: todoA.id, reply: '冲突正文' }), now)
    env.close()

    const rebooted = bootPair(root, makeProgrammableAdapter())
    defer(() => rebooted.close())
    const report = await rebooted.core.startupRecovery
    assert.equal(report.outboxConflicts.length, 1)
    assert.equal(report.outboxConflicts[0].reason, 'cross_todo_session_mismatch')
    // Neither card was corrupted or interrupted; outbox stays pending & visible in diagnostics!
    assert.equal(rebooted.db.getTodo(todoA.id).phase, 'building')
    assert.equal(rebooted.db.getTodo(todoB.id).phase, 'building')
    assert.equal(rebooted.db.getTodo(todoA.id).buildChat.length, 0)
    assert.equal(rebooted.runtime.getOutboxEntry(runId).appliedAt, null)
    const diag = await rebooted.o.getDiagnostics()
    assert.equal(diag.settlementOutbox.conflicts.length, 1)
    assert.equal(diag.settlementOutbox.pendingTodos, 1)
  }

  // 5B. #130 unconfirmed stop on a failed build outbox across reboot: fail-closed until confirmStopped!
  {
    const { root, defer } = tempDir(t, 'ic-k256-t5b-')
    const repoPath = initGitRepo(root)
    const adapter1 = makeProgrammableAdapter()
    const env1 = bootPair(root, adapter1)
    defer(() => env1.close())
    await env1.core.startupRecovery
    const { builder, project } = seedProjectAndAgents(env1, repoPath)
    const { todo } = await env1.o.createTodo({ projectId: project.id, title: 'T5B未确认停止保底', kind: 'code', agentId: builder.id })
    const started = await env1.o.startBuild({ todoId: todo.id })
    await adapter1.waitPrompt(0)

    // Hold #130 gateway stop BEFORE failing the run (simulates process exit under in-flight gateway turn).
    adapter1.holdStop(started.sessionId, 'acp-gw-k256-1', 'process-exited')
    adapter1.prompts[0].reject(new Error('ACP process exited unexpectedly'))
    await waitUntil(() => env1.runtime.getOutboxEntry(started.runId)?.terminalKind === 'failed', { label: 'T5B failed outbox committed' })
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))
    // Must stay held in building while #130 stop is unconfirmed!
    assert.equal(env1.db.getTodo(todo.id).phase, 'building')
    assert.equal(env1.runtime.getOutboxEntry(started.runId).appliedAt, null)
    env1.close()

    // Reboot fresh kernel: restoredStops keeps the unconfirmed stop AND outbox MUST stay held until confirmStopped!
    const env2 = bootPair(root, makeProgrammableAdapter())
    defer(() => env2.close())
    const report = await env2.core.startupRecovery
    assert.equal(report.interrupted.length, 0, 'held #130 stop must NOT be interrupted at boot')
    assert.equal(env2.db.getTodo(todo.id).phase, 'building')
    assert.equal(env2.runtime.getOutboxEntry(started.runId).appliedAt, null)
    assert.equal((await env2.o.flushPendingTodoOutbox({ todoId: todo.id })).applied.length, 0, 'flush before confirmStopped stays fail-closed')
    assert.equal(env2.db.getTodo(todo.id).phase, 'building')

    // User confirms stop -> settles the authoritative failed outbox ONCE (preserving original error, NOT KERNEL_RESTART_INTERRUPTED)!
    const confirmed = await env2.o.confirmStopped({ todoId: todo.id })
    assert.equal(confirmed.ok, true)
    const finalTodo = env2.db.getTodo(todo.id)
    assert.equal(finalTodo.phase, 'failed')
    assert.match(finalTodo.lastError, /ACP process exited unexpectedly/)
    assert.doesNotMatch(finalTodo.lastError, /内核重启/)
    assert.ok(Number(env2.runtime.getOutboxEntry(started.runId).appliedAt) > 0)
  }
})

// =============================================================================
// T6. Legacy DB migration compatibility (pre-#254 & pre-#256) + legacy completed
//     build/review boot recovery
// =============================================================================
test('T6: legacy pre-outbox databases migrate idempotently and recover completed build & review runs at boot', async t => {
  const { root, defer } = tempDir(t, 'ic-k256-t6-')
  const repoPath = initGitRepo(root)
  const seed = bootPair(root, makeProgrammableAdapter())
  await seed.core.startupRecovery
  const { builder, reviewer, project } = seedProjectAndAgents(seed, repoPath, { autoMergeAfterReview: false })

  // Seed a legacy no-code build card (deliverable text >= sufficient) AND a legacy reviewing code card
  const { todo: legacyBuild } = await seed.o.createTodo({ projectId: project.id, title: '旧库已完成构建卡', kind: 'research', agentId: builder.id })
  const { todo: legacyReview } = await seed.o.createTodo({ projectId: project.id, title: '旧库已完成审查卡', kind: 'code', agentId: builder.id, reviewerAgentId: reviewer.id })
  const bSess = seed.runtime.createSession({ title: 'legacy-build', role: 'builder' })
  const rSess = seed.runtime.createSession({ title: 'legacy-review', role: 'reviewer' })
  const now = Date.now()
  const legacyBuildRunId = 'run-legacy-build-ok'
  const legacyReviewRunId = 'run-legacy-review-ok'

  seed.db.updateTodo(legacyBuild.id, { phase: 'building', sessionId: bSess.id })
  seed.db.updateTodo(legacyReview.id, { phase: 'reviewing', reviewSessionId: rSess.id, reviewerAgentId: reviewer.id })

  const legacyBuildReply = '## 调研结论\n\n已完成 `src/core/orchestrator.mjs` 旧库构建调研核验（rc=0），详见 `docs/known-limitations.md` 与 `src/session-runtime.mjs`，确认现有接口兼容无需额外迁移步骤。'.repeat(2)
  const legacyReviewReply = '核对全部改动与边界条件，未发现缺陷。\nVERDICT: APPROVED'
  seed.runtime.db.prepare('INSERT INTO runs (id, session_id, status, input, started_at, ended_at, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(legacyBuildRunId, bSess.id, 'completed', 'build prompt', now + 10, now + 50, now + 10)
  seed.runtime.db.prepare('INSERT INTO messages (id, session_id, role, content, timestamp) VALUES (?,?,?,?,?)')
    .run('msg-lb-a', bSess.id, 'assistant', legacyBuildReply, now + 50)
  seed.runtime.db.prepare('INSERT INTO runs (id, session_id, status, input, started_at, ended_at, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(legacyReviewRunId, rSess.id, 'completed', 'review prompt', now + 10, now + 50, now + 10)
  seed.runtime.db.prepare('INSERT INTO messages (id, session_id, role, content, timestamp) VALUES (?,?,?,?,?)')
    .run('msg-lr-a', rSess.id, 'assistant', legacyReviewReply, now + 50)

  const kernelDbPath = join(root, 'data', 'kernel.sqlite')
  const coreDbPath = seed.db.dbPath
  seed.close()

  // Strip OPT-5 tables & columns to simulate a true pre-#254 on-disk schema
  const rawKernel = new DatabaseSync(kernelDbPath)
  rawKernel.exec(`
    DROP TABLE settlement_outbox;
    ALTER TABLE runs DROP COLUMN topic_id;
    ALTER TABLE runs DROP COLUMN todo_id;
    ALTER TABLE runs DROP COLUMN stop_intent;
    ALTER TABLE runs DROP COLUMN settlement_meta_json;
  `)
  rawKernel.close()
  const rawCore = new DatabaseSync(coreDbPath)
  rawCore.exec('DROP TABLE applied_settlements;')
  rawCore.close()

  // First boot after upgrade: migrates schema and recovers BOTH completed build and review runs!
  const upgraded = bootPair(root, makeProgrammableAdapter())
  defer(() => upgraded.close())
  const report = await upgraded.core.startupRecovery
  assert.equal(report.errors.length, 0)
  assert.equal(report.interrupted.length, 0, 'legacy completed build/review must NOT be marked interrupted')
  assert.ok(upgraded.runtime.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_settlement_outbox_todo'").get())
  assert.ok(upgraded.db.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_applied_settlements_todo'").get())

  const recBuild = upgraded.db.getTodo(legacyBuild.id)
  assert.equal(recBuild.phase, 'review')
  assert.equal(recBuild.deliverable?.delivered, true)
  assert.equal(recBuild.buildChat.filter(m => m.runId === legacyBuildRunId).length, 1)

  const recReview = upgraded.db.getTodo(legacyReview.id)
  assert.equal(recReview.phase, 'review')
  assert.equal(recReview.review?.verdict, 'APPROVED')
  assert.equal(recReview.buildChat.filter(m => m.runId === legacyReviewRunId).length, 1)
  upgraded.close()

  // Second boot: strictly idempotent (zero duplicate messages)
  const boot2 = bootPair(root, makeProgrammableAdapter())
  defer(() => boot2.close())
  const report2 = await boot2.core.startupRecovery
  assert.equal(report2.todoOutboxReplayed.length, 0)
  assert.equal(boot2.db.getTodo(legacyBuild.id).buildChat.filter(m => m.runId === legacyBuildRunId).length, 1)
  assert.equal(boot2.db.getTodo(legacyReview.id).buildChat.filter(m => m.runId === legacyReviewRunId).length, 1)
})

// =============================================================================
// T7. Real child-process SIGKILL fault injection across build, review, and merge
// =============================================================================
function writeTodoSigkillWorker(workerPath) {
  const code = `
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const repoRoot = process.env.K256_REPO_ROOT
const root = process.env.K256_ROOT
const mode = process.argv[2]

const { createCoreEngine } = await import(pathToFileURL(join(repoRoot, 'src/core/index.mjs')).href)
const { createSessionRuntime } = await import(pathToFileURL(join(repoRoot, 'src/session-runtime.mjs')).href)
const { createFileGate, waitUntil } = await import(pathToFileURL(join(repoRoot, 'test/helpers/deterministic.mjs')).href)

function atomicWriteJson(path, obj) {
  const tmp = path + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(obj))
  renameSync(tmp, path)
}

function makeWorkerAdapter({ replyText, writeFileName = '', writeFileContent = '', replyGate = null, getWorktree = null }) {
  const listeners = new Set()
  return {
    id: 'fake-k256-sigkill-acp',
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId, cwd }) { return { sessionId, cwd } },
    async prompt(sessionId) {
      if (replyGate) {
        await waitUntil(() => existsSync(replyGate.releasePath), { timeoutMs: 20_000, intervalMs: 10, label: 'sigkill reply gate' })
      }
      if (writeFileName && getWorktree) {
        const wt = getWorktree()
        if (wt) writeFileSync(join(wt, writeFileName), writeFileContent)
      }
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: replyText })
      return { stopReason: 'end_turn' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
}

const dataDir = join(root, 'data')
const workspaceDir = join(root, 'ws')
mkdirSync(workspaceDir, { recursive: true })
const repoPath = join(root, 'repo')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function ensureEntities(core, { autoMergeAfterReview = false } = {}) {
  const builder = core.db.saveAgent({
    id: 'ag-k256-sig-b', name: 'Sig主程', role: 'builder', harness: 'hermes-acp', provider: 'acme', model: 'm-b',
  })
  const reviewer = core.db.saveAgent({
    id: 'ag-k256-sig-r', name: 'Sig审查官', role: 'reviewer', harness: 'hermes-acp', provider: 'demo-gw', model: 'm-r',
  })
  const project = core.db.getProject('proj-00000000')
    ? core.db.updateProject('proj-00000000', {
        name: 'k256-sig',
        repoPath,
        defaultBranch: 'main',
        testCommand: process.execPath + ' -e "process.exit(0)"',
        ownerAgentId: builder.id,
        reviewerAgentId: reviewer.id,
        autoMergeAfterReview,
      })
    : core.db.createProject({
        id: 'proj-00000000',
        name: 'k256-sig',
        repoPath,
        defaultBranch: 'main',
        testCommand: process.execPath + ' -e "process.exit(0)"',
        ownerAgentId: builder.id,
        reviewerAgentId: reviewer.id,
        autoMergeAfterReview,
      })
  return { builder, reviewer, project }
}

if (mode === 'child1-build-pre-commit') {
  const replyText = process.argv[3]
  const startedGate = createFileGate(root, 'started')
  const replyGate = createFileGate(root, 'reply')
  const deferredGate = createFileGate(root, 'deferred')
  let todoId = ''
  let core = null
  const spyLog = {
    info() {}, debug() {}, error() {},
    warn(msg) {
      const s = String(msg || '')
      if (s.includes('todo build') && s.includes('deferred')) deferredGate.markReady(String(process.pid))
    },
  }
  const adapter = makeWorkerAdapter({
    replyText,
    writeFileName: 'sigkill-build.txt',
    writeFileContent: 'built before sigkill\\n',
    replyGate,
    getWorktree: () => (todoId ? core.db.getTodo(todoId)?.worktreePath : ''),
  })
  const runtime = createSessionRuntime({
    dataDir, adapter, log: spyLog,
    emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  core = createCoreEngine({ dataDir, workspaceDir, runtime, log: spyLog, drainOnStartup: false })
  await core.startupRecovery
  core.db.db.exec('PRAGMA busy_timeout = 30;')
  const { builder, project } = ensureEntities(core)
  const { todo } = await core.orchestrator.createTodo({ projectId: project.id, title: 'SIGKILL构建恢复', kind: 'code', agentId: builder.id })
  todoId = todo.id
  const started = await core.orchestrator.startBuild({ todoId: todo.id })
  startedGate.markReady(JSON.stringify({ pid: process.pid, todoId: todo.id, runId: started.runId, sessionId: started.sessionId }))
  setInterval(() => {}, 60_000)
}

if (mode === 'child1-review-pre-commit' || mode === 'child1-review-pre-stamp') {
  const replyText = process.argv[3]
  const autoMerge = process.argv[4] === '1'
  const startedGate = createFileGate(root, 'started')
  const replyGate = mode === 'child1-review-pre-commit' ? createFileGate(root, 'reply') : null
  const windowGate = createFileGate(root, 'window')
  let core = null
  let todoId = ''
  const spyLog = {
    info() {}, debug() {}, error() {},
    warn(msg) {
      if (String(msg || '').includes('todo review settlement deferred')) windowGate.markReady(String(process.pid))
    },
  }
  let turn = 0
  const listeners = new Set()
  const adapter = {
    id: 'fake-k256-sig-rev',
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId, cwd }) { return { sessionId, cwd } },
    async prompt(sessionId) {
      turn += 1
      if (turn === 1) {
        writeFileSync(join(core.db.getTodo(todoId).worktreePath, 'sigkill-rev.txt'), 'reviewed before sigkill\\n')
        for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: '构建完成' })
        return { stopReason: 'end_turn' }
      }
      if (replyGate) {
        await waitUntil(() => existsSync(replyGate.releasePath), { timeoutMs: 20_000, intervalMs: 10, label: 'rev reply gate' })
      }
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: replyText })
      return { stopReason: 'end_turn' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
  const rawRuntime = createSessionRuntime({
    dataDir, adapter, log: spyLog,
    emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  let reviewRunId = ''
  const runtime = mode === 'child1-review-pre-stamp'
    ? {
        ...rawRuntime,
        markOutboxApplied(runId, at) {
          if (reviewRunId && runId === reviewRunId) {
            windowGate.markReady(JSON.stringify({ pid: process.pid, runId }))
            throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'ERR_SQLITE_ERROR' })
          }
          return rawRuntime.markOutboxApplied(runId, at)
        },
      }
    : rawRuntime
  core = createCoreEngine({ dataDir, workspaceDir, runtime, log: spyLog, drainOnStartup: false })
  await core.startupRecovery
  const { builder, reviewer, project } = ensureEntities(core, { autoMergeAfterReview: autoMerge })
  const { todo } = await core.orchestrator.createTodo({ projectId: project.id, title: 'SIGKILL审查恢复', kind: 'code', agentId: builder.id })
  todoId = todo.id
  await core.orchestrator.startBuild({ todoId: todo.id })
  await waitUntil(() => core.db.getTodo(todo.id).phase === 'review', { label: 'child build ready for review' })
  if (mode === 'child1-review-pre-commit') core.db.db.exec('PRAGMA busy_timeout = 30;')
  const rev = await core.orchestrator.runIndependentReview({ todoId: todo.id, reviewerAgentId: reviewer.id })
  reviewRunId = rev.runId
  startedGate.markReady(JSON.stringify({ pid: process.pid, todoId: todo.id, runId: rev.runId, sessionId: rev.sessionId, headSha: rev.headSha }))
  setInterval(() => {}, 60_000)
}

if (mode === 'child1-merge-pre-commit' || mode === 'child1-merge-pre-stamp') {
  const readyGate = createFileGate(root, 'ready')
  const goMergeGate = createFileGate(root, 'go-merge')
  const windowGate = createFileGate(root, 'window')
  let core = null
  let todoId = ''
  const spyLog = {
    info() {}, debug() {}, error() {},
    warn(msg) {
      if (String(msg || '').includes('todo merge settlement deferred')) windowGate.markReady(String(process.pid))
    },
  }
  let turn = 0
  const listeners = new Set()
  const adapter = {
    id: 'fake-k256-sig-merge',
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId, cwd }) { return { sessionId, cwd } },
    async prompt(sessionId) {
      turn += 1
      if (turn === 1) {
        writeFileSync(join(core.db.getTodo(todoId).worktreePath, 'sigkill-merge.txt'), 'merged before sigkill\\n')
        for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: '构建完成' })
        return { stopReason: 'end_turn' }
      }
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: '通过\\nVERDICT: APPROVED' })
      return { stopReason: 'end_turn' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
  const rawRuntime = createSessionRuntime({
    dataDir, adapter, log: spyLog,
    emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  const runtime = mode === 'child1-merge-pre-stamp'
    ? {
        ...rawRuntime,
        markOutboxApplied(runId, at) {
          if (String(runId).startsWith('merge:')) {
            windowGate.markReady(JSON.stringify({ pid: process.pid, runId }))
            throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'ERR_SQLITE_ERROR' })
          }
          return rawRuntime.markOutboxApplied(runId, at)
        },
      }
    : rawRuntime
  core = createCoreEngine({ dataDir, workspaceDir, runtime, log: spyLog, drainOnStartup: false })
  await core.startupRecovery
  const { builder, reviewer, project } = ensureEntities(core, { autoMergeAfterReview: false })
  const { todo } = await core.orchestrator.createTodo({ projectId: project.id, title: 'SIGKILL合入恢复', kind: 'code', agentId: builder.id })
  todoId = todo.id
  const { todo: depTodo } = await core.orchestrator.createTodo({ projectId: project.id, title: 'SIGKILL下游卡', kind: 'code', agentId: builder.id, dependsOn: [todo.id] })
  await core.orchestrator.startBuild({ todoId: todo.id })
  await waitUntil(() => core.db.getTodo(todo.id).phase === 'review', { label: 'merge child build done' })
  await core.orchestrator.runIndependentReview({ todoId: todo.id, reviewerAgentId: reviewer.id })
  await waitUntil(() => core.db.getTodo(todo.id).review?.verdict === 'APPROVED', { label: 'merge child review approved' })

  if (mode === 'child1-merge-pre-commit') {
    core.db.db.exec('PRAGMA busy_timeout = 30;')
    // Trigger write-lock rollback right at core commit AFTER mergeWorktreeBranch + kernel.sqlite merge_completed outbox!
    core.db.db.exec(\`
      CREATE TRIGGER k256_sigkill_block_merge_commit
      BEFORE INSERT ON applied_settlements
      WHEN NEW.run_id LIKE 'merge:%'
      BEGIN
        SELECT RAISE(ABORT, 'database is locked');
      END;
    \`)
  }
  readyGate.markReady(JSON.stringify({ pid: process.pid, todoId: todo.id, depTodoId: depTodo.id }))
  await waitUntil(() => existsSync(goMergeGate.releasePath), { timeoutMs: 20_000, intervalMs: 10, label: 'go merge gate' })
  const res = await core.orchestrator.mergeBuild({ todoId: todo.id, caller: 'chief' })
  const mergeRunId = 'merge:' + todo.id + ':' + res.merge.mergeCommitSha
  atomicWriteJson(join(root, 'merge-meta.json'), { mergeRunId, mergeCommitSha: res.merge.mergeCommitSha, deferred: Boolean(res.deferred) })
  setInterval(() => {}, 60_000)
}

if (mode === 'child2-reboot') {
  const todoId = process.argv[3]
  const runId = process.argv[4]
  const drainOnStartup = process.argv[5] === '1'
  const depTodoId = process.argv[6] || ''
  const events = []
  let core = null
  const adapter = makeWorkerAdapter({ replyText: 'unexpected' })
  const runtime = createSessionRuntime({
    dataDir, adapter, log: quiet,
    emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  core = createCoreEngine({
    dataDir, workspaceDir, runtime, log: quiet, drainOnStartup,
    emitEvent: (type, data) => { events.push({ type, data }) },
  })
  const report = await core.startupRecovery
  const outboxAfterBoot = runtime.getOutboxEntry(runId)
  const [flushA, flushB] = await Promise.all([
    core.orchestrator.flushPendingTodoOutbox({ todoId }),
    core.orchestrator.flushPendingOutbox(),
  ])
  const todo = core.db.getTodo(todoId)
  const depTodo = depTodoId ? core.db.getTodo(depTodoId) : null
  const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: repoPath, encoding: 'utf8' }).trim()
  const result = {
    report,
    todo,
    depTodo,
    mainHead,
    appliedSettlement: core.db.getAppliedSettlement(runId),
    outboxAfterBoot,
    outboxAfterFlush: runtime.getOutboxEntry(runId),
    workJournalMergedCount: core.db.listWorkJournal({ todoId }).filter(j => j.eventKind === 'merged').length,
    secondFlushAppliedCount: (flushA.applied?.length || 0) + (flushB.applied?.length || 0),
    eventsCount: events.length,
  }
  atomicWriteJson(join(root, 'child2-result.json'), result)
  core.dispose()
  runtime.close()
  process.exit(0)
}
`
  writeFileSync(workerPath, code)
}

function spawnWorker(workerPath, args, root, defer) {
  const child = spawn(process.execPath, [workerPath, ...args], {
    env: { ...process.env, K256_REPO_ROOT: REPO_ROOT, K256_ROOT: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  const exited = new Promise(resolveExit => {
    child.once('exit', (code, signal) => resolveExit({ code, signal, stderr }))
  })
  defer(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  })
  return { child, exited, getStderr: () => stderr }
}

test('T7: real child-process SIGKILL fault injection recovers build, review, and merge terminals once without downgrade or duplication', async t => {
  // ---- 7A: Build SIGKILL after kernel.sqlite committed reply + outbox, while infinite-code.sqlite is write-locked ----
  {
    const { root, defer } = tempDir(t, 'ic-k256-t7a-')
    initGitRepo(root)
    const workerPath = join(root, 'sigkill-todo-worker.mjs')
    writeTodoSigkillWorker(workerPath)

    const replyText = 'SIGKILL构建已落盘权威回复-7A'
    const startedGate = createFileGate(root, 'started')
    const replyGate = createFileGate(root, 'reply')
    const deferredGate = createFileGate(root, 'deferred')

    const c1 = spawnWorker(workerPath, ['child1-build-pre-commit', replyText], root, defer)
    await startedGate.waitReady({ label: 'T7A child1 build started' })
    const { todoId, runId } = JSON.parse(startedGate.readReady())

    const coreDbPath = join(root, 'data', 'infinite-code.sqlite')
    const kernelDbPath = join(root, 'data', 'kernel.sqlite')
    const lock = openExternalLock(coreDbPath)
    defer(() => lock.release())

    replyGate.release('go')
    try {
      await deferredGate.waitReady({ timeoutMs: 8000, label: 'T7A child1 build deferred on lock' })
    } catch (err) {
      throw new Error(`${err.message}\nchild1 stderr:\n${c1.getStderr()}`)
    }

    await waitUntil(() => {
      const kConn = new DatabaseSync(kernelDbPath, { readOnly: true })
      try {
        const r = kConn.prepare('SELECT status FROM runs WHERE id = ?').get(runId)
        const o = kConn.prepare('SELECT terminal_kind, payload_json, applied_at FROM settlement_outbox WHERE run_id = ?').get(runId)
        if (!r || !o) return false
        const p = JSON.parse(o.payload_json || '{}')
        return r.status === 'completed' && o.terminal_kind === 'completed' && o.applied_at === null && p.reply === replyText
      } finally { kConn.close() }
    }, { label: 'T7A kernel.sqlite build outbox visible cross-process' })

    assert.equal(lock.conn.prepare('SELECT phase FROM todos WHERE id = ?').get(todoId).phase, 'building')
    assert.equal(lock.conn.prepare('SELECT COUNT(*) AS n FROM applied_settlements WHERE run_id = ?').get(runId).n, 0)

    c1.child.kill('SIGKILL')
    const c1Exit = await c1.exited
    assert.equal(c1Exit.code, null)
    assert.equal(c1Exit.signal, 'SIGKILL')

    lock.release()
    const c2 = spawnWorker(workerPath, ['child2-reboot', todoId, runId, '0'], root, defer)
    const c2Exit = await c2.exited
    assert.equal(c2Exit.code, 0, `T7A child2 failed: ${c2Exit.stderr}`)

    const res = JSON.parse(readFileSync(join(root, 'child2-result.json'), 'utf8'))
    assert.equal(res.report.interrupted.length, 0, 'T7A must NOT mark building card as KERNEL_RESTART_INTERRUPTED')
    assert.equal(res.report.todoOutboxReplayed.length, 1)
    assert.equal(res.todo.phase, 'review')
    assert.equal(res.todo.testGate?.exitCode, 0)
    assert.equal(res.todo.buildChat.filter(m => m.role === 'assistant').length, 1)
    assert.equal(res.todo.buildChat.filter(m => m.role === 'assistant')[0].text, replyText)
    assert.ok(Number(res.outboxAfterBoot?.appliedAt) > 0)
    assert.equal(res.secondFlushAppliedCount, 0)
  }

  // ---- 7B-1: Review APPROVED SIGKILL pre-core-commit -> reboot with drainOnStartup=true replays APPROVED + autoMerge ONCE ----
  {
    const { root, defer } = tempDir(t, 'ic-k256-t7b1-')
    const repoPath = initGitRepo(root)
    const workerPath = join(root, 'sigkill-todo-worker.mjs')
    writeTodoSigkillWorker(workerPath)

    const reviewText = '审查严格通过。\nVERDICT: APPROVED'
    const startedGate = createFileGate(root, 'started')
    const replyGate = createFileGate(root, 'reply')
    const windowGate = createFileGate(root, 'window')

    const c1 = spawnWorker(workerPath, ['child1-review-pre-commit', reviewText, '1'], root, defer)
    await startedGate.waitReady({ label: 'T7B1 child1 review started' })
    const { todoId, runId, headSha } = JSON.parse(startedGate.readReady())

    const coreDbPath = join(root, 'data', 'infinite-code.sqlite')
    const kernelDbPath = join(root, 'data', 'kernel.sqlite')
    const lock = openExternalLock(coreDbPath)
    defer(() => lock.release())

    replyGate.release('go')
    try {
      await windowGate.waitReady({ label: 'T7B1 child1 review deferred on lock' })
    } catch (err) {
      throw new Error(`${err.message}\nchild1 stderr:\n${c1.getStderr()}`)
    }

    await waitUntil(() => {
      const kConn = new DatabaseSync(kernelDbPath, { readOnly: true })
      try {
        const o = kConn.prepare('SELECT terminal_kind, applied_at FROM settlement_outbox WHERE run_id = ?').get(runId)
        return o?.terminal_kind === 'completed' && o?.applied_at === null
      } finally { kConn.close() }
    }, { label: 'T7B1 review outbox visible' })

    c1.child.kill('SIGKILL')
    const c1Exit = await c1.exited
    assert.equal(c1Exit.signal, 'SIGKILL')

    lock.release()
    const c2 = spawnWorker(workerPath, ['child2-reboot', todoId, runId, '1'], root, defer)
    const c2Exit = await c2.exited
    assert.equal(c2Exit.code, 0, `T7B1 child2 failed: ${c2Exit.stderr}`)

    const res = JSON.parse(readFileSync(join(root, 'child2-result.json'), 'utf8'))
    assert.equal(res.report.interrupted.length, 0)
    assert.equal(res.todo.review?.verdict, 'APPROVED')
    assert.equal(res.todo.reviewSha, headSha)
    assert.equal(res.todo.phase, 'done', 'boot replay with drainOnStartup=true completes autoMergeAfterReview once')
    assert.equal(res.todo.mergeCommitSha, res.mainHead)
    assert.equal(existsSync(join(repoPath, 'sigkill-rev.txt')), true)
    assert.equal(res.todo.buildChat.filter(m => m.role === 'assistant' && m.src === 'review').length, 1)
    assert.ok(Number(res.outboxAfterBoot?.appliedAt) > 0)
    assert.equal(res.secondFlushAppliedCount, 0)
  }

  // ---- 7B-2: Review APPROVED SIGKILL after core commit, BEFORE kernel applied_at stamp ----
  {
    const { root, defer } = tempDir(t, 'ic-k256-t7b2-')
    initGitRepo(root)
    const workerPath = join(root, 'sigkill-todo-worker.mjs')
    writeTodoSigkillWorker(workerPath)

    const reviewText = '双库间强杀审查通过。\nVERDICT: APPROVED'
    const startedGate = createFileGate(root, 'started')
    const windowGate = createFileGate(root, 'window')

    const c1 = spawnWorker(workerPath, ['child1-review-pre-stamp', reviewText, '0'], root, defer)
    await startedGate.waitReady({ label: 'T7B2 child1 review started' })
    const { todoId, runId, headSha } = JSON.parse(startedGate.readReady())
    await windowGate.waitReady({ label: 'T7B2 child1 hit pre-stamp window' })

    const coreDbPath = join(root, 'data', 'infinite-code.sqlite')
    const kernelDbPath = join(root, 'data', 'kernel.sqlite')
    await waitUntil(() => {
      const cConn = new DatabaseSync(coreDbPath, { readOnly: true })
      const kConn = new DatabaseSync(kernelDbPath, { readOnly: true })
      try {
        const ledger = cConn.prepare('SELECT terminal_kind FROM applied_settlements WHERE run_id = ?').get(runId)
        const outbox = kConn.prepare('SELECT applied_at FROM settlement_outbox WHERE run_id = ?').get(runId)
        return ledger?.terminal_kind === 'completed' && outbox && outbox.applied_at === null
      } finally { cConn.close(); kConn.close() }
    }, { label: 'T7B2 torn cross-DB state verified' })

    c1.child.kill('SIGKILL')
    assert.equal((await c1.exited).signal, 'SIGKILL')

    const c2 = spawnWorker(workerPath, ['child2-reboot', todoId, runId, '0'], root, defer)
    const c2Exit = await c2.exited
    assert.equal(c2Exit.code, 0, `T7B2 child2 failed: ${c2Exit.stderr}`)

    const res = JSON.parse(readFileSync(join(root, 'child2-result.json'), 'utf8'))
    assert.equal(res.todo.phase, 'review')
    assert.equal(res.todo.reviewSha, headSha)
    assert.equal(res.todo.buildChat.filter(m => m.role === 'assistant' && m.src === 'review').length, 1, 'no duplicate review chat')
    assert.ok(Number(res.outboxAfterBoot?.appliedAt) > 0, 'applied_at repaired idempotently at boot')
    assert.equal(res.report.todoOutboxReplayed.length, 0)
    assert.equal(res.secondFlushAppliedCount, 0)
  }

  // ---- 7C-1: Merge SIGKILL after git merge + kernel.sqlite merge_completed outbox, BEFORE infinite-code.sqlite commits done ----
  {
    const { root, defer } = tempDir(t, 'ic-k256-t7c1-')
    const repoPath = initGitRepo(root)
    const workerPath = join(root, 'sigkill-todo-worker.mjs')
    writeTodoSigkillWorker(workerPath)

    const readyGate = createFileGate(root, 'ready')
    const goMergeGate = createFileGate(root, 'go-merge')
    const windowGate = createFileGate(root, 'window')

    const c1 = spawnWorker(workerPath, ['child1-merge-pre-commit'], root, defer)
    await readyGate.waitReady({ label: 'T7C1 child1 ready for merge' })
    const { todoId, depTodoId } = JSON.parse(readyGate.readReady())

    goMergeGate.release('go')
    await windowGate.waitReady({ label: 'T7C1 child1 merge deferred on trigger lock' })
    await waitUntil(() => existsSync(join(root, 'merge-meta.json')), { label: 'T7C1 merge-meta written' })
    const { mergeRunId, mergeCommitSha, deferred } = JSON.parse(readFileSync(join(root, 'merge-meta.json'), 'utf8'))
    assert.equal(deferred, true)

    c1.child.kill('SIGKILL')
    assert.equal((await c1.exited).signal, 'SIGKILL')

    // Drop the injected fault trigger on core DB (simulates lock cleared after crash) before Child 2 boots.
    const rawCore = new DatabaseSync(join(root, 'data', 'infinite-code.sqlite'))
    rawCore.exec('DROP TRIGGER IF EXISTS k256_sigkill_block_merge_commit;')
    assert.equal(rawCore.prepare('SELECT phase FROM todos WHERE id = ?').get(todoId).phase, 'merging')
    rawCore.close()

    const c2 = spawnWorker(workerPath, ['child2-reboot', todoId, mergeRunId, '0', depTodoId], root, defer)
    const c2Exit = await c2.exited
    assert.equal(c2Exit.code, 0, `T7C1 child2 failed: ${c2Exit.stderr}`)

    const res = JSON.parse(readFileSync(join(root, 'child2-result.json'), 'utf8'))
    assert.equal(res.report.interrupted.length, 0, 'T7C1 must NOT mark merging card as KERNEL_RESTART_INTERRUPTED')
    assert.equal(res.todo.phase, 'done')
    assert.equal(res.todo.mergeCommitSha, mergeCommitSha)
    assert.equal(res.mainHead, mergeCommitSha)
    assert.equal(existsSync(join(repoPath, 'sigkill-merge.txt')), true)
    assert.equal(res.workJournalMergedCount, 1)
    assert.ok(res.depTodo.timeline.some(e => String(e.event || '').includes('全部依赖已解锁')))
    assert.ok(Number(res.outboxAfterBoot?.appliedAt) > 0)
    assert.equal(res.secondFlushAppliedCount, 0)
  }

  // ---- 7C-2: Merge SIGKILL after infinite-code.sqlite commits done + applied_settlements, BEFORE kernel applied_at stamp ----
  {
    const { root, defer } = tempDir(t, 'ic-k256-t7c2-')
    initGitRepo(root)
    const workerPath = join(root, 'sigkill-todo-worker.mjs')
    writeTodoSigkillWorker(workerPath)

    const readyGate = createFileGate(root, 'ready')
    const goMergeGate = createFileGate(root, 'go-merge')
    const windowGate = createFileGate(root, 'window')

    const c1 = spawnWorker(workerPath, ['child1-merge-pre-stamp'], root, defer)
    await readyGate.waitReady({ label: 'T7C2 child1 ready for merge' })
    const { todoId, depTodoId } = JSON.parse(readyGate.readReady())

    goMergeGate.release('go')
    await windowGate.waitReady({ label: 'T7C2 child1 hit pre-stamp window' })
    const { runId: mergeRunId } = JSON.parse(windowGate.readReady())

    c1.child.kill('SIGKILL')
    assert.equal((await c1.exited).signal, 'SIGKILL')

    const c2 = spawnWorker(workerPath, ['child2-reboot', todoId, mergeRunId, '0', depTodoId], root, defer)
    const c2Exit = await c2.exited
    assert.equal(c2Exit.code, 0, `T7C2 child2 failed: ${c2Exit.stderr}`)

    const res = JSON.parse(readFileSync(join(root, 'child2-result.json'), 'utf8'))
    assert.equal(res.todo.phase, 'done')
    assert.equal(res.workJournalMergedCount, 1, 'no duplicate work_journal entry')
    assert.ok(Number(res.outboxAfterBoot?.appliedAt) > 0, 'applied_at repaired idempotently at boot')
    assert.equal(res.report.todoOutboxReplayed.length, 0)
    assert.equal(res.secondFlushAppliedCount, 0)
  }
})

// =============================================================================
// T8. INCONCLUSIVE review auto-nudge dedup under infinite-code.sqlite write-lock retries
// =============================================================================
test('T8: INCONCLUSIVE review auto-nudge never dispatches duplicate runs across core write-lock retries and hands off owner cleanly', async t => {
  const { root, defer } = tempDir(t, 'ic-k256-t8-')
  const repoPath = initGitRepo(root)
  const replies = []
  const adapter = makeProgrammableAdapter({
    onPrompt({ emitText }) {
      const text = replies.length ? replies.shift() : 'ok'
      if (text) emitText(text)
    },
  })
  const env = bootPair(root, adapter)
  defer(() => env.close())
  await env.core.startupRecovery

  const { builder, reviewer, project } = seedProjectAndAgents(env, repoPath, { autoMergeAfterReview: false })

  async function buildCardIntoReview(title, fileName, content) {
    replies.push(`构建完成 ${title}`)
    const { todo } = await env.o.createTodo({ projectId: project.id, title, kind: 'code', agentId: builder.id })
    const idx = adapter.prompts.length
    await env.o.startBuild({ todoId: todo.id })
    await adapter.waitPrompt(idx)
    writeFileSync(join(env.db.getTodo(todo.id).worktreePath, fileName), content)
    adapter.prompts[idx].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => env.db.getTodo(todo.id).phase === 'review', { label: `${title} built` })
    return env.db.getTodo(todo.id)
  }

  // ---- 8A: Turn-1 INCONCLUSIVE + core write lock + multiple outbox retries while Nudge-1 stays running ----
  const cardA = await buildCardIntoReview('T8A追问去重', 'nudge-a.txt', 'alpha\n')
  const turn1Reply = '已核查 nudge-a.txt 的改动逻辑与边界路径，未发现明显缺陷，整体实现清晰完整。'
  replies.push(turn1Reply, 'VERDICT: APPROVED')

  const revIdxA = adapter.prompts.length
  const revA = await env.o.runIndependentReview({ todoId: cardA.id, reviewerAgentId: reviewer.id })
  await adapter.waitPrompt(revIdxA)

  // Block applied_settlements INSERT BEFORE Turn-1 completes (triggers todo_review_nudge rollback + outbox retry).
  env.db.db.exec(`
    CREATE TRIGGER k256_block_nudge_applied
    BEFORE INSERT ON applied_settlements
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)

  const nudgeIdxA = revIdxA + 1
  adapter.prompts[revIdxA].resolve({ stopReason: 'end_turn' })

  // Nudge-1 launches and stays running while todo_review_nudge defers on lock.
  await adapter.waitPrompt(nudgeIdxA)
  await waitUntil(
    () => env.warns.some(w => w.msg.includes('todo review nudge settlement deferred') && w.meta?.runId === revA.runId),
    { label: 'T8A initial nudge settlement deferred' },
  )

  const readSessionRuns = sid => env.runtime.db
    .prepare('SELECT id, status FROM runs WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(sid)

  const runsAfterFirstDefer = readSessionRuns(revA.sessionId)
  assert.equal(runsAfterFirstDefer.length, 2, 'exactly Turn-1 + Nudge-1 exist on review session')
  assert.equal(runsAfterFirstDefer[0].id, revA.runId)
  assert.equal(runsAfterFirstDefer[0].status, 'completed')
  const nudgeRunIdA = runsAfterFirstDefer[1].id
  assert.equal(runsAfterFirstDefer[1].status, 'running')
  assert.equal(env.runtime.getOutboxEntry(revA.runId)?.appliedAt, null)
  assert.equal(env.db.hasAppliedSettlement(revA.runId), false)
  assert.equal(env.db.getTodo(cardA.id).phase, 'reviewing')
  assert.equal(env.db.getTodo(cardA.id).buildChat.filter(m => m.role === 'assistant' && m.src === 'review').length, 0)

  // Fire multiple explicit + timer-driven outbox retries while lock stays held and Nudge-1 stays running!
  const warnCountBefore = env.warns.filter(w => w.msg.includes('todo review nudge settlement deferred') && w.meta?.runId === revA.runId).length
  const r1 = await env.o.flushPendingTodoOutbox({ todoId: cardA.id })
  const r2 = await env.o.flushPendingOutbox({ todoId: cardA.id })
  assert.equal(r1.deferred.length, 1)
  assert.equal(r2.todo.deferred.length, 1)
  // Also allow at least one automatic scheduleOutboxRetry() firing while still locked.
  await waitUntil(
    () => env.warns.filter(w => w.msg.includes('todo review nudge settlement deferred') && w.meta?.runId === revA.runId).length >= warnCountBefore + 3,
    { label: 'T8A multiple retries deferred under lock' },
  )

  // CRITICAL: still ONLY 1 nudge run (running), ZERO queued runs, ZERO duplicate runtime.run() calls!
  const runsAfterRetries = readSessionRuns(revA.sessionId)
  assert.equal(runsAfterRetries.length, 2, 'retries MUST NOT enqueue a second nudge run')
  assert.equal(runsAfterRetries.filter(r => r.status === 'running').length, 1)
  assert.equal(runsAfterRetries.filter(r => r.status === 'queued').length, 0)
  assert.equal(runsAfterRetries[1].id, nudgeRunIdA)
  assert.equal(adapter.prompts.length, nudgeIdxA + 1)

  // Release write lock -> Turn-1 settles ONCE, reuses nudgeRunIdA, stamps applied_at, and hands owner to activeReviews!
  env.db.db.exec('DROP TRIGGER k256_block_nudge_applied;')
  await env.o.flushPendingTodoOutbox({ todoId: cardA.id })
  await waitUntil(
    () => Number(env.runtime.getOutboxEntry(revA.runId)?.appliedAt) > 0,
    { label: 'T8A Turn-1 outbox applied_at stamped' },
  )

  const appliedTurn1 = env.db.getAppliedSettlement(revA.runId)
  assert.equal(appliedTurn1?.result?.outcome, 'verdict_nudged')
  assert.equal(appliedTurn1?.result?.nextRunId, nudgeRunIdA)
  assert.equal(env.db.getTodo(cardA.id).phase, 'reviewing', 'card stays reviewing while Nudge-1 is running')
  assert.equal(env.db.getTodo(cardA.id).buildChat.filter(m => m.role === 'assistant' && m.src === 'review' && m.runId === revA.runId).length, 1)
  assert.equal(env.db.getTodo(cardA.id).timeline.filter(e => String(e.event || '').includes('自动追问一次')).length, 1)
  assert.equal(readSessionRuns(revA.sessionId).length, 2, 'still only 2 runs after unlock settle')

  // Repeated flushes after unlock MUST be strict 0-op and NEVER launch another nudge!
  const [dup1, dup2] = await Promise.all([
    env.o.flushPendingTodoOutbox({ todoId: cardA.id }),
    env.o.flushPendingOutbox({ todoId: cardA.id }),
  ])
  assert.equal(dup1.applied.length + dup2.todo.applied.length, 0)
  assert.equal(readSessionRuns(revA.sessionId).length, 2)
  // Proves activeReviews owner was reattached to Nudge-1 after retry (liveReview=true, not merely an unowned running session).
  await assert.rejects(() => env.o.closeTodo({ todoId: cardA.id }), /独立审查仍在运行/)

  // Complete Nudge-1 -> activeReviews owner handoff settles APPROVED with reviewSha & Turn-1 summary preserved!
  adapter.prompts[nudgeIdxA].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => env.db.getTodo(cardA.id).phase === 'review', { label: 'T8A Nudge-1 settled to review' })
  const settledA = env.db.getTodo(cardA.id)
  assert.equal(settledA.review?.verdict, 'APPROVED')
  assert.equal(settledA.reviewSha, revA.headSha, 'reviewSha bound strictly after nudge retry')
  assert.ok(settledA.review?.summary?.includes('nudge-a.txt'), 'Turn-1 priorReviewSummary preserved into Turn-2 verdict')
  assert.ok(Number(env.runtime.getOutboxEntry(nudgeRunIdA)?.appliedAt) > 0)
  assert.equal(env.db.getAppliedSettlement(nudgeRunIdA)?.result?.verdict, 'APPROVED')
  assert.equal(settledA.buildChat.filter(m => m.role === 'assistant' && m.src === 'review').length, 2, '1 Turn-1 + 1 Turn-2 assistant reply')
  assert.equal(readSessionRuns(revA.sessionId).length, 2, 'zero duplicate nudge runs throughout lifecycle')

  // ---- 8B: Nudge-1 finishes BEFORE write lock clears -> unlock flush settles Turn-1 + Turn-2 cleanly without dead owner ----
  const cardB = await buildCardIntoReview('T8B追问先完锁后解', 'nudge-b.txt', 'beta\n')
  replies.push('已核对 nudge-b.txt 改动细节，实现符合预期。', 'VERDICT: APPROVED')
  const revIdxB = adapter.prompts.length
  const revB = await env.o.runIndependentReview({ todoId: cardB.id, reviewerAgentId: reviewer.id })
  await adapter.waitPrompt(revIdxB)

  env.db.db.exec(`
    CREATE TRIGGER k256_block_nudge_b
    BEFORE INSERT ON applied_settlements
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  const nudgeIdxB = revIdxB + 1
  adapter.prompts[revIdxB].resolve({ stopReason: 'end_turn' })
  await adapter.waitPrompt(nudgeIdxB)
  await waitUntil(
    () => env.warns.some(w => w.msg.includes('todo review nudge settlement deferred') && w.meta?.runId === revB.runId),
    { label: 'T8B Turn-1 nudge deferred' },
  )
  const nudgeRunIdB = readSessionRuns(revB.sessionId)[1].id

  // Finish Nudge-1 WHILE lock is STILL held!
  adapter.prompts[nudgeIdxB].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => env.runtime.getOutboxEntry(nudgeRunIdB)?.terminalKind === 'completed', { label: 'T8B Nudge-1 outbox committed while locked' })
  assert.equal(readSessionRuns(revB.sessionId).length, 2, 'no duplicate nudge run in 8B')

  // Release lock and flush -> both Turn-1 and Turn-2 outboxes settle in order to APPROVED!
  env.db.db.exec('DROP TRIGGER k256_block_nudge_b;')
  await env.o.flushPendingTodoOutbox({ todoId: cardB.id })
  await waitUntil(() => env.db.getTodo(cardB.id).phase === 'review', { label: 'T8B settled to review' })
  const settledB = env.db.getTodo(cardB.id)
  assert.equal(settledB.review?.verdict, 'APPROVED')
  assert.equal(settledB.reviewSha, revB.headSha)
  assert.ok(settledB.review?.summary?.includes('nudge-b.txt'))
  assert.ok(Number(env.runtime.getOutboxEntry(revB.runId)?.appliedAt) > 0)
  assert.ok(Number(env.runtime.getOutboxEntry(nudgeRunIdB)?.appliedAt) > 0)
  assert.equal(readSessionRuns(revB.sessionId).length, 2)
})
