// @tier render @area topics
// #333 Real Chromium render of `wishrun-visual` blocks inside the chief chat, at 1200px and 390px, light and dark:
//  - bar lengths and line heights are proportional to the data, nothing leaves the bubble, no label covers another
//  - all five step states, the invalid-block fallback and a half-streamed block (still an ordinary code block)
//  - the length badge counts prose only; a reply stored before `proseChars` existed keeps its old number
//  - #371: past the limit the badge keeps its normal words and colours, only `data-over` tells the two apart
//  - text contrast >= 4.5 on every palette, also for a block pasted into the accent-filled user bubble
//  - hostile strings run nothing and load nothing
// IC_K333_EVIDENCE=1 writes after-*.png to evidence/k333-visual/; IC_K333_BASELINE_DIST=<web/dist of the base commit>
// adds before-*.png of the same messages in the old UI (see evidence/k333-visual/capture.mjs). The dashed frames and
// numbers in those images are drawn by this file, they are not part of the product.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { buildReplyLengthMeta, countReplyChars } from '../src/shared/reply-length.mjs'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { settleFrames } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidenceDir = process.env.IC_K333_EVIDENCE === '1' ? evidenceOut('k333-visual') : ''
const baselineDist = process.env.IC_K333_BASELINE_DIST || ''
const LIMIT = 400

// ── fictional replies ────────────────────────────────────────────────────────────────────────────────────────────────
const fence = body => `\`\`\`wishrun-visual\n${typeof body === 'string' ? body : JSON.stringify(body)}\n\`\`\``
const GATE = [['#911', 441], ['#912', 468], ['#913', 512], ['#914', 530], ['#915', 645], ['#916', 402], ['#917', 288], ['#918', 217]]
const SIZE = [['看板', -38], ['话题', 12], ['知识库', -7], ['设置', 0], ['图标', 21]]
const STAGE = [['排队', 3.2, 1.1], ['构建', 26.5, 20.3], ['门禁', 7.4, 3.6], ['审查', 6.1, 5.4]]
const WEEK = [['12-15', 21.4, 6.2], ['12-16', 24, 5.8], ['12-17', 19.7, 7.1], ['12-18', 18.2, 6.6], ['12-19', 22.9, 5.1], ['12-20', 17.5, 4.9], ['12-21', 16.8, 5.3]]
const STATUSES = ['done', 'doing', 'todo', 'blocked', 'failed']

const lineBlock = { v: 1, type: 'line', title: '最近 8 次全量门禁耗时', summary: '#916 启用多槽并发后持续下降，最近一次 217 秒，约为峰值的三分之一', unit: '秒', asOf: '2026-12-21 20:00', series: [{ name: '耗时', points: GATE }] }
const sizeBlock = { v: 1, type: 'bar', title: '重构后各模块体积变化', summary: '看板减少最多，图标增加最多', unit: 'KB', series: [{ name: '变化', points: SIZE }] }
const stageBlock = { v: 1, type: 'bar', title: '各阶段耗时中位数', summary: '四个阶段都比上月短，构建降得最多', unit: '分钟', series: [{ name: '11 月', points: STAGE.map(([l, a]) => [l, a]) }, { name: '12 月', points: STAGE.map(([l, , b]) => [l, b]) }] }
const weekBlock = { v: 1, type: 'line', title: '本周构建与审查耗时', summary: '构建从 21.4 分钟降到 16.8 分钟，审查基本持平', unit: '分钟', asOf: '2026-12-21 23:00', series: [{ name: '构建', points: WEEK.map(([l, a]) => [l, a]) }, { name: '审查', points: WEEK.map(([l, , b]) => [l, b]) }] }
const stepsBlock = { v: 1, type: 'steps', title: '示例发布流程 v1.8', summary: '签名公证进行中，安装包校验未通过，公告在等文案', asOf: '2026-12-21 22:10', steps: [
  { label: '全量门禁', status: 'done', note: 'rc=0，用时 217 秒' }, { label: '签名公证', status: 'doing' }, { label: '灰度 10%', status: 'todo' },
  { label: '发布公告', status: 'blocked', note: '等市场确认文案，确认后才能排期' }, { label: '安装包校验', status: 'failed', note: '校验和不一致，需要重新打包' },
] }
const compareBlock = { v: 1, type: 'compare', title: '通知方案', summary: '长连接最合适：可靠性够用，3 天能完成', options: [{ name: '轮询', cost: '1 天' }, { name: '长连接', cost: '3 天' }] }

