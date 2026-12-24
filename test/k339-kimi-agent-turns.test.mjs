// @tier integration @area engine
// #339: Kimi Code answers our session/prompt with end_turn and then keeps working in a turn of its own (a finished
// background task steered in). Pinned here:
//   1. that turn's text, reasoning and tools land in the same assistant message; one terminal event, one
//      message.completed, and nothing is lost after the commit;
//   2. the session stays busy meanwhile: a new message queues and is sent only once the engine is free;
//   3. a prompt refused with turn.agent_busy is resent (bounded, cancellable) and, past the bound, fails as agent_busy;
//   4. stop, process exit and shutdown end either wait at once;
//   5. an ordinary turn waits only for the short handoff, and an engine that does not opt in is not touched at all;
//   6. nothing of a stopped turn is shown or approved, also while the next prompt is unanswered, however long that takes
//      and however the frames are cut into chunks (through the real client, src/acp/client.mjs);
//   7. that holds for a background task the user has stopped until its own notification is over, however many messages
//      are answered in between.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createAcpClient } from '../src/acp/client.mjs'
import { createAcpAdapter, resolveAcpManifest } from '../src/harness/acp/adapter.mjs'
import { AGENT_TURN_DEFAULTS, agentTurnLimits, createAgentTurnWatch, isAgentBusyRejection, isTurnReply } from '../src/harness/acp/agent-turns.mjs'
import { protocolOfManifest, validateHarnessManifest } from '../src/harness/manifest.mjs'
import { createSessionRuntime, TERMINAL_PLUGIN_EVENTS } from '../src/session-runtime.mjs'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const HARNESSES = fileURLToPath(new URL('../harnesses/', import.meta.url))
const KIMI = JSON.parse(readFileSync(join(HARNESSES, 'kimi-acp', 'harness.json'), 'utf8'))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
// Long enough that a test finishing at all proves the wait ended for the asserted reason, not by running out.
const NEVER = 600000
const LIMITS = { handoffMs: 25, unfinishedMs: NEVER, backgroundMs: NEVER, quietMs: NEVER, maxMs: NEVER, busyRetryMs: NEVER, busyMaxMs: NEVER }

const manifest = (agentTurns, launch = { command: process.execPath, args: ['-e', ''] }) => ({
  id: 'kimi-acp', name: 'Kimi', launch,
  _meta: { 'infinite-code': {
    engine: 'kimi', protocol: 'acp', acpProtocolVersion: 1, permission: 'allow', mode: null,
    mcp: { transport: 'http', ignoreAdvertisedCapability: true },
    capabilities: { loadSession: false, resumeSession: true, usage: false, http_mcp: false },
    ...(agentTurns ? { agentTurns } : {}),
  } },
})

const chunk = (kind, text) => ({ sessionUpdate: kind, content: { type: 'text', text } })
const say = text => chunk('agent_message_chunk', text)
const think = text => chunk('agent_thought_chunk', text)
const tool = id => ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Bash', rawInput: { command: 'ls' } })
const toolDone = id => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] })
const USAGE = { sessionUpdate: 'usage_update', used: 10, size: 100 }

/** In-process Kimi: the test decides when each prompt is answered and what the engine sends at any moment. */
function scriptedKimi() {
  const kimi = { prompts: [], cancels: 0, disposed: 0, spawned: 0, onPrompt: null }
  let seq = 0
  let hooks = null
  kimi.factory = opts => {
    let running = false
    return {
      get running() { return running },
      get pid() { return 4242 },
      async start() { running = true; hooks = opts; kimi.spawned++ },
      async initialize() { return { protocolVersion: 1, agentInfo: { name: 'kimi', version: '2.10.1' }, agentCapabilities: { sessionCapabilities: { resume: {} } } } },
      request(method, params, rpc = {}) {
        if (method === 'session/new') return Promise.resolve({ sessionId: `kimi-${++seq}` })
        if (method !== 'session/prompt') return Promise.resolve({})
        const reply = Promise.withResolvers()
        const fail = (message, error) => { rpc.onReply?.({ error: { message, ...error } }); reply.reject(Object.assign(new Error(message), error)) }
        const prompt = {
          sid: params.sessionId,
          text: params.prompt.map(p => p.text).join(''),
          timeoutMs: rpc.timeoutMs,
          at: performance.now(),
          answer(stopReason = 'end_turn') { rpc.onReply?.({ result: { stopReason } }); reply.resolve({ stopReason }) },
          refuse: () => fail('Invalid request: another turn is already in progress', { code: -32600, data: { code: 'turn.agent_busy' } }),
          fail,
          reject: reply.reject,
        }
        kimi.prompts.push(prompt)
        kimi.onPrompt?.(prompt, kimi.prompts.length - 1)
        return reply.promise
      },
      notify(method) { if (method === 'session/cancel') kimi.cancels++ },
      disarmPromptTimeout() {},
      async dispose() { running = false; kimi.disposed++; return true },
    }
  }
  kimi.send = (sid, ...updates) => { for (const update of updates) hooks.onNotification('session/update', { sessionId: sid, update }) }
  kimi.askPermission = sid => hooks.onRequest('session/request_permission', permission(sid))
  kimi.exit = () => hooks.onExit(Object.assign(new Error('ACP process exited (code=1 signal=null)'), { code: 'ACP_EXIT' }))
  return kimi
}

const permission = sid => ({
  sessionId: sid, toolCall: { toolCallId: '9:z', title: 'Bash: rm x' },
  options: [{ optionId: 'approve_once', kind: 'allow_once', name: 'Approve' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
})

/** A child process for createAcpClient. `onFrame` gets what the client writes; `chunk` is one read of its stdout. */
function memoryChild(onFrame) {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242, killed: false, exitCode: null, signalCode: null, stdout: new Readable({ read() {} }), stderr: new Readable({ read() {} }),
    stdin: new Writable({ write(data, _, done) { for (const line of String(data).split('\n').filter(Boolean)) onFrame(JSON.parse(line)); done() } }),
  })
  child.stdin.on('finish', () => { child.exitCode = 0; child.emit('exit', 0, null) })
  child.chunk = (...frames) => child.stdout.push(frames.map(f => `${JSON.stringify({ jsonrpc: '2.0', ...f })}\n`).join(''))
  setImmediate(() => child.emit('spawn'))
  return child
}

/** Kimi behind the real client. The builders make frames for the first session; `chunk` sends them in one read. */
function wiredKimi() {
  const kimi = { prompts: [], answers: [] }
  const sid = 'kimi-1'
  let child = null
  const onFrame = f => {
    if (f.method === 'initialize') child.chunk({ id: f.id, result: { protocolVersion: 1, agentInfo: { name: 'kimi', version: '2.10.1' }, agentCapabilities: {} } })
    else if (f.method === 'session/new') child.chunk({ id: f.id, result: { sessionId: sid } })
    else if (f.method === 'session/prompt') kimi.prompts.push(f)
    else if (!f.method) kimi.answers[f.id] = f.result?.outcome.optionId || f.result?.outcome.outcome
    else if (f.id !== undefined) child.chunk({ id: f.id, result: {} })
  }
  kimi.factory = opts => createAcpClient({ ...opts, spawnAgent: () => (child = memoryChild(onFrame)) })
  // The adapter handles a chunk while it is read; answers and resends are written a few microtasks later.
  kimi.chunk = async (...frames) => { child.chunk(...frames); for (let i = 0; i < 5; i++) await new Promise(setImmediate) }
  kimi.frame = update => ({ method: 'session/update', params: { sessionId: sid, update } })
  kimi.say = text => kimi.frame(say(text))
  kimi.ask = () => ({ id: kimi.answers.push('unanswered') - 1, method: 'session/request_permission', params: permission(sid) })
  kimi.reply = (stopReason = 'end_turn') => ({ id: kimi.prompts.at(-1).id, result: { stopReason } })
  kimi.fail = error => ({ id: kimi.prompts.at(-1).id, error })
  kimi.refuse = () => kimi.fail({ code: -32600, message: 'Invalid request: another turn is already in progress', data: { code: 'turn.agent_busy' } })
  kimi.usage = kimi.frame(USAGE)
  return kimi
}

