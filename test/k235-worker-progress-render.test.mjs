// IC_K235_EVIDENCE=1 node --test test/k235-worker-progress-render.test.mjs
// #235 真渲染：真内核（SQLite / RPC / SSE）+ 真 MCP 桥 + 真无头 Chromium。
// 验证：
//   1. 看板卡片外部只显示 10 字以内单行进展摘要（<=10 字原文直显，>10 字截断加省略号，悬停 title 保留完整文本+时间），避免两行铺全文；
//   2. 卡片详情抽屉内部展示完整进展文本与 Asia/Shanghai 更新时间；
//   3. 执行者调用 update_todo_progress 后，看板卡片摘要与已打开抽屉全文无需刷新实时更新（走 #188 增量同步，0 次全量重拉）；
//   4. 刷新后持久化仍在；失败卡保留最后进展；完成后清空；桌面 1440×900 与窄屏 390×844、亮/暗、中/英均无溢出、无中文泄露、0 页面错误。
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { CARD_PROGRESS_SUMMARY_MAX_CHARS, formatCardProgressSummary } from '../frontend/src/lib/board-view.js'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K235_EVIDENCE === '1' && evidenceOut('k235')

async function mcpCall(url, name, args, id = 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  return { isError: Boolean(body.result?.isError), text: body.result?.content?.[0]?.text || '' }
}

