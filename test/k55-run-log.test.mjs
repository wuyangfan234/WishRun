// @tier integration @area runtime todos
// #55 Run log: build/review session text + tool calls are persisted into buildChat (role 'run', capped by
// clampBuildChat), streamed as incremental RUN_LOG_EVENT frames, replayable after a restart, and aggregated into
// the rows and summary the drawer's 「运行」 tab shows.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { MAX_CHAT_ENTRIES, MAX_RUN_LOG_ENTRIES, clampBuildChat } from '../src/core/diff-budget.mjs'
import {
  RUN_LOG_EVENT, aggregateRunLog, formatElapsed, mergeRunLog, splitToolTitle, summarizeToolInput, summarizeToolOutput, toolSignature,
} from '../src/shared/run-log.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import { waitUntil } from './helpers/deterministic.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const sleep = ms => new Promise(r => setTimeout(r, ms))

// Runtime double with the two surfaces the tap uses: run() (business side) and connect() (session frames).
function makeRuntime() {
  let seq = 0
  const listeners = new Map()
  return {
    sessions: new Map(),
    runs: [],
    connects: 0,
    createSession({ title, agent, cwd }) {
      seq += 1
      const id = `sess-${seq}`
      this.sessions.set(id, { id, title, agent, cwd, is_running: true })
      return this.sessions.get(id)
    },
    getSession(id) { return this.sessions.get(id) || null },
    isRunning() { return true },
    setSessionModelConfig() {},
    run(id, prompt) {
      seq += 1
      const runId = `run-${seq}`
      this.runs.push({ sessionId: id, prompt: String(prompt), runId })
      return { status: 'accepted', session_id: id, run_id: runId }
    },
    async stop() { return { ok: true, stopped: true } },
    messages() { return { messages: [{ role: 'assistant', content: '最终回复：完成。' }] } },
    connect(sid, fn) {
      this.connects += 1
      if (!listeners.has(sid)) listeners.set(sid, new Set())
      listeners.get(sid).add(fn)
      fn({ event: 'resumed', session_id: sid, snapshot: { runId: '', running: true, text: '', textLength: 0, tools: [] } })
      return { close: () => listeners.get(sid)?.delete(fn) }
    },
    frame(sid, f) { for (const fn of listeners.get(sid) || []) fn({ session_id: sid, ...f }) },
    listenerCount(sid) { return listeners.get(sid)?.size || 0 },
  }
}

async function setup() {
  const root = makeTempRoot('ic-k55-')
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  mkdirSync(workspaceDir, { recursive: true })
  const runtime = makeRuntime()
  const events = []
  const open = () => createCoreEngine({ dataDir, workspaceDir, runtime, log: quiet, emitEvent: (type, data) => events.push({ type, data }) })
  const ctx = { root, runtime, events, engine: open() }
  const { project } = await ctx.engine.dispatchRpc('add-project', { name: 'k55', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
  const topic = ctx.engine.db.createTopic({ title: 'k55', projectId: project.id })
  ctx.card = async title => (await ctx.engine.orchestrator.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'research', spec: title })).todo
  ctx.restart = () => { ctx.engine.dispose(); ctx.engine = open(); return ctx.engine }
  ctx.close = () => { try { ctx.engine.dispose() } catch {} rmSync(root, { recursive: true, force: true }) }
  ctx.runEvents = () => events.filter(e => e.type === RUN_LOG_EVENT)
  return ctx
}

const runRows = todo => (todo?.buildChat || []).filter(e => e.role === 'run')

test('#55 clampBuildChat: run rows have their own cap; conversation rows keep the old 24-entry window', () => {
  const conv = Array.from({ length: 30 }, (_, i) => ({ role: 'assistant', text: `c${i}` }))
  assert.deepEqual(clampBuildChat(conv).map(e => e.text), conv.slice(-MAX_CHAT_ENTRIES).map(e => e.text), 'no run rows ⇒ unchanged behaviour')
  const run = Array.from({ length: MAX_RUN_LOG_ENTRIES + 60 }, (_, i) => ({ role: 'run', type: 'tool', seq: i + 1, name: 'bash' }))
  const mixed = clampBuildChat([...conv, ...run, { role: 'assistant', text: 'final' }])
  assert.equal(mixed.filter(e => e.role === 'run').length, MAX_RUN_LOG_ENTRIES)
  assert.equal(mixed.filter(e => e.role !== 'run').length, MAX_CHAT_ENTRIES, 'a long run never evicts the conversation')
  assert.equal(mixed.at(-1).text, 'final', 'order preserved')
  assert.equal(mixed.find(e => e.role === 'run').seq, 61, 'oldest run rows go first')
  assert.equal(aggregateRunLog(mixed).truncated, 60, '已截断 N 条 = first kept seq − 1')
})

