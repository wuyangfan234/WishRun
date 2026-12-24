// @tier integration @area ops server
// Tests for --init, G22 dataDir single-instance lock, standalone infinite-code.sqlite persistence,
// infinite-code MCP server naming, remove(sid) MCP token revocation, and adapter usage event fallback.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { STUDIO_PLUGINS_ROOT } from '../src/config.mjs'
import { formatInitReport, runInit } from '../src/init.mjs'
import { LOCK_FILENAME, acquireDataDirLock, isProcessAlive, readLockFile } from '../src/lock.mjs'
import { createCoreEngine, MCP_SERVER_NAME } from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { CONNECT_EVENTS, PLUGIN_EVENTS, createSessionRuntime } from '../src/session-runtime.mjs'
import { RUN_TIMEOUT_MS } from '../src/shared/limits.mjs'
import { cleanKernelEnv, spawnTestKernel, stopTestKernel } from './helpers/spawn-env.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const MAIN_PATH = fileURLToPath(new URL('../main.mjs', import.meta.url))
const quietLog = () => ({ info() {}, warn() {}, error() {} })
const modeOf = p => statSync(p).mode & 0o777

function makeTempDir(prefix = 'infinite-code-init-') {
  const dir = makeTempRoot(prefix)
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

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

function runCli(args, env = process.env) {
  return new Promise(resolve => {
    execFile(process.execPath, [MAIN_PATH, ...args], { env, timeout: 20000 }, (error, stdout, stderr) => {
      resolve({
        exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      })
    })
  })
}

function waitForOutput(child, pattern, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`timed out waiting for ${pattern}; output:\n${buf}`))
    }, timeoutMs)
    const onData = chunk => {
      buf += String(chunk)
      if (pattern.test(buf)) {
        cleanup()
        resolve(buf)
      }
    }
    const onExit = code => {
      cleanup()
      reject(new Error(`process exited early (code=${code}) before ${pattern}; output:\n${buf}`))
    }
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout?.off('data', onData)
      child.stderr?.off('data', onData)
      child.off('exit', onExit)
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('exit', onExit)
  })
}

function waitForExit(child, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) return resolve(child.exitCode)
    const timer = setTimeout(() => reject(new Error('timed out waiting for child exit')), timeoutMs)
    child.once('exit', code => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

function waitFor(pred, { timeoutMs = 5000, intervalMs = 20, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = () => {
      if (pred()) return resolve()
      if (Date.now() >= deadline) return reject(new Error(`timed out waiting for ${label}`))
      setTimeout(poll, intervalMs)
    }
    poll()
  })
}

// ---------------------------------------------------------------------------
// 1. --init idempotent provisioning & permissions
// ---------------------------------------------------------------------------

test('init: idempotently creates workspace dirs without creating or touching Hermes profiles', () => {
  const { dir, cleanup } = makeTempDir()
  try {
    const home = join(dir, 'ic-home')
    const hermesHome = join(dir, 'hermes')
    const env = { INFINITE_CODE_HOME: home, HERMES_HOME: hermesHome }

    const r1 = runInit({ env })
    assert.equal(r1.ok, true)
    assert.equal(r1.exitCode, 0)
    assert.equal(Object.hasOwn(r1, 'hermesProfile'), false)
    assert.equal(r1.directories.length, 4)
    assert.deepEqual(r1.directories.map(d => d.action), ['created', 'created', 'created', 'created'])
    assert.equal(existsSync(join(home, 'data')), true)
    assert.equal(existsSync(join(home, 'logs')), true)
    assert.equal(existsSync(join(home, 'workspace')), true)
    assert.equal(existsSync(hermesHome), false, '--init must not create any Hermes profile directory')
    const reportText = formatInitReport(r1)
    assert.match(reportText.split('\n', 1)[0], /^WishRun v\S+ 环境初始化$/, '#81 report title uses the display brand')
    assert.ok(r1.nextSteps.some(s => s.includes('启动 WishRun 独立工作台服务')))
    assert.match(reportText, /结果: OK/)
    assert.doesNotMatch(reportText, /隔离 Profile/)

    // Second run is idempotent and reports existing directories.
    const r2 = runInit({ env })
    assert.equal(r2.ok, true)
    assert.equal(r2.exitCode, 0)
    assert.deepEqual(r2.directories.map(d => d.action), ['exists', 'exists', 'exists', 'exists'])
    assert.equal(existsSync(hermesHome), false)
  } finally {
    cleanup()
  }
})

