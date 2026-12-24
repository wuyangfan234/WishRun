// @tier integration @area ops
// Unit & CLI contract tests for scripts/smoke-card.mjs (K6-6).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import {
  buildEvidenceRedactor,
  buildLockAgentInput,
  evaluateCardResult,
  parseMcpCalls,
  parseSmokeArgs,
  resolveSmokeHarnesses,
  SMOKE_CARD_SPEC,
} from '../scripts/smoke-card.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const SMOKE_SCRIPT = join(REPO, 'scripts', 'smoke-card.mjs')

const silentLog = { info() {}, warn() {}, error() {} }

test('smoke-card requests a permitted worker memory action using the live MCP schema', () => {
  const tools = new Map()
  registerNativeMcpTools({}, tools)
  const schema = tools.get('manage_memory').inputSchema.properties
  const [, action, scope] = /action="(\w+)", scope="(\w+)"/.exec(SMOKE_CARD_SPEC)
  assert.equal(action, 'create')
  assert.equal(scope, 'project')
  assert.ok(schema.action.enum.includes(action) && schema.scope.enum.includes(scope))
})

test('smoke-card parseSmokeArgs: defaults and flags', () => {
  const def = parseSmokeArgs([])
  assert.equal(def.autopilot, false)
  assert.equal(parseSmokeArgs(['--autopilot']).autopilot, true)
  assert.equal(def.help, false)
  assert.equal(def.keep, false)
  assert.equal(def.harness, 'hermes-acp')
  assert.equal(def.reviewerHarness, 'hermes-acp')
  assert.equal(def.timeoutMs, 1800_000)
  assert.equal(def.evidenceDir, null)

  const custom = parseSmokeArgs([
    '--harness', 'codex-acp',
    '--reviewer-harness', 'claude-acp',
    '--timeout', '600',
    '--keep',
    '--evidence-dir', '/tmp/e',
  ])
  assert.equal(custom.harness, 'codex-acp')
  assert.equal(custom.reviewerHarness, 'claude-acp')
  assert.equal(custom.timeoutMs, 600_000)
  assert.equal(custom.keep, true)
  assert.equal(custom.evidenceDir, '/tmp/e')

  assert.equal(parseSmokeArgs(['--help']).help, true)
  assert.equal(parseSmokeArgs(['-h']).help, true)
})

test('smoke-card parseSmokeArgs: rejects missing values, bad timeout, unknown flags', () => {
  assert.throws(() => parseSmokeArgs(['--harness']), /--harness requires a value/)
  assert.throws(() => parseSmokeArgs(['--harness', '--keep']), /--harness requires a value/)
  assert.throws(() => parseSmokeArgs(['--reviewer-harness']), /--reviewer-harness requires a value/)
  assert.throws(() => parseSmokeArgs(['--timeout', '0']), /positive number/)
  assert.throws(() => parseSmokeArgs(['--timeout', 'abc']), /positive number/)
  assert.throws(() => parseSmokeArgs(['--bogus']), /unknown argument/)
})

test('smoke-card resolveSmokeHarnesses: resolves by id or engine and rejects unknown', () => {
  const reg = createHarnessRegistry({ log: silentLog })

  const r1 = resolveSmokeHarnesses(reg, { harness: 'codex-acp', reviewerHarness: 'hermes-acp' })
  assert.equal(r1.targetManifest.id, 'codex-acp')
  assert.equal(r1.targetEngine, 'codex')
  assert.equal(r1.reviewerManifest.id, 'hermes-acp')
  assert.equal(r1.reviewerEngine, 'hermes')

  const r2 = resolveSmokeHarnesses(reg, { harness: 'claude-code', reviewerHarness: 'codex' })
  assert.equal(r2.targetManifest.id, 'claude-acp')
  assert.equal(r2.targetEngine, 'claude-code')
  assert.equal(r2.reviewerManifest.id, 'codex-acp')
  assert.equal(r2.reviewerEngine, 'codex')

  assert.throws(
    () => resolveSmokeHarnesses(reg, { harness: 'no-such-harness' }),
    /unregistered --harness "no-such-harness".*available harnesses:/,
  )
  assert.throws(
    () => resolveSmokeHarnesses(reg, { harness: 'hermes-acp', reviewerHarness: 'no-such-reviewer' }),
    /unregistered --reviewer-harness "no-such-reviewer".*available harnesses:/,
  )
})

