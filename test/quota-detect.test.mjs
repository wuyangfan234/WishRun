// @tier render @area quota
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { stubCli } from './helpers/spawn-env.mjs'
import { join } from 'node:path'
import {
  createCoreEngine, DEFAULT_QUOTA_PROVIDERS, listDetectedQuotaSources, probeAllQuotaProviders,
  probeSingleQuotaProvider, quotaExhaustionFromProviders,
} from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, stop, waitFor } from './helpers/real-render.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const ext = process.platform === 'win32' ? '.cmd' : ''

const tempHome = () => makeTempRoot('ic-quota-44-')
const clean = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })

test('本机检测只看文件，不联网、不执行 CLI，路径不带用户目录或自定义目录', t => {
  const home = tempHome()
  t.after(() => clean(home))
  const env = { PATH: join(home, 'bin'), CODEX_HOME: join(home, 'private-account') }
  const offline = t.mock.method(globalThis, 'fetch', () => { throw Error('offline') })
  assert.deepEqual(listDetectedQuotaSources({ env, home }), [])
  for (const path of [env.PATH, env.CODEX_HOME, join(home, '.hermes')]) mkdirSync(path)
  for (const name of ['codex', 'claude']) {
    stubCli(env.PATH, name, join(home, 'ran'))
  }
  writeFileSync(join(env.CODEX_HOME, 'auth.json'), 'private-file-value')
  writeFileSync(join(home, '.hermes', '.env'), 'private-file-value')
  mkdirSync(join(home, '.grok', 'auth.json'), { recursive: true })
  const sources = listDetectedQuotaSources({ env, home })
  assert.deepEqual(sources, [
    { provider: 'codex', label: 'Codex', harness: 'codex-acp', evidence: 'both', cliPath: '…/bin/codex' + ext, credentialHint: '…/auth.json' },
    { provider: 'hermes', label: 'Hermes Agent', harness: 'hermes-acp', evidence: 'credential', credentialHint: '…/.hermes/.env' },
    { provider: 'claude', label: 'Claude Code', harness: 'claude-acp', evidence: 'binary', cliPath: '…/bin/claude' + ext },
  ])
  assert.equal(offline.mock.callCount(), 0)
  assert.equal(existsSync(join(home, 'ran')), false)
})

test('Gemini 与 Grok 可按 CLI 添加，不关联不存在的 harness', t => {
  const home = tempHome()
  t.after(() => clean(home))
  const bin = join(home, 'bin')
  mkdirSync(bin)
  for (const cli of ['gemini', 'grok']) stubCli(bin, cli)
  assert.deepEqual(listDetectedQuotaSources({ env: { PATH: bin }, home }), [
    { provider: 'gemini', label: 'Gemini CLI', harness: '', evidence: 'binary', cliPath: '…/bin/gemini' + ext },
    { provider: 'grok', label: 'Grok CLI', harness: '', evidence: 'binary', cliPath: '…/bin/grok' + ext },
  ])
})

async function workspace(t) {
  const root = tempHome()
  const quotaDetection = { home: root, env: { PATH: '' } }
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: root, log: null })
  const server = createStandaloneServer({ core, quotaDetection, log: null })
  const { port } = await server.listen(0)
  const close = async () => {
    server.server.closeAllConnections()
    await server.close()
    core.dispose()
    clean(root)
  }
  t?.after(close)
  const base = 'http://127.0.0.1:' + port
  const call = async (name, input = {}) => (await rpc(base, name, input)).result
  return { root, base, call, core, quotaDetection, close }
}