const SCENES = {
  charts: [
    { id: 'c-user', role: 'user', content: '最近门禁变快了吗？顺便看看重构后的体积和各阶段耗时。' },
    { id: 'c-line', content: `门禁从 #916 开始明显变快，最近一次 217 秒，比最慢的 #915 少了 428 秒。\n\n${fence(lineBlock)}\n\n图里看不出来的一点：#911 到 #915 是逐次变慢的，说明用例在增加，提速的余量会被慢慢吃掉。下一步先观察三天，稳定后再关闭旧的串行模式。` },
    { id: 'c-size', content: `整体变小了。\n\n${fence(sizeBlock)}` },
    { id: 'c-stage', content: `和上月相比每个阶段都更短。\n\n${fence(stageBlock)}` },
    { id: 'c-week', content: `构建在变快，审查变化不大。\n\n${fence(weekBlock)}` },
  ],
  steps: [
    { id: 's-user', role: 'user', content: '发布走到哪一步了？' },
    { id: 's-steps', content: `卡在安装包校验和公告文案。\n\n${fence(stepsBlock)}` },
    { id: 's-invalid', content: `先看结论。\n\n${fence(compareBlock)}` },
    { id: 's-broken', content: `这一段的数据没有写完整。\n\n${fence('{"v":1,"type":"bar","title":"写坏的块",')}` },
    { id: 's-half', content: '正在生成图表。\n\n```wishrun-visual\n{"v":1,"type":"bar","title":"还没写完",' },
    { id: 's-over', content: `${'这段正文本身就很长，超过了设置的上限，徽标只写字数，不再提示。'.repeat(15)}\n\n${fence(sizeBlock)}` },
  ],
}
const HOSTILE = '<img src="https://evil.example/x.png" onerror="window.__pwned=1"><script>window.__pwned=1</script>'
const HOSTILE_MSGS = [
  { id: 'h-bar', content: fence({ v: 1, type: 'bar', title: HOSTILE, summary: '[点我](javascript:window.__pwned=1)', unit: '"><b onclick=1>', series: [{ name: HOSTILE, points: [[HOSTILE, 1], ['很长的标签'.repeat(20), 1e15]] }] }) },
  { id: 'h-line', content: fence({ v: 1, type: 'line', title: '极值', summary: HOSTILE, series: [{ name: 'a', points: [['x'.repeat(120), Number.MAX_VALUE], ['y', -Number.MAX_VALUE]] }] }) },
  { id: 'h-steps', content: fence({ v: 1, type: 'steps', title: '步骤', summary: 's', steps: [{ label: HOSTILE, status: 'done', note: 'W'.repeat(120) }] }) },
  { id: 'h-bad', content: fence(`${HOSTILE}{"summary":"${HOSTILE.replaceAll('"', '\\"')}"`) },
]
const LONG_LABELS = Array.from({ length: 9 }, (_, i) => [`2026-12-${10 + i} 20:00 第 ${i} 轮`, 100 + i * 10])
const WIDE_MSGS = [
  { id: 'w-line', content: fence(lineBlock) },
  { id: 'w-rise', content: fence({ v: 1, type: 'line', title: '上升', summary: '首点最低', series: [{ name: 'a', points: LONG_LABELS }] }) },
  { id: 'w-two', content: fence({ v: 1, type: 'line', title: '两点', summary: '两个长标签', series: [{ name: 'a', points: LONG_LABELS.slice(0, 2) }] }) },
  { id: 'w-size', content: fence(sizeBlock) },
  { id: 'w-stage', content: fence(stageBlock) },
  { id: 'w-long', content: fence({ v: 1, type: 'bar', title: '长标签', summary: '标签折行', series: [{ name: 'a', points: LONG_LABELS.slice(0, 3) }] }) },
  { id: 'w-near', content: fence({ v: 1, type: 'line', title: '相邻浮点数', summary: '两点只差最后一位', series: [{ name: 'a', points: [['甲', 0.3], ['乙', 0.30000000000000004]] }] }) },
  { id: 'w-gap', content: fence({ v: 1, type: 'line', title: '缺点的三条线', summary: '丙从周一升到周三', series: [
    { name: '甲', points: [['周一', 4], ['周三', 6]] }, { name: '乙', points: [['周二', 7], ['周三', 5]] }, { name: '丙', points: [['周一', 1], ['周二', 2], ['周三', 3]] },
  ] }) },
]
/** What the kernel stored on a reply before #333. */
const legacyMeta = text => { const charCount = countReplyChars(text); return { charCount, replyLimit: LIMIT, overLength: charCount > LIMIT, docRefs: [] } }

