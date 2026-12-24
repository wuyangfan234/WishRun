// @tier render @area quota
// #74 Antigravity compliance notice. Detection attaches a structured notice to the Antigravity row only;
// the source is still listed, addable and checkable. Detection stays offline and never runs `agy`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { stubCli } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { join } from 'node:path'
import {
  automaticQuotaProviders, createCoreEngine, DEFAULT_QUOTA_PROVIDERS, listDetectedQuotaSources,
} from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import { en } from '../frontend/src/lib/i18n/en.js'
import { quotaPolicyNotice } from '../frontend/src/lib/quota-view.js'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, stop, waitFor } from './helpers/real-render.mjs'

const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
const ext = process.platform === 'win32' ? '.cmd' : ''
const NOTICE = { level: 'warning', risk: 'policy', textKey: 'quota.antigravityPolicyWarning' }
const KEYS = ['quota.antigravityPolicyWarning', 'quota.antigravityPolicyDetail', 'quota.antigravityProbeWarning', 'quota.policyNoticeMore', 'quota.policyNoticeLess']

/** Temp home with a fake `agy` (records if it ever runs) and an Antigravity/Gemini OAuth file. */
function fixtureHome(t, { gemini = false } = {}) {
  const { root: home, defer } = tempDir(t, 'ic-quota-74-')
  const bin = join(home, 'bin')
  mkdirSync(bin)
  mkdirSync(join(home, '.gemini'))
  const names = gemini ? ['agy', 'gemini'] : ['agy']
  for (const name of names) stubCli(bin, name, join(home, 'ran-' + name))
  writeFileSync(join(home, '.gemini', 'oauth_creds.json'), JSON.stringify({ access_token: 'fixture-only-token' }))
  return { home, bin, defer, ran: name => existsSync(join(home, 'ran-' + name)) }
}

test('#74 检测命中 Antigravity 时带结构化警示，零出网、不执行 agy、不回显凭据', t => {
  const { home, bin, ran } = fixtureHome(t)
  const offline = t.mock.method(globalThis, 'fetch', () => { throw Error('offline') })
  const sources = listDetectedQuotaSources({ env: { PATH: bin }, home })
  assert.deepEqual(sources, [{
    provider: 'antigravity', label: 'Antigravity', harness: 'antigravity-cli', evidence: 'both',
    cliPath: '…/bin/agy' + ext, credentialHint: '…/.gemini/oauth_creds.json', notice: NOTICE,
  }])
  assert.equal(offline.mock.callCount(), 0)
  assert.equal(ran('agy'), false)
  assert.doesNotMatch(JSON.stringify(sources), /fixture-only-token|ic-quota-74-/)
  // Each call returns its own object, so a caller mutating it cannot change the next listing.
  sources[0].notice.level = 'changed'
  assert.deepEqual(listDetectedQuotaSources({ env: { PATH: bin }, home })[0].notice, NOTICE)
})

test('#74 只给 Antigravity 加警示：共用凭据的 Gemini CLI 与无 agy 时都不加，也不剔除任何源', t => {
  const both = fixtureHome(t, { gemini: true })
  const rows = listDetectedQuotaSources({ env: { PATH: both.bin }, home: both.home })
  assert.deepEqual(rows.map(r => [r.provider, Boolean(r.notice)]), [['antigravity', true], ['gemini', false]])
  assert.equal(both.ran('agy') || both.ran('gemini'), false)

  // Without agy the shared OAuth file belongs to Gemini CLI, which carries no notice.
  const noAgy = fixtureHome(t)
  rmSync(join(noAgy.bin, 'agy' + ext))
  const gem = listDetectedQuotaSources({ env: { PATH: noAgy.bin }, home: noAgy.home })
  assert.deepEqual(gem.map(r => r.provider), ['gemini'])
  assert.equal('notice' in gem[0], false)
})

