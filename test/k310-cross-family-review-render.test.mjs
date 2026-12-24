// @tier render @area todos merge
// #310 Real Chromium render: review routing notice and the reviewer's cross-family switch.
// The data comes from the real orchestrator (fake runtime): a build on gpt (openai), a cross-family review that is
// still running, a settled cross-family review and a review started while the switch was off.
//  - drawer: the model box of the running review, the verdict card and the timeline each carry one short line
//    (cross-family build → review family / configured first choice); it never covers the verdict
//  - Agents: the reviewer card shows the switch (on by default) with a short explanation, builders do not; keyboard
//    toggling marks the draft dirty, saving persists it and a reload shows the stored state
//  - light / dark desktop 1440×900 and phone 390×844 without horizontal overflow, readable contrast, zh and en
//  - drift: the fallback route is configured as claude-opus-5.5 but the engine cannot switch and reports
//    claude-sonnet-4-6; model box and verdict name Sonnet with the plan as detail, the timeline labels the plan
//    (review start) and the actual result (review session model line) apart
// IC_K310_EVIDENCE=1 writes after-*.png to evidence/k310-visual/; IC_K310_BASELINE_DIST=<web/dist of the base
// commit> adds the old-UI before-*.png of the same data, IC_K310_DRIFT_BASELINE_DIST=<web/dist of the first #310
// revision> adds before-drift-*.png of the drift scenes (see evidence/k310/capture.mjs).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { settleFrames } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const execFileAsync = promisify(execFile)
const binary = findChromium()
const evidenceDir = process.env.IC_K310_EVIDENCE === '1' ? evidenceOut('k310-visual') : ''
const baselineDist = process.env.IC_K310_BASELINE_DIST || ''
const driftBaselineDist = process.env.IC_K310_DRIFT_BASELINE_DIST || ''
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

const git = async (cwd, args) => String((await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], { cwd })).stdout || '').trim()

function makeFakeRuntime() {
  let seq = 0
  const sessions = new Map()
  const runs = []
  return {
    runs,
    createSession({ title, agent, cwd, modelConfig, role } = {}) {
      const id = `sess-${++seq}`
      sessions.set(id, { id, title, agent, cwd, modelConfig, role, running: false, messages: [] })
      return { id }
    },
    getSession(id) {
      const s = sessions.get(id)
      return s ? { id: s.id, title: s.title, agent: s.agent, cwd: s.cwd, role: s.role, is_running: s.running, has_output: true, open_tools: 0 } : null
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    hasLiveSession: id => sessions.has(id),
    setSessionModelConfig(id, cfg) { const s = sessions.get(id); if (s) s.modelConfig = cfg },
    run(sessionId, prompt, opts = {}) {
      const s = sessions.get(sessionId)
      s.running = true
      const run_id = `run-${++seq}`
      runs.push({ sessionId, run_id, configId: opts?.modelConfig?.id || s.modelConfig?.id || '', modelConfig: opts?.modelConfig || s.modelConfig || null })
      return { run_id }
    },
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    complete(id, text) { const s = sessions.get(id); if (s) { s.running = false; s.messages.push({ role: 'assistant', content: text }) } },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ id: s.id, title: s.title, is_running: s.running })),
  }
}

// In-page helpers: rectangles, overflow and WCAG contrast of an element's text against its painted background.
const PAGE_HELPERS = `(() => {
  window.__k310Errors = []
  const origErr = console.error.bind(console)
  console.error = (...a) => { window.__k310Errors.push(a.map(String).join(' ')); origErr(...a) }
  window.addEventListener('error', e => window.__k310Errors.push('pageerror:' + (e.message || '')))
  window.rectOf = sel => { const el = typeof sel === 'string' ? document.querySelector(sel) : sel; if (!el) return null; const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height } }
  const parse = c => { const m = String(c).match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 } }
  const lum = ({ r, g, b }) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) }
  window.contrastOf = sel => {
    const el = document.querySelector(sel); if (!el) return 0
    const fg = parse(getComputedStyle(el).color)
    let node = el, bg = null
    while (node && node.nodeType === 1) { const c = parse(getComputedStyle(node).backgroundColor); if (c && c.a > 0.9) { bg = c; break } node = node.parentElement }
    bg = bg || parse(getComputedStyle(document.body).backgroundColor) || { r: 255, g: 255, b: 255 }
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x)
    return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100
  }
  window.overflowX = () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  // Centre an element the way a user can scroll: scrollIntoView also shifts overflow:hidden ancestors (the drawer
  // frame), which no finger or wheel can reach, so those are put back to 0 afterwards.
  window.centreEl = el => {
    if (!el) return false
    el.scrollIntoView({ block: 'center' })
    for (let n = el.parentElement; n; n = n.parentElement) {
      const o = getComputedStyle(n).overflowY
      if ((o === 'hidden' || o === 'clip') && n.scrollTop) n.scrollTop = 0
    }
    return true
  }
})()`

