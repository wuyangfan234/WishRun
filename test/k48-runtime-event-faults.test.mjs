// @tier integration @area runtime
// #48: an async runtime-event handler that rejects must never kill the kernel or vanish silently.
// Test 1 runs the real main.mjs (byte-for-byte; a module-loader preload only makes handleRuntimeEvent reject) and
// is the falsifiable regression: on the pre-fix main.mjs the child exits 1 on the first runtime event.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnTestKernel, stopTestKernel } from './helpers/spawn-env.mjs'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'
import { waitUntil } from './helpers/deterministic.mjs'

const MAIN_PATH = fileURLToPath(new URL('../main.mjs', import.meta.url))
const FIXTURE = new URL('./fixtures/k48-throwing-runtime-event.mjs', import.meta.url).href
const FAULTS_MODULE = new URL('../src/shared/runtime-faults.mjs', import.meta.url).href

const freePort = () => new Promise((ok, fail) => {
  const s = createNetServer()
  s.once('error', fail)
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)) })
})

function rpc(port, name, input = {}) {
  return new Promise((ok, fail) => {
    const body = JSON.stringify({ input })
    const req = httpRequest({ host: '127.0.0.1', port, path: `/api/rpc/${name}`, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      let text = ''
      res.on('data', c => { text += c })
      res.on('end', () => { try { ok(JSON.parse(text)) } catch (err) { fail(err) } })
    })
    req.on('error', fail)
    req.end(body)
  })
}

// Collect process-level unhandled rejections raised while `fn` runs (plus a few turns of the loop after it).
async function captureUnhandled(fn) {
  const seen = []
  const onRejection = reason => { seen.push(reason) }
  process.on('unhandledRejection', onRejection)
  try {
    await fn()
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r))
  } finally {
    process.off('unhandledRejection', onRejection)
  }
  return seen
}

function recordingLog() {
  const lines = []
  const push = level => (message, data) => lines.push({ level, message: String(message), data })
  return { lines, info: push('info'), warn: push('warn'), error: push('error') }
}