test('init: refuses Studio plugin tree and CLI --init --json emits zero stderr noise (no ExperimentalWarning) and no lockfile', async () => {
  const { dir, cleanup } = makeTempDir()
  try {
    const studioTarget = join(STUDIO_PLUGINS_ROOT, 'global', 'plugin-data', 'protected')
    const refused = runInit({ dataDir: studioTarget, home: join(dir, 'h'), env: { HERMES_HOME: join(dir, 'hermes') } })
    assert.equal(refused.ok, false)
    assert.equal(refused.exitCode, 2)
    assert.match(refused.error, /Studio plugin tree/)
    assert.equal(existsSync(join(dir, 'h')), false, 'must not create dirs when Studio guard triggers')

    const home = join(dir, 'cli-home')
    const hermesRoot = join(dir, 'cli-hermes')
    const res = await runCli(['--init', '--json'], {
      ...process.env,
      INFINITE_CODE_HOME: home,
      HERMES_HOME: hermesRoot,
    })
    assert.equal(res.exitCode, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`)
    assert.equal(res.stderr, '', 'CLI --init --json must not load node:sqlite or emit ExperimentalWarning')
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.ok, true)
    assert.equal(Object.hasOwn(parsed, 'hermesProfile'), false)
    assert.equal(existsSync(join(home, 'data', LOCK_FILENAME)), false, '--init must not acquire dataDir lock')
    assert.equal(existsSync(join(hermesRoot, 'profiles', 'infinite-code')), false, 'CLI --init must not create profiles/infinite-code')
  } finally {
    cleanup()
  }
})

// ---------------------------------------------------------------------------
// 2. G22 single-instance dataDir O_EXCL lock (unit + real CLI processes)
// ---------------------------------------------------------------------------

test('G22 lock: O_EXCL blocks live PID with KERNEL_DATADIR_LOCKED, recovers dead-PID and corrupt stale locks, release is idempotent', () => {
  const { dir, cleanup } = makeTempDir()
  try {
    const dataDir = join(dir, 'data')
    const lock1 = acquireDataDirLock(dataDir, { pid: process.pid })
    assert.equal(existsSync(lock1.lockPath), true)
    if (process.platform !== 'win32') assert.equal(modeOf(lock1.lockPath), 0o600)
    assert.equal(lock1.recoveredStale, null)
    assert.equal(readLockFile(lock1.lockPath)?.pid, process.pid)

    assert.throws(
      () => acquireDataDirLock(dataDir, { pid: process.pid + 1 }),
      err => err?.code === 'KERNEL_DATADIR_LOCKED' && err.holderPid === process.pid,
    )

    lock1.release()
    lock1.release()
    assert.equal(existsSync(lock1.lockPath), false)

    const lockPath = join(dataDir, LOCK_FILENAME)
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, acquiredAt: '2020-01-01T00:00:00.000Z', token: 'dead-tok' }))
    const lock2 = acquireDataDirLock(dataDir, { pid: process.pid, isAlive: pid => pid === process.pid })
    assert.equal(lock2.recoveredStale?.reason, 'dead-pid')
    assert.equal(lock2.recoveredStale?.pid, 999999)
    assert.equal(readLockFile(lockPath)?.token, lock2.token)
    lock2.release()

    writeFileSync(lockPath, '{not-valid-json')
    const lock3 = acquireDataDirLock(dataDir, { pid: process.pid })
    assert.equal(lock3.recoveredStale?.reason, 'corrupt')
    lock3.release()
    assert.equal(isProcessAlive(process.pid), true)
  } finally {
    cleanup()
  }
})

test('G22 lock CLI: second standalone main.mjs on same dataDir exits 2 while --init/--doctor succeed; SIGTERM releases and stale lock recovers', async () => {
  const { dir, cleanup } = makeTempDir()
  let child = null
  try {
    const home = join(dir, 'home')
    const dataDir = join(home, 'data')
    const workspace = join(home, 'workspace')
    const hermesRoot = join(dir, 'hermes')
    const port = await getFreePort()
    const env = cleanKernelEnv({ INFINITE_CODE_HOME: home, HERMES_HOME: hermesRoot })

    child = spawnTestKernel([
      MAIN_PATH,
      '--no-engine',
      '--port', String(port),
      '--data-dir', dataDir,
      '--workspace', workspace,
    ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    await waitForOutput(child, /listening on http:\/\/127\.0\.0\.1:/)

    const lockPath = join(dataDir, LOCK_FILENAME)
    assert.equal(existsSync(lockPath), true)
    assert.equal(readLockFile(lockPath)?.pid, child.pid)

    // Second instance on same dataDir must be refused with exit code 2.
    const dup = await runCli([
      '--no-engine',
      '--data-dir', dataDir,
      '--workspace', workspace,
      '--rpc', 'get-diagnostics',
    ], env)
    assert.equal(dup.exitCode, 2, `expected exit 2 on duplicate dataDir, stderr=${dup.stderr}`)
    assert.match(dup.stderr, /KERNEL_DATADIR_LOCKED/)

    // --init and --doctor do NOT acquire dataDir lock while server runs.
    const initRes = await runCli(['--init', '--json', '--home', home], env)
    assert.equal(initRes.exitCode, 0, `init should succeed while locked: ${initRes.stderr}`)
    const docRes = await runCli(['--doctor', '--json', '--data-dir', dataDir, '--workspace', workspace], env)
    assert.ok(docRes.exitCode === 0 || docRes.exitCode === 1, 'doctor must complete without lock exit 2')
    assert.doesNotMatch(docRes.stderr, /KERNEL_DATADIR_LOCKED/)

    // SIGTERM stops first instance and releases kernel.lock.
    stopTestKernel(child)
    const exitCode = await waitForExit(child)
    child = null
    assert.equal(exitCode, 0)
    assert.equal(existsSync(lockPath), false, 'stop() must release kernel.lock')

    // Dead-PID stale lock left behind is recovered automatically by a fresh --rpc run.
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, acquiredAt: '2020-01-01T00:00:00.000Z', token: 'stale' }))
    const recovered = await runCli([
      '--no-engine',
      '--data-dir', dataDir,
      '--workspace', workspace,
      '--rpc', 'get-diagnostics',
    ], env)
    assert.equal(recovered.exitCode, 0, `expected recovery exit 0, stderr=${recovered.stderr}`)
    const diag = JSON.parse(recovered.stdout)
    assert.equal(diag.brand, 'WishRun')
    assert.equal(existsSync(lockPath), false, 'recovered run releases kernel.lock on exit')
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGKILL')
      await waitForExit(child).catch(() => {})
    }
    cleanup()
  }
})

// ---------------------------------------------------------------------------
// 3. Standalone infinite-code MCP server naming & main.mjs MCP bridge identity
// ---------------------------------------------------------------------------

test('standalone MCP naming: session-runtime, mcp-bridge, and main.mjs default to infinite-code', async () => {
  const { dir, cleanup } = makeTempDir()
  let child = null
  try {
    assert.equal(MCP_SERVER_NAME, 'infinite-code')

    // 1) session-runtime default mcpServerName = 'infinite-code'
    const seenDefault = []
    const rtDefault = createSessionRuntime({
      dataDir: join(dir, 'rt-default'),
      adapter: {
        onUpdate: () => () => {},
        createSession: async args => { seenDefault.push(args) },
        prompt: async () => ({ stopReason: 'end_turn', usage: null }),
        cancel: async () => {},
      },
      log: quietLog(),
      mcpUrlFor: sid => `http://127.0.0.1:9/mcp/${sid}`,
    })
    try {
      const s = rtDefault.createSession({ title: 'default-name' })
      await rtDefault.run(s.id, 'hi', { wait: true })
      assert.equal(seenDefault[0].mcpServers[0].name, 'infinite-code')
    } finally {
      rtDefault.close()
    }

    // 2) main.mjs exposes MCP bridge with serverInfo.name === 'infinite-code'
    const httpPort = await getFreePort()
    const mcpPort = await getFreePort()
    child = spawnTestKernel([
      MAIN_PATH,
      '--port', String(httpPort),
      '--mcp-port', String(mcpPort),
      '--data-dir', join(dir, 'main-data'),
      '--workspace', join(dir, 'main-ws'),
    ], {
      env: cleanKernelEnv({ INFINITE_CODE_HOME: join(dir, 'main-home') }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await waitForOutput(child, /listening on http:\/\/127\.0\.0\.1:/)
    const resp = await fetch(`http://127.0.0.1:${mcpPort}/mcp/probe_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    assert.equal(resp.status, 200)
    const body = await resp.json()
    assert.equal(body.result.serverInfo.name, 'infinite-code')
    stopTestKernel(child)
    assert.equal(await waitForExit(child), 0)
    child = null
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGKILL')
      await waitForExit(child).catch(() => {})
    }
    cleanup()
  }
})

// ---------------------------------------------------------------------------
// 4. Core SQLite persistence across restarts (infinite-code.sqlite)
// ---------------------------------------------------------------------------

test('core persistence: settings, projects, topics, and todos persist in infinite-code.sqlite across restarts', async () => {
  const { dir, cleanup } = makeTempDir()
  try {
    const dataDir = join(dir, 'core-data')
    const c1 = createCoreEngine({ dataDir, workspaceDir: dir, log: quietLog() })
    c1.db.updateSettings({ onboardingCompleted: true, retentionDays: 45 })
    const proj = c1.db.createProject({ name: 'demo', displayName: 'Demo', repoPath: dir })
    const topic = c1.db.createTopic({ title: 'Persist Topic', projectId: proj.id })
    const todo = c1.db.createTodo({ projectId: proj.id, topicId: topic.id, title: 'Persist Card' })
    assert.equal(existsSync(join(dataDir, 'infinite-code.sqlite')), true)
    c1.dispose()

    const c2 = createCoreEngine({ dataDir, workspaceDir: dir, log: quietLog() })
    try {
      const state = await c2.dispatchRpc('get-state', {})
      assert.equal(state.settings.onboardingCompleted, true)
      assert.equal(state.settings.retentionDays, 45)
      assert.equal(state.projects.find(p => p.id === proj.id)?.displayName, 'Demo')
      assert.equal(state.topics.find(t => t.id === topic.id)?.title, 'Persist Topic')
      assert.equal(state.todos.find(t => t.id === todo.id)?.title, 'Persist Card')
    } finally {
      c2.dispose()
    }
  } finally {
    cleanup()
  }
})

// ---------------------------------------------------------------------------
// 5. remove(sid) revokes MCP token + listedAt
// ---------------------------------------------------------------------------

test('remove(sid) revokes the session MCP token and listedAt immediately', async () => {
  const { dir, cleanup } = makeTempDir()
  const tools = new Map([
    ['ping_tool', {
      name: 'ping_tool',
      description: 'ping',
      execute: async (_input, run) => ({ ok: true, data: { sid: run.identity.sessionId } }),
    }],
  ])
  const bridge = createMcpBridge({
    tools,
    makeRun: identity => ({ identity, signal: AbortSignal.timeout(RUN_TIMEOUT_MS) }),
    log: quietLog(),
  })
  const { port } = await bridge.listen(0, '127.0.0.1')
  const mcpTokens = new Map()
  let capturedUrl = null
  const rt = createSessionRuntime({
    dataDir: join(dir, 'revoke-data'),
    log: quietLog(),
    adapter: {
      onUpdate: () => () => {},
      createSession: async ({ mcpServers }) => { capturedUrl = mcpServers[0]?.url || null },
      prompt: async () => ({ stopReason: 'end_turn', usage: null }),
      cancel: async () => {},
    },
    mcpUrlFor: sid => {
      const key = String(sid)
      let tok = mcpTokens.get(key)
      if (!tok) {
        tok = bridge.issueToken({ sessionId: key, userId: 1, profile: 'default' })
        mcpTokens.set(key, tok)
      }
      return bridge.urlFor(tok)
    },
    onSessionRemoved: sid => {
      mcpTokens.delete(String(sid))
      bridge.revokeSession(sid)
    },
  })
  try {
    const { id: sid } = rt.createSession({ title: 'ephemeral' })
    await rt.run(sid, 'go', { wait: true })
    assert.ok(capturedUrl, 'session received MCP url')
    const token = capturedUrl.split('/mcp/')[1]
    assert.ok(bridge.resolveToken(token), 'token is active before remove')

    const listResp = await fetch(`http://127.0.0.1:${port}/mcp/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(listResp.status, 200)
    assert.equal(bridge.toolsListedSince(sid, 0), true, 'listedAt recorded before remove')

    const callOk = await fetch(`http://127.0.0.1:${port}/mcp/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ping_tool', arguments: {} } }),
    })
    const callOkBody = await callOk.json()
    assert.equal(callOkBody.result.isError, false)

    rt.remove(sid)
    assert.equal(bridge.resolveToken(token), null, 'token revoked on remove(sid)')
    assert.equal(bridge.toolsListedSince(sid, 0), false, 'listedAt cleared on remove(sid)')

    const callAfter = await fetch(`http://127.0.0.1:${port}/mcp/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ping_tool', arguments: {} } }),
    })
    const callAfterBody = await callAfter.json()
    assert.equal(callAfterBody.error?.code, -32001, 'revoked token is rejected with MCP_TOKEN_INVALID (-32001)')
  } finally {
    rt.close()
    await bridge.close()
    cleanup()
  }
})

// ---------------------------------------------------------------------------
// 6. session-runtime consumes adapter `type: 'usage'` event as fallback
// ---------------------------------------------------------------------------

test('usage fallback: consumes adapter type:"usage" event when result.usage is missing, while preferring result.usage when present', async () => {
  const { dir, cleanup } = makeTempDir()
  const listeners = new Set()
  let mode = 'fallback'
  const adapter = {
    onUpdate: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createSession: async () => {},
    prompt: async (sessionId, _text) => {
      if (mode === 'fallback') {
        for (const fn of listeners) {
          fn({ type: 'text.delta', sessionId, text: 'hello' })
          fn({
            type: 'usage',
            sessionId,
            usage: { contextUsed: 2048, contextSize: 128000, cost: { amount: 0.02, currency: 'USD' } },
          })
        }
        return { stopReason: 'end_turn', usage: null }
      }
      if (mode === 'prefer-result') {
        for (const fn of listeners) {
          fn({ type: 'usage', sessionId, usage: { contextUsed: 100, contextSize: 1000 } })
        }
        return { stopReason: 'end_turn', usage: { inputTokens: 77, outputTokens: 33, isEstimated: false } }
      }
      return { stopReason: 'end_turn', usage: null }
    },
    cancel: async () => {},
  }

  const pluginEvents = []
  const rt = createSessionRuntime({
    dataDir: join(dir, 'usage-data'),
    adapter,
    log: quietLog(),
    emitPluginEvent: (type, data) => pluginEvents.push({ type, data }),
  })
  try {
    const s = rt.createSession({ title: 'usage-test' })
    const connectFrames = []
    const conn = rt.connect(s.id, f => connectFrames.push(f))

    mode = 'fallback'
    const r1 = await rt.run(s.id, 'first', { wait: true })
    await waitFor(() => pluginEvents.some(e => e.type === PLUGIN_EVENTS.completed && e.data.run_id === r1.run_id))
    assert.equal(r1.usage?.contextUsed, 2048)
    assert.equal(r1.usage?.contextSize, 128000)
    assert.deepEqual(r1.usage?.cost, { amount: 0.02, currency: 'USD' })
    assert.equal(r1.usage?.inputTokens, null, 'never invents inputTokens from contextUsed')
    assert.equal(r1.usage?.outputTokens, null, 'never invents outputTokens from contextSize')
    assert.equal(r1.usage?.isEstimated, false)

    const cUsage1 = connectFrames.find(f => f.event === CONNECT_EVENTS.usage && f.run_id === r1.run_id)
    assert.equal(cUsage1?.usage?.contextUsed, 2048)
    const pUsage1 = pluginEvents.find(e => e.type === PLUGIN_EVENTS.usage && e.data.run_id === r1.run_id)
    assert.equal(pUsage1?.data?.usage?.contextUsed, 2048)

    mode = 'prefer-result'
    const r2 = await rt.run(s.id, 'second', { wait: true })
    await waitFor(() => pluginEvents.some(e => e.type === PLUGIN_EVENTS.completed && e.data.run_id === r2.run_id))
    assert.equal(r2.usage?.inputTokens, 77)
    assert.equal(r2.usage?.outputTokens, 33)
    assert.equal(r2.usage?.contextUsed, undefined)

    mode = 'none'
    const r3 = await rt.run(s.id, 'third', { wait: true })
    await waitFor(() => pluginEvents.some(e => e.type === PLUGIN_EVENTS.completed && e.data.run_id === r3.run_id))
    assert.equal(r3.usage, null)
    assert.equal(pluginEvents.filter(e => e.type === PLUGIN_EVENTS.usage && e.data.run_id === r3.run_id).length, 0)

    conn.close()
  } finally {
    rt.close()
    cleanup()
  }
})
