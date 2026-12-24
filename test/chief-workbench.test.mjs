// @tier render @area topics
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { buildComposedPrompt, draftAfterSend, draftAfterWithdraw, emptyComposerDraft, orderedTopicQueue } from '../frontend/src/lib/composer-draft.js'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

test('慢请求成功只移除已发送的内容，保留新输入、新引用和上传中的文件', () => {
  const sent = { text: '原文', cards: [{ id: 'A' }], attachments: [{ localId: 'old' }] }
  const next = { text: '补充', cards: [{ id: 'B' }], attachments: [{ localId: 'new', status: 'uploading' }] }
  const current = {
    text: next.text, cards: [...sent.cards, ...next.cards], attachments: [...sent.attachments, ...next.attachments],
  }
  assert.deepEqual(draftAfterSend(current, sent), next)
  assert.deepEqual(draftAfterSend(sent, sent), { text: '', cards: [], attachments: [] })
})

test('#62 缺少元数据时原样放回文本，连续撤回按点击顺序换行追加', () => {
  const first = draftAfterWithdraw(emptyComposerDraft(), { text: '第一条\n第二行' })
  assert.deepEqual(first, { text: '第一条\n第二行', cards: [], attachments: [] })
  const second = draftAfterWithdraw(first, { text: '第二条', meta: null })
  assert.equal(second.text, '第一条\n第二行\n第二条')
  const original = { ...emptyComposerDraft(), text: '已有内容  ' }
  assert.equal(draftAfterWithdraw(original, { text: '补充' }).text, '已有内容  \n补充')
})

test('#62 仅附件不追加空行，保留上传中条目，附件与卡片去重，重发时引用只出现一次', () => {
  const uploading = { localId: 'upload', status: 'uploading' }
  const draft = { text: '草稿', cards: [{ id: 'td-old' }], attachments: [uploading] }
  const image = { id: 'att-image', mime: 'image/png', originalName: 'demo.png' }
  const files = draftAfterWithdraw(draft, { text: '', meta: { attachments: [null, {}, image] } })
  assert.equal(files.text, '草稿')
  assert.equal(files.attachments[0], uploading)
  assert.equal(files.attachments[1].kind, 'image')
  assert.equal(files.attachments[1].status, 'ready')
  const card = { id: 'td-62', title: '撤回', number: 62 }
  const text = buildComposedPrompt('核对', [card])
  const restored = draftAfterWithdraw(files, { text, meta: { attachments: [image], referencedCards: [card] } })
  assert.equal(restored.text, '草稿\n核对')
  assert.deepEqual(restored.cards.map(c => c.id), ['td-old', 'td-62'])
  assert.equal(restored.attachments.length, 2)
  assert.deepEqual(draftAfterWithdraw(restored, { meta: { referencedCards: [card] } }), restored)
  assert.equal(draftAfterWithdraw(emptyComposerDraft(), { text }).text, text)
})

test('只合并相邻的自动唤醒，人工指令在界面中的顺序和位置与实际队列一致', () => {
  const wake = id => ({ id, meta: { automatedWake: true } })
  const list = [wake('a'), wake('b'), { id: 'manual', text: '先确认需求' }, wake('c')]
  const rows = orderedTopicQueue(list)
  assert.deepEqual(rows.map(r => [r.item.id, r.index, r.wakes?.wakeCount]), [
    ['a', 0, 2], ['manual', 2, undefined], ['c', 3, 1],
  ])
})

