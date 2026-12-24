// @tier integration @area quota engine
// #133 One Hermes profile selection for the model catalog, quota/credential reads, orchestrator calls and error
// hints; Kimi region/alias attribution (Hermes v1.0.4 kimi-coding / kimi-coding-cn); unknown never guessed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'
import { credentialCandidates, kimiRegionFromUrl } from '../src/core/credential-paths.mjs'
import { matchQuotaProvidersForAgent, quotaExhaustionFromProviders } from '../src/core/failover.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { kimiQuotaUrl, listDetectedQuotaSources, mergeQuotaProbeResult, probeSingleQuotaProvider } from '../src/core/quota-engine.mjs'
import { DETECT_SPECS, hermesProfileId, resolveHermesDiscoveryHome, resolveHermesProfile } from '../src/harness/detect-specs.mjs'
import { createHarnessDiscoveryService } from '../src/harness/model-discovery.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import { tempDir } from './helpers/temp-dir.mjs'

const execFileAsync = promisify(execFile)
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function writeFiles(dir, files = {}) {
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
}

// A home with a Hermes root (~/.hermes), named profiles and an optional sticky selector.
function hermesFixture(t, { active, root = {}, profiles = {}, home: homeFiles = {} } = {}) {
  const { root: home, defer } = tempDir(t, 'ic-k133-')
  const hermes = join(home, '.hermes')
  writeFiles(hermes, { 'config.yaml': 'model:\n  default: demo\n', ...root })
  for (const [name, files] of Object.entries(profiles)) writeFiles(join(hermes, 'profiles', name), { 'config.yaml': 'model: {}\n', ...files })
  if (active !== undefined) writeFileSync(join(hermes, 'active_profile'), `${active}\n`)
  writeFiles(home, homeFiles)
  return { home, hermes, defer, profileDir: name => (name === 'default' ? hermes : join(hermes, 'profiles', name)) }
}

function hermesManifest(args) {
  return { id: 'hermes-acp', launch: { command: 'hermes', args }, _meta: { 'infinite-code': { engine: 'hermes' } } }
}

function registryWith(manifest) {
  return { list: () => [manifest], get: id => (id === manifest.id ? manifest : undefined), byEngine: e => (e === 'hermes' ? manifest : undefined) }
}

// Records every request; answers the Kimi Code, Moonshot (cn / global) and DeepSeek quota shapes.
function recordingFetch() {
  const calls = []
  const reply = body => ({ ok: true, status: 200, async text() { return JSON.stringify(body) } })
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url))
    const auth = new Headers(init.headers).get('authorization') || ''
    calls.push({ at: u.host + u.pathname, key: auth.replace(/^Bearer /, '') })
    if (u.host === 'api.moonshot.cn') return reply({ data: { available_balance: 12.5 } })
    if (u.host === 'api.moonshot.ai') return reply({ data: { available_balance: 3.25 } })
    if (u.host === 'api.kimi.com') {
      return reply({ limits: [{ window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, detail: { limit: 100, remaining: 40, resetTime: '2026-12-31T00:00:00Z' } }] })
    }
    if (u.host === 'api.deepseek.com') return reply({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '9.00' }] })
    return { ok: false, status: 404, async text() { return '{}' } }
  }
  return { calls, fetchImpl }
}

const PROFILE_CASES = [
  { label: 'HERMES_HOME 指向根目录、无 active_profile → default', env: f => ({ HERMES_HOME: f.hermes }), args: [], expect: 'default' },
  { label: 'HERMES_HOME 指向根目录、active_profile=team → team', active: 'team', env: f => ({ HERMES_HOME: f.hermes }), args: [], expect: 'team' },
  { label: 'HERMES_HOME 指向 profiles/alt 固定选择，忽略 active_profile', active: 'team', env: f => ({ HERMES_HOME: join(f.hermes, 'profiles', 'alt') }), args: [], expect: 'alt' },
  { label: '启动参数 -p alt 优先于 active_profile', active: 'team', env: f => ({ HERMES_HOME: f.hermes }), args: ['acp', '-p', 'alt'], expect: 'alt' },
  { label: '启动参数 --profile=default 回到根目录', active: 'team', env: f => ({ HERMES_HOME: f.hermes }), args: ['acp', '--profile=default'], expect: 'default' },
  { label: '未设 HERMES_HOME：按 ~/.hermes 的 active_profile', active: 'team', env: () => ({}), args: [], expect: 'team' },
]

