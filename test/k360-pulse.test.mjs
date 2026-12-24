// @tier unit
// #360 Telling a held event loop from a computer that slept, with clocks and a delay monitor the test drives.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SLEEP_MS, STALL_WARN_MS, classifyBeat, createPulse } from '../src/shared/pulse.mjs'
import { createFaultLog, processFaultSummary, readRecentFaults } from '../src/shared/runtime-faults.mjs'
import { formatPulseDuration } from '../frontend/src/lib/diagnostics-view.js'
import { tempDir } from './helpers/temp-dir.mjs'

const BEAT = 250
const T0 = Date.UTC(2026, 11, 23, 4)

// `pass` advances the clocks, tells the monitor what it saw, and lets the pulse take its beat. The real 250 ms timer
// cannot fire in between: nothing here awaits.
function rig(t, options = {}) {
  const at = { wall: T0, mono: 1000, active: 10 }
  const seen = { max: 0, mean: 0, p99: 0 }
  const calls = []
  const monitor = {
    get max() { return seen.max }, get mean() { return seen.mean }, percentile: () => seen.p99,
    enable: () => calls.push('enable'), disable: () => calls.push('disable'),
    reset() { calls.push('reset'); Object.assign(seen, { max: 0, mean: 0, p99: 0 }) },
  }
  const reported = []
  const pulse = createPulse({ clocks: () => ({ ...at }), monitor, onEvent: e => reported.push(e), ...options })
  t.after(() => pulse.stop())
  return {
    pulse, calls, reported,
    pass({ wall, mono = wall, active = 1, monitorSaw = 0 }) {
      at.wall += wall
      at.mono += mono
      at.active += active
      if (monitorSaw) Object.assign(seen, { max: (monitorSaw + 20) * 1e6, mean: 45e6, p99: 21e6 })
      pulse.beat()
    },
  }
}

test('#360 a real 3 s block is a stall: wall and monotonic clocks agree and the loop was busy', t => {
  const { pulse, pass, reported } = rig(t)
  pass({ wall: BEAT })
  assert.deepEqual(pulse.events(), [])
  pass({ wall: 3100, active: 3010, monitorSaw: 3000 })
  const [stall] = pulse.events()
  assert.deepEqual(stall, { startedAt: T0 + BEAT + 100, durationMs: 3000, meanMs: 25, p99Ms: 1, suspectedSleep: false })
  assert.deepEqual(reported, [stall])
  pass({ wall: BEAT })
  assert.equal(pulse.events().length, 1, 'counted once')
})

test('#360 a 60 s sleep is not a stall, whether or not the monotonic clock ran on', t => {
  const linux = rig(t)
  linux.pass({ wall: 60_200, mono: 200 })
  assert.deepEqual(linux.pulse.events(), [{ startedAt: T0 + 200, durationMs: 60_000, meanMs: null, p99Ms: null, suspectedSleep: true }])

  // macOS: Node's monotonic clock includes the sleep. Only the idle loop gives it away.
  const mac = rig(t)
  mac.pass({ wall: 60_200, mono: 60_200, active: 2, monitorSaw: 60_000 })
  assert.deepEqual(mac.pulse.events().map(e => [e.durationMs, e.suspectedSleep]), [[60_000, true]])
  // Over an hour the monitor drops the sample. Our own timer still knows.
  mac.pass({ wall: 8 * 3600_000 + BEAT, active: 2 })
  assert.deepEqual(mac.pulse.events().map(e => [e.durationMs, e.suspectedSleep]), [[8 * 3600_000, true], [60_000, true]])
})

test('#360 a stall and a sleep in one beat are two events', () => {
  assert.deepEqual(classifyBeat({ wallMs: 63_000, monoMs: 3000, activeMs: 2900, delayMs: 2800 }), [
    { durationMs: 60_000, suspectedSleep: true }, { durationMs: 2800, suspectedSleep: false },
  ])
})

test('#360 neither: just under the threshold, a busy loop that keeps turning, a crowded computer, a clock set back', () => {
  const quiet = { wallMs: BEAT, monoMs: BEAT, activeMs: 5, delayMs: 0 }
  for (const beat of [
    { wallMs: 2200, monoMs: 2200, activeMs: 2200, delayMs: STALL_WARN_MS - 1 },
    { activeMs: 500, delayMs: 30 },
    { wallMs: 12_250, monoMs: 12_250, activeMs: 40, delayMs: 12_000 }, // did not run, too short to call it sleep
    { wallMs: SLEEP_MS - 1, monoMs: 0 },
    { wallMs: -3600_000 },
  ]) assert.deepEqual(classifyBeat({ ...quiet, ...beat }), [], JSON.stringify(beat))
  assert.deepEqual(classifyBeat({ ...quiet, delayMs: 500, activeMs: 500 }, { warnMs: 400 }), [{ durationMs: 500, suspectedSleep: false }])
})

