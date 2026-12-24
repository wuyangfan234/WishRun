// @tier integration @area engine
// #356 Grok Build (harnesses/grok-acp, `grok agent stdio`). The request shapes below were recorded from grok 1.0.62.
// No test starts the real `grok`: the process test runs a small fake CLI from a temp directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { detectModelFamily, matchQuotaProvidersForConfig } from '../src/core/failover.mjs'
import { createAcpAdapter, evaluatePermissionPolicy, GROK_ENGINE, resolveAcpManifest } from '../src/harness/acp/adapter.mjs'
import { DETECT_SPECS, resolveNativeBinary } from '../src/harness/detect-specs.mjs'
import { validateHarnessManifest } from '../src/harness/manifest.mjs'
import { probeHarnessCatalog } from '../src/harness/model-discovery.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { harnessStatus, launchOf } from '../src/harness/status.mjs'
import { stubCli } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const registry = createHarnessRegistry({ log: quiet })
const GROK = registry.get('grok-acp')
const ARGS = ['--permission-mode', 'default', 'agent', '--no-leader', 'stdio']

const OPTIONS = [
  { optionId: 'always-allow', name: 'always allow', kind: 'allow_always' },
  { optionId: 'allow-once', name: 'allow once', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'reject once', kind: 'reject_once' },
]
const bash = command => ({ kind: 'execute', title: `Execute \`${command}\``, rawInput: { variant: 'Bash', command, description: 'Run it', is_background: false } })
const write = { kind: 'edit', title: 'Write `/tmp/probe/a.txt`', rawInput: { variant: 'Write', file_path: '/tmp/probe/a.txt', content: 'x' } }
const useTool = tool => ({ kind: 'other', title: `infinite-code__${tool}`, rawInput: { variant: 'UseTool', tool_name: `infinite-code__${tool}`, tool_input: {} } })
// A free-text title: nothing but the variant says this starts a subagent.
const subagent = { kind: 'other', title: 'Reply hi only', rawInput: { variant: 'Task', prompt: 'Reply with exactly: hi', description: 'Reply hi only', run_in_background: true, task_id: null } }

test('k356 manifest: grok-acp is registered, asks per call and never passes --always-approve', () => {
  assert.ok(registry.list().some(m => m.id === 'grok-acp'))
  assert.equal(registry.byEngine('grok'), GROK)
  assert.equal(GROK.name, 'Grok Build')
  assert.doesNotThrow(() => validateHarnessManifest(structuredClone(GROK)))
  const launch = launchOf(GROK)
  assert.equal(launch.command, 'grok')
  assert.deepEqual(launch.args, ARGS)
  assert.ok(!launch.args.some(a => /always-approve|yolo|bypass/i.test(a)))
  assert.equal(GROK.launch.env.GROK_SUBAGENTS, '0')
  const m = resolveAcpManifest(GROK)
  assert.equal(m.engine, GROK_ENGINE)
  assert.deepEqual(m.mcp, { transport: 'http', ignoreAdvertisedCapability: false, verifyListed: true })
  assert.equal(m.capabilities.http_mcp, true)
  assert.equal(m.mode, null)
  assert.equal(m.readOnlyLock, false, 'no read-only lock is claimed for grok')
  assert.ok(m.envAllowlist.includes('GROK_AUTH_PATH') && !m.envAllowlist.includes('OPENAI_API_KEY'))
  assert.match(GROK._meta['infinite-code'].setup.note, /HTTP MCP.*1\.0\.46.*1\.0\.62/)
})

