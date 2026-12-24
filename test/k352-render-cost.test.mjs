// @tier render @area topics board
// #352 What the page renders, counted in a real browser on a real kernel:
//  - the chat history is drawn again for a change that shows in it (an echo, a copied mark, an opened failure group, a
//    card or an agent it names, the language, an earlier page, the saved reply) and for nothing else, a key press or a
//    streamed delta least of all
//  - the board's one-second clock renders the running cards and no other
// Renders are counted and the clock is moved by hand, so nothing here depends on how fast the machine is.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { buildCountedFrontend } from './helpers/counted-frontend.mjs'
import { createDeferredGate, settleFrames, waitUntil } from './helpers/deterministic.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const options = { skip: !binary && '未找到 Chromium 或 Chrome', timeout: 90_000 }
const q = JSON.stringify

// `drawn`: the text of every message body rendered. `cards`: renders per board card.
const PROBES = {
  'RichContent.jsx': { component: 'RichContent', code: 'globalThis.drawn.push(content)' },
  'KanbanBoard.jsx': { component: 'TodoCard', code: 'globalThis.cards[card.id] = (globalThis.cards[card.id] || 0) + 1' },
}

const PAGE = `
  window.drawn = []
  window.cards = {}
  window.pageErrors = []
  addEventListener('error', e => pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
  if (!localStorage.getItem('infinite-code:locale')) localStorage.setItem('infinite-code:locale', 'zh')
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text } } })
  // While held, the open conversation hears nothing from its own session. The workbench stream goes on.
  window.heldFrames = null
  window.EventSource = class extends EventSource {
    set onmessage(fn) {
      super.onmessage = evt => {
        if (heldFrames && this.url.includes('/api/sessions/')) heldFrames.push(() => fn(evt))
        else fn(evt)
      }
    }
  }
  const realFetch = window.fetch
  window.fetch = (url, init) => heldFrames && String(url).includes('/api/sessions/')
    ? Promise.reject(new TypeError('Failed to fetch')) : realFetch(url, init)
  window.byId = id => document.querySelector('[data-testid="' + id + '"]')
  window.input = () => byId('chat-composer-input')
  window.rows = text => [...document.querySelectorAll('.ic-chat-history .ic-msg')].filter(el => el.innerText.includes(text))
`

// Time stands still until tick(): every one-second timer of the page fires once, one second later.
const CLOCK = `
  const seconds = new Map()
  const { setInterval: set, clearInterval: clear } = window
  let id = 1e9
  window.setInterval = (fn, ms, ...args) => {
    if (ms !== 1000) return set(fn, ms, ...args)
    seconds.set(++id, () => fn(...args))
    return id
  }
  window.clearInterval = key => { if (!seconds.delete(key)) clear(key) }
  let now = Date.now()
  Date.now = () => now
  window.tick = () => { now += 1000; for (const fn of [...seconds.values()]) fn() }
`

