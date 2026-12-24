// @tier render @area cards topics
// #346 Real render of the ways around the Wish Desk that used to lose a decision: an instruction from the card detail
// closes a card only after a yes, a card without a topic offers no in-card question, notes neither hide nor count as
// decisions, and an answer that did not reach its topic can be sent again.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const q = JSON.stringify

renderTest('#346 真渲染：发指令先确认再关卡、无话题卡不显示提问、说明卡不挤掉也不计入待拍板、答案没送达可重发', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 60000,
}, async (signal, t) => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k346-')
  let web, browser, page, turn
  const runtime = createSessionRuntime({
    dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
    adapter: {
      onUpdate() { return () => {} },
      async createSession({ sessionId }) { return { sessionId } },
      prompt() { turn = Promise.withResolvers(); return turn.promise },
      async cancel() { turn?.resolve({ stopReason: 'cancelled' }) },
    },
  })
  const core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    const project = core.db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
    const topic = core.db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
    const todo = core.db.createTodo({ projectId: project.id, title: '导入观测点', kind: 'research' })
    const session = runtime.createSession({ agent: 'hermes' })
    core.db.updateTodo(todo.id, { sessionId: session.id, agentId: 'agent-builder' })
    // Oldest first: the two decisions, then more notes than one page holds.
    const { card: taskCard } = await core.askUser({ todoId: todo.id, title: '保留收藏？', options: ['保留', '清空'] })
    const { card: topicCard } = await core.askUser({
      topicId: topic.id, title: '发布窗口',
      questions: [{ id: 'scope', prompt: '先发哪些？', options: ['全部', '仅收藏'] }, { id: 'when', prompt: '何时上线？', options: ['今天', '周末'] }],
    })
    for (let i = 0; i < 201; i += 1) core.db.createCard({ kind: 'note', projectId: project.id, title: `说明 ${i}`, createdAt: Date.now() + i })

    web = createStandaloneServer({ core, runtime })
    const { port } = await web.listen(0)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    const wait = expr => waitFor(() => evaluate(expr), expr)
    const click = async id => {
      await wait(`!!byId(${q(id)}) && !byId(${q(id)}).disabled`)
      await evaluate(`byId(${q(id)}).click()`)
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('infinite-code:locale', 'zh')
      window.pageErrors = []
      addEventListener('error', e => pageErrors.push(String(e.message)))
      window.byId = id => document.querySelector('[data-testid="' + id + '"]')
      window.shown = () => byId('deck-active-card')?.dataset.cardId
      window.composer = () => document.querySelector('.ic-drawer .ic-drawer-note-actions')?.parentElement.querySelector('textarea')
      window.sendInstruction = () => document.querySelector('.ic-drawer .ic-drawer-note-actions .ic-btn.primary')
    ` })
    const open = async query => {
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&${query}` })
      await wait("document.readyState === 'complete' && !!document.querySelector('.ic-inbox-pill-count')")
    }

    // ── 1. One number in the topbar and the desk; notes are listed apart.
    await open(`topic=${topic.id}`)
    assert.equal(await evaluate("document.querySelector('.ic-inbox-pill-count').innerText"), '2')
    await click('approval-inbox-btn')
    await wait("!!byId('deck-active-card')")
    assert.equal(await evaluate("byId('deck-count-open').innerText"), '2')
    assert.match(await evaluate("byId('deck-count-notes').innerText"), /^说明 201$/)

    // ── 2. The chat leads to its own card, although it is not the first one. A topic card can be asked about.
    await click('deck-close-btn')
    await wait("!byId('card-deck-stage')")
    assert.match(await evaluate("document.querySelector('.ic-waiting-card').innerText"), /发布窗口[\s\S]*2 题[\s\S]*先发哪些/)
    await click('decision-open-desk')
    await wait(`shown() === ${q(topicCard.id)}`)
    assert.equal(await evaluate("!!byId('deck-thread-ask-from-note')"), true)

    // ── 3. The answer does not reach the topic: the decision stands, and sending again delivers it once.
    const { createSession } = runtime
    runtime.createSession = () => { throw new Error('引擎未启动') }
    await click('deck-opt-scope-opt-2')
    await click('deck-opt-when-opt-1')
    await click('deck-btn-submit')
    await wait(`shown() === ${q(topicCard.id)} && !!byId('deck-reply-undelivered') && byId('card-deck-stage').dataset.deckTab === 'closed'`)
    assert.equal(core.db.getCard(topicCard.id).status, 'resolved')
    await click('deck-reply-resend')
    await wait("document.querySelector('.ic-toasts')?.innerText.includes('引擎未启动')")
    assert.equal(await evaluate("!!byId('deck-reply-undelivered')"), true, 'still undelivered: the way to send again stays')
    runtime.createSession = createSession
    await click('deck-reply-resend')
    await wait("!byId('deck-reply-undelivered') && !!byId('deck-resolution-summary')")
    const sent = core.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'user')
    assert.equal(sent.length, 1)
    assert.match(sent[0].content, /仅收藏[\s\S]*今天/)
    assert.equal(core.db.getCard(topicCard.id).resolvedAt > 0, true)

    // ── 4. A card without a topic has nobody to ask: a message to its task would close it.
    await click('deck-close-btn')
    await open(`topic=${topic.id}&todo=${todo.id}`)
    assert.equal(await evaluate("document.querySelector('.ic-inbox-pill-count').innerText"), '1')
    await click('decision-open-desk')
    await wait(`shown() === ${q(taskCard.id)}`)
    assert.equal(await evaluate("!!byId('deck-thread-ask-from-note')"), false)
    await click('deck-thread-toggle')
    await wait("!!byId('deck-thread-panel')")
    assert.equal(await evaluate("!!byId('deck-thread-input')"), false)

    // ── 5. An instruction from the card detail: cancelling keeps the card and the text, a yes closes the card.
    await open(`todo=${todo.id}`)
    await wait('!!composer()')
    await evaluate('composer().focus()')
    await send('Input.insertText', { text: '先别清空，直接继续' })
    await wait('!sendInstruction().disabled')
    await evaluate('sendInstruction().click()')
    await wait("byId('confirm-close-decision')?.innerText.includes('保留收藏？')")
    await click('confirm-close-decision-cancel')
    await wait("!byId('confirm-close-decision') && !sendInstruction().disabled")
    assert.equal(await evaluate('composer().value'), '先别清空，直接继续')
    assert.deepEqual([core.db.getCard(taskCard.id).status, core.db.getTodo(todo.id).phase], ['open', 'confirm'])
    await evaluate('sendInstruction().click()')
    await click('confirm-close-decision-confirm')
    await wait("!!document.querySelector('.ic-inbox-idle') && !byId('decision-notice') && composer().value === ''")
    assert.deepEqual([core.db.getCard(taskCard.id).status, core.db.getTodo(todo.id).phase], ['resolved', 'building'])
    assert.deepEqual(await evaluate('pageErrors'), [])
  } catch (err) {
    if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 900)').catch(() => ''))
    throw err
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    core.dispose()
    runtime.close()
    removeTempRoot(root)
  }
})
