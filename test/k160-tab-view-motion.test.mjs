// @tier render @area shell board
// k160 Unified panel & top-level view switching transitions:
// - Task card detail drawer sub-tabs (overview / run / diffs / timeline) animate only tab panel content
//   with unified tokens (--motion-enter, --ease-enter, --motion-shift-sm), never replaying drawer chrome
//   or pinned alert cards and preserving .ic-modal-body > .ic-card DOM semantics.
// - Top-level view switching (workbench / agents / schedules / knowledge / quota / settings) animates
//   the entering view panel with the same tokens without breaking fixed overlays, focus, Esc, scroll,
//   or causing spurious remounts / duplicate requests when staying in the same view.
// - Strict prefers-reduced-motion: reduce static fallback for both.
// Set IC_K160_EVIDENCE=1 to write screenshots + measurements.json to evidence/k160-tab-view-motion/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import {
  fetchBounded,
  findChromium,
  freePorts,
  killOnAbort,
  launchChromium,
  openPage,
  renderTest,
  startKernel,
  stop,
  waitFor,
} from './helpers/real-render.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

/** Brace-matched block starting at the first `{` after `needle`. */
function blockAfter(src, needle) {
  const at = src.indexOf(needle)
  assert.ok(at >= 0, `missing block marker: ${needle}`)
  const open = src.indexOf('{', at)
  assert.ok(open > at, `missing opening brace after: ${needle}`)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1)
  }
  throw new Error(`unbalanced block after: ${needle}`)
}

test('k160 静态守卫：统一动效类、tokens、reduced-motion 降级与 TodoDetailDrawer / App / SettingsView 接线完整', () => {
  const tokens = read('frontend/src/styles/tokens.css')
  const css = read('frontend/src/styles/app.css')
  const distCss = read('web/dist/app.css')
  const drawerJsx = read('frontend/src/components/TodoDetailDrawer.jsx')
  const appJsx = read('frontend/src/App.jsx')
  const settingsJsx = read('frontend/src/components/SettingsView.jsx')

  // 1. Unified motion tokens in tokens.css
  assert.match(tokens, /--motion-enter:\s*220ms;/)
  assert.match(tokens, /--ease-enter:\s*cubic-bezier\(0\.16,\s*1,\s*0\.3,\s*1\);/)
  assert.match(tokens, /--motion-shift-sm:\s*6px;/)

  // 2. Unified panel & top-level view transition rules in app.css (token-only, non-looping, no transition-all)
  const k160Start = css.indexOf('/* k160 Unified panel & top-level view enter transitions')
  assert.ok(k160Start >= 0, 'missing k160 CSS comment marker')
  const k160End = css.indexOf('.ic-toast {', k160Start)
  assert.ok(k160End > k160Start, 'missing .ic-toast boundary after k160 block')
  const k160Block = css.slice(k160Start, k160End)

  assert.match(k160Block, /\.ic-view-panel\s*\{[^}]*display:\s*flex;[^}]*flex:\s*1 1 0%;[^}]*min-width:\s*0;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/)
  assert.match(k160Block, /:where\(\.ic-view-panel\)\s*>\s*\*\s*\{[^}]*flex:\s*1 1 0%;[^}]*min-width:\s*0;[^}]*min-height:\s*0;/)
  assert.match(
    k160Block,
    /\.ic-tab-panel-anim,\s*\.ic-view-panel-anim,\s*\.ic-drawer-tab-body\.ic-drawer-tab-anim\s*>\s*:not\(\[data-drawer-pinned\]\)\s*\{\s*animation:\s*ic-panel-fade var\(--motion-enter\) var\(--ease-enter\) backwards;\s*\}/,
  )
  assert.doesNotMatch(k160Block, /transition\s*:\s*all\b/i, 'must never use transition-all')
  assert.doesNotMatch(k160Block, /\binfinite\b/i, 'must not add looping animations')
  assert.doesNotMatch(k160Block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'k160 block must stay token-only without color literals')

  // 3. @keyframes ic-panel-fade uses --motion-shift-sm token
  const keyframe = blockAfter(css, '@keyframes ic-panel-fade')
  assert.match(keyframe, /0%\s*\{\s*opacity:\s*0;\s*transform:\s*translateY\(var\(--motion-shift-sm\)\);\s*\}/)
  assert.match(keyframe, /100%\s*\{\s*opacity:\s*1;\s*transform:\s*translateY\(0\);\s*\}/)

  // 4. Global reduced-motion block disables all three unified panel/view animation selectors
  const reduced = blockAfter(css, '/* Global reduced-motion contract (TONE-MOT-004)')
  assert.match(reduced, /\.ic-tab-panel-anim,/)
  assert.match(reduced, /\.ic-view-panel-anim,/)
  assert.match(reduced, /\.ic-drawer-tab-body\.ic-drawer-tab-anim\s*>\s*:not\(\[data-drawer-pinned\]\),/)
  assert.match(reduced, /animation:\s*none !important;/)

  // 5. Built dist CSS ships the unified rules
  assert.match(distCss, /\.ic-view-panel-anim/)
  assert.match(distCss, /\.ic-drawer-tab-body\.ic-drawer-tab-anim>:not\(\[data-drawer-pinned\]\)/)
  assert.match(distCss, /ic-panel-fade var\(--motion-enter\) var\(--ease-enter\) backwards/)
  assert.match(distCss, /translateY\(var\(--motion-shift-sm\)\)/)

  // 6. TodoDetailDrawer.jsx wires .ic-drawer-tab-body + .ic-drawer-tab-anim + data-drawer-tab and pins the 4 pre-tab alert cards
  assert.match(drawerJsx, /className=\{`ic-modal-body ic-drawer-tab-body\$\{drawerTabAnim \? ' ic-drawer-tab-anim' : ''\}`\}/)
  assert.match(drawerJsx, /data-drawer-tab=\{tab\}/)
  assert.match(drawerJsx, /<DecisionNotice\s[^>]*className="ic-card ic-question-card"\s+data-drawer-pinned="true"/)
  assert.match(drawerJsx, /<div className="ic-card ic-plan-card" data-drawer-pinned="true"/)
  assert.match(drawerJsx, /<div className="ic-card" data-drawer-pinned="true" data-testid="todo-stop-unconfirmed"/)
  assert.match(drawerJsx, /<div className="ic-card ic-error-block" data-drawer-pinned="true" data-testid="todo-error-block"/)
  assert.match(drawerJsx, /data-testid="drawer-tab-run"/)

  // 7. App.jsx normalizes activeView and wraps top-level views with .ic-view-panel / .ic-view-panel-anim while keeping OnboardingModal sibling
  assert.match(appJsx, /const activeView = \['workbench', 'agents', 'schedules', 'knowledge', QUOTA_VIEW_ID\]\.includes\(view\) \? view : 'settings'/)
  assert.match(appJsx, /className=\{`ic-view-panel\$\{hasSwitchedViewRef\.current \? ' ic-view-panel-anim' : ''\}`\}/)
  assert.match(appJsx, /data-view-panel=\{activeView\}/)
  assert.ok(
    appJsx.indexOf('<OnboardingModal') > appJsx.indexOf('data-view-panel={activeView}'),
    'OnboardingModal must remain a sibling after the top-level view wrapper',
  )

  // 8. SettingsView.jsx applies .ic-tab-panel-anim on sub-tab switches (without double-animating on view enter)
  assert.match(settingsJsx, /className=\{settingsTabAnim \? 'ic-tab-panel-anim' : undefined\} data-settings-panel=\{activeTab\}/)
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: isolated kernel (--no-engine) + Chromium at desktop (1440x900) and narrow (390x844).

