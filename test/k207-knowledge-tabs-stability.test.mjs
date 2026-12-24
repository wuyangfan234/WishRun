// @tier render @area knowledge
// #207 Knowledge Base primary tabs & action-slot layout stability regression test:
// - Verifies primary tabs (Memories / Documents / Artifacts) keep exact 0px fixed position, size, and order
//   across all tab switches, count digit growth (1 -> 2 -> 3 digits) + refresh, viewports (1440/1280/1024/768/390/360),
//   locales (zh/en), and themes (light/dark).
// - Verifies action bar & primary CTA slot stability ("New document" shares the same primary action slot as "Add memory",
//   Refresh stays fixed across all 3 tabs, no group jumping/wrapping/overlap/clipping/occlusion, zero horizontal overflow,
//   zero console/page errors, and interactive modals/panels still work).
// Set IC_K207_EVIDENCE=1 (or =before for baseline capture) to save screenshots & geometry JSON into evidence/k207-knowledge-tabs/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
  rpc,
  startKernel,
  stop,
  waitFor,
} from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { detailLines } from '../scripts/test-tracks.mjs'
import { waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

test('#207 static contract: DocsMemoriesView preserves testids & app.css remains token-only', () => {
  const jsx = read('frontend/src/components/DocsMemoriesView.jsx')
  for (const tid of [
    'kb-artifacts',
    'btn-memory-history',
    'btn-tidy-memories',
    'kb-filters',
    'kb-filter-category',
    'kb-filter-scope',
    'kb-filter-owner',
    'kb-sort',
    'kb-memory-list',
    'kb-document-list',
    'artifact-center',
    'kb-memory-modal',
    'kb-doc-modal',
  ]) {
    assert.ok(jsx.includes(tid), `DocsMemoriesView must preserve ${tid}`)
  }

  const css = read('frontend/src/styles/app.css').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(css, /#[0-9a-f]{3}(?:[0-9a-f]{3})?(?:[0-9a-f]{2})?(?![0-9a-z_-])/i, 'app.css must stay hex-free')
  assert.doesNotMatch(css, /\b(?:rgba?|hsla?)\s*\(/i, 'app.css must stay rgb/hsl-free')
})

const binary = findChromium()
const evidenceMode = process.env.IC_K207_EVIDENCE || ''
const evidenceRoot = evidenceMode ? evidenceOut('k207-knowledge-tabs') : null
const evidenceDir = evidenceRoot ? join(evidenceRoot, evidenceMode === 'before' ? 'before' : 'after') : null

function seedKnowledgeBase(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: '星图工坊', autoDispatch: false })
    const topic = db.createTopic({ id: 'tp-k207', projectId: 'atlas', title: '知识库顶栏稳定性核验', autopilot: false })

    // 1-digit initial counts: 3 live memories, 3 documents (1 artifact + 2 notes)
    for (let i = 1; i <= 3; i++) {
      db.saveMemory({
        scope: i === 1 ? 'global' : 'project',
        scopeId: i === 1 ? '' : 'atlas',
        category: i === 2 ? 'pitfall' : 'architecture',
        title: `样例记忆 ${i}`,
        content: `用于验证知识库顶部主选项卡与动作区几何稳定性的虚构记忆正文 #${i}。`,
        status: 'approved',
      })
    }
    db.saveDocument({
      projectId: 'atlas',
      title: '顶栏布局约束说明',
      kind: 'spec',
      content: '# 顶栏布局约束\n\n虚构测试文档，用于验证文档列表与新建文档入口。',
    })
    db.saveDocument({
      projectId: 'atlas',
      title: '响应断点验收记录',
      kind: 'note',
      content: '覆盖桌面、平板与移动端视口下的选项卡对齐验证。',
    })
    db.saveDocument({
      projectId: 'atlas',
      topicId: topic.id,
      title: '架构核验产物样例',
      kind: 'artifact',
      content: '由虚构话题归档的示例产物文档。',
    })
  } finally {
    db.close()
  }
}