for (const c of PROFILE_CASES) {
  test(`#133 profile 组合「${c.label}」：模型目录、凭据候选、额度来源归属一致`, async t => {
    const f = hermesFixture(t, {
      active: c.active,
      root: { '.env': 'DEEPSEEK_API_KEY=ds-root-fake\n' },
      profiles: { team: { '.env': 'DEEPSEEK_API_KEY=ds-team-fake\n' }, alt: { '.env': 'DEEPSEEK_API_KEY=ds-alt-fake\n' } },
    })
    const env = c.env(f)
    const { home } = f
    const want = { home: f.profileDir(c.expect), name: c.expect }
    const manifest = hermesManifest(c.args)

    // The resolver itself, and the legacy home-only wrapper over it.
    assert.deepEqual(resolveHermesProfile({ env, home, cwd: home, args: c.args }), want)
    assert.equal(resolveHermesDiscoveryHome({ env, home, cwd: home, args: c.args }), want.home)

    // Model catalog: the discovery service's selection and the files its fingerprint reads.
    const svc = createHarnessDiscoveryService({ registry: registryWith(manifest), env, home, workspaceDir: home, log: quiet })
    f.defer(() => svc.dispose())
    assert.deepEqual(svc.hermesProfile(), want)
    const catalogFiles = DETECT_SPECS['hermes-acp'].authFiles({ env, home, cwd: home, args: c.args })
    assert.ok(catalogFiles.length && catalogFiles.every(file => file.startsWith(want.home + sep)), 'catalog reads only the selected profile')

    // Credential candidates follow the same profile, never the root or a sibling as well.
    const candidates = credentialCandidates('hermes', { env, home, hermesArgs: c.args, cwd: home })
    assert.deepEqual(candidates, ['config.yaml', '.env', 'auth.json'].map(file => join(want.home, file)))

    // Quota source: resolved by the engine itself and with the catalog's selection handed over (orchestrator path).
    for (const opts of [{ hermesArgs: c.args, cwd: home }, { hermesProfile: svc.hermesProfile() }]) {
      const { calls, fetchImpl } = recordingFetch()
      const probe = await probeSingleQuotaProvider({ id: 'qp-deepseek', provider: 'deepseek' }, { env, home, fetchImpl, ...opts })
      assert.equal(probe.status, 'ok')
      const owner = c.expect === 'default' ? 'root' : c.expect
      assert.deepEqual(calls.map(call => call.key), [`ds-${owner}-fake`], 'the key of the selected profile is the one probed')
      assert.equal(probe.sourceRef, `hermes:${c.expect}:DEEPSEEK_API_KEY`)
      assert.equal(hermesProfileId(svc.hermesProfile().home), hermesProfileId(want.home), 'catalog profile id matches the quota source profile')
    }
  })
}

