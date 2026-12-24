// @tier render @area board
// IC_K275_CAPTURE=before (with IC_K275_BASE_DIST) or after records the same interactions on either bundle.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { boardWidthForLanes, LANE_HYSTERESIS, SPLIT_BOARD_MIN } from '../frontend/src/lib/board-view.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const capture = process.env.IC_K275_CAPTURE || ''
const before = capture === 'before'
assert.ok(['', 'before', 'after'].includes(capture))
if (before) assert.ok(process.env.IC_K275_BASE_DIST)
const ids = ['todo', 'active', 'review', 'done']

// Matched board crops for the visual confirmation card. Outline only after saving the untouched viewport.
const highlights = {
  'topics-zh-light-1680': ['01-code', '.ic-todo-sched-list', 370, 356],
  'search-en-dark-1440': ['02-search', '.ic-board-chip', 316, 297],
  'active-zh-light-1024': ['03-active', before ? '.col-active .ic-kanban-col-head' : '.ic-lane-switch-btn.is-active', 406, 510],
  'topics-en-dark-1024': ['04-todo', before ? '.ic-kanban-col-head' : '.ic-lane-switch-btn.is-active', 406, 596],
  'done-zh-light-1024': ['05-done', '[data-testid="lane-done-window-toggle"]', 406, 608],
  'topics-zh-dark-390': ['06-phone', '.ic-todo-sched-list', 390, 578],
}

function seed(db, root) {
  db.updateSettings({ onboardingCompleted: true })
  const projectId = db.createProject({ name: 'Atlas', mode: 'workspace', repoPath: root, autoDispatch: false }).id
  const topic = (id, title) => db.createTopic({ id, title, projectId, autopilot: false })
  for (const [i, title] of ['星图底色', '星等图例', '月相记录', '离线索引'].entries()) topic('atlas-' + i, title)
  assert.equal(topic('weekly', '观测周报').number, 5)
  assert.equal(topic('release', '星图发布').number, 6)
  db.appendTopicMessage('weekly', { role: 'user', createdAt: Date.UTC(2026, 11, 1, 1), content: '整理本周观测记录，把更新后的星图和观测周报放在一起。' })
  const card = (id, title, phase) => db.createTodo({ id, title, phase, projectId, topicId: 'weekly' })
  card('legend', '核对星等图例', 'done')
  card('moon', '整理月相记录', 'done')
  card('index', '生成离线星图索引', 'building')
  card('catalog', '更新星表', 'todo')
  assert.equal(card('export', '导出观测图册', 'todo').number, 5)
  // Fix the order even when the three rules are created in the same millisecond.
  const daily = hour => ({ projectId, frequency: 'daily', hour, minute: 0, nextRunAt: Date.UTC(2030, 0, 1, hour - 8) })
  db.saveSchedule({ ...daily(9), id: 'weekly', target: 'topic', topicId: 'weekly', note: '汇总观测记录' })
  db.saveSchedule({ ...daily(10), id: 'release', target: 'topic', topicId: 'release', note: '检查发布清单' })
  db.saveSchedule({ ...daily(11), id: 'refresh', target: 'card', todoId: 'catalog' })
}

