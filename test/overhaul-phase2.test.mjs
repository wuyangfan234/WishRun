// @tier integration @area engine
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createAcpAdapter,
  evaluatePermissionPolicy,
  normalizeModelTarget,
} from '../src/harness/acp/adapter.mjs'
import { createStreamJsonAdapter } from '../src/harness/stream-json/adapter.mjs'
import { applyModelConfig } from '../src/session-runtime.mjs'
import { buildReviewPrompt, buildWorkerPrompt } from '../src/core/prompts.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const quiet = { info() {}, warn() {}, error() {} }

test('Phase 2: normalizeModelTarget overrides stale provider when model carries explicit custom/provider prefix', () => {
  // #132: the model's own custom:acme wins over the stale field once the session advertises custom:acme; unconfirmed,
  // the stale field is still dropped but no endpoint is made up (the value goes whole to the engine).
  const fixed = normalizeModelTarget({
    provider: 'custom:demo-gw',
    model: 'custom:acme:deepseek/deepseek-v4.1-flash',
  }, { choices: [{ id: 'custom:acme:deepseek/deepseek-v4.1-flash', name: 'deepseek/deepseek-v4.1-flash' }] })
  assert.equal(fixed.provider, 'custom:acme')
  assert.equal(fixed.model, 'deepseek/deepseek-v4.1-flash')
  assert.equal(fixed.displayId, 'custom:acme:deepseek/deepseek-v4.1-flash')
  assert.deepEqual(normalizeModelTarget({ provider: 'custom:demo-gw', model: 'custom:acme:deepseek/deepseek-v4.1-flash' }),
    { provider: '', model: 'custom:acme:deepseek/deepseek-v4.1-flash', displayId: 'custom:acme:deepseek/deepseek-v4.1-flash' })

  const plain = normalizeModelTarget({ provider: 'custom:example', model: 'bad-primary-m1' })
  assert.equal(plain.provider, 'custom:example')
  assert.equal(plain.model, 'bad-primary-m1')

  const openrouter = normalizeModelTarget({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4' })
  assert.equal(openrouter.provider, 'openrouter')
  assert.equal(openrouter.model, 'anthropic/claude-sonnet-4')

  // #132 A non-custom colon prefix overrides the stale field only once it is a confirmed provider (an advertised pair
  // names it); otherwise the colon belongs to the model.
  const advertised = [{ id: 'anthropic:claude-opus-5', name: 'Anthropic · claude-opus-5' }]
  const explicitNonCustom = normalizeModelTarget({ provider: 'openai', model: 'anthropic:claude-sonnet-5' }, { choices: advertised })
  assert.equal(explicitNonCustom.provider, 'anthropic')
  assert.equal(explicitNonCustom.model, 'claude-sonnet-5')
  assert.deepEqual(normalizeModelTarget({ provider: 'openai', model: 'anthropic:claude-sonnet-5' }),
    { provider: 'openai', model: 'anthropic:claude-sonnet-5', displayId: 'openai:anthropic:claude-sonnet-5' })
})

test('Phase 2: evaluatePermissionPolicy enforces subagent ban on builder/reviewer and read-only guard on reviewer', () => {
  // Chief allows normal tools
  assert.equal(evaluatePermissionPolicy({ sessionRole: 'chief', policy: 'allow', toolCall: { title: 'edit_file', kind: 'edit' } }).effectivePolicy, 'allow')

  // Builder allows edit, hard-rejects subagent delegation
  assert.equal(evaluatePermissionPolicy({ sessionRole: 'builder', policy: 'allow', toolCall: { title: 'write greet.js', kind: 'edit' } }).effectivePolicy, 'allow')
  const bSub1 = evaluatePermissionPolicy({ sessionRole: 'builder', policy: 'allow', toolCall: { title: 'delegate_task', kind: 'other' } })
  assert.equal(bSub1.effectivePolicy, 'reject')
  assert.match(bSub1.reason, /禁止再自主派生子 Agent/)
  const bSub2 = evaluatePermissionPolicy({ sessionRole: 'builder', policy: 'allow', toolCall: { title: 'Task: explore codebase', kind: 'other' } })
  assert.equal(bSub2.effectivePolicy, 'reject')

  // Reviewer allows read-only tools, hard-rejects edit/write/git commit AND subagent delegation
  assert.equal(evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'allow', toolCall: { title: 'read_file src/index.mjs', kind: 'read' } }).effectivePolicy, 'allow')
  const rEdit = evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'allow', toolCall: { title: 'write greet.js', kind: 'edit' } })
  assert.equal(rEdit.effectivePolicy, 'reject')
  assert.match(rEdit.reason, /只读模式/)
  const rGit = evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'allow', toolCall: { title: 'terminal', kind: 'execute', input: { command: 'git commit -m oops' } } })
  assert.equal(rGit.effectivePolicy, 'reject')
  const rSub = evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'allow', toolCall: { title: 'spawn_subagent', kind: 'other' } })
  assert.equal(rSub.effectivePolicy, 'reject')

  // Prompts also carry explicit subagent prohibition
  const wPrompt = buildWorkerPrompt({ todo: { id: 'td-1', number: 1, title: 'T', kind: 'code' }, project: { id: 'p-1', name: 'P' } })
  assert.match(wPrompt, /严禁在本任务卡内再自主创建或委派子 Agent/)
  const rPrompt = buildReviewPrompt({ todo: { id: 'td-1', number: 1, title: 'T', kind: 'code' }, project: { id: 'p-1', name: 'P' } })
  assert.match(rPrompt, /严禁派生子 Agent/)
})

