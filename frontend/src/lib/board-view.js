import { t as translate } from './i18n/index.js'
// #41 Kanban board view rules (lane folding, done window, filters, chat/board split, shortcuts).
// Pure functions without JSX or DOM so `node --test` can import them directly.
import { PHASE_META, TODO_KIND_META, formatShanghaiTime } from './api.js'
import { formatModelDisplayName } from './workbench-ui.js'

/** The board pane: where the sidebar's skip link leads, and where focus goes when the card that had it is gone (#457). */
export const BOARD_PANE_ID = 'ic-board'

/** A phone stacks the lanes in one column: what waits for the user comes first, the rest keeps its order (#459). */
export function lanesInOrder(lanes, phone = false) {
  const waits = lane => lane.col.id === 'review'
  return phone ? [...lanes.filter(waits), ...lanes.filter(lane => !waits(lane))] : lanes
}

/** localStorage keys (client-only, never sent to the kernel). */
export const BOARD_SCOPE_KEY = 'infinite-code:board-scope'
export const BOARD_LANES_STORAGE_KEY = 'infinite-code:board-lanes'
export const BOARD_DONE_WINDOW_STORAGE_KEY = 'infinite-code:board-done-window'
export const WORKBENCH_SPLIT_STORAGE_KEY = 'infinite-code:workbench-split'

/** Narrowest open lane before the board scrolls sideways; a folded lane is a 44px rail. */
export const LANE_MIN_WIDTH = 180
export const LANE_RAIL_WIDTH = 44
export const BOARD_GAP = 10
export const BOARD_PADDING_X = 24
/** An empty lane folded because the board got too narrow reopens only once the board is this much wider. */
export const LANE_HYSTERESIS = 24

/** Done lane window: 7 days, judged by the card's last update (falls back to creation time). */
export const DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
export const DONE_WINDOW_MODES = Object.freeze(['7d', 'all'])
/** Local display step within the selected window, independent of the kernel's terminal page. */
export const DONE_LANE_PAGE_SIZE = 50

/** Chat column of the desktop split view: no upper limit of its own, it may grow until the board is at its minimum. */
export const SPLIT_CHAT_MIN = 360
/** Narrowest board pane: one lane and its switch still read well. A window too small for both keeps the chat's 360px. */
export const BOARD_WIDTH_MIN = 280
/** Narrowest board with its lanes side by side. Below this it shows one lane and a lane switch, as on a phone. */
export const SPLIT_BOARD_MIN = 420
export const SPLIT_HANDLE_WIDTH = 6
export const SPLIT_KEY_STEP = 16
/** The same limits for `.ic-workbench.is-split` in app.css, which clamps again when the window changes size. */
export const SPLIT_CSS_VARS = Object.freeze({
  '--split-chat-min': `${SPLIT_CHAT_MIN}px`,
  '--split-board-min': `${BOARD_WIDTH_MIN}px`,
  '--split-handle-w': `${SPLIT_HANDLE_WIDTH}px`,
})

/**
 * Board head forms (with hysteresis against flicker while dragging the divider):
 * below BOARD_HEAD_COMPACT_WIDTH the 双栏/仅看板/仅对话 switch folds away (expand + hide buttons remain);
 * below BOARD_HEAD_NARROW_WIDTH the filter and new-card buttons become icon-only.
 */
export const BOARD_HEAD_COMPACT_WIDTH = 820
export const BOARD_HEAD_NARROW_WIDTH = 600
export const BOARD_HEAD_HYSTERESIS = 24