const binary = findChromium()
const evidence = process.env.IC_K160_EVIDENCE === '1' && evidenceOut('k160-tab-view-motion')

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: '星图工坊', autoDispatch: false })
    db.createTopic({ id: 'tp-k160', projectId: 'atlas', title: '统一页签与视图切换过渡验收', autopilot: false })
    const now = Date.now()
    const card = db.createTodo({
      id: 'td-k160',
      projectId: 'atlas',
      topicId: 'tp-k160',
      title: '统一抽屉子页签与顶层视图切换过渡动画',
      phase: 'review',
      kind: 'code',
      agentId: 'agent-builder',
      branchName: 'infinite-code/k160-demo',
      spec: '验证任务卡详情抽屉的「概览 / 运行 / 差异 / 时间线」子页签切换及顶层视图切换具有统一丝滑过渡。',
      acceptance: [
        '抽屉子页签切换仅动画内容面板，不重播外框与顶部错误卡片',
        '顶层视图切换使用统一 motion tokens，不阻塞固定定位弹层',
      ],
      lastError: '上次构建提示：仅用于验证顶部固定卡片在切换页签时不重播动画。',
      diffs: [
        {
          path: 'frontend/src/styles/app.css',
          status: 'modified',
          additions: 18,
          deletions: 2,
          hunk: '@@ -14637,3 +14637,19 @@\n-.ic-tab-panel-anim {\n+.ic-tab-panel-anim,\n+.ic-view-panel-anim {\n   animation: ic-panel-fade var(--motion-enter) var(--ease-enter) backwards;\n }',
        },
        {
          path: 'frontend/src/App.jsx',
          status: 'modified',
          additions: 4,
          deletions: 1,
          hunk: '@@ -1054,1 +1054,4 @@\n+<div key={activeView} className="ic-view-panel-anim" data-view-panel={activeView}>',
        },
      ],
      diffStat: { additions: 22, deletions: 3 },
      review: {
        verdict: 'APPROVED',
        summary: '独立审查通过：动效令牌统一，reduced-motion 静态化完整。',
        reviewedAt: now - 30_000,
        headSha: 'a1b2c3d4e5f60718',
      },
      testGate: {
        exitCode: 0,
        summary: '42 passed, 0 failed',
        outputTail: 'ok 1 - k160 motion guard\n# pass 42\n# fail 0',
      },
      timeline: [
        { at: now - 180_000, event: '创建任务卡：补齐页签与视图切换过渡' },
        { at: now - 90_000, event: '完成前端过渡样式与组件接入' },
        { at: now - 30_000, event: '独立审查通过（APPROVED）' },
      ],
    })
    return { todoId: card.id }
  } finally {
    db.close()
  }
}

