// #426 How short of memory the host is, and what that means for the work of this kernel. Two answers, kept apart:
//
//   • warn: engine sessions nobody uses are closed earlier (idle-sessions.mjs). Nobody notices, so one reading is enough.
//   • critical, confirmed by a second reading: new builds, independent reviews and test gates wait. They do not fail and
//     go on by themselves once a reading says anything else. Whatever is running is never touched.
//
// A level that cannot be read (another platform, a timeout, a value nobody knows) counts as no pressure: it closes
// nothing and holds nothing back.
import { execFile } from 'node:child_process'
import { cpus } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

// The cumulative counters are for the whole machine, including work outside this process.
export function cpuCounters(read = cpus) {
  try {
    const processors = read()
    let idle = 0
    let total = 0
    for (const { times } of processors) {
      if (![times.idle, times.user, times.nice, times.sys, times.irq].every(n => Number.isSafeInteger(n) && n >= 0)) return null
      idle += times.idle
      total += times.user + times.nice + times.sys + times.irq + times.idle
    }
    if (Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(idle) && idle >= 0 && idle <= total) {
      return { cores: processors.length, total, idle }
    }
  } catch {}
  return null
}

// Share the sampling window across processes. Missing observations (sleep, clock jumps, hotplug)
// cannot count towards either sustained threshold. A cold start needs a second reading.
export const CPU_SAMPLE_MS = 1000
export function sampleCpu(previous, current, now, settings) {
  const elapsed = now - previous?.at
  const last = previous?.counters
  const total = current?.total - last?.total
  const idle = current?.idle - last?.idle
  const valid = elapsed > 0 && elapsed <= 3 * CPU_SAMPLE_MS && last?.cores === current?.cores
    && Number.isFinite(total) && total > 0 && idle >= 0 && idle <= total
  const busy = valid ? 100 * (total - idle) / total : null
  const state = { at: now, counters: current, busy, paused: previous?.paused ?? false, since: null }
  if (valid && (state.paused ? busy <= settings.cpuLowPercent : busy >= settings.cpuHighPercent)) {
    state.since = previous.since ?? previous.at
    if (now - state.since >= (state.paused ? settings.cpuLowMs : settings.cpuHighMs)) {
      state.paused = !state.paused
      state.since = null
    }
  }
  return state
}

// Needs no privileges. The kernel answers with the DISPATCH_MEMORYPRESSURE_* values of <dispatch/source.h>, which are
// flags: there is no 3.
const DARWIN_COMMAND = ['/usr/sbin/sysctl', '-n', 'kern.memorystatus_vm_pressure_level']
const DARWIN_LEVELS = new Map([['1', 'normal'], ['2', 'warn'], ['4', 'critical']])
const READ_TIMEOUT_MS = 1000
const FRESH_MS = 3000 // callers within this time share one reading, and with it one process
const CONFIRM_MS = 3000
const CONFIRM_READINGS = 2

/** INFINITE_CODE_HOST_PRESSURE_GUARD: 0 turns all of this off. */
export const hostPressureGuardEnabled = value => String(value ?? '').trim() !== '0'

export function pressureLevel(raw, platform = process.platform) {
  return (platform === 'darwin' && DARWIN_LEVELS.get(String(raw ?? '').trim())) || 'unknown'
}

/** { level: 'normal' | 'warn' | 'critical' | 'unknown', raw, sampledAt }. Never rejects. */
export async function readHostPressure({ platform = process.platform, command = DARWIN_COMMAND, timeoutMs = READ_TIMEOUT_MS, clock = Date.now } = {}) {
  let raw = ''
  if (platform === 'darwin') {
    raw = await new Promise(resolve => {
      const [file, ...args] = command
      const answer = text => { clearTimeout(timer); resolve(text) }
      const child = execFile(file, args, (err, stdout) => answer(err ? '' : stdout.trim()))
      // Answers at once: the `timeout` option of execFile would wait until the killed process is gone.
      const timer = setTimeout(() => { child.kill('SIGKILL'); answer('') }, timeoutMs)
    }).catch(() => '') // starting a process can throw right away, as with ENOMEM
  }
  return { level: pressureLevel(raw, platform), raw, sampledAt: clock() }
}

