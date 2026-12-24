// @tier render @area merge todos
// IC_K273_CAPTURE=before|after takes matching screenshots. IC_K273_BASE_DIST selects the baseline build.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createOrchestrator, gitExec } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { observeInPage, settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const capture = process.env.IC_K273_CAPTURE || ''
assert.ok(['', 'before', 'after'].includes(capture))
const before = capture === 'before'
const phases = ['todo', 'queued', 'confirm', 'building', 'reviewing', 'merging', 'review', 'failed', 'done', 'closed']
const titles = ['绘制星空底图', '导入观测记录', '核对坐标', '生成离线索引', '检查图例', '同步星表', '查看预览', '导出图册', '标记北极星', '移除旧缓存']
const message = '星图索引生成失败，请核对以下观测批次。' + 'AtlasOfflineObservation'.repeat(15)
const markdown = [
  '先用 `git status` 检查工作区，再运行 `git  diff  --stat  HEAD~3  --  frontend/src/styles/app.css  src/core/orchestrator.mjs` 查看变更。',
  '', '- 保留 `git  log  --oneline  --graph  --  frontend/src/styles/app.css`', '',
  '| 命令 | 说明 |', '| --- | --- |', '| `node --test test/board-flight.test.mjs` | 单跑 |',
].join('\n')

async function seed(db, root, year) {
  const repoPath = join(root, 'atlas')
  mkdirSync(repoPath)
  const git = (...args) => gitExec(['-c', 'user.name=Atlas', '-c', 'user.email=dev@example.org', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repoPath, env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T10:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T10:00:00Z' },
  })
  await git('init', '-b', 'main')
  const lines = Array.from({ length: 112 }, (_, i) => `Observation ${i + 1}`)
  const commit = async title => {
    writeFileSync(join(repoPath, 'notes.md'), lines.join('\n') + '\n')
    await git('add', 'notes.md')
    await git('commit', '-m', title)
  }
  await commit('Observation log')
  lines.splice(104, 1, '- Polaris', 'Star atlas • ' + 'Northern hemisphere observations · '.repeat(8))
  await commit('Add Polaris and sky notes')

  db.updateSettings({ onboardingCompleted: true })
  const projectId = db.createProject({ name: 'Atlas', repoPath, mode: 'repo', autoDispatch: false }).id
  const topicId = db.createTopic({ projectId, title: '星图观测计划', autopilot: false }).id
  db.appendTopicMessage(topicId, { role: 'assistant', content: markdown })
  phases.forEach((phase, i) => db.createTodo({ id: phase, projectId, topicId, phase, title: titles[i] }))
  const target = db.createTopic({ projectId, title: '离线星图索引迁移与观测记录、备注、收藏位置的逐项核对和回滚预案（含手机与桌面）' })
  const lastRunAt = Date.UTC(year - 2, 11, 31, 15, 59, 42)
  const nextRunAt = Date.UTC(year + 2, 2, 9, 1)
  db.saveSchedule({ id: 'weekly', projectId, target: 'topic', topicId, frequency: 'weekly', weekday: 1, hour: 9,
    lastRunAt, nextRunAt, retryAt: nextRunAt, retryAfter: 'quota-recovered' })
  db.appendScheduleRun({ scheduleId: 'weekly', target: 'topic', targetId: topicId, at: lastRunAt, result: 'quota-wait', quotaBackoff: true })
  db.saveSchedule({ id: 'once', projectId, target: 'topic', topicId: target.id, frequency: 'once', runAtIso: `${year + 2}-03-09T09:00`,
    lastRunAt, nextRunAt, lastStatus: 'triggered', note: '核对桌面和移动端的离线索引生成日志 AtlasOfflineIndexBuildLogWithoutAnyBreakOpportunity' })
  // Keep the same order in both captures even when two inserts share a millisecond.
  db.db.prepare("UPDATE schedules SET created_at = ? WHERE id = 'once'").run(lastRunAt)
  return topicId
}

// Check actual line fragments, including the padding and border cloned at each break.
function bubbleProbe() {
  const bubble = document.querySelector('.ic-msg.assistant .ic-msg-bubble')
  const codes = [...bubble.querySelectorAll('code')]
  const styles = codes.map(el => getComputedStyle(el).whiteSpace)
  const saved = bubble.style.cssText
  let overflows = 0
  bubble.style.maxWidth = 'none'
  for (let w = 140; w <= 520; w++) {
    bubble.style.width = w + 'px'
    const right = bubble.getBoundingClientRect().right
    if ([...codes[1].getClientRects()].some(r => r.right > right + 0.5)) overflows++
  }
  bubble.style.cssText = saved
  return { styles, overflows }
}