// ── in-page helpers ──────────────────────────────────────────────────────────────────────────────────────────────────
function pageHelpers() {
  window.__errors = []
  addEventListener('error', e => window.__errors.push(String(e.message || e)))
  addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.message || e.reason)))
  const box = el => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height } }
  const rgba = value => {
    const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    c.clearRect(0, 0, 1, 1); c.fillStyle = value; c.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = c.getImageData(0, 0, 1, 1).data
    return [r, g, b, a / 255]
  }
  const backdrop = el => {
    const layers = []
    for (let n = el; n; n = n.parentElement) { const c = rgba(getComputedStyle(n).backgroundColor); if (c[3] > 0) layers.push(c); if (c[3] === 1) break }
    let out = [255, 255, 255]
    for (const [r, g, b, a] of layers.reverse()) out = [r, g, b].map((v, i) => v * a + out[i] * (1 - a))
    return out
  }
  const lum = rgb => { const [r, g, b] = rgb.map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
  const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
  const textNodes = root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const list = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue.trim() && !n.parentElement.closest('.ic-sr-only')) list.push(n)
    return list
  }
  const inked = node => { const range = document.createRange(); range.selectNodeContents(node); return [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0) }
  const badgeLook = el => { const s = getComputedStyle(el); return { cls: el.className, color: s.color, background: s.backgroundColor, border: s.borderTopWidth, padding: s.paddingLeft, weight: s.fontWeight } }
  window.k333 = {
    /** Lowest text contrast inside `selector`, with the text that has it. */
    minContrast(selector) {
      let worst = { ratio: 99, text: '' }
      for (const el of document.querySelectorAll(selector)) {
        for (const node of textNodes(el)) {
          if (!inked(node).length) continue
          const ratio = contrast(rgba(getComputedStyle(node.parentElement).color).slice(0, 3), backdrop(node.parentElement))
          if (ratio < worst.ratio) worst = { ratio, text: node.nodeValue.trim().slice(0, 40), cls: node.parentElement.className }
        }
      }
      return worst
    },
    message(id) {
      const msg = document.querySelector(`[data-chat-id="${id}"]`)
      const bubble = msg.querySelector('.ic-msg-bubble')
      const figure = msg.querySelector('.ic-viz')
      const badge = msg.querySelector('[data-testid="msg-length"]')
      const out = { bubble: box(bubble), figure: figure && box(figure), badge: badge && { text: badge.textContent, over: badge.dataset.over, title: badge.title, look: badgeLook(badge) }, plainCode: msg.querySelectorAll('.ic-md > .ic-md-codeblock').length }
      if (!figure) return out
      out.type = figure.dataset.type || ''
      out.reason = figure.dataset.reason || ''
      out.summary = figure.querySelector('[data-testid="visual-block-summary"]')?.textContent || ''
      // Text that leaves the block. Cells inside a scroller or an ellipsis box are cut there on purpose.
      out.escaped = textNodes(figure).filter(n => !n.parentElement.closest('.ic-viz-table-wrap, .ic-md-codeblock, .ic-viz-xaxis'))
        .flatMap(n => inked(n).filter(r => r.left < out.figure.l - 0.5 || r.right > out.figure.r + 0.5 || r.bottom > out.figure.b + 0.5).map(() => n.nodeValue.slice(0, 30)))
      out.rows = [...figure.querySelectorAll('.ic-viz-bars li')].map(li => {
        const tracks = [...li.querySelectorAll('.ic-viz-track')]
        const values = [...li.querySelectorAll('.ic-viz-bar-value')]
        return {
          label: box(li.querySelector('.ic-viz-bar-label')),
          bars: tracks.map((track, i) => {
            const fill = track.querySelector('.ic-viz-fill')
            return { track: box(track), fill: fill && box(fill), color: fill && getComputedStyle(fill).backgroundColor, value: box(values[i]), text: values[i].lastChild.textContent }
          }),
        }
      })
      const plot = figure.querySelector('.ic-viz-plot')
      if (plot) {
        out.plot = box(plot)
        out.caption = box(figure.querySelector('figcaption'))
        out.dots = [...plot.querySelectorAll('.ic-viz-dot')].map(d => { const b = box(d); return { x: (b.l + b.r) / 2, y: (b.t + b.b) / 2, series: /is-s\d/.exec(d.className)[0], title: d.title } })
        out.ends = [...plot.querySelectorAll('.ic-viz-end')].map(e => ({ ...box(e), text: e.textContent }))
        out.xlabels = [...figure.querySelectorAll('.ic-viz-xaxis span')].filter(s => getComputedStyle(s).display !== 'none').map(s => ({ ...box(s), text: s.textContent }))
        out.paths = figure.querySelectorAll('.ic-viz-path').length
      }
      out.steps = [...figure.querySelectorAll('.ic-viz-steps li')].map(li => {
        const icon = li.querySelector('.ic-viz-step-icon')
        return { status: li.dataset.status, word: li.querySelector('.ic-viz-step-status').textContent, icon: box(icon), pill: box(li.querySelector('.ic-viz-step-status')), label: inked(textNodes(li.querySelector('.ic-viz-step-label'))[0]).at(-1).right, ink: getComputedStyle(icon).color, border: getComputedStyle(icon).borderTopStyle }
      })
      return out
    },
    page: () => ({
      errors: window.__errors, pwned: window.__pwned,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      streamOverflowX: (el => el.scrollWidth - el.clientWidth)(document.querySelector('.ic-chat-messages')),
      foreign: performance.getEntriesByType('resource').map(e => e.name).filter(u => /^https?:/.test(u) && !u.startsWith(location.origin)),
      viz: document.querySelectorAll('.ic-viz').length,
    }),
    /** Evidence only: numbered dashed frames around the areas that differ. */
    annotate(targets) {
      const visible = box(document.querySelector('.ic-chat-messages'))
      targets.forEach(({ selector, note }, i) => {
        const el = document.querySelector(selector)
        if (!el) throw new Error(`annotate: ${selector}`)
        const b = box(el)
        if (b.t < visible.t || b.b > visible.b) throw new Error(`annotate: ${note} is cut off, raise the viewport height`)
        const frame = document.createElement('div')
        frame.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;left:${b.l - 4}px;top:${b.t - 4}px;width:${b.w + 8}px;height:${b.h + 8}px;border:2px dashed #d6006c;border-radius:6px`
        const tag = document.createElement('div')
        tag.textContent = `${i + 1} ${note}`
        tag.style.cssText = 'position:absolute;right:-2px;bottom:100%;padding:1px 6px;border-radius:4px 4px 0 0;background:#d6006c;color:#fff;font:600 11px/16px system-ui;white-space:nowrap'
        frame.append(tag)
        document.body.append(frame)
      })
    },
  }
}

