// @tier render @area board
// #171 Board ProgressRing: exclude completed cards so unfinished proportions (active / review / todo) stay readable,
// while keeping the BoardSummary popover trigger, hit area, ARIA, keyboard behavior and content unchanged.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { TODO_PHASES } from '../src/core/state-machine.mjs'
import { KANBAN_COLUMNS, PHASE_META } from '../frontend/src/lib/api.js'
import {
  RING_LANE_ORDER,
  boardLaneCounts,
  computeProgressRingSegments,
} from '../frontend/src/lib/board-view.js'
import { boardSummary } from '../frontend/src/components/BoardSummary/summary.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import {
  fetchBounded,
  findChromium,
  freePorts,
  killOnAbort,
  launchChromium,
  openPage,
  renderTest,
  startKernel,
  stop,
  waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('../', import.meta.url))
const readRepo = rel => readFileSync(join(REPO, rel), 'utf8')

test('#171 lane order & phase mapping cover every backend/frontend phase without done in the ring', () => {
  assert.deepEqual(RING_LANE_ORDER, ['active', 'review', 'todo'])
  assert.equal(RING_LANE_ORDER.includes('done'), false)

  // Every backend phase and frontend PHASE_META / KANBAN_COLUMNS entry maps to exactly one lane via boardLaneCounts.
  assert.deepEqual([...TODO_PHASES].sort(), Object.keys(PHASE_META).sort(), 'backend TODO_PHASES matches frontend PHASE_META')
  const colByPhase = new Map()
  for (const col of KANBAN_COLUMNS) {
    for (const p of col.phases) {
      assert.equal(colByPhase.has(p), false, `no duplicate phase ${p} across KANBAN_COLUMNS`)
      colByPhase.set(p, col.id)
    }
  }
  assert.deepEqual([...colByPhase.keys()].sort(), [...TODO_PHASES].sort(), 'KANBAN_COLUMNS covers every phase')
  for (const phase of TODO_PHASES) {
    const expectedLane = colByPhase.get(phase)
    assert.equal(PHASE_META[phase].column, expectedLane, `PHASE_META.${phase}.column`)
    const counts = boardLaneCounts({ todos: [{ id: `p-${phase}`, phase }] })
    assert.equal(counts[expectedLane], 1, `phase ${phase} maps to lane ${expectedLane}`)
    assert.equal(counts.todo + counts.active + counts.review + counts.done, 1, `phase ${phase} maps to exactly one lane`)
    const ring = computeProgressRingSegments({ counts })
    if (expectedLane === 'done') {
      assert.equal(ring.total, 0, `terminal phase ${phase} excluded from ring denominator`)
      assert.equal(ring.done, 1)
      assert.equal(ring.state, 'all-done')
    } else {
      assert.equal(ring.total, 1, `unfinished phase ${phase} included in ring denominator`)
      assert.equal(ring.segments.find(s => s.id === expectedLane).pct, 100)
    }
  }
})

test('#171 ring denominator and segments exclude done cards even when done dominates', () => {
  const todos = [
    ...Array.from({ length: 88 }, (_, i) => ({ id: `d-${i}`, phase: 'done' })),
    ...Array.from({ length: 4 }, (_, i) => ({ id: `c-${i}`, phase: 'closed' })),
    { id: 't1', phase: 'todo' },
    { id: 't2', phase: 'queued' },
    { id: 't3', phase: 'confirm' },
    { id: 'a1', phase: 'building' },
    { id: 'a2', phase: 'reviewing' },
    { id: 'a3', phase: 'merging' },
    { id: 'r1', phase: 'review' },
    { id: 'r2', phase: 'failed' },
  ]
  const counts = boardLaneCounts({ todos, progress: { done: 92, total: 100 }, filtered: false })
  assert.deepEqual(counts, { todo: 3, active: 3, review: 2, done: 92, total: 100 })

  const model = computeProgressRingSegments({ counts })
  assert.equal(model.total, 8, 'ring denominator counts unfinished cards only')
  assert.equal(model.done, 92, 'done count preserved only as secondary metadata')
  assert.equal(model.state, 'active')
  assert.equal(model.segments.length, 3)
  assert.equal(model.segments.some(s => s.id === 'done'), false)
  assert.deepEqual(
    model.segments.map(s => [s.id, s.count, s.pct]),
    [['active', 3, 38], ['review', 2, 25], ['todo', 3, 37]],
  )
  assert.equal(model.segments.reduce((acc, s) => acc + s.pct, 0), 100)
  assert.equal(model.segments[0].start, 0)
  assert.equal(model.segments[1].start, 37.5)
  assert.equal(model.segments[2].start, 62.5)
  assert.ok(model.segments.every(s => s.length > 20), 'unfinished arcs are no longer squashed by done')

  // Increasing paginated done count from 92 -> 5000 does not change ring segments at all.
  const hugeDoneCounts = boardLaneCounts({ todos, progress: { done: 5000, total: 5008 }, filtered: false })
  const hugeModel = computeProgressRingSegments({ counts: hugeDoneCounts })
  assert.equal(hugeModel.total, 8)
  assert.equal(hugeModel.done, 5000)
  assert.deepEqual(hugeModel.segments, model.segments)
})

