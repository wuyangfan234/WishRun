// @tier render @area cards topics
// #387 Real render of an answer that reaches its topic on the second try: the Wish Desk stops saying 「没送到」 whatever
// order the replies arrive in. The order is set by gates in the kernel process, not by waiting: the pushed events after
// the list, another window that sends the answer, and answers read before the resend that arrive last.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createDeferredGate, settleFrames, waitUntil } from './helpers/deterministic.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const q = JSON.stringify
// Nothing is on its way any more when these waits start, so a state that does not come within this time never comes.
const SETTLED_MS = 5_000

const PAGE_SETUP = `
  localStorage.setItem('infinite-code:locale', 'zh')
  window.pageErrors = []
  addEventListener('error', e => pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
  window.byId = id => document.querySelector('[data-testid="' + id + '"]')
  window.shown = () => byId('deck-active-card')?.dataset.cardId
  window.answered = name => (window.__icRpcLog || []).filter(e => e.name === name).length
  // Remembers whether the warning comes back, however briefly.
  window.watchWarning = () => {
    window.warningCameBack = false
    new MutationObserver(() => { if (byId('deck-reply-undelivered')) window.warningCameBack = true }).observe(document.body, { childList: true, subtree: true })
  }
`

const DELIVERED = "!byId('deck-reply-undelivered') && !!byId('deck-resolution-summary')"