renderTest('#235 真渲染：看板卡片 10 字以内单行摘要 + 卡片详情抽屉完整进展（实时增量、持久化、完成清空、桌面/窄屏、亮/暗、中/英）', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 110000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k235-render-')
  let now = Date.UTC(2026, 11, 19, 6, 22, 0) // 2026-12-19 14:22 Asia/Shanghai
  let web, bridge, browser, page
  const runtime = createSessionRuntime({
    dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
    adapter: {
      onUpdate() { return () => {} },
      async createSession({ sessionId }) { return { sessionId } },
      async prompt() { return { stopReason: 'end_turn' } },
      async cancel() {},
    },
  })
  const core = createOrchestrator({
    dataDir: root, workspaceDir: root, runtime, clock: () => now,
    startupRecovery: false, drainOnStartup: false, log: {},
    emitEvent(type, data) { web?.broadcast({ type, data }) },
  })
  const calls = { full: 0, delta: 0 }
  const dispatch = core.dispatchRpc
  core.dispatchRpc = async (name, input, opts) => {
    const res = await dispatch(name, input, opts)
    if (name === 'get-state') {
      if (res?.delta) calls.delta += 1
      else calls.full += 1
    }
    return res
  }
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })
    const project = db.createProject({ name: '星航内核', mode: 'workspace', ownerAgentId: 'agent-builder', autoDispatch: false })
    const topic = db.createTopic({ projectId: project.id, title: '长任务进展同步', autopilot: false })
    db.appendTopicMessage(topic.id, { role: 'user', content: '跟进卡片执行进展' })

    const activeCard = db.createTodo({ projectId: project.id, topicId: topic.id, title: '实现受控进展接口', kind: 'research', spec: '验证卡片外 10 字摘要与抽屉内完整进展实时展示' })
    const workerSid = runtime.createSession({ role: 'builder', agentId: 'agent-builder', projectId: project.id }).id
    db.updateTodo(activeCard.id, { phase: 'building', sessionId: workerSid })

    const shortCard = db.createTodo({ projectId: project.id, topicId: topic.id, title: '补充权限单测', kind: 'research', spec: '验证 10 字以内短进展不加省略号' })
    const shortSid = runtime.createSession({ role: 'builder', agentId: 'agent-builder', projectId: project.id }).id
    db.updateTodo(shortCard.id, { phase: 'building', sessionId: shortSid })

    const failedCard = db.createTodo({ projectId: project.id, topicId: topic.id, title: '排查门禁失败', kind: 'research', spec: '验证失败保留最后进展' })
    const failedSid = runtime.createSession({ role: 'builder', agentId: 'agent-builder', projectId: project.id }).id
    db.updateTodo(failedCard.id, { phase: 'building', sessionId: failedSid })

    bridge = createMcpBridge({ tools: core.tools, makeRun: identity => ({ identity }), log: {} })
    await bridge.listen(0)
    const workerUrl = bridge.urlFor(bridge.issueToken({ sessionId: workerSid }))
    const shortUrl = bridge.urlFor(bridge.issueToken({ sessionId: shortSid }))
    const failedUrl = bridge.urlFor(bridge.issueToken({ sessionId: failedSid }))

    const shortProgress = '跑完单测与权限守卫' // 9 chars (<= 10, verbatim without ellipsis)
    const sProg = await mcpCall(shortUrl, 'update_todo_progress', { progress: shortProgress }, 1)
    assert.equal(sProg.isError, false, sProg.text)

    const failedProgress = '已跑完单测，门禁第 3 步失败并输出完整错误栈'
    const failedSummary = formatCardProgressSummary(failedProgress)
    assert.equal(failedSummary, '已跑完单测，门禁第…')
    const fProg = await mcpCall(failedUrl, 'update_todo_progress', { progress: failedProgress }, 2)
    assert.equal(fProg.isError, false, fProg.text)
    db.updateTodo(failedCard.id, { phase: 'failed', lastError: 'gate failed: rc=1' })

    web = createStandaloneServer({ core, runtime })
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)

    const DESKTOP = { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 }
    const MOBILE = { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 }
    await page.send('Emulation.setDeviceMetricsOverride', DESKTOP)
    await page.send('Page.enable')
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.pageErrors = []
      addEventListener('error', e => pageErrors.push(String(e.message)))
      addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
      window.streams = []
      window.EventSource = class extends EventSource {
        constructor(...args) { super(...args); streams.push(this) }
      }
      window.streamOpen = () => streams.length > 0 && streams.at(-1).readyState === EventSource.OPEN
    ` })

    const capture = async name => {
      if (!evidence) return
      mkdirSync(evidence, { recursive: true })
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const q = v => JSON.stringify(v)
    const evaluate = expr => page.evaluate(expr)
    const wait = expr => waitFor(() => evaluate(expr), 15000, expr)

    const readCardProgress = async cardId => evaluate(`(() => {
      const box = document.querySelector('[data-testid="todo-card-progress-' + ${q(cardId)} + '"]')
      const txt = document.querySelector('[data-testid="todo-card-progress-text-' + ${q(cardId)} + '"]')
      if (!box || !txt) return null
      const br = box.getBoundingClientRect()
      const tr = txt.getBoundingClientRect()
      return {
        text: txt.innerText.trim(),
        title: box.getAttribute('title') || '',
        boxH: Math.round(br.height),
        boxW: Math.round(br.width),
        boxRight: Math.round(br.right),
        textH: Math.round(tr.height),
        textScrollW: Math.round(txt.scrollWidth),
        textClientW: Math.round(txt.clientWidth),
        innerWidth: window.innerWidth,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }
    })()`)

    // 1. Open desktop zh light
    await page.send('Page.navigate', { url: `${base}/?theme=light&welcome=0&topic=${encodeURIComponent(topic.id)}` })
    await wait(`!!document.querySelector('[data-testid="todo-card-' + ${q(activeCard.id)} + '"]') && streamOpen()`)
    await waitCssSettled(evaluate, `[data-testid="todo-card-${activeCard.id}"]`, { label: 'desktop board initial settled' })

    // Initially activeCard has NO progress block; shortCard shows verbatim <=10 chars; failedCard shows truncated <=10 chars
    assert.equal(await evaluate(`!!document.querySelector('[data-testid="todo-card-progress-' + ${q(activeCard.id)} + '"]')`), false)
    const shortInfo = await readCardProgress(shortCard.id)
    assert.equal(shortInfo?.text, shortProgress, 'short <=10-char progress renders verbatim without ellipsis')
    assert.equal(shortInfo?.text.endsWith('…'), false)
    assert.ok(shortInfo.textH <= 24 && shortInfo.boxH <= 32, `short card progress stays single-line: ${JSON.stringify(shortInfo)}`)
    assert.ok(shortInfo.textScrollW <= shortInfo.textClientW + 1, `short <=10-char summary must not be CSS-clipped on desktop: ${JSON.stringify(shortInfo)}`)

    const failedInfo = await readCardProgress(failedCard.id)
    assert.equal(failedInfo?.text, failedSummary)
    assert.ok(Array.from(failedInfo.text).length <= CARD_PROGRESS_SUMMARY_MAX_CHARS)
    assert.ok(failedInfo.textScrollW <= failedInfo.textClientW + 1, `failed <=10-char summary must not be CSS-clipped on desktop: ${JSON.stringify(failedInfo)}`)
    assert.ok(failedInfo.title.includes(failedProgress), 'card title tooltip preserves full failed progress')

    // 2. Worker calls update_todo_progress over real MCP bridge -> live update via delta (0 full refetch)
    const fullBefore = calls.full
    const deltaBefore = calls.delta
    const longProgress1 = '已完成后端与权限守卫，正在补前端实时展示与卡片详情抽屉完整进展区'
    const longSummary1 = formatCardProgressSummary(longProgress1)
    assert.equal(longSummary1, '已完成后端与权限守…')
    now = Date.UTC(2026, 11, 19, 6, 35, 0) // 14:35 Asia/Shanghai
    const r1 = await mcpCall(workerUrl, 'update_todo_progress', { progress: longProgress1 }, 3)
    assert.equal(r1.isError, false, r1.text)

    await wait(`document.querySelector('[data-testid="todo-card-progress-text-' + ${q(activeCard.id)} + '"]')?.innerText?.trim() === ${q(longSummary1)}`)
    const liveCard1 = await readCardProgress(activeCard.id)
    assert.equal(liveCard1.text, longSummary1)
    assert.ok(Array.from(liveCard1.text).length <= CARD_PROGRESS_SUMMARY_MAX_CHARS)
    assert.equal(liveCard1.text.includes('正在补前端'), false, 'board card outside must NOT render full multi-line text')
    assert.ok(liveCard1.title.includes(longProgress1) && liveCard1.title.includes('14:35'), 'board card hover title keeps complete text and time')
    assert.ok(liveCard1.textH <= 24 && liveCard1.boxH <= 32, `board card progress stays single-line: ${JSON.stringify(liveCard1)}`)
    assert.ok(liveCard1.textScrollW <= liveCard1.textClientW + 1, `10-char summary fits completely on 4-column desktop card without CSS clipping: ${JSON.stringify(liveCard1)}`)
    assert.equal(calls.full, fullBefore, 'progress update must use delta sync, not full refetch')
    assert.ok(calls.delta > deltaBefore, 'at least one delta request ran')
    await settleFrames(evaluate, 2)
    await capture('desktop-board-live')

    // 3. Open card detail drawer -> FULL progress text inside card + live SSE update while drawer is open
    await evaluate(`document.querySelector('[data-testid="todo-card-' + ${q(activeCard.id)} + '"]')?.click()`)
    await wait(`document.querySelector('[data-testid="todo-progress-text"]')?.innerText?.trim() === ${q(longProgress1)}`)
    assert.equal(await evaluate(`document.querySelector('[data-testid="todo-progress-time"]')?.innerText?.includes('14:35')`), true)

    const longProgress2 = '全量门禁与变异红绿已通过，正在复核桌面与窄屏明暗双主题截图并整理交付报告'
    const longSummary2 = formatCardProgressSummary(longProgress2)
    assert.equal(longSummary2, '全量门禁与变异红绿…')
    now = Date.UTC(2026, 11, 19, 6, 48, 0) // 14:48 Asia/Shanghai
    const r2 = await mcpCall(workerUrl, 'update_todo_progress', { progress: longProgress2 }, 4)
    assert.equal(r2.isError, false, r2.text)

    await wait(`document.querySelector('[data-testid="todo-progress-text"]')?.innerText?.trim() === ${q(longProgress2)}`)
    assert.equal(await evaluate(`document.querySelector('[data-testid="todo-progress-time"]')?.innerText?.includes('14:48')`), true)
    await wait(`document.querySelector('[data-testid="todo-card-progress-text-' + ${q(activeCard.id)} + '"]')?.innerText?.trim() === ${q(longSummary2)}`)
    await waitCssSettled(evaluate, '.ic-drawer', { label: 'desktop drawer slide-in settled' })
    await waitCssSettled(evaluate, '[data-testid="todo-progress-card"]', { label: 'desktop drawer progress settled' })
    const drawerGeom = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="todo-progress-text"]')
      const r = el.getBoundingClientRect()
      return {
        len: Array.from(el.innerText.trim()).length,
        scrollH: el.scrollHeight,
        clientH: el.clientHeight,
        w: Math.round(r.width),
        h: Math.round(r.height),
      }
    })()`)
    assert.equal(drawerGeom.len, Array.from(longProgress2).length, 'drawer displays full progress without truncation')
    assert.ok(drawerGeom.scrollH <= drawerGeom.clientH + 2, `drawer progress not clipped: ${JSON.stringify(drawerGeom)}`)
    await capture('desktop-drawer-live')

    // 4. Reload browser -> persisted <=10-char summary on board & full text in drawer still intact
    await page.send('Page.reload', {})
    await wait(`document.querySelector('[data-testid="todo-card-progress-text-' + ${q(activeCard.id)} + '"]')?.innerText?.trim() === ${q(longSummary2)}`)
    const reloadedCard = await readCardProgress(activeCard.id)
    assert.ok(reloadedCard.title.includes('14:48') && reloadedCard.title.includes(longProgress2), 'reloaded card retains full tooltip with time')

    // 5. Switch to English + dark theme -> verify board card & detail drawer in EN dark, zero Han leakage, zero overflow
    const enProgress = 'Verified full test gate and mutation suite, preparing final UI verification summary'
    const enSummary = formatCardProgressSummary(enProgress)
    assert.equal(enSummary, 'Verified…')
    now = Date.UTC(2026, 11, 19, 6, 52, 0) // 14:52 Asia/Shanghai
    const r3 = await mcpCall(workerUrl, 'update_todo_progress', { progress: enProgress }, 5)
    assert.equal(r3.isError, false, r3.text)

    await evaluate(`localStorage.setItem('infinite-code:locale', 'en')`)
    await page.send('Page.navigate', { url: `${base}/?theme=dark&welcome=0&topic=${encodeURIComponent(topic.id)}` })
    await wait(`document.querySelector('[data-testid="todo-card-progress-text-' + ${q(activeCard.id)} + '"]')?.innerText?.trim() === ${q(enSummary)}`)
    await waitCssSettled(evaluate, `[data-testid="todo-card-progress-${activeCard.id}"]`, { label: 'desktop en dark board settled' })
    const enBoardInfo = await readCardProgress(activeCard.id)
    assert.equal(enBoardInfo.text, enSummary)
    assert.ok(enBoardInfo.textScrollW <= enBoardInfo.textClientW + 1, `English summary not CSS-clipped: ${JSON.stringify(enBoardInfo)}`)
    assert.match(enBoardInfo.title, /Latest progress/)
    assert.doesNotMatch(enBoardInfo.title, /\p{Script=Han}/u, 'English board progress title must have no Han chars')
    assert.doesNotMatch(enBoardInfo.text, /\p{Script=Han}/u, 'English board progress text must have no Han chars')
    assert.equal(await evaluate(`document.documentElement.scrollWidth <= window.innerWidth`), true, 'no desktop en dark board overflow')
    await capture('desktop-en-dark-board')

    await evaluate(`document.querySelector('[data-testid="todo-card-' + ${q(activeCard.id)} + '"]')?.click()`)
    await wait(`document.querySelector('[data-testid="todo-progress-text"]')?.innerText?.trim() === ${q(enProgress)}`)
    await waitCssSettled(evaluate, '.ic-drawer', { label: 'desktop en dark drawer slide-in settled' })
    await waitCssSettled(evaluate, '[data-testid="todo-progress-card"]', { label: 'desktop en dark drawer settled' })
    const enCardHead = await evaluate(`document.querySelector('[data-testid="todo-progress-card"] .ic-card-head')?.innerText || ''`)
    assert.match(enCardHead, /Execution progress/)
    assert.match(enCardHead, /Updated/)
    assert.doesNotMatch(enCardHead, /\p{Script=Han}/u, 'English progress header must have no Han chars')
    assert.equal(await evaluate(`document.documentElement.scrollWidth <= window.innerWidth`), true, 'no desktop en dark drawer overflow')
    await capture('desktop-en-dark-drawer')

    // 6. Narrow/Mobile 390×844 (zh light board + zh dark drawer)
    now = Date.UTC(2026, 11, 19, 6, 55, 0) // 14:55 Asia/Shanghai
    const r4 = await mcpCall(workerUrl, 'update_todo_progress', { progress: longProgress2 }, 6)
    assert.equal(r4.isError, false, r4.text)

    await evaluate(`localStorage.setItem('infinite-code:locale', 'zh')`)
    await page.send('Emulation.setDeviceMetricsOverride', MOBILE)
    await page.send('Page.navigate', { url: `${base}/?theme=light&welcome=0&topic=${encodeURIComponent(topic.id)}` })
    await wait(`innerWidth === 390 && (!!document.querySelector('[data-testid="phone-board"]') || !!document.querySelector('[data-testid="todo-card-' + ${q(activeCard.id)} + '"]'))`)
    if (await evaluate(`!!document.querySelector('[data-testid="phone-board"]')`)) {
      await evaluate(`document.querySelector('[data-testid="phone-board"]')?.click()`)
    }
    await wait(`document.querySelector('[data-testid="todo-card-progress-text-' + ${q(activeCard.id)} + '"]')?.innerText?.trim() === ${q(longSummary2)}`)
    await evaluate(`document.querySelector('[data-testid="todo-card-progress-' + ${q(activeCard.id)} + '"]')?.scrollIntoView({ block: 'center' })`)
    await waitCssSettled(evaluate, `[data-testid="todo-card-progress-${activeCard.id}"]`, { label: 'mobile light board settled' })
    const mobileBoard = await readCardProgress(activeCard.id)
    assert.equal(mobileBoard.text, longSummary2)
    assert.ok(mobileBoard.overflow <= 1, `mobile board horizontal overflow: ${JSON.stringify(mobileBoard)}`)
    assert.ok(mobileBoard.boxW > 120 && mobileBoard.boxH <= 32 && mobileBoard.textH <= 24, `mobile single-line progress block: ${JSON.stringify(mobileBoard)}`)
    assert.ok(mobileBoard.boxRight <= mobileBoard.innerWidth + 1, `mobile progress block within viewport: ${JSON.stringify(mobileBoard)}`)
    await capture('mobile-board')

    // Mobile 390×844 dark drawer -> full progress text inside drawer
    await page.send('Page.navigate', { url: `${base}/?theme=dark&welcome=0&topic=${encodeURIComponent(topic.id)}` })
    await wait(`innerWidth === 390 && (!!document.querySelector('[data-testid="phone-board"]') || !!document.querySelector('[data-testid="todo-card-' + ${q(activeCard.id)} + '"]'))`)
    if (await evaluate(`!!document.querySelector('[data-testid="phone-board"]')`)) {
      await evaluate(`document.querySelector('[data-testid="phone-board"]')?.click()`)
    }
    await wait(`!!document.querySelector('[data-testid="todo-card-' + ${q(activeCard.id)} + '"]')`)
    await evaluate(`document.querySelector('[data-testid="todo-card-' + ${q(activeCard.id)} + '"]')?.click()`)
    await wait(`document.querySelector('[data-testid="todo-progress-text"]')?.innerText?.trim() === ${q(longProgress2)}`)
    await waitCssSettled(evaluate, '.ic-drawer', { label: 'mobile dark drawer slide-in settled' })
    await evaluate(`document.querySelector('[data-testid="todo-progress-card"]')?.scrollIntoView({ block: 'center' })`)
    await waitCssSettled(evaluate, '[data-testid="todo-progress-card"]', { label: 'mobile dark drawer settled' })
    const mobileDrawer = await evaluate(`(() => {
      const card = document.querySelector('[data-testid="todo-progress-card"]')
      const txt = document.querySelector('[data-testid="todo-progress-text"]')
      const r = card.getBoundingClientRect()
      return {
        text: txt.innerText.trim(),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        w: Math.round(r.width),
        h: Math.round(r.height),
        right: Math.round(r.right),
        innerWidth: window.innerWidth,
      }
    })()`)
    assert.equal(mobileDrawer.text, longProgress2)
    assert.ok(mobileDrawer.overflow <= 1, `mobile drawer horizontal overflow: ${JSON.stringify(mobileDrawer)}`)
    assert.ok(mobileDrawer.right <= mobileDrawer.innerWidth + 1, `mobile drawer progress within viewport: ${JSON.stringify(mobileDrawer)}`)
    await capture('mobile-drawer-dark')

    // 7. Complete activeCard -> progress clears on board automatically while failedCard keeps its summary
    await page.send('Emulation.setDeviceMetricsOverride', DESKTOP)
    await page.send('Page.navigate', { url: `${base}/?theme=light&welcome=0&topic=${encodeURIComponent(topic.id)}` })
    await wait(`innerWidth === 1440 && !!document.querySelector('[data-testid="todo-card-progress-' + ${q(activeCard.id)} + '"]') && streamOpen()`)
    db.updateTodo(activeCard.id, { phase: 'review', deliverable: { delivered: true, text: '完整交付结论与核验说明，满足长度阈值要求' } })
    await core.completeTodo({ todoId: activeCard.id, caller: 'chief' })
    await wait(`!document.querySelector('[data-testid="todo-card-progress-' + ${q(activeCard.id)} + '"]') && !document.querySelector('.ic-flip-ghost')`)
    assert.equal(await evaluate(`document.querySelector('[data-testid="todo-card-progress-text-' + ${q(failedCard.id)} + '"]')?.innerText?.trim()`), failedSummary, 'failed card keeps progress summary')
    await waitCssSettled(evaluate, `[data-testid="todo-card-${activeCard.id}"]`, { label: 'completed card flight settled' })
    await capture('desktop-after-complete')

    const errors = await evaluate('window.pageErrors || []')
    assert.deepEqual(errors, [], `unexpected page errors: ${JSON.stringify(errors)}`)
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    await bridge?.close()
    core.dispose()
    runtime.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})
