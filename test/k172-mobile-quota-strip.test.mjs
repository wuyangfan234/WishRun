// @tier render @area quota shell
// #172 Mobile portrait workbench quota strip: single-row horizontal scroll instead of multi-row wrap.
//
// Verifies:
//   1. Unit tests for `computeQuotaScrollState` (0/1/N chips, start/middle/end scroll, invalid inputs).
//   2. Static CSS / JSX / compiled `web/dist/app.css` guards (single-row flex, `flex: 0 0 auto`,
//      `overflow-x: auto; overflow-y: hidden; -webkit-overflow-scrolling: touch`, long-name ellipsis,
//      dynamic fade masks, no `display: contents` regression, token-only CSS, preserved testids/ARIA).
//   3. Real render (isolated `--no-engine` kernel + Chromium, `?welcome=0`, #150 temp-dir helper):
//      - Multi-provider (5 enabled → 4 chips + `+1`, including an ultra-long custom label) on phone
//        board view (390×844, 360×800) and desktop (1440×900) across zh-light & en-dark.
//      - Single-row baseline alignment, strip height, horizontal scrollability (`scrollWidth > clientWidth`),
//        scroll to middle & end with dynamic edge fades, touch swipe & keyboard ArrowRight scroll,
//        pinned lead/refresh/detail actions, preserved click behaviors, zero page horizontal overflow.
//      - Boundaries: 1 normal provider, 0 enabled providers, and 1 ultra-long-name provider at 390/360.
//   4. #394 `scrollTrackTo` against a track that is still scrolling: a swipe keeps its momentum after touchend, and
//      those frames land on top of a scroll position the test has just set.
//
// Run `IC_K172_EVIDENCE=1 node --test test/k172-mobile-quota-strip.test.mjs` to save screenshots and
// `report.json` into `evidence/k172-mobile-quota-strip/`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeQuotaScrollState } from '../frontend/src/lib/quota-strip.js'
import { openCoreDb } from '../src/core/db.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, sleep, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('../', import.meta.url))
const LONG_LABEL = 'Acme Enterprise Long Production Gateway Provider Cluster'

