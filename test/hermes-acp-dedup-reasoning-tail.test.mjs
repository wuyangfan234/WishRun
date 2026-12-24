// @tier unit
// hermes-acp: after a reply was already streamed, the Hermes gateway can re-send "💭 reasoning block + the same reply"
// as one more agent_message_chunk. src/harness/acp/hermes-reasoning-tail.mjs drops that tail frame (or cuts it to the
// unstreamed suffix); the adapter applies it to hermes-acp only (across both default and named Hermes profile routers).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  HERMES_REASONING_CODE_RE, HERMES_REASONING_QUOTE_RE, filterHermesReasoningTail, isHermesAcpManifest,
  newReasoningTailState, stripHermesReasoningBlock,
} from '../src/harness/acp/hermes-reasoning-tail.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const msg = (text, messageId = 'm1') => ({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } })
const thought = text => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
const toolCall = id => ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Read', status: 'pending' })
const toolDone = id => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: [] })
const usageUpdate = (used, size) => ({ sessionUpdate: 'usage_update', used, size })

const REPLY = '结论：两个分支都已合并 ✅\n\n- **阻塞**：无。\n- **后续**：无需人工处理。'
const ZH_CODE = `\n\n💭 **推理：**\n\`\`\`\nVerifying a merged commit before reporting.\nAll checks green.\n\`\`\`\n\n${REPLY}`
const EN_CODE = `\n\n💭 **Reasoning:**\n\`\`\`text\nChecking the queue.\n\`\`\`\n\n${REPLY}`
const QUOTE = `💭 **推理：**\n> 先核对分支\n> 再汇报\n\n${REPLY}`
const SUBTEXT = `💭 **Reasoning:**\n-# checking the queue\n-# then reporting\n${REPLY}`

/** Stream `text` as several chunks, then run `tail` through the same state; returns what got out. */
function run(chunks, state = newReasoningTailState()) {
  const out = []
  for (const u of chunks) {
    const r = filterHermesReasoningTail(state, u)
    if (r && r.sessionUpdate === 'agent_message_chunk') out.push(r.content.text)
  }
  return out.join('')
}
const streamOf = (text, messageId = 'm1') => [...text.matchAll(/[\s\S]{1,7}/g)].map(x => msg(x[0], messageId))

test('regexes: Chinese/English fenced block and blockquote/subtext blocks are recognised', () => {
  assert.ok(HERMES_REASONING_CODE_RE.test(ZH_CODE))
  assert.ok(HERMES_REASONING_CODE_RE.test(EN_CODE))
  assert.ok(HERMES_REASONING_QUOTE_RE.test(QUOTE))
  assert.ok(HERMES_REASONING_QUOTE_RE.test(SUBTEXT))
  for (const s of [ZH_CODE, EN_CODE, QUOTE, SUBTEXT]) assert.equal(stripHermesReasoningBlock(s).trim(), REPLY)
  assert.equal(stripHermesReasoningBlock('正文里提到 💭 **推理：** 这个前缀'), null)
  assert.equal(stripHermesReasoningBlock(REPLY), null)
})

test('Chinese fenced block + identical reply after streaming → whole tail frame dropped', () => {
  assert.equal(run([...streamOf(REPLY), msg(ZH_CODE)]), REPLY)
})

test('English fenced block (```text) + identical reply → dropped', () => {
  assert.equal(run([...streamOf(REPLY), msg(EN_CODE)]), REPLY)
})

test('blockquote and -# subtext styles + identical reply → dropped', () => {
  assert.equal(run([...streamOf(REPLY), msg(QUOTE)]), REPLY)
  assert.equal(run([...streamOf(REPLY), msg(SUBTEXT)]), REPLY)
})

test('tail = streamed reply + new suffix (runtime footer) → only the unstreamed suffix goes out', () => {
  const footer = '\n\n---\n⏱ 12.3s · vendor/model-a'
  const state = newReasoningTailState()
  assert.equal(run([...streamOf(REPLY), msg(ZH_CODE + footer)], state), REPLY + footer)
  assert.equal(state.streamed, REPLY + footer, 'the suffix becomes part of the streamed segment')
  // streamed text ending in whitespace does not double it in front of the suffix
  assert.equal(run([...streamOf(REPLY + '\n\n'), msg(`💭 **推理：**\n\`\`\`\nx\n\`\`\`\n\n${REPLY}\n\nfooter`)]), `${REPLY}\n\nfooter`)
  // the suffix is whitespace only → nothing new → dropped
  assert.equal(run([...streamOf(REPLY), msg(ZH_CODE + '\n\n  ')]), REPLY)
})

