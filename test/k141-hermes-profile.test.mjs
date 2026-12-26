// @tier render @area engine topics
// #141 Agent-level Hermes profile passthrough & isolation tests:
//   (a) Non-empty profile launches child Hermes process pinned to that profile's HERMES_HOME (and `--profile default`
//       when explicitly selecting 'default'); empty profile preserves inherited default behaviour; invalid/missing
//       profile fails closed with HERMES_PROFILE_INVALID and spawns 0 processes / 0 ACP sessions.
//   (b) Multiple Agents with different Hermes profiles run in isolated child processes with separate environments,
//       models, efforts, skills/MCP markers; default Chief/Reviewer and non-Hermes harnesses stay unaffected.
//   (c) No extra empty ACP sessions; session-to-profile binding rejects cross-profile reuse on the same sessionId;
//       orchestrator opens fresh sessions when profile changes (build/topic/executor/resume/set-topic-model) and
//       persists profile across runtime restart.
//   (d) #127 profile-scoped shared efforts & model catalog isolation; #137 upgrade recycling waits for active
//       sessions per profile and recycles idle profiles independently.
//   (e) UI i18n copy & AgentsView wiring + real Chromium rendering verification for profile hints.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createHermesAcpAdapter,
  hermesManifest,
  hermesProfileLaunchArgs,
  resolveHermesAgentProfile,
  stripHermesProfileArgs,
} from '../src/adapters/hermes-acp.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { hermesProfileId } from '../src/harness/detect-specs.mjs'
import { hermesInstallVersion } from '../src/harness/hermes-version.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { tempDir, makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { openPhonePage } from './helpers/phone-page.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
const FAKE_HERMES_ACP = fileURLToPath(new URL('./fixtures/fake-hermes-profile-acp.mjs', import.meta.url))
const AGENTS_VIEW_SRC = fileURLToPath(new URL('../frontend/src/components/AgentsView.jsx', import.meta.url))
const CHROMIUM_BIN = findChromium()

function writeFiles(dir, files = {}) {
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), content)
  }
}

function makeHermesTree(t, { active, root = {}, profiles = {}, deleted = [] } = {}) {
  const { root: dir, defer } = tempDir(t, 'ic-k141-')
  const home = join(dir, 'home')
  const hermes = join(home, '.hermes')
  writeFiles(hermes, {
    'config.yaml': [
      'profile_marker: root-default',
      'fake_mcp: global-root-mcp',
      'fake_models: root-m1,root-m2',
      'fake_efforts: low,high',
      'model:',
      '  default: root-m1',
      '',
    ].join('\n'),
    ...root,
  })
  for (const [name, files] of Object.entries(profiles)) {
    writeFiles(join(hermes, 'profiles', name), {
      'config.yaml': [
        `profile_marker: ${name}`,
        `fake_mcp: ${name}-mcp`,
        `fake_models: ${name}-m1,${name}-m2`,
        `fake_efforts: medium,xhigh`,
        'model:',
        `  default: ${name}-m1`,
        '',
      ].join('\n'),
      ...files,
    })
  }
  for (const name of deleted) {
    mkdirSync(join(hermes, 'profiles', '.deleted'), { recursive: true })
    writeFileSync(join(hermes, 'profiles', '.deleted', name), 'deleted\n')
  }
  if (active !== undefined) writeFileSync(join(hermes, 'active_profile'), `${active}\n`)
  const logFile = join(dir, 'fake-hermes.jsonl')
  const readLog = () => (existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [])
  return {
    dir,
    home,
    hermes,
    logFile,
    readLog,
    defer,
    profileDir: name => (name === 'default' ? hermes : join(hermes, 'profiles', name)),
  }
}

function stubHermesBin(dir, version = '1.0.1') {
  const binDir = join(dir, 'bin')
  mkdirSync(binDir, { recursive: true })
  const binPath = join(binDir, 'hermes')
  writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const tree = join(dir, 'hermes-agent')
  mkdirSync(tree, { recursive: true })
  const stamp = join(tree, 'install-stamp.json')
  const setVersion = v => writeFileSync(stamp, JSON.stringify({ displayVersion: v }))
  setVersion(version)
  return { binPath, setVersion }
}