test('#133 选择器失效（指向不存在的 profile）：目录与额度都标未知，不回落根目录或其他 profile', async t => {
  const f = hermesFixture(t, {
    active: 'ghost',
    root: { '.env': 'DEEPSEEK_API_KEY=ds-root-fake\nKIMI_CN_API_KEY=sk-cn-fake\n' },
    profiles: { team: { '.env': 'DEEPSEEK_API_KEY=ds-team-fake\n' } },
  })
  const env = { HERMES_HOME: f.hermes }
  const { home } = f
  assert.equal(resolveHermesProfile({ env, home }), null)
  const svc = createHarnessDiscoveryService({ registry: registryWith(hermesManifest([])), env, home, workspaceDir: home, log: quiet })
  f.defer(() => svc.dispose())
  assert.equal(svc.hermesProfile(), null)
  assert.deepEqual(DETECT_SPECS['hermes-acp'].authFiles({ env, home, cwd: home }), [])
  assert.deepEqual(credentialCandidates('hermes', { env, home }), [])

  const { calls, fetchImpl } = recordingFetch()
  const ds = await probeSingleQuotaProvider({ id: 'qp-deepseek', provider: 'deepseek' }, { env, home, fetchImpl })
  assert.equal(ds.status, 'unconfigured')
  assert.equal(ds.sourceRef, '')
  const kimi = await probeSingleQuotaProvider({ id: 'qp-kimi', provider: 'kimi' }, { env, home, fetchImpl })
  assert.equal(kimi.status, 'unconfigured')
  assert.deepEqual(calls, [], 'nothing is requested with a key from an unselected profile')

  const hermes = await probeSingleQuotaProvider({ id: 'qp-hermes', provider: 'hermes' }, { env, home, fetchImpl })
  assert.equal(hermes.status, 'unconfigured')
  assert.equal(hermes.credentialFile, '')
  assert.equal(hermes.note, zh['kernel.hermesProfileUnknown'])

  // Detection lists no Hermes credential either (no hermes command on this PATH).
  assert.equal(listDetectedQuotaSources({ env: { ...env, PATH: '' }, home }).some(s => s.provider === 'hermes'), false)
  // An explicit unknown handed over by the orchestrator wins over a resolvable environment.
  const ok = hermesFixture(t, { root: { '.env': 'DEEPSEEK_API_KEY=ds-root-fake\n' } })
  assert.equal(listDetectedQuotaSources({ env: { HERMES_HOME: ok.hermes, PATH: '' }, home: ok.home, hermesProfile: null }).some(s => s.provider === 'hermes'), false)
  assert.equal(listDetectedQuotaSources({ env: { HERMES_HOME: ok.hermes, PATH: '' }, home: ok.home }).find(s => s.provider === 'hermes')?.evidence, 'credential')
})

test('#133 通用 Hermes 凭据探测：ready 只代表检测到所选 profile 的配置线索，不伪造余额、路由或恢复', async t => {
  const f = hermesFixture(t, { active: 'team', profiles: { team: { 'auth.json': '{}' } } })
  const env = { HERMES_HOME: f.hermes }
  const { calls, fetchImpl } = recordingFetch()
  const probe = await probeSingleQuotaProvider({ id: 'qp-hermes', provider: 'hermes', label: 'Hermes' }, { env, home: f.home, fetchImpl })
  assert.equal(probe.status, 'ready')
  assert.equal(probe.configured, true)
  assert.equal(probe.balance, '')
  assert.deepEqual(probe.windows, [])
  assert.equal(probe.exhausted, false)
  assert.equal(probe.sourceRef, 'hermes:team')
  assert.ok(probe.credentialFile.startsWith(f.profileDir('team') + sep))
  assert.equal(probe.note, zh['kernel.hermesProfileClues'])
  assert.deepEqual(calls, [])

  const agent = { harness: 'hermes-acp', modelConfigs: [{ id: 'c', harness: 'hermes-acp', model: 'demo' }] }
  const verdict = await quotaExhaustionFromProviders({ agent, providers: [{ ...probe, harness: 'hermes-acp' }], probeAll: async () => [probe] })
  assert.equal(verdict.exhausted, false, 'a credential-only probe is no exhaustion signal')
  assert.match(verdict.detail, /ready/)
})

