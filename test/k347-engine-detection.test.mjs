// @tier integration @area engine
// #347 Engine detection off the get-state path: snapshots show installations as last seen and read no files; the host is
// looked at in the background, and a harness nobody looked at is never shown as usable.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createInstallDetections } from '../src/harness/install-detections.mjs'
import { harnessStatus } from '../src/harness/status.mjs'
import { isHarnessInstalled } from '../frontend/src/lib/harness-matrix.js'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const posix = process.platform !== 'win32'
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const manifest = id => ({
  id, name: id, version: '1.0.0', launch: { command: `${id}-cli`, args: ['acp'] },
  _meta: { 'infinite-code': { engine: id, vendor: 'test', protocol: 'acp', modes: ['global'], mcp: { transport: 'http' }, permission: 'allow', capabilities: {} } },
})
const available = { state: 'available', reason: 'session/new 成功', stage: 'session/new', at: 1 }

// Runs the background steps by hand, one event-loop turn at a time.
function detections(options) {
  const turns = []
  let at = 0
  const kept = createInstallDetections({ log: quiet, now: () => at, schedule: fn => turns.push(fn), ...options })
  return { kept, turn: () => turns.shift()?.(), turns, drain: () => { while (turns.length) turns.shift()() }, advance: ms => { at += ms } }
}

test('#347 没检测过的引擎显示未知且未安装，即使会话健康或目录缓存写着可用', () => {
  const adapter = { health: () => available, models: [{ id: 'm' }] }
  const discovery = { state: 'available', stage: 'discovery', reason: '', models: [{ id: 'm' }], checkedAt: 1 }
  const row = harnessStatus({ manifest: manifest('k347-a'), adapter, discovery, detection: null })
  assert.deepEqual([row.state, row.installed, row.binaryPath, row.modelCount], ['unknown', false, '', 0])
  assert.equal(isHarnessInstalled({ status: row }), false, 'the page does not offer it either')
})

test('#347 检测缓存：读取从不触发检测；后台每回合只查一个引擎；失败保留上次结果；变化才通知', () => {
  const found = { a: 1, b: 1 }
  const looked = [], changed = [], seen = []
  const rig = detections({
    manifests: () => [{ id: 'a' }, { id: 'b' }],
    detect: m => { looked.push(m.id); if (found[m.id] === 'throw') throw new Error('EACCES'); return { version: found[m.id] } },
    onDetected: m => seen.push(m.id), onChange: id => changed.push(id),
  })
  const { kept, turn, turns, drain, advance } = rig
  const engine = id => ({ id })
  assert.equal(kept.get('a'), null, 'never looked at: no result, not a guess')
  assert.deepEqual(looked, [])

  assert.equal(kept.revalidate(), true)
  assert.deepEqual(looked, [], 'the caller does not wait for the look')
  assert.equal(kept.revalidate({ force: true }), false, 'one sweep at a time')
  turn()
  assert.deepEqual(looked, ['a'], 'one engine per turn')
  drain()
  assert.deepEqual([looked, seen, changed], [['a', 'b'], ['a', 'b'], ['a', 'b']])
  assert.deepEqual(kept.get('a'), { version: 1 })

  advance(4999)
  assert.equal(kept.revalidate(), false, 'fresh enough')
  advance(1)
  found.a = 2
  found.b = 'throw'
  assert.equal(kept.revalidate(), true)
  drain()
  assert.deepEqual(changed, ['a', 'b', 'a'], 'only the engine that changed is announced')
  assert.deepEqual([kept.get('a'), kept.get('b')], [{ version: 2 }, { version: 1 }], 'a failed look keeps the last known result')

  found.a = 3
  assert.equal(kept.detectNow(engine('a')), true)
  assert.deepEqual([kept.get('a'), changed.length], [{ version: 3 }, 3], 'a look on request answers its caller only')
  kept.revalidate({ force: true })
  drain()
  assert.deepEqual(changed.slice(3), ['a'], 'the next sweep announces what that look found')
  found.a = 4
  kept.detectNow(engine('a'))
  kept.markAnnounced()
  kept.revalidate({ force: true })
  drain()
  assert.equal(changed.length, 4, 'already sent to the listeners: not announced twice')

  assert.equal(kept.revalidate({ force: true }), true, 'the watch tick does not wait for the age')
  kept.dispose()
  const before = looked.length
  drain()
  assert.equal(looked.length, before, 'disposed: the sweep stops')
  assert.equal(kept.revalidate({ force: true }), false)
  assert.equal(turns.length, 0)
})

