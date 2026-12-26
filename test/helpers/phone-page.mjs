// One isolated kernel and one page for the phone layout tests (#372, #423), driven by real taps and keys.
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { waitCssSettled } from './deterministic.mjs'
import { REPO_ROOT } from './evidence-out.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, startKernel, stop, waitFor } from './real-render.mjs'
import { makeTempRoot } from './temp-dir.mjs'

// Layout data only: activity counts, open decisions and a signed-in session. Nothing runs on the isolated kernel.
function fixture() {
  const q = new URLSearchParams(location.search)
  const fetch0 = window.fetch
  window.fetch = async (...args) => {
    const url = String(args[0])
    if (q.get('auth') === '1' && url.startsWith('/api/auth/state')) {
      return Response.json({ enabled: true, authenticated: true, username: 'demo', hasPassword: true, sessionDays: 30 })
    }
    const res = await fetch0(...args)
    const [builds, reviews, waiting] = (q.get('counts') || '0,0,0').split(',').map(Number)
    if (url === '/api/rpc/list-cards' && res.ok && waiting && JSON.parse(args[1].body).input.kinds) {
      const data = await res.json()
      data.result.cards = Array.from({ length: waiting }, (_, i) => ({ id: 'card-w' + i, kind: 'decision', status: 'open', title: 'q' + i, questions: [], createdAt: i + 1 }))
      return Response.json(data)
    }
    if (url !== '/api/rpc/get-state' || !res.ok) return res
    const data = await res.json()
    data.result.activeBuilds = Array.from({ length: builds }, (_, i) => 'build-' + i)
    data.result.activeReviews = Array.from({ length: reviews }, (_, i) => 'review-' + i)
    return Response.json(data)
  }
  window.pageErrors = []
  addEventListener('error', e => window.pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => window.pageErrors.push(String(e.reason?.message || e.reason)))
}

/** `seed(dataDir)` fills the kernel's data before it starts; `body` gets the page helpers, `kernel` and `dataDir`. */
export async function withPhonePage(signal, seed, body) {
  const [port, mcpPort] = await freePorts(2)
  const dir = makeTempRoot('ic-phone-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    seed(join(dir, 'data'))
    kernel = startKernel({ repo: REPO_ROOT, root: dir, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary: findChromium(), userDataDir: join(dir, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + fixture + ')()' })
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const wait = (expr, what = expr) => waitFor(() => evaluate(expr), what)
    const size = async (width, height) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 860 })
      // The blank start page has no viewport meta; go() checks the size after the first load.
      await wait(`!document.querySelector('.ic-shell') || (innerWidth === ${width} && innerHeight === ${height})`, `${width}×${height}`)
    }
    let seq = 0
    const go = async (query = '', locale = 'zh') => {
      const mark = 'n' + ++seq
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}')`).catch(() => {})
      await send('Page.navigate', { url: `${kernel.base}/?theme=light&mark=${mark}${query}` })
      await wait(`location.search.includes('mark=${mark}') && !!document.querySelector('.ic-shell[data-ic-ready="true"]')`)
      if (await evaluate(`document.documentElement.lang.startsWith('${locale}')`)) return
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}')`)
      await go(query, locale)
    }
    // A real tap: the point has to land on the element, not on something that covers it.
    const tap = async sel => {
      await waitCssSettled(evaluate, sel, { signal })
      const at = await wait(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)})
        if (!el?.offsetHeight && !el?.getClientRects().length) return false
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
        return el.contains(document.elementFromPoint(x, y)) && { x, y, w: r.width, h: r.height }
      })()`, 'reachable ' + sel)
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 })
      }
      return at
    }
    const key = async (name, code = 27) => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code })
    }
    await body({ send, evaluate, wait, size, go, tap, key, kernel, dataDir: join(dir, 'data') })
    assert.deepEqual(await evaluate('window.pageErrors'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}

/** Expressions about what is on screen, for `wait()` and `evaluate()`. */
export const shows = id => `!!document.querySelector('[data-testid="${id}"]')?.getClientRects().length`
export const gone = id => `!(${shows(id)})`
export const drawerOpen = "document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0"
export const drawerShut = "document.querySelector('.ic-sidebar').getBoundingClientRect().right <= 0"

/**
 * Opens a page of the phone layout the way a user does (#423): `topics`, `board`, `agents` and `quota` by their bottom
 * tab, `schedules`, `knowledge` and `settings` through 更多. `wait(expression)` polls the page until it is truthy.
 */
export async function openPhonePage({ evaluate, wait }, id) {
  const button = testId => `document.querySelector('[data-testid="${testId}"]')`
  // The bar renders with the phone layout, a commit after the viewport itself has changed.
  await wait(`Boolean(${button('mobile-tab-more')}?.offsetHeight)`)
  if (await evaluate(`Boolean(${button('mobile-tab-' + id)})`)) {
    await evaluate(`${button('mobile-tab-' + id)}.click()`)
    return
  }
  await evaluate(`${button('mobile-tab-more')}.click()`)
  await wait(`Boolean(${button('more-' + id)})`)
  await evaluate(`${button('more-' + id)}.click()`)
  await wait(`!${button('more-sheet')}`)
}
