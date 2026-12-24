// @tier render @area ops settings
// #360 Real Chromium: Diagnostics shows how the previous run ended and what held the event loop, in every state.
// The samples are injected into a real core and read through the real RPC.
// IC_K360_EVIDENCE=1 writes after-*.png to evidence/k360-visual/, and with IC_K360_BASELINE=<unpacked and built base
// commit> the matching before-*.png (see evidence/k360-visual/capture.mjs). The dashed frame is drawn by this file.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { closePageServer, openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidenceDir = process.env.IC_K360_EVIDENCE === '1' ? evidenceOut('k360-visual') : ''
const baseline = process.env.IC_K360_BASELINE || ''
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const PANEL = '[data-testid="diag-runtime-pulse"]'
const at = (day, h, m, s) => Date.UTC(2026, 11, day, h - 8, m, s) // Beijing time

const stall = (startedAt, durationMs) => ({ startedAt, durationMs, meanMs: 60, p99Ms: 40, suspectedSleep: false })
const sleep = (startedAt, durationMs) => ({ startedAt, durationMs, meanMs: null, p99Ms: null, suspectedSleep: true })
const STALLS = [
  stall(at(23, 21, 14, 9), 3240), stall(at(23, 18, 2, 51), 2130), sleep(at(23, 0, 31, 7), 28_920_000),
  stall(at(22, 22, 47, 33), 5870), sleep(at(22, 12, 5, 40), 64_000), stall(at(22, 9, 20, 18), 2480), stall(at(22, 9, 1, 2), 2010),
]
const exit = fields => ({ clean: false, at: null, signal: null, exitCode: null, fault: null, ...fields })
const STATES = {
  calm: { lastExit: exit({ clean: true, reason: 'stopped', at: at(22, 8, 55, 12), signal: 'SIGTERM', exitCode: 0 }), events: [] },
  stalls: {
    lastExit: exit({
      reason: 'killed', lastWriteAt: at(22, 8, 55, 12),
      fault: { source: 'unhandledRejection', at: at(22, 8, 54, 40), name: 'Error', message: 'connect ECONNREFUSED 127.0.0.1:47101' },
    }),
    events: STALLS,
  },
  crash: {
    lastExit: exit({
      reason: 'uncaughtException', at: at(22, 8, 55, 12), exitCode: 1,
      fault: { source: 'uncaughtException', at: at(22, 8, 55, 12), name: 'TypeError', message: "Cannot read properties of undefined (reading '…')" },
    }),
    events: STALLS.slice(0, 1),
  },
  cut: { lastExit: exit({ reason: 'incomplete', at: at(22, 8, 55, 12), signal: 'SIGTERM', exitCode: 0 }), events: STALLS.slice(2, 3) },
  first: { lastExit: null, events: [] },
}

