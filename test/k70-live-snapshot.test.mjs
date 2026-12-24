// @tier integration @area board runtime
// #70 Live run snapshot + increment dedupe + manual reconnect + chat auto-scroll helpers.
// Real session-runtime (real SQLite, fake adapter that drives real tool/text events), the real HTTP SSE route,
// and the pure web reducers the Workbench page uses.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { applyLiveSnapshot, applyStreamEvent, createLiveCursor, emptyLiveStream, mergeTools, summarizeLiveRun } from '../frontend/src/lib/chat-stream.js'
import { openSessionStream } from '../frontend/src/lib/api.js'
import {
  STICK_THRESHOLD_PX, distanceFromBottom, followAfterResize, followBehavior, isNearBottom, jumpLabel, nextStickState,
} from '../frontend/src/lib/chat-scroll.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quietLog = () => ({ info() {}, warn() {}, error() {} })
const tempDir = () => makeTempRoot('infinite-code-k70-')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const waitFor = async (fn, { timeoutMs = 5000, label = 'condition' } = {}) => {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await sleep(15)
  }
}

/** Adapter whose prompt is driven step by step from the test (emit tool / text events, then release). */
function makeDrivenAdapter() {
  const listeners = new Set()
  let release = null
  return {
    id: 'fake',
    agentInfo: { name: 'fake-harness', version: '1.0.0' },
    models: [],
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(sessionId, event) { for (const fn of listeners) fn({ ...event, sessionId }) },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt() {
      await new Promise(resolve => { release = resolve })
      return { stopReason: 'end_turn' }
    },
    get holding() { return Boolean(release) },
    release() { const r = release; release = null; r?.() },
    async cancel() { this.release() },
    async dispose() {},
  }
}

/** Five tools: call-1..call-3 completed, call-4 failed, call-5 still running; text in three deltas. */
function driveFiveTools(adapter, sid) {
  for (let i = 1; i <= 5; i += 1) adapter.emit(sid, { type: 'tool.started', callId: `call-${i}`, name: `mcp__ic__tool_${i}` })
  for (const i of [1, 2, 3]) adapter.emit(sid, { type: 'tool.completed', callId: `call-${i}`, result: { ok: true } })
  adapter.emit(sid, { type: 'tool.failed', callId: 'call-4', error: 'nope' })
  for (const t of ['先读代码，', '再跑门禁，', '最后汇报。']) adapter.emit(sid, { type: 'text.delta', text: t })
}

function openSse({ port, path }) {
  return new Promise((resolve, reject) => {
    const events = []
    let buf = ''
    const req = httpRequest({ hostname: '127.0.0.1', port, method: 'GET', path }, res => {
      res.setEncoding('utf8')
      res.on('data', chunk => {
        buf += chunk
        let idx
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) { try { events.push(JSON.parse(line.slice(6))) } catch {} }
          }
        }
      })
      resolve({ status: res.statusCode, events, close: () => req.destroy() })
    })
    req.on('error', err => { if (err.code !== 'ECONNRESET') reject(err) })
    req.end()
  })
}

const fold = (frames, start = emptyLiveStream()) => frames.reduce((s, f) => applyStreamEvent(s, f, 1_000).state, start)