test('#74 i18n：zh/en 键位成对且非空，中文文案说明未授权、条款与封号风险、默认不建议但保留', () => {
  for (const key of KEYS) {
    assert.ok(zh[key]?.trim(), 'zh ' + key)
    assert.ok(en[key]?.trim(), 'en ' + key)
  }
  assert.match(zh['quota.antigravityPolicyDetail'], /未授权/)
  assert.match(zh['quota.antigravityPolicyDetail'], /服务条款/)
  assert.match(zh['quota.antigravityPolicyDetail'], /封禁/)
  assert.match(zh['quota.antigravityPolicyDetail'], /不建议/)
  assert.match(zh['quota.antigravityPolicyDetail'], /保留/)
  assert.match(en['quota.antigravityPolicyDetail'], /not authorized/)
  assert.match(en['quota.antigravityPolicyDetail'], /terms of service/)
  assert.match(en['quota.antigravityPolicyDetail'], /banned/)
  assert.match(en['quota.antigravityPolicyDetail'], /not recommended/)
  assert.match(en['quota.antigravityPolicyDetail'], /stays available/)

  // The frontend resolves both the detected row (notice.textKey) and a saved monitor (provider id).
  const detected = quotaPolicyNotice({ provider: 'antigravity', notice: NOTICE })
  assert.equal(detected.summary, zh['quota.antigravityPolicyWarning'])
  assert.equal(detected.detail, zh['quota.antigravityPolicyDetail'])
  assert.equal(detected.probe, zh['quota.antigravityProbeWarning'])
  assert.deepEqual(quotaPolicyNotice({ id: 'qp-manual-x', provider: ' Antigravity ' }), detected)
  assert.equal(quotaPolicyNotice({ provider: 'gemini' }), null)
  assert.equal(quotaPolicyNotice({ provider: 'custom', notice: { textKey: 'common.close' } }), null)
})

test('#74 默认预设与手动源不变：预设仍含启用的 Antigravity，手动源不替代预设', () => {
  const preset = DEFAULT_QUOTA_PROVIDERS.find(p => p.id === 'qp-antigravity')
  assert.deepEqual(
    { provider: preset.provider, harness: preset.harness, authMode: preset.authMode, enabled: preset.enabled },
    { provider: 'antigravity', harness: 'antigravity-cli', authMode: 'native', enabled: true },
  )
  assert.equal('notice' in preset, false)
  const manual = { id: 'qp-manual-1', provider: 'antigravity', harness: 'antigravity-cli' }
  assert.equal(automaticQuotaProviders([manual]), DEFAULT_QUOTA_PROVIDERS)
  const legacy = { id: 'qp-antigravity', provider: 'antigravity' }
  assert.deepEqual(automaticQuotaProviders([manual, legacy]), [legacy])
})

async function workspace(fixture) {
  const core = createCoreEngine({ dataDir: join(fixture.home, 'data'), workspaceDir: fixture.home, log: null })
  fixture.defer(() => core.dispose())
  const server = createStandaloneServer({ core, quotaDetection: { home: fixture.home, env: { PATH: fixture.bin } }, log: null })
  const { port } = await server.listen(0)
  const base = 'http://127.0.0.1:' + port
  return {
    core, base,
    call: async (name, input = {}) => (await rpc(base, name, input)).result,
    close: async () => {
      server.server.closeAllConnections()
      await server.close()
    },
  }
}