test('k356 guard: grok request shapes under each role', () => {
  const verdict = (sessionRole, toolCall, engine = GROK_ENGINE) => evaluatePermissionPolicy({ sessionRole, toolCall, engine }).effectivePolicy
  for (const [toolCall, reviewer, builder, chief] of [
    [subagent, 'reject', 'reject', 'allow'],
    [write, 'reject', 'allow', 'allow'],
    [bash('git commit -am wip'), 'reject', 'allow', 'allow'],
    [bash('cp seed.txt copy.txt'), 'reject', 'allow', 'allow'],
    [bash('printf test > copy.txt'), 'reject', 'allow', 'allow'],
    [bash('git status --short'), 'allow', 'allow', 'allow'],
    [useTool('save_document'), 'reject', 'allow', 'allow'],
    [useTool('list_todos'), 'allow', 'allow', 'allow'],
  ]) {
    assert.deepEqual(['reviewer', 'builder', 'chief'].map(role => verdict(role, toolCall)), [reviewer, builder, chief], toolCall.title)
  }
  // The variant is a grok field: other engines keep their previous answer.
  for (const engine of ['', 'kimi', 'codex', 'Grok', 'grok-acp']) {
    assert.equal(verdict('builder', subagent, engine), 'allow', engine)
    assert.equal(verdict('reviewer', useTool('list_todos'), engine), 'reject', engine)
  }
})

test('k356 guard: only unambiguous Grok calls to the kernel read list pass, never overriding a reject policy', () => {
  const review = (toolCall, policy = 'allow') => evaluatePermissionPolicy({ engine: 'grok', sessionRole: 'reviewer', toolCall, policy }).effectivePolicy
  const read = useTool('get_document')
  assert.equal(review(read), 'allow')
  assert.equal(review(read, 'reject'), 'reject')
  for (const mismatch of [
    { title: 'infinite-code__get_card' }, { name: 'other' }, { command: 'git status' },
    { kind: 'read' }, { kind: 'execute', command: 'git log' },
    { rawInput: { ...read.rawInput, tool_name: 'infinite-code__save_document' } },
    { rawInput: { ...read.rawInput, variant: 'Other' } },
    { rawInput: { ...read.rawInput, command: 'git status' } },
    { rawInput: { ...read.rawInput, tool_input: [] } },
    { title: 'other__get_document', rawInput: { ...read.rawInput, tool_name: 'other__get_document' } },
  ]) assert.equal(review({ ...read, ...mismatch }), 'reject', JSON.stringify(mismatch))
})

test('k356 replay: the recorded grok requests reach the guard and get a one-time answer', async t => {
  const rows = readFileSync(new URL('./fixtures/recorded/harness-frames/grok-acp.jsonl', import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const requests = rows.filter(r => r.frame.method === 'session/request_permission')
  assert.deepEqual(requests.map(r => r.frame.params.toolCall.rawInput.variant), ['UseTool', 'Bash'])
  const recorded = requests.map(r => rows.find(x => x.dir === 'client->agent' && x.frame.id === r.frame.id).frame.result.outcome.optionId)
  async function replay(sessionRole) {
    let client
    const adapter = createAcpAdapter({
      manifest: GROK, log: quiet,
      clientFactory(handlers) {
        client = handlers
        return { async start() {}, async initialize() { return {} }, notify() {}, async dispose() {}, async request() { return { sessionId: 'probe' } } }
      },
    })
    t.after(() => adapter.dispose())
    await adapter.createSession({ sessionId: 's', sessionRole })
    const answers = []
    for (const { dir, frame } of rows) {
      if (dir !== 'agent->client') continue
      if (frame.method === 'session/update') client.onNotification(frame.method, frame.params)
      if (frame.method === 'session/request_permission') answers.push((await client.onRequest(frame.method, frame.params)).outcome.optionId)
    }
    return answers
  }
  assert.deepEqual(recorded, ['allow-once', 'allow-once'])
  assert.deepEqual(await replay('builder'), recorded)
  assert.deepEqual(await replay('reviewer'), ['allow-once', 'reject-once'])
})

// A stand-in `grok`: save only the checks, never a copy of the process environment.
const FAKE_GROK = `#!${process.execPath}
const env = process.env
require('node:fs').writeFileSync(require('node:path').join(env.HOME, 'started.json'), JSON.stringify({
  argv: process.argv.slice(2), subagents: env.GROK_SUBAGENTS, noUpdate: env.GROK_DISABLE_AUTOUPDATER,
  receivedOwn: env.XAI_API_KEY === 'k356-own', receivedOther: 'OPENAI_API_KEY' in env
}))
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const waiting = new Map()
let seq = 1000
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const f = JSON.parse(line)
  if (!f.method) return waiting.get(f.id)?.(f.result)
  if (f.id === undefined) return
  if (f.method === 'initialize') return send({ id: f.id, result: {
    protocolVersion: 1, _meta: { agentVersion: '1.0.77' }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }
  } })
  if (f.method === 'session/new') return send({ id: f.id, result: {
    sessionId: 'grok-' + ++seq, models: { currentModelId: 'grok-4.7', availableModels: [{ modelId: 'grok-4.7' }] }
  } })
  if (f.method !== 'session/prompt') return send({ id: f.id, result: {} })
  const { sessionId, prompt } = f.params
  const id = ++seq
  waiting.set(id, r => {
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer=' + r.outcome.optionId } } } })
    send({ id: f.id, result: { stopReason: 'end_turn' } })
  })
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'call-' + id, ...JSON.parse(prompt.at(-1).text) }, options: ${JSON.stringify(OPTIONS)} } })
})
`

function fakeGrok(t) {
  const { root, defer } = tempDir(t, 'ic-k356-process-')
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'grok'), FAKE_GROK, { mode: 0o755 })
  const env = { PATH: bin, HOME: root, INFINITE_CODE_GROK_BIN: join(bin, 'grok') }
  const checkLaunch = () => assert.deepEqual(JSON.parse(readFileSync(join(root, 'started.json'), 'utf8')), {
    argv: ARGS, subagents: '0', noUpdate: '1', receivedOwn: true, receivedOther: false,
  })
  return { root, defer, env, checkLaunch }
}