function rig(t, { limits = LIMITS, adapter: given = null, kimi = scriptedKimi() } = {}) {
  const { root, defer } = tempDir(t, 'ic-k339-')
  const adapter = given?.(root) || createAcpAdapter({ manifest: manifest(limits), clientFactory: kimi.factory, log: quiet })
  const plugin = []
  const runtime = createSessionRuntime({
    dataDir: root, adapters: new Map([['kimi', adapter]]), defaultAgent: 'kimi', log: quiet,
    emitPluginEvent: (type, data) => plugin.push({ type, data }),
  })
  defer(async () => { await runtime.shutdown(); runtime.close(); await adapter.dispose() })
  const session = runtime.createSession({ cwd: root, agent: 'kimi' })
  const sid = session.session_id || session.id
  const connect = []
  runtime.connect(sid, e => connect.push(e))
  const terminals = () => plugin.filter(e => TERMINAL_PLUGIN_EVENTS.includes(e.type)).map(e => ({ type: e.type, ...e.data }))
  return {
    root, kimi, adapter, runtime, sid, connect, terminals,
    replies: () => runtime.messages(sid).messages.filter(x => x.role === 'assistant'),
    completedMessages: () => connect.filter(e => e.event === 'message.completed'),
    prompts: n => waitUntil(() => kimi.prompts.length >= n, { label: `${n} session/prompt` }),
    ended: n => waitUntil(() => terminals().length >= n, { label: `${n} terminal event(s)` }),
  }
}

/** setTimeout and performance.now on one fake clock. Create it before the rig: it must be undone before the teardown. */
function fakeTime(t) {
  let clock = 1000
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const now = t.mock.method(performance, 'now', () => clock)
  t.after(() => { now.mock.restore(); t.mock.timers.reset() })
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate) }
  return {
    settle,
    get ms() { return clock - 1000 },
    async pass(ms) {
      for (let left = ms; left > 0;) {
        const step = Math.min(250, left)
        left -= step
        clock += step
        t.mock.timers.tick(step)
        await settle()
      }
    },
  }
}
const shown = r => r.connect.filter(e => e.event === 'message.delta').map(e => e.text).join('')

/** Runs `first`, whose turn stops mid-work, and lets the engine go on by itself with `trail;`. */
async function startTrailing(r) {
  const run = r.runtime.run(r.sid, 'first')
  await r.prompts(1)
  const p = r.kimi.prompts[0]
  r.kimi.send(p.sid, say('lead;'), tool('1:a'), toolDone('1:a'))
  p.answer()
  r.kimi.send(p.sid, say('trail;'), USAGE)
  return { run, sid: p.sid }
}

const STARTED_ERRORS = [
  ['failed turn', 'Internal error: another turn is already in progress', { code: -32603, data: { code: 'turn.failed' } }],
  ['failed turn without data', 'Internal error: another turn is already in progress', { code: -32603 }],
  ['another JSON-RPC code', 'Invalid request: another turn is already in progress', { code: -32603, data: { code: 'turn.agent_busy' } }],
  ['another data.code', 'Invalid request: another turn is already in progress', { code: -32600, data: { code: 'turn.failed' } }],
  ['the words inside another sentence', 'Invalid request: tool failed: another turn is already in progress in the child agent', { code: -32600 }],
  ['server error', 'another turn is already in progress', { code: -32000 }],
]

// ── 1. The watch, on a fake clock ────────────────────────────────────────────────────────────────────────────

test('watch: how long it waits depends on how the turn ended, and every wait is bounded', async () => {
  const L = { handoffMs: 10, unfinishedMs: 200, backgroundMs: 9000, quietMs: 3000, maxMs: 40000 }
  const settle = async (before, after = [], opts = {}) => {
    let clock = 1000
    const watch = createAgentTurnWatch(L, { now: () => clock })
    for (const u of before) watch.observe(u)
    watch.answered(opts)
    const ends = after.map(u => watch.observe(u) === 'ended')
    const outcome = await watch.settled({ sleep: ms => { clock += ms }, aborted: () => false })
    return { outcome, ms: clock - 1000, updates: watch.updates, ends }
  }
  const pick = ({ outcome, ms }) => [outcome, ms]

  // Nothing follows.
  assert.deepEqual(pick(await settle([tool('a'), toolDone('a'), say('done')])), ['none', L.handoffMs], 'a finished answer waits only for the handoff')
  assert.deepEqual(pick(await settle([say('x'), tool('a'), toolDone('a')])), ['none', L.unfinishedMs], 'stopped after a tool')
  assert.deepEqual(pick(await settle([say('x'), think('hm')])), ['none', L.unfinishedMs], 'stopped while reasoning')
  assert.deepEqual(pick(await settle([])), ['none', L.unfinishedMs], 'ended without a word')
  assert.deepEqual(pick(await settle([tool('a'), say('done')])), ['none', L.backgroundMs], 'a call left open is a background task')
  assert.deepEqual(pick(await settle([say('done')], [USAGE])), ['none', L.handoffMs], "the answered turn's own reading is not another turn")

  // A turn follows.
  assert.deepEqual(pick(await settle([say('done')], [say('more')])), ['ended', L.quietMs], 'no end signal: silence ends it')
  assert.deepEqual(pick(await settle([say('done')], [say('more'), USAGE])), ['ended', L.quietMs], 'a late first reading does not end it')
  assert.deepEqual(pick(await settle([say('done')], [USAGE, say('more'), USAGE])), ['ended', L.handoffMs], 'the second reading does')
  assert.deepEqual(pick(await settle([say('done')], [USAGE, say('more'), tool('b'), toolDone('b'), USAGE])), ['ended', L.unfinishedMs], 'that turn stopped mid-work too')
  assert.deepEqual(pick(await settle([say('done')], [USAGE, tool('b'), say('more'), USAGE])), ['ended', L.backgroundMs], 'that turn left a task in the background too')
  assert.deepEqual(pick(await settle([toolDone('a')], [say('x'), tool('b')])), ['max', L.maxMs], 'an open tool is waited for, up to maxMs')
  assert.deepEqual(pick(await settle([tool('a'), say('later')], [USAGE, say('told'), USAGE])), ['ended', L.handoffMs], 'the notification settles its background task')
  assert.deepEqual(pick(await settle([tool('a'), tool('b'), say('later')], [USAGE, say('told'), USAGE])), ['ended', L.backgroundMs], 'and only that one')

  // A late closing frame of the answered turn's own tool is not another turn, and nothing is left in the background.
  const late = await settle([tool('a'), say('done')], [toolDone('a')])
  assert.deepEqual([...pick(late), late.updates], ['none', L.handoffMs, 0])

  // After a refusal there is no reading of our own to skip.
  assert.deepEqual((await settle([], [say('x'), USAGE], { refused: true })).ends, [false, true])
  assert.deepEqual((await settle([], [say('x'), USAGE])).ends, [false, false])
})

test('watch: a deadline that moves closer during a sleep wakes the sleeper', async () => {
  // `timeline`: [ms after the reply, update]. The sleeper wakes early only when observe() says so, as in the adapter.
  const play = async (before, timeline) => {
    const D = AGENT_TURN_DEFAULTS
    let clock = 0
    const watch = createAgentTurnWatch(D, { now: () => clock })
    for (const u of before) watch.observe(u)
    watch.answered()
    const left = [...timeline]
    const sleep = async ms => {
      const until = clock + ms
      while (left.length && left[0][0] <= until) {
        const [at, u] = left.shift()
        clock = at
        if (watch.observe(u)) return
      }
      clock = until
    }
    return [await watch.settled({ sleep, aborted: () => false }), clock]
  }
  const { quietMs, handoffMs } = AGENT_TURN_DEFAULTS
  // Review round 1: the handoff timer was re-armed at maxMs for the open tool, and nothing cut it short when it closed.
  assert.deepEqual(await play([say('x')], [[5, USAGE], [18, tool('b')], [2000, toolDone('b')], [2001, say('y')]]), ['ended', 2001 + quietMs])
  assert.deepEqual(await play([say('x')], [[18, tool('b')], [20, tool('c')], [2000, toolDone('b')], [30000, toolDone('c')]]), ['ended', 30000 + quietMs], 'the last of two')
  assert.deepEqual(await play([say('x')], [[18, tool('b')], [2000, { ...toolDone('b'), status: 'failed' }]]), ['ended', 2000 + quietMs], 'a failed tool is over too')
  assert.deepEqual(await play([say('x')], [[18, { ...tool('b'), status: 'completed' }]]), ['ended', 18 + quietMs], 'a call that arrives finished was never open')
  // The same for a wait on a background task: the turn it was waiting for has begun, so silence counts from there.
  assert.deepEqual(await play([tool('a'), say('x')], [[5, USAGE], [163000, think('done')], [164000, say('y')]]), ['ended', 164000 + quietMs])
  // That task's call closes after all: no backgroundMs any more, but its notification gets the usual time to begin.
  assert.deepEqual(await play([tool('a'), say('x')], [[5, USAGE], [100000, toolDone('a')]]), ['none', 100000 + handoffMs])
  // A turn that goes on is not cut off by the earlier wake-up.
  assert.deepEqual(await play([say('x')], [[18, tool('b')], [2000, toolDone('b')], [50000, say('y')], [100000, say('z')]]), ['ended', 100000 + quietMs])
})

