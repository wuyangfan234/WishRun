// @tier render @area board
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const binary = findChromium()
const evidence = process.env.IC_FLIGHT_EVIDENCE
const out = evidence ? evidenceOut(join('board-flight', evidence === 'before' ? 'before' : 'after')) : null

// Run inside Chromium. Sample the actual compositor animation independently of CDP screenshot latency.
function observeFlight() {
  const card = () => document.querySelector('[data-flip-id="flight"]')
  const ghost = () => document.querySelector('[data-ghost-of="flight"]')
  const box = el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return [x, y, width, height].map(n => Math.round(n * 10) / 10)
  }
  window.sample = () => {
    const el = card(), g = ghost()
    const a = (g || el)?.getAnimations()[0]
    const style = g && getComputedStyle(g)
    return {
      lane: el?.dataset.lane, card: el && box(el), visibility: el && getComputedStyle(el).visibility,
      ghost: g && box(g), position: style?.position, opacity: style?.opacity,
      visible: g?.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
      parent: g?.parentElement.tagName, z: style?.zIndex, pointer: style?.pointerEvents,
      time: a && Math.round(a.currentTime), duration: a?.effect.getTiming().duration,
    }
  }
  window.trace = [sample()]
  const observer = new MutationObserver(() => {
    if (card()?.dataset.lane !== 'active') return
    observer.disconnect()
    const start = performance.now()
    const tick = () => {
      const ms = Math.round(performance.now() - start)
      trace.push({ ms, ...sample() })
      if (ms < 540 || ghost()) requestAnimationFrame(tick)
      else window.complete = true
    }
    tick()
  })
  observer.observe(document.body, { childList: true, subtree: true })
}

