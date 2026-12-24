// @tier render @area todos topics cards board shell knowledge
// #149 Global UI polish & motion verification:
// - Lamp-switch light/dark View Transitions + forced non-VT fallback veil + reduced-motion
// - Send button tactile press/rebound under CDP trusted mouse/keyboard/touch & real form submission
// - Four-lane proportional ProgressRing synced with BoardSummary
// - 20 WishRun Orbital inline SVG icons
// - Daily achievements: 1st / 10th / every 100th milestones, Web Locks + lease-lock cross-tab mutex,
//   2-page real Chromium race test, 4.2s auto-close, Esc dismiss, fireworks DOM/rAF cleanup
// - First-open welcome-back transition (non-blocking, skippable, once-only)
// - Thinking/building motion & full enter/exit closing-state transitions across drawer/modals/popovers + ProjectModal Esc dirty guard
// - Full 20-color Tide blue palette replacing Pine (parsed per-token assertions + light/dark workbench/drawer/settings)
// - Sidebar topic tree index strip (>= 44px mobile touch rows & controls, zero overflow, Moon + Tide × light/dark)
// - Tone UI skill installation & zero-dep / no-Tailwind boundaries
// Set IC_K149_EVIDENCE=1 to write screenshots + measurements.json to evidence/k149-ui-polish/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { boardLaneCounts, computeProgressRingSegments } from '../frontend/src/lib/board-view.js'
import {
  ACHIEVEMENT_LOCK_KEY,
  ACHIEVEMENT_STORAGE_KEY,
  cardCompletionDay,
  createGlobalCompletionObserver,
  crossedMilestones,
  isAchievementMilestone,
  localDayKey,
  recordDailyCompletions,
  recordDailyCompletionsAtomic,
  selectAchievementCopy,
} from '../frontend/src/lib/achievements.js'
import { maxRevealRadius, runThemeTransition } from '../frontend/src/lib/theme-transition.js'
import { WELCOME_STORAGE_KEY, shouldPlayWelcome } from '../frontend/src/lib/welcome-gate.js'
import { buildPaletteCommands, filterPaletteCommands } from '../frontend/src/lib/command-palette.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { effectiveTokens, parseTokens, toRgb } from './helpers/k49-palette-contrast.mjs'
import {
  fetchBounded,
  findChromium,
  freePorts,
  killOnAbort,
  launchChromium,
  openPage,
  renderTest,
  rpc,
  startKernel,
  stop,
  waitFor,
} from './helpers/real-render.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'
import { armInPageObserver, reopenMidExit, settleFrames, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    map,
  }
}

// A separate foreground instance of the same fireworks engine provides the two
// checkpoints. It never touches either workbench's canvas, stats or storage.
async function observeFrozenWaves(winner, loser, signal) {
  const control = `<script type="module">${read('frontend/src/lib/fireworks.js')}
    launchFireworks({ tier: 'first', reduced: false })
  </script>`
  await loser.evaluate(`(() => {
    const frame = document.createElement('iframe')
    frame.id = 'wave-control'
    frame.style.cssText = 'position:fixed;inset:0;width:1px;height:1px;pointer-events:none;border:0'
    frame.srcdoc = ${JSON.stringify(control)}
    document.body.append(frame)
  })()`)
  try {
    const snapshots = []
    for (const wave of [2, 3]) {
      await waitUntil(() => loser.evaluate(`(() => {
        const ref = document.getElementById('wave-control').contentWindow
        const fw = ref.__icFireworks
        return !ref.document.hidden && fw?.launches === 1 && fw.peak > 0 && fw.pendingWaves <= ${3 - wave}
      })()`), { label: `foreground fireworks wave ${wave}`, signal })
      snapshots.push(await winner.evaluate('({ hidden: document.hidden, ...window.__icFireworks })'))
    }
    return snapshots
  } finally {
    await loser.evaluate("document.getElementById('wave-control').remove()")
  }
}

test('#149 ProgressRing: proportional unfinished-lane segments, empty/all-done states, single-lane solid fill, and paginated done counts', () => {
  const empty = computeProgressRingSegments({ counts: { todo: 0, active: 0, review: 0, done: 0, total: 0 } })
  assert.equal(empty.total, 0)
  assert.equal(empty.state, 'empty')
  assert.ok(empty.segments.every(s => s.count === 0 && s.length === 0))

  const allDone = computeProgressRingSegments({ counts: { todo: 0, active: 0, review: 0, done: 5, total: 5 } })
  assert.equal(allDone.total, 0, '#171 excludes done from ring denominator')
  assert.equal(allDone.done, 5)
  assert.equal(allDone.state, 'all-done')
  assert.equal(allDone.segments.some(s => s.id === 'done'), false)
  assert.ok(allDone.segments.every(s => s.count === 0 && s.length === 0))

  const singleActive = computeProgressRingSegments({ counts: { todo: 0, active: 3, review: 0, done: 20, total: 23 } })
  const activeSeg = singleActive.segments.find(s => s.id === 'active')
  assert.equal(activeSeg.pct, 100)
  assert.equal(activeSeg.length, 100, 'single non-zero unfinished lane fills full 100% without optical gap')

  const mixed = computeProgressRingSegments({ counts: { todo: 2, active: 1, review: 1, done: 6, total: 10 } })
  assert.equal(mixed.total, 4)
  assert.equal(mixed.done, 6)
  assert.deepEqual(
    mixed.segments.map(s => [s.id, s.count, s.pct]),
    [['active', 1, 25], ['review', 1, 25], ['todo', 2, 50]],
  )
  assert.equal(mixed.segments[0].start, 0)
  assert.equal(mixed.segments[1].start, 25)
  assert.equal(mixed.segments[2].start, 50)
  assert.ok(mixed.segments.every(s => s.length > 0 && s.length < s.rawPct), 'multi-lane ring inserts subtle optical gaps')

  const todos = [
    { id: 't1', phase: 'todo' },
    { id: 't2', phase: 'queued' },
    { id: 't3', phase: 'confirm' },
    { id: 'a1', phase: 'building' },
    { id: 'a2', phase: 'reviewing' },
    { id: 'r1', phase: 'review' },
    { id: 'r2', phase: 'failed' },
    { id: 'd1', phase: 'done' },
  ]
  const paged = boardLaneCounts({ todos, progress: { done: 25, total: 32 }, filtered: false })
  assert.deepEqual(paged, { todo: 3, active: 2, review: 2, done: 25, total: 32 })
  const filtered = boardLaneCounts({ todos, progress: { done: 25, total: 32 }, filtered: true })
  assert.deepEqual(filtered, { todo: 3, active: 2, review: 2, done: 1, total: 8 })
})