test('watch: over only on an end signal or when nothing ever began; a running turn or a background task is never timed out', () => {
  const L = AGENT_TURN_DEFAULTS
  const make = (before, after, answered) => {
    const w = { ms: 0 }
    w.watch = createAgentTurnWatch(L, { now: () => w.ms })
    for (const u of before) w.watch.observe(u)
    w.watch.answered(answered)
    for (const u of after) w.watch.observe(u)
    w.at = ms => { w.ms = ms; return w.watch.over }
    return w
  }
  const LONG = L.maxMs * 10
  const quietEnd = make([say('x')], [USAGE])
  assert.deepEqual([0, L.handoffMs - 1, L.handoffMs].map(quietEnd.at), [false, false, true], 'nothing began')
  const midWork = make([tool('a'), toolDone('a')], [USAGE])
  assert.deepEqual([L.unfinishedMs - 1, L.unfinishedMs].map(midWork.at), [false, true])
  assert.deepEqual([0, LONG].map(make([say('x')], [USAGE, say('y')]).at), [false, false], 'silence does not end a running turn')
  assert.deepEqual([0, LONG].map(make([tool('a'), say('x')], [USAGE]).at), [false, false], 'the notification of a task is still to come')
  assert.equal(make([say('x')], [USAGE, say('y'), USAGE]).at(0), true, 'the end signal')
  assert.equal(make([say('x')], [USAGE, say('y'), USAGE, say('z')]).at(LONG), false, 'and another turn')
  assert.equal(make([tool('a'), tool('b')], [USAGE, say('y'), USAGE]).at(LONG), false, 'one of two tasks')
  const refused = make([], [], { refused: true })
  assert.deepEqual([refused.at(LONG), refused.watch.running], [false, true], 'a refusal says that a turn is running')
  refused.watch.observe(USAGE)
  assert.equal(refused.at(LONG), true)
  refused.watch.busy()
  assert.equal(refused.at(LONG * 2), false, 'refused again')
})

test('watch: what an answered prompt settles, and what it leaves', () => {
  const left = (tasks, during, how) => {
    const watch = createAgentTurnWatch(AGENT_TURN_DEFAULTS, { now: () => 0 })
    for (let i = 0; i < tasks; i++) watch.observe(tool(`1:${i}`))
    watch.answered()
    for (const u of [USAGE, ...during]) watch.observe(u)
    return [watch.passed(how), watch.backgroundTasks, watch.running, watch]
  }
  const free = { blocked: false, taken: true }
  assert.deepEqual(left(2, [say('its own')], free).slice(0, 3), [true, 2, false], 'an answer settles no task')
  assert.deepEqual(left(1, [say('told'), USAGE, say('its own')], free).slice(0, 3), [false, 0, false])
  assert.deepEqual(left(2, [say('told')], { blocked: true, taken: true }).slice(0, 3), [true, 1, false], 'that turn made way')
  assert.deepEqual(left(2, [say('told')], { blocked: true, taken: false }).slice(0, 3), [true, 2, true], 'that turn runs on')
  assert.deepEqual(left(1, [tool('2:x')], free).slice(0, 3), [true, 2, false], 'its own task is waited for as well')
  assert.equal(left(0, [say('told'), USAGE, tool('2:x')], free)[0], false, 'but is no stopped task')
  for (const taken of [true, false]) {
    const watch = left(1, [], { blocked: false, taken })[3]
    assert.deepEqual([watch.observe(USAGE), watch.backgroundTasks], ['', 1], "the prompt's own reading")
    assert.deepEqual([watch.observe(USAGE), watch.backgroundTasks, watch.over], ['ended', 0, true], "the task's")
  }
})

test('only the answer of a turn proves that the prompt was taken', () => {
  const reply = stopReason => ({ result: { stopReason } })
  for (const reason of ['end_turn', 'max_tokens', 'refusal']) assert.equal(isTurnReply('do it', reply(reason)), true, reason)
  for (const [text, frame] of [
    ['do it', reply('cancelled')], ['do it', reply('')], ['do it', { result: {} }], ['do it', { result: null }], ['do it', { error: { code: -32603 } }], ['do it', undefined],
    ['/usage', reply('end_turn')], [' \n/compact now', reply('end_turn')],
  ]) assert.equal(isTurnReply(text, frame), false, JSON.stringify([text, frame]))
})

test('manifest: only kimi-acp opts in; limits are validated by both manifest layers', () => {
  for (const id of readdirSync(HARNESSES, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)) {
    const raw = JSON.parse(readFileSync(join(HARNESSES, id, 'harness.json'), 'utf8'))
    validateHarnessManifest(raw)
    if (protocolOfManifest(raw) !== 'acp') { assert.equal(raw._meta['infinite-code'].agentTurns, undefined, id); continue }
    const { agentTurns } = resolveAcpManifest(raw)
    if (id === 'kimi-acp') assert.deepEqual({ ...agentTurns }, { ...AGENT_TURN_DEFAULTS })
    else assert.equal(agentTurns, null, id)
  }
  const kimi = JSON.parse(readFileSync(join(HARNESSES, 'kimi-acp', 'harness.json'), 'utf8'))
  for (const bad of [[], 'on', { nope: 1 }, { quietMs: 0 }, { quietMs: 1.5 }, { maxMs: 2 ** 31 }]) {
    const m = structuredClone(kimi)
    m._meta['infinite-code'].agentTurns = bad
    for (const check of [validateHarnessManifest, resolveAcpManifest]) {
      assert.throws(() => check(m), err => err.code === 'HARNESS_MANIFEST_INVALID' && /agentTurns/.test(err.message), JSON.stringify(bad))
    }
  }
  assert.equal(agentTurnLimits(null, () => assert.fail('must not fail')), null)
  const stream = JSON.parse(readFileSync(join(HARNESSES, 'cursor-cli', 'harness.json'), 'utf8'))
  stream._meta['infinite-code'].agentTurns = {}
  assert.throws(() => validateHarnessManifest(stream), /agentTurns: is ACP-only/)
})

test('only the engine\'s own refusal counts as busy: a local error with the same text never causes a resend', () => {
  const text = 'Invalid request: another turn is already in progress'
  assert.equal(isAgentBusyRejection(Object.assign(new Error('x'), { code: -32600, data: { code: 'turn.agent_busy' } })), true)
  assert.equal(isAgentBusyRejection(Object.assign(new Error(text), { code: -32600 })), true)
  assert.equal(isAgentBusyRejection(new Error(text)), false)
  assert.equal(isAgentBusyRejection(Object.assign(new Error(text), { code: 'ACP_TIMEOUT' })), false)
  assert.equal(isAgentBusyRejection(Object.assign(new Error('x'), { code: -32600, data: { code: 'session.occupied' } })), false)
  // Review round 1: only a refusal before the start may be resent. The same words elsewhere prove nothing.
  for (const [why, message, error] of STARTED_ERRORS) assert.equal(isAgentBusyRejection(Object.assign(new Error(message), error)), false, why)
  for (const nothing of [null, undefined, text]) assert.equal(isAgentBusyRejection(nothing), false)
})

// ── 2. Adapter + SessionRuntime against a real agent process ─────────────────────────────────────────────────

test('real process: output after end_turn stays in one message, a new message queues and runs afterwards', async t => {
  let log
  const r = rig(t, {
    adapter: root => {
      log = join(root, 'frames.jsonl')
      return createAcpAdapter({ manifest: manifest(LIMITS, { command: process.execPath, args: [FAKE_AGENT], env: { FAKE_ACP_LOG: log } }), log: quiet })
    },
  })
  const sent = () => readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter(f => f.method === 'session/prompt').length
  const gate = createFileGate(r.root, 'turn')
  const first = r.runtime.run(r.sid, `go agentturn=${gate.releasePath}`)
  assert.equal(first.status, 'accepted')
  // The reply and trail-1 were one stdout write: end_turn is already behind us here.
  await waitUntil(() => r.connect.some(e => e.event === 'message.delta' && e.text === 'trail-1;'), { label: 'trailing text' })
  const second = r.runtime.run(r.sid, 'second')
  assert.equal(second.status, 'queued')
  assert.equal(r.runtime.getSession(r.sid).is_working ?? r.runtime.isRunning(r.sid), true)
  assert.deepEqual(r.terminals(), [])
  assert.equal(sent(), 1, 'nothing is sent to the busy engine')

  gate.release()
  await r.ended(2)
  assert.deepEqual(r.terminals().map(e => [e.type, e.run_id]), [['chat.run.completed', first.run_id], ['chat.run.completed', second.run_id]])
  const [reply, next, ...rest] = r.replies()
  assert.equal(reply.content, 'lead;trail-1;trail-end')
  assert.equal(reply.reasoning, 'trail-thought')
  const calls = reply.tool_calls || reply.toolCalls
  assert.deepEqual(calls.map(c => c.id), ['1:a', '2:b'])
  assert.ok(calls.every(c => c.resultBytes > 0 && !c.error), 'both tools are recorded as finished')
  assert.match(next.content, /echo:second$/)
  assert.deepEqual(rest, [])
  assert.deepEqual(r.completedMessages().map(e => e.run_id), [first.run_id, second.run_id])
  assert.equal(sent(), 2, 'the queued message was sent once and never refused')
})