const PROBE_HELPER = `(() => {
  const round = n => Math.round(n * 100) / 100
  const rectOf = el => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      left: round(r.left),
      right: round(r.right),
      top: round(r.top),
      bottom: round(r.bottom),
      width: round(r.width),
      height: round(r.height),
    }
  }
  const isVisible = el => {
    if (!el) return false
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const isHittable = el => {
    if (!isVisible(el)) return false
    const r = el.getBoundingClientRect()
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) return false
    const hit = document.elementFromPoint(cx, cy)
    return Boolean(hit && (hit === el || el.contains(hit)))
  }
  const overlaps = (a, b) => !(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5)

  window.__k207Measure = () => {
    const pageScroll = document.querySelector('.ic-page-scroll')
    const pageInner = document.querySelector('.ic-page-inner')
    const header = pageInner?.querySelector('[data-testid="kb-header"]') || pageInner?.firstElementChild
    const artBtn = document.querySelector('[data-testid="kb-artifacts"]')
    const tabGroup = artBtn?.closest('.ic-tab-group') || null
    const tabBtns = tabGroup ? [...tabGroup.querySelectorAll('.ic-tab-btn')] : []
    const [memBtn, docBtn, artifactsBtn] = tabBtns
    const refreshBtn = header?.querySelector('[data-testid="kb-btn-refresh"]')
      || header?.querySelector('button[aria-label="刷新"], button[aria-label="Refresh"]')
      || null
    const historyBtn = header?.querySelector('[data-testid="btn-memory-history"]') || null
    const tidyBtn = header?.querySelector('[data-testid="btn-tidy-memories"]') || null
    const primaryBtn = header?.querySelector('[data-testid="kb-btn-add-memory"], [data-testid="kb-btn-new-document"]')
      || header?.querySelector('button.ic-btn.primary')
      || null
    const actionsBar = header?.querySelector('[data-testid="kb-actions"]') || refreshBtn?.parentElement || null

    const allHeaderButtons = header ? [...header.querySelectorAll('button')].filter(isVisible) : []
    const btnEntries = allHeaderButtons.map((b, idx) => ({
      idx,
      testId: b.dataset.testid || '',
      label: (b.innerText || b.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' '),
      rect: rectOf(b),
      scrollW: b.scrollWidth,
      clientW: b.clientWidth,
      hittable: isHittable(b),
    }))
    const overlapPairs = []
    for (let i = 0; i < btnEntries.length; i++) {
      for (let j = i + 1; j < btnEntries.length; j++) {
        if (overlaps(btnEntries[i].rect, btnEntries[j].rect)) {
          overlapPairs.push([btnEntries[i].label, btnEntries[j].label])
        }
      }
    }
    const innerRect = rectOf(pageInner)
    const clippedButtons = btnEntries.filter(b =>
      b.scrollW > b.clientW + 1
      || b.rect.left < -0.5
      || b.rect.right > innerWidth + 0.5
      || (innerRect && (b.rect.left < innerRect.left - 1 || b.rect.right > innerRect.right + 1))
    )
    const occludedButtons = btnEntries.filter(b => !b.hittable)

    const activeTab = memBtn?.classList.contains('active')
      ? 'memories'
      : docBtn?.classList.contains('active')
        ? 'documents'
        : artifactsBtn?.classList.contains('active')
          ? 'artifacts'
          : 'unknown'

    return {
      vw: innerWidth,
      vh: innerHeight,
      lang: document.documentElement.lang,
      theme: document.documentElement.dataset.theme || '',
      activeTab,
      docOverflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      scrollOverflowX: pageScroll ? Math.max(0, pageScroll.scrollWidth - pageScroll.clientWidth) : 0,
      tabGroupOverflowX: tabGroup ? Math.max(0, tabGroup.scrollWidth - tabGroup.clientWidth) : 0,
      pageInner: innerRect,
      tabGroup: rectOf(tabGroup),
      actionsBar: rectOf(actionsBar),
      tabs: {
        memories: { text: memBtn?.innerText?.trim().replace(/\\s+/g, ' ') || '', rect: rectOf(memBtn), visible: isVisible(memBtn) },
        documents: { text: docBtn?.innerText?.trim().replace(/\\s+/g, ' ') || '', rect: rectOf(docBtn), visible: isVisible(docBtn) },
        artifacts: { text: artifactsBtn?.innerText?.trim().replace(/\\s+/g, ' ') || '', rect: rectOf(artifactsBtn), visible: isVisible(artifactsBtn) },
      },
      actions: {
        refresh: { visible: isVisible(refreshBtn), rect: rectOf(refreshBtn) },
        history: { visible: isVisible(historyBtn), rect: rectOf(historyBtn) },
        tidy: { visible: isVisible(tidyBtn), rect: rectOf(tidyBtn) },
        primary: {
          visible: isVisible(primaryBtn),
          testId: primaryBtn?.dataset?.testid || '',
          text: primaryBtn?.innerText?.trim().replace(/\\s+/g, ' ') || '',
          rect: rectOf(primaryBtn),
        },
      },
      overlapPairs,
      clippedButtons: clippedButtons.map(b => ({ label: b.label, rect: b.rect, scrollW: b.scrollW, clientW: b.clientW })),
      occludedButtons: occludedButtons.map(b => b.label),
    }
  }
})()`

