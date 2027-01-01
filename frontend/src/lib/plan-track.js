const STATES = { completed: 'completed', in_progress: 'current', pending: 'pending' }

/**
 * #467 The worker's own plan (write_todos) for a building card; null when there is nothing to draw. `done` / `total` are
 * always the real counts. `current` is the step in progress. With none in progress, `next` is the first step still
 * waiting, so a card never claims work nobody is doing. #600 `steps` has the state of every step in the order of the
 * plan, one node each: a step finished out of turn is filled where it stands.
 */
export function buildPlanTrack(agentTodos) {
  const items = (Array.isArray(agentTodos) ? agentTodos : [])
    .filter(item => typeof item?.content === 'string' && item.content.trim() && Object.hasOwn(STATES, item.status))
  if (!items.length) return null
  const current = items.find(item => item.status === 'in_progress') || null
  return {
    done: items.filter(item => item.status === 'completed').length,
    total: items.length,
    current,
    next: current ? null : items.find(item => item.status === 'pending') || null,
    steps: items.map(item => STATES[item.status]),
  }
}

/** #600 The nodes to celebrate when a plan went from `before` to `after`: those filled since. None unless more is done. */
export function landedSteps(before, after) {
  if (after.done <= before.done) return []
  return after.steps.flatMap((state, i) => state === 'completed' && before.steps[i] !== 'completed' ? [i] : [])
}