test('#70 runtime: no run → empty snapshot on resumed and on getSession().live', async () => {
  const dir = tempDir()
  const runtime = createSessionRuntime({ dataDir: dir, adapter: makeDrivenAdapter(), log: quietLog() })
  try {
    const s = runtime.createSession({ title: 'idle' })
    const frames = []
    const h = runtime.connect(s.id, e => frames.push(e))
    const empty = { runId: '', running: false, startedAt: 0, text: '', textLength: 0, tools: [] }
    assert.equal(frames[0].event, 'resumed')
    assert.equal(frames[0].isWorking, false)
    assert.deepEqual(frames[0].snapshot, empty)
    assert.deepEqual(runtime.getSession(s.id).live, empty)
    assert.deepEqual(runtime.liveSnapshot(s.id), empty)
    assert.deepEqual(applyStreamEvent(emptyLiveStream(), frames[0]).state, emptyLiveStream(), 'empty snapshot folds to the empty live state')
    h.close()
  } finally { runtime.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('#70 runtime: a mid-run connect gets the real tools (5, with status) and text so far; later frames continue it', async () => {
  const dir = tempDir()
  const adapter = makeDrivenAdapter()
  const runtime = createSessionRuntime({ dataDir: dir, adapter, log: quietLog() })
  try {
    const s = runtime.createSession({ title: 'busy' })
    const r = runtime.run(s.id, 'go')
    await waitFor(() => adapter.holding, { label: 'prompt held' })
    driveFiveTools(adapter, s.id)

    const late = []
    const h = runtime.connect(s.id, e => late.push(e))
    const snap = late[0].snapshot
    assert.equal(late[0].isWorking, true)
    assert.equal(snap.runId, r.run_id)
    assert.equal(snap.running, true)
    assert.ok(snap.startedAt > 0)
    assert.deepEqual(snap.tools.map(t => [t.id, t.name, t.status]), [
      ['call-1', 'mcp__ic__tool_1', 'done'], ['call-2', 'mcp__ic__tool_2', 'done'], ['call-3', 'mcp__ic__tool_3', 'done'],
      ['call-4', 'mcp__ic__tool_4', 'failed'], ['call-5', 'mcp__ic__tool_5', 'running'],
    ])
    assert.equal(snap.text, '先读代码，再跑门禁，最后汇报。')
    assert.equal(snap.textLength, snap.text.length)
    assert.deepEqual(runtime.getSession(s.id).live, snap, 'REST GET /api/sessions/:id carries the same snapshot')

    // Increments after the snapshot: the delta's offset continues exactly at textLength.
    adapter.emit(s.id, { type: 'tool.completed', callId: 'call-5', result: {} })
    adapter.emit(s.id, { type: 'text.delta', text: '收尾' })
    const delta = late.find(e => e.event === 'message.delta')
    assert.equal(delta.offset, snap.textLength)

    const live = fold(late)
    assert.equal(live.tools.length, 5)
    assert.equal(live.tools.find(t => t.id === 'call-5').status, 'done')
    assert.equal(live.text, '先读代码，再跑门禁，最后汇报。收尾')

    adapter.release()
    await waitFor(() => late.some(e => e.event === 'run.completed'), { label: 'run.completed' })
    assert.deepEqual(runtime.liveSnapshot(s.id).tools, [], 'snapshot is empty once the run ended')
    assert.deepEqual(fold(late), emptyLiveStream())
    // The persisted assistant message is unchanged by #70: no status field leaks into tool_calls.
    const msg = runtime.messages(s.id).messages.find(m => m.role === 'assistant')
    assert.equal(msg.tool_calls.length, 5)
    assert.ok(msg.tool_calls.every(t => !('status' in t)))
    h.close()
  } finally { runtime.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('#70 runtime: tools without a call id get `<runId>:tool-<i>` in the snapshot, the same id the reducer derives', async () => {
  const dir = tempDir()
  const adapter = makeDrivenAdapter()
  const runtime = createSessionRuntime({ dataDir: dir, adapter, log: quietLog() })
  try {
    const s = runtime.createSession({ title: 'no ids' })
    const early = []
    const h1 = runtime.connect(s.id, e => early.push(e))
    const r = runtime.run(s.id, 'go')
    await waitFor(() => adapter.holding, { label: 'prompt held' })
    adapter.emit(s.id, { type: 'tool.started', name: 'read_file' })
    adapter.emit(s.id, { type: 'tool.started', name: 'grep' })
    const late = []
    const h2 = runtime.connect(s.id, e => late.push(e))
    assert.deepEqual(late[0].snapshot.tools.map(t => t.id), [`${r.run_id}:tool-0`, `${r.run_id}:tool-1`])
    const seenLive = fold(early)
    assert.deepEqual(seenLive.tools.map(t => t.id), late[0].snapshot.tools.map(t => t.id))
    // A page that saw the increments and then gets the snapshot (reconnect) keeps two tools, not four.
    assert.equal(applyLiveSnapshot(seenLive, late[0].snapshot).tools.length, 2)
    adapter.emit(s.id, { type: 'tool.completed', result: 'ok' })
    assert.equal(runtime.getSession(s.id).open_tools, 1)
    assert.deepEqual(fold(early).tools.map(t => t.status), ['done', 'running'])
    h1.close(); h2.close()
    adapter.release()
    await waitFor(() => !runtime.isRunning(s.id), { label: 'idle' })
  } finally { runtime.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('#70 HTTP: /api/sessions/:id/stream first frame and GET /api/sessions/:id carry the live snapshot', async () => {
  const dir = tempDir()
  const adapter = makeDrivenAdapter()
  const runtime = createSessionRuntime({ dataDir: dir, adapter, log: quietLog(), defaultCwd: dir })
  const core = createCoreEngine({ dataDir: dir, workspaceDir: dir, runtime, log: quietLog() })
  const http = createStandaloneServer({ core, runtime, log: quietLog() })
  let sse = null
  try {
    const { port } = await http.listen(0, '127.0.0.1')
    const s = runtime.createSession({ title: 'http', cwd: dir })
    runtime.run(s.id, 'go')
    await waitFor(() => adapter.holding, { label: 'prompt held' })
    driveFiveTools(adapter, s.id)
    sse = await openSse({ port, path: `/api/sessions/${s.id}/stream` })
    await waitFor(() => sse.events.length > 0, { label: 'first frame' })
    assert.equal(sse.events[0].event, 'resumed')
    assert.equal(sse.events[0].snapshot.tools.length, 5)
    assert.equal(sse.events[0].snapshot.text, '先读代码，再跑门禁，最后汇报。')
    const rest = await (await fetch(`http://127.0.0.1:${port}/api/sessions/${s.id}`)).json()
    assert.equal(rest.live.tools.length, 5)
    assert.equal(rest.live.running, true)
    adapter.release()
    await waitFor(() => sse.events.some(e => e.event === 'run.completed'), { label: 'run.completed' })
  } finally {
    sse?.close()
    await http.close?.()
    core.dispose?.()
    runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#60 建连时捕获 runId，真实 HTTP 空闲首帧不得清掉后来启动的轮次', async () => {
  const dir = tempDir()
  const adapter = makeDrivenAdapter()
  const runtime = createSessionRuntime({ dataDir: dir, adapter, log: quietLog(), defaultCwd: dir })
  const core = createCoreEngine({ dataDir: dir, workspaceDir: dir, runtime, log: quietLog() })
  const http = createStandaloneServer({ core, runtime, log: quietLog() })
  let stop
  try {
    const { port } = await http.listen(0, '127.0.0.1')
    const s = runtime.createSession({ title: 'reconnect', cwd: dir })
    const cursor = createLiveCursor(() => {})
    const a = runtime.run(s.id, 'A')
    await waitFor(() => adapter.holding)
    cursor.snapshot(runtime.liveSnapshot(s.id), { submittedAt: performance.now() }, 'session')
    adapter.release()
    await waitFor(() => !runtime.isRunning(s.id))

    // Hold only delivery. openSessionStream creates the request and opens the real SSE endpoint.
    let source, received
    class HeldSource {
      constructor(path) { source = this; this.stream = openSse({ port, path }) }
      close() { this.stream.then(sse => sse.close()) }
    }
    const before = performance.now()
    stop = openSessionStream(s.id, (evt, request) => {
      received = { request, result: cursor.frame(evt, request) }
    }, { EventSourceImpl: HeldSource, getRunId: cursor.getRunId })
    const sse = await source.stream
    await waitFor(() => sse.events.length > 0)
    const idle = sse.events[0]
    assert.equal(idle.event, 'resumed')
    assert.equal(idle.snapshot.running, false)
    const b = runtime.run(s.id, 'B')
    await waitFor(() => adapter.holding)
    const submittedAt = performance.now()
    const next = runtime.liveSnapshot(s.id)
    cursor.snapshot(next, { submittedAt }, 'session')
    source.onmessage({ data: JSON.stringify(idle) })
    assert.equal(received.request.runId, a.run_id)
    assert.ok(received.request.submittedAt >= before && received.request.submittedAt < submittedAt)
    assert.ok(received.result.ignored)
    assert.equal(cursor.getRunId(), b.run_id)
    // Check ownership independently of the cursor's time guard.
    assert.ok(applyStreamEvent(next, idle, Date.now(), new Set(), received.request).ignored)
    adapter.release()
    await waitFor(() => !runtime.isRunning(s.id))
  } finally {
    stop?.()
    await http.close()
    core.dispose?.()
    runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#70 reducer: snapshot then overlapping increments → no duplicate tools, no duplicated text', () => {
  const snap = {
    runId: 'run-a', running: true, startedAt: 500, text: 'hello wor', textLength: 9,
    tools: [{ id: 'c1', name: 'a', status: 'done' }, { id: 'c2', name: 'b', status: 'running' }],
  }
  let s = applyStreamEvent(emptyLiveStream(), { event: 'resumed', isWorking: true, runStartedAt: 500, snapshot: snap }, 9_000).state
  assert.equal(s.startedAt, 500, 'snapshot start time, not "now"')
  const frames = [
    { event: 'run.started', run_id: 'run-a' }, // same run: must not reset
    { event: 'tool.started', run_id: 'run-a', call_id: 'c1', name: 'a' }, // replay of a done tool
    { event: 'tool.started', run_id: 'run-a', call_id: 'c2', name: 'b' },
    { event: 'message.delta', run_id: 'run-a', offset: 0, text: 'hello' }, // wholly inside → dropped
    { event: 'message.delta', run_id: 'run-a', offset: 6, text: 'world' }, // overlaps 3 chars → adds "ld"
    { event: 'message.delta', run_id: 'run-a', offset: 11, text: '!' },
    { event: 'tool.completed', run_id: 'run-a', call_id: 'c2' },
    { event: 'tool.started', run_id: 'run-a', call_id: 'c3', name: 'c' },
  ]
  s = fold(frames, s)
  assert.equal(s.text, 'hello world!')
  assert.deepEqual(s.tools.map(t => [t.id, t.status]), [['c1', 'done'], ['c2', 'done'], ['c3', 'running']])
  // A snapshot that is behind what the page already has (same run) never shrinks it.
  const back = applyLiveSnapshot(s, { ...snap, tools: [snap.tools[0]] })
  assert.equal(back.text, 'hello world!')
  assert.equal(back.tools.length, 3)
})

test('#70 reducer: out-of-order and foreign frames are tolerated', () => {
  let s = applyLiveSnapshot(emptyLiveStream(), { runId: 'run-a', running: true, startedAt: 1, text: '', tools: [] })
  // completion before its start: kept, the start fills the name and does not undo the status
  s = fold([
    { event: 'tool.completed', run_id: 'run-a', call_id: 'x' },
    { event: 'tool.started', run_id: 'run-a', call_id: 'x', name: 'grep' },
  ], s)
  assert.deepEqual(s.tools, [{ id: 'x', name: 'grep', status: 'done' }])
  // frames of another run while run-a is live: ignored (incl. abort.completed of a dropped queued run)
  const before = s
  s = fold([
    { event: 'message.delta', run_id: 'run-old', offset: 0, text: 'stale' },
    { event: 'tool.started', run_id: 'run-old', call_id: 'y', name: 'old' },
    { event: 'abort.completed', run_id: 'run-queued' },
  ], s)
  assert.deepEqual(s, before)
  // the real end of run-a clears it
  assert.deepEqual(fold([{ event: 'run.completed', run_id: 'run-a' }], s), emptyLiveStream())
  for (const event of ['run.completed', 'run.failed', 'abort.completed', 'run.stopped']) {
    const end = applyStreamEvent(s, { event, run_id: 'run-a' })
    assert.deepEqual(end.state, emptyLiveStream())
    assert.equal(end.endedRunId, 'run-a')
  }
  // a snapshot saying "nothing runs" after a reconnect clears a stale live block (run ended while away)
  assert.deepEqual(applyLiveSnapshot(before, { runId: '', running: false, tools: [] }), emptyLiveStream())
  // legacy resumed without snapshot keeps the previous behaviour
  assert.equal(applyStreamEvent(before, { event: 'resumed', isWorking: false }).state, before)
})

test('#70 mergeTools: stable-id union, first-appearance order, terminal status wins', () => {
  assert.deepEqual(
    mergeTools(
      [{ id: 'a', name: 'tool', status: 'running' }, { id: 'b', name: 'B', status: 'failed' }],
      [{ id: 'b', name: 'B2', status: 'running' }, { id: 'a', name: 'A', status: 'done' }, { id: 'c', name: 'C' }, { name: 'no-id' }],
    ),
    [{ id: 'a', name: 'A', status: 'done' }, { id: 'b', name: 'B', status: 'failed' }, { id: 'c', name: 'C', status: 'running' }],
  )
})

test('#70 openSessionStream: reconnect is snapshot + increments, never duplicates', async () => {
  const instances = []
  class FakeES {
    constructor(url) { this.url = url; this.closed = false; instances.push(this) }
    close() { this.closed = true }
    push(obj) { this.onmessage?.({ data: JSON.stringify(obj) }) }
    fail() { this.onerror?.() }
  }
  let live = emptyLiveStream()
  const events = []
  const requests = []
  const stop = openSessionStream('kernel-1', (evt, request) => {
    events.push(evt.event)
    if (evt.event === 'resumed') requests.push(request)
    live = applyStreamEvent(live, evt, 1_000).state
  }, { retryMs: [5], EventSourceImpl: FakeES, getRunId: () => live.runId })
  try {
    assert.equal(instances.length, 1)
    assert.equal(instances[0].url, '/api/sessions/kernel-1/stream')
    const first = instances[0]
    first.push({ event: 'resumed', isWorking: true, snapshot: { runId: 'r', running: true, startedAt: 10, text: 'ab', tools: [{ id: 't1', name: 'x', status: 'done' }] } })
    first.push({ event: 'tool.started', run_id: 'r', call_id: 't2', name: 'y' })
    first.push({ event: 'message.delta', run_id: 'r', offset: 2, text: 'cd' })
    first.fail()
    assert.equal(first.closed, true, 'the broken source is closed by us, not left to EventSource auto-retry')
    await waitFor(() => instances.length === 2, { label: 'reconnect' })
    const second = instances[1]
    // the server's snapshot now includes what we already had plus what happened while we were down
    second.push({ event: 'resumed', isWorking: true, snapshot: { runId: 'r', running: true, startedAt: 10, text: 'abcdef', tools: [{ id: 't1', name: 'x', status: 'done' }, { id: 't2', name: 'y', status: 'done' }, { id: 't3', name: 'z', status: 'running' }] } })
    first.push({ event: 'run.started', run_id: 'obsolete' })
    first.fail()
    assert.equal(second.closed, false, 'a stale error cannot close the new connection')
    second.push({ event: 'tool.started', run_id: 'r', call_id: 't3', name: 'z' }) // overlap
    second.push({ event: 'message.delta', run_id: 'r', offset: 4, text: 'ef' }) // overlap
    second.push({ event: 'message.delta', run_id: 'r', offset: 6, text: 'g' })
    assert.equal(live.text, 'abcdefg')
    assert.deepEqual(live.tools.map(t => [t.id, t.status]), [['t1', 'done'], ['t2', 'done'], ['t3', 'running']])
    assert.ok(events.includes('stream.error'))
    assert.deepEqual(requests.map(req => req.runId), ['', 'r'], '每次重连都重新捕获当时的轮次')
    assert.ok(requests[1].submittedAt > requests[0].submittedAt)
  } finally { stop() }
  const n = instances.length
  instances[n - 1].fail()
  await sleep(20)
  assert.equal(instances.length, n, 'no reconnect after the page closed the stream')
})

test('#70 summary: before the snapshot lands the count reads 同步中…, never a made-up 0', () => {
  assert.equal(summarizeLiveRun({ running: true, tools: [], elapsedMs: 1000, synced: false }), '正在运行 · 同步中… · 已用 1s')
  assert.equal(summarizeLiveRun({ running: true, tools: [{ id: 'a' }], elapsedMs: 1000, synced: false }), '正在运行 · 1 个工具 · 已用 1s')
  assert.equal(summarizeLiveRun({ running: true, tools: [], elapsedMs: 1000 }), '正在运行 · 0 个工具 · 已用 1s', 'default stays synced')
})

test('#70 chat-scroll: bottom detection, follow flag, behaviour and label', () => {
  assert.equal(STICK_THRESHOLD_PX, 40)
  assert.equal(distanceFromBottom({ scrollTop: 560, scrollHeight: 1000, clientHeight: 400 }), 40)
  assert.equal(isNearBottom({ scrollTop: 561, scrollHeight: 1000, clientHeight: 400 }), true)
  assert.equal(isNearBottom({ scrollTop: 560, scrollHeight: 1000, clientHeight: 400 }), false)
  // reader scrolls up → stop following; our smooth scroll moving down → keep following
  assert.equal(nextStickState(true, 600, { scrollTop: 300, scrollHeight: 1000, clientHeight: 400 }), false)
  assert.equal(nextStickState(true, 100, { scrollTop: 300, scrollHeight: 1000, clientHeight: 400 }), true)
  assert.equal(nextStickState(false, 100, { scrollTop: 300, scrollHeight: 1000, clientHeight: 400 }), false)
  assert.equal(nextStickState(false, 100, { scrollTop: 590, scrollHeight: 1000, clientHeight: 400 }), true)
  // A 200px layout shrink during a smooth jump can coincide with an actual upward scroll.
  const resized = { scrollHeight: 1000, clientHeight: 400 }
  assert.equal(followAfterResize(710, 800, { ...resized, scrollTop: 510 }), true)
  assert.equal(followAfterResize(710, 800, { ...resized, scrollTop: 300 }), false)
  assert.equal(followAfterResize(500, 500, { ...resized, scrollTop: 460 }), true)
  assert.equal(followAfterResize(500, 500, { ...resized, scrollTop: 459 }), false)
  assert.equal(followBehavior({ streaming: true }), 'auto')
  assert.equal(followBehavior({ streaming: false }), 'smooth')
  assert.equal(jumpLabel(0), '回到底部')
  assert.equal(jumpLabel(3), '回到底部 · 3 条新内容')
  assert.equal(jumpLabel(250), '回到底部 · 99+ 条新内容')
})

test('每步 1px 上滑，距底 40px 时仍跟随，越过阈值才退出', () => {
  const box = { scrollHeight: 1000, clientHeight: 400, scrollTop: 570 }
  let stick = true
  for (let i = 1; i <= 20; i++) {
    const previous = box.scrollTop--
    stick = nextStickState(stick, previous, box)
    assert.equal(stick, i <= 10, '距底 ' + (30 + i) + 'px')
  }
})
