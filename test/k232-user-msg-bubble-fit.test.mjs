// @tier render @area topics files
// #232: Short user message bubbles in chief chat must fit their content without extra blank space on the right,
// while keeping the meta row and bubble right-aligned and preserving wrapping / non-overflow for long text, URLs,
// Markdown, attachments, system/error bubbles, and assistant replies across desktop (split & wide chat-only) and
// mobile (390px / 360px) in zh/en and light/dark themes.
// IC_K232_EVIDENCE=1 node --test test/k232-user-msg-bubble-fit.test.mjs writes screenshots & DOM report to evidence/k232-msg-bubble/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(repo, rel), 'utf8')
const binary = findChromium()
const evidenceDir = process.env.IC_K232_EVIDENCE === '1' ? evidenceOut('k232-msg-bubble') : ''

// CSS Box Alignment (CSSWG #14052): Chromium versions serialize computed `align-self: flex-start / flex-end`
// either as 'flex-start' / 'flex-end' or as the canonical layout-agnostic keywords 'flow-start' / 'flow-end'.
// Any non-matching value (e.g. 'stretch', 'normal', 'auto', 'center', or the opposite edge) remains rejected.
const ALIGN_SELF_TOKENS = {
  end: new Set(['flex-end', 'flow-end']),
  start: new Set(['flex-start', 'flow-start']),
}
function assertAlignSelf(actual, edge, label) {
  const allowed = ALIGN_SELF_TOKENS[edge]
  assert.ok(allowed, `unknown align-self edge: ${edge}`)
  assert.ok(allowed.has(actual), `${label}: expected align-self in [${[...allowed].join(', ')}], got ${JSON.stringify(actual)}`)
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crc])
}
function makePng(w = 120, h = 80) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((1 + w * 3) * h, 0x67)
  for (let y = 0; y < h; y++) raw[y * (1 + w * 3)] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

async function uploadAttachment(base, { filename, mime, data }) {
  const boundary = 'k232attboundary'
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="scope"\r\n\r\nmessage\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const res = await fetch(`${base}/api/attachments`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, Origin: base },
    body,
  })
  assert.ok(res.status === 200 || res.status === 201, `upload ${filename} -> HTTP ${res.status}`)
  const json = await res.json()
  return json.attachment || json
}

const silentAdapter = () => ({
  onUpdate() { return () => {} },
  async createSession({ sessionId }) { return { sessionId } },
  prompt() { return new Promise(() => {}) },
  async cancel() {},
})

function pageHooks() {
  window.__errors = []
  addEventListener('error', e => window.__errors.push(String(e.message || e)))
  addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.message || e.reason)))
  const origError = console.error.bind(console)
  console.error = (...args) => { window.__errors.push(args.map(String).join(' ')); origError(...args) }
  localStorage.setItem('infinite-code:welcome-seen', '1')
  sessionStorage.setItem('infinite-code:welcome-seen', '1')
}

