// Resizable desktop panes guard: sidebar width, composer height and card drawer width.
// 1. Pure helpers in frontend/src/lib/pane-resize.js: bounds, the CSS re-clamp, storage round trip and fallbacks,
//    keyboard steps and the click that follows a drag.
// 2. Wiring: the sidebar handle and its state live in App outside the keyed view panel, the drawer handle sits on
//    the drawer frame (never in the animated tab body), the upstream split handle is reused as is, and the CSS block
//    sits before #81 with a reduced-motion fallback and token colours only.
// 3. Real Chromium at 1440x900 / 861x900 / 390 / 360 (zh/en, light/dark): drag each handle, persistence across
//    reloads and view switches, the 160px message floor, drawer tab switches / Esc / exit animation keeping the
//    dragged width, #197/#198/#207/#210/#211/#188 compatibility, phone fallback (0 handles, stored sizes ignored),
//    and zero horizontal overflow or page errors throughout.
// Set IC_K212_EVIDENCE=1 to write screenshots & DOM/geometry report.json into evidence/k212-pr29/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import * as pane from '../frontend/src/lib/pane-resize.js'
import { SIDEBAR_WIDTH } from '../frontend/src/lib/sidebar.js'
import { openCoreDb } from '../src/core/db.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(repo, rel), 'utf8')
// Source assertions print the pattern, not the whole file, when they fail.
const has = (src, re, msg) => assert.ok(re.test(src), msg || `missing ${re}`)
const hasNot = (src, re, msg) => assert.ok(!re.test(src), msg || `unexpected ${re}`)

const evidenceDir = process.env.IC_K212_EVIDENCE === '1' ? evidenceOut('k212-pr29') : ''
const evidenceReport = { screenshots: [], checks: {}, pageErrors: [] }

function recordEvidence(key, data) {
  if (!evidenceDir) return
  evidenceReport.checks[key] = data
}

function flushEvidenceReport() {
  if (!evidenceDir) return
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(join(evidenceDir, 'report.json'), JSON.stringify(evidenceReport, null, 2) + '\n')
}

function memStore(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)) },
    removeItem: k => { data.delete(k) },
  }
}
const brokenStore = {
  getItem() { throw new Error('SecurityError') },
  setItem() { throw new Error('QuotaExceededError') },
  removeItem() { throw new Error('SecurityError') },
}

test('sidebar width: 196-420, grows past 252px only while the main canvas keeps 640px, never dragged keeps the token', () => {
  assert.equal(pane.SIDEBAR_WIDTH_STORAGE_KEY, 'infinite-code:sidebar-width')
  assert.equal(pane.SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH)
  assert.deepEqual(pane.sidebarWidthBounds(1440), { min: 196, max: 420, default: 252 })
  assert.equal(pane.sidebarWidthBounds(900).max, 260, '900 - 640')
  assert.equal(pane.sidebarWidthBounds(861).max, 252, 'the default stays reachable on the narrowest desktop')
  assert.equal(pane.clampSidebarWidth(300, 861), 252)
  assert.equal(pane.clampSidebarWidth(200, 861), 200, 'shrinking always works')
  assert.equal(pane.clampSidebarWidth(100, 1440), 196)
  assert.equal(pane.clampSidebarWidth(999, 1440), 420)
  assert.equal(pane.clampSidebarWidth(301.6, 1440), 302)
  assert.equal(pane.clampSidebarWidth('garbage', 1440), 252)
  // The browser re-clamps a stored width with the same bounds, so a window resize needs no render.
  assert.equal(pane.sidebarWidthCss(300), 'min(300px, max(252px, 100vw - 640px))')
  assert.equal(pane.sidebarWidthCss(5000), 'min(420px, max(252px, 100vw - 640px))', 'a stored value is capped first')
  assert.equal(pane.sidebarWidthCss(10), 'min(196px, max(252px, 100vw - 640px))')
  // Same numbers as the JS clamp the drag uses, at every desktop width.
  const css = (w, vw) => Math.min(pane.clampSidebarWidth(w), Math.max(252, vw - 640))
  for (const vw of [861, 892, 900, 1060, 1440, 2560]) {
    for (const w of [196, 230, 252, 300, 420]) assert.equal(css(w, vw), pane.clampSidebarWidth(w, vw), `${w}@${vw}`)
  }
})

test('composer height: 44 to min(460, 55vh), keeps 160px of messages, null = auto-grow', () => {
  assert.equal(pane.COMPOSER_HEIGHT_STORAGE_KEY, 'infinite-code:composer-height')
  assert.deepEqual(pane.composerHeightBounds({ viewportHeight: 900 }), { min: 44, max: 460 })
  assert.equal(pane.composerHeightBounds({ viewportHeight: 600 }).max, 330, '55% of 600')
  const max = availableHeight => pane.composerHeightBounds({ viewportHeight: 900, availableHeight }).max
  assert.equal(max(800), 460, 'a tall chat pane keeps the 460 cap')
  assert.equal(max(500), 340, '500 - 160')
  assert.equal(max(400.7), 240, 'sub-pixel budgets floor, never 159.x px of messages')
  assert.equal(max(150), 44, 'an extremely short pane bottoms out at 44')
  assert.equal(pane.clampComposerHeight(10, { viewportHeight: 900 }), 44)
  assert.equal(pane.clampComposerHeight(437.9, { viewportHeight: 900 }), 437)
  assert.equal(pane.clampComposerHeight(null, { viewportHeight: 900 }), null)
  assert.equal(pane.resolveComposerHeight(null, 600), null, 'never dragged stays auto-grow')
  assert.equal(pane.resolveComposerHeight(400, 600), 330, 'a shorter window re-clamps the stored height')
  assert.equal(pane.resolveComposerHeight(437, 790, { availableHeight: 451 }), 291, 'render keeps the floor: 451 - 160')
  assert.equal(pane.resolveComposerHeight(437, 900, { availableHeight: 700 }), 437, 'a taller window restores the preference')
  assert.equal(pane.measureComposerAvailableHeight({}), null, 'missing nodes: no budget')
  assert.equal(pane.measureComposerAvailableHeight(), null)
})

test('drawer width: 420 to min(1280, viewport - 64), no stored width keeps the stylesheet width', () => {
  assert.equal(pane.DRAWER_WIDTH_STORAGE_KEY, 'infinite-code:drawer-width')
  assert.deepEqual(pane.drawerWidthBounds(1440), { min: 420, max: 1280, default: 720 })
  assert.equal(pane.drawerWidthBounds(900).max, 836)
  assert.equal(pane.drawerWidthBounds(400).max, 420)
  assert.equal(pane.clampDrawerWidth(300, 1440), 420)
  assert.equal(pane.clampDrawerWidth(5000, 1440), 1280)
  assert.equal(pane.clampDrawerWidth(undefined, 1440), 720)
  assert.equal(pane.drawerWidthCss(900), 'max(420px, min(900px, 100vw - 64px))')
  assert.equal(pane.drawerWidthCss(9000), 'max(420px, min(1280px, 100vw - 64px))')
  // Narrow drawers stack the head; above 860px the window clamp never pulls a width across 600px.
  for (const [w, narrow] of [[420, true], [599, true], [600, false], [1280, false], [null, false], [undefined, false]]) {
    assert.equal(pane.isNarrowDrawer(w), narrow, String(w))
  }
  assert.ok(861 - pane.DRAWER_VIEWPORT_GUTTER >= pane.DRAWER_NARROW_BELOW)
})

