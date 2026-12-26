// @tier render @area engine shell settings
// k168 Agent Settings Chief Avatar Crown Ornament (星环王冠徽饰):
// - WishRun Orbital Crown inline SVG emblem in BrandIllustrations.jsx (token-only, zero raw colors, unique ids, zero SMIL/JS timers)
// - WCAG contrast verified across all 5 palettes x light/dark (crown body vs halo >= 3.0, inlaid star/orbit vs crown >= 4.5, role badge >= 4.5)
// - AgentsView overview & detail hero render the sovereign avatar ring + crown + platform orchestration badge ONLY for Chief (never collaborators)
// - CSS stays before #81, token-only, single-shot entry transition with prefers-reduced-motion static fallback (zero looping animation)
// - Real Chromium render (--no-engine, ?welcome=0) across 1440/390/360 x zh/en x light/dark + reduced-motion + click-through interaction.
// - #450 phone chief card: no status text and no wide system font may cut the role badge off.
// Set IC_K168_EVIDENCE=1 to write screenshots + report.json to evidence/k168-chief-crown/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { PALETTES } from '../frontend/src/lib/theme.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { effectiveTokens, parseTokens, toRgb } from './helpers/k49-palette-contrast.mjs'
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
import { openWithPreferences, useWideFont } from './helpers/render-matrix.mjs'
import { settleFrames, waitUntil } from './helpers/deterministic.mjs'
import { openPhonePage, shows, withPhonePage } from './helpers/phone-page.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const HEX = /#[0-9a-f]{3,8}\b/gi
const RAW_COLOUR = /\b(?:rgba?|hsla?)\s*\(/gi

const lum = rgb => {
  const [r, g, b] = rgb.map(c => c / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrastRatio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)

function resolveToken(tokens, name, seen = new Set()) {
  assert.ok(!seen.has(name), `var() cycle at --${name}`)
  const v = tokens[name]
  assert.ok(v !== undefined, `--${name} is not defined`)
  const m = v.match(/^var\(\s*--([a-z0-9-]+)\s*\)$/i)
  if (m) return resolveToken(tokens, m[1], new Set([...seen, name]))
  return v
}

function crownSource() {
  const src = read('frontend/src/components/BrandIllustrations.jsx')
  const start = src.indexOf('const CHIEF_CROWN_PATH =')
  assert.ok(start > 0, 'BrandIllustrations.jsx must define CHIEF_CROWN_PATH')
  const fn = src.indexOf('export function ChiefCrownEmblem', start)
  assert.ok(fn > start, 'BrandIllustrations.jsx must export ChiefCrownEmblem')
  return src.slice(start)
}

function k168CssBlock(css) {
  const start = css.indexOf('/* k168 Chief avatar orbital crown ornament')
  assert.ok(start > 0, 'app.css must define k168 Chief crown block')
  const k81 = css.indexOf('#81 Mobile touch targets')
  assert.ok(k81 > start, 'k168 CSS block must sit before #81 Mobile touch targets')
  const nextSection = css.indexOf('.ic-agents-detail-level2 {', start)
  assert.ok(nextSection > start && nextSection < k81, 'k168 CSS block ends cleanly inside the agents section')
  return css.slice(start, nextSection)
}

test('k168 ChiefCrownEmblem: token-only inline SVG, orbital brand anatomy, zero raw colors or timers', () => {
  const src = crownSource()
  assert.deepEqual(src.match(HEX) || [], [], 'ChiefCrownEmblem must not hard-code hex colors')
  assert.deepEqual(src.match(RAW_COLOUR) || [], [], 'ChiefCrownEmblem must not hard-code rgb/hsl colors')
  assert.doesNotMatch(src, /<animate|<set\b|setInterval|setTimeout|requestAnimationFrame/, 'zero SMIL or JS timers')
  const vars = [...new Set([...src.matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)].map(m => m[1]))].sort()
  assert.deepEqual(vars, ['--brand-core', '--brand-planet-spec', '--illust-cream', '--illust-leaf', '--surface-raised'])
  for (const part of ['crown-halo', 'crown-body', 'crown-specular', 'crown-star', 'crown-orbit-band', 'crown-beacons']) {
    assert.ok(src.includes(`data-part="${part}"`), `ChiefCrownEmblem must render data-part="${part}"`)
  }
})

test('k168 ChiefCrownEmblem WCAG contrast across all 5 palettes x light/dark (10 cells)', () => {
  const parsed = parseTokens(read('frontend/src/styles/tokens.css'))
  const failures = []
  for (const { id } of PALETTES) {
    for (const mode of ['light', 'dark']) {
      const t = effectiveTokens(parsed, id, mode)
      const core = toRgb(resolveToken(t, 'brand-core')).rgb
      const halo = toRgb(resolveToken(t, 'surface-raised')).rgb
      const inlay = toRgb(resolveToken(t, 'illust-cream')).rgb
      const badgeFg = toRgb(resolveToken(t, 'status-current')).rgb
      const badgeBg = toRgb(resolveToken(t, 'status-current-bg')).rgb
      const bodyVsHalo = Number(contrastRatio(core, halo).toFixed(2))
      const inlayVsBody = Number(contrastRatio(inlay, core).toFixed(2))
      const badgeRatio = Number(contrastRatio(badgeFg, badgeBg).toFixed(2))
      if (bodyVsHalo < 3.0) failures.push({ id, mode, pair: 'brand-core:surface-raised', ratio: bodyVsHalo })
      if (inlayVsBody < 4.5) failures.push({ id, mode, pair: 'illust-cream:brand-core', ratio: inlayVsBody })
      if (badgeRatio < 4.5) failures.push({ id, mode, pair: 'status-current:status-current-bg', ratio: badgeRatio })
    }
  }
  assert.deepEqual(failures, [], `Chief crown contrast failures: ${JSON.stringify(failures)}`)
})

test('k168 ChiefCrownEmblem SSR: zero raw colors, unique gradient ids across siblings, decorative aria-hidden SVG', async t => {
  const frontendDir = join(ROOT, 'frontend')
  if (!existsSync(join(frontendDir, 'node_modules/esbuild'))) {
    t.skip('frontend/node_modules not installed')
    return
  }
  const esbuild = createRequire(join(frontendDir, 'package.json'))('esbuild')
  const tmp = makeTempRoot('ic-k168-ssr-')
  try {
    const outfile = join(tmp, 'crown.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import { ChiefCrownEmblem } from './src/components/BrandIllustrations.jsx'",
          'export const one = () => renderToStaticMarkup(React.createElement(ChiefCrownEmblem))',
          'export const pair = () => renderToStaticMarkup(React.createElement(React.Fragment, null, React.createElement(ChiefCrownEmblem), React.createElement(ChiefCrownEmblem)))',
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
      outfile,
      logLevel: 'silent',
    })
    const { one, pair } = createRequire(import.meta.url)(outfile)
    const html = one()
    assert.match(html, /^<svg[^>]*viewBox="0 0 40 24"[^>]*aria-hidden="true"[^>]*data-brand-emblem="chief-crown"/)
    assert.deepEqual(html.match(HEX) || [], [])
    assert.deepEqual(html.match(RAW_COLOUR) || [], [])
    const ids = [...pair().matchAll(/\bid="([^"]+)"/g)].map(m => m[1])
    assert.equal(ids.length, 2, 'each sibling crown renders its own gradient id')
    assert.equal(new Set(ids).size, 2, `colliding SVG gradient ids across siblings: ${ids.join(', ')}`)
  } finally {
    removeTempRoot(tmp)
  }
})

