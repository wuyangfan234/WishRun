// @tier render @area cards merge
// #350 Real render of the Wish Desk as list plus details: 14 rows on one screen, nothing overflows between a phone and a
// wide desktop, the footer stays in place, every gate of the task drawer is decided there, handling a card brings up the
// next one, the keyboard and the input method keep working, and every counter reads the same cards.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { armInPageObserver, createDeferredGate, settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { DESKTOP_MOUSE_ARGS, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const q = JSON.stringify
const shots = process.env.IC_K350_EVIDENCE ? evidenceOut('k350-visual') : ''
const notesShots = process.env.IC_K351_EVIDENCE ? evidenceOut('k351-visual') : ''
for (const dir of [shots, notesShots]) if (dir) mkdirSync(dir, { recursive: true })

// Everything a person can press inside the shown part of the desk, with its size.
const PRESSABLE = `[...byId('card-deck-stage').querySelectorAll('button, input, textarea')]
  .filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
  .map(el => { const r = el.getBoundingClientRect(); return { id: el.dataset.testid || el.className, w: Math.round(r.width), h: Math.round(r.height) } })`
// Elements that stick out of the desk, or out of a box that would cut them off or scroll sideways.
const OVERFLOW = `(() => {
  const stage = byId('card-deck-stage'), box = stage.getBoundingClientRect(), bad = []
  if (document.documentElement.scrollWidth > innerWidth) bad.push('page')
  for (const el of stage.querySelectorAll('*')) {
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height || el.closest('svg')) continue
    if (r.right > box.right + 1 || r.left < box.left - 1) bad.push('out:' + (el.dataset.testid || el.className))
    const cs = getComputedStyle(el)
    if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'visible' && cs.textOverflow !== 'ellipsis') bad.push('scroll:' + (el.dataset.testid || el.className))
  }
  return bad
})()`
// Rows of the list that are completely inside its visible part.
const VISIBLE_ROWS = `(() => {
  const list = byId('deck-list').getBoundingClientRect()
  return [...document.querySelectorAll('.ic-deck-row')].filter(el => {
    const r = el.getBoundingClientRect()
    return r.top >= list.top - 0.5 && r.bottom <= Math.min(list.bottom, innerHeight) + 0.5
  }).length
})()`

const PAGE_SETUP = `
  localStorage.setItem('infinite-code:locale', 'zh')
  window.pageErrors = []
  addEventListener('error', e => pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
  window.byId = id => document.querySelector('[data-testid="' + id + '"]')
  window.shown = () => byId('deck-active-card')?.dataset.cardId || ''
  window.waitPaint = async n => { while (n-- > 0) await new Promise(requestAnimationFrame) }
`

// Registers a test with one kernel, one page and the helpers it needs. Chromium starts inside the renderTest callback, so
// nothing here can launch it without the render lock. The engine accepts a prompt and never answers.
function deskTest(name, body, { extraArgs } = {}) {
  renderTest(name, { skip: !binary && '未找到 Chromium 或 Chrome', timeout: 90000 }, async (signal, t) => {
    const [debugPort] = await freePorts(1)
    const root = makeTempRoot('ic-k350-')
    let web, browser, page
    const runtime = createSessionRuntime({
      dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
      adapter: {
        onUpdate: () => () => {},
        async createSession({ sessionId }) { return { sessionId } },
        prompt: () => new Promise(() => {}),
        async cancel() {},
      },
    })
    const core = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      await core.orchestrator.startupRecovery
      core.db.updateSettings({ onboardingCompleted: true })
      web = createStandaloneServer({ core, runtime })
      const { port } = await web.listen(0)
      browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome'), extraArgs })
      page = await openPage(debugPort)
      const { evaluate, send } = page
      const wait = expr => waitFor(() => evaluate(expr), expr)
      await send('Page.enable')
      await send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SETUP })
      const ctx = {
        t, root, core, runtime, page, evaluate, send, wait,
        // Another tab of the same browser, on the same workbench.
        openTab: async query => {
          const tab = await openPage(debugPort, { newTab: true })
          await tab.send('Page.enable')
          await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SETUP })
          await tab.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })
          await tab.send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&${query}` })
          const waitTab = expr => waitFor(() => tab.evaluate(expr), expr)
          await waitTab("document.readyState === 'complete' && !!byId('approval-inbox-btn')")
          return { ...tab, wait: waitTab }
        },
        size: (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, mobile: width < 700, deviceScaleFactor: 1 }),
        open: async query => {
          await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&${query}` })
          await wait("document.readyState === 'complete' && !!byId('approval-inbox-btn')")
        },
        settle: async (selector = '[data-testid="card-deck-stage"]') => {
          await waitCssSettled(evaluate, selector)
          await settleFrames(evaluate)
        },
        click: async id => {
          await wait(`!!byId(${q(id)}) && !byId(${q(id)}).disabled`)
          await evaluate(`byId(${q(id)}).click()`)
        },
        // Real keys go to the focused element: put the focus on this one and see it there first.
        focus: id => wait(`(() => { const el = byId(${q(id)}); el?.focus(); return !!el && document.activeElement === el })()`),
        // A real key press; `text` is what it types.
        press: async (key, { code = key, vk = 0, text = '', modifiers = 0 } = {}) => {
          const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }
          await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) })
          await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
        },
        shot: async (name, dir = shots) => {
          if (!dir) return
          const { data } = await send('Page.captureScreenshot', { format: 'png' })
          writeFileSync(join(dir, `${name}.png`), Buffer.from(data, 'base64'))
        },
      }
      await body(ctx)
      assert.deepEqual(await evaluate('pageErrors'), [])
    } catch (err) {
      if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 900)').catch(() => ''))
      throw err
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await web?.close()
      await core.dispose()
      runtime.close()
      removeTempRoot(root)
    }
  })
}

