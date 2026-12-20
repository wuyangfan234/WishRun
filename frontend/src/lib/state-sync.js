// #188 Board state sync: SSE events no longer make the workbench refetch the whole get-state snapshot.
//
// An event only says "something changed". Once per debounce window the controller asks the kernel for a delta:
// get-state { delta: { known } }, where `known` carries the digests of every card, topic row and other section this
// tab holds. The kernel builds the snapshot it would send anyway and answers with the rows and sections that differ
// plus the order of the lists; merged into the snapshot held, that is exactly the snapshot a full get-state would
// have returned. The merged snapshot goes through the same applySnapshot as before (notification diff,
// achievements, topic windows), so nothing downstream knows the difference.
//
// What keeps the tab from drifting away from the database:
//   - rows come from the database at answer time and are compared by content, never taken from an event payload:
//     a repeated or reordered event fetches the same current rows, a lost one is caught by the next delta;
//   - one request in flight at a time, and an answer is merged only onto the very snapshot it was asked against
//     (a snapshot applied meanwhile, e.g. the `state` an action RPC returned, discards it and asks again);
//   - the full snapshot is still what the first load, every SSE reconnect, a view change, an event this module does
//     not recognise, the sync after a failed request, an answer that does not fit and a kernel that does not answer
//     deltas (an older build ignores `delta` and sends the snapshot) use, plus a periodic reconciliation while deltas
//     are being applied.
// Plain ES module without JSX or React so `node --test` drives it directly.
import {
  STATE_DELTA_MAX_IDS, STATE_DELTA_ROW_KEYS, STATE_DELTA_VERSION, cardDigest, stateDigest,
} from '../../../src/shared/state-delta.mjs'

/** Events of one window are answered together (the delay the old full refetch used, kept as the upper bound). */
export const STATE_SYNC_DEBOUNCE_MS = 180
/** While deltas are being applied, a full snapshot replaces the merged one this often. */
export const STATE_SYNC_RECONCILE_MS = 60_000

/** Set on a snapshot produced by mergeStateDelta (a full snapshot from the kernel never carries it). */
export const stateSyncMerged = Symbol('stateSyncMerged')

// Event families that are about cards and topics. Everything else (projects, schedules, quota, harness catalog,
// anything added later) is not interpreted here and takes the full snapshot.
const ROW_EVENT = /^core\.(?:todo|topic|card)\./
const ROW_EVENT_EXACT = new Set(['core.wake', 'core.memory.injection', 'core.document.injection', 'core.context.threshold.warn', 'core.failure.quota_probe'])

/** What a workbench SSE frame asks of the state sync: { kind: 'delta' }, or { kind: 'full', reason } for a frame it does not recognise. */
export function classifyWorkbenchEvent(evt) {
  const type = typeof evt?.type === 'string' ? evt.type : ''
  return ROW_EVENT.test(type) || ROW_EVENT_EXACT.has(type) ? { kind: 'delta' } : { kind: 'full', reason: 'unrecognised-event' }
}

const cardDigests = new WeakMap()
const rowDigests = new WeakMap()
function digestOf(cache, value, fn) {
  if (!value || typeof value !== 'object') return fn(value)
  let d = cache.get(value)
  if (d === undefined) {
    d = fn(value)
    cache.set(value, d)
  }
  return d
}

// [[id, digest]] of a list in its order; null when a row has no id or an id comes twice (no delta base then).
function knownRows(rows, cache, fn) {
  const seen = new Set()
  const out = []
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !row.id || seen.has(row.id)) return null
    seen.add(row.id)
    out.push([row.id, digestOf(cache, row, fn)])
  }
  return out
}

/**
 * The `delta` input of get-state for the snapshot this tab holds, or null when that snapshot cannot be the base
 * of a delta (no lists, rows without an id, or more rows than a request may list).
 */
export function buildDeltaRequest(base) {
  if (!base || !Array.isArray(base.todos) || !Array.isArray(base.topics)) return null
  if (Math.max(base.todos.length, base.topics.length) > STATE_DELTA_MAX_IDS) return null
  const todos = knownRows(base.todos, cardDigests, cardDigest)
  const topics = knownRows(base.topics, rowDigests, stateDigest)
  if (!todos || !topics) return null
  const sections = {}
  for (const key of Object.keys(base)) {
    if (!STATE_DELTA_ROW_KEYS.includes(key)) sections[key] = digestOf(rowDigests, base[key], stateDigest)
  }
  return { known: { todos, topics, sections } }
}

