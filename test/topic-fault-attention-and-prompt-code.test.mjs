// @tier render @area topics board
// #272. For paired captures, use IC_K272_CAPTURE=before|after with the corresponding web/dist build.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { buildChiefInstructions, computeChiefInstructionsKey } from '../src/core/prompts.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import * as locator from '../frontend/src/lib/topic-locator.js'
import { topicAttentionCounts } from '../frontend/src/lib/topic-unread.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

test('#272 总管当前话题沿用永久编号格式，缺号保持原文，编号不改变规则签名', () => {
  const topic = { id: 'topic-a', title: '星图', autopilot: false }
  const line = patch => buildChiefInstructions({ topic: { ...topic, ...patch } }).split('\n').find(s => s.startsWith('## 当前话题'))
  assert.equal(line({ number: 7 }), '## 当前话题: T-07 星图 (topic-a) [AUTO 自动唤醒=关]')
  assert.equal(line({ number: 123, autopilot: true }), '## 当前话题: T-123 星图 (topic-a) [AUTO 自动唤醒=开]')
  for (const number of [undefined, null, 0, -1, 1.5, '', 'abc', NaN]) {
    assert.equal(line({ number }), '## 当前话题: 星图 (topic-a) [AUTO 自动唤醒=关]')
  }
  assert.equal(computeChiefInstructionsKey({ topic }), computeChiefInstructionsKey({ topic: { ...topic, number: 7 } }))
})

test('#272 待看合并未读、待决、故障，兼容旧消息，跳过运行和归档故障', () => {
  const lastError = { error: 'HTTP 500', errorCode: 'provider_http_500' }
  const topics = [
    { id: 'plain' }, { id: 'fault', lastError }, { id: 'pending' },
    { id: 'both', lastError }, { id: 'unread', lastError },
    { id: 'running', lastError, running: true }, { id: 'archived', lastError, archived: true },
    { id: 'legacy', messages: [{ role: 'system', meta: { kind: 'run_failed', error: 'failed' } }] },
  ]
  const unreadOf = tp => tp.id === 'unread'
  const waitingOf = tp => ['pending', 'both'].includes(tp.id)
  const base = Object.freeze(topicAttentionCounts(topics, unreadOf, waitingOf))
  const counts = locator.foldTopicErrorsIntoAttention(base, topics, { attended: tp => unreadOf(tp) || waitingOf(tp) })
  assert.deepEqual(counts, { unread: 1, waiting: 2, error: 4, attention: 5 })
  assert.deepEqual(locator.foldTopicErrorsIntoAttention(base, []), { ...base, error: 0 })
})

test('#272 中英文待看提示均保留故障、未读和待决的独立计数', () => {
  for (const dict of [zh, en]) {
    const params = key => dict[key].match(/\{\w+\}/g).sort()
    assert.deepEqual(params('topicUnread.filterTitleOffWithErrors'), ['{attention}', '{error}', '{unread}', '{waiting}'])
    assert.deepEqual(params('topicUnread.filterTitleOnWithErrors'), ['{error}', '{unread}', '{waiting}'])
  }
})

const capture = process.env.IC_K272_CAPTURE || ''
assert.ok(['', 'before', 'after'].includes(capture))
const binary = findChromium()

