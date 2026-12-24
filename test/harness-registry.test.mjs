// @tier integration @area engine
// K6-2: harness.json schema check (src/harness/manifest.mjs), registry (src/harness/registry.mjs), the Hermes
// manifest as a file (harnesses/hermes-acp/harness.json), agents.list driven by the registry, and G11.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TIMEOUT_KEYS, validateHarnessManifest, pinnedVersion } from '../src/harness/manifest.mjs'
import { createHarnessRegistry, createAgentProvider, HARNESSES_DIR } from '../src/harness/registry.mjs'
import { resolveAcpManifest } from '../src/harness/acp/adapter.mjs'
import { HERMES_ACP_MANIFEST, hermesManifest } from '../src/adapters/hermes-acp.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const silentLog = () => {
  const lines = []
  const rec = level => (message, data) => lines.push({ level, message, data })
  return { lines, info: rec('info'), warn: rec('warn'), error: rec('error') }
}
const tempDir = () => makeTempRoot('ic-k62-')

// The K6-1 code constant, copied verbatim from src/adapters/hermes-acp.mjs@1ddb73c before it moved to a file.
const K61_HERMES_CONSTANT = {
  id: 'hermes-acp',
  name: 'Hermes Agent',
  launch: { command: 'hermes', args: ['acp', '--accept-hooks'] },
  _meta: {
    'infinite-code': {
      engine: 'hermes',
      vendor: 'hermes',
      protocol: 'acp',
      acpProtocolVersion: 1,
      modes: ['global'],
      mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: true },
      permission: 'allow',
      mode: null,
      timeouts: { initializeMs: 60000, sessionNewMs: 120000, mcpListedMs: 10000 },
      capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: false },
    },
  },
}

// docs/archive/04-oss-alignment.md §4.2 Codex example (distribution form).
const codex = () => ({
  id: 'codex-acp',
  name: 'Codex',
  version: '2.13.0',
  description: "ACP adapter for OpenAI's coding assistant",
  repository: 'https://github.com/agentclientprotocol/codex-acp',
  license: 'Apache-2.0',
  license_url: 'https://github.com/agentclientprotocol/codex-acp/blob/main/LICENSE',
  distribution: { npx: { package: '@agentclientprotocol/codex-acp@2.13.0' } },
  _meta: {
    'infinite-code': {
      engine: 'codex',
      vendor: 'openai',
      protocol: 'acp',
      acpProtocolVersion: 1,
      modes: ['global'],
      mcp: { transport: 'http', ignoreAdvertisedCapability: false },
      envAllowlist: ['HOME', 'PATH', 'CODEX_HOME'],
      permission: 'allow',
      capabilities: { loadSession: false, resumeSession: false, usage: true, http_mcp: true },
    },
  },
})
const meta = m => m._meta['infinite-code']

function assertInvalid(mutate, field, idInMessage = 'codex-acp') {
  const m = codex()
  mutate(m)
  assert.throws(() => validateHarnessManifest(m), err => {
    assert.equal(err.code, 'HARNESS_MANIFEST_INVALID')
    assert.equal(err.field, field)
    assert.ok(err.message.includes(`harness manifest ${idInMessage}:`), `id in message: ${err.message}`)
    assert.ok(err.message.includes(field), `field in message: ${err.message}`)
    return true
  })
}

test('manifest: the §4.2 Codex example and the shipped Hermes file are valid; result is a deep-frozen copy', () => {
  const src = codex()
  const out = validateHarnessManifest(src)
  assert.deepEqual(out, src)
  assert.notEqual(out, src)
  assert.ok(Object.isFrozen(out._meta['infinite-code'].capabilities))
  assert.equal(validateHarnessManifest(structuredClone(HERMES_ACP_MANIFEST)).id, 'hermes-acp')
  assert.equal(pinnedVersion('npx', 'codex-acp@1.2.3'), '1.2.3')
  assert.equal(pinnedVersion('uvx', 'fast-agent-acp==0.3.5'), '0.3.5')
  assert.equal(pinnedVersion('npx', '@scope/x'), null)
})

