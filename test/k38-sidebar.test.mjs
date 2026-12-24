// @tier unit
// #38 Sidebar shape: 252px column / 68px icon rail, one icon guide, persisted fold state, the legacy plugin type scale.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  SIDEBAR_ICON_X,
  SIDEBAR_PAD_LEFT,
  SIDEBAR_PROJECTS_COLLAPSED_KEY,
  SIDEBAR_RAIL_STORAGE_KEY,
  SIDEBAR_RAIL_WIDTH,
  SIDEBAR_ROW_HEIGHT,
  SIDEBAR_ROW_PAD,
  SIDEBAR_WIDTH,
  railFlyoutPosition,
  readSidebarProjectsCollapsed,
  readSidebarRail,
  writeSidebarProjectsCollapsed,
  writeSidebarRail,
} from '../frontend/src/lib/sidebar.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(path.join(root, rel), 'utf8')

function memoryStore(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    map,
  }
}

test('geometry constants mirror the legacy plugin (252 / 68, icon on the 26px guide, 32px rows)', () => {
  assert.equal(SIDEBAR_WIDTH, 252)
  assert.equal(SIDEBAR_RAIL_WIDTH, 68)
  assert.equal(SIDEBAR_ICON_X, SIDEBAR_PAD_LEFT + SIDEBAR_ROW_PAD)
  assert.equal(SIDEBAR_ICON_X, 26)
  // A 16px icon on the 26px guide is centred in the rail: 26 + 8 = 68 / 2 (the 1px row border shifts both states equally).
  assert.equal(SIDEBAR_ICON_X + 8, SIDEBAR_RAIL_WIDTH / 2)
  assert.ok(SIDEBAR_ROW_HEIGHT >= 30 && SIDEBAR_ROW_HEIGHT <= 32)
})

test('tokens.css carries the same numbers the JS module documents', () => {
  const tokens = read('frontend/src/styles/tokens.css')
  assert.match(tokens, /--sidebar-w:\s*252px;/)
  assert.match(tokens, /--sidebar-rail-w:\s*68px;/)
  assert.match(tokens, /--sidebar-pad-left:\s*16px;/)
  assert.match(tokens, /--sidebar-row-pad:\s*10px;/)
  assert.match(tokens, /--sidebar-row-h:\s*32px;/)
  for (const [k, v] of [['xs', 12], ['sm', 13], ['md', 15], ['lg', 20]]) {
    assert.match(tokens, new RegExp(`--fs-${k}:\\s*${v}px;`))
  }
  // The old 80px rail + separate 240px panel are gone.
  assert.doesNotMatch(tokens, /--rail-width|--panel-active-width|--panel-empty-width/)
})

test('fold state round-trips through storage and survives a reload', () => {
  const store = memoryStore()
  assert.equal(readSidebarRail(store), false, 'default is expanded')
  writeSidebarRail(true, store)
  assert.equal(store.map.get(SIDEBAR_RAIL_STORAGE_KEY), '1')
  assert.equal(readSidebarRail(store), true)
  writeSidebarRail(false, store)
  assert.equal(readSidebarRail(store), false)
  assert.equal(readSidebarRail(memoryStore({ [SIDEBAR_RAIL_STORAGE_KEY]: 'yes' })), false, 'only literal 1 folds')
})

test('storage failures never throw (private mode / quota)', () => {
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('quota') } }
  assert.equal(readSidebarRail(broken), false)
  assert.doesNotThrow(() => writeSidebarRail(true, broken))
  assert.equal(readSidebarProjectsCollapsed(broken), false)
  assert.doesNotThrow(() => writeSidebarProjectsCollapsed(true, broken))
})

test('#244 projects section collapse state defaults expanded, round-trips through storage, only literal 1 collapses', () => {
  const store = memoryStore()
  assert.equal(readSidebarProjectsCollapsed(store), false, 'default is expanded')
  writeSidebarProjectsCollapsed(true, store)
  assert.equal(store.map.get(SIDEBAR_PROJECTS_COLLAPSED_KEY), '1')
  assert.equal(readSidebarProjectsCollapsed(store), true)
  writeSidebarProjectsCollapsed(false, store)
  assert.equal(store.map.get(SIDEBAR_PROJECTS_COLLAPSED_KEY), '0')
  assert.equal(readSidebarProjectsCollapsed(store), false)
  assert.equal(readSidebarProjectsCollapsed(memoryStore({ [SIDEBAR_PROJECTS_COLLAPSED_KEY]: 'yes' })), false)
})

test('rail tooltip / flyout sit right of the aside and stay inside the viewport', () => {
  const aside = { right: 68 }
  const trigger = { top: 300, height: 32 }
  assert.deepEqual(railFlyoutPosition(aside, trigger, 900), { left: 76, top: 316 })
  assert.deepEqual(railFlyoutPosition(aside, trigger, 900, { align: 'start' }), { left: 76, top: 300 })
  // Near the bottom edge the flyout is pulled up so it is never clipped.
  assert.deepEqual(railFlyoutPosition(aside, { top: 860, height: 32 }, 900, { align: 'start', height: 200 }), { left: 76, top: 692 })
  // Never above the top margin.
  assert.equal(railFlyoutPosition(aside, { top: -50, height: 10 }, 900).top, 8)
})

test('App mounts the unified Sidebar; the 80px rail and context panel markup are gone', () => {
  const app = read('frontend/src/App.jsx')
  assert.match(app, /<Sidebar\b/)
  assert.match(app, /readSidebarRail\(\)/)
  assert.match(app, /writeSidebarRail\(next\)/)
  assert.doesNotMatch(app, /className="ic-rail /)
  assert.doesNotMatch(app, /ic-context-panel/)
  assert.doesNotMatch(app, /panelCollapsed/)
  // Cmd+K stays wired.
  assert.match(app, /e\.key\.toLowerCase\(\) === 'k'/)
})

test('sidebar CSS: rail hides labels and lists, rows/labels/section heads use the the legacy plugin scale', () => {
  const css = read('frontend/src/styles/app.css')
  const rule = sel => {
    const i = css.indexOf(`\n${sel} {`)
    assert.ok(i >= 0, `missing rule ${sel}`)
    return css.slice(i, css.indexOf('}', i))
  }
  assert.match(rule('.ic-sidebar'), /width: var\(--sidebar-w\)/)
  assert.match(rule('.ic-sidebar.is-rail'), /width: var\(--sidebar-rail-w\)/)
  assert.match(css, /\.ic-sidebar\.is-rail \.ic-sb-label,\n\.ic-sidebar\.is-rail \.ic-sb-extra \{\n\s*opacity: 0;/)
  assert.match(rule('.ic-sidebar.is-rail .ic-sb-scroll'), /visibility: hidden/)
  assert.match(rule('.ic-sb-row'), /padding: 0 var\(--sidebar-row-pad\)/)
  assert.match(rule('.ic-sidebar .ic-nav-item'), /height: var\(--sidebar-row-h\)/)
  assert.match(rule('.ic-sidebar .ic-nav-item-label'), /font-size: var\(--fs-sm\)/)
  const head = rule('.ic-sidebar .ic-section-head')
  assert.match(head, /font-size: var\(--fs-xs\)/)
  assert.match(head, /letter-spacing: 0\.08em/)
  assert.match(rule('.ic-section-head'), /text-transform: uppercase/)
  assert.match(rule('.ic-rail-tip'), /pointer-events: none/)
})
