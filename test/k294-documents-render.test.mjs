// @tier render @area knowledge files
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { observeInPage, settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut, REPO_ROOT } from './helpers/evidence-out.mjs'
import { artifactName, distribution, seedDocuments, tail, titleOf } from './helpers/k294-documents.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const phase = process.env.IC_K294_EVIDENCE
const binary = findChromium()
const capture = ['before', 'after'].includes(phase)
const folder = process.env.IC_K294_OUT || ''
if (capture && folder) assert.match(folder, /^k\d+[-_a-z0-9]*$/i)
const out = capture && evidenceOut(folder)
if (capture) mkdirSync(out, { recursive: true })
const list = '[data-testid=kb-document-list]'
const drawer = '[data-testid=kb-detail-drawer]'
const search = '.ic-kb-search input'
const pager = '[data-testid=kb-document-pager]'
const setValue = (selector, value) => `window.setField(${JSON.stringify(selector)}, ${JSON.stringify(value)})`

function pageHooks() {
  window.one = selector => document.querySelector(selector)
  window.all = selector => [...document.querySelectorAll(selector)]
  window.setField = (selector, value) => {
    const el = window.one(selector)
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  window.errors = []
  window.addEventListener('error', e => window.errors.push(e.message))
  window.addEventListener('unhandledrejection', e => window.errors.push(String(e.reason)))
  window.requests = []
  const fetch = window.fetch.bind(window)
  window.fetch = (url, opts) => {
    if (/\/rpc\/(list-documents|get-document)$/.test(url)) {
      window.requests.push({ name: url.split('/').pop(), input: JSON.parse(opts.body).input })
    }
    return fetch(url, opts)
  }
}

for (const count of capture ? [300, 3000] : [43]) {
  renderTest(`#294 Chromium · ${count} 篇文档的分页、文尾搜索、深链、编辑、归档与产物`, {
    skip: !binary && !capture && '未找到 Chromium 或 Chrome',
  }, async signal => {
    const root = makeTempRoot('ic-k294-render-')
    const [port, mcpPort, debugPort] = await freePorts(3)
    let kernel, browser, page
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
    try {
      seedDocuments(root, count)
      kernel = startKernel({ repo: REPO_ROOT, root, port, mcpPort })
      await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
      browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
      page = await openPage(debugPort)
      const { evaluate, send } = page
      const wait = expr => waitFor(() => evaluate(`Boolean(${expr})`), expr)
      const click = selector => evaluate(`one('${selector}').click()`)
      const measure = async (triggerExpr, readyExpr) => {
        const result = await observeInPage(evaluate, { triggerExpr, readyExpr, timeoutMs: 15000 })
        assert.ok(result.ok, readyExpr)
        return result.elapsedMs
      }
      await send('Page.enable')
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageHooks})();` })
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false })
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
      const metrics = { browser: (await send('Browser.getVersion')).product, count, runs: [] }
      const rounds = capture ? 6 : 1
      for (let i = 1; i <= rounds; i++) {
        const shot = async (name, selector) => {
          if (!capture || i !== rounds || count !== 3000) return
          await waitCssSettled(evaluate, selector, { signal })
          const save = async path => writeFileSync(path, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
          await save(join(out, `k294-${phase}-${name}.png`))
          const visual = join(out, 'k294-visual')
          mkdirSync(visual, { recursive: true })
          await evaluate(`one('${selector}').style.outline = '2px solid #ce7518'`)
          await save(join(visual, `${phase}-${name}.png`))
          await evaluate(`one('${selector}').style.outline = ''`)
        }
        await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0&round=${i}` })
        await wait(`location.search.endsWith('round=${i}') && one('.ic-shell[data-ic-ready=true] .ic-sb-foot [aria-label="知识库"]')`)
        const firstMs = await measure(`
          one('.ic-sb-foot [aria-label="知识库"]').click()
          const tabs = new MutationObserver(() => {
            const docs = one('[data-testid=kb-tab-documents]')
            if (docs) { tabs.disconnect(); docs.click() }
          })
          tabs.observe(document.body, { childList: true, subtree: true })
        `, `one('${list} .ic-kb-row-title')?.textContent === '${titleOf(count)}'`)
        assert.equal(await evaluate(`all('${list} button').length`), 20)
        assert.equal(await evaluate("one('[data-testid=kb-count-documents]').textContent"), String(count))
        const calls = await evaluate('window.requests')
        assert.ok(!calls.some(call => call.name === 'get-document'))
        if (phase !== 'before') assert.ok(calls.every(call => !call.input.includeContent))
        const sizes = await evaluate("performance.getEntriesByType('resource').filter(e => e.name.endsWith('/list-documents')).map(e => e.decodedBodySize)")
        assert.ok(sizes.some(n => n > 0))
        const heap = (await send('Runtime.getHeapUsage')).usedSize
        await shot('list', '.ic-kb-toolbar')
        await evaluate(`one('${pager}').scrollIntoView({block:'end'})`)
        await settleFrames(evaluate)
        const pageMs = await measure(`one('${pager} .ic-kb-pager-num:nth-of-type(3)').click()`,
          `one('${list} .ic-kb-row-title')?.textContent === '${titleOf(count - 20)}'`)
        await evaluate(`one('${pager}').scrollIntoView({block:'end'})`)
        await shot('page', pager)
        await evaluate("one('.ic-kb-page').scrollTop = 0")
        const searchMs = await measure(setValue(search, tail),
          `all('${list} button').length === 2 && one('${list}').textContent.includes('${titleOf(2)}')`)
        if (phase !== 'before') {
          const requests = await evaluate("requests.filter(r => r.name === 'list-documents').map(r => r.input)")
          assert.deepEqual(requests.map(r => r.page), [1, 2, 1])
          assert.ok(requests.every(r => r.limit === 20 && !r.includeContent))
          assert.equal(requests[2].query, tail)
          assert.ok(await evaluate(`all('${list} .ic-kb-row-summary').every(el => el.textContent.includes('Lighthouse_42'))`))
        }
        await shot('search', list)
        const detailMs = await measure(`one('${list} button').click()`, `one('${drawer}')?.textContent.includes('Lighthouse_42')`)
        const details = await evaluate("requests.filter(r => r.name === 'get-document').length")
        assert.equal(details, phase === 'before' ? 0 : 1)
        metrics.runs.push({ firstMs, pageMs, searchMs, detailMs, heap, sizes, calls, details })
        if (i < rounds) continue
        await click(drawer + ' .ic-modal-head button')
        await wait(`!one('${drawer}')`)
        await evaluate(setValue(search, ''))
        await wait(`one('${list} .ic-kb-row-title')?.textContent === '${titleOf(count)}'`)
        await click('[data-testid=topbar-search-trigger]')
        await wait("document.activeElement === one('[data-testid=command-palette-input]') && !!document.activeElement")
        await send('Input.insertText', { text: 'Lighthouse_42' })
        const hit = `all('.ic-cmd-item').find(el => el.textContent.includes('${titleOf(8)}'))`
        await wait(hit)
        await evaluate(hit + '.click()')
        await wait(`one('${drawer}')?.textContent.includes('Lighthouse_42') && !one('[data-testid=command-palette]')`)
        assert.equal(await evaluate(`one('${drawer} h2').textContent`), titleOf(8))
        await shot('deep', drawer)
        await evaluate(`all('${drawer} .ic-kb-actions button').find(b => b.textContent.includes('编辑')).click()`)
        const area = '[data-testid=kb-doc-modal] textarea'
        await wait(`one('${area}')?.value.includes('Lighthouse_42')`)
        await evaluate(`window.setField('${area}', '航迹复核已完成。\\n\\n' + one('${area}').value)`)
        await click('[data-testid=kb-doc-modal] button[type=submit]')
        await wait(`!one('[data-testid=kb-doc-modal]') && one('${drawer}')?.textContent.includes('航迹复核已完成') && one('${list} .ic-kb-row-summary')?.textContent.includes('航迹复核已完成')`)
        await shot('edit', drawer + ' .ic-kb-actions')
        await click(drawer + ' .ic-modal-head button')
        await wait(`!one('${drawer}')`)
        await click(list + ' button')
        await wait(`one('${drawer}')?.textContent.includes('航迹复核已完成')`)
        await click(drawer + ' .ic-modal-head button')
        await wait(`!one('${drawer}')`)
        await click('[data-testid=kb-tab-memories]')
        await wait("one('.ic-kb-pick input')")
        await click('.ic-kb-pick input')
        await click('[data-testid=kb-memory-pager] .ic-kb-pager-num:nth-of-type(3)')
        await wait("all('.ic-kb-pick').length === 3")
        await click('.ic-kb-pick input')
        await wait("one('.ic-kb-batch-count').textContent.includes('2')")
        await evaluate("all('.ic-kb-toolbar [role=tab]').find(el => el.textContent.includes('已归档')).click()")
        await wait("one('[data-testid=kb-archived-badge]') && !one('.ic-kb-batch-count') && all('.ic-kb-pick').length === 1")
        await click('[data-testid=kb-artifacts]')
        await wait("all('.ic-artifact-row').length === 2")
        await evaluate(setValue(search, '海图采样'))
        await wait(`all('.ic-artifact-row').length === 1 && one('.ic-artifact-open').textContent.includes('${artifactName}')`)
        const file = await evaluate("one('.ic-artifact-row a').href")
        const url = new URL(file)
        assert.equal(url.origin, kernel.base)
        assert.match(url.searchParams.get('base'), /adhoc[/\\]tp-atlas$/)
        const response = await fetchBounded(file)
        assert.match(response.headers.get('content-disposition'), /attachment/)
        assert.equal(await response.text(), '观测记录 42')
        await evaluate(setValue(search, titleOf(7)))
        await wait("one('.ic-artifact-row a')?.href.includes('/api/documents/doc-atlas-7')")
        const download = await fetchBounded(await evaluate("one('.ic-artifact-row a').href"))
        assert.match(download.headers.get('content-disposition'), /attachment/)
        assert.ok((await download.text()).includes(titleOf(7)))
        await click('.ic-artifact-open')
        await wait(`one('${drawer}')?.textContent.includes('第 7 号观测记录')`)
        if (phase !== 'before') {
          await click(drawer + ' .ic-modal-head button')
          await wait(`!one('${drawer}')`)
          await evaluate(setValue(search, ''))
          await click('[data-testid=kb-tab-documents]')
          await wait(`one('${list} .ic-kb-row-summary')?.textContent.includes('航迹复核已完成')`)
          // Delay an already-arrived response past the next search. Even a transport ignoring
          // cancellation must not be allowed to overwrite the newer result.
          await evaluate(`(() => {
            const original = window.fetch
            window.fetch = async (url, opts) => {
              const response = await original(url, opts)
              if (!String(url).endsWith('/list-documents')) return response
              window.fetch = original
              const payload = await response.json()
              return { ok: true, status: 200, json: () => new Promise(resolve => {
                window.releaseList = () => resolve(payload)
              }) }
            }
          })()`)
          await evaluate(setValue(search, '潮位预报'))
          await wait('window.releaseList')
          await evaluate(setValue(search, 'artifact'))
          await wait(`all('${list} button').length === 1 && one('${list} .ic-kb-row-title').textContent === '${titleOf(7)}'`)
          await evaluate('releaseList()')
          await settleFrames(evaluate)
          assert.equal(await evaluate(`one('${list} .ic-kb-row-title').textContent`), titleOf(7))
          await evaluate(setValue(search, ''))
          await wait(`all('${list} button').length === 20`)
          await evaluate(setValue('[data-testid=kb-sort]', 'updated-asc'))
          await evaluate("one('[data-testid=kb-sort]').dispatchEvent(new Event('change', { bubbles: true }))")
          await wait(`one('${list} .ic-kb-row-title')?.textContent === '${titleOf(1)}'`)
          await evaluate(setValue('[data-testid=kb-document-pager-size]', '50'))
          await evaluate("one('[data-testid=kb-document-pager-size]').dispatchEvent(new Event('change', { bubbles: true }))")
          await wait(`all('${list} button').length === ${Math.min(50, count)}`)
          await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
          await wait('innerWidth === 390')
          await waitCssSettled(evaluate, '.ic-kb-toolbar', { signal })
          assert.equal(await evaluate("one('.ic-kb-page').scrollWidth <= one('.ic-kb-page').clientWidth"), true)
        }
        assert.deepEqual(await evaluate('window.errors'), [])
      }
      if (capture) {
        for (const key of ['firstMs', 'pageMs', 'searchMs', 'detailMs', 'heap']) metrics[key] = distribution(metrics.runs.map(r => r[key]))
        writeFileSync(join(out, `k294-${phase}-${count}.json`), JSON.stringify(metrics, null, 2) + '\n')
      }
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stop(kernel?.proc)
      removeTempRoot(root)
    }
  })
}
