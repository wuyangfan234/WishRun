// @tier render @area cards
// #370 Real render of the Wish Desk with more cards than one page holds: the handled tab and the notes are paged by the
// kernel and reach the last card, archived cards have their own filter and come back, a link opens a card on any page,
// the badges do not follow the page, and the pager fits a phone.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const q = JSON.stringify
const MINUTE = 60_000

const PAGE_SETUP = `
  localStorage.setItem('infinite-code:locale', 'zh')
  window.pageErrors = []
  addEventListener('error', e => pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
  window.byId = id => document.querySelector('[data-testid="' + id + '"]')
  window.shown = () => byId('deck-active-card')?.dataset.cardId || ''
  window.rows = () => [...document.querySelectorAll('[data-row-id]')].map(el => el.dataset.rowId)
  window.info = () => byId('deck-pager-info')?.innerText || ''
  window.toasts = () => [...document.querySelectorAll('.ic-toast-text')].map(el => el.innerText)
`

function pagesTest(name, body) {
  renderTest(name, { skip: !binary && '未找到 Chromium 或 Chrome', timeout: 90000 }, async (signal, t) => {
    const [debugPort] = await freePorts(1)
    const root = makeTempRoot('ic-k370-')
    let web, browser, page
    const core = createCoreEngine({ dataDir: root, workspaceDir: root, adapters: new Map(), log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      await core.orchestrator.startupRecovery
      core.db.updateSettings({ onboardingCompleted: true })
      web = createStandaloneServer({ core })
      const { port } = await web.listen(0)
      browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
      page = await openPage(debugPort)
      const { evaluate, send } = page
      const wait = expr => waitFor(() => evaluate(expr), expr)
      await send('Page.enable')
      await send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SETUP })
      const project = core.db.createProject({ name: '星图', autoDispatch: false })
      const topic = core.db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
      await body({
        core, db: core.db, project, evaluate, send, wait,
        // `count` cards a minute apart; the first one is the newest.
        cards: (count, { kind = 'decision', status = 'open', title = '卡片', age = 0 } = {}) => Array.from({ length: count }, (_, i) => {
          const { id } = core.db.createCard({
            kind, projectId: project.id, topicId: topic.id, title: `${title} ${i + 1}`,
            ...(kind === 'decision' ? { questions: [{ id: 'q', prompt: '选哪套？', options: [{ id: 'a', label: '线性' }, { id: 'b', label: '填充' }] }] } : {}),
          })
          const at = Date.now() - (age + i) * MINUTE
          core.db.db.prepare('UPDATE cards SET status = ?, created_at = ?, updated_at = ? WHERE id = ?').run(status, at, at, id)
          return id
        }),
        size: (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, mobile: width < 700, deviceScaleFactor: 1 }),
        open: async (query = '') => {
          await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&topic=${topic.id}${query}` })
          await wait("document.readyState === 'complete' && !!byId('approval-inbox-btn')")
        },
        settle: async () => {
          await waitCssSettled(evaluate, '[data-testid="card-deck-stage"]')
          await settleFrames(evaluate)
        },
        // A real click, so a button that is covered or cut off fails here.
        click: async id => {
          await wait(`(el => !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true')(byId(${q(id)}))`)
          await evaluate(`byId(${q(id)}).scrollIntoView({ block: 'nearest' })`)
          const at = await evaluate(`(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))(byId(${q(id)}).getBoundingClientRect())`)
          // What lies under the pointer is the button or a part of it, such as the count of a tab. Which part depends on the font.
          assert.equal(await evaluate(`(hit => (byId(${q(id)}).contains(hit) ? ${q(id)} : hit?.closest('[data-testid]')?.dataset.testid))(document.elementFromPoint(${at.x}, ${at.y}))`), id)
          for (const type of ['mousePressed', 'mouseReleased']) {
            await send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
          }
        },
      })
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
      removeTempRoot(root)
    }
  })
}

const TOPBAR = "document.querySelector('.ic-inbox-pill-count').innerText"