// ── 3. Following the engine's own turn ───────────────────────────────────────────────────────────────────────

test('two agent-started turns in a row are both kept; the run ends on the end signal, not on silence', async t => {
  const r = rig(t)
  const { sid } = await startTrailing(r)
  r.kimi.send(sid, tool('2:b'), toolDone('2:b'), USAGE) // stopped mid-work again: another notification follows
  r.kimi.send(sid, think('again'), say('last'), USAGE)
  await r.ended(1)
  assert.equal(r.replies().length, 1)
  assert.equal(r.replies()[0].content, 'lead;trail;last')
  assert.equal(r.completedMessages().length, 1)
  r.kimi.send(sid, say('too late'))
  assert.equal(r.terminals().length, 1)
})

// The recorded case (Kimi 2.10.1, prompt 59): a test gate moved to the background, "waiting for it" as the last text, and
// 163 s later a turn with the result. Its Bash call never gets a closing frame.
test('a task left in the background keeps the run open until its notification turn is over', async t => {
  const r = rig(t)
  r.runtime.run(r.sid, 'first')
  await r.prompts(1)
  const p = r.kimi.prompts[0]
  r.kimi.send(p.sid, tool('1:gate'), say('waiting for the gate;'))
  p.answer()
  r.kimi.send(p.sid, USAGE)
  await waitUntil(() => r.connect.some(e => e.event === 'status.update' && /1 个后台任务未结束/.test(e.text)), { label: 'background status' })
  await new Promise(resolve => setTimeout(resolve, LIMITS.handoffMs * 3)) // well past the handoff
  assert.deepEqual(r.terminals(), [])
  assert.equal(r.runtime.run(r.sid, 'later').status, 'queued')
  r.kimi.send(p.sid, think('it is done'), tool('2:b'), toolDone('2:b'), say('gate passed'), USAGE)
  await r.prompts(2)
  assert.equal(r.replies()[0].content, 'waiting for the gate;gate passed')
  assert.deepEqual(r.terminals().map(e => e.type), ['chat.run.completed'])
  r.kimi.send(p.sid, say('bye'))
  r.kimi.prompts[1].answer()
  await r.ended(2)
})

test('default limits: a tool that ends without an end signal releases the queue after quietMs, not after maxMs', async t => {
  const time = fakeTime(t)
  const r = rig(t, { limits: {} })
  r.runtime.run(r.sid, 'first')
  await time.settle()
  const p = r.kimi.prompts[0]
  r.kimi.send(p.sid, say('lead;'))
  p.answer()
  r.kimi.send(p.sid, USAGE)
  await time.pass(18)
  r.kimi.send(p.sid, tool('2:b'))
  assert.equal(r.runtime.run(r.sid, 'later').status, 'queued')
  await time.pass(1982) // the handoff timer has fired and now waits for the open tool
  r.kimi.send(p.sid, toolDone('2:b'), say('trail'))
  await time.pass(AGENT_TURN_DEFAULTS.quietMs - 1)
  assert.deepEqual(r.terminals(), [])
  assert.equal(r.kimi.prompts.length, 1)
  await time.pass(1)
  assert.deepEqual(r.terminals().map(e => e.type), ['chat.run.completed'])
  assert.equal(r.replies()[0].content, 'lead;trail')
  assert.equal(r.kimi.prompts[1]?.text, 'later')
  r.kimi.prompts[1].answer('cancelled') // leaves nothing for the teardown to wait for
  await time.settle()
})

test('without an end signal the silence window ends the run', async t => {
  const r = rig(t, { limits: { ...LIMITS, quietMs: 40 } })
  await startTrailing(r)
  await r.ended(1)
  assert.equal(r.terminals()[0].type, 'chat.run.completed')
  assert.equal(r.replies()[0].content, 'lead;trail;')
})

test('stop during an agent-started turn: stopped at once, its later output and approvals are refused', async t => {
  const r = rig(t)
  const { run, sid } = await startTrailing(r)
  assert.equal((await r.kimi.askPermission(sid)).outcome.optionId, 'approve_once', 'approved while the run follows the turn')
  assert.equal((await r.runtime.stop(r.sid)).stopped, true)
  assert.equal(await r.runtime.waitForStop(r.sid), true)
  await r.ended(1)
  assert.deepEqual(r.terminals().map(e => [e.type, e.run_id]), [['chat.run.stopped', run.run_id]])
  assert.equal(r.replies()[0].content, 'lead;trail;')
  assert.equal(r.kimi.cancels, 1)

  // Kimi keeps running the turn. It gets no approval, and nothing it says reaches the next run.
  assert.equal((await r.kimi.askPermission(sid)).outcome.outcome, 'cancelled')
  r.runtime.run(r.sid, 'second')
  await r.prompts(2)
  r.kimi.prompts[1].refuse()
  await waitUntil(() => r.connect.some(e => e.event === 'status.update' && /等待空闲后自动重发/.test(e.text)), { label: 'busy status' })
  assert.equal((await r.kimi.askPermission(sid)).outcome.outcome, 'cancelled')
  r.kimi.send(sid, say('ghost'), USAGE)
  await r.prompts(3)
  assert.equal((await r.kimi.askPermission(sid)).outcome.optionId, 'approve_once', 'the new turn is approved again')
  r.kimi.send(sid, say('fresh'))
  r.kimi.prompts[2].answer()
  await r.ended(2)
  assert.equal(r.replies()[1].content, 'fresh')
})

// Review round 1: sending used to clear the stopped state, and only the awaiting code put it back after a refusal.
test('stop, then a new message: nothing of the stopped turn gets through before, with or after the refusal', async t => {
  const r = rig(t)
  const { sid } = await startTrailing(r)
  await r.runtime.stop(r.sid)
  await r.ended(1)
  const before = shown(r)
  r.runtime.run(r.sid, 'second')
  await r.prompts(2)
  // One chunk: everything is handled in this call stack, before any await in the adapter goes on.
  const early = r.kimi.askPermission(sid)
  r.kimi.send(sid, say('ghost-1;'), tool('2:b'))
  r.kimi.prompts[1].refuse()
  const late = r.kimi.askPermission(sid)
  r.kimi.send(sid, say('ghost-2;'), toolDone('2:b'))
  assert.deepEqual((await Promise.all([early, late])).map(a => a.outcome.outcome), ['cancelled', 'cancelled'])
  assert.equal(shown(r), before)
  assert.equal(r.connect.filter(e => e.event === 'tool.started').length, 1, "only the answered turn's own")

  r.kimi.send(sid, USAGE) // the stopped turn is over, so the resent prompt is no longer isolated
  await r.prompts(3)
  r.kimi.send(sid, say('fresh;'))
  assert.equal(shown(r), `${before}fresh;`)
  assert.equal((await r.kimi.askPermission(sid)).outcome.optionId, 'approve_once')
  r.kimi.prompts[2].answer()
  await r.ended(2)
  assert.equal(r.replies()[1].content, 'fresh;')
  assert.deepEqual(r.terminals().map(e => e.type), ['chat.run.stopped', 'chat.run.completed'])
})

test('a stopped run with a background task still out stays isolated after its first notification turn', async t => {
  const r = rig(t)
  r.runtime.run(r.sid, 'first')
  await r.prompts(1)
  const { sid } = r.kimi.prompts[0]
  r.kimi.send(sid, tool('1:a'), tool('1:b'), say('waiting;'))
  r.kimi.prompts[0].answer()
  r.kimi.send(sid, USAGE)
  await waitUntil(() => r.connect.some(e => e.event === 'status.update' && /2 个后台任务未结束/.test(e.text)), { label: 'background status' })
  await r.runtime.stop(r.sid)
  await r.ended(1)
  r.kimi.send(sid, say('told a'), USAGE)
  assert.equal((await r.kimi.askPermission(sid)).outcome.outcome, 'cancelled', 'the second notification is still to come')
  r.kimi.send(sid, say('told b'), USAGE)
  assert.equal((await r.kimi.askPermission(sid)).outcome.outcome, 'cancelled', 'both are over, but no run is there to ask for it')
  assert.equal(shown(r), 'waiting;')
  r.runtime.run(r.sid, 'second')
  await r.prompts(2)
  r.kimi.send(sid, say('fresh'))
  assert.equal(shown(r), 'waiting;fresh')
  assert.equal((await r.kimi.askPermission(sid)).outcome.optionId, 'approve_once', 'the new turn is approved')
  r.kimi.prompts[1].answer()
  await r.ended(2)
})