test('#133 余额快照只替同一来源兜底：换 profile 后失败不显示旧 profile 的余额', () => {
  const prev = { status: 'ok', balance: '¥1.00', windows: [], checkedAt: 1, sourceRef: 'hermes:default:DEEPSEEK_API_KEY' }
  const sameErr = { status: 'error', error: '请求失败：x', checkedAt: 2, sourceRef: 'hermes:default:DEEPSEEK_API_KEY' }
  const otherErr = { ...sameErr, sourceRef: 'hermes:team:DEEPSEEK_API_KEY' }
  assert.equal(mergeQuotaProbeResult(prev, sameErr).balance, '¥1.00')
  assert.equal(mergeQuotaProbeResult(prev, sameErr).stale, true)
  const crossed = mergeQuotaProbeResult(prev, otherErr)
  assert.equal(crossed.balance, undefined)
  assert.equal(crossed.stale, undefined)
  // Pre-#133 snapshots (no sourceRef) keep standing in for each other only.
  const legacy = { status: 'ok', balance: '¥2.00', windows: [], checkedAt: 1 }
  assert.equal(mergeQuotaProbeResult(legacy, { status: 'error', checkedAt: 2 }).balance, '¥2.00')
  assert.equal(mergeQuotaProbeResult(legacy, otherErr).balance, undefined)
})

test('#133 Kimi 地区路由：区域由 Hermes 变量或显式 base URL 决定，未知不请求', () => {
  assert.equal(kimiRegionFromUrl('https://api.moonshot.cn/v1'), 'cn')
  assert.equal(kimiRegionFromUrl('https://api.moonshot.ai/v1/'), 'global')
  assert.equal(kimiRegionFromUrl('https://api.kimi.com/coding'), 'code')
  for (const url of ['https://kimi-proxy.example/v1', 'http://api.moonshot.cn/v1', 'https://api.moonshot.cn:8443/v1', 'https://api.moonshot.cn/other', '']) {
    assert.equal(kimiRegionFromUrl(url), 'unknown', url)
  }
  assert.equal(kimiQuotaUrl('', 'cn'), 'https://api.moonshot.cn/v1/users/me/balance')
  assert.equal(kimiQuotaUrl('https://api.kimi.com/coding/v1/usages', 'global'), 'https://api.moonshot.ai/v1/users/me/balance', 'the preset URL counts as automatic')
  assert.equal(kimiQuotaUrl('https://custom.example/balance', 'unknown'), 'https://custom.example/balance', 'an explicit endpoint wins')
  assert.equal(kimiQuotaUrl('', 'unknown'), '')
})

async function kimiProbe(f, provider, { env = {}, row = {} } = {}) {
  const { calls, fetchImpl } = recordingFetch()
  const probe = await probeSingleQuotaProvider({ id: `qp-${provider}`, provider, label: 'Kimi', ...row }, { env: { HERMES_HOME: f.hermes, ...env }, home: f.home, fetchImpl })
  return { probe, calls }
}

test('#133 Kimi 地区变量（对应 Hermes test_kimi_cn_provider_listing）：只设 KIMI_CN_API_KEY 时只有 kimi-coding-cn', async t => {
  const f = hermesFixture(t, { root: { '.env': 'KIMI_CN_API_KEY=sk-cn-fake\n' } })
  for (const provider of ['kimi', 'kimi-coding-cn', 'kimi-cn', 'moonshot-cn']) {
    const { probe, calls } = await kimiProbe(f, provider)
    assert.deepEqual(calls, [{ at: 'api.moonshot.cn/v1/users/me/balance', key: 'sk-cn-fake' }], provider)
    assert.equal(probe.status, 'ok')
    assert.equal(probe.balance, '¥12.50')
    assert.equal(probe.kimiRegion, 'cn')
    assert.equal(probe.sourceRef, 'hermes:default:KIMI_CN_API_KEY')
  }
  for (const provider of ['kimi-coding', 'kimi-for-coding', 'moonshot']) {
    const { probe, calls } = await kimiProbe(f, provider)
    assert.equal(probe.status, 'unconfigured', `${provider} must not take the China key`)
    assert.deepEqual(calls, [])
  }
})

