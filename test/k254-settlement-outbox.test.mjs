// @tier integration @area runtime topics
// #254 (OPT-5 Slice 1): Dual-DB Outbox Settlement Transaction (Topic Turns + Stop/Pause Intent)
// Covers:
//   T1. kernel.sqlite single-transaction atomicity (messages + runs + settlement_outbox + stop_intent) & lock rollback/buffer
//   T2. Legacy DB migration compatibility (pre-#254 kernel.sqlite & infinite-code.sqlite) + legacy completed reply recovery
//   T3. Idempotent & concurrent outbox consumption + crash-between-DBs (applied_settlements vs applied_at) recovery
//   T4. Known Limitation #1: stop receipt later than terminal / watchdog race — human messages never bypass pause
//   T5. Known Limitation #2: cancel took effect then threw — topics-locked (Exp A), runs-locked (Exp B), & explicit reject control
//   T6. Known Limitation #3: boot ownership verification against runs.session_id — cross-session pinned topic + same-session conflict
//   T7. Known Limitation #4: committed reply never downgraded/lost — cooldown+DB lock (4A), restart before retry (4B), completed-during-stop (4C)
//   T8. #130 unconfirmed stop fail-closed compatibility (reboot + stopIntent pause) & executor topic turn outbox recovery
//   T9. Failed terminal + infinite-code.sqlite write lock + release replay (autoFallback off & on / topic_failover_prep lock)
//   T10. Real child-process SIGKILL fault injection (pre-commit write lock & post-commit pre-applied_at crash) + fresh-process reboot recovery
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createDeferredGate, createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

