// @tier render @area shell
// IC_SIDEBAR_EVIDENCE=1 node --test test/mobile-sidebar.test.mjs saves the measured release build.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openCoreDb } from '../src/core/db.mjs'
import { TOPIC_PAGE_STEP } from '../frontend/src/lib/state-view.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { evidenceOut, REPO_ROOT } from './helpers/evidence-out.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_SIDEBAR_EVIDENCE === '1' && evidenceOut('k109-mobile-sidebar')
const total = TOPIC_PAGE_STEP + 6

function seed(root) {
  const db = openCoreDb({ dataDir: join(root, 'data') })
  try {
    db.updateSettings({ onboardingCompleted: true })
    for (let i = 1; i <= 10; i++) db.createProject({ id: 'atlas' + i, name: '星图手册 ' + i, autoDispatch: false })
    db.createTopic({ id: 'archive', title: '旧版星图' })
    db.setTopicArchived('archive', true)
    const titles = ['月相日历', '星座搜索', '观测地点', '离线收藏', '夜间模式', '导出观测笔记']
    for (let i = 1; i < total; i++) {
      db.createTopic({ title: titles[i % titles.length] + ' · ' + i, projectId: 'atlas' + (i % 10 + 1), autopilot: i % 3 === 0 })
    }
    // Exercise real truncation even with narrow CJK fallback glyphs in headless Linux.
    db.createTopic({ id: 'long', title: '为星图手册设计适合夜间观测的低亮度配色方案 · Star atlas night mode and contrast review' })
    db.setTopicPinned('long', true)
    // Keep the order stable when several rows are created in one millisecond.
    db.db.prepare('UPDATE projects SET updated_at = ? + rowid WHERE system_key IS NULL').run(Date.now() - 1000)
    db.db.prepare('UPDATE topics SET updated_at = ? + rowid').run(Date.now() - 1000)
  } finally {
    db.close()
  }
}

// Runs in Chromium. Count only whole rows inside the list, clear of both the header and the footer.
function measure() {
  const drawer = document.querySelector('.ic-sidebar')
  const find = selector => drawer.querySelector(selector)
  const rect = selector => find(selector).getBoundingClientRect()
  const list = find('[data-testid=topic-list]')
  const box = list.getBoundingClientRect()
  const foot = rect('.ic-sb-foot')
  const scope = rect('.ic-topic-section-head')
  const rows = [...list.querySelectorAll('.ic-topic-row')]
  const label = rows[0].querySelector('.ic-nav-item-label')
  const visible = rows.filter(row => {
    const r = row.getBoundingClientRect()
    return r.top >= Math.max(scope.bottom, box.top) && r.bottom <= Math.min(foot.top, box.bottom) &&
      row.contains(document.elementFromPoint(r.x + 20, r.y + r.height / 2))
  })
  const target = el => {
    const r = el.getBoundingClientRect()
    return { name: el.ariaLabel, title: el.title, width: r.width, height: r.height,
      hit: el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }
  }
  const result = {
    width: drawer.getBoundingClientRect().width, height: drawer.offsetHeight,
    header: rect('.ic-sb-head').height + rect('.ic-sb-top').height,
    projects: rect('.ic-sb-section--projects').height, footer: foot.height, list: box.height,
    visible: visible.length, firstVisible: visible[0] === rows[0], scroll: getComputedStyle(list).overflowY,
    ellipsis: label.clientWidth > 0 && label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow === 'ellipsis',
    overflow: [drawer, list, find('.ic-topic-section-head'), find('.ic-sb-foot')].some(el => el.scrollWidth > el.clientWidth),
    oneLine: rect('.ic-topic-scope').left >= rect('.ic-topic-section-head > span').right,
    nav: [...drawer.querySelectorAll('.ic-sb-foot .ic-rail-btn')].map(target),
  }
  // Exercise the optional #108 grid slot without checking for a release or opening an external site.
  const nav = find('.ic-sb-foot')
  const existing = nav.querySelector('.ic-sb-update')
  const link = existing || document.createElement('a')
  if (!existing) {
    link.className = 'ic-sb-row ic-sb-update'
    link.href = '#update'
    link.innerHTML = '<span class="ic-sb-label">New version v99.10.0</span>'
    nav.lastElementChild.before(link)
  }
  const entries = [...nav.querySelectorAll('.ic-sb-row')].map(target)
  result.withUpdate = { fixture: !existing, height: nav.offsetHeight, entries: entries.length,
    reachable: entries.every(n => n.hit && n.width >= 40 && n.height >= 40) && nav.scrollWidth <= nav.clientWidth }
  if (!existing) link.remove()
  return result
}

