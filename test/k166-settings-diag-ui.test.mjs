// @tier render @area settings ops
// k166 Settings -> Advanced & Diagnostics UI restructure:
// - Sticky in-page section jump nav (overview / config / storage / diagnostics)
// - Unified card/disclosure design system tokens (no nested card-in-disclosure chrome)
// - Progressive disclosure for secondary/tabular diagnostics details (runtime & harnesses, team skills,
//   wake log, lead reply stats) while keeping key health signals (updates, quota, doctor, memory governance)
//   immediately visible above the fold.
// - Responsive tables without horizontal page overflow on 360/390px phones and 1440px desktop.
// Set IC_K166_EVIDENCE=1 to write screenshots + report.json to evidence/k166-settings-diag-ui/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { SETTINGS_ADV_SECTIONS } from '../frontend/src/lib/settings-view.js'
import {
  DIAGNOSTICS_DETAIL_KEYS,
  defaultDiagnosticsDetailOpen,
  hasAnyDiagnosticsDetailOpen,
  summarizeDiagnosticsDetails,
  toggleAllDiagnosticsDetails,
} from '../frontend/src/lib/diagnostics-view.js'
import { t, writeLocale } from '../frontend/src/lib/i18n/index.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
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
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const CLIP_JUDGE = read('test/helpers/k84-clip-judge.js')
const DAY = 24 * 60 * 60 * 1000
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

test('k166 纯函数与分区定义：高级页四分区锚点、诊断明细默认折叠与摘要统计无假零值', () => {
  assert.deepEqual(SETTINGS_ADV_SECTIONS.map(s => s.id), ['overview', 'config', 'storage', 'diagnostics'])
  assert.deepEqual(SETTINGS_ADV_SECTIONS.map(s => s.anchor), ['adv-overview', 'adv-config', 'adv-storage', 'adv-diagnostics'])
  for (const s of SETTINGS_ADV_SECTIONS) assert.ok(s.label && s.label.trim().length > 0, `label for ${s.id}`)

  assert.deepEqual(DIAGNOSTICS_DETAIL_KEYS, ['runtime', 'skills', 'wakes', 'replies'])
  const init = defaultDiagnosticsDetailOpen()
  assert.deepEqual(init, { runtime: false, skills: false, wakes: false, replies: false })
  assert.equal(hasAnyDiagnosticsDetailOpen(init), false)

  const expanded = toggleAllDiagnosticsDetails(true)
  assert.deepEqual(expanded, { runtime: true, skills: true, wakes: true, replies: true })
  assert.equal(hasAnyDiagnosticsDetailOpen(expanded), true)
  assert.equal(hasAnyDiagnosticsDetailOpen({ runtime: false, skills: true, wakes: false, replies: false }), true)
  assert.deepEqual(toggleAllDiagnosticsDetails(false), init)

  // Loading state never fabricates 0 counts
  const loadingSummary = summarizeDiagnosticsDetails(null, null)
  assert.equal(loadingSummary.ready, false)
  assert.equal(loadingSummary.tables, null)
  assert.equal(loadingSummary.harnesses, null)
  assert.equal(loadingSummary.skillsTotal, null)

  // Ready state summarizes accurately
  const readySummary = summarizeDiagnosticsDetails({
    tables: ['a', 'b', 'c'],
    harnesses: [{ id: 'h1' }, { id: 'h2' }],
    activeTopicRuns: 1,
    recentWakes: [{ id: 'w1' }, { id: 'w2' }, { id: 'w3' }],
    chiefReplies: { sampled: 8, overLengthCount: 2 },
  }, {
    total: 6,
    notes: [{ projectId: 'p1', error: '' }, { projectId: 'p2', error: 'git fail' }],
  })
  assert.deepEqual(readySummary, {
    ready: true,
    tables: 3,
    harnesses: 2,
    activeTopics: 1,
    skillsTotal: 6,
    skillErrors: 1,
    wakesCount: 3,
    repliesSampled: 8,
    repliesOverLimit: 2,
  })
})