test('smoke-card buildLockAgentInput: locks native harness, authMode, and autoFallback=false', () => {
  const codexInput = buildLockAgentInput({ id: 'builder-1', name: '开发', role: 'builder', effort: 'high' }, 'codex-acp')
  assert.equal(codexInput.harness, 'codex-acp')
  assert.equal(codexInput.authMode, 'native')
  assert.equal(codexInput.autoFallback, false)
  assert.equal(codexInput.provider, '')
  assert.equal(codexInput.model, '')
  assert.equal(codexInput.modelConfigs.length, 1)
  assert.equal(codexInput.modelConfigs[0].harness, 'codex-acp')
  assert.equal(codexInput.modelConfigs[0].authMode, 'native')

  const hermesInput = buildLockAgentInput({ id: 'reviewer-1', name: '审查', role: 'reviewer' }, 'hermes-acp')
  assert.equal(hermesInput.harness, 'hermes-acp')
  assert.equal(hermesInput.sandbox, 'read-only')
  assert.equal(buildLockAgentInput({ role: 'builder' }, 'antigravity-cli').harness, 'antigravity-cli')
  assert.equal(hermesInput.authMode, 'native')
  assert.equal(hermesInput.profile, '')
  assert.equal(hermesInput.autoFallback, false)
  assert.equal(hermesInput.modelConfigs[0].authMode, 'native')
  assert.equal(hermesInput.modelConfigs[0].profile, '')
})

test('smoke-card buildEvidenceRedactor: scrubs MCP tokens, memory tokens, manifest patterns, and env secrets', () => {
  const reg = createHarnessRegistry({ log: silentLog })
  const redact = buildEvidenceRedactor(
    [reg.get('codex-acp'), reg.get('claude-acp')],
    {
      OPENAI_API_KEY: 'test-env-openai-secret-999',
      ANTHROPIC_AUTH_TOKEN: 'test-env-claude-secret-888',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:19999/local-relay',
    },
  )
  const raw = [
    'url=http://127.0.0.1:47101/mcp/mcp_0123456789abcdef0123456789abcdef0123',
    'trunc=mcp_abcdef…',
    'mem=mct.td-00000000.abcdef1234567890',
    'bearer=Bearer secret-bearer-token-xyz',
    'openai=sk-proj-syntheticfixturevaluexxxxxxxxxxxx',
    'claude=sk-ant-syntheticfixturevaluexxxxxxxxxxxxx',
    'env1=test-env-openai-secret-999',
    'env2=test-env-claude-secret-888',
    'url2=http://127.0.0.1:19999/local-relay/v1/messages',
    'host_only=requests go through 127.0.0.1:19999, not eligible',
  ].join('\n')
  const cleaned = redact(raw)
  assert.ok(!cleaned.includes('0123456789abcdef'), 'full MCP token leaked')
  assert.ok(!cleaned.includes('mcp_abcdef'), 'truncated MCP token leaked')
  assert.ok(!cleaned.includes('abcdef1234567890'), 'memory token leaked')
  assert.ok(!cleaned.includes('secret-bearer-token-xyz'), 'bearer token leaked')
  assert.ok(!cleaned.includes('sk-proj-'), 'OpenAI key leaked')
  assert.ok(!cleaned.includes('sk-ant-api03-'), 'Anthropic key leaked')
  assert.ok(!cleaned.includes('test-env-openai-secret-999'), 'env OPENAI_API_KEY leaked')
  assert.ok(!cleaned.includes('test-env-claude-secret-888'), 'env ANTHROPIC_AUTH_TOKEN leaked')
  assert.ok(!cleaned.includes('127.0.0.1:19999'), 'env ANTHROPIC_BASE_URL host leaked')
  assert.ok(cleaned.includes('mcp_<redacted>'))
  assert.ok(cleaned.includes('mct.<redacted>'))
})