function useEnv(t, patch) {
  const saved = new Map()
  for (const [k, v] of Object.entries(patch)) {
    saved.set(k, process.env[k])
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  t.after(() => {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
}

test('#141 resolveHermesAgentProfile 与参数清洗遵循 Hermes v1.0.4 与 resolveHermesProfile 规则', t => {
  const f = makeHermesTree(t, {
    active: 'team',
    profiles: { coder: {}, team: {}, stale: {} },
    deleted: ['stale'],
  })
  mkdirSync(join(f.hermes, 'profiles', 'empty-shell'), { recursive: true })
  const outside = join(f.dir, 'outside-profile')
  writeFiles(outside, { 'config.yaml': 'model: {}\n' })
  symlinkSync(outside, join(f.hermes, 'profiles', 'escape'))

  // Empty / blank -> inherited
  for (const blank of ['', '   ', null, undefined]) {
    assert.deepEqual(resolveHermesAgentProfile(blank, { env: { HERMES_HOME: f.hermes }, cwd: f.dir }), {
      requested: '', inherited: true, valid: true, home: null, name: '',
    })
  }

  // Named profile (case-insensitive) via HERMES_HOME root, sibling pinned HERMES_HOME, and HOME fallback
  for (const env of [
    { HERMES_HOME: f.hermes },
    { HERMES_HOME: f.profileDir('team') },
    { HOME: f.home },
  ]) {
    const res = resolveHermesAgentProfile(' Coder ', { env, cwd: f.dir })
    assert.equal(res.valid, true)
    assert.equal(res.inherited, false)
    assert.equal(res.name, 'coder')
    assert.equal(res.home, f.profileDir('coder'))
  }

  // Explicit 'default' pins root even when active_profile=team or HERMES_HOME points at profiles/team
  for (const env of [{ HERMES_HOME: f.hermes }, { HERMES_HOME: f.profileDir('team') }]) {
    const res = resolveHermesAgentProfile('DEFAULT', { env, cwd: f.dir })
    assert.deepEqual(res, { requested: 'DEFAULT', inherited: false, valid: true, home: f.hermes, name: 'default' })
  }

  // Invalid, missing, deleted, markerless, reserved, traversal, and escaping profiles fail closed
  for (const bad of ['ghost', 'stale', 'empty-shell', 'escape', 'root', 'hermes', 'tmp', 'test', 'sudo', '../outside', 'a/b', '--profile', 'bad name']) {
    const res = resolveHermesAgentProfile(bad, { env: { HERMES_HOME: f.hermes }, cwd: f.dir })
    assert.equal(res.valid, false, `expected invalid for ${bad}`)
    assert.equal(res.home, null, `expected null home for ${bad}`)
  }

  // Arg stripping and default pinning
  assert.deepEqual(stripHermesProfileArgs(['acp', '-p', 'team', '--accept-hooks']), ['acp', '--accept-hooks'])
  assert.deepEqual(stripHermesProfileArgs(['acp', '--profile=team', '--', '-p', 'keep']), ['acp', '--', '-p', 'keep'])
  assert.deepEqual(hermesProfileLaunchArgs(['acp', '--accept-hooks', '-p', 'team'], 'coder'), ['acp', '--accept-hooks'])
  assert.deepEqual(hermesProfileLaunchArgs(['acp', '--accept-hooks', '-p', 'team'], 'default'), ['acp', '--accept-hooks', '--profile', 'default'])
  assert.deepEqual(hermesProfileLaunchArgs(['acp', '--', '--flag'], 'default'), ['acp', '--profile', 'default', '--', '--flag'])
})

test('#141a: 非空 profile 按对应 HERMES_HOME 启动，显式 default 带 --profile default，空 profile 继承默认，无效 profile 零进程 fail-closed', async t => {
  useEnv(t, { HERMES_HOME: undefined })
  const f = makeHermesTree(t, {
    active: 'alpha',
    profiles: { alpha: {}, beta: {} },
  })
  const spawned = []
  const clientFactory = opts => {
    spawned.push({ command: opts.command, args: [...opts.args], env: { ...opts.env }, inheritEnv: opts.inheritEnv })
    let seq = 0
    return {
      running: true,
      async start() {},
      async initialize() { return { agentInfo: { name: 'hermes-agent', version: '1.0.4' }, agentCapabilities: {} } },
      async request(method) {
        if (method === 'session/new') return { sessionId: `acp-${spawned.length}-${++seq}` }
        return { stopReason: 'end_turn' }
      },
      notify() {},
      async dispose() {},
    }
  }

  // Case 1: HOME points to fixture (no caller HERMES_HOME) — empty profile does NOT inject HERMES_HOME
  const adapter = createHermesAcpAdapter({
    log: quiet,
    cwd: f.dir,
    command: '/opt/hermes',
    env: { HOME: f.home },
    clientFactory,
  })
  t.after(() => adapter.dispose())

  // Invalid profile fails closed BEFORE spawning anything or opening any ACP session
  await assert.rejects(
    adapter.createSession({ sessionId: 'bad-1', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'ghost' } }),
    err => {
      assert.equal(err.code, 'HERMES_PROFILE_INVALID')
      const classified = classifyHarnessFailure(err)
      assert.equal(classified.code, 'HERMES_PROFILE_INVALID')
      assert.equal(classified.remedy, zh['remedy.HERMES_PROFILE_INVALID'])
      return true
    },
  )
  assert.equal(spawned.length, 0, 'invalid profile must spawn zero processes')

  // Empty profile keeps inherited default behaviour (no HERMES_HOME injection, original args)
  await adapter.createSession({ sessionId: 'def-1', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: '' } })
  assert.equal(spawned.length, 1)
  assert.equal(Object.hasOwn(spawned[0].env, 'HERMES_HOME'), false)
  assert.deepEqual(spawned[0].args, ['acp', '--accept-hooks'])

  // Named profile 'beta' pins HERMES_HOME to profiles/beta without adding --profile flag
  await adapter.createSession({ sessionId: 'beta-1', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'beta' } })
  assert.equal(spawned.length, 2)
  assert.equal(spawned[1].env.HERMES_HOME, f.profileDir('beta'))
  assert.deepEqual(spawned[1].args, ['acp', '--accept-hooks'])

  // Explicit 'default' pins root HERMES_HOME and adds --profile default so active_profile='alpha' cannot hijack it
  await adapter.createSession({ sessionId: 'root-1', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'default' } })
  assert.equal(spawned.length, 3)
  assert.equal(spawned[2].env.HERMES_HOME, f.hermes)
  assert.deepEqual(spawned[2].args, ['acp', '--accept-hooks', '--profile', 'default'])

  // Reusing same sessionId with a different profile fails closed without opening any ACP session
  await assert.rejects(
    adapter.createSession({ sessionId: 'beta-1', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'alpha' } }),
    err => err.code === 'HERMES_PROFILE_INVALID',
  )
  assert.equal(spawned.length, 3, 'cross-profile reuse attempt must not spawn alpha process')
})