pagesTest('#370 真渲染：已处理逐页看得到最后一张，归档与恢复立即生效，末页清空退回前一页，顶栏角标不变；新提问随到随见', async ({ core, db, project, evaluate, send, wait, cards, size, open, settle, click }) => {
  const waiting = cards(3, { title: '待拍板' })
  const done = cards(101, { status: 'resolved', title: '已处理', age: 10 })
  const filed = cards(12, { status: 'declined', title: '早已归档', age: 500 })
  for (const id of filed) db.setCardArchived(id, true)
  await size(1440, 900)
  await open()
  await click('approval-inbox-btn')
  await wait(`shown() === ${q(waiting[2])}`)
  await wait("byId('deck-count-closed').innerText === '101'") // all of them, without the archived ones

  await click('deck-tab-closed')
  await wait(`info() === '共 101 条 · 第 1/3 页（本页 1–50）' && shown() === ${q(done[0])}`)
  assert.deepEqual(await evaluate('rows()'), done.slice(0, 50))
  assert.equal(await evaluate("byId('deck-page-prev').getAttribute('aria-disabled')"), 'true')
  await evaluate("byId('deck-list').scrollTop = 900")
  await click('deck-page-next')
  await wait(`info() === '共 101 条 · 第 2/3 页（本页 51–100）' && shown() === ${q(done[50])}`)
  assert.deepEqual(await evaluate('rows()'), done.slice(50, 100))
  assert.equal(await evaluate("byId('deck-list').scrollTop"), 0, '新的一页从头看起')
  // The shortcut walks the page that is shown, and round again at its end.
  const step = async key => send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key === ']' ? 'BracketRight' : 'BracketLeft', modifiers: 12 })
  await step(']')
  await wait(`shown() === ${q(done[51])}`)
  await step('[')
  await step('[')
  await wait(`shown() === ${q(done[99])}`)
  assert.deepEqual([await evaluate(TOPBAR), await evaluate("byId('deck-count-open').innerText")], ['3', '3'], '翻页不影响待拍板数')

  // A larger page keeps the card on screen.
  await click('deck-page-size-100')
  await wait("info() === '共 101 条 · 第 1/2 页（本页 1–100）'")
  assert.equal(await evaluate('shown()'), done[99])
  await click('deck-page-size-50')
  await wait("info() === '共 101 条 · 第 2/3 页（本页 51–100）'")
  assert.equal(await evaluate('shown()'), done[99])

  // The only card of the last page is archived: back to the page before it.
  await click('deck-page-3')
  await wait(`info() === '共 101 条 · 第 3/3 页（本页 101–101）' && shown() === ${q(done[100])}`)
  assert.equal(await evaluate("byId('deck-page-next').getAttribute('aria-disabled')"), 'true')
  const before = { ...db.db.prepare('SELECT * FROM cards WHERE id = ?').get(done[100]) }
  await click('deck-btn-archive')
  await wait(`info() === '共 100 条 · 第 2/2 页（本页 51–100）' && toasts().some(s => s === '已归档：已处理 101')`)
  assert.equal(await evaluate("byId('deck-count-closed').innerText"), '100')
  assert.deepEqual({ ...db.db.prepare('SELECT * FROM cards WHERE id = ?').get(done[100]), archived_at: 0 }, before)
  await wait(`shown() === ${q(done[50])}`)

  // Archived cards have their own list. Restoring takes the card out of it.
  await click('deck-archive-archived')
  await wait(`info() === '共 13 条 · 第 1/1 页（本页 1–13）' && shown() === ${q(done[100])}`)
  assert.deepEqual(await evaluate('rows()'), [done[100], ...filed])
  assert.equal(await evaluate("!!byId('deck-archived-badge') && !byId('deck-btn-archive') && !byId('deck-page-next')"), true)
  assert.match(await evaluate(`byId('deck-row-${filed[0]}').innerText`), /已拒绝 · 已归档/)
  await click('deck-btn-unarchive')
  await wait(`info() === '共 12 条 · 第 1/1 页（本页 1–12）' && shown() === ${q(filed[0])}`)
  assert.equal(db.getCard(done[100]).archivedAt, 0)
  await click('deck-archive-all')
  await wait("info() === '共 113 条 · 第 1/3 页（本页 1–50）'")
  // Both sorts are listed here: the card stays, with the other button.
  await click('deck-btn-archive')
  await wait(`shown() === ${q(done[0])} && !!byId('deck-btn-unarchive') && !!byId('deck-archived-badge')`)
  await wait("byId('deck-count-closed').innerText === '100'") // always the cards that are not archived
  await click('deck-archive-active')
  await wait(`info() === '共 100 条 · 第 1/2 页（本页 1–50）' && !rows().includes(${q(done[0])})`)

  // Archived somewhere else: the list follows by itself, filled up from the next page.
  await core.orchestrator.setCardArchived({ cardId: done[1], archived: true, caller: 'user' })
  await wait(`info() === '共 99 条 · 第 1/2 页（本页 1–50）' && rows().length === 50 && !rows().includes(${q(done[1])})`)
  assert.equal(await evaluate(TOPBAR), '3')
  await settle()
  await click('deck-tab-open')
  await wait(`shown() === ${q(waiting[2])} && !byId('deck-archive-active')`)

  // `ask_user` sends no card event of its own. Its card comes in all the same, and again when it is asked anew after
  // having been put aside; the card being read stays.
  const basemaps = db.createTopic({ projectId: project.id, title: '底图', autopilot: false })
  const ask = title => core.orchestrator.askUser({ topicId: basemaps.id, title, options: ['合并', '保留'] })
  const { card } = await ask('合并两份底图？')
  const came = title => wait(`info().startsWith('共 4 条') && /新到达 1 张/.test(byId('deck-new-arrival-pill')?.innerText) && byId('deck-row-${card.id}')?.innerText.includes(${q(title)})`)
  await came('合并两份底图？')
  await core.orchestrator.putAsideCard({ cardId: card.id, offerId: card.offerId, caller: 'user' })
  await wait("info().startsWith('共 3 条') && !byId('deck-new-arrival-pill')")
  const again = await ask('两份底图合成一份？')
  assert.equal(again.card.id, card.id)
  await came('两份底图合成一份？')
  assert.equal(await evaluate('shown()'), waiting[2])
  await click('deck-arrival-jump')
  await wait(`shown() === ${q(card.id)}`)
})