test('k168 AgentsView wiring, bilingual i18n, and CSS guard (no looping animation, reduced-motion static, dist synced)', () => {
  const jsx = read('frontend/src/components/AgentsView.jsx')
  assert.match(jsx, /import \{ ChiefCrownEmblem \} from '\.\/BrandIllustrations\.jsx'/)
  assert.match(jsx, /import \{ OrbitAgentsIcon, OrbitSparkIcon \} from '\.\/Icons\.jsx'/)
  assert.match(jsx, /data-testid="chief-orchestration-badge"/)
  assert.match(jsx, /data-testid="chief-detail-orchestration-badge"/)
  assert.match(jsx, /'chief-avatar-frame',\s*'chief-avatar-crown'/)
  assert.match(jsx, /'chief-detail-avatar-frame',\s*'chief-detail-crown'/)
  assert.match(jsx, /role="img"\s+aria-label=\{crownLabel\}\s+title=\{crownLabel\}/)
  assert.match(jsx, /isSelectedChief\s*\?\s*renderChiefAvatarFrame\(detailAvatar/)

  // Collaborator tile block stays clean without crown frame or emblem
  const collabStart = jsx.indexOf('teamMembers.map(ag =>')
  const collabEnd = jsx.indexOf('</section>', collabStart)
  assert.ok(collabStart > 0 && collabEnd > collabStart)
  const collabBlock = jsx.slice(collabStart, collabEnd)
  assert.doesNotMatch(collabBlock, /ChiefCrownEmblem|renderChiefAvatarFrame|ic-chief-avatar-frame|ic-chief-crown/)

  // Bilingual i18n entries exist, non-empty, English contains no Han characters
  for (const key of ['agents.chiefCrownLabel', 'agents.chiefPlatformRole', 'agents.chiefOrchestrationHint']) {
    assert.ok(zh[key]?.trim(), `zh missing ${key}`)
    assert.ok(en[key]?.trim(), `en missing ${key}`)
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, `en ${key} contains Han chars`)
  }

  // CSS rules: token-only, non-looping, reduced-motion static, synced to web/dist/app.css
  const css = read('frontend/src/styles/app.css')
  const block = k168CssBlock(css)
  assert.deepEqual(block.match(HEX) || [], [], 'k168 CSS block must not hard-code hex colors')
  assert.deepEqual(block.match(RAW_COLOUR) || [], [], 'k168 CSS block must not hard-code rgb/hsl colors')
  assert.doesNotMatch(block, /\binfinite\b/i, 'chief crown ornament must not have infinite/looping animation')
  assert.match(block, /\.ic-chief-avatar-frame\s*\{/)
  assert.match(block, /\.ic-chief-avatar-ring\s*\{/)
  assert.match(block, /\.ic-chief-crown-ornament\s*\{[^}]*animation:\s*ic-chief-crown-enter\s+var\(--motion-enter\)\s+var\(--ease-enter\)\s+1\s+backwards;/)
  assert.match(block, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.ic-chief-crown-ornament\s*\{[^}]*animation:\s*none;/)
  assert.match(block, /\.ic-badge\.ic-chief-role-badge\s*\{/)

  const distCss = read('web/dist/app.css')
  assert.match(distCss, /\.ic-chief-avatar-frame\{/)
  assert.match(distCss, /\.ic-chief-crown-ornament\{/)
  assert.match(distCss, /\.ic-badge\.ic-chief-role-badge\{/)
})

// ---------------------------------------------------------------------------------------------------------------
// Real Chromium render verification: kernel (--no-engine) + ?welcome=0 across desktop 1440, mobile 390 & 360,
// zh & en, light & dark, reduced-motion, and real mouse click-through between overview and detail views.

const binary = findChromium()
const evidence = process.env.IC_K168_EVIDENCE === '1' && evidenceOut('k168-chief-crown')

const VIEWPORTS = [
  { key: '1440', width: 1440, height: 900, mobile: false },
  { key: '390', width: 390, height: 844, mobile: true },
  { key: '360', width: 360, height: 740, mobile: true },
]
const COMBOS = [
  ['zh', 'light'],
  ['zh', 'dark'],
  ['en', 'light'],
  ['en', 'dark'],
]

const EXPECTED_COPY = {
  zh: { crown: zh['agents.chiefCrownLabel'], role: zh['agents.chiefPlatformRole'] },
  en: { crown: en['agents.chiefCrownLabel'], role: en['agents.chiefPlatformRole'] },
}

const r1 = n => Math.round(n * 10) / 10
const overlaps = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0.5 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0.5

function judgeOverview(m, locale) {
  const p = []
  if (m.overflowX > 0) p.push(`doc overflowX=${m.overflowX}`)
  if (m.scrollOverflowX > 0) p.push(`scroll overflowX=${m.scrollOverflowX}`)
  if (!m.tile || !m.frame || !m.avatar || !m.crown || !m.roleBadge) {
    return [...p, 'missing chief tile / frame / avatar / crown / roleBadge']
  }
  if (m.tile.r > m.vw + 0.5 || m.tile.l < -0.5) p.push(`chief tile outside viewport (${r1(m.tile.l)}..${r1(m.tile.r)} / ${m.vw})`)
  // Avatar stays 54x54
  if (Math.abs(m.avatar.w - 54) > 0.5 || Math.abs(m.avatar.h - 54) > 0.5) p.push(`chief avatar resized to ${r1(m.avatar.w)}x${r1(m.avatar.h)}`)
  // Crown visible, crisp size, contained inside frame and tile (no clipping or overflow)
  if (m.crown.w < 30 || m.crown.h < 18) p.push(`crown too small (${r1(m.crown.w)}x${r1(m.crown.h)})`)
  if (m.crown.l < m.frame.l - 0.5 || m.crown.r > m.frame.r + 0.5 || m.crown.t < m.frame.t - 0.5 || m.crown.b > m.frame.b + 0.5) {
    p.push(`crown leaves avatar frame (crown=${JSON.stringify(m.crown)}, frame=${JSON.stringify(m.frame)})`)
  }
  if (m.crown.l < m.tile.l - 0.5 || m.crown.r > m.tile.r + 0.5 || m.crown.t < m.tile.t - 0.5 || m.crown.b > m.tile.b + 0.5) {
    p.push('crown overflows chief tile')
  }
  // Horizontally centered on avatar and perched across the top rim without obscuring the face
  const crownCx = (m.crown.l + m.crown.r) / 2
  const avatarCx = (m.avatar.l + m.avatar.r) / 2
  if (Math.abs(crownCx - avatarCx) > 1.5) p.push(`crown off-center by ${r1(crownCx - avatarCx)}px`)
  if (m.crown.b <= m.avatar.t + 1) p.push(`crown detached from avatar top rim (crown.b=${r1(m.crown.b)} <= avatar.t=${r1(m.avatar.t)})`)
  if (m.crown.b > m.avatar.t + m.avatar.h * 0.36) p.push(`crown encroaches on avatar face (crown.b=${r1(m.crown.b)})`)
  // Crown does not collide with text info column
  if (m.info && overlaps(m.crown, m.info)) p.push('crown overlaps tile info column')
  // Role badge visible, unclipped, localized, inside tile
  if (m.roleBadge.text !== EXPECTED_COPY[locale].role) p.push(`role badge text "${m.roleBadge.text}" != "${EXPECTED_COPY[locale].role}"`)
  if (m.roleBadge.clipped) p.push('role badge text clipped')
  if (m.roleBadge.r > m.tile.r + 0.5) p.push('role badge overflows tile right edge')
  // Accessible semantics & non-looping motion
  if (m.crownAria.role !== 'img') p.push(`crown role="${m.crownAria.role}" != "img"`)
  if (m.crownAria.label !== EXPECTED_COPY[locale].crown) p.push(`crown aria-label "${m.crownAria.label}" != "${EXPECTED_COPY[locale].crown}"`)
  if (m.crownAria.title !== EXPECTED_COPY[locale].crown) p.push(`crown title "${m.crownAria.title}" != "${EXPECTED_COPY[locale].crown}"`)
  if (m.crownAria.svgCount !== 1) p.push(`expected 1 crown svg, got ${m.crownAria.svgCount}`)
  if (m.crownAria.iterationCount === 'infinite') p.push('crown has infinite looping animation')
  if (m.crownAria.opacity !== '1') p.push(`crown opacity settled at ${m.crownAria.opacity}`)
  // Strict role distinction: collaborators must have ZERO crowns or chief frames
  if (m.memberCount < 3) p.push(`expected >= 3 collaborators, got ${m.memberCount}`)
  if (m.memberCrownCount !== 0) p.push(`collaborators leaked ${m.memberCrownCount} crown(s)`)
  return p
}

renderTest('k168 真渲染：桌面1440与手机390/360 × 中英 × 明暗下大总管星环王冠清晰居中不溢出、协作Agent清晰区分、详情页与reduced-motion正常', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k168-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const db = openCoreDb({ dataDir: join(root, 'data') })
    try {
      db.updateSettings({ onboardingCompleted: true })
    } finally {
      db.close()
    }
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    if (evidence) mkdirSync(evidence, { recursive: true })

    const setViewport = (width, height, mobile) => send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile, deviceScaleFactor: mobile ? 2 : 1,
    })
    const setReducedMotion = reduce => send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }],
    })
    const wait = expr => waitUntil(() => evaluate(expr), { label: expr, timeoutMs: 25_000, signal })
    const click = async (x, y) => {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
      }
    }
    const waitSettled = async () => {
      await wait(`(() => {
        const crown = document.querySelector('[data-testid=chief-avatar-crown]') || document.querySelector('[data-testid=chief-detail-crown]')
        const panel = document.querySelector('[data-view-panel]')
        const done = el => !el || el.getAnimations().every(a => a.playState !== 'running')
        return done(crown) && done(panel)
      })()`)
    }
    const goAgents = async mobile => {
      if (mobile) await openPhonePage({ evaluate, wait }, 'agents')
      else {
        await wait(`Boolean(document.querySelector('.ic-sb-foot [data-brand-icon="agents"]'))`)
        await evaluate(`document.querySelector('.ic-sb-foot [data-brand-icon="agents"]')?.closest('button')?.click()`)
      }
      await wait("Boolean(document.querySelector('[data-testid=agents-overview]'))")
      await waitSettled()
    }
    const snap = async (name, clip = null) => {
      if (!evidence) return
      const params = clip ? { format: 'png', clip: { ...clip, scale: 1 } } : { format: 'png' }
      const { data } = await send('Page.captureScreenshot', params)
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }

    const measureOverview = () => evaluate(`(() => {
      const box = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) } }
      const tile = document.querySelector('[data-testid=agent-list-item-agent-chief]')
      const frame = tile?.querySelector('[data-testid=chief-avatar-frame]')
      const avatar = tile?.querySelector('[data-testid=agent-list-avatar-agent-chief]')
      const crown = tile?.querySelector('[data-testid=chief-avatar-crown]')
      const info = tile?.querySelector('.ic-agent-tile-info')
      const badge = tile?.querySelector('[data-testid=chief-orchestration-badge]')
      const scrollEl = document.querySelector('[data-testid=agents-view]')
      const members = [...document.querySelectorAll('.ic-agent-member-tile')]
      const memberCrownCount = members.reduce((sum, m) => sum + m.querySelectorAll('.ic-chief-crown-ornament, .ic-chief-avatar-frame, [data-brand-emblem="chief-crown"]').length, 0)
      const cs = crown ? getComputedStyle(crown) : null
      return {
        vw: innerWidth,
        vh: innerHeight,
        palette: document.documentElement.dataset.palette || 'moon',
        theme: document.documentElement.dataset.theme || 'light',
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        scrollOverflowX: scrollEl ? scrollEl.scrollWidth - scrollEl.clientWidth : 0,
        tile: box(tile),
        frame: box(frame),
        avatar: box(avatar),
        crown: box(crown),
        info: box(info),
        roleBadge: badge ? {
          ...box(badge),
          text: badge.textContent.trim(),
          title: badge.getAttribute('title') || '',
          clipped: badge.scrollWidth > badge.clientWidth + 0.5 || badge.scrollHeight > badge.clientHeight + 0.5,
        } : null,
        crownAria: crown ? {
          role: crown.getAttribute('role') || '',
          label: crown.getAttribute('aria-label') || '',
          title: crown.getAttribute('title') || '',
          svgCount: crown.querySelectorAll('svg[data-brand-emblem="chief-crown"]').length,
          animationName: cs.animationName,
          iterationCount: cs.animationIterationCount,
          opacity: cs.opacity,
        } : null,
        memberCount: members.length,
        memberCrownCount,
      }
    })()`)

    const report = { browser: (await send('Browser.getVersion')).product, kernel: 'main.mjs --no-engine', cases: [], detail: {}, reducedMotion: null, palettes: [] }
    const problems = []

    await setReducedMotion(false)
    for (const [locale, theme] of COMBOS) {
      for (const vp of VIEWPORTS) {
        await setViewport(vp.width, vp.height, vp.mobile)
        await openWithPreferences(page, `${kernel.base}/?theme=${theme}&welcome=0`, { locale }, signal)
        await wait(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}')`)
        await wait("Boolean(document.querySelector('.ic-sb-foot'))")
        await goAgents(vp.mobile)

        const m = await measureOverview()
        const issues = judgeOverview(m, locale)
        const tag = `overview-${vp.key}-${locale}-${theme}`
        for (const issue of issues) problems.push(`${tag}: ${issue}`)

        const wantShot = evidence && (
          vp.key === '1440'
          || (vp.key === '390' && ((locale === 'zh' && theme === 'light') || (locale === 'en' && theme === 'dark')))
          || (vp.key === '360' && ((locale === 'zh' && theme === 'light') || (locale === 'en' && theme === 'dark')))
        )
        if (wantShot) await snap(tag)
        if (evidence && vp.key === '1440' && locale === 'zh') {
          // Cropped closeup of the chief hero tile + top of collaborators row for crisp pixel inspection
          await snap(`closeup-chief-${theme}`, {
            x: Math.max(0, m.tile.l - 12),
            y: Math.max(0, m.tile.t - 30),
            width: Math.min(m.vw - Math.max(0, m.tile.l - 12), m.tile.w + 24),
            height: 250,
          })
        }
        report.cases.push({ tag, width: vp.width, height: vp.height, locale, theme, problems: issues, ...m })
      }
    }

    // Real interaction: click Chief tile -> detail view has crown + orchestration badge; back -> click Builder -> zero crown
    await setViewport(1440, 900, false)
    for (const [locale, theme] of [['zh', 'light'], ['en', 'dark']]) {
      await openWithPreferences(page, `${kernel.base}/?theme=${theme}&welcome=0`, { locale }, signal)
      await wait(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}')`)
      await goAgents(false)

      const chiefCenter = await evaluate(`(() => { const b = document.querySelector('[data-testid=agent-list-item-agent-chief]').getBoundingClientRect(); return { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 } })()`)
      await click(chiefCenter.x, chiefCenter.y)
      await wait("Boolean(document.querySelector('[data-testid=agents-detail-pane]'))")
      await waitSettled()
      const chiefDetail = await evaluate(`(() => {
        const box = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) } }
        const frame = document.querySelector('[data-testid=chief-detail-avatar-frame]')
        const avatar = document.querySelector('[data-testid=agent-detail-avatar]')
        const crown = document.querySelector('[data-testid=chief-detail-crown]')
        const badge = document.querySelector('[data-testid=chief-detail-orchestration-badge]')
        return {
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          frame: box(frame),
          avatar: box(avatar),
          crown: box(crown),
          crownLabel: crown?.getAttribute('aria-label') || '',
          badgeText: badge?.textContent?.trim() || '',
        }
      })()`)
      assert.equal(chiefDetail.overflowX, 0)
      assert.ok(chiefDetail.frame && chiefDetail.crown && chiefDetail.avatar)
      assert.ok(chiefDetail.crown.l >= chiefDetail.frame.l - 0.5 && chiefDetail.crown.r <= chiefDetail.frame.r + 0.5)
      assert.ok(chiefDetail.crown.t >= chiefDetail.frame.t - 0.5 && chiefDetail.crown.b <= chiefDetail.frame.b + 0.5)
      assert.ok(chiefDetail.crown.b > chiefDetail.avatar.t + 1 && chiefDetail.crown.b < chiefDetail.avatar.t + chiefDetail.avatar.h * 0.36)
      assert.equal(chiefDetail.crownLabel, EXPECTED_COPY[locale].crown)
      assert.equal(chiefDetail.badgeText, EXPECTED_COPY[locale].role)
      if (evidence) await snap(`detail-chief-1440-${locale}-${theme}`)

      // Return to overview via real click on back button, then click collaborator (builder)
      const backCenter = await evaluate(`(() => { const b = document.querySelector('[data-testid=btn-agent-back]').getBoundingClientRect(); return { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 } })()`)
      await click(backCenter.x, backCenter.y)
      await wait("Boolean(document.querySelector('[data-testid=agents-overview]'))")
      const memberCenter = await evaluate(`(() => { const b = document.querySelector('[data-testid=agent-list-item-agent-builder]').getBoundingClientRect(); return { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 } })()`)
      await click(memberCenter.x, memberCenter.y)
      await wait("Boolean(document.querySelector('[data-testid=agents-detail-pane]'))")
      const memberDetail = await evaluate(`(() => ({
        hasAvatar: Boolean(document.querySelector('[data-testid=agent-detail-avatar]')),
        crownCount: document.querySelectorAll('[data-testid=chief-detail-crown], [data-testid=chief-detail-avatar-frame], [data-testid=chief-detail-orchestration-badge], [data-brand-emblem="chief-crown"]').length,
      }))()`)
      assert.equal(memberDetail.hasAvatar, true)
      assert.equal(memberDetail.crownCount, 0, 'collaborator detail page must not render chief crown or orchestration badge')
      if (evidence && locale === 'zh' && theme === 'light') await snap('detail-member-1440-zh-light')
      report.detail[`${locale}-${theme}`] = { chiefDetail, memberDetail }
    }

    // Palette adaptability check (moon, iris, tide, clay, graphite) in dark & light
    await openWithPreferences(page, `${kernel.base}/?theme=light&welcome=0`, { locale: 'zh' }, signal)
    await goAgents(false)
    for (const pal of ['moon', 'iris', 'tide', 'clay', 'graphite']) {
      await evaluate(`document.documentElement.dataset.palette = '${pal}'; true`)
      const palSnap = await evaluate(`(() => {
        const root = getComputedStyle(document.documentElement)
        const crown = document.querySelector('[data-testid=chief-avatar-crown]')
        const b = crown.getBoundingClientRect()
        return {
          palette: document.documentElement.dataset.palette,
          brandCore: root.getPropertyValue('--brand-core').trim(),
          illustCream: root.getPropertyValue('--illust-cream').trim(),
          crownSize: { w: +b.width.toFixed(1), h: +b.height.toFixed(1) },
        }
      })()`)
      assert.ok(palSnap.brandCore && palSnap.illustCream && palSnap.crownSize.w >= 30)
      report.palettes.push(palSnap)
    }
    await evaluate("document.documentElement.dataset.palette = 'moon'; true")

    // Reduced-motion static fallback check
    await setReducedMotion(true)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await wait("Boolean(document.querySelector('.ic-sb-foot'))")
    await goAgents(false)
    const rm = await evaluate(`(() => {
      const crown = document.querySelector('[data-testid=chief-avatar-crown]')
      const cs = getComputedStyle(crown)
      const b = crown.getBoundingClientRect()
      return { animationName: cs.animationName, opacity: cs.opacity, w: +b.width.toFixed(1), h: +b.height.toFixed(1) }
    })()`)
    assert.equal(rm.animationName, 'none', 'prefers-reduced-motion must disable crown animation')
    assert.equal(rm.opacity, '1')
    assert.ok(rm.w >= 30 && rm.h >= 18)
    report.reducedMotion = rm

    report.problems = problems
    if (evidence) writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    assert.equal(report.cases.length, COMBOS.length * VIEWPORTS.length)
    assert.deepEqual(problems, [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})