test('#141b+c: 真子进程 fake Hermes CLI — 多 Agent 不同 profile 独立进程与模型/MCP/环境隔离、零多余空会话、重启后仍保持绑定', async t => {
  const f = makeHermesTree(t, {
    profiles: {
      alpha: {
        'config.yaml': [
          'profile_marker: alpha',
          'fake_mcp: alpha-global-mcp',
          'fake_models: alpha-m1,alpha-m2',
          'fake_efforts: low,high',
          'model:',
          '  default: alpha-m1',
          '',
        ].join('\n'),
      },
      beta: {
        'config.yaml': [
          'profile_marker: beta',
          'fake_mcp: beta-global-mcp',
          'fake_models: beta-m1,beta-m2',
          'fake_efforts: medium,xhigh',
          'model:',
          '  default: beta-m1',
          '',
        ].join('\n'),
      },
    },
  })
  const dataDir = join(f.dir, 'data')
  const makeAdapter = () => createHermesAcpAdapter({
    log: quiet,
    cwd: f.dir,
    command: process.execPath,
    args: [FAKE_HERMES_ACP],
    env: { HERMES_HOME: f.hermes, FAKE_HERMES_LOG: f.logFile },
  })

  const adapter = makeAdapter()
  const runtime = createSessionRuntime({
    dataDir,
    adapters: new Map([['hermes', adapter]]),
    defaultAgent: 'hermes',
    defaultCwd: f.dir,
    log: quiet,
  })
  t.after(async () => {
    runtime.close()
    await adapter.dispose()
  })

  const sAlpha = runtime.createSession({
    title: 'Alpha task',
    agent: 'hermes',
    cwd: f.dir,
    role: 'builder',
    modelConfig: { id: 'cfg-a', harness: 'hermes-acp', profile: 'alpha', model: 'alpha-m2', effort: 'high' },
  })
  const sBeta = runtime.createSession({
    title: 'Beta task',
    agent: 'hermes',
    cwd: f.dir,
    role: 'builder',
    modelConfig: { id: 'cfg-b', harness: 'hermes-acp', profile: 'beta', model: 'beta-m2', effort: 'xhigh' },
  })
  const sDefault = runtime.createSession({
    title: 'Default chief',
    agent: 'hermes',
    cwd: f.dir,
    role: 'chief',
    modelConfig: { id: 'cfg-def', harness: 'hermes-acp', profile: '', model: 'root-m1' },
  })

  // Run alpha and beta concurrently first — default process should NOT even spawn yet
  const [rAlpha, rBeta] = await Promise.all([
    runtime.run(sAlpha.id, 'ping alpha', { wait: true }),
    runtime.run(sBeta.id, 'ping beta', { wait: true }),
  ])
  assert.equal(rAlpha.status, 'completed')
  assert.equal(rBeta.status, 'completed')

  const alphaReply = JSON.parse(runtime.messages(sAlpha.id).messages.at(-1).content)
  const betaReply = JSON.parse(runtime.messages(sBeta.id).messages.at(-1).content)

  assert.notEqual(alphaReply.pid, betaReply.pid, 'alpha and beta must run in separate Hermes child processes')
  assert.equal(alphaReply.hermesHome, f.profileDir('alpha'))
  assert.equal(betaReply.hermesHome, f.profileDir('beta'))
  assert.equal(alphaReply.profileMarker, 'alpha')
  assert.equal(betaReply.profileMarker, 'beta')
  assert.equal(alphaReply.mcpTag, 'alpha-global-mcp')
  assert.equal(betaReply.mcpTag, 'beta-global-mcp')
  assert.equal(alphaReply.currentModelId, 'alpha-m2')
  assert.equal(betaReply.currentModelId, 'beta-m2')
  assert.equal(alphaReply.currentEffort, 'high')
  assert.equal(betaReply.currentEffort, 'xhigh')

  // Exactly 1 session/new per profile, 0 for default so far
  const logBeforeDefault = f.readLog()
  assert.equal(logBeforeDefault.filter(e => e.method === 'session/new' && e.profileMarker === 'alpha').length, 1)
  assert.equal(logBeforeDefault.filter(e => e.method === 'session/new' && e.profileMarker === 'beta').length, 1)
  assert.equal(logBeforeDefault.filter(e => e.profileMarker === 'root-default').length, 0)

  // Second turn on alpha reuses the same ACP session (no extra empty session/new)
  const rAlpha2 = await runtime.run(sAlpha.id, 'second turn alpha', { wait: true })
  assert.equal(rAlpha2.status, 'completed')
  assert.equal(f.readLog().filter(e => e.method === 'session/new' && e.profileMarker === 'alpha').length, 1)

  // Default (empty profile) runs in its own inherited root process, unaffected by alpha/beta
  const rDef = await runtime.run(sDefault.id, 'ping default', { wait: true })
  assert.equal(rDef.status, 'completed')
  const defReply = JSON.parse(runtime.messages(sDefault.id).messages.at(-1).content)
  assert.equal(defReply.hermesHome, f.hermes)
  assert.equal(defReply.profileMarker, 'root-default')
  assert.equal(defReply.mcpTag, 'global-root-mcp')
  assert.equal(defReply.currentModelId, 'root-m1')
  assert.notEqual(defReply.pid, alphaReply.pid)
  assert.notEqual(defReply.pid, betaReply.pid)

  // Session model views stay isolated per profile
  assert.equal(adapter.getSessionModel(sAlpha.id).currentModelId, 'alpha-m2')
  assert.equal(adapter.getSessionModel(sBeta.id).currentModelId, 'beta-m2')
  assert.equal(adapter.getSessionModel(sDefault.id).currentModelId, 'root-m1')
  assert.deepEqual(adapter.models.map(m => m.id), ['root-m1', 'root-m2'])

  // Restart runtime + adapter on the same dataDir: persisted model_config_json keeps alpha bound to profile 'alpha'
  runtime.close()
  await adapter.dispose()

  const adapter2 = makeAdapter()
  const runtime2 = createSessionRuntime({
    dataDir,
    adapters: new Map([['hermes', adapter2]]),
    defaultAgent: 'hermes',
    defaultCwd: f.dir,
    log: quiet,
  })
  t.after(async () => {
    runtime2.close()
    await adapter2.dispose()
  })
  assert.equal(runtime2.getSessionModelConfig(sAlpha.id)?.profile, 'alpha')
  const rAlphaAfterRestart = await runtime2.run(sAlpha.id, 'after restart', { wait: true })
  assert.equal(rAlphaAfterRestart.status, 'completed')
  const afterRestartReply = JSON.parse(runtime2.messages(sAlpha.id).messages.at(-1).content)
  assert.equal(afterRestartReply.hermesHome, f.profileDir('alpha'))
  assert.equal(afterRestartReply.profileMarker, 'alpha')
  assert.equal(afterRestartReply.currentModelId, 'alpha-m2')
})

