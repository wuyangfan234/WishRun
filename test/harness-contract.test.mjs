// @tier integration @area engine runtime
// K6-4: Harness contract test suite (docs/archive/04-oss-alignment.md §4.4).
//
// Two layers, parameterized over every registered harnesses/*/harness.json:
//   • Offline C1–C6: runs unconditionally in `npm test` and CI using committed real ACP recordings.
//   • Live    L1–L6: runs ONLY when INFINITE_CODE_LIVE_HARNESS=<id> is set; spawns the real harness subprocess
//                    through createPluginContext + createSessionRuntime + createMcpBridge.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ENGINE_RE, HARNESS_MODES, META_KEY, pinnedVersion, validateHarnessManifest } from '../src/harness/manifest.mjs'
import { HARNESSES_DIR, createHarnessRegistry, engineOf, protocolOf } from '../src/harness/registry.mjs'
import { createAcpAdapter, resolveAcpManifest } from '../src/harness/acp/adapter.mjs'
import {
  IGNORED_SESSION_UPDATES,
  MAPPED_SESSION_UPDATES,
  SESSION_UPDATE_KINDS,
  isKnownSessionUpdate,
  mapSessionUpdate,
} from '../src/harness/acp/map-update.mjs'
import { createHermesAcpAdapter } from '../src/adapters/hermes-acp.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { RUN_TIMEOUT_MS } from '../src/shared/limits.mjs'
import {
  CONNECT_EVENTS,
  PLUGIN_EVENTS,
  TERMINAL_CONNECT_EVENTS,
  TERMINAL_PLUGIN_EVENTS,
  createSessionRuntime,
  normalizeUsage,
} from '../src/session-runtime.mjs'
import { MCP_TOKEN_RE, MEMORY_TOKEN_RE, compileRedactPatterns, hasSecret, redactText } from '../src/shared/redact.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const SCHEMA = JSON.parse(readFileSync(join(REPO, 'test', 'fixtures', 'acp-schema-v1.36.1.json'), 'utf8'))
// Frozen status phases (G9: src/harness/types.d.ts:8 & src/harness/acp/map-update.mjs:88-96).
const FROZEN_STATUS_PHASES = Object.freeze(['planning', 'working', 'compressing'])
const LIVE_HARNESS = String(process.env.INFINITE_CODE_LIVE_HARNESS || '').trim()

const silentLog = () => {
  const lines = []
  const rec = level => (message, data) => lines.push({ level, message: String(message), data })
  return { lines, info: rec('info'), warn: rec('warn'), error: rec('error') }
}

const tempDir = prefix => makeTempRoot(prefix)

async function waitFor(fn, { timeoutMs = 60000, intervalMs = 50, label = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)
    await new Promise(r => setTimeout(r, intervalMs))
  }
}

/**
 * Locate the recorded ACP frames for a harness id: sanitized copies of the K6 / #58 probe captures
 * (scripts/export-fixture.mjs), so the suite runs on a checkout without the evidence/ directory.
 */
const RECORDED = join(REPO, 'test', 'fixtures', 'recorded')
function findFramesFile(harnessId) {
  const candidate = harnessId === 'hermes-acp' ? join(RECORDED, 'acp-frames.jsonl') : join(RECORDED, 'harness-frames', `${harnessId}.jsonl`)
  return existsSync(candidate) ? candidate : null
}

function readJsonl(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map((line, i) => {
      try { return JSON.parse(line) } catch (err) { throw new Error(`${file}:${i + 1}: invalid JSON: ${err.message}`) }
    })
}

// #58: a shipped harness whose real probe could not get past auth/install (recorded k58-probe-matrix.json status is
// not "available") has no turn to replay. Instead of skipping, assert the recording really is blocked: the agent
// answered initialize, no session/prompt result exists, and the matrix carries the agent's own reason. A harness
// marked available there must have a replayable prompt (the normal C2–C5 path below).
const K58_MATRIX = join(RECORDED, 'k58-probe-matrix.json')
function probeBlocked(harnessId) {
  if (!existsSync(K58_MATRIX)) return null
  const h = JSON.parse(readFileSync(K58_MATRIX, 'utf8')).harnesses.find(x => x.id === harnessId)
  return h && h.status !== 'available' ? h : null
}
function assertBlockedRecording(file, blocked) {
  const rows = readJsonl(file)
  assert.ok(['needs-auth', 'not-installed', 'error'].includes(blocked.status), `${blocked.id}: unexpected matrix status ${blocked.status}`)
  assert.ok(String(blocked.statusReason || '').length > 0, `${blocked.id}: matrix must record the agent's reason`)
  assert.ok(rows.some(r => r?.frame?.result?.protocolVersion !== undefined), `${file}: initialize answer missing`)
  assert.equal(rows.filter(r => r?.frame?.result && 'stopReason' in r.frame.result).length, 0, `${file}: a completed prompt exists, so the harness is not blocked`)
}