function tableProbe() {
  const table = document.querySelector('.ic-sched-table')
  const scroll = table.parentElement
  const row = table.querySelector('[data-testid="schedule-row-once"]')
  const action = table.querySelector('td.ic-sched-actions')
  const overflow = el => el.scrollWidth - el.clientWidth
  const positions = [0, scroll.scrollWidth].map(left => {
    scroll.scrollLeft = left
    const btn = action.querySelector('button')
    const r = btn.getBoundingClientRect()
    return {
      gap: Math.round(scroll.getBoundingClientRect().right - action.getBoundingClientRect().right),
      hit: btn.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
    }
  })
  scroll.scrollLeft = 0
  const titled = [...table.querySelectorAll('.ic-sched-target-name, .ic-sched-note, td:nth-child(2) .ic-hint, td:nth-child(3) div, td:nth-child(4) div')]
  const recent = document.querySelector('.ic-sched-runs table')
  titled.push(...recent.querySelectorAll('td:nth-child(1), .ic-sched-target-name, td:nth-child(4)'))
  const controlsFit = [...table.querySelectorAll('.ic-switch, td.ic-sched-actions button')].every(control => {
    const cell = control.closest('td').getBoundingClientRect()
    const rect = control.getBoundingClientRect()
    return rect.left >= cell.left - 0.5 && rect.right <= cell.right + 0.5
  })
  return {
    controlsFit,
    page: overflow(table.closest('.ic-page-scroll')), scroll: overflow(scroll), runs: overflow(recent.parentElement),
    wrappers: document.querySelectorAll('.ic-sched-table-scroll').length,
    layout: getComputedStyle(table).tableLayout, header: getComputedStyle(table.tHead).display, positions,
    titles: titled.every(el => el.title && el.title === el.textContent),
    clamped: [...row.querySelectorAll('.ic-sched-target-name, .ic-sched-note')].map(el => getComputedStyle(el).webkitLineClamp),
    once: row.cells[1].querySelector('.ic-mono').textContent, next: row.cells[2].textContent,
    last: row.cells[3].firstChild.textContent, result: row.querySelector('.ic-sched-result').textContent,
    retry: table.querySelector('.ic-sched-retry').textContent, recent: recent.querySelector('td').textContent,
  }
}

function toastProbe() {
  const toast = document.querySelector('.ic-toast.error')
  if (!toast) return null
  const el = toast.querySelector('span')
  const close = toast.querySelector('button[aria-label]')
  const r = close.getBoundingClientRect()
  return {
    lines: Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)),
    clamped: el.scrollHeight > el.clientHeight, full: el.title === el.textContent,
    overflow: toast.scrollWidth - toast.clientWidth,
    closeHit: close.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
  }
}