test('#171 ring boundaries: empty, all-done, single-lane 100%, legacy props, and invalid numbers', () => {
  const empty = computeProgressRingSegments({ counts: { todo: 0, active: 0, review: 0, done: 0, total: 0 } })
  assert.equal(empty.total, 0)
  assert.equal(empty.done, 0)
  assert.equal(empty.state, 'empty')
  assert.ok(empty.segments.every(s => s.count === 0 && s.pct === 0 && s.rawPct === 0 && s.length === 0))

  const allDone = computeProgressRingSegments({ counts: { todo: 0, active: 0, review: 0, done: 25, total: 25 } })
  assert.equal(allDone.total, 0)
  assert.equal(allDone.done, 25)
  assert.equal(allDone.state, 'all-done')
  assert.ok(allDone.segments.every(s => s.count === 0 && s.pct === 0 && s.rawPct === 0 && s.length === 0))

  for (const lane of ['active', 'review', 'todo']) {
    const counts = { todo: 0, active: 0, review: 0, done: 40, total: 43, [lane]: 3 }
    const single = computeProgressRingSegments({ counts })
    assert.equal(single.total, 3)
    assert.equal(single.done, 40)
    assert.equal(single.state, 'active')
    for (const seg of single.segments) {
      if (seg.id === lane) {
        assert.equal(seg.count, 3)
        assert.equal(seg.pct, 100)
        assert.equal(seg.rawPct, 100)
        assert.equal(seg.start, 0)
        assert.equal(seg.length, 100, `single ${lane} fills full circle with no optical gap`)
      } else {
        assert.equal(seg.count, 0)
        assert.equal(seg.pct, 0)
        assert.equal(seg.length, 0)
      }
    }
  }

  // Legacy { done, total } call signature (no counts) also excludes done from ring denominator.
  const legacyOpen = computeProgressRingSegments({ done: 7, total: 10 })
  assert.equal(legacyOpen.total, 3)
  assert.equal(legacyOpen.done, 7)
  assert.equal(legacyOpen.state, 'active')
  assert.deepEqual(legacyOpen.segments.map(s => [s.id, s.count, s.pct]), [['active', 0, 0], ['review', 0, 0], ['todo', 3, 100]])

  const legacyAllDone = computeProgressRingSegments({ done: 5, total: 5 })
  assert.equal(legacyAllDone.total, 0)
  assert.equal(legacyAllDone.done, 5)
  assert.equal(legacyAllDone.state, 'all-done')

  const bad = computeProgressRingSegments({ counts: { todo: -5, active: Number.NaN, review: undefined, done: Infinity, total: -1 } })
  assert.equal(bad.total, 0)
  assert.equal(bad.done, 0)
  assert.equal(bad.state, 'empty')
  for (const seg of bad.segments) {
    for (const field of ['count', 'pct', 'rawPct', 'start', 'length']) {
      assert.ok(Number.isFinite(seg[field]), `${seg.id}.${field} must be finite`)
    }
  }
})