function rectDiff(a, b) {
  if (!a || !b) return { missing: true }
  return {
    left: Math.round((b.left - a.left) * 100) / 100,
    right: Math.round((b.right - a.right) * 100) / 100,
    top: Math.round((b.top - a.top) * 100) / 100,
    bottom: Math.round((b.bottom - a.bottom) * 100) / 100,
    width: Math.round((b.width - a.width) * 100) / 100,
    height: Math.round((b.height - a.height) * 100) / 100,
  }
}

function maxAbsDelta(diff) {
  if (diff.missing) return Infinity
  return Math.max(...Object.values(diff).map(v => Math.abs(v)))
}

/** Only the sides that moved: a report shows the first 120 characters of a failure or so. */
const moved = diff => JSON.stringify(Object.fromEntries(Object.entries(diff).filter(([, delta]) => delta !== 0)))

/** The runner prints a failure as one short line at the end of a run (#391), so the count and the first culprit lead. */
const failureMessage = failures => `failures=${failures.length}: ${failures.join(' || ')}`

function auditScenario(name, samples) {
  const failures = []
  const byTab = Object.fromEntries(samples.map(s => [s.activeTab, s]))
  const base = byTab.memories
  if (!base) return [`${name}: missing memories baseline sample`]

  for (const s of samples) {
    const tag = `${name} [${s.tag || s.activeTab}]`
    if (s.docOverflowX > 0) failures.push(`${tag}: document horizontal overflow ${s.docOverflowX}px`)
    if (s.scrollOverflowX > 0) failures.push(`${tag}: page-scroll horizontal overflow ${s.scrollOverflowX}px`)
    if (s.tabGroupOverflowX > 0) failures.push(`${tag}: tab-group horizontal overflow ${s.tabGroupOverflowX}px`)
    if (s.overlapPairs.length > 0) failures.push(`${tag}: overlapping header buttons ${JSON.stringify(s.overlapPairs)}`)
    if (s.clippedButtons.length > 0) failures.push(`${tag}: clipped header buttons ${JSON.stringify(s.clippedButtons)}`)
    if (s.occludedButtons.length > 0) failures.push(`${tag}: occluded header buttons ${JSON.stringify(s.occludedButtons)}`)

    // Relative order & same single horizontal line for the 3 primary tabs
    const m = s.tabs.memories.rect
    const d = s.tabs.documents.rect
    const a = s.tabs.artifacts.rect
    if (!m || !d || !a) {
      failures.push(`${tag}: missing primary tab rect`)
      continue
    }
    if (!(m.left < d.left && d.left < a.left && m.right <= d.left + 0.5 && d.right <= a.left + 0.5)) {
      failures.push(`${tag}: primary tabs order/adjacency broken (${JSON.stringify({ m, d, a })})`)
    }
    if (Math.abs(m.top - d.top) > 0 || Math.abs(d.top - a.top) > 0) {
      failures.push(`${tag}: primary tabs wrapped to different rows (tops=${m.top},${d.top},${a.top})`)
    }

    // Strict 0px stability of all 3 primary tabs vs baseline
    for (const key of ['memories', 'documents', 'artifacts']) {
      const diff = rectDiff(base.tabs[key].rect, s.tabs[key].rect)
      if (maxAbsDelta(diff) > 0) {
        failures.push(`${tag}: tab "${key}" shifted vs baseline: delta=${moved(diff)} (base=${JSON.stringify(base.tabs[key].rect)} now=${JSON.stringify(s.tabs[key].rect)})`)
      }
    }

    // Refresh button stays fixed across all tabs & refreshes
    const refDiff = rectDiff(base.actions.refresh.rect, s.actions.refresh.rect)
    if (!s.actions.refresh.visible || maxAbsDelta(refDiff) > 0) {
      failures.push(`${tag}: refresh button shifted vs baseline: delta=${moved(refDiff)}`)
    }

    // Touch targets stay >= 40px on mobile/tablet breakpoints (<= 860px)
    if (s.vw <= 860) {
      for (const key of ['memories', 'documents', 'artifacts']) {
        if (s.tabs[key].rect.height < 40) {
          failures.push(`${tag}: mobile tab "${key}" height ${s.tabs[key].rect.height} < 40px`)
        }
      }
      if (s.actions.refresh.rect.height < 40 || s.actions.refresh.rect.width < 40) {
        failures.push(`${tag}: mobile refresh touch box ${s.actions.refresh.rect.width}x${s.actions.refresh.rect.height} < 40px`)
      }
      if (s.actions.primary.visible && s.actions.primary.rect.height < 40) {
        failures.push(`${tag}: mobile primary CTA height ${s.actions.primary.rect.height} < 40px`)
      }
    }
  }

  // Primary CTA slot consistency between memories ("新增记忆") and documents ("新建文档")
  const memPrim = byTab.memories?.actions?.primary
  const docPrim = byTab.documents?.actions?.primary
  if (!memPrim?.visible || !docPrim?.visible) {
    failures.push(`${name}: primary CTA missing on memories or documents tab`)
  } else {
    const pDiff = rectDiff(memPrim.rect, docPrim.rect)
    if (Math.abs(pDiff.top) > 0 || Math.abs(pDiff.bottom) > 0 || Math.abs(pDiff.right) > 0) {
      failures.push(`${name}: primary CTA ("新建文档" vs "新增记忆") slot shifted: delta=${moved(pDiff)} (mem=${JSON.stringify(memPrim.rect)} doc=${JSON.stringify(docPrim.rect)})`)
    }
    if (Math.abs(pDiff.left) > 0 || Math.abs(pDiff.width) > 0) {
      failures.push(`${name}: primary CTA box size/left drifted ("新建文档" vs "新增记忆"): delta=${moved(pDiff)} (mem=${JSON.stringify(memPrim.rect)} doc=${JSON.stringify(docPrim.rect)})`)
    }
  }

  // Artifacts tab hides primary CTA without moving tabs or refresh button
  if (byTab.artifacts?.actions?.primary?.visible) {
    failures.push(`${name}: artifacts tab should not display primary create CTA`)
  }

  return failures
}