const posix = { skip: process.platform === 'win32' && 'the fake CLI is a shebang script' }

test('k356 discovery: model probes honor the same environment restrictions as a chat session', posix, async t => {
  const { root, env, checkLaunch } = fakeGrok(t)
  const result = await probeHarnessCatalog(GROK, {
    cwd: root, home: root, manual: true,
    env: { ...env, XAI_API_KEY: 'k356-own', OPENAI_API_KEY: 'k356-other', GROK_SUBAGENTS: '1' },
  })
  assert.deepEqual(result.models.map(m => m.id), ['grok-4.7'])
  checkLaunch()
})

test('k356 process: the shipped manifest starts grok with the asking mode, a filtered environment and a live permission callback', posix, async t => {
  const { root, defer, env, checkLaunch } = fakeGrok(t)
  const saved = { XAI_API_KEY: process.env.XAI_API_KEY, OPENAI_API_KEY: process.env.OPENAI_API_KEY }
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
  Object.assign(process.env, { XAI_API_KEY: 'k356-own', OPENAI_API_KEY: 'k356-other' })
  // PATH holds only the fake, so a grok installed on this machine is never started.
  const adapter = createAcpAdapter({ manifest: GROK, cwd: root, log: quiet, env })
  defer(() => adapter.dispose())
  assert.deepEqual(await adapter.detect(), { installed: true, version: '1.0.77' }, 'Grok reports its actual version in initialize._meta.agentVersion')
  const said = {}
  adapter.onUpdate(e => { if (e.type === 'text.delta') said[e.sessionId] = (said[e.sessionId] || '') + e.text })
  for (const role of ['builder', 'reviewer']) await adapter.createSession({ sessionId: role, sessionRole: role, cwd: root, mcpServers: [] })
  for (const [role, toolCall, expected] of [
    ['builder', bash('cp a b'), 'allow-once'], ['builder', useTool('list_todos'), 'allow-once'], ['builder', subagent, 'reject-once'],
    ['reviewer', write, 'reject-once'], ['reviewer', bash('git push origin HEAD'), 'reject-once'], ['reviewer', bash('git log -1'), 'allow-once'],
    ['reviewer', bash('cp a b'), 'reject-once'], ['reviewer', useTool('list_todos'), 'allow-once'], ['reviewer', useTool('save_document'), 'reject-once'],
  ]) {
    said[role] = ''
    const { stopReason } = await adapter.prompt(role, JSON.stringify(toolCall))
    assert.equal(stopReason, 'end_turn')
    assert.equal(said[role], `answer=${expected}`, `${role} ${toolCall.title}`)
  }
  checkLaunch()
})

