// @tier render @area todos
// #364 The plan in the task drawer, on a real kernel (SQLite, RPC, SSE) and a real browser: three states and the count,
// live updates while the drawer is open, a finished task, tasks without a plan, 390px, dark and English.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const clipJudge = readFileSync(new URL('./helpers/k84-clip-judge.js', import.meta.url), 'utf8').trim()
const q = JSON.stringify
const DESKTOP = { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 }
const PHONE = { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 }

const LONG = '接入分片下载，断网后从断点继续，中途切换网络时保留已完成的分片，不重新下载整个离线包，并记录每个分片的校验结果'
const UNBROKEN = `核对 src/${'offline-map-download'.repeat(6)}.mjs`
const plan = (...rows) => rows.map(([status, content]) => ({ content, status }))
const MIXED = plan(['completed', '梳理现有流程'], ['completed', UNBROKEN], ['in_progress', LONG], ['pending', '补充弱网提示'], ['pending', '跑完相关测试'])
const DONE = MIXED.map(({ content }) => ({ content, status: 'completed' }))

renderTest('#364 任务抽屉的待办清单：三态与计数、实时更新、完成后回看、无清单卡片不变，桌面与 390px 不裁切', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 110_000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k364-render-')
  let now = Date.UTC(2026, 11, 23, 6, 22, 0) // 14:22 in Shanghai
  let web, browser, page
  const core = createCoreEngine({
    dataDir: root, workspaceDir: root, adapters: new Map(), clock: () => now, log: {},
    emitEvent: (type, data) => web?.broadcast({ type, data }),
  })
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.orchestrator.startupRecovery
    const { db, tools } = core
    db.updateSettings({ onboardingCompleted: true })
    const project = db.createProject({ name: '星图', mode: 'workspace', autoDispatch: false })
    const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
    const call = async (id, name, args) => {
      const res = await tools.get(name).execute(args, { identity: { sessionId: `sess-${id}` } })
      assert.equal(res.ok, true, res.error)
    }
    const card = title => {
      const { id } = db.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'research', spec: `规格：${title}` })
      db.updateTodo(id, { phase: 'building', sessionId: `sess-${id}` })
      return id
    }
    const mixed = card('清单进行中')
    await call(mixed, 'write_todos', { todos: MIXED })
    const done = card('清单已完成')
    await call(done, 'write_todos', { todos: DONE })
    db.updateTodo(done, { phase: 'done' })
    const lineOnly = card('只有一句话进展')
    await call(lineOnly, 'update_todo_progress', { progress: '正在核对接口' })
    const bare = card('没有进展')

    web = createStandaloneServer({ core })
    const { port } = await web.listen(0)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    const wait = expr => waitFor(() => evaluate(expr), 15_000, expr)
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.pageErrors = []
      addEventListener('error', e => pageErrors.push(String(e.message)))
      addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
      window.streams = []
      window.EventSource = class extends EventSource { constructor(...args) { super(...args); streams.push(this) } }
      window.byId = id => document.querySelector('[data-testid="' + id + '"]')
      window.items = () => [...document.querySelectorAll('[data-testid="agent-todo-item"]')]
    ` })

    const open = async (id, { phone = false, theme = 'light', locale = 'zh' } = {}) => {
      const cardReady = `!!byId(${q(`todo-card-${id}`)})`
      await send('Emulation.setDeviceMetricsOverride', phone ? PHONE : DESKTOP)
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=${theme}&welcome=0&topic=${topic.id}` })
      await wait(`document.readyState === 'complete' && innerWidth === ${phone ? 390 : 1440} && ${phone ? "!!byId('chat-back')" : cardReady}`)
      if (await evaluate(`localStorage.getItem('infinite-code:locale') !== ${q(locale)}`)) {
        await evaluate(`localStorage.setItem('infinite-code:locale', ${q(locale)})`)
        return open(id, { phone, theme, locale })
      }
      if (phone) {
        // #372 A phone opens ?topic= on the chat; the board is one step back.
        await evaluate("byId('chat-back').click()")
        await wait("!!byId('phone-board')")
        await evaluate("byId('phone-board').click()")
        await wait(cardReady)
      }
      await wait('streams.length > 0 && streams.at(-1).readyState === EventSource.OPEN')
      await evaluate(`byId(${q(`todo-card-${id}`)}).click()`)
      await wait(`document.querySelector('.ic-drawer')?.innerText.includes(${q(db.getTodo(id).spec)})`)
      await waitCssSettled(evaluate, '.ic-drawer')
    }
    const shown = () => evaluate(`({
      items: items().map(el => ({ content: el.querySelector('.ic-agent-todo-text').textContent, status: el.dataset.status })),
      count: byId('agent-todo-count')?.textContent ?? null,
      line: byId('todo-progress-text')?.textContent ?? null,
      time: byId('todo-progress-time')?.textContent.slice(-5) ?? null,
    })`)
    // Every part of the list lies inside the card and the window, and no text is cut.
    const assertFits = async label => {
      await evaluate("byId('todo-progress-card').scrollIntoView({ block: 'center' })")
      await settleFrames(evaluate)
      const judged = await evaluate(`${clipJudge}('[data-testid="todo-progress-card"]', '[data-testid="agent-todo-item"], .ic-agent-todo-text, .ic-agent-todo-now, svg')`)
      assert.ok(judged.items.length >= 15, `${label}: ${judged.items.length} boxes measured`)
      assert.deepEqual(judged.items.filter(i => i.clipped || i.left < 0 || i.right > judged.viewport), [], label)
      const box = await evaluate(`(() => {
        const card = byId('todo-progress-card').getBoundingClientRect()
        return {
          page: document.documentElement.scrollWidth - innerWidth,
          drawer: (el => el.scrollWidth - el.clientWidth)(document.querySelector('.ic-drawer')),
          outside: items().filter(el => { const r = el.getBoundingClientRect(); return r.left < card.left || r.right > card.right }).length,
          cut: [...document.querySelectorAll('.ic-agent-todo-text')].filter(el => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1).length,
          overlap: items().filter((el, i, all) => i && el.getBoundingClientRect().top < all[i - 1].getBoundingClientRect().bottom).length,
          heights: items().map(el => el.getBoundingClientRect().height),
        }
      })()`)
      const { heights, ...faults } = box
      assert.ok(faults.page <= 0 && faults.drawer <= 0, `${label}: ${q(box)}`)
      assert.deepEqual([faults.outside, faults.cut, faults.overlap], [0, 0, 0], label)
      return heights
    }
    const assertCurrentStands = async (label, word) => {
      const looks = await evaluate(`items().map(el => {
        const now = el.querySelector('.ic-agent-todo-now'), css = getComputedStyle(el)
        return {
          status: el.dataset.status, step: el.getAttribute('aria-current'), background: css.backgroundColor, weight: css.fontWeight,
          tag: now && now.getBoundingClientRect().width > 20 ? now.textContent : '', icon: el.querySelector('svg').getAttribute('class'),
        }
      })`)
      const current = looks.filter(row => row.step === 'step')
      const rest = looks.filter(row => row.step !== 'step')
      assert.deepEqual(current.map(row => [row.status, row.tag, row.weight]), [['in_progress', word, '600']], label)
      for (const row of rest) {
        assert.deepEqual([row.tag, row.background, row.weight], ['', 'rgba(0, 0, 0, 0)', '400'], `${label}: only the current step is marked`)
      }
      assert.notEqual(current[0].background, 'rgba(0, 0, 0, 0)', label)
      assert.equal(new Set(looks.map(row => `${row.status}|${row.icon}`)).size, 3, `${label}: one icon per state`)
      assert.equal(new Set(looks.map(row => row.icon)).size, 3, `${label}: the three icons differ`)
    }

    // 1. A mixed plan on the desktop.
    await open(mixed)
    assert.deepEqual(await shown(), { items: MIXED, count: '2/5 已完成', line: LONG, time: '14:22' })
    await assertCurrentStands('desktop', '进行中')
    const wide = await assertFits('desktop')
    assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-testid=\"agent-todo-item\"] .ic-sr-only')].map(el => el.textContent)"), ['已完成', '已完成', '待执行', '待执行'], 'the state is not told by colour alone')

    // 2. The open drawer follows the worker, down to an empty plan. No reload: the marker survives.
    await evaluate('window.sameDocument = true')
    now += 13 * 60_000
    const next = MIXED.map((item, i) => ({ ...item, status: i < 3 ? 'completed' : i === 3 ? 'in_progress' : 'pending' }))
    await call(mixed, 'write_todos', { todos: next })
    await wait("byId('agent-todo-count')?.textContent === '3/5 已完成'")
    assert.deepEqual(await shown(), { items: next, count: '3/5 已完成', line: '补充弱网提示', time: '14:35' })
    await call(mixed, 'write_todos', { todos: next.map(item => ({ ...item, status: item.status === 'in_progress' ? 'pending' : item.status })) })
    await wait("byId('todo-progress-text')?.textContent === '待办已完成 3/5 项'")
    await call(mixed, 'write_todos', { todos: [] })
    await wait('items().length === 0')
    assert.deepEqual(await shown(), { items: [], count: null, line: '待办已完成 3/5 项', time: '14:35' })
    await call(mixed, 'write_todos', { todos: MIXED })
    await wait('items().length === 5')
    assert.equal(await evaluate('window.sameDocument'), true)

    // 3. A finished task keeps its plan. The progress line of the run is gone.
    await open(done)
    assert.deepEqual(await shown(), { items: DONE, count: '5/5 已完成', line: null, time: null })
    assert.equal(await evaluate("document.querySelectorAll('[aria-current=\"step\"]').length"), 0)
    await assertFits('done')

    // 4. Tasks without a plan look as before.
    await open(lineOnly)
    assert.deepEqual(await shown(), { items: [], count: null, line: '正在核对接口', time: '14:22' })
    assert.equal(await evaluate("!!byId('agent-todo-list')"), false)
    await open(bare)
    assert.equal(await evaluate("!!byId('todo-progress-card')"), false)

    // 5. 390px, dark: long steps wrap inside the card.
    await open(mixed, { phone: true, theme: 'dark' })
    assert.deepEqual((await shown()).items, MIXED)
    await assertCurrentStands('phone', '进行中')
    const narrow = await assertFits('phone')
    assert.ok(narrow[2] > wide[2] && narrow[1] >= 50 && narrow[0] <= 32, `long steps wrap, short ones stay on one line: ${q({ wide, narrow })}`)
    await open(done, { phone: true })
    assert.deepEqual(await shown(), { items: DONE, count: '5/5 已完成', line: null, time: null })
    await assertFits('phone done')

    // 6. English: every word that is not the worker's own is translated, the derived line included.
    await call(mixed, 'write_todos', { todos: plan(['completed', 'Read the code'], ['pending', 'Run the tests']) })
    await open(mixed, { locale: 'en' })
    const card364 = await evaluate("byId('todo-progress-card').innerText")
    assert.match(card364, /1\/2 done[\s\S]*1 of 2 to-dos done/)
    assert.doesNotMatch(await evaluate("byId('todo-progress-card').textContent"), /\p{Script=Han}/u)
    await call(mixed, 'write_todos', { todos: plan(['completed', 'Read the code'], ['in_progress', 'Run the tests']) })
    await wait("byId('todo-progress-text')?.textContent === 'Run the tests'")
    assert.equal(await evaluate("document.querySelector('.ic-agent-todo-now').textContent"), 'In progress')
    assert.deepEqual(await evaluate('pageErrors'), [])
  } finally {
    unwatch?.()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    core.dispose()
    removeTempRoot(root)
  }
})
