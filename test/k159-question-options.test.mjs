// k159 Card detail drawer, pending question ("decision needed") card on phones: a long option (a sentence, a repo
// path, a token without any break opportunity) wraps inside its button instead of pushing the button past the card
// and the viewport. Phones stack the options as full-width rows; desktop keeps them inline (a long one wraps at the
// row width). Selecting an option, the note input and "submit reply" keep working.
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
const MARK = 'k159 Card detail pending-question options'

/** Rule body of `selector {` inside `css` (first match), without the braces. */
function ruleBody(css, selector, from = 0) {
  const at = css.indexOf(`${selector} {`, from)
  assert.ok(at >= 0, `missing rule ${selector}`)
  return css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at))
}

/** The k159 block: from its marker comment to the end of its `@media (max-width: 860px)` block (brace-matched). */
function k159Block(css) {
  const at = css.indexOf(MARK)
  assert.ok(at >= 0, 'missing k159 block')
  const open = css.indexOf('@media (max-width: 860px) {', at)
  assert.ok(open > at, 'k159 phone rules must live in an 860px media query')
  let depth = 0
  for (let i = css.indexOf('{', open); i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}' && --depth === 0) return { base: css.slice(at, open), phone: css.slice(open, i + 1) }
  }
  throw new Error('unbalanced k159 media block')
}

const QUESTION_OPTION_DECLS = [
  /white-space: normal;/, /overflow-wrap: anywhere;/, /height: auto;/, /min-height: 28px;/, /text-align: left;/,
  /max-width: 100%;/, /min-width: 0;/, /line-height: 1\.35;/,
]