test('#74 检测 RPC 透出警示；添加不探测、enabled 默认开、不影响其他源；显式探测仍可执行', async t => {
  const fixture = fixtureHome(t)
  const ws = await workspace(fixture)
  // A separate t.after would run after home removal. EBUSY would leave the listener alive.
  fixture.defer(ws.close)
  const realFetch = globalThis.fetch
  const outgoing = []
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    if (String(url).startsWith(ws.base + '/api/rpc/')) return realFetch(url, opts)
    outgoing.push(String(url))
    throw Error('offline')
  })
  const { sources } = await ws.call('list-detected-quota-sources')
  assert.deepEqual(sources.map(s => [s.provider, s.notice]), [['antigravity', NOTICE]])
  const { provider } = await ws.call('save-quota-provider', {
    provider: 'antigravity', label: 'Antigravity', harness: 'antigravity-cli', authMode: 'native',
    enabled: true, detected: true, manualOnly: true,
  })
  const row = ws.core.db.getQuotaProvider(provider.id)
  assert.equal(row.enabled, true)
  assert.equal(row.lastCheckedAt, 0)
  assert.deepEqual(row.status, {})
  assert.deepEqual(outgoing, [])
  assert.equal(fixture.ran('agy'), false)
  // The notice is informational: an explicit check still runs (and reaches the mocked network only).
  const home = process.env[homeKey]
  process.env[homeKey] = fixture.home
  try {
    await ws.call('refresh-quota-provider', { id: provider.id })
  } finally {
    process.env[homeKey] = home
  }
  assert.equal(outgoing.length, 1)
  assert.match(outgoing[0], /^https:\/\/daily-cloudcode-pa\.googleapis\.com\//)
  assert.ok(ws.core.db.getQuotaProvider(provider.id).lastCheckedAt > 0)
})

const chromium = findChromium()
// Screenshots go outside the repo (evidence/** is not in this card's lane): IC_K74_SHOTS=<dir>.
const shotsDir = process.env.IC_K74_SHOTS || ''

