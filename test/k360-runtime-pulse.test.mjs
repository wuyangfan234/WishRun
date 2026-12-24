// @tier integration @area ops
// #360 One data directory through several lives of the real kernel: how each run ended is in the one record of #357,
// and get-runtime-pulse shows it together with a real stall.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { hashPassword } from '../src/auth.mjs'
import { CLEAN_MARKER } from '../src/core/database-startup.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { cleanKernelEnv, spawnTestKernel } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const main = fileURLToPath(new URL('../main.mjs', import.meta.url))
const pulseModule = new URL('../src/shared/pulse.mjs', import.meta.url).href
const cli = ['--disable-warning=ExperimentalWarning', main, '--no-build-web', '--no-engine', '--port', '0', '--mcp-port', '0']
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const SECRET = 'tok-' + '0123456789abcdef'

// On SIGUSR2 the kernel does what the file says.
const hook = file => `import { readFileSync } from 'node:fs'
  process.on('SIGUSR2', () => {
    const what = readFileSync(${JSON.stringify(file)}, 'utf8')
    if (what === 'block') { const end = performance.now() + 2300; while (performance.now() < end); }
    if (what === 'reject') Promise.reject(new Error('lost promise "private prompt"'))
    if (what === 'throw') throw new Error('broken with key ${SECRET}')
    if (what === 'cut') { // killed in the same turn in which the kernel's own SIGTERM handler began the shutdown
      process.once('SIGTERM', () => process.kill(process.pid, 'SIGKILL'))
      process.kill(process.pid, 'SIGTERM')
    }
  })`