test('segments: after tool_call / tool_call_update / a new messageId only the current segment is compared', () => {
  const before = '先查一下分支状态。'
  // segment 1 → tool → segment 2 = REPLY; Hermes tail repeats only the final segment → dropped
  assert.equal(run([...streamOf(before), toolCall('c1'), toolDone('c1'), ...streamOf(REPLY, 'm2'), msg(ZH_CODE, 'm2')]), before + REPLY)
  // tail repeating the whole turn (both segments) is NOT the current segment → passes through unchanged
  const whole = `💭 **推理：**\n\`\`\`\nx\n\`\`\`\n\n${before}${REPLY}`
  assert.equal(run([...streamOf(before), toolCall('c1'), ...streamOf(REPLY), msg(whole)]), before + REPLY + whole)
  // tail repeating segment 1 after the tool → segment was reset, so it is not a duplicate of the current one
  const seg1 = `💭 **推理：**\n\`\`\`\nx\n\`\`\`\n\n${before}`
  assert.equal(run([...streamOf(before), toolCall('c1'), msg(seg1)]), before + seg1, 'nothing streamed in this segment yet → kept')
  // messageId change resets: a tail with a new id repeating the old message is kept
  assert.equal(run([...streamOf(REPLY, 'm1'), msg(ZH_CODE, 'm9')]), REPLY + ZH_CODE)
})

test('normal replies that mention 💭 are never trimmed', () => {
  const talk = '「正文 → 💭 推理 → 同样正文」由网关拼接，所以开头多了 `💭 **推理：**` 前缀。'
  assert.equal(run([...streamOf(REPLY), msg(talk)]), REPLY + talk)
  // a reasoning-shaped block whose body differs from what was streamed → kept as is
  const other = `💭 **推理：**\n\`\`\`\nx\n\`\`\`\n\n完全不同的另一段正文`
  assert.equal(run([...streamOf(REPLY), msg(other)]), REPLY + other)
  // first chunk of a turn shaped like the block (nothing streamed yet) → kept
  assert.equal(run([msg(ZH_CODE)]), ZH_CODE)
  // a reply that merely quotes the marker mid-text, then repeats → only exact head-of-chunk blocks count
  const mid = `前言\n${ZH_CODE}`
  assert.equal(run([...streamOf(REPLY), msg(mid)]), REPLY + mid)
})

test('agent_thought_chunk and other kinds pass through untouched', () => {
  const state = newReasoningTailState()
  const t = thought(ZH_CODE)
  assert.equal(filterHermesReasoningTail(state, t), t)
  const u = usageUpdate(1, 2)
  assert.equal(filterHermesReasoningTail(state, u), u)
  assert.equal(filterHermesReasoningTail(null, msg(ZH_CODE)).content.text, ZH_CODE, 'no state → no filtering')
})

test('isHermesAcpManifest: hermes-acp id or hermes engine only', () => {
  assert.equal(isHermesAcpManifest({ id: 'hermes-acp', engine: 'x' }), true)
  assert.equal(isHermesAcpManifest({ id: 'my-hermes', engine: 'hermes' }), true)
  for (const m of [{ id: 'claude-acp', engine: 'claude-code' }, { id: 'codex-acp', engine: 'codex' }, null]) assert.equal(isHermesAcpManifest(m), false)
})

// ── adapter wiring ──────────────────────────────────────────────────────────────────────────────────────────────

function makeManifest(id, engine, args = []) {
  return {
    id, name: id, launch: { command: process.execPath, args },
    _meta: { 'infinite-code': {
      engine, protocol: 'acp', acpProtocolVersion: 1,
      mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false },
      permission: 'allow', capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: true },
    } },
  }
}

function fakeAdapter({ id, engine, script }) {
  const manifest = makeManifest(id, engine)
  const quiet = { info() {}, warn() {}, error() {} }
  let turn = 0
  return createAcpAdapter({
    manifest, log: quiet,
    clientFactory: ({ onNotification }) => ({
      running: true, pid: 1,
      async start() {},
      async initialize() { return { agentInfo: { name: id, version: 't' }, agentCapabilities: { mcpCapabilities: { http: true } } } },
      async request(method) {
        if (method === 'session/new') return { sessionId: 'acp-1' }
        if (method === 'session/prompt') {
          for (const update of script[turn++] || []) onNotification('session/update', { sessionId: 'acp-1', update })
          return { stopReason: 'end_turn' }
        }
        return {}
      },
      notify() {}, async dispose() {},
    }),
  })
}

async function collect(adapter, turns) {
  const out = []
  adapter.onUpdate(e => { if (e.type === 'text.delta' || e.type === 'reasoning.delta' || e.type === 'usage') out.push(e) })
  await adapter.createSession({ sessionId: 'k1', cwd: process.cwd(), mcpServers: [] })
  for (let i = 0; i < turns; i++) await adapter.prompt('k1', `turn ${i}`)
  return out
}

