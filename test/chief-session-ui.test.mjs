// @tier render @area topics runtime files
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { waitFor } from './contracts/helpers.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop } from './helpers/real-render.mjs'
import { closePageServer } from './helpers/render-matrix.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { armInPageObserver, createDeferredGate, settleFrames, waitUntil } from './helpers/deterministic.mjs'

// Only the adapter is held. Both SQLite stores, terminal dispatch, SSE and snapshots are real.
function fixture(t, options = {}) {
  const { root, defer } = tempDir(t, 'ic-k320-chief-session-')
  const handlers = new Set()
  let turnCount = 0
  let turn, web
  const adapter = {
    onUpdate(fn) { handlers.add(fn); return () => handlers.delete(fn) },
    async createSession({ sessionId }) { return { sessionId } },
    prompt() {
      turnCount++
      turn = Promise.withResolvers()
      return turn.promise
    },
    async cancel() { turn.resolve({ stopReason: 'cancelled' }) },
  }
  const runtime = createSessionRuntime({
    dataDir: root, adapter, log: {},
    emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
  })
  const core = createOrchestrator({
    ...options,
    dataDir: root, workspaceDir: root, runtime, firstResponseTimeoutMs: 5000, log: {},
    emitEvent(type, data) {
      web?.broadcast({ type, data })
    },
  })
  defer(() => runtime.close())
  defer(() => core.dispose())
  core.db.updateSettings({ onboardingCompleted: true })
  const topicId = core.db.createTopic({ title: '总管会话' }).id
  const topic = () => core.db.getTopic(topicId)
  const send = (content = '开始') => core.dispatchRpc('send-topic-message', { topicId, content })
  const finish = () => turn.resolve({ stopReason: 'end_turn' })
  const update = event => {
    for (const fn of handlers) fn({ sessionId: topic().sessionId, ...event })
  }
  const write = text => update({ type: 'text.delta', text })
  return {
    root, core, runtime, topicId, topic, send, finish, write, update,
    ready: (count = 1) => waitFor(() => turnCount >= count),
    failWrapped: () => turn.reject(Object.assign(new Error('Internal error'), { code: 'ACP_EXIT' })),
    fail: () => turn.reject(new Error('引擎异常退出')),
    listen() { return web = createStandaloneServer({ core, runtime }) },
  }
}

