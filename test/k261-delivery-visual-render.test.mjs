// @tier render @area cards
// IC_K261_EVIDENCE=1 node --test test/k261-delivery-visual-render.test.mjs
// #261 Real-render verification: real kernel (SQLite + Git worktree + HTTP/RPC + SSE) + headless Chromium.
// Verifies:
//   - Worker only writes worktree `evidence/k<N>-ui/` before/after PNGs + flowchart PNG (zero manual card/doc registration)
//   - Delivery card opens in Wish Desk with Before/After compare FIRST on screen (above collapsible body)
//   - Every auto-mounted `/api/repo-asset?...&todoId=...` image loads with naturalWidth > 0 & naturalHeight > 0
//   - Side-by-side / Curtain Slider / Toggle mode switching + role badges + collapsible body toggle
//   - ZH & EN + Light & Dark + Desktop 1440×900 & Mobile 390×844, zero overflow, zero page errors, zero iframes
//   - Captures real before/after comparison screenshots + rendered architecture flowchart PNG into evidence/k261-ui/ when IC_K261_EVIDENCE=1
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createCoreEngine, gitExec } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { settleFrames, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K261_EVIDENCE === '1' && evidenceOut('k261-ui')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function makeSyntheticPng(width, height, variant = 'before') {
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const tag = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
    return Buffer.concat([len, tag, data, crc])
  }
  const stride = 1 + width * 4
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride
    raw[rowOff] = 0
    for (let x = 0; x < width; x += 1) {
      let r = 242, g = 244, b = 247
      if (variant === 'before') {
        if (y < 34) { r = 216; g = 221; b = 230 }
        else if (x > 26 && x < width - 26 && y > 54 && y < 188) {
          r = 250; g = 251; b = 253
          if (x > 46 && x < width - 70 && (y % 26 >= 8 && y % 26 <= 16)) { r = 135; g = 143; b = 158 }
        }
      } else if (variant === 'after') {
        r = 234; g = 246; b = 241
        if (y < 34) { r = 20; g = 118; b = 98 }
        else if (x > 24 && x < (width / 2) - 8 && y > 50 && y < height - 28) {
          r = 249; g = 250; b = 252
          if (y < 76) { r = 222; g = 228; b = 236 }
        } else if (x > (width / 2) + 8 && x < width - 24 && y > 50 && y < height - 28) {
          r = 252; g = 255; b = 253
          if (y < 76) { r = 204; g = 239; b = 226 }
          else if (x > (width / 2) + 28 && x < width - 48 && y > 96 && y < 148) { r = 22; g = 128; b = 104 }
        }
      } else {
        // Flowchart diagram style
        r = 246; g = 247; b = 252
        const box1 = x > 24 && x < 124 && y > 82 && y < 158
        const box2 = x > 158 && x < 262 && y > 82 && y < 158
        const box3 = x > 296 && x < 396 && y > 82 && y < 158
        const arrow = y >= 117 && y <= 123 && ((x >= 124 && x <= 158) || (x >= 262 && x <= 296))
        if (box1) { r = 226; g = 234; b = 249 }
        else if (box2) { r = 210; g = 240; b = 231 }
        else if (box3) { r = 244; g = 228; b = 208 }
        else if (arrow) { r = 52; g = 88; b = 152 }
      }
      const p = rowOff + 1 + x * 4
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b; raw[p + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function initTempRepo(baseDir) {
  const repoDir = join(baseDir, 'repo')
  mkdirSync(join(repoDir, 'frontend', 'src', 'components'), { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@example.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test CI'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'frontend', 'src', 'components', 'WishBanner.jsx'), 'export default function WishBanner() { return "v1" }\n')
  writeFileSync(join(repoDir, 'check.mjs'), 'process.exit(0)\n')
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'init repo'], { cwd: repoDir })
  return repoDir
}

renderTest('#261 真渲染：工作树自动挂载 before/after 对比图与流程图、首屏可见、切换/卷帘、正文折叠与中英明暗验证', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k261-render-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  let now = Date.UTC(2026, 11, 20, 4, 0, 0)
  let web, browser, page, engine, runtime
  const unwatch = killOnAbort(signal, () => browser?.proc)
  const listeners = new Set()
  const sessions = new Map()
  let visualWorktree = ''

  try {
    const repoDir = await initTempRepo(root)
    const adapter = {
      onUpdate(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      async createSession({ sessionId, cwd }) {
        sessions.set(sessionId, { sessionId, cwd })
        return { sessionId }
      },
      async prompt(sessionId) {
        const stored = sessions.get(sessionId) || {}
        const rtSession = runtime?.getSession?.(sessionId) || null
        const meta = { cwd: stored.cwd || rtSession?.cwd || '', title: rtSession?.title || '' }
        let reply = 'ok'
        if (meta.title?.startsWith('Build #')) {
          const numMatch = /Build #(\d+)/.exec(meta.title)
          const num = Number(numMatch?.[1] || 1)
          writeFileSync(join(meta.cwd, 'frontend', 'src', 'components', 'WishBanner.jsx'), `export default function WishBanner() { return "v2-${num}" }\n`)
          if (meta.title.includes('视觉对比')) {
            visualWorktree = meta.cwd
            const evDir = join(meta.cwd, 'evidence', `k${num}-ui`)
            mkdirSync(evDir, { recursive: true })
            writeFileSync(join(evDir, '01-before-desktop.png'), makeSyntheticPng(420, 240, 'before'))
            writeFileSync(join(evDir, '02-after-desktop.png'), makeSyntheticPng(420, 240, 'after'))
            writeFileSync(join(evDir, '03-flow-architecture.png'), makeSyntheticPng(420, 240, 'flow'))
            writeFileSync(join(evDir, 'report.json'), JSON.stringify({
              pairs: [{ before: '01-before-desktop.png', after: '02-after-desktop.png', label: '许愿台卡片首屏改版对比' }],
              shots: [{ fileName: '03-flow-architecture.png', label: '交付证据自动挂载流程图' }],
            }))
            reply = '已完成视觉对比升级并落盘渲染截图与流程图。'
          } else {
            reply = '已完成组件基础改动（未附渲染对比图）。'
          }
        } else if (meta.title?.startsWith('Review #')) {
          reply = '独立审查通过。\nVERDICT: APPROVED'
        }
        for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: reply })
        return { finishReason: 'stop' }
      },
      async cancel() { return { ok: true } },
      async close() {},
    }

    runtime = createSessionRuntime({
      dataDir,
      adapter,
      log: quiet,
      emitPluginEvent: (type, data) => { void engine?.handleRuntimeEvent({ type, data }) },
    })
    engine = createCoreEngine({
      dataDir,
      workspaceDir: root,
      runtime,
      log: quiet,
      clock: () => { now += 1500; return now },
    })
    engine.db.updateSettings({ onboardingCompleted: true })
    web = createStandaloneServer({ core: engine, runtime, log: quiet })
    const { port } = await web.listen(0)
    const baseUrl = `http://127.0.0.1:${port}`

    const { project } = await engine.dispatchRpc('add-project', {
      name: 'wishrun-demo',
      displayName: 'WishRun Demo',
      repoPath: repoDir,
      defaultBranch: 'main',
      testCommand: 'node check.mjs',
      autoMergeAfterReview: true,
      requireUiConfirm: true,
      ownerAgentId: 'agent-builder',
      reviewerAgentId: 'agent-reviewer',
    })
    const { topic } = await engine.dispatchRpc('create-topic', { title: '许愿台视觉化验收', projectId: project.id })

    // Card 1 (Baseline text-only delivery card for before-vs-after visual evidence)
    const { todo: textOnlyTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      topicId: topic.id,
      title: '旧版纯文字待拍板卡对照',
      kind: 'code',
    })
    await engine.orchestrator.startBuild({ todoId: textOnlyTodo.id })
    await waitUntil(() => engine.db.getTodo(textOnlyTodo.id)?.phase === 'review', { label: 'text-only build enters review' })
    const textOnlyCard = engine.db.findActiveCard({ todoId: textOnlyTodo.id, kind: 'delivery' })
    assert.ok(textOnlyCard)

    // Card 2 (Auto-mounted worktree visual comparison + flowchart card, zero manual registration!)
    const { todo: visualTodo } = await engine.orchestrator.createTodo({
      projectId: project.id,
      topicId: topic.id,
      title: '许愿台交付卡自动挂载视觉对比',
      kind: 'code',
    })
    await engine.orchestrator.startBuild({ todoId: visualTodo.id })
    await waitUntil(() => engine.db.getTodo(visualTodo.id)?.phase === 'review', { label: 'visual build enters review' })
    const visualCard = engine.db.findActiveCard({ todoId: visualTodo.id, kind: 'delivery' })
    assert.ok(visualCard, 'auto delivery card synthesized')
    assert.equal(visualCard.evidence.filter(e => e.kind === 'before_after').length, 1)
    assert.equal(visualCard.evidence.filter(e => e.kind === 'repo_image').length, 1)

    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    await page.send('Page.enable')
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        if (!localStorage.getItem('infinite-code:locale')) localStorage.setItem('infinite-code:locale', 'zh');
        localStorage.setItem('infinite-code:palette', 'moon');
        window.pageErrors = [];
        addEventListener('error', e => window.pageErrors.push(String(e.message || e)));
        addEventListener('unhandledrejection', e => window.pageErrors.push(String(e.reason?.message || e.reason || 'rejection')));
      `,
    })
    const { send, evaluate } = page
    const wait = (expr, ms = 15000) => waitFor(() => evaluate(expr), ms, expr)

    const setViewport = async (width, height, mobile = false) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile })
      await settleFrames(evaluate, 2)
    }

    const loadCard = async ({ theme = 'light', lang = 'zh', cardId }) => {
      await evaluate(`(() => {
        try {
          localStorage.setItem('infinite-code:locale', ${JSON.stringify(lang)});
          localStorage.setItem('infinite-code:theme', ${JSON.stringify(theme)});
        } catch {}
        return true;
      })()`).catch(() => {})
      const qs = new URLSearchParams({ theme, welcome: '0', card: cardId })
      await send('Page.navigate', { url: `${baseUrl}/?${qs.toString()}` })
      await wait(`location.protocol.startsWith('http') && document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${JSON.stringify(cardId)} && document.documentElement.dataset.theme === ${JSON.stringify(theme)} && document.documentElement.lang.startsWith(${JSON.stringify(lang)})`)
      await waitCssSettled(evaluate, '[data-testid="deck-active-card"]')
      await settleFrames(evaluate, 3)
    }

    const report = { scenarios: [], shots: [] }
    const capture = async (fileName, label) => {
      await waitCssSettled(evaluate, '[data-testid="deck-active-card"]')
      await settleFrames(evaluate, 3)
      const metrics = await evaluate(`(() => {
        const card = document.querySelector('[data-testid="deck-active-card"]');
        const ev = document.querySelector('[data-testid="deck-evidence-section"]');
        const body = document.querySelector('[data-testid="deck-card-body"]');
        const imgs = Array.from(document.querySelectorAll('[data-testid="deck-evidence-section"] img')).map(img => ({
          src: img.getAttribute('src') || '',
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
        }));
        return {
          theme: document.documentElement.dataset.theme || '',
          lang: document.documentElement.lang || '',
          width: window.innerWidth,
          height: window.innerHeight,
          docOverflow: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
          iframes: document.querySelectorAll('iframe').length,
          errors: [...(window.pageErrors || [])],
          evidenceTop: ev ? Math.round(ev.getBoundingClientRect().top) : null,
          bodyTop: body ? Math.round(body.getBoundingClientRect().top) : null,
          bodyCollapsed: body ? body.dataset.collapsed : null,
          imgs,
        };
      })()`)
      assert.equal(metrics.errors.length, 0, `${fileName}: page errors ${JSON.stringify(metrics.errors)}`)
      assert.ok(metrics.docOverflow <= 1, `${fileName}: horizontal overflow ${metrics.docOverflow}`)
      assert.equal(metrics.iframes, 0, `${fileName}: zero iframes`)
      report.scenarios.push({ fileName, label, ...metrics })
      if (evidence) {
        mkdirSync(evidence, { recursive: true })
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(evidence, fileName), Buffer.from(data, 'base64'))
        report.shots.push(fileName)
      }
      return metrics
    }

    // 1. Desktop 1440 zh/light: Before (text-only) vs After (auto-mounted visual-first Before/After + flowchart)
    await setViewport(1440, 900, false)
    await loadCard({ theme: 'light', lang: 'zh', cardId: textOnlyCard.id })
    await capture('01-before-wishdesk-zh-light.png', 'Before (zh/light): text-only delivery card without visual evidence')

    await loadCard({ theme: 'light', lang: 'zh', cardId: visualCard.id })
    await wait(`Array.from(document.querySelectorAll('[data-testid="deck-evidence-section"] img')).length >= 3 && Array.from(document.querySelectorAll('[data-testid="deck-evidence-section"] img')).every(i => i.complete && i.naturalWidth > 0)`)
    const zhLight = await capture('01-after-wishdesk-zh-light.png', 'After (zh/light): auto-mounted Before/After compare + flowchart above collapsible body')
    assert.ok(zhLight.evidenceTop !== null && zhLight.bodyTop !== null && zhLight.evidenceTop < zhLight.bodyTop, 'visual evidence renders above card body')
    assert.ok(zhLight.evidenceTop >= 0 && zhLight.evidenceTop < zhLight.height, 'visual comparison visible on first screen')
    assert.equal(zhLight.bodyCollapsed, 'true', 'long card body defaults to collapsed when visual evidence is mounted')
    assert.equal(zhLight.imgs.length, 3, '2 paired shots + 1 flowchart diagram rendered')
    assert.ok(zhLight.imgs.every(i => i.src.includes(`/api/repo-asset?`) && i.src.includes(`todoId=${encodeURIComponent(visualTodo.id)}`) && i.naturalWidth > 0 && i.naturalHeight > 0))

    // Verify Before/After role badges & interactive mode switches (SBS -> Slider -> Toggle) + body expand toggle
    const badgesText = await evaluate(`(() => ({
      before: document.querySelector('[data-testid="compare-before-badge-ba-0"]')?.textContent || '',
      after: document.querySelector('[data-testid="compare-after-badge-ba-0"]')?.textContent || '',
      pairsBadge: document.querySelector('[data-testid="deck-evidence-pairs-badge"]')?.textContent || '',
    }))()`)
    assert.match(badgesText.before, /改前/)
    assert.match(badgesText.after, /改后/)
    assert.match(badgesText.pairsBadge, /1 组对比/)

    // Switch to Curtain Slider & Toggle
    await evaluate(`document.querySelector('[data-testid="compare-mode-slider"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-view-slider"]')`)
    await capture('04-after-slider-zh-light.png', 'After (zh/light): interactive curtain slider mode')

    await evaluate(`document.querySelector('[data-testid="compare-mode-toggle"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-view-toggle"]') && !!document.querySelector('[data-testid="compare-toggle-img-after"] img')`)
    await evaluate(`document.querySelector('[data-testid="compare-toggle-before"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-toggle-img-before"] img') && document.querySelector('[data-testid="compare-toggle-status"]')?.textContent?.includes('改前')`)

    // Toggle collapsible body open -> expands cleanly
    const heightCollapsed = await evaluate(`document.querySelector('[data-testid="deck-card-body"]').getBoundingClientRect().height`)
    await evaluate(`document.querySelector('[data-testid="deck-body-toggle"]').click(); true`)
    await wait(`document.querySelector('[data-testid="deck-card-body"]')?.dataset.collapsed === 'false'`)
    const heightExpanded = await evaluate(`document.querySelector('[data-testid="deck-card-body"]').getBoundingClientRect().height`)
    assert.ok(heightExpanded >= heightCollapsed, 'expanding body shows full details')

    // 2. Desktop 1440 en/light: Before vs After English localization
    await loadCard({ theme: 'light', lang: 'en', cardId: textOnlyCard.id })
    await capture('02-before-wishdesk-en-light.png', 'Before (en/light): text-only delivery card')

    await loadCard({ theme: 'light', lang: 'en', cardId: visualCard.id })
    await wait(`Array.from(document.querySelectorAll('[data-testid="deck-evidence-section"] img')).every(i => i.complete && i.naturalWidth > 0)`)
    const enBadges = await evaluate(`(() => ({
      before: document.querySelector('[data-testid="compare-before-badge-ba-0"]')?.textContent || '',
      after: document.querySelector('[data-testid="compare-after-badge-ba-0"]')?.textContent || '',
      toggleBtn: document.querySelector('[data-testid="deck-body-toggle"]')?.textContent || '',
    }))()`)
    assert.equal(enBadges.before, 'Before')
    assert.equal(enBadges.after, 'After')
    assert.match(enBadges.toggleBtn, /Expand details/)
    await capture('02-after-wishdesk-en-light.png', 'After (en/light): auto-mounted visual diff in English')

    // 3. Desktop 1440 zh/dark: Before vs After Dark theme
    await loadCard({ theme: 'dark', lang: 'zh', cardId: textOnlyCard.id })
    await capture('03-before-wishdesk-zh-dark.png', 'Before (zh/dark): text-only delivery card')

    await loadCard({ theme: 'dark', lang: 'zh', cardId: visualCard.id })
    await wait(`Array.from(document.querySelectorAll('[data-testid="deck-evidence-section"] img')).every(i => i.complete && i.naturalWidth > 0)`)
    await capture('03-after-wishdesk-zh-dark.png', 'After (zh/dark): auto-mounted visual diff in dark theme')

    // 4. Mobile 390×844 zh/light
    await setViewport(390, 844, true)
    await loadCard({ theme: 'light', lang: 'zh', cardId: visualCard.id })
    await wait(`Array.from(document.querySelectorAll('[data-testid="deck-evidence-section"] img')).every(i => i.complete && i.naturalWidth > 0)`)
    await capture('05-after-mobile-390-zh-light.png', 'After (mobile 390 zh/light): responsive visual comparison card')

    // 5. Render architecture flowchart PNG (pure declarative HTML in local data page for evidence diagram!)
    if (evidence) {
      await setViewport(1280, 680, false)
      const flowHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif}
        body{margin:0;padding:36px 40px;background:#f7f8f4;color:#1b2321}
        h1{margin:0 0 6px;font-size:24px;letter-spacing:-.02em}
        .sub{margin:0 0 26px;color:#51605b;font-size:14px}
        .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:18px;align-items:stretch}
        .node{background:#fff;border:1.5px solid #cfd9d4;border-radius:14px;padding:18px 16px;display:flex;flex-direction:column;gap:8px;position:relative}
        .node.hi{border-color:#2c8f73;background:#f1fbf7}
        .step{font-size:11px;font-weight:700;color:#2c8f73;text-transform:uppercase;letter-spacing:.06em}
        .title{font-size:16px;font-weight:700}
        .desc{font-size:13px;line-height:1.55;color:#42524d}
        .pill{display:inline-block;padding:3px 8px;border-radius:999px;background:#e4f4ee;color:#18604d;font-size:11.5px;font-weight:600;margin-top:auto}
        .compare{margin-top:26px;display:grid;grid-template-columns:1fr 1fr;gap:18px}
        .box{border-radius:14px;padding:16px 18px;border:1.5px solid #d8dedc;background:#fff}
        .box.old{border-color:#d4b3a8;background:#fdf7f5}
        .box.new{border-color:#2c8f73;background:#f2fbf7}
        .box h2{margin:0 0 8px;font-size:15px}
        .box ul{margin:0;padding-left:18px;font-size:13px;line-height:1.65;color:#394743}
      </style></head><body>
        <h1>WishRun #261 许愿台待拍板视觉化数据流与流程对比</h1>
        <p class="sub">自动发现工作树证据图 → 安全只读图片通道（未合入读 worktree / 合入后回退主仓）→ 首屏对比渲染 + 提示词硬约束</p>
        <div class="grid">
          <div class="node"><span class="step">Step 1 · Worker 落盘</span><div class="title">图形化产出</div><div class="desc">UI 改动产出 before/after 真渲染截图；逻辑/流程取舍生成流程图或对照图 PNG，写入 <code>evidence/k&lt;N&gt;-ui/</code>。</div><span class="pill">prompts.mjs 硬约束</span></div>
          <div class="node hi"><span class="step">Step 2 · Kernel 发现</span><div class="title">自动挂载与配对</div><div class="desc"><code>discoverWorktreeEvidenceImages</code> 扫描本卡白名单目录，按 <code>before/after</code> 成对优先、清单/自然排序、上限 24 张并去重。</div><span class="pill">cards.mjs · 零手工登记</span></div>
          <div class="node hi"><span class="step">Step 3 · Safe Asset</span><div class="title">安全只读通道</div><div class="desc"><code>/api/repo-asset?projectId=&amp;path=&amp;todoId=</code> 校验白名单目录、光栅格式与 realpath 防逃逸；合入清工作树后回退主仓可读。</div><span class="pill">attachments.mjs · Fail-Closed</span></div>
          <div class="node"><span class="step">Step 4 · Wish Desk</span><div class="title">首屏对比拍板</div><div class="desc">对比图置顶首屏（并排 / 卷帘 / 切换 + 角色徽章），长正文默认折叠可展开；总管放行前核对 <code>get_delivery_snapshot</code>。</div><span class="pill">CardDeckStage · 纯 Token</span></div>
        </div>
        <div class="compare">
          <div class="box old"><h2>改前（#259 痛点）</h2><ul><li>主程把 18 张对比图写进 <code>evidence/k259-ui/</code> 但未手工登记，交付卡 <code>images=[]</code> 退化为纯文字复述</li><li><code>/api/repo-asset</code> 只读主仓路径，未合入分支工作树截图 404</li><li>卡片文字正文排在最上方，视觉对比被埋在底部</li></ul></div>
          <div class="box new"><h2>改后（#261 闭环）</h2><ul><li>内核自动发现本卡 <code>evidence/k&lt;N&gt;-*/</code> 并成对组装 <code>before_after</code> 证据（≤24 张、去重、不破 offerId）</li><li>带 <code>todoId</code> 安全读取未合入工作树，合入删工作树后自动回退主仓仍可读</li><li>对比图首屏置顶可并排/卷帘/切换，长正文可折叠，提示词强制 UI/流程均给图</li></ul></div>
        </div>
      </body></html>`
      await send('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(flowHtml)}` })
      await settleFrames(evaluate, 3)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, '06-flow-auto-mount-architecture.png'), Buffer.from(data, 'base64'))
      report.shots.push('06-flow-auto-mount-architecture.png')
    }

    // Confirm UI click -> review -> auto-merge -> worktree deleted -> image URL STILL returns 200!
    await setViewport(1440, 900, false)
    await loadCard({ theme: 'light', lang: 'zh', cardId: visualCard.id })
    const imgUrlBeforeMerge = await evaluate(`document.querySelector('[data-testid="compare-after-ba-0"] img')?.getAttribute('src') || ''`)
    assert.ok(imgUrlBeforeMerge.includes('/api/repo-asset?'))
    await evaluate(`document.querySelector('[data-testid="deck-action-confirm_ui"]').click(); true`)
    await waitUntil(() => engine.db.getTodo(visualTodo.id)?.phase === 'done', { label: 'visual card auto-merges after UI confirm' })
    if (visualWorktree) rmSync(visualWorktree, { recursive: true, force: true })
    const postMergeFetch = await fetch(`${baseUrl}${imgUrlBeforeMerge}`)
    assert.equal(postMergeFetch.status, 200, 'auto-mounted evidence image remains readable after merge & worktree removal')

    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      writeFileSync(join(evidence, 'report.json'), `${JSON.stringify({
        generatedAt: new Date().toISOString(),
        pairs: [
          { before: '01-before-wishdesk-zh-light.png', after: '01-after-wishdesk-zh-light.png', label: '许愿台待拍板交付卡对比（中文·亮色 1440×900）' },
          { before: '02-before-wishdesk-en-light.png', after: '02-after-wishdesk-en-light.png', label: 'Wish Desk Delivery Card Comparison (EN · Light 1440×900)' },
          { before: '03-before-wishdesk-zh-dark.png', after: '03-after-wishdesk-zh-dark.png', label: '许愿台待拍板交付卡对比（中文·暗色 1440×900）' },
        ],
        shots: [
          { fileName: '04-after-slider-zh-light.png', label: '互动卷帘对比模式（中文·亮色）' },
          { fileName: '05-after-mobile-390-zh-light.png', label: '窄屏 390×844 响应式交付对比卡' },
          { fileName: '06-flow-auto-mount-architecture.png', label: '#261 自动挂载数据流与改前/改后流程对照图' },
        ],
        scenarios: report.scenarios,
      }, null, 2)}\n`)
    }
  } finally {
    unwatch()
    page?.close?.()
    await stop(browser?.proc)
    await web?.close?.()
    await engine?.dispose?.()
    runtime?.close?.()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