test('#149 Achievements: milestones, batch jumps, reload dedup, local day reset, zh/en copy, Web Locks & lease-lock serialization', async () => {
  assert.equal(isAchievementMilestone(0), false)
  assert.equal(isAchievementMilestone(1), true)
  assert.equal(isAchievementMilestone(2), false)
  assert.equal(isAchievementMilestone(10), true)
  assert.equal(isAchievementMilestone(50), false)
  assert.equal(isAchievementMilestone(100), true)
  assert.equal(isAchievementMilestone(200), true)
  assert.equal(isAchievementMilestone(300), true)
  assert.deepEqual(crossedMilestones(0, 1), [1])
  assert.deepEqual(crossedMilestones(0, 3), [1])
  assert.deepEqual(crossedMilestones(8, 12), [10])
  assert.deepEqual(crossedMilestones(99, 102), [100])
  assert.deepEqual(crossedMilestones(195, 305), [200, 300])

  const store = memoryStorage()
  const day1 = new Date(2026, 11, 16, 10, 0, 0).getTime()
  const day2 = new Date(2026, 11, 17, 9, 0, 0).getTime()

  const r1 = recordDailyCompletions([{ id: 'c1', title: '首张任务', updatedAt: 100 }], { storage: store, now: day1 })
  assert.equal(r1.count, 1)
  assert.equal(r1.milestone, 1)
  assert.equal(r1.tier, 'first')

  const dup = recordDailyCompletions([{ id: 'c1', title: '首张任务', updatedAt: 100 }], { storage: store, now: day1 })
  assert.equal(dup.added, 0)
  assert.equal(dup.count, 1)
  assert.equal(dup.milestone, null)

  const batchMid = Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 2}`, title: `任务 ${i + 2}`, updatedAt: 200 + i }))
  const rMid = recordDailyCompletions(batchMid, { storage: store, now: day1 })
  assert.equal(rMid.count, 9)
  assert.equal(rMid.milestone, null)

  const r10 = recordDailyCompletions([{ id: 'c10', title: '第十张', updatedAt: 300 }], { storage: store, now: day1 })
  assert.equal(r10.count, 10)
  assert.equal(r10.milestone, 10)
  assert.equal(r10.tier, 'ten')

  const seed99 = JSON.parse(store.getItem(ACHIEVEMENT_STORAGE_KEY))
  seed99.count = 99
  store.setItem(ACHIEVEMENT_STORAGE_KEY, JSON.stringify(seed99))
  const r100 = recordDailyCompletions([{ id: 'c100', title: '百卡达成', updatedAt: 400 }], { storage: store, now: day1 })
  assert.equal(r100.count, 100)
  assert.equal(r100.milestone, 100)
  assert.equal(r100.tier, 'century')

  assert.notEqual(localDayKey(day1), localDayKey(day2))
  const rNextDay = recordDailyCompletions([{ id: 'n1', title: '新一天首张', updatedAt: 500 }], { storage: store, now: day2 })
  assert.equal(rNextDay.count, 1)
  assert.equal(rNextDay.milestone, 1)

  // Cross-midnight reconnect attribution: a card completed at 23:59:50 on day1 synced at 00:00:05 on day2
  // belongs strictly to day1 (never pollutes day2 or misfires day2's "first win" celebration).
  const beforeMidnight = new Date(2026, 11, 16, 23, 59, 50).getTime()
  const afterMidnight = new Date(2026, 11, 17, 0, 0, 5).getTime()
  const firstOnDay2 = new Date(2026, 11, 17, 0, 1, 10).getTime()
  assert.equal(cardCompletionDay({ id: 'mid-1', laneEnteredAt: beforeMidnight }, afterMidnight), localDayKey(beforeMidnight))
  const midStore = memoryStorage()
  const lateSync = recordDailyCompletions(
    [{ id: 'mid-1', title: '午夜前完成卡', laneEnteredAt: beforeMidnight, updatedAt: beforeMidnight }],
    { storage: midStore, now: afterMidnight },
  )
  assert.equal(lateSync.added, 0, 'yesterday completion must not count into today after midnight reconnect')
  assert.equal(lateSync.count, 0)
  assert.equal(lateSync.milestone, null)
  const mixedSync = recordDailyCompletions([
    { id: 'mid-1', title: '午夜前完成卡', laneEnteredAt: beforeMidnight, updatedAt: beforeMidnight },
    { id: 'mid-2', title: '次日首张真实完成', laneEnteredAt: firstOnDay2, updatedAt: firstOnDay2 },
  ], { storage: midStore, now: firstOnDay2 })
  assert.equal(mixedSync.added, 1)
  assert.equal(mixedSync.count, 1)
  assert.equal(mixedSync.milestone, 1)
  assert.equal(mixedSync.card.id, 'mid-2')

  // Atomic Web Locks serialization + lease-lock fallback serialization (locks: null)
  const webLockStore = memoryStorage()
  let lockChain = Promise.resolve()
  const mockLocks = {
    request(_name, _opts, cb) {
      const run = lockChain.then(() => cb())
      lockChain = run.catch(() => {})
      return run
    },
  }
  const [a1, a2] = await Promise.all([
    recordDailyCompletionsAtomic([{ id: 'same-1', title: '并发同卡', updatedAt: 1 }], { storage: webLockStore, locks: mockLocks, now: day1 }),
    recordDailyCompletionsAtomic([{ id: 'same-1', title: '并发同卡', updatedAt: 1 }], { storage: webLockStore, locks: mockLocks, now: day1 }),
  ])
  assert.equal([a1.milestone, a2.milestone].filter(Boolean).length, 1, 'same completion key claims milestone once under Web Locks')
  assert.equal(JSON.parse(webLockStore.getItem(ACHIEVEMENT_STORAGE_KEY)).count, 1)

  const fallbackStore = memoryStorage()
  const [f1, f2] = await Promise.all([
    recordDailyCompletionsAtomic([{ id: 'fb-1', title: '降级锁卡 A', updatedAt: 10 }], { storage: fallbackStore, locks: null, now: day1 }),
    recordDailyCompletionsAtomic([{ id: 'fb-2', title: '降级锁卡 B', updatedAt: 11 }], { storage: fallbackStore, locks: null, now: day1 }),
  ])
  assert.equal([f1.milestone, f2.milestone].filter(Boolean).length, 1)
  assert.equal(JSON.parse(fallbackStore.getItem(ACHIEVEMENT_STORAGE_KEY)).count, 2, 'lease-lock fallback keeps both distinct counts')

  // Lease-lock timeout marks bestEffort and preserves existing peer keys via monotonic merge
  const busyStore = memoryStorage()
  busyStore.setItem(ACHIEVEMENT_LOCK_KEY, JSON.stringify({ owner: 'peer-held', expiresAt: Date.now() + 60000 }))
  recordDailyCompletions([{ id: 'peer-1', title: '他页已完成', updatedAt: 50 }], { storage: busyStore, now: day1 })
  const timeoutRes = await recordDailyCompletionsAtomic([{ id: 'local-2', title: '超时合并卡', updatedAt: 51 }], { storage: busyStore, locks: null, now: day1 })
  assert.equal(timeoutRes.bestEffort, true)
  const mergedRec = JSON.parse(busyStore.getItem(ACHIEVEMENT_STORAGE_KEY))
  assert.equal(mergedRec.count, 2)
  assert.ok(mergedRec.seenKeys.includes('done:peer-1:50') && mergedRec.seenKeys.includes('done:local-2:51'))

  // View-independent global completion observer (decoupled from boardScope / pagination)
  const obs = createGlobalCompletionObserver()
  obs.seedBaseline([
    { id: 'hist-1', phase: 'done', laneEnteredAt: 1000, updatedAt: 1000 },
    { id: 'hist-2', phase: 'done', laneEnteredAt: 2000, updatedAt: 2000 },
  ], { hasMore: true })
  assert.deepEqual(obs.reconcileGlobalDone([
    { id: 'hist-1', phase: 'done', laneEnteredAt: 1000, updatedAt: 1000 },
    { id: 'ancient-0', phase: 'done', laneEnteredAt: 500, updatedAt: 500 },
  ]), [], 'historical & pre-baseline done cards never trigger')
  const live1 = obs.observeLiveEvent({
    type: 'core.todo.completed',
    data: { todo: { id: 'projA-1', title: '跨项目卡 A', phase: 'done', laneEnteredAt: 3000, updatedAt: 3000 } },
  })
  assert.equal(live1.length, 1)
  assert.equal(obs.observeLiveEvent({
    type: 'core.todo.completed',
    data: { todo: { id: 'projA-1', title: '跨项目卡 A', phase: 'done', laneEnteredAt: 3000, updatedAt: 3000 } },
  }).length, 0, 'duplicate live event deduped')
  assert.equal(obs.reconcileGlobalDone([
    { id: 'projA-1', title: '跨项目卡 A', phase: 'done', laneEnteredAt: 3000, updatedAt: 3000 },
    { id: 'projB-2', title: '补齐卡 B', phase: 'done', laneEnteredAt: 4000, updatedAt: 4000 },
  ]).map(c => c.id).join(','), 'projB-2', 'reconcile catches unseen done card without duplicating SSE-seen card')
  assert.equal(obs.observeLiveEvent({
    type: 'core.todo.merged',
    data: { todo: { id: 'projC-3', title: '合入卡 C', phase: 'done', laneEnteredAt: 5000, updatedAt: 5000 } },
  }).length, 1, 'core.todo.merged also triggers live observation')

  // Bilingual zh/en copy for all tiers
  for (const m of [1, 10, 100]) {
    const zhCopy = selectAchievementCopy(m, { day: '2026-12-16', cardTitle: 'Demo' })
    assert.ok(zhCopy.badge && zhCopy.title && zhCopy.quote && zhCopy.cardMeta)
  }
  const localeStore = memoryStorage()
  writeLocale('en', localeStore)
  try {
    for (const m of [1, 10, 200]) {
      const enCopy = selectAchievementCopy(m, { day: '2026-12-16', cardTitle: 'Demo' })
      assert.ok(enCopy.badge && enCopy.title && enCopy.quote)
      assert.doesNotMatch(enCopy.badge + enCopy.title + enCopy.quote, /\p{Script=Han}/u)
    }
  } finally {
    writeLocale('zh', localeStore)
  }
})

test('#149 WelcomeTransition gate: plays once per browser/session, skips under reduced motion, honors ?welcome=0/1', () => {
  const local = memoryStorage()
  const sess = memoryStorage()
  assert.equal(shouldPlayWelcome({ storage: local, session: sess, search: '', reduced: false }), true)
  assert.equal(local.getItem(WELCOME_STORAGE_KEY), '1')
  assert.equal(sess.getItem(WELCOME_STORAGE_KEY), '1')
  assert.equal(shouldPlayWelcome({ storage: local, session: sess, search: '', reduced: false }), false, 'reload must not replay')
  assert.equal(shouldPlayWelcome({ storage: local, session: sess, search: '?welcome=1', reduced: false }), true, 'test hook forces replay')
  assert.equal(shouldPlayWelcome({ storage: memoryStorage(), session: memoryStorage(), search: '?welcome=0', reduced: false }), false)
  assert.equal(shouldPlayWelcome({ storage: memoryStorage(), session: memoryStorage(), search: '', reduced: true }), false)
  assert.equal(shouldPlayWelcome({ storage: memoryStorage(), session: memoryStorage(), search: '?welcome=1', reduced: true }), false)
})

test('#149 ThemeTransition math & instant short-circuit without DOM', () => {
  assert.equal(maxRevealRadius({ x: 0, y: 0 }, 300, 400), 500)
  assert.equal(maxRevealRadius({ x: 1400, y: 26 }, 1440, 900), Math.ceil(Math.hypot(1400, 874)))
  let committed = 0
  const res = runThemeTransition({
    prevResolved: 'light',
    nextResolved: 'dark',
    applyAndCommit: () => { committed += 1; return { pref: 'dark', resolved: 'dark' } },
  })
  assert.equal(committed, 1)
  assert.equal(res.resolved, 'dark')
})

test('#149 WishRun Orbital Icons: 20 inline SVG components share uniform 20x20 rounded grammar, zero hardcoded colors, zero AI Sparkles/Wand2 clichés', async t => {
  const frontendDir = join(ROOT, 'frontend')
  if (!existsSync(join(frontendDir, 'node_modules/esbuild'))) {
    t.skip('frontend/node_modules not installed')
    return
  }
  const esbuild = createRequire(join(frontendDir, 'package.json'))('esbuild')
  const tmp = makeTempRoot('ic-k149-icons-')
  try {
    const outfile = join(tmp, 'icons.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import { BRAND_ICON_REGISTRY } from './src/components/Icons.jsx'",
          'export const rendered = Object.fromEntries(Object.entries(BRAND_ICON_REGISTRY).map(([k, C]) => [k, renderToStaticMarkup(React.createElement(C, { size: 16 }))]))',
          'export const labeled = renderToStaticMarkup(React.createElement(BRAND_ICON_REGISTRY.board, { size: 16, label: "Board" }))',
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
    const { rendered, labeled } = createRequire(import.meta.url)(outfile)
    const names = Object.keys(rendered)
    assert.ok(names.length >= 18, `expected >= 18 brand icons, got ${names.length}`)
    for (const [name, svg] of Object.entries(rendered)) {
      assert.match(svg, /^<svg[^>]*viewBox="0 0 20 20"/, `${name} viewBox`)
      assert.match(svg, /stroke="currentColor"/, `${name} uses currentColor`)
      assert.match(svg, /stroke-linecap="round"/, `${name} rounded linecap`)
      assert.match(svg, /aria-hidden="true"/, `${name} decorative aria-hidden`)
      assert.match(svg, new RegExp(`data-brand-icon="${name}"`), `${name} data attribute`)
      assert.doesNotMatch(svg, /#[0-9a-f]{3,8}|rgba?\(/i, `${name} zero hardcoded color literals`)
    }
    assert.match(labeled, /role="img"/)
    assert.match(labeled, /aria-label="Board"/)
    assert.doesNotMatch(labeled, /aria-hidden/)
  } finally {
    removeTempRoot(tmp)
  }

  for (const rel of ['AgentsView.jsx', 'CommandPalette.jsx', 'DocsMemoriesView.jsx', 'MemorySettings.jsx', 'QuotaView.jsx']) {
    const src = read(`frontend/src/components/${rel}`)
    assert.doesNotMatch(src, /\b(?:Sparkles|Wand2)\b/, `${rel} must replace cliché AI icon with WishRun OrbitSparkIcon`)
  }
})

test('#149 Tide palette (all 20 exact hexes parsed per token) & Tone UI skill boundaries', () => {
  const cmds = buildPaletteCommands({ palette: 'moon' })
  assert.ok(filterPaletteCommands(cmds, '晴蓝').some(c => c.id === 'palette:tide'))
  assert.ok(filterPaletteCommands(cmds, 'tide').some(c => c.id === 'palette:tide'))
  assert.ok(filterPaletteCommands(cmds, '蓝').some(c => c.id === 'palette:tide'))

  const parsed = parseTokens(read('frontend/src/styles/tokens.css'))
  const light = parsed.palettes.tide.light.decls
  const dark = parsed.palettes.tide.dark.decls

  // Exact semantic token bindings for all 10 Tide light colors
  assert.equal(light['surface-base'].toLowerCase(), '#fffefb')
  assert.equal(light['surface-panel'].toLowerCase(), '#f5f4f1')
  assert.equal(light['border-default'].toLowerCase(), '#cccbc8')
  assert.equal(light['accent-soft'].toLowerCase(), '#d4eaf7')
  assert.equal(light['border-empty'].toLowerCase(), '#b6ccd8')
  assert.equal(light['status-todo'].toLowerCase(), '#3b3c3d')
  assert.equal(light['accent-border'].toLowerCase(), '#71c4ef')
  assert.equal(light['accent-block'].toLowerCase(), '#00668c')
  assert.equal(light['text-primary'].toLowerCase(), '#1d1c1c')
  assert.equal(light['text-secondary'].toLowerCase(), '#313d44')

  const lightValues = new Set(Object.values(light).map(v => v.toLowerCase()))
  for (const hex of ['#d4eaf7', '#b6ccd8', '#3b3c3d', '#71c4ef', '#00668c', '#1d1c1c', '#313d44', '#fffefb', '#f5f4f1', '#cccbc8']) {
    assert.ok(lightValues.has(hex), `parsed Tide light block maps ${hex}`)
  }

  // Exact semantic token bindings for all 10 Tide dark colors (including #ffffff and #e1ffff)
  assert.equal(dark['surface-base'].toLowerCase(), '#1e1e1e')
  assert.equal(dark['surface-panel'].toLowerCase(), '#2d2d2d')
  assert.equal(dark['border-default'].toLowerCase(), '#454545')
  assert.equal(dark['accent-block'].toLowerCase(), '#0085ff')
  assert.equal(dark['text-accent'].toLowerCase(), '#69b4ff')
  assert.equal(dark['accent-block-active'].toLowerCase(), '#e0ffff')
  assert.equal(dark['accent-border'].toLowerCase(), '#006fff')
  assert.equal(dark['text-accent-large'].toLowerCase(), '#e1ffff')
  assert.equal(dark['text-primary'].toLowerCase(), '#ffffff')
  assert.equal(dark['text-heading'].toLowerCase(), '#ffffff')
  assert.equal(dark['text-secondary'].toLowerCase(), '#9e9e9e')

  const darkValues = new Set(Object.values(dark).map(v => v.toLowerCase()))
  for (const hex of ['#0085ff', '#69b4ff', '#e0ffff', '#006fff', '#e1ffff', '#ffffff', '#9e9e9e', '#1e1e1e', '#2d2d2d', '#454545']) {
    assert.ok(darkValues.has(hex), `parsed Tide dark block maps ${hex}`)
  }

  // Full Tide dark/light control, badge & hover surface contrast matrix (zero pairs below 4.5:1)
  const over = (fg, bg) => fg.rgb.map((c, i) => c * fg.a + bg[i] * (1 - fg.a))
  const lum = rgb => {
    const [r, g, b] = rgb.map(c => c / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const cr = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
  const tideDarkEff = effectiveTokens(parsed, 'tide', 'dark')
  const tideDarkPage = toRgb(tideDarkEff['surface-base']).rgb
  for (const [fg, bg] of [
    ['text-secondary', 'surface-control'],
    ['text-secondary', 'surface-row'],
    ['text-secondary', 'surface-raised'],
    ['text-secondary', 'surface-control-hover'],
    ['text-accent', 'surface-control-hover'],
    ['text-primary', 'surface-control-hover'],
    ['text-secondary', 'action-secondary'],
    ['text-secondary', 'action-secondary-hover'],
    ['text-accent', 'action-secondary-hover'],
    ['text-primary', 'action-secondary-hover'],
  ]) {
    const bgRgb = over(toRgb(tideDarkEff[bg]), tideDarkPage)
    const fgRgb = over(toRgb(tideDarkEff[fg]), bgRgb)
    const ratio = cr(fgRgb, bgRgb)
    assert.ok(ratio >= 4.5, `Tide dark ${fg}(${tideDarkEff[fg]}) on ${bg}(${tideDarkEff[bg]}) = ${ratio.toFixed(2)} < 4.5`)
  }

  // Tone UI skill installed cleanly with zero runtime npm deps or Tailwind migration
  for (const f of [
    '.agents/skills/tone-ui/SKILL.md',
    '.agents/skills/tone-ui/LICENSE',
    '.agents/skills/tone-ui/scripts/tone.mjs',
    '.agents/skills/tone-ui/references/start.md',
    '.agents/skills/tone-ui/references/audit-rules.json',
  ]) {
    assert.ok(existsSync(join(ROOT, f)), `Tone UI skill file present: ${f}`)
  }
  const rootPkg = JSON.parse(read('package.json'))
  assert.equal(rootPkg.dependencies, undefined)
  const webPkg = JSON.parse(read('frontend/package.json'))
  assert.equal(webPkg.dependencies.tailwindcss, undefined)
  assert.equal(webPkg.devDependencies?.tailwindcss, undefined)
})

const binary = findChromium()
const evidence = process.env.IC_K149_EVIDENCE === '1' && evidenceOut('k149-ui-polish')
const sharedEvidenceReport = { browser: '', checks: {} }

const SAMPLE_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

function seedWorkbench(dataDir, rootDir) {
  const atlasDir = join(rootDir, 'atlas-repo')
  mkdirSync(atlasDir, { recursive: true })
  writeFileSync(join(atlasDir, 'README.md'), '# 星图工坊\n\n虚构演示项目文档，用于验证文件预览抽屉进退场过渡。\n')
  writeFileSync(join(atlasDir, 'badge.png'), SAMPLE_PNG_1X1)

  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: '星图工坊', repoPath: atlasDir, autoDispatch: false })
    db.createProject({ id: 'aurora', name: '极光观测', autoDispatch: false })
    const now = Date.now()
    db.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now + 2000, 'atlas')
    db.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now - 2000, 'aurora')

    const t1 = db.createTopic({ id: 'tp-pin', projectId: 'atlas', title: '置顶：全站交互打磨清单', autopilot: true })
    db.setTopicPinned(t1.id, true)
    db.createTopic({ id: 'tp-run', projectId: 'atlas', title: '轨道动效与帧率调优', autopilot: true })
    db.createTopic({ id: 'tp-wait', projectId: 'atlas', title: '配色对比度拍板确认', autopilot: false })
    db.updateTopic('tp-wait', { waiting: { question: '确认蓝调暗色按钮对比度？' } })
    db.createTopic({ id: 'tp-norm', projectId: 'aurora', title: '移动端抽屉触控核验', autopilot: false })
    db.createTopic({ id: 'tp-unassigned', projectId: '', title: '未归属：待整理视觉灵感', autopilot: false })
    const tArch = db.createTopic({ id: 'tp-arch', projectId: 'atlas', title: '早期旧版风格归档', autopilot: false })
    db.setTopicArchived(tArch.id, true)

    db.createTodo({ id: 'td-todo-1', projectId: 'atlas', topicId: 'tp-pin', title: '梳理暗色边框层级', phase: 'todo' })
    db.createTodo({ id: 'td-todo-2', projectId: 'atlas', topicId: 'tp-pin', title: '核对键盘焦点可达性', phase: 'queued' })
    const buildCard = db.createTodo({ id: 'td-build-1', projectId: 'atlas', topicId: 'tp-run', title: '实现星环进度环与按压反馈', phase: 'building' })
    db.createTodo({ id: 'td-review-1', projectId: 'atlas', topicId: 'tp-wait', title: '审查树状索引条几何对齐', phase: 'review' })
    db.createTodo({ id: 'td-scope-a', projectId: 'atlas', topicId: 'tp-pin', title: '跨项目视图完成验证 A', kind: 'research', phase: 'review' })
    db.createTodo({ id: 'td-scope-b', projectId: 'aurora', topicId: 'tp-norm', title: '首载跨项目完成验证 B', kind: 'research', phase: 'review' })
    db.createTodo({ id: 'td-done-1', projectId: 'atlas', topicId: 'tp-pin', title: '接入 Tone UI 静态规则对照', phase: 'done' })
    db.createTodo({ id: 'td-done-2', projectId: 'atlas', topicId: 'tp-pin', title: '完成双语词条与色阶校准', phase: 'done' })
    db.createTodo({ id: 'td-done-3', projectId: 'aurora', topicId: 'tp-norm', title: '验证移动端 390 视口无溢出', phase: 'done' })

    db.saveDocument({
      id: 'doc-ui-spec',
      projectId: 'atlas',
      title: '视觉规范核对文档',
      kind: 'note',
      content: '![轨道徽章](./badge.png)\n\n查看示例文件：[README.md](./README.md)\n',
    })
    return { buildCardId: buildCard.id }
  } finally {
    db.close()
  }
}

renderTest('#149 真渲染：欢迎过渡、四态圆环、图标、CDP真实按压、全站弹层进退场、晴蓝双色、44px移动话题树、降级渐变、后台烟花冻结与全局解耦跨页签成就', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120000,
}, async (signal, t) => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k149-render-')
  const dataDir = join(root, 'data')
  let kernel, browser, page, page2
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const { buildCardId } = seedWorkbench(dataDir, root)
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    const dbLive = openCoreDb({ dataDir })
    try {
      dbLive.updateTodo(buildCardId, { phase: 'building' })
      dbLive.updateTopic('tp-run', { running: true })
    } finally {
      dbLive.close()
    }
    browser = await launchChromium({
      binary,
      debugPort,
      userDataDir: join(root, 'chrome'),
      extraArgs: ['--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2'],
    })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    const wait = expr => waitUntil(() => evaluate(expr), { label: expr, timeoutMs: 25_000, signal })
    sharedEvidenceReport.browser = (await send('Browser.getVersion')).product

    const size = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile: width <= 860, deviceScaleFactor: 1,
    })
    const snap = async name => {
      if (!evidence) return
      mkdirSync(evidence, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const key = async (k, code = k, vk = 27) => {
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk })
      }
    }
    const centerOf = sel => evaluate(`(() => {
      const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }
    })()`)
    const setTextarea = text => evaluate(`(() => {
      const ta = document.querySelector('[data-testid=chat-composer-input]')
      ta.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, ${JSON.stringify(text)})
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    // Watch for closing intermediate state (data-presence="closing" + computed animationName + display + inert + retained text) before unmount.
    const armClosingProbe = (selector, textSelector = '') => evaluate(`(() => {
      window.__closingProbe = null
      const check = () => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return false
        const closing = el.dataset.presence === 'closing' || el.classList.contains('is-closing')
        if (!closing) return false
        const cs = getComputedStyle(el)
        window.__closingProbe = {
          presence: el.dataset.presence || '',
          animationName: cs.animationName,
          display: cs.display,
          inert: el.hasAttribute('inert') || Boolean(el.closest('[inert]')),
          retainedText: ${JSON.stringify(textSelector)} ? (el.querySelector(${JSON.stringify(textSelector)})?.textContent || '') : '',
        }
        return true
      }
      if (check()) return
      const mo = new MutationObserver(() => { if (check()) mo.disconnect() })
      mo.observe(document.body, { attributes: true, subtree: true, childList: true, attributeFilter: ['class', 'data-presence', 'inert'] })
      window.__closingProbeMo = mo
    })()`)

    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await size(1440, 900)
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.setItem('infinite-code:board-scope', 'project')`,
    })

    // 1. First open: Welcome back transition (non-blocking, skippable, once per browser/session)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light` })
    await wait("Boolean(document.querySelector('[data-testid=welcome-transition]') && document.querySelector('[data-testid=board-tab]'))")
    const welcomeCheck = await evaluate(`(() => {
      const ov = document.querySelector('[data-testid=welcome-transition]')
      const tab = document.querySelector('[data-testid=board-tab]')
      const r = tab.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return {
        pointerEvents: getComputedStyle(ov).pointerEvents,
        tabReachableUnderOverlay: tab.contains(hit),
        seenStored: localStorage.getItem('${WELCOME_STORAGE_KEY}'),
      }
    })()`)
    assert.equal(welcomeCheck.pointerEvents, 'none')
    assert.equal(welcomeCheck.tabReachableUnderOverlay, true)
    assert.equal(welcomeCheck.seenStored, '1')
    await snap('01-welcome-desktop-light')
    await evaluate("document.querySelector('[data-testid=welcome-skip]')?.click()")
    await wait("!document.querySelector('[data-testid=welcome-transition]')")
    sharedEvidenceReport.checks.welcome = welcomeCheck

    // Reload without ?welcome=1 must NOT repeat welcome transition
    await send('Page.navigate', { url: `${kernel.base}/?theme=light` })
    await wait("Boolean(document.querySelector('[data-testid=board-progress-ring]') && document.querySelector('[data-testid=topic-row-tp-pin]') && window.__icWelcome)")
    await settleFrames(evaluate, 2)
    assert.equal(await evaluate("Boolean(document.querySelector('[data-testid=welcome-transition]'))"), false)

    // 2. ProgressRing unfinished-lane segments (#171 excludes done) + BoardSummary color sync + closing presence
    const tabPt = await centerOf('[data-testid=board-tab]')
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tabPt.x, y: tabPt.y })
    await wait("Boolean(document.querySelector('[data-testid=board-summary]'))")
    const ringSync = await evaluate(`(() => {
      const ring = document.querySelector('[data-testid=board-progress-ring]')
      const segs = Object.fromEntries([...ring.querySelectorAll('[data-segment]')].map(el => [
        el.dataset.segment,
        { count: Number(el.dataset.count), pct: Number(el.dataset.pct), stroke: getComputedStyle(el).stroke },
      ]))
      const dots = Object.fromEntries([...document.querySelectorAll('[data-summary-lane]')].map(el => [
        el.dataset.summaryLane,
        getComputedStyle(el.querySelector('.ic-summary-dot')).backgroundColor,
      ]))
      return { ariaLabel: ring.getAttribute('aria-label'), segs, dots }
    })()`)
    assert.ok(ringSync.ariaLabel.includes('待开始') && ringSync.ariaLabel.includes('执行中') && ringSync.ariaLabel.includes('待处理'))
    assert.equal(ringSync.segs.done, undefined, '#171 excludes done segment from ProgressRing')
    for (const lane of ['todo', 'active', 'review']) {
      assert.ok(ringSync.segs[lane].count > 0, `seed has non-zero ${lane}`)
      assert.equal(ringSync.segs[lane].stroke, ringSync.dots[lane])
    }
    await snap('02-progress-ring-summary-light')
    await armClosingProbe('[data-testid=board-summary]')
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
    await wait("!document.querySelector('[data-testid=board-summary]')")
    const summaryClose = await evaluate('window.__closingProbe')
    assert.equal(summaryClose?.presence, 'closing')
    assert.equal(summaryClose?.animationName, 'ic-pop-exit')
    assert.equal(summaryClose?.inert, true)
    sharedEvidenceReport.checks.progressRing = ringSync

    // 3. WishRun Orbital brand icons + Sidebar topic tree index strip (moon light) + thinking/building
    await evaluate("document.querySelector('[data-testid=topic-show-archived]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topic-row-tp-arch]'))")
    const treeAndIcons = await evaluate(`(() => {
      const icons = [...document.querySelectorAll('[data-brand-icon]')].map(el => ({
        name: el.dataset.brandIcon,
        viewBox: el.getAttribute('viewBox'),
        w: Math.round(el.getBoundingClientRect().width),
      }))
      const list = document.querySelector('[data-testid=topic-list]')
      const rows = [...list.querySelectorAll('.ic-topic-row')].map(el => ({
        id: el.dataset.testid,
        left: Math.round(el.getBoundingClientRect().left),
        active: el.classList.contains('active'),
        ariaCurrent: el.getAttribute('aria-current') || '',
      }))
      return {
        iconCount: icons.length,
        allViewBox20: icons.every(i => i.viewBox === '0 0 20 20'),
        rows,
        treeRailCount: list.querySelectorAll('[data-testid^="topic-tree-"], .ic-topic-tree-rail, .ic-topic-tree-node').length,
        listOverflowX: list.scrollWidth - list.clientWidth,
        docOverflowX: document.documentElement.scrollWidth - innerWidth,
      }
    })()`)
    assert.ok(treeAndIcons.iconCount >= 8)
    assert.equal(treeAndIcons.allViewBox20, true)
    assert.ok(treeAndIcons.rows.length >= 6)
    assert.equal(treeAndIcons.treeRailCount, 0, '#244 decorative topic tree rail removed')
    assert.equal(new Set(treeAndIcons.rows.map(r => r.left)).size, 1, 'flat rows share a single left guide')
    assert.equal(treeAndIcons.rows.filter(r => r.ariaCurrent === 'page').length, 1, 'exactly one active row has aria-current=page')
    assert.equal(treeAndIcons.listOverflowX, 0)
    assert.equal(treeAndIcons.docOverflowX, 0)
    await snap('03-desktop-moon-light-tree-icons')
    sharedEvidenceReport.checks.treeAndIcons = treeAndIcons

    // 3b. Select running topic -> upgraded thinking + building card
    await evaluate("document.querySelector('[data-testid=topic-row-tp-run]').click()")
    await wait("Boolean(document.querySelector('[data-testid=live-run-status].is-active')) && Boolean(document.querySelector('.ic-todo-card.has-fx'))")
    const thinkingAndBuild = await evaluate(`(() => {
      const status = document.querySelector('[data-testid=live-run-status]')
      const card = document.querySelector('.ic-todo-card.has-fx')
      return {
        thinkingText: status?.textContent?.trim() || '',
        hasOrbit: Boolean(status?.querySelector('.ic-thinking-orbit')),
        cadenceBars: status?.querySelectorAll('.ic-thinking-cadence span')?.length || 0,
        hasBuildingCard: Boolean(card),
        cardFxData: card?.dataset?.lane || '',
      }
    })()`)
    assert.equal(thinkingAndBuild.hasOrbit, true)
    assert.equal(thinkingAndBuild.cadenceBars, 3)
    assert.equal(thinkingAndBuild.hasBuildingCard, true)
    await snap('03b-thinking-building-light')
    sharedEvidenceReport.checks.thinkingAndBuild = thinkingAndBuild
    await evaluate("document.querySelector('[data-testid=topic-row-tp-pin]').click()")
    await wait("document.querySelector('[data-testid=topic-row-tp-pin]').classList.contains('active')")

    // 4. Send button physical press & rebound using REAL CDP trusted mouse & keyboard inputs + real form submit
    const sendPtDisabled = await centerOf('[data-testid=btn-send-chat]')
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sendPtDisabled.x, y: sendPtDisabled.y })
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sendPtDisabled.x, y: sendPtDisabled.y, button: 'left', clickCount: 1 })
    const disabledPress = await evaluate(`(() => {
      const btn = document.querySelector('[data-testid=btn-send-chat]')
      return { disabled: btn.disabled, pressState: btn.dataset.pressState, pressing: btn.classList.contains('is-pressing'), anim: getComputedStyle(btn).animationName }
    })()`)
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sendPtDisabled.x, y: sendPtDisabled.y, button: 'left', clickCount: 1 })
    assert.equal(disabledPress.disabled, true)
    assert.equal(disabledPress.pressing, false)
    assert.equal(disabledPress.anim, 'none')

    // Real CDP mouse press -> release -> REAL form submission (button becomes disabled/sending yet rebound completes!)
    await setTextarea('验证真实鼠标点击发送后的按压与弹性回弹')
    await wait("!document.querySelector('[data-testid=btn-send-chat]').disabled")
    const beforeRect = await centerOf('[data-testid=btn-send-chat]')
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: beforeRect.x, y: beforeRect.y })
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: beforeRect.x, y: beforeRect.y, button: 'left', clickCount: 1 })
    await wait("document.querySelector('[data-testid=btn-send-chat]').classList.contains('is-pressing')")
    await wait(`document.querySelector('[data-testid=btn-send-chat]').getBoundingClientRect().width < ${beforeRect.width - 1}`)
    const pressedMetrics = await evaluate(`(() => {
      const btn = document.querySelector('[data-testid=btn-send-chat]')
      const cs = getComputedStyle(btn)
      const r = btn.getBoundingClientRect()
      return { pressState: btn.dataset.pressState, transform: cs.transform, boxShadow: cs.boxShadow, width: Number(r.width.toFixed(1)), offsetWidth: btn.offsetWidth }
    })()`)
    assert.equal(pressedMetrics.pressState, 'pressing')
    assert.notEqual(pressedMetrics.transform, 'none')
    assert.ok(pressedMetrics.width < beforeRect.width)
    assert.equal(pressedMetrics.offsetWidth, Math.round(beforeRect.width))
    await snap('04-send-btn-pressed')
    // Arm observer to confirm rebound animation continues playing AFTER real submit disables the button
    await evaluate(`(() => {
      window.__sendReboundProbe = null
      const btn = document.querySelector('[data-testid=btn-send-chat]')
      const capture = () => {
        if (btn.classList.contains('is-rebounding') && btn.disabled) {
          window.__sendReboundProbe = {
            disabledDuringRebound: btn.disabled,
            pressState: btn.dataset.pressState,
            animName: getComputedStyle(btn).animationName,
          }
          return true
        }
        return false
      }
      const mo = new MutationObserver(() => { if (capture()) mo.disconnect() })
      mo.observe(btn, { attributes: true, attributeFilter: ['class', 'disabled', 'data-press-state'] })
    })()`)
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: beforeRect.x, y: beforeRect.y, button: 'left', clickCount: 1 })
    await wait("Boolean(window.__sendReboundProbe)")
    const mouseRebound = await evaluate('window.__sendReboundProbe')
    assert.equal(mouseRebound.disabledDuringRebound, true, 'rebound must survive post-submit disabled/sending state')
    assert.equal(mouseRebound.animName, 'ic-send-rebound')
    assert.equal(mouseRebound.pressState, 'rebounding')
    await snap('05-send-btn-rebound')
    await wait("!document.querySelector('[data-testid=btn-send-chat]').classList.contains('is-rebounding')")

    // Real CDP keyboard Space press + submit on focused send button
    await setTextarea('验证键盘 Space 聚焦按压提交')
    await wait("!document.querySelector('[data-testid=btn-send-chat]').disabled")
    await evaluate("document.querySelector('[data-testid=btn-send-chat]').focus()")
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
    await wait("document.querySelector('[data-testid=btn-send-chat]').dataset.pressState === 'pressing'")
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
    await wait("document.querySelector('[data-testid=btn-send-chat]').classList.contains('is-rebounding')")
    const spaceReboundAnim = await evaluate("getComputedStyle(document.querySelector('[data-testid=btn-send-chat]')).animationName")
    assert.equal(spaceReboundAnim, 'ic-send-rebound')
    await wait("!document.querySelector('[data-testid=btn-send-chat]').classList.contains('is-rebounding')")

    // Real CDP Enter in textarea -> pulse pressing -> rebounding through submit
    await setTextarea('验证输入框 Enter 快捷提交回弹')
    await wait("!document.querySelector('[data-testid=btn-send-chat]').disabled")
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    await wait("document.querySelector('[data-testid=btn-send-chat]').classList.contains('is-rebounding')")
    const enterReboundAnim = await evaluate("getComputedStyle(document.querySelector('[data-testid=btn-send-chat]')).animationName")
    assert.equal(enterReboundAnim, 'ic-send-rebound')
    await wait("!document.querySelector('[data-testid=btn-send-chat]').classList.contains('is-rebounding')")
    sharedEvidenceReport.checks.sendPress = { disabledPress, beforeRect, pressedMetrics, mouseRebound, spaceReboundAnim, enterReboundAnim }

    // 5. Lamp-switch light -> dark (View Transitions API)
    const preThemeLayout = await evaluate(`(() => {
      const r = document.querySelector('.ic-topbar').getBoundingClientRect()
      return { top: r.top, height: r.height, width: r.width }
    })()`)
    if (evidence) {
      // Capture the same 140ms pose, even when CDP falls behind the transition.
      await evaluate(`new Promise(resolve => {
        const capture = () => {
          const anim = document.getAnimations().find(a => a.animationName === 'ic-theme-reveal' && a.effect?.pseudoElement === '::view-transition-new(root)')
          if (!anim) return requestAnimationFrame(capture)
          anim.pause()
          anim.currentTime = 140
          window.__reveal = anim
          anim.ready.then(() => resolve(true))
        }
        document.querySelector('[data-testid=topbar-theme]').click()
        requestAnimationFrame(capture)
      })`)
      try {
        await settleFrames(evaluate)
        await snap('06-theme-switch-mid-frame')
      } finally {
        await evaluate('window.__reveal.play(); delete window.__reveal')
      }
    } else await evaluate("document.querySelector('[data-testid=topbar-theme]').click()")
    await wait("document.documentElement.dataset.theme === 'dark' && window.__icThemeTransition?.active === false")
    const themeCheck = await evaluate(`(() => {
      const r = document.querySelector('.ic-topbar').getBoundingClientRect()
      return { theme: document.documentElement.dataset.theme, telemetry: { ...window.__icThemeTransition }, topbar: { top: r.top, height: r.height, width: r.width } }
    })()`)
    assert.equal(themeCheck.theme, 'dark')
    assert.equal(themeCheck.telemetry.lastMode, 'view-transition')
    assert.deepEqual(themeCheck.topbar, preThemeLayout)
    await snap('07-desktop-moon-dark')
    sharedEvidenceReport.checks.themeTransition = themeCheck

    // 6. Popover / Modal / Drawer smooth closing assertions + ProjectModal Esc dirty-confirm guard
    const closingProbes = { summary: summaryClose }

    // 6a. Board filter popover closing transition
    await evaluate("document.querySelector('[data-testid=btn-board-filter]').click()")
    await wait("Boolean(document.querySelector('[data-testid=board-filter-pop]'))")
    await armClosingProbe('[data-testid=board-filter-pop]')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=board-filter-pop]')")
    closingProbes.boardFilter = await evaluate('window.__closingProbe')
    assert.equal(closingProbes.boardFilter?.presence, 'closing')
    assert.equal(closingProbes.boardFilter?.animationName, 'ic-pop-exit')
    assert.equal(closingProbes.boardFilter?.inert, true)

    // 6b. Sidebar topic right-click context menu & assign menu: BOTH enter + exit animations + ConfirmDialog retention
    const openTopicCtx = async rowTestId => {
      await evaluate(`(() => {
        const row = document.querySelector('[data-testid=${rowTestId}]')
        const r = row.getBoundingClientRect()
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 10 }))
      })()`)
      await wait("Boolean(document.querySelector('[data-testid=topic-ctx-menu]'))")
    }
    await openTopicCtx('topic-row-tp-pin')
    const topicCtxEnter = await evaluate("getComputedStyle(document.querySelector('[data-testid=topic-ctx-menu]')).animationName")
    assert.equal(topicCtxEnter, 'ic-pop-enter', 'topic context menu must animate on enter')
    // Submenu: topic assign popover enter + exit
    await evaluate("document.querySelector('[data-testid=topic-ctx-assign]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topic-assign-pop]'))")
    const topicAssignEnter = await evaluate("getComputedStyle(document.querySelector('[data-testid=topic-assign-pop]')).animationName")
    assert.equal(topicAssignEnter, 'ic-pop-enter', 'topic assign menu must animate on enter')
    await armClosingProbe('[data-testid=topic-assign-pop]')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=topic-assign-pop]')")
    closingProbes.topicAssignMenu = { enterAnimation: topicAssignEnter, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.topicAssignMenu?.presence, 'closing')
    assert.equal(closingProbes.topicAssignMenu?.animationName, 'ic-pop-exit')
    assert.equal(closingProbes.topicAssignMenu?.inert, true)

    await openTopicCtx('topic-row-tp-pin')
    await armClosingProbe('[data-testid=topic-ctx-menu]')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=topic-ctx-menu]')")
    closingProbes.topicCtxMenu = { enterAnimation: topicCtxEnter, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.topicCtxMenu?.presence, 'closing')
    assert.equal(closingProbes.topicCtxMenu?.animationName, 'ic-pop-exit')
    assert.equal(closingProbes.topicCtxMenu?.inert, true)

    // 6b2. ConfirmDialog via useConfirm(): title & message must NOT flash default/blank while fading out!
    await openTopicCtx('topic-row-tp-norm')
    await evaluate("document.querySelector('[data-testid=topic-ctx-delete]').click()")
    await wait("Boolean(document.querySelector('.ic-confirm'))")
    const confirmBefore = await evaluate(`({
      title: document.querySelector('.ic-confirm-title')?.textContent || '',
      message: document.querySelector('.ic-confirm-message')?.textContent || '',
      enterAnimation: getComputedStyle(document.querySelector('.ic-confirm')).animationName,
    })`)
    assert.equal(confirmBefore.enterAnimation, 'ic-modal-enter')
    assert.ok(confirmBefore.message.includes('移动端抽屉触控核验'), 'confirm dialog displays target topic name')
    await armClosingProbe('.ic-confirm', '.ic-confirm-message')
    await key('Escape')
    await wait("!document.querySelector('.ic-confirm')")
    closingProbes.confirmDialog = await evaluate('window.__closingProbe')
    assert.equal(closingProbes.confirmDialog?.presence, 'closing')
    assert.equal(closingProbes.confirmDialog?.animationName, 'ic-modal-exit')
    assert.equal(closingProbes.confirmDialog?.inert, true)
    assert.equal(closingProbes.confirmDialog?.retainedText, confirmBefore.message, 'ConfirmDialog must retain message during exit without flashing blank')

    // 6c. Composer context panel closing transition
    await evaluate("document.querySelector('.ic-ctx-ring-btn').click()")
    await wait("Boolean(document.querySelector('[data-testid=ctx-panel]'))")
    await armClosingProbe('[data-testid=ctx-panel]')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=ctx-panel]')")
    closingProbes.ctxPanel = await evaluate('window.__closingProbe')
    assert.equal(closingProbes.ctxPanel?.presence, 'closing')
    assert.equal(closingProbes.ctxPanel?.animationName, 'ic-pop-exit')

    // 6d. CommandPalette closing transition
    await evaluate("document.querySelector('[data-testid=topbar-search-trigger]').click()")
    await wait("Boolean(document.querySelector('[data-testid=command-palette]'))")
    await evaluate(`(() => {
      const inp = document.querySelector('[data-testid=command-palette-input]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, '晴蓝')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await wait("document.querySelector('[data-testid=command-palette]')?.textContent.includes('晴蓝')")
    await snap('08-command-palette-tide-search')
    await armClosingProbe('[data-testid=command-palette]')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=command-palette]')")
    closingProbes.commandPalette = await evaluate('window.__closingProbe')
    assert.equal(closingProbes.commandPalette?.presence, 'closing')
    assert.equal(closingProbes.commandPalette?.animationName, 'ic-modal-exit')

    // 6e. TodoDetailDrawer (Moon dark) closing transition: verify .ic-drawer itself drives ic-drawer-exit (180ms)
    // 抽屉外框先挂载，详情稍后加载。等真实内容与入场稳定，再截图并发一次按键。
    const openBuildDrawer = async shotName => {
      await evaluate(`document.querySelector('[data-testid="todo-card-${buildCardId}"]').click()`)
      await waitCssSettled(evaluate, '.ic-drawer', {
        extraExpr: 'el.dataset.presence === "open" && el.querySelector("[data-testid=drawer-tab-run]")',
        label: shotName, signal,
      })
      await snap(shotName)
    }
    await openBuildDrawer('09-drawer-open-dark')
    await armClosingProbe('.ic-drawer')
    await key('Escape')
    await wait("!document.querySelector('.ic-drawer')")
    closingProbes.drawer = await evaluate('window.__closingProbe')
    assert.equal(closingProbes.drawer?.presence, 'closing')
    assert.equal(closingProbes.drawer?.animationName, 'ic-drawer-exit')
    assert.equal(closingProbes.drawer?.inert, true)

    // 6e2. #328 App re-renders on its own (a toast expiring, a new snapshot). When that lands between two window
    // keydown listeners, the drawer must still get this Esc. The listener below is registered before the drawer opens,
    // so it runs first; collapsing the sidebar is App state, and React commits it in the microtask that follows.
    await evaluate(`(() => {
      window.__midEsc = null
      window.addEventListener('keydown', e => {
        const rail = () => document.querySelector('.ic-sidebar').dataset.rail
        const before = rail()
        document.querySelector('.ic-sb-toggle').click()
        queueMicrotask(() => { window.__midEsc = { key: e.key, dispatching: e.eventPhase !== Event.NONE, before, after: rail() } })
      }, { once: true })
    })()`)
    await openBuildDrawer('09b-drawer-open-before-mid-render-esc')
    await key('Escape')
    assert.deepEqual(await evaluate('window.__midEsc'), { key: 'Escape', dispatching: true, before: 'false', after: 'true' },
      'App must re-render while the Esc is still being dispatched')
    await wait("!document.querySelector('.ic-drawer')")
    await evaluate("document.querySelector('.ic-sb-toggle').click()")
    await waitCssSettled(evaluate, '.ic-sidebar', { extraExpr: "el.dataset.rail === 'false'", label: 'sidebar expanded again', signal })

    // 6f. ProjectModal + DirectoryPickerModal (nested Esc + rapid reopen/close) + Esc dirty-confirm guard
    await evaluate("document.querySelector('[data-testid=sidebar-new-btn]').click()")
    await wait("Boolean(document.querySelector('[data-testid=new-menu-project]'))")
    await evaluate("document.querySelector('[data-testid=new-menu-project]').click()")
    await wait("Boolean(document.querySelector('[data-testid=source-workspace]'))")
    await evaluate("document.querySelector('[data-testid=source-workspace]').click()")
    await wait("Boolean(document.querySelector('[data-testid=workspace-hint]'))")

    // Open DirectoryPickerModal from ProjectModal -> verify live SSE snapshot updates do NOT re-fetch /api/fs/list or clobber typed path
    const openDirPicker = () => evaluate("document.querySelector('.ic-modal .ic-input-row button.ic-btn').click()")
    await openDirPicker()
    await wait("Boolean(document.querySelector('[data-testid=directory-picker-modal]')) && !document.querySelector('[data-testid=directory-picker-modal] button[type=submit]')?.disabled")
    const dirPickerEnter = await evaluate("getComputedStyle(document.querySelector('[data-testid=directory-picker-modal]')).animationName")
    assert.equal(dirPickerEnter, 'ic-modal-enter')

    // Regression guard: edit path input, spy /api/fs/list, trigger real kernel SSE snapshot update -> 0 extra fetches & input preserved!
    const rpcBeforeDirSse = await evaluate(`(() => {
      window.__origFetchForDir = window.fetch
      window.__fsListCalls = 0
      window.fetch = function(url, ...rest) {
        if (String(url).includes('/api/fs/list')) window.__fsListCalls += 1
        return window.__origFetchForDir.call(this, url, ...rest)
      }
      const inp = document.querySelector('[data-testid=directory-picker-modal] input.ic-input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, '/custom-unsaved-dir/draft')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
      return (window.__icRpcLog || []).filter(r => r.name === 'get-state').length
    })()`)
    await rpc(kernel.base, 'archive-topic', { topicId: 'tp-arch', archived: false })
    await wait(`(window.__icRpcLog || []).filter(r => r.name === 'get-state').length > ${rpcBeforeDirSse}`)
    await rpc(kernel.base, 'archive-topic', { topicId: 'tp-arch', archived: true })
    await wait(`(window.__icRpcLog || []).filter(r => r.name === 'get-state').length > ${rpcBeforeDirSse + 1}`)
    const dirSseGuard = await evaluate(`(() => {
      const val = document.querySelector('[data-testid=directory-picker-modal] input.ic-input')?.value || ''
      const calls = window.__fsListCalls
      window.fetch = window.__origFetchForDir
      return { calls, val }
    })()`)
    assert.equal(dirSseGuard.calls, 0, 'SSE re-render must NOT trigger redundant /api/fs/list calls in DirectoryPickerModal')
    assert.equal(dirSseGuard.val, '/custom-unsaved-dir/draft', 'SSE re-render must NOT overwrite user-edited path in DirectoryPickerModal')

    // Rapid close -> reopen mid-exit -> clean close (underlying ProjectModal stays open!)
    const dirMidReopen = await reopenMidExit(evaluate, {
      selector: '[data-testid=directory-picker-modal]',
      triggerClose: () => key('Escape'),
      reopenExpr: "document.querySelector('.ic-modal .ic-input-row button.ic-btn').click()",
    })
    assert.equal(dirMidReopen.sawClosing, true, 'DirectoryPickerModal reopen must intercept closing phase')
    await wait("document.querySelector('[data-testid=directory-picker-modal]')?.dataset?.presence === 'open'")
    await armClosingProbe('[data-testid=directory-picker-modal]')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=directory-picker-modal]')")
    closingProbes.directoryPicker = { enterAnimation: dirPickerEnter, sseExtraFetches: dirSseGuard.calls, ssePreservedInput: true, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.directoryPicker?.presence, 'closing')
    assert.equal(closingProbes.directoryPicker?.animationName, 'ic-modal-exit')
    assert.equal(closingProbes.directoryPicker?.inert, true)
    assert.equal(await evaluate("Boolean(document.querySelector('[data-testid=source-workspace]'))"), true, 'Esc on DirectoryPickerModal must not close underlying ProjectModal')

    await evaluate(`(() => {
      const inp = document.querySelector('.ic-modal input.ic-input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, 'unsaved-draft-proj')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await key('Escape')
    await wait("document.body.innerText.includes('项目表单有未保存内容')")
    assert.equal(await evaluate("document.querySelector('.ic-modal')?.dataset?.presence"), 'open', '1st Esc must NOT discard dirty ProjectModal')
    await armClosingProbe('.ic-modal')
    await key('Escape')
    await wait("!document.querySelector('.ic-modal')")
    closingProbes.projectModal = await evaluate('window.__closingProbe')
    assert.equal(closingProbes.projectModal?.presence, 'closing')
    assert.equal(closingProbes.projectModal?.animationName, 'ic-modal-exit')

    // 6g. Settings FieldHint help popover (enter, rapid toggle, Esc exit, outside click) + OnboardingModal
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"设置\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=settings-reopen-onboarding]') && document.querySelector('.ic-field-hint-btn'))")
    await evaluate("document.querySelector('.ic-field-hint-btn').click()")
    await wait("Boolean(document.querySelector('[data-testid=field-hint-pop]'))")
    const fieldHintEnter = await evaluate("getComputedStyle(document.querySelector('[data-testid=field-hint-pop]')).animationName")
    assert.equal(fieldHintEnter, 'ic-pop-enter', 'Settings FieldHint popover must animate on enter')
    // Rapid close -> reopen mid-exit -> clean Esc close
    const fieldHintMidReopen = await reopenMidExit(evaluate, {
      selector: '[data-testid=field-hint-pop]',
      closeExpr: "document.querySelector('.ic-field-hint-btn').click()",
      reopenExpr: "document.querySelector('.ic-field-hint-btn').click()",
    })
    assert.equal(fieldHintMidReopen.sawClosing, true, 'FieldHint reopen must intercept closing phase')
    await wait("document.querySelector('[data-testid=field-hint-pop]')?.dataset?.presence === 'open'")
    await armClosingProbe('[data-testid=field-hint-pop]')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=field-hint-pop]')")
    closingProbes.fieldHintPop = { enterAnimation: fieldHintEnter, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.fieldHintPop?.presence, 'closing')
    assert.equal(closingProbes.fieldHintPop?.animationName, 'ic-pop-exit')
    assert.equal(closingProbes.fieldHintPop?.inert, true)
    // Outside click also closes FieldHint cleanly
    await evaluate("document.querySelector('.ic-field-hint-btn').click()")
    await wait("Boolean(document.querySelector('[data-testid=field-hint-pop]'))")
    await evaluate("document.querySelector('.ic-topbar-title').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))")
    await wait("!document.querySelector('[data-testid=field-hint-pop]')")

    await evaluate("document.querySelector('[data-testid=settings-reopen-onboarding]').click()")
    await wait("Boolean(document.querySelector('[data-testid=onboarding-guide]'))")
    const guideEnter = await evaluate("getComputedStyle(document.querySelector('[data-testid=onboarding-guide]')).animationName")
    assert.equal(guideEnter, 'ic-modal-enter')
    await armClosingProbe('[data-testid=onboarding-guide]')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=onboarding-guide]')")
    closingProbes.onboardingGuide = { enterAnimation: guideEnter, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.onboardingGuide?.presence, 'closing')
    assert.equal(closingProbes.onboardingGuide?.animationName, 'ic-modal-exit')
    assert.equal(closingProbes.onboardingGuide?.inert, true)

    // 6h. QuotaProviderModal (backdrop click + rapid reopen + Esc close)
    const quotaAddSel = '[data-testid=quota-add-provider], [data-testid=quota-add-first]'
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"额度与用量\"]').click()")
    await wait(`Boolean(document.querySelector('${quotaAddSel}'))`)
    await evaluate(`document.querySelector('${quotaAddSel}').click()`)
    await wait("Boolean(document.querySelector('[data-testid=quota-provider-modal]'))")
    const quotaEnter = await evaluate("getComputedStyle(document.querySelector('[data-testid=quota-provider-modal]')).animationName")
    assert.equal(quotaEnter, 'ic-modal-enter')
    // Click backdrop to start closing, then reopen mid-exit, then close with Esc
    const quotaMidReopen = await reopenMidExit(evaluate, {
      selector: '[data-testid=quota-provider-modal]',
      closeExpr: "document.querySelector('.ic-backdrop').click()",
      reopenExpr: `document.querySelector(${JSON.stringify(quotaAddSel)}).click()`,
    })
    assert.equal(quotaMidReopen.sawClosing, true, 'QuotaProviderModal reopen must intercept closing phase')
    await wait("document.querySelector('[data-testid=quota-provider-modal]')?.dataset?.presence === 'open'")
    await armClosingProbe('[data-testid=quota-provider-modal]')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=quota-provider-modal]')")
    closingProbes.quotaProviderModal = { enterAnimation: quotaEnter, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.quotaProviderModal?.presence, 'closing')
    assert.equal(closingProbes.quotaProviderModal?.animationName, 'ic-modal-exit')
    assert.equal(closingProbes.quotaProviderModal?.inert, true)

    // 6i. Knowledge detail drawer + nested ImageLightbox + FilePreviewDrawer (all enter/exit + retained title)
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"知识库\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=kb-artifacts]'))")
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('.ic-tab-btn')].find(b => b.textContent.includes('文档'))
      btn?.click()
    })()`)
    await wait("Boolean(document.querySelector('[data-testid=kb-document-list] .ic-kb-row'))")
    await evaluate("document.querySelector('[data-testid=kb-document-list] .ic-kb-row').click()")
    await wait("Boolean(document.querySelector('[data-testid=kb-detail-drawer]'))")
    const kbDrawerEnter = await evaluate("getComputedStyle(document.querySelector('[data-testid=kb-detail-drawer]')).animationName")
    assert.equal(kbDrawerEnter, 'ic-drawer-enter')

    // Nested ImageLightbox inside RichContent
    await wait("Boolean(document.querySelector('[data-testid=kb-detail-drawer] .ic-media-img'))")
    await evaluate("document.querySelector('[data-testid=kb-detail-drawer] .ic-media-img').click()")
    await wait("Boolean(document.querySelector('[data-testid=image-lightbox] .ic-lightbox-frame'))")
    const lightboxEnter = await evaluate("getComputedStyle(document.querySelector('.ic-lightbox-frame')).animationName")
    assert.equal(lightboxEnter, 'ic-modal-enter')
    await armClosingProbe('.ic-lightbox-frame', '.ic-lightbox-caption')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=image-lightbox]')")
    closingProbes.imageLightbox = { enterAnimation: lightboxEnter, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.imageLightbox?.presence, 'closing')
    assert.equal(closingProbes.imageLightbox?.animationName, 'ic-modal-exit')
    assert.equal(closingProbes.imageLightbox?.inert, true)
    assert.ok(closingProbes.imageLightbox?.retainedText.includes('轨道徽章'), 'ImageLightbox retains caption while closing')
    assert.equal(await evaluate("Boolean(document.querySelector('[data-testid=kb-detail-drawer]'))"), true, 'Esc on ImageLightbox must not close underlying detail drawer')

    // Nested FilePreviewDrawer inside RichContent
    await evaluate("document.querySelector('[data-testid=kb-detail-drawer] [data-testid=md-file-link]').click()")
    await wait("Boolean(document.querySelector('[data-testid=file-preview-drawer]'))")
    const filePreviewEnter = await evaluate("getComputedStyle(document.querySelector('[data-testid=file-preview-drawer]')).animationName")
    assert.equal(filePreviewEnter, 'ic-drawer-enter')
    await armClosingProbe('[data-testid=file-preview-drawer]', '.ic-file-preview-name')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=file-preview-drawer]')")
    closingProbes.filePreviewDrawer = { enterAnimation: filePreviewEnter, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.filePreviewDrawer?.presence, 'closing')
    assert.equal(closingProbes.filePreviewDrawer?.animationName, 'ic-drawer-exit')
    assert.equal(closingProbes.filePreviewDrawer?.inert, true)
    assert.ok(closingProbes.filePreviewDrawer?.retainedText.includes('README.md'), 'FilePreviewDrawer retains filename while closing')

    // Close Knowledge detail drawer via backdrop click
    await armClosingProbe('[data-testid=kb-detail-drawer]', '.ic-doc-title')
    await evaluate("document.querySelector('.ic-drawer-backdrop').click()")
    await wait("!document.querySelector('[data-testid=kb-detail-drawer]')")
    closingProbes.kbDetailDrawer = { enterAnimation: kbDrawerEnter, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.kbDetailDrawer?.presence, 'closing')
    assert.equal(closingProbes.kbDetailDrawer?.animationName, 'ic-drawer-exit')
    assert.equal(closingProbes.kbDetailDrawer?.inert, true)
    assert.equal(closingProbes.kbDetailDrawer?.retainedText, '视觉规范核对文档', 'Knowledge detail drawer retains title while closing')

    // 6j. ModelCombobox portal menu (AgentsView: select agent -> enter + rapid toggle + Esc close)
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"Agent 团队\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=agents-list-pane] button'))")
    await evaluate("document.querySelector('[data-testid=agents-list-pane] button').click()")
    await wait("Boolean(document.querySelector('.ic-combobox-caret'))")
    await evaluate("document.querySelector('.ic-combobox-caret').click()")
    await wait("Boolean(document.querySelector('.ic-combobox-menu'))")
    const comboboxEnter = await evaluate("getComputedStyle(document.querySelector('.ic-combobox-menu')).animationName")
    assert.equal(comboboxEnter, 'ic-pop-enter')
    const comboMidReopen = await reopenMidExit(evaluate, {
      selector: '.ic-combobox-menu',
      closeExpr: "document.querySelector('.ic-combobox-caret').click()",
      reopenExpr: "document.querySelector('.ic-combobox-caret').click()",
    })
    assert.equal(comboMidReopen.sawClosing, true, 'ModelCombobox reopen must intercept closing phase')
    await wait("document.querySelector('.ic-combobox-menu')?.dataset?.presence === 'open'")
    await armClosingProbe('.ic-combobox-menu')
    await key('Escape')
    await wait("!document.querySelector('.ic-combobox-menu')")
    closingProbes.modelCombobox = { enterAnimation: comboboxEnter, ...(await evaluate('window.__closingProbe')) }
    assert.equal(closingProbes.modelCombobox?.presence, 'closing')
    assert.equal(closingProbes.modelCombobox?.animationName, 'ic-pop-exit')
    assert.equal(closingProbes.modelCombobox?.inert, true)

    // Return to workbench before continuing
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"工作台\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=kanban-grid]'))")
    sharedEvidenceReport.checks.closingTransitions = closingProbes

    // 7. Mobile 390x844 Moon light & dark minimal topic list (>= 44px touch targets + alignment + zero tree-rail/overflow)
    const measureMobileList = () => evaluate(`(() => {
      const drawer = document.querySelector('.ic-sidebar')
      const list = document.querySelector('[data-testid=topic-list]')
      const rows = [...list.querySelectorAll('.ic-topic-row')]
      const rowHeights = rows.map(r => Math.round(r.getBoundingClientRect().height))
      const btnHeights = [...list.querySelectorAll('.ic-topic-row .ic-topic-tail button')]
        .filter(b => b.offsetWidth > 0)
        .map(b => Math.round(b.getBoundingClientRect().height))
      const rowLefts = rows.map(r => Math.round(r.getBoundingClientRect().left))
      return {
        palette: document.documentElement.dataset.palette,
        theme: document.documentElement.dataset.theme,
        rows: rows.length,
        treeRailCount: list.querySelectorAll('[data-testid^="topic-tree-"], .ic-topic-tree-rail, .ic-topic-tree-node').length,
        minRowH: Math.min(...rowHeights),
        minBtnH: btnHeights.length ? Math.min(...btnHeights) : 44,
        rowLeftAligned: new Set(rowLefts).size === 1,
        drawerOverflowX: drawer.scrollWidth - drawer.clientWidth,
        listOverflowX: list.scrollWidth - list.clientWidth,
        docOverflowX: document.documentElement.scrollWidth - innerWidth,
      }
    })()`)

    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await size(390, 844)
    await wait("innerWidth === 390 && Boolean(document.querySelector('.ic-mobile-menu-btn')?.offsetHeight) && Boolean(document.querySelector('.ic-sb-head button:not(.ic-sb-toggle)'))")
    await evaluate("document.querySelector('.ic-mobile-menu-btn').click()")
    await wait("document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0")
    const moonMobileDark = await measureMobileList()
    assert.equal(moonMobileDark.treeRailCount, 0)
    assert.ok(moonMobileDark.minRowH >= 44, `moon dark mobile row ${moonMobileDark.minRowH} < 44`)
    assert.ok(moonMobileDark.minBtnH >= 44, `moon dark mobile row btn ${moonMobileDark.minBtnH} < 44`)
    assert.equal(moonMobileDark.rowLeftAligned, true)
    assert.equal(moonMobileDark.drawerOverflowX, 0)
    assert.equal(moonMobileDark.listOverflowX, 0)
    assert.equal(moonMobileDark.docOverflowX, 0)
    await snap('14b-mobile-390-moon-tree-dark')
    await evaluate("document.querySelector('.ic-sb-head button:not(.ic-sb-toggle)').click()")
    await wait("!document.querySelector('.ic-sidebar.open')")

    // Switch Moon to light on mobile 390 -> capture Moon light minimal topic list
    await evaluate("document.querySelector('[data-testid=topbar-more]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topbar-tools].is-open'))")
    await evaluate("document.querySelector('[data-testid=topbar-theme]').click()")
    await wait("document.documentElement.dataset.theme === 'light' && !document.documentElement.dataset.themeTransition")
    await evaluate("document.querySelector('.ic-mobile-menu-btn').click()")
    await wait("document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0")
    const moonMobileLight = await measureMobileList()
    assert.ok(moonMobileLight.treeRailCount === 0 && moonMobileLight.minRowH >= 44 && moonMobileLight.minBtnH >= 44 && moonMobileLight.rowLeftAligned && moonMobileLight.drawerOverflowX === 0)
    await snap('14a-mobile-390-moon-tree-light')
    await evaluate("document.querySelector('.ic-sb-head button:not(.ic-sb-toggle)').click()")
    await wait("!document.querySelector('.ic-sidebar.open')")

    // Return to desktop 1440x900 dark for Tide palette verification
    await send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await size(1440, 900)
    await wait("innerWidth === 1440 && !document.querySelector('.ic-mobile-menu-btn')?.offsetHeight")
    await evaluate("document.querySelector('[data-testid=topbar-theme]').click()")
    await wait("document.documentElement.dataset.theme === 'dark' && !document.documentElement.dataset.themeTransition")

    // 8. New Tide (晴蓝) blue palette: dark (settings, workbench, drawer) & light (workbench, drawer, settings)
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"设置\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=palette-tide]'))")
    await evaluate("document.querySelector('[data-testid=palette-tide]').click()")
    await wait("document.documentElement.dataset.palette === 'tide'")
    const tideDark = await evaluate(`(() => {
      const cs = getComputedStyle(document.documentElement)
      return {
        palette: document.documentElement.dataset.palette,
        theme: document.documentElement.dataset.theme,
        base: cs.getPropertyValue('--surface-base').trim().toLowerCase(),
        panel: cs.getPropertyValue('--surface-panel').trim().toLowerCase(),
        accent: cs.getPropertyValue('--accent-block').trim().toLowerCase(),
        accentLarge: cs.getPropertyValue('--text-accent-large').trim().toLowerCase(),
        textPrimary: cs.getPropertyValue('--text-primary').trim().toLowerCase(),
        textSecondary: cs.getPropertyValue('--text-secondary').trim().toLowerCase(),
      }
    })()`)
    assert.deepEqual(tideDark, {
      palette: 'tide', theme: 'dark', base: '#1e1e1e', panel: '#2d2d2d',
      accent: '#0085ff', accentLarge: '#e1ffff', textPrimary: '#ffffff', textSecondary: '#9e9e9e',
    })
    await snap('10-tide-settings-dark')

    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"工作台\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=kanban-grid]'))")
    await snap('11-tide-workbench-dark')

    // Real Chromium computed-style contrast audit for Tide dark & light search pill + topbar context badge (normal & hovered)
    const measureControlContrast = async label => {
      const readElContrast = sel => evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)})
        if (!el) return null
        const parse = str => {
          const m = String(str).match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/)
          return m ? { rgb: [+m[1], +m[2], +m[3]], a: m[4] === undefined ? 1 : Number(m[4]) } : null
        }
        const over = (fg, bg) => fg.rgb.map((c, i) => c * fg.a + bg[i] * (1 - fg.a))
        const lum = rgb => {
          const [r, g, b] = rgb.map(c => c / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          return 0.2126 * r + 0.7152 * g + 0.0722 * b
        }
        const pageBg = parse(getComputedStyle(document.body).backgroundColor)?.rgb || [30, 30, 30]
        const cs = getComputedStyle(el)
        const fg = parse(cs.color)
        const bg = parse(cs.backgroundColor)
        const bgRgb = bg ? over(bg, pageBg) : pageBg
        const fgRgb = fg ? over(fg, bgRgb) : [255, 255, 255]
        const ratio = Number(((Math.max(lum(fgRgb), lum(bgRgb)) + 0.05) / (Math.min(lum(fgRgb), lum(bgRgb)) + 0.05)).toFixed(2))
        return { color: cs.color, bg: cs.backgroundColor, ratio }
      })()`)

      // Resting state (move pointer to safe corner)
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
      await waitCssSettled(evaluate, '[data-testid=topbar-search-trigger]', { extraExpr: '!el.matches(":hover")', label: `${label} search resting` })
      const searchNormal = await readElContrast('[data-testid=topbar-search-trigger]')
      const kbdNormal = await readElContrast('[data-testid=topbar-search-trigger] .ic-kbd')
      const badgeNormal = await readElContrast('.ic-topbar-context .ic-badge.ic-mono')

      // Real CDP hover on search pill
      const searchPt = await centerOf('[data-testid=topbar-search-trigger]')
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: searchPt.x, y: searchPt.y })
      await waitCssSettled(evaluate, '[data-testid=topbar-search-trigger]', { extraExpr: 'el.matches(":hover")', label: `${label} search hover settled` })
      const searchHover = await readElContrast('[data-testid=topbar-search-trigger]')
      const kbdHover = await readElContrast('[data-testid=topbar-search-trigger] .ic-kbd')

      // Real CDP hover on topbar context badge
      const badgePt = await centerOf('.ic-topbar-context .ic-badge.ic-mono')
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: badgePt.x, y: badgePt.y })
      await waitCssSettled(evaluate, '.ic-topbar-context .ic-badge.ic-mono', { extraExpr: 'el.matches(":hover")', label: `${label} badge hover settled` })
      const badgeHover = await readElContrast('.ic-topbar-context .ic-badge.ic-mono')
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })

      for (const [name, m] of [
        ['searchNormal', searchNormal],
        ['kbdNormal', kbdNormal],
        ['searchHover', searchHover],
        ['kbdHover', kbdHover],
        ['badgeNormal', badgeNormal],
        ['badgeHover', badgeHover],
      ]) {
        assert.ok(m && m.ratio >= 4.5, `${label} ${name} contrast ${m?.ratio} < 4.5 (${m?.color} on ${m?.bg})`)
      }
      return { searchNormal, kbdNormal, searchHover, kbdHover, badgeNormal, badgeHover }
    }

    const tideDarkControls = await measureControlContrast('Tide dark')
    // Tide dark TodoDetailDrawer (shot AFTER switching to Tide!)
    await openBuildDrawer('11b-tide-drawer-dark')
    await key('Escape')
    await wait("!document.querySelector('.ic-drawer')")

    // Switch to Tide light via FORCED non-ViewTransition fallback path (real Chromium fallback veil verification!)
    await evaluate('window.__origStartVT = document.startViewTransition; document.startViewTransition = undefined')
    await evaluate(`(() => {
      window.__veilSeen = false
      const mo = new MutationObserver(() => {
        if (document.querySelector('[data-testid=theme-transition-veil]')) {
          window.__veilSeen = true
          mo.disconnect()
        }
      })
      mo.observe(document.body, { childList: true })
    })()`)
    const preFallbackTopbar = await evaluate(`(() => {
      const r = document.querySelector('.ic-topbar').getBoundingClientRect()
      return { top: r.top, height: r.height, width: r.width }
    })()`)
    await evaluate("document.querySelector('[data-testid=topbar-theme]').click()")
    await wait("document.documentElement.dataset.theme === 'light' && window.__icThemeTransition?.active === false && !document.querySelector('[data-testid=theme-transition-veil]')")
    const fallbackCheck = await evaluate(`(() => {
      const r = document.querySelector('.ic-topbar').getBoundingClientRect()
      return {
        veilSeen: window.__veilSeen,
        veilLeftover: Boolean(document.querySelector('[data-testid=theme-transition-veil]')),
        lastMode: window.__icThemeTransition?.lastMode,
        topbar: { top: r.top, height: r.height, width: r.width },
      }
    })()`)
    assert.equal(fallbackCheck.veilSeen, true, 'fallback path must render translucent lamp veil when startViewTransition is absent')
    assert.equal(fallbackCheck.veilLeftover, false, 'fallback veil must self-clean after transition')
    assert.equal(fallbackCheck.lastMode, 'fallback')
    assert.deepEqual(fallbackCheck.topbar, preFallbackTopbar)
    sharedEvidenceReport.checks.themeFallback = fallbackCheck

    const tideLight = await evaluate(`(() => {
      const cs = getComputedStyle(document.documentElement)
      return {
        palette: document.documentElement.dataset.palette,
        theme: document.documentElement.dataset.theme,
        base: cs.getPropertyValue('--surface-base').trim().toLowerCase(),
        panel: cs.getPropertyValue('--surface-panel').trim().toLowerCase(),
        accent: cs.getPropertyValue('--accent-block').trim().toLowerCase(),
        soft: cs.getPropertyValue('--accent-soft').trim().toLowerCase(),
        textPrimary: cs.getPropertyValue('--text-primary').trim().toLowerCase(),
      }
    })()`)
    assert.deepEqual(tideLight, { palette: 'tide', theme: 'light', base: '#fffefb', panel: '#f5f4f1', accent: '#00668c', soft: '#d4eaf7', textPrimary: '#1d1c1c' })
    const tideLightControls = await measureControlContrast('Tide light')
    await snap('12-tide-workbench-light')
    await openBuildDrawer('12b-tide-drawer-light')
    await key('Escape')
    await wait("!document.querySelector('.ic-drawer')")
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"设置\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=palette-tide]'))")
    await snap('12c-tide-settings-light')
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"工作台\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=kanban-grid]'))")
    sharedEvidenceReport.checks.tidePalette = {
      dark: tideDark,
      light: tideLight,
      darkControls: tideDarkControls,
      lightControls: tideLightControls,
    }

    // 9. Mobile 390x844 Tide light & dark topic tree (>= 44px) + real CDP touch send press/rebound
    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await size(390, 844)
    await wait("innerWidth === 390 && Boolean(document.querySelector('.ic-mobile-menu-btn')?.offsetHeight) && Boolean(document.querySelector('.ic-sb-head button:not(.ic-sb-toggle)'))")
    await evaluate("document.querySelector('.ic-mobile-menu-btn').click()")
    await wait("document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0")
    const tideMobileLight = await measureMobileList()
    assert.ok(tideMobileLight.treeRailCount === 0 && tideMobileLight.minRowH >= 44 && tideMobileLight.minBtnH >= 44 && tideMobileLight.rowLeftAligned && tideMobileLight.drawerOverflowX === 0 && tideMobileLight.docOverflowX === 0)
    await snap('14-mobile-390-tide-tree-light')
    // #372 The composer belongs to the topic chat, which a phone opens from its row.
    await evaluate("document.querySelector('.ic-sidebar .ic-topic-row').click()")
    await wait("!document.querySelector('.ic-sidebar.open') && document.querySelector('[data-testid=btn-send-chat]')?.offsetHeight > 0")

    // Real CDP touchStart / touchEnd on mobile send button
    await setTextarea('移动端触屏按压验证')
    await wait("!document.querySelector('[data-testid=btn-send-chat]').disabled")
    const touchSendPt = await centerOf('[data-testid=btn-send-chat]')
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: touchSendPt.x, y: touchSendPt.y }] })
    await wait("document.querySelector('[data-testid=btn-send-chat]').classList.contains('is-pressing')")
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await wait("document.querySelector('[data-testid=btn-send-chat]').classList.contains('is-rebounding')")
    const touchReboundAnim = await evaluate("getComputedStyle(document.querySelector('[data-testid=btn-send-chat]')).animationName")
    assert.equal(touchReboundAnim, 'ic-send-rebound')
    await wait("!document.querySelector('[data-testid=btn-send-chat]').classList.contains('is-rebounding')")

    // Switch mobile Tide to dark + verify phone topbar 「更多」 tray enter/exit/rapid-toggle/Esc-focus-return/outside-click
    await evaluate("document.querySelector('[data-testid=chat-back]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topbar-more]'))")
    await evaluate('document.startViewTransition = window.__origStartVT')
    await evaluate("document.querySelector('[data-testid=topbar-more]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topbar-tools].is-open'))")
    const topbarTrayEnter = await evaluate("getComputedStyle(document.querySelector('[data-testid=topbar-tools]')).animationName")
    assert.equal(topbarTrayEnter, 'ic-pop-enter', 'mobile topbar More tray must animate on enter')
    // Rapid close -> reopen mid-exit
    const trayMidReopen = await reopenMidExit(evaluate, {
      selector: '[data-testid=topbar-tools]',
      closeExpr: "document.querySelector('[data-testid=topbar-more]').click()",
      reopenExpr: "document.querySelector('[data-testid=topbar-more]').click()",
    })
    assert.equal(trayMidReopen.sawClosing, true, 'mobile topbar tray reopen must intercept closing phase')
    await wait("document.querySelector('[data-testid=topbar-tools]')?.dataset?.presence === 'open'")
    // Esc close must animate ic-pop-exit (display:flex + inert while closing, NOT immediate display:none), then return focus to topbar-more
    await armClosingProbe('[data-testid=topbar-tools]')
    await key('Escape')
    await wait("document.querySelector('[data-testid=topbar-tools]')?.dataset?.presence === 'closed'")
    const topbarTrayClose = await evaluate(`({
      probe: window.__closingProbe,
      focusedTestId: document.activeElement?.dataset?.testid || '',
      finalDisplay: getComputedStyle(document.querySelector('[data-testid=topbar-tools]')).display,
    })`)
    assert.equal(topbarTrayClose.probe?.presence, 'closing')
    assert.equal(topbarTrayClose.probe?.animationName, 'ic-pop-exit')
    assert.equal(topbarTrayClose.probe?.display, 'flex', 'topbar tray must stay visible (flex) during exit animation')
    assert.equal(topbarTrayClose.probe?.inert, true)
    assert.equal(topbarTrayClose.focusedTestId, 'topbar-more', 'Esc must return focus to topbar-more button')
    assert.equal(topbarTrayClose.finalDisplay, 'none')
    closingProbes.mobileTopbarTray = { enterAnimation: topbarTrayEnter, ...topbarTrayClose.probe }
    // Outside click also closes tray cleanly
    await evaluate("document.querySelector('[data-testid=topbar-more]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topbar-tools].is-open'))")
    await evaluate("document.querySelector('.ic-phone-head').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))")
    await wait("document.querySelector('[data-testid=topbar-tools]')?.dataset?.presence === 'closed'")

    // Now open tray and switch mobile Tide to dark
    await evaluate("document.querySelector('[data-testid=topbar-more]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topbar-tools].is-open'))")
    await evaluate("document.querySelector('[data-testid=topbar-theme]').click()")
    await wait("document.documentElement.dataset.theme === 'dark' && !document.documentElement.dataset.themeTransition")
    await snap('15-mobile-390-tide-dark')
    await evaluate("document.querySelector('.ic-mobile-menu-btn').click()")
    await wait("document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0")
    const tideMobileDark = await measureMobileList()
    assert.ok(tideMobileDark.treeRailCount === 0 && tideMobileDark.minRowH >= 44 && tideMobileDark.minBtnH >= 44 && tideMobileDark.rowLeftAligned && tideMobileDark.drawerOverflowX === 0)
    await snap('15b-mobile-390-tide-tree-dark')
    await evaluate("document.querySelector('.ic-sb-head button:not(.ic-sb-toggle)').click()")
    await wait("!document.querySelector('.ic-sidebar.open')")

    // Reduced-motion check for mobile topbar tray before returning to desktop
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await wait("matchMedia('(prefers-reduced-motion: reduce)').matches")
    await evaluate("document.querySelector('[data-testid=topbar-more]').click()")
    await wait("Boolean(document.querySelector('[data-testid=topbar-tools].is-open'))")
    const reducedTrayAnim = await evaluate("getComputedStyle(document.querySelector('[data-testid=topbar-tools]')).animationName")
    assert.equal(reducedTrayAnim, 'none')
    await key('Escape')
    await wait("document.querySelector('[data-testid=topbar-tools]')?.dataset?.presence === 'closed'")
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await wait("!matchMedia('(prefers-reduced-motion: reduce)').matches")

    sharedEvidenceReport.checks.mobile = {
      moonLight: moonMobileLight,
      moonDark: moonMobileDark,
      tideLight: tideMobileLight,
      tideDark: tideMobileDark,
      touchReboundAnim,
      topbarTrayEnter,
      reducedTrayAnim,
    }

    // 10. prefers-reduced-motion: reduce (even when startViewTransition is absent: zero veil, zero send transform)
    await send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await size(1440, 900)
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await wait("matchMedia('(prefers-reduced-motion: reduce)').matches")
    await evaluate('document.startViewTransition = undefined; window.__reducedVeilSeen = false; new MutationObserver(() => { if (document.querySelector("[data-testid=theme-transition-veil]")) window.__reducedVeilSeen = true }).observe(document.body, { childList: true })')
    await evaluate("document.querySelector('[data-testid=topbar-theme]').click()")
    await wait("document.documentElement.dataset.theme === 'light'")
    await setTextarea('减动效静态按钮校验')
    await wait("!document.querySelector('[data-testid=btn-send-chat]').disabled")
    const redSendPt = await centerOf('[data-testid=btn-send-chat]')
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: redSendPt.x, y: redSendPt.y, button: 'left', clickCount: 1 })
    const reducedSendTransform = await evaluate("getComputedStyle(document.querySelector('[data-testid=btn-send-chat]')).transform")
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: redSendPt.x, y: redSendPt.y, button: 'left', clickCount: 1 })
    const reducedCore = await evaluate(`({
      themeMode: window.__icThemeTransition?.lastMode,
      veilSeenUnderReduced: window.__reducedVeilSeen,
      sendTransform: ${JSON.stringify(reducedSendTransform)},
    })`)
    assert.equal(reducedCore.themeMode, 'reduced')
    assert.equal(reducedCore.veilSeenUnderReduced, false)
    assert.equal(reducedCore.sendTransform, 'none')

    // Reduced-motion overlay check: modal & Settings FieldHint have animationName === 'none' and unmount immediately on Esc
    await evaluate("document.querySelector('[data-testid=topbar-search-trigger]').click()")
    await wait("Boolean(document.querySelector('[data-testid=command-palette]'))")
    const reducedOverlayAnim = await evaluate("getComputedStyle(document.querySelector('[data-testid=command-palette]')).animationName")
    assert.equal(reducedOverlayAnim, 'none')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=command-palette]')")
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"设置\"]').click()")
    await wait("Boolean(document.querySelector('.ic-field-hint-btn'))")
    await evaluate("document.querySelector('.ic-field-hint-btn').click()")
    await wait("Boolean(document.querySelector('[data-testid=field-hint-pop]'))")
    const reducedFieldHintAnim = await evaluate("getComputedStyle(document.querySelector('[data-testid=field-hint-pop]')).animationName")
    assert.equal(reducedFieldHintAnim, 'none')
    await key('Escape')
    await wait("!document.querySelector('[data-testid=field-hint-pop]')")
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"工作台\"]').click()")
    await wait("Boolean(document.querySelector('[data-testid=kanban-grid]'))")
    reducedCore.overlayAnim = reducedOverlayAnim
    reducedCore.fieldHintAnim = reducedFieldHintAnim
    sharedEvidenceReport.checks.reducedMotionCore = reducedCore

    // 11. Decoupled global achievement observation + Fireworks background wave timer freeze + 2-tab race:
    // Scenario 1: Project A card ('td-scope-a') completed while Tab 1 switched to Project B ('aurora') scope ->
    //   observed via App's decoupled global SSE channel (NOT window.__icAchievements.record), counted strictly once,
    //   even after returning to Project A / all scope; simultaneously tests 2-tab race & Fireworks background wave freeze!
    // Scenario 2: Tab 2 opened FIRST-LOAD directly in Project A ('atlas') scope (Project B cards never in initial get-state) ->
    //   Project B card ('td-scope-b') completes via real kernel RPC -> counted immediately (count = 2).
    // Scenario 3: Reload Tab 2 -> historical & previously completed cards NEVER re-trigger or double-count.
    // Race 2 & 3: Concurrent distinct 2-tab ACID race (count = 9) + reduced-motion 10th milestone via real kernel RPC + Esc.
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await evaluate('document.startViewTransition = window.__origStartVT')
    await wait("Boolean(document.querySelector('[data-testid=topbar-sse-status][data-sse-status=\"connected\"]') && window.__icAchievements)")
    await evaluate('window.__icAchievements.reset()')

    // Switch Tab 1 to Project B ('aurora') so Project A card 'td-scope-a' is completely OUTSIDE Tab 1's get-state!
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('.ic-sidebar .ic-nav-item')].find(el => el.textContent.includes('极光观测'))
      btn?.click()
    })()`)
    await wait("document.querySelector('.ic-topbar-title')?.textContent?.includes('极光观测') && !document.querySelector('[data-testid=todo-card-td-scope-a]')")

    // Open Tab 2 fresh directly on default Project A ('atlas') with boardScope='project' (Project B 'td-scope-b' NEVER in initial get-state!)
    page2 = await openPage(debugPort, { newTab: true })
    await page2.send('Page.enable')
    await page2.send('Page.addScriptToEvaluateOnNewDocument', {
      source: '(() => { const ES = window.EventSource; window.__sseOpen = false; window.EventSource = function(...a) { const es = new ES(...a); es.addEventListener("open", () => { window.__sseOpen = true }); return es }; window.EventSource.prototype = ES.prototype })()',
    })
    await page2.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await page2.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })
    await page2.send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await waitFor(() => page2.evaluate("Boolean(window.__sseOpen && document.querySelector('[data-testid=kanban-grid]') && document.querySelector('[data-testid=todo-card-td-scope-a]') && !document.querySelector('[data-testid=todo-card-td-scope-b]') && window.__icAchievements)"), 'page2 sse open & project-A scope ready')

    // Bring Tab 1 (viewing Project B!) to front, focus composer, then complete Project A card via REAL kernel RPC!
    await send('Page.bringToFront')
    await evaluate("document.querySelector('[data-testid=chat-composer-input]').focus()")
    const focusedBefore = await evaluate("document.activeElement?.dataset?.testid")
    // Arm zero-polling in-page MutationObservers on both tabs BEFORE completing the card, race them
    // concurrently with the RPC (do NOT await rpc before racing!), and freeze the winner immediately
    // with zero intermediate CDP round-trips so wave 2 (260ms) / wave 3 (560ms) can never expire under load.
    const obs1 = await armInPageObserver(evaluate, {
      key: '__icAchWin1',
      readyExpr: "Boolean(document.querySelector('[data-testid=achievement-celebration]')) && (window.__icFireworks?.liveParticles || 0) > 0 && (window.__icFireworks?.pendingWaves || 0) > 0",
      timeoutMs: 15_000,
    })
    const obs2 = await armInPageObserver(page2.evaluate, {
      key: '__icAchWin2',
      readyExpr: "Boolean(document.querySelector('[data-testid=achievement-celebration]')) && (window.__icFireworks?.pendingWaves || 0) > 0",
      timeoutMs: 15_000,
    })
    let firstWinner, winner, loser, rpcPromise
    try {
      const w1 = evaluate('window.__icAchWin1.promise').then(r => ({ tab: 1, r }))
      const w2 = page2.evaluate('window.__icAchWin2.promise').then(r => ({ tab: 2, r }))
      rpcPromise = rpc(kernel.base, 'todo-action', { todoId: 'td-scope-a', action: 'complete', force: true })
      firstWinner = await Promise.race([w1, w2])
      assert.equal(firstWinner.r.ok, true, 'one tab must celebrate milestone 1 via live core.todo.completed SSE')
      winner = firstWinner.tab === 1 ? page : page2
      loser = firstWinner.tab === 1 ? page2 : page

      if (firstWinner.tab === 2) {
        const wave1Obs = await armInPageObserver(winner.evaluate, {
          key: '__icAchWave1',
          readyExpr: '!document.hidden && (window.__icFireworks?.liveParticles || 0) > 0 && (window.__icFireworks?.pendingWaves || 0) > 0',
          timeoutMs: 10_000,
          pollMs: 5,
        })
        try {
          const wave1P = winner.evaluate('window.__icAchWave1.promise')
          await winner.send('Page.bringToFront')
          const w1Res = await wave1P
          assert.equal(w1Res.ok, true, 'winner wave 1 live with pending waves after foregrounding')
        } finally {
          await wave1Obs.cleanup()
        }
      }
      if (evidence) {
        mkdirSync(evidence, { recursive: true })
        const { data } = await winner.send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(evidence, '13-achievement-fireworks-light.png'), Buffer.from(data, 'base64'))
      }

      // Freeze immediately before wave 2 (260ms) / wave 3 (560ms) can fire!
      await loser.send('Page.bringToFront')
    } finally {
      await rpcPromise?.catch(() => {})
      await Promise.all([obs1.cleanup(), obs2.cleanup()])
    }
    await waitFor(() => winner.evaluate('document.hidden === true'), 'winner hidden after tab switch')
    const fwFrozen0 = await winner.evaluate('({ hidden: document.hidden, ...window.__icFireworks })')
    assert.equal(fwFrozen0.hidden, true)
    assert.equal(fwFrozen0.runningTimers, 0, 'visibilitychange must pause pending wave timers immediately')
    assert.ok(fwFrozen0.liveParticles > 0 && fwFrozen0.pendingWaves > 0)

    // Cross-tab deduplication & focus checks run while winner's wave timers remain safely frozen in background.
    // Note: winner is intentionally hidden (rAF paused), so only flush frames on the foreground loser tab.
    await waitFor(() => page2.evaluate(`Boolean(document.querySelector('[data-flip-id="td-scope-a"][data-lane="done"]'))`), 'page2 rendered completed td-scope-a')
    await settleFrames(loser.evaluate, 2)
    const [state1, state2] = await Promise.all([
      evaluate(`(async () => {
        const el = document.querySelector('[data-testid=achievement-celebration]')
        return {
          shown: Boolean(el),
          milestone: Number(el?.dataset?.milestone || 0),
          tier: el?.dataset?.tier || '',
          role: el?.getAttribute('role') || '',
          title: el?.querySelector('.ic-achievement-title')?.textContent || '',
          quote: el?.querySelector('.ic-achievement-quote')?.textContent || '',
          hasCanvas: Boolean(document.querySelector('[data-testid=achievement-fireworks-canvas]')),
          fireworksLaunches: window.__icFireworks?.launches || 0,
          activeFocus: document.activeElement?.dataset?.testid || '',
          rec: await window.__icAchievements.readAsync(),
        }
      })()`),
      page2.evaluate(`(async () => {
        const el = document.querySelector('[data-testid=achievement-celebration]')
        return { shown: Boolean(el), milestone: Number(el?.dataset?.milestone || 0), rec: await window.__icAchievements.readAsync() }
      })()`),
    ])
    const shownCount = Number(state1.shown) + Number(state2.shown)
    assert.equal(shownCount, 1, `exactly 1 tab across browser celebrates milestone #1, got tab1=${state1.shown} tab2=${state2.shown}`)
    assert.equal(state1.rec.count, 1, 'same completion key must not double-count across 2 tabs')
    assert.deepEqual(state1.rec.milestones, [1])
    assert.equal(state1.activeFocus, focusedBefore, 'achievement banner must not steal focus')
    const winnerState = state1.shown ? state1 : state2
    assert.equal(winnerState.milestone, 1)

    const [fwFrozen1, fwFrozen2] = await observeFrozenWaves(winner, loser, signal)
    assert.equal(fwFrozen1.hidden, true)
    assert.equal(fwFrozen1.runningTimers, 0)
    assert.equal(fwFrozen1.liveParticles, fwFrozen0.liveParticles, 'background tab must NOT spawn wave 2 particles')
    assert.equal(fwFrozen1.pendingWaves, fwFrozen0.pendingWaves)
    assert.equal(fwFrozen1.frames, fwFrozen0.frames, 'background tab must NOT tick rAF')

    assert.equal(fwFrozen2.hidden, true)
    assert.equal(fwFrozen2.runningTimers, 0)
    assert.equal(fwFrozen2.liveParticles, fwFrozen0.liveParticles, 'background tab must NOT spawn wave 3 particles')
    assert.equal(fwFrozen2.pendingWaves, fwFrozen0.pendingWaves)
    assert.equal(fwFrozen2.frames, fwFrozen0.frames)

    // Bring winner back to foreground -> frozen waves resume and later clean up completely on 4.2s auto-close!
    await winner.send('Page.bringToFront')
    await waitFor(
      () => winner.evaluate(`!document.hidden && (window.__icFireworks?.pendingWaves === 0 || !window.__icFireworks?.active) && (window.__icFireworks?.peak || 0) > ${fwFrozen0.liveParticles} && (window.__icFireworks?.frames || 0) > ${fwFrozen0.frames}`),
      'resumed delayed waves play after returning to foreground',
    )
    const fwResumed = await winner.evaluate('({ ...window.__icFireworks })')

    // Verify natural 4.2s auto-close + complete fireworks canvas, rAF & wave timer cleanup
    await waitFor(
      () => winner.evaluate("!document.querySelector('[data-testid=achievement-celebration]') && !document.querySelector('[data-testid=achievement-fireworks-canvas]') && !window.__icFireworks?.active && window.__icFireworks?.liveParticles === 0 && window.__icFireworks?.pendingWaves === 0 && window.__icFireworks?.runningTimers === 0"),
      '4.2s auto-close & full fireworks DOM/rAF/timer cleanup',
    )

    // Scenario 1 return check: switch Tab 1 back to Project A ('星图工坊') and 'all' scope -> count stays strictly 1!
    await send('Page.bringToFront')
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('.ic-sidebar .ic-nav-item')].find(el => el.textContent.includes('星图工坊'))
      btn?.click()
    })()`)
    await wait("document.querySelector('.ic-topbar-title')?.textContent?.includes('星图工坊') && Boolean(document.querySelector('[data-flip-id=\"td-scope-a\"][data-lane=\"done\"]'))")
    await evaluate("document.querySelector('[data-testid=board-scope-all]')?.click()")
    await wait("Boolean(document.querySelector('[data-testid=todo-card-td-scope-b]'))")
    await evaluate("document.querySelector('[data-testid=board-scope-project]')?.click()")
    await wait("!document.querySelector('[data-testid=todo-card-td-scope-b]')")
    const afterReturn = await evaluate('window.__icAchievements.readAsync()')
    assert.equal(afterReturn.count, 1, 'returning to Project A & all-scope after out-of-scope completion must NEVER double-count')

    // Scenario 2: Both tabs are in Project A ('atlas') scope (Tab 2 opened directly in Project A and NEVER saw Project B!)
    // Complete Project B card 'td-scope-b' via REAL kernel RPC -> App global observer counts it immediately!
    await rpc(kernel.base, 'todo-action', { todoId: 'td-scope-b', action: 'complete', force: true })
    await waitFor(
      () => page2.evaluate('(async () => (await window.__icAchievements.readAsync()).count === 2)()'),
      'first-load project-A tab observes & counts Project B completion via global channel',
    )
    const afterCrossProj = await page2.evaluate('window.__icAchievements.readAsync()')
    assert.equal(afterCrossProj.count, 2)
    assert.ok(afterCrossProj.seenKeys.some(k => k.startsWith('done:td-scope-b:')))

    // Scenario 3: Reload Tab 2 -> neither historical done cards (td-done-1..3) nor today's completed cards re-trigger!
    await page2.send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await waitFor(() => page2.evaluate("Boolean(window.__sseOpen && document.querySelector('[data-testid=kanban-grid]') && window.__icAchievements && (window.__icRpcLog || []).some(r => r.name === 'get-state' && r.ok))"), 'page2 reloaded & initial state applied')
    await settleFrames(page2.evaluate, 2)
    const afterReload = await page2.evaluate(`(async () => ({
      shown: Boolean(document.querySelector('[data-testid=achievement-celebration]')),
      rec: await window.__icAchievements.readAsync(),
    }))()`)
    assert.equal(afterReload.shown, false, 'reload must not re-trigger celebration for historical or already-counted done cards')
    assert.equal(afterReload.rec.count, 2)
    assert.deepEqual(afterReload.rec.milestones, [1])

    // Race 2: Concurrent DISTINCT completions across Tab 1 & Tab 2 via atomic IndexedDB recorder (zero lost counts!)
    const [raceRes1, raceRes2] = await Promise.all([
      evaluate(`window.__icAchievements.record([
        { id: 'race-a1', title: '并发卡 A1', updatedAt: 1001 },
        { id: 'race-a2', title: '并发卡 A2', updatedAt: 1002 },
        { id: 'race-a3', title: '并发卡 A3', updatedAt: 1003 },
        { id: 'race-a4', title: '并发卡 A4', updatedAt: 1004 },
      ])`),
      page2.evaluate(`window.__icAchievements.record([
        { id: 'race-b1', title: '并发卡 B1', updatedAt: 1005 },
        { id: 'race-b2', title: '并发卡 B2', updatedAt: 1006 },
        { id: 'race-b3', title: '并发卡 B3', updatedAt: 1007 },
      ])`),
    ])
    const [afterDistinct1, afterDistinct2] = await Promise.all([
      evaluate('window.__icAchievements.readAsync()'),
      page2.evaluate('window.__icAchievements.readAsync()'),
    ])
    assert.equal(raceRes1.added + raceRes2.added, 7)
    assert.equal(afterDistinct1.count, 9, 'concurrent distinct cards across 2 tabs lose ZERO counts (2 + 4 + 3 = 9)')
    assert.equal(afterDistinct2.count, 9, 'tab2 sees identical linearized count = 9')
    assert.equal(afterDistinct1.seenKeys.length, 9)
    const afterDistinct = afterDistinct1

    // Race 3: Reduced-motion 10th milestone via REAL kernel RPC + Esc dismiss
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await page2.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await wait("matchMedia('(prefers-reduced-motion: reduce)').matches")
    await waitFor(() => page2.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"), 'reduced motion on page2')

    await rpc(kernel.base, 'todo-action', { todoId: 'td-todo-1', action: 'complete', force: true })
    await waitFor(async () => {
      const [m1, m2] = await Promise.all([
        evaluate("document.querySelector('[data-testid=achievement-celebration]')?.dataset?.milestone === '10'"),
        page2.evaluate("document.querySelector('[data-testid=achievement-celebration]')?.dataset?.milestone === '10'"),
      ])
      return m1 || m2
    }, 'milestone 10 shown in one tab')
    await waitFor(async () => {
      const [d1, d2] = await Promise.all([
        evaluate(`Boolean(document.querySelector('[data-flip-id="td-todo-1"][data-lane="done"]'))`),
        page2.evaluate(`Boolean(document.querySelector('[data-flip-id="td-todo-1"][data-lane="done"]'))`),
      ])
      return d1 && d2
    }, 'both tabs processed td-todo-1 done SSE')
    // Tab 1 is foreground while page2 is in the background (rAF paused when hidden).
    await settleFrames(evaluate, 2)

    const [m10Tab1, m10Tab2] = await Promise.all([
      evaluate(`(async () => ({
        shown: Boolean(document.querySelector('[data-testid=achievement-celebration]')),
        milestone: Number(document.querySelector('[data-testid=achievement-celebration]')?.dataset?.milestone || 0),
        tier: document.querySelector('[data-testid=achievement-celebration]')?.dataset?.tier || '',
        hasCanvas: Boolean(document.querySelector('[data-testid=achievement-fireworks-canvas]')),
        count: (await window.__icAchievements.readAsync()).count,
      }))()`),
      page2.evaluate(`({
        shown: Boolean(document.querySelector('[data-testid=achievement-celebration]')),
        milestone: Number(document.querySelector('[data-testid=achievement-celebration]')?.dataset?.milestone || 0),
        hasCanvas: Boolean(document.querySelector('[data-testid=achievement-fireworks-canvas]')),
      })`),
    ])
    assert.equal(Number(m10Tab1.shown) + Number(m10Tab2.shown), 1, 'milestone #10 celebrated in exactly 1 tab')
    assert.equal(m10Tab1.count, 10)
    assert.equal(m10Tab1.hasCanvas, false)
    assert.equal(m10Tab2.hasCanvas, false)

    const winner10 = m10Tab1.shown ? page : page2
    await winner10.send('Page.bringToFront')
    if (evidence) {
      const { data } = await winner10.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, '16-reduced-motion-desktop-light.png'), Buffer.from(data, 'base64'))
    }
    for (const type of ['keyDown', 'keyUp']) {
      await winner10.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    }
    await waitFor(() => winner10.evaluate("!document.querySelector('[data-testid=achievement-celebration]')"), 'Esc dismisses achievement')

    sharedEvidenceReport.checks.fireworksBackgroundFreeze = {
      frozenParticles: fwFrozen0.liveParticles,
      frozenPendingWaves: fwFrozen0.pendingWaves,
      afterWave2HiddenParticles: fwFrozen1.liveParticles,
      afterWave3HiddenParticles: fwFrozen2.liveParticles,
      resumedPeakParticles: fwResumed.peak,
      cleanedUp: true,
    }
    sharedEvidenceReport.checks.achievementCrossTab = {
      outOfScopeProjectACountedOnce: afterReturn.count,
      firstLoadOtherProjectCounted: afterCrossProj.count,
      reloadNoDuplicate: !afterReload.shown && afterReload.rec.count === 2,
      milestone1ShownTabs: shownCount,
      milestone1Record: state1.rec,
      autoClosedCleanly: true,
      concurrentDistinctCount: afterDistinct.count,
      milestone10ShownTabs: Number(m10Tab1.shown) + Number(m10Tab2.shown),
      milestone10ReducedNoCanvas: true,
      escDismissed: true,
    }
    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      writeFileSync(join(evidence, 'measurements.json'), JSON.stringify(sharedEvidenceReport, null, 2) + '\n')
    }
  } catch (err) {
    const diagExpr = `JSON.stringify({ hidden: document.hidden, pageHidden: document.documentElement.dataset.pageHidden, card: document.querySelector('[data-testid=achievement-celebration]')?.dataset || null, canvas: Boolean(document.querySelector('[data-testid=achievement-fireworks-canvas]')), fw: window.__icFireworks || null, rec: window.__icAchievements?.read?.() || null })`
    if (page) {
      t.diagnostic('page1: ' + await page.evaluate(diagExpr).catch(() => ''))
      t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 600)').catch(() => ''))
    }
    if (page2) t.diagnostic('page2: ' + await page2.evaluate(diagExpr).catch(() => ''))
    throw err
  } finally {
    unwatch()
    page2?.close()
    page?.close()
    await Promise.all([stop(browser?.proc), stop(kernel?.proc)])
    // Browser profile teardown can need the extra retries; removeTempRoot then releases the #150 registration.
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    removeTempRoot(root)
  }
})