const binary = findChromium()
// 每组一次锁、一个页面。每个子用例使用新内核、独立 HTTP 源和新文档，
// 上一轮替换的 fetch、流与滚动状态均不进入下一轮。
function browserGroup(title) {
  const scenarios = []
  renderTest(title, {
    skip: binary ? false : 'Chromium unavailable', timeout: 60_000,
  }, async (signal, t) => {
    const { root } = tempDir(t, 'ic-k320-chief-page-')
    let browser, page
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      browser = await launchChromium({ binary, userDataDir: join(root, 'browser') })
      page = await openPage(browser.debugPort)
      await page.send('Page.enable')
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
        window.streams = []
        window.EventSource = class extends EventSource {
          constructor(...args) { super(...args); streams.push(this) }
        }
        window.byId = id => document.querySelector('[data-testid="' + id + '"]')
        window.chat = () => byId('chat-messages')
        window.gap = () => chat().scrollHeight - chat().scrollTop - chat().clientHeight
        // Measure how far the reader moved within A from its original position
        // at the bottom. The end of the entire conversation moves when B arrives.
        window.trackReply = text => {
          const offset = () => {
            const reply = [...chat().querySelectorAll('.ic-msg.assistant')].find(el => el.textContent.includes(text))
            const rect = reply?.getBoundingClientRect()
            const view = chat().getBoundingClientRect()
            if (rect && rect.bottom > view.top && rect.top < view.bottom) return rect.top - view.top
            return null
          }
          const origin = offset()
          if (origin == null) throw new Error('阅读的消息不在视口内')
          window.readingPosition = () => {
            const top = offset()
            return top == null ? null : Math.round(top - origin)
          }
        }
        window.draft = value => {
          const input = byId('chat-composer-input')
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, value)
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
      ` })
      for (const { name, body } of scenarios) {
        signal.throwIfAborted()
        await t.test(name, child => runScenario(child, signal, page, body))
      }
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
    }
  })
  return (name, body) => scenarios.push({ name, body })
}

async function runScenario(t, signal, page, body) {
  const probe = Promise.withResolvers()
  const diagnosing = Promise.withResolvers()
  const f = fixture(t, { quotaExhaustionProbe: () => {
    diagnosing.resolve()
    return probe.promise
  } })
  for (let i = 0; i < 42; i++) f.core.db.appendTopicMessage(f.topicId, { role: 'assistant', content: '历史消息 ' + i })
  const web = f.listen()
  let streamSocket
  web.server.on('request', req => {
    if (req.url.endsWith('/stream')) streamSocket = req.socket
  })
  try {
    const { port } = await web.listen(0)
    const read = expr => page.evaluate(expr)
    const wait = (expr, timeout = 5000) => waitUntil(() => read(expr), { timeoutMs: timeout, label: expr, signal }).catch(async err => {
      console.log('滚动区', await read("[chat()?.scrollTop, gap(), !!byId('jump-to-bottom'), !!byId('live-run-block')]"))
      throw err
    })
    await page.send('Page.navigate', { url: 'http://127.0.0.1:' + port })
    await wait(`location.port === '${port}' && !!byId('assistant-msg') && gap() <= 1`)
    const start = async () => {
      await read("chat().scrollTop = 0")
      await wait("!!byId('jump-to-bottom')")
      await read("draft('会话检查')")
      await read("byId('btn-send-chat').click()")
      await f.ready()
      await wait("!!byId('live-run-block') && streams.some(s => s.url.endsWith('/stream') && s.readyState === 1)")
      await wait("gap() <= 1 && !byId('jump-to-bottom')")
    }
    const disconnect = async () => {
      // Silently lose both SSE channels while the server is still running.
      await read(`
        streams.forEach(s => s.close())
        window.probes = 0
        const originalFetch = window.fetch
        window.fetch = (...args) => {
          if (String(args[0]).startsWith('/api/sessions/')) window.probes++
          return originalFetch(...args)
        }
      `)
    }
    await body({ f, page, probe, diagnosing, read, wait, start, disconnect, breakStream: () => streamSocket.destroy() })
  } finally {
    probe.resolve({ exhausted: false })
    await closePageServer(web, [page], signal)
  }
}

const composerCase = browserGroup('总管会话 · 撤回、跟随与终态')

composerCase('#62 撤回放回输入框末尾，编辑后连同附件和引用重发，在途轮次不变', async ({ f, start, read, wait }) => {
  await start()
  const queue = () => f.core.db.listTopicQueue(f.topicId)
  const text = '第一行\n第二行\n第三行\n第四行\n改错字'
  await read(`
    window.input = byId('chat-composer-input')
    window.withdraw = () => document.querySelector('[aria-label="撤回排队消息"]').click()
    window.emptyHeight = input.offsetHeight
    const file = new DataTransfer()
    file.items.add(new File(['review'], 'review.txt', { type: 'text/plain' }))
    input.dispatchEvent(new DragEvent('drop', { dataTransfer: file, bubbles: true }))
    const card = new DataTransfer()
    card.setData('application/x-ic-todo-card', JSON.stringify({ id: 'td-62', number: 62, title: '撤回' }))
    input.dispatchEvent(new DragEvent('drop', { dataTransfer: card, bubbles: true }))
    draft(${JSON.stringify(text)})
  `)
  const tray = "!!byId('composer-ref-card-td-62') && document.querySelector('.ic-attach-chip.ready')?.textContent.includes('review.txt')"
  await wait(tray)
  await read("byId('btn-queue-send-chat').click()")
  await wait("!!byId('toggle-queue') && !input.value && !byId('composer-ref-cards') && !document.querySelector('.ic-attach-chip')")
  const [original] = queue()
  await read('withdraw()')
  await wait("!byId('toggle-queue') && __icRpcLog.some(r => r.name === 'cancel-topic-queue-item' && r.ok)")
  assert.equal(await read('input.value'), text)
  await wait('document.activeElement === input && input.selectionStart === input.value.length && input.selectionEnd === input.value.length && input.offsetHeight > emptyHeight')
  assert.ok(await read(tray))
  assert.ok(await read("document.body.innerText.includes('已撤回并放回输入框')"))
  await read("draft('已修正')")
  await read("byId('btn-queue-send-chat').click()")
  await wait("!!byId('toggle-queue') && !input.value && !byId('composer-ref-cards') && !document.querySelector('.ic-attach-chip')")
  const [resent] = queue()
  assert.equal(resent.text, '[参考任务 #62 (td-62): 撤回]\n\n已修正')
  assert.deepEqual(resent.meta.attachments.map(a => a.id), [original.meta.attachments[0].id])
  assert.equal(f.topic().running, true)
  await read('withdraw()')
  await wait("input.value === '已修正'")
  f.finish()
  await waitFor(() => !f.topic().running)
})

composerCase('#62 连续撤回按点击顺序追加到最新草稿，即使第二次响应先到', async ({ f, start, read, wait }) => {
  await start()
  await f.send('甲')
  await f.send('乙')
  await wait(`document.querySelectorAll('[aria-label="撤回排队消息"]').length === 2`)
  // Hold only the first HTTP response. Both cancellations go straight to the real queue.
  await read(`
    const originalFetch = window.fetch
    const hold = new Promise(resolve => { window.releaseFirst = resolve })
    let first = true
    window.fetch = async (...args) => {
      const pending = originalFetch(...args)
      if (args[0] === '/api/rpc/cancel-topic-queue-item' && first) {
        first = false
        await hold
      }
      return pending
    }
    const buttons = document.querySelectorAll('[aria-label="撤回排队消息"]')
    buttons[1].click()
    buttons[0].click()
  `)
  await wait("__icRpcLog.some(r => r.name === 'cancel-topic-queue-item' && r.ok)")
  await read("draft('等待时补写')")
  await read('releaseFirst()')
  await wait("byId('chat-composer-input').value === '等待时补写\\n乙\\n甲'")
  assert.equal(f.core.db.listTopicQueue(f.topicId).length, 0)
  f.finish()
  await waitFor(() => !f.topic().running)
})

composerCase('发送恢复贴底，内容异步变高仍跟随，翻历史不抢位置', async ({ f, start, read, wait }) => {
  await start()
  await read('chat().scrollTop -= 40')
  await wait('Math.abs(gap() - 40) <= 1')
  f.write('开始输出\n' + '一行文字\n'.repeat(40))
  await wait("chat().textContent.includes('开始输出') && gap() <= 1")
  // A delayed reflow inside the bubble, without a stream frame or viewport resize.
  await read("byId('live-run-block').style.paddingBottom = '280px'")
  await wait('gap() <= 1', 1500)
  await read("byId('live-run-block').style.paddingBottom = '0'")
  await wait('gap() <= 1 && !byId("jump-to-bottom")')
  await read("chat().scrollTop = 0")
  await wait("!!byId('jump-to-bottom')")
  f.write('末尾内容')
  await wait("chat().textContent.includes('末尾内容')")
  assert.equal(await read('chat().scrollTop'), 0)
  f.finish()
  await waitFor(() => !f.topic().running)
})

composerCase('双流丢失结束事件后快照解锁，跳转清除未读，刷新保持空闲', async ({ f, page, start, disconnect, read, wait }) => {
  await start()
  await read("chat().scrollTop = 0")
  await wait("!!byId('jump-to-bottom')")
  f.write('末尾内容')
  await wait("chat().textContent.includes('末尾内容')")
  await disconnect()
  // 断流时看板可能还有一次防抖中的刷新。先观察到运行中的会话补查，
  // 再开始计时并只计后续请求，避免把在途的全局快照当成断流恢复。
  await wait('window.probes > 0')
  await read('window.probes = 0')
  assert.equal(f.topic().running, true)
  // 会话快照先把运行块换成同文字的占位，全局快照带回正式回复时才计入未读。
  // 因此恢复完成须等到角标出现，只等文字会停在占位阶段（#386）。角标的值留给下面断言。
  const obs = await armInPageObserver(read, {
    key: '__icDualLoss',
    readyExpr: "!byId('live-run-block') && !!byId('btn-send-chat') && chat().textContent.includes('末尾内容') && !!byId('jump-to-bottom-count')",
    captureExpr: "({ live: !!byId('live-run-block'), send: !!byId('btn-send-chat'), reply: chat().textContent.includes('末尾内容'), unread: byId('jump-to-bottom-count')?.textContent ?? null, probes: window.probes })",
    timeoutMs: 2500,
  })
  f.finish()
  const observed = await obs.wait()
  const elapsed = Math.round(observed.elapsedMs)
  assert.equal(observed.ok, true, `双流断开后应通过快照恢复发送并计入未读：${JSON.stringify(observed.data)}`)
  assert.ok(elapsed < 2000, `dual-stream recovery took ${elapsed}ms`)
  assert.ok(await read('window.probes > 0'), '必须通过会话快照恢复')
  assert.equal(await read("byId('jump-to-bottom-count')?.textContent"), '1')
  assert.equal(await read('chat().scrollTop'), 0)
  await read("byId('jump-to-bottom').click()")
  await wait("gap() <= 1 && !byId('jump-to-bottom')")
  console.log('双流断开到恢复发送并计入未读', elapsed, 'ms，回到底部后间距', await read('gap()'), 'px')

  await page.send('Page.reload')
  await wait("!!byId('btn-send-chat') && !byId('live-run-block') && streams.some(s => s.url.endsWith('/stream') && s.readyState === 1)")
})

const sendRestored = "!!byId('btn-send-chat') && !byId('live-run-block') && !chat().textContent.includes('总管正在输出')"

// Observe the real DOM in an isolated world. Arm before clicking so recovery
// between the last 100ms CDP poll and the deadline cannot go unobserved.
async function clickStopAndObserve(page) {
  const { frameTree } = await page.send('Page.getFrameTree')
  const { executionContextId } = await page.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id, worldName: 'chief-stop',
  })
  const { result, exceptionDetails } = await page.send('Runtime.evaluate', {
    contextId: executionContextId, returnByValue: true, awaitPromise: true,
    expression: `new Promise(resolve => {
      const byId = id => document.querySelector('[data-testid="' + id + '"]')
      const chat = () => byId('chat-messages')
      const restored = () => ${sendRestored}
      const finish = () => {
        observer.disconnect()
        clearTimeout(timer)
        resolve({ restored: restored(), elapsedMs: performance.now() - started })
      }
      const observer = new MutationObserver(() => { if (restored()) finish() })
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributeFilter: ['data-testid'] })
      const started = performance.now()
      const timer = setTimeout(finish, 2000)
      byId('btn-stop-chat').click()
    })`,
  })
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text)
  return result.value
}

for (const outcome of ['完成', '失败', '中断']) {
  composerCase('总管' + outcome + '后两秒内恢复发送', async ({ f, page, start, read, wait }) => {
    const setupAt = performance.now()
    let started, observed
    try {
      await start()
      await wait("!!byId('btn-stop-chat') && !!byId('live-run-block')")
      f.write('输出' + outcome)
      await wait("byId('live-run-block')?.textContent.includes('输出" + outcome + "') && gap() <= 1")
      started = performance.now()
      if (outcome === '中断') {
        observed = await clickStopAndObserve(page)
        assert.ok(observed.restored && await read(sendRestored), '中断后应在两秒内恢复发送')
      } else {
        const obs = await armInPageObserver(read, {
          key: '__icOutcomeRestore',
          readyExpr: sendRestored,
          timeoutMs: 2500,
        })
        if (outcome === '失败') f.fail()
        else f.finish()
        const res = await obs.wait()
        observed = { restored: res.ok, elapsedMs: res.elapsedMs }
        assert.ok(observed.restored && await read(sendRestored), `${outcome}后应在两秒内恢复发送`)
      }
      // Measure in-page so CDP delivery and 100ms polling lag never inflate the recovery duration.
      const ms = Math.round(observed?.elapsedMs ?? (performance.now() - started))
      console.log(outcome, '恢复发送', ms, 'ms')
      assert.ok(ms < 2000, `${outcome} recovery took ${ms}ms`)
      await waitFor(() => !f.topic().running)
    } catch (err) {
      const topic = f.topic()
      console.error('恢复发送失败', JSON.stringify({
        outcome, phase: started == null ? '准备' : '终态', driverMs: Math.round(performance.now() - (started ?? setupAt)),
        observed, topicRunning: topic.running, sessionRunning: f.runtime.getSession(topic.sessionId)?.live?.running,
        ui: await read(`({
          send: !!byId('btn-send-chat'), stop: !!byId('btn-stop-chat'), stopping: byId('btn-stop-chat')?.disabled,
          live: !!byId('live-run-block'), output: chat()?.textContent.includes('总管正在输出'),
          streams: streams.map(s => s.readyState), rpc: window.__icRpcLog?.slice(-4)
        })`).catch(e => e.message),
      }))
      throw err
    }
  })
}

composerCase('连续上滑 20 次每次 1px 越过阈值后，下一帧不拉回', async ({ f, start, read, wait }) => {
  await start()
  await read('chat().scrollTop -= 30')
  await wait('Math.abs(gap() - 30) <= 1')
  await read(`(async () => {
    for (let i = 0; i < 20; i++) {
      chat().scrollTop -= 1
      await new Promise(resolve => requestAnimationFrame(resolve))
    }
  })()`)
  await wait("!!byId('jump-to-bottom')")
  const top = await read('chat().scrollTop')
  f.write('慢速上滑后的增量\n' + '新增内容\n'.repeat(30))
  await wait("chat().textContent.includes('慢速上滑后的增量')")
  assert.equal(await read('chat().scrollTop'), top)
  f.finish()
  await waitFor(() => !f.topic().running)
})

const streamCase = browserGroup('总管会话 · 断流与迟到快照')

streamCase('断流跨越失败诊断和队列交接，第二轮输出和最终回复可见', async ({ f, start, disconnect, probe, diagnosing, wait }) => {
  await start()
  await disconnect()
  assert.equal((await f.send('队列第二轮')).queued, true)
  f.failWrapped()
  await diagnosing.promise
  assert.equal(f.runtime.getSession(f.topic().sessionId).live.running, false)
  await wait("!!byId('btn-send-chat') && !byId('live-run-block')", 2000)
  await wait("window.probes >= 2")
  probe.resolve({ exhausted: false })
  await f.ready(2)
  f.write('第二轮流式输出')
  await wait("byId('live-run-block')?.textContent.includes('第二轮流式输出')", 2000)
  f.write('已完成')
  f.finish()
  await wait("!byId('live-run-block') && !!byId('btn-send-chat') && chat().textContent.includes('第二轮流式输出已完成')", 2000)
})

streamCase('会话请求失败且全局刷新挂起三秒仍能在两秒内恢复', async ({ f, start, disconnect, read, wait }) => {
  await start()
  await disconnect()
  // Let the debounced refresh scheduled by run.started finish before fault injection.
  await wait('window.probes >= 1')
  // Hold the first real server response behind a deterministic gate. Only a client-side abort releases the next poll in time.
  const rpc = f.core.dispatchRpc
  let stalls = 0
  const stallGate = createDeferredGate()
  f.core.dispatchRpc = async (name, ...args) => {
    const result = await rpc(name, ...args)
    if (name === 'get-state' && stalls++ === 0) await stallGate.enter()
    return result
  }
  await read(`(() => {
    const fetchNormally = window.fetch
    window.attempts = 0
    window.aborted = false
    window.fetch = (url, init) => {
      if (url.startsWith('/api/sessions/') && ++window.attempts === 1) return Promise.reject(new Error('connection lost'))
      if (url.endsWith('/get-state')) init.signal?.addEventListener('abort', () => { window.aborted = true })
      return fetchNormally(url, init)
    }
  })()`)
  f.write('挂起后可见')
  let observed
  try {
    const obs = await armInPageObserver(read, {
      key: '__icStallRecover',
      readyExpr: "!!byId('btn-send-chat') && !byId('live-run-block') && chat().textContent.includes('挂起后可见')",
      timeoutMs: 3000,
    })
    f.finish()
    observed = await obs.wait()
  } finally {
    stallGate.release()
  }
  const ms = Math.round(observed.elapsedMs)
  console.log('首次失败且全局挂起后恢复发送', ms, 'ms')
  assert.equal(observed.ok, true, '全局刷新挂起时应通过客户端 abort 恢复发送')
  assert.ok(ms < 2200, `recovery after aborted get-state took ${ms}ms`)
  assert.ok(await read('window.aborted && window.attempts >= 2'))
})

streamCase('空闲快照之后迟到的真实增量不会复活同一轮，新一轮正常', async ({ f, start, disconnect, read, wait }) => {
  await start()
  await read(`(() => {
    const source = streams.find(s => s.url.endsWith('/stream') && s.readyState === 1)
    const deliver = source.onmessage
    source.onmessage = e => {
      if (JSON.parse(e.data).event === 'message.delta') window.deliverLate = () => deliver(e)
      else deliver(e)
    }
  })()`)
  f.write('迟到的正文')
  await wait("!!window.deliverLate")
  await disconnect()
  f.finish()
  await wait("!!byId('btn-send-chat') && !byId('live-run-block') && chat().textContent.includes('迟到的正文')", 2000)
  await read('deliverLate(); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  assert.equal(await read("!!byId('live-run-block') || !!byId('btn-stop-chat')"), false)
  await read("draft('下一轮')")
  await wait("byId('btn-send-chat')?.disabled === false")
  await read("byId('btn-send-chat').click()")
  await f.ready(2)
  f.write('新一轮正文')
  await wait("byId('live-run-block')?.textContent.includes('新一轮正文')", 2000)
  assert.equal(await read("streams.filter(s => s.url.endsWith('/stream') && s.readyState === 1).length"), 1, '重用会话时补建已断开的流')
  f.finish()
  await waitFor(() => !f.topic().running)
})

async function idleSession({ f, start, wait }) {
  await start()
  f.write('首轮完成')
  f.finish()
  await wait("!byId('live-run-block') && !!byId('btn-send-chat') && chat().textContent.includes('首轮完成')")
}

streamCase('#60 断流后只有连续空闲的全局快照，未见本轮运行也须解锁', async ctx => {
  const { f, read, wait } = ctx
  await idleSession(ctx)
  // An external turn starts and streams while both snapshot endpoints are unavailable.
  await read(`(() => {
    const normal = window.fetch
    window.probes = 0
    window.idleSnapshots = 0
    window.offline = true
    window.fetch = async (url, init) => {
      if (url.startsWith('/api/sessions/')) {
        probes++
        throw new Error('session unavailable')
      }
      if (!url.endsWith('/get-state')) return normal(url, init)
      if (offline) throw new Error('offline')
      const response = await normal(url, init)
      const topic = (await response.clone().json()).result.topics[0]
      if (!topic.running && !topic.activeRunId) idleSnapshots++
      return response
    }
  })()`)
  await f.send('第二轮')
  await f.ready(2)
  f.write('仅靠全局恢复')
  await wait("byId('live-run-block')?.textContent.includes('仅靠全局恢复') && !!byId('btn-stop-chat')")
  await read("streams.filter(s => s.url.endsWith('/stream')).forEach(s => s.close())")
  await wait('probes > 0')
  f.finish()
  await waitFor(() => !f.topic().running)
  await read('window.offline = false')
  for (let i = 1; i <= 6; i++) {
    await f.core.dispatchRpc('update-topic', { topicId: f.topicId, title: '空闲核对 ' + i })
    await wait('idleSnapshots >= ' + i)
  }
  await wait("Array.from(document.querySelectorAll('[data-testid=assistant-msg]')).some(m => m.textContent.includes('仅靠全局恢复'))")
  const status = await read("[!!byId('live-run-block'), !!byId('btn-stop-chat'), !!byId('btn-send-chat')]")
  console.log('空闲快照', await read('idleSnapshots'), '实时气泡、停止、发送', status)
  assert.deepEqual(status, [false, false, true])
})

streamCase('#60 迟到的重连空闲首帧不能结束其后启动的新轮次', async ctx => {
  const { f, breakStream, read, wait } = ctx
  await idleSession(ctx)
  // Hold the real reconnected stream in order. The global snapshot wins the race.
  const connect = f.runtime.connect
  const held = []
  let delay = true
  f.runtime.connect = (id, send) => connect(id, frame => {
    if (delay) held.push({ frame, send })
    else send(frame)
  })
  breakStream()
  await waitFor(() => held.length)
  assert.equal(held[0].frame.event, 'resumed')
  assert.equal(held[0].frame.snapshot.running, false)
  await f.send('首帧之后启动')
  await f.ready(2)
  await wait("!!byId('btn-stop-chat') && chat().textContent.includes('首帧之后启动')")
  // Don't let another poll repair a transiently poisoned run and hide this failure.
  await read(`(() => {
    const normal = window.fetch
    window.fetch = (url, init) => url.startsWith('/api/sessions/') || url.endsWith('/get-state')
      ? Promise.reject(new Error('only the stream is available')) : normal(url, init)
  })()`)
  delay = false
  for (const { frame, send } of held) send(frame)
  f.write('首帧之后的正文')
  await wait("byId('live-run-block')?.textContent.includes('首帧之后的正文')", 2000)
  const buttons = await read("[!!byId('btn-stop-chat'), !!byId('btn-send-chat')]")
  console.log('迟到首帧后正文可见，停止、发送', buttons)
  assert.deepEqual(buttons, [true, false])
  f.finish()
  await waitFor(() => !f.topic().running)
})

const anchorCase = browserGroup('总管会话 · 回填、积压与队列交接')

for (const extra of [0, 80]) {
  const action = extra ? '回填前继续上翻 80px' : '保持阅读位置'
  anchorCase('#60 长回复上翻 345px 后结束，延迟 300ms 回填，' + action, async ({ f, start, read, wait }) => {
    await start()
    f.write('长回复开头\n' + '正在阅读的内容\n'.repeat(100) + '长回复末尾')
    await wait("byId('live-run-block')?.textContent.includes('长回复末尾') && gap() <= 1")
    await read("trackReply('长回复末尾')")
    await read('chat().scrollTop -= 345')
    await wait("!!byId('jump-to-bottom') && gap() === 345")
    const stateGate = createDeferredGate()
    const rpc = f.core.dispatchRpc
    f.core.dispatchRpc = async (name, ...args) => {
      const result = await rpc(name, ...args)
      if (name === 'get-state') await stateGate.enter()
      return result
    }
    const position = () => read("[gap(), !!byId('jump-to-bottom')]")
    const reading = () => read("[readingPosition(), !!byId('jump-to-bottom')]")
    const saved = "Array.from(document.querySelectorAll('[data-testid=assistant-msg]')).some(m => m.textContent.includes('长回复末尾'))"
    let during, readingDuring
    try {
      f.finish()
      await wait("!byId('live-run-block') && !!byId('btn-send-chat')")
      during = await position()
      readingDuring = await reading()
      assert.equal(await read(saved), false, '先看到终态，正式回复还在路上')
      if (extra) {
        await read('chat().scrollTop -= ' + extra)
        await wait('gap() === ' + (345 + extra))
        await wait('readingPosition() === ' + (345 + extra))
        // Let the browser dispatch the async scroll event and React record the new anchor before releasing get-state.
        await settleFrames(read, 2)
      }
    } finally {
      stateGate.release()
    }
    await wait(saved)
    await settleFrames(read, 2)
    const after = await position()
    console.log('交接中、回填后距底与跳转按钮', during, after)
    const readingAfter = await reading()
    console.log('交接中、回填后消息在视口内的位移与跳转按钮', readingDuring, readingAfter)
    assert.deepEqual(readingAfter, [345 + extra, true])
    assert.deepEqual(readingDuring, [345, true])
    assert.deepEqual(after, [345 + extra, true])
    assert.deepEqual(during, [345, true])
    await read("byId('jump-to-bottom').click()")
    await wait("gap() <= 1 && !byId('jump-to-bottom')")
  })
}

for (const [offline, reversed] of [[false, false], [true, false], [true, true]]) {
  const order = reversed ? '请求逆序，先发全局请求，重连先到服务端' : '后续快照' + (offline ? '不可用' : '可用')
  anchorCase('#60 复审 积压的 A 启停不能覆盖快照确认的 B，' + order, async ctx => {
    const { f, breakStream, read, wait } = ctx
    await idleSession(ctx)
    const connect = f.runtime.connect
    const held = []
    let delay = true
    f.runtime.connect = (id, send) => connect(id, frame => {
      if (delay) held.push({ frame, send })
      else send(frame)
    })
    if (reversed) {
      // Let the browser start get-state before reconnect. Hold it in transit
      // until the server has both opened the SSE connection and started B.
      await read(`(() => {
        const normal = window.fetch
        window.fetch = async (url, init) => {
          if (url.endsWith('/get-state') && !window.releaseGlobal) {
            await new Promise(resolve => { window.releaseGlobal = resolve })
          } else if (url.startsWith('/api/sessions/') || url.endsWith('/get-state')) {
            throw new Error('only one global snapshot')
          }
          return normal(url, init)
        }
      })()`)
      await f.core.dispatchRpc('update-topic', { topicId: f.topicId, title: '先发全局请求' })
      await wait('!!window.releaseGlobal')
    }
    breakStream()
    await waitFor(() => held.length)
    assert.equal(held[0].frame.event, 'resumed')
    assert.equal(held[0].frame.snapshot.running, false)
    // No snapshot may observe A. B must be known before the stream catches up.
    await read(`(() => {
      const normal = window.fetch
      window.blockSnapshots = true
      window.fetch = (url, init) => blockSnapshots && (url.startsWith('/api/sessions/') || url.endsWith('/get-state'))
        ? Promise.reject(new Error('offline')) : normal(url, init)
    })()`)
    const a = await f.send('积压 A')
    await f.ready(2)
    f.write('积压旧正文')
    f.finish()
    await waitFor(() => !f.topic().running)
    const b = await f.send('当前 B')
    await f.ready(3)
    assert.deepEqual(held.filter(({ frame }) => frame.event.startsWith('run.')).map(({ frame }) => [frame.event, frame.run_id]),
      [['run.started', a.runId], ['run.completed', a.runId], ['run.started', b.runId]])
    if (reversed) await read('window.releaseGlobal()')
    else await read('window.blockSnapshots = false')
    await f.core.dispatchRpc('update-topic', { topicId: f.topicId, title: '已启动 B' })
    await wait("!!byId('btn-stop-chat') && chat().textContent.includes('当前 B')")
    if (offline) await read('window.blockSnapshots = true')
    // Inspect A's buffered start before releasing its terminal: the latter
    // can trigger another refresh that masks even a full replacement of B.
    await read(`streams.filter(s => s.url.endsWith('/stream')).at(-1).addEventListener('message', e => {
      if (JSON.parse(e.data).text === '积压旧正文') requestAnimationFrame(() => requestAnimationFrame(() => { window.seenA = true }))
    })`)
    const end = held.findIndex(({ frame }) => frame.event === 'run.completed')
    for (const { frame, send } of held.splice(0, end)) send(frame)
    await wait('window.seenA')
    const replaced = await read("byId('live-run-block')?.textContent.includes('积压旧正文')")
    delay = false
    for (const { frame, send } of held) send(frame)
    f.write('B 的新正文')
    await wait("byId('live-run-block')?.textContent.includes('B 的新正文')", 1500)
    const buttons = await read("[!!byId('btn-stop-chat'), !!byId('btn-send-chat')]")
    console.log('积压释放，后续快照可用', !offline, 'B 正文可见，停止、发送', buttons)
    assert.equal(replaced, false, '积压帧释放期间不能用 A 替换 B')
    assert.deepEqual(buttons, [true, false])
    f.finish()
    await waitFor(() => !f.topic().running)
  })
}

for (const path of ['收到终态', '会话快照直接切换', '全局快照直接切换']) {
  anchorCase('#60 复审 队列续发时保留 A 的阅读锚点，300ms 后回填仍展开 / ' + path, async ({ f, start, read, wait, disconnect }) => {
    await start()
    f.write('队列长回复\n' + '上翻阅读\n'.repeat(100) + '第一轮末尾')
    assert.equal((await f.send('排队的下一轮')).queued, true)
    await wait("byId('live-run-block')?.textContent.includes('第一轮末尾') && !!byId('toggle-queue') && gap() <= 1")
    await read("trackReply('第一轮末尾')")
    await read('chat().scrollTop -= 345')
    await wait("!!byId('jump-to-bottom') && gap() === 345")
    const stateGate = createDeferredGate()
    const rpc = f.core.dispatchRpc
    f.core.dispatchRpc = async (name, ...args) => {
      const result = await rpc(name, ...args)
      if (name === 'get-state') await stateGate.enter()
      return result
    }
    if (path === '会话快照直接切换') await disconnect()
    if (path === '全局快照直接切换') {
      await read(`(() => {
        streams.filter(s => s.url.endsWith('/stream')).forEach(s => s.close())
        const normal = window.fetch
        window.fetch = (url, init) => url.startsWith('/api/sessions/')
          ? Promise.reject(new Error('session unavailable')) : normal(url, init)
      })()`)
    }
    let during, readingDuring
    try {
      f.finish()
      await f.ready(2)
      f.write('第二轮正在输出')
      if (path !== '全局快照直接切换') await wait("byId('live-run-block')?.textContent.includes('第二轮正在输出')")
      during = await read("[gap(), !!byId('jump-to-bottom'), chat().textContent.includes('第一轮末尾')]")
      readingDuring = await read("[readingPosition(), !!byId('jump-to-bottom'), chat().textContent.includes('第一轮末尾')]")
    } finally {
      stateGate.release()
    }
    const reply = "Array.from(document.querySelectorAll('[data-testid=assistant-msg]')).find(m => m.textContent.includes('第一轮末尾'))"
    await wait('!!' + reply)
    await settleFrames(read, 2)
    const after = await read(`[gap(), !!byId('jump-to-bottom'), ${reply}.querySelector('[data-testid=msg-clamp]').dataset.clamped, !!byId('btn-stop-chat')]`)
    const readingAfter = await read(`[readingPosition(), !!byId('jump-to-bottom'), ${reply}.querySelector('[data-testid=msg-clamp]').dataset.clamped, !!byId('btn-stop-chat')]`)
    console.log('续发交接中、回填后，距底、跳转按钮、首轮正文/折叠、停止', during, after)
    console.log('续发交接中、回填后，A 在视口内的位移、跳转按钮、首轮正文/折叠、停止', readingDuring, readingAfter)
    assert.deepEqual(readingAfter, [345, true, 'false', true])
    assert.deepEqual(readingDuring, [345, true, true])
    assert.deepEqual(after, [345, true, 'false', true])
    assert.deepEqual(during, [345, true, true])
    await read('chat().scrollTop += 80')
    await wait('readingPosition() === 265')
    await read('chat().scrollTop = chat().scrollHeight')
    await wait("gap() <= 1 && !byId('jump-to-bottom')")
    assert.ok(await read("byId('live-run-block').getBoundingClientRect().bottom <= chat().getBoundingClientRect().bottom"))
    f.finish()
    await waitFor(() => !f.topic().running)
  })
}

async function startQueuedReply({ f, start, read, wait }) {
  await start()
  f.write('上翻阅读\n'.repeat(100) + '第一轮末尾')
  assert.equal((await f.send('排队的下一轮')).queued, true)
  await wait("byId('live-run-block')?.textContent.includes('第一轮末尾') && !!byId('toggle-queue') && gap() <= 1")
  await read("trackReply('第一轮末尾')")
}

anchorCase('#60 队列续发，上翻与 A 终态同帧时仍在 B 挂载前采集位置', async ctx => {
  const { f, read, wait } = ctx
  await startQueuedReply(ctx)
  // Move immediately before delivering the real terminal, so onScroll has
  // not yet run when React replaces A. Hold the saved reply independently.
  await read(`(() => {
    const stream = streams.find(s => s.url.endsWith('/stream') && s.readyState === 1)
    const deliver = stream.onmessage
    stream.onmessage = event => {
      if (JSON.parse(event.data).event === 'run.completed') {
        stream.onmessage = deliver
        chat().scrollTop -= 345
      }
      deliver(event)
    }
  })()`)
  const gate = Promise.withResolvers()
  const rpc = f.core.dispatchRpc
  f.core.dispatchRpc = async (name, ...args) => {
    const result = await rpc(name, ...args)
    if (name === 'get-state') await gate.promise
    return result
  }
  try {
    f.finish()
    await f.ready(2)
    f.write('第二轮正在输出')
    await wait("byId('live-run-block')?.textContent.includes('第二轮正在输出')")
    assert.deepEqual(await read("[gap(), readingPosition(), !!byId('jump-to-bottom')]"), [345, 345, true])
  } finally {
    gate.resolve()
  }
  await wait("!!(window.replyA = [...chat().querySelectorAll('[data-testid=assistant-msg]')].find(m => m.textContent.includes('第一轮末尾')))")
  assert.deepEqual(await read("[gap(), readingPosition(), replyA.querySelector('[data-testid=msg-clamp]').dataset.clamped]"), [345, 345, 'false'])
  f.finish()
  await waitFor(() => !f.topic().running)
})

anchorCase('#60 队列回填后，滚动事件派发前的同帧输入不能撤销手动回底', async ctx => {
  const { f, read, wait } = ctx
  await startQueuedReply(ctx)
  await read('chat().scrollTop -= 345')
  await wait("!!byId('jump-to-bottom') && gap() === 345")
  f.finish()
  await f.ready(2)
  f.write('第二轮正在输出')
  await wait("byId('live-run-block')?.textContent.includes('第二轮正在输出') && [...chat().querySelectorAll('[data-testid=assistant-msg]')].some(m => m.textContent.includes('第一轮末尾'))")
  assert.deepEqual(await read('[gap(), readingPosition()]'), [345, 345])
  // A synchronous composer render lands before the browser dispatches scroll.
  const positions = await read(`(async () => {
    chat().scrollTop = chat().scrollHeight
    const moved = gap()
    draft('正在输入')
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return [moved, gap(), !!byId('jump-to-bottom')]
  })()`)
  assert.deepEqual(positions, [0, 0, false])
  f.finish()
  await waitFor(() => !f.topic().running)
})

const recoveryCase = browserGroup('总管会话 · 补查、会话切换与阅读锚点')

// Flush the workbench's pending SSE batch before disconnecting or intercepting
// get-state. Only a snapshot taken after this change can render the new title.
async function syncIdleTopic({ f, wait }) {
  await wait("streams.some(s => s.url.endsWith('/api/messages') && s.readyState === EventSource.OPEN)")
  const title = '空闲同步完成'
  await f.core.dispatchRpc('update-topic', { topicId: f.topicId, title })
  await wait(`byId('topic-row-${f.topicId}')?.textContent.includes('${title}') && !!byId('btn-send-chat') && !byId('live-run-block')`)
}

recoveryCase('#60 复审 会话已空闲且首次全局补查超时，仍在两秒内找回正式回复', async ctx => {
  const { f, read, wait } = ctx
  await idleSession(ctx)
  await syncIdleTopic(ctx)
  // Keep the topic idle in the browser throughout this external turn. Only
  // the session stream sees it start, and only a session GET observes its end.
  // The workbench goes silent as a whole: a refresh armed by its last event leaves up to 180 ms after the
  // stream is closed, and would fetch the reply itself or be taken for the first recheck (#326). Only a
  // recheck carries a deadline (signal).
  await read(`(() => {
    const normal = window.fetch
    window.aborted = false
    window.checks = 0
    window.fetch = (url, init) => {
      if (!url.endsWith('/get-state')) return normal(url, init)
      if (!init.signal) return new Promise(() => {})
      checks++
      init.signal.addEventListener('abort', () => { window.aborted = true })
      return normal(url, init)
    }
    streams.filter(s => !s.url.endsWith('/stream')).forEach(s => s.close())
  })()`)
  await wait("streams.every(s => s.url.endsWith('/stream') || s.readyState === EventSource.CLOSED) && streams.some(s => s.url.endsWith('/stream') && s.readyState === EventSource.OPEN)")
  await f.send('只有会话流看到本轮')
  await f.ready(2)
  f.write('流式开头')
  await wait("byId('live-run-block')?.textContent.includes('流式开头')")
  await read('streams.forEach(s => s.close())')
  // Hang the first recheck that would bring the saved reply back. One sent while the turn was still running
  // is answered as usual, so a slow machine cannot use up the stall before there is anything to recover.
  const rpc = f.core.dispatchRpc
  const stallGate = createDeferredGate()
  f.core.dispatchRpc = async (name, ...args) => {
    const result = await rpc(name, ...args)
    if (name !== 'get-state' || stallGate.enteredCount) return result
    const topic = result.topics.find(t => t.id === f.topicId)
    if (!topic.running && topic.messages.some(m => m.content.includes('仅正式回复可见'))) await stallGate.enter()
    return result
  }
  let observed
  try {
    const obs = await armInPageObserver(read, {
      key: '__icIdleRecover',
      readyExpr: "!byId('live-run-block') && !!byId('btn-send-chat') && chat().textContent.includes('仅正式回复可见')",
      captureExpr: '({ aborted: window.aborted, checks: window.checks })',
      timeoutMs: 3000,
    })
    f.write('仅正式回复可见')
    f.finish()
    await stallGate.waitEntered(1, { timeoutMs: 3000, label: '首次能带回正式回复的补查' })
    observed = await obs.wait()
    assert.equal(stallGate.parkedCount, 1, '恢复时首次补查仍挂起')
  } finally {
    stallGate.release()
  }
  const elapsed = Math.round(observed.elapsedMs)
  console.log('空闲补查超时后恢复', elapsed, 'ms，补查次数', observed.data.checks)
  assert.equal(observed.ok, true, '空闲补查首次挂起后应通过超时重试找回正式回复')
  assert.ok(observed.data.aborted && observed.data.checks >= 2, `恢复前首次补查须已超时并重试：${JSON.stringify(observed.data)}`)
  assert.ok(elapsed < 2200, `idle fallback recovery took ${elapsed}ms`)
})

for (const switchEngine of [false, true]) {
  recoveryCase('#60 锚定可见消息，B 长输出不能挤走 A / ' + (switchEngine ? '换引擎且丢终态' : '同会话排队'), async ({ f, start, read, wait }) => {
    await start()
    const original = f.topic().sessionId
    f.write('正在阅读 A\n' + '长回复段落\n'.repeat(100) + 'A 的结尾')
    if (switchEngine) {
      const harness = f.runtime.getSession(original).agent === 'codex' ? 'hermes-acp' : 'codex-acp'
      const change = await f.core.dispatchRpc('set-topic-model', { topicId: f.topicId, source: 'catalog', harness, model: 'model-beta' })
      assert.equal(change.freshSessionNext, true)
    }
    assert.equal((await f.send('下一轮 B')).queued, true)
    await wait("byId('live-run-block')?.textContent.includes('A 的结尾') && !!byId('toggle-queue') && gap() <= 1")
    await read('chat().scrollTop -= 345')
    await wait("!!byId('jump-to-bottom') && gap() === 345")
    const top = await read("byId('live-run-block').getBoundingClientRect().top - chat().getBoundingClientRect().top")
    const stateGate = createDeferredGate()
    const rpc = f.core.dispatchRpc
    f.core.dispatchRpc = async (name, ...args) => {
      const result = await rpc(name, ...args)
      if (name === 'get-state') await stateGate.enter()
      return result
    }
    if (switchEngine) await read("streams.filter(s => s.url.endsWith('/stream')).forEach(s => s.close())")
    try {
      f.finish()
      await f.ready(2)
      assert.equal(f.topic().sessionId !== original, switchEngine)
      f.write('正在输出 B\n' + '第二轮段落\n'.repeat(140) + 'B 的结尾')
      // When switching engines, A's stream is closed so the page discovers B's new sessionId via get-state;
      // release the gate once B is running and streaming, while same-session stays gated until B renders.
      if (switchEngine) stateGate.release()
      await wait("byId('live-run-block')?.textContent.includes('B 的结尾')")
    } finally {
      stateGate.release()
    }
    await wait(`!!(window.replyA = [...chat().querySelectorAll('[data-testid=assistant-msg]')].find(el => el.textContent.includes('A 的结尾')))`)
    const checkPosition = async () => {
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      const [visible, offset, expanded, detached] = await read(`(() => {
        const box = chat().getBoundingClientRect()
        const a = replyA.getBoundingClientRect()
        return [a.bottom > box.top && a.top < box.bottom, a.top - box.top,
          replyA.querySelector('[data-testid=msg-clamp]').dataset.clamped === 'false', !!byId('jump-to-bottom')]
      })()`)
      console.log('切换引擎', switchEngine, 'A 可见、原偏移、当前偏移、距底', visible, top, offset, await read('gap()'))
      assert.ok(visible, 'A 的消息仍在视口内')
      assert.ok(Math.abs(offset - top) <= 1, 'A 保持视口内的偏移')
      assert.ok(expanded && detached)
    }
    await checkPosition()
    // Async growth above A requires an actual scroll correction, even with no new stream frames.
    const beforeGrowth = await read('chat().scrollTop')
    await read("byId('assistant-msg').style.paddingBottom = '163px'")
    await checkPosition()
    assert.equal(await read('chat().scrollTop') - beforeGrowth, 163)
    f.finish()
    await waitFor(() => !f.topic().running)
  })
}

recoveryCase('#60 首发送全局流断开且 get-state 延迟 980ms，500ms 内会话流和正文可见', async ({ f, read, wait }) => {
  await syncIdleTopic({ f, wait })
  await read("streams.forEach(s => s.close())")
  await wait("streams.every(s => s.readyState === EventSource.CLOSED)")
  const rpc = f.core.dispatchRpc
  let checks = 0
  const firstGetStateGate = createDeferredGate()
  f.core.dispatchRpc = async (name, ...args) => {
    const result = await rpc(name, ...args)
    if (name === 'get-state' && ++checks === 1) {
      await firstGetStateGate.enter()
    }
    return result
  }
  await read("draft('首次建立会话')")
  await wait("byId('btn-send-chat')?.disabled === false")
  // Hold the first get-state behind a deterministic gate and observe inside the page before click,
  // so stream open & live text visibility are strictly proven independent of get-state without wall-clock races.
  let observed
  try {
    const obs = await armInPageObserver(read, {
      key: '__firstSendObserved',
      readyExpr: "streams.some(s => s.url.endsWith('/stream') && s.readyState === 1) && byId('live-run-block')?.textContent.includes('首发送即时正文') && !!byId('btn-stop-chat')",
      captureExpr: "({ visible: streams.some(s => s.url.endsWith('/stream') && s.readyState === 1) && byId('live-run-block')?.textContent.includes('首发送即时正文') && !!byId('btn-stop-chat'), userMsgVisible: Boolean(chat()?.textContent.includes('首次建立会话')) })",
      triggerExpr: "byId('btn-send-chat').click()",
      timeoutMs: 2500,
    })
    await Promise.all([
      f.ready().then(() => f.write('首发送即时正文')),
      obs.wait().then(r => { observed = r }),
    ])
    await firstGetStateGate.waitEntered(1, { timeoutMs: 2000, label: 'delayed get-state started' })
    const elapsed = Math.round(observed.elapsedMs)
    console.log('首发送至会话建连且正文可见', elapsed, 'ms，延迟的全局请求数', checks)
    assert.equal(observed.ok && observed.data.visible, true, '首发送后会话流建连且正文与停止按钮可见')
    assert.equal(observed.data.userMsgVisible, false, '会话流和正文可见不得等待挂起的首个 get-state')
    assert.ok(elapsed < 500, `in-page first-send visible took ${elapsed}ms`)
    // Keep the first get-state gated until the client's timeout fires a second poll to recover the user message.
    await wait("chat().textContent.includes('首次建立会话')")
    assert.ok(checks >= 2, '超时后通过全局补查拿到用户消息')
    assert.equal(await read("streams.filter(s => s.url.endsWith('/stream')).length"), 1, '全局补查不重复建连')
  } finally {
    firstGetStateGate.release()
  }
  f.finish()
  await waitFor(() => !f.topic().running)
})

recoveryCase('#60 正式回复先到，已结束轮次的 run.started 和增量不能复活气泡', async ctx => {
  const { f, read, wait } = ctx
  await idleSession(ctx)
  // Hold the actual SSE delivery until a single idle snapshot carries the saved reply.
  await read(`(() => {
    const stream = streams.find(s => s.url.endsWith('/stream') && s.readyState === 1)
    const deliver = stream.onmessage
    window.backlog = []
    stream.onmessage = e => backlog.push({ frame: JSON.parse(e.data), release: () => deliver(e) })
    const normal = window.fetch
    window.blocked = true
    window.fetch = (url, init) => blocked && (url.endsWith('/get-state') || url.startsWith('/api/sessions/'))
      ? Promise.reject(new Error('offline')) : normal(url, init)
  })()`)
  const turn = await f.send('快照先到')
  await f.ready(2)
  f.write('已经入库的回复')
  f.finish()
  await waitFor(() => !f.topic().running)
  await wait("backlog.some(e => e.frame.event === 'run.completed')")
  assert.equal(await read("backlog.find(e => e.frame.event === 'run.started').frame.run_id"), turn.runId)
  await read('window.blocked = false')
  await f.core.dispatchRpc('update-topic', { topicId: f.topicId, title: '核对已完成轮次' })
  const saved = "[...chat().querySelectorAll('[data-testid=assistant-msg]')].some(el => el.textContent.includes('已经入库的回复'))"
  await wait(saved)
  await read('window.blocked = true')
  for (const event of ['run.started', 'message.delta']) {
    await read(`backlog.find(e => e.frame.event === '${event}').release()
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    assert.deepEqual(await read(`[${saved}, !!byId('btn-send-chat'), !!byId('btn-stop-chat'), !!byId('live-run-block')]`),
      [true, true, false, false], event)
  }
})