test('Phase 2: ACP answerPermission enforces reviewer read-only guard on live fake-acp-agent process', async () => {
  const adapter = createAcpAdapter({
    manifest: {
      id: 'hermes-acp',
      name: 'Fake Hermes',
      launch: { command: process.execPath, args: [FAKE_AGENT] },
      _meta: {
        'infinite-code': {
          engine: 'hermes',
          vendor: 'test',
          protocol: 'acp',
          acpProtocolVersion: 1,
          modes: ['global'],
          mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false },
          permission: 'allow',
          capabilities: { loadSession: false, resumeSession: true, usage: true, http_mcp: false },
        },
      },
    },
    log: quiet,
  })
  const outputs = new Map()
  adapter.onUpdate(ev => {
    if (ev.type === 'text.delta') outputs.set(ev.sessionId, (outputs.get(ev.sessionId) || '') + ev.text)
  })
  try {
    // Builder session: `perm` requests kind='edit' -> allowed (opt-once)
    await adapter.createSession({ sessionId: 'b1', cwd: process.cwd(), mcpServers: [], sessionRole: 'builder' })
    await adapter.prompt('b1', 'perm')
    assert.match(outputs.get('b1') || '', /permission:opt-once/, 'builder allows edit permission')

    // Reviewer session: `perm` requests kind='edit' -> HARD REJECTED (opt-deny) even though manifest policy='allow'!
    await adapter.createSession({ sessionId: 'r1', cwd: process.cwd(), mcpServers: [], sessionRole: 'reviewer' })
    await adapter.prompt('r1', 'perm')
    assert.match(outputs.get('r1') || '', /permission:opt-deny/, 'reviewer hard-rejects edit permission')
  } finally {
    await adapter.dispose()
  }
})