// ── 3b. After a stop, through the real client ────────────────────────────────────────────────────────────────
// Review round 2: the client used to enter an approval request one microtask late, after the frames behind it in the same
// chunk, and a prompt not refused within 5 s counted as taken. A test that calls onRequest itself sees neither.

test('real client: a request is entered in wire order, and always answered', async () => {
  const seen = []
  const written = []
  const handlers = {
    sync: () => 'plain', nothing: () => undefined, later: async () => 'awaited',
    throws: () => { throw new Error('sync') }, rejects: async () => { throw new Error('async') },
  }
  const child = memoryChild(f => written.push(f))
  const client = createAcpClient({
    log: quiet, spawnAgent: () => child,
    onNotification: method => seen.push(method),
    onRequest: method => { seen.push(method); return handlers[method]() },
  })
  await client.start()
  const reply = client.request('ours', {}, { onReply: () => seen.push('reply') })
  child.chunk({ id: 1, method: 'sync' }, { method: 'note-1' }, { id: 2, method: 'throws' }, { id: written[0].id, result: {} }, { id: 3, method: 'later' }, { method: 'note-2' }, { id: 4, method: 'rejects' }, { id: 5, method: 'nothing' })
  await reply
  await new Promise(setImmediate)
  assert.deepEqual(seen, ['sync', 'note-1', 'throws', 'reply', 'later', 'note-2', 'rejects', 'nothing'])
  const answers = Object.fromEntries(written.slice(1).map(f => [f.id, f.error ? [f.error.code, f.error.message] : f.result]))
  assert.deepEqual(answers, { 1: 'plain', 2: [-32601, 'sync'], 3: 'awaited', 4: [-32601, 'async'], 5: null })
  assert.equal(await client.dispose({ timeoutMs: 1000 }), true)
})

// `turn`: a turn the engine started is running when the user stops. `task`: the run only waits for a background task.
const STOPS = {
  turn: k => [k.say('lead;'), k.frame(tool('1:a')), k.frame(toolDone('1:a')), k.reply(), k.usage, k.say('trail;')],
  task: k => [k.frame(tool('1:gate')), k.say('lead;'), k.reply(), k.usage],
}

/** Runs `first`, stops it as described, and sends `second`. `isolated()` checks that nothing got through since. */
async function stopAndSend(t, how, limits = LIMITS) {
  const kimi = wiredKimi()
  const adapter = limits === KIMI ? () => createAcpAdapter({ manifest: KIMI, clientFactory: kimi.factory, log: quiet }) : null
  const r = rig(t, { limits, kimi, adapter })
  const k = r.kimi
  const next = async text => {
    const n = k.prompts.length
    r.runtime.run(r.sid, text)
    for (let i = 0; i < 50 && k.prompts.length === n; i++) await new Promise(setImmediate)
    assert.equal(k.prompts.length, n + 1, `${text} was sent`)
  }
  await next('first')
  await k.chunk(...STOPS[how](k))
  await r.runtime.stop(r.sid)
  await k.chunk()
  assert.deepEqual(r.terminals().map(e => e.type), ['chat.run.stopped'])
  const events = () => r.connect.filter(e => /^(message\.delta|reasoning\.delta|tool\.)/.test(e.event)).length
  let before = events()
  await next('second')
  return {
    ...r, k, next,
    /** What `action` shows is meant to be shown. */
    async shows(action) { await action(); before = events() },
    isolated(asked, why) {
      assert.deepEqual(k.answers, Array(asked).fill('cancelled'), why)
      assert.equal(events(), before, why)
    },
  }
}

const GHOST = k => [k.ask(), k.frame(think('ghost')), k.say('ghost;'), k.frame(tool('2:g')), k.frame(toolDone('2:g'))]
const REFUSED = {
  'refusal between two approvals': k => [[...GHOST(k), k.refuse(), ...GHOST(k)]],
  'refusal, end signal, approval': k => [[...GHOST(k), k.refuse(), k.usage, ...GHOST(k)]],
  'end signal, approval, refusal': k => [[...GHOST(k), k.usage, ...GHOST(k), k.refuse()]],
  'end signal, refusal, approval': k => [[...GHOST(k), k.usage, k.refuse(), ...GHOST(k)]],
  'approval, then the end signal in another chunk': k => [GHOST(k), [k.usage], GHOST(k), [k.refuse()]],
  'end signal, then the approval in another chunk': k => [[k.usage], GHOST(k), [k.refuse()], GHOST(k)],
}
for (const how of Object.keys(STOPS)) {
  for (const [name, chunks] of Object.entries(REFUSED)) {
    test(`stopped ${how}, next prompt refused: ${name}`, async t => {
      const s = await stopAndSend(t, how)
      const { k } = s
      for (const frames of chunks(k)) await k.chunk(...frames)
      s.isolated(2, name)
      // busyRetryMs is NEVER: the prompt is sent again on an end signal after the refusal, and is then an ordinary one.
      if (k.prompts.length === 2) await k.chunk(k.usage)
      assert.equal(k.prompts.length, 3, 'sent again')
      s.isolated(2, name)
      await k.chunk(k.ask(), k.say('fresh'))
      assert.equal(k.answers.at(-1), 'approve_once')
      await k.chunk(k.reply())
      await s.ended(2)
      assert.equal(s.replies().at(-1).content, 'fresh')
    })
  }

  test(`stopped ${how}, next prompt refused late: no time makes the stopped turn's frames the prompt's own`, async t => {
    const time = fakeTime(t)
    const s = await stopAndSend(t, how, {})
    const { k } = s
    let asked = 0
    for (const wait of [1, 4998, 2, 249, 60000, 300000]) { // 5.25 s is the reviewed case; the others lie around the old bound
      await time.pass(wait)
      await k.chunk(...GHOST(k))
      s.isolated(++asked, `${time.ms} ms`)
    }
    await k.chunk(...GHOST(k), k.refuse(), ...GHOST(k))
    s.isolated(asked += 2, 'refused')
    await k.chunk(k.usage)
    await k.chunk(k.say('fresh'), k.reply())
    await time.pass(AGENT_TURN_DEFAULTS.handoffMs)
    assert.equal(s.replies().at(-1).content, 'fresh')
    assert.equal(s.terminals().at(-1).type, 'chat.run.completed')
  })
}

const notes = s => s.connect.filter(e => e.event === 'status.update').map(e => e.text)

test('stopped turn, next prompt taken: what follows the end signal is shown with the reply, what precedes it never', async t => {
  const s = await stopAndSend(t, 'turn')
  const { k } = s
  await k.chunk(...GHOST(k), k.usage, k.say('a;'), k.frame(tool('3:a')), k.frame({ ...toolDone('3:a'), status: 'in_progress' }), k.ask())
  s.isolated(2, 'the end signal alone does not say that the prompt was taken')
  await k.chunk(k.frame(toolDone('3:a')), k.say('b'), k.reply(), k.usage)
  await s.ended(2)
  assert.equal(s.replies().at(-1).content, 'a;b')
  const tools = s.connect.filter(e => e.event.startsWith('tool.') && e.call_id !== '1:a').map(e => [e.event, e.call_id])
  assert.deepEqual(tools, [['tool.started', '3:a'], ['tool.completed', '3:a']])
  assert.ok(!notes(s).some(text => /已丢弃/.test(text)))
  await s.next('third')
  await k.chunk(k.ask(), k.say('live'))
  assert.deepEqual([k.answers.at(-1), shown(s).slice(-4)], ['approve_once', 'live'], 'an answered turn ends the isolation')
  await k.chunk(k.reply())
})

for (const how of Object.keys(STOPS)) {
  test(`stopped ${how}, next prompt taken after further turns of the engine's own: only what follows the last one is shown`, async t => {
    const s = await stopAndSend(t, how)
    const { k } = s
    await k.chunk(...GHOST(k), k.usage, ...GHOST(k))
    await k.chunk(k.usage, k.say('fresh'))
    s.isolated(2, 'not answered yet')
    await k.chunk(k.reply())
    await s.ended(2)
    assert.equal(s.replies().at(-1).content, 'fresh')
    assert.ok(!s.connect.some(e => e.call_id === '2:g'))
  })
}

test('stopped turn over, next prompt refused by a turn that shows nothing: the resent prompt is isolated too', async t => {
  const s = await stopAndSend(t, 'turn', { ...LIMITS, busyRetryMs: 1 })
  const { k } = s
  await k.chunk(k.usage, k.refuse())
  await s.prompts(3)
  await k.chunk(...GHOST(k))
  s.isolated(1, 'the turn that refused the prompt has not ended')
  await k.chunk(k.usage, k.say('fresh'), k.reply())
  await s.ended(2)
  assert.equal(s.replies().at(-1).content, 'fresh')
})