test('检测 RPC 忽略客户端路径，新增不会刷新或改动旧记录，后台与批量刷新跳过未探测源', async t => {
  const { root, base, call, core } = await workspace(t)
  const realFetch = globalThis.fetch
  const outgoing = []
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    if (url.startsWith(base + '/api/rpc/')) return realFetch(url, opts)
    outgoing.push({ url, headers: new Headers(opts.headers) })
    throw Error('offline')
  })
  const dispatch = t.mock.method(core, 'dispatchRpc')
  mkdirSync(join(root, '.codex'))
  writeFileSync(join(root, '.codex', 'auth.json'), 'not a token')
  const list = await call('list-detected-quota-sources', { home: '/missing', env: { PATH: '/missing' } })
  assert.deepEqual(list.sources.map(s => s.provider), ['codex'])
  assert.equal(core.db.listQuotaProviders().length, 0)
  const input = { provider: 'codex', label: 'Codex', harness: 'codex-acp', authMode: 'native', enabled: true, detected: true, manualOnly: true }
  const { provider: native } = await call('save-quota-provider', input)
  assert.deepEqual(core.db.listQuotaProviders().map(p => p.provider), ['codex'])
  const before = core.db.getQuotaProvider(native.id)
  assert.equal(before.enabled, true)
  assert.equal(before.authMode, 'native')
  await assert.rejects(call('save-quota-provider', input), /409/)
  const custom = { provider: 'custom', label: 'Meter', authMode: 'custom', manualOnly: true,
    baseUrl: 'https://example.invalid/meter', apiKey: 'local-test-secret', extraHeaders: 'X-Plan: local-test-header' }
  await assert.rejects(call('save-quota-provider', { ...custom, extraHeaders: 'bad header' }), /400/)
  const { provider: saved } = await call('save-quota-provider', custom)
  await call('save-quota-provider', { id: saved.id, label: 'Renamed' })
  assert.deepEqual(core.db.getQuotaProvider(native.id), before)
  assert.doesNotMatch(JSON.stringify([saved, await call('list-quota-providers'), await call('get-state')]), /local-test-/)
  assert.equal(dispatch.mock.calls.some(c => c.arguments[0].startsWith('refresh-')), false)
  const rows = core.db.listQuotaProviders()
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.deepEqual(row.status, {})
    assert.equal(row.lastCheckedAt, 0)
  }
  await assert.rejects(probeAllQuotaProviders(rows), /仅有手动探测源/)
  assert.deepEqual((await call('refresh-all-quotas')).probes, [])
  assert.equal(outgoing.length, 0)
  await call('refresh-quota-provider', { id: saved.id })
  assert.equal(outgoing.length, 1)
  assert.equal(outgoing[0].url, custom.baseUrl)
  assert.equal(outgoing[0].headers.get('x-plan'), 'local-test-header')
  assert.equal(outgoing[0].headers.get('authorization'), 'Bearer ' + custom.apiKey)
  await assert.rejects(probeAllQuotaProviders(core.db.listQuotaProviders()), /仅有手动探测源/)
  assert.equal(outgoing.length, 1)
  const bulk = await call('refresh-all-quotas')
  assert.deepEqual(bulk.probes.map(p => p.id), [saved.id])
  assert.equal(outgoing.length, 2)
  await call('save-quota-provider', { id: saved.id, clearApiKey: true })
  assert.equal(core.db.getQuotaProvider(saved.id).apiKey, '')
  assert.deepEqual(core.db.getQuotaProvider(native.id), before)
})

test('新增保留旧配置，批量探测只处理旧源，自定义端点不会收到自动发现的本机凭据', async t => {
  const { root, call, core } = await workspace(t)
  const legacy = core.db.saveQuotaProvider({ provider: 'custom', label: 'Existing', enabled: false, apiKey: 'existing-test-key' })
  const { provider } = await call('save-quota-provider', {
    provider: 'deepseek', label: 'Meter', baseUrl: 'https://example.invalid/quota', authMode: 'custom', manualOnly: true,
  })
  const rows = core.db.listQuotaProviders()
  assert.deepEqual(core.db.getQuotaProvider(legacy.id), legacy)
  const requests = []
  const options = {
    env: { DEEPSEEK_API_KEY: 'local-test-key' }, home: root,
    fetchImpl(url, init) { requests.push(new Headers(init.headers)); throw Error('offline') },
  }
  assert.deepEqual((await probeAllQuotaProviders(rows, options)).map(p => p.id), [legacy.id])
  assert.equal(requests.length, 0)
  await probeSingleQuotaProvider(core.db.getQuotaProvider(provider.id), options)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].has('authorization'), false)
})

