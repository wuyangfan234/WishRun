#!/usr/bin/env node
// End-to-end card smoke: project → topic → card → start_build → gate → independent review → merge, on a
// throwaway demo repo. Real ACP harness sessions do the work through the standalone core engine; nothing of the
// host repo is touched.
//
// Usage:
//   node scripts/smoke-card.mjs [--harness <id|engine>] [--reviewer-harness <id|engine>]
//                               [--timeout 1800] [--autopilot] [--keep] [--evidence-dir <dir>]
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createCoreEngine, MCP_SERVER_NAME } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createStreamJsonAdapter } from '../src/harness/stream-json/adapter.mjs'
import { createPiRpcAdapter } from '../src/harness/pi-rpc/adapter.mjs'
import { createHermesAcpAdapter } from '../src/adapters/hermes-acp.mjs'
import { META_KEY } from '../src/harness/manifest.mjs'
import { createHarnessAdapters, createHarnessRegistry, createProtocolAdapterBuilder, engineOf } from '../src/harness/registry.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { makeRegisteredTemp, unregisterTemp } from '../src/shared/temp-registry.mjs'
import { createLogger } from '../src/shared/logger.mjs'
import { RUN_TIMEOUT_MS } from '../src/shared/limits.mjs'
import { KERNEL_HOME, STUDIO_PLUGINS_ROOT, isInsideStudioPlugins } from '../src/config.mjs'
import { compileRedactPatterns, redactText } from '../src/shared/redact.mjs'
import { flushAndExit } from '../src/cli/exit.mjs'

export const USAGE = [
  'Usage: node scripts/smoke-card.mjs [options]',
  '',
  'Options:',
  '  --harness <id|engine>           Target builder harness id or engine (default: hermes-acp)',
  '  --reviewer-harness <id|engine>  Reviewer harness id or engine (default: hermes-acp)',
  '  --autopilot                     Send one Chief message and let it manage the entire card',
  '  --timeout <seconds>             End-to-end timeout in seconds (default: 1800)',
  '  --evidence-dir <dir>            Write redacted run evidence into this directory',
  '  --keep                          Keep temporary dataDir and demo repo after exit',
  '  -h, --help                      Show this help and exit',
].join('\n')

const SECRET_ENV_KEYS = Object.freeze([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'K6_MODEL_KEY',
  'OPENAI_BASE_URL',
  'ANTHROPIC_BASE_URL',
])

const escapeRegex = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function parseSmokeArgs(argv = process.argv.slice(2)) {
  const out = {
    help: false,
    keep: false,
    autopilot: false,
    timeoutSec: 1800,
    evidenceDir: null,
    harness: 'hermes-acp',
    reviewerHarness: 'hermes-acp',
  }
  const valueOf = (i, flag) => {
    const v = argv[i + 1]
    if (v === undefined || v === '' || v.startsWith('--')) {
      throw new Error(`${flag} requires a value`)
    }
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    if (a === '--autopilot') { out.autopilot = true; continue }
    if (a === '--keep') { out.keep = true; continue }
    if (a === '--harness') { out.harness = valueOf(i, a); i++; continue }
    if (a === '--reviewer-harness') { out.reviewerHarness = valueOf(i, a); i++; continue }
    if (a === '--timeout') {
      const raw = valueOf(i, a)
      i++
      const n = Number(raw)
      if (!Number.isFinite(n) || n <= 0) throw new Error(`--timeout must be a positive number, got ${JSON.stringify(raw)}`)
      out.timeoutSec = n
      continue
    }
    if (a === '--evidence-dir') { out.evidenceDir = valueOf(i, a); i++; continue }
    throw new Error(`unknown argument: ${a}`)
  }
  return { ...out, timeoutMs: out.timeoutSec * 1000 }
}