test('manifest negatives (acceptance 2): each rule rejects with HARNESS_MANIFEST_INVALID, id and field', () => {
  for (const bad of ['Codex', '1codex', 'codex_acp', '-x', '']) {
    assertInvalid(m => { m.id = bad }, 'id', bad || '?')
  }
  for (const k of ['name', 'version', 'description']) assertInvalid(m => { delete m[k] }, k)
  // #58: a semver pre-release is a valid version (DeepSeek Harness only ships rc tags); build metadata is not.
  for (const v of ['v2.13.0', '2.13', '2.13.0+1', '2.13.0-', '2.13.0-rc..1']) assertInvalid(m => { m.version = v }, 'version')
  assertInvalid(m => { delete m.license_url }, 'license_url')
  assertInvalid(m => { m.license_url = 'LICENSE' }, 'license_url')
  assertInvalid(m => { delete m.distribution }, 'distribution|launch')
  assertInvalid(m => { m.distribution.npx.package = '@agentclientprotocol/codex-acp' }, 'distribution.npx.package')
  assertInvalid(m => { m.distribution.npx.package = '@agentclientprotocol/codex-acp@latest' }, 'distribution.npx.package')
  assertInvalid(m => { m.distribution.npx.package = '@agentclientprotocol/codex-acp@2.12.0' }, 'distribution.npx.package')
  assertInvalid(m => { m.distribution = { docker: { image: 'x' } } }, 'distribution.docker')
  // #58: engine is a free id (no enum), still shape-checked.
  for (const e of ['Goose', '1goose', 'goo_se', '', 42, null]) assertInvalid(m => { meta(m).engine = e }, '_meta.infinite-code.engine')
  assertInvalid(m => { meta(m).modes = ['global', 'scoped'] }, '_meta.infinite-code.modes')
  assertInvalid(m => { meta(m).modes = ['scoped'] }, '_meta.infinite-code.modes')
  assertInvalid(m => { meta(m).modes = [] }, '_meta.infinite-code.modes')
  assertInvalid(m => { meta(m).mcp.transport = 'sse' }, '_meta.infinite-code.mcp.transport')
  assertInvalid(m => { meta(m).permission = 'ask' }, '_meta.infinite-code.permission')
  for (const k of ['loadSession', 'resumeSession', 'usage', 'http_mcp']) {
    assertInvalid(m => { meta(m).capabilities[k] = 'true' }, `_meta.infinite-code.capabilities.${k}`)
    assertInvalid(m => { delete meta(m).capabilities[k] }, `_meta.infinite-code.capabilities.${k}`)
  }
})