test('smoke-card evaluateCardResult: enforces done, build/review session agent, and per-session MCP calls', () => {
  const baseFinal = {
    mainSha: 'abc1234',
    todo: {
      phase: 'done', sessionId: 's-build', reviewSessionId: 's-review', mergeCommitSha: 'abc1234',
      testGate: { executed: true, exitCode: 0, headSha: 'def1234' },
      reviewSha: 'def1234', review: { verdict: 'APPROVED', headSha: 'def1234' },
    },
  }
  const baseSessions = [
    { id: 's-build', agent: 'codex' },
    { id: 's-review', agent: 'hermes' },
  ]
  const baseCalls = parseMcpCalls([
    JSON.stringify({ sessionId: 's-build', tool: 'manage_memory', ok: true }),
    JSON.stringify({ sessionId: 's-review', tool: 'list_memories', ok: true }),
  ].join('\n'))
  const goodGreet = 'export function greet(name) { return `Hello, ${name}!` }\n'

  const pass = evaluateCardResult({
    final: baseFinal,
    sessions: baseSessions,
    mcpCalls: baseCalls,
    targetEngine: 'codex',
    reviewerEngine: 'hermes',
    greetOnMain: goodGreet,
  })
  assert.equal(pass.ok, true)
  assert.equal(evaluateCardResult({ final: { ...baseFinal, mainSha: 'wrong' } }).assertions.phaseDone, false)
  const failed = { ...baseFinal.todo, testGate: { ...baseFinal.todo.testGate, exitCode: 1 } }
  assert.equal(evaluateCardResult({ final: { ...baseFinal, todo: failed } }).assertions.gatePassed, false)
  for (const headSha of [undefined, 'changed']) {
    const todo = { ...baseFinal.todo, testGate: { ...baseFinal.todo.testGate, headSha } }
    assert.equal(evaluateCardResult({ final: { ...baseFinal, todo } }).assertions.gatePassed, false)
  }
  const stale = { ...baseFinal.todo, reviewSha: 'changed' }
  assert.equal(evaluateCardResult({ final: { ...baseFinal, todo: stale } }).assertions.reviewApproved, false)
  assert.equal(pass.buildSessionAgent, 'codex')
  assert.equal(pass.reviewSessionAgent, 'hermes')
  assert.deepEqual(pass.buildMcpTools, ['manage_memory'])
  assert.deepEqual(pass.reviewMcpTools, ['list_memories'])

  const auto = {
    final: { ...baseFinal, chiefSessionId: 'chief', cardCount: 1 },
    sessions: baseSessions, targetEngine: 'codex', reviewerEngine: 'hermes', greetOnMain: goodGreet,
    mcpCalls: [...baseCalls, ...['create_todo', 'run_build', 'run_review', 'merge_build'].map(tool => ({ tool, ok: true, sessionId: 'chief' }))],
  }
  assert.equal(evaluateCardResult(auto).ok, true)
  assert.equal(evaluateCardResult({ ...auto, final: { ...auto.final, cardCount: 2 } }).ok, false)
  assert.equal(evaluateCardResult({ ...auto, mcpCalls: auto.mcpCalls.slice(0, -1) }).ok, false)

  // Wrong buildSessionAgent (e.g. silent fallback to hermes) must fail.
  const wrongAgent = evaluateCardResult({
    final: baseFinal,
    sessions: [{ id: 's-build', agent: 'hermes' }, { id: 's-review', agent: 'hermes' }],
    mcpCalls: baseCalls,
    targetEngine: 'codex',
    reviewerEngine: 'hermes',
    greetOnMain: goodGreet,
  })
  assert.equal(wrongAgent.ok, false)
  assert.equal(wrongAgent.assertions.buildSessionAgentMatched, false)

  // Missing manage_memory or ok:false must fail.
  const missingBuildMcp = evaluateCardResult({
    final: baseFinal,
    sessions: baseSessions,
    mcpCalls: [
      { sessionId: 's-build', tool: 'manage_memory', ok: false },
      { sessionId: 's-review', tool: 'list_memories', ok: true },
    ],
    targetEngine: 'codex',
    reviewerEngine: 'hermes',
    greetOnMain: goodGreet,
  })
  assert.equal(missingBuildMcp.ok, false)
  assert.equal(missingBuildMcp.assertions.buildCalledManageMemory, false)

  // Missing list_memories on review session must fail.
  const missingReviewMcp = evaluateCardResult({
    final: baseFinal,
    sessions: baseSessions,
    mcpCalls: [{ sessionId: 's-build', tool: 'manage_memory', ok: true }],
    targetEngine: 'codex',
    reviewerEngine: 'hermes',
    greetOnMain: goodGreet,
  })
  assert.equal(missingReviewMcp.ok, false)
  assert.equal(missingReviewMcp.assertions.reviewCalledListMemories, false)
})

test('smoke-card CLI: --help exits 0 and unregistered --harness exits 2', () => {
  const helpOut = execFileSync(process.execPath, [SMOKE_SCRIPT, '--help'], { encoding: 'utf8' })
  assert.match(helpOut, /--harness <id\|engine>/)
  assert.match(helpOut, /--reviewer-harness <id\|engine>/)

  let err = null
  try {
    execFileSync(process.execPath, [SMOKE_SCRIPT, '--harness', 'does-not-exist'], { encoding: 'utf8', stdio: 'pipe' })
  } catch (e) {
    err = e
  }
  assert.ok(err, 'expected non-zero exit for unregistered harness')
  assert.equal(err.status, 2)
  assert.match(String(err.stderr || ''), /unregistered --harness "does-not-exist"/)
})