const VIEW_SEQUENCE = [
  { id: 'agents', label: 'Agent 团队', readyExpr: "Boolean(document.querySelector('[data-testid=agents-view]'))" },
  { id: 'schedules', label: '定时调度', readyExpr: "Boolean(document.querySelector('.ic-main .ic-page-title')?.textContent?.includes('定时调度'))" },
  { id: 'knowledge', label: '知识库', readyExpr: "Boolean(document.querySelector('[data-testid=kb-artifacts]'))" },
  { id: 'quota', label: '额度与用量', readyExpr: "Boolean(document.querySelector('[data-testid=quota-view]'))" },
  { id: 'settings', label: '设置', readyExpr: "Boolean(document.querySelector('[data-settings-panel]'))" },
  { id: 'workbench', label: '工作台', readyExpr: "Boolean(document.querySelector('[data-testid=kanban-grid]'))" },
]

const DRAWER_TABS = [
  { id: 'run', btnIndex: 1, readyExpr: "Boolean(document.querySelector('[data-testid=runlog-panel]'))", absentExpr: "!document.querySelector('[data-testid=drawer-assignees]') && !document.querySelector('.ic-diff-file')" },
  { id: 'diffs', btnIndex: 2, readyExpr: "document.querySelectorAll('.ic-drawer .ic-diff-file').length === 2", absentExpr: "!document.querySelector('[data-testid=runlog-panel]') && !document.querySelector('[data-testid=drawer-assignees]')" },
  { id: 'timeline', btnIndex: 3, readyExpr: "document.querySelectorAll('.ic-drawer .ic-queue-item').length >= 3", absentExpr: "!document.querySelector('.ic-drawer .ic-diff-file') && !document.querySelector('[data-testid=runlog-panel]')" },
  { id: 'overview', btnIndex: 0, readyExpr: "Boolean(document.querySelector('[data-testid=drawer-assignees]'))", absentExpr: "!document.querySelector('[data-testid=runlog-panel]') && !document.querySelector('.ic-drawer .ic-diff-file')" },
]

