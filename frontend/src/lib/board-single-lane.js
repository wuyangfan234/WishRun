import { SPLIT_BOARD_MIN } from './board-view.js'

/** Use the measured desktop pane, not the window width. Zero means it hasn't been measured yet. */
export function boardSingleLane(boardWidth, phone = false) {
  const width = Number(boardWidth)
  return !phone && width > 0 && width < SPLIT_BOARD_MIN
}

/** An explicit pick survives filtering, even when it becomes empty. */
export function resolveSingleLane(picked, counts = {}, laneIds = []) {
  const ids = Array.isArray(laneIds) ? laneIds : []
  if (picked && ids.includes(picked)) return picked
  if (ids.includes('active') && Number(counts?.active) > 0) return 'active'
  return ids.find(id => Number(counts?.[id]) > 0) || ids[0] || ''
}