test('#75 空库与仅有手动源时均用默认预设自动解除，手动 Codex 不参与也不影响 DeepSeek', async t => {
  const { root, core } = await workspace(t)
  const { db } = core
  const env = process.env
  process.env = { ...env, CODEX_HOME: root, DEEPSEEK_API_KEY: 'test-only' }
  t.after(() => { process.env = env })
  writeFileSync(join(root, 'auth.json'), JSON.stringify({ tokens: { access_token: 'test-only' } }))
  const requests = []
  t.mock.method(globalThis, 'fetch', url => {
    requests.push(url)
    return Response.json(url.includes('deepseek')
      ? { is_available: true, balance_infos: [{ currency: 'USD', total_balance: '10' }] }
      : { rate_limit: { primary_window: { used_percent: 20 } } })
  })
  const agentId = 'agent-builder'
  const configId = 'test-monitor'
  db.updateSettings({ quotaAutoResume: true, quotaProbeIntervalMs: 60_000 })
  let now = Date.now()
  async function check(provider, harness) {
    const modelConfigs = [{ id: configId, harness, model: provider }]
    db.saveAgent({ ...db.getAgent(agentId), modelConfigs })
    db.recordConfigCooldown({ agentId, configId, category: 'quota_spent' })
    db.openQuotaPause({ agentId })
    now += 61_000
    const result = await core.tickQuotaGate(now)
    assert.deepEqual(result.resumed, [agentId], result.probed[0]?.detail)
    assert.deepEqual(requests.splice(0), [DEFAULT_QUOTA_PROVIDERS.find(p => p.provider === provider).baseUrl])
  }
  await check('codex', 'codex-acp')
  assert.deepEqual(db.listQuotaProviders(), [])
  const manual = db.saveQuotaProvider({ id: 'qp-manual-codex', provider: 'codex', harness: 'codex-acp',
    baseUrl: 'https://manual.invalid/usage', enabled: true })
  await check('codex', 'codex-acp')
  await check('deepseek', 'dsh-acp')
  assert.deepEqual(db.listQuotaProviders(), [manual])
})

test('#91 空库与仅有手动源时诊断均覆盖 Codex 和 DeepSeek，混合库仅探测已有非手动源', async () => {
  const manual = { id: 'qp-manual-codex', provider: 'codex', harness: 'codex-acp', lastCheckedAt: 1 }
  const legacy = { id: 'existing', provider: 'codex', harness: 'codex-acp' }
  const codex = { harness: 'codex-acp', model: 'codex' }
  const deepseek = { harness: 'dsh-acp', model: 'deepseek-chat' }
  async function diagnose(agent, providers, expected) {
    const ids = []
    const result = await quotaExhaustionFromProviders({
      agent, providers, defaults: DEFAULT_QUOTA_PROVIDERS,
      probeAll: async rows => rows.map(({ id }) => {
        ids.push(id)
        return { id, exhausted: true }
      }),
    })
    assert.deepEqual(ids, expected)
    assert.equal(result.exhausted, expected.length > 0)
  }
  for (const providers of [[], [manual]]) {
    await diagnose(codex, providers, ['qp-codex'])
    await diagnose(deepseek, providers, ['qp-deepseek'])
  }
  await diagnose(codex, [manual, legacy], [legacy.id])
  await diagnose(deepseek, [manual, legacy], [])
})

test('无匹配预设时，自动恢复不会误把空结果当作额度已恢复', async t => {
  const { core, call } = await workspace(t)
  const { db } = core
  const agentId = 'agent-builder'
  const configId = 'test-monitor'
  db.saveAgent({ ...db.getAgent(agentId), modelConfigs: [{ id: configId, harness: 'hermes-acp', model: 'test' }] })
  db.updateSettings({ quotaAutoResume: true, quotaProbeIntervalMs: 60_000 })
  await call('save-quota-provider', { manualOnly: true, provider: 'custom', harness: 'hermes-acp', baseUrl: 'https://example.invalid/test' })
  const offline = t.mock.method(globalThis, 'fetch', () => { throw Error('offline') })
  db.recordConfigCooldown({ agentId, configId, category: 'quota_spent' })
  db.openQuotaPause({ agentId })
  const result = await core.tickQuotaGate(Date.now() + 61_000)
  assert.equal(result.probed[0]?.recovered, false)
  assert.match(result.probed[0].detail, /没有与 hermes-acp 对应的额度监控源/)
  assert.deepEqual(result.resumed, [])
  assert.ok(db.getActiveQuotaPause(agentId))
  assert.equal(offline.mock.callCount(), 0)
})