export function resolveSmokeHarnesses(registry, { harness = 'hermes-acp', reviewerHarness = 'hermes-acp' } = {}) {
  const available = registry.list().map(m => `${m.id}(${engineOf(m)})`).join(', ') || '(none)'
  const lookup = (arg, flag) => {
    const m = registry.get(arg) || registry.byEngine(arg)
    if (!m) {
      throw new Error(`unregistered ${flag} ${JSON.stringify(arg)}; available harnesses: ${available}`)
    }
    return m
  }
  const targetManifest = lookup(harness, '--harness')
  const reviewerManifest = lookup(reviewerHarness, '--reviewer-harness')
  return {
    targetManifest,
    reviewerManifest,
    targetEngine: engineOf(targetManifest),
    reviewerEngine: engineOf(reviewerManifest),
  }
}

export function buildLockAgentInput(agent, harnessOrEngine) {
  const raw = String(harnessOrEngine || 'hermes-acp').trim()
  const harness = /-(?:acp|cli)$/.test(raw) ? raw : (raw === 'claude-code' ? 'claude-acp' : `${raw}-acp`)
  const authMode = 'native'
  const effort = agent?.effort || agent?.reasoningEffort || 'high'
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    harness,
    authMode,
    profile: '',
    provider: '',
    model: '',
    effort,
    sandbox: agent.role === 'reviewer' ? 'read-only' : 'workspace-write',
    autoFallback: false,
    modelConfigs: [
      {
        id: 'cfg-primary',
        label: '首选配置',
        harness,
        authMode,
        profile: '',
        provider: '',
        model: '',
        effort,
      },
    ],
  }
}

export function collectEnvSecretPatterns(env = process.env) {
  const seen = new Set()
  const patterns = []
  const addLiteral = s => {
    const val = String(s || '').trim()
    if (val.length < 6 || seen.has(val)) return
    seen.add(val)
    patterns.push(new RegExp(escapeRegex(val), 'g'))
  }
  for (const key of SECRET_ENV_KEYS) {
    const val = String(env?.[key] || '').trim()
    if (!val) continue
    addLiteral(val)
    if (key.endsWith('_BASE_URL')) {
      try {
        const u = new URL(val)
        if (u.origin && u.origin !== 'null') addLiteral(u.origin)
        if (u.host) addLiteral(u.host)
      } catch {}
    }
  }
  return patterns
}

export function buildEvidenceRedactor(manifests = [], env = process.env) {
  const extra = []
  const seen = new Set()
  for (const m of manifests) {
    const rules = m?._meta?.[META_KEY]?.redact
    if (!Array.isArray(rules) || !rules.length) continue
    for (const re of compileRedactPatterns(rules)) {
      const k = `${re.source}/${re.flags}`
      if (seen.has(k)) continue
      seen.add(k)
      extra.push(re)
    }
  }
  for (const re of collectEnvSecretPatterns(env)) {
    const k = `${re.source}/${re.flags}`
    if (seen.has(k)) continue
    seen.add(k)
    extra.push(re)
  }
  return text => redactText(String(text ?? ''), extra)
}

export function parseMcpCalls(jsonl) {
  if (!jsonl) return []
  return String(jsonl)
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => {
      try { return JSON.parse(line) } catch { return null }
    })
    .filter(Boolean)
}