function pageTest(title, { seed, script = '' }, body) {
  renderTest(title, options, async (signal, t) => {
    const [debugPort] = await freePorts(1)
    const root = makeTempRoot('ic-k352-')
    let web, browser, page
    const turns = []
    const handlers = new Set()
    const runtime = createSessionRuntime({
      dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
      adapter: {
        onUpdate(fn) { handlers.add(fn); return () => handlers.delete(fn) },
        async createSession({ sessionId }) { return { sessionId } },
        prompt() { const turn = Promise.withResolvers(); turns.push(turn); return turn.promise },
        async cancel() { turns.at(-1)?.resolve({ stopReason: 'cancelled' }) },
      },
    })
    const core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    const net = { gate: null, snapshots: 0 }
    const dispatch = core.dispatchRpc
    core.dispatchRpc = async (name, ...args) => {
      if (name === 'send-topic-message' && net.gate) await net.gate.enter()
      const res = await dispatch(name, ...args)
      if (name === 'get-state') net.snapshots += 1
      return res
    }
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      await core.startupRecovery
      const { db } = core
      db.updateSettings({ onboardingCompleted: true })
      const seeded = seed(db)
      const dist = join(root, 'dist')
      await buildCountedFrontend(dist, PROBES)
      web = createStandaloneServer({ core, runtime, webDistDir: dist })
      const { port } = await web.listen(0)
      browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
      page = await openPage(debugPort)
      const { evaluate, send } = page
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })
      await send('Page.enable')
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `{${PAGE}\n${script}}` })
      const wait = (expr, what = expr) => waitFor(() => evaluate(expr), what)
      const ui = {
        evaluate, wait,
        // The page has asked for everything it is going to ask for on its own.
        async quiet() {
          let seen = -1
          let since = 0
          await waitUntil(() => {
            if (net.snapshots !== seen) { seen = net.snapshots; since = performance.now(); return false }
            return performance.now() - since >= 400
          }, { label: 'snapshots settled' })
          await settleFrames(evaluate, 2)
        },
        async type(text) {
          await evaluate('input().focus()')
          for (const ch of text) await send('Input.insertText', { text: ch })
          await wait(`input().value.endsWith(${q(text)})`)
        },
        async pressEnter() {
          for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
        },
        // An event about cards and topics: the page asks for what differs and keeps every other row as it is.
        changed: () => web.broadcast({ type: 'core.wake', data: {} }),
        stream(topicId, text) {
          for (const fn of handlers) fn({ sessionId: db.getTopic(topicId).sessionId, type: 'text.delta', text })
        },
      }
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&topic=${seeded.topic.id}` })
      await wait("!!document.querySelector('[data-ic-ready=true]') && !!input()", 'workbench ready')
      await ui.quiet()
      await body({ ui, net, db, turns, ...seeded })
      assert.deepEqual(await evaluate('pageErrors'), [])
    } catch (err) {
      if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 1500)').catch(() => ''))
      throw err
    } finally {
      net.gate?.release()
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await web?.close()
      core.dispose()
      runtime.close()
      removeTempRoot(root)
    }
  })
}

pageTest('#352 真渲染：流式途中打字和增量不重画历史；回显、复制、失败组、卡号、改名、切语言、加载更早、回复落库都立即更新', {
  seed(db) {
    const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
    const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
    let createdAt = Date.now() - 90 * 60_000
    const add = (role, content, meta) => db.appendTopicMessage(topic.id, { role, content, createdAt: createdAt += 60_000, ...(meta ? { meta } : {}) })
    for (let n = 1; n <= 25; n += 1) { add('user', `第 ${n} 问。`); add('assistant', `第 ${n} 答。`) }
    add('user', '[自动唤醒] 任务卡已完成', { automatedWake: true, trigger: 'completed', todoId: 'td-later' })
    for (let n = 1; n <= 3; n += 1) add('system', `执行失败：第 ${n} 次`, { kind: 'run_failed', error: `HTTP 500 第 ${n} 次`, errorCode: 'provider_http_500' })
    add('user', '最后一问。')
    add('assistant', '最后一答。')
    return { project, topic }
  },
}, async ({ ui, net, db, turns, project, topic }) => {
  const { evaluate, wait } = ui
  const group = "byId('failure-group')"
  const answer = "rows('最后一答。')[0]"

  // ── The #349 echo comes in, and the kernel's message takes over the same element.
  net.gate = createDeferredGate()
  await ui.type('核对图例')
  await ui.pressEnter()
  await net.gate.waitEntered()
  await wait("rows('核对图例').length === 1 && rows('核对图例')[0].innerText.includes('发送中…')")
  await evaluate("void (window.echo = rows('核对图例')[0])")
  net.gate.release()
  net.gate = null
  await wait("!document.querySelector('[data-sending]') && !echo.innerText.includes('发送中…')")
  assert.equal(await evaluate("rows('核对图例').length === 1 && rows('核对图例')[0] === echo"), true)
  await waitFor(() => turns.length === 1, 'turn started')
  ui.stream(topic.id, '正在核对')
  await wait("byId('live-run-block')?.innerText.includes('正在核对')")
  await ui.quiet()

  // ── Typing and streaming: the running reply is drawn, no message above it is.
  await evaluate('void (drawn.length = 0)')
  for (const [ch, delta] of [['先', '，第一批'], ['看', '，第二批'], ['图', '，第三批']]) {
    await ui.type(ch)
    ui.stream(topic.id, delta)
    await wait(`byId('live-run-block').innerText.includes(${q(delta)})`)
  }
  assert.ok(await evaluate("drawn.filter(text => text.startsWith('正在核对')).length >= 3"), 'the counter counts')
  assert.deepEqual(await evaluate("drawn.filter(text => !text.startsWith('正在核对'))"), [], 'no history message drawn')

  // ── Copied mark on and off again.
  await evaluate(`${answer}.querySelector('.ic-msg-act-btn').click()`)
  await wait(`!!${answer}.querySelector('.ic-msg-act-btn.is-done')`)
  assert.equal(await evaluate('copied'), '最后一答。')
  assert.ok(await evaluate("drawn.includes('最后一答。')"), 'and history does count when it is drawn')
  await wait(`!${answer}.querySelector('.ic-msg-act-btn.is-done')`)

  // ── Failure group open and closed.
  assert.equal(await evaluate("rows('执行失败').length"), 0)
  await evaluate("byId('failure-group-toggle').click()")
  await wait(`${group}.dataset.expanded === 'true' && rows('执行失败').length === 3`)
  await evaluate("byId('failure-group-toggle').click()")
  await wait(`${group}.dataset.expanded === 'false' && rows('执行失败').length === 0`)

  // ── A reminder names its card once the page knows it, a reply its author by the current name.
  assert.doesNotMatch(await evaluate("byId('topic-wake-notice').innerText"), /#/)
  const card = db.createTodo({ id: 'td-later', projectId: project.id, topicId: topic.id, title: '导入观测点', kind: 'research' })
  ui.changed()
  await wait(`byId('topic-wake-notice').innerText.includes('#${card.number} ')`)
  const chief = db.listAgents().find(a => a.role === 'chief')
  assert.equal(await evaluate(`${answer}.innerText.includes('领航员')`), false)
  db.saveAgent({ ...chief, name: '领航员' })
  ui.changed()
  await wait(`${answer}.innerText.includes('领航员')`)

  // ── Language, there and back.
  const words = `[${group}.innerText, rows('最后一问。')[0].innerText].join(' ')`
  await evaluate("byId('topbar-locale').click()")
  await wait(`/Hiding 3 failures[^]*You/.test(${words})`)
  await evaluate("byId('topbar-locale').click()")
  await wait(`/已隐藏 3 条失败记录[^]*你/.test(${words})`)

  // ── The saved reply is in the snapshot before the session says the turn is over. It is on screen once in every
  // commit: as the running turn, then as a message. (Before any earlier page is opened: from then on the list is new with
  // every snapshot anyway.)
  await evaluate(`
    window.heldFrames = []
    window.copies = new Set()
    new MutationObserver(() => copies.add(rows('正在核对').length)).observe(document.body, { childList: true, subtree: true })
  `)
  turns[0].resolve({ stopReason: 'end_turn' })
  await wait("!byId('live-run-block') && rows('正在核对').length === 1", 'the saved reply')
  assert.equal(await evaluate("rows('正在核对')[0].dataset.testid"), 'assistant-msg')
  await evaluate('for (const frame of heldFrames.splice(0)) frame(); void (window.heldFrames = null)')
  await ui.quiet()
  assert.deepEqual(await evaluate('[...copies]'), [1])

  // ── The next question is on its way in the same list, and the earlier page comes in while its reply is streaming.
  assert.equal(await evaluate('input().value'), '先看图')
  await ui.pressEnter()
  await waitFor(() => turns.length === 2, 'second turn started')
  ui.stream(topic.id, '再看一遍')
  await wait("byId('live-run-block')?.innerText.includes('再看一遍') && rows('先看图').length === 1")
  await ui.quiet()
  assert.equal(await evaluate("rows('第 1 问。').length"), 0)
  await evaluate("byId('history-load-older').click()")
  await wait("rows('第 1 问。').length === 1")
  assert.equal(await evaluate("rows('')[0] === rows('第 1 问。')[0] && !!byId('live-run-block')"), true, 'on top, and the reply goes on')
})

pageTest('#352 真渲染：看板每秒时钟只重渲染运行列，运行卡计时每秒前进一秒；切语言时每张卡都换文字', {
  seed(db) {
    const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
    const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
    const card = (title, phase) => db.updateTodo(db.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'research' }).id, { phase }).id
    return {
      topic,
      running: [card('绘制等高线', 'building'), card('校对图例', 'reviewing')],
      idle: [card('导入观测点', 'todo'), card('确认坐标系', 'confirm'), card('核对比例尺', 'review'), card('整理编号', 'failed'), card('归档旧图', 'done')],
    }
  },
  script: CLOCK,
}, async ({ ui, db, running, idle }) => {
  const { evaluate, wait } = ui
  const all = [...running, ...idle]
  assert.equal(await evaluate(`${q(all)}.filter(id => byId('todo-card-' + id)).length`), all.length, 'every card is on screen')
  const elapsed = () => evaluate(`${q(running)}.map(id => {
    const [m, s] = byId('todo-card-live-' + id).querySelector('.ic-card-live-elapsed').innerText.trim().split(':').map(Number)
    return m * 60 + s
  })`)
  const renders = ids => evaluate(`${q(ids)}.map(id => cards[id])`)

  // ── Five seconds, one by one.
  const start = await elapsed()
  const drawn = { running: await renders(running), idle: await renders(idle) }
  for (let n = 1; n <= 5; n += 1) {
    await evaluate('tick()')
    await settleFrames(evaluate, 2)
    assert.deepEqual(await elapsed(), start.map(s => s + n), `${n} seconds later`)
  }
  assert.deepEqual(await renders(running), drawn.running.map(n => n + 5), 'a running card is drawn once a second')
  assert.deepEqual(await renders(idle), drawn.idle, 'no other card is drawn by the clock')

  // ── A card that starts running gets the clock with its lane.
  db.updateTodo(idle[0], { phase: 'building' })
  ui.changed()
  await wait(`!!byId('todo-card-live-${idle[0]}')`)
  await ui.quiet()
  const before = await renders([idle[0]])
  await evaluate('tick()')
  await settleFrames(evaluate, 2)
  assert.deepEqual(await renders([idle[0]]), [before[0] + 1])

  // ── The language is no prop of a card.
  const titles = () => evaluate(`${q(all)}.map(id => byId('todo-card-' + id).title)`)
  const zh = await titles()
  await evaluate("byId('topbar-locale').click()")
  await wait("document.documentElement.lang === 'en'")
  await settleFrames(evaluate, 2)
  assert.equal((await titles()).filter((title, i) => title === zh[i]).length, 0, 'every card speaks the new language')
})