test('stopped turn without an end signal: a taken prompt loses its output, says so, and ends the isolation', async t => {
  const s = await stopAndSend(t, 'turn', { ...LIMITS, unfinishedMs: 20 })
  const { k } = s
  await k.chunk(k.say('whose?'), k.ask(), k.reply())
  s.isolated(1, 'taken, but nothing says where the stopped turn ended')
  assert.ok(notes(s).some(text => /已丢弃/.test(text)))
  await s.ended(2)
  await s.next('third')
  await k.chunk(k.ask(), k.say('live'))
  assert.deepEqual([k.answers.at(-1), shown(s).slice(-4)], ['approve_once', 'live'])
  await k.chunk(k.reply())
})

test('stopped while waiting for a background task, next prompt taken: shown with the reply, no approval, not taken for silence', async t => {
  const s = await stopAndSend(t, 'task')
  const { k } = s
  const clock = () => { const x = s.runtime.getSession(s.sid); return [x.prompt_started_at, x.last_activity_at] }
  await k.chunk(k.say('a;'), k.ask())
  s.isolated(1, 'the notification turn of the task may have begun')
  assert.equal(notes(s).filter(text => /一并显示/.test(text)).length, 1)
  const [started, active] = clock()
  await new Promise(resolve => setTimeout(resolve, 5))
  await k.chunk(k.frame({ ...toolDone('3:a'), status: 'in_progress' }), k.say('b'))
  const later = clock()
  assert.ok(later[0] > started && later[1] > active, 'neither the zero-output nor the stall clock runs on')
  await k.chunk(k.reply())
  await s.ended(2)
  assert.equal(s.replies().at(-1).content, 'a;b')
  await k.chunk(k.usage)
  await s.next('third')
  await k.chunk(k.ask())
  assert.equal(k.answers.at(-1), 'cancelled', 'the task has not reported yet')
  await k.chunk(k.usage, k.say('c'), k.reply(), k.usage)
  await s.ended(3)
  await s.next('fourth')
  await k.chunk(k.ask())
  assert.equal(k.answers.at(-1), 'approve_once')
  await k.chunk(k.reply())
})

// ── 3c. A background task the user has stopped outlives the messages that follow (review round 3) ────────────────
// The answer of a new message used to end the whole isolation, and the message's own usage_update counted as the task's.

/** The notification turn of the stopped task, without its end signal. */
const OLD = k => [k.say('old_task;'), k.frame(tool('2:old')), k.ask(), k.frame(toolDone('2:old')), k.say('old_done;')]
const reply = s => s.replies().at(-1).content

/** The restriction is gone: shown while it arrives, and approved. */
async function unrestricted(s, text) {
  const { k } = s
  await s.next(text)
  await k.chunk(k.ask(), k.say(`${text};`))
  assert.equal(k.answers.at(-1), 'approve_once', text)
  assert.ok(shown(s).endsWith(`${text};`), `${text} is shown before its reply`)
  await k.chunk(k.reply(), k.usage)
}

for (const [when, ms] of [['18 ms', 18], ['163 s', 163000]]) {
  test(`shipped Kimi manifest: a stopped task reports ${when} after the next message was answered`, async t => {
    const time = fakeTime(t)
    const s = await stopAndSend(t, 'task', KIMI)
    const { k } = s
    await k.chunk(k.say('fresh;'), k.reply(), k.usage)
    await time.pass(ms)
    const before = s.connect.length
    await k.chunk(...OLD(k))
    const answers = [...k.answers]
    const events = s.connect.length - before
    await k.chunk(k.usage)
    await time.pass(AGENT_TURN_DEFAULTS.handoffMs)
    assert.deepEqual([answers, reply(s)], [['cancelled'], 'fresh;'])
    assert.equal(events, 0, 'nothing of it reaches the session')
    assert.deepEqual(s.terminals().map(e => e.type), ['chat.run.stopped', 'chat.run.completed'])

    await unrestricted(s, 'third')
    await time.pass(AGENT_TURN_DEFAULTS.handoffMs)
    assert.equal(reply(s), 'third;')
    assert.equal(s.terminals().length, 3)
  })
}

// Kimi sends a reading for every turn that ran, some 25 ms after its reply; a notification turn has shown up after 18.
const OWN_READING = {
  'in one chunk with the reply': k => [[k.usage, ...OLD(k)]],
  'after the notification turn has begun': k => [[...OLD(k)], [k.usage], OLD(k)],
  'never': k => [OLD(k)],
}
for (const [name, chunks] of Object.entries(OWN_READING)) {
  test(`a stopped task and the answered message's own reading: ${name}`, async t => {
    const s = await stopAndSend(t, 'task', { ...LIMITS, unfinishedMs: 20 })
    const { k } = s
    const [first, ...rest] = chunks(k)
    await k.chunk(k.say('fresh;'), k.reply(), ...first)
    for (const frames of rest) await k.chunk(...frames)
    await s.ended(2)
    assert.equal(reply(s), 'fresh;')
    assert.deepEqual([...new Set(k.answers)], ['cancelled'])
    await k.chunk(k.usage)
    if (name !== 'never') return unrestricted(s, 'third')
    // The only reading was the task's and passed for the message's. The turn was seen running, so the next answer ends it.
    await s.next('third')
    await k.chunk(k.say('third;'), k.reply(), k.usage)
    await s.ended(3)
    assert.ok(notes(s).some(text => /已丢弃/.test(text)))
    await unrestricted(s, 'fourth')
  })
}

test('a message the user stops, or that fails, has a reading of its own too: it settles no stopped task', async t => {
  for (const [why, end] of [
    ['stopped', async s => { const stop = s.runtime.stop(s.sid); await s.k.chunk(s.k.reply('cancelled')); await stop }],
    ['failed', s => s.k.chunk(s.k.fail({ code: -32603, message: 'Internal error', data: { code: 'turn.failed' } }))],
  ]) {
    await t.test(why, async t => {
      const s = await stopAndSend(t, 'task')
      const { k } = s
      await k.chunk(k.say('part;'))
      await end(s)
      await s.ended(2)
      await k.chunk(k.usage)
      await s.next('third')
      await k.chunk(k.say('third;'), k.reply(), k.usage)
      await s.ended(3)
      assert.equal(reply(s), 'third;')
      await k.chunk(...OLD(k))
      assert.deepEqual([k.answers, reply(s)], [['cancelled'], 'third;'])
      await k.chunk(k.usage)
      await unrestricted(s, 'fourth')
    })
  }
})

test('every message is held while the stopped task is out, and the task ends the restriction whenever it reports', async t => {
  const s = await stopAndSend(t, 'task')
  const { k } = s
  for (const [i, text] of ['second', 'third'].entries()) {
    if (i) await s.next(text)
    await k.chunk(k.say(`${text};`), k.ask())
    s.isolated(i + 1, text)
    assert.ok(notes(s).some(x => /已停止的后台任务结束后/.test(x)))
    await s.shows(() => k.chunk(k.reply(), k.usage))
    await s.ended(i + 2)
    assert.equal(reply(s), `${text};`)
  }
  // Sent while the task's turn is running: refused, isolated, and sent again as an ordinary prompt after the end signal.
  await s.next('fourth')
  await k.chunk(...OLD(k), k.refuse(), ...OLD(k))
  assert.deepEqual([...new Set(k.answers)], ['cancelled'])
  assert.equal(reply(s), 'third;')
  await k.chunk(k.usage)
  assert.equal(k.prompts.length, 5, 'sent again')
  await k.chunk(k.ask(), k.say('fourth;'))
  assert.equal(k.answers.at(-1), 'approve_once')
  await k.chunk(k.reply())
  await s.ended(4)
  assert.equal(reply(s), 'fourth;')
})

test('a task the new message leaves behind cannot be told from the stopped one: isolated until both have reported', async t => {
  const s = await stopAndSend(t, 'task')
  const { k } = s
  await k.chunk(k.frame(tool('2:gate')), k.say('fresh;'), k.reply(), k.usage)
  await s.ended(2) // backgroundMs is NEVER: it does not wait for a report it could not show
  assert.ok(notes(s).some(text => /本轮留下的 1 个后台任务/.test(text)))
  for (const which of ['either', 'the other']) {
    await k.chunk(...OLD(k))
    assert.deepEqual([k.answers.at(-1), reply(s)], ['cancelled', 'fresh;'], which)
    await k.chunk(k.usage)
  }
  await unrestricted(s, 'third')
})

test('under the isolation a reply ends the run at once, so that a second stop cannot replace the first', async t => {
  const s = await stopAndSend(t, 'task', { ...LIMITS, handoffMs: NEVER })
  const { k } = s
  await k.chunk(k.say('fresh;'), k.reply(), k.usage)
  await s.ended(2)
  await s.next('/usage')
  await k.chunk(k.say('tokens'), k.reply())
  await s.ended(3)
  await k.chunk(...OLD(k))
  assert.deepEqual([k.answers, s.terminals().at(-1).type], [['cancelled'], 'chat.run.completed'])
})