export const NO_PRESSURE = Object.freeze({ level: 'unknown', criticals: 0, holding: false, reclaim: false })

/** What one more reading means: `reclaim` = close idle sessions now, `holding` = new work waits. */
export function nextPressure(state, level) {
  const criticals = level === 'critical' ? state.criticals + 1 : 0
  return { level, criticals, holding: criticals >= CONFIRM_READINGS, reclaim: level === 'warn' || level === 'critical' }
}

/** `signal`: aborted when the kernel stops. Nobody then waits for a second reading any more. */
export function createHostPressureGuard({ read = readHostPressure, onReclaim = () => {}, confirmMs = CONFIRM_MS, clock = Date.now, signal, log = console } = {}) {
  let state = NO_PRESSURE
  let readAt = -Infinity
  let looking = null
  const waiting = new Set()

  async function take() {
    const { level = 'unknown', raw = '' } = await Promise.resolve().then(read).catch(() => null) || {}
    const { holding } = state
    state = nextPressure(state, level)
    readAt = clock()
    if (state.holding && !holding) log?.warn?.('[core] host memory is critical: new builds, reviews and test gates wait', { raw })
    if (!state.holding && holding) log?.info?.('[core] host memory is no longer critical: waiting work goes on', { level, raw })
    if (!state.holding) for (const go of [...waiting]) go()
    if (state.reclaim) {
      Promise.resolve().then(onReclaim).catch(err => log?.warn?.('[core] closing idle sessions for memory failed', { error: String(err?.message || err) }))
    }
  }

  async function look() {
    await take()
    if (state.criticals === 1) { // may be a spike
      try { await sleep(confirmMs, undefined, { signal }) } catch { return state.holding }
      await take()
    }
    return state.holding
  }

  return {
    /** Does new work wait, as of the last reading? */
    holding: () => state.holding,
    /** The same after a reading that is at most FRESH_MS old, or one of its own with `fresh`. */
    async check({ fresh = false } = {}) {
      const age = clock() - readAt // below zero once the clock was set back
      if (!looking && !fresh && age >= 0 && age < FRESH_MS) return state.holding
      looking ??= look().finally(() => { looking = null })
      return looking
    },
    /** Resolves once new work may start, or when `signal` aborts. */
    released(signal) {
      if (!state.holding || signal?.aborted) return Promise.resolve()
      return new Promise(resolve => {
        const go = () => {
          waiting.delete(go)
          signal?.removeEventListener('abort', go)
          resolve()
        }
        waiting.add(go)
        signal?.addEventListener('abort', go, { once: true })
      })
    },
  }
}

const WAITING = '等待内存恢复：'
const REVIEWS_KV = 'memory_held_reviews'

/**
 * What waits while the guard holds, and how it goes on. Builds stay in todo_queue, a test gate waits where it is, and a
 * review is kept here: it has no queue of its own. The reviews are stored as well, for the next process.
 * `guard` null = switched off: nothing waits, only reviews an earlier process left behind are started.
 */