test('#207 #396 the layout audit reports a drift of 0.01px, and the count and the first culprit lead the message', () => {
  const rect = (left, top = 0) => ({ left, right: left + 80, top, bottom: top + 40, width: 80, height: 40 })
  const sample = (activeTab, { tabsTop = 0, occludedButtons = [] } = {}) => ({
    activeTab, vw: 390, docOverflowX: 0, scrollOverflowX: 0, tabGroupOverflowX: 0, overlapPairs: [], clippedButtons: [], occludedButtons,
    tabs: { memories: { rect: rect(0, tabsTop) }, documents: { rect: rect(80, tabsTop) }, artifacts: { rect: rect(160, tabsTop) } },
    actions: { refresh: { visible: true, rect: rect(300, 50) }, primary: { visible: activeTab !== 'artifacts', rect: rect(200, 50) } },
  })
  const audit = changes => auditScenario('390-zh-light', ['memories', 'documents', 'artifacts'].map(tab => sample(tab, changes[tab])))
  assert.deepEqual(audit({}), [])

  const shifted = audit({ documents: { tabsTop: 0.01 } })
  assert.equal(shifted.length, 3)
  const covered = audit({ memories: { occludedButtons: ['记忆 3'] } })
  for (const [failures, start] of [
    [shifted, 'failures=3: 390-zh-light [documents]: tab "memories" shifted vs baseline: delta={"top":0.01,"bottom":0.01}'],
    [covered, 'failures=1: 390-zh-light [memories]: occluded header buttons ["记忆 3"]'],
  ]) {
    const message = failureMessage(failures)
    assert.ok(message.slice(0, 120).startsWith(start), message)
    const [, line] = detailLines([{ file: 'test/k207.test.mjs', what: '#207', message }])
    assert.ok(line.includes(`| ${start}`), line)
  }
})