function kernel(t, options = {}) {
  const { root, defer } = tempDir(t, 'ic-k347-engine-')
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const engines = ['k347-a', 'k347-b'].map(manifest)
  const events = []
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: root, log: quiet, adapters: {}, harnessAutoProbe: false,
    registry: { list: () => engines, get: id => engines.find(m => m.id === id) || null, byEngine: id => engines.find(m => m.id === id) || null },
    discoverHarnessFn: async () => ({ ok: true, state: 'unknown', stage: 'version', models: [] }),
    discoveryEnv: { PATH: `${bin}:/usr/bin:/bin`, HOME: root }, discoveryHome: root,
    emitEvent: (type, payload) => events.push({ type, payload }),
    ...options,
  })
  defer(() => core.dispose())
  const cli = join(bin, 'k347-a-cli')
  return {
    core, events,
    install() { writeFileSync(`${cli}.next`, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 }); renameSync(`${cli}.next`, cli) },
    uninstall() { rmSync(cli) },
    shown: async () => (await core.dispatchRpc('get-state')).harnesses.map(row => [row.id, row.status.installed, row.status.state]),
    sent: installed => events.some(e => e.type === 'core.harnesses.updated' && e.payload.harnesses.find(row => row.id === 'k347-a')?.status.installed === installed),
  }
}

test('#347 get-state 组装快照时一次文件系统调用都没有', { skip: !posix }, async t => {
  const { core, shown, install } = kernel(t)
  install()
  await core.dispatchRpc('refresh-harnesses', { id: 'k347-a' })
  const calls = []
  const native = fs.realpathSync.native
  for (const name of ['statSync', 'lstatSync', 'accessSync', 'existsSync', 'readFileSync', 'openSync', 'readdirSync', 'realpathSync']) {
    const real = fs[name]
    t.mock.method(fs, name, (...args) => { calls.push(name); return real(...args) })
  }
  fs.realpathSync.native = (...args) => { calls.push('realpathSync.native'); return native(...args) }
  syncBuiltinESMExports()
  try {
    const { harnesses } = await core.dispatchRpc('get-state')
    assert.deepEqual([harnesses.length, calls], [2, []])
    // The look this snapshot asked for starts in a later turn, and is what does read the host.
    await waitUntil(() => calls.includes('statSync'), { label: 'the background look' })
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.deepEqual((await shown())[0].slice(0, 2), ['k347-a', true])
})

test('#347 装、卸引擎后由后台检测发现并推送事件，get-state 随后更新，期间不伪造可用', { skip: !posix }, async t => {
  const k = kernel(t, { harnessAutoProbe: true, harnessWatchIntervalMs: 20 })
  assert.deepEqual(await k.shown(), [['k347-a', false, 'not-installed'], ['k347-b', false, 'not-installed']])
  k.install()
  await waitUntil(() => k.sent(true), { label: 'the install to be announced' })
  const [a, b] = await k.shown()
  assert.deepEqual(a, ['k347-a', true, 'unknown'], 'installed, but no session has proved it available')
  assert.equal(b[1], false)
  k.events.length = 0
  k.uninstall()
  await waitUntil(() => k.sent(false), { label: 'the removal to be announced' })
  assert.deepEqual((await k.shown())[0], ['k347-a', false, 'not-installed'])
})

test('#347 装引擎先被诊断现查到，页面仍会收到事件', { skip: !posix }, async t => {
  const k = kernel(t)
  await k.shown()
  k.install()
  const { harnesses } = await k.core.dispatchRpc('get-diagnostics')
  assert.equal(harnesses.find(row => row.id === 'k347-a').status.installed, true)
  assert.equal(k.sent(true), false, 'diagnostics answers its caller only')
  await waitUntil(async () => { await k.shown(); return k.sent(true) }, { label: 'the install to be announced', intervalMs: 100 })
})

test('#347 没有监视轮询时，get-state 自己触发后台检测；手动刷新立即生效', { skip: !posix }, async t => {
  const k = kernel(t)
  k.install() // after the look at startup
  assert.equal((await k.shown())[0][1], false, 'as last seen')
  await waitUntil(() => k.sent(true), { label: 'the look that followed the snapshot' })
  assert.equal((await k.shown())[0][1], true)
  k.uninstall()
  const { harnesses } = await k.core.dispatchRpc('refresh-harnesses', { id: 'k347-a' })
  assert.equal(harnesses[0].status.installed, false)
  assert.equal((await k.shown())[0][1], false, 'snapshots follow the refresh at once')
})