/** Category labels and printed end values of a line chart: inside the block, none on top of another. */
function checkLineText(msg, label) {
  const texts = [...msg.xlabels, ...msg.ends]
  for (const end of msg.ends) assert.ok(end.t >= msg.caption.b, `${label}: "${end.text}" stays below the caption`)
  for (const [i, a] of texts.entries()) {
    assert.ok(a.l >= msg.figure.l && a.r <= msg.figure.r && a.b <= msg.figure.b, `${label}: "${a.text}" inside the block`)
    for (const b of texts.slice(i + 1)) assert.ok(apart(a, b), `${label}: "${a.text}" and "${b.text}" overlap`)
  }
}
/** #371: a reply past the limit shows the same plain count as any other reply. */
function checkOverBadge(badge, { text, title, look }, label) {
  assert.deepEqual({ text: badge.text, over: badge.over, title: badge.title }, { text, over: 'true', title }, `${label}: badge past the limit`)
  assert.doesNotMatch(`${badge.text} ${badge.title}`, /超限|超过设置上限|over limit/i, `${label}: no reminder`)
  assert.deepEqual(badge.look, look, `${label}: badge past the limit looks like any other badge`)
}
const near = (a, b, tolerance, label) => assert.ok(Math.abs(a - b) <= tolerance, `${label}: ${a} vs ${b}`)
const apart = (a, b) => a.r <= b.l + 0.5 || b.r <= a.l + 0.5 || a.b <= b.t + 0.5 || b.b <= a.t + 0.5

