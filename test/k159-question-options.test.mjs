// @tier render @area cards
// k159 / #346 Card detail drawer, pending question on phones and desktop: the drawer shows a summary (title, number of
// questions, the first one) and the way to its card on the Wish Desk, where it is answered. Long sentences, repo paths
// and tokens without any break opportunity stay inside the card. The question is seeded without a card, as an older
// kernel left it: the boot backfill gives it one.
// The sibling decision surfaces of the drawer (plan approval, deploy approval, unreviewed merge) are measured in the
// same pass; the workbench waiting card is covered by test/waiting-overflow.test.mjs.
// IC_K159_EVIDENCE=1 node --test test/k159-question-options.test.mjs also writes screenshots + report.json to
// evidence/k159-question-options/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(repo, rel), 'utf8')

/** Rule body of `selector {` inside `css` (first match), without the braces. */
function ruleBody(css, selector, from = 0) {
  const at = css.indexOf(`${selector} {`, from)
  assert.ok(at >= 0, `missing rule ${selector}`)
  return css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at))
}

test('k159 / #346 抽屉与聊天区只放决策摘要：长词可断、首题限高、手机端按钮整行；两处都不再提交答复', () => {
  const css = read('frontend/src/styles/app.css')
  assert.match(ruleBody(css, '.ic-card.ic-question-card'), /overflow-wrap: anywhere;/)
  assert.match(ruleBody(css, '.ic-waiting-card'), /overflow-wrap: anywhere;/)
  assert.match(ruleBody(css, '.ic-decision-notice-brief'), /-webkit-line-clamp: 3;/)
  const phone = css.indexOf('@media (max-width: 860px) {', css.indexOf('.ic-decision-notice.is-put-aside {'))
  assert.match(ruleBody(css, '.ic-decision-notice > .ic-btn', phone), /align-self: stretch;/)
  assert.match(ruleBody(css, '.ic-card.ic-plan-card > .ic-input-row', phone), /flex-wrap: wrap;/, 'plan note + two actions wrap on phones')
  assert.match(read('web/dist/app.css'), /\.ic-decision-notice-brief\{[^}]*-webkit-line-clamp:3/, 'web/dist ships the rules')
  for (const name of ['TodoDetailDrawer', 'WorkbenchView']) {
    const jsx = read(`frontend/src/components/${name}.jsx`)
    assert.match(jsx, /<DecisionNotice\s/, name)
    assert.doesNotMatch(jsx, /answer_question|clear-topic-waiting|replyToWaiting: true|resolve-card/, `${name} never answers a decision`)
  }
  assert.match(read('frontend/src/components/TodoDetailDrawer.jsx'), /<div className="ic-card ic-plan-card" /)
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: kernel (--no-engine) + Chromium, drawer opened through the ?todo= deep link, measured at every width.

const binary = findChromium()
const evidence = process.env.IC_K159_EVIDENCE === '1' && evidenceOut('k159-question-options')

// No space, hyphen or slash: Chromium finds no break opportunity in it without overflow-wrap.
const TOKEN = 'PendingQuestionOptionWithoutAnyBreakOpportunityFromTheCardDetailDrawerOnPhones'
const OPTIONS = [
  { id: 'a', label: 'A. 授权在本卡单独提交修复 test/k149-ui-polish.test.mjs 两处，然后重跑全量 npm test 直到 rc=0 再交付' },
  { id: 'b', label: 'B. 不改 k149，先把门禁失败原样记入交付报告，另开一张卡专门修 test/k149-ui-polish.test.mjs 的临时目录登记' },
  { id: 'c', label: `C. 只读排查后再决定：${TOKEN}` },
  { id: 'd', label: 'D. 稍后再定' },
]
const NOTE = '先修两处再全量'
// [key, title, phase, kind, extra]
const CARDS = [
  ['question', '收尾门禁：k149 两处系统临时目录未登记导致全量 npm test rc=1', 'confirm', 'code', {
    question: {
      title: '全量门禁 rc=1：test/k149-ui-polish.test.mjs 两处未走 makeTempRoot，怎么处理？',
      why: `失败用例在 test/k149-ui-polish.test.mjs，日志标识 ${TOKEN}。`,
      recommendation: '选 A：改动只有两行，同卡修完即可交付。',
      options: OPTIONS, askedAt: Date.now(), answeredAt: 0, answeredOptionId: '', answeredText: '',
    },
  }],
  ['plan', '方案确认：任务卡详情待确认选项窄屏换行', 'confirm', 'code', {
    plan: '## 实施方案\n1. 在 `frontend/src/styles/app.css` 给 `.ic-btn.ic-question-option` 加换行约束。\n2. 新增真渲染测试 `test/k159-question-options.test.mjs`，在 390px 下逐个量选项按钮。',
  }],
  ['deploy', '部署红线：把官网静态资源同步到线上目录', 'todo', 'deploy', {}],
  ['unreviewed', '待合入：未经独立审查的代码卡', 'review', 'code', {}],
]
const WIDTHS = [[360, 740], [390, 844], [430, 932], [1280, 800], [1440, 900]]
const COMBOS = [['zh', 'light'], ['en', 'dark']]

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  const ids = {}
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'repo', name: '工作台', autoDispatch: false })
    for (const [key, title, phase, kind, extra] of CARDS) ids[key] = db.createTodo({ projectId: 'repo', title, phase, kind, agentId: 'agent-builder', ...extra }).id
  } finally {
    db.close()
  }
  return ids
}

