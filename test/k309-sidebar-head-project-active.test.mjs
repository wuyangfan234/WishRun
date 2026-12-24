// @tier render @area shell projects
// #309 Sidebar UI fixes:
//   1. The topic section head is ONE row at every desktop sidebar width (196px floor up to 420px): title + the four
//      scope controls, never wrapped, truncated, clipped or overlapped; the title reads 「话题」 / 「Topics」. If a
//      wider fallback font runs out of room, only the 「本项目」 count drops out whole while every word stays complete.
//   2. A selected PROJECT row (expanded list and rail flyout) drops the 3px left bar that sat on the square project
//      avatar and reads as a tinted row with a thin accent outline, distinct from hover and keyboard focus in both
//      themes. Topic rows keep their bar.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(REPO, rel), 'utf8')
const binary = findChromium()

test('#309 static contract: 「话题」 copy, short scope label, one-row head, project rows without the bar', () => {
  // Copy: the list also holds executor sessions, so the head and its accessible / hover texts say 「话题」.
  assert.equal(zh['sidebar.leadTopics'], '话题')
  assert.equal(zh['sidebar.leadTopics2'], '话题（{liveTotal}）')
  assert.equal(zh['sidebar.leadTopics3'], '话题 {count}{second}')
  assert.equal(zh['sidebar.leadTopicList'], '话题列表')
  assert.equal(zh['sidebar.leadTopic'], '话题 {liveTotal}')
  assert.equal(zh['sidebar.leadTopicPending'], '话题 {liveTotal} · {waitingTopics} 个待决')
  assert.equal(en['sidebar.leadTopics'], 'Topics')
  assert.equal(en['sidebar.leadTopics2'], 'Topics ({liveTotal})')
  assert.equal(en['sidebar.leadTopics3'], 'Topics {count}{second}')
  assert.equal(en['sidebar.leadTopicList'], 'Topic list')
  for (const [k, v] of Object.entries(zh)) {
    if (/^sidebar\.leadTopic/.test(k)) assert.doesNotMatch(v, /总管/, k)
  }
  for (const [k, v] of Object.entries(en)) {
    if (/^sidebar\.leadTopic/.test(k)) assert.doesNotMatch(v, /\bLead\b/, k)
  }
  // Create-actions keep their wording (out of scope).
  assert.equal(zh['app.newLeadTopic'], '新建总管话题')
  assert.equal(zh['workbench.selectOrCreateALeadTopic'], '选择或新建总管话题')
  // Short scope label: same Chinese, English drops 「This」 so the 196px head holds one row.
  assert.equal(zh['sidebar.scopeProject'], '本项目')
  assert.equal(en['sidebar.scopeProject'], 'Project')
  assert.equal(zh['board.scope.project'], '本项目')
  assert.equal(en['board.scope.project'], 'This project', 'board scope keeps its own label')

  const sb = read('frontend/src/components/Sidebar.jsx')
  assert.match(sb, /<span className="ic-topic-scope-label">\{translate\('common\.all'\)\}<\/span>\{' '\}<span className="ic-topic-scope-n">\{liveTotal\}<\/span>/)
  assert.match(sb, /<span className="ic-topic-scope-label">\{translate\('sidebar\.scopeProject'\)\}<\/span>\{' '\}<span className="ic-topic-scope-n">\{projectScopeCount\}<\/span>/)
  assert.match(sb, /className=\{`ic-topic-scope-btn ic-topic-scope-fit \$\{effectiveScope === 'project' \? 'active' : ''\}`\}/)
  assert.doesNotMatch(sb, /translate\('board\.scope\.project'\)/)
  // Project rows keep their DOM: role=button div with the `active` class (sidebar) / button (rail flyout).
  assert.match(sb, /className=\{`ic-nav-item \$\{isSel \? 'active' : ''\}`\}/)
  assert.match(sb, /className=\{`ic-nav-item \$\{activeProjectId === p\.id \? 'active' : ''\}`\}/)

  const css = read('frontend/src/styles/app.css')
  const k81 = css.indexOf(' * #81 Mobile touch targets')
  const body = css.slice(0, k81)
  // Generic bar stays (topic rows, other nav rows); project rows opt out explicitly, in both lists.
  assert.match(body, /\.ic-nav-item\.active::before \{\s*content: "";[^}]*width: 3px;[^}]*background: var\(--accent-block-deep\);/)
  assert.match(body, /\.ic-sb-section--projects \.ic-nav-item\.active::before,\s*\.ic-rail-pop \.ic-nav-item\.active:has\(\.ic-project-avatar\)::before \{\s*content: none;/)
  assert.match(body, /\.ic-sb-section--projects \.ic-nav-item\.active,\s*\.ic-rail-pop \.ic-nav-item\.active:has\(\.ic-project-avatar\) \{\s*border-color: var\(--accent-border\);/)
  assert.doesNotMatch(css, /ic-topic-row[^{]*::before \{\s*content: none/, 'topic rows keep the bar')
  // One-row head on desktop, count safety net, no wrap rule left; token-only colours.
  assert.match(body, /\.ic-sidebar \.ic-topic-scope \.ic-topic-scope-btn\.ic-topic-scope-fit \{[^}]*min-width: min-content;[^}]*flex-wrap: wrap;[^}]*overflow: hidden;/)
  assert.doesNotMatch(css, /ic-topic-section-head \{[^}]*flex-wrap: wrap/)
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'app.css stays token-only')
})