test('#141c: orchestrator 端到端 — 切换 Hermes profile 时不复用旧会话（topic/set-topic-model/executor/build/resume），非 hermes harness 不受影响', async t => {
  const f = makeHermesTree(t, { profiles: { alpha: {}, beta: {} } })
  const dataDir = join(f.dir, 'orch-data')
  const workDir = join(f.dir, 'work')
  mkdirSync(workDir, { recursive: true })

  const hermesAdapter = createHermesAcpAdapter({
    log: quiet,
    cwd: workDir,
    command: process.execPath,
    args: [FAKE_HERMES_ACP],
    env: { HERMES_HOME: f.hermes, FAKE_HERMES_LOG: f.logFile },
  })
  const codexCalls = []
  const codexManifest = createHarnessRegistry().get('codex-acp')
  const codexAdapter = createAcpAdapter({
    manifest: codexManifest,
    cwd: workDir,
    log: quiet,
    clientFactory: opts => {
      codexCalls.push(opts)
      let n = 0
      return {
        running: true,
        async start() {},
        async initialize() { return { agentInfo: { name: 'codex', version: '1.0' }, agentCapabilities: {} } },
        async request(method) {
          if (method === 'session/new') return { sessionId: `codex-${++n}` }
          return { stopReason: 'end_turn' }
        },
        notify() {},
        async dispose() {},
      }
    },
  })

  const adapters = new Map([['hermes', hermesAdapter], ['codex', codexAdapter]])
  let core
  const runtime = createSessionRuntime({
    dataDir,
    adapters,
    defaultAgent: 'hermes',
    defaultCwd: workDir,
    log: quiet,
    emitPluginEvent: (type, data) => core?.handleRuntimeEvent?.({ type, data }),
  })
  const registry = createHarnessRegistry()
  core = createCoreEngine({
    dataDir,
    workspaceDir: workDir,
    runtime,
    registry,
    adapters,
    defaultHarness: 'hermes-acp',
    harnessAutoProbe: false,
    drainOnStartup: false,
    schedulePollMs: 0,
    log: quiet,
  })
  t.after(async () => {
    await core.dispose()
    runtime.close()
    await hermesAdapter.dispose()
    await codexAdapter.dispose()
  })

  // Configure Chief with two hermes-acp routes using different profiles (alpha -> beta)
  const chief = core.db.getAgent('agent-chief')
  core.db.saveAgent({
    ...chief,
    harness: 'hermes-acp',
    profile: 'alpha',
    modelConfigs: [
      { id: 'cfg-alpha', label: 'Alpha', harness: 'hermes-acp', authMode: 'native', profile: 'alpha', model: 'alpha-m1', effort: 'low' },
      { id: 'cfg-beta', label: 'Beta', harness: 'hermes-acp', authMode: 'native', profile: 'beta', model: 'beta-m1', effort: 'xhigh' },
    ],
  })

  const waitAssistant = sid => waitFor(
    () => (!runtime.isRunning(sid) ? runtime.messages(sid).messages.findLast(m => m.role === 'assistant') || null : null),
    5000,
    `assistant reply on ${sid}`,
  )

  const topic = core.db.createTopic({ title: 'Profile switch topic', chiefAgentId: 'agent-chief' })
  const turn1 = await core.orchestrator.sendTopicMessage({ topicId: topic.id, content: 'hello alpha' })
  const msg1 = await waitAssistant(turn1.sessionId)
  const r1 = JSON.parse(msg1.content)
  assert.equal(r1.hermesHome, f.profileDir('alpha'))

  // Switch topic model to cfg-beta (different Hermes profile): freshSessionNext=true, sessionPreset=false
  const switched = await core.dispatchRpc('set-topic-model', { topicId: topic.id, configId: 'cfg-beta' })
  assert.equal(switched.freshSessionNext, true)
  assert.equal(switched.sessionPreset, false)
  assert.equal(runtime.getSessionModelConfig(turn1.sessionId)?.profile, 'alpha', 'old session keeps its original profile')

  const turn2 = await core.orchestrator.sendTopicMessage({ topicId: topic.id, content: 'hello beta' })
  assert.notEqual(turn2.sessionId, turn1.sessionId, 'changing Hermes profile must open a fresh session')
  const msg2 = await waitAssistant(turn2.sessionId)
  const r2 = JSON.parse(msg2.content)
  assert.equal(r2.hermesHome, f.profileDir('beta'))
  assert.notEqual(r2.pid, r1.pid)

  // Topic executor with profile='alpha' -> edit profile to 'beta' -> opens fresh session in 'beta'
  const execAgent = core.db.saveAgent({
    id: 'agent-k141-exec',
    name: 'Exec Agent',
    role: 'builder',
    harness: 'hermes-acp',
    authMode: 'native',
    profile: 'alpha',
    modelConfigs: [{ id: 'cfg-e', harness: 'hermes-acp', authMode: 'native', profile: 'alpha', model: 'alpha-m1' }],
  })
  const execTopic = core.db.createTopic({ title: 'Executor profile topic', chiefAgentId: 'agent-chief' })
  await core.dispatchRpc('set-topic-executor', { topicId: execTopic.id, agentId: execAgent.id })
  const ex1 = await core.orchestrator.sendTopicMessage({ topicId: execTopic.id, content: 'exec alpha' })
  assert.equal(JSON.parse((await waitAssistant(ex1.sessionId)).content).hermesHome, f.profileDir('alpha'))

  core.db.saveAgent({
    ...core.db.getAgent(execAgent.id),
    profile: 'beta',
    modelConfigs: [{ id: 'cfg-e', harness: 'hermes-acp', authMode: 'native', profile: 'beta', model: 'beta-m1' }],
  })
  const ex2 = await core.orchestrator.sendTopicMessage({ topicId: execTopic.id, content: 'exec beta' })
  assert.notEqual(ex2.sessionId, ex1.sessionId, 'changing executor Hermes profile must open a fresh session')
  assert.equal(JSON.parse((await waitAssistant(ex2.sessionId)).content).hermesHome, f.profileDir('beta'))

  // Card build + resume (messageTodo): changing builder profile forces a fresh session in the new profile
  const cardBuilder = core.db.saveAgent({
    id: 'agent-k141-card-builder',
    name: 'Card Builder',
    role: 'builder',
    harness: 'hermes-acp',
    authMode: 'native',
    profile: 'alpha',
    modelConfigs: [{ id: 'cfg-cb', harness: 'hermes-acp', authMode: 'native', profile: 'alpha', model: '' }],
  })
  const proj = core.db.createProject({ name: 'Profile Proj', repoPath: workDir, autoDispatch: false })
  const todo = core.db.createTodo({
    projectId: proj.id,
    title: 'Research profile isolation',
    kind: 'research',
    agentId: cardBuilder.id,
    phase: 'todo',
  })
  const built1 = await core.orchestrator.startBuild({ todoId: todo.id, agentId: cardBuilder.id })
  const buildSid1 = built1.sessionId || core.db.getTodo(todo.id).sessionId
  assert.equal(JSON.parse((await waitAssistant(buildSid1)).content).hermesHome, f.profileDir('alpha'))

  // Updating profile via saveAgent / configure_agent without passing modelConfigs syncs primary route profile too
  const updatedViaProfileOnly = core.db.saveAgent({ id: cardBuilder.id, profile: 'beta' })
  assert.equal(updatedViaProfileOnly.profile, 'beta')
  assert.equal(updatedViaProfileOnly.modelConfigs[0].profile, 'beta')
  const resumed = await core.orchestrator.messageTodo({ todoId: todo.id, note: 'continue in beta' })
  const buildSid2 = resumed.sessionId || core.db.getTodo(todo.id).sessionId
  assert.notEqual(buildSid2, buildSid1, 'resuming card after profile change must open a fresh session')
  assert.equal(JSON.parse((await waitAssistant(buildSid2)).content).hermesHome, f.profileDir('beta'))

  // Non-Hermes harness (codex-acp) with a non-empty profile is unaffected and never rejects as HERMES_PROFILE_INVALID
  const codexSid = runtime.createSession({
    title: 'Codex with profile',
    agent: 'codex',
    cwd: workDir,
    modelConfig: { id: 'cfg-codex', harness: 'codex-acp', profile: 'nonexistent-for-hermes' },
  }).id
  const codexRun = await runtime.run(codexSid, 'hello codex', { wait: true })
  assert.equal(codexRun.status, 'completed')
  assert.equal(codexCalls.length, 1)
  assert.equal(Object.hasOwn(codexCalls[0].env, 'HERMES_HOME'), false)
})