test('manifest: the other §4.2 rules (private fields in _meta, protocol, launch, timeouts, redact)', () => {
  assertInvalid(m => { m.engine = 'codex' }, 'engine') // private field at the top level
  assertInvalid(m => { delete m._meta }, '_meta')
  assertInvalid(m => { delete m._meta['infinite-code'] }, '_meta.infinite-code')
  assertInvalid(m => { meta(m).modelProxy = true }, '_meta.infinite-code.modelProxy')
  assertInvalid(m => { meta(m).protocol = 'jsonl' }, '_meta.infinite-code.protocol')
  assertInvalid(m => { meta(m).acpProtocolVersion = 2 }, '_meta.infinite-code.acpProtocolVersion')
  assertInvalid(m => { delete meta(m).vendor }, '_meta.infinite-code.vendor')
  assertInvalid(m => { meta(m).mcp.ignoreAdvertisedCapability = 1 }, '_meta.infinite-code.mcp.ignoreAdvertisedCapability')
  assertInvalid(m => { meta(m).envAllowlist = 'HOME' }, '_meta.infinite-code.envAllowlist')
  assertInvalid(m => { meta(m).timeouts = { initializeMs: 0 } }, '_meta.infinite-code.timeouts.initializeMs')
  assertInvalid(m => { meta(m).timeouts = { loadMs: 0 } }, '_meta.infinite-code.timeouts.loadMs')
  assertInvalid(m => { meta(m).timeouts = { loadMs: -5 } }, '_meta.infinite-code.timeouts.loadMs')
  assertInvalid(m => { meta(m).timeouts = { loadMs: 1.5 } }, '_meta.infinite-code.timeouts.loadMs')
  assertInvalid(m => { meta(m).timeouts = { loadMs: '300000' } }, '_meta.infinite-code.timeouts.loadMs')
  assertInvalid(m => { meta(m).timeouts = { compactMs: 0 } }, '_meta.infinite-code.timeouts.compactMs')
  assertInvalid(m => { meta(m).timeouts = { compactMs: -1 } }, '_meta.infinite-code.timeouts.compactMs')
  assertInvalid(m => { meta(m).timeouts = { compactMs: 2.5 } }, '_meta.infinite-code.timeouts.compactMs')
  assertInvalid(m => { meta(m).timeouts = { cancelMs: 0 } }, '_meta.infinite-code.timeouts.cancelMs')
  assertInvalid(m => { meta(m).timeouts = { exitGraceMs: 0 } }, '_meta.infinite-code.timeouts.exitGraceMs')
  assertInvalid(m => { meta(m).timeouts = { exitGraceMs: -10 } }, '_meta.infinite-code.timeouts.exitGraceMs')
  assertInvalid(m => { meta(m).timeouts = { exitGraceMs: null } }, '_meta.infinite-code.timeouts.exitGraceMs')
  assertInvalid(m => { meta(m).timeouts = { reattachRetries: 0 } }, '_meta.infinite-code.timeouts.reattachRetries')
  assertInvalid(m => { meta(m).timeouts = { reattachRetries: 1.5 } }, '_meta.infinite-code.timeouts.reattachRetries')
  assertInvalid(m => { meta(m).timeouts = { reattachRetryMs: -1 } }, '_meta.infinite-code.timeouts.reattachRetryMs')
  assertInvalid(m => { meta(m).timeouts = { promptMs: 1 } }, '_meta.infinite-code.timeouts.promptMs')
  assert.deepEqual([...TIMEOUT_KEYS], ['initializeMs', 'sessionNewMs', 'loadMs', 'compactMs', 'cancelMs', 'exitGraceMs', 'mcpListedMs', 'reattachRetries', 'reattachRetryMs'])
  const withAllTimeouts = codex()
  meta(withAllTimeouts).timeouts = { initializeMs: 30000, sessionNewMs: 60000, loadMs: 240000, compactMs: 180000, cancelMs: 12500, exitGraceMs: 12000, mcpListedMs: 5000, reattachRetries: 3, reattachRetryMs: 250 }
  assert.deepEqual(validateHarnessManifest(withAllTimeouts)._meta['infinite-code'].timeouts, meta(withAllTimeouts).timeouts)
  assertInvalid(m => { meta(m).redact = ['('] }, '_meta.infinite-code.redact[0]')
  assertInvalid(m => { delete m.distribution; m.launch = { args: ['acp'] } }, 'launch.command')
  assertInvalid(m => { m.launch = { command: 'codex-acp', args: 'acp' } }, 'launch.args')
  // launch alone is enough (Hermes form); both may be present
  const launchOnly = codex(); delete launchOnly.distribution; launchOnly.launch = { command: 'codex-acp' }
  assert.equal(validateHarnessManifest(launchOnly).launch.command, 'codex-acp')
  assert.throws(() => validateHarnessManifest(null), { code: 'HARNESS_MANIFEST_INVALID' })
})