renderTest('#109 手机抽屉优先展示话题，项目可折叠，分页与全部导航可触达', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 90000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-sidebar-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    seed(root)
    kernel = startKernel({ repo: REPO_ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    const report = { browser: (await send('Browser.getVersion')).product, projects: 10, liveTopics: total, desktop: [], phones: [] }
    const wait = expr => waitFor(() => evaluate(expr), expr)
    const capture = async name => {
      if (!evidence) return
      await wait("!document.querySelector('.ic-toast')")
      mkdirSync(evidence, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, name + '.png'), Buffer.from(data, 'base64'))
    }
    const size = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile: width <= 860, deviceScaleFactor: 1,
    })
    const tap = async selector => {
      const point = await wait(`(() => {
        const el = document.querySelector('${selector}')
        if (!el?.offsetHeight) return false
        const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
        return el.contains(document.elementFromPoint(x, y)) && { x, y }
      })()`)
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    const open = async () => {
      await wait("document.querySelector('.ic-sidebar')?.getBoundingClientRect().right <= 0")
      await tap('.ic-mobile-menu-btn')
      await wait("document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0")
    }
    const scrollEnd = selector => evaluate(`(() => {
      const list = document.querySelector('${selector}')
      list.scrollTop = list.scrollHeight
      const last = list.lastElementChild, r = last.getBoundingClientRect()
      return { scrollTop: list.scrollTop, count: list.children.length, last: last.querySelector('.ic-nav-item-label').textContent,
        reachable: r.bottom <= list.getBoundingClientRect().bottom &&
          last.contains(document.elementFromPoint(r.x + 25, r.y + r.height / 2)) }
    })()`)
    if (!evidence) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await size(1440, 900)
    await send('Page.navigate', { url: kernel.base + '/?theme=light' })
    await wait("!!document.querySelector('[data-testid=topic-row-long]')")
    for (const width of [252, 68]) {
      await wait(`document.querySelector('.ic-sidebar').getBoundingClientRect().width === ${width}`)
      await capture('desktop-' + width)
      const rail = await evaluate("document.querySelector('.ic-sidebar').dataset.rail === 'true'")
      assert.equal(rail, width === 68)
      report.desktop.push({ viewport: '1440×900', width, rail })
      await evaluate("document.querySelector('.ic-sb-toggle').click()")
    }
    await size(861, 900)
    await wait("document.querySelector('.ic-sidebar').offsetWidth === 252 && !document.querySelector('.ic-sb-project-toggle')")
    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    for (const [width, height, locale] of [[390, 844, 'zh'], [375, 667, 'zh'], [360, 740, 'en'], [320, 640, 'en'], [860, 480, 'zh']]) {
      await size(width, height)
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}')`)
      const url = kernel.base + '/?theme=' + (locale === 'zh' ? 'light' : 'dark') + '&width=' + width
      await send('Page.navigate', { url })
      await wait(`location.href === '${url}' && document.documentElement.lang.startsWith('${locale}') &&
        !!document.querySelector('[data-testid=topic-load-more]')`)
      await open()
      const row = { viewport: width + '×' + height, locale, ...await evaluate('(' + measure + ')()') }
      report.phones.push(row)
      await capture('drawer-' + width)
      const where = JSON.stringify(row)
      assert.ok(row.header <= 90 && row.projects <= 50 && row.footer <= 100, where)
      assert.ok(row.width <= Math.min(320, width * 0.86) + 0.1 && row.height === height, where)
      assert.ok(row.visible >= 4 && row.firstVisible && row.ellipsis && !row.overflow && row.oneLine, where)
      assert.match(row.scroll, /^(auto|scroll)$/)
      const messages = locale === 'zh' ? zh : en
      const names = ['workbench', 'agents', 'schedules', 'knowledge', 'quota', 'settings'].map(id => messages['nav.' + id])
      assert.deepEqual(row.nav.map(n => n.name), names)
      assert.ok(row.nav.every(n => n.hit && n.width >= 40 && n.height >= 40 && n.name === n.title), where)
      assert.ok(row.withUpdate.entries === 7 && row.withUpdate.height <= 100 && row.withUpdate.reachable, where)
      // Repeat the complete touch sequence on the shorter phone for the evidence run.
      if (width === 390 || (evidence && width === 375)) {
        await tap('.ic-sb-project-toggle')
        await wait("document.querySelector('.ic-sb-project-toggle').ariaExpanded === 'true'")
        await tap('#sidebar-projects .ic-hover-action')
        await wait("!!document.querySelector('[data-testid=project-mode-badge]')")
        await tap('.ic-modal-head button')
        await wait("!document.querySelector('[data-testid=project-mode-badge]')")
        await capture('projects-' + width)
        const project = await scrollEnd('#sidebar-projects')
        assert.ok(project.reachable && project.scrollTop > 0 && project.count === 10)
        await tap('#sidebar-projects .ic-nav-item:last-child .ic-nav-item-label')
        await open()
        row.selectedProject = await evaluate("document.querySelector('.ic-sb-project-toggle .ic-sb-label').textContent")
        assert.equal(row.selectedProject, project.last)
        assert.equal(await evaluate("document.querySelector('#sidebar-projects').offsetHeight"), 0)

        await tap('[data-testid=topic-scope-project]')
        await wait("document.querySelector('[data-testid=topic-list]').dataset.topicScope === 'project'")
        await tap('[data-testid=topic-scope-all]')
        await wait("document.querySelectorAll('.ic-topic-row').length === " + TOPIC_PAGE_STEP)
        await tap('[data-testid=topic-show-archived]')
        await wait("!!document.querySelector('[data-testid=topic-restore-archive]')")
        await tap('[data-testid=topic-show-archived]')
        await wait("!document.querySelector('[data-testid=topic-restore-archive]')")
        // #244 Minimal mobile rows: no lightning bolt or inline assign/unassigned chrome; unpinned rows hide pin;
        // pinned row keeps filled pin button + single `⋯` menu trigger for delete, pin, assign, autopilot & locator.
        assert.equal(await evaluate("document.querySelectorAll('.ic-sidebar .ic-topic-auto, .ic-sidebar .ic-topic-assign-btn, .ic-sidebar .ic-topic-unassigned').length"), 0)
        assert.equal(await evaluate("[...document.querySelectorAll('.ic-sidebar .ic-topic-row:not(.is-pinned) .ic-topic-pin')].filter(el => el.offsetHeight > 0).length"), 0)
        await tap('[data-testid=topic-more-long]')
        await wait("!!document.querySelector('[data-testid=topic-ctx-delete]')")
        await tap('[data-testid=topic-ctx-delete]')
        await tap('[data-testid=confirm-delete-topic-cancel]')
        await tap('[data-testid=topic-pin-long]')
        await wait("document.querySelector('[data-testid=topic-row-long]')?.dataset.topicPinned === 'false' && document.querySelector('[data-testid=topic-pin-long]')?.offsetHeight === 0")
        await tap('[data-testid=topic-more-long]')
        await wait("!!document.querySelector('[data-testid=topic-ctx-pin]')")
        await tap('[data-testid=topic-ctx-pin]')
        await wait("document.querySelector('[data-testid=topic-pin-long]')?.ariaPressed === 'true' && document.querySelector('[data-testid=topic-pin-long]')?.offsetHeight >= 40")
        await tap('[data-testid=topic-more-long]')
        await wait("!!document.querySelector('[data-testid=topic-ctx-assign]')")
        await tap('[data-testid=topic-ctx-assign]')
        await wait("!!document.querySelector('[data-testid=topic-assign-atlas10]')")
        await tap('[data-testid=topic-assign-atlas10]')
        await wait("document.querySelector('[data-testid=topic-row-long]')?.dataset.topicOwner === 'project'")
        await tap('[data-testid=topic-more-long]')
        await wait("!!document.querySelector('[data-testid=topic-ctx-assign]')")
        await tap('[data-testid=topic-ctx-assign]')
        await wait("!!document.querySelector('[data-testid=topic-assign-clear]')")
        await evaluate("document.querySelector('[data-testid=topic-assign-clear]').scrollIntoView({block: 'nearest'})")
        await tap('[data-testid=topic-assign-clear]')
        await wait("document.querySelector('[data-testid=topic-row-long]')?.dataset.topicOwner === 'unassigned'")

        row.more = await scrollEnd('[data-testid=topic-list]')
        assert.ok(row.more.reachable && row.more.scrollTop > 0)
        await tap('[data-testid=topic-load-more]')
        await wait("document.querySelectorAll('.ic-topic-row').length === " + total)
        row.end = await scrollEnd('[data-testid=topic-list]')
        assert.ok(row.end.reachable && row.end.count === total && row.end.scrollTop > row.more.scrollTop)
        await capture('end-' + width)
        await tap('[data-testid=topic-list] .ic-topic-row:last-child .ic-nav-item-label')
        await open()
        assert.equal(await evaluate("document.querySelector('.ic-topic-row.active .ic-nav-item-label')?.textContent"), row.end.last)

        row.visited = []
        for (const name of [...names.slice(1), names[0]]) {
          await tap(`.ic-sb-foot [aria-label="${name}"]`)
          await wait(name === names[0] ? "!!document.querySelector('.ic-workbench-shell')" :
            `document.querySelector('.ic-main .ic-page-title')?.textContent === '${name}'`)
          await open()
          const active = await evaluate("document.querySelector('.ic-sb-foot .active[aria-current=page]')?.ariaLabel")
          assert.equal(active, name)
          row.visited.push(active)
        }
      }
      await tap('[data-testid=sidebar-new-btn]')
      await wait("document.querySelectorAll('[data-testid=sidebar-new-menu] [role=menuitem]').length === 5")
      await tap('[data-testid=sidebar-new-btn]')
      await tap('.ic-sb-head button')
      await wait("!document.querySelector('.ic-sidebar.open')")
    }
    if (evidence) writeFileSync(join(evidence, 'render-report.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
