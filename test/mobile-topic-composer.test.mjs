// @tier render @area topics
// Real browser regression for #39 and #41. Exercise the same successful queue RPC as the chat view.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const repo = fileURLToPath(new URL('..', import.meta.url))

// Runs in the page. Measure every target and the focus in the same layout pass, including on failure.
function disclosureState(options, selectors) {
  const describe = el => el && {
    tag: el.localName, testid: el.getAttribute('data-testid'), class: el.getAttribute('class'),
    owner: el.closest('[data-testid]')?.getAttribute('data-testid'),
  }
  const controls = selectors.map(selector => {
    const el = document.querySelector(selector)
    if (!el) return { selector, missing: true, ok: false }
    const { x, y, width, height } = el.getBoundingClientRect()
    const hit = document.elementFromPoint(x + width / 2, y + height / 2)
    const ok = width > 0 && height > 0 && el.offsetHeight > 0 && el.contains(hit)
    return { selector, ok, rect: { x, y, width, height }, offsetHeight: el.offsetHeight, hit: describe(hit) }
  })
  const focused = document.activeElement?.matches(options)
  const failed = controls.filter(c => !c.ok).map(c => c.selector)
  return {
    focused, activeElement: describe(document.activeElement), expanded: document.querySelector(options)?.ariaExpanded,
    failed, controls,
  }
}

function disclosureEnvironment() {
  const text = '额度与用量'
  const ctx = document.createElement('canvas').getContext('2d')
  ctx.font = '16px ' + getComputedStyle(document.body).fontFamily
  // fonts.check alone can succeed through fallback even for a missing family.
  const shell = document.querySelector('.ic-shell')
  return {
    pressTrace: window.composerPressTrace, shellHeight: shell?.offsetHeight,
    lang: document.documentElement.lang, browser: navigator.userAgent,
    viewport: { innerWidth, innerHeight, devicePixelRatio, width: visualViewport.width,
      height: visualViewport.height, top: visualViewport.offsetTop, scale: visualViewport.scale },
    hoverFine: matchMedia('(hover: hover) and (pointer: fine)').matches,
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    fonts: { text, font: ctx.font, width: ctx.measureText(text).width,
      checkPingFang: document.fonts.check('16px "PingFang SC"') },
  }
}

// Use a label that is rendered even if the options never opened.
async function phoneLabelFonts(page) {
  await page.send('DOM.enable')
  await page.send('CSS.enable')
  const { root } = await page.send('DOM.getDocument', { depth: 0 })
  const { nodeId } = await page.send('DOM.querySelector', {
    nodeId: root.nodeId, selector: '.ic-chat-title-btn',
  })
  return (await page.send('CSS.getPlatformFontsForNode', { nodeId })).fonts
}

