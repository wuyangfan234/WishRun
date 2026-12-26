// @tier render @area shell knowledge
// k167 Unified Orbital Empty-State & Placeholder Brand Alignment verification:
// - SSR & semantic-token guard across all 17 empty/loading/error illustrations in BrandIllustrations.jsx
// - Static CSS contract (solid orbital surfaces, sans-serif empty titles, reduced-motion, zero hardcoded colors) + negative controls
// - Full-site component wiring & preserved data-testid / ARIA / interactive entries
// - Real Chromium render (--no-engine, ?welcome=0) across desktop 1440x900 & phones 390x844 / 360x740, zh/en, light/dark, moon/tide
// Set IC_K167_EVIDENCE=1 to write after-screenshots and report.json into evidence/k167-empty-state-brand/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { effectiveTokens, parseTokens } from './helpers/k49-palette-contrast.mjs'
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
import { evidenceOut } from './helpers/evidence-out.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

const HEX_RE = /#[0-9a-f]{3}(?:[0-9a-f]{3})?(?:[0-9a-f]{2})?(?![0-9a-z_-])/gi
const RAW_COLOR_RE = /\b(?:rgba?|hsla?)\s*\(/gi

const EMPTY_ILLUSTRATIONS = Object.freeze([
  ['NoDiffIllustration', 'no-diff'],
  ['NoProjectsIllustration', 'no-projects'],
  ['WorkspaceCanvasIllustration', 'workspace'],
  ['NoTopicsIllustration', 'no-topics'],
  ['NoCardsIllustration', 'no-cards'],
  ['NoMemoriesIllustration', 'no-memories'],
  ['NoDocumentsIllustration', 'no-documents'],
  ['NoArtifactsIllustration', 'no-artifacts'],
  ['NoSchedulesIllustration', 'no-schedules'],
  ['NoLogsIllustration', 'no-logs'],
  ['NoTimelineIllustration', 'no-timeline'],
  ['NoQuotaIllustration', 'no-quota'],
  ['NoUsageIllustration', 'no-usage'],
  ['NoSearchIllustration', 'no-search'],
  ['NoAgentsIllustration', 'no-agents'],
  ['AllClearIllustration', 'all-clear'],
  ['LoadingSproutIllustration', 'loading'],
  ['ErrorWiltIllustration', 'error'],
])

function extractCssBlock(css, selector) {
  const needle = `\n${selector} {`
  let idx = css.indexOf(needle)
  if (idx < 0 && css.startsWith(`${selector} {`)) idx = 0
  if (idx < 0) return ''
  const open = css.indexOf('{', idx)
  if (open < 0) return ''
  const close = css.indexOf('}', open)
  return close < 0 ? '' : css.slice(open + 1, close)
}

export function auditEmptyStateCss(css) {
  const issues = []
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  if (HEX_RE.test(noComments)) issues.push('hardcoded hex color in app.css')
  HEX_RE.lastIndex = 0
  if (RAW_COLOR_RE.test(noComments)) issues.push('hardcoded rgb/hsl color in app.css')
  RAW_COLOR_RE.lastIndex = 0

  const solidSelectors = [
    '.ic-dashed-card,\n.ic-empty-state',
    '.ic-kanban-empty-slot',
    '.ic-runlog-empty',
    '.ic-usage-empty',
    '.ic-media-broken',
    '.ic-att-thumb.is-broken',
  ]
  for (const sel of solidSelectors) {
    const body = extractCssBlock(css, sel)
    if (!body) issues.push(`missing selector block: ${sel}`)
    else if (/\bdashed\b/i.test(body)) issues.push(`dashed border still present on ${sel}`)
    else if (!/border:\s*1px\s+solid\b/i.test(body)) issues.push(`missing refined 1px solid border on ${sel}`)
  }

  const titleBlock = extractCssBlock(css, '.ic-dashed-title,\n.ic-empty-title')
  if (!titleBlock) issues.push('missing .ic-dashed-title / .ic-empty-title block')
  else {
    if (/var\(--font-serif\)/.test(titleBlock)) issues.push('.ic-dashed-title still uses legacy serif font')
    if (!/var\(--font-sans\)/.test(titleBlock)) issues.push('.ic-dashed-title must use var(--font-sans)')
  }

  if (!/\.ic-inline-empty\s*\{/.test(css)) issues.push('missing .ic-inline-empty block')
  if (!/\.ic-empty-actions\s*\{/.test(css)) issues.push('missing .ic-empty-actions block')
  if (!/\.ic-loading-ring\s*\{[^}]*transform-box:\s*view-box/.test(css)) issues.push('.ic-loading-ring missing view-box concentric rotation origin')

  const splashTitleBlock = extractCssBlock(css, '.ic-waking-title,\n.ic-welcome-title')
  if (!splashTitleBlock) issues.push('missing .ic-waking-title / .ic-welcome-title block')
  else {
    if (/var\(--font-serif\)/.test(splashTitleBlock)) issues.push('.ic-waking-title/.ic-welcome-title still uses legacy serif font')
    if (!/var\(--font-sans\)/.test(splashTitleBlock)) issues.push('.ic-waking-title/.ic-welcome-title must use var(--font-sans)')
  }
  if (!/\.ic-waking-card\s*\{/.test(css)) issues.push('missing .ic-waking-card block')
  if (!/\.ic-welcome-card\s*\{/.test(css)) issues.push('missing .ic-welcome-card block')

  const rmIdx = css.indexOf('/* Global reduced-motion contract')
  const rmAnimEnd = rmIdx >= 0 ? css.indexOf('animation: none !important;', rmIdx) : -1
  const rmAnimBlock = rmIdx >= 0 && rmAnimEnd > rmIdx ? css.slice(rmIdx, rmAnimEnd) : ''
  for (const sel of ['.ic-waking-card', '.ic-waking-cadence > span', '.ic-welcome-overlay', '.ic-welcome-card', '.ic-welcome-orbit-ring', '.ic-welcome-progress', '.ic-loading-ring']) {
    if (!rmAnimBlock.includes(sel)) issues.push(`reduced-motion contract missing ${sel}`)
  }
  return issues
}

test('k167 Orbital empty-state illustrations SSR: semantic tokens only, zero raw colors, unique SVG ids, zero legacy botanical art', async t => {
  const src = read('frontend/src/components/BrandIllustrations.jsx')
  assert.doesNotMatch(src, /\b(?:petals|planter|seedling|herbarium|blossom|sundial|drooping|greenhouse)\b/i, 'legacy botanical artwork removed')

  const parsedTokens = parseTokens(read('frontend/src/styles/tokens.css'))
  const validTokens = new Set()
  for (const { id } of PALETTES) {
    for (const mode of ['light', 'dark']) {
      for (const k of Object.keys(effectiveTokens(parsedTokens, id, mode))) validTokens.add(`--${k}`)
    }
  }

  const frontendDir = join(ROOT, 'frontend')
  if (!existsSync(join(frontendDir, 'node_modules/esbuild'))) {
    t.skip('frontend/node_modules not installed')
    return
  }
  const esbuild = createRequire(join(frontendDir, 'package.json'))('esbuild')
  const tmp = makeTempRoot('ic-k167-ssr-')
  try {
    const outfile = join(tmp, 'illusts.cjs')
    const names = EMPTY_ILLUSTRATIONS.map(([n]) => n)
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          `import { ${names.join(', ')} } from './src/components/BrandIllustrations.jsx'`,
          `const MAP = { ${names.join(', ')} }`,
          'export const single = Object.fromEntries(Object.entries(MAP).map(([k, C]) => [k, renderToStaticMarkup(React.createElement(C, { size: 72 }))]))',
          'export const paired = Object.fromEntries(Object.entries(MAP).map(([k, C]) => [k, renderToStaticMarkup(React.createElement(React.Fragment, null, React.createElement(C, { size: 72 }), React.createElement(C, { size: 72 })))]))',
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
      outfile,
      logLevel: 'silent',
    })
    const { single, paired } = createRequire(import.meta.url)(outfile)

    for (const [exportName, illustId] of EMPTY_ILLUSTRATIONS) {
      const html = single[exportName]
      assert.match(html, /^<svg[^>]*width="72"[^>]*viewBox="0 0 \d+ \d+"[^>]*aria-hidden="true"/, `${exportName} root svg attrs`)
      assert.match(html, new RegExp(`data-illust="${illustId}"`), `${exportName} data-illust="${illustId}"`)
      assert.deepEqual(html.match(HEX_RE) || [], [], `${exportName} zero hex literals`)
      assert.deepEqual(html.match(RAW_COLOR_RE) || [], [], `${exportName} zero rgb/hsl literals`)
      assert.doesNotMatch(html, /<animate|<set\b|https?:\/\//i, `${exportName} zero SMIL or external URLs`)

      const usedVars = [...new Set([...html.matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)].map(m => m[1]))]
      assert.ok(usedVars.length >= 3, `${exportName} uses semantic tokens`)
      for (const v of usedVars) assert.ok(validTokens.has(v), `${exportName} unknown token ${v}`)

      const ids = [...paired[exportName].matchAll(/\bid="([^"]+)"/g)].map(m => m[1])
      assert.equal(new Set(ids).size, ids.length, `${exportName} colliding SVG ids across sibling instances: ${ids.join(', ')}`)
    }
  } finally {
    removeTempRoot(tmp)
  }
})

test('k167 CSS empty-state guard passes and catches single-point mutations (red -> green negative controls)', () => {
  const css = read('frontend/src/styles/app.css')
  assert.deepEqual(auditEmptyStateCss(css), [])

  // Built bundle ships the updated empty-state classes
  const distCss = read('web/dist/app.css')
  assert.match(distCss, /\.ic-empty-illust\b/)
  assert.match(distCss, /\.ic-empty-actions\b/)
  assert.match(distCss, /\.ic-inline-empty\b/)
  assert.match(distCss, /\.ic-kanban-empty-mark\b/)

  // Negative control 1: reverting .ic-dashed-card to a dashed border turns the guard red
  const mutDashed = css.replace(
    'border: 1px solid color-mix(in srgb, var(--border-default) 72%, transparent);',
    'border: 1.5px dashed var(--border-empty);',
  )
  assert.notEqual(mutDashed, css)
  assert.ok(auditEmptyStateCss(mutDashed).some(m => m.includes('dashed border still present')))

  // Negative control 2: reverting .ic-dashed-title back to serif turns the guard red
  const mutSerif = css.replace(
    '.ic-dashed-title,\n.ic-empty-title {\n  margin: 0;\n  font-family: var(--font-sans);',
    '.ic-dashed-title,\n.ic-empty-title {\n  margin: 0;\n  font-family: var(--font-serif);',
  )
  assert.notEqual(mutSerif, css)
  assert.ok(auditEmptyStateCss(mutSerif).some(m => m.includes('serif')))

  // Negative control 3: injecting a hardcoded hex color into app.css turns the guard red
  const mutHex = css + '\n.ic-empty-test-probe { color: #336699; }\n'
  assert.ok(auditEmptyStateCss(mutHex).some(m => m.includes('hardcoded hex')))

  // Negative control 4: reverting waking/welcome splash title back to serif turns the guard red
  const mutSplashSerif = css.replace(
    '.ic-waking-title,\n.ic-welcome-title {\n  margin: 0;\n  font-family: var(--font-sans);',
    '.ic-waking-title,\n.ic-welcome-title {\n  margin: 0;\n  font-family: var(--font-serif);',
  )
  assert.notEqual(mutSplashSerif, css)
  assert.ok(auditEmptyStateCss(mutSplashSerif).some(m => m.includes('waking-title') && m.includes('serif')))

  // Negative control 5: removing splash animation from reduced-motion block turns the guard red
  const mutNoReduced = css.replace('  .ic-welcome-progress,\n', '')
  assert.notEqual(mutNoReduced, css)
  assert.ok(auditEmptyStateCss(mutNoReduced).some(m => m.includes('reduced-motion contract missing .ic-welcome-progress')))
})

test('k167 all views mount semantic Orbital empty illustrations while keeping data-testid and actions', () => {
  const drawer = read('frontend/src/components/TodoDetailDrawer.jsx')
  assert.match(drawer, /<NoDiffIllustration size=\{84\} \/>/)
  assert.match(drawer, /data-testid="todo-diff-empty"/)
  assert.match(drawer, /data-testid="btn-diff-empty-refresh"/)
  assert.match(drawer, /<NoTimelineIllustration size=\{60\} \/>/)
  assert.match(drawer, /data-testid="todo-timeline-empty"/)

  const runlog = read('frontend/src/components/RunLogPanel.jsx')
  assert.match(runlog, /data-testid="runlog-empty"/)
  assert.match(runlog, /<NoLogsIllustration/)
  assert.match(runlog, /<LoadingOrbitalIllustration/)

  const kb = read('frontend/src/components/DocsMemoriesView.jsx')
  assert.match(kb, /<NoMemoriesIllustration/)
  assert.match(kb, /<NoDocumentsIllustration/)
  assert.match(kb, /<NoArtifactsIllustration/)
  assert.match(kb, /<NoSearchIllustration/)
  assert.match(kb, /data-testid="artifacts-empty"/)

  const schedules = read('frontend/src/components/SchedulesView.jsx')
  assert.match(schedules, /data-testid="schedules-empty"/)
  assert.match(schedules, /<NoSchedulesIllustration size=\{84\} \/>/)
  assert.match(schedules, /data-testid="btn-new-schedule"/)

  const quota = read('frontend/src/components/QuotaView.jsx')
  assert.match(quota, /data-testid="quota-empty"/)
  assert.match(quota, /<NoQuotaIllustration/)
  assert.match(quota, /data-testid="quota-add-first"/)

  const usage = read('frontend/src/components/TokenUsageDashboard.jsx')
  assert.match(usage, /data-testid="token-usage-empty"/)
  assert.match(usage, /<NoUsageIllustration/)

  const agents = read('frontend/src/components/AgentsView.jsx')
  assert.match(agents, /data-testid="agents-empty"/)
  assert.match(agents, /<NoAgentsIllustration/)

  const desk = read('frontend/src/components/CardDeckStage.jsx')
  assert.match(desk, /<AllClearIllustration/)

  const cmd = read('frontend/src/components/CommandPalette.jsx')
  assert.match(cmd, /<NoSearchIllustration/)
  assert.match(cmd, /<LoadingSproutIllustration/)

  const repo = read('frontend/src/components/RepoBrowser.jsx')
  assert.match(repo, /<NoProjectsIllustration/)
  assert.match(repo, /<NoDocumentsIllustration/)
  assert.match(repo, /<NoDiffIllustration/)

  const board = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(board, /ic-kanban-empty-mark/)

  const diag = read('frontend/src/components/DiagnosticsView.jsx')
  assert.ok((diag.match(/className="ic-inline-empty"/g) || []).length >= 6)

  const app = read('frontend/src/App.jsx')
  assert.match(app, /data-testid="waking-splash"/)
  assert.match(app, /<LoadingSproutIllustration size=\{78\} \/>/)
  assert.match(app, /<WelcomeTransition ready=\{Boolean\(state\)\} suppressed=\{autoShowOnboarding\} brandName=\{WORKBENCH_NAME\} \/>/)

  const welcome = read('frontend/src/components/WelcomeTransition.jsx')
  assert.match(welcome, /data-testid="welcome-transition"/)
  assert.match(welcome, /data-testid="welcome-skip"/)
  assert.match(welcome, /data-illust="welcome-orbit"/)
  assert.match(welcome, /<BrandMark size=\{44\} className="ic-welcome-mark" \/>/)
})

const binary = findChromium()
const evidence = process.env.IC_K167_EVIDENCE === '1' && evidenceOut('k167-empty-state-brand')

const MEASURE_HELPER = `(() => {
  window.k167CheckEmpty = (selector, opts = {}) => {
    const el = document.querySelector(selector)
    if (!el) return { found: false, selector }
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    const svg = el.querySelector('svg[data-illust], svg[data-testid="brand-hero-illustration"]')
    const sr = svg ? svg.getBoundingClientRect() : null
    const title = el.querySelector('.ic-dashed-title, .ic-empty-title, .ic-canvas-empty-title, .ic-waking-title, .ic-welcome-title')
    const titleFont = title ? getComputedStyle(title).fontFamily : ''
    const overflowDoc = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)
    const overflowEl = Math.max(0, el.scrollWidth - el.clientWidth)
    const rightClip = [...el.querySelectorAll('button, a, svg, .ic-dashed-title, .ic-dashed-desc, .ic-waking-title, .ic-welcome-title, .ic-waking-hint, .ic-welcome-sub')].filter(c => {
      const cr = c.getBoundingClientRect()
      return cr.width > 0 && (cr.right > r.right + 1.5 || cr.left < r.left - 1.5)
    }).length
    const btn = opts.actionSelector ? el.querySelector(opts.actionSelector) : null
    let actionHittable = null
    if (btn) {
      const br = btn.getBoundingClientRect()
      const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2)
      actionHittable = Boolean(hit && (hit === btn || btn.contains(hit)))
    }
    return {
      found: true,
      selector,
      vw: innerWidth,
      vh: innerHeight,
      rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), b: Math.round(r.bottom) },
      aboveFold: r.top >= 0 && r.top < innerHeight - 40,
      borderTopStyle: cs.borderTopStyle,
      borderBottomStyle: cs.borderBottomStyle,
      titleFont,
      svg: sr ? {
        illust: svg.dataset.illust || svg.dataset.testid || '',
        w: Math.round(sr.width),
        h: Math.round(sr.height),
        aspectRatio: sr.height > 0 ? Number((sr.width / sr.height).toFixed(2)) : 0,
      } : null,
      overflowDoc,
      overflowEl,
      rightClip,
      actionHittable,
    }
  }
})()`

function assertEmptyMetrics(m, label, { expectSvg = true, expectSolid = true, expectSansTitle = false, expectAction = false } = {}) {
  assert.equal(m.found, true, `${label}: empty container present`)
  assert.equal(m.overflowDoc, 0, `${label}: zero document horizontal overflow (got ${m.overflowDoc})`)
  assert.equal(m.overflowEl, 0, `${label}: zero container horizontal overflow (got ${m.overflowEl})`)
  assert.equal(m.rightClip, 0, `${label}: zero child right/left clip`)
  assert.equal(m.aboveFold, true, `${label}: visible above fold (top=${m.rect.t}, vh=${m.vh})`)
  if (expectSolid) {
    assert.notEqual(m.borderTopStyle, 'dashed', `${label}: no dashed top border`)
    assert.notEqual(m.borderBottomStyle, 'dashed', `${label}: no dashed bottom border`)
  }
  if (expectSvg) {
    assert.ok(m.svg && m.svg.w >= 40 && m.svg.h >= 40, `${label}: clear SVG rendered (${JSON.stringify(m.svg)})`)
    assert.ok(m.svg.aspectRatio >= 0.85 && m.svg.aspectRatio <= 1.5, `${label}: undistorted SVG aspect ratio (${m.svg.aspectRatio})`)
  }
  if (expectSansTitle) {
    assert.ok(m.titleFont && !/Songti|Georgia|Times New Roman|Source Serif/i.test(m.titleFont), `${label}: sans-serif title (got ${m.titleFont})`)
  }
  if (expectAction) {
    assert.equal(m.actionHittable, true, `${label}: action button hittable`)
  }
}

renderTest('k167 真渲染：全站空态图形清晰、无虚线违和边框、无溢出（桌面1440 / 手机390 & 360 × 中英 × 明暗 × 晴蓝/月青 + reduced-motion）', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k167-render-')
  const dataDir = join(root, 'data')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const db = openCoreDb({ dataDir })
    let cardId
    try {
      db.updateSettings({ onboardingCompleted: true })
      db.createProject({ id: 'demo-orbit', name: '星轨演示项目', autoDispatch: false })
      const card = db.createTodo({
        id: 'demo-card-1',
        projectId: 'demo-orbit',
        title: '核对空态占位图形与品牌视觉对齐（虚构演示）',
        phase: 'todo',
        kind: 'code',
        agentId: 'agent-builder',
      })
      db.db.prepare('UPDATE todos SET timeline_json = ? WHERE id = ?').run('[]', card.id)
      cardId = card.id
    } finally {
      db.close()
    }

    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: MEASURE_HELPER })

    const afterDir = evidence ? join(evidence, 'after') : null
    if (afterDir) mkdirSync(afterDir, { recursive: true })
    const report = { browser: (await send('Browser.getVersion')).product, kernel: 'main.mjs --no-engine', checks: [] }

    const setViewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile: width <= 860, deviceScaleFactor: width <= 860 ? 2 : 1,
    })
    const wait = expr => waitFor(() => evaluate(expr), expr)
    const settle = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 200))))')
    const snap = async name => {
      if (!afterDir) return
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(afterDir, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const record = (name, metrics, opts) => {
      assertEmptyMetrics(metrics, name, opts)
      report.checks.push({ name, ...metrics })
    }

    // 1. Desktop 1440 — Tide light zh (direct comparison to reported blue-sprout Diff screenshot)
    await setViewport(1440, 900)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0&todo=${cardId}` })
    await wait("Boolean(document.querySelector('.ic-drawer .ic-subtabs'))")
    await evaluate("localStorage.setItem('infinite-code:palette', 'tide'); document.documentElement.dataset.palette = 'tide'; true")
    await evaluate(`[...document.querySelectorAll('.ic-drawer .ic-tab-btn')].find(b => b.textContent.includes('差异'))?.click(); true`)
    await wait("Boolean(document.querySelector('[data-testid=todo-diff-empty]'))")
    await settle()
    record(
      'diff-empty-1440-tide-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=todo-diff-empty]', { actionSelector: '[data-testid=btn-diff-empty-refresh]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('01-diff-empty-desktop-1440-tide-light-zh')

    // 2. Desktop 1440 — Moon default light zh: Diff, Run, Timeline
    await evaluate("localStorage.setItem('infinite-code:palette', 'moon'); document.documentElement.dataset.palette = 'moon'; true")
    await settle()
    record(
      'diff-empty-1440-moon-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=todo-diff-empty]', { actionSelector: '[data-testid=btn-diff-empty-refresh]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('02-diff-empty-desktop-1440-moon-light-zh')

    await evaluate("document.querySelector('[data-testid=drawer-tab-run]')?.click(); true")
    await wait("Boolean(document.querySelector('[data-testid=runlog-empty]'))")
    await settle()
    record(
      'run-empty-1440-moon-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=runlog-empty]')"),
      { expectSvg: true, expectSolid: true },
    )
    await snap('03-run-empty-desktop-1440-moon-light-zh')

    await evaluate(`[...document.querySelectorAll('.ic-drawer .ic-tab-btn')].find(b => b.textContent.includes('时间线'))?.click(); true`)
    await wait("Boolean(document.querySelector('[data-testid=todo-timeline-empty]'))")
    await settle()
    record(
      'timeline-empty-1440-moon-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=todo-timeline-empty]')"),
      { expectSvg: true, expectSolid: true },
    )
    await snap('04-timeline-empty-desktop-1440-moon-light-zh')

    // 3. Desktop 1440 — Moon dark zh & en Diff empty
    await evaluate("document.documentElement.dataset.theme = 'dark'; document.documentElement.classList.add('dark'); true")
    await evaluate(`[...document.querySelectorAll('.ic-drawer .ic-tab-btn')].find(b => b.textContent.includes('差异'))?.click(); true`)
    await wait("Boolean(document.querySelector('[data-testid=todo-diff-empty]'))")
    await settle()
    record(
      'diff-empty-1440-moon-dark-zh',
      await evaluate("k167CheckEmpty('[data-testid=todo-diff-empty]', { actionSelector: '[data-testid=btn-diff-empty-refresh]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('05-diff-empty-desktop-1440-moon-dark-zh')

    // Switch to English dark & test Phones 390x844 and 360x740
    await evaluate("localStorage.setItem('infinite-code:locale', 'en'); true")
    await send('Page.navigate', { url: `${kernel.base}/?theme=dark&welcome=0&todo=${cardId}` })
    await wait("document.documentElement.lang.startsWith('en') && Boolean(document.querySelector('.ic-drawer .ic-subtabs'))")
    await evaluate(`[...document.querySelectorAll('.ic-drawer .ic-tab-btn')].find(b => b.textContent.includes('Diff'))?.click(); true`)
    await wait("Boolean(document.querySelector('[data-testid=todo-diff-empty]'))")
    await settle()
    record(
      'diff-empty-1440-moon-dark-en',
      await evaluate("k167CheckEmpty('[data-testid=todo-diff-empty]', { actionSelector: '[data-testid=btn-diff-empty-refresh]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('06-diff-empty-desktop-1440-moon-dark-en')

    await setViewport(390, 844)
    await settle()
    record(
      'diff-empty-phone-390-dark-en',
      await evaluate("k167CheckEmpty('[data-testid=todo-diff-empty]', { actionSelector: '[data-testid=btn-diff-empty-refresh]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('07-diff-empty-phone-390-dark-en')

    await setViewport(360, 740)
    await evaluate("localStorage.setItem('infinite-code:locale', 'zh'); true")
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0&todo=${cardId}` })
    await wait("document.documentElement.lang.startsWith('zh') && Boolean(document.querySelector('.ic-drawer .ic-subtabs'))")
    await evaluate(`[...document.querySelectorAll('.ic-drawer .ic-tab-btn')].find(b => b.textContent.includes('差异'))?.click(); true`)
    await wait("Boolean(document.querySelector('[data-testid=todo-diff-empty]'))")
    await settle()
    record(
      'diff-empty-phone-360-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=todo-diff-empty]', { actionSelector: '[data-testid=btn-diff-empty-refresh]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('08-diff-empty-phone-360-light-zh')

    // 4. Desktop 1440 light zh — Workbench no-topic + empty kanban lanes + archived + KB + Schedules + Quota + Usage + Inbox + CmdK
    await setViewport(1440, 900)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await wait("Boolean(document.querySelector('.ic-chat-messages .ic-dashed-card')) && Boolean(document.querySelector('[data-testid=lane-empty-active]'))")
    await settle()
    record(
      'workbench-notopic-1440-light-zh',
      await evaluate("k167CheckEmpty('.ic-chat-messages .ic-dashed-card', { actionSelector: '.ic-btn.primary' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    record(
      'kanban-empty-lane-1440-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=lane-empty-active]')"),
      { expectSvg: false, expectSolid: true },
    )
    await snap('09-workbench-notopic-and-lanes-1440-light-zh')

    // The wish desk with nothing pending
    await evaluate("document.querySelector('[data-testid=approval-inbox-btn]')?.click(); true")
    await wait("Boolean(document.querySelector('.ic-deck-empty'))")
    await settle()
    record(
      'wish-desk-empty-1440-light-zh',
      await evaluate("k167CheckEmpty('.ic-deck-empty')"),
      { expectSvg: true, expectSolid: false },
    )
    await evaluate("document.querySelector('[data-testid=deck-close-btn]')?.click(); true")
    await wait("!document.querySelector('[data-testid=card-deck-stage]')")

    // Archived cards empty
    await evaluate(`[...document.querySelectorAll('.ic-board-pane .ic-tab-btn')].find(b => b.textContent.includes('归档'))?.click(); true`)
    await wait("Boolean(document.querySelector('.ic-board-pane .ic-dashed-card'))")
    await settle()
    record(
      'archived-cards-empty-1440-light-zh',
      await evaluate("k167CheckEmpty('.ic-board-pane .ic-dashed-card')"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true },
    )
    await snap('10-archived-cards-empty-1440-light-zh')

    // Knowledge Base: Memories, Documents, Artifacts empty
    await evaluate(`[...document.querySelectorAll('.ic-sidebar button')].find(b => b.textContent.includes('知识库'))?.click(); true`)
    await wait("Boolean(document.querySelector('.ic-page-scroll .ic-dashed-card'))")
    await settle()
    record(
      'kb-memories-empty-1440-light-zh',
      await evaluate("k167CheckEmpty('.ic-page-scroll .ic-dashed-card', { actionSelector: '.ic-btn.primary' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('11-knowledge-memories-empty-1440-light-zh')

    await evaluate("document.querySelector('[data-testid=kb-artifacts]')?.click(); true")
    await wait("Boolean(document.querySelector('[data-testid=artifacts-empty]'))")
    await settle()
    record(
      'kb-artifacts-empty-1440-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=artifacts-empty]')"),
      { expectSvg: true, expectSolid: true },
    )
    await snap('12-knowledge-artifacts-empty-1440-light-zh')

    // Schedules empty (desktop 1440 & phone 390)
    await evaluate(`[...document.querySelectorAll('.ic-sidebar button')].find(b => b.textContent.includes('定时调度'))?.click(); true`)
    await wait("Boolean(document.querySelector('[data-testid=schedules-empty]'))")
    await settle()
    record(
      'schedules-empty-1440-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=schedules-empty]', { actionSelector: '[data-testid=btn-new-schedule]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('13-schedules-empty-1440-light-zh')

    await setViewport(390, 844)
    await settle()
    record(
      'schedules-empty-phone-390-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=schedules-empty]', { actionSelector: '[data-testid=btn-new-schedule]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('14-schedules-empty-phone-390-light-zh')

    // Quota & Token Usage empty (desktop 1440 dark)
    await setViewport(1440, 900)
    await evaluate("document.documentElement.dataset.theme = 'dark'; document.documentElement.classList.add('dark'); true")
    await wait(`[...document.querySelectorAll('.ic-sidebar button')].some(b => b.textContent.includes('额度'))`)
    await evaluate(`[...document.querySelectorAll('.ic-sidebar button')].find(b => b.textContent.includes('额度'))?.click(); true`)
    await wait("Boolean(document.querySelector('[data-testid=quota-empty]')) && Boolean(document.querySelector('[data-testid=token-usage-empty]'))")
    await settle()
    record(
      'quota-empty-1440-dark-zh',
      await evaluate("k167CheckEmpty('[data-testid=quota-empty]', { actionSelector: '[data-testid=quota-add-first]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    record(
      'usage-empty-1440-dark-zh',
      await evaluate("k167CheckEmpty('[data-testid=token-usage-empty]')"),
      { expectSvg: true, expectSolid: true },
    )
    await snap('15-quota-usage-empty-1440-dark-zh')

    // Command Palette no-results empty state
    await evaluate("document.querySelector('[data-testid=topbar-search-trigger]')?.click(); true")
    await wait("Boolean(document.querySelector('.ic-cmd-modal input'))")
    await evaluate(`(() => {
      const inp = document.querySelector('.ic-cmd-modal input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, 'zzzz-nonexistent-query-k167')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await wait("Boolean(document.querySelector('.ic-cmd-modal [data-illust=no-search]'))")
    await settle()
    record(
      'cmdk-no-results-1440-dark-zh',
      await evaluate("k167CheckEmpty('.ic-cmd-modal .ic-empty')"),
      { expectSvg: true, expectSolid: false },
    )
    await snap('16-cmdk-no-results-1440-dark-zh')

    // 5. Cold-start Waking Splash & Welcome Transition (WITHOUT ?welcome=0!) across 1440 / 390 / 360, zh/en, light/dark, reduced-motion
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await evaluate("localStorage.removeItem('infinite-code:welcome-seen'); sessionStorage.removeItem('infinite-code:welcome-seen'); localStorage.setItem('infinite-code:locale', 'zh'); localStorage.setItem('infinite-code:palette', 'moon'); true")
    await setViewport(1440, 900)
    const { identifier: holdId } = await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const origFetch = window.fetch.bind(window);
        window.__k167ReleaseState = null;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input?.url || '';
          if (url.includes('/api/rpc/get-state')) {
            return new Promise(resolve => { window.__k167ReleaseState = () => resolve(origFetch(input, init)); });
          }
          return origFetch(input, init);
        };
      })()`,
    })
    await send('Page.navigate', { url: `${kernel.base}/?theme=light` })
    await wait("Boolean(document.querySelector('[data-testid=waking-splash] [data-illust=loading]'))")
    await settle()
    record(
      'waking-splash-1440-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=waking-splash] .ic-waking-card')"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true },
    )
    await snap('17-waking-splash-desktop-1440-light-zh')

    // Release get-state -> cold-start WelcomeTransition plays automatically (no ?welcome=0)
    await evaluate('window.__k167ReleaseState?.(); true')
    await wait("document.querySelector('[data-testid=welcome-transition]')?.dataset.welcomePhase === 'showing'")
    await settleFrames(evaluate, 2)
    const coldWelcome = await evaluate(`(() => {
      const m = k167CheckEmpty('[data-testid=welcome-transition] .ic-welcome-card', { actionSelector: '[data-testid=welcome-skip]' })
      const ov = document.querySelector('[data-testid=welcome-transition]')
      const tab = document.querySelector('[data-testid=board-tab]')
      const tr = tab?.getBoundingClientRect()
      const hit = tr ? document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2) : null
      return { ...m, overlayPointerEvents: getComputedStyle(ov).pointerEvents, tabReachableUnderOverlay: Boolean(tab && hit && tab.contains(hit)) }
    })()`)
    assert.equal(coldWelcome.overlayPointerEvents, 'none')
    assert.equal(coldWelcome.tabReachableUnderOverlay, true)
    record('welcome-coldstart-1440-light-zh', coldWelcome, { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true })
    await snap('18-welcome-coldstart-desktop-1440-light-zh')

    // Clicking welcome-skip dismisses immediately
    await evaluate("document.querySelector('[data-testid=welcome-skip]')?.click(); true")
    await wait("!document.querySelector('[data-testid=welcome-transition]')")

    // Phone 360x740 dark zh Waking Splash (still with hold script active)
    await setViewport(360, 740)
    await send('Page.navigate', { url: `${kernel.base}/?theme=dark` })
    await wait("Boolean(document.querySelector('[data-testid=waking-splash] [data-illust=loading]'))")
    await settle()
    record(
      'waking-splash-phone-360-dark-zh',
      await evaluate("k167CheckEmpty('[data-testid=waking-splash] .ic-waking-card')"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true },
    )
    await snap('22-waking-splash-phone-360-dark-zh')
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: holdId })

    // Desktop 1440 dark en Welcome Transition (natural cold-start after clearing seen flag, no ?welcome=0)
    await setViewport(1440, 900)
    await evaluate("localStorage.removeItem('infinite-code:welcome-seen'); sessionStorage.removeItem('infinite-code:welcome-seen'); localStorage.setItem('infinite-code:locale', 'en'); true")
    await send('Page.navigate', { url: `${kernel.base}/?theme=dark` })
    await wait("document.documentElement.lang.startsWith('en') && document.querySelector('[data-testid=welcome-transition]')?.dataset.welcomePhase === 'showing'")
    await settleFrames(evaluate, 2)
    record(
      'welcome-coldstart-1440-dark-en',
      await evaluate("k167CheckEmpty('[data-testid=welcome-transition] .ic-welcome-card', { actionSelector: '[data-testid=welcome-skip]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('19-welcome-coldstart-desktop-1440-dark-en')

    // Phone 390x844 dark en Welcome Transition (manual replay hook)
    await setViewport(390, 844)
    await evaluate("window.__icWelcome.replay(); true")
    await wait("document.querySelector('[data-testid=welcome-transition]')?.dataset.welcomePhase === 'showing'")
    await settleFrames(evaluate, 2)
    record(
      'welcome-coldstart-phone-390-dark-en',
      await evaluate("k167CheckEmpty('[data-testid=welcome-transition] .ic-welcome-card', { actionSelector: '[data-testid=welcome-skip]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('20-welcome-coldstart-phone-390-dark-en')

    // Phone 360x740 light zh Welcome Transition (fresh cold-start, no ?welcome=0)
    await setViewport(360, 740)
    await evaluate("localStorage.removeItem('infinite-code:welcome-seen'); sessionStorage.removeItem('infinite-code:welcome-seen'); localStorage.setItem('infinite-code:locale', 'zh'); true")
    await send('Page.navigate', { url: `${kernel.base}/?theme=light` })
    await wait("document.documentElement.lang.startsWith('zh') && document.querySelector('[data-testid=welcome-transition]')?.dataset.welcomePhase === 'showing'")
    await settleFrames(evaluate, 2)
    record(
      'welcome-coldstart-phone-360-light-zh',
      await evaluate("k167CheckEmpty('[data-testid=welcome-transition] .ic-welcome-card', { actionSelector: '[data-testid=welcome-skip]' })"),
      { expectSvg: true, expectSolid: true, expectSansTitle: true, expectAction: true },
    )
    await snap('21-welcome-coldstart-phone-360-light-zh')

    // Reduced-motion verification: cold-start skips welcome automatically; manual replay & loading animations are frozen cleanly
    await setViewport(1440, 900)
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await evaluate("localStorage.removeItem('infinite-code:welcome-seen'); sessionStorage.removeItem('infinite-code:welcome-seen'); true")
    await send('Page.navigate', { url: `${kernel.base}/?theme=light` })
    await wait("Boolean(document.querySelector('[data-testid=board-tab]'))")
    await evaluate('new Promise(r => setTimeout(r, 80))')
    assert.equal(await evaluate("Boolean(document.querySelector('[data-testid=welcome-transition]'))"), false, 'cold start skips welcome auto-play under prefers-reduced-motion')

    await evaluate("window.__icWelcome.replay(); true")
    await wait("document.querySelector('[data-testid=welcome-transition]')?.dataset.welcomePhase === 'showing'")
    const reducedCheck = await evaluate(`(() => {
      const card = document.querySelector('.ic-welcome-card')
      const ring = document.querySelector('.ic-welcome-orbit-ring')
      const prog = document.querySelector('.ic-welcome-progress')
      const loader = document.createElement('div')
      loader.className = 'ic-loading-ring'
      document.body.appendChild(loader)
      const loaderAnim = getComputedStyle(loader).animationName
      loader.remove()
      return {
        welcomeCardAnim: getComputedStyle(card).animationName,
        welcomeRingAnim: getComputedStyle(ring).animationName,
        welcomeProgressAnim: getComputedStyle(prog).animationName,
        loadingRingAnim: loaderAnim,
      }
    })()`)
    assert.equal(reducedCheck.welcomeCardAnim, 'none')
    assert.equal(reducedCheck.welcomeRingAnim, 'none')
    assert.equal(reducedCheck.welcomeProgressAnim, 'none')
    assert.equal(reducedCheck.loadingRingAnim, 'none')
    await snap('23-welcome-reduced-motion-1440-light-zh')
    report.reducedMotionCheck = reducedCheck

    if (evidence) {
      writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
    assert.ok(report.checks.length >= 22, `expected >= 22 verified empty-state & splash checks, got ${report.checks.length}`)
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
