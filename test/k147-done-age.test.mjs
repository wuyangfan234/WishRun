// @tier render @area board
// #147 Done cards show how long ago they were completed at the bottom-right of the card.
// IC_K147_EVIDENCE=1 node --test test/k147-done-age.test.mjs also writes screenshots + report.json to evidence/k147-done-age/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { todoCardStub } from '../src/core/diff-budget.mjs'
import { doneCardTimestamp, doneCompletedAt, formatDoneAge } from '../frontend/src/lib/board-view.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const M = 60_000
const H = 60 * M
const D = 24 * H
const sleep = ms => new Promise(r => setTimeout(r, ms))

function localStore() {
  const data = new Map()
  return { getItem: key => data.get(key), setItem: (key, v) => data.set(key, v) }
}

test('#147 时长分档：不足 1 分钟为刚刚，1 小时内按分钟，24 小时内按小时，其余按天，均向下取整', () => {
  const now = 1_800_000_000_000
  const card = ago => ({ phase: 'done', laneEnteredAt: now - ago, updatedAt: now })
  const rows = [
    [0, 'justNow', 0, '刚刚完成', 'Done just now'],
    [59_999, 'justNow', 0, '刚刚完成', 'Done just now'],
    [M, 'minutes', 1, '已完成 1 分钟', 'Done 1m ago'],
    [5 * M + 30_000, 'minutes', 5, '已完成 5 分钟', 'Done 5m ago'],
    [59 * M, 'minutes', 59, '已完成 59 分钟', 'Done 59m ago'],
    [H - 1, 'minutes', 59, '已完成 59 分钟', 'Done 59m ago'],
    [H, 'hours', 1, '已完成 1 小时', 'Done 1h ago'],
    [61 * M, 'hours', 1, '已完成 1 小时', 'Done 1h ago'],
    [3 * H + 59 * M, 'hours', 3, '已完成 3 小时', 'Done 3h ago'],
    [23 * H, 'hours', 23, '已完成 23 小时', 'Done 23h ago'],
    [D - 1, 'hours', 23, '已完成 23 小时', 'Done 23h ago'],
    [D, 'days', 1, '已完成 1 天', 'Done 1d ago'],
    [2 * D + 23 * H, 'days', 2, '已完成 2 天', 'Done 2d ago'],
    [40 * D, 'days', 40, '已完成 40 天', 'Done 40d ago'],
  ]
  const store = localStore()
  try {
    for (const [ago, unit, n, zh, en] of rows) {
      writeLocale('zh', store)
      const z = formatDoneAge(card(ago), now)
      assert.deepEqual([z.unit, z.n, z.label, z.completedAt], [unit, n, zh, now - ago], `zh ${ago}`)
      assert.match(z.title, /^完成于 /)
      writeLocale('en', store)
      const e = formatDoneAge(card(ago), now)
      assert.deepEqual([e.unit, e.n, e.label], [unit, n, en], `en ${ago}`)
      assert.match(e.title, /^Completed /)
    }
  } finally {
    writeLocale('zh', store)
  }
  // A completion stamp ahead of the board clock (fresh card before the next minute tick, clock skew) is "just now".
  assert.equal(formatDoneAge({ phase: 'done', laneEnteredAt: now + 45_000 }, now).label, '刚刚完成')
  // A missing / invalid `now` falls back to the real clock instead of NaN text.
  assert.equal(formatDoneAge({ phase: 'done', laneEnteredAt: Date.now() - 3 * H }, Number.NaN).label, '已完成 3 小时')
})

