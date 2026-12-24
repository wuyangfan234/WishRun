// @tier render @area shell topics
// #259 UI polish:
//   1. Chat header right-panel toggle button becomes icon-only (ic-btn icon sm + ic-sr-only, retaining
//      title / aria-label / aria-expanded / data-testid; board toolbar btn-board-hide-panel untouched).
//   2. Chat header topic ownership pill removed (component, styles, orphan i18n keys cleaned up);
//      sidebar right-click "Assign" menu keeps full assign / unassign coverage.
//   3. Desktop narrowest sidebar (196px) keeps all four .ic-topic-scope controls on ONE single row
//      without overflow, clipping or wrapping across zh/en, light/dark, and three-digit topic counts.
//      #309: the section title (「话题」 / 「Topics」) shares that row too: never wrapped above the switch, never
//      truncated or overlapped; a count only ever drops out whole, and only when the row has no room left.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(REPO, rel), 'utf8')
const binary = findChromium()

test('#259 static contract: icon-only toggle, removed chat header pill, single-row narrow sidebar scope', () => {
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  const css = read('frontend/src/styles/app.css')
  const builtCss = read('web/dist/app.css')

  // 1. Chat header toggle button is icon-only with sr-only text and full accessibility attributes.
  const toggleStart = wb.indexOf('data-testid="btn-toggle-right-panel"')
  assert.ok(toggleStart > 0, 'btn-toggle-right-panel exists')
  const btnOpen = wb.lastIndexOf('<button', toggleStart)
  const btnClose = wb.indexOf('</button>', toggleStart)
  const toggleSnippet = wb.slice(btnOpen, btnClose + '</button>'.length)
  assert.match(toggleSnippet, /ic-btn icon sm/)
  assert.match(toggleSnippet, /ic-panel-toggle-btn/)
  assert.match(toggleSnippet, /ic-panel-restore-btn/)
  assert.match(toggleSnippet, /title=\{rightHidden \? translate\('workbench\.showRightPanelB'\) : translate\('workbench\.hideRightPanelB'\)\}/)
  assert.match(toggleSnippet, /aria-label=\{rightHidden \? translate\('workbench\.showRightPanel'\) : translate\('workbench\.hideRightPanel'\)\}/)
  assert.match(toggleSnippet, /aria-expanded=\{!rightHidden\}/)
  assert.match(toggleSnippet, /<span className="ic-sr-only">\{rightHidden \? translate\('workbench\.showPanel'\) : translate\('workbench\.hidePanel'\)\}<\/span>/)
  assert.doesNotMatch(toggleSnippet, /<span>\{rightHidden/, 'visible toggle text removed')

  // Board toolbar hide-panel button remains icon-only.
  const boardHideStart = wb.indexOf('data-testid="btn-board-hide-panel"')
  assert.ok(boardHideStart > 0, 'btn-board-hide-panel exists')
  const boardHideSnippet = wb.slice(wb.lastIndexOf('<button', boardHideStart), wb.indexOf('</button>', boardHideStart) + 9)
  assert.match(boardHideSnippet, /ic-btn icon sm ic-panel-toggle-btn/)
  assert.match(boardHideSnippet, /<span className="ic-sr-only">\{translate\('workbench\.hidePanel'\)\}<\/span>/)

  // 1280px rule does not clobber icon button padding.
  assert.match(css, /\.ic-chat-header \.ic-btn\.sm:not\(\.icon\) \{\s*padding: 0 7px;/)

  // 2. TopicOwnershipPill component, render site, styles, and orphan i18n keys removed.
  assert.equal(existsSync(join(REPO, 'frontend/src/components/TopicOwnershipPill.jsx')), false)
  assert.doesNotMatch(wb, /TopicOwnershipPill|chat-topic-owner/)
  assert.doesNotMatch(css, /\.ic-topic-owner-pill\b|\.ic-topic-owner-menu\b/)
  assert.doesNotMatch(builtCss, /\.ic-topic-owner-pill\b|\.ic-topic-owner-menu\b/)
  assert.deepEqual(Object.keys(zh).filter(k => k.startsWith('topicOwnershipPill.')), [])
  assert.deepEqual(Object.keys(en).filter(k => k.startsWith('topicOwnershipPill.')), [])

  // 3. Narrow sidebar scope stays nowrap and uses desktop container query; #81 stays last; token-only colors.
  assert.match(css, /\.ic-body\.has-sidebar-width \.ic-sidebar \.ic-topic-scope \{\s*flex-wrap: nowrap;/)
  assert.match(css, /@container sidebar \(min-width: 120px\) and \(max-width: 244px\)/)
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'app.css stays token-only')
  // #309 Title and switch share one row on desktop: no rule wraps the topic head any more.
  assert.match(css, /@media \(min-width: 861px\) \{\s*\.ic-sidebar \.ic-section-head\.ic-topic-section-head \{\s*flex-wrap: nowrap;/)
  assert.doesNotMatch(css, /ic-topic-section-head \{[^}]*flex-wrap: wrap/)
  assert.equal(zh['sidebar.leadTopics'], '话题')
  assert.equal(en['sidebar.leadTopics'], 'Topics')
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

renderTest('#259 real render: icon-only chat toggle frees title width at 1280/1440, sidebar right-click assigns, 196px sidebar keeps 4 scope controls on one row (zh/en, light/dark, 3-digit)', {
  skip: !binary && 'Chromium / Chrome not found',
  timeout: 110_000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k259-test-')
  let web, core, runtime, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    runtime = createSessionRuntime({ dataDir: root, log: {}, adapter: silentAdapter() })
    core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })

    const projA = core.db.createProject({ id: 'proj-alpha', name: '星海工程', githubRepo: 'acme/star-sea', autoDispatch: false })
    const projB = core.db.createProject({ id: 'proj-beta', name: '清风引擎', autoDispatch: false })
    core.db.db.prepare("UPDATE projects SET created_at = ?, updated_at = ? WHERE id = 'proj-beta'").run(projA.createdAt - 60000, projA.updatedAt - 60000)

    // Fill the title slot even when narrow fallback glyphs replace CJK on Linux.
    const mainTopic = core.db.createTopic({
      title: '额度自动刷新与多引擎故障切换方案讨论 · Automatic quota refresh and multi-engine failover review',
      projectId: projA.id,
    })
    core.db.appendTopicMessage(mainTopic.id, { role: 'user', content: '核验界面细节' })
    core.db.appendTopicMessage(mainTopic.id, { role: 'assistant', content: '已完成核验' })

    const now = Date.now()
    for (let i = 1; i <= 119; i++) {
      const pid = i <= 104 ? projA.id : (i % 3 === 0 ? '' : projB.id)
      const tp = core.db.createTopic({ title: `话题样本 ${i}`, projectId: pid })
      core.db.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(now - (i + 10) * 1000, tp.id)
      if (i <= 3) core.db.updateTopic(tp.id, { waiting: { question: '请确认', askedAt: now - i * 1000 } })
    }
    const arch = core.db.createTopic({ title: '已归档样本', projectId: projA.id })
    core.db.setTopicArchived(arch.id, true)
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
        window.__k259Errors = []
        addEventListener('error', e => window.__k259Errors.push(String(e.message || e)))
        addEventListener('unhandledrejection', e => window.__k259Errors.push(String(e.reason?.message || e.reason)))
        const orig = console.error.bind(console)
        console.error = (...a) => { window.__k259Errors.push(a.map(String).join(' ')); orig(...a) }
        localStorage.setItem('infinite-code:welcome-seen', '1')
        sessionStorage.setItem('infinite-code:welcome-seen', '1')
      })()`,
    })

    const wait = (expr, label) => waitFor(() => evaluate(expr), label)
    const openView = async ({ vw, vh, theme, locale, sidebarW }) => {
      await send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false })
      await openWithPreferences(page, `${base}/?theme=${theme}&welcome=0&topic=${mainTopic.id}`, {
        locale, 'sidebar-rail': '0', 'workbench-layout': 'split', 'sidebar-width': sidebarW ?? null,
      }, signal)
      await wait(`Boolean(
        document.querySelector('.ic-shell[data-ic-ready="true"] .ic-chat-header .ic-chat-title-text') &&
        document.documentElement.lang.startsWith(${JSON.stringify(locale)}) &&
        Math.round(document.querySelector('.ic-sidebar')?.getBoundingClientRect().width || 0) === ${sidebarW || 252}
      )`, `settled ${vw} ${locale} ${sidebarW || 252}`)
      await settleFrames(evaluate, 2)
    }

    const measureHeader = () => evaluate(`(() => {
      const header = document.querySelector('.ic-chat-header')
      const title = document.querySelector('.ic-chat-header .ic-chat-title-text')
      const btn = document.querySelector('[data-testid="btn-toggle-right-panel"]')
      const br = btn.getBoundingClientRect()
      const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2)
      const visibleText = [...btn.childNodes]
        .filter(n => n.nodeType === 1 && !n.classList.contains('ic-sr-only'))
        .map(n => n.innerText?.trim())
        .filter(Boolean)
        .join('')
      return {
        titleW: Math.round(title.getBoundingClientRect().width),
        titleEllipsized: title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis',
        headerOverflow: header.scrollWidth - header.clientWidth,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        hasOwnerPill: Boolean(document.querySelector('[data-testid="chat-topic-owner"]')),
        btnW: Math.round(br.width),
        btnH: Math.round(br.height),
        btnHit: Boolean(hit && btn.contains(hit)),
        visibleText,
        srText: btn.querySelector('.ic-sr-only')?.textContent?.trim() || '',
        titleAttr: btn.title,
        ariaLabel: btn.getAttribute('aria-label'),
        ariaExpanded: btn.getAttribute('aria-expanded'),
        hasBoardHideBtn: Boolean(document.querySelector('[data-testid="btn-board-hide-panel"]')),
      }
    })()`)

    // 1. Desktop 1280x800 and 1440x900: chat header title has ample width, icon-only toggle works, no owner pill.
    for (const [vw, vh, minTitleW] of [[1280, 800, 220], [1440, 900, 240]]) {
      await openView({ vw, vh, theme: 'light', locale: 'zh', sidebarW: null })
      const h = await measureHeader()
      assert.equal(h.hasOwnerPill, false, `${vw}: no ownership pill in chat header`)
      assert.ok(h.titleEllipsized, `${vw}: long title fills the available width and truncates`)
      assert.ok(h.titleW >= minTitleW, `${vw}: title width ${h.titleW}px >= ${minTitleW}px`)
      assert.ok(h.btnW <= 30 && h.btnH <= 30 && h.btnHit, `${vw}: compact icon toggle (${h.btnW}x${h.btnH})`)
      assert.equal(h.visibleText, '', `${vw}: no visible text inside toggle button`)
      assert.equal(h.srText, zh['workbench.hidePanel'])
      assert.equal(h.titleAttr, zh['workbench.hideRightPanelB'])
      assert.equal(h.ariaLabel, zh['workbench.hideRightPanel'])
      assert.equal(h.ariaExpanded, 'true')
      assert.equal(h.hasBoardHideBtn, true)
      assert.ok(h.headerOverflow <= 0 && h.docOverflow <= 0, `${vw}: zero overflow`)
    }

    // Clicking icon-only toggle switches to chat-only and updates aria-expanded/title/aria-label/sr-only to "show".
    await evaluate(`document.querySelector('[data-testid="btn-toggle-right-panel"]').click(); true`)
    await wait(`Boolean(document.querySelector('.ic-workbench.chat-only'))`, 'switched to chat-only')
    const hiddenState = await measureHeader()
    assert.equal(hiddenState.ariaExpanded, 'false')
    assert.equal(hiddenState.visibleText, '')
    assert.equal(hiddenState.srText, zh['workbench.showPanel'])
    assert.equal(hiddenState.titleAttr, zh['workbench.showRightPanelB'])
    assert.equal(hiddenState.ariaLabel, zh['workbench.showRightPanel'])
    assert.ok(hiddenState.btnW <= 30 && hiddenState.btnHit)
    await evaluate(`document.querySelector('[data-testid="btn-toggle-right-panel"]').click(); true`)
    await wait(`Boolean(document.querySelector('.ic-workbench.is-split'))`, 'restored split')

    // Board toolbar hide-panel button still hides right panel cleanly.
    await evaluate(`document.querySelector('[data-testid="btn-board-hide-panel"]').click(); true`)
    await wait(`Boolean(document.querySelector('.ic-workbench.chat-only'))`, 'board hide button works')
    await evaluate(`document.querySelector('[data-testid="btn-toggle-right-panel"]').click(); true`)
    await wait(`Boolean(document.querySelector('.ic-workbench.is-split'))`, 'back to split')

    // 2. Narrowest 196px sidebar across zh/en × light/dark with three-digit counts (120 / 105): all 4 controls on ONE row.
    for (const [locale, theme] of [['zh', 'light'], ['zh', 'dark'], ['en', 'light'], ['en', 'dark']]) {
      await openView({ vw: 1440, vh: 900, theme, locale, sidebarW: 196 })
      const s = await evaluate(`(() => {
        const sb = document.querySelector('.ic-sidebar')
        const head = sb.querySelector('.ic-topic-section-head')
        const headTitle = head.firstElementChild
        const scope = head.querySelector('.ic-topic-scope')
        const sbRect = sb.getBoundingClientRect()
        const headRect = head.getBoundingClientRect()
        const scopeRect = scope.getBoundingClientRect()
        const titleRect = headTitle.getBoundingClientRect()
        const badge = head.querySelector('.ic-topic-attn-count')?.getBoundingClientRect()
        const btns = [...scope.querySelectorAll('.ic-topic-scope-btn')].map(b => {
          const r = b.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          const word = b.querySelector('.ic-topic-scope-label')?.getBoundingClientRect()
          const n = b.querySelector('.ic-topic-scope-n')?.getBoundingClientRect()
          const hasCornerBadge = Boolean(b.querySelector('.ic-topic-attn-count'))
          const svg = b.querySelector('svg')?.getBoundingClientRect()
          const text = document.createRange()
          text.selectNodeContents(b)
          const label = !svg && text.getBoundingClientRect()
          const clipped = hasCornerBadge
            ? Boolean(svg && (svg.left < r.left - 0.5 || svg.right > r.right + 0.5))
            : b.scrollWidth > b.clientWidth + 0.5 || (label && (label.left < r.left || label.right > r.right))
          return {
            id: b.dataset.testid,
            top: Math.round(r.top * 10) / 10,
            w: Math.round(r.width * 10) / 10,
            clipped,
            inside: r.left >= scopeRect.left - 0.5 && r.right <= scopeRect.right + 0.5
              && r.left >= headRect.left - 0.5 && r.right <= headRect.right + 0.5
              && r.left >= sbRect.left - 0.5 && r.right <= sbRect.right + 0.5,
            hit: Boolean(hit && b.contains(hit)),
            hasTitleOrAria: Boolean(b.title || b.getAttribute('aria-label')),
            cy: Math.round((r.top + r.height / 2) * 10) / 10,
            wordWhole: !word || (word.left >= r.left && word.right <= r.right + 0.5 && word.top >= r.top && word.bottom <= r.bottom),
            count: !n ? 'none' : (n.top >= r.top && n.bottom <= r.bottom && n.left >= r.left && n.right <= r.right + 0.5)
              ? 'shown' : n.top >= r.bottom - 1 ? 'hidden' : 'partial',
          }
        })
        const tops = btns.map(b => b.top)
        const titleRange = document.createRange()
        titleRange.selectNodeContents(headTitle)
        const titleText = titleRange.getBoundingClientRect()
        return {
          titleText: headTitle.textContent,
          headH: Math.round(headRect.height),
          rowSpread: Math.round((Math.max(titleRect.top + titleRect.height / 2, ...btns.map(b => b.cy)) - Math.min(titleRect.top + titleRect.height / 2, ...btns.map(b => b.cy))) * 10) / 10,
          titleWhole: titleText.right <= titleRect.right + 0.5 && titleText.left >= titleRect.left - 0.5,
          titleGap: Math.round((scopeRect.left - titleRect.right) * 10) / 10,
          sidebarW: Math.round(sbRect.width),
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          sbOverflow: sb.scrollWidth > sb.clientWidth + 0.5,
          headOverflow: head.scrollWidth > head.clientWidth + 0.5,
          scopeInsideHead: scopeRect.left >= headRect.left - 0.5 && scopeRect.right <= headRect.right + 0.5,
          scopeInsideSb: scopeRect.left >= sbRect.left - 0.5 && scopeRect.right <= sbRect.right + 0.5,
          titleVisible: titleRect.width > 20 && titleRect.height > 10 && headTitle.scrollWidth <= headTitle.clientWidth + 0.5,
          badgeInHead: !badge || badge.right <= headRect.right + 0.5,
          topSpread: tops.length ? Math.round((Math.max(...tops) - Math.min(...tops)) * 10) / 10 : -1,
          btns,
        }
      })()`)
      const label = `196px ${locale} ${theme}`
      assert.equal(s.sidebarW, 196, label)
      assert.equal(s.docOverflow, 0, `${label}: doc overflow`)
      assert.equal(s.sbOverflow, false, `${label}: sidebar overflow`)
      assert.equal(s.headOverflow, false, `${label}: head overflow`)
      assert.equal(s.scopeInsideHead, true, `${label}: scope inside head`)
      assert.equal(s.scopeInsideSb, true, `${label}: scope inside sidebar`)
      assert.equal(s.titleVisible, true, `${label}: section title readable`)
      assert.equal(s.badgeInHead, true, `${label}: attention badge inside head`)
      assert.equal(s.btns.length, 4, `${label}: all 4 controls rendered`)
      assert.ok(s.topSpread <= 1, `${label}: all 4 controls on one row (topSpread=${s.topSpread}): ${JSON.stringify(s.btns)}`)
      for (const b of s.btns) {
        assert.ok(b.inside && !b.clipped && b.hit && b.hasTitleOrAria, `${label} ${b.id}: ${JSON.stringify(b)}`)
      }
      // #309 The title sits on the same row as the switch: one head row, centres aligned, no overlap, no truncation.
      assert.equal(s.titleText, (locale === 'zh' ? zh : en)['sidebar.leadTopics'], `${label}: title text`)
      assert.ok(s.rowSpread <= 1, `${label}: title + 4 controls on one row (rowSpread=${s.rowSpread})`)
      assert.ok(s.headH <= 30, `${label}: single-row head height ${s.headH}px`)
      assert.ok(s.titleWhole && s.titleGap >= 2, `${label}: title whole and clear of the switch (gap ${s.titleGap}px)`)
      for (const b of s.btns) {
        assert.ok(b.wordWhole && b.count !== 'partial', `${label} ${b.id}: label whole, count whole or gone: ${JSON.stringify(b)}`)
      }
      assert.equal(s.btns.find(b => b.id === 'topic-scope-all').count, 'shown', `${label}: 「全部」 count always shown`)
      // The 「本项目」 count may drop out only when the row really has no room left (wider fallback fonts).
      const projectCount = s.btns.find(b => b.id === 'topic-scope-project').count
      assert.ok(projectCount === 'shown' || s.titleGap <= 4.5, `${label}: project count ${projectCount} with ${s.titleGap}px spare`)
    }

    // 3. Sidebar right-click "Assign" menu works to reassign to projB and clear to unassigned.
    await openView({ vw: 1440, vh: 900, theme: 'light', locale: 'zh', sidebarW: 196 })
    const openAssign = async () => {
      await evaluate(`(() => {
        const row = document.querySelector('[data-testid="topic-row-${mainTopic.id}"]')
        const r = row.getBoundingClientRect()
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + r.height / 2 }))
      })()`)
      await wait(`document.querySelector('[data-testid="topic-ctx-menu"]')?.dataset.presence === 'open'`, 'ctx menu')
      await evaluate(`document.querySelector('[data-testid="topic-ctx-assign"]').click()`)
      await wait(`document.querySelector('[data-testid="topic-assign-pop"]')?.dataset.presence === 'open'`, 'assign pop')
      await waitCssSettled(evaluate, '[data-testid="topic-assign-pop"]', { label: 'assign pop settled' })
    }
    await openAssign()
    await evaluate(`document.querySelector('[data-testid="topic-assign-${projB.id}"]').click()`)
    await waitFor(() => core.db.getTopic(mainTopic.id).projectId === projB.id, 'reassigned to projB')
    await openAssign()
    await evaluate(`document.querySelector('[data-testid="topic-assign-clear"]').click()`)
    await waitFor(() => core.db.getTopic(mainTopic.id).projectId === '', 'cleared to unassigned')

    assert.deepEqual(await evaluate('window.__k259Errors.slice()'), [], 'zero page/console errors')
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