export function createMemoryHold({
  db, log, guard, canLaunch, isStopping, writeProgress, drainTodoQueue, runIndependentReview, wakeManagingTopic,
}) {
  const stored = canLaunch ? db.getKv(REVIEWS_KV, []) : []
  const reviews = new Map(Array.isArray(stored) ? stored : []) // todoId -> { phase, ...arguments of runIndependentReview }
  const replaced = new Map() // todoId -> the progress line the waiting line took the place of
  // Something may be waiting. After a crash that includes lines still saying so.
  let pending = canLaunch && Boolean(guard || reviews.size)
  const saveReviews = () => db.setKv(REVIEWS_KV, [...reviews])

  // The progress line is what the board, the task page and the Chief's brief show. It must never stop the work itself.
  function show(todoId, next) {
    pending = true
    try {
      const { progress } = db.getTodo(todoId)
      const text = `${WAITING}${next}`
      if (progress === text) return
      if (!progress.startsWith(WAITING)) replaced.set(todoId, progress)
      writeProgress(todoId, text)
    } catch (err) {
      log?.warn?.('[core] waiting for memory not shown', { todoId, error: String(err?.message || err) })
    }
  }

  function clear(todoId) {
    try {
      if (db.getTodo(todoId)?.progress.startsWith(WAITING)) writeProgress(todoId, replaced.get(todoId) || '')
      replaced.delete(todoId)
    } catch (err) {
      log?.warn?.('[core] waiting for memory not cleared', { todoId, error: String(err?.message || err) })
    }
  }

  const showReview = todoId => show(todoId, '系统内存紧张，恢复后自动开始独立审查')

  async function startReviews() {
    for (const [todoId, held] of [...reviews]) {
      if (isStopping() || guard?.holding()) return
      if (reviews.get(todoId) !== held) continue
      reviews.delete(todoId)
      const { phase, ...request } = held
      try {
        if (db.getTodo(todoId)?.phase === phase) {
          await runIndependentReview({ todoId, ...request, ...(request.autoReview ? { fromMemoryHold: true } : {}) })
        }
      } catch (err) {
        if (isStopping()) return
        const todo = db.getTodo(todoId)
        const why = `内存已恢复，但自动送审未启动：${String(err?.message || err)}`
        log?.warn?.('[core] a review that waited for memory did not start', { todoId, error: String(err?.message || err) })
        // Once the card has moved to `reviewing`, runIndependentReview reports the failure itself.
        if (todo?.phase === phase) await wakeManagingTopic(db.appendTodoTimeline(todoId, why), 'review_failed', why)
      }
      if (isStopping()) return // still stored: the next process starts it, unless the card has moved on
      saveReviews()
    }
  }

  return {
    showBuild: todoId => show(todoId, '系统内存紧张，恢复后自动开始构建'),
    isReviewHeld: todoId => reviews.has(todoId),

    /** Keeps the latest request of the card. */
    holdReview(todo, request) {
      const again = reviews.has(todo.id)
      reviews.set(todo.id, { ...request, phase: todo.phase })
      saveReviews()
      const message = '系统内存紧张，独立审查暂缓启动，内存恢复后自动送审'
      if (!again) db.appendTodoTimeline(todo.id, message, { kind: 'memory.review_held' })
      showReview(todo.id)
      return { queued: true, memoryHeld: true, message: `${message}，无需重复发起`, todo: db.getTodo(todo.id) }
    },

    /** Returns when the gate may start, or when it was cancelled meanwhile. */
    async beforeGate(todoId, signal) {
      if (!await guard.check() || signal.aborted || isStopping()) return
      show(todoId, '系统内存紧张，恢复后自动运行测试门禁')
      await guard.released(signal)
      if (!isStopping()) clear(todoId)
    },

    /** Rides the poll timers: reads the level, and once nothing has to wait any more starts what did. */
    async tick() {
      if (isStopping()) return
      const held = guard ? await guard.check({ fresh: true }) : false
      if (isStopping()) return
      if (held) {
        // Whatever the drain of an earlier recovery had not started yet waits again, so the next recovery drains as well.
        // A kernel that may not launch (--no-engine) drains only what somebody asked for: its builds would all fail.
        if (canLaunch) pending = true
        // The lines of the reviews an earlier process left behind; startBuild and the drain draw theirs.
        for (const [id, { phase }] of reviews) if (!replaced.has(id) && db.getTodo(id)?.phase === phase) showReview(id)
        return
      }
      if (!pending && !reviews.size) return
      pending = false
      for (const id of new Set([...replaced.keys(), ...reviews.keys(), ...db.listTodoQueue().map(row => row.todoId)])) clear(id)
      await drainTodoQueue()
      await startReviews()
    },

    /** The lines are drawn again by the next process if it has to wait as well. */
    stop() {
      for (const id of [...replaced.keys()]) clear(id)
    },
  }
}
