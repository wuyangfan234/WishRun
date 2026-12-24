// @tier integration @area topics runtime
// #63: topics.running / active_run_id survive a hard kill (kill -9, crash, launchctl kickstart -k) while the run
// behind them lived only in memory (activeTopicRuns). Residual running=1 made sendTopicMessage queue every new
// message forever. Covers: boot reconciliation of the topic side (same one-time phase as #52), activeRunId
// residue, a usability case (send after restart really launches), the pre-fix red control, no harm to a live
// in-process topic run, --no-engine boots, and a real main.mjs process in engine mode.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { cleanKernelEnv, spawnTestKernel, stopTestKernel, stubCli } from './helpers/spawn-env.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const MAIN_PATH = join(HERE, '..', 'main.mjs')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

// In-memory runtime: run() marks the session running until the test ends it; stop() is recorded.
function makeRuntime() {
  const sessions = new Map()
  let seq = 0
  return {
    runs: [],
    stops: [],
    createSession({ agent = 'hermes' } = {}) {
      seq += 1
      const id = `sess-k63-${seq}`
      sessions.set(id, { id, agent, running: false, messages: [] })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      const s = sessions.get(sessionId) || { id: sessionId, running: false, messages: [] }
      sessions.set(sessionId, s)
      s.running = true
      seq += 1
      const run = { sessionId, prompt: String(prompt), run_id: `run-k63-${seq}` }
      this.runs.push(run)
      return { run_id: run.run_id }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { this.stops.push(id); const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
}

// "Previous process": create topics, then write the residue straight into SQLite as a hard kill would leave it.
async function seedResidue(dataDir, workspaceDir, residues) {
  const seed = createCoreEngine({ dataDir, workspaceDir, runtime: makeRuntime(), log: quiet, startupRecovery: false, drainOnStartup: false })
  const ids = []
  for (const r of residues) {
    const { topic } = await seed.dispatchRpc('create-topic', { title: r.title })
    ids.push(topic.id)
  }
  const dbPath = seed.db.dbPath
  seed.dispose()
  const raw = new DatabaseSync(dbPath)
  try {
    residues.forEach((r, i) => {
      raw.prepare('UPDATE topics SET running = ?, active_run_id = ?, session_id = ? WHERE id = ?')
        .run(r.running ? 1 : 0, r.activeRunId || '', r.sessionId || '', ids[i])
    })
  } finally {
    raw.close()
  }
  return { ids, dbPath }
}

function readTopicsRaw(dbPath) {
  const raw = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = raw.prepare('SELECT id, title, running, active_run_id FROM topics ORDER BY created_at').all()
    const queue = raw.prepare(`SELECT topic_id, COUNT(*) AS n FROM topic_queue WHERE status = 'queued' GROUP BY topic_id`).all()
    return { rows: rows.map(r => ({ ...r })), queue: Object.fromEntries(queue.map(q => [q.topic_id, Number(q.n)])) }
  } finally {
    raw.close()
  }
}

test('#63 boot: residual running=1 is reset, active_run_id cleared, one system message with meta.kind=run_interrupted, diagnostics count it', async () => {
  const root = makeTempRoot('ic-k63-')
  const dataDir = join(root, 'data')
  const ws = join(root, 'ws')
  let engine = null
  try {
    const { ids: [dead, runIdOnly, clean], dbPath } = await seedResidue(dataDir, ws, [
      { title: 'dead', running: true, activeRunId: 'run-dead-1', sessionId: 'sess-dead' },
      { title: 'runid-only', running: false, activeRunId: 'run-stale-2' },
      { title: 'clean', running: false },
    ])
    console.log('k63.boot.before', JSON.stringify(readTopicsRaw(dbPath).rows))
    engine = createCoreEngine({ dataDir, workspaceDir: ws, runtime: makeRuntime(), log: quiet })
    const report = await engine.startupRecovery
    console.log('k63.boot.after', JSON.stringify(readTopicsRaw(dbPath).rows))
    const t = id => engine.db.getTopic(id)
    assert.equal(t(dead).running, false)
    assert.equal(t(dead).activeRunId, '')
    assert.equal(t(runIdOnly).running, false)
    assert.equal(t(runIdOnly).activeRunId, '', 'active_run_id residue cleared even when running was already 0')
    assert.deepEqual(report.topicsReset.map(x => x.topicId).sort(), [dead, runIdOnly].sort())
    assert.ok(!report.topicsReset.some(x => x.topicId === clean), 'clean topic untouched')

    const sys = engine.db.listTopicMessages(dead).messages.filter(m => m.role === 'system')
    assert.equal(sys.length, 1)
    assert.match(sys[0].content, /上次运行已随内核中断（未正常收尾），话题已恢复为可发送状态/)
    assert.equal(sys[0].meta.kind, 'run_interrupted')
    assert.equal(sys[0].meta.reason, 'kernel_restart')
    assert.equal(sys[0].meta.previousRunId, 'run-dead-1')
    assert.equal(engine.db.listTopicMessages(runIdOnly).messages.filter(m => m.role === 'system').length, 0, 'no run was in flight → no message')
    assert.equal(engine.db.listTopicMessages(clean).messages.length, 0)
    assert.equal(t(dead).archived, false, 'archived flag untouched')

    const diag = await engine.orchestrator.getDiagnostics()
    console.log('k63.boot.diagnostics.startupRecovery', JSON.stringify(diag.startupRecovery))
    assert.equal(diag.startupRecovery.topicsReset, 2)
    assert.equal(diag.startupRecovery.errors, 0)
  } finally {
    engine?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#63 usability: after the reset a new message really launches a turn (queued:false); pre-fix control stays queued forever', async () => {
  const root = makeTempRoot('ic-k63-use-')
  const dataDir = join(root, 'data')
  const ws = join(root, 'ws')
  let engine = null
  try {
    const { ids: [topicId] } = await seedResidue(dataDir, ws, [{ title: 'dead', running: true, activeRunId: 'run-dead' }])

    // Red control = pre-fix behaviour (no topic-side reconciliation): the residue alone decides the outcome.
    let runtime = makeRuntime()
    engine = createCoreEngine({ dataDir, workspaceDir: ws, runtime, log: quiet, startupRecovery: false, drainOnStartup: false })
    const red = await engine.dispatchRpc('send-topic-message', { topicId, content: '还活着吗' })
    const qBefore = engine.db.listTopicQueue(topicId).length
    for (let i = 0; i < 3; i += 1) {
      await engine.tickWatchdog(Date.now() + i * 3600_000)
      await engine.tickSchedules()
      await engine.tickQuotaGate()
    }
    const qAfter = engine.db.listTopicQueue(topicId).length
    console.log('k63.red', JSON.stringify({ queued: red.queued, queueBefore: qBefore, queueAfterTicks: qAfter, runs: runtime.runs.length }))
    assert.equal(red.queued, true, 'pre-fix: residue makes the message queue')
    assert.equal(qAfter, qBefore, 'pre-fix: nothing ever drains the queue')
    assert.equal(runtime.runs.length, 0, 'pre-fix: no run starts')
    engine.dispose()
    engine = null

    // Green: a normal boot (reconciliation on) resets the topic; the next message launches immediately.
    runtime = makeRuntime()
    engine = createCoreEngine({ dataDir, workspaceDir: ws, runtime, log: quiet, drainOnStartup: false })
    await engine.startupRecovery
    const reset = (await engine.startupRecovery).topicsReset.find(x => x.topicId === topicId)
    assert.equal(reset.pendingQueue, 1, 'the earlier stuck message is reported, not dropped')
    assert.match(engine.db.listTopicMessages(topicId).messages.filter(m => m.role === 'system').at(-1).content, /队列中仍有 1 条待处理消息/)
    const green = await engine.dispatchRpc('send-topic-message', { topicId, content: '现在呢' })
    console.log('k63.green', JSON.stringify({ queued: green.queued, runs: runtime.runs.length, running: engine.db.getTopic(topicId).running, activeTopicRuns: (await engine.orchestrator.getDiagnostics()).activeTopicRuns }))
    assert.equal(green.queued, false)
    assert.equal(runtime.runs.length, 1)
    assert.equal(engine.db.getTopic(topicId).running, true)
    assert.equal(engine.db.getTopic(topicId).activeRunId, runtime.runs[0].run_id)
    assert.equal((await engine.orchestrator.getDiagnostics()).activeTopicRuns, 1)

    // The run ends → the old queued message drains in order (queue really moves now).
    runtime.getSession(runtime.runs[0].sessionId).running = false
    await engine.handleRuntimeEvent({ type: 'run.completed', data: { sessionId: runtime.runs[0].sessionId, runId: runtime.runs[0].run_id } })
    assert.equal(runtime.runs.length, 2)
    assert.match(runtime.runs[1].prompt, /还活着吗/)
    assert.equal(engine.db.listTopicQueue(topicId).length, 0)
  } finally {
    engine?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#63 no harm: a live in-process topic run keeps running=true and is never stopped across watchdog/schedule/quota ticks', async () => {
  const root = makeTempRoot('ic-k63-live-')
  const runtime = makeRuntime()
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, log: quiet, drainOnStartup: false })
  try {
    await engine.startupRecovery
    engine.db.updateSettings({ buildStallWatchdog: true })
    const { topic } = await engine.dispatchRpc('create-topic', { title: 'live' })
    const first = await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '开跑' })
    assert.equal(first.queued, false)
    const runId = runtime.runs[0].run_id
    for (let i = 0; i < 5; i += 1) {
      await engine.tickWatchdog(Date.now() + i * 24 * 3600_000)
      await engine.tickSchedules()
      await engine.tickQuotaGate()
    }
    const cur = engine.db.getTopic(topic.id)
    const second = await engine.dispatchRpc('send-topic-message', { topicId: topic.id, content: '跑着时再发一条' })
    console.log('k63.live', JSON.stringify({ running: cur.running, activeRunId: cur.activeRunId, stops: runtime.stops.length, secondQueued: second.queued }))
    assert.equal(cur.running, true)
    assert.equal(cur.activeRunId, runId)
    assert.equal(runtime.stops.length, 0, 'live run never stopped')
    assert.equal(second.queued, true, ':622 queue semantics unchanged while a run is live')
    assert.equal(runtime.runs.length, 1)
    assert.equal(engine.db.listTopicMessages(topic.id).messages.filter(m => m.meta?.kind === 'run_interrupted').length, 0)
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#63 --no-engine shape (no runtime, no adapters, no drain) still resets topics: the topic phase does not depend on an engine', async () => {
  const root = makeTempRoot('ic-k63-noeng-')
  const dataDir = join(root, 'data')
  const ws = join(root, 'ws')
  let engine = null
  try {
    const { ids: [topicId] } = await seedResidue(dataDir, ws, [{ title: 'dead', running: true, activeRunId: 'run-x' }])
    engine = createCoreEngine({ dataDir, workspaceDir: ws, adapters: new Map(), log: quiet, drainOnStartup: false })
    const report = await engine.startupRecovery
    assert.equal(report.drained, 'skipped')
    assert.equal(report.topicsReset.length, 1)
    assert.equal(engine.db.getTopic(topicId).running, false)
    assert.equal(engine.db.getTopic(topicId).activeRunId, '')
  } finally {
    engine?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

// ── Real main.mjs process ─────────────────────────────────────────────────────────────────────────────────

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

function runCli(args, env) {
  return new Promise(resolve => {
    execFile(process.execPath, [MAIN_PATH, ...args], { env, timeout: 20000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

function waitForOutput(child, pattern, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => { done(); reject(new Error(`timed out waiting for ${pattern}; output:\n${buf}`)) }, timeoutMs)
    const onData = chunk => { buf += String(chunk); if (pattern.test(buf)) { done(); resolve(buf) } }
    const onExit = code => { done(); reject(new Error(`exited early (code=${code}); output:\n${buf}`)) }
    const done = () => { clearTimeout(timer); child.stdout?.off('data', onData); child.stderr?.off('data', onData); child.off('exit', onExit) }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('exit', onExit)
  })
}

function waitForExit(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) return resolve(child.exitCode)
    const timer = setTimeout(() => reject(new Error('timed out waiting for exit')), timeoutMs)
    child.once('exit', code => { clearTimeout(timer); resolve(code) })
  })
}

async function rpc(port, name, input) {
  const res = await fetch(`http://127.0.0.1:${port}/api/rpc/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: input ?? {} }),
  })
  const json = await res.json()
  return { status: res.status, body: json.result, raw: json }
}

test('#63 real main.mjs (engine mode, stub harness): boot resets the topic, get-state shows running=false, a new message does not pile up in topicQueue', async () => {
  const root = makeTempRoot('ic-k63-proc-')
  const home = join(root, 'home')
  const dataDir = join(home, 'data')
  const workspace = join(home, 'workspace')
  // HERMES_HOME → scratch: the placeholder harness must never touch a real profile.
  const env = cleanKernelEnv({ INFINITE_CODE_HOME: home, HERMES_HOME: join(root, 'hermes'), INFINITE_CODE_HERMES_BIN: stubCli(root, 'hermes') })
  let child = null
  try {
    const { ids: [topicId], dbPath } = await seedResidue(dataDir, workspace, [{ title: 'proc-dead', running: true, activeRunId: 'run-proc-dead' }])
    const before = readTopicsRaw(dbPath)
    console.log('k63.proc.before', JSON.stringify({ rows: before.rows, queue: before.queue }))
    assert.equal(before.rows[0].running, 1)

    const port = await getFreePort()
    const mcpPort = await getFreePort()
    child = spawnTestKernel([MAIN_PATH, '--port', String(port), '--mcp-port', String(mcpPort), '--data-dir', dataDir, '--workspace', workspace], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const boot = await waitForOutput(child, /listening on http:\/\/127\.0\.0\.1:/)
    assert.match(boot, /MCP bridge on/, 'engine mode (not --no-engine)')
    assert.match(boot, /"topicsReset":1/, 'synchronous boot reconciliation logged before the listener opened')

    const state = await rpc(port, 'get-state')
    assert.equal(state.status, 200)
    const topic = state.body.topics.find(t => t.id === topicId)
    console.log('k63.proc.getState', JSON.stringify({ running: topic.running, activeRunId: topic.activeRunId, topicQueue: topic.queue.length, systemMessages: topic.messages.filter(m => m.role === 'system').map(m => ({ content: m.content, meta: m.meta })) }))
    assert.equal(topic.queue.length, 0)
    assert.equal(topic.running, false)
    assert.equal(topic.activeRunId, '')

    const sent = await rpc(port, 'send-topic-message', { topicId, content: '重启后第一条' })
    console.log('k63.proc.send', JSON.stringify({ status: sent.status, queued: sent.body.queued, runId: sent.body.runId || '' }))
    assert.equal(sent.status, 200)
    assert.equal(sent.body.queued, false, 'launched, not queued')
    const afterRaw = readTopicsRaw(dbPath)
    assert.equal(afterRaw.queue[topicId] || 0, 0, 'topic_queue did not pile up')
    const state2 = await rpc(port, 'get-state')
    const topic2 = state2.body.topics.find(t => t.id === topicId)
    console.log('k63.proc.getStateAfterSend', JSON.stringify({ running: topic2.running, topicQueue: topic2.queue.length, lastMessages: topic2.messages.slice(-3).map(m => ({ role: m.role, content: String(m.content).slice(0, 120) })) }))
    assert.equal(topic2.queue.length, 0, 'get-state: topicQueue not piled up')
    const diag = await rpc(port, 'get-diagnostics')
    console.log('k63.proc.diagnostics.startupRecovery', JSON.stringify(diag.body.startupRecovery))
    assert.equal(diag.body.startupRecovery.topicsReset, 1)

    stopTestKernel(child)
    assert.equal(await waitForExit(child), 0)
    child = null
    const after = readTopicsRaw(dbPath)
    console.log('k63.proc.after', JSON.stringify({ rows: after.rows, queue: after.queue }))

    // The one-shot --rpc --no-engine boot path also reconciles (re-seed residue first).
    const raw = new DatabaseSync(dbPath)
    raw.prepare('UPDATE topics SET running = 1, active_run_id = ? WHERE id = ?').run('run-again', topicId)
    raw.close()
    const one = await runCli(['--no-engine', '--data-dir', dataDir, '--workspace', workspace, '--rpc', 'get-diagnostics'], env)
    assert.equal(one.exitCode, 0, one.stderr)
    assert.equal(JSON.parse(one.stdout).startupRecovery.topicsReset, 1)
    assert.equal(readTopicsRaw(dbPath).rows[0].running, 0)
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGKILL')
      await waitForExit(child).catch(() => {})
    }
    rmSync(root, { recursive: true, force: true })
  }
})