test('k166 静态守卫：CSS 块位于 reduced-motion 与 #81 之前、零硬编码色、零 transition-all、dist 同步且中英词条完整', () => {
  const css = read('frontend/src/styles/app.css')
  const distCss = read('web/dist/app.css')
  const settingsJsx = read('frontend/src/components/SettingsView.jsx')
  const diagJsx = read('frontend/src/components/DiagnosticsView.jsx')

  const k166Start = css.indexOf('/* ==========================================================================\n * k166 Settings advanced & diagnostics')
  const reducedStart = css.indexOf('/* Global reduced-motion contract')
  const k81Start = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(k166Start > 0, 'missing k166 CSS block marker')
  assert.ok(reducedStart > k166Start, 'k166 block must sit before global reduced-motion contract')
  assert.ok(k81Start > reducedStart, '#81 block must remain after reduced-motion contract')

  const block = css.slice(k166Start, reducedStart)
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'k166 CSS must be 100% token-driven with zero color literals (including comments)')
  assert.doesNotMatch(block, /transition\s*:\s*all\b/i, 'k166 CSS must never use transition: all')
  assert.match(block, /\.ic-adv-nav\s*\{[^}]*position:\s*sticky;/)
  assert.match(block, /\.ic-adv-group\s*\{[^}]*scroll-margin-top:/)
  assert.match(block, /\.ic-diag-table-wrap\s*\{[^}]*overflow-x:\s*auto;/)
  assert.match(block, /\.ic-diag-harness-grid\s*\{/)

  // Global reduced-motion block disables transitions for k166 interactive indicators
  const reducedBlock = css.slice(reducedStart, k81Start)
  assert.match(reducedBlock, /\.ic-adv-nav-link,/)
  assert.match(reducedBlock, /\.ic-set-disclosure-chevron,/)
  assert.match(reducedBlock, /\.ic-diag-disclosure-chevron/)

  // Built dist ships the new classes
  assert.match(distCss, /\.ic-adv-nav\{/)
  assert.match(distCss, /\.ic-diag-disclosure\{/)
  assert.match(distCss, /\.ic-diag-table-wrap\{/)

  // JSX wiring checks: sticky nav uses anchor links (not buttons), DiagnosticsView is not wrapped in CollapsibleGroup
  assert.match(settingsJsx, /data-testid="settings-adv-nav"/)
  assert.match(settingsJsx, /<a[\s\S]{0,180}href=\{`#\$\{sec\.anchor\}`\}/)
  assert.match(settingsJsx, /id="adv-diagnostics"[\s\S]{0,260}<DiagnosticsView embedded notify=\{notify\} \/>/)
  assert.match(diagJsx, /data-testid="diag-toggle-all-details"/)
  assert.match(diagJsx, /data-testid="diag-kpi-grid"/)
  assert.match(diagJsx, /testId="diag-group-runtime"/)
  assert.match(diagJsx, /testId="diag-group-skills"/)
  assert.match(diagJsx, /testId="diag-group-wakes"/)
  assert.match(diagJsx, /testId="chief-reply-stats"/)

  // i18n keys exist in both zh & en with valid placeholders and zero Han characters in English
  const i18nChecks = [
    ['settings.advNavOverview', {}],
    ['settings.advNavConfig', {}],
    ['settings.advNavStorage', {}],
    ['settings.advNavDiagnostics', {}],
    ['settings.advJumpNavLabel', {}],
    ['diagnostics.detailsHeading', {}],
    ['diagnostics.expandAllDetails', {}],
    ['diagnostics.collapseAllDetails', {}],
    ['diagnostics.runtimeSummary', { tables: 28, harnesses: 15, topics: 0 }],
    ['diagnostics.skillsSummary', { count: 6 }],
    ['diagnostics.skillsSummaryWithErrors', { count: 6, errors: 1 }],
    ['diagnostics.wakesSummary', { count: 8 }],
    ['diagnostics.wakesEmptySummary', {}],
    ['diagnostics.repliesEmptySummary', {}],
  ]
  const store = (() => {
    const m = new Map()
    return { getItem: k => m.get(k), setItem: (k, v) => m.set(k, v) }
  })()
  try {
    for (const locale of ['zh', 'en']) {
      writeLocale(locale, store)
      for (const [key, vars] of i18nChecks) {
        assert.ok(zh[key] && en[key], `missing i18n key ${key}`)
        const rendered = t(key, vars)
        assert.ok(rendered && !/\{\w+\}/.test(rendered), `${locale} ${key}: ${rendered}`)
        if (locale === 'en') assert.doesNotMatch(rendered, /\p{Script=Han}/u, `en ${key} contains Han: ${rendered}`)
      }
    }
  } finally {
    writeLocale('zh', store)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: isolated kernel (--no-engine) + Chromium across desktop 1440 and mobile 390/360, zh/en, light/dark.

const binary = findChromium()
const evidence = process.env.IC_K166_EVIDENCE === '1' && evidenceOut('k166-settings-diag-ui')

async function seedDemoData(dataDir, workspaceDir) {
  const now = Date.now()
  const demoRepo = join(workspaceDir, 'demo-repo')
  const sampleSkills = [
    ['release-checklist', 'Pre-release verification steps for web builds'],
    ['ui-audit', 'Responsive layout and contrast audit for desktop and mobile'],
    ['sql-migration', 'Idempotent SQLite schema migration helper'],
    ['log-triage', 'Structured log inspection and error grouping'],
    ['perf-budget', 'Bundle size and render frame budget tracking'],
    ['a11y-smoke', 'Keyboard navigation and ARIA landmark checks'],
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
    dataDir,
    workspaceDir,
    runtime: makeFakeRuntime(),
    adapters: new Map(),
    log: quiet,
    clock: () => now,
    startupRecovery: false,
    drainOnStartup: false,
  })
  try {
    const db = engine.db
    db.updateSettings({ onboardingCompleted: true })
    const proj = db.createProject({
      id: 'proj-00000000',
      name: 'demo-workbench',
      displayName: '示例工作台',
      repoPath: demoRepo,
      defaultBranch: 'main',
      autoDispatch: false,
    })
    db.saveMemory({ scope: 'global', category: 'preference', title: '界面简洁原则', content: '优先分区与折叠，减少长滚动' })
    db.saveMemory({ scope: 'project', scopeId: proj.id, category: 'convention', title: '测试门禁规范', content: '提交前运行全量单测' })
    db.saveMemory({ scope: 'project', scopeId: proj.id, category: 'convention', title: '测试门禁规范', content: '提交前运行全量单测' })
    const oldMem = db.saveMemory({ scope: 'global', category: 'general', title: '历史归档说明', content: '示例陈旧条目内容' })
    db.db.prepare('UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?').run(now - 100 * DAY, now - 100 * DAY, oldMem.id)
    for (let i = 0; i < 8; i++) {
      db.db.prepare('INSERT INTO wake_log (id, topic_id, todo_id, trigger, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(`wk-${i}`, 'tp-1', '', i % 2 === 0 ? 'build_done' : 'review_ready', `示例唤醒记录 #${i + 1}：任务卡状态变更已同步至总管`, now - (i + 1) * 600_000)
    }
    const tp = db.createTopic({ id: 'tp-demo-1', projectId: proj.id, title: '示例协作话题', autopilot: false })
    for (let i = 0; i < 8; i++) {
      const len = i === 1 || i === 4 ? 1520 : 620 + i * 40
      const content = '示例总管答复正文。'.repeat(Math.ceil(len / 9)).slice(0, len)
      db.appendTopicMessage(tp.id, {
        role: 'assistant',
        content,
        meta: { charCount: len, replyLimit: 1200, overLength: len > 1200, docRefs: i % 3 === 0 ? 1 : 0 },
        createdAt: now - (i + 1) * 300_000,
      })
    }
    const ins = db.db.prepare(`INSERT INTO quota_providers (id, provider, label, harness, auth_mode, credential_path, api_key, base_url, enabled, status_json, last_checked_at, created_at, updated_at)
      VALUES (?, ?, ?, '', 'native', '', '', '', 1, ?, ?, ?, ?)`)
    ins.run('qp-demo-1', 'codex', 'Codex 订阅', JSON.stringify({ status: 'ok', windows: [{ name: '5h', remainingPct: 82 }], checkedAt: now }), now, now, now)
    ins.run('qp-demo-2', 'claude', 'Claude 订阅', JSON.stringify({ status: 'ready', configured: true, checkedAt: now }), now, now, now)
    await engine.orchestrator.tickMaintenance(now)
  } finally {
    engine.dispose()
  }
}

renderTest('k166 真渲染：桌面 1440 与手机 390/360（中英 × 明暗）分区导航、折叠分组、滚动降高、0 溢出、触控达标、全能力可达与 reduced-motion', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k166-')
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
        window.__k166Errors = []
        const origErr = console.error.bind(console)
        console.error = (...args) => { window.__k166Errors.push('console:' + args.map(String).join(' ')); origErr(...args) }
        window.addEventListener('error', e => window.__k166Errors.push('pageerror:' + (e.message || String(e.error || ''))))
        window.addEventListener('unhandledrejection', e => window.__k166Errors.push('rejection:' + String(e.reason || '')))
      })()`,
    })
    if (evidence) mkdirSync(evidence, { recursive: true })

    const setViewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: width <= 860 ? 2 : 1, mobile: width <= 860,
    })
    const setReducedMotion = reduce => send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }],
    })
    const snap = async name => {
      if (!evidence) return
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }

    const combos = [
      { name: 'desktop-1440-zh-light', width: 1440, height: 900, locale: 'zh', theme: 'light', maxScrollHeight: 1900 },
      { name: 'desktop-1440-en-dark', width: 1440, height: 900, locale: 'en', theme: 'dark', maxScrollHeight: 1950 },
      { name: 'mobile-390-zh-light', width: 390, height: 844, locale: 'zh', theme: 'light', maxScrollHeight: 2400 },
      { name: 'mobile-390-en-light', width: 390, height: 844, locale: 'en', theme: 'light', maxScrollHeight: 2500 },
      { name: 'mobile-360-zh-dark', width: 360, height: 740, locale: 'zh', theme: 'dark', maxScrollHeight: 2600 },
      { name: 'mobile-360-en-dark', width: 360, height: 740, locale: 'en', theme: 'dark', maxScrollHeight: 2700 },
    ]

    const report = {
      browser: (await send('Browser.getVersion')).product,
      kernel: 'main.mjs --no-engine',
      cases: [],
      interactions: {},
    }

    // Load baseline metrics if present in evidence/k166-settings-diag-ui/baseline/baseline-metrics.json
    const baselinePath = evidence && join(evidence, 'baseline', 'baseline-metrics.json')
    const baselineByName = new Map()
    if (baselinePath && existsSync(baselinePath)) {
      const baseJson = JSON.parse(readFileSync(baselinePath, 'utf8'))
      for (const c of baseJson.cases || []) baselineByName.set(c.name, c.metrics)
    }

    for (const c of combos) {
      await setReducedMotion(false)
      await setViewport(c.width, c.height)
      await openWithPreferences(page, `${kernel.base}/?theme=${c.theme}&welcome=0`, { locale: c.locale }, signal)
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
        !!document.querySelector('[data-testid="settings-adv-nav"]')
        && !!document.querySelector('[data-testid="diagnostics-view"]')
        && !!document.querySelector('[data-testid="memory-gov-status"]')
        && !!document.querySelector('[data-testid="settings-quota-summary-row"]')
        && !document.querySelector('[data-testid="settings-quota-summary-row"]').innerText.includes('加载')
        && !document.querySelector('[data-testid="settings-quota-summary-row"]').innerText.includes('Loading')
        && (${c.width > 860} || (document.querySelector('.ic-sidebar')?.getBoundingClientRect().right ?? 0) <= 1)
      `), 10_000, `adv ready ${c.name}`)
      await new Promise(r => setTimeout(r, 150))

      const metrics = await evaluate(`(() => {
        const scroller = document.querySelector('.ic-page-scroll')
        const nav = document.querySelector('[data-testid="settings-adv-nav"]')
        const navRect = nav.getBoundingClientRect()
        const clipJudge = (${CLIP_JUDGE})('[data-testid="settings-adv-nav"]', 'a.ic-adv-nav-link')
        const navLinks = [...nav.querySelectorAll('a')].map(a => {
          const r = a.getBoundingClientRect()
          const visW = Math.max(0, Math.min(r.right, navRect.right) - Math.max(r.left, navRect.left))
          return {
            id: a.getAttribute('data-testid'),
            text: a.textContent.trim(),
            w: Math.round(r.width),
            h: Math.round(r.height),
            inFirstFold: r.bottom <= window.innerHeight,
            active: a.classList.contains('is-active'),
            visibleRatio: r.width > 0 ? Number((visW / r.width).toFixed(3)) : 0,
          }
        })
        const disclosures = [...document.querySelectorAll('.ic-set-disclosure-head, .ic-diag-disclosure-head')].map(b => {
          const r = b.getBoundingClientRect()
          return { text: b.textContent.trim().slice(0, 48), expanded: b.getAttribute('aria-expanded') === 'true', h: Math.round(r.height) }
        })
        const diag = document.querySelector('[data-testid="diagnostics-view"]')
        const kpi = document.querySelector('[data-testid="diag-kpi-grid"]')
        const docOverflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth
        const scrollerOverflowX = scroller.scrollWidth - scroller.clientWidth
        const scrolledX = [...scroller.querySelectorAll('*')].filter(e => e.scrollLeft > 0).length
        const scrollDistanceToBottom = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        return {
          vw: window.innerWidth,
          vh: window.innerHeight,
          scrollerClientHeight: scroller.clientHeight,
          scrollerScrollHeight: scroller.scrollHeight,
          scrollDistanceToBottom,
          screensToBottom: Number((scroller.scrollHeight / Math.max(1, scroller.clientHeight)).toFixed(2)),
          diagHeight: Math.round(diag.getBoundingClientRect().height),
          kpiHeight: Math.round(kpi.getBoundingClientRect().height),
          navTop: Math.round(navRect.top),
          navBottom: Math.round(navRect.bottom),
          navHasMoreLeft: nav.classList.contains('has-more-left'),
          navHasMoreRight: nav.classList.contains('has-more-right'),
          navClipJudge: {
            clippedCount: clipJudge.clippedCount,
            silentlyClippedCount: clipJudge.silentlyClippedCount,
            items: clipJudge.items.map(i => ({
              testid: i.testid,
              clipped: i.clipped,
              silentlyClipped: i.silentlyClipped,
              clickable: i.clickable,
              firstClipper: i.clippedBy[0] || null,
            })),
          },
          navLinks,
          disclosures,
          docOverflowX,
          scrollerOverflowX,
          scrolledX,
          hasUpdates: !!document.querySelector('[data-testid="settings-updates"]'),
          hasQuota: !!document.querySelector('[data-testid="settings-quota-summary"]'),
          hasDoctor: !!document.querySelector('[data-testid="diag-doctor-card"]'),
          hasMemGov: !!document.querySelector('[data-testid="memory-governance-stats"]'),
          errors: [...(window.__k166Errors || [])],
        }
      })()`)

      assert.deepEqual(metrics.errors, [], `${c.name} runtime errors: ${metrics.errors.join('; ')}`)
      assert.equal(metrics.navLinks.length, 4, `${c.name}: 4 section nav links`)
      assert.ok(metrics.navLinks.every(l => l.inFirstFold), `${c.name}: sticky nav visible in first fold`)
      const activeTop = metrics.navLinks.find(l => l.active)
      const activeTopJudge = metrics.navClipJudge.items.find(i => i.testid === activeTop?.id)
      assert.ok(activeTop && activeTop.visibleRatio >= 0.9, `${c.name}: active top nav link visible (${activeTop?.visibleRatio})`)
      assert.ok(activeTopJudge && !activeTopJudge.clipped && !activeTopJudge.silentlyClipped && activeTopJudge.clickable, `${c.name}: active top nav link unclipped & clickable`)
      if (c.width >= 1440 || c.locale === 'zh') {
        assert.equal(metrics.navClipJudge.clippedCount, 0, `${c.name}: all 4 nav links unclipped`)
        assert.equal(metrics.navClipJudge.silentlyClippedCount, 0, `${c.name}: zero silent clipping on nav links`)
        assert.ok(metrics.navClipJudge.items.every(i => i.clickable), `${c.name}: all 4 nav links clickable`)
      } else {
        assert.equal(metrics.navHasMoreRight, true, `${c.name}: narrow English nav shows right fade hint`)
        for (const item of metrics.navClipJudge.items.filter(i => i.clipped)) {
          assert.equal(item.firstClipper?.silent, false, `${c.name}: ${item.testid} must be clipped only by scrollable nav track`)
          assert.equal(item.firstClipper?.overflowX, 'auto', `${c.name}: ${item.testid} first clipper is auto-scrollable track`)
        }
      }
      assert.ok(metrics.hasUpdates && metrics.hasQuota && metrics.hasDoctor && metrics.hasMemGov, `${c.name}: core health blocks visible`)
      assert.ok(metrics.docOverflowX <= 1, `${c.name}: docOverflowX=${metrics.docOverflowX}`)
      assert.ok(metrics.scrollerOverflowX <= 1, `${c.name}: scrollerOverflowX=${metrics.scrollerOverflowX}`)
      assert.equal(metrics.scrolledX, 0, `${c.name}: no accidental horizontal scroll`)
      assert.ok(metrics.scrollerScrollHeight <= c.maxScrollHeight, `${c.name}: scrollHeight ${metrics.scrollerScrollHeight} <= ${c.maxScrollHeight}`)
      // All 7 collapsible detail groups start collapsed by default (3 in Settings + 4 in Diagnostics)
      assert.equal(metrics.disclosures.length, 7, `${c.name}: 7 disclosure groups total`)
      assert.ok(metrics.disclosures.every(d => !d.expanded), `${c.name}: secondary disclosure groups start collapsed`)
      if (c.width <= 860) {
        for (const l of metrics.navLinks) assert.ok(l.h >= 40, `${c.name} nav ${l.id} touch height ${l.h} >= 40`)
        for (const d of metrics.disclosures) assert.ok(d.h >= 40, `${c.name} disclosure "${d.text}" touch height ${d.h} >= 40`)
      }

      await snap(`${c.name}-top`)
      // Scroll to diagnostics section, verify sticky nav flushes top edge (no peek gap), section eyebrow clears nav,
      // and the active nav link auto-scrolls into full visibility (>=90% exposed, unclipped, clickable).
      await evaluate('document.getElementById("adv-diagnostics")?.scrollIntoView({ block: "start" }); true')
      await waitFor(() => evaluate(`(() => {
        const nav = document.querySelector('[data-testid="settings-adv-nav"]')
        const link = nav?.querySelector('[data-testid="adv-nav-diagnostics"]')
        if (!nav || !link || !link.classList.contains('is-active')) return false
        const nr = nav.getBoundingClientRect()
        const lr = link.getBoundingClientRect()
        const visW = Math.max(0, Math.min(lr.right, nr.right) - Math.max(lr.left, nr.left))
        return lr.width > 0 && visW / lr.width >= 0.9
      })()`), 5_000, `active diagnostics nav visible ${c.name}`)
      const stickyCheck = await evaluate(`(() => {
        const scroller = document.querySelector('.ic-page-scroll').getBoundingClientRect()
        const navEl = document.querySelector('[data-testid="settings-adv-nav"]')
        const nav = navEl.getBoundingClientRect()
        const diagSec = document.getElementById('adv-diagnostics').getBoundingClientRect()
        const activeLink = navEl.querySelector('[data-testid="adv-nav-diagnostics"]')
        const ar = activeLink.getBoundingClientRect()
        const visW = Math.max(0, Math.min(ar.right, nav.right) - Math.max(ar.left, nav.left))
        const judge = (${CLIP_JUDGE})('[data-testid="settings-adv-nav"]', '[data-testid="adv-nav-diagnostics"]')
        return {
          topGapPx: Math.round(nav.top - scroller.top),
          diagBelowNavPx: Math.round(diagSec.top - nav.bottom),
          activeId: navEl.querySelector('a.is-active')?.getAttribute('data-testid') || null,
          activeVisibleRatio: ar.width > 0 ? Number((visW / ar.width).toFixed(3)) : 0,
          activeClipped: judge.items[0]?.clipped ?? true,
          activeClickable: judge.items[0]?.clickable ?? false,
        }
      })()`)
      assert.ok(stickyCheck.topGapPx <= 1, `${c.name}: sticky nav must sit flush with top edge (gap=${stickyCheck.topGapPx})`)
      assert.ok(stickyCheck.diagBelowNavPx >= 0 && stickyCheck.diagBelowNavPx <= 40, `${c.name}: jumped section must land 0-40px below sticky nav (delta=${stickyCheck.diagBelowNavPx})`)
      assert.equal(stickyCheck.activeId, 'adv-nav-diagnostics', `${c.name}: diagnostics nav link highlighted`)
      assert.ok(stickyCheck.activeVisibleRatio >= 0.9, `${c.name}: active diagnostics nav >=90% visible (${stickyCheck.activeVisibleRatio})`)
      assert.equal(stickyCheck.activeClipped, false, `${c.name}: active diagnostics nav not clipped`)
      assert.equal(stickyCheck.activeClickable, true, `${c.name}: active diagnostics nav clickable`)
      await snap(`${c.name}-diag`)

      // Expand all diagnostics details and verify zero page/scroller horizontal overflow + no badge clipping on harnesses
      await evaluate('document.querySelector("[data-testid=diag-toggle-all-details]").click(); true')
      await waitFor(() => evaluate(`
        !!document.querySelector('[data-testid="diag-harness-list"]')
        && !!document.querySelector('[data-testid="skill-ledger-table"]')
        && !!document.querySelector('[data-testid="diag-wakes-table"]')
        && !!document.querySelector('[data-testid="diag-replies-table"]')
      `), 10_000, `expand all details ${c.name}`)
      const expandedCheck = await evaluate(`(() => {
        const scroller = document.querySelector('.ic-page-scroll')
        const harnessBadges = [...document.querySelectorAll('.ic-diag-harness-item .ic-diag-harness-engine')].map(el => {
          const item = el.closest('.ic-diag-harness-item').getBoundingClientRect()
          const r = el.getBoundingClientRect()
          return {
            text: el.textContent.trim(),
            clipped: el.scrollWidth > el.clientWidth + 1,
            rightOverflow: Math.max(0, r.right - item.right),
          }
        })
        return {
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          scrollerOverflowX: scroller.scrollWidth - scroller.clientWidth,
          harnessCount: harnessBadges.length,
          clippedHarnesses: harnessBadges.filter(b => b.clipped || b.rightOverflow > 1),
          expandedScrollHeight: scroller.scrollHeight,
          errors: [...(window.__k166Errors || [])],
        }
      })()`)
      assert.deepEqual(expandedCheck.errors, [], `${c.name} expanded errors`)
      assert.ok(expandedCheck.docOverflowX <= 1, `${c.name} expanded docOverflowX=${expandedCheck.docOverflowX}`)
      assert.ok(expandedCheck.scrollerOverflowX <= 1, `${c.name} expanded scrollerOverflowX=${expandedCheck.scrollerOverflowX}`)
      assert.ok(expandedCheck.harnessCount > 0, `${c.name} harnesses rendered`)
      assert.deepEqual(expandedCheck.clippedHarnesses, [], `${c.name} zero clipped harness engine badges`)
      if (c.name === 'desktop-1440-zh-light' || c.name === 'mobile-390-zh-light') {
        await evaluate('document.querySelector("[data-testid=diag-group-runtime]")?.scrollIntoView({ block: "start" }); true')
        await new Promise(r => setTimeout(r, 120))
        await snap(`${c.name}-expanded-runtime`)
      }

      // Collapse all back and confirm height returns to compact state
      await evaluate('document.querySelector("[data-testid=diag-toggle-all-details]").click(); true')
      await waitFor(() => evaluate('!document.querySelector("[data-testid=diag-harness-list]") && !document.querySelector("[data-testid=skill-ledger-table]")'), 5_000, 'collapsed back')

      const base = baselineByName.get(c.name) || null
      const comparison = base ? {
        beforeScrollHeight: base.scrollerScrollHeight,
        afterScrollHeight: metrics.scrollerScrollHeight,
        scrollHeightReductionPct: Number((((base.scrollerScrollHeight - metrics.scrollerScrollHeight) / base.scrollerScrollHeight) * 100).toFixed(1)),
        beforeScrollDistance: base.scrollDistanceToBottom,
        afterScrollDistance: metrics.scrollDistanceToBottom,
        scrollDistanceReductionPct: Number((((base.scrollDistanceToBottom - metrics.scrollDistanceToBottom) / base.scrollDistanceToBottom) * 100).toFixed(1)),
      } : null

      report.cases.push({
        name: c.name,
        width: c.width,
        height: c.height,
        locale: c.locale,
        theme: c.theme,
        metrics,
        expandedCheck: {
          docOverflowX: expandedCheck.docOverflowX,
          scrollerOverflowX: expandedCheck.scrollerOverflowX,
          harnessCount: expandedCheck.harnessCount,
          clippedHarnesses: expandedCheck.clippedHarnesses.length,
          expandedScrollHeight: expandedCheck.expandedScrollHeight,
        },
        comparison,
      })
    }

    // Functional & interactive verification on desktop 1440 zh light:
    // 1. Anchor click -> auto-opens config & storage sections; all original capabilities reachable
    // 2. Doctor toggle, skills search, savebar on threshold edit, Esc back to settings
    // 3. prefers-reduced-motion: reduce zeroes transition-duration on disclosure chevron & nav link
    await setViewport(1440, 900)
    await openWithPreferences(page, `${kernel.base}/?theme=light&welcome=0`, { locale: 'zh' }, signal)
    await waitFor(() => evaluate('document.documentElement.lang.startsWith("zh")'), 10_000, 'interact zh')
    await waitFor(() => evaluate('!!document.querySelector(\'nav.ic-sb-foot button[aria-label="设置"]\')'), 10_000, 'interact nav')
    await evaluate('document.querySelector(\'nav.ic-sb-foot button[aria-label="设置"]\').click(); true')
    await waitFor(() => evaluate('!!document.querySelector(".ic-settings-adv-tab")'), 10_000, 'interact adv')
    await evaluate('document.querySelector(".ic-settings-adv-tab").click(); true')
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=settings-adv-nav]")'), 10_000, 'interact ready')

    const assertAnchorJump = async (secId, anchorId) => {
      await evaluate(`document.querySelector('[data-testid="adv-nav-${secId}"]').click(); true`)
      await waitFor(() => evaluate(`(() => {
        const nav = document.querySelector('[data-testid="settings-adv-nav"]')
        const target = document.getElementById('${anchorId}')
        const active = nav?.querySelector('a.is-active')
        if (!nav || !target || active?.getAttribute('data-testid') !== 'adv-nav-${secId}') return false
        const delta = Math.round(target.getBoundingClientRect().top - nav.getBoundingClientRect().bottom)
        return delta >= 0 && delta <= 40
      })()`), 5_000, `jump ${secId} lands 0-40px below sticky nav`)
    }

    // Click anchor: config -> scrolls target 0-40px below sticky nav, highlights config, and auto-opens limits & safeguards
    await assertAnchorJump('config', 'adv-config')
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=input-max-concurrent-builds]")'), 5_000, 'config auto-open')
    const configControls = await evaluate(`(() => {
      const ids = [
        'input-max-concurrent-builds', 'input-context-warn-percent', 'input-chief-reply-max-chars',
        'input-test-gate-timeout-sec', 'switch-memory-enabled', 'switch-confirm-unreviewed-merge',
        'switch-build-stall-watchdog', 'input-stall-warn-min', 'input-stall-heal-min', 'input-stall-cooldown-min',
      ]
      return ids.every(id => !!document.querySelector('[data-testid="' + id + '"]'))
    })()`)
    assert.equal(configControls, true, 'all 10 threshold/safeguard controls reachable')

    // Open engine matrix disclosure -> HarnessMatrix mounts
    await evaluate('document.querySelector("[data-testid=row-harness-matrix] button.ic-set-disclosure-head").click(); true')
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=harness-matrix]")'), 5_000, 'harness matrix')

    // Click anchor: storage -> scrolls target 0-40px below sticky nav, highlights storage, and auto-opens StorageSection
    await assertAnchorJump('storage', 'adv-storage')
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=settings-storage]") && !!document.querySelector("[data-testid=storage-table]") && !!document.querySelector("[data-testid=storage-memory-governance]")'), 10_000, 'storage auto-open')

    // Click anchor: diagnostics -> scrolls target 0-40px below sticky nav, highlights diagnostics, toggle doctor & search team skills
    await assertAnchorJump('diagnostics', 'adv-diagnostics')
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=doctor-toggle]")'), 5_000, 'doctor toggle')
    await evaluate('document.querySelector("[data-testid=doctor-toggle]").click(); true')
    await waitFor(() => evaluate('document.querySelector("[data-testid=doctor-toggle]").getAttribute("aria-expanded") === "true"'), 5_000, 'doctor expanded')
    await evaluate('document.querySelector("[data-testid=diag-toggle-skills]").click(); true')
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=skill-ledger-search]") && document.querySelectorAll("[data-testid=skill-ledger-table] tbody tr").length === 6'), 5_000, 'skills opened')

    // Click anchor: overview -> scrolls back to top overview section 0-40px below sticky nav & highlights overview
    await assertAnchorJump('overview', 'adv-overview')

    // Reduced-motion check
    await setReducedMotion(true)
    const reducedDur = await evaluate(`(() => {
      const nav = document.querySelector('[data-testid="adv-nav-overview"]')
      const chev = document.querySelector('.ic-diag-disclosure-chevron')
      return {
        navTransitionDuration: getComputedStyle(nav).transitionDuration,
        chevronTransitionDuration: getComputedStyle(chev).transitionDuration,
      }
    })()`)
    assert.equal(reducedDur.navTransitionDuration, '0s')
    assert.equal(reducedDur.chevronTransitionDuration, '0s')
    await setReducedMotion(false)

    // Esc returns from Advanced to primary Settings tabs
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    }
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=settings-tab-general]") && !document.querySelector("[data-testid=settings-advanced-header]")'), 5_000, 'Esc exited advanced')

    report.interactions = {
      configAutoOpenAndAll10Controls: configControls,
      harnessMatrixReachable: true,
      storageAutoOpenReachable: true,
      doctorToggleAndSkillsSearch: true,
      reducedMotionDurations: reducedDur,
      escReturnsToSettings: true,
    }
    if (evidence) writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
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