const measureFixture = `(() => {
  const box = el => { const b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height } }
  const inner = el => {
    const cs = getComputedStyle(el), b = el.getBoundingClientRect(), px = k => parseFloat(cs[k]) || 0
    return { l: b.left + px('borderLeftWidth') + px('paddingLeft'), r: b.right - px('borderRightWidth') - px('paddingRight') }
  }
  // Text line boxes of an element (merged per visual line).
  const lines = el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    const out = []
    for (const r of range.getClientRects()) {
      if (r.width < 0.5) continue
      const mid = (r.top + r.bottom) / 2
      const line = out.find(x => mid > x.t && mid < x.b)
      if (line) { line.l = Math.min(line.l, r.left); line.r = Math.max(line.r, r.right) }
      else out.push({ l: r.left, r: r.right, t: r.top, b: r.bottom })
    }
    return out.sort((a, b) => a.t - b.t)
  }
  const clipped = el => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight
  // Anything inside a decision card that leaves the card's content box sideways (boxes and text lines).
  const offenders = card => {
    const c = inner(card), out = []
    for (const el of [...card.children, ...card.querySelectorAll('button, input')]) {
      const b = box(el)
      if (b.w < 0.5) continue
      const name = (el.className && String(el.className)) || el.tagName.toLowerCase()
      if (b.l < c.l - 0.5 || b.r > c.r + 0.5) out.push({ what: 'box', name, l: b.l, r: b.r })
      for (const x of lines(el)) if (x.l < c.l - 0.5 || x.r > c.r + 0.5) { out.push({ what: 'text', name, l: x.l, r: x.r }); break }
      if (el.matches('button') && clipped(el)) out.push({ what: 'clipped', name, text: el.textContent.trim().slice(0, 24) })
    }
    return out
  }
  window.k159Measure = () => {
    const drawer = document.querySelector('.ic-drawer')
    const body = drawer && drawer.querySelector('.ic-modal-body')
    if (!body) return null
    const cards = [...body.querySelectorAll(':scope > .ic-card')].filter(el => el.getBoundingClientRect().width > 0)
    const card = body.querySelector('.ic-question-card')
    let question = null
    if (card) {
      const [title, badge] = card.querySelector('.ic-decision-notice-head').children
      const brief = card.querySelector('.ic-decision-notice-brief'), open = card.querySelector('[data-testid="decision-open-desk"]')
      question = {
        cardId: card.dataset.cardId, content: inner(card), buttons: card.querySelectorAll('button, input, textarea').length,
        title: { text: title.textContent, lines: lines(title).length }, badge: { text: badge.textContent, lines: lines(badge).length },
        brief: { text: brief.textContent, h: brief.clientHeight, lineHeight: parseFloat(getComputedStyle(brief).lineHeight), lines: lines(brief).length },
        open: { ...box(open), text: open.textContent.trim(), clipped: clipped(open), lines: lines(open).length },
      }
    }
    return {
      vw: innerWidth, vh: innerHeight, drawer: box(drawer), question,
      cards: cards.map(card => ({ title: (card.querySelector('.ic-card-title') || card).textContent.trim().slice(0, 40), ...box(card), offenders: offenders(card) })),
      overflow: {
        doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        drawer: drawer.scrollWidth - drawer.clientWidth, body: body.scrollWidth - body.clientWidth,
        scrolledX: [...drawer.querySelectorAll('*')].filter(e => e.scrollLeft > 0).length,
      },
    }
  }
  // Same numbers across two frames = the drawer finished sliding in and the layout is stable.
  window.k159Settled = async () => {
    await document.fonts.ready
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    const a = JSON.stringify(k159Measure())
    await frame()
    const b = JSON.stringify(k159Measure())
    return a === b ? JSON.parse(b) : null
  }
  // Scroll an element into view and return its centre (for real mouse clicks) and whether the centre hits it.
  window.k159Centre = el => {
    el.scrollIntoView({ block: 'center', inline: 'nearest' })
    const b = el.getBoundingClientRect(), x = (b.left + b.right) / 2, y = (b.top + b.bottom) / 2
    const hit = document.elementFromPoint(x, y)
    return { x, y, hit: !!hit && (hit === el || el.contains(hit)) }
  }
})()`