// One list after a delta: the kernel's order (null = the order held), each row the one that travelled or else the
// one held. Returns the held array itself when nothing changed, null when the answer does not describe a list (an
// id twice, a listed row neither sent nor held, a sent row that is not listed).
function mergeRows(held, sent, order) {
  if (!sent.length && !order) return held
  const incoming = new Map(sent.map(row => [row?.id, row]))
  const kept = new Map(held.map(row => [row?.id, row]))
  const ids = order || held.map(row => row?.id)
  if (incoming.size !== sent.length || new Set(ids).size !== ids.length) return null
  const out = []
  let travelled = 0
  for (const id of ids) {
    const row = incoming.get(id) || kept.get(id)
    if (!row) return null
    if (incoming.has(id)) travelled += 1
    out.push(row)
  }
  if (travelled !== incoming.size) return null
  return out.length === held.length && out.every((row, i) => row === held[i]) ? held : out
}

/**
 * The snapshot a full get-state would have returned, from the snapshot held (`base`) and a delta answer (`res`).
 * Rows that did not travel keep their object identity. Returns null when the answer does not fit the base (an
 * unknown delta version, a listed row this tab does not hold): the caller then takes the full snapshot.
 */
export function mergeStateDelta(base, res) {
  const d = res?.delta
  if (!base || !d || d.v !== STATE_DELTA_VERSION) return null
  if (!Array.isArray(base.todos) || !Array.isArray(base.topics) || !Array.isArray(res.todos) || !Array.isArray(res.topics) || !res.page) return null
  const todos = mergeRows(base.todos, res.todos, Array.isArray(d.todoOrder) ? d.todoOrder : null)
  const topics = mergeRows(base.topics, res.topics, Array.isArray(d.topicOrder) ? d.topicOrder : null)
  if (!todos || !topics) return null
  const out = { ...base }
  // Sections the kernel no longer sends go; the lists, the page and the stamp are set from the answer below.
  for (const key of Array.isArray(d.gone) ? d.gone : []) delete out[key]
  for (const key of Object.keys(res)) {
    if (key !== 'delta') out[key] = res[key]
  }
  out.todos = todos
  out.topics = topics
  // Request-scoped marks rpc() put on the answer (its submission time) move to the result.
  for (const sym of Object.getOwnPropertySymbols(res)) out[sym] = res[sym]
  out[stateSyncMerged] = true
  return out
}

/**
 * Card telemetry from a core.todo.activity frame, written into a snapshot without a round trip. Returns the same
 * object when the card is not in it.
 */
export function patchLiveActivity(snapshot, todoId, liveActivity) {
  if (!snapshot || !Array.isArray(snapshot.todos) || !todoId) return snapshot
  let hit = false
  const todos = snapshot.todos.map(t => {
    if (t?.id !== todoId) return t
    hit = true
    return { ...t, liveActivity: liveActivity ?? null }
  })
  return hit ? { ...snapshot, todos } : snapshot
}

/**
 * The sync controller of one workbench.
 *   fetchState(input)  → Promise of get-state's result ({} = full snapshot, { delta } = delta request)
 *   apply(snapshot)    hands a full or merged snapshot to the workbench (which calls accept() for the ones it takes)
 *   onOk() / onError(err)  after every finished request
 * Timers are injectable for tests.
 */