test('#55 run tap: real session frames → buildChat rows + incremental SSE, terminal flush, replay after restart', async () => {
  const ctx = await setup()
  try {
    const t = await ctx.card('运行记录卡')
    await ctx.engine.orchestrator.startBuild({ todoId: t.id })
    const todo0 = ctx.engine.db.getTodo(t.id)
    const sid = todo0.sessionId
    const runId = ctx.runtime.runs.at(-1).runId
    // First business event for the session attaches exactly one listener.
    await ctx.engine.handleRuntimeEvent({ type: 'chat.run.started', data: { session_id: sid, run_id: runId } })
    await ctx.engine.handleRuntimeEvent({ type: 'chat.tool.started', data: { session_id: sid, run_id: runId, call_id: 'x' } })
    assert.equal(ctx.runtime.listenerCount(sid), 1)

    ctx.runtime.frame(sid, { event: 'message.delta', run_id: runId, offset: 0, text: '先看目录，' })
    ctx.runtime.frame(sid, { event: 'message.delta', run_id: runId, offset: 5, text: '再跑测试。' })
    for (let i = 1; i <= 8; i += 1) {
      ctx.runtime.frame(sid, { event: 'tool.started', run_id: runId, call_id: `c${i}`, name: 'bash', input: { command: 'npm test', cwd: '/w' } })
      ctx.runtime.frame(sid, { event: 'tool.completed', run_id: runId, call_id: `c${i}`, result: { text: 'not ok 3 - x\n# fail 1' } })
    }
    ctx.runtime.frame(sid, { event: 'tool.started', run_id: runId, call_id: 'c9', name: 'read_file', input: { path: 'src/a.mjs' } })
    // RUN_LOG_FLUSH_MS = 1500; poll up to 5s instead of fixed 1700ms sleep so busy machines never race the timer.
    await waitUntil(() => runRows(ctx.engine.db.getTodo(t.id)).length >= 10 && ctx.runEvents().length >= 1, {
      timeoutMs: 5000, intervalMs: 25, label: 'run log periodic flush',
    })

    const rows1 = runRows(ctx.engine.db.getTodo(t.id))
    assert.equal(rows1.length, 10, '1 text + 9 tool rows (started+completed in one window merge into one row)')
    assert.deepEqual(rows1.map(r => r.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    assert.equal(rows1[0].type, 'text')
    assert.equal(rows1[0].text, '先看目录，再跑测试。')
    assert.equal(rows1[1].name, 'bash')
    assert.equal(rows1[1].args, 'npm test')
    assert.equal(rows1[1].status, 'done')
    assert.equal(rows1[1].out, 'not ok 3 - x')
    assert.equal(rows1[1].sig, toolSignature('bash', { command: 'npm test', cwd: '/w' }))
    assert.equal(rows1.at(-1).status, 'running')
    const ev1 = ctx.runEvents()
    assert.equal(ev1.length, 1)
    assert.equal(ev1[0].data.todoId, t.id)
    assert.deepEqual(ev1[0].data.entries.map(e => e.seq), rows1.map(r => r.seq))

    // Second window: only the new rows travel (increment), the completion of c9 is a separate result row.
    ctx.runtime.frame(sid, { event: 'tool.completed', run_id: runId, call_id: 'c9', result: { text: 'ok' } })
    ctx.runtime.frame(sid, { event: 'message.delta', run_id: runId, offset: 10, text: '结论：测试第 3 条失败。' })
    await ctx.engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: sid, run_id: runId } })
    const ev2 = ctx.runEvents()
    assert.equal(ev2.length, 2, 'terminal event flushes synchronously')
    assert.deepEqual(ev2[1].data.entries.map(e => [e.seq, e.type]), [[11, 'result'], [12, 'text']])
    assert.equal(ctx.runtime.listenerCount(sid), 0, 'tap closed on terminal')

    const chat = ctx.engine.db.getTodo(t.id).buildChat
    const finalIdx = chat.findIndex(e => e.role === 'assistant')
    assert.ok(finalIdx > chat.findIndex(e => e.seq === 12), 'the settled reply lands after the run rows')

    const agg = aggregateRunLog(chat)
    const bash = agg.rows.filter(r => r.kind === 'tool' && r.name === 'bash')
    assert.deepEqual(bash.map(r => r.seq), [2, 3, 4, 5, 6, 7, 8, 9], 'every repeated call keeps its own row')
    assert.equal(agg.latest.toolCalls, 9)
    assert.equal(agg.rows.find(r => r.name === 'read_file').status, 'done', 'result row folded into its tool row')

    // Restart: rows are in SQLite, seq continues from the persisted maximum.
    ctx.restart()
    const replay = runRows(ctx.engine.db.getTodo(t.id))
    assert.equal(replay.length, 12)
    const detail = await ctx.engine.dispatchRpc('get-todo-detail', { todoId: t.id })
    assert.equal(runRows(detail.todo).length, 12, 'get-todo-detail serves the history to the drawer')
    await ctx.engine.dispatchRpc('todo-action', { todoId: t.id, action: 'message_todo', note: '再跑一次' }).catch(() => {})
    const t2 = ctx.engine.db.getTodo(t.id)
    assert.equal(t2.phase, 'building', 'message_todo continues the card in the same session')
    {
      const run2 = ctx.runtime.runs.at(-1).runId
      await ctx.engine.handleRuntimeEvent({ type: 'chat.tool.started', data: { session_id: t2.sessionId, run_id: run2 } })
      ctx.runtime.frame(t2.sessionId, { event: 'tool.started', run_id: run2, call_id: 'd1', name: 'bash', input: { command: 'ls' } })
      await ctx.engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: t2.sessionId, run_id: run2 } })
      const after = runRows(ctx.engine.db.getTodo(t.id))
      assert.equal(after.at(-1).seq, 13, 'seq survives the restart')
      assert.equal(aggregateRunLog(ctx.engine.db.getTodo(t.id).buildChat).latest.toolCalls, 1, 'the summary covers the latest run only')
    }
  } finally {
    ctx.close()
  }
})