function readBoard() {
  const q = s => document.querySelector(s)
  const grid = q('.ic-kanban-grid')
  const tabs = q('.ic-lane-switch[role="tablist"]')
  const sidebar = q('.ic-sidebar')
  return {
    width: Number(q('.ic-board-pane').dataset.boardWidth),
    sidebar: sidebar.offsetWidth, rail: sidebar.dataset.rail, railPref: localStorage.getItem('infinite-code:sidebar-rail'),
    folds: localStorage.getItem('infinite-code:board-lanes'), buttons: grid.querySelectorAll('.ic-lane-fold-btn').length,
    overflow: grid.scrollWidth - grid.clientWidth, pageOverflow: document.documentElement.scrollWidth - innerWidth,
    lanes: [...grid.children].map(el => el.dataset.testid).filter(Boolean),
    label: tabs?.getAttribute('aria-label'),
    tabs: [...(tabs?.querySelectorAll('[role="tab"]') || [])].map(el => ({
      id: el.dataset.testid.slice('lane-switch-'.length), selected: el.getAttribute('aria-selected'),
      title: el.querySelector('.ic-lane-switch-title').textContent, count: el.querySelector('.ic-count-pill').textContent,
      dot: el.querySelector('.ic-lane-dot').classList[1], x: el.offsetLeft, y: el.offsetTop,
    })),
    topics: [...grid.querySelectorAll('[data-scheduled-kind="topic"]')].map(el => {
      const name = el.querySelector('.ic-todo-sched-topic-name')
      return { id: el.dataset.topicId, name: name.textContent, visible: name.offsetWidth > 0, tooltip: el.title.split('\n')[1] }
    }),
    cards: [...grid.querySelectorAll('[data-flip-id]')].map(el => el.dataset.flipId),
    filter: q('[data-testid="board-filter-chips"]')?.textContent,
  }
}