test('persistence: round trip, garbage means default, blocked storage never throws, reset removes the key', () => {
  const st = memStore()
  for (const [write, readBack, key, value] of [
    [pane.writeSidebarWidth, pane.readSidebarWidth, 'infinite-code:sidebar-width', 333],
    [pane.writeComposerHeight, pane.readComposerHeight, 'infinite-code:composer-height', 210],
    [pane.writeDrawerWidth, pane.readDrawerWidth, 'infinite-code:drawer-width', 960],
  ]) {
    assert.equal(write(value + 0.4, st), value)
    assert.equal(st.getItem(key), String(value))
    assert.equal(readBack(st), value)
    assert.equal(write(null, st), null)
    assert.equal(st.getItem(key), null, `${key} removed on reset`)
    for (const junk of ['abc', '-5', '0', '']) {
      st.setItem(key, junk)
      assert.equal(readBack(st), null, `${key}=${JSON.stringify(junk)} means default`)
    }
    assert.equal(readBack(brokenStore), null)
    assert.equal(write(value, brokenStore), value, 'the size still applies for this page view')
    assert.doesNotThrow(() => write(null, brokenStore))
  }
})

test('keyboard: arrows 16px, Shift 64px, Home resets, Escape resets unless the separator sits in a dialog', () => {
  assert.deepEqual(pane.paneKeyAction('ArrowRight', false), { type: 'step', delta: 16 })
  assert.deepEqual(pane.paneKeyAction('ArrowLeft', true), { type: 'step', delta: -64 })
  assert.deepEqual(pane.paneKeyAction('ArrowUp', false, 'horizontal'), { type: 'step', delta: -16 })
  assert.deepEqual(pane.paneKeyAction('ArrowDown', true, 'horizontal'), { type: 'step', delta: 64 })
  assert.equal(pane.paneKeyAction('ArrowUp', false, 'vertical'), null)
  assert.equal(pane.paneKeyAction('ArrowLeft', false, 'horizontal'), null)
  assert.deepEqual(pane.paneKeyAction('Home'), { type: 'reset' })
  assert.deepEqual(pane.paneKeyAction('Escape', false, 'horizontal'), { type: 'reset' })
  assert.equal(pane.paneKeyAction('Escape', false, 'vertical', { escapeResets: false }), null, 'Escape still closes the drawer')
  assert.equal(pane.paneKeyAction('Enter'), null)
  assert.equal(pane.paneSizeFromDelta(300, 40, 1), 340, 'sidebar: right = wider')
  assert.equal(pane.paneSizeFromDelta(720, -40, -1), 760, 'drawer: left edge, left = wider')
  assert.equal(pane.paneSizeFromDelta(100, -16, -1), 116, 'composer: up = taller')
})

test('the click after a drag: exactly one click is swallowed, in the capture phase, and the guard cleans up', () => {
  const listeners = []
  const timers = new Map()
  let tid = 0
  const win = {
    addEventListener: (type, fn, opts) => listeners.push({ type, fn, capture: opts === true || opts?.capture }),
    removeEventListener: (type, fn) => {
      const i = listeners.findIndex(l => l.type === type && l.fn === fn)
      if (i >= 0) listeners.splice(i, 1)
    },
    setTimeout: fn => { timers.set(++tid, fn); return tid },
    clearTimeout: id => timers.delete(id),
  }
  const click = () => {
    const e = { stopped: false, prevented: false, stopPropagation() { this.stopped = true }, preventDefault() { this.prevented = true } }
    for (const l of [...listeners]) if (l.type === 'click') l.fn(e)
    return e
  }
  pane.swallowNextClick(win)
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0].capture, true, 'capture phase, ahead of React handlers')
  const first = click()
  assert.ok(first.stopped && first.prevented, 'the click right after a drag is swallowed')
  assert.equal(listeners.length, 0, 'self-removing')
  assert.equal(timers.size, 0, 'fallback timer cleared')
  assert.equal(click().stopped, false, 'the next click goes through')
  pane.swallowNextClick(win)
  for (const fn of [...timers.values()]) fn()
  assert.equal(listeners.length, 0, 'no click came: the next task removes the guard')
  assert.equal(click().stopped, false)
  assert.doesNotThrow(() => pane.swallowNextClick(null)())
})