test('#171 percentage rounding sums to 100% via largest-remainder across edge ratios and exhaustive grid', () => {
  const cases = [
    [{ active: 1, review: 1, todo: 1 }, [34, 33, 33]],
    [{ active: 1, review: 1, todo: 4 }, [17, 17, 66]],
    [{ active: 4, review: 1, todo: 1 }, [67, 17, 16]],
    [{ active: 1, review: 2, todo: 3 }, [17, 33, 50]],
    [{ active: 1, review: 0, todo: 999 }, [0, 0, 100]],
    [{ active: 2, review: 2, todo: 2 }, [34, 33, 33]],
  ]
  for (const [counts, expectedPcts] of cases) {
    const model = computeProgressRingSegments({ counts: { ...counts, done: 99 } })
    assert.deepEqual(model.segments.map(s => s.pct), expectedPcts, JSON.stringify(counts))
    assert.equal(model.segments.reduce((acc, s) => acc + s.pct, 0), 100)
  }
  // Tiny 1/1000 active segment still gets a minimum visible arc length.
  const tiny = computeProgressRingSegments({ counts: { active: 1, review: 0, todo: 999, done: 500 } })
  assert.ok(tiny.segments[0].length >= 1.2)

  for (let a = 0; a <= 12; a += 1) {
    for (let r = 0; r <= 12; r += 1) {
      for (let t = 0; t <= 12; t += 1) {
        const model = computeProgressRingSegments({ counts: { active: a, review: r, todo: t, done: 100 } })
        const sum = a + r + t
        assert.equal(model.total, sum)
        const pctSum = model.segments.reduce((acc, s) => acc + s.pct, 0)
        assert.equal(pctSum, sum > 0 ? 100 : 0, `(${a},${r},${t}) pctSum=${pctSum}`)
        for (const seg of model.segments) {
          assert.ok(Number.isFinite(seg.pct) && seg.pct >= 0 && seg.pct <= 100)
          assert.ok(Number.isFinite(seg.length) && seg.length >= 0 && seg.length <= 100)
          if (seg.count === 0) {
            assert.equal(seg.pct, 0)
            assert.equal(seg.length, 0)
          } else {
            assert.ok(seg.length > 0)
          }
        }
      }
    }
  }
})