const twoQuestions = [
  {
    id: 'split', prompt: '离线包按什么切分？', why: '决定首次下载大小和更新频率',
    options: [
      { id: 'city', label: '按城市切分', pro: '首包小，更新只影响一个城市', con: '跨城路线要拼两个包', recommended: true },
      { id: 'grid', label: '按网格切分', pro: '跨城无缝，边界不会断开', con: '包的数量多，清理规则复杂' },
      { id: 'all', label: '整包下发', pro: '实现最简单', con: '首包超过 1.2 GB，弱网下很难下完' },
    ],
  },
  { id: 'old', prompt: '旧收藏数据怎么处理？', options: [{ id: 'keep', label: '保留并迁移' }, { id: 'drop', label: '清空重建' }] },
]

deskTest('#350 真渲染：布局 B 在 390～1440 宽度下一屏 14 条、无横向溢出、底栏固定、按钮够大', async ({ t, core, evaluate, send, wait, size, open, settle, shot }) => {
  const { db } = core
  const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
  const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
  // Written out of order on purpose: the list sorts them.
  const at = (id, minutes) => db.db.prepare('UPDATE cards SET created_at = ?, updated_at = ? WHERE id = ?').run(Date.now() - minutes * 60_000, Date.now() - minutes * 60_000, id)
  const gate = async (minutes, input) => {
    const todo = db.createTodo({ projectId: project.id, topicId: topic.id, ...input })
    const { card } = await core.dispatchRpc('open-gate-card', { todoId: todo.id })
    at(card.id, minutes)
    return card.id
  }
  const make = (minutes, input) => {
    const { id } = db.createCard({ projectId: project.id, ...input })
    at(id, minutes)
    return id
  }
  const notes = Array.from({ length: 8 }, (_, i) => make(90 - i, { kind: 'note', title: `说明 ${i + 1}：第 ${i + 1} 批观测点已合入主干，合并耗时 42 秒` }))
  const plan = await gate(100, { title: '观测点导入方案', kind: 'research', phase: 'confirm', plan: '1. 先导入城市索引\n2. 再逐城导入观测点' })
  const accept = await gate(95, { title: '离线包体积调研', kind: 'research', phase: 'review', deliverable: { text: '结论：按城市切分，首包 180 MB。', delivered: true } })
  const offline = make(20, { kind: 'decision', title: '弱网时是否允许只读浏览，并把编辑排到恢复联网之后再统一提交', questions: [{ id: 'ro', prompt: '允许吗？', options: [{ id: 'y', label: '允许' }, { id: 'n', label: '不允许' }] }] })
  const icons = make(30, { kind: 'decision', title: '观测点图标用哪一套', questions: [{ id: 'icon', prompt: '选哪套图标？', options: [{ id: 'a', label: '线性' }, { id: 'b', label: '填充' }] }] })
  const first = make(40, { kind: 'decision', topicId: topic.id, title: '离线包怎么切分，旧数据要不要保留？', summary: '首批试点覆盖 12 个城市。升级后，用户还要能找到之前收藏的地点。', questions: twoQuestions })
  const deploy = await gate(5, { title: '发布离线地图服务到测试环境', kind: 'deploy' })

  await size(1440, 900)
  await open(`topic=${topic.id}`)
  await wait("document.querySelector('.ic-inbox-pill-count')?.innerText === '6'")
  await evaluate("byId('approval-inbox-btn').click()")
  await wait(`shown() === ${q(deploy)} && document.querySelectorAll('.ic-deck-row').length === 14`)
  assert.equal(await evaluate("!!byId('approval-inbox-popover')"), false)
  await settle()
  await shot('after-topbar-1440')
  const row = await evaluate(`(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))(byId('deck-row-${first}').getBoundingClientRect())`)
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, ...row, button: 'left', clickCount: 1 })
  }
  await wait(`shown() === ${q(first)} && document.querySelectorAll('.ic-deck-row').length === 14`)
  assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-row-id]')].map(el => el.dataset.rowId)"),
    [deploy, first, icons, offline, accept, plan, ...notes], '红线→决策→交付→方案→说明，同组等得最久的在前')
  assert.equal(await evaluate("byId('deck-count-open').innerText"), '6', '说明不计入待处理')
  assert.equal(await evaluate("document.querySelector('.ic-inbox-pill-count').innerText"), '6')

  const box = "(r => ({ top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) }))"
  for (const [width, height] of [[1440, 900], [1120, 760], [1119, 800], [1024, 800], [960, 800], [861, 800], [390, 844]]) {
    const name = `${width}×${height}`
    const phone = width <= 860
    await size(width, height)
    await settle()
    if (phone) await evaluate("byId('deck-back-to-list').click()")
    await settle()
    const m = await evaluate(`({ rows: ${VISIBLE_ROWS}, overflow: ${OVERFLOW}, pressable: ${PRESSABLE},
      stage: ${box}(byId('card-deck-stage').getBoundingClientRect()),
      row: ${box}(byId('deck-row-${first}').closest('.ic-deck-row').getBoundingClientRect()).h,
      note: ${box}(byId('deck-row-${notes[0]}').closest('.ic-deck-row').getBoundingClientRect()).h })`)
    t.diagnostic(`${name} stage ${m.stage.w}x${m.stage.h} rows ${m.rows} row ${m.row}/${m.note}`)
    assert.deepEqual(m.overflow, [], `${name}：无横向溢出`)
    assert.equal(m.rows, 14, `${name}：14 条一屏完整可见`)
    assert.deepEqual([m.row, m.note], phone ? [54, 40] : [44, 32], `${name}：行高`)
    assert.deepEqual(await evaluate(`(() => {
      const r = byId('deck-read-all').getBoundingClientRect(), x = (r.left + r.right) / 2
      return [r.top + 1, r.bottom - 1].map(y => document.elementFromPoint(x, y)?.closest('button')?.dataset.testid)
    })()`), ['deck-read-all', 'deck-read-all'], `${name}：「全部已读」上下边缘都点得到，不与相邻行重叠`)
    assert.deepEqual(m.pressable.filter(p => p.h < (phone ? 40 : 24)), [], `${name}：列表里的按钮够大`)
    if (width === 1440) assert.deepEqual([m.stage.w, m.stage.h], [1120, 760])
    await shot(`after-desk-${width}${phone ? '-list' : ''}`)
    if (phone) {
      assert.deepEqual([m.stage.w, m.stage.h], [width, height], '手机全屏')
      assert.equal(await evaluate("byId('deck-detail').getClientRects().length"), 0, '手机先只看列表')
      await evaluate(`byId('deck-row-${first}').click()`)
      await settle()
      assert.equal(await evaluate("byId('deck-list').getClientRects().length"), 0, '点一行进全屏详情')
      const d = await evaluate(`({ overflow: ${OVERFLOW}, pressable: ${PRESSABLE} })`)
      assert.deepEqual(d.overflow, [], `${name} 详情：无横向溢出`)
      assert.deepEqual(d.pressable.filter(p => p.h < 44), [], `${name} 详情：按钮至少 44px`)
      await shot(`after-desk-${width}-detail`)
    }
    // Only the middle of the detail scrolls: the title, the footer and the list stay where they are.
    const parts = `[...document.querySelectorAll('.ic-deck-card-head, .ic-deck-footer, [data-testid=deck-list]')].map(el => ${box}(el.getBoundingClientRect()))`
    const before = await evaluate(parts)
    const scrolled = await evaluate(`(async () => {
      const el = byId('deck-card-sections')
      el.scrollTop = el.scrollHeight
      await waitPaint(2)
      const last = byId('deck-custom-wrap-old').getBoundingClientRect(), box = el.getBoundingClientRect()
      return { top: el.scrollTop, seen: last.bottom <= box.bottom + 0.5 && last.top >= box.top - 0.5 }
    })()`)
    assert.ok(scrolled.seen, `${name}：右栏滚到底能看到最后一项`)
    if (width < 1100 || height < 800) assert.ok(scrolled.top > 0, `${name}：右栏自己滚动`)
    assert.deepEqual(await evaluate(parts), before, `${name}：标题、底栏和列表不跟着滚`)
    const footer = await evaluate(`${box}(document.querySelector('.ic-deck-footer').getBoundingClientRect())`)
    assert.ok(footer.bottom <= m.stage.bottom && footer.top > m.stage.top, `${name}：底栏在台面内`)
    await evaluate("byId('deck-card-sections').scrollTop = 0")
  }

  if (shots) {
    await size(1440, 900)
    await open(`topic=${topic.id}&todo=${db.getCard(deploy).todoId}`)
    await wait("byId('drawer-open-gate')?.dataset.gate === 'deploy'")
    await settle('.ic-drawer')
    await shot('after-drawer-1440')
    await open(`card=${first}`)
    await wait(`shown() === ${q(first)}`)
  }

  // More than one screen holds: the list scrolls by itself and brings the chosen row into view.
  await size(1440, 900)
  for (let i = 0; i < 12; i += 1) make(10 - i * 0.1, { kind: 'note', title: `补充说明 ${i + 1}` })
  await open(`card=${first}`)
  await wait(`shown() === ${q(first)} && document.querySelectorAll('.ic-deck-row').length === 26`)
  await settle()
  await evaluate(`[...document.querySelectorAll('[data-row-id]')].at(-1).click()`)
  await settle()
  const long = await evaluate(`(() => {
    const list = byId('deck-list'), row = document.querySelector('.ic-deck-row.is-active').getBoundingClientRect(), box = list.getBoundingClientRect()
    return { scrolls: list.scrollHeight > list.clientHeight, inView: row.top >= box.top - 0.5 && row.bottom <= box.bottom + 0.5, overflow: ${OVERFLOW} }
  })()`)
  assert.deepEqual(long, { scrolls: true, inView: true, overflow: [] })
})