test('#141d: #127 共享档位按 profile 隔离不串扰，#229 升级后各 profile 进程立即换新、既有会话在新版上续接', async t => {
  const f = makeHermesTree(t, {
    profiles: { alpha: {}, beta: {} },
  })
  const { binPath, setVersion } = stubHermesBin(f.dir, '1.0.1')
  useEnv(t, { HERMES_HOME: f.hermes, INFINITE_CODE_HERMES_BIN: binPath })

  const manifest = hermesManifest({ command: binPath })
  const registry = { list: () => [manifest], get: id => (id === manifest.id ? manifest : null), byEngine: e => (e === 'hermes' ? manifest : null) }

  const events = []
  const spawnedByHome = new Map()
  const adapter = createAcpAdapter({
    manifest,
    cwd: f.dir,
    log: quiet,
    clientFactory: ({ command, env }) => {
      const version = hermesInstallVersion(command)
      const home = env?.HERMES_HOME || f.hermes
      const tag = home === f.profileDir('alpha') ? 'alpha' : (home === f.profileDir('beta') ? 'beta' : 'default')
      const entry = { tag, version, home, disposed: false, sessions: 0 }
      spawnedByHome.set(tag, [...(spawnedByHome.get(tag) || []), entry])
      events.push(`spawn:${tag}:${version}`)
      return {
        running: true,
        async start() {},
        async initialize() { return { agentInfo: { name: 'hermes-agent', version }, agentCapabilities: { sessionCapabilities: { close: {} } } } },
        async request(method) {
          if (method === 'session/new') {
            entry.sessions++
            const modelId = `${tag}-${version}`
            const efforts = tag === 'alpha' ? ['xhigh'] : (tag === 'beta' ? ['medium'] : ['low', 'high'])
            return {
              sessionId: `${tag}-${version}-${entry.sessions}`,
              models: { availableModels: [{ modelId }], currentModelId: modelId },
              configOptions: [{ id: 'reasoning_effort', category: 'thought_level', currentValue: efforts[0], options: efforts.map(v => ({ value: v, name: v })) }],
            }
          }
          if (method === 'session/close') return {}
          return { stopReason: 'end_turn' }
        },
        notify() {},
        async dispose() {
          entry.disposed = true
          events.push(`dispose:${tag}:${version}`)
        },
      }
    },
  })

  const dataDir = join(f.dir, 'k127-k137-data')
  const core = createCoreEngine({
    registry,
    dataDir,
    workspaceDir: f.dir,
    adapters: { hermes: adapter },
    harnessAutoProbe: false,
    drainOnStartup: false,
    schedulePollMs: 0,
    log: quiet,
  })
  t.after(async () => {
    await core.dispose()
    await adapter.dispose()
  })

  // Open sessions on default, alpha, and beta under v1.0.1
  await adapter.createSession({ sessionId: 'def-s', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: '' } })
  await adapter.createSession({ sessionId: 'alpha-s', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'alpha' } })
  await adapter.createSession({ sessionId: 'beta-s', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'beta' } })

  // #127 isolation: host default catalog must ONLY carry default's model & shared efforts ['low', 'high'],
  // never alpha's model or ['xhigh'] nor beta's model or ['medium']
  const cat = await core.dispatchRpc('get-model-catalog', { harness: 'hermes-acp' })
  assert.deepEqual(cat.models.map(m => [m.id, m.reasoningEfforts]), [['default-1.0.1', ['low', 'high']]])
  const cacheJson = JSON.parse(readFileSync(join(dataDir, 'model-catalog-cache.json'), 'utf8'))
  assert.deepEqual(cacheJson.hermesEfforts, { [hermesProfileId(f.hermes)]: ['low', 'high'] })

  // Discard beta-s so beta holds no session while default and alpha each hold an idle one
  await adapter.discardSession('beta-s')

  // #229 upgrade from 1.0.1 -> 1.0.2: every profile's process is replaced at once. A held session no longer keeps
  // the old installation alive (the #137 rule): an idle session has nothing on the wire and moves to the new one.
  setVersion('1.0.2')
  assert.equal(adapter.checkHermesInstall(), true)
  for (const tag of ['default', 'alpha', 'beta']) {
    while (!spawnedByHome.get(tag)[0].disposed) await new Promise(resolve => setImmediate(resolve))
    // Each was in use, so its new install is started right away (preflight), in its own profile home.
    while ((spawnedByHome.get(tag)[1]?.version || '') !== '1.0.2') await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(adapter.agentInfo.version, '1.0.2')

  // The alpha session goes on: its next prompt restores it on 1.0.2. The replaced process gets no further call.
  assert.equal((await adapter.prompt('alpha-s', 'still alive')).stopReason, 'end_turn')
  assert.deepEqual(spawnedByHome.get('alpha').map(e => [e.version, e.sessions]), [['1.0.1', 1], ['1.0.2', 1]])

  // New sessions on beta and default run on 1.0.2, each in its own profile
  await adapter.createSession({ sessionId: 'beta-s2', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'beta' } })
  assert.deepEqual(spawnedByHome.get('beta').map(e => [e.version, e.sessions]), [['1.0.1', 1], ['1.0.2', 1]])
  await adapter.createSession({ sessionId: 'def-s', cwd: f.dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: '' } })
  assert.deepEqual(spawnedByHome.get('default').map(e => [e.version, e.sessions]), [['1.0.1', 1], ['1.0.2', 1]])

  // One process per profile and installation, none started twice
  assert.deepEqual(events.filter(e => e.startsWith('spawn:')).sort(), [
    'spawn:alpha:1.0.1', 'spawn:alpha:1.0.2', 'spawn:beta:1.0.1', 'spawn:beta:1.0.2', 'spawn:default:1.0.1', 'spawn:default:1.0.2',
  ])
  assert.deepEqual(events.filter(e => e.startsWith('dispose:')).sort(), ['dispose:alpha:1.0.1', 'dispose:beta:1.0.1', 'dispose:default:1.0.1'])
})

