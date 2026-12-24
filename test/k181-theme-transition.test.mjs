// @tier render @area shell
// k181 Slowed & feathered light/dark theme transition verification:
// - Unit tests: timing/feather constants, computeFeatherWidth, supportsFeatheredViewTransition,
//   CSS & compiled web/dist/app.css feathered mask / fallback veil / reduced-motion guards,
//   mock-DOM View Transitions + fallback + pointerdown skip + re-entrancy + reduced-motion semantics.
// - Real Chromium renderTest: desktop 1440x900 & mobile 390x844 light->dark & dark->light
//   process frames (0% / 30% / 60% / 100%) with pixel-level radial feather-width measurement,
//   system prefers-color-scheme auto-follow, forced non-VT fallback path, pointerdown skip,
//   re-entrancy, and prefers-reduced-motion instant commit.
// Set IC_K181_EVIDENCE=1 to write screenshots + measurements.json to evidence/k181-theme-transition/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import { openCoreDb } from '../src/core/db.mjs'
import {
  THEME_FALLBACK_MS,
  THEME_FEATHER_MAX_PX,
  THEME_FEATHER_MIN_PX,
  THEME_FEATHER_RATIO,
  THEME_TRANSITION_EASING,
  THEME_TRANSITION_MS,
  computeFeatherWidth,
  maxRevealRadius,
  runThemeTransition,
  supportsFeatheredViewTransition,
} from '../frontend/src/lib/theme-transition.js'
import {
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
import { evidenceOut } from './helpers/evidence-out.mjs'
import { waitCssSettled } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

// Minimal zero-dep PNG decoder (RGB/RGBA 8-bit) to measure exact composited alpha across the radial boundary.
function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'valid PNG signature')
  let pos = 8
  let width = 0
  let height = 0
  let colorType = 6
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii')
    const data = buf.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  const raw = inflateSync(Buffer.concat(idat))
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const pixels = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const rowIn = y * (stride + 1) + 1
    const rowOut = y * stride
    for (let x = 0; x < stride; x++) {
      const v = raw[rowIn + x]
      const a = x >= bpp ? pixels[rowOut + x - bpp] : 0
      const b = y > 0 ? pixels[rowOut - stride + x] : 0
      const c = (x >= bpp && y > 0) ? pixels[rowOut - stride + x - bpp] : 0
      let out = v
      if (filter === 1) out = (v + a) & 255
      else if (filter === 2) out = (v + b) & 255
      else if (filter === 3) out = (v + ((a + b) >> 1)) & 255
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c)
        out = (v + pr) & 255
      }
      pixels[rowOut + x] = out
    }
  }
  return { width, height, bpp, pixels }
}

/**
 * Given start (0%), mid (t%), and end (100%) screenshots of the identical UI before/during/after theme switch,
 * compute the per-radius median composited alpha:
 *   alpha(x, y) = (lum(mid) - lum(start)) / (lum(end) - lum(start))
 * across every pixel whose theme luminance shifted significantly (|lumEnd - lumStart| >= 60).
 * Returns the measured transition band width (in px) where median alpha glides from 0.85 down to 0.15
 * (and 0.92 down to 0.08), plus monotonic radial profile samples.
 */
function measureRadialFeather(startBuf, midBuf, endBuf, origin) {
  const s = decodePng(startBuf)
  const m = decodePng(midBuf)
  const e = decodePng(endBuf)
  assert.equal(s.width, m.width)
  assert.equal(s.height, m.height)
  assert.equal(e.width, m.width)
  assert.equal(e.height, m.height)

  const binSize = 8
  const maxR = Math.ceil(Math.hypot(s.width, s.height))
  const binCount = Math.ceil(maxR / binSize) + 2
  const bins = Array.from({ length: binCount }, () => [])

  // Stride 2px in both axes: fast (<15ms for 1440x900) and dense across every 8px radial shell.
  for (let y = 0; y < s.height; y += 2) {
    for (let x = 0; x < s.width; x += 2) {
      const offS = (y * s.width + x) * s.bpp
      const offM = (y * m.width + x) * m.bpp
      const offE = (y * e.width + x) * e.bpp
      const lS = 0.2126 * s.pixels[offS] + 0.7152 * s.pixels[offS + 1] + 0.0722 * s.pixels[offS + 2]
      const lE = 0.2126 * e.pixels[offE] + 0.7152 * e.pixels[offE + 1] + 0.0722 * e.pixels[offE + 2]
      const delta = lE - lS
      if (Math.abs(delta) < 60) continue
      const lM = 0.2126 * m.pixels[offM] + 0.7152 * m.pixels[offM + 1] + 0.0722 * m.pixels[offM + 2]
      const alpha = Math.max(0, Math.min(1, (lM - lS) / delta))
      const r = Math.hypot(x - origin.x, y - origin.y)
      const bin = Math.min(binCount - 1, Math.floor(r / binSize))
      bins[bin].push(alpha)
    }
  }

  const profile = []
  for (let i = 0; i < bins.length; i++) {
    const arr = bins[i]
    if (arr.length < 15) continue
    arr.sort((a, b) => a - b)
    const med = arr[Math.floor(arr.length / 2)]
    profile.push({ rPx: i * binSize + binSize / 2, medianAlpha: Number(med.toFixed(3)), samples: arr.length })
  }

  const findCrossing = target => {
    for (let i = 1; i < profile.length; i++) {
      const prev = profile[i - 1]
      const cur = profile[i]
      if (prev.medianAlpha >= target && cur.medianAlpha <= target) {
        const span = prev.medianAlpha - cur.medianAlpha
        const frac = span > 0 ? (prev.medianAlpha - target) / span : 0
        return Math.round(prev.rPx + frac * (cur.rPx - prev.rPx))
      }
    }
    return null
  }

  const r92 = findCrossing(0.92)
  const r85 = findCrossing(0.85)
  const r50 = findCrossing(0.5)
  const r15 = findCrossing(0.15)
  const r08 = findCrossing(0.08)
  const midBins = profile.filter(p => p.medianAlpha > 0.1 && p.medianAlpha < 0.9)

  // Compute max alpha drop per 8px radial step (sharp clip-path drops ~1.0 in one step; smooth feather drops <0.12).
  let maxStepDrop = 0
  for (let i = 1; i < profile.length; i++) {
    if (profile[i].rPx - profile[i - 1].rPx <= binSize * 2) {
      maxStepDrop = Math.max(maxStepDrop, profile[i - 1].medianAlpha - profile[i].medianAlpha)
    }
  }

  return {
    r92,
    r85,
    r50,
    r15,
    r08,
    band85to15Px: (r85 != null && r15 != null) ? (r15 - r85) : null,
    band92to08Px: (r92 != null && r08 != null) ? (r08 - r92) : null,
    intermediateBinCount: midBins.length,
    intermediateSpanPx: midBins.length ? (midBins[midBins.length - 1].rPx - midBins[0].rPx) : 0,
    maxStepDropPer8px: Number(maxStepDrop.toFixed(3)),
    profileSample: profile.filter((_, idx) => idx % 4 === 0),
  }
}