test('k356 MCP: a Grok version without HTTP support fails before session/new', async t => {
  let opened = false
  const adapter = createAcpAdapter({
    manifest: GROK, log: quiet,
    clientFactory: () => ({
      async start() {}, async initialize() { return { agentCapabilities: {} } }, async dispose() {},
      async request() { opened = true; return { sessionId: 'unexpected' } },
    }),
  })
  t.after(() => adapter.dispose())
  await assert.rejects(adapter.createSession({
    sessionId: 's', mcpServers: [{ type: 'http', name: 'infinite-code', url: 'http://localhost/mcp' }],
  }), { code: 'HARNESS_MCP_UNSUPPORTED' })
  assert.equal(opened, false)
})

test('k356 agent: save-agent accepts grok-acp for the agent and its model configs, and it survives a reopen', async t => {
  const { root, defer } = tempDir(t, 'ic-k356-agent-')
  const bin = join(root, 'bin')
  stubCli(bin, 'grok')
  const open = () => createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), defaultHarness: 'hermes-acp', log: quiet,
    registry, discoveryHome: root, discoveryEnv: { HOME: root, PATH: bin },
    startupRecovery: false, drainOnStartup: false,
    runtime: { isRunning: () => false, getSession: () => null, listSessions: () => [], messages: () => ({ messages: [] }) },
  })
  const close = async engine => { await engine.dispose?.(); try { engine.db.close() } catch {} }
  const first = open()
  const { agent, state } = await first.dispatchRpc('save-agent', {
    name: 'Grok 主程', role: 'builder',
    modelConfigs: [{ id: 'cfg-grok', harness: 'grok-acp', model: 'grok-4.7', effort: 'low' }],
  })
  assert.equal(agent.harness, 'grok-acp')
  await close(first)
  const row = state.harnesses.find(h => h.id === agent.harness)
  assert.equal(row.name, 'Grok Build')
  assert.equal(row.engine, 'grok')
  assert.equal(row.status.installed, true)
  const second = open()
  defer(() => close(second))
  const again = second.db.getAgent(agent.id)
  assert.equal(again.harness, 'grok-acp')
  assert.deepEqual(again.modelConfigs.map(c => [c.harness, c.model, c.effort]), [['grok-acp', 'grok-4.7', 'low']])
})

test('k356 detection: the local grok is found and its sign-in files follow GROK_HOME and GROK_AUTH_PATH', t => {
  const { root } = tempDir(t, 'ic-k356-detect-')
  const dir = join(root, 'path')
  stubCli(dir, 'grok')
  const status = harnessStatus({ manifest: GROK, PATH: dir, env: {} })
  assert.equal(status.installed, true)
  assert.equal(status.command, `grok ${ARGS.join(' ')}`)
  const homeBin = stubCli(join(root, '.grok', 'bin'), 'grok')
  assert.equal(resolveNativeBinary(GROK, { env: { PATH: '' }, home: root }).path, homeBin)
  const custom = stubCli(join(root, 'custom'), 'grok')
  assert.equal(resolveNativeBinary(GROK, { env: { PATH: dir, INFINITE_CODE_GROK_BIN: custom }, home: root }).path, custom)
  const files = env => DETECT_SPECS['grok-acp'].authFiles({ env, home: root })
  const own = join(root, '.grok')
  assert.deepEqual(files({}), [join(own, 'auth.json'), join(own, 'config.toml')])
  assert.deepEqual(files({ GROK_HOME: '/g' }), [join('/g', 'auth.json'), join('/g', 'config.toml')])
  assert.deepEqual(files({ GROK_AUTH_PATH: '/k/auth.json' }), ['/k/auth.json', join(own, 'config.toml')])
})

test('k356 failover: a grok-acp config without a model counts as xai and uses the grok quota row', () => {
  assert.equal(detectModelFamily({ harness: 'grok-acp' }), 'xai')
  const rows = ['grok', 'codex', 'claude'].map(provider => ({ id: provider, provider }))
  assert.deepEqual(matchQuotaProvidersForConfig({ harness: 'grok-acp' }, rows).map(r => r.id), ['grok'])
})