pagesTest('#370 真渲染：两百条以后的说明看得到、按页已读并说清其他页还剩几条；链接直达别页和已归档的卡', async ({ db, evaluate, wait, cards, size, open, settle, click }) => {
  const waiting = cards(2, { title: '待拍板' }).toReversed()
  const notes = cards(230, { kind: 'note', title: '说明', age: 10 }).toReversed() // the longest wait first
  const closed = cards(70, { status: 'resolved', title: '已处理', age: 10 })
  const [filed] = cards(1, { status: 'resolved', title: '早已归档', age: 500 })
  db.setCardArchived(filed, true)
  await size(1440, 900)
  await open()
  await click('approval-inbox-btn')
  await wait(`info() === '共 232 条 · 第 1/5 页（本页 1–50）' && shown() === ${q(waiting[0])}`)
  assert.deepEqual(await evaluate("[byId('deck-count-notes').innerText, document.querySelector('[data-testid=deck-group-note] .ic-deck-group-count').innerText]"), ['说明 230', '230'])
  assert.equal(await evaluate("byId('deck-read-all').innerText.trim()"), '本页已读')

  await click('deck-page-5')
  await wait(`info() === '共 232 条 · 第 5/5 页（本页 201–232）'`)
  assert.deepEqual(await evaluate('rows()'), notes.slice(198))
  await click('deck-read-all')
  await wait("toasts().includes('32 条说明已读。其他页还有 198 条未读。') && info() === '共 200 条 · 第 4/4 页（本页 151–200）'")
  assert.deepEqual(notes.map(id => db.getCard(id).status), notes.map((_, i) => (i < 198 ? 'open' : 'resolved')), '只读掉当前页上的')
  await wait(`${TOPBAR} === '2' && byId('deck-count-notes').innerText === '说明 198'`)
  // This page has notes only, and something still waits: the desk says where.
  assert.match(await evaluate("byId('deck-empty-state')?.innerText || ''"), /这一页没有要你拍板的[\s\S]*还有 2 张待拍板，在第一页/)
  await click('deck-empty-go-pending')
  await wait(`shown() === ${q(waiting[0])} && info().includes('第 1/4 页')`)

  // Deciding moves on within the page.
  await click('deck-opt-q-a')
  await click('deck-btn-submit')
  await wait(`shown() === ${q(waiting[1])} && info() === '共 199 条 · 第 1/4 页（本页 1–50）'`)
  assert.equal(db.getCard(waiting[0]).status, 'resolved')
  await wait(`${TOPBAR} === '1'`)

  // A link opens its card, whatever page or list it is in.
  for (const [id, line, tab, archive] of [
    [notes[180], '共 199 条 · 第 4/4 页（本页 151–199）', 'open'],
    [closed[65], '第 2/3 页', 'closed', 'active'],
    [filed, '共 1 条 · 第 1/1 页（本页 1–1）', 'closed', 'archived'],
  ]) {
    await open(`&card=${id}`)
    await wait(`shown() === ${q(id)} && info().includes(${q(line)}) && byId('card-deck-stage').dataset.deckTab === ${q(tab)}`)
    await settle()
    const place = await evaluate(`(() => { const r = byId('deck-row-${id}').getBoundingClientRect(), l = byId('deck-list').getBoundingClientRect(); return r.top >= l.top && r.bottom <= l.bottom })()`)
    assert.equal(place, true, '那一行就在眼前')
    if (archive) assert.equal(await evaluate(`byId('deck-archive-${archive}').getAttribute('aria-pressed')`), 'true')
  }
  assert.equal(await evaluate("!!byId('deck-btn-unarchive')"), true)
})