function deskTest(name, body) {
  renderTest(name, { skip: !binary && '未找到 Chromium 或 Chrome', timeout: 60000 }, async (signal, t) => {
    const root = makeTempRoot('ic-k387-')
    let web, browser, page, turn
    let heldEvents = null
    const runtime = createSessionRuntime({
      dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
      adapter: {
        onUpdate() { return () => {} },
        async createSession({ sessionId }) { return { sessionId } },
        prompt() { turn = Promise.withResolvers(); return turn.promise },
        async cancel() { turn?.resolve({ stopReason: 'cancelled' }) },
      },
    })
    const core = createOrchestrator({
      dataDir: root, workspaceDir: root, runtime, log: {},
      emitEvent(type, data) {
        if (heldEvents && type.startsWith('core.card.')) heldEvents.push({ type, data })
        else web?.broadcast({ type, data })
      },
    })
    // What the browser asked for. `hold(match)` keeps the first answer that matches from leaving the kernel; the answer
    // was read before that, so it says what was true then.
    const { dispatchRpc } = core
    const asked = {}
    const holds = []
    core.dispatchRpc = async (rpcName, input, ...rest) => {
      asked[rpcName] = (asked[rpcName] || 0) + 1
      const answer = await dispatchRpc(rpcName, input, ...rest)
      const at = holds.findIndex(h => h.match(rpcName, answer))
      if (at >= 0) await holds.splice(at, 1)[0].gate.enter()
      return answer
    }
    const gates = []
    const hold = match => {
      const gate = createDeferredGate()
      gates.push(gate)
      holds.push({ match, gate })
      return gate
    }
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      await core.startupRecovery
      core.db.updateSettings({ onboardingCompleted: true })
      const project = core.db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
      const topic = core.db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
      const { card } = await core.askUser({
        topicId: topic.id, title: '发布窗口',
        questions: [{ id: 'scope', prompt: '先发哪些？', options: ['全部', '仅收藏'] }, { id: 'when', prompt: '何时上线？', options: ['今天', '周末'] }],
      })
      web = createStandaloneServer({ core, runtime })
      const { port } = await web.listen(0)
      browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)
      const { evaluate, send } = page
      const wait = expr => waitFor(() => evaluate(expr), expr)
      const click = async id => {
        await wait(`!!byId(${q(id)}) && !byId(${q(id)}).disabled`)
        await evaluate(`byId(${q(id)}).click()`)
      }
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })
      await send('Page.enable')
      await send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SETUP })
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&topic=${topic.id}&card=${card.id}` })
      await wait(`document.readyState === 'complete' && shown() === ${q(card.id)} && !!byId('deck-opt-scope-opt-2')`)

      // Every answer the kernel gave to these calls has been read by the page, and drawn.
      const allRead = async (...names) => {
        for (const rpcName of names) await waitFor(async () => await evaluate(`answered(${q(rpcName)})`) === asked[rpcName], `${rpcName} 的应答都已读到`)
        await settleFrames(evaluate)
      }
      const { createSession } = runtime
      const engine = {
        stop() { runtime.createSession = () => { throw new Error('引擎未启动') } },
        start() { runtime.createSession = createSession },
      }
      await body({
        core, runtime, engine, project, topic, card, evaluate, wait, click, hold,
        delivery: answer => answer?.cards?.find(c => c.id === card.id)?.resolution?.replyDelivered,
        settled: (expr, label) => waitUntil(() => evaluate(expr), { timeoutMs: SETTLED_MS, label }),
        // Decides the card while the engine is down: the decision stands and its answer is not in the topic.
        decideUndelivered: async () => {
          engine.stop()
          await click('deck-opt-scope-opt-2')
          await click('deck-opt-when-opt-1')
          await click('deck-btn-submit')
          await wait(`shown() === ${q(card.id)} && !!byId('deck-reply-undelivered') && !byId('deck-reply-resend').disabled`)
          assert.equal(core.db.getCard(card.id).resolution.replyDelivered, false)
        },
        // Card events stay in the kernel until they are pushed one by one, each drawn before the next.
        holdEvents: () => { heldEvents = [] },
        pushHeldEvents: async () => {
          const pushed = []
          for (const event of heldEvents) {
            const before = asked['list-cards']
            web.broadcast(event)
            pushed.push(event.data.card.resolution.replyDelivered)
            await waitFor(() => asked['list-cards'] > before, '推送让页面重读列表')
            await allRead('list-cards')
          }
          heldEvents = null
          return pushed
        },
        allRead,
        askedFor: rpcName => asked[rpcName] || 0,
      })

      // Whatever the order was: decided once, delivered once, one message in the topic.
      const sent = core.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'user')
      assert.equal(sent.length, 1, '话题里只有一条答案')
      assert.match(sent[0].content, /仅收藏[\s\S]*今天/)
      const history = core.db.listCardObservations(card.id).map(o => o.eventKind)
      assert.deepEqual(['resolved', 'reply_delivered'].map(kind => history.filter(k => k === kind).length), [1, 1], '只拍板一次，只送达一次')
      assert.deepEqual(await evaluate('pageErrors'), [])
    } catch (err) {
      if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 900)').catch(() => ''))
      throw err
    } finally {
      for (const gate of gates) gate.release()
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

deskTest('#387 真渲染：重发成功的应答先到、新列表和推送后到，「没送到」照样消失；迟到的旧推送不把它带回来', async ({
  engine, evaluate, wait, click, hold, delivery, settled, decideUndelivered, holdEvents, pushHeldEvents,
}) => {
  await decideUndelivered()
  // From here on the page learns nothing by push.
  holdEvents()
  await click('deck-reply-resend')
  await wait("document.querySelector('.ic-toasts')?.innerText.includes('引擎未启动') && !byId('deck-reply-resend').disabled")
  assert.equal(await evaluate("!!byId('deck-reply-undelivered')"), true, '又没送到：提示和重发都还在')

  // The reply to the resend is in, the list that shows its result is not: the page still holds the version from before.
  engine.start()
  const list = hold((name, answer) => name === 'list-cards' && delivery(answer) === true)
  await click('deck-reply-resend')
  await list.waitEntered()
  await settleFrames(evaluate)
  assert.equal(await evaluate("byId('deck-reply-resend').disabled"), true, '结果没读回来之前不能再点一次')
  list.release()
  await settled(DELIVERED, '新列表读回来后，「没送到」消失')
  await wait("document.querySelector('.ic-toasts')?.innerText.includes('答案已送达话题')")

  await evaluate('watchWarning()')
  assert.deepEqual(await pushHeldEvents(), [false, true], '先是那次失败，再是这次成功')
  assert.equal(await evaluate(DELIVERED), true)
  assert.equal(await evaluate('warningCameBack'), false)
})

deskTest('#387 真渲染：在别的窗口重发，正开着的这张卡跟着变；又失败时提示和重发都在', async ({ core, engine, card, evaluate, settled, decideUndelivered, allRead, askedFor }) => {
  await decideUndelivered()
  await allRead('list-cards')
  const resendElsewhere = async () => {
    const before = askedFor('list-cards')
    const { replyDelivered } = await core.dispatchRpc('resend-card-reply', { cardId: card.id })
    await waitFor(() => askedFor('list-cards') > before, '推送让页面重读列表')
    await allRead('list-cards')
    return replyDelivered
  }
  assert.equal(await resendElsewhere(), false)
  assert.equal(await evaluate("!!byId('deck-reply-undelivered') && !byId('deck-reply-resend').disabled"), true)
  engine.start()
  assert.equal(await resendElsewhere(), true)
  await settled(DELIVERED, '别处送达后，这里的「没送到」消失')
})

deskTest('#387 真渲染：重发之前读出的旧列表和旧详情最后才到，不盖回新状态', async ({
  core, engine, project, evaluate, click, hold, delivery, settled, decideUndelivered, holdEvents, allRead,
}) => {
  const has = (answer, kind) => Boolean(answer.observations?.some(o => o.eventKind === kind))
  const oldDetail = hold((name, answer) => name === 'get-card' && has(answer, 'reply_failed') && !has(answer, 'reply_delivered'))
  await decideUndelivered()
  await oldDetail.waitEntered()
  // Another question comes in: the page reads its list again, and that answer is overtaken by the resend. No card event
  // is pushed, so nothing but the order of the requests tells that it is the older one.
  holdEvents()
  const oldList = hold((name, answer) => name === 'list-cards' && delivery(answer) === false)
  const other = core.db.createTopic({ projectId: project.id, title: '图例', autopilot: false })
  await core.askUser({ topicId: other.id, title: '图例配色', options: ['冷色', '暖色'] })
  await oldList.waitEntered()

  engine.start()
  await click('deck-reply-resend')
  await settled(DELIVERED, '重发后「没送到」消失')
  await click('deck-thread-toggle')
  await click('deck-thread-tab-audit')
  await settled("!!byId('deck-audit-reply_delivered')", '历史里有「答案已送达话题」')

  await evaluate('watchWarning()')
  oldList.release()
  oldDetail.release()
  await allRead('list-cards', 'get-card')
  assert.equal(await evaluate(DELIVERED), true)
  assert.equal(await evaluate('warningCameBack'), false)
  assert.equal(await evaluate("!!byId('deck-audit-reply_delivered')"), true, '旧详情不会抹掉送达记录')
})
