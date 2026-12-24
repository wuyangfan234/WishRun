// @tier render @area shell cards files
// #329: Esc must close the attachment preview drawer and the reopened setup guide even when App re-renders while that
// very key press is being dispatched. Same defect as #328 (TodoDetailDrawer): the keydown effect depended on an inline
// callback of the parent, so a commit between two window listeners removed the old listener, and the new one was not on
// the running dispatch's list. Layers opened after either one still take Esc first.
// K329_SHOTS=<dir> also writes screenshots of the open overlay and of the page after the mid-render Esc.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { reopenMidExit, settleFrames, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const binary = findChromium()
const SHOTS = process.env.K329_SHOTS || ''
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

const PREVIEW = '[data-testid=attachment-preview]'
const GUIDE = '[data-testid=onboarding-guide]'
const LIGHTBOX = '[data-testid=image-lightbox]'
const PROJECT_FORM = '[data-testid=source-workspace]'
const DIR_PICKER = '[data-testid=directory-picker-modal]'

function seed(dataDir) {
  const dir = join(dataDir, 'attachments')
  mkdirSync(dir, { recursive: true })
  const db = openCoreDb({ dataDir })
  try {
    const attach = (id, originalName, mime, buf, dims = {}) => {
      const relPath = `${id}-${originalName}`
      writeFileSync(join(dir, relPath), buf)
      return db.createAttachment({
        id, originalName, mime, size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), relPath, scope: 'message', ...dims,
      })
    }
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: '星图工坊', autoDispatch: false })
    db.createTopic({ id: 'tp-notes', projectId: 'atlas', title: '观测记录整理', autopilot: false })
    attach('att-k329-img', 'orbit.png', 'image/png', PNG_1X1, { width: 1, height: 1 })
    const doc = attach('att-k329-doc', '观测记录.md', 'text/markdown', Buffer.from([
      '# 观测记录', '', '- 第一轮：轨道校准完成', '- 第二轮：等待复核', '', '![轨道示意](/api/attachments/att-k329-img)', '',
    ].join('\n')))
    db.appendTopicMessage('tp-notes', { id: 'tmsg-k329', role: 'user', content: '请看这份记录', meta: { attachments: [doc] }, createdAt: Date.UTC(2026, 0, 5, 2, 30) })
  } finally {
    db.close()
  }
}