const SCENARIOS = [
  { id: '1440-zh-light', width: 1440, height: 900, lang: 'zh', theme: 'light', captureTabs: ['memories', 'documents', 'artifacts'] },
  { id: '1440-zh-dark', width: 1440, height: 900, lang: 'zh', theme: 'dark', captureTabs: ['memories', 'documents'] },
  { id: '1440-en-light', width: 1440, height: 900, lang: 'en', theme: 'light', captureTabs: ['memories', 'documents', 'artifacts'] },
  { id: '1280-zh-light', width: 1280, height: 800, lang: 'zh', theme: 'light', captureTabs: [] },
  { id: '1024-zh-light', width: 1024, height: 768, lang: 'zh', theme: 'light', captureTabs: ['memories', 'documents', 'artifacts'] },
  { id: '1024-en-dark', width: 1024, height: 768, lang: 'en', theme: 'dark', captureTabs: ['memories', 'documents'] },
  { id: '768-zh-light', width: 768, height: 1024, lang: 'zh', theme: 'light', captureTabs: [] },
  { id: '390-zh-light', width: 390, height: 844, lang: 'zh', theme: 'light', captureTabs: ['memories', 'documents', 'artifacts'] },
  { id: '390-en-dark', width: 390, height: 844, lang: 'en', theme: 'dark', captureTabs: ['memories', 'documents'] },
  { id: '360-zh-light', width: 360, height: 740, lang: 'zh', theme: 'light', captureTabs: ['memories', 'documents'] },
  { id: '360-en-light', width: 360, height: 740, lang: 'en', theme: 'light', captureTabs: ['memories', 'documents'] },
]

