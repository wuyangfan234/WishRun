// @tier integration @area todos ops
// #305 The entry helper modules reach timers and the wall clock only through what the orchestrator injects. Each
// factory gets counting timers here: the startup hygiene sweep is scheduled, unref'd and cancelled through the injected
// setTimeout / clearTimeout, the maintenance duration comes from the injected wallClock, and the boot drain waits one
// macrotask through the injected setImmediate. A module that went back to the global functions leaves the counters at
// zero. The public behaviour around these timers is covered by k305-entry-modules-equivalence.test.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDailyMaintenance } from '../src/core/entry-loops.mjs'
import { createStartupRecovery } from '../src/core/startup-recovery.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const T0 = 1_900_000_000_000
const realSetImmediate = globalThis.setImmediate

function countingTimers() {
  const calls = { setTimeout: [], clearTimeout: [], setImmediate: [] }
  return {
    calls,
    setTimeout(fn, ms) {
      const handle = { fn, ms, unrefCalls: 0, unref() { this.unrefCalls++; return this } }
      calls.setTimeout.push(handle)
      return handle
    },
    clearTimeout(handle) {
      calls.clearTimeout.push(handle)
    },
    setImmediate(fn) {
      calls.setImmediate.push(fn)
      return realSetImmediate(fn)
    },
  }
}

function kvDb(extra = {}) {
  const kv = new Map()
  return {
    kv,
    getKv: (key, fallback) => (kv.has(key) ? kv.get(key) : fallback),
    setKv: (key, value) => { kv.set(key, value) },
    ...extra,
  }
}

function dailyMaintenance({ timers, db = kvDb(), runtime, wallClock = () => 0, hygiene = { startupDelayMs: 45_000 }, sweeps = [] }) {
  let stopping = false
  const dm = createDailyMaintenance({
    db, runtime, clock: () => T0, wallClock, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    emit() {}, log: quiet, isStopping: () => stopping, hygiene,
    hygieneService: {
      sweep: async opts => {
        sweeps.push(opts)
        return { ran: true, reason: opts.reason, dryRun: false, totals: {}, ms: 3, logs: { rotated: [], deleted: [] } }
      },
    },
    activeTopicRuns: new Set(),
    syncWorkJournal() {},
  })
  return { dm, db, sweeps, stop: () => { stopping = true } }
}

test('#305 每日维护的启动卫生清扫只经注入的 setTimeout / clearTimeout 排定、unref 与取消', async () => {
  const timers = countingTimers()
  const { dm, db, sweeps } = dailyMaintenance({ timers })

  dm.scheduleStartupHygiene()
  assert.equal(timers.calls.setTimeout.length, 1, 'scheduled through the injected setTimeout')
  const [first] = timers.calls.setTimeout
  assert.equal(first.ms, 45_000, 'the configured startup delay')
  assert.equal(first.unrefCalls, 1, 'the timer never keeps the process alive')
  assert.deepEqual(sweeps, [], 'nothing runs before the timer fires')

  // Firing clears the pending handle, so a later cancel has nothing to clear.
  first.fn()
  await Promise.resolve()
  assert.deepEqual(sweeps, [{ reason: 'startup' }])
  dm.cancelStartupHygiene()
  assert.deepEqual(timers.calls.clearTimeout, [], 'a fired timer is not cleared')

  // A pending timer is cleared through the injected clearTimeout, once.
  db.setKv('hygiene.last', { at: T0 - 2 * 60 * 60 * 1000 })
  dm.scheduleStartupHygiene()
  const second = timers.calls.setTimeout[1]
  dm.cancelStartupHygiene()
  dm.cancelStartupHygiene()
  assert.deepEqual(timers.calls.clearTimeout, [second])

  // A sweep within the last hour suppresses the startup sweep when the timer fires.
  db.setKv('hygiene.last', { at: T0 - 59 * 60 * 1000 })
  dm.scheduleStartupHygiene()
  timers.calls.setTimeout[2].fn()
  await Promise.resolve()
  assert.equal(sweeps.length, 1)
})

test('#305 每日维护：没有启动延迟或已在关停时不排定定时器', () => {
  const timers = countingTimers()
  dailyMaintenance({ timers, hygiene: null }).dm.scheduleStartupHygiene()
  dailyMaintenance({ timers, hygiene: { startupDelayMs: -1 } }).dm.scheduleStartupHygiene()
  const stopping = dailyMaintenance({ timers })
  stopping.stop()
  stopping.dm.scheduleStartupHygiene()
  assert.equal(timers.calls.setTimeout.length, 0)
})

test('#305 每日维护的耗时取自注入的 wallClock，记录时间取业务时钟', async () => {
  const timers = countingTimers()
  const ticks = [1_000, 1_250]
  let wallCalls = 0
  const db = kvDb({
    getSettings: () => ({ topicAutoArchive: false, topicAutoArchiveDays: 30 }),
    runRetentionCleanup: ({ now }) => ({ cutoff: now - 1 }),
    memoryGovernanceStats: () => ({}),
  })
  const { dm } = dailyMaintenance({ timers, db, wallClock: () => ticks[wallCalls++] })
  const report = await dm.tickMaintenance(T0)
  assert.equal(wallCalls, 2, 'one reading at the start and one at the end of the pass')
  assert.equal(report.ran, true)
  assert.equal(report.at, T0)
  assert.equal(report.ms, 250)
  assert.equal(db.kv.get('maintenance.daily').ms, 250)
  assert.equal(timers.calls.setTimeout.length, 0, 'the daily pass schedules no timer of its own')
})