test('#133 Kimi 地区变量：只设 KIMI_API_KEY 时是国际站 kimi-coding；两者都有时按 Hermes 注册表顺序与别名区分', async t => {
  const intl = hermesFixture(t, { root: { '.env': 'KIMI_API_KEY=sk-intl-fake\n' } })
  const { probe, calls } = await kimiProbe(intl, 'kimi')
  assert.deepEqual(calls, [{ at: 'api.moonshot.ai/v1/users/me/balance', key: 'sk-intl-fake' }])
  assert.equal(probe.balance, '$3.25')
  assert.equal(probe.kimiRegion, 'global')
  assert.equal((await kimiProbe(intl, 'kimi-coding-cn')).probe.status, 'unconfigured')
  assert.equal((await kimiProbe(intl, 'kimi-coding')).calls[0].key, 'sk-intl-fake')

  const both = hermesFixture(t, { root: { '.env': 'KIMI_CN_API_KEY=sk-cn-fake\nKIMI_CODING_API_KEY=sk-intl-fake\n' } })
  assert.deepEqual((await kimiProbe(both, 'kimi')).calls, [{ at: 'api.moonshot.ai/v1/users/me/balance', key: 'sk-intl-fake' }])
  assert.deepEqual((await kimiProbe(both, 'kimi-coding-cn')).calls, [{ at: 'api.moonshot.cn/v1/users/me/balance', key: 'sk-cn-fake' }])
  assert.equal((await kimiProbe(both, 'kimi-coding')).probe.sourceRef, 'hermes:default:KIMI_CODING_API_KEY')
})

test('#133 Kimi Code 密钥与 KIMI_BASE_URL：sk-kimi- 走 Kimi Code；显式 base URL 优先，profile .env 覆盖进程变量', async t => {
  const code = hermesFixture(t, { root: { '.env': 'KIMI_CN_API_KEY=sk-kimi-cnfake\n' } })
  const coded = await kimiProbe(code, 'kimi-coding-cn')
  assert.deepEqual(coded.calls.map(c => c.at), ['api.kimi.com/coding/v1/usages'])
  assert.equal(coded.probe.kimiRegion, 'code')
  assert.equal(coded.probe.windows.length, 1)

  const cnBase = hermesFixture(t, { root: { '.env': 'KIMI_API_KEY=sk-intl-fake\nKIMI_BASE_URL=https://api.moonshot.cn/v1\n' } })
  assert.equal((await kimiProbe(cnBase, 'kimi')).calls[0].at, 'api.moonshot.cn/v1/users/me/balance')

  const envBase = hermesFixture(t, { root: { '.env': 'KIMI_API_KEY=sk-intl-fake\n' } })
  assert.equal((await kimiProbe(envBase, 'kimi', { env: { KIMI_BASE_URL: 'https://api.moonshot.cn/v1' } })).probe.kimiRegion, 'cn')
  const override = hermesFixture(t, { root: { '.env': 'KIMI_API_KEY=sk-intl-fake\nKIMI_BASE_URL=https://api.moonshot.ai/v1\n' } })
  assert.equal((await kimiProbe(override, 'kimi', { env: { KIMI_BASE_URL: 'https://api.moonshot.cn/v1' } })).probe.kimiRegion, 'global')
})

