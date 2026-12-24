// @tier render @area settings
// k173 Settings -> Advanced sticky section nav mobile clipping & auto-reveal tests:
// - Pure math tests for edge fade flags and active-item horizontal scroll positioning
// - Static guard for token-driven edge fades (zero color literals, zero transition-all,
//   reduced-motion coverage, focus & scroll wiring)
// - Real render matrix across desktop 1440 and mobile 390/360 (zh & en, light & dark):
//   * k84-clip-judge visibility/clickability assertions for nav links
//   * Auto-scroll active nav link into >=90% visible & clickable area on page scroll,
//     anchor click, and keyboard focus
//   * Edge fade appearance matches theme surface token without blocking clicks or active text
//   * Anchor click scrolls target section to 0-40px below sticky nav and highlights clicked section
// Set IC_K173_EVIDENCE=1 to write screenshots + report.json to evidence/k173-adv-nav-clip/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  computeAdvNavEdges,
  computeAdvNavScrollLeft,
} from '../frontend/src/lib/settings-view.js'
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
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const CLIP_JUDGE = read('test/helpers/k84-clip-judge.js')
const quiet = { info() {}, warn() {}, error() {} }

function makeFakeRuntime() {
  return {
    createSession: () => ({ id: 'sess-1' }),
    getSession: () => null,
    setSessionModelConfig() {},
    run: () => ({ run_id: 'run-1' }),
    isRunning: () => false,
    async stop() { return { ok: true } },
    messages: () => ({ messages: [] }),
    listSessions: () => [],
  }
}

test('k173 纯函数：横向溢出渐隐判定与高亮项自动滚入计算（含左右渐隐安全边距与极窄边界）', () => {
  // No horizontal overflow -> neither edge fade shows
  assert.deepEqual(computeAdvNavEdges({ scrollLeft: 0, clientWidth: 366, scrollWidth: 366 }), { left: false, right: false })
  assert.deepEqual(computeAdvNavEdges({ scrollLeft: 0, clientWidth: 336, scrollWidth: 337 }), { left: false, right: false })

  // Overflow at left edge -> right fade only
  assert.deepEqual(computeAdvNavEdges({ scrollLeft: 0, clientWidth: 336, scrollWidth: 400 }), { left: false, right: true })
  // Overflow in middle -> both fades
  assert.deepEqual(computeAdvNavEdges({ scrollLeft: 30, clientWidth: 336, scrollWidth: 400 }), { left: true, right: true })
  // Overflow at right edge -> left fade only
  assert.deepEqual(computeAdvNavEdges({ scrollLeft: 64, clientWidth: 336, scrollWidth: 400 }), { left: true, right: false })

  // No overflow -> always scrollLeft = 0
  assert.equal(computeAdvNavScrollLeft({ scrollLeft: 0, clientWidth: 960, scrollWidth: 960, itemLeft: 300, itemWidth: 90 }), 0)

  // Already inside safe visible area -> keep scrollLeft unchanged
  assert.equal(computeAdvNavScrollLeft({ scrollLeft: 0, clientWidth: 336, scrollWidth: 400, itemLeft: 2, itemWidth: 74 }), 0)
  assert.equal(computeAdvNavScrollLeft({ scrollLeft: 0, clientWidth: 336, scrollWidth: 400, itemLeft: 80, itemWidth: 118 }), 0)

  // Clipped last item ("Diagnostics") -> scroll cleanly to right end so item is 100% visible
  assert.equal(computeAdvNavScrollLeft({ scrollLeft: 0, clientWidth: 336, scrollWidth: 400, itemLeft: 312, itemWidth: 88 }), 64)

  // Middle item protruding into right fade zone -> scroll enough to clear right edgePad (24px)
  assert.equal(computeAdvNavScrollLeft({ scrollLeft: 0, clientWidth: 336, scrollWidth: 450, itemLeft: 210, itemWidth: 114 }), 12)

  // From right end, revealing first item ("Overview") snaps back to 0
  assert.equal(computeAdvNavScrollLeft({ scrollLeft: 64, clientWidth: 336, scrollWidth: 400, itemLeft: 2, itemWidth: 74 }), 0)

  // From right end, revealing second item clears left edgePad (24px)
  assert.equal(computeAdvNavScrollLeft({ scrollLeft: 64, clientWidth: 336, scrollWidth: 400, itemLeft: 80, itemWidth: 118 }), 56)

  // Item wider than viewport clamps cleanly to itemLeft within [0, maxScroll]
  assert.equal(computeAdvNavScrollLeft({ scrollLeft: 0, clientWidth: 100, scrollWidth: 300, itemLeft: 120, itemWidth: 140 }), 120)
})

