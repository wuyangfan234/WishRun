// #198 Real Chromium render verification for ported public PR #22:
// "Show a GitHub mark next to projects bound to a GitHub repo"
// Covers all 5 mount sites across desktop (1440x900) and mobile (390x844), zh light & en dark:
//   1. Sidebar project rows (interactive <a> inside div[role=button], 24x24 hit box, -5px margin fold, non-bubbling click & keys)
//   2. Sidebar topic assign menu (passive <span> inside <button>, zero <a> inside <button>)
//   3. Sidebar rail projects flyout menu (passive <span> inside <button>, zero <a> inside <button>)
//   4. Kanban board card project chip (passive <span> 14x14 inside <button>, long name retains ellipsis)
//   5. Settings -> Projects list (interactive <a> outside <button>, 24x24 hit box, zero overflow)
// Also verifies unbound, `local/*` placeholder, and `javascript:` stored values render NO badge at all.
// Set IC_K198_EVIDENCE=1 to write screenshots + report.json to evidence/k198-pr22/.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { evidenceOut } from './helpers/evidence-out.mjs'
import {
  fetchBounded,
  findChromium,
  freePorts,
  killOnAbort,
  launchChromium,
  openPage,
  renderTest,
  startKernel,
  stop,
  waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const binary = findChromium()
const evidence = process.env.IC_K198_EVIDENCE === '1' && evidenceOut('k198-pr22')

const r1 = n => Math.round(n * 10) / 10

const PROJECTS = [
  {
    id: 'proj-gh-long',
    name: 'alpha-web',
    displayName: 'Alpha Web Platform Very Long Name For Ellipsis Verification',
    githubRepo: 'octo/demo-repo.git',
    expectedSlug: 'octo/demo-repo',
    expectedUrl: 'https://github.com/octo/demo-repo',
    bound: true,
    accent: '#3b82f6',
  },
  {
    id: 'proj-gh-short',
    name: 'acme-api',
    displayName: 'Acme API',
    githubRepo: 'acme/web-app',
    expectedSlug: 'acme/web-app',
    expectedUrl: 'https://github.com/acme/web-app',
    bound: true,
    accent: '#8b5cf6',
  },
  {
    id: 'proj-local',
    name: 'beta-local',
    displayName: 'Beta Local Tool',
    githubRepo: 'local/beta-local',
    bound: false,
    accent: '#67B970',
  },
  {
    id: 'proj-unsafe',
    name: 'gamma-unsafe',
    displayName: 'Gamma Unsafe Input',
    githubRepo: 'javascript:alert(1)',
    bound: false,
    accent: '#e11d48',
  },
  {
    id: 'proj-unbound',
    name: 'delta-plain',
    displayName: 'Delta Plain Workspace',
    githubRepo: '',
    mode: 'workspace',
    bound: false,
    accent: '#f59e0b',
  },
]

const titleFor = (locale, slug) => (locale === 'zh' ? zh : en)['projectGithub.openRepo'].replace('{slug}', slug)

renderTest('#198 真渲染（PR #22）：桌面 1440 与手机 390 明暗双语下 5 处 GitHub 标识、外链安全、按钮不嵌套与点击不冒泡', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k198-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const db = openCoreDb({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
    try {
      db.updateSettings({ onboardingCompleted: true })
      for (const p of PROJECTS) {
        const repoPath = join(root, 'repos', p.name)
        mkdirSync(repoPath, { recursive: true })
        db.createProject({
          id: p.id,
          name: p.name,
          displayName: p.displayName,
          githubRepo: p.githubRepo,
          repoPath,
          defaultBranch: 'main',
          mode: p.mode || 'repo',
          accent: p.accent,
        })
      }
      db.createTopic({
        id: 'topic-demo',
        title: 'Demo Sprint Topic',
        projectId: 'proj-gh-long',
      })
      db.createTodo({
        id: 'todo-gh-long',
        projectId: 'proj-gh-long',
        topicId: 'topic-demo',
        title: 'Verify long bound project chip ellipsis and Octocat mark',
        phase: 'todo',
      })
      db.createTodo({
        id: 'todo-gh-short',
        projectId: 'proj-gh-short',
        title: 'Verify short bound project chip mark',
        phase: 'todo',
      })
      db.createTodo({
        id: 'todo-local',
        projectId: 'proj-local',
        title: 'Local placeholder project renders no GitHub mark',
        phase: 'todo',
      })
      db.createTodo({
        id: 'todo-unsafe',
        projectId: 'proj-unsafe',
        title: 'Unsafe protocol stored value renders no GitHub mark',
        phase: 'todo',
      })
    } finally {
      db.close()
    }

    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 10_000, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__k198Errors = []
        const origErr = console.error.bind(console)
        console.error = (...args) => { window.__k198Errors.push('console:' + args.map(String).join(' ')); origErr(...args) }
        window.addEventListener('error', e => window.__k198Errors.push('pageerror:' + (e.message || String(e.error || ''))))
        window.addEventListener('unhandledrejection', e => window.__k198Errors.push('rejection:' + String(e.reason || '')))
      })()`,
    })
    if (evidence) mkdirSync(evidence, { recursive: true })

    const setViewport = (width, height, mobile) => send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile, deviceScaleFactor: mobile ? 2 : 1,
    })
    const wait = (expr, label = expr) => waitFor(() => evaluate(expr), 10_000, label)
    const raf2 = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
    const snap = async name => {
      if (!evidence) return
      await raf2()
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const openApp = async ({ width, height, mobile, locale, theme }) => {
      await setViewport(width, height, mobile)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
      await wait('Boolean(document.querySelector(".ic-topbar"))', 'topbar')
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}'); true`)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
      await wait(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}')`, 'theme+locale')
      await wait('Boolean(document.querySelector(".ic-sb-foot"))', 'sb-foot')
      await raf2()
    }
    const openMobileSidebar = async () => {
      await wait('Boolean(document.querySelector(".ic-mobile-menu-btn"))', 'mobile menu btn')
      await evaluate('document.querySelector(".ic-mobile-menu-btn").click(); true')
      await wait('Boolean(document.querySelector(".ic-sidebar.open")) && Math.abs(document.querySelector(".ic-sidebar.open").getBoundingClientRect().left) < 1', 'sidebar open')
      await raf2()
    }
    const closeMobileSidebar = async () => {
      await evaluate('document.querySelector(".ic-sidebar.open .ic-sb-head button")?.click(); true')
      await wait('!document.querySelector(".ic-sidebar.open")', 'sidebar closed')
      await raf2()
    }
    const clickPoint = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    }
    const pressKey = async (key, code, windowsVirtualKeyCode) => {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode })
    }

    const inspectSidebarRows = () => evaluate(`(() => {
      const rows = [...document.querySelectorAll('#sidebar-projects .ic-nav-item[role="button"]')]
      return {
        vw: window.innerWidth,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        nestedLinksInButtons: document.querySelectorAll('#sidebar-projects button a').length,
        errors: [...(window.__k198Errors || [])],
        rows: rows.map(row => {
          const label = row.querySelector('.ic-nav-item-label')
          const link = row.querySelector('[data-testid="project-github-link"]')
          const span = row.querySelector('[data-testid="project-github-badge"]')
          const svg = (link || span)?.querySelector('svg.ic-project-gh-mark') || null
          const rr = row.getBoundingClientRect()
          const lr = label ? label.getBoundingClientRect() : null
          const br = (link || span) ? (link || span).getBoundingClientRect() : null
          const sr = svg ? svg.getBoundingClientRect() : null
          const cs = (link || span) ? getComputedStyle(link || span) : null
          const lcs = label ? getComputedStyle(label) : null
          return {
            label: label ? label.textContent : '',
            active: row.classList.contains('active'),
            rowTag: row.tagName,
            rowRole: row.getAttribute('role'),
            rowH: +rr.height.toFixed(1),
            rowR: +rr.right.toFixed(1),
            labelEllipsis: lcs ? { overflow: lcs.overflowX, textOverflow: lcs.textOverflow, truncated: label.scrollWidth > label.clientWidth } : null,
            labelW: lr ? +lr.width.toFixed(1) : 0,
            hasLink: Boolean(link),
            hasSpan: Boolean(span),
            closestButton: Boolean((link || span)?.closest('button')),
            href: link ? link.getAttribute('href') : null,
            target: link ? link.getAttribute('target') : null,
            rel: link ? link.getAttribute('rel') : null,
            title: (link || span)?.getAttribute('title') || null,
            ariaLabel: (link || span)?.getAttribute('aria-label') || null,
            opacity: cs ? cs.opacity : null,
            box: br ? { l: +br.left.toFixed(1), t: +br.top.toFixed(1), r: +br.right.toFixed(1), b: +br.bottom.toFixed(1), w: +br.width.toFixed(1), h: +br.height.toFixed(1) } : null,
            svgBox: sr ? { w: +sr.width.toFixed(1), h: +sr.height.toFixed(1) } : null,
          }
        }),
      }
    })()`)

    const inspectMenuContainer = selector => evaluate(`(() => {
      const pop = document.querySelector(${JSON.stringify(selector)})
      if (!pop) return null
      const buttons = [...pop.querySelectorAll('button.ic-nav-item')]
      return {
        vw: window.innerWidth,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        anchorsInsideButtons: pop.querySelectorAll('button a').length,
        anyAnchors: pop.querySelectorAll('a').length,
        errors: [...(window.__k198Errors || [])],
        items: buttons.map(btn => {
          const label = btn.querySelector('.ic-nav-item-label')
          const badge = btn.querySelector('[data-testid="project-github-badge"]')
          const link = btn.querySelector('[data-testid="project-github-link"]')
          const svg = badge?.querySelector('svg.ic-project-gh-mark') || null
          const br = badge ? badge.getBoundingClientRect() : null
          const sr = svg ? svg.getBoundingClientRect() : null
          return {
            label: label ? label.textContent : '',
            hasSpan: Boolean(badge),
            hasLink: Boolean(link),
            insideButton: Boolean(badge?.closest('button')),
            title: badge?.getAttribute('title') || null,
            ariaLabel: badge?.getAttribute('aria-label') || null,
            box: br ? { w: +br.width.toFixed(1), h: +br.height.toFixed(1) } : null,
            svgBox: sr ? { w: +sr.width.toFixed(1), h: +sr.height.toFixed(1) } : null,
          }
        }),
      }
    })()`)

    const inspectBoardCards = () => evaluate(`(() => {
      const ids = ['todo-gh-long', 'todo-gh-short', 'todo-local', 'todo-unsafe']
      return {
        vw: window.innerWidth,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        anchorsInsideCardButtons: document.querySelectorAll('button.ic-todo-card a').length,
        errors: [...(window.__k198Errors || [])],
        cards: ids.map(id => {
          const card = document.querySelector('[data-testid="todo-card-' + id + '"]')
          if (!card) return { id, missing: true }
          const chip = card.querySelector('[data-testid="card-project"]')
          const nameSpan = chip?.querySelector('.ic-project-avatar + span') || null
          const badge = chip?.querySelector('[data-testid="project-github-badge"]') || null
          const link = chip?.querySelector('[data-testid="project-github-link"]') || null
          const svg = badge?.querySelector('svg.ic-project-gh-mark') || null
          const cr = chip ? chip.getBoundingClientRect() : null
          const br = badge ? badge.getBoundingClientRect() : null
          const sr = svg ? svg.getBoundingClientRect() : null
          const ncs = nameSpan ? getComputedStyle(nameSpan) : null
          return {
            id,
            cardTag: card.tagName,
            hasChip: Boolean(chip),
            chipLabel: nameSpan ? nameSpan.textContent : '',
            nameEllipsis: ncs ? {
              overflow: ncs.overflowX,
              textOverflow: ncs.textOverflow,
              whiteSpace: ncs.whiteSpace,
              truncated: nameSpan.scrollWidth > nameSpan.clientWidth,
              scrollW: nameSpan.scrollWidth,
              clientW: nameSpan.clientWidth,
            } : null,
            hasSpan: Boolean(badge),
            hasLink: Boolean(link),
            insideButton: Boolean(badge?.closest('button')),
            title: badge?.getAttribute('title') || null,
            ariaLabel: badge?.getAttribute('aria-label') || null,
            chipBox: cr ? { l: +cr.left.toFixed(1), r: +cr.right.toFixed(1), w: +cr.width.toFixed(1), h: +cr.height.toFixed(1) } : null,
            box: br ? { l: +br.left.toFixed(1), r: +br.right.toFixed(1), w: +br.width.toFixed(1), h: +br.height.toFixed(1) } : null,
            svgBox: sr ? { w: +sr.width.toFixed(1), h: +sr.height.toFixed(1) } : null,
          }
        }),
      }
    })()`)

    const inspectSettingsProjects = () => evaluate(`(() => {
      const scroller = document.querySelector('.ic-page-scroll')
      const ids = ['proj-gh-long', 'proj-gh-short', 'proj-local', 'proj-unsafe', 'proj-unbound']
      return {
        vw: window.innerWidth,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        scrollerOverflowX: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
        anchorsInsideButtons: document.querySelectorAll('[data-testid="settings-projects-list"] button a').length,
        errors: [...(window.__k198Errors || [])],
        rows: ids.map(id => {
          const row = document.querySelector('[data-testid="settings-project-' + id + '"]')
          if (!row) return { id, missing: true }
          const nameEl = row.querySelector('.ic-project-row-name')
          const link = row.querySelector('[data-testid="project-github-link"]')
          const span = row.querySelector('[data-testid="project-github-badge"]')
          const svg = link?.querySelector('svg.ic-project-gh-mark') || null
          const rr = row.getBoundingClientRect()
          const br = link ? link.getBoundingClientRect() : null
          const sr = svg ? svg.getBoundingClientRect() : null
          const ncs = nameEl ? getComputedStyle(nameEl) : null
          return {
            id,
            name: nameEl ? nameEl.textContent : '',
            rowH: +rr.height.toFixed(1),
            rowR: +rr.right.toFixed(1),
            nameEllipsis: ncs ? { overflow: ncs.overflowX, textOverflow: ncs.textOverflow, truncated: nameEl.scrollWidth > nameEl.clientWidth } : null,
            hasLink: Boolean(link),
            hasSpan: Boolean(span),
            closestButton: Boolean(link?.closest('button')),
            href: link ? link.getAttribute('href') : null,
            target: link ? link.getAttribute('target') : null,
            rel: link ? link.getAttribute('rel') : null,
            title: link?.getAttribute('title') || null,
            ariaLabel: link?.getAttribute('aria-label') || null,
            opacity: link ? getComputedStyle(link).opacity : null,
            box: br ? { l: +br.left.toFixed(1), t: +br.top.toFixed(1), r: +br.right.toFixed(1), b: +br.bottom.toFixed(1), w: +br.width.toFixed(1), h: +br.height.toFixed(1) } : null,
            svgBox: sr ? { w: +sr.width.toFixed(1), h: +sr.height.toFixed(1) } : null,
          }
        }),
      }
    })()`)

    const assertSidebarRows = (data, locale, tag) => {
      assert.deepEqual(data.errors, [], `${tag} sidebar errors`)
      assert.ok(data.docOverflowX <= 1, `${tag} sidebar overflow=${data.docOverflowX}`)
      assert.equal(data.nestedLinksInButtons, 0, `${tag} zero <a> inside <button> in sidebar`)
      const byLabel = new Map(data.rows.map(r => [r.label, r]))
      const unboundH = byLabel.get(PROJECTS[2].displayName).rowH
      for (const p of PROJECTS) {
        const row = byLabel.get(p.displayName)
        assert.ok(row, `${tag} sidebar row present: ${p.displayName}`)
        assert.equal(row.rowTag, 'DIV')
        assert.equal(row.rowRole, 'button')
        assert.equal(row.closestButton, false, `${tag} ${p.id} must not sit inside <button>`)
        assert.ok(Math.abs(row.rowH - unboundH) <= 1, `${tag} ${p.id} rowH=${row.rowH} vs unbound=${unboundH}`)
        if (p.bound) {
          const wantTitle = titleFor(locale, p.expectedSlug)
          assert.equal(row.hasLink, true, `${tag} ${p.id} has interactive <a>`)
          assert.equal(row.hasSpan, false, `${tag} ${p.id} is link, not passive span`)
          assert.equal(row.href, p.expectedUrl, `${tag} ${p.id} href`)
          assert.equal(row.target, '_blank', `${tag} ${p.id} target`)
          assert.equal(row.rel, 'noopener noreferrer', `${tag} ${p.id} rel`)
          assert.equal(row.title, wantTitle, `${tag} ${p.id} title`)
          assert.equal(row.ariaLabel, wantTitle, `${tag} ${p.id} aria-label`)
          assert.equal(row.opacity, '1', `${tag} ${p.id} full opacity`)
          assert.equal(row.box.w, 24, `${tag} ${p.id} 24px width hit box`)
          assert.equal(row.box.h, 24, `${tag} ${p.id} 24px height hit box`)
          assert.equal(row.svgBox.w, 14, `${tag} ${p.id} 14px glyph w`)
          assert.equal(row.svgBox.h, 14, `${tag} ${p.id} 14px glyph h`)
          assert.ok(row.box.r <= row.rowR + 1, `${tag} ${p.id} badge within row right bound`)
          if (p.id === 'proj-gh-long') {
            assert.equal(row.labelEllipsis.textOverflow, 'ellipsis')
            assert.equal(row.labelEllipsis.truncated, true, `${tag} long sidebar label truncates`)
          }
        } else {
          assert.equal(row.hasLink, false, `${tag} ${p.id} no link`)
          assert.equal(row.hasSpan, false, `${tag} ${p.id} no span`)
        }
      }
    }

    const assertPassiveMenu = (data, locale, tag) => {
      assert.ok(data, `${tag} menu open`)
      assert.deepEqual(data.errors, [], `${tag} menu errors`)
      assert.equal(data.anchorsInsideButtons, 0, `${tag} zero <a> inside <button>`)
      assert.equal(data.anyAnchors, 0, `${tag} zero <a> in button menu`)
      const byLabel = new Map(data.items.map(r => [r.label, r]))
      for (const p of PROJECTS) {
        const item = byLabel.get(p.displayName)
        assert.ok(item, `${tag} menu item present: ${p.displayName}`)
        assert.equal(item.hasLink, false, `${tag} ${p.id} never renders <a> inside menu button`)
        if (p.bound) {
          const wantTitle = titleFor(locale, p.expectedSlug)
          assert.equal(item.hasSpan, true, `${tag} ${p.id} renders passive <span>`)
          assert.equal(item.insideButton, true, `${tag} ${p.id} sits inside <button>`)
          assert.equal(item.title, wantTitle, `${tag} ${p.id} tooltip`)
          assert.equal(item.ariaLabel, wantTitle, `${tag} ${p.id} aria-label`)
          assert.equal(item.svgBox.w, 14)
          assert.equal(item.svgBox.h, 14)
        } else {
          assert.equal(item.hasSpan, false, `${tag} ${p.id} hidden when unbound/invalid`)
        }
      }
    }

    const assertBoardCards = (data, locale, tag) => {
      assert.deepEqual(data.errors, [], `${tag} board errors`)
      assert.ok(data.docOverflowX <= 1, `${tag} board overflow=${data.docOverflowX}`)
      assert.equal(data.anchorsInsideCardButtons, 0, `${tag} zero <a> inside card <button>`)
      const expectCard = {
        'todo-gh-long': PROJECTS[0],
        'todo-gh-short': PROJECTS[1],
        'todo-local': PROJECTS[2],
        'todo-unsafe': PROJECTS[3],
      }
      for (const c of data.cards) {
        const p = expectCard[c.id]
        assert.equal(c.missing, undefined, `${tag} card ${c.id} present`)
        assert.equal(c.cardTag, 'BUTTON')
        assert.equal(c.hasChip, true)
        assert.equal(c.hasLink, false, `${tag} ${c.id} never renders <a> inside card <button>`)
        if (p.bound) {
          const wantTitle = titleFor(locale, p.expectedSlug)
          assert.equal(c.hasSpan, true, `${tag} ${c.id} passive badge`)
          assert.equal(c.insideButton, true)
          assert.equal(c.title, wantTitle, `${tag} ${c.id} title`)
          assert.equal(c.ariaLabel, wantTitle, `${tag} ${c.id} aria-label`)
          assert.equal(c.box.w, 14, `${tag} ${c.id} board chip badge is 14px wide`)
          assert.equal(c.box.h, 14, `${tag} ${c.id} board chip badge is 14px tall`)
          assert.equal(c.svgBox.w, 14)
          assert.equal(c.svgBox.h, 14)
          assert.ok(c.box.r <= c.chipBox.r + 1, `${tag} ${c.id} badge stays inside chip`)
          if (c.id === 'todo-gh-long') {
            assert.equal(c.nameEllipsis.overflow, 'hidden')
            assert.equal(c.nameEllipsis.textOverflow, 'ellipsis')
            assert.equal(c.nameEllipsis.whiteSpace, 'nowrap')
            assert.equal(c.nameEllipsis.truncated, true, `${tag} long project chip name keeps ellipsis (scrollW=${c.nameEllipsis.scrollW} clientW=${c.nameEllipsis.clientW})`)
          }
        } else {
          assert.equal(c.hasSpan, false, `${tag} ${c.id} unbound/invalid hidden`)
        }
      }
    }

    const assertSettingsProjects = (data, locale, tag) => {
      assert.deepEqual(data.errors, [], `${tag} settings errors`)
      assert.ok(data.docOverflowX <= 1 && data.scrollerOverflowX <= 1, `${tag} settings overflow doc=${data.docOverflowX} scroller=${data.scrollerOverflowX}`)
      assert.equal(data.anchorsInsideButtons, 0, `${tag} settings zero <a> inside <button>`)
      const byId = new Map(data.rows.map(r => [r.id, r]))
      for (const p of PROJECTS) {
        const row = byId.get(p.id)
        assert.ok(row && !row.missing, `${tag} settings row ${p.id}`)
        assert.ok(row.rowR <= data.vw + 1, `${tag} settings row ${p.id} within viewport`)
        if (p.bound) {
          const wantTitle = titleFor(locale, p.expectedSlug)
          assert.equal(row.hasLink, true, `${tag} ${p.id} interactive <a>`)
          assert.equal(row.hasSpan, false)
          assert.equal(row.closestButton, false, `${tag} ${p.id} not inside <button>`)
          assert.equal(row.href, p.expectedUrl)
          assert.equal(row.target, '_blank')
          assert.equal(row.rel, 'noopener noreferrer')
          assert.equal(row.title, wantTitle)
          assert.equal(row.ariaLabel, wantTitle)
          assert.equal(row.opacity, '1')
          assert.equal(row.box.w, 24)
          assert.equal(row.box.h, 24)
          assert.equal(row.svgBox.w, 14)
          assert.equal(row.svgBox.h, 14)
          assert.ok(row.box.r <= row.rowR + 1 && row.box.r <= data.vw + 1, `${tag} ${p.id} badge within row & viewport`)
        } else {
          assert.equal(row.hasLink, false)
          assert.equal(row.hasSpan, false)
        }
      }
    }

    const report = {
      browser: (await send('Browser.getVersion')).product,
      node: process.version,
      kernel: 'main.mjs --no-engine',
      desktop: [],
      mobile: [],
      propagation: null,
    }

    // 1. Desktop matrix: 1440x900 zh-light & en-dark covering all 5 mount sites
    const desktopCombos = [
      { tag: '1440-zh-light', width: 1440, height: 900, mobile: false, locale: 'zh', theme: 'light' },
      { tag: '1440-en-dark', width: 1440, height: 900, mobile: false, locale: 'en', theme: 'dark' },
    ]
    for (const c of desktopCombos) {
      await openApp(c)
      await wait('document.querySelectorAll("#sidebar-projects .ic-nav-item[role=button]").length === 5', 'sidebar projects')
      // Switch board scope to 'all' so every TodoCard renders [data-testid="card-project"]
      await wait('Boolean(document.querySelector("[data-testid=board-scope-all]"))', 'board scope all')
      await evaluate('document.querySelector("[data-testid=board-scope-all]").click(); true')
      await wait('document.querySelectorAll("[data-testid=card-project]").length >= 4', 'board card chips')
      await raf2()

      const sb = await inspectSidebarRows()
      assertSidebarRows(sb, c.locale, c.tag)
      const board = await inspectBoardCards()
      assertBoardCards(board, c.locale, c.tag)
      await snap(`workbench-sidebar-board-${c.tag}`)

      // Non-bubbling real CDP mouse + keyboard test on desktop zh-light:
      // Select Acme API first, then click & Enter/Space on Alpha Web's GitHub <a>; active project must stay Acme API.
      if (c.tag === '1440-zh-light') {
        const acmeCenter = await evaluate(`(() => {
          const row = [...document.querySelectorAll('#sidebar-projects .ic-nav-item[role="button"]')]
            .find(r => r.querySelector('.ic-nav-item-label')?.textContent === 'Acme API')
          const r = row.querySelector('.ic-nav-item-label').getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })()`)
        await clickPoint(acmeCenter.x, acmeCenter.y)
        await wait(`(() => {
          const a = document.querySelector('#sidebar-projects .ic-nav-item.active .ic-nav-item-label')
          return a && a.textContent === 'Acme API'
        })()`, 'select Acme API')

        // Prevent external navigation only (do NOT stopPropagation!) so React's root handler still runs.
        const alphaLinkPt = await evaluate(`(() => {
          const row = [...document.querySelectorAll('#sidebar-projects .ic-nav-item[role="button"]')]
            .find(r => r.querySelector('.ic-nav-item-label')?.textContent.startsWith('Alpha Web Platform'))
          const a = row.querySelector('[data-testid="project-github-link"]')
          window.__k198LinkClicks = 0
          a.addEventListener('click', e => { window.__k198LinkClicks++; e.preventDefault() })
          const r = a.getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })()`)

        await clickPoint(alphaLinkPt.x, alphaLinkPt.y)
        await raf2()
        const afterLinkClick = await evaluate(`({
          clicks: window.__k198LinkClicks,
          active: document.querySelector('#sidebar-projects .ic-nav-item.active .ic-nav-item-label')?.textContent || '',
        })`)
        assert.equal(afterLinkClick.clicks, 1, 'real CDP click reached GitHub <a>')
        assert.equal(afterLinkClick.active, 'Acme API', 'clicking GitHub <a> must NOT bubble to select parent row')

        // Focus GitHub <a> and press Space and Enter via real CDP keyboard events
        await evaluate(`(() => {
          const row = [...document.querySelectorAll('#sidebar-projects .ic-nav-item[role="button"]')]
            .find(r => r.querySelector('.ic-nav-item-label')?.textContent.startsWith('Alpha Web Platform'))
          row.querySelector('[data-testid="project-github-link"]').focus()
          return true
        })()`)
        await pressKey(' ', 'Space', 32)
        await pressKey('Enter', 'Enter', 13)
        await raf2()
        const afterKeys = await evaluate(`({
          active: document.querySelector('#sidebar-projects .ic-nav-item.active .ic-nav-item-label')?.textContent || '',
          focusedTestId: document.activeElement?.getAttribute('data-testid') || '',
        })`)
        assert.equal(afterKeys.focusedTestId, 'project-github-link')
        assert.equal(afterKeys.active, 'Acme API', 'Space/Enter on GitHub <a> must NOT bubble to select parent row')

        // Positive control: clicking sibling label on the same row DOES select Alpha Web Platform
        const alphaLabelPt = await evaluate(`(() => {
          const row = [...document.querySelectorAll('#sidebar-projects .ic-nav-item[role="button"]')]
            .find(r => r.querySelector('.ic-nav-item-label')?.textContent.startsWith('Alpha Web Platform'))
          const r = row.querySelector('.ic-nav-item-label').getBoundingClientRect()
          return { x: r.left + Math.min(20, r.width / 2), y: r.top + r.height / 2 }
        })()`)
        await clickPoint(alphaLabelPt.x, alphaLabelPt.y)
        await wait(`(() => {
          const a = document.querySelector('#sidebar-projects .ic-nav-item.active .ic-nav-item-label')
          return a && a.textContent.startsWith('Alpha Web Platform')
        })()`, 'positive control selects Alpha Web Platform')

        report.propagation = {
          linkClicksReceived: afterLinkClick.clicks,
          activeAfterLinkClick: afterLinkClick.active,
          activeAfterSpaceAndEnter: afterKeys.active,
          activeAfterSiblingLabelClick: PROJECTS[0].displayName,
        }
      }

      // Mount 2: Sidebar topic assign menu opened from topic context menu (passive <span> inside <button>)
      await wait('Boolean(document.querySelector("[data-testid=topic-row-topic-demo]"))', 'topic row')
      await evaluate(`(() => {
        const row = document.querySelector("[data-testid=topic-row-topic-demo]")
        const r = row.getBoundingClientRect()
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 10 }))
        return true
      })()`)
      await wait('Boolean(document.querySelector("[data-testid=topic-ctx-assign]"))', 'topic ctx assign')
      await evaluate('document.querySelector("[data-testid=topic-ctx-assign]").click(); true')
      await wait('Boolean(document.querySelector("[data-testid=topic-assign-pop]"))', 'topic assign pop')
      await raf2()
      const assignMenu = await inspectMenuContainer('[data-testid="topic-assign-pop"]')
      assertPassiveMenu(assignMenu, c.locale, `${c.tag}:assign-menu`)
      await snap(`sidebar-assign-menu-${c.tag}`)
      await pressKey('Escape', 'Escape', 27)
      await wait('!document.querySelector("[data-testid=topic-assign-pop]")', 'assign pop closed')

      // Mount 3: Sidebar rail projects flyout menu (passive <span> inside <button>)
      await evaluate('document.querySelector(".ic-sb-toggle").click(); true')
      await wait('document.querySelector(".ic-sidebar")?.dataset.rail === "true"', 'rail collapsed')
      await evaluate('document.querySelector("button[data-rail-menu=projects]").click(); true')
      await wait('Boolean(document.querySelector("[data-testid=sidebar-rail-pop]"))', 'rail projects pop')
      await raf2()
      const railMenu = await inspectMenuContainer('[data-testid="sidebar-rail-pop"]')
      assertPassiveMenu(railMenu, c.locale, `${c.tag}:rail-menu`)
      await snap(`sidebar-rail-menu-${c.tag}`)
      await pressKey('Escape', 'Escape', 27)
      await wait('!document.querySelector("[data-testid=sidebar-rail-pop]")', 'rail pop closed')
      await evaluate('document.querySelector(".ic-sb-toggle").click(); true')
      await wait('document.querySelector(".ic-sidebar")?.dataset.rail === "false"', 'rail expanded')

      // Mount 5: Settings -> Projects list (interactive <a> outside <button>)
      const navLabel = c.locale === 'zh' ? zh['nav.settings'] : en['nav.settings']
      await evaluate(`document.querySelector('nav.ic-sb-foot button[aria-label="${navLabel}"]').click(); true`)
      await wait('Boolean(document.querySelector("[data-testid=settings-tab-projects]"))', 'settings projects tab')
      await evaluate('document.querySelector("[data-testid=settings-tab-projects]").click(); true')
      await wait('Boolean(document.querySelector("[data-testid=settings-project-proj-gh-long]"))', 'settings projects rows')
      await raf2()
      const settings = await inspectSettingsProjects()
      assertSettingsProjects(settings, c.locale, `${c.tag}:settings`)
      await snap(`settings-projects-${c.tag}`)

      report.desktop.push({
        tag: c.tag,
        sidebarRowHeights: sb.rows.map(r => [r.label.slice(0, 16), r.rowH, r.hasLink]),
        assignMenuItems: assignMenu.items.length,
        assignAnchorsInButtons: assignMenu.anchorsInsideButtons,
        railMenuItems: railMenu.items.length,
        railAnchorsInButtons: railMenu.anchorsInsideButtons,
        boardLongChipEllipsis: board.cards[0].nameEllipsis,
        boardLongBadgeBox: board.cards[0].box,
        settingsBoundBox: settings.rows[0].box,
        overflow: [sb.docOverflowX, board.docOverflowX, settings.docOverflowX, settings.scrollerOverflowX],
      })
    }

    // 2. Mobile matrix: 390x844 zh-light & en-dark (drawer project rows, board card chips, settings project list)
    const mobileCombos = [
      { tag: '390-zh-light', width: 390, height: 844, mobile: true, locale: 'zh', theme: 'light' },
      { tag: '390-en-dark', width: 390, height: 844, mobile: true, locale: 'en', theme: 'dark' },
    ]
    for (const c of mobileCombos) {
      await openApp(c)
      await openMobileSidebar()
      await evaluate('document.querySelector(".ic-sb-project-toggle").click(); true')
      await wait('!document.querySelector("#sidebar-projects").hidden', 'mobile projects expanded')
      await raf2()
      const sb = await inspectSidebarRows()
      assertSidebarRows(sb, c.locale, `${c.tag}:drawer`)
      await snap(`mobile-sidebar-${c.tag}`)

      // Close drawer -> Board panel -> All projects scope
      await closeMobileSidebar()
      await wait('Boolean(document.querySelector("[data-testid=phone-board]"))', 'phone board tab')
      await evaluate('document.querySelector("[data-testid=phone-board]").click(); true')
      await wait('Boolean(document.querySelector("[data-testid=board-scope-all]"))', 'mobile board scope all')
      await evaluate('document.querySelector("[data-testid=board-scope-all]").click(); true')
      await wait('document.querySelectorAll("[data-testid=card-project]").length >= 4', 'mobile board chips')
      await raf2()
      const board = await inspectBoardCards()
      assertBoardCards(board, c.locale, `${c.tag}:board`)
      await snap(`mobile-board-${c.tag}`)

      // Open drawer -> Settings -> Projects tab
      await openMobileSidebar()
      const navLabel = c.locale === 'zh' ? zh['nav.settings'] : en['nav.settings']
      await evaluate(`document.querySelector('nav.ic-sb-foot button[aria-label="${navLabel}"]').click(); true`)
      await wait('Boolean(document.querySelector("[data-testid=settings-tab-projects]"))', 'mobile settings projects tab')
      await evaluate('document.querySelector("[data-testid=settings-tab-projects]").click(); true')
      await wait('Boolean(document.querySelector("[data-testid=settings-project-proj-gh-long]"))', 'mobile settings projects rows')
      await evaluate('document.querySelector("[data-testid=settings-project-proj-gh-long]").scrollIntoView({ block: "end" }); true')
      await raf2()
      const settings = await inspectSettingsProjects()
      assertSettingsProjects(settings, c.locale, `${c.tag}:settings`)
      await snap(`mobile-settings-projects-${c.tag}`)

      report.mobile.push({
        tag: c.tag,
        sidebarRowHeights: sb.rows.map(r => [r.label.slice(0, 16), r.rowH, r.hasLink]),
        boardLongChipEllipsis: board.cards[0].nameEllipsis,
        boardLongBadgeBox: board.cards[0].box,
        settingsBoundBox: settings.rows[0].box,
        overflow: [sb.docOverflowX, board.docOverflowX, settings.docOverflowX, settings.scrollerOverflowX],
        maxSettingsRowRight: Math.max(...settings.rows.map(r => r.rowR)),
        viewportWidth: c.width,
      })
    }

    if (evidence) {
      writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
