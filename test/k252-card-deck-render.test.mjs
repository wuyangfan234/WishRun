// IC_K252_EVIDENCE=1 node --test test/k252-card-deck-render.test.mjs
// #252 (OPT-1 Slice 2) Real-render verification: real kernel (SQLite + HTTP/RPC + SSE) + headless Chromium.
// Covers: topbar capsule & ⌘⇧D trigger, Stack/List toggle, non-disruptive new card arrival + #188 delta sync,
// multi-question inline form (pro/con, recommended/default never pre-selected, Something else handwritten fallback),
// ⌘1–4 quick decide, ⇧⌘[ / ] card switching, Put aside / Reopen / Decline, stale offer_id 409 conflict & reload,
// bottom `anything to add?` + live in-card discussion thread & audit trail, Before/After compare viewer (SBS/Slider/Toggle/New/Lightbox),
// read-only host-authoritative facts bar + 7-dim risk radar, zero iframes, desktop 1440×900 & mobile 390×844, light/dark, zh/en.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createOrchestrator, gitExec } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K252_EVIDENCE === '1' && evidenceOut('k252-card-deck')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

// Pure Node deterministic PNG generator (zero dependencies) for crisp visual Before/After fixtures.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crc])
}

function makeSyntheticPng(width, height, variant = 'before') {
  const stride = 1 + width * 4
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride
    raw[rowOff] = 0
    for (let x = 0; x < width; x += 1) {
      let r = 242, g = 244, b = 247
      if (variant === 'before') {
        // Muted gray-slate legacy list mockup
        if (y < 34) { r = 224; g = 228; b = 235 }
        else if (x > 24 && x < width - 24 && y > 54 && y < 102) { r = 233; g = 236; b = 240 }
        else if (x > 24 && x < width - 24 && y > 116 && y < 164) { r = 233; g = 236; b = 240 }
        else if (x > 24 && x < width - 24 && y > 178 && y < 226) { r = 233; g = 236; b = 240 }
        if (x > 40 && x < 180 && (y >= 70 && y <= 84 || y >= 132 && y <= 146 || y >= 194 && y <= 208)) {
          r = 128; g = 136; b = 148
        }
      } else if (variant === 'after') {
        // Centered teal-accented card deck mockup
        r = 236; g = 244; b = 242
        if (y < 34) { r = 19; g = 111; b = 98 }
        else if (x > 70 && x < width - 70 && y > 52 && y < height - 30) {
          r = 252; g = 254; b = 253
          if (y < 92) { r = 215; g = 238; b = 231 }
          else if (x > 96 && x < width - 96 && y > 110 && y < 152) { r = 230; g = 246; b = 235 }
          else if (x > 96 && x < 210 && y > 176 && y < 208) { r = 19; g = 111; b = 98 }
        }
      } else {
        // New component accent card
        r = 244; g = 245; b = 252
        if (x > 52 && x < width - 52 && y > 40 && y < height - 40) {
          r = 252; g = 252; b = 254
          if (y < 78) { r = 91; g = 91; b = 214 }
          else if (x > 80 && x < width - 80 && y > 104 && y < 146) { r = 240; g = 241; b = 254 }
        }
      }
      const p = rowOff + 1 + x * 4
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b; raw[p + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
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

async function initTempRepo(baseDir, newPng) {
  const repoDir = join(baseDir, 'repo')
  mkdirSync(join(repoDir, 'assets'), { recursive: true })
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@example.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test CI'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'src', 'index.mjs'), 'export const deck = true\n')
  writeFileSync(join(repoDir, 'assets', 'deck-new.png'), newPng)
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'init deck repo'], { cwd: repoDir })
  const headSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()
  return { repoDir, headSha }
}

renderTest('#252 真渲染：居中卡片叠舞台全链路（Stack/List、多题手写、⌘1–4/⇧⌘[/]、Put aside/Decline、陈旧 offer 冲突、附言与线程、Before/After 对比、桌面/窄屏、亮/暗、中/英）', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k252-render-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  let now = Date.UTC(2026, 11, 19, 8, 10, 0) // 2026-12-19 16:10 Asia/Shanghai
  let web, browser, page
  const updateListeners = new Set()

  const runtime = createSessionRuntime({
    dataDir,
    log: quiet,
    emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
    adapter: {
      onUpdate(fn) {
        updateListeners.add(fn)
        return () => updateListeners.delete(fn)
      },
      async createSession({ sessionId }) { return { sessionId } },
      async prompt(sessionId, promptText) {
        const text = `已收到你的卡内追问：${String(promptText || '').slice(-48)}。结论补充完成，可直接拍板。`
        for (const fn of updateListeners) {
          fn({ sessionId, type: 'text.delta', text })
        }
        return { stopReason: 'end_turn' }
      },
      async cancel() {},
    },
  })

  const core = createOrchestrator({
    dataDir,
    workspaceDir: join(root, 'ws'),
    runtime,
    clock: () => { now += 1000; return now },
    startupRecovery: false,
    drainOnStartup: false,
    log: quiet,
    emitEvent(type, data) { web?.broadcast({ type, data }) },
  })

  const calls = { full: 0, delta: 0 }
  const origDispatch = core.dispatchRpc
  core.dispatchRpc = async (name, input, opts) => {
    const res = await origDispatch(name, input, opts)
    if (name === 'get-state') {
      if (res?.delta) calls.delta += 1
      else calls.full += 1
    }
    return res
  }

  const unwatch = killOnAbort(signal, () => [browser?.proc])
  const report = { checks: [], shots: [] }

  try {
    await core.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })

    const beforePng = makeSyntheticPng(420, 240, 'before')
    const afterPng = makeSyntheticPng(420, 240, 'after')
    const newPng = makeSyntheticPng(420, 240, 'new')
    const { repoDir, headSha } = await initTempRepo(root, newPng)

    const project = db.createProject({
      name: '星航引擎',
      displayName: '星航引擎',
      mode: 'repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      testCommand: 'npm test',
      ownerAgentId: 'agent-builder',
      autoDispatch: false,
    })
    const topic = db.createTopic({ projectId: project.id, title: '一叠卡片体验验收', autopilot: false })
    db.appendTopicMessage(topic.id, { role: 'user', content: '推进 OPT-1 居中卡片叠验证' })

    // Seed verified attachments and document bound to the review todo
    seedAttachment(db, dataDir, 'att-k252-before', { originalName: 'before.png', buf: beforePng })
    seedAttachment(db, dataDir, 'att-k252-after', { originalName: 'after.png', buf: afterPng })

    const deliveryTodo = db.createTodo({
      projectId: project.id,
      topicId: topic.id,
      title: 'OPT-1 交付视觉与门禁核验',
      kind: 'code',
      spec: '验证交付卡片的宿主权威事实条、Before/After 对比与 7 维风险自评',
    })
    db.updateTodo(deliveryTodo.id, {
      phase: 'review',
      branchName: 'feat/card-deck-stage',
      baseBranch: 'main',
      baseSha: headSha,
      worktreePath: repoDir,
      reviewSha: headSha,
      testGate: {
        executed: true,
        exitCode: 0,
        durationMs: 14200,
        headSha,
        summary: 'All 42 checks passed',
        failureCount: 0,
        failures: [],
      },
      review: {
        verdict: 'APPROVED',
        headSha,
        reviewerAgentId: 'agent-reviewer',
        reviewerModel: 'claude-sonnet-4-6',
        reviewedAt: now,
        summary: '声明式结构清晰，门禁与隔离验证通过。',
        stale: false,
      },
      diffs: [
        { path: 'frontend/src/components/CardDeckStage.jsx', additions: 420, deletions: 12, status: 'A' },
        { path: 'frontend/src/lib/card-deck.js', additions: 280, deletions: 4, status: 'A' },
        { path: 'frontend/package-lock.json', additions: 1200, deletions: 600, generated: true, status: 'M' },
      ],
      diffStat: { files: 3, additions: 1900, deletions: 616 },
    })

    const doc = db.saveDocument({
      projectId: project.id,
      topicId: topic.id,
      todoId: deliveryTodo.id,
      kind: 'report',
      title: 'OPT-1 视觉对比与门禁实证',
      content: '![改前](/api/attachments/att-k252-before)\n![改后](/api/attachments/att-k252-after)\n全量校验通过。',
    })

    // Card 1: Multi-question decision card (recommended/default markers NEVER pre-selected)
    const multiRes = await core.createCard({
      caller: 'chief',
      kind: 'decision',
      projectId: project.id,
      topicId: topic.id,
      title: '卡片叠交互与取舍拍板',
      summary: '确认卡片叠渲染形态与首批验收范围，推荐项仅作标记不自动预选。',
      questions: [
        {
          id: 'q1',
          prompt: '主舞台采用哪种渲染架构？',
          why: '决定安全边界与移动端维护成本',
          recommendation: '纯声明式 React 兼顾零 XSS 与多主题一致',
          multiSelect: false,
          options: [
            { id: 'decl', label: '纯声明式 React 卡片叠', pro: '零 XSS/CSP 风险、全主题一致', con: '不支持 Agent 自由写任意 HTML', recommended: true },
            { id: 'drawer', label: '仅升级现有侧抽屉', pro: '改动面最小', con: '多卡并发仍需反复切换抽屉', default: true },
            { id: 'legacy', label: '维持现有聊天流长文', pro: '零新界面', con: '长文刷屏难以集中拍板', asBuilt: true },
          ],
        },
        {
          id: 'q2',
          prompt: '首批必须覆盖哪些验证维度？（多选）',
          multiSelect: true,
          options: [
            { id: 'kbd', label: '键盘快捷流（⌘1–4 / ⇧⌘[ ]）', recommended: true },
            { id: 'compare', label: 'Before/After 截图对比查看器', default: true },
            { id: 'mobile', label: '390px 移动端与亮暗中英双语' },
          ],
        },
      ],
    })
    const multiCard = multiRes.card

    // Card 2: Single-question decision card (for thread + stale offer 409 + ⌘2 quick decide)
    const quickRes = await core.createCard({
      caller: 'chief',
      kind: 'decision',
      projectId: project.id,
      topicId: topic.id,
      title: '合入后是否自动清理旧草稿？',
      summary: '支持卡内追问或直接按 ⌘1–3 一键拍板。',
      questions: [
        {
          id: 'q-clean',
          prompt: '清理策略选择',
          multiSelect: false,
          options: [
            { id: 'keep-7d', label: '保留 7 天后自动清理', pro: '便于回溯误操作', con: '占用少量本地存储', recommended: true },
            { id: 'immediate', label: '拍板后立即清理', pro: '状态最清爽', con: '不可恢复草稿' },
            { id: 'manual', label: '仅手动清理', pro: '完全可控', con: '需人工整理' },
          ],
        },
      ],
    })
    const quickCard = quickRes.card

    // Card 3: Delivery card with Before/After compare, New repo image, host-authoritative facts bar, 7-dim risk, afterSteps
    const deliveryRes = await core.createCard({
      caller: 'chief',
      kind: 'delivery',
      projectId: project.id,
      topicId: topic.id,
      todoId: deliveryTodo.id,
      title: '交付核验：居中一叠卡片舞台',
      summary: '门禁、独立审查与前后视觉对比已就绪，请核对事实条与截图后拍板。',
      body: '### 核心变更\n- 新增居中「一叠卡片」舞台，支持 **Stack / List** 与键盘快捷流。\n- 证据图片严格走内核安全通道，零 `iframe` / 零原始 HTML 注入。',
      evidence: [
        {
          kind: 'before_after',
          label: '主舞台决策视图对比',
          caption: '旧版散落列表 vs 新版居中卡片叠',
          before: { kind: 'attachment', attachmentId: 'att-k252-before' },
          after: { kind: 'attachment', attachmentId: 'att-k252-after' },
        },
        {
          kind: 'before_after',
          label: '新增组件卡片预览',
          caption: '首次新增的独立视图（标 New）',
          before: null,
          after: { kind: 'repo_image', projectId: project.id, path: 'assets/deck-new.png' },
        },
        {
          kind: 'document',
          documentId: doc.id,
          label: doc.title,
        },
      ],
      risk: {
        blastRadius: { level: 'medium', reason: '新增前端舞台与顶栏待办联动，不改后端契约' },
        behavior: { level: 'medium', reason: '新增居中卡片叠入口与 ⌘⇧D 快捷键，保留原抽屉' },
        undo: { level: 'low', reason: '纯前端独立模块，可无损回退' },
        evidence: { level: 'low', reason: '覆盖单测、真渲染多视口与变异红绿验证' },
        sensitivity: { level: 'low', reason: '无密钥与外部请求，仅读受控安全路径' },
        novelty: { level: 'medium', reason: '首次引入滑动卷帘对比与陈旧版本锁' },
        dependencies: { level: 'low', reason: '零新增第三方运行依赖' },
      },
      afterSteps: [
        '确认各亮暗配色与手机 390px 渲染图无视觉问题',
        '由总管安排独立代码审查并合入主分支',
      ],
      actions: [
        { id: 'acknowledge', label: '确认视觉与事实' },
        { id: 'request_changes', label: '退回修改' },
      ],
    })
    const deliveryCard = deliveryRes.card

    // Card 4: Decision card for Put aside -> Reopen -> Decline workflow
    const escapeRes = await core.createCard({
      caller: 'chief',
      kind: 'decision',
      projectId: project.id,
      topicId: topic.id,
      title: '是否顺手开启实验性动效？',
      summary: '用于验证 Put aside 暂搁、恢复与 Decline 兜底拒绝流程。',
      options: [
        { id: 'enable', label: '开启实验动效', pro: '视觉更活泼', con: '低端机帧率略降' },
        { id: 'skip', label: '保持克制动效', pro: '稳定顺滑', con: '无额外特效', recommended: true },
      ],
    })
    const escapeCard = escapeRes.card

    // Pin deterministic strictly-increasing created_at so same-millisecond creates never depend on random id tie-break.
    const pinCardTime = db.db.prepare('UPDATE cards SET created_at = ?, updated_at = ? WHERE id = ?')
    pinCardTime.run(now + 10_000, now + 10_000, multiCard.id)
    pinCardTime.run(now + 20_000, now + 20_000, quickCard.id)
    pinCardTime.run(now + 30_000, now + 30_000, escapeCard.id)
    pinCardTime.run(now + 40_000, now + 40_000, deliveryCard.id)

    web = createStandaloneServer({ core, runtime })
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)

    const DESKTOP = { width: 1440, height: 900, mobile: false, deviceScaleFactor: 2 }
    const MOBILE = { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 }
    await page.send('Emulation.setDeviceMetricsOverride', DESKTOP)
    await page.send('Page.enable')
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('infinite-code:locale', 'zh')
      localStorage.setItem('infinite-code:palette', 'moon')
      window.pageErrors = []
      addEventListener('error', e => pageErrors.push(String(e.message)))
      addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
      window.streams = []
      window.EventSource = class extends EventSource {
        constructor(...args) { super(...args); streams.push(this) }
      }
      window.streamOpen = () => streams.length > 0 && streams.at(-1).readyState === EventSource.OPEN
    ` })

    const q = v => JSON.stringify(v)
    const evaluate = expr => page.evaluate(expr)
    const wait = expr => waitFor(() => evaluate(expr), 15000, expr)

    const assertLayoutClean = async label => {
      await settleFrames(evaluate, 2)
      const m = await evaluate(`(() => {
        const stage = document.querySelector('[data-testid="card-deck-stage"]')
        const sr = stage ? stage.getBoundingClientRect() : null
        return {
          width: window.innerWidth,
          height: window.innerHeight,
          docOverflow: Math.round(document.documentElement.scrollWidth - window.innerWidth),
          stageOverflow: stage ? Math.round(stage.scrollWidth - stage.clientWidth) : 0,
          stageW: sr ? Math.round(sr.width) : 0,
          stageH: sr ? Math.round(sr.height) : 0,
          iframes: document.querySelectorAll('iframe').length,
          locale: document.documentElement.lang,
          theme: document.documentElement.dataset.theme,
          errors: [...window.pageErrors],
        }
      })()`)
      assert.equal(m.errors.length, 0, `${label} pageErrors: ${JSON.stringify(m.errors)}`)
      assert.equal(m.iframes, 0, `${label} must render 0 iframes`)
      assert.ok(m.docOverflow <= 1, `${label} doc horizontal overflow: ${JSON.stringify(m)}`)
      assert.ok(m.stageOverflow <= 1, `${label} stage horizontal overflow: ${JSON.stringify(m)}`)
      report.checks.push({ label, ...m })
      return m
    }

    const capture = async name => {
      await assertLayoutClean(name)
      if (!evidence) return
      mkdirSync(evidence, { recursive: true })
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
      report.shots.push(`${name}.png`)
    }

    const dispatchShortcut = (key, code, { metaKey = true, shiftKey = false, altKey = false } = {}) =>
      evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ${q(key)}, code: ${q(code)}, metaKey: ${metaKey}, shiftKey: ${shiftKey}, altKey: ${altKey}, bubbles: true, cancelable: true }))`)

    // 1. Load workbench (desktop 1440, zh, light) and open Deck via topbar capsule!
    await page.send('Page.navigate', { url: `${base}/?theme=light&welcome=0&topic=${encodeURIComponent(topic.id)}` })
    await wait(`!!document.querySelector('[data-testid="approval-inbox-btn"].has-items') && streamOpen()`)
    assert.equal(await evaluate(`document.querySelector('.ic-inbox-pill-count')?.innerText`), '4')

    await evaluate(`document.querySelector('[data-testid="approval-inbox-btn"]').click()`)
    await wait(`!!document.querySelector('[data-testid="approval-open-deck-btn"]')`)
    await evaluate(`document.querySelector('[data-testid="approval-open-deck-btn"]').click()`)
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(multiCard.id)}`)
    await waitCssSettled(evaluate, '[data-testid="card-deck-stage"]', { label: 'deck stage open' })

    // Verify ZERO options are pre-selected despite recommended/default/asBuilt markers!
    const selectedCount = await evaluate(`document.querySelectorAll('[data-testid^="deck-opt-"][data-selected="true"]').length`)
    assert.equal(selectedCount, 0, 'recommended/default/asBuilt options must NEVER be pre-selected')
    assert.equal(await evaluate(`!!document.querySelector('[data-testid="deck-opt-pro-q1-decl"]') && !!document.querySelector('[data-testid="deck-opt-con-q1-decl"]')`), true)

    await capture('01-desktop-stack-decision-zh-light')

    // 2. Test ⌘⇧D close & reopen toggle
    await dispatchShortcut('D', 'KeyD', { metaKey: true, shiftKey: true })
    await wait(`!document.querySelector('[data-testid="card-deck-stage"]')`)
    await dispatchShortcut('D', 'KeyD', { metaKey: true, shiftKey: true })
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(multiCard.id)}`)

    // 3. Test List view + capture
    await evaluate(`document.querySelector('[data-testid="deck-mode-list"]').click()`)
    await wait(`!!document.querySelector('[data-testid="deck-list-view"]') && document.querySelectorAll('[data-testid^="deck-list-card-"]').length === 4`)
    await capture('04-desktop-list-view-zh-light')

    // Jump straight into Delivery card from List view
    await evaluate(`document.querySelector('[data-testid="deck-list-open-' + ${q(deliveryCard.id)} + '"]').click()`)
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(deliveryCard.id)}`)
    await wait(`!!document.querySelector('[data-testid="deck-facts-bar"]') && !!document.querySelector('[data-testid="deck-risk-radar"]')`)

    // Verify read-only host facts bar & safe image channels (naturalWidth > 0 on Before/After & New repo_image!)
    await wait(`(() => {
      const imgs = [...document.querySelectorAll('.ic-deck-shot-img')]
      return imgs.length >= 3 && imgs.every(img => img.complete && img.naturalWidth > 0)
    })()`)
    assert.equal(await evaluate(`document.querySelector('[data-testid="deck-fact-gate"]')?.dataset.gateStatus`), 'passed')
    assert.equal(await evaluate(`document.querySelector('[data-testid="deck-fact-review"]')?.dataset.reviewStatus`), 'approved')
    assert.equal(await evaluate(`!!document.querySelector('[data-testid="compare-new-badge"]')`), true)

    await capture('02-desktop-stack-delivery-compare-sbs-zh-light')

    // Switch compare viewer to Curtain Slider mode and drag slider to 35%
    await evaluate(`document.querySelector('[data-testid="compare-mode-slider"]').click()`)
    await wait(`!!document.querySelector('[data-testid="compare-slider-input"]')`)
    await evaluate(`(() => {
      const el = document.querySelector('[data-testid="compare-slider-input"]')
      const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
      desc.set.call(el, '35')
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await wait(`document.querySelector('[data-testid="compare-slider-clip"]')?.style.clipPath === 'inset(0px 65% 0px 0px)' || document.querySelector('[data-testid="compare-slider-clip"]')?.style.clipPath === 'inset(0 65% 0 0)'`)
    await capture('03-desktop-stack-delivery-slider-zh-light')

    // Switch compare viewer to Toggle mode & verify Before/After toggle + Lightbox zoom
    await evaluate(`document.querySelector('[data-testid="compare-mode-toggle"]').click()`)
    await wait(`!!document.querySelector('[data-testid="compare-toggle-img-after"]')`)
    await evaluate(`document.querySelector('[data-testid="compare-toggle-before"]').click()`)
    await wait(`!!document.querySelector('[data-testid="compare-toggle-img-before"]')`)
    await evaluate(`document.querySelector('[data-testid="compare-toggle-img-before"]').click()`)
    await wait(`!!document.querySelector('[data-testid="image-lightbox"]')`)
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`)
    await wait(`!document.querySelector('[data-testid="image-lightbox"]')`)
    // Stage MUST remain open after closing Lightbox!
    assert.equal(await evaluate(`!!document.querySelector('[data-testid="card-deck-stage"]')`), true)
    // Return compare mode to SBS for English & mobile shots
    await evaluate(`document.querySelector('[data-testid="compare-mode-sbs"]').click()`)
    await wait(`!!document.querySelector('[data-testid="compare-view-sbs"]')`)

    // 4. Desktop EN light & dark + Mobile 390 shots on Delivery & Decision cards BEFORE mutating cards
    await evaluate(`document.querySelector('.ic-locale-toggle').click()`)
    await wait(`document.documentElement.lang === 'en'`)
    // Assert zero Chinese leaked in Deck topbar & host facts labels under English locale
    const enChromeHan = await evaluate(`(() => {
      const topbar = document.querySelector('.ic-deck-topbar')?.innerText || ''
      const factsHead = document.querySelector('.ic-deck-facts-top')?.innerText || ''
      const compareHead = document.querySelector('.ic-deck-compare-modes')?.innerText || ''
      return /\\p{Script=Han}/u.test(topbar + factsHead + compareHead)
    })()`)
    assert.equal(enChromeHan, false, 'English deck chrome must contain zero Chinese characters')
    await capture('07-desktop-stack-delivery-en-light')

    // Switch to dark theme (EN dark)
    await evaluate(`document.querySelector('[data-testid="topbar-theme"]').click()`)
    await wait(`document.documentElement.dataset.theme === 'dark'`)
    await capture('08-desktop-stack-delivery-en-dark')

    // Mobile 390×844 (EN light List mode)
    await evaluate(`document.querySelector('[data-testid="topbar-theme"]').click()`)
    await wait(`document.documentElement.dataset.theme === 'light'`)
    await evaluate(`document.querySelector('[data-testid="deck-mode-list"]').click()`)
    await wait(`!!document.querySelector('[data-testid="deck-list-view"]')`)
    await page.send('Emulation.setDeviceMetricsOverride', MOBILE)
    await wait(`window.innerWidth === 390`)
    await capture('11-mobile-390-list-en-light')

    // Switch back to ZH, mobile dark Delivery card + mobile light Decision card
    await evaluate(`localStorage.setItem('infinite-code:locale', 'zh')`)
    await evaluate(`document.querySelector('[data-testid="topbar-more"]')?.click()`)
    await wait(`!!document.querySelector('.ic-locale-toggle')`)
    await evaluate(`document.querySelector('.ic-locale-toggle').click()`)
    await wait(`document.documentElement.lang.startsWith('zh')`)
    await evaluate(`document.querySelector('[data-testid="topbar-more"]')?.click()`)
    await evaluate(`document.querySelector('[data-testid="topbar-theme"]')?.click()`)
    await wait(`document.documentElement.dataset.theme === 'dark'`)
    await evaluate(`document.querySelector('[data-testid="deck-list-open-' + ${q(deliveryCard.id)} + '"]').click()`)
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(deliveryCard.id)}`)
    await capture('10-mobile-390-stack-delivery-zh-dark')

    // Mobile 390 light Decision card
    await evaluate(`document.querySelector('[data-testid="deck-close-btn"]').click()`)
    await wait(`!document.querySelector('[data-testid="card-deck-stage"]')`)
    await evaluate(`document.querySelector('[data-testid="topbar-more"]')?.click()`)
    await evaluate(`document.querySelector('[data-testid="topbar-theme"]')?.click()`)
    await wait(`document.documentElement.dataset.theme === 'light'`)
    await dispatchShortcut('D', 'KeyD', { metaKey: true, shiftKey: true })
    await wait(`!!document.querySelector('[data-testid="deck-active-card"]')`)
    await evaluate(`document.querySelector('[data-testid="deck-dot-0"]')?.click()`)
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(multiCard.id)}`)
    await capture('09-mobile-390-stack-decision-zh-light')

    // Restore Desktop 1440, capture ZH dark Decision card, then switch back to ZH light for full interactive flow
    await page.send('Emulation.setDeviceMetricsOverride', DESKTOP)
    await wait(`window.innerWidth === 1440`)
    await evaluate(`document.querySelector('[data-testid="topbar-theme"]').click()`)
    await wait(`document.documentElement.dataset.theme === 'dark'`)
    await capture('06-desktop-stack-decision-zh-dark')
    await evaluate(`document.querySelector('[data-testid="topbar-theme"]').click()`)
    await wait(`document.documentElement.dataset.theme === 'light'`)

    // 5. Non-disruptive new card arrival while reading multiCard + #188 delta verification
    const fullBefore = calls.full
    const arrivalRes = await core.createCard({
      caller: 'chief',
      kind: 'decision',
      projectId: project.id,
      topicId: topic.id,
      title: '突发新决策卡（不应顶掉在读卡）',
      options: [{ id: 'ok', label: '收到' }],
    })
    const arrivedCard = arrivalRes.card
    await wait(`!!document.querySelector('[data-testid="deck-new-arrival-pill"]')`)
    assert.equal(
      await evaluate(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId`),
      multiCard.id,
      'newly arrived card must NOT displace the card currently being read',
    )
    assert.equal(calls.full, fullBefore, 'core.card.created must NOT trigger full get-state refetch (#188)')
    await evaluate(`document.querySelector('[data-testid="deck-arrival-dismiss"]').click()`)
    await wait(`!document.querySelector('[data-testid="deck-new-arrival-pill"]')`)

    // 6. Multi-question validation + Something else handwritten fallback + multi-select + bottom note
    await evaluate(`document.querySelector('[data-testid="deck-btn-submit"]').click()`)
    await wait(`!!document.querySelector('[data-testid="deck-q-error-q1"]') && !!document.querySelector('[data-testid="deck-q-error-q2"]')`)
    // Answer Q1 with inline "Something else" handwritten text
    await evaluate(`document.querySelector('[data-testid="deck-q-q1-other-toggle"]').click()`)
    await wait(`!!document.querySelector('[data-testid="deck-q-q1-custom-input"]')`)
    await evaluate(`(() => {
      const el = document.querySelector('[data-testid="deck-q-q1-custom-input"]')
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
      desc.set.call(el, '纯声明式 React 优先，后续按需评估静态图表')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    // Answer Q2 with multi-select (kbd + mobile)
    await evaluate(`document.querySelector('[data-testid="deck-opt-q2-kbd"]').click()`)
    await evaluate(`document.querySelector('[data-testid="deck-opt-q2-mobile"]').click()`)
    // Add unified bottom `anything to add?` note
    await evaluate(`(() => {
      const el = document.querySelector('[data-testid="deck-note-input"]')
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
      desc.set.call(el, '请优先保证手机端零横向溢出')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await evaluate(`document.querySelector('[data-testid="deck-btn-submit"]').click()`)
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId !== ${q(multiCard.id)}`)
    const resolvedMulti = db.getCard(multiCard.id)
    assert.equal(resolvedMulti.status, 'resolved')
    assert.equal(resolvedMulti.resolution.answers[0].customText, '纯声明式 React 优先，后续按需评估静态图表')
    assert.deepEqual(resolvedMulti.resolution.answers[1].optionIds, ['kbd', 'mobile'])
    assert.equal(resolvedMulti.resolution.note, '请优先保证手机端零横向溢出')

    // 7. Navigate with ⇧⌘] / ⇧⌘[ to quickCard, test in-card thread + stale offer_id 409 conflict + ⌘2 quick decide!
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(quickCard.id)}`)
    // Cycle next with ⇧⌘] and back with ⇧⌘[
    await dispatchShortcut(']', 'BracketRight', { metaKey: true, shiftKey: true })
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId !== ${q(quickCard.id)}`)
    await dispatchShortcut('[', 'BracketLeft', { metaKey: true, shiftKey: true })
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(quickCard.id)}`)

    // Ask a question in the in-card discussion thread via bottom `anything to add?` -> 卡内提问 (card MUST stay open!)
    await evaluate(`(() => {
      const el = document.querySelector('[data-testid="deck-note-input"]')
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
      desc.set.call(el, '立即清理会影响暂搁卡片草稿吗？')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await wait(`!document.querySelector('[data-testid="deck-thread-ask-from-note"]')?.disabled`)
    await evaluate(`document.querySelector('[data-testid="deck-thread-ask-from-note"]').click()`)
    await wait(`!!document.querySelector('[data-testid="deck-thread-panel"]') && document.querySelectorAll('[data-testid^="deck-thread-msg-"]').length >= 2`)
    assert.equal(db.getCard(quickCard.id).status, 'open', 'asking in card thread must keep card open')

    // Revise quickCard on backend (r1 -> r2, rotating offerId) while user is viewing r1!
    await core.createCard({
      caller: 'chief',
      cardId: quickCard.id,
      kind: 'decision',
      projectId: project.id,
      topicId: topic.id,
      title: '合入后是否自动清理旧草稿？（r2 补充影响说明）',
      summary: '已补充：仅清理终态卡片草稿，不影响暂搁卡片。',
      questions: quickCard.questions,
      reason: 'in_card_thread_clarification',
    })
    await wait(`!!document.querySelector('[data-testid="deck-stale-banner"]')`)
    // Put a note in bottom box and press ⌘2 while still pinned on stale r1 -> backend MUST return 409 CARD_STALE_OFFER!
    await evaluate(`(() => {
      const el = document.querySelector('[data-testid="deck-note-input"]')
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
      desc.set.call(el, '确认按 r2 立即清理')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await dispatchShortcut('2', 'Digit2', { metaKey: true })
    await wait(`!!document.querySelector('[data-testid="deck-conflict-banner"]')`)
    assert.equal(db.getCard(quickCard.id).status, 'open', 'stale offer submission must be rejected with 409')
    assert.equal(await evaluate(`document.querySelector('[data-testid="deck-note-input"]').value`), '确认按 r2 立即清理', 'note draft must be preserved after 409 conflict')
    await capture('05-desktop-stack-thread-conflict-zh-light')

    // Click "加载最新版本" -> now press ⌘2 -> quickCard resolves cleanly at r2 with option 2 + preserved note!
    await evaluate(`document.querySelector('[data-testid="deck-btn-reload-latest"]').click()`)
    await wait(`!document.querySelector('[data-testid="deck-conflict-banner"]') && document.querySelector('[data-testid="deck-card-revision"]')?.innerText === 'r2'`)
    await dispatchShortcut('2', 'Digit2', { metaKey: true })
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId !== ${q(quickCard.id)}`)
    const resolvedQuick = db.getCard(quickCard.id)
    assert.equal(resolvedQuick.status, 'resolved')
    assert.equal(resolvedQuick.resolution.optionId, 'immediate')
    assert.equal(resolvedQuick.resolution.note, '确认按 r2 立即清理')

    // 8. Test Put aside -> switch to Put aside tab -> Reopen -> Decline with reason -> verify in Closed tab!
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(escapeCard.id)} && !!document.querySelector('[data-testid="deck-btn-put-aside"]:not([disabled])')`)
    await evaluate(`document.querySelector('[data-testid="deck-btn-put-aside"]').click()`)
    await wait(`document.querySelector('[data-testid="deck-count-put-aside"]')?.innerText === '1'`)
    assert.equal(db.getCard(escapeCard.id).status, 'put_aside')

    await evaluate(`document.querySelector('[data-testid="deck-tab-put-aside"]').click()`)
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(escapeCard.id)} && !!document.querySelector('[data-testid="deck-btn-reopen"]:not([disabled])')`)
    await evaluate(`document.querySelector('[data-testid="deck-btn-reopen"]').click()`)
    await wait(`document.querySelector('[data-testid="deck-count-put-aside"]')?.innerText === '0'`)
    assert.equal(db.getCard(escapeCard.id).status, 'open')

    await evaluate(`document.querySelector('[data-testid="deck-tab-open"]').click()`)
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(escapeCard.id)} && !!document.querySelector('[data-testid="deck-btn-decline"]:not([disabled])')`)
    await evaluate(`document.querySelector('[data-testid="deck-btn-decline"]').click()`)
    await wait(`!!document.querySelector('[data-testid="deck-decline-reason-input"]')`)
    await evaluate(`(() => {
      const el = document.querySelector('[data-testid="deck-decline-reason-input"]')
      const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
      desc.set.call(el, '本期保持现有克制动效')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await evaluate(`document.querySelector('[data-testid="deck-btn-decline-confirm"]').click()`)
    await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId !== ${q(escapeCard.id)}`)
    const declinedEscape = db.getCard(escapeCard.id)
    assert.equal(declinedEscape.status, 'declined')
    assert.equal(declinedEscape.resolution.declinedReason, '本期保持现有克制动效')

    // Verify closed tab shows resolved & declined cards
    await evaluate(`document.querySelector('[data-testid="deck-tab-closed"]').click()`)
    await wait(`!!document.querySelector('[data-testid="deck-resolution-summary"]')`)
    assert.equal(await evaluate(`document.querySelectorAll('[data-testid="deck-active-card"]').length`), 1)
    assert.ok(arrivedCard.id)

    if (evidence) {
      writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    await core.dispose()
    runtime.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