const binary = findChromium()
renderTest('浏览器连按回车只提交一次，迟到的响应不清空其他话题草稿，断线重连补齐状态，手机切换保留输入', {
  skip: binary ? false : 'Chromium unavailable', timeout: 90_000,
}, async signal => {
  const root = makeTempRoot('ic-chief-ui-')
  const core = createCoreEngine({ dataDir: root, workspaceDir: root, log: {} })
  const { db } = core
  const hold = Promise.withResolvers()
  const holdWithdrawal = Promise.withResolvers()
  let sends = 0
  // Hold just the response. The real kernel accepts the request into a paused queue without an engine.
  const web = createStandaloneServer({ core: {
    ...core,
    async dispatchRpc(name, ...args) {
      const res = await core.dispatchRpc(name, ...args)
      if (name === 'send-topic-message') {
        ++sends
        await hold.promise
      }
      if (name === 'cancel-topic-queue-item') await holdWithdrawal.promise
      return res
    },
  } })
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.startupRecovery
    db.updateSettings({ onboardingCompleted: true })
    db.createTopic({ id: 'other', title: '乙话题' })
    db.createTopic({ id: 'first', title: '甲话题' })
    db.setTopicPinned('first', true)
    for (let i = 0; i < 16; ++i) db.appendTopicMessage('first', { role: 'assistant', content: '历史消息 ' + i })
    db.updateTopic('first', { queuePaused: true })
    const { port } = await web.listen(0)
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'browser') })
    page = await openPage(debugPort)
    const viewport = (width, height) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    const wait = expr => waitFor(() => page.evaluate(expr), expr)
    await page.send('Page.enable')
    await viewport(1440, 900)
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.EventSource = class extends EventSource {
        constructor(url, options) { super(url, options); if (url === '/api/messages') window.stream = this }
      }
      window.byId = id => document.querySelector('[data-testid="' + id + '"]')
      window.input = () => byId('chat-composer-input')
      window.typeDraft = value => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input(), value)
        input().dispatchEvent(new Event('input', { bubbles: true }))
      }
    ` })
    await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
    await wait("!!document.querySelector('[data-ic-ready=true]')")
    await wait("input() && byId('chat-header').textContent.includes('甲话题') && stream.readyState === 1")
    await page.evaluate("typeDraft('先检查队列')")
    await page.evaluate(`for (let i = 0; i < 2; i++) input().dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true
    }))`)
    await waitFor(() => sends > 0, 'send request')
    await page.evaluate("byId('topic-row-other').click()")
    await wait("byId('chat-header').textContent.includes('乙话题')")
    await page.evaluate("typeDraft('乙的下一步')")
    hold.resolve()
    await wait("window.__icRpcLog.some(r => r.name === 'send-topic-message' && r.ok)")
    await wait("document.querySelector('.ic-toasts') !== null")
    assert.equal(sends, 1)
    assert.deepEqual(db.listTopicQueue('first').map(q => q.text), ['先检查队列'])
    assert.equal(await page.evaluate('input().value'), '乙的下一步')
    await page.evaluate("byId('topic-row-first').click()")
    await wait("byId('chat-header').textContent.includes('甲话题') && input().value === ''")
    // Resizing the queue changes the viewport even with no new stream delta.
    const toggle = () => page.evaluate(`new Promise(resolve => {
      byId('toggle-queue').click()
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))
    })`)
    await wait("byId('toggle-queue')?.getAttribute('aria-expanded') === 'true'")
    await toggle()
    await viewport(1440, 720)
    await toggle()
    const gap = await page.evaluate(`(() => {
      const el = byId('chat-messages')
      return el.scrollHeight - el.scrollTop - el.clientHeight
    })()`)
    assert.ok(gap <= 1, '底部内容被队列遮挡 ' + gap + 'px')
    await page.evaluate("byId('chat-messages').scrollTop = 0")
    await wait("!!byId('jump-to-bottom')")
    await toggle()
    assert.equal(await page.evaluate("byId('chat-messages').scrollTop"), 0, '阅读历史时不能被强制滚到底部')
    await toggle()
    await page.evaluate(`document.querySelector('[aria-label="撤回排队消息"]').click()`)
    await page.evaluate("byId('topic-row-other').click()")
    await wait("input().value === '乙的下一步'")
    holdWithdrawal.resolve()
    await wait("window.__icRpcLog.some(r => r.name === 'cancel-topic-queue-item' && r.ok)")
    assert.equal(await page.evaluate('input().value'), '乙的下一步')
    await page.evaluate("byId('topic-row-first').click()")
    await wait("input().value === '先检查队列'")
    await page.evaluate("byId('topic-row-other').click()")
    await wait("input().value === '乙的下一步'")
    await page.evaluate("stream.close(); stream.dispatchEvent(new Event('error'))")
    db.updateTopic('other', { title: '离线期间更新' })
    await wait("stream.readyState === 1 && byId('chat-header').textContent.includes('离线期间更新')")
    await viewport(390, 844)
    await wait("byId('chat-back')?.offsetHeight > 0 && input().offsetHeight > 0")
    await page.evaluate("byId('chat-back').click()")
    await wait("byId('phone-board')?.offsetHeight > 0")
    await page.evaluate("byId('phone-board').click()")
    await wait("byId('board-tab')?.offsetHeight > 0 && !input().offsetHeight")
    await page.evaluate("byId('phone-topics').click()")
    await wait("byId('mobile-topic-other')?.offsetHeight > 0")
    await page.evaluate("byId('mobile-topic-other').click()")
    await wait("input().offsetHeight > 0")
    assert.equal(await page.evaluate('input().value'), '乙的下一步')
    assert.equal(await page.evaluate('document.body.scrollWidth'), 390)
  } finally {
    hold.resolve()
    holdWithdrawal.resolve()
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web.close()
    core.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