function store(s) {
  if (s) return s
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

function readJson(key, s) {
  try {
    const raw = store(s)?.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeRaw(key, value, s) {
  try {
    store(s)?.setItem(key, value)
  } catch {
    // Private mode / quota: the toggle still works for this page session.
  }
}

const normalizeBoardScope = value => value === 'project' ? 'project' : 'all'

export function readBoardScope(s) {
  try {
    return normalizeBoardScope(store(s)?.getItem(BOARD_SCOPE_KEY))
  } catch {
    return 'all'
  }
}

export function writeBoardScope(value, s) {
  const scope = normalizeBoardScope(value)
  writeRaw(BOARD_SCOPE_KEY, scope, s)
  return scope
}

/** Empty projectId means all projects for both the kernel's terminal page and the visible board. */
export function boardProjectIdFor(scope, activeProjectId) {
  return scope === 'project' ? activeProjectId || '' : ''
}

export function filterBoardTodos(todos, boardProjectId) {
  return boardProjectId ? todos.filter(t => t.projectId === boardProjectId) : todos
}

/** Manual lane fold state: `{ [laneId]: true (folded by hand) | false (reopened by hand) }`. */
export function readLaneFolds(laneIds, s) {
  const raw = readJson(BOARD_LANES_STORAGE_KEY, s)
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  for (const id of laneIds) {
    if (raw[id] === true || raw[id] === false) out[id] = raw[id]
  }
  return out
}

export function writeLaneFolds(folds, s) {
  const safe = {}
  for (const [id, v] of Object.entries(folds || {})) {
    if (v === true || v === false) safe[id] = v
  }
  writeRaw(BOARD_LANES_STORAGE_KEY, JSON.stringify(safe), s)
  return safe
}

export function boardWidthForLanes(open, rails = 0) {
  const lanes = open + rails
  return open * LANE_MIN_WIDTH + rails * LANE_RAIL_WIDTH + Math.max(0, lanes - 1) * BOARD_GAP + BOARD_PADDING_X
}

/**
 * Decide which lanes are open and which are folded rails.
 * - Phone: every lane open (lanes stack vertically there).
 * - A lane folded or reopened by hand keeps that state.
 * - Otherwise, when the measured board is too narrow for its open lanes, empty lanes fold automatically
 *   (a lane holding cards never folds on its own). `prevModes` adds hysteresis so dragging the divider
 *   across the threshold does not make lanes flicker.
 */
export function resolveLaneModes({ laneIds, counts = {}, userFolds = {}, boardWidth = 0, phone = false, prevModes = null }) {
  const modes = {}
  if (phone) {
    for (const id of laneIds) modes[id] = 'open'
    return modes
  }
  let open = 0
  let rails = 0
  for (const id of laneIds) {
    if (userFolds[id] === true) { modes[id] = 'rail'; rails++ } else { modes[id] = 'open'; open++ }
  }
  const width = Number(boardWidth) || 0
  const hasCards = laneIds.some(id => Number(counts[id] || 0) > 0)
  const foldable = id => modes[id] === 'open' && userFolds[id] !== false && Number(counts[id] || 0) === 0
  const wasAutoFolded = Boolean(prevModes) && laneIds.some(id => foldable(id) && prevModes[id] === 'rail')
  const needed = boardWidthForLanes(open, rails) + (wasAutoFolded ? LANE_HYSTERESIS : 0)
  if (width <= 0 || !hasCards || needed <= width) return modes
  for (const id of laneIds) {
    if (foldable(id)) modes[id] = 'rail'
  }
  return modes
}

export function laneGridTemplate(laneIds, modes) {
  return laneIds.map(id => (modes[id] === 'rail' ? `${LANE_RAIL_WIDTH}px` : `minmax(${LANE_MIN_WIDTH}px, 1fr)`)).join(' ')
}

export function readDoneWindow(s) {
  try {
    const v = store(s)?.getItem(BOARD_DONE_WINDOW_STORAGE_KEY)
    return v === 'all' ? 'all' : '7d'
  } catch {
    return '7d'
  }
}

export function writeDoneWindow(mode, s) {
  const safe = mode === 'all' ? 'all' : '7d'
  writeRaw(BOARD_DONE_WINDOW_STORAGE_KEY, safe, s)
  return safe
}

export function doneCardTimestamp(card) {
  if (!card) return 0
  const u = Number(card.updatedAt)
  if (Number.isFinite(u) && u > 0) return u
  const c = Number(card.createdAt)
  return Number.isFinite(c) && c > 0 ? c : 0
}

/**
 * #147 When a done card was completed. The kernel stamps `laneEnteredAt` only when a card changes lane
 * (db.mjs updateTodo), so later writes to a done card (archive, tags, timeline, spec edits) move `updatedAt` but
 * not this; done -> closed stays in the same lane and keeps it too. Stubs without it fall back to doneCardTimestamp.
 */
export function doneCompletedAt(card) {
  if (!card) return 0
  const lane = Number(card.laneEnteredAt)
  if (Number.isFinite(lane) && lane > 0) return lane
  return doneCardTimestamp(card)
}

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/**
 * #147 Bottom-right 「已完成 N 分钟 / 小时 / 天」 on done cards (phase === 'done' only, closed cards are not completed).
 * Under 1 minute = just now, under 1 hour = whole minutes, under 24 hours = whole hours, otherwise whole days
 * (all floored). A completion stamp ahead of `now` (clock skew, fresh card before the next tick) counts as just now.
 */
export function formatDoneAge(card, now = Date.now()) {
  if (!card || card.phase !== 'done') return null
  const at = doneCompletedAt(card)
  if (!at) return null
  const ref = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const ms = Math.max(0, ref - at)
  let unit = 'justNow'
  let n = 0
  let label
  if (ms < MINUTE_MS) {
    label = translate('board.doneJustNow')
  } else if (ms < HOUR_MS) {
    unit = 'minutes'
    n = Math.floor(ms / MINUTE_MS)
    label = translate('board.doneMinutes', { n })
  } else if (ms < DAY_MS) {
    unit = 'hours'
    n = Math.floor(ms / HOUR_MS)
    label = translate('board.doneHours', { n })
  } else {
    unit = 'days'
    n = Math.floor(ms / DAY_MS)
    label = translate('board.doneDays', { n })
  }
  return { unit, n, completedAt: at, label, title: translate('board.doneAt', { time: formatShanghaiTime(at) }) }
}

/** Split done cards into the 7-day window and the older rest. `mode === 'all'` shows everything. */
export function doneLaneWindow(cards = [], now = Date.now(), mode = '7d') {
  const list = Array.isArray(cards) ? cards : []
  const cutoff = now - DONE_WINDOW_MS
  const recent = []
  const older = []
  for (const card of list) {
    if (doneCardTimestamp(card) >= cutoff) recent.push(card)
    else older.push(card)
  }
  return { shown: mode === 'all' ? [...list] : recent, recent, older, hiddenCount: mode === 'all' ? 0 : older.length }
}

export const DEFAULT_BOARD_FILTERS = Object.freeze({ search: '', stage: 'all', kind: 'all', agentId: 'all' })

export const STAGE_FILTER_OPTIONS = Object.freeze([
  { value: 'all', get label() { return translate('board.allStages') } },
  ...Object.entries(PHASE_META).map(([value, meta]) => ({ value, get label() { return meta.label } })),
])

export function kindFilterOptions(todos = []) {
  const present = new Set(todos.map(t => t.kind || 'code'))
  const opts = [{ value: 'all', label: translate('board.allTypes') }]
  for (const [value, meta] of Object.entries(TODO_KIND_META)) {
    if (present.has(value)) opts.push({ value, label: meta.label })
  }
  for (const k of present) {
    if (!TODO_KIND_META[k]) opts.push({ value: k, label: k })
  }
  return opts
}

export function agentFilterOptions(todos = [], agents = []) {
  const used = new Set(todos.map(t => t.agentId).filter(Boolean))
  const opts = [{ value: 'all', label: translate('board.allAgents') }]
  for (const a of agents) {
    if (used.has(a.id)) opts.push({ value: a.id, label: a.name || translate('common.unnamedAgent') })
  }
  if (todos.some(t => !t.agentId)) opts.push({ value: 'none', label: translate('board.unassigned') })
  return opts
}

export function normalizeQuery(q) {
  return String(q || '').trim().toLowerCase().replace(/\s+/g, ' ')
}

/**
 * Keyword match; every space-separated term must hit. `#41` matches card number 41 exactly (never #410).
 * A bare number such as `41` matches card 41 exactly, or a title / assignee that contains it.
 * Other terms are substring matches on title and assignee name.
 */
export function todoMatchesQuery(todo, query, agentName = '') {
  const q = normalizeQuery(query)
  if (!q) return true
  const text = `${todo.title || ''} ${agentName || ''}`.toLowerCase()
  const num = todo.number === null || todo.number === undefined || todo.number === '' ? null : Number(todo.number)
  return q.split(' ').every(term => {
    const m = /^(#?)(\d+)$/.exec(term)
    if (!m) return text.includes(term)
    const hitNumber = num !== null && num === Number(m[2])
    return m[1] ? hitNumber : hitNumber || text.includes(term)
  })
}

/** Empty-lane text. When a filter is on and the done lane hides older matches behind its 7-day window, say so. */
export function laneEmptyText(laneId, { filtered = false, olderCount = 0 } = {}) {
  if (filtered) {
    if (laneId === 'done' && olderCount > 0) return translate('board.noMatchesIn7DaysOlder', { olderCount }) // nbsp: keep the count with 张 when it wraps
    return translate('board.noMatchingTasks')
  }
  if (laneId === 'todo') return translate('board.noTasksWaiting')
  if (laneId === 'active') return translate('board.noTasksRunning')
  if (laneId === 'review') return translate('board.nothingNeedsAttention')
  return olderCount > 0 ? translate('board.noTasksCompletedIn7Days') : translate('board.noCompletedTasksYet')
}

export function applyBoardFilters(todos = [], filters = DEFAULT_BOARD_FILTERS, agents = []) {
  const f = { ...DEFAULT_BOARD_FILTERS, ...(filters || {}) }
  const nameOf = id => agents.find(a => a.id === id)?.name || ''
  return todos.filter(t => {
    if (f.stage !== 'all' && t.phase !== f.stage) return false
    if (f.kind !== 'all' && (t.kind || 'code') !== f.kind) return false
    if (f.agentId === 'none' && t.agentId) return false
    if (f.agentId !== 'all' && f.agentId !== 'none' && t.agentId !== f.agentId) return false
    return todoMatchesQuery(t, f.search, nameOf(t.agentId))
  })
}

/** Readable chips for the active filters (empty when nothing is filtered). */
export function activeFilterChips(filters = DEFAULT_BOARD_FILTERS, { todos = [], agents = [] } = {}) {
  const f = { ...DEFAULT_BOARD_FILTERS, ...(filters || {}) }
  const chips = []
  if (normalizeQuery(f.search)) chips.push({ key: 'search', label: translate('board.search', { value: f.search.trim().slice(0, 12) }) })
  if (f.stage !== 'all') chips.push({ key: 'stage', label: translate('board.filter.stage', { label: PHASE_META[f.stage]?.label || f.stage }) })
  if (f.kind !== 'all') chips.push({ key: 'kind', label: translate('board.filter.type', { label: kindFilterOptions(todos).find(o => o.value === f.kind)?.label || f.kind }) })
  if (f.agentId !== 'all') {
    const label = f.agentId === 'none' ? translate('board.unassigned') : (agents.find(a => a.id === f.agentId)?.name || translate('board.selectedAgent'))
    chips.push({ key: 'agentId', label: translate('board.agent', { label }) })
  }
  return chips
}

/** Short readable model name for a card footer: route prefixes stripped, long date/build suffixes trimmed. */
export function formatCardModelName(rawModel) {
  let name = formatModelDisplayName(rawModel)
  if (!name) return ''
  name = name.replace(/[-_](?:20\d{6}|\d{8}|\d{4}-\d{2}-\d{2})$/, '')
  return name.length > 24 ? `${name.slice(0, 23)}…` : name
}

/** Board progress: done cards over all cards of the project (closed cards count as finished). */
export function boardProgress(todos = []) {
  const total = todos.length
  const done = todos.filter(t => t.phase === 'done' || t.phase === 'closed').length
  return { done, total, percent: total > 0 ? Math.round((done / total) * 100) : 0 }
}

export function readSplitChatWidth(s) {
  try {
    const n = Number(store(s)?.getItem(WORKBENCH_SPLIT_STORAGE_KEY))
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null
  } catch {
    return null
  }
}

export function writeSplitChatWidth(width, s) {
  if (width === null || width === undefined) {
    try { store(s)?.removeItem(WORKBENCH_SPLIT_STORAGE_KEY) } catch {}
    return null
  }
  const n = Math.round(Number(width) || 0)
  writeRaw(WORKBENCH_SPLIT_STORAGE_KEY, String(n), s)
  return n
}

/** How narrow and how wide the chat can be in a workbench of this width. 0 has not been measured yet. */
export function splitChatBounds(containerWidth = 0) {
  const total = Number(containerWidth) || 0
  const max = total > 0 ? Math.max(SPLIT_CHAT_MIN, Math.floor(total) - BOARD_WIDTH_MIN - SPLIT_HANDLE_WIDTH) : Infinity
  return { min: SPLIT_CHAT_MIN, max }
}

/** Clamp a dragged chat width so both the chat (≥360px) and the board (≥280px) stay usable. */
export function clampSplitChatWidth(width, containerWidth = 0) {
  const { min, max } = splitChatBounds(containerWidth)
  const n = Number(width)
  if (!Number.isFinite(n)) return min
  return Math.round(Math.max(min, Math.min(max, n)))
}

export function boardHeadNarrow(prevNarrow, width, threshold = BOARD_HEAD_NARROW_WIDTH) {
  const w = Number(width) || 0
  if (w <= 0) return false
  return w < threshold + (prevNarrow ? BOARD_HEAD_HYSTERESIS : 0)
}

export function boardHeadCompact(prevCompact, width) {
  return boardHeadNarrow(prevCompact, width, BOARD_HEAD_COMPACT_WIDTH)
}

/** ⌘⇧↵ / Ctrl+Shift+Enter toggles the full-width board (same shortcut as the legacy plugin). */
export function matchesBoardExpandKey(e) {
  return Boolean(e && (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter'))
}

/**
 * Strict FIFO pipe ordering for active workflow lanes (`todo` / `active` / `review`):
 * earliest lane entry first (`laneEnteredAt ASC` -> `createdAt ASC` -> `number ASC`).
 * Cards never jump around on heartbeats/tool updates; leaving and re-entering a lane appends to the back.
 * Done lane keeps newest completions first (`laneEnteredAt DESC` -> `updatedAt DESC` -> `number DESC`).
 */
export function sortLaneCards(cards = [], laneId = 'todo') {
  const list = Array.isArray(cards) ? [...cards] : []
  if (laneId === 'done') {
    return list.sort((a, b) => {
      const ta = Number(a?.laneEnteredAt || a?.updatedAt || a?.createdAt || 0)
      const tb = Number(b?.laneEnteredAt || b?.updatedAt || b?.createdAt || 0)
      if (tb !== ta) return tb - ta
      const ua = Number(a?.updatedAt || 0)
      const ub = Number(b?.updatedAt || 0)
      if (ub !== ua) return ub - ua
      return Number(b?.number || 0) - Number(a?.number || 0)
    })
  }
  return list.sort((a, b) => {
    const ta = Number(a?.laneEnteredAt || a?.createdAt || 0)
    const tb = Number(b?.laneEnteredAt || b?.createdAt || 0)
    if (ta !== tb) return ta - tb
    const ca = Number(a?.createdAt || 0)
    const cb = Number(b?.createdAt || 0)
    if (ca !== cb) return ca - cb
    const na = Number(a?.number || 0)
    const nb = Number(b?.number || 0)
    if (na !== nb) return na - nb
    return String(a?.id || '').localeCompare(String(b?.id || ''))
  })
}

/** #235 Maximum character count for the concise progress summary shown on the outside of a Kanban card. */
export const CARD_PROGRESS_SUMMARY_MAX_CHARS = 10

/**
 * #235 Truncate worker-reported progress into a concise summary for the outside of a Kanban card.
 * Counts by Unicode code points (Chinese characters count as 1 each; never splits surrogate pairs).
 * Keeps strings within `maxChars` verbatim; truncates longer strings to <= `maxChars` with a trailing `…`.
 */
export function formatCardProgressSummary(text, maxChars = CARD_PROGRESS_SUMMARY_MAX_CHARS) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const limit = Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : CARD_PROGRESS_SUMMARY_MAX_CHARS
  if (limit <= 0) return ''
  const chars = Array.from(clean)
  if (chars.length <= limit) return clean
  if (limit === 1) return '…'
  const head = chars.slice(0, limit - 1).join('').trimEnd()
  return head ? `${head}…` : '…'
}

function formatCompactMmSs(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000))
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  const pad = n => String(n).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`
}

/**
 * Concise 1-line live execution telemetry for running Kanban cards (zero extra RPCs).
 * Consumes `card.liveActivity` pushed over `core.todo.activity` SSE + local 1s timer.
 */
export function formatCardLiveActivity(card, nowMs = Date.now()) {
  if (!card || !['building', 'reviewing', 'merging'].includes(card.phase)) return null
  const act = card.liveActivity && typeof card.liveActivity === 'object' ? card.liveActivity : null
  const startedAt = Number(act?.startedAt || card.laneEnteredAt || card.updatedAt || 0)
  const elapsedMs = startedAt > 0 ? Math.max(0, nowMs - startedAt) : 0
  const elapsedText = startedAt > 0 ? formatCompactMmSs(elapsedMs) : ''
  const toolCount = Math.max(0, Number(act?.toolCalls ?? act?.toolCount ?? 0))
  const currentTool = String(act?.activeTool ?? act?.currentTool ?? '').trim()
  const lastTool = String(act?.lastTool || '').trim()
  const toolTarget = String(act?.currentCommand ?? act?.toolTarget ?? '').trim()
  const stage = String(act?.stage ?? act?.status ?? '').trim()
  const isThinking = Boolean(act?.thinking || stage === 'thinking')
  // #466 Counted while the gate runs, from the results of the test files that are done. Projects whose tests do not
  // report them keep the command as the label. On a four-lane board a card has some 70px for it, so the count comes first.
  const gatePassed = safeNonNegativeCount(act?.gatePassed)
  const gateFailed = safeNonNegativeCount(act?.gateFailed)
  const gateDone = safeNonNegativeCount(act?.gateDoneFiles)
  const gateTotal = safeNonNegativeCount(act?.gateTotalFiles)
  const gateCounted = stage === 'gate' && card.phase !== 'reviewing' && (gateTotal > 0 || gatePassed > 0)

  let icon = 'wait'
  let label = ''
  if (gateCounted) {
    icon = 'tool'
    const count = { passed: gatePassed, files: gateTotal > 0 ? `${gateDone}/${gateTotal}` : gateDone }
    label = card.phase === 'merging' ? translate('board.gateLiveMerge', count) : translate('board.gateLive', count)
  } else if (card.phase === 'merging' || stage === 'merging') {
    icon = 'tool'
    label = translate('board.merging')
  } else if (stage === 'gate') {
    icon = 'tool'
    label = toolTarget ? translate('board.tests', { toolTarget }) : translate('board.testing')
  } else if (currentTool) {
    icon = 'tool'
    label = toolTarget ? `${currentTool} · ${toolTarget}` : currentTool
  } else if (isThinking) {
    icon = 'thinking'
    label = translate('board.thinking')
  } else if (lastTool) {
    icon = 'tool'
    label = translate('board.last', { lastTool })
  } else if (card.phase === 'reviewing' || stage === 'reviewing') {
    icon = 'thinking'
    label = translate('board.reviewing')
  } else {
    icon = 'wait'
    label = translate('board.waiting')
  }

  const gateDetails = gateCounted
    ? [gateFailed > 0 ? translate('board.gateFailed', { failed: gateFailed }) : '', toolTarget ? translate('board.tests', { toolTarget }) : '']
    : []

  return {
    icon,
    label,
    toolCount,
    toolCountText: toolCount > 0 ? translate('board.calls', { toolCount }) : '',
    elapsedText,
    title: [label, ...gateDetails, toolCount > 0 ? translate('board.toolCalls', { toolCount }) : '', elapsedText ? translate('board.elapsed', { elapsedText }) : ''].filter(Boolean).join(' · '),
  }
}

export const RING_LANE_ORDER = Object.freeze(['active', 'review', 'todo'])

export const LANE_PHASE_MAP = Object.freeze({
  todo: ['todo', 'queued', 'confirm'],
  active: ['building', 'reviewing', 'merging'],
  review: ['review', 'failed'],
  done: ['done', 'closed'],
})

/**
 * Count cards across the four kanban lanes, honouring server-side paginated done totals when unfiltered.
 */
export function boardLaneCounts({ todos = [], progress = null, filtered = false } = {}) {
  const list = Array.isArray(todos) ? todos : []
  const todo = list.filter(t => LANE_PHASE_MAP.todo.includes(t.phase)).length
  const active = list.filter(t => LANE_PHASE_MAP.active.includes(t.phase)).length
  const review = list.filter(t => LANE_PHASE_MAP.review.includes(t.phase)).length
  const localDone = list.filter(t => LANE_PHASE_MAP.done.includes(t.phase)).length
  const done = !filtered && progress && Number.isFinite(Number(progress.done))
    ? Math.max(localDone, Number(progress.done))
    : localDone
  const computedTotal = todo + active + review + done
  const total = !filtered && progress && Number.isFinite(Number(progress.total))
    ? Math.max(computedTotal, Number(progress.total))
    : computedTotal
  return { todo, active, review, done, total }
}

function safeNonNegativeCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * Allocate integer percentages summing to 100 across non-zero raw percentages via the
 * largest-remainder (Hamilton) method, breaking equal-remainder ties by RING_LANE_ORDER.
 */
function allocateRoundedPercents(rawPcts) {
  const totalRaw = rawPcts.reduce((acc, v) => acc + v, 0)
  if (totalRaw <= 0) return rawPcts.map(() => 0)
  const floors = rawPcts.map(v => Math.floor(v))
  let leftover = 100 - floors.reduce((acc, v) => acc + v, 0)
  const order = rawPcts
    .map((raw, index) => ({ index, raw, rem: raw - floors[index] }))
    .filter(item => item.raw > 0)
    .sort((a, b) => (Math.abs(b.rem - a.rem) > 1e-12 ? b.rem - a.rem : a.index - b.index))
  for (let i = 0; i < order.length && leftover > 0; i += 1) {
    floors[order[i].index] += 1
    leftover -= 1
  }
  return floors
}

/**
 * Compute proportional SVG arc segments (pathLength=100) for ProgressRing across the three
 * unfinished lanes (`active` / `review` / `todo`). Completed/closed cards (`done`) are excluded
 * from both the ring denominator and segments so unfinished proportions remain readable.
 * Keeps backward compatibility when only `{ done, total }` are provided.
 */
export function computeProgressRingSegments({ counts = null, done = 0, total = 0 } = {}) {
  const raw = counts
    ? {
        todo: safeNonNegativeCount(counts.todo),
        active: safeNonNegativeCount(counts.active),
        review: safeNonNegativeCount(counts.review),
        done: safeNonNegativeCount(counts.done),
      }
    : {
        todo: Math.max(0, safeNonNegativeCount(total) - safeNonNegativeCount(done)),
        active: 0,
        review: 0,
        done: safeNonNegativeCount(done),
      }
  const denom = raw.active + raw.review + raw.todo
  const nonZero = RING_LANE_ORDER.filter(id => raw[id] > 0).length
  const rawPcts = RING_LANE_ORDER.map(id => (denom > 0 ? (raw[id] / denom) * 100 : 0))
  const pcts = allocateRoundedPercents(rawPcts)
  let cursor = 0
  const segments = RING_LANE_ORDER.map((id, index) => {
    const count = raw[id]
    const rawPct = rawPcts[index]
    const pct = pcts[index]
    const gap = nonZero > 1 && rawPct > 0 ? Math.min(2.4, rawPct * 0.28) : 0
    const length = rawPct > 0 ? Math.max(1.2, rawPct - gap) : 0
    const start = cursor
    cursor += rawPct
    return { id, count, pct, rawPct, start, length }
  })
  const state = denom > 0 ? 'active' : (raw.done > 0 ? 'all-done' : 'empty')
  return { total: denom, done: raw.done, state, counts: raw, segments }
}
