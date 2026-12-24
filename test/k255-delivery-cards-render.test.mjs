// @tier render @area cards merge
// IC_K255_EVIDENCE=1 node --test test/k255-delivery-cards-render.test.mjs
// #255 (OPT-1 Slice 3 + D3A) Real-render verification: real kernel (SQLite + Git + HTTP/RPC + SSE) + headless Chromium.
// Covers: auto-synthesized delivery cards (UI confirmation w/ Before-After compare, deploy redline, manual merge),
// non-blocking read-only auto-merged result summary card, Plan card one-click Critique + live thread + confirm_plan,
// stale offer_id 409 conflict & reload, real end-to-end UI clicks driving backend state changes, #188 delta sync,
// desktop 1440×900 & mobile 390×844, light/dark (verified settled!), zh/en, zero overflow & zero page errors.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const evidence = process.env.IC_K255_EVIDENCE === '1' && evidenceOut('k255-delivery-cards')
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
      let r = 240, g = 242, b = 246
      if (variant === 'before') {
        if (y < 36) { r = 220; g = 224; b = 232 }
        else if (x > 26 && x < width - 26 && y > 56 && y < 118) { r = 230; g = 234; b = 240 }
        else if (x > 26 && x < width - 26 && y > 134 && y < 196) { r = 230; g = 234; b = 240 }
        if (x > 46 && x < 210 && (y >= 74 && y <= 92 || y >= 152 && y <= 170)) { r = 122; g = 130; b = 144 }
      } else {
        r = 234; g = 245; b = 241
        if (y < 36) { r = 21; g = 115; b = 98 }
        else if (x > 54 && x < width - 54 && y > 50 && y < height - 26) {
          r = 252; g = 254; b = 253
          if (y < 92) { r = 212; g = 239; b = 231 }
          else if (x > 80 && x < width - 80 && y > 110 && y < 152) { r = 228; g = 246; b = 236 }
          else if (x > 80 && x < 230 && y > 170 && y < 204) { r = 21; g = 115; b = 98 }
        }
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

function seedAttachment(db, dataDir, id, { originalName, buf, width = 420, height = 240 }) {
  const dir = join(dataDir, 'attachments')
  mkdirSync(dir, { recursive: true })
  const relPath = `${id}-${originalName}`
  writeFileSync(join(dir, relPath), buf)
  const sha256 = createHash('sha256').update(buf).update(id).digest('hex')
  return db.createAttachment({
    id,
    originalName,
    mime: 'image/png',
    size: buf.length,
    sha256,
    width,
    height,
    relPath,
    scope: 'todo',
  })
}

async function initTempRepo(baseDir) {
  const repoDir = join(baseDir, 'repo')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  mkdirSync(join(repoDir, 'frontend', 'src', 'components'), { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@example.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test CI'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'src', 'engine.mjs'), 'export const ok = true\n')
  writeFileSync(join(repoDir, 'frontend', 'src', 'components', 'DeckBanner.jsx'), 'export default function DeckBanner() { return "v1" }\n')
  writeFileSync(join(repoDir, 'check.mjs'), 'process.exit(0)\n')
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'init repo'], { cwd: repoDir })
  return repoDir
}

renderTest('#255 真渲染：待拍板交付卡（UI确认/手动合入/部署红线）、自动合入只读摘要卡、Plan Critique、409冲突与桌面/窄屏明暗双语', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k255-render-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  let now = Date.UTC(2026, 11, 19, 12, 0, 0) // 2026-12-19 20:00 Asia/Shanghai
  let web, browser, page, engine, runtime
  const unwatch = killOnAbort(signal, () => browser?.proc)
  const listeners = new Set()
  const sessions = new Map()
  let backendVer = 1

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
      async prompt(sessionId, promptText) {
        const stored = sessions.get(sessionId) || {}
        const rtSession = runtime?.getSession?.(sessionId) || null
        const meta = { cwd: stored.cwd || rtSession?.cwd || '', title: rtSession?.title || '' }
        let reply = 'ok'
        if (meta.title?.startsWith('Plan Critique #')) {
          reply = '建议补充后再执行。\n1. 边界保护：补齐部署红线越权拦截断言。\n2. 状态收敛：旧入口执行后同步关闭残留卡片。'
        } else if (meta.title?.startsWith('Build #')) {
          if (String(promptText || '').includes('方案已确认')) {
            writeFileSync(join(meta.cwd, 'src', 'engine.mjs'), 'export const ok = true\nexport const planned = true\n')
            reply = '已按确认方案完成实施并验证门禁通过。'
          } else if (meta.title.includes('方案')) {
            reply = '### 实施方案\n1. 在 `src/engine.mjs` 增加幂等交付结算。\n2. 补齐门禁与独立审查单测。'
          } else if (meta.title.includes('UI')) {
            writeFileSync(join(meta.cwd, 'frontend', 'src', 'components', 'DeckBanner.jsx'), 'export default function DeckBanner() { return "v2-polished" }\n')
            reply = '已完成横幅组件视觉升级并通过真渲染校验。'
          } else {
            backendVer += 1
            writeFileSync(join(meta.cwd, 'src', 'engine.mjs'), `export const ok = true\nexport const rev = ${backendVer}\n`)
            reply = `纯后端改动 v${backendVer} 完成。`
          }
        } else if (meta.title?.startsWith('Review #')) {
          reply = '变更聚焦、门禁全绿、零越界改动。\nVERDICT: APPROVED'
        }
        for (const fn of listeners) {
          fn({ sessionId, type: 'text.delta', text: reply })
        }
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
      emitEvent(type, data) { web?.broadcast({ type, data }) },
    })
    engine.db.updateSettings({ onboardingCompleted: true })
    web = createStandaloneServer({ core: engine, runtime, log: quiet })
    const { port } = await web.listen(0)
    const baseUrl = `http://127.0.0.1:${port}`

    // Seed two projects: one with autoMergeAfterReview=true (for backend auto-merge summary + UI confirmation),
    // and one with autoMergeAfterReview=false (for manual merge).
    const { project: autoProj } = await engine.dispatchRpc('add-project', {
      name: 'demo-auto',
      displayName: 'Demo Auto',
      repoPath: repoDir,
      defaultBranch: 'main',
      testCommand: 'node check.mjs',
      autoMergeAfterReview: true,
      requireHumanForDeploy: true,
      requireUiConfirm: true,
      ownerAgentId: 'agent-builder',
      reviewerAgentId: 'agent-reviewer',
    })
    const { project: manualProj } = await engine.dispatchRpc('add-project', {
      name: 'demo-manual',
      displayName: 'Demo Manual',
      repoPath: repoDir,
      defaultBranch: 'main',
      testCommand: 'node check.mjs',
      autoMergeAfterReview: false,
      requireHumanForDeploy: true,
      ownerAgentId: 'agent-builder',
      reviewerAgentId: 'agent-reviewer',
    })
    const { topic } = await engine.dispatchRpc('create-topic', { title: '交付卡片叠全景验收', projectId: autoProj.id })

    // 1) Backend card on autoProj -> auto-merges cleanly & creates read-only result summary card
    const { todo: backendTodo } = await engine.orchestrator.createTodo({
      projectId: autoProj.id,
      topicId: topic.id,
      title: '后端接口性能优化',
      kind: 'code',
    })
    await engine.orchestrator.startBuild({ todoId: backendTodo.id })
    await waitUntil(() => engine.db.getTodo(backendTodo.id)?.phase === 'review', { label: 'backend build settles' })
    await engine.orchestrator.runIndependentReview({ todoId: backendTodo.id, caller: 'chief' })
    await waitUntil(() => engine.db.getTodo(backendTodo.id)?.phase === 'done', { label: 'backend auto-merge finishes' })
    const summaryCard = engine.db.listCards({ todoId: backendTodo.id, kind: 'note' }).cards[0]
    assert.ok(summaryCard, 'read-only auto-merged summary card created')

    // 2) UI code card on autoProj -> auto-synthesizes UI confirmation delivery card with Before/After compare
    const { todo: uiTodo } = await engine.orchestrator.createTodo({
      projectId: autoProj.id,
      topicId: topic.id,
      title: '卡片叠横幅 UI 视觉升级',
      kind: 'code',
    })
    await engine.orchestrator.startBuild({ todoId: uiTodo.id })
    await waitUntil(() => engine.db.getTodo(uiTodo.id)?.phase === 'review', { label: 'UI build settles' })
    const beforeAtt = seedAttachment(engine.db, dataDir, 'att-k255bef', { originalName: 'banner-before.png', buf: makeSyntheticPng(420, 240, 'before') })
    const afterAtt = seedAttachment(engine.db, dataDir, 'att-k255aft', { originalName: 'banner-after.png', buf: makeSyntheticPng(420, 240, 'after') })
    await engine.dispatchRpc('save-document', {
      projectId: autoProj.id,
      topicId: topic.id,
      todoId: uiTodo.id,
      title: 'UI 改版前后渲染截图',
      kind: 'report',
      content: `![改版前](/api/attachments/${beforeAtt.id})\n![改版后](/api/attachments/${afterAtt.id})`,
    })
    const uiCard = engine.db.findActiveCard({ todoId: uiTodo.id, kind: 'delivery' })
    assert.ok(uiCard && uiCard.evidence.some(e => e.kind === 'before_after'), 'UI card has paired Before/After evidence')

    // 3) Manual merge code card on manualProj -> APPROVED review auto-synthesizes manual-merge delivery card
    const { todo: manualTodo } = await engine.orchestrator.createTodo({
      projectId: manualProj.id,
      topicId: topic.id,
      title: '核心模块手动合入校验',
      kind: 'code',
    })
    await engine.orchestrator.startBuild({ todoId: manualTodo.id })
    await waitUntil(() => engine.db.getTodo(manualTodo.id)?.phase === 'review', { label: 'manual build settles' })
    await engine.orchestrator.runIndependentReview({ todoId: manualTodo.id, caller: 'chief' })
    await waitUntil(() => engine.db.getTodo(manualTodo.id)?.review?.verdict === 'APPROVED', { label: 'manual review approved' })
    const manualCard = engine.db.findActiveCard({ todoId: manualTodo.id, kind: 'delivery' })
    assert.ok(manualCard, 'manual merge delivery card created')

    // 4) Deploy redline card -> auto-synthesizes deploy redline delivery card
    const { todo: deployTodo } = await engine.orchestrator.createTodo({
      projectId: autoProj.id,
      topicId: topic.id,
      title: '生产集群滚动部署发布',
      kind: 'deploy',
    })
    const deployCard = engine.db.findActiveCard({ todoId: deployTodo.id, kind: 'delivery' })
    assert.ok(deployCard, 'deploy redline delivery card created')

    // 5) Plan card with `withPlan: true` -> auto-synthesizes plan card
    const { todo: planTodo } = await engine.orchestrator.createTodo({
      projectId: autoProj.id,
      topicId: topic.id,
      title: '增量同步缓存架构方案',
      spec: '确保 #188 增量同步契约不退步并具备完整测试。',
      kind: 'code',
      withPlan: true,
    })
    await engine.orchestrator.startBuild({ todoId: planTodo.id, withPlan: true })
    await waitUntil(() => engine.db.getTodo(planTodo.id)?.phase === 'confirm', { label: 'plan ready settles' })
    const planCard = engine.db.findActiveCard({ todoId: planTodo.id, kind: 'plan' })
    assert.ok(planCard, 'plan card auto-created')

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
        window.streams = [];
        window.EventSource = class extends EventSource {
          constructor(...args) { super(...args); window.streams.push(this); }
        };
        window.streamOpen = () => window.streams.length > 0 && window.streams.at(-1).readyState === EventSource.OPEN;
      `,
    })
    const { send, evaluate } = page

    const wait = (expr, ms = 15000) => waitFor(() => evaluate(expr), ms, expr)
    const setViewport = async (width, height, mobile = false) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile })
      await settleFrames(evaluate, 2)
    }
    const loadDeckAt = async ({ theme = 'light', lang = 'zh', cardId = '' }) => {
      await evaluate(`(() => {
        try {
          localStorage.setItem('infinite-code:locale', ${JSON.stringify(lang)});
          localStorage.setItem('infinite-code:theme', ${JSON.stringify(theme)});
        } catch {}
        return true;
      })()`).catch(() => {})
      const qs = new URLSearchParams({ theme, welcome: '0', ...(cardId ? { card: cardId } : {}) })
      await send('Page.navigate', { url: `${baseUrl}/?${qs.toString()}` })
      await wait(`location.protocol.startsWith('http') && !!document.querySelector('[data-testid="card-deck-stage"]') && !document.querySelector('[data-testid="onboarding-guide"]') && document.documentElement.dataset.theme === ${JSON.stringify(theme)} && document.documentElement.lang.startsWith(${JSON.stringify(lang)}) && streamOpen()`)
      if (cardId) {
        await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${JSON.stringify(cardId)}`)
      }
      await waitCssSettled(evaluate, '[data-testid="card-deck-stage"]')
      await settleFrames(evaluate, 3)
    }
    // #350 A card that came up by itself takes no click for a moment.
    const clickWhenReady = async id => {
      await wait(`!!document.querySelector('[data-testid="${id}"]:not([disabled])')`)
      await evaluate(`document.querySelector('[data-testid="${id}"]').click(); true`)
    }
    const openSpecificCard = async cardId => {
      const cur = await evaluate(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId || ''`)
      if (cur === cardId) {
        await waitCssSettled(evaluate, '[data-testid="deck-active-card"]')
        await settleFrames(evaluate, 2)
        return
      }
      await wait(`!!document.querySelector('[data-testid="deck-row-${cardId}"]')`)
      await evaluate(`document.querySelector('[data-testid="deck-row-${cardId}"]').click(); true`)
      await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${JSON.stringify(cardId)}`)
      await waitCssSettled(evaluate, '[data-testid="deck-active-card"]')
      await settleFrames(evaluate, 3)
    }

    const report = { scenarios: [], shots: [] }
    const capture = async (fileName, label, expected = {}) => {
      await waitCssSettled(evaluate, '[data-testid="card-deck-stage"]')
      await settleFrames(evaluate, 3)
      const metrics = await evaluate(`(() => {
        const stage = document.querySelector('[data-testid="card-deck-stage"]');
        const card = document.querySelector('[data-testid="deck-active-card"]');
        const guide = document.querySelector('[data-testid="onboarding-guide"]');
        const theme = document.documentElement.dataset.theme || '';
        const lang = document.documentElement.lang || '';
        const cardStyle = card ? getComputedStyle(card) : null;
        const bg = getComputedStyle(card || stage || document.body).backgroundColor;
        const rect = card ? card.getBoundingClientRect() : null;
        const cardVisible = Boolean(
          card && rect && rect.width > 100 && rect.height > 100
          && cardStyle && cardStyle.display !== 'none' && cardStyle.visibility !== 'hidden'
          && Number(cardStyle.opacity) > 0.9,
        );
        const guideRect = guide ? guide.getBoundingClientRect() : null;
        const guideStyle = guide ? getComputedStyle(guide) : null;
        const onboardingGuideVisible = Boolean(
          guide && guideRect && guideRect.width > 0 && guideRect.height > 0
          && guideStyle && guideStyle.display !== 'none' && guideStyle.visibility !== 'hidden'
          && Number(guideStyle.opacity) > 0,
        );
        let cardHitUnobscured = false;
        let hitDiag = 'no-card';
        if (cardVisible && rect) {
          const visLeft = Math.max(0, rect.left);
          const visRight = Math.min(window.innerWidth, rect.right);
          const visTop = Math.max(0, rect.top);
          const visBottom = Math.min(window.innerHeight, rect.bottom);
          const cx = Math.round((visLeft + visRight) / 2);
          const probes = [
            [cx, Math.round(visTop + Math.min(32, Math.max(8, (visBottom - visTop) * 0.15)))],
            [cx, Math.round((visTop + visBottom) / 2)],
          ];
          const hits = probes.map(([x, y]) => {
            const el = document.elementFromPoint(x, y);
            const inside = Boolean(el && card.contains(el));
            const desc = el ? (el.getAttribute('data-testid') || el.className || el.tagName) : 'null';
            return { x, y, inside, desc: String(desc).slice(0, 60) };
          });
          cardHitUnobscured = hits.every(h => h.inside);
          hitDiag = hits.map(h => h.x + ',' + h.y + ':' + (h.inside ? 'ok' : h.desc)).join('; ');
        }
        return {
          theme,
          lang,
          bg,
          width: window.innerWidth,
          height: window.innerHeight,
          cardId: card?.dataset.cardId || '',
          cardKind: card?.dataset.cardKind || '',
          onboardingGuidePresent: Boolean(guide),
          onboardingGuideVisible,
          cardVisible,
          cardHitUnobscured,
          hitDiag,
          docOverflow: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
          stageOverflow: stage ? Math.max(0, Math.round(stage.scrollWidth - stage.clientWidth)) : 0,
          iframes: document.querySelectorAll('iframe').length,
          errors: [...(window.pageErrors || [])],
        };
      })()`)
      if (expected.theme) assert.equal(metrics.theme, expected.theme, `${fileName} theme must settle to ${expected.theme}`)
      if (expected.cardId) assert.equal(metrics.cardId, expected.cardId, `${fileName} active cardId mismatch`)
      if (expected.cardKind) assert.equal(metrics.cardKind, expected.cardKind, `${fileName} active cardKind mismatch`)
      assert.equal(metrics.onboardingGuidePresent, false, `${fileName}: onboarding guide must not be present`)
      assert.equal(metrics.onboardingGuideVisible, false, `${fileName}: onboarding guide must not be visible`)
      assert.equal(metrics.cardVisible, true, `${fileName}: target card must be visible`)
      assert.equal(metrics.cardHitUnobscured, true, `${fileName}: target card must not be obscured (${metrics.hitDiag})`)
      assert.equal(metrics.errors.length, 0, `${fileName}: page errors ${JSON.stringify(metrics.errors)}`)
      assert.ok(metrics.docOverflow <= 1, `${fileName}: document horizontal overflow ${metrics.docOverflow}`)
      assert.ok(metrics.stageOverflow <= 1, `${fileName}: stage horizontal overflow ${metrics.stageOverflow}`)
      assert.equal(metrics.iframes, 0, `${fileName}: zero iframes invariant`)
      report.scenarios.push({ fileName, label, ...metrics })
      if (evidence) {
        mkdirSync(evidence, { recursive: true })
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(evidence, fileName), Buffer.from(data, 'base64'))
        report.shots.push(fileName)
      }
    }

    await setViewport(1440, 900, false)
    await loadDeckAt({ theme: 'light', lang: 'zh', cardId: uiCard.id })

    // Capture 1: UI confirmation delivery card with Before/After compare + host facts bar
    await wait(`!!document.querySelector('[data-testid="deck-fact-ui-pending"]') && !!document.querySelector('[data-testid="deck-action-confirm_ui"]') && !!document.querySelector('[data-testid="compare-view-sbs"]')`)
    await capture('01-desktop-ui-confirm-zh-light.png', 'Desktop 1440 zh/light: UI confirmation delivery card + Before/After', { theme: 'light', cardId: uiCard.id, cardKind: 'delivery' })

    // Capture 2: Deploy redline delivery card
    await openSpecificCard(deployCard.id)
    await wait(`!!document.querySelector('[data-testid="deck-fact-deploy-redline"]') && !!document.querySelector('[data-testid="deck-action-approve_deploy"]')`)
    await capture('02-desktop-deploy-redline-zh-light.png', 'Desktop 1440 zh/light: Deploy redline delivery card', { theme: 'light', cardId: deployCard.id, cardKind: 'delivery' })

    // Capture 3: Manual merge delivery card
    await openSpecificCard(manualCard.id)
    await wait(`!!document.querySelector('[data-testid="deck-fact-manual-merge"]') && !!document.querySelector('[data-testid="deck-action-approve_merge"]')`)
    await capture('03-desktop-manual-merge-zh-light.png', 'Desktop 1440 zh/light: Manual merge delivery card', { theme: 'light', cardId: manualCard.id, cardKind: 'delivery' })

    // Capture 4: Read-only auto-merged result summary card (non-blocking, no Decline button!)
    await openSpecificCard(summaryCard.id)
    await wait(`!!document.querySelector('[data-testid="deck-readonly-summary-badge"]') && !!document.querySelector('[data-testid="deck-fact-merged-sha"]') && !document.querySelector('[data-testid="deck-btn-decline"]')`)
    await capture('04-desktop-auto-merged-summary-zh-light.png', 'Desktop 1440 zh/light: Read-only auto-merged result summary card', { theme: 'light', cardId: summaryCard.id, cardKind: 'note' })

    // Capture 5: Plan card + one-click Critique -> docked thread shows independent critique reply + stale banner for new revision!
    await openSpecificCard(planCard.id)
    await wait(`!!document.querySelector('[data-testid="deck-btn-critique"]') && !!document.querySelector('[data-testid="deck-action-confirm_plan"]')`)
    const fullBeforeCritique = await evaluate(`window.__icStateSync?.stats?.full || 0`)
    await evaluate(`document.querySelector('[data-testid="deck-btn-critique"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="deck-thread-panel"]') && document.querySelector('[data-testid="deck-thread-messages"]')?.textContent?.includes('部署红线越权拦截')`, 15000)
    await wait(`!!document.querySelector('[data-testid="deck-stale-banner"]')`)
    const fullAfterCritique = await evaluate(`window.__icStateSync?.stats?.full || 0`)
    assert.equal(fullAfterCritique, fullBeforeCritique, 'Critique SSE core.card.revised must stay on #188 delta sync')
    await capture('05-desktop-plan-critique-thread-zh-light.png', 'Desktop 1440 zh/light: Plan card after Critique with live thread', { theme: 'light', cardId: planCard.id, cardKind: 'plan' })

    // Capture 6: Dark theme zh — stale offer 409 conflict on manual merge card (dirty worktree after card mounted)
    await loadDeckAt({ theme: 'dark', lang: 'zh', cardId: manualCard.id })
    const manualFile = join(engine.db.getTodo(manualTodo.id).worktreePath, 'src', 'engine.mjs')
    const reviewedContents = readFileSync(manualFile)
    await evaluate(`(() => {
      const ta = document.querySelector('[data-testid="deck-note-input"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '保留的合入附言草稿');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`)
    // A late get-card can see a dirty worktree and disable the button before the click. Change the
    // file only once the browser has submitted this offer, just before the kernel rechecks it.
    const dispatch = engine.dispatchRpc
    engine.dispatchRpc = (name, input, opts) => {
      if (name === 'resolve-card' && input?.cardId === manualCard.id && input.action === 'approve_merge') {
        engine.dispatchRpc = dispatch
        writeFileSync(manualFile, 'export const ok = false // dirty conflict\n')
      }
      return dispatch(name, input, opts)
    }
    await evaluate(`document.querySelector('[data-testid="deck-action-approve_merge"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="deck-conflict-banner"]')`)
    assert.equal(await evaluate(`window.__icRpcLog.findLast(r => r.name === 'resolve-card')?.status`), 409)
    const keptNote = await evaluate(`document.querySelector('[data-testid="deck-note-input"]')?.value || ''`)
    assert.equal(keptNote, '保留的合入附言草稿', '409 stale conflict must preserve user draft note')
    assert.equal(engine.db.getTodo(manualTodo.id).phase, 'review', '409 stale conflict must not merge')
    await capture('06-desktop-stale-offer-409-zh-dark.png', 'Desktop 1440 zh/dark: 409 stale offer conflict on manual merge', { theme: 'dark', cardId: manualCard.id, cardKind: 'delivery' })

    // The 409 refresh can still be running git status. Restore only our file without competing for index.lock.
    writeFileSync(manualFile, reviewedContents)
    const cleaned = await engine.orchestrator.syncTodoDeliveryCard(manualTodo.id, { trigger: 'cleaned' })
    assert.equal(cleaned.card.facts.diff.worktreeClean, true)
    assert.equal(cleaned.card.facts.deliveryState.readyToMerge, true)

    // Capture 7: English light — UI confirmation delivery card
    await loadDeckAt({ theme: 'light', lang: 'en', cardId: uiCard.id })
    const enTitleText = await evaluate(`document.querySelector('[data-testid="deck-action-confirm_ui"]')?.textContent || ''`)
    assert.match(enTitleText, /Confirm UI/, 'English locale renders translated confirm_ui button')
    await capture('07-desktop-delivery-en-light.png', 'Desktop 1440 en/light: UI confirmation delivery card', { theme: 'light', cardId: uiCard.id, cardKind: 'delivery' })

    // Capture 8: English dark — Plan card with critique section
    await loadDeckAt({ theme: 'dark', lang: 'en', cardId: planCard.id })
    const enCritiqueBtn = await evaluate(`document.querySelector('[data-testid="deck-btn-critique"]')?.textContent || ''`)
    assert.match(enCritiqueBtn, /Critique/, 'English locale renders Critique button')
    await capture('08-desktop-plan-critique-en-dark.png', 'Desktop 1440 en/dark: Plan card with Critique section', { theme: 'dark', cardId: planCard.id, cardKind: 'plan' })

    // Capture 9 & 10: Mobile 390×844 — light UI card & dark read-only summary card
    await setViewport(390, 844, true)
    await loadDeckAt({ theme: 'light', lang: 'zh', cardId: uiCard.id })
    await capture('09-mobile-390-ui-confirm-zh-light.png', 'Mobile 390 zh/light: UI confirmation delivery card', { theme: 'light', cardId: uiCard.id, cardKind: 'delivery' })

    await loadDeckAt({ theme: 'dark', lang: 'zh', cardId: summaryCard.id })
    await capture('10-mobile-390-summary-zh-dark.png', 'Mobile 390 zh/dark: Read-only auto-merged summary card', { theme: 'dark', cardId: summaryCard.id, cardKind: 'note' })

    // Real end-to-end user clicks driving backend flows on desktop!
    await setViewport(1440, 900, false)
    await loadDeckAt({ theme: 'light', lang: 'zh', cardId: deployCard.id })

    // Click 1: Approve deploy redline -> sets deployApprovedAt
    await clickWhenReady('deck-action-approve_deploy')
    await waitUntil(() => Number(engine.db.getTodo(deployTodo.id)?.deployApprovedAt || 0) > 0, { label: 'UI click approves deploy redline' })

    // Click 2: Confirm UI -> sets uiConfirmedAt & drives independent review -> auto-merges uiTodo!
    await openSpecificCard(uiCard.id)
    await clickWhenReady('deck-action-confirm_ui')
    await waitUntil(() => engine.db.getTodo(uiTodo.id)?.phase === 'done', { label: 'UI click confirms UI -> review -> auto-merge' })
    assert.ok(engine.db.getTodo(uiTodo.id).uiConfirmedAt > 0)
    assert.ok(engine.db.getTodo(uiTodo.id).mergeCommitSha)

    // Click 3: Approve manual merge -> merges manualTodo into main!
    await openSpecificCard(manualCard.id)
    await clickWhenReady('deck-action-approve_merge')
    await waitUntil(() => engine.db.getTodo(manualTodo.id)?.phase === 'done', { label: 'UI click merges manualTodo into main' })
    assert.ok(engine.db.getTodo(manualTodo.id).mergeCommitSha)

    // Click 4: Confirm plan -> resumes planner session to build!
    await openSpecificCard(planCard.id)
    await clickWhenReady('deck-action-confirm_plan')
    await waitUntil(() => engine.db.getTodo(planTodo.id)?.phase === 'review', { label: 'UI click confirms plan & finishes execution' })

    // Click 5: Acknowledge read-only auto-merged summary card!
    await openSpecificCard(summaryCard.id)
    await clickWhenReady('deck-action-acknowledge')
    await waitUntil(() => engine.db.getCard(summaryCard.id)?.status === 'resolved', { label: 'UI click acknowledges summary note' })

    const finalErrors = await evaluate(`[...(window.pageErrors || [])]`)
    assert.deepEqual(finalErrors, [], `zero runtime page errors expected: ${finalErrors.join('; ')}`)
    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      writeFileSync(join(evidence, 'report.json'), `${JSON.stringify({ generatedAt: new Date().toISOString(), pageErrors: finalErrors, ...report }, null, 2)}\n`)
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