test('单个刷新抛错不丢失其他结果，不伪造失败记录，也不探测未点过的手动源', async t => {
  const { call, core } = await workspace(t)
  const good = core.db.saveQuotaProvider({ id: 'good', provider: 'custom', apiKey: 'test-only' })
  const bad = core.db.saveQuotaProvider({ id: 'bad', provider: 'custom' })
  const { provider: manual } = await call('save-quota-provider', { manualOnly: true, provider: 'custom' })
  const dispatch = core.dispatchRpc
  t.mock.method(core, 'dispatchRpc', (name, input) => {
    if (name === 'refresh-quota-provider' && input.id === bad.id) throw Error('fixture-sensitive')
    return dispatch(name, input)
  })
  const batch = await call('refresh-all-quotas')
  assert.deepEqual(batch.probes.map(p => p.id), [good.id])
  assert.deepEqual(batch.errors.map(p => p.id), [bad.id])
  assert.doesNotMatch(JSON.stringify(batch), /fixture-sensitive/)
  assert.ok(core.db.getQuotaProvider(good.id).lastCheckedAt > 0)
  assert.equal(core.db.getQuotaProvider(bad.id).lastCheckedAt, 0)
  assert.equal(core.db.getQuotaProvider(manual.id).lastCheckedAt, 0)
})

test('只保存请求头时保存、编辑、列表和工作台状态均不显示为已存 API Key', async t => {
  const { call } = await workspace(t)
  const { provider } = await call('save-quota-provider', {
    manualOnly: true, provider: 'custom', baseUrl: 'https://example.invalid', extraHeaders: 'X-Plan: local-test-header',
  })
  const { provider: edited } = await call('save-quota-provider', { id: provider.id, label: 'Renamed' })
  const { providers } = await call('list-quota-providers')
  const { quotaProviders } = await call('get-state')
  for (const row of [provider, edited, providers[0], quotaProviders[0]]) {
    assert.equal(row.hasApiKey, false)
    assert.equal(row.hasExtraHeaders, true)
    assert.equal(row.apiKeyMask, '')
    assert.doesNotMatch(JSON.stringify(row), /local-test-header|ic-quota-headers-v1/)
  }
  const { provider: both } = await call('save-quota-provider', { id: provider.id, apiKey: 'test-only' })
  assert.equal(both.hasApiKey, true)
  assert.equal(both.hasExtraHeaders, true)
  const { provider: cleared } = await call('save-quota-provider', { id: provider.id, clearApiKey: true })
  assert.equal(cleared.hasApiKey, false)
  assert.equal(cleared.hasExtraHeaders, false)
})

const chromium = findChromium()
const capture = process.env.IC_QUOTA_EVIDENCE === '1'
const out = capture ? evidenceOut('quota-44') : null

renderTest('Chromium 真渲染：空态、检测、一键添加、去重、自定义保存和显式探测', {
  skip: !chromium && 'Chromium unavailable', timeout: 90000,
}, async (signal, t) => {
  // t.after runs after renderTest releases its lock. Close both resources inside the body.
  const ws = await workspace()
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await ws.call('save-settings', { onboardingCompleted: true })
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary: chromium, debugPort, userDataDir: join(ws.root, 'chrome') })
    page = await openPage(debugPort)
    await checkQuotaDetection(t, page, ws)
  } finally {
    unwatch()
    page?.close()
    try { await stop(browser?.proc) } finally { await ws.close() }
  }
})