test('#133 Kimi 来源无法确定地区：ready、不请求、不输出密钥或私有 URL', async t => {
  const proxy = hermesFixture(t, { root: { '.env': 'KIMI_API_KEY=sk-intl-fake\nKIMI_BASE_URL=https://kimi-proxy.example/v1\n' } })
  const legacy = hermesFixture(t, { root: { '.env': 'MOONSHOT_API_KEY=moon-legacy-fake\n' } })
  const empty = hermesFixture(t)
  const cases = [
    [proxy, 'kimi', {}, 'hermes:default:KIMI_API_KEY'],
    [legacy, 'kimi', {}, 'hermes:default:MOONSHOT_API_KEY'],
    [empty, 'kimi', { env: { MOONSHOT_API_KEY: 'moon-env-fake' } }, 'env:MOONSHOT_API_KEY'],
    [empty, 'kimi', { row: { apiKey: 'plain-key-fake' } }, 'configured'],
  ]
  for (const [f, provider, opts, ref] of cases) {
    const { probe, calls } = await kimiProbe(f, provider, opts)
    assert.deepEqual(calls, [], ref)
    assert.equal(probe.status, 'ready')
    assert.equal(probe.configured, true)
    assert.equal(probe.balance, '')
    assert.deepEqual(probe.windows, [])
    assert.equal(probe.kimiRegion, 'unknown')
    assert.equal(probe.sourceRef, ref)
    assert.equal(probe.note, zh['kernel.kimiRegionUnknown'])
    const text = JSON.stringify(probe)
    for (const secret of ['sk-intl-fake', 'moon-legacy-fake', 'moon-env-fake', 'plain-key-fake', 'kimi-proxy.example']) {
      assert.ok(!text.includes(secret), `${ref} leaks ${secret}`)
    }
  }
  // The same explicit key is routed once the row names its provider, or an endpoint is configured.
  assert.equal((await kimiProbe(empty, 'kimi-coding-cn', { row: { apiKey: 'plain-key-fake' } })).calls[0].at, 'api.moonshot.cn/v1/users/me/balance')
  const explicit = await kimiProbe(empty, 'kimi', { row: { apiKey: 'plain-key-fake', baseUrl: 'https://api.moonshot.ai/v1/users/me/balance' } })
  assert.equal(explicit.calls[0].at, 'api.moonshot.ai/v1/users/me/balance')
  assert.equal(explicit.probe.balance, '$3.25')
  // A legacy Kimi Code key keeps working: its prefix names the endpoint.
  const legacyCode = hermesFixture(t, { root: { '.env': 'KIMI_CODE_API_KEY=sk-kimi-legacyfake\n' } })
  assert.equal((await kimiProbe(legacyCode, 'kimi')).calls[0].at, 'api.kimi.com/coding/v1/usages')
})

test('#133 Kimi 来源优先级：进程变量 → 原生 CLI（独立标签，只供通用行）→ 所选 Hermes profile', async t => {
  const f = hermesFixture(t, {
    root: { '.env': 'KIMI_CN_API_KEY=sk-cn-fake\n' },
    home: {
      '.kimi/credentials/kimi-code.json': JSON.stringify({ access_token: 'kimi-oauth-fake' }),
    },
  })
  const env = await kimiProbe(f, 'kimi', { env: { KIMI_CN_API_KEY: 'sk-envcn-fake' } })
  assert.deepEqual(env.calls, [{ at: 'api.moonshot.cn/v1/users/me/balance', key: 'sk-envcn-fake' }])
  assert.equal(env.probe.sourceRef, 'env:KIMI_CN_API_KEY')
  assert.equal(env.probe.source, 'env_var')

  const native = await kimiProbe(f, 'kimi')
  assert.deepEqual(native.calls, [{ at: 'api.kimi.com/coding/v1/usages', key: 'kimi-oauth-fake' }])
  assert.equal(native.probe.sourceRef, 'native:kimi-cli')
  assert.equal(native.probe.sourceLabel, zh['kernel.kimiCli'])

  // A regional row never takes the native CLI account: it reads the Hermes provider it names.
  const regional = await kimiProbe(f, 'kimi-coding-cn')
  assert.deepEqual(regional.calls, [{ at: 'api.moonshot.cn/v1/users/me/balance', key: 'sk-cn-fake' }])
  assert.equal(regional.probe.sourceRef, 'hermes:default:KIMI_CN_API_KEY')
  assert.equal(regional.probe.source, 'local')

  const toml = hermesFixture(t, {
    home: { '.kimi/config.toml': '[providers.first]\ntype = "kimi"\n\n[providers.moon]\nbase_url = "https://api.moonshot.cn/v1"\napi_key = "toml-cn-fake"\n' },
  })
  const fromToml = await kimiProbe(toml, 'kimi')
  assert.deepEqual(fromToml.calls, [{ at: 'api.moonshot.cn/v1/users/me/balance', key: 'toml-cn-fake' }])
  assert.equal(fromToml.probe.sourceRef, 'native:kimi-config')
})