function assertFrozenHarnessEvent(ev, ctx) {
  assert.ok(ev && typeof ev === 'object', `${ctx}: event must be an object`)
  switch (ev.type) {
    case 'text.delta':
    case 'reasoning.delta':
      assert.equal(typeof ev.text, 'string', `${ctx}: ${ev.type}.text must be string`)
      assert.ok(ev.text.length > 0, `${ctx}: ${ev.type}.text must be non-empty`)
      return
    case 'status':
      assert.ok(FROZEN_STATUS_PHASES.includes(ev.phase), `${ctx}: status.phase=${JSON.stringify(ev.phase)} not in ${JSON.stringify(FROZEN_STATUS_PHASES)}`)
      if (ev.message !== undefined) assert.equal(typeof ev.message, 'string', `${ctx}: status.message must be string`)
      return
    case 'tool.started':
      assert.equal(typeof ev.callId, 'string', `${ctx}: tool.started.callId must be string`)
      assert.equal(typeof ev.name, 'string', `${ctx}: tool.started.name must be string`)
      assert.ok('input' in ev, `${ctx}: tool.started must have input`)
      return
    case 'tool.completed':
      assert.equal(typeof ev.callId, 'string', `${ctx}: tool.completed.callId must be string`)
      assert.ok(ev.result === null || typeof ev.result?.text === 'string', `${ctx}: tool.completed.result must be null or {text}`)
      return
    case 'tool.failed':
      assert.equal(typeof ev.callId, 'string', `${ctx}: tool.failed.callId must be string`)
      assert.equal(typeof ev.error, 'string', `${ctx}: tool.failed.error must be string`)
      return
    case 'usage':
      assert.ok(Number.isSafeInteger(ev.usage?.contextUsed) && ev.usage.contextUsed >= 0, `${ctx}: usage.contextUsed`)
      assert.ok(Number.isSafeInteger(ev.usage?.contextSize) && ev.usage.contextSize >= 0, `${ctx}: usage.contextSize`)
      return
    default:
      assert.fail(`${ctx}: unexpected HarnessEvent type ${JSON.stringify(ev.type)}`)
  }
}

// ── Discover all registered harnesses ───────────────────────────────────────────────────────────────────────────

const registry = createHarnessRegistry({ dir: HARNESSES_DIR, log: silentLog() })
// #65: this suite is the ACP contract (recorded ACP frames, session/update kinds); the stream-json family has its own
// suite (test/k65-stream-json.test.mjs). The ACP set it runs on is unchanged.
const shippedManifests = registry.list().filter(m => protocolOf(m) === 'acp')

test('contract registry: every harnesses/*/harness.json loads cleanly with zero skipped entries', () => {
  const dirsWithManifest = readdirSync(HARNESSES_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(HARNESSES_DIR, d.name, 'harness.json')))
    .map(d => d.name)
    .sort()
  assert.ok(dirsWithManifest.length >= 3, `expected at least 3 harnesses, got ${JSON.stringify(dirsWithManifest)}`)
  assert.deepEqual(registry.skipped(), [], 'no shipped harness.json may be skipped')
  assert.deepEqual(registry.list().map(m => m.id), dirsWithManifest)
})

// ── Offline Layer: C1–C6 (parameterized over every registered harness) ──────────────────────────────────────────