renderTest('#39 / #41 compact composer, queue, and board progress at touch and mouse breakpoints',
  { skip: binary ? false : 'no Chromium/Chrome binary found', timeout: 90000 },
  async signal => {
    const [port, mcpPort, debugPort] = await freePorts(3)
    const root = makeTempRoot('ic-mobile-chat-')
    // Feed the isolated kernel a catalog with multiple efforts so the real selector is rendered.
    mkdirSync(join(root, 'data'))
    writeFileSync(join(root, 'data', 'model-catalog-cache.json'), JSON.stringify({
      version: 2, entries: { 'codex-acp': { models: [{ id: 'gpt-5.4', reasoningEfforts: ['low', 'high'] }] } },
    }))
    const { proc: kernel, base } = startKernel({ repo, root, port, mcpPort })
    let browser, page
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel])
    try {
      await waitFor(async () => (await fetchBounded(`${base}/api/system/info`)).ok, 'kernel')
      await rpc(base, 'save-settings', { onboardingCompleted: true })
      await rpc(base, 'create-topic', { id: 'narrow', title: 'Long topic title '.repeat(6), autopilot: true })
      await rpc(base, 'update-topic', {
        id: 'narrow', running: true, activeConfigId: 'catalog:codex-acp:gpt-5.4:high', brief: { goal: 'Review' },
      })
      browser = await launchChromium({
        binary, debugPort, userDataDir: join(root, 'chrome'),
        // Headless Linux can report no mouse even after CDP mouse events. Blink uses fine=4, hover=2.
        extraArgs: ['--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2'],
      })
      page = await openPage(debugPort)
      const viewport = (height, width = 320) => page.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: width <= 860,
      })
      await viewport(640)
      // Fail the first catalog read only. Opening the picker must retry the ordinary
      // read before deciding whether this model needs an expensive CLI refresh.
      await page.send('Page.enable')
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
        const originalFetch = window.fetch
        window.catalogInputs = []
        window.fetch = async (url, init) => {
          if (url === '/api/rpc/get-model-catalog') {
            window.catalogInputs.push(JSON.parse(init.body).input)
            if (window.catalogInputs.length === 1) throw new TypeError('catalog offline')
          }
          return originalFetch(url, init)
        }
      ` })
      await page.send('Page.navigate', { url: base })
      const until = (expr, name) => waitFor(() => page.evaluate(expr), name)
      // CDP can acknowledge the new viewport before WorkbenchView handles visualViewport.resize.
      // In particular, the previous, shorter shell still fits inside a taller viewport.
      const resizeChat = async (height, width = 320) => {
        await viewport(height, width)
        await until(`(() => {
          const shell = document.querySelector('.ic-shell')?.getBoundingClientRect()
          return innerWidth === ${width} && innerHeight === ${height} &&
            visualViewport.width === ${width} && visualViewport.height === ${height} &&
            shell?.width === ${width} && shell.height === ${height} && shell.top === visualViewport.offsetTop
        })()`, `chat shell matches visual viewport at ${width}×${height}`)
      }
      const click = sel => page.evaluate(`document.querySelector('${sel}').click()`)
      const center = selector => waitFor(() => page.evaluate(`(() => {
        const el = document.querySelector('${selector}')
        if (!el?.offsetHeight) return null
        const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
        if (!el.contains(document.elementFromPoint(x, y))) return null
        return { x, y, shellHeight: document.querySelector('.ic-shell').offsetHeight }
      })()`), 'reachable ' + selector)
      const pointerClick = async selector => {
        const point = await center(selector)
        const { x, y } = point
        for (const type of ['mousePressed', 'mouseReleased']) {
          await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
        }
        return point
      }
      const tap = async selector => {
        const { x, y } = await center(selector)
        await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
        await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      }
      await until(`!!document.querySelector('[data-testid="btn-stop-chat"]')`, 'running topic')
      await click('.ic-mobile-menu-btn')
      await until(`document.querySelector('.ic-sidebar.open')?.getBoundingClientRect().left === 0`, 'drawer')
      assert.ok(await page.evaluate(`(() => {
        const row = document.querySelector('.ic-topic-row')
        const label = row.querySelector('.ic-nav-item-label').getBoundingClientRect()
        const clutter = row.querySelectorAll('.ic-topic-auto, .ic-topic-assign-btn, .ic-topic-unassigned').length
        const targets = [...row.querySelectorAll('.ic-topic-tail button')].filter(el => el.offsetHeight > 0)
        return clutter === 0 && row.offsetHeight <= 48 && targets.length === 1 && targets[0].matches('.ic-topic-more-btn') && targets.every(el => {
          const r = el.getBoundingClientRect()
          return r.width === 40 && r.height >= 40 && r.left >= label.right && r.right <= row.getBoundingClientRect().right &&
            [1, 39].every(x => [1, 39].every(y => el.contains(document.elementFromPoint(r.right - x, r.top + y))))
        })
      })()`), 'minimal mobile topic row keeps single 40px actions target on one line without lightning/pin/assign clutter')
      await click('.ic-topic-row')
      const options = '[data-testid=composer-options]'
      const secondary = JSON.stringify(['.ic-quota-strip', '.ic-auto-pill', '.ic-composer-meta', '[data-testid=btn-chat-mention]',
        '[data-testid=topic-model-capsule]', '[data-testid=composer-effort-btn]', '[data-testid=btn-composer-expand]'])
      const probe = `(${disclosureState})('${options}', [...${secondary}, '${options}', '.ic-composer-top',
        '[data-testid=chat-back]', '.ic-chat-header .ic-mobile-menu-btn', '[data-testid=quota-strip-open]'])`
      const openOptions = async label => {
        // A focused button can still miss the click if the layout changes between down and up.
        await page.evaluate(`(() => {
          const button = document.querySelector('${options}')
          window.composerPressTrace = []
          for (const type of ['mousedown', 'mouseup', 'click']) {
            document.addEventListener(type, event => {
              window.composerPressTrace.push({ type, trusted: event.isTrusted, inside: button?.contains(event.target),
                target: event.target.getAttribute('class'), shellHeight: document.querySelector('.ic-shell')?.offsetHeight })
            }, { once: true, capture: true })
          }
        })()`)
        let clickPoint, state
        const diagnostics = async () => {
          state ??= await page.evaluate(probe).catch(err => ({ error: err.message }))
          const env = await page.evaluate(`(${disclosureEnvironment})()`).catch(err => ({ error: err.message }))
          const platformFonts = await phoneLabelFonts(page).catch(err => ({ error: err.message }))
          return JSON.stringify({ clickPoint, ...state, env, platformFonts })
        }
        try {
          clickPoint = await pointerClick(options)
          await waitFor(async () => {
            state = await page.evaluate(probe)
            return state.focused && state.expanded === 'true' && state.failed.length === 0
          }, label)
        } catch (error) {
          if (!signal.aborted) error.message += '\n' + await diagnostics()
          throw error
        }
        if (process.env.IC_COMPOSER_TRACE) console.log(label, await diagnostics())
      }
      for (const [width, height] of [[860, 840], [844, 390], [667, 375], [390, 620], [390, 844]]) {
        await resizeChat(height, width)
        await until(`innerWidth === ${width} && ['.ic-chat-header', '.ic-chat-title-btn',
          '[data-testid=btn-toggle-brief]', '.ic-composer', '${options}'].every(selector => {
            const r = document.querySelector(selector)?.getBoundingClientRect()
            return r?.height > 0 && r.top >= 0 && r.bottom <= ${height}
          }) && document.querySelector('.ic-composer').offsetHeight < 80 &&
            !document.querySelector('.ic-steer-queue') &&
            ${secondary}.every(s => document.querySelector(s)?.offsetHeight === 0)`, `compact navigation and editor at ${width}×${height}`)
        await openOptions(`disclosed controls with focused options at ${width}×${height}`)
        await pointerClick(options)
      }
      await pointerClick(options)
      await pointerClick('.ic-composer-textarea')
      await page.evaluate("new Promise(resolve => setTimeout(() => { document.activeElement.blur(); resolve(true) }, 0))")
      await until(`document.querySelector('${options}').ariaExpanded === 'false'`, 'keyboard dismissal without a pointer')
      await resizeChat(640)
      await page.evaluate("document.querySelector('.ic-composer-textarea').focus()")
      await page.send('Input.insertText', { text: 'Check layout\n'.repeat(16) })
      await until("document.querySelector('.ic-composer-textarea').offsetHeight > 44", 'focused draft grows')
      await page.evaluate('document.activeElement.blur()')
      await until(`document.querySelector('.ic-composer-textarea').offsetHeight === 44 &&
        document.querySelector('.ic-composer-textarea').value === 'Check layout\\n'.repeat(16)`, 'blur preserves the compact draft')
      assert.ok(await page.evaluate(`['btn-chat-upload', 'btn-queue-send-chat', 'btn-stop-chat'].every(id => {
        const el = document.querySelector('[data-testid=' + id + ']')
        const r = el.getBoundingClientRect()
        return r.width >= 40 && r.height >= 40 && r.right <= innerWidth &&
          el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      })`), 'compact queue and stop actions reachable')
      await pointerClick(options)
      await pointerClick('.ic-composer-expand-btn')
      await until(`document.querySelector('.ic-composer-box.is-expanded textarea')?.offsetHeight > 44`, 'expanded draft')
      const fits = height => until(`(() => {
        const rect = s => document.querySelector(s).getBoundingClientRect()
        const box = rect('.ic-composer-box')
        const queue = document.querySelector('.ic-steer-queue')?.getBoundingClientRect()
        return (!queue?.height || queue.bottom <= rect('.ic-composer').top + 1) &&
          visualViewport.height === ${height} && box.bottom <= visualViewport.height &&
          rect('.ic-composer-bar').bottom <= box.bottom && rect('.ic-chat-messages-wrap').height >= 56
      })()`, `editor fits at ${height}`)
      await fits(640)
      // Emulate a panned visual viewport while innerHeight still describes the layout viewport.
      await page.evaluate(`(() => {
        const shell = document.querySelector('.ic-shell')
        shell.style.setProperty('--chat-viewport-height', '340px')
        shell.style.setProperty('--chat-viewport-top', '24px')
      })()`)
      assert.deepEqual(await page.evaluate('window.catalogInputs'), [{}])
      for (const [button, panel] of [
        ['topic-model-capsule', 'model-picker'], ['composer-effort-btn', 'composer-effort-menu'], ['topic-context-window', 'ctx-panel'],
      ]) {
        await click(`[data-testid=${button}]`)
        await until(`(() => {
          const shell = document.querySelector('.ic-shell').getBoundingClientRect()
          const r = document.querySelector('[data-testid=${panel}]')?.getBoundingClientRect()
          return shell.height === 340 && shell.height < innerHeight && r?.height > 0 &&
            r.top >= shell.top && r.bottom <= shell.bottom && r.left >= shell.left && r.right <= shell.right
        })()`, panel)
        if (panel === 'model-picker') {
          await until("window.__icRpcLog.some(r => r.name === 'get-model-catalog' && r.ok)", 'catalog recovered on picker open')
          assert.deepEqual(await page.evaluate('window.catalogInputs'), [{}, {}])
        }
        if (panel === 'composer-effort-menu') {
          await until("!!document.querySelector('[data-testid=composer-effort-high]')", 'efforts from recovered catalog')
          assert.deepEqual(await page.evaluate('window.catalogInputs'), [{}, {}])
          assert.equal(await page.evaluate("document.querySelector('[data-testid=composer-effort-btn]').textContent"), 'high')
          assert.deepEqual(await page.evaluate("Array.from(document.querySelectorAll('.ic-effort-menu-item'), b => b.textContent)"),
            ['default', 'low', 'high'])
        }
        await click(`[data-testid=${button}]`)
      }
      await resizeChat(340)
      await fits(340)
      await page.evaluate("document.querySelector('.ic-queue-send-btn').focus()")
      await click('.ic-queue-send-btn')
      await until(`document.querySelector('.ic-steer-queue-title')?.getAttribute('aria-expanded') === 'false' &&
        !document.querySelector('.ic-steer-queue-item')`, 'queue RPC accepted and list collapsed')
      await until(`(() => {
        const ta = document.querySelector('.ic-composer-textarea')
        return !ta.value && !ta.style.height && ta.offsetHeight === 44 && !ta.closest('.is-expanded')
      })()`, 'empty draft returns to its base height')
      await page.evaluate('document.activeElement.blur()')
      await until(`!document.querySelector('.ic-composer:focus-within') &&
        document.querySelector('.ic-steer-queue').getBoundingClientRect().top >= 0 &&
        document.querySelector('.ic-steer-queue').offsetHeight > 0`, 'visible queue after blur')
      await fits(340)
      await click('.ic-steer-queue-title')
      await until("document.querySelector('.ic-steer-queue-item')?.offsetHeight > 0", 'queued draft visible')
      await fits(340)
      await click('.ic-steer-queue-title')
      await resizeChat(640)
      await fits(640)
      await openOptions('quota with queue at 320×640')
      await pointerClick(options)

      await viewport(900, 1440)
      // The last mobile click leaves the pointer in place across the desktop reflow.
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
      await page.evaluate('new Promise(requestAnimationFrame)')
      assert.ok(await page.evaluate("matchMedia('(hover: hover) and (pointer: fine)').matches"), 'desktop mouse media')
      const tab = "document.querySelector('[data-testid=board-tab]')"
      const panel = "document.querySelector('[data-testid=board-summary]')"
      const count = "document.querySelector('[data-testid=board-progress]')"
      const checkDesktop = async (open, step) => {
        const expected = open ? `${panel}?.getBoundingClientRect().height > 0` : `${panel} === null`
        await until(`${tab}?.getAttribute('aria-expanded') === '${open}' && ${expected}`, step)
        assert.equal(await page.evaluate(`${count}?.getBoundingClientRect().width ?? 0`), 0,
          step + ' – desktop inline count must occupy zero width')
      }
      await until(`!document.querySelector('${options}') &&
        document.querySelector('.ic-steer-queue-item')?.offsetHeight > 0`, 'desktop queue expanded')
      await checkDesktop(false, 'desktop initially closed')
      const rect = await page.evaluate(tab + '.getBoundingClientRect().toJSON()')
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x + 8, y: rect.y + 8 })
      await checkDesktop(true, 'hover opens board summary')
      assert.equal(await page.evaluate(tab + '.getBoundingClientRect().width'), rect.width)
      const progress = await page.evaluate(`${panel}.querySelector('[data-testid=board-summary-progress]').textContent`)
      assert.match(progress, /^\d+\/\d+$/)
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
      await checkDesktop(false, 'mouse leave closes board summary')
      assert.equal((await page.evaluate(tab + '.title')).match(/\d+/g)?.join('/'), progress)
      const pressTab = async (modifiers = 0) => {
        for (const type of ['keyDown', 'keyUp']) {
          await page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers })
        }
      }
      await page.evaluate(tab + '.nextElementSibling.focus()')
      await pressTab(8) // Shift+Tab from the archive tab
      await checkDesktop(true, 'keyboard opens board summary')
      assert.ok(await page.evaluate(`${tab}.matches(':focus-visible')`))
      for (const type of ['keyDown', 'keyUp']) {
        await page.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      }
      await checkDesktop(false, 'Escape closes board summary')
      assert.ok(await page.evaluate(`document.activeElement === ${tab}`))
      await pressTab()
      await pressTab(8)
      await checkDesktop(true, 'refocusing reopens board summary')
      await pressTab()
      await checkDesktop(false, 'keyboard leaves board')
      assert.ok(await page.evaluate(`!${tab}.matches(':focus')`))
      await page.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      await until("matchMedia('(hover: none) and (pointer: coarse)').matches", 'touch media')
      await until(`${tab}.contains(${count}) && ${count}.offsetWidth > 0 && ${count}.offsetHeight > 0 &&
        getComputedStyle(${count}).visibility === 'visible' && getComputedStyle(${count}).opacity === '1'`, 'touch counts always visible')
      assert.equal(await page.evaluate(`${count}.textContent`), progress)

      await resizeChat(844, 390)
      const editor = '.ic-composer-textarea'
      const model = '[data-testid=topic-model-capsule]'
      const expanded = `document.querySelector('${options}').ariaExpanded === 'true'`
      const focusEditor = async () => {
        await tap(editor)
        await until(`document.activeElement.matches('${editor}') && ${expanded}`, 'typing with options open')
      }
      // Schedule on the page's own timer queue, which can be deferred during touch input.
      const blurAfterDispatch = () => page.evaluate(`new Promise(resolve => setTimeout(() => {
        const textarea = document.querySelector('${editor}')
        const focused = textarea === document.activeElement
        textarea.blur()
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(focused && document.activeElement === document.body)))
      }, 0))`)
      await tap(options)
      await focusEditor()
      // Withhold the compatibility click to isolate the gap after touchend. A zero-delay
      // pointerup reset must fail here even when mousedown would normally re-arm the guard.
      await page.evaluate(`document.querySelector('${model}').addEventListener('touchend', e => e.preventDefault(),
        { once: true, passive: false })`)
      await tap(model)
      assert.ok(await blurAfterDispatch(), 'textarea focused before touch gap blur')
      assert.ok(await page.evaluate(`${expanded} && document.querySelector('${model}').offsetHeight > 0`),
        'options must survive null blur between touchend and compatibility mousedown')
      await page.evaluate(`new Promise(resolve => setTimeout(() => {
        document.querySelector('${editor}').focus()
        document.activeElement.blur()
        resolve(true)
      }, 500))`)
      await until(`!(${expanded})`, 'touch without click releases the guard')

      await tap(options)
      await focusEditor()
      assert.ok(await blurAfterDispatch(), 'textarea focused before keyboard dismissal')
      await until(`!(${expanded})`, 'pointer-free blur after a textarea tap closes options')

      await tap(options)
      for (const [control, panel] of [[model, 'model-picker'], ['[data-testid=quota-strip-open]', 'quota-view']]) {
        await focusEditor()
        // Chromium normally focuses buttons. Reproduce Safari's null relatedTarget on the
        // native compatibility mousedown, leaving the browser to deliver the touch click.
        await page.evaluate(`(() => {
          const button = document.querySelector('${control}')
          window.touchClickVisible = false
          button.addEventListener('mousedown', e => {
            e.preventDefault()
            document.activeElement.blur()
          }, { once: true })
          button.addEventListener('click', e => {
            window.touchClickVisible = e.isTrusted && e.pointerType === 'touch' &&
              document.activeElement === document.body && button.offsetHeight > 0 && ${expanded}
          }, { once: true })
        })()`)
        await tap(control)
        await until(`window.touchClickVisible && document.querySelector('[data-testid=${panel}]')?.offsetHeight > 0`,
          control + ' remains visible through touch click and opens ' + panel)
        if (control === model) {
          await tap(model)
          await until("!document.querySelector('[data-testid=model-picker]')", 'dismiss model picker')
        }
      }
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stop(kernel)
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