function checkBars(msg, rows, label) {
  assert.equal(msg.type, 'bar', label)
  assert.equal(msg.rows.length, rows.length, `${label}: one row per category`)
  const cells = rows.flatMap(([, ...values], ri) => values.map((value, si) => ({ ...msg.rows[ri].bars[si], value })))
  const scale = cells.filter(c => c.fill && Math.abs(c.value) >= 1).map(c => c.fill.w / Math.abs(c.value))
  for (const s of scale) near(s, scale[0], scale[0] * 0.03 + 0.02, `${label}: bar length per unit`)
  const zero = cells.find(c => c.value > 0).fill.l
  for (const { value, fill, track, text } of cells) {
    assert.equal(text, String(value), `${label}: value is printed`)
    if (!value) assert.equal(fill, null, `${label}: zero draws nothing`)
    else near(value > 0 ? fill.l : fill.r, zero, 0.6, `${label}: ${value} starts at the zero line`)
    if (fill) assert.ok(fill.l >= track.l - 0.5 && fill.r <= track.r + 0.5, `${label}: bar stays in its track`)
  }
  for (const row of msg.rows) for (const bar of row.bars) {
    assert.ok(apart(row.label, bar.track) && apart(row.label, bar.value), `${label}: category label covers nothing`)
  }
}

function checkLine(msg, rows, label) {
  assert.equal(msg.type, 'line', label)
  const seriesCount = rows[0].length - 1
  assert.equal(msg.paths, seriesCount)
  for (let si = 0; si < seriesCount; si++) {
    const dots = msg.dots.filter(d => d.series === `is-s${si + 1}`)
    assert.equal(dots.length, rows.length, `${label}: one dot per point`)
    const values = rows.map(row => row[si + 1])
    const hi = values.indexOf(Math.max(...values))
    const lo = values.indexOf(Math.min(...values))
    const perUnit = (dots[lo].y - dots[hi].y) / (values[hi] - values[lo])
    assert.ok(perUnit > 0, `${label}: larger values sit higher`)
    dots.forEach((dot, i) => {
      near(dot.y, dots[lo].y - (values[i] - values[lo]) * perUnit, 1, `${label}: height of ${values[i]}`)
      assert.ok(dot.x >= msg.plot.l - 1 && dot.x <= msg.plot.r + 1 && dot.y >= msg.plot.t - 1 && dot.y <= msg.plot.b + 1, `${label}: dot inside the plot`)
      assert.ok(dot.title.endsWith(`${rows[i][0]}: ${values[i]}`), `${label}: hover text ${dot.title}`)
    })
  }
  if (seriesCount === 1) {
    assert.deepEqual(msg.ends.map(e => e.text), [String(rows[0][1]), String(rows.at(-1)[1])], `${label}: first and last value are printed`)
    for (const end of msg.ends) for (const dot of msg.dots) assert.ok(apart(end, { l: dot.x - 4, r: dot.x + 4, t: dot.y - 4, b: dot.y + 4 }), `${label}: value ${end.text} does not cover a dot`)
  }
}

