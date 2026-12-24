// @tier unit
// #41 Board lanes fold into 44px rails, done lane 7-day window, chat/board split, board search & filters,
// card de-noise, and the four-tab settings page. Pure helpers are imported directly; the JSX wiring is
// checked by source assertions (geometry is verified by evidence/k41-board-settings/render-probe.py).
import { zhSource } from './helpers/zh-source.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  BOARD_LANES_STORAGE_KEY,
  DONE_WINDOW_MS,
  LANE_RAIL_WIDTH,
  SPLIT_CHAT_MIN,
  WORKBENCH_SPLIT_STORAGE_KEY,
  activeFilterChips,
  applyBoardFilters,
  boardHeadCompact,
  boardHeadNarrow,
  boardProgress,
  clampSplitChatWidth,
  doneLaneWindow,
  formatCardModelName,
  laneGridTemplate,
  matchesBoardExpandKey,
  readDoneWindow,
  readLaneFolds,
  readSplitChatWidth,
  resolveLaneModes,
  writeDoneWindow,
  writeLaneFolds,
  writeSplitChatWidth,
} from '../frontend/src/lib/board-view.js'
import {
  SETTINGS_TABS,
  buildSettingsPatch,
  diffDraftKeys,
  draftsFromSettings,
  normalizeSettingsTab,
  projectDeleteGuard,
  projectDeletedNotice,
} from '../frontend/src/lib/settings-view.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => zhSource(readFileSync(path.join(root, rel), 'utf8'))

function memStore() {
  const m = new Map()
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }
}

const LANES = ['todo', 'active', 'review', 'done']

test('lane folds persist per lane and resolve to 44px rails', () => {
  const s = memStore()
  assert.deepEqual(readLaneFolds(LANES, s), {})
  writeLaneFolds({ done: true, todo: false, bogus: 'x' }, s)
  assert.deepEqual(JSON.parse(s.getItem(BOARD_LANES_STORAGE_KEY)), { done: true, todo: false })
  const folds = readLaneFolds(LANES, s)
  const modes = resolveLaneModes({ laneIds: LANES, counts: { todo: 1 }, userFolds: folds, boardWidth: 2000 })
  assert.equal(modes.done, 'rail')
  assert.equal(modes.todo, 'open')
  assert.equal(LANE_RAIL_WIDTH, 44)
  assert.match(laneGridTemplate(LANES, modes), /^minmax\(180px, 1fr\) minmax\(180px, 1fr\) minmax\(180px, 1fr\) 44px$/)
})

test('empty lanes auto-fold only when the board is too narrow, with hysteresis; cards and manual reopen never fold', () => {
  const counts = { todo: 2, active: 0, review: 0, done: 3 }
  const wide = resolveLaneModes({ laneIds: LANES, counts, boardWidth: 900 })
  assert.deepEqual(Object.values(wide), ['open', 'open', 'open', 'open'])
  const narrow = resolveLaneModes({ laneIds: LANES, counts, boardWidth: 500 })
  assert.deepEqual(narrow, { todo: 'open', active: 'rail', review: 'rail', done: 'open' })
  // Just above the plain threshold (774px) a previously auto-folded board stays folded until +24px.
  const stay = resolveLaneModes({ laneIds: LANES, counts, boardWidth: 780, prevModes: narrow })
  assert.equal(stay.active, 'rail')
  const reopen = resolveLaneModes({ laneIds: LANES, counts, boardWidth: 800, prevModes: narrow })
  assert.equal(reopen.active, 'open')
  const manual = resolveLaneModes({ laneIds: LANES, counts, userFolds: { active: false }, boardWidth: 500 })
  assert.equal(manual.active, 'open')
  const phone = resolveLaneModes({ laneIds: LANES, counts, userFolds: { done: true }, boardWidth: 300, phone: true })
  assert.deepEqual(Object.values(phone), ['open', 'open', 'open', 'open'])
  const empty = resolveLaneModes({ laneIds: LANES, counts: {}, boardWidth: 300 })
  assert.deepEqual(Object.values(empty), ['open', 'open', 'open', 'open'])
})

test('done lane shows the last 7 days by updatedAt and can switch to all; the choice persists', () => {
  const now = 1_800_000_000_000
  const cards = [
    { id: 'a', updatedAt: now - 1000 },
    { id: 'b', updatedAt: now - DONE_WINDOW_MS - 1 },
    { id: 'c', updatedAt: 0, createdAt: now - 3600_000 },
  ]
  const win = doneLaneWindow(cards, now, '7d')
  assert.deepEqual(win.shown.map(c => c.id), ['a', 'c'])
  assert.equal(win.hiddenCount, 1)
  assert.equal(doneLaneWindow(cards, now, 'all').shown.length, 3)
  const s = memStore()
  assert.equal(readDoneWindow(s), '7d')
  writeDoneWindow('all', s)
  assert.equal(readDoneWindow(s), 'all')
})