// The gates of section 3.3: what the drawer names, the button on the card, and where the decision leads.
const GATES = [
  { name: '代码已过审', gate: 'merge', label: '合入确认', action: 'approve_merge', ends: 'done', make: ctx => ctx.code({ review: 'APPROVED' }) },
  { name: '代码未审', gate: 'unreviewed_merge', label: '未审合入', action: 'approve_merge', ends: 'done', make: ctx => ctx.code() },
  { name: '审查未过', gate: 'unreviewed_merge', label: '未审合入', action: 'approve_merge', ends: 'done', make: ctx => ctx.code({ review: 'CHANGES_REQUESTED' }) },
  { name: '调研待验收', gate: 'complete', label: '验收完成', action: 'complete', ends: 'done', make: ctx => ctx.todo({ title: '离线包体积调研', kind: 'research', phase: 'review' }) },
  { name: '部署未放行', gate: 'deploy', label: '部署放行', action: 'approve_deploy', ends: 'todo', make: ctx => ctx.todo({ title: '发布到测试环境', kind: 'deploy' }) },
  { name: '方案待确认', gate: 'plan', label: '方案确认', action: 'confirm_plan', ends: 'building', make: ctx => ctx.todo({ title: '观测点导入方案', kind: 'research', phase: 'confirm', plan: { text: '分两步导入' }, session: true }) },
  { name: '自动合入失败', only: true, gate: 'merge_failed', label: '合入未完成', action: 'approve_merge', ends: 'done', make: ctx => ctx.code({ review: 'APPROVED', failed: '合入时主干被占用' }) },
]