test('#171 static guards: ring tokens, i18n copy, and BoardSummary detail contract remain intact', () => {
  const kanban = readRepo('frontend/src/components/KanbanBoard.jsx')
  const workbench = readRepo('frontend/src/components/WorkbenchView.jsx')
  const summaryTab = readRepo('frontend/src/components/BoardSummary/index.jsx')
  const appCss = readRepo('frontend/src/styles/app.css')

  assert.match(kanban, /data-testid="board-progress-ring"/)
  assert.match(kanban, /data-ring-state=\{model\.state\}/)
  assert.match(kanban, /board\.ringLabelWithDone/)
  assert.match(kanban, /board\.ringAllDone/)
  assert.doesNotMatch(kanban, /donePct/, 'ProgressRing must not interpolate a done percentage')

  assert.match(workbench, /<BoardSummaryTab[\s\S]*?<ProgressRing\b/)
  assert.match(summaryTab, /data-testid="board-tab"/)
  assert.match(summaryTab, /data-testid="board-summary"/)
  assert.match(summaryTab, /testId="board-progress"/)
  assert.match(summaryTab, /testId="board-summary-progress"/)

  assert.match(appCss, /\.ic-progress-ring-seg\.is-active\s*\{\s*stroke:\s*var\(--lane-active\);/)
  assert.match(appCss, /\.ic-progress-ring-seg\.is-review\s*\{\s*stroke:\s*var\(--lane-review\);/)
  assert.match(appCss, /\.ic-progress-ring-seg\.is-todo\s*\{\s*stroke:\s*var\(--lane-todo\);/)
  assert.doesNotMatch(appCss, /\.ic-progress-ring-seg\.is-done\b/)

  for (const key of ['board.ringEmpty', 'board.ringAllDone', 'board.ringLabel', 'board.ringLabelWithDone']) {
    assert.ok(zh[key]?.trim(), `zh missing ${key}`)
    assert.ok(en[key]?.trim(), `en missing ${key}`)
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, `en ${key} must not contain CJK`)
    assert.doesNotMatch(zh[key], /donePct/)
    assert.doesNotMatch(en[key], /donePct/)
  }

  // BoardSummary detail calculation still keeps all 4 lanes with total denominator unchanged.
  const detail = boardSummary({
    todos: [
      { id: 'a1', phase: 'building' },
      { id: 'r1', phase: 'review' },
      { id: 't1', phase: 'todo' },
      { id: 'd1', phase: 'done', laneEnteredAt: Date.now() },
    ],
    progress: { done: 92, total: 95, percent: 97 },
  })
  assert.equal(detail.done, 92)
  assert.equal(detail.total, 95)
  assert.deepEqual(detail.lanes.map(l => l.col.id), ['todo', 'active', 'review', 'done'])
  assert.equal(detail.lanes[3].count, 92)
})

const binary = findChromium()

function seedRender(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: '星图工坊', autoDispatch: false })
    db.createProject({ id: 'single', name: '单类满环样例', autoDispatch: false })
    db.createProject({ id: 'alldone', name: '全完成样例', autoDispatch: false })
    db.createProject({ id: 'empty', name: '空看板样例', autoDispatch: false })
    const now = Date.now()
    db.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now + 4000, 'atlas')
    db.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now + 3000, 'single')
    db.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now + 2000, 'alldone')
    db.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now + 1000, 'empty')
    db.createTopic({ id: 'tp-atlas', projectId: 'atlas', title: '看板圆环验证话题', autopilot: false })

    for (let i = 1; i <= 88; i += 1) {
      db.createTodo({ projectId: 'atlas', topicId: 'tp-atlas', title: `已完成任务 ${i}`, phase: 'done' })
    }
    for (let i = 1; i <= 4; i += 1) {
      db.createTodo({ projectId: 'atlas', topicId: 'tp-atlas', title: `已关闭任务 ${i}`, phase: 'closed' })
    }
    db.createTodo({ id: 'td-todo-1', projectId: 'atlas', topicId: 'tp-atlas', title: '待开始任务', phase: 'todo' })
    db.createTodo({ id: 'td-queued-1', projectId: 'atlas', topicId: 'tp-atlas', title: '排队中任务', phase: 'queued' })
    db.createTodo({ id: 'td-confirm-1', projectId: 'atlas', topicId: 'tp-atlas', title: '待确认方案任务', phase: 'confirm' })
    const b1 = db.createTodo({ id: 'td-build-1', projectId: 'atlas', topicId: 'tp-atlas', title: '构建中任务', phase: 'todo' })
    const b2 = db.createTodo({ id: 'td-rev-run-1', projectId: 'atlas', topicId: 'tp-atlas', title: '独立审查中任务', phase: 'todo' })
    const b3 = db.createTodo({ id: 'td-merge-1', projectId: 'atlas', topicId: 'tp-atlas', title: '合入中任务', phase: 'todo' })
    db.createTodo({ id: 'td-review-1', projectId: 'atlas', topicId: 'tp-atlas', title: '待验收任务', phase: 'review' })
    db.createTodo({ id: 'td-failed-1', projectId: 'atlas', topicId: 'tp-atlas', title: '失败待处理任务', phase: 'failed' })

    for (let i = 1; i <= 20; i += 1) {
      db.createTodo({ projectId: 'single', title: `单类已完成 ${i}`, phase: 'done' })
    }
    const s1 = db.createTodo({ id: 'td-single-1', projectId: 'single', title: '单类执行中 1', phase: 'todo' })
    const s2 = db.createTodo({ id: 'td-single-2', projectId: 'single', title: '单类执行中 2', phase: 'todo' })

    for (let i = 1; i <= 5; i += 1) {
      db.createTodo({ projectId: 'alldone', title: `全完成卡片 ${i}`, phase: 'done' })
    }
    return { activeIds: { building: b1.id, reviewing: b2.id, merging: b3.id, single1: s1.id, single2: s2.id } }
  } finally {
    db.close()
  }
}

