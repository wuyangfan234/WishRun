// @tier render @area board
// IC_K39_EVIDENCE=1 node --test test/k39-done-lane-cap.test.mjs also records the actual board.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { DONE_LANE_PAGE_SIZE, DONE_WINDOW_MS } from '../frontend/src/lib/board-view.js'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const binary = findChromium()
const evidence = process.env.IC_K39_EVIDENCE === '1' && evidenceOut('k39-done-lane-cap')

// 120 recent + 80 older on the kernel's first page. Another 40 older cards require a real get-state.
function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createTopic({ title: '版本回归', autopilot: false })
    const stamp = db.db.prepare('UPDATE todos SET created_at = ?, updated_at = ?, lane_entered_at = ? WHERE id = ?')
    const now = Date.now()
    for (const [projectId, name, age] of [['past', '历史版本', DONE_WINDOW_MS], ['recent', '工作台', 0]]) {
      db.createProject({ id: projectId, name, autoDispatch: false })
      for (let n = 1; n <= 120; n++) {
        const id = projectId + n
        const time = now - age - (121 - n) * 60000
        db.createTodo({ id, projectId, title: '回归检查 · 用例 ' + n, phase: n % 10 ? 'done' : 'closed' })
        stamp.run(time, time, time, id)
      }
    }
    for (let n = 1; n <= 51; n++) db.createTodo({ projectId: 'recent', title: '待验证 · 用例 ' + n })
  } finally {
    db.close()
  }
}

renderTest('#38 已完成按窗口展开，切换视图重置，内核分页独立', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async signal => {
  assert.equal(DONE_LANE_PAGE_SIZE, 50)
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k39-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    seed(join(root, 'data'))
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    const { page: connected, product } = await waitFor(async () => {
      const candidate = await openPage(debugPort)
      try {
        const version = await candidate.send('Browser.getVersion')
        return { page: candidate, product: version.product }
      } catch (err) {
        candidate.close()
        throw err
      }
    }, 35000, 'cdp')
    page = connected
    const { evaluate, send } = page
    const report = { browser: product, kernel: 'main.mjs --no-engine', checks: [] }
    const byId = id => `document.querySelector('[data-testid="${id}"]')`
    const click = id => evaluate(`${byId(id)}.click()`)
    const more = 'lane-done-show-more'
    const load = 'lane-done-load-more'
    const toggle = 'lane-done-window-toggle'
    const open = async (width, height, theme) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
      await send('Page.navigate', { url: kernel.base + '/?theme=' + theme + '&welcome=0' })
      await waitFor(() => evaluate(`!!document.querySelector('.ic-shell[data-ic-ready="true"]') && document.documentElement.dataset.theme === '${theme}' && !!${byId(width === 390 ? 'phone-board' : 'lane-done')}`), 'board')
      if (width === 390) await click('phone-board')
    }
    const check = async (step, count, rendered, server = 0, capture = false) => {
      const row = await waitFor(() => evaluate(`(() => {
        const cards = [...document.querySelectorAll('[data-lane="done"]')]
        const count = Number(${byId('lane-count-done')}?.textContent)
        if (count !== ${count} || cards.length !== ${rendered}) return null
        const local = ${byId(more)}, remote = ${byId(load)}
        return { width: innerWidth, window: ${byId(toggle)}.textContent, count, rendered: cards.length,
          first: cards[0]?.dataset.flipId, last: cards.at(-1)?.dataset.flipId,
          local: local?.textContent ?? null, server: remote?.textContent ?? null, serverDisabled: remote?.disabled ?? null }
      })()`), step)
      assert.equal(row.local, count > rendered ? `查看更多（还有 ${count - rendered} 条）` : null, step)
      assert.equal(row.server, server ? `加载更多（还有 ${server} 张）` : null, step)
      assert.equal(row.serverDisabled, server ? count > rendered : null, step)
      if (capture) {
        const visible = await evaluate(`(async () => {
          const lane = ${byId('lane-done')}
          lane.querySelector('.ic-kanban-col-body').lastElementChild.scrollIntoView({block: 'end', behavior: 'instant'})
          await document.fonts.ready
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
          const button = ${byId(more)}
          const b = button.getBoundingClientRect()
          return b.left >= 0 && b.right <= innerWidth && b.bottom <= innerHeight && b.top >= 0 &&
            button.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
        })()`)
        assert.ok(visible, step + ' 展开按钮可见且可点击')
        if (evidence) {
          mkdirSync(evidence, { recursive: true })
          row.file = step + '-' + row.width + '.png'
          const { data } = await send('Page.captureScreenshot', { format: 'png' })
          writeFileSync(join(evidence, row.file), Buffer.from(data, 'base64'))
        }
      }
      report.checks.push({ step, ...row })
      return row
    }

    await open(1440, 900, 'light')
    const initial = await check('initial', 120, 50, 0, true)
    assert.deepEqual([initial.first, initial.last], ['recent120', 'recent71'])
    assert.equal(await evaluate(`document.querySelectorAll('[data-lane="todo"]').length`), 51)
    await click(more)
    assert.equal((await check('expanded', 120, 100, 0, true)).last, 'recent21')
    await click('lane-fold-done')
    assert.equal(await evaluate(`${byId('lane-rail-done')}.querySelector('.ic-count-pill').textContent`), '120')
    await click('lane-rail-done')
    await check('reopened', 120, 100)
    await click(more)
    assert.equal((await check('complete', 120, 120)).last, 'recent1')
    await click(toggle)
    await check('both', 200, 50, 40, true)
    await click('topbar-locale')
    assert.equal(await evaluate(`${byId(more)}.textContent`), 'Show more (150 left)')
    assert.equal(await evaluate(`${byId(load)}.textContent`), 'Load more (40 left)')
    assert.match(await evaluate(`${byId(load)}.title`), /server/)
    await click('topbar-locale')
    await click(load) // disabled while there are local rows
    for (const n of [100, 150, 200]) {
      await click(more)
      await check('all-' + n, 200, n, 40)
    }
    await click(load)
    await check('server-page', 240, 200)
    await click(more)
    await check('server-complete', 240, 240)
    await click(toggle)
    await check('week', 120, 50)
    await click(more)
    await evaluate(`document.querySelector('.ic-nav-item:not(.active):not(.ic-topic-row) .ic-nav-item-label').click()`)
    await check('project-context', 120, 50)
    await evaluate(`[...document.querySelectorAll('.ic-nav-item-label')].find(e => e.textContent === '工作台').click()`)
    await click(more)
    await click('board-scope-project')
    await check('project-scope', 120, 50)
    await click(more)
    await click('board-scope-all')
    await check('all-projects', 120, 50)
    await click('btn-board-filter')
    for (const [filter, value] of [['stage', 'done'], ['kind', 'code'], ['agent', 'none']]) {
      await click(more)
      await evaluate(`(() => {
        const el = ${byId('select-filter-' + filter)}
        el.value = '${value}'
        el.dispatchEvent(new Event('change', { bubbles: true }))
      })()`)
      await check('filter-' + filter, 108, 50)
    }
    await click(more)
    await click('btn-board-filter-reset')
    await check('reset-filters', 120, 50)
    await click('btn-board-filter')
    await open(390, 844, 'dark')
    await check('phone', 120, 50, 0, true)
    await click(more)
    await check('phone-expanded', 120, 100)
    if (evidence) writeFileSync(join(evidence, 'render-report.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