test('#141f: 命名 profile 无模型清单时不回退读取 defaultAdapter.models，同时默认 profile 同进程上下文窗口推断不退化', async t => {
  useEnv(t, { HERMES_HOME: undefined })
  const f = makeHermesTree(t, { profiles: { beta: {} } })
  const dataDir = join(f.dir, 'models-fallback-data')

  let defaultNewCount = 0
  const adapter = createHermesAcpAdapter({
    log: quiet,
    cwd: f.dir,
    command: '/opt/hermes',
    env: { HERMES_HOME: f.hermes },
    clientFactory: ({ env }) => {
      const isBeta = env?.HERMES_HOME === f.profileDir('beta')
      let seq = 0
      return {
        running: true,
        async start() {},
        async initialize() { return { agentInfo: { name: 'hermes-agent', version: '1.0.4' }, agentCapabilities: {} } },
        async request(method) {
          if (method === 'session/new') {
            seq++
            if (isBeta) {
              // Beta profile returns no models list and no contextWindow metadata.
              return { sessionId: `beta-acp-${seq}`, models: { currentModelId: 'shared-m', availableModels: [] } }
            }
            defaultNewCount++
            if (defaultNewCount === 1) {
              // First default session opens before the process advertises any models.
              return { sessionId: `def-acp-${seq}`, models: { currentModelId: 'shared-m', availableModels: [] } }
            }
            // Second default session advertises shared-m with a 200K context window.
            return {
              sessionId: `def-acp-${seq}`,
              models: {
                currentModelId: 'shared-m',
                availableModels: [{ modelId: 'shared-m', name: 'Shared 200K', _meta: { totalContextTokens: 200000 } }],
              },
            }
          }
          return { stopReason: 'end_turn' }
        },
        notify() {},
        async dispose() {},
      }
    },
  })

  const modelEvents = []
  const runtime = createSessionRuntime({
    dataDir,
    adapters: new Map([['hermes', adapter]]),
    defaultAgent: 'hermes',
    defaultCwd: f.dir,
    log: quiet,
    emitPluginEvent: (type, data) => {
      if (type === 'chat.model.applied') modelEvents.push(data)
    },
  })
  t.after(async () => {
    runtime.close()
    await adapter.dispose()
  })

  // 1) Open an early default session (empty models), then a second default session that populates defaultAdapter.models (200K)
  const sDefEarly = runtime.createSession({
    title: 'Default early',
    agent: 'hermes',
    cwd: f.dir,
    modelConfig: { id: 'cfg-def-1', harness: 'hermes-acp', profile: '', model: '' },
  })
  assert.equal((await runtime.run(sDefEarly.id, 'early turn', { wait: true })).status, 'completed')

  const sDefLate = runtime.createSession({
    title: 'Default late',
    agent: 'hermes',
    cwd: f.dir,
    modelConfig: { id: 'cfg-def-2', harness: 'hermes-acp', profile: '', model: '' },
  })
  assert.equal((await runtime.run(sDefLate.id, 'late turn', { wait: true })).status, 'completed')
  assert.equal(adapter.models.find(m => m.id === 'shared-m')?.contextWindow, 200000)

  // 2) Named profile 'beta' has NO models of its own: must NOT fall back to defaultAdapter.models (200K)
  modelEvents.length = 0
  const sBeta = runtime.createSession({
    title: 'Beta empty models',
    agent: 'hermes',
    cwd: f.dir,
    modelConfig: { id: 'cfg-beta', harness: 'hermes-acp', profile: 'beta', model: '' },
  })
  assert.equal((await runtime.run(sBeta.id, 'beta turn', { wait: true })).status, 'completed')
  assert.equal(runtime.getSessionModelState(sBeta.id)?.contextWindow, null, 'beta profile must not inherit default profile contextWindow')
  const betaEvent = modelEvents.findLast(ev => ev.session_id === sBeta.id)
  assert.equal(betaEvent?.model_windows, undefined, 'beta profile must not leak defaultAdapter model_windows')

  // 3) Earlier default session in the same defaultAdapter still infers 200K from its own adapter's lastModels
  modelEvents.length = 0
  assert.equal((await runtime.run(sDefEarly.id, 'early follow-up', { wait: true })).status, 'completed')
  assert.equal(runtime.getSessionModelState(sDefEarly.id)?.contextWindow, 200000, 'default profile keeps same-adapter contextWindow inference')
  const defEvent = modelEvents.findLast(ev => ev.session_id === sDefEarly.id)
  assert.equal(defEvent?.model_windows?.['shared-m'], 200000)
})