test('k159 待确认选项换行规则：基础规则可换行不撑宽，手机端纵向整行，JSX 挂上专用类且保留选中态；工作台 waiting 选项规则未被改动', () => {
  const src = readFileSync(join(repo, 'frontend/src/styles/app.css'), 'utf8')
  const { base, phone } = k159Block(src)
  const option = ruleBody(base, '.ic-btn.ic-question-option')
  for (const decl of QUESTION_OPTION_DECLS) assert.match(option, decl, `.ic-btn.ic-question-option needs ${decl}`)
  assert.match(ruleBody(base, '.ic-row.ic-question-options'), /min-width: 0;/)
  assert.match(ruleBody(base, '.ic-card.ic-question-card'), /overflow-wrap: anywhere;/, 'title / why / recommendation break long tokens')
  assert.doesNotMatch(base, /flex-direction|align-items: stretch|flex-wrap/, 'the stacked / wrapped layouts stay on phones')
  const row = ruleBody(phone, '.ic-row.ic-question-options')
  assert.match(row, /flex-direction: column;/)
  assert.match(row, /align-items: stretch;/)
  assert.match(ruleBody(phone, '.ic-card.ic-plan-card > .ic-input-row'), /flex-wrap: wrap;/, 'plan note + two actions wrap on phones')
  // The workbench waiting option (already correct since #86) keeps every wrap declaration.
  const waiting = ruleBody(src, '.ic-btn.ic-waiting-option')
  for (const decl of QUESTION_OPTION_DECLS) assert.match(waiting, decl, `.ic-btn.ic-waiting-option lost ${decl}`)
  const dist = readFileSync(join(repo, 'web/dist/app.css'), 'utf8')
  assert.match(dist, /\.ic-btn\.ic-question-option\{[^}]*overflow-wrap:anywhere/, 'web/dist ships the rules')
  const jsx = readFileSync(join(repo, 'frontend/src/components/TodoDetailDrawer.jsx'), 'utf8')
  assert.match(jsx, /<div key=\{round\} className="ic-card ic-question-card" /)
  assert.match(jsx, /<div className="ic-card ic-plan-card" /)
  assert.match(jsx, /<div className="ic-row ic-question-options">\s*\{openQuestion\.options\.map\(/)
  assert.match(jsx, /className=\{`ic-btn sm ic-question-option\$\{reply\.optionId === oid \? ' primary' : ''\}`\}\s*onClick=\{\(\) => setReply\(\{ \.\.\.reply, optionId: oid \}\)\}/)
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
const LABELS = OPTIONS.map(o => o.label)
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
  window.k159Measure = labels => {
    const drawer = document.querySelector('.ic-drawer')
    const body = drawer && drawer.querySelector('.ic-modal-body')
    if (!body) return null
    const buttons = [...body.querySelectorAll('button')]
    const opts = labels.map(text => buttons.find(b => b.textContent.trim() === text)).filter(Boolean)
    const cards = [...body.querySelectorAll(':scope > .ic-card')].filter(el => el.getBoundingClientRect().width > 0)
    let question = null
    if (opts.length) {
      const card = opts[0].closest('.ic-card'), row = opts[0].parentElement
      const input = card.querySelector('input'), submit = input && input.parentElement.querySelector('button')
      question = {
        card: box(card), content: inner(card), row: box(row), rowInner: inner(row), rowDirection: getComputedStyle(row).flexDirection,
        input: input && box(input), submit: submit && { ...box(submit), clipped: clipped(submit) },
        options: opts.map(el => {
          const ls = lines(el)
          return {
            text: el.textContent.trim(), primary: el.classList.contains('primary'), className: el.className,
            whiteSpace: getComputedStyle(el).whiteSpace, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
            scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, lines: ls.length,
            textOutside: ls.filter(x => x.l < el.getBoundingClientRect().left - 0.5 || x.r > el.getBoundingClientRect().right + 0.5).length,
            ...box(el),
          }
        }),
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
  window.k159Settled = async labels => {
    await document.fonts.ready
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    const a = JSON.stringify(k159Measure(labels))
    await frame()
    const b = JSON.stringify(k159Measure(labels))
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
  if (q.options.length !== LABELS.length) p.push(`expected ${LABELS.length} options, got ${q.options.length}`)
  const right = Math.min(q.content.r, m.vw)
  for (const o of q.options) {
    const tag = o.text.slice(0, 2)
    if (o.scrollWidth > o.clientWidth) p.push(`${tag} scrollWidth ${o.scrollWidth} > clientWidth ${o.clientWidth}`)
    if (o.scrollHeight > o.clientHeight) p.push(`${tag} scrollHeight ${o.scrollHeight} > clientHeight ${o.clientHeight}`)
    if (o.r > right + 0.5) p.push(`${tag} right edge ${r1(o.r)} past card/viewport ${r1(right)}`)
    if (o.l < q.content.l - 0.5) p.push(`${tag} starts left of the card`)
    if (o.textOutside) p.push(`${tag} ${o.textOutside} text line(s) outside the button`)
    if (o.whiteSpace !== 'normal') p.push(`${tag} white-space ${o.whiteSpace}`)
    if (phone && o.h < 40) p.push(`${tag} ${r1(o.h)}px tall < 40px on a phone`)
  }
  const [a, b, c, d] = q.options
  if (phone) {
    if (q.rowDirection !== 'column') p.push(`phone options not stacked (flex-direction ${q.rowDirection})`)
    for (const o of q.options) if (Math.abs(o.w - (q.rowInner.r - q.rowInner.l)) > 1) p.push(`${o.text.slice(0, 2)} not a full-width row (${r1(o.w)}px)`)
    for (const o of [a, b, c]) if (o && o.lines < 2) p.push(`${o.text.slice(0, 2)} long option did not wrap`)
    for (let i = 1; i < q.options.length; i++) if (q.options[i].t < q.options[i - 1].b - 0.5) p.push('stacked options overlap')
  } else {
    if (q.rowDirection !== 'row') p.push(`desktop options stacked (flex-direction ${q.rowDirection})`)
    if (d && d.w > (q.row.w / 2)) p.push(`desktop short option stretched to ${r1(d.w)}px`)
    if (d && d.lines !== 1) p.push('desktop short option wraps')
  }
  if (c && c.lines < 2) p.push('the unbroken token did not break')
  if (q.submit?.clipped) p.push('submit reply button clipped')
  if (q.input && q.input.w < 80) p.push(`reply input squeezed to ${r1(q.input.w)}px`)
  return p
}

renderTest('k159 真渲染：任务卡详情待确认长选项 360/390/430 手机纵向整行换行、1280/1440 桌面不撑破，中英 × 明暗；同屏方案确认/部署放行/未审合入卡不溢出；真点击选中 + 补充说明 + 提交答复', {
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
      const got = await evaluate(`k159Settled(${JSON.stringify(LABELS)})`)
      return got && got.vw === width && got.drawer.r <= width + 0.5 && got
    }, what)
    const shot = async (name, m) => {
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: m.drawer.l, y: 0, width: m.drawer.w, height: m.vh, scale: 1 } })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const optionCentre = i => evaluate(`(() => { const b = [...document.querySelectorAll('.ic-drawer .ic-modal-body button')].find(x => x.textContent.trim() === ${JSON.stringify(LABELS[i])}); return b ? k159Centre(b) : null })()`)

    for (const [locale, theme] of COMBOS) {
      for (const [key] of CARDS) {
        await viewport(...WIDTHS[0])
        await openWithPreferences(page, `${kernel.base}/?theme=${theme}&welcome=0&todo=${ids[key]}`, { locale }, signal)
        await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}')`), `theme/locale ${locale} ${theme}`)
        await waitFor(() => evaluate(`!!document.querySelector('.ic-drawer .ic-modal-body > .ic-card')${key === 'question' ? ' && !!k159Measure(' + JSON.stringify(LABELS) + ')?.question' : ''}`), `${key} card`)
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
          if (shotName && phone && key === 'question') {
            // Second phone shot with the last option and the reply row scrolled into view.
            await evaluate("document.querySelector('.ic-drawer .ic-question-card input')?.scrollIntoView({ block: 'end' }); true")
            await shot(`${tag}-options`, await settled(width, `${tag} scrolled`))
          }
          report.cases.push({
            card: key, width, height, locale, theme, problems: issues, screenshot: shotName ? `${shotName}.png` : null,
            overflow: m.overflow, cards: m.cards.map(c => ({ title: c.title, l: r1(c.l), r: r1(c.r), offenders: c.offenders.length })),
            ...(m.question ? {
              rowDirection: m.question.rowDirection, cardContent: { l: r1(m.question.content.l), r: r1(m.question.content.r) },
              options: m.question.options.map(o => ({
                text: o.text.slice(0, 2), l: r1(o.l), r: r1(o.r), w: r1(o.w), h: r1(o.h), lines: o.lines,
                scrollWidth: o.scrollWidth, clientWidth: o.clientWidth, textOutside: o.textOutside,
              })),
            } : {}),
          })
        }
      }
    }

    report.problems = problems
    const writeReport = () => evidence && writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    writeReport() // geometry first, so a run that fails below still leaves its measurements

    // Interaction at 390 (phone): real clicks select an option (primary highlight moves), the note input takes text,
    // submit reply sends the selected option id + the note.
    await viewport(390, 844)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0&todo=${ids.question}` })
    await waitFor(() => evaluate(`!!k159Measure(${JSON.stringify(LABELS)})?.question`), 'question card for interaction')
    const primaryOf = async () => (await settled(390, 'selection')).question.options.map(o => o.primary)
    assert.deepEqual(await primaryOf(), [false, false, false, false], 'no option is selected before a click')
    for (const [i, want] of [[2, [false, false, true, false]], [0, [true, false, false, false]]]) {
      const at = await optionCentre(i)
      assert.ok(at?.hit, `option ${LABELS[i].slice(0, 2)} centre is hittable at 390px`)
      await click(at.x, at.y)
      await waitFor(async () => JSON.stringify(await primaryOf()) === JSON.stringify(want) || null, 3000, `select ${LABELS[i].slice(0, 2)}`)
    }
    if (evidence) await shot('interaction-selected-390', await settled(390, 'selected shot'))
    const inputAt = await evaluate(`(() => { const b = [...document.querySelectorAll('.ic-drawer .ic-modal-body button')].find(x => x.textContent.trim() === ${JSON.stringify(LABELS[0])}); return k159Centre(b.closest('.ic-card').querySelector('input')) })()`)
    assert.ok(inputAt.hit, 'reply note input is hittable')
    await click(inputAt.x, inputAt.y)
    await send('Input.insertText', { text: NOTE })
    await waitFor(() => evaluate(`document.activeElement?.value === ${JSON.stringify(NOTE)} || null`), 3000, 'note typed')
    const submitAt = await evaluate(`(() => { const i = document.activeElement; return k159Centre(i.parentElement.querySelector('button')) })()`)
    assert.ok(submitAt.hit, 'submit reply is hittable')
    await click(submitAt.x, submitAt.y)
    const answered = await waitFor(async () => {
      const res = (await rpc(kernel.base, 'get-todo-detail', { todoId: ids.question })).result
      const q = (res.todo || res).question
      return q?.answeredAt ? q : null
    }, 'answer recorded')
    assert.equal(answered.answeredOptionId, 'a')
    assert.equal(answered.answeredText, `选择: a；${NOTE}`)
    report.interaction = { selectedAfterClicks: 'A', answeredOptionId: answered.answeredOptionId, answeredText: answered.answeredText }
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