renderTest('#207 真渲染：知识库主选项卡与动作区在多宽度/中英/明暗/计数增长切换下 0px 固定不漂移', {
  skip: !binary && !evidenceDir && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async (signal, t) => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k207-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    seedKnowledgeBase(join(root, 'data'))
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    const wait = expr => waitUntil(() => evaluate(expr), { label: expr, timeoutMs: 25_000, signal })

    await send('Page.enable')
    await send('Runtime.enable')
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__k207Errors = []
        window.addEventListener('error', e => window.__k207Errors.push('error: ' + String(e.message || e.error || 'unknown')))
        window.addEventListener('unhandledrejection', e => window.__k207Errors.push('rejection: ' + String(e.reason || 'unknown')))
        const origErr = console.error.bind(console)
        console.error = (...args) => {
          window.__k207Errors.push('console.error: ' + args.map(a => String(a)).join(' '))
          origErr(...args)
        }
      })();\n${PROBE_HELPER}`,
    })

    const setViewport = async (width, height) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width, height, mobile: width <= 860, deviceScaleFactor: width <= 860 ? 2 : 1,
      })
      await wait(`innerWidth === ${width}`)
    }

    const waitSettled = () => wait(`(() => {
      const panel = document.querySelector('[data-view-panel="knowledge"]')
      if (!panel) return false
      const cs = getComputedStyle(panel)
      return cs.transform === 'none' && cs.opacity === '1' && panel.getAnimations().every(a => a.playState !== 'running')
    })()`)

    const settleFrame = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')

    const openKnowledge = async ({ width, height, lang, theme }) => {
      await setViewport(width, height)
      await openWithPreferences(page, `${kernel.base}/?theme=${theme}&welcome=0`, { locale: lang }, signal)
      if (width <= 860) {
        await wait('Boolean(document.querySelector(".ic-mobile-menu-btn"))')
        await evaluate('document.querySelector(".ic-mobile-menu-btn").click(); true')
        await wait('Boolean(document.querySelector(".ic-sidebar.open"))')
      }
      await wait(`Boolean(document.querySelector('.ic-sb-foot [aria-label="知识库"], .ic-sb-foot [aria-label="Knowledge"]'))`)
      await evaluate(`document.querySelector('.ic-sb-foot [aria-label="知识库"], .ic-sb-foot [aria-label="Knowledge"]').click(); true`)
      if (width <= 860) {
        await wait('!document.querySelector(".ic-sidebar.open")')
        // #396 The class is gone before the drawer is. Even with reduced motion the slide has to wait for the compositor,
        // on a busy machine for several frames, and until it starts the open drawer covers the header.
        await waitCssSettled(evaluate, '.ic-sidebar', { extraExpr: 'el.getBoundingClientRect().right <= 0', label: 'sidebar off the page', signal })
      }
      await wait('Boolean(document.querySelector("[data-testid=kb-artifacts]")) && Boolean(document.querySelector("[data-testid=kb-memory-list]"))')
      await waitSettled()
      await settleFrame()
    }

    const clickMainTab = async idx => {
      await evaluate(`(() => {
        const tg = document.querySelector('[data-testid="kb-artifacts"]').closest('.ic-tab-group')
        tg.querySelectorAll('.ic-tab-btn')[${idx}]?.click()
      })()`)
      const expected = idx === 0 ? 'memories' : idx === 1 ? 'documents' : 'artifacts'
      await wait(`(() => {
        const tg = document.querySelector('[data-testid="kb-artifacts"]')?.closest('.ic-tab-group')
        const btn = tg?.querySelectorAll('.ic-tab-btn')[${idx}]
        return Boolean(btn && btn.classList.contains('active'))
      })()`)
      if (expected === 'memories') await wait('Boolean(document.querySelector("[data-testid=kb-memory-list]"))')
      else if (expected === 'documents') await wait('Boolean(document.querySelector("[data-testid=kb-document-list]"))')
      else await wait('Boolean(document.querySelector("[data-testid=artifact-center]"))')
      await settleFrame()
    }

    const snap = async filename => {
      if (!evidenceDir) return
      mkdirSync(evidenceDir, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidenceDir, `${filename}.png`), Buffer.from(data, 'base64'))
    }

    const report = {
      mode: evidenceMode || 'test',
      browser: (await send('Browser.getVersion')).product,
      scenarios: {},
      countGrowth: {},
      failures: [],
    }

    // 1. Multi-viewport × locale × theme tab-switching matrix
    for (const sc of SCENARIOS) {
      await openKnowledge(sc)
      const samples = []
      const order = [
        { idx: 0, tab: 'memories' },
        { idx: 1, tab: 'documents' },
        { idx: 2, tab: 'artifacts' },
        { idx: 0, tab: 'memories', tag: 'memories-return' },
      ]
      for (const step of order) {
        if (step.tag || step.idx !== 0) await clickMainTab(step.idx)
        const m = await evaluate('window.__k207Measure()')
        m.tag = step.tag || step.tab
        samples.push(m)
        if (!step.tag && sc.captureTabs.includes(step.tab)) {
          await snap(`${sc.id}-${step.tab}`)
        }
      }
      const scFailures = auditScenario(sc.id, samples)
      report.scenarios[sc.id] = {
        samples,
        deltas: {
          documentsVsMemories: {
            memoriesTab: rectDiff(samples[0].tabs.memories.rect, samples[1].tabs.memories.rect),
            documentsTab: rectDiff(samples[0].tabs.documents.rect, samples[1].tabs.documents.rect),
            artifactsTab: rectDiff(samples[0].tabs.artifacts.rect, samples[1].tabs.artifacts.rect),
            refreshBtn: rectDiff(samples[0].actions.refresh.rect, samples[1].actions.refresh.rect),
            primaryBtn: rectDiff(samples[0].actions.primary.rect, samples[1].actions.primary.rect),
          },
          artifactsVsMemories: {
            memoriesTab: rectDiff(samples[0].tabs.memories.rect, samples[2].tabs.memories.rect),
            documentsTab: rectDiff(samples[0].tabs.documents.rect, samples[2].tabs.documents.rect),
            artifactsTab: rectDiff(samples[0].tabs.artifacts.rect, samples[2].tabs.artifacts.rect),
            refreshBtn: rectDiff(samples[0].actions.refresh.rect, samples[2].actions.refresh.rect),
          },
        },
        failures: scFailures,
      }
      report.failures.push(...scFailures)
    }

    // 2. Count digit growth (1-digit -> 2-digit -> 3-digit) + Refresh button click at 1440 zh & 360 en
    const growthConfigs = [
      { id: '1440-zh-light', width: 1440, height: 900, lang: 'zh', theme: 'light' },
      { id: '360-en-light', width: 360, height: 740, lang: 'en', theme: 'light' },
    ]
    const stageCounts = [
      { label: 'digits-2', targetMemories: 15, targetDocs: 14 },
      { label: 'digits-3', targetMemories: 105, targetDocs: 108 },
    ]

    // Measure 1-digit baseline on both configs before growing DB
    const growthBaselines = {}
    for (const cfg of growthConfigs) {
      // 切页矩阵已在相同数据量、视口、主题和语言下量过首次记忆页。
      growthBaselines[cfg.id] = report.scenarios[cfg.id].samples[0]
      report.countGrowth[cfg.id] = { baseline1Digit: growthBaselines[cfg.id], stages: {} }
    }

    let curMemCount = 3
    let curDocCount = 3
    for (const stage of stageCounts) {
      const db = openCoreDb({ dataDir: join(root, 'data') })
      try {
        while (curMemCount < stage.targetMemories) {
          curMemCount += 1
          db.saveMemory({
            scope: 'project',
            scopeId: 'atlas',
            category: 'general',
            title: `增长样例记忆 ${curMemCount}`,
            content: `计数增长验证条目 #${curMemCount}。`,
            status: 'approved',
          })
        }
        while (curDocCount < stage.targetDocs) {
          curDocCount += 1
          db.saveDocument({
            projectId: 'atlas',
            title: `增长样例文档 ${curDocCount}`,
            kind: 'note',
            content: `计数增长验证文档 #${curDocCount}。`,
          })
        }
      } finally {
        db.close()
      }

      for (const cfg of growthConfigs) {
        await openKnowledge(cfg)
        // Click real Refresh button and verify counts reflect new digits
        await evaluate(`(() => {
          const header = document.querySelector('.ic-page-inner')?.firstElementChild
          const ref = header?.querySelector('[data-testid="kb-btn-refresh"], button[aria-label="刷新"], button[aria-label="Refresh"]')
          ref?.click()
        })()`)
        await wait(`(() => {
          const tg = document.querySelector('[data-testid="kb-artifacts"]')?.closest('.ic-tab-group')
          const btns = tg ? [...tg.querySelectorAll('.ic-tab-btn')] : []
          return Boolean(btns[0]?.innerText?.includes('${stage.targetMemories}') && btns[1]?.innerText?.includes('${stage.targetDocs}'))
        })()`)
        await settleFrame()
        const afterMem = await evaluate('window.__k207Measure()')
        await clickMainTab(1)
        const afterDoc = await evaluate('window.__k207Measure()')
        const base = growthBaselines[cfg.id]
        const stageFailures = []
        for (const [subTag, sample] of [['memories', afterMem], ['documents', afterDoc]]) {
          for (const key of ['memories', 'documents', 'artifacts']) {
            const diff = rectDiff(base.tabs[key].rect, sample.tabs[key].rect)
            if (maxAbsDelta(diff) > 0) {
              stageFailures.push(`count-growth ${cfg.id} ${stage.label} [${subTag}] tab "${key}" shifted: ${moved(diff)} (base=${JSON.stringify(base.tabs[key].rect)} now=${JSON.stringify(sample.tabs[key].rect)})`)
            }
          }
          const refDiff = rectDiff(base.actions.refresh.rect, sample.actions.refresh.rect)
          if (maxAbsDelta(refDiff) > 0) {
            stageFailures.push(`count-growth ${cfg.id} ${stage.label} [${subTag}] refresh shifted: ${moved(refDiff)}`)
          }
          if (sample.docOverflowX > 0 || sample.scrollOverflowX > 0 || sample.tabGroupOverflowX > 0) {
            stageFailures.push(`count-growth ${cfg.id} ${stage.label} [${subTag}] overflow: doc=${sample.docOverflowX} scroll=${sample.scrollOverflowX} tabs=${sample.tabGroupOverflowX}`)
          }
        }
        report.countGrowth[cfg.id].stages[stage.label] = {
          memories: afterMem,
          documents: afterDoc,
          deltasVs1Digit: {
            memoriesTab: rectDiff(base.tabs.memories.rect, afterMem.tabs.memories.rect),
            documentsTab: rectDiff(base.tabs.documents.rect, afterMem.tabs.documents.rect),
            artifactsTab: rectDiff(base.tabs.artifacts.rect, afterMem.tabs.artifacts.rect),
          },
          failures: stageFailures,
        }
        report.failures.push(...stageFailures)
      }
    }

    // 3. Interactive smoke: Add memory modal, History panel, New document modal
    await openKnowledge({ width: 1440, height: 900, lang: 'zh', theme: 'light' })
    await evaluate(`document.querySelector('[data-testid="btn-memory-history"]')?.click(); true`)
    await wait('Boolean(document.querySelector("[data-testid=memory-history-panel]"))')
    await evaluate(`document.querySelector('[data-testid="btn-memory-history"]')?.click(); true`)
    await wait('!document.querySelector("[data-testid=memory-history-panel]")')

    await evaluate(`(() => {
      const header = document.querySelector('.ic-page-inner')?.firstElementChild
      const btn = header?.querySelector('[data-testid="kb-btn-add-memory"], button.ic-btn.primary')
      btn?.click()
    })()`)
    await wait('Boolean(document.querySelector("[data-testid=kb-memory-modal]"))')
    await evaluate(`document.querySelector('[data-testid="kb-memory-modal"] .ic-btn.icon.ghost')?.click(); true`)
    await wait('!document.querySelector("[data-testid=kb-memory-modal]")')

    await clickMainTab(1)
    await evaluate(`(() => {
      const header = document.querySelector('.ic-page-inner')?.firstElementChild
      const btn = header?.querySelector('[data-testid="kb-btn-new-document"], button.ic-btn.primary')
      btn?.click()
    })()`)
    await wait('Boolean(document.querySelector("[data-testid=kb-doc-modal]"))')
    await evaluate(`document.querySelector('[data-testid="kb-doc-modal"] .ic-btn.icon.ghost')?.click(); true`)
    await wait('!document.querySelector("[data-testid=kb-doc-modal]")')

    // Verify zero browser/console errors
    const pageErrors = await evaluate('window.__k207Errors || []')
    report.pageErrors = pageErrors
    if (pageErrors.length > 0) {
      report.failures.push(`browser console/page errors: ${JSON.stringify(pageErrors)}`)
    }

    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true })
      writeFileSync(join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }

    assert.deepEqual(report.failures, [], failureMessage(report.failures))
  } finally {
    unwatch()
    page?.close()
    await Promise.all([stop(browser?.proc), stop(kernel?.proc)])
    removeTempRoot(root)
  }
})
