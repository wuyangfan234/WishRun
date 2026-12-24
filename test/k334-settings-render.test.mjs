// @tier render @area settings
// #334 Real Chromium: the "visual blocks in Lead chats" switch in Settings, and the reply table in Diagnostics.
//  - the switch is on by default, a click is stored by the kernel, and a reload still shows the stored value
//  - Diagnostics lists the prose length the over-limit verdict is based on, not the whole reply with its chart JSON
// IC_K334_EVIDENCE=1 writes after-*.png to evidence/k334-visual/; IC_K334_BASELINE_DIST=<web/dist of the base commit>
// adds before-*.png of the same data in the old UI (see evidence/k334-visual/capture.mjs). The dashed frames and
// numbers in those images are drawn by this file, they are not part of the product.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { buildReplyLengthMeta, countReplyChars } from '../src/shared/reply-length.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidenceDir = process.env.IC_K334_EVIDENCE === '1' ? evidenceOut('k334-visual') : ''
const baselineDist = process.env.IC_K334_BASELINE_DIST || ''
const LIMIT = 400
const SWITCH = '[data-testid="switch-chief-visual-blocks"]'
const AUTO = '[data-testid="switch-new-topic-autopilot-default"]'
const TABLE = '[data-testid="diag-replies-table"]'

const CHART = `\`\`\`wishrun-visual\n${JSON.stringify({
  v: 1, type: 'line', title: '最近 8 次全量门禁耗时', summary: '#916 启用多槽并发后连续 3 次下降，最近一次 217 秒', unit: '秒', asOf: '2026-12-21 20:00',
  series: [{ name: '门禁耗时', points: [['#911', 441], ['#912', 468], ['#913', 512], ['#914', 530], ['#915', 645], ['#916', 402], ['#917', 288], ['#918', 217]] }],
})}\n\`\`\``
const REPLIES = [`门禁变快了，最近一次 217 秒。\n\n${CHART}`, `${'这段正文超过了设置的上限。'.repeat(35)}\n\n${CHART}`, '两张卡都已合入。']

