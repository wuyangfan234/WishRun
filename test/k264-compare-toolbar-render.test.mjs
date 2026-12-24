// @tier render @area cards
// IC_K264_CAPTURE=before|after node scripts/run-tests.mjs test/k264-compare-toolbar-render.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const captureRole = String(process.env.IC_K264_CAPTURE || '')
assert.ok(['', 'before', 'after'].includes(captureRole), 'IC_K264_CAPTURE must be before or after')
const enhanced = captureRole !== 'before'
const evidence = captureRole && evidenceOut('k264-ui')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function makeSolidPng(width, height, [red, green, blue]) {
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
  const row = Buffer.alloc(1 + width * 4)
  for (let x = 0; x < width; x += 1) {
    const offset = 1 + x * 4
    row[offset] = red
    row[offset + 1] = green
    row[offset + 2] = blue
    row[offset + 3] = 255
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function seedAttachment(db, dataDir, id, originalName, buf) {
  const dir = join(dataDir, 'attachments')
  mkdirSync(dir, { recursive: true })
  const relPath = `${id}-${originalName}`
  writeFileSync(join(dir, relPath), buf)
  return db.createAttachment({
    id,
    originalName,
    mime: 'image/png',
    size: buf.length,
    sha256: createHash('sha256').update(buf).update(id).digest('hex'),
    width: 480,
    height: 260,
    relPath,
    scope: 'todo',
  })
}

const TOOLTIPS = {
  zh: {
    sbs: '左右并排查看改前与改后',
    slider: '拖动分割线核对同一位置的差异',
    toggle: '单张查看，切换改前与改后',
  },
  en: {
    sbs: 'View before and after side by side',
    slider: 'Drag the divider to compare the same area',
    toggle: 'View one image and switch between before and after',
  },
}

renderTest('#264 真渲染：许愿台对比工具条选中指示条、三模式 tooltip、键盘与触摸热区（中英明暗）', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k264-render-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  let web, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  const runtime = createSessionRuntime({
    dataDir,
    log: quiet,
    adapter: {
      onUpdate: () => () => {},
      createSession: async ({ sessionId }) => ({ sessionId }),
      prompt: () => new Promise(() => {}),
      cancel: async () => ({ ok: true }),
      close: async () => {},
    },
  })
  const core = createOrchestrator({
    dataDir,
    workspaceDir: join(root, 'ws'),
    runtime,
    startupRecovery: false,
    drainOnStartup: false,
    log: quiet,
    emitEvent(type, data) { web?.broadcast({ type, data }) },
  })
  const report = { scenarios: [], checks: [] }

  try {
    await core.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })
    const project = db.createProject({ name: '对比工具条演示', displayName: '对比工具条演示', autoDispatch: false })
    const topic = db.createTopic({ projectId: project.id, title: '许愿台对比模式验收', autopilot: false })
    const todo = db.createTodo({ projectId: project.id, topicId: topic.id, title: '对比工具条选中态与提示', kind: 'code' })
    seedAttachment(db, dataDir, 'att-k264-before', 'before.png', makeSolidPng(480, 260, [215, 222, 232]))
    seedAttachment(db, dataDir, 'att-k264-after', 'after.png', makeSolidPng(480, 260, [74, 170, 137]))
    db.saveDocument({
      projectId: project.id,
      topicId: topic.id,
      todoId: todo.id,
      kind: 'report',
      title: '对比工具条视觉证据',
      content: '![改前](/api/attachments/att-k264-before)\n![改后](/api/attachments/att-k264-after)',
    })
    const { card } = await core.createCard({
      caller: 'chief',
      kind: 'delivery',
      projectId: project.id,
      topicId: topic.id,
      todoId: todo.id,
      title: '对比工具条体验微调',
      summary: '核对选中态、模式说明和键盘操作。',
      evidence: [{
        kind: 'before_after',
        label: '界面改动前后对照',
        caption: '真实渲染对比图',
        before: { kind: 'attachment', attachmentId: 'att-k264-before' },
        after: { kind: 'attachment', attachmentId: 'att-k264-after' },
      }],
      actions: [{ id: 'acknowledge', label: '确认' }],
    })

    web = createStandaloneServer({ core, runtime })
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.pageErrors = [];
      addEventListener('error', e => window.pageErrors.push(String(e.message || e)));
      addEventListener('unhandledrejection', e => window.pageErrors.push(String(e.reason?.message || e.reason || 'rejection')));
      localStorage.setItem('infinite-code:palette', 'moon');
    ` })
    const wait = expr => waitFor(() => evaluate(expr), 15000, expr)
    const q = JSON.stringify

    const setViewport = async (width, height, mobile = false) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile })
      await settleFrames(evaluate, 2)
    }
    const loadCard = async ({ theme, lang }) => {
      await evaluate(`(() => {
        localStorage.setItem('infinite-code:locale', ${q(lang)});
        localStorage.setItem('infinite-code:theme', ${q(theme)});
        return true;
      })()`).catch(() => {})
      await send('Page.navigate', { url: `${base}/?theme=${theme}&welcome=0&card=${encodeURIComponent(card.id)}` })
      await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${q(card.id)} && document.documentElement.dataset.theme === ${q(theme)} && document.documentElement.lang.startsWith(${q(lang)})`)
      await wait(`Array.from(document.querySelectorAll('.ic-deck-shot-img')).length === 2 && Array.from(document.querySelectorAll('.ic-deck-shot-img')).every(img => img.complete && img.naturalWidth > 0)`)
      await waitCssSettled(evaluate, '[data-testid="deck-active-card"]')
    }
    const parkMouse = () => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
    const buttonMetrics = () => evaluate(`(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--accent-block)';
      probe.style.position = 'fixed';
      probe.style.visibility = 'hidden';
      document.body.appendChild(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      return ['sbs', 'slider', 'toggle'].map(mode => {
        const btn = document.querySelector('[data-testid="compare-mode-' + mode + '"]');
        const r = btn.getBoundingClientRect();
        const after = getComputedStyle(btn, '::after');
        const tip = btn.querySelector('[role="tooltip"]');
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          mode,
          selected: btn.getAttribute('aria-selected'),
          role: btn.getAttribute('role'),
          testId: btn.dataset.testid,
          width: r.width,
          height: r.height,
          minHeight: parseFloat(getComputedStyle(btn).minHeight) || 0,
          left: r.left,
          right: r.right,
          hit: Boolean(hit && btn.contains(hit)),
          indicatorContent: after.content,
          indicatorHeight: parseFloat(after.height) || 0,
          indicatorBottom: parseFloat(after.bottom),
          indicatorColor: after.backgroundColor,
          accent,
          describedBy: btn.getAttribute('aria-describedby') || '',
          tooltipId: tip?.id || '',
          tooltipText: tip?.textContent || '',
          tooltipVisibility: tip ? getComputedStyle(tip).visibility : '',
          tooltipOpacity: tip ? getComputedStyle(tip).opacity : '',
        };
      });
    })()`)
    const assertIndicator = async (selectedMode, lang) => {
      const metrics = await buttonMetrics()
      for (const item of metrics) {
        assert.equal(item.role, 'tab')
        assert.equal(item.testId, `compare-mode-${item.mode}`)
        assert.equal(item.hit, true, `${item.mode}: pointer hit target retained`)
        assert.equal(item.selected, String(item.mode === selectedMode))
        assert.equal(item.tooltipText, TOOLTIPS[lang][item.mode])
        assert.ok(item.describedBy.split(/\s+/).includes(item.tooltipId), `${item.mode}: tooltip linked with aria-describedby`)
        if (item.mode === selectedMode) {
          assert.notEqual(item.indicatorContent, 'none')
          assert.ok(item.indicatorHeight >= 2, `${item.mode}: visible accent indicator`)
          assert.equal(item.indicatorColor, item.accent, `${item.mode}: pure accent token`)
          assert.ok(item.indicatorBottom >= 0 && item.indicatorBottom <= 3)
        } else {
          assert.equal(item.indicatorContent, 'none')
        }
      }
      report.checks.push({ type: 'indicator-and-tooltips', selectedMode, lang, metrics })
      return metrics
    }
    const assertTooltipContained = async mode => {
      const bounds = await evaluate(`(() => {
        const tip = document.querySelector('[data-testid="compare-mode-${mode}"] [role="tooltip"]');
        const card = document.querySelector('.ic-deck-compare-card');
        const t = tip.getBoundingClientRect();
        const c = card.getBoundingClientRect();
        return { left: t.left, right: t.right, top: t.top, bottom: t.bottom, cardLeft: c.left, cardRight: c.right, viewportWidth: window.innerWidth, text: tip.textContent, visibility: getComputedStyle(tip).visibility };
      })()`)
      assert.equal(bounds.visibility, 'visible')
      assert.equal(bounds.text, TOOLTIPS[await evaluate(`document.documentElement.lang.startsWith('en') ? 'en' : 'zh'`)][mode])
      assert.ok(bounds.left >= bounds.cardLeft - 1 && bounds.right <= bounds.cardRight + 1, `${mode}: tooltip clipped by compare card ${JSON.stringify(bounds)}`)
      assert.ok(bounds.left >= 0 && bounds.right <= bounds.viewportWidth, `${mode}: tooltip outside viewport`)
      assert.ok(bounds.top >= 0 && bounds.bottom > bounds.top)
    }
    const capture = async (fileName, label) => {
      await settleFrames(evaluate, 2)
      const metrics = await evaluate(`(() => {
        return {
          theme: document.documentElement.dataset.theme || '',
          lang: document.documentElement.lang || '',
          width: window.innerWidth,
          height: window.innerHeight,
          docOverflow: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
          iframes: document.querySelectorAll('iframe').length,
          errors: [...(window.pageErrors || [])],
        };
      })()`)
      assert.ok(metrics && Array.isArray(metrics.errors), `${fileName}: invalid metrics ${JSON.stringify(metrics)}`)
      assert.equal(metrics.errors.length, 0, `${fileName}: ${JSON.stringify(metrics.errors)}`)
      assert.equal(metrics.iframes, 0)
      assert.ok(metrics.docOverflow <= 1, `${fileName}: horizontal overflow ${metrics.docOverflow}`)
      report.scenarios.push({ fileName, label, ...metrics })
      if (evidence) {
        mkdirSync(evidence, { recursive: true })
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(evidence, fileName), Buffer.from(data, 'base64'))
      }
    }
    const press = async (key, code, virtualKey) => {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey, ...(key === 'Enter' ? { text: '\r' } : {}) })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey })
    }

    await setViewport(1440, 900)
    await loadCard({ theme: 'light', lang: 'zh' })
    if (enhanced) await assertIndicator('sbs', 'zh')
    await evaluate(`document.querySelector('[data-testid="compare-mode-sbs"]').focus(); true`)
    await press('Enter', 'Enter', 13)
    if (enhanced) await wait(`document.activeElement?.dataset.testid === 'compare-mode-sbs' && getComputedStyle(document.querySelector('[data-testid="compare-mode-sbs"] [role="tooltip"]')).visibility === 'visible' && getComputedStyle(document.querySelector('[data-testid="compare-mode-sbs"] [role="tooltip"]')).opacity === '1'`)
    if (enhanced) await assertTooltipContained('sbs')
    await capture(`01-${captureRole || 'after'}-toolbar-sbs-zh-light.png`, `${captureRole || 'after'}：中文亮色并排模式选中态与用途提示`)

    await evaluate(`document.querySelector('[data-testid="compare-mode-sbs"]').focus(); true`)
    await press('Tab', 'Tab', 9)
    await wait(`document.activeElement?.dataset.testid === 'compare-mode-slider'`)
    await press('Enter', 'Enter', 13)
    await wait(`!!document.querySelector('[data-testid="compare-view-slider"]') && document.querySelector('[data-testid="compare-mode-slider"]')?.getAttribute('aria-selected') === 'true'`)
    if (enhanced) {
      await assertIndicator('slider', 'zh')
      await wait(`getComputedStyle(document.querySelector('[data-testid="compare-mode-slider"] [role="tooltip"]')).visibility === 'visible'`)
    }

    await evaluate(`document.querySelector('[data-testid="compare-mode-toggle"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-view-toggle"]') && document.querySelector('[data-testid="compare-mode-toggle"]')?.getAttribute('aria-selected') === 'true'`)
    if (enhanced) await assertIndicator('toggle', 'zh')
    await evaluate(`document.querySelector('[data-testid="compare-toggle-before"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-toggle-img-before"]')`)
    await evaluate(`document.querySelector('[data-testid="compare-toggle-after"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-toggle-img-after"]')`)
    await evaluate(`document.querySelector('[data-testid="compare-mode-toggle"]').focus(); true`)
    await press('Enter', 'Enter', 13)
    if (enhanced) await wait(`document.activeElement?.dataset.testid === 'compare-mode-toggle' && getComputedStyle(document.querySelector('[data-testid="compare-mode-toggle"] [role="tooltip"]')).visibility === 'visible'`)
    if (enhanced) await assertTooltipContained('toggle')
    if (captureRole === 'after') await capture('03-after-toolbar-toggle-tooltip-zh-light.png', '改后：切换对比模式的底部指示条与键盘可达提示')

    await loadCard({ theme: 'dark', lang: 'en' })
    await evaluate(`document.querySelector('[data-testid="compare-mode-slider"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-view-slider"]')`)
    if (enhanced) await assertIndicator('slider', 'en')
    await evaluate(`document.querySelector('[data-testid="compare-mode-slider"]').focus(); true`)
    await press('Enter', 'Enter', 13)
    if (enhanced) await wait(`document.activeElement?.dataset.testid === 'compare-mode-slider' && getComputedStyle(document.querySelector('[data-testid="compare-mode-slider"] [role="tooltip"]')).visibility === 'visible'`)
    if (enhanced) await assertTooltipContained('slider')
    await capture(`02-${captureRole || 'after'}-toolbar-slider-en-dark.png`, `${captureRole || 'after'}：英文暗色卷帘模式选中态与用途提示`)

    await parkMouse()
    await setViewport(390, 844, true)
    await loadCard({ theme: 'light', lang: 'zh' })
    await wait(`window.innerWidth === 390`)
    const mobileMetrics = await buttonMetrics()
    for (const item of mobileMetrics) {
      assert.ok(item.minHeight >= 36 && item.height >= 34, `${item.mode}: mobile touch target ${item.height}px / min ${item.minHeight}px`)
      assert.equal(item.hit, true)
      assert.ok(item.left >= 0 && item.right <= 390, `${item.mode}: inside mobile viewport`)
    }
    report.checks.push({ type: 'mobile-touch-targets', metrics: mobileMetrics })
    if (enhanced) await assertIndicator('sbs', 'zh')
    if (captureRole === 'after') await capture('04-after-mobile-390-zh-light.png', '改后：390px 窄屏触摸热区与工具条布局')

    if (captureRole === 'after') {
      await setViewport(1280, 720)
      const flowHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif}
        body{margin:0;padding:32px 38px;background:#f7f8f4;color:#1b2321}
        h1{margin:0 0 7px;font-size:25px;letter-spacing:-.02em}.sub{margin:0 0 24px;color:#51605b;font-size:14px}
        .flow{display:grid;grid-template-columns:1fr 42px 1fr 42px 1fr;gap:10px;align-items:center}
        .state{min-height:240px;padding:18px;background:#fff;border:1.5px solid #cfd9d4;border-radius:14px;position:relative}
        .state.active{border-color:#5b5bd6;background:#f5f5ff}.step{font-size:11px;font-weight:700;color:#5b5bd6;letter-spacing:.06em}
        h2{margin:8px 0 10px;font-size:18px}.desc{margin:0 0 18px;color:#42524d;font-size:13px;line-height:1.55}
        .tabs{display:flex;gap:4px;padding:4px;background:#eef0f3;border:1px solid #d7dbe2;border-radius:8px}
        .tab{flex:1;padding:8px 3px;text-align:center;border-radius:5px;color:#59616c;font-size:11px;position:relative;white-space:nowrap}
        .tab.on{background:#fff;color:#20242b;box-shadow:0 1px 3px #c6cbd3}.tab.on:after{content:"";position:absolute;left:7px;right:7px;bottom:2px;height:3px;border-radius:99px;background:#5b5bd6}
        .tip{margin-top:14px;padding:8px 10px;border:1px solid #d7dbe2;border-radius:8px;background:#fff;box-shadow:0 8px 22px #dfe2e7;font-size:12px;text-align:center}
        .arrow{text-align:center;color:#5b5bd6;font-size:26px;font-weight:700}.compare{margin-top:24px;display:grid;grid-template-columns:1fr 1fr;gap:18px}
        .box{padding:15px 18px;border:1.5px solid #d8dedc;border-radius:14px;background:#fff}.box.after{border-color:#5b5bd6;background:#f5f5ff}
        .box h3{margin:0 0 7px;font-size:15px}.box p{margin:0;color:#42524d;font-size:13px;line-height:1.6}
      </style></head><body>
        <h1>WishRun #264 对比模式切换状态图</h1><p class="sub">选中模式获得底部 accent 指示条；悬停或键盘聚焦显示对应用途提示，三种模式的内容切换逻辑保持不变。</p>
        <div class="flow">
          <section class="state active"><span class="step">STATE 01 · 默认</span><h2>并排对比</h2><p class="desc">改前与改后同时呈现，适合先扫整体差异。</p><div class="tabs"><span class="tab on">并排对比</span><span class="tab">滑动卷帘</span><span class="tab">切换对比</span></div><div class="tip">左右并排查看改前与改后</div></section>
          <div class="arrow">→</div>
          <section class="state active"><span class="step">STATE 02 · 点击 / Enter</span><h2>滑动卷帘</h2><p class="desc">拖动分割线，在同一位置核对前后差异。</p><div class="tabs"><span class="tab">并排对比</span><span class="tab on">滑动卷帘</span><span class="tab">切换对比</span></div><div class="tip">拖动分割线核对同一位置的差异</div></section>
          <div class="arrow">→</div>
          <section class="state active"><span class="step">STATE 03 · 点击 / Enter</span><h2>切换对比</h2><p class="desc">单张查看，再通过改前 / 改后按钮切换。</p><div class="tabs"><span class="tab">并排对比</span><span class="tab">滑动卷帘</span><span class="tab on">切换对比</span></div><div class="tip">单张查看，切换改前与改后</div></section>
        </div>
        <div class="compare"><div class="box"><h3>改前</h3><p>选中态只有浅色底与文字变化；按钮缺少模式用途说明，首次使用时需要自行尝试。</p></div><div class="box after"><h3>改后</h3><p>3px accent 底部指示条强化当前模式；三个按钮均有中英提示，aria-selected、data-testid 与键盘操作保留。</p></div></div>
      </body></html>`
      await send('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(flowHtml)}` })
      await settleFrames(evaluate, 3)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, '05-flow-compare-mode-state.png'), Buffer.from(data, 'base64'))
    }

    if (evidence) {
      const fileName = captureRole === 'after' ? 'report.json' : 'report-before.json'
      const manifest = captureRole === 'after' ? {
        generatedAt: new Date().toISOString(),
        task: '#264',
        scope: 'wish-desk-compare-toolbar-selection-and-tooltips',
        pairs: [
          { before: '01-before-toolbar-sbs-zh-light.png', after: '01-after-toolbar-sbs-zh-light.png', label: '并排对比选中态与 tooltip（中文亮色）', order: 1 },
          { before: '02-before-toolbar-slider-en-dark.png', after: '02-after-toolbar-slider-en-dark.png', label: 'Curtain slider selection and tooltip (English dark)', order: 2 },
        ],
        shots: [
          { fileName: '03-after-toolbar-toggle-tooltip-zh-light.png', label: '切换对比选中态与 tooltip（中文亮色）', order: 3 },
          { fileName: '04-after-mobile-390-zh-light.png', label: '390px 窄屏布局与触摸热区', order: 4 },
          { fileName: '05-flow-compare-mode-state.png', label: '三种对比模式切换状态图与改前改后说明', order: 5 },
        ],
        scenarios: report.scenarios,
        checks: report.checks,
        interactions: ['Tab 聚焦滑动卷帘，Enter 激活', '三种模式选中指示条均使用 accent token', '悬停与键盘聚焦显示对应 tooltip', '390px 窄屏按钮高度不低于 36px'],
      } : { scenarios: report.scenarios }
      writeFileSync(join(evidence, fileName), `${JSON.stringify(manifest, null, 2)}\n`)
    }
  } finally {
    unwatch()
    page?.close?.()
    await stop(browser?.proc)
    await web?.close?.()
    await core.dispose()
    runtime.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