recoveryCase('#60 展开工具详情与思考后上翻 345px，交接占位等高且回填后距底不变', async ({ f, start, read, wait }) => {
  await start()
  f.update({ type: 'reasoning.delta', text: '分析步骤\n'.repeat(20) })
  f.update({ type: 'tool.started', callId: 'read', name: 'read', input: { path: 'README.md' } })
  f.update({ type: 'tool.completed', callId: 'read', result: '工具详情\n'.repeat(40) })
  f.write('带工具的长回复\n' + '正文段落\n'.repeat(100) + '工具回复末尾')
  await wait("byId('live-run-block')?.textContent.includes('工具回复末尾') && !!byId('tool-pill')")
  await read("byId('live-thinking-toggle').click(); byId('tool-pill').click()")
  await wait("!!byId('live-thinking-content') && !!byId('tool-detail-output') && gap() <= 1")
  await read('chat().scrollTop -= 345')
  await wait("!!byId('jump-to-bottom') && gap() === 345")
  const height = await read("byId('live-run-block').getBoundingClientRect().height")
  const stateGate = createDeferredGate()
  const rpc = f.core.dispatchRpc
  f.core.dispatchRpc = async (name, ...args) => {
    const result = await rpc(name, ...args)
    if (name === 'get-state') await stateGate.enter()
    return result
  }
  let during
  try {
    f.finish()
    await wait("!byId('live-run-block') && !!byId('btn-send-chat')")
    during = await read("[gap(), !!byId('jump-to-bottom'), chat().querySelector('.ic-chat-history').lastElementChild.getBoundingClientRect().height]")
  } finally {
    stateGate.release()
  }
  await wait("[...chat().querySelectorAll('[data-testid=assistant-msg]')].some(el => el.textContent.includes('工具回复末尾'))")
  await settleFrames(read, 2)
  const after = await read("[gap(), !!byId('jump-to-bottom')]")
  console.log('展开工具详情，原高度、交接中与回填后', height, during, after)
  assert.deepEqual(during, [345, true, height])
  assert.deepEqual(after, [345, true])
})