renderTest('#273 调度、看板、提示条、行内代码与仓库差异 · Chromium', {
  skip: !binary && !capture && '未找到 Chromium 或 Chrome',
}, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k273-ui-')
  const runtime = createSessionRuntime({ dataDir: root, log: {}, adapter: { onUpdate: () => () => {} } })
  defer(() => runtime.close())
  const core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, startupRecovery: false, drainOnStartup: false })
  defer(() => core.dispose())
  await core.startupRecovery
  const year = Number(new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone: 'Asia/Shanghai' }).format())
  const topic = await seed(core.db, root, year)
  const dispatch = core.dispatchRpc
  core.dispatchRpc = (name, ...args) => {
    if (name === 'trigger-schedule') throw new Error(message)
    return dispatch(name, ...args)
  }
  const web = createStandaloneServer({ core, runtime, log: {}, webDistDir: before ? process.env.IC_K273_BASE_DIST : undefined })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const [debugPort] = await freePorts(1)
  const browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
  defer(() => stop(browser.proc))
  defer(killOnAbort(signal, () => [browser.proc]))
  const page = await openPage(debugPort)
  defer(() => page.close())
  const { send, evaluate } = page
  const wait = expr => waitFor(() => evaluate(`Boolean(${expr})`), 12000, expr)
  const click = selector => evaluate(`q('${selector}').click()`)
  const tab = async label => {
    const target = `[...document.querySelectorAll('button.ic-tab-btn')].find(el => el.textContent.startsWith(${JSON.stringify(label)}))`
    await wait(target)
    await evaluate(`${target}.click()`)
  }
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('infinite-code:locale', new URLSearchParams(location.search).get('lang'))
    localStorage.setItem('infinite-code:board-todo-scheduled-collapsed', '1')
    window.q = selector => document.querySelector(selector)
    window.errors = []
    addEventListener('error', e => errors.push(e.message))
    addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
  ` })
  const report = []
  for (const [lang, theme, width] of [['zh', 'light', 1680], ['en', 'dark', 1440], ['zh', 'dark', 390], ['en', 'light', 390]]) {
    const dict = lang === 'zh' ? zh : en
    const mobile = width <= 860
    const height = mobile ? 844 : 960
    const resize = vw => send('Emulation.setDeviceMetricsOverride', { width: vw, height, deviceScaleFactor: 1, mobile })
    const scene = { lang, theme, width, height, shots: [] }
    report.push(scene)
    const shot = async (name, selector, maxHeight = height) => {
      if (!capture) return
      await settleFrames(evaluate, 2)
      const rect = await evaluate(`q('${selector}').getBoundingClientRect().toJSON()`)
      const vw = await evaluate('innerWidth')
      const clip = { x: Math.max(0, rect.x), y: Math.max(0, rect.y), width: Math.min(vw - rect.x, rect.width),
        height: Math.min(height - rect.y, rect.height, maxHeight), scale: mobile ? 2 : 1.25 }
      if (name === 'bubble') Object.assign(clip, { x: rect.x - 8, y: rect.y - 4, width: rect.width + 16, height: 252 })
      if (name === 'toast') Object.assign(clip, { x: Math.max(0, vw - 452), y: mobile ? 0 : height - 296, width: Math.min(452, vw), height: 296 })
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip })
      const folder = evidenceOut('k273-ui')
      mkdirSync(folder, { recursive: true })
      const filename = `${capture}-${name}-${lang}-${theme}-${vw}.png`
      writeFileSync(join(folder, filename), Buffer.from(data, 'base64'))
      scene.shots.push(filename)
    }
    await resize(width)
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=${theme}&lang=${lang}&welcome=0&topic=${topic}` })
    await wait(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${lang}') && innerWidth === ${width} && q('.ic-shell[data-ic-ready="true"] .ic-msg.assistant code')`)
    await evaluate('document.fonts.ready.then(() => true)')
    await waitCssSettled(evaluate, '.ic-msg.assistant .ic-msg-bubble')
    scene.bubble = await evaluate(`(${bubbleProbe})()`)
    await shot('bubble', '.ic-msg.assistant .ic-msg-bubble')
    if (!before) assert.deepEqual(scene.bubble, { styles: ['nowrap', 'break-spaces', 'normal', 'nowrap'], overflows: 0 })

    if (mobile) {
      // #372 A phone opens ?topic= on the chat; the board is one step back.
      await click('[data-testid="chat-back"]')
      await wait(`!!q('[data-testid="phone-board"]')`)
      await click('[data-testid="phone-board"]')
    }
    await waitCssSettled(evaluate, '.ic-kanban-grid', { extraExpr: `document.querySelectorAll('.ic-todo-card[data-flip-id]').length === ${phases.length}` })
    scene.board = await evaluate(`${JSON.stringify(phases)}.map(id => {
      const head = q('[data-flip-id="' + id + '"] .ic-todo-card-head')
      const orb = head.querySelector('.ic-card-orb')
      return { id, badge: head.querySelector('.ic-todo-card-phase')?.textContent || null,
        orbGap: orb && Math.round(head.getBoundingClientRect().right - orb.getBoundingClientRect().right) }
    })`)
    await shot('board', '.ic-board-pane', 660)
    for (const { id, badge, orbGap } of scene.board) {
      assert.equal(badge, dict[id === 'done' ? 'phase.completed' : 'phase.' + id], id)
      if (['building', 'reviewing', 'merging'].includes(id)) assert.equal(orbGap, 0, id)
    }

    await tab(dict['workbench.repositoryReadOnly'])
    await tab(dict['repo.history'])
    await wait(`document.querySelectorAll('.ic-repo-tree .ic-nav-item').length === 2`)
    await click('.ic-repo-tree .ic-nav-item')
    await waitCssSettled(evaluate, '.ic-repo-viewer .ic-diff-pre')
    if (mobile) await evaluate(`q('.ic-repo-viewer').scrollTop = q('.ic-repo-viewer .ic-code-pre').offsetHeight + 16`)
    await shot('diff', '.ic-repo-viewer', 650)
    const toggle = '[data-testid="repo-diff-wrap"]'
    scene.diff = await evaluate(`[...document.querySelectorAll('.ic-diff-row.del, .ic-diff-row.add')].slice(0, 2).map(row => [...row.children].map(el => el.textContent))`)
    if (!before) {
      assert.deepEqual(scene.diff, [['105', '', '-', 'Observation 105'], ['', '105', '+', '- Polaris']])
      assert.equal(await evaluate(`q('.ic-diff-meta').open`), false)
      for (const [i, wrap] of [true, false, true].entries()) {
        if (i) await click(toggle)
        const flag = wrap ? '1' : '0'
        await wait(`q('.ic-repo-viewer .ic-diff-body').dataset.wrap === '${flag}' && q('${toggle}').getAttribute('aria-pressed') === '${wrap}'`)
        assert.equal(await evaluate(`q('.ic-diff-rows').scrollWidth > q('.ic-diff-rows').clientWidth`), !wrap)
        assert.equal(await evaluate(`q('.ic-repo-viewer').scrollWidth > q('.ic-repo-viewer').clientWidth`), false)
        if (i) assert.equal(await evaluate(`localStorage.getItem('infinite-code:diff-wrap')`), flag)
      }
    }

    await click(`button[aria-label="${dict['nav.schedules']}"]`)
    await waitCssSettled(evaluate, '.ic-sched-table', { extraExpr: `q('.ic-sched-runs td')` })
    for (const vw of mobile ? [320, 360, width] : [width, 1024]) {
      await resize(vw)
      await waitCssSettled(evaluate, '.ic-sched-table', { extraExpr: `innerWidth === ${vw}` })
      const p = await evaluate(`(${tableProbe})()`)
      scene[vw] = p
      if (vw === width || vw === 1024) await shot('schedule', '.ic-page-scroll', 730)
      if (before) {
        assert.equal(p.wrappers, 0)
        continue
      }
      const at = JSON.stringify(p)
      assert.equal(p.wrappers, 2)
      assert.equal(p.page, 0, at)
      assert.ok(p.controlsFit, at)
      assert.ok(p.titles, at)
      assert.deepEqual(p.clamped, ['2', '2'])
      assert.ok(p.once.includes(p.next) && p.next.includes(year + 2) && !p.once.includes('T'), at)
      assert.ok(p.last.includes(year - 2) && p.retry.includes(year + 2) && p.recent.includes('23:59:42') && p.recent.includes(year - 2), at)
      assert.equal(p.result, dict['schedule.statusTriggered'])
      if (mobile) {
        assert.equal(p.header, 'none')
        assert.equal(p.scroll + p.runs, 0, at)
      } else {
        assert.equal(p.layout, 'fixed')
        if (vw === 1024) assert.ok(p.scroll > 0, at)
        for (const { gap, hit } of p.positions) assert.ok(Math.abs(gap) <= 1 && hit, at)
      }
    }

    const { ok, data } = await observeInPage(evaluate, {
      triggerExpr: `q('td.ic-sched-actions button').click()`,
      readyExpr: `q('.ic-toast.error span')?.textContent === ${JSON.stringify(message)}`,
      captureExpr: `(${toastProbe})()`,
    })
    scene.toast = data
    assert.ok(ok)
    if (capture) {
      await waitCssSettled(evaluate, '.ic-toast.error')
      await shot('toast', '.ic-toast.error')
      await click('.ic-toast.error button[aria-label]')
      await wait(`!q('.ic-toast.error')`)
    }
    if (!before) assert.deepEqual(data, { lines: 4, clamped: true, full: true, overflow: 0, closeHit: true })
    if (!before) {
      await click('[data-testid="btn-edit-schedule-once"]')
      await waitCssSettled(evaluate, '[data-testid="schedule-modal"]')
      assert.equal(await evaluate(`q('[data-testid="schedule-modal"] input.ic-mono').value`), `${year + 2}-03-09 09:00`)
      await click('[data-testid="schedule-modal"] .ic-modal-head button')
      await wait(`!q('[data-testid="schedule-modal"]')`)
    }
    assert.deepEqual(await evaluate('errors'), [])
  }
  if (capture) writeFileSync(join(evidenceOut('k273-ui'), capture + '.json'), JSON.stringify(report, null, 2) + '\n')
})