test('board filters combine keyword, stage, kind and agent; chips are readable', () => {
  const agents = [{ id: 'ag1', name: '主程' }, { id: 'ag2', name: '审查官' }]
  const todos = [
    { id: '1', number: 41, title: '看板列折叠', phase: 'building', kind: 'code', agentId: 'ag1' },
    { id: '2', number: 42, title: '设置页分 Tab', phase: 'review', kind: 'feature', agentId: 'ag2' },
    { id: '3', number: 7, title: '部署上线', phase: 'todo', kind: 'deploy', agentId: '' },
  ]
  assert.deepEqual(applyBoardFilters(todos, { search: '#41' }, agents).map(t => t.id), ['1'])
  assert.deepEqual(applyBoardFilters(todos, { search: '审查官' }, agents).map(t => t.id), ['2'])
  assert.deepEqual(applyBoardFilters(todos, { stage: 'todo' }, agents).map(t => t.id), ['3'])
  assert.deepEqual(applyBoardFilters(todos, { kind: 'feature' }, agents).map(t => t.id), ['2'])
  assert.deepEqual(applyBoardFilters(todos, { agentId: 'none' }, agents).map(t => t.id), ['3'])
  assert.deepEqual(applyBoardFilters(todos, { agentId: 'ag1', search: '折叠' }, agents).map(t => t.id), ['1'])
  const chips = activeFilterChips({ search: '折叠', stage: 'building', kind: 'all', agentId: 'ag1' }, { todos, agents })
  assert.deepEqual(chips.map(c => c.label), ['关键词“折叠”', '阶段：构建中', 'Agent：主程'])
  assert.equal(activeFilterChips({}, { todos, agents }).length, 0)
})

test('split width clamps chat >= 360 and board >= 420, persists and resets', () => {
  assert.equal(clampSplitChatWidth(200, 1200), SPLIT_CHAT_MIN)
  assert.equal(clampSplitChatWidth(1000, 1000), 1000 - 420 - 6)
  assert.equal(clampSplitChatWidth(2000, 3000), 720)
  assert.equal(clampSplitChatWidth(500, 1200), 500)
  assert.equal(clampSplitChatWidth(500, 700), 360)
  const s = memStore()
  assert.equal(readSplitChatWidth(s), null)
  writeSplitChatWidth(512.4, s)
  assert.equal(s.getItem(WORKBENCH_SPLIT_STORAGE_KEY), '512')
  assert.equal(readSplitChatWidth(s), 512)
  writeSplitChatWidth(null, s)
  assert.equal(readSplitChatWidth(s), null)
})

test('⌘⇧↵ toggles the full board; head narrow form has hysteresis; progress counts done + closed', () => {
  assert.equal(matchesBoardExpandKey({ metaKey: true, shiftKey: true, key: 'Enter' }), true)
  assert.equal(matchesBoardExpandKey({ ctrlKey: true, shiftKey: true, key: 'Enter' }), true)
  assert.equal(matchesBoardExpandKey({ metaKey: true, key: 'Enter' }), false)
  assert.equal(matchesBoardExpandKey({ shiftKey: true, key: 'Enter' }), false)
  assert.equal(matchesBoardExpandKey({ metaKey: true, shiftKey: true, altKey: true, key: 'Enter' }), false)
  assert.equal(boardHeadNarrow(false, 610), false)
  assert.equal(boardHeadNarrow(true, 610), true)
  assert.equal(boardHeadNarrow(false, 580), true)
  assert.equal(boardHeadNarrow(false, 0), false)
  assert.equal(boardHeadCompact(false, 830), false)
  assert.equal(boardHeadCompact(true, 830), true)
  assert.equal(boardHeadCompact(false, 760), true)
  assert.deepEqual(boardProgress([{ phase: 'done' }, { phase: 'closed' }, { phase: 'building' }, { phase: 'todo' }]), { done: 2, total: 4, percent: 50 })
})