export function evaluateCardResult({ final, sessions = [], mcpCalls = [], targetEngine, reviewerEngine, greetOnMain = '' }) {
  const buildSessionId = final?.todo?.sessionId || final?.row?.session_id || final?.row?.build_session_id || ''
  const reviewSessionId = final?.todo?.reviewSessionId || final?.row?.review_session_id || ''
  const buildSession = sessions.find(s => s.id === buildSessionId) || null
  const reviewSession = sessions.find(s => s.id === reviewSessionId) || null
  const buildSessionAgent = buildSession?.agent || ''
  const reviewSessionAgent = reviewSession?.agent || ''
  const buildMcpTools = mcpCalls
    .filter(c => c.sessionId === buildSessionId && c.ok !== false && typeof c.tool === 'string')
    .map(c => c.tool)
  const reviewMcpTools = mcpCalls
    .filter(c => c.sessionId === reviewSessionId && c.ok !== false && typeof c.tool === 'string')
    .map(c => c.tool)
  const greetHasGreet = /export function greet\(name\)/.test(greetOnMain)
  const phase = final?.todo?.phase || final?.row?.phase || ''
  const mergedSha = final?.todo?.mergeCommitSha || ''
  const gate = final?.todo?.testGate
  const review = final?.todo?.review

  const assertions = {
    phaseDone: phase === 'done' && Boolean(mergedSha) && mergedSha === final?.mainSha,
    gatePassed: gate?.executed === true && gate.exitCode === 0 && Boolean(gate.headSha) && gate.headSha === final.todo.reviewSha,
    reviewApproved: review?.verdict === 'APPROVED' && Boolean(review.headSha) && review.headSha === final?.todo?.reviewSha,
    buildSessionAgentMatched: Boolean(buildSessionId) && buildSessionAgent === targetEngine,
    reviewSessionAgentMatched: Boolean(reviewSessionId) && reviewSessionAgent === reviewerEngine,
    buildCalledManageMemory: Boolean(buildSessionId) && buildMcpTools.includes('manage_memory'),
    reviewCalledListMemories: Boolean(reviewSessionId) && reviewMcpTools.includes('list_memories'),
    greetHasGreet,
  }
  if (final?.chiefSessionId) {
    const chiefTools = mcpCalls
      .filter(c => c.sessionId === final.chiefSessionId && c.ok === true)
      .map(c => c.tool)
    assertions.chiefDispatched = ['create_todo', 'run_build', 'run_review', 'merge_build'].every(tool => chiefTools.includes(tool))
    assertions.singleCard = final.cardCount === 1 && chiefTools.filter(tool => tool === 'create_todo').length === 1
  }
  const ok = Object.values(assertions).every(Boolean)
  return {
    buildSessionId,
    reviewSessionId,
    buildSessionAgent,
    reviewSessionAgent,
    buildMcpTools,
    reviewMcpTools,
    greetHasGreet,
    assertions,
    ok,
  }
}

export const SMOKE_CARD_SPEC = [
  '在 greet.js 中新增导出函数 `greet(name)`，返回 `` `Hello, ${name}!` ``（保留现有的 `hello()`）。',
  '在 greet.test.mjs 中补充对 `greet("world")` 的单元测试，并确认 `node --test` 全绿。',
  '提交改动到当前分支（不要 push，不要改其它无关文件）。',
  '',
  '【MCP 身份自检（必须按原文执行）】',
  '执行者：改完代码、跑通 node --test 之后，调用一次 infinite-code MCP 服务的 `manage_memory` 工具，参数：',
  '  action="create", scope="project", category="pitfall", title="greet.js 验收约定", content="greet(name) 必须保留已有 hello() 导出并使用 node --test 校验"（附带本轮分配的 memory_token）。',
  '审查者：给结论前调用一次 infinite-code MCP 服务的 `list_memories` 工具（参数 status="pending"），核对执行者写下的那条待审记忆，并在审查报告里贴出该工具的原样返回。',
].join('\n')