test('hermes-acp (acceptance 4): harness.json keeps all K6-1 fields unchanged, adds #32 stage timeouts and registry metadata; override kept', () => {
  const { version, description, repository, license, license_url, ...rest } = HERMES_ACP_MANIFEST
  const { loadMs, compactMs, cancelMs, exitGraceMs, ...k61Timeouts } = rest._meta['infinite-code'].timeouts
  // #58 adds declarative metadata only (capability matrix + setup hints); everything K6-1 had stays as it was.
  const { setup, capabilities: allCaps, ...k61Meta } = rest._meta['infinite-code']
  const { interject, checkpoint, compaction, ...k61Caps } = allCaps
  assert.deepEqual({ interject, checkpoint, compaction }, { interject: false, checkpoint: false, compaction: true })
  assert.equal(typeof setup?.docs, 'string')
  const restWithoutNewTimeouts = {
    ...rest,
    _meta: { 'infinite-code': { ...k61Meta, capabilities: k61Caps, timeouts: k61Timeouts } },
  }
  assert.deepEqual(restWithoutNewTimeouts, K61_HERMES_CONSTANT, 'every K6-1 field and value unchanged (mode null, verifyListed true, no envAllowlist, initializeMs/sessionNewMs/mcpListedMs)')
  assert.deepEqual({ loadMs, compactMs, exitGraceMs }, { loadMs: 300000, compactMs: 300000, exitGraceMs: 15000 })
  assert.equal(cancelMs, 20000)
  assert.equal(version, '1.0.0')
  assert.ok(description && repository && license === 'MIT' && license_url)
  // The Hermes overrides leave the other K6-1 settings unchanged.
  const resolved = resolveAcpManifest(HERMES_ACP_MANIFEST)
  const k61Resolved = resolveAcpManifest(K61_HERMES_CONSTANT)
  assert.deepEqual({ ...resolved, matrix: k61Resolved.matrix, timeouts: { ...resolved.timeouts, cancelMs: k61Resolved.timeouts.cancelMs, exitGraceMs: k61Resolved.timeouts.exitGraceMs } }, k61Resolved)
  assert.deepEqual(k61Resolved.matrix, { interject: null, checkpoint: null, compaction: null }, 'a pre-#58 manifest resolves with an undeclared (null) matrix')
  assert.equal(resolved.timeouts.cancelMs, cancelMs)
  assert.equal(k61Resolved.timeouts.cancelMs, 3000)
  assert.equal(resolved.timeouts.exitGraceMs, 15000)
  // single source: the registry lists the same file
  assert.deepEqual(createHarnessRegistry({ log: silentLog() }).get('hermes-acp'), HERMES_ACP_MANIFEST)
  const o = hermesManifest({ command: '/opt/hermes', args: ['acp'] })
  assert.deepEqual(o.launch, { command: '/opt/hermes', args: ['acp'] })
  assert.deepEqual(hermesManifest().launch, { command: 'hermes', args: ['acp', '--accept-hooks'] })
  assert.deepEqual(HERMES_ACP_MANIFEST.launch.args, ['acp', '--accept-hooks'], 'override does not leak into the base')
})

function writeHarness(root, dir, manifest) {
  mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, dir, 'harness.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
}