function ruleBody(css, selector, from = 0) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{`, 'g')
  re.lastIndex = from
  const m = re.exec(css)
  assert.ok(m, `missing rule ${selector}`)
  const start = m.index + m[0].length
  const end = css.indexOf('}', start)
  assert.ok(end > start, `unclosed rule ${selector}`)
  return css.slice(start, end)
}

function mediaBlocks(css, query) {
  const out = []
  let from = 0
  while (true) {
    const at = css.indexOf(query, from)
    if (at < 0) break
    const open = css.indexOf('{', at)
    let depth = 0
    for (let i = open; i < css.length; i++) {
      if (css[i] === '{') depth++
      else if (css[i] === '}' && --depth === 0) {
        out.push(css.slice(open + 1, i))
        from = i + 1
        break
      }
    }
  }
  assert.ok(out.length > 0, `missing media block ${query}`)
  return out.join('\n')
}

test('k172 单元：computeQuotaScrollState 正确判定无滚动、起点、中段、终点与边界值', () => {
  assert.deepEqual(computeQuotaScrollState({ scrollLeft: 0, scrollWidth: 180, clientWidth: 180 }), {
    scrollable: false, canScrollLeft: false, canScrollRight: false,
  })
  assert.deepEqual(computeQuotaScrollState({ scrollLeft: 0, scrollWidth: 181, clientWidth: 180 }), {
    scrollable: false, canScrollLeft: false, canScrollRight: false,
  }, '1px sub-pixel epsilon must not trigger spurious scroll state')
  assert.deepEqual(computeQuotaScrollState({ scrollLeft: 0, scrollWidth: 420, clientWidth: 180 }), {
    scrollable: true, canScrollLeft: false, canScrollRight: true,
  })
  assert.deepEqual(computeQuotaScrollState({ scrollLeft: 120, scrollWidth: 420, clientWidth: 180 }), {
    scrollable: true, canScrollLeft: true, canScrollRight: true,
  })
  assert.deepEqual(computeQuotaScrollState({ scrollLeft: 239.5, scrollWidth: 420, clientWidth: 180 }), {
    scrollable: true, canScrollLeft: true, canScrollRight: false,
  }, 'at scroll end within epsilon, right fade turns off so the last chip stays sharp')
  assert.deepEqual(computeQuotaScrollState({ scrollLeft: -10, scrollWidth: NaN, clientWidth: Infinity }), {
    scrollable: false, canScrollLeft: false, canScrollRight: false,
  })
  assert.deepEqual(computeQuotaScrollState(), {
    scrollable: false, canScrollLeft: false, canScrollRight: false,
  })
})

test('k172 静态守卫：额度条单行不换行、横向滚动容器、胶囊不压扁、长名省略、动态渐隐、无 display:contents 回归与产物同步', () => {
  const css = readFileSync(join(REPO, 'frontend/src/styles/app.css'), 'utf8')
  const dist = readFileSync(join(REPO, 'web/dist/app.css'), 'utf8')
  const jsx = readFileSync(join(REPO, 'frontend/src/components/QuotaStrip.jsx'), 'utf8')

  const stripBase = ruleBody(css, '.ic-quota-strip')
  for (const decl of [/display:\s*flex;/, /flex-wrap:\s*nowrap;/, /min-width:\s*0;/, /max-width:\s*100%;/]) {
    assert.match(stripBase, decl, `.ic-quota-strip needs ${decl}`)
  }

  const chipsBase = ruleBody(css, '.ic-quota-chips')
  for (const decl of [
    /display:\s*flex;/,
    /flex-wrap:\s*nowrap;/,
    /min-width:\s*0;/,
    /max-width:\s*100%;/,
    /overflow-x:\s*auto;/,
    /overflow-y:\s*hidden;/,
    /-webkit-overflow-scrolling:\s*touch;/,
    /scrollbar-width:\s*none;/,
  ]) {
    assert.match(chipsBase, decl, `.ic-quota-chips needs ${decl}`)
  }

  const chipBase = ruleBody(css, '.ic-quota-chip')
  assert.match(chipBase, /flex:\s*0 0 auto;/, '.ic-quota-chip must use flex: 0 0 auto')
  assert.match(chipBase, /white-space:\s*nowrap;/, '.ic-quota-chip must stay single-line')

  const nameBase = ruleBody(css, '.ic-quota-name')
  for (const decl of [/min-width:\s*0;/, /max-width:\s*[^;]+;/, /overflow:\s*hidden;/, /text-overflow:\s*ellipsis;/, /white-space:\s*nowrap;/]) {
    assert.match(nameBase, decl, `.ic-quota-name needs ${decl}`)
  }
  assert.match(ruleBody(css, '.ic-quota-val'), /flex-shrink:\s*0;/, '.ic-quota-val never shrinks')

  // Dynamic edge fades exist and stay 100% token/alpha driven (zero raw colors in app.css).
  assert.match(ruleBody(css, '.ic-quota-chips.has-fade-right'), /mask-image:\s*linear-gradient/)
  assert.match(ruleBody(css, '.ic-quota-chips.has-fade-left'), /mask-image:\s*linear-gradient/)
  assert.match(ruleBody(css, '.ic-quota-chips.has-fade-left.has-fade-right'), /mask-image:\s*linear-gradient/)
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'zero raw hex in app.css')
  assert.doesNotMatch(css, /\b(?:rgba?|hsla?)\s*\(/, 'zero raw rgb/hsl in app.css')

  // Mobile media query keeps single-row horizontal scroll and never dissolves .ic-quota-chips.
  const mobile860 = mediaBlocks(css, '@media (max-width: 860px)')
  assert.match(ruleBody(mobile860, '.ic-quota-strip'), /flex-wrap:\s*nowrap;/)
  const mobileChips = ruleBody(mobile860, '.ic-quota-chips')
  for (const decl of [/display:\s*flex;/, /flex-wrap:\s*nowrap;/, /overflow-x:\s*auto;/, /overflow-y:\s*hidden;/, /-webkit-overflow-scrolling:\s*touch;/]) {
    assert.match(mobileChips, decl, `mobile .ic-quota-chips needs ${decl}`)
  }
  assert.match(ruleBody(mobile860, '.ic-quota-name'), /max-width:\s*[^;]+;/)
  assert.doesNotMatch(css, /\.ic-quota-chips\s*\{[^}]*display:\s*contents/, 'must not regress to display: contents wrapping')

  // JSX keeps testids, ARIA, keyboard focusability when scrollable, and full title/aria-label tooltip.
  for (const needle of [
    'data-testid="workbench-quota-strip"',
    'data-testid="quota-strip-open"',
    'data-testid="quota-strip-chips"',
    'data-testid="quota-strip-empty"',
    'data-testid={`quota-strip-chip-${item.id}`}',
    'data-testid="quota-strip-more-count"',
    'data-testid="quota-strip-refresh"',
    'data-testid="quota-strip-detail"',
    'role="region"',
    'role="group"',
    'aria-labelledby={leadId}',
    'tabIndex={scrollState.scrollable ? 0 : undefined}',
    'aria-label={item.tooltip}',
    'title={item.tooltip}',
  ]) {
    assert.ok(jsx.includes(needle), `QuotaStrip.jsx missing ${needle}`)
  }

  // Compiled dist carries the new single-row horizontal scroll & fade rules.
  assert.match(dist, /\.ic-quota-chips\.has-fade-right\{/)
  assert.match(dist, /\.ic-quota-name\{[^}]*text-overflow:ellipsis/)
  assert.doesNotMatch(dist, /\.ic-quota-chips\{display:contents\}/)
})

const CHROMIUM = findChromium()
const EVIDENCE = process.env.IC_K172_EVIDENCE === '1' ? evidenceOut('k172-mobile-quota-strip') : false

function seedBase(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'proj-demo', name: 'Demo Workbench', autoDispatch: false })
    const topic = db.createTopic({ title: 'Mobile Quota Strip Verification', projectId: 'proj-demo' })
    db.createTodo({ projectId: 'proj-demo', topicId: topic.id, title: '示例任务：验证手机看板顶部额度条单行滑动', phase: 'queued', kind: 'code', agentId: 'agent-builder' })
    db.createTodo({ projectId: 'proj-demo', topicId: topic.id, title: '示例任务：桌面端布局对照', phase: 'review', kind: 'code', agentId: 'agent-builder' })
  } finally {
    db.close()
  }
}

function setProviders(dataDir, providers) {
  const db = openCoreDb({ dataDir })
  try {
    db.db.exec('DELETE FROM quota_providers')
    for (const p of providers) db.saveQuotaProvider(p)
  } finally {
    db.close()
  }
}

function multiProviders(now) {
  return [
    { id: 'kimi', provider: 'kimi', label: 'Kimi 订阅', enabled: true, lastCheckedAt: now, status: { status: 'ok', plan: '订阅', windows: [{ name: '5h', remainingPct: 96 }, { name: '周', remainingPct: 12 }], checkedAt: now } },
    { id: 'deepseek', provider: 'deepseek', label: 'DeepSeek 余额', enabled: true, lastCheckedAt: now, status: { status: 'ok', plan: '可用', balance: '¥20.83', balanceDetail: '¥20.83', windows: [], checkedAt: now } },
    { id: 'acme-gw', provider: 'acme-gateway', label: LONG_LABEL, enabled: true, lastCheckedAt: now, status: { status: 'ok', plan: 'Enterprise', windows: [{ name: '5h', remainingPct: 12 }], checkedAt: now } },
    { id: 'grok', provider: 'grok', label: 'Grok 订阅', enabled: true, lastCheckedAt: now, status: { status: 'ok', plan: '订阅', windows: [{ id: 'grok-7d', name: '7 天窗口', windowMinutes: 10080, remainingPct: 82 }], checkedAt: now } },
    { id: 'gemini', provider: 'gemini', label: 'Gemini CLI', enabled: true, lastCheckedAt: now, status: { status: 'error', error: 'token expired', checkedAt: now } },
  ]
}

const MEASURE_EXPR = `(() => {
  const r = el => { const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) } }
  const hitSelf = el => {
    if (!el) return false
    const b = el.getBoundingClientRect()
    const cx = (b.left + b.right) / 2
    const cy = (b.top + b.bottom) / 2
    if (cx < 0 || cx >= innerWidth || cy < 0 || cy >= innerHeight) return false
    const t = document.elementFromPoint(cx, cy)
    return Boolean(t && (t === el || el.contains(t)))
  }
  const strip = document.querySelector('[data-testid="workbench-quota-strip"]')
  const lead = document.querySelector('[data-testid="quota-strip-open"]')
  const track = document.querySelector('[data-testid="quota-strip-chips"]')
  const acts = strip?.querySelector('.ic-quota-acts')
  const refresh = document.querySelector('[data-testid="quota-strip-refresh"]')
  const detail = document.querySelector('[data-testid="quota-strip-detail"]')
  const chips = [...(track?.querySelectorAll('.ic-quota-chip') || [])].map(c => {
    const nameEl = c.querySelector('.ic-quota-name')
    const valEl = c.querySelector('.ic-quota-val')
    const barEl = c.querySelector('.ic-quota-mini-bar')
    const cr = r(c)
    const tr = track ? r(track) : null
    return {
      testid: c.getAttribute('data-testid') || '',
      text: c.textContent.replace(/\\s+/g, ' ').trim(),
      title: c.getAttribute('title') || '',
      ariaLabel: c.getAttribute('aria-label') || '',
      rect: cr,
      inTrack: tr ? (cr.l >= tr.l - 0.5 && cr.r <= tr.r + 0.5) : false,
      clickable: hitSelf(c),
      name: nameEl ? { ...r(nameEl), sw: nameEl.scrollWidth, cw: nameEl.clientWidth, textOverflow: getComputedStyle(nameEl).textOverflow } : null,
      val: valEl ? { ...r(valEl), sw: valEl.scrollWidth, cw: valEl.clientWidth } : null,
      bar: barEl ? r(barEl) : null,
      fill: barEl ? barEl.firstElementChild.style.width : '',
      tone: [...c.classList].find(n => n.startsWith('is-')) || '',
    }
  })
  const stripCs = strip ? getComputedStyle(strip) : null
  const trackCs = track ? getComputedStyle(track) : null
  const tops = chips.map(c => c.rect.t)
  const distinctRows = [...new Set(tops.map(t => Math.round(t / 4) * 4))]
  return {
    vw: innerWidth,
    vh: innerHeight,
    locale: document.documentElement.lang,
    theme: document.documentElement.dataset.theme,
    docScrollWidth: document.documentElement.scrollWidth,
    docClientWidth: document.documentElement.clientWidth,
    strip: strip ? { ...r(strip), flexWrap: stripCs.flexWrap } : null,
    lead: lead ? { ...r(lead), clickable: hitSelf(lead) } : null,
    track: track ? {
      ...r(track),
      display: trackCs.display,
      flexWrap: trackCs.flexWrap,
      overflowX: trackCs.overflowX,
      overflowY: trackCs.overflowY,
      scrollWidth: track.scrollWidth,
      clientWidth: track.clientWidth,
      scrollLeft: +track.scrollLeft.toFixed(1),
      maxScroll: Math.max(0, track.scrollWidth - track.clientWidth),
      scrollableAttr: track.getAttribute('data-scrollable'),
      tabIndexAttr: track.getAttribute('tabindex'),
      hasFadeLeft: track.classList.contains('has-fade-left'),
      hasFadeRight: track.classList.contains('has-fade-right'),
    } : null,
    acts: acts ? r(acts) : null,
    refresh: refresh ? { ...r(refresh), clickable: hitSelf(refresh) } : null,
    detail: detail ? { ...r(detail), clickable: hitSelf(detail) } : null,
    chipCount: chips.length,
    rowCount: distinctRows.length,
    topSpread: tops.length ? +(Math.max(...tops) - Math.min(...tops)).toFixed(1) : 0,
    chips,
  }
})()`

const TRACK = '[data-testid="quota-strip-chips"]'

/**
 * Put the chip track at `target` and return once it rests there. A swipe goes on scrolling by momentum after touchend
 * (up to about a second), and a position set meanwhile is only a new origin for the remaining momentum: set once, the
 * track ends up elsewhere for good (#394). So wait until the track rests, set the position, and wait until it rests
 * again; if late momentum moved it, start over. At rest = unchanged for 4 frames and 150ms, whichever is later: real
 * momentum never paused for more than 1 frame, also with frames as slow as 150ms.
 * `scrollend` cannot tell: setting the position fires one while the momentum goes on.
 */
async function scrollTrackTo(evaluate, target, timeoutMs = 25_000) {
  let state = null
  try {
    await waitFor(async () => {
      state = await evaluate(`new Promise(resolve => {
        const startedAt = performance.now()
        // A round is shorter than the CDP timeout; the next one carries on from where this one stopped.
        let { scrollLeft: left, resets, movedAfterReset } = ${JSON.stringify(state ?? { scrollLeft: null, resets: 0, movedAfterReset: 0 })}
        let restFrames = 0, restSince = startedAt
        const next = () => { if (document.hidden) setTimeout(step, 16); else requestAnimationFrame(step) }
        const step = () => {
          const el = document.querySelector(${JSON.stringify(TRACK)})
          const now = performance.now()
          const maxScrollLeft = el ? Math.max(0, el.scrollWidth - el.clientWidth) : null
          const clamped = Math.min(Math.max(0, ${target}), maxScrollLeft)
          const finish = ok => resolve({
            ok, target: ${target}, scrollLeft: el ? el.scrollLeft : null, maxScrollLeft, moving: restFrames === 0, restFrames,
            restMs: Math.round(now - restSince), resets, movedAfterReset, hidden: document.hidden,
            reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
          })
          // Checked before any write, so a round abandoned by the caller never moves the track later on.
          if (!el || now - startedAt > ${Math.min(3000, timeoutMs)}) return finish(false)
          if (el.scrollLeft === left) restFrames++
          else {
            if (resets) movedAfterReset++
            left = el.scrollLeft; restFrames = 0; restSince = now
          }
          if (restFrames >= 4 && now - restSince >= 150) {
            if (Math.abs(left - clamped) <= 1.5) return finish(true)
            el.scrollTo({ left: clamped, behavior: 'instant' })
            el.dispatchEvent(new Event('scroll'))
            resets++; left = el.scrollLeft; restFrames = 0; restSince = now
          }
          next()
        }
        next()
      })`)
      return state.ok
    }, timeoutMs, `scrollTrackTo ${target}`)
  } catch (err) {
    err.message += ` | scrollTrackTo=${JSON.stringify(state)}`
    throw err
  }
  return state
}

renderTest('k172 #394 回归：轨道仍在滚动或复位后又被惯性推走时，scrollTrackTo 等停稳再复位；一直停不下来则超时并带现场',
  { skip: !CHROMIUM ? 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)' : false, timeout: 60000 },
  async signal => {
    const root = makeTempRoot('ic-k172-')
    let browser = null
    let page = null
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      browser = await launchChromium({ binary: CHROMIUM, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)
      const { evaluate } = page
      await evaluate(`(() => {
        document.body.innerHTML = '<div data-testid="quota-strip-chips" style="display:flex;width:200px;overflow-x:auto"><div style="flex:0 0 700px;height:20px"></div></div>'
        const el = document.querySelector(${JSON.stringify(TRACK)})
        // Stand-in for momentum: scrolls by dx in each frame where when(scrollLeft) holds, \`moves\` times in all.
        window.drift = ({ dx, moves, when = () => true }) => {
          window.drifted = 0
          const f = () => { if (when(el.scrollLeft)) { el.scrollBy(dx, 0); window.drifted++ } if (window.drifted < moves) requestAnimationFrame(f) }
          requestAnimationFrame(f)
        }
        return true
      })()`)
      const setLeft = left => evaluate(`document.querySelector(${JSON.stringify(TRACK)}).scrollLeft = ${left}; true`)
      // Runs `expr` in the same task as the helper's first look at the track, so the drift is always under way by then.
      const startingWith = expr => {
        let first = true
        return e => { const run = first ? `(${expr}, ${e})` : e; first = false; return evaluate(run) }
      }
      const after = async () => {
        await settleFrames(evaluate, 10)
        return evaluate(`({ left: document.querySelector(${JSON.stringify(TRACK)}).scrollLeft, drifted: window.drifted })`)
      }

      // Still scrolling when called: waits for the end, then one reset is enough.
      await setLeft(100)
      const busy = await scrollTrackTo(startingWith('drift({ dx: 6, moves: 40 })'), 0)
      assert.deepEqual(await after(), { left: 0, drifted: 40 })
      assert.deepEqual({ resets: busy.resets, movedAfterReset: busy.movedAfterReset }, { resets: 1, movedAfterReset: 0 }, 'must not touch a moving track')

      // At rest when called, momentum frames arrive only after the reset: notices and resets again.
      for (const [from, target, dx] of [[200, 0, 30], [0, 250, -30], [0, 500, -30]]) {
        await setLeft(from)
        const late = await scrollTrackTo(startingWith(`drift({ dx: ${dx}, moves: 4, when: left => window.drifted > 0 || left === ${target} })`), target)
        assert.deepEqual(await after(), { left: target, drifted: 4 }, `late momentum, target ${target}`)
        assert.ok(late.resets >= 2 && late.movedAfterReset >= 1, `late momentum, target ${target}: ${JSON.stringify(late)}`)
      }

      // Never at rest: fails, and says where the track was.
      await setLeft(0)
      await assert.rejects(scrollTrackTo(startingWith('drift({ dx: 1, moves: Infinity })'), 0, 1000), err => {
        assert.match(err.message, /^timed out after 1000ms waiting for scrollTrackTo 0; last result=false \| scrollTrackTo=\{/)
        const state = JSON.parse(err.message.slice(err.message.indexOf('scrollTrackTo={') + 'scrollTrackTo='.length))
        assert.equal(state.ok, false)
        assert.equal(state.target, 0)
        assert.equal(state.maxScrollLeft, 500)
        assert.ok(state.scrollLeft > 0, `scrollLeft=${state.scrollLeft}`)
        assert.equal(state.resets, 0)
        return true
      })
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      removeTempRoot(root)
    }
  })

renderTest('k172 真渲染：手机竖屏 390/360 多凭据单行横向滑动、长名省略、动态渐隐、触控/键盘滑动、交互保持、边界与桌面 1440 无回归',
  { skip: !CHROMIUM && !EVIDENCE ? 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)' : false, timeout: 120000 },
  async signal => {
    const root = makeTempRoot('ic-k172-')
    const [port, mcpPort] = await freePorts(2)
    const dataDir = join(root, 'data')
    const now = Date.now()
    seedBase(dataDir)
    setProviders(dataDir, multiProviders(now))

    const { proc: kernel, base } = startKernel({ repo: REPO, root, port, mcpPort })
    let browser = null
    let page = null
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel])
    try {
      await waitFor(async () => (await fetchBounded(`${base}/api/system/info`, {}, 3000)).ok, 'kernel')
      browser = await launchChromium({ binary: CHROMIUM, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)
      const { send, evaluate } = page
      await send('Page.enable')
      if (EVIDENCE) mkdirSync(EVIDENCE, { recursive: true })

      const report = { phase: 'after', cases: {}, boundaries: {}, interactions: {} }

      const setViewport = (w, h, mobile) => send('Emulation.setDeviceMetricsOverride', {
        width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile,
      })

      const openBoard = async ({ w, h, mobile, locale, theme, expectedChips, tag }) => {
        await setViewport(w, h, mobile)
        await send('Page.navigate', { url: `${base}/?welcome=0&theme=${theme}&t=${tag}-pre` })
        await waitFor(() => evaluate(`document.querySelector('[data-ic-ready="true"]') !== null`), `ready ${tag}`)
        const needReload = await evaluate(`(() => {
          const curL = localStorage.getItem('infinite-code:locale') || 'zh'
          const curT = document.documentElement.dataset.theme
          localStorage.setItem('infinite-code:locale', ${JSON.stringify(locale)})
          localStorage.setItem('infinite-code:theme', ${JSON.stringify(theme)})
          return !document.documentElement.lang.startsWith(${JSON.stringify(locale)}) || curT !== ${JSON.stringify(theme)} || curL !== ${JSON.stringify(locale)}
        })()`)
        if (needReload) {
          await send('Page.navigate', { url: `${base}/?welcome=0&theme=${theme}&t=${tag}` })
        }
        await waitFor(() => evaluate(`document.documentElement.lang.startsWith(${JSON.stringify(locale)}) && document.documentElement.dataset.theme === ${JSON.stringify(theme)} && document.querySelector('[data-ic-ready="true"]') !== null`), `locale/theme ${tag}`)
        if (mobile) {
          await waitFor(() => evaluate(`!!document.querySelector('[data-testid="mobile-tab-board"]')`), `mobile-tab-board ${tag}`)
          await evaluate(`document.querySelector('[data-testid="mobile-tab-board"]').click(); true`)
          await waitFor(() => evaluate(`document.querySelector('.ic-workbench')?.getAttribute('data-phone-panel') === 'board'`), `board panel ${tag}`)
        }
        await waitFor(() => evaluate(`document.querySelectorAll('[data-testid="workbench-quota-strip"] .ic-quota-chip').length === ${expectedChips}`), `chips ${tag}`)
        await evaluate(`document.fonts ? document.fonts.ready.then(() => true) : true`)
        await waitCssSettled(evaluate, '[data-testid="workbench-quota-strip"]', { label: `quota strip settled ${tag}` })
        // Wait for a newly attached ResizeObserver (ordered after QuotaStrip's own ResizeObserver) plus two frames
        // so React commits scrollState updates after switching from hidden chat panel to visible board panel.
        await evaluate(`new Promise(resolve => {
          const el = document.querySelector('[data-testid="quota-strip-chips"]')
          if (!el || typeof ResizeObserver !== 'function') { requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))); return }
          const ro = new ResizeObserver(() => { ro.disconnect(); requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))) })
          ro.observe(el)
        })`)
      }

      const capture = async name => {
        if (!EVIDENCE) return
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(EVIDENCE, `${name}.png`), Buffer.from(data, 'base64'))
      }

      // 1) Multi-provider matrix: phone portrait 390/360 + desktop 1440 × zh-light / en-dark
      const matrix = [
        { name: 'board-390-zh-light', w: 390, h: 844, mobile: true, locale: 'zh', theme: 'light' },
        { name: 'board-390-en-dark', w: 390, h: 844, mobile: true, locale: 'en', theme: 'dark' },
        { name: 'board-360-zh-light', w: 360, h: 800, mobile: true, locale: 'zh', theme: 'light' },
        { name: 'board-360-en-dark', w: 360, h: 800, mobile: true, locale: 'en', theme: 'dark' },
        { name: 'board-1440-zh-light', w: 1440, h: 900, mobile: false, locale: 'zh', theme: 'light' },
        { name: 'board-1440-en-dark', w: 1440, h: 900, mobile: false, locale: 'en', theme: 'dark' },
      ]

      for (const c of matrix) {
        await openBoard({ ...c, expectedChips: 5, tag: c.name })
        const startM = await evaluate(MEASURE_EXPR)
        await capture(c.name)

        // Common single-row & zero-overflow invariants across phone and desktop
        assert.equal(startM.docScrollWidth, startM.docClientWidth, `${c.name}: page must have zero horizontal overflow`)
        assert.equal(startM.strip.flexWrap, 'nowrap', `${c.name}: strip must not wrap`)
        assert.equal(startM.rowCount, 1, `${c.name}: all chips must stay on 1 row`)
        assert.ok(startM.topSpread <= 1, `${c.name}: chips top spread must be <= 1px (got ${startM.topSpread})`)
        assert.equal(startM.track.display, 'flex', `${c.name}: .ic-quota-chips must be flex`)
        assert.equal(startM.track.overflowX, 'auto', `${c.name}: .ic-quota-chips overflow-x must be auto`)
        assert.equal(startM.track.overflowY, 'hidden', `${c.name}: .ic-quota-chips overflow-y must be hidden`)
        assert.ok(startM.strip.r <= c.w + 0.5, `${c.name}: strip must not exceed viewport width`)
        assert.equal(startM.lead.clickable, true, `${c.name}: lead button must be clickable`)
        assert.equal(startM.refresh.clickable, true, `${c.name}: refresh button must be clickable`)
        assert.equal(startM.detail.clickable, true, `${c.name}: detail button must be clickable`)

        // #369: each chip names the shortest window it shows; its tone and bar follow that window, not a tighter week.
        const week = c.locale === 'zh' ? '周' : 'wk'
        const read = id => { const x = startM.chips.find(y => y.testid === `quota-strip-chip-${id}`); return [x.text, x.tone, x.fill] }
        assert.deepEqual(read('kimi'), ['Kimi5h 96%', 'is-ok', '96%'], `${c.name}: 5h wins over a tighter week`)
        assert.deepEqual(read('grok'), [`Grok${week} 82%`, 'is-ok', '82%'], `${c.name}: the week shows when there is no 5h`)
        assert.deepEqual(read('deepseek'), ['DeepSeek¥20.83', 'is-ok', ''], `${c.name}: balance chips carry no window`)
        const kimiTitle = startM.chips.find(x => x.testid === 'quota-strip-chip-kimi').title
        assert.match(kimiTitle, c.locale === 'zh' ? /5h 剩余 96%（当前显示） · 周 剩余 12%$/ : /5h · 96% left \(shown\) · 周 · 12% left$/,
          `${c.name}: the tooltip keeps every window and marks the shown one`)

        // Long provider name truncates cleanly without squishing chip or metric
        const longChip = startM.chips.find(x => x.testid === 'quota-strip-chip-acme-gw')
        assert.ok(longChip, `${c.name}: long-name chip missing`)
        assert.ok(longChip.name.sw > longChip.name.cw, `${c.name}: long provider name must ellipsize`)
        assert.equal(longChip.name.textOverflow, 'ellipsis', `${c.name}: text-overflow must be ellipsis`)
        assert.ok(longChip.rect.h <= 28, `${c.name}: long-name chip must stay single-line (h=${longChip.rect.h})`)
        assert.ok(longChip.val.w > 0 && longChip.val.r <= longChip.rect.r + 0.5 && longChip.val.sw <= longChip.val.cw + 0.5,
          `${c.name}: long-name chip metric must remain unclipped`)
        assert.ok(longChip.title.includes(LONG_LABEL), `${c.name}: chip title must keep full provider name`)
        assert.ok(longChip.ariaLabel.includes(LONG_LABEL), `${c.name}: chip aria-label must keep full provider name`)

        if (c.mobile) {
          assert.ok(startM.strip.h <= 44, `${c.name}: phone strip must stay single-row height (got ${startM.strip.h}px)`)
          assert.ok(startM.lead.h >= 40 && startM.refresh.h >= 40 && startM.detail.h >= 40,
            `${c.name}: phone chrome must keep >= 40px touch targets`)
          assert.ok(startM.track.scrollWidth > startM.track.clientWidth,
            `${c.name}: multi-provider track must scroll horizontally (${startM.track.scrollWidth} <= ${startM.track.clientWidth})`)
          assert.equal(startM.track.scrollableAttr, 'true', `${c.name}: data-scrollable should be true`)
          assert.equal(startM.track.tabIndexAttr, '0', `${c.name}: scrollable track should be keyboard focusable`)
          assert.equal(startM.track.hasFadeLeft, false, `${c.name}: at scrollLeft=0 left fade must be off`)
          assert.equal(startM.track.hasFadeRight, true, `${c.name}: at scrollLeft=0 right fade must be on`)

          // Scroll to middle: both fades on
          const midTarget = Math.max(8, Math.round(startM.track.maxScroll / 2))
          await scrollTrackTo(evaluate, midTarget)
          const midM = await evaluate(MEASURE_EXPR)
          assert.ok(midM.track.scrollLeft > 0, `${c.name}: mid scrollLeft must advance`)
          assert.equal(midM.track.hasFadeLeft, true, `${c.name}: mid scroll must show left fade`)
          assert.equal(midM.track.hasFadeRight, true, `${c.name}: mid scroll must show right fade`)

          // Scroll to end: right fade disappears so last chip (+1) is crisp, fully inside track, and clickable
          await scrollTrackTo(evaluate, startM.track.maxScroll)
          const endM = await evaluate(MEASURE_EXPR)
          assert.ok(Math.abs(endM.track.scrollLeft - endM.track.maxScroll) <= 1.5,
            `${c.name}: must reach scroll end (${endM.track.scrollLeft} vs ${endM.track.maxScroll})`)
          assert.equal(endM.track.hasFadeLeft, true, `${c.name}: end scroll must show left fade`)
          assert.equal(endM.track.hasFadeRight, false, `${c.name}: end scroll must turn off right fade`)
          const lastChip = endM.chips.at(-1)
          assert.equal(lastChip.testid, 'quota-strip-more-count')
          assert.equal(lastChip.inTrack, true, `${c.name}: last chip must be fully inside track at scroll end`)
          assert.equal(lastChip.clickable, true, `${c.name}: last chip must be clickable at scroll end`)
          // Fixed chrome coordinates stay pinned identically at scroll end
          assert.equal(endM.lead.l, startM.lead.l, `${c.name}: lead must remain pinned during scroll`)
          assert.equal(endM.detail.r, startM.detail.r, `${c.name}: detail must remain pinned during scroll`)
          assert.equal(endM.refresh.l, startM.refresh.l, `${c.name}: refresh must remain pinned during scroll`)
          assert.equal(endM.lead.clickable, true)
          assert.equal(endM.refresh.clickable, true)
          assert.equal(endM.detail.clickable, true)

          if (c.name !== 'board-360-en-dark') await capture(`${c.name}-scrolled-end`)
          report.cases[c.name] = { start: startM, mid: { scrollLeft: midM.track.scrollLeft, hasFadeLeft: midM.track.hasFadeLeft, hasFadeRight: midM.track.hasFadeRight }, end: endM }
        } else {
          // Desktop 1440: single compact row, all chips fit cleanly without overflow or fades
          assert.ok(startM.strip.h <= 40, `${c.name}: desktop strip height must stay compact (got ${startM.strip.h}px)`)
          assert.ok(startM.track.scrollWidth <= startM.track.clientWidth + 1, `${c.name}: desktop 1440 should fit all 5 chips without scrolling`)
          assert.equal(startM.track.scrollableAttr, 'false', `${c.name}: desktop non-overflowing track must not mark scrollable`)
          assert.equal(startM.track.hasFadeLeft, false)
          assert.equal(startM.track.hasFadeRight, false)
          for (const ch of startM.chips) {
            assert.equal(ch.inTrack, true, `${c.name}: desktop chip ${ch.testid} must be fully inside track`)
            assert.equal(ch.clickable, true, `${c.name}: desktop chip ${ch.testid} must be clickable`)
          }
          report.cases[c.name] = { start: startM }
        }
      }

      // 2) Touch drag swipe, keyboard ArrowRight scroll, and preserved click behaviors at 390×844 zh-light
      await openBoard({ w: 390, h: 844, mobile: true, locale: 'zh', theme: 'light', expectedChips: 5, tag: 'interact-390' })

      // Real touch swipe right-to-left across .ic-quota-chips
      const trackBox = await evaluate(`(() => { const b = document.querySelector('[data-testid="quota-strip-chips"]').getBoundingClientRect(); return { x1: Math.round(b.right - 20), x2: Math.round(b.left + 20), y: Math.round((b.top + b.bottom) / 2) } })()`)
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: trackBox.x1, y: trackBox.y }] })
      for (let step = 1; step <= 6; step++) {
        const x = Math.round(trackBox.x1 + ((trackBox.x2 - trackBox.x1) * step) / 6)
        await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: trackBox.y }] })
        await sleep(16)
      }
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await waitFor(() => evaluate(`document.querySelector('[data-testid="quota-strip-chips"]').scrollLeft > 0`), 'touch swipe scrolled')
      await settleFrames(evaluate, 2)
      const afterTouchScrollLeft = await evaluate(`document.querySelector('[data-testid="quota-strip-chips"]').scrollLeft`)
      assert.ok(afterTouchScrollLeft > 0, `touch swipe must scroll .ic-quota-chips horizontally (got scrollLeft=${afterTouchScrollLeft})`)

      // Keyboard scroll: reset scrollLeft=0, focus track, send ArrowRight. The swipe may still have momentum here.
      await scrollTrackTo(evaluate, 0)
      await send('Page.bringToFront')
      await evaluate(`document.querySelector('[data-testid="quota-strip-chips"]').focus(); true`)
      await waitFor(() => evaluate(`document.activeElement === document.querySelector('[data-testid="quota-strip-chips"]')`), 'focus track')
      const beforeKeyScrollLeft = await evaluate(`document.querySelector('[data-testid="quota-strip-chips"]').scrollLeft`)
      assert.ok(beforeKeyScrollLeft <= 1.5, `track must rest at 0 before the keys, or leftover momentum passes for a key scroll (got scrollLeft=${beforeKeyScrollLeft})`)
      for (let i = 0; i < 2; i++) {
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
      }
      await waitFor(() => evaluate(`document.querySelector('[data-testid="quota-strip-chips"]').scrollLeft > 0`), 'keyboard ArrowRight scrolled')
      await settleFrames(evaluate, 2)
      const afterKeyScrollLeft = await evaluate(`document.querySelector('[data-testid="quota-strip-chips"]').scrollLeft`)
      assert.ok(afterKeyScrollLeft > 0, `keyboard ArrowRight on focused track must scroll horizontally (got scrollLeft=${afterKeyScrollLeft})`)

      // Refresh button triggers refresh-all-quotas RPC and stays on workbench
      const rpcBefore = await evaluate(`(window.__icRpcLog || []).filter(r => r.name === 'refresh-all-quotas').length`)
      await evaluate(`document.querySelector('[data-testid="quota-strip-refresh"]').click(); true`)
      await waitFor(() => evaluate(`(window.__icRpcLog || []).filter(r => r.name === 'refresh-all-quotas').length > ${rpcBefore}`), 'refresh-all-quotas rpc')
      assert.equal(await evaluate(`!!document.querySelector('[data-testid="workbench-quota-strip"]') && !document.querySelector('[data-testid="quota-view"]')`), true,
        'refresh must keep user on workbench')

      // Click scrolled-in chip (+1), lead ("额度"), and detail ("详情") — all open quota-view
      const clickOpensQuota = async (selector, scrollEnd = false) => {
        if (scrollEnd) {
          const maxS = await evaluate(`(() => { const el = document.querySelector('[data-testid="quota-strip-chips"]'); return Math.max(0, el.scrollWidth - el.clientWidth) })()`)
          await scrollTrackTo(evaluate, maxS)
        }
        await evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`)
        await waitFor(() => evaluate(`!!document.querySelector('[data-testid="quota-view"]')`), `${selector} opens quota-view`)
      }
      await clickOpensQuota('[data-testid="quota-strip-more-count"]', true)
      await openBoard({ w: 390, h: 844, mobile: true, locale: 'zh', theme: 'light', expectedChips: 5, tag: 'interact-lead' })
      await clickOpensQuota('[data-testid="quota-strip-open"]', false)
      await openBoard({ w: 390, h: 844, mobile: true, locale: 'zh', theme: 'light', expectedChips: 5, tag: 'interact-detail' })
      await clickOpensQuota('[data-testid="quota-strip-detail"]', false)

      report.interactions = {
        touchSwipeScrollLeft: +afterTouchScrollLeft.toFixed(1),
        keyboardArrowScrollLeft: +afterKeyScrollLeft.toFixed(1),
        refreshRpcFired: true,
        chipOpensQuota: true,
        leadOpensQuota: true,
        detailOpensQuota: true,
      }

      // 3) Boundary cases at 390×844 & 360×800: 1 normal provider, 0 enabled providers, 1 ultra-long provider
      // 3a. 1 normal provider
      setProviders(dataDir, [multiProviders(now)[0]])
      for (const [w, h, tag] of [[390, 844, 'one-390'], [360, 800, 'one-360']]) {
        await openBoard({ w, h, mobile: true, locale: 'zh', theme: 'light', expectedChips: 1, tag })
        const m = await evaluate(MEASURE_EXPR)
        assert.equal(m.docScrollWidth, m.docClientWidth, `${tag}: zero page overflow`)
        assert.equal(m.rowCount, 1)
        assert.ok(m.track.scrollWidth <= m.track.clientWidth + 1, `${tag}: 1 normal chip must not produce extra scroll`)
        assert.equal(m.track.scrollableAttr, 'false', `${tag}: 1 normal chip must not be scrollable`)
        assert.equal(m.track.tabIndexAttr, null, `${tag}: non-scrollable track must not add an extra tab stop`)
        assert.equal(m.track.hasFadeLeft, false)
        assert.equal(m.track.hasFadeRight, false)
        if (w === 390) await capture('boundary-390-1-provider')
        report.boundaries[tag] = m
      }

      // 3b. 0 enabled providers (empty state chip)
      setProviders(dataDir, [])
      for (const [w, h, locale, tag] of [[390, 844, 'zh', 'zero-390-zh'], [360, 800, 'en', 'zero-360-en']]) {
        await openBoard({ w, h, mobile: true, locale, theme: 'light', expectedChips: 1, tag })
        const m = await evaluate(MEASURE_EXPR)
        assert.equal(m.docScrollWidth, m.docClientWidth, `${tag}: zero page overflow`)
        assert.equal(m.chips[0].testid, 'quota-strip-empty')
        assert.ok(m.track.scrollWidth <= m.track.clientWidth + 1, `${tag}: empty strip must not produce extra scroll`)
        assert.equal(m.track.scrollableAttr, 'false')
        assert.equal(m.track.hasFadeLeft, false)
        assert.equal(m.track.hasFadeRight, false)
        if (tag === 'zero-390-zh') await capture('boundary-390-0-provider')
        report.boundaries[tag] = m
      }

      // 3c. 1 ultra-long-name provider at 360×800 en-dark
      setProviders(dataDir, [multiProviders(now)[2]])
      await openBoard({ w: 360, h: 800, mobile: true, locale: 'en', theme: 'dark', expectedChips: 1, tag: 'one-long-360-en' })
      const longOnly = await evaluate(MEASURE_EXPR)
      assert.equal(longOnly.docScrollWidth, longOnly.docClientWidth, 'one-long-360-en: zero page overflow')
      assert.equal(longOnly.rowCount, 1)
      assert.ok(longOnly.strip.h <= 44)
      assert.ok(longOnly.chips[0].name.sw > longOnly.chips[0].name.cw, 'one-long-360-en: long name must ellipsize')
      assert.ok(longOnly.chips[0].rect.h <= 28, 'one-long-360-en: chip must not wrap')
      assert.ok(longOnly.chips[0].val.r <= longOnly.chips[0].rect.r + 0.5, 'one-long-360-en: metric must stay inside chip')
      report.boundaries['one-long-360-en'] = longOnly

      if (EVIDENCE) writeFileSync(join(EVIDENCE, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stop(kernel, 'SIGTERM')
      removeTempRoot(root)
    }
  })