function createMockEnv({ startViewTransition = null, reducedMotion = false, registerProperty = true, maskSupport = true } = {}) {
  const listeners = new Map()
  const props = new Map()
  const bodyChildren = []
  const root = {
    dataset: { theme: 'light' },
    style: {
      setProperty(k, v) { props.set(k, v) },
      getPropertyValue(k) { return props.get(k) || '' },
    },
  }
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: q => ({
      matches: q.includes('prefers-reduced-motion') ? reducedMotion : false,
    }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn()
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0
    },
  }
  const doc = {
    documentElement: root,
    body: {
      appendChild(el) { bodyChildren.push(el); return el },
      children: bodyChildren,
    },
    querySelector() { return null },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        dataset: {},
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v },
        remove() {
          const i = bodyChildren.indexOf(el)
          if (i >= 0) bodyChildren.splice(i, 1)
        },
      }
      return el
    },
  }
  if (startViewTransition) doc.startViewTransition = startViewTransition
  const cssObj = {
    registerProperty: registerProperty ? () => {} : undefined,
    supports: (p, v) => maskSupport && (p === 'mask-image' || p === '-webkit-mask-image') && v.includes('radial-gradient'),
  }
  return { win, doc, cssObj, root, props, bodyChildren }
}

async function withMockGlobals(env, fn) {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    CSS: globalThis.CSS,
  }
  globalThis.window = env.win
  globalThis.document = env.doc
  globalThis.CSS = env.cssObj
  try {
    return await fn()
  } finally {
    if (saved.window === undefined) delete globalThis.window
    else globalThis.window = saved.window
    if (saved.document === undefined) delete globalThis.document
    else globalThis.document = saved.document
    if (saved.CSS === undefined) delete globalThis.CSS
    else globalThis.CSS = saved.CSS
  }
}