test('#141e: 设置/Agent 配置处对 hermes-acp profile 生效提供完整中英文说明与错误建议', () => {
  assert.match(zh['agents.hermesProfileHint'], /Hermes profile/)
  assert.match(en['agents.hermesProfileHint'], /Hermes profile/)
  assert.match(zh['agents.profileOnlyHermesHint'], /hermes-acp/)
  assert.match(en['agents.profileOnlyHermesHint'], /hermes-acp/)
  assert.match(zh['remedy.HERMES_PROFILE_INVALID'], /Hermes profile/)
  assert.match(en['remedy.HERMES_PROFILE_INVALID'], /Hermes profile/)
  const src = readFileSync(AGENTS_VIEW_SRC, 'utf8')
  assert.match(src, /translate\('agents\.hermesProfileHint'\)/)
  assert.match(src, /translate\('agents\.profileOnlyHermesHint'\)/)
  assert.match(src, /agent-profile-input-/)
  assert.match(src, /agent-profile-hint-/)
})

renderTest('#141e 真渲染：Agent 配置页中英文明暗主题清晰显示 hermes-acp profile 隔离说明且无溢出', {
  skip: !CHROMIUM_BIN && 'no Chromium/Chrome installed',
  timeout: 120_000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k141-ui-')
  const shotDir = process.env.IC_K141_SHOT_DIR || ''
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    kernel = startKernel({ repo: REPO_ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(`${kernel.base}/api/system/info`)).ok, 'kernel ready')
    await rpc(kernel.base, 'save-settings', { onboardingCompleted: true })
    await rpc(kernel.base, 'save-agent', {
      id: 'agent-k141-hermes',
      name: 'Hermes Isolated',
      role: 'builder',
      harness: 'hermes-acp',
      authMode: 'native',
      profile: 'work',
      modelConfigs: [{ id: 'cfg-h', harness: 'hermes-acp', authMode: 'native', profile: 'work', model: '', effort: '' }],
    })
    await rpc(kernel.base, 'save-agent', {
      id: 'agent-k141-codex',
      name: 'Codex Worker',
      role: 'builder',
      harness: 'codex-acp',
      authMode: 'native',
      profile: 'ignored',
      modelConfigs: [{ id: 'cfg-c', harness: 'codex-acp', authMode: 'native', profile: 'ignored', model: '', effort: '' }],
    })

    browser = await launchChromium({ binary: CHROMIUM_BIN, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Runtime.enable')
    const pageErrors = []
    page.ws?.addEventListener?.('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data))
        if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params?.exceptionDetails?.text || 'exception')
      } catch {}
    })

    const combos = [
      ['zh', 'light', 1440, 900, zh['agents.hermesProfileHint'], zh['agents.profileOnlyHermesHint']],
      ['en', 'dark', 1440, 900, en['agents.hermesProfileHint'], en['agents.profileOnlyHermesHint']],
      ['zh', 'light', 390, 844, zh['agents.hermesProfileHint'], zh['agents.profileOnlyHermesHint']],
    ]
    for (const [locale, theme, width, height, expectedHermes, expectedOther] of combos) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: width <= 860 ? 2 : 1, mobile: width <= 860 })
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
      await waitFor(() => evaluate(`Boolean(document.querySelector('header.ic-topbar'))`), 'topbar ready')
      await evaluate(`localStorage.setItem('infinite-code:locale', ${JSON.stringify(locale)}); true`)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
      await waitFor(() => evaluate(`Boolean(document.querySelector('header.ic-topbar')) && document.documentElement.lang.startsWith(${JSON.stringify(locale)})`), `locale ${locale} ready`)

      if (width <= 860) await openPhonePage({ evaluate, wait: expr => waitFor(() => evaluate(expr), expr) }, 'agents')
      else {
        await waitFor(() => evaluate(`(() => {
          const btns = [...document.querySelectorAll('.ic-rail-btn')]
          const target = btns.find(b => /Agent|团队/i.test(b.getAttribute('aria-label') || b.textContent || ''))
          if (!target) return false
          target.click()
          return true
        })()`), 'open agents view')
      }
      await waitFor(() => evaluate(`document.body.textContent.includes('Hermes Isolated')`), 'agents view loaded')

      await evaluate(`(() => {
        const items = [...document.querySelectorAll('button, .ic-agent-item, [role="button"]')]
        items.find(el => el.textContent && el.textContent.includes('Hermes Isolated'))?.click()
      })()`)
      await waitFor(() => evaluate(`Boolean(document.querySelector('[data-testid="agent-profile-hint-0"]'))`), 'hermes profile hint visible')

      const hermesDom = await evaluate(`(() => {
        const input = document.querySelector('[data-testid="agent-profile-input-0"]')
        const hint = document.querySelector('[data-testid="agent-profile-hint-0"]')
        hint?.scrollIntoView({ block: 'center', inline: 'nearest' })
        const r = hint?.getBoundingClientRect()
        return {
          value: input?.value || '',
          hint: hint?.textContent?.trim() || '',
          hintVisible: Boolean(r && r.width > 40 && r.height >= 12),
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        }
      })()`)
      assert.equal(hermesDom.value, 'work', `${locale}/${theme}/${width} hermes profile value`)
      assert.equal(hermesDom.hint, expectedHermes, `${locale}/${theme}/${width} hermes profile hint`)
      assert.equal(hermesDom.hintVisible, true, `${locale}/${theme}/${width} hermes hint rendered`)
      assert.equal(hermesDom.overflowX, false, `${locale}/${theme}/${width} no horizontal overflow`)

      if (shotDir) {
        mkdirSync(shotDir, { recursive: true })
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(shotDir, `k141-hermes-${locale}-${theme}-${width}.png`), Buffer.from(data, 'base64'))
      }

      if (width > 860) {
        // Return from detail view to overview before selecting the non-Hermes agent
        await evaluate(`document.querySelector('.ic-settings-crumb-link')?.click(); true`)
        await waitFor(() => evaluate(`document.body.textContent.includes('Codex Worker') && !document.querySelector('[data-testid="agent-profile-hint-0"]')`), 'returned to agents overview')
        await evaluate(`(() => {
          const items = [...document.querySelectorAll('button, .ic-agent-item, [role="button"]')]
          items.find(el => el.textContent && el.textContent.includes('Codex Worker'))?.click()
        })()`)
        await waitFor(async () => (await evaluate(`document.querySelector('[data-testid="agent-profile-hint-0"]')?.textContent?.trim() || ''`)) === expectedOther, 'non-hermes hint visible')
      }
    }
    assert.deepEqual(pageErrors, [], 'zero uncaught exceptions in Chromium')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
