// Only the open drawer needs a graph. A detail or one of its parents may be outside the snapshot.
export function drawerDependencies(todos, detail) {
  const cards = new Map(todos.map(card => [card.id, card]))
  const snapshot = cards.get(detail.id)
  // A cascading delete removes the edge without bumping the dependent card's timestamp.
  const current = snapshot?.updatedAt >= detail.updatedAt ? snapshot : detail
  cards.set(detail.id, current)
  const blockedBy = new Map((detail.blockedBy || []).map(card => [card.id, card]))

  const nodes = new Map()
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { before: new Set(), after: new Set(), step: 1 })
    return nodes.get(id)
  }
  for (const card of cards.values()) {
    const parents = card.dependsOn?.length ? card.dependsOn : card.blockedBy?.map(parent => parent.id)
    if (!parents?.length) continue
    for (const id of parents) {
      if (!id || id === card.id) continue
      node(id).after.add(card.id)
      node(card.id).before.add(id)
    }
  }
  const here = nodes.get(detail.id)
  if (!here) return null

  // Parallel tasks share a step. Propagate the longest path forward, then the last reachable step back.
  const queue = []
  for (const item of nodes.values()) {
    item.remaining = item.before.size
    if (!item.remaining) queue.push(item)
  }
  for (const item of queue) {
    for (const id of item.after) {
      const next = nodes.get(id)
      next.step = Math.max(next.step, item.step + 1)
      if (--next.remaining === 0) queue.push(next)
    }
  }
  for (const item of queue.reverse()) {
    item.total = item.step
    for (const id of item.after) item.total = Math.max(item.total, nodes.get(id).total)
  }
  if (!here.total) return null

  const neighbors = ids => [...ids].map(id => cards.get(id) || blockedBy.get(id) || { id })
    .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity))
  const before = neighbors(here.before)
  const waiting = ['todo', 'queued'].includes(current.phase)
    ? before.filter(card => card.phase ? card.phase !== 'done' : blockedBy.has(card.id))
    : []
  return { before, after: neighbors(here.after), step: here.step, total: here.total, waiting }
}