renderTest('#171 真渲染：未完成三态圆环占比、单类/全完成/空态、桌面与手机明暗中英及点开详情逻辑不变', {
  skip: !binary && '未找到 Chromium 或 Chrome',
  timeout: 90000,
}, async (signal, t) => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k171-test-')
  const dataDir = join(root, 'data')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  const consoleErrors = []
  const pageErrors = []

  try {
    const { activeIds } = seedRender(dataDir)
    kernel = startKernel({ repo: REPO, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')

    const dbLive = openCoreDb({ dataDir })
    try {
      dbLive.updateTodo(activeIds.building, { phase: 'building' })
      dbLive.updateTodo(activeIds.reviewing, { phase: 'reviewing' })
      dbLive.updateTodo(activeIds.merging, { phase: 'merging' })
      dbLive.updateTodo(activeIds.single1, { phase: 'building' })
      dbLive.updateTodo(activeIds.single2, { phase: 'reviewing' })
    } finally {
      dbLive.close()
    }

    browser = await launchChromium({
      binary,
      userDataDir: join(root, 'chrome'),
      extraArgs: ['--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2'],
    })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Runtime.enable')
    page.on?.('Runtime.exceptionThrown', p => pageErrors.push(p?.exceptionDetails?.text || 'exception'))
    page.on?.('Runtime.consoleAPICalled', p => {
      if (p?.type === 'error') consoleErrors.push((p.args || []).map(a => a.value ?? a.description ?? '').join(' '))
    })

    const wait = expr => waitFor(() => evaluate(expr), expr)
    const setSize = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile: width <= 860, deviceScaleFactor: 1,
    })
    const mouseMove = (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    const mouseClick = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    }
    const key = async (k, modifiers = 0) => {
      const code = k === 'Tab' ? 9 : 27
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: code, modifiers })
      }
    }
    const centerOf = sel => evaluate(`(() => {
      const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)

    const inspectRingAndPanel = () => evaluate(`(() => {
      const ring = document.querySelector('[data-testid="board-progress-ring"]')
      const pop = document.querySelector('[data-testid="board-summary"]')
      const tab = document.querySelector('[data-testid="board-tab"]')
      const segs = [...ring.querySelectorAll('[data-segment]')].map(el => ({
        id: el.dataset.segment,
        count: Number(el.dataset.count),
        pct: Number(el.dataset.pct),
        dashArray: el.getAttribute('stroke-dasharray'),
        lineCap: el.getAttribute('stroke-linecap'),
        emptyClass: el.classList.contains('is-empty'),
        stroke: getComputedStyle(el).stroke,
      }))
      const dots = pop ? Object.fromEntries([...pop.querySelectorAll('[data-summary-lane]')].map(el => [
        el.dataset.summaryLane,
        {
          color: getComputedStyle(el.querySelector('.ic-summary-dot')).backgroundColor,
          cells: [...el.children].slice(1).map(c => c.textContent),
        },
      ])) : null
      const pRect = pop?.getBoundingClientRect()
      return {
        overflowX: document.documentElement.scrollWidth - innerWidth,
        scrolled: [...document.querySelectorAll('*')].filter(el => el.scrollLeft > 0).length,
        ringTotal: Number(ring.dataset.ringTotal),
        ringDone: Number(ring.dataset.ringDone),
        ringState: ring.dataset.ringState,
        ariaLabel: ring.getAttribute('aria-label'),
        segs,
        tabExpanded: tab.getAttribute('aria-expanded'),
        inlineProgress: document.querySelector('[data-testid="board-progress"]')?.textContent || null,
        panel: pop ? {
          total: pop.querySelector('.ic-summary-heading span')?.textContent,
          progressText: pop.querySelector('[data-testid="board-summary-progress"]')?.textContent || null,
          dots,
          fits: Boolean(pRect && pRect.left >= 0 && pRect.right <= innerWidth && pRect.top >= 0 && pRect.bottom <= innerHeight),
        } : null,
      }
    })()`)

    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.setItem('infinite-code:board-scope', 'project')`,
    })

    // Desktop 1440: light-zh and dark-en
    await setSize(1440, 900)
    for (const [theme, lang] of [['light', 'zh'], ['dark', 'en']]) {
      await evaluate(`localStorage.setItem('infinite-code:locale', '${lang}')`).catch(() => {})
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
      await wait(`document.documentElement.dataset.theme === '${theme}' && document.querySelector('[data-testid="lane-count-active"]')?.textContent === '3'`)
      if (!(await evaluate(`document.documentElement.lang.startsWith('${lang}')`))) {
        await evaluate(`localStorage.setItem('infinite-code:locale', '${lang}')`)
        await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
        await wait(`document.documentElement.lang.startsWith('${lang}') && document.querySelector('[data-testid="lane-count-active"]')?.textContent === '3'`)
      }
      await mouseMove(2, 2)
      await wait("!document.querySelector('[data-testid=\"board-summary\"]')")
      const rPt = await centerOf('[data-testid="board-progress-ring"]')
      await mouseMove(rPt.x, rPt.y)
      await wait("Boolean(document.querySelector('[data-testid=\"board-summary\"]'))")

      const info = await inspectRingAndPanel()
      assert.equal(info.overflowX, 0)
      assert.equal(info.scrolled, 0)
      assert.equal(info.ringTotal, 8)
      assert.equal(info.ringDone, 92)
      assert.equal(info.ringState, 'active')
      assert.deepEqual(info.segs.map(s => [s.id, s.count, s.pct]), [['active', 3, 38], ['review', 2, 25], ['todo', 3, 37]])
      assert.equal(info.segs.some(s => s.id === 'done'), false)
      assert.equal(info.tabExpanded, 'true')
      assert.equal(info.panel.progressText, '92/100')
      assert.equal(info.panel.total, lang === 'en' ? '100 total' : '共 100 项')
      assert.equal(info.panel.fits, true)
      // Segment stroke colors still match BoardSummary dot colors across themes.
      for (const seg of info.segs) {
        assert.equal(seg.stroke, info.panel.dots[seg.id].color, `${theme} ${seg.id} color sync`)
      }
      // BoardSummary popover still shows all 4 lanes with 92/100 (done 92%).
      assert.deepEqual(info.panel.dots.done.cells.slice(1), ['92', '92%'])
      if (lang === 'zh') {
        assert.match(info.ariaLabel, /执行中 3 \(38%\).*待处理 2 \(25%\).*待开始 3 \(37%\).*共 8 项未完成（已完成 92 项不计入占比）/)
      } else {
        assert.match(info.ariaLabel, /In progress 3 \(38%\).*Needs attention 2 \(25%\).*To do 3 \(37%\).*8 open \(92 done excluded\)/)
      }
      await mouseMove(2, 2)
      await wait("!document.querySelector('[data-testid=\"board-summary\"]')")
    }

    // Desktop interactions: clicking ring switches from archived back to board; keyboard focus + Escape unchanged.
    await evaluate(`document.querySelectorAll('.ic-board-pane .ic-subtabs .ic-tab-group .ic-tab-btn')[1].click()`)
    await wait("!document.querySelector('[data-testid=\"board-tab\"]').classList.contains('active')")
    const clickPt = await centerOf('[data-testid="board-progress-ring"]')
    await mouseClick(clickPt.x, clickPt.y)
    await wait("document.querySelector('[data-testid=\"board-tab\"]').classList.contains('active')")
    await mouseMove(2, 2)
    await wait("!document.querySelector('[data-testid=\"board-summary\"]')")
    await evaluate("document.querySelector('[data-testid=\"board-tab\"]').nextElementSibling.focus()")
    await key('Tab', 8)
    await wait("Boolean(document.querySelector('[data-testid=\"board-summary\"]'))")
    await key('Escape')
    await wait("!document.querySelector('[data-testid=\"board-summary\"]')")
    assert.equal(await evaluate("document.activeElement === document.querySelector('[data-testid=\"board-tab\"]')"), true)

    // Boundary projects in light-zh: single-lane 100%, all-done, empty
    await evaluate("localStorage.setItem('infinite-code:locale', 'zh')")
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await wait("document.documentElement.lang.startsWith('zh') && document.querySelector('[data-testid=\"lane-count-active\"]')?.textContent === '3'")
    const clickProject = name => evaluate(`(() => {
      const row = [...document.querySelectorAll('.ic-sidebar .ic-nav-item')].find(el => el.querySelector('.ic-nav-item-label')?.textContent?.trim() === ${JSON.stringify(name)})
      if (!row) throw new Error('missing project row ' + ${JSON.stringify(name)})
      row.click()
    })()`)

    await clickProject('单类满环样例')
    await wait("document.querySelector('[data-testid=\"lane-count-active\"]')?.textContent === '2' && document.querySelector('[data-testid=\"lane-count-done\"]')?.textContent === '20'")
    const singleInfo = await inspectRingAndPanel()
    assert.equal(singleInfo.ringTotal, 2)
    assert.equal(singleInfo.ringDone, 20)
    assert.equal(singleInfo.ringState, 'active')
    assert.deepEqual(singleInfo.segs.map(s => [s.id, s.count, s.pct, s.lineCap]), [
      ['active', 2, 100, 'butt'],
      ['review', 0, 0, 'round'],
      ['todo', 0, 0, 'round'],
    ])

    await clickProject('全完成样例')
    await wait("document.querySelector('[data-testid=\"lane-count-done\"]')?.textContent === '5' && document.querySelector('[data-testid=\"lane-count-active\"]')?.textContent === '0'")
    const allDonePt = await centerOf('[data-testid="board-progress-ring"]')
    await mouseMove(allDonePt.x, allDonePt.y)
    await wait("Boolean(document.querySelector('[data-testid=\"board-summary\"]'))")
    const allDoneInfo = await inspectRingAndPanel()
    assert.equal(allDoneInfo.ringTotal, 0)
    assert.equal(allDoneInfo.ringDone, 5)
    assert.equal(allDoneInfo.ringState, 'all-done')
    assert.equal(allDoneInfo.ariaLabel, '暂无未完成任务（已完成 5 项）')
    assert.ok(allDoneInfo.segs.every(s => s.count === 0 && s.pct === 0 && s.emptyClass))
    assert.equal(allDoneInfo.panel.progressText, '5/5')
    await mouseMove(2, 2)
    await wait("!document.querySelector('[data-testid=\"board-summary\"]')")

    await clickProject('空看板样例')
    await wait("document.querySelector('[data-testid=\"lane-count-done\"]')?.textContent === '0' && document.querySelector('[data-testid=\"lane-count-todo\"]')?.textContent === '0'")
    const emptyInfo = await inspectRingAndPanel()
    assert.equal(emptyInfo.ringTotal, 0)
    assert.equal(emptyInfo.ringDone, 0)
    assert.equal(emptyInfo.ringState, 'empty')
    assert.equal(emptyInfo.ariaLabel, '看板暂无任务')
    assert.ok(emptyInfo.segs.every(s => s.count === 0 && s.pct === 0 && s.emptyClass))

    // Mobile 390 & 360 with touch emulation: tap ring opens & closes BoardSummary, zero overflow
    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await wait("matchMedia('(hover: none) and (pointer: coarse)').matches")
    for (const [w, h, theme, lang] of [[390, 844, 'light', 'zh'], [360, 740, 'dark', 'en']]) {
      await setSize(w, h)
      await evaluate(`localStorage.setItem('infinite-code:locale', '${lang}')`)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
      await wait(`innerWidth === ${w} && document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${lang}') && document.querySelector('[data-testid="mobile-tab-board"]')?.offsetHeight`)
      if (!(await evaluate("document.querySelector('[data-testid=\"mobile-tab-board\"]').ariaCurrent === 'page'"))) {
        const pb = await centerOf('[data-testid="mobile-tab-board"]')
        await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pb] })
        await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      }
      await wait("document.querySelector('[data-testid=\"mobile-tab-board\"]').ariaCurrent === 'page' && document.querySelector('[data-testid=\"board-progress-ring\"]')?.getBoundingClientRect().width > 0")
      const rPt = await centerOf('[data-testid="board-progress-ring"]')
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [rPt] })
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await wait("Boolean(document.querySelector('[data-testid=\"board-summary\"]'))")
      const mob = await inspectRingAndPanel()
      assert.equal(mob.overflowX, 0, `mobile ${w} overflowX`)
      assert.equal(mob.scrolled, 0, `mobile ${w} scrolled`)
      assert.equal(mob.ringTotal, 8)
      assert.equal(mob.ringDone, 92)
      assert.equal(mob.inlineProgress, '92/100')
      assert.equal(mob.panel.fits, true)
      assert.deepEqual(mob.segs.map(s => [s.id, s.pct]), [['active', 38], ['review', 25], ['todo', 37]])
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [rPt] })
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await wait("!document.querySelector('[data-testid=\"board-summary\"]')")
    }

    assert.deepEqual(consoleErrors, [], 'no console errors')
    assert.deepEqual(pageErrors, [], 'no page errors')
  } catch (err) {
    if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 600)').catch(() => ''))
    throw err
  } finally {
    unwatch()
    page?.close()
    await Promise.all([stop(browser?.proc), stop(kernel?.proc)])
    removeTempRoot(root)
  }
})