for (const autoMergeAfterReview of [true, false]) {
  deskTest(`#350 真渲染：自动合入${autoMergeAfterReview ? '开' : '关'}时，抽屉里每种关口都只有一个入口，到许愿台拍板生效`, async ctx => {
    const { root, core: { db }, runtime, evaluate, wait, size, open, settle, click } = ctx
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    const repo = join(root, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'config', 'user.email', 'test@example.org')
    writeFileSync(join(repo, 'map.txt'), 'base\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', 'init')
    const project = db.createProject({ name: '星图', repoPath: repo, defaultBranch: 'main', ownerAgentId: 'agent-builder', reviewerAgentId: 'agent-reviewer', autoDispatch: false, autoMergeAfterReview })
    const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
    let seq = 0
    const make = {
      todo: ({ session = false, ...input }) => db.createTodo({
        projectId: project.id, topicId: topic.id, agentId: 'agent-builder', ...(session ? { sessionId: runtime.createSession({ agent: 'hermes' }).id } : {}), ...input,
      }),
      code: ({ review = '', failed = '' } = {}) => {
        const n = ++seq
        const worktreePath = join(root, `wt-${n}`), branchName = `card-${n}`, baseSha = git(repo, 'rev-parse', 'main')
        git(repo, 'worktree', 'add', '-b', branchName, worktreePath)
        writeFileSync(join(worktreePath, `layer-${n}.txt`), 'done\n')
        git(worktreePath, 'add', '-A')
        git(worktreePath, 'commit', '-m', branchName)
        const todo = make.todo({
          title: `离线图层 ${n}`, kind: 'code', phase: failed ? 'failed' : 'review', session: true, worktreePath, branchName, baseSha, lastError: failed,
          ...(review ? { review: { verdict: review, summary: '审查意见' }, reviewSha: git(worktreePath, 'rev-parse', 'HEAD') } : {}),
        })
        if (failed) db.appendTodoTimeline(todo.id, '自动合入失败', { kind: 'merge.failed', error: failed })
        return todo
      },
    }
    await size(1440, 900)
    for (const { name, only = false, gate, label, action, ends, make: build } of GATES) {
      if (only && !autoMergeAfterReview) continue
      const { id } = build(make)
      await open(`topic=${topic.id}&todo=${id}`)
      await wait("!!byId('drawer-open-gate')")
      assert.deepEqual(await evaluate("[byId('drawer-open-gate').dataset.gate, byId('drawer-open-gate').innerText.trim()]"), [gate, `去许愿台处理：${label}`], name)
      const approvals = await evaluate("[...document.querySelectorAll('.ic-drawer button')].map(b => b.innerText.trim()).filter(s => /许愿台|放行|批准|合入|验收|确认|标记完成/.test(s))")
      assert.deepEqual(approvals, [`去许愿台处理：${label}`], `${name}：抽屉里只有这一个入口`)
      await settle('.ic-drawer')

      await click('drawer-open-gate')
      await wait("!!shown() && !document.querySelector('.ic-drawer')")
      const [card, ...rest] = db.listCards({ todoId: id, includeClosed: false }).cards
      assert.equal(rest.length, 0, `${name}：只有一张卡`)
      assert.equal(await evaluate('shown()'), card.id, `${name}：直接定位到这张卡`)
      const bypass = await evaluate(`(async () => {
        const res = await fetch('/api/rpc/todo-action', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: ${q(JSON.stringify({ input: { todoId: id, action } }))},
        })
        const { code, cardId } = await res.json()
        return [res.status, code, cardId]
      })()`)
      assert.deepEqual(bypass, [409, 'CARD_GATE_PENDING', card.id], `${name}：HTTP 拦截带回卡号`)
      await click(`deck-action-${action}`)
      if (gate === 'unreviewed_merge') {
        await click('deck-confirm-unreviewed-cancel')
        await wait("!byId('deck-confirm-unreviewed')")
        assert.deepEqual([db.getTodo(id).phase, db.getCard(card.id).status], ['review', 'open'], `${name}：取消二次确认什么也不发生`)
        await click(`deck-action-${action}`)
        await click('deck-confirm-unreviewed-confirm')
      }
      await waitFor(() => db.getCard(card.id).status === 'resolved' && db.getTodo(id).phase === ends, `${name} → ${ends}`)
      if (gate === 'deploy') assert.ok(db.getTodo(id).deployApprovedAt > 0)
      await wait("!!byId('deck-empty-state') && !!document.querySelector('.ic-inbox-idle')")
    }
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  })
}

