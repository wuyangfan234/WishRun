// @tier integration @area engine
// #58: engine decoupled from a fixed enum, capability matrix (interject / checkpoint / compaction), measured harness
// status (available | not-installed | needs-auth | error | unknown), probe-harness RPC, and backward compatibility
// of pre-#58 manifests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stubCli } from './helpers/spawn-env.mjs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { delimiter, join } from 'node:path'
import {
  BUILTIN_HARNESS_ENGINES, MATRIX_CAPABILITY_KEYS, MATRIX_CAPABILITY_VALUES, pinnedVersion, validateHarnessManifest,
} from '../src/harness/manifest.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createAcpAdapter, resolveAcpManifest } from '../src/harness/acp/adapter.mjs'
import { classifyHarnessAvailability, harnessStatus, HARNESS_STATES, launchOf, resolveOnPath, setupOf } from '../src/harness/status.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { BLOCKED_STATES, capabilityLabel, groupHarnesses, harnessState, isHarnessSelectable, nextStepCommand } from '../frontend/src/lib/harness-matrix.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const silentLog = () => ({ info() {}, warn() {}, error() {}, debug() {} })
const tempDir = p => makeTempRoot(p)
const REPO = fileURLToPath(new URL('..', import.meta.url))

// A pre-#58 manifest: no matrix keys, no setup, a built-in engine.
const legacy = () => ({
  id: 'codex-acp',
  name: 'Codex',
  version: '2.13.0',
  description: 'ACP adapter',
  license_url: 'https://example.com/LICENSE',
  distribution: { npx: { package: '@agentclientprotocol/codex-acp@2.13.0' } },
  _meta: {
    'infinite-code': {
      engine: 'codex',
      vendor: 'openai',
      protocol: 'acp',
      acpProtocolVersion: 1,
      modes: ['global'],
      mcp: { transport: 'http' },
      permission: 'allow',
      capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: true },
    },
  },
})
const freeEngine = (engine, id = `${engine}-acp`, extra = {}) => {
  const m = legacy()
  m.id = id
  m.name = engine
  m.version = '0.2.2-rc.5'
  m.distribution = { npx: { package: `@vendor/${engine}@0.2.2-rc.5`, args: ['--acp'] } }
  m._meta['infinite-code'].engine = engine
  Object.assign(m._meta['infinite-code'].capabilities, extra)
  return m
}
const meta = m => m._meta['infinite-code']
const assertInvalid = (m, field) => assert.throws(() => validateHarnessManifest(m), err => err.code === 'HARNESS_MANIFEST_INVALID' && err.field === field, `expected HARNESS_MANIFEST_INVALID at ${field}`)
function writeHarness(root, m) {
  mkdirSync(join(root, m.id), { recursive: true })
  writeFileSync(join(root, m.id, 'harness.json'), JSON.stringify(m))
}

test('k58 matrix: interject/checkpoint/compaction accept exactly true | false | "version"; a pre-#58 manifest needs none of them', () => {
  assert.deepEqual([...MATRIX_CAPABILITY_KEYS], ['interject', 'checkpoint', 'compaction'])
  assert.deepEqual([...MATRIX_CAPABILITY_VALUES], [true, false, 'version'])
  const ok = validateHarnessManifest(legacy())
  assert.equal(meta(ok).capabilities.compaction, undefined, 'legacy manifest stays valid without the new keys')
  assert.deepEqual(resolveAcpManifest(ok).matrix, { interject: null, checkpoint: null, compaction: null })
  for (const k of MATRIX_CAPABILITY_KEYS) {
    for (const v of MATRIX_CAPABILITY_VALUES) {
      const m = legacy(); meta(m).capabilities[k] = v
      assert.equal(meta(validateHarnessManifest(m)).capabilities[k], v)
      assert.equal(resolveAcpManifest(m).matrix[k], v)
    }
    for (const bad of ['true', 'yes', 1, 0, null, 'Version', {}, []]) {
      const m = legacy(); meta(m).capabilities[k] = bad
      assertInvalid(m, `_meta.infinite-code.capabilities.${k}`)
      assert.throws(() => resolveAcpManifest(m), err => err.code === 'HARNESS_MANIFEST_INVALID')
    }
  }
  const unknown = legacy(); meta(unknown).capabilities.rewind = true
  assertInvalid(unknown, '_meta.infinite-code.capabilities.rewind')
  // The four K6-0 booleans are still required.
  const missing = legacy(); delete meta(missing).capabilities.usage
  assertInvalid(missing, '_meta.infinite-code.capabilities.usage')
})