test('wiring: sidebar handle outside the keyed view panel, drawer handle on the frame, split handle reused, CSS before #81', () => {
  const app = read('frontend/src/App.jsx')
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  const handle = read('frontend/src/components/PaneResizeHandle.jsx')
  const drawer = read('frontend/src/components/TodoDetailDrawer.jsx')

  // Separator: rAF-coalesced preview, one commit, pointer capture, root-level cursor instead of an overlay.
  has(handle, /role="separator"/)
  has(handle, /requestAnimationFrame\(flush\)/)
  has(handle, /setPointerCapture\?\.\(pointerId\)/)
  has(handle, /swallowNextClick\(\)/)
  has(handle, /root\.dataset\.paneResizing = vertical \? 'col' : 'row'/)
  hasNot(handle, /createPortal|position: ?'fixed'/, 'no drag overlay element')
  hasNot(read('frontend/src/lib/pane-resize.js'), /<[A-Z][A-Za-z]*[\s/>]/, 'the lib has no JSX')

  // Sidebar: state and handle in App, inside .ic-body, before <main> and the keyed view panel.
  has(app, /const sidebarResizable = !isMobile && !sidebarRail/)
  has(app, /style=\{sidebarWidth != null \? \{ '--sidebar-w': sidebarWidthCss\(sidebarWidth\) \} : undefined\}/)
  const body = app.indexOf('ref={bodyRef}')
  const sidebarHandle = app.indexOf('testId="sidebar-resize-handle"')
  assert.ok(body > 0 && sidebarHandle > body, 'handle inside .ic-body')
  assert.ok(sidebarHandle > app.indexOf('<Sidebar') && sidebarHandle < app.indexOf('<main className="ic-main">'))
  assert.ok(sidebarHandle < app.indexOf('data-view-panel={activeView}'), 'outside the keyed view panel')
  has(app, /className=\{`ic-view-panel\$\{hasSwitchedViewRef\.current \? ' ic-view-panel-anim' : ''\}`\}/, 'view panel untouched')

  // Composer: desktop only, render-time floor through the shared budget, auto-grow yields to a dragged height.
  has(wb, /\{!isPhone && activeTopic && \(\n\s*<PaneResizeHandle\n\s*orientation="horizontal"/)
  has(wb, /resolveComposerHeight\(composerHeightPref, window\.innerHeight, \{ availableHeight: composerAvailableHeight \}\)/)
  has(wb, /availableHeight: measureComposerBudget\(\) \?\? composerAvailableHeight/)
  has(wb, /if \(!input \|\| composerExpanded \|\| composerHeight\) return/)
  has(wb, /new MutationObserver\(observeAll\)/)
  // The chat | board split stays the upstream handle (no second implementation).
  has(wb, /const startSplitResize = e => \{/)
  has(wb, /data-testid="workbench-split-handle"/)

  // Drawer: width state outside the presence state; handle is the frame's first child, before the head and the tab body.
  has(drawer, /const drawerSize = useDrawerWidth\(\)/)
  has(drawer, /usePresence\(isOpen, 180, 'ic-drawer-exit'\)/)
  has(drawer, /className=\{`ic-drawer\$\{drawerSize\.className\}\$\{closing \? ' is-closing' : ''\}`\}/)
  const aside = drawer.indexOf('<aside')
  const drawerHandle = drawer.indexOf('testId="drawer-resize-handle"')
  assert.ok(aside > 0 && drawerHandle > aside)
  assert.ok(drawerHandle < drawer.indexOf('<div className="ic-modal-head">', aside))
  assert.ok(drawerHandle < drawer.indexOf('ic-drawer-tab-body'))
  has(drawer, /inert=\{closing \? true : undefined\}\n\s*onClick=\{onClose\}/, 'backdrop click still closes')

  // CSS: one top-level block before #81, desktop-only sizes, phones hide the handles, reduced motion.
  const css = read('frontend/src/styles/app.css')
  const start = css.indexOf(' * Resizable desktop panes')
  const k81 = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(start > 0 && k81 > start, 'block sits before #81 (k81 needs #81 last)')
  const nextSection = css.indexOf('/* ====', start + 10)
  const block = css.slice(start, nextSection > start && nextSection < k81 ? nextSection : k81)
  const before = css.slice(0, start).replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(before.split('{').length - before.split('}').length, 0, 'top level, not nested in an earlier @media')
  has(block, /@media \(max-width: 860px\) \{\s*\.ic-pane-resize \{\s*display: none;/)
  has(block, /@media \(min-width: 861px\) \{\s*\.ic-composer-box\.has-manual-height \.ic-composer-textarea \{\s*height: var\(--ic-composer-h\);/)
  has(block, /@media \(min-width: 861px\) \{\s*\.ic-drawer\.has-custom-width \{\s*width: var\(--ic-drawer-w\);/)
  has(block, /@media \(prefers-reduced-motion: reduce\) \{\s*\.ic-pane-resize::after \{\s*transition: none;/)
  has(block, /:root\[data-pane-resizing="col"\] \* \{\s*cursor: col-resize !important;/)
  // A narrow head wraps the scope group under the title, keeps its height under a long list, and keeps all four
  // scope controls on a single line down to 196px via a desktop container query.
  has(block, /\.ic-body\.has-sidebar-width \.ic-sidebar \.ic-section-head\.ic-topic-section-head \{\s*flex-wrap: wrap;\s*flex-shrink: 0;/)
  has(block, /\.ic-body\.has-sidebar-width \.ic-sidebar \.ic-topic-scope \{\s*flex-wrap: nowrap;/)
  has(block, /@container sidebar \(min-width: 120px\) and \(max-width: 244px\)/)
  hasNot(block, /ic-drawer-tab-body|ic-view-panel|position: fixed/)
  hasNot(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'token colours only')
  hasNot(block, /\.ic-split-handle \{\n {4}display: none;/, 'k41 slices its block by this exact text')
  // Every var() in app.css needs a declaration in the stylesheets (the CSS token audit): the inline sizes too.
  has(block, /\.ic-composer-box \{\s*--ic-composer-h: auto;/)
  has(block, /\.ic-drawer:has\(> \.ic-drawer-resize\) \{\s*--ic-drawer-w: min\(720px, 100vw\);/)
  has(read('frontend/src/styles/tokens.css'), /--sidebar-w:\s*252px;/)
  has(css, /\.ic-sidebar \{\n {2}width: var\(--sidebar-w\);/)

  for (const key of ['sidebarLabel', 'sidebarTitle', 'composerLabel', 'composerTitle', 'cardDrawerLabel', 'cardDrawerTitle']) {
    assert.ok(zh[`paneResize.${key}`] && en[`paneResize.${key}`], key)
  }
})

// ── Real Chromium ──
const binary = findChromium()
const PANE_KEYS = ['sidebar-width', 'composer-height', 'drawer-width']

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    // Bind a synthetic GitHub slug so #198 GitHub badge is exercised inside the narrowest 196px sidebar.
    db.createProject({ id: 'proj-panes', name: 'Pane lab project with a long name', githubRepo: 'acme/pane-lab', autoDispatch: false })
    for (let i = 1; i <= 4; i++) db.createTopic({ title: `Side topic ${i} with a fairly long title that ellipsizes`, projectId: i % 2 ? 'proj-panes' : '' })
    // Three-digit topic counts widen the scope switch, and a full list presses on the topic head.
    for (let i = 1; i <= 100; i++) db.createTopic({ title: `Filler topic ${i}`, projectId: i % 2 ? 'proj-panes' : '' })
    // The sidebar / composer case opens this topic by id (?topic=), whatever the list order.
    const topic = db.createTopic({ title: 'Resizable panes check', projectId: 'proj-panes' })
    db.appendTopicMessage(topic.id, { role: 'user', content: 'Split this request: sidebar, composer and drawer should all be resizable.' })
    db.appendTopicMessage(topic.id, {
      role: 'assistant',
      content: '## Plan\n\nEach pane keeps its own bounds.\n\n| Pane | Range |\n| --- | --- |\n| Sidebar | 196-420 |\n| Drawer | 420-1280 |\n',
    })
    // Seed Knowledge Base entries to confirm #207 fixed header slots at 196px / 420px sidebar & phone widths.
    db.saveMemory({
      scope: 'project',
      scopeId: 'proj-panes',
      category: 'architecture',
      title: 'Pane resize layout contract',
      content: 'Sidebar width stays outside the keyed view panel.',
      status: 'approved',
    })
    db.saveDocument({
      projectId: 'proj-panes',
      topicId: topic.id,
      title: 'Resizable pane spec',
      kind: 'spec',
      content: '# Spec\n\nSynthetic document for #207 header slot stability check.',
    })
    const todo = db.createTodo({
      projectId: 'proj-panes',
      topicId: topic.id,
      title: 'Card with a long title that wraps inside a narrow drawer head',
      phase: 'review',
      kind: 'code',
      branchName: 'feature/proj-panes-long-branch-name-for-the-drawer-head',
      agentId: 'agent-builder',
      reviewerAgentId: 'agent-reviewer',
      spec: 'Check `packages/frontend/src/components/deeply/nested/folder/LongComponentName.jsx` at every width.',
      acceptance: ['Drawer resizes', 'Nothing overflows'],
      diffs: [{ path: 'packages/frontend/src/components/deeply/nested/folder/LongComponentName.jsx', status: 'M', additions: 12, deletions: 3, hunk: '@@ -1 +1 @@\n-a\n+b\n' }],
      timeline: [{ at: Date.now() - 5000, event: 'created' }, { at: Date.now(), event: 'review requested' }],
    })
    return { topicId: topic.id, todoId: todo.id }
  } finally {
    db.close()
  }
}

/** Page helpers shared by both real-page cases; each case owns its kernel and Chromium. */
function pageTools({ send, evaluate }) {
  const frame = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))')
  const box = sel => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null })()`)
  const width = async sel => Math.round((await box(sel))?.w || 0)
  const viewport = (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: w <= 860 ? 2 : 1, mobile: w <= 860 })
  const stored = key => evaluate(`localStorage.getItem('infinite-code:${key}')`)
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra })
  const pressKey = async (key, { code = key, keyCode = 0, modifiers = 0 } = {}) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers })
  }
  const installErrorTrap = () => send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__paneResizeErrors = []
      window.addEventListener('error', e => window.__paneResizeErrors.push('error: ' + String(e.message || e.error || 'unknown')))
      window.addEventListener('unhandledrejection', e => window.__paneResizeErrors.push('rejection: ' + String(e.reason || 'unknown')))
      const origErr = console.error.bind(console)
      console.error = (...args) => {
        window.__paneResizeErrors.push('console.error: ' + args.map(a => String(a)).join(' '))
        origErr(...args)
      }
    })()`,
  })
  const assertNoPageErrors = async label => {
    const errs = await evaluate('window.__paneResizeErrors || []')
    if (evidenceDir && errs.length) evidenceReport.pageErrors.push({ label, errs })
    assert.deepEqual(errs, [], `${label}: zero page/console errors`)
  }
  const snap = async (filename, meta = {}) => {
    if (!evidenceDir) return
    mkdirSync(evidenceDir, { recursive: true })
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(evidenceDir, `${filename}.png`), Buffer.from(data, 'base64'))
    evidenceReport.screenshots.push({ file: `${filename}.png`, ...meta })
  }
  /**
   * Wait until a separator handle's enclosing view panel / drawer has finished its enter animation (e.g. ic-panel-fade
   * translates .ic-view-panel-anim by 6px vertically while the horizontal composer handle is only 8px tall), the
   * handle's centre hits itself, and its bounding box is unchanged across two consecutive animation frames.
   */
  const stableHandleBox = sel => evaluate(`new Promise(resolve => {
    const read = () => {
      const el = document.querySelector(${JSON.stringify(sel)})
      if (!el) return null
      const panel = el.closest('.ic-view-panel')
      if (panel) {
        const cs = getComputedStyle(panel)
        if (cs.transform !== 'none' || cs.opacity !== '1') return null
        if (panel.getAnimations().some(a => a.playState === 'running')) return null
      }
      const drawer = el.closest('.ic-drawer')
      if (drawer) {
        const cs = getComputedStyle(drawer)
        if (cs.opacity !== '1' || (cs.transform !== 'none' && cs.transform !== 'matrix(1, 0, 0, 1, 0, 0)')) return null
        if (drawer.getAnimations().some(a => a.playState === 'running')) return null
      }
      const r = el.getBoundingClientRect()
      if (!r.width || !r.height) return null
      const x = r.x + r.width / 2
      const y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      if (!hit || (hit !== el && !el.contains(hit))) return null
      return {
        x: Math.round(r.x * 10) / 10,
        y: Math.round(r.y * 10) / 10,
        w: Math.round(r.width * 10) / 10,
        h: Math.round(r.height * 10) / 10,
      }
    }
    const a = read()
    if (!a) return resolve(null)
    requestAnimationFrame(() => {
      const b = read()
      if (!b || a.x !== b.x || a.y !== b.y || a.w !== b.w || a.h !== b.h) return resolve(null)
      resolve(b)
    })
  })`)
  /** Real pointer drag from the handle's centre; `sample` runs after every move (frame-by-frame checks). */
  const drag = async (sel, dx, dy, sample) => {
    const r = await waitFor(() => stableHandleBox(sel), `stable handle ${sel}`)
    const x = r.x + r.w / 2
    const y = r.y + r.h / 2
    await mouse('mouseMoved', x, y, { button: 'none' })
    await mouse('mousePressed', x, y, { buttons: 1, clickCount: 1 })
    for (let i = 1; i <= 6; i++) {
      await mouse('mouseMoved', x + (dx * i) / 6, y + (dy * i) / 6, { buttons: 1 })
      await frame()
      if (sample) await sample(i)
    }
    await mouse('mouseReleased', x + dx, y + dy, { buttons: 0, clickCount: 1 })
    await evaluate('new Promise(r => setTimeout(() => requestAnimationFrame(() => r(1)), 50))')
  }
  const realDblClick = async sel => {
    const r = await waitFor(() => stableHandleBox(sel), `stable handle ${sel}`)
    const x = r.x + r.w / 2
    const y = r.y + r.h / 2
    await mouse('mouseMoved', x, y, { button: 'none' })
    for (const clickCount of [1, 2]) {
      await mouse('mousePressed', x, y, { buttons: 1, clickCount })
      await mouse('mouseReleased', x, y, { buttons: 0, clickCount })
    }
    await evaluate('new Promise(r => setTimeout(() => requestAnimationFrame(() => r(1)), 50))')
  }
  const noOverflow = async (what, host = null) => {
    const got = await evaluate(`(() => {
      const doc = document.documentElement.scrollWidth - window.innerWidth
      const host = ${JSON.stringify(host)} && document.querySelector(${JSON.stringify(host)})
      if (!host) return { doc, out: [] }
      const r = host.getBoundingClientRect()
      const out = []
      for (const el of host.querySelectorAll('*')) {
        if (el.closest('.ic-sr-only')) continue
        const cs = getComputedStyle(el)
        if (cs.display === 'none' || cs.visibility === 'hidden') continue
        const b = el.getBoundingClientRect()
        if (!b.width || !b.height) continue
        if (b.right > r.right + 0.5 || b.left < r.left - 0.5) out.push(String(el.className?.baseVal ?? el.className) || el.tagName)
      }
      return { doc, out: out.slice(0, 8) }
    })()`)
    assert.ok(got.doc <= 0, `${what}: page scrollWidth exceeds the window by ${got.doc}px`)
    assert.deepEqual(got.out, [], `${what}: elements outside ${host}`)
  }
  /** Every scope segment sits on ONE single row inside the sidebar/head, unclipped and hittable (no wrapping). */
  const scopeReachable = async what => {
    const got = await evaluate(`(() => {
      const side = document.querySelector('.ic-sidebar').getBoundingClientRect()
      const headEl = document.querySelector('.ic-sidebar .ic-topic-section-head')
      const head = headEl.getBoundingClientRect()
      const scope = document.querySelector('.ic-sidebar .ic-topic-scope')
      const sr = scope.getBoundingClientRect()
      const btns = [...scope.querySelectorAll('.ic-topic-scope-btn')].map(b => {
        const r = b.getBoundingClientRect()
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        const hasCornerBadge = Boolean(b.querySelector('.ic-topic-attn-count'))
        const svg = b.querySelector('svg')?.getBoundingClientRect()
        const clipped = hasCornerBadge
          ? Boolean(svg && (svg.left < r.left - 0.5 || svg.right > r.right + 0.5))
          : b.scrollWidth > b.clientWidth + 0.5
        return {
          id: b.dataset.testid,
          top: Math.round(r.top * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          inside: r.left >= sr.left - 0.5 && r.right <= sr.right + 0.5
            && r.left >= side.left - 0.5 && r.right <= side.right + 0.5
            && r.left >= head.left - 0.5 && r.right <= head.right + 0.5,
          clipped,
          hit: b.contains(hit),
        }
      })
      const tops = btns.map(b => b.top)
      return {
        scopeInside: sr.left >= side.left - 0.5 && sr.right <= side.right + 0.5 && sr.left >= head.left - 0.5 && sr.right <= head.right + 0.5,
        headOverflow: headEl.scrollWidth > headEl.clientWidth + 0.5,
        topSpread: tops.length ? Math.round((Math.max(...tops) - Math.min(...tops)) * 10) / 10 : -1,
        btns,
      }
    })()`)
    assert.ok(
      got.scopeInside && !got.headOverflow && got.btns.length === 4 && got.topSpread <= 1
        && got.btns.every(c => c.inside && !c.clipped && c.hit),
      `${what}: ${JSON.stringify(got)}`,
    )
    return got
  }
  return { frame, box, width, viewport, stored, mouse, pressKey, installErrorTrap, assertNoPageErrors, snap, drag, realDblClick, noOverflow, scopeReachable }
}

renderTest('real page: sidebar and composer drag, persist across reloads and view switches, keep the message floor', {
  skip: !binary && !evidenceDir && 'Chromium or Chrome not found', timeout: 120000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-pane-resize-a-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const { topicId } = seed(join(root, 'data'))
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    const { frame, box, width, viewport, stored, mouse, pressKey, installErrorTrap, assertNoPageErrors, snap, drag, realDblClick, noOverflow, scopeReachable } = pageTools(page)
    await installErrorTrap()
    await viewport(1440, 900)
    const ready = "Boolean(document.querySelector('[data-testid=sidebar-resize-handle]') && document.querySelector('[data-testid=composer-resize-handle]') && document.querySelector('.ic-chat-messages .ic-msg'))"
    // Open the seeded topic by id: rows created in the same millisecond have no stable order.
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0&topic=${topicId}` })
    await waitFor(() => evaluate(ready), 'workbench')
    await evaluate(`localStorage.setItem('infinite-code:locale', 'zh'); localStorage.setItem('infinite-code:sidebar-rail', '0'); ${JSON.stringify(PANE_KEYS)}.forEach(k => localStorage.removeItem('infinite-code:' + k)); true`)
    await send('Page.reload', {})
    await waitFor(() => evaluate(ready), 'workbench after reset')

    // Sidebar: outside the keyed view panel, follows the pointer frame by frame, clamps at 196 / 420.
    const sbHandle = '[data-testid=sidebar-resize-handle]'
    assert.equal(await width('.ic-sidebar'), 252)
    assert.equal(await evaluate(`Boolean(document.querySelector('${sbHandle}').closest('.ic-body') && !document.querySelector('${sbHandle}').closest('.ic-view-panel'))`), true)
    const widths = []
    await drag(sbHandle, -80, 0, async () => widths.push(await width('.ic-sidebar')))
    assert.ok(widths[0] < 252 && widths.every((w, i) => i === 0 || w <= widths[i - 1]), `sidebar follows the pointer: ${widths.join(' > ')}`)
    assert.equal(await width('.ic-sidebar'), 196)
    assert.equal(await width('.ic-sb-scroll'), 196)
    assert.equal(await stored('sidebar-width'), '196')
    assert.equal(await evaluate("document.documentElement.dataset.paneResizing ?? 'none'"), 'none', 'drag cursor cleared on release')
    // #198 GitHub badge + #210 topic code both render cleanly inside the 196px sidebar with zero overflow.
    const narrowSidebarMeta = await evaluate(`({
      ghBadge: Boolean(document.querySelector('.ic-sidebar .ic-project-gh-badge')),
      topicCodes: document.querySelectorAll('.ic-sidebar .ic-topic-code').length,
      sidebarW: Math.round(document.querySelector('.ic-sidebar').getBoundingClientRect().width),
    })`)
    assert.equal(narrowSidebarMeta.ghBadge, true, '#198 GitHub badge present at 196px')
    assert.ok(narrowSidebarMeta.topicCodes > 0, '#210 topic codes present at 196px')
    await noOverflow('sidebar 196', '.ic-sidebar')
    const scope196 = await scopeReachable('sidebar 196')
    await snap('01-desktop-1440-light-zh-sidebar-196', { viewport: '1440x900', theme: 'light', locale: 'zh', sidebarW: 196 })

    // #207 Knowledge Base fixed header slots stay 0px-stable with sidebar dragged to 196px.
    const nav = label => evaluate(`document.querySelector('.ic-sidebar button.ic-rail-btn[aria-label=${JSON.stringify(label)}]').click(); true`)
    const viewSettled = (panel, extra = 'true') => `(() => {
      const p = document.querySelector(${JSON.stringify(`[data-view-panel="${panel}"]`)})
      if (!p || !(${extra})) return false
      const cs = getComputedStyle(p)
      return cs.transform === 'none' && cs.opacity === '1' && p.getAnimations().every(a => a.playState !== 'running')
    })()`
    await nav(zh['nav.knowledge'])
    await waitFor(() => evaluate(viewSettled('knowledge', "document.querySelector('[data-testid=kb-artifacts]')")), 'knowledge view settled at 196px')
    await frame()
    const measureKbTabs = () => evaluate(`(() => {
      const btns = [...document.querySelectorAll('[data-testid=kb-artifacts]')[0].closest('.ic-tab-group').querySelectorAll('.ic-tab-btn')]
      const ref = document.querySelector('[data-testid=kb-btn-refresh]')
      const r = el => { const b = el.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) } }
      return { tabs: btns.map(r), refresh: ref ? r(ref) : null, docOverflow: document.documentElement.scrollWidth - window.innerWidth }
    })()`)
    const kbMem = await measureKbTabs()
    assert.equal(kbMem.docOverflow, 0, '#207 KB no horizontal overflow at 196px sidebar')
    assert.equal(kbMem.tabs[0].t, kbMem.tabs[1].t)
    assert.equal(kbMem.tabs[1].t, kbMem.tabs[2].t)
    await evaluate("document.querySelector('[data-testid=kb-artifacts]').closest('.ic-tab-group').querySelectorAll('.ic-tab-btn')[1].click(); true")
    await waitFor(() => evaluate("Boolean(document.querySelector('[data-testid=kb-document-list]'))"), 'kb documents tab')
    await frame()
    const kbDoc = await measureKbTabs()
    assert.deepEqual(kbDoc.tabs, kbMem.tabs, '#207 KB primary tabs 0px stable at 196px sidebar')
    assert.deepEqual(kbDoc.refresh, kbMem.refresh, '#207 KB refresh slot 0px stable at 196px sidebar')
    assert.equal(await width('.ic-sidebar'), 196, 'sidebar stays 196px in Knowledge Base')
    await snap('03-desktop-1440-light-zh-kb-sidebar-196', { viewport: '1440x900', theme: 'light', locale: 'zh', sidebarW: 196 })
    recordEvidence('kbAt196', { sidebarW: 196, kbMem, kbDoc })
    await nav(zh['nav.workbench'])
    await waitFor(() => evaluate(viewSettled('workbench', ready)), 'back from knowledge to workbench')

    await drag(sbHandle, 400, 0)
    assert.equal(await width('.ic-sidebar'), 420, 'capped at 420 (1440 - 640 leaves room)')
    // #259: chat header removes TopicOwnershipPill and uses a compact icon toggle button, staying clean at 420px sidebar.
    const headerAt420 = await evaluate(`(() => {
      const pill = document.querySelector('[data-testid=chat-topic-owner]')
      const toggle = document.querySelector('[data-testid=btn-toggle-right-panel]')
      const r = toggle?.getBoundingClientRect()
      const hit = r ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null
      return {
        hasOwnerPill: Boolean(pill),
        toggleW: r ? Math.round(r.width) : 0,
        toggleHittable: Boolean(toggle && hit && toggle.contains(hit)),
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      }
    })()`)
    assert.ok(!headerAt420.hasOwnerPill && headerAt420.toggleW > 0 && headerAt420.toggleW <= 30 && headerAt420.toggleHittable && headerAt420.docOverflow <= 0, `#259 chat header at 420px sidebar: ${JSON.stringify(headerAt420)}`)
    await noOverflow('sidebar 420', '.ic-sidebar')
    await snap('02-desktop-1440-light-zh-sidebar-420-header', { viewport: '1440x900', theme: 'light', locale: 'zh', sidebarW: 420, headerAt420 })

    await drag(sbHandle, -60, 0)
    assert.equal(await width('.ic-sidebar'), 360)
    assert.equal(await stored('sidebar-width'), '360')
    await noOverflow('sidebar 360', '.ic-sidebar')

    // #188 incremental SSE state update does not disturb the resized sidebar.
    await rpc(kernel.base, 'create-topic', { title: 'SSE incremental check', projectId: '' })
    await frame()
    await frame()
    assert.equal(await width('.ic-sidebar'), 360, '#188 incremental state sync keeps sidebar width')

    // View switch: the keyed view panel remounts, the sidebar width and the handle node stay.
    await evaluate(`window.__sbHandle = document.querySelector('${sbHandle}'); true`)
    await nav(zh['nav.settings'])
    await waitFor(() => evaluate("document.querySelector('[data-view-panel]')?.dataset.viewPanel === 'settings'"), 'settings view')
    assert.equal(await width('.ic-sidebar'), 360)
    assert.equal(await evaluate(`window.__sbHandle === document.querySelector('${sbHandle}') && window.__sbHandle.isConnected`), true, 'same handle node')
    assert.equal(await evaluate("Boolean(document.querySelector('[data-testid=composer-resize-handle]'))"), false)
    await nav(zh['nav.workbench'])
    await waitFor(() => evaluate(viewSettled('workbench', ready)), 'back to the workbench')
    assert.equal(await width('.ic-sidebar'), 360)

    // Keyboard on the focused separator: ArrowRight +16, reload keeps it, double-click resets to 252px.
    await evaluate(`document.querySelector('${sbHandle}').focus(); true`)
    await pressKey('ArrowRight', { code: 'ArrowRight', keyCode: 39 })
    await waitFor(async () => (await stored('sidebar-width')) === '376', 'ArrowRight +16')

    await send('Page.reload', {})
    await waitFor(() => evaluate(ready), 'reloaded')
    assert.equal(await width('.ic-sidebar'), 376)

    // #197 modal focus + Esc does not interfere with sidebar handle; Esc on focused sidebar handle resets it.
    await evaluate("document.querySelector('[data-testid=sidebar-new-btn]').click(); true")
    await waitFor(() => evaluate("Boolean(document.querySelector('[data-testid=new-menu-todo]'))"), 'new menu')
    await evaluate("document.querySelector('[data-testid=new-menu-todo]').click(); true")
    await waitFor(() => evaluate("Boolean(document.querySelector('.ic-backdrop [role=dialog]'))"), 'create todo modal')
    await pressKey('Escape', { code: 'Escape', keyCode: 27 })
    await waitFor(() => evaluate("!document.querySelector('.ic-backdrop [role=dialog]')"), 'create todo modal closed on Esc')
    assert.equal(await width('.ic-sidebar'), 376, 'Esc closing #197 modal never resets sidebar width')
    await evaluate(`document.querySelector('${sbHandle}').focus(); true`)
    await pressKey('Escape', { code: 'Escape', keyCode: 27 })
    await waitFor(async () => (await width('.ic-sidebar')) === 252 && (await stored('sidebar-width')) === null, 'Esc on sidebar handle resets')
    // Re-nudge and verify real double-click reset too.
    await evaluate(`document.querySelector('${sbHandle}').focus(); true`)
    await pressKey('ArrowRight', { code: 'ArrowRight', keyCode: 39, modifiers: 8 }) // Shift+ArrowRight +64
    await waitFor(async () => (await stored('sidebar-width')) === '316', 'Shift+ArrowRight +64')
    await realDblClick(sbHandle)
    await waitFor(async () => (await width('.ic-sidebar')) === 252, 'double-click reset')
    assert.equal(await stored('sidebar-width'), null)
    assert.equal(await evaluate("document.querySelector('.ic-body').style.getPropertyValue('--sidebar-w')"), '')

    // Composer: drag the top edge up; the message list keeps >= 160px.
    const handle = '[data-testid=composer-resize-handle]'
    const taH = async () => Math.round((await box('.ic-composer-textarea')).h)
    const msgs = () => evaluate("document.querySelector('.ic-chat-messages').clientHeight")
    const autoH = await taH()
    await drag(handle, 0, -160)
    const tall = await taH()
    assert.ok(tall >= autoH + 150, `composer grew (${autoH} -> ${tall})`)
    assert.equal(Number(await stored('composer-height')), tall)
    const msgsTall = await msgs()
    assert.ok(msgsTall >= 160)
    await noOverflow('composer tall')
    await snap('04-desktop-1440-light-zh-composer-tall', { viewport: '1440x900', theme: 'light', locale: 'zh', composerH: tall, messagesH: msgsTall })

    // A view switch remounts the workbench; wait for the view enter animation (.ic-view-panel-anim, translateY 6px->0)
    // and restored height to settle before double-clicking the 8px-tall composer separator.
    await nav(zh['nav.agents'])
    await waitFor(() => evaluate("document.querySelector('[data-view-panel]')?.dataset.viewPanel === 'agents'"), 'agents view')
    await nav(zh['nav.workbench'])
    await waitFor(() => evaluate(viewSettled('workbench', ready)), 'workbench settled after remount')
    await waitFor(async () => (await taH()) === tall, 'height restored after the remount')

    // A typed draft leaves an inline auto-grow height: a tap keeps it, a drag is not frozen by it.
    await realDblClick(handle)
    await waitFor(async () => (await stored('composer-height')) === null, 'composer reset')
    await evaluate(`(() => {
      const ta = document.querySelector('.ic-composer-textarea')
      ta.focus()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, 'line one\\nline two\\nline three\\nline four')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      return 1
    })()`)
    await waitFor(() => evaluate("document.querySelector('.ic-composer-textarea').style.height !== ''"), 'draft auto-grow')
    const draftInline = await evaluate("document.querySelector('.ic-composer-textarea').style.height")
    const draftH = await taH()
    assert.ok(draftH > autoH + 10, `draft grew the textarea (${autoH} -> ${draftH})`)
    const hr = await box(handle)
    const hx = hr.x + hr.w / 2
    const hy = hr.y + hr.h / 2
    await mouse('mousePressed', hx, hy, { buttons: 1, clickCount: 1 })
    await frame()
    await mouse('mouseReleased', hx, hy, { buttons: 0, clickCount: 1 })
    await frame()
    assert.equal(await taH(), draftH, 'a tap keeps the draft height')
    assert.equal(await evaluate("document.querySelector('.ic-composer-textarea').style.height"), draftInline)
    assert.equal(await stored('composer-height'), null, 'a tap commits nothing')
    const samples = [draftH]
    await drag(handle, 0, -120, async () => samples.push(await taH()))
    for (let i = 1; i < samples.length; i++) assert.ok(samples[i] > samples[i - 1], `draft drag follows the pointer: ${samples.join(' -> ')}`)
    assert.equal(Number(await stored('composer-height')), await taH())
    assert.equal(await evaluate("document.querySelector('.ic-composer-textarea').style.height"), '', 'a dragged height is CSS-driven')

    // The floor holds at render time: max out, shrink the window, reload while short, grow back.
    await evaluate(`(() => {
      const ta = document.querySelector('.ic-composer-textarea')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, '')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      ta.blur()
      return 1
    })()`)
    await drag(handle, 0, -700)
    const maxH = await taH()
    const pref = await stored('composer-height')
    assert.equal(Number(pref), maxH)
    assert.ok((await msgs()) >= 160, `900 at max: ${await msgs()}`)
    const budgetFloors = {}
    for (const h of [800, 720]) {
      await viewport(1440, h)
      await waitFor(() => evaluate(`window.innerHeight === ${h}`), `viewport ${h}`)
      await frame()
      await frame()
      const got = await msgs()
      budgetFloors[h] = got
      assert.ok(got >= 160, `viewport ${h}: messages keep >= 160px (got ${got})`)
      assert.equal(await stored('composer-height'), pref, 'the stored preference is untouched')
      await noOverflow(`composer budget ${h}`)
    }
    await send('Page.reload', {})
    await waitFor(() => evaluate(ready), 'reloaded short')
    await frame()
    const reload720Msgs = await msgs()
    assert.ok(reload720Msgs >= 160, `reload at 720: ${reload720Msgs}`)
    await viewport(1440, 900)
    await waitFor(async () => Math.abs((await taH()) - maxH) <= 2, 'back to 900: the preference returns')
    await realDblClick(handle)
    await waitFor(async () => (await stored('composer-height')) === null, 'composer reset at the end')
    await assertNoPageErrors('case-a')
    recordEvidence('caseA', {
      narrowSidebarMeta,
      scope196,
      headerAt420,
      sidebarDragSamples: widths,
      composerAutoH: autoH,
      composerTall: tall,
      composerMaxH: maxH,
      budgetFloors,
      reload720Msgs,
    })
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
    flushEvidenceReport()
  }
})

renderTest('real page: drawer drag on the frame, release over the backdrop, tabs and exit keep the width, phones ignore sizes', {
  skip: !binary && !evidenceDir && 'Chromium or Chrome not found', timeout: 120000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-pane-resize-b-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const { todoId } = seed(join(root, 'data'))
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    const { frame, width, viewport, stored, mouse, pressKey, installErrorTrap, assertNoPageErrors, snap, drag, realDblClick, noOverflow, scopeReachable } = pageTools(page)
    await installErrorTrap()
    await viewport(1440, 900)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await waitFor(() => evaluate("Boolean(document.querySelector('.ic-sidebar'))"), 'app')
    await evaluate(`localStorage.setItem('infinite-code:locale', 'en'); ${JSON.stringify(PANE_KEYS)}.forEach(k => localStorage.removeItem('infinite-code:' + k)); true`)
    // English, three-digit counts, narrowest sidebar: all four scope controls stay on one line without overflowing or clipping.
    await evaluate("localStorage.setItem('infinite-code:sidebar-width', '196'); true")
    await send('Page.reload', {})
    await waitFor(async () => (await width('.ic-sidebar')) === 196 && (await evaluate("document.documentElement.lang.startsWith('en')")), 'English sidebar at 196')
    await noOverflow('English sidebar 196', '.ic-sidebar')
    const enScope196 = await scopeReachable('English sidebar 196')
    await snap('05-desktop-1440-light-en-sidebar-196', { viewport: '1440x900', theme: 'light', locale: 'en', sidebarW: 196 })
    await evaluate("localStorage.removeItem('infinite-code:sidebar-width'); true")

    const handle = '.ic-drawer > [data-testid=drawer-resize-handle]'
    const settled = "(() => { const d = document.querySelector('.ic-drawer'); return Boolean(d && d.dataset.presence === 'open' && document.querySelector('[data-testid=drawer-tab-run]') && d.getAnimations().every(a => a.playState !== 'running')) })()"
    const open = async (theme = 'light') => {
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0&todo=${todoId}` })
      await waitFor(() => evaluate(settled), 'drawer open')
    }
    await open('light')
    // The handle hangs on the frame itself, never inside the animated tab body.
    assert.equal(await evaluate(`(() => { const h = document.querySelector('[data-testid=drawer-resize-handle]'); return h.parentElement.classList.contains('ic-drawer') && !h.closest('.ic-drawer-tab-body') })()`), true)
    assert.equal(await width('.ic-drawer'), 720)
    await evaluate(`window.__frameAnims = []
      document.addEventListener('animationstart', e => { if (e.target.classList?.contains('ic-drawer')) window.__frameAnims.push(e.animationName) }, true)
      window.__drawer = document.querySelector('.ic-drawer'); true`)

    const widths = []
    await drag(handle, -300, 0, async () => widths.push(await width('.ic-drawer')))
    assert.ok(widths.every((w, i) => i === 0 || w >= widths[i - 1]) && widths.at(-1) > 720, `drawer follows the pointer: ${widths.join(' < ')}`)
    assert.equal(await width('.ic-drawer'), 1020)
    assert.equal(await stored('drawer-width'), '1020')
    await noOverflow('drawer 1020', '.ic-drawer')
    await snap('06-desktop-1440-light-en-drawer-1020', { viewport: '1440x900', theme: 'light', locale: 'en', drawerW: 1020 })

    // #197 / drawer Esc contract: Esc on focused drawer handle closes the drawer and does NOT reset its stored width.
    await evaluate(`document.querySelector('${handle}').focus(); true`)
    await pressKey('ArrowLeft', { code: 'ArrowLeft', keyCode: 37 })
    await waitFor(async () => (await stored('drawer-width')) === '1036', 'drawer ArrowLeft +16')
    await pressKey('Escape', { code: 'Escape', keyCode: 27 })
    await waitFor(() => evaluate('!document.querySelector(".ic-drawer")'), 'Esc on drawer handle closes drawer')
    assert.equal(await stored('drawer-width'), '1036', 'Esc on drawer handle keeps stored width')
    await open('light')
    assert.equal(await width('.ic-drawer'), 1036)
    await evaluate(`window.__frameAnims = []
      document.addEventListener('animationstart', e => { if (e.target.classList?.contains('ic-drawer')) window.__frameAnims.push(e.animationName) }, true)
      window.__drawer = document.querySelector('.ic-drawer'); true`)
    await evaluate(`document.querySelector('${handle}').focus(); true`)
    await pressKey('Home', { code: 'Home', keyCode: 36 })
    await waitFor(async () => (await width('.ic-drawer')) === 720 && (await stored('drawer-width')) === null, 'Home on drawer handle resets to 720')
    assert.equal(await evaluate("document.querySelector('.ic-drawer')?.dataset.presence"), 'open', 'Home keeps drawer open')

    // Released over the backdrop past the cap: the click that follows the drag must not close the drawer.
    const h = await evaluate(`(() => { const r = document.querySelector('${handle}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    await drag(handle, 100 - h.x, 0)
    assert.equal(await evaluate("document.querySelector('.ic-drawer')?.dataset.presence"), 'open', 'release over the backdrop keeps it open')
    assert.equal(await width('.ic-drawer'), 1280)
    assert.equal(await stored('drawer-width'), '1280')

    // Narrowest: the head stacks its actions, the tabs wrap, nothing leaves the drawer on any tab.
    await drag(handle, 1200, 0)
    assert.equal(await width('.ic-drawer'), 420)
    assert.equal(await evaluate("document.querySelector('.ic-drawer').classList.contains('is-narrow')"), true)
    for (let i = 0; i < 4; i++) {
      await evaluate(`document.querySelectorAll('.ic-drawer .ic-subtabs .ic-tab-btn')[${i}].click(); true`)
      await waitFor(() => evaluate("document.querySelector('.ic-drawer-tab-body')?.getAnimations().every(a => a.playState !== 'running')"), `tab ${i}`)
      await noOverflow(`drawer 420 tab ${i}`, '.ic-drawer')
    }
    assert.equal(await evaluate('window.__drawer === document.querySelector(".ic-drawer")'), true, 'same drawer frame through drags and tabs')
    assert.deepEqual(await evaluate('window.__frameAnims'), [], 'the frame never replays its enter animation')
    assert.equal(await width('.ic-drawer'), 420)

    // Exit animation: the closing frame keeps the dragged width; reopening uses it again.
    await evaluate(`window.__closing = null
      new MutationObserver((list, mo) => {
        const d = document.querySelector('.ic-drawer')
        if (d?.dataset.presence === 'closing') {
          window.__closing = { w: Math.round(d.getBoundingClientRect().width), v: d.style.getPropertyValue('--ic-drawer-w') }
          mo.disconnect()
        }
      }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['data-presence'] })
      document.querySelector('.ic-drawer .ic-modal-head button[aria-label="${en['card.closeDrawer']}"]').click(); true`)
    await waitFor(() => evaluate('!document.querySelector(".ic-drawer") && window.__closing'), 'drawer closed')
    const closingSnap = await evaluate('window.__closing')
    assert.deepEqual(closingSnap, { w: 420, v: pane.drawerWidthCss(420) })
    await open('dark')
    assert.equal(await width('.ic-drawer'), 420)
    await noOverflow('drawer 420 dark', '.ic-drawer')
    await snap('07-desktop-1440-dark-en-drawer-420-narrow', { viewport: '1440x900', theme: 'dark', locale: 'en', drawerW: 420 })
    await realDblClick(handle)
    await waitFor(async () => (await stored('drawer-width')) === null, 'double-click reset')
    assert.equal(await width('.ic-drawer'), 720)
    assert.equal(await evaluate("document.querySelector('.ic-drawer')?.dataset.presence"), 'open', 'a double-click reset keeps it open')
    // A genuine click on the backdrop still closes it.
    await mouse('mouseMoved', 60, 450, { button: 'none' })
    await mouse('mousePressed', 60, 450, { buttons: 1, clickCount: 1 })
    await mouse('mouseReleased', 60, 450, { buttons: 0, clickCount: 1 })
    await waitFor(() => evaluate('!document.querySelector(".ic-drawer")'), 'backdrop click closes')

    // 861px is still desktop: a stored 420px sidebar re-clamps to the 252px default (no wider than upstream there).
    await evaluate("localStorage.setItem('infinite-code:sidebar-width', '420'); localStorage.setItem('infinite-code:drawer-width', '1280'); localStorage.setItem('infinite-code:composer-height', '300'); true")
    await viewport(861, 900)
    await open('light')
    assert.equal(await width('.ic-sidebar'), 252)
    assert.equal(await width('.ic-drawer'), 797)
    await noOverflow('861 desktop', '.ic-drawer')
    await snap('08-desktop-861-light-en-clamped', { viewport: '861x900', theme: 'light', locale: 'en', sidebarW: 252, drawerW: 797 })

    // Phones: no handles anywhere, stored sizes ignored, nothing overflows (k165 widths).
    const phoneChecks = {}
    for (const [w, theme, locale, shotName] of [
      [390, 'dark', 'en', '09-phone-390-dark-en'],
      [360, 'light', 'zh', '10-phone-360-light-zh'],
    ]) {
      await evaluate(`localStorage.setItem('infinite-code:locale', ${JSON.stringify(locale)}); true`)
      await viewport(w, 844)
      await open(theme)
      const m = await evaluate(`(() => {
        const d = document.querySelector('.ic-drawer').getBoundingClientRect()
        return {
          handles: document.querySelectorAll('.ic-pane-resize').length,
          sidebarVar: document.querySelector('.ic-body').style.getPropertyValue('--sidebar-w'),
          custom: document.querySelector('.ic-drawer').classList.contains('has-custom-width'),
          manual: Boolean(document.querySelector('.ic-composer-box.has-manual-height')),
          right: Math.round(d.right * 10) / 10,
          width: Math.round(d.width * 10) / 10,
        }
      })()`)
      phoneChecks[w] = m
      assert.deepEqual({ handles: m.handles, sidebarVar: m.sidebarVar, custom: m.custom, manual: m.manual }, { handles: 0, sidebarVar: '', custom: false, manual: false }, `${w}px`)
      assert.ok(m.right <= w + 0.5 && m.width <= w + 0.5, `${w}px: drawer inside the viewport (${m.width} / ${m.right})`)
      await noOverflow(`${w}px drawer`, '.ic-drawer')
      await snap(shotName, { viewport: `${w}x844`, theme, locale, ...m })
    }
    await assertNoPageErrors('case-b')
    recordEvidence('caseB', {
      enScope196,
      drawerDragSamples: widths,
      closingSnap,
      desktop861: { sidebarW: 252, drawerW: 797 },
      phoneChecks,
    })
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
    flushEvidenceReport()
  }
})