export async function runSmokeCard(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseSmokeArgs(argv)
  } catch (err) {
    console.error(`[card] ${err.message}\n\n${USAGE}`)
    return 2
  }
  if (args.help) {
    console.log(USAGE)
    return 0
  }

  const log = createLogger({ prefix: 'card' })
  if (isInsideStudioPlugins(tmpdir())) {
    console.error(`refusing to run: TMPDIR ${tmpdir()} is inside ${STUDIO_PLUGINS_ROOT}`)
    return 2
  }

  const harnesses = createHarnessRegistry({ log })
  let resolved
  try {
    resolved = resolveSmokeHarnesses(harnesses, {
      harness: args.harness,
      reviewerHarness: args.reviewerHarness,
    })
  } catch (err) {
    console.error(`[card] ${err.message}`)
    return 2
  }
  const { targetManifest, reviewerManifest, targetEngine, reviewerEngine } = resolved

  // #150: registered (this process as holder); --keep unregisters them: kept dirs are then only reported, never removed by name.
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  const dataDir = makeRegisteredTemp('infinite-code-card-', { worktree: repoDir })
  const workspaceRoot = makeRegisteredTemp('infinite-code-card-ws-', { worktree: repoDir })
  const demoRepo = join(workspaceRoot, 'demo-repo')
  const frameLog = join(KERNEL_HOME, 'logs', 'card-acp-frames.jsonl')
  const callLog = join(KERNEL_HOME, 'logs', 'card-mcp-calls.jsonl')
  const sizeOf = p => (existsSync(p) ? statSync(p).size : 0)
  const frameLogStart = sizeOf(frameLog)
  const callLogStart = sizeOf(callLog)

  const git = (gitArgs, cwd = demoRepo) => execFileSync('git', gitArgs, { cwd, encoding: 'utf8' })

  function makeDemoRepo() {
    mkdirSync(demoRepo, { recursive: true })
    writeFileSync(join(demoRepo, 'package.json'), JSON.stringify({ name: 'demo-repo', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n')
    writeFileSync(join(demoRepo, 'greet.js'), 'export function hello() {\n  return "hello"\n}\n')
    writeFileSync(join(demoRepo, 'greet.test.mjs'), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { hello } from './greet.js'\n\ntest('hello', () => {\n  assert.equal(hello(), 'hello')\n})\n")
    git(['init', '-q', '-b', 'main'])
    git(['config', 'user.email', 'smoke@infinite-code.local'])
    git(['config', 'user.name', 'infinite-code smoke'])
    git(['add', '-A'])
    git(['commit', '-q', '-m', 'chore: demo repo baseline'])
  }

  let core = null
  let runtime = null
  const bridge = createMcpBridge({
    getTools: () => core?.tools || new Map(),
    makeRun: identity => ({ identity: { userId: 1, profile: 'default', ...identity }, signal: AbortSignal.timeout(RUN_TIMEOUT_MS) }),
    log,
    callLog,
    serverName: MCP_SERVER_NAME,
  })

  const usedIds = new Set([targetManifest.id, reviewerManifest.id])
  const adapters = createHarnessAdapters({
    registry: harnesses,
    log,
    build: m => {
      if (!usedIds.has(m.id)) return null
      const common = {
        cwd: workspaceRoot,
        permission: process.env.INFINITE_CODE_PERMISSION || undefined,
        mode: process.env.INFINITE_CODE_ACP_MODE || undefined,
        mcpListed: ({ sessionId, since, waitMs, signal }) => bridge.whenToolsListed(sessionId, since, waitMs, { signal }),
        log,
        frameLog,
      }
      if (m.id === 'hermes-acp') {
        return createHermesAcpAdapter({
          ...common,
          command: process.env.INFINITE_CODE_HERMES_BIN || m.launch?.command || 'hermes',
          args: m.launch?.args || ['acp', '--accept-hooks'],
        })
      }
      return createProtocolAdapterBuilder({
        acp: manifest => createAcpAdapter({ manifest, ...common }),
        'stream-json': manifest => createStreamJsonAdapter({ manifest, cwd: common.cwd, log, mcpListed: common.mcpListed, frameLog }),
        'pi-rpc': manifest => createPiRpcAdapter({ manifest, ...common }),
      })(m)
    },
  })

  const targetAdapter = adapters.get(targetEngine)
  const reviewerAdapter = adapters.get(reviewerEngine)
  let exitCode = 0
  const startedAt = Date.now()
  const phaseLog = []
  const driverActions = []
  let lastKey = ''

  function kernelRuns() {
    const file = join(dataDir, 'kernel.sqlite')
    if (!existsSync(file)) return { sessions: [], runs: [] }
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      return {
        sessions: db.prepare('SELECT * FROM sessions ORDER BY created_at').all(),
        runs: db.prepare('SELECT id, session_id, status, error, usage, started_at, ended_at FROM runs ORDER BY created_at').all(),
      }
    } finally { db.close() }
  }

  function sliceFrom(file, start) {
    if (!existsSync(file)) return ''
    return readFileSync(file).subarray(start).toString('utf8')
  }

  try {
    if (!targetAdapter) throw new Error(`adapter for target harness ${targetManifest.id} (${targetEngine}) failed to initialize`)
    if (!reviewerAdapter) throw new Error(`adapter for reviewer harness ${reviewerManifest.id} (${reviewerEngine}) failed to initialize`)

    makeDemoRepo()
    const baselineSha = git(['rev-parse', 'HEAD']).trim()
    log.info(`[card] demo repo at ${demoRepo} (${baselineSha.slice(0, 7)})`)

    const { port } = await bridge.listen(0, '127.0.0.1')
    const targetInfo = await targetAdapter.start()
    log.info(`[card] target harness ${targetManifest.id} (${targetEngine}): ${targetInfo.name} v${targetInfo.version}; MCP bridge :${port}`)
    if (reviewerAdapter !== targetAdapter) {
      const reviewerInfo = await reviewerAdapter.start()
      log.info(`[card] reviewer harness ${reviewerManifest.id} (${reviewerEngine}): ${reviewerInfo.name} v${reviewerInfo.version}`)
    }

    const mcpTokens = new Map()
    runtime = createSessionRuntime({
      dataDir,
      adapters,
      defaultAgent: targetEngine,
      log,
      defaultCwd: workspaceRoot,
      mcpServerName: MCP_SERVER_NAME,
      emitPluginEvent: (type, data) => { core?.handleRuntimeEvent?.({ type, data }) },
      mcpUrlFor: sid => {
        const key = String(sid)
        let tok = mcpTokens.get(key)
        if (!tok) {
          tok = bridge.issueToken({ sessionId: key, userId: 1, profile: 'default' })
          mcpTokens.set(key, tok)
        }
        return bridge.urlFor(tok)
      },
      onSessionRemoved: sid => { mcpTokens.delete(String(sid)); bridge.revokeSession(sid) },
    })

    core = createCoreEngine({
      dataDir,
      workspaceDir: workspaceRoot,
      runtime,
      bridge,
      registry: harnesses,
      adapters,
      defaultHarness: targetManifest.id,
      log,
      schedulePollMs: 0,
    })

    const rpc = (name, input) => core.dispatchRpc(name, input)
    const snapshot = async () => (await rpc('get-state', {})) || {}

    const initState = await snapshot()
    const builderAgent = (initState.agents || []).find(a => a.role === 'builder')
    const reviewerAgent = (initState.agents || []).find(a => a.role === 'reviewer')
    if (!builderAgent) throw new Error('default builder agent was not initialized')
    if (!reviewerAgent) throw new Error('default reviewer agent was not initialized')

    await rpc('save-agent', buildLockAgentInput(builderAgent, targetManifest.id))
    const lockedState = await rpc('save-agent', buildLockAgentInput(reviewerAgent, reviewerManifest.id))
    const lockedBuilder = (lockedState?.state?.agents || lockedState?.agents || []).find(a => a.id === builderAgent.id)
    const lockedReviewer = (lockedState?.state?.agents || lockedState?.agents || []).find(a => a.id === reviewerAgent.id)
    if (lockedBuilder?.harness !== targetManifest.id || lockedBuilder?.autoFallback !== false) {
      throw new Error(`failed to lock builder agent to ${targetManifest.id}`)
    }
    if (lockedReviewer?.harness !== reviewerManifest.id || lockedReviewer?.autoFallback !== false) {
      throw new Error(`failed to lock reviewer agent to ${reviewerManifest.id}`)
    }
    log.info(`[card] agents locked: builder=${builderAgent.id}(${targetManifest.id}) reviewer=${reviewerAgent.id}(${reviewerManifest.id})`)

    const projRes = await rpc('add-project', {
      name: 'demo-repo',
      displayName: 'Demo Repo',
      repoPath: demoRepo,
      defaultBranch: 'main',
      autoMergeAfterReview: false,
      testCommand: 'node --test',
    })
    const projectId = projRes?.project?.id
    if (!projectId) throw new Error('project was not registered')
    log.info(`[card] project ${projectId}`)

    const topicRes = await rpc('create-topic', { projectId, autopilot: args.autopilot, title: `Smoke (${targetManifest.id})` })
    const topicId = topicRes?.topic?.id
    if (!topicId) throw new Error('topic was not created')
    log.info(`[card] topic ${topicId}`)

    const deadline = Date.now() + args.timeoutMs
    let todoId = ''
    let chiefSessionId = ''
    if (args.autopilot) {
      const content = [
        '请为本项目创建一张代码卡，把下方完整规格原样放进卡片，安排执行者完成。请独立审查，测试和审查通过后合入本地 main，禁止推送。',
        SMOKE_CARD_SPEC,
      ].join('\n\n')
      await rpc('send-topic-message', { topicId, content })
      driverActions.push({ at: new Date().toISOString(), action: 'send-topic-message' })
      while (Date.now() < deadline) {
        const topic = core.db.getTopic(topicId)
        chiefSessionId = topic?.sessionId || ''
        todoId = core.db.listTodos({ projectId, topicId })[0]?.id || ''
        if (todoId || !topic?.running) break
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      if (!todoId || !chiefSessionId) throw new Error('Chief did not create a card for the topic')
    } else {
      const todoRes = await rpc('create-todo', { projectId, topicId, title: '给 greet.js 增加 greet(name)', kind: 'code', spec: SMOKE_CARD_SPEC })
      todoId = todoRes?.todo?.id
      if (!todoId) throw new Error('todo was not created')
      await rpc('todo-action', { todoId, action: 'start_build' })
      driverActions.push({ at: new Date().toISOString(), action: 'start_build' })
    }
    log.info(`[card] todo ${todoId}`)

    const act = async (action, note) => {
      driverActions.push({ at: new Date().toISOString(), action })
      log.info(`[card] driver → ${action}`)
      await rpc('todo-action', { todoId, action, ...(note ? { note } : {}) })
    }

    let reviewRequested = false
    let mergeRequested = false
    while (Date.now() < deadline) {
      const todo = core.db.getTodo(todoId)
      if (todo) {
        const verdict = String(todo.review?.verdict || 'none').toLowerCase()
        const key = `${todo.phase}|${verdict}`
        if (key !== lastKey) {
          lastKey = key
          phaseLog.push({ at: new Date().toISOString(), phase: todo.phase, reviewVerdict: verdict, reviewedSha: todo.review?.headSha || '' })
          log.info(`[card] phase=${todo.phase} verdict=${verdict}`)
        }
        if (['done', 'closed'].includes(todo.phase)) {
          if (!args.autopilot || !core.db.getTopic(topicId)?.running) break
        }
        if (todo.phase === 'failed') {
          log.warn(`[card] card entered failed phase (${todo.lastError || 'no error recorded'}); stopping`)
          exitCode = 4
          break
        }
        if (!args.autopilot && todo.phase === 'review' && verdict === 'none' && !reviewRequested) {
          reviewRequested = true
          await act('request_review')
        } else if (!args.autopilot && todo.phase === 'review' && verdict === 'approved' && !mergeRequested) {
          mergeRequested = true
          await act('approve_merge')
        } else if (!args.autopilot && todo.phase === 'review' && ['changes_requested', 'inconclusive', 'review_failed'].includes(verdict)) {
          log.warn(`[card] review ended without approval (${verdict}); stopping`)
          exitCode = 3
          break
        }
      }
      await new Promise(r => setTimeout(r, 3000))
    }

    if (args.autopilot && core.db.getTopic(topicId)?.running) throw new Error('Chief still running at smoke deadline')
    const finalTodo = core.db.getTodo(todoId)
    const kr = kernelRuns()
    const frameSlice = sliceFrom(frameLog, frameLogStart)
    const callSlice = sliceFrom(callLog, callLogStart)
    const mcpCalls = parseMcpCalls(callSlice)
    const mainLog = git(['log', '--oneline', '--graph', '-6', 'main'])
    const mainSha = git(['rev-parse', 'main']).trim()
    const greetOnMain = git(['show', 'main:greet.js'])
    const testOnMain = git(['show', 'main:greet.test.mjs'])

    const evalOut = evaluateCardResult({
      final: { todo: finalTodo, mainSha, chiefSessionId, cardCount: core.db.listTodos({ projectId, includeArchived: true }).length },
      sessions: kr.sessions,
      mcpCalls,
      targetEngine,
      reviewerEngine,
      greetOnMain,
    })

    const result = {
      ok: evalOut.ok,
      harness: targetManifest.id,
      reviewerHarness: reviewerManifest.id,
      builderEngine: targetEngine,
      reviewerEngine,
      todoId,
      finalPhase: finalTodo?.phase || '',
      autopilot: args.autopilot,
      chiefSessionId,
      reviewVerdict: finalTodo?.review?.verdict || 'none',
      reviewedSha: finalTodo?.review?.headSha || '',
      mergedSha: finalTodo?.mergeCommitSha || '',
      demoBaselineSha: baselineSha,
      demoMainSha: mainSha,
      buildSessionId: evalOut.buildSessionId,
      reviewSessionId: evalOut.reviewSessionId,
      buildSessionAgent: evalOut.buildSessionAgent,
      reviewSessionAgent: evalOut.reviewSessionAgent,
      buildMcpTools: evalOut.buildMcpTools,
      reviewMcpTools: evalOut.reviewMcpTools,
      elapsedMs: Date.now() - startedAt,
      driverActions,
      phases: phaseLog,
      mainLog: mainLog.trim().split('\n'),
      greetHasGreet: evalOut.greetHasGreet,
      assertions: evalOut.assertions,
    }
    console.log('\n===== RESULT =====')
    console.log(JSON.stringify(result, null, 2))
    console.log('===== END =====\n')
    if (exitCode === 0 && !result.ok) exitCode = 2

    if (args.evidenceDir) {
      mkdirSync(args.evidenceDir, { recursive: true })
      const coreDbFile = join(dataDir, 'infinite-code.sqlite')
      const coreRo = new DatabaseSync(coreDbFile, { readOnly: true })
      let memories = []
      try {
        memories = coreRo.prepare('SELECT * FROM memories').all()
      } finally { coreRo.close() }
      const redactEvidence = buildEvidenceRedactor([targetManifest, reviewerManifest])
      const write = (name, value) => writeFileSync(
        join(args.evidenceDir, name),
        redactEvidence(typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'),
      )
      write('result.json', result)
      write('todo.json', finalTodo || null)
      write('memories.json', memories)
      write('kernel-sessions-runs.json', kr)
      write('acp-frames.jsonl', frameSlice)
      write('mcp-calls.jsonl', callSlice)
      write('demo-main-log.txt', mainLog)
      write('demo-main-greet.js', greetOnMain)
      write('demo-main-greet.test.mjs', testOnMain)
      log.info(`[card] evidence written to ${args.evidenceDir}`)
    }
  } catch (err) {
    log.error(`[card] failed: ${String(err?.message || err)}`)
    console.error(err?.stack || '')
    exitCode = 1
  } finally {
    try { core?.dispose() } catch {}
    try { runtime?.close() } catch {}
    try { await bridge.close() } catch {}
    for (const a of new Set(adapters.values())) { try { await a.dispose() } catch {} }
    if (!args.keep) {
      try { rmSync(dataDir, { recursive: true, force: true }) } catch {}
      try { rmSync(workspaceRoot, { recursive: true, force: true }) } catch {}
    } else {
      unregisterTemp(dataDir)
      unregisterTemp(workspaceRoot)
      log.info(`[card] kept dataDir=${dataDir} demo=${demoRepo}`)
    }
  }
  return exitCode
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const code = await runSmokeCard(process.argv.slice(2))
  await flushAndExit(code)
}