test('registry (acceptance 3): list/get/byEngine; missing or empty dir → empty + warn; invalid → skipped with reason', () => {
  const root = tempDir()
  try {
    const missing = silentLog()
    assert.deepEqual(createHarnessRegistry({ dir: join(root, 'nope'), log: missing }).list(), [])
    assert.ok(missing.lines.some(l => l.level === 'warn'))
    const empty = silentLog()
    assert.deepEqual(createHarnessRegistry({ dir: root, log: empty }).list(), [])
    assert.ok(empty.lines.some(l => l.level === 'warn' && /no valid harness/.test(l.message)))

    writeHarness(root, 'codex-acp', codex())
    writeHarness(root, 'hermes-acp', structuredClone(HERMES_ACP_MANIFEST))
    const bad = codex(); bad.id = 'claude-acp'; meta(bad).engine = 'claude-code'; meta(bad).modes = ['scoped']
    writeHarness(root, 'claude-acp', bad)
    writeHarness(root, 'broken', '{not json')
    mkdirSync(join(root, 'notes')) // a directory without harness.json is ignored
    const log = silentLog()
    const reg = createHarnessRegistry({ dir: root, log })
    assert.deepEqual(reg.list().map(m => m.id), ['codex-acp', 'hermes-acp'])
    assert.equal(reg.get('hermes-acp').name, 'Hermes Agent')
    assert.equal(reg.get('nope'), null)
    assert.equal(reg.byEngine('codex').id, 'codex-acp')
    assert.equal(reg.byEngine('hermes').id, 'hermes-acp')
    assert.equal(reg.byEngine('claude-code'), null)
    const skipped = reg.skipped()
    assert.deepEqual(skipped.map(s => [s.dir, s.id, s.field]), [['broken', '', ''], ['claude-acp', 'claude-acp', '_meta.infinite-code.modes']])
    assert.match(skipped[1].error, /0\.x allows only \["global"\]/)
    assert.equal(log.lines.filter(l => l.level === 'warn' && /skipped/.test(l.message)).length, 2)
    // reload picks up a fixed file
    meta(bad).modes = ['global']
    writeHarness(root, 'claude-acp', bad)
    reg.reload()
    assert.equal(reg.byEngine('claude-code').id, 'claude-acp')
    assert.deepEqual(reg.skipped().map(s => s.dir), ['broken'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('registry (K6-2 leftover): directory name !== manifest.id is skipped with warn and recorded in skipped()', () => {
  const root = tempDir()
  try {
    writeHarness(root, 'wrong-dir', codex())
    writeHarness(root, 'hermes-acp', structuredClone(HERMES_ACP_MANIFEST))
    const log = silentLog()
    const reg = createHarnessRegistry({ dir: root, log })
    assert.deepEqual(reg.list().map(m => m.id), ['hermes-acp'])
    assert.equal(reg.get('codex-acp'), null)
    const skipped = reg.skipped()
    assert.equal(skipped.length, 1)
    assert.equal(skipped[0].dir, 'wrong-dir')
    assert.equal(skipped[0].id, 'codex-acp')
    assert.equal(skipped[0].field, 'id')
    assert.match(skipped[0].error, /directory name "wrong-dir" must match manifest id "codex-acp"/)
    assert.ok(log.lines.some(l => l.level === 'warn' && /directory name does not match id/.test(l.message)))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('registry (acceptance 3): duplicate engine throws HARNESS_REGISTRY_DUPLICATE', () => {
  const root = tempDir()
  try {
    writeHarness(root, 'codex-acp', codex())
    const other = codex(); other.id = 'codex-two'
    writeHarness(root, 'codex-two', other)
    assert.throws(() => createHarnessRegistry({ dir: root, log: silentLog() }), err => err.code === 'HARNESS_REGISTRY_DUPLICATE' && /engine codex/.test(err.message))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('registry: the shipped harnesses/ directory registers the original three plus the #58 ACP family with explicit stage timeouts and nothing skipped', () => {
  const reg = createHarnessRegistry({ log: silentLog() })
  assert.equal(reg.dir, HARNESSES_DIR)
  const shipped = ['antigravity-cli', 'auggie-acp', 'claude-acp', 'cline-acp', 'codex-acp', 'devin-acp', 'dsh-acp', 'grok-acp', 'hermes-acp', 'kimi-acp', 'opencode-acp', 'qwen-acp']
  // #65: the stream-json family is checked in test/k65-stream-json.test.mjs.
  assert.deepEqual(reg.list().filter(m => (m._meta['infinite-code'].protocol || 'acp') === 'acp').map(m => m.id), shipped)
  assert.deepEqual(reg.skipped(), [])
  for (const id of shipped) {
    const t = reg.get(id)._meta['infinite-code'].timeouts
    assert.ok(t && typeof t === 'object', `${id} must declare timeouts`)
    for (const k of ['initializeMs', 'sessionNewMs', 'loadMs', 'compactMs', 'exitGraceMs', 'mcpListedMs']) {
      assert.ok(Number.isSafeInteger(t[k]) && t[k] > 0, `${id}.timeouts.${k} must be a positive integer`)
    }
  }
})

const staticRegistry = (manifests, skipped = []) => ({ list: () => manifests, skipped: () => skipped })

test('agents provider (acceptance 5): lazy detect, failure degrades and is cached, hung probe does not hold the list', async () => {
  let t = 1000
  let calls = 0
  let answer = () => ({ installed: true, version: '1.0.0' })
  const adapter = { id: 'hermes-acp', detect: async () => { calls++; return answer() } }
  const cdx = validateHarnessManifest(codex())
  const p = createAgentProvider({ registry: staticRegistry([HERMES_ACP_MANIFEST, cdx]), adapters: [adapter], log: silentLog(), failureTtlMs: 30000, waitMs: 50, now: () => t })
  assert.equal(calls, 0, 'nothing probed before the first list')
  let list = await p.list()
  assert.deepEqual(list.map(a => [a.id, a.harness, a.modes, a.status]), [
    ['hermes', 'hermes-acp', ['global'], { installed: true, version: '1.0.0' }],
    ['codex', 'codex-acp', ['global'], { installed: false, version: '' }], // registered, no adapter in this process
  ])
  await p.list()
  assert.equal(calls, 2, 'a success is not cached (detect reuses agentInfo, cheap)')

  answer = () => ({ installed: false, version: '' })
  assert.deepEqual((await p.list())[0].status, { installed: false, version: '' })
  await p.list()
  assert.equal(calls, 3, 'a failure is cached: no respawn on every list')
  t += 30001
  answer = () => { throw new Error('spawn hermes ENOENT') }
  assert.deepEqual((await p.list())[0].status, { installed: false, version: '' }, 'a throwing detect degrades, never throws')
  assert.equal(calls, 4, 'failure TTL expired → probed again (an engine installed later is seen without restart)')

  t += 30001
  let release
  answer = () => new Promise(r => { release = r })
  const started = Date.now()
  assert.deepEqual((await p.list())[0].status, { installed: false, version: '' }, 'probe slower than waitMs → not installed for this list')
  assert.ok(Date.now() - started < 1000)
  await p.list()
  assert.equal(calls, 5, 'the in-flight probe is shared, not restarted')
  answer = () => ({ installed: true, version: '1.0.1' }) // the next probe (successes are not cached) answers at once
  release({ installed: true, version: '1.0.1' })
  await new Promise(r => setImmediate(r))
  assert.deepEqual((await p.list())[0].status, { installed: true, version: '1.0.1' })
  assert.equal(calls, 6)
})

test('agents provider: an adapter without detect() reports what it knows, spawning nothing', async () => {
  const p = createAgentProvider({ registry: staticRegistry([HERMES_ACP_MANIFEST]), adapters: [{ id: 'hermes-acp', agentInfo: { version: '9.9.9' }, models: [{ id: 'm' }] }], log: silentLog() })
  assert.deepEqual((await p.list())[0].status, { installed: true, version: '9.9.9' })
  assert.deepEqual(p.models(), [{ id: 'm' }])
})

test('G11: createAgentProvider defaults modes to manifest ["global"] and surfaces skipped manifests', async () => {
  const root = tempDir()
  try {
    writeHarness(root, 'hermes-acp', structuredClone(HERMES_ACP_MANIFEST))
    mkdirSync(join(root, 'bad-acp'), { recursive: true })
    writeFileSync(join(root, 'bad-acp', 'harness.json'), '{not-json')
    const registry = createHarnessRegistry({ dir: root, log: silentLog() })
    const p = createAgentProvider({ registry, adapters: [], log: silentLog() })
    const agents = await p.list()
    assert.deepEqual(agents[0].modes, ['global'])
    assert.equal(p.skipped().length, 1)
    assert.equal(p.skipped()[0].dir, 'bad-acp')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('core engine (acceptance 5): get-model-catalog & createAgentProvider are registry-driven; --no-engine lists registered harnesses as not installed', async () => {
  const dir = tempDir()
  const root = tempDir()
  try {
    writeHarness(root, 'codex-acp', codex())
    writeHarness(root, 'hermes-acp', structuredClone(HERMES_ACP_MANIFEST))
    const harnesses = createHarnessRegistry({ dir: root, log: silentLog() })
    let detected = 0
    const adapter = { id: 'hermes-acp', detect: async () => { detected++; return { installed: true, version: '1.0.0' } }, onUpdate: () => () => {}, models: [{ id: 'm1', provider: 'hermes' }] }

    const provider = createAgentProvider({ registry: harnesses, adapters: [adapter], log: silentLog() })
    assert.equal(detected, 0, 'creating the provider does not probe')
    const agents = await provider.list()
    assert.deepEqual(agents.map(a => [a.id, a.modes, a.status.installed, a.status.version]), [
      ['codex', ['global'], false, ''],
      ['hermes', ['global'], true, '1.0.0'],
    ])

    const offProvider = createAgentProvider({ registry: harnesses, adapters: [], log: silentLog() })
    assert.deepEqual((await offProvider.list()).map(a => [a.id, a.status.installed]), [['codex', false], ['hermes', false]])

    const core = createCoreEngine({
      dataDir: join(dir, 'core'),
      workspaceDir: dir,
      registry: harnesses,
      adapters: new Map([['hermes', adapter]]),
      log: silentLog(),
    })
    try {
      const catalog = await core.dispatchRpc('get-model-catalog', {})
      assert.deepEqual(catalog.harnesses.map(h => h.id), ['codex-acp', 'hermes-acp'])
      assert.deepEqual(catalog.models, [{ id: 'm1', name: 'm1', harness: 'hermes-acp', engine: 'hermes', provider: 'hermes' }])
    } finally {
      core.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})