test('#133 额度源匹配：Kimi 地区别名行按完整连字符词匹配，不跨地区认领 Agent', () => {
  const agent = provider => ({ harness: 'hermes-acp', modelConfigs: [{ id: 'c', harness: 'hermes-acp', provider, model: 'kimi-k3' }] })
  const rows = [{ id: 'any', provider: 'kimi' }, { id: 'intl', provider: 'kimi-coding' }, { id: 'cn', provider: 'kimi-coding-cn' }, { id: 'cn-alias', provider: 'moonshot-cn' }]
  const ids = provider => matchQuotaProvidersForAgent(agent(provider), rows).map(r => r.id)
  assert.deepEqual(ids('kimi-coding-cn'), ['any', 'cn', 'cn-alias'])
  assert.deepEqual(ids('kimi-coding'), ['any', 'intl'])
  assert.deepEqual(ids('kimi'), ['any', 'intl'])
  assert.deepEqual(ids('moonshot'), ['any', 'intl'])
})

async function initGitRepo(dir) {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  writeFileSync(join(dir, 'index.mjs'), 'export const v = 1\n')
  await execFileAsync('git', ['add', '-A'], { cwd: dir })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir })
}

// Sessions that never produce output, so the watchdog's zero-output path reads the Hermes error log.
function silentRuntime(clock) {
  let seq = 0
  const sessions = new Map()
  const stops = []
  return {
    stops,
    createSession({ title, agent, cwd }) { const id = `sess-${++seq}`; sessions.set(id, { id, title, agent, cwd, running: false }); return { id } },
    getSession(id) {
      const s = sessions.get(id)
      return s ? { id: s.id, title: s.title, agent: s.agent, is_running: s.running, has_output: false, last_activity_at: clock(), open_tools: 0 } : null
    },
    isRunning(id) { return Boolean(sessions.get(id)?.running) },
    hasLiveSession(id) { return sessions.has(id) },
    setSessionModelConfig() {},
    run(id) { const s = sessions.get(id); s.running = true; return { run_id: `run-${seq}` } },
    async stop(id) { stops.push(id); const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    messages() { return { messages: [] } },
    remove(id) { sessions.delete(id) },
    listSessions() { return [] },
  }
}

async function zeroOutputCooldown(t, { active, logs }) {
  const f = hermesFixture(t, { active, profiles: { team: {} } })
  for (const [name, line] of Object.entries(logs)) writeFiles(join(f.profileDir(name), 'logs'), { 'errors.log': line })
  const repoDir = join(f.home, 'repo')
  mkdirSync(repoDir)
  await initGitRepo(repoDir)
  let now = Date.now()
  const engine = createCoreEngine({
    dataDir: join(f.home, 'data'), workspaceDir: repoDir, runtime: silentRuntime(() => now), adapters: new Map(),
    defaultHarness: 'hermes-acp', firstResponseTimeoutMs: 500, clock: () => now, log: quiet,
    discoveryEnv: { HERMES_HOME: f.hermes }, discoveryHome: f.home,
  })
  f.defer(() => engine.dispose())
  const builder = engine.db.saveAgent({
    id: 'ag-k133', name: 'k133', role: 'builder', harness: 'hermes-acp', autoFallback: true,
    modelConfigs: [{ id: 'cfg-a', harness: 'hermes-acp', model: 'm-a' }, { id: 'cfg-b', harness: 'hermes-acp', model: 'm-b' }],
  })
  const { project } = await engine.dispatchRpc('add-project', { name: 'k133', repoPath: repoDir, ownerAgentId: builder.id })
  const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'k133 零首字', kind: 'code', agentId: builder.id })
  await engine.orchestrator.startBuild({ todoId: todo.id })
  now += 600
  const wd = await engine.tickWatchdog(now)
  assert.ok(wd.healed.includes(todo.id))
  return engine.db.listCooldownsForAgent(builder.id).find(c => c.configId === 'cfg-a')
}