// The summary of the board opens on hover. Headless Chromium on a CI runner reports no mouse, and the board then waits for a tap.
deskTest('#350 真渲染：真按键走完拍板流程，自动跳下一张、Esc 不误提交，顶栏/侧栏/聊天区/看板/通知同源', async ({ core, evaluate, send, wait, size, open, settle, click, focus, press, shot }) => {
  const { db } = core
  const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
  const [here, there] = ['离线地图', '导入观测点'].map(title => db.createTopic({ projectId: project.id, title, autopilot: false }).id)
  let minutes = 60
  const ask = (topicId, title, questions) => {
    const { id } = db.createCard({ kind: 'decision', projectId: project.id, topicId, title, questions })
    minutes -= 5
    db.db.prepare('UPDATE cards SET created_at = ? WHERE id = ?').run(Date.now() - minutes * 60_000, id)
    return id
  }
  const one = [{ id: 'q', prompt: '选哪个？', options: [{ id: 'opt-1', label: '线性' }, { id: 'opt-2', label: '填充' }] }]
  const split = ask(here, '离线包怎么切分', twoQuestions)
  const icons = ask(here, '图标用哪一套', one)
  const source = ask(there, '数据源换不换', one)
  const effects = ask(here, '要不要动效', one)
  const note = db.createCard({ kind: 'note', projectId: project.id, title: '第 1 批观测点已合入' }).id

  await size(1440, 900)
  await open(`topic=${here}`)
  // Every place that counts what waits, read at once: they are drawn from the same cards.
  const badge = id => `!!document.querySelector('[data-testid="topic-row-${id}"] .ic-badge.warn')`
  const counters = async () => {
    const r = await evaluate("(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))(byId('board-tab').getBoundingClientRect())")
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 720, y: 890 })
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...r })
    await wait("!!byId('board-summary')")
    const seen = await evaluate(`({
      topbar: Number(document.querySelector('.ic-inbox-pill-count')?.innerText || 0),
      chat: Number(document.querySelector('.ic-chat-topic-status').innerText.match(/(\\d+) 张待处理/)?.[1] || 0),
      board: Number([...byId('board-summary').querySelectorAll('dl div')].find(el => el.innerText.includes('等你处理')).querySelector('dd').innerText),
      here: ${badge(here)}, there: ${badge(there)},
    })`)
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 720, y: 890 })
    await wait("!byId('board-summary')")
    return seen
  }
  await wait("!!document.querySelector('.ic-inbox-pill-count')")
  assert.deepEqual(await counters(), { topbar: 4, chat: 3, board: 4, here: true, there: true })

  // ── One click on the topbar opens the desk on the longest wait; the arrows move through the list.
  await focus('approval-inbox-btn')
  await click('approval-inbox-btn')
  await wait(`shown() === ${q(split)}`)
  await settle()
  const focusedRow = "document.activeElement.dataset.rowId || ''"
  assert.equal(await evaluate(focusedRow), split)
  await press('ArrowDown', { vk: 40 })
  await wait(`shown() === ${q(icons)} && ${focusedRow} === ${q(icons)}`)
  await press('End', { vk: 35 })
  await wait(`shown() === ${q(note)}`)
  await press('Home', { vk: 36 })
  await wait(`shown() === ${q(split)}`)

  // ── Nothing is chosen for the user, and the button says what is missing. The draft waits while another card is read.
  assert.match(await evaluate("byId('deck-btn-submit').innerText"), /还差 2 题/)
  await click('deck-opt-split-city')
  await wait("byId('deck-btn-submit').innerText.includes('还差 1 题')")
  await click('deck-q-old-other-toggle')
  await wait("!!byId('deck-q-old-custom-input')")
  await focus('deck-q-old-custom-input')
  await send('Input.insertText', { text: '先导出再清空' })
  await wait("byId('deck-btn-submit').innerText.includes('提交拍板')")
  await click(`deck-row-${icons}`)
  await wait(`shown() === ${q(icons)}`)
  await click(`deck-row-${split}`)
  await wait(`shown() === ${q(split)} && byId('deck-opt-split-city').dataset.selected === 'true' && byId('deck-q-old-custom-input').value === '先导出再清空'`)
  // The card is rewritten and `city` now means something else: the choice is dropped, the handwriting stays.
  const [first, second] = twoQuestions
  await core.orchestrator.createCard({
    caller: 'chief', cardId: split, kind: 'decision', projectId: project.id, topicId: here, title: '离线包怎么切分',
    questions: [{ ...first, options: first.options.map(o => (o.id === 'city' ? { ...o, label: '按省份切分' } : o)) }, second],
  })
  await click('deck-btn-reload-latest')
  await wait("byId('deck-opt-split-city').innerText.includes('按省份切分')")
  assert.deepEqual(await evaluate("[byId('deck-opt-split-city').dataset.selected, byId('deck-q-old-custom-input').value]"), ['false', '先导出再清空'])

  // ── The reason for declining: letters and Esc never decline; Enter does.
  await click(`deck-row-${effects}`)
  await wait(`shown() === ${q(effects)}`)
  await click('deck-btn-decline')
  await wait("!!byId('deck-decline-reason-input')")
  await focus('deck-decline-reason-input')
  const open4 = label => assert.equal(db.getCard(effects).status, 'open', label)
  const pause = async () => { await settleFrames(evaluate, 3); await core.dispatchRpc('get-state', {}) }
  await press('x', { code: 'KeyX', vk: 88, text: 'x' })
  await pause()
  open4('打一个字母不会拒绝')
  await press('Backspace', { vk: 8 })
  await send('Input.insertText', { text: '保持现状' })
  await press('Escape', { vk: 27 })
  await wait("!byId('deck-decline-reason-input')")
  await pause()
  open4('Esc 只收起拒绝框')
  assert.equal(await evaluate("!!byId('card-deck-stage')"), true)
  await click('deck-btn-decline')
  await wait("!!byId('deck-decline-reason-input')")
  await focus('deck-decline-reason-input')
  await press('Enter', { vk: 13, text: '\r' })
  await waitFor(() => db.getCard(effects).status === 'declined', '回车确认拒绝')
  assert.match(db.getCard(effects).resolution.declinedReason, /保持现状/)
  await wait(`shown() && shown() !== ${q(effects)}`)

  // ── A question to the topic: the same input rules.
  await click(`deck-row-${icons}`)
  await wait(`shown() === ${q(icons)}`)
  await click('deck-thread-toggle')
  await wait("!!byId('deck-thread-input')")
  await focus('deck-thread-input')
  const asked = () => db.listTopicMessages(here).messages.filter(m => m.role === 'user').length
  await press('w', { code: 'KeyW', vk: 87, text: 'w' })
  await pause()
  assert.equal(asked(), 0, '打字过程中不会发出去')
  await click(`deck-row-${source}`)
  await click('deck-thread-toggle')
  await wait("byId('deck-thread-input')?.value === ''")
  await click(`deck-row-${icons}`)
  await click('deck-thread-toggle')
  await wait("byId('deck-thread-input')?.value === 'w'")
  await focus('deck-thread-input')
  await send('Input.insertText', { text: '两套差在哪' })
  await press('Enter', { vk: 13, text: '\r' })
  await waitFor(() => asked() === 1, '回车发送一次')
  await click('deck-thread-toggle')

  // ── The answer is still on its way and the user has gone to another card: that card stays, and answers at once.
  const { dispatchRpc } = core
  const held = createDeferredGate()
  core.dispatchRpc = async (name, ...rest) => {
    if (name === 'resolve-card') await held.enter()
    return dispatchRpc(name, ...rest)
  }
  try {
    await click('deck-opt-q-opt-1')
    await click('deck-btn-submit')
    await held.waitEntered()
    await wait("byId('deck-btn-submit').disabled")
    await click(`deck-row-${split}`)
    await wait(`shown() === ${q(split)}`)
  } finally {
    held.release()
    core.dispatchRpc = dispatchRpc
  }
  await wait(`!byId('deck-row-${icons}')`)
  assert.equal(db.getCard(icons).status, 'resolved')
  assert.equal(await evaluate('shown()'), split, '不把正在看的卡换走')
  const guardAfterOpening = await evaluate(`(async () => {
    byId('deck-row-${source}').click()
    const seen = []
    for (let i = 0; i < 6; i += 1) { await waitPaint(1); seen.push(byId('deck-btn-put-aside').disabled) }
    return seen.includes(true)
  })()`)
  assert.equal(guardAfterOpening, false, '自己点开的卡立刻能操作')

  // ── Set aside: nothing asks for it any more, anywhere. Put back, it counts again.
  await wait(`shown() === ${q(source)}`)
  // Observe the automatic promotion in the page before clicking: even a busy test runner cannot miss the guard.
  const promoted = await armInPageObserver(evaluate, {
    readyExpr: `shown() === ${q(split)} && byId('deck-btn-submit')?.disabled`,
    triggerExpr: "byId('deck-btn-put-aside').click()",
    timeoutMs: 15000,
  })
  assert.equal((await promoted.wait()).ok, true, '自动跳来的卡先挡一下连点')
  assert.equal(db.getCard(source).status, 'put_aside')
  await wait(`shown() === ${q(split)} && !byId('deck-btn-submit').disabled`)
  assert.equal(await evaluate("document.activeElement === byId('deck-card-title')"), true, '焦点落在新卡标题上')
  await press('Escape', { vk: 27 })
  await wait("!byId('card-deck-stage')")
  assert.equal(await evaluate("document.activeElement === byId('approval-inbox-btn')"), true, '关闭后焦点回到顶栏入口')
  assert.deepEqual(await counters(), { topbar: 1, chat: 1, board: 1, here: true, there: false })
  await click('approval-inbox-btn')
  await click('deck-tab-put-aside')
  await click('deck-btn-reopen')
  await waitFor(() => db.getCard(source).status === 'open', '恢复')
  await click('deck-close-btn')
  await wait("!byId('card-deck-stage')")
  await wait("document.querySelector('.ic-inbox-pill-count')?.innerText === '2'")
  assert.deepEqual(await counters(), { topbar: 2, chat: 1, board: 2, here: true, there: true })

  // ── The last decision leads to the empty state; the note that is left does not count, and is read from its row.
  await click('approval-inbox-btn')
  await wait(`shown() === ${q(split)}`)
  await click('deck-opt-split-grid')
  await click('deck-btn-submit')
  await wait(`shown() === ${q(source)} && !byId('deck-btn-submit').disabled`)
  assert.equal(await evaluate(`(() => {
    const button = byId('deck-btn-submit')
    const { left, top, width, height } = button.getBoundingClientRect()
    return button.contains(document.elementFromPoint(left + width / 2, top + height / 2))
  })()`), true, '连续拍板的提示不遮住下一张的提交按钮')
  await press('2', { code: 'Digit2', vk: 50, modifiers: 4 })
  await wait("!!byId('deck-empty-state')")
  assert.equal(db.getCard(source).resolution.optionId, 'opt-2')
  assert.match(await evaluate("byId('deck-empty-state').innerText"), /没有等你的事/)
  assert.equal(await evaluate("byId('deck-empty-state').querySelectorAll('svg').length > 0"), true)
  assert.equal(await evaluate("byId('deck-count-open').innerText"), '0')
  assert.equal(await evaluate("!!document.querySelector('.ic-inbox-idle')"), true)
  await settle()
  await shot('after-desk-empty')
  await click(`deck-row-read-${note}`)
  await waitFor(() => db.getCard(note).status === 'resolved', '说明已读')
  await wait("!byId('deck-list')")
  await click('deck-close-btn')
  await wait("!byId('card-deck-stage')")

  // ── A notification leads to its card, not to the topic.
  // The toast leaves by itself after a few seconds: the page clicks it as soon as it is there.
  const toast = await armInPageObserver(evaluate, {
    readyExpr: "!!byId('toast-open-card')", captureExpr: "byId('toast-open-card')?.click()", timeoutMs: 14000,
  })
  const { card: asking } = await core.orchestrator.askUser({ topicId: there, title: '要不要今晚发布', options: ['发布', '再等等'] })
  assert.equal((await toast.wait()).ok, true, '新决策弹出可打开的通知')
  await wait(`shown() === ${q(asking.id)}`)
  assert.equal(await evaluate("document.querySelector('.ic-inbox-pill-count').innerText"), '1')
}, { extraArgs: DESKTOP_MOUSE_ARGS })