test('#360 a stall the monitor reports late or not at all is still a stall', t => {
  // Both timers are due after a delay. Ours ran first, the monitor has the value one beat later.
  const late = rig(t)
  late.pass({ wall: 2100, active: 2050 })
  assert.deepEqual(late.pulse.events(), [])
  late.pass({ wall: BEAT, monitorSaw: 2040 })
  assert.deepEqual(late.pulse.events().map(e => [e.durationMs, e.suspectedSleep]), [[2040, false]])
  // The block began before the monitor's first tick after a reset, so it has no sample.
  const missed = rig(t)
  missed.pass({ wall: 3000, active: 2990 })
  assert.deepEqual(missed.pulse.events().map(e => [e.durationMs, e.suspectedSleep]), [[3000 - BEAT, false]])
})

test('#360 the lists are bounded: the newest N stalls and the newest N sleeps', t => {
  const { pulse, pass } = rig(t, { limit: 3 })
  for (const s of [3, 4, 5, 6, 7]) pass({ wall: s * 1000, active: s * 1000, monitorSaw: s * 1000 })
  for (let i = 0; i < 20; i++) pass({ wall: (60 + i) * 1000, mono: 200 })
  const lengths = asleep => pulse.events().filter(e => e.suspectedSleep === asleep).map(e => Math.round(e.durationMs / 1000))
  assert.deepEqual(lengths(false), [7, 6, 5], 'sleeps do not push out stalls')
  assert.deepEqual(lengths(true), [79, 78, 77])
  assert.deepEqual(pulse.events().map(e => e.startedAt), pulse.events().map(e => e.startedAt).sort((a, b) => b - a), 'newest first')
  pulse.events()[0].durationMs = 0
  assert.ok(pulse.events()[0].durationMs > 0, 'callers get copies')
})

test('#360 the window statistics restart every 5 s and after an event; stop() turns the monitor off', t => {
  const { pulse, pass, calls } = rig(t)
  for (let i = 0; i < 19; i++) pass({ wall: BEAT })
  assert.deepEqual(calls, ['enable'])
  pass({ wall: BEAT })
  assert.deepEqual(calls, ['enable', 'reset'])
  pass({ wall: 3000, active: 3000, monitorSaw: 3000 })
  assert.deepEqual(calls, ['enable', 'reset', 'reset'])
  pulse.stop()
  assert.equal(calls.at(-1), 'disable')
})

test('#360 the fault kept with the exit is one short line without quoted input or keys', () => {
  const fault = (message, source = 'uncaughtException') => ({ at: T0, source, name: 'Error', message, stack: 'private-stack' })
  const text = message => processFaultSummary([fault(message)]).message
  assert.equal(text('listen EADDRINUSE: address already in use 127.0.0.1:47100'), 'listen EADDRINUSE: address already in use 127.0.0.1:47100')
  assert.equal(text(`Unexpected token 'h', "help me wr"... is not valid JSON`), `Unexpected token '…', "…"... is not valid JSON`)
  assert.equal(text(`can't read "an unfinished secret`), `can't read "…"`)
  assert.equal(text('bad key tok-abc123def456ghi789 given\nsecond line'), 'bad key … given')
  assert.equal(text('长'.repeat(500)).length, 201)
  assert.deepEqual(processFaultSummary([fault('x', 'runtime-event'), fault('newest', 'unhandledRejection'), fault('older')]),
    { source: 'unhandledRejection', at: T0, name: 'Error', message: 'newest' })
  assert.equal(processFaultSummary([fault('x', 'runtime-event')]), null)
})

test('#360 faults of an earlier run are read back from the log, newest first, from a bounded tail', t => {
  const { root } = tempDir(t, 'ic-k360-')
  const file = join(root, 'logs', 'runtime-faults.jsonl')
  assert.deepEqual(readRecentFaults(file, 0), [])
  mkdirSync(join(root, 'logs'))
  writeFileSync(file, 'x'.repeat(300 * 1024) + '\n')
  let at = T0
  const log = createFaultLog({ file, clock: () => (at += 1000) })
  for (const message of ['run before', 'first', 'second']) log.record('unhandledRejection', new Error(message))
  assert.deepEqual(readRecentFaults(file, T0 + 2000).map(e => e.message), ['second', 'first'])
})

test('#360 durations read as seconds below a minute', () => {
  assert.deepEqual([2040, 59_900, 69_000, 8 * 3600_000 + 120_000].map(formatPulseDuration), ['2.0s', '59.9s', '1m 9s', '8h 2m'])
})