test('#133 orchestrator 错误提示读所选 profile 的 errors.log，不读根目录的', async t => {
  const cd = await zeroOutputCooldown(t, {
    active: 'team',
    logs: {
      team: '2026-12-16 ERROR HTTP 429: monthly quota exhausted (team-log)\n',
      default: '2026-12-16 ERROR HTTP 429: monthly quota exhausted (root-log)\n',
    },
  })
  assert.equal(cd.category, 'quota_spent')
  assert.match(cd.reason, /team-log/)
  assert.doesNotMatch(cd.reason, /root-log/)
})

test('#133 orchestrator 选择器失效时不拿根目录 errors.log 充当线索', async t => {
  const cd = await zeroOutputCooldown(t, {
    active: 'ghost',
    logs: { default: '2026-12-16 ERROR HTTP 429: monthly quota exhausted (root-log)\n' },
  })
  assert.notEqual(cd.category, 'quota_spent')
  assert.doesNotMatch(cd.reason, /root-log|上游日志线索/)
})

test('#133 orchestrator 额度刷新使用模型目录的同一 profile，切换 active_profile 后立即跟随', async t => {
  const f = hermesFixture(t, { active: 'team', profiles: { team: { 'auth.json': '{}' }, alt: { 'auth.json': '{}' } } })
  const engine = createCoreEngine({
    dataDir: join(f.home, 'data'), workspaceDir: f.home, adapters: new Map(), log: quiet,
    runtime: silentRuntime(() => Date.now()), discoveryEnv: { HERMES_HOME: f.hermes }, discoveryHome: f.home,
  })
  f.defer(() => engine.dispose())
  assert.deepEqual(engine.orchestrator.hermesProfile(), { home: f.profileDir('team'), name: 'team' })
  await engine.dispatchRpc('save-quota-provider', { id: 'qp-hermes', provider: 'hermes', label: 'Hermes', authMode: 'native', enabled: true })
  const first = await engine.dispatchRpc('refresh-quota-provider', { id: 'qp-hermes' })
  assert.equal(first.probe.sourceRef, 'hermes:team')
  assert.ok(first.probe.credentialFile.startsWith(f.profileDir('team') + sep))
  assert.equal(first.probe.status, 'ready')
  assert.equal(first.probe.balance, '')

  writeFileSync(join(f.hermes, 'active_profile'), 'alt\n')
  assert.equal(engine.orchestrator.hermesProfile().name, 'alt')
  // Probe writes are conditional on a strictly newer check time.
  await new Promise(resolve => setTimeout(resolve, 5))
  const second = await engine.dispatchRpc('refresh-quota-provider', { id: 'qp-hermes' })
  assert.equal(second.probe.sourceRef, 'hermes:alt')
  assert.ok(second.probe.credentialFile.startsWith(f.profileDir('alt') + sep))
})

test('#133 orchestrator 把模型目录的 profile（含启动参数 -p）交给额度探测，而不是让探测自行按 active_profile 解析', async t => {
  const f = hermesFixture(t, { active: 'team', profiles: { team: { 'auth.json': '{}' }, alt: { 'auth.json': '{}' } } })
  const engine = createCoreEngine({
    dataDir: join(f.home, 'data'), workspaceDir: f.home, adapters: new Map(), log: quiet,
    registry: registryWith(hermesManifest(['acp', '-p', 'alt'])),
    runtime: silentRuntime(() => Date.now()), discoveryEnv: { HERMES_HOME: f.hermes }, discoveryHome: f.home,
  })
  f.defer(() => engine.dispose())
  assert.equal(engine.orchestrator.hermesProfile().name, 'alt')
  await engine.dispatchRpc('save-quota-provider', { id: 'qp-hermes', provider: 'hermes', label: 'Hermes', authMode: 'native', enabled: true })
  const { probe } = await engine.dispatchRpc('refresh-quota-provider', { id: 'qp-hermes' })
  assert.equal(probe.sourceRef, 'hermes:alt')
  const all = await engine.dispatchRpc('refresh-all-quotas', {})
  assert.equal(all.probes.find(p => p.id === 'qp-hermes')?.sourceRef, 'hermes:alt')
})
