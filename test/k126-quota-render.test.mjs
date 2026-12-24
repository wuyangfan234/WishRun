// @tier render @area quota
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openCoreDb } from '../src/core/db.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
renderTest('#126 Chromium: workbench timer, silent errors, manual controls and out-of-order probes',
  { skip: !binary && 'Chromium unavailable' }, async signal => {
    const root = makeTempRoot('ic-render-126-')
    const [port, mcpPort, debugPort] = await freePorts(3)
    const db = openCoreDb({ dataDir: join(root, 'data') })
    db.saveQuotaProvider({ id: 'meter', provider: 'meter', enabled: true, label: 'Demo', lastCheckedAt: 1 })
    db.close()
    const { proc, base } = startKernel({ repo: process.cwd(), root, port, mcpPort })
    let browser, page
    const unwatch = killOnAbort(signal, () => [proc, browser?.proc])
    try {
      await waitFor(() => rpc(base, 'save-settings', { onboardingCompleted: true }), 'kernel')
      browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
      page = await openPage(debugPort)
      const { send, evaluate } = page
      const wait = expr => waitFor(() => evaluate(expr), 10000, expr)
      // Drive only the quota clock. Real settings, list, navigation and snapshots use the isolated kernel.
      await send('Page.enable')
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `
        const timers = new Map(), realTimer = window.setTimeout, realClear = window.clearTimeout
        window.setTimeout = (fn, ms, ...args) => {
          if (![900000,300000].includes(ms)) return realTimer(fn, ms, ...args)
          timers.set(fn, ms); return fn
        }
        window.clearTimeout = id => { if (!timers.delete(id)) realClear(id) }
        window.clock = () => [...timers.values()].join(',')
        window.tick = () => { const fn = timers.keys().next().value; timers.delete(fn); return window.lastTick = fn() }
        window.el = id => document.querySelector('[data-testid="quota-'+id+'"]')
        const realFetch = window.fetch
        window.pending = []
        window.fetch = (url, ...args) => String(url).includes('/api/rpc/refresh-') && String(url).includes('quota')
          ? new Promise(resolve => pending.push(resolve)) : realFetch(url, ...args)
        window.reply = (i, at) => {
          const probe = { id:'meter', status:'ok', checkedAt:at, balance:'demo-'+at }
          const data = typeof at === 'string' ? {ok:false,error:at} : {ok:true,result:{probe,probes:[probe],providers:[]}}
          pending.splice(i,1)[0](Response.json(data))
        }
      ` })
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await send('Page.navigate', { url: base })
      await wait(`window.clock?.() === '900000' && !!el('strip-chip-meter')`)
      await evaluate(`void tick(); reply(0,'offline')`)
      await wait(`window.__icRpcLog.some(r => r.name==='refresh-all-quotas' && !r.ok)`)
      await evaluate(`el('strip-open').click()`)
      await wait(`el('page-error')?.innerText.includes('offline') && !!el('provider-refresh-meter')`)
      assert.equal(await evaluate(`document.querySelectorAll('.ic-toast').length`), 0)
      assert.deepEqual(await evaluate(`[...el('auto-refresh').options].map(o=>o.value)`), ['0','5','10','15','20','30'])
      const capture = async name => {
        if (process.env.IC_QUOTA_CAPTURE) writeFileSync(join(process.env.IC_QUOTA_CAPTURE, name + '.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'))
      }
      await capture('light')
      const change = n => evaluate(`el('auto-refresh').value='${n}'; el('auto-refresh').dispatchEvent(new Event('change',{bubbles:true}))`)
      await evaluate(`void tick()`)
      await change(5)
      await wait(`clock()==='300000'`)
      await evaluate(`void tick()`)
      assert.equal(await evaluate('pending.length'), 1)
      await evaluate(`reply(0,99); lastTick`)
      await wait(`!el('auto-refresh').disabled`)
      await evaluate(`void tick()`)
      for (const id of ['refresh-all', 'provider-refresh-meter']) assert.equal(await evaluate(`el('${id}').disabled`), false)
      await evaluate(`el('provider-refresh-meter').click(); reply(1,20)`)
      await wait(`el('provider-meter').innerText.includes('demo-20') && !el('page-error')`)
      await evaluate(`reply(0,10); lastTick`)
      await wait(`!el('provider-refresh-meter').disabled`)
      assert.equal(await evaluate(`el('provider-meter').innerText.includes('demo-20')`), true)
      await evaluate(`void tick(); reply(0,30)`)
      await wait(`el('provider-meter').innerText.includes('demo-30')`)
      await evaluate(`el('refresh-all').click(); reply(0,'manual-all')`)
      await wait(`el('page-error')?.innerText.includes('manual-all') && !el('refresh-all').disabled`)
      await evaluate(`el('provider-refresh-meter').click(); reply(0,'manual-row')`)
      await wait(`el('provider-problem-meter')?.innerText.includes('manual-row')`)
      await evaluate(`void tick(); reply(0,40)`)
      await wait(`el('provider-meter').innerText.includes('demo-40')`)
      assert.ok(await evaluate(`el('page-error')?.innerText.includes('manual-all') && el('provider-problem-meter')?.innerText.includes('manual-row')`))
      await evaluate(`document.querySelector('.ic-rail-btn[aria-label="工作台"]').click()`)
      await wait(`el('strip-chip-meter')?.innerText.includes('demo-40')`)
      await evaluate(`el('strip-open').click()`)
      await wait(`!!el('auto-refresh') && !el('page-error')`)
      await change(0)
      await wait(`clock()===''`)
      assert.equal((await rpc(base, 'get-state', {})).result.settings.quotaAutoRefreshMin, 0)
      await evaluate(`localStorage.setItem('infinite-code:locale','en'); localStorage.setItem('infinite-code:theme','dark')`)
      await send('Page.reload')
      await wait(`document.documentElement.lang==='en' && !!window.el?.('strip-open')`)
      await evaluate(`el('strip-open').click()`)
      await wait(`el('auto-refresh')?.value==='0' && !!el('provider-meter')`)
      assert.equal(await evaluate(`el('auto-refresh').selectedOptions[0].text`), 'Off')
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
      await capture('dark')
    } catch (error) {
      console.log(await page?.evaluate(`({clock:window.clock?.(),visibility:document.visibilityState,chip:!!window.el?.('strip-chip-meter'),pending:window.pending?.length,ready:document.readyState})`))
      throw error
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stop(proc)
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    }
  })