test('k58 setup: optional install/login/docs strings; docs must be a URL; unknown keys refused', () => {
  const m = legacy(); meta(m).setup = { install: 'npm i -g x@1.0.0', login: 'x login', docs: 'https://x.dev' }
  assert.deepEqual(meta(validateHarnessManifest(m)).setup, meta(m).setup)
  const badDocs = legacy(); meta(badDocs).setup = { docs: 'x.dev' }
  assertInvalid(badDocs, '_meta.infinite-code.setup.docs')
  const empty = legacy(); meta(empty).setup = { install: ' ' }
  assertInvalid(empty, '_meta.infinite-code.setup.install')
  const extra = legacy(); meta(extra).setup = { uninstall: 'rm' }
  assertInvalid(extra, '_meta.infinite-code.setup.uninstall')
})

test('k58 versions: semver pre-release pins (dsh 0.2.2-rc.5) are accepted and must still match `version`', () => {
  assert.equal(pinnedVersion('npx', '@deepseek-ai/dsh@0.2.2-rc.5'), '0.2.2-rc.5')
  assert.equal(pinnedVersion('npx', 'cline@3.0.76'), '3.0.76')
  assert.equal(pinnedVersion('npx', 'x@1.0.0+build'), null)
  assert.equal(pinnedVersion('uvx', 'pkg==1.2.3-beta.1'), '1.2.3-beta.1')
  const m = freeEngine('dsh')
  assert.equal(validateHarnessManifest(m).version, '0.2.2-rc.5')
  m.distribution.npx.package = '@vendor/dsh@0.2.2-rc.4'
  assertInvalid(m, 'distribution.npx.package')
})

