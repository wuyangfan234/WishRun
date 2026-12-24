// @tier unit
// #39 Panel hide/restore entry, workbench layout coordination, quota strip, and diagnostics demotion.
import { zhSource } from './helpers/zh-source.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  WORKBENCH_LAYOUT_MODES,
  WORKBENCH_LAYOUT_STORAGE_KEY,
  isChatPanelHidden,
  isRightPanelHidden,
  matchesRightPanelToggleKey,
  matchesSidebarToggleKey,
  normalizeWorkbenchLayout,
  readWorkbenchLayout,
  toggleChatPanel,
  toggleRightPanel,
  writeWorkbenchLayout,
} from '../frontend/src/lib/workbench-layout.js'
import {
  QUOTA_STRIP_LIMIT,
  selectVisibleQuotaProviders,
  summarizeQuotaProvider,
} from '../frontend/src/lib/quota-strip.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => zhSource(readFileSync(path.join(root, rel), 'utf8'))

function memoryStore(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    map,
  }
}

test('workbench layout persistence and single-source-of-truth panel toggle helpers', () => {
  assert.deepEqual(WORKBENCH_LAYOUT_MODES, ['split', 'board', 'chat'])
  assert.equal(normalizeWorkbenchLayout('chat'), 'chat')
  assert.equal(normalizeWorkbenchLayout('board'), 'board')
  assert.equal(normalizeWorkbenchLayout('bogus'), 'split')

  const store = memoryStore()
  assert.equal(readWorkbenchLayout(store), 'split')
  assert.equal(writeWorkbenchLayout('chat', store), 'chat')
  assert.equal(store.map.get(WORKBENCH_LAYOUT_STORAGE_KEY), 'chat')
  assert.equal(readWorkbenchLayout(store), 'chat')
  assert.equal(isRightPanelHidden('chat'), true)
  assert.equal(isRightPanelHidden('split'), false)
  assert.equal(isChatPanelHidden('board'), true)

  // Toggling right panel alternates split <-> chat without leaving a blank state.
  assert.equal(toggleRightPanel('split'), 'chat')
  assert.equal(toggleRightPanel('chat'), 'split')
  assert.equal(toggleRightPanel('board'), 'chat')
  assert.equal(toggleChatPanel('split'), 'board')
  assert.equal(toggleChatPanel('board'), 'split')

  // Storage failures never throw (private mode / quota).
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('quota') } }
  assert.equal(readWorkbenchLayout(broken), 'split')
  assert.doesNotThrow(() => writeWorkbenchLayout('chat', broken))
})

test('keyboard shortcuts: Cmd+B (sidebar) and Cmd+Alt+B (right panel) are strictly disjoint', () => {
  const cmdB = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'b', code: 'KeyB' }
  const cmdAltB = { metaKey: true, ctrlKey: false, altKey: true, shiftKey: false, key: '∫', code: 'KeyB' }
  const ctrlAltB = { metaKey: false, ctrlKey: true, altKey: true, shiftKey: false, key: 'b', code: 'KeyB' }
  const cmdShiftB = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, key: 'B', code: 'KeyB' }

  assert.equal(matchesSidebarToggleKey(cmdB), true)
  assert.equal(matchesRightPanelToggleKey(cmdB), false)

  assert.equal(matchesSidebarToggleKey(cmdAltB), false)
  assert.equal(matchesRightPanelToggleKey(cmdAltB), true, 'macOS Option+B produces ∫; code KeyB must match')

  assert.equal(matchesSidebarToggleKey(ctrlAltB), false)
  assert.equal(matchesRightPanelToggleKey(ctrlAltB), true)

  assert.equal(matchesSidebarToggleKey(cmdShiftB), false)
  assert.equal(matchesRightPanelToggleKey(cmdShiftB), false)
})