test('#48 real main.mjs: a rejecting handleRuntimeEvent does not kill the kernel and is logged with stack + exposed in get-diagnostics', async () => {
  const home = makeTempRoot('ic-k48-main-')
  const port = await freePort()
  const mcpPort = await freePort()
  let out = ''
  let exit = null
  const child = spawnTestKernel([
    '--import', FIXTURE, MAIN_PATH, '--no-engine',
    '--port', String(port), '--mcp-port', String(mcpPort),
    '--data-dir', join(home, 'data'), '--workspace', join(home, 'ws'),
  ], {
    env: { ...process.env, INFINITE_CODE_HOME: home, HERMES_HOME: join(home, 'hermes'), K48_THROW_ON: 'chat.' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', c => { out += c })
  child.stderr.on('data', c => { out += c })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => { exit = { code, signal }; resolve() }))
  try {
    await waitUntil(() => exit || /listening on http/.test(out), { timeoutMs: 15_000, label: 'kernel listening or exited' })
    assert.match(out, /listening on http/, `kernel did not start:\n${out}`)

    const created = await rpc(port, 'create-topic', { title: 'k48 regression' })
    const topicId = created?.result?.topic?.id || created?.topic?.id
    assert.ok(topicId, `create-topic returned no id: ${JSON.stringify(created).slice(0, 200)}`)
    const sent = await rpc(port, 'send-topic-message', { topicId, content: 'trigger a runtime run' })
    assert.notEqual(sent?.ok, false, `send-topic-message failed: ${JSON.stringify(sent).slice(0, 200)}`)

    // --no-engine: the run fails at once (HARNESS_NOT_INSTALLED) -> chat.run.started/failed -> both handlers reject.
    const faults = await waitUntil(async () => {
      if (exit) return exit
      const diag = await rpc(port, 'get-diagnostics')
      const snapshot = (diag?.result || diag)?.runtimeFaults
      return snapshot?.bySource?.['runtime-event'] >= 2 && snapshot
    }, 'two runtime-event faults or kernel exit')
    assert.equal(exit, null, `kernel process died on a rejected runtime event: exit=${JSON.stringify(exit)}\n${out.slice(-1500)}`)
    assert.ok(faults, 'get-diagnostics must expose runtimeFaults')
    assert.ok(faults.bySource['runtime-event'] >= 2, `expected >=2 runtime-event faults, got ${JSON.stringify(faults.bySource)}`)
    const types = faults.recent.filter(f => f.source === 'runtime-event').map(f => f.context.type).sort()
    assert.ok(types.includes('chat.run.started') && types.includes('chat.run.failed'), `fault types: ${types}`)
    const one = faults.recent.find(f => f.source === 'runtime-event')
    assert.match(one.message, /k48 injected handleRuntimeEvent failure/)
    assert.match(one.stack, /k48HandleRuntimeEvent/, 'the full stack must be kept')
    assert.equal(faults.bySource.unhandledRejection || 0, 0, 'the forwarder must catch it before it becomes an unhandledRejection')

    // Logged at ERROR with the stack, and persisted to logs/runtime-faults.jsonl.
    assert.match(out, /ERROR\s+\[infinite-code\] \[workbench\] runtime event handler failed .*k48 injected.*k48HandleRuntimeEvent/)
    const jsonl = join(home, 'logs', 'runtime-faults.jsonl')
    assert.ok(existsSync(jsonl), 'runtime-faults.jsonl must be written')
    const rows = readFileSync(jsonl, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.ok(rows.length >= 2 && rows.every(r => r.source === 'runtime-event' && r.stack.includes('k48HandleRuntimeEvent')))

    // The kernel still serves and still shuts down cleanly.
    const state = await rpc(port, 'get-diagnostics')
    assert.equal((state?.result || state)?.brand, 'WishRun')
    stopTestKernel(child)
    await exited
    assert.deepEqual(exit, { code: 0, signal: null })
  } finally {
    if (exit === null) { child.kill('SIGKILL'); await exited }
    rmSync(home, { recursive: true, force: true })
  }
})

test('#48 session-runtime: an emitPluginEvent that returns a rejecting promise is logged, never an unhandledRejection', async () => {
  const dir = makeTempRoot('ic-k48-emit-')
  const log = recordingLog()
  const runtime = createSessionRuntime({
    dataDir: dir,
    adapters: new Map(),
    log,
    emitPluginEvent: async type => { throw new Error(`async plugin handler failed for ${type}`) },
  })
  try {
    const unhandled = await captureUnhandled(async () => {
      const s = runtime.createSession({ title: 'k48 emit' })
      const done = await runtime.run(s.id, 'go', { wait: true })
      assert.ok(done, 'run must settle')
    })
    assert.deepEqual(unhandled.map(e => String(e?.message || e)), [])
    const failed = log.lines.filter(l => l.level === 'error' && l.message.includes('plugin event failed'))
    assert.ok(failed.length >= 2, `expected the rejections to be logged at error, got ${JSON.stringify(log.lines.map(l => l.message))}`)
    assert.ok(failed.every(l => /async plugin handler failed/.test(l.data.error) && /Error: async plugin handler failed/.test(l.data.stack)))
  } finally {
    runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#48 session-runtime: a queued pump that hits a closed database is logged, never an unhandledRejection', async () => {
  const dir = makeTempRoot('ic-k48-pump-')
  const log = recordingLog()
  const runtime = createSessionRuntime({ dataDir: dir, adapters: new Map(), log })
  try {
    const unhandled = await captureUnhandled(async () => {
      const s = runtime.createSession({ title: 'k48 pump' })
      runtime.run(s.id, 'go') // schedules pump on setImmediate
      runtime.close() // ...which then runs against a closed database
    })
    assert.deepEqual(unhandled.map(e => String(e?.message || e)), [])
    const pumpErr = log.lines.find(l => l.level === 'error' && l.message.includes('run pump failed'))
    assert.ok(pumpErr, `pump failure must be logged: ${JSON.stringify(log.lines.map(l => l.message))}`)
    assert.match(pumpErr.data.error, /database is not open/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Process-level policy, in a child so the handlers never touch the test runner's own process.
function runChild(script) {
  return new Promise(resolve => {
    execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 15000 }, (err, stdout, stderr) => {
      resolve({ exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr })
    })
  })
}

test('#48 process handlers: unhandledRejection is logged with stack + counted and the process keeps running', async () => {
  const res = await runChild(`
    const { createFaultLog, installProcessFaultHandlers } = await import(${JSON.stringify(FAULTS_MODULE)})
    const lines = []
    const log = { info() {}, warn() {}, error: (m, d) => lines.push({ m, d }) }
    const faults = createFaultLog()
    installProcessFaultHandlers({ log, faults, onFatal: () => { console.log('FATAL'); process.exit(1) } })
    const observed = new Promise(resolve => process.once('unhandledRejection', resolve))
    Promise.reject(new Error('k48 dropped rejection'))
    await observed
    const snap = faults.snapshot()
    console.log(JSON.stringify({ alive: true, total: snap.total, bySource: snap.bySource, stack: snap.recent[0]?.stack, logged: lines.map(l => l.m), loggedStack: lines[0]?.d?.stack }))
  `)
  assert.equal(res.exitCode, 0, res.stderr)
  const r = JSON.parse(res.stdout.trim().split('\n').pop())
  assert.equal(r.alive, true)
  assert.equal(r.total, 1)
  assert.deepEqual(r.bySource, { unhandledRejection: 1 })
  assert.match(r.stack, /Error: k48 dropped rejection\n\s+at /)
  assert.match(r.logged[0], /UNHANDLED PROMISE REJECTION/)
  assert.match(r.loggedStack, /k48 dropped rejection/)
})

test('#48 process handlers: uncaughtException is logged with stack + counted and then exits non-zero via onFatal', async () => {
  const res = await runChild(`
    const { createFaultLog, installProcessFaultHandlers } = await import(${JSON.stringify(FAULTS_MODULE)})
    const log = { info() {}, warn() {}, error: (m, d) => console.log(JSON.stringify({ m, stack: d.stack })) }
    const faults = createFaultLog()
    installProcessFaultHandlers({ log, faults, onFatal: () => { console.log('FATAL total=' + faults.snapshot().total); process.exit(7) } })
    setImmediate(() => { throw new Error('k48 sync throw escaped') })
    setImmediate(() => console.log('STILL RUNNING'))
  `)
  assert.equal(res.exitCode, 7, `expected onFatal exit, got ${res.exitCode}: ${res.stdout}${res.stderr}`)
  assert.doesNotMatch(res.stdout, /STILL RUNNING/)
  assert.match(res.stdout, /UNCAUGHT EXCEPTION/)
  assert.match(res.stdout, /k48 sync throw escaped/)
  assert.match(res.stdout, /FATAL total=1/)
})

test('#48 guardRequestHandler: a rejecting async http handler answers 500 instead of escaping', async () => {
  const { guardRequestHandler } = await import(FAULTS_MODULE)
  const { createServer } = await import('node:http')
  const log = recordingLog()
  const server = createServer(guardRequestHandler(async () => { throw new Error('k48 handler blew up') }, { log, label: '[k48]' }))
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  try {
    const unhandled = await captureUnhandled(async () => {
      const status = await new Promise((ok, fail) => {
        const req = httpRequest({ host: '127.0.0.1', port: server.address().port, path: '/x' }, res => { res.resume(); res.on('end', () => ok(res.statusCode)) })
        req.on('error', fail)
        req.end()
      })
      assert.equal(status, 500)
    })
    assert.deepEqual(unhandled, [])
    const line = log.lines.find(l => l.level === 'error' && l.message === '[k48] request handler failed')
    assert.ok(line && /k48 handler blew up/.test(line.data.stack))
  } finally {
    await new Promise(r => server.close(r))
  }
})