async function measureChatBubbles() {
  await document.fonts.ready
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  const list = document.querySelector('.ic-chat-messages')
  const listRect = list?.getBoundingClientRect()
  const listCs = list ? getComputedStyle(list) : null
  const streamLeft = listRect ? listRect.left + parseFloat(listCs.paddingLeft) : 0
  const streamRight = listRect ? listRect.right - parseFloat(listCs.paddingRight) : 0
  const streamContentW = streamRight - streamLeft

  const msgs = [...document.querySelectorAll('.ic-chat-messages .ic-msg')].map((el, index) => {
    const role = el.classList.contains('user') ? 'user' : el.classList.contains('system') ? 'system' : 'assistant'
    const meta = el.querySelector('.ic-msg-meta')
    const bubble = el.querySelector('.ic-msg-bubble')
    const md = bubble?.querySelector('.ic-md')
    const att = bubble?.querySelector('.ic-msg-attachments')
    const copyBtn = meta?.querySelector('button[aria-label]')

    const msgRect = el.getBoundingClientRect()
    const metaRect = meta?.getBoundingClientRect()
    const bubbleRect = bubble?.getBoundingClientRect()
    const attRect = att?.getBoundingClientRect()
    const copyRect = copyBtn?.getBoundingClientRect()
    const bubbleCs = bubble ? getComputedStyle(bubble) : null

    // Measure rendered text glyphs inside .ic-md via Range (excluding horizontally scrollable code/table blocks
    // when computing inline text width so plain text lines yield exact ink extent).
    let textLeft = Infinity
    let textRight = -Infinity
    let lineRects = []
    if (md) {
      const walker = document.createTreeWalker(md, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        if (!node.nodeValue || !node.nodeValue.trim()) continue
        if (node.parentElement?.closest('.ic-md-codeblock, .ic-md-table-wrap')) continue
        const range = document.createRange()
        range.selectNodeContents(node)
        for (const r of range.getClientRects()) {
          if (r.width <= 0 || r.height <= 0) continue
          if (r.left < textLeft) textLeft = r.left
          if (r.right > textRight) textRight = r.right
          lineRects.push({ top: Math.round(r.top), left: r.left, right: r.right })
        }
      }
      for (const codeEl of md.querySelectorAll('.ic-md-inline-code')) {
        if (codeEl.closest('.ic-md-codeblock, .ic-md-table-wrap')) continue
        const r = codeEl.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) {
          if (r.left < textLeft) textLeft = r.left
          if (r.right > textRight) textRight = r.right
        }
      }
    }
    const distinctLines = new Set(lineRects.map(r => Math.round(r.top / 4))).size
    const padL = bubbleCs ? parseFloat(bubbleCs.paddingLeft) : 0
    const padR = bubbleCs ? parseFloat(bubbleCs.paddingRight) : 0
    const bdrL = bubbleCs ? parseFloat(bubbleCs.borderLeftWidth) : 0
    const bdrR = bubbleCs ? parseFloat(bubbleCs.borderRightWidth) : 0
    const contentBoxLeft = bubbleRect ? bubbleRect.left + bdrL + padL : 0
    const contentBoxRight = bubbleRect ? bubbleRect.right - bdrR - padR : 0
    const textW = textRight > textLeft ? textRight - textLeft : 0
    const extraRightBlank = textRight > textLeft ? contentBoxRight - textRight : null

    return {
      index,
      chatId: el.getAttribute('data-chat-id') || '',
      role,
      text: (bubble?.innerText || '').trim().slice(0, 60),
      msg: { w: +msgRect.width.toFixed(2), left: +msgRect.left.toFixed(2), right: +msgRect.right.toFixed(2) },
      meta: metaRect ? { w: +metaRect.width.toFixed(2), left: +metaRect.left.toFixed(2), right: +metaRect.right.toFixed(2) } : null,
      copyBtn: copyRect ? { w: +copyRect.width.toFixed(2), h: +copyRect.height.toFixed(2) } : null,
      bubble: bubbleRect ? {
        w: +bubbleRect.width.toFixed(2),
        h: +bubbleRect.height.toFixed(2),
        left: +bubbleRect.left.toFixed(2),
        right: +bubbleRect.right.toFixed(2),
        alignSelf: bubbleCs.alignSelf,
        padL, padR, bdrL, bdrR,
        contentBoxW: +(contentBoxRight - contentBoxLeft).toFixed(2),
        scrollW: bubble.scrollWidth,
        clientW: bubble.clientWidth,
        overflowX: bubble.scrollWidth > bubble.clientWidth + 0.5,
      } : null,
      att: attRect ? {
        w: +attRect.width.toFixed(2),
        h: +attRect.height.toFixed(2),
        left: +attRect.left.toFixed(2),
        right: +attRect.right.toFixed(2),
      } : null,
      textW: +textW.toFixed(2),
      distinctLines,
      extraRightBlank: extraRightBlank === null ? null : +extraRightBlank.toFixed(2),
      rightDiff: bubbleRect ? +(bubbleRect.right - msgRect.right).toFixed(2) : null,
      metaRightDiff: metaRect ? +(metaRect.right - msgRect.right).toFixed(2) : null,
      streamRightDiff: bubbleRect ? +(bubbleRect.right - streamRight).toFixed(2) : null,
      streamLeftDiff: bubbleRect ? +(bubbleRect.left - streamLeft).toFixed(2) : null,
    }
  })

  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    docOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    stream: {
      left: +streamLeft.toFixed(2),
      right: +streamRight.toFixed(2),
      contentW: +streamContentW.toFixed(2),
      overflowX: list ? list.scrollWidth > list.clientWidth + 0.5 : false,
    },
    hasActionBar: Boolean(document.querySelector('[data-testid="msg-actionbar"]')),
    hasDiagCopy: Boolean(document.querySelector('[data-testid="topic-error-copy-diagnostic"]')),
    hasTopicCodeBadge: Boolean(document.querySelector('[data-testid="chat-topic-code"]')),
    hasChatTitle: Boolean(document.querySelector('.ic-chat-header .ic-chat-title-text')?.textContent?.trim()),
    hasOwnerPill: Boolean(document.querySelector('[data-testid="chat-topic-owner"]')),
    hasResizeHandles: Boolean(document.querySelector('[data-testid="sidebar-resize-handle"]')) && Boolean(document.querySelector('[data-testid="composer-resize-handle"]')),
    hasAttnFilter: Boolean(document.querySelector('[data-testid="topic-attention-filter"]')),
    errors: window.__errors.slice(),
    msgs,
  }
}

