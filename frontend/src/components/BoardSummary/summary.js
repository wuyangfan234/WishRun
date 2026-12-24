import { KANBAN_COLUMNS } from '../../lib/api.js'
import { DONE_WINDOW_MS } from '../../lib/board-view.js'
import { listPendingCards } from '../../lib/card-deck.js'
import { serverProgress } from '../../lib/state-view.js'

// The board passes the same scoped, filtered cards as KanbanBoard. Without filters
// the ring includes terminal cards beyond the loaded page, as does the Done row.
export function boardSummary({ todos = [], state, progress, filtered, cards = [], projectId = '' }, now = Date.now()) {
  const { done, total, percent } = !filtered && progress ? progress : serverProgress(null, '', todos)
  const lanes = KANBAN_COLUMNS.map(col => {
    const count = col.id === 'done' ? done : todos.filter(td => col.phases.includes(td.phase)).length
    return { col, count, percent: total ? Math.round(count / total * 100) : 0 }
  })
  const ids = new Set(todos.map(td => td.id))
  const active = runs => runs?.filter(id => ids.has(id)).length ?? 0
  // #350 The cards waiting on the Wish Desk, as on the topbar: all of them, this project's, or the filtered tasks'.
  const waiting = listPendingCards(cards).filter(c => (filtered ? ids.has(c.todoId) : !projectId || c.projectId === projectId)).length
  const running = active(state?.activeBuilds) + active(state?.activeReviews)
  const errors = todos.filter(td => td.phase === 'failed').length
  // Editing a completed card must not restart its 7-day window. Closed is terminal but not a completion.
  const recent = todos.filter(td => td.phase === 'done' && td.laneEnteredAt >= now - DONE_WINDOW_MS && td.laneEnteredAt <= now).length
  return { done, total, percent, lanes, recent, waiting, running, errors }
}