renderTest('k160 真渲染：桌面与窄屏抽屉子页签、顶层视图统一过渡，外框与顶部卡片不重播、快切无残留、弹层不被截断及 reduced-motion 静态化', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async (signal, t) => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k160-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const { todoId } = seed(join(root, 'data'))
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    const wait = expr => waitUntil(() => evaluate(expr), { label: expr, timeoutMs: 25_000, signal })

    const consoleErrors = []
    await send('Page.enable')
    await send('Runtime.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__k160Errors = []
        window.addEventListener('error', e => window.__k160Errors.push(String(e.message || e.error || 'error')))
        window.addEventListener('unhandledrejection', e => window.__k160Errors.push(String(e.reason || 'rejection')))
        window.__k160AnimStarts = []
        document.addEventListener('animationstart', e => {
          const el = e.target
          if (!(el instanceof Element)) return
          window.__k160AnimStarts.push({
            name: e.animationName,
            viewPanel: el.getAttribute('data-view-panel') || '',
            settingsPanel: el.getAttribute('data-settings-panel') || '',
            inDrawerBody: Boolean(el.parentElement?.classList?.contains('ic-drawer-tab-body')),
            drawerTab: el.parentElement?.getAttribute('data-drawer-tab') || '',
            pinned: el.hasAttribute('data-drawer-pinned'),
            isDrawerFrame: el.classList.contains('ic-drawer'),
          })
        }, true)
      })()`,
    })

    const setViewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile: width <= 860, deviceScaleFactor: width <= 860 ? 2 : 1,
    })
    const setReducedMotion = reduce => send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }],
    })
    const snap = async name => {
      if (!evidence) return
      mkdirSync(evidence, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const dispatchEsc = async () => {
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      }
    }
    const waitSettled = (selector = '[data-view-panel]') => wait(
      `(() => { const els = [...document.querySelectorAll(${JSON.stringify(selector)})]; return els.length > 0 && els.every(el => { const cs = getComputedStyle(el); return cs.transform === 'none' && cs.opacity === '1' && el.getAnimations().every(a => a.playState !== 'running') }) })()`,
    )

    const navigateTopView = async (label, mobile) => {
      if (mobile) {
        // The button renders with the phone layout, a commit after the viewport itself has changed.
        await wait("Boolean(document.querySelector('.ic-mobile-menu-btn')?.offsetHeight)")
        await evaluate("document.querySelector('.ic-mobile-menu-btn').click()")
        await wait("Boolean(document.querySelector('.ic-sidebar.open')) && Math.abs(document.querySelector('.ic-sidebar.open').getBoundingClientRect().left) < 1")
      }
      await evaluate(`document.querySelector('.ic-sb-foot [aria-label=${JSON.stringify(label)}]')?.click()`)
      if (mobile) await wait("!document.querySelector('.ic-sidebar.open')")
    }

    const report = {
      browser: (await send('Browser.getVersion')).product,
      tokens: { duration: '0.22s', timingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)', animationName: 'ic-panel-fade' },
      viewports: {},
      reducedMotion: {},
    }

    await setReducedMotion(false)
    await setViewport(1440, 900)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await wait("Boolean(document.querySelector('[data-view-panel=workbench]') && document.querySelector('[data-testid=kanban-grid]'))")
    // Initial cold boot must stay static (no spurious view-switch shift before user actually switches views)
    const coldBoot = await evaluate(`(() => {
      const panel = document.querySelector('[data-view-panel=workbench]')
      const cs = getComputedStyle(panel)
      return { hasAnimClass: panel.classList.contains('ic-view-panel-anim'), animName: cs.animationName, transform: cs.transform }
    })()`)
    assert.equal(coldBoot.hasAnimClass, false, 'cold boot must not animate as a view switch')
    assert.equal(coldBoot.animName, 'none')
    assert.equal(coldBoot.transform, 'none')
    report.coldBoot = coldBoot
    await waitSettled()

    for (const vp of [{ key: 'desktop', width: 1440, height: 900, mobile: false }, { key: 'mobile', width: 390, height: 844, mobile: true }]) {
      await setViewport(vp.width, vp.height)
      await wait(`innerWidth === ${vp.width}`)
      if (vp.mobile) {
        await wait("Boolean(document.querySelector('.ic-mobile-menu-btn')?.offsetHeight)")
      }
      const vpReport = { width: vp.width, height: vp.height, views: [], drawerTabs: [], rapidSwitch: null }

      // --- A. Top-level view transitions across all 6 views ---
      for (const v of VIEW_SEQUENCE) {
        await evaluate('window.__k160AnimStarts.length = 0')
        await navigateTopView(v.label, vp.mobile)
        await wait(`document.querySelector('[data-view-panel]')?.dataset?.viewPanel === ${JSON.stringify(v.id)} && (${v.readyExpr})`)
        await wait("window.__k160AnimStarts.some(e => e.name === 'ic-panel-fade' && e.viewPanel === " + JSON.stringify(v.id) + ')')
        const immediate = await evaluate(`(() => {
          const panels = [...document.querySelectorAll('[data-view-panel]')]
          const panel = panels[0]
          const content = document.querySelector('.ic-content')
          const cs = getComputedStyle(panel)
          return {
            panelCount: panels.length,
            viewPanel: panel.dataset.viewPanel,
            hasClass: panel.classList.contains('ic-view-panel-anim'),
            animationName: cs.animationName,
            animationDuration: cs.animationDuration,
            animationTimingFunction: cs.animationTimingFunction,
            animationIterationCount: cs.animationIterationCount,
            widthDelta: Math.abs(panel.getBoundingClientRect().width - content.getBoundingClientRect().width),
            docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            panelOverflowX: panel.scrollWidth - panel.clientWidth,
            startedCount: window.__k160AnimStarts.filter(e => e.name === 'ic-panel-fade' && e.viewPanel === ${JSON.stringify(v.id)}).length,
          }
        })()`)
        assert.equal(immediate.panelCount, 1, `${vp.key} ${v.id}: exactly 1 top-level view panel`)
        assert.equal(immediate.viewPanel, v.id)
        assert.equal(immediate.hasClass, true)
        assert.equal(immediate.animationName, 'ic-panel-fade')
        assert.equal(immediate.animationDuration, '0.22s')
        assert.equal(immediate.animationTimingFunction, 'cubic-bezier(0.16, 1, 0.3, 1)')
        assert.equal(immediate.animationIterationCount, '1')
        assert.ok(immediate.startedCount >= 1, `${vp.key} ${v.id}: ic-panel-fade animationstart fired`)
        assert.ok(immediate.widthDelta <= 1, `${vp.key} ${v.id}: panel fills .ic-content (${immediate.widthDelta}px)`)
        assert.equal(immediate.docOverflowX, 0, `${vp.key} ${v.id}: zero document horizontal overflow`)
        assert.equal(immediate.panelOverflowX, 0, `${vp.key} ${v.id}: zero panel horizontal overflow`)

        await waitSettled()
        const settled = await evaluate(`(() => {
          const panel = document.querySelector('[data-view-panel]')
          const cs = getComputedStyle(panel)
          const scrollEl = panel.querySelector('.ic-page-scroll')
          return {
            transform: cs.transform,
            opacity: cs.opacity,
            docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            scrollOverflowX: scrollEl ? scrollEl.scrollWidth - scrollEl.clientWidth : 0,
          }
        })()`)
        assert.equal(settled.transform, 'none', `${vp.key} ${v.id}: transform clears cleanly after settle`)
        assert.equal(settled.opacity, '1')
        assert.equal(settled.docOverflowX, 0)
        assert.equal(settled.scrollOverflowX, 0)

        if (v.id === 'settings') {
          await snap(`${vp.key}-01-view-settings`)
          // Staying in Settings & switching sub-tabs must NOT remount the outer top-level view wrapper or re-fetch state!
          const settingsSubtabCheck = await evaluate(`(async () => {
            const outerBefore = document.querySelector('[data-view-panel=settings]')
            const origFetch = window.fetch
            let fetchCalls = 0
            window.fetch = function(...args) { fetchCalls += 1; return origFetch.apply(this, args) }
            try {
              window.__k160AnimStarts.length = 0
              document.querySelector('[data-testid=settings-tab-projects]')?.click()
              for (let i = 0; i < 40 && !document.querySelector('[data-settings-panel=projects]'); i++) {
                await new Promise(r => setTimeout(r, 15))
              }
              await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
              const outerAfter = document.querySelector('[data-view-panel=settings]')
              const inner = document.querySelector('[data-settings-panel=projects]')
              const cs = inner ? getComputedStyle(inner) : null
              return {
                sameOuterNode: outerBefore === outerAfter,
                outerReplayed: window.__k160AnimStarts.some(e => e.viewPanel === 'settings'),
                innerAnimName: cs?.animationName || '',
                innerAnimDuration: cs?.animationDuration || '',
                innerAnimTiming: cs?.animationTimingFunction || '',
                fetchCalls,
              }
            } finally {
              window.fetch = origFetch
            }
          })()`)
          assert.equal(settingsSubtabCheck.sameOuterNode, true, `${vp.key}: settings sub-tab switch must not remount view wrapper`)
          assert.equal(settingsSubtabCheck.outerReplayed, false, `${vp.key}: outer settings view must not replay on sub-tab switch`)
          assert.equal(settingsSubtabCheck.fetchCalls, 0, `${vp.key}: settings sub-tab switch must not trigger extra data requests`)
          assert.equal(settingsSubtabCheck.innerAnimName, 'ic-panel-fade')
          assert.equal(settingsSubtabCheck.innerAnimDuration, '0.22s')
          assert.equal(settingsSubtabCheck.innerAnimTiming, 'cubic-bezier(0.16, 1, 0.3, 1)')
        }

        if (v.id === 'knowledge') await snap(`${vp.key}-02-view-knowledge`)

        if (v.id === 'quota' && !vp.mobile) {
          // Verify fixed-position modal inside top-level view still covers the full viewport (no transform trap!)
          await evaluate("document.querySelector('[data-testid=quota-add-provider], [data-testid=quota-add-first]')?.click()")
          await wait("Boolean(document.querySelector('[data-testid=quota-provider-modal]'))")
          const backdropBox = await evaluate(`(() => {
            const r = document.querySelector('.ic-backdrop').getBoundingClientRect()
            return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), vw: innerWidth, vh: innerHeight }
          })()`)
          assert.deepEqual(
            { left: backdropBox.left, top: backdropBox.top, width: backdropBox.width, height: backdropBox.height },
            { left: 0, top: 0, width: backdropBox.vw, height: backdropBox.vh },
            'fixed modal backdrop inside animated view must cover full viewport',
          )
          await dispatchEsc()
          await wait("!document.querySelector('[data-testid=quota-provider-modal]')")
          vpReport.fixedOverlayCheck = backdropBox
        }

        vpReport.views.push({ id: v.id, immediate, settled })
      }
      await snap(`${vp.key}-03-view-workbench`)

      // --- B. Task card detail drawer sub-tab transitions ---
      if (vp.mobile) {
        await evaluate("document.querySelector('[data-testid=mobile-panel-board]')?.click()")
        await wait(`Boolean(document.querySelector('[data-testid="todo-card-${todoId}"]'))`)
      }
      await evaluate(`document.querySelector('[data-testid="todo-card-${todoId}"]')?.click()`)
      await wait("Boolean(document.querySelector('.ic-drawer [data-testid=drawer-assignees]') && document.querySelector('.ic-drawer [data-testid=todo-error-block]'))")
      await wait("document.querySelector('.ic-drawer')?.getAnimations().every(a => a.playState !== 'running')")
      await waitSettled('.ic-drawer-tab-body > :not([data-drawer-pinned])')
      await evaluate('window.__k160DrawerRef = document.querySelector(".ic-drawer"); window.__k160PinnedRef = document.querySelector("[data-testid=todo-error-block]"); true')
      await snap(`${vp.key}-04-drawer-overview`)

      // Verify existing k159 selector (.ic-drawer .ic-modal-body > .ic-card) still matches!
      assert.equal(await evaluate("Boolean(document.querySelector('.ic-drawer .ic-modal-body > .ic-card'))"), true)

      for (const tab of DRAWER_TABS) {
        await evaluate('window.__k160AnimStarts.length = 0')
        await evaluate(`(() => {
          const btn = document.querySelectorAll('.ic-drawer .ic-subtabs .ic-tab-btn')[${tab.btnIndex}]
          btn.focus()
          btn.click()
        })()`)
        await wait(`document.querySelector('.ic-drawer-tab-body')?.dataset?.drawerTab === ${JSON.stringify(tab.id)} && (${tab.readyExpr}) && (${tab.absentExpr})`)
        await wait(`window.__k160AnimStarts.some(e => e.name === 'ic-panel-fade' && e.inDrawerBody && e.drawerTab === ${JSON.stringify(tab.id)})`)
        const tabMeasure = await evaluate(`(() => {
          const drawer = document.querySelector('.ic-drawer')
          const body = drawer.querySelector('.ic-drawer-tab-body')
          const btns = [...drawer.querySelectorAll('.ic-subtabs .ic-tab-btn')]
          const activeBtns = btns.filter(b => b.classList.contains('active'))
          const clickedBtn = btns[${tab.btnIndex}]
          const pinned = drawer.querySelector('[data-testid=todo-error-block]')
          const pinnedCs = getComputedStyle(pinned)
          const panels = [...body.querySelectorAll(':scope > :not([data-drawer-pinned])')]
          const styles = panels.map(el => {
            const cs = getComputedStyle(el)
            return {
              tag: el.tagName.toLowerCase(),
              animationName: cs.animationName,
              animationDuration: cs.animationDuration,
              animationTimingFunction: cs.animationTimingFunction,
              animationIterationCount: cs.animationIterationCount,
            }
          })
          return {
            sameDrawerNode: drawer === window.__k160DrawerRef,
            samePinnedNode: pinned === window.__k160PinnedRef,
            drawerFrameReplayed: window.__k160AnimStarts.some(e => e.isDrawerFrame),
            pinnedReplayed: window.__k160AnimStarts.some(e => e.pinned),
            pinnedAnimName: pinnedCs.animationName,
            activeCount: activeBtns.length,
            clickedIsActive: clickedBtn.classList.contains('active'),
            focusRetainedOnBtn: document.activeElement === clickedBtn,
            panelCount: panels.length,
            styles,
            startedCount: window.__k160AnimStarts.filter(e => e.name === 'ic-panel-fade' && e.inDrawerBody && e.drawerTab === ${JSON.stringify(tab.id)}).length,
            docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            drawerOverflowX: drawer.scrollWidth - drawer.clientWidth,
            bodyOverflowX: body.scrollWidth - body.clientWidth,
            scrolledX: [...drawer.querySelectorAll('*')].filter(e => e.scrollLeft > 0).length,
          }
        })()`)

        assert.equal(tabMeasure.sameDrawerNode, true, `${vp.key} ${tab.id}: drawer outer node unchanged`)
        assert.equal(tabMeasure.samePinnedNode, true, `${vp.key} ${tab.id}: pinned alert card node unchanged`)
        assert.equal(tabMeasure.drawerFrameReplayed, false, `${vp.key} ${tab.id}: drawer outer frame must NOT replay enter animation`)
        assert.equal(tabMeasure.pinnedReplayed, false, `${vp.key} ${tab.id}: pinned card must NOT animate on tab switch`)
        assert.equal(tabMeasure.pinnedAnimName, 'none')
        assert.equal(tabMeasure.activeCount, 1)
        assert.equal(tabMeasure.clickedIsActive, true)
        assert.equal(tabMeasure.focusRetainedOnBtn, true, `${vp.key} ${tab.id}: clicked tab button keeps focus`)
        assert.ok(tabMeasure.panelCount >= 1)
        assert.ok(tabMeasure.startedCount >= 1)
        for (const s of tabMeasure.styles) {
          assert.equal(s.animationName, 'ic-panel-fade')
          assert.equal(s.animationDuration, '0.22s')
          assert.equal(s.animationTimingFunction, 'cubic-bezier(0.16, 1, 0.3, 1)')
          assert.equal(s.animationIterationCount, '1')
        }
        assert.equal(tabMeasure.docOverflowX, 0)
        assert.equal(tabMeasure.drawerOverflowX, 0)
        assert.equal(tabMeasure.bodyOverflowX, 0)
        assert.equal(tabMeasure.scrolledX, 0)

        await waitSettled('.ic-drawer-tab-body > :not([data-drawer-pinned])')
        const settledTransforms = await evaluate(`(() => {
          const body = document.querySelector('.ic-drawer-tab-body')
          return [...body.querySelectorAll(':scope > :not([data-drawer-pinned])')].map(el => ({
            transform: getComputedStyle(el).transform,
            opacity: getComputedStyle(el).opacity,
          }))
        })()`)
        for (const st of settledTransforms) {
          assert.equal(st.transform, 'none', `${vp.key} ${tab.id}: transform clears cleanly after settle`)
          assert.equal(st.opacity, '1')
        }
        if (tab.id === 'diffs') await snap(`${vp.key}-05-drawer-diffs`)
        if (tab.id === 'timeline') await snap(`${vp.key}-06-drawer-timeline`)
        vpReport.drawerTabs.push({ id: tab.id, tabMeasure })
      }

      // 连续快切，只等目标面板挂载，不等动效结束。
      await evaluate('window.__k160AnimStarts.length = 0')
      for (const tab of [...DRAWER_TABS, DRAWER_TABS[1]]) {
        await evaluate(`document.querySelectorAll('.ic-drawer .ic-subtabs .ic-tab-btn')[${tab.btnIndex}]?.click()`)
        await wait(`document.querySelector('.ic-drawer-tab-body')?.dataset.drawerTab === '${tab.id}'`)
      }
      await wait("document.querySelector('.ic-drawer-tab-body')?.dataset?.drawerTab === 'diffs' && document.querySelectorAll('.ic-drawer .ic-diff-file').length === 2")
      await waitSettled('.ic-drawer-tab-body > :not([data-drawer-pinned])')
      const rapid = await evaluate(`(() => {
        const drawer = document.querySelector('.ic-drawer')
        const body = drawer.querySelector('.ic-drawer-tab-body')
        const activeBtns = [...drawer.querySelectorAll('.ic-subtabs .ic-tab-btn.active')]
        return {
          tab: body.dataset.drawerTab,
          activeCount: activeBtns.length,
          diffFiles: drawer.querySelectorAll('.ic-diff-file').length,
          staleOverview: Boolean(drawer.querySelector('[data-testid=drawer-assignees]')),
          staleRunlog: Boolean(drawer.querySelector('[data-testid=runlog-panel]')),
          staleTimeline: Boolean(drawer.querySelector('.ic-queue-item')),
          drawerFrameReplayed: window.__k160AnimStarts.some(e => e.isDrawerFrame),
          drawerOverflowX: drawer.scrollWidth - drawer.clientWidth,
          bodyOverflowX: body.scrollWidth - body.clientWidth,
          allTransformsCleared: [...body.querySelectorAll(':scope > :not([data-drawer-pinned])')].every(el => getComputedStyle(el).transform === 'none'),
        }
      })()`)
      assert.equal(rapid.tab, 'diffs')
      assert.equal(rapid.activeCount, 1)
      assert.equal(rapid.diffFiles, 2)
      assert.equal(rapid.staleOverview, false)
      assert.equal(rapid.staleRunlog, false)
      assert.equal(rapid.staleTimeline, false)
      assert.equal(rapid.drawerFrameReplayed, false)
      assert.equal(rapid.drawerOverflowX, 0)
      assert.equal(rapid.bodyOverflowX, 0)
      assert.equal(rapid.allTransformsCleared, true)
      vpReport.rapidSwitch = rapid

      // Esc closes drawer cleanly
      await dispatchEsc()
      await wait("!document.querySelector('.ic-drawer')")
      report.viewports[vp.key] = vpReport
    }

    // --- D. Reduced-motion static fallback (desktop & narrow) ---
    await setReducedMotion(true)
    await wait("matchMedia('(prefers-reduced-motion: reduce)').matches")

    for (const vp of [{ key: 'desktop', width: 1440, height: 900, mobile: false }, { key: 'mobile', width: 390, height: 844, mobile: true }]) {
      await setViewport(vp.width, vp.height)
      await wait(`innerWidth === ${vp.width}`)
      await evaluate('window.__k160AnimStarts.length = 0')

      // View switches & settings sub-tab switch under reduced-motion
      await navigateTopView('设置', vp.mobile)
      await wait("document.querySelector('[data-view-panel]')?.dataset?.viewPanel === 'settings'")
      await evaluate("document.querySelector('[data-testid=settings-tab-projects]')?.click()")
      await wait("Boolean(document.querySelector('[data-settings-panel=projects].ic-tab-panel-anim'))")
      const rmSettings = await evaluate(`(() => {
        const panel = document.querySelector('[data-view-panel=settings]')
        const inner = document.querySelector('[data-settings-panel=projects]')
        return {
          outerHasClass: panel.classList.contains('ic-view-panel-anim'),
          outerAnim: getComputedStyle(panel).animationName,
          outerTransform: getComputedStyle(panel).transform,
          innerHasClass: inner.classList.contains('ic-tab-panel-anim'),
          innerAnim: getComputedStyle(inner).animationName,
          innerTransform: getComputedStyle(inner).transform,
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        }
      })()`)
      assert.equal(rmSettings.outerHasClass, true)
      assert.equal(rmSettings.outerAnim, 'none')
      assert.equal(rmSettings.outerTransform, 'none')
      assert.equal(rmSettings.innerHasClass, true)
      assert.equal(rmSettings.innerAnim, 'none')
      assert.equal(rmSettings.innerTransform, 'none')
      assert.equal(rmSettings.docOverflowX, 0)

      await navigateTopView('工作台', vp.mobile)
      await wait("document.querySelector('[data-view-panel]')?.dataset?.viewPanel === 'workbench' && Boolean(document.querySelector('[data-testid=kanban-grid]'))")

      // Drawer sub-tab switches under reduced-motion
      if (vp.mobile) {
        await evaluate("document.querySelector('[data-testid=mobile-panel-board]')?.click()")
        await wait(`Boolean(document.querySelector('[data-testid="todo-card-${todoId}"]'))`)
      }
      await evaluate(`document.querySelector('[data-testid="todo-card-${todoId}"]')?.click()`)
      await wait("Boolean(document.querySelector('.ic-drawer [data-testid=drawer-assignees]'))")

      const rmTabs = []
      for (const tab of DRAWER_TABS) {
        await evaluate(`document.querySelectorAll('.ic-drawer .ic-subtabs .ic-tab-btn')[${tab.btnIndex}]?.click()`)
        await wait(`document.querySelector('.ic-drawer-tab-body')?.dataset?.drawerTab === ${JSON.stringify(tab.id)} && (${tab.readyExpr})`)
        const m = await evaluate(`(() => {
          const body = document.querySelector('.ic-drawer-tab-body')
          const children = [...body.querySelectorAll(':scope > :not([data-drawer-pinned])')]
          return {
            tab: body.dataset.drawerTab,
            anims: children.map(el => getComputedStyle(el).animationName),
            transforms: children.map(el => getComputedStyle(el).transform),
          }
        })()`)
        assert.ok(m.anims.length >= 1 && m.anims.every(a => a === 'none'), `${vp.key} reduced-motion ${tab.id}: animationName must be none`)
        assert.ok(m.transforms.every(tr => tr === 'none'), `${vp.key} reduced-motion ${tab.id}: transform must be none`)
        rmTabs.push(m)
      }
      if (vp.key === 'desktop') await snap('desktop-07-reduced-motion-drawer')

      const rmPanelFadeStarts = await evaluate("window.__k160AnimStarts.filter(e => e.name === 'ic-panel-fade').length")
      assert.equal(rmPanelFadeStarts, 0, `${vp.key} reduced-motion: zero ic-panel-fade animations started`)
      await dispatchEsc()
      await wait("!document.querySelector('.ic-drawer')")
      report.reducedMotion[vp.key] = { settings: rmSettings, drawerTabs: rmTabs, panelFadeStarts: rmPanelFadeStarts }
    }

    const pageErrors = await evaluate('window.__k160Errors')
    assert.deepEqual(pageErrors, [], 'zero uncaught browser errors')
    assert.deepEqual(consoleErrors, [])
    report.pageErrors = pageErrors

    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      writeFileSync(join(evidence, 'measurements.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } catch (err) {
    if (page) {
      t.diagnostic(await page.evaluate('JSON.stringify({ view: document.querySelector("[data-view-panel]")?.dataset?.viewPanel, tab: document.querySelector(".ic-drawer-tab-body")?.dataset?.drawerTab, errors: window.__k160Errors, anims: window.__k160AnimStarts?.slice(-10) })').catch(() => ''))
    }
    throw err
  } finally {
    unwatch()
    page?.close()
    await Promise.all([stop(browser?.proc), stop(kernel?.proc)])
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    removeTempRoot(root)
  }
})