renderTest('k334 设置页开关即点即存、刷新后保持；诊断页字数与超限判定同一口径', {
  skip: binary ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 120_000,
}, async signal => {
  const root = makeTempRoot('ic-k334-render-')
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace') })
  const webs = []
  let browser, oldCore
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    const seed = async target => {
      await target.dispatchRpc('save-settings', { onboardingCompleted: true, chiefReplyMaxChars: LIMIT })
      const topic = target.db.createTopic({ title: '示例：门禁耗时' })
      for (const content of REPLIES) target.db.appendTopicMessage(topic.id, { role: 'assistant', content, meta: buildReplyLengthMeta(content, LIMIT) })
    }
    const listen = async web => { webs.push(web); return `http://127.0.0.1:${(await web.listen(0)).port}` }
    await seed(core)
    const base = await listen(createStandaloneServer({ core }))
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    const page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__errors = []
      addEventListener('error', e => window.__errors.push(String(e.message || e)))
      addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.message || e.reason)))` })
    const wait = (js, what) => waitFor(() => evaluate(js), undefined, what, signal)
    const has = selector => `!!document.querySelector(${JSON.stringify(selector)})`
    const checked = () => evaluate(`document.querySelector(${JSON.stringify(SWITCH)}).getAttribute('aria-checked')`)
    const openSettings = async ({ origin = base, w = 1440, h = 1000, theme = 'light', locale = 'zh', tab = '', ready = SWITCH } = {}) => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 })
      await openWithPreferences(page, `${origin}/?theme=${theme}&welcome=0`, { locale, 'welcome-seen': '1' }, signal)
      const gear = `.ic-sb-foot button[aria-label="${locale === 'zh' ? '设置' : 'Settings'}"]`
      if (w < 600) await evaluate(`document.querySelector('.ic-topbar button[aria-label="打开导航"]').click(); true`)
      await wait(has(gear), 'settings button')
      await evaluate(`document.querySelector(${JSON.stringify(gear)}).click(); true`)
      if (tab) {
        await wait(has('[data-testid="settings-open-diagnostics"]'), 'diagnostics link')
        await evaluate(`document.querySelector('[data-testid="settings-open-diagnostics"]').click(); true`)
        await wait(has('[data-testid="diag-toggle-replies"]'), 'reply statistics')
        await evaluate(`(() => { const b = document.querySelector('[data-testid="diag-toggle-replies"]'); if (b.getAttribute('aria-expanded') !== 'true') b.click(); return true })()`)
      }
      await wait(has(ready), `${ready} rendered`)
      await evaluate(`document.querySelector(${JSON.stringify(ready)}).scrollIntoView({ block: 'center' }); true`)
      await settleFrames(evaluate, 2)
    }
    const row = () => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SWITCH)}); const box = el.getBoundingClientRect(); const row = el.closest('.ic-set-row') || el.parentElement.parentElement
      return { text: row.innerText, autoRight: document.querySelector(${JSON.stringify(AUTO)}).getBoundingClientRect().right, right: box.right, left: box.left, w: innerWidth, errors: window.__errors, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth }
    })()`)

    for (const [w, h] of [[1440, 1000], [390, 844]]) for (const theme of ['light', 'dark']) {
      await openSettings({ w, h, theme })
      assert.equal(await checked(), 'true', `${w}-${theme}: on by default`)
      const seen = await row()
      assert.match(seen.text, /大总管会话可视块/)
      assert.match(seen.text, /条形图、折线图或步骤流/)
      assert.deepEqual([seen.errors, seen.overflowX], [[], 0], `${w}-${theme}`)
      assert.ok(seen.left >= 0 && seen.right <= seen.w, `${w}-${theme}: the switch is on screen`)
      assert.ok(Math.abs(seen.right - seen.autoRight) < 1, `${w}-${theme}: lines up with the AUTO switch above`)
    }

    await openSettings()
    await evaluate(`document.querySelector(${JSON.stringify(SWITCH)}).click(); true`)
    await wait(`document.querySelector(${JSON.stringify(SWITCH)}).getAttribute('aria-checked') === 'false' && !document.querySelector(${JSON.stringify(SWITCH)}).disabled`, 'switch saved')
    assert.equal(core.db.getSettings().chiefVisualBlocksEnabled, false)
    await openSettings({ locale: 'en' })
    assert.equal(await checked(), 'false', 'a reload shows the stored value')
    assert.match((await row()).text, /Visual blocks in Lead chats/)
    await evaluate(`document.querySelector(${JSON.stringify(SWITCH)}).click(); true`)
    await wait(`document.querySelector(${JSON.stringify(SWITCH)}).getAttribute('aria-checked') === 'true'`, 'switch back on')
    await waitFor(() => core.db.getSettings().chiefVisualBlocksEnabled === true, undefined, 'stored on', signal)

    await openSettings({ tab: 'diagnostics', ready: TABLE })
    const cells = await evaluate(`[...document.querySelectorAll(${JSON.stringify(`${TABLE} tbody tr`)})].map(tr => [...tr.cells].map(c => c.innerText.trim()))`)
    const metas = REPLIES.map(text => buildReplyLengthMeta(text, LIMIT)).reverse()
    for (const [i, meta] of metas.entries()) assert.ok(cells[i].includes(String(meta.proseChars)), `row ${i}: ${cells[i]}`)
    assert.ok(!cells.flat().includes(String(countReplyChars(REPLIES[0]))), 'the whole-reply count is not shown')

    if (evidenceDir) await captureEvidence()

    async function captureEvidence() {
      mkdirSync(evidenceDir, { recursive: true })
      const annotate = marks => evaluate(`(${((list) => list.forEach(({ selector, up, note }, i) => {
        let el = document.querySelector(selector)
        for (let n = 0; n < (up || 0); n++) el = el.parentElement
        const b = el.getBoundingClientRect(); const frame = document.createElement('div')
        frame.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;left:${b.left - 4}px;top:${b.top - 4}px;width:${b.width + 8}px;height:${b.height + 8}px;border:2px dashed #d6006c;border-radius:6px`
        const tag = document.createElement('div'); tag.textContent = `${i + 1} ${note}`
        tag.style.cssText = 'position:absolute;right:-2px;bottom:100%;padding:1px 6px;border-radius:4px 4px 0 0;background:#d6006c;color:#fff;font:600 11px/16px system-ui;white-space:nowrap'
        frame.append(tag); document.body.append(frame)
      })).toString()})(${JSON.stringify(marks)}); true`)
      const shoot = async name => {
        await settleFrames(evaluate, 2)
        writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
      }
      const pass = async (kind, origin) => {
        const old = kind === 'before'
        for (const theme of ['light', 'dark']) {
          for (const on of old ? [true] : [true, false]) {
            await core.dispatchRpc('save-settings', { chiefVisualBlocksEnabled: on })
            for (const [w, h] of [[1200, 760], [390, 844]]) {
              await openSettings({ origin, w, h, theme, ready: old ? AUTO : SWITCH })
              await annotate([old ? { selector: AUTO, up: 3, note: '会话设置（改动前）' } : { selector: SWITCH, up: 2, note: on ? '新增开关：开' : '新增开关：关' }])
              await shoot(`${kind}-settings${old ? '' : on ? '-on' : '-off'}-${w}-${theme}`)
            }
          }
          await openSettings({ origin, w: 1200, h: 760, theme, tab: 'diagnostics', ready: TABLE })
          await annotate([{ selector: TABLE, up: 2, note: old ? '字数含图的 JSON，最长和平均也是' : '字数只计正文，最长和平均也是' }])
          await shoot(`${kind}-diagnostics-1200-${theme}`)
        }
      }
      await pass('after', base)
      await core.dispatchRpc('save-settings', { chiefVisualBlocksEnabled: true })
      if (!baselineDist) return
      assert.ok(existsSync(join(baselineDist, 'app.js')), 'IC_K334_BASELINE_DIST must hold a built web/dist')
      // The old kernel too: the longest / average chips are computed there, not in the page.
      const from = path => import(pathToFileURL(join(baselineDist, '../../src', path)).href)
      oldCore = (await from('core/index.mjs')).createCoreEngine({ dataDir: join(root, 'data-before'), workspaceDir: join(root, 'workspace-before') })
      await seed(oldCore)
      await pass('before', await listen((await from('server.mjs')).createStandaloneServer({ core: oldCore, webDistDir: baselineDist })))
    }
  } finally {
    unwatch()
    await stop(browser?.proc)
    for (const web of webs) { web.server.closeAllConnections?.(); await web.close() }
    core.dispose?.()
    oldCore?.dispose?.()
    removeTempRoot(root)
  }
})