test('Phase 2: non-Hermes ACP (claude-acp) uses session/set_config_option instead of /model chat and resolves claude family aliases', async () => {
  const requests = []
  let currentModel = 'default'
  const adapter = createAcpAdapter({
    manifest: {
      id: 'claude-acp',
      name: 'Fake Claude',
      launch: { command: 'fake', args: [] },
      _meta: {
        'infinite-code': {
          engine: 'claude-code',
          vendor: 'anthropic',
          protocol: 'acp',
          acpProtocolVersion: 1,
          modes: ['global'],
          mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false },
          permission: 'allow',
          capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: true },
        },
      },
    },
    log: quiet,
    clientFactory: ({ onNotification }) => ({
      running: true,
      pid: 12345,
      async start() {},
      async initialize() { return { agentInfo: { name: 'claude-acp', version: '0.115.1' }, agentCapabilities: { mcpCapabilities: { http: true } } } },
      async request(method, params) {
        requests.push({ method, params })
        if (method === 'session/new') {
          // Advertise `model` in availableCommands (the exact bug that previously hijacked setModel into /model chat!)
          setImmediate(() => onNotification('session/update', {
            sessionId: 'acp-c1',
            update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'model' }, { name: 'compact' }] },
          }))
          return {
            sessionId: 'acp-c1',
            configOptions: [{
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: currentModel,
              options: [
                { value: 'default', name: 'Default (recommended)' },
                { value: 'opus', name: 'Opus 5.5 (1M)' },
                { value: 'fable', name: 'Fable 5.5' },
                { value: 'sonnet', name: 'Sonnet 5.5' },
              ],
            }],
          }
        }
        if (method === 'session/set_config_option') {
          currentModel = params.value
          return {
            configOptions: [{
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: currentModel,
              options: [
                { value: 'default', name: 'Default (recommended)' },
                { value: 'opus', name: 'Opus 5.5 (1M)' },
                { value: 'fable', name: 'Fable 5.5' },
                { value: 'sonnet', name: 'Sonnet 5.5' },
              ],
            }],
          }
        }
        if (method === 'session/prompt') {
          throw new Error('BUG: setModel must NOT send /model as session/prompt for claude-acp!')
        }
        return {}
      },
      notify() {},
      async dispose() {},
    }),
  })
  try {
    await adapter.createSession({ sessionId: 'c1', cwd: process.cwd(), mcpServers: [] })
    await new Promise(r => setTimeout(r, 20))

    // Native claude-init discovered ID `claude-sonnet-5-5[1M]` maps cleanly to `sonnet` via set_config_option!
    const res = await adapter.setModel('c1', { model: 'claude-sonnet-5-5[1M]' })
    assert.equal(res.ok, true)
    assert.equal(res.rejected, false)
    assert.equal(res.currentModelId, 'sonnet')
    assert.ok(requests.some(r => r.method === 'session/set_config_option' && r.params.value === 'sonnet'))
    assert.ok(!requests.some(r => r.method === 'session/prompt'), 'never sends /model as chat prompt')

    // Redundant applyModelConfig on the exact same model skips setModel!
    let setModelCalls = 0
    const spyAdapter = {
      id: 'claude-acp',
      getSessionModel: () => ({ currentModelId: 'sonnet', currentEffort: 'high', models: [] }),
      async setModel() { setModelCalls += 1; return { ok: true, currentModelId: 'sonnet', currentEffort: 'high' } },
    }
    const skipped = await applyModelConfig(spyAdapter, 'c1', { model: 'sonnet', effort: 'high' })
    assert.equal(skipped.ok, true)
    assert.equal(skipped.skipped, true)
    assert.equal(setModelCalls, 0, 'redundant setModel round-trip skipped')
  } finally {
    await adapter.dispose()
  }
})

test('Phase 2: stream-json adapter supports setModel and injects --model / --effort flags cleanly', async () => {
  const spawned = []
  const dir = makeTempRoot('ic-p2-sj-')
  try {
    const adapter = createStreamJsonAdapter({
      manifest: {
        id: 'antigravity-cli',
        name: 'Antigravity CLI',
        version: '1.5.28',
        description: 'test stream-json',
        license: 'proprietary',
        license_url: 'https://antigravity.google/terms',
        launch: { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({type:"result",subtype:"success",result:"ok"}))', '{{prompt}}'] },
        _meta: {
          'infinite-code': {
            engine: 'antigravity',
            vendor: 'google',
            protocol: 'stream-json',
            modes: ['global'],
            mcp: { transport: 'http', verifyListed: false },
            permission: 'allow',
            capabilities: { loadSession: false, resumeSession: false, usage: false, http_mcp: false, interject: false, checkpoint: 'restart', compaction: true },
            streamJson: {
              dialect: 'antigravity',
              prompt: 'arg',
              versionArgs: ['-v'],
              modelArgs: ['--model', '{{model}}'],
              effortArgs: ['--effort', '{{effort}}'],
            },
          },
        },
      },
      cwd: dir,
      log: quiet,
      spawnImpl: (cmd, args, opts) => {
        spawned.push({ cmd, args: [...args] })
        const isVer = args.length === 1 && args[0] === '-v'
        const realArgs = isVer
          ? ['-v']
          : ['-e', 'console.log(JSON.stringify({event:"init",conversation_id:"c1",init:{model:"gemini-4-neon"}}));console.log(JSON.stringify({event:"result",result:{status:"success",response:"ok"}}))']
        return spawn(process.execPath, realArgs, opts)
      },
    })
    try {
      await adapter.createSession({ sessionId: 'sj-1', cwd: dir, mcpServers: [] })
      const setRes = await adapter.setModel('sj-1', { model: 'gemini-4-neon', effort: 'high' })
      assert.equal(setRes.ok, true)
      assert.equal(setRes.currentModelId, 'gemini-4-neon')
      assert.equal(setRes.currentEffort, 'high')
      const pr = await adapter.prompt('sj-1', 'hello')
      assert.equal(pr.stopReason, 'end_turn')
      const promptSpawn = spawned.find(s => s.args.includes('--model'))
      assert.ok(promptSpawn, 'spawned prompt with --model flag')
      assert.equal(promptSpawn.args[promptSpawn.args.indexOf('--model') + 1], 'gemini-4-neon')
      assert.equal(promptSpawn.args[promptSpawn.args.indexOf('--effort') + 1], 'high')
    } finally {
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