test('a compaction given up without a reply settles no stopped task', async t => {
  const r = rig(t)
  await startTrailing(r) // keeps the process alive below
  await r.adapter.createSession({ sessionId: 'c', cwd: r.root })
  r.kimi.onPrompt = p => { r.kimi.send(p.sid, tool('1:gate')); p.answer(); r.kimi.send(p.sid, USAGE) }
  const prompt = r.adapter.prompt('c', 'x')
  await r.prompts(2)
  await new Promise(setImmediate)
  await r.adapter.cancel('c')
  assert.equal((await prompt).stopReason, 'cancelled')
  r.kimi.onPrompt = p => { r.kimi.send(p.sid, say('Compacting')); p.reject(Object.assign(new Error('ACP session/prompt timed out after 1 ms'), { code: 'ACP_TIMEOUT' })) }
  await assert.rejects(r.adapter.compact('c'), { code: 'ACP_TIMEOUT' })
  const seen = []
  r.adapter.onUpdate(e => { if (e.type === 'text.delta') seen.push(e.text) })
  r.kimi.onPrompt = p => { r.kimi.send(p.sid, say('fresh')); p.answer(); r.kimi.send(p.sid, USAGE, say('ghost')) }
  assert.equal((await r.adapter.prompt('c', 'y')).stopReason, 'end_turn')
  assert.equal((await r.kimi.askPermission(r.kimi.prompts[1].sid)).outcome.outcome, 'cancelled')
  assert.deepEqual(seen, ['fresh'])
})

test('a stopped task that reports before the message is answered leaves nothing behind', async t => {
  const s = await stopAndSend(t, 'task')
  const { k } = s
  await k.chunk(...OLD(k), k.usage, k.frame(tool('3:gate')), k.say('fresh;'), k.reply(), k.usage)
  assert.ok(notes(s).some(text => /还有 1 个后台任务未结束/.test(text)), 'its own task is followed as usual')
  await k.chunk(k.say('own_report;'), k.ask(), k.usage)
  assert.equal(k.answers.at(-1), 'approve_once')
  await s.ended(2)
  assert.equal(reply(s), 'fresh;own_report;')
})

test('a reply that does not come from a turn does not end the isolation; neither does a failure', async t => {
  for (const [why, text, last] of [
    ['cancelled before its turn began', 'second', k => k.reply('cancelled')],
    ['slash command', '/usage', k => k.reply()],
    ['failed', 'second', k => k.fail({ code: -32603, message: 'Internal error' })],
  ]) {
    // Refused before: a turn is known to be running, so frames are dropped as they come. Otherwise they are kept.
    for (const refused of [true, false]) {
      await t.test(`${why}, ${refused ? 'a' : 'no'} refusal before it`, async t => {
        const s = await stopAndSend(t, 'task', { ...LIMITS, unfinishedMs: 20 })
        const { k } = s
        await k.chunk(refused ? k.refuse() : k.reply('cancelled'))
        if (refused) await s.runtime.stop(s.sid)
        await s.ended(2)
        await s.next(text)
        await k.chunk(...GHOST(k), last(k))
        await s.ended(3)
        s.isolated(1, why)
        assert.ok(notes(s).some(x => /已丢弃/.test(x)), 'and says so')
        await s.next('again')
        await k.chunk(...GHOST(k))
        s.isolated(2, why)
        await k.chunk(k.usage, k.say('fresh'), k.reply())
        await s.ended(4)
        assert.equal(s.replies().at(-1).content, 'fresh')
      })
    }
  }
})

test('a prompt given up without a reply leaves the stopped turn isolated', async t => {
  const r = rig(t)
  await startTrailing(r) // keeps the process alive below
  await r.adapter.createSession({ sessionId: 'c', cwd: r.root })
  r.kimi.onPrompt = p => { r.kimi.send(p.sid, tool('1:a')); p.answer(); r.kimi.send(p.sid, say('trail')) }
  const prompt = r.adapter.prompt('c', 'x')
  await r.prompts(2)
  await new Promise(setImmediate)
  await r.adapter.cancel('c')
  assert.equal((await prompt).stopReason, 'cancelled')
  r.kimi.onPrompt = p => p.reject(Object.assign(new Error('ACP session/prompt timed out after 1 ms'), { code: 'ACP_TIMEOUT' }))
  await assert.rejects(r.adapter.compact('c'), { code: 'ACP_TIMEOUT' })
  const seen = []
  r.adapter.onUpdate(e => seen.push(e.type))
  const { sid } = r.kimi.prompts[1]
  r.kimi.send(sid, say('ghost'))
  assert.equal((await r.kimi.askPermission(sid)).outcome.outcome, 'cancelled')
  assert.deepEqual(seen, [], 'dropped at once, not kept for a prompt that is gone')
})

test('process exit: a followed turn that is cut off fails the run and keeps its text; an answered turn alone does not', async t => {
  const r = rig(t)
  await startTrailing(r)
  r.kimi.exit()
  await r.ended(1)
  assert.equal(r.terminals()[0].type, 'chat.run.failed')
  assert.equal(r.terminals()[0].error_code, 'ACP_EXIT')
  assert.equal(r.replies()[0].content, 'lead;trail;')

  r.runtime.run(r.sid, 'second')
  await r.prompts(2)
  r.kimi.send(r.kimi.prompts[1].sid, tool('1:a'), toolDone('1:a')) // waits unfinishedMs
  r.kimi.prompts[1].answer()
  await new Promise(setImmediate)
  r.kimi.exit()
  await r.ended(2)
  assert.equal(r.terminals()[1].type, 'chat.run.completed')
})

test('shutdown ends the wait and settles the run as stopped', async t => {
  const r = rig(t)
  await startTrailing(r)
  await r.runtime.shutdown()
  assert.deepEqual(r.terminals().map(e => e.type), ['chat.run.stopped'])
})

test('cancelActivePrompts alone (no runtime around it) ends the wait', async t => {
  const r = rig(t)
  await r.adapter.createSession({ sessionId: 'a', cwd: r.root })
  r.kimi.onPrompt = p => { r.kimi.send(p.sid, tool('1:a')); p.answer(); r.kimi.send(p.sid, say('trail')) }
  const prompt = r.adapter.prompt('a', 'x')
  await r.prompts(1)
  await new Promise(setImmediate)
  await r.adapter.cancelActivePrompts()
  assert.equal((await prompt).stopReason, 'cancelled')
})

test('another session\'s timeout does not recycle the process under a followed turn', async t => {
  const r = rig(t)
  const { sid } = await startTrailing(r)
  await r.adapter.createSession({ sessionId: 'other', cwd: r.root })
  r.kimi.onPrompt = p => p.reject(Object.assign(new Error('ACP session/prompt timed out after 1 ms'), { code: 'ACP_TIMEOUT' }))
  await assert.rejects(r.adapter.compact('other'), { code: 'ACP_TIMEOUT' })
  assert.equal(r.kimi.disposed, 0)
  r.kimi.send(sid, say('end'), USAGE)
  await r.ended(1)
  assert.equal(r.replies()[0].content, 'lead;trail;end')
})

// ── 4. turn.agent_busy ───────────────────────────────────────────────────────────────────────────────────────

test('turn.agent_busy: resent when the running turn ends, whose output is kept, with one terminal event', async t => {
  const r = rig(t) // busyRetryMs is NEVER: only the end signal can trigger the resend
  r.runtime.run(r.sid, 'hello')
  await r.prompts(1)
  const { sid } = r.kimi.prompts[0]
  r.kimi.prompts[0].refuse()
  await waitUntil(() => r.connect.some(e => e.event === 'status.update' && /等待空闲后自动重发/.test(e.text)), { label: 'busy status' })
  assert.equal(r.runtime.run(r.sid, 'later').status, 'queued')
  r.kimi.send(sid, say('leftover;'), USAGE)
  await r.prompts(2)
  r.kimi.send(sid, say('answer'))
  r.kimi.prompts[1].answer()
  await r.prompts(3)
  assert.deepEqual(r.kimi.prompts.map(p => p.text), ['hello', 'hello', 'later'])
  assert.equal(r.replies()[0].content, 'leftover;answer')
  assert.deepEqual(r.terminals().map(e => e.type), ['chat.run.completed'])
  r.kimi.send(sid, say('bye'))
  r.kimi.prompts[2].answer()
  await r.ended(2)
})

test('turn.agent_busy without any signal: retried on a growing wait, and past the bound fails as agent_busy', async t => {
  const r = rig(t, { limits: { ...LIMITS, busyRetryMs: 2, busyMaxMs: 60 } })
  r.kimi.onPrompt = (p, i) => (i === 2 ? (r.kimi.send(p.sid, say('ok')), p.answer()) : p.refuse())
  r.runtime.run(r.sid, 'hello')
  await r.ended(1)
  assert.equal(r.terminals()[0].type, 'chat.run.completed')
  assert.equal(r.kimi.prompts.length, 3)

  r.runtime.run(r.sid, 'never')
  await r.ended(2)
  const failed = r.terminals()[1]
  assert.deepEqual([failed.type, failed.error_code, failed.matched_rule_id], ['chat.run.failed', 'agent_busy', 'R27_agent_busy'])
  assert.ok(r.kimi.prompts.length > 4 && r.kimi.prompts.length < 16, `bounded resends (${r.kimi.prompts.length})`)
})