/** Registers a render test on a real kernel + Chromium with the seeded topic open; `body` gets the shared helpers. */
function workbenchTest(name, body) {
  renderTest(name, {
    skip: !binary && '未找到 Chromium 或 Chrome',
    timeout: 90_000,
  }, async signal => {
    const [port, mcpPort, debugPort] = await freePorts(3)
    const root = makeTempRoot('ic-k329-render-')
    let kernel, browser, page
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
    try {
      seed(join(root, 'data'))
      kernel = startKernel({ repo: ROOT, root, port, mcpPort })
      await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
      browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
      page = await openPage(debugPort)
      const { evaluate, send } = page
      const wait = (expr, label = expr) => waitUntil(() => evaluate(expr), { label, signal })
      const click = sel => evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`)
      const presence = sel => evaluate(`document.querySelector(${JSON.stringify(sel)})?.dataset.presence || ''`)
      const gone = sel => wait(`!document.querySelector(${JSON.stringify(sel)})`, `${sel} closed`)
      const settled = (sel, extraExpr) => waitCssSettled(evaluate, sel, { signal, extraExpr })
      const key = async (k, vk, modifiers = 0) => {
        for (const type of ['keyDown', 'keyUp']) {
          await send('Input.dispatchKeyEvent', { type, key: k, code: k === 'k' ? 'KeyK' : k, windowsVirtualKeyCode: vk, modifiers })
        }
      }
      const shot = async name => {
        if (!SHOTS) return
        await wait("!document.querySelector('[data-presence=closing]')", 'exit animations done')
        // Same picture for the same UI: looping ambient motion back to its first frame, no machine-specific temp path.
        await evaluate(`(() => {
          for (const a of document.getAnimations()) if (a.effect?.getTiming().iterations === Infinity) { a.pause(); a.currentTime = 0 }
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
          while (walker.nextNode()) {
            const n = walker.currentNode
            if (n.nodeValue.includes('infinite-code.sqlite')) n.nodeValue = n.nodeValue.replace(/\\/\\S*infinite-code\\.sqlite/, 'infinite-code.sqlite')
          }
        })()`)
        await settleFrames(evaluate, 2)
        mkdirSync(SHOTS, { recursive: true })
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'))
      }

      await send('Page.enable')
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('infinite-code:welcome-seen', '1')" })
      await send('Page.navigate', { url: `${kernel.base}/?theme=light&topic=tp-notes` })
      await wait("Boolean(document.querySelector('.ic-shell[data-ic-ready=\"true\"]') && document.querySelector('[data-testid=attachment-doc-preview]'))", 'workbench ready')

      await body({
        evaluate, wait, click, presence, gone, settled, shot,
        esc: () => key('Escape', 27),
        openPalette: () => key('k', 75, 2),
        /**
         * Press Esc with an App re-render landing between two window keydown listeners. The one-off listener is
         * registered before `open()` mounts the overlay, so it runs first; collapsing the sidebar is App state, and React
         * commits it in the microtask that follows. The recorded facts prove that the commit really hit mid-dispatch.
         */
        async escDuringAppRender(open) {
          await evaluate(`(() => {
            window.__midEsc = null
            window.addEventListener('keydown', e => {
              const rail = () => document.querySelector('.ic-sidebar').dataset.rail
              const before = rail()
              document.querySelector('.ic-sb-toggle').click()
              queueMicrotask(() => { window.__midEsc = { key: e.key, dispatching: e.eventPhase !== Event.NONE, before, after: rail() } })
            }, { once: true })
          })()`)
          await open()
          await key('Escape', 27)
          assert.deepEqual(await evaluate('window.__midEsc'), { key: 'Escape', dispatching: true, before: 'false', after: 'true' },
            'App must re-render while the Esc is still being dispatched')
          await settled('.ic-sidebar', "el.dataset.rail === 'true'")
        },
      })
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stop(kernel?.proc)
      removeTempRoot(root)
    }
  })
}

workbenchTest('#329 附件预览抽屉：按键派发途中 App 重渲染仍能用 Esc 关闭且不抢焦点，后开的大图与表单优先处理 Esc', async ({ evaluate, wait, click, presence, gone, settled, shot, esc, openPalette, escDuringAppRender }) => {
  const openPreview = async () => {
    await click('[data-testid=attachment-doc-preview]')
    await settled(PREVIEW, "el.dataset.presence === 'open' && el.querySelector('.ic-att-preview-md h1') && el.querySelector('.ic-att-preview-md img')?.complete")
  }

  await escDuringAppRender(async () => {
    await openPreview()
    await shot('preview-open')
  })
  await shot('preview-escape-pressed')
  await gone(PREVIEW)
  await click('.ic-sb-toggle')
  await settled('.ic-sidebar', "el.dataset.rail === 'false'")

  // Focus goes to the close button once, on open. Re-running that effect on every App render used to pull it back there.
  await openPreview()
  const focused = () => evaluate("document.activeElement?.matches('[data-testid=attachment-preview] a[download]') ? 'download' : document.activeElement?.matches('[data-testid=attachment-preview] button.icon') ? 'close' : document.activeElement?.tagName")
  assert.equal(await focused(), 'close', 'focus moves into the drawer')
  await evaluate("document.querySelector('[data-testid=attachment-preview] a[download]').focus()")
  await click('.ic-sb-toggle')
  await settled('.ic-sidebar', "el.dataset.rail === 'true'")
  assert.equal(await focused(), 'download', 'an App re-render must not move focus inside the drawer')
  await click('.ic-sb-toggle')
  await settled('.ic-sidebar', "el.dataset.rail === 'false'")

  // The image inside the previewed document opens a lightbox above the drawer.
  const openLightbox = async () => {
    await click(`${PREVIEW} .ic-att-preview-md img`)
    await settled(LIGHTBOX)
  }
  await openLightbox()
  await esc()
  await gone(LIGHTBOX)
  assert.equal(await presence(PREVIEW), 'open', 'Esc closes the lightbox only')

  // A form opened later from the command palette holds focus, so it takes Esc before the drawer.
  await openPalette()
  await settled('[data-testid=command-palette]')
  await evaluate("[...document.querySelectorAll('[data-testid=command-palette] button')].find(b => b.textContent.includes('新建项目')).click()")
  await wait(`Boolean(document.querySelector('${PROJECT_FORM}')) && !document.querySelector('[data-testid=command-palette]')`)
  await shot('form-with-preview-open')
  await esc()
  await gone(PROJECT_FORM)
  await shot('form-with-preview-escape-pressed')
  assert.equal(await presence(PREVIEW), 'open', 'Esc closes the project form only')

  // A lightbox already on its way out no longer holds Esc back: a quick second press closes the drawer as well.
  await openLightbox()
  const quickSecondEsc = await reopenMidExit(evaluate, {
    selector: LIGHTBOX,
    triggerClose: esc,
    reopenExpr: "document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))",
  })
  assert.equal(quickSecondEsc.sawClosing, true, 'the second Esc must land while the lightbox is still leaving')
  await gone(PREVIEW)
})

workbenchTest('#329 手动上手引导：按键派发途中 App 重渲染仍能用 Esc 关闭，目录选择优先，提交中不关', async ({ evaluate, wait, click, presence, gone, settled, shot, esc, escDuringAppRender }) => {
  const openGuide = async () => {
    await click('[data-testid=settings-reopen-onboarding]')
    await settled(GUIDE, "el.dataset.presence === 'open' && el.dataset.guideMode === 'manual' && !el.querySelector('[data-testid=guide-recheck]')?.disabled")
  }
  await click('.ic-sb-foot [aria-label="设置"]')
  await settled('[data-testid=settings-reopen-onboarding]')

  await escDuringAppRender(async () => {
    await openGuide()
    await shot('guide-open')
  })
  await shot('guide-escape-pressed')
  await gone(GUIDE)
  await click('.ic-sb-toggle')
  await settled('.ic-sidebar', "el.dataset.rail === 'false'")

  // The directory picker opened from step 2 takes Esc first.
  await openGuide()
  await click('[data-testid=guide-step-head-1]')
  await wait("Boolean(document.querySelector('[data-testid=guide-use-demo]'))")
  await evaluate("document.querySelector('[data-testid=guide-step-1] .ic-input-row button.ic-btn').click()")
  await settled(DIR_PICKER)
  await esc()
  await gone(DIR_PICKER)
  assert.equal(await presence(GUIDE), 'open', 'Esc closes the directory picker only')

  // While a step is being saved Esc does nothing; once the request settles it works again.
  await evaluate(`(() => {
    const realFetch = window.fetch
    window.fetch = (url, ...rest) => String(url).includes('/api/rpc/import-github-project')
      ? new Promise((_, reject) => { window.__failSave = () => { window.fetch = realFetch; reject(new Error('held save')) } })
      : realFetch.call(window, url, ...rest)
  })()`)
  await click('[data-testid=guide-use-demo]')
  await wait("Boolean(window.__failSave) && document.querySelector('[data-testid=guide-use-demo]').disabled")
  await esc()
  await settleFrames(evaluate, 2)
  assert.equal(await presence(GUIDE), 'open', 'Esc is ignored while a step is being saved')
  await evaluate('window.__failSave()')
  await wait("document.querySelector('[data-testid=guide-use-demo]')?.disabled === false")
  await esc()
  await gone(GUIDE)
})