test('k173 静态守卫：渐隐提示 100% token 驱动、零循环动画、reduced-motion 覆盖、dist 同步且组件接线完整', () => {
  const css = read('frontend/src/styles/app.css')
  const distCss = read('web/dist/app.css')
  const jsx = read('frontend/src/components/SettingsView.jsx')

  const k166Start = css.indexOf('/* ==========================================================================\n * k166 Settings advanced & diagnostics')
  const reducedStart = css.indexOf('/* Global reduced-motion contract')
  const k81Start = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(k166Start > 0 && reducedStart > k166Start && k81Start > reducedStart)

  const block = css.slice(k166Start, reducedStart)
  const reducedBlock = css.slice(reducedStart, k81Start)

  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'zero color literals in k166/k173 CSS block')
  assert.doesNotMatch(block, /transition\s*:\s*all\b/i, 'zero transition: all')
  assert.doesNotMatch(block, /@keyframes|animation\s*:/i, 'no loop animation introduced')
  assert.match(block, /\.ic-adv-nav::before,\s*\.ic-adv-nav::after\s*\{[^}]*pointer-events:\s*none;/)
  assert.match(block, /\.ic-adv-nav::before\s*\{[^}]*linear-gradient\(to right,\s*var\(--surface-canvas\)/)
  assert.match(block, /\.ic-adv-nav::after\s*\{[^}]*linear-gradient\(to left,\s*var\(--surface-canvas\)/)
  assert.match(block, /\.ic-adv-nav\.has-more-left::before,\s*\.ic-adv-nav\.has-more-right::after\s*\{[^}]*opacity:\s*1;/)
  assert.match(block, /\.ic-adv-nav-track\s*\{[^}]*overflow-x:\s*auto;[^}]*overscroll-behavior-x:\s*contain;/)

  assert.match(reducedBlock, /\.ic-adv-nav::before,/)
  assert.match(reducedBlock, /\.ic-adv-nav::after,/)
  assert.match(reducedBlock, /\.ic-adv-nav-link,/)

  assert.match(distCss, /\.ic-adv-nav-track\{/)
  assert.match(distCss, /\.ic-adv-nav\.has-more-right::?after\{/)

  // Component wiring
  assert.match(jsx, /computeAdvNavEdges/)
  assert.match(jsx, /computeAdvNavScrollLeft/)
  assert.match(jsx, /data-testid="settings-adv-nav"/)
  assert.match(jsx, /data-testid="settings-adv-nav-track"/)
  assert.match(jsx, /has-more-left/)
  assert.match(jsx, /has-more-right/)
  assert.match(jsx, /onFocus=\{[^}]*revealAdvNavItem\(sec\.id\)/)
  assert.match(jsx, /jumpLockRef/)
})

const binary = findChromium()
const evidence = process.env.IC_K173_EVIDENCE === '1' && evidenceOut('k173-adv-nav-clip')

async function seedDemoData(dataDir, workspaceDir) {
  const now = Date.now()
  const demoRepo = join(workspaceDir, 'demo-repo')
  const sampleSkills = [
    ['release-checklist', 'Pre-release verification steps for web builds'],
    ['ui-audit', 'Responsive layout and contrast audit for desktop and mobile'],
  ]
  for (const [name, desc] of sampleSkills) {
    const dir = join(demoRepo, '.agents', 'skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n`)
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: demoRepo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'demo@example.com'], { cwd: demoRepo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Demo'], { cwd: demoRepo, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: demoRepo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'seed demo skills'], { cwd: demoRepo, stdio: 'ignore' })

  const engine = createCoreEngine({
    dataDir, workspaceDir, runtime: makeFakeRuntime(), adapters: new Map(), log: quiet,
    clock: () => now, startupRecovery: false, drainOnStartup: false,
  })
  try {
    const db = engine.db
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({
      id: 'proj-00000000', name: 'demo-workbench', displayName: '示例工作台',
      repoPath: demoRepo, defaultBranch: 'main', autoDispatch: false,
    })
    db.saveMemory({ scope: 'global', category: 'preference', title: '界面简洁原则', content: '优先分区与折叠' })
    for (let i = 0; i < 4; i++) {
      db.db.prepare('INSERT INTO wake_log (id, topic_id, todo_id, trigger, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(`wk-${i}`, 'tp-1', '', 'build_done', `示例唤醒记录 #${i + 1}`, now - (i + 1) * 600_000)
    }
    const ins = db.db.prepare(`INSERT INTO quota_providers (id, provider, label, harness, auth_mode, credential_path, api_key, base_url, enabled, status_json, last_checked_at, created_at, updated_at)
      VALUES (?, ?, ?, '', 'native', '', '', '', 1, ?, ?, ?, ?)`)
    ins.run('qp-demo-1', 'codex', 'Codex 订阅', JSON.stringify({ status: 'ok', windows: [{ name: '5h', remainingPct: 82 }], checkedAt: now }), now, now, now)
    await engine.orchestrator.tickMaintenance(now)
  } finally {
    engine.dispose()
  }
}

const measureNavExpr = `(() => {
  const nav = document.querySelector('[data-testid="settings-adv-nav"]')
  const track = document.querySelector('[data-testid="settings-adv-nav-track"]')
  const navRect = nav.getBoundingClientRect()
  const navBg = getComputedStyle(nav).backgroundColor
  const beforeCs = getComputedStyle(nav, '::before')
  const afterCs = getComputedStyle(nav, '::after')
  const judge = (${CLIP_JUDGE})('[data-testid="settings-adv-nav"]', 'a.ic-adv-nav-link')
  const links = [...track.querySelectorAll('a.ic-adv-nav-link')].map(a => {
    const r = a.getBoundingClientRect()
    const visLeft = Math.max(r.left, navRect.left)
    const visRight = Math.min(r.right, navRect.right)
    const visW = Math.max(0, visRight - visLeft)
    const ji = judge.items.find(i => i.testid === a.getAttribute('data-testid'))
    return {
      testid: a.getAttribute('data-testid'),
      text: a.textContent.trim(),
      active: a.classList.contains('is-active'),
      ariaCurrent: a.getAttribute('aria-current'),
      left: Math.round(r.left),
      right: Math.round(r.right),
      width: Math.round(r.width),
      height: Math.round(r.height),
      clippedPx: Math.round(Math.max(0, r.width - visW)),
      visibleRatio: r.width > 0 ? Number((visW / r.width).toFixed(3)) : 0,
      clipped: ji ? ji.clipped : true,
      silentlyClipped: ji ? ji.silentlyClipped : true,
      firstClipper: ji ? (ji.clippedBy[0] || null) : null,
      clickable: ji ? ji.clickable : false,
    }
  })
  const active = links.find(l => l.active) || null
  return {
    navWidth: Math.round(navRect.width),
    navHeight: Math.round(navRect.height),
    navBg,
    trackClientWidth: track.clientWidth,
    trackScrollWidth: track.scrollWidth,
    trackScrollLeft: Math.round(track.scrollLeft),
    hasMoreLeft: nav.classList.contains('has-more-left'),
    hasMoreRight: nav.classList.contains('has-more-right'),
    beforeFade: { opacity: beforeCs.opacity, pointerEvents: beforeCs.pointerEvents, bg: beforeCs.backgroundImage },
    afterFade: { opacity: afterCs.opacity, pointerEvents: afterCs.pointerEvents, bg: afterCs.backgroundImage },
    activeTestId: active?.testid || null,
    activeVisibleRatio: active?.visibleRatio ?? 0,
    activeClipped: active?.clipped ?? true,
    activeSilentlyClipped: active?.silentlyClipped ?? true,
    activeClickable: active?.clickable ?? false,
    clippedCount: judge.clippedCount,
    silentlyClippedCount: judge.silentlyClippedCount,
    links,
    errors: [...(window.__k173Errors || [])],
  }
})()`

renderTest('k173 真渲染：中英文 360/390/1440（明暗一致）导航渐隐提示、高亮自动滚入可见、焦点露出与点击滚到位', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k173-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    await seedDemoData(join(root, 'data'), join(root, 'ws'))
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 10_000, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__k173Errors = []
        const origErr = console.error.bind(console)
        console.error = (...args) => { window.__k173Errors.push('console:' + args.map(String).join(' ')); origErr(...args) }
        window.addEventListener('error', e => window.__k173Errors.push('pageerror:' + (e.message || String(e.error || ''))))
        window.addEventListener('unhandledrejection', e => window.__k173Errors.push('rejection:' + String(e.reason || '')))
      })()`,
    })
    if (evidence) mkdirSync(join(evidence, 'after'), { recursive: true })

    const setViewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: width <= 860 ? 2 : 1, mobile: width <= 860,
    })
    const setReducedMotion = reduce => send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }],
    })
    const snap = async name => {
      if (!evidence) return
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, 'after', `${name}.png`), Buffer.from(data, 'base64'))
    }

    const cases = [
      { name: 'mobile-360-en-dark', width: 360, height: 740, locale: 'en', theme: 'dark', expectOverflow: true, shot: true },
      { name: 'mobile-360-en-light', width: 360, height: 740, locale: 'en', theme: 'light', expectOverflow: true, shot: true },
      { name: 'mobile-390-en-light', width: 390, height: 844, locale: 'en', theme: 'light', expectOverflow: true, shot: true },
      { name: 'mobile-390-en-dark', width: 390, height: 844, locale: 'en', theme: 'dark', expectOverflow: true, shot: false },
      { name: 'mobile-360-zh-dark', width: 360, height: 740, locale: 'zh', theme: 'dark', expectOverflow: false, shot: true },
      { name: 'mobile-390-zh-light', width: 390, height: 844, locale: 'zh', theme: 'light', expectOverflow: false, shot: true },
      { name: 'desktop-1440-en-dark', width: 1440, height: 900, locale: 'en', theme: 'dark', expectOverflow: false, shot: true },
      { name: 'desktop-1440-zh-light', width: 1440, height: 900, locale: 'zh', theme: 'light', expectOverflow: false, shot: true },
    ]

    const report = {
      browser: (await send('Browser.getVersion')).product,
      kernel: 'main.mjs --no-engine',
      cases: [],
      focusReveal: null,
      smoothClick: null,
    }

    const beforeMetricsPath = evidence && join(evidence, 'before', 'before-metrics.json')
    const beforeByName = new Map()
    if (beforeMetricsPath && existsSync(beforeMetricsPath)) {
      const beforeJson = JSON.parse(readFileSync(beforeMetricsPath, 'utf8'))
      for (const item of beforeJson.cases || []) beforeByName.set(item.name, item)
    }

    for (const c of cases) {
      await setReducedMotion(false)
      await setViewport(c.width, c.height)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${c.theme}&welcome=0` })
      await waitFor(() => evaluate('!!document.querySelector(".ic-topbar")'), 10_000, 'shell')
      await evaluate(`localStorage.setItem('infinite-code:locale', '${c.locale}'); true`)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${c.theme}&welcome=0` })
      await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${c.theme}' && document.documentElement.lang.startsWith('${c.locale}')`), 10_000, 'theme/locale')

      const navLabel = c.locale === 'zh' ? '设置' : 'Settings'
      if (c.width <= 860) {
        await waitFor(() => evaluate('!!document.querySelector(".ic-mobile-menu-btn")'), 10_000, 'mobile btn')
        await evaluate('document.querySelector(".ic-mobile-menu-btn").click(); true')
        await waitFor(() => evaluate('!!document.querySelector(".ic-sidebar.open")'), 10_000, 'drawer')
      }
      await waitFor(() => evaluate(`!!document.querySelector('nav.ic-sb-foot button[aria-label="${navLabel}"]')`), 10_000, 'settings nav')
      await evaluate(`document.querySelector('nav.ic-sb-foot button[aria-label="${navLabel}"]').click(); true`)
      await waitFor(() => evaluate('!!document.querySelector(".ic-settings-adv-tab")'), 10_000, 'adv tab')
      await evaluate('document.querySelector(".ic-settings-adv-tab").click(); true')
      await waitFor(() => evaluate(`
        !!document.querySelector('[data-testid="settings-adv-nav-track"]')
        && !!document.querySelector('[data-testid="diagnostics-view"]')
        && !!document.querySelector('[data-testid="settings-quota-summary-row"]')
        && !document.querySelector('[data-testid="settings-quota-summary-row"]').innerText.includes('加载')
        && !document.querySelector('[data-testid="settings-quota-summary-row"]').innerText.includes('Loading')
        && (${c.width > 860} || (document.querySelector('.ic-sidebar')?.getBoundingClientRect().right ?? 0) <= 1)
        && (${!c.expectOverflow} || (document.querySelector('[data-testid="settings-adv-nav"]').classList.contains('has-more-right') && Number(getComputedStyle(document.querySelector('[data-testid="settings-adv-nav"]'), '::after').opacity) >= 0.95))
      `), 10_000, `adv ready ${c.name}`)

      const topNav = await evaluate(measureNavExpr)
      assert.deepEqual(topNav.errors, [], `${c.name} top runtime errors`)
      assert.equal(topNav.activeTestId, 'adv-nav-overview', `${c.name} top active overview`)
      assert.ok(topNav.activeVisibleRatio >= 0.9, `${c.name} top active >=90% visible (${topNav.activeVisibleRatio})`)
      assert.equal(topNav.activeClipped, false, `${c.name} top active unclipped`)
      assert.equal(topNav.activeSilentlyClipped, false, `${c.name} top active not silently clipped`)
      assert.equal(topNav.activeClickable, true, `${c.name} top active clickable`)
      assert.equal(topNav.afterFade.pointerEvents, 'none', `${c.name} right fade pointer-events none`)
      assert.equal(topNav.beforeFade.pointerEvents, 'none', `${c.name} left fade pointer-events none`)
      assert.ok(topNav.afterFade.bg.includes(topNav.navBg), `${c.name} right fade uses theme surface token (${topNav.navBg})`)
      assert.ok(topNav.beforeFade.bg.includes(topNav.navBg), `${c.name} left fade uses theme surface token (${topNav.navBg})`)
      if (c.expectOverflow) {
        assert.equal(topNav.hasMoreRight, true, `${c.name} top shows right overflow fade`)
        assert.equal(topNav.hasMoreLeft, false, `${c.name} top hides left fade`)
        assert.ok(Number(topNav.afterFade.opacity) >= 0.95, `${c.name} right fade visible (opacity=${topNav.afterFade.opacity})`)
        assert.ok(Number(topNav.beforeFade.opacity) <= 0.05, `${c.name} left fade hidden (opacity=${topNav.beforeFade.opacity})`)
        for (const l of topNav.links.filter(x => x.clipped)) {
          assert.equal(l.firstClipper?.silent, false, `${c.name} ${l.testid} clipped only by scrollable nav track`)
          assert.equal(l.firstClipper?.overflowX, 'auto', `${c.name} ${l.testid} first clipper is auto-scrollable track`)
        }
      } else {
        assert.equal(topNav.hasMoreRight, false, `${c.name} no right fade when all items fit`)
        assert.equal(topNav.hasMoreLeft, false, `${c.name} no left fade when all items fit`)
        assert.ok(Number(topNav.afterFade.opacity) <= 0.05, `${c.name} right fade hidden when all items fit`)
        assert.ok(Number(topNav.beforeFade.opacity) <= 0.05, `${c.name} left fade hidden when all items fit`)
        assert.equal(topNav.clippedCount, 0, `${c.name} all 4 links unclipped`)
        assert.equal(topNav.silentlyClippedCount, 0, `${c.name} zero silent clip when all items fit`)
        assert.ok(topNav.links.every(l => l.visibleRatio >= 0.99 && l.clickable), `${c.name} all 4 links 100% visible & clickable`)
      }
      if (c.shot) await snap(`${c.name}-top`)

      // Keyboard focus reveal test on narrowest English viewport before scrolling down
      if (c.name === 'mobile-360-en-dark') {
        await send('Page.bringToFront')
        await evaluate('document.querySelector("[data-testid=adv-nav-diagnostics]").focus(); true')
        await waitFor(() => evaluate(`(() => {
          const m = ${measureNavExpr}
          const d = m.links.find(l => l.testid === 'adv-nav-diagnostics')
          return Boolean(d && d.visibleRatio >= 0.9 && !d.clipped && d.clickable)
        })()`), 5_000, 'focus reveal diagnostics')
        report.focusReveal = await evaluate(`(() => {
          const m = ${measureNavExpr}
          const d = m.links.find(l => l.testid === 'adv-nav-diagnostics')
          return { trackScrollLeft: m.trackScrollLeft, hasMoreLeft: m.hasMoreLeft, hasMoreRight: m.hasMoreRight, diagVisibleRatio: d.visibleRatio, diagClickable: d.clickable }
        })()`)
        // Return track to left edge before testing scroll-driven auto-reveal
        await evaluate('document.querySelector("[data-testid=adv-nav-overview]").focus(); true')
        await waitFor(() => evaluate('document.querySelector("[data-testid=settings-adv-nav-track]").scrollLeft <= 2'), 5_000, 'focus back overview')
      }

      // Scroll page to diagnostics -> active nav auto-reveals >=90%, unclipped, clickable
      await evaluate('document.getElementById("adv-diagnostics")?.scrollIntoView({ block: "start", behavior: "instant" }); true')
      await waitFor(() => evaluate(`(() => {
        const m = ${measureNavExpr}
        return m.activeTestId === 'adv-nav-diagnostics' && m.activeVisibleRatio >= 0.9 && !m.activeClipped && m.activeClickable
      })()`), 5_000, `${c.name} scroll to diagnostics auto-reveal`)
      // Wait for edge fades to settle after smooth nav scroll completes
      if (c.expectOverflow) {
        await waitFor(() => evaluate(`(() => {
          const nav = document.querySelector('[data-testid="settings-adv-nav"]')
          return nav.classList.contains('has-more-left') && !nav.classList.contains('has-more-right')
        })()`), 5_000, `${c.name} edge fades flipped at diagnostics`)
      }
      const diagNav = await evaluate(measureNavExpr)
      assert.equal(diagNav.activeTestId, 'adv-nav-diagnostics', `${c.name} diag active`)
      assert.ok(diagNav.activeVisibleRatio >= 0.9, `${c.name} diag active >=90% visible`)
      assert.equal(diagNav.activeClipped, false, `${c.name} diag active unclipped`)
      assert.equal(diagNav.activeClickable, true, `${c.name} diag active clickable`)
      if (c.shot) await snap(`${c.name}-diag`)

      // Smooth-scroll click test (non-reduced motion) on narrowest English viewport:
      // scroll back to top first, verify overview auto-reveals, then click diagnostics and confirm smooth scroll lands cleanly.
      if (c.name === 'mobile-360-en-dark') {
        await evaluate('document.querySelector(".ic-page-scroll").scrollTop = 0; true')
        await waitFor(() => evaluate(`(() => {
          const m = ${measureNavExpr}
          return m.activeTestId === 'adv-nav-overview' && m.activeVisibleRatio >= 0.9 && !m.activeClipped && m.activeClickable && m.trackScrollLeft <= 2
        })()`), 5_000, 'scroll back to top reveals overview')
        await evaluate('document.querySelector("[data-testid=adv-nav-diagnostics]").click(); true')
        await waitFor(() => evaluate(`(() => {
          const nav = document.querySelector('[data-testid="settings-adv-nav"]')
          const target = document.getElementById('adv-diagnostics')
          const m = ${measureNavExpr}
          const dy = Math.round(target.getBoundingClientRect().top - nav.getBoundingClientRect().bottom)
          return m.activeTestId === 'adv-nav-diagnostics' && m.activeVisibleRatio >= 0.9 && !m.activeClipped && m.activeClickable && dy >= 0 && dy <= 40
        })()`), 6_000, 'smooth click diagnostics lands cleanly')
        report.smoothClick = await evaluate(`(() => {
          const nav = document.querySelector('[data-testid="settings-adv-nav"]')
          const target = document.getElementById('adv-diagnostics')
          const m = ${measureNavExpr}
          return {
            activeTestId: m.activeTestId,
            activeVisibleRatio: m.activeVisibleRatio,
            activeClickable: m.activeClickable,
            secTopMinusNavBottom: Math.round(target.getBoundingClientRect().top - nav.getBoundingClientRect().bottom),
            trackScrollLeft: m.trackScrollLeft,
          }
        })()`)
      }

      // Click every anchor link and verify:
      // 1) target section top lands 0-40px below sticky nav bottom
      // 2) highlighted nav link matches clicked section (aria-current="location" & .is-active)
      // 3) highlighted nav link is >=90% visible, unclipped & clickable
      await setReducedMotion(true)
      await evaluate('document.querySelector(".ic-page-scroll").scrollTop = 0; true')
      await waitFor(() => evaluate(`(${measureNavExpr}).activeTestId === 'adv-nav-overview'`), 5_000, `${c.name} reset overview`)

      const clicks = []
      for (const sec of ['config', 'storage', 'diagnostics', 'overview']) {
        await evaluate(`document.querySelector('[data-testid="adv-nav-${sec}"]').click(); true`)
        await waitFor(() => evaluate(`(() => {
          const nav = document.querySelector('[data-testid="settings-adv-nav"]')
          const target = document.getElementById('adv-${sec}')
          const m = ${measureNavExpr}
          const dy = Math.round(target.getBoundingClientRect().top - nav.getBoundingClientRect().bottom)
          return m.activeTestId === 'adv-nav-${sec}'
            && m.activeVisibleRatio >= 0.9
            && !m.activeClipped
            && m.activeClickable
            && dy >= 0
            && dy <= 40
        })()`), 5_000, `${c.name} click ${sec} lands & reveals`)

        const snapClick = await evaluate(`(() => {
          const nav = document.querySelector('[data-testid="settings-adv-nav"]')
          const target = document.getElementById('adv-${sec}')
          const active = nav.querySelector('a.is-active')
          const m = ${measureNavExpr}
          return {
            clicked: '${sec}',
            activeTestId: m.activeTestId,
            ariaCurrent: active?.getAttribute('aria-current') || null,
            secTopMinusNavBottom: Math.round(target.getBoundingClientRect().top - nav.getBoundingClientRect().bottom),
            trackScrollLeft: m.trackScrollLeft,
            hasMoreLeft: m.hasMoreLeft,
            hasMoreRight: m.hasMoreRight,
            activeVisibleRatio: m.activeVisibleRatio,
            activeClipped: m.activeClipped,
            activeClickable: m.activeClickable,
          }
        })()`)
        assert.equal(snapClick.activeTestId, `adv-nav-${sec}`, `${c.name} click ${sec} active match`)
        assert.equal(snapClick.ariaCurrent, 'location', `${c.name} click ${sec} aria-current`)
        assert.ok(snapClick.secTopMinusNavBottom >= 0 && snapClick.secTopMinusNavBottom <= 40, `${c.name} click ${sec} delta=${snapClick.secTopMinusNavBottom}`)
        assert.ok(snapClick.activeVisibleRatio >= 0.9, `${c.name} click ${sec} visible=${snapClick.activeVisibleRatio}`)
        assert.equal(snapClick.activeClipped, false, `${c.name} click ${sec} unclipped`)
        assert.equal(snapClick.activeClickable, true, `${c.name} click ${sec} clickable`)
        clicks.push(snapClick)
      }
      await setReducedMotion(false)

      const before = beforeByName.get(c.name) || null
      report.cases.push({
        name: c.name,
        width: c.width,
        height: c.height,
        locale: c.locale,
        theme: c.theme,
        before: before ? {
          diagTopVisibleRatio: before.topNav.links.find(l => l.testid === 'adv-nav-diagnostics')?.visibleRatio ?? null,
          diagTopClippedPx: before.topNav.links.find(l => l.testid === 'adv-nav-diagnostics')?.clippedPx ?? null,
          diagScrollActiveVisibleRatio: before.diagNav.activeVisibleRatio,
        } : null,
        after: {
          navHeight: topNav.navHeight,
          trackClientWidth: topNav.trackClientWidth,
          trackScrollWidth: topNav.trackScrollWidth,
          topHasMoreLeft: topNav.hasMoreLeft,
          topHasMoreRight: topNav.hasMoreRight,
          topLinks: topNav.links.map(l => ({
            testid: l.testid, width: l.width, height: l.height, clippedPx: l.clippedPx, visibleRatio: l.visibleRatio, clipped: l.clipped, clickable: l.clickable,
          })),
          diagScrollActiveVisibleRatio: diagNav.activeVisibleRatio,
          diagScrollTrackLeft: diagNav.trackScrollLeft,
          diagHasMoreLeft: diagNav.hasMoreLeft,
          diagHasMoreRight: diagNav.hasMoreRight,
          clicks,
        },
      })
    }

    if (evidence) {
      writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } finally {
    unwatch()
    if (page) page.close()
    await Promise.allSettled([
      browser?.proc ? stop(browser.proc) : Promise.resolve(),
      kernel?.proc ? stop(kernel.proc) : Promise.resolve(),
    ])
    removeTempRoot(root)
  }
})
