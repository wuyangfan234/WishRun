// #360 The kernel's pulse: how long something held its event loop, told apart from a computer that slept.
//
// monitorEventLoopDelay() measures the delay. It cannot name the cause, and after reset() it only starts measuring
// again at its next tick, so a delay beginning right there is lost. A short timer of our own covers that gap and reads
// three clocks, which do name the cause:
//  - Linux stops the monotonic clock during sleep. Only the wall clock jumps ahead.
//  - macOS and Windows let it run on (libuv reads mach_continuous_time / QueryPerformanceCounter), so sleep looks like
//    one long delay. But a held loop is active for as long as it is held, and a sleeping process sits in its poll phase.
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'

export const STALL_WARN_MS = 2000
export const SLEEP_MS = 30_000
const BEAT_MS = 250
const WINDOW_MS = 5000
const RESOLUTION_MS = 20

/** wall, monotonic, and the total time the event loop has spent outside its poll phase, in ms. */
function readClocks() {
  return { wall: Date.now(), mono: performance.now(), active: performance.eventLoopUtilization().active }
}

/**
 * What one beat says: `wallMs` and `monoMs` passed since the last one, the loop was late by `delayMs` and active for
 * `activeMs`. A delay under `sleepMs` in which the loop was idle is neither: a crowded computer ran other programs.
 */
export function classifyBeat({ wallMs, monoMs, activeMs, delayMs }, { warnMs = STALL_WARN_MS, sleepMs = SLEEP_MS } = {}) {
  const found = []
  if (wallMs - monoMs >= sleepMs) found.push({ durationMs: wallMs - monoMs, suspectedSleep: true })
  if (delayMs >= warnMs) {
    if (activeMs >= delayMs / 2) found.push({ durationMs: delayMs, suspectedSleep: false })
    else if (delayMs >= sleepMs) found.push({ durationMs: delayMs, suspectedSleep: true })
  }
  return found
}

/**
 * Starts at once and runs until stop(). Holds no process open.
 * Keeps the newest `limit` stalls and the newest `limit` sleeps, so a night of short wakes cannot push out a stall.
 */
export function createPulse({
  warnMs = STALL_WARN_MS, sleepMs = SLEEP_MS, limit = 50, clocks = readClocks,
  monitor = monitorEventLoopDelay({ resolution: RESOLUTION_MS }), onEvent = () => {},
} = {}) {
  const events = [] // newest first
  let last = clocks()
  let earlier = last
  let windowStart = last.mono
  // The monitor records the time between its ticks. Its own interval is not a delay.
  const delayOf = ns => (ns > 0 ? Math.max(0, Math.round(ns / 1e6 - RESOLUTION_MS)) : 0)

  function beat() {
    const now = clocks()
    const delayMs = Math.max(delayOf(monitor.max), now.mono - last.mono - BEAT_MS)
    const found = classifyBeat({
      wallMs: now.wall - last.wall,
      monoMs: now.mono - last.mono,
      // Two beats: when both timers are due after a delay, ours can run first and see the monitor's value next time.
      activeMs: now.active - earlier.active,
      delayMs,
    }, { warnMs, sleepMs })
    for (const { durationMs, suspectedSleep } of found) {
      const event = {
        startedAt: Math.round(now.wall - durationMs),
        durationMs: Math.round(durationMs),
        // Over the current window, up to 5 s. They say nothing about a computer that slept.
        meanMs: suspectedSleep ? null : delayOf(monitor.mean),
        p99Ms: suspectedSleep ? null : delayOf(monitor.percentile(99)),
        suspectedSleep,
      }
      events.unshift(event)
      const sameKind = events.filter(e => e.suspectedSleep === suspectedSleep)
      if (sameKind.length > limit) events.splice(events.indexOf(sameKind.at(-1)), 1)
      onEvent(event)
    }
    if (found.length || delayMs >= warnMs || now.mono - windowStart >= WINDOW_MS) {
      monitor.reset()
      windowStart = now.mono
    }
    earlier = last
    last = now
  }

  monitor.enable()
  const timer = setInterval(beat, BEAT_MS)
  timer.unref()
  return {
    warnMs,
    beat,
    events: () => events.map(event => ({ ...event })),
    stop() {
      clearInterval(timer)
      monitor.disable()
    },
  }
}