// #450 The status on the phone card depends on the host: Idle where an engine is installed, "Not installed" on CI. The
// matrix above sees only one of them, so each status is set here. Layout data only, nothing runs on the kernel.
function chiefStatusFixture() {
  const q = new URLSearchParams(location.search), fetch0 = window.fetch
  window.fetch = async (...args) => {
    const res = await fetch0(...args)
    if (String(args[0]) !== '/api/rpc/get-state' || !res.ok) return res
    const data = await res.json(), { topics, harnesses } = data.result
    topics?.forEach((topic, i) => { topic.running = i < Number(q.get('running')) })
    harnesses?.forEach(h => { h.status = { ...h.status, state: q.get('engine') || 'available' } })
    return Response.json(data)
  }
}

function measureChiefCard() {
  const tile = document.querySelector('[data-testid=agent-list-item-agent-chief]')
  const badge = tile.querySelector('[data-testid=chief-orchestration-badge]'), status = tile.querySelector('[data-testid=agent-status-agent-chief]')
  const [t, b, s] = [tile, badge, status].map(el => el.getBoundingClientRect())
  const cut = el => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight
  return {
    status: status.textContent,
    badge: badge.textContent.trim(),
    // What is left of the line once the whole badge is on it; negative when it is cut off.
    spare: tile.querySelector('.ic-agent-tile-info').clientWidth - badge.scrollWidth - 2,
    problems: [
      cut(badge) && 'badge cut off',
      cut(status) && 'status cut off',
      (s.left < t.left || s.right > t.right || s.top < t.top || s.bottom > t.bottom) && 'status outside the card',
      s.left < b.right && s.right > b.left && s.top < b.bottom && s.bottom > b.top && 'status over the badge',
      document.documentElement.scrollWidth > innerWidth && 'page scrolls sideways',
    ].filter(Boolean),
  }
}

