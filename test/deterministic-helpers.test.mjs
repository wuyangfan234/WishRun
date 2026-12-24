// @tier integration @area runtime
// #237 Unit & real-process tests for shared deterministic test helpers and fake-acp-agent gates.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import {
  createDeferredGate,
  createFileGate,
  waitFramesExpr,
  waitUntil,
} from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function fakeManifest(timeouts = {}) {
  return {
    id: 'fake-acp',
    name: 'Fake ACP',
    version: '1.0.0',
    launch: { command: process.execPath, args: [FAKE_AGENT] },
    _meta: {
      'infinite-code': {
        protocol: 'acp',
        engine: 'fake',
        capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: false },
        mcp: { transport: 'http', verifyListed: false },
        permission: 'allow',
        timeouts,
      },
    },
  }
}

test('#237 waitUntil resolves with truthy value, fails cleanly on timeout, honors fatal and AbortSignal', async () => {
  let n = 0
  const val = await waitUntil(() => (++n >= 3 ? 'ready' : false), { timeoutMs: 2000, intervalMs: 5, label: 'counter' })
  assert.equal(val, 'ready')

  await assert.rejects(
    () => waitUntil(() => false, { timeoutMs: 40, intervalMs: 10, label: 'never-true' }),
    /timed out after 40ms waiting for never-true/,
  )

  await assert.rejects(
    () => waitUntil(() => { throw Object.assign(new Error('boom'), { fatal: true }) }, { timeoutMs: 5000, label: 'fatal' }),
    /boom/,
  )

  const ac = new AbortController()
  setTimeout(() => ac.abort(new Error('stop-wait')), 20)
  await assert.rejects(
    () => waitUntil(() => false, { timeoutMs: 5000, intervalMs: 10, signal: ac.signal, label: 'aborted' }),
    /stop-wait/,
  )
})

test('#237 createDeferredGate coordinates arrival, single/broadcast release, and re-arming', async () => {
  const gate = createDeferredGate()
  const order = []
  const p1 = gate.enter().then(() => order.push('p1'))
  const p2 = gate.enter().then(() => order.push('p2'))
  await gate.waitEntered(2)
  assert.equal(gate.enteredCount, 2)
  assert.equal(gate.parkedCount, 2)
  assert.deepEqual(order, [])

  assert.equal(gate.releaseOne(), true)
  await p1
  assert.deepEqual(order, ['p1'])
  assert.equal(gate.parkedCount, 1)

  gate.release()
  await p2
  assert.deepEqual(order, ['p1', 'p2'])
  assert.equal(gate.isOpen, true)

  // Open gate passes straight through until re-closed.
  await gate.enter()
  assert.equal(gate.enteredCount, 3)

  gate.close()
  let settled = false
  const p4 = gate.enter().then(() => { settled = true })
  await gate.waitEntered(4)
  assert.equal(settled, false)
  gate.release()
  await p4
  assert.equal(settled, true)
})