renderTest('#49 待开始 → 执行中连续跨列飞行与收尾', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-flight-')
  const db = openCoreDb({ dataDir: join(root, 'data') })
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'board', name: '工作台', autoDispatch: false })
    db.createTopic({ id: 'spare', title: '历史记录', autopilot: false })
    db.createTopic({ title: '看板验收', projectId: 'board', autopilot: false })
    db.createTodo({ projectId: 'board', title: '整理验收清单' })
    db.createTodo({ projectId: 'board', id: 'flight', title: '验证卡片跨列移动' })
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    const wait = expr => waitFor(() => evaluate(expr), expr)
    let archived = false
    // Change only the temporary DB. The kernel's real archive RPC triggers SSE → get-state in the page.
    const move = async phase => {
      db.updateTodo('flight', { phase })
      archived = !archived
      await rpc(kernel.base, 'archive-topic', { topicId: 'spare', archived })
    }
    // Freeze a second pass at exact timestamps, also on slow CI runners.
    const pauseMove = async (phase, lane) => {
      await evaluate(`window.flight = null; new MutationObserver((_, o) => {
        const el = document.querySelector('[data-flip-id="flight"][data-lane="${lane}"]')
        if (!el) return
        o.disconnect()
        const g = document.querySelector('[data-ghost-of="flight"]')
        window.flight = (g || el).getAnimations()[0]
        flight?.pause()
      }).observe(document.body, { childList: true, subtree: true })`)
      await move(phase)
      await wait('window.flight?.playState === "paused"')
    }
    const byId = id => `document.querySelector('[data-testid="${id}"]')`
    const click = id => evaluate(`${byId(id)}.click()`)
    const settle = lane => wait(`sample().lane === "${lane}" && !sample().ghost && sample().visibility === "visible" && !sample().duration`)
    const size = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: width <= 860,
    })
    const motion = value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
    await motion('no-preference')
    await size(1680, 900)
    await send('Page.navigate', { url: kernel.base + '/?theme=light' })
    await wait(`document.querySelector('[data-flip-id="flight"]')?.dataset.lane === 'todo'`)
    await evaluate('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))')
    await evaluate(`(${observeFlight})()`)
    const capture = async name => {
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: 660, y: 125, width: 540, height: 350, scale: 1 } })
      writeFileSync(join(out, name + '.png'), Buffer.from(data, 'base64'))
    }
    if (evidence) {
      mkdirSync(out, { recursive: true })
      await capture('start')
    }
    await move('building')
    await wait('window.complete')
    const frames = await evaluate('trace')
    const flying = frames.filter(f => f.ghost)
    if (evidence) {
      console.table(frames.map(f => ({ ms: f.ms, x: f.ghost?.[0], y: f.ghost?.[1], position: f.position, card: f.visibility })))
      await capture('end')
    }
    await move('todo')
    await settle('todo')
    await pauseMove('building', 'active')
    const shots = {}
    for (const ms of [0, 100, 200, 320]) {
      shots[ms] = await evaluate(`flight.currentTime = ${ms}; sample()`)
      if (evidence) await capture('ms-' + ms)
    }
    await evaluate('flight.play()')
    await settle('active')
    if (evidence) {
      const browser = (await send('Browser.getVersion')).product
      writeFileSync(join(out, 'timeline.json'), JSON.stringify({ browser, frames, shots }, null, 2) + '\n')
    }

    assert.equal(flying[0]?.position, 'fixed')
    assert.ok(flying[0].duration >= 300)
    assert.deepEqual(flying[0].ghost, frames[0].card)
    const landed = frames.at(-1)
    assert.equal(landed.visibility, 'visible')
    assert.equal(landed.ghost, null)
    assert.equal(landed.lane, 'active')
    assert.ok(frames.find(f => f.lane === 'active' && !f.ghost).ms >= 300)
    for (const f of [...frames, ...Object.values(shots)]) {
      assert.equal(f.visibility, f.ghost ? 'hidden' : 'visible')
      if (!f.ghost) continue
      assert.ok(f.visible && f.opacity === '1' && f.parent === 'BODY' && f.pointer === 'none' && +f.z > 2)
      const [x, y, w, h] = f.ghost
      assert.ok(x >= 0 && y >= 0 && x + w <= 1680 && y + h <= 900)
    }
    const points = [...Object.values(shots).map(f => f.ghost), landed.card]
    for (let i = 1; i < points.length; i++) {
      assert.ok(points[i][0] > points[i - 1][0] && points[i][1] < points[i - 1][1], 'moves right and up')
    }
    assert.equal(await evaluate(`document.querySelectorAll('body > .ic-flip-ghost, body > svg').length`), 0)
    assert.equal(await evaluate(`document.querySelectorAll('[data-flip-id="flight"] .ic-card-orb svg').length`), 1)

    // A second move takes over the current visual position. Folding its destination releases the ghost.
    await pauseMove('review', 'review')
    const midway = await evaluate('flight.currentTime = 145; sample().ghost')
    await pauseMove('todo', 'todo')
    assert.deepEqual(await evaluate('sample().ghost'), midway)
    assert.equal(await evaluate("document.querySelectorAll('.ic-flip-ghost').length"), 1)
    await click('lane-fold-todo')
    await wait(`!!${byId('lane-rail-todo')} && !sample().ghost`)
    const rail = await evaluate(`${byId('lane-rail-todo')}.getBoundingClientRect().toJSON()`)
    await pauseMove('building', 'active')
    const start = await evaluate('sample()')
    assert.equal(start.ghost[2], start.card[2])
    assert.ok(Math.abs(start.ghost[0] + start.ghost[2] / 2 - rail.x - rail.width / 2) < 1)
    await evaluate('flight.finish()')
    await settle('active')
    await click('lane-rail-todo')

    // The ghost follows the scrolling lane. Confetti waits for landing and its canvas self-removes.
    for (let n = 0; n < 10; n++) db.createTodo({ projectId: 'board', title: '历史任务 ' + n, phase: 'closed' })
    await pauseMove('done', 'done')
    const beforeScroll = await evaluate('flight.currentTime = 200; sample().ghost')
    await evaluate(`${byId('lane-done')}.querySelector('.ic-kanban-col-body').scrollTop = 40`)
    await wait(`Math.abs(sample().ghost[1] - ${beforeScroll[1] - 40}) < 1`)
    assert.equal(await evaluate('window.__icConfetti.bursts'), 0)
    await evaluate('flight.finish()')
    await settle('done')
    await wait('window.__icConfetti.bursts === 1 && !document.querySelector(".ic-confetti-canvas")')
    const scrolled = await evaluate('sample().card')
    await pauseMove('review', 'review')
    assert.deepEqual(await evaluate('sample().ghost'), scrolled)
    await evaluate('flight.finish()')
    await settle('review')
    await motion('reduce')
    await pauseMove('building', 'active')
    assert.equal(await evaluate('sample().ghost'), null)
    assert.deepEqual(await evaluate('flight.effect.getKeyframes().map(k => [k.opacity, k.transform ?? null])'),
      [['0', null], ['1', null]])
    await evaluate('flight.finish()')
    await settle('active')
    await motion('no-preference')

    // Exercise the board's native card → chat drag with Chromium input.
    const center = id => evaluate(`(() => {
      const r = ${byId(id)}.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    const source = await center('todo-card-flight'), chat = await center('chat-composer-input')
    const mouse = (type, point) => send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
    await mouse('mouseMoved', source)
    await mouse('mousePressed', source)
    await mouse('mouseMoved', { x: source.x - 20, y: source.y })
    await mouse('mouseMoved', chat)
    await mouse('mouseMoved', { x: chat.x + 1, y: chat.y })
    await mouse('mouseReleased', chat)
    await wait(`!!${byId('composer-ref-card-flight')} && !document.documentElement.dataset.cardDragging`)

    // A narrow split auto-folds empty lanes. The body-level copy still needs the compact card CSS.
    await size(1280, 900)
    await wait(`!!${byId('lane-rail-review')}`)
    await pauseMove('todo', 'todo')
    const [cardStyle, ghostStyle] = await evaluate(`[...document.querySelectorAll('[data-flip-id="flight"], [data-ghost-of="flight"]')].map(el => {
      const { padding, gap } = getComputedStyle(el)
      return [padding, gap, getComputedStyle(el.querySelector('.ic-todo-card-title')).fontSize]
    })`)
    assert.deepEqual(ghostStyle, cardStyle)
    await evaluate('flight.finish()')
    await settle('todo')
    await size(390, 844)
    await wait(`!!${byId('phone-board')}`)
    await click('phone-board')
    await wait('sample().card[2] > 250')
    await pauseMove('building', 'active')
    const phone = await evaluate('sample()')
    assert.ok(phone.ghost[1] < phone.card[1] && phone.ghost[0] === phone.card[0])
    await evaluate('flight.finish()')
    await settle('active')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