test('#147 只有 phase=done 显示；完成时间取入道时间而非 updatedAt，缺失时依次回落', () => {
  const now = 1_800_000_000_000
  for (const phase of ['closed', 'todo', 'queued', 'confirm', 'building', 'reviewing', 'merging', 'review', 'failed', undefined]) {
    assert.equal(formatDoneAge({ phase, laneEnteredAt: now - H, updatedAt: now - H }, now), null, String(phase))
  }
  assert.equal(formatDoneAge(null, now), null)
  assert.equal(formatDoneAge({ phase: 'done' }, now), null, 'no timestamp at all -> nothing to show')
  // Completed 9 days ago, edited 2 hours ago: the age follows completion, not the edit.
  const edited = { phase: 'done', laneEnteredAt: now - 9 * D, updatedAt: now - 2 * H, createdAt: now - 10 * D }
  assert.equal(doneCompletedAt(edited), now - 9 * D)
  assert.equal(doneCardTimestamp(edited), now - 2 * H, 'the 7-day lane window keeps using updatedAt (unchanged)')
  assert.deepEqual([formatDoneAge(edited, now).unit, formatDoneAge(edited, now).n], ['days', 9])
  // Older stubs without laneEnteredAt: updatedAt, then createdAt.
  assert.equal(doneCompletedAt({ updatedAt: now - 2 * H, createdAt: now - 3 * H }), now - 2 * H)
  assert.equal(doneCompletedAt({ laneEnteredAt: 0, updatedAt: 0, createdAt: now - 3 * H }), now - 3 * H)
  assert.equal(doneCompletedAt({ laneEnteredAt: 'x' }), 0)
})

test('#147 内核入道时间可作完成时间：完成后改标题/标签/归档不动它，done→closed 不动，重开再完成才重记', async () => {
  const root = makeTempRoot('ic-k147-db-')
  const dataDir = join(root, 'data')
  let db = openCoreDb({ dataDir })
  try {
    db.createProject({ id: 'p', name: '工作台', autoDispatch: false })
    const card = db.createTodo({ projectId: 'p', title: '整理需求', phase: 'review' })
    await sleep(5)
    const before = Date.now()
    const done = db.updateTodo(card.id, { phase: 'done' })
    const completedAt = done.laneEnteredAt
    assert.ok(completedAt >= before && completedAt <= Date.now(), 'entering the done lane stamps laneEnteredAt')
    for (const patch of [{ title: '整理需求（补充）' }, { tags: ['回归'] }, { spec: '补一段说明' }, { archived: true }, { archived: false }]) {
      await sleep(5)
      const next = db.updateTodo(card.id, patch)
      assert.ok(next.updatedAt > completedAt, `updatedAt moves on ${Object.keys(patch)[0]}`)
      assert.equal(next.laneEnteredAt, completedAt, `laneEnteredAt stays on ${Object.keys(patch)[0]}`)
    }
    db.close()
    db = openCoreDb({ dataDir })
    const reopened = db.getTodo(card.id)
    assert.equal(reopened.laneEnteredAt, completedAt, 'persisted')
    assert.equal(todoCardStub(reopened).laneEnteredAt, completedAt, 'board stubs carry it')
    assert.ok(todoCardStub(reopened).updatedAt > completedAt)
    assert.equal(db.updateTodo(card.id, { phase: 'closed' }).laneEnteredAt, completedAt, 'done -> closed stays in the done lane')
    await sleep(5)
    const back = db.updateTodo(card.id, { phase: 'review' })
    assert.ok(back.laneEnteredAt > completedAt, 'leaving the done lane re-stamps')
    await sleep(5)
    const again = db.updateTodo(card.id, { phase: 'done' })
    assert.ok(again.laneEnteredAt > back.laneEnteredAt, 'completing again records the new completion')
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Real render. The page clock starts at T on every navigation (Date.now shifted at document start) and the board's
// 60s interval is captured, so the test can advance one minute and fire the board's own tick deterministically.

const binary = findChromium()
const repo = fileURLToPath(new URL('../', import.meta.url))
const evidence = process.env.IC_K147_EVIDENCE === '1' && evidenceOut('k147-done-age')

// [id, phase, age, topic?, facts?, expected unit/n before the tick, after the +1 minute tick]
const CARDS = [
  ['d-now', 'done', 0, true, true, ['justNow', 0], ['minutes', 1]],
  ['d-1m', 'done', M, false, true, ['minutes', 1], ['minutes', 2]],
  ['d-59m', 'done', 59 * M, true, false, ['minutes', 59], ['hours', 1]],
  ['d-60m', 'done', H, false, false, ['hours', 1], ['hours', 1]],
  ['d-61m', 'done', 61 * M, true, false, ['hours', 1], ['hours', 1]],
  ['d-23h', 'done', 23 * H + 59 * M, true, true, ['hours', 23], ['days', 1]],
  ['d-24h', 'done', D, true, false, ['days', 1], ['days', 1]],
  ['d-6d', 'done', 6 * D + 5 * H, false, true, ['days', 6], ['days', 6]],
  ['c-closed', 'closed', H, true, true, null, null],
  ['t-todo', 'todo', 2 * H, true, false, null, null],
  ['r-review', 'review', 3 * H, true, true, null, null],
  ['f-failed', 'failed', 4 * H, false, true, null, null],
]
// Completed 9 days ago, edited 2 hours ago: stays in the 7-day window (updatedAt) and reads 9 days (completion).
const EDITED = ['d-edited', 'done', 9 * D, true, true, ['days', 9], ['days', 9]]
const LABEL = {
  zh: { justNow: () => '刚刚完成', minutes: n => `已完成 ${n} 分钟`, hours: n => `已完成 ${n} 小时`, days: n => `已完成 ${n} 天` },
  en: { justNow: () => 'Done just now', minutes: n => `Done ${n}m ago`, hours: n => `Done ${n}h ago`, days: n => `Done ${n}d ago` },
}
const TITLES = {
  'd-now': '整理发布说明', 'd-1m': '补齐中英文文案', 'd-59m': '核对手机布局',
  'd-60m': '更新看板截图', 'd-61m': '合并多语言词条与界面文案并复核长标题换行', 'd-23h': '修复筛选空态',
  'd-24h': '回归门禁脚本', 'd-6d': '清理旧版样式', 'c-closed': '撤回的提案', 't-todo': '待排期需求',
  'r-review': '待验收改动', 'f-failed': '门禁失败重试', 'd-edited': '完成后补标签的任务',
}

function seed(dataDir, T) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'release', name: '工作台', autoDispatch: false })
    const short = db.createTopic({ projectId: 'release', title: '版本验收', autopilot: false })
    const long = db.createTopic({ projectId: 'release', title: '版本验收 · 手机布局与多语言回归检查清单', autopilot: false })
    const stamp = db.db.prepare('UPDATE todos SET created_at = ?, updated_at = ?, lane_entered_at = ? WHERE id = ?')
    for (const [id, phase, age, topic, facts] of [...CARDS, EDITED]) {
      db.createTodo({
        id, projectId: 'release', title: TITLES[id], phase, agentId: 'agent-builder',
        topicId: topic ? (id === 'd-61m' ? long.id : short.id) : '',
        ...(facts ? {
          testGate: { executed: true, exitCode: 0, summary: 'pass 12' },
          review: { verdict: 'APPROVED', summary: '通过', reviewedAt: T - age },
          diffs: [{ file: 'a.js', hunk: '' }, { file: 'b.js', hunk: '' }],
        } : {}),
      })
      const at = T - age
      stamp.run(at - H, id === 'd-edited' ? T - 2 * H : at, at, id)
    }
  } finally {
    db.close()
  }
}