test('k181 constants, feather math & CSS / web/dist/app.css feathered boundary contract', () => {
  assert.ok(THEME_TRANSITION_MS >= 700 && THEME_TRANSITION_MS <= 900, `expected 700..900ms, got ${THEME_TRANSITION_MS}`)
  assert.ok(THEME_FALLBACK_MS >= 700 && THEME_FALLBACK_MS <= 900, `expected fallback 700..900ms, got ${THEME_FALLBACK_MS}`)
  assert.equal(THEME_TRANSITION_MS, 850)
  assert.equal(THEME_FALLBACK_MS, 800)
  assert.equal(THEME_TRANSITION_EASING, 'cubic-bezier(0.37, 0, 0.63, 1)')

  // Feather width scales proportionally with reveal radius and clamps cleanly to [180, 420].
  assert.equal(computeFeatherWidth(0), THEME_FEATHER_MIN_PX)
  assert.equal(computeFeatherWidth(-10), THEME_FEATHER_MIN_PX)
  assert.equal(computeFeatherWidth(400), THEME_FEATHER_MIN_PX)
  assert.equal(computeFeatherWidth(1000), Math.round(1000 * THEME_FEATHER_RATIO))
  assert.equal(computeFeatherWidth(maxRevealRadius({ x: 1415, y: 26 }, 1440, 900)), THEME_FEATHER_MAX_PX)
  assert.equal(computeFeatherWidth(maxRevealRadius({ x: 354, y: 26 }, 390, 844)), 232)

  // Source JS no longer uses hard-edge circular clipPath animation.
  const js = read('frontend/src/lib/theme-transition.js')
  assert.doesNotMatch(js, /\bclipPath\b/, 'hard-edge clipPath must be replaced with feathered radial mask')
  assert.match(js, /--ic-vt-feather/, 'theme-transition.js must publish --ic-vt-feather')

  // Source tokens.css & app.css + compiled web/dist/app.css carry all softened transition rules.
  const tokens = read('frontend/src/styles/tokens.css')
  assert.match(tokens, /--motion-theme:\s*850ms;/)
  assert.match(tokens, /--motion-theme-fallback:\s*800ms;/)
  assert.match(tokens, /--ease-theme:\s*cubic-bezier\(0\.37,\s*0,\s*0\.63,\s*1\);/)
  assert.match(tokens, /--ic-vt-feather:\s*\d+px;/)
  assert.match(tokens, /--ic-vt-progress:\s*1;/)
  assert.match(tokens, /--ic-vt-anim:\s*none;/)

  const appCss = read('frontend/src/styles/app.css')
  assert.match(appCss, /@property --ic-vt-progress\s*\{/)
  assert.match(appCss, /@keyframes ic-theme-reveal\s*\{/)
  assert.match(appCss, /::view-transition-new\(root\)\s*\{[\s\S]*?mask-image:\s*radial-gradient\(/)
  assert.match(appCss, /::view-transition-new\(root\)\s*\{[\s\S]*?-webkit-mask-image:\s*radial-gradient\(/)
  assert.match(appCss, /\.ic-theme-veil\s*\{[\s\S]*?filter:\s*blur\(28px\)/)
  assert.match(appCss, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?--ic-vt-anim:\s*none;/)
  assert.doesNotMatch(appCss, /#[0-9a-fA-F]{3,8}\b/, 'app.css remains zero raw hex literals')
  assert.doesNotMatch(appCss, /\b(?:rgba?|hsla?)\s*\(/, 'app.css remains zero raw rgb/hsl literals')

  const distCss = read('web/dist/app.css')
  assert.match(distCss, /@property --ic-vt-progress\{/)
  assert.match(distCss, /@keyframes ic-theme-reveal\{/)
  assert.match(distCss, /::view-transition-new\(root\)\{[^}]*mask-image:radial-gradient\(/)
  assert.match(distCss, /\.ic-theme-veil\{[^}]*filter:blur\(28px\)/)
})

test('k181 unit semantics: View Transitions, pointerdown skip, re-entrancy, fallback, and reduced-motion', async () => {
  // 1. View Transitions path: sets CSS vars, telemetry, pointerdown skip & re-entrancy cancellation
  const vts = []
  const env = createMockEnv({
    startViewTransition(cb) {
      let resolveFinished
      const vt = {
        skipped: 0,
        ready: Promise.resolve(),
        finished: new Promise(r => { resolveFinished = r }),
        skipTransition() {
          vt.skipped += 1
          resolveFinished()
        },
        finish() {
          resolveFinished()
        },
      }
      cb()
      vts.push(vt)
      return vt
    },
  })

  await withMockGlobals(env, async () => {
    assert.equal(supportsFeatheredViewTransition(), true)
    runThemeTransition({
      prevResolved: 'light',
      nextResolved: 'dark',
      origin: { x: 1400, y: 26 },
      applyAndCommit: () => { env.root.dataset.theme = 'dark'; return { pref: 'dark', resolved: 'dark' } },
    })
    assert.equal(vts.length, 1)
    assert.equal(env.root.dataset.themeTransition, 'to-dark')
    assert.equal(env.props.get('--ic-vt-x'), '1400px')
    assert.equal(env.props.get('--ic-vt-y'), '26px')
    assert.equal(env.props.get('--ic-vt-feather'), '420px')
    assert.equal(env.win.listenerCount('pointerdown'), 1)

    // Re-enter mid-transition (dark -> light): previous VT is skipped cleanly and cannot wipe new state.
    runThemeTransition({
      prevResolved: 'dark',
      nextResolved: 'light',
      origin: { x: 1400, y: 26 },
      applyAndCommit: () => { env.root.dataset.theme = 'light'; return { pref: 'light', resolved: 'light' } },
    })
    assert.equal(vts.length, 2)
    assert.equal(vts[0].skipped, 1, 'previous in-flight VT must be skipped on re-entry')
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(env.root.dataset.themeTransition, 'to-light', 'stale VT cleanup must not clear active transition')
    assert.equal(env.win.listenerCount('pointerdown'), 1, 'skip listener must not leak across re-entries')

    // pointerdown immediately skips the active VT and cleans up.
    env.win.dispatch('pointerdown')
    assert.equal(vts[1].skipped, 1, 'pointerdown must skip active VT')
    await vts[1].finished
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(env.root.dataset.themeTransition, undefined)
    assert.equal(env.win.listenerCount('pointerdown'), 0)
  })

  // 2. Fallback path when registerProperty or startViewTransition is absent: veil + pointerdown skip + re-entrancy
  const fbEnv = createMockEnv({ startViewTransition: () => {}, registerProperty: false })
  await withMockGlobals(fbEnv, async () => {
    assert.equal(supportsFeatheredViewTransition(), false, 'missing CSS.registerProperty degrades safely to fallback')
    runThemeTransition({
      prevResolved: 'light',
      nextResolved: 'dark',
      origin: { x: 100, y: 20 },
      applyAndCommit: () => { fbEnv.root.dataset.theme = 'dark'; return { pref: 'dark', resolved: 'dark' } },
    })
    assert.equal(fbEnv.root.dataset.themeTransition, 'fallback')
    assert.equal(fbEnv.bodyChildren.length, 1)
    assert.equal(fbEnv.bodyChildren[0].dataset.testid, 'theme-transition-veil')
    assert.equal(fbEnv.win.listenerCount('pointerdown'), 1)

    // Re-entry in fallback replaces old veil without leaving duplicates.
    runThemeTransition({
      prevResolved: 'dark',
      nextResolved: 'light',
      origin: { x: 100, y: 20 },
      applyAndCommit: () => { fbEnv.root.dataset.theme = 'light'; return { pref: 'light', resolved: 'light' } },
    })
    assert.equal(fbEnv.bodyChildren.length, 1, 'fallback re-entry removes previous veil before appending new one')
    assert.match(fbEnv.bodyChildren[0].className, /\bis-to-light\b/)

    // pointerdown skips fallback immediately.
    fbEnv.win.dispatch('pointerdown')
    assert.equal(fbEnv.bodyChildren.length, 0)
    assert.equal(fbEnv.root.dataset.themeTransition, undefined)
    assert.equal(fbEnv.win.listenerCount('pointerdown'), 0)
  })

  // 3. prefers-reduced-motion: instant commit, zero veil, cancels any active transition
  const rmEnv = createMockEnv({ reducedMotion: true, startViewTransition: () => { throw new Error('must not call VT') } })
  await withMockGlobals(rmEnv, async () => {
    const res = runThemeTransition({
      prevResolved: 'light',
      nextResolved: 'dark',
      applyAndCommit: () => { rmEnv.root.dataset.theme = 'dark'; return { pref: 'dark', resolved: 'dark' } },
    })
    assert.equal(res.resolved, 'dark')
    assert.equal(rmEnv.bodyChildren.length, 0)
    assert.equal(rmEnv.root.dataset.themeTransition, undefined)
  })
})

renderTest('k181 real Chromium: slowed feathered theme transition (light<->dark, desktop & mobile, system follow, fallback, skip, re-entry, reduced-motion)', { timeout: 120_000 }, async (signal, t) => {
  const chrome = findChromium()
  if (!chrome) {
    t.skip('no Chromium/Chrome found')
    return
  }

  const evidence = process.env.IC_K181_EVIDENCE ? evidenceOut('k181-theme-transition') : null
  if (evidence) mkdirSync(evidence, { recursive: true })

  const root = makeTempRoot('ic-k181-theme-')
  const [port, mcpPort, debugPort] = await freePorts(3)
  let kernel = null
  let browser = null
  let page = null
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])

  try {
    // Seed clean fictional project/topic/cards so the workbench shows real cards, borders, chat & sidebar.
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    const db = openCoreDb({ dataDir })
    try {
      db.updateSettings({ onboardingCompleted: true })
      const proj = db.createProject({ id: 'demo-cloud', name: '云海工坊', repoPath: join(root, 'repo-demo'), autoDispatch: false })
      const topic = db.createTopic({ id: 'tp-theme', title: '亮暗过渡动效验收', projectId: proj.id, autopilot: true })
      db.appendTopicMessage(topic.id, { role: 'user', content: '请检查亮暗切换的速度与明暗交界线柔化程度。' })
      db.appendTopicMessage(topic.id, { role: 'assistant', content: '已将主题切换放慢至 850ms，并用多段余弦羽化遮罩柔化明暗交界。' })
      db.createTodo({ id: 'td-theme-1', projectId: proj.id, topicId: topic.id, title: '桌面端明暗交界羽化核验', phase: 'todo' })
      db.createTodo({ id: 'td-theme-2', projectId: proj.id, topicId: topic.id, title: '移动端视口过渡帧验证', phase: 'building' })
      db.createTodo({ id: 'td-theme-3', projectId: proj.id, topicId: topic.id, title: '系统主题跟随与降级路径核对', phase: 'review' })
      db.createTodo({ id: 'td-theme-4', projectId: proj.id, topicId: topic.id, title: '无障碍减动效即时切换校验', phase: 'done' })
    } finally {
      db.close()
    }

    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => {
      const res = await fetch(`${kernel.base}/api/system/info`).catch(() => null)
      return Boolean(res && res.ok)
    }, 'kernel ready')

    browser = await launchChromium({ binary: chrome, debugPort, userDataDir: join(root, 'profile') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-motion', value: 'no-preference' },
        { name: 'prefers-color-scheme', value: 'light' },
      ],
    })

    const size = (width, height, mobile = false) =>
      send('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: 1 })
    const wait = (expr, label = expr) => waitFor(() => evaluate(expr), label)
    const captureBuf = async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')
    const savePng = (name, buf) => {
      if (evidence) writeFileSync(join(evidence, `${name}.png`), buf)
    }

    await size(1440, 900, false)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await wait("Boolean(document.querySelector('[data-testid=kanban-grid]') && document.querySelector('[data-testid=topbar-theme]'))", 'workbench ready')

    const report = {
      params: {
        THEME_TRANSITION_MS,
        THEME_FALLBACK_MS,
        THEME_TRANSITION_EASING,
        THEME_FEATHER_MIN_PX,
        THEME_FEATHER_MAX_PX,
        THEME_FEATHER_RATIO,
      },
      checks: {},
    }

    // Helper: trigger theme switch via JS expression, capture 0% / 30% / 60% / 100% frames deterministically by
    // pausing ::view-transition-new(root) right after its CSS animation mounts, then resuming to natural completion.
    async function captureViewTransitionSequence({ prefix, triggerExpr, expectedTo }) {
      const startBuf = await captureBuf()
      savePng(`${prefix}-00-start`, startBuf)

      // Trigger and pause ic-theme-reveal in-page on the first frame it appears so heavy parallel CPU
      // load never lets the 850ms animation race past 30% before pause.
      const meta = await evaluate(`new Promise((resolve, reject) => {
        ${triggerExpr};
        const deadline = performance.now() + 10000
        const poll = () => {
          const anim = document.getAnimations().find(a => a.effect?.pseudoElement === '::view-transition-new(root)' && a.animationName === 'ic-theme-reveal')
          if (anim) {
            const timing = anim.effect.getTiming()
            const kfEasing = anim.effect.getKeyframes?.()[0]?.easing || ''
            anim.pause()
            const origin = { ...window.__icThemeTransition.lastOrigin }
            resolve({
              animationName: anim.animationName,
              duration: timing.duration,
              keyframeEasing: kfEasing,
              telemetry: { ...window.__icThemeTransition },
              origin,
              cssFeather: getComputedStyle(document.documentElement).getPropertyValue('--ic-vt-feather').trim(),
            })
            return
          }
          if (performance.now() > deadline) {
            reject(new Error(${JSON.stringify(`${prefix} ic-theme-reveal did not become active`)}))
            return
          }
          requestAnimationFrame(poll)
        }
        requestAnimationFrame(poll)
      })`)

      assert.equal(meta.animationName, 'ic-theme-reveal')
      assert.equal(meta.duration, THEME_TRANSITION_MS)
      assert.equal(meta.keyframeEasing, THEME_TRANSITION_EASING)
      assert.equal(meta.telemetry.lastMode, 'view-transition')
      assert.equal(meta.telemetry.lastTo, expectedTo)
      assert.equal(meta.telemetry.lastDurationMs, THEME_TRANSITION_MS)
      assert.ok(meta.telemetry.lastFeatherPx >= THEME_FEATHER_MIN_PX && meta.telemetry.lastFeatherPx <= THEME_FEATHER_MAX_PX)

      const seekAndSnap = async (ms, suffix) => {
        await evaluate(`(async () => {
          const anim = document.getAnimations().find(a => a.effect?.pseudoElement === '::view-transition-new(root)' && a.animationName === 'ic-theme-reveal')
          anim.pause()
          anim.currentTime = ${ms}
          await anim.ready.catch(() => {})
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))
        })()`)
        const buf = await captureBuf()
        savePng(`${prefix}-${suffix}`, buf)
        return buf
      }

      const buf30 = await seekAndSnap(Math.round(THEME_TRANSITION_MS * 0.30), '30-pct')
      const buf60 = await seekAndSnap(Math.round(THEME_TRANSITION_MS * 0.60), '60-pct')

      // Resume near end and wait for natural View Transition cleanup.
      await evaluate(`(() => {
        const anim = document.getAnimations().find(a => a.effect?.pseudoElement === '::view-transition-new(root)' && a.animationName === 'ic-theme-reveal')
        if (anim) {
          anim.currentTime = ${THEME_TRANSITION_MS - 40}
          anim.play()
        }
      })()`)
      await wait(`document.documentElement.dataset.theme === '${expectedTo}' && window.__icThemeTransition?.active === false && !document.documentElement.dataset.themeTransition`, `${prefix} finished`)

      const endBuf = await captureBuf()
      savePng(`${prefix}-100-end`, endBuf)

      const m30 = measureRadialFeather(startBuf, buf30, endBuf, meta.origin)
      const m60 = measureRadialFeather(startBuf, buf60, endBuf, meta.origin)

      // Prove wide soft blurred boundary on real UI pixels (hard clip-path has band85to15Px ~1-8px & maxStepDrop ~1.0).
      assert.ok(m30.band85to15Px >= 80, `${prefix} 30% frame feather band too narrow: ${m30.band85to15Px}px`)
      assert.ok(m30.maxStepDropPer8px <= 0.25, `${prefix} 30% frame edge too sharp: maxStepDrop=${m30.maxStepDropPer8px}`)
      assert.ok(m60.band85to15Px >= 80, `${prefix} 60% frame feather band too narrow: ${m60.band85to15Px}px`)
      assert.ok(m60.maxStepDropPer8px <= 0.25, `${prefix} 60% frame edge too sharp: maxStepDrop=${m60.maxStepDropPer8px}`)
      assert.ok(m60.r50 > m30.r50 + 100, `${prefix} reveal wavefront must advance smoothly from 30% (${m30.r50}px) to 60% (${m60.r50}px)`)

      return { meta, frame30: m30, frame60: m60 }
    }

    // 1. Desktop 1440x900 light -> dark (manual click)
    report.checks.desktopLightToDark = await captureViewTransitionSequence({
      prefix: '01-desktop-light-to-dark',
      triggerExpr: "document.querySelector('[data-testid=topbar-theme]').click()",
      expectedTo: 'dark',
    })

    // 2. Desktop 1440x900 dark -> light (manual click)
    report.checks.desktopDarkToLight = await captureViewTransitionSequence({
      prefix: '02-desktop-dark-to-light',
      triggerExpr: "document.querySelector('[data-testid=topbar-theme]').click()",
      expectedTo: 'light',
    })

    // 2b. Verify palette selection stays intact across light/dark switch & storage persistence
    const paletteBefore = await evaluate("document.documentElement.dataset.palette")
    assert.ok(paletteBefore, 'palette dataset present')
    assert.equal(await evaluate("localStorage.getItem('infinite-code:theme')"), 'light')

    // 3. System prefers-color-scheme auto-follow (set themePref = 'system' in Settings, then flip OS media query)
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"设置\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=theme-system]'))", 'settings open')
    await evaluate("document.querySelector('[data-testid=theme-system]').click()")
    await wait("document.documentElement.dataset.themePref === 'system'", 'themePref system')
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"工作台\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=kanban-grid]'))", 'back to workbench')

    // System OS switches light -> dark -> should trigger slowed feathered View Transition automatically!
    const sysBefore = await evaluate('window.__icThemeTransition.count')
    await send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-motion', value: 'no-preference' },
        { name: 'prefers-color-scheme', value: 'dark' },
      ],
    })
    await wait(`window.__icThemeTransition.count > ${sysBefore} && document.getAnimations().some(a => a.effect?.pseudoElement === '::view-transition-new(root)' && a.animationName === 'ic-theme-reveal')`, 'system follow VT started')
    const sysMeta = await evaluate(`(() => {
      const anim = document.getAnimations().find(a => a.effect?.pseudoElement === '::view-transition-new(root)' && a.animationName === 'ic-theme-reveal')
      return {
        duration: anim.effect.getTiming().duration,
        telemetry: { ...window.__icThemeTransition },
        themePref: document.documentElement.dataset.themePref,
      }
    })()`)
    assert.equal(sysMeta.duration, THEME_TRANSITION_MS)
    assert.equal(sysMeta.telemetry.lastMode, 'view-transition')
    assert.equal(sysMeta.telemetry.lastFrom, 'light')
    assert.equal(sysMeta.telemetry.lastTo, 'dark')
    assert.equal(sysMeta.themePref, 'system')
    await wait("document.documentElement.dataset.theme === 'dark' && window.__icThemeTransition?.active === false", 'system follow finished')
    // Flip system back to light
    await send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-motion', value: 'no-preference' },
        { name: 'prefers-color-scheme', value: 'light' },
      ],
    })
    await wait("document.documentElement.dataset.theme === 'light' && window.__icThemeTransition?.active === false", 'system follow back to light')
    report.checks.systemAutoFollow = sysMeta

    // 4. Desktop fallback path (View Transitions API disabled) - capture start / 30% / 60% / end
    await evaluate('window.__origStartVT = document.startViewTransition; document.startViewTransition = undefined')
    const fbStartBuf = await captureBuf()
    savePng('03-desktop-fallback-00-start', fbStartBuf)
    const fbTopbarBefore = await evaluate("(() => { const r = document.querySelector('.ic-topbar').getBoundingClientRect(); return { top: r.top, height: r.height, width: r.width } })()")
    await evaluate("document.querySelector('[data-testid=topbar-theme]').click()")
    await wait("Boolean(document.querySelector('[data-testid=theme-transition-veil]'))", 'fallback veil mounted')
    const fbStyle = await evaluate(`(() => {
      const veil = document.querySelector('[data-testid=theme-transition-veil]')
      const vcs = getComputedStyle(veil)
      const bcs = getComputedStyle(document.body)
      return {
        filter: vcs.filter,
        animationName: vcs.animationName,
        animationDuration: vcs.animationDuration,
        bodyTransitionDuration: bcs.transitionDuration,
        telemetry: { ...window.__icThemeTransition },
      }
    })()`)
    assert.equal(fbStyle.animationName, 'ic-theme-veil-fade')
    assert.equal(fbStyle.animationDuration, '0.8s')
    assert.match(fbStyle.filter, /blur\(28px\)/)
    assert.equal(fbStyle.telemetry.lastMode, 'fallback')
    assert.equal(fbStyle.telemetry.lastDurationMs, THEME_FALLBACK_MS)
    await new Promise(r => setTimeout(r, 220))
    savePng('03-desktop-fallback-30-pct', await captureBuf())
    await new Promise(r => setTimeout(r, 240))
    savePng('03-desktop-fallback-60-pct', await captureBuf())
    await wait("document.documentElement.dataset.theme === 'dark' && window.__icThemeTransition?.active === false && !document.querySelector('[data-testid=theme-transition-veil]')", 'fallback cleaned up')
    savePng('03-desktop-fallback-100-end', await captureBuf())
    const fbTopbarAfter = await evaluate("(() => { const r = document.querySelector('.ic-topbar').getBoundingClientRect(); return { top: r.top, height: r.height, width: r.width } })()")
    assert.deepEqual(fbTopbarAfter, fbTopbarBefore)

    // Helper: measure pointerdown skip inside the page so CDP round-trips & 100ms waitFor polling
    // never inflate skip latency, while strictly proving pointerdown interrupts the active transition
    // immediately rather than letting it run to full duration.
    async function measurePointerdownSkip({ mode, expectedTheme, fullDurationMs }) {
      const isFallback = mode === 'fallback'
      const expectedAttr = isFallback ? 'fallback' : `to-${expectedTheme}`
      const maxSkipLatencyMs = isFallback ? 250 : 300
      const armed = await evaluate(`(async () => {
        const isFallback = ${JSON.stringify(isFallback)}
        const isCleaned = () =>
          window.__icThemeTransition?.active === false
          && !document.documentElement.dataset.themeTransition
          && !document.querySelector('[data-testid=theme-transition-veil]')
        const findRevealAnim = () => document.getAnimations().find(
          a => a.effect?.pseudoElement === '::view-transition-new(root)' && a.animationName === 'ic-theme-reveal'
        )

        const state = {
          startedAt: 0,
          animStartAt: null,
          pointerdownAt: null,
          cleanedAt: null,
          activeBeforeSkip: false,
          attrBeforeSkip: '',
          veilBeforeSkip: false,
          animTimeBeforeSkip: null,
          afterRan: false,
          cleanedDuringPointerdown: false,
        }

        let resolveDone
        const done = new Promise(r => { resolveDone = r })
        let settled = false
        let obs = null
        let poll = 0
        let guardTimer = 0
        const finish = () => {
          if (settled) return
          settled = true
          obs?.disconnect()
          clearInterval(poll)
          clearTimeout(guardTimer)
          window.removeEventListener('pointerdown', onBefore, true)
          window.removeEventListener('pointerdown', onAfter, true)
          const baseStart = state.animStartAt ?? state.startedAt
          resolveDone({
            ...state,
            finalTheme: document.documentElement.dataset.theme,
            finalActive: window.__icThemeTransition?.active,
            finalAttr: document.documentElement.dataset.themeTransition || '',
            finalVeil: Boolean(document.querySelector('[data-testid=theme-transition-veil]')),
            skipLatencyMs: (state.cleanedAt != null && state.pointerdownAt != null)
              ? Number((state.cleanedAt - state.pointerdownAt).toFixed(2))
              : null,
            activeDurationMs: (state.cleanedAt != null)
              ? Number((state.cleanedAt - baseStart).toFixed(2))
              : null,
            pointerdownDelayMs: (state.pointerdownAt != null)
              ? Number((state.pointerdownAt - baseStart).toFixed(2))
              : null,
          })
        }
        const checkClean = () => {
          if (state.cleanedAt == null && isCleaned()) {
            state.cleanedAt = performance.now()
            if (state.afterRan) finish()
          }
        }
        // Registered BEFORE click() so capture phase runs strictly BEFORE theme-transition.js's skip listener.
        const onBefore = () => {
          state.pointerdownAt = performance.now()
          state.activeBeforeSkip = window.__icThemeTransition?.active === true
          state.attrBeforeSkip = document.documentElement.dataset.themeTransition || ''
          state.veilBeforeSkip = Boolean(document.querySelector('[data-testid=theme-transition-veil]'))
          const anim = findRevealAnim()
          const ct = anim?.currentTime
          state.animTimeBeforeSkip = typeof ct === 'number' ? Number(ct.toFixed(2)) : null
        }
        // Registered AFTER click() so capture phase runs strictly AFTER theme-transition.js's skip listener.
        // checkClean waits for afterRan so the per-listener microtask checkpoint cannot finish before onAfter runs.
        const onAfter = () => {
          state.afterRan = true
          if (isCleaned()) {
            state.cleanedDuringPointerdown = true
            if (state.cleanedAt == null) state.cleanedAt = performance.now()
          }
          if (state.cleanedAt != null) finish()
        }

        window.addEventListener('pointerdown', onBefore, { capture: true, once: true })
        obs = new MutationObserver(checkClean)
        obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme-transition'] })
        obs.observe(document.body, { childList: true })

        state.startedAt = performance.now()
        document.querySelector('[data-testid=topbar-theme]').click()
        const activeAfterClick = window.__icThemeTransition?.active === true
        const attrAfterClick = document.documentElement.dataset.themeTransition || ''
        const veilAfterClick = Boolean(document.querySelector('[data-testid=theme-transition-veil]'))

        window.addEventListener('pointerdown', onAfter, { capture: true, once: true })
        poll = setInterval(checkClean, 10)
        window.__icSkipProbe = { done, finish }

        if (!isFallback) {
          // Wait in-page for ::view-transition-new(root) ic-theme-reveal to have a resolved timeline
          // so snapshot capture overhead is excluded and pointerdown interrupts the live 850ms animation mid-flight.
          const hasStartedAnim = () => {
            const anim = findRevealAnim()
            return Boolean(anim && typeof anim.currentTime === 'number')
          }
          const animWaitDeadline = performance.now() + 5000
          while (!hasStartedAnim() && window.__icThemeTransition?.active === true && performance.now() < animWaitDeadline) {
            await new Promise(r => requestAnimationFrame(r))
          }
          const anim = findRevealAnim()
          if (anim && typeof anim.currentTime === 'number') {
            // Under heavy parallel CPU load, VT snapshot capture can consume hundreds of ms before the
            // animation settles; keep it running but rewind to an early frame so the subsequent CDP
            // pointerdown reliably hits mid-flight instead of racing the natural end.
            if (anim.currentTime > 150) anim.currentTime = 100
            state.animStartAt = performance.now() - anim.currentTime
          }
        }

        guardTimer = setTimeout(finish, ${fullDurationMs + 3000})
        return {
          activeAfterClick,
          attrAfterClick,
          veilAfterClick,
          animReady: state.animStartAt != null,
        }
      })()`)

      assert.equal(armed.activeAfterClick, true, `${mode} transition must start on click`)
      assert.equal(armed.attrAfterClick, expectedAttr, `${mode} dataset.themeTransition after click`)
      if (isFallback) assert.equal(armed.veilAfterClick, true, 'fallback veil must mount on click')
      else assert.equal(armed.animReady, true, 'VT ic-theme-reveal animation must mount before pointerdown skip')

      let probe
      try {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 500, y: 12, button: 'left', clickCount: 1 })
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 500, y: 12, button: 'left', clickCount: 1 })
        probe = await evaluate('window.__icSkipProbe.done')
      } finally {
        await evaluate('window.__icSkipProbe?.finish?.(); delete window.__icSkipProbe').catch(() => {})
      }

      assert.equal(probe.activeBeforeSkip, true, `${mode} transition must still be active when pointerdown arrives (delay=${probe.pointerdownDelayMs}ms)`)
      assert.equal(probe.attrBeforeSkip, expectedAttr, `${mode} dataset.themeTransition before pointerdown`)
      if (isFallback) {
        assert.equal(probe.veilBeforeSkip, true, `fallback veil must still be mounted when pointerdown arrives (${JSON.stringify(probe)})`)
        assert.equal(probe.cleanedDuringPointerdown, true, `fallback pointerdown must cancel veil and active state immediately during pointerdown (${JSON.stringify(probe)})`)
      } else {
        assert.ok(probe.animTimeBeforeSkip != null && probe.animTimeBeforeSkip < fullDurationMs, `VT ic-theme-reveal must be mid-flight at pointerdown (animTime=${probe.animTimeBeforeSkip}ms)`)
      }
      assert.equal(probe.finalTheme, expectedTheme, `${mode} theme must stay committed after pointerdown skip`)
      assert.equal(probe.finalActive, false, `${mode} transition must be inactive after pointerdown skip`)
      assert.equal(probe.finalAttr, '', `${mode} dataset.themeTransition must be cleared after pointerdown skip`)
      assert.equal(probe.finalVeil, false, `${mode} veil must be absent after pointerdown skip`)
      assert.ok(
        probe.skipLatencyMs != null && probe.skipLatencyMs >= 0 && probe.skipLatencyMs < maxSkipLatencyMs,
        `${mode} pointerdown skip latency ${probe.skipLatencyMs}ms must be < ${maxSkipLatencyMs}ms (activeDuration=${probe.activeDurationMs}ms, pointerdownDelay=${probe.pointerdownDelayMs}ms)`,
      )
      // Prove skip cut the transition strictly short of its remaining natural duration (immune to external CDP arrival jitter).
      const remainingAtClickMs = isFallback
        ? (fullDurationMs - (probe.pointerdownDelayMs ?? 0))
        : (fullDurationMs - (probe.animTimeBeforeSkip ?? 0))
      assert.ok(
        probe.activeDurationMs != null && probe.activeDurationMs < fullDurationMs - 50 && probe.skipLatencyMs < Math.max(50, remainingAtClickMs - 50),
        `${mode} pointerdown skip must finish strictly before full ${fullDurationMs}ms transition (activeDuration=${probe.activeDurationMs}ms, remainingAtClick=${remainingAtClickMs}ms, skipLatency=${probe.skipLatencyMs}ms)`,
      )
      t.diagnostic(`${mode} pointerdown skip: latency=${probe.skipLatencyMs}ms activeDuration=${probe.activeDurationMs}ms pointerdownDelay=${probe.pointerdownDelayMs}ms syncDuringPointerdown=${probe.cleanedDuringPointerdown}`)
      return probe
    }

    // 4b. Fallback pointerdown skip cancels veil & transition immediately (in-page timing & capture-order assertion)
    const fbSkip = await measurePointerdownSkip({ mode: 'fallback', expectedTheme: 'light', fullDurationMs: THEME_FALLBACK_MS })
    report.checks.desktopFallback = { ...fbStyle, skipElapsedMs: fbSkip.skipLatencyMs, skipProbe: fbSkip }

    // 5. Restore VT -> test pointerdown skip & mid-flight re-entrancy
    await evaluate('document.startViewTransition = window.__origStartVT')
    const vtSkip = await measurePointerdownSkip({ mode: 'view-transition', expectedTheme: 'dark', fullDurationMs: THEME_TRANSITION_MS })
    const vtSkipElapsedMs = vtSkip.skipLatencyMs

    // Re-entrancy: trigger dark -> light, then click light -> dark in-page the moment the first
    // transition is live (instead of guessing a fixed 160ms sleep that can outlive the first animation under load).
    const reentryTrigger = await evaluate(`(async () => {
      const btn = document.querySelector('[data-testid=topbar-theme]')
      btn.click()
      const deadline = performance.now() + 5000
      while (performance.now() < deadline) {
        const anim = document.getAnimations().find(a => a.effect?.pseudoElement === '::view-transition-new(root)' && a.animationName === 'ic-theme-reveal')
        if (window.__icThemeTransition?.active === true && window.__icThemeTransition?.lastTo === 'light' && anim && typeof anim.currentTime === 'number') break
        await new Promise(r => requestAnimationFrame(r))
      }
      const firstActiveBeforeSecond = window.__icThemeTransition?.active === true
      const firstToBeforeSecond = window.__icThemeTransition?.lastTo || ''
      btn.click()
      return {
        firstActiveBeforeSecond,
        firstToBeforeSecond,
        secondToAfterClick: window.__icThemeTransition?.lastTo || '',
      }
    })()`)
    assert.equal(reentryTrigger.firstActiveBeforeSecond, true, 'first transition must still be active when second click re-enters')
    assert.equal(reentryTrigger.firstToBeforeSecond, 'light')
    assert.equal(reentryTrigger.secondToAfterClick, 'dark')
    await wait("document.documentElement.dataset.theme === 'dark' && window.__icThemeTransition?.active === false && !document.documentElement.dataset.themeTransition", 'reentry second transition settled')
    const reentryFinal = await evaluate("({ theme: document.documentElement.dataset.theme, telemetry: { ...window.__icThemeTransition } })")
    assert.equal(reentryFinal.theme, 'dark')
    assert.equal(reentryFinal.telemetry.lastTo, 'dark')
    assert.equal(reentryFinal.telemetry.active, false)
    report.checks.interactive = { vtSkipElapsedMs, vtSkipProbe: vtSkip, reentryTrigger, reentryFinal }

    // 6. Reduced-motion: instant switch (0ms, zero veil, theme still commits & persists)
    await send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-motion', value: 'reduce' },
        { name: 'prefers-color-scheme', value: 'light' },
      ],
    })
    await wait("matchMedia('(prefers-reduced-motion: reduce)').matches", 'reduced motion emulated')
    await evaluate("document.querySelector('[data-testid=topbar-theme]').click()")
    await wait("document.documentElement.dataset.theme === 'light'", 'reduced motion instant switch')
    const reducedState = await evaluate("({ theme: document.documentElement.dataset.theme, stored: localStorage.getItem('infinite-code:theme'), telemetry: { ...window.__icThemeTransition }, veil: Boolean(document.querySelector('[data-testid=theme-transition-veil]')) })")
    assert.equal(reducedState.theme, 'light')
    assert.equal(reducedState.stored, 'light')
    assert.equal(reducedState.telemetry.lastMode, 'reduced')
    assert.equal(reducedState.telemetry.lastDurationMs, 0)
    assert.equal(reducedState.telemetry.lastFeatherPx, 0)
    assert.equal(reducedState.veil, false)
    report.checks.reducedMotion = reducedState

    // Restore normal motion for mobile 390x844 captures
    await send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-motion', value: 'no-preference' },
        { name: 'prefers-color-scheme', value: 'light' },
      ],
    })
    await wait("!matchMedia('(prefers-reduced-motion: reduce)').matches", 'motion restored')

    // 7. Mobile 390x844 View Transitions: light -> dark & dark -> light
    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await size(390, 844, true)
    await wait("innerWidth === 390 && Boolean(document.querySelector('[data-testid=topbar-more]'))", 'mobile 390 ready')
    await waitCssSettled(evaluate, '.ic-topbar', { label: 'mobile 390 topbar settled' })

    await evaluate("document.querySelector('[data-testid=topbar-more]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topbar-tools].is-open'))", 'mobile tray open')
    await waitCssSettled(evaluate, '[data-testid=topbar-tools]', { label: 'mobile tray enter settled 1' })
    report.checks.mobileLightToDark = await captureViewTransitionSequence({
      prefix: '04-mobile-light-to-dark',
      triggerExpr: "document.querySelector('[data-testid=topbar-theme]').click()",
      expectedTo: 'dark',
    })

    await evaluate("document.querySelector('[data-testid=topbar-more]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topbar-tools].is-open'))", 'mobile tray open 2')
    await waitCssSettled(evaluate, '[data-testid=topbar-tools]', { label: 'mobile tray enter settled 2' })
    report.checks.mobileDarkToLight = await captureViewTransitionSequence({
      prefix: '05-mobile-dark-to-light',
      triggerExpr: "document.querySelector('[data-testid=topbar-theme]').click()",
      expectedTo: 'light',
    })

    if (evidence) {
      writeFileSync(join(evidence, 'measurements.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } finally {
    unwatch()
    page?.close()
    await Promise.all([stop(browser?.proc), stop(kernel?.proc)])
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    removeTempRoot(root)
  }
})