renderTest('#310 真渲染：审查详情/时间线路由说明与审查官跨家族开关（桌面浅/深色、手机 390、中英文、键盘保存）', {
  skip: !binary && '未找到 Chromium 或 Chrome',
  timeout: 145_000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k310-render-')
  let web, oldWeb, driftWeb, browser, page, engine
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    // ── real orchestrator data ─────────────────────────────────────────────────────────────────
    const runtime = makeFakeRuntime()
    const repoPath = join(root, 'repo')
    mkdirSync(repoPath, { recursive: true })
    await git(repoPath, ['init', '-b', 'main'])
    await git(repoPath, ['config', 'user.name', 'WishRun Demo'])
    await git(repoPath, ['config', 'user.email', 'demo@example.com'])
    writeFileSync(join(repoPath, 'app.mjs'), 'export const version = 1\n')
    await git(repoPath, ['add', '-A'])
    await git(repoPath, ['commit', '-m', 'chore: initial'])
    engine = createCoreEngine({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'codex-acp', log: quiet,
      quotaExhaustionProbe: async () => ({ exhausted: false, detail: 'stub' }),
    })
    await engine.startupRecovery
    const { db, orchestrator: o } = engine
    db.updateSettings({ onboardingCompleted: true, maxConcurrentBuilds: 4 })
    db.saveAgent({ ...db.getAgent('agent-builder'), harness: 'codex-acp', modelConfigs: [{ id: 'bld-codex', label: '主程 Codex', harness: 'codex-acp', model: 'gpt-6.3-codex' }] })
    db.saveAgent({
      ...db.getAgent('agent-reviewer'), harness: 'codex-acp', autoFallback: true,
      modelConfigs: [
        { id: 'rev-codex', label: '审查 Codex', harness: 'codex-acp', model: 'gpt-6.3-astra' },
        { id: 'rev-claude', label: '审查 Claude', harness: 'claude-acp', model: 'claude-opus-5.5' },
      ],
    })
    const { project } = await engine.dispatchRpc('add-project', {
      name: '演示项目', repoPath, defaultBranch: 'main', ownerAgentId: 'agent-builder', reviewerAgentId: 'agent-reviewer', testCommand: '', autoMergeAfterReview: false,
    })
    const completeLast = async (text, model = '') => {
      const run = runtime.runs.at(-1)
      runtime.complete(run.sessionId, text)
      await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: run.sessionId, runId: run.run_id, model: model || run.modelConfig?.model || '' } })
    }
    // The engine cannot switch models: it keeps claude-sonnet-4-6 although the review route asks for claude-opus-5.5.
    const engineKeepsSonnet = async () => {
      const run = runtime.runs.at(-1)
      await engine.handleRuntimeEvent({ type: 'chat.model.applied', data: { session_id: run.sessionId, run_id: run.run_id, model_state: {
        ok: true, applied: false, unsupported: true, requestedModel: 'claude-opus-5.5', actualModelId: 'claude-sonnet-4-6', reason: '引擎不支持切换模型',
      } } })
    }
    const builtCard = async (title, file) => {
      const todo = (await o.createTodo({ projectId: project.id, title, kind: 'code', spec: '示例数据：仅用于界面演示。' })).todo
      await o.startBuild({ todoId: todo.id })
      writeFileSync(join(db.getTodo(todo.id).worktreePath, file), 'export const demo = true\n')
      await completeLast('示例构建已完成。')
      return todo
    }
    const settled = await builtCard('示例：登录接口限流', 'rate-limit.mjs')
    await o.runIndependentReview({ todoId: settled.id, caller: 'chief' })
    assert.equal(runtime.runs.at(-1).configId, 'rev-claude')
    await completeLast('示例审查：限流窗口与重置逻辑正确，测试覆盖边界。\nVERDICT: APPROVED')

    db.saveAgent({ id: 'agent-reviewer', crossFamilyReview: false })
    const preferred = await builtCard('示例：报表缓存失效', 'report-cache.mjs')
    await o.runIndependentReview({ todoId: preferred.id, caller: 'chief' })
    assert.equal(runtime.runs.at(-1).configId, 'rev-codex', '开关关闭：同家族按首选')
    await completeLast('示例审查：缓存键缺少租户维度，请补充。\nVERDICT: CHANGES_REQUESTED')
    db.saveAgent({ id: 'agent-reviewer', crossFamilyReview: true })

    const running = await builtCard('示例：订单导出分页', 'export-page.mjs')
    await o.runIndependentReview({ todoId: running.id, caller: 'chief' })
    assert.equal(db.getTodo(running.id).phase, 'reviewing')

    const driftSettled = await builtCard('示例：通知模板渲染', 'notify-template.mjs')
    await o.runIndependentReview({ todoId: driftSettled.id, caller: 'chief' })
    assert.equal(runtime.runs.at(-1).configId, 'rev-claude', '选模不变：仍跨家族选 Opus 线路')
    await engineKeepsSonnet()
    await completeLast('示例审查：模板变量转义完整，空值回退正确。\nVERDICT: APPROVED', 'claude-sonnet-4-6')
    assert.equal(db.getTodo(driftSettled.id).review?.reviewerModel, 'claude-sonnet-4-6')
    const driftRunning = await builtCard('示例：搜索结果高亮', 'search-highlight.mjs')
    await o.runIndependentReview({ todoId: driftRunning.id, caller: 'chief' })
    await engineKeepsSonnet()
    assert.equal(db.getTodo(driftRunning.id).phase, 'reviewing')
    assert.equal(db.getTodo(driftRunning.id).reviewModelState?.actualModelId, 'claude-sonnet-4-6')

    web = createStandaloneServer({ core: engine, runtime, log: quiet })
    const base = `http://127.0.0.1:${(await web.listen(0)).port}`
    if (evidenceDir && baselineDist) {
      assert.ok(existsSync(join(baselineDist, 'app.js')), 'IC_K310_BASELINE_DIST must hold a built web/dist')
      oldWeb = createStandaloneServer({ core: engine, runtime, log: quiet, webDistDir: baselineDist })
    }
    const oldBase = oldWeb ? `http://127.0.0.1:${(await oldWeb.listen(0)).port}` : ''
    if (evidenceDir && driftBaselineDist) {
      assert.ok(existsSync(join(driftBaselineDist, 'app.js')), 'IC_K310_DRIFT_BASELINE_DIST must hold a built web/dist')
      driftWeb = createStandaloneServer({ core: engine, runtime, log: quiet, webDistDir: driftBaselineDist })
    }
    const driftBase = driftWeb ? `http://127.0.0.1:${(await driftWeb.listen(0)).port}` : ''

    // ── browser helpers ────────────────────────────────────────────────────────────────────────
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_HELPERS })
    const wait = (expr, what = expr) => waitFor(() => evaluate(expr), 20_000, what)
    // Finite CSS animations / transitions (drawer slide-in, view fades) have ended; looping ones (running dot) are
    // ignored. Geometry and screenshots are taken only after this, never mid-fade.
    const quiesce = async () => {
      await wait(`document.getAnimations().every(a => a.playState !== 'running' || a.effect?.getComputedTiming?.().iterations === Infinity)`, 'animations settled')
      await settleFrames(evaluate, 2)
    }
    // Evidence: where the new notice / switch sits in each screenshot (CSS px + devicePixelRatio), for the boards.
    const marks = {}
    const shot = async name => {
      if (!evidenceDir) return
      mkdirSync(evidenceDir, { recursive: true })
      await quiesce()
      marks[name] = await evaluate(`({ dpr: devicePixelRatio, rects: [...document.querySelectorAll('[data-testid$=review-routing], [data-testid=timeline-review-actual], [data-testid=agent-cross-family-review]')].map(el => rectOf(el)).filter(r => r && r.w > 0 && r.b > 0 && r.t < innerHeight) })`)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const open = async ({ origin = base, query = '', w = 1440, h = 900, mobile = false, theme = 'light', locale = 'zh' }) => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile })
      await openWithPreferences(page, `${origin}/?theme=${theme}&welcome=0${query}`, { locale }, signal)
      await wait(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}') && innerWidth === ${w}`, 'theme+locale+viewport')
    }
    const openDrawer = async (todoId, opts) => {
      await open({ ...opts, query: `&todo=${todoId}` })
      await wait('Boolean(document.querySelector("[data-testid=drawer-model-box]"))', 'drawer')
      await quiesce()
    }
    const centre = async sel => {
      const found = await evaluate(`centreEl(document.querySelector(${JSON.stringify(sel)}))`)
      await quiesce()
      return found
    }
    const text = sel => evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent || ''`)
    const openTimeline = async locale => {
      const label = (locale === 'en' ? en : zh)['card.timeline']
      await evaluate(`[...document.querySelectorAll('.ic-tab-btn')].find(b => b.textContent.startsWith(${JSON.stringify(label)})).click(); true`)
      await wait('Boolean(document.querySelector(".ic-queue-item"))', 'timeline items')
    }
    const goAgent = async (agentId, { mobile = false } = {}) => {
      if (mobile) {
        await wait('Boolean(document.querySelector(".ic-mobile-menu-btn"))', 'menu btn')
        await evaluate('document.querySelector(".ic-mobile-menu-btn").click(); true')
        await wait('Boolean(document.querySelector(".ic-sidebar.open"))', 'sidebar open')
      }
      await wait('Boolean(document.querySelector(\'.ic-sb-foot [data-brand-icon="agents"]\'))', 'agents nav')
      await evaluate('document.querySelector(\'.ic-sb-foot [data-brand-icon="agents"]\').closest("button").click(); true')
      await wait(`Boolean(document.querySelector('[data-testid="agent-list-item-${agentId}"]'))`, 'agent tile')
      await evaluate(`document.querySelector('[data-testid="agent-list-item-${agentId}"]').click(); true`)
      await wait('Boolean(document.querySelector("[data-testid=toggle-auto-fallback]"))', 'agent detail')
    }
    const report = { browser: (await send('Browser.getVersion')).product, checks: [] }
    const note = (name, facts) => report.checks.push({ name, ...facts })

    const crossZh = '跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 claude-opus-5.5（anthropic，来自备选线路）'
    const preferredZh = `按配置首选审查模型：gpt-6.3-astra · ${zh['reviewRouting.disabledDetail']}`

    // ── 1. settled cross-family review, light desktop ─────────────────────────────────────────
    await openDrawer(settled.id, {})
    await wait('Boolean(document.querySelector("[data-testid=todo-review-routing]"))', 'verdict routing')
    assert.equal((await text('[data-testid=todo-review-routing]')).replace(`${zh['card.reviewRouting']} · `, ''), crossZh)
    assert.equal(await evaluate('document.querySelector("[data-testid=todo-review-routing]").dataset.kind'), 'cross')
    await centre('[data-testid=todo-review-card]')
    const verdictGeo = await evaluate(`({ card: rectOf('[data-testid=todo-review-card]'), note: rectOf('[data-testid=todo-review-routing]'), badge: rectOf('[data-testid=todo-review-badge]'), summary: rectOf(document.querySelector('[data-testid=todo-review-card] .ic-rich-content, [data-testid=todo-review-card] .ic-md') || '[data-testid=todo-review-badge]'), ox: overflowX(), contrast: contrastOf('[data-testid=todo-review-routing] .ic-review-routing-text'), errors: window.__k310Errors })`)
    assert.ok(verdictGeo.note.t >= verdictGeo.summary.b - 0.5 && verdictGeo.note.b <= verdictGeo.card.b + 0.5, '路由说明在结论正文之后、卡片之内，不遮挡结论')
    assert.ok(verdictGeo.note.t >= verdictGeo.badge.b, '不压在结论徽标上')
    assert.ok(verdictGeo.ox <= 0, 'no horizontal overflow')
    assert.ok(verdictGeo.contrast >= 4.5, `light contrast ${verdictGeo.contrast}`)
    assert.deepEqual(verdictGeo.errors, [])
    note('verdict-light-desktop', verdictGeo)
    await shot('after-review-light-desktop')

    // Timeline of the same card: the review start line carries the notice once.
    await openTimeline('zh')
    await wait('Boolean(document.querySelector("[data-testid=timeline-review-routing]"))', 'timeline routing')
    assert.equal(await evaluate('document.querySelectorAll("[data-testid=timeline-review-routing]").length'), 1)
    assert.ok((await text('[data-testid=timeline-review-routing]')).endsWith(crossZh))
    await centre('[data-testid=timeline-review-routing]')
    await shot('after-timeline-light-desktop')

    // ── 2. running review: model box ───────────────────────────────────────────────────────────
    await openDrawer(running.id, {})
    await wait('Boolean(document.querySelector("[data-testid=drawer-review-routing]"))', 'model box routing')
    assert.ok((await text('[data-testid=drawer-review-routing]')).endsWith(crossZh))
    assert.equal(await evaluate('document.querySelector("[data-testid=drawer-model-box]").dataset.modelRole'), 'review')
    const boxGeo = await evaluate(`({ box: rectOf('[data-testid=drawer-model-box]'), note: rectOf('[data-testid=drawer-review-routing]'), model: rectOf('[data-testid=drawer-active-model]') })`)
    assert.ok(boxGeo.note.t >= boxGeo.model.b && boxGeo.note.b <= boxGeo.box.b + 0.5 && boxGeo.note.r <= boxGeo.box.r + 0.5, '在审查模型框内、模型名下方')
    note('reviewing-light-desktop', boxGeo)
    await centre('[data-testid=drawer-model-box]')
    await shot('after-reviewing-light-desktop')

    // ── 3. switch-off review, dark desktop ────────────────────────────────────────────────────
    await openDrawer(preferred.id, { theme: 'dark' })
    await wait('Boolean(document.querySelector("[data-testid=todo-review-routing]"))', 'verdict routing dark')
    assert.equal((await text('[data-testid=todo-review-routing]')).replace(`${zh['card.reviewRouting']} · `, ''), preferredZh)
    assert.equal(await evaluate('document.querySelector("[data-testid=todo-review-routing]").dataset.kind'), 'disabled')
    assert.match(await evaluate('document.querySelector("[data-testid=todo-review-routing]").title'), /（跨家族审查已关闭）$/)
    await centre('[data-testid=todo-review-card]')
    const darkGeo = await evaluate(`({ ox: overflowX(), contrast: contrastOf('[data-testid=todo-review-routing] .ic-review-routing-text'), detail: contrastOf('[data-testid=todo-review-routing] .ic-review-routing-detail') })`)
    assert.ok(darkGeo.ox <= 0)
    assert.ok(darkGeo.contrast >= 4.5 && darkGeo.detail >= 4.5, `dark contrast ${JSON.stringify(darkGeo)}`)
    note('verdict-dark-desktop', darkGeo)
    await shot('after-review-dark-desktop')

    // ── 4. phone 390: settled review (zh light) and running review (en dark) ──────────────────
    await openDrawer(settled.id, { w: 390, h: 844, mobile: true })
    await wait('Boolean(document.querySelector("[data-testid=todo-review-routing]"))', 'phone routing')
    await centre('[data-testid=todo-review-card]')
    const phoneGeo = await evaluate(`({ note: rectOf('[data-testid=todo-review-routing]'), ox: overflowX(), vw: innerWidth, vh: innerHeight, lines: Math.round(document.querySelector('[data-testid=todo-review-routing]').getBoundingClientRect().height / parseFloat(getComputedStyle(document.querySelector('[data-testid=todo-review-routing]')).lineHeight)) })`)
    assert.ok(phoneGeo.note.l >= 0 && phoneGeo.note.r <= phoneGeo.vw && phoneGeo.note.t >= 0 && phoneGeo.note.b <= phoneGeo.vh, '手机上与结论卡同屏完整可见')
    assert.ok(phoneGeo.ox <= 0, 'phone no horizontal overflow')
    assert.ok(phoneGeo.lines <= 4, `phone wraps within a few lines (${phoneGeo.lines})`)
    note('verdict-phone', phoneGeo)
    await shot('after-review-phone')

    await openDrawer(running.id, { w: 390, h: 844, mobile: true, theme: 'dark', locale: 'en' })
    await wait('Boolean(document.querySelector("[data-testid=drawer-review-routing]"))', 'phone en routing')
    assert.ok((await text('[data-testid=drawer-review-routing]')).endsWith('Cross-family review: build model gpt-6.3-codex (openai) → review claude-opus-5.5 (anthropic, from a fallback route)'))
    await centre('[data-testid=drawer-model-box]')
    assert.ok(await evaluate('overflowX() <= 0'))
    await shot('after-reviewing-en-dark-phone')

    // ── 4b. drift: Opus configured, Sonnet reported ───────────────────────────────────────────
    const sr = `${zh['card.reviewRouting']} · `
    const crossSonnetZh = '跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 claude-sonnet-4-6（anthropic，来自备选线路）'
    const plannedOpusZh = '原计划 claude-opus-5.5（anthropic），以引擎实际回报为准'
    const inView = sel => evaluate(`(() => { const r = rectOf(${JSON.stringify(sel)}); return Boolean(r) && r.t >= 0 && r.b <= innerHeight && r.l >= 0 && r.r <= innerWidth })()`)

    await openDrawer(driftSettled.id, {})
    await wait('Boolean(document.querySelector("[data-testid=todo-review-routing]"))', 'drift verdict routing')
    assert.equal((await text('[data-testid=todo-review-routing]')).replace(sr, ''), `${crossSonnetZh} · ${plannedOpusZh}`, '结论区以实际回报的 Sonnet 为准，原计划 Opus 作说明')
    assert.match(await text('[data-testid=todo-review-card]'), /claude-sonnet-4-6/)
    await centre('[data-testid=todo-review-card]')
    const driftGeo = await evaluate(`({ card: rectOf('[data-testid=todo-review-card]'), note: rectOf('[data-testid=todo-review-routing]'), badge: rectOf('[data-testid=todo-review-badge]'), ox: overflowX(), contrast: contrastOf('[data-testid=todo-review-routing] .ic-review-routing-text'), detail: contrastOf('[data-testid=todo-review-routing] .ic-review-routing-detail'), errors: window.__k310Errors })`)
    assert.ok(driftGeo.note.t >= driftGeo.badge.b && driftGeo.note.b <= driftGeo.card.b + 0.5, '不遮挡结论')
    assert.ok(driftGeo.ox <= 0 && driftGeo.contrast >= 4.5 && driftGeo.detail >= 4.5, JSON.stringify(driftGeo))
    assert.deepEqual(driftGeo.errors, [])
    note('drift-verdict-light-desktop', driftGeo)
    await shot('after-drift-review-light-desktop')

    // Timeline: the plan at review start, the actual result on the review session's model line, each once.
    await openTimeline('zh')
    await wait('Boolean(document.querySelector("[data-testid=timeline-review-actual]"))', 'timeline actual')
    assert.equal(await evaluate('document.querySelectorAll("[data-testid=timeline-review-routing]").length'), 1)
    assert.equal(await evaluate('document.querySelectorAll("[data-testid=timeline-review-actual]").length'), 1)
    assert.equal((await text('[data-testid=timeline-review-routing]')).replace(sr, ''), '计划选模 · 跨家族审查：构建模型 gpt-6.3-codex（openai）→ 审查 claude-opus-5.5（anthropic，来自备选线路）')
    assert.equal((await text('[data-testid=timeline-review-actual]')).replace(sr, ''), `实际生效 · 审查 claude-sonnet-4-6（anthropic） · ${plannedOpusZh}`)
    assert.match(await evaluate('document.querySelector("[data-testid=timeline-review-actual]").closest(".ic-queue-item").textContent'), /^审查会话 — 模型切换未生效/)
    await centre('[data-testid=timeline-review-actual]')
    assert.ok(await inView('[data-testid=timeline-review-routing]') && await inView('[data-testid=timeline-review-actual]'), '计划与实际同屏可见')
    assert.ok(await evaluate('overflowX() <= 0'))
    note('drift-timeline-light-desktop', await evaluate(`({ plan: rectOf('[data-testid=timeline-review-routing]'), actual: rectOf('[data-testid=timeline-review-actual]'), stage: contrastOf('[data-testid=timeline-review-actual] .ic-review-routing-stage') })`))
    await shot('after-drift-timeline-light-desktop')

    await openDrawer(driftRunning.id, { theme: 'dark' })
    await wait('Boolean(document.querySelector("[data-testid=drawer-review-routing]"))', 'drift model box')
    assert.match(await text('[data-testid=drawer-active-model]'), /claude-sonnet-4-6/, '当前模型显示 Sonnet')
    assert.equal((await text('[data-testid=drawer-review-routing]')).replace(sr, ''), `${crossSonnetZh} · ${plannedOpusZh}`, '审查模型框与当前模型一致')
    await centre('[data-testid=drawer-model-box]')
    const driftBox = await evaluate(`({ box: rectOf('[data-testid=drawer-model-box]'), note: rectOf('[data-testid=drawer-review-routing]'), ox: overflowX(), contrast: contrastOf('[data-testid=drawer-review-routing] .ic-review-routing-text'), detail: contrastOf('[data-testid=drawer-review-routing] .ic-review-routing-detail') })`)
    assert.ok(driftBox.note.b <= driftBox.box.b + 0.5 && driftBox.note.r <= driftBox.box.r + 0.5 && driftBox.ox <= 0, JSON.stringify(driftBox))
    assert.ok(driftBox.contrast >= 4.5 && driftBox.detail >= 4.5, `dark contrast ${JSON.stringify(driftBox)}`)
    note('drift-reviewing-dark-desktop', driftBox)
    await shot('after-drift-reviewing-dark-desktop')

    await openDrawer(driftSettled.id, { theme: 'dark', locale: 'en' })
    await openTimeline('en')
    await wait('Boolean(document.querySelector("[data-testid=timeline-review-actual]"))', 'timeline actual en')
    const srEn = `${en['card.reviewRouting']} · `
    assert.equal((await text('[data-testid=timeline-review-routing]')).replace(srEn, ''), 'Planned · Cross-family review: build model gpt-6.3-codex (openai) → review claude-opus-5.5 (anthropic, from a fallback route)')
    assert.equal((await text('[data-testid=timeline-review-actual]')).replace(srEn, ''), 'In effect · Reviewing with claude-sonnet-4-6 (anthropic) · planned claude-opus-5.5 (anthropic); showing the model the engine reported')
    await centre('[data-testid=timeline-review-actual]')
    const enStage = await evaluate('contrastOf("[data-testid=timeline-review-actual] .ic-review-routing-stage")')
    assert.ok(enStage >= 4.5, `dark stage contrast ${enStage}`)
    await shot('after-drift-timeline-en-dark-desktop')

    await openDrawer(driftSettled.id, { w: 390, h: 844, mobile: true })
    await wait('Boolean(document.querySelector("[data-testid=todo-review-routing]"))', 'drift phone')
    await centre('[data-testid=todo-review-card]')
    const driftPhone = await evaluate(`({ note: rectOf('[data-testid=todo-review-routing]'), ox: overflowX(), vw: innerWidth, vh: innerHeight, lines: Math.round(document.querySelector('[data-testid=todo-review-routing]').getBoundingClientRect().height / parseFloat(getComputedStyle(document.querySelector('[data-testid=todo-review-routing]')).lineHeight)) })`)
    assert.ok(driftPhone.note.l >= 0 && driftPhone.note.r <= driftPhone.vw && driftPhone.note.t >= 0 && driftPhone.note.b <= driftPhone.vh, '手机上完整可见')
    assert.ok(driftPhone.ox <= 0 && driftPhone.lines <= 6, `phone lines ${driftPhone.lines}`)
    note('drift-verdict-phone', driftPhone)
    await shot('after-drift-review-phone')

    await openDrawer(driftRunning.id, { w: 390, h: 844, mobile: true, theme: 'dark', locale: 'en' })
    await wait('Boolean(document.querySelector("[data-testid=drawer-review-routing]"))', 'drift phone en')
    assert.equal((await text('[data-testid=drawer-review-routing]')).replace(srEn, ''), 'Cross-family review: build model gpt-6.3-codex (openai) → review claude-sonnet-4-6 (anthropic, from a fallback route) · planned claude-opus-5.5 (anthropic); showing the model the engine reported')
    await centre('[data-testid=drawer-model-box]')
    assert.ok(await evaluate('overflowX() <= 0'))
    await shot('after-drift-reviewing-en-dark-phone')

    // ── 5. Agents: reviewer switch + explanation, builders without it ─────────────────────────
    await open({})
    await goAgent('agent-builder')
    assert.equal(await evaluate('Boolean(document.querySelector("[data-testid=toggle-cross-family-review]"))'), false, '非审查官不显示开关')
    await open({})
    await goAgent('agent-reviewer')
    await wait('Boolean(document.querySelector("[data-testid=toggle-cross-family-review]"))', 'switch')
    const sw = await evaluate(`(() => {
      const input = document.querySelector('[data-testid=toggle-cross-family-review]')
      const hint = document.querySelector('[data-testid=cross-family-review-hint]')
      return { checked: input.checked, label: input.closest('label').textContent, describedBy: input.getAttribute('aria-describedby'), hintId: hint.id, hint: hint.textContent, contrast: contrastOf('[data-testid=cross-family-review-hint]') }
    })()`)
    assert.equal(sw.checked, true, '默认开启')
    assert.equal(sw.label, zh['agents.crossFamilyReview'] + zh['agents.crossFamilyReviewDefault'])
    assert.equal(sw.describedBy, sw.hintId)
    assert.equal(sw.hint, zh['agents.crossFamilyReviewHint'])
    assert.ok(sw.contrast >= 4.5, `hint contrast ${sw.contrast}`)
    await centre('[data-testid=agent-cross-family-review]')
    note('agents-light-desktop', sw)
    await shot('after-agents-light-desktop')

    // Keyboard: focus + Space toggles off, the draft turns dirty, save persists, reload shows the stored state.
    await evaluate('document.querySelector("[data-testid=toggle-cross-family-review]").focus(); true')
    assert.equal(await evaluate('document.activeElement?.dataset?.testid'), 'toggle-cross-family-review')
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
    await wait('document.querySelector("[data-testid=toggle-cross-family-review]").checked === false', 'toggled off by keyboard')
    await wait(`[...document.querySelectorAll('.ic-badge.warn')].some(b => b.textContent === ${JSON.stringify(zh['agents.unsaved'])})`, 'dirty badge')
    assert.equal(await evaluate('getComputedStyle(document.querySelector("[data-testid=toggle-cross-family-review]")).boxShadow !== "none"'), true, 'focus ring visible')
    await evaluate('document.querySelector("[data-testid=btn-save-agent]").click(); true')
    await waitFor(() => db.getAgent('agent-reviewer').crossFamilyReview === false, 10_000, 'saved off')
    await open({})
    await goAgent('agent-reviewer')
    await wait('document.querySelector("[data-testid=toggle-cross-family-review]")?.checked === false', 'reload shows off')
    await evaluate('document.querySelector("[data-testid=toggle-cross-family-review]").click(); true')
    await evaluate('document.querySelector("[data-testid=btn-save-agent]").click(); true')
    await waitFor(() => db.getAgent('agent-reviewer').crossFamilyReview === true, 10_000, 'saved on')
    note('agents-keyboard-save', { off: true, on: true })

    await open({ theme: 'dark' })
    await goAgent('agent-reviewer')
    await centre('[data-testid=agent-cross-family-review]')
    const darkHint = await evaluate('contrastOf("[data-testid=cross-family-review-hint]")')
    assert.ok(darkHint >= 4.5, `dark hint contrast ${darkHint}`)
    await shot('after-agents-dark-desktop')

    await open({ w: 390, h: 844, mobile: true })
    await goAgent('agent-reviewer', { mobile: true })
    await centre('[data-testid=agent-cross-family-review]')
    const phoneAgents = await evaluate(`({ box: rectOf('[data-testid=agent-cross-family-review]'), ox: overflowX(), vw: innerWidth })`)
    assert.ok(phoneAgents.box.l >= 0 && phoneAgents.box.r <= phoneAgents.vw && phoneAgents.ox <= 0, 'phone agents fits')
    note('agents-phone', phoneAgents)
    await shot('after-agents-phone')

    await open({ theme: 'dark', locale: 'en' })
    await goAgent('agent-reviewer')
    assert.equal(await text('[data-testid=cross-family-review-hint]'), en['agents.crossFamilyReviewHint'])
    await centre('[data-testid=agent-cross-family-review]')
    await shot('after-agents-en-dark-desktop')

    // ── 6. base commit UI, same data (evidence only) ──────────────────────────────────────────
    if (oldBase) {
      const before = async (name, todoId, opts, sel) => {
        if (todoId) {
          await open({ ...opts, origin: oldBase, query: `&todo=${todoId}` })
          await wait('Boolean(document.querySelector("[data-testid=drawer-model-box]"))', `old drawer ${name}`)
        } else {
          await open({ ...opts, origin: oldBase })
          await goAgent('agent-reviewer', { mobile: Boolean(opts.mobile) })
        }
        if (name === 'timeline-light-desktop') await openTimeline('zh')
        if (sel === 'timeline') await evaluate(`centreEl([...document.querySelectorAll('.ic-queue-item')].find(i => i.textContent.includes('启动独立审查')))`)
        else await centre(sel)
        assert.equal(await evaluate('Boolean(document.querySelector("[data-testid$=review-routing], [data-testid=toggle-cross-family-review]"))'), false, 'base commit has neither notice nor switch')
        await shot(`before-${name}`)
      }
      await before('review-light-desktop', settled.id, {}, '[data-testid=todo-review-card]')
      await before('timeline-light-desktop', settled.id, {}, 'timeline')
      await before('reviewing-light-desktop', running.id, {}, '[data-testid=drawer-model-box]')
      await before('review-dark-desktop', preferred.id, { theme: 'dark' }, '[data-testid=todo-review-card]')
      await before('review-phone', settled.id, { w: 390, h: 844, mobile: true }, '[data-testid=todo-review-card]')
      await before('reviewing-en-dark-phone', running.id, { w: 390, h: 844, mobile: true, theme: 'dark', locale: 'en' }, '[data-testid=drawer-model-box]')
      await before('agents-light-desktop', '', {}, '[data-testid=toggle-auto-fallback]')
      await before('agents-dark-desktop', '', { theme: 'dark' }, '[data-testid=toggle-auto-fallback]')
      await before('agents-phone', '', { w: 390, h: 844, mobile: true }, '[data-testid=toggle-auto-fallback]')
      await before('agents-en-dark-desktop', '', { theme: 'dark', locale: 'en' }, '[data-testid=toggle-auto-fallback]')
    }
    // ── 7. first #310 revision UI, drift scenes (evidence only) ───────────────────────────────
    if (driftBase) {
      const beforeDrift = async (name, todoId, opts, sel, timelineLocale = '') => {
        await open({ ...opts, origin: driftBase, query: `&todo=${todoId}` })
        await wait('Boolean(document.querySelector("[data-testid=drawer-model-box]"))', `drift-base drawer ${name}`)
        await quiesce()
        if (timelineLocale) {
          await openTimeline(timelineLocale)
          await evaluate(`centreEl([...document.querySelectorAll('.ic-queue-item')].find(i => i.textContent.startsWith('审查会话 — ')))`)
          await quiesce()
        } else {
          await centre(sel)
        }
        await shot(`before-drift-${name}`)
      }
      await beforeDrift('review-light-desktop', driftSettled.id, {}, '[data-testid=todo-review-card]')
      await beforeDrift('timeline-light-desktop', driftSettled.id, {}, '', 'zh')
      await beforeDrift('reviewing-dark-desktop', driftRunning.id, { theme: 'dark' }, '[data-testid=drawer-model-box]')
      await beforeDrift('timeline-en-dark-desktop', driftSettled.id, { theme: 'dark', locale: 'en' }, '', 'en')
      await beforeDrift('review-phone', driftSettled.id, { w: 390, h: 844, mobile: true }, '[data-testid=todo-review-card]')
      await beforeDrift('reviewing-en-dark-phone', driftRunning.id, { w: 390, h: 844, mobile: true, theme: 'dark', locale: 'en' }, '[data-testid=drawer-model-box]')
    }
    if (evidenceDir) writeFileSync(join(evidenceDir, 'report.json'), JSON.stringify({ ...report, marks }, null, 2) + '\n')
  } finally {
    unwatch()
    try { page?.close() } catch {}
    await stop(browser?.proc)
    try { await oldWeb?.close?.() } catch {}
    try { await driftWeb?.close?.() } catch {}
    try { await web?.close?.() } catch {}
    try { await engine?.dispose?.() } catch {}
    try { removeTempRoot(root) } catch {}
  }
})