renderTest('#450 phone chief card: Running N, a missing engine and a wide system font leave the role badge whole, with room to spare', {
  skip: !binary && 'no Chromium/Chrome binary found',
  timeout: 110_000,
}, signal => withPhonePage(signal, dataDir => {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    for (const id of ['one', 'two']) db.createTopic({ id, title: 'Star chart ' + id })
  } finally {
    db.close()
  }
}, async ({ send, evaluate, wait, size, go }) => {
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${chiefStatusFixture})()` })
  const problems = []
  for (const [locale, messages] of [['en', en], ['zh', zh]]) {
    const running = n => messages['mobile.agentRunning'].replace('{count}', n)
    for (const [query, status] of [
      ['', messages['mobile.agentIdle']],
      ['&running=1', running(1)],
      ['&running=2', running(2)],
      ['&engine=not-installed', messages['settings.notInstalled']],
      ['&engine=needs-auth', messages['harnessMatrix.loginRequired']],
    ]) {
      for (const [width, height] of [[390, 844], [360, 740]]) {
        await size(width, height)
        await go(query, locale)
        await openPhonePage({ evaluate, wait }, 'agents')
        await wait(shows('agents-overview'))
        for (const font of ['system', 'wide']) {
          if (font === 'wide') await useWideFont(evaluate)
          await settleFrames(evaluate)
          const m = await evaluate(`(${measureChiefCard})()`)
          const where = `${locale} ${width} ${font}: ${JSON.stringify(m)}`
          assert.deepEqual([m.status, m.badge], [status, messages['agents.chiefPlatformRole']], where)
          // Fonts differ between systems, so a badge that only just fits here is cut off somewhere else.
          if (m.problems.length || m.spare < 16) problems.push(where)
        }
      }
    }
  }
  assert.deepEqual(problems, [])
}))