test('k58 engine: free ids are listed, resolvable byEngine and routable; built-in names stay valid; shape still checked', () => {
  const root = tempDir('ic-k58-reg-')
  try {
    writeHarness(root, legacy())
    writeHarness(root, freeEngine('dsh'))
    writeHarness(root, freeEngine('gemini'))
    const reg = createHarnessRegistry({ dir: root, log: silentLog() })
    assert.deepEqual(reg.skipped(), [])
    assert.deepEqual(reg.list().map(m => [m.id, meta(m).engine]), [['codex-acp', 'codex'], ['dsh-acp', 'dsh'], ['gemini-acp', 'gemini']])
    assert.equal(reg.byEngine('dsh').id, 'dsh-acp')
    assert.equal(reg.byEngine('gemini').id, 'gemini-acp')
    assert.equal(reg.byEngine('codex').id, 'codex-acp', 'built-in engine names keep working')
    assert.equal(reg.byEngine('nope'), null)
    for (const e of BUILTIN_HARNESS_ENGINES) { const m = legacy(); meta(m).engine = e; assert.equal(meta(validateHarnessManifest(m)).engine, e) }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('k58 status: classification of the agents\' real failure messages (evidence/k58) into needs-auth / not-installed / error', () => {
  const cases = [
    [{ message: 'Authentication required: Call authenticate before starting a session', code: -32000 }, 'needs-auth'], // cline
    [{ message: 'Authentication required: Use /auth to sign in or configure a model first.' }, 'needs-auth'], // qwen
    [{ message: 'Gemini API key is missing or not configured.' }, 'needs-auth'], // gemini
    [{ message: 'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"' }, 'needs-auth'], // dsh
    [{ message: 'Internal error', code: -32603, data: { details: 'No API key found for unknown.\n\nUse /login or set an API key' } }, 'needs-auth'], // auggie (reason in data)
    [Object.assign(new Error('spawn devin ENOENT'), { code: 'ENOENT' }), 'not-installed'],
    [{ message: 'ACP process exited (code=127 signal=null)' }, 'not-installed'], // cline via npmmirror
    [{ message: 'auggie-acp: agent does not advertise mcpCapabilities.http', code: 'HARNESS_MCP_UNSUPPORTED' }, 'error'],
    [{ message: 'session/new timed out after 60000 ms', code: 'ACP_TIMEOUT' }, 'error'],
    [{ message: 'ACP process exited (code=1 signal=null)' }, 'error'],
  ]
  for (const [err, state] of cases) {
    const got = classifyHarnessAvailability(err)
    assert.equal(got.state, state, `${err.message} → ${state}`)
    assert.ok(got.reason.length > 0 && got.reason.length <= 300)
  }
  assert.match(classifyHarnessAvailability(cases[4][0]).reason, /No API key found/, 'JSON-RPC data is part of the reason')
  assert.deepEqual([...HARNESS_STATES], ['available', 'not-installed', 'needs-auth', 'error', 'unknown'])
})

test('#401 status: 401 is an HTTP status only when it stands alone, not in the path, command or card number of a failed start', () => {
  const worktree = '/Users/alice/.infinite-code/data/worktrees/proj-00000000-401-1508'
  const states = messages => messages.map(message => [message, classifyHarnessAvailability({ message }).state])
  const expect = (state, messages) => assert.deepEqual(states(messages), messages.map(message => [message, state]))
  expect('error', [
    `mock-stream: ${worktree}/test/fixtures/stream-json-mock.mjs --version exited (code=2 signal=null): mock: cannot start`,
    `mock-stream: "${worktree}" is not a directory`,
    'mock: /srv/401/cli.mjs exited (code=1 signal=null)',
    'mock: /srv/builds/401 exited (code=1 signal=null)',
    'mock: C:\\builds\\401\\cli.exe exited (code=1 signal=null)',
    'mock: /srv/401.mjs exited (code=1 signal=null)',
    'mock 1.0.401 exited (code=1 signal=null)',
    '/srv/cli.mjs:401\n    throw err',
    'at start (/srv/cli.mjs:12:401)',
    'mock --port 401 exited (code=1 signal=null)',
    'mock --port=401 -n 401 exited (code=1 signal=null)',
    'the worktree of card #401 is gone',
  ])
  expect('needs-auth', [
    'HTTP 401', 'HTTP/1.1 401', 'HTTP/401', 'HTTP-401', '401-denied', 'http 401: denied', 'API Error: 401', 'unexpected status 401 from the provider',
    '401 Invalid API key', '401 Unauthorized', '401: denied', '401', 'request failed (401)', 'request failed [401].', 'the provider answered 401.',
    'HTTP 401/403 from the provider', 'code -32000 401 denied', 'status=401', '{"status":401}', '{"status":"401"}', '状态码401，请重新登录',
    `mock-stream: ${worktree}/mock.mjs exited (code=1 signal=null): HTTP 401`,
    `mock-stream: ${worktree}/mock.mjs exited (code=1 signal=null): not logged in`,
  ])
  // A credential file is known by its name alone, so the words still count inside a path.
  expect('needs-auth', ['cannot read /Users/alice/.mock/oauth_creds.json', 'cannot read /Users/alice/.mock/.credentials.json'])
  // `data` is searched as JSON, where a line break or a quote after the status is a backslash.
  for (const data of [{ status: 401 }, { details: 'HTTP 401\nasked for /v1/models' }, { details: '{"status":"401"}' }]) {
    assert.equal(classifyHarnessAvailability({ message: 'Internal error', data }).state, 'needs-auth', JSON.stringify(data))
  }
  assert.equal(classifyHarnessAvailability({ message: `spawn ${worktree}/mock.mjs ENOENT` }).state, 'not-installed')
})

test('k58 status: launch command off PATH → not-installed with the manifest install command; never "available" without a session', () => {
  const bin = tempDir('ic-k58-bin-')
  try {
    const devin = { ...legacy(), id: 'devin-acp', launch: { command: 'devin-k58-fake', args: ['acp'] } }
    delete devin.distribution
    meta(devin).engine = 'devin'
    meta(devin).setup = { install: 'curl -fsSL https://cli.devin.ai/install.sh | bash', login: 'devin login' }
    const off = harnessStatus({ manifest: devin, adapter: null, PATH: bin })
    assert.equal(off.state, 'not-installed')
    assert.match(off.reason, /devin-k58-fake/)
    assert.equal(off.install, 'curl -fsSL https://cli.devin.ai/install.sh | bash')
    assert.equal(off.login, 'devin login')
    assert.equal(off.command, 'devin-k58-fake acp')

    const fakeDevin = stubCli(bin, 'devin-k58-fake')
    assert.equal(resolveOnPath('devin-k58-fake', bin), fakeDevin)
    // On PATH but nothing measured: unknown, not available.
    assert.equal(harnessStatus({ manifest: devin, adapter: null, noEngine: true, PATH: bin }).state, 'unknown')
    const fake = state => ({ health: () => ({ state, reason: `r-${state}`, stage: 'session/new', at: 5 }) })
    assert.equal(harnessStatus({ manifest: devin, adapter: fake('unknown'), PATH: bin }).state, 'unknown')
    for (const s of ['available', 'needs-auth', 'error', 'not-installed']) {
      const st = harnessStatus({ manifest: devin, adapter: fake(s), PATH: bin })
      assert.deepEqual([st.state, st.reason, st.checkedAt], [s, `r-${s}`, 5])
    }
    // npx distributions derive a pinned install command when the manifest has none.
    const npx = freeEngine('qwen')
    assert.equal(setupOf(npx).install, 'npm install -g @vendor/qwen@0.2.2-rc.5')
    assert.deepEqual(launchOf(npx), { via: 'npx', command: 'npx', args: ['-y', '@vendor/qwen@0.2.2-rc.5', '--acp'], package: '@vendor/qwen@0.2.2-rc.5' })
    assert.equal(harnessStatus({ manifest: npx, adapter: null, PATH: bin }).state, 'not-installed', 'npx itself missing from PATH')
  } finally { rmSync(bin, { recursive: true, force: true }) }
})

// Fake ACP client: scripted answers, no process.
function fakeClientFactory(script) {
  return () => ({
    running: true,
    pid: 1,
    async start() { if (script.start) throw script.start },
    async initialize() { if (script.initialize) throw script.initialize; return { agentInfo: { name: 'fake', version: '9' }, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: script.caps } } },
    async request(method, params) {
      script.calls?.push({ method, params })
      if (method === 'session/new') { if (script.sessionNew) throw script.sessionNew; return { sessionId: `acp-${Math.random()}` } }
      if (method === 'session/prompt') { script.prompts = (script.prompts || 0) + 1; if (script.prompt) throw script.prompt; return { stopReason: 'end_turn' } }
      return {}
    },
    notify(method, params) { script.calls?.push({ method, params }) },
    async dispose() {},
  })
}

test('codex-acp account rejection sent as a normal end_turn fails over without misclassifying quoted errors', async () => {
  const diagnostic = "The 'example-model' model is not supported when using Codex with a ChatGPT account."
  let reply = "⚠ Model metadata for example-model not found. Using fallback.\n\n" + diagnostic
  const adapter = createAcpAdapter({
    manifest: freeEngine('codex'), log: silentLog(),
    clientFactory: ({ onNotification }) => {
      const client = fakeClientFactory({})()
      const request = client.request
      client.request = async (method, params) => {
        if (method === 'session/prompt') {
          onNotification('session/update', {
            sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
          })
        }
        return request(method, params)
      }
      return client
    },
  })
  try {
    await adapter.createSession({ sessionId: 't', cwd: tmpdir(), mcpServers: [] })
    await assert.rejects(adapter.prompt('t', 'check'), /ModelRejected/)
    reply = 'The issue is documented here:\n' + diagnostic
    assert.equal((await adapter.prompt('t', 'check')).stopReason, 'end_turn')
  } finally { await adapter.dispose() }
})

test('k58 adapter health: initialize → unknown; session/new auth error → needs-auth; spawn ENOENT → not-installed; session/new ok → available; prompt auth error → needs-auth', async () => {
  const m = freeEngine('dsh')
  const mk = script => createAcpAdapter({ manifest: m, log: silentLog(), clientFactory: fakeClientFactory(script) })

  const a = mk({})
  assert.equal(a.health().state, 'unknown')
  assert.equal((await a.detect()).installed, true)
  assert.equal(a.health().state, 'unknown', 'a handshake alone is not "available"')
  await a.createSession({ sessionId: 's1', cwd: REPO, mcpServers: [] })
  assert.equal(a.health().state, 'available')
  const authErr = Object.assign(new Error('Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"'), { code: -32603 })
  const b = mk({ prompt: authErr })
  await b.createSession({ sessionId: 's1', cwd: REPO, mcpServers: [] })
  await assert.rejects(() => b.prompt('s1', 'hi'))
  assert.equal(b.health().state, 'needs-auth')
  assert.equal(b.health().stage, 'session/prompt')
  const turnErr = mk({ prompt: new Error('model overloaded 529') })
  await turnErr.createSession({ sessionId: 's1', cwd: REPO, mcpServers: [] })
  await assert.rejects(() => turnErr.prompt('s1', 'hi'))
  assert.equal(turnErr.health().state, 'available', 'an ordinary turn failure does not flip availability')

  const c = mk({ sessionNew: Object.assign(new Error('Authentication required: Call authenticate before starting a session'), { code: -32000 }) })
  await assert.rejects(() => c.createSession({ sessionId: 's1', cwd: REPO, mcpServers: [] }))
  assert.deepEqual([c.health().state, c.health().stage], ['needs-auth', 'session/new'])

  const d = mk({ start: Object.assign(new Error('spawn npx ENOENT'), { code: 'ENOENT' }) })
  assert.equal((await d.detect()).installed, false)
  assert.equal(d.health().state, 'not-installed')

  // A session refused before session/new (kernel HTTP MCP vs an agent without mcpCapabilities.http) is an error.
  const noHttp = createAcpAdapter({ manifest: m, log: silentLog(), clientFactory: () => ({ ...fakeClientFactory({})(), async initialize() { return { agentInfo: { name: 'x' }, agentCapabilities: {} } } }) })
  await assert.rejects(() => noHttp.createSession({ sessionId: 's1', cwd: REPO, mcpServers: [{ type: 'http', name: 'k', url: 'http://127.0.0.1:1/mcp/x' }] }), err => err.code === 'HARNESS_MCP_UNSUPPORTED')
  assert.equal(noHttp.health().state, 'error')
  for (const x of [a, b, c, d, turnErr, noHttp]) await x.dispose()
})

test('k58 compact: compaction=false and nothing advertised → unsupported, no slash command sent (dsh answered "/compact" as chat)', async () => {
  const script = {}
  const off = createAcpAdapter({ manifest: freeEngine('dsh', 'dsh-acp', { compaction: false }), log: silentLog(), clientFactory: fakeClientFactory(script) })
  await off.createSession({ sessionId: 's1', cwd: REPO, mcpServers: [] })
  const r = await off.compact('s1')
  assert.equal(r.unsupported, true)
  assert.match(r.reason, /compaction=false/)
  assert.equal(script.prompts || 0, 0, 'no /compact prompt went out')
  // Undeclared (pre-#58) keeps the old fallback: /compact is sent.
  const legacyScript = {}
  const old = createAcpAdapter({ manifest: freeEngine('dsh', 'dsh-acp'), log: silentLog(), clientFactory: fakeClientFactory(legacyScript) })
  await old.createSession({ sessionId: 's1', cwd: REPO, mcpServers: [] })
  assert.equal((await old.compact('s1')).command, '/compact')
  assert.equal(legacyScript.prompts, 1)
  await off.dispose(); await old.dispose()
})

test('k58 get-state.harnesses: every registered manifest with capability matrix + status; probe-harness measures and get-state agrees', async () => {
  const dir = tempDir('ic-k58-core-')
  const root = tempDir('ic-k58-h-')
  try {
    const dsh = freeEngine('dsh', 'dsh-acp', { interject: false, checkpoint: false, compaction: false })
    meta(dsh).setup = { login: 'export DEEPSEEK_API_KEY=…' }
    const gem = freeEngine('gemini', 'gemini-acp', { compaction: 'version' })
    writeHarness(root, legacy())
    writeHarness(root, dsh)
    writeHarness(root, gem)
    const registry = createHarnessRegistry({ dir: root, log: silentLog() })
    const authScript = { sessionNew: Object.assign(new Error('Gemini API key is missing or not configured.'), { code: -32000 }) }
    const probe = { caps: { close: {}, delete: {} }, calls: [] }
    const adapters = new Map([
      ['dsh', createAcpAdapter({ manifest: registry.get('dsh-acp'), log: silentLog(), clientFactory: fakeClientFactory(probe) })],
      ['gemini', createAcpAdapter({ manifest: registry.get('gemini-acp'), log: silentLog(), clientFactory: fakeClientFactory(authScript) })],
    ])
    const fakeBin = tempDir('ic-k58-bin-')
    for (const cmd of ['codex', 'dsh', 'gemini']) stubCli(fakeBin, cmd)
    const origPath = process.env.PATH
    process.env.PATH = `${fakeBin}${delimiter}${origPath || ''}`
    const core = createCoreEngine({ dataDir: join(dir, 'core'), workspaceDir: dir, registry, adapters, log: silentLog() })
    try {
      const state = await core.dispatchRpc('get-state', {})
      const byId = Object.fromEntries(state.harnesses.map(h => [h.id, h]))
      assert.deepEqual(Object.keys(byId), ['codex-acp', 'dsh-acp', 'gemini-acp'])
      assert.deepEqual(byId['dsh-acp'].capabilities, { loadSession: true, resumeSession: true, usage: true, http_mcp: true, interject: false, checkpoint: false, compaction: false })
      assert.equal(byId['gemini-acp'].capabilities.compaction, 'version')
      assert.deepEqual([byId['codex-acp'].capabilities.interject, byId['codex-acp'].capabilities.compaction], [null, null], 'legacy manifest: undeclared → null')
      assert.equal(byId['dsh-acp'].engine, 'dsh')
      assert.equal(byId['dsh-acp'].version, '0.2.2-rc.5')
      assert.equal(byId['dsh-acp'].status.login, 'export DEEPSEEK_API_KEY=…')
      assert.equal(byId['dsh-acp'].status.install, 'npm install -g @vendor/dsh@0.2.2-rc.5')
      if (resolveOnPath('npx')) {
        assert.equal(byId['dsh-acp'].status.state, 'unknown', 'nothing measured yet: unknown, not available')
        assert.equal(byId['codex-acp'].status.state, 'unknown', 'no adapter for codex in this process')
        const p1 = await core.dispatchRpc('probe-harness', { id: 'dsh-acp' })
        assert.equal(p1.status.state, 'available')
        assert.equal(probe.calls[0].params.cwd, join(dir, '.acp-probe'))
        assert.deepEqual(probe.calls.map(c => c.method), ['session/new', 'session/prompt', 'session/cancel', 'session/close', 'session/delete'])
        assert.equal(new Set(probe.calls.slice(1).map(c => c.params.sessionId)).size, 1)
        const p2 = await core.dispatchRpc('probe-harness', { id: 'gemini' }) // by engine works too
        assert.equal(p2.id, 'gemini-acp')
        assert.equal(p2.status.state, 'needs-auth')
        assert.match(p2.status.reason, /Gemini API key/)
        const after = Object.fromEntries((await core.dispatchRpc('get-state', {})).harnesses.map(h => [h.id, h.status.state]))
        assert.deepEqual(after, { 'codex-acp': 'unknown', 'dsh-acp': 'available', 'gemini-acp': 'needs-auth' })
      }
      await assert.rejects(() => core.dispatchRpc('probe-harness', { id: 'nope' }), err => err.status === 404)
    } finally {
      process.env.PATH = origPath
      rmSync(fakeBin, { recursive: true, force: true })
      core.dispose()
      for (const a of adapters.values()) await a.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test('k58 shipped manifests: every new ACP harness pins an exact version, declares the matrix and setup, and matches the probe matrix', () => {
  const matrix = JSON.parse(readFileSync(join(REPO, 'test', 'fixtures', 'recorded', 'k58-probe-matrix.json'), 'utf8'))
  const reg = createHarnessRegistry({ log: silentLog() })
  for (const h of matrix.harnesses) {
    const m = reg.get(h.id)
    // The historical run included the now-retired standalone Gemini CLI.
    if (h.id === 'gemini-acp') {
      assert.ok(!m && !reg.byEngine('gemini'))
      continue
    }
    assert.ok(m, `${h.id} shipped`)
    const caps = meta(m).capabilities
    for (const k of MATRIX_CAPABILITY_KEYS) assert.ok(MATRIX_CAPABILITY_VALUES.includes(caps[k]), `${h.id}.${k} declared`)
    assert.deepEqual(h.capabilities, { interject: caps.interject, checkpoint: caps.checkpoint, compaction: caps.compaction }, `${h.id}: matrix in evidence equals the manifest`)
    assert.ok(meta(m).setup && (meta(m).setup.install || m.distribution?.npx), `${h.id}: has an install command`)
    if (m.distribution?.npx) assert.equal(pinnedVersion('npx', m.distribution.npx.package), m.version)
    // Least privilege: a harness not measured end-to-end ships with permission "reject".
    const k = h.kernel[h.id]
    const e2e = k?.prompt?.ok === true && k?.kernelMcp?.okCalls > 0
    if (!e2e) assert.equal(meta(m).permission, 'reject', `${h.id}: not verified end-to-end → reject`)
    else assert.equal(h.status, 'available')
    // compaction=true only with a measured compact turn.
    if (caps.compaction === true) assert.equal(k?.compact?.ok, true, `${h.id}: compaction=true needs a measured compact`)
  }
  assert.equal(matrix.harnesses.find(h => h.id === 'dsh-acp').status, 'available', 'DeepSeek Harness ran initialize + session/new + prompt through the kernel')
})

test('k58 settings matrix (frontend/src/lib/harness-matrix.js): grouping order, labels, blocked defaults, next-step command', () => {
  const h = (id, state, extra = {}) => ({ id, status: { state, install: `npm i -g ${id}`, login: `${id} login`, ...extra }, capabilities: {} })
  const list = [h('e', 'error'), h('a', 'available'), h('n', 'needs-auth'), h('x', 'not-installed'), h('u', 'unknown'), { id: 'legacy' }]
  assert.deepEqual(groupHarnesses(list).map(g => [g.state, g.items.map(i => i.id)]), [
    ['available', ['a']], ['unknown', ['u', 'legacy']], ['needs-auth', ['n']], ['not-installed', ['x']], ['error', ['e']],
  ])
  assert.equal(harnessState({ status: { state: 'bogus' } }), 'unknown', 'an unexpected state never shows as available')
  assert.deepEqual([true, false, 'version', null, undefined].map(v => capabilityLabel(v).text), ['支持', '不支持', '视版本', '未声明', '未声明'])
  assert.deepEqual([...BLOCKED_STATES], ['needs-auth', 'not-installed', 'error'])
  assert.deepEqual(list.map(x => isHarnessSelectable(x, '')), [false, true, false, false, true, true])
  assert.equal(isHarnessSelectable(h('n', 'needs-auth'), 'n'), true, 'the current default stays selectable so the select never lies')
  assert.deepEqual(nextStepCommand(h('x', 'not-installed')), { kind: '安装', text: 'npm i -g x' })
  assert.deepEqual(nextStepCommand(h('n', 'needs-auth')), { kind: '登录', text: 'n login' })
  assert.deepEqual(nextStepCommand(h('n', 'needs-auth', { login: '' })), { kind: '安装', text: 'npm i -g n' })
  assert.equal(nextStepCommand(h('a', 'available')), null)
  assert.equal(nextStepCommand(h('x', 'not-installed', { install: '' })), null)
})

test('parallel ACP sessions share the full handshake, including late callers after process launch', async () => {
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  let starts = 0
  const adapter = createAcpAdapter({
    manifest: freeEngine('devin'), log: silentLog(),
    clientFactory() {
      starts++
      const client = fakeClientFactory({})()
      const init = client.initialize
      client.initialize = async () => { waiting.resolve(); await release.promise; return init() }
      return client
    },
  })
  try {
    const options = { cwd: tmpdir(), mcpServers: [{ name: 'demo', type: 'http', url: 'http://localhost/mock' }] }
    const first = adapter.createSession({ ...options, sessionId: 'first' })
    await waiting.promise
    const second = adapter.createSession({ ...options, sessionId: 'second' })
    const all = Promise.all([first, second])
    release.resolve()
    await all
    assert.equal(starts, 1)
    assert.equal(adapter.hasSession('first') && adapter.hasSession('second'), true)
  } finally { release.resolve(); await adapter.dispose() }
})

test('disposing during environment preparation cannot spawn a late ACP process', async () => {
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  let starts = 0
  const adapter = createAcpAdapter({
    manifest: freeEngine('devin'), log: silentLog(),
    prepareEnv: async () => { waiting.resolve(); await release.promise; return {} },
    clientFactory() { starts++; return fakeClientFactory({})() },
  })
  const pending = adapter.start()
  await waiting.promise
  await adapter.dispose()
  release.resolve()
  await assert.rejects(pending, /disposed/)
  await assert.rejects(adapter.start(), /disposed/)
  assert.equal(starts, 0)
})

test('an opening sibling survives an ACP session/new timeout on the shared process', async () => {
  const bothOpening = Promise.withResolvers()
  const release = Promise.withResolvers()
  let openings = 0, disposals = 0
  const adapter = createAcpAdapter({
    manifest: freeEngine('devin'), log: silentLog(),
    clientFactory: () => ({
      ...fakeClientFactory({})(),
      async request(method) {
        if (method !== 'session/new') return {}
        if (++openings === 1) {
          await bothOpening.promise
          throw Object.assign(new Error('deadline'), { code: 'ACP_TIMEOUT' })
        }
        bothOpening.resolve()
        await release.promise
        return { sessionId: 'second' }
      },
      async dispose() { disposals++ },
    }),
  })
  try {
    await adapter.start()
    const first = adapter.createSession({ sessionId: 'a', cwd: tmpdir() })
    const second = adapter.createSession({ sessionId: 'b', cwd: tmpdir() })
    await assert.rejects(first, { code: 'ACP_TIMEOUT' })
    release.resolve()
    await second
    assert.equal(disposals, 0)
    assert.equal(adapter.hasSession('b'), true)
  } finally { release.resolve(); await adapter.dispose() }
})