recoveryCase('#60 首次补查失败后，终态前发出的旧空闲快照不能取消重试', async ctx => {
  const { f, read, wait } = ctx
  await idleSession(ctx)
  await syncIdleTopic(ctx)
  await read(`(() => {
    const normal = window.fetch
    window.checks = 0
    window.fetch = async (url, init) => {
      if (!url.endsWith('/get-state')) return normal(url, init)
      if (!window.releaseIdle) {
        const response = await normal(url, init)
        const idle = (await response.clone().json()).result.topics.find(t => t.id === '${f.topicId}')
        window.wasIdle = !idle.running && !idle.activeRunId && idle.messagesWindow === 'full'
        await new Promise(resolve => window.releaseIdle = resolve)
        return response
      }
      if (++checks === 1) throw new Error('首次补查失败')
      return normal(url, init)
    }
  })()`)
  await f.core.dispatchRpc('update-topic', { topicId: f.topicId, title: '空闲时的快照' })
  await wait('!!window.releaseIdle')
  assert.ok(await read('window.wasIdle'))
  await read("streams.filter(s => !s.url.endsWith('/stream')).forEach(s => s.close())")
  await f.send('外部发起新轮')
  await f.ready(2)
  f.write('第二轮已写入')
  await wait("byId('live-run-block')?.textContent.includes('第二轮已写入') && !!byId('btn-stop-chat')")
  f.finish()
  await wait("!byId('live-run-block') && !!byId('btn-send-chat') && checks === 1")
  await read('releaseIdle()')
  await wait("checks >= 2 && [...chat().querySelectorAll('[data-testid=assistant-msg]')].some(el => el.textContent.includes('第二轮已写入'))", 2000)
  console.log('释放旧空闲快照后，正式正文可见，补查次数', await read('checks'))
})