export function createStateSync({
  fetchState, apply, onOk = () => {}, onError = () => {},
  debounceMs = STATE_SYNC_DEBOUNCE_MS, reconcileMs = STATE_SYNC_RECONCILE_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id),
  setRepeat = (fn, ms) => setInterval(fn, ms), clearRepeat = id => clearInterval(id),
} = {}) {
  const fresh = () => ({ full: false, reason: '', dirty: false, retried: false, waiters: [] })
  let pending = fresh()
  let base = null
  let rev = 0
  let deltasSinceFull = 0
  let deltaSupported = true
  let timer = null
  let repeat = null
  let running = false
  let again = false
  let stopped = false
  const stats = { full: 0, delta: 0, discarded: 0, errors: 0, events: 0, fullReasons: {} }
  const countFull = reason => { stats.full += 1; stats.fullReasons[reason] = (stats.fullReasons[reason] || 0) + 1 }

  function wantFull(reason) {
    pending.full = true
    if (!pending.reason) pending.reason = reason
  }

  async function runFull(reason) {
    countFull(reason)
    const snap = await fetchState({})
    if (stopped) return
    apply(snap)
  }

  async function runDelta(job) {
    const startRev = rev
    const request = buildDeltaRequest(base)
    if (!request) return runFull('no-delta-base')
    const res = await fetchState({ delta: request })
    if (stopped) return
    if (!res?.delta) {
      // A kernel without delta support (or an answer over its budget) sent the full snapshot: use it, and ask for
      // full snapshots until the stream reconnects or the next reconcile tick.
      deltaSupported = false
      countFull('kernel-sent-full')
      apply(res)
      return
    }
    if (rev !== startRev) {
      // Another snapshot was applied while this answer was on its way: what it leaves out was compared against the
      // old one. Ask again against the new one (a second miss in a row takes the full snapshot).
      stats.discarded += 1
      if (job.retried) return runFull('base-moved')
      pending.dirty = true
      pending.retried = true
      again = true
      return
    }
    const merged = mergeStateDelta(base, res)
    if (!merged) return runFull('answer-does-not-fit')
    stats.delta += 1
    apply(merged)
  }

  async function runJob(job) {
    try {
      let reason = ''
      if (job.full) reason = job.reason || 'requested'
      else if (!deltaSupported) reason = 'kernel-without-delta'
      else if (!base) reason = 'no-snapshot-yet'
      if (reason) await runFull(reason)
      else await runDelta(job)
      if (!stopped) onOk()
    } catch (err) {
      stats.errors += 1
      // Whatever this request was about is still unknown to the tab: the next sync is a full snapshot.
      wantFull('after-error')
      if (!stopped) onError(err)
    } finally {
      for (const done of job.waiters) done()
    }
  }

  async function pump() {
    if (running) {
      again = true
      return
    }
    running = true
    try {
      while (!stopped && (pending.full || pending.dirty)) {
        const job = pending
        pending = fresh()
        again = false
        await runJob(job)
        // Frames that arrived meanwhile wait for their own window (their timer is armed), unless a full snapshot was
        // requested or the answer has to be asked again.
        if (!again && !(pending.full && pending.waiters.length)) break
      }
    } finally {
      running = false
    }
  }

  function arm() {
    if (stopped || timer !== null) return
    timer = setTimer(() => {
      timer = null
      void pump()
    }, debounceMs)
  }

  return {
    stats,
    /** A workbench SSE frame that is not handled locally (activity, run log, settings). */
    noteEvent(evt) {
      if (stopped) return
      stats.events += 1
      const c = classifyWorkbenchEvent(evt)
      if (c.kind === 'full') wantFull(c.reason)
      pending.dirty = true
      arm()
    },
    /** Full snapshot now (first in line after the request in flight). Resolves when it has been applied or failed. */
    requestFull(reason) {
      if (stopped) return Promise.resolve()
      // Also used as an onClick handler: anything but a string reason (a DOM event) is just "requested".
      wantFull(typeof reason === 'string' && reason ? reason : 'requested')
      const done = new Promise(resolve => pending.waiters.push(resolve))
      void pump()
      return done
    },
    /** The workbench took this snapshot (full or merged) as its state. */
    accept(snapshot) {
      if (!snapshot) return
      base = snapshot
      rev += 1
      if (snapshot[stateSyncMerged]) deltasSinceFull += 1
      else deltasSinceFull = 0
    },
    /** A local edit of the held snapshot (live activity from its frame). The answer in flight still fits it. */
    patchBase(fn) {
      if (base) base = fn(base) || base
    },
    /** The SSE stream (re)connected: a kernel that was restarted or upgraded is asked for deltas again. */
    noteConnected() {
      deltaSupported = true
    },
    base: () => base,
    start() {
      stopped = false
      if (repeat === null && reconcileMs > 0) {
        repeat = setRepeat(() => {
          // A kernel that answered one delta request with the full snapshot (an answer over its budget) is asked again.
          deltaSupported = true
          if (deltasSinceFull > 0 || pending.full) {
            wantFull('reconcile')
            void pump()
          }
        }, reconcileMs)
      }
    },
    stop() {
      stopped = true
      if (timer !== null) clearTimer(timer)
      timer = null
      if (repeat !== null) clearRepeat(repeat)
      repeat = null
      for (const done of pending.waiters) done()
      pending = fresh()
    },
  }
}