test('adapter: hermes-acp drops the duplicated tail; thought fold and usage_update pass through', async () => {
  const script = [[thought('Verifying a merged commit.'), ...streamOf(REPLY), usageUpdate(120, 4096), msg(ZH_CODE)]]
  const adapter = fakeAdapter({ id: 'hermes-acp', engine: 'hermes', script })
  try {
    const ev = await collect(adapter, 1)
    assert.equal(ev.filter(e => e.type === 'text.delta').map(e => e.text).join(''), REPLY)
    assert.deepEqual(ev.filter(e => e.type === 'reasoning.delta').map(e => e.text), ['Verifying a merged commit.'])
    assert.deepEqual(ev.filter(e => e.type === 'usage').map(e => e.usage), [{ contextUsed: 120, contextSize: 4096 }])
  } finally { await adapter.dispose() }
})

test('adapter: a new prompt() resets the segment (same messageId reused across turns is not compared)', async () => {
  const script = [[...streamOf(REPLY)], [msg(ZH_CODE)]]
  const adapter = fakeAdapter({ id: 'hermes-acp', engine: 'hermes', script })
  try {
    const ev = await collect(adapter, 2)
    assert.equal(ev.filter(e => e.type === 'text.delta').map(e => e.text).join(''), REPLY + ZH_CODE)
  } finally { await adapter.dispose() }
})

test('adapter: compact() resets the segment and drops a duplicated reasoning tail during compaction', async () => {
  const compactReply = '已完成上下文压缩。'
  const compactTail = `💭 **推理：**\n\`\`\`\nSummarizing session.\n\`\`\`\n\n${compactReply}`
  const script = [
    [...streamOf(REPLY)],
    [...streamOf(compactReply), msg(compactTail)],
    [msg(compactTail)],
  ]
  const adapter = fakeAdapter({ id: 'hermes-acp', engine: 'hermes', script })
  try {
    const byTurn = [[], [], []]
    let cur = 0
    adapter.onUpdate(e => { if (e.type === 'text.delta') byTurn[cur].push(e.text) })
    await adapter.createSession({ sessionId: 'k1', cwd: process.cwd(), mcpServers: [] })
    cur = 0
    await adapter.prompt('k1', 'turn 0')
    cur = 1
    await adapter.compact('k1')
    cur = 2
    await adapter.prompt('k1', 'turn 2')
    assert.equal(byTurn[0].join(''), REPLY)
    assert.equal(byTurn[1].join(''), compactReply, 'duplicated reasoning tail during compact() is dropped')
    assert.equal(byTurn[2].join(''), compactTail, 'prompt() after compact() resets segment so first-chunk block is kept')
  } finally { await adapter.dispose() }
})

test('adapter: non-hermes ACP engines (claude-acp / codex-acp) are not touched', async () => {
  for (const spec of [
    { id: 'claude-acp', engine: 'claude-code' },
    { id: 'codex-acp', engine: 'codex' },
  ]) {
    const script = [[...streamOf(REPLY), msg(ZH_CODE)]]
    const adapter = fakeAdapter({ ...spec, script })
    try {
      const ev = await collect(adapter, 1)
      assert.equal(ev.filter(e => e.type === 'text.delta').map(e => e.text).join(''), REPLY + ZH_CODE, spec.id)
    } finally { await adapter.dispose() }
  }
})

// ── Hermes profile router (#141) ────────────────────────────────────────────────────────────────────────────────

function writeFiles(dir, files = {}) {
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), content)
  }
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