pagesTest('#370 真渲染：分页栏与归档筛选在 320～1440 宽度都不溢出，手机上够手指点', async ({ evaluate, wait, cards, size, open, settle, click }) => {
  cards(560, { status: 'resolved', title: '已处理' })
  await size(1440, 900)
  await open()
  await click('approval-inbox-btn')
  await click('deck-tab-closed')
  await click('deck-page-2')
  await wait("info().includes('第 2/12 页')")
  for (const n of [3, 4, 5, 6]) await click(`deck-page-${n}`)
  await wait("info() === '共 560 条 · 第 6/12 页（本页 251–300）'")
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.ic-deck-pages > *')].map(el => el.innerText.trim())"), ['上一页', '1', '…', '5', '6', '7', '…', '12', '下一页'])
  for (const [width, height] of [[1440, 900], [1120, 760], [861, 800], [390, 844], [360, 740], [320, 640]]) {
    const phone = width <= 860
    await size(width, height)
    await settle()
    if (phone && await evaluate("byId('deck-back-to-list')?.getClientRects().length > 0")) await click('deck-back-to-list')
    await settle()
    const m = await evaluate(`(() => {
      const box = el => { const r = el.getBoundingClientRect(); return { id: el.dataset.testid || el.className, left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height } }
      const side = byId('deck-side')
      return {
        page: document.documentElement.scrollWidth, side: box(side), pager: box(byId('deck-pager')), list: box(byId('deck-list')), stage: box(byId('card-deck-stage')),
        inside: [...side.querySelectorAll('.ic-deck-filter *, .ic-deck-pager *')].filter(el => !el.closest('svg')).map(box),
        buttons: [...side.querySelectorAll('.ic-deck-filter button, .ic-deck-pager button')].map(el => {
          const r = el.getBoundingClientRect()
          return { ...box(el), hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button') === el, text: el.scrollWidth <= el.clientWidth }
        }),
      }
    })()`)
    const at = `${width}×${height}`
    assert.ok(m.page <= width, `${at}：页面无横向滚动`)
    assert.deepEqual(m.inside.filter(b => b.left < m.side.left - 0.5 || b.right > m.side.right + 0.5), [], `${at}：都在左栏内`)
    assert.deepEqual(m.buttons.filter(b => !b.hit || !b.text || b.h < (phone ? 40 : 22) || (phone && b.w < 40)), [], `${at}：按钮点得到、字不截断、够大`)
    const row = m.buttons.filter(b => /^deck-page-(\d+|prev|next)$/.test(b.id)).toSorted((a, b) => a.left - b.left)
    assert.equal(row.length, 7)
    assert.ok(row.every((b, i) => Math.abs(b.top - row[0].top) < 1 && (i === 0 || b.left >= row[i - 1].right - 0.5)), `${at}：页码一行排开，互不重叠`)
    assert.ok(Math.abs(m.pager.bottom - m.stage.bottom) <= 2 && m.list.bottom <= m.pager.top + 0.5, `${at}：固定在底部，不盖住列表`)
    assert.ok(m.list.h > 300, `${at}：列表还有地方`)
  }
  await size(390, 844)
  await settle()
  await click('deck-page-next')
  await wait("info() === '共 560 条 · 第 7/12 页（本页 301–350）'")
  assert.equal(await evaluate("byId('deck-detail').getClientRects().length"), 0, '手机翻页后仍停在列表')
})