function silentAdapter() {
  return {
    onUpdate: () => () => {},
    createSession: async ({ sessionId }) => ({ sessionId }),
    prompt: () => new Promise(() => {}),
    cancel: async () => ({ ok: true }),
    close: async () => {},
  }
}

renderTest('#309 real render: one-row topic head across widths/locales (count drops whole when forced), project selected state without bar (light/dark, hover, focus, rail)', {
  skip: !binary && 'Chromium / Chrome not found',
  timeout: 110_000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k309-test-')
  let web, core, runtime, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    runtime = createSessionRuntime({ dataDir: root, log: {}, adapter: silentAdapter() })
    core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })

    const now = Date.now()
    const projects = ['星海工程', '清风引擎', '晨曦文档', '远山工具'].map((name, i) => {
      const p = core.db.createProject({ id: `proj-k309-${i}`, name, githubRepo: i % 2 ? '' : `acme/k309-${i}`, autoDispatch: false })
      core.db.db.prepare('UPDATE projects SET created_at = ?, updated_at = ? WHERE id = ?').run(now - i * 60000, now - i * 60000, p.id)
      return p
    })
    const sel = projects[0]
    for (let i = 1; i <= 3; i++) core.db.createTodo({ projectId: sel.id, title: `k309 卡片 ${i}` })
    const mainTopic = core.db.createTopic({ title: '侧栏选中态核验话题', projectId: sel.id })
    core.db.appendTopicMessage(mainTopic.id, { role: 'user', content: '核验' })
    for (let i = 1; i <= 119; i++) {
      const tp = core.db.createTopic({ title: `话题样本 ${i}`, projectId: i <= 104 ? sel.id : (i % 3 === 0 ? '' : projects[1].id) })
      core.db.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(now - (i + 10) * 1000, tp.id)
      if (i <= 3) core.db.updateTopic(tp.id, { waiting: { question: '请确认', askedAt: now - i * 1000 } })
    }
    core.db.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(now + 10000, mainTopic.id)

    web = createStandaloneServer({ core, runtime })
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__k309Errors = []
        addEventListener('error', e => window.__k309Errors.push(String(e.message || e)))
        addEventListener('unhandledrejection', e => window.__k309Errors.push(String(e.reason?.message || e.reason)))
        const orig = console.error.bind(console)
        console.error = (...a) => { window.__k309Errors.push(a.map(String).join(' ')); orig(...a) }
        localStorage.setItem('infinite-code:welcome-seen', '1')
        sessionStorage.setItem('infinite-code:welcome-seen', '1')
      })()`,
    })
    const wait = (expr, label) => waitFor(() => evaluate(expr), label)
    const openView = async ({ theme = 'light', locale = 'zh', sidebarW = null, rail = false }) => {
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await send('Page.navigate', { url: `${base}/?theme=${theme}&welcome=0&topic=${mainTopic.id}` })
      await wait(`Boolean(document.querySelector('.ic-shell[data-ic-ready="true"] .ic-sidebar'))`, 'ready')
      await evaluate(`(() => {
        localStorage.setItem('infinite-code:locale', ${JSON.stringify(locale)})
        localStorage.setItem('infinite-code:sidebar-rail', ${JSON.stringify(rail ? '1' : '0')})
        localStorage.setItem('infinite-code:workbench-layout', 'split')
        if (${JSON.stringify(sidebarW)} === null) localStorage.removeItem('infinite-code:sidebar-width')
        else localStorage.setItem('infinite-code:sidebar-width', String(${JSON.stringify(sidebarW)}))
        return true
      })()`)
      await send('Page.reload', {})
      const w = rail ? null : (sidebarW || 252)
      await wait(`Boolean(
        document.querySelector('.ic-shell[data-ic-ready="true"] .ic-sidebar') &&
        document.documentElement.lang.startsWith(${JSON.stringify(locale)}) &&
        document.documentElement.dataset.theme === ${JSON.stringify(theme)} &&
        document.querySelector('[data-testid="topic-scope-all"]')?.textContent.includes('120') &&
        (${JSON.stringify(w)} === null
          ? document.querySelector('.ic-sidebar').classList.contains('is-rail')
          : Math.round(document.querySelector('.ic-sidebar').getBoundingClientRect().width) === ${JSON.stringify(w)})
      )`, `settled ${theme} ${locale} ${w}`)
      await evaluate('document.fonts.ready.then(() => true)')
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1430, y: 890 })
      await settleFrames(evaluate, 2)
    }

    // ---------- 1. Topic head: one row at every desktop width ----------
    const measureHead = () => evaluate(`(() => {
      const r1 = n => Math.round(n * 10) / 10
      const sb = document.querySelector('.ic-sidebar')
      const head = sb.querySelector('.ic-topic-section-head')
      const title = head.firstElementChild
      const scope = head.querySelector('.ic-topic-scope')
      const hr = head.getBoundingClientRect(), tr = title.getBoundingClientRect(), sr = scope.getBoundingClientRect(), sbr = sb.getBoundingClientRect()
      const range = document.createRange(); range.selectNodeContents(title)
      const tt = range.getBoundingClientRect()
      const btns = [...scope.querySelectorAll('.ic-topic-scope-btn')].map(b => {
        const r = b.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        const word = b.querySelector('.ic-topic-scope-label')?.getBoundingClientRect()
        const n = b.querySelector('.ic-topic-scope-n')?.getBoundingClientRect()
        const svg = b.querySelector('svg')?.getBoundingClientRect()
        return {
          id: b.dataset.testid, cy: r.top + r.height / 2,
          hit: Boolean(hit && b.contains(hit)),
          inside: r.left >= sr.left - 0.5 && r.right <= sr.right + 0.5 && r.right <= sbr.right + 0.5,
          wordWhole: !word || (word.left >= r.left && word.right <= r.right + 0.5 && word.top >= r.top && word.bottom <= r.bottom),
          svgWhole: !svg || (svg.left >= r.left - 0.5 && svg.right <= r.right + 0.5),
          count: !n ? 'none' : (n.top >= r.top && n.bottom <= r.bottom && n.left >= r.left && n.right <= r.right + 0.5) ? 'shown' : n.top >= r.bottom - 1 ? 'hidden' : 'partial',
        }
      })
      const cys = [tr.top + tr.height / 2, ...btns.map(b => b.cy)]
      const firstRow = sb.querySelector('[data-testid="topic-list"] .ic-nav-item')?.getBoundingClientRect()
      return {
        width: Math.round(sbr.width), title: title.textContent, headH: r1(hr.height),
        rowSpread: r1(Math.max(...cys) - Math.min(...cys)),
        titleWhole: tt.right <= tr.right + 0.5 && title.scrollWidth <= title.clientWidth + 0.5,
        gap: r1(sr.left - tr.right),
        headOverflow: head.scrollWidth > head.clientWidth + 0.5,
        docOverflow: document.documentElement.scrollWidth - innerWidth,
        scopeRightVsRows: firstRow ? r1(firstRow.right - sr.right) : null,
        listBelow: firstRow ? firstRow.top >= sr.bottom - 0.5 : true,
        btns: btns.map(({ cy, ...b }) => b),
      }
    })()`)
    const assertHead = (m, label, { forced = false } = {}) => {
      assert.ok(m.rowSpread <= 1 && m.headH <= 30, `${label}: one row ${JSON.stringify(m)}`)
      assert.ok(m.titleWhole && m.gap >= 2, `${label}: title whole and clear of the switch ${JSON.stringify(m)}`)
      assert.ok(!m.headOverflow && m.docOverflow <= 0 && m.listBelow, `${label}: no overflow ${JSON.stringify(m)}`)
      assert.equal(m.btns.length, 4, label)
      for (const b of m.btns) assert.ok(b.hit && b.inside && b.wordWhole && b.svgWhole && b.count !== 'partial', `${label} ${b.id}: ${JSON.stringify(b)}`)
      assert.equal(m.btns[0].count, 'shown', `${label}: 「全部」 count shown`)
      if (!forced) assert.ok(m.btns[1].count === 'shown' || m.gap <= 4.5, `${label}: project count dropped only without room ${JSON.stringify(m)}`)
    }
    const report = {}
    for (const locale of ['zh', 'en']) {
      for (const sidebarW of [196, 220, 245, null, 300, 420]) {
        await openView({ locale, sidebarW })
        const m = await measureHead()
        const label = `${locale} ${m.width}px`
        assert.equal(m.title, (locale === 'zh' ? zh : en)['sidebar.leadTopics'], label)
        assertHead(m, label)
        // The switch ends on the list rows' right edge.
        assert.ok(Math.abs(m.scopeRightVsRows) <= 0.5, `${label}: scope right edge on the rows' edge (${m.scopeRightVsRows})`)
        report[label] = { gap: m.gap, project: m.btns[1].count }
      }
    }
    // Font-independent forcing of the safety net: widen the title by (current spare room + 4px). The row must stay one
    // row with nothing clipped: only the 「本项目」 count drops out, whole.
    for (const locale of ['zh', 'en']) {
      await openView({ locale, sidebarW: 196 })
      const before = await measureHead()
      await evaluate(`(() => {
        const st = document.createElement('style')
        st.id = 'k309-force'
        st.textContent = '.ic-sidebar .ic-topic-section-head > :first-child { padding-right: ${Math.max(0, before.gap - 3) + 4}px }'
        document.head.appendChild(st)
        return true
      })()`)
      await settleFrames(evaluate, 2)
      const m = await measureHead()
      const label = `${locale} 196px forced`
      assertHead(m, label, { forced: true })
      assert.equal(m.btns[1].count, 'hidden', `${label}: project count dropped whole ${JSON.stringify(m)}`)
      report[label] = { gap: m.gap, project: m.btns[1].count }
    }

    // ---------- 2. Project selected state ----------
    const rowStyle = sel => evaluate(`(() => {
      const root = getComputedStyle(document.documentElement)
      const rows = [...document.querySelectorAll(${JSON.stringify(sel)})]
      return {
        accentSoft: root.getPropertyValue('--accent-soft').trim(),
        accentBorder: root.getPropertyValue('--accent-border').trim(),
        rows: rows.map(el => {
          const cs = getComputedStyle(el), b = getComputedStyle(el, '::before')
          const av = el.querySelector('.ic-project-avatar')?.getBoundingClientRect(), r = el.getBoundingClientRect()
          return {
            label: el.querySelector('.ic-nav-item-label')?.textContent, active: el.classList.contains('active'),
            tag: el.tagName.toLowerCase(), role: el.getAttribute('role'),
            hover: el.matches(':hover'), focus: el.matches(':focus-visible'),
            bg: cs.backgroundColor, border: cs.borderTopColor, shadow: cs.boxShadow, color: cs.color, weight: cs.fontWeight,
            bar: b.content !== 'none' && b.content !== 'normal',
            avatarInset: av ? Math.round(av.left - r.left) : null,
          }
        }),
      }
    })()`)
    // Resolve a token to the rgb() string Chromium computes, so the tinted row can be compared with the token.
    const resolve = (prop, value) => evaluate(`(() => { const d = document.createElement('div'); d.style.${prop} = ${JSON.stringify(value)}; document.body.appendChild(d); const v = getComputedStyle(d).${prop}; d.remove(); return v })()`)
    const sbRows = '.ic-sidebar .ic-sb-section--projects .ic-sb-section-list > .ic-nav-item'
    for (const theme of ['light', 'dark']) {
      await openView({ theme })
      const plain = await rowStyle(sbRows)
      const soft = await resolve('backgroundColor', 'var(--accent-soft)')
      const outline = await resolve('borderTopColor', 'var(--accent-border)')
      const active = plain.rows.find(r => r.active)
      const idle = plain.rows.find(r => !r.active)
      assert.equal(plain.rows.filter(r => r.active).length, 1, theme)
      assert.equal(active.label, sel.name, theme)
      assert.deepEqual({ tag: active.tag, role: active.role }, { tag: 'div', role: 'button' }, `${theme}: project row DOM unchanged`)
      assert.equal(active.bar, false, `${theme}: selected project row has no left bar`)
      assert.equal(active.bg, soft, `${theme}: selected project row tinted with --accent-soft`)
      assert.equal(active.border, outline, `${theme}: selected project row outlined with --accent-border`)
      assert.notEqual(active.border, idle.border, `${theme}: outline differs from idle rows`)
      assert.notEqual(active.color, idle.color, `${theme}: selected label colour differs`)
      // Topic rows keep their bar.
      const topicBar = await evaluate(`(() => { const a = document.querySelector('.ic-sidebar .ic-topic-row.active'); return a ? getComputedStyle(a, '::before').content : 'missing' })()`)
      assert.ok(topicBar !== 'none' && topicBar !== 'missing', `${theme}: active topic row keeps its bar (${topicBar})`)

      // Hover row 3 and keyboard-focus row 4: three states stay distinguishable from the selected row.
      const pt = await evaluate(`(() => { const r = document.querySelectorAll(${JSON.stringify(sbRows)})[2].getBoundingClientRect(); return { x: r.left + 60, y: r.top + r.height / 2 } })()`)
      assert.equal(await evaluate(`(() => { const el = document.querySelectorAll(${JSON.stringify(sbRows)})[3]; el.focus({ focusVisible: true }); return document.activeElement === el })()`), true)
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y })
      await waitCssSettled(evaluate, `${sbRows}:nth-child(3)`, { label: `${theme} hover settled` })
      const states = await rowStyle(sbRows)
      const hov = states.rows[2]
      const foc = states.rows[3]
      assert.ok(hov.hover && !hov.active && foc.focus && !foc.active, `${theme}: states applied ${JSON.stringify(states.rows)}`)
      assert.notEqual(hov.bg, states.rows[0].bg, `${theme}: hover tint differs from selected tint`)
      assert.notEqual(hov.border, states.rows[0].border, `${theme}: hover border differs from selected outline`)
      assert.ok(foc.shadow !== 'none' && foc.shadow !== states.rows[0].shadow, `${theme}: keyboard focus ring visible on its own`)
      // Hovering the selected row keeps its tint (the selection never visually disappears under the pointer).
      const selPt = await evaluate(`(() => { const r = document.querySelectorAll(${JSON.stringify(sbRows)})[0].getBoundingClientRect(); return { x: r.left + 60, y: r.top + r.height / 2 } })()`)
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: selPt.x, y: selPt.y })
      await waitCssSettled(evaluate, `${sbRows}:nth-child(1)`, { label: `${theme} selected hover settled` })
      const selHover = (await rowStyle(sbRows)).rows[0]
      assert.ok(selHover.hover && selHover.bg === soft && !selHover.bar && selHover.border !== idle.border, `${theme}: hovered selected row ${JSON.stringify(selHover)}`)

      // Rail flyout: same treatment for project rows; topic rows in the topic flyout keep the bar.
      await openView({ theme, rail: true })
      await evaluate(`document.querySelector('[data-rail-menu="projects"]').click(); true`)
      await wait(`document.querySelector('[data-testid="sidebar-rail-pop"]')?.dataset.presence === 'open'`, `${theme} rail projects`)
      await waitCssSettled(evaluate, '[data-testid="sidebar-rail-pop"]', { label: `${theme} rail pop settled` })
      const rail = await rowStyle('[data-testid="sidebar-rail-pop"] .ic-rail-pop-list > .ic-nav-item')
      const railActive = rail.rows.find(r => r.active)
      assert.equal(railActive?.label, sel.name, `${theme}: rail flyout marks the selected project`)
      assert.deepEqual({ tag: railActive.tag, bar: railActive.bar, bg: railActive.bg, border: railActive.border }, { tag: 'button', bar: false, bg: soft, border: outline }, `${theme}: rail project row`)
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await wait(`!document.querySelector('[data-testid="sidebar-rail-pop"]')`, `${theme} rail pop closed`)
      await evaluate(`document.querySelector('[data-rail-menu="topics"]').click(); true`)
      await wait(`document.querySelector('[data-testid="sidebar-rail-pop"]')?.dataset.presence === 'open'`, `${theme} rail topics`)
      const railTopicBar = await evaluate(`(() => { const a = document.querySelector('[data-testid="sidebar-rail-pop"] .ic-rail-topic-item.active'); return a ? getComputedStyle(a, '::before').content : 'missing' })()`)
      assert.ok(railTopicBar !== 'none' && railTopicBar !== 'missing', `${theme}: rail topic row keeps its bar (${railTopicBar})`)
    }

    assert.deepEqual(await evaluate('window.__k309Errors.slice()'), [], 'zero page/console errors')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    core?.dispose()
    runtime?.close()
    removeTempRoot(root)
  }
})