test('quota strip: filters strictly to enabled providers, caps inline count at 4 + overflow', () => {
  const rows = [
    {
      id: 'qp-hermes',
      provider: 'hermes',
      label: 'Hermes CLI',
      enabled: true,
      status: { configured: true, status: 'ready', source: 'credential_file', accountHint: 'wu***@gmail.com', checkedAt: 1700000000000 },
    },
    {
      id: 'qp-codex',
      provider: 'codex',
      label: 'Codex CLI',
      enabled: false,
      status: { configured: true, status: 'ready', source: 'env_var', envVar: 'OPENAI_API_KEY' },
    },
    {
      id: 'qp-claude',
      provider: 'claude',
      label: 'Claude Code CLI',
      enabled: true,
      status: { configured: false, status: 'unconfigured', source: 'none' },
    },
    {
      id: 'qp-kimi',
      provider: 'kimi',
      label: 'Kimi / Moonshot',
      enabled: true,
      status: {},
    },
    {
      id: 'qp-grok',
      provider: 'grok',
      label: 'Grok / xAI',
      enabled: true,
      status: { status: 'ok', windows: [{ name: '7d', remainingPct: 6 }, { name: '5h', remainingPct: 12 }] },
    },
    {
      id: 'qp-gemini',
      provider: 'gemini',
      label: 'Gemini CLI',
      enabled: true,
      status: { status: 'error', error: 'token expired' },
    },
  ]

  assert.equal(QUOTA_STRIP_LIMIT, 4)
  const res = selectVisibleQuotaProviders(rows)
  assert.equal(res.totalEnabled, 5)
  assert.equal(res.visible.length, 4)
  assert.equal(res.extraCount, 1)
  assert.equal(res.visible.some(v => v.id === 'qp-codex'), false, 'disabled provider must be hidden')

  assert.deepEqual(res.visible.map(v => [v.id, v.shortName, v.metric, v.tone]), [
    ['qp-hermes', 'Hermes', '已就绪', 'ok'],
    ['qp-claude', 'Claude', '未配置', 'muted'],
    ['qp-kimi', 'Kimi', '待探活', 'muted'],
    ['qp-grok', 'Grok', '12%', 'danger'],
  ])
  assert.equal(res.visible[3].windowLabel, '5h', '#369: the metric is the shortest window, not the tightest')
  assert.match(res.visible[0].tooltip, /本地凭据/)
  assert.match(res.visible[0].tooltip, /wu\*\*\*@gmail\.com/)

  const errSummary = summarizeQuotaProvider(rows[5])
  assert.equal(errSummary.metric, '异常')
  assert.equal(errSummary.tone, 'danger')

  const empty = selectVisibleQuotaProviders([{ id: 'x', provider: 'kimi', enabled: false }])
  assert.equal(empty.visible.length, 0)
  assert.equal(empty.extraCount, 0)
})

test('primary nav removes diagnostics, CommandPalette routes to settings diagnostics, SettingsView embeds DiagnosticsView', () => {
  const app = read('frontend/src/App.jsx')
  const cmd = read('frontend/src/components/CommandPalette.jsx')
  const settings = read('frontend/src/components/SettingsView.jsx')
  const workbench = read('frontend/src/components/WorkbenchView.jsx')
  const css = read('frontend/src/styles/app.css')

  const navMatch = app.match(/const PRIMARY_NAV = \[[\s\S]*?\]/)
  assert.ok(navMatch, 'PRIMARY_NAV block exists')
  assert.doesNotMatch(navMatch[0], /id:\s*'diagnostics'/, 'diagnostics removed from PRIMARY_NAV')
  assert.doesNotMatch(navMatch[0], /诊断与额度/, '诊断与额度 removed from PRIMARY_NAV')
  assert.match(app, /<QuotaStrip\b/)
  assert.match(app, /matchesSidebarToggleKey\(e\)/)

  // CommandPalette must not leave a dead diagnostics view id; routes to settings tab.
  assert.doesNotMatch(cmd, /\{\s*id:\s*'diagnostics'/)
  assert.match(cmd, /view:\s*'settings',\s*opts:\s*\{\s*tab:\s*'diagnostics'\s*\}/)

  // SettingsView exposes tab switch and embeds the diagnostics half (#78 moved the quota half to QuotaView).
  assert.match(settings, /<DiagnosticsView\b/)
  // SettingsView generates primary tabs from SETTINGS_TABS and keeps the secondary entry with id 'diagnostics'.
  assert.match(settings, /data-testid=\{`settings-tab-\$\{t\.id\}`\}/)
  assert.match(read('frontend/src/lib/settings-view.js'), /id:\s*'diagnostics',\s*label:\s*'高级与诊断'/)
  assert.match(settings, /data-testid="settings-open-diagnostics"/)

  // WorkbenchView wires explicit hide/restore controls and Cmd+Alt+B without conflicting with layout tabs.
  assert.match(workbench, /data-testid="btn-toggle-right-panel"/)
  assert.match(workbench, /data-testid="btn-board-hide-panel"/)
  assert.match(workbench, /data-testid="btn-board-show-chat"/)
  assert.match(workbench, /matchesRightPanelToggleKey\(e\)/)

  // Zero hardcoded hex/rgb colors introduced in app.css.
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'app.css stays 100% token-driven (no hardcoded hex)')
  assert.doesNotMatch(css, /\brgba?\s*\(/, 'app.css stays 100% token-driven (no hardcoded rgb/rgba)')
})
