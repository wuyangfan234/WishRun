// @tier render @area board cards
// IC_K188_EVIDENCE=1 node --test test/k188-state-sync-render.test.mjs
// #188 真渲染：真内核（SQLite / RPC / SSE）+ 真浏览器。密集事件下工作台只发增量请求；通知、待答复、活动遥测、
// 删除、乱序 / 重复 / 丢帧、不认识的事件、SSE 重连、第二个标签页、不支持增量的旧内核，页面都与数据库一致。
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, sleep, stop, waitFor } from './helpers/real-render.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K188_EVIDENCE === '1' && evidenceOut('k188')

renderTest('#188 真渲染：密集事件只发增量；通知 / 活动 / 删除 / 乱序 / 丢帧 / 重连 / 双标签页 / 旧内核下页面与数据库一致', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 110000,
}, async (signal, t) => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k188-render-')
  let web, browser, page, second
  let turn
  const runtime = createSessionRuntime({
    dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
    adapter: {
      onUpdate() { return () => {} },
      async createSession({ sessionId }) { return { sessionId } },
      prompt() { turn = Promise.withResolvers(); return turn.promise },
      async cancel() { turn?.resolve({ stopReason: 'cancelled' }) },
    },
  })
  // The kernel's own frames go out as in main.mjs; `mute` loses them on the way (a frame that never arrives).
  let mute = false
  const core = createOrchestrator({
    dataDir: root, workspaceDir: root, runtime, log: {},
    emitEvent(type, data) { if (!mute) web?.broadcast({ type, data }) },
  })
  // get-state as the browser calls it: counted (with the rows each delta answer carries), and answered like a kernel
  // without delta support while `legacy`.
  const calls = { full: 0, delta: 0 }
  const travelled = { todos: new Set(), topics: new Set() }
  let legacy = false
  // While `hold` is set, an answer the kernel has built stays on its way until the test lets it go.
  let hold = null
  let held = 0
  const dispatch = core.dispatchRpc
  core.dispatchRpc = async (name, input, opts) => {
    if (name !== 'get-state') return dispatch(name, input, opts)
    const res = await dispatch(name, legacy && input ? { ...input, delta: undefined } : input, opts)
    if (hold) {
      held += 1
      await hold.promise
    }
    if (res?.delta) {
      calls.delta += 1
      for (const key of ['todos', 'topics']) for (const row of res[key]) travelled[key].add(row.id)
    } else calls.full += 1
    return res
  }
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.startupRecovery
    const db = core.db
    db.updateSettings({ onboardingCompleted: true })
    const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
    const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
    const side = db.createTopic({ projectId: project.id, title: '潮汐表', autopilot: false })
    db.appendTopicMessage(side.id, { role: 'user', content: '潮汐表先放一放' })
    db.appendTopicMessage(topic.id, { role: 'user', content: '先导入观测点' })
    const mk = (title, phase) => {
      const { id } = db.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'research' })
      if (phase) db.updateTodo(id, { phase })
      return id
    }
    for (let i = 0; i < 6; i += 1) mk(`已发布第 ${i + 1} 批`, 'done')
    const building = mk('导入观测点', 'building')
    const proofing = mk('校对图例', 'building')
    const drawing = mk('绘制等高线')
    const doomed = mk('临时草稿')
    const asking = mk('确认坐标系')
    db.updateTodo(asking, { sessionId: runtime.createSession({ agent: 'hermes' }).id, agentId: 'agent-builder' })
    const frame = (type, data) => web.broadcast({ type, data: { ...data, timestamp: Date.now() } })

    web = createStandaloneServer({ core, runtime })
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })

    const prepare = async (pg, viewport) => {
      await pg.send('Emulation.setDeviceMetricsOverride', viewport)
      await pg.send('Page.enable')
      await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: `
        localStorage.setItem('infinite-code:locale', 'zh')
        window.pageErrors = []
        addEventListener('error', e => pageErrors.push(String(e.message)))
        addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
        window.streams = []
        window.EventSource = class extends EventSource {
          constructor(...args) { super(...args); streams.push(this) }
        }
        window.streamOpen = () => streams.length > 0 && streams.at(-1).readyState === EventSource.OPEN
        window.card = id => document.querySelector('[data-testid="todo-card-' + id + '"]')
        window.cardText = id => card(id)?.innerText || ''
        window.inLane = (id, lane) => Boolean(document.querySelector('[data-testid="lane-' + lane + '"] [data-testid="todo-card-' + id + '"]'))
        window.toasts = () => [...document.querySelectorAll('.ic-toast')].map(el => el.innerText)
        window.syncStats = () => JSON.parse(JSON.stringify(window.__icStateSync?.stats || {}))
      ` })
    }
    const DESKTOP = { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 }
    const MOBILE = { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 }
    const open = async (pg, what) => {
      const baseFull = calls.full
      await pg.send('Page.navigate', { url: `${base}/?theme=light&welcome=0&topic=${encodeURIComponent(topic.id)}` })
      await waitFor(() => pg.evaluate(`!!card(${JSON.stringify(building)}) && streamOpen() && Boolean(document.querySelector('[data-ic-ready="true"]'))`), 30000, `${what}: board rendered, stream open`)
      // The view settles (active topic → one more full snapshot) before anything is counted:
      // wait for a quiet window on calls.full instead of a blind 900ms sleep that can race under CPU load.
      let lastFull = calls.full
      let stableSince = performance.now()
      await waitUntil(() => {
        if (calls.full !== lastFull) {
          lastFull = calls.full
          stableSince = performance.now()
          return false
        }
        return calls.full > baseFull && (performance.now() - stableSince) >= 400
      }, { timeoutMs: 8000, intervalMs: 50, label: `${what}: initial full snapshots settled` })
    }
    const capture = async (name, pg = page) => {
      if (!evidence) return
      mkdirSync(evidence, { recursive: true })
      const { data } = await pg.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, name + '.png'), Buffer.from(data, 'base64'))
    }
    const q = id => JSON.stringify(id)

    page = await openPage(debugPort)
    await prepare(page, DESKTOP)
    await open(page, 'desktop')
    const wait = (expr, pg = page) => waitFor(() => pg.evaluate(expr), 15000, expr)
    const stats = (pg = page) => pg.evaluate('syncStats()')
    assert.ok(calls.full >= 1 && calls.delta === 0, `first load is the full snapshot (${JSON.stringify(calls)})`)
    const loaded = { ...calls }
    assert.equal((await stats()).delta, 0)

    // ── 1. Dense events: three seconds of real writes + frames, about 20 a second.
    travelled.todos.clear()
    travelled.topics.clear()
    const started = Date.now()
    const FRAMES = 60
    for (let i = 1; i <= FRAMES; i += 1) {
      if (i % 3 === 1) {
        db.updateTodo(proofing, { modelState: { configId: 'cfg', modelId: 'm', actualModelId: 'm', contextUsed: 1000 + i, contextWindow: 200000 } })
        frame('core.todo.model.applied', { todoId: proofing })
      } else if (i % 3 === 2) {
        const message = db.appendTopicMessage(side.id, { role: 'assistant', content: `潮位 ${i}` })
        frame('core.topic.message', { topicId: side.id, message })
      } else {
        db.updateTodo(drawing, { title: `绘制等高线 第 ${i} 版` })
        frame('core.todo.updated', { todoId: drawing })
      }
      await sleep(50)
    }
    await wait(`cardText(${q(drawing)}).includes('第 ${FRAMES} 版')`)
    await sleep(400)
    const elapsed = Date.now() - started
    const dense = { full: calls.full - loaded.full, delta: calls.delta - loaded.delta }
    t.diagnostic(`dense: ${FRAMES} frames in ${elapsed} ms → ${dense.delta} delta + ${dense.full} full get-state`)
    assert.equal(dense.full, 0, 'no full snapshot while events keep coming')
    assert.ok(dense.delta >= 3, `${dense.delta} delta requests`)
    assert.ok(dense.delta <= Math.ceil(elapsed / 180) + 2, `${dense.delta} requests in ${elapsed} ms: at most one per 180 ms window`)
    // Of the 11 cards and 2 topics on the page, only the rows that were written travelled.
    assert.deepEqual([...travelled.todos].sort(), [proofing, drawing].sort(), 'cards carried by the delta answers')
    assert.deepEqual([...travelled.topics], [side.id], 'topic rows carried by the delta answers')
    const afterDense = await stats()
    assert.equal(afterDense.delta, dense.delta, 'every delta answer was merged')
    assert.equal(afterDense.errors, 0)
    assert.equal(await page.evaluate(`cardText(${q(drawing)}).includes('第 ${FRAMES} 版') && inLane(${q(drawing)}, 'todo')`), true)
    await capture('desktop-dense')

    // ── 2. A question asked by the kernel (its own frames): badge, inbox count and popup come from a merged delta.
    await core.askUser({ todoId: asking, title: '用哪个坐标系？', options: ['WGS-84', 'CGCS2000'] })
    await wait(`cardText(${q(asking)}).includes('待答复') && document.querySelector('.ic-inbox-pill-count')?.innerText === '1'`)
    await wait("toasts().some(text => text.includes('等你回复'))")
    await capture('desktop-question')

    // ── 3. A card finishes: done lane + the completion popup, once.
    db.updateTodo(proofing, { phase: 'done' })
    frame('core.todo.completed', { todoId: proofing })
    await wait(`inLane(${q(proofing)}, 'done') && toasts().some(text => text.includes('已完成') && text.includes('校对图例'))`)

    // ── 4. Live activity. Its frame is patched in at once, also while a delta is on its way: that answer was built
    // before the frame and does not undo it. The next delta then compares what the card shows with the kernel's own
    // activity state — none here (the frame was made up), as if the frame that ends an activity had been lost.
    hold = Promise.withResolvers()
    db.updateTodo(drawing, { title: '绘制等高线 终版' })
    frame('core.todo.updated', { todoId: drawing })
    await waitFor(() => held > 0, 15000, 'a delta answer is on its way')
    frame('core.todo.activity', { todoId: building, liveActivity: { stage: 'building', activeTool: 'bash', lastTool: 'bash', currentCommand: 'npm test', toolCalls: 3, thinking: false, startedAt: Date.now(), updatedAt: Date.now() } })
    await wait(`cardText(${q(building)}).includes('bash · npm test')`)
    assert.equal(await page.evaluate(`cardText(${q(drawing)}).includes('终版')`), false, 'the answer has not arrived yet')
    hold.resolve()
    hold = null
    await wait(`cardText(${q(drawing)}).includes('终版')`)
    await sleep(300)
    assert.equal(await page.evaluate(`cardText(${q(building)}).includes('bash · npm test')`), true, 'the answer built before the frame did not undo it')
    await capture('desktop-activity')
    frame('core.todo.model.applied', { todoId: drawing })
    await wait(`!cardText(${q(building)}).includes('bash · npm test')`)
    assert.equal(await page.evaluate(`!!card(${q(building)}) && inLane(${q(building)}, 'active')`), true)

    // ── 5. Frames that never arrive: a retitled live card, a retitled finished card, a card created and closed
    // elsewhere and a deleted card all show up with the next frame of any card.
    mute = true
    db.updateTodo(building, { title: '导入观测点（事件丢失）' })
    db.updateTodo(proofing, { title: '校对图例（完成后改名）' })
    const silent = mk('别处直接关闭的卡', 'closed')
    await core.deleteTodoSafely({ todoId: doomed })
    mute = false
    assert.ok(!db.getTodo(doomed), 'the card is gone from the database')
    await sleep(500)
    assert.equal(await page.evaluate(`!!card(${q(doomed)}) && !card(${q(silent)}) && !cardText(${q(building)}).includes('事件丢失')`), true, 'nothing told the tab yet')
    frame('core.todo.model.applied', { todoId: drawing })
    await wait(`cardText(${q(building)}).includes('事件丢失') && !card(${q(doomed)})`)
    await wait(`inLane(${q(silent)}, 'done') && cardText(${q(proofing)}).includes('完成后改名')`)

    // ── 6. The same frame three times, then an older frame arriving late: rows come from the database, not the frame.
    db.updateTodo(drawing, { phase: 'done' })
    for (let i = 0; i < 3; i += 1) frame('core.todo.completed', { todoId: drawing })
    frame('core.todo.build.started', { todo: { id: drawing, phase: 'building', title: '绘制等高线 旧标题' } })
    // In the done lane and visible again (the card is hidden while its copy flies over from the old lane).
    await wait(`inLane(${q(drawing)}, 'done') && cardText(${q(drawing)}).includes('终版')`)
    await sleep(600)
    assert.deepEqual(await page.evaluate(`[inLane(${q(drawing)}, 'done'), inLane(${q(drawing)}, 'active'), inLane(${q(drawing)}, 'todo'), cardText(${q(drawing)}).includes('终版'), cardText(${q(drawing)}).includes('旧标题')]`),
      [true, false, false, true, false], 'the late frame changed nothing: done lane, the title of the database')
    assert.equal(await page.evaluate("toasts().filter(text => text.includes('已完成') && text.includes('绘制等高线')).length"), 1, 'one completion popup')
    assert.deepEqual({ full: calls.full - loaded.full, errors: (await stats()).errors }, { full: 0, errors: 0 }, 'still no full snapshot since the first load')
    await capture('desktop-done')

    // ── 7. An event the sync does not interpret takes the full snapshot.
    const tides = db.createProject({ name: '潮汐观测站', ownerAgentId: 'agent-builder', autoDispatch: false })
    frame('core.project.updated', { projectId: tides.id })
    await wait("document.body.innerText.includes('潮汐观测站')")
    assert.equal(calls.full - loaded.full, 1)
    assert.equal((await stats()).fullReasons['unrecognised-event'], 1)

    // ── 8. The stream drops: what happened meanwhile arrives with the full snapshot of the reconnect.
    const beforeDrop = { full: calls.full, streams: await page.evaluate('streams.length') }
    await page.evaluate("streams.at(-1).dispatchEvent(new Event('error'))")
    await waitFor(() => page.evaluate('streams.at(-1).readyState === EventSource.CLOSED'), 5000, 'stream closed after error')
    db.updateTodo(building, { title: '导入观测点（断线期间）' })
    frame('core.todo.updated', { todoId: building })
    await sleep(600)
    assert.equal(await page.evaluate(`cardText(${q(building)}).includes('断线期间')`), false, 'no stream, no frame')
    await wait(`streams.length > ${beforeDrop.streams} && streamOpen() && cardText(${q(building)}).includes('断线期间')`)
    assert.ok(calls.full > beforeDrop.full, 'the reconnect asked for the full snapshot')
    await sleep(600)

    // ── 9. A second tab; a card created through one tab's RPC shows in both, each by its own delta.
    second = await openPage(debugPort, { newTab: true })
    await prepare(second, DESKTOP)
    await open(second, 'second tab')
    const beforeTabs = { ...calls, first: await stats(), second: await stats(second) }
    const created = await second.evaluate(`fetch('/api/rpc/create-todo', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: { projectId: ${q(project.id)}, topicId: ${q(topic.id)}, title: '第二个标签页建的卡', kind: 'research' } }),
    }).then(r => r.json()).then(r => r.result?.todo?.id || r.result?.id || '')`)
    assert.ok(created, 'create-todo answered with the new card')
    for (const pg of [page, second]) await wait(`!!card(${q(created)})`, pg)
    db.updateTodo(created, { phase: 'building' })
    frame('core.todo.build.started', { todoId: created })
    for (const pg of [page, second]) await wait(`inLane(${q(created)}, 'active')`, pg)
    assert.equal(calls.full, beforeTabs.full, 'neither tab asked for a full snapshot')
    assert.ok((await stats()).delta > beforeTabs.first.delta && (await stats(second)).delta > beforeTabs.second.delta, 'both tabs merged deltas')
    // The tab in the background keeps syncing but paints nothing (no animation frames): each is read in front.
    await wait(`cardText(${q(created)}).includes('第二个标签页建的卡')`, second)
    await capture('second-tab', second)
    await page.send('Page.bringToFront')
    await wait(`cardText(${q(created)}).includes('第二个标签页建的卡')`)
    await capture('first-tab')

    // ── 10. A kernel that does not answer deltas: the tab takes its full snapshots and stays correct.
    legacy = true
    db.updateTodo(created, { title: '旧内核下改的标题' })
    frame('core.todo.updated', { todoId: created })
    await wait(`cardText(${q(created)}).includes('旧内核下改的标题')`)
    db.updateTodo(created, { title: '旧内核下再改' })
    frame('core.todo.updated', { todoId: created })
    await wait(`cardText(${q(created)}).includes('旧内核下再改')`)
    const old = await stats()
    assert.equal(old.fullReasons['kernel-sent-full'], 1)
    assert.ok(old.fullReasons['kernel-without-delta'] >= 1)
    legacy = false
    // The second tab is really gone (it would stay on full snapshots until its stream reconnects).
    await second.send('Page.navigate', { url: 'about:blank' })
    second.close()
    second = null

    // ── 11. Phone viewport: the same page under 390×844, dense frames, deltas only.
    await prepare(page, MOBILE)
    await open(page, 'mobile')
    const mobileLoaded = { ...calls }
    for (let i = 1; i <= 24; i += 1) {
      db.updateTodo(building, { title: `导入观测点 手机第 ${i} 版` })
      frame('core.todo.updated', { todoId: building })
      const message = db.appendTopicMessage(topic.id, { role: 'assistant', content: `观测点进度 ${i}` })
      frame('core.topic.message', { topicId: topic.id, message })
      await sleep(50)
    }
    await wait(`cardText(${q(building)}).includes('手机第 24 版') && document.body.innerText.includes('观测点进度 24')`)
    await sleep(300)
    assert.equal(calls.full - mobileLoaded.full, 0, 'phone: no full snapshot while events keep coming')
    assert.ok(calls.delta - mobileLoaded.delta >= 2)
    assert.equal(await page.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), true, 'phone: no horizontal overflow')
    await capture('mobile-chat')
    // The board panel of the phone layout follows the same deltas.
    await page.evaluate("document.querySelector('[data-testid=chat-back]').click()")
    await wait("!!document.querySelector('[data-testid=phone-board]')")
    await page.evaluate("document.querySelector('[data-testid=phone-board]').click(); for (const close of document.querySelectorAll('.ic-toast button')) close.click()")
    db.updateTodo(building, { title: '导入观测点 手机看板实时' })
    frame('core.todo.updated', { todoId: building })
    await wait(`cardText(${q(building)}).includes('手机看板实时')`)
    await page.evaluate(`card(${q(building)}).scrollIntoView({ block: 'center' })`)
    await sleep(300)
    assert.equal(calls.full - mobileLoaded.full, 0)
    assert.equal(await page.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), true, 'phone board: no horizontal overflow')
    await capture('mobile-board')
    assert.deepEqual(await page.evaluate('pageErrors'), [], 'no page error')
  } catch (err) {
    if (page) t.diagnostic(await page.evaluate('JSON.stringify({ sync: syncStats(), errors: pageErrors, text: document.body.innerText.slice(0, 500) })').catch(() => ''))
    t.diagnostic(`get-state calls: ${JSON.stringify(calls)}`)
    throw err
  } finally {
    unwatch()
    second?.close()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    core.dispose()
    runtime.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})