deskTest('#350 真渲染：输入法组合中的回车不拒绝，快捷键不拍板', async ({ core, evaluate, send, wait, size, open, click, focus, press }) => {
  const { db } = core
  const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
  const card = db.createCard({ kind: 'decision', projectId: project.id, title: '导入收藏？',
    questions: [{ id: 'q', prompt: '导入收藏？', options: [{ id: 'yes', label: '导入' }, { id: 'no', label: '不导入' }] }] })
  await size(1024, 800)
  await open(`card=${card.id}`)
  await wait(`shown() === ${q(card.id)}`)
  await click('deck-btn-decline')
  await wait("!!byId('deck-decline-reason-input')")
  await focus('deck-decline-reason-input')
  await send('Input.imeSetComposition', { text: 'bao', selectionStart: 3, selectionEnd: 3 })
  await wait("byId('deck-decline-reason-input').dataset.imeComposing === '1'")
  await press('Enter', { vk: 13, text: '\r' })
  await press('1', { code: 'Digit1', vk: 49, modifiers: 4 })
  await settleFrames(evaluate)
  assert.equal(await evaluate("!!byId('deck-decline-reason-input') && !byId('deck-btn-submit').disabled"), true)
  assert.equal(db.getCard(card.id).status, 'open')
})

deskTest('#351 真渲染：「全部已读」一次请求清空说明区，点击后刚到和刚更新的保持未读，另一个标签页同步', async ({ t, core, evaluate, send, wait, size, open, openTab, settle, click, shot }) => {
  const { db } = core
  const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
  const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
  const decide = (title, prompt) => db.createCard({ kind: 'decision', projectId: project.id, topicId: topic.id, title, questions: [{ id: 'q', prompt, options: [{ id: 'a', label: '线性' }, { id: 'b', label: '填充' }] }] }).id
  const [icons, split] = [decide('观测点图标用哪一套', '选哪套图标？'), decide('离线包按什么切分', '选哪种切法？')]
  const notes = Array.from({ length: 8 }, (_, i) => db.createCard({ kind: 'note', projectId: project.id, topicId: topic.id, title: `说明 ${i + 1}：第 ${i + 1} 批观测点已合入主干，合并耗时 42 秒` }).id)
  const say = input => core.orchestrator.createCard({ kind: 'note', projectId: project.id, topicId: topic.id, caller: 'chief', ...input })
  // One minute apart, so the order of the list is known.
  for (const [i, id] of [icons, split, ...notes].entries()) {
    const at = Date.now() - (20 - i) * 60_000
    db.db.prepare('UPDATE cards SET created_at = ?, updated_at = ? WHERE id = ?').run(at, at, id)
  }
  const LIST = "[...document.querySelectorAll('[data-row-id]')].map(el => el.dataset.rowId)"
  const TOASTS = "[...document.querySelectorAll('.ic-toast-text')].map(el => el.innerText)"
  const badge = "document.querySelector('.ic-inbox-pill-count')?.innerText"
  const focusInside = "byId('card-deck-stage').contains(document.activeElement)"

  // Every request of both tabs, and a gate that holds the batch until the test has changed the notes behind it.
  const { dispatchRpc } = core
  const calls = []
  const held = createDeferredGate()
  core.dispatchRpc = async (name, input, ...rest) => {
    calls.push([name, input])
    if (name === 'acknowledge-cards') await held.enter()
    return dispatchRpc(name, input, ...rest)
  }
  const callsTo = name => calls.filter(c => c[0] === name).map(c => c[1])

  const second = await openTab(`topic=${topic.id}`)
  try {
    await second.evaluate("byId('approval-inbox-btn').click()")
    await second.wait(`${LIST}.length === 10`)
    await send('Page.bringToFront')
    await size(1440, 900)
    await open(`topic=${topic.id}`)
    await click('approval-inbox-btn')
    await wait(`${LIST}.length === 10`)
    assert.deepEqual(await evaluate(LIST), [icons, split, ...notes])
    const press = async id => {
      const { left, right, top, bottom } = await evaluate(`(r => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom }))(byId(${q(id)}).getBoundingClientRect())`)
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x: (left + right) / 2, y: (top + bottom) / 2, button: 'left', clickCount: 1 })
      }
    }
    await press(`deck-row-${notes[2]}`)
    await wait(`shown() === ${q(notes[2])}`)
    await settle()
    await shot('after-1-unread', notesShots)
    if (notesShots) {
      await size(390, 844)
      await settle()
      await evaluate("byId('deck-back-to-list').click()")
      await settle()
      await shot('after-1-unread-390', notesShots)
      await size(1440, 900)
      await settle()
    }
    const button = await evaluate(`(() => {
      const box = el => { const r = el.getBoundingClientRect(); return { right: r.right, top: r.top } }
      return { it: box(byId('deck-read-all')), group: box(byId('deck-group-note')), text: byId('deck-read-all').innerText.trim() }
    })()`)
    assert.equal(button.text, '全部已读')
    assert.ok(button.group.right - button.it.right < 16 && button.it.top - button.group.top < 16, '在说明区右上角')

    // ── A real click. While the request is on its way one note arrives, one is rewritten and one is read elsewhere.
    calls.length = 0
    await press('deck-read-all')
    await held.waitEntered()
    await wait(`byId('deck-read-all').disabled && shown() === ${q(icons)}`)
    await settle()
    assert.equal(await evaluate(focusInside), true, '请求还没回来，焦点也不掉出许愿台')
    const { card: late } = await say({ title: '说明 9：第 9 批刚刚合入' })
    const rewritten = db.getCard(notes[1])
    await say({ cardId: notes[1], title: '说明 2：补充，第 2 批合并耗时 58 秒' })
    assert.notEqual(db.getCard(notes[1]).offerId, rewritten.offerId)
    await second.evaluate(`byId('deck-row-read-${notes[0]}').click()`)
    await waitFor(() => db.getCard(notes[0]).status === 'resolved', '另一个标签页单条已读')
    await wait(`!!byId('deck-row-${late.id}') && !byId('deck-row-${notes[0]}')`)
    held.release()
    const left = [icons, split, notes[1], late.id]
    const same = `JSON.stringify(${LIST}) === ${q(JSON.stringify(left))}`
    await wait(same)
    await wait(`${TOASTS}.includes('6 条说明已读。刚到的 1 条仍是未读。刚更新的 1 条仍是未读。')`)
    await settle()
    await shot('after-2-read', notesShots)

    const [batch, ...more] = callsTo('acknowledge-cards')
    assert.deepEqual([batch.items.map(i => i.cardId), more], [notes, []], '只有一次请求，交的是点击那一刻的 8 条')
    assert.equal(batch.items[1].offerId, rewritten.offerId)
    assert.deepEqual(callsTo('get-card').filter(i => notes.includes(i.cardId || i.id)), [], '详情不跟着说明一条条跳')
    assert.deepEqual([...notes, late.id].map(id => db.getCard(id).status), notes.map((_, i) => i === 1 ? 'open' : 'resolved').concat('open'))
    assert.deepEqual(await evaluate(`[shown(), ${badge}, byId('deck-count-open').innerText, byId('deck-group-note').querySelector('.ic-deck-group-count').innerText]`), [icons, '2', '2', '2'])
    assert.equal(await evaluate(`(r => r.scrollWidth <= r.clientWidth)([...document.querySelectorAll('.ic-toast-text')].at(-1))`), true, '提示完整可读')

    // ── The other tab follows by the events alone.
    await second.wait(same)
    assert.deepEqual(await second.evaluate(`[${badge}, byId('deck-count-open').innerText]`), ['2', '2'])

    assert.match(await evaluate("byId('deck-new-arrival-pill').innerText"), /新到达 1 张/)

    // ── Again: the two that were left. The section goes away in both tabs and the focus stays inside the desk.
    await evaluate("byId('deck-read-all').focus()")
    await click('deck-read-all')
    await wait(`${TOASTS}.includes('2 条说明已读。') && !byId('deck-group-note')`)
    assert.equal(await evaluate(focusInside), true)
    assert.equal(await evaluate("!!byId('deck-new-arrival-pill')"), false, '读掉的新说明不再提示「新到达」')
    await second.wait(`JSON.stringify(${LIST}) === ${q(JSON.stringify([icons, split]))}`)

    // ── Read notes are counted and listed as handled, below the decisions, and say 「已读」.
    const { offerId } = db.getCard(split)
    await dispatchRpc('resolve-card', { cardId: split, offerId, answers: [{ questionId: 'q', optionIds: ['a'] }] })
    await wait(`${badge} === '1'`)
    await click('deck-tab-closed')
    await wait(`${LIST}.length === 10`)
    assert.equal(await evaluate("byId('deck-count-closed').innerText"), '10')
    assert.equal(await evaluate(`${LIST}[0]`), split)
    assert.deepEqual(await evaluate(`[...byId('deck-group-read').querySelectorAll('[data-row-id]')].map(el => el.dataset.rowId).sort()`), [...notes, late.id].sort())
    await click(`deck-row-${notes[4]}`)
    await wait(`shown() === ${q(notes[4])}`)
    assert.match(await evaluate("byId('deck-active-card').innerText"), /已于 .* 标为已读/)
    assert.doesNotMatch(await evaluate("byId('deck-active-card').innerText"), /已拍板|acknowledge/)
    await settle()
    await shot('after-3-handled', notesShots)

    // ── The last note leads to the empty state.
    await dispatchRpc('put-aside-card', { cardId: icons, offerId: db.getCard(icons).offerId })
    const { card: last } = await say({ title: '说明 10：离线包已发布到测试环境' })
    await click('deck-tab-open')
    const only = id => wait(`JSON.stringify(${LIST}) === ${q(JSON.stringify([id]))}`)
    await only(last.id)
    await click('deck-read-all')
    await wait("!byId('deck-list') && !!byId('deck-empty-state')")
    assert.equal(await evaluate(focusInside), true)
    await settle()
    await shot('after-4-empty', notesShots)

    // ── Refused as a whole: the reason is shown, nothing leaves the list and the button works again.
    const { card: refused } = await say({ title: '说明 11：离线包已回滚' })
    await only(refused.id)
    const pass = core.dispatchRpc
    core.dispatchRpc = async (name, ...rest) => {
      if (name === 'acknowledge-cards') throw Object.assign(new Error('数据库忙，请稍后再试'), { statusCode: 503 })
      return pass(name, ...rest)
    }
    await click('deck-read-all')
    await wait(`${TOASTS}.some(text => text.includes('数据库忙'))`)
    core.dispatchRpc = pass
    await only(refused.id)
    assert.equal(db.getCard(refused.id).status, 'open')
    assert.equal(await evaluate(focusInside), true, '被拒绝后焦点也不掉出许愿台')

    // ── Read elsewhere while the request is on its way: no error, and no number that is not true.
    core.dispatchRpc = async (name, input, ...rest) => {
      if (name === 'acknowledge-cards') await dispatchRpc('resolve-card', { cardId: refused.id, offerId: refused.offerId })
      return pass(name, input, ...rest)
    }
    await click('deck-read-all')
    await wait(`!byId('deck-list') && ${TOASTS}.at(-1) === '这些说明之前已经读过。'`)
    core.dispatchRpc = pass
    assert.deepEqual(await second.evaluate('pageErrors'), [])
  } finally {
    held.release()
    core.dispatchRpc = dispatchRpc
    second.close()
  }
})