test('adapter: hermes profile router filters default, named, and explicit default profiles with session isolation', async t => {
  useEnv(t, { HERMES_HOME: undefined })
  const { root: dir } = tempDir(t, 'ic-hermes-tail-')
  const home = join(dir, 'home')
  const hermesRoot = join(home, '.hermes')
  const alphaHome = join(hermesRoot, 'profiles', 'alpha')
  const betaHome = join(hermesRoot, 'profiles', 'beta')
  writeFiles(hermesRoot, { 'config.yaml': 'model: {}\n', active_profile: 'alpha\n' })
  writeFiles(alphaHome, { 'config.yaml': 'model: {}\n' })
  writeFiles(betaHome, { 'config.yaml': 'model: {}\n' })

  const footer = '\n\n---\n⏱ 4.2s · vendor/model-a'
  const scriptsByProfile = {
    inherited: [[thought('Default reasoning.'), ...streamOf(REPLY), msg(ZH_CODE)]],
    alpha: [[thought('Alpha reasoning.'), ...streamOf(REPLY), msg(EN_CODE + footer)], [msg(ZH_CODE)]],
    beta: [[msg(ZH_CODE)], [...streamOf(REPLY), msg(QUOTE)]],
    'explicit-default': [[...streamOf(REPLY), msg(SUBTEXT)]],
  }
  const spawned = []
  const quiet = { info() {}, warn() {}, error() {} }

  const adapter = createAcpAdapter({
    manifest: makeManifest('hermes-acp', 'hermes', ['acp']),
    cwd: dir,
    env: { HOME: home },
    log: quiet,
    clientFactory: ({ args, env, onNotification }) => {
      const profileKey = !Object.hasOwn(env, 'HERMES_HOME')
        ? 'inherited'
        : env.HERMES_HOME === alphaHome
          ? 'alpha'
          : env.HERMES_HOME === betaHome
            ? 'beta'
            : 'explicit-default'
      spawned.push({ profileKey, args: [...args], hermesHome: env.HERMES_HOME })
      const acpId = `acp-${profileKey}`
      let turn = 0
      return {
        running: true, pid: spawned.length,
        async start() {},
        async initialize() { return { agentInfo: { name: 'hermes-acp', version: 't' }, agentCapabilities: { mcpCapabilities: { http: true } } } },
        async request(method) {
          if (method === 'session/new') return { sessionId: acpId }
          if (method === 'session/prompt') {
            for (const update of scriptsByProfile[profileKey][turn++] || []) {
              onNotification('session/update', { sessionId: acpId, update })
            }
            return { stopReason: 'end_turn' }
          }
          return {}
        },
        notify() {}, async dispose() {},
      }
    },
  })
  t.after(() => adapter.dispose())

  const bySession = new Map()
  adapter.onUpdate(e => {
    if (e.type !== 'text.delta' && e.type !== 'reasoning.delta') return
    if (!bySession.has(e.sessionId)) bySession.set(e.sessionId, [])
    bySession.get(e.sessionId).push(e)
  })
  const textOf = sid => (bySession.get(sid) || []).filter(e => e.type === 'text.delta').map(e => e.text).join('')
  const thoughtOf = sid => (bySession.get(sid) || []).filter(e => e.type === 'reasoning.delta').map(e => e.text)

  // 1. Default inherited profile (empty profile)
  await adapter.createSession({ sessionId: 's-def', cwd: dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: '' } })
  await adapter.prompt('s-def', 'turn 0')
  assert.equal(textOf('s-def'), REPLY)
  assert.deepEqual(thoughtOf('s-def'), ['Default reasoning.'])

  // 2. Named profile 'alpha': strips duplicate + emits unstreamed suffix on turn 1, resets on turn 2
  await adapter.createSession({ sessionId: 's-alpha', cwd: dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'alpha' } })
  await adapter.prompt('s-alpha', 'turn 0')
  assert.equal(textOf('s-alpha'), REPLY + footer)
  assert.deepEqual(thoughtOf('s-alpha'), ['Alpha reasoning.'])
  bySession.set('s-alpha', [])
  await adapter.prompt('s-alpha', 'turn 1')
  assert.equal(textOf('s-alpha'), ZH_CODE, 'named profile resets reasoningTail on new prompt()')

  // 3. Named profile 'beta': isolated from s-def/s-alpha streamed text, then filters its own blockquote tail
  await adapter.createSession({ sessionId: 's-beta', cwd: dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'beta' } })
  await adapter.prompt('s-beta', 'turn 0')
  assert.equal(textOf('s-beta'), ZH_CODE, 'beta first-chunk block is not affected by other profiles streaming REPLY')
  bySession.set('s-beta', [])
  await adapter.prompt('s-beta', 'turn 1')
  assert.equal(textOf('s-beta'), REPLY, 'beta drops its own duplicated blockquote reasoning tail')

  // 4. Explicit 'default' profile child adapter (--profile default)
  await adapter.createSession({ sessionId: 's-root', cwd: dir, mcpServers: [], modelConfig: { harness: 'hermes-acp', profile: 'default' } })
  await adapter.prompt('s-root', 'turn 0')
  assert.equal(textOf('s-root'), REPLY, 'explicit default profile drops duplicated subtext reasoning tail')

  // Confirm router actually spawned isolated adapters for each path
  assert.deepEqual(spawned.map(s => s.profileKey), ['inherited', 'alpha', 'beta', 'explicit-default'])
  assert.equal(spawned[0].hermesHome, undefined)
  assert.equal(spawned[1].hermesHome, alphaHome)
  assert.equal(spawned[2].hermesHome, betaHome)
  assert.equal(spawned[3].hermesHome, hermesRoot)
  assert.deepEqual(spawned[3].args, ['acp', '--profile', 'default'])
})