renderTest('#272 待看真渲染 · 故障与待决去重、运行优先、清除故障后实时退出筛选', {
  skip: !binary && !capture && '未找到 Chromium 或 Chrome',
}, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k272-sidebar-')
  const runtime = createSessionRuntime({ dataDir: root, log: {}, adapter: { onUpdate: () => () => {} } })
  defer(() => runtime.close())
  const core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, startupRecovery: false, drainOnStartup: false })
  defer(() => core.dispose())
  const { db } = core
  db.updateSettings({ onboardingCompleted: true })
  const project = db.createProject({ name: 'Atlas', autoDispatch: false })
  const make = title => db.createTopic({ title, projectId: project.id, autopilot: false }).id
  const ids = {
    plain: make('Notes'), running: make('Index'), building: make('Build'),
    both: make('Export'), pending: make('Palette'), fault: make('Sync'),
  }
  db.createTodo({ title: 'Build', projectId: project.id, topicId: ids.building, phase: 'building', kind: 'code' })
  db.updateTopic(ids.running, { running: true })
  for (const id of [ids.both, ids.pending]) db.createCard({ kind: 'decision', projectId: project.id, topicId: id, title: 'Publish?', questions: [{ id: 'publish', prompt: 'Publish?', options: [{ id: 'y', label: 'Yes' }] }] })
  for (const id of [ids.fault, ids.both, ids.running, ids.building]) db.setTopicLastError(id, { error: 'HTTP 500', errorCode: 'provider_http_500' })
  const web = createStandaloneServer({ core, runtime })
  defer(() => web.close())
  let streams = 0
  web.server.on('request', req => { if (req.url.startsWith('/api/messages')) streams++ })
  const { port } = await web.listen(0)
  const [debugPort] = await freePorts(1)
  const browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
  defer(() => stop(browser.proc))
  defer(killOnAbort(signal, () => [browser.proc]))
  const page = await openPage(debugPort)
  defer(() => page.close())
  const { send, evaluate } = page
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const params = new URLSearchParams(location.search)
    localStorage.setItem('infinite-code:locale', params.get('lang'))
    localStorage.setItem('infinite-code:sidebar-rail', '0')
    localStorage.setItem('infinite-code:sidebar-width', params.get('sidebar'))
    window.q = s => document.querySelector(s)
    window.errors = []
    addEventListener('error', e => errors.push(e.message))
    addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
  ` })
  const chip = '[data-testid=topic-attention-filter]'
  const state = () => evaluate(`({
    count: q('[data-testid=topic-attention-count]')?.textContent, title: q('${chip}').title,
    pressed: q('${chip}').ariaPressed, disabled: q('${chip}').disabled,
    rows: [...document.querySelectorAll('.ic-topic-row')].map(row => row.dataset.testid.slice('topic-row-'.length))
  })`)
  const before = capture === 'before'
  const selected = before ? [ids.pending, ids.both] : [ids.pending, ids.both, ids.fault]
  const report = []
  const viewports = [
    [1440, 900, 252, 'zh', 'light'], [1280, 800, 196, 'en', 'light'],
    [390, 844, 252, 'en', 'dark'], [320, 700, 252, 'zh', 'dark'],
  ]
  if (capture) viewports.push(
    [1440, 900, 252, 'en', 'dark'], [1280, 800, 196, 'zh', 'dark'],
    [390, 844, 252, 'zh', 'light'], [320, 700, 252, 'en', 'light'],
  )
  let originalTitle
  for (const [width, height, sidebar, lang, theme] of viewports) {
    const mobile = width < 861
    const names = lang === 'zh'
      ? ['项目笔记', '构建索引', '生成地图', '导出失败', '确认配色', '同步失败']
      : ['Notes', 'Index', 'Build', 'Export failed', 'Palette', 'Sync failed']
    Object.values(ids).forEach((id, i) => {
      db.updateTopic(id, { title: names[i] })
      db.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(Date.now() - (names.length - i) * 1000, id)
    })
    const stream = streams
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=${theme}&lang=${lang}&sidebar=${sidebar}&welcome=0&topic=${ids.pending}` })
    await waitFor(() => streams > stream && evaluate(`document.documentElement.lang.startsWith('${lang}') &&
      document.documentElement.dataset.theme === '${theme}' && innerWidth === ${width} && document.querySelectorAll('.ic-topic-row').length === 6`), 'topic list and SSE')
    if (mobile) await evaluate("q('.ic-mobile-menu-btn').click(); true")
    await waitCssSettled(evaluate, '.ic-sidebar', { extraExpr: "q('.ic-sidebar').getBoundingClientRect().left === 0" })
    if (!mobile) assert.equal(await evaluate("q('.ic-sidebar').offsetWidth"), sidebar)
    for (const id of [ids.running, ids.building]) {
      assert.equal(await evaluate(`!!q('[data-testid=topic-running-${id}]') && !q('[data-testid=topic-error-${id}]')`), true)
    }
    const dictionary = lang === 'zh' ? zh : en
    const title = (mode, hasErrors = !before) => dictionary['topicUnread.filterTitle' + mode + (hasErrors ? 'WithErrors' : '')]
      .replace('{attention}', selected.length).replace('{unread}', 0).replace('{waiting}', 2).replace('{error}', 2)
    originalTitle = title('On', false)
    const off = await state()
    assert.deepEqual([off.pressed, off.disabled, off.count, off.title], ['false', false, String(selected.length), title('Off')])
    await evaluate(`q('${chip}').click(); true`)
    await waitFor(async () => (await state()).pressed === 'true', 'filter on')
    const on = await state()
    assert.deepEqual(on.rows.sort(), [...selected].sort())
    assert.equal(on.title, title('On'))
    assert.equal(await evaluate("document.querySelectorAll('.ic-topic-err-mark').length"), before ? 1 : 2)
    assert.deepEqual(await evaluate('errors'), [])
    if (capture) {
      const name = `${capture}-${width}-${lang}-${theme}`
      const featured = (width === 1440 && lang === 'zh') || (width === 390 && lang === 'en')
      const dir = evidenceOut(featured ? 'k272-visual' : 'k272-ui')
      mkdirSync(dir, { recursive: true })
      // Outline the actual control and newly included row only in the evidence shot. Do not alter layout or contents.
      await evaluate(`document.fonts.ready.then(() => {
        for (const el of document.querySelectorAll('${chip}, [data-testid=topic-row-${ids.fault}]')) {
          el.style.outline = '2px solid #e68a27'
          el.style.outlineOffset = '-1px'
        }
        return true
      })`)
      await settleFrames(evaluate, 2)
      const clip = await evaluate(`({ x: 0, y: Math.floor(q('.ic-topic-section-head').getBoundingClientRect().top) - 8,
        width: q('.ic-sidebar').offsetWidth, height: ${mobile ? 220 : 188}, scale: 2 })`)
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip })
      writeFileSync(join(dir, name + '.png'), Buffer.from(data, 'base64'))
      report.push({ name, width, height, sidebar: clip.width, count: on.count, off: off.title, on: on.title,
        visible: await evaluate("[...document.querySelectorAll('.ic-topic-row .ic-nav-item-label')].map(el => el.textContent)") })
    }
  }
  if (capture) writeFileSync(join(evidenceOut('k272-ui'), capture + '.json'), JSON.stringify(report, null, 2) + '\n')
  if (before) return
  for (const id of [ids.fault, ids.both]) {
    db.clearTopicLastError(id)
    web.broadcast({ type: 'core.topic.updated', data: { topicId: id } })
    await waitFor(() => evaluate(`!q('[data-testid=topic-error-${id}]')`), 'fault cleared')
    const cleared = await state()
    assert.equal(cleared.count, '2')
    assert.deepEqual(cleared.rows.sort(), [ids.pending, ids.both].sort())
  }
  assert.equal((await state()).title, originalTitle)
  assert.deepEqual(await evaluate('errors'), [])
})