const clockFixture = T => `(() => {
  const realNow = Date.now.bind(Date)
  let shift = ${T} - realNow()
  Date.now = () => realNow() + shift
  const minute = new Map(), realSet = window.setInterval, realClear = window.clearInterval
  let seq = 1e9
  window.setInterval = (fn, ms, ...args) => {
    if (ms !== 60000) return realSet(fn, ms, ...args)
    minute.set(++seq, fn)
    return seq
  }
  window.clearInterval = id => { if (!minute.delete(id)) realClear(id) }
  window.k147Tick = ms => { shift += ms; for (const fn of minute.values()) fn(); return minute.size }
  window.k147Measure = () => {
    const box = el => { const b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height } }
    const leafSel = '.ic-todo-card-owner, .ic-todo-card-owner-name, .ic-todo-card-model, .ic-fact, .ic-todo-card-topic, .ic-todo-card-topic-text'
    return [...document.querySelectorAll('.ic-todo-card[data-flip-id]')].map(card => {
      const age = card.querySelector('.ic-todo-card-done-age')
      const row = { id: card.dataset.flipId, lane: card.dataset.lane, ages: card.querySelectorAll('.ic-todo-card-done-age').length }
      if (!age) return row
      const foot = card.querySelector('.ic-todo-card-foot')
      const cs = getComputedStyle(card)
      const leaves = [...foot.querySelectorAll(leafSel)].filter(el => el.getBoundingClientRect().width > 0)
      const widths = () => leaves.map(el => [el.className.split(' ')[0], Math.round(el.getBoundingClientRect().width * 100) / 100])
      const withAge = widths()
      age.style.display = 'none'
      void foot.offsetHeight
      const withoutAge = widths()
      age.style.display = ''
      void foot.offsetHeight
      const a = box(age), f = box(foot), c = box(card)
      const range = document.createRange()
      range.selectNodeContents(age)
      const textW = range.getBoundingClientRect().width
      const overlaps = leaves.filter(el => {
        if (el.contains(age)) return false
        const o = box(el)
        return Math.min(o.r, a.r) - Math.max(o.l, a.l) > 0.5 && Math.min(o.b, a.b) - Math.max(o.t, a.t) > 0.5
      }).map(el => el.className.split(' ')[0])
      return {
        ...row, text: age.textContent, unit: age.dataset.doneUnit, n: Number(age.dataset.doneN), title: age.title,
        host: age.parentElement.className.split(' ')[0],
        rightGap: f.r - a.r, insideCard: a.l >= c.l + parseFloat(cs.paddingLeft) - 0.5 && a.r <= c.r - parseFloat(cs.paddingRight) + 0.5,
        // Same line = starts above the age's vertical centre (items of different heights are centred on a line).
        lastLine: leaves.every(el => el.contains(age) || box(el).t <= (a.t + a.b) / 2), belowFootTop: a.t >= f.t,
        insideFoot: a.b <= f.b + 0.5, textFits: textW <= a.w + 0.5, clipped: age.scrollWidth > age.clientWidth,
        overlaps, squeezed: JSON.stringify(withAge) !== JSON.stringify(withoutAge), withAge, withoutAge,
        cardOverflow: card.scrollWidth - card.clientWidth, color: getComputedStyle(age).color,
        age: a, leaves: leaves.map(el => [el.className.split(' ')[0], el.textContent, box(el)]),
      }
    })
  }
})()`

