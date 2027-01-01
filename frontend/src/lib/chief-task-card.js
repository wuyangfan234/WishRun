// The stream already deduplicates calls by id. A saved assistant reply confirms
// the reply, never a tool whose terminal frame was missed.
export function taskProgress({ reasoning, tools, text }, saved) {
  const thinking = reasoning?.trim() ? (text || saved ? 'done' : 'running') : null
  const reply = saved ? 'done' : text ? 'running' : null
  const calls = tools.map(tool => ({
    ...tool,
    status: saved && tool.status === 'running' ? 'unknown' : tool.status,
  }))
  const states = [thinking, ...calls.map(call => call.status), reply].filter(Boolean)
  const done = states.filter(status => status === 'done').length
  const total = states.length
  const count = status => calls.filter(call => call.status === status).length
  return { thinking, calls, reply, done, total, failed: count('failed'), unknown: count('unknown'), complete: saved && done === total }
}

// An explicit choice belongs to this run, including its hand-off to history.
// Defer a fold above a long reply while the reader is away from the bottom.
// `ended` is the end of the run, not its success: a failed call folds too.
export function taskCollapsed({ manual, total, ended, reading }) {
  return manual ?? (total === 0 || (ended && !reading))
}

// Whether the list still follows its newest row. A row grows after the list was
// scrolled for it, so a gap at the bottom is no sign of a reader. A move we did not
// make is, unless the list got shorter and the browser moved it.
export function followList({ following, top, height }, { scrollTop, scrollHeight, clientHeight }) {
  const atEnd = scrollHeight - clientHeight - scrollTop < 2
  const moved = scrollTop !== top && scrollHeight >= height
  return { following: atEnd || (following && !moved), top: scrollTop, height: scrollHeight }
}

export const TASK_MOTION = Object.freeze({
  sweep: 1300, rest: 400, dots: 900, fade: 80, tick: 120, edge: 160,
  enter: 60, fold: 1100,
  height: { stiffness: 420, damping: 36, ms: 200 },
  disc: { stiffness: 500, damping: 24, ms: 320 },
})

export function completionDelay(reduced) {
  return reduced ? 0 : TASK_MOTION.fold
}

// Sample the unit-mass spring once. CSS interpolates the samples, including
// the disc's overshoot, without a JS frame loop. End exactly at the target.
export function springCurve({ stiffness, damping, ms }) {
  const decay = damping / 2
  const frequency = Math.sqrt(stiffness - decay ** 2)
  const samples = Array.from({ length: 25 }, (_, i) => {
    const t = i * ms / 24000
    return 1 - Math.exp(-decay * t) * (Math.cos(frequency * t) + decay / frequency * Math.sin(frequency * t))
  })
  return `linear(${samples.map(x => +(x / samples.at(-1)).toFixed(4)).join(', ')})`
}

const ms = n => `${n}ms`
export const taskMotionStyle = {
  '--task-cycle': ms(TASK_MOTION.sweep + TASK_MOTION.rest),
  '--task-dots': ms(TASK_MOTION.dots),
  '--task-fade': ms(TASK_MOTION.fade),
  '--task-tick': ms(TASK_MOTION.tick),
  '--task-edge': ms(TASK_MOTION.edge),
  '--task-enter': ms(TASK_MOTION.enter),
  '--task-grow': ms(TASK_MOTION.height.ms),
  '--task-height-ease': springCurve(TASK_MOTION.height),
  '--task-pop': ms(TASK_MOTION.disc.ms),
  '--task-disc-ease': springCurve(TASK_MOTION.disc),
}