const r1 = n => Math.round(n * 10) / 10

/** Every geometry rule of the spec; returns the list of violations (empty = pass). */
function judge(m, { phone, key }) {
  const p = []
  for (const [k, v] of Object.entries(m.overflow)) if (v > 0) p.push(`overflow ${k}=${v}`)
  if (m.drawer.r > m.vw + 0.5) p.push(`drawer leaves the viewport (${r1(m.drawer.r)} > ${m.vw})`)
  for (const card of m.cards) for (const o of card.offenders) p.push(`card "${card.title}": ${o.what} ${o.name}${o.r ? ` right ${r1(o.r)}` : ''}`)
  if (key !== 'question') return p
  const q = m.question
  if (!q) return [...p, 'question card not rendered']
  if (!q.cardId) p.push('the summary does not name its card')
  if (q.buttons !== 1) p.push(`${q.buttons} controls in the summary, expected only the way to the desk`)
  if (!q.title.text.includes('k149-ui-polish')) p.push(`title "${q.title.text}"`)
  if (!q.brief.text.includes(TOKEN)) p.push('the reason is missing')
  if (!/1/.test(q.badge.text) || q.badge.lines !== 1) p.push(`question count "${q.badge.text}" on ${q.badge.lines} line(s)`)
  if (q.brief.h > q.brief.lineHeight * 3 + 1) p.push(`the summary is ${r1(q.brief.h)}px tall, more than three lines`)
  if (q.open.clipped || q.open.lines !== 1) p.push('the button to the desk is clipped or wraps')
  const width = q.content.r - q.content.l
  if (phone) {
    if (q.title.lines < 2) p.push('the long title did not wrap')
    if (q.open.h < 40) p.push(`button ${r1(q.open.h)}px tall < 40px on a phone`)
    if (Math.abs(q.open.w - width) > 1) p.push(`button is not a full-width row (${r1(q.open.w)}px)`)
  } else if (q.open.w > width / 2) p.push(`desktop button stretched to ${r1(q.open.w)}px`)
  return p
}

