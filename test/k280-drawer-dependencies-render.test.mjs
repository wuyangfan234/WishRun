// @tier render @area todos
// IC_K280_CAPTURE=before|after with the matching revision built. Normal tests never read screenshots.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const capture = process.env.IC_K280_CAPTURE || ''
assert.ok(['', 'before', 'after'].includes(capture))
const binary = findChromium()

renderTest('#280 详情抽屉 · 分叉与等待、中英亮暗、窄屏、双向跳转、无依赖隐藏', {
  skip: !binary && !capture && '未找到 Chromium 或 Chrome',
}, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k280-drawer-')
  const [debugPort] = await freePorts(1)
  let web, browser
  const runtime = createSessionRuntime({ dataDir: root, log: {}, adapter: { onUpdate: () => () => {} } })
  defer(() => runtime.close())
  const core = createOrchestrator({
    dataDir: root, workspaceDir: root, runtime, log: {}, startupRecovery: false, drainOnStartup: false,
    emitEvent(type, data) { web?.broadcast({ type, data }) },
  })
  defer(() => core.dispose())
  await core.startupRecovery
  const { db } = core
  db.updateSettings({ onboardingCompleted: true })
  const project = db.createProject({ name: 'Atlas', autoDispatch: false })
  const topic = db.createTopic({ projectId: project.id, title: 'Night Sky', autopilot: false })
  const add = (id, phase, dependsOn, kind = 'code') =>
    db.createTodo({ id, title: id, projectId: project.id, topicId: topic.id, phase, dependsOn, kind })
  add('catalog', 'building')
  add('map', 'queued', ['catalog'])
  add('labels', 'todo', ['map'], 'content')
  add('colors', 'todo', ['map'], 'content')
  add('publish', 'todo', ['labels', 'colors'])
  add('solo', 'todo')
  db.createTodo({ projectId: project.id, topicId: topic.id, id: 'archive', title: 'Archive', archived: true, phase: 'done' })
  add('restore', 'todo', ['archive'])

  web = createStandaloneServer({ core, runtime })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  defer(unwatch)
  browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
  defer(() => stop(browser.proc))
  const page = await openPage(debugPort)
  defer(() => page.close())
  const { send, evaluate } = page
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('infinite-code:workbench-layout', 'board')
    localStorage.setItem('infinite-code:locale', new URLSearchParams(location.search).get('lang'))
    localStorage.setItem('infinite-code:palette', 'moon')
    window.q = selector => document.querySelector(selector)
    window.errors = []
    addEventListener('error', e => errors.push(e.message))
    addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
  ` })
  const wait = expr => waitFor(() => evaluate(`Boolean(${expr})`), 12000, expr)
  const drawer = async number => {
    await wait(`q('.ic-drawer-head-main .ic-badge')?.textContent === '#${number}' && q('[data-drawer-tab="overview"]')`)
    await waitCssSettled(evaluate, '.ic-drawer')
    assert.deepEqual(await evaluate('errors'), [])
  }
  const shot = async (name, folder = 'k280-ui', height = 900) => {
    if (!capture) return
    const dir = evidenceOut(folder)
    mkdirSync(dir, { recursive: true })
    await evaluate('document.fonts.ready.then(() => true)')
    await settleFrames(evaluate, 2)
    const bounds = await evaluate(`q('.ic-drawer').getBoundingClientRect().toJSON()`)
    const clip = { x: bounds.x, y: bounds.y, width: bounds.width, height: Math.min(bounds.height, height), scale: 1.5 }
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip })
    writeFileSync(join(dir, name + '.png'), Buffer.from(data, 'base64'))
  }
  const jump = async (id, number) => {
    const point = await evaluate(`(() => {
      const button = q('button[data-dependency-id="${id}"]')
      const r = button.getBoundingClientRect()
      const x = r.left + r.width / 2, y = r.top + r.height / 2
      return button.contains(document.elementFromPoint(x, y)) && { x, y }
    })()`)
    assert.ok(point, 'chip is reachable: ' + id)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 })
    }
    await drawer(number)
  }
  const strip = '.ic-drawer-dependencies'
  const targets = () => evaluate(`[...document.querySelectorAll('${strip} button')].map(b => b.textContent)`)
  const text = () => evaluate(`q('${strip}')?.innerText || ''`)
  for (const [lang, theme, width = 1440] of [['zh', 'light'], ['en', 'dark'], ['zh', 'dark', 390], ['en', 'light', 390]]) {
    const zh = lang === 'zh'
    const desktop = width > 390
    const titles = zh
      ? ['整理恒星目录', '绘制夜空星图', '标注星座名称', '适配夜间配色', '发布离线星图', '更新观测日历']
      : ['Import the star catalog', 'Draw the night sky', 'Label constellations', 'Adjust night colors', 'Publish the offline map', 'Update the calendar']
    for (const [i, id] of ['catalog', 'map', 'labels', 'colors', 'publish', 'solo'].entries()) {
      db.updateTodo(id, { title: titles[i] })
    }
    db.updateTodo('map', {
      spec: zh ? '按星等绘制星点，随视野缩放调整显示密度。' : 'Scale stars by magnitude and adjust their density as the viewer zooms in.',
      acceptance: zh ? ['亮星在各缩放级别均可见', '缩放时保持星图中心不动'] : ['Bright stars stay visible at every zoom level', 'Keep the center fixed while zooming'],
    })
    await send('Emulation.setDeviceMetricsOverride', { width, height: desktop ? 900 : 844, deviceScaleFactor: 1, mobile: !desktop })
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=${theme}&lang=${lang}&welcome=0` })
    await wait(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${lang}') && innerWidth === ${width} && q('[data-flip-id="map"]')`)
    await evaluate(`q('[data-testid="phone-board"]')?.click()`)
    await waitCssSettled(evaluate, '[data-flip-id="map"]')
    await evaluate(`q('[data-flip-id="map"]').click()`)
    await drawer(2)
    assert.equal(await evaluate("q('.ic-drawer .ic-modal-title').textContent"), titles[1])
    await shot(`${capture}-drawer-${lang}-${theme}-${width}`)
    if (desktop && zh) await shot(`${capture}-overview`, 'k280-visual', 330)
    if (capture === 'before') {
      assert.equal(await text(), '')
      continue
    }
    assert.deepEqual(await targets(), ['#1', '#3', '#4'])
    assert.equal(await evaluate(`q('${strip} [aria-current="step"]').textContent`), zh ? '本卡 #2' : 'This card #2')
    assert.match(await text(), zh ? /前置.*本卡 #2.*后续/s : /Before.*This card #2.*Next/s)
    assert.match(await text(), zh ? /第 2\/4 步/ : /Step 2 of 4/)
    assert.match(await text(), zh ? /等待 #1 完成后启动/ : /Waiting for #1 to finish/)
    assert.ok(await evaluate(`[q('.ic-drawer-tab-body'), q('${strip}'), ...q('${strip}').querySelectorAll('*')].every(el => el.scrollWidth <= el.clientWidth + 1)`))
    assert.equal(await evaluate(`q('[data-dependency-id="catalog"]').title`), titles[0])
    if (desktop && zh) {
      await jump('catalog', 1)
      assert.deepEqual(await targets(), ['#2'])
      assert.match(await text(), /第 1\/4 步/)
      assert.doesNotMatch(await text(), /等待/)
      await shot('jump-upstream')
      await jump('map', 2)
      await shot('before-next', 'k280-visual', 450)
      await jump('labels', 3)
      assert.deepEqual(await targets(), ['#2', '#5'])
      assert.match(await text(), /第 3\/4 步/)
      await shot('after-next', 'k280-visual', 450)
      await jump('publish', 5)
      assert.deepEqual(await targets(), ['#3', '#4'])
      assert.match(await text(), /第 4\/4 步/)
      assert.match(await text(), /等待 #3和#4 完成后启动/)
      await shot('jump-join')
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' })
      await wait("!q('.ic-drawer')")
      await evaluate(`q('[data-flip-id="solo"]').click()`)
      await drawer(6)
      assert.equal(await evaluate(`q('${strip}') === null`), true)
      await shot('independent')
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' })
      await wait("!q('.ic-drawer')")
      await evaluate(`q('[data-flip-id="restore"]').click()`)
      await drawer(8)
      await wait(`q('[data-dependency-id="archive"]')?.textContent === '#7'`)
      assert.doesNotMatch(await text(), /等待/)
      await jump('archive', 7)
      assert.deepEqual(await targets(), ['#8'])
    } else {
      await jump('colors', 4)
      assert.deepEqual(await targets(), ['#2', '#5'])
      if (!desktop && !zh) {
        await jump('publish', 5)
        assert.match(await text(), /Waiting for #3 and #4 to finish/)
        await wait(`q('[data-sse-status="connected"]')`)
        await core.completeTodo({ todoId: 'labels', caller: 'chief' })
        await wait(`q('${strip}')?.innerText.includes('Waiting for #4 to finish')`)
        await core.completeTodo({ todoId: 'colors', caller: 'chief' })
        await wait(`q('${strip}') && !q('.ic-drawer-dependency-wait')`)
        assert.deepEqual(await targets(), ['#3', '#4'])
      }
    }
    assert.deepEqual(await evaluate('errors'), [])
  }
})
