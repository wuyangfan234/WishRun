// @tier render @area board cards
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { boardSummary } from '../frontend/src/components/BoardSummary/summary.js'
import { DONE_WINDOW_MS } from '../frontend/src/lib/board-view.js'
import { PALETTES } from '../frontend/src/lib/theme.js'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

test('#43 概要沿用泳道、许愿台待拍板卡和运行 ID，区分入道时间、更新与关闭', () => {
  const now = Date.now()
  const todos = [
    { id: 'a', phase: 'todo', kind: 'deploy', gateOwner: 'human', hasQuestion: true },
    { id: 'b', phase: 'queued' },
    { id: 'c', phase: 'confirm', hasPlan: true },
    { id: 'd', phase: 'building' },
    { id: 'e', phase: 'reviewing' },
    { id: 'f', phase: 'merging' },
    { id: 'g', phase: 'review' },
    { id: 'h', phase: 'failed', failedCount: 4 },
    { id: 'i', phase: 'done', laneEnteredAt: now - DONE_WINDOW_MS },
    { id: 'j', phase: 'done', laneEnteredAt: now - DONE_WINDOW_MS - 1, updatedAt: now },
    { id: 'k', phase: 'closed', laneEnteredAt: now },
  ]
  const state = { activeBuilds: ['d', 'outside'], activeReviews: ['e'], topics: [{ waiting: { question: '?' } }] }
  const progress = { total: 13, done: 5, percent: 38 }
  // #350 「等你处理」与顶栏角标数同一批卡：不看任务阶段，说明卡和已暂搁的不算。
  const cards = [
    { id: 'c1', kind: 'decision', status: 'open', projectId: 'p', topicId: 't' },
    { id: 'c2', kind: 'plan', status: 'open', projectId: 'p', todoId: 'c' },
    { id: 'c3', kind: 'delivery', status: 'open', projectId: 'other', todoId: 'd' },
    { id: 'c4', kind: 'delivery', status: 'put_aside', projectId: 'p', todoId: 'g' },
    { id: 'c5', kind: 'note', status: 'open', projectId: 'p' },
  ]
  const s = boardSummary({ todos, state, progress, cards, projectId: 'p' }, now)
  assert.deepEqual(s.lanes.map(l => [l.col.id, l.count, l.percent]), [
    ['todo', 3, 23], ['active', 3, 23], ['review', 2, 15], ['done', 5, 38],
  ])
  assert.deepEqual([s.recent, s.waiting, s.running, s.errors], [1, 2, 2, 1])
  const filtered = boardSummary({ todos: todos.slice(3, 6), state, progress, filtered: true }, now)
  assert.equal(boardSummary({ todos, state, progress, cards }, now).waiting, 3, '全部项目：与顶栏角标相同')
  assert.equal(boardSummary({ todos: todos.slice(3, 6), state, progress, cards, filtered: true, projectId: 'p' }, now).waiting, 1, '筛选后只数看得见的任务')
  assert.deepEqual([filtered.total, filtered.running, filtered.percent, filtered.lanes[1].percent], [3, 2, 0, 100])
})

test('#43 空看板与缺省数据全部显示零', () => {
  const s = boardSummary({})
  assert.deepEqual(s.lanes.map(l => [l.count, l.percent]), Array(4).fill([0, 0]))
  assert.deepEqual([s.total, s.percent, s.recent, s.waiting, s.running, s.errors], [0, 0, 0, 0, 0, 0])
})

const binary = findChromium()
const repo = fileURLToPath(new URL('../', import.meta.url))
const evidence = process.env.IC_BOARD_SUMMARY_EVIDENCE === '1' && evidenceOut('board-summary')

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'other', name: '兼容性检查', autoDispatch: false })
    for (let i = 1; i <= 201; i++) db.createTodo({ projectId: 'other', title: '验证用例 ' + i, phase: 'done' })
    db.createTodo({ projectId: 'other', title: '重试检查', phase: 'failed' })
    db.createProject({ id: 'release', name: '工作台', autoDispatch: false })
    db.createTopic({ projectId: 'release', title: '版本验收', autopilot: false })
    for (const title of ['整理需求', '完成交互设计', '接入多语言', '验证手机布局', '核对发布清单']) {
      db.createTodo({ projectId: 'release', title, phase: 'done' })
    }
  } finally {
    db.close()
  }
}