test('card model name drops route prefixes and date suffixes', () => {
  assert.equal(formatCardModelName('agy-cli/gemini-4-nebula-pro'), 'gemini-4-nebula-pro')
  assert.equal(formatCardModelName('custom:demo-gw:factory/claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5')
  assert.equal(formatCardModelName('qwen2.5:14b'), 'qwen2.5:14b')
  assert.equal(formatCardModelName(''), '')
  assert.ok(formatCardModelName('a'.repeat(40)).length <= 24)
})

test('board JSX: fold rails, window toggle, split handle, expand shortcut, filters; no 窗口/gate noise', () => {
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  const board = read('frontend/src/components/KanbanBoard.jsx')
  const css = read('frontend/src/styles/app.css')
  assert.match(board, /data-testid=\{`lane-fold-\$\{col\.id\}`\}/)
  assert.match(board, /data-testid=\{`lane-rail-\$\{col\.id\}`\}/)
  assert.match(board, /data-testid="lane-done-window-toggle"/)
  assert.match(board, /近7天/)
  assert.match(board, /data-testid="input-board-search"/)
  assert.match(board, /select-filter-stage/)
  assert.match(board, /select-filter-kind/)
  assert.match(board, /select-filter-agent/)
  assert.doesNotMatch(board, /窗口 \$\{/, 'cards must not render the 窗口 X noise badge')
  assert.doesNotMatch(board, /gate:\{/, 'cards must not render raw gate:N')
  assert.doesNotMatch(wb, /窗口 \$\{cardContext/)
  assert.match(wb, /data-testid="workbench-split-handle"/)
  assert.match(wb, /data-testid="btn-board-expand"/)
  assert.match(wb, /⌘⇧↵/)
  assert.match(wb, /matchesBoardExpandKey\(e\)/)
  assert.match(wb, /<ProgressRing\b/)
  assert.match(css, /\.ic-workbench\.is-split \{\s*grid-template-columns: clamp\(360px, var\(--ic-chat-w/)
  assert.match(css, /\.ic-kanban-rail \{[^}]*width: 44px/)
  assert.match(css, /\.ic-todo-card-head \{[^}]*flex-wrap: nowrap/)
  assert.doesNotMatch(css, /repeat\(2, minmax\(210px, 1fr\)\)/, 'the 2x2 kanban breakpoint is gone')
  // Narrow screens drop the drag handle and split columns.
  const mobile = css.slice(css.lastIndexOf('@media (max-width: 860px)', css.indexOf('.ic-split-handle {\n    display: none;')))
  assert.match(mobile, /\.ic-workbench\.is-split \{\s*grid-template-columns: 1fr;/)
})

test('settings: primary tabs, deep-link aliases, drafts only patch changed fields', () => {
  assert.deepEqual(SETTINGS_TABS.map(t => t.label), ['常规', '智能体与引擎', '项目', '记忆', '通知', '安全与数据'])
  assert.equal(normalizeSettingsTab('chief'), 'agents')
  assert.equal(normalizeSettingsTab('diagnostics'), 'diagnostics')
  assert.equal(normalizeSettingsTab('runtime'), 'diagnostics')
  assert.equal(normalizeSettingsTab('projects'), 'projects')
  assert.equal(normalizeSettingsTab('nope'), 'general')
  const base = draftsFromSettings({ retentionDays: 30, buildStallWarnMs: 600000, buildStallHealMs: 1800000, buildStallCooldownMs: 300000 })
  assert.equal(diffDraftKeys(base, base).length, 0)
  const drafts = { ...base, retentionDays: '45', buildStallHealMin: '3' }
  const keys = diffDraftKeys(drafts, base)
  assert.deepEqual(keys, ['buildStallHealMin', 'retentionDays'])
  const patch = buildSettingsPatch(drafts, keys)
  assert.equal(patch.retentionDays, 45)
  assert.equal(patch.buildStallWarnMs, 600000)
  assert.ok(patch.buildStallHealMs > patch.buildStallWarnMs, 'heal threshold stays above warn')
  assert.equal(patch.charter, undefined, 'unchanged fields are not sent')
})

test('settings JSX keeps every capability with readable labels and no raw variable names', () => {
  const sv = read('frontend/src/components/SettingsView.jsx')
  for (const key of ['defaultCloneRoot', 'memoryEnabled', 'confirmUnreviewedMerge', 'buildStallWatchdog', 'buildStallWarnMin', 'buildStallHealMin', 'buildStallCooldownMin', 'contextWarnPercent', 'retentionDays', 'chiefAgentId', 'defaultHarness', 'maxConcurrentBuilds', 'charter']) {
    assert.ok(sv.includes(key), `capability ${key} still wired`)
  }
  assert.match(sv, /run-retention-cleanup/)
  // #78: diagnostics stay embedded; the full quota view moved to its own page (QuotaView), settings keeps a summary.
  assert.match(sv, /<DiagnosticsView\b/)
  assert.match(sv, /<QuotaSummaryRow\b/)
  assert.match(sv, /onChangeTheme\?\.\(id, e\)/)
  assert.match(sv, /'update-project'/)
  assert.match(sv, /'delete-project'/)
  assert.match(sv, /onAddProject/)
  assert.match(sv, /onEditProject/)
  assert.match(sv, /onNavigate\?\.\('agents'\)/)
  assert.match(sv, /role="switch"/)
  assert.match(sv, /className="ic-num-unit"/)
  assert.doesNotMatch(sv, /type="checkbox"/, 'switches replace raw checkboxes')
  assert.doesNotMatch(sv, /ic-card tone-accent/, 'no card-in-card nesting')
  // Visible text never exposes internal variable names: strip attributes/expressions and check text nodes.
  const textNodes = [...sv.matchAll(/>([^<>{}]+)</g)].map(m => m[1]).join(' ')
  const visibleLiterals = [...sv.matchAll(/(?:title|desc|label|placeholder)=["']([^"']+)["']/g)].map(m => m[1]).join(' ')
  for (const raw of ['retentionDays', 'confirmUnreviewedMerge', 'defaultCloneRoot', 'memoryEnabled', 'buildStallWatchdog', 'contextWarnPercent', '未知']) {
    assert.ok(!textNodes.includes(raw) && !visibleLiterals.includes(raw), `UI text must not expose ${raw}`)
  }
  const css = read('frontend/src/styles/app.css')
  assert.match(css, /\.ic-num-input \{[^}]*width: 64px/)
})

test('project removal is always available and the confirm text states the real impact (#43 cascade)', () => {
  // Exact counts from the kernel's dry-run preview end up in the confirm message.
  const full = projectDeleteGuard('Alpha', { cascade: { todos: 3, topics: 2, documents: 4 }, running: 1, queued: 2 })
  assert.equal(full.blocked, false)
  assert.equal(full.confirmTitle, '移除项目「Alpha」？')
  assert.equal(full.confirmMessage, '将移除项目「Alpha」及其 3 张任务卡、2 个话题与 4 篇文档；正在运行的 1 个构建会被停止；排队中的 2 张卡会移出队列；磁盘上的仓库不会删除。')
  // Nothing running: no stop clause, still removable (the old guard disabled the button here).
  const idle = projectDeleteGuard('Beta', { cascade: { todos: 1, topics: 0, documents: 0 }, running: 0, queued: 0 })
  assert.equal(idle.blocked, false)
  assert.equal(idle.confirmMessage, '将移除项目「Beta」及其 1 张任务卡、0 个话题与 0 篇文档；磁盘上的仓库不会删除。')
  // Missing counts are left out, never guessed.
  const unknown = projectDeleteGuard('Gamma', null)
  assert.equal(unknown.blocked, false)
  assert.doesNotMatch(unknown.confirmMessage, /\d/)
  assert.match(unknown.confirmMessage, /磁盘上的仓库不会删除/)
  // Toast after deletion: removed cards + stopped builds (queued cards are not counted as builds).
  assert.equal(
    projectDeletedNotice('Alpha', { cascade: { todos: 3 }, stopped: [{ ok: true, fromPhase: 'building' }, { ok: true, fromPhase: 'queued' }] }),
    '已移除项目「Alpha」：删除 3 张任务卡，停止 1 个构建',
  )
  assert.equal(projectDeletedNotice('Alpha', {}), '已移除项目「Alpha」')

  // Wiring: no disabled-by-card-count gate; dry run → shared ConfirmDialog → real delete → notice.
  const sv = read('frontend/src/components/SettingsView.jsx')
  assert.doesNotMatch(sv, /cardCount=\{cardCount\}/, 'card count no longer gates removal')
  assert.doesNotMatch(sv, /deleteGuard\.disabled/)
  assert.match(sv, /import \{ useConfirm \} from '\.\/ConfirmDialog\.jsx'/)
  assert.match(sv, /rpc\('delete-project', \{ id: project\.id, dryRun: true \}\)/)
  assert.match(sv, /const deleteGuard = projectDeleteGuard\(projectLabel, preview\)/)
  assert.match(sv, /title: deleteGuard\.confirmTitle,\s*message: deleteGuard\.confirmMessage/)
  assert.match(sv, /if \(!ok\) \{[^}]*return/)
  assert.match(sv, /notify\?\.\(projectDeletedNotice\(projectLabel, res\), 'success'\)/)
  assert.match(sv, /\{confirmDialog\}/)
  assert.ok(!/ic-project-delete-confirm/.test(sv), 'no second hand-rolled confirm UI')
})