renderTest('k159 真渲染：任务卡详情的决策摘要 360/390/430 手机与 1280/1440 桌面不撑破，中英 × 明暗；同屏方案确认/部署放行/未审合入卡不溢出；真点击「去许愿台处理」定位同一张卡并答复', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k159-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const ids = seed(join(root, 'data'))
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: measureFixture })
    if (evidence) mkdirSync(evidence, { recursive: true })
    const report = { browser: (await send('Browser.getVersion')).product, kernel: 'main.mjs --no-engine', cases: [] }
    const problems = []
    const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: width <= 860 ? 2 : 1, mobile: width <= 860 })
    const click = async (x, y) => {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
      }
    }
    const settled = (width, what) => waitFor(async () => {
      const got = await evaluate('k159Settled()')
      return got && got.vw === width && got.drawer.r <= width + 0.5 && got
    }, what)
    const shot = async (name, m) => {
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: m.drawer.l, y: 0, width: m.drawer.w, height: m.vh, scale: 1 } })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const tap = async selector => {
      const at = await waitFor(async () => {
        const got = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el && !el.disabled ? k159Centre(el) : null })()`)
        return got?.hit && got
      }, `${selector} is hittable`)
      await click(at.x, at.y)
    }

    for (const [locale, theme] of COMBOS) {
      for (const [key] of CARDS) {
        await viewport(...WIDTHS[0])
        await openWithPreferences(page, `${kernel.base}/?theme=${theme}&welcome=0&todo=${ids[key]}`, { locale }, signal)
        await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}')`), `theme/locale ${locale} ${theme}`)
        await waitFor(() => evaluate(`!!document.querySelector('.ic-drawer .ic-modal-body > .ic-card')${key === 'question' ? ' && !!k159Measure()?.question' : ''}`), `${key} card`)
        for (const [width, height] of WIDTHS) {
          const phone = width <= 860
          await viewport(width, height)
          await evaluate("document.querySelector('.ic-drawer .ic-modal-body').scrollTop = 0; true")
          const m = await settled(width, `${locale} ${theme} ${key} ${width}`)
          const issues = judge(m, { phone, key })
          const tag = `${key}-${width}-${locale}-${theme}`
          for (const issue of issues) problems.push(`${tag}: ${issue}`)
          const shotName = evidence && (width <= 430 || width === 1440) && (key === 'question' || width === 390) ? tag : null
          if (shotName) await shot(shotName, m)
          report.cases.push({
            card: key, width, height, locale, theme, problems: issues, screenshot: shotName ? `${shotName}.png` : null,
            overflow: m.overflow, cards: m.cards.map(c => ({ title: c.title, l: r1(c.l), r: r1(c.r), offenders: c.offenders.length })),
            ...(m.question ? {
              cardContent: { l: r1(m.question.content.l), r: r1(m.question.content.r) }, titleLines: m.question.title.lines,
              open: { l: r1(m.question.open.l), r: r1(m.question.open.r), w: r1(m.question.open.w), h: r1(m.question.open.h) },
            } : {}),
          })
        }
      }
    }

    report.problems = problems
    const writeReport = () => evidence && writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    writeReport() // geometry first, so a run that fails below still leaves its measurements

    // Interaction at 390 (phone), real clicks: the summary leads to its own card, and the desk records the answer.
    await viewport(390, 844)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0&todo=${ids.question}` })
    await waitFor(() => evaluate('!!k159Measure()?.question'), 'question card for interaction')
    const { cardId } = (await settled(390, 'summary for interaction')).question
    await tap('[data-testid="decision-open-desk"]')
    await waitFor(() => evaluate(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${JSON.stringify(cardId)} && !document.querySelector('.ic-drawer')`), 'the desk shows the same card and the drawer is gone')
    await tap('[data-testid="deck-opt-q-1-a"]')
    await waitFor(() => evaluate(`document.querySelector('[data-testid="deck-opt-q-1-a"]').dataset.selected === 'true'`), 'option selected')
    await tap('[data-testid="deck-note-input"]')
    await send('Input.insertText', { text: NOTE })
    await tap('[data-testid="deck-btn-submit"]')
    const answered = await waitFor(async () => {
      const res = (await rpc(kernel.base, 'get-todo-detail', { todoId: ids.question })).result
      const q = (res.todo || res).question
      return q?.answeredAt ? q : null
    }, 'answer recorded')
    assert.equal(answered.answeredOptionId, 'a')
    assert.match(answered.answeredText, new RegExp(NOTE))
    report.interaction = { cardId, answeredOptionId: answered.answeredOptionId, answeredText: answered.answeredText }
    writeReport()
    assert.equal(report.cases.length, COMBOS.length * CARDS.length * WIDTHS.length)
    assert.deepEqual(problems, [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