test('k232 static contract: .ic-msg.user > .ic-msg-bubble aligns right & shrinks to fit at top level before #81', () => {
  const css = read('frontend/src/styles/app.css')
  const k81 = css.indexOf(' * #81 Mobile touch targets')
  const sel = '\n.ic-msg.user > .ic-msg-bubble {'
  const at = css.indexOf(sel)
  assert.ok(at > 0 && at < k81, 'missing top-level .ic-msg.user > .ic-msg-bubble rule before #81')

  // Must sit at top level (brace depth 0, not inside any @media).
  const before = css.slice(0, at).replace(/\/\*[\s\S]*?\*\//g, '')
  let depth = 0
  for (const ch of before) depth += ch === '{' ? 1 : ch === '}' ? -1 : 0
  assert.equal(depth, 0, '.ic-msg.user > .ic-msg-bubble must be at top level')

  const block = css.slice(at, css.indexOf('}', at) + 1)
  assert.match(block, /align-self:\s*flex-end\s*;/, 'user bubble must not stretch to meta row width')
  assert.match(block, /max-width:\s*100%\s*;/, 'user bubble stays bounded by .ic-msg max-width')
  assert.match(block, /min-width:\s*0\s*;/, 'user bubble preserves flex shrink')
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|!important/, 'no literals or !important')

  // Symmetry preserved: assistant & system bubbles still align-self: flex-start.
  const assistantAt = css.indexOf('.ic-msg.assistant > .ic-msg-bubble,')
  assert.ok(assistantAt > 0, 'assistant/system bubble rule intact')
  assert.match(css.slice(assistantAt, css.indexOf('}', assistantAt) + 1), /align-self:\s*flex-start\s*;/)

  // Built stylesheet ships the rule.
  const built = read('web/dist/app.css')
  assert.match(built, /\.ic-msg\.user\s*>\s*\.ic-msg-bubble\s*\{[^}]*align-self:\s*flex-end/, 'web/dist/app.css ships the rule')

  // Computed align-self compatibility helper accepts legacy flex-* and canonical flow-* serializations only.
  for (const v of ['flex-end', 'flow-end']) assert.doesNotThrow(() => assertAlignSelf(v, 'end', v))
  for (const v of ['flex-start', 'flow-start']) assert.doesNotThrow(() => assertAlignSelf(v, 'start', v))
  for (const bad of ['stretch', 'normal', 'auto', 'center', 'flex-start', 'flow-start', '', null, undefined]) {
    assert.throws(() => assertAlignSelf(bad, 'end', String(bad)))
  }
  for (const bad of ['stretch', 'normal', 'auto', 'center', 'flex-end', 'flow-end', '', null, undefined]) {
    assert.throws(() => assertAlignSelf(bad, 'start', String(bad)))
  }
})