// #439: the receipts (step 3) may only go after both kernel steps, and only with the list of rows those left.
test('#439 每日维护的内核库清理：依次执行三步；前两步或读取剩余行失败时，第三步一次也不调用', async () => {
  const DAY = 24 * 60 * 60 * 1000
  async function pass(broken = '') {
    const calls = []
    const step = (name, result) => args => {
      calls.push(args ? [name, args] : [name])
      if (name === broken) throw new Error(`${name} failed`)
      return result
    }
    const db = kvDb({
      getSettings: () => ({ topicAutoArchive: false, topicAutoArchiveDays: 30 }),
      runRetentionCleanup: () => ({}),
      memoryGovernanceStats: () => ({}),
      pruneAppliedSettlements: step('receipts', 3),
    })
    const runtime = {
      clearOldRunInputs: step('inputs', 1), pruneAppliedOutbox: step('outbox', 2), listOutboxRunIds: step('list', ['run-kept']),
    }
    const { dm } = dailyMaintenance({ timers: countingTimers(), db, runtime })
    const { ran, kernelRetention } = await dm.tickMaintenance(T0)
    assert.equal(ran, true)
    assert.deepEqual(db.kv.get('maintenance.daily').kernelRetention, kernelRetention)
    return { calls, kernelRetention }
  }

  const kernelSide = [['inputs', { olderThanMs: 14 * DAY, now: T0 }], ['outbox', { olderThanMs: 14 * DAY, now: T0 }]]
  assert.deepEqual(await pass(), {
    calls: [...kernelSide, ['list'], ['receipts', { olderThanMs: 30 * DAY, now: T0, kernelOutboxRunIds: ['run-kept'] }]],
    kernelRetention: { runInputsCleared: 1, outboxDeleted: 2, outboxKept: 1, receiptsDeleted: 3 },
  })
  assert.deepEqual(await pass('inputs'), {
    calls: kernelSide,
    kernelRetention: { outboxDeleted: 2, receiptsSkipped: 'kernel-side-failed', errors: { runInputsCleared: 'inputs failed' } },
  })
  assert.deepEqual(await pass('outbox'), {
    calls: kernelSide,
    kernelRetention: { runInputsCleared: 1, receiptsSkipped: 'kernel-side-failed', errors: { outboxDeleted: 'outbox failed' } },
  })
  assert.deepEqual(await pass('list'), {
    calls: [...kernelSide, ['list']],
    kernelRetention: { runInputsCleared: 1, outboxDeleted: 2, receiptsSkipped: 'kernel-side-failed', errors: { outboxKept: 'list failed' } },
  })
})

test('#439 没有运行时的进程（如 --no-engine）不碰回执', async () => {
  const db = kvDb({
    getSettings: () => ({ topicAutoArchive: false, topicAutoArchiveDays: 30 }),
    runRetentionCleanup: () => ({}), memoryGovernanceStats: () => ({}),
    pruneAppliedSettlements: () => assert.fail('receipts must stay'),
  })
  const { dm } = dailyMaintenance({ timers: countingTimers(), db })
  assert.deepEqual((await dm.tickMaintenance(T0)).kernelRetention, { skipped: 'no-runtime' })
})

// Only the boot drain is exercised here: every dependency the guarded boot steps would use is left out, so each of
// those steps records its own error and the deferred part still runs exactly as in the orchestrator.
function startupRecovery({ timers, drainOnStartup }) {
  const drains = []
  const sr = createStartupRecovery({
    clock: () => T0, setImmediate: timers.setImmediate, log: quiet,
    startupRecovery: true, drainOnStartup, isStopping: () => false, isDisposed: () => false,
    activeBuilds: new Map(), activeReviews: new Map(), cancellingTodos: new Set(),
    getAutonomy: () => ({}),
    drainTodoQueue: async () => { drains.push(1); return [] },
  })
  return { sr, drains }
}

test('#305 启动恢复的排空经注入的 setImmediate 推迟一个宏任务', async () => {
  const timers = countingTimers()
  const { sr, drains } = startupRecovery({ timers, drainOnStartup: true })
  const pending = sr.runStartupRecovery()
  assert.equal(timers.calls.setImmediate.length, 1, 'deferred through the injected setImmediate')
  assert.equal(drains.length, 0, 'the drain waits for the next macrotask')
  const result = await pending
  assert.equal(drains.length, 1)
  assert.equal(result.drained, 0)
  assert.ok(result.errors.length > 0, 'the guarded boot steps failed on their own and did not stop the drain')
})

test('#305 不排空的进程（drainOnStartup=false）不经 setImmediate 推迟', async () => {
  const timers = countingTimers()
  const { sr, drains } = startupRecovery({ timers, drainOnStartup: false })
  const result = await sr.runStartupRecovery()
  assert.equal(result.drained, 'skipped')
  assert.equal(timers.calls.setImmediate.length, 0)
  assert.equal(drains.length, 0)
})