test('#55 run tap ignores sessions that are not a build/review (Chief topics)', async () => {
  const ctx = await setup()
  try {
    await ctx.engine.handleRuntimeEvent({ type: 'chat.tool.started', data: { session_id: 'topic-session', run_id: 'r' } })
    await ctx.engine.handleRuntimeEvent({ type: 'chat.run.started', data: { session_id: 'topic-session', run_id: 'r' } })
    await sleep(30)
    assert.equal(ctx.runtime.connects, 0)
  } finally {
    ctx.close()
  }
})

test('#55 aggregateRunLog: waiting tool, elapsed, old cards, merge dedupe', () => {
  const at = 1_000_000
  const rows = [
    { role: 'run', type: 'text', seq: 1, runId: 'r1', at, text: 'hi', chars: 2 },
    ...Array.from({ length: 5 }, (_, i) => ({ role: 'run', type: 'tool', seq: i + 2, runId: 'r1', at: at + i * 1000, callId: `c${i}`, name: 'bash', args: 'ls', sig: 'bash#1', status: 'done', ms: 10 })),
    { role: 'run', type: 'tool', seq: 7, runId: 'r1', at: at + 9000, callId: 'w', name: 'bash', args: 'sleep 60', sig: 'bash#2', status: 'running' },
  ]
  const a = aggregateRunLog(rows, { now: at + 754_000, running: true })
  assert.equal(a.latest.waiting.name, 'bash')
  assert.equal(a.latest.waiting.args, 'sleep 60')
  assert.equal(formatElapsed(a.latest.elapsedMs), '12m34s')
  const old = aggregateRunLog([{ role: 'assistant', text: '旧回复' }])
  assert.equal(old.hasRunLog, false, 'cards from before #55 report no run log (UI shows the explanatory empty state)')
  assert.equal(old.rows.length, 1)
  const merged = mergeRunLog(rows.slice(0, 4), rows.slice(2))
  assert.deepEqual(merged.map(r => r.seq), [1, 2, 3, 4, 5, 6, 7], 'increments dedupe by seq')
  assert.equal(summarizeToolInput({ file_path: '/a/b.mjs', content: 'x'.repeat(999) }), '/a/b.mjs')
  assert.equal(toolSignature('bash', { b: 1, a: 2 }), toolSignature('bash', { a: 2, b: 1 }), 'key order does not change the signature')
  assert.notEqual(toolSignature('bash', { a: 1 }), toolSignature('bash', { a: 2 }))
  // Hermes ACP shape (evidence/k55/live): title "terminal: <cmd>", rawInput null, result "terminal result\n- **output:** …".
  assert.deepEqual(splitToolTitle('terminal: wc -l data.csv', null), { name: 'terminal', args: 'wc -l data.csv' })
  assert.deepEqual(splitToolTitle('read_file', { path: 'a.mjs' }), { name: 'read_file', args: 'a.mjs' })
  assert.equal(summarizeToolOutput({ text: 'terminal result\n- **output:** 5 data.csv\n- **exit_code:** 0' }), '5 data.csv · exit 0')
  assert.notEqual(toolSignature('terminal: wc -l data.csv', null), toolSignature('terminal: wc -l other.csv', null), 'split never merges different commands')
})

test('#404 aggregateRunLog：同一命令连续调用 15 次，每行与只调用一次的命令字段一致，摘要也不含重复统计', () => {
  const call = (seq, name, args) => ({ role: 'run', type: 'tool', seq, runId: 'r1', src: 'build', at: 1000 * seq, callId: `c${seq}`, name, args, sig: `${name}#1`, status: 'done', ms: 10, out: 'ok' })
  const { rows, latest } = aggregateRunLog([...Array.from({ length: 15 }, (_, i) => call(i + 1, 'Terminal', '{}')), call(16, 'Read', 'a.mjs')])
  assert.equal(rows.length, 16)
  const once = rows.at(-1)
  for (const row of rows.slice(0, 15)) {
    assert.deepEqual(row, { ...once, seq: row.seq, at: 1000 * row.seq, callId: `c${row.seq}`, name: 'Terminal', args: '{}' })
  }
  assert.deepEqual(once, { kind: 'tool', seq: 16, at: 16000, runId: 'r1', src: 'build', callId: 'c16', name: 'Read', args: 'a.mjs', status: 'done', ms: 10, out: 'ok' })
  assert.deepEqual(latest, { runId: 'r1', src: 'build', startedAt: 1000, elapsedMs: 15000, toolCalls: 16, waiting: null })
})