renderTest('#360 诊断页显示上次退出与近期卡顿：各状态、中英、明暗、桌面与手机', {
  skip: binary ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 120_000,
}, async signal => {
  const root = makeTempRoot('ic-k360-render-')
  const cores = []
  const { uptime } = process
  process.uptime = () => 133_860 // the cores run in this process, and the samples are up to 37 hours old
  let browser
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    const page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__errors = []
      addEventListener('error', e => window.__errors.push(String(e.message || e)))
      addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.message || e.reason)))` })
    const wait = (js, what) => waitFor(() => evaluate(js), undefined, what, signal)
    const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`)
    const has = selector => `!!document.querySelector(${JSON.stringify(selector)})`

    // One core and server per state, on its own data.
    async function serving(state, use, { create = createCoreEngine, serve = createStandaloneServer, options = {} } = {}) {
      const dir = join(root, `core-${cores.length}`)
      const { lastExit, events } = STATES[state]
      const shown = [...events]
      const core = create({ dataDir: dir, workspaceDir: dir, log: quiet, lastExit, pulse: { warnMs: 2000, events: () => shown } })
      cores.push(core)
      await core.dispatchRpc('save-settings', { onboardingCompleted: true })
      const server = serve({ core, log: quiet, ...options })
      const { port } = await server.listen(0, '127.0.0.1')
      try { await use(`http://127.0.0.1:${port}`, shown) } finally { await closePageServer(server, [page], signal) }
    }
    async function openDiagnostics(origin, { w = 1200, h = 860, theme = 'light', locale = 'zh', ready = `${PANEL} [data-testid="diag-last-exit"]` } = {}) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 })
      await openWithPreferences(page, `${origin}/?theme=${theme}&welcome=0`, { locale, 'welcome-seen': '1' }, signal)
      if (w < 600) await click(`.ic-topbar button[aria-label="${locale === 'zh' ? '打开导航' : 'Open navigation'}"]`)
      const gear = `.ic-sb-foot button[aria-label="${locale === 'zh' ? '设置' : 'Settings'}"]`
      await wait(has(gear), 'settings button')
      await click(gear)
      await wait(has('[data-testid="settings-open-diagnostics"]'), 'diagnostics link')
      await click('[data-testid="settings-open-diagnostics"]')
      await wait(`${has(ready)} && ${has('[data-testid="doctor-checks"], [data-testid="diag-doctor-card"] .ic-inline-empty')} && !${has('[data-testid="diag-loading"]')}`, 'diagnostics loaded')
    }
    const read = () => evaluate(`(() => {
      const panel = document.querySelector(${JSON.stringify(PANEL)})
      const text = id => panel.querySelector('[data-testid="' + id + '"]')?.innerText.replace(/\\s+/g, ' ').trim() ?? null
      const edge = panel.getBoundingClientRect().right
      return {
        status: text('diag-last-exit-status'), exit: text('diag-last-exit'), empty: text('diag-stalls-empty'), toggle: text('diag-stalls-toggle'),
        rows: [...panel.querySelectorAll('[data-testid="diag-stalls"] li')].map(li => [...li.children].map(c => c.innerText.trim())),
        clipped: [...panel.querySelectorAll('*')].filter(el => el.getBoundingClientRect().right > edge + 0.5 || el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline').map(el => el.className || el.tagName),
        hint: text('diag-pulse-hint'),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, errors: window.__errors,
      }
    })()`)

    const seen = {}
    for (const state of Object.keys(STATES)) {
      await serving(state, async (origin, shown) => {
        await openDiagnostics(origin)
        seen[state] = await read()
        for (const view of [{ w: 390, h: 844, theme: 'dark' }, { w: 360, h: 740, locale: 'en' }]) {
          await openDiagnostics(origin, view)
          const got = await read()
          assert.deepEqual([got.clipped, got.overflowX, got.errors], [[], 0, []], `${state} ${JSON.stringify(view)}`)
          if (view.locale === 'en') assert.doesNotMatch(JSON.stringify(got), /\p{Script=Han}/u, `${state}: English only`)
        }
        if (state === 'stalls') {
          await openDiagnostics(origin)
          await click('[data-testid="diag-stalls-toggle"]')
          await wait(`document.querySelectorAll('[data-testid="diag-stalls"] li').length === ${STALLS.length}`, 'all stalls')
          assert.equal((await read()).toggle, '只看最近几条')
          // A new stall appears with the page's refresh button.
          shown.unshift(stall(at(23, 21, 30, 0), 2700))
          await click('[data-testid="diag-refresh-btn"]')
          await wait(`document.querySelectorAll('[data-testid="diag-stalls"] li').length === ${STALLS.length + 1}`, 'refreshed')
        }
      })
    }
    for (const [state, got] of Object.entries(seen)) assert.deepEqual([got.clipped, got.overflowX, got.errors], [[], 0, []], state)
    assert.deepEqual([seen.calm.status, seen.calm.rows, seen.calm.empty, seen.calm.toggle], ['上次正常退出', [], '近期无超过阈值的卡顿', null])
    assert.match(seen.calm.exit, /^正常停机 退出时间 12\/22 08:55:12 · 信号 SIGTERM$/)
    assert.equal(seen.calm.hint, '本次已运行 37h 11m。停顿超过 2 秒才记录，重启后清空，时间均为北京时间。')
    assert.equal(seen.stalls.status, '上次异常退出')
    assert.match(seen.stalls.exit, /^被强制结束或断电 退出时间未记录，最后一次写库 12\/22 08:55:12 退出前最近一次未处理的错误（12\/22 08:54:40）： Error: connect ECONNREFUSED/)
    assert.deepEqual(seen.stalls.rows.slice(0, 3), [
      ['12/23 21:14:09', '3.2s', '内核卡顿'], ['12/23 18:02:51', '2.1s', '内核卡顿'], ['12/23 00:31:07', '8h 2m', '疑似系统休眠'],
    ])
    assert.deepEqual([seen.stalls.rows.length, seen.stalls.empty, seen.stalls.toggle], [5, null, '显示全部 7 条'])
    assert.match(seen.crash.exit, /^程序出错退出 退出时间 12\/22 08:55:12 · 退出码 1 TypeError: Cannot read/)
    assert.match(seen.cut.exit, /^停机没有走完 开始停机 12\/22 08:55:12 · 信号 SIGTERM · 退出码 0$/)
    assert.deepEqual([seen.first.status, seen.first.exit], [null, '没有上次运行的记录'])

    if (!evidenceDir) return
    mkdirSync(evidenceDir, { recursive: true })
    const from = path => import(pathToFileURL(join(baseline, path)).href)
    const old = baseline && {
      create: (await from('src/core/index.mjs')).createCoreEngine, serve: (await from('src/server.mjs')).createStandaloneServer,
      options: { webDistDir: join(baseline, 'web/dist') },
    }
    const VIEWS = { stalls: [[1200, 860, 'light'], [1200, 860, 'dark'], [390, 844, 'light']], calm: [[1200, 860, 'light'], [390, 844, 'dark']] }
    for (const [kind, build] of [['after', {}], ...(old ? [['before', old]] : [])]) for (const [state, views] of Object.entries(VIEWS)) {
      await serving(state, async origin => {
        for (const [w, h, theme] of views) {
          const card = kind === 'after' ? PANEL : '[data-testid="diag-health-stack"]'
          await openDiagnostics(origin, { w, h, theme, ready: card })
          // Both pictures keep the environment check above and the memory statistics below the changed place.
          await evaluate(`(() => {
            const doctor = document.querySelector('[data-testid="diag-doctor-card"]')
            doctor.style.scrollMarginTop = '96px' // below the sticky section links
            doctor.scrollIntoView({ block: 'start' })
            return true
          })()`)
          await evaluate(`(() => {
            const after = ${kind === 'after'}
            const box = document.querySelector(after ? ${JSON.stringify(PANEL)} : '[data-testid="memory-governance-stats"]').getBoundingClientRect()
            const top = after ? box.top - 4 : box.top - 8, height = after ? box.height + 8 : 0
            const mark = document.createElement('div')
            mark.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;border:2px dashed #d6006c;border-radius:6px;left:' + (box.left - 4) + 'px;top:' + top + 'px;width:' + (box.width + 8) + 'px;height:' + height + 'px'
            const tag = document.createElement('div')
            tag.textContent = after ? '新增：上次退出与近期卡顿' : '改动前：这里没有退出和卡顿信息'
            tag.style.cssText = 'position:absolute;right:8px;top:-11px;padding:1px 6px;border-radius:4px;background:#d6006c;color:#fff;font:600 11px/16px system-ui;white-space:nowrap'
            mark.append(tag); document.body.append(mark); return true
          })()`)
          await settleFrames(evaluate, 2)
          await wait(`document.getAnimations().every(a => a.playState !== 'running' || a.effect.getComputedTiming().endTime === Infinity)`, 'transitions finished')
          writeFileSync(join(evidenceDir, `${kind}-${state}-${w}-${theme}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
        }
      }, build)
    }
  } finally {
    process.uptime = uptime
    unwatch()
    await stop(browser?.proc)
    for (const core of cores) core.dispose?.()
    removeTempRoot(root)
  }
})