renderTest('#275 定时话题查号、窄看板切列、折叠记忆与手机布局 · Chromium', {
  skip: !binary && !capture && '未找到 Chromium 或 Chrome',
}, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k275-board-')
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: root, log: {} })
  defer(() => core.dispose())
  await core.startupRecovery
  seed(core.db, root)
  const server = createStandaloneServer({ core, log: {}, webDistDir: before ? process.env.IC_K275_BASE_DIST : undefined })
  defer(() => server.close())
  const { port } = await server.listen(0)
  const [debugPort] = await freePorts(1)
  const browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
  defer(() => stop(browser.proc))
  defer(killOnAbort(signal, () => [browser.proc]))
  const page = await openPage(debugPort)
  defer(() => page.close())
  const { send, evaluate } = page
  await send('Page.enable')
  await send('Page.bringToFront')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const params = new URLSearchParams(location.search)
    localStorage.clear()
    localStorage.setItem('infinite-code:locale', params.get('lang'))
    localStorage.setItem('infinite-code:workbench-layout', params.get('layout'))
    if (params.has('rail')) localStorage.setItem('infinite-code:sidebar-rail', '1')
    window.errors = []
    addEventListener('error', e => errors.push(e.message))
    addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
  ` })
  const board = () => evaluate(`(${readBoard})()`)
  const click = id => evaluate(`document.querySelector('[data-testid="${id}"]').click()`)
  const settled = (extraExpr = 'true') => waitCssSettled(evaluate, '.ic-kanban-grid', { signal, extraExpr })
  const resize = (width, height, mobile) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
  const report = []
  const folder = capture && evidenceOut('k275-ui')
  const visual = capture && evidenceOut('k275-visual')
  if (capture) for (const dir of [folder, visual]) mkdirSync(dir, { recursive: true })
  for (const [lang, theme, width, layout] of [
    ['zh', 'light', 1680, 'board'], ['en', 'dark', 1440, 'board'],
    ['zh', 'light', 1024, 'split'], ['en', 'dark', 1024, 'split'],
    ['en', 'light', 390, 'split'], ['zh', 'dark', 390, 'split'],
  ]) {
    const mobile = width <= 860
    const height = mobile ? 844 : 900
    const dict = lang === 'zh' ? zh : en
    const url = `http://127.0.0.1:${port}/?welcome=0&topic=weekly&theme=${theme}&lang=${lang}&layout=${layout}`
    const shot = async name => {
      if (!capture) return
      await settleFrames(evaluate, 2)
      const scene = `${name}-${lang}-${theme}-${width}`
      const filename = `${capture}-${scene}.png`
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(folder, filename), Buffer.from(data, 'base64'))
      report.push({ filename, viewport: { width, height }, lang, theme, ...await board() })
      if (!highlights[scene]) return
      const [key, selector, w, h] = highlights[scene]
      const { x, y } = await evaluate(`document.querySelector('.ic-board-pane').getBoundingClientRect().toJSON()`)
      const target = `document.querySelector('${selector}').style`
      await evaluate(`${target}.outline = '2px solid ${theme === 'dark' ? '#fbc867' : '#cc6019'}'`)
      const clip = { x, y, width: w, height: h, scale: 2 }
      const focus = await send('Page.captureScreenshot', { format: 'png', clip })
      await evaluate(`${target}.removeProperty('outline')`)
      writeFileSync(join(visual, `${capture}-${key}.png`), Buffer.from(focus.data, 'base64'))
    }
    await resize(width, height, mobile)
    await send('Page.navigate', { url })
    await waitFor(() => evaluate(`location.href === '${url}' && innerWidth === ${width} &&
      document.documentElement.lang.startsWith('${lang}') && document.documentElement.dataset.theme === '${theme}' &&
      !!document.querySelector('.ic-shell[data-ic-ready="true"] .ic-kanban-grid')`), 'new board')
    if (mobile) {
      // #372 A phone opens ?topic= on the chat; the board is one step back.
      await click('chat-back')
      await waitFor(() => evaluate(`!!document.querySelector('[data-testid="phone-board"]')`), 'topic list')
      await click('phone-board')
    }
    await evaluate('document.fonts.ready.then(() => true)')
    await settled(`+document.querySelector('.ic-board-pane').dataset.boardWidth > 0 && !document.querySelector('.ic-welcome-overlay')`)
    let b = await board()
    assert.equal(b.pageOverflow, 0)
    assert.equal(b.folds, null)
    assert.equal(b.railPref, null)
    const checkLane = async id => {
      await settled(`!!document.querySelector('[data-testid="lane-${id}"]')`)
      const view = await board()
      assert.deepEqual(view.lanes, ['lane-' + id])
      assert.deepEqual(view.tabs.map(tab => tab.selected), ids.map(key => String(key === id)))
      assert.equal(view.buttons, 0)
      assert.equal(view.overflow, 0)
      assert.equal(view.folds, null)
    }
    if (width === 1024) {
      assert.ok(b.width > 0 && b.width < SPLIT_BOARD_MIN)
      assert.equal(b.sidebar, 252)
      assert.equal(b.rail, 'false')
      if (!before) {
        assert.equal(b.label, dict['boardSingleLane.switchLabel'])
        assert.deepEqual(b.tabs.map(tab => tab.id), ids)
        assert.deepEqual(b.tabs.map(tab => tab.title), ids.map(id => dict[id === 'done' ? 'phase.completed' : 'board.lane.' + id]))
        assert.deepEqual(b.tabs.map(tab => tab.dot), ids.map(id => 'lane-' + id))
        assert.deepEqual(b.tabs.map(tab => tab.count), ['4', '1', '0', '2'])
        const [todo, active, review, done] = b.tabs
        assert.ok(todo.x === review.x && active.x === done.x && todo.x < active.x)
        assert.ok(todo.y === active.y && review.y === done.y && todo.y < review.y)
        await checkLane('active')
      }
      await shot('active')
      if (!before) {
        await click('lane-switch-todo')
        await checkLane('todo')
      }
      b = await board()
    } else {
      assert.deepEqual(b.tabs, [])
      assert.deepEqual(b.lanes, ids.map(id => 'lane-' + id))
      assert.equal(b.buttons, mobile ? 0 : 4)
    }
    assert.equal(b.topics.length, 2)
    for (const [id, code, title] of [['weekly', 'T-05', '观测周报'], ['release', 'T-06', '星图发布']]) {
      const item = b.topics.find(el => el.id === id)
      const name = before ? title : code + ' ' + title
      assert.equal(item.name, name)
      assert.equal(item.tooltip, dict['boardScheduled.tipTopic'].replace('{title}', name))
      if (!before) assert.ok(item.visible)
    }
    await shot('topics')
    if (width === 1024) {
      if (!before) {
        await click('lane-switch-review')
        await checkLane('review')
        await click('lane-switch-done')
        await checkLane('done')
      } else {
        await evaluate(`document.querySelector('.ic-kanban-grid').scrollLeft = 1000`)
      }
      await shot('done')
      if (!before) {
        await click('lane-done-window-toggle')
        await settled(`document.querySelector('[data-testid="lane-done-window-toggle"]').getAttribute('aria-pressed') === 'true'`)
        await click('lane-switch-active')
        await checkLane('active')
        await click('lane-switch-todo')
        await checkLane('todo')
      }
    }
    if (!before || width !== 1024) {
      const search = async query => {
        await click('btn-board-filter')
        await waitCssSettled(evaluate, '[data-testid="input-board-search"]', { signal })
        await evaluate(`(() => {
          const el = document.querySelector('[data-testid="input-board-search"]')
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(query)})
          el.dispatchEvent(new Event('input', { bubbles: true }))
        })()`)
        await click('btn-board-filter')
        await settled(`!document.querySelector('.ic-filter-pop') && document.querySelector('.ic-board-chip')?.textContent.includes('${query}')`)
        return board()
      }
      const result = await search('T-05')
      assert.deepEqual(result.topics.map(item => item.id), before ? [] : ['weekly'])
      assert.deepEqual(result.cards, [])
      if (width === 1024) assert.equal(result.tabs[0].count, '1')
      else await shot('search')
      if (!before && layout === 'board') {
        assert.deepEqual((await search('t6')).topics.map(item => item.id), ['release'])
        for (const query of ['5', '#5']) {
          const exact = await search(query)
          assert.deepEqual(exact.topics, [])
          assert.deepEqual(exact.cards, ['export'])
        }
      }
    }
    assert.deepEqual(await evaluate('window.errors'), [])
  }
  if (capture) writeFileSync(join(folder, capture + '.json'), JSON.stringify(report, null, 2) + '\n')
  if (before) return

  // Enter narrow mode with an auto-folded empty lane, then return inside the 24px hysteresis band.
  const open = async (width, suffix = '') => {
    await resize(width, 900, false)
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?welcome=0&topic=weekly&lang=zh&layout=split${suffix}` })
    await settled(`location.search.endsWith('layout=split${suffix}') && +document.querySelector('.ic-board-pane').dataset.boardWidth > 0`)
  }
  const changeWidth = async width => {
    await resize(width, 900, false)
    await settled(`innerWidth === ${width} && +document.querySelector('.ic-board-pane').dataset.boardWidth === document.querySelector('.ic-board-pane').clientWidth`)
    return board()
  }
  await open(1280)
  assert.ok((await board()).lanes.includes('lane-rail-review'))
  const narrowest = await changeWidth(861)
  assert.deepEqual(narrowest.lanes, ['lane-active'])
  assert.equal(narrowest.overflow, 0)
  assert.equal((await changeWidth(1024)).tabs.length, 4)
  const band = await changeWidth(1440)
  const min = boardWidthForLanes(4)
  assert.ok(band.width >= min && band.width < min + LANE_HYSTERESIS, String(band.width))
  assert.ok(band.lanes.includes('lane-rail-review'))
  assert.ok((await changeWidth(1680)).lanes.includes('lane-review'))
  await click('lane-fold-todo')
  await settled(`!!document.querySelector('[data-testid="lane-rail-todo"]')`)
  const folds = (await board()).folds
  assert.equal(JSON.parse(folds).todo, true)
  await changeWidth(1024)
  await click('lane-switch-todo')
  await settled(`!!document.querySelector('[data-testid="lane-todo"]')`)
  assert.equal((await board()).folds, folds)
  assert.ok((await changeWidth(1680)).lanes.includes('lane-rail-todo'))
  await open(1024, '&rail=1')
  const rail = await board()
  assert.equal(rail.rail, 'true')
  assert.ok(rail.width >= SPLIT_BOARD_MIN)
  assert.deepEqual(rail.tabs, [])
  assert.deepEqual(await evaluate('window.errors'), [])
})
