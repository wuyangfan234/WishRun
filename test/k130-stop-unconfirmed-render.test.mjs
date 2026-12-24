// @tier render @area runtime todos topics
// IC_K130_EVIDENCE=1 node --test test/k130-stop-unconfirmed-render.test.mjs
// #130: a stop the previous kernel could not confirm is held until the user confirms it in the card drawer.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { settleFrames, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K130_EVIDENCE === '1' && evidenceOut('k130-stop-unconfirmed')

// An engine that never answers: every turn stays open, as a Hermes gateway turn the kernel lost track of.
const silentAdapter = () => ({
  onUpdate() { return () => {} },
  async createSession({ sessionId }) { return { sessionId } },
  prompt() { return new Promise(() => {}) },
  async cancel() {},
})

// 一次重启同时恢复三类会话。Node 和浏览器各自建库，互不消耗对方的待确认状态。
async function recover(t) {
  const { root, defer } = tempDir(t, 'ic-k320-recovery-')
  const before = createSessionRuntime({ dataDir: root, log: {}, adapter: silentAdapter() })
  const previous = createOrchestrator({ dataDir: root, workspaceDir: root, runtime: before, log: {} })
  let id, build, lead, topicId, tidy
  try {
    await previous.startupRecovery
    previous.db.updateSettings({ onboardingCompleted: true })
    const project = previous.db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
    id = previous.db.createTodo({ projectId: project.id, title: '导入观测点', kind: 'research' }).id
    build = before.createSession({ agent: 'hermes' })
    previous.db.updateTodo(id, { sessionId: build.id, agentId: 'agent-builder', phase: 'building' })
    before.db.prepare('UPDATE sessions SET pending_acp_stop = ? WHERE id = ?').run('acp-held-1', build.id)

    lead = before.createSession({ agent: 'hermes', role: 'chief', cwd: root })
    topicId = previous.db.createTopic({ title: '星图周报', sessionId: lead.id }).id
    before.db.prepare('UPDATE sessions SET inflight_acp_prompt = ? WHERE id = ?').run('acp-topic-1', lead.id)

    for (const title of ['观测点命名', '观测点命名（重复）']) previous.db.saveMemory({ scope: 'global', title, content: `${title}：样例` })
    tidy = before.createSession({ title: 'Tidy-up memories (subtractive)', agent: 'hermes', role: 'tidy', cwd: root })
    before.db.prepare('UPDATE sessions SET inflight_acp_prompt = ? WHERE id = ?').run('acp-tidy-1', tidy.id)
    previous.db.setKv('maintenance_turns', {
      tidy: { kind: 'tidy', sessionId: tidy.id, engine: 'hermes', via: 'runtime', bootId: 'previous', startedAt: Date.now() - 60000 },
      'probe:hermes-acp': { kind: 'probe:hermes-acp', sessionId: 'probe-hermes-acp-1', engine: 'hermes', via: 'adapter', bootId: 'previous', startedAt: Date.now() - 90000, heldAt: Date.now() - 80000, acpSessionId: 'acp-probe-1' },
    })
  } finally {
    previous.dispose()
    before.close()
  }

  let web
  const prompts = []
  const adapter = { ...silentAdapter(), prompt(sessionId, text) { prompts.push(text); return new Promise(() => {}) } }
  const runtime = createSessionRuntime({ dataDir: root, log: {}, adapter, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
  defer(() => runtime.close())
  const core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
  defer(() => core.dispose())
  await core.startupRecovery
  return {
    root, core, runtime, id, build, lead, topicId, tidy, prompts,
    queue: () => core.sendTopicMessage({ topicId, content: '继续整理观测点' }),
    async listen() {
      web = createStandaloneServer({ core, runtime })
      defer(() => web.close())
      return web.listen(0)
    },
  }
}

test('#130 重启恢复保留构建、话题与整理占位，消息只排队，重复整理被拒', async t => {
  const { core, runtime, id, build, lead, topicId, tidy, prompts, queue } = await recover(t)
  assert.ok(runtime.pendingCancellation(build.id))
  assert.equal(core.db.getTodo(id).phase, 'building')
  assert.ok(runtime.pendingCancellation(lead.id))
  await queue()
  assert.deepEqual(core.db.listTopicQueue(topicId).map(q => q.text), ['继续整理观测点'])
  assert.deepEqual(prompts, [])
  assert.ok(runtime.pendingCancellation(tidy.id))
  await assert.rejects(core.tidyMemories({ dryRun: true }), /尚未确认停止/)
})

renderTest('#130 真渲染：重启后中英文待确认停止，按视图独立放行', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 60000,
}, async (signal, t) => {
  const { root, core, runtime, id, build, lead, topicId, tidy, prompts, queue, listen } = await recover(t)
  const [debugPort] = await freePorts(1)
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await queue()
    const { port } = await listen()
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    const wait = expr => waitUntil(() => evaluate(expr), { label: expr, signal, timeoutMs: 25_000 })
    const capture = async name => {
      if (!evidence) return
      mkdirSync(evidence, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, name + '.png'), Buffer.from(data, 'base64'))
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('infinite-code:board-scope', 'project')
      localStorage.setItem('infinite-code:locale', new URLSearchParams(location.search).get('lang') || 'zh')
      const kind = new URLSearchParams(location.search).has('todo') ? 'todo' : 'topic'
      window.held = () => document.querySelector('[data-testid="' + kind + '-stop-unconfirmed"]')
      window.confirmButton = () => document.querySelector('[data-testid="' + kind + '-confirm-stopped"]')
      window.notice = kind => document.querySelector('[data-testid="maintenance-stop-unconfirmed"][data-kind="' + kind + '"]')
      window.nav = labels => [...document.querySelectorAll('button.ic-sb-row')].find(b => labels.includes(b.getAttribute('aria-label')))
    ` })
    const open = async query => {
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/?${query}` })
      await wait(`location.search === '?${query}' && document.documentElement.lang.startsWith(new URLSearchParams(location.search).get('lang')) && !!held() && !!confirmButton()`)
    }
    const resize = async mobile => {
      const width = mobile ? 390 : 1440
      await send('Emulation.setDeviceMetricsOverride', { width, height: mobile ? 844 : 900, mobile, deviceScaleFactor: mobile ? 2 : 1 })
      await wait(`innerWidth === ${width} && !!held() && !!confirmButton()`)
      await settleFrames(evaluate)
    }

    await t.test('任务卡展示构建会话，确认后解除占位并写入时间线', async () => {
      await open(`todo=${id}&theme=light&lang=zh`)
      const zh = await evaluate('held().innerText')
      for (const text of ['原回合未确认停止', '内核重启前原回合未确认结束', '构建会话', 'acp-held-1', '确认已停止', '重连或恢复会话成功不代表已停止']) {
        assert.ok(zh.includes(text), `${text} in ${zh}`)
      }
      assert.equal(await evaluate('confirmButton().disabled'), false)
      await capture('zh-light-held')

      await open(`todo=${id}&theme=dark&lang=en`)
      const en = await evaluate('held().innerText')
      for (const text of ['Previous turn not confirmed stopped', 'The previous kernel stopped before this turn confirmed its end', 'Build session', 'acp-held-1', 'Confirm stopped']) {
        assert.ok(en.includes(text), `${text} in ${en}`)
      }
      assert.doesNotMatch(en, /\p{Script=Han}/u)
      await capture('en-dark-held')
      // Phone width: the longer English title never clips or covers the button.
      await resize(true)
      const geometry = JSON.parse(await evaluate(`(() => {
        const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }
        return JSON.stringify({ card: box(held()), button: box(confirmButton()), title: box(held().querySelector('.ic-card-title')),
          viewport: innerWidth, scroll: confirmButton().scrollWidth, client: confirmButton().clientWidth })
      })()`))
      const { card, button, title, viewport, scroll, client } = geometry
      assert.ok(button.left >= card.left && button.right <= card.right && button.right <= viewport, JSON.stringify(geometry))
      // Same row without overlap, or wrapped below the title.
      assert.ok(scroll <= client + 1 && (title.right <= button.left + 0.5 || title.bottom <= button.top + 0.5), JSON.stringify(geometry))
      await capture('en-dark-held-390')
      await resize(false)

      await evaluate('confirmButton().click()')
      await wait('!held()')
      assert.equal(runtime.pendingCancellation(build.id), null)
      assert.equal(runtime.db.prepare('SELECT pending_acp_stop FROM sessions WHERE id = ?').get(build.id).pending_acp_stop, null)
      const timeline = core.db.getTodo(id).timeline.map(e => e.event)
      assert.equal(timeline.filter(e => /用户确认原回合已在引擎侧结束/.test(e)).length, 1)
      assert.ok(timeline.some(e => /内核重启后无法确认原回合已结束.*确认已停止/.test(e)))
      assert.equal(core.db.getTodo(id).phase, 'failed', 'released like any interrupted run, ready for retry')
      await capture('en-dark-confirmed')
    })

    await t.test('话题内确认后原会话发送排队消息', async () => {
      await open(`topic=${topicId}&theme=light&lang=zh`)
      const zh = await evaluate('held().innerText')
      for (const text of ['原回合未确认停止', '内核在原回合运行中退出', '总管会话', 'acp-topic-1', '确认已停止', '不会切换备用模型或改用新会话']) {
        assert.ok(zh.includes(text), `${text} in ${zh}`)
      }
      assert.equal(await evaluate('confirmButton().disabled'), false)
      // Resuming the queue would send around the old turn: not offered while the stop is held.
      assert.equal(await evaluate(`document.querySelector('[data-testid="btn-resume-topic-queue"]')?.disabled`), true)
      // The engine session id stays on one line when it fits.
      assert.equal(await evaluate(`(() => { const r = held().querySelector('li .ic-mono').getClientRects(); return r.length })()`), 1)
      await capture('zh-light-topic-held')

      await open(`topic=${topicId}&theme=dark&lang=en`)
      const en = await evaluate('held().innerText')
      for (const text of ['Previous turn not confirmed stopped', 'The kernel exited while this turn was running', 'Lead session', 'acp-topic-1', 'Confirm stopped']) {
        assert.ok(en.includes(text), `${text} in ${en}`)
      }
      assert.doesNotMatch(en, /\p{Script=Han}/u)
      await capture('en-dark-topic-held')
      await resize(true)
      const geometry = JSON.parse(await evaluate(`(() => {
        const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }
        return JSON.stringify({ card: box(held()), button: box(confirmButton()), title: box(held().querySelector('.ic-card-title')),
          viewport: innerWidth, scroll: confirmButton().scrollWidth, client: confirmButton().clientWidth,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth })
      })()`))
      const { card, button, title, viewport, scroll, client, overflow } = geometry
      assert.ok(card.left >= 0 && card.right <= viewport && overflow <= 0, JSON.stringify(geometry))
      assert.ok(button.left >= card.left && button.right <= card.right, JSON.stringify(geometry))
      assert.ok(scroll <= client + 1 && (title.right <= button.left + 0.5 || title.bottom <= button.top + 0.5), JSON.stringify(geometry))
      await capture('en-dark-topic-held-390')
      await resize(false)

      assert.deepEqual(prompts, [], 'nothing sent while the stop is unconfirmed')
      await evaluate('confirmButton().click()')
      await wait('!held()')
      assert.equal(runtime.pendingCancellation(lead.id), null)
      assert.deepEqual({ ...runtime.db.prepare('SELECT pending_acp_stop, inflight_acp_prompt FROM sessions WHERE id = ?').get(lead.id) },
        { pending_acp_stop: null, inflight_acp_prompt: null })
      await waitFor(() => prompts.length === 1, 'queued message sent after the confirmation')
      assert.match(prompts[0], /继续整理观测点/)
      assert.equal(core.db.getTopic(topicId).sessionId, lead.id, 'the same session continues')
      await capture('en-dark-topic-confirmed')
    })

    await t.test('记忆整理与引擎连接检测分别确认，互不解锁', async () => {
      const openKnowledge = async query => {
        await send('Page.navigate', { url: `http://127.0.0.1:${port}/?${query}` })
        await wait(`!!nav(['知识库', 'Knowledge'])`)
        await evaluate(`nav(['知识库', 'Knowledge']).click(), true`)
        await wait(`!!notice('tidy')`)
      }
      const openEngines = async query => {
        await send('Page.navigate', { url: `http://127.0.0.1:${port}/?${query}` })
        await wait(`!!nav(['设置', 'Settings'])`)
        await evaluate(`nav(['设置', 'Settings']).click(), true`)
        await wait(`!![...document.querySelectorAll('[role="tab"]')].find(b => /智能体与引擎|Agents & engines/.test(b.innerText))`)
        await evaluate(`[...document.querySelectorAll('[role="tab"]')].find(b => /智能体与引擎|Agents & engines/.test(b.innerText)).click(), true`)
        await wait(`!!notice('probe:hermes-acp')`)
      }

      await openKnowledge('theme=light&lang=zh')
      const zh = await evaluate(`notice('tidy').innerText`)
      for (const text of ['上一次记忆整理的引擎回合未确认停止', '内核在原回合运行中退出', 'acp-tidy-1', tidy.id, '确认已停止', '不会再开新的临时会话']) {
        assert.ok(zh.includes(text), `${text} in ${zh}`)
      }
      assert.equal(await evaluate(`document.querySelector('[data-testid="btn-tidy-memories"]').disabled`), true, 'tidy-up stays disabled')
      assert.equal(await evaluate(`!!notice('probe:hermes-acp')`), false, 'each page shows only its own kind')
      await capture('zh-light-tidy-held')

      await openKnowledge('theme=dark&lang=en')
      const en = await evaluate(`notice('tidy').innerText`)
      for (const text of ['Last memory tidy-up turn not confirmed stopped', 'The kernel exited while this turn was running', tidy.id, 'Confirm stopped']) {
        assert.ok(en.includes(text), `${text} in ${en}`)
      }
      assert.doesNotMatch(en, /\p{Script=Han}/u)
      await capture('en-dark-tidy-held')
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 })
      await openKnowledge('theme=dark&lang=en')
      const geometry = JSON.parse(await evaluate(`(() => {
        const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right } }
        const card = notice('tidy'), button = card.querySelector('[data-testid="maintenance-confirm-stopped"]')
        return JSON.stringify({ card: box(card), button: box(button), viewport: innerWidth, scroll: button.scrollWidth, client: button.clientWidth,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth })
      })()`))
      assert.ok(geometry.card.left >= 0 && geometry.card.right <= geometry.viewport && geometry.overflow <= 0, JSON.stringify(geometry))
      assert.ok(geometry.button.left >= geometry.card.left && geometry.button.right <= geometry.card.right && geometry.scroll <= geometry.client + 1, JSON.stringify(geometry))
      await capture('en-dark-tidy-held-390')
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })

      await openEngines('theme=dark&lang=en')
      const probe = await evaluate(`notice('probe:hermes-acp').innerText`)
      for (const text of ['hermes-acp', 'connection check not confirmed stopped', 'acp-probe-1', 'probe-hermes-acp-1', 'Confirm stopped']) {
        assert.ok(probe.includes(text), `${text} in ${probe}`)
      }
      assert.doesNotMatch(probe, /\p{Script=Han}/u)
      await capture('en-dark-probe-held')

      // Confirming the check releases the check only; the tidy-up stays held until its own confirmation.
      await evaluate(`notice('probe:hermes-acp').querySelector('[data-testid="maintenance-confirm-stopped"]').click(), true`)
      await wait(`!notice('probe:hermes-acp')`)
      assert.deepEqual(Object.keys(core.db.getKv('maintenance_turns', {})), ['tidy'])
      await openKnowledge('theme=dark&lang=en')
      await evaluate(`notice('tidy').querySelector('[data-testid="maintenance-confirm-stopped"]').click(), true`)
      await wait(`!notice('tidy')`)
      assert.equal(core.db.getKv('maintenance_turns', null), null)
      assert.equal(runtime.pendingCancellation(tidy.id), null)
      assert.ok(!runtime.getSession(tidy.id), 'the confirmed temporary session goes')
      await wait(`document.querySelector('[data-testid="btn-tidy-memories"]').disabled === false`)
      await capture('en-dark-maintenance-confirmed')
    })
  } catch (err) {
    if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 650)').catch(() => ''))
    throw err
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
  }
})