test('#360 clean stop, stall, crash, kill and --rpc in between', { skip: process.platform === 'win32' && 'needs POSIX signals' }, async t => {
  const { root } = tempDir(t, 'ic-k360-')
  const dataDir = join(root, 'data')
  const command = join(root, 'command')
  mkdirSync(dataDir)
  const env = cleanKernelEnv({ HOME: root, INFINITE_CODE_HOME: root, INFINITE_CODE_DATA_DIR: dataDir, HERMES_HOME: join(root, 'hermes') })
  const record = () => JSON.parse(readFileSync(join(dataDir, CLEAN_MARKER), 'utf8'))

  // Starts a kernel, runs `use`, ends it with `signal` (or lets it end by itself). Returns what it said at its start.
  async function life(signal, use = () => {}) {
    const child = spawnTestKernel(['--import', 'data:text/javascript,' + encodeURIComponent(hook(command)), ...cli], {
      env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL',
    })
    const closed = once(child, 'close')
    let logs = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { logs += b })
    try {
      await waitUntil(() => child.exitCode !== null || /listening on http/.test(logs), { label: 'kernel listener', timeoutMs: 20_000 })
      const [, base] = logs.match(/listening on (http:\S+?)["\s]/) || assert.fail(logs)
      const rpc = async name => (await (await fetch(`${base}/api/rpc/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).result
      const pulse = await rpc('get-runtime-pulse')
      await use({ rpc, tell: what => { writeFileSync(command, what); child.kill('SIGUSR2') }, logs: () => logs })
      if (signal) child.kill(signal)
      const [code] = await closed
      return { ...pulse, code, logs }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
  }

  // 1. First run: nothing before it. A real block is recorded, get-state stays as it was.
  const first = await life('SIGTERM', async ({ rpc, tell, logs }) => {
    tell('block')
    await waitUntil(() => /event loop blocked/.test(logs()), { label: 'stall reported', timeoutMs: 20_000 })
    const { events, uptimeMs, warnMs } = await rpc('get-runtime-pulse')
    assert.equal(events.length, 1)
    assert.equal(events[0].suspectedSleep, false)
    assert.ok(events[0].durationMs >= 2000 && events[0].durationMs < uptimeMs, JSON.stringify(events))
    assert.ok(Math.abs(events[0].startedAt + events[0].durationMs - Date.now()) < 20_000)
    assert.equal(warnMs, 2000)
    for (const name of ['get-state', 'get-diagnostics']) assert.doesNotMatch(JSON.stringify(await rpc(name)), /suspectedSleep|lastExit/, name)
  })
  assert.deepEqual([first.lastExit, first.events, first.code], [null, [], 0])
  assert.deepEqual(Object.keys(record().databases).length, 2)

  // 2. After SIGTERM. Then a crash: the reason is stored without the key, and nothing is certified.
  const second = await life(null, ({ tell }) => tell('throw'))
  const { at, ...clean } = second.lastExit
  assert.deepEqual(clean, { clean: true, reason: 'stopped', signal: 'SIGTERM', exitCode: 0, fault: null })
  assert.ok(Math.abs(at - Date.now()) < 60_000)
  assert.equal(second.code, 1)
  assert.deepEqual(record().databases, {})

  // 3. After the crash. A --rpc command in between is no kernel run and passes the record on.
  const oneShot = spawnSync(process.execPath, [...cli, '--rpc', 'get-runtime-pulse'], { env, encoding: 'utf8', timeout: 30_000 })
  assert.equal(oneShot.status, 0, oneShot.stderr)
  const third = await life('SIGKILL', async ({ tell, logs }) => {
    tell('reject')
    await waitUntil(() => /UNHANDLED PROMISE REJECTION/.test(logs()), { label: 'rejection logged', timeoutMs: 20_000 })
  })
  assert.deepEqual(third.lastExit, JSON.parse(oneShot.stdout).lastExit)
  assert.deepEqual([third.lastExit.clean, third.lastExit.reason, third.lastExit.exitCode], [false, 'uncaughtException', 1])
  assert.deepEqual([third.lastExit.fault.source, third.lastExit.fault.message], ['uncaughtException', 'broken with key …'])
  assert.match(oneShot.stderr, /quick_check start kernel\.sqlite/, 'a crash record does not vouch for the databases')
  assert.equal(existsSync(join(dataDir, CLEAN_MARKER)), false)

  // 4. After SIGKILL there is no record. The fault log names the rejection that run survived.
  const fourth = await life(null, ({ tell }) => tell('cut'))
  const { lastWriteAt, fault, ...killed } = fourth.lastExit
  assert.deepEqual(killed, { clean: false, reason: 'killed', at: null, signal: null, exitCode: null })
  assert.ok(Math.abs(lastWriteAt - Date.now()) < 60_000)
  assert.deepEqual([fault.source, fault.message], ['unhandledRejection', 'lost promise "…"'])

  // 5. After a shutdown that was cut short. The rejection of an older run is not blamed again.
  const fifth = await life('SIGINT')
  const { at: began, ...cut } = fifth.lastExit
  assert.deepEqual(cut, { clean: false, reason: 'incomplete', signal: 'SIGTERM', exitCode: 0, fault: null })
  assert.ok(began > 0)
  assert.equal(record().exit.signal, 'SIGINT')
  assert.deepEqual(readdirSync(dataDir).filter(name => /exit|clean/.test(name)), [CLEAN_MARKER], 'one record, no second file')
})

test('#360 a running pulse does not keep a process alive', () => {
  const script = `import { createPulse } from ${JSON.stringify(pulseModule)}; createPulse()`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 })
  assert.deepEqual([r.error, r.status, r.stderr], [undefined, 0, ''])
})

test('#360 get-runtime-pulse needs the same login as get-diagnostics and answers without a pulse', async t => {
  const { root, defer } = tempDir(t, 'ic-k360-')
  const core = createCoreEngine({ dataDir: root, workspaceDir: root, log: quiet })
  defer(() => core.dispose())
  const { uptimeMs, ...rest } = await core.dispatchRpc('get-runtime-pulse')
  assert.ok(uptimeMs > 0)
  assert.deepEqual(rest, { warnMs: null, events: [], lastExit: null })

  const server = createStandaloneServer({ core, log: quiet })
  defer(() => server.close())
  const { port } = await server.listen(0, '127.0.0.1')
  const statuses = () => Promise.all(['get-runtime-pulse', 'get-diagnostics'].map(async name =>
    (await fetch(`http://127.0.0.1:${port}/api/rpc/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status))
  assert.deepEqual(await statuses(), [200, 200])
  core.db.updateAuthConfig({ enabled: true, username: 'admin', passwordHash: await hashPassword('secret-pass-1'), secret: 'k360-secret' })
  assert.deepEqual(await statuses(), [401, 401])
})