// Deterministic programmable adapter with per-turn gates and cancel hooks (zero wall-clock sleeps).
function makeProgrammableAdapter({ onPrompt = null, onCancel = null, gatewayStops = null } = {}) {
  const listeners = new Set()
  const stopListeners = new Set()
  const prompts = []
  const activePrompts = new Map()
  const heldStops = new Map() // sessionId -> { acpSessionId, reason, since, deferred }
  return {
    id: 'fake-outbox-acp',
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
    async createSession({ sessionId }) { return { sessionId } },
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
        const custom = await onPrompt({ sessionId, text: String(text), entry, emitText: t => this.emitText(sessionId, t) })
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
    // Optional #130 gateway stop helpers for unconfirmed-stop tests
    holdStop(sessionId, acpSessionId = 'acp-held-1', reason = 'process-exited') {
      const deferred = Promise.withResolvers()
      heldStops.set(sessionId, { acpSessionId, reason, since: Date.now(), deferred })
      for (const fn of stopListeners) fn({ sessionId })
      return deferred
    },
    unconfirmedGatewayStops() {
      return [...heldStops.entries()].map(([kernelId, h]) => ({ kernelId, acpId: h.acpSessionId }))
    },
    inflightGatewayPrompts() {
      return gatewayStops?.inflight ? [...gatewayStops.inflight] : []
    },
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

function bootPair(root, adapter, { coreOptions = {}, emitEvent = null, log = quiet } = {}) {
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  const events = []
  let core = null
  const runtime = createSessionRuntime({
    dataDir,
    adapter,
    log,
    emitPluginEvent: (type, data) => {
      void core?.handleRuntimeEvent({ type, data })
    },
  })
  core = createCoreEngine({
    dataDir,
    workspaceDir,
    runtime,
    log,
    drainOnStartup: false,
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
    close() {
      core.dispose()
      runtime.close()
    },
  }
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

test('T1: kernel.sqlite commits messages + runs + settlement_outbox atomically; trigger rollback leaves zero partial rows and buffers cleanly for flush', async t => {
  const { root, defer } = tempDir(t, 'ic-k254-t1-')
  const adapter = makeProgrammableAdapter({
    onPrompt({ sessionId, emitText }) {
      emitText('原子提交回复正文')
    },
  })
  const env = bootPair(root, adapter)
  defer(() => env.close())
  await env.core.startupRecovery

  // 1) Normal run: single-tx commit populates messages, runs, settlement_outbox -> consumed into topic_messages & applied_settlements.
  const topic = env.db.createTopic({ title: '原子性核验' })
  const first = await env.o.sendTopicMessage({ topicId: topic.id, content: '第一轮' })
  await adapter.waitPrompt(0)
  adapter.prompts[0].resolve({ stopReason: 'end_turn' })

  await waitUntil(() => !env.db.getTopic(topic.id).running, { label: 'T1 turn1 settled' })
  const outbox1 = env.runtime.db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(first.runId)
  assert.ok(outbox1, 'settlement_outbox row exists')
  assert.equal(outbox1.session_id, first.sessionId)
  assert.equal(outbox1.topic_id, topic.id)
  assert.equal(outbox1.terminal_kind, 'completed')
  assert.ok(Number(outbox1.applied_at) > 0, 'outbox applied_at stamped after topic commit')
  assert.equal(JSON.parse(outbox1.payload_json).reply, '原子提交回复正文')
  const applied1 = env.db.getAppliedSettlement(first.runId)
  assert.equal(applied1.terminalKind, 'completed')
  assert.equal(applied1.topicId, topic.id)

  // 2) Fault-inject a rollback on settlement_outbox INSERT inside kernel.sqlite:
  //    proves messages + runs + settlement_outbox share ONE transaction (zero partial commit when outbox insert fails).
  const msgCountBefore = env.runtime.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(first.sessionId).n
  env.runtime.db.exec(`
    CREATE TRIGGER k254_block_outbox_insert
    BEFORE INSERT ON settlement_outbox
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  const second = await env.o.sendTopicMessage({ topicId: topic.id, content: '第二轮-事务回滚测试' })
  await adapter.waitPrompt(1)
  adapter.prompts[1].resolve({ stopReason: 'end_turn' })

  // Wait for execute() to finish its prompt and enter the lock-buffered state.
  await waitUntil(() => !env.runtime.isRunning(first.sessionId), { label: 'T1 turn2 runtime idle' })
  // Only the user message for turn 2 was inserted (before execute finished); the assistant message + runs.status='completed' MUST have rolled back together!
  const run2Raw = env.runtime.db.prepare('SELECT status FROM runs WHERE id = ?').get(second.runId)
  const msgCountLocked = env.runtime.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(first.sessionId).n
  const outbox2Locked = env.runtime.db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(second.runId)
  assert.equal(run2Raw.status, 'running', 'runs.status rolled back atomically with failed settlement_outbox insert')
  assert.equal(msgCountLocked, msgCountBefore + 1, 'assistant message rolled back atomically (only user prompt row added)')
  assert.equal(outbox2Locked, undefined, 'no outbox row written before lock clears')
  // Authoritative read still reports completed from the kernel commit buffer (never downgraded).
  assert.equal(env.o.getTopicRunStatus(second.runId).status, 'completed')

  // Drop fault trigger and flush: messages + runs + settlement_outbox commit atomically and reply reaches topic_messages ONCE.
  env.runtime.db.exec('DROP TRIGGER k254_block_outbox_insert;')
  const flushed = await env.o.flushPendingTopicOutbox({ topicId: topic.id })
  assert.equal(flushed.applied.length, 1)
  assert.equal(env.runtime.db.prepare('SELECT status FROM runs WHERE id = ?').get(second.runId).status, 'completed')
  assert.equal(env.runtime.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(first.sessionId).n, msgCountBefore + 2)
  const outbox2 = env.runtime.db.prepare('SELECT * FROM settlement_outbox WHERE run_id = ?').get(second.runId)
  assert.ok(outbox2 && Number(outbox2.applied_at) > 0)
  const assistantReplies = env.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'assistant')
  assert.equal(assistantReplies.length, 2)
  assert.equal(assistantReplies[1].runId, second.runId)
  assert.equal(assistantReplies[1].content, '原子提交回复正文')

  // 3) Fault-inject a mid-transaction rollback in infinite-code.sqlite (`applied_settlements` INSERT fails AFTER
  //    appendTopicMessage + clearConfigCooldowns): proves topic_settlement runs in ONE atomic transaction!
  const chief = env.db.getAgent('agent-chief')
  env.db.recordConfigCooldown({ agentId: chief.id, configId: first.configId, category: 'rate_limit', reason: 'mid-tx rollback test' })
  env.db.db.exec(`
    CREATE TRIGGER k254_block_applied_insert
    BEFORE INSERT ON applied_settlements
    BEGIN
      SELECT RAISE(ABORT, 'database is locked');
    END;
  `)
  const third = await env.o.sendTopicMessage({ topicId: topic.id, content: '第三轮-话题库单事务回滚' })
  await adapter.waitPrompt(2)
  adapter.prompts[2].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => env.runtime.getOutboxEntry(third.runId)?.terminalKind === 'completed', { label: 'T1 turn3 outbox' })
  await new Promise(r => setImmediate(r))
  await new Promise(r => setImmediate(r))
  // Because topic_settlement rolled back atomically: reply was NOT partially inserted, cooldown was NOT partially cleared, applied_at stays NULL!
  assert.equal(env.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'assistant').length, 2, 'topic_messages rolled back atomically')
  assert.equal(env.db.listCooldownsForAgent(chief.id).length, 1, 'cooldown clear rolled back atomically')
  assert.equal(env.runtime.getOutboxEntry(third.runId).appliedAt, null)

  env.db.db.exec('DROP TRIGGER k254_block_applied_insert;')
  const flushed3 = await env.o.flushPendingTopicOutbox({ topicId: topic.id })
  assert.equal(flushed3.applied.length, 1)
  assert.equal(env.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'assistant').length, 3)
  assert.equal(env.db.listCooldownsForAgent(chief.id).length, 0)
  assert.ok(Number(env.runtime.getOutboxEntry(third.runId).appliedAt) > 0)
})

test('T2: legacy kernel.sqlite & infinite-code.sqlite migrate idempotently and recover a pre-outbox completed reply at boot', async t => {
  const { root, defer } = tempDir(t, 'ic-k254-t2-')
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')

  // Seed legacy databases lacking settlement_outbox, new runs columns, and applied_settlements.
  const seed = bootPair(root, makeProgrammableAdapter())
  await seed.core.startupRecovery
  const topic = seed.db.createTopic({ title: '旧库迁移话题' })
  const sess = seed.runtime.createSession({ title: 'legacy-chief', role: 'chief' })
  const legacyRunId = 'run-legacy-completed'
  const now = Date.now()
  seed.runtime.db.prepare('INSERT INTO runs (id, session_id, status, input, started_at, ended_at, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(legacyRunId, sess.id, 'completed', '旧请求', now - 100, now, now - 100)
  seed.runtime.db.prepare('INSERT INTO messages (id, session_id, role, content, timestamp) VALUES (?,?,?,?,?)')
    .run('msg-legacy-u', sess.id, 'user', '旧请求', now - 100)
  seed.runtime.db.prepare('INSERT INTO messages (id, session_id, role, content, timestamp) VALUES (?,?,?,?,?)')
    .run('msg-legacy-a', sess.id, 'assistant', '旧库已提交的完整回复', now)
  seed.db.updateTopic(topic.id, { sessionId: sess.id, running: true, activeRunId: legacyRunId })
  const kernelDbPath = join(dataDir, 'kernel.sqlite')
  const coreDbPath = seed.db.dbPath
  seed.close()

  // Strip the new tables and columns to simulate a true pre-#254 on-disk schema.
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

  // First boot after upgrade: migrates cleanly and restores legacy completed reply without marking run_interrupted.
  const upgraded = bootPair(root, makeProgrammableAdapter())
  defer(() => upgraded.close())
  const report1 = await upgraded.core.startupRecovery
  assert.equal(report1.errors.length, 0)
  assert.equal(report1.topicsReset.length, 0, 'legacy completed run must not be turned into run_interrupted')
  const runCols = upgraded.runtime.db.prepare('PRAGMA table_info(runs)').all().map(c => c.name)
  for (const col of ['topic_id', 'todo_id', 'stop_intent', 'settlement_meta_json']) {
    assert.ok(runCols.includes(col), `migrated runs.${col}`)
  }
  assert.ok(upgraded.runtime.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settlement_outbox'").get())
  assert.ok(upgraded.db.listTables().includes('applied_settlements'))
  const msgs1 = upgraded.db.listTopicMessages(topic.id).messages
  assert.deepEqual(msgs1.filter(m => m.role === 'assistant').map(m => [m.runId, m.content]), [[legacyRunId, '旧库已提交的完整回复']])
  assert.equal(msgs1.filter(m => m.meta?.kind === 'run_interrupted').length, 0)
  assert.equal(upgraded.db.getTopic(topic.id).running, false)
  assert.equal(upgraded.db.getTopic(topic.id).activeRunId, '')
  upgraded.close()

  // Second boot: strictly idempotent (zero duplicate assistant message).
  const secondBoot = bootPair(root, makeProgrammableAdapter())
  defer(() => secondBoot.close())
  await secondBoot.core.startupRecovery
  assert.equal(secondBoot.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'assistant').length, 1)
})

test('T3: idempotent & concurrent outbox consumption + crash between infinite-code.sqlite commit and kernel.sqlite applied_at stamp', async t => {
  const { root, defer } = tempDir(t, 'ic-k254-t3-')
  const adapter = makeProgrammableAdapter({
    onPrompt({ emitText, sessionId }) { emitText('只应落盘一次的正文') },
  })
  const env = bootPair(root, adapter)
  defer(() => env.close())
  await env.core.startupRecovery

  const topic = env.db.createTopic({ title: '幂等消费核验' })
  const sent = await env.o.sendTopicMessage({ topicId: topic.id, content: '触发' })
  await adapter.waitPrompt(0)
  adapter.prompts[0].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => !env.db.getTopic(topic.id).running, { label: 'T3 settled' })

  assert.equal(env.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'assistant').length, 1)
  assert.equal(env.events.filter(e => e.type === 'core.topic.run.completed').length, 1)

  // Simulate crash between infinite-code.sqlite commit (applied_settlements present) and kernel.sqlite applied_at update.
  env.runtime.db.prepare('UPDATE settlement_outbox SET applied_at = NULL WHERE run_id = ?').run(sent.runId)

  // Fire concurrent flushes + duplicate handleRuntimeEvent simultaneously.
  await Promise.all([
    env.o.flushPendingTopicOutbox({ topicId: topic.id }),
    env.o.flushPendingTopicOutbox({ topicId: topic.id }),
    env.o.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: sent.sessionId, run_id: sent.runId } }),
  ])
  assert.equal(env.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'assistant').length, 1, 'zero duplicate assistant messages')
  assert.equal(env.events.filter(e => e.type === 'core.topic.run.completed').length, 1, 'zero duplicate completed events')
  const rowAfterConcurrent = env.runtime.db.prepare('SELECT applied_at FROM settlement_outbox WHERE run_id = ?').get(sent.runId)
  assert.ok(Number(rowAfterConcurrent.applied_at) > 0, 'applied_at repaired idempotently')

  // Simulate another crash right before applied_at stamp and reboot: boot replay must also remain 100% idempotent.
  env.runtime.db.prepare('UPDATE settlement_outbox SET applied_at = NULL WHERE run_id = ?').run(sent.runId)
  env.close()

  const rebooted = bootPair(root, makeProgrammableAdapter())
  defer(() => rebooted.close())
  const report = await rebooted.core.startupRecovery
  assert.equal(report.outboxReplayed.length, 0, 'already-applied run does not re-apply at boot')
  assert.equal(rebooted.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'assistant').length, 1)
  assert.ok(Number(rebooted.runtime.db.prepare('SELECT applied_at FROM settlement_outbox WHERE run_id = ?').get(sent.runId).applied_at) > 0)
})

test('T4 (Known Limitation #1): stop receipt later than terminal / watchdog race — human messages sent before cancel ack are paused and reflected in receipt', async t => {
  const { root, defer } = tempDir(t, 'ic-k254-t4-')
  const cancelGate = createDeferredGate()
  const adapter = makeProgrammableAdapter({
    async onCancel({ activeEntry }) {
      // Simulate engine ending the turn BEFORE returning the cancel ack (late cancel receipt window).
      if (activeEntry) activeEntry.resolve({ stopReason: 'cancelled' })
      await cancelGate.enter()
      return { ok: true }
    },
  })
  const env = bootPair(root, adapter)
  defer(() => env.close())
  await env.core.startupRecovery

  const topic = env.db.createTopic({ title: '延迟回执暂停测试', autopilot: true })
  await env.o.sendTopicMessage({ topicId: topic.id, content: '第一轮运行' })
  await adapter.waitPrompt(0)

  // Start stopTopicRun -> cancel finishes turn 1 immediately, then holds cancel ack on cancelGate.
  const stopPromise = env.o.stopTopicRun(topic.id)
  await cancelGate.waitEntered()
  await waitUntil(() => !env.runtime.isRunning(env.db.getTopic(topic.id).sessionId), { label: 'T4 turn1 terminal reached' })
  // Yield a couple macrotasks so chat.run.stopped is fully processed BEFORE cancel ack returns.
  await new Promise(r => setImmediate(r))
  await new Promise(r => setImmediate(r))

  // While cancel ack is STILL in flight: user sends human M1 AND an automated wake arrives.
  const m1 = await env.o.sendTopicMessage({ topicId: topic.id, content: '停止期间的人工消息M1' })
  assert.equal(m1.queued, true, 'M1 must queue while cancel ack is still in flight')
  const wakeRow = env.db.appendWakeLog({ topicId: topic.id, trigger: 'schedule', status: 'pending', wakeKey: 'k254-t4-wake', summary: '自动提醒' })
  await env.o.sendTopicMessage({ topicId: topic.id, content: '自动提醒', meta: { automatedWake: true, trigger: 'schedule', wakeId: wakeRow.id } })

  // Now cancel ack returns: receipt MUST re-read queue inside session lock, drop wake, pause M1, and report queuePaused=true!
  cancelGate.release()
  const stopRes = await stopPromise
  assert.equal(stopRes.ok, true)
  assert.equal(stopRes.queuePaused, true, 'receipt reflects M1 queued before cancel ack')
  assert.equal(stopRes.remainingQueueCount, 1)
  assert.equal(env.db.getTopic(topic.id).queuePaused, true)
  assert.equal(env.db.getWakeLog(wakeRow.id).status, 'dropped', 'automated wake dropped atomically')
  assert.equal(adapter.prompts.length, 1, 'M1 must NOT execute before user clicks resume')

  // Without clicking resume, user sends M2 -> must ALSO queue behind M1 (total executed turns stays 1, NOT 3!).
  const m2 = await env.o.sendTopicMessage({ topicId: topic.id, content: '回执后的第二条人工消息M2' })
  assert.equal(m2.queued, true)
  assert.equal(m2.queuePaused, true)
  assert.equal(adapter.prompts.length, 1, 'neither M1 nor M2 executed without explicit resume')
  assert.deepEqual(env.db.listTopicQueue(topic.id).map(q => q.text), ['停止期间的人工消息M1', '回执后的第二条人工消息M2'])

  // User explicitly clicks resume -> M1 runs first, then M2.
  const resumed = await env.o.resumeTopicQueue(topic.id)
  assert.equal(resumed.launched, true)
  await adapter.waitPrompt(1)
  assert.match(adapter.prompts[1].text, /停止期间的人工消息M1/)
  adapter.prompts[1].resolve({ stopReason: 'end_turn' })
  await adapter.waitPrompt(2)
  assert.match(adapter.prompts[2].text, /回执后的第二条人工消息M2/)
  adapter.prompts[2].resolve({ stopReason: 'end_turn' })
  await waitUntil(() => !env.db.getTopic(topic.id).running, { label: 'T4 M2 finished' })

  // Subcase B: Watchdog stall-heal racing with user stopTopicRun where watchdog cancel finishes BEFORE user cancel ack.
  let now = Date.now()
  const wdCancelGate = createDeferredGate()
  const userCancelGate = createDeferredGate()
  let cancelCalls = 0
  const wdAdapter = makeProgrammableAdapter({
    async onCancel({ activeEntry }) {
      cancelCalls += 1
      if (cancelCalls === 1) {
        if (activeEntry) activeEntry.resolve({ stopReason: 'cancelled' })
        await wdCancelGate.enter()
        return { ok: true }
      }
      await userCancelGate.enter()
      return { ok: true }
    },
  })
  const { root: rootWd, defer: deferWd } = tempDir(t, 'ic-k254-t4-wd-')
  const wdEnv = bootPair(rootWd, wdAdapter, { coreOptions: { clock: () => now, firstResponseTimeoutMs: 500 } })
  deferWd(() => wdEnv.close())
  await wdEnv.core.startupRecovery
  const wdTopic = wdEnv.db.createTopic({ title: '看门狗与手动停止竞态' })
  await wdEnv.o.sendTopicMessage({ topicId: wdTopic.id, content: '卡住的回合' })
  await wdAdapter.waitPrompt(0)

  now += 2000 // past firstResponseTimeoutMs -> watchdog starts stopping
  const wdTickPromise = wdEnv.o.tickWatchdog(now)
  await wdCancelGate.waitEntered()
  // User clicks stop AND sends human message while watchdog's cancel is awaiting ack.
  const userStopPromise = wdEnv.o.stopTopicRun(wdTopic.id)
  await userCancelGate.waitEntered()
  await wdEnv.o.sendTopicMessage({ topicId: wdTopic.id, content: '竞态期间人工消息' })
  // Release watchdog FIRST while user's stopTopicRun is still awaiting userCancelGate!
  wdCancelGate.release()
  await wdTickPromise
  // Watchdog MUST yield to user stop intent: zero topic.stall.healed messages and M1 still queued!
  assert.equal(wdEnv.db.listTopicMessages(wdTopic.id).messages.filter(m => m.meta?.kind === 'topic.stall.healed').length, 0, 'watchdog yields to active user stop intent')
  assert.equal(wdAdapter.prompts.length, 1, 'watchdog did not drain queued M1 while user stop is in flight')
  userCancelGate.release()
  const wdStopRes = await userStopPromise
  assert.equal(wdStopRes.queuePaused, true)
  assert.equal(wdStopRes.remainingQueueCount, 1)
  assert.equal(wdEnv.db.getTopic(wdTopic.id).queuePaused, true, 'watchdog yields to user stop intent and never auto-drains M1')
  assert.equal(wdAdapter.prompts.length, 1, 'queued human message never bypassed pause during watchdog/stop race')
  assert.deepEqual(wdEnv.db.listTopicQueue(wdTopic.id).map(q => q.text), ['竞态期间人工消息'])
})

test('T5 (Known Limitation #2): cancel took effect then threw — topics-locked (Exp A), runs-locked (Exp B), and explicit reject control', async t => {
  // ---- Experiment A: lock infinite-code.sqlite `topics` while cancel ends prompt then throws ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t5a-')
    let shouldThrowCancel = true
    const adapter = makeProgrammableAdapter({
      async onCancel({ activeEntry }) {
        if (activeEntry) activeEntry.resolve({ stopReason: 'cancelled' })
        // Wait until runtime execute() finishes its terminal commit into kernel.sqlite before throwing cancel error.
        await new Promise(r => setImmediate(r))
        if (shouldThrowCancel) throw new Error('cancel transport failed (Exp A)')
        return { ok: true }
      },
    })
    const env = bootPair(root, adapter)
    defer(() => env.close())
    await env.core.startupRecovery
    env.db.db.exec('PRAGMA busy_timeout = 30;')
    env.runtime.db.exec('PRAGMA busy_timeout = 30;')

    const topic = env.db.createTopic({ title: '锁定topics表实验A', autopilot: true })
    const sent = await env.o.sendTopicMessage({ topicId: topic.id, content: '回合A' })
    await adapter.waitPrompt(0)
    await env.o.sendTopicMessage({ topicId: topic.id, content: '排队人工消息A' })
    const wakeRow = env.db.appendWakeLog({ topicId: topic.id, trigger: 'schedule', status: 'pending', wakeKey: 'k254-t5a-wake', summary: '唤醒A' })
    await env.o.sendTopicMessage({ topicId: topic.id, content: '唤醒A', meta: { automatedWake: true, trigger: 'schedule', wakeId: wakeRow.id } })

    const lock = openExternalLock(env.db.dbPath)
    defer(() => lock.release())
    await assert.rejects(env.o.stopTopicRun(topic.id), /cancel transport failed \(Exp A\)/)

    // Verify kernel.sqlite recorded runs.status='stopped' + unapplied settlement_outbox with stopIntent=true!
    await waitUntil(() => env.runtime.getRun(sent.runId)?.status === 'stopped', { label: 'T5A run stopped' })
    const outboxLocked = env.runtime.getOutboxEntry(sent.runId)
    assert.ok(outboxLocked && outboxLocked.appliedAt === null, 'outbox stays pending while topics is locked')
    assert.equal(outboxLocked.payload.stopIntent, true, 'stopIntent preserved despite cancel exception')
    assert.equal(await env.o.drainTopicQueue(topic.id), null, 'drain refuses to bypass pending stop outbox')
    assert.equal(adapter.prompts.length, 1)

    // Release infinite-code.sqlite lock -> flush / drain applies stop intent atomically!
    lock.release()
    assert.equal(await env.o.drainTopicQueue(topic.id), null, 'drain flushes stop outbox first and respects queuePaused=true')
    assert.equal(env.db.getTopic(topic.id).queuePaused, true, 'queuePaused committed once topics lock clears')
    assert.equal(env.db.getTopic(topic.id).running, false)
    assert.equal(env.db.getWakeLog(wakeRow.id).status, 'dropped')
    assert.deepEqual(env.db.listTopicQueue(topic.id).map(q => q.text), ['排队人工消息A'])
    assert.ok(Number(env.runtime.getOutboxEntry(sent.runId).appliedAt) > 0)
    assert.equal(adapter.prompts.length, 1, 'queued human message still never auto-executed')
  }

  // ---- Experiment B: lock kernel.sqlite `runs` while cancel ends prompt then throws ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t5b-')
    const adapter = makeProgrammableAdapter({
      async onCancel({ activeEntry }) {
        if (activeEntry) activeEntry.resolve({ stopReason: 'cancelled' })
        await new Promise(r => setImmediate(r))
        throw new Error('cancel ack error (Exp B)')
      },
    })
    const env = bootPair(root, adapter)
    defer(() => env.close())
    await env.core.startupRecovery
    env.db.db.exec('PRAGMA busy_timeout = 30;')
    env.runtime.db.exec('PRAGMA busy_timeout = 30;')

    const topic = env.db.createTopic({ title: '锁定runs表实验B' })
    const sent = await env.o.sendTopicMessage({ topicId: topic.id, content: '回合B' })
    await adapter.waitPrompt(0)
    await env.o.sendTopicMessage({ topicId: topic.id, content: '排队人工消息B' })

    const kernelLock = openExternalLock(join(env.dataDir, 'kernel.sqlite'))
    defer(() => kernelLock.release())
    await assert.rejects(env.o.stopTopicRun(topic.id), /cancel ack error \(Exp B\)/)

    // Wait for execute() to finish its prompt and buffer its commit while kernel.sqlite is locked.
    await waitUntil(() => !env.runtime.isRunning(sent.sessionId), { label: 'T5B runtime exited' })
    const authLocked = env.o.getTopicRunStatus(sent.runId)
    assert.equal(authLocked.status, 'stopped')
    assert.equal(authLocked.stopIntent, true, 'stopIntent preserved in kernel commit buffer despite runs lock + cancel throw')
    assert.equal(await env.o.drainTopicQueue(topic.id), null, 'drain cannot bypass buffered stop intent')
    assert.equal(adapter.prompts.length, 1)

    // Release kernel.sqlite lock -> flush persists runs+outbox and applies queuePaused=true to infinite-code.sqlite.
    kernelLock.release()
    await env.o.flushPendingTopicOutbox({ topicId: topic.id })
    assert.equal(env.runtime.db.prepare('SELECT status, stop_intent FROM runs WHERE id = ?').get(sent.runId).status, 'stopped')
    assert.equal(env.runtime.db.prepare('SELECT stop_intent FROM runs WHERE id = ?').get(sent.runId).stop_intent, 1)
    assert.ok(Number(env.runtime.db.prepare('SELECT applied_at FROM settlement_outbox WHERE run_id = ?').get(sent.runId).applied_at) > 0)
    assert.equal(env.db.getTopic(topic.id).queuePaused, true, 'queuePaused=true committed after runs lock clears')
    assert.equal(env.db.getTopic(topic.id).running, false)
    assert.deepEqual(env.db.listTopicQueue(topic.id).map(q => q.text), ['排队人工消息B'])
    assert.equal(adapter.prompts.length, 1)
  }

  // ---- Negative Control: explicit engine cancel rejection while turn stays actively running ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t5c-')
    const adapter = makeProgrammableAdapter({
      async onCancel() {
        // Reject cancel WITHOUT ending the active prompt!
        throw new Error('engine rejected cancel')
      },
    })
    const env = bootPair(root, adapter)
    defer(() => env.close())
    await env.core.startupRecovery

    const topic = env.db.createTopic({ title: '显式拒停对照' })
    const sent = await env.o.sendTopicMessage({ topicId: topic.id, content: '仍在跑的回合' })
    await adapter.waitPrompt(0)
    await env.o.sendTopicMessage({ topicId: topic.id, content: '正常排队消息' })

    await assert.rejects(env.o.stopTopicRun(topic.id), /engine rejected cancel/)
    assert.equal(env.runtime.isRunning(sent.sessionId), true)
    assert.equal(env.runtime.getRun(sent.runId).stopIntent, false, 'explicit rejection clears stop_intent while turn stays running')
    assert.equal(env.db.getTopic(topic.id).running, true)

    // Completing turn 1 drains queued message normally (queuePaused stays false).
    adapter.prompts[0].resolve({ stopReason: 'end_turn' })
    await adapter.waitPrompt(1)
    assert.match(adapter.prompts[1].text, /正常排队消息/)
    adapter.prompts[1].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => !env.db.getTopic(topic.id).running, { label: 'T5C drained' })
    assert.equal(env.db.getTopic(topic.id).queuePaused, false)
  }

  // ---- Direct runtime.stop() contract + minimal-runtime orchestrator explicitReject guard ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t5d-')
    let mode = 'effective-then-throw'
    const adapter = makeProgrammableAdapter({
      async onCancel({ activeEntry }) {
        if (mode === 'effective-then-throw') {
          if (activeEntry) activeEntry.resolve({ stopReason: 'cancelled' })
          await new Promise(r => setImmediate(r))
          throw new Error('late cancel throw')
        }
        throw new Error('hard reject without ending')
      },
    })
    const rt = createSessionRuntime({ dataDir: join(root, 'rt'), adapter, log: quiet })
    defer(() => rt.close())
    const s = rt.createSession({ title: 'direct-stop-contract', role: 'chief' })
    // 1) Cancel takes effect then throws -> runtime.stop MUST report stopped:true, cancelEffective:true and keep stop_intent=1.
    const r1 = rt.run(s.id, 'p1', { settlement: { topicId: 'topic-direct' } })
    await adapter.waitPrompt(0)
    const res1 = await rt.stop(s.id, { stopIntent: true, topicId: 'topic-direct', runId: r1.run_id })
    assert.equal(res1.ok, false)
    assert.equal(res1.stopped, true, 'runtime.stop marks cancelEffective stop as stopped=true')
    assert.equal(res1.cancelEffective, true)
    assert.equal(rt.getRun(r1.run_id).stopIntent, true)

    // 2) Engine rejects cancel while run stays active -> runtime.stop MUST report rejected:true and clear stop_intent=0.
    mode = 'reject'
    const r2 = rt.run(s.id, 'p2', { settlement: { topicId: 'topic-direct' } })
    await adapter.waitPrompt(1)
    const res2 = await rt.stop(s.id, { stopIntent: true, topicId: 'topic-direct', runId: r2.run_id })
    assert.equal(res2.ok, false)
    assert.equal(res2.stopped, false)
    assert.equal(res2.rejected, true)
    assert.equal(rt.getRun(r2.run_id).stopIntent, false, 'standalone runtime.stop clears stop_intent on explicit reject')
    adapter.prompts[1].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => !rt.isRunning(s.id), { label: 'T5D r2 done' })

    // 3) Orchestrator explicitReject guard (minimal runtime without settlement_outbox):
    //    cancel ended the turn (stopped:true, cancelEffective:true) then threw -> orchestrator MUST still commit queuePaused=true!
    const runs = []
    const sessions = new Map()
    let runningFlag = false
    const minimalRt = {
      createSession(args) { const id = `min-${sessions.size + 1}`; sessions.set(id, { ...args, id }); return { id } },
      getSession: id => sessions.get(id),
      hasLiveSession: id => sessions.has(id),
      isRunning: () => runningFlag,
      messages: () => ({ messages: [] }),
      run(sid, prompt) { runningFlag = true; const run_id = `min-run-${runs.length + 1}`; runs.push({ sid, prompt, run_id }); return { run_id } },
      async stop() { runningFlag = false; return { ok: false, stopped: true, cancelEffective: true, error: 'cancel ack failed' } },
    }
    const coreMin = createCoreEngine({ dataDir: join(root, 'min-data'), workspaceDir: join(root, 'min-ws'), runtime: minimalRt, log: quiet, drainOnStartup: false })
    defer(() => coreMin.dispose())
    await coreMin.startupRecovery
    const tp = coreMin.db.createTopic({ title: '最小运行时停止异常保留暂停' })
    await coreMin.orchestrator.sendTopicMessage({ topicId: tp.id, content: '首轮' })
    await coreMin.orchestrator.sendTopicMessage({ topicId: tp.id, content: '应被暂停的人工消息' })
    await assert.rejects(coreMin.orchestrator.stopTopicRun(tp.id), /cancel ack failed/)
    assert.equal(coreMin.db.getTopic(tp.id).queuePaused, true, 'orchestrator preserves pause intent when cancel took effect before throwing')
    assert.equal(await coreMin.orchestrator.drainTopicQueue(tp.id), null)
    assert.equal(runs.length, 1)
  }
})

test('T6 (Known Limitation #3): boot ownership verification via runs.session_id — cross-session pinned topic & same-session conflict', async t => {
  // ---- Subtest 6A: cross-session duplicate active_run_id on a pinned topic while original topic is mid-diagnosis ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t6a-')
    const diagGate = createDeferredGate()
    const adapter = makeProgrammableAdapter({
      onPrompt() {
        throw Object.assign(new Error('Internal error'), { code: -32603 })
      },
    })
    const env = bootPair(root, adapter, {
      coreOptions: {
        quotaExhaustionProbe: async () => {
          await diagGate.enter()
          return { exhausted: false }
        },
      },
    })
    await env.core.startupRecovery

    const topicA = env.db.createTopic({ title: '原话题A' })
    const topicB = env.db.createTopic({ title: '置顶异会话话题B' })
    const sessB = env.runtime.createSession({ title: 'topicB-session', role: 'chief' })
    env.db.updateTopic(topicB.id, { sessionId: sessB.id })
    env.db.setTopicPinned(topicB.id, true) // listTopics() will return Topic B BEFORE Topic A!

    const sentA = await env.o.sendTopicMessage({ topicId: topicA.id, content: '触发故障诊断' })
    await diagGate.waitEntered() // Now Topic A is mid-diagnosis; kernel.sqlite has runs(R1, S1, failed) + outbox(R1, diagnosing=true)!

    const outboxMidDiag = env.runtime.getOutboxEntry(sentA.runId)
    assert.equal(outboxMidDiag.terminalKind, 'failed')
    assert.equal(outboxMidDiag.payload.diagnosing, true)
    assert.equal(outboxMidDiag.appliedAt, null)

    // Inject cross-session duplicate reference on pinned Topic B (different session S2, same active_run_id = R1!).
    env.db.db.prepare('UPDATE topics SET running = 1, active_run_id = ? WHERE id = ?').run(sentA.runId, topicB.id)

    // Simulate hard restart mid-diagnosis.
    env.close()
    diagGate.release()

    // Boot 1: outbox replay verifies runs.session_id === S1 -> settles R1 ONLY to Topic A; Topic B foreign ref cleared without terminal!
    const boot1 = bootPair(root, makeProgrammableAdapter())
    const report1 = await boot1.core.startupRecovery
    assert.deepEqual(report1.outboxReplayed.map(x => [x.runId, x.topicId, x.terminalKind]), [[sentA.runId, topicA.id, 'failed']])
    assert.equal(report1.outboxConflicts.length, 0)
    assert.equal(report1.topicsReset.length, 0, 'foreign ref on pinned Topic B must not produce a second terminal for R1')

    const msgsA1 = boot1.db.listTopicMessages(topicA.id).messages
    const msgsB1 = boot1.db.listTopicMessages(topicB.id).messages
    assert.equal(msgsA1.filter(m => m.meta?.kind === 'run_failed' && m.meta?.runId === sentA.runId).length, 1, 'Topic A settled once as failed')
    assert.equal(msgsB1.filter(m => m.meta?.kind === 'run_failed' || m.meta?.kind === 'run_interrupted').length, 0, 'pinned Topic B received ZERO terminals for R1')
    assert.equal(boot1.db.getTopic(topicA.id).running, false)
    assert.equal(boot1.db.getTopic(topicA.id).activeRunId, '')
    assert.equal(boot1.db.getTopic(topicB.id).running, false)
    assert.equal(boot1.db.getTopic(topicB.id).activeRunId, '')
    assert.ok(Number(boot1.runtime.getOutboxEntry(sentA.runId).appliedAt) > 0)
    boot1.close()

    // Boot 2: idempotency across repeated restarts — ZERO second terminal on either topic!
    const boot2 = bootPair(root, makeProgrammableAdapter())
    defer(() => boot2.close())
    const report2 = await boot2.core.startupRecovery
    assert.equal(report2.outboxReplayed.length, 0)
    assert.equal(report2.topicsReset.length, 0)
    assert.equal(boot2.db.listTopicMessages(topicA.id).messages.filter(m => m.meta?.kind === 'run_failed').length, 1)
    assert.equal(boot2.db.listTopicMessages(topicB.id).messages.filter(m => m.meta?.kind === 'run_failed' || m.meta?.kind === 'run_interrupted').length, 0)
  }

  // ---- Subtest 6A-2: cross-session foreign active_run_id pointing to an unsettled interrupted run (no outbox row) ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t6a2-')
    const seed = bootPair(root, makeProgrammableAdapter())
    await seed.core.startupRecovery
    const topicA = seed.db.createTopic({ title: '中断原话题A' })
    const topicB = seed.db.createTopic({ title: '置顶异会话引用中断Run的B' })
    const sessA = seed.runtime.createSession({ title: 'sA', role: 'chief' })
    const sessB = seed.runtime.createSession({ title: 'sB', role: 'chief' })
    const runId = 'run-interrupted-foreign-check'
    seed.runtime.db.prepare('INSERT INTO runs (id, session_id, status, input, created_at, topic_id) VALUES (?,?,?,?,?,?)')
      .run(runId, sessA.id, 'running', '中断测试', Date.now(), topicA.id)
    seed.db.updateTopic(topicA.id, { sessionId: sessA.id, running: true, activeRunId: runId })
    seed.db.updateTopic(topicB.id, { sessionId: sessB.id, running: true, activeRunId: runId })
    seed.db.setTopicPinned(topicB.id, true)
    seed.close()

    const boot = bootPair(root, makeProgrammableAdapter())
    defer(() => boot.close())
    const report = await boot.core.startupRecovery
    // Only Topic A (owner of sessA) receives run_interrupted for runId; pinned Topic B (sessB) is silently cleaned!
    assert.deepEqual(report.topicsReset.map(x => x.topicId), [topicA.id])
    assert.equal(boot.db.listTopicMessages(topicA.id).messages.filter(m => m.meta?.kind === 'run_interrupted').length, 1)
    assert.equal(boot.db.listTopicMessages(topicB.id).messages.filter(m => m.meta?.kind === 'run_interrupted').length, 0, 'pinned Topic B must NOT receive run_interrupted for foreign runId')
    assert.equal(boot.db.getTopic(topicB.id).running, false)
    assert.equal(boot.db.getTopic(topicB.id).activeRunId, '')
  }

  // ---- Subtest 6B: same-session duplicate reference conflict -> held until resolved -> settled once ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t6b-')
    const seed = bootPair(root, makeProgrammableAdapter())
    await seed.core.startupRecovery
    const topicA = seed.db.createTopic({ title: '同会话冲突A' })
    const topicB = seed.db.createTopic({ title: '同会话冲突B' })
    const sess = seed.runtime.createSession({ title: 'shared-session', role: 'chief' })
    const runId = 'run-same-sess-conflict'
    const now = Date.now()
    seed.runtime.db.prepare('INSERT INTO runs (id, session_id, status, input, ended_at, created_at, topic_id, stop_intent) VALUES (?,?,?,?,?,?,?,1)')
      .run(runId, sess.id, 'stopped', '测试', now, now - 10, topicA.id)
    seed.runtime.db.prepare('INSERT INTO settlement_outbox (run_id, session_id, topic_id, todo_id, terminal_kind, payload_json, created_at, applied_at) VALUES (?,?,?,?,?,?,?,NULL)')
      .run(runId, sess.id, topicA.id, '', 'stopped', JSON.stringify({ version: 1, runId, sessionId: sess.id, topicId: topicA.id, outcome: 'stopped', stopIntent: true }), now)
    // Both Topic A and Topic B reference the exact same session_id AND active_run_id!
    seed.db.updateTopic(topicA.id, { sessionId: sess.id, running: true, activeRunId: runId })
    seed.db.enqueueTopicMessage(topicA.id, '冲突期间待暂停的人工消息')
    seed.db.updateTopic(topicB.id, { sessionId: sess.id, running: true, activeRunId: runId })
    seed.close()

    const boot = bootPair(root, makeProgrammableAdapter())
    defer(() => boot.close())
    const report = await boot.core.startupRecovery
    assert.equal(report.outboxConflicts.length, 1, 'same-session ambiguity must be detected and held')
    assert.equal(report.outboxConflicts[0].reason, 'duplicate_session_owners')
    assert.equal(boot.runtime.getOutboxEntry(runId).appliedAt, null, 'conflicted outbox remains pending')
    assert.equal(boot.db.listTopicMessages(topicA.id).messages.length, 0, 'no premature terminal on Topic A')
    assert.equal(boot.db.listTopicMessages(topicB.id).messages.length, 0, 'no premature terminal on Topic B')
    assert.equal((await boot.o.getDiagnostics()).settlementOutbox.conflicts.length, 1)

    // Resolve the duplicate reference on Topic B -> flushPendingTopicOutbox now settles runId ONCE to Topic A with queuePaused=true!
    boot.db.updateTopic(topicB.id, { sessionId: '', running: false, activeRunId: '' })
    const flushed = await boot.o.flushPendingTopicOutbox()
    assert.equal(flushed.applied.length, 1)
    assert.equal(flushed.conflicts.length, 0)
    assert.equal(boot.db.getTopic(topicA.id).queuePaused, true, 'pause flag preserved after resolving conflict')
    assert.equal(boot.db.getTopic(topicA.id).running, false)
    assert.ok(Number(boot.runtime.getOutboxEntry(runId).appliedAt) > 0)
    assert.equal((await boot.o.getDiagnostics()).settlementOutbox.conflicts.length, 0)
  }
})

test('T7 (Known Limitation #4): committed reply never downgraded or lost — cooldown+write lock (4A), restart before retry (4B), completed-during-stop (4C)', async t => {
  // ---- 4A: existing model cooldown + infinite-code.sqlite write-locked on completion ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t7a-')
    const adapter = makeProgrammableAdapter({
      onPrompt({ sessionId, emitText }) { emitText('冷却锁表场景已提交回复-4A') },
    })
    const env = bootPair(root, adapter)
    defer(() => env.close())
    await env.core.startupRecovery
    env.db.db.exec('PRAGMA busy_timeout = 30;')
    env.runtime.db.exec('PRAGMA busy_timeout = 30;')

    const chief = env.db.getAgent('agent-chief')
    const topic = env.db.createTopic({ title: '冷却加写锁测试4A' })
    const sent = await env.o.sendTopicMessage({ topicId: topic.id, content: '请回复4A' })
    await adapter.waitPrompt(0)
    // Seed an existing cooldown for the chief's active config (exact trigger of Known Limitation #4 row 1).
    env.db.recordConfigCooldown({ agentId: chief.id, configId: sent.configId, category: 'rate_limit', reason: 'seeded cooldown' })
    assert.equal(env.db.listCooldownsForAgent(chief.id).length, 1)

    // Hold write lock on infinite-code.sqlite while the turn completes.
    const lock = openExternalLock(env.db.dbPath)
    defer(() => lock.release())
    adapter.prompts[0].resolve({ stopReason: 'end_turn' })

    await waitUntil(() => env.runtime.getRun(sent.runId)?.status === 'completed', { label: 'T7A kernel completed' })
    await waitUntil(() => env.runtime.getOutboxEntry(sent.runId)?.terminalKind === 'completed', { label: 'T7A outbox written' })
    // Give handleRuntimeEvent a turn to hit the lock and defer cleanly.
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))

    // While locked: authoritative status MUST stay `completed` (NEVER downgraded to `failed`!), outbox stays pending.
    const statusLocked = env.o.getTopicRunStatus(sent.runId)
    assert.equal(statusLocked.status, 'completed', 'authoritative read keeps completed while topic DB is write-locked')
    assert.equal(statusLocked.outboxPending, true)
    assert.equal(statusLocked.reply, '冷却锁表场景已提交回复-4A')
    assert.equal(env.events.filter(e => e.type === 'core.topic.run.failed').length, 0, 'never downgraded to failed')

    // Release lock -> outbox retry applies reply, clears cooldown, marks applied_at.
    lock.release()
    const flushed = await env.o.flushPendingTopicOutbox({ topicId: topic.id })
    assert.equal(flushed.applied.length, 1)
    const msgs = env.db.listTopicMessages(topic.id).messages
    assert.deepEqual(msgs.filter(m => m.role === 'assistant').map(m => [m.runId, m.content]), [[sent.runId, '冷却锁表场景已提交回复-4A']])
    assert.equal(msgs.filter(m => m.meta?.kind === 'run_failed' || m.meta?.kind === 'run_interrupted').length, 0)
    assert.equal(env.db.listCooldownsForAgent(chief.id).length, 0, 'cooldown released atomically on retry')
    assert.equal(env.db.getTopic(topic.id).running, false)
    assert.ok(Number(env.runtime.getOutboxEntry(sent.runId).appliedAt) > 0)
  }

  // ---- 4B: reply committed to kernel.sqlite, kernel restarts before infinite-code.sqlite retry ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t7b-')
    const adapter = makeProgrammableAdapter({
      onPrompt({ sessionId, emitText }) { emitText('重启不丢失的已提交回复-4B') },
    })
    const env = bootPair(root, adapter)
    await env.core.startupRecovery
    env.db.db.exec('PRAGMA busy_timeout = 30;')

    const topic = env.db.createTopic({ title: '等待重试时重启4B' })
    const sent = await env.o.sendTopicMessage({ topicId: topic.id, content: '请回复4B' })
    await adapter.waitPrompt(0)

    const lock = openExternalLock(env.db.dbPath)
    adapter.prompts[0].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => env.runtime.getOutboxEntry(sent.runId)?.terminalKind === 'completed', { label: 'T7B outbox written' })
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))
    assert.equal(env.runtime.getOutboxEntry(sent.runId).appliedAt, null)

    // Kernel restarts BEFORE retry completes!
    env.close()
    lock.release()

    const rebooted = bootPair(root, makeProgrammableAdapter())
    defer(() => rebooted.close())
    const report = await rebooted.core.startupRecovery
    assert.deepEqual(report.outboxReplayed.map(x => [x.runId, x.terminalKind]), [[sent.runId, 'completed']])
    assert.equal(report.topicsReset.length, 0, 'completed reply must NOT be overwritten as stopped/run_interrupted')
    const msgs = rebooted.db.listTopicMessages(topic.id).messages
    assert.deepEqual(msgs.filter(m => m.role === 'assistant').map(m => [m.runId, m.content]), [[sent.runId, '重启不丢失的已提交回复-4B']])
    assert.equal(msgs.filter(m => m.meta?.kind === 'run_interrupted' || m.meta?.kind === 'run_failed').length, 0)
    assert.equal(rebooted.db.getTopic(topic.id).running, false)
    assert.equal(rebooted.db.getTopic(topic.id).activeRunId, '')
    assert.ok(Number(rebooted.runtime.getOutboxEntry(sent.runId).appliedAt) > 0)
  }

  // ---- 4C: turn completes WITH reply right as stopTopicRun awaits its delayed cancel ack ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t7c-')
    const cancelGate = createDeferredGate()
    const adapter = makeProgrammableAdapter({
      onPrompt({ emitText }) { emitText('停止瞬间已完成的珍贵回复-4C') },
    })
    const env = bootPair(root, adapter)
    defer(() => env.close())
    await env.core.startupRecovery

    const topic = env.db.createTopic({ title: '停前完成保留回复且暂停队列4C' })
    const sent = await env.o.sendTopicMessage({ topicId: topic.id, content: '首轮' })
    await adapter.waitPrompt(0)
    await env.o.sendTopicMessage({ topicId: topic.id, content: '已排队人工消息' })

    // Wrap runtime.stop so stopTopicRun enters waiting state while Turn 1 finishes with `end_turn`
    // (simulating the engine completing the turn just before cancellation arrives, with a slow cancel ack).
    const origStop = env.runtime.stop
    env.runtime.stop = async (sid, opts) => {
      adapter.prompts[0].resolve({ stopReason: 'end_turn' })
      await waitUntil(() => env.runtime.getRun(sent.runId)?.status === 'completed', { label: 'T7C completed before cancel' })
      await cancelGate.enter()
      return origStop(sid, opts)
    }

    const stopPromise = env.o.stopTopicRun(topic.id)
    await cancelGate.waitEntered()
    // Send a 2nd human message before cancel ack returns!
    await env.o.sendTopicMessage({ topicId: topic.id, content: '回执前追加人工消息' })
    cancelGate.release()
    const stopRes = await stopPromise

    // Both invariants hold simultaneously: reply is preserved AND both queued human messages are paused!
    assert.equal(stopRes.queuePaused, true)
    assert.equal(stopRes.remainingQueueCount, 2)
    assert.equal(env.db.getTopic(topic.id).queuePaused, true)
    assert.deepEqual(env.db.listTopicQueue(topic.id).map(q => q.text), ['已排队人工消息', '回执前追加人工消息'])
    assert.equal(adapter.prompts.length, 1, 'neither queued message ran')
    const replies = env.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'assistant')
    assert.equal(replies.length, 1, 'completed reply MUST NOT be lost or duplicated')
    assert.equal(replies[0].content, '停止瞬间已完成的珍贵回复-4C')
  }
})

test('T8: #130 unconfirmed stop fail-closed compatibility across reboot + executor turn outbox recovery', async t => {
  // ---- 8A: #130 pending_acp_stop + stop_intent across hard crash/reboot ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t8a-')
    const adapter1 = makeProgrammableAdapter()
    const env1 = bootPair(root, adapter1)
    await env1.core.startupRecovery

    const topic = env1.db.createTopic({ title: '130未确认停止兼容' })
    const sent = await env1.o.sendTopicMessage({ topicId: topic.id, content: '长回合' })
    await adapter1.waitPrompt(0)
    await env1.o.sendTopicMessage({ topicId: topic.id, content: '停前排队消息M1' })

    // Simulate #130 unconfirmed stop persisted alongside user stop_intent right before hard crash.
    env1.runtime.recordStopIntent({ runId: sent.runId, sessionId: sent.sessionId, topicId: topic.id })
    adapter1.holdStop(sent.sessionId, 'acp-k254-held', 'kernel-restart')
    assert.equal(env1.runtime.db.prepare('SELECT pending_acp_stop FROM sessions WHERE id = ?').get(sent.sessionId).pending_acp_stop, 'acp-k254-held')
    assert.equal(env1.runtime.db.prepare('SELECT stop_intent FROM runs WHERE id = ?').get(sent.runId).stop_intent, 1)

    // Hard crash (close without shutdown) and reboot.
    env1.close()

    const adapter2 = makeProgrammableAdapter()
    const env2 = bootPair(root, adapter2)
    defer(() => env2.close())
    const report = await env2.core.startupRecovery

    // Outbox has the boot-recovered stop_intent row, HELD fail-closed while pending_acp_stop is unconfirmed!
    assert.ok(env2.runtime.pendingCancellation(sent.sessionId), '#130 restoredStop still held')
    const outboxHeld = env2.runtime.getOutboxEntry(sent.runId)
    assert.ok(outboxHeld && outboxHeld.appliedAt === null && outboxHeld.payload.stopIntent === true)
    assert.equal(report.topicsReset.length, 0, 'held outbox prevents conflicting run_interrupted')

    // New message queues; resume & delete rejected while unconfirmed.
    assert.equal((await env2.o.sendTopicMessage({ topicId: topic.id, content: '重启后消息M2' })).queued, true)
    await assert.rejects(env2.o.resumeTopicQueue(topic.id), /待同步|确认已停止/)
    await assert.rejects(env2.o.deleteTopicSafely({ topicId: topic.id }), /确认已停止/)
    assert.equal(adapter2.prompts.length, 0)

    // User clicks confirm-topic-stopped -> releases #130 stop AND flushes held stop_intent outbox BEFORE drainTopicQueue,
    // so M1 & M2 remain PAUSED (queuePaused=true) until user explicitly clicks resume-topic-queue!
    await env2.core.dispatchRpc('confirm-topic-stopped', { topicId: topic.id })
    assert.equal(env2.runtime.pendingCancellation(sent.sessionId), null)
    assert.equal(env2.db.getTopic(topic.id).queuePaused, true, 'stop_intent pause preserved even after confirm-topic-stopped')
    assert.ok(Number(env2.runtime.getOutboxEntry(sent.runId).appliedAt) > 0)
    assert.equal(adapter2.prompts.length, 0, 'paused messages do not auto-launch on confirm-topic-stopped')
    assert.deepEqual(env2.db.listTopicQueue(topic.id).map(q => q.text), ['停前排队消息M1', '重启后消息M2'])

    // Explicit resume launches M1.
    await env2.o.resumeTopicQueue(topic.id)
    await adapter2.waitPrompt(0)
    assert.match(adapter2.prompts[0].text, /停前排队消息M1/)
    adapter2.prompts[0].resolve({ stopReason: 'end_turn' })
    await adapter2.waitPrompt(1)
    adapter2.prompts[1].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => !env2.db.getTopic(topic.id).running, { label: 'T8A resumed' })
  }

  // ---- 8B: executor topic turn outbox recovery across write-lock + reboot ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t8b-')
    const adapter1 = makeProgrammableAdapter({
      onPrompt({ sessionId, emitText }) { emitText('执行者原子回复-8B') },
    })
    const env1 = bootPair(root, adapter1)
    await env1.core.startupRecovery
    env1.db.db.exec('PRAGMA busy_timeout = 30;')

    const execAgent = env1.db.saveAgent({ name: '独立执行者', harness: 'hermes-acp' })
    const topic = env1.db.createTopic({ title: '执行者Outbox恢复' })
    await env1.core.dispatchRpc('set-topic-executor', { topicId: topic.id, agentId: execAgent.id })
    const sent = await env1.o.sendTopicMessage({ topicId: topic.id, content: '请直接处理' })
    await adapter1.waitPrompt(0)

    const lock = openExternalLock(env1.db.dbPath)
    adapter1.prompts[0].resolve({ stopReason: 'end_turn' })
    await waitUntil(() => env1.runtime.getOutboxEntry(sent.runId)?.terminalKind === 'completed', { label: 'T8B outbox written' })
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))
    env1.close()
    lock.release()

    const env2 = bootPair(root, makeProgrammableAdapter())
    defer(() => env2.close())
    const report = await env2.core.startupRecovery
    assert.deepEqual(report.outboxReplayed.map(x => [x.runId, x.topicId, x.terminalKind]), [[sent.runId, topic.id, 'completed']])
    const reply = env2.db.listTopicMessages(topic.id).messages.find(m => m.role === 'assistant')
    assert.ok(reply)
    assert.equal(reply.content, '执行者原子回复-8B')
    assert.equal(reply.meta.role, 'executor')
    assert.equal(reply.meta.agentId, execAgent.id)
    assert.equal(env2.db.getTopic(topic.id).running, false)
  }
})

// =============================================================================
// T9. Failed terminal + infinite-code.sqlite write lock + release replay
//     Covers both autoFallback=false (consumeTopicSettlementSync deferred) and
//     autoFallback=true (topic_failover_prep write-lock deferred) without deadlock.
// =============================================================================
test('T9: failed terminal under infinite-code.sqlite write lock releases owner and replays cleanly once unlocked (autoFallback off & on)', async t => {
  const noopFailureProber = { run: async ({ failure }) => ({ failure, probe: null }) }

  // ---- 9A: autoFallback=false -> consumeTopicSettlementSync hits SQLITE_BUSY ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t9a-')
    const warnings = []
    const spyLog = {
      info() {},
      debug() {},
      error() {},
      warn(msg, meta) { warnings.push({ msg: String(msg || ''), meta }) },
    }
    const adapter = makeProgrammableAdapter()
    const env = bootPair(root, adapter, {
      log: spyLog,
      coreOptions: { failureProber: noopFailureProber },
    })
    defer(() => env.close())
    await env.core.startupRecovery
    env.db.db.exec('PRAGMA busy_timeout = 30;')

    const chief = env.db.listAgents().find(a => a.role === 'chief')
    env.db.saveAgent({
      ...chief,
      autoFallback: false,
      modelConfigs: [{ id: 'cfg-only', harness: 'hermes-acp', provider: 'openai', model: 'm-primary' }],
    })

    const topic = env.db.createTopic({ title: '失败写锁重放-无自动切模' })
    const sent = await env.o.sendTopicMessage({ topicId: topic.id, content: '请执行并触发失败' })
    await adapter.waitPrompt(0)

    const lock = openExternalLock(env.db.dbPath)
    defer(() => lock.release())

    adapter.prompts[0].reject(new Error('HTTP 503 Service Unavailable: upstream overloaded'))

    await waitUntil(
      () => env.runtime.getOutboxEntry(sent.runId)?.terminalKind === 'failed'
        && warnings.some(w => w.msg.includes('topic settlement deferred')),
      { label: 'T9A failed outbox written & settlement deferred on write lock' },
    )

    // While write lock is still held: topic remains running, zero run_failed written, outbox still pending.
    assert.equal(env.db.getTopic(topic.id).running, true)
    assert.equal(env.db.getTopic(topic.id).activeRunId, sent.runId)
    assert.equal(env.db.listTopicMessages(topic.id).messages.filter(m => m.meta?.kind === 'run_failed').length, 0)
    assert.equal(env.runtime.getOutboxEntry(sent.runId).appliedAt, null)

    // Release write lock and replay via flushPendingTopicOutbox.
    lock.release()
    await env.o.flushPendingTopicOutbox({ topicId: topic.id })

    const settled = env.db.getTopic(topic.id)
    assert.equal(settled.running, false, 'T9A topic.running must settle to false')
    assert.equal(settled.activeRunId, '', 'T9A topic.activeRunId must clear')
    const failedMsgs = env.db.listTopicMessages(topic.id).messages.filter(m => m.meta?.kind === 'run_failed')
    assert.equal(failedMsgs.length, 1, 'T9A must write exactly one run_failed message')
    assert.equal(failedMsgs[0].meta.runId, sent.runId)
    assert.ok(Number(env.runtime.getOutboxEntry(sent.runId).appliedAt) > 0, 'T9A outbox applied_at must be stamped')
    assert.equal(env.db.getAppliedSettlement(sent.runId)?.terminalKind, 'failed')
    const failedEvents = env.events.filter(e => e.type === 'core.topic.run.failed' && e.data?.runId === sent.runId)
    assert.equal(failedEvents.length, 1, 'T9A must emit core.topic.run.failed exactly once')

    // Repeated / concurrent flushes + tickWatchdog must not duplicate messages or events.
    await Promise.all([
      env.o.flushPendingTopicOutbox({ topicId: topic.id }),
      env.o.flushPendingTopicOutbox(),
      env.o.tickWatchdog(),
    ])
    assert.equal(env.db.listTopicMessages(topic.id).messages.filter(m => m.meta?.kind === 'run_failed').length, 1)
    assert.equal(env.events.filter(e => e.type === 'core.topic.run.failed' && e.data?.runId === sent.runId).length, 1)
  }

  // ---- 9B: autoFallback=true + 2 configs -> topic_failover_prep hits SQLITE_BUSY ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t9b-')
    const warnings = []
    const spyLog = {
      info() {},
      debug() {},
      error() {},
      warn(msg, meta) { warnings.push({ msg: String(msg || ''), meta }) },
    }
    const adapter = makeProgrammableAdapter()
    const env = bootPair(root, adapter, {
      log: spyLog,
      coreOptions: { failureProber: noopFailureProber },
    })
    defer(() => env.close())
    await env.core.startupRecovery
    env.db.db.exec('PRAGMA busy_timeout = 30;')

    const chief = env.db.listAgents().find(a => a.role === 'chief')
    env.db.saveAgent({
      ...chief,
      autoFallback: true,
      modelConfigs: [
        { id: 'cfg-primary', harness: 'hermes-acp', provider: 'openai', model: 'm-primary' },
        { id: 'cfg-backup', harness: 'hermes-acp', provider: 'openai', model: 'm-backup' },
      ],
    })

    const topic = env.db.createTopic({ title: '失败写锁重放-开启自动切模' })
    const sent = await env.o.sendTopicMessage({ topicId: topic.id, content: '请执行并触发可切换失败' })
    await adapter.waitPrompt(0)

    const lock = openExternalLock(env.db.dbPath)
    defer(() => lock.release())

    adapter.prompts[0].reject(new Error('HTTP 429 rate limit exceeded: too many requests'))

    await waitUntil(
      () => env.runtime.getOutboxEntry(sent.runId)?.terminalKind === 'failed'
        && warnings.some(w => w.msg.includes('topic failover deferred')),
      { label: 'T9B failed outbox written & topic_failover_prep deferred on write lock' },
    )

    // While write lock is still held: topic remains running, zero run_failed written, no premature fallback launch.
    assert.equal(env.db.getTopic(topic.id).running, true)
    assert.equal(env.db.getTopic(topic.id).activeRunId, sent.runId)
    assert.equal(env.db.listTopicMessages(topic.id).messages.filter(m => m.meta?.kind === 'run_failed').length, 0)
    assert.equal(env.runtime.getOutboxEntry(sent.runId).appliedAt, null)
    assert.equal(adapter.prompts.length, 1)

    // Release write lock and trigger recovery via tickWatchdog (which invokes flushPendingTopicOutbox).
    lock.release()
    await env.o.tickWatchdog()

    const settled = env.db.getTopic(topic.id)
    assert.equal(settled.running, false, 'T9B topic.running must settle to false')
    assert.equal(settled.activeRunId, '', 'T9B topic.activeRunId must clear')
    const failedMsgs = env.db.listTopicMessages(topic.id).messages.filter(m => m.meta?.kind === 'run_failed')
    assert.equal(failedMsgs.length, 1, 'T9B must write exactly one run_failed message')
    assert.equal(failedMsgs[0].meta.runId, sent.runId)
    assert.ok(Number(env.runtime.getOutboxEntry(sent.runId).appliedAt) > 0, 'T9B outbox applied_at must be stamped')
    assert.equal(env.db.getAppliedSettlement(sent.runId)?.terminalKind, 'failed')
    const failedEvents = env.events.filter(e => e.type === 'core.topic.run.failed' && e.data?.runId === sent.runId)
    assert.equal(failedEvents.length, 1, 'T9B must emit core.topic.run.failed exactly once')

    // Repeated / concurrent flushes must not duplicate messages or events.
    await Promise.all([
      env.o.flushPendingTopicOutbox({ topicId: topic.id }),
      env.o.flushPendingTopicOutbox(),
      env.o.tickWatchdog(),
    ])
    assert.equal(env.db.listTopicMessages(topic.id).messages.filter(m => m.meta?.kind === 'run_failed').length, 1)
    assert.equal(env.events.filter(e => e.type === 'core.topic.run.failed' && e.data?.runId === sent.runId).length, 1)
  }
})

// =============================================================================
// T10. Real child-process SIGKILL fault injection + fresh-process reboot recovery
//      Uses cross-process file gates & direct SQLite observation (zero wall-clock sleep).
//      - 10A: SIGKILL after kernel.sqlite committed reply + outbox (applied_at=NULL) while infinite-code.sqlite is locked
//      - 10B: SIGKILL after BOTH kernel.sqlite outbox and infinite-code.sqlite reply committed, BEFORE applied_at is stamped
// =============================================================================
function writeSigkillChildWorker(workerPath) {
  const code = `
import { existsSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const repoRoot = process.env.K254_REPO_ROOT
const root = process.env.K254_ROOT
const mode = process.argv[2]

const { createCoreEngine } = await import(pathToFileURL(join(repoRoot, 'src/core/index.mjs')).href)
const { createSessionRuntime } = await import(pathToFileURL(join(repoRoot, 'src/session-runtime.mjs')).href)
const { createFileGate, waitUntil } = await import(pathToFileURL(join(repoRoot, 'test/helpers/deterministic.mjs')).href)

function atomicWriteJson(path, obj) {
  const tmp = path + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(obj))
  renameSync(tmp, path)
}

function makeChildAdapter({ replyText, replyGate }) {
  const listeners = new Set()
  return {
    id: 'fake-sigkill-acp',
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId) {
      if (replyGate) {
        await waitUntil(() => existsSync(replyGate.releasePath), { timeoutMs: 20_000, intervalMs: 10, label: 'child reply gate' })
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
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

if (mode === 'child1-pre-commit') {
  const replyText = process.argv[3]
  const sentGate = createFileGate(root, 'sent')
  const replyGate = createFileGate(root, 'reply')
  const deferredGate = createFileGate(root, 'deferred')
  const spyLog = {
    info() {},
    debug() {},
    error() {},
    warn(msg) {
      if (String(msg || '').includes('topic settlement deferred')) {
        deferredGate.markReady(String(process.pid))
      }
    },
  }
  const adapter = makeChildAdapter({ replyText, replyGate })
  let core = null
  const runtime = createSessionRuntime({
    dataDir,
    adapter,
    log: spyLog,
    emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  core = createCoreEngine({ dataDir, workspaceDir, runtime, log: spyLog, drainOnStartup: false })
  await core.startupRecovery
  core.db.db.exec('PRAGMA busy_timeout = 30;')

  const topic = core.db.createTopic({ title: 'SIGKILL真实强杀-10A' })
  const sent = await core.orchestrator.sendTopicMessage({ topicId: topic.id, content: '请生成权威回复' })
  sentGate.markReady(JSON.stringify({ pid: process.pid, topicId: topic.id, runId: sent.runId, sessionId: sent.sessionId }))
  // Keep the child event loop genuinely alive (ref'd) until parent delivers real SIGKILL (no graceful dispose/close).
  setInterval(() => {}, 60_000)
}

if (mode === 'child1-post-commit-pre-stamp') {
  const replyText = process.argv[3]
  const sentGate = createFileGate(root, 'sent')
  const preStampGate = createFileGate(root, 'pre-stamp')
  const adapter = makeChildAdapter({ replyText, replyGate: null })
  let core = null
  const rawRuntime = createSessionRuntime({
    dataDir,
    adapter,
    log: quiet,
    emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  // Simulate crash / busy lock right after infinite-code.sqlite commits but before kernel.sqlite applied_at is stamped.
  const runtime = {
    ...rawRuntime,
    markOutboxApplied(runId) {
      preStampGate.markReady(JSON.stringify({ pid: process.pid, runId }))
      throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'ERR_SQLITE_ERROR' })
    },
  }
  core = createCoreEngine({ dataDir, workspaceDir, runtime, log: quiet, drainOnStartup: false })
  await core.startupRecovery

  const topic = core.db.createTopic({ title: 'SIGKILL双库间强杀-10B' })
  const sent = await core.orchestrator.sendTopicMessage({ topicId: topic.id, content: '请回复并触发双库间强杀' })
  sentGate.markReady(JSON.stringify({ pid: process.pid, topicId: topic.id, runId: sent.runId, sessionId: sent.sessionId }))
  setInterval(() => {}, 60_000)
}

if (mode === 'child2-reboot') {
  const topicId = process.argv[3]
  const runId = process.argv[4]
  const events = []
  let core = null
  const adapter = makeChildAdapter({ replyText: 'unexpected', replyGate: null })
  const runtime = createSessionRuntime({
    dataDir,
    adapter,
    log: quiet,
    emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  core = createCoreEngine({
    dataDir,
    workspaceDir,
    runtime,
    log: quiet,
    drainOnStartup: false,
    emitEvent: (type, data) => { events.push({ type, data }) },
  })
  const report = await core.startupRecovery
  const outboxAfterBoot = runtime.getOutboxEntry(runId)
  const [flushA, flushB] = await Promise.all([
    core.orchestrator.flushPendingTopicOutbox({ topicId }),
    core.orchestrator.flushPendingTopicOutbox(),
  ])
  const msgs = core.db.listTopicMessages(topicId).messages
  const result = {
    report,
    topic: core.db.getTopic(topicId),
    assistantMessages: msgs.filter(m => m.role === 'assistant'),
    failedOrInterruptedMessages: msgs.filter(m => m.meta?.kind === 'run_failed' || m.meta?.kind === 'run_interrupted'),
    appliedSettlement: core.db.getAppliedSettlement(runId),
    outboxAfterBoot,
    outboxAfterFlush: runtime.getOutboxEntry(runId),
    kernelRun: runtime.getRun(runId),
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

function spawnChild(workerPath, args, root, defer) {
  const child = spawn(process.execPath, [workerPath, ...args], {
    env: { ...process.env, K254_REPO_ROOT: REPO_ROOT, K254_ROOT: root },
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

test('T10: real child-process SIGKILL fault injection recovers committed reply once without downgrade or duplication', async t => {
  // ---- 10A: SIGKILL after kernel.sqlite commits reply + outbox (applied_at=NULL), while infinite-code.sqlite is write-locked ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t10a-')
    const workerPath = join(root, 'sigkill-worker.mjs')
    writeSigkillChildWorker(workerPath)

    const replyText = 'SIGKILL真实强杀前已落盘回复-T10A'
    const sentGate = createFileGate(root, 'sent')
    const replyGate = createFileGate(root, 'reply')
    const deferredGate = createFileGate(root, 'deferred')

    const c1 = spawnChild(workerPath, ['child1-pre-commit', replyText], root, defer)
    await sentGate.waitReady({ label: 'T10A child1 sent turn' })
    const { topicId, runId } = JSON.parse(sentGate.readReady())

    // Hold real external write lock on infinite-code.sqlite before releasing the child's reply.
    const coreDbPath = join(root, 'data', 'infinite-code.sqlite')
    const kernelDbPath = join(root, 'data', 'kernel.sqlite')
    const lock = openExternalLock(coreDbPath)
    defer(() => lock.release())

    replyGate.release('go')
    await deferredGate.waitReady({ label: 'T10A child1 deferred on infinite-code.sqlite write lock' })

    // Directly observe both SQLite databases from the parent process before SIGKILL.
    await waitUntil(() => {
      const kConn = new DatabaseSync(kernelDbPath, { readOnly: true })
      try {
        const runRow = kConn.prepare('SELECT status FROM runs WHERE id = ?').get(runId)
        const outboxRow = kConn.prepare('SELECT terminal_kind, payload_json, applied_at FROM settlement_outbox WHERE run_id = ?').get(runId)
        if (!runRow || !outboxRow) return false
        const payload = JSON.parse(outboxRow.payload_json || '{}')
        return runRow.status === 'completed'
          && outboxRow.terminal_kind === 'completed'
          && outboxRow.applied_at === null
          && payload.reply === replyText
      } finally {
        kConn.close()
      }
    }, { label: 'T10A kernel.sqlite committed reply + pending outbox visible cross-process' })

    // Confirm infinite-code.sqlite has NOT committed the reply yet.
    const preTopic = lock.conn.prepare('SELECT running, active_run_id FROM topics WHERE id = ?').get(topicId)
    assert.equal(preTopic.running, 1)
    assert.equal(preTopic.active_run_id, runId)
    assert.equal(lock.conn.prepare("SELECT COUNT(*) AS n FROM topic_messages WHERE topic_id = ? AND role = 'assistant'").get(topicId).n, 0)
    assert.equal(lock.conn.prepare('SELECT COUNT(*) AS n FROM applied_settlements WHERE run_id = ?').get(runId).n, 0)

    // Deliver REAL OS SIGKILL (no graceful dispose/close/WAL checkpoint).
    c1.child.kill('SIGKILL')
    const c1Exit = await c1.exited
    assert.equal(c1Exit.code, null, `T10A child1 exit code must be null on SIGKILL (stderr=${c1Exit.stderr})`)
    assert.equal(c1Exit.signal, 'SIGKILL', 'T10A child1 must terminate with real SIGKILL')

    // Release external lock and boot fresh Child 2 process against the same dataDir.
    lock.release()
    const c2 = spawnChild(workerPath, ['child2-reboot', topicId, runId], root, defer)
    const c2Exit = await c2.exited
    assert.equal(c2Exit.code, 0, `T10A child2 reboot failed: ${c2Exit.stderr}`)
    assert.equal(c2Exit.signal, null)

    const res = JSON.parse(readFileSync(join(root, 'child2-result.json'), 'utf8'))
    assert.deepEqual(res.report.outboxReplayed.map(x => [x.runId, x.topicId, x.terminalKind]), [[runId, topicId, 'completed']])
    assert.equal(res.report.topicsReset.length, 0, 'T10A must not misclassify as run_interrupted')
    assert.equal(res.topic.running, false)
    assert.equal(res.topic.activeRunId, '')
    assert.equal(res.assistantMessages.length, 1, 'T10A committed reply must be replayed exactly once')
    assert.equal(res.assistantMessages[0].content, replyText)
    assert.equal(res.failedOrInterruptedMessages.length, 0, 'T10A must have zero run_failed/run_interrupted messages')
    assert.equal(res.appliedSettlement?.terminalKind, 'completed')
    assert.ok(Number(res.outboxAfterBoot?.appliedAt) > 0, 'T10A outbox applied_at must be stamped during boot replay')
    assert.equal(res.kernelRun?.status, 'completed')
    assert.equal(res.secondFlushAppliedCount, 0, 'T10A repeated concurrent flush must be a no-op')
    assert.equal(res.eventsCount, 0, 'T10A boot replay + repeated flush must not double-emit live events')
  }

  // ---- 10B: SIGKILL after infinite-code.sqlite committed reply + applied_settlements, BEFORE kernel.sqlite applied_at stamped ----
  {
    const { root, defer } = tempDir(t, 'ic-k254-t10b-')
    const workerPath = join(root, 'sigkill-worker.mjs')
    writeSigkillChildWorker(workerPath)

    const replyText = 'SIGKILL双库间强杀回复-T10B'
    const sentGate = createFileGate(root, 'sent')
    const preStampGate = createFileGate(root, 'pre-stamp')

    const c1 = spawnChild(workerPath, ['child1-post-commit-pre-stamp', replyText], root, defer)
    await sentGate.waitReady({ label: 'T10B child1 sent turn' })
    const { topicId, runId } = JSON.parse(sentGate.readReady())
    await preStampGate.waitReady({ label: 'T10B child1 reached pre-stamp window' })

    const coreDbPath = join(root, 'data', 'infinite-code.sqlite')
    const kernelDbPath = join(root, 'data', 'kernel.sqlite')

    // Directly observe cross-DB torn state before SIGKILL:
    // infinite-code.sqlite already has 1 assistant reply + applied_settlements; kernel.sqlite still has applied_at=NULL.
    await waitUntil(() => {
      const cConn = new DatabaseSync(coreDbPath, { readOnly: true })
      const kConn = new DatabaseSync(kernelDbPath, { readOnly: true })
      try {
        const msgCount = cConn.prepare("SELECT COUNT(*) AS n FROM topic_messages WHERE topic_id = ? AND role = 'assistant'").get(topicId).n
        const ledger = cConn.prepare('SELECT terminal_kind FROM applied_settlements WHERE run_id = ?').get(runId)
        const outboxRow = kConn.prepare('SELECT terminal_kind, applied_at FROM settlement_outbox WHERE run_id = ?').get(runId)
        return msgCount === 1 && ledger?.terminal_kind === 'completed' && outboxRow?.terminal_kind === 'completed' && outboxRow?.applied_at === null
      } finally {
        cConn.close()
        kConn.close()
      }
    }, { label: 'T10B torn state across DBs visible before SIGKILL' })

    // Deliver REAL OS SIGKILL right between the two DB commits.
    c1.child.kill('SIGKILL')
    const c1Exit = await c1.exited
    assert.equal(c1Exit.code, null, `T10B child1 exit code must be null on SIGKILL (stderr=${c1Exit.stderr})`)
    assert.equal(c1Exit.signal, 'SIGKILL', 'T10B child1 must terminate with real SIGKILL')

    // Boot fresh Child 2 process against the same dataDir.
    const c2 = spawnChild(workerPath, ['child2-reboot', topicId, runId], root, defer)
    const c2Exit = await c2.exited
    assert.equal(c2Exit.code, 0, `T10B child2 reboot failed: ${c2Exit.stderr}`)
    assert.equal(c2Exit.signal, null)

    const res = JSON.parse(readFileSync(join(root, 'child2-result.json'), 'utf8'))
    assert.equal(res.topic.running, false)
    assert.equal(res.topic.activeRunId, '')
    assert.equal(res.assistantMessages.length, 1, 'T10B must NOT duplicate assistant reply on reboot')
    assert.equal(res.assistantMessages[0].content, replyText)
    assert.equal(res.failedOrInterruptedMessages.length, 0, 'T10B must have zero run_failed/run_interrupted messages')
    assert.ok(Number(res.outboxAfterBoot?.appliedAt) > 0, 'T10B boot replay must idempotently stamp applied_at immediately')
    assert.equal(res.secondFlushAppliedCount, 0)
    assert.equal(res.eventsCount, 0)
  }
})