for (const send of [true, false]) {
  recoveryCase('#60 回复交接期间恢复跟随 / ' + (send ? '发送自己的消息' : '手动滚到底部'), async ({ f, start, read, wait, page }) => {
    await start()
    f.write('第一轮长回复\n' + '正文\n'.repeat(100) + '第一轮尾部')
    await wait("byId('live-run-block')?.textContent.includes('第一轮尾部') && gap() <= 1")
    await read('chat().scrollTop -= 345')
    await wait("!!byId('jump-to-bottom') && gap() === 345")
    const gate = Promise.withResolvers()
    const rpc = f.core.dispatchRpc
    f.core.dispatchRpc = async (name, ...args) => {
      const result = await rpc(name, ...args)
      if (name === 'get-state') await gate.promise
      return result
    }
    try {
      f.finish()
      await wait("!byId('live-run-block') && !!byId('btn-send-chat') && chat().textContent.includes('第一轮尾部')")
      if (send) {
        await read("draft('主动续发')")
        await read("byId('btn-send-chat').click()")
      } else {
        const { x, y } = await read('chat().getBoundingClientRect().toJSON()')
        await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: x + 40, y: y + 60, deltaX: 0, deltaY: 600 })
        await wait('gap() <= 1')
        await f.send('新一轮')
      }
      await f.ready(2)
      f.write('继续增长\n' + '第二轮\n'.repeat(50) + '第二轮尾部')
      await wait("byId('live-run-block')?.textContent.includes('第二轮尾部')")
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.deepEqual(await read("[gap(), !!byId('jump-to-bottom')]"), [0, false])
    } finally {
      gate.resolve()
    }
    await wait("[...chat().querySelectorAll('[data-testid=assistant-msg]')].some(el => el.textContent.includes('第一轮尾部')) && gap() <= 1 && !byId('jump-to-bottom')")
    f.finish()
    await waitFor(() => !f.topic().running)
  })
}