for (const manifest of shippedManifests) {
  const id = manifest.id
  const meta = manifest._meta[META_KEY]

  test(`offline C1 [${id}]: manifest passes validation, engine is allowlisted, no hardcoded secrets/relay`, () => {
    const raw = JSON.parse(readFileSync(join(HARNESSES_DIR, id, 'harness.json'), 'utf8'))
    const validated = validateHarnessManifest(raw)
    assert.equal(validated.id, id)
    assert.match(meta.engine, ENGINE_RE, `engine ${meta.engine} must match ${ENGINE_RE}`)
    assert.deepEqual([...meta.modes], [...HARNESS_MODES])
    const resolved = resolveAcpManifest(validated)
    assert.equal(resolved.id, id)
    if (validated.distribution?.npx?.package) {
      assert.equal(pinnedVersion('npx', validated.distribution.npx.package), validated.version)
    }
    const rawText = JSON.stringify(raw)
    assert.equal(hasSecret(rawText, meta.redact), false, 'manifest must not contain secrets')
    assert.doesNotMatch(rawText, /127\.0\.0\.1|localhost/i, 'manifest must not hardcode local relay URLs')
  })

  test(`offline C2 [${id}]: 19 ACP v1 sessionUpdate kinds covered; recorded frames replay strictly into frozen HarnessEvents`, () => {
    assert.equal(SCHEMA.sessionUpdate.length, 19)
    assert.deepEqual([...SESSION_UPDATE_KINDS], SCHEMA.sessionUpdate)
    const mapped = Object.keys(MAPPED_SESSION_UPDATES)
    const ignored = Object.keys(IGNORED_SESSION_UPDATES)
    assert.deepEqual(mapped.filter(k => ignored.includes(k)), [])
    assert.deepEqual([...mapped, ...ignored].sort(), [...SCHEMA.sessionUpdate].sort())

    const file = findFramesFile(id)
    assert.ok(file, `missing recorded frames.jsonl for harness ${id}`)
    const blocked = probeBlocked(id)
    if (blocked) return assertBlockedRecording(file, blocked)
    const rows = readJsonl(file)
    let updateCount = 0
    for (let i = 0; i < rows.length; i++) {
      const f = rows[i]?.frame
      if (f?.method !== 'session/update') continue
      const u = f.params?.update
      assert.ok(u && typeof u === 'object', `${file}:${i + 1}: missing params.update`)
      assert.ok(isKnownSessionUpdate(u.sessionUpdate), `${file}:${i + 1}: unknown sessionUpdate ${JSON.stringify(u.sessionUpdate)}`)
      const events = mapSessionUpdate(u)
      assert.ok(Array.isArray(events))
      for (const ev of events) assertFrozenHarnessEvent(ev, `${file}:${i + 1}`)
      updateCount++
    }
    assert.ok(updateCount > 0, `${file}: expected at least 1 session/update frame`)
  })

  test(`offline C3 [${id}]: every tool.started callId pairs 1-to-1 with tool.completed or tool.failed`, () => {
    const file = findFramesFile(id)
    assert.ok(file, `missing recorded frames.jsonl for harness ${id}`)
    const blocked = probeBlocked(id)
    if (blocked) return assertBlockedRecording(file, blocked)
    const rows = readJsonl(file)
    const started = new Map()
    const ended = new Map()
    for (const row of rows) {
      const f = row?.frame
      if (f?.method !== 'session/update' || !f.params?.update) continue
      for (const ev of mapSessionUpdate(f.params.update)) {
        if (ev.type === 'tool.started') {
          assert.ok(ev.callId.length > 0, 'tool.started must carry non-empty callId')
          started.set(ev.callId, (started.get(ev.callId) || 0) + 1)
        } else if (ev.type === 'tool.completed' || ev.type === 'tool.failed') {
          assert.ok(ev.callId.length > 0, `${ev.type} must carry non-empty callId`)
          ended.set(ev.callId, (ended.get(ev.callId) || 0) + 1)
        }
      }
    }
    assert.ok(started.size > 0, `${file}: expected at least 1 tool.started event`)
    for (const [callId, count] of started) {
      assert.equal(count, 1, `${id}: callId ${callId} started ${count} times (expected 1)`)
      assert.equal(ended.get(callId) || 0, 1, `${id}: callId ${callId} ended ${ended.get(callId) || 0} times (expected 1)`)
    }
    for (const [callId, count] of ended) {
      assert.equal(started.get(callId) || 0, 1, `${id}: orphan terminal event for callId ${callId} (ended=${count})`)
    }
  })

  test(`offline C4 [${id}]: status.phase is strictly within frozen {planning, working, compressing}`, () => {
    const file = findFramesFile(id)
    assert.ok(file, `missing recorded frames.jsonl for harness ${id}`)
    for (const row of readJsonl(file)) {
      const f = row?.frame
      if (f?.method !== 'session/update' || !f.params?.update) continue
      for (const ev of mapSessionUpdate(f.params.update)) {
        if (ev.type === 'status') {
          assert.ok(FROZEN_STATUS_PHASES.includes(ev.phase), `${id}: invalid status.phase ${JSON.stringify(ev.phase)}`)
        }
      }
    }
    // Exhaustive check across all 19 ACP v1 sessionUpdate kinds (synthetic samples)
    const probes = [
      { sessionUpdate: 'plan', entries: [] },
      { sessionUpdate: 'plan_update', planId: 'p1', entries: [] },
      { sessionUpdate: 'current_mode_update', currentModeId: 'agent' },
      { sessionUpdate: 'notice', title: 'rate limit' },
      { sessionUpdate: 'compaction_update', status: 'in_progress' },
    ]
    const seen = new Set()
    for (const u of probes) {
      for (const ev of mapSessionUpdate(u)) {
        assert.equal(ev.type, 'status')
        assert.ok(FROZEN_STATUS_PHASES.includes(ev.phase))
        seen.add(ev.phase)
      }
    }
    assert.deepEqual([...seen].sort(), [...FROZEN_STATUS_PHASES].sort())
  })

  test(`offline C5 [${id}]: usage is passed through with isEstimated:false when present and never fabricated when absent`, async () => {
    const file = findFramesFile(id)
    assert.ok(file, `missing recorded frames.jsonl for harness ${id}`)
    const rows = readJsonl(file)
    const promptResults = rows.map(r => r?.frame?.result).filter(r => r && typeof r === 'object' && 'stopReason' in r)
    const blocked = probeBlocked(id)
    if (blocked) assertBlockedRecording(file, blocked)
    else assert.ok(promptResults.length > 0, `${file}: expected at least 1 session/prompt response`)
    for (const res of promptResults) {
      if (res.usage) {
        const norm = normalizeUsage(res.usage)
        assert.equal(norm.isEstimated, false)
        assert.equal(norm.inputTokens, res.usage.inputTokens ?? res.usage.input_tokens)
        assert.equal(norm.outputTokens, res.usage.outputTokens ?? res.usage.output_tokens)
      } else {
        assert.equal(normalizeUsage(res.usage), null)
      }
    }
    assert.equal(normalizeUsage(null), null)
    assert.equal(normalizeUsage(undefined), null)

    // Verify runtime never fabricates usage when the adapter returns usage: null, and tags isEstimated:false when given.
    const dir = tempDir('ic-c5-')
    const pluginEvents = []
    let nextUsage = null
    const stubAdapter = {
      id,
      onUpdate: () => () => {},
      async createSession({ sessionId }) { return { sessionId } },
      async prompt() { return { stopReason: 'end_turn', usage: nextUsage } },
      async cancel() {},
    }
    const rt = createSessionRuntime({
      dataDir: dir,
      adapters: new Map([[meta.engine, stubAdapter]]),
      defaultAgent: meta.engine,
      log: silentLog(),
      emitPluginEvent: (type, data) => pluginEvents.push({ type, ...data }),
    })
    try {
      const s = rt.createSession({ title: 'c5', agent: meta.engine, cwd: dir })
      const connect = []
      rt.connect(s.id, e => connect.push(e))

      nextUsage = null
      const rNull = await rt.run(s.id, 'no-usage', { wait: true })
      assert.equal(rNull.status, 'completed')
      assert.equal(rNull.usage, null)
      assert.equal(connect.filter(e => e.run_id === rNull.run_id && e.event === CONNECT_EVENTS.usage).length, 0)
      assert.equal(pluginEvents.filter(e => e.run_id === rNull.run_id && e.type === PLUGIN_EVENTS.usage).length, 0)

      nextUsage = { inputTokens: 42, outputTokens: 7, totalTokens: 49 }
      const rWith = await rt.run(s.id, 'with-usage', { wait: true })
      assert.equal(rWith.status, 'completed')
      assert.equal(rWith.usage.isEstimated, false)
      assert.equal(rWith.usage.inputTokens, 42)
      assert.equal(rWith.usage.outputTokens, 7)
      const cu = connect.filter(e => e.run_id === rWith.run_id && e.event === CONNECT_EVENTS.usage)
      const pu = pluginEvents.filter(e => e.run_id === rWith.run_id && e.type === PLUGIN_EVENTS.usage)
      assert.equal(cu.length, 1)
      assert.equal(pu.length, 1)
      assert.equal(cu[0].usage.isEstimated, false)
      assert.equal(pu[0].usage.isEstimated, false)
    } finally {
      rt.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test(`offline C6 [${id}]: frame logs contain no raw MCP tokens and redactText scrubs global + harness-specific secrets`, () => {
    const file = findFramesFile(id)
    assert.ok(file, `missing recorded frames.jsonl for harness ${id}`)
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /\/mcp\/mcp_[0-9a-f]{6,}/, `${file}: raw MCP bridge URL token found`)
    assert.equal((raw.match(MCP_TOKEN_RE) || []).length, 0, `${file}: unredacted MCP token found`)
    assert.equal((raw.match(MEMORY_TOKEN_RE) || []).length, 0, `${file}: unredacted memory token found`)
    for (const pat of meta.redact || []) {
      assert.doesNotMatch(raw, new RegExp(pat), `${file}: matches harness redact pattern ${pat}`)
    }

    const mcpTok = 'mcp_' + 'ab12cd34'.repeat(4) + 'ef01'
    const bearerTok = ['synthetic', 'bearer', 'token', '9876'].join('-')
    const sample = `url=http://127.0.0.1:47101/mcp/${mcpTok} mem=mct.deadbeef123456 auth=Bearer ${bearerTok}`
    const scrubbed = redactText(sample, meta.redact)
    assert.doesNotMatch(scrubbed, /\/mcp\/mcp_[0-9a-f]+/)
    assert.ok(scrubbed.includes('/mcp/mcp_<redacted>'))
    assert.ok(scrubbed.includes('mct.<redacted>'))
    assert.ok(scrubbed.includes('Bearer <redacted>'))
    assert.equal(hasSecret(scrubbed, meta.redact), false)

    if (Array.isArray(meta.redact) && meta.redact.length > 0) {
      // Synthetic vendor-style keys constructed via concatenation (never literal credentials) to exercise manifest redact rules.
      const syntheticSamples = {
        'codex-acp': [{ env: 'OPENAI_API_KEY', key: ['sk', 'proj', '0123456789abcdef'.repeat(2)].join('-') }],
        'claude-acp': [
          { env: 'ANTHROPIC_API_KEY', key: ['sk', 'ant', 'api03', '0123456789abcdef'.repeat(2)].join('-') },
          { env: 'ANTHROPIC_AUTH_TOKEN', key: ['sk', 'ant', 'oat01', 'fedcba9876543210'.repeat(2)].join('-') },
        ],
        'dsh-acp': [{ env: 'DEEPSEEK_API_KEY', key: ['sk', '0123456789abcdef'.repeat(2)].join('-') }],
        'kimi-acp': [{ env: 'KIMI_API_KEY', key: ['sk', '0123456789abcdef'.repeat(2)].join('-') }],
        'grok-acp': [{ env: 'XAI_API_KEY', key: ['xai', '0123456789abcdef'.repeat(2)].join('-') }],
      }[id]
      assert.ok(syntheticSamples && syntheticSamples.length > 0, `${id}: add a synthetic redact sample in C6`)
      const compiled = compileRedactPatterns(meta.redact, { stringsOnly: true })
      for (const { env, key } of syntheticSamples) {
        for (const re of compiled) re.lastIndex = 7
        const out = redactText(`${env}=${key} repeat=${key}`, compiled)
        assert.ok(!out.includes(key), `${id}: manifest redact pattern must strip synthetic ${env}`)
        assert.equal(hasSecret(out, compiled), false)
        for (const re of compiled) assert.equal(re.lastIndex, 0, `${id}: redactText must reset lastIndex on precompiled RegExp`)
      }
    }
  })
}

test('redact helpers: compileRedactPatterns validates once and redactText reuses precompiled RegExp with lastIndex reset', () => {
  const [re] = compileRedactPatterns(['\\btok-[a-z0-9]{8}\\b'], { stringsOnly: true })
  assert.ok(re instanceof RegExp && re.global)
  // Defensive lastIndex reset protects callers that also invoke .test()/.exec() on the shared RegExp
  // (String.prototype.replace itself also resets lastIndex for global regexes).
  re.lastIndex = 99
  const first = redactText('a=tok-abcd1234 b=tok-efgh5678', [re])
  assert.equal(first, 'a=<redacted> b=<redacted>')
  assert.equal(re.lastIndex, 0)

  // Verify precompiled global RegExp instances are reused directly (no re-instantiation via new RegExp).
  class SpyRegExp extends RegExp {
    constructor(...args) {
      super(...args)
      this.replaceCalls = 0
    }
    [Symbol.replace](str, repl) {
      this.replaceCalls++
      return super[Symbol.replace](str, repl)
    }
  }
  const spy = new SpyRegExp('\\btok-[a-z0-9]{8}\\b', 'g')
  const [kept] = compileRedactPatterns([spy])
  assert.strictEqual(kept, spy)
  spy.lastIndex = 5
  assert.equal(redactText('p=tok-aaaa1111 q=tok-bbbb2222', [spy]), 'p=<redacted> q=<redacted>')
  assert.equal(spy.replaceCalls, 1)
  assert.equal(spy.lastIndex, 0)

  // Non-global RegExp still scrubs every occurrence without mutating the caller's pattern flags.
  const nonGlobal = /\btok-[a-z0-9]{8}\b/
  assert.equal(redactText('x=tok-11112222 y=tok-33334444', [nonGlobal]), 'x=<redacted> y=<redacted>')

  assert.deepEqual(compileRedactPatterns(null), [])
  assert.throws(() => compileRedactPatterns(null, { stringsOnly: true }), err => err.reason === 'not-array' && err.index === -1)
  assert.throws(() => compileRedactPatterns('not-array'), err => err.reason === 'not-array' && err.index === -1)
  assert.throws(() => compileRedactPatterns([/abc/], { stringsOnly: true }), err => err.reason === 'not-string' && err.index === 0)
  assert.throws(() => compileRedactPatterns(['ok', '('], { stringsOnly: true }), err => err.reason === 'invalid-regex' && err.index === 1)

  const base = JSON.parse(readFileSync(join(HARNESSES_DIR, 'claude-acp', 'harness.json'), 'utf8'))
  const badRegex = structuredClone(base)
  badRegex._meta[META_KEY].redact = ['(']
  assert.throws(() => validateHarnessManifest(badRegex), err => err.code === 'HARNESS_MANIFEST_INVALID' && err.field === '_meta.infinite-code.redact[0]')
  assert.throws(() => resolveAcpManifest(badRegex), err => err.code === 'HARNESS_MANIFEST_INVALID' && /redact regex invalid/.test(err.message))

  const nullRedact = structuredClone(base)
  nullRedact._meta[META_KEY].redact = null
  assert.throws(() => validateHarnessManifest(nullRedact), err => err.code === 'HARNESS_MANIFEST_INVALID' && err.field === '_meta.infinite-code.redact')
  assert.throws(() => resolveAcpManifest(nullRedact), err => err.code === 'HARNESS_MANIFEST_INVALID' && /redact must be string\[\]/.test(err.message))
})

// ── Online Layer: L1–L6 (activated ONLY when INFINITE_CODE_LIVE_HARNESS=<id>) ───────────────────────────────────

const liveSkipReason = !LIVE_HARNESS ? 'set INFINITE_CODE_LIVE_HARNESS=<id> to run live contract tests' : false
const liveManifest = LIVE_HARNESS ? (registry.get(LIVE_HARNESS) || registry.byEngine(LIVE_HARNESS)) : null

function requireLiveManifest() {
  assert.ok(liveManifest, `INFINITE_CODE_LIVE_HARNESS=${JSON.stringify(LIVE_HARNESS)} is not registered in ${HARNESSES_DIR}`)
  return liveManifest
}

function buildLiveAdapter(manifest, { cwd, mcpListed = null, frameLog = null, log = silentLog() } = {}) {
  if (manifest.id === 'hermes-acp') {
    return createHermesAcpAdapter({
      cwd,
      command: process.env.INFINITE_CODE_HERMES_BIN || manifest.launch?.command || 'hermes',
      args: manifest.launch?.args || ['acp', '--accept-hooks'],
      mcpListed,
      frameLog,
      log,
    })
  }
  return createAcpAdapter({ manifest, cwd, mcpListed, frameLog, log })
}

async function createLiveRig(manifest) {
  const dir = tempDir(`ic-live-${manifest.id}-`)
  const callLog = join(dir, 'mcp-calls.jsonl')
  const frameLog = join(dir, 'acp-frames.jsonl')
  const log = silentLog()
  const engine = engineOf(manifest)
  const tools = new Map([
    ['whoami', {
      name: 'whoami',
      description: 'Return the exact caller sessionId from RunContext.identity.',
      inputSchema: { type: 'object', properties: {} },
      readOnly: true,
      execute: async (_input, run) => ({ ok: true, content: `sessionId=${run.identity.sessionId}` }),
    }],
  ])
  const bridge = createMcpBridge({
    tools,
    makeRun: identity => ({ identity: { userId: 1, profile: 'default', ...identity }, signal: AbortSignal.timeout(RUN_TIMEOUT_MS) }),
    log,
    callLog,
    serverName: 'infinite-code-contract',
  })
  await bridge.listen(0, '127.0.0.1')
  const adapter = buildLiveAdapter(manifest, {
    cwd: dir,
    mcpListed: ({ sessionId, since, waitMs, signal }) => bridge.whenToolsListed(sessionId, since, waitMs, { signal }),
    frameLog,
    log,
  })
  const pluginEvents = []
  const mcpTokens = new Map()
  const runtime = createSessionRuntime({
    dataDir: dir,
    adapters: new Map([[engine, adapter]]),
    defaultAgent: engine,
    defaultCwd: dir,
    mcpServerName: 'infinite-code-contract',
    log,
    emitPluginEvent: (type, data) => { pluginEvents.push({ type, data }) },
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
  const sessions = {
    create: async o => { const session = runtime.createSession(o); return { session, id: session.id } },
    get: async id => runtime.getSession(id),
    run: async (id, input, o) => runtime.run(id, input, o),
    stop: async id => runtime.stop(id),
    connect: async (id, fn) => runtime.connect(id, fn),
    messages: async (id, q) => runtime.messages(id, q),
  }
  return {
    dir,
    callLog,
    frameLog,
    log,
    engine,
    bridge,
    adapter,
    runtime,
    sessions,
    pluginEvents,
    async dispose() {
      try {
        for (const s of runtime.listSessions({ limit: 500 })) {
          // A run accepted on this tick may still be queued. Drain it before closing the adapter.
          await sessions.stop(s.id)
        }
      } catch {}
      try { await adapter.dispose() } catch {}
      await waitFor(
        () => runtime.listSessions({ limit: 500 }).every(s => !runtime.isRunning(s.id)),
        { timeoutMs: 5000, intervalMs: 20, label: 'live rig idle before close' },
      ).catch(() => {})
      await new Promise(r => setImmediate(r))
      try { runtime.close() } catch {}
      try { await bridge.close() } catch {}
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function readFramesSafe(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean)
}

test('live L1: detect() returns installed:true and the real harness version', { skip: liveSkipReason, timeout: 120000 }, async () => {
  const m = requireLiveManifest()
  const dir = tempDir(`ic-live-l1-${m.id}-`)
  const adapter = buildLiveAdapter(m, { cwd: dir })
  try {
    const info = await adapter.detect()
    assert.equal(info.installed, true, `${m.id}: detect() returned installed:false`)
    assert.ok(typeof info.version === 'string' && info.version.length > 0 && info.version !== 'unknown', `${m.id}: bad version ${JSON.stringify(info.version)}`)
    if (m.distribution?.npx?.package || m.distribution?.uvx?.package) {
      assert.equal(info.version, m.version, `${m.id}: live version ${info.version} !== manifest version ${m.version}`)
    }
    assert.ok(Number.isSafeInteger(adapter.pid) && adapter.pid > 0, `${m.id}: live process pid expected`)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live L6: measured initialize capabilities match manifest.capabilities field for field', { skip: liveSkipReason, timeout: 120000 }, async () => {
  const m = requireLiveManifest()
  const declared = m._meta[META_KEY].capabilities
  const dir = tempDir(`ic-live-l6-${m.id}-`)
  const adapter = buildLiveAdapter(m, { cwd: dir })
  try {
    await adapter.start()
    const caps = adapter.agentCapabilities || {}
    const measured = {
      loadSession: caps.loadSession === true,
      resumeSession: caps.sessionCapabilities?.resume != null,
      http_mcp: caps.mcpCapabilities?.http === true,
    }
    for (const k of ['loadSession', 'resumeSession', 'http_mcp']) {
      assert.equal(
        measured[k],
        declared[k],
        `${m.id}: capability ${k} mismatch (measured=${measured[k]}, manifest=${declared[k]}); backfill harnesses/${m.id}/harness.json`,
      )
    }
    assert.equal(typeof declared.usage, 'boolean')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live L2: per-session MCP isolation — two sessions call whoami with distinct sessionIds in mcp-calls.jsonl', { skip: liveSkipReason, timeout: 180000 }, async () => {
  const m = requireLiveManifest()
  const rig = await createLiveRig(m)
  try {
    const s1 = await rig.sessions.create({ title: 'live-L2-s1', agent: rig.engine, cwd: rig.dir })
    const s2 = await rig.sessions.create({ title: 'live-L2-s2', agent: rig.engine, cwd: rig.dir })
    assert.notEqual(s1.id, s2.id)

    const prompt = 'Call the MCP tool `whoami` once with empty arguments {}, then reply ONLY with the exact string it returned.'
    const r1 = await rig.sessions.run(s1.id, prompt, { wait: true })
    assert.equal(r1.status, 'completed', `L2 session 1 failed: ${r1.error || r1.status}`)
    const r2 = await rig.sessions.run(s2.id, prompt, { wait: true })
    assert.equal(r2.status, 'completed', `L2 session 2 failed: ${r2.error || r2.status}`)

    const calls = readFramesSafe(rig.callLog).filter(c => c.tool === 'whoami' && c.ok === true)
    const seen = new Set(calls.map(c => c.sessionId))
    assert.ok(seen.has(s1.id), `mcp-calls.jsonl missing session 1 (${s1.id}); seen=${JSON.stringify([...seen])}`)
    assert.ok(seen.has(s2.id), `mcp-calls.jsonl missing session 2 (${s2.id}); seen=${JSON.stringify([...seen])}`)
    assert.equal(seen.size, 2, `expected exactly 2 distinct sessionIds, got ${JSON.stringify([...seen])}`)

    // Verify usage declaration matches live runtime usage (completes L6 usage verification on real prompt)
    const declaredUsage = m._meta[META_KEY].capabilities.usage
    if (declaredUsage) {
      assert.ok(r1.usage && r1.usage.isEstimated === false, `manifest declares usage:true but prompt returned ${JSON.stringify(r1.usage)}`)
    } else {
      assert.equal(r1.usage, null, `manifest declares usage:false but prompt returned ${JSON.stringify(r1.usage)}`)
    }

    // Verify on-disk frameLog contains zero unredacted tokens or harness secrets
    const frameRaw = readFileSync(rig.frameLog, 'utf8')
    assert.equal((frameRaw.match(MCP_TOKEN_RE) || []).length, 0, 'frameLog must not contain raw MCP tokens')
    assert.equal(hasSecret(frameRaw, m._meta[META_KEY].redact), false, 'frameLog must not contain unredacted secrets')
  } finally {
    await rig.dispose()
  }
})

test('live L3: serial queue on one session — second run is queued, both emit exactly one terminal event in order', { skip: liveSkipReason, timeout: 180000 }, async () => {
  const m = requireLiveManifest()
  const rig = await createLiveRig(m)
  try {
    const s = await rig.sessions.create({ title: 'live-L3', agent: rig.engine, cwd: rig.dir })
    const connectFrames = []
    const conn = await rig.sessions.connect(s.id, ev => connectFrames.push(ev))

    const r1 = await rig.sessions.run(s.id, 'Reply with exactly the single word ALPHA and nothing else. Do not call any tools.')
    assert.equal(r1.status, 'accepted')
    await waitFor(() => rig.runtime.isRunning(s.id), { timeoutMs: 10000, intervalMs: 10, label: 'L3 r1 active' })
    const r2 = await rig.sessions.run(s.id, 'Reply with exactly the single word BETA and nothing else. Do not call any tools.')
    assert.equal(r2.status, 'queued')
    assert.equal(r2.queue_id, r2.run_id)

    await waitFor(
      () =>
        rig.pluginEvents.some(e => e.data?.run_id === r1.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)) &&
        rig.pluginEvents.some(e => e.data?.run_id === r2.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)),
      { timeoutMs: 120000, label: 'L3 both runs terminal' },
    )
    conn.close()

    const cTerm1 = connectFrames.filter(e => e.run_id === r1.run_id && TERMINAL_CONNECT_EVENTS.includes(e.event))
    const cTerm2 = connectFrames.filter(e => e.run_id === r2.run_id && TERMINAL_CONNECT_EVENTS.includes(e.event))
    assert.deepEqual(cTerm1.map(e => e.event), [CONNECT_EVENTS.completed], `L3 r1 connect terminals: ${JSON.stringify(cTerm1)}`)
    assert.deepEqual(cTerm2.map(e => e.event), [CONNECT_EVENTS.completed], `L3 r2 connect terminals: ${JSON.stringify(cTerm2)}`)

    const pTerm1 = rig.pluginEvents.filter(e => e.data?.run_id === r1.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
    const pTerm2 = rig.pluginEvents.filter(e => e.data?.run_id === r2.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
    assert.deepEqual(pTerm1.map(e => e.type), [PLUGIN_EVENTS.completed])
    assert.deepEqual(pTerm2.map(e => e.type), [PLUGIN_EVENTS.completed])

    const idxR1Done = connectFrames.findIndex(e => e.run_id === r1.run_id && e.event === CONNECT_EVENTS.completed)
    const idxR2Start = connectFrames.findIndex(e => e.run_id === r2.run_id && e.event === CONNECT_EVENTS.started)
    assert.ok(idxR1Done >= 0 && idxR2Start > idxR1Done, `L3 out of order: r1.completed@${idxR1Done}, r2.started@${idxR2Start}`)
  } finally {
    await rig.dispose()
  }
})

test('live L4: stop() cancels an active run with abort.completed + chat.run.stopped', { skip: liveSkipReason, timeout: 180000 }, async () => {
  const m = requireLiveManifest()
  const rig = await createLiveRig(m)
  try {
    const s = await rig.sessions.create({ title: 'live-L4', agent: rig.engine, cwd: rig.dir })
    const connectFrames = []
    const conn = await rig.sessions.connect(s.id, ev => connectFrames.push(ev))

    const r = await rig.sessions.run(
      s.id,
      'Write a detailed 800-word technical essay on the history of UNIX pipes and process scheduling, numbering 25 separate paragraphs from 1 to 25. Do not call any tools.',
    )
    assert.equal(r.status, 'accepted')

    // Wait until session/prompt has actually been sent over ACP (and either a delta arrives or 800 ms elapse)
    await waitFor(
      () => readFramesSafe(rig.frameLog).some(f => f.dir === 'client->agent' && f.frame?.method === 'session/prompt'),
      { timeoutMs: 60000, label: 'L4 session/prompt sent' },
    )
    await waitFor(
      () => connectFrames.some(e => e.run_id === r.run_id && (e.event === 'message.delta' || e.event === 'reasoning.delta' || TERMINAL_CONNECT_EVENTS.includes(e.event))),
      { timeoutMs: 3000, label: 'L4 first delta' },
    ).catch(() => {})

    await rig.sessions.stop(s.id)

    await waitFor(
      () => rig.pluginEvents.some(e => e.data?.run_id === r.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)),
      { timeoutMs: 60000, label: 'L4 stopped terminal' },
    )
    conn.close()

    const cTerms = connectFrames.filter(e => e.run_id === r.run_id && TERMINAL_CONNECT_EVENTS.includes(e.event))
    const pTerms = rig.pluginEvents.filter(e => e.data?.run_id === r.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
    assert.deepEqual(cTerms.map(e => e.event), [CONNECT_EVENTS.stopped], `L4 connect terminals: ${JSON.stringify(cTerms)}`)
    assert.deepEqual(pTerms.map(e => e.type), [PLUGIN_EVENTS.stopped], `L4 plugin terminals: ${JSON.stringify(pTerms)}`)

    const frames = readFramesSafe(rig.frameLog)
    assert.ok(frames.some(f => f.dir === 'client->agent' && f.frame?.method === 'session/cancel'), 'L4 expected session/cancel frame')
    const promptReq = frames.find(f => f.dir === 'client->agent' && f.frame?.method === 'session/prompt')
    const promptRes = promptReq && frames.find(f => f.dir === 'agent->client' && f.frame?.id === promptReq.frame.id)
    assert.equal(promptRes?.frame?.result?.stopReason, 'cancelled', `L4 expected stopReason:"cancelled", got ${JSON.stringify(promptRes?.frame)}`)
  } finally {
    await rig.dispose()
  }
})

test('live L5: kill -9 subprocess fails active run once (run.failed) and next run respawns and succeeds (G13)', { skip: liveSkipReason, timeout: 180000 }, async () => {
  const m = requireLiveManifest()
  const rig = await createLiveRig(m)
  try {
    const s = await rig.sessions.create({ title: 'live-L5', agent: rig.engine, cwd: rig.dir })
    const connectFrames = []
    const conn = await rig.sessions.connect(s.id, ev => connectFrames.push(ev))

    const r1 = await rig.sessions.run(
      s.id,
      'Write a detailed 800-word technical essay on distributed consensus algorithms, numbering 25 separate paragraphs from 1 to 25. Do not call any tools.',
    )
    assert.equal(r1.status, 'accepted')

    await waitFor(
      () =>
        Number.isSafeInteger(rig.adapter.pid) &&
        rig.adapter.pid > 0 &&
        readFramesSafe(rig.frameLog).some(f => f.dir === 'client->agent' && f.frame?.method === 'session/prompt'),
      { timeoutMs: 60000, label: 'L5 session/prompt in flight' },
    )
    const oldPid = rig.adapter.pid
    process.kill(oldPid, 'SIGKILL')

    await waitFor(
      () => rig.pluginEvents.some(e => e.data?.run_id === r1.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type)),
      { timeoutMs: 30000, label: 'L5 r1 failed after SIGKILL' },
    )

    const cTerm1 = connectFrames.filter(e => e.run_id === r1.run_id && TERMINAL_CONNECT_EVENTS.includes(e.event))
    const pTerm1 = rig.pluginEvents.filter(e => e.data?.run_id === r1.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
    assert.deepEqual(cTerm1.map(e => e.event), [CONNECT_EVENTS.failed], `L5 r1 connect terminals: ${JSON.stringify(cTerm1)}`)
    assert.deepEqual(pTerm1.map(e => e.type), [PLUGIN_EVENTS.failed], `L5 r1 plugin terminals: ${JSON.stringify(pTerm1)}`)

    // Next run on the same session must respawn a fresh process and succeed.
    const r2 = await rig.sessions.run(s.id, 'Reply with exactly the single word RECOVERED and nothing else. Do not call any tools.', { wait: true })
    conn.close()

    assert.equal(r2.status, 'completed', `L5 r2 recovery failed: ${r2.error || r2.status}`)
    assert.ok(Number.isSafeInteger(rig.adapter.pid) && rig.adapter.pid > 0 && rig.adapter.pid !== oldPid, `L5 expected new pid !== ${oldPid}, got ${rig.adapter.pid}`)

    const cTerm2 = connectFrames.filter(e => e.run_id === r2.run_id && TERMINAL_CONNECT_EVENTS.includes(e.event))
    const pTerm2 = rig.pluginEvents.filter(e => e.data?.run_id === r2.run_id && TERMINAL_PLUGIN_EVENTS.includes(e.type))
    assert.deepEqual(cTerm2.map(e => e.event), [CONNECT_EVENTS.completed])
    assert.deepEqual(pTerm2.map(e => e.type), [PLUGIN_EVENTS.completed])
  } finally {
    await rig.dispose()
  }
})
