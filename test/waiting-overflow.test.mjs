// @tier render @area board cards
// IC_WAITING_EVIDENCE=1 node --test test/waiting-overflow.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { evidenceOut, REPO_ROOT } from './helpers/evidence-out.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_WAITING_EVIDENCE === '1' && evidenceOut('k86-waiting-overflow')
const labels = [
  '先保留现有星图收藏列表，等新版离线地图在手机和桌面都通过验证后，再把用户保存的观测位置和备注一起迁移过去',
  '仅导入观测记录，使用离线索引 StarAtlasOfflineObservationHistoryWithoutLocationOrPersonalNotes',
  '稍后决定', '取消迁移',
]

async function seed(root) {
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    const { id } = core.db.createTopic({ id: 'moving', title: '星图收藏迁移' })
    core.db.appendTopicMessage(id, { role: 'user', content: '帮我把收藏的星图迁移到新版离线地图。' })
    await core.orchestrator.askUser({
      topicId: id, title: '新版离线地图上线后，旧版星图中收藏的观测位置、历史记录和备注是否需要一起迁移？',
      why: '旧版索引 StarAtlasSavedObservationLocationsAndPersonalNotesFromDesktop 与新版格式不兼容。',
      options: [{ label: labels[0], recommended: true }, ...labels.slice(1)],
    })
    core.db.updateTopic(id, { queuePaused: true }) // 收下答复，避免启动引擎。
  } finally {
    core.dispose()
  }
}

async function measure() {
  await document.fonts.ready
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const card = document.querySelector('.ic-waiting-card')
  const pane = card.closest('.ic-chat-pane')
  // A text node has no box: its sizes stay undefined, only its lines count.
  const size = el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight })
  const textSize = el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    return { ...size(el), text: el.textContent, lines: new Set([...range.getClientRects()].map(r => r.top)).size }
  }
  const open = card.querySelector('[data-testid="decision-open-desk"]')
  const { x, y, width, height } = open.getBoundingClientRect()
  return {
    width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.theme, cardId: card.dataset.cardId,
    controls: card.querySelectorAll('button, input, textarea').length, aurora: document.querySelector('.ic-chief-aurora').dataset.state,
    pane: size(pane), card: size(card), title: textSize(card.querySelector('strong')), brief: textSize(card.querySelector('.ic-decision-notice-brief')),
    open: { ...size(open), lines: textSize(open.lastChild).lines, reachable: open.contains(document.elementFromPoint(x + width / 2, y + height / 2)) },
  }
}

renderTest('#86 / #346 聊天区的等待卡只放摘要与去许愿台的入口：长文本不撑破；暂搁后不再催，拍板后消失', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 60000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-waiting-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    await seed(root)
    kernel = startKernel({ repo: REPO_ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    const checks = []
    for (const [width, height] of [[1440, 900], [1280, 720], [390, 844]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width === 390 })
      for (const theme of ['light', 'dark']) {
        await send('Page.navigate', { url: kernel.base + '/?theme=' + theme + (width === 390 ? '&topic=moving' : '') })
        await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${theme}' &&
          document.querySelector('.ic-waiting-card')?.offsetWidth > 0`), 'waiting card')
        const check = await evaluate('(' + measure + ')()')
        const { pane, card, title, brief, open } = check
        const where = JSON.stringify(check)
        assert.deepEqual([check.width, check.height, check.theme], [width, height, theme], where)
        for (const el of [card, title, brief, open, pane]) assert.ok(el.clientWidth > 0 && el.scrollWidth <= el.clientWidth, where)
        assert.ok(title.lines > 1 && title.text.includes('观测位置、历史记录和备注是否需要一起迁移'), where)
        assert.match(brief.text, /StarAtlasSavedObservationLocationsAndPersonalNotesFromDesktop/)
        assert.equal(check.controls, 1, 'the chat offers no answer and no way to drop the question')
        assert.ok(open.reachable && open.lines === 1, where)
        assert.ok(card.clientHeight <= height / 2 && card.scrollHeight <= card.clientHeight, where)
        assert.equal(check.aurora, 'waiting')
        if (evidence) {
          mkdirSync(evidence, { recursive: true })
          check.file = width + '-' + theme + '.png'
          const { data } = await send('Page.captureScreenshot', { format: 'png' })
          writeFileSync(join(evidence, check.file), Buffer.from(data, 'base64'))
          checks.push(check)
        }
      }
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await send('Page.navigate', { url: kernel.base + '/?theme=light' })
    const click = async id => {
      const selector = JSON.stringify(`[data-testid="${id}"]`)
      await waitFor(() => evaluate(`!!document.querySelector(${selector}) && !document.querySelector(${selector}).disabled`), id)
      await evaluate(`document.querySelector(${selector}).click()`)
    }
    const { cardId } = await (async () => {
      await waitFor(() => evaluate("document.querySelector('.ic-waiting-card')?.offsetWidth > 0"), 'waiting card again')
      return evaluate('(' + measure + ')()')
    })()
    const toCard = async () => {
      await click('decision-open-desk')
      await waitFor(() => evaluate(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${JSON.stringify(cardId)}`), 'the desk shows the same card')
    }
    const closeDesk = async () => {
      await click('deck-close-btn')
      await waitFor(() => evaluate("!document.querySelector('[data-testid=\"card-deck-stage\"]')"), 'desk closed')
    }
    const state = "[document.querySelector('.ic-waiting-card')?.classList.contains('is-put-aside'), document.querySelector('.ic-chief-aurora').dataset.state].join()"

    await toCard()
    await click('deck-btn-put-aside')
    await waitFor(() => evaluate(state + " === 'true,idle'"), 'put aside: the chat no longer asks')
    assert.match(await evaluate("document.querySelector('.ic-waiting-card strong').textContent"), /^已暂搁：/)
    await closeDesk()
    await toCard()
    await click('deck-btn-reopen')
    await waitFor(() => evaluate(state + " === 'false,waiting'"), 'reopened: the chat asks again')
    await waitFor(() => evaluate("document.querySelector('[data-testid=\"card-deck-stage\"]').dataset.deckTab"), 'desk tab')
    await closeDesk()
    await toCard()
    await click('deck-opt-q-1-opt-1')
    await click('deck-btn-submit')
    const topic = await waitFor(async () => {
      const [current] = (await rpc(kernel.base, 'get-state', { full: true })).result.topics
      return current.queue.length && current
    }, 'queued reply')
    assert.equal(topic.waiting, null)
    assert.equal(topic.queue.length, 1)
    assert.ok(topic.queue[0].text.includes(labels[0]), topic.queue[0].text)
    await waitFor(() => evaluate("!document.querySelector('.ic-waiting-card')"), 'answered: the summary is gone')
    if (evidence) writeFileSync(join(evidence, 'render-report.json'), JSON.stringify(checks, null, 2) + '\n')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