renderTest('#43 真渲染：悬浮与焦点、触屏开关、实时计数、跨页和胶囊尺寸', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 90000,
}, async (signal, t) => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-summary-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    seed(join(root, 'data'))
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({
      binary, userDataDir: join(root, 'chrome'),
      // Same explicit mouse capabilities as #42, including on headless Linux.
      extraArgs: ['--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2'],
    })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    const report = { browser: (await send('Browser.getVersion')).product, checks: [] }
    const wait = expr => waitFor(() => evaluate(expr), expr)
    const size = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile: width <= 860, deviceScaleFactor: 1,
    })
    const mouse = (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    const key = async (key, modifiers = 0) => {
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'Tab' ? 9 : 27, modifiers })
      }
    }
    const point = id => evaluate(`(() => {
      const r = byId('${id}').getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    const tap = async id => {
      // Crossing 860px slides the sidebar over the tab. A nonzero size alone
      // doesn't mean a touch at the centre will reach it after the next paint.
      const target = await waitFor(() => evaluate(`(async () => {
        const button = byId('${id}')
        const before = button.getBoundingClientRect()
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        const rect = button.getBoundingClientRect()
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
        return rect.x === before.x && rect.y === before.y && rect.width === before.width &&
          rect.height === before.height && button.contains(document.elementFromPoint(x, y)) && { x, y }
      })()`), `stable, unobstructed ${id}`)
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [target] })
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    const opened = () => wait("panel()?.id && tab().ariaExpanded === 'true' && tab().getAttribute('aria-describedby') === panel().id")
    const closed = () => wait("!panel() && tab().ariaExpanded === 'false' && !tab().hasAttribute('aria-describedby')")
    const hover = async () => {
      const p = await point('board-tab')
      await mouse(p.x, p.y)
      await opened()
    }
    const leave = async () => { await mouse(1, 1); await closed() }
    const capture = async (name, screenshot = true) => {
      const row = await evaluate(`(async () => {
        await document.fonts.ready
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        const btn = tab(), pop = panel(), css = getComputedStyle(btn)
        const rect = btn.getBoundingClientRect()
        const last = [...btn.children].filter(el => el.getBoundingClientRect().width > 0 &&
          getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).opacity !== '0').at(-1)
        const end = last.getBoundingClientRect().right
        const paddingRight = parseFloat(css.paddingRight), borderRight = parseFloat(css.borderRightWidth)
        const innerRight = rect.right - borderRight, contentRight = innerRight - paddingRight
        const count = byId('board-progress')
        const p = pop?.getBoundingClientRect(), send = byId('btn-send-chat')?.getBoundingClientRect()
        const bar = pop?.querySelector('[role=progressbar]')
        return {
          viewport: [innerWidth, innerHeight], theme: document.documentElement.dataset.theme, lang: document.documentElement.lang,
          hoverFine: matchMedia('(hover: hover) and (pointer: fine)').matches,
          touchCoarse: matchMedia('(hover: none) and (pointer: coarse)').matches,
          countWidth: count?.getBoundingClientRect().width ?? 0, countOpacity: count && getComputedStyle(count).opacity,
          tabWidth: rect.width, tabRight: rect.right, lastVisibleRight: end, rightInset: paddingRight + borderRight,
          paddingRight, borderRight, innerRight, contentRight, gapToInnerRight: innerRight - end, excess: contentRight - end,
          inline: last.matches('.ic-progress-ring') ? null : last.textContent, overflow: document.documentElement.scrollWidth - innerWidth,
          layout: [btn.nextElementSibling, btn.closest('.ic-subtabs'), byId('kanban-grid'), byId('btn-send-chat')].map(el => {
            const { x, y, width, height } = el.getBoundingClientRect()
            return [x, y, width, height]
          }),
          panel: p && { x: p.x, y: p.y, width: p.width, height: p.height,
            fits: p.left >= 0 && p.right <= innerWidth && p.top >= 0 && p.bottom <= innerHeight &&
              pop.scrollWidth <= pop.clientWidth && pop.scrollHeight <= pop.clientHeight,
            exposed: [p.left + 12, p.right - 12].every(x => [p.top + 12, p.bottom - 12].every(y => pop.contains(document.elementFromPoint(x,y)))),
            coversSend: !!send?.width && p.left < send.right && p.right > send.left && p.top < send.bottom && p.bottom > send.top,
            title: pop.getAttribute('aria-label'), total: pop.querySelector('.ic-summary-heading span').textContent,
            progress: bar.ariaValueNow, fill: Math.round(100 * bar.firstElementChild.getBoundingClientRect().width / bar.getBoundingClientRect().width),
            lanes: [...pop.querySelectorAll('[data-summary-lane]')].map(el => [...el.children].slice(1).map(c => c.textContent)),
            stats: [...pop.querySelectorAll('dd')].map(el => Number(el.textContent)) }
        }
      })()`)
      assert.equal(row.overflow, 0, name)
      assert.ok(Math.abs(row.excess) < 0.1, JSON.stringify(row))
      if (row.viewport[0] > 860) {
        assert.equal(row.hoverFine, true, name)
        assert.equal(row.countWidth, 0, name)
        assert.equal(row.inline, null, name)
      } else {
        assert.equal(row.touchCoarse, true, name)
        assert.equal(row.countOpacity, '1', name)
        assert.ok(row.countWidth > 0, name)
      }
      if (row.panel) {
        assert.ok(row.panel.fits && row.panel.exposed && !row.panel.coversSend, JSON.stringify(row))
        assert.equal(row.panel.fill, Number(row.panel.progress))
        assert.equal(row.panel.title, row.lang === 'en' ? 'Board summary' : '看板概要')
      }
      if (evidence && screenshot) {
        mkdirSync(evidence, { recursive: true })
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(evidence, name + '.png'), Buffer.from(data, 'base64'))
      }
      const check = { name, ...row }
      report.checks.push(check)
      return check
    }
    await size(1440, 900)
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('infinite-code:board-scope', 'project')
      window.byId = id => document.querySelector('[data-testid="' + id + '"]')
      window.tab = () => byId('board-tab')
      window.panel = () => byId('board-summary')
    ` })
    await send('Page.navigate', { url: kernel.base + '/?theme=light' })
    await wait("byId('lane-count-done')?.textContent === '5'")
    await mouse(1, 1)
    await evaluate('new Promise(requestAnimationFrame)')
    assert.ok(await evaluate("matchMedia('(hover: hover) and (pointer: fine)').matches"))
    await closed()
    const before = await capture('desktop-before')
    await hover()
    const first = await capture('light-zh')
    assert.equal(before.tabWidth, first.tabWidth)
    assert.deepEqual(before.layout, first.layout)
    assert.equal(await evaluate("byId('board-summary-progress').textContent"), '5/5')
    assert.equal(first.panel.progress, '100')
    assert.equal(first.panel.total, '共 5 项')
    assert.deepEqual(first.panel.lanes[3], ['已完成近 7 天 5 项', '5', '100%'])
    const created = await rpc(kernel.base, 'create-todo', { projectId: 'release', title: '确认发布窗口', kind: 'deploy' })
    assert.ok(created.result.todo.id)
    await wait("panel()?.textContent.includes('共 6 项')")
    const next = await capture('after-create')
    assert.equal(next.tabWidth, before.tabWidth)
    assert.deepEqual(next.panel.lanes.map(l => l.slice(1)), [['1', '17%'], ['0', '0%'], ['0', '0%'], ['5', '83%']])
    assert.deepEqual(next.panel.stats, [1, 0, 0])
    await leave()
    await evaluate('tab().nextElementSibling.focus()')
    await key('Tab', 8)
    await opened()
    assert.ok(await evaluate("tab().matches(':focus-visible')"))
    await key('Escape')
    await closed()
    assert.ok(await evaluate('document.activeElement === tab()'))
    await key('Tab')
    await key('Tab', 8)
    await opened()
    await key('Tab')
    await closed()
    await hover()
    await key('Escape')
    await closed()
    await leave()

    for (const [theme, lang] of [['light', 'en'], ['dark', 'en'], ['dark', 'zh']]) {
      await evaluate(`localStorage.setItem('infinite-code:locale', '${lang}')`)
      await send('Page.navigate', { url: kernel.base + '/?theme=' + theme })
      await wait(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${lang}') &&
        byId('lane-count-done')?.textContent === '5' && byId('lane-count-todo')?.textContent === '1'`)
      await hover()
      assert.equal(await evaluate("byId('board-summary-progress').textContent"), '5/6')
      const row = await capture(theme + '-' + lang)
      assert.equal(row.panel.total, lang === 'en' ? '6 total' : '共 6 项')
      if (lang === 'en') {
        const palettes = await evaluate(`(() => {
          const root = document.documentElement, original = root.dataset.palette, colors = {}
          for (const id of ${JSON.stringify(PALETTES.map(p => p.id))}) {
            root.dataset.palette = id
            colors[id] = [...panel().querySelectorAll('.ic-summary-dot, [role=progressbar] > div')]
              .map(el => getComputedStyle(el).backgroundColor)
          }
          root.dataset.palette = original
          return colors
        })()`)
        for (const [bar, ...dots] of Object.values(palettes)) {
          assert.equal(new Set(dots).size, 4)
          assert.equal(bar, dots[3])
        }
        row.palettes = palettes
      }
      await leave()
    }
    await evaluate("byId('board-scope-all').click()")
    await wait("byId('lane-count-done')?.textContent === '200'")
    await hover()
    await wait("panel()?.textContent.includes('近 7 天 206 项')")
    const all = await capture('all-projects', false)
    assert.equal(all.tabWidth, before.tabWidth)
    assert.deepEqual(all.panel.stats, [1, 0, 1])
    assert.equal(all.panel.total, '共 208 项')
    await leave()
    await evaluate("byId('board-scope-project').click()")
    await wait("byId('lane-count-done')?.textContent === '5'")
    await evaluate("byId('btn-board-filter').click()")
    await wait("document.activeElement === byId('input-board-search')")
    await send('Input.insertText', { text: 'no-match-43' })
    await key('Escape')
    await hover()
    const empty = await capture('filtered-empty', false)
    assert.equal(empty.panel.total, '共 0 项')
    assert.equal(empty.panel.progress, '0')
    assert.deepEqual(empty.panel.lanes.map(l => l.slice(1)), Array(4).fill(['0', '0%']))
    await leave()

    await send('Page.reload')
    await wait("byId('lane-count-done')?.textContent === '5' && !byId('board-filter-count')")
    await size(861, 390)
    await wait("innerWidth === 861 && !byId('mobile-tab-board')")
    await hover()
    await capture('narrow-desktop', false)
    await leave()
    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await wait("matchMedia('(hover: none) and (pointer: coarse)').matches")
    for (const [w, h] of [[860, 390], [390, 844]]) {
      await size(w, h)
      await wait(`innerWidth === ${w} && byId('mobile-tab-board')?.offsetHeight`)
      if (!await evaluate("byId('mobile-tab-board').ariaCurrent === 'page'")) await tap('mobile-tab-board')
      await wait("byId('mobile-tab-board').ariaCurrent === 'page' && tab()?.offsetHeight && byId('board-progress')?.textContent === '5/6' && byId('board-progress').offsetWidth > 0")
      assert.equal(await evaluate("getComputedStyle(byId('board-progress')).opacity"), '1')
      await closed()
      await tap('board-tab')
      await opened()
      const row = await capture('touch-' + w, w === 390)
      assert.equal(row.inline, '5/6')
      await tap('board-tab')
      await closed()
      await tap('board-tab')
      await opened()
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: w - 6, y: h - 70 }] })
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await closed()
    }
    if (evidence) writeFileSync(join(evidence, 'measurements.json'), JSON.stringify(report, null, 2) + '\n')
  } catch (err) {
    if (page) t.diagnostic(await page.evaluate("document.body.innerText.slice(0, 600)").catch(() => ''))
    throw err
  } finally {
    unwatch()
    page?.close()
    await Promise.all([stop(browser?.proc), stop(kernel?.proc)])
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})