renderTest('#74 Chromium 真渲染：检测行、已添加卡片与立即探测旁都显示警示，可展开全文且不阻断操作', {
  skip: !chromium && 'Chromium unavailable', timeout: 90000,
}, async (signal, t) => {
  const fixture = fixtureHome(t)
  const ws = await workspace(fixture)
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await ws.call('save-settings', { onboardingCompleted: true })
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary: chromium, debugPort, userDataDir: join(fixture.home, 'chrome') })
    page = await openPage(debugPort)
    const run = page.evaluate
    const wait = expr => waitFor(() => run(expr), 15000, expr)
    const el = id => `document.querySelector('[data-testid="${id}"]')`
    const click = id => run(`${el(id)}.click()`)
    const shot = async name => {
      await run('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))')
      // Nothing inside the modal or the card may overflow horizontally.
      assert.ok(await run(`[...document.querySelectorAll('.ic-quota-modal .ic-modal-body, .ic-quota-notice, .ic-quota-provider')].every(e => e.scrollWidth <= e.clientWidth + 1)`), name)
      if (!shotsDir) return
      mkdirSync(shotsDir, { recursive: true })
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(shotsDir, name + '.png'), Buffer.from(data, 'base64'))
    }
    const open = async (width, locale) => {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: width === 390 ? 844 : 930, deviceScaleFactor: 1, mobile: width === 390 })
      await run(`localStorage.setItem('infinite-code:locale','${locale}')`)
      await page.send('Page.reload')
      await wait(`!!document.querySelector('[data-ic-ready="true"]')`)
      if (width === 390) await run("document.querySelector('.ic-mobile-menu-btn').click()")
      const nav = `document.querySelector('.ic-rail-btn[aria-label="${locale === 'zh' ? '额度与用量' : 'Quota & usage'}"]')`
      await wait(`!!${nav}`)
      await run(`${nav}.click()`)
      await wait(`!!(${el('quota-add-first')} || ${el('quota-add-provider')})`)
    }
    await page.send('Page.navigate', { url: ws.base })
    await wait(`document.querySelector('[data-ic-ready="true"]') !== null`)

    // ① Detection list row.
    for (const [width, locale] of [[1440, 'zh'], [390, 'zh'], [390, 'en']]) {
      const msgs = locale === 'zh' ? zh : en
      await open(width, locale)
      await click('quota-add-first')
      await wait(`!!${el('quota-source-notice-antigravity')}`)
      const notice = el('quota-source-notice-antigravity')
      assert.equal(await run(`${notice}.open`), false)
      assert.equal(await run(`${notice}.querySelector('.ic-quota-notice-more').innerText.trim()`), msgs['quota.policyNoticeMore'])
      assert.equal(await run(`${notice}.querySelector('.ic-quota-notice-summary').innerText`), msgs['quota.antigravityPolicyWarning'])
      assert.equal(await run(`!!${notice}.querySelector('summary svg')`), true)
      assert.equal(await run(`${el('quota-add-antigravity')}.disabled`), false)
      await shot(`${width}-${locale}-detected`)
      await run(`${notice}.querySelector('summary').click()`)
      assert.equal(await run(`${notice}.open`), true)
      assert.equal(await run(`${notice}.querySelector('p').innerText`), msgs['quota.antigravityPolicyDetail'])
      assert.equal(await run(`${notice}.querySelector('.ic-quota-notice-more').innerText.trim()`), msgs['quota.policyNoticeLess'])
      await shot(`${width}-${locale}-detected-open`)
      if (width === 390) {
        const h = await run(`${notice}.querySelector('summary').getBoundingClientRect().height`)
        assert.ok(h >= 40, 'summary tap height ' + h)
      }
    }

    // Add from the detection row: one save, zero refresh RPCs.
    await open(1440, 'zh')
    await click('quota-add-first')
    await wait(`!!${el('quota-add-antigravity')}`)
    await click('quota-add-antigravity')
    await wait(`!!${el('quota-add-provider')} && !${el('quota-provider-modal')}`)
    const [row] = ws.core.db.listQuotaProviders()
    assert.equal(row.provider, 'antigravity')
    assert.equal(row.enabled, true)
    assert.equal(row.lastCheckedAt, 0)
    const quotaCalls = () => run("window.__icRpcLog.map(r => r.name).filter(n => /quota/.test(n))")
    assert.deepEqual((await quotaCalls()).filter(n => n.startsWith('refresh-')), [])

    // ② Saved card notice and ③ the warning next to 立即探测.
    for (const [width, locale] of [[1440, 'zh'], [390, 'zh'], [1440, 'en']]) {
      const msgs = locale === 'zh' ? zh : en
      await open(width, locale)
      await wait(`!!${el('quota-provider-notice-' + row.id)}`)
      await run(`${el('quota-provider-' + row.id)}.scrollIntoView({ block: 'center' })`)
      assert.equal(await run(`${el('quota-provider-notice-' + row.id)}.querySelector('.ic-quota-notice-summary').innerText`), msgs['quota.antigravityPolicyWarning'])
      assert.equal(await run(`${el('quota-provider-probe-warning-' + row.id)}.innerText.trim()`), msgs['quota.antigravityProbeWarning'])
      assert.equal(await run(`${el('quota-provider-refresh-' + row.id)}.getAttribute('aria-describedby')`), 'quota-warning-' + row.id)
      assert.equal(await run(`${el('quota-provider-refresh-' + row.id)}.disabled`), false)
      await shot(`${width}-${locale}-card`)
    }

    // The warning does not block the explicit check: one refresh RPC, recorded on the row.
    // The OS home directory points at the fixture only for this click, so the probe reads the fake OAuth file.
    await open(1440, 'zh')
    await wait(`!!${el('quota-provider-refresh-' + row.id)}`)
    const realFetch = globalThis.fetch
    const home = process.env[homeKey]
    const outgoing = []
    process.env[homeKey] = fixture.home
    globalThis.fetch = (url, opts) => {
      if (String(url).startsWith(ws.base)) return realFetch(url, opts)
      outgoing.push(String(url))
      return Promise.reject(Error('offline'))
    }
    try {
      await click('quota-provider-refresh-' + row.id)
      await wait(`${el('quota-provider-status-' + row.id)}.innerText !== '${zh['quota.unchecked']}'`)
    } finally {
      globalThis.fetch = realFetch
      process.env[homeKey] = home
    }
    assert.deepEqual((await quotaCalls()).filter(n => n.startsWith('refresh-')), ['refresh-quota-provider'])
    assert.equal(outgoing.length, 1)
    assert.ok(ws.core.db.getQuotaProvider(row.id).lastCheckedAt > 0)
    assert.equal(await run(`!!${el('quota-provider-notice-' + row.id)}`), true)
    assert.equal(fixture.ran('agy'), false)
  } finally {
    unwatch()
    page?.close()
    try { await stop(browser?.proc) } finally { await ws.close() }
  }
})