renderTest('#147 真渲染：已完成卡右下角显示完成时长，中英文 × 桌面/手机，分钟 tick 刷新，未完成卡无此元素', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k147-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const T = Date.now()
    seed(join(root, 'data'), T)
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: clockFixture(T) })
    if (evidence) mkdirSync(evidence, { recursive: true })
    const report = { browser: (await send('Browser.getVersion')).product, kernel: 'main.mjs --no-engine', clock: 'Date.now starts at the seed time T on each navigation; the board 60s interval is fired by the test', runs: [] }
    const byId = id => `document.querySelector('[data-testid="${id}"]')`
    const all = [...CARDS, EDITED]
    const doneIds = all.filter(c => c[1] === 'done').map(c => c[0])

    for (const [locale, width, height, theme] of [['zh', 1440, 900, 'light'], ['en', 1440, 900, 'dark'], ['zh', 390, 844, 'dark'], ['en', 390, 844, 'light']]) {
      const phone = width <= 860
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: phone ? 2 : 1, mobile: phone })
      await send('Page.navigate', { url: kernel.base + '/?theme=' + theme })
      await waitFor(() => evaluate(`!!document.body`), 'body')
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}'); true`)
      await send('Page.navigate', { url: kernel.base + '/?theme=' + theme })
      await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}') && !!${byId(phone ? 'phone-board' : 'lane-done')}`), 'board ' + locale + width)
      if (phone) await evaluate(`${byId('phone-board')}.click(); true`)
      await waitFor(() => evaluate(`${doneIds.map(id => `!!${byId('todo-card-done-age-' + id)}`).join(' && ')}`), 'done ages ' + locale + width)

      const check = async (stage, expectIdx) => {
        const rows = await waitFor(async () => {
          const got = await evaluate('k147Measure()')
          const ok = doneIds.every(id => {
            const r = got.find(x => x.id === id)
            const want = all.find(c => c[0] === id)[expectIdx]
            return r && r.unit === want[0] && r.n === want[1]
          })
          return ok && got
        }, `${stage} ${locale} ${width}`)
        for (const [id, phase, , , , ...expect] of all) {
          const r = rows.find(x => x.id === id)
          assert.ok(r, `${id} rendered (${locale} ${width})`)
          const want = expect[expectIdx - 5]
          const at = `${stage} ${locale} ${width} ${id}`
          if (!want) {
            assert.equal(r.ages, 0, `${at}: ${phase} card has no done-age element`)
            continue
          }
          assert.equal(r.lane, 'done', at)
          assert.equal(r.ages, 1, at)
          assert.equal(r.text, LABEL[locale][want[0]](want[1]), at)
          assert.match(r.title, locale === 'zh' ? /^完成于 \d\d\/\d\d \d\d:\d\d$/ : /^Completed \d\d\/\d\d,? \d\d:\d\d$/, at)
          assert.ok(Math.abs(r.rightGap) <= 1, `${at}: right-aligned to the foot (gap ${r.rightGap})`)
          assert.ok(r.insideCard && r.insideFoot && r.belowFootTop, `${at}: inside the card content box and foot`)
          assert.ok(r.lastLine, `${at}: on the foot's last line ${JSON.stringify({ age: r.age, leaves: r.leaves })}`)
          assert.deepEqual(r.overlaps, [], `${at}: overlaps nothing`)
          assert.ok(r.textFits && !r.clipped, `${at}: text not truncated`)
          assert.equal(r.squeezed, false, `${at}: owner / model / facts / topic widths unchanged (${JSON.stringify(r.withAge)} vs ${JSON.stringify(r.withoutAge)})`)
          assert.ok(r.cardOverflow <= 0, `${at}: no card overflow`)
          const topic = all.find(c => c[0] === id)[3]
          assert.equal(r.host, topic ? 'ic-todo-card-foot-tail' : (all.find(c => c[0] === id)[4] ? 'ic-todo-card-facts' : 'ic-todo-card-foot-tail'), at)
        }
        const geo = await evaluate(`({ docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          scrolledX: [...document.querySelectorAll('*')].filter(e => e.scrollLeft > 0 && !e.closest('.ic-kanban-grid')).length })`)
        assert.equal(geo.docOverflow, 0, `${stage} ${locale} ${width}: no horizontal page overflow`)
        assert.equal(geo.scrolledX, 0)
        return rows
      }

      const before = await check('before', 5)
      // The long topic on d-61m cannot share its line with the age, so the age wraps below, right-aligned.
      const wrapped = before.find(r => r.id === 'd-61m')
      const shot = async name => {
        if (!evidence) return
        const rect = await evaluate(`(() => {
          const lane = ${byId('lane-done')}
          lane.scrollIntoView({ block: 'start' })
          const b = lane.getBoundingClientRect()
          return { x: Math.max(0, b.left), y: Math.max(0, b.top), width: Math.min(b.width, innerWidth), height: Math.min(b.height, innerHeight - Math.max(0, b.top)) }
        })()`)
        await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
        const full = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(evidence, `${name}.png`), Buffer.from(full.data, 'base64'))
        const lane = await send('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 1 } })
        writeFileSync(join(evidence, `${name}-done-lane.png`), Buffer.from(lane.data, 'base64'))
      }
      const tag = `${locale}-${phone ? 'phone' : 'desktop'}-${theme}`
      await shot(tag)
      assert.equal(await evaluate('k147Tick(60000)') >= 1, true, 'board minute interval captured')
      const after = await check('after-tick', 6)
      await shot(tag + '-after-tick')
      report.runs.push({
        locale, viewport: [width, height], theme,
        cards: before.map(r => ({ id: r.id, lane: r.lane, before: r.text ?? null, after: after.find(x => x.id === r.id)?.text ?? null, host: r.host, rightGap: r.rightGap, overlaps: r.overlaps, squeezed: r.squeezed })),
        wrappedBelowTopic: wrapped ? { host: wrapped.host, lastLine: wrapped.lastLine } : null,
      })
    }
    if (evidence) writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