renderTest('k232 real render: short user bubbles fit content without right blank across desktop/wide/mobile & zh/en, rich/attachments do not overflow', {
  skip: !binary && 'Chromium / Chrome not found',
  timeout: 110_000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k232-')
  let web, browser, page, core, runtime
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  const report = { capturedAt: new Date().toISOString(), scenarios: {} }

  try {
    runtime = createSessionRuntime({ dataDir: root, log: {}, adapter: silentAdapter() })
    core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    core.db.createProject({ id: 'proj-demo-lab', name: 'Demo Lab', autoDispatch: false })
    web = createStandaloneServer({ core, runtime })
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`

    const imgAtt = await uploadAttachment(base, { filename: 'sample.png', mime: 'image/png', data: makePng(120, 80) })
    const docAtt = await uploadAttachment(base, { filename: 'notes.md', mime: 'text/markdown', data: Buffer.from('# Notes\nHello world\n') })

    const shortTopic = (await core.dispatchRpc('create-topic', { title: '短消息气泡回归' })).topic
    const shortTextIds = ['tmsg-u-1char', 'tmsg-u-narrow', 'tmsg-u-4char', 'tmsg-u-en', 'tmsg-u-num', 'tmsg-u-emoji', 'tmsg-u-code', 'tmsg-u-2line', 'tmsg-u-exec']
    const shortSamples = [
      { id: 'tmsg-u-1char', role: 'user', content: '好' },
      { id: 'tmsg-u-narrow', role: 'user', content: 'i' },
      { id: 'tmsg-u-4char', role: 'user', content: '测试一下' },
      { id: 'tmsg-u-en', role: 'user', content: 'ok' },
      { id: 'tmsg-u-num', role: 'user', content: '123' },
      { id: 'tmsg-u-emoji', role: 'user', content: '好 👍' },
      { id: 'tmsg-u-code', role: 'user', content: '`ok`' },
      { id: 'tmsg-u-2line', role: 'user', content: '第一行\n第二行好' },
      { id: 'tmsg-u-exec', role: 'user', content: '查一下', meta: { role: 'executor', agentName: 'Backend-Worker-Alpha' } },
      { id: 'tmsg-a-short', role: 'assistant', content: '收到，立刻处理。' },
      { id: 'tmsg-u-img', role: 'user', content: '看图', meta: { attachments: [imgAtt] } },
      { id: 'tmsg-u-doc', role: 'user', content: '看文档', meta: { attachments: [docAtt] } },
    ]
    let ts = Date.now() - 60_000
    for (const s of shortSamples) {
      core.db.appendTopicMessage(shortTopic.id, { id: s.id, role: s.role, content: s.content, meta: s.meta || {}, createdAt: ts })
      ts += 1000
    }

    const richTopic = (await core.dispatchRpc('create-topic', { title: '长消息与Markdown回归' })).topic
    const richSamples = [
      { id: 'tmsg-u-long', role: 'user', content: '这是一条较长的中文与English混合用户消息，用来验证在桌面分栏和手机窄屏下能够正常自动换行、贴合最大宽度约束并且不会出现横向溢出或右侧裁切的问题。' },
      { id: 'tmsg-u-url', role: 'user', content: '请检查 https://example.com/very/long/unbroken/path/segment/alpha/beta/gamma/delta/epsilon/zeta/eta/theta/iota/kappa?query=1234567890abcdef' },
      { id: 'tmsg-u-md', role: 'user', content: '### 需求清单\n\n- 第一项 `inline_code`\n- [x] 已完成任务\n\n> 引用说明文字\n\n```js\nconst total = items.reduce((a, b) => a + b.width, 0)\n```\n\n| 字段 | 预期 | 备注 |\n| --- | --- | --- |\n| bubble | fit | no blank |\n| meta | right | aligned |' },
      { id: 'tmsg-s-err', role: 'system', content: '执行失败：HTTP 500 upstream', meta: { kind: 'run_failed', error: 'HTTP 500 upstream', errorCode: 'provider_http_500' } },
      { id: 'tmsg-a-long', role: 'assistant', content: '已收到，以下为核对结果：\n\n1. 短消息气泡贴合文本宽度\n2. 长消息、代码块与表格均在气泡边界内正确滚动或折行' },
    ]
    for (const s of richSamples) {
      core.db.appendTopicMessage(richTopic.id, { id: s.id, role: s.role, content: s.content, meta: s.meta || {}, createdAt: ts })
      ts += 1000
    }

    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    const wait = (expr, what = expr) => waitFor(() => evaluate(expr), 20_000, what)
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageHooks})();` })

    const capture = async (name, data) => {
      report.scenarios[name] = data
      if (!evidenceDir) return
      mkdirSync(evidenceDir, { recursive: true })
      const { data: b64 } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidenceDir, `after-${name}.png`), Buffer.from(b64, 'base64'))
    }

    const openTopic = async ({ w, h, mobile, locale, theme, topicId, minMsgs }) => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile })
      await send('Page.navigate', { url: `${base}/?theme=${theme}&topic=${topicId}` })
      await wait(`!!document.querySelector('.ic-shell[data-ic-ready="true"]')`, `ready ${topicId}`)
      const curLocale = await evaluate(`localStorage.getItem('infinite-code:locale') || 'zh'`)
      if (curLocale !== locale) {
        await evaluate(`localStorage.setItem('infinite-code:locale', ${JSON.stringify(locale)}); location.reload()`)
        await wait(`!!document.querySelector('.ic-shell[data-ic-ready="true"]')`, `reload ${locale}`)
      }
      await wait(`document.querySelectorAll('.ic-chat-messages .ic-msg').length >= ${minMsgs}`, `msgs ${minMsgs}`)
      await evaluate(`document.querySelector('.ic-chat-messages').scrollTop = 0; true`)
      await new Promise(r => setTimeout(r, 120))
    }

    const assertShortBubblesFit = (snap, label, { checkPhoneTouch = false } = {}) => {
      assert.deepEqual(snap.errors, [], `${label}: zero page errors`)
      assert.equal(snap.stream.overflowX, false, `${label}: stream no horizontal overflow`)
      const byId = new Map(snap.msgs.map(m => [m.chatId, m]))
      for (const id of shortTextIds) {
        const m = byId.get(id)
        assert.ok(m, `${label}: missing ${id}`)
        assert.ok(m.extraRightBlank !== null && Math.abs(m.extraRightBlank) <= 2,
          `${label} ${id} ("${m.text}"): expected extraRightBlank <= 2px, got ${m.extraRightBlank}px (bubble.w=${m.bubble.w}, meta.w=${m.meta.w}, textW=${m.textW})`)
        assert.ok(m.bubble.w < m.meta.w - 5,
          `${label} ${id}: short bubble (${m.bubble.w}px) should stay narrower than meta row (${m.meta.w}px)`)
        assert.ok(Math.abs(m.rightDiff) <= 1, `${label} ${id}: bubble right edge matches msg right (${m.rightDiff})`)
        assert.ok(Math.abs(m.metaRightDiff) <= 1, `${label} ${id}: meta right edge matches msg right (${m.metaRightDiff})`)
        assert.ok(Math.abs(m.streamRightDiff) <= 1.5, `${label} ${id}: bubble flush with stream right (${m.streamRightDiff})`)
        assertAlignSelf(m.bubble.alignSelf, 'end', `${label} ${id}: bubble align-self`)
        assert.equal(m.bubble.overflowX, false, `${label} ${id}: no bubble overflow`)
        if (checkPhoneTouch && m.copyBtn) {
          assert.ok(m.copyBtn.w >= 40 && m.copyBtn.h >= 40, `${label} ${id}: #81 phone copy touch target >= 40px`)
        }
      }
      // Attachments remain inside right-aligned user bubble without overflow.
      for (const id of ['tmsg-u-img', 'tmsg-u-doc']) {
        const m = byId.get(id)
        assert.ok(m && m.att, `${label}: missing attachment bubble ${id}`)
        assertAlignSelf(m.bubble.alignSelf, 'end', `${label} ${id}: align-self`)
        assert.ok(Math.abs(m.rightDiff) <= 1, `${label} ${id}: right aligned (${m.rightDiff})`)
        assert.equal(m.bubble.overflowX, false, `${label} ${id}: no bubble overflow`)
        assert.ok(m.bubble.left >= snap.stream.left - 0.5, `${label} ${id}: stays inside stream left`)
        assert.ok(m.att.left >= m.bubble.left - 0.5 && m.att.right <= m.bubble.right + 0.5, `${label} ${id}: attachment inside bubble`)
      }
      // Assistant short bubble stays left-aligned and tight.
      const assistant = byId.get('tmsg-a-short')
      assert.ok(assistant, `${label}: missing assistant short msg`)
      assertAlignSelf(assistant.bubble.alignSelf, 'start', `${label}: assistant bubble`)
      assert.ok(Math.abs(assistant.streamLeftDiff) <= 1.5, `${label}: assistant bubble flush left`)
      assert.ok(assistant.extraRightBlank !== null && Math.abs(assistant.extraRightBlank) <= 2, `${label}: assistant short fits`)
    }

    const assertRichMessagesClean = (snap, label) => {
      assert.deepEqual(snap.errors, [], `${label}: zero page errors`)
      assert.equal(snap.stream.overflowX, false, `${label}: stream no horizontal overflow`)
      assert.equal(snap.docOverflowX, false, `${label}: document no horizontal overflow`)
      const byId = new Map(snap.msgs.map(m => [m.chatId, m]))
      const maxAllowed = snap.stream.contentW * 0.94 + 1.5
      for (const id of ['tmsg-u-long', 'tmsg-u-url', 'tmsg-u-md']) {
        const m = byId.get(id)
        assert.ok(m, `${label}: missing ${id}`)
        assertAlignSelf(m.bubble.alignSelf, 'end', `${label} ${id}: align-self`)
        assert.ok(m.bubble.w <= maxAllowed, `${label} ${id}: bubble.w ${m.bubble.w} <= 94% (${maxAllowed.toFixed(1)})`)
        assert.ok(m.bubble.left >= snap.stream.left - 0.5, `${label} ${id}: no left overflow`)
        assert.ok(m.bubble.right <= snap.stream.right + 1.5, `${label} ${id}: no right overflow`)
        assert.ok(Math.abs(m.rightDiff) <= 1, `${label} ${id}: right aligned (${m.rightDiff})`)
        assert.equal(m.bubble.overflowX, false, `${label} ${id}: bubble itself does not overflow`)
      }
      assert.ok(byId.get('tmsg-u-long').distinctLines >= 2, `${label}: long text wraps`)
      assert.ok(byId.get('tmsg-u-url').distinctLines >= 2, `${label}: long URL wraps`)
      const err = byId.get('tmsg-s-err')
      assert.ok(err, `${label}: system error message rendered`)
      assertAlignSelf(err.bubble.alignSelf, 'start', `${label}: system error left-aligned`)
      assert.equal(err.bubble.overflowX, false, `${label}: system error no overflow`)
      assert.equal(snap.hasDiagCopy, true, `${label}: #210 diagnostic copy button intact`)
      assert.equal(snap.hasActionBar, true, `${label}: assistant action bar intact`)
    }

    // 1. Desktop 1440x900 split (zh, light) — short messages + #210/#211/#212/#213 intact
    await openTopic({ w: 1440, h: 900, mobile: false, locale: 'zh', theme: 'light', topicId: shortTopic.id, minMsgs: shortSamples.length })
    const desktopZhShort = await measureSnap(evaluate)
    assertShortBubblesFit(desktopZhShort, 'desktop-zh-short')
    assert.equal(desktopZhShort.hasTopicCodeBadge, false, '#244 chat header omits topic number badge')
    assert.equal(desktopZhShort.hasChatTitle, true, '#244 chat header displays topic title')
    assert.equal(desktopZhShort.hasOwnerPill, false, '#259 chat ownership pill removed from chat header')
    assert.equal(desktopZhShort.hasResizeHandles, true, '#212 resize handles intact')
    assert.equal(desktopZhShort.hasAttnFilter, true, '#213 attention filter intact')
    await capture('desktop-zh-short', desktopZhShort)

    // 2. Desktop 1440x900 wide chat-only (en, dark) — hide right board pane
    await openTopic({ w: 1440, h: 900, mobile: false, locale: 'en', theme: 'dark', topicId: shortTopic.id, minMsgs: shortSamples.length })
    const toggledWide = await evaluate(`(() => {
      const btn = document.querySelector('.ic-panel-toggle-btn')
      if (btn) { btn.click(); return true }
      return false
    })()`)
    if (toggledWide) await wait(`document.querySelector('.ic-workbench')?.classList.contains('chat-only')`, 'chat-only mode')
    await evaluate(`document.querySelector('.ic-chat-messages').scrollTop = 0; true`)
    await new Promise(r => setTimeout(r, 120))
    const desktopEnWide = await measureSnap(evaluate)
    assert.ok(desktopEnWide.stream.contentW > 700, `wide chat-only stream width=${desktopEnWide.stream.contentW}`)
    assertShortBubblesFit(desktopEnWide, 'desktop-en-wide-dark')
    await capture('desktop-en-wide-dark', desktopEnWide)

    // Restore split mode before rich desktop check
    if (toggledWide) {
      await evaluate(`document.querySelector('.ic-panel-toggle-btn')?.click(); true`)
      await wait(`document.querySelector('.ic-workbench')?.classList.contains('is-split')`, 'back to split')
    }

    // 3. Desktop 1440x900 split (zh, light) — rich/long/URL/Markdown/error
    await openTopic({ w: 1440, h: 900, mobile: false, locale: 'zh', theme: 'light', topicId: richTopic.id, minMsgs: richSamples.length })
    const desktopZhRich = await measureSnap(evaluate)
    assertRichMessagesClean(desktopZhRich, 'desktop-zh-rich')
    await capture('desktop-zh-rich', desktopZhRich)

    // 4. Phone 390x844 (zh, light) — short messages + #81 40px copy touch target
    await openTopic({ w: 390, h: 844, mobile: true, locale: 'zh', theme: 'light', topicId: shortTopic.id, minMsgs: shortSamples.length })
    const phone390Short = await measureSnap(evaluate)
    assertShortBubblesFit(phone390Short, 'phone390-zh-short', { checkPhoneTouch: true })
    await capture('phone390-zh-short', phone390Short)

    // 5. Phone 360x800 (zh, light) — rich/long/URL/Markdown/error non-overflow
    await openTopic({ w: 360, h: 800, mobile: true, locale: 'zh', theme: 'light', topicId: richTopic.id, minMsgs: richSamples.length })
    const phone360Rich = await measureSnap(evaluate)
    assertRichMessagesClean(phone360Rich, 'phone360-zh-rich')
    await capture('phone360-zh-rich', phone360Rich)

    // 6. Live composer send (desktop 1440x900, zh): type a 2-char user message and send via UI, verify newly appended bubble fits.
    await openTopic({ w: 1440, h: 900, mobile: false, locale: 'zh', theme: 'light', topicId: shortTopic.id, minMsgs: shortSamples.length })
    await evaluate(`(() => { const ta = document.querySelector('[data-testid="chat-composer-input"]'); ta.focus(); return true })()`)
    await send('Input.insertText', { text: '你好' })
    await wait(`document.querySelector('[data-testid="chat-composer-input"]').value === '你好'`, 'composer text')
    await evaluate(`document.querySelector('[data-testid="btn-send-chat"]').click(); true`)
    await wait(`document.querySelectorAll('.ic-chat-messages .ic-msg.user').length >= ${shortSamples.filter(s => s.role === 'user').length + 1}`, 'live user msg')
    const afterSend = await measureSnap(evaluate)
    const liveMsg = afterSend.msgs.filter(m => m.role === 'user').at(-1)
    assert.equal(liveMsg.text, '你好')
    assert.ok(liveMsg.extraRightBlank !== null && Math.abs(liveMsg.extraRightBlank) <= 2, `live-sent "你好" extraRightBlank=${liveMsg.extraRightBlank}`)
    assert.ok(liveMsg.bubble.w < liveMsg.meta.w - 5, `live-sent bubble (${liveMsg.bubble.w}) narrower than meta (${liveMsg.meta.w})`)
    assert.ok(Math.abs(liveMsg.rightDiff) <= 1, `live-sent bubble right aligned (${liveMsg.rightDiff})`)
    report.scenarios['desktop-zh-live-send'] = { liveMsg }

    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true })
      writeFileSync(join(evidenceDir, 'after-geometry.json'), JSON.stringify(report, null, 2))
    }
  } finally {
    unwatch()
    try { page?.close() } catch {}
    await stop(browser?.proc)
    try { await web?.close?.() } catch {}
    try { await core?.close?.() } catch {}
    try { removeTempRoot(root) } catch {}
  }
})

async function measureSnap(evaluate) {
  return evaluate(`(${measureChatBubbles})()`)
}