test('#237 createFileGate nodeWaitCommand & shWait hold child process deterministically until released', async t => {
  const { root } = tempDir(t, 'ic-det-fg-')
  const gate = createFileGate(root, 'child')
  const child = spawn(gate.nodeWaitCommand({ exitCode: 0, stdout: 'gate-done\n' }), { shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout.on('data', d => { stdout += d })
  await gate.waitReady()
  assert.equal(child.exitCode, null, 'child stays blocked before release')
  assert.ok(Number(gate.readReady()) > 0, 'ready file records child pid')
  gate.release()
  const code = await new Promise(resolve => child.once('exit', resolve))
  assert.equal(code, 0)
  assert.equal(stdout, 'gate-done\n')

  if (process.platform !== 'win32') {
    const shGate = createFileGate(root, 'shell')
    const script = join(root, 'wait.sh')
    writeFileSync(script, `#!/bin/sh\n${shGate.shWait('echo sh-done')}\n`, { mode: 0o755 })
    const sh = spawn('/bin/sh', [script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let shOut = ''
    sh.stdout.on('data', d => { shOut += d })
    await shGate.waitReady()
    assert.equal(sh.exitCode, null, 'shell child stays blocked before release')
    shGate.release()
    const shCode = await new Promise(resolve => sh.once('exit', resolve))
    assert.equal(shCode, 0)
    assert.equal(shOut.trim(), 'sh-done')
  }
})

test('#237 fake-acp-agent ready=/until= prompt gate, FAKE_ACP_CANCEL_RELEASE_FILE, and FAKE_ACP_BUSY_REJECT_COUNT', async t => {
  const { root, defer } = tempDir(t, 'ic-det-acp-')

  // 1. ready= + until= prompt gate
  const turnGate = createFileGate(root, 'turn')
  const adapter = createAcpAdapter({ manifest: fakeManifest(), log: quiet, cwd: root })
  defer(() => adapter.dispose())
  await adapter.createSession({ sessionId: 's1', cwd: root, mcpServers: [] })
  let replied = false
  const updates = []
  adapter.onUpdate(u => updates.push(u))
  const pending = adapter.prompt('s1', `${turnGate.promptTokens} hello-det`).then(r => { replied = true; return r })
  await turnGate.waitReady()
  assert.equal(replied, false, 'prompt stays in flight until release file exists')
  assert.equal(Number(turnGate.readReady()), adapter.pid)
  turnGate.release()
  const res = await pending
  assert.equal(res.stopReason, 'end_turn')
  assert.ok(updates.some(u => u.type === 'text.delta' && u.text.includes('hello-det')))

  // 1b. until= turn cancelled before release ends cleanly as cancelled (no late duplicate reply on subsequent release)
  const cancelUntilGate = createFileGate(root, 'cancel-until')
  const cancelledTurn = adapter.prompt('s1', `${cancelUntilGate.promptTokens} abort-me`)
  await cancelUntilGate.waitReady()
  await adapter.cancel('s1')
  const abortedRes = await cancelledTurn
  assert.equal(abortedRes.stopReason, 'cancelled')
  cancelUntilGate.release()
  const nextRes = await adapter.prompt('s1', 'after-cancel')
  assert.equal(nextRes.stopReason, 'end_turn')

  // 2. FAKE_ACP_CANCEL_RELEASE_FILE holds cancelled reply until released (and attaches usage when requested)
  const cancelGate = createFileGate(root, 'cancel')
  const cancelAdapter = createAcpAdapter({
    manifest: fakeManifest({ cancelMs: 5000 }),
    log: quiet,
    cwd: root,
    env: { FAKE_ACP_CANCEL_RELEASE_FILE: cancelGate.releasePath, FAKE_ACP_CANCEL_USAGE: '1' },
  })
  defer(() => cancelAdapter.dispose())
  await cancelAdapter.createSession({ sessionId: 's2', cwd: root, mcpServers: [] })
  const readyCancel = createFileGate(root, 'cancel-turn')
  let cancelDone = false
  const hung = cancelAdapter.prompt('s2', `${readyCancel.readyToken} hang`).then(r => { cancelDone = true; return r })
  await readyCancel.waitReady()
  const cancelling = cancelAdapter.cancel('s2')
  // Wait briefly for cancel frame to reach child while release file does not exist.
  await waitUntil(() => existsSync(readyCancel.readyPath))
  assert.equal(cancelDone, false, 'cancelled answer waits for release file')
  cancelGate.release()
  await cancelling
  const cancelledRes = await hung
  assert.equal(cancelledRes.stopReason, 'cancelled')
  assert.deepEqual(cancelledRes.usage, { inputTokens: 11, outputTokens: 3 })

  // 3. FAKE_ACP_BUSY_REJECT_COUNT deterministically rejects N session/resume calls with session_busy before clearing
  const busyFile = join(root, 'busy')
  const logFile = join(root, 'agent.jsonl')
  const busyAdapter = createAcpAdapter({
    manifest: fakeManifest({ reattachRetries: 3, reattachRetryMs: 15 }),
    log: quiet,
    cwd: root,
    env: { FAKE_ACP_LOG: logFile, FAKE_ACP_BUSY_FILE: busyFile, FAKE_ACP_BUSY_REJECT_COUNT: '2' },
  })
  defer(() => busyAdapter.dispose())
  await busyAdapter.createSession({ sessionId: 's3', cwd: root, mcpServers: [] })
  const readyBusy = createFileGate(root, 'busy-turn')
  const crashed = busyAdapter.prompt('s3', `${readyBusy.readyToken} hang`).catch(err => err)
  await readyBusy.waitReady()
  const pid1 = busyAdapter.pid
  process.kill(pid1, 'SIGKILL')
  await crashed
  await busyAdapter.createSession({ sessionId: 's3', cwd: root, mcpServers: [] })
  const frames = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const resumes = frames.filter(f => f.pid !== pid1 && f.method === 'session/resume')
  assert.equal(resumes.length, 3, '2 deterministic session_busy rejections + 1 success = 3 resumes')
  assert.equal(existsSync(busyFile), false, 'busy file cleared after final rejection')
  assert.match(waitFramesExpr(2), /requestAnimationFrame/)
  assert.match(waitFramesExpr(2), /document\.hidden/)
})