async function checkQuotaDetection(t, page, { root, base, core, quotaDetection }) {
  const run = page.evaluate
  const wait = expr => waitFor(() => run(expr), 15000, expr)
  const el = id => `document.querySelector('[data-testid="${id}"]')`
  const click = id => run(`${el(id)}.click()`)
  const fill = (id, value) => run(`(() => {
    const node = ${el(id)}
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, ${JSON.stringify(value)})
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const shot = async name => {
    await run('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))')
    assert.ok(await run(`[...document.querySelectorAll('.ic-quota-modal, .ic-quota-modal .ic-modal-body, .ic-quota-modal .ic-modal-foot')].every(e => e.scrollWidth <= e.clientWidth + 1)`), name)
    if (!capture) return
    mkdirSync(out, { recursive: true })
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(out, name + '.png'), Buffer.from(data, 'base64'))
  }
  const open = async (width, theme = 'light', locale = 'zh') => {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: width === 390 ? 844 : 930, deviceScaleFactor: 1, mobile: width === 390 })
    await run(`localStorage.setItem('infinite-code:theme','${theme}'); localStorage.setItem('infinite-code:locale','${locale}')`)
    await page.send('Page.reload')
    await wait(`document.querySelector('[data-ic-ready="true"]') && document.documentElement.dataset.theme === '${theme}'`)
    if (width === 390) await run("document.querySelector('.ic-mobile-menu-btn').click()")
    const nav = `document.querySelector('.ic-rail-btn[aria-label="${locale === 'zh' ? '额度与用量' : 'Quota & usage'}"]')`
    await wait(`!!${nav}`)
    await run(`${nav}.click()`)
    await wait(`!!${el('quota-add-first')}`)
    await click('quota-add-first')
    await wait(`!!(${el('quota-detect-empty')} || ${el('quota-source-codex')})`)
    assert.equal(await run(`!!${el('quota-form-provider')}`), false)
  }
  await page.send('Page.navigate', { url: base })
  await wait(`document.querySelector('[data-ic-ready="true"]') !== null`)
  for (const width of capture ? [1440, 390] : [390]) {
    await open(width)
    assert.match(await run(`${el('quota-detect-empty')}.innerText`), /本机未检测到可用智能体/)
    assert.equal(await run(`${el('quota-custom')}.innerText`), '手动添加')
    await shot(width + '-empty')
    await click('quota-custom')
    await wait(`!!${el('quota-advanced')}`)
    assert.equal(await run(`${el('quota-advanced')}.open`), false)
    await shot(width + '-custom')
    await run(`${el('quota-advanced')}.querySelector('summary').click()`)
    assert.ok(await run(`${el('quota-form-provider')}.offsetWidth > 0`))
    await shot(width + '-advanced')
  }
  if (capture) {
    // Host evidence uses real CLI / credential path metadata only. Never probe these rows.
    delete quotaDetection.env
    delete quotaDetection.home
  } else {
    mkdirSync(join(root, '.codex'))
    writeFileSync(join(root, '.codex', 'auth.json'), '{}')
    mkdirSync(join(root, '.grok'))
    writeFileSync(join(root, '.grok', 'auth.json'), '{}')
  }
  if (capture) {
    for (const width of [1440, 390]) {
      for (const theme of ['light', 'dark']) {
        await open(width, theme)
        await shot(width + '-detected-' + theme)
      }
    }
    await open(390, 'dark', 'en')
    assert.match(await run(`${el('quota-provider-modal')}.innerText`), /Quota not checked/)
    await shot('390-detected-en')
    await click('quota-custom')
    await run(`${el('quota-advanced')}.querySelector('summary').click()`)
    await shot('390-advanced-en')
  }
  await open(390)
  assert.match(await run(`${el('quota-provider-modal')}.innerText`), /已检测到 · 未探测额度/)
  if (!capture) assert.ok(await run(`!!${el('quota-source-grok')}`))
  assert.equal(await run(`!!${el('quota-source-grok')}?.querySelector('code')`), false)
  assert.equal(await run(`${el('quota-source-codex')}.querySelector('code').innerText`), 'codex-acp')
  await click('quota-add-codex')
  await wait(`!!${el('quota-add-provider')} && !${el('quota-provider-modal')}`)
  const [native] = core.db.listQuotaProviders()
  assert.equal(native.provider, 'codex')
  assert.equal(native.authMode, 'native')
  assert.equal(native.enabled, true)
  assert.equal(await run(`${el('quota-provider-status-' + native.id)}.innerText`), '未探测')
  assert.equal(await run(`${el('quota-provider-refresh-' + native.id)}.innerText`), '立即探测')
  assert.equal(await run(`${el('quota-refresh-all')}.disabled`), true)
  await shot('390-added')
  await click('quota-add-provider')
  await wait(`${el('quota-add-codex')}?.disabled`)
  assert.equal(await run(`${el('quota-add-codex')}.innerText`), '已添加')
  await click('quota-custom')
  await fill('quota-form-label', 'Local file')
  await fill('quota-form-url', base + '/unused')
  await click('quota-method-file')
  assert.equal(await run(`!!${el('quota-form-url')}`), false)
  await fill('quota-form-path', join(root, 'missing.json'))
  await click('quota-form-save')
  await wait(`!${el('quota-provider-modal')}`)
  await click('quota-add-provider')
  await wait(`!!${el('quota-custom')}`)
  await click('quota-custom')
  await fill('quota-form-label', 'Custom meter')
  await fill('quota-form-url', base + '/api/system/info')
  await run(`${el('quota-advanced')}.querySelector('summary').click()`)
  await fill('quota-form-provider', 'meter')
  await fill('quota-form-harness', 'meter-cli')
  await fill('quota-form-auth', 'native')
  await fill('quota-form-apikey', 'test-only')
  await fill('quota-form-headers', 'X-Plan: example')
  await click('quota-form-save')
  await wait(`!${el('quota-provider-modal')}`)
  const rows = core.db.listQuotaProviders()
  assert.equal(rows.length, 3)
  const file = rows.find(row => row.label === 'Local file')
  assert.equal(file.credentialPath, join(root, 'missing.json'))
  assert.equal(file.baseUrl, '')
  const meter = rows.find(row => row.provider === 'meter')
  assert.equal(meter.harness, 'meter-cli')
  assert.equal(meter.authMode, 'native')
  assert.equal(meter.baseUrl, base + '/api/system/info')
  assert.ok(meter.apiKey)
  assert.ok(rows.every(row => row.lastCheckedAt === 0 && !Object.keys(row.status).length))
  const quotaCalls = () => run("window.__icRpcLog.map(r => r.name).filter(n => /quota/.test(n))")
  const before = await quotaCalls()
  assert.equal(before.filter(n => n === 'save-quota-provider').length, 3)
  assert.deepEqual(before.filter(n => n.startsWith('refresh-')), [])
  await click('quota-provider-refresh-' + file.id)
  await wait(`${el('quota-provider-status-' + file.id)}.innerText !== '未探测'`)
  const after = await quotaCalls()
  assert.deepEqual(after.filter(n => n.startsWith('refresh-')), ['refresh-quota-provider'])
  assert.deepEqual(core.db.listQuotaProviders().filter(p => p.lastCheckedAt > 0).map(p => p.id), [file.id])
  if (capture) writeFileSync(join(out, 'checks.json'), JSON.stringify({
    detected: listDetectedQuotaSources(), before, after, saved: rows.map(({ provider, authMode, enabled, status, lastCheckedAt }) =>
      ({ provider, authMode, enabled, status, lastCheckedAt })),
  }, null, 2) + '\n')

  // Check the failure presentation independently of the first-probe trace above.
  const dispatch = core.dispatchRpc
  t.mock.method(core, 'dispatchRpc', (name, input, opts) => {
    if (name === 'refresh-quota-provider' && input.id === file.id) return Promise.reject(Error('fixture-sensitive'))
    return dispatch(name, input, opts)
  })
  await click('quota-refresh-all')
  await wait(`${el('quota-provider-status-' + file.id)}.innerText === '刷新失败'`)
  assert.match(await run(`${el('quota-provider-problem-' + file.id)}.innerText`), /未收到探测结果/)
  assert.equal(await run(`${el('quota-provider-status-' + native.id)}.innerText`), '未探测')
  await click('quota-add-provider')
  await wait(`!!${el('quota-custom')}`)
  await click('quota-custom')
  await fill('quota-form-label', 'Headers only')
  await fill('quota-form-url', 'https://example.invalid/quota')
  await run(`${el('quota-advanced')}.querySelector('summary').click()`)
  await fill('quota-form-headers', 'X-Plan: example')
  await click('quota-form-save')
  await wait(`!${el('quota-provider-modal')}`)
  const headersOnly = core.db.listQuotaProviders().find(row => row.label === 'Headers only')
  await click('quota-provider-edit-' + headersOnly.id)
  await run(`${el('quota-advanced')}.querySelector('summary').click()`)
  assert.match(await run(`${el('quota-advanced')}.innerText`), /已存请求头/)
  assert.match(await run(`${el('quota-form-apikey')}.placeholder`), /可选/)
  assert.equal(await run(`${el('quota-form-headers')}.value`), '')
  await run("document.querySelectorAll('.ic-toast button').forEach(button => button.click())")
  await run(`${el('quota-form-clear-key')}.scrollIntoView({ block: 'center' })`)
  await shot('390-headers')
  await click('quota-form-clear-key')
  await click('quota-form-save')
  await wait(`!${el('quota-provider-modal')}`)
  assert.equal(core.db.getQuotaProvider(headersOnly.id).apiKey, '')
}