// The orchestrator stops a run without output 120 s after prompt_started_at and cools its model route down.
test('turn.agent_busy: the first-output clock restarts at every refusal', async t => {
  const r = rig(t, { limits: { ...LIMITS, busyRetryMs: 5 } })
  const startedAt = () => r.runtime.getSession(r.sid).prompt_started_at
  const seen = []
  r.kimi.onPrompt = (prompt, i) => {
    seen.push(startedAt())
    if (i < 3) return prompt.refuse()
    r.kimi.send(prompt.sid, say('ok'))
    prompt.answer()
  }
  r.runtime.run(r.sid, 'first')
  await r.ended(1)
  assert.equal(seen.length, 4)
  // seen[1] is the first refusal, possibly in the same millisecond as the start; the later ones are a wait apart.
  assert.ok(seen[0] > 0 && seen[1] >= seen[0] && seen[2] > seen[1] && seen[3] > seen[2], `restarted each time: ${seen}`)
})

test('turn.agent_busy: stop ends the wait at once and nothing is resent', async t => {
  const r = rig(t)
  r.kimi.onPrompt = p => p.refuse()
  r.runtime.run(r.sid, 'hello')
  await waitUntil(() => r.connect.some(e => e.event === 'status.update' && /等待空闲后自动重发/.test(e.text)), { label: 'busy status' })
  await r.runtime.stop(r.sid)
  await r.ended(1)
  assert.deepEqual(r.terminals().map(e => e.type), ['chat.run.stopped'])
  assert.equal(r.kimi.prompts.length, 1)
  assert.equal((await r.kimi.askPermission(r.kimi.prompts[0].sid)).outcome.outcome, 'cancelled', 'the turn it waited for is stopped too')
})

test('turn.agent_busy: the process exiting during the wait is a failure, not a stop', async t => {
  const r = rig(t)
  r.kimi.onPrompt = p => p.refuse()
  r.runtime.run(r.sid, 'hello')
  await waitUntil(() => r.connect.some(e => e.event === 'status.update' && /等待空闲后自动重发/.test(e.text)), { label: 'busy status' })
  r.kimi.exit()
  await r.ended(1)
  assert.deepEqual([r.terminals()[0].type, r.terminals()[0].error_code], ['chat.run.failed', 'ACP_EXIT'])
})

test('any other refusal is not retried', async t => {
  const r = rig(t, { limits: { ...LIMITS, busyRetryMs: 1 } })
  r.kimi.onPrompt = p => p.fail('session is held by another client', { code: -32600, data: { code: 'session.occupied' } })
  r.runtime.run(r.sid, 'hello')
  await r.ended(1)
  assert.equal(r.terminals()[0].type, 'chat.run.failed')
  assert.equal(r.kimi.prompts.length, 1)
})

test('an error after the turn has done its work is never answered with a resend, whatever its text says', async t => {
  const r = rig(t, { limits: { ...LIMITS, busyRetryMs: 1 } })
  for (const [i, [why, message, error]] of STARTED_ERRORS.entries()) {
    r.kimi.onPrompt = p => { r.kimi.send(p.sid, tool(`${i}:a`), toolDone(`${i}:a`)); p.fail(message, error) }
    r.runtime.run(r.sid, why)
    await r.ended(i + 1)
    assert.equal(r.terminals()[i].type, 'chat.run.failed', why)
    assert.equal(r.kimi.prompts.length, i + 1, why)
  }
})

test('compaction: all attempts share one timeout, and nothing is sent once it is used up', async t => {
  const time = fakeTime(t)
  const r = rig(t, { limits: {} })
  const { compactMs } = resolveAcpManifest(manifest({})).timeouts
  assert.ok(compactMs < AGENT_TURN_DEFAULTS.busyMaxMs)
  await r.adapter.createSession({ sessionId: 'c', cwd: r.root })
  r.kimi.onPrompt = p => p.refuse()
  let outcome = null
  r.adapter.compact('c').then(() => { outcome = 'done' }, err => { outcome = err })
  await time.settle()
  await time.pass(compactMs - 1)
  assert.equal(outcome, null)
  await time.pass(compactMs)
  assert.ok(isAgentBusyRejection(outcome), 'the known refusal, not a timeout')
  const attempts = r.kimi.prompts.map(p => ({ at: p.at - 1000, timeoutMs: p.timeoutMs }))
  assert.ok(attempts.length > 10)
  assert.deepEqual(attempts.map(a => a.at + a.timeoutMs), attempts.map(() => compactMs), 'every attempt ends at the same moment')
  assert.ok(attempts.every(a => a.at < compactMs))

  // An ordinary prompt has no timeout to share; its resends stop at busyMaxMs.
  const n = r.kimi.prompts.length
  r.adapter.prompt('c', 'x').then(() => { outcome = 'done' }, err => { outcome = err })
  const from = time.ms
  outcome = null
  await time.settle()
  await time.pass(AGENT_TURN_DEFAULTS.busyMaxMs + 60000)
  assert.ok(isAgentBusyRejection(outcome))
  const later = r.kimi.prompts.slice(n)
  assert.ok(later.every(p => p.timeoutMs === undefined && p.at - 1000 - from < AGENT_TURN_DEFAULTS.busyMaxMs))
})

test('compaction is resent after a refusal, bounded by its own timeout, and never followed', async t => {
  const r = rig(t, { limits: { ...LIMITS, handoffMs: NEVER, busyRetryMs: 2 } })
  await r.adapter.createSession({ sessionId: 'c', cwd: r.root })
  r.kimi.onPrompt = (p, i) => (i === 0 ? p.refuse() : p.answer())
  assert.equal((await r.adapter.compact('c')).stopReason, 'end_turn')
  assert.equal((await r.adapter.prompt('c', '/compact')).stopReason, 'end_turn')
  assert.equal(r.kimi.prompts.length, 3)

  const m = manifest({ ...LIMITS, busyRetryMs: 2 })
  m._meta['infinite-code'].timeouts = { compactMs: 30 }
  const kimi = scriptedKimi()
  kimi.onPrompt = p => p.refuse()
  const adapter = createAcpAdapter({ manifest: m, clientFactory: kimi.factory, log: quiet })
  t.after(() => adapter.dispose())
  await adapter.createSession({ sessionId: 'c', cwd: r.root })
  await assert.rejects(adapter.compact('c'), err => isAgentBusyRejection(err))
})

// ── 5. What must not change ──────────────────────────────────────────────────────────────────────────────────

test('an ordinary answer waits only for the handoff; a turn that did not end with end_turn is not followed', async t => {
  const r = rig(t) // every other window is NEVER
  await r.adapter.createSession({ sessionId: 'a', cwd: r.root })
  r.kimi.onPrompt = p => { r.kimi.send(p.sid, tool('1:a'), toolDone('1:a'), say('done')); p.answer(); r.kimi.send(p.sid, USAGE) }
  const at = performance.now()
  assert.equal((await r.adapter.prompt('a', 'x')).stopReason, 'end_turn')
  assert.ok(performance.now() - at >= LIMITS.handoffMs - 2)
  r.kimi.onPrompt = p => { r.kimi.send(p.sid, tool('1:a')); p.answer('max_tokens') }
  assert.equal((await r.adapter.prompt('a', 'x')).stopReason, 'max_tokens')
})

test('an engine that does not opt in: no wait after end_turn, no resend, approvals unchanged', async t => {
  const r = rig(t, { limits: null })
  await r.adapter.createSession({ sessionId: 'a', cwd: r.root })
  let timers = 0
  const { setTimeout: real } = globalThis
  t.after(() => { globalThis.setTimeout = real })
  r.kimi.onPrompt = p => { r.kimi.send(p.sid, tool('1:a')); p.answer(); r.kimi.send(p.sid, say('trail')) }
  globalThis.setTimeout = (...args) => { timers++; return real(...args) }
  assert.equal((await r.adapter.prompt('a', 'x')).stopReason, 'end_turn')
  r.kimi.onPrompt = p => p.refuse()
  await assert.rejects(r.adapter.prompt('a', 'y'), { code: -32600 })
  globalThis.setTimeout = real
  assert.equal(timers, 0)
  assert.equal(r.kimi.prompts.length, 2)
  await r.adapter.cancel('a')
  assert.equal((await r.kimi.askPermission(r.kimi.prompts[0].sid)).outcome.optionId, 'approve_once')
})
