// @tier render @area quota
// #84 / #172 Quota strip controls on phones (360-430px) and tablets/desktop (768/1024px), checked on a real render.
//
// #172 supersedes #84's multi-row wrap below 768px: on narrow viewports the strip stays on a single
// horizontal row with pinned lead ("额度") and actions (refresh + "详情 >"), while `.ic-quota-chips`
// scrolls horizontally (`overflow-x: auto`). This test verifies:
//   - At 768/1024: every control is unclipped, within `.ic-main`, and clickable without scrolling.
//   - At 360/390/430: fixed chrome (lead, refresh, detail) is never clipped, stays pinned to the right edge
//     on the single row, and is clickable; no chip is silently clipped (`hidden`/`clip`); all chips share one
//     horizontal row (`top` aligned); and scrolling `.ic-quota-chips` makes every chip fully visible and clickable.
//
// Skips (with the reason) only when no Chromium / Chrome binary exists on this machine.
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, sleep, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const JUDGE = readFileSync(new URL('./helpers/k84-clip-judge.js', import.meta.url), 'utf8')
const ITEMS = '.ic-quota-lead, .ic-quota-chip, .ic-quota-action-btn, .ic-quota-more'

const CHROMIUM = findChromium()

renderTest('#84/#172 quota strip: pinned chrome unclipped, single-row horizontal scroll reaches every chip at 360/390/430 (and 768/1024 stay intact)',
  { skip: CHROMIUM ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 90000 },
  async signal => {
    const root = makeTempRoot('ic-k84-')
    const [port, mcpPort] = await freePorts(2)
    const { proc: kernel, dataDir, base } = startKernel({ repo: REPO, root, port, mcpPort })
    let browser = null
    let page = null
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel])
    try {
      await waitFor(async () => (await fetchBounded(`${base}/api/system/info`, {}, 3000)).ok, 'kernel')
      await rpc(base, 'save-settings', { onboardingCompleted: true })

      const db = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
      const now = Date.now()
      const rows = [
        ['kimi', 'Kimi 订阅', { status: 'ok', plan: '订阅', windows: [{ name: '5h', remainingPct: 77 }, { name: '周', remainingPct: 90 }], checkedAt: now }],
        ['grok', 'Grok 订阅', { status: 'ok', plan: '订阅', windows: [{ name: '日', remainingPct: 99 }], checkedAt: now }],
        ['deepseek', 'DeepSeek 余额', { status: 'ok', plan: '可用', balance: '¥10.17', balanceDetail: '¥10.17', windows: [], checkedAt: now }],
      ]
      db.exec('DELETE FROM quota_providers')
      const ins = db.prepare(`INSERT INTO quota_providers (id, provider, label, harness, auth_mode, credential_path, api_key, base_url, enabled, status_json, last_checked_at, created_at, updated_at)
        VALUES (?, ?, ?, '', 'native', '', '', '', 1, ?, ?, ?, ?)`)
      rows.forEach(([id, label, st], i) => ins.run(id, id, label, JSON.stringify(st), now, now + i, now + i))
      db.close()

      browser = await launchChromium({ binary: CHROMIUM, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)

      const results = {}
      const scrollChecks = {}
      for (const width of [360, 390, 430, 768, 1024]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
        await page.send('Page.navigate', { url: `${base}/?welcome=0&w=${width}` })
        // #423 A phone starts on the topic list, which has no strip; the board does.
        if (width <= 860) {
          await waitFor(() => page.evaluate(`location.search.endsWith('w=${width}') && !!document.querySelector('[data-testid="mobile-tab-board"]')`), `tab bar @${width}`)
          await page.evaluate(`document.querySelector('[data-testid="mobile-tab-board"]').click(), true`)
        }
        await waitFor(() => page.evaluate(`document.querySelectorAll('[data-testid^="quota-strip-chip-"]').length === 3`), `strip @${width}`)
        await sleep(150)
        results[width] = await page.evaluate(`(${JUDGE})('[data-testid="workbench-quota-strip"]', ${JSON.stringify(ITEMS)})`)

        if (width < 768) {
          scrollChecks[width] = await page.evaluate(`(() => {
            const strip = document.querySelector('[data-testid="workbench-quota-strip"]')
            const track = strip.querySelector('.ic-quota-chips')
            const cs = getComputedStyle(track)
            const chips = [...track.querySelectorAll('[data-testid^="quota-strip-chip-"]')]
            const tops = chips.map(c => Math.round(c.getBoundingClientRect().top * 10) / 10)
            const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth)
            const reachable = chips.map(c => {
              const target = Math.max(0, Math.min(maxScroll, c.offsetLeft - track.offsetLeft - 8))
              track.scrollLeft = target
              const tr = track.getBoundingClientRect()
              const cr = c.getBoundingClientRect()
              const cx = (cr.left + cr.right) / 2
              const cy = (cr.top + cr.bottom) / 2
              const hit = cx >= 0 && cx < window.innerWidth ? document.elementFromPoint(cx, cy) : null
              return {
                testid: c.getAttribute('data-testid'),
                inTrack: cr.left >= tr.left - 0.5 && cr.right <= tr.right + 0.5,
                clickable: Boolean(hit && (hit === c || c.contains(hit))),
              }
            })
            track.scrollLeft = 0
            return {
              stripHeight: Math.round(strip.getBoundingClientRect().height * 10) / 10,
              overflowX: cs.overflowX,
              scrollWidth: track.scrollWidth,
              clientWidth: track.clientWidth,
              tops,
              reachable,
            }
          })()`)
        }
      }

      // 768 / 1024 stay intact without any clipping or horizontal scrolling needed for 3 chips.
      for (const width of [768, 1024]) {
        const r = results[width]
        assert.ok(r.found, `strip not rendered @${width}`)
        const chips = r.items.filter(i => i.testid.startsWith('quota-strip-chip-'))
        assert.equal(chips.length, 3, `@${width} expected 3 quota chips`)
        const cut = r.items.filter(i => i.clipped).map(i => `${i.text} right=${i.right} clippedBy=${i.clippedBy.map(c => `${c.el}(${c.overflowX})@${c.right}`).join(',')}`)
        assert.deepEqual(cut, [], `@${width}px: ${r.clippedCount} strip control(s) stick out of a clipping ancestor`)
        for (const i of r.items) {
          assert.equal(i.pastMainRight, false, `@${width}px: ${i.text} right=${i.right} > .ic-main right=${r.mainRight}`)
          assert.equal(i.clickable, true, `@${width}px: centre of ${i.text} does not hit it`)
        }
      }

      // 360 / 390 / 430: single-row strip with pinned chrome + horizontal scroll reaching all 3 chips.
      for (const width of [360, 390, 430]) {
        const r = results[width]
        assert.ok(r.found, `strip not rendered @${width}`)
        assert.equal(r.docScrollWidth, r.docClientWidth, `@${width}px: document must not overflow horizontally`)
        const chips = r.items.filter(i => i.testid.startsWith('quota-strip-chip-'))
        assert.equal(chips.length, 3, `@${width} expected 3 quota chips`)

        // Fixed chrome (lead, refresh, detail) is never clipped, never past .ic-main, and always clickable.
        const chrome = r.items.filter(i => !i.testid.startsWith('quota-strip-chip-'))
        for (const i of chrome) {
          assert.equal(i.clipped, false, `@${width}px: chrome ${i.testid} is clipped`)
          assert.equal(i.pastMainRight, false, `@${width}px: chrome ${i.testid} right=${i.right} > .ic-main right=${r.mainRight}`)
          assert.equal(i.clickable, true, `@${width}px: centre of chrome ${i.testid} does not hit it`)
        }
        const detail = r.items.find(i => i.testid === 'quota-strip-detail')
        assert.ok(r.mainRight - detail.right <= 16, `@${width}px: 详情 right=${detail.right} is not pinned to the right edge (${r.mainRight})`)

        // Single row, scrollable track, and every chip reachable + clickable via horizontal scroll.
        const sc = scrollChecks[width]
        assert.equal(sc.overflowX, 'auto', `@${width}px: .ic-quota-chips must be overflow-x: auto`)
        assert.ok(sc.stripHeight <= 44, `@${width}px: strip must stay single-row (got ${sc.stripHeight}px)`)
        assert.ok(Math.max(...sc.tops) - Math.min(...sc.tops) <= 1, `@${width}px: chips must stay on one row (tops=${JSON.stringify(sc.tops)})`)
        assert.ok(sc.scrollWidth > sc.clientWidth, `@${width}px: 3 chips should overflow track horizontally (${sc.scrollWidth} <= ${sc.clientWidth})`)
        for (const item of sc.reachable) {
          assert.equal(item.inTrack, true, `@${width}px: ${item.testid} not fully visible after scrolling into view`)
          assert.equal(item.clickable, true, `@${width}px: ${item.testid} not clickable after scrolling into view`)
        }
      }
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stop(kernel, 'SIGTERM')
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