renderTest('k333 real render: visual blocks, fallback and prose-only badge at 1200 / 390, light and dark', {
  skip: !binary && 'Chromium / Chrome not found',
  timeout: 110_000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k333-')
  let web, oldWeb, browser, page, core, runtime
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    runtime = createSessionRuntime({ dataDir: root, log: {}, adapter: { onUpdate: () => () => {}, async createSession({ sessionId }) { return { sessionId } }, prompt: () => new Promise(() => {}), async cancel() {} } })
    core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent() {} })
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    core.db.createProject({ id: 'proj-demo-lab', name: 'Demo Lab', autoDispatch: false })
    web = createStandaloneServer({ core, runtime })
    const base = `http://127.0.0.1:${(await web.listen(0)).port}`

    // Evidence shows one fixed time, so a reshoot differs from the previous images only where the UI does.
    let ts = evidenceDir ? Date.parse('2026-12-22T17:04:58.500+08:00') : Date.now() - 600_000
    const addTopic = async (title, messages, metaOf) => {
      const { topic } = await core.dispatchRpc('create-topic', { title })
      for (const { id, role = 'assistant', content } of messages) {
        core.db.appendTopicMessage(topic.id, { id, role, content, meta: role === 'assistant' ? metaOf(content) : {}, createdAt: ts += 1000 })
      }
      return { id: topic.id, count: messages.length }
    }
    const newMeta = text => buildReplyLengthMeta(text, LIMIT)
    const topics = {
      charts: await addTopic('示例：耗时与体积', SCENES.charts, newMeta),
      steps: await addTopic('示例：发布进度', SCENES.steps, newMeta),
      hostile: await addTopic('示例：异常内容', [{ id: 'h-user', role: 'user', content: `我贴一段：\n\n${fence(stepsBlock)}\n\n${fence(sizeBlock)}\n\n${fence(compareBlock)}` }, ...HOSTILE_MSGS], newMeta),
      wide: await addTopic('示例：宽版', WIDE_MSGS, newMeta),
      legacy: await addTopic('示例：旧消息', [{ id: 'l-line', content: SCENES.charts[1].content }], legacyMeta),
    }

    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageHelpers})();` })
    const wait = (expr, what) => waitFor(() => evaluate(expr), 20_000, what)
    const settled = async () => {
      await wait(`document.getAnimations().every(a => a.playState !== 'running' || a.effect?.getComputedTiming?.().iterations === Infinity)`, 'animations settled')
      await settleFrames(evaluate, 2)
    }
    /** Opens a topic and unfolds every long reply, so whole blocks are laid out and visible. */
    const open = async (topic, { origin = base, w, h, theme, locale = 'zh' }) => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 })
      await openWithPreferences(page, `${origin}/?theme=${theme}&welcome=0&topic=${topic.id}`, { locale, 'welcome-seen': '1' }, signal)
      await wait(`document.documentElement.dataset.theme === '${theme}' && document.querySelectorAll('.ic-chat-messages .ic-msg').length === ${topic.count}`, `${topic.id} messages`)
      await settled()
      await evaluate(`document.querySelectorAll('[data-testid="msg-expand-toggle"][aria-expanded="false"]').forEach(b => b.click()); true`)
      await wait(`!document.querySelector('[data-testid="msg-clamp"][data-clamped="true"]')`, 'replies unfolded')
      await settled()
    }
    const message = id => evaluate(`k333.message(${JSON.stringify(id)})`)
    const checkPage = async label => {
      const state = await evaluate('k333.page()')
      assert.deepEqual(state.errors, [], `${label}: no page errors`)
      assert.ok(state.overflowX <= 0 && state.streamOverflowX <= 0, `${label}: no horizontal overflow (${state.overflowX}, ${state.streamOverflowX})`)
      assert.deepEqual(state.foreign, [], `${label}: nothing loaded from another origin`)
      assert.equal(state.pwned, undefined, `${label}: no script ran`)
      const { ratio, text, cls } = await evaluate(`k333.minContrast('.ic-viz')`)
      assert.ok(ratio >= 4.5, `${label}: contrast ${ratio.toFixed(2)} on "${text}" (${cls})`)
      return state
    }
    const inside = (msg, label) => {
      assert.ok(msg.figure.l >= msg.bubble.l && msg.figure.r <= msg.bubble.r + 0.5, `${label}: block stays inside the bubble`)
      assert.deepEqual(msg.escaped, [], `${label}: no text leaves the block`)
      if (msg.plot) checkLineText(msg, label)
    }

    const plainLooks = {}
    for (const [w, h] of [[1200, 900], [390, 844]]) for (const theme of ['light', 'dark']) {
      const at = `${w}-${theme}`
      await open(topics.charts, { w, h, theme })
      const [line, size, stage, week] = await Promise.all(['c-line', 'c-size', 'c-stage', 'c-week'].map(message))
      for (const [msg, name] of [[line, 'line'], [size, 'size'], [stage, 'stage'], [week, 'week']]) inside(msg, `${at} ${name}`)
      checkLine(line, GATE, `${at} line`)
      checkLine(week, WEEK, `${at} week`)
      checkBars(size, SIZE, `${at} size`)
      checkBars(stage, STAGE, `${at} stage`)
      assert.notEqual(stage.rows[0].bars[0].color, stage.rows[0].bars[1].color, 'series have their own colours')
      assert.equal((await checkPage(`${at} charts`)).viz, 4)
      // The reply is longer than the limit, its prose is not.
      const [, { content }] = SCENES.charts
      const meta = newMeta(content)
      assert.ok(meta.charCount > LIMIT && meta.proseChars < LIMIT)
      const { look: plainLook, ...plainBadge } = line.badge
      plainLooks[at] = plainLook
      assert.deepEqual(plainBadge, { text: `本条 ${meta.proseChars} 字`, over: 'false', title: `正文 ${meta.proseChars} 字，不含 1 个可视块（上限 ${LIMIT} 字）` })
      assert.deepEqual([plainLook.cls, plainLook.background, plainLook.border], ['ic-msg-len', 'rgba(0, 0, 0, 0)', '0px'], `${at}: plain badge`)

      await open(topics.steps, { w, h, theme })
      const [flow, invalid, broken, half, over] = await Promise.all(['s-steps', 's-invalid', 's-broken', 's-half', 's-over'].map(message))
      for (const [msg, name] of [[flow, 'steps'], [invalid, 'invalid'], [broken, 'broken'], [over, 'over']]) inside(msg, `${at} ${name}`)
      assert.deepEqual(flow.steps.map(s => [s.status, s.word]), [['done', '已完成'], ['doing', '进行中'], ['todo', '未开始'], ['blocked', '受阻'], ['failed', '未通过']])
      assert.equal(new Set(flow.steps.map(s => s.ink)).size, STATUSES.length, `${at}: five distinct state colours`)
      for (const step of flow.steps) {
        near(step.icon.w, 24, 0.5, `${at} ${step.status} icon`)
        assert.ok(step.label <= step.pill.l, `${at} ${step.status}: label and state do not touch`)
        assert.ok(step.pill.h < 24, `${at} ${step.status}: state stays on one line`)
      }
      assert.deepEqual([invalid.reason, invalid.summary], ['unknown-type', compareBlock.summary])
      assert.deepEqual([broken.reason, broken.summary], ['bad-json', ''])
      assert.equal(half.figure, null, `${at}: a half-streamed block is no visual block`)
      assert.equal(half.plainCode, 1, `${at}: it is an ordinary code block`)
      const { proseChars } = newMeta(SCENES.steps.find(m => m.id === 's-over').content)
      checkOverBadge(over.badge, { text: `本条 ${proseChars} 字`, title: `正文 ${proseChars} 字，不含 1 个可视块（上限 ${LIMIT} 字）`, look: plainLook }, at)
      await checkPage(`${at} steps`)

      await open(topics.hostile, { w, h, theme })
      for (const { id } of HOSTILE_MSGS) inside(await message(id), `${at} ${id}`)
      const user = await message('h-user')
      assert.ok(user.figure.r <= user.bubble.r + 0.5, `${at}: pasted block fits the user bubble`)
      await checkPage(`${at} hostile`)
      // The user bubble is filled with each palette's accent: check them all without reloading.
      for (const { id } of PALETTES) {
        await evaluate(`document.documentElement.dataset.palette = ${JSON.stringify(id)}; true`)
        await settled()
        const { ratio, text, cls } = await evaluate(`k333.minContrast('.ic-viz')`)
        assert.ok(ratio >= 4.5, `${at} palette ${id}: contrast ${ratio.toFixed(2)} on "${text}" (${cls})`)
      }
    }

    // Board hidden: the block is wide enough for labels beside the bars and for all axis labels.
    for (const theme of ['light', 'dark']) {
      await open(topics.wide, { w: 1200, h: 900, theme })
      await evaluate(`document.querySelector('.ic-panel-toggle-btn').click(); true`)
      await wait(`document.querySelector('.ic-workbench').classList.contains('chat-only')`, 'chat-only mode')
      await settled()
      const [line, rise, two, size, stage, long, close, gap] = await Promise.all(WIDE_MSGS.map(m => message(m.id)))
      for (const [msg, name] of [[line, 'line'], [rise, 'rise'], [two, 'two'], [size, 'size'], [stage, 'stage'], [long, 'long'], [close, 'near'], [gap, 'gap']]) {
        inside(msg, `wide-${theme} ${name}`)
        near(msg.figure.w, 640, 1, `wide-${theme} ${name}: width`)
      }
      checkLine(line, GATE, `wide-${theme} line`)
      checkLine(rise, LONG_LABELS, `wide-${theme} rise`)
      assert.equal(rise.xlabels.length, 5, 'every second of nine labels is drawn')
      checkBars(size, SIZE, `wide-${theme} size`)
      checkBars(stage, STAGE, `wide-${theme} stage`)
      checkBars(long, LONG_LABELS.slice(0, 3), `wide-${theme} long`)
      assert.equal(close.dots.length, 2, 'neighbouring doubles render instead of hanging the page')
      assert.ok(close.dots[0].x < close.dots[1].x && close.dots[0].y > close.dots[1].y, 'and the last-digit rise goes up')
      assert.deepEqual(gap.xlabels.map(l => l.text), ['周一', '周二', '周三'], 'the complete series decides the axis')
      assert.equal(gap.paths, 4, 'the first series is broken at its missing Tuesday, the others are not')
      const third = gap.dots.filter(d => d.series === 'is-s3')
      assert.deepEqual(third.map(d => d.title), ['丙 · 周一: 1', '丙 · 周二: 2', '丙 · 周三: 3'])
      assert.ok(third.every((d, i) => !i || (d.x > third[i - 1].x && d.y < third[i - 1].y)), '1→2→3 rises from left to right')
      assert.ok(size.rows[0].label.r <= size.rows[0].bars[0].track.l, 'label sits beside its bar')
      await checkPage(`wide-${theme}`)
      await evaluate(`document.querySelector('.ic-panel-toggle-btn').click(); true`)
      await wait(`document.querySelector('.ic-workbench').classList.contains('is-split')`, 'split mode')
    }

    // A reply stored before `proseChars` existed keeps its whole-reply count; the chart itself still renders.
    await open(topics.legacy, { w: 1200, h: 900, theme: 'light', locale: 'en' })
    const legacy = await message('l-line')
    const { charCount } = legacyMeta(SCENES.charts[1].content)
    assert.equal(legacy.type, 'line')
    checkOverBadge(legacy.badge, { text: `${charCount} chars`, title: `${charCount} characters (limit ${LIMIT})`, look: plainLooks['1200-light'] }, 'legacy en')
    await checkPage('legacy en')

    if (evidenceDir) await captureEvidence()

    async function captureEvidence() {
      mkdirSync(evidenceDir, { recursive: true })
      const code = id => `[data-chat-id="${id}"] .ic-md-codeblock`
      const figure = id => `[data-chat-id="${id}"] .ic-viz`
      const badge = id => `[data-chat-id="${id}"] [data-testid="msg-length"]`
      const scenes = [
        { name: 'charts', topic: SCENES.charts, heights: { 1200: 2360, 390: 2420 }, marks: el => [[el('c-line'), 'line 折线'], [badge('c-line'), '字数徽标'], [el('c-size'), 'bar 正负值'], [el('c-stage'), 'bar 两组对比'], [el('c-week'), 'line 两条']] },
        { name: 'steps', topic: SCENES.steps, heights: { 1200: 2420, 390: 2500 }, marks: el => [[el('s-steps'), 'steps 五种状态'], [el('s-invalid'), '无效块：摘要可取回'], [el('s-broken'), '无效块：显示原文'], [code('s-half'), '半截块：仍是代码块'], [badge('s-over'), '正文超限：只写字数']] },
      ]
      const shoot = async (kind, origin, scene, topic) => {
        for (const w of [1200, 390]) for (const theme of ['light', 'dark']) {
          await open(topic, { origin, w, h: scene.heights[w], theme })
          await evaluate(`document.querySelector('.ic-chat-messages').scrollTop = 0; true`)
          const marks = scene.marks(kind === 'before' ? code : figure).map(([selector, note]) => ({ selector, note }))
          await evaluate(`k333.annotate(${JSON.stringify(marks)}); true`)
          await settleFrames(evaluate, 2)
          const { data } = await send('Page.captureScreenshot', { format: 'png' })
          writeFileSync(join(evidenceDir, `${kind}-${scene.name}-${w}-${theme}.png`), Buffer.from(data, 'base64'))
        }
      }
      for (const scene of scenes) await shoot('after', base, scene, topics[scene.name])
      if (!baselineDist) return
      assert.ok(existsSync(join(baselineDist, 'app.js')), 'IC_K333_BASELINE_DIST must hold a built web/dist')
      oldWeb = createStandaloneServer({ core, runtime, webDistDir: baselineDist })
      const oldBase = `http://127.0.0.1:${(await oldWeb.listen(0)).port}`
      for (const scene of scenes) {
        const rows = scene.topic.map(m => ({ ...m, id: `old-${m.id}` }))
        const topic = await addTopic(`示例：${scene.name === 'charts' ? '耗时与体积' : '发布进度'}`, rows, legacyMeta)
        const marks = scene.marks
        await shoot('before', oldBase, { ...scene, marks: el => marks(el).map(([selector, note]) => [selector.replace('data-chat-id="', 'data-chat-id="old-'), note]) }, topic)
      }
    }
  } finally {
    unwatch()
    try { page?.close() } catch {}
    await stop(browser?.proc)
    try { await oldWeb?.close?.() } catch {}
    try { await web?.close?.() } catch {}
    try { await core?.close?.() } catch {}
    try { removeTempRoot(root) } catch {}
  }
})
